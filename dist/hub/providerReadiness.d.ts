/**
 * Single source of truth for provider readiness.
 *
 * Pure, dependency-free evaluator shared by Hub runtime, HUD, the PreInvocation
 * reminder hook and diagnostics so the "Free Workers Ready" count reflects what
 * can actually be dispatched right now.
 */
export type ProviderBlockReason = 'disabled' | 'unavailable' | 'not_logged_in' | 'missing_api_key' | 'no_models' | 'all_models_unavailable' | 'provider_cooldown' | 'escalation_only';
export interface ProviderReadinessResult {
    providerId: string;
    ready: boolean;
    blockReason?: ProviderBlockReason;
    detail?: string;
}
export declare function evaluateProviderReadiness(input: {
    provider: {
        id: string;
        driver?: string;
        base_url?: string;
        api_key?: string;
        apiKey?: string;
        apiKeyEnc?: string;
        api_key_ref?: string;
        apiKeys?: Array<{
            api_key?: string;
            apiKey?: string;
            apiKeyEnc?: string;
            api_key_ref?: string;
            enabled?: boolean;
        }>;
        models?: Array<{
            id: string;
            available?: boolean;
            is_free?: boolean;
        }>;
    };
    disabledProviders?: readonly string[];
    availability?: Record<string, {
        status?: string;
        recoverAt?: string | null;
    }>;
    workbuddySources?: Record<string, {
        loggedIn?: boolean;
        enabled?: boolean;
        auth?: {
            state?: string;
        };
    }>;
    providerCheckins?: Record<string, {
        loggedIn?: boolean;
        loginStatus?: string;
    }>;
    cooldowns?: Record<string, {
        until?: string | number;
        expiresAt?: string | number;
    }>;
    modelWhitelist?: readonly string[];
    nowMs?: number;
}): ProviderReadinessResult;
//# sourceMappingURL=providerReadiness.d.ts.map