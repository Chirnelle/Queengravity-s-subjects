import { type SwarmCapabilitiesSummary, type SwarmMemberPublicSummary, type SwarmMemberSpec, type SwarmMemberState, type SwarmMessage, type SwarmMessageKind, type SwarmPolicy, type SwarmPublicSnapshot, type SwarmRunPublicSummary } from './types';
export interface SwarmMemberExecutionContext {
    runId: string;
    sessionId: string;
    cwd?: string;
    member: SwarmMemberState;
    prompt: string;
    signal: AbortSignal;
    /** Callbacks exposed to the executing worker (API tools / HTTP). */
    postMessage: (input: {
        to: string[];
        kind: SwarmMessageKind;
        text: string;
        artifacts?: string[];
    }) => SwarmMessage;
    readMessages: (sinceSeq?: number, limit?: number) => SwarmMessage[];
    spawnHelper?: (spec: SwarmMemberSpec) => SwarmMemberPublicSummary;
}
export interface SwarmMemberExecutionResult {
    text: string;
    sessionId?: string;
    modifiedFiles?: string[];
    provider?: string;
}
export interface SwarmServiceOptions {
    hubDir?: string;
    now?: () => number;
    /** Returns true ONLY when the user manually enabled Swarm for this session in HUD. */
    isSwarmEnabled: (sessionId: string) => boolean;
    /** Returns current Swarm policy switches (exclusiveWrite, allowWorkerSpawn, etc.). */
    getSwarmPolicy?: (sessionId: string) => Partial<SwarmPolicy>;
    /** Returns effective architecture mode for this session ('solo' blocks Swarm). */
    getArchitectureMode?: (sessionId: string) => string;
    /** Returns true if the requested provider/engine is an IDE-type subagent (excluded from Swarm). */
    isIdeProvider?: (providerId: string) => boolean;
    /** Executes one turn of a Swarm member. */
    executeMember: (ctx: SwarmMemberExecutionContext) => Promise<SwarmMemberExecutionResult>;
    /** Optional change listener for live HUD snapshot updates. */
    onChange?: () => void;
}
export interface CreateSwarmRunInput {
    sessionId: string;
    title: string;
    goal: string;
    cwd?: string;
    members?: SwarmMemberSpec[];
    maxParallel?: number;
}
export declare class SwarmService {
    private readonly options;
    private readonly now;
    private readonly runs;
    private readonly recentRuns;
    constructor(options: SwarmServiceOptions);
    getCapabilities(sessionId: string): SwarmCapabilitiesSummary;
    private isEnabledForSession;
    private resolvePolicy;
    private assertSwarmAllowed;
    private assertNotIdeProvider;
    createRun(input: CreateSwarmRunInput): SwarmRunPublicSummary;
    addMember(runId: string, spec: SwarmMemberSpec, callerMemberName?: string): SwarmMemberPublicSummary;
    private addMemberInternal;
    postMessage(runId: string, input: {
        from: string;
        to: string[];
        kind: SwarmMessageKind;
        text: string;
        artifacts?: string[];
    }): SwarmMessage;
    readMessages(runId: string, sinceSeq?: number, limit?: number): SwarmMessage[];
    getRun(runId: string): SwarmRunPublicSummary | undefined;
    stopRun(runId: string, reason?: string): SwarmRunPublicSummary;
    waitForRun(runId: string, options?: {
        timeoutMs?: number;
        sinceSeq?: number;
    }): Promise<{
        run: SwarmRunPublicSummary;
        messages: SwarmMessage[];
        timedOut: boolean;
    }>;
    getPublicSnapshot(sessionId?: string): SwarmPublicSnapshot;
    dispose(): void;
    private requireRun;
    private pump;
    private runMemberTurn;
    private cascadeKillHelpers;
    private checkCompletion;
    private finishRun;
    private notifyChange;
    private summarizeMember;
    private summarizeRun;
}
//# sourceMappingURL=coordinator.d.ts.map