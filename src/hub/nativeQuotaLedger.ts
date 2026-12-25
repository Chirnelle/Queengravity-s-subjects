import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HarnessRuntimeConfig } from './harnessConfig';
import { computeReceiptSha256, type WorkerReceiptInput } from './bossPolicy';

export type LedgerBillingDomain =
  | 'external_free'
  | 'external_cheap'
  | 'external_mid'
  | 'antigravity_native';

export interface NativeExecutionRecord {
  ledgerId?: string;
  taskId: string;
  leadCommandId?: string;
  sessionId?: string;
  actorRole: string;
  billingDomain: LedgerBillingDomain;
  providerId: string;
  workerId?: string;
  modelSlug?: string;
  tier: string;
  exitCode: number | null;
  ok: boolean;
  tokenUsage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  receiptSha256?: string;
  fallbackFrom?: string;
  failureKind?: string;
  durationMs: number;
  createdAt?: string;
}

export interface NativeBudgetLimits {
  maxPerCommand: number;
  maxPerSession: number;
  maxPerDay: number;
  maxConcurrency: number;
  quotaShareCap: number;
  cooldownBaseMin: number;
  maxTokensPerTask: number;
}

export interface CooldownState {
  until: number;
  strikes: number;
  reason: string;
  updatedAt: number;
}

export interface LedgerState {
  version: 1;
  records: NativeExecutionRecord[];
  cooldowns: Record<string, CooldownState>;
  active: Record<string, { taskId: string; startedAt: number; modelSlug?: string }>;
  halted: boolean;
  haltedReason: string;
  haltedAt: number | null;
  updatedAt: string;
}

export interface LedgerUsageBreakdown {
  totalTasks: number;
  todayTasks: number;
  byBillingDomain: Record<string, number>;
  nativeShare: number;
  nativeTasks: number;
  externalCheapTasks: number;
  externalMidTasks: number;
}

export function defaultNativeLedgerPath(hubDir?: string): string {
  const base = hubDir && hubDir.trim() ? hubDir : path.join(process.cwd(), 'hub');
  return path.join(base, 'native-ledger.json');
}

export function budgetFromHarnessConfig(cfg: HarnessRuntimeConfig): NativeBudgetLimits {
  return {
    maxPerCommand: cfg.nativeMaxPerCommand,
    maxPerSession: cfg.nativeMaxPerSession,
    maxPerDay: cfg.nativeMaxPerDay,
    maxConcurrency: cfg.nativeMaxConcurrency,
    quotaShareCap: cfg.nativeQuotaShareCap,
    cooldownBaseMin: cfg.nativeCooldownBaseMin,
    maxTokensPerTask: cfg.nativeMaxTokensPerTask,
  };
}

function emptyState(): LedgerState {
  return {
    version: 1,
    records: [],
    cooldowns: {},
    active: {},
    halted: false,
    haltedReason: '',
    haltedAt: null,
    updatedAt: new Date().toISOString(),
  };
}

export class NativeQuotaLedger {
  readonly filePath: string;
  private readonly now: () => number;
  private state: LedgerState;

  constructor(filePath: string, now: () => number = Date.now) {
    this.filePath = filePath;
    this.now = now;
    this.state = this.load();
  }

  private load(): LedgerState {
    try {
      if (!fs.existsSync(this.filePath)) return emptyState();
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<LedgerState>;
      const base = emptyState();
      return {
        ...base,
        ...(Array.isArray(raw.records) ? { records: raw.records as NativeExecutionRecord[] } : {}),
        ...(raw.cooldowns && typeof raw.cooldowns === 'object' ? { cooldowns: raw.cooldowns } : {}),
        ...(raw.active && typeof raw.active === 'object' ? { active: raw.active } : {}),
        halted: raw.halted === true,
        haltedReason: typeof raw.haltedReason === 'string' ? raw.haltedReason : '',
        haltedAt: typeof raw.haltedAt === 'number' ? raw.haltedAt : null,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : base.updatedAt,
      };
    } catch {
      return emptyState();
    }
  }

  private save(): void {
    this.state.updatedAt = new Date(this.now()).toISOString();
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch {
      /* best-effort ledger persistence */
    }
  }

  private dayKey(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
  }

