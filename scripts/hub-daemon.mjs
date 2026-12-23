#!/usr/bin/env node
/** Compatibility entrypoint: canonical Hub daemon lives in the bundled plugin. */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runDaemonCli } from '../plugin/antigravity-subagent-hub/scripts/hub-daemon.mjs';

export * from '../plugin/antigravity-subagent-hub/scripts/hub-daemon.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runDaemonCli().catch((err) => {
    process.stderr.write(`${err?.message || String(err)}\n`);
    process.exitCode = 1;
  });
}
