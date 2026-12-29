#!/usr/bin/env node
// Patch a recognized standalone app without executing vendor code.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as asar from '@electron/asar';
import { Script } from 'node:vm';
import { planRuntimePatch, RUNTIME_PATCH_MARKER } from './runtime-patch.mjs';
import { resolveLanguageServerBinary } from './app-process.mjs';
import {
  readModRegistry,
  registrySummary,
  modSpans,
  stripModSpans,
  composePreloadWithMods,
  writeOwnerFile,
} from './mod-registry.mjs';
import { detectRunningProcesses } from './app-process.mjs';
import { planLanguageServerBinary } from './language-server-binary-patch.mjs';
import { configureHubMcp } from './hub-mcp-install.mjs';
import { configureHubPlugin } from './hub-plugin-install.mjs';

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Where 2.0.x and earlier kept restore data: inside the installation. Still read, and moved out.
const LEGACY_STATE_DIR = '.antigravity-model-patch';
const STATE_HOME_ENV = 'QUEENGRAVITY_STATE_DIR';
const STATE_DIR_NAME = 'subjects-of-queengravity';
const ISSUE = 'https://github.com/Hazyfrost/Subjects-of-Queengravity/issues';
const HASH = /^[a-f0-9]{64}$/;
const BASE_BUILD_FILES = [
  'desktop.js',
  'customPreload.js',
  'contextUsagePreload.js',
  'deepseekHudPreload.js',
  'customIpc.js',
  'modelStore.js',
  'modelManagement.js',
  'modelActions.js',
  'chatContext.js',
  'modelIdentity.js',
  'diagnostics.js',
  'generationProbe.js',
  'googleAccounts.js',
  'googlePoolPolicy.js',
  'googleOAuth.js',
  'googleNativeClient.js',
  'googleOnboarding.js',
  'googleAccessErrors.js',
  'providers.js',
  'proxy.js',
  'cryptoStore.js',
  'schemaValidator.js',
  'proxy/registry.js',
  'proxy/shared.js',
  'proxy/customRequest.js',
  'proxy/deepseekMonitor.js',
  'proxy/reasoningReplay.js',
  'proxy/artifactMetadata.js',
  'proxy/googlePoolFailover.js',
  'proxy/subagentRouting.js',
  'proxy/subagentModels.js',
  'proxy/nativeSubagentResponse.js',
  'proxy/requestOptions.js',
  'proxy/leanShell.js',
  'proxy/circuitBreaker.js',
  'proxy/translators/openai.js',
  'proxy/translators/anthropic.js',
  'proxy/translators/google.js',
  'proxy/listen.js',
  'proxy/loopbackSecurity.js',
  'proxy/modelUtils.js',
  'proxy/modelCatalog.js',
  'proxy/cloudCodeRouting.js',
  'proxy/translators/utils.js',
  'proxy/translators/images.js',
  'hub/types.js',
  'hub/ide/types.js',
  'hub/ide/config.js',
  'hub/ide/traeSlimProfile.js',
  'hub/ide/traeBridgeServer.js',
  'hub/ide/traeCdpDriver.js',
  'hub/ide/traeWorkerManager.js',
  'hub/timezone.js',
  'hub/atomicJson.js',
  'hub/workbuddyModels.js',
  'hub/workbuddyFreeQuota.js',
  'hub/workbuddyProfiles.js',
  'hub/workbuddyAuthService.js',
  'hub/workbuddyCheckin.js',
  'hub/workbuddyCheckinScheduler.js',
  'hub/providers/types.js',
  'hub/providers/trae.js',
  'hub/providers/qoder.js',
  'hub/providers/workbuddy.js',
  'hub/providers/providerCheckinScheduler.js',
  'hub/providers/providerCheckinSnapshot.js',
  'hub/providers/accounts.js',
  'hub/contextCompactor.js',
  'hub/contractV1.js',
  'hub/orchestrator/types.js',
  'hub/orchestrator/faultClassifier.js',
  'hub/orchestrator/dag.js',
  'hub/orchestrator/workerPool.js',
  'hub/orchestrator/manifest.js',
  'hub/orchestrator/store.js',
  'hub/orchestrator/peerReviewGate.js',
  'hub/orchestrator/dispatcher.js',
  'hub/orchestrator/adapters.js',
  'hub/orchestrator/checkpoint.js',
  'hub/orchestrator/index.js',
  'hub/config.js',
  'hub/stateStore.js',
  'hub/taskMetadata.js',
  'hub/localModelLifecycle.js',
  'hub/geminiTeamPolicy.js',
  'hub/bridges/advisorDirectiveBridge.js',
  'hub/bridges/advisorSnapshot.js',
  'hub/bridges/advisorFacts.js',
  'hub/bridges/advisorExecutor.js',
  'hub/bridges/advisorManager.js',
  'hub/bridges/advisorCoordinator.js',
  'hub/providerGroups.js',
  'hub/providerGroupScheduler.js',
  'hub/capsuleLiveFrame.js',
  'hub/analytics.js',
  'hub/telemetry.js',
  'hub/policyGuard.js',
  'hub/pricingCatalog.js',
  'hub/providerDelete.js',
  'hub/providerDiscovery.js',
  'hub/providerPricing.js',
  'hub/freeProviderCatalog.js',
  'hub/freeProviderAuth.js',
  'hub/freeProviderOnboarding.js',
  'hub/nativeSubagentRouter.js',
  'hub/routingPlan.js',
  'hub/costRouter.js',
  'hub/fallbackRouter.js',
  'hub/workspaceLock.js',
  'hub/drivers/apiAgent.js',
  'hub/drivers/apiAgentTools.js',
  'hub/drivers/cliSubagent.js',
  'hub/drivers/qoderTraeCli.js',
  'hub/drivers/qoderTraeAuth.js',
  'hub/quota/balanceApi.js',
  'hub/quota/rateLimit.js',
  'hub/quota/localLedger.js',
  'hub/quota/workbuddyJsonlLedger.js',
  'hub/quota/oauthCredits.js',
  'hub/quota/index.js',
  'hub/taskManager.js',
  'hub/fileAnalysisRouter.js',
  'hub/mainAgent.js',
  'hub/httpRoutes.js',
  'hub/index.js',
  'hub/iconResolver.js',
  'hub/hudVisualState.js',
  'shared/modelDiscovery.js',
];

/**
 * Files that must exist in the compiled build even before dist is discoverable.
 * The full list is auto-discovered from dist so newly added runtime modules
 * (for example new hub routers) can never be silently left out of app.asar.
 */
const REQUIRED_ENTRY_FILES = [
  'desktop.js',
  'customPreload.js',
  'contextUsagePreload.js',
  'deepseekHudPreload.js',
  'proxy.js',
  'hub/index.js',
  'hub/httpRoutes.js',
];

function discoverRuntimeBuildFiles() {
  const files = new Set([...BASE_BUILD_FILES, ...REQUIRED_ENTRY_FILES]);
  const dist = path.join(PROJECT, 'dist');
  const skipAtAnyDepth = new Set(['node_modules', '__mocks__', '__tests__', 'fixtures']);
  const skipTopLevel = new Set(['hud']);
  const walk = (directory, relative = '') => {
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (skipAtAnyDepth.has(entry.name) || (!relative && skipTopLevel.has(entry.name))) continue;
        walk(path.join(directory, entry.name), rel);
      } else if (entry.isFile() && entry.name.endsWith('.js') && !/\.(?:test|spec)\.js$/.test(entry.name)) {
        files.add(rel);
      }
    }
  };
  walk(dist);
  return [...files].sort();
}

