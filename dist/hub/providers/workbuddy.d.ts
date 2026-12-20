import { type CredentialAdapter, type ProviderRegion, type QuotaCheckinDriver } from './types';
export interface WorkbuddyCredentialAdapterOptions {
    hubDir: string;
}
/** Read-only adapter over the isolated WorkBuddy profile auth file (`<hubDir>/profiles/wb-*`). */
export declare function createWorkbuddyCredentialAdapter(region: ProviderRegion, opts: WorkbuddyCredentialAdapterOptions): CredentialAdapter;
/** WorkBuddy driver surface used by the registry. Quota/check-in scheduling stays in the dedicated scheduler. */
export declare function createWorkbuddyDriver(region: ProviderRegion): QuotaCheckinDriver;
//# sourceMappingURL=workbuddy.d.ts.map