#!/usr/bin/env node
/** Contract v1 §2 — install the bundled `antigravity-subagent-hub` rule plugin, guardian scripts, hook, and runtime. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const PLUGIN_NAME = 'antigravity-subagent-hub';
const SOURCE_DIR = path.join(REPO_ROOT, 'plugin', PLUGIN_NAME);
const RUNTIME_SOURCE_DIR = path.join(REPO_ROOT, 'dist');
const STATIC_FILES = [
  'plugin.json',
  'rules/AGENTS.md',
  'scripts/hub-daemon.mjs',
  'scripts/hub-daemon-guardian.mjs',
  'scripts/auto-mode-hook.mjs',
  'scripts/demiurge-guard-hook.mjs',
  'scripts/subagent-reminder-hook.mjs',
];
const REQUIRED_LEGACY_FILES = ['plugin.json', 'rules/AGENTS.md'];
const HOOKS_TEMPLATE_FILE = 'hooks.template.json';
const HOOKS_FILE = 'hooks.json';
const GUARDIAN_REL = 'scripts/hub-daemon-guardian.mjs';
const AUTO_MODE_HOOK_REL = 'scripts/auto-mode-hook.mjs';
const DEMIURGE_GUARD_HOOK_REL = 'scripts/demiurge-guard-hook.mjs';
const REMINDER_HOOK_REL = 'scripts/subagent-reminder-hook.mjs';
const FIXED_KNOWN_FILES = new Set([...STATIC_FILES, HOOKS_FILE]);
const RUNTIME_PREFIX = 'runtime/';
const DEFAULT_DATA_DIR = path.join(os.homedir(), '.gemini', 'antigravity');
const DEFAULT_GUARDIAN_SCRIPT = path.join(SOURCE_DIR, ...GUARDIAN_REL.split('/'));
const DEFAULT_AUTO_MODE_SCRIPT = path.join(SOURCE_DIR, ...AUTO_MODE_HOOK_REL.split('/'));
const DEFAULT_DEMIURGE_GUARD_SCRIPT = path.join(SOURCE_DIR, ...DEMIURGE_GUARD_HOOK_REL.split('/'));
const MANIFEST_FILE = '.antigravity-managed.json';
const MAX_BYTES = 4 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;

function fail(code, message) { throw Object.assign(new Error(`${code}: ${message}`), { code }); }
function exists(filename) {
  try { fs.lstatSync(filename); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
function noLinks(filename) {
  const absolute = path.resolve(filename);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (exists(current) && fs.lstatSync(current).isSymbolicLink()) fail('UNSAFE_PATH', `Refusing linked path: ${current}`);
  }
}
function read(filename) {
  noLinks(filename);
  if (!exists(filename)) return null;
  const stat = fs.statSync(filename);
  if (!stat.isFile() || stat.size > MAX_BYTES) fail('INVALID_CONFIG', 'Expected a regular file smaller than 4 MB.');
  return fs.readFileSync(filename);
}
function hash(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function atomic(filename, contents) {
  noLinks(filename);
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    const mode = exists(filename) ? fs.statSync(filename).mode & 0o777 : 0o600;
    fs.writeFileSync(temporary, contents, { flag: 'wx', mode });
    fs.renameSync(temporary, filename);
  } finally { if (exists(temporary)) fs.unlinkSync(temporary); }
}
function quoteCommandArg(value, platform = process.platform) {
  const arg = String(value);
  if (platform !== 'win32') {
    return /^[A-Za-z0-9_./:@%+=,-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
  }
  if (arg.length > 0 && !/[\s"&|<>^()]/.test(arg)) return arg;
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}
function isNodeBinaryName(candidate) {
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  const base = trimmed.split(/[\\/]/).pop().toLowerCase();
  return base === 'node' || base === 'node.exe';
}
function isExistingFile(filename) {
  try {
    return fs.statSync(filename).isFile();
  } catch {
    return false;
  }
}
export function resolveNodeBinary(options = {}) {
  const checkExists = typeof options.existsFn === 'function' ? options.existsFn : isExistingFile;
  const execPath = typeof options.execPath === 'string' ? options.execPath : process.execPath;
  if (typeof options.nodePath === 'string' && options.nodePath.trim()) {
    const explicit = options.nodePath.trim();
    if (explicit === 'node' || explicit === 'node.exe') return 'node';
    if (isNodeBinaryName(explicit) && checkExists(explicit)) return explicit;
  }
  if (execPath && isNodeBinaryName(execPath) && checkExists(execPath)) {
    return execPath;
  }
  return 'node';
}
function nodeHookCommand(options, script, ...flags) {
  const dataDir = path.resolve(options.dataDir || DEFAULT_DATA_DIR);
  const platform = options.platform || process.platform;
  return [resolveNodeBinary(options), path.resolve(script), ...flags, '--data-dir', dataDir]
    .map((arg) => quoteCommandArg(arg, platform))
    .join(' ');
}
export function guardianHookCommand(options = {}) {
  return nodeHookCommand(options, options.guardianScript || DEFAULT_GUARDIAN_SCRIPT, '--hook');
}
export function autoModeHookCommand(options = {}) {
  return nodeHookCommand(options, options.autoModeScript || DEFAULT_AUTO_MODE_SCRIPT);
}
export function demiurgeGuardHookCommand(options = {}) {
  return nodeHookCommand(options, options.demiurgeGuardScript || DEFAULT_DEMIURGE_GUARD_SCRIPT);
}
export function reminderHookCommand(options = {}) {
  const defaultScript = options.pluginDir
    ? path.join(options.pluginDir, ...REMINDER_HOOK_REL.split('/'))
    : path.join(path.dirname(DEFAULT_DEMIURGE_GUARD_SCRIPT), path.basename(REMINDER_HOOK_REL));
  return nodeHookCommand(options, options.reminderScript || defaultScript);
}
export function renderHooks(template, options) {
  let parsed;
  try { parsed = JSON.parse(template.toString('utf8')); } catch { fail('INVALID_SOURCE', 'Bundled hooks template is not valid JSON.'); }
  const command = guardianHookCommand(options);
  const autoModeCommand = autoModeHookCommand(options);
  const demiurgeGuardCommand = demiurgeGuardHookCommand(options);
  const reminderCommand = reminderHookCommand(options);
  let replaced = false;
  const substitute = (value) => {
    if (typeof value === 'string') {
      if (value === '__HUB_GUARDIAN_COMMAND__') { replaced = true; return command; }
      if (value === '__HUB_AUTO_MODE_COMMAND__') return autoModeCommand;
      if (value === '__HUB_DEMIURGE_GUARD_COMMAND__') return demiurgeGuardCommand;
      if (value === '__HUB_REMINDER_COMMAND__') return reminderCommand;
      return value;
    }
    if (Array.isArray(value)) return value.map(substitute);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [key, child] of Object.entries(value)) out[key] = substitute(child);
      return out;
    }
    return value;
  };
  const rendered = substitute(parsed);
  if (!replaced) fail('INVALID_SOURCE', 'Bundled hooks template is missing the command placeholder.');
  return Buffer.from(JSON.stringify(rendered, null, 2) + '\n', 'utf8');
}
function isSafeManagedRel(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 512 || rel.includes('\\') || rel.includes('\0')) return false;
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return false;
  const parts = rel.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return false;
  if (FIXED_KNOWN_FILES.has(rel)) return true;
  return rel.startsWith(RUNTIME_PREFIX) && /\.(?:js|json)$/.test(rel);
}
function runtimeSpecifiers(source) {
  const specs = [];
  const patterns = [
    /\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
    /\bfrom\s*(['"])([^'"]+)\1/g,
    /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[2].startsWith('.')) specs.push(match[2]);
    }
  }
  return specs;
}
function resolveRuntimeDependency(fromFile, spec, runtimeRoot) {
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [
    base,
    `${base}.js`,
    `${base}.json`,
    path.join(base, 'index.js'),
    path.join(base, 'index.json'),
  ];
  const resolved = candidates.find((candidate) => exists(candidate) && fs.lstatSync(candidate).isFile());
  if (!resolved) fail('SOURCE_MISSING', `Missing Hub runtime dependency ${spec} required by ${path.relative(runtimeRoot, fromFile)}.`);
  const rel = path.relative(runtimeRoot, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    fail('SOURCE_MISSING', `Hub runtime dependency escapes dist root: ${spec} from ${path.relative(runtimeRoot, fromFile)}.`);
  }
  return resolved;
}
function walkRuntimeHubFiles(dir, files) {
  noLinks(dir);
  if (!exists(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) fail('UNSAFE_PATH', `Refusing linked runtime path: ${full}`);
    if (entry.isDirectory()) walkRuntimeHubFiles(full, files);
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(full);
  }
}
function runtimeFiles(runtimeRoot) {
  const root = path.resolve(runtimeRoot);
  noLinks(root);
  if (!exists(root)) fail('SOURCE_MISSING', `Bundled Hub runtime directory is missing: ${root}. Run npm run build first.`);
  const hubDir = path.join(root, 'hub');
  const entry = path.join(hubDir, 'index.js');
  if (!exists(entry)) fail('SOURCE_MISSING', `Bundled Hub runtime entry is missing: ${entry}. Run npm run build first.`);
  const queue = [];
  walkRuntimeHubFiles(hubDir, queue);
  const visited = new Set();
  const collected = new Map();
  for (let i = 0; i < queue.length; i++) {
    const file = path.resolve(queue[i]);
    if (visited.has(file)) continue;
    visited.add(file);
    const bytes = read(file);
    if (!bytes) fail('SOURCE_MISSING', `Bundled Hub runtime file is missing: ${file}`);
    const rel = path.relative(root, file).split(path.sep).join('/');
    const managedRel = `${RUNTIME_PREFIX}${rel}`;
    if (!isSafeManagedRel(managedRel)) fail('INVALID_SOURCE', `Unsupported Hub runtime path: ${managedRel}`);
    collected.set(managedRel, bytes);
    for (const spec of runtimeSpecifiers(bytes.toString('utf8'))) {
      const resolved = resolveRuntimeDependency(file, spec, root);
      if (!visited.has(resolved)) queue.push(resolved);
    }
  }
  return new Map([...collected.entries()].sort(([a], [b]) => a.localeCompare(b)));
}
function sourceFiles(sourceDir, options = {}, targetDir) {
  const files = {};
  for (const rel of STATIC_FILES) {
    const bytes = read(path.join(sourceDir, ...rel.split('/')));
    if (!bytes) fail('SOURCE_MISSING', `Bundled plugin file is missing: ${rel}`);
    files[rel] = bytes;
  }
  const template = read(path.join(sourceDir, ...HOOKS_TEMPLATE_FILE.split('/')));
  if (!template) fail('SOURCE_MISSING', `Bundled plugin file is missing: ${HOOKS_TEMPLATE_FILE}`);
  const guardianScript = options.guardianScript
    ? path.resolve(options.guardianScript)
    : path.join(path.resolve(targetDir), ...GUARDIAN_REL.split('/'));
  const autoModeScript = path.join(path.resolve(targetDir), ...AUTO_MODE_HOOK_REL.split('/'));
  const demiurgeGuardScript = path.join(path.resolve(targetDir), ...DEMIURGE_GUARD_HOOK_REL.split('/'));
  const reminderScript = path.join(path.resolve(targetDir), ...REMINDER_HOOK_REL.split('/'));
  files[HOOKS_FILE] = renderHooks(template, { ...options, guardianScript, autoModeScript, demiurgeGuardScript, reminderScript });
  const runtimeRoot = path.resolve(options.runtimeDir || options.runtimeRoot || RUNTIME_SOURCE_DIR);
  for (const [rel, bytes] of runtimeFiles(runtimeRoot)) files[rel] = bytes;
  return files;
}
function loadManifest(targetDir) {
  const bytes = read(path.join(targetDir, MANIFEST_FILE));
  if (!bytes) return null;
  let manifest;
  try { manifest = JSON.parse(bytes.toString('utf8')); } catch { return null; }
  if (manifest?.schema !== 1 || manifest.plugin !== PLUGIN_NAME || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) return null;
  for (const rel of REQUIRED_LEGACY_FILES) {
    if (typeof manifest.files[rel] !== 'string' || !HASH.test(manifest.files[rel])) return null;
  }
  for (const [rel, digest] of Object.entries(manifest.files)) {
    if (!isSafeManagedRel(rel) || typeof digest !== 'string' || !HASH.test(digest)) return null;
  }
  return manifest;
}
function targetFiles(targetDir, rels) {
  const files = {};
  for (const rel of rels) files[rel] = read(path.join(targetDir, ...rel.split('/')));
  return files;
}
function matchesSource(targetDir, source, manifest) {
  if (!manifest) return false;
  const sourceKeys = Object.keys(source).sort();
  const manifestKeys = Object.keys(manifest.files).sort();
  if (sourceKeys.length !== manifestKeys.length) return false;
  const expected = new Map();
  for (let i = 0; i < sourceKeys.length; i++) {
    const rel = sourceKeys[i];
    if (manifestKeys[i] !== rel) return false;
    const digest = hash(source[rel]);
    if (manifest.files[rel] !== digest) return false;
    expected.set(rel, digest);
  }
  const current = targetFiles(targetDir, sourceKeys);
  return sourceKeys.every((rel) => current[rel] && hash(current[rel]) === expected.get(rel));
}
function removeEmpty(dir) {
  try { if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
function pruneEmptyDirs(dir) {
  try {
    if (!exists(dir)) return;
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) pruneEmptyDirs(path.join(dir, entry.name));
    }
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
function collectRuntimeManagedFiles(dir, targetDir, out = []) {
  noLinks(dir);
  if (!exists(dir)) return out;
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) collectRuntimeManagedFiles(full, targetDir, out);
    else if (entry.isFile() && /\.(?:js|json)$/.test(entry.name)) {
      const rel = path.relative(targetDir, full).split(path.sep).join('/');
      if (isSafeManagedRel(rel)) out.push(rel);
    }
  }
  return out;
}
function unlinkManaged(targetDir, rel) {
  if (!isSafeManagedRel(rel)) return;
  const filename = path.join(targetDir, ...rel.split('/'));
  noLinks(filename);
  if (exists(filename)) fs.unlinkSync(filename);
}

export function defaultPluginsDir(configDir) {
  return configDir ? path.join(path.resolve(configDir), 'plugins') : path.join(os.homedir(), '.gemini', 'config', 'plugins');
}

export function configureHubPlugin(options = {}) {
  const action = options.action || 'status';
  if (!['apply', 'status', 'restore'].includes(action)) fail('INVALID_ARGUMENT', 'Use hub-plugin-install apply|status|restore.');
  const pluginsDir = path.resolve(options.pluginsDir || defaultPluginsDir(options.configDir));
  const sourceDir = path.resolve(options.sourceDir || SOURCE_DIR);
  const targetDir = path.join(pluginsDir, PLUGIN_NAME);
  const summary = { action, plugin: PLUGIN_NAME, targetDir };

  if (action === 'status') {
    noLinks(targetDir);
    if (!exists(targetDir)) return { ...summary, applied: false, status: 'unconfigured' };
    const manifest = loadManifest(targetDir);
    if (!manifest) return { ...summary, applied: false, status: 'unmanaged' };
    const source = sourceFiles(sourceDir, options, targetDir);
    const configured = matchesSource(targetDir, source, manifest);
    return { ...summary, applied: configured, status: configured ? 'configured' : 'outdated' };
  }

  if (action === 'restore') {
    noLinks(targetDir);
    if (!exists(targetDir)) return { ...summary, applied: false, status: 'unchanged' };
    const manifest = loadManifest(targetDir);
    if (!manifest) fail('RESTORE_REFUSED', `Refusing to remove unmanaged plugin directory: ${targetDir}`);
    const removals = new Set([...STATIC_FILES, HOOKS_FILE, ...Object.keys(manifest.files)]);
    for (const rel of collectRuntimeManagedFiles(path.join(targetDir, 'runtime'), targetDir)) removals.add(rel);
    for (const rel of removals) unlinkManaged(targetDir, rel);
    const manifestPath = path.join(targetDir, MANIFEST_FILE);
    noLinks(manifestPath);
    if (exists(manifestPath)) fs.unlinkSync(manifestPath);
    pruneEmptyDirs(path.join(targetDir, 'runtime'));
    removeEmpty(path.join(targetDir, 'scripts'));
    removeEmpty(path.join(targetDir, 'rules'));
    removeEmpty(targetDir);
    return { ...summary, applied: false, status: 'restored' };
  }

  noLinks(targetDir);
  const source = sourceFiles(sourceDir, options, targetDir);
  let manifest = null;
  if (exists(targetDir)) {
    manifest = loadManifest(targetDir);
    if (!manifest && fs.readdirSync(targetDir).length > 0 && options.force !== true) {
      fail('PLUGIN_CONFLICT', `Refusing to overwrite unmanaged plugin directory: ${targetDir}`);
    }
    if (manifest && matchesSource(targetDir, source, manifest)) return { ...summary, applied: true, status: 'unchanged' };
  }
  const files = {};
  for (const rel of Object.keys(source)) {
    atomic(path.join(targetDir, ...rel.split('/')), source[rel]);
    files[rel] = hash(source[rel]);
  }
  if (manifest) {
    for (const rel of Object.keys(manifest.files)) {
      if (!(rel in source)) unlinkManaged(targetDir, rel);
    }
  }
  pruneEmptyDirs(path.join(targetDir, 'runtime'));
  atomic(path.join(targetDir, MANIFEST_FILE), JSON.stringify({ schema: 1, plugin: PLUGIN_NAME, files }, null, 2) + '\n');
  return { ...summary, applied: true, status: 'configured' };
}

export function parseHubPluginArgs(args) {
  const options = { action: args[0] && !args[0].startsWith('--') ? args.shift() : 'status' };
  const flags = {
    '--plugins-dir': 'pluginsDir',
    '--config-dir': 'configDir',
    '--data-dir': 'dataDir',
    '--guardian-script': 'guardianScript',
    '--runtime-dir': 'runtimeDir',
  };
  if (!['apply', 'status', 'restore'].includes(options.action)) fail('INVALID_ARGUMENT', 'Use hub-plugin-install apply|status|restore.');
  for (let i = 0; i < args.length; i++) {
    const key = flags[args[i]];
    if (!key || key in options || !args[i + 1] || args[i + 1].startsWith('--')) fail('INVALID_ARGUMENT', `Unknown, repeated or missing argument: ${args[i]}`);
    options[key] = args[++i];
  }
  return options;
}

function isEntrypoint(entryPath, moduleUrl) {
  if (!entryPath) return false;
  const selfPath = fileURLToPath(moduleUrl);
  try {
    return fs.realpathSync(entryPath) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(entryPath) === path.resolve(selfPath);
  }
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
  try { console.log(JSON.stringify(configureHubPlugin(parseHubPluginArgs(process.argv.slice(2))), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
