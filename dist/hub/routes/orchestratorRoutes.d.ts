/**
 * Orchestrator, hub state, architecture/routing, session settings, local model and TRAE worker routes.
 */
import type { HubRouteContext } from './routeContext';
export declare function handleOrchestratorRoutes(ctx: HubRouteContext): boolean;
export declare function handleOrchestratorPostRoutes(ctx: HubRouteContext, body: Record<string, unknown>): Promise<boolean | void>;
//# sourceMappingURL=orchestratorRoutes.d.ts.map