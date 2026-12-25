import { afterEach, describe, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  createDefaultProvidersConfig,
  decryptApiKey,
  ensureHubConfigFiles,
  loadHubConfigs,
  resolveProviderApiKey,
  setOsDpapiHooks,
  setSafeStorageProvider,
  type DpapiSafeStorageLike,
} from '../hub/config';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-config-dpapi-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setOsDpapiHooks(null);
  setSafeStorageProvider(null);
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function writeLocalState(masterKey: Buffer, wrappedBlob: Buffer): string {
  const dir = makeTempDir();
  const file = path.join(dir, 'Local State');
  const encryptedKey = Buffer.concat([Buffer.from('DPAPI', 'ascii'), wrappedBlob]).toString('base64');
  fs.writeFileSync(file, JSON.stringify({ os_crypt: { encrypted_key: encryptedKey } }), 'utf8');
  return file;
}

function makeV10Payload(masterKey: Buffer, plain: string): Buffer {
  const nonce = Buffer.from('0123456789ab', 'ascii');
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, nonce);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from('v10', 'ascii'), nonce, ciphertext, cipher.getAuthTag()]);
}

function dpapiEnc(blob: Buffer): string {
  return `dpapi:${blob.toString('base64')}`;
}

describe('A1 headless DPAPI/OSCrypt decrypt seam', () => {
  it('prefers injected safeStorage over the headless OS fallback', () => {
    const safeStorage: DpapiSafeStorageLike = {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(`SS:${plain}`, 'utf8'),
      decryptString: (encrypted) => {
        const raw = encrypted.toString('utf8');
        if (!raw.startsWith('SS:')) throw new Error('bad payload');
        return raw.slice(3);
      },
    };
    setSafeStorageProvider(safeStorage);
    let unprotectCalls = 0;
    setOsDpapiHooks({
      unprotect: () => {
        unprotectCalls += 1;
        return Buffer.from('from-os');
      },
    });
    const encrypted = dpapiEnc(Buffer.from('SS:safe-storage-secret', 'utf8'));
    expect(decryptApiKey(encrypted, {})).toBe('safe-storage-secret');
    expect(unprotectCalls).toBe(0);
  });

  it('decrypts OSCrypt v10 payloads via the mocked DPAPI seam and caches the master key', () => {
    const masterKey = Buffer.alloc(32, 0x1f);
    const wrappedBlob = Buffer.from([0x01, 0x00, 0x00, 0x00, 0xaa, 0xbb, 0xcc]);
    const localStatePath = writeLocalState(masterKey, wrappedBlob);
    const seenBlobs: Buffer[] = [];
    setOsDpapiHooks({
      unprotect: (blob) => {
        seenBlobs.push(Buffer.from(blob));
        return masterKey;
      },
    });
    const encrypted = dpapiEnc(makeV10Payload(masterKey, 'v10-fixture-secret'));
    expect(decryptApiKey(encrypted, { AGY_LOCAL_STATE_PATH: localStatePath })).toBe(
      'v10-fixture-secret',
    );
    expect(decryptApiKey(encrypted, { AGY_LOCAL_STATE_PATH: localStatePath })).toBe(
      'v10-fixture-secret',
    );
    expect(seenBlobs).toEqual([wrappedBlob]);
  });

  it('decrypts legacy raw DPAPI blobs (CurrentUser ProtectedData)', () => {
    setOsDpapiHooks({ unprotect: () => Buffer.from('legacy-dpapi-secret', 'utf8') });
    const legacyBlob = Buffer.from([0x01, 0x00, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef]);
    expect(decryptApiKey(dpapiEnc(legacyBlob), {})).toBe('legacy-dpapi-secret');
  });

  it('returns undefined gracefully on unwrap failure, hook exceptions and bad master key length', () => {
    const masterKey = Buffer.alloc(32, 0x2a);
    const wrappedBlob = Buffer.from([0x01, 0x00, 0x00, 0x00, 0x11]);
    const localStatePath = writeLocalState(masterKey, wrappedBlob);
    const encrypted = dpapiEnc(makeV10Payload(masterKey, 'should-not-decrypt'));

    setOsDpapiHooks({ unprotect: () => undefined });
    expect(decryptApiKey(encrypted, { AGY_LOCAL_STATE_PATH: localStatePath })).toBeUndefined();

    setOsDpapiHooks({
      unprotect: () => {
        throw new Error('dpapi failure');
      },
    });
    expect(decryptApiKey(encrypted, { AGY_LOCAL_STATE_PATH: localStatePath })).toBeUndefined();

    setOsDpapiHooks({ unprotect: () => Buffer.alloc(16, 0x01) });
    expect(decryptApiKey(encrypted, { AGY_LOCAL_STATE_PATH: localStatePath })).toBeUndefined();
  });

  it('returns undefined for garbage, truncated, wrong-tag and missing Local State inputs', () => {
    const masterKey = Buffer.alloc(32, 0x3b);
    const valid = makeV10Payload(masterKey, 'tamper-target');
    const tampered = Buffer.from(valid);
    tampered[tampered.length - 1] ^= 0xff;
    const wrongKey = Buffer.alloc(32, 0x3c);

    setOsDpapiHooks({ unprotect: () => wrongKey });
    const localStatePath = writeLocalState(wrongKey, Buffer.from([0x01, 0x00, 0x00, 0x00, 0x22]));
    const env = { AGY_LOCAL_STATE_PATH: localStatePath };

    expect(decryptApiKey(dpapiEnc(tampered), env)).toBeUndefined();
    expect(decryptApiKey(dpapiEnc(Buffer.from('v10short', 'ascii')), env)).toBeUndefined();
    expect(decryptApiKey('dpapi:', env)).toBeUndefined();
    expect(decryptApiKey('dpapi:!!!not-base64!!!', env)).toBeUndefined();
    expect(decryptApiKey('plain:text', env)).toBeUndefined();
    expect(decryptApiKey(dpapiEnc(Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04])), env)).toBeUndefined();
    expect(
      decryptApiKey(dpapiEnc(valid), { AGY_LOCAL_STATE_PATH: path.join(makeTempDir(), 'missing') }),
    ).toBeUndefined();

    const badJsonDir = makeTempDir();
    const badJson = path.join(badJsonDir, 'Local State');
    fs.writeFileSync(badJson, '{not json', 'utf8');
    expect(decryptApiKey(dpapiEnc(valid), { AGY_LOCAL_STATE_PATH: badJson })).toBeUndefined();
  });

  it('does not crash config load on malformed or undecryptable apiKeyEnc', () => {
    const hubDir = makeTempDir();
    const { providersPath } = ensureHubConfigFiles(hubDir);
    const config = JSON.parse(fs.readFileSync(providersPath, 'utf8'));
    const deepseek = config.providers.find((p: { id: string }) => p.id === 'deepseek');
    deepseek.apiKeyEnc = `dpapi:${Buffer.from('garbage-payload').toString('base64')}`;
    fs.writeFileSync(providersPath, JSON.stringify(config), 'utf8');

    expect(() => loadHubConfigs(hubDir)).not.toThrow();
    const loaded = loadHubConfigs(hubDir);
    const loadedDeepseek = loaded.providers.providers.find((p) => p.id === 'deepseek')!;
    expect(loadedDeepseek.apiKeyEnc).toBe(deepseek.apiKeyEnc);
    expect(resolveProviderApiKey(loadedDeepseek, { env: {} })).toBeUndefined();
  });
});

