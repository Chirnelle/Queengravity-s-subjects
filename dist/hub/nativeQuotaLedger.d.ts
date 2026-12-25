import type { HarnessRuntimeConfig } from './harnessConfig';
import { type WorkerReceiptInput } from './bossPolicy';
export type LedgerBillingDomain = 'external_free' | 'external_cheap' | 'external_mid' | 'antigravity_native';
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
    tokenUsage?: {
        inputTokens?: number;
        outputTokens?: number;
        totalTokens?: number;
    };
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
    active: Record<string, {
        taskId: string;
        startedAt: number;
        modelSlug?: string;
    }>;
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
export declare function defaultNativeLedgerPath(hubDir?: string): string;
export declare function budgetFromHarnessConfig(cfg: HarnessRuntimeConfig): NativeBudgetLimits;
export declare class NativeQuotaLedger {
    readonly filePath: string;
    private readonly now;
    private state;
    constructor(filePath: string, now?: () => number);
    private load;
    private save;
    private dayKey;
    private snapshot;
    recordExecution(record: NativeExecutionRecord): NativeExecutionRecord;
    markFailure(key: string, reason: string, baseMinOverride?: number): CooldownState;
    clearCooldown(key: string): void;
    isCoolingDown(key?: string, now?: number): boolean;
    activeCount(): number;
    beginRun(taskId: string, modelSlug?: string): {
        ok: boolean;
        code?: string;
    };
    endRun(taskId: string): void;
    setEmergencyStop(enabled: boolean, reason?: string): {
        halted: boolean;
        haltedReason: string;
        haltedAt: number | null;
    };
    isHalted(): boolean;
    getUsageBreakdown(now?: number): LedgerUsageBreakdown;
    canStartNative(input: {
        commandId?: string;
        sessionId?: string;
        estimatedTokens?: number;
        now?: number;
    }, limits: NativeBudgetLimits, options?: {
        ignoreShareCap?: boolean;
    }): {
        allowed: boolean;
        code?: string;
        reason?: string;
        usage: LedgerUsageBreakdown;
    };
    getStatus(limits?: Partial<NativeBudgetLimits>, now?: number): Record<string, unknown>;
    debugSnapshot(): LedgerState;
}
export declare function computeHubReceipt(input: WorkerReceiptInput): string;
//# sourceMappingURL=nativeQuotaLedger.d.ts.map