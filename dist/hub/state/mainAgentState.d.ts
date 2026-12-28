/**
 * MainAgent state slice — constants, normalization, candidate listing, takeover
 * planning and compact-return builders. Pure functions only; re-exported by
 * ../stateStore for backward compatibility.
 */
import { type SubagentReport, type TaskPacket } from '../contractV1';
import type { AgentArchitectureMode, ArchitectureState, HubState, MainAgentCandidateView, MainAgentIdentity, MainAgentOperatingMode, MainAgentPermissions, MainAgentPublicSnapshot, MainAgentState, ThinkingLevel, VisibleProviderSummary } from '../types';
import type { EvaluateMainAgentPermissionInput, EvaluateMainAgentPermissionResult, ListMainAgentCandidatesInput, MainAgentCompactReturn, MainAgentTakeoverInput, MainAgentTakeoverRequest, MainAgentTakeoverResult } from '../mainAgent';
export declare const MAIN_AGENT_STATE_VERSION: 1;
export declare const DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS = 800;
export declare const MAIN_AGENT_MIN_RETURN_TOKENS = 64;
export declare const MAIN_AGENT_MAX_RETURN_TOKENS = 3200;
export declare function normalizeMainAgentMaxTokens(value: unknown, fallback?: number): number;
export declare function normalizeMainAgentOperatingMode(value: unknown): MainAgentOperatingMode | null;
export declare function normalizeMainAgentPath(value: unknown): string;
export declare function mainAgentOwnerKey(identity: Pick<MainAgentIdentity, 'providerId' | 'modelId'>): string;
export declare function createDefaultMainAgentPermissions(): MainAgentPermissions;
export declare function createDefaultMainAgentState(seed?: {
    modelId?: string;
    thinkingLevel?: ThinkingLevel;
    sessionId?: string;
    cwd?: string;
}): MainAgentState;
export declare function deriveDefaultMainAgentState(hubState: Pick<HubState, 'deepseek' | 'providerSettings' | 'workbuddySources'>): MainAgentState;
/** Normalize persisted MainAgent state; returns undefined when no state was persisted. */
export declare function normalizeMainAgentState(raw: unknown, fallback?: MainAgentState): MainAgentState | undefined;
export declare function collectMainAgentSelectedModels(hubState: Pick<HubState, 'providerSettings' | 'workbuddySources'>): Record<string, string>;
/** Every configured, non-DeepSeek subagent provider is a takeover candidate; availability is annotated. */
export declare function listMainAgentCandidates(input: ListMainAgentCandidatesInput): MainAgentCandidateView[];
export declare function buildMainAgentView(input: {
    state: HubState;
    providers: VisibleProviderSummary[];
    env?: NodeJS.ProcessEnv;
    now?: number;
}): MainAgentPublicSnapshot;
/**
 * Re-evaluate permissions during handoff. Never escalates permissions; bypassPermissions
 * must be explicitly re-authorized and is otherwise downgraded to acceptEdits.
 */
export declare function evaluateMainAgentPermissions(input: EvaluateMainAgentPermissionInput): EvaluateMainAgentPermissionResult;
/** Flexible parser for HTTP/IPC takeover payloads (nested target/sessionSnapshot or flat aliases). */
export declare function parseMainAgentTakeoverRequest(raw: unknown): MainAgentTakeoverRequest;
/**
 * Promote any available subagent to unified MainAgent role with lossless continuity:
 * task IDs/packet IDs, session snapshot, non-escalated permissions, and write-domain
 * lock ownership transfer. Solo/DeepSeek guards are re-evaluated on every handoff.
 */
export declare function planMainAgentTakeover(input: MainAgentTakeoverInput): MainAgentTakeoverResult;
/** Re-assert Solo/DeepSeek dispatch guards with MainAgent write-domain context. */
export declare function assertMainAgentPacketDispatchAllowed(packet: TaskPacket, ctx?: {
    env?: NodeJS.ProcessEnv;
    dirs?: string[];
    lockedTarget?: string | null;
    mainModel?: string;
    architectureMode?: AgentArchitectureMode | string | null;
    architectureState?: ArchitectureState | null;
    soloMode?: boolean;
    mainAgentState?: MainAgentState;
}): void;
/** Build the bounded, sanitized packet-only return handed back to the Main Agent. */
export declare function buildMainAgentCompactReturn(input: {
    report: SubagentReport;
    acceptance?: {
        accepted: boolean;
        reasons: string[];
    };
    maxTokens?: number;
    rawText?: string;
    decisions?: string[];
    blind?: boolean;
}): MainAgentCompactReturn;
//# sourceMappingURL=mainAgentState.d.ts.map