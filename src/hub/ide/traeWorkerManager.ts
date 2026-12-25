import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  TRAE_BRIDGE_HOST,
  TRAE_DEFAULT_CDP_PORT,
  TRAE_DEFAULT_MCP_PORT,
  TraeMcpConfigTemplate,
  TraeProgressUpdate,
  TraeSelfCheckResult,
  TraeSelectorsStatus,
  TraeTaskSubmission,
  TraeWorkerConfig,
  TraeWorkerConfigPatch,
  TraeWorkerError,
  TRAE_LIFECYCLE_MODES,
  TraeWorkerPublicStatus,
  TraeWorkerRunInput,
  TraeWorkerRunResult,
  TraeLifecycleSettings,
  buildTraeMcpConfigTemplate,
  maskTraeToken,
  resolveTraeLifecycleSettings,
} from './types';
import {
  TraeSelectorStore,
  loadOrCreateTraeWorkerConfig,
  resolveSelectorsPath,
  rotateTraeWorkerTokenInFile,
  updateTraeWorkerConfigFile,
} from './config';
import {
  PendingTraeTask,
  TraeBridgeServer,
  TRAE_MCP_TOOLS,
} from './traeBridgeServer';
import {
  TraeCdpDriver,
  TraeCdpSession,
  TraeCdpTarget,
  detectTraeLimitKind,
} from './traeCdpDriver';
import {
  buildTraeOffscreenArgs,
  buildTraeProfileArgs,
  defaultTraeSlimProfilePaths,
  prepareTraeSlimProfile,
} from './traeSlimProfile';

export interface TraeWorkerManagerOptions {
  hubDir: string;
  configOverrides?: Partial<TraeWorkerConfig>;
  nudgeAfterMs?: number;
  secondTimeoutMs?: number;
  monitorIntervalMs?: number;
  requestTimeoutMs?: number;
  cooldownSec?: number;
  quotaCooldownSec?: number;
  fetchImpl?: typeof fetch;
  webSocketImpl?: new (url: string, protocols?: string | string[]) => any;
  spawnImpl?: typeof nodeSpawn;
  now?: () => number;
  coldStartTimeoutMs?: number;
  coldStartPollMs?: number;
  idleKillGraceMs?: number;
  killProcessTreeImpl?: (pid: number, force: boolean) => void | Promise<void>;
  processEnv?: NodeJS.ProcessEnv;
  onStatusChange?: (status: TraeWorkerPublicStatus) => void;
  onCooldown?: (info: {
    until: string;
    reason: string;
    retryAfterSec: number;
    taskId?: string;
  }) => void;
}

interface QueuedEntry {
  input: TraeWorkerRunInput;
  started: boolean;
  settled: boolean;
  resolve: (result: TraeWorkerRunResult) => void;
  reject: (error: unknown) => void;
  cleanupAbort: () => void;
}

interface ActiveTaskState {
  taskId: string;
  providerId: string;
  modelId: string;
  startedAt: number;
  stage: string;
  note?: string;
  input: TraeWorkerRunInput;
  pending: PendingTraeTask | null;
}

interface InternalCooldown {
  untilMs: number;
  reason: string;
  retryAfterSec: number;
}

type TraeLastIdleKill = { at: string; pid: number | null; reason?: string };
type TraeLastColdStart = { at: string; pid: number | null };
type TraeLifecyclePublicFields = TraeLifecycleSettings & {
  profileSeedDir?: string;
  effectiveProfileDir?: string;
  effectiveExtensionsDir?: string;
  managedPid: number | null;
  idleDeadlineAt: string | null;
  lastIdleKill: TraeLastIdleKill | null;
  lastColdStart: TraeLastColdStart | null;
};

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function safeDecodeUri(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function abortError(message = 'TRAE IDE task aborted'): TraeWorkerError {
  return new TraeWorkerError('ABORTED', message, { status: 499 });
}

function waitDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, Math.max(0, ms));
    signal?.addEventListener('abort', finish, { once: true });
  });
}

export function formatTraeSubmissionText(sub: TraeTaskSubmission): string {
  const lines: string[] = [
    `TRAE IDE subagent ${sub.status}`,
    `Summary: ${sub.summary}`,
  ];
  if (sub.changed_files.length) {
    lines.push(`Changed files:\n${sub.changed_files.map((file) => `- ${file}`).join('\n')}`);
  }
  if (sub.verification.trim()) lines.push(`Verification: ${sub.verification}`);
  if (sub.error_detail.trim()) lines.push(`Error detail: ${sub.error_detail}`);
  return lines.join('\n');
}

/**
 * REQ-056 — TRAE IDE Worker manager: single-flight mutex, FIFO queue, MCP
 * callback bridge lifecycle, nudge/second-timeout partial fallback, cooldown
 * circuit breaker, config/token/selectors management and launch/self-check.
 */
export class TraeWorkerManager {
  readonly hubDir: string;
  private readonly options: TraeWorkerManagerOptions;
  private config: TraeWorkerConfig;
  private selectorsStore: TraeSelectorStore;
  private bridge: TraeBridgeServer | null = null;
  private driver: TraeCdpDriver | null = null;
  private bridgeError: string | null = null;
  private readonly queue: QueuedEntry[] = [];
  private active: ActiveTaskState | null = null;
  private pumping = false;
  private stopped = false;
  private cooldown: InternalCooldown | null = null;
  private timeoutStreak = 0;
  private lastError: string | null = null;
  private lastSubmission: TraeWorkerPublicStatus['lastSubmission'] = null;
  private lastLaunch: TraeWorkerPublicStatus['lastLaunch'] = null;
  private lastSelfCheck: TraeSelfCheckResult | null = null;
  private started = false;
  private managedPid: number | null = null;
  private coldStarting: Promise<void> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private idleDeadlineAt: number | null = null;
  private lastIdleKill: TraeLastIdleKill | null = null;
  private lastColdStart: TraeLastColdStart | null = null;

