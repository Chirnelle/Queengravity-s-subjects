// Shared Antigravity mod registry.
//
// Exactly one tool writes app.asar: this installer. Other tools that need code
// in the renderer (for example Gemini-Advisor / Ask-Neon) do not patch the
// archive themselves; they register a preload fragment here and this installer
// composes every valid fragment into dist/preload.js when it deploys.
//
// Layout (schema 1), shared with Ask-Neon's scripts/patch_ag_workbench.py:
//   <mods>/<id>/manifest.json   {"schema": 1, "id", "name", "preload": {"file",
//                                "sha256", "startMarker", "endMarker"}}
//   <mods>/<id>/<preload.file>  fragment; starts with startMarker, ends with endMarker
//   <mods>/owner.json           written by the owner after each deployment:
//                               {"schema": 1, "owner", "registrySchema": 1,
//                                "archiveMarker", "markerEntry"}
// <mods> is $ANTIGRAVITY_MODS_DIR or ~/.antigravity-mods.
//
// A registered tool never writes an archive whose markerEntry contains the
// owner's archiveMarker. Fragments run in the sandboxed preload, so they may not
// require or import modules or expose bridges; each runs inside its own
// try/catch so one failing fragment cannot stop the others or the vendor preload.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Script } from 'node:vm';
import ts from 'typescript';

export const MODS_DIR_ENV = 'ANTIGRAVITY_MODS_DIR';
export const REGISTRY_SCHEMA = 1;
export const OWNER_NAME = 'queengravity';
export const OWNER_FILE = 'owner.json';
export const MAX_FRAGMENT_BYTES = 64 * 1024;
const MANIFEST_FILE = 'manifest.json';
const MAX_MANIFEST_BYTES = 16 * 1024;
const MAX_MARKER_LENGTH = 200;
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FRAGMENT_FILE = /^[A-Za-z0-9._-]{1,64}\.js$/;
const HASH = /^[a-f0-9]{64}$/;

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Digest of a registry with no valid fragments (and of deployments made before the registry). */
export const EMPTY_REGISTRY_DIGEST = sha256('[]');

export function modsDirectory(env = process.env) {
  // Callers often pass a partial env (only LOCALAPPDATA, say). Such an env must not
  // silently switch from the configured registry to the one in the home directory.
  const override = String(env?.[MODS_DIR_ENV] || process.env[MODS_DIR_ENV] || '').trim();
  if (override) return path.resolve(override.replace(/^~(?=$|[\\/])/, os.homedir()));
  return path.join(os.homedir(), '.antigravity-mods');
}

function readRegularFile(filename, limit) {
  let stat;
  try {
    stat = fs.lstatSync(filename);
  } catch {
    return { missing: true };
  }
  if (!stat.isFile()) return { error: 'not a regular file' };
  if (stat.size > limit) return { error: `larger than ${limit} bytes` };
  try {
    return { bytes: fs.readFileSync(filename) };
  } catch (error) {
    return { error: error?.message || String(error) };
  }
}

function countOf(text, needle) {
  let count = 0;
  for (let index = text.indexOf(needle); index >= 0; index = text.indexOf(needle, index + needle.length)) count++;
  return count;
}

function validMarker(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_MARKER_LENGTH && !/[\r\n]/.test(value);
}

/** Throws when a fragment could escape the sandboxed preload contract. */
export function validateFragment(name, text) {
  try {
    new Script(text, { filename: name });
  } catch (error) {
    throw new Error(`invalid JavaScript (${error.message})`);
  }
  const tree = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isExportAssignment(node))
      throw new Error('fragments must not import or export modules');
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) throw new Error('fragments must not import modules');
      if (ts.isIdentifier(callee) && callee.text === 'require') throw new Error('fragments must not require modules');
      const method = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isElementAccessExpression(callee) && ts.isStringLiteral(callee.argumentExpression)
          ? callee.argumentExpression.text
          : '';
      if (method === 'exposeInMainWorld' || method === 'exposeInIsolatedWorld')
        throw new Error('fragments must not expose bridges');
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
}

function readMod(directory, id) {
  const manifestFile = readRegularFile(path.join(directory, MANIFEST_FILE), MAX_MANIFEST_BYTES);
  if (manifestFile.missing) return { skip: 'manifest.json missing' };
  if (manifestFile.error) return { skip: `manifest.json ${manifestFile.error}` };
  let manifest;
  try {
    manifest = JSON.parse(manifestFile.bytes.toString('utf8'));
  } catch {
    return { skip: 'manifest.json is not valid JSON' };
  }
  if (!manifest || typeof manifest !== 'object' || manifest.schema !== REGISTRY_SCHEMA)
    return { skip: `unsupported manifest schema ${manifest?.schema}` };
  if (manifest.id !== id) return { skip: 'manifest id does not match its directory' };
  const preload = manifest.preload;
  if (!preload || typeof preload !== 'object') return { skip: 'manifest has no preload fragment' };
  if (typeof preload.file !== 'string' || !FRAGMENT_FILE.test(preload.file))
    return { skip: 'preload.file must be a plain .js file name' };
  if (typeof preload.sha256 !== 'string' || !HASH.test(preload.sha256))
    return { skip: 'preload.sha256 must be a lowercase SHA-256' };
  if (!validMarker(preload.startMarker) || !validMarker(preload.endMarker) || preload.startMarker === preload.endMarker)
    return { skip: 'preload markers must be distinct single-line strings' };
  const fragmentFile = readRegularFile(path.join(directory, preload.file), MAX_FRAGMENT_BYTES);
  if (fragmentFile.missing) return { skip: `${preload.file} missing` };
  if (fragmentFile.error) return { skip: `${preload.file} ${fragmentFile.error}` };
  // A mismatch is normally a registration being rewritten right now; the next run picks it up.
  if (sha256(fragmentFile.bytes) !== preload.sha256) return { skip: `${preload.file} does not match preload.sha256` };
  const text = fragmentFile.bytes.toString('utf8');
  if (!text.startsWith(preload.startMarker) || !text.endsWith(preload.endMarker))
    return { skip: 'fragment must start with startMarker and end with endMarker' };
  if (countOf(text, preload.startMarker) !== 1 || countOf(text, preload.endMarker) !== 1)
    return { skip: 'each marker must occur exactly once in the fragment' };
  try {
    validateFragment(`${id}/${preload.file}`, text);
  } catch (error) {
    return { skip: error.message };
  }
  return {
    mod: {
      id,
      name: typeof manifest.name === 'string' ? manifest.name.slice(0, 100) : id,
      sha256: preload.sha256,
      startMarker: preload.startMarker,
      endMarker: preload.endMarker,
      text,
    },
  };
}

