import type { AdvisorDirectiveV1 } from './advisorDirectiveBridge';
export interface ManagerReportInput {
    status: 'COMPLETED' | 'FAILED' | 'ABORTED';
    code?: string;
    summary: string;
    modifiedPaths?: string[];
}
export interface StoredManagerWorkItem {
    directiveId: string;
    chainId: string;
    sessionId?: string;
    workspaceId: string;
    kind: 'task_packet';
    objective: string;
    acceptanceCriteria: string[];
    writeDomain: string;
    allowedPaths: string[];
    permissionMode: 'plan' | 'acceptEdits';
    snapshotHash: string;
    hopCount: number;
    maxHops: number;
    budget?: {
        maxCostUsd?: number;
        maxWallTimeMs?: number;
    };
    targetDriver?: 'api_agent' | 'cli_subagent';
    status: 'pending' | 'claimed' | 'completed' | 'failed' | 'aborted';
    createdAt: string;
    updatedAt: string;
    claimedBy: string | null;
    claimedAt: string | null;
    factsSha256?: string | null;
    report?: {
        status: 'COMPLETED' | 'FAILED' | 'ABORTED';
        code?: string;
        summary: string;
        modifiedPaths?: string[];
        reportedAt: string;
    } | null;
}
export interface PublicManagerWorkItem extends Omit<StoredManagerWorkItem, 'workspaceId'> {
    itemId: string;
    workspaceId: string;
    instructions: string[];
}
export declare const MANAGER_INSTRUCTIONS: string[];
export interface AdvisorManagerQueueOptions {
    workspacePath: string;
    storeFilePath?: string;
    now?: () => number;
}
export declare class AdvisorManagerQueue {
    private readonly storeFilePath?;
    private readonly now;
    private readonly workspaceId;
    private readonly workspacePath;
    private items;
    constructor(options: AdvisorManagerQueueOptions);
    private iso;
    private load;
    private save;
    private prune;
    has(directiveId: string): boolean;
    get(directiveId: string): StoredManagerWorkItem | undefined;
    enqueue(directive: AdvisorDirectiveV1, opts?: {
        factsSha256?: string | null;
    }): StoredManagerWorkItem;
    list(opts?: {
        sessionIds?: ReadonlySet<string> | null;
        includeTerminal?: boolean;
        limit?: number;
    }): PublicManagerWorkItem[];
    claim(directiveId: string, claimedBy: string): PublicManagerWorkItem;
    assertClaimOwner(directiveId: string, caller: string): StoredManagerWorkItem;
    markReported(directiveId: string, caller: string, report: ManagerReportInput): StoredManagerWorkItem;
    abortScope(sessionIds: ReadonlySet<string>): StoredManagerWorkItem[];
    counts(): {
        pending: number;
        claimed: number;
        terminal: number;
    };
    toPublic(item: StoredManagerWorkItem): PublicManagerWorkItem;
}
//# sourceMappingURL=advisorManager.d.ts.map