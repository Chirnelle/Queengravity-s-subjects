import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import * as asar from '@electron/asar';
import {
  deploy,
  detectExternalPreloadOverlay,
  fingerprint,
  inspectForUpdate,
  packPreservingUnpacked,
  parseArgs,
  preflight,
  REQUIRED_BUILD_FILES,
  stateDirectory,
  stateHome,
} from '../../scripts/deploy.mjs';
import {
  legacySharedLsDefaults,
  legacySharedLsServer,
  sharedLs2413Defaults,
  sharedLs2413Server,
  sharedLs2420Defaults,
  sharedLs2420Server,
  sharedLsDefaults,
  sharedLsServer,
} from './fixtures/shared-ls-runtime';
import { readModRegistry } from '../../scripts/mod-registry.mjs';
import { getAutoAdaptStatus } from '../../scripts/auto-adapt.mjs';

// Real ASAR packing can exceed the default 5 seconds on a busy Windows disk.
// Allow it to finish before cleanup removes files still being packed.
vi.setConfig({ testTimeout: 20000 });

const roots: string[] = [];
const installer = fileURLToPath(new URL('../../scripts/deploy.mjs', import.meta.url));
const endpoint = 'https://daily-cloudcode-pa.googleapis.com';
const patchedEndpoint = 'http://localhost:50999/v1internal/xxxxxxx';

function put(filename: string, contents: string | Buffer) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, contents);
}

function readArchive(resources: string, filename: string) {
  const archive = path.join(resources, 'app.asar');
  asar.uncache(archive);
  return asar.extractFile(archive, path.normalize(filename)).toString();
}

function expectNoRestoreData(resources: string) {
  expect(fs.existsSync(stateDirectory(resources))).toBe(false);
  expect(fs.existsSync(path.join(resources, '.antigravity-model-patch'))).toBe(false);
}

/** Turns the restore data of the last deployment into the layout of 2.0.x and earlier, inside the installation. */
function moveRestoreDataIntoInstallation(resources: string) {
  const directory = stateDirectory(resources);
  const current = JSON.parse(fs.readFileSync(path.join(directory, 'state.json'), 'utf8'));
  const legacyId = `v-${current.version}-${createHash('sha256').update(JSON.stringify(current.original)).digest('hex')}`;
  const legacy = path.join(resources, '.antigravity-model-patch');
  fs.mkdirSync(path.join(legacy, 'backups'), { recursive: true });
  fs.renameSync(path.join(directory, 'backups', current.backupId), path.join(legacy, 'backups', legacyId));
  fs.writeFileSync(path.join(legacy, 'state.json'), JSON.stringify({ ...current, schema: 1, backupId: legacyId }));
  fs.rmSync(directory, { recursive: true });
  return legacy;
}

function state(resources: string) {
  return JSON.parse(fs.readFileSync(path.join(stateDirectory(resources), 'state.json'), 'utf8'));
}

/** Simulates a cooperating patch tool (Gemini-Advisor) appending its preload block. */
async function appendExternalPreloadOverlay(f: { root: string; resources: string }) {
  const source = path.join(f.root, 'external-overlay');
  asar.extractAll(path.join(f.resources, 'app.asar'), source);
  fs.appendFileSync(
    path.join(source, 'dist/preload.js'),
    '\n/* AG-ADVISOR-OVERLAY-START v1 */\n(function () { window.__externalOverlay = true; })();\n/* AG-ADVISOR-OVERLAY-END v1 */\n',
  );
  await asar.createPackageWithOptions(source, path.join(f.resources, 'app.asar'), { unpackDir: 'native' });
  asar.uncacheAll();
}

async function appendBrokenPreloadSuffix(f: { root: string; resources: string }) {
  const source = path.join(f.root, 'broken-overlay');
  asar.extractAll(path.join(f.resources, 'app.asar'), source);
  fs.appendFileSync(path.join(source, 'dist/preload.js'), '\nfunction ( { this is not valid javascript\n');
  await asar.createPackageWithOptions(source, path.join(f.resources, 'app.asar'), { unpackDir: 'native' });
  asar.uncacheAll();
}

async function installVendor(
  root: string,
  resources: string,
  version = '2.0.1',
  main = 'dist/main.js',
  unpackDir = 'native',
  sharedDefaults: boolean | 'legacy' | '2413' | '2420' = false,
) {
  const source = fs.mkdtempSync(path.join(root, 'vendor-'));
  const pkg =
    sharedDefaults === '2420'
      ? { version, main, desktopName: 'antigravity-app.desktop', vendorField: 'retain me' }
      : { version, main, vendorField: 'retain me' };
  put(path.join(source, 'package.json'), JSON.stringify(pkg));
  put(
    path.join(source, main),
    `// original ${version}\nconst electron_1 = require('electron');\nelectron_1.app.whenReady().then(async () => { /* vendor boot */ });\n`,
  );
  put(
    path.join(source, 'dist/preload.js'),
    `// original preload\nconst electron_1 = require('electron');\nelectron_1.contextBridge.exposeInMainWorld('wsl', { getState: () => electron_1.ipcRenderer.invoke('wsl:get-state') });\n`,
  );
  put(
    path.join(source, 'dist/languageServer.js'),
    `// original server\nfunction startLanguageServer(port, csrf, options = {}) {\n const { headless, wsl } = options;\n return new Promise((resolve, reject) => {\n const args = ['--https_server_port', String(port), '--api_server_url', 'https://generativelanguage.googleapis.com', '--cloud_code_endpoint', 'https://daily-cloudcode-pa.googleapis.com', '--enable_sidecars'];\n resolve({ port, args });\n });\n}\n`,
  );
  put(path.join(source, 'dist/ipcHandlers.js'), '// vendor WSL and IPC handlers\n');
  if (sharedDefaults) {
    const legacy = sharedDefaults === 'legacy';
    const modern2413 = sharedDefaults === '2413';
    const modern2420 = sharedDefaults === '2420';
    put(
      path.join(source, 'dist/languageServer.js'),
      legacy ? legacySharedLsServer : modern2420 ? sharedLs2420Server : modern2413 ? sharedLs2413Server : sharedLsServer,
    );
    put(
      path.join(source, 'dist/lsDefaults.js'),
      legacy
        ? legacySharedLsDefaults
        : modern2420
          ? sharedLs2420Defaults
          : modern2413
            ? sharedLs2413Defaults
            : sharedLsDefaults,
    );
  }
  put(path.join(source, 'dist/utils.js'), '// vendor window and certificate settings\n');
  put(path.join(source, 'dist/vendor-only.js'), `// vendor ${version}\n`);
  put(path.join(source, 'native/helper.dat'), `native ${version}`);
  put(path.join(source, 'node_modules/vendor/index.js'), '// vendor dependency\n');
  fs.mkdirSync(resources, { recursive: true });
  const unpacked = path.join(resources, 'app.asar.unpacked');
  if (fs.existsSync(unpacked)) fs.rmSync(unpacked, { recursive: true });
  await asar.createPackageWithOptions(source, path.join(resources, 'app.asar'), { unpackDir });
  put(path.join(unpacked, 'unlisted-vendor.dat'), `unlisted ${version}`);
  asar.uncache(path.join(resources, 'app.asar'));
}