/**
 * Valid registered fragments, sorted by id, plus the ones skipped and why.
 * Never throws for registry content; an unreadable registry directory is reported as skipped.
 */
export function readModRegistry(options = {}) {
  const directory = options.directory || modsDirectory(options.env || process.env);
  const result = { directory, mods: [], skipped: [], digest: EMPTY_REGISTRY_DIGEST };
  let stat;
  try {
    stat = fs.lstatSync(directory);
  } catch {
    return result;
  }
  if (!stat.isDirectory()) {
    result.skipped.push({ id: '*', reason: `${directory} is not a directory` });
    return result;
  }
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    result.skipped.push({ id: '*', reason: error?.message || String(error) });
    return result;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (entry.name.startsWith('.') || entry.name === OWNER_FILE) continue;
    if (!entry.isDirectory()) continue;
    if (!ID.test(entry.name)) {
      result.skipped.push({ id: entry.name, reason: 'invalid id' });
      continue;
    }
    const { mod, skip } = readMod(path.join(directory, entry.name), entry.name);
    if (!mod) {
      result.skipped.push({ id: entry.name, reason: skip });
      continue;
    }
    // Spans are stripped by marker, so two registrations may never share one.
    const clash = result.mods.find((other) =>
      [other.startMarker, other.endMarker].some((marker) => marker === mod.startMarker || marker === mod.endMarker),
    );
    if (clash) {
      result.skipped.push({ id: entry.name, reason: `markers already used by ${clash.id}` });
      continue;
    }
    result.mods.push(mod);
  }
  result.digest = sha256(
    JSON.stringify(
      result.mods.map(({ id, sha256: hash, startMarker, endMarker }) => [id, hash, startMarker, endMarker]),
    ),
  );
  return result;
}

export function registrySummary(registry) {
  return { digest: registry.digest, ids: registry.mods.map(({ id }) => id) };
}

/** Marker spans of the registered fragments. */
export function modSpans(registry) {
  return registry.mods.map(({ startMarker, endMarker }) => ({ start: startMarker, end: endMarker }));
}

/**
 * Remove every complete [start, end] span (plus the newline written after it) from bytes.
 * Used to drop a registered tool's own earlier patch from a baseline before its
 * fragment is composed again, so nothing is ever included twice.
 */
export function stripModSpans(bytes, spans) {
  let buffer = Buffer.from(bytes);
  for (const { start, end } of spans) {
    const startBytes = Buffer.from(start, 'utf8');
    const endBytes = Buffer.from(end, 'utf8');
    for (;;) {
      const from = buffer.indexOf(startBytes);
      if (from < 0) break;
      const endAt = buffer.indexOf(endBytes, from + startBytes.length);
      if (endAt < 0) break;
      let to = endAt + endBytes.length;
      if (buffer[to] === 0x0a) to++;
      buffer = Buffer.concat([buffer.subarray(0, from), buffer.subarray(to)]);
    }
  }
  return buffer;
}

/** Append each fragment in its own try/catch, in registry (id) order. */
export function composePreloadWithMods(base, mods) {
  if (!mods.length) return Buffer.from(base);
  const parts = [Buffer.from(base)];
  for (const { id, text } of mods) {
    parts.push(
      Buffer.from(
        `\n;try {\n${text}\n} catch (error) {\n  try { console.warn('[antigravity-mods] ${id} failed', error); } catch (_) {}\n}\n`,
        'utf8',
      ),
    );
  }
  const composed = Buffer.concat(parts);
  try {
    new Script(composed.toString('utf8'), { filename: 'dist/preload.js' });
  } catch (error) {
    const failure = new Error(`MODS_INVALID: composed dist/preload.js is not valid JavaScript (${error.message})`);
    failure.code = 'MODS_INVALID';
    throw failure;
  }
  return composed;
}

/** Declare this installer as the single app.asar writer. Atomic; returns the file written. */
export function writeOwnerFile(archiveMarker, options = {}) {
  const directory = options.directory || modsDirectory(options.env || process.env);
  fs.mkdirSync(directory, { recursive: true });
  const target = path.join(directory, OWNER_FILE);
  try {
    if (fs.lstatSync(target).isSymbolicLink()) throw new Error(`refusing to write through a symlink: ${target}`);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const payload = {
    schema: 1,
    owner: OWNER_NAME,
    registrySchema: REGISTRY_SCHEMA,
    archiveMarker,
    markerEntry: 'dist/preload.js',
    updatedAt: new Date().toISOString(),
  };
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(payload, null, 2) + '\n');
  fs.renameSync(temp, target);
  return target;
}
