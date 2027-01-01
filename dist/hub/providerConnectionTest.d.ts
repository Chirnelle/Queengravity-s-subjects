/**
 * Unified real connection test for ALL Subject Harness providers:
 * - API providers (DeepSeek, Gemini, OpenRouter, Zhipu, DashScope, MiniMax,
 *   OpenCode Go, Groq, Cloudflare, custom relays): real 16-token chat + dummy
 *   tool probe via `probeModelCapabilities`, supporting Multi-API Key Pool
 *   per-slot checks and unsaved HUD baseUrl/apiKey overrides.
 * - Local providers (Ollama, LM Studio, vLLM, etc.): async timeout-bounded
 *   `/api/tags` or `/v1/models` liveness + loaded-model check.
 * - WorkBuddy CN / INTL: real ACP JSON-RPC auth & model probe (`workbuddyAuth.probe`).
 * - Qoder / Trae CLI: fixes `--help` false positive by verifying binary + real
 *   login status + live model listing (excluding `--help`-only fallback).
 * - IDE workers (Trae IDE): worker state + async loopback bridge reachability.
 * - Agy Official (`agy_official`): zero-quota, zero-token-extraction compliance
 *   check via official `AgyOfficialCatalog` discovery and coordinator state.
 */
import type { HubStateStore } from './stateStore';
import type { WorkbuddyAuthService } from './workbuddyAuthService';
import type { ProviderCheckinScheduler } from './providers/providerCheckinScheduler';
import { buildQoderTraeCliProbeEnv } from './drivers/qoderTraeCli';
import { type AgyOfficialCatalog } from './agyOfficialCatalog';
import { type AgyOfficialCoordinator } from './agyOfficialCoordinator';
export type ProviderConnectionKind = 'api' | 'local' | 'cli' | 'ide' | 'agy_official';
export interface KeySlotConnectionResult {
    slotId: string;
    label: string;
    ok: boolean;
    latencyMs: number;
    statusCode?: number;
    supportsTools?: boolean;
    errorKind?: string;
}
export interface ProviderConnectionTestResult {
    ok: boolean;
    providerId: string;
    kind: ProviderConnectionKind;
    latencyMs: number;
    summary: string;
    code?: string;
    error?: string;
    details?: {
        modelId?: string;
        statusCode?: number;
        supportsTools?: boolean;
        modelsCount?: number;
        authStatus?: string;
        bridgeUrl?: string;
        keySlotResults?: KeySlotConnectionResult[];
        warning?: string;
    };
}
export interface TestProviderConnectionParams {
    store: HubStateStore;
    providerId: string;
    /** Optional unsaved overrides from HUD inputs so users can test before saving. */
    baseUrl?: string;
    apiKey?: string;
    modelId?: string;
    keySlotId?: string;
    timeoutMs?: number;
}
export interface TestProviderConnectionDeps {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    workbuddyAuth?: WorkbuddyAuthService;
    providerCheckinScheduler?: ProviderCheckinScheduler;
    providerAccounts?: Parameters<typeof buildQoderTraeCliProbeEnv>[2];
    traeWorker?: {
        getStatus?: () => {
            state?: string;
            listening?: boolean;
            bridgeUrl?: string;
        };
    };
    agyOfficialCatalog?: AgyOfficialCatalog;
    agyOfficialCoordinator?: AgyOfficialCoordinator;
    now?: () => number;
}
export declare function testProviderConnectionForHub(params: TestProviderConnectionParams, deps?: TestProviderConnectionDeps): Promise<ProviderConnectionTestResult>;
//# sourceMappingURL=providerConnectionTest.d.ts.map