  private readonly nudgeAfterMs: number;
  private readonly secondTimeoutMs: number;
  private readonly monitorIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly cooldownSec: number;
  private readonly quotaCooldownSec: number;
  readonly coldStartTimeoutMs: number;
  readonly coldStartPollMs: number;
  readonly idleKillGraceMs: number;

  constructor(options: TraeWorkerManagerOptions) {
    this.hubDir = options.hubDir;
    this.options = options;
    const loaded = loadOrCreateTraeWorkerConfig(options.hubDir);
    this.config = { ...loaded.config };
    const overrides = options.configOverrides ?? {};
    if (overrides.exePath !== undefined) this.config.exePath = String(overrides.exePath).trim();
    if (overrides.cdpPort !== undefined) {
      const p = Number(overrides.cdpPort);
      if (Number.isInteger(p) && p >= 1 && p <= 65535) this.config.cdpPort = p;
    }
    if (overrides.mcpPort !== undefined) {
      const p = Number(overrides.mcpPort);
      if (Number.isInteger(p) && p >= 0 && p <= 65535) this.config.mcpPort = p;
    }
    if (overrides.selectorsPath !== undefined && String(overrides.selectorsPath).trim()) {
      this.config.selectorsPath = resolveSelectorsPath(options.hubDir, String(overrides.selectorsPath));
    }
    if (overrides.lightweightMode !== undefined) {
      this.config.lightweightMode = Boolean(overrides.lightweightMode);
    }
    if (overrides.userDataDir !== undefined) {
      const dir = String(overrides.userDataDir).trim();
      if (dir) this.config.userDataDir = dir;
      else delete this.config.userDataDir;
    }
    if (overrides.extensionsDir !== undefined) {
      const dir = String(overrides.extensionsDir).trim();
      if (dir) this.config.extensionsDir = dir;
      else delete this.config.extensionsDir;
    }
    if (overrides.localToken !== undefined && String(overrides.localToken).trim().length >= 16) {
      this.config.localToken = String(overrides.localToken).trim();
    }
    // REQ-058 lifecycle/slim overrides: invalid values are ignored (never throw).
    if (
      typeof overrides.lifecycleMode === 'string' &&
      (TRAE_LIFECYCLE_MODES as ReadonlyArray<string>).includes(overrides.lifecycleMode)
    ) {
      this.config.lifecycleMode = overrides.lifecycleMode;
    }
    if (overrides.idleTtlMs !== undefined) {
      const ttl = Number(overrides.idleTtlMs);
      if (Number.isFinite(ttl)) {
        this.config.idleTtlMs = resolveTraeLifecycleSettings({ idleTtlMs: ttl }).idleTtlMs;
      }
    }
    if (typeof overrides.offscreenWindow === 'boolean') {
      this.config.offscreenWindow = overrides.offscreenWindow;
    }
    if (typeof overrides.slimProfile === 'boolean') {
      this.config.slimProfile = overrides.slimProfile;
    }
    if (overrides.profileSeedDir !== undefined) {
      const dir = String(overrides.profileSeedDir).trim();
      if (dir) this.config.profileSeedDir = dir;
      else delete this.config.profileSeedDir;
    }
    this.selectorsStore = new TraeSelectorStore(this.config.selectorsPath);
    // Initialize default selectors file + hot-reload state early.
    this.selectorsStore.getStatus();
    this.nudgeAfterMs = Math.max(0, options.nudgeAfterMs ?? 15_000);
    this.secondTimeoutMs = Math.max(0, options.secondTimeoutMs ?? 15_000);
    this.monitorIntervalMs = Math.max(1, options.monitorIntervalMs ?? 500);
    this.requestTimeoutMs = Math.max(1, options.requestTimeoutMs ?? 15 * 60_000);
    this.cooldownSec = Math.max(1, options.cooldownSec ?? 120);
    this.quotaCooldownSec = Math.max(1, options.quotaCooldownSec ?? 600);
    this.coldStartTimeoutMs = Math.max(0, options.coldStartTimeoutMs ?? 30_000);
    this.coldStartPollMs = Math.max(1, options.coldStartPollMs ?? 500);
    this.idleKillGraceMs = Math.max(0, options.idleKillGraceMs ?? 3_000);
  }

  private lifecycleSettings(): TraeLifecycleSettings {
    return resolveTraeLifecycleSettings(this.config);
  }

  /** Effective profile/extensions dirs, mirroring what launch args use. */
  private effectiveDirs(): { profileDir?: string; extensionsDir?: string } {
    const settings = this.lifecycleSettings();
    const explicitProfile = this.config.userDataDir?.trim() || undefined;
    const explicitExt = this.config.extensionsDir?.trim() || undefined;
    if (settings.slimProfile) {
      const defaults = defaultTraeSlimProfilePaths(this.hubDir);
      return {
        profileDir: explicitProfile ? path.resolve(this.hubDir, explicitProfile) : defaults.profileDir,
        extensionsDir: explicitExt ? path.resolve(this.hubDir, explicitExt) : defaults.extensionsDir,
      };
    }
    return {
      ...(explicitProfile ? { profileDir: explicitProfile } : {}),
      ...(explicitExt ? { extensionsDir: explicitExt } : {}),
    };
  }

  private lifecyclePublicFields(): TraeLifecyclePublicFields {
    const settings = this.lifecycleSettings();
    const dirs = this.effectiveDirs();
    return {
      lifecycleMode: settings.lifecycleMode,
      idleTtlMs: settings.idleTtlMs,
      offscreenWindow: settings.offscreenWindow,
      slimProfile: settings.slimProfile,
      ...(this.config.profileSeedDir ? { profileSeedDir: this.config.profileSeedDir } : {}),
      ...(dirs.profileDir ? { effectiveProfileDir: dirs.profileDir } : {}),
      ...(dirs.extensionsDir ? { effectiveExtensionsDir: dirs.extensionsDir } : {}),
      managedPid: this.managedPid,
      idleDeadlineAt: this.idleDeadlineAt !== null ? iso(this.idleDeadlineAt) : null,
      lastIdleKill: this.lastIdleKill ? { ...this.lastIdleKill } : null,
      lastColdStart: this.lastColdStart ? { ...this.lastColdStart } : null,
    };
  }

