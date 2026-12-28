#!/usr/bin/env node
/**
 * Zero-code live Antigravity upgrade analyzer & self-heal pipeline (P1).
 *
 * Automates the repetitive upgrade loop:
 * 1. Diffs the previously backed-up vendor `app.asar` & `language_server.exe`
 *    against the newly installed Antigravity version.
 * 2. Runs `deploy.mjs --check` (AST runtime patch + binary anchor validation).
 * 3. Outputs a concise compatibility report (`--json` or human-readable).
 * 4. With `--apply`, deploys directly (when Antigravity is closed) or safely
 *    schedules the one-shot offline installer (`offline_install.py`) after
 *    passing its `--check-other-tasks` preflight guard.
 */
import * as asar from '@electron/asar';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getAutoAdaptStatus, CONFIG_NAME } from './auto-adapt.mjs';
import { resolveLanguageServerBinary } from './app-process.mjs';
import { deploy, readDeployState, resolveResources, stateDirectory } from './deploy.mjs';
import { detectHostCapabilitiesFromAsar } from './host-capabilities.mjs';
import { ORIGINAL_LANGUAGE_SERVER_URL, PATCHED_LANGUAGE_SERVER_URL } from './language-server-binary-patch.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_OFFLINE_INSTALLER = path.join(
  os.homedir(),
  '.gemini',
  'config',
  'skills',
  'antigravity-offline-installer',
  'scripts',
  'offline_install.py',
);

export const CRITICAL_ASAR_FILES = [
  'dist/main.js',
  'dist/languageServer.js',
  'dist/lsDefaults.js',
  'dist/preload.js',
  'dist/utils.js',
  'dist/authBootstrap.js',
];

export function parseAdaptLiveArgs(argv = []) {
  const usage =
    'Usage: node scripts/adapt-live.mjs [--resources PATH] [--state-home PATH] [--dist PATH] [--apply] [--json] [--no-build] [--patch-language-server|--no-patch-language-server] [--no-offline-restart]';
  const options = {
    resources: undefined,
    stateHome: undefined,
    dist: path.join(REPO_ROOT, 'dist'),
    apply: false,
    json: false,
    noBuild: false,
    patchLanguageServer: undefined,
    noOfflineRestart: false,
    offlineInstaller: DEFAULT_OFFLINE_INSTALLER,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--resources') {
      if (!next || next.startsWith('--')) throw new Error(usage);
      options.resources = path.resolve(next);
      i++;
    } else if (arg === '--state-home') {
      if (!next || next.startsWith('--')) throw new Error(usage);
      options.stateHome = path.resolve(next);
      i++;
    } else if (arg === '--dist') {
      if (!next || next.startsWith('--')) throw new Error(usage);
      options.dist = path.resolve(next);
      i++;
    } else if (arg === '--offline-installer') {
      if (!next || next.startsWith('--')) throw new Error(usage);
      options.offlineInstaller = path.resolve(next);
      i++;
    } else if (arg === '--apply') {
      options.apply = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--no-build') {
      options.noBuild = true;
    } else if (arg === '--patch-language-server') {
      options.patchLanguageServer = true;
    } else if (arg === '--no-patch-language-server') {
      options.patchLanguageServer = false;
    } else if (arg === '--no-offline-restart') {
      options.noOfflineRestart = true;
    } else {
      throw new Error(usage);
    }
  }
  return options;
}

function sha12(buffer) {
  return createHash('sha256').update(buffer).digest('hex').slice(0, 12);
}

function listNonNodeModuleFiles(asarPath) {
  const raw = asar.listPackage(asarPath);
  const files = [];
  for (const entry of raw) {
    const rel = entry.replace(/^[/\\]+/, '').replace(/\\/g, '/');
    if (!rel || rel === 'node_modules' || rel.startsWith('node_modules/')) continue;
    try {
      asar.extractFile(asarPath, rel);
      files.push(rel);
    } catch {
      /* directory or unpacked entry */
    }
  }
  return files;
}

function readAsarPackageVersion(asarPath) {
  try {
    const pkg = JSON.parse(asar.extractFile(asarPath, 'package.json').toString('utf8'));
    return String(pkg?.version || 'unknown');
  } catch {
    return 'unknown';
  }
}

