import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gitBlobId } from '../src/remote/intake.js';
import { createServer } from '../src/server.js';

const URL = 'https://github.com/acme/shop/pull/42';
const HEAD = 'c'.repeat(40);
const BASE = 'd'.repeat(40);

const CART = `import { applyDiscount } from './price';

export function total(items, pct) {
  let sum = 0;
  for (let i = 0; i <= items.length; i++) {
    sum += items[i].price;
  }
  return applyDiscount(sum, pct);
}
`;
const PRICE = `export function applyDiscount(amount, pct) {
  if (pct > 100) throw new Error('pct over 100');
  return amount * (1 - pct / 100);
}
`;
const PATCH = `@@ -1,8 +1,9 @@
 import { applyDiscount } from './price';

-export function total(items) {
+export function total(items, pct) {
   let sum = 0;
-  for (let i = 0; i < items.length; i++) {
+  for (let i = 0; i <= items.length; i++) {
     sum += items[i].price;
   }
-  return sum;
+  return applyDiscount(sum, pct);
 }
`;

const blob = (s: string): string => gitBlobId(Buffer.from(s));

/** The client of the last connect(), for tools whose result is not JSON (get_prompt). */
let client: Client;

/** A server started outside any git repository: only pull/merge request reviews by URL work. */
async function connect() {
  const notRepo = mkdtempSync(join(tmpdir(), 'rs-norepo-'));
  const server = await createServer({ root: notRepo, cacheDir: mkdtempSync(join(tmpdir(), 'rs-cache-')) });
  const c = new Client({ name: 'test', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), c.connect(b)]);
  client = c;
  return async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = res.content[0]?.text ?? '';
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      /* error text */
    }
    return { isError: res.isError === true, data, text };
  };
}

async function provided(call: Awaited<ReturnType<typeof connect>>) {
  const start = await call('start_pr_review', { url: URL });
  const reviewId = start.data.reviewId as string;
  const pr = await call('provide_pr', { reviewId, headSha: HEAD, baseSha: BASE, title: 'Discounts', files: [{ path: 'src/cart.js', status: 'modified', patch: PATCH }] });
  return { start, reviewId, pr };
}

