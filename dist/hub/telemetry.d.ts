/**
 * Unified subagent telemetry: live activity tracking, anomaly detection,
 * abort/recover, and snapshot projection (Contract v2 §3).
 */
import type { ProviderStats, SubagentActivity, SubagentCheckpoint } from './types';
export interface SubagentTelemetryOptions {
    now?: () => number;
    hangingThresholdMs?: number;
    rpmThreshold?: number;
    onUpdate?: () => void;
    onAbort?: (id: string) => boolean | void;
    onRecover?: (activity: SubagentActivity) => void;
}
export interface BeginActivityInput {
    id: string;
    source: SubagentActivity['source'];
    providerId: string;
    modelId: string;
    contextUsagePct?: number;
    checkpoint?: SubagentCheckpoint;
}
export interface UpdateActivityDelta {
    inputTokens?: number;
    outputTokens?: number;
    cacheHitTokens?: number;
    cacheMissTokens?: number;
    totalTokens?: number;
    tokensPerSec?: number;
    contextUsagePct?: number;
    status?: 'running' | 'waiting';
    toolFailure?: boolean;
    retryIncrement?: number;
    awaitingApproval?: boolean;
}
export interface ProviderErrorInput {
    status?: number;
    code?: string;
    message: string;
    fatal?: boolean;
    circuitBroken?: boolean;
}
export interface EndActivityOutcome {
    status: 'completed' | 'failed' | 'aborted';
    inputTokens?: number;
    outputTokens?: number;
    cacheHitTokens?: number;
    cacheMissTokens?: number;
    totalTokens?: number;
    tokensPerSec?: number;
    errorMessage?: string;
}
export interface DemiurgeTelemetryMetrics {
    rejectedTooBroad: number;
    rejectedPathLocked: number;
    rejectedSaturated: number;
    stallAborts: number;
    circuitOpens: number;
    soloFallbacks: number;
}
export interface TelemetrySnapshot {
    activeSubagents: SubagentActivity[];
    errorAgentCount: number;
    tokensPerSec: number;
    providerStats?: Record<string, ProviderTelemetryStats>;
    lastSessionTopBurn?: {
        providerId: string;
        modelId: string;
        totalTokens: number;
        endedAt: number;
    };
    /** REQ-006 — aggregated orchestrator interaction cost metrics. */
    orchestrator?: OrchestratorTelemetryStats;
    /** Demiurge admission/path-lock/stall/circuit counters (monotonic, sanitized). */
    demiurgeMetrics?: DemiurgeTelemetryMetrics;
    /** Plan A Step 5 — bounded read-only orchestrator summary for HUD snapshots. */
    orchestratorSummary?: OrchestratorSummary;
}
export interface OrchestratorTelemetryStats {
    runs: number;
    mainWakeups: number;
    rpcRounds: number;
    bytesReturnedToMain: number;
    savedTokensEst: number;
}
export interface OrchestratorWorkerControl {
    workerId: string;
    providerId: string;
    accountKey: string;
    tier: string;
    state: string;
    maxConcurrency: number;
    inFlight: number;
    cooldownUntilMs?: number;
    lastErrorCode?: string;
    routable: boolean;
}
export interface OrchestratorTaskCounts {
    total: number;
    pending: number;
    ready: number;
    running: number;
    done: number;
    failed: number;
    skipped: number;
    canceled: number;
    escalated: number;
}
export interface OrchestratorRunStatsSummary {
    total: number;
    done: number;
    escalated: number;
    skipped: number;
    workerSwitches: number;
    logicFailures: number;
    reviewRejects: number;
    workerFaults: number;
    mainWakeups: number;
    rpcRounds: number;
    bytesReturnedToMain: number;
    savedTokensEst: number;
}
export interface OrchestratorRunSummary {
    runId: string;
    status: string;
    done: boolean;
    createdAt: number;
    updatedAt: number;
    stats: OrchestratorRunStatsSummary;
    tasks: OrchestratorTaskCounts;
    workers: OrchestratorWorkerControl[];
}
/** Bounded HUD-safe projection: no prompts, logs, or absolute paths. */
export interface OrchestratorSummary {
    generatedAt: number;
    totalRuns: number;
    activeRuns: number;
    runs: OrchestratorRunSummary[];
}
export interface ProviderTelemetryStats {
    runTokens: number;
    tokensPerSec: number;
    cacheHitRate?: number;
    activeCount: number;
    /** Rolling p50 request latency (ms) over the recent fixed-size window. */
    p50LatencyMs?: number;
    /** Rolling p95 request latency (ms) over the recent fixed-size window. */
    p95LatencyMs?: number;
    /** Recent-window success rate in [0,1] (completed vs all observed calls). */
    recentSuccessRate?: number;
}
/** Rolling latency/success projection for a provider or provider+model. */
export interface LatencyHealthStats {
    sampleCount: number;
    p50Ms: number;
    p95Ms: number;
    stdDevMs: number;
    recentSuccessRate: number;
}
export interface ProviderDailyStatsLike {
    todayTokens: number;
    cacheHitRate?: number;
}
/**
 * Linear-interpolated percentile over a numeric sample. Non-finite values are
 * ignored; empty input yields 0. `p` is clamped to [0,1]. Pure: never mutates
 * the caller's array.
 */
export declare function computePercentile(values: readonly number[], p: number): number;
/**
 * Population standard deviation (mean of squared deviations, divided by n).
 * Non-finite values are ignored; fewer than one valid sample yields 0.
 */
export declare function computeStdDev(values: readonly number[]): number;
/**
 * Fixed-capacity FIFO ring buffer backed by two Float64Arrays (timestamps +
 * values). Pushing after capacity overwrites the oldest sample; pruning
 * advances the head cursor. Constant memory for 1 min vs 10 h of samples.
 */
