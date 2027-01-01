/**
 * HTTP routes for `Agy Official` (`/_hub/agy-official/*`).
 *
 * Manages default-disabled state, on-demand dynamic official model discovery
 * (zero background polling), dual-condition advisory ticket issuance,
 * minimal-brief enforcement, and emergency stop / grant revocation.
 */
import { type HubRouteContext } from './routeContext';
export declare function handleAgyOfficialRoutes(ctx: HubRouteContext): boolean;
export declare function handleAgyOfficialPostRoutes(ctx: HubRouteContext, body: Record<string, unknown>): Promise<boolean>;
//# sourceMappingURL=agyOfficialRoutes.d.ts.map