async function fixture(options: { binary?: string; main?: string } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-deployment-test-'));
  roots.push(root);
  const resources = path.join(root, 'App With Spaces', 'resources');
  const dist = path.join(root, 'build');
  for (const file of REQUIRED_BUILD_FILES) put(path.join(dist, file), `// patch ${file}\n`);
  await installVendor(root, resources, '2.0.1', options.main);
  if (options.binary)
    put(path.join(resources, 'bin/language_server.exe'), Buffer.from(`MZ\0\x01vendor ${options.binary}\0suffix`));
  return { root, resources, dist };
}

afterEach(() => {
  asar.uncacheAll();
  for (const root of roots.splice(0)) {
    const resolved = path.resolve(root);
    expect(path.dirname(resolved)).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(resolved)).toMatch(/^antigravity-deployment-test-/);
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});

describe('standalone deployment with real ASAR fixtures', () => {
  it('checks, deploys, reapplies and restores the 2.35.2 shared-defaults layout', async () => {
    const f = await fixture();
    await installVendor(f.root, f.resources, '2.35.2', 'dist/main.js', 'native', true);
    const original = fingerprint(f.resources);
    expect((await deploy({ ...f, check: true })).action).toBe('check');
    expect(fingerprint(f.resources)).toEqual(original);
    await deploy(f);
    expect(readArchive(f.resources, 'dist/lsDefaults.js')).toBe(sharedLsDefaults);
    expect(readArchive(f.resources, 'dist/languageServer.js')).toContain('args[args.indexOf(flag) + 1]');
    await deploy(f);
    expect(readArchive(f.resources, 'dist/lsDefaults.js')).toBe(sharedLsDefaults);
    expect(readArchive(f.resources, 'dist/languageServer.js').match(/const __antigravityModelPatchUrl/g)).toHaveLength(
      1,
    );
    await deploy({ resources: f.resources, restore: true });
    expect(fingerprint(f.resources)).toEqual(original);
  });

  it('checks, deploys, reapplies and restores the 2.41.3 shared-defaults layout', async () => {
    const f = await fixture();
    await installVendor(f.root, f.resources, '2.41.3', 'dist/main.js', 'native', '2413');
    const original = fingerprint(f.resources);
    expect((await deploy({ ...f, check: true })).action).toBe('check');
    expect(fingerprint(f.resources)).toEqual(original);
    await deploy(f);
    expect(readArchive(f.resources, 'dist/lsDefaults.js')).toBe(sharedLs2413Defaults);
    expect(readArchive(f.resources, 'dist/languageServer.js')).toContain('args[args.indexOf(flag) + 1]');
    await deploy(f);
    expect(readArchive(f.resources, 'dist/lsDefaults.js')).toBe(sharedLs2413Defaults);
    expect(readArchive(f.resources, 'dist/languageServer.js').match(/const __antigravityModelPatchUrl/g)).toHaveLength(
      1,
    );
    expect(JSON.parse(readArchive(f.resources, 'package.json')).version).toBe('2.41.3');
    await deploy({ resources: f.resources, restore: true });
    expect(fingerprint(f.resources)).toEqual(original);
  });

  it('checks, deploys, reapplies, upgrades from 2.41.3, and restores the 2.42.0 shared-defaults layout', async () => {
    const f = await fixture();
    await installVendor(f.root, f.resources, '2.41.3', 'dist/main.js', 'native', '2413');
    await deploy(f);
    await installVendor(f.root, f.resources, '2.42.0', 'dist/main.js', 'native', '2420');
    const original2420 = fingerprint(f.resources);
    expect((await deploy({ ...f, check: true })).action).toBe('check');
    expect(fingerprint(f.resources)).toEqual(original2420);
    await deploy(f);
    expect(readArchive(f.resources, 'dist/lsDefaults.js')).toBe(sharedLs2420Defaults);
    expect(readArchive(f.resources, 'dist/languageServer.js')).toContain('args[args.indexOf(flag) + 1]');
    await deploy(f);
    expect(readArchive(f.resources, 'dist/languageServer.js').match(/const __antigravityModelPatchUrl/g)).toHaveLength(
      1,
    );
    const pkg = JSON.parse(readArchive(f.resources, 'package.json'));
    expect(pkg.version).toBe('2.42.0');
    expect(pkg.desktopName).toBe('antigravity-app.desktop');
    await deploy({ resources: f.resources, restore: true });
    expect(fingerprint(f.resources)).toEqual(original2420);
  });

  it('checks, deploys and restores the 2.32/2.33 shared-defaults layout', async () => {
    const f = await fixture();
    await installVendor(f.root, f.resources, '2.33.0', 'dist/main.js', 'native', 'legacy');
    const original = fingerprint(f.resources);
    expect((await deploy({ ...f, check: true })).action).toBe('check');
    expect(fingerprint(f.resources)).toEqual(original);
    await deploy(f);
    expect(readArchive(f.resources, 'dist/lsDefaults.js')).toBe(legacySharedLsDefaults);
    expect(readArchive(f.resources, 'dist/languageServer.js')).toContain('args[args.indexOf(flag) + 1]');
    await deploy({ resources: f.resources, restore: true });
    expect(fingerprint(f.resources)).toEqual(original);
  });

  it('includes every relative runtime dependency in the deployed addon', () => {
    const packaged = new Set(REQUIRED_BUILD_FILES);
    for (const file of REQUIRED_BUILD_FILES) {
      const filename = path.resolve('dist', file);
      expect(fs.existsSync(filename), `Run npm run build: ${file}`).toBe(true);
      const contents = fs.readFileSync(filename, 'utf8');
      for (const match of contents.matchAll(/require\(["'](\.[^"']+)["']\)/g)) {
        let dependency = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1]));
        // require('./swarm') may name a directory, which Node resolves to swarm/index.js.
        if (!dependency.endsWith('.js'))
          dependency = packaged.has(`${dependency}.js`) ? `${dependency}.js` : `${dependency}/index.js`;
        expect(packaged.has(dependency), `${file} requires missing addon module ${dependency}`).toBe(true);
      }
    }
  });

  it('auto-discovers every runtime JS in dist while skipping bundled hud sources', () => {
    const dist = path.resolve('dist');
    const discovered: string[] = [];
    const skipAtAnyDepth = new Set(['node_modules', '__mocks__', '__tests__', 'fixtures']);
    const walkDist = (directory: string, relative = '') => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const rel = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (skipAtAnyDepth.has(entry.name) || (!relative && entry.name === 'hud')) continue;
          walkDist(path.join(directory, entry.name), rel);
        } else if (entry.isFile() && entry.name.endsWith('.js') && !/\.(?:test|spec)\.js$/.test(entry.name)) {
          discovered.push(rel);
        }
      }
    };
    walkDist(dist);
    expect(discovered.length).toBeGreaterThan(100);
    for (const file of discovered) expect(REQUIRED_BUILD_FILES, `missing auto-discovered ${file}`).toContain(file);
    expect(REQUIRED_BUILD_FILES).toContain('hub/fileAnalysisRouter.js');
    expect(REQUIRED_BUILD_FILES.some((file) => file.startsWith('hud/'))).toBe(false);
  });

  it('refuses a build with an unresolved relative module before writing any file', async () => {
    const f = await fixture();
    const original = fingerprint(f.resources);
    put(path.join(f.dist, 'desktop.js'), "module.exports = require('./missingRuntimeModule');\n");
    await expect(deploy(f)).rejects.toThrow(/BUILD_INCOMPLETE.*desktop\.js -> \.\/missingRuntimeModule/);
    expect(fingerprint(f.resources)).toEqual(original);
    expect(fs.existsSync(stateDirectory(f.resources))).toBe(false);
    expect(fs.readdirSync(f.resources).some((item) => item.startsWith('.antigravity-patch-'))).toBe(false);
    expect(fs.existsSync(path.join(f.resources, '.antigravity-app-patch.lock'))).toBe(false);
  });

  it('refuses a packaged candidate archive that is missing a required runtime module', async () => {
    const f = await fixture();
    const original = fingerprint(f.resources);
    await expect(
      deploy(f, {
        pack: async (source, target, entries) => {
          fs.rmSync(path.join(source, 'dist', 'modelPatch', 'desktop.js'));
          const previous = process.cwd();
          process.chdir(source);
          try {
            await packPreservingUnpacked(source, target, entries);
          } finally {
            process.chdir(previous);
          }
        },
      }),
    ).rejects.toThrow(/PACK_INVALID.*dist\/main\.js -> \.\/modelPatch\/desktop/);
    expect(fingerprint(f.resources)).toEqual(original);
    expect(fs.existsSync(path.join(stateDirectory(f.resources), 'state.json'))).toBe(false);
    expect(fs.readdirSync(f.resources).some((item) => item.startsWith('.antigravity-patch-'))).toBe(false);
    expect(fs.existsSync(path.join(f.resources, '.antigravity-app-patch.lock'))).toBe(false);
  });
  it('checks a recognized install without writing anything', async () => {
    const f = await fixture();
    const before = fingerprint(f.resources);
    const result = await deploy({ ...f, check: true });
    expect(result.action).toBe('check');
    expect(fingerprint(f.resources)).toEqual(before);
    expectNoRestoreData(f.resources);
  });

  it('adds hooks while preserving current vendor APIs, dependencies, and every unpacked file', async () => {
    const f = await fixture();
    put(path.join(f.dist, 'desktop.js.map'), '{"sources":["desktop.ts"]}');
    put(path.join(f.dist, 'unrelated-debug-file.js'), '// must not be shipped');
    const original = fingerprint(f.resources);
    await deploy(f);
    expect(readArchive(f.resources, 'dist/main.js')).toContain('// original 2.0.1');
    expect(readArchive(f.resources, 'dist/main.js')).toContain('modelPatch/desktop');
    expect(readArchive(f.resources, 'dist/preload.js')).toContain("exposeInMainWorld('wsl'");
    expect(readArchive(f.resources, 'dist/ipcHandlers.js')).toBe('// vendor WSL and IPC handlers\n');
    expect(readArchive(f.resources, 'dist/utils.js')).toBe('// vendor window and certificate settings\n');
    expect(readArchive(f.resources, 'dist/modelPatch/desktop.js')).toBe('// patch desktop.js\n');
    const installedFiles = asar.listPackage(path.join(f.resources, 'app.asar'));
    expect(
      installedFiles.some((file) => file.replace(/\\/g, '/').startsWith('/dist/modelPatch/') && file.endsWith('.map')),
    ).toBe(false);
    expect(installedFiles.some((file) => file.endsWith('unrelated-debug-file.js'))).toBe(false);
    expect(readArchive(f.resources, 'dist/vendor-only.js')).toBe('// vendor 2.0.1\n');
    expect(readArchive(f.resources, 'node_modules/vendor/index.js')).toBe('// vendor dependency\n');
    expect(JSON.parse(readArchive(f.resources, 'package.json')).vendorField).toBe('retain me');
    expect(asar.statFile(path.join(f.resources, 'app.asar'), path.normalize('native/helper.dat')).unpacked).toBe(true);
    const packageBytes = readArchive(f.resources, 'package.json');
    expect(asar.statFile(path.join(f.resources, 'app.asar'), 'package.json').integrity.hash).toBe(
      createHash('sha256').update(packageBytes).digest('hex'),
    );
    expect(fs.readFileSync(path.join(f.resources, 'app.asar.unpacked/native/helper.dat'), 'utf8')).toBe('native 2.0.1');
    expect(fs.readFileSync(path.join(f.resources, 'app.asar.unpacked/unlisted-vendor.dat'), 'utf8')).toBe(
      'unlisted 2.0.1',
    );
    expect(state(f.resources).original).toEqual(original);
  });

  it('keeps new runtime files unpacked when their original ancestor directory was unpacked', async () => {
    const f = await fixture();
    await installVendor(f.root, f.resources, '2.0.1', 'dist/main.js', '{native,dist}');
    await deploy(f);
    const archive = path.join(f.resources, 'app.asar');
    const helper = path.normalize('dist/modelPatch/proxy/listen.js');
    expect(asar.statFile(archive, helper).unpacked).toBe(true);
    expect(fs.readFileSync(path.join(`${archive}.unpacked`, helper), 'utf8')).toBe('// patch proxy/listen.js\n');
    expect(readArchive(f.resources, 'dist/main.js')).toContain('// original 2.0.1');
  });

  it('rejects an absolute unpacked link before it can write through to live files', async () => {
    const f = await fixture();
    const unpacked = path.join(f.resources, 'app.asar.unpacked');
    const original = fs.readFileSync(path.join(f.resources, 'app.asar'));
    const sentinel = fs.readFileSync(path.join(unpacked, 'native/helper.dat'));
    fs.symlinkSync(path.join(unpacked, 'native'), path.join(unpacked, 'unsafe-link'), 'junction');
    await expect(deploy(f)).rejects.toThrow('UNSAFE_PATH');
    expect(fs.readFileSync(path.join(f.resources, 'app.asar'))).toEqual(original);
    expect(fs.readFileSync(path.join(unpacked, 'native/helper.dat'))).toEqual(sentinel);
    expectNoRestoreData(f.resources);
  });

  it.skipIf(process.platform === 'win32')(
    'preserves relative unpacked symlinks without an EEXIST pack failure',
    async () => {
      const f = await fixture();
      const source = path.join(f.root, 'with-links');
      asar.extractAll(path.join(f.resources, 'app.asar'), source);
      fs.symlinkSync('helper.dat', path.join(source, 'native/link'));
      await asar.createPackageWithOptions(source, path.join(f.resources, 'app.asar'), { unpackDir: 'native' });
      asar.uncache(path.join(f.resources, 'app.asar'));
      const original = fingerprint(f.resources);
      await deploy(f);
      expect(fs.readlinkSync(path.join(f.resources, 'app.asar.unpacked/native/link'))).toBe('helper.dat');
      await deploy({ resources: f.resources, restore: true });
      expect(fingerprint(f.resources)).toEqual(original);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'accepts an aliased parent path while rejecting unpacked links that escape it',
    async () => {
      const f = await fixture();
      const aliasedApp = path.join(f.root, 'aliased-app');
      fs.symlinkSync(path.dirname(f.resources), aliasedApp, 'dir');
      const aliasedResources = path.join(aliasedApp, 'resources');
      const link = path.join(f.resources, 'app.asar.unpacked/native/link');
      fs.symlinkSync('helper.dat', link);
      expect(fingerprint(aliasedResources)).toEqual(fingerprint(fs.realpathSync(f.resources)));

      const archiveBefore = fs.readFileSync(path.join(f.resources, 'app.asar'));
      put(path.join(f.resources, 'outside.dat'), 'outside the unpacked tree');
      fs.unlinkSync(link);
      fs.symlinkSync('../../outside.dat', link);
      expect(() => fingerprint(aliasedResources)).toThrow('UNSAFE_PATH');
      await expect(deploy({ ...f, resources: aliasedResources })).rejects.toThrow('UNSAFE_PATH');
      expect(fs.readFileSync(path.join(f.resources, 'app.asar'))).toEqual(archiveBefore);
      expectNoRestoreData(f.resources);
    },
  );

  // #66: a full copy of the app inside resources made the vendor updater fail on Windows paths
  // that exceed 260 characters, and restoring did not remove it.
  it('keeps restore data in its own state directory', () => {
    const previous = process.env.QUEENGRAVITY_STATE_DIR;
    delete process.env.QUEENGRAVITY_STATE_DIR;
    try {
      const directory = stateHome();
      expect(path.basename(directory)).toBe('subjects-of-queengravity');
    } finally {
      if (previous === undefined) delete process.env.QUEENGRAVITY_STATE_DIR;
      else process.env.QUEENGRAVITY_STATE_DIR = previous;
    }
  });

  it('keeps restore data outside the installation and removes it after a restore', async () => {
    const f = await fixture();
    const original = fingerprint(f.resources);
    const result = await deploy(f);
    expect(fs.readdirSync(f.resources).some((name) => name.startsWith('.antigravity'))).toBe(false);
    expect(path.relative(stateDirectory(f.resources), result.backup).startsWith('..')).toBe(false);
    expect(state(f.resources).original).toEqual(original);
    await deploy({ resources: f.resources, restore: true });
    expect(fingerprint(f.resources)).toEqual(original);
    expectNoRestoreData(f.resources);
  });

  // macOS exposes /private/var as /var, and an app path may be reached through a link.
  it.skipIf(process.platform === 'win32')(
    'uses one restore-data directory for every path to the same installation',
    async () => {
      const f = await fixture();
      const alias = path.join(f.root, 'aliased-app');
      fs.symlinkSync(path.dirname(f.resources), alias, 'dir');
      const aliasedResources = path.join(alias, 'resources');
      expect(stateDirectory(aliasedResources)).toBe(stateDirectory(f.resources));
      expect(stateDirectory(f.resources)).toBe(stateDirectory(fs.realpathSync(f.resources)));
      const result = await deploy({ ...f, resources: aliasedResources });
      expect(path.relative(stateDirectory(f.resources), result.backup).startsWith('..')).toBe(false);
      await deploy({ resources: f.resources, restore: true });
      expectNoRestoreData(f.resources);
    },
  );

  it('restores from restore data that an earlier version left inside the installation, then removes it', async () => {
    const f = await fixture();
    const original = fingerprint(f.resources);
    await deploy(f);
    const legacy = moveRestoreDataIntoInstallation(f.resources);
    expect(inspectForUpdate({ resources: f.resources }).status).toBe('managed');
    await deploy({ resources: f.resources, restore: true });
    expect(fingerprint(f.resources)).toEqual(original);
    expect(fs.existsSync(legacy)).toBe(false);
    expectNoRestoreData(f.resources);
  });

  it('moves restore data left inside the installation out of it on the next deployment', async () => {
    const f = await fixture();
    const original = fingerprint(f.resources);
    await deploy(f);
    const legacy = moveRestoreDataIntoInstallation(f.resources);
    put(path.join(f.dist, 'desktop.js'), '// second patch\n');
    await deploy(f);
    expect(fs.existsSync(legacy)).toBe(false);
    expect(state(f.resources).original).toEqual(original);
    expect(readArchive(f.resources, 'dist/modelPatch/desktop.js')).toBe('// second patch\n');
    expect(readArchive(f.resources, 'dist/main.js').match(/modelPatch\/desktop/g)).toHaveLength(1);
    await deploy({ resources: f.resources, restore: true });
    expect(fingerprint(f.resources)).toEqual(original);
    expectNoRestoreData(f.resources);
  });

  it('treats restore data of an earlier app version as obsolete after an app update', async () => {
    const f = await fixture();
    await deploy(f);
    await installVendor(f.root, f.resources, '2.0.2');
    const upgraded = fingerprint(f.resources);
    // The update replaced the app; the old restore data must not block update checks.
    expect(inspectForUpdate({ resources: f.resources }).status).toBe('unmanaged');
    await deploy(f);
    expect(fs.readdirSync(path.join(stateDirectory(f.resources), 'backups'))).toHaveLength(1);
    await deploy({ resources: f.resources, restore: true });
    expect(fingerprint(f.resources)).toEqual(upgraded);
    expectNoRestoreData(f.resources);
  });

  it('still refuses update checks when the same app version was changed outside the installer', async () => {
    const f = await fixture({ binary: endpoint });
    await deploy(f);
    put(path.join(f.resources, 'bin/language_server.exe'), 'changed outside the installer');
    expect(() => inspectForUpdate({ resources: f.resources })).toThrow('RESTORE_REFUSED');
  });

  it('ignores a stale legacy backup and creates a fresh restore point for an app upgrade', async () => {
    const f = await fixture();
    fs.copyFileSync(path.join(f.resources, 'app.asar'), path.join(f.resources, 'app.asar.backup'));
    await deploy(f);
    const first = state(f.resources);
    await installVendor(f.root, f.resources, '2.0.2');
    const upgraded = fingerprint(f.resources);
    await deploy(f);
    const second = state(f.resources);
    expect(second.version).toBe('2.0.2');
    expect(second.original).toEqual(upgraded);
    expect(second.backupId).not.toBe(first.backupId);
    expect(readArchive(f.resources, 'dist/vendor-only.js')).toContain('2.0.2');
    await deploy({ resources: f.resources, restore: true });
    expect(fingerprint(f.resources)).toEqual(upgraded);
    expect(JSON.parse(readArchive(f.resources, 'package.json')).version).toBe('2.0.2');
  });

  it('repeated patches retain the pristine restore point, then restore exact original bytes', async () => {
    const f = await fixture({ binary: endpoint });
    const original = fingerprint(f.resources);
    await deploy(f);
    const first = state(f.resources);
    put(path.join(f.dist, 'desktop.js'), '// second patch\n');
    await deploy(f);
    expect(state(f.resources).backupId).toBe(first.backupId);
    expect(state(f.resources).original).toEqual(original);
    expect(readArchive(f.resources, 'dist/modelPatch/desktop.js')).toBe('// second patch\n');
    expect(readArchive(f.resources, 'dist/main.js').match(/modelPatch\/desktop/g)).toHaveLength(1);
    await deploy({ resources: f.resources, restore: true });
    expect(fingerprint(f.resources)).toEqual(original);
    expect(fs.existsSync(path.join(stateDirectory(f.resources), 'state.json'))).toBe(false);
  });

  it('keeps a trailing external preload overlay when re-deploying over it', async () => {
    const f = await fixture();
    const original = fingerprint(f.resources);
    await deploy(f);
    const clean = state(f.resources);
    await appendExternalPreloadOverlay(f);
    const overlaid = fingerprint(f.resources);
    expect(overlaid.archive).not.toBe(clean.patched.archive);

    const detected = detectExternalPreloadOverlay(f.resources, { dist: f.dist });
    expect(detected).not.toBeNull();
    expect(detected.suffix.toString('utf8')).toContain('AG-ADVISOR-OVERLAY-START');
    const checked = preflight(f);
    expect(checked.overlaid).toBe(true);
    expect(checked.vendorFiles.archive).not.toBe(path.join(f.resources, 'app.asar'));
    expect(checked.runtimePatch.get('dist/preload.js').toString('utf8')).not.toContain('AG-ADVISOR-OVERLAY-START');
    expect(checked.externalOverlaySuffix.toString('utf8')).toContain('AG-ADVISOR-OVERLAY-START');
    expect(inspectForUpdate({ resources: f.resources, dist: f.dist }).status).toBe('managed');

    await deploy(f);
    const merged = state(f.resources);
    expect(merged.original).toEqual(original);
    expect(merged.original).toEqual(clean.original);
    const reference = path.join(stateDirectory(f.resources), 'patched.asar');
    expect(fs.existsSync(reference)).toBe(true);
    expect(createHash('sha256').update(fs.readFileSync(reference)).digest('hex')).toBe(merged.patched.archive);
    expect(detectExternalPreloadOverlay(f.resources, { dist: f.dist })).not.toBeNull();
    expect(fingerprint(f.resources).archive).not.toBe(merged.patched.archive);
    const preload = readArchive(f.resources, 'dist/preload.js');
    expect(preload.indexOf('AG-ADVISOR-OVERLAY-START')).toBeGreaterThan(
      preload.indexOf('antigravity-model-patch: vendor-runtime-v1'),
    );
    expect(preload.match(/AG-ADVISOR-OVERLAY-START/g)).toHaveLength(1);
    expect(readArchive(f.resources, 'dist/main.js').match(/modelPatch\/desktop/g)).toHaveLength(1);

    await deploy(f);
    expect(readArchive(f.resources, 'dist/preload.js').match(/AG-ADVISOR-OVERLAY-START/g)).toHaveLength(1);
    const combinedHash = fingerprint(f.resources).archive;
    expect(preflight(f).overlaid).toBe(true);

    // A rebuild changes dist; re-deploying must still recognize the overlay
    // against the cached clean reference and keep the external suffix.
    put(path.join(f.dist, 'customPreload.js'), '// rebuilt custom preload\n');
    await deploy(f);
    expect(readArchive(f.resources, 'dist/modelPatch/customPreload.js')).toBe('// rebuilt custom preload\n');
    const rebuiltPreload = readArchive(f.resources, 'dist/preload.js');
    expect(rebuiltPreload).toContain('// rebuilt custom preload');
    expect(rebuiltPreload.match(/AG-ADVISOR-OVERLAY-START/g)).toHaveLength(1);
    expect(fingerprint(f.resources).archive).not.toBe(combinedHash);
    expect(preflight(f).overlaid).toBe(true);

    await deploy({ resources: f.resources, dist: f.dist, restore: true });
    expect(fingerprint(f.resources)).toEqual(original);
  });

  it('restores a deployment that carries a recognized external preload overlay', async () => {
    const f = await fixture();
    const original = fingerprint(f.resources);
    await deploy(f);
    await appendExternalPreloadOverlay(f);
    expect(fingerprint(f.resources).archive).not.toBe(state(f.resources).patched.archive);
    await deploy({ resources: f.resources, dist: f.dist, restore: true });
    expect(fingerprint(f.resources)).toEqual(original);
    expectNoRestoreData(f.resources);
  });

  it('drops a corrupted external preload suffix on redeploy instead of preserving broken code', async () => {
    const f = await fixture();
    const original = fingerprint(f.resources);
    await deploy(f);
    await appendBrokenPreloadSuffix(f);
    const detected = detectExternalPreloadOverlay(f.resources, { dist: f.dist });
    expect(detected).not.toBeNull();
    expect(detected.validSuffix).toBe(false);
    const checked = preflight(f);
    expect(checked.overlaid).toBe(true);
    expect(checked.externalOverlaySuffix).toBeNull();

    await deploy(f);
    const preload = readArchive(f.resources, 'dist/preload.js');
    expect(preload).not.toContain('this is not valid javascript');
    expect(preload).toContain('/* antigravity-model-patch: vendor-runtime-v1 */');
    expect(fingerprint(f.resources)).toEqual(state(f.resources).patched);
    expect(state(f.resources).original).toEqual(original);

    await deploy({ resources: f.resources, dist: f.dist, restore: true });
    expect(fingerprint(f.resources)).toEqual(original);
  });

  it('recovers the vendor runtime when upgrading a recorded legacy overlay installation', async () => {
    const f = await fixture();
    const original = fingerprint(f.resources);
    await deploy(f);
    const manifest = state(f.resources);
    // Model the previous installer's recorded overlay: the current main/preload
    // are stale, but the verified original archive still belongs to this version.
    const oldOverlay = path.join(f.root, 'old-overlay');
    asar.extractAll(path.join(f.resources, 'app.asar'), oldOverlay);
    put(path.join(oldOverlay, 'dist/main.js'), '// obsolete desktop entry\n');
    put(path.join(oldOverlay, 'dist/preload.js'), '// obsolete renderer bridge\n');
    await asar.createPackageWithOptions(oldOverlay, path.join(f.resources, 'app.asar'), { unpackDir: 'native' });
    asar.uncacheAll();
    put(
      path.join(stateDirectory(f.resources), 'state.json'),
      JSON.stringify({
        ...manifest,
        patched: fingerprint(f.resources),
      }),
    );
    await deploy(f);
    expect(readArchive(f.resources, 'dist/main.js')).toContain('// original 2.0.1');
    expect(readArchive(f.resources, 'dist/preload.js')).toContain("exposeInMainWorld('wsl'");
    expect(state(f.resources).backupId).toBe(manifest.backupId);
    await deploy({ resources: f.resources, restore: true });
    expect(fingerprint(f.resources)).toEqual(original);
  });

  it('refuses an unfamiliar runtime during preflight without creating state or changing bytes', async () => {
    const f = await fixture();
    const unknown = path.join(f.root, 'unknown-runtime');
    asar.extractAll(path.join(f.resources, 'app.asar'), unknown);
    put(path.join(unknown, 'dist/languageServer.js'), '// new upstream startup architecture\n');
    await asar.createPackageWithOptions(unknown, path.join(f.resources, 'app.asar'), { unpackDir: 'native' });
    asar.uncacheAll();
    const before = fingerprint(f.resources);
    await expect(deploy({ ...f, check: true })).rejects.toThrow('UNSUPPORTED_RUNTIME');
    await expect(deploy(f)).rejects.toThrow('UNSUPPORTED_RUNTIME');
    expect(fingerprint(f.resources)).toEqual(before);
    expectNoRestoreData(f.resources);
  });

  it('a failed pack leaves archive, unpacked files, and binary byte-identical', async () => {
    const f = await fixture({ binary: endpoint });
    const original = fingerprint(f.resources);
    await expect(
      deploy(
        { ...f, patchLanguageServer: true },
        {
          pack: async (_source, candidate) => {
            put(candidate, 'incomplete pack');
            throw new Error('simulated pack failure');
          },
        },
      ),
    ).rejects.toThrow('simulated pack failure');
    expect(fingerprint(f.resources)).toEqual(original);
    expect(fs.existsSync(path.join(stateDirectory(f.resources), 'state.json'))).toBe(false);
    expect(fs.readdirSync(f.resources).some((item) => item.startsWith('.antigravity-patch-'))).toBe(false);
  });

  it('rolls back both archive and unpacked files when the unpacked swap fails', async () => {
    const f = await fixture();
    const original = fingerprint(f.resources);
    await expect(
      deploy(f, {
        rename: (source, destination) => {
          if (source.includes('candidate') && destination.endsWith('app.asar.unpacked'))
            throw new Error('simulated unpacked rename failure');
          fs.renameSync(source, destination);
        },
      }),
    ).rejects.toThrow('simulated unpacked rename failure');
    expect(fingerprint(f.resources)).toEqual(original);
  });

  it('rolls back archive, unpacked files, binary and old manifest if the final state swap fails', async () => {
    const f = await fixture({ binary: endpoint });
    await deploy(f);
    const before = fingerprint(f.resources);
    const oldState = state(f.resources);
    await expect(
      deploy(
        { ...f, patchLanguageServer: true },
        {
          rename: (source, destination) => {
            if (source.endsWith('state.json') && destination.endsWith('state.json'))
              throw new Error('simulated state rename failure');
            fs.renameSync(source, destination);
          },
        },
      ),
    ).rejects.toThrow('simulated state rename failure');
    expect(fingerprint(f.resources)).toEqual(before);
    expect(state(f.resources)).toEqual(oldState);
  });

  it('refuses restore after an upstream update instead of downgrading it', async () => {
    const f = await fixture();
    await deploy(f);
    await installVendor(f.root, f.resources, '2.1.0');
    const upgraded = fingerprint(f.resources);
    await expect(deploy({ resources: f.resources, restore: true })).rejects.toThrow('RESTORE_REFUSED');
    expect(fingerprint(f.resources)).toEqual(upgraded);
  });

  it('refuses restore when only the language-server binary was upgraded', async () => {
    const f = await fixture({ binary: endpoint });
    await deploy(f);
    put(path.join(f.resources, 'bin/language_server.exe'), 'new upstream binary');
    const updated = fingerprint(f.resources);
    await expect(deploy({ resources: f.resources, restore: true })).rejects.toThrow('RESTORE_REFUSED');
    expect(fingerprint(f.resources)).toEqual(updated);
  });

  it('rejects a corrupted original backup before swapping anything', async () => {
    const f = await fixture();
    const result = await deploy(f);
    const patched = fingerprint(f.resources);
    put(path.join(result.backup, 'app.asar'), 'corrupted backup');
    await expect(deploy({ resources: f.resources, restore: true })).rejects.toThrow('BACKUP_INVALID');
    expect(fingerprint(f.resources)).toEqual(patched);
  });

  it('rejects a manifest containing a path traversal backup id', async () => {
    const f = await fixture();
    await deploy(f);
    const patched = fingerprint(f.resources);
    put(
      path.join(stateDirectory(f.resources), 'state.json'),
      JSON.stringify({ ...state(f.resources), backupId: '../../outside' }),
    );
    await expect(deploy({ resources: f.resources, restore: true })).rejects.toThrow('INVALID_STATE');
    expect(fingerprint(f.resources)).toEqual(patched);
  });

  it('supports a resource directory, install root, and macOS .app root', async () => {
    const f = await fixture();
    expect(preflight({ ...f, resources: path.dirname(f.resources) }).resources).toBe(fs.realpathSync(f.resources));
    const app = path.join(f.root, 'Antigravity.app');
    const macResources = path.join(app, 'Contents/Resources');
    await installVendor(f.root, macResources);
    expect(preflight({ ...f, resources: app }).resources).toBe(fs.realpathSync(macResources));
  });

  it('warns that patching a macOS .app in place breaks its signature and names the clone command', async () => {
    const f = await fixture();
    const app = path.join(f.root, 'Antigravity.app');
    await installVendor(f.root, path.join(app, 'Contents/Resources'));
    const result = spawnSync(process.execPath, [installer, '--resources', app, '--skip-hub-setup'], { encoding: 'utf8' });
    expect(result.stderr).toContain('invalidates its code signature');
    expect(result.stderr).toContain('npm run mac:clone');
  });

  it('leaves an unpacked macOS IDE untouched and the real CLI reports a nonzero exit', async () => {
    const f = await fixture();
    const app = path.join(f.root, 'Antigravity IDE.app');
    const resources = path.join(app, 'Contents/Resources');
    put(path.join(resources, 'app/out/main.js'), '// IDE entry');
    const result = spawnSync(process.execPath, [installer, '--resources', app, '--check'], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('NOT_SUPPORTED');
    expect(result.stderr).toContain('https://github.com/Hazyfrost/Subjects-of-Queengravity/issues');
    expect(fs.readFileSync(path.join(resources, 'app/out/main.js'), 'utf8')).toBe('// IDE entry');
    expect(fs.readdirSync(resources)).toEqual(['app']);
  });

  it('rejects an IDE packaged in app.asar before writing backup or state', async () => {
    const f = await fixture({ main: 'out/main.js' });
    const original = fingerprint(f.resources);
    await expect(deploy(f)).rejects.toThrow('NOT_SUPPORTED');
    expect(fingerprint(f.resources)).toEqual(original);
    expectNoRestoreData(f.resources);
  });

  it('reports missing app and missing compiled build before creating state', async () => {
    const f = await fixture();
    await expect(deploy({ resources: path.join(f.root, 'absent'), dist: f.dist })).rejects.toThrow('APP_NOT_FOUND');
    await expect(deploy({ ...f, dist: path.join(f.root, 'no-build') })).rejects.toThrow('BUILD_MISSING');
    expectNoRestoreData(f.resources);
  });

  it.each(['proxy/listen.js', 'customIpc.js', 'customPreload.js', 'desktop.js'])(
    'rejects an incomplete build missing %s',
    async (filename) => {
      const f = await fixture();
      fs.unlinkSync(path.join(f.dist, filename));
      await expect(deploy(f)).rejects.toThrow('BUILD_MISSING');
      expectNoRestoreData(f.resources);
    },
  );
});

