import { afterEach, describe, expect, it, vi } from 'vitest';
import * as asar from '@electron/asar';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  analyzeLiveAntigravity,
  diffAsarArchives,
  formatAdaptReport,
  inspectLanguageServerBinary,
  parseAdaptLiveArgs,
  runAdaptLive,
} from '../../scripts/adapt-live.mjs';
import { deploy, REQUIRED_BUILD_FILES } from '../../scripts/deploy.mjs';
import { ORIGINAL_LANGUAGE_SERVER_URL } from '../../scripts/language-server-binary-patch.mjs';
import {
  sharedLs2413Defaults,
  sharedLs2413Server,
  sharedLs2420Defaults,
  sharedLs2420Server,
} from './fixtures/shared-ls-runtime';

vi.setConfig({ testTimeout: 20000 });

const roots: string[] = [];

function tempDir(prefix = 'agy-adapt-live-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function put(file: string, content: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

async function createSyntheticApp(
  root: string,
  resources: string,
  version: string,
  opts: { brokenLsDefaults?: boolean; extraFile?: string } = {},
) {
  const src = fs.mkdtempSync(path.join(root, 'vendor-'));
  put(path.join(src, 'package.json'), JSON.stringify({ version, main: 'dist/main.js' }));
  put(
    path.join(src, 'dist/main.js'),
    `// vendor ${version}\nconst electron_1 = require('electron');\nelectron_1.app.whenReady().then(async () => {});\n`,
  );
  put(
    path.join(src, 'dist/preload.js'),
    `// vendor preload ${version}\nconst electron_1 = require('electron');\nelectron_1.contextBridge.exposeInMainWorld('wsl', {});\n`,
  );
  put(
    path.join(src, 'dist/languageServer.js'),
    version === '2.42.0' ? sharedLs2420Server : sharedLs2413Server,
  );
  put(
    path.join(src, 'dist/lsDefaults.js'),
    opts.brokenLsDefaults
      ? 'exports.baseLsArgs = () => ["--broken"];'
      : version === '2.42.0'
        ? sharedLs2420Defaults
        : sharedLs2413Defaults,
  );
  put(path.join(src, 'dist/utils.js'), '// vendor utils\n');
  put(path.join(src, 'dist/authBootstrap.js'), '// vendor auth\n');
  if (opts.extraFile) put(path.join(src, opts.extraFile), '// extra\n');

  fs.mkdirSync(resources, { recursive: true });
  await asar.createPackage(src, path.join(resources, 'app.asar'));
  put(
    path.join(resources, 'bin', 'language_server.exe'),
    Buffer.concat([Buffer.from(`MZ\0ls-${version}\0`), ORIGINAL_LANGUAGE_SERVER_URL, Buffer.from('\0end')]),
  );
  asar.uncache(path.join(resources, 'app.asar'));
}

function createFakeDist(root: string): string {
  const dist = path.join(root, 'dist');
  for (const rel of REQUIRED_BUILD_FILES) {
    put(path.join(dist, rel), `// built ${rel}\n`);
  }
  return dist;
}

const idleRunner = () => ({ status: 0, stdout: 'INFO: No tasks are running', stderr: '' });

afterEach(() => {
  while (roots.length) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe('P1 adapt-live upgrade analyzer and self-heal pipeline', () => {
  it('parses CLI flags and rejects unknown arguments', () => {
    const parsed = parseAdaptLiveArgs(['--apply', '--json', '--no-build', '--no-offline-restart']);
    expect(parsed.apply).toBe(true);
    expect(parsed.json).toBe(true);
    expect(parsed.noBuild).toBe(true);
    expect(parsed.noOfflineRestart).toBe(true);
    expect(() => parseAdaptLiveArgs(['--bogus'])).toThrow('Usage');
  });

  it('diffs 2.41.3 backup vs 2.42.0 install and deploys directly when app is closed', async () => {
    const root = tempDir();
    const resources = path.join(root, 'antigravity', 'resources');
    const stateHome = path.join(root, 'state-home');
    const dist = createFakeDist(root);

    // 1. Deploy initial 2.41.3 so a clean backup exists.
    await createSyntheticApp(root, resources, '2.41.3');
    await deploy({ resources, dist, stateHome, patchLanguageServer: true });

    // 2. Simulate Antigravity auto-updating to 2.42.0 (adding scriptJailLockdown.js).
    await createSyntheticApp(root, resources, '2.42.0', { extraFile: 'dist/scriptJailLockdown.js' });

    const report = await analyzeLiveAntigravity(
      { resources, stateHome, dist, patchLanguageServer: true },
      { runner: idleRunner, platform: 'win32', env: { LOCALAPPDATA: stateHome } },
    );

    expect(report.verdict).toBe('READY_TO_ADAPT');
    expect(report.installedVersion).toBe('2.42.0');
    expect(report.patchedVersion).toBe('2.41.3');
    expect(report.checkPassed).toBe(true);
    expect(report.asarDiff?.oldVersion).toBe('2.41.3');
    expect(report.asarDiff?.newVersion).toBe('2.42.0');
    expect(report.asarDiff?.added).toContain('dist/scriptJailLockdown.js');
    expect(report.asarDiff?.criticalFiles['dist/lsDefaults.js']).toBe('same');
    expect(report.binaryDiff?.originalUrlCount).toBe(1);

    const formatted = formatAdaptReport({ report, action: 'plan' });
    expect(formatted).toContain('READY_TO_ADAPT');
    expect(formatted).toContain('2.41.3 -> 2.42.0');

    // 3. Apply directly without rebuild (app is closed).
    const applied = await runAdaptLive(
      { resources, stateHome, dist, apply: true, noBuild: true, patchLanguageServer: true },
      { runner: idleRunner, platform: 'win32', env: { LOCALAPPDATA: stateHome } },
    );
    expect(applied.exitCode).toBe(0);
    expect(applied.action).toBe('deployed-direct');

    // 4. Subsequent check reports ALREADY_PATCHED.
    const after = await analyzeLiveAntigravity(
      { resources, stateHome, dist, patchLanguageServer: true },
      { runner: idleRunner, platform: 'win32', env: { LOCALAPPDATA: stateHome } },
    );
    expect(after.verdict).toBe('ALREADY_PATCHED');
  });

  it('aborts --apply with exitCode 2 when AST compatibility check fails', async () => {
    const root = tempDir();
    const resources = path.join(root, 'antigravity', 'resources');
    const stateHome = path.join(root, 'state-home');
    const dist = createFakeDist(root);

    await createSyntheticApp(root, resources, '2.42.0', { brokenLsDefaults: true });

    const res = await runAdaptLive(
      { resources, stateHome, dist, apply: true, noBuild: true, patchLanguageServer: true },
      { runner: idleRunner, platform: 'win32', env: { LOCALAPPDATA: stateHome } },
    );
    expect(res.exitCode).toBe(2);
    expect(res.action).toBe('aborted-incompatible');
    expect(res.report.verdict).toBe('INCOMPATIBLE');
    expect(res.report.checkError).not.toBeNull();
  });

  it('handles missing archives/binaries gracefully in diff helpers', () => {
    expect(diffAsarArchives('/nonexistent/a.asar', '/nonexistent/b.asar')).toBeNull();
    const bin = inspectLanguageServerBinary('/nonexistent/old.exe', '/nonexistent/new.exe');
    expect(bin.present).toBe(false);
    expect(bin.originalUrlCount).toBe(0);
  });
});
