import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FeedbackLog, MAX_FEEDBACK_BYTES } from '../src/feedback.js';
import { GitRepo } from '../src/git.js';
import { GraphStore } from '../src/graph/store.js';
import { ReviewHistory } from '../src/history.js';
import { createServer } from '../src/server.js';
import { makeRepo } from './helpers.js';

const temp = (): string => mkdtempSync(join(tmpdir(), 'rs-hard-'));
const symbols = { language: 'javascript' as const, defs: [], calls: [], inherits: [] };

describe('code graph store', () => {
  it('moves a corrupt database aside and starts a new one', () => {
    const dir = temp();
    const path = join(dir, 'graph.sqlite');
    writeFileSync(path, 'this is not a database, at all. '.repeat(200));
    const store = GraphStore.open(path, 'v1');
    store.putMany([{ blob: 'a', symbols }]);
    expect(store.get('a')).toEqual(symbols);
    store.close();
    expect(readdirSync(dir)).toContain('graph.sqlite.corrupt');
  });

  it('waits for another writer instead of failing', async () => {
    const path = join(temp(), 'graph.sqlite');
    const store = GraphStore.open(path, 'v1');
    const script = `const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(${JSON.stringify(path)}); db.exec('BEGIN IMMEDIATE'); console.log('locked'); setTimeout(() => db.exec('COMMIT'), 500);`;
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
    await once(child.stdout, 'data');
    expect(() => store.putMany([{ blob: 'b', symbols }])).not.toThrow();
    store.close();
    await once(child, 'close');
  });
});

describe('stored files', () => {
  it('keeps an unreadable review history aside before writing a new one', () => {
    const dir = temp();
    writeFileSync(join(dir, 'reviews.json'), '{"k": {"head": 1}}');
    const history = new ReviewHistory(dir);
    history.remember('t', { head: 'h', at: 'now', findings: [] });
    const aside = readdirSync(dir).find((f) => f.startsWith('reviews.json.unreadable-'));
    expect(readFileSync(join(dir, aside ?? ''), 'utf8')).toBe('{"k": {"head": 1}}');
    expect(history.get('t')?.head).toBe('h');
  });

  it('reads only the newest part of an oversize feedback log', () => {
    const dir = temp();
    const log = FeedbackLog.forRepo('/repo', dir);
    const entry = (reason: string) => ({ fingerprint: 'f', category: 'logic' as const, severity: 'low' as const, file: 'a.js', claim: 'c', reaction: 'rejected' as const, reason, at: '2026-01-01T00:00:00.000Z' });
    log.append(entry('oldest'));
    const [name] = readdirSync(dir);
    const line = readFileSync(join(dir, name ?? ''), 'utf8');
    writeFileSync(join(dir, name ?? ''), line + line.repeat(Math.ceil(MAX_FEEDBACK_BYTES / line.length)));
    log.append(entry('newest'));
    const read = log.read();
    expect(read.at(-1)?.reason).toBe('newest');
    expect(read.length * line.length).toBeLessThanOrEqual(MAX_FEEDBACK_BYTES + line.length);
  });
});

describe('git subprocess', () => {
  it('is killed past its timeout, and says so', async () => {
    const repo = await GitRepo.open(makeRepo().root, 200);
    // Waits on stdin, which is never closed.
    await expect(repo.git(['hash-object', '--stdin'])).rejects.toThrow(/timed out after 200 ms/);
  });

  it('keeps the clone path out of error messages', async () => {
    const repo = await GitRepo.open(makeRepo().root);
    const error = await repo.git(['-C', join(repo.root, 'nowhere'), 'status']).catch((e: Error) => e.message);
    expect(error).toContain('nowhere');
    expect(error).not.toContain(repo.root);
  });
});

describe('tool arguments and limits', () => {
  async function connect(root: string) {
    const server = await createServer({ root, cacheDir: temp() });
    const client = new Client({ name: 'test', version: '0.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
      return { isError: res.isError === true, text: res.content[0]?.text ?? '' };
    };
  }

  it('refuses unknown argument keys', async () => {
    const call = await connect(makeRepo().root);
    const res = await call('plan_review', { flow: 'agents', dept: 'deep' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/dept/);
  });

  it('bounds the findings one run accepts across submissions', async () => {
    const call = await connect(makeRepo().root);
    const { runId } = JSON.parse((await call('plan_review', { flow: 'agents' })).text) as { runId: string };
    const finding = { file: 'src/cart.js', startLine: 1, endLine: 1, severity: 'low', category: 'logic', reasoning: 'r', claim: 'c', evidence: [{ file: 'src/cart.js', startLine: 1, endLine: 1 }], confidence: 0.5 };
    const findings = Array.from({ length: 50 }, () => finding);
    for (let i = 0; i < 6; i++) expect((await call('submit_findings', { runId, specialist: 'logic', findings })).isError).toBe(false);
    expect((await call('submit_findings', { runId, specialist: 'logic', findings: [finding] })).text).toMatch(/at most 300/);
  });

  it('does not show the server directory outside a repository', async () => {
    const dir = temp();
    const call = await connect(dir);
    const res = await call('plan_review', {});
    expect(res.text).toMatch(/not a git repository/);
    expect(res.text).not.toContain(dir);
  });
});

describe('publishing', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> };

  it('has no script npm runs on publish except the guard', () => {
    expect(pkg.scripts).not.toHaveProperty('publish');
    expect(pkg.scripts).not.toHaveProperty('postpublish');
    expect(pkg.scripts.release).toBe('node release.mjs');
  });

  it('fails prepublishOnly unless the release script set the flag', () => {
    const run = (flag: string) => execFileSync('sh', ['-c', pkg.scripts.prepublishOnly ?? 'exit 0'], { env: { ...process.env, REPOSPECTOR_RELEASE: flag }, stdio: 'pipe' });
    expect(() => run('')).toThrow();
    expect(() => run('1')).not.toThrow();
  });
});