describe('optional fixed-port Windows language-server patch', () => {
  it('patches equal-length bytes transactionally, records fixed port, and restores original binary', async () => {
    const f = await fixture({ binary: `${endpoint}\0${endpoint}` });
    const original = fingerprint(f.resources);
    const binary = path.join(f.resources, 'bin/language_server.exe');
    const originalBytes = fs.readFileSync(binary);
    await deploy({ ...f, patchLanguageServer: true });
    expect(fs.readFileSync(binary).length).toBe(originalBytes.length);
    expect(fs.readFileSync(binary).includes(Buffer.from(endpoint))).toBe(false);
    expect(fs.readFileSync(binary).includes(Buffer.from(patchedEndpoint))).toBe(true);
    expect(JSON.parse(readArchive(f.resources, 'antigravity-proxy.json'))).toEqual({ requiredPort: 50999 });
    const first = state(f.resources);
    await deploy(f);
    expect(state(f.resources).backupId).toBe(first.backupId);
    expect(JSON.parse(readArchive(f.resources, 'antigravity-proxy.json'))).toEqual({ requiredPort: 50999 });
    await deploy({ resources: f.resources, restore: true });
    expect(fingerprint(f.resources)).toEqual(original);
  });

  it('honors an already-patched legacy endpoint without rewriting the binary', async () => {
    const f = await fixture({ binary: patchedEndpoint });
    const before = fs.readFileSync(path.join(f.resources, 'bin/language_server.exe'));
    await deploy(f);
    expect(fs.readFileSync(path.join(f.resources, 'bin/language_server.exe'))).toEqual(before);
    expect(JSON.parse(readArchive(f.resources, 'antigravity-proxy.json'))).toEqual({ requiredPort: 50999 });
  });

  it('does not patch a pristine binary unless explicitly requested', async () => {
    const f = await fixture({ binary: endpoint });
    const before = fs.readFileSync(path.join(f.resources, 'bin/language_server.exe'));
    await deploy(f);
    expect(fs.readFileSync(path.join(f.resources, 'bin/language_server.exe'))).toEqual(before);
    expect(asar.listPackage(path.join(f.resources, 'app.asar'))).not.toContain('/antigravity-proxy.json');
  });

  it('refuses unknown or absent binaries when the option is requested', async () => {
    const f = await fixture({ binary: 'unrecognized endpoint' });
    const original = fingerprint(f.resources);
    await expect(deploy({ ...f, patchLanguageServer: true })).rejects.toThrow('BINARY_NOT_SUPPORTED');
    expect(fingerprint(f.resources)).toEqual(original);
    fs.unlinkSync(path.join(f.resources, 'bin/language_server.exe'));
    await expect(deploy({ ...f, patchLanguageServer: true })).rejects.toThrow('BINARY_NOT_FOUND');
    expectNoRestoreData(f.resources);
  });

  it('parses explicit options and rejects contradictory or incomplete arguments', () => {
    expect(parseArgs(['--resources', 'App With Spaces', '--check', '--patch-language-server'])).toEqual({
      resources: 'App With Spaces',
      check: true,
      patchLanguageServer: true,
    });
    expect(() => parseArgs(['--resources'])).toThrow('USAGE');
    expect(() => parseArgs(['--check', '--restore'])).toThrow('USAGE');
    expect(() => parseArgs(['--restore', '--patch-language-server'])).toThrow('USAGE');
    expect(() => parseArgs(['--unknown'])).toThrow('USAGE');
  });
});

