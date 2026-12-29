import { type ResolveDeps } from '../config';
import { type CdpBrowserManager } from '../browser/cdpBrowser';
import { type AuthBrowserManager } from '../browser/authBrowserManager';
import type { LocalToolWebBridge } from '../drivers/apiAgentTools';
import type { HubStateStore } from '../stateStore';
import { type CandidateAttemptOutcome, type CandidateExecutionContext } from './fallbackGuard';
/** Placeholder API key used for local no-auth providers (no key required). */
export declare const LOCAL_NO_AUTH_PLACEHOLDER = "local";
export declare function resolveRunWebBridge(params: {
    webAccess?: boolean;
    webMode?: 'fetch' | 'browser' | 'auth_browser';
    store: HubStateStore;
    resolveDeps: ResolveDeps;
    cdpBrowser?: CdpBrowserManager;
    authBrowser?: AuthBrowserManager;
}): LocalToolWebBridge | undefined;
export declare function runApiCandidate(ctx: CandidateExecutionContext): Promise<CandidateAttemptOutcome>;
//# sourceMappingURL=apiExecutor.d.ts.map