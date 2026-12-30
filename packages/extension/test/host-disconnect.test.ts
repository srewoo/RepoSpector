import { describe, expect, it, vi } from 'vitest';
import { disconnectHost, tokenName } from '../src/host-disconnect.js';
import type { HostSetting } from '../src/settings.js';
import { Vault } from '../src/vault.js';
import { fakeArea } from './helpers/fake-chrome.js';

const host: HostSetting = { kind: 'github', origin: 'https://github.com' };

async function setUp(withToken: boolean) {
  const local = fakeArea();
  const vault = new Vault(local, fakeArea(), { iterations: 1000 });
  await vault.setup('correct horse battery staple');
  if (withToken) await vault.setSecret(tokenName(host), 'ghp_x');
  let hosts: readonly HostSetting[] = [host];
  const release = vi.fn(async () => true);
  const deps = { vault, loadHosts: async () => [...hosts], saveHosts: async (h: readonly HostSetting[]) => void (hosts = h), release };
  return { vault, deps, release, hosts: () => hosts };
}

describe('disconnectHost', () => {
  it('removes the token even while the vault is locked', async () => {
    const s = await setUp(true);
    await s.vault.lock();
    expect(await disconnectHost(host, s.deps)).toBe('Disconnected github.com and removed its token and Chrome permission.');
    expect(await s.vault.listSecrets()).toEqual([]);
    expect(s.hosts()).toEqual([]);
  });
  it('does not claim to remove a token there never was', async () => {
    const s = await setUp(false);
    expect(await disconnectHost(host, s.deps)).toBe('Disconnected github.com and removed its Chrome permission.');
  });
});
