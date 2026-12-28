import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  configureHubPlugin,
  defaultPluginsDir,
  guardianHookCommand,
  parseHubPluginArgs,
  renderHooks,
  resolveNodeBinary,
} from '../../scripts/hub-plugin-install.mjs';
import { configureHubMcp } from '../../scripts/hub-mcp-install.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SOURCE_DIR = path.join(REPO_ROOT, 'plugin', 'antigravity-subagent-hub');
const PLUGIN_NAME = 'antigravity-subagent-hub';
const PLUGIN_FILES = ['plugin.json', 'rules/AGENTS.md', 'scripts/hub-daemon.mjs', 'scripts/hub-daemon-guardian.mjs', 'scripts/auto-mode-hook.mjs'];
const RUNTIME_SAMPLES = [
  'runtime/hub/index.js',
  'runtime/modelStore.js',
  'runtime/proxy/requestOptions.js',
  'runtime/shared/modelDiscovery.js',
];

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function copySource(dest: string): void {
  fs.cpSync(SOURCE_DIR, dest, { recursive: true });
}

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-plugin-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('bundled plugin source', () => {
  it('has a valid plugin.json', () => {
    const raw = fs.readFileSync(path.join(SOURCE_DIR, 'plugin.json'), 'utf8');
    const parsed = JSON.parse(raw);
    expect(parsed.name).toBe(PLUGIN_NAME);
  });

  it('has a portable AGENTS.md within size limits', () => {
    const file = path.join(SOURCE_DIR, 'rules', 'AGENTS.md');
    expect(fs.existsSync(file)).toBe(true);
    const text = fs.readFileSync(file, 'utf8');
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(4096);
    expect(text).not.toMatch(/C:\\Users/);
    expect(text).toContain('invoke_subagent');
    expect(text).toContain('offload_fast_task');
    expect(text).toContain('delegate_heavy_subagent');
    expect(text).toMatch(/HUD/);
    expect(text).toMatch(/locks|locked/i);
    expect(text).toMatch(/MANDATORY TOOL USE/);
    expect(text).toMatch(/NEVER self-solve/i);
    expect(text).toContain('read_file');
  });

  it('bundles the daemon and guardian implementation in plugin source', () => {
    for (const rel of ['scripts/hub-daemon.mjs', 'scripts/hub-daemon-guardian.mjs']) {
      const file = path.join(SOURCE_DIR, ...rel.split('/'));
      expect(fs.existsSync(file)).toBe(true);
      expect(fs.statSync(file).size).toBeGreaterThan(0);
    }
  });
});

