/**
 * Trae / Qoder quota + check-in cards for the HUD Overview panel.
 * Pure string renderer (no DOM access); only relative imports allowed.
 */
import { type HubPublicSnapshot } from './types';
export declare function providerCheckinLabel(providerId: string): string;
export interface ProviderCheckinCardOptions {
    actions?: boolean;
    accounts?: boolean;
    /** Per-provider last one-click authorization status/message (renderer stays pure). */
    authStatus?: Record<string, string>;
    /** Provider currently running one-click authorization (shows spinner/disabled). */
    authBusy?: string;
}
export declare function renderProviderCheckinCard(providerId: string, snapshot: HubPublicSnapshot | null, now: number, options?: ProviderCheckinCardOptions): string;
export declare function renderProviderCheckinSection(snapshot: HubPublicSnapshot | null, now: number, options?: ProviderCheckinCardOptions): string;
//# sourceMappingURL=providerCheckinCards.d.ts.map