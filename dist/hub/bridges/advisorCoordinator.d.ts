import type { ResolveDeps } from '../config';
import type { HubStateStore } from '../stateStore';
import { type AdvisorPublicLeadScope, type AdvisorPublicSnapshot, type ArchitectureState } from '../types';
import type { WorkspaceLock } from '../workspaceLock';
import { type BossFactsV1 } from './advisorFacts';
import { type PublicManagerWorkItem } from './advisorManager';
export declare const ADVISOR_FACTS_PUSH_TIMEOUT_MS = 1500;
export interface AdvisorPreviousArchitecturePayload {
    sessionId: string;
    hadOverride: boolean;
    sessionArchitecture: ArchitectureState | null;
    effectiveArchitecture: ArchitectureState;
}
export interface AdvisorLeadExitPayload {
    hadOverride?: boolean;
    architecture?: ArchitectureState | null;
}
export interface AdvisorFactsPushResult {
    ok: boolean;
    factsId: string;
    factsSha256: string;
    status?: number;
    code?: string;
    error?: string;
}
export interface AdvisorCoordinatorOptions {
    store: HubStateStore;
    hubDir: string;
    instance: string;
    workspacePath?: string;
    env?: NodeJS.ProcessEnv;
    fetch?: typeof fetch;
    now?: () => number;
    allowWriteEdits?: boolean;
    allowUnattendedExecutor?: boolean;
    allowDirectSimpleTasks?: boolean;
    runtimeFilePath?: string;
    lock?: WorkspaceLock;
    resolveDeps?: ResolveDeps;
    managerStoreFilePath?: string;
    processedFilePath?: string;
}
export declare class AdvisorCoordinator {
    private readonly store;
    private readonly hubDir;
    private readonly instance;
    private readonly env?;
    private readonly fetchImpl?;
    private readonly now;
    private allowWriteEdits;
    private allowWriteEditsExplicit;
    private readonly allowUnattendedExecutor;
    private readonly allowDirectSimpleTasks;
    private readonly runtimeFilePath?;
    private readonly lock?;
    private readonly resolveDeps?;
    private readonly managerStoreFilePath?;
    private readonly processedFilePath?;
    private workspacePath;
    private bridge;
    private managerQueue;
    private readonly leadScopes;
    private previousGlobalArchitectureMode;
    private readonly recentExecutions;
    private lastFacts;
    private lastFactsPushAt;
    private lastFactsPushError;
    private pendingConfirmationItems;
    private wakeInFlight;
    constructor(options: AdvisorCoordinatorOptions);
    private leadStateFilePath;
    private persistLeadState;
    private restorePersistedLeadState;
    private getManagerMode;
    private normalizeWorkspaceInput;
    private ensureBridge;
    private requireInitialized;
    private recordExecution;
    private recordExecutionIfMissing;
    private requireValidSessionId;
    private findScopeForSession;
    private getAllowedLeadSessionIdsOrNull;
    private isSessionInAnyLeadScope;
    private defaultLeadSessionId;
    private resolveSessionForFacts;
    private assertWorkspaceArgMatches;
    private getGlobalArchitectureMode;
    /** Gemini Lead is orthogonal to execution architecture: never overwrite global architecture mode. */
    private ensureGlobalBossMode;
    private capturePreviousArchitecture;
    private previousPayload;
    private publicScope;
    private ensureSoloPermits;
    getStatus(): AdvisorPublicSnapshot;
    getSnapshotSummary(): AdvisorPublicSnapshot;
    getFacts(opts?: {
        sessionId?: string;
    }): BossFactsV1;
    pushFacts(opts?: {
        sessionId?: string;
        facts?: BossFactsV1;
    }): Promise<AdvisorFactsPushResult>;
    pollOnce(opts?: {
        workspacePath?: string;
        sessionId?: string;
    }): Promise<{
        ok: boolean;
        handled: boolean;
        directiveId: string | null;
        status: string;
        code: string | null;
        factsPushed?: boolean;
    }>;
    /** REQ-047 — local HUD one-click user confirmation & release, followed by immediate pollOnce. */
    confirmDirective(directiveId: string): Promise<{
        ok: boolean;
        directiveId: string;
        status?: string;
        code?: string;
        error?: string;
    }>;
    /** REQ-047 — local HUD one-click user rejection of a pending directive proposal. */
    rejectDirective(directiveId: string): Promise<{
        ok: boolean;
        directiveId: string;
        status?: string;
        code?: string;
        error?: string;
    }>;
    wake(opts?: {
        directiveId?: string;
        workspacePath?: string;
    }): {
        ok: boolean;
        woke: boolean;
        directiveId: string | null;
        reason?: string;
    };
    enable(opts?: {
        workspacePath?: string;
    }): {
        ok: boolean;
        status: AdvisorPublicSnapshot;
    };
    disable(): {
        ok: boolean;
        status: AdvisorPublicSnapshot;
    };
    setAllowWriteEdits(enabled: boolean): {
        ok: true;
        allowWriteEdits: boolean;
        status: AdvisorPublicSnapshot;
    };
    emergencyStop(reason?: string): {
        ok: boolean;
        status: AdvisorPublicSnapshot;
    };
    leadEnter(input: {
        sessionId?: unknown;
        workspacePath?: unknown;
    }): Promise<{
        ok: true;
        sessionId: string;
        workspaceId: string;
        architectureMode: 'boss';
        bridgeEnabled: boolean;
        factsId: string;
        factsSha256: string;
        factsPushed: boolean;
        previousArchitecture: AdvisorPreviousArchitecturePayload;
        scope: AdvisorPublicLeadScope;
    }>;
    leadRegisterFork(input: {
        parentSessionId?: unknown;
        forkSessionId?: unknown;
        workspacePath?: unknown;
    }): {
        ok: true;
        parentSessionId: string;
        forkSessionId: string;
        alreadyRegistered: boolean;
        workspaceId: string;
        previousArchitecture: AdvisorPreviousArchitecturePayload;
        scope: AdvisorPublicLeadScope;
    };
    leadExit(input: {
        sessionId?: unknown;
        workspacePath?: unknown;
        restoreArchitecture?: unknown;
        previousArchitecture?: unknown;
    }): Promise<{
        ok: true;
        restored: boolean;
        restoredSessions: string[];
        recoveredFromSnapshot?: boolean;
        bridgeEnabled: boolean;
        activeScopes: number;
        workspaceId: string | null;
    }>;
    private resolveManagerScope;
    hasClaimedManagerDirective(sessionId?: string | null): boolean;
    getManagerInbox(opts?: {
        sessionId?: string | null;
    }): {
        ok: true;
        workspaceId: string;
        items: PublicManagerWorkItem[];
        counts: {
            pending: number;
            claimed: number;
            terminal: number;
        };
        managerMode: 'main_agent_required' | 'unattended_executor';
        leadScoped: boolean;
    };
    claimManagerItem(input: {
        directiveId?: unknown;
        sessionId?: unknown;
    }): {
        ok: true;
        item: PublicManagerWorkItem;
        counts: {
            pending: number;
            claimed: number;
            terminal: number;
        };
        facts: {
            factsId: string;
            factsSha256: string;
        } | null;
    };
    private normalizeModifiedPaths;
    reportManagerItem(input: {
        directiveId?: unknown;
        sessionId?: unknown;
        status?: unknown;
        summary?: unknown;
        modifiedPaths?: unknown;
        code?: unknown;
    }): Promise<{
        ok: true;
        reported: true;
        item: PublicManagerWorkItem;
        counts: {
            pending: number;
            claimed: number;
            terminal: number;
        };
        factsId: string | null;
        factsSha256: string | null;
        factsPushed: boolean;
    }>;
    stop(): void;
}
//# sourceMappingURL=advisorCoordinator.d.ts.map