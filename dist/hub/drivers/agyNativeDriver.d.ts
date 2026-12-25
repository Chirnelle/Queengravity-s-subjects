export interface AgyNativeModel {
    slug: string;
    tier?: 'pro' | 'flash' | 'flash_lite';
    displayName?: string;
}
export interface AgyNativeRunInput {
    prompt: string;
    cwd: string;
    modelSlug?: string;
    mode?: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    binPath?: string;
}
export interface AgyNativeRunResult {
    ok: boolean;
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    spawnError?: string;
    sessionId?: string;
    modelSlug?: string;
    finalText: string;
    events: unknown[];
    tokenUsage: {
        inputTokens?: number;
        outputTokens?: number;
        totalTokens?: number;
    };
    durationMs: number;
    billingDomain: 'antigravity_native';
    quotaExhausted: boolean;
    rateLimited: boolean;
    failureKind?: string;
    stderr: string;
}
export interface AgyInvocation {
    command: string;
    args: string[];
    shell: boolean;
    display: string;
}
export declare function resolveAgyBin(env?: NodeJS.ProcessEnv, explicit?: string): string;
export declare function buildAgyArgs(input: {
    prompt: string;
    modelSlug?: string;
    mode?: string;
    outputFormat?: string;
}): string[];
export declare function resolveAgyInvocation(binPath: string | undefined, args: string[], env?: NodeJS.ProcessEnv): AgyInvocation;
export declare function parseAgyStreamJson(stdout: string): {
    events: unknown[];
    finalText: string;
    sessionId?: string;
    modelSlug?: string;
    tokenUsage: {
        inputTokens?: number;
        outputTokens?: number;
        totalTokens?: number;
    };
};
export declare function classifyAgyFailure(result: {
    exitCode: number | null;
    timedOut: boolean;
    spawnError?: string;
    stderr: string;
    finalText?: string;
}): {
    quotaExhausted: boolean;
    rateLimited: boolean;
    failureKind?: string;
};
export declare function runAgyNative(input: AgyNativeRunInput): Promise<AgyNativeRunResult>;
export declare function discoverAgyModels(binPath?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number): Promise<{
    available: boolean;
    models: AgyNativeModel[];
    error?: string;
    raw?: string;
}>;
export declare function runAgyUsage(binPath?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number): Promise<{
    available: boolean;
    raw: string;
    exhausted: boolean;
    error?: string;
}>;
//# sourceMappingURL=agyNativeDriver.d.ts.map