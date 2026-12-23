import { HubPublicSnapshot, TaskDetailPayload, TaskSnapshot } from './types';
export declare const RECENT_TASK_LIMIT = 5;
export declare const TASK_THINKING_UNAVAILABLE = "\u8BE5\u4F9B\u5E94\u5546\u672A\u8FD4\u56DE\u601D\u8003\u8FC7\u7A0B";
/** HUD state for the task detail overlay; preserved across popover rerenders. */
export interface TaskDetailUiState {
    taskId: string;
    loading?: boolean;
    detail?: TaskDetailPayload;
    error?: string;
    sendBusy?: boolean;
    sendError?: string;
    sendNotice?: string;
    draft?: string;
}
export declare function taskTitle(task: Partial<TaskSnapshot> | null | undefined): string;
export declare function taskStatusLabel(status: TaskSnapshot['status'] | string | undefined): string;
/** Format an ISO timestamp as local `MM-DD HH:mm:ss`; empty/invalid -> ''. */
export declare function formatTaskTime(iso: string | undefined): string;
/** Contract UI v3.6 §2 — format saved tokens for the subtle compaction history pill. */
export declare function formatCompactedSavedTokens(savedTokensEst: number | undefined): string;
/** Contract UI v3.6 §2 — subtle gray pill `Compressed ×N · 省 ~Xk` for compacted runs. */
export declare function renderCompactionBadge(run: {
    compactionCount?: number;
    savedTokensEst?: number;
} | null | undefined): string;
/** Aggregate compaction metrics for a provider's task history rows. */
export declare function providerCompactionSummary(snapshot: HubPublicSnapshot | null, providerId: string): {
    compactionCount: number;
    savedTokensEst: number;
} | null;
export declare function activeTasks(snapshot: HubPublicSnapshot | null, providerId?: string): TaskSnapshot[];
export declare function recentTasks(snapshot: HubPublicSnapshot | null, providerId?: string): TaskSnapshot[];
export declare function renderTaskDetail(state: TaskDetailUiState, snapshot: TaskSnapshot | undefined): string;
/** Bottom task drawer: active subagents + running/queued tasks first, then the most recent finished. */
export declare function renderTaskDrawer(snapshot: HubPublicSnapshot | null, now: number, providerId?: string, detailState?: TaskDetailUiState | null): string;
//# sourceMappingURL=taskDrawer.d.ts.map