import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtempSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GitRepo } from '../src/git.js';
import { buildPlan } from '../src/plan.js';
import { acceptFiles, normalizePr } from '../src/remote/intake.js';
import { MemorySource } from '../src/remote/memory-source.js';
import { createServer } from '../src/server.js';
import { RevisionSource } from '../src/source.js';
import { makeRepo, write } from './helpers.js';

const SECRET = 'hunter2-very-secret';
const HEAD = 'a'.repeat(40);

/** A repo whose committed-looking files are links to a secret and into .git. */
function linkedRepo(): string {
  const { root } = makeRepo();
  write(root, '.env', `DB_PASSWORD=${SECRET}\n`);
  unlinkSync(join(root, 'CLAUDE.md'));
  symlinkSync('.env', join(root, 'CLAUDE.md'));
  symlinkSync('.env', join(root, 'src/settings.js'));
  symlinkSync('../.git/config', join(root, 'src/gitconf.js'));
  return root;
}

describe('worktree reads through links and into secret files', () => {
  it('never reads a link to a secret or into .git, nor the files themselves', async () => {
    const root = linkedRepo();
    const source = new RevisionSource(await GitRepo.open(root), 'worktree');
    const blocked = ['CLAUDE.md', 'src/settings.js', 'src/gitconf.js', '.env', '.GIT/config', '.git/config'];
    await source.preload([...blocked, 'src/cart.js']);
    expect(blocked.filter((p) => source.lineCount(p) !== undefined)).toEqual([]);
    expect(source.lineCount('src/cart.js')).toBeGreaterThan(0);
  });

  it('keeps the linked secret out of the rules and the context pack', async () => {
    const root = linkedRepo();
    const plan = await buildPlan(await GitRepo.open(root), undefined, 'worktree', 'standard');
    expect(plan.contextPages.join('\n')).not.toContain(SECRET);
    expect(plan.inputs.rules.text).not.toContain(SECRET);
    expect(plan.inputs.rules.files).toEqual([]);
  });

  it('rejects findings citing secrets or .git, and verify_batch returns none of them', async () => {
    const root = linkedRepo();
    const server = await createServer({ root, cacheDir: mkdtempSync(join(tmpdir(), 'rs-cache-')) });
    const client = new Client({ name: 'test', version: '0.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
      return res.content[0]?.text ?? '';
    };
    const { runId } = JSON.parse(await call('plan_review', { flow: 'agents' })) as { runId: string };
    const finding = (file: string) => ({ file, startLine: 1, endLine: 1, severity: 'high', category: 'logic', reasoning: 'r', claim: 'c', evidence: [{ file, startLine: 1, endLine: 1 }], confidence: 0.9 });
    const submitted = JSON.parse(await call('submit_findings', { runId, specialist: 'logic', findings: ['.env', '.GIT/config', 'src/settings.js'].map(finding) })) as { accepted: string[]; rejected: unknown[] };
    expect(submitted.accepted).toEqual([]);
    expect(submitted.rejected).toHaveLength(3);
    const batch = await call('verify_batch', { runId });
    expect(batch).not.toContain(SECRET);
  });

  it('refuses a provided file under .git in any letter case', () => {
    const source = new MemorySource();
    const result = acceptFiles(source, [{ path: '.GIT/config', content: 'x\n' }]);
    expect(result.stored).toEqual([]);
    expect(() => normalizePr({ headSha: HEAD, baseSha: HEAD, files: [{ path: '.Git/config', status: 'added', patch: '@@ -0,0 +1 @@\n+x' }] })).toThrow(/unsafe path/);
  });
});

describe('control characters in paths', () => {
  const patch = '@@ -0,0 +1 @@\n+x';
  it.each(['a.js\n+++ b/evil', 'a\r.js', 'a\t.js', 'a\u007f.js', 'a\u2028b.js'])('refuses %j', (path) => {
    const pr = { headSha: HEAD, baseSha: HEAD };
    expect(() => normalizePr({ ...pr, files: [{ path, status: 'added', patch }] })).toThrow(/unsafe path/);
    expect(() => normalizePr({ ...pr, files: [{ path: 'ok.js', previousPath: path, status: 'renamed', patch }] })).toThrow(/unsafe path/);
    expect(() => normalizePr({ ...pr, diff: '', changedSince: { sha: HEAD, files: [path] } })).toThrow(/unsafe path/);
    expect(acceptFiles(new MemorySource(), [{ path, content: 'x\n' }]).stored).toEqual([]);
  });
});
