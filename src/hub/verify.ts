/**
 * Project verification: the Hub itself runs the command the user registered for a
 * project (tests, build, type check) before work is reported as done.
 *
 * The command lives in `<hubDir>/verify.json`, never in the project: a cloned
 * repository or a worker editing files must not be able to choose what the Hub
 * executes. A `verify` text supplied by a model is guidance for the worker only.
 *
 * Unreadable configuration counts as "not verified", not as "nothing to verify".
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { redactContractSecrets } from './contractV1';
import { captureWorkspaceBaseline, diffWorkspaceBaseline } from './orchestrator/evidence';

export const VERIFY_CONFIG_FILE = 'verify.json';
export const DEFAULT_VERIFY_TIMEOUT_SEC = 300;
export const MAX_VERIFY_TIMEOUT_SEC = 3600;

const MAX_LOG_CHARS = 1_000_000;
const LOG_HEAD_CHARS = 250_000;
const LOG_COMPACT_SLACK = 65_536;
const OMITTED_MARKER = '\n[...]\n';
const MAX_OUTPUT_CHARS = 4_000;
/** How long output may still arrive after the command itself has exited. */
const PIPE_GRACE_MS = 1_000;
/** How long a stopped command may take to disappear before the Hub stops waiting for it. */
const KILL_GRACE_MS = 5_000;
/** Environment variables that carry credentials and must not reach the verified command. */
const SECRET_ENV_KEY = /(_KEY|_TOKEN|_SECRET|_PASSWORD|_PASSWD|_CREDENTIAL|APIKEY|PRIVATE_KEY)$/i;

export interface VerifyProject {
  root: string;
  command: string;
  timeoutSec: number;
}

export interface VerificationResult {
  /** `failed`: the command ran and reported a problem. `timeout`/`error`: it gave no verdict. */
  status: 'passed' | 'failed' | 'timeout' | 'error';
  command: string;
  project: string;
  exitCode?: number;
  durationMs: number;
  /** One line saying what happened. */
  message: string;
  /** Redacted excerpt of the command output; absent when it passed. */
  output?: string;
  /** Changed files that decide what the command checks (tests, build config). */
  changedChecks?: string[];
}

export interface VerificationRun {
  result: VerificationResult;
  /** Command output before clipping, for matching failures to changed files. */
  log: string;
}

export const VERIFY_NOT_CONFIGURED = {
  status: 'not_configured',
  message: 'The user has set no verification command for this project. Run its tests yourself before accepting.',
} as const;

// ───────────────────────────── configuration ─────────────────────────────

function comparable(dir: string): string {
  const resolved = realPath(path.resolve(dir));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Resolves links; for a file that is gone, those of its nearest existing parent. */
function realPath(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    const parent = path.dirname(target);
    return parent === target ? target : path.join(realPath(parent), path.basename(target));
  }
}

function contains(root: string, target: string): boolean {
  const relative = path.relative(comparable(root), comparable(target));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function parseProject(root: string, value: unknown): VerifyProject {
  const entry = (typeof value === 'string' ? { command: value } : value) as Record<string, unknown> | null;
  const command = typeof entry?.command === 'string' ? entry.command.trim() : '';
  if (!path.isAbsolute(root)) throw new Error(`project path must be absolute: ${root}`);
  if (!command) throw new Error(`"command" is missing for ${root}`);
  const timeoutSec = entry?.timeoutSec ?? DEFAULT_VERIFY_TIMEOUT_SEC;
  if (typeof timeoutSec !== 'number' || !(timeoutSec >= 1 && timeoutSec <= MAX_VERIFY_TIMEOUT_SEC)) {
    throw new Error(`"timeoutSec" must be between 1 and ${MAX_VERIFY_TIMEOUT_SEC} for ${root}`);
  }
  return { root: path.resolve(root), command, timeoutSec };
}

/** Registered projects; empty when the file does not exist. Throws when it cannot be understood. */
export function loadVerifyProjects(hubDir: string): VerifyProject[] {
  const file = path.join(hubDir, VERIFY_CONFIG_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as { projects?: unknown } | null;
  const projects = parsed?.projects;
  if (!projects || typeof projects !== 'object' || Array.isArray(projects)) {
    throw new Error('"projects" must be an object keyed by project path');
  }
  return Object.entries(projects).map(([root, value]) => parseProject(root, value));
}

/** Register (or, with `null`, remove) the command for one project. */
export function saveVerifyProject(
  hubDir: string,
  root: string,
  settings: { command: string; timeoutSec?: number } | null,
): VerifyProject | null {
  const key = comparable(root);
  const next = settings ? parseProject(path.resolve(root), settings) : null;
  const projects = loadVerifyProjects(hubDir).filter((project) => comparable(project.root) !== key);
  if (next) projects.push(next);
  const body = {
    version: 1,
    projects: Object.fromEntries(
      projects.map(({ root: dir, command, timeoutSec }) => [dir, { command, timeoutSec }]),
    ),
  };
  fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
  const file = path.join(hubDir, VERIFY_CONFIG_FILE);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(body, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return next;
}

// ───────────────────────────── running a command ─────────────────────────────

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => child.kill('SIGKILL'));
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    /* the process group is already gone */
  }
}

function clipOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  // Failures are usually summarised at the end; the start shows what ran.
  const head = Math.floor(MAX_OUTPUT_CHARS / 4);
  const tail = MAX_OUTPUT_CHARS - head;
  return `${text.slice(0, head)}\n[... ${text.length - MAX_OUTPUT_CHARS} characters omitted ...]\n${text.slice(-tail)}`;
}

function compactLog(text: string): string {
  if (text.length <= MAX_LOG_CHARS) return text;
  const tail = MAX_LOG_CHARS - LOG_HEAD_CHARS - OMITTED_MARKER.length;
  return `${text.slice(0, LOG_HEAD_CHARS)}${OMITTED_MARKER}${text.slice(-tail)}`;
}

function redactVerifySecrets(text: string): string {
  return redactContractSecrets(text)
    .replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, '[REDACTED]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi, '$1[REDACTED]@')
    .replace(
      /\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*)(\s*[:=]\s*)(["']?)([^\s"',;}\]]+)\3/g,
      '$1$2$3[REDACTED]$3',
    );
}

/** The shell could not find the program: a setup problem, not a verdict on the code. */
export function commandMissing(exitCode: number, log: string, platform: string = process.platform): boolean {
  if (platform !== 'win32') return exitCode === 127 || exitCode === 126;
  // cmd.exe reports this as exit code 1, in the system language.
  return exitCode === 9009
    || (log.length < 400 && /is not recognized as an internal or external command|不是内部或外部命令/i.test(log));
}

/** Short output that is not UTF-8 is cmd.exe speaking the code page of a Chinese Windows. */
function decodeShort(raw: Buffer): string {
  const text = raw.toString('utf8');
  return text.includes('\ufffd') ? new TextDecoder('gb18030').decode(raw) : text;
}

export function runVerifyCommand(project: VerifyProject, signal?: AbortSignal): Promise<VerificationRun> {
  const startedAt = Date.now();
  const base = { command: project.command, project: project.root };
  if (signal?.aborted) {
    return Promise.resolve({
      log: '',
      result: { ...base, status: 'error', durationMs: 0, message: 'Verification was canceled.' },
    });
  }
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key === 'ELECTRON_RUN_AS_NODE' || SECRET_ENV_KEY.test(key)) continue;
    env[key] = value;
  }
  env.CI = env.CI ?? '1';
  env.NO_COLOR = '1';
  return new Promise((resolve) => {
    let log = '';
    let raw: Buffer | null = Buffer.alloc(0);
    let stopped: 'timeout' | 'error' | null = null;
    let settled = false;
    let exited = false;
    let grace: NodeJS.Timeout | undefined;
    let timer: NodeJS.Timeout | undefined;

    const finish = (exitCode: number | null, failure?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      signal?.removeEventListener('abort', onAbort);
      // Stop servers the command left behind. Not on Windows: there the id of an
      // exited process may already belong to an unrelated program.
      if (process.platform !== 'win32') killTree(child);
      const clean = redactVerifySecrets(
        // eslint-disable-next-line no-control-regex
        (raw ? decodeShort(raw) : compactLog(log)).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r\n?/g, '\n'),
      ).trim();
      const timed = { ...base, durationMs: Date.now() - startedAt };
      let result: VerificationResult;
      if (stopped === 'timeout') {
        result = { ...timed, status: 'timeout', message: `No result within ${project.timeoutSec} s; the command was stopped.` };
      } else if (stopped || failure) {
        result = { ...timed, status: 'error', message: failure ?? 'Verification was canceled.' };
      } else if (exitCode === 0) {
        result = { ...timed, status: 'passed', exitCode, message: 'The command exited with code 0.' };
      } else if (exitCode !== null && commandMissing(exitCode, clean)) {
        result = { ...timed, status: 'error', exitCode, message: `The command could not be run (exit code ${exitCode}).` };
      } else {
        result = {
          ...timed,
          status: 'failed',
          ...(exitCode === null ? {} : { exitCode }),
          message: exitCode === null ? 'The command was killed.' : `The command exited with code ${exitCode}.`,
        };
      }
      if (result.status !== 'passed' && clean) result.output = clipOutput(clean);
      resolve({ result, log: clean });
    };
    const stop = (reason: 'timeout' | 'error'): void => {
      stopped ??= reason;
      if (!exited) killTree(child);
      grace ??= setTimeout(() => finish(null), KILL_GRACE_MS);
    };
    const onAbort = (): void => stop('error');

    const child = spawn(project.command, {
      cwd: project.root,
      shell: true,
      windowsHide: true,
      // Its own process group, so a timeout also stops what the command started.
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    timer = setTimeout(() => stop('timeout'), project.timeoutSec * 1000);
    for (const stream of [child.stdout, child.stderr]) {
      const decoder = new StringDecoder('utf8');
      stream?.on('data', (chunk: Buffer) => {
        log += decoder.write(chunk);
        raw = raw && raw.length + chunk.length <= 2_000 ? Buffer.concat([raw, chunk]) : null;
        if (log.length > MAX_LOG_CHARS + LOG_COMPACT_SLACK) log = compactLog(log);
      });
    }
    child.on('error', (error) => finish(null, `The command could not be started: ${error.message}`));
    child.on('exit', (code) => {
      exited = true;
      clearTimeout(timer);
      clearTimeout(grace);
      grace = setTimeout(() => finish(code), PIPE_GRACE_MS);
    });
    child.on('close', (code) => finish(code));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// ───────────────────────────── judging changes ─────────────────────────────

const CHECK_FILE = new RegExp(
  [
    String.raw`(?:^|/)(?:__tests__|__snapshots__|tests?|specs?)/`,
    String.raw`[._-](?:test|spec)s?\.[^/]+$`,
    String.raw`(?:^|/)(?:test_[^/]+|conftest)\.py$`,
    String.raw`(?:^|/)(?:package\.json|tsconfig[^/]*\.json|pyproject\.toml|setup\.cfg|tox\.ini|pytest\.ini|makefile|cargo\.toml|go\.mod|pom\.xml|build\.gradle[^/]*)$`,
    String.raw`(?:^|/)[^/]+\.config\.[cm]?[jt]s$`,
    String.raw`(?:^|/)\.?(?:eslintrc|mocharc|babelrc)[^/]*$`,
  ].join('|'),
  'i',
);

/** A worker that edits these can make the command pass without fixing anything. */
export function filesDecidingChecks(files: string[]): string[] {
  return files.filter((file) => CHECK_FILE.test(file.replace(/\\/g, '/')));
}

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function mentions(
  log: string,
  project: string,
  file: string,
  comparablePath: (target: string) => string = comparable,
): boolean {
  const relative = path.relative(comparablePath(project), comparablePath(file));
  const direct = [file, comparablePath(file), relative].map((name) => escapeRegex(name.replace(/\\/g, '/'))).join('|');
  return new RegExp(String.raw`(?:^|[^\w.\-/]|\./)(?:${direct})(?![\w-])`, 'im').test(log);
}

/** `src/price.ts` is what `price.test.ts`, `test_price.py` or `price_test.go` checks. */
function testMentions(log: string, file: string): boolean {
  const stem = path.basename(file).split('.')[0];
  if (stem.length < 3 || /^(?:index|main|mod|init|__init__|types|utils)$/i.test(stem)) return false;
  const name = escapeRegex(stem);
  return new RegExp(String.raw`(?<![\w-])(?:${name}[._-](?:test|spec)s?\.\w+|test_${name}\.py)`, 'i').test(log);
}

/**
 * Which tasks the failure points at, judged by the files named in the output.
 * Empty when nothing matches: guessing would send workers to rewrite good code.
 */
export function blameTasks(
  run: VerificationRun,
  tasks: Array<{ taskId: string; files: string[] }>,
): string[] {
  if (run.result.status !== 'failed') return [];
  if (tasks.length === 1) return [tasks[0].taskId];
  const log = compactLog(run.log).replace(/\\/g, '/').replace(/file:\/\/(?:\/(?=[a-z]:))?/gi, '');
  const resolved = new Map<string, string>();
  const comparablePath = (target: string): string => {
    const absolute = path.resolve(target);
    const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    let value = resolved.get(key);
    if (value === undefined) {
      value = realPath(absolute);
      resolved.set(key, value);
    }
    return process.platform === 'win32' ? value.toLowerCase() : value;
  };
  const matching = (test: (file: string) => boolean): string[] =>
    tasks.filter((task) => task.files.some(test)).map((task) => task.taskId);
  const direct = matching((file) => mentions(log, run.result.project, file, comparablePath));
  return direct.length > 0 ? direct : matching((file) => testMentions(log, file));
}

// ───────────────────────────── verifier ─────────────────────────────

/** One verification at a time per project, across DAG runs and delegated tasks. */
const queues = new Map<string, Promise<unknown>>();
/** Projects whose latest verification did not pass. */
const unverified = new Set<string>();

async function inTurn<T>(key: string, job: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const current = previous.then(job, job);
  const settled = current.catch(() => undefined);
  queues.set(key, settled);
  try {
    return await current;
  } finally {
    if (queues.get(key) === settled) queues.delete(key);
  }
}

export class ProjectVerifier {
  constructor(private readonly hubDir?: string) {}

  private projects(): VerifyProject[] {
    return this.hubDir ? loadVerifyProjects(this.hubDir) : [];
  }

  /** Whether work in `dir` can affect a registered project. True when the configuration is unreadable. */
  watches(dir: string): boolean {
    try {
      return this.projects().some(({ root }) => contains(root, dir) || contains(dir, root));
    } catch {
      return true;
    }
  }

  /**
   * Verify every registered project that contains one of `paths`, stopping at the
   * first that does not pass. Null when none is registered for them.
   */
  async verify(paths: string[], signal?: AbortSignal): Promise<VerificationRun | null> {
    let affected: VerifyProject[];
    try {
      // Nested projects: the innermost registration speaks for a path.
      const projects = this.projects().sort((a, b) => b.root.length - a.root.length);
      affected = projects.filter((project) =>
        paths.some((target) => projects.find(({ root }) => contains(root, target)) === project),
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        log: '',
        result: {
          status: 'error',
          command: '',
          project: '',
          durationMs: 0,
          message: `${VERIFY_CONFIG_FILE} cannot be read, so nothing was verified: ${detail}`,
        },
      };
    }
    if (affected.length === 0) return null;
    const passed: VerificationResult[] = [];
    for (const project of affected) {
      const key = comparable(project.root);
      const run = await inTurn(key, () => runVerifyCommand(project, signal)).catch((error: unknown) => ({
        log: '',
        result: {
          status: 'error' as const,
          command: project.command,
          project: project.root,
          durationMs: 0,
          message: `The command could not be started: ${error instanceof Error ? error.message : String(error)}`,
        },
      }));
      if (run.result.status !== 'passed') {
        if (!signal?.aborted) unverified.add(key);
        return run;
      }
      unverified.delete(key);
      passed.push(run.result);
    }
    return {
      log: '',
      result: {
        ...passed[0],
        command: passed.map((item) => item.command).join(' ; '),
        project: passed.map((item) => item.project).join(' ; '),
        durationMs: passed.reduce((sum, item) => sum + item.durationMs, 0),
      },
    };
  }

  /**
   * Watch one delegated task. The returned function verifies the project if the
   * task changed files in `dir`, or if the project's last verification did not
   * pass; it resolves to null when there was nothing to verify.
   */
  async track(dir: string): Promise<((onStart: () => void) => Promise<VerificationResult | null>) | null> {
    if (!this.watches(dir)) return null;
    const scope = { writeDomain: dir, allowedPaths: ['.'] };
    const baseline = await captureWorkspaceBaseline(dir, scope);
    return async (onStart) => {
      const { changedPaths, truncated } = await diffWorkspaceBaseline(baseline, scope);
      if (changedPaths.length === 0 && !truncated && !unverified.has(this.keyFor(dir))) return null;
      onStart();
      const run = await this.verify([dir, ...changedPaths.map((file) => path.resolve(dir, file))]);
      if (!run) return null;
      const changedChecks = filesDecidingChecks(changedPaths);
      return { ...run.result, ...(changedChecks.length > 0 ? { changedChecks: changedChecks.slice(0, 10) } : {}) };
    };
  }

  private keyFor(dir: string): string {
    try {
      const owner = this.projects()
        .sort((a, b) => b.root.length - a.root.length)
        .find(({ root }) => contains(root, dir));
      return owner ? comparable(owner.root) : '';
    } catch {
      return '';
    }
  }
}
