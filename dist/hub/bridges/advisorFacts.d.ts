import type { HubStateStore } from '../stateStore';
import type { AdvisorBridgeStatus } from './advisorDirectiveBridge';
export declare const ADVISOR_FACTS_COMPACT_BYTES: number;
export declare const ADVISOR_FACTS_HARD_BYTES: number;
export declare const ADVISOR_FACTS_TTL_SEC = 900;
export interface AdvisorRecentExecution {
    id: string;
    status: string;
    changedPaths?: string[];
    diffHash?: string;
    failureCode?: string;
    summary?: string;
    at?: string;
}
export interface BossFactsMeta {
    version: 1;
    factsId: string;
    factsSha256: string;
    generatedAt: string;
    ttlSec: number;
    age_sec: number;
    stale: boolean;
}
export interface BossFactsV1 {
    version: 1;
    meta: BossFactsMeta;
    runtime: {
        workspaceId: string;
        sessionId: string | null;
        architectureMode: string;
        soloActive: boolean;
        dispatchOnly: boolean;
        hubInstance: string;
    };
    bridge: {
        enabled: boolean;
        state: string;
        allowWriteEdits: boolean;
        activeDirectiveId: string | null;
        consecutiveFailures: number;
        maxHops: number;
        lastError: string | null;
    };
    routingAndPool: {
        routingMode: string;
        lockedTarget: string;
        providerPriority: unknown;
        disabledProviders: string[];
        eligibleApiProviders: Array<{
            id: string;
            apiFormat: string;
            status: string;
            freeModelsCount: number;
            selectedModel: string | null;
        }>;
    };
    workspaceEvidence: {
        snapshotHash: string;
        gitBranch: string | null;
        gitHeadShort: string | null;
        dirtySummary: {
            count: number;
            files: string[];
        };
        planningDigest?: {
            brief: string | null;
            currentPhase: string | null;
        };
    };
    recentExecutions: AdvisorRecentExecution[];
    guardrails: {
        writeDomainWhitelist: boolean;
        allowShell: boolean;
        cliWriteForbidden: boolean;
        maxHops: number;
        maxTurns: number;
        maxWallTimeMs: number;
        allowUnattendedExecutor: boolean;
        managerMode: string;
    };
}
export interface BuildBossFactsInput {
    workspacePath: string;
    sessionId?: string;
    store: HubStateStore;
    bridgeStatus: AdvisorBridgeStatus;
    instance: string;
    recentExecutions?: AdvisorRecentExecution[];
    now?: number;
    env?: NodeJS.ProcessEnv;
    allowUnattendedExecutor?: boolean;
    managerMode?: string;
}
export declare function redactAdvisorText(input: unknown, opts?: {
    workspacePath?: string;
    maxChars?: number;
}): string;
export declare function buildBossFacts(input: BuildBossFactsInput): BossFactsV1;
//# sourceMappingURL=advisorFacts.d.ts.map