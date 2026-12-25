/**
 * REQ-059 — Subject Harness Swarm Coordinator.
 *
 * Manages per-session Swarm runs with:
 *  - Hard session gate (409 SWARM_DISABLED unless user toggled Swarm on in HUD)
 *  - IDE-type subagent exclusion (driver === 'ide_cdp' / category === 'ide')
 *  - Exclusive write-domain enforcement (toggleable per Swarm card, default ON)
 *  - 5 hard guardrails for Subagent helper spawning (toggleable, default OFF):
 *      1. depth === 1 max (helpers cannot spawn helpers)
 *      2. max 2 helpers per primary worker, total members <= 6
 *      3. privilege subset (default readOnly; write must be subset of parent; no bypassPermissions)
 *      4. shared message/timeout budget + cascade kill on parent finish/stop
 *      5. IDE exclusion + tier_fast default
 *  - Event-driven @mention wakeup loop with maxParallel concurrency
 */
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { SwarmBoard } from './board';
import {
  DEFAULT_SWARM_POLICY,
  SwarmError,
  isSwarmExcludedDriver,
  normalizeSwarmPolicy,
  type SwarmCapabilitiesSummary,
  type SwarmMemberPublicSummary,
  type SwarmMemberSpec,
  type SwarmMemberState,
  type SwarmMessage,
  type SwarmMessageKind,
  type SwarmPolicy,
  type SwarmPublicSnapshot,
  type SwarmRunPublicSummary,
  type SwarmRunStatus,
} from './types';

export interface SwarmMemberExecutionContext {
  runId: string;
  sessionId: string;
  cwd?: string;
  member: SwarmMemberState;
  prompt: string;
  signal: AbortSignal;
  /** Callbacks exposed to the executing worker (API tools / HTTP). */
  postMessage: (input: { to: string[]; kind: SwarmMessageKind; text: string; artifacts?: string[] }) => SwarmMessage;
  readMessages: (sinceSeq?: number, limit?: number) => SwarmMessage[];
  spawnHelper?: (spec: SwarmMemberSpec) => SwarmMemberPublicSummary;
}

export interface SwarmMemberExecutionResult {
  text: string;
  sessionId?: string;
  modifiedFiles?: string[];
  provider?: string;
}

export interface SwarmServiceOptions {
  hubDir?: string;
  now?: () => number;
  /** Returns true ONLY when the user manually enabled Swarm for this session in HUD. */
  isSwarmEnabled: (sessionId: string) => boolean;
  /** Returns current Swarm policy switches (exclusiveWrite, allowWorkerSpawn, etc.). */
  getSwarmPolicy?: (sessionId: string) => Partial<SwarmPolicy>;
  /** Returns effective architecture mode for this session ('solo' blocks Swarm). */
  getArchitectureMode?: (sessionId: string) => string;
  /** Returns true if the requested provider/engine is an IDE-type subagent (excluded from Swarm). */
  isIdeProvider?: (providerId: string) => boolean;
  /** Executes one turn of a Swarm member. */
  executeMember: (ctx: SwarmMemberExecutionContext) => Promise<SwarmMemberExecutionResult>;
  /** Optional change listener for live HUD snapshot updates. */
  onChange?: () => void;
}

export interface CreateSwarmRunInput {
  sessionId: string;
  title: string;
  goal: string;
  cwd?: string;
  members?: SwarmMemberSpec[];
  maxParallel?: number;
}

interface InternalSwarmRun {
  runId: string;
  sessionId: string;
  title: string;
  goal: string;
  cwd?: string;
  status: SwarmRunStatus;
  policy: SwarmPolicy;
  board: SwarmBoard;
  members: Map<string, SwarmMemberState>;
  pendingWakeups: Set<string>;
  controllers: Map<string, AbortController>;
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
  stopReason?: string;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  waiters: Set<() => void>;
}

const VALID_MEMBER_NAME = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const RESERVED_MEMBER_NAMES = new Set(['all', 'coordinator', 'system', 'main']);
const MAX_RECENT_RUNS = 12;

function normRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
}