export function diffAsarArchives(oldAsarPath, newAsarPath) {
  if (!oldAsarPath || !fs.existsSync(oldAsarPath) || !newAsarPath || !fs.existsSync(newAsarPath)) {
    return null;
  }
  const oldFiles = listNonNodeModuleFiles(oldAsarPath);
  const newFiles = listNonNodeModuleFiles(newAsarPath);
  const oldSet = new Set(oldFiles);
  const newSet = new Set(newFiles);

  const added = newFiles.filter((f) => !oldSet.has(f));
  const removed = oldFiles.filter((f) => !newSet.has(f));
  const changed = [];
  for (const rel of newFiles) {
    if (!oldSet.has(rel)) continue;
    if (sha12(asar.extractFile(oldAsarPath, rel)) !== sha12(asar.extractFile(newAsarPath, rel))) {
      changed.push(rel);
    }
  }

  const criticalFiles = {};
  for (const rel of CRITICAL_ASAR_FILES) {
    const hasOld = oldSet.has(rel);
    const hasNew = newSet.has(rel);
    if (!hasOld && !hasNew) criticalFiles[rel] = 'absent';
    else if (!hasNew) criticalFiles[rel] = 'removed';
    else if (!hasOld) criticalFiles[rel] = 'added';
    else {
      criticalFiles[rel] =
        sha12(asar.extractFile(oldAsarPath, rel)) === sha12(asar.extractFile(newAsarPath, rel))
          ? 'same'
          : 'changed';
    }
  }

  return {
    oldVersion: readAsarPackageVersion(oldAsarPath),
    newVersion: readAsarPackageVersion(newAsarPath),
    oldFileCount: oldFiles.length,
    newFileCount: newFiles.length,
    added,
    removed,
    changed,
    criticalFiles,
  };
}

function countNeedle(buffer, needle) {
  let count = 0;
  let offset = 0;
  while (offset <= buffer.length - needle.length) {
    const idx = buffer.indexOf(needle, offset);
    if (idx < 0) break;
    count += 1;
    offset = idx + needle.length;
  }
  return count;
}

export function inspectLanguageServerBinary(oldBinPath, newBinPath) {
  const newExists = Boolean(newBinPath && fs.existsSync(newBinPath));
  if (!newExists) {
    return { present: false, oldBytes: null, newBytes: null, deltaBytes: null, originalUrlCount: 0, patchedUrlCount: 0 };
  }
  const newBuf = fs.readFileSync(newBinPath);
  const oldExists = Boolean(oldBinPath && fs.existsSync(oldBinPath));
  const oldBytes = oldExists ? fs.statSync(oldBinPath).size : null;
  return {
    present: true,
    oldBytes,
    newBytes: newBuf.length,
    deltaBytes: oldBytes !== null ? newBuf.length - oldBytes : null,
    originalUrlCount: countNeedle(newBuf, ORIGINAL_LANGUAGE_SERVER_URL),
    patchedUrlCount: countNeedle(newBuf, PATCHED_LANGUAGE_SERVER_URL),
  };
}