describe('pull request review through the agent\'s MCP tools (no local clone)', () => {
  it('says local reviews are off outside a git repo, and points to start_pr_review', async () => {
    const call = await connect();
    const r = await call('plan_review', { flow: 'agents' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/start_pr_review/);
  });

  it('guides the fetch, then refuses to plan until the changed files are provided', async () => {
    const call = await connect();
    const { start, reviewId, pr } = await provided(call);
    expect(start.data.target).toMatchObject({ kind: 'github', owner: 'acme', repo: 'shop', number: 42 });
    expect((start.data.steps as string[]).join(' ')).toMatch(/GitHub MCP/);
    expect(pr.data.needFiles).toEqual(['src/cart.js']);
    expect(pr.data.definitionNames).toContain('applyDiscount');
    const early = await call('plan_review', { flow: 'agents', reviewId });
    expect(early.isError).toBe(true);
    expect(early.text).toMatch(/src\/cart\.js/);
  });

  it('reviews on the shared pipeline: the second pass reads the provided definitions, and posting is handed back to the agent', async () => {
    const call = await connect();
    const { reviewId } = await provided(call);
    await call('provide_files', { reviewId, files: [{ path: 'src/cart.js', content: CART, blobSha: blob(CART) }, { path: 'src/price.js', content: PRICE.trimEnd(), blobSha: blob(PRICE) }] });
    const plan = await call('plan_review', { reviewId, depth: 'single' });
    expect(plan.data.passes).toEqual(['review', 'repository context', 'walkthrough', 'verifier']);
    expect(plan.data.contextPack).toBeUndefined();

    const prompts = async (): Promise<{ id: string; text: string }[]> => {
      const step = await call('review_step', { runId: reviewId });
      const out: { id: string; text: string }[] = [];
      for (const p of (step.data.prompts ?? []) as { promptId: string }[]) out.push({ id: p.promptId, text: (await page(p.promptId)) ?? '' });
      return out;
    };
    const page = async (promptId: string): Promise<string | undefined> => {
      const res = (await client.callTool({ name: 'get_prompt', arguments: { runId: reviewId, promptId } })) as { content: { text: string }[] };
      return res.content[1]?.text;
    };
    const first = await prompts();
    const withDefinitions = first.find((p) => p.text.includes('<definitions>'));
    expect(withDefinitions?.text).toMatch(/### `applyDiscount` at src\/price\.js:1/);
    expect(first.find((p) => p.text.includes('PR title: Discounts') && !p.text.includes('<definitions>'))).toBeDefined();
    for (const p of first) {
      const reply = p.text.startsWith('Summarize') ? '{"overview":"Adds a discount.","files":[],"focus":[]}' : p.text.includes('<definitions>') ? '[{"file":"src/price.js","line":2,"claim":"applyDiscount throws for pct over 100 and total() does not handle it"}]' : '[{"file":"src/cart.js","line":5,"claim":"Loop reads one past the end of items"}]';
      await call('submit_reply', { runId: reviewId, promptId: p.id, reply });
    }
    for (const p of await prompts()) await call('submit_reply', { runId: reviewId, promptId: p.id, reply: '[{"index":0,"keep":true,"confidence":93,"reason":"r"},{"index":1,"keep":true,"confidence":55,"reason":"r"}]' });
    const done = await call('review_step', { runId: reviewId });
    expect(done.data.status).toBe('done');
    // The second finding names a file the diff does not change: kept, and marked so.
    expect((done.data.findings as { file: string; line: number; foundBy?: string; outsideTheDiff?: string }[]).map((f) => [f.file, f.line, f.foundBy, f.outsideTheDiff])).toEqual([
      ['src/cart.js', 5, undefined, undefined],
      ['src/price.js', 2, 'repository-context pass', 'file-not-in-diff'],
    ]);
    expect((done.data.notes as string[]).some((n) => n.includes('1 definition of what this change calls'))).toBe(true);

    const post = await call('post_review', { runId: reviewId, url: URL });
    expect(post.data).toMatchObject({ via: 'agent', selected: 2 });
    expect((await call('post_review', { runId: reviewId, url: 'https://github.com/acme/shop/pull/43' })).text).toMatch(/post it there/);
  });

  it('discards the files of an old head when the pull request moves', async () => {
    const call = await connect();
    const { reviewId } = await provided(call);
    await call('provide_files', { reviewId, files: [{ path: 'src/cart.js', content: CART }] });
    const moved = await call('provide_pr', { reviewId, headSha: 'e'.repeat(40), baseSha: BASE, files: [{ path: 'src/cart.js', status: 'modified', patch: PATCH }] });
    expect(moved.data.discarded).toMatchObject({ files: 1 });
    expect((await call('plan_review', { reviewId })).text).toMatch(/src\/cart\.js/);
    const again = await call('provide_files', { reviewId, files: [{ path: 'src/cart.js', content: CART }] });
    expect(again.data.refused).toEqual([]);
  });

  it('reviews end to end: definitions from provided files, findings on provided lines, posting handed back to the agent', async () => {
    const call = await connect();
    const { reviewId } = await provided(call);
    const files = await call('provide_files', {
      reviewId,
      files: [
        { path: 'src/cart.js', content: CART, blobSha: blob(CART) },
        { path: 'src/price.js', content: PRICE.trimEnd(), blobSha: blob(PRICE) },
      ],
    });
    expect(files.data.stored).toEqual([
      { path: 'src/cart.js', lines: 9, verified: true },
      { path: 'src/price.js', lines: 4, verified: true },
    ]);
    expect(files.data.stillNeeded).toEqual([]);

    const plan = await call('plan_review', { flow: 'agents', reviewId });
    expect(plan.isError).toBe(false);
    expect(plan.data.runId).toBe(reviewId);
    expect(plan.data.contextPackPages).toBe(1);
    expect(plan.data.contextPack).toMatch(/kind="definitions"/);
    expect(plan.data.contextPack).toMatch(/### `applyDiscount` at src\/price\.js:1/);
    expect(plan.data).not.toHaveProperty('remote');

    const ctx = await call('get_context', { runId: reviewId, symbol: 'applyDiscount' });
    expect((ctx.data.definitions as { file: string }[])[0]?.file).toBe('src/price.js');

    const finding = {
      file: 'src/cart.js', startLine: 5, endLine: 6, severity: 'high', category: 'logic',
      reasoning: 'i <= length reads items[length].', claim: 'TypeError: the loop reads one past the end of items.',
      evidence: [{ file: 'src/cart.js', startLine: 5, endLine: 6 }], confidence: 0.9,
    };
    const unprovided = await call('submit_findings', { runId: reviewId, specialist: 'logic', findings: [{ ...finding, evidence: [{ file: 'src/other.js', startLine: 1, endLine: 1 }] }] });
    expect((unprovided.data.rejected as unknown[]).length).toBe(1);
    const specialists = plan.data.specialists as string[];
    for (const s of specialists) await call('submit_findings', { runId: reviewId, specialist: s, findings: s === 'logic' ? [finding] : [] });

    const batch = await call('verify_batch', { runId: reviewId });
    const items = batch.data.findings as { id: string; code: string }[];
    expect(items.find((i) => i.code.includes('i <= items.length'))).toBeDefined();
    const fin = await call('finalize', {
      runId: reviewId,
      batchId: batch.data.batchId,
      verdicts: items.map((i) => ({ findingId: i.id, keep: true, reason: 'No guard.', citation: { file: 'src/cart.js', startLine: 5, endLine: 6 } })),
    });
    expect(fin.isError).toBe(false);

    const wrongPr = await call('post_review', { runId: reviewId, url: 'https://github.com/acme/shop/pull/43' });
    expect(wrongPr.isError).toBe(true);
    await call('post_review', { runId: reviewId, url: URL, includeSuspected: true });
    const post = await call('post_review', { runId: reviewId, url: URL, includeSuspected: true, dryRun: false });
    expect(post.data).toMatchObject({ via: 'agent', commitId: HEAD, handoff: { kind: 'github-pending-review', pullNumber: 42 } });
  });

  it('reviews a file too large to provide from its diff only: hunk lines citable, the rest refused, coverage says so', async () => {
    const call = await connect();
    const { reviewId } = await provided(call);
    const refused = await call('plan_review', { flow: 'agents', reviewId, diffOnly: ['src/price.js'] });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/src\/cart\.js/);
    const notChanged = await call('plan_review', { flow: 'agents', reviewId, diffOnly: ['src/cart.js', 'src/price.js'] });
    expect(notChanged.text).toMatch(/diffOnly: src\/price\.js is not a changed file/);

    const plan = await call('plan_review', { flow: 'agents', reviewId, diffOnly: ['src/cart.js'] });
    expect(plan.isError).toBe(false);
    expect(plan.data.diffOnly).toEqual(['src/cart.js']);
    expect(plan.data.files).toEqual([expect.objectContaining({ path: 'src/cart.js' })]);
    expect(plan.data.contextPack).toMatch(/Reviewed from the diff only.*src\/cart\.js/);

    const finding = {
      file: 'src/cart.js', startLine: 5, endLine: 6, severity: 'high', category: 'logic',
      reasoning: 'i <= length reads items[length].', claim: 'TypeError: the loop reads one past the end of items.',
      evidence: [{ file: 'src/cart.js', startLine: 5, endLine: 6 }], confidence: 0.9,
    };
    const specialists = plan.data.specialists as string[];
    for (const s of specialists) await call('submit_findings', { runId: reviewId, specialist: s, findings: s === 'logic' ? [finding] : [] });
    const batch = await call('verify_batch', { runId: reviewId });
    const items = batch.data.findings as { id: string; code: string }[];
    expect(items[0]?.code).toMatch(/i <= items\.length/);
    const fin = await call('finalize', {
      runId: reviewId,
      batchId: batch.data.batchId,
      verdicts: items.map((i) => ({ findingId: i.id, keep: true, reason: 'No guard.', citation: { file: 'src/cart.js', startLine: 5, endLine: 6 } })),
    });
    expect(fin.isError).toBe(false);
    const coverage = fin.data.coverage as { diffOnly: string[]; notCovered: string[] };
    expect(coverage.diffOnly).toEqual(['src/cart.js']);
    expect(coverage.notCovered.join(' ')).toMatch(/src\/cart\.js: reviewed from its diff hunks only/);
    expect(fin.data.summary).toMatch(/1 from the diff only/);
  });

  it('refuses a finding on a diff-only file that cites lines outside its hunks', async () => {
    const call = await connect();
    const start = await call('start_pr_review', { url: URL });
    const reviewId = start.data.reviewId as string;
    const patch = '@@ -10,2 +10,2 @@ export function total(items) {\n   let sum = 0;\n-  return sum;\n+  return sum * 2;\n';
    await call('provide_pr', { reviewId, headSha: HEAD, baseSha: BASE, files: [{ path: 'src/cart.js', status: 'modified', patch }] });
    const plan = await call('plan_review', { flow: 'agents', reviewId, diffOnly: ['src/cart.js'] });
    const outside = {
      file: 'src/cart.js', startLine: 3, endLine: 11, severity: 'high', category: 'logic',
      reasoning: 'r', claim: 'Doubles the total.', evidence: [{ file: 'src/cart.js', startLine: 3, endLine: 11 }], confidence: 0.8,
    };
    const r = await call('submit_findings', { runId: reviewId, specialist: (plan.data.specialists as string[])[0], findings: [outside] });
    expect(JSON.stringify(r.data.rejected)).toMatch(/src\/cart\.js:3 was not provided/);
  });

  it('refuses diffOnly on a local review', async () => {
    const call = await connect();
    const r = await call('plan_review', { flow: 'agents', diffOnly: ['src/a.ts'] });
    expect(r.isError).toBe(true);
  });

  it('finishes a review when a specialist was stopped, and reports that area as not reviewed', async () => {
    const call = await connect();
    const { reviewId } = await provided(call);
    await call('provide_files', { reviewId, files: [{ path: 'src/cart.js', content: CART }] });
    const plan = await call('plan_review', { flow: 'agents', reviewId });
    const specialists = plan.data.specialists as string[];
    expect(specialists.length).toBeGreaterThan(0);
    for (const s of specialists) {
      const skip = await call('skip_specialist', { runId: reviewId, specialist: s, reason: 'stopped by a safety safeguard' });
      expect(skip.isError).toBe(false);
    }
    const batch = await call('verify_batch', { runId: reviewId });
    const fin = await call('finalize', { runId: reviewId, batchId: batch.data.batchId, verdicts: [] });
    expect(fin.isError).toBe(false);
    const coverage = fin.data.coverage as { notCovered: string[]; specialistsRun: string[] };
    expect(coverage.specialistsRun).toEqual([]);
    expect(coverage.notCovered.join(' ')).toMatch(/did not run \(stopped by a safety safeguard\)/);
    expect(fin.data.summary).toMatch(/not reviewed by:/);
  });

  it('refuses a secret file even when the agent provides it', async () => {
    const call = await connect();
    const { reviewId } = await provided(call);
    const r = await call('provide_files', { reviewId, files: [{ path: '.env', content: 'KEY=1\n' }] });
    expect(r.data.refused).toEqual([{ path: '.env', reason: 'possible secrets: never sent to a model' }]);
  });
});
