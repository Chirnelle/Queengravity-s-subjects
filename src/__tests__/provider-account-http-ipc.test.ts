import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { accountKeyForProvider } from '../hub/providers/types';

const dirs: string[] = [];
const runtimes: HubRuntime[] = [];

afterEach(async () => {
  for (const rt of runtimes.splice(0)) await rt.stop();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-acct-http-ipc-'));
  dirs.push(dir);
  return dir;
}

function hubFetch(
  port: number,
  token: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) });
          } catch {
            resolve({ status: res.statusCode ?? 0, json: text });
          }
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function makeRuntime(): Promise<{ runtime: HubRuntime; dataDir: string }> {
  const dataDir = makeDataDir();
  const runtime = await createHubRuntime({ dataDir, cliReady: true, watch: false, env: {} });
  runtimes.push(runtime);
  return { runtime, dataDir };
}

const PUBLIC_KEYS = ['accountId', 'accountKey', 'active', 'label', 'providerId'];

describe('REQ-014 provider account HTTP routes + snapshot projection', () => {
  it('GET lists the four sanitized default slots', async () => {
    const { runtime } = await makeRuntime();
    const res = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/providers/accounts');
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.accounts).toHaveLength(4);
    for (const a of res.json.accounts) {
      expect(a).toMatchObject({ accountId: 'default', active: true, label: 'Default' });
      expect(Object.keys(a).sort()).toEqual(PUBLIC_KEYS);
    }
    expect(res.json.activeByProvider).toEqual({
      'trae-cn': accountKeyForProvider('trae-cn'),
      'trae-global': accountKeyForProvider('trae-global'),
      'qoder-cn': accountKeyForProvider('qoder-cn'),
      'qoder-global': accountKeyForProvider('qoder-global'),
    });
    expect(JSON.stringify(res.json)).not.toMatch(/profileDir|accessToken|TRAE_HOME|QODER_CONFIG_DIR/);
  });

  it('POST add creates the private profile dir and returns a sanitized account', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/accounts', {
      action: 'add',
      providerId: 'trae-cn',
      accountId: 'acct-1',
      label: 'My Account',
    });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.account).toMatchObject({
      providerId: 'trae-cn',
      accountId: 'acct-1',
      label: 'My Account',
      active: false,
    });
    expect(res.json.account.accountKey).toBe(accountKeyForProvider('trae-cn', 'acct-1'));
    expect(Object.keys(res.json.account).sort()).toEqual(PUBLIC_KEYS);
    expect(fs.statSync(path.join(dataDir, 'hub', 'profiles', 'trae-cn', 'acct-1')).isDirectory()).toBe(true);
    expect(JSON.stringify(res.json)).not.toMatch(/profileDir|accessToken|TRAE_HOME/);
  });

  it('POST activate syncs activeByProvider, snapshot.providerAccounts and providerCheckins.accountKey', async () => {
    const { runtime } = await makeRuntime();
    const added = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/accounts', {
      action: 'add',
      providerId: 'trae-cn',
      accountId: 'acct-2',
    });
    expect(added.status).toBe(200);
    const key = added.json.account.accountKey;
    const switched = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/accounts', {
      action: 'activate',
      accountKey: key,
    });
    expect(switched.status).toBe(200);
    expect(switched.json.account).toMatchObject({ accountKey: key, active: true });
    const list = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/providers/accounts');
    expect(list.json.activeByProvider['trae-cn']).toBe(key);
    const snap = runtime.getPublicSnapshot();
    const slots = snap.providerAccounts?.['trae-cn'] ?? [];
    expect(slots).toHaveLength(2);
    expect(slots.find((a) => a.accountKey === key)?.active).toBe(true);
    expect(slots.find((a) => a.accountId === 'default')?.active).toBe(false);
    expect(snap.providerCheckins?.['trae-cn']?.accountKey).toBe(key);
  });

  it('POST remove rejects default and deletes a custom slot', async () => {
    const { runtime } = await makeRuntime();
    const def = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/accounts', {
      action: 'remove',
      accountKey: accountKeyForProvider('trae-cn'),
    });
    expect(def.status).toBe(400);
    expect(def.json).toMatchObject({ ok: false, error: 'DEFAULT_IMMUTABLE' });
    const added = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/accounts', {
      action: 'add',
      providerId: 'trae-cn',
      accountId: 'acct-3',
    });
    expect(added.status).toBe(200);
    const removed = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/accounts', {
      action: 'remove',
      accountKey: added.json.account.accountKey,
    });
    expect(removed.status).toBe(200);
    expect(removed.json).toEqual({ ok: true });
    const after = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/providers/accounts');
    expect(after.json.accounts.some((a) => a.accountId === 'acct-3')).toBe(false);
  });

  it('maps invalid inputs and unknown actions to structured 4xx responses', async () => {
    const { runtime } = await makeRuntime();
    const unknown = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/accounts', {
      action: 'bogus',
    });
    expect(unknown.status).toBe(400);
    expect(unknown.json).toEqual({ ok: false, error: 'unknown_action' });
    const badProvider = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/accounts', {
      action: 'add',
      providerId: 'bogus-cn',
      accountId: 'x',
    });
    expect(badProvider.status).toBe(400);
    expect(badProvider.json).toMatchObject({ ok: false, error: 'invalid_provider' });
    const missing = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/accounts', {
      action: 'remove',
      accountKey: 'trae:cn:nope',
    });
    expect(missing.status).toBe(404);
    expect(missing.json).toMatchObject({ ok: false, error: 'ACCOUNT_NOT_FOUND' });
  });

  it('POST launch-info returns isolated descriptors and rejects invalid/unknown keys', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const hubDir = path.join(dataDir, 'hub');

    const qoder = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/accounts', {
      action: 'launch-info',
      accountKey: 'qoder:cn:default',
    });
    expect(qoder.status).toBe(200);
    expect(qoder.json.ok).toBe(true);
    const qdir = path.join(hubDir, 'profiles', 'qoder-cn', 'default');
    expect(qoder.json.launch).toMatchObject({
      accountKey: 'qoder:cn:default',
      providerId: 'qoder-cn',
      profileDir: qdir,
      args: ['--config-dir', qdir],
      env: { QODER_CONFIG_DIR: qdir },
    });

    const trae = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/accounts', {
      action: 'launch-info',
      accountKey: 'trae:global:default',
    });
    expect(trae.status).toBe(200);
    expect(trae.json.ok).toBe(true);
    const tdir = path.join(hubDir, 'profiles', 'trae-global', 'default');
    expect(trae.json.launch).toMatchObject({
      accountKey: 'trae:global:default',
      providerId: 'trae-global',
      profileDir: tdir,
      args: [],
      env: { TRAE_HOME: tdir, TRAECLI_HOME: tdir },
    });

    // Sanitized: descriptors carry paths/env only, never credentials or tokens.
    for (const body of [qoder.json, trae.json]) {
      const text = JSON.stringify(body);
      expect(text).not.toMatch(/token|secret|password|credential|auth/i);
      expect(Object.keys(body.launch).sort()).toEqual([
        'accountKey',
        'args',
        'commandHint',
        'env',
        'profileDir',
        'providerId',
      ]);
    }

    const empty = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/accounts', {
      action: 'launch-info',
      accountKey: '   ',
    });
    expect(empty.status).toBe(400);
    expect(empty.json).toEqual({ ok: false, error: 'invalid_account' });

    const unknown = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/accounts', {
      action: 'launch-info',
      accountKey: 'qoder:cn:missing',
    });
    expect(unknown.status).toBe(404);
    expect(unknown.json).toEqual({ ok: false, error: 'ACCOUNT_NOT_FOUND' });
  });
});
