/**
 * Task dispatch routes: /delegate, /offload, /file-analysis, task messages and abort.
 */
import type { HubRouteContext } from './routeContext';
export declare function handleDispatchRoutes(ctx: HubRouteContext): boolean;
export declare function handleDispatchPostRoutes(ctx: HubRouteContext, body: Record<string, unknown>): Promise<boolean | void>;
//# sourceMappingURL=dispatchRoutes.d.ts.map