  private snapshot(): LedgerState {
    return JSON.parse(JSON.stringify(this.state)) as LedgerState;
  }

  recordExecution(record: NativeExecutionRecord): NativeExecutionRecord {
    const full: NativeExecutionRecord = {
      ...record,
      ledgerId: record.ledgerId ?? `led_${this.now()}_${this.state.records.length + 1}`,
      createdAt: record.createdAt ?? new Date(this.now()).toISOString(),
    };
    this.state.records.push(full);
    if (this.state.records.length > 5000) {
      this.state.records = this.state.records.slice(-5000);
    }
    if (full.exitCode === 3 || full.failureKind === 'quota_exhausted') {
      this.markFailure('pro', full.failureKind ?? 'quota_exhausted');
    }
    this.save();
    return full;
  }

  markFailure(key: string, reason: string, baseMinOverride?: number): CooldownState {
    const baseMin = Math.max(1, Number(baseMinOverride ?? 30));
    const prev = this.state.cooldowns[key];
    const strikes = (prev?.strikes ?? 0) + 1;
    const minutes = Math.min(24 * 60, baseMin * Math.pow(2, Math.min(strikes - 1, 6)));
    const until = this.now() + minutes * 60_000;
    this.state.cooldowns[key] = {
      until,
      strikes,
      reason: String(reason || 'native_quota_failure').slice(0, 200),
      updatedAt: this.now(),
    };
    this.save();
    return this.state.cooldowns[key];
  }

  clearCooldown(key: string): void {
    if (this.state.cooldowns[key]) {
      delete this.state.cooldowns[key];
      this.save();
    }
  }

  isCoolingDown(key = 'pro', now = this.now()): boolean {
    const cd = this.state.cooldowns[key];
    return Boolean(cd && cd.until > now);
  }

  activeCount(): number {
    return Object.keys(this.state.active).length;
  }

  beginRun(taskId: string, modelSlug?: string): { ok: boolean; code?: string } {
    if (this.state.halted) return { ok: false, code: 'HARNESS_EMERGENCY_STOPPED' };
    if (this.activeCount() >= 1) return { ok: false, code: 'NATIVE_CONCURRENCY_BUSY' };
    this.state.active[taskId] = { taskId, startedAt: this.now(), ...(modelSlug ? { modelSlug } : {}) };
    this.save();
    return { ok: true };
  }

  endRun(taskId: string): void {
    if (this.state.active[taskId]) {
      delete this.state.active[taskId];
      this.save();
    }
  }

  setEmergencyStop(enabled: boolean, reason = ''): { halted: boolean; haltedReason: string; haltedAt: number | null } {
    this.state.halted = enabled;
    this.state.haltedReason = enabled ? String(reason || 'dead_man_switch').slice(0, 200) : '';
    this.state.haltedAt = enabled ? this.now() : null;
    if (enabled) {
      for (const cdKey of Object.keys(this.state.cooldowns)) {
        this.state.cooldowns[cdKey] = {
          ...this.state.cooldowns[cdKey],
          until: Math.max(this.state.cooldowns[cdKey].until, this.now() + 60_000),
          reason: 'harness_emergency_stop',
          updatedAt: this.now(),
        };
      }
    }
    this.save();
    return { halted: this.state.halted, haltedReason: this.state.haltedReason, haltedAt: this.state.haltedAt };
  }

  isHalted(): boolean {
    return this.state.halted;
  }

  getUsageBreakdown(now = this.now()): LedgerUsageBreakdown {
    const today = this.dayKey(now);
    const byDomain: Record<string, number> = {
      external_free: 0,
      external_cheap: 0,
      external_mid: 0,
      antigravity_native: 0,
    };
    let todayTasks = 0;
    for (const r of this.state.records) {
      byDomain[r.billingDomain] = (byDomain[r.billingDomain] ?? 0) + 1;
      if (String(r.createdAt ?? '').slice(0, 10) === today) todayTasks += 1;
    }
    const totalTasks = this.state.records.length;
    const nativeTasks = byDomain.antigravity_native ?? 0;
    return {
      totalTasks,
      todayTasks,
      byBillingDomain: byDomain,
      nativeTasks,
      externalCheapTasks: byDomain.external_cheap ?? 0,
      externalMidTasks: byDomain.external_mid ?? 0,
      nativeShare: totalTasks > 0 ? nativeTasks / totalTasks : 0,
    };
  }

