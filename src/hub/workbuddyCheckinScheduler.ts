import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  checkinWorkbuddySource,
  WORKBUDDY_CHECKIN_REGION_PROFILES,
  type CheckinFetch,
  type WorkbuddyCheckinOutcome,
  type WorkbuddyCheckinResult,
} from './workbuddyCheckin';
import { editionForSourceId, getWorkbuddyProfileAuthPath, getWorkbuddyProfileDir, type WorkbuddySourceId } from './workbuddyProfiles';

export type CheckinRunStatus = 'idle' | 'signed' | 'already_signed' | 'retry_waiting' | 'auth_required' | 'unsupported' | 'fatal';

export interface CheckinStateRecord {
  sourceId: string;
  lastBizDate: string | null;
  status: CheckinRunStatus;
  lastAttemptAt: number | null;
  nextRetryAt: number | null;
  retryCountToday: number;
  lastErrorCode: string | null;
  /** auth file mtime seen when auth_required was set (re-arms on re-login). */
  authMtimeMs: number | null;
}

const BACKOFF_MS = [5 * 60_000, 15 * 60_000, 45 * 60_000, 2 * 3600_000];
const MAX_RETRIES_PER_DAY = BACKOFF_MS.length;
const TICK_MS = 15 * 60_000;
const STARTUP_DELAY_MS = 20_000;

export function bizDateIn(timezone: string, nowMs: number): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(nowMs));
    return parts;
  } catch {
    return new Date(nowMs).toISOString().slice(0, 10);
  }
}

export interface WorkbuddyCheckinSchedulerOptions {
  hubDir: string;
  sourceIds: readonly WorkbuddySourceId[];
  /** Called after a successful check-in/already-signed so the quota driver + HUD can update. */
  onSettled?: (sourceId: WorkbuddySourceId, result: WorkbuddyCheckinResult) => void;
  fetchFn?: CheckinFetch;
  now?: () => number;
  random?: () => number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  sleepFn?: (ms: number) => Promise<void>;
}

/** Hub-main-process singleton: all automatic and manual check-ins go through here. */
export class WorkbuddyCheckinScheduler {
  private readonly records = new Map<string, CheckinStateRecord>();
  private readonly inFlight = new Map<string, Promise<WorkbuddyCheckinResult>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly stateFile: string;

  constructor(private readonly opts: WorkbuddyCheckinSchedulerOptions) {
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.stateFile = path.join(opts.hubDir, 'checkin-state.json');
    this.load();
    for (const sourceId of opts.sourceIds) this.record(sourceId);
  }

  start(): void {
    if (this.timer) (this.opts.clearTimeoutFn ?? clearTimeout)(this.timer);
    this.timer = null;
    this.stopped = false;
    this.schedule(STARTUP_DELAY_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) (this.opts.clearTimeoutFn ?? clearTimeout)(this.timer);
    this.timer = null;
  }

  getRecords(): CheckinStateRecord[] {
    return [...this.records.values()].map((r) => ({ ...r }));
  }

  isRunning(sourceId: string): boolean {
    return this.inFlight.has(sourceId);
  }

  /** Manual trigger: bypasses backoff/auth-pause but shares the in-flight promise. */
  trigger(sourceId: WorkbuddySourceId): Promise<WorkbuddyCheckinResult> {
    return this.run(sourceId, true);
  }

  /** One scan over all sources; sources run serially with a small random gap. */
  async tick(): Promise<void> {
    const ids = this.opts.sourceIds;
    for (let i = 0; i < ids.length; i += 1) {
      const sourceId = ids[i]!;
      if (this.stopped) return;
      if (!this.due(sourceId)) continue;
      await this.run(sourceId, false);
      if (i < ids.length - 1 && this.stopped === false) {
        await this.sleep(2000 + Math.floor(this.random() * 3000));
      }
    }
  }

  private due(sourceId: WorkbuddySourceId): boolean {
    const now = this.now();
    const rec = this.record(sourceId);
    const today = bizDateIn(this.region(sourceId).timezone, now);
    if (rec.status === 'auth_required') return this.authMtime(sourceId) !== rec.authMtimeMs;
    if (rec.lastBizDate !== today) return this.hasCredential(sourceId);
    if (rec.status === 'signed' || rec.status === 'already_signed' || rec.status === 'unsupported' || rec.status === 'fatal') return false;
    if (rec.status === 'retry_waiting') {
      return rec.retryCountToday < MAX_RETRIES_PER_DAY && (rec.nextRetryAt ?? 0) <= now;
    }
    return this.hasCredential(sourceId);
  }