export const REQUIRED_BUILD_FILES = discoverRuntimeBuildFiles();

function fail(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  throw error;
}
function exists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}
function extractFile(archive, name) {
  return asar.extractFile(archive, path.normalize(name));
}
function assertInside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    fail('UNSAFE_PATH', `Path is outside the expected directory: ${target}`);
  }
}
// Do not traverse links/junctions while writing or recursively removing files.
function assertNoLinks(root, target) {
  assertInside(root, target);
  let current = path.resolve(root);
  for (const part of path.relative(root, target).split(path.sep)) {
    current = path.join(current, part);
    if (exists(current) && fs.lstatSync(current).isSymbolicLink()) {
      fail('UNSAFE_PATH', `Refusing a symlink in an installation path: ${current}`);
    }
  }
}
function removeOwned(root, target) {
  assertNoLinks(root, target);
  fs.rmSync(target, { recursive: true, force: true });
}
function hashFile(filename) {
  const hash = createHash('sha256');
  const fd = fs.openSync(filename, 'r');
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, count));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}
export function walk(root, relative = '') {
  const result = [];
  for (const name of fs.readdirSync(path.join(root, relative)).sort()) {
    const item = relative ? `${relative}/${name}` : name;
    const stat = fs.lstatSync(path.join(root, item));
    result.push({ name: item, stat });
    if (stat.isDirectory()) result.push(...walk(root, item));
  }
  return result;
}
function hashDirectory(directory) {
  if (!exists(directory)) return null;
  // macOS may expose /private/var through /var, and user-supplied parent paths
  // may have aliases too. Compare resolved link targets to a resolved root.
  const canonicalDirectory = fs.realpathSync(directory);
  const hash = createHash('sha256');
  for (const { name, stat } of walk(directory)) {
    const filename = path.join(directory, name);
    const kind = stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'link' : 'file';
    if (kind === 'link') {
      const link = fs.readlinkSync(filename);
      if (path.isAbsolute(link)) fail('UNSAFE_PATH', `Unpacked absolute links cannot be relocated safely: ${filename}`);
      assertInside(directory, path.resolve(path.dirname(filename), link));
      try {
        assertInside(canonicalDirectory, fs.realpathSync(filename));
      } catch {
        fail('UNSAFE_PATH', `Unpacked link must resolve inside its own directory: ${filename}`);
      }
      hash.update(JSON.stringify([name, kind, link]));
    } else if (kind === 'file') {
      if (!stat.isFile()) fail('UNSUPPORTED_FILE', `Unsupported file: ${filename}`);
      hash.update(JSON.stringify([name, kind, stat.mode & 0o777, hashFile(filename)]));
    } else hash.update(JSON.stringify([name, kind, stat.mode & 0o777]));
  }
  return hash.digest('hex');
}
function locations(resources) {
  return {
    archive: path.join(resources, 'app.asar'),
    unpacked: path.join(resources, 'app.asar.unpacked'),
    binary: resolveLanguageServerBinary(resources),
  };
}
export function fingerprint(resources) {
  const files = locations(resources);
  for (const filename of Object.values(files)) assertNoLinks(resources, filename);
  return {
    archive: hashFile(files.archive),
    unpacked: hashDirectory(files.unpacked),
    binary: exists(files.binary) ? hashFile(files.binary) : null,
  };
}
function equal(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
// Schema 1 (inside the installation) used the full hash; schema 2 keeps the backup path short.
function backupId(version, original, schema = 2) {
  const slug =
    String(version)
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 50) || 'unknown';
  const hash = createHash('sha256').update(JSON.stringify(original)).digest('hex');
  return `v-${slug}-${schema === 1 ? hash : hash.slice(0, 16)}`;
}
export function stateHome(options = {}) {
  if (options.stateHome) return path.resolve(options.stateHome);
  if (process.env[STATE_HOME_ENV]) return path.resolve(process.env[STATE_HOME_ENV]);
  const home = os.homedir();
  if (process.platform === 'win32')
    return path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), STATE_DIR_NAME);
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', STATE_DIR_NAME);
  return path.join(process.env.XDG_STATE_HOME || path.join(home, '.local', 'state'), STATE_DIR_NAME);
}
/**
 * Restore data (state and the original backup) of one installation. It lives outside the
 * installation: a full copy inside it made the vendor updater fail on paths longer than the
 * Windows limit, and the updater replaces that directory anyway (#66).
 */