describe('configureHubPlugin lifecycle', () => {
  it('status -> apply -> unchanged -> outdated -> apply -> restore -> unchanged', () => {
    const pluginsDir = path.join(tmp, 'plugins');
    const targetDir = path.join(pluginsDir, PLUGIN_NAME);

    const unconfigured = configureHubPlugin({ action: 'status', pluginsDir });
    expect(unconfigured.status).toBe('unconfigured');
    expect(unconfigured.applied).toBe(false);

    const applied = configureHubPlugin({ action: 'apply', pluginsDir });
    expect(applied.status).toBe('configured');
    expect(applied.applied).toBe(true);
    for (const rel of PLUGIN_FILES) {
      const installed = fs.readFileSync(path.join(targetDir, ...rel.split('/')));
      const source = fs.readFileSync(path.join(SOURCE_DIR, ...rel.split('/')));
      expect(sha256(installed)).toBe(sha256(source));
    }
    const hooksPath = path.join(targetDir, 'hooks.json');
    expect(fs.existsSync(hooksPath)).toBe(true);
    const hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    const hookEntries = hooks['antigravity-subagent-hub-daemon-guardian']?.SessionStart;
    expect(Array.isArray(hookEntries)).toBe(true);
    expect(hookEntries[0].type).toBe('command');
    expect(hookEntries[0].timeout).toBe(5);
    expect(hookEntries[0].command).toContain(path.join(targetDir, 'scripts', 'hub-daemon-guardian.mjs'));
    expect(hookEntries[0].command).toContain('--hook');
    expect(hookEntries[0].command).toContain('--data-dir');
    for (const rel of RUNTIME_SAMPLES) {
      const installed = fs.readFileSync(path.join(targetDir, ...rel.split('/')));
      const source = fs.readFileSync(path.join(REPO_ROOT, 'dist', ...rel.replace(/^runtime\//, '').split('/')));
      expect(sha256(installed)).toBe(sha256(source));
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(targetDir, '.antigravity-managed.json'), 'utf8'));
    expect(manifest.schema).toBe(1);
    expect(manifest.plugin).toBe(PLUGIN_NAME);
    expect(manifest.files['plugin.json']).toBe(sha256(fs.readFileSync(path.join(SOURCE_DIR, 'plugin.json'))));
    expect(manifest.files['hooks.json']).toBe(sha256(fs.readFileSync(hooksPath)));
    expect(manifest.files['scripts/hub-daemon.mjs']).toBe(sha256(fs.readFileSync(path.join(SOURCE_DIR, 'scripts', 'hub-daemon.mjs'))));
    expect(manifest.files['scripts/hub-daemon-guardian.mjs']).toBe(sha256(fs.readFileSync(path.join(SOURCE_DIR, 'scripts', 'hub-daemon-guardian.mjs'))));
    expect(manifest.files['runtime/hub/index.js']).toBe(sha256(fs.readFileSync(path.join(REPO_ROOT, 'dist', 'hub', 'index.js'))));

    const again = configureHubPlugin({ action: 'apply', pluginsDir });
    expect(again.status).toBe('unchanged');
    expect(again.applied).toBe(true);

    const configured = configureHubPlugin({ action: 'status', pluginsDir });
    expect(configured.status).toBe('configured');
    expect(configured.applied).toBe(true);

    // Simulate a source change via a custom sourceDir.
    const altSource = path.join(tmp, 'alt-source');
    copySource(altSource);
    fs.writeFileSync(path.join(altSource, 'plugin.json'), JSON.stringify({ name: PLUGIN_NAME, version: '9.9.9' }) + '\n');
    const outdated = configureHubPlugin({ action: 'status', pluginsDir, sourceDir: altSource });
    expect(outdated.status).toBe('outdated');
    expect(outdated.applied).toBe(false);
    const updated = configureHubPlugin({ action: 'apply', pluginsDir, sourceDir: altSource });
    expect(updated.status).toBe('configured');
    const reconfigured = configureHubPlugin({ action: 'status', pluginsDir, sourceDir: altSource });
    expect(reconfigured.status).toBe('configured');
    expect(reconfigured.applied).toBe(true);

    const restored = configureHubPlugin({ action: 'restore', pluginsDir });
    expect(restored.status).toBe('restored');
    expect(fs.existsSync(targetDir)).toBe(false);

    expect(configureHubPlugin({ action: 'restore', pluginsDir }).status).toBe('unchanged');
  });
});

describe('generated daemon guardian hook', () => {
  it('renders absolute paths, tracks option changes, and quotes spaced paths', () => {
    const pluginsDir = path.join(tmp, 'plugins');
    const dataDir = path.join(tmp, "custom data's dir");
    const guardianScript = path.join(tmp, "script dir", 'hub-daemon-guardian.mjs');
    const nodeDir = path.join(tmp, 'Program Files', 'nodejs');
    fs.mkdirSync(nodeDir, { recursive: true });
    const nodePath = path.join(nodeDir, process.platform === 'win32' ? 'node.exe' : 'node');
    fs.writeFileSync(nodePath, '');
    const options = { pluginsDir, dataDir, guardianScript, nodePath };
    const applied = configureHubPlugin({ action: 'apply', ...options });
    expect(applied.status).toBe('configured');
    const hooks = JSON.parse(fs.readFileSync(path.join(pluginsDir, PLUGIN_NAME, 'hooks.json'), 'utf8'));
    const entry = hooks['antigravity-subagent-hub-daemon-guardian'].SessionStart[0];
    expect(entry.type).toBe('command');
    expect(entry.timeout).toBe(5);
    const command: string = entry.command;
    expect(command).toContain('--hook');
    expect(command).toContain('--data-dir');
    expect(command).toContain(guardianScript);
    if (process.platform === 'win32') {
      expect(command).toContain(dataDir);
      expect(command).toContain(`"${nodePath}"`);
      expect(command).toContain(`"${guardianScript}"`);
      expect(command).toContain(`"${dataDir}"`);
    } else {
      const posixDataDir = `'${dataDir.replace(/'/g, `'\\''`)}'`;
      expect(command).toContain(`'${nodePath}'`);
      expect(command).toContain(`'${guardianScript}'`);
      expect(command).toContain(posixDataDir);
    }
    expect(configureHubPlugin({ action: 'status', ...options }).status).toBe('configured');
    expect(configureHubPlugin({ action: 'status', pluginsDir, dataDir: path.join(tmp, 'other-data') }).status).toBe('outdated');
  });

  it('registers the installed Auto mode hook for file writes and finished commands', () => {
    const pluginsDir = path.join(tmp, 'plugins');
    const dataDir = path.join(tmp, 'custom data');
    configureHubPlugin({ action: 'apply', pluginsDir, dataDir });
    const targetDir = path.join(pluginsDir, PLUGIN_NAME);
    const raw = fs.readFileSync(path.join(targetDir, 'hooks.json'), 'utf8');
    expect(raw).not.toContain('__HUB_');
    const group = JSON.parse(raw)['antigravity-subagent-hub-auto-mode'];
    const covers = (event: string, tool: string) =>
      group[event].some((entry: { matcher: string }) => new RegExp(`^(?:${entry.matcher})$`).test(tool));
    expect([covers('PreToolUse', 'write_file'), covers('PreToolUse', 'edit_file'), covers('PostToolUse', 'run_command')]).toEqual([true, true, true]);
    expect([covers('PreToolUse', 'read_file'), covers('PreToolUse', 'run_command')]).toEqual([false, false]);
    for (const event of ['PreToolUse', 'PostToolUse']) {
      const command: string = group[event][0].hooks[0].command;
      expect(command).toContain(path.join(targetDir, 'scripts', 'auto-mode-hook.mjs'));
      expect(command).toContain(dataDir);
    }
  });

  it('never emits missing node.exe or Electron binaries and falls back to portable node', () => {
    const missingNode = path.join(tmp, 'missing', 'node.exe');
    const electronBin = path.join(tmp, 'Antigravity', 'Antigravity.exe');
    fs.mkdirSync(path.dirname(electronBin), { recursive: true });
    fs.writeFileSync(electronBin, '');

    expect(resolveNodeBinary({ nodePath: missingNode, execPath: electronBin })).toBe('node');
    expect(resolveNodeBinary({ nodePath: electronBin, execPath: electronBin })).toBe('node');
    expect(resolveNodeBinary({ nodePath: 'node', execPath: process.execPath })).toBe('node');

    const template = fs.readFileSync(path.join(SOURCE_DIR, 'hooks.template.json'));
    const dataDir = path.join(tmp, 'spaced data dir');
    const guardianScript = path.join(tmp, 'spaced scripts', 'hub-daemon-guardian.mjs');
    const renderedBuf = renderHooks(template, {
      nodePath: missingNode,
      execPath: electronBin,
      guardianScript,
      dataDir,
      platform: 'win32',
    });
    const rendered = JSON.parse(renderedBuf.toString('utf8'));
    const sessionStart = rendered['antigravity-subagent-hub-daemon-guardian']?.SessionStart;
    expect(Array.isArray(sessionStart)).toBe(true);
    expect(sessionStart[0]).toMatchObject({ type: 'command', timeout: 5 });
    expect(sessionStart[0].command.startsWith('node ')).toBe(true);
    expect(sessionStart[0].command).not.toContain(missingNode);
    expect(sessionStart[0].command).not.toContain('Antigravity.exe');
    expect(sessionStart[0].command).toContain(`"${path.resolve(guardianScript)}"`);
    expect(sessionStart[0].command).toContain(`"${path.resolve(dataDir)}"`);

    const pluginsDir = path.join(tmp, 'plugins-fallback');
    const applied = configureHubPlugin({
      action: 'apply',
      pluginsDir,
      dataDir,
      nodePath: missingNode,
      execPath: electronBin,
    });
    expect(applied.status).toBe('configured');
    const installedHooks = JSON.parse(fs.readFileSync(path.join(pluginsDir, PLUGIN_NAME, 'hooks.json'), 'utf8'));
    const installedCmd: string = installedHooks['antigravity-subagent-hub-daemon-guardian'].SessionStart[0].command;
    expect(installedCmd.startsWith('node ')).toBe(true);
    expect(installedCmd).not.toContain(missingNode);
    expect(guardianHookCommand({ nodePath: 'node', guardianScript, dataDir, platform: 'win32' }).startsWith('node ')).toBe(true);
  });

  it('upgrades a legacy manifest without hooks.json in place', () => {
    const pluginsDir = path.join(tmp, 'plugins');
    const targetDir = path.join(pluginsDir, PLUGIN_NAME);
    fs.mkdirSync(path.join(targetDir, 'rules'), { recursive: true });
    const files: Record<string, string> = {};
    for (const rel of ['plugin.json', 'rules/AGENTS.md']) {
      const bytes = fs.readFileSync(path.join(SOURCE_DIR, ...rel.split('/')));
      fs.writeFileSync(path.join(targetDir, ...rel.split('/')), bytes);
      files[rel] = sha256(bytes);
    }
    fs.writeFileSync(path.join(targetDir, '.antigravity-managed.json'), JSON.stringify({ schema: 1, plugin: PLUGIN_NAME, files }, null, 2));
    expect(configureHubPlugin({ action: 'status', pluginsDir }).status).toBe('outdated');
    const upgraded = configureHubPlugin({ action: 'apply', pluginsDir });
    expect(upgraded.status).toBe('configured');
    expect(fs.existsSync(path.join(targetDir, 'hooks.json'))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'scripts', 'hub-daemon.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'runtime', 'hub', 'index.js'))).toBe(true);
    expect(configureHubPlugin({ action: 'status', pluginsDir }).status).toBe('configured');
  });

  it('upgrades the previous manifest in place and removes stale managed runtime files', () => {
    const pluginsDir = path.join(tmp, 'plugins');
    const targetDir = path.join(pluginsDir, PLUGIN_NAME);
    fs.mkdirSync(path.join(targetDir, 'rules'), { recursive: true });
    fs.mkdirSync(path.join(targetDir, 'runtime', 'hub'), { recursive: true });
    const files: Record<string, string> = {};
    for (const rel of ['plugin.json', 'rules/AGENTS.md']) {
      const bytes = fs.readFileSync(path.join(SOURCE_DIR, ...rel.split('/')));
      fs.writeFileSync(path.join(targetDir, ...rel.split('/')), bytes);
      files[rel] = sha256(bytes);
    }
    const oldHooks = Buffer.from(JSON.stringify({ legacy: true }));
    fs.writeFileSync(path.join(targetDir, 'hooks.json'), oldHooks);
    files['hooks.json'] = sha256(oldHooks);
    const stale = Buffer.from('stale runtime');
    fs.writeFileSync(path.join(targetDir, 'runtime', 'old.js'), stale);
    files['runtime/old.js'] = sha256(stale);
    fs.writeFileSync(path.join(targetDir, '.antigravity-managed.json'), JSON.stringify({ schema: 1, plugin: PLUGIN_NAME, files }, null, 2));

    expect(configureHubPlugin({ action: 'status', pluginsDir }).status).toBe('outdated');
    const upgraded = configureHubPlugin({ action: 'apply', pluginsDir });
    expect(upgraded.status).toBe('configured');
    expect(fs.existsSync(path.join(targetDir, 'runtime', 'old.js'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'scripts', 'hub-daemon-guardian.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'runtime', 'hub', 'index.js'))).toBe(true);
    expect(configureHubPlugin({ action: 'status', pluginsDir }).status).toBe('configured');
  });
});

describe('unmanaged directory protection', () => {
  it('refuses apply and restore without a manifest', () => {
    const pluginsDir = path.join(tmp, 'plugins');
    const targetDir = path.join(pluginsDir, PLUGIN_NAME);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'stray.txt'), 'x');

    expect(() => configureHubPlugin({ action: 'apply', pluginsDir })).toThrow(/PLUGIN_CONFLICT/);
    expect(() => configureHubPlugin({ action: 'restore', pluginsDir })).toThrow(/RESTORE_REFUSED/);
  });
});

describe('symlink path guard', () => {
  it('rejects a symlinked ancestor', () => {
    const real = path.join(tmp, 'real');
    fs.mkdirSync(real, { recursive: true });
    const link = path.join(tmp, 'link');
    try {
      fs.symlinkSync(real, link, 'dir');
    } catch (error: any) {
      if (error.code === 'EPERM' || error.code === 'EACCES') return; // OS forbids symlinks
      throw error;
    }
    expect(() => configureHubPlugin({ action: 'apply', pluginsDir: path.join(link, 'plugins') })).toThrow(/UNSAFE_PATH/);
  });
});

describe('configureHubMcp integration', () => {
  it('installs and removes the sibling plugin', () => {
    const configDir = path.join(tmp, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    const config = path.join(configDir, 'mcp_config.json');
    const dataDir = path.join(tmp, 'data');

    configureHubMcp({ action: 'apply', config, dataDir });
    const pluginDir = path.join(configDir, 'plugins', PLUGIN_NAME);
    const agents = path.join(pluginDir, 'rules', 'AGENTS.md');
    expect(fs.existsSync(agents)).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, 'scripts', 'hub-daemon.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, 'scripts', 'hub-daemon-guardian.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, 'runtime', 'hub', 'index.js'))).toBe(true);
    const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks.json'), 'utf8'));
    const command: string = hooks['antigravity-subagent-hub-daemon-guardian'].SessionStart[0].command;
    expect(command).toContain(path.join(pluginDir, 'scripts', 'hub-daemon-guardian.mjs'));
    expect(command).toContain(path.resolve(dataDir));

    configureHubMcp({ action: 'restore', config, dataDir });
    expect(fs.existsSync(pluginDir)).toBe(false);
  });
});

describe('installed plugin self-containment', () => {
  it('boots the daemon from plugin-local runtime and exits cleanly after idle timeout', async () => {
    const pluginsDir = path.join(tmp, 'plugins');
    const targetDir = path.join(pluginsDir, PLUGIN_NAME);
    const dataDir = path.join(tmp, 'data');
    const applied = configureHubPlugin({ action: 'apply', pluginsDir });
    expect(applied.status).toBe('configured');
    const child = spawn(
      process.execPath,
      [
        path.join(targetDir, 'scripts', 'hub-daemon.mjs'),
        '--data-dir', dataDir,
        '--idle-timeout-ms', '250',
        '--check-interval-ms', '50',
      ],
      {
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, VITEST: '1', AGY_HUB_SKIP_GUARDIAN: '1' },
      },
    );
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('installed plugin daemon did not exit after idle timeout'));
      }, 15000);
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    expect(exitCode).toBe(0);
  }, 20000);
});

describe('parseHubPluginArgs', () => {
  it('parses action and directory flags', () => {
    expect(parseHubPluginArgs(['apply'])).toEqual({ action: 'apply' });
    expect(parseHubPluginArgs(['status', '--plugins-dir', '/x'])).toEqual({ action: 'status', pluginsDir: '/x' });
    expect(parseHubPluginArgs(['restore', '--config-dir', '/c'])).toEqual({ action: 'restore', configDir: '/c' });
    expect(parseHubPluginArgs(['apply', '--data-dir', '/d'])).toEqual({ action: 'apply', dataDir: '/d' });
    expect(parseHubPluginArgs(['apply', '--runtime-dir', '/r'])).toEqual({ action: 'apply', runtimeDir: '/r' });
    expect(parseHubPluginArgs([])).toEqual({ action: 'status' });
  });

  it('rejects invalid arguments', () => {
    expect(() => parseHubPluginArgs(['bogus'])).toThrow(/INVALID_ARGUMENT/);
    expect(() => parseHubPluginArgs(['apply', '--nope', 'x'])).toThrow(/INVALID_ARGUMENT/);
  });
});

describe('defaultPluginsDir', () => {
  it('resolves config and default dirs', () => {
    expect(defaultPluginsDir('/cfg')).toBe(path.join(path.resolve('/cfg'), 'plugins'));
    expect(defaultPluginsDir()).toBe(path.join(os.homedir(), '.gemini', 'config', 'plugins'));
  });
});
