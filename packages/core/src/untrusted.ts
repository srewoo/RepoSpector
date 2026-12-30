const TAG = 'untrusted-repo-content';

/**
 * Wrap repo content as data for a model. Any delimiter text inside the content is neutralized,
 * so content cannot close the block early and place text outside it.
 */
export function wrapUntrusted(kind: string, content: string): string {
  const safe = content.replace(/<(\/?)(untrusted-repo-content)/gi, '<$1​$2');
  return `<${TAG} kind="${kind}">\n${safe}\n</${TAG}>`;
}

/** The block tags the review prompts use around data. */
const PROMPT_TAGS = 'diff|description|definitions|findings|finding|rules|issues|review|file';
const CLOSING_TAG = new RegExp(`</(?=(?:${PROMPT_TAGS})\\s*>)`, 'gi');

/**
 * Data for a `<tag>` block of a review prompt. A closing tag of one of the prompt's own blocks
 * inside the data is neutralized (a zero-width space after `<`), so the data cannot end its block
 * early and place text where instructions go. Data without such a tag is returned unchanged, so the
 * measured prompts stay byte-identical for ordinary pull requests.
 */
export function inert(data: string): string {
  return data.replace(CLOSING_TAG, '<​/');
}

/** A value for one prompt line (the PR title, a path): no line breaks, and inert. */
export function oneLine(value: string): string {
  return inert(value.replace(/[\r\n\u2028\u2029]+/g, ' '));
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, // GitHub tokens
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g, // GitLab PAT
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, // Slack
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g, // Anthropic / OpenAI keys
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
];

/**
 * A private-key block. The body never crosses into another file of a diff or another BEGIN line and
 * is bounded, so two markers far apart (a BEGIN comment in one file, an END comment in another)
 * cannot make the code between them disappear from a review.
 */
const PRIVATE_KEY = /(-----BEGIN [A-Z ]*PRIVATE KEY-----)((?:(?!-----BEGIN |^diff --git )[\s\S]){0,10000}?)(-----END [A-Z ]*PRIVATE KEY-----)/gm;

/**
 * A line of key material: base64 (padding only at the end, so `isAdmin=true` is not one) or a PEM
 * header, with an optional diff prefix and quoting.
 */
const KEY_LINE = /^([+\- ]?)[\s"']*([A-Za-z0-9+/]+={0,2}|(?:Proc-Type|DEK-Info):.*?)[\s"',;+\\n]*$/;
/** Key lines are 64 characters; only the last one before END is shorter. */
const KEY_LINE_MIN = 20;

/**
 * Redact high-confidence secret formats. Keeps line count so line numbers stay valid, and keeps each
 * line's diff prefix so a redacted diff still parses. Inside a private-key block only lines that
 * look like key material are redacted: anything else there is code, and stays reviewable.
 */
export function redactSecrets(text: string): string {
  let out = text.replace(PRIVATE_KEY, (_m, begin: string, body: string, end: string) => {
    const lines = body.split('\n').map((l, i, all) => {
      if (i === 0 || i === all.length - 1) return l;
      const key = KEY_LINE.exec(l);
      const material = key && ((key[2] ?? '').length >= KEY_LINE_MIN || i === all.length - 2);
      return material ? `${key[1] ?? ''}[REDACTED]` : l;
    });
    return `${begin}${lines.join('\n')}${end}`;
  });
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[REDACTED]');
  return out;
}

const SECRET_FILE = /(^|\/)(\.env(\.(?!example$|sample$|template$)[\w.-]+)?|id_(rsa|dsa|ecdsa|ed25519)|\.npmrc|\.pypirc|\.netrc|credentials(\.json)?)$|\.(pem|key|p12|pfx|keystore|jks)$/i;

/** Files whose whole content is likely secret; never sent to a model. */
export function isSecretPath(path: string): boolean {
  return SECRET_FILE.test(path);
}