describe('single app.asar writer: registered preload fragments', () => {
  const START = '/* AG-ADVISOR-OVERLAY-START v1 */';
  const END = '/* AG-ADVISOR-OVERLAY-END v1 */';
  const OWNER_MARKER = '/* antigravity-model-patch: vendor-runtime-v1 */';

  function freshMods(f: { root: string }) {
    const mods = path.join(f.root, 'antigravity-mods');
    fs.mkdirSync(mods, { recursive: true });
    return mods;
  }

  function register(mods: string, id: string, body: string, start = START, end = END) {
    const fragment = `${start}\n${body}\n${end}`;
    put(path.join(mods, id, 'preload.js'), fragment);
    put(
      path.join(mods, id, 'manifest.json'),
      JSON.stringify({
        schema: 1,
        id,
        name: id,
        preload: {
          file: 'preload.js',
          sha256: createHash('sha256').update(fragment).digest('hex'),
          startMarker: start,
          endMarker: end,
        },
      }),
    );
  }

  function count(text: string, needle: string) {
    return text.split(needle).length - 1;
  }

  async function rewritePreload(f: { root: string; resources: string }, edit: (text: string) => string) {
    const source = fs.mkdtempSync(path.join(f.root, 'rewrite-'));
    asar.extractAll(path.join(f.resources, 'app.asar'), source);
    const file = path.join(source, 'dist/preload.js');
    fs.writeFileSync(file, edit(fs.readFileSync(file, 'utf8')));
    await asar.createPackageWithOptions(source, path.join(f.resources, 'app.asar'), { unpackDir: 'native' });
    asar.uncacheAll();
  }

  it('composes each registered fragment once, records it, declares itself owner and restores cleanly', async () => {
    const f = await fixture();
    const mods = freshMods(f);
    register(mods, 'ask-neon', 'window.__askNeon = 1;');
    const original = fingerprint(f.resources);
    const result = await deploy({ ...f, modsDir: mods });
    expect(result.mods.ids).toEqual(['ask-neon']);
    expect(result.owner.file).toBe(path.join(mods, 'owner.json'));

    const preload = readArchive(f.resources, 'dist/preload.js');
    expect(count(preload, START)).toBe(1);
    expect(preload).toContain('window.__askNeon = 1;');
    expect(preload.indexOf(OWNER_MARKER)).toBeLessThan(preload.indexOf(START));
    expect(fingerprint(f.resources)).toEqual(state(f.resources).patched);
    expect(state(f.resources).mods).toEqual({
      digest: readModRegistry({ directory: mods }).digest,
      ids: ['ask-neon'],
      spans: [{ start: START, end: END }],
    });
    expect(JSON.parse(fs.readFileSync(path.join(mods, 'owner.json'), 'utf8'))).toMatchObject({
      owner: 'queengravity',
      registrySchema: 1,
      archiveMarker: OWNER_MARKER,
      markerEntry: 'dist/preload.js',
    });

    await deploy({ ...f, modsDir: mods });
    expect(readArchive(f.resources, 'dist/preload.js')).toBe(preload);
    await deploy({ resources: f.resources, dist: f.dist, restore: true });
    expect(fingerprint(f.resources)).toEqual(original);
  });

  it("drops a registered tool's own earlier patch from the baseline instead of including it twice", async () => {
    const f = await fixture();
    // The tool patched the freshly updated app before this installer ran.
    await appendExternalPreloadOverlay(f);
    const mods = freshMods(f);
    register(mods, 'ask-neon', 'window.__registered = 1;');
    await deploy({ ...f, modsDir: mods });
    const preload = readArchive(f.resources, 'dist/preload.js');
    expect(count(preload, START)).toBe(1);
    expect(preload).toContain('window.__registered = 1;');
    expect(preload).not.toContain('__externalOverlay');
  });

  it("removes a tool's self-patch from the baseline after it unregisters", async () => {
    const f = await fixture();
    await appendExternalPreloadOverlay(f); // patched by the tool before this installer ran
    const mods = freshMods(f);
    register(mods, 'ask-neon', 'window.__registered = 1;');
    await deploy({ ...f, modsDir: mods });
    fs.rmSync(path.join(mods, 'ask-neon'), { recursive: true });
    await deploy({ ...f, modsDir: mods });
    const preload = readArchive(f.resources, 'dist/preload.js');
    expect(preload).not.toContain(START);
    expect(state(f.resources).mods.ids).toEqual([]);
    expect(state(f.resources).mods.spans).toEqual([{ start: START, end: END }]);
  });

  it('replaces a legacy appended block with the registered fragment', async () => {
    const f = await fixture();
    const mods = freshMods(f);
    await deploy({ ...f, modsDir: mods });
    await appendExternalPreloadOverlay(f);
    register(mods, 'ask-neon', 'window.__registered = 2;');
    const checked = preflight({ ...f, modsDir: mods });
    expect(checked.overlaid).toBe(true);
    expect(checked.externalOverlaySuffix).toBeNull();
    await deploy({ ...f, modsDir: mods });
    const preload = readArchive(f.resources, 'dist/preload.js');
    expect(count(preload, START)).toBe(1);
    expect(preload).toContain('window.__registered = 2;');
    expect(preload).not.toContain('__externalOverlay');
  });

  it('still keeps an unregistered external suffix byte-for-byte', async () => {
    const f = await fixture();
    const mods = freshMods(f);
    register(mods, 'other-tool', 'window.__other = 1;', '/* OTHER-TOOL-START */', '/* OTHER-TOOL-END */');
    await deploy({ ...f, modsDir: mods });
    // Ask-Neon markers, but Ask-Neon itself is not registered: an older release.
    await appendExternalPreloadOverlay(f);
    await deploy({ ...f, modsDir: mods });
    const preload = readArchive(f.resources, 'dist/preload.js');
    expect(preload).toContain('window.__other = 1;');
    expect(preload).toContain('__externalOverlay');
  });

  it('recognizes its deployment after a registered tool rewrote its own block in place', async () => {
    const f = await fixture();
    const mods = freshMods(f);
    register(mods, 'ask-neon', 'window.__version = 1;');
    await deploy({ ...f, modsDir: mods });
    await rewritePreload(f, (text) => text.replace('window.__version = 1;', 'window.__version = 2;'));

    const detected = detectExternalPreloadOverlay(f.resources, { dist: f.dist, modsDir: mods });
    expect(detected).not.toBeNull();
    expect(detected.validSuffix).toBe(true);
    expect(detected.suffix.length).toBe(0);
    // Without the registration the same change is an unknown edit, as before.
    expect(
      detectExternalPreloadOverlay(f.resources, {
        dist: f.dist,
        modsDir: freshMods({ root: path.join(f.root, 'empty') }),
      }),
    ).toBeNull();

    register(mods, 'ask-neon', 'window.__version = 3;');
    await deploy({ ...f, modsDir: mods });
    const preload = readArchive(f.resources, 'dist/preload.js');
    expect(count(preload, START)).toBe(1);
    expect(preload).toContain('window.__version = 3;');
  });

  it('skips an unsafe registration and still deploys', async () => {
    const f = await fixture();
    const mods = freshMods(f);
    register(mods, 'needs-node', "require('fs');");
    const result = await deploy({ ...f, modsDir: mods });
    expect(result.mods.ids).toEqual([]);
    expect(result.mods.skipped.map(({ id }: { id: string }) => id)).toEqual(['needs-node']);
    expect(readArchive(f.resources, 'dist/preload.js')).not.toContain(START);
  });

  it('auto-adapt asks for a redeploy when the registered fragments change', async () => {
    const f = await fixture();
    const mods = freshMods(f);
    await deploy({ ...f, modsDir: mods });
    const runner = (command: string) =>
      String(command).toLowerCase().startsWith('tasklist')
        ? { status: 0, stdout: 'INFO: No tasks are running which match the specified criteria.\n', stderr: '' }
        : { status: 0, stdout: '', stderr: '' };
    const options = {
      resources: f.resources,
      runner,
      platform: 'win32',
      env: { ...process.env, ANTIGRAVITY_MODS_DIR: mods },
    };
    expect(getAutoAdaptStatus(options).status).toBe('patched');

    register(mods, 'ask-neon', 'window.__askNeon = 1;');
    const drifted = getAutoAdaptStatus(options);
    expect(drifted.status).toBe('needs-adapt');
    expect(drifted.condition).toBe('mods-changed');
    expect(drifted.mods.ids).toEqual(['ask-neon']);

    await deploy({ ...f, modsDir: mods });
    expect(getAutoAdaptStatus(options).status).toBe('patched');
  });

  it('parses --force for the running-app check', () => {
    expect(parseArgs(['--force']).force).toBe(true);
  });
});
