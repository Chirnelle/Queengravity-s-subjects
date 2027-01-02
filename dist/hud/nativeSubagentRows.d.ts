/**
 * Native Subagent Rows.
 *
 * Pure, dependency-light render helpers for the sidebar "Subagent Tasks"
 * mirror. Only relative imports are allowed here (bundle-hud.mjs constraint).
 */
import { HubPublicSnapshot, TaskSnapshot } from './types';
export interface NativeSubagentRowItem {
    taskId: string;
    title: string;
    status: TaskSnapshot['status'];
    providerLabel: string;
    modelLabel: string;
    badgeText: string;
    contextPct: number | null;
    isRunning: boolean;
    startedAt?: string;
    endedAt?: string;
}
export declare function computeTaskContextPct(task: TaskSnapshot): number | null;
export declare function toNativeSubagentRowItem(task: TaskSnapshot): NativeSubagentRowItem;
export declare function renderContextRingSvg(pct: number | null): string;
export declare function renderStatusGlyph(status: TaskSnapshot['status']): string;
export declare function renderNativeSubagentRow(item: NativeSubagentRowItem, opts?: {
    selected?: boolean;
}): string;
export declare function renderNativeSubagentGroup(opts: {
    groupId: string;
    heading?: string;
    items: NativeSubagentRowItem[];
    expanded: boolean;
    showAll: boolean;
    maxVisible?: number;
    selectedTaskId?: string | null;
}): string;
export type { HubPublicSnapshot };
//# sourceMappingURL=nativeSubagentRows.d.ts.map