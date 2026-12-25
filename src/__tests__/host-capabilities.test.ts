import { afterEach, describe, expect, it } from 'vitest';
import * as asar from '@electron/asar';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BINARY_ENDPOINT_MODES,
  detectHostCapabilities,
  detectHostCapabilitiesFromAsar,
  LS_LAYOUT_FAMILIES,
  PRELOAD_FAMILIES,
} from '../../scripts/host-capabilities.mjs';
import {
  ORIGINAL_LANGUAGE_SERVER_URL,
  PATCHED_LANGUAGE_SERVER_URL,
} from '../../scripts/language-server-binary-patch.mjs';
import { planRuntimePatch } from '../../scripts/runtime-patch.mjs';
import {
  legacySharedLsDefaults,
  legacySharedLsServer,
  sharedLs2413Defaults,
  sharedLs2413Server,
  sharedLsDefaults,
  sharedLsServer,
} from './fixtures/shared-ls-runtime';

const roots: string[] = [];

function tempDir(prefix = 'agy-cap-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function makeReader(files: Record<string, string>) {
  return {
    readVendorFile: (rel: string) => (rel in files ? Buffer.from(files[rel], 'utf8') : null),
    hasVendorFile: (rel: string) => rel in files,
  };
}

afterEach(() => {
  while (roots.length) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe('P3 host layout-family and capability detection', () => {
  const inlineServer = `
    function startLanguageServer(port) {
      const args = ['--https_server_port', String(port), '--api_server_url', 'https://generativelanguage.googleapis.com', '--cloud_code_endpoint', 'https://daily-cloudcode-pa.googleapis.com'];
      return { args };
    }
  `;

  it.each([
    {
      name: 'shared-ls-http-spread (2.41+ layout)',
      files: {
        'package.json': JSON.stringify({ version: '2.42.0' }),
        'dist/lsDefaults.js': sharedLs2413Defaults,
        'dist/languageServer.js': sharedLs2413Server,
        'dist/preload.js': 'const agent = { scriptJailProtocol: 2 }; installHubSurfaceThemeAutoSync(); installWcvThreeLayerHoleReporter();',
        'dist/scriptJailLockdown.js': '// lockdown',
      },
      expectedLs: LS_LAYOUT_FAMILIES.SHARED_HTTP_SPREAD,
      expectedPreload: PRELOAD_FAMILIES.SCRIPTJAIL_V2,
      expectedCaps: { sharedLsDefaults: true, optionalHttpPortSpread: true, scriptJailV2: true, wcvHoleReporter: true, themeAutoSync: true },
    },
    {
      name: 'shared-ls-csrf-spread (2.35–2.40 layout)',
      files: {
        'package.json': JSON.stringify({ version: '2.35.2' }),
        'dist/lsDefaults.js': sharedLsDefaults,
        'dist/languageServer.js': sharedLsServer,
        'dist/preload.js': "const electron_1 = require('electron');",
      },
      expectedLs: LS_LAYOUT_FAMILIES.SHARED_CSRF_SPREAD,
      expectedPreload: PRELOAD_FAMILIES.STANDARD,
      expectedCaps: { sharedLsDefaults: true, optionalHttpPortSpread: false, optionalCsrfSpread: true, scriptJailV2: false },
    },
    {
      name: 'shared-ls-legacy (2.32–2.33 layout)',
      files: {
        'package.json': JSON.stringify({ version: '2.33.0' }),
        'dist/lsDefaults.js': legacySharedLsDefaults,
        'dist/languageServer.js': legacySharedLsServer,
        'dist/preload.js': "const electron_1 = require('electron');",
      },
      expectedLs: LS_LAYOUT_FAMILIES.SHARED_LEGACY,
      expectedPreload: PRELOAD_FAMILIES.STANDARD,
      expectedCaps: { sharedLsDefaults: true, optionalHttpPortSpread: false, optionalCsrfSpread: false },
    },
    {
      name: 'inline-ls (pre-2.32 layout)',
      files: {
        'package.json': JSON.stringify({ version: '2.0.1' }),
        'dist/languageServer.js': inlineServer,
        'dist/preload.js': "const electron_1 = require('electron');",
      },
      expectedLs: LS_LAYOUT_FAMILIES.INLINE,
      expectedPreload: PRELOAD_FAMILIES.STANDARD,
      expectedCaps: { sharedLsDefaults: false, optionalHttpPortSpread: false },
    },
  ])('classifies $name by structural capabilities rather than version string', ({ files, expectedLs, expectedPreload, expectedCaps }) => {
    const res = detectHostCapabilities({
      ...makeReader(files),
      binaryBuffer: Buffer.concat([Buffer.from('MZ'), ORIGINAL_LANGUAGE_SERVER_URL]),
    });
    expect(res.lsLayoutFamily).toBe(expectedLs);
    expect(res.preloadFamily).toBe(expectedPreload);
    expect(res.binaryEndpointMode).toBe(BINARY_ENDPOINT_MODES.ORIGINAL_URL);
    expect(res.capabilities.languageServerUrlPatchable).toBe(true);
    for (const [k, v] of Object.entries(expectedCaps)) {
      expect(res.capabilities[k as keyof typeof res.capabilities]).toBe(v);
    }
  });

  it('produces identical capability fingerprint across arbitrary future versions with unchanged layout and passes runtime patch', () => {
    const makeFiles = (version: string) => ({
      'package.json': JSON.stringify({ version, main: 'dist/main.js' }),
      'dist/main.js': "const electron_1 = require('electron');\nelectron_1.app.whenReady().then(async () => {});\n",
      'dist/lsDefaults.js': sharedLs2413Defaults,
      'dist/languageServer.js': sharedLs2413Server.replace('2.41.3', version),
      'dist/preload.js': "const electron_1 = require('electron');\nconst agent = { scriptJailProtocol: 2 };\n",
      'dist/scriptJailLockdown.js': '// lockdown',
    });

    const bin = Buffer.concat([Buffer.from('MZ'), ORIGINAL_LANGUAGE_SERVER_URL]);
    const cap242 = detectHostCapabilities({ ...makeReader(makeFiles('2.42.0')), binaryBuffer: bin });
    const cap299 = detectHostCapabilities({ ...makeReader(makeFiles('2.99.0')), binaryBuffer: bin });

    expect(cap299.appVersion).toBe('2.99.0');
    expect(cap299.fingerprint).toBe(cap242.fingerprint);
    expect(cap299.fingerprint).toBe('shared-ls-http-spread|preload-scriptjail-v2|original-url');

    // Runtime patch succeeds on 2.99.0 without any version-specific code change.
    const futureFiles = makeFiles('2.99.0');
    const plan = planRuntimePatch(
      (rel: string) => {
        if (!(rel in futureFiles)) throw new Error(`missing ${rel}`);
        return Buffer.from(futureFiles[rel as keyof typeof futureFiles], 'utf8');
      },
      () => Buffer.from('// build\n', 'utf8'),
      'C:/Users/Test/AppData/Roaming/Antigravity',
    );
    expect([...plan.keys()]).toEqual(['dist/main.js', 'dist/languageServer.js', 'dist/preload.js']);
  });

  it('detects capabilities directly from an installed app.asar and patched binary', async () => {
    const root = tempDir();
    const src = path.join(root, 'src');
    const resources = path.join(root, 'resources');
    fs.mkdirSync(path.join(src, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(resources, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ version: '2.45.0' }));
    fs.writeFileSync(path.join(src, 'dist/lsDefaults.js'), sharedLs2413Defaults);
    fs.writeFileSync(path.join(src, 'dist/languageServer.js'), sharedLs2413Server);
    fs.writeFileSync(path.join(src, 'dist/preload.js'), 'const agent = { scriptJailProtocol: 2 };');
    fs.writeFileSync(path.join(src, 'dist/scriptJailLockdown.js'), '// lockdown');
    await asar.createPackage(src, path.join(resources, 'app.asar'));
    fs.writeFileSync(
      path.join(resources, 'bin/language_server.exe'),
      Buffer.concat([Buffer.from('MZ'), PATCHED_LANGUAGE_SERVER_URL]),
    );
    asar.uncache(path.join(resources, 'app.asar'));

    const res = detectHostCapabilitiesFromAsar(resources);
    expect(res.appVersion).toBe('2.45.0');
    expect(res.fingerprint).toBe('shared-ls-http-spread|preload-scriptjail-v2|patched-url');
    expect(res.capabilities.languageServerUrlPatchable).toBe(true);
  });
});
