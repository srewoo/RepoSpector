#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { CONCISE_CHECKLIST_PROMPT, CONCISE_PROMPT, RECALL_PROMPT } from '@repospector/core';
import { BASELINE_PROMPT } from './baseline.js';
import { runBaseline, type ReviewMode } from './baseline-run.js';
import { extensionRepoContext } from './ext-context.js';
import { runExtensionPipeline } from './extension-run.js';
import { judgeRun } from './judge-run.js';
import { ClaudeCliClient } from './llm.js';
import type { MartianCase } from './martian.js';
import { importCases, runMerge } from './martian-offline.js';
import { runMcpFlow } from './mcp-flow.js';
import { CACHE_DIR } from './predictions.js';
import { readJson } from './run-files.js';
import { runVerify } from './verify-run.js';

const USAGE = `usage:
  martian import   --golden-dir <dir> --out <cases.json> [--regressions]
  martian baseline --cases <cases.json> --run <dir> [--model sonnet] [--limit N | --pilot | --heldout] [--repo-context | --cross-file | --definitions | --context-tool]
  martian verify   --cases <cases.json> --from <dir> --run <dir> [--model sonnet] [--pilot] [--repo-context]
  martian merge    --cases <cases.json> --from <dir> --second <dir> --run <dir> [--pilot | --heldout]
  martian extension --cases <cases.json> --run <dir> [--model sonnet] [--pilot | --heldout] [--limit N] [--repo-context] [--review-prompt baseline|recall|concise|checklist] [--pr-description] [--samples 3] [--verifier-model <model>] [--focus security,tests]
  martian mcp-flow --cases <cases.json> --run <dir> [--model sonnet] [--heldout] [--limit N] [--depth single|deep] [--flow pipeline|agents]
  martian judge    --cases <cases.json> --run <dir> [--judge-model claude-sonnet-5-5] [--votes 3] [--strict: fail on cases with no prediction]`;

/**
 * Claude Sonnet 4.5 (Martian's judge, used for every run before 2026-12-24) is no longer served. On the
 * 717 pairs of heldout-ext-s55-recall, Sonnet 5.5 as judge agrees with its stored verdicts on 99.0%
 * (kappa 0.95; F1 46.2 vs 46.6). Haiku 5.5 agrees on 97.8% (kappa 0.89, slightly lenient) at ~1/19 the
 * cost: fine for screening, not for a headline number. Older runs keep their report-<old judge>.json.
 */
export const LEGACY_JUDGE = 'claude-sonnet-4-5-20250929';
export const DEFAULT_JUDGE = 'claude-sonnet-5-5';

/** Two PRs per repo, in file order: a fixed, cheap subset to check the pipeline before a full run. */
export function pilotCases(cases: readonly MartianCase[], perRepo = 2): MartianCase[] {
  const seen = new Map<string, number>();
  return cases.filter((c) => {
    const n = seen.get(c.repo) ?? 0;
    seen.set(c.repo, n + 1);
    return n < perRepo;
  });
}

/** Everything not in the pilot: never used for tuning. */
export function heldoutCases(cases: readonly MartianCase[]): MartianCase[] {
  const pilot = new Set(pilotCases(cases).map((c) => c.id));
  return cases.filter((c) => !pilot.has(c.id));
}

const OPTIONS = {
  'golden-dir': { type: 'string' },
  out: { type: 'string' },
  cases: { type: 'string' },
  run: { type: 'string' },
  model: { type: 'string', default: 'sonnet' },
  'judge-model': { type: 'string', default: DEFAULT_JUDGE },
  votes: { type: 'string', default: '1' },
  strict: { type: 'boolean', default: false },
  limit: { type: 'string' },
  pilot: { type: 'boolean', default: false },
  heldout: { type: 'boolean', default: false },
  from: { type: 'string' },
  second: { type: 'string' },
  'repo-context': { type: 'boolean', default: false },
  'pr-description': { type: 'boolean', default: false },
  samples: { type: 'string', default: '1' },
  'review-prompt': { type: 'string' },
  'cross-file': { type: 'boolean', default: false },
  definitions: { type: 'boolean', default: false },
  regressions: { type: 'boolean', default: false },
  'context-tool': { type: 'boolean', default: false },
  depth: { type: 'string' },
  flow: { type: 'string' },
  'verifier-model': { type: 'string' },
  focus: { type: 'string' },
} as const;

