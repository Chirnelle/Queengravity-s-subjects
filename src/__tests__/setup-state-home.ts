import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

// The installer keeps restore data in a per-user directory. Tests must never write there:
// every test file gets its own temporary directory instead.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'queengravity-state-'));
process.env.QUEENGRAVITY_STATE_DIR = home;
// The shared Antigravity mod registry (scripts/mod-registry.mjs) lives in the home directory too.
process.env.ANTIGRAVITY_MODS_DIR = path.join(home, 'antigravity-mods');

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});
