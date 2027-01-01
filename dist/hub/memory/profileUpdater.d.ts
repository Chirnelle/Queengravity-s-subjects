import type { SqliteDbHandle } from './sqliteAdapter';
import type { RouterTaskType, RunTelemetryRecord, SubagentProfileRecord } from './types';
export declare const COLD_START_QUALITY_PRIOR = 0.75;
export declare const COLD_START_ERROR_RATE_PRIOR = 0.1;
export declare const COLD_START_LATENCY_MS_PRIOR = 15000;
export declare const COLD_START_TOOL_ERROR_PRIOR = 0.05;
export declare const DEFAULT_EMA_ALPHA = 0.25;
export declare const FAST_RECOVER_EMA_ALPHA = 0.45;
export declare function computeConfigFingerprint(parts: {
    providerId: string;
    modelId: string;
    thinkingLevel?: string;
    baseUrl?: string;
    promptVersion?: string;
}): string;
export declare function createDefaultProfile(subagentId: string, taskType: RouterTaskType, providerId: string, modelId: string, configFingerprint?: string, nowMs?: number): SubagentProfileRecord;
export declare function loadProfile(db: SqliteDbHandle, subagentId: string, taskType: RouterTaskType): SubagentProfileRecord | null;
export declare function listAllProfiles(db: SqliteDbHandle): SubagentProfileRecord[];
export declare function getTotalSamplesForTask(db: SqliteDbHandle, taskType: RouterTaskType): number;
export declare function updateProfileEma(db: SqliteDbHandle, run: RunTelemetryRecord, configFingerprint: string, baseAlpha?: number): SubagentProfileRecord | null;
/** Apply a delayed delta (e.g. -0.25 rework penalty or +0.15 retrieval citation boost) to quality_ema. */
export declare function applyDelayedQualityDelta(db: SqliteDbHandle, subagentId: string, taskType: RouterTaskType, delta: number, alpha?: number, nowMs?: number): void;
//# sourceMappingURL=profileUpdater.d.ts.map