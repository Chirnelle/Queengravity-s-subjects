/**
 * REQ-011 — idle auto-unload for local model endpoints and managed processes.
 *
 * Local providers (Ollama, LM Studio, llama.cpp, vLLM, ...) are normally external
 * HTTP servers configured in providers.json. The primary unload strategy is an
 * Ollama `keep_alive: 0` request; managed child processes can register a stopper
 * hook. No credentials are ever sent to unload endpoints.
 */
export type IdleShutdownCategory = 'local' | 'cli' | 'ide';
export interface LocalModelIdleConfig {
    enabled: boolean;
    idleTimeoutMs: number;
    cliEnabled?: boolean;
    cliIdleTimeoutMs?: number;
    ideEnabled?: boolean;
    ideIdleTimeoutMs?: number;
}
export declare const LOCAL_MODEL_IDLE_TIMEOUT_MIN_MS = 60000;
export declare const LOCAL_MODEL_IDLE_TIMEOUT_MAX_MS: number;
export declare const DEFAULT_LOCAL_MODEL_IDLE_TIMEOUT_MS: number;
export declare const DEFAULT_CLI_IDLE_TIMEOUT_MS: number;
export declare const DEFAULT_IDE_IDLE_TIMEOUT_MS: number;
export declare const DEFAULT_LOCAL_MODEL_IDLE_CONFIG: LocalModelIdleConfig;
export declare const DEFAULT_LOCAL_MODEL_CHECK_INTERVAL_MS = 30000;
export declare const LOCAL_MODEL_UNLOAD_TIMEOUT_MS = 5000;
export interface LocalModelProviderStatus {
    providerId: string;
    endpoint?: string;
    category?: IdleShutdownCategory;
    models: string[];
    inFlight: number;
    lastActivityAt: number | null;
    lastUnloadAt: number | null;
    lastUnloadReason?: string;
    lastUnloadError?: string;
    hasManagedStopper: boolean;
    nextUnloadAt: number | null;
}
export interface LocalModelLifecyclePublicSnapshot {
    config: LocalModelIdleConfig;
    providers: LocalModelProviderStatus[];
    updatedAt: number;
}
export interface LocalUnloadResult {
    providerId: string;
    modelId?: string;
    unloaded: boolean;
    status: 'unloaded' | 'busy' | 'skipped' | 'unsupported' | 'error';
    reason?: string;
    error?: string;
}
export interface LocalModelLifecycleOptions {
    config?: Partial<LocalModelIdleConfig> | Record<string, unknown> | null;
    checkIntervalMs?: number;
    now?: () => number;
    fetch?: typeof fetch;
    onStateChange?: (snapshot: LocalModelLifecyclePublicSnapshot) => void;
    unloadTimeoutMs?: number;
    resolveEndpoint?: (providerId: string) => string | undefined;
}
export declare function normalizeLocalModelIdleConfig(input?: Partial<LocalModelIdleConfig> | Record<string, unknown> | null, base?: LocalModelIdleConfig): LocalModelIdleConfig;
/** Only loopback / RFC1918 private endpoints may receive unload requests. */
export declare function isLoopbackOrPrivateLocalEndpoint(endpoint: string | undefined | null): boolean;
export declare class LocalModelLifecycleManager {
    private config;
    private readonly checkIntervalMs;
    private readonly now;
    private readonly fetchImpl?;
    private readonly onStateChange?;
    private readonly unloadTimeoutMs;
    private readonly resolveEndpoint?;
    private readonly providers;
    private readonly activeKeys;
    private readonly managedStoppers;
    private readonly stopperCategories;
    private timer;
    private updatedAt;
    constructor(options?: LocalModelLifecycleOptions);
    getConfig(): LocalModelIdleConfig;
    setConfig(patch: Partial<LocalModelIdleConfig> | Record<string, unknown>): LocalModelIdleConfig;
    timeoutForCategory(category?: IdleShutdownCategory): number;
    isCategoryEnabled(category?: IdleShutdownCategory): boolean;
    start(): void;
    stop(): void;
    /** Record a request/activity without an in-flight counter (e.g. chat chunks). */
    touch(providerId: string, modelId?: string, endpoint?: string): void;
    markStart(key: string, providerId: string, modelId?: string, endpoint?: string, category?: IdleShutdownCategory): void;
    markEnd(key: string): void;
    registerManagedStopper(providerId: string, stopper: () => void | Promise<void>, category?: IdleShutdownCategory): () => void;
    getRemainingMs(providerId: string, nowMs?: number): number | null;
    getStatus(): LocalModelLifecyclePublicSnapshot;
    /** Periodic check: unload providers idle beyond the configured timeout. */
    checkIdle(nowMs?: number): Promise<LocalUnloadResult[]>;
    /** Manual unload (all providers, or a single provider/model). Busy providers are skipped. */
    unloadNow(providerId?: string, modelId?: string): Promise<LocalUnloadResult[]>;
    private recordFor;
    private unloadRecord;
    private unloadOllama;
    private fetchOllamaLoadedModels;
    private postOllamaUnload;
    private notify;
}
//# sourceMappingURL=localModelLifecycle.d.ts.map