/**
 * HTTP + SSE routes for `/_hub/*` (Contract v1 §1, §4; v2 §5). Node stdlib only.
 * Security: reject any request carrying an Origin header (403); require a
 * Bearer token verified with timingSafeEqual (401).
 */
import * as http from 'node:http';
import type { HubStateStore } from './stateStore';
import type { AdvisorCoordinator } from './bridges/advisorCoordinator';
import { type LocalModelLifecycleManager } from './localModelLifecycle';
import type { TaskManager } from './taskManager';
import type { QuotaManager } from './quota';
import type { WorkbuddyModelsManager } from './workbuddyModels';
import type { WorkbuddyAuthService } from './workbuddyAuthService';
import type { HubAnalyticsStore } from './analytics';
import type { SubagentTelemetry } from './telemetry';
import type { HubPublicSnapshot } from './types';
import { type HudVisualSignals, type HudVisualStateTracker } from './hudVisualState';
import type { WorkbuddyCheckinScheduler } from './workbuddyCheckinScheduler';
import type { ProviderCheckinScheduler } from './providers/providerCheckinScheduler';
import { type ProviderRegistry } from './providers/types';
import type { PricingCatalog } from './pricingCatalog';
import { type WorkbuddySourceId } from './workbuddyProfiles';
import { type ContextCompactionConfig } from './contextCompactor';
import type { OrchestratorService } from './orchestrator/adapters';
import type { WorkbuddyProfileLock } from './workspaceLock';
export interface HubRoutesOptions {
    store: HubStateStore;
    env?: NodeJS.ProcessEnv;
    tasks: TaskManager;
    quota: QuotaManager;
    workbuddyModels?: WorkbuddyModelsManager;
    workbuddyModelsBySource?: Partial<Record<WorkbuddySourceId, WorkbuddyModelsManager>>;
    workbuddyAuth?: WorkbuddyAuthService;
    checkinScheduler?: WorkbuddyCheckinScheduler;
    providerCheckinScheduler?: ProviderCheckinScheduler;
    providerRegistry?: ProviderRegistry;
    openExternal?: (url: string) => Promise<boolean> | boolean;
    hubDir?: string;
    orchestrator?: OrchestratorService;
    profileLock?: WorkbuddyProfileLock;
    cliReady?: boolean;
    token: string;
    instance: string;
    getDeepseekStats?: () => unknown;
    analytics?: HubAnalyticsStore;
    telemetry?: SubagentTelemetry;
    onTelemetryReport?: (payload: Record<string, unknown>) => void;
    visualTracker?: HudVisualStateTracker;
    getHudSignals?: (snapshot: HubPublicSnapshot, nowMs: number) => HudVisualSignals;
    getCompactionConfig?: () => ContextCompactionConfig;
    compaction?: ContextCompactionConfig;
    providerAccounts?: import('./providers/accounts').ProviderAccountStore;
    localModelLifecycle?: LocalModelLifecycleManager;
    advisorCoordinator?: AdvisorCoordinator;
    allowDeepseekWorker?: boolean;
    accountKeysByProvider?: Record<string, string[]>;
    broadcastState?: () => void;
    pricingCatalog?: PricingCatalog;
    providerDiscoveryDeps?: import('./providerDiscovery').ProviderDiscoveryDeps;
    providerPricingDeps?: import('./providerPricing').ProviderPricingDeps;
    now?: () => number;
}
/**
 * Lightweight local WorkBuddy free-quota UI (Contract UI v3.4 §1.3).
 * Renders at `GET /_hub/ui#workbuddy` with manual cap override, a 14-day
 * sample table, and sanitized field-name diagnostics. All DOM writes use
 * `textContent`; no external resources are loaded.
 */
export declare function renderWorkbuddyLocalUiHtml(token: string): string;
/**
 * Handle a `/_hub/*` request. Returns `true` when the request was handled,
 * `false` when the path is not a hub route (caller should continue).
 */
export declare function handleHubRequest(req: http.IncomingMessage, res: http.ServerResponse, options: HubRoutesOptions): boolean;
//# sourceMappingURL=httpRoutes.d.ts.map