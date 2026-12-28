// Detect a running Antigravity (or its language server) without loading vendor code.
// Shared by auto-adapt.mjs and the deploy.mjs CLI, which must not replace app.asar
// or the language server binary under a running app.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function resolveLanguageServerBinary(resourcesDir, platform = process.platform) {
  const candidates =
    platform === 'win32'
      ? ['language_server.exe', 'language_server']
      : ['language_server', 'language_server.exe'];
  for (const name of candidates) {
    const candidate = path.join(resourcesDir, 'bin', name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.join(resourcesDir, 'bin', candidates[0]);
}

function errorMessage(error) {
  return error && error.message ? String(error.message) : String(error);
}

function envOf(options = {}) {
  return options.env || process.env;
}

function platformOf(options = {}) {
  return options.platform || process.platform;
}

function callRunner(runner, command, args, options) {
  if (!runner) return spawnSync(command, args, options);
  if (typeof runner === 'function') return runner(command, args, options);
  if (typeof runner === 'object' && typeof runner.spawnSync === 'function') {
    return runner.spawnSync(command, args, options);
  }
  throw new Error('Invalid runner: expected a function or an object with spawnSync()');
}

function normalizeResult(result) {
  if (!result || typeof result !== 'object') {
    return {
      status: 1,
      stdout: '',
      stderr: 'runner returned no result',
      error: new Error('runner returned no result'),
    };
  }
  const status =
    typeof result.status === 'number' ? result.status : result.error ? 1 : result.status === null ? null : 0;
  return {
    status,
    stdout: result.stdout == null ? '' : String(result.stdout),
    stderr: result.stderr == null ? '' : String(result.stderr),
    error: result.error || null,
  };
}

function callRunnerSafe(runner, command, args, options) {
  try {
    return normalizeResult(callRunner(runner, command, args, options));
  } catch (error) {
    return { status: 1, stdout: '', stderr: errorMessage(error), error };
  }
}

function tasklistHasImage(image, options = {}) {
  const result = callRunnerSafe(options.runner, 'tasklist', ['/FI', `IMAGENAME eq ${image}`, '/NH'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
    env: envOf(options),
  });
  const text = `${result.stdout}\n${result.stderr}`;
  if (!text.trim()) return false;
  const escaped = image.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matcher = new RegExp(`^${escaped}(?:\\s|$)`, 'i');
  return text.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    if (!trimmed || /^INFO:/i.test(trimmed)) return false;
    return matcher.test(trimmed);
  });
}

export function detectRunningProcesses(options = {}) {
  const platform = platformOf(options);
  const result = { antigravity: false, languageServer: false, checked: false, method: 'none' };
  try {
    if (platform === 'win32') {
      result.antigravity = tasklistHasImage('Antigravity.exe', options);
      result.languageServer = tasklistHasImage('language_server.exe', options);
      result.checked = true;
      result.method = 'tasklist';
    } else {
      const psResult = callRunnerSafe(options.runner, 'ps', ['-A', '-o', 'comm='], {
        encoding: 'utf8',
        timeout: 10000,
        env: envOf(options),
      });
      if (psResult.status === 0 && !psResult.error) {
        const names = psResult.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        result.antigravity = names.some(
          (name) =>
            /(?:^|[\\/])antigravity(?:-app|\.app)?$/i.test(name) ||
            /(?:^|[\\/])antigravity(?:\s|$)/i.test(name),
        );
        result.languageServer = names.some((name) => /(?:^|[\\/])language_server(?:\.exe)?$/i.test(name));
        result.checked = true;
        result.method = 'ps';
      }
    }
  } catch {
    // Assume nothing is running if process inspection is unavailable.
  }
  return result;
}
