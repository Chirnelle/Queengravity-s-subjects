/**
 * Trae / Qoder quota + check-in cards for the HUD Overview panel.
 * Pure string renderer (no DOM access); only relative imports allowed.
 */
import { type HubPublicSnapshot } from './types';
export declare function providerCheckinLabel(providerId: string): string;
export declare function renderProviderCheckinCard(providerId: string, snapshot: HubPublicSnapshot | null, now: number): string;
export declare function renderProviderCheckinSection(snapshot: HubPublicSnapshot | null, now: number): string;
//# sourceMappingURL=providerCheckinCards.d.ts.map