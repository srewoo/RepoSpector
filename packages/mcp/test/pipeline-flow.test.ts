import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CreateMessageRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RECALL_PROMPT, VERIFY_PROMPT } from '@repospector/core';
import { createServer, type ServerOptions } from '../src/server.js';
import { git, makeRepo } from './helpers.js';

interface CallResult {
  isError: boolean;
  data: Record<string, unknown>;
  /** Every text block of the result, in order. */
  blocks: string[];
  text: string;
}

type Kind = 'summary' | 'verify' | 'rules' | 'security' | 'tests' | 'concurrency' | 'duplication' | 'review';

const kindOf = (prompt: string): Kind =>
  prompt.startsWith('Summarize')
    ? 'summary'
    : prompt.includes('<findings>')
      ? 'verify'
      : prompt.startsWith('<rules>')
        ? 'rules'
        : (['security', 'tests', 'concurrency', 'duplication'] as const).find((area) => prompt.includes(`one kind only: ${area}`)) ?? 'review';

const OFF_BY_ONE = '[{"file":"src/cart.js","line":3,"claim":"Loop runs to i <= items.length, so the last pass reads items[length] and throws"}]';
const ANSWERS: Record<Kind, string> = {
  summary: '{"overview":"Changes the loop bound in total().","files":[{"path":"src/cart.js","change":"loop bound"}],"focus":[]}',
  review: OFF_BY_ONE,
  rules: '[]',
  security: '[]',
  tests: '[]',
  concurrency: '[]',
  duplication: '[]',
  verify: '[{"index":0,"keep":true,"confidence":95,"impact":"high","reason":"line 3 reads one past the end"}]',
};

async function connect(over: Partial<ServerOptions> = {}, sampling?: (prompt: string) => string) {
  const root = over.root ?? makeRepo().root;
  const cacheDir = over.cacheDir ?? mkdtempSync(join(tmpdir(), 'rs-cache-'));
  const server = await createServer({ root, cacheDir, graphWaitMs: 30_000, settleMs: 20, ...over });
  const client = new Client({ name: 'test', version: '0.0.0' }, sampling ? { capabilities: { sampling: {} } } : {});
  if (sampling) {
    client.setRequestHandler(CreateMessageRequestSchema, async (req) => {
      const first = req.params.messages[0]?.content;
      const prompt = first && !Array.isArray(first) && first.type === 'text' ? first.text : '';
      return { model: 'client-model', role: 'assistant' as const, content: { type: 'text' as const, text: sampling(prompt) } };
    });
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<CallResult> => {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const blocks = res.content.map((c) => c.text);
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(blocks[0] ?? '') as Record<string, unknown>;
    } catch {
      /* errors and prompt pages are plain text */
    }
    return { isError: res.isError === true, data, blocks, text: blocks[0] ?? '' };
  };
  /** The whole prompt, read page by page like a subagent would. */
  const readPrompt = async (runId: string, promptId: string, pages: number): Promise<string> => {
    let text = '';
    for (let page = 1; page <= pages; page++) text += (await call('get_prompt', { runId, promptId, page })).blocks[1] ?? '';
    return text;
  };
  /** Answers every waiting prompt (as subagents would) and returns the kinds that were asked. */
  const answer = async (step: CallResult, answers: Partial<Record<Kind, string | { failed: string }>> = {}): Promise<Kind[]> => {
    const runId = step.data.runId as string;
    const kinds: Kind[] = [];
    for (const p of step.data.prompts as { promptId: string; pages: number }[]) {
      const kind = kindOf(await readPrompt(runId, p.promptId, p.pages));
      kinds.push(kind);
      const a = answers[kind] ?? ANSWERS[kind];
      const sent = await call('submit_reply', { runId, promptId: p.promptId, ...(typeof a === 'string' ? { reply: a } : a) });
      expect(sent.isError).toBe(false);
    }
    return kinds.sort();
  };
  return { call, answer, readPrompt, root, cacheDir };
}

type Finding = { id: string; file: string; line: number; status: string; confidence: number; highConfidence?: boolean; foundBy?: string; category: string };