  private run(sourceId: WorkbuddySourceId, manual: boolean): Promise<WorkbuddyCheckinResult> {
    const existing = this.inFlight.get(sourceId);
    if (existing) return existing;
    const p = this.execute(sourceId, manual).finally(() => this.inFlight.delete(sourceId));
    this.inFlight.set(sourceId, p);
    return p;
  }

  private async execute(sourceId: WorkbuddySourceId, manual: boolean): Promise<WorkbuddyCheckinResult> {
    const now = this.now();
    const tz = this.region(sourceId).timezone;
    const today = bizDateIn(tz, now);
    let rec = this.record(sourceId);
    if (rec.lastBizDate !== today) {
      rec = this.set(sourceId, { lastBizDate: today, status: 'idle', retryCountToday: 0, nextRetryAt: null, lastErrorCode: null, authMtimeMs: null });
    }
    const result = await checkinWorkbuddySource(this.opts.hubDir, sourceId, this.opts.fetchFn, this.now());
    this.apply(sourceId, result, manual);
    try {
      this.opts.onSettled?.(sourceId, result);
    } catch {
      /* UI sync is best-effort */
    }
    return result;
  }

  private apply(sourceId: WorkbuddySourceId, result: WorkbuddyCheckinResult, manual: boolean): void {
    const now = this.now();
    const rec = this.record(sourceId);
    const base = { lastAttemptAt: now, lastErrorCode: result.ok ? null : String(result.code ?? result.outcome) };
    const map: Record<WorkbuddyCheckinOutcome, () => Partial<CheckinStateRecord>> = {
      checked_in_now: () => ({ status: 'signed', nextRetryAt: null }),
      already_checked_in: () => ({ status: 'already_signed', nextRetryAt: null }),
      unsupported: () => ({ status: 'unsupported', nextRetryAt: null }),
      fatal: () => ({ status: 'fatal', nextRetryAt: null }),
      auth_required: () => ({ status: 'auth_required', nextRetryAt: null, authMtimeMs: this.authMtime(sourceId) }),
      retryable: () => {
        const count = rec.retryCountToday + 1;
        if (count >= MAX_RETRIES_PER_DAY && !manual) {
          return { status: 'retry_waiting', retryCountToday: count, nextRetryAt: null };
        }
        const step = BACKOFF_MS[Math.min(count - 1, BACKOFF_MS.length - 1)];
        const jitter = 1 + (this.random() * 0.4 - 0.2);
        return { status: 'retry_waiting', retryCountToday: count, nextRetryAt: now + Math.round(step * jitter) };
      },
    };
    this.set(sourceId, { ...base, ...map[result.outcome]() });
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    const st = this.opts.setTimeoutFn ?? setTimeout;
    this.timer = st(async () => {
      try {
        await this.tick();
      } catch {
        /* scheduler must never crash the hub */
      }
      this.schedule(TICK_MS + Math.floor(this.random() * 60_000));
    }, delayMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private sleep(ms: number): Promise<void> {
    if (this.opts.sleepFn) return this.opts.sleepFn(ms);
    return new Promise((resolve) => {
      const t = (this.opts.setTimeoutFn ?? setTimeout)(resolve, ms);
      (t as { unref?: () => void }).unref?.();
    });
  }

  private region(sourceId: WorkbuddySourceId) {
    return WORKBUDDY_CHECKIN_REGION_PROFILES[editionForSourceId(sourceId)];
  }

  private authMtime(sourceId: WorkbuddySourceId): number | null {
    try {
      return fs.statSync(getWorkbuddyProfileAuthPath(getWorkbuddyProfileDir(this.opts.hubDir, sourceId))).mtimeMs;
    } catch {
      return null;
    }
  }

  private hasCredential(sourceId: WorkbuddySourceId): boolean {
    return this.authMtime(sourceId) !== null;
  }

  private record(sourceId: string): CheckinStateRecord {
    let rec = this.records.get(sourceId);
    if (!rec) {
      rec = { sourceId, lastBizDate: null, status: 'idle', lastAttemptAt: null, nextRetryAt: null, retryCountToday: 0, lastErrorCode: null, authMtimeMs: null };
      this.records.set(sourceId, rec);
    }
    return rec;
  }

  private set(sourceId: string, patch: Partial<CheckinStateRecord>): CheckinStateRecord {
    const next = { ...this.record(sourceId), ...patch };
    this.records.set(sourceId, next);
    this.persist();
    return next;
  }

  private load(): void {
    try {
      const arr = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as CheckinStateRecord[];
      for (const r of Array.isArray(arr) ? arr : []) {
        if (r && typeof r.sourceId === 'string') this.records.set(r.sourceId, { ...this.record(r.sourceId), ...r });
      }
    } catch {
      /* first run */
    }
  }

  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify([...this.records.values()], null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.stateFile);
    } catch {
      /* state is best-effort; never stores tokens */
    }
  }
}