function readPersistedAutoConfig(resources, stateHome) {
  try {
    const dir = stateDirectory(resources, stateHome ? { stateHome } : {});
    const raw = fs.readFileSync(path.join(dir, CONFIG_NAME), 'utf8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export async function analyzeLiveAntigravity(options = {}, deps = {}) {
  const env = deps.env || process.env;
  const platform = deps.platform || process.platform;
  const resources = resolveResources(options.resources, platform, env);
  const stateHome = options.stateHome;
  const dist = options.dist || path.join(REPO_ROOT, 'dist');

  const autoStatus = (deps.getAutoAdaptStatus || getAutoAdaptStatus)({
    resources,
    stateHome,
    platform,
    env,
    ...(deps.runner ? { runner: deps.runner } : {}),
  });

  const persistedConfig = readPersistedAutoConfig(resources, stateHome);
  const patchLanguageServer =
    typeof options.patchLanguageServer === 'boolean'
      ? options.patchLanguageServer
      : Boolean(persistedConfig.patchLanguageServer);

  const deployState = readDeployState(resources, stateHome ? { stateHome } : {});
  const backupDir =
    deployState?.backupId
      ? path.join(stateDirectory(resources, stateHome ? { stateHome } : {}), 'backups', deployState.backupId)
      : null;
  const oldAsar = backupDir ? path.join(backupDir, 'app.asar') : null;
  const newAsar = path.join(resources, 'app.asar');
  const oldBin = backupDir ? resolveLanguageServerBinary(backupDir) : null;
  const newBin = resolveLanguageServerBinary(resources);

  const asarDiff = diffAsarArchives(oldAsar, newAsar);
  const binaryDiff = inspectLanguageServerBinary(oldBin, newBin);
  const hostCapabilities = detectHostCapabilitiesFromAsar(resources);

  let checkPassed = false;
  let checkError = null;
  let checkResult = null;
  if (autoStatus.status === 'patched') {
    checkPassed = true;
  } else {
    try {
      checkResult = await (deps.deploy || deploy)({
        resources,
        dist,
        check: true,
        patchLanguageServer,
        ...(stateHome ? { stateHome } : {}),
      });
      checkPassed = true;
    } catch (err) {
      checkPassed = false;
      checkError = {
        code: err?.code || 'CHECK_FAILED',
        message: err?.message || String(err),
      };
    }
  }

  let verdict = 'INCOMPATIBLE';
  if (autoStatus.status === 'patched') verdict = 'ALREADY_PATCHED';
  else if (checkPassed && autoStatus.appRunning) verdict = 'APP_RUNNING_READY';
  else if (checkPassed) verdict = 'READY_TO_ADAPT';

  return {
    verdict,
    resources,
    installedVersion: autoStatus.installedVersion || autoStatus.version || asarDiff?.newVersion || 'unknown',
    patchedVersion: autoStatus.patchedVersion || deployState?.version || null,
    appRunning: Boolean(autoStatus.appRunning),
    autoStatus: autoStatus.status,
    condition: autoStatus.condition || null,
    patchLanguageServer,
    backupDir: backupDir && fs.existsSync(backupDir) ? backupDir : null,
    capabilities: hostCapabilities,
    asarDiff,
    binaryDiff,
    checkPassed,
    checkResult,
    checkError,
  };
}

function defaultRun(command, args, opts = {}) {
  const res = spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    ...opts,
  });
  return { status: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '' };
}

