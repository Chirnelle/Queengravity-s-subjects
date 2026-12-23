/**
 * REQ-029 Slice 29-D — Read-only renderer host sessionId binder for HUD.
 *
 * Reuses the proven Antigravity conversationId extraction heuristics from
 * `src/contextUsagePreload.ts` (React Fiber named conversation props +
 * `[data-conversation-id]` / `[data-cascade-id]` DOM attributes) plus URL
 * fallback. Strictly read-only: never mutates host DOM and pauses observers
 * while `document.hidden` is true (REQ-007).
 */
export type HudScopeMode = 'session' | 'global';
export type HostSessionSource = 'dom' | 'fiber' | 'url' | 'none';
export interface ResolvedHostSession {
    sessionId: string | null;
    source: HostSessionSource;
}
export interface SessionBinderOptions {
    window: Window & typeof globalThis;
    document: Document;
    onSessionChange: (resolved: ResolvedHostSession) => void;
    throttleMs?: number;
    isPaused?: () => boolean;
}
export interface SessionBinderHandle {
    start(): void;
    stop(): void;
    refresh(): ResolvedHostSession;
    getCurrent(): ResolvedHostSession;
}
export declare function normalizeHudSessionId(raw: unknown): string | null;
export declare function resolveRendererSessionId(win: Window & typeof globalThis, doc: Document): ResolvedHostSession;
export declare function formatShortSessionId(sessionId: string | null | undefined): string;
export declare function createSessionBinder(options: SessionBinderOptions): SessionBinderHandle;
//# sourceMappingURL=sessionBinding.d.ts.map