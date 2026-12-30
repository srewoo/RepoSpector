import { parseReviewUrl, type ReviewTarget } from '@repospector/core';
import { parseChecks, type LocalCheck } from './checks.js';

export type CiProviderId = 'anthropic' | 'openai' | 'gemini';

export interface ModelRef {
  readonly provider: CiProviderId;
  readonly model: string;
  readonly apiKey: string;
}

export interface CiConfig {
  readonly target: ReviewTarget;
  /** REST API root of the git host. */
  readonly apiBase: string;
  readonly hostToken: string;
  readonly review: ModelRef;
  /** A second model for the verifier; ideally another provider. */
  readonly verifier?: ModelRef | undefined;
  /**
   * Which findings are published. high (default): verified with a verifier confidence of 85 or more,
   * the tier where 41 of 51 were real on the benchmark (30 of 40 on its held-out part). verified: all the verifier could not
   * disprove. all: everything, suspected ones included.
   */
  readonly post: 'high' | 'verified' | 'all';
  readonly maxInline: number;
  /** Review and print the result; publish nothing. */
  readonly dryRun: boolean;
  /** Exit with status 2 when a verified finding has at least this impact, and 3 when the review could not check everything. */
  readonly failOn?: 'high' | 'medium' | undefined;
  readonly out?: string | undefined;
  /**
   * The repository's own lint, type-check or test commands, run in the checkout before the review.
   * A problem they report at the place of a finding scored 70+ lifts it into the published tier. Needs the reviewed head commit checked out.
   */
  readonly checks: readonly LocalCheck[];
  /** A file written by `repospector-ci checks` in a step without secrets; used instead of running `checks` here. */
  readonly checksFrom?: string | undefined;
}

export class ConfigError extends Error {}

type Env = Readonly<Record<string, string | undefined>>;

const KEY_ENV: Record<CiProviderId, string> = { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', gemini: 'GEMINI_API_KEY' };
const PROVIDERS = Object.keys(KEY_ENV) as CiProviderId[];
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

export interface CliFlags {
  readonly url?: string | undefined;
  readonly post?: string | undefined;
  readonly maxInline?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly failOn?: string | undefined;
  readonly out?: string | undefined;
  readonly check?: readonly string[] | undefined;
  readonly checksFrom?: string | undefined;
}

/** The pull or merge request this CI job runs for: --url, else GitHub Actions or GitLab CI variables. */
export function targetFromEnv(env: Env, url?: string): ReviewTarget {
  if (url) return parseReviewUrl(url);
  const pr = env.GITHUB_REF?.match(/^refs\/pull\/(\d{1,9})\//)?.[1];
  if (env.GITHUB_REPOSITORY && pr) return parseReviewUrl(`${env.GITHUB_SERVER_URL || 'https://github.com'}/${env.GITHUB_REPOSITORY}/pull/${pr}`);
  if (env.CI_SERVER_URL && env.CI_PROJECT_PATH && env.CI_MERGE_REQUEST_IID) return parseReviewUrl(`${env.CI_SERVER_URL}/${env.CI_PROJECT_PATH}/-/merge_requests/${env.CI_MERGE_REQUEST_IID}`);
  throw new ConfigError('no pull or merge request found: pass --url, or run on a pull_request event (GitHub Actions) or a merge request pipeline (GitLab CI)');
}

export function apiBaseFor(target: ReviewTarget, env: Env = {}): string {
  if (target.kind === 'gitlab') return env.CI_API_V4_URL && env.CI_SERVER_URL === `https://${target.host}` ? env.CI_API_V4_URL : `https://${target.host}/api/v4`;
  if (env.GITHUB_API_URL && env.GITHUB_SERVER_URL === `https://${target.host}`) return env.GITHUB_API_URL;
  return target.host === 'github.com' ? 'https://api.github.com' : `https://${target.host}/api/v3`;
}

function modelRef(env: Env, providerVar: string, modelVar: string, defaults: Record<CiProviderId, string>, required: boolean): ModelRef | undefined {
  // CI systems pass unset inputs as empty strings: empty means not given, everywhere below.
  const named = env[providerVar]?.toLowerCase() || undefined;
  if (named && !PROVIDERS.includes(named as CiProviderId)) throw new ConfigError(`${providerVar} must be one of ${PROVIDERS.join(', ')}`);
  // Without a named provider, the review uses the first provider whose key is set.
  const provider = (named as CiProviderId | undefined) ?? (required ? PROVIDERS.find((p) => env[KEY_ENV[p]]) : undefined);
  if (!provider) {
    if (required) throw new ConfigError(`no model key found: set one of ${Object.values(KEY_ENV).join(', ')}`);
    return undefined;
  }
  const apiKey = env[KEY_ENV[provider]];
  if (!apiKey) throw new ConfigError(`${providerVar} is ${provider} but ${KEY_ENV[provider]} is not set`);
  const model = env[modelVar] || defaults[provider];
  if (!MODEL_ID.test(model)) throw new ConfigError(`${modelVar} is not a valid model id`);
  return { provider, model, apiKey };
}

/** Everything a CI run needs, from flags and environment. Throws ConfigError with what to set. */
export function resolveConfig(env: Env, flags: CliFlags, defaults: Record<CiProviderId, string>): CiConfig {
  const target = targetFromEnv(env, flags.url);
  const hostToken = env.REPOSPECTOR_HOST_TOKEN || (target.kind === 'github' ? env.GITHUB_TOKEN : env.GITLAB_TOKEN);
  if (!hostToken) throw new ConfigError(target.kind === 'github' ? 'GITHUB_TOKEN is not set (needs pull-requests: write)' : 'GITLAB_TOKEN is not set (a project or personal access token with the api scope; the CI job token cannot post notes)');
  if (flags.post !== undefined && flags.post !== 'high' && flags.post !== 'verified' && flags.post !== 'all') throw new ConfigError('--post must be high, verified or all');
  const maxInline = flags.maxInline === undefined ? 5 : Number(flags.maxInline);
  if (!Number.isInteger(maxInline) || maxInline < 0 || maxInline > 50) throw new ConfigError('--max-inline must be a whole number from 0 to 50');
  if (flags.failOn !== undefined && flags.failOn !== 'high' && flags.failOn !== 'medium') throw new ConfigError('--fail-on must be high or medium');
  const review = modelRef(env, 'REPOSPECTOR_PROVIDER', 'REPOSPECTOR_MODEL', defaults, true) as ModelRef;
  const verifier = env.REPOSPECTOR_VERIFIER_PROVIDER ? modelRef(env, 'REPOSPECTOR_VERIFIER_PROVIDER', 'REPOSPECTOR_VERIFIER_MODEL', defaults, false) : undefined;
  let checks: LocalCheck[];
  try {
    checks = parseChecks([...(flags.check ?? []), env.REPOSPECTOR_CHECKS ?? '']);
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  return { target, apiBase: apiBaseFor(target, env), hostToken, review, verifier, post: flags.post ?? 'high', maxInline, dryRun: flags.dryRun ?? false, failOn: flags.failOn, out: flags.out, checks: flags.checksFrom ? [] : checks, checksFrom: flags.checksFrom || undefined };
}
