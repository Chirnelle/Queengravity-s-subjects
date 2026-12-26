#!/usr/bin/env node
/**
 * Choose the command the Hub runs to verify finished work in a project.
 *
 *   node scripts/hub-verify.mjs set <project> "<command>" [--timeout <seconds>]
 *   node scripts/hub-verify.mjs list
 *   node scripts/hub-verify.mjs run <project>
 *   node scripts/hub-verify.mjs remove <project>
 *
 * Settings are kept in <dataDir>/hub/verify.json and apply without a restart.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const USAGE = `Usage:
  hub-verify set <project> "<command>" [--timeout <seconds>]
  hub-verify list
  hub-verify run <project>
  hub-verify remove <project>
Options:
  --data-dir <dir>   Antigravity data directory (default: ~/.gemini/antigravity)`;

function parseArgs(argv) {
  const options = { positional: [], timeoutSec: undefined, dataDir: path.join(os.homedir(), '.gemini', 'antigravity') };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--timeout' || arg === '--data-dir') {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      if (arg === '--timeout') options.timeoutSec = Number(value);
      else options.dataDir = path.resolve(value);
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      options.positional.push(arg);
    }
  }
  return options;
}

function canonicalPath(target) {
  const absolute = path.resolve(target);
  try {
    return fs.realpathSync.native(absolute);
  } catch {
    const parent = path.dirname(absolute);
    return parent === absolute ? absolute : path.join(canonicalPath(parent), path.basename(absolute));
  }
}

function comparablePath(target) {
  const resolved = canonicalPath(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const self = comparablePath(fileURLToPath(import.meta.url));
  const entry = comparablePath(process.argv[1]);
  return self === entry;
}

export async function runVerifyCli(argv, print = (line) => process.stdout.write(`${line}\n`)) {
  const require = createRequire(import.meta.url);
  const library = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'hub', 'verify.js');
  const { ProjectVerifier, loadVerifyProjects, saveVerifyProject } = require(library);
  const { positional, timeoutSec, dataDir } = parseArgs(argv);
  const [action, project, command, ...extra] = positional;
  const hubDir = path.join(dataDir, 'hub');
  const wanted = { set: 3, list: 1, run: 2, remove: 2 }[action];
  if (!wanted || positional.length !== wanted) {
    if (extra.length > 0 && action === 'set') print('Put the whole command in quotes.');
    print(USAGE);
    return 2;
  }
  if (action === 'list') {
    const projects = loadVerifyProjects(hubDir);
    if (projects.length === 0) print('No project has a verification command.');
    for (const item of projects) print(`${item.root}\n  ${item.command}  (stops after ${item.timeoutSec} s)`);
    return 0;
  }
  const root = path.resolve(project);
  if (action === 'remove') {
    const key = comparablePath(root);
    if (!loadVerifyProjects(hubDir).some((item) => comparablePath(item.root) === key)) {
      print(`No command was set for ${root}`);
      return 1;
    }
    saveVerifyProject(hubDir, root, null);
    print(`Removed: ${root}`);
    return 0;
  }
  if (action === 'set') {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`Not a folder: ${root}`);
    const saved = saveVerifyProject(hubDir, root, { command, ...(timeoutSec === undefined ? {} : { timeoutSec }) });
    print(`${saved.root}\n  ${saved.command}  (stops after ${saved.timeoutSec} s)`);
    print('Check that it passes now with: hub-verify run <project>');
    return 0;
  }
  const run = await new ProjectVerifier(hubDir).verify([root]);
  if (!run) {
    print(`No command is set for ${root}`);
    return 1;
  }
  const { result } = run;
  if (result.output) print(result.output);
  print(`${result.status.toUpperCase()} in ${(result.durationMs / 1000).toFixed(1)} s: ${result.command}\n${result.message}`);
  return result.status === 'passed' ? 0 : 1;
}

if (isMainModule()) {
  runVerifyCli(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`${error?.message || String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
