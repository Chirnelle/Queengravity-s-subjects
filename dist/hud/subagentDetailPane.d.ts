import { HubPublicSnapshot, TaskDetailPayload } from './types';
export interface SubagentDetailPaneDeps {
    doc: Document;
    win: Window;
    fetchTaskDetail: (taskId: string) => Promise<TaskDetailPayload | null>;
    onSendMessage: (taskId: string, message: string) => Promise<{
        ok?: boolean;
        error?: string;
    } | null>;
    onAbortTask: (taskId: string) => Promise<void> | void;
    onStateChange?: () => void;
}
export interface SubagentDetailPaneController {
    open(taskId: string): void;
    close(): void;
    updateSnapshot(snapshot: HubPublicSnapshot | null): void;
    getOpenTaskId(): string | null;
    destroy(): void;
}
export declare function formatWorked(startedAt?: string, endedAt?: string): string;
export declare function formatInlineCode(text: string): string;
export declare function renderDiffHtml(diff: string): string;
export declare function createSubagentDetailPane(deps: SubagentDetailPaneDeps): SubagentDetailPaneController;
//# sourceMappingURL=subagentDetailPane.d.ts.map