export declare class TimeValueRingBuffer {
    readonly capacity: number;
    private readonly times;
    private readonly values;
    private head;
    private size;
    constructor(capacity: number);
    get count(): number;
    clear(): void;
    /** Append a sample; overwrites the oldest entry once at capacity. */
    push(at: number, value: number): void;
    /** Drop samples with timestamp <= cutoff (chronological FIFO order). */
    prune(cutoff: number): void;
    timeAt(index: number): number;
    valueAt(index: number): number;
    sumValues(): number;
}
/**
 * Streaming dual-lane FNV-1a hasher for change detection without
 * `JSON.stringify` / content copies. Deterministic for primitive/array/plain
 * object trees; skips object keys whose values are `undefined`/functions/
 * symbols (matching JSON omission semantics).
 */
export declare class SnapshotFingerprint {
    private h1;
    private h2;
    private readonly numBuf;
    private readonly numWords;
    reset(): void;
    get first(): number;
    get second(): number;
    private mixByte;
    private mixTag;
    private mixUint32;
    writeNumber(value: number): void;
    writeString(value: string): void;
    writeValue(value: unknown, depth?: number): void;
    /** Hash an object's own enumerable content, optionally skipping one top-level key. */
    writeObjectExcludingKey(value: object, excludeKey?: string): void;
    /** Convenience digest string for tests/debug only (allocates one short string). */
    digest(value: object, excludeKey?: string): string;
}
export declare function buildProviderStats(telemetryStats: Record<string, ProviderTelemetryStats> | undefined, dailyStats: Record<string, ProviderDailyStatsLike> | undefined, extraProviderIds?: Iterable<string>): Record<string, ProviderStats>;
/**
 * DeepSeek-only fallback: merge legacy proxy-monitor session/today counters into
 * `providerStats.deepseek` without sharing `deepseekStats` across other providers.
 */
export declare function applyDeepseekStatsFallback(providerStats: Record<string, ProviderStats>, deepseekStats: unknown): Record<string, ProviderStats>;
export declare class SubagentTelemetry {
    private readonly now;
    private readonly hangingThresholdMs;
    private readonly rpmThreshold;
    private readonly onUpdate?;
    private readonly onAbort?;
    private readonly onRecover?;
    private readonly extraAbortHandlers;
    private orchestratorSummaryProvider?;
    private readonly activities;
    /** Sliding-window request timestamps keyed by `providerId:modelId` (fixed ring). */
    private readonly requestWindows;
    /** Rolling latency + outcome windows keyed by providerId and `providerId:modelId`. */
    private readonly latencyWindows;
    /** Sliding-window token deltas for aggregate consumption speed (fixed ring). */
    private readonly tokenSpeedSamples;
    private lastSessionTopBurn?;
    /** Per-provider run totals, cache counters, and sliding speed samples. */
    private readonly providerAccumulators;
    /** Reused scratch arrays for getSnapshot() (no per-call Array.from/filter/Set). */
    private readonly scratchActive;
    private readonly scratchCompleted;
    private readonly scratchRecent;
    private readonly scratchSorted;
    private readonly orchestratorStats;
    private hasOrchestratorStats;
    private readonly demiurgeStats;
    private hasDemiurgeStats;
    constructor(options?: SubagentTelemetryOptions);
    /** Plan A Step 5 — allow the orchestrator service to intercept HUD Abort by runId. */
    registerAbortHandler(handler: (id: string) => boolean | void): () => void;
    /** Plan A Step 5 — expose bounded orchestrator run summaries on telemetry snapshots. */
    registerOrchestratorSummaryProvider(provider: (() => OrchestratorSummary | undefined) | undefined): () => void;
    private notify;
    private windowKey;
    private trackRequest;
    private recordTokenSample;
    private latencyWindow;
    private pushLatencySample;
    private latencyStatsForKey;
    private providerAccumulator;
    private pushProviderSpeedSample;
    private syncProviderActivity;
    private setAnomaly;
    beginActivity(input: BeginActivityInput): SubagentActivity;
    updateActivity(id: string, delta: UpdateActivityDelta): SubagentActivity | undefined;
    recordProviderError(id: string, error: ProviderErrorInput): SubagentActivity | undefined;
    endActivity(id: string, outcome: EndActivityOutcome): SubagentActivity | undefined;
    checkHanging(now?: number): boolean;
    /**
     * Record one provider call's latency (ms) and outcome. Feeds both the
     * provider-level and `providerId:modelId`-level rolling windows so health can
     * be queried at either granularity without unbounded memory growth. Invalid
     * (non-finite / negative) durations are ignored.
     */
    recordLatency(providerId: string, modelId: string, durationMs: number, ok: boolean): void;
    /** Rolling p50/p95/stdDev latency and recent success rate for a provider or model. */
    getLatencyHealthStats(providerId: string, modelId?: string): LatencyHealthStats;
    abortActivity(id: string): {
        ok: boolean;
        status?: string;
    };
    recoverActivity(id: string): {
        ok: boolean;
        checkpoint?: SubagentCheckpoint;
        status?: string;
    };
    getSnapshot(now?: number): TelemetrySnapshot;
    /** REQ-006 — record the bounded per-run orchestrator telemetry counters. */
    recordOrchestratorRun(stats?: Partial<Pick<OrchestratorTelemetryStats, 'mainWakeups' | 'rpcRounds' | 'bytesReturnedToMain' | 'savedTokensEst'>>): void;
    /** Demiurge — record admission/path-lock/stall/circuit counters without timers. */
    recordDemiurgeMetric(metric: keyof DemiurgeTelemetryMetrics, delta?: number): void;
}
//# sourceMappingURL=telemetry.d.ts.map