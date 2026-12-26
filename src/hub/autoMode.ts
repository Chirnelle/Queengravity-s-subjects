/**
 * Auto architecture mode: every conversation starts at the light level, where the
 * main agent works directly, and moves up to the project level (Demiurge gates)
 * once the work has clearly outgrown it.
 *
 * The decision is made here from facts reported by the plugin hook
 * (`auto-mode-hook.mjs`) and by dispatch routes, so it costs no model tokens.
 * Automatic signals only ever raise the level; the user can set and pin either one.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isSoloModeActive } from './contractV1';
import { isWriteTask } from './orchestrator/dag';
import type { DagTaskNode } from './orchestrator/types';
import {
  MAX_AUTO_LEVEL_FILES,
  normalizeSessionId,
  type AutoArchitectureLevel,
  type AutoLevelReason,
  type AutoLevelState,
  type HubState,
  type SessionOverrideSettings,
} from './types';

/** Changing more files than this directly moves the conversation to project level. */
export const AUTO_MAX_DIRECT_FILES = 5;
/** So does a test/build command that fails this many times in a row, with an edit in between. */
export const AUTO_MAX_FAILED_CHECKS = 2;
/** So does submitting a DAG with at least this many write tasks. */
export const AUTO_DAG_WRITE_TASKS = 2;
const MAX_TRACKED_SESSIONS = 64;
const MAX_SOLO_PROBE_CACHE = 64;
const SOLO_DECLARATION_FILES = ['AGENTS.md', 'GEMINI.md'] as const;

export interface AutoActivity {
  sessionId?: unknown;
  /** Identifies the user prompt, so one request is applied once and not on every tool call. */
  promptId?: unknown;
  /** Level the user asked for in that prompt. */
  request?: unknown;
  /** Tool call id; the same call can be reported by more than one installed hook. */
  callId?: unknown;
  /** File the main agent is about to write. */
  writePath?: unknown;
  /** Outcome of a test/build command the main agent just ran. */
  check?: unknown;
  cwd?: unknown;
  workspacePaths?: unknown;
  artifactDir?: unknown;
}

export interface AutoDecision {
  /** False when the conversation is not in Auto mode (or the project declares Solo). */
  active: boolean;
  decision: 'allow' | 'deny';
  level?: AutoArchitectureLevel;
  reason?: string;
}

export interface AutoModeStore {
  getEffectiveState(sessionId?: string | null): HubState;
  getSessionSettings(sessionId?: string | null): SessionOverrideSettings | undefined;
  setSessionAutoLevel(sessionId: string, next: Omit<AutoLevelState, 'at'>): HubState;
}

export interface AutoModeControllerOptions {
  store: AutoModeStore;
  env?: NodeJS.ProcessEnv;
  /** False when no worker could take a task; blocking direct edits would then strand the agent. */
  canDispatch?: (sessionId: string) => boolean;
}

interface SessionTrack {
  files: Set<string>;
  failedChecks: number;
  editedSinceFailure: boolean;
  promptId?: string;
  lastCheckCallId?: string;
}

const REASON_TEXT: Record<AutoLevelReason, string> = {
  files: `more than ${AUTO_MAX_DIRECT_FILES} files were changed directly`,
  verify: `tests or build failed ${AUTO_MAX_FAILED_CHECKS} times in a row`,
  dag: 'a multi-task plan was submitted',
  request: 'the user asked for it',
  panel: 'the user selected it',
};

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** Write tasks in a `/_hub/orchestrator/runs` body, which carries them under `dag` or at top level. */
export function countDagWriteTasks(body: Record<string, unknown>): number {
  const dag = body.dag && typeof body.dag === 'object' ? (body.dag as Record<string, unknown>) : body;
  return Array.isArray(dag.tasks) ? dag.tasks.filter((task) => task && isWriteTask(task as DagTaskNode)).length : 0;
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return !(relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative));
}

interface SoloProbeEntry {
  fingerprint: string;
  solo: boolean;
}

export class AutoModeController {
  private readonly tracks = new Map<string, SessionTrack>();
  private readonly soloProbeCache = new Map<string, SoloProbeEntry>();

  constructor(private readonly options: AutoModeControllerOptions) {}

  /** Record one reported fact and decide whether a direct write may go ahead. */
  observe(activity: AutoActivity): AutoDecision {
    const sessionId = normalizeSessionId(activity.sessionId);
    if (!sessionId || !this.isAuto(sessionId)) return { active: false, decision: 'allow' };
    const workspaces = (Array.isArray(activity.workspacePaths) ? activity.workspacePaths : [])
      .map(text)
      .filter((dir) => path.isAbsolute(dir))
      .map((dir) => path.resolve(dir));
    if (isSoloModeActive({ env: this.options.env ?? process.env }) || workspaces.some((dir) => this.dirDeclaresSolo(dir))) {
      return { active: false, decision: 'allow' };
    }

    const track = this.track(sessionId);
    this.applyRequest(sessionId, track, activity);
    if (activity.check === 'passed' || activity.check === 'failed') {
      this.recordCheck(sessionId, track, activity.check, text(activity.callId));
    }
    const file = this.projectFile(activity, workspaces);
    if (!file) return { active: true, decision: 'allow', level: this.level(sessionId) };
    return this.decideWrite(sessionId, track, file);
  }

  /** A multi-task plan is project work even when no hook reports the main agent's edits. */
  noteDag(sessionIdInput: unknown, writeTasks: number): void {
    const sessionId = normalizeSessionId(sessionIdInput);
    if (!sessionId || writeTasks < AUTO_DAG_WRITE_TASKS || !this.isAuto(sessionId)) return;
    this.raise(sessionId, this.track(sessionId), 'dag');
  }

