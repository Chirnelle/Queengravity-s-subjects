import type { FreeAuthFlowKind, FreeProviderAuthExtraField } from './freeProviderCatalog';
import type { ApiFormat } from './types';
export type FreeAuthPhase = 'awaiting_user' | 'exchanging' | 'verifying' | 'enrolled' | 'failed' | 'cancelled' | 'timed_out';
export interface FreeAuthPublicSession {
    sessionId: string;
    providerId: string;
    label: string;
    kind: FreeAuthFlowKind;
    phase: FreeAuthPhase;
    promptUser: boolean;
    steps: string[];
    extraFields?: FreeProviderAuthExtraField[];
    expiresAt: number;
    errorCode?: string;
    errorMessage?: string;
    modelCount?: number;
}
export interface FreeAuthVerifyInput {
    providerId: string;
    baseUrl: string;
    apiFormat: ApiFormat;
    apiKey: string;
    accountId?: string;
}
export interface FreeAuthVerifyResult {
    ok: boolean;
    models?: Array<{
        id: string;
        contextWindow?: number;
        isFree?: boolean;
    }>;
    errorCode?: string;
    errorMessage?: string;
}
export interface FreeAuthEnrollInput extends FreeAuthVerifyInput {
    label: string;
    models?: FreeAuthVerifyResult['models'];
}
export interface FreeAuthEnrollResult {
    ok: boolean;
    errorCode?: string;
    errorMessage?: string;
}
export interface FreeProviderAuthDeps {
    verifyKey(input: FreeAuthVerifyInput): Promise<FreeAuthVerifyResult>;
    enroll(input: FreeAuthEnrollInput): Promise<FreeAuthEnrollResult>;
    fetch?: typeof fetch;
    now?: () => number;
    timeoutMs?: number;
    onChange?: (session: FreeAuthPublicSession | null) => void;
}
export declare class FreeProviderAuthManager {
    private readonly verifyKey;
    private readonly enroll;
    private readonly fetchFn;
    private readonly now;
    private readonly timeoutMs;
    private readonly onChange?;
    private active;
    private disposed;
    constructor(deps: FreeProviderAuthDeps);
    start(providerId: string): Promise<{
        ok: boolean;
        errorCode?: string;
        session?: FreeAuthPublicSession;
        openUrl?: string;
    }>;
    submitManual(sessionId: string, input: {
        apiKey?: unknown;
        accountId?: unknown;
    }): Promise<{
        ok: boolean;
        errorCode?: string;
        session?: FreeAuthPublicSession;
    }>;
    cancel(sessionId?: string): {
        ok: boolean;
        errorCode?: string;
        session?: FreeAuthPublicSession;
    };
    getPublicSession(): FreeAuthPublicSession | null;
    getOpenUrl(sessionId?: string): string | null;
    dispose(): void;
    private runVerifyAndEnroll;
    private startLoopbackServer;
    private handleCallbackRequest;
    private exchangeCodeAndEnroll;
    private failExchange;
    private respond;
    private handleTimeout;
    private expireIfNeeded;
    private isTerminal;
    private isCurrent;
    private notify;
    private clonePublic;
    private clearTimer;
    private closeSessionTransport;
    private closeServer;
    private cleanupActive;
}
//# sourceMappingURL=freeProviderAuth.d.ts.map