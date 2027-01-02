/**
 * Sidebar Subagent Mirror.
 *
 * Mounts a React-safe sibling container next to the host app's native
 * "Subagents" sidebar section and mirrors live hub subagent tasks into it.
 * Only relative imports are allowed here (bundle-hud.mjs constraint).
 */
import { HubPublicSnapshot, TaskSnapshot } from './types';
export interface SidebarSubagentMirrorDeps {
    doc: Document;
    win: Window;
    onOpenTask: (taskId: string) => void;
    getSelectedTaskId?: () => string | null;
    debounceMs?: number;
}
export interface SidebarSubagentMirrorController {
    updateSnapshot(snapshot: HubPublicSnapshot | null): void;
    scanNow(): void;
    destroy(): void;
}
/**
 * Locates the native sidebar "Subagents" header (or its small section wrapper)
 * while ignoring anything rendered by the hub itself.
 */
export declare function findNativeSubagentsAnchor(doc: Document): Element | null;
/** Active (running/queued) tasks first, then newest activity first; capped at 20. */
export declare function selectSidebarSubagentTasks(snapshot: HubPublicSnapshot | null): TaskSnapshot[];
export declare function createSidebarSubagentMirror(deps: SidebarSubagentMirrorDeps): SidebarSubagentMirrorController;
//# sourceMappingURL=sidebarSubagentMirror.d.ts.map