export function stateDirectory(resources, options = {}) {
  // One directory per installation, however it is reached: macOS exposes /private/var as /var,
  // and an app path may lead through a link. The installer itself works on the resolved path.
  const canonical = exists(resources) ? fs.realpathSync(resources) : path.resolve(resources);
  const key = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  return path.join(stateHome(options), 'deployments', key);
}
/** Removes the restore data of an installation, wherever this or an earlier version kept it. */
export function removeRestoreData(resources, options = {}) {
  removeOwned(stateHome(options), stateDirectory(resources, options));
  removeOwned(resources, path.join(resources, LEGACY_STATE_DIR));
}
export function resolveResources(input, platform = process.platform, env = process.env) {
  const candidates = input
    ? [path.resolve(input), path.resolve(input, 'Contents', 'Resources'), path.resolve(input, 'resources')]
    : platform === 'darwin'
      ? [
          '/Applications/Antigravity.app/Contents/Resources',
          path.join(os.homedir(), 'Applications/Antigravity.app/Contents/Resources'),
          '/Applications/Antigravity IDE.app/Contents/Resources',
        ]
      : platform === 'win32'
        ? [
            path.join(env.LOCALAPPDATA || os.homedir(), 'Programs/antigravity/resources'),
            path.join(env.LOCALAPPDATA || os.homedir(), 'Programs/Antigravity IDE/resources'),
          ]
        : [
            path.join(os.homedir(), '.local/share/Programs/antigravity/resources'),
            '/opt/Antigravity/resources',
            '/opt/antigravity/resources',
            '/usr/lib/antigravity/resources',
            '/usr/local/lib/antigravity/resources',
          ];
  for (const candidate of candidates) {
    if (exists(path.join(candidate, 'app.asar')) || exists(path.join(candidate, 'app', 'out')))
      return fs.realpathSync(candidate);
  }
  fail('APP_NOT_FOUND', `No Antigravity app.asar found. Pass --resources PATH. Checked: ${candidates.join(', ')}`);
}
function unsupported() {
  fail(
    'NOT_SUPPORTED',
    `The VS Code-based Antigravity IDE (app/out) needs a separate adapter. This patch supports the standalone Electron app only. Copying dist into the IDE does not activate it. ${ISSUE}`,
  );
}
function archiveEntries(archive) {
  asar.uncache(archive);
  return asar.listPackage(archive).map((item) => {
    const name = item.replaceAll('\\', '/').replace(/^\//, '');
    if (!name || name.split('/').some((part) => !part || part === '..' || part === '.') || /[:\0]/.test(name)) {
      fail('UNSAFE_ARCHIVE', `Invalid archive member: ${name}`);
    }
    const entry = asar.statFile(archive, path.normalize(name), false);
    if ('link' in entry) {
      if (path.posix.isAbsolute(entry.link) || entry.link.split(/[\\/]/).includes('..'))
        fail('UNSAFE_ARCHIVE', `Archive link escapes the package: ${name}`);
      if (name === 'dist' || name.startsWith('dist/'))
        fail('UNSUPPORTED_LAYOUT', `Patch destination is a link: ${name}`);
    }
    return { name, entry };
  });
}
export function inspectArchive(archive) {
  const entries = archiveEntries(archive);
  let pkg;
  try {
    pkg = JSON.parse(extractFile(archive, 'package.json').toString());
  } catch {
    fail('UNSUPPORTED_LAYOUT', 'The installed archive has no readable package.json.');
  }
  const main = String(pkg.main || '')
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
  if (main.startsWith('out/') || entries.some(({ name }) => name === 'out/vs/workbench/workbench.desktop.main.js'))
    unsupported();
  if (
    main !== 'dist/main.js' ||
    !entries.some(({ name, entry }) => name === 'dist/preload.js' && !('files' in entry))
  ) {
    fail('UNSUPPORTED_LAYOUT', 'Expected standalone package main=dist/main.js and dist/preload.js. No files changed.');
  }
  extractFile(archive, 'dist/main.js');
  return { version: String(pkg.version || 'unknown'), entries };
}
function readStateFile(root, directory, schema) {
  const filename = path.join(directory, 'state.json');
  assertNoLinks(root, filename);
  if (!exists(filename)) return null;
  let state;
  try {
    state = JSON.parse(fs.readFileSync(filename, 'utf8'));
  } catch {
    fail('INVALID_STATE', `Cannot read ${filename}; the app was not changed.`);
  }
  const validSnapshot = (value) =>
    value &&
    HASH.test(value.archive) &&
    (value.unpacked === null || HASH.test(value.unpacked)) &&
    (value.binary === null || HASH.test(value.binary));
  if (
    state.schema !== schema ||
    typeof state.version !== 'string' ||
    !validSnapshot(state.original) ||
    !validSnapshot(state.patched) ||
    state.backupId !== backupId(state.version, state.original, schema)
  ) {
    fail('INVALID_STATE', 'Patch state failed validation. Refusing to use a backup path from invalid state.');
  }
  return { ...state, location: { root, directory } };
}
/** The last deployment's state, from the per-user directory or, as written by 2.0.x, inside the installation. */
function readState(resources, options = {}) {
  const current = readStateFile(stateHome(options), stateDirectory(resources, options), 2);
  return current || readStateFile(resources, path.join(resources, LEGACY_STATE_DIR), 1);
}
export function readDeployState(resources, options = {}) {
  return readState(resources, options);
}
/**
 * True when the app was updated after it was patched: its restore data belongs to the version
 * the updater replaced. A change to the same version is not an update and stays an error.
 */
function obsolete(state, current, version) {
  return Boolean(state) && !equal(state.patched, current) && state.version !== version;
}
function binaryPlan(resources, requested) {
  const binary = locations(resources).binary;
  return planLanguageServerBinary(exists(binary) ? fs.readFileSync(binary) : null, requested);
}
export function preflight(options = {}) {
  const resources = resolveResources(options.resources, options.platform, options.env);
  if (exists(path.join(resources, 'app', 'out'))) unsupported();
  const files = locations(resources);
  for (const filename of Object.values(files)) assertNoLinks(resources, filename);
  let info = inspectArchive(files.archive);
  const state = readState(resources, options);
  const current = fingerprint(resources);
  const dist = path.resolve(options.dist || path.join(PROJECT, 'dist'));
  let vendorFiles = files;
  let runtimePatch;
  let overlay = null;
  let externalSuffix = null;
  let registry = null;
  let baselineSpans = [];
  if (!options.restore) {
    // Registered tools' fragments are composed into dist/preload.js by this
    // installer, the single app.asar writer (see mod-registry.mjs).
    registry = readModRegistry({ env: options.env, directory: options.modsDir });
    const spans = modSpans(registry);
    // A tool that registered once may have patched the app itself before this
    // installer took its original backup. Its block is removed from that baseline
    // even after it unregisters, so withdrawing a registration really removes it.
    baselineSpans = mergeSpans(spans, state?.mods?.spans);
    verifyBuildClosure(dist);
    if (walk(dist).some(({ stat }) => stat.isSymbolicLink()))
      fail('UNSAFE_BUILD', 'Compiled dist must not contain symlinks.');
    // A repeated installation (including upgrades from the old overlay installer)
    // must start from the verified original for THIS exact installed version.
    // Never compose hooks on already patched files or reuse a stale legacy backup.
    if (state && equal(state.patched, current)) {
      vendorFiles = locations(verifyBackup(state));
      info = inspectArchive(vendorFiles.archive);
    } else if (state && state.version === info.version) {
      // A cooperating patch tool (for example Gemini-Advisor's overlay) may
      // append its own block to dist/preload.js after ours. Restart from the
      // verified vendor backup and keep that foreign suffix byte-for-byte.
      overlay = detectExternalPreloadOverlay(resources, {
        state,
        current,
        dist,
        userDataDir: options.userDataDir,
        modSpans: spans,
      });
      if (overlay) {
        vendorFiles = locations(overlay.backup || verifyBackup(state));
        info = inspectArchive(vendorFiles.archive);
        // Preserve a valid external block; drop a corrupted suffix by rebuilding clean.
        // A registered tool's own block is not kept: its fragment is composed below.
        externalSuffix = overlay.validSuffix ? unregisteredSuffix(overlay.suffix, spans) : null;
      }
    }
    runtimePatch = planRuntimePatch(
      // A registered tool may have patched the archive before this installer took its
      // baseline; drop that copy so the fragment is never included twice.
      (name) =>
        name === PRELOAD_OVERLAY_FILE
          ? stripModSpans(extractFile(vendorFiles.archive, name), baselineSpans)
          : extractFile(vendorFiles.archive, name),
      (name) => fs.readFileSync(path.join(dist, name)),
      options.userDataDir,
    );
    if (registry.mods.length)
      runtimePatch.set(
        PRELOAD_OVERLAY_FILE,
        composePreloadWithMods(runtimePatch.get(PRELOAD_OVERLAY_FILE), registry.mods),
      );
    if (externalSuffix) {
      try {
        new Script(
          Buffer.concat([Buffer.from(runtimePatch.get(PRELOAD_OVERLAY_FILE)), externalSuffix]).toString('utf8'),
          {
            filename: PRELOAD_OVERLAY_FILE,
          },
        );
      } catch {
        externalSuffix = null;
      }
    }
  }
  const plan = options.restore ? null : binaryPlan(resources, options.patchLanguageServer);
  if (options.restore && (!state || !equal(state.patched, current))) {
    const restorableOverlay =
      state && info.version === state.version
        ? detectExternalPreloadOverlay(resources, { state, current, dist, userDataDir: options.userDataDir })
        : null;
    if (!restorableOverlay) {
      fail(
        'RESTORE_REFUSED',
        'The current app does not match this installer’s last patched archive, unpacked files, and binary. An app update or external change must not be overwritten.',
      );
    }
  }
  return {
    resources,
    files,
    ...info,
    state,
    current,
    dist,
    plan,
    vendorFiles,
    runtimePatch,
    overlaid: Boolean(overlay),
    externalOverlaySuffix: externalSuffix,
    mods: registry ? { ...registrySummary(registry), spans: baselineSpans, skipped: registry.skipped } : null,
  };
}
/** Union of marker spans, keeping only well-formed entries (state files are not trusted blindly). */
function mergeSpans(...lists) {
  const merged = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const span of list) {
      const ok = (value) =>
        typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\r\n]/.test(value);
      if (!span || !ok(span.start) || !ok(span.end) || span.start === span.end) continue;
      if (!merged.some((known) => known.start === span.start && known.end === span.end))
        merged.push({ start: span.start, end: span.end });
    }
  }
  return merged;
}
/** The part of an external preload suffix that is not a registered tool's block, or null. */
function unregisteredSuffix(suffix, spans) {
  const rest = stripModSpans(Buffer.from(suffix), spans);
  return rest.toString('utf8').trim() ? rest : null;
}
function copyIfPresent(source, destination) {
  if (exists(source))
    fs.cpSync(source, destination, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
}
function copyInstallation(source, destination) {
  fs.mkdirSync(destination, { recursive: true });
  const from = locations(source);
  const to = locations(destination);
  for (const key of Object.keys(from)) copyIfPresent(from[key], to[key]);
}
function verifyBackup(state) {
  const backup = path.join(state.location.directory, 'backups', state.backupId);
  assertNoLinks(state.location.root, backup);
  if (!exists(locations(backup).archive) || !equal(fingerprint(backup), state.original))
    fail('BACKUP_INVALID', `The saved original backup failed its SHA-256 check: ${backup}`);
  return backup;
}
const PRELOAD_OVERLAY_FILE = 'dist/preload.js';
// Last clean archive produced by this installer (without external preload blocks).
const CLEAN_ARCHIVE_COPY = 'patched.asar';
const APP_PATCH_LOCK_NAME = '.antigravity-app-patch.lock';
const APP_PATCH_LOCK_STALE_MS = 5 * 60 * 1000;
const APP_PATCH_LOCK_TIMEOUT_MS = 60 * 1000;

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function sameEntryContent(firstArchive, firstEntry, secondArchive, secondEntry) {
  if ('link' in firstEntry || 'link' in secondEntry) {
    return 'link' in firstEntry && 'link' in secondEntry && firstEntry.link === secondEntry.link;
  }
  if ('files' in firstEntry || 'files' in secondEntry) {
    return 'files' in firstEntry && 'files' in secondEntry;
  }
  if (Boolean(firstEntry.unpacked) !== Boolean(secondEntry.unpacked)) return false;
  const firstHash = firstEntry.integrity && firstEntry.integrity.hash;
  const secondHash = secondEntry.integrity && secondEntry.integrity.hash;
  if (firstHash && secondHash) return firstHash === secondHash;
  try {
    return extractFile(firstArchive, firstEntry.path).equals(extractFile(secondArchive, secondEntry.path));
  } catch {
    return false;
  }
}

/**
 * Compares the live archive with a clean reference archive: every entry must
 * match except dist/preload.js, which must be the reference preload followed by
 * a non-empty external suffix (the block another patch tool appended).
 */
function matchPreloadOverlayEntries(archive, referenceArchive, spans = []) {
  let liveEntries;
  let referenceEntries;
  try {
    liveEntries = archiveEntries(archive);
    referenceEntries = archiveEntries(referenceArchive);
  } catch {
    return null;
  }
  if (liveEntries.length !== referenceEntries.length) return null;
  const referenceByName = new Map(referenceEntries.map(({ name, entry }) => [name, entry]));
  let livePreload = null;
  let referencePreload = null;
  for (const { name, entry } of liveEntries) {
    const referenceEntry = referenceByName.get(name);
    if (!referenceEntry) return null;
    if (name === PRELOAD_OVERLAY_FILE) {
      if ('files' in entry || 'link' in entry || 'files' in referenceEntry || 'link' in referenceEntry) return null;
      try {
        livePreload = extractFile(archive, name);
        referencePreload = extractFile(referenceArchive, name);
      } catch {
        return null;
      }
      continue;
    }
    const first = { ...entry, path: name };
    const second = { ...referenceEntry, path: name };
    if (!sameEntryContent(archive, first, referenceArchive, second)) return null;
  }
  if (!livePreload || !referencePreload) return null;
  let suffix;
  if (
    livePreload.length > referencePreload.length &&
    livePreload.subarray(0, referencePreload.length).equals(referencePreload)
  ) {
    suffix = Buffer.from(livePreload.subarray(referencePreload.length));
  } else {
    // Our deployment, except that a registered tool rewrote its own block in place
    // (for example an older release that still patched the archive itself).
    if (!spans.length) return null;
    const live = stripModSpans(livePreload, spans);
    const reference = stripModSpans(referencePreload, spans);
    if (live.equals(livePreload) && reference.equals(referencePreload)) return null;
    if (live.length < reference.length || !live.subarray(0, reference.length).equals(reference)) return null;
    suffix = Buffer.from(live.subarray(reference.length));
  }
  let valid = true;
  try {
    new Script(livePreload.toString('utf8'), { filename: PRELOAD_OVERLAY_FILE });
  } catch {
    valid = false;
  }
  return { suffix, valid };
}

/**
 * Fallback for states created before a clean archive copy was persisted.
 * Rebuilds the expected preload from the verified vendor backup plus the
 * dist/modelPatch build that the live archive itself carries, then treats the
 * bytes appended after it as the external suffix. Build files are validated
 * only loosely here because the next deploy regenerates them from current dist.
 */
function detectLegacyPreloadOverlay(archive, state, options) {
  let backup;
  let vendor;
  let runtimePatch;
  try {
    backup = verifyBackup(state);
    vendor = locations(backup).archive;
    inspectArchive(vendor);
    runtimePatch = planRuntimePatch(
      (name) => extractFile(vendor, name),
      (name) => extractFile(archive, `dist/modelPatch/${name}`),
      options.userDataDir,
    );
  } catch {
    return null;
  }
  let livePreload;
  try {
    livePreload = extractFile(archive, PRELOAD_OVERLAY_FILE);
  } catch {
    return null;
  }
  const expected = Buffer.from(runtimePatch.get(PRELOAD_OVERLAY_FILE));
  if (livePreload.length <= expected.length) return null;
  if (!livePreload.subarray(0, expected.length).equals(expected)) return null;
  const suffix = Buffer.from(livePreload.subarray(expected.length));
  let valid = true;
  try {
    new Script(livePreload.toString('utf8'), { filename: PRELOAD_OVERLAY_FILE });
  } catch {
    valid = false;
  }
  let liveEntries;
  let vendorEntries;
  try {
    liveEntries = archiveEntries(archive);
    vendorEntries = archiveEntries(vendor);
  } catch {
    return null;
  }
  const vendorByName = new Map(vendorEntries.map(({ name, entry }) => [name, entry]));
  const liveNames = new Set(liveEntries.map(({ name }) => name));
  for (const { name } of vendorEntries) if (!liveNames.has(name)) return null;
  for (const file of REQUIRED_BUILD_FILES) if (!liveNames.has(`dist/modelPatch/${file}`)) return null;
  const liveContentMatches = (name, entry, expectedBytes) => {
    if ('files' in entry || 'link' in entry) return false;
    const integrity = entry.integrity && entry.integrity.hash;
    if (integrity) return integrity === sha256Hex(expectedBytes);
    try {
      return extractFile(archive, name).equals(expectedBytes);
    } catch {
      return false;
    }
  };
  for (const { name, entry } of liveEntries) {
    const vendorEntry = vendorByName.get(name);
    if (name === PRELOAD_OVERLAY_FILE) {
      if ('files' in entry || 'link' in entry) return null;
      continue;
    }
    if (name === 'dist/main.js' || name === 'dist/languageServer.js') {
      if (!liveContentMatches(name, entry, Buffer.from(runtimePatch.get(name)))) return null;
      continue;
    }
    if (name === 'dist/modelPatch' || name.startsWith('dist/modelPatch/')) {
      if ('link' in entry) return null;
      continue;
    }
    if (!vendorEntry) return null;
    if ('link' in entry || 'link' in vendorEntry) {
      if (entry.link !== vendorEntry.link) return null;
      continue;
    }
    if ('files' in entry || 'files' in vendorEntry) {
      if (!('files' in entry && 'files' in vendorEntry)) return null;
      continue;
    }
    if (Boolean(entry.unpacked) !== Boolean(vendorEntry.unpacked)) return null;
    const liveHash = entry.integrity && entry.integrity.hash;
    const vendorHash = vendorEntry.integrity && vendorEntry.integrity.hash;
    if (liveHash && vendorHash) {
      if (liveHash !== vendorHash) return null;
      continue;
    }
    try {
      if (!extractFile(archive, name).equals(extractFile(vendor, name))) return null;
    } catch {
      return null;
    }
  }
  return { backup, suffix, reference: 'reconstructed', valid };
}

/**
 * Recognizes an archive that is this deployment plus an external block appended
 * to dist/preload.js by a cooperating patch tool (for example Gemini-Advisor).
 * Those tools never rewrite vendor files or our own block: they append after it.
 * `state.patched` always describes the clean deployment; re-deployments keep
 * the suffix byte-for-byte while rebuilding the clean base from current dist.
 */
export function detectExternalPreloadOverlay(resources, options = {}) {
  const archive = path.join(resources, 'app.asar');
  const state = options.state === undefined ? readState(resources, options) : options.state;
  if (!state || typeof state.version !== 'string') return null;
  const current = options.current || fingerprint(resources);
  if (equal(state.patched, current) || equal(state.original, current)) return null;
  if (current.unpacked !== state.patched.unpacked || current.binary !== state.patched.binary) return null;
  let info;
  try {
    info = inspectArchive(archive);
    if (info.version !== state.version) return null;
  } catch {
    return null;
  }
  if (state.location && state.location.directory) {
    try {
      const reference = path.join(state.location.directory, CLEAN_ARCHIVE_COPY);
      if (exists(reference)) {
        let valid = false;
        try {
          valid = hashFile(reference) === state.patched.archive && inspectArchive(reference).version === state.version;
        } catch {
          valid = false;
        }
        if (valid) {
          const spans = options.modSpans || modSpans(readModRegistry({ env: options.env, directory: options.modsDir }));
          const matched = matchPreloadOverlayEntries(archive, reference, spans);
          if (!matched) return null;
          return { state, info, suffix: matched.suffix, validSuffix: Boolean(matched.valid), current, reference: 'archive' };
        }
      }
    } catch {
      // fall through to reconstruction
    }
  }
  const legacy = detectLegacyPreloadOverlay(archive, state, options);
  if (!legacy) return null;
  return {
    state,
    info,
    suffix: legacy.suffix,
    validSuffix: Boolean(legacy.valid),
    backup: legacy.backup,
    current,
    reference: legacy.reference,
  };
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}
/**
 * Cross-process lock shared with other cooperating patch tools (Gemini-Advisor
 * uses the same file). Prevents two tools from swapping/rewriting app.asar at
 * the same moment.
 */
function acquireAppPatchLock(resources) {
  const lock = path.join(resources, APP_PATCH_LOCK_NAME);
  const payload = JSON.stringify({ tool: 'subjects-of-queengravity', pid: process.pid, created: Date.now() });
  const deadline = Date.now() + APP_PATCH_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx');
      try {
        fs.writeFileSync(fd, payload);
      } finally {
        fs.closeSync(fd);
      }
      return {
        release() {
          try {
            if (fs.readFileSync(lock, 'utf8') === payload) fs.unlinkSync(lock);
          } catch {
            // already gone or held by a newer owner after a stale takeover
          }
        },
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let stale = false;
      let missing = false;
      try {
        const stat = fs.statSync(lock);
        if (Date.now() - stat.mtimeMs > APP_PATCH_LOCK_STALE_MS) stale = true;
        else {
          try {
            const held = JSON.parse(fs.readFileSync(lock, 'utf8'));
            if (held && Number.isInteger(held.pid) && held.pid !== process.pid && !processAlive(held.pid)) stale = true;
          } catch (readError) {
            if (readError.code === 'ENOENT') missing = true;
          }
        }
      } catch (statError) {
        if (statError.code === 'ENOENT') missing = true;
      }
      if (missing) continue;
      if (stale) {
        try {
          fs.unlinkSync(lock);
        } catch {
          // another waiter removed it first
        }
        continue;
      }
      if (Date.now() >= deadline) fail('PATCH_LOCKED', `Another patch tool is updating ${lock}; retry after it finishes.`);
      sleepSync(100);
    }
  }
}

