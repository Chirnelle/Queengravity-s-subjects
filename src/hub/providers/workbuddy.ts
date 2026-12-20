/**
 * WorkBuddy adapter/driver registered into the ProviderRegistry.
 *
 * WorkBuddy keeps its dedicated `WorkbuddyCheckinScheduler` (profile-isolated auth files
 * and the hub quota driver stay the source of truth); this module exposes the same
 * provider surface so the registry/snapshot/HUD can read capabilities uniformly.
 */
import * as fs from 'node:fs';
import {
  WORKBUDDY_CHECKIN_REGION_PROFILES,
  performWorkbuddyCheckin,
  readWorkbuddyCheckinCredential,
  type CheckinFetch,
  type WorkbuddyCheckinCredential,
  type WorkbuddyCheckinRegion,
} from '../workbuddyCheckin';
import {
  getWorkbuddyProfileAuthPath,
  getWorkbuddyProfileDir,
  sourceIdForEdition,
} from '../workbuddyProfiles';
import {
  bizDateIn,
  defaultProviderFetch,
  providerCapabilities,
  type CredentialAdapter,
  type EphemeralCredential,
  type ProviderCheckinResult,
  type ProviderId,
  type ProviderQuota,
  type ProviderRegion,
  type QuotaCheckinDriver,
} from './types';

export interface WorkbuddyCredentialAdapterOptions {
  hubDir: string;
}

function checkinRegion(region: ProviderRegion): WorkbuddyCheckinRegion {
  return region === 'global' ? 'intl' : 'cn';
}

function workbuddyProviderId(region: ProviderRegion): ProviderId {
  return region === 'global' ? 'workbuddy-intl' : 'workbuddy-cn';
}

/** Read-only adapter over the isolated WorkBuddy profile auth file (`<hubDir>/profiles/wb-*`). */
export function createWorkbuddyCredentialAdapter(
  region: ProviderRegion,
  opts: WorkbuddyCredentialAdapterOptions,
): CredentialAdapter {
  const providerId = workbuddyProviderId(region);
  const edition = checkinRegion(region);
  const sourceId = sourceIdForEdition(edition);
  const profileDir = getWorkbuddyProfileDir(opts.hubDir, sourceId);
  const authPath = getWorkbuddyProfileAuthPath(profileDir);
  return {
    providerId,
    region,
    async getAccessCredential(): Promise<EphemeralCredential | null> {
      const cred = readWorkbuddyCheckinCredential(profileDir);
      if (!cred) return null;
      const meta: Record<string, string> = {};
      if (cred.domain) meta.domain = cred.domain;
      if (cred.enterpriseId) meta.enterpriseId = cred.enterpriseId;
      return {
        providerId,
        region,
        uid: cred.uid ?? 'default',
        accessToken: cred.accessToken,
        ...(cred.expiresAt !== undefined ? { expiresAt: cred.expiresAt } : {}),
        ...(Object.keys(meta).length ? { meta } : {}),
      };
    },
    getCredentialMtimeMs(): number | null {
      try {
        return fs.statSync(authPath).mtimeMs;
      } catch {
        return null;
      }
    },
  };
}

/** WorkBuddy driver surface used by the registry. Quota/check-in scheduling stays in the dedicated scheduler. */
export function createWorkbuddyDriver(region: ProviderRegion): QuotaCheckinDriver {
  const id = workbuddyProviderId(region);
  const edition = checkinRegion(region);
  return {
    id,
    provider: 'workbuddy',
    region,
    capabilities: providerCapabilities(id),
    getBizDate(nowMs: number = Date.now()): string {
      return bizDateIn(WORKBUDDY_CHECKIN_REGION_PROFILES[edition].timezone, nowMs);
    },
    async fetchQuota(): Promise<ProviderQuota> {
      throw Object.assign(new Error('workbuddy_quota_managed_by_hub'), {
        code: 'workbuddy_quota_managed_by_hub',
      });
    },
    async checkin(cred, fetchFn, nowMs = Date.now()): Promise<ProviderCheckinResult> {
      const base = { providerId: id, region };
      if (cred.providerId !== id || cred.region !== region) {
        return {
          ...base,
          ok: false,
          outcome: 'fatal',
          code: 'credential_region_mismatch',
          message: 'Credential region does not match provider region.',
        };
      }
      const wbCred: WorkbuddyCheckinCredential = {
        accessToken: cred.accessToken,
        ...(cred.uid && cred.uid !== 'default' ? { uid: cred.uid } : {}),
        ...(cred.meta?.domain ? { domain: cred.meta.domain } : {}),
        ...(cred.meta?.enterpriseId ? { enterpriseId: cred.meta.enterpriseId } : {}),
        ...(cred.expiresAt !== undefined ? { expiresAt: cred.expiresAt } : {}),
      };
      const providerFetch = fetchFn ?? defaultProviderFetch;
      const adapted: CheckinFetch = (url, init) =>
        providerFetch(url, {
          method: init.method,
          headers: init.headers,
          body: init.body ?? '{}',
          ...(init.signal ? { signal: init.signal } : {}),
        });
      try {
        const res = await performWorkbuddyCheckin(edition, wbCred, adapted, nowMs);
        return {
          ok: res.ok,
          outcome: res.outcome,
          ...base,
          ...(res.code !== undefined ? { code: String(res.code) } : {}),
          ...(res.message ? { message: res.message } : {}),
          ...(res.dailyCredit !== undefined ? { dailyCredit: res.dailyCredit } : {}),
          ...(res.todayCredit !== undefined ? { todayCredit: res.todayCredit } : {}),
          ...(res.totalCredits !== undefined ? { totalCredits: res.totalCredits } : {}),
        };
      } catch {
        return {
          ...base,
          ok: false,
          outcome: 'retryable',
          code: 'driver_error',
          message: 'WorkBuddy check-in request failed.',
        };
      }
    },
  };
}