export async function runAdaptLive(options = {}, deps = {}) {
  const report = await analyzeLiveAntigravity(options, deps);
  if (!options.apply) {
    return {
      exitCode: report.verdict === 'INCOMPATIBLE' ? 2 : 0,
      action: 'plan',
      report,
    };
  }
  if (report.verdict === 'ALREADY_PATCHED') {
    return { exitCode: 0, action: 'already-patched', report };
  }
  if (report.verdict === 'INCOMPATIBLE') {
    return { exitCode: 2, action: 'aborted-incompatible', report };
  }

  const run = deps.run || defaultRun;
  if (!options.noBuild) {
    const buildCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const buildRes = run(buildCmd, ['run', 'build'], { cwd: REPO_ROOT });
    if (buildRes.status !== 0) {
      return {
        exitCode: 1,
        action: 'build-failed',
        report,
        details: buildRes.stderr || buildRes.stdout,
      };
    }
  }

  if (!report.appRunning) {
    const deployRes = await (deps.deploy || deploy)({
      resources: report.resources,
      dist: options.dist || path.join(REPO_ROOT, 'dist'),
      patchLanguageServer: report.patchLanguageServer,
      ...(options.stateHome ? { stateHome: options.stateHome } : {}),
    });
    return { exitCode: 0, action: 'deployed-direct', report, deployRes };
  }

  if (options.noOfflineRestart) {
    return { exitCode: 10, action: 'waiting-app-exit', report };
  }

  const offlineScript = options.offlineInstaller || DEFAULT_OFFLINE_INSTALLER;
  if (!fs.existsSync(offlineScript)) {
    return { exitCode: 10, action: 'offline-installer-missing', report };
  }

  const preflightRes = run('python', [offlineScript, '--check-other-tasks'], { cwd: REPO_ROOT });
  if (preflightRes.status !== 0) {
    return {
      exitCode: preflightRes.status,
      action: 'offline-preflight-blocked',
      report,
      details: (preflightRes.stdout || preflightRes.stderr).trim(),
    };
  }

  const deployCmd = report.patchLanguageServer
    ? 'node scripts/deploy.mjs --patch-language-server'
    : 'node scripts/deploy.mjs';
  const logPath = path.join(os.tmpdir(), `agy_adapt_live_${report.installedVersion}.log`);
  const psScript = [
    "$pythonw = (Get-Command pythonw.exe -ErrorAction Stop).Source",
    `$script = '${offlineScript.replace(/'/g, "''")}'`,
    `$workdir = '${REPO_ROOT.replace(/'/g, "''")}'`,
    `$logPath = '${logPath.replace(/'/g, "''")}'`,
    `$argList = "\`"$script\`" --cwd \`"$workdir\`" --cmd \`"${deployCmd}\`" --post-check \`"node scripts/hash_check.mjs\`" --log \`"$logPath\`""`,
    '$action = New-ScheduledTaskAction -Execute $pythonw -Argument $argList',
    '$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddYears(1)',
    '$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries',
    "Register-ScheduledTask -TaskName 'AGY_Offline_Install_Once' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null",
    "Start-ScheduledTask -TaskName 'AGY_Offline_Install_Once'",
  ].join('; ');
  const schedRes = run('powershell', ['-NoProfile', '-Command', psScript], { cwd: REPO_ROOT });
  if (schedRes.status !== 0) {
    return {
      exitCode: 1,
      action: 'offline-schedule-failed',
      report,
      details: schedRes.stderr || schedRes.stdout,
    };
  }
  return { exitCode: 0, action: 'scheduled-offline-deploy', report, logPath };
}

export function formatAdaptReport(result) {
  const { report, action, logPath, details } = result;
  const lines = [
    `adapt-live verdict: ${report.verdict} (action=${action})`,
    `  installed: ${report.installedVersion} | patched: ${report.patchedVersion || 'none'} | appRunning: ${report.appRunning}`,
    `  resources: ${report.resources}`,
    `  patchLanguageServer: ${report.patchLanguageServer} | checkPassed: ${report.checkPassed}`,
  ];
  if (report.capabilities?.fingerprint) {
    lines.push(`  layout: ${report.capabilities.fingerprint}`);
  }
  if (report.asarDiff) {
    const crit = Object.entries(report.asarDiff.criticalFiles)
      .map(([k, v]) => `${k.replace(/^dist\//, '')}=${v}`)
      .join(', ');
    lines.push(
      `  asar diff (${report.asarDiff.oldVersion} -> ${report.asarDiff.newVersion}): +${report.asarDiff.added.length} -${report.asarDiff.removed.length} ~${report.asarDiff.changed.length}`,
    );
    lines.push(`  critical: ${crit}`);
  }
  if (report.binaryDiff?.present) {
    const deltaMb =
      report.binaryDiff.deltaBytes !== null
        ? `${(report.binaryDiff.deltaBytes / (1024 * 1024)).toFixed(2)}MB`
        : 'n/a';
    lines.push(
      `  language_server.exe: ${(report.binaryDiff.newBytes / (1024 * 1024)).toFixed(1)}MB (delta=${deltaMb}, origUrl=${report.binaryDiff.originalUrlCount}, patchedUrl=${report.binaryDiff.patchedUrlCount})`,
    );
  }
  if (report.checkError) {
    lines.push(`  checkError: [${report.checkError.code}] ${report.checkError.message}`);
  }
  if (logPath) lines.push(`  offlineLog: ${logPath}`);
  if (details) lines.push(`  details: ${details}`);
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  (async () => {
    const options = parseAdaptLiveArgs(process.argv.slice(2));
    const result = await runAdaptLive(options);
    if (options.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatAdaptReport(result)}\n`);
    }
    process.exitCode = result.exitCode;
  })().catch((err) => {
    process.stderr.write(`${err?.message || String(err)}\n`);
    process.exitCode = 1;
  });
}
