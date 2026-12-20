import { type ArtifactRef, type SubagentReport } from './contractV1';
import { type AgentArchitectureMode, type CooldownEntry, type MainAgentIdentity, type MainAgentPermissions, type MainAgentStandby, type MainAgentState, type MainAgentTaskBinding, type MainAgentWriteDomainLease, type SubagentCheckpoint, type TaskSnapshot, type ThinkingLevel, type VisibleProviderSummary } from './types';
export declare const MAIN_AGENT_STATE_VERSION: 1;
export declare const DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS = 800;
export declare const MAIN_AGENT_MIN_RETURN_TOKENS = 64;
export declare const MAIN_AGENT_MAX_RETURN_TOKENS = 3200;
export interface ListMainAgentCandidatesInput {
    providers: VisibleProviderSummary[];
    disabledProviders?: string[];
    cooldowns?: Record<string, CooldownEntry>;
    selectedModels?: Record<string, string>;
    currentProviderId?: string;
    currentModelId?: string;
    now?: number;
}
export interface EvaluateMainAgentPermissionInput {
    current?: MainAgentPermissions | null;
    requested?: {
        mode?: string;
        grantedPaths?: string[];
    } | null;
    baselinePaths?: string[];
    reauthorizeBypass?: boolean;
}
export interface EvaluateMainAgentPermissionResult {
    permissions: MainAgentPermissions;
    downgradedBypass: boolean;
    bypassReauthorized: boolean;
}
export interface MainAgentTakeoverTarget {
    providerId: string;
    modelId?: string;
    label?: string;
    thinkingLevel?: ThinkingLevel;
    sessionId?: string;
    prompt?: string;
    cwd?: string;
}
export interface MainAgentTakeoverRequest {
    action: 'promote' | 'switch';
    target: MainAgentTakeoverTarget;
    permissions?: {
        mode?: string;
        grantedPaths?: string[];
    };
    reauthorizeBypass: boolean;
    compactedSummary: string;
    decisions: string[];
    maxReturnTokens?: number;
    sessionSnapshot?: Partial<SubagentCheckpoint>;
}
export interface MainAgentLockTransition {
    cwd: string;
    fromOwner: string;
    toOwner: string;
    steps: ['freeze', 'release', 'reacquire'];
}
export interface MainAgentHandoffPackage {
    handoffId: string;
    action: 'promote' | 'switch';
    fromRole: 'subagent';
    toRole: 'main';
    from: MainAgentIdentity;
    to: MainAgentIdentity;
    previousMain: MainAgentStandby;
    sessionSnapshot: SubagentCheckpoint;
    openPackets: MainAgentTaskBinding[];
    decisions: string[];
    writeDomains: MainAgentWriteDomainLease[];
    lockTransitions: MainAgentLockTransition[];
    permissions: MainAgentPermissions;
    quotaContext: {
        remainingCredits?: number;
        freeQuotaRemainingPct?: number;
        cooldowns: string[];
    };
    compactedSummary: string;
    compactedTokens: number;
    contractVersion: string;
    soloGuard: {
        active: boolean;
        architectureMode: AgentArchitectureMode;
    };
    deepseekGuard: {
        passed: boolean;
        previousMainForbiddenAsSubagent: boolean;
        targetForbidden: boolean;
    };
}
export interface MainAgentTakeoverInput {
    current: MainAgentState;
    request: MainAgentTakeoverRequest;
    providers: VisibleProviderSummary[];
    tasks?: TaskSnapshot[];
    cooldowns?: Record<string, CooldownEntry>;
    disabledProviders?: string[];
    selectedModels?: Record<string, string>;
    architectureMode?: AgentArchitectureMode;
    env?: NodeJS.ProcessEnv;
    now?: number;
}
export interface MainAgentTakeoverResult {
    nextState: MainAgentState;
    handoff: MainAgentHandoffPackage;
}
export interface MainAgentCompactReturn {
    mode: 'packet_only';
    contractVersion: string;
    packetId: string;
    taskId: string;
    sessionId?: string;
    status: SubagentReport['status'];
    accepted: boolean;
    reasons: string[];
    summary: string;
    tokenEstimate: number;
    maxTokens: number;
    truncated: boolean;
    changedPaths: string[];
    diffHash: string;
    artifacts: ArtifactRef[];
    tokens: {
        input: number;
        output: number;
        cached?: number;
    };
    failure?: SubagentReport['failure'];
    nextAction: 'continue' | 'retry' | 'escalate' | 'done';
    decisions?: string[];
}
export { assertMainAgentPacketDispatchAllowed, buildMainAgentCompactReturn, buildMainAgentView, collectMainAgentSelectedModels, createDefaultMainAgentPermissions, createDefaultMainAgentState, deriveDefaultMainAgentState, evaluateMainAgentPermissions, listMainAgentCandidates, mainAgentOwnerKey, normalizeMainAgentMaxTokens, normalizeMainAgentOperatingMode, normalizeMainAgentPath, normalizeMainAgentState, parseMainAgentTakeoverRequest, planMainAgentTakeover, } from './stateStore';
//# sourceMappingURL=mainAgent.d.ts.map