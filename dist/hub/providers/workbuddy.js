"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.createWorkbuddyCredentialAdapter = createWorkbuddyCredentialAdapter;
exports.createWorkbuddyDriver = createWorkbuddyDriver;
/**
 * WorkBuddy adapter/driver registered into the ProviderRegistry.
 *
 * WorkBuddy keeps its dedicated `WorkbuddyCheckinScheduler` (profile-isolated auth files
 * and the hub quota driver stay the source of truth); this module exposes the same
 * provider surface so the registry/snapshot/HUD can read capabilities uniformly.
 */
const fs = __importStar(require("node:fs"));
const workbuddyCheckin_1 = require("../workbuddyCheckin");
const workbuddyProfiles_1 = require("../workbuddyProfiles");
const types_1 = require("./types");
function checkinRegion(region) {
    return region === 'global' ? 'intl' : 'cn';
}
function workbuddyProviderId(region) {
    return region === 'global' ? 'workbuddy-intl' : 'workbuddy-cn';
}
/** Read-only adapter over the isolated WorkBuddy profile auth file (`<hubDir>/profiles/wb-*`). */
function createWorkbuddyCredentialAdapter(region, opts) {
    const providerId = workbuddyProviderId(region);
    const edition = checkinRegion(region);
    const sourceId = (0, workbuddyProfiles_1.sourceIdForEdition)(edition);
    const profileDir = (0, workbuddyProfiles_1.getWorkbuddyProfileDir)(opts.hubDir, sourceId);
    const authPath = (0, workbuddyProfiles_1.getWorkbuddyProfileAuthPath)(profileDir);
    return {
        providerId,
        region,
        async getAccessCredential() {
            const cred = (0, workbuddyCheckin_1.readWorkbuddyCheckinCredential)(profileDir);
            if (!cred)
                return null;
            const meta = {};
            if (cred.domain)
                meta.domain = cred.domain;
            if (cred.enterpriseId)
                meta.enterpriseId = cred.enterpriseId;
            return {
                providerId,
                region,
                uid: cred.uid ?? 'default',
                accessToken: cred.accessToken,
                ...(cred.expiresAt !== undefined ? { expiresAt: cred.expiresAt } : {}),
                ...(Object.keys(meta).length ? { meta } : {}),
            };
        },
        getCredentialMtimeMs() {
            try {
                return fs.statSync(authPath).mtimeMs;
            }
            catch {
                return null;
            }
        },
    };
}
/** WorkBuddy driver surface used by the registry. Quota/check-in scheduling stays in the dedicated scheduler. */
function createWorkbuddyDriver(region) {
    const id = workbuddyProviderId(region);
    const edition = checkinRegion(region);
    return {
        id,
        provider: 'workbuddy',
        region,
        capabilities: (0, types_1.providerCapabilities)(id),
        getBizDate(nowMs = Date.now()) {
            return (0, types_1.bizDateIn)(workbuddyCheckin_1.WORKBUDDY_CHECKIN_REGION_PROFILES[edition].timezone, nowMs);
        },
        async fetchQuota() {
            throw Object.assign(new Error('workbuddy_quota_managed_by_hub'), {
                code: 'workbuddy_quota_managed_by_hub',
            });
        },
        async checkin(cred, fetchFn, nowMs = Date.now()) {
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
            const wbCred = {
                accessToken: cred.accessToken,
                ...(cred.uid && cred.uid !== 'default' ? { uid: cred.uid } : {}),
                ...(cred.meta?.domain ? { domain: cred.meta.domain } : {}),
                ...(cred.meta?.enterpriseId ? { enterpriseId: cred.meta.enterpriseId } : {}),
                ...(cred.expiresAt !== undefined ? { expiresAt: cred.expiresAt } : {}),
            };
            const providerFetch = fetchFn ?? types_1.defaultProviderFetch;
            const adapted = (url, init) => providerFetch(url, {
                method: init.method,
                headers: init.headers,
                body: init.body ?? '{}',
                ...(init.signal ? { signal: init.signal } : {}),
            });
            try {
                const res = await (0, workbuddyCheckin_1.performWorkbuddyCheckin)(edition, wbCred, adapted, nowMs);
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
            }
            catch {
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
//# sourceMappingURL=workbuddy.js.map