  /** Launch argv: CDP base + lightweight + offscreen + profile + optional workspace. */
  private buildLaunchArgs(workspacePath?: string): string[] {
    const settings = this.lifecycleSettings();
    const args = [
      `--remote-debugging-port=${this.config.cdpPort || TRAE_DEFAULT_CDP_PORT}`,
      '--remote-debugging-address=127.0.0.1',
      '--remote-allow-origins=*',
    ];
    if (this.config.lightweightMode) {
      args.push('--disable-gpu', '--js-flags="--max-old-space-size=512"');
    }
    args.push(...buildTraeOffscreenArgs(settings.offscreenWindow));
    const prepared = prepareTraeSlimProfile({
      hubDir: this.hubDir,
      config: this.config,
      env: this.options.processEnv,
    });
    args.push(...buildTraeProfileArgs(prepared, this.config));
    const workspace = typeof workspacePath === 'string' ? workspacePath.trim() : '';
    if (workspace) args.push(workspace);
    return args;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  private ensureDriver(): TraeCdpDriver {
    if (!this.driver) {
      this.driver = new TraeCdpDriver({
        cdpPort: this.config.cdpPort,
        getSelectors: () => this.selectorsStore.getForTargeting(),
        fetchImpl: this.fetchImpl,
        ...(this.options.webSocketImpl ? { webSocketImpl: this.options.webSocketImpl } : {}),
        now: () => this.now(),
      });
    }
    return this.driver;
  }

  effectiveMcpPort(): number {
    if (this.bridge?.isListening()) return this.bridge.getPort();
    return this.config.mcpPort || TRAE_DEFAULT_MCP_PORT;
  }

  bridgeUrl(): string {
    return `http://${TRAE_BRIDGE_HOST}:${this.effectiveMcpPort()}/mcp`;
  }

  cdpUrl(): string {
    return `http://${TRAE_BRIDGE_HOST}:${this.config.cdpPort}`;
  }

  async start(): Promise<boolean> {
    this.stopped = false;
    this.started = true;
    await this.startBridge();
    this.emitStatusChange();
    return Boolean(this.bridge?.isListening());
  }

  private async startBridge(): Promise<void> {
    if (this.bridge?.isListening()) return;
    const server = new TraeBridgeServer({
      port: this.config.mcpPort,
      host: TRAE_BRIDGE_HOST,
      getToken: () => this.config.localToken,
      now: () => this.now(),
      onProgress: (pending, update) => this.handleBridgeProgress(pending, update),
      onSubmit: (submission, pending) => this.handleBridgeSubmission(submission, pending),
    });
    try {
      await server.start();
      this.bridge = server;
      this.bridgeError = null;
    } catch (error) {
      this.bridge = null;
      const detail = error instanceof Error ? error.message : String(error);
      this.bridgeError = `Failed to listen on ${TRAE_BRIDGE_HOST}:${this.config.mcpPort}: ${detail}`;
    }
    this.emitStatusChange();
  }

  private async stopBridge(abortPending: boolean): Promise<void> {
    const server = this.bridge;
    this.bridge = null;
    if (!server) return;
    if (abortPending) {
      for (const taskId of [...this.pendingIds()]) {
        server.cancelPending(taskId, abortError());
      }
    }
    await server.stop();
  }

  private pendingIds(): string[] {
    return this.active?.pending ? [this.active.pending.taskId] : [];
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearIdleTimer();
    if (this.managedPid !== null) await this.terminateManagedTrae('stop').catch(() => {});
    for (const entry of [...this.queue]) {
      if (!entry.settled) {
        entry.settled = true;
        entry.cleanupAbort();
        entry.reject(abortError('TRAE worker manager stopped'));
      }
    }
    this.queue.length = 0;
    const active = this.active;
    if (active?.pending && this.bridge) {
      this.bridge.cancelPending(active.taskId, abortError('TRAE worker manager stopped'));
    }
    await this.stopBridge(true);
    this.active = null;
    this.started = false;
    this.bridgeError = null;
    this.emitStatusChange();
  }

  private handleBridgeProgress(
    pending: PendingTraeTask,
    update: { stage: string; note?: string },
  ): void {
    if (!this.active || this.active.taskId !== pending.taskId) return;
    this.active.stage = update.stage;
    this.active.note = update.note;
    try {
      this.active.input.onProgress?.({
        taskId: pending.taskId,
        stage: update.stage,
        ...(update.note !== undefined ? { note: update.note } : {}),
      });
    } catch {
      /* progress listener must not throw into MCP path */
    }
    this.emitStatusChange();
  }

  private handleBridgeSubmission(submission: TraeTaskSubmission, pending: PendingTraeTask): void {
    if (this.active && this.active.taskId === pending.taskId) {
      this.active.stage = 'submitted';
    }
  }

  private registerAbort(entry: QueuedEntry): void {
    const signal = entry.input.signal;
    if (!signal) {
      entry.cleanupAbort = () => undefined;
      return;
    }
    const onAbort = () => {
      if (entry.settled) return;
      if (!entry.started) {
        entry.settled = true;
        entry.cleanupAbort();
        entry.reject(abortError());
        return;
      }
      // Active execution: cancelling the pending bridge promise rejects the race.
      if (this.active?.taskId === entry.input.taskId && this.bridge) {
        this.bridge.cancelPending(entry.input.taskId, abortError());
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
    if (signal.aborted) onAbort();
  }

  runTask(input: TraeWorkerRunInput): Promise<TraeWorkerRunResult> {
    if (this.stopped) {
      return Promise.reject(abortError('TRAE worker manager is stopped'));
    }
    if (input.signal?.aborted) {
      return Promise.reject(abortError());
    }
    return new Promise<TraeWorkerRunResult>((resolve, reject) => {
      const entry: QueuedEntry = {
        input,
        started: false,
        settled: false,
        resolve: (result) => {
          if (entry.settled) return;
          entry.settled = true;
          entry.cleanupAbort();
          resolve(result);
        },
        reject: (error) => {
          if (entry.settled) return;
          entry.settled = true;
          entry.cleanupAbort();
          reject(error);
        },
        cleanupAbort: () => undefined,
      };
      this.registerAbort(entry);
      if (entry.settled) return;
      this.queue.push(entry);
      this.emitStatusChange();
      void this.pump();
    });
  }

  private cooldownError(): TraeWorkerError {
    const cd = this.cooldown;
    const remainingMs = cd ? Math.max(0, cd.untilMs - this.now()) : 0;
    const retryAfterSec = Math.max(1, Math.ceil(remainingMs / 1000));
    return new TraeWorkerError(
      'COOLDOWN',
      `TRAE IDE worker is cooling down (${cd?.reason || 'cooldown'}) until ${cd ? iso(cd.untilMs) : 'soon'}`,
      {
        status: 429,
        retryAfterSec,
        errorCategory: 'rate_limit',
        details: {
          cooldown_until: cd ? iso(cd.untilMs) : null,
          cooldown_reason: cd?.reason,
        },
      },
    );
  }

  private isCoolingDownInternal(): boolean {
    if (!this.cooldown) return false;
    if (this.cooldown.untilMs <= this.now()) {
      this.cooldown = null;
      return false;
    }
    return true;
  }

  isCoolingDown(): boolean {
    return this.isCoolingDownInternal();
  }

  private setCooldown(
    retryAfterSec: number,
    reason: string,
    taskId?: string,
  ): void {
    const sec = Math.max(1, Math.round(retryAfterSec));
    const untilMs = this.now() + sec * 1000;
    this.cooldown = { untilMs, reason, retryAfterSec: sec };
    this.clearIdleTimer();
    if (this.managedPid !== null) void this.terminateManagedTrae('cooldown').catch(() => {});
    try {
      this.options.onCooldown?.({
        until: iso(untilMs),
        reason,
        retryAfterSec: sec,
        ...(taskId ? { taskId } : {}),
      });
    } catch {
      /* runtime cooldown hook must not break worker */
    }
    this.emitStatusChange();
  }

  clearCooldown(): TraeWorkerPublicStatus {
    this.cooldown = null;
    this.timeoutStreak = 0;
    this.emitStatusChange();
    return this.getPublicStatus();
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.stopped) {
        const entry = this.queue.shift();
        if (!entry) break;
        if (entry.settled || entry.input.signal?.aborted) {
          if (!entry.settled) entry.reject(abortError());
          continue;
        }
        if (this.isCoolingDownInternal()) {
          entry.reject(this.cooldownError());
          continue;
        }
        entry.started = true;
        const activeState: ActiveTaskState = {
          taskId: entry.input.taskId,
          providerId: entry.input.providerId,
          modelId: entry.input.modelId,
          startedAt: this.now(),
          stage: 'starting',
          input: entry.input,
          pending: null,
        };
        this.active = activeState;
        this.emitStatusChange();
        try {
          const result = await this.executeTask(entry, activeState);
          entry.resolve(result);
        } catch (error) {
          entry.reject(error);
        } finally {
          if (this.active === activeState) this.active = null;
          this.emitStatusChange();
        }
      }
    } finally {
      this.pumping = false;
    }
    if (!this.stopped && this.queue.length > 0) {
      void this.pump();
    } else if (!this.stopped) {
      this.scheduleIdleReaper();
    }
  }

  private async executeTask(
    entry: QueuedEntry,
    activeState: ActiveTaskState,
  ): Promise<TraeWorkerRunResult> {
    const input = entry.input;
    const taskId = input.taskId;
    if (this.isCoolingDownInternal()) throw this.cooldownError();
    const bridge = this.bridge;
    if (!bridge || !bridge.isListening()) {
      throw new TraeWorkerError(
        'BRIDGE_UNAVAILABLE',
        this.bridgeError || 'TRAE MCP callback bridge is not listening',
        { status: 503 },
      );
    }
    // Validate selectors before reserving a pending task.
    this.selectorsStore.getForDispatch();
    const driver = this.ensureDriver();
    const pending = bridge.registerPendingTask(taskId, {
      providerId: input.providerId,
      modelId: input.modelId,
    });
    activeState.pending = pending;
    let session: TraeCdpSession | null = null;
    const stopMonitor = new AbortController();
    let settled = false;
    const startedAt = this.now();
    const timeoutMs = Math.max(
      1,
      input.timeoutMs && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? Math.min(this.requestTimeoutMs, input.timeoutMs)
        : this.requestTimeoutMs,
    );
    try {
      try {
        session = await driver.openSession(input.workspacePath);
      } catch (openError) {
        if (
          this.lifecycleSettings().lifecycleMode !== 'on_demand' ||
          !this.config.exePath.trim() ||
          !this.isColdStartCandidate(openError)
        ) {
          throw openError;
        }
        activeState.stage = 'cold_starting';
        this.emitStatusChange();
        await this.coldStartTraeForWorkspace(input.workspacePath, input.signal);
        if (input.signal?.aborted) throw abortError();
        activeState.stage = 'starting';
        this.emitStatusChange();
        session = await driver.openSession(input.workspacePath);
      }
      if (input.signal?.aborted) throw abortError();
      activeState.stage = 'dispatching';
      this.emitStatusChange();
      await session.dispatch({
        taskId,
        workspacePath: input.workspacePath,
        allowedFiles: input.allowedFiles,
        prompt: input.prompt,
      });
      activeState.stage = 'waiting_callback';
      this.emitStatusChange();

      const submissionPromise = pending.promise.then((submission) => ({
        kind: 'submission' as const,
        submission,
      }));
      const monitorPromise = this.monitorUntilOutcome(
        session,
        pending,
        activeState,
        startedAt,
        timeoutMs,
        stopMonitor.signal,
      );
      let outcome:
        | { kind: 'submission'; submission: TraeTaskSubmission }
        | {
            kind: 'partial';
            scrapedReply: string;
            summary: string;
            nudgeSent: boolean;
          };
      try {
        outcome = await Promise.race([submissionPromise, monitorPromise]);
      } finally {
        stopMonitor.abort();
      }
      if (!outcome) throw abortError();
      if (input.signal?.aborted) throw abortError();

      if (outcome.kind === 'partial') {
        this.timeoutStreak += 1;
        this.lastError = outcome.summary;
        const now = this.now();
        const partialSubmission: TraeTaskSubmission = {
          task_id: taskId,
          status: 'partial',
          summary: outcome.summary,
          changed_files: [],
          verification: '',
          error_detail: 'CALLBACK_TIMEOUT',
        };
        this.lastSubmission = {
          taskId,
          status: 'partial',
          summary: partialSubmission.summary,
          changedFiles: [],
          verification: '',
          errorDetail: 'CALLBACK_TIMEOUT',
          submittedAt: iso(now),
        };
        if (this.timeoutStreak >= 2) {
          this.setCooldown(this.cooldownSec, 'timeout_streak', taskId);
        }
        this.emitStatusChange();
        const text =
          `TRAE IDE subagent partial (submit_result callback timed out after nudge)\n` +
          `Summary: ${outcome.summary}\n` +
          `Scraped last reply:\n${outcome.scrapedReply || '(empty)'}`;
        return {
          taskId,
          status: 'partial',
          text,
          summary: outcome.summary,
          changedFiles: [],
          verification: '',
          errorDetail: 'CALLBACK_TIMEOUT',
          nudgeSent: outcome.nudgeSent,
          callbackTimedOut: true,
          scrapedReply: outcome.scrapedReply,
          submittedAt: now,
        };
      }

      const submission = outcome.submission;
      const now = this.now();
      this.timeoutStreak = 0;
      this.lastSubmission = {
        taskId,
        status: submission.status,
        summary: submission.summary,
        changedFiles: [...submission.changed_files],
        verification: submission.verification,
        errorDetail: submission.error_detail,
        submittedAt: iso(now),
      };
      if (submission.status === 'failed' || submission.status === 'blocked') {
        const msg =
          `TRAE ${submission.status}: ${submission.summary}` +
          (submission.error_detail ? ` — ${submission.error_detail}` : '');
        this.lastError = msg;
        this.emitStatusChange();
        throw new TraeWorkerError(
          submission.status === 'failed' ? 'TASK_FAILED' : 'TASK_BLOCKED',
          msg,
          {
            status: 502,
            errorCategory: 'task_failed',
            details: {
              submission_status: submission.status,
              summary: submission.summary,
              changed_files: submission.changed_files,
              verification: submission.verification,
              error_detail: submission.error_detail,
            },
          },
        );
      }
      this.lastError = null;
      this.emitStatusChange();
      return {
        taskId,
        status: submission.status,
        text: formatTraeSubmissionText(submission),
        summary: submission.summary,
        changedFiles: [...submission.changed_files],
        verification: submission.verification,
        errorDetail: submission.error_detail,
        nudgeSent: false,
        callbackTimedOut: false,
        submittedAt: now,
      };
    } catch (error) {
      if (error instanceof TraeWorkerError) {
        this.lastError = error.message;
      } else {
        this.lastError = error instanceof Error ? error.message : String(error);
      }
      const wrapped =
        error instanceof TraeWorkerError
          ? error
          : new TraeWorkerError(
              'DISPATCH_FAILED',
              error instanceof Error ? error.message : String(error),
              { status: 502 },
            );
      if (activeState.pending && this.bridge?.getPending(taskId)) {
        this.bridge.expirePending(taskId, wrapped.code);
      }
      this.emitStatusChange();
      throw wrapped;
    } finally {
      settled = true;
      stopMonitor.abort();
      void settled;
      if (activeState.pending) this.bridge?.expirePending(taskId, 'task_finished');
      try {
        session?.close();
      } catch {
        /* ignore */
      }
    }
  }

  private async monitorUntilOutcome(
    session: TraeCdpSession,
    pending: PendingTraeTask,
    activeState: ActiveTaskState,
    startedAt: number,
    overallTimeoutMs: number,
    monitorSignal: AbortSignal,
  ): Promise<{
    kind: 'partial';
    scrapedReply: string;
    summary: string;
    nudgeSent: boolean;
  } | null> {
    let missingSince: number | null = null;
    let nudged = false;
    let nudgedAt: number | null = null;
    let nudgeSent = false;
    let scrapeTick = 0;
    while (!monitorSignal.aborted) {
      await waitDelay(this.monitorIntervalMs, monitorSignal);
      if (monitorSignal.aborted) return null;
      if (this.stopped) throw abortError('TRAE worker manager stopped');
      const now = this.now();
      const signal = activeState.input.signal;
      if (signal?.aborted) {
        throw abortError();
      }
      if (now - startedAt >= overallTimeoutMs) {
        this.timeoutStreak += 1;
        if (this.timeoutStreak >= 2) {
          this.setCooldown(this.cooldownSec, 'timeout_streak', pending.taskId);
        }
        throw new TraeWorkerError(
          'TIMEOUT',
          `TRAE IDE task ${pending.taskId} exceeded overall timeout (${overallTimeoutMs}ms)`,
          {
            status: 504,
            errorCategory: 'timeout',
            retryAfterSec: this.cooldownSec,
          },
        );
      }

      let stopPresent = false;
      try {
        stopPresent = await session.hasStopButton();
      } catch (error) {
        if (monitorSignal.aborted) return null;
        throw error;
      }
      if (monitorSignal.aborted) return null;

      scrapeTick += 1;
      const shouldScrapePage = !stopPresent || scrapeTick === 1 || scrapeTick % 5 === 0;
      let pageText = '';
      if (shouldScrapePage) {
        try {
          pageText = await session.readSanitizedPageText();
        } catch (error) {
          if (monitorSignal.aborted) return null;
          // Page text scrape is best-effort; keyword detection retries next tick.
          pageText = '';
        }
      }
      const limitKind = detectTraeLimitKind(pageText);
      if (limitKind) {
        const seconds = limitKind === 'quota_exhausted' ? this.quotaCooldownSec : this.cooldownSec;
        this.setCooldown(seconds, limitKind, pending.taskId);
        throw new TraeWorkerError(
          limitKind === 'quota_exhausted' ? 'QUOTA_EXHAUSTED' : 'RATE_LIMITED',
          `TRAE page reported ${limitKind}; cooling down for ${seconds}s`,
          {
            status: 429,
            retryAfterSec: seconds,
            errorCategory: limitKind === 'quota_exhausted' ? 'quota_exhausted' : 'rate_limit',
          },
        );
      }

      const lastBeat = pending.lastHeartbeatAt;
      if (stopPresent) {
        missingSince = null;
        nudged = false;
        nudgedAt = null;
      } else {
        if (missingSince === null) missingSince = now;
        if (!nudged) {
          const ref = Math.max(missingSince, lastBeat);
          if (now - ref >= this.nudgeAfterMs) {
            nudged = true;
            nudgedAt = now;
            nudgeSent = true;
            activeState.stage = 'nudged';
            this.emitStatusChange();
            try {
              await session.sendNudge(pending.taskId);
            } catch {
              /* nudge failure must not skip the second-timeout fallback */
            }
          }
        } else {
          const ref = Math.max(nudgedAt ?? now, lastBeat);
          if (now - ref >= this.secondTimeoutMs) {
            let scrapedReply = '';
            try {
              scrapedReply = await session.readLastReplyText();
            } catch {
              scrapedReply = pageText.trim().slice(-4000);
            }
            if (this.bridge?.getPending(pending.taskId)) {
              this.bridge.expirePending(pending.taskId, 'callback_timeout');
            }
            return {
              kind: 'partial',
              scrapedReply,
              summary:
                'submit_result callback was not called after nudge timeout; returned scraped partial reply.',
              nudgeSent,
            };
          }
        }
      }
    }
    return null;
  }

  getMcpConfigTemplate(): TraeMcpConfigTemplate {
    return buildTraeMcpConfigTemplate(this.effectiveMcpPort(), this.config.localToken);
  }

  getMcpConfigJson(): string {
    return JSON.stringify(this.getMcpConfigTemplate(), null, 2);
  }

  getConfigPublic(): Omit<TraeWorkerConfig, 'localToken'> & { hasLocalToken: boolean; tokenMasked: string } {
    return {
      exePath: this.config.exePath,
      cdpPort: this.config.cdpPort,
      mcpPort: this.effectiveMcpPort(),
      selectorsPath: this.config.selectorsPath,
      lightweightMode: Boolean(this.config.lightweightMode),
      ...(this.config.userDataDir ? { userDataDir: this.config.userDataDir } : {}),
      ...(this.config.extensionsDir ? { extensionsDir: this.config.extensionsDir } : {}),
      ...this.lifecyclePublicFields(),
      hasLocalToken: Boolean(this.config.localToken),
      tokenMasked: maskTraeToken(this.config.localToken),
    };
  }

  getPublicStatus(): TraeWorkerPublicStatus {
    if (this.cooldown && this.cooldown.untilMs <= this.now()) {
      this.cooldown = null;
    }
    const listening = Boolean(this.bridge?.isListening());
    const selectors: TraeSelectorsStatus = this.selectorsStore.getStatus();
    const activePending = this.active?.pending ?? null;
    const activePublic: TraeWorkerPublicStatus['activeTask'] = this.active
      ? {
          taskId: this.active.taskId,
          providerId: this.active.providerId,
          modelId: this.active.modelId,
          startedAt: iso(this.active.startedAt),
          lastHeartbeatAt: iso(activePending?.lastHeartbeatAt ?? this.active.startedAt),
          stage: this.active.stage,
          ...(activePending?.note !== undefined
            ? { note: activePending.note }
            : this.active.note !== undefined
              ? { note: this.active.note }
              : {}),
        }
      : null;
    const state: TraeWorkerPublicStatus['state'] =
      this.bridgeError && !listening
        ? 'error'
        : this.active
          ? 'running'
          : this.cooldown
            ? 'cooldown'
            : listening
              ? this.started
                ? 'idle'
                : 'stopped'
              : this.started
                ? 'error'
                : 'stopped';
    return {
      state,
      listening,
      singleFlight: true,
      bridgeUrl: this.bridgeUrl(),
      cdpUrl: this.cdpUrl(),
      host: TRAE_BRIDGE_HOST,
      exePath: this.config.exePath,
      cdpPort: this.config.cdpPort,
      mcpPort: this.effectiveMcpPort(),
      selectorsPath: this.config.selectorsPath,
      lightweightMode: Boolean(this.config.lightweightMode),
      ...(this.config.userDataDir ? { userDataDir: this.config.userDataDir } : {}),
      ...(this.config.extensionsDir ? { extensionsDir: this.config.extensionsDir } : {}),
      ...this.lifecyclePublicFields(),
      hasLocalToken: Boolean(this.config.localToken),
      tokenMasked: maskTraeToken(this.config.localToken),
      selectors,
      bridgeError: this.bridgeError,
      queueLength: this.queue.filter((entry) => !entry.settled).length,
      activeTask: activePublic,
      cooldown: this.cooldown
        ? {
            until: iso(this.cooldown.untilMs),
            reason: this.cooldown.reason,
            retryAfterSec: this.cooldown.retryAfterSec,
          }
        : null,
      timeoutStreak: this.timeoutStreak,
      lastError: this.lastError,
      lastSubmission: this.lastSubmission,
      lastLaunch: this.lastLaunch,
      lastSelfCheck: this.lastSelfCheck,
    };
  }

  private emitStatusChange(): void {
    try {
      this.options.onStatusChange?.(this.getPublicStatus());
    } catch {
      /* status change listeners must never break the worker */
    }
  }

  async updateConfig(patch: TraeWorkerConfigPatch): Promise<TraeWorkerPublicStatus> {
    const prevPort = this.effectiveMcpPort();
    const prevSelectorsPath = this.config.selectorsPath;
    const prevCdpPort = this.config.cdpPort;
    const updated = updateTraeWorkerConfigFile(this.hubDir, patch);
    this.config = { ...updated.config };
    if (this.config.selectorsPath !== prevSelectorsPath) {
      this.selectorsStore = new TraeSelectorStore(this.config.selectorsPath);
      this.selectorsStore.getStatus();
    }
    if (this.config.cdpPort !== prevCdpPort) this.driver = null;
    if (this.config.mcpPort !== prevPort || !this.bridge?.isListening()) {
      const hadActive = Boolean(this.active);
      await this.stopBridge(true);
      if (hadActive) {
        // Pending task resolves through bridge cancellation; no queue restart needed.
      }
      await this.startBridge();
    }
    this.clearIdleTimer();
    if (this.lifecycleSettings().lifecycleMode === 'on_demand') this.scheduleIdleReaper();
    this.emitStatusChange();
    return this.getPublicStatus();
  }

  rotateToken(): TraeWorkerPublicStatus {
    const next = rotateTraeWorkerTokenInFile(this.hubDir);
    this.config = { ...this.config, localToken: next.localToken };
    this.emitStatusChange();
    return this.getPublicStatus();
  }

  saveSelectors(content: string | Record<string, unknown>): {
    status: TraeWorkerPublicStatus;
    selectors: TraeSelectorsStatus;
  } {
    this.selectorsStore.writeSelectors(content as string | Record<string, unknown>);
    this.emitStatusChange();
    return { status: this.getPublicStatus(), selectors: this.selectorsStore.getStatus() };
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.idleDeadlineAt = null;
  }

  /** Default process-tree kill: taskkill on Windows, process group signal elsewhere. Never throws. */
  private async defaultKillProcessTree(pid: number, force: boolean): Promise<void> {
    if (process.platform === 'win32') {
      await new Promise<void>((resolve) => {
        try {
          const child = nodeSpawn('taskkill', ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])], {
            stdio: 'ignore',
            windowsHide: true,
          });
          child.once('error', () => resolve());
          child.once('exit', () => resolve());
          child.once('close', () => resolve());
        } catch {
          resolve();
        }
      });
      return;
    }
    const signal: NodeJS.Signals = force ? 'SIGKILL' : 'SIGTERM';
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        process.kill(pid, signal);
      } catch {
        /* already gone or not permitted */
      }
    }
  }

  /** Terminate the managed TRAE process tree: graceful, grace delay, then forced. */
  private async terminateManagedTrae(reason: string): Promise<void> {
    this.clearIdleTimer();
    const pid = this.managedPid;
    if (pid === null) return;
    this.managedPid = null;
    const kill: (p: number, force: boolean) => void | Promise<void> =
      this.options.killProcessTreeImpl ?? ((p, force) => this.defaultKillProcessTree(p, force));
    try {
      await kill(pid, false);
    } catch {
      /* ignore */
    }
    if (this.idleKillGraceMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, this.idleKillGraceMs));
    }
    let stillAlive = true;
    if (!this.options.killProcessTreeImpl) {
      try {
        process.kill(pid, 0);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === 'ESRCH') stillAlive = false;
      }
    }
    if (stillAlive) {
      try {
        await kill(pid, true);
      } catch {
        /* ignore */
      }
    }
    this.lastIdleKill = { at: iso(this.now()), pid, reason };
    this.emitStatusChange();
  }

  /** Arm the on-demand idle TTL timer when the worker is fully drained. */
  private scheduleIdleReaper(): void {
    this.clearIdleTimer();
    if (
      this.stopped ||
      this.lifecycleSettings().lifecycleMode !== 'on_demand' ||
      this.managedPid === null ||
      this.active ||
      this.queue.length > 0 ||
      this.pumping ||
      this.coldStarting
    ) {
      return;
    }
    const ttl = this.lifecycleSettings().idleTtlMs;
    this.idleDeadlineAt = this.now() + ttl;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.onIdleReaperFired();
    }, ttl);
    try {
      (this.idleTimer as { unref?: () => void }).unref?.();
    } catch {
      /* ignore */
    }
    this.emitStatusChange();
  }

  private async onIdleReaperFired(): Promise<void> {
    this.idleDeadlineAt = null;
    if (this.stopped || this.active || this.queue.length > 0 || this.pumping || this.coldStarting) return;
    if (this.lifecycleSettings().lifecycleMode !== 'on_demand' || this.managedPid === null) return;
    await this.terminateManagedTrae('idle_ttl');
  }

  /** Only CDP-unreachable / target-missing failures are eligible for on-demand cold start. */
  private isColdStartCandidate(error: unknown): boolean {
    return (
      error instanceof TraeWorkerError &&
      (error.code === 'CDP_UNAVAILABLE' || error.code === 'TARGET_NOT_FOUND')
    );
  }

  private isWorkspaceTraeTarget(
    target: TraeCdpTarget,
    workspacePath: string,
    keywords: string[],
  ): boolean {
    const normalize = (value: string): string =>
      value.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase();
    const title = String(target.title || '');
    const titleLower = title.toLowerCase();
    const titleNorm = normalize(title);
    const urlNorm = normalize(safeDecodeUri(String(target.url || '')));
    const keywordHit = keywords.some((keyword) => {
      const k = String(keyword || '').trim().toLowerCase();
      return k.length > 0 && titleLower.includes(k);
    });
    if (!keywordHit) return false;
    const fullNorm = normalize(workspacePath.trim());
    if (!fullNorm) return false;
    const base = fullNorm.split('/').filter(Boolean).pop() ?? '';
    const candidates = base ? [fullNorm, base] : [fullNorm];
    return candidates.some((needle) => titleNorm.includes(needle) || urlNorm.includes(needle));
  }

  /** Launch TRAE for a workspace and poll CDP until a matching target appears. Deduped. */
  private coldStartTraeForWorkspace(workspacePath: string, signal?: AbortSignal): Promise<void> {
    if (this.coldStarting) return this.coldStarting;
    const run = this.runColdStart(workspacePath, signal).finally(() => {
      this.coldStarting = null;
    });
    this.coldStarting = run;
    return run;
  }

  private async runColdStart(workspacePath: string, signal?: AbortSignal): Promise<void> {
    try {
      this.launchTrae(workspacePath);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new TraeWorkerError('COLD_START_FAILED', `TRAE cold start launch failed: ${message}`, {
        status: 503,
      });
    }
    const deadline = this.now() + this.coldStartTimeoutMs;
    for (;;) {
      if (signal?.aborted || this.stopped) {
        if (this.managedPid !== null) {
          await this.terminateManagedTrae('cold_start_aborted').catch(() => {});
        }
        throw abortError('TRAE cold start aborted');
      }
      let targets: TraeCdpTarget[] = [];
      try {
        targets = await this.ensureDriver().listTargets();
      } catch {
        // CDP not ready yet; keep polling until the deadline.
        targets = [];
      }
      const keywords = this.selectorsStore.getForTargeting().targetTitleKeywords;
      if (targets.some((target) => this.isWorkspaceTraeTarget(target, workspacePath, keywords))) {
        this.lastColdStart = { at: iso(this.now()), pid: this.managedPid };
        this.emitStatusChange();
        return;
      }
      if (this.now() >= deadline) break;
      await waitDelay(this.coldStartPollMs, signal);
    }
    if (this.managedPid !== null) {
      await this.terminateManagedTrae('cold_start_timeout').catch(() => {});
    }
    this.lastColdStart = { at: iso(this.now()), pid: null };
    this.emitStatusChange();
    throw new TraeWorkerError(
      'COLD_START_TIMEOUT',
      `TRAE did not expose a target for workspace "${workspacePath}" within ${this.coldStartTimeoutMs}ms after cold start`,
      { status: 503, details: { workspacePath, timeoutMs: this.coldStartTimeoutMs } },
    );
  }

  launchTrae(workspacePath?: string): { ok: true; pid: number | null; args: string[]; command: string } {
    const exePath = this.config.exePath.trim();
    if (!exePath) {
      const error = new TraeWorkerError(
        'INVALID_CONFIG',
        'TRAE executable path is not configured. Set it in the TRAE IDE Worker panel first.',
        { status: 400 },
      );
      this.lastLaunch = { pid: null, launchedAt: this.now(), args: [], error: error.message };
      this.emitStatusChange();
      throw error;
    }
    this.clearIdleTimer();
    const args = this.buildLaunchArgs(workspacePath);
    const spawnImpl = this.options.spawnImpl ?? nodeSpawn;
    try {
      const child = spawnImpl(exePath, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      const pid = typeof child?.pid === 'number' ? child.pid : null;
      this.managedPid = pid;
      this.lastLaunch = { pid, launchedAt: this.now(), args: [...args] };
      try {
        child?.on?.('error', (err: Error) => {
          if (this.lastLaunch) {
            this.lastLaunch = { ...this.lastLaunch, error: err.message };
          }
          this.emitStatusChange();
        });
      } catch {
        /* ignore */
      }
      try {
        (child as { unref?: () => void } | undefined)?.unref?.();
      } catch {
        /* ignore */
      }
      this.emitStatusChange();
      return { ok: true, pid, args, command: `${exePath} ${args.join(' ')}` };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.managedPid = null;
      this.lastLaunch = { pid: null, launchedAt: this.now(), args: [...args], error: message };
      this.emitStatusChange();
      throw new TraeWorkerError('LAUNCH_FAILED', `Failed to launch TRAE: ${message}`, {
        status: 500,
      });
    }
  }

  async selfCheck(): Promise<TraeSelfCheckResult> {
    const checkedAt = this.now();
    const selectors: TraeSelectorsStatus = this.selectorsStore.getStatus();
    let selectorsOk = selectors.ok;
    let selectorsError = selectors.error;
    if (selectorsOk) {
      try {
        this.selectorsStore.getForDispatch();
      } catch (error) {
        selectorsOk = false;
        selectorsError = error instanceof Error ? error.message : String(error);
      }
    }
    const result: TraeSelfCheckResult = {
      ok: false,
      checkedAt,
      cdp: { ok: false },
      mcp: { ok: false },
      selectors: {
        ok: selectorsOk,
        ...(selectorsError ? { error: selectorsError } : {}),
        path: selectors.path,
        counts: selectors.counts,
      },
    };
    try {
      const probe = await this.ensureDriver().probe();
      result.cdp = {
        ok: true,
        targetTitle: probe.targetTitle,
        targetUrl: probe.targetUrl,
        websocketUrl: probe.websocketUrl,
      };
    } catch (error) {
      result.cdp = {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (!this.bridge?.isListening()) {
      result.mcp = {
        ok: false,
        error: this.bridgeError || 'MCP bridge is not listening',
      };
    } else {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      try {
        const response = await this.fetchImpl(this.bridgeUrl(), {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.config.localToken}`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        const status = response?.status;
        let tools: string[] = [];
        let parseError = '';
        try {
          const json: any = await response.json();
          if (Array.isArray(json?.result?.tools)) {
            tools = json.result.tools
              .map((tool: any) => (typeof tool?.name === 'string' ? tool.name : ''))
              .filter(Boolean);
          } else if (json?.error) {
            parseError = String(json.error.message || JSON.stringify(json.error));
          }
        } catch (err) {
          parseError = err instanceof Error ? err.message : String(err);
        }
        const expectedTools = TRAE_MCP_TOOLS.map((tool) => tool.name);
        const ok =
          Boolean(response?.ok) &&
          expectedTools.every((name) => tools.includes(name)) &&
          !parseError;
        result.mcp = {
          ok,
          ...(typeof status === 'number' ? { status } : {}),
          ...(tools.length ? { tools } : {}),
          ...(!ok ? { error: parseError || `Unexpected MCP response (HTTP ${status ?? 'unknown'})` } : {}),
        };
      } catch (error) {
        result.mcp = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        clearTimeout(timer);
      }
    }
    result.ok = result.cdp.ok && result.mcp.ok && result.selectors.ok;
    this.lastSelfCheck = result;
    this.emitStatusChange();
    return result;
  }
}

export { TRAE_DEFAULT_CDP_PORT, TRAE_DEFAULT_MCP_PORT };
