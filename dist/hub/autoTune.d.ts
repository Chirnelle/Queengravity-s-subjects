import type { AgentAutoTuneMode, AgentAutoTuneState, AutoTuneChanges, HubState, ProvidersConfigFile } from './types';
export declare const ALLOWED_AUTOTUNE_KEYS: Set<string>;
export declare const FORBIDDEN_AUTOTUNE_KEYS: Set<string>;
export declare function defaultAgentAutoTuneState(): AgentAutoTuneState;
export declare function normalizeAgentAutoTuneState(raw: unknown): AgentAutoTuneState;
export type AutoTuneValidationResult = {
    ok: true;
    changes: AutoTuneChanges;
} | {
    ok: false;
    status: 400 | 403;
    code: 'INVALID_CHANGES' | 'FORBIDDEN_SETTING';
    error: string;
};
export declare function validateAutoTuneChanges(raw: unknown): AutoTuneValidationResult;
export interface HubHealthProviderStats {
    provider: string;
    model: string;
    ok: number;
    failed: number;
    aborted: number;
    successRate: number;
    avgDurationSec: number;
    topError?: string;
}
export interface HubHealthReport {
    generatedAt: string;
    autoTuneMode: AgentAutoTuneMode;
    pendingProposals: number;
    snapshotsAvailable: number;
    totalRecentTasks: number;
    overallSuccessRate: number;
    providerPriorityOrder: string[];
    disabledProviders: string[];
    activeCooldownCount: number;
    staleCooldownCount: number;
    providerStats: HubHealthProviderStats[];
}
export declare function buildHubHealthReport(state: HubState, _configs?: {
    providers?: ProvidersConfigFile;
}, nowMs?: number): HubHealthReport;
export declare function createAutoTuneId(prefix: string): string;
//# sourceMappingURL=autoTune.d.ts.map