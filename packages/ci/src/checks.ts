import { execFile, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { isSafeRepoPath, parseToolOutput, type CiCheck } from '@repospector/core';

/** A lint, type-check or test command from the workflow's own configuration. */
export interface LocalCheck {
  readonly name: string;
  readonly command: string;
}

export const MAX_CHECKS = 10;
export const CHECK_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT = 200_000;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._:-]{0,39}$/;

/** `name=command` entries (flags, or one per line in REPOSPECTOR_CHECKS). Throws with what is wrong. */
export function parseChecks(entries: readonly string[]): LocalCheck[] {
  const out = entries
    .flatMap((e) => e.split('\n'))
    .map((e) => e.trim())
    .filter((e) => e !== '')
    .map((e) => {
      const at = e.indexOf('=');
      const name = at > 0 ? e.slice(0, at).trim() : '';
      const command = at > 0 ? e.slice(at + 1).trim() : '';
      if (!NAME.test(name) || command === '' || command.length > 1000) throw new Error(`a check must look like "lint=npm run lint" (name of letters, digits, spaces, . _ : -; got "${e.slice(0, 60)}")`);
      return { name, command };
    });
  if (out.length > MAX_CHECKS) throw new Error(`at most ${MAX_CHECKS} checks`);
  if (new Set(out.map((c) => c.name)).size !== out.length) throw new Error('check names must be different');
  return out;
}

/** Files a GitHub Actions step writes to change later steps (their environment, PATH, outputs). */
const RUNNER_FILES = /^GITHUB_(ENV|PATH|OUTPUT|STATE|STEP_SUMMARY)$/;

/**
 * The environment a check command gets: everything except tokens, keys and the runner's command
 * files. Checks run code from the pull request, so they are not handed what can post to the
 * repository, spend money or change later steps. This removes variables; it is not a sandbox. A
 * process of the same user can still read another process's environment and the runner's files, so
 * for pull requests you do not trust, run `repospector-ci checks` in a step or job that has no
 * secrets and give its result file to `review --checks-from` (the GitHub Action does this).
 */
export function checkEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const secret = /(TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i;
  return Object.fromEntries(Object.entries(env).filter((kv): kv is [string, string] => kv[1] !== undefined && !secret.test(kv[0]) && !RUNNER_FILES.test(kv[0]) && !kv[0].startsWith('REPOSPECTOR_')));
}

export interface CommandResult {
  readonly code: number | null;
  readonly output: string;
  readonly timedOut: boolean;
}

export type RunCommand = (command: string, cwd: string, timeoutMs: number) => Promise<CommandResult>;