describe('MCP review on the shared pipeline (review_step)', () => {
  it('plans without the context pack, runs the passes on handed-in answers, and returns ranked findings', async () => {
    const { call, answer, readPrompt } = await connect();
    // The change is a few lines, so the default depth runs the review pass alone; deep adds every focused pass.
    expect((await call('plan_review')).data.passes).toEqual(['review', 'team rules', 'walkthrough', 'verifier']);
    const plan = await call('plan_review', { depth: 'deep' });
    const runId = plan.data.runId as string;
    expect(plan.data.contextPack).toBeUndefined();
    expect(plan.data.inputs).toBeUndefined();
    expect(plan.data.passes).toEqual(['review', 'team rules', 'security', 'concurrency', 'tests', 'duplication', 'walkthrough', 'verifier']);
    expect(plan.data.next).toMatch(/review_step/);

    const first = await call('review_step', { runId });
    expect(first.data.status).toBe('prompts');
    expect(first.data.subagentBrief).toMatch(/get_prompt.*submit_reply/s);
    const prompts = first.data.prompts as { promptId: string; pages: number }[];
    const texts = await Promise.all(prompts.map((p) => readPrompt(runId, p.promptId, p.pages)));
    // The review prompt is the extension's measured one, word for word, around this change's diff.
    const review = texts.find((t) => kindOf(t) === 'review') ?? '';
    expect(review.startsWith(`${RECALL_PROMPT}\n\nPR title: `)).toBe(true);
    expect(review).toMatch(/<diff>\n[\s\S]*i <= items\.length[\s\S]*<\/diff>$/);
    expect(texts.find((t) => kindOf(t) === 'rules')).toMatch(/Never log card numbers/);

    expect(await answer(first)).toEqual(['concurrency', 'duplication', 'review', 'rules', 'security', 'summary', 'tests']);
    const second = await call('review_step', { runId });
    expect(second.data.status).toBe('prompts');
    const verify = second.data.prompts as { promptId: string; pages: number }[];
    expect(verify).toHaveLength(1);
    const verifyText = await readPrompt(runId, verify[0]?.promptId ?? '', verify[0]?.pages ?? 1);
    expect(verifyText.startsWith(VERIFY_PROMPT)).toBe(true);
    expect(await answer(second)).toEqual(['verify']);

    const done = await call('review_step', { runId });
    expect(done.data.status).toBe('done');
    const findings = done.data.findings as Finding[];
    expect(findings.map((f) => [f.file, f.line, f.status, f.confidence, f.highConfidence])).toEqual([['src/cart.js', 3, 'verified', 95, true]]);
    expect(done.data.walkthrough).toMatchObject({ overview: 'Changes the loop bound in total().' });
    expect(done.data.summary).toMatch(/^1 high-confidence, 1 verified, 0 suspected and 0 unchecked/);
    expect((done.data.coverage as { passes: string[]; reviewedFiles: string[] }).reviewedFiles).toContain('src/cart.js');
    expect((done.data.notes as string[]).some((n) => n.includes('team rules in CLAUDE.md (as they are in the reviewed revision)'))).toBe(true);
    // Calling again after the end returns the same result.
    expect(((await call('review_step', { runId })).data.findings as Finding[])[0]?.id).toBe(findings[0]?.id);

    // The finished review feeds feedback and the re-review history, like the other flow.
    const fb = await call('record_feedback', { runId, findingId: findings[0]?.id, reaction: 'accepted' });
    expect(fb.data.recorded).toEqual({ findingId: findings[0]?.id, reaction: 'accepted' });
    const again = await call('plan_review');
    expect(again.data.previousReview).toMatchObject({ findings: 1 });
  });

  it('runs only the review pass (no focused passes) at depth single, whatever the risk', async () => {
    const { call, answer } = await connect();
    const plan = await call('plan_review', { depth: 'single' });
    expect(plan.data.passes).toEqual(['review', 'team rules', 'walkthrough', 'verifier']);
    const first = await call('review_step', { runId: plan.data.runId });
    expect(await answer(first)).toEqual(['review', 'rules', 'summary']);
  });

  it('marks a finding only a focused pass reported, and keeps suspected findings last', async () => {
    const { call, answer } = await connect();
    const runId = (await call('plan_review', { depth: 'deep' })).data.runId as string;
    await answer(await call('review_step', { runId }), { security: '[{"file":"src/new.js","line":1,"claim":"Exports a hard-coded credential"}]' });
    await answer(await call('review_step', { runId }), { verify: '[{"index":0,"keep":true,"confidence":80,"reason":"r"},{"index":1,"keep":false,"confidence":10,"reason":"x is a number, not a credential"}]' });
    const done = await call('review_step', { runId });
    expect((done.data.findings as Finding[]).map((f) => [f.file, f.status, f.foundBy, f.category])).toEqual([
      ['src/cart.js', 'verified', undefined, 'logic'],
      ['src/new.js', 'suspected', 'security pass', 'security'],
    ]);
  });

  it('goes on without a pass that could not be answered, and fails (retryably) without the review pass', async () => {
    const { call, answer } = await connect();
    const runId = (await call('plan_review', { depth: 'deep' })).data.runId as string;
    await answer(await call('review_step', { runId }), { tests: { failed: 'stopped by a safeguard twice' } });
    await answer(await call('review_step', { runId }));
    const done = await call('review_step', { runId });
    expect(done.data.status).toBe('done');
    expect((done.data.notes as string[]).some((n) => n.includes('tests pass did not run'))).toBe(true);

    const run2 = (await call('plan_review', { depth: 'single' })).data.runId as string;
    await answer(await call('review_step', { runId: run2 }), { review: 'I could not produce JSON, sorry.' });
    const failed = await call('review_step', { runId: run2 });
    expect(failed.data.status).toBe('failed');
    expect(failed.data.error).toMatch(/could not be read as a list of findings/);
    // Trying again asks only for the review pass: the walkthrough and rules answers were kept.
    const retry = await call('review_step', { runId: run2 });
    expect(await answer(retry)).toEqual(['review']);
  });

  it('refuses answers for prompts it did not ask, and keeps the first answer to a prompt', async () => {
    const { call } = await connect();
    const runId = (await call('plan_review', { depth: 'single' })).data.runId as string;
    const step = await call('review_step', { runId });
    const id = (step.data.prompts as { promptId: string }[])[0]?.promptId;
    expect((await call('submit_reply', { runId, promptId: 'p000000000000', reply: '[]' })).text).toMatch(/no prompt p000000000000 in this run; waiting for: p/);
    expect((await call('submit_reply', { runId, promptId: id })).text).toMatch(/exactly one of reply or failed/);
    expect((await call('submit_reply', { runId, promptId: id, reply: '[]' })).data.accepted).toBe(true);
    expect((await call('submit_reply', { runId, promptId: id, reply: '[{"x":1}]' })).data).toMatchObject({ accepted: false, note: expect.stringMatching(/first answer stands/) });
    expect((await call('get_prompt', { runId, promptId: id })).text).toMatch(/may already be answered/);
  });

  it('keeps the two flows apart', async () => {
    const { call } = await connect();
    const pipeline = (await call('plan_review')).data.runId as string;
    expect((await call('submit_findings', { runId: pipeline, specialist: 'logic', findings: [] })).text).toMatch(/reviewed with review_step/);
    expect((await call('verify_batch', { runId: pipeline })).text).toMatch(/reviewed with review_step/);
    const agents = (await call('plan_review', { flow: 'agents' })).data.runId as string;
    expect((await call('review_step', { runId: agents })).text).toMatch(/planned with flow "agents"/);
  });

  it('takes issues and check results before the review starts, and not after', async () => {
    const { call, answer } = await connect();
    const runId = (await call('plan_review', { depth: 'single' })).data.runId as string;
    await call('provide_issues', { runId, issues: [{ ref: '#7', title: 'Total must include every item', body: 'The last item is skipped.' }] });
    await call('submit_check_results', { runId, checks: [{ name: 'lint', status: 'failed', annotations: [{ file: 'src/cart.js', line: 3, level: 'error', message: 'loop bound' }] }] });
    const first = await call('review_step', { runId });
    expect((await call('provide_issues', { runId, issues: [{ ref: '#8', title: 't', body: 'b' }] })).text).toMatch(/already provided|has started/);
    expect((await call('submit_check_results', { runId, checks: [{ name: 'x' }] })).text).toMatch(/has started/);
    // The linked issue adds a pass; the walkthrough, rules and review run as before.
    expect((await answer(first)).length).toBe(4);
    await answer(await call('review_step', { runId }));
    const done = await call('review_step', { runId });
    const findings = done.data.findings as (Finding & { alsoFlaggedBy?: unknown })[];
    // The model's finding at the linted line is tagged; the check's own problem is also a finding.
    expect(findings.find((f) => f.category === 'logic')?.alsoFlaggedBy).toBeDefined();
    expect(findings.some((f) => f.foundBy === 'a submitted check result')).toBe(true);
    expect((done.data.coverage as { notCovered: string[] }).notCovered.some((n) => n.startsWith('requirements') || n.startsWith('checks'))).toBe(false);
  });

  it('resumes after a server restart: finished passes are kept and only the rest is asked again', async () => {
    const first = await connect();
    const runId = (await first.call('plan_review', { depth: 'deep' })).data.runId as string;
    const step = await first.call('review_step', { runId });
    // Only the review pass is answered before the server "stops".
    for (const p of step.data.prompts as { promptId: string; pages: number }[]) {
      if (kindOf(await first.readPrompt(runId, p.promptId, p.pages)) === 'review') await first.call('submit_reply', { runId, promptId: p.promptId, reply: OFF_BY_ONE });
    }
    await new Promise((r) => setTimeout(r, 100));
    const file = join(first.cacheDir, 'runs', `${runId}.json`);
    expect(existsSync(file)).toBe(true);
    expect((JSON.parse(readFileSync(file, 'utf8')) as { record: { review: unknown[] } }).record.review).toHaveLength(1);

    const second = await connect({ root: first.root, cacheDir: first.cacheDir });
    const resumed = await second.call('review_step', { runId });
    expect(resumed.data.status).toBe('prompts');
    expect(await second.answer(resumed)).toEqual(['concurrency', 'duplication', 'rules', 'security', 'summary', 'tests']);
    await second.answer(await second.call('review_step', { runId }));
    const done = await second.call('review_step', { runId });
    expect(done.data.status).toBe('done');
    expect(done.data.findings).toHaveLength(1);
    // A finished review keeps no code on disk.
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { record: { diff?: string }; plan: { reviewedDiff: string; inputs: { rules: { text: string } } } };
    expect(stored.record.diff).toBeUndefined();
    expect(stored.plan.reviewedDiff).toBe('');
    expect(stored.plan.inputs.rules.text).toBe('');
    // A different clone cannot open it.
    const other = await connect({ cacheDir: first.cacheDir });
    expect((await other.call('review_step', { runId })).text).toMatch(/unknown run/);
  });

  it('posts a finished review as a draft handed to the agent, and refuses before the review is done', async () => {
    const { root } = makeRepo();
    git(root, 'checkout', '-q', '-b', 'feature');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'feature');
    const { call, answer } = await connect({ root });
    const runId = (await call('plan_review', { depth: 'single', head: 'HEAD', base: 'main' })).data.runId as string;
    const url = 'https://github.com/o/r/pull/5';
    expect((await call('post_review', { runId, url, via: 'agent' })).text).toMatch(/finish the review before posting/);
    await answer(await call('review_step', { runId }));
    await answer(await call('review_step', { runId }));
    expect((await call('review_step', { runId })).data.status).toBe('done');
    await call('post_review', { runId, url, via: 'agent' });
    const post = await call('post_review', { runId, url, via: 'agent', dryRun: false });
    expect(post.isError).toBe(false);
    expect(post.data).toMatchObject({ via: 'agent', selected: 1, posted: 0 });
    const handoff = post.data.handoff as { kind: string; body: string; comments: { path: string; line: number; body: string }[] };
    expect(handoff.kind).toBe('github-pending-review');
    expect(handoff.comments).toHaveLength(1);
    expect(handoff.comments[0]).toMatchObject({ path: 'src/cart.js', line: 3 });
    expect(handoff.comments[0]?.body).toMatch(/Loop runs to i <= items\.length/);
    // The walkthrough the pipeline wrote heads the review body.
    expect(handoff.body).toMatch(/Changes the loop bound in total\(\)/);
  });

  it('asks the client through MCP sampling when that is turned on and offered: no prompts are handed out', async () => {
    const asked: Kind[] = [];
    const { call } = await connect({ modelTransport: 'sampling' }, (prompt) => {
      asked.push(kindOf(prompt));
      return ANSWERS[kindOf(prompt)];
    });
    const runId = (await call('plan_review', { depth: 'single' })).data.runId as string;
    let step = await call('review_step', { runId });
    for (let i = 0; i < 20 && step.data.status === 'running'; i++) step = await call('review_step', { runId, waitSeconds: 2 });
    expect(step.data.status).toBe('done');
    expect(asked.sort()).toEqual(['review', 'rules', 'summary', 'verify']);
    expect(step.data.findings).toHaveLength(1);
  });

  it('falls back to handing out prompts when sampling is asked for but the client does not offer it', async () => {
    const { call } = await connect({ modelTransport: 'sampling' });
    const runId = (await call('plan_review', { depth: 'single' })).data.runId as string;
    expect((await call('review_step', { runId })).data.status).toBe('prompts');
  });
});
