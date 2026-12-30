import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runExtensionPipeline } from '../src/extension-run.js';
import type { LlmClient } from '../src/llm.js';
import { runMcpFlow } from '../src/mcp-flow.js';
import { main } from '../src/rank-cli.js';
import { runSecondCheck } from '../src/second-check.js';

const ID = 'https://github.com/o/r/pull/1';
const CASES = [{ id: ID, repo: 'o/r', number: 1, title: 'T', golden: [] }];
const NO_MODEL: LlmClient = {
  complete: async () => {
    throw new Error('no model call expected');
  },
};
const tmp = (): string => mkdtempSync(join(tmpdir(), 'rs-resume-'));
const put = (path: string, v: unknown): void => writeFileSync(path, JSON.stringify(v));
const get = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;

describe('resuming an extension run', () => {
  const records = { [ID]: { status: 'done', findings: [], notes: [] } };
  // No cases: the manifest is written and nothing is fetched or sent to a model.
  const start = (dir: string, prompt: string, model = 'm'): Promise<void> => runExtensionPipeline([], dir, model, NO_MODEL, undefined, { name: 'p', text: prompt });

  it('refuses another prompt or model and leaves the manifest as it was', async () => {
    const dir = tmp();
    await start(dir, 'first');
    put(join(dir, 'records.json'), records);
    await start(dir, 'first');
    const before = readFileSync(join(dir, 'manifest.json'), 'utf8');
    await expect(start(dir, 'second')).rejects.toThrow(/different reviewPromptSha; use a new --run dir/);
    await expect(start(dir, 'first', 'other')).rejects.toThrow(/model/);
    expect(readFileSync(join(dir, 'manifest.json'), 'utf8')).toBe(before);
  });

  it('refuses stored records whose manifest is missing', async () => {
    const dir = tmp();
    put(join(dir, 'records.json'), records);
    await expect(start(dir, 'first')).rejects.toThrow(/no manifest/);
    expect(existsSync(join(dir, 'manifest.json'))).toBe(false);
  });
});

describe('resuming a rerank', () => {
  it('refuses another verifier prompt, model or source', async () => {
    const root = tmp();
    const [from, out, cases] = [join(root, 'from'), join(root, 'out'), join(root, 'cases.json')];
    mkdirSync(from);
    mkdirSync(out);
    put(cases, CASES);
    put(join(from, 'predictions.json'), { [ID]: { findings: [{ file: 'a.ts', line: 1, claim: 'x' }] } });
    put(join(out, 'ranks.json'), { [ID]: { verdicts: [] } });
    put(join(out, 'manifest.json'), { reviewer: `rerank of ${from}`, verifier: 'claude-sonnet-5-5', verifyPromptSha: 'old', context: false });
    const args = ['rerank', '--cases', cases, '--from', from, '--run', out];
    await expect(main(args)).rejects.toThrow(/different verifyPromptSha/);
    await expect(main([...args, '--model', 'claude-opus-5-5'])).rejects.toThrow(/verifier/);
    expect(get(join(out, 'manifest.json'))['verifyPromptSha']).toBe('old');
  });
});

describe('resuming an MCP flow run', () => {
  it('refuses another model or depth', async () => {
    const dir = tmp();
    put(join(dir, 'records.json'), { [ID]: { findings: [], costUsd: 0, turns: 1 } });
    put(join(dir, 'manifest.json'), { flow: 'pipeline', model: 'm', depth: 'standard' });
    await runMcpFlow(CASES, dir, { cacheDir: tmp(), model: 'm' });
    await expect(runMcpFlow(CASES, dir, { cacheDir: tmp(), model: 'm', depth: 'deep' })).rejects.toThrow(/depth/);
    await expect(runMcpFlow(CASES, dir, { cacheDir: tmp(), model: 'other' })).rejects.toThrow(/model/);
  });
});

describe('resuming a second check', () => {
  it('refuses another second model', async () => {
    const out = tmp();
    await runSecondCheck(CASES, [], out, 'm', NO_MODEL, 'judge');
    await expect(runSecondCheck(CASES, [], out, 'other', NO_MODEL, 'judge')).rejects.toThrow(/verifier/);
    expect(get(join(out, 'manifest.json'))['verifier']).toBe('m');
  });
});
