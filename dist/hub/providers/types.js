"use strict";
/**
 * Minimal provider abstraction for quota + check-in sources (Trae / Qoder / WorkBuddy).
 *
 * Design goals (P2/P3):
 * - Credential extraction is read-only and ephemeral (never persisted, logged, or sent over IPC/HTTP).
 * - Quota/check-in drivers are decoupled from subagent execution; only providers with an official
 *   headless CLI (`routable: true && engineKind === 'cli'`) may enter the routing candidate pool.
 * - Region endpoints/credentials are strictly isolated by profile lookup (never fallback across regions).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.ProviderRegistry = exports.defaultProviderFetch = exports.SCHEDULED_PROVIDER_IDS = exports.PROVIDER_IDS = void 0;
exports.bizDateIn = bizDateIn;
exports.providerFamilyOf = providerFamilyOf;
exports.providerRegionOf = providerRegionOf;
exports.accountRegionToken = accountRegionToken;
exports.accountKeyForProvider = accountKeyForProvider;
exports.providerLabel = providerLabel;
exports.providerCapabilities = providerCapabilities;
exports.parseProviderId = parseProviderId;
exports.PROVIDER_IDS = [
    'workbuddy-cn',
    'workbuddy-intl',
    'trae-cn',
    'trae-global',
    'qoder-cn',
    'qoder-global',
];
/** Providers managed by the generic ProviderCheckinScheduler (WorkBuddy keeps its dedicated scheduler). */
exports.SCHEDULED_PROVIDER_IDS = [
    'trae-cn',
    'trae-global',
    'qoder-cn',
    'qoder-global',
];
const defaultProviderFetch = (url, init) => fetch(url, init);
exports.defaultProviderFetch = defaultProviderFetch;
function bizDateIn(timeZone, nowMs = Date.now()) {
    try {
        return new Intl.DateTimeFormat('en-CA', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
        }).format(new Date(nowMs));
    }
    catch {
        return new Date(nowMs).toISOString().slice(0, 10);
    }
}
function providerFamilyOf(id) {
    if (id.startsWith('workbuddy'))
        return 'workbuddy';
    if (id.startsWith('trae'))
        return 'trae';
    return 'qoder';
}
function providerRegionOf(id) {
    if (id === 'workbuddy-intl')
        return 'global';
    if (id.endsWith('-global'))
        return 'global';
    return 'cn';
}
function accountRegionToken(id) {
    if (id === 'workbuddy-intl')
        return 'intl';
    return providerRegionOf(id);
}
function accountKeyForProvider(id, accountId = 'default') {
    const suffix = accountId || 'default';
    return `${providerFamilyOf(id)}:${accountRegionToken(id)}:${suffix}`;
}
function providerLabel(id) {
    switch (id) {
        case 'workbuddy-cn':
            return 'WorkBuddy CN';
        case 'workbuddy-intl':
            return 'WorkBuddy INTL';
        case 'trae-cn':
            return 'Trae CN';
        case 'trae-global':
            return 'Trae Global';
        case 'qoder-cn':
            return 'Qoder CN';
        case 'qoder-global':
            return 'Qoder Global';
        default:
            return String(id);
    }
}
function providerCapabilities(id) {
    if (id.startsWith('workbuddy')) {
        return { supportsQuota: true, supportsCheckin: true, routable: true, engineKind: 'cli' };
    }
    // Trae/Qoder local client credentials are IDE-only (no verified official headless CLI),
    // so they are quota/check-in sources only and never enter the subagent routing pool.
    return { supportsQuota: true, supportsCheckin: true, routable: false, engineKind: 'none' };
}
/** Canonicalize user/API input (`trae`, `wb-cn`, `qoder:global`, account keys) to a ProviderId. */
function parseProviderId(raw) {
    if (typeof raw !== 'string')
        return null;
    const token = raw.trim().toLowerCase();
    if (!token)
        return null;
    if (token.includes(':')) {
        const parts = token.split(':').map((p) => p.trim());
        if (parts.length >= 2) {
            const family = parts[0];
            const region = parts[1];
            if (family === 'workbuddy' || family === 'wb') {
                if (region === 'cn' || region === 'default' || region === 'active')
                    return 'workbuddy-cn';
                if (region === 'intl' || region === 'global' || region === 'external')
                    return 'workbuddy-intl';
            }
            if (family === 'trae' || family === 'trae_work' || family === 'trae-work') {
                if (region === 'cn' || region === 'default')
                    return 'trae-cn';
                if (region === 'global' || region === 'intl' || region === 'intl' || region === 'en')
                    return 'trae-global';
            }
            if (family === 'qoder') {
                if (region === 'cn' || region === 'default')
                    return 'qoder-cn';
                if (region === 'global' || region === 'intl')
                    return 'qoder-global';
            }
        }
    }
    switch (token) {
        case 'workbuddy':
        case 'workbuddy-cn':
        case 'workbuddy_cn':
        case 'wb-cn':
        case 'workbuddy_cli':
            return 'workbuddy-cn';
        case 'workbuddy-intl':
        case 'workbuddy_intl':
        case 'wb-intl':
            return 'workbuddy-intl';
        case 'trae':
        case 'trae-cn':
        case 'trae_cn':
        case 'trae-work':
        case 'trae_work':
            return 'trae-cn';
        case 'trae-global':
        case 'trae_global':
        case 'trae-intl':
        case 'trae_intl':
            return 'trae-global';
        case 'qoder':
        case 'qoder-cn':
        case 'qoder_cn':
            return 'qoder-cn';
        case 'qoder-global':
        case 'qoder_global':
        case 'qoder-intl':
        case 'qoder_intl':
            return 'qoder-global';
        default:
            return null;
    }
}
class ProviderRegistry {
    constructor() {
        this.drivers = new Map();
        this.credentialAdapters = new Map();
    }
    registerDriver(driver) {
        this.drivers.set(driver.id, driver);
        return this;
    }
    registerCredentialAdapter(adapter) {
        this.credentialAdapters.set(adapter.providerId, adapter);
        return this;
    }
    getDriver(id) {
        const pid = typeof id === 'string' && exports.PROVIDER_IDS.includes(id)
            ? id
            : parseProviderId(id);
        return pid ? this.drivers.get(pid) ?? null : null;
    }
    getCredentialAdapter(id) {
        const pid = typeof id === 'string' && exports.PROVIDER_IDS.includes(id)
            ? id
            : parseProviderId(id);
        return pid ? this.credentialAdapters.get(pid) ?? null : null;
    }
    getCapabilities(id) {
        const driver = this.getDriver(id);
        if (driver)
            return driver.capabilities;
        const pid = typeof id === 'string' && exports.PROVIDER_IDS.includes(id)
            ? id
            : parseProviderId(id);
        return pid ? providerCapabilities(pid) : null;
    }
    listDrivers() {
        return [...this.drivers.values()];
    }
    listCredentialAdapters() {
        return [...this.credentialAdapters.values()];
    }
}
exports.ProviderRegistry = ProviderRegistry;
//# sourceMappingURL=types.js.map