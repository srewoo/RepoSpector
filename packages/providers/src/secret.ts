import { ProviderError } from './types.js';

/**
 * The key as it can go in a header: outer whitespace trimmed (fetch trims it anyway). Anything else
 * that is not printable ASCII is refused here, because fetch quotes the whole header value in the
 * error it throws for one.
 */
export function cleanKey(apiKey: string, label: string): string {
  const key = apiKey.trim();
  if (!/^[\x21-\x7e]*$/.test(key)) throw new ProviderError('auth', `${label}: the API key contains spaces, line breaks or other characters a key cannot have. Copy it again.`);
  return key;
}

/** Any text that may end up in an error message, with the key removed. */
export function scrub(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join('[key]') : text;
}
