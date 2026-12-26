import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  composePreloadWithMods,
  EMPTY_REGISTRY_DIGEST,
  MAX_FRAGMENT_BYTES,
  modsDirectory,
  readModRegistry,
  stripModSpans,
  writeOwnerFile,
} from '../../scripts/mod-registry.mjs';

const START = '/* AG-ADVISOR-OVERLAY-START v1 */';
const END = '/* AG-ADVISOR-OVERLAY-END v1 */';
const dirs: string[] = [];

function registry() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-mods-test-'));
  dirs.push(dir);
  return dir;
}

function register(
  mods: string,
  id: string,
  body: string,
  options: { start?: string; end?: string; manifest?: Record<string, unknown>; fragment?: string } = {},
) {
  const start = options.start ?? START;
  const end = options.end ?? END;
  const fragment = options.fragment ?? `${start}\n${body}\n${end}`;
  const dir = path.join(mods, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'preload.js'), fragment);
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      schema: 1,
      id,
      name: `${id} test`,
      preload: {
        file: 'preload.js',
        sha256: createHash('sha256').update(fragment).digest('hex'),
        startMarker: start,
        endMarker: end,
      },
      ...options.manifest,
    }),
  );
  return fragment;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('shared mod registry', () => {
  it('uses ANTIGRAVITY_MODS_DIR, else ~/.antigravity-mods', () => {
    expect(modsDirectory({ ANTIGRAVITY_MODS_DIR: '/x/mods' })).toBe(path.resolve('/x/mods'));
    // A partial env keeps the process setting instead of falling back to the home directory.
    vi.stubEnv('ANTIGRAVITY_MODS_DIR', '/y/mods');
    expect(modsDirectory({ LOCALAPPDATA: '/z' })).toBe(path.resolve('/y/mods'));
    vi.stubEnv('ANTIGRAVITY_MODS_DIR', '');
    expect(modsDirectory({})).toBe(path.join(os.homedir(), '.antigravity-mods'));
  });

  it('reads valid fragments in id order with a stable digest', () => {
    const mods = registry();
    expect(readModRegistry({ directory: mods }).digest).toBe(EMPTY_REGISTRY_DIGEST);
    expect(readModRegistry({ directory: path.join(mods, 'absent') }).mods).toEqual([]);
    register(mods, 'zeta', 'window.__z = 1;', { start: '/* Z-START */', end: '/* Z-END */' });
    register(mods, 'ask-neon', 'window.__a = 1;');
    fs.writeFileSync(path.join(mods, 'owner.json'), '{}');
    fs.mkdirSync(path.join(mods, '.hidden'));
    const first = readModRegistry({ directory: mods });
    expect(first.mods.map((mod) => mod.id)).toEqual(['ask-neon', 'zeta']);
    expect(first.skipped).toEqual([]);
    expect(first.digest).not.toBe(EMPTY_REGISTRY_DIGEST);
    expect(readModRegistry({ directory: mods }).digest).toBe(first.digest);
    register(mods, 'ask-neon', 'window.__a = 2;');
    expect(readModRegistry({ directory: mods }).digest).not.toBe(first.digest);
  });

  it('skips registrations that are torn, unsafe or malformed, and keeps the rest', () => {
    const mods = registry();
    register(mods, 'good', 'window.__good = true;');
    register(mods, 'needs-node', "const fs = require('fs');");
    register(mods, 'dyn-import', "import('fs');", { start: '/* D-START */', end: '/* D-END */' });
    register(mods, 'bridge', "electron.contextBridge.exposeInMainWorld('x', {});", {
      start: '/* B-START */',
      end: '/* B-END */',
    });
    register(mods, 'broken', 'function ( {', { start: '/* X-START */', end: '/* X-END */' });
    register(mods, 'no-markers', 'window.__n = 1;', { fragment: 'window.__n = 1;' });
    register(mods, 'torn', 'window.__t = 1;', { start: '/* T-START */', end: '/* T-END */' });
    fs.appendFileSync(path.join(mods, 'torn', 'preload.js'), '\n// half-written');
    register(mods, 'wrong-id', 'window.__w = 1;', { manifest: { id: 'other' } });
    register(mods, 'escape', 'window.__e = 1;', {
      manifest: { preload: { file: '../x.js', sha256: '0'.repeat(64), startMarker: START, endMarker: END } },
    });
    fs.mkdirSync(path.join(mods, 'Bad_Id'));
    register(mods, 'huge', `/*${'x'.repeat(MAX_FRAGMENT_BYTES)}*/`, { start: '/* H-START */', end: '/* H-END */' });

    const result = readModRegistry({ directory: mods });
    expect(result.mods.map((mod) => mod.id)).toEqual(['good']);
    const reasons = Object.fromEntries(result.skipped.map(({ id, reason }) => [id, reason]));
    expect(Object.keys(reasons).sort()).toEqual(
      [
        'Bad_Id',
        'bridge',
        'broken',
        'dyn-import',
        'escape',
        'huge',
        'needs-node',
        'no-markers',
        'torn',
        'wrong-id',
      ].sort(),
    );
    expect(reasons['needs-node']).toMatch(/require/);
    expect(reasons['dyn-import']).toMatch(/import/);
    expect(reasons.bridge).toMatch(/expose/);
    expect(reasons.torn).toMatch(/sha256/);
  });

  it('skips a registration whose markers another one already uses', () => {
    const mods = registry();
    register(mods, 'alpha', 'window.__a = 1;');
    register(mods, 'beta', 'window.__b = 1;');
    const result = readModRegistry({ directory: mods });
    expect(result.mods.map((mod) => mod.id)).toEqual(['alpha']);
    expect(result.skipped).toEqual([{ id: 'beta', reason: 'markers already used by alpha' }]);
  });

  it('refuses a symlinked fragment', () => {
    const mods = registry();
    register(mods, 'linked', 'window.__l = 1;');
    const target = path.join(mods, 'outside.js');
    fs.writeFileSync(target, fs.readFileSync(path.join(mods, 'linked', 'preload.js')));
    fs.rmSync(path.join(mods, 'linked', 'preload.js'));
    try {
      fs.symlinkSync(target, path.join(mods, 'linked', 'preload.js'));
    } catch {
      return; // symlinks need privileges on some Windows setups
    }
    expect(readModRegistry({ directory: mods }).skipped.map(({ id }) => id)).toEqual(['linked']);
  });

  it('strips complete spans with their trailing newline and composes each fragment in its own try/catch', () => {
    const base = Buffer.from(`vendor();\n${START}\nold();\n${END}\ntail();\n`);
    expect(stripModSpans(base, [{ start: START, end: END }]).toString()).toBe('vendor();\ntail();\n');
    const unterminated = Buffer.from(`vendor();\n${START}\nnever closed`);
    expect(stripModSpans(unterminated, [{ start: START, end: END }]).equals(unterminated)).toBe(true);

    const mods = registry();
    register(mods, 'ask-neon', 'throw new Error("boom");');
    const { mods: fragments } = readModRegistry({ directory: mods });
    const composed = composePreloadWithMods(Buffer.from('vendor();\n'), fragments).toString();
    expect(composed.startsWith('vendor();\n')).toBe(true);
    expect(composed.split(START).length - 1).toBe(1);
    expect(composed).toContain("console.warn('[antigravity-mods] ask-neon failed'");
    // A throwing fragment does not stop the rest of the preload.
    const log: string[] = [];
    const run = new Function('console', 'log', `${composed.replace('vendor();\n', '')}\nlog.push('after');`);
    run({ warn: () => log.push('warned') }, log);
    expect(log).toEqual(['warned', 'after']);
    // Re-composing a stripped composition yields the same bytes.
    const again = composePreloadWithMods(
      stripModSpans(Buffer.from('vendor();\n'), [{ start: START, end: END }]),
      fragments,
    );
    expect(again.toString()).toBe(composed);
  });

  it('writes an owner declaration atomically', () => {
    const mods = registry();
    const file = writeOwnerFile('/* marker */', { directory: mods });
    const owner = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(owner).toMatchObject({
      schema: 1,
      owner: 'queengravity',
      registrySchema: 1,
      archiveMarker: '/* marker */',
      markerEntry: 'dist/preload.js',
    });
    expect(fs.readdirSync(mods)).toEqual(['owner.json']);
  });
});
