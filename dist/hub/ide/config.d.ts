import { TraeWorkerConfig, TraeWorkerConfigPatch, TraeSelectorsConfig, TraeSelectorsStatus } from './types';
export declare function writeSecureJsonAtomic(file: string, value: unknown, mode?: number): void;
export declare function generateTraeLocalToken(): string;
export declare function resolveSelectorsPath(hubDir: string, raw?: string): string;
export declare function validateTraeWorkerConfig(raw: unknown, hubDir: string, allowZeroMcpPort?: boolean): TraeWorkerConfig;
export declare function traeWorkerConfigPath(hubDir: string): string;
/**
 * Loads `<hubDir>/trae-worker.json`, generating + persisting a random local
 * token on first startup. Returns the config plus whether it was (re)written.
 */
export declare function loadOrCreateTraeWorkerConfig(hubDir: string): {
    config: TraeWorkerConfig;
    created: boolean;
    changed: boolean;
    path: string;
};
export declare function updateTraeWorkerConfigFile(hubDir: string, patch: TraeWorkerConfigPatch): {
    config: TraeWorkerConfig;
    path: string;
};
export declare function rotateTraeWorkerTokenInFile(hubDir: string): TraeWorkerConfig;
/**
 * Hot-reloading store for `trae-selectors.json`. All CSS selector strings live
 * only in that JSON file; no selector literals exist in TS logic.
 */
export declare class TraeSelectorStore {
    private readonly filePath;
    private lastValid;
    private error;
    private statKey;
    private reloadedAt;
    private initialized;
    constructor(filePath: string);
    get path(): string;
    ensureDefaultFile(): void;
    private statSignature;
    checkForReload(force?: boolean): void;
    reload(force?: boolean): void;
    writeSelectors(content: string | Record<string, unknown> | TraeSelectorsConfig): TraeSelectorsConfig;
    getForDispatch(): TraeSelectorsConfig;
    /** Best-effort selector view for read-only target title probing.
     * Never throws on dispatch-required selectors so self-check can still report CDP health. */
    getForTargeting(): TraeSelectorsConfig;
    getStatus(): TraeSelectorsStatus;
}
//# sourceMappingURL=config.d.ts.map