const parse = (args: string[]) => parseArgs({ args, options: OPTIONS, strict: true }).values;
type Values = ReturnType<typeof parse>;

function subset(cases: MartianCase[], v: Values): MartianCase[] {
  const piloted = v.pilot ? pilotCases(cases) : cases;
  return v.heldout ? heldoutCases(piloted) : piloted;
}

const limited = (cases: MartianCase[], v: Values): MartianCase[] => (v.limit ? cases.slice(0, Number(v.limit)) : cases);

function selectCases(path: string, v: Values): MartianCase[] {
  if (v.pilot && v.heldout) throw new Error('--pilot and --heldout are exclusive');
  return limited(subset(readJson(path), v), v);
}

const count = (value: string): number => Math.max(1, Math.min(5, Number(value) || 1));
const modelId = (model: string): string => (model === 'sonnet' ? 'claude-sonnet-5-5' : model);

async function extensionCommand(cases: MartianCase[], runDir: string, v: Values): Promise<void> {
  const promptName = v['review-prompt'] ?? 'baseline';
  const prompts: Record<string, string> = { baseline: BASELINE_PROMPT, recall: RECALL_PROMPT, concise: CONCISE_PROMPT, checklist: CONCISE_CHECKLIST_PROMPT };
  const text = prompts[promptName];
  if (!text) throw new Error(`--review-prompt must be one of ${Object.keys(prompts).join(', ')}`);
  const llm = new ClaudeCliClient(4);
  const repoContext = v['repo-context'] ? (c: MartianCase) => extensionRepoContext(c, CACHE_DIR) : undefined;
  const focus = v.focus ? v.focus.split(',').map((x) => x.trim()).filter(Boolean) : undefined;
  await runExtensionPipeline(cases, runDir, modelId(v.model), llm, repoContext, { name: promptName, text }, v['pr-description'], count(v.samples), { verifierModel: v['verifier-model'], focus });
  console.log(`model spend (list price): $${llm.totalCostUsd.toFixed(2)} over ${llm.calls} calls`);
}

function mcpFlowCommand(cases: MartianCase[], runDir: string, v: Values): Promise<void> {
  const flow = v.flow === 'agents' || v.flow === 'pipeline' ? v.flow : undefined;
  return runMcpFlow(cases, runDir, { cacheDir: CACHE_DIR, model: modelId(v.model), depth: v.depth, flow });
}

function reviewMode(v: Values): ReviewMode {
  const modes = (['repo-context', 'cross-file', 'definitions', 'context-tool'] as const).filter((m) => v[m]);
  if (modes.length > 1) throw new Error(`--${modes.join(' and --')} are exclusive`);
  return v['cross-file'] ? 'crossfile' : v['repo-context'] ? 'context' : v.definitions ? 'definitions' : v['context-tool'] ? 'tool' : 'plain';
}

/** Commands that work on a case file and a run directory. Returns the exit code, or null when the arguments do not fit. */
async function runCommand(cmd: string | undefined, v: Values): Promise<number | null> {
  if (!v.cases || !v.run) return null;
  // merge takes no --limit and mcp-flow no --pilot.
  if (cmd === 'merge' && v.from && v.second) return (runMerge(subset(readJson(v.cases), v), v.from, v.second, v.run), 0);
  if (cmd === 'extension') return extensionCommand(selectCases(v.cases, v), v.run, v).then(() => 0);
  if (cmd === 'mcp-flow') return mcpFlowCommand(limited(v.heldout ? heldoutCases(readJson(v.cases)) : readJson(v.cases), v), v.run, v).then(() => 0);
  if (cmd === 'baseline') return runBaseline(selectCases(v.cases, v), v.run, v.model, reviewMode(v)).then(() => 0);
  if (cmd === 'verify' && v.from) return runVerify(selectCases(v.cases, v), v.from, v.run, v.model, v['repo-context']).then(() => 0);
  if (cmd === 'judge') return judgeRun(selectCases(v.cases, v), v.run, { judgeModel: v['judge-model'], votes: count(v.votes), strict: v.strict });
  return null;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const values = parse(rest);
  if (cmd === 'import' && values['golden-dir'] && values.out) {
    importCases(values['golden-dir'], values.out, values.regressions);
    return 0;
  }
  const code = await runCommand(cmd, values);
  if (code !== null) return code;
  console.error(USAGE);
  return 2;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  process.exitCode = await main(process.argv.slice(2));
}
