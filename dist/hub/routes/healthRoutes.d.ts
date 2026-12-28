/**
 * Health, diagnostics, harness control, telemetry and SSE event routes.
 */
import type { HubRouteContext } from './routeContext';
export declare function handleHealthRoutes(ctx: HubRouteContext): boolean;
export declare function handleHealthPostRoutes(ctx: HubRouteContext, body: Record<string, unknown>): Promise<boolean | void>;
//# sourceMappingURL=healthRoutes.d.ts.map