function pathsOverlap(a: string, b: string): boolean {
  const na = normRelPath(a);
  const nb = normRelPath(b);
  if (!na || !nb || na === '.' || nb === '.') return true;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

function isPathSubset(child: string, parent: string): boolean {
  const nc = normRelPath(child);
  const np = normRelPath(parent);
  if (!np || np === '.') return true;
  if (!nc || nc === '.') return false;
  return nc === np || nc.startsWith(`${np}/`);
}

function effectiveWriteScopes(member: { readOnly: boolean; writeDomain: string; allowedPaths: string[] }): string[] {
  if (member.readOnly) return [];
  if (member.allowedPaths.length > 0) return member.allowedPaths;
  return member.writeDomain ? [member.writeDomain] : ['.'];
}

export class SwarmService {
  private readonly options: SwarmServiceOptions;
  private readonly now: () => number;
  private readonly runs = new Map<string, InternalSwarmRun>();
  private readonly recentRuns: SwarmRunPublicSummary[] = [];

  constructor(options: SwarmServiceOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  getCapabilities(sessionId: string): SwarmCapabilitiesSummary {
    const sid = sessionId || 'default';
    const enabled = this.isEnabledForSession(sid);
    const policy = this.resolvePolicy(sid);
    let activeRuns = 0;
    for (const run of this.runs.values()) {
      if (run.status === 'running' && run.sessionId === sid) activeRuns += 1;
    }
    return {
      enabled,
      exclusiveWrite: policy.exclusiveWrite,
      allowWorkerSpawn: policy.allowWorkerSpawn,
      activeRuns,
      excludedDrivers: ['ide_cdp'],
      ...(!enabled
        ? {
            hint: 'Swarm is OFF for this session. If the task benefits from >=2 interacting roles, remind the user to enable the Swarm toggle (right of Workhorse in Subject Harness HUD) before calling swarm_control.',
          }
        : {}),
    };
  }

  private isEnabledForSession(sessionId: string): boolean {
    try {
      return this.options.isSwarmEnabled(sessionId) === true;
    } catch {
      return false;
    }
  }

  private resolvePolicy(sessionId: string, overrideMaxParallel?: number): SwarmPolicy {
    const raw = this.options.getSwarmPolicy?.(sessionId) ?? {};
    return normalizeSwarmPolicy({
      ...DEFAULT_SWARM_POLICY,
      ...raw,
      ...(overrideMaxParallel !== undefined ? { maxParallel: overrideMaxParallel } : {}),
    });
  }

  private assertSwarmAllowed(sessionId: string): void {
    const arch = this.options.getArchitectureMode?.(sessionId);
    if (arch === 'solo') {
      throw new SwarmError('SWARM_SOLO_FORBIDDEN', 'Swarm mode is disabled while Solo Mode is active.', {
        status: 409,
      });
    }
    if (!this.isEnabledForSession(sessionId)) {
      throw new SwarmError(
        'SWARM_DISABLED',
        'Swarm mode is OFF for this session. Ask the user to enable the Swarm toggle next to Workhorse in Subject Harness HUD first.',
        {
          status: 409,
          hint: 'Tell the user why Swarm helps here and ask them to turn on the Swarm toggle to the right of Workhorse in Subject Harness HUD (or offer to proceed with normal dispatch).',
        },
      );
    }
  }

  private assertNotIdeProvider(provider?: string): void {
    if (!provider || !provider.trim()) return;
    const p = provider.trim();
    if (
      isSwarmExcludedDriver(p) ||
      p.toLowerCase() === 'trae_local' ||
      this.options.isIdeProvider?.(p) === true
    ) {
      throw new SwarmError(
        'SWARM_IDE_EXCLUDED',
        `Provider "${p}" is an IDE-type subagent and is excluded from Swarm mode.`,
        { status: 400, details: { provider: p } },
      );
    }
  }

  createRun(input: CreateSwarmRunInput): SwarmRunPublicSummary {
    const sessionId = (input.sessionId || 'default').trim();
    this.assertSwarmAllowed(sessionId);

    for (const existing of this.runs.values()) {
      if (existing.sessionId === sessionId && existing.status === 'running') {
        throw new SwarmError(
          'SWARM_SESSION_LIMIT',
          `Session already has an active Swarm run (${existing.runId}). Stop or wait for it first.`,
          { status: 409, details: { activeRunId: existing.runId } },
        );
      }
    }

    const title = String(input.title || '').trim() || 'Swarm Run';
    const goal = String(input.goal || '').trim();
    if (!goal) {
      throw new SwarmError('SWARM_INVALID_INPUT', 'Swarm run requires a non-empty goal.', { status: 400 });
    }

    const policy = this.resolvePolicy(sessionId, input.maxParallel);
    const runId = `swarm-${randomUUID().slice(0, 8)}`;
    const now = this.now();
    const logFile = this.options.hubDir
      ? path.join(this.options.hubDir, 'swarm', `${runId}.jsonl`)
      : undefined;

    const run: InternalSwarmRun = {
      runId,
      sessionId,
      title,
      goal,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      status: 'running',
      policy,
      board: new SwarmBoard({
        runId,
        maxMessages: policy.maxMessages,
        maxPingPongRounds: policy.maxPingPongRounds,
        logFile,
        now: this.now,
      }),
      members: new Map(),
      pendingWakeups: new Set(),
      controllers: new Map(),
      createdAt: now,
      updatedAt: now,
      waiters: new Set(),
    };

    run.timeoutTimer = setTimeout(() => {
      if (run.status === 'running') {
        this.finishRun(run, 'timeout', `Swarm exceeded timeout (${policy.timeoutMs}ms)`);
      }
    }, policy.timeoutMs);
    run.timeoutTimer.unref?.();

    this.runs.set(runId, run);

    try {
      if (Array.isArray(input.members)) {
        for (const spec of input.members) {
          this.addMemberInternal(run, spec);
        }
      }
    } catch (err) {
      if (run.timeoutTimer) clearTimeout(run.timeoutTimer);
      this.runs.delete(runId);
      throw err;
    }

    this.notifyChange();
    this.pump(run);
    return this.summarizeRun(run);
  }

  addMember(runId: string, spec: SwarmMemberSpec, callerMemberName?: string): SwarmMemberPublicSummary {
    const run = this.requireRun(runId);
    if (run.status !== 'running') {
      throw new SwarmError('SWARM_INVALID_INPUT', `Swarm run "${runId}" is not running (${run.status}).`, {
        status: 409,
      });
    }
    this.assertSwarmAllowed(run.sessionId);
    const summary = this.addMemberInternal(run, spec, callerMemberName);
    this.notifyChange();
    this.pump(run);
    return summary;
  }

  private addMemberInternal(
    run: InternalSwarmRun,
    spec: SwarmMemberSpec,
    callerMemberName?: string,
  ): SwarmMemberPublicSummary {
    const name = String(spec.name || '').trim().toLowerCase();
    if (!VALID_MEMBER_NAME.test(name) || RESERVED_MEMBER_NAMES.has(name)) {
      throw new SwarmError(
        'SWARM_INVALID_INPUT',
        `Invalid Swarm member name "${spec.name}". Use 1-24 chars [a-z0-9_-], starting with a-z/0-9.`,
        { status: 400 },
      );
    }
    if (run.members.has(name)) {
      throw new SwarmError('SWARM_INVALID_INPUT', `Swarm member "${name}" already exists.`, { status: 409 });
    }
    if (run.members.size >= run.policy.maxMembers) {
      throw new SwarmError(
        'SWARM_MEMBER_LIMIT',
        `Swarm member limit (${run.policy.maxMembers}) reached.`,
        { status: 403 },
      );
    }

    this.assertNotIdeProvider(spec.provider);

    let depth: 0 | 1 = 0;
    let parent: SwarmMemberState | undefined;
    let readOnly = spec.readOnly === true || (!spec.writeDomain && (!spec.allowedPaths || spec.allowedPaths.length === 0));
    let writeDomain = (spec.writeDomain || '').trim();
    let allowedPaths = Array.isArray(spec.allowedPaths)
      ? spec.allowedPaths.map((p) => p.trim()).filter(Boolean)
      : [];
    let tier: 'tier_fast' | 'tier_standard' | 'tier_reasoning' = spec.tier ?? 'tier_standard';

    if (callerMemberName) {
      // 5 hard guardrails for Subagent spawning a Helper
      if (!run.policy.allowWorkerSpawn) {
        throw new SwarmError(
          'SWARM_SPAWN_FORBIDDEN',
          'Subagent helper spawning is disabled for this Swarm (enable "Allow Worker Spawn" in Swarm card).',
          { status: 403 },
        );
      }
      parent = run.members.get(callerMemberName.toLowerCase());
      if (!parent) {
        throw new SwarmError('SWARM_INVALID_INPUT', `Unknown spawning parent "${callerMemberName}".`, { status: 400 });
      }
      // Guardrail 1: depth === 1 max
      if (parent.depth >= 1) {
        throw new SwarmError(
          'SWARM_SPAWN_DEPTH_EXCEEDED',
          `Helper "${parent.name}" (depth=1) cannot recursively spawn another helper.`,
          { status: 403 },
        );
      }
      // Guardrail 2: max helpers per primary worker
      if (parent.spawnedHelpers.length >= run.policy.maxHelpersPerWorker) {
        throw new SwarmError(
          'SWARM_HELPER_LIMIT',
          `Worker "${parent.name}" reached its helper limit (${run.policy.maxHelpersPerWorker}).`,
          { status: 403 },
        );
      }
      // Guardrail 3: privilege subset (no bypassPermissions; default readOnly)
      if (spec.permissionMode && ['bypassPermissions', 'dontAsk', 'auto'].includes(spec.permissionMode)) {
        throw new SwarmError(
          'SWARM_PRIVILEGE_ESCALATION',
          'Helper subagents cannot be granted shell/bypass permissions.',
          { status: 403 },
        );
      }
      // Helper defaults to readOnly unless caller explicitly requests write subset
      readOnly = spec.readOnly !== false;
      if (!readOnly) {
        if (parent.readOnly) {
          throw new SwarmError(
            'SWARM_PRIVILEGE_ESCALATION',
            `Read-only worker "${parent.name}" cannot spawn a write-enabled helper.`,
            { status: 403 },
          );
        }
        const parentScopes = effectiveWriteScopes(parent);
        const childScopes = effectiveWriteScopes({ readOnly: false, writeDomain, allowedPaths });
        const allWithinParent = childScopes.every((cs) => parentScopes.some((ps) => isPathSubset(cs, ps)));
        if (!allWithinParent) {
          throw new SwarmError(
            'SWARM_PRIVILEGE_ESCALATION',
            `Helper write scope (${childScopes.join(', ')}) escapes parent "${parent.name}" scope (${parentScopes.join(', ')}).`,
            { status: 403 },
          );
        }
        // Under exclusiveWrite, parent yields overlapping explicit paths to helper
        if (run.policy.exclusiveWrite && parent.allowedPaths.length > 0 && allowedPaths.length > 0) {
          parent.allowedPaths = parent.allowedPaths.filter(
            (p) => !allowedPaths.some((cp) => pathsOverlap(p, cp)),
          );
        }
      } else {
        writeDomain = '';
        allowedPaths = [];
      }
      // Guardrail 5: default helpers to tier_fast
      tier = spec.tier ?? 'tier_fast';
      depth = 1;
    }

    // Exclusive write-domain check across active writers
    if (!readOnly && run.policy.exclusiveWrite) {
      const candidateScopes = effectiveWriteScopes({ readOnly, writeDomain, allowedPaths });
      for (const other of run.members.values()) {
        if (other.status === 'done' || other.status === 'killed') continue;
        if (other.readOnly) continue;
        // If parent yielded paths above, skip parent only when it has no overlapping remaining paths
        const otherScopes = effectiveWriteScopes(other);
        const conflict = candidateScopes.some((cs) => otherScopes.some((os) => pathsOverlap(cs, os)));
        if (conflict) {
          throw new SwarmError(
            'SWARM_WRITE_CONFLICT',
            `Write scope for "${name}" (${candidateScopes.join(', ')}) overlaps active writer "${other.name}" (${otherScopes.join(', ')}) while Exclusive Write is ON.`,
            { status: 409, details: { member: name, conflictWith: other.name } },
          );
        }
      }
    }

    const now = this.now();
    const member: SwarmMemberState = {
      name,
      role: String(spec.role || 'Worker').trim(),
      brief: String(spec.brief || '').trim() || `Assist with ${run.title}`,
      ...(spec.provider ? { provider: spec.provider.trim() } : {}),
      tier,
      depth,
      ...(parent ? { parentName: parent.name } : {}),
      spawnedHelpers: [],
      readOnly,
      writeDomain,
      allowedPaths,
      status: 'waiting',
      currentActivity: 'Queued with initial brief',
      lastSeenSeq: 0,
      turns: 0,
      updatedAt: now,
    };
    run.members.set(name, member);
    if (parent) parent.spawnedHelpers.push(name);
    run.updatedAt = now;

    // Post initial brief on board & wake member
    run.board.append({
      from: parent ? parent.name : 'coordinator',
      to: [name],
      kind: 'brief',
      text: `@${name} [${member.role}] ${member.brief}`,
      bypassPingPong: !parent,
    });
    run.pendingWakeups.add(name);
    return this.summarizeMember(member);
  }

  postMessage(
    runId: string,
    input: { from: string; to: string[]; kind: SwarmMessageKind; text: string; artifacts?: string[] },
  ): SwarmMessage {
    const run = this.requireRun(runId);
    if (run.status !== 'running') {
      throw new SwarmError('SWARM_INVALID_INPUT', `Swarm run "${runId}" is not running (${run.status}).`, {
        status: 409,
      });
    }
    const msg = run.board.append({
      ...input,
      bypassPingPong: input.from.toLowerCase() === 'coordinator',
    });
    run.updatedAt = msg.ts;

    const sender = run.members.get(msg.from);
    if (sender) {
      sender.updatedAt = msg.ts;
      sender.currentActivity = `[${msg.kind}] ${msg.text.slice(0, 96)}`;
      if (msg.kind === 'done') {
        sender.status = 'done';
        this.cascadeKillHelpers(run, sender.name, 'parent_done');
      } else if (msg.kind === 'blocker') {
        sender.status = 'blocked';
      }
    }

    // Wake mentioned targets
    const targets = msg.to.includes('all')
      ? [...run.members.keys()].filter((n) => n !== msg.from)
      : msg.to.filter((n) => run.members.has(n));
    for (const targetName of targets) {
      const target = run.members.get(targetName);
      if (target && target.status !== 'killed' && target.status !== 'done') {
        if (target.status === 'blocked') target.status = 'waiting';
        run.pendingWakeups.add(targetName);
      }
    }

    this.notifyChange();
    this.pump(run);
    this.checkCompletion(run);
    return msg;
  }

  readMessages(runId: string, sinceSeq = 0, limit = 20): SwarmMessage[] {
    const run = this.requireRun(runId);
    return run.board.readSince(sinceSeq, limit);
  }

  getRun(runId: string): SwarmRunPublicSummary | undefined {
    const live = this.runs.get(runId);
    if (live) return this.summarizeRun(live);
    return this.recentRuns.find((r) => r.runId === runId);
  }

  stopRun(runId: string, reason = 'user_stopped'): SwarmRunPublicSummary {
    const run = this.requireRun(runId);
    this.finishRun(run, 'stopped', reason);
    return this.summarizeRun(run);
  }

  async waitForRun(
    runId: string,
    options: { timeoutMs?: number; sinceSeq?: number } = {},
  ): Promise<{ run: SwarmRunPublicSummary; messages: SwarmMessage[]; timedOut: boolean }> {
    const run = this.runs.get(runId);
    if (!run) {
      const archived = this.recentRuns.find((r) => r.runId === runId);
      if (!archived) {
        throw new SwarmError('SWARM_NOT_FOUND', `Swarm run "${runId}" not found.`, { status: 404 });
      }
      return { run: archived, messages: archived.recentMessages, timedOut: false };
    }
    const sinceSeq = Math.max(0, Math.floor(options.sinceSeq ?? 0));
    if (run.status !== 'running') {
      return { run: this.summarizeRun(run), messages: run.board.readSince(sinceSeq, 40), timedOut: false };
    }

    const waitMs = Math.max(50, Math.min(25_000, Math.floor(options.timeoutMs ?? 20_000)));
    const timedOut = await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (flag: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        run.waiters.delete(onSignal);
        resolve(flag);
      };
      const onSignal = () => {
        if (run.status !== 'running' || run.board.latestSeq > sinceSeq) {
          done(false);
        }
      };
      const timer = setTimeout(() => done(true), waitMs);
      timer.unref?.();
      run.waiters.add(onSignal);
      onSignal();
    });

    return {
      run: this.summarizeRun(run),
      messages: run.board.readSince(sinceSeq, 40),
      timedOut,
    };
  }

  getPublicSnapshot(sessionId?: string): SwarmPublicSnapshot {
    const activeRuns: SwarmRunPublicSummary[] = [];
    for (const run of this.runs.values()) {
      if (sessionId && run.sessionId !== sessionId) continue;
      if (run.status === 'running') activeRuns.push(this.summarizeRun(run));
    }
    const recentRuns = sessionId
      ? this.recentRuns.filter((r) => r.sessionId === sessionId)
      : [...this.recentRuns];
    return { activeRuns, recentRuns };
  }

  dispose(): void {
    for (const run of this.runs.values()) {
      if (run.status === 'running') {
        this.finishRun(run, 'stopped', 'hub_disposed');
      }
    }
  }

  private requireRun(runId: string): InternalSwarmRun {
    const run = this.runs.get(runId);
    if (!run) {
      throw new SwarmError('SWARM_NOT_FOUND', `Swarm run "${runId}" not found.`, { status: 404 });
    }
    return run;
  }

  private pump(run: InternalSwarmRun): void {
    if (run.status !== 'running') return;
    let workingCount = 0;
    for (const m of run.members.values()) {
      if (m.status === 'working') workingCount += 1;
    }

    for (const memberName of [...run.pendingWakeups]) {
      if (workingCount >= run.policy.maxParallel) break;
      const member = run.members.get(memberName);
      if (!member || member.status !== 'waiting') {
        run.pendingWakeups.delete(memberName);
        continue;
      }
      run.pendingWakeups.delete(memberName);
      workingCount += 1;
      void this.runMemberTurn(run, member);
    }
  }

  private async runMemberTurn(run: InternalSwarmRun, member: SwarmMemberState): Promise<void> {
    if (run.status !== 'running' || member.status === 'killed') return;
    const controller = new AbortController();
    run.controllers.set(member.name, controller);
    member.status = 'working';
    member.turns += 1;
    member.updatedAt = this.now();
    member.currentActivity = `Working (turn ${member.turns})...`;
    const deltaText = run.board.formatDeltaForMember(member.name, member.lastSeenSeq);
    member.lastSeenSeq = run.board.latestSeq;
    this.notifyChange();

    const prompt = [
      `You are Swarm member "@${member.name}" (role: ${member.role}) in Swarm "${run.title}".`,
      `Goal: ${run.goal}`,
      `Your assignment: ${member.brief}`,
      member.readOnly
        ? 'Mode: READ-ONLY. Do not modify workspace files.'
        : `Write scope: ${effectiveWriteScopes(member).join(', ')}. Stay strictly within your write scope.`,
      'Use swarm_post to coordinate with peers via @name or report completion with kind="done".',
      deltaText ? `\n${deltaText}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    try {
      const result = await this.options.executeMember({
        runId: run.runId,
        sessionId: run.sessionId,
        cwd: run.cwd,
        member,
        prompt,
        signal: controller.signal,
        postMessage: (msgInput) =>
          this.postMessage(run.runId, { ...msgInput, from: member.name }),
        readMessages: (sinceSeq, limit) => this.readMessages(run.runId, sinceSeq, limit),
        ...(run.policy.allowWorkerSpawn && member.depth === 0
          ? {
              spawnHelper: (helperSpec: SwarmMemberSpec) =>
                this.addMember(run.runId, helperSpec, member.name),
            }
          : {}),
      });

      if (run.status !== 'running' || (member.status as string) === 'killed') return;
      if (result.sessionId) member.sessionId = result.sessionId;
      if (result.provider) member.provider = result.provider;
      member.updatedAt = this.now();

      const summary = String(result.text || '').trim();
      if ((member.status as string) === 'working') {
        // If worker didn't explicitly post kind="done" or "blocker", record its reply as update/done.
        if (summary && run.board.count < run.policy.maxMessages) {
          try {
            run.board.append({
              from: member.name,
              to: ['coordinator'],
              kind: 'done',
              text: summary.slice(0, 1200),
              artifacts: result.modifiedFiles,
            });
          } catch {
            /* board budget reached */
          }
        }
        member.status = 'done';
        member.currentActivity = summary ? summary.slice(0, 96) : 'Completed';
        this.cascadeKillHelpers(run, member.name, 'parent_done');
      }
    } catch (err) {
      if (run.status !== 'running' || (member.status as string) === 'killed') return;
      const msg = err instanceof Error ? err.message : String(err);
      member.status = 'blocked';
      member.error = msg.slice(0, 240);
      member.currentActivity = `Blocked: ${member.error.slice(0, 80)}`;
      member.updatedAt = this.now();
      try {
        run.board.append({
          from: member.name,
          to: ['coordinator'],
          kind: 'blocker',
          text: member.error,
        });
      } catch {
        /* ignore if message limit hit */
      }
    } finally {
      run.controllers.delete(member.name);
      run.updatedAt = this.now();
      this.notifyChange();
      if (run.status === 'running') {
        this.pump(run);
        this.checkCompletion(run);
      }
    }
  }

  private cascadeKillHelpers(run: InternalSwarmRun, parentName: string, reason: string): void {
    const parent = run.members.get(parentName);
    if (!parent) return;
    for (const helperName of parent.spawnedHelpers) {
      const helper = run.members.get(helperName);
      if (!helper || helper.status === 'done' || helper.status === 'killed') continue;
      helper.status = 'killed';
      helper.currentActivity = `Stopped (${reason})`;
      helper.updatedAt = this.now();
      run.pendingWakeups.delete(helperName);
      run.controllers.get(helperName)?.abort();
      run.controllers.delete(helperName);
    }
  }

  private checkCompletion(run: InternalSwarmRun): void {
    if (run.status !== 'running') return;
    if (run.members.size === 0) return;
    if (run.pendingWakeups.size > 0) return;
    for (const m of run.members.values()) {
      if (m.status === 'working' || m.status === 'waiting') return;
    }
    const anyBlocked = [...run.members.values()].some((m) => m.status === 'blocked');
    this.finishRun(run, anyBlocked ? 'failed' : 'completed');
  }

  private finishRun(run: InternalSwarmRun, status: SwarmRunStatus, reason?: string): void {
    if (run.status !== 'running') return;
    run.status = status;
    run.endedAt = this.now();
    run.updatedAt = run.endedAt;
    if (reason) run.stopReason = reason;
    if (run.timeoutTimer) {
      clearTimeout(run.timeoutTimer);
      run.timeoutTimer = undefined;
    }
    run.pendingWakeups.clear();
    for (const [name, ctrl] of run.controllers) {
      ctrl.abort();
      const m = run.members.get(name);
      if (m && (m.status === 'working' || m.status === 'waiting')) {
        m.status = 'killed';
        m.currentActivity = reason ? `Stopped (${reason})` : 'Stopped';
        m.updatedAt = run.endedAt;
      }
    }
    run.controllers.clear();
    for (const m of run.members.values()) {
      if (m.status === 'waiting') {
        m.status = 'killed';
        m.currentActivity = reason ? `Stopped (${reason})` : 'Stopped';
        m.updatedAt = run.endedAt;
      }
    }

    const summary = this.summarizeRun(run);
    this.recentRuns.unshift(summary);
    if (this.recentRuns.length > MAX_RECENT_RUNS) {
      this.recentRuns.length = MAX_RECENT_RUNS;
    }
    this.runs.delete(run.runId);
    for (const waiter of run.waiters) waiter();
    run.waiters.clear();
    this.notifyChange();
  }

  private notifyChange(): void {
    for (const run of this.runs.values()) {
      for (const waiter of run.waiters) waiter();
    }
    try {
      this.options.onChange?.();
    } catch {
      /* isolated */
    }
  }

  private summarizeMember(m: SwarmMemberState): SwarmMemberPublicSummary {
    return {
      name: m.name,
      role: m.role,
      ...(m.provider ? { provider: m.provider } : {}),
      tier: m.tier,
      depth: m.depth,
      ...(m.parentName ? { parentName: m.parentName } : {}),
      readOnly: m.readOnly,
      writeDomain: m.writeDomain,
      allowedPaths: [...m.allowedPaths],
      status: m.status,
      currentActivity: m.currentActivity,
      turns: m.turns,
      updatedAt: m.updatedAt,
      ...(m.error ? { error: m.error } : {}),
    };
  }

  private summarizeRun(run: InternalSwarmRun): SwarmRunPublicSummary {
    return {
      runId: run.runId,
      sessionId: run.sessionId,
      title: run.title,
      goal: run.goal,
      status: run.status,
      policy: { ...run.policy },
      messageCount: run.board.count,
      maxMessages: run.policy.maxMessages,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
      ...(run.stopReason ? { stopReason: run.stopReason } : {}),
      members: [...run.members.values()].map((m) => this.summarizeMember(m)),
      recentMessages: run.board.getRecent(12),
    };
  }
}
