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
exports.ProviderAccountStore = exports.ProviderAccountError = void 0;
exports.toProviderAccountPublic = toProviderAccountPublic;
exports.getProfileDir = getProfileDir;
exports.parseProviderAccountKey = parseProviderAccountKey;
exports.getQoderProfilePathOverrides = getQoderProfilePathOverrides;
exports.buildProviderLaunchDescriptor = buildProviderLaunchDescriptor;
/**
 * Isolated account slots for scheduled providers (Trae / Qoder).
 *
 * SECURITY: this module persists SANITIZED METADATA ONLY. It never reads, writes,
 * logs or stores plaintext credentials/tokens. Disk profiles are separate private
 * directories that a user populates by logging in with the provider CLI; the
 * credential adapters read those profiles directly at call time.
 */
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const types_1 = require("./types");
/** Project a stored account into its public form (never exposes profileDir or secrets). */
function toProviderAccountPublic(account, activeAccountKey) {
    return {
        accountKey: account.accountKey,
        providerId: account.providerId,
        accountId: account.accountId,
        label: account.label,
        active: account.accountKey === activeAccountKey,
    };
}
class ProviderAccountError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'ProviderAccountError';
        this.code = code;
    }
}
exports.ProviderAccountError = ProviderAccountError;
const ACCOUNT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
function isManagedProvider(id) {
    return typeof id === 'string' && types_1.SCHEDULED_PROVIDER_IDS.includes(id);
}
function sanitizeLabel(label, fallback) {
    if (typeof label !== 'string')
        return fallback;
    const cleaned = label.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
    return cleaned || fallback;
}
function defaultRecord(providerId, nowMs) {
    return {
        accountKey: (0, types_1.accountKeyForProvider)(providerId),
        providerId,
        family: (0, types_1.providerFamilyOf)(providerId),
        region: (0, types_1.providerRegionOf)(providerId),
        accountId: 'default',
        label: 'Default',
        createdAt: nowMs,
        updatedAt: nowMs,
    };
}
function validRecord(value) {
    if (!value || typeof value !== 'object')
        return false;
    const r = value;
    return (typeof r.accountKey === 'string' &&
        isManagedProvider(r.providerId) &&
        typeof r.accountId === 'string' &&
        ACCOUNT_ID_RE.test(r.accountId) &&
        typeof r.label === 'string' &&
        typeof r.createdAt === 'number' &&
        typeof r.updatedAt === 'number' &&
        r.family === (0, types_1.providerFamilyOf)(r.providerId) &&
        r.region === (0, types_1.providerRegionOf)(r.providerId));
}
/** Private on-disk profile directory for one provider account. */
function getProfileDir(hubDir, providerId, accountId) {
    if (!isManagedProvider(providerId)) {
        throw new ProviderAccountError('INVALID_PROVIDER', `Unsupported provider: ${String(providerId)}`);
    }
    if (!ACCOUNT_ID_RE.test(accountId)) {
        throw new ProviderAccountError('INVALID_ACCOUNT_ID', `Invalid account id: ${String(accountId)}`);
    }
    return path.join(hubDir, 'profiles', providerId, accountId);
}
/** Parse a canonical account key (`family:region:accountId`), with `intl` -> `global`. */
function parseProviderAccountKey(raw) {
    if (typeof raw !== 'string')
        return null;
    const parts = raw.trim().split(':').map((p) => p.trim());
    if (parts.length < 2 || parts.length > 3)
        return null;
    const [family, regionToken, accountId = 'default'] = parts;
    if (family !== 'trae' && family !== 'qoder')
        return null;
    let region;
    if (regionToken === 'cn')
        region = 'cn';
    else if (regionToken === 'global' || regionToken === 'intl')
        region = 'global';
    else
        return null;
    if (!ACCOUNT_ID_RE.test(accountId))
        return null;
    const providerId = `${family}-${region}`;
    return {
        family,
        region,
        providerId,
        accountId,
        accountKey: (0, types_1.accountKeyForProvider)(providerId, accountId),
    };
}
function getQoderProfilePathOverrides(profileDir) {
    const disabled = path.join(profileDir, '.disabled');
    return {
        cliAuthFile: path.join(profileDir, '.auth', 'user'),
        cliMachineIdFile: path.join(profileDir, '.auth', 'machine_id'),
        desktopAuthFile: path.join(disabled, 'auth.v1.dat'),
        desktopLocalStateFile: path.join(disabled, 'Local State'),
    };
}
function buildProviderLaunchDescriptor(account, hubDir) {
    const profileDir = getProfileDir(hubDir, account.providerId, account.accountId);
    const base = {
        accountKey: account.accountKey,
        providerId: account.providerId,
        profileDir,
    };
    if (account.family === 'qoder') {
        return {
            ...base,
            commandHint: 'qoder',
            args: ['--config-dir', profileDir],
            env: { QODER_CONFIG_DIR: profileDir },
        };
    }
    return {
        ...base,
        commandHint: 'trae',
        args: [],
        env: { TRAE_HOME: profileDir, TRAECLI_HOME: profileDir },
    };
}
class ProviderAccountStore {
    constructor(opts) {
        this.hubDir = opts.hubDir;
        this.now = opts.now ?? (() => Date.now());
        this.managedProviderIds = opts.managedProviderIds ?? types_1.SCHEDULED_PROVIDER_IDS;
        this.filePath = path.join(this.hubDir, 'provider-accounts.json');
        this.state = this.load();
        if (this.ensureDefaults())
            this.persist();
    }
    load() {
        const empty = { version: 1, accounts: [], activeByProvider: {} };
        try {
            const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
            if (!parsed || typeof parsed !== 'object')
                return empty;
            const file = parsed;
            if (file.version !== 1 || !Array.isArray(file.accounts))
                return empty;
            const seen = new Set();
            const accounts = [];
            for (const candidate of file.accounts) {
                if (validRecord(candidate) &&
                    candidate.providerId === accountProviderId(candidate.accountKey) &&
                    !seen.has(candidate.accountKey)) {
                    seen.add(candidate.accountKey);
                    accounts.push(candidate);
                }
            }
            const activeByProvider = {};
            const rawActive = file.activeByProvider;
            if (rawActive && typeof rawActive === 'object') {
                for (const pid of this.managedProviderIds) {
                    const wanted = rawActive[pid];
                    if (typeof wanted === 'string' &&
                        accounts.some((a) => a.providerId === pid && a.accountId === wanted)) {
                        activeByProvider[pid] = wanted;
                    }
                }
            }
            return { version: 1, accounts, activeByProvider };
        }
        catch {
            return empty;
        }
    }
    /** Seed a default slot for each managed provider; return whether anything changed. */
    ensureDefaults() {
        let changed = false;
        for (const pid of this.managedProviderIds) {
            if (!isManagedProvider(pid))
                continue;
            if (!this.state.accounts.some((a) => a.providerId === pid && a.accountId === 'default')) {
                this.state.accounts.push(defaultRecord(pid, this.now()));
                changed = true;
            }
            if (!this.state.activeByProvider[pid]) {
                this.state.activeByProvider[pid] = 'default';
                changed = true;
            }
        }
        return changed;
    }
    persist() {
        fs.mkdirSync(this.hubDir, { recursive: true, mode: 0o700 });
        const tmp = `${this.filePath}.tmp`;
        try {
            fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n', {
                encoding: 'utf8',
                mode: 0o600,
            });
            fs.renameSync(tmp, this.filePath);
            try {
                fs.chmodSync(this.filePath, 0o600);
            }
            catch {
                /* best-effort on platforms without POSIX modes */
            }
        }
        catch (err) {
            try {
                if (fs.existsSync(tmp))
                    fs.unlinkSync(tmp);
            }
            catch {
                /* ignore cleanup error */
            }
            throw err;
        }
    }
    findByKey(accountKey) {
        return this.state.accounts.find((a) => a.accountKey === accountKey);
    }
    listAccounts() {
        return this.state.accounts.map((a) => ({ ...a }));
    }
    getAccount(accountKey) {
        const found = this.findByKey(accountKey);
        return found ? { ...found } : null;
    }
    getLaunchDescriptor(accountKey) {
        const account = this.getAccount(accountKey);
        return account ? buildProviderLaunchDescriptor(account, this.hubDir) : null;
    }
    getActiveAccount(providerId) {
        const accountId = this.state.activeByProvider[providerId] ?? 'default';
        const found = this.state.accounts.find((a) => a.providerId === providerId && a.accountId === accountId);
        return found ? { ...found } : null;
    }
    addAccount(input) {
        const { providerId, accountId } = input;
        if (!isManagedProvider(providerId)) {
            throw new ProviderAccountError('INVALID_PROVIDER', `Unsupported provider: ${String(providerId)}`);
        }
        if (typeof accountId !== 'string' || !ACCOUNT_ID_RE.test(accountId)) {
            throw new ProviderAccountError('INVALID_ACCOUNT_ID', `Invalid account id: ${String(accountId)}`);
        }
        const accountKey = (0, types_1.accountKeyForProvider)(providerId, accountId);
        if (accountId === 'default' || this.findByKey(accountKey)) {
            throw new ProviderAccountError('ACCOUNT_EXISTS', `Account already exists: ${accountKey}`);
        }
        const nowMs = this.now();
        const record = {
            accountKey,
            providerId,
            family: (0, types_1.providerFamilyOf)(providerId),
            region: (0, types_1.providerRegionOf)(providerId),
            accountId,
            label: sanitizeLabel(input.label, accountId),
            createdAt: nowMs,
            updatedAt: nowMs,
        };
        // Create the private profile directory; credentials themselves are never written here by us.
        fs.mkdirSync(getProfileDir(this.hubDir, providerId, accountId), {
            recursive: true,
            mode: 0o700,
        });
        this.state.accounts.push(record);
        this.persist();
        return { ...record };
    }
    setActive(providerId, accountId) {
        if (!isManagedProvider(providerId)) {
            throw new ProviderAccountError('INVALID_PROVIDER', `Unsupported provider: ${String(providerId)}`);
        }
        const found = this.state.accounts.find((a) => a.providerId === providerId && a.accountId === accountId);
        if (!found) {
            throw new ProviderAccountError('ACCOUNT_NOT_FOUND', `Unknown account: ${providerId}/${String(accountId)}`);
        }
        found.updatedAt = this.now();
        this.state.activeByProvider[providerId] = accountId;
        this.persist();
        return { ...found };
    }
    removeAccount(accountKey) {
        const index = this.state.accounts.findIndex((a) => a.accountKey === accountKey);
        if (index < 0) {
            throw new ProviderAccountError('ACCOUNT_NOT_FOUND', `Unknown account: ${accountKey}`);
        }
        const removed = this.state.accounts[index];
        if (removed.accountId === 'default') {
            throw new ProviderAccountError('DEFAULT_IMMUTABLE', 'The default account cannot be removed');
        }
        this.state.accounts.splice(index, 1);
        if (this.state.activeByProvider[removed.providerId] === removed.accountId) {
            this.state.activeByProvider[removed.providerId] = 'default';
        }
        // Metadata only: intentionally leave the on-disk profile untouched.
        this.persist();
    }
}
exports.ProviderAccountStore = ProviderAccountStore;
/** Reverse-map a canonical account key to its ProviderId (sanitized data only). */
function accountProviderId(accountKey) {
    const parsed = parseProviderAccountKey(accountKey);
    return parsed ? parsed.providerId : null;
}
//# sourceMappingURL=accounts.js.map