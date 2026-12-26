/**
 * REQ-010 — Hardened sandboxed `api_agent` executor for web-sourced directives.
 *
 * Security invariants:
 *  - Requires BOSS architecture for the directive session and rejects Solo.
 *  - Forces `allowShell: false`, never spawns CLI/WorkBuddy subprocesses.
 *  - `plan`: read-only local tools (`list_dir`, `read_file`) only.
 *  - `acceptEdits`: allowed only when `allowWriteEdits === true`; writes are
 *    strictly confined to `writeDomain` / `allowedPaths` with realpath checks.
 *  - Acquires WorkspaceLock; `maxTurns <= 8`; wall time <= 300s.
 *  - Never targets DeepSeek candidates.
 */
import type { ResolveDeps } from '../config';
import type { HubStateStore } from '../stateStore';
import { WorkspaceLock } from '../workspaceLock';
import { type DirectiveExecutionInput, type DirectiveExecutionOutput } from './advisorDirectiveBridge';
export interface AdvisorExecutorDeps {
    store: HubStateStore;
    workspacePath: string;
    allowWriteEdits?: boolean | (() => boolean);
    env?: NodeJS.ProcessEnv;
    fetch?: typeof fetch;
    lock?: WorkspaceLock;
    resolveDeps?: ResolveDeps;
    now?: () => number;
}
export declare function isRelativePathWithin(rel: string, allowed: string): boolean;
export declare function createAdvisorDirectiveExecutor(deps: AdvisorExecutorDeps): (input: DirectiveExecutionInput) => Promise<DirectiveExecutionOutput>;
//# sourceMappingURL=advisorExecutor.d.ts.map