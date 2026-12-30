import { hostOrigins, type HostSetting } from './settings.js';
import type { Vault } from './vault.js';

export const tokenName = (h: HostSetting): string => `host:${h.origin}`;

export interface DisconnectDeps {
  readonly vault: Vault;
  readonly loadHosts: () => Promise<HostSetting[]>;
  readonly saveHosts: (hosts: readonly HostSetting[]) => Promise<void>;
  /** Gives back Chrome permission for these origins. */
  readonly release: (origins: string[]) => Promise<boolean>;
}

/**
 * Removes the host, its token, and the Chrome permission no other host still needs. Removing a
 * token needs no key, so it happens while the vault is locked too; a token left behind would be
 * used again if the host were reconnected. Returns the sentence to show.
 */
export async function disconnectHost(h: HostSetting, deps: DisconnectDeps): Promise<string> {
  // The token goes first: if that fails, the host stays listed and the user can try again.
  const hadToken = (await deps.vault.listSecrets()).includes(tokenName(h));
  if (hadToken) await deps.vault.removeSecret(tokenName(h));
  const rest = (await deps.loadHosts()).filter((x) => x.origin !== h.origin);
  await deps.saveHosts(rest);
  const stillUsed = new Set(rest.flatMap(hostOrigins));
  const release = hostOrigins(h).filter((o) => !stillUsed.has(o));
  // The host and token are gone either way; failing to release the permission is not worth an error.
  const released = release.length === 0 || (await deps.release(release).catch(() => false));
  const removed = [...(hadToken ? ['token'] : []), ...(released ? ['Chrome permission'] : [])];
  return `Disconnected ${h.origin.replace(/^https:\/\//, '')}${removed.length ? ` and removed its ${removed.join(' and ')}` : ''}.`;
}
