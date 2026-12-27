/**
 * Inline Thinking-Stream Subagent View (Scheme B).
 *
 * Non-destructively augments Antigravity's conversation / thinking timeline
 * whenever a `subagent-hub` MCP tool step (`offload_fast_task`,
 * `delegate_heavy_subagent`, `submit_and_wait`, `swarm_control`) appears,
 * rendering a native-style collapsible subagent card right alongside the step.
 *
 * React-safe: never mutates children or attributes of React-managed host nodes.
 * Bindings are tracked in a WeakMap and mounted as sibling elements that are
 * automatically cleaned up when the host step unmounts or on `destroy()`.
 */
import { HubPublicSnapshot } from './types';
export interface InlineSubagentViewDeps {
    doc: Document;
    win: Window;
    ipc?: {
        invoke?: (channel: string, ...args: unknown[]) => Promise<unknown>;
    };
    onOpenTaskDetail?: (taskId: string) => void;
    onAbortTask?: (taskId: string) => Promise<void> | void;
    now?: () => number;
    debounceMs?: number;
}
export interface InlineSubagentViewController {
    updateSnapshot(snapshot: HubPublicSnapshot | null): void;
    scanNow(): void;
    destroy(): void;
}
export declare function createInlineSubagentView(deps: InlineSubagentViewDeps): InlineSubagentViewController;
//# sourceMappingURL=inlineSubagentView.d.ts.map