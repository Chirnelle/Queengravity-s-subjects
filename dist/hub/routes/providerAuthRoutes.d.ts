/**
 * Provider, account, free-pool, WorkBuddy auth/quota and provider-group routes.
 */
import type { HubRouteContext } from './routeContext';
export declare function handleProviderAuthRoutes(ctx: HubRouteContext): boolean;
export declare function handleProviderAuthPostRoutes(ctx: HubRouteContext, body: Record<string, unknown>): Promise<boolean | void>;
//# sourceMappingURL=providerAuthRoutes.d.ts.map