/** Read-only update recovery inspection; does not require a compiled addon. */
export function inspectForUpdate(options = {}) {
  const resources = resolveResources(options.resources, options.platform, options.env);
  if (exists(path.join(resources, 'app', 'out'))) unsupported();
  for (const filename of Object.values(locations(resources))) assertNoLinks(resources, filename);
  const info = inspectArchive(locations(resources).archive);
  const state = readState(resources, options);
  const current = fingerprint(resources);
  if (obsolete(state, current, info.version)) return { resources, version: info.version, status: 'unmanaged' };
  if (state && !equal(state.patched, current)) {
    const overlaid =
      state.version === info.version
        ? detectExternalPreloadOverlay(resources, { state, current, dist: options.dist })
        : null;
    if (!overlaid)
      fail('RESTORE_REFUSED', 'This installation changed after patching, possibly during an update. Do not restore an older backup over it.');
  }
  if (state) verifyBackup(state);
  return { resources, version: info.version, status: state ? 'managed' : 'unmanaged' };
}
export async function packPreservingUnpacked(source, candidate, originalEntries) {
  const original = new Map(originalEntries.map(({ name, entry }) => [name, entry]));
  const streams = walk(source).map(({ name, stat }) => {
    const before = original.get(name);
    let unpacked = Boolean(before?.unpacked);
    for (
      let ancestor = path.posix.dirname(name);
      !unpacked && ancestor !== '.';
      ancestor = path.posix.dirname(ancestor)
    ) {
      unpacked = Boolean(original.get(ancestor)?.unpacked);
    }
    if (stat.isDirectory()) return { type: 'directory', path: name, unpacked };
    const streamGenerator = () => fs.createReadStream(path.join(source, name));
    if (before && 'link' in before)
      return {
        type: 'link',
        path: name,
        unpacked,
        stat,
        streamGenerator,
        symlink: path.posix.relative(path.posix.dirname(name), before.link.replaceAll('\\', '/')),
      };
    if (stat.isSymbolicLink())
      return {
        type: 'link',
        path: name,
        unpacked,
        stat,
        streamGenerator,
        symlink: fs.readlinkSync(path.join(source, name)),
      };
    return { type: 'file', path: name, unpacked, stat, streamGenerator };
  });
  await asar.createPackageFromStreams(candidate, streams);
}
function copyMissingUnpacked(source, destination) {
  if (!exists(source)) return;
  fs.mkdirSync(destination, { recursive: true });
  for (const { name, stat } of walk(source)) {
    const target = path.join(destination, name);
    if (exists(target)) continue;
    assertNoLinks(destination, target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (stat.isDirectory()) fs.mkdirSync(target, { mode: stat.mode & 0o777 });
    else if (stat.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(path.join(source, name)), target);
    else {
      fs.copyFileSync(path.join(source, name), target);
      fs.chmodSync(target, stat.mode & 0o777);
    }
  }
}
async function packCandidate(source, candidate, entries) {
  const plan = path.join(path.dirname(source), 'unpacked-plan.json');
  fs.writeFileSync(plan, JSON.stringify(entries));
  // ASAR 4.3's stream packer hashes relative paths from cwd. Isolate packing in
  // a child with cwd=source so its integrity hashes match the bytes it writes.
  // Only our installer and pinned packaging library run; vendor JS is never loaded.
  const script = `import fs from 'node:fs'; import {packPreservingUnpacked} from ${JSON.stringify(import.meta.url)}; await packPreservingUnpacked(process.argv[1], process.argv[2], JSON.parse(fs.readFileSync(process.argv[3], 'utf8')));`;
  await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', script, source, candidate, plan], {
    cwd: source,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
}
function verifyArchiveIntegrity(archive) {
  for (const { name, entry } of archiveEntries(archive)) {
    if ('files' in entry || 'link' in entry) continue;
    const bytes = extractFile(archive, name);
    if (bytes.length !== entry.size || entry.integrity?.hash !== createHash('sha256').update(bytes).digest('hex')) {
      fail('PACK_INVALID', `Archive integrity validation failed: ${name}`);
    }
  }
}
const RELATIVE_MODULE_CALL = /(?:require|import)\s*\(\s*['"`](\.[^'"`]+)['"`]\s*\)/g;

function resolveRelativeModule(fromFile, specifier, hasFile) {
  const normalized = fromFile.replaceAll('\\', '/');
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(normalized), specifier));
  if (!base || base === '..' || base.startsWith('../') || path.posix.isAbsolute(base)) return null;
  for (const candidate of [base, `${base}.js`, `${base}.json`, `${base}/index.js`]) {
    if (hasFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Refuse a build whose compiled files reference a relative module that is
 * missing from the build manifest or from dist. This runs before anything is
 * packaged, so a missing hub module can never reach app.asar.
 */
function verifyBuildClosure(dist) {
  const sources = new Map();
  for (const file of REQUIRED_BUILD_FILES) {
    const filename = path.join(dist, ...file.split('/'));
    if (!exists(filename) || !fs.statSync(filename).isFile() || fs.statSync(filename).size === 0)
      fail('BUILD_MISSING', `Missing compiled patch ${filename}. Run npm ci and npm run build first.`);
    sources.set(file, fs.readFileSync(filename, 'utf8'));
  }
  const broken = [];
  for (const file of REQUIRED_BUILD_FILES) {
    const source = sources.get(file);
    RELATIVE_MODULE_CALL.lastIndex = 0;
    let match;
    while ((match = RELATIVE_MODULE_CALL.exec(source))) {
      if (!resolveRelativeModule(file, match[1], (candidate) => sources.has(candidate))) {
        broken.push(`${file} -> ${match[1]}`);
      }
    }
  }
  if (broken.length) {
    const sample = [...new Set(broken)].slice(0, 8).join('; ');
    const extra = broken.length > 8 ? ` (+${broken.length - 8} more)` : '';
    fail('BUILD_INCOMPLETE', `Compiled build has unresolved relative imports: ${sample}${extra}.`);
  }
}

/**
 * Final validation of the packaged candidate archive, before it can be
 * swapped into the installation: every packaged runtime module must be valid
 * JavaScript and every relative require/import inside the archive must resolve
 * to another packaged file.
 */
function verifyArchiveRuntimeClosure(archive) {
  const entries = archiveEntries(archive);
  const fileNames = new Set(
    entries.filter(({ entry }) => !('files' in entry) && !('link' in entry)).map(({ name }) => name),
  );
  const targets = entries
    .map(({ name }) => name)
    .filter(
      (name) =>
        (name.startsWith('dist/modelPatch/') && name.endsWith('.js')) ||
        name === 'dist/main.js' ||
        name === 'dist/languageServer.js' ||
        name === 'dist/preload.js',
    );
  const broken = [];
  for (const name of targets) {
    let source;
    try {
      source = extractFile(archive, name).toString('utf8');
    } catch {
      broken.push(`${name} (unreadable)`);
      continue;
    }
    try {
      new Script(source, { filename: name });
    } catch (error) {
      fail('PACK_INVALID', `Packaged JavaScript failed syntax validation: ${name}: ${error.message}`);
    }
    RELATIVE_MODULE_CALL.lastIndex = 0;
    let match;
    while ((match = RELATIVE_MODULE_CALL.exec(source))) {
      if (!resolveRelativeModule(name, match[1], (candidate) => fileNames.has(candidate))) {
        broken.push(`${name} -> ${match[1]}`);
      }
    }
  }
  if (broken.length) {
    const sample = [...new Set(broken)].slice(0, 8).join('; ');
    const extra = broken.length > 8 ? ` (+${broken.length - 8} more)` : '';
    fail('PACK_INVALID', `Packaged runtime has unresolved relative imports: ${sample}${extra}`);
  }
}

// Current archive, unpacked files, binary, and state participate in one reversible swap.
// A replacement outside the installation (the state file) names its own root and a rollback path
// next to it, because a rename cannot cross volumes.
function swapTransaction(resources, staging, replacements, rename = fs.renameSync) {
  const steps = [];
  try {
    for (let index = 0; index < replacements.length; index++) {
      const { target, candidate, root = resources } = replacements[index];
      assertNoLinks(root, target);
      const previous = replacements[index].previous || path.join(staging, `rollback-${index}`);
      const step = { target, previous, root, moved: false, installed: false };
      steps.push(step);
      if (exists(target)) {
        rename(target, previous);
        step.moved = true;
      }
      if (candidate && exists(candidate)) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        rename(candidate, target);
        step.installed = true;
      }
    }
  } catch (error) {
    try {
      for (const step of steps.reverse()) {
        if (step.installed) removeOwned(step.root, step.target);
        if (step.moved) fs.renameSync(step.previous, step.target);
      }
    } catch (rollbackError) {
      const failure = new Error(
        `ROLLBACK_REQUIRED: ${rollbackError.message}. Original files are retained in ${staging}. Initial error: ${error.message}`,
      );
      failure.keepStaging = true;
      throw failure;
    }
    throw error;
  }
}
export async function deploy(options = {}, operations = {}) {
  if (options.check) return deployUnlocked(options, operations);
  const resources = resolveResources(options.resources, options.platform, options.env);
  const appLock = acquireAppPatchLock(resources);
  try {
    return await deployUnlocked(options, operations);
  } finally {
    appLock.release();
  }
}
async function deployUnlocked(options = {}, operations = {}) {
  const info = preflight(options);
  if (options.check)
    return { action: 'check', resources: info.resources, version: info.version, binaryMode: info.plan?.mode };
  const { resources, files, state, current } = info;
  const home = stateHome(options);
  const meta = stateDirectory(resources, options);
  const legacyMeta = path.join(resources, LEGACY_STATE_DIR);
  fs.mkdirSync(home, { recursive: true });
  assertNoLinks(home, meta);
  fs.mkdirSync(meta, { recursive: true });
  const lock = path.join(meta, 'deploy.lock');
  let lockFd;
  try {
    lockFd = fs.openSync(lock, 'wx');
  } catch {
    fail('DEPLOY_LOCKED', `Another deployment or an interrupted run owns ${lock}. Inspect it before retrying.`);
  }
  fs.writeFileSync(lockFd, `pid=${process.pid}\n`);
  let staging;
  let keepStaging = false;
  let originalBackup;
  let succeeded = false;
  let nextState = null;
  const previousState = path.join(meta, 'previous-state.json');
  const stateCandidate = path.join(meta, 'next-state.json');
  try {
    if (!equal(fingerprint(resources), current))
      fail('APP_CHANGED', 'The app changed during preflight. Close Antigravity and retry.');
    staging = fs.mkdtempSync(path.join(resources, '.antigravity-patch-'));
    const candidateRoot = path.join(staging, 'candidate');
    const candidate = locations(candidateRoot);
    fs.mkdirSync(candidateRoot);
    if (options.restore) {
      originalBackup = verifyBackup(state);
      copyInstallation(originalBackup, candidateRoot);
      if (!equal(fingerprint(candidateRoot), state.original))
        fail('BACKUP_INVALID', 'The prepared restore does not match the original backup.');
    } else {
      const source = path.join(staging, 'source');
      const externalSuffix = info.externalOverlaySuffix ? Buffer.from(info.externalOverlaySuffix) : null;
      const pack = operations.pack || packCandidate;
      // Preserve the installed vendor runtime. Our modules live in their own
      // directory; only three validated integration hooks change vendor files.
      asar.extractAll(info.vendorFiles.archive, source);
      for (const file of REQUIRED_BUILD_FILES) {
        const target = path.join(source, 'dist', 'modelPatch', file);
        assertNoLinks(source, target);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(info.dist, file), target);
      }
      for (const [name, contents] of info.runtimePatch) {
        const target = path.join(source, name);
        assertNoLinks(source, target);
        fs.writeFileSync(target, contents);
      }
      const marker = path.join(source, 'antigravity-proxy.json');
      if (info.plan.mode === 'fixed') fs.writeFileSync(marker, JSON.stringify({ requiredPort: 50999 }) + '\n');
      if (info.plan.mode === 'dynamic' && exists(marker)) removeOwned(source, marker);
      // Pack the clean base first. It is cached as the reference archive used
      // to recognize (and preserve) future external preload overlays.
      let cleanArchive = candidate.archive;
      if (externalSuffix) {
        cleanArchive = path.join(staging, 'clean.asar');
        await pack(source, cleanArchive, info.entries);
        inspectArchive(cleanArchive);
        verifyArchiveIntegrity(cleanArchive);
        const cleanPreload = Buffer.from(info.runtimePatch.get(PRELOAD_OVERLAY_FILE));
        if (!extractFile(cleanArchive, PRELOAD_OVERLAY_FILE).equals(cleanPreload))
          fail('PACK_INVALID', `Packaged clean preload does not match the build: ${PRELOAD_OVERLAY_FILE}`);
        fs.writeFileSync(path.join(source, PRELOAD_OVERLAY_FILE), Buffer.concat([cleanPreload, externalSuffix]));
      }
      // Rebuild referenced unpacked entries cleanly; then preserve unlisted vendor
      // extras without overwriting newly generated files or following live links.
      await pack(source, candidate.archive, info.entries);
      copyMissingUnpacked(info.vendorFiles.unpacked, candidate.unpacked);
      fs.chmodSync(candidate.archive, fs.statSync(files.archive).mode & 0o777);
      inspectArchive(candidate.archive);
      verifyArchiveIntegrity(candidate.archive);
      verifyArchiveRuntimeClosure(candidate.archive);
      for (const file of REQUIRED_BUILD_FILES) {
        if (
          !extractFile(candidate.archive, `dist/modelPatch/${file}`).equals(fs.readFileSync(path.join(info.dist, file)))
        )
          fail('PACK_INVALID', `Packaged patch does not match the build: ${file}`);
      }
      const installedPatch = new Map(info.runtimePatch);
      if (externalSuffix) {
        installedPatch.set(
          PRELOAD_OVERLAY_FILE,
          Buffer.concat([Buffer.from(info.runtimePatch.get(PRELOAD_OVERLAY_FILE)), externalSuffix]),
        );
      }
      for (const [name, contents] of installedPatch) {
        if (!extractFile(candidate.archive, name).equals(contents))
          fail('PACK_INVALID', `Packaged runtime hook does not match preflight: ${name}`);
      }
      copyIfPresent(files.binary, candidate.binary);
      if (info.plan.bytes) {
        fs.writeFileSync(candidate.binary, info.plan.bytes);
        fs.chmodSync(candidate.binary, fs.statSync(files.binary).mode & 0o777);
      }
      const repeated = Boolean(state && (equal(state.patched, current) || info.overlaid));
      const original = repeated ? state.original : current;
      const version = repeated ? state.version : info.version;
      const installedFingerprint = fingerprint(candidateRoot);
      nextState = {
        schema: 2,
        version,
        backupId: backupId(version, original),
        original,
        patched: externalSuffix ? { ...installedFingerprint, archive: hashFile(cleanArchive) } : installedFingerprint,
        // Which registered fragments this deployment composed; auto-adapt redeploys when they change.
        mods: info.mods ? { digest: info.mods.digest, ids: info.mods.ids, spans: info.mods.spans } : undefined,
      };
      originalBackup = path.join(meta, 'backups', nextState.backupId);
      assertNoLinks(home, originalBackup);
      if (exists(originalBackup)) verifyBackup({ ...nextState, location: { root: home, directory: meta } });
      else {
        // The original comes from the verified backup of a repeated patch (possibly one an
        // earlier version kept inside the installation), otherwise from the app as installed.
        const from = repeated ? verifyBackup(state) : resources;
        const backupCandidate = fs.mkdtempSync(path.join(meta, 'incoming-'));
        try {
          copyInstallation(from, backupCandidate);
          if (!equal(fingerprint(backupCandidate), original))
            fail('APP_CHANGED', 'The app changed while its original backup was being prepared.');
          fs.mkdirSync(path.dirname(originalBackup), { recursive: true });
          fs.renameSync(backupCandidate, originalBackup);
        } finally {
          removeOwned(home, backupCandidate);
        }
      }
    }
    if (!equal(fingerprint(resources), current))
      fail('APP_CHANGED', 'The installed app changed during packaging. No candidate was installed.');
    const stateTarget = path.join(meta, 'state.json');
    removeOwned(home, stateCandidate);
    removeOwned(home, previousState);
    if (nextState) fs.writeFileSync(stateCandidate, JSON.stringify(nextState, null, 2) + '\n');
    const replacements = [
      { target: files.archive, candidate: candidate.archive },
      { target: files.unpacked, candidate: candidate.unpacked },
    ];
    // Fingerprint/backup the binary always; replace it only for an explicit patch or restore.
    if (options.restore || info.plan?.bytes) replacements.push({ target: files.binary, candidate: candidate.binary });
    replacements.push({
      target: stateTarget,
      candidate: nextState ? stateCandidate : null,
      root: home,
      previous: previousState,
    });
    swapTransaction(resources, staging, replacements, operations.rename);
    asar.uncache(files.archive);
    if (nextState) {
      try {
        const referenceSource = info.externalOverlaySuffix ? path.join(staging, 'clean.asar') : files.archive;
        const copyTarget = path.join(meta, CLEAN_ARCHIVE_COPY);
        const copyTemp = `${copyTarget}.tmp`;
        fs.copyFileSync(referenceSource, copyTemp);
        fs.renameSync(copyTemp, copyTarget);
      } catch {
        // The archive copy is an optimization; legacy reconstruction still works.
        try {
          removeOwned(meta, path.join(meta, `${CLEAN_ARCHIVE_COPY}.tmp`));
        } catch {
          // ignore cleanup failure
        }
      }
    }
    succeeded = true;
    let owner = null;
    if (!options.restore && options.declareOwner !== false) {
      try {
        owner = { file: writeOwnerFile(RUNTIME_PATCH_MARKER, { env: options.env, directory: options.modsDir }) };
      } catch (error) {
        owner = { error: error?.message || String(error) };
      }
    }
    return {
      action: options.restore ? 'restore' : 'apply',
      resources,
      version: info.version,
      binaryMode: info.plan?.mode,
      backup: originalBackup,
      mods: info.mods,
      owner,
    };
  } catch (error) {
    keepStaging = Boolean(error.keepStaging);
    throw error;
  } finally {
    fs.closeSync(lockFd);
    if (staging && !keepStaging) removeOwned(resources, staging);
    if (!keepStaging) removeOwned(home, lock);
    if (succeeded) tidyRestoreData(resources, home, meta, legacyMeta, nextState, previousState);
    else if (!keepStaging) {
      removeOwned(home, stateCandidate);
      if (exists(meta) && fs.readdirSync(meta).length === 0) fs.rmdirSync(meta);
    }
  }
}
/**
 * After a successful run: a restore leaves nothing behind, and a patch keeps only the backup of
 * the version now installed. Restore data that 2.0.x kept inside the installation is removed in
 * both cases; its backup was copied out before the swap when it was still needed.
 */
function tidyRestoreData(resources, home, meta, legacyMeta, nextState, previousState) {
  if (!nextState) removeOwned(home, meta);
  else {
    removeOwned(home, previousState);
    const backups = path.join(meta, 'backups');
    for (const name of exists(backups) ? fs.readdirSync(backups) : []) {
      if (name !== nextState.backupId) removeOwned(home, path.join(backups, name));
    }
  }
  removeOwned(resources, legacyMeta);
}
export function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--resources') {
      if (!argv[index + 1] || argv[index + 1].startsWith('--')) fail('USAGE', '--resources requires a path.');
      options.resources = argv[++index];
    } else if (arg === '--check') options.check = true;
    else if (arg === '--restore') options.restore = true;
    else if (arg === '--patch-language-server') options.patchLanguageServer = true;
    else if (arg === '--skip-hub-setup') options.skipHubSetup = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else fail('USAGE', `Unknown argument: ${arg}`);
  }
  if ((options.check && options.restore) || (options.restore && options.patchLanguageServer))
    fail('USAGE', '--check/--restore and --restore/--patch-language-server cannot be combined.');
  return options;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help)
      console.log(
        'Usage: node scripts/deploy.mjs [--resources PATH] [--check|--restore] [--patch-language-server] [--skip-hub-setup] [--force]\nClose Antigravity before applying/restoring; reopen it manually afterward. --force skips the running-app check.',
      );
    else {
      if (!options.check)
        console.log('Close Antigravity before deploying. This installer does not stop or launch applications.');
      if (
        !options.check &&
        !options.restore &&
        /\.app[\\/]Contents[\\/]Resources$/.test(resolveResources(options.resources))
      )
        console.warn(
          'WARNING: patching a macOS .app in place invalidates its code signature, so macOS may report the app as damaged. To leave the official app untouched, run "npm run mac:clone" to patch a separate, re-signed copy instead.',
        );
      if (!options.check && !options.force) {
        // Replacing app.asar under a running app mixes old and new code across its windows.
        const running = detectRunningProcesses();
        if (running.antigravity || running.languageServer)
          fail(
            'APP_RUNNING',
            'Antigravity (or its language server) is running. Close it before deploying or restoring; pass --force to skip this check.',
          );
      }
      const result = await deploy(options);
      console.log(
        `${result.action === 'check' ? 'CHECK PASSED (no files changed)' : result.action === 'restore' ? 'RESTORED' : 'PATCH INSTALLED'}: standalone ${result.version} at ${result.resources}`,
      );
      if (result.backup) console.log(`Original backup: ${result.backup}`);
      if (result.mods?.ids?.length) console.log(`Registered preload fragments: ${result.mods.ids.join(', ')}`);
      for (const { id, reason } of result.mods?.skipped || [])
        console.warn(`WARNING: skipped registered fragment ${id}: ${reason}`);
      if (result.owner?.error) console.warn(`WARNING: could not declare app.asar owner: ${result.owner.error}`);
      if (result.binaryMode === 'fixed')
        console.log('The recognized language-server endpoint requires local proxy port 50999.');
      if (!options.check)
        console.log('Reopen Antigravity manually. Runtime behavior still needs verification in the app.');
      if (!options.check && !options.restore && !options.skipHubSetup) {
        try {
          const hub = await configureHubMcp({ action: 'apply' });
          console.log(`Hub MCP & plugin synced (MCP: ${hub.status}, plugin: ${hub.plugin?.status ?? 'n/a'}).`);
        } catch (error) {
          console.warn(`WARNING: Hub MCP setup skipped: ${error.message}`);
          try {
            const plugin = configureHubPlugin({ action: 'apply' });
            console.log(`Hub rule plugin synced (plugin: ${plugin.status}).`);
          } catch (pluginError) {
            console.warn(`WARNING: Hub rule plugin setup skipped: ${pluginError.message}`);
          }
        }
      } else if (options.restore && !options.skipHubSetup) {
        try {
          const hub = await configureHubMcp({ action: 'restore' });
          console.log(`Hub MCP & plugin restored (MCP: ${hub.status}, plugin: ${hub.plugin?.status ?? 'n/a'}).`);
        } catch (error) {
          console.warn(`WARNING: Hub MCP restore skipped: ${error.message}`);
          try {
            const plugin = configureHubPlugin({ action: 'restore' });
            console.log(`Hub rule plugin restored (plugin: ${plugin.status}).`);
          } catch (pluginError) {
            console.warn(`WARNING: Hub rule plugin restore skipped: ${pluginError.message}`);
          }
        }
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
