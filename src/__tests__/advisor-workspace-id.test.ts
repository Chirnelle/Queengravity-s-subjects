import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AdvisorManagerQueue } from '../hub/bridges/advisorManager';
import { canonicalWorkspacePath, computeLegacyWorkspaceId, computeWorkspaceId } from '../hub/bridges/advisorSnapshot';

/*
 * Workspace-id parity with Ask-Neon `compute_hub_workspace_id` (daemon/config.py):
 * "ws_" + sha256(realpath(abspath(expanduser(path.strip()))))[:12]. Gemini-lead
 * scope, BossFacts and the manager queue are keyed by this id on both sides.
 * The fixed vectors were produced by Ask-Neon's Python; Ask-Neon
 * tests/test_hub_workspace_id.py asserts the same values. Change both together.
 */
const POSIX_VECTOR_PATH = '/agy-hub-ws-vector/does-not-exist/ws';
const POSIX_VECTOR_ID = 'ws_1f6070f196e0';
const WIN_VECTOR_PATH = 'C:\\agy-hub-ws-vector\\does-not-exist\\ws';
const WIN_VECTOR_ID = 'ws_62f2b0e75492';

const isWin = process.platform === 'win32';
const tmpDirs: string[] = [];

function makeTmp(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wsid-')));
  tmpDirs.push(dir);
  return dir;
}

/** Directory link: a junction on Windows (no admin rights needed), a symlink elsewhere. */
function linkDir(target: string, link: string): void {
  fs.symlinkSync(target, link, isWin ? 'junction' : 'dir');
}

function idOf(canonical: string): string {
  return `ws_${createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 12)}`;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('computeWorkspaceId (Ask-Neon compute_hub_workspace_id parity)', () => {
  it.runIf(!isWin)('matches the Ask-Neon vector for a POSIX path', () => {
    expect(computeWorkspaceId(POSIX_VECTOR_PATH)).toBe(POSIX_VECTOR_ID);
  });

  it.runIf(isWin)('matches the Ask-Neon vector for a Windows path, whatever the drive-letter case', () => {
    expect(computeWorkspaceId(WIN_VECTOR_PATH)).toBe(WIN_VECTOR_ID);
    expect(computeWorkspaceId(`c${WIN_VECTOR_PATH.slice(1)}`)).toBe(WIN_VECTOR_ID);
  });

  it('hashes the canonical path, ignoring trailing separators, dot segments and surrounding whitespace', () => {
    const proj = path.join(makeTmp(), 'proj');
    fs.mkdirSync(proj);
    const expected = idOf(proj);
    expect(computeWorkspaceId(proj)).toBe(expected);
    expect(computeWorkspaceId(proj + path.sep)).toBe(expected);
    expect(computeWorkspaceId(`${proj}${path.sep}..${path.sep}proj`)).toBe(expected);
    expect(computeWorkspaceId(`  ${proj}  `)).toBe(expected);
  });

  it('resolves a directory link to its target, also for a path that does not exist yet', () => {
    const base = makeTmp();
    const real = path.join(base, 'real', 'proj');
    fs.mkdirSync(real, { recursive: true });
    linkDir(path.join(base, 'real'), path.join(base, 'link'));
    const viaLink = path.join(base, 'link', 'proj');

    expect(computeWorkspaceId(viaLink)).toBe(computeWorkspaceId(real));
    expect(computeWorkspaceId(path.join(viaLink, 'not-yet'))).toBe(idOf(path.join(real, 'not-yet')));
    // The pre-canonicalization id did not follow the link; that was the mismatch.
    expect(computeLegacyWorkspaceId(viaLink)).not.toBe(computeWorkspaceId(viaLink));
  });

  it.runIf(!isWin)('follows a dangling symlink like Python non-strict realpath', () => {
    const base = makeTmp();
    fs.symlinkSync('nope', path.join(base, 'dangling'));
    expect(canonicalWorkspacePath(path.join(base, 'dangling', 'x'))).toBe(path.join(base, 'nope', 'x'));
  });

  it('expands a leading ~ to the home directory', () => {
    expect(computeWorkspaceId('~')).toBe(computeWorkspaceId(os.homedir()));
    expect(computeWorkspaceId('~/agy-wsid-probe')).toBe(computeWorkspaceId(path.join(os.homedir(), 'agy-wsid-probe')));
  });

  it.runIf(isWin)('resolves letter-case variants of an existing path to its on-disk spelling', () => {
    const proj = path.join(makeTmp(), 'MixedCase');
    fs.mkdirSync(proj);
    expect(computeWorkspaceId(proj.toLowerCase())).toBe(idOf(proj));
    expect(computeWorkspaceId(proj.toUpperCase())).toBe(idOf(proj));
  });
});

describe('AdvisorManagerQueue store written before canonical ids', () => {
  function writeStore(storeFilePath: string, workspaceId: string): void {
    const now = new Date().toISOString();
    fs.writeFileSync(
      storeFilePath,
      JSON.stringify({
        workspaceId,
        items: [
          {
            directiveId: 'dir-legacy-1',
            chainId: 'chain-legacy-1',
            objective: 'Carry over',
            status: 'pending',
            createdAt: now,
            updatedAt: now,
          },
        ],
      }),
    );
  }

  function aliasWorkspace(): { workspacePath: string; storeFilePath: string } {
    const base = makeTmp();
    fs.mkdirSync(path.join(base, 'real', 'proj'), { recursive: true });
    linkDir(path.join(base, 'real'), path.join(base, 'link'));
    return { workspacePath: path.join(base, 'link', 'proj'), storeFilePath: path.join(base, 'queue.json') };
  }

  it('loads a store keyed by the legacy id and re-stamps items with the canonical id', () => {
    const { workspacePath, storeFilePath } = aliasWorkspace();
    expect(computeLegacyWorkspaceId(workspacePath)).not.toBe(computeWorkspaceId(workspacePath));
    writeStore(storeFilePath, computeLegacyWorkspaceId(workspacePath));

    const queue = new AdvisorManagerQueue({ workspacePath, storeFilePath });
    expect(queue.has('dir-legacy-1')).toBe(true);
    expect(queue.get('dir-legacy-1')?.workspaceId).toBe(computeWorkspaceId(workspacePath));
  });

  it('still ignores a store that belongs to another workspace', () => {
    const { workspacePath, storeFilePath } = aliasWorkspace();
    writeStore(storeFilePath, 'ws_000000000000');
    const queue = new AdvisorManagerQueue({ workspacePath, storeFilePath });
    expect(queue.has('dir-legacy-1')).toBe(false);
  });
});