/** Runs one command with the shell, as a workflow `run:` step would, keeping the end of its output. */
export const shellRun: RunCommand = (command, cwd, timeoutMs) =>
  new Promise((resolve) => {
    // Its own process group: a timeout must stop what the command started, not only the shell (a
    // killed shell left its children running, and the step waited for them to the job's own limit).
    const child = spawn(command, { cwd, shell: true, env: checkEnv(process.env), stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    const stop = (): void => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    let output = '';
    let timedOut = false;
    const keep = (d: Buffer): void => void (output = (output + d.toString()).slice(-MAX_OUTPUT));
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: null, output: `${output}\n${e.message}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output, timedOut });
    });
  });

/** Runs each check in the checkout and reads its output into line diagnostics. A failing check is a result, not an error. */
export async function runChecks(checks: readonly LocalCheck[], cwd: string, run: RunCommand = shellRun, timeoutMs = CHECK_TIMEOUT_MS): Promise<CiCheck[]> {
  const out: CiCheck[] = [];
  for (const c of checks) {
    const r = await run(c.command, cwd, timeoutMs);
    out.push({
      name: c.name,
      status: r.code === 0 && !r.timedOut ? 'passed' : 'failed',
      summary: r.timedOut ? `stopped after ${Math.round(timeoutMs / 1000)} s` : c.command,
      diagnostics: parseToolOutput(c.name, r.output, cwd),
    });
  }
  return out;
}

export interface ChecksAtHead {
  readonly results: CiCheck[];
  /** Why the checks were not run, for the report. */
  readonly note?: string | undefined;
}

export type HeadOf = (cwd: string) => Promise<string>;
const gitHead: HeadOf = async (cwd) => (await promisify(execFile)('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim();

/**
 * Runs the checks only when the folder holds the reviewed head commit: on any other commit (GitHub's
 * default checkout is a merge commit) line numbers can differ, and a tool report would be matched to
 * the wrong finding.
 */
export async function checksAtHead(checks: readonly LocalCheck[], headSha: string, cwd: string, run: RunCommand = shellRun, headOf: HeadOf = gitHead): Promise<ChecksAtHead> {
  if (checks.length === 0) return { results: [] };
  let at: string;
  try {
    at = await headOf(cwd);
  } catch (e) {
    return { results: [], note: `Checks were not run: this folder is not a git checkout (${(e as Error).message.split('\n')[0]}).` };
  }
  if (at !== headSha) return { results: [], note: `Checks were not run: this folder is at ${at.slice(0, 7)}, not the reviewed head ${headSha.slice(0, 7)}. Check out the pull request head (actions/checkout with ref: github.event.pull_request.head.sha).` };
  return { results: await runChecks(checks, cwd, run) };
}

/** What `repospector-ci checks` writes and `review --checks-from` reads: the commit the checks ran on, and their results. */
export interface ChecksFile {
  readonly head: string;
  readonly results: CiCheck[];
}

/** The checks, run in a process that holds no tokens or keys, for a later `review --checks-from`. */
export async function checksFile(checks: readonly LocalCheck[], cwd: string, run: RunCommand = shellRun, headOf: HeadOf = gitHead): Promise<ChecksFile> {
  return { head: await headOf(cwd), results: await runChecks(checks, cwd, run) };
}

const STATUSES: readonly string[] = ['passed', 'failed', 'pending', 'skipped'];
const LEVELS: readonly string[] = ['error', 'warning', 'notice'];
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const isDiagnostic = (d: unknown): boolean => {
  const x = d as Record<string, unknown> | null;
  return !!x && text(x.source, 200) && text(x.file, 500) && isSafeRepoPath(x.file) && Number.isInteger(x.line) && (x.line as number) > 0 && LEVELS.includes(x.level as string) && text(x.message, 2000);
};
const isCheck = (c: unknown): boolean => {
  const x = c as Record<string, unknown> | null;
  return !!x && text(x.name, 100) && STATUSES.includes(x.status as string) && (x.summary === undefined || text(x.summary, 2000)) && Array.isArray(x.diagnostics) && x.diagnostics.length <= 5000 && x.diagnostics.every(isDiagnostic);
};

/**
 * Results from a checks file, used only when they were made on the reviewed head. The file was
 * written by a step that ran the pull request's code, so its shape is checked, not trusted.
 */
export function checksFromFile(path: string, headSha: string, read: (path: string) => string = (p) => readFileSync(p, 'utf8')): ChecksAtHead {
  let file: unknown;
  try {
    file = JSON.parse(read(path));
  } catch (e) {
    return { results: [], note: `Check results were not used: ${path} could not be read (${(e as Error).message.split('\n')[0]}).` };
  }
  const f = file as { head?: unknown; results?: unknown } | null;
  if (!f || typeof f.head !== 'string' || !Array.isArray(f.results) || f.results.length > MAX_CHECKS || !f.results.every(isCheck)) return { results: [], note: `Check results were not used: ${path} is not a checks file written by "repospector-ci checks".` };
  if (f.head !== headSha) return { results: [], note: `Check results were not used: they were made at ${f.head.slice(0, 7)}, not the reviewed head ${headSha.slice(0, 7)}. Check out the pull request head (actions/checkout with ref: github.event.pull_request.head.sha).` };
  return { results: f.results as CiCheck[] };
}
