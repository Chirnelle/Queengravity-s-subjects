#!/usr/bin/env node
/** Compatibility entrypoint: canonical Hub daemon lives in the bundled plugin. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDaemonCli } from '../plugin/antigravity-subagent-hub/scripts/hub-daemon.mjs';

export * from '../plugin/antigravity-subagent-hub/scripts/hub-daemon.mjs';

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
  runDaemonCli().catch((err) => {
    process.stderr.write(`${err?.message || String(err)}\n`);
    process.exitCode = 1;
  });
}
