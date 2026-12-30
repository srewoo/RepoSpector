#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { checksFile, parseChecks } from './checks.js';
import { ConfigError, resolveConfig } from './config.js';
import { DEFAULT_MODELS, report, runCi } from './run.js';

const HELP = `repospector-ci review [--url <pull or merge request URL>] [--post high|verified|all] [--max-inline 5]
                      [--fail-on high|medium] [--dry-run] [--out result.json]
                      [--check "lint=npm run lint"]... | [--checks-from checks.json]
repospector-ci checks --out checks.json [--check "lint=npm run lint"]...

review: reviews the pull or merge request of this CI job (or --url) and publishes a comment-only review.
--post high (default) publishes only findings the verifier scored 85 or more: on the benchmark 41 of 51
of those were real (30 of 40 on its held-out part). Everything else stays in the job log and --out file.

--fail-on fails the job with exit 2 when a verified finding has at least that impact, and with exit 3
when the review could not check everything (a part of the diff or the verifier's reply was unreadable,
files were left out, findings stayed unchecked): a gate that cannot tell does not pass.

--check runs one of the repository's own lint, type-check or test commands in the current folder before
the review (repeat it for more). A verified finding scored 70 or more with a problem reported within
two lines of it is published too. The folder must be a checkout of the reviewed head commit.
The commands run code from the pull request. They get an environment without tokens or keys, which is
not a sandbox: a process of the same user can read other processes and the runner's files. For pull
requests you do not trust, run "repospector-ci checks" in a step or job that has no secrets and pass
its file with --checks-from.

checks: runs the --check commands (or REPOSPECTOR_CHECKS) and writes their results and the commit they
ran on to --out. It needs no token and no key.

Environment:
  GITHUB_TOKEN | GITLAB_TOKEN         token that may comment on the request (or REPOSPECTOR_HOST_TOKEN)
  ANTHROPIC_API_KEY | OPENAI_API_KEY | GEMINI_API_KEY
  REPOSPECTOR_PROVIDER, REPOSPECTOR_MODEL                    review model (default: the provider's Balanced model)
  REPOSPECTOR_VERIFIER_PROVIDER, REPOSPECTOR_VERIFIER_MODEL  second model that checks the findings (optional)
  REPOSPECTOR_CHECKS                  the same as --check, one "name=command" per line
`;

/** `checks`: the repository's own commands, in a process that was given no token and no key. */
async function runChecksOnly(check: readonly string[] | undefined, out: string | undefined): Promise<number> {
  if (!out) throw new ConfigError('checks needs --out <file>');
  let checks;
  try {
    checks = parseChecks([...(check ?? []), process.env.REPOSPECTOR_CHECKS ?? '']);
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  const file = await checksFile(checks, process.cwd());
  writeFileSync(out, `${JSON.stringify(file, null, 2)}\n`);
  console.log(`[repospector-ci] ${file.results.length} check(s) run at ${file.head.slice(0, 7)}: ${file.results.map((c) => `${c.name} ${c.status}`).join(', ') || 'none'}.`);
  return 0;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    strict: true,
    options: { url: { type: 'string' }, post: { type: 'string' }, 'max-inline': { type: 'string' }, 'fail-on': { type: 'string' }, 'dry-run': { type: 'boolean', default: false }, out: { type: 'string' }, check: { type: 'string', multiple: true }, 'checks-from': { type: 'string' }, help: { type: 'boolean', default: false } },
  });
  if (values.help || (positionals[0] !== 'review' && positionals[0] !== 'checks')) {
    console.log(HELP);
    return values.help ? 0 : 1;
  }
  if (positionals[0] === 'checks') return runChecksOnly(values.check, values.out);
  const config = resolveConfig(process.env, { url: values.url, post: values.post, maxInline: values['max-inline'], dryRun: values['dry-run'], failOn: values['fail-on'], out: values.out, check: values.check, checksFrom: values['checks-from'] }, DEFAULT_MODELS);
  const result = await runCi(config);
  const text = report(result, config);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  if (config.out) writeFileSync(config.out, `${JSON.stringify({ findings: result.run.findings ?? [], notes: result.run.notes, posted: result.posted ?? null, costUsd: result.run.costUsd, incomplete: result.incomplete }, null, 2)}\n`);
  return result.exitCode;
}

try {
  process.exitCode = await main();
} catch (e) {
  // Messages from the hosts and providers never carry tokens or keys (see fetch-client.ts, providers/http.ts).
  console.error(`[repospector-ci] ${e instanceof ConfigError ? 'configuration: ' : ''}${(e as Error).message}`);
  process.exitCode = 1;
}
