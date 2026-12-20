import type { HubStateStore } from './stateStore';
import type { TaskManager } from './taskManager';
import type { HubPublicSnapshot, ProviderSource } from './types';
export interface DeleteProviderForHubResult {
    providerId: string;
    snapshot: HubPublicSnapshot;
    abortedTaskIds: string[];
}
export declare function deleteProviderForHub(params: {
    store: HubStateStore;
    tasks?: TaskManager;
    providerId: string;
    source?: ProviderSource;
    force?: boolean;
}): DeleteProviderForHubResult;
//# sourceMappingURL=providerDelete.d.ts.map