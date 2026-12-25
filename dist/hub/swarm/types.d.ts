/**
 * REQ-059 — Subject Harness Swarm types, policy defaults, and error codes.
 * Node stdlib only; no Electron imports.
 */
export type SwarmMemberStatus = 'waiting' | 'working' | 'done' | 'blocked' | 'killed';
export type SwarmRunStatus = 'running' | 'completed' | 'stopped' | 'failed' | 'timeout';
export type SwarmMessageKind = 'brief' | 'update' | 'question' | 'handoff' | 'review' | 'blocker' | 'done';
export interface SwarmPolicy {
    /** Default true: concurrent writers must have disjoint writeDomain / allowedPaths. */
    exclusiveWrite: boolean;
    /** Default false: only Main Agent may add/remove members unless toggled on. */
    allowWorkerSpawn: boolean;
    /** Maximum concurrently working members in one Swarm run (default 3). */
    maxParallel: number;
    /** Total member hard cap per Swarm run (default 6). */
    maxMembers: number;
    /** Max helpers a single primary worker (depth=0) may spawn (default 2). */
    maxHelpersPerWorker: number;
    /** Max consecutive back-and-forth ping-pong rounds between any pair (default 3). */
    maxPingPongRounds: number;
    /** Global message budget per Swarm run (default 24). */
    maxMessages: number;
    /** Overall Swarm run timeout in ms (default 15 minutes). */
    timeoutMs: number;
}
export declare const DEFAULT_SWARM_POLICY: Readonly<SwarmPolicy>;
export interface SwarmMessage {
    seq: number;
    ts: number;
    from: string;
    to: string[];
    kind: SwarmMessageKind;
    text: string;
    artifacts?: string[];
}
export interface SwarmMemberSpec {
    name: string;
    role: string;
    brief: string;
    provider?: string;
    tier?: 'tier_fast' | 'tier_standard' | 'tier_reasoning';
    readOnly?: boolean;
    writeDomain?: string;
    allowedPaths?: string[];
    permissionMode?: string;
}
export interface SwarmMemberState {
    name: string;
    role: string;
    brief: string;
    provider?: string;
    tier: 'tier_fast' | 'tier_standard' | 'tier_reasoning';
    depth: 0 | 1;
    parentName?: string;
    spawnedHelpers: string[];
    readOnly: boolean;
    writeDomain: string;
    allowedPaths: string[];
    status: SwarmMemberStatus;
    currentActivity: string;
    lastSeenSeq: number;
    sessionId?: string;
    turns: number;
    updatedAt: number;
    error?: string;
}
export interface SwarmMemberPublicSummary {
    name: string;
    role: string;
    provider?: string;
    tier: string;
    depth: 0 | 1;
    parentName?: string;
    readOnly: boolean;
    writeDomain: string;
    allowedPaths: string[];
    status: SwarmMemberStatus;
    currentActivity: string;
    turns: number;
    updatedAt: number;
    error?: string;
}
export interface SwarmRunPublicSummary {
    runId: string;
    sessionId: string;
    title: string;
    goal: string;
    status: SwarmRunStatus;
    policy: SwarmPolicy;
    messageCount: number;
    maxMessages: number;
    createdAt: number;
    updatedAt: number;
    endedAt?: number;
    stopReason?: string;
    members: SwarmMemberPublicSummary[];
    recentMessages: SwarmMessage[];
}
export interface SwarmPublicSnapshot {
    activeRuns: SwarmRunPublicSummary[];
    recentRuns: SwarmRunPublicSummary[];
}
export interface SwarmCapabilitiesSummary {
    enabled: boolean;
    exclusiveWrite: boolean;
    allowWorkerSpawn: boolean;
    activeRuns: number;
    excludedDrivers: string[];
    hint?: string;
}
export type SwarmErrorCode = 'SWARM_DISABLED' | 'SWARM_SOLO_FORBIDDEN' | 'SWARM_SESSION_LIMIT' | 'SWARM_IDE_EXCLUDED' | 'SWARM_WRITE_CONFLICT' | 'SWARM_SPAWN_FORBIDDEN' | 'SWARM_SPAWN_DEPTH_EXCEEDED' | 'SWARM_HELPER_LIMIT' | 'SWARM_MEMBER_LIMIT' | 'SWARM_PRIVILEGE_ESCALATION' | 'SWARM_MESSAGE_LIMIT' | 'SWARM_PINGPONG_LIMIT' | 'SWARM_INVALID_INPUT' | 'SWARM_NOT_FOUND';
export declare class SwarmError extends Error {
    readonly code: SwarmErrorCode;
    readonly status: number;
    readonly hint?: string;
    readonly details?: Record<string, unknown>;
    constructor(code: SwarmErrorCode, message: string, options?: {
        status?: number;
        hint?: string;
        details?: Record<string, unknown>;
    });
}
export declare const SWARM_EXCLUDED_DRIVERS: ReadonlySet<string>;
/** IDE-type subagents execute in external IDEs and are excluded from Swarm mode. */
export declare function isSwarmExcludedDriver(driver?: string, category?: string): boolean;
export declare function normalizeSwarmPolicy(raw?: Partial<SwarmPolicy>): SwarmPolicy;
//# sourceMappingURL=types.d.ts.map