  canStartNative(
    input: { commandId?: string; sessionId?: string; estimatedTokens?: number; now?: number },
    limits: NativeBudgetLimits,
    options?: { ignoreShareCap?: boolean },
  ): { allowed: boolean; code?: string; reason?: string; usage: LedgerUsageBreakdown } {
    const now = input.now ?? this.now();
    const usage = this.getUsageBreakdown(now);
    if (this.state.halted) {
      return { allowed: false, code: 'HARNESS_EMERGENCY_STOPPED', reason: this.state.haltedReason || 'harness halted', usage };
    }
    const cdKeys = ['pro', 'antigravity_native', 'antigravity_native:pro'];
    const cooling = cdKeys.find((k) => this.isCoolingDown(k, now));
    if (cooling) {
      return { allowed: false, code: 'NATIVE_COOLDOWN_ACTIVE', reason: `native cooldown active (${cooling})`, usage };
    }
    if (this.activeCount() >= limits.maxConcurrency) {
      return { allowed: false, code: 'NATIVE_CONCURRENCY_BUSY', reason: 'native concurrency limit reached', usage };
    }
    if (input.estimatedTokens && input.estimatedTokens > limits.maxTokensPerTask) {
      return { allowed: false, code: 'NATIVE_TOKEN_BUDGET_EXCEEDED', reason: 'estimated task tokens exceed cap', usage };
    }
    const today = this.dayKey(now);
    const nativeRecs = this.state.records.filter((r) => r.billingDomain === 'antigravity_native');
    const todayRecs = this.state.records.filter((r) => String(r.createdAt ?? '').slice(0, 10) === today);
    const perCommand = input.commandId
      ? nativeRecs.filter((r) => r.leadCommandId === input.commandId).length
      : 0;
    const perSession = input.sessionId
      ? nativeRecs.filter((r) => r.sessionId === input.sessionId).length
      : 0;
    const perDay = todayRecs.filter((r) => r.billingDomain === 'antigravity_native').length;
    if (perCommand >= limits.maxPerCommand) {
      return { allowed: false, code: 'NATIVE_MAX_PER_COMMAND', reason: `per-command budget ${limits.maxPerCommand} reached`, usage };
    }
    if (perSession >= limits.maxPerSession) {
      return { allowed: false, code: 'NATIVE_MAX_PER_SESSION', reason: `per-session budget ${limits.maxPerSession} reached`, usage };
    }
    if (perDay >= limits.maxPerDay) {
      return { allowed: false, code: 'NATIVE_MAX_PER_DAY', reason: `per-day budget ${limits.maxPerDay} reached`, usage };
    }
    if (!options?.ignoreShareCap && usage.totalTasks >= 10) {
      const projected = (usage.nativeTasks + 1) / (usage.totalTasks + 1);
      if (usage.nativeShare > limits.quotaShareCap || projected > limits.quotaShareCap) {
        return {
          allowed: false,
          code: 'NATIVE_QUOTA_SHARE_CAP',
          reason: `native rolling share ${(usage.nativeShare * 100).toFixed(1)}% exceeds ${(limits.quotaShareCap * 100).toFixed(0)}%`,
          usage,
        };
      }
    }
    return { allowed: true, usage };
  }

  getStatus(limits?: Partial<NativeBudgetLimits>, now = this.now()): Record<string, unknown> {
    const usage = this.getUsageBreakdown(now);
    const cooldowns: Record<string, unknown> = {};
    for (const [key, cd] of Object.entries(this.state.cooldowns)) {
      cooldowns[key] = { ...cd, active: cd.until > now };
    }
    return {
      halted: this.state.halted,
      haltedReason: this.state.haltedReason,
      haltedAt: this.state.haltedAt,
      activeCount: this.activeCount(),
      cooldowns,
      usage,
      limits: limits ?? {},
      updatedAt: this.state.updatedAt,
    };
  }

  debugSnapshot(): LedgerState {
    return this.snapshot();
  }
}

export function computeHubReceipt(input: WorkerReceiptInput): string {
  return computeReceiptSha256(input);
}