  /** Cached per directory and file mtime/size, so hot tool events do not re-read the declaration files. */
  private dirDeclaresSolo(dir: string): boolean {
    const fingerprint = SOLO_DECLARATION_FILES.map((name) => {
      try {
        const stat = fs.statSync(path.join(dir, name));
        return `${stat.mtimeMs}:${stat.size}`;
      } catch {
        return '-';
      }
    }).join('|');
    const cached = this.soloProbeCache.get(dir);
    if (cached && cached.fingerprint === fingerprint) {
      this.soloProbeCache.delete(dir);
      this.soloProbeCache.set(dir, cached);
      return cached.solo;
    }
    const solo = isSoloModeActive({ env: {}, dirs: [dir] });
    this.soloProbeCache.delete(dir);
    this.soloProbeCache.set(dir, { fingerprint, solo });
    if (this.soloProbeCache.size > MAX_SOLO_PROBE_CACHE) {
      const oldest = this.soloProbeCache.keys().next().value;
      if (oldest !== undefined) this.soloProbeCache.delete(oldest);
    }
    return solo;
  }

  private isAuto(sessionId: string): boolean {
    return this.options.store.getEffectiveState(sessionId).architecture?.mode === 'auto';
  }

  private level(sessionId: string): AutoArchitectureLevel {
    return this.options.store.getSessionSettings(sessionId)?.auto?.level ?? 'light';
  }

  private track(sessionId: string): SessionTrack {
    const known = this.tracks.get(sessionId);
    const track = known ?? { files: new Set<string>(), failedChecks: 0, editedSinceFailure: false };
    // Re-insert so the least recently used conversation is the one evicted.
    this.tracks.delete(sessionId);
    this.tracks.set(sessionId, track);
    if (this.tracks.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.tracks.keys().next().value;
      if (oldest !== undefined) this.tracks.delete(oldest);
    }
    return track;
  }

  private setLevel(
    sessionId: string,
    track: SessionTrack,
    level: AutoArchitectureLevel,
    reason: AutoLevelReason,
    pinned: boolean,
  ): void {
    this.options.store.setSessionAutoLevel(sessionId, {
      level,
      pinned,
      reason,
      files: [...track.files].slice(0, MAX_AUTO_LEVEL_FILES),
    });
  }

  /** Automatic signals never lower the level and never override the user's choice. */
  private raise(sessionId: string, track: SessionTrack, reason: AutoLevelReason): void {
    const current = this.options.store.getSessionSettings(sessionId)?.auto;
    if (current?.pinned || current?.level === 'project') return;
    this.setLevel(sessionId, track, 'project', reason, false);
  }

  private applyRequest(sessionId: string, track: SessionTrack, activity: AutoActivity): void {
    const promptId = text(activity.promptId);
    if (!promptId || promptId === track.promptId) return;
    track.promptId = promptId;
    if (activity.request === 'project' || activity.request === 'light') {
      this.setLevel(sessionId, track, activity.request, 'request', true);
    }
  }

  private recordCheck(sessionId: string, track: SessionTrack, check: 'passed' | 'failed', callId: string): void {
    if (callId && callId === track.lastCheckCallId) return;
    track.lastCheckCallId = callId || undefined;
    if (check === 'passed') {
      track.failedChecks = 0;
      return;
    }
    // Re-running an unchanged failing test is not another failed attempt.
    if (track.failedChecks === 0 || track.editedSinceFailure) track.failedChecks += 1;
    track.editedSinceFailure = false;
    if (track.failedChecks >= AUTO_MAX_FAILED_CHECKS) this.raise(sessionId, track, 'verify');
  }

  /** Comparable absolute path, or null for files that are not part of the project. */
  private projectFile(activity: AutoActivity, workspaces: string[]): string | null {
    const raw = text(activity.writePath);
    if (!raw) return null;
    const base = text(activity.cwd) || workspaces[0] || '';
    if (!path.isAbsolute(raw) && !path.isAbsolute(base)) return null;
    const file = path.resolve(base, raw);
    const artifacts = text(activity.artifactDir);
    if (artifacts && path.isAbsolute(artifacts) && isInside(path.resolve(artifacts), file)) return null;
    if (workspaces.length > 0 && !workspaces.some((root) => isInside(root, file))) return null;
    return process.platform === 'win32' ? file.toLowerCase() : file;
  }

  private decideWrite(sessionId: string, track: SessionTrack, file: string): AutoDecision {
    const auto = this.options.store.getSessionSettings(sessionId)?.auto;
    const known = track.files.has(file) || auto?.files?.includes(file) === true;
    if (!known && !auto?.pinned && auto?.level !== 'project' && track.files.size >= AUTO_MAX_DIRECT_FILES) {
      this.raise(sessionId, track, 'files');
    }
    const level = this.level(sessionId);
    if (level === 'light' || known || this.options.canDispatch?.(sessionId) === false) {
      track.files.add(file);
      track.editedSinceFailure = true;
      return { active: true, decision: 'allow', level };
    }
    const why = this.options.store.getSessionSettings(sessionId)?.auto?.reason ?? 'files';
    return {
      active: true,
      decision: 'deny',
      level,
      reason:
        `Auto mode is at project level for this conversation (${REASON_TEXT[why]}). ` +
        'Files you already changed stay directly editable. For any other file, split the remaining work into tasks ' +
        'and call submit_and_wait, or delegate_heavy_subagent with a packet (1-3 allowedPaths plus verify or acceptanceCriteria). ' +
        'Only the user can switch back to light.',
    };
  }
}
