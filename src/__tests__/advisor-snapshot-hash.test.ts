import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeWorkspaceSnapshotHash } from '../hub/bridges/advisorSnapshot';

/*
 * Cross-language parity with Ask-Neon `daemon/snapshot_manager.py`
 * (SnapshotManager.capture_snapshot). The expected values were produced by
 * running that Python code on the same fixtures built below. If either side
 * changes its algorithm, these values must be regenerated on both sides.
 */
const EXPECTED_MAIN = 'f67aa8ba5df6790ced35880cb54403ec0da740155dbedf2840d0eddcb77e12e1';
const EXPECTED_SYMLINK = '455b81bedad77b5efb63e638faccb3643257b193aec5f8d08979bfa927cdd04d';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-snap-hash-'));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

function write(root: string, rel: string, data: string | Buffer): void {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, data);
}

/** Same operations, same order, as the Python fixture builder used for the vectors. */
function buildMainFixture(root: string): void {
  git(root, 'init', '-q');
  write(root, 'README.md', 'hello\n');
  write(root, 'src/a.txt', 'alpha\n');
  write(root, 'src/b.txt', 'beta\n');
  write(root, 'del.txt', 'gone\n');
  write(root, 'bin.dat', Buffer.from('\x00\x01\x02binary', 'latin1'));
  write(root, 'docs/planning/00_PROJECT_BRIEF.md', 'brief\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
  write(root, 'src/a.txt', 'alpha changed\n');
  write(root, 'src/b.txt', 'beta staged\n');
  git(root, 'add', 'src/b.txt');
  write(root, 'src/c.txt', 'gamma\n');
  git(root, 'add', 'src/c.txt');
  fs.rmSync(path.join(root, 'del.txt'));
  git(root, 'mv', 'docs/planning/00_PROJECT_BRIEF.md', 'docs/brief-moved.md');
  write(root, 'notes/new.txt', 'untracked\n');
  write(root, 'notes/deeper/x.md', 'x\n');
  write(root, 'scratch.log', 'log\n');
}

function buildSymlinkFixture(root: string): void {
  git(root, 'init', '-q');
  write(root, 'README.md', 'hello\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
  fs.symlinkSync('README.md', path.join(root, 'link.md'));
}

function canCreateSymlinks(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-snap-probe-'));
  try {
    fs.symlinkSync('target', path.join(dir, 'link'));
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('computeWorkspaceSnapshotHash (Ask-Neon parity)', () => {
  it('matches the Ask-Neon snapshot hash for a repo with staged, unstaged, renamed, deleted and untracked entries', () => {
    const root = makeTmp();
    buildMainFixture(root);
    expect(computeWorkspaceSnapshotHash(root)).toBe(EXPECTED_MAIN);
  });

  it.skipIf(!canCreateSymlinks())('matches the Ask-Neon snapshot hash for an untracked symlink', () => {
    const root = makeTmp();
    buildSymlinkFixture(root);
    expect(computeWorkspaceSnapshotHash(root)).toBe(EXPECTED_SYMLINK);
  });

  it('hashes a clean repository as sha256 of empty input, like Ask-Neon', () => {
    const root = makeTmp();
    git(root, 'init', '-q');
    write(root, 'a.txt', 'a\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'init');
    expect(computeWorkspaceSnapshotHash(root)).toBe(EMPTY_SHA256);
  });
});

describe('computeWorkspaceSnapshotHash (drift semantics)', () => {
  it('ignores mtime when content is unchanged', () => {
    const root = makeTmp();
    buildMainFixture(root);
    const before = computeWorkspaceSnapshotHash(root);
    const future = new Date(Date.now() + 3_600_000);
    fs.utimesSync(path.join(root, 'src', 'a.txt'), future, future);
    expect(computeWorkspaceSnapshotHash(root)).toBe(before);
  });

  it('changes when the content of a modified file changes', () => {
    const root = makeTmp();
    buildMainFixture(root);
    const before = computeWorkspaceSnapshotHash(root);
    write(root, 'src/a.txt', 'alpha changed again\n');
    expect(computeWorkspaceSnapshotHash(root)).not.toBe(before);
  });

  it('returns null for a directory that is not a git repository', () => {
    const root = makeTmp();
    write(root, 'a.txt', 'a\n');
    expect(computeWorkspaceSnapshotHash(root)).toBeNull();
  });

  it('returns null for a subdirectory of a repository (Ask-Neon requires the repo root)', () => {
    const root = makeTmp();
    git(root, 'init', '-q');
    write(root, 'sub/a.txt', 'a\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'init');
    write(root, 'sub/a.txt', 'changed\n');
    expect(computeWorkspaceSnapshotHash(path.join(root, 'sub'))).toBeNull();
  });

  it('returns null for a missing path', () => {
    expect(computeWorkspaceSnapshotHash(path.join(makeTmp(), 'does-not-exist'))).toBeNull();
  });
});
