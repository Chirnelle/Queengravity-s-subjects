import { afterEach, describe, expect, it, vi } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createQoderCredentialAdapter } from '../hub/providers/qoder';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) {
    const dir = dirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'req056-qoder-'));
  dirs.push(dir);
  return dir;
}

function makeDesktopFixture(dir: string, account: unknown, key: Buffer = Buffer.alloc(32, 7)) {
  fs.mkdirSync(dir, { recursive: true });
  const nonce = Buffer.alloc(12, 4);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(account), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const blob = Buffer.concat([Buffer.from('v10', 'utf8'), nonce, ciphertext, tag]);
  const protectedKey = Buffer.concat([Buffer.from('DPAPI', 'utf8'), Buffer.alloc(8, 2)]);
  const desktopAuthFile = path.join(dir, 'auth.v1.dat');
  const desktopLocalStateFile = path.join(dir, 'Local State');
  fs.writeFileSync(desktopAuthFile, blob);
  fs.writeFileSync(
    desktopLocalStateFile,
    JSON.stringify({ os_crypt: { encrypted_key: protectedKey.toString('base64') } }),
    'utf8',
  );
  return { desktopAuthFile, desktopLocalStateFile, key };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

describe('REQ-056 Qoder credential status async cache', () => {
  it('keeps synchronous injected DPAPI status reads immediate', () => {
    const dir = makeTempDir();
    const fixture = makeDesktopFixture(dir, {
      uid: 'uid-sync',
      token: 'dt-sync-token',
      expiresAt: Date.now() + 3600_000,
    });
    let calls = 0;
    const adapter = createQoderCredentialAdapter('global', {
      pathOverrides: {
        global: {
          desktopAuthFile: fixture.desktopAuthFile,
          desktopLocalStateFile: fixture.desktopLocalStateFile,
          cliAuthFile: path.join(dir, 'no-cli-user'),
          cliMachineIdFile: path.join(dir, 'no-machine-id'),
        },
      },
      dpapiUnprotect: () => {
        calls += 1;
        return fixture.key;
      },
    });
    expect(adapter.getCredentialStatus()).toMatchObject({
      loggedIn: true,
      status: 'logged_in',
    });
    expect(calls).toBeGreaterThan(0);
  });

  it('returns a lightweight fallback while async DPAPI resolves, then caches the desktop status', async () => {
    const dir = makeTempDir();
    const fixture = makeDesktopFixture(dir, {
      uid: 'uid-async',
      token: 'dt-async-token',
      expiresAt: Date.now() + 3600_000,
    });
    let calls = 0;
    const adapter = createQoderCredentialAdapter('global', {
      pathOverrides: {
        global: {
          desktopAuthFile: fixture.desktopAuthFile,
          desktopLocalStateFile: fixture.desktopLocalStateFile,
          cliAuthFile: path.join(dir, 'no-cli-user'),
          cliMachineIdFile: path.join(dir, 'no-machine-id'),
        },
      },
      dpapiUnprotect: async () => {
        calls += 1;
        return fixture.key;
      },
    });

    // First call must not wait on the async DPAPI seam: desktop file exists but is not
    // decrypted yet, so the lightweight fallback status is returned immediately.
    expect(adapter.getCredentialStatus()).toEqual({ loggedIn: false, status: 'invalid' });
    expect(calls).toBe(1);

    // While the async read is still in flight, repeated status reads are deduped.
    expect(adapter.getCredentialStatus()).toEqual({ loggedIn: false, status: 'invalid' });
    expect(calls).toBe(1);

    await flushMicrotasks();

    // Resolved desktop credential is cached for the unchanged file signature.
    expect(adapter.getCredentialStatus()).toMatchObject({
      loggedIn: true,
      status: 'logged_in',
    });
    expect(adapter.getCredentialStatus()).toMatchObject({
      loggedIn: true,
      status: 'logged_in',
    });
    expect(calls).toBe(1);
  });
});
