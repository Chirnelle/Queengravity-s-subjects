/**
 * Shared sanitized projection of provider check-in records and account slots
 * for both runtime `getPublicSnapshot` and HTTP/SSE `enrichSnapshot`.
 */
import type { HubPublicSnapshot } from '../types';
import type { ProviderAccountStore } from './accounts';
import type { ProviderCheckinScheduler } from './providerCheckinScheduler';
import { type ProviderRegistry } from './types';
export interface ProviderCheckinSnapshotDeps {
    providerCheckinScheduler?: ProviderCheckinScheduler;
    providerRegistry?: ProviderRegistry;
    providerAccounts?: ProviderAccountStore;
}
export declare function projectProviderCheckins(scheduler: ProviderCheckinScheduler, registry?: ProviderRegistry): NonNullable<HubPublicSnapshot['providerCheckins']>;
export declare function projectProviderAccounts(store: ProviderAccountStore): NonNullable<HubPublicSnapshot['providerAccounts']>;
/** Build both projections from the shared runtime dependencies. */
export declare function buildProviderCheckinSnapshot(deps: ProviderCheckinSnapshotDeps): {
    providerCheckins?: NonNullable<HubPublicSnapshot['providerCheckins']>;
    providerAccounts?: NonNullable<HubPublicSnapshot['providerAccounts']>;
};
//# sourceMappingURL=providerCheckinSnapshot.d.ts.map