describe('A2 built-in provider migration', () => {
  const CLI_BUILTINS = ['qoder-cn', 'qoder-global', 'trae-cn', 'trae-global'];

  function legacy13Providers() {
    const defaults = createDefaultProvidersConfig().providers;
    const kept = defaults
      .filter((p) => !CLI_BUILTINS.includes(p.id))
      .map((p) => JSON.parse(JSON.stringify(p)) as Record<string, unknown>);
    const extras: Array<Record<string, unknown>> = [
      {
        id: 'ollama',
        label: 'Ollama',
        driver: 'api_agent',
        quota_driver: 'local_ledger',
        api_format: 'ollama',
        base_url: 'http://127.0.0.1:11434',
        category: 'local',
        models: [{ id: 'llama3-fixture', context_window: 8192 }],
      },
      {
        id: 'opencode',
        label: 'OpenCode',
        driver: 'api_agent',
        quota_driver: 'balance_api',
        api_format: 'openai',
        base_url: 'https://opencode.invalid/v1',
        api_key_ref: 'env:OPENCODE_FIXTURE_KEY',
        models: [{ id: 'opencode-fixture-model', context_window: 128000 }],
      },
      {
        id: 'openrouter',
        label: 'OpenRouter',
        driver: 'api_agent',
        quota_driver: 'balance_api',
        api_format: 'openai',
        base_url: 'https://openrouter.invalid/api/v1',
        api_key_ref: 'env:OPENROUTER_FIXTURE_KEY',
        models: [{ id: 'or-fixture-model', context_window: 128000 }],
      },
      {
        id: 'google_ai_studio',
        label: 'Google AI Studio',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'google',
        base_url: 'https://generativelanguage.invalid',
        api_key_ref: 'env:GEMINI_FIXTURE_KEY',
        models: [{ id: 'gemini-fixture-model', context_window: 1048576 }],
      },
      {
        id: 'custom_relay_fixture',
        label: 'Custom Relay Fixture',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai',
        base_url: 'https://relay.invalid/v1',
        api_key_ref: 'env:RELAY_FIXTURE_KEY',
        category: 'relay',
        models: [{ id: 'relay-fixture-model', context_window: 32768 }],
      },
    ];
    return [...kept, ...extras];
  }

  it('merges missing built-in CLI providers into a legacy 13-provider file (13 -> 17) and persists', () => {
    const hubDir = makeTempDir();
    const providersPath = path.join(hubDir, 'providers.json');
    fs.mkdirSync(hubDir, { recursive: true });
    const legacy = legacy13Providers();
    expect(legacy).toHaveLength(13);
    fs.writeFileSync(providersPath, JSON.stringify({ version: 1, providers: legacy }, null, 2), 'utf8');

    const loaded = loadHubConfigs(hubDir);
    const ids = loaded.providers.providers.map((p) => p.id);
    expect(ids).toHaveLength(17);
    expect(ids.slice(0, 13)).toEqual(legacy.map((p) => p.id as string));
    expect(ids.slice(13)).toEqual(CLI_BUILTINS);
    for (const id of CLI_BUILTINS) {
      const merged = loaded.providers.providers.find((p) => p.id === id)!;
      expect(merged.driver).toBe('cli_subagent');
      expect(merged.quota_driver).toBe('oauth_credits');
      expect(merged.models.length).toBeGreaterThan(0);
    }
    const custom = loaded.providers.providers.find((p) => p.id === 'custom_relay_fixture')!;
    expect(custom.label).toBe('Custom Relay Fixture');
    expect(custom.base_url).toBe('https://relay.invalid/v1');
    expect(custom.models.map((m) => m.id)).toEqual(['relay-fixture-model']);

    const onDisk = JSON.parse(fs.readFileSync(providersPath, 'utf8'));
    expect(onDisk.providers).toHaveLength(17);
    expect(onDisk.providers.slice(13).map((p: { id: string }) => p.id)).toEqual(CLI_BUILTINS);
  });

  it('is idempotent on the second load and does not rewrite the migrated file again', () => {
    const hubDir = makeTempDir();
    const providersPath = path.join(hubDir, 'providers.json');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(
      providersPath,
      JSON.stringify({ version: 1, providers: legacy13Providers() }, null, 2),
      'utf8',
    );

    const first = loadHubConfigs(hubDir);
    const firstIds = first.providers.providers.map((p) => p.id);
    expect(firstIds).toHaveLength(17);
    const migratedContent = fs.readFileSync(providersPath, 'utf8');
    const oldTime = new Date('2020-01-01T00:00:00.000Z');
    fs.utimesSync(providersPath, oldTime, oldTime);

    const second = loadHubConfigs(hubDir);
    expect(second.providers.providers.map((p) => p.id)).toEqual(firstIds);
    expect(fs.readFileSync(providersPath, 'utf8')).toBe(migratedContent);
    expect(fs.statSync(providersPath).mtimeMs).toBeLessThan(Date.now() - 365 * 24 * 60 * 60 * 1000);
  });

  it('never overwrites existing built-in entries or user model/label customizations', () => {
    const hubDir = makeTempDir();
    const providersPath = path.join(hubDir, 'providers.json');
    fs.mkdirSync(hubDir, { recursive: true });
    const existing = createDefaultProvidersConfig().providers
      .filter((p) => !['qoder-global', 'trae-cn', 'trae-global'].includes(p.id))
      .map((p) => JSON.parse(JSON.stringify(p)) as Record<string, unknown>);
    const qoderCn = existing.find((p) => p.id === 'qoder-cn')!;
    qoderCn.label = 'My Custom Qoder CN';
    qoderCn.cli_command = 'my-qodercli';
    qoderCn.profileDirName = 'custom-qoder-profile';
    qoderCn.models = [
      {
        id: 'my-qoder-model',
        context_window: 99999,
        price_per_1m_in: 1.23,
        price_source: 'manual',
      },
    ];
    const deepseek = existing.find((p) => p.id === 'deepseek')!;
    deepseek.label = 'My DeepSeek';
    deepseek.models = [
      { id: 'deepseek-chat', context_window: 65536, price_per_1m_in: 9.99, price_source: 'manual' },
    ];
    fs.writeFileSync(providersPath, JSON.stringify({ version: 1, providers: existing }, null, 2), 'utf8');

    const loaded = loadHubConfigs(hubDir);
    const ids = loaded.providers.providers.map((p) => p.id);
    expect(ids).toHaveLength(12);
    expect(ids).toContain('qoder-global');
    expect(ids).toContain('trae-cn');
    expect(ids).toContain('trae-global');
    const qoderCnAfter = loaded.providers.providers.find((p) => p.id === 'qoder-cn')!;
    expect(qoderCnAfter.label).toBe('My Custom Qoder CN');
    expect(qoderCnAfter.cli_command).toBe('my-qodercli');
    expect(qoderCnAfter.profileDirName).toBe('custom-qoder-profile');
    expect(qoderCnAfter.models).toEqual([
      {
        id: 'my-qoder-model',
        context_window: 99999,
        price_per_1m_in: 1.23,
        price_source: 'manual',
      },
    ]);
    const deepseekAfter = loaded.providers.providers.find((p) => p.id === 'deepseek')!;
    expect(deepseekAfter.label).toBe('My DeepSeek');
    expect(deepseekAfter.models[0]).toMatchObject({
      id: 'deepseek-chat',
      price_per_1m_in: 9.99,
      price_source: 'manual',
    });
    const onDisk = JSON.parse(fs.readFileSync(providersPath, 'utf8'));
    expect(onDisk.providers.find((p: { id: string }) => p.id === 'qoder-cn').label).toBe(
      'My Custom Qoder CN',
    );
    expect(onDisk.providers).toHaveLength(12);
  });
});
