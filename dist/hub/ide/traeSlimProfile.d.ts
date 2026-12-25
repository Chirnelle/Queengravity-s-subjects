import { TraeWorkerConfig } from './types';
export interface TraeSlimProfilePaths {
    profileDir: string;
    extensionsDir: string;
}
export interface TraeSlimPrepareResult {
    enabled: boolean;
    userDataDir?: string;
    extensionsDir?: string;
    seeded?: string[];
    warnings?: string[];
}
export declare function defaultTraeSlimProfilePaths(hubDir: string): TraeSlimProfilePaths;
export declare function resolveTraeSlimProfilePaths(hubDir: string, config: Pick<TraeWorkerConfig, 'userDataDir' | 'extensionsDir'>): TraeSlimProfilePaths;
/** Slim VS Code-style settings merged (non-clobbering) into User/settings.json. */
export declare function buildTraeSlimSettings(): Record<string, unknown>;
/** Off-screen / low-cost window flags. Exact contract; `false` yields no flags. */
export declare function buildTraeOffscreenArgs(offscreenWindow: boolean): string[];
/**
 * Profile/extension dir args. Uses `prepared` dirs first, falling back to
 * `config` explicit dirs; only non-empty dirs produce flags.
 */
export declare function buildTraeProfileArgs(prepared: {
    userDataDir?: string;
    extensionsDir?: string;
}, config?: {
    userDataDir?: string;
    extensionsDir?: string;
}): string[];
/** Best-effort detection of an existing TRAE user-data directory. */
export declare function detectDefaultTraeProfileDir(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): string | undefined;
/**
 * Prepares the slim TRAE profile. Sync. When slimProfile is disabled, returns
 * `{enabled:false}` with explicit dirs only and performs no filesystem access.
 */
export declare function prepareTraeSlimProfile(input: {
    hubDir: string;
    config: TraeWorkerConfig;
    env?: NodeJS.ProcessEnv;
    seedProfileDir?: string;
}): TraeSlimPrepareResult;
//# sourceMappingURL=traeSlimProfile.d.ts.map