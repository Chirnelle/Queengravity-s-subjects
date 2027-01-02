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
exports.BUILTIN_PROVIDER_IDS = exports.HubConfigError = exports.normalizeCompactionConfig = exports.createDefaultCompactionConfig = void 0;
exports.setSafeStorageProvider = setSafeStorageProvider;
exports.isSafeStorageAvailable = isSafeStorageAvailable;
exports.encryptApiKey = encryptApiKey;
exports.setOsDpapiHooks = setOsDpapiHooks;
exports.decryptApiKey = decryptApiKey;
exports.createDefaultProvidersConfig = createDefaultProvidersConfig;
exports.createDefaultTiersConfig = createDefaultTiersConfig;
exports.ensureHubConfigFiles = ensureHubConfigFiles;
exports.loadHubConfigs = loadHubConfigs;
exports.resolveProviderApiKeys = resolveProviderApiKeys;
exports.resolveProviderApiKey = resolveProviderApiKey;
exports.maskApiKeyPreview = maskApiKeyPreview;
exports.getProviderApiKeySlotsPublic = getProviderApiKeySlotsPublic;
exports.getEffectiveThinkingMapping = getEffectiveThinkingMapping;
exports.isBuiltinProviderId = isBuiltinProviderId;
exports.getVisibleProviders = getVisibleProviders;
exports.updateProviderConfigInFile = updateProviderConfigInFile;
exports.addProviderToConfigFile = addProviderToConfigFile;
exports.deleteProviderFromConfigFile = deleteProviderFromConfigFile;
exports.watchHubConfigs = watchHubConfigs;
/**
 * Hub configuration: default providers/tiers, loading, API-key resolution,
 * visible-provider projection, and debounced file watching (Contract v1 §3, v2 §4).
 */
const crypto = __importStar(require("node:crypto"));
const node_child_process_1 = require("node:child_process");
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const types_1 = require("./types");
const contextCompactor_1 = require("./contextCompactor");
const workbuddyProfiles_1 = require("./workbuddyProfiles");
const legacyModelMigration_1 = require("./legacyModelMigration");
const qoderTraeCli_1 = require("./drivers/qoderTraeCli");
const timezone_1 = require("./timezone");
var contextCompactor_2 = require("./contextCompactor");
Object.defineProperty(exports, "createDefaultCompactionConfig", { enumerable: true, get: function () { return contextCompactor_2.createDefaultCompactionConfig; } });
Object.defineProperty(exports, "normalizeCompactionConfig", { enumerable: true, get: function () { return contextCompactor_2.normalizeCompactionConfig; } });
function cliProviderConfigured(providerId, deps) {
    const family = (0, qoderTraeCli_1.qoderTraeFamilyOf)(providerId);
    if (!family)
        return deps.cliReady === true;
    const baseEnv = deps.env ?? process.env;
    const env = deps.resolveAccountCliEnv
        ? (0, qoderTraeCli_1.buildQoderTraeCliProbeEnv)(family, providerId, { resolveAccountCliEnv: deps.resolveAccountCliEnv }, baseEnv)
        : baseEnv;
    try {
        const binAvailable = deps.resolveCliBinary
            ? Boolean(deps.resolveCliBinary(family, env).available)
            : (0, qoderTraeCli_1.resolveQoderTraeCliBinary)(family, env).available;
        if (!binAvailable)
            return false;
        if (typeof deps.isCliLoggedIn === 'function') {
            const profileAuthed = deps.resolveAccountCliEnv?.(providerId)?.hasProfileAuth === true;
            return profileAuthed || deps.isCliLoggedIn(providerId) === true;
        }
        return true;
    }
    catch {
        return false;
    }
}
class HubConfigError extends Error {
    constructor(code, message, status = 400) {
        super(message);
        this.name = 'HubConfigError';
        this.code = code;
        this.status = status;
    }
}
exports.HubConfigError = HubConfigError;
let safeStorageProvider = null;
/** Override the Electron safeStorage adapter for headless tests (pass null to restore auto-detection). */
function setSafeStorageProvider(provider) {
    safeStorageProvider = provider;
}
function getSafeStorage() {
    if (safeStorageProvider)
        return safeStorageProvider;
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const electron = require('electron');
        const safeStorage = electron?.safeStorage;
        if (safeStorage &&
            typeof safeStorage.isEncryptionAvailable === 'function' &&
            typeof safeStorage.encryptString === 'function' &&
            typeof safeStorage.decryptString === 'function') {
            return safeStorage;
        }
    }
    catch {
        /* headless/non-Electron runtime */
    }
    return undefined;
}
/** True when Electron's OS-backed safeStorage (Windows DPAPI) is usable. */
function isSafeStorageAvailable() {
    const safeStorage = getSafeStorage();
    if (!safeStorage)
        return false;
    try {
        return Boolean(safeStorage.isEncryptionAvailable());
    }
    catch {
        return false;
    }
}
/** Encrypt an API key into the persisted `apiKeyEnc` format (`dpapi:<base64>`). */
function encryptApiKey(plainText) {
    const trimmed = typeof plainText === 'string' ? plainText.trim() : '';
    if (!trimmed || trimmed === 'none')
        return undefined;
    const safeStorage = getSafeStorage();
    if (!safeStorage)
        return undefined;
    try {
        if (!safeStorage.isEncryptionAvailable())
            return undefined;
        const encrypted = safeStorage.encryptString(trimmed);
        if (!encrypted || encrypted.length === 0)
            return undefined;
        return `dpapi:${Buffer.from(encrypted).toString('base64')}`;
    }
    catch {
        return undefined;
    }
}
let osDpapiHooks = {};
const osMasterKeyCache = new Map();
const osDpapiFailureCache = new Map();
const OS_DPAPI_FAILURE_TTL_MS = 120000;
/** Inject a headless OS DPAPI decrypt seam (null restores the default PowerShell path). */
function setOsDpapiHooks(hooks) {
    osDpapiHooks = hooks ?? {};
    osMasterKeyCache.clear();
    osDpapiFailureCache.clear();
}
const DPAPI_BLOB_MAGIC = Buffer.from([0x01, 0x00, 0x00, 0x00]);
function unprotectDpapiRaw(blob) {
    if (osDpapiHooks.unprotect) {
        try {
            const result = osDpapiHooks.unprotect(blob);
            return Buffer.isBuffer(result) && result.length ? result : undefined;
        }
        catch {
            return undefined;
        }
    }
    // Only the real Windows OS path may invoke PowerShell; never run it in Vitest.
    if (process.platform !== 'win32' || process.env.VITEST === 'true')
        return undefined;
    const failureKey = crypto.createHash('sha256').update(blob).digest('hex');
    const retryAfterMs = osDpapiFailureCache.get(failureKey);
    if (retryAfterMs !== undefined) {
        if (Date.now() < retryAfterMs)
            return undefined;
        osDpapiFailureCache.delete(failureKey);
    }
    const rememberFailure = () => {
        if (osDpapiFailureCache.size >= 64) {
            const oldest = osDpapiFailureCache.keys().next().value;
            if (typeof oldest === 'string')
                osDpapiFailureCache.delete(oldest);
        }
        osDpapiFailureCache.set(failureKey, Date.now() + OS_DPAPI_FAILURE_TTL_MS);
        return undefined;
    };
    try {
        // stdin protocol: Node writes base64 text; Windows PowerShell's
        // [Console]::In has no ReadAllBytes(), so decode the text inside PowerShell.
        const script = [
            "Add-Type -AssemblyName System.Security",
            "$ErrorActionPreference='Stop'",
            '$b=[Convert]::FromBase64String(([Console]::In.ReadToEnd()).Trim())',
            '$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
            '[Console]::Out.Write([Convert]::ToBase64String($p))',
        ].join('; ');
        const res = (0, node_child_process_1.spawnSync)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
            input: `${blob.toString('base64')}\n`,
            encoding: 'utf8',
            timeout: 5000,
            maxBuffer: 1024 * 1024,
            windowsHide: true,
        });
        if (res.error || res.status !== 0 || typeof res.stdout !== 'string')
            return rememberFailure();
        const encoded = res.stdout.trim();
        if (!encoded)
            return rememberFailure();
        const decoded = Buffer.from(encoded, 'base64');
        if (!decoded.length)
            return rememberFailure();
        osDpapiFailureCache.delete(failureKey);
        return decoded;
    }
    catch {
        return rememberFailure();
    }
}
function localStateCandidates(env) {
    const out = [];
    const add = (candidate) => {
        if (candidate && candidate.trim() && !out.includes(candidate))
            out.push(candidate);
    };
    add(env.AGY_LOCAL_STATE_PATH);
    const appData = env.APPDATA?.trim();
    if (appData) {
        add(path.join(appData, 'Antigravity', 'Local State'));
    }
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
        add(path.join(localAppData, 'Antigravity', 'Local State'));
    }
    return out;
}
/** Resolve the 32-byte OSCrypt master key from Antigravity Local State, cached by path+mtime. */
function loadOsMasterKey(env) {
    for (const candidate of localStateCandidates(env)) {
        let stat;
        try {
            stat = fs.statSync(candidate);
        }
        catch {
            continue;
        }
        const signature = `${stat.mtimeMs}:${stat.size}`;
        const cached = osMasterKeyCache.get(candidate);
        if (cached && cached.signature === signature)
            return cached.key;
        let encryptedKey;
        try {
            const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
            encryptedKey = parsed.os_crypt?.encrypted_key;
        }
        catch {
            continue;
        }
        if (typeof encryptedKey !== 'string')
            continue;
        const wrapped = Buffer.from(encryptedKey, 'base64');
        if (wrapped.length <= 5 || wrapped.subarray(0, 5).toString('ascii') !== 'DPAPI')
            continue;
        const masterKey = unprotectDpapiRaw(wrapped.subarray(5));
        if (!masterKey || masterKey.length !== 32)
            continue;
        osMasterKeyCache.set(candidate, { signature, key: masterKey });
        return masterKey;
    }
    return undefined;
}
function decryptWithWindowsOs(payload, env) {
    if (payload.length >= 31 && payload.subarray(0, 3).toString('ascii') === 'v10') {
        const masterKey = loadOsMasterKey(env);
        if (!masterKey)
            return undefined;
        try {
            const nonce = payload.subarray(3, 15);
            const tag = payload.subarray(payload.length - 16);
            const ciphertext = payload.subarray(15, payload.length - 16);
            const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, nonce);
            decipher.setAuthTag(tag);
            const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
            return plain || undefined;
        }
        catch {
            return undefined;
        }
    }
    if (payload.subarray(0, 4).equals(DPAPI_BLOB_MAGIC)) {
        const plain = unprotectDpapiRaw(payload)?.toString('utf8');
        return plain || undefined;
    }
    return undefined;
}
/** Decrypt a persisted `apiKeyEnc` value (`dpapi:<base64>`) via OS safeStorage or headless DPAPI. */
function decryptApiKey(encryptedValue, env = process.env) {
    if (typeof encryptedValue !== 'string' || !encryptedValue.startsWith('dpapi:'))
        return undefined;
    const rawBase64 = encryptedValue.slice('dpapi:'.length);
    let payload;
    try {
        payload = Buffer.from(rawBase64, 'base64');
        if (!payload.length)
            return undefined;
    }
    catch {
        return undefined;
    }
    const safeStorage = getSafeStorage();
    if (safeStorage) {
        try {
            if (safeStorage.isEncryptionAvailable()) {
                const plain = safeStorage.decryptString(payload);
                if (typeof plain === 'string' && plain)
                    return plain;
            }
        }
        catch {
            /* fall through to headless OS decryption */
        }
    }
    try {
        return decryptWithWindowsOs(payload, env);
    }
    catch {
        return undefined;
    }
}
// ───────────────────────────── Defaults ─────────────────────────────
function model(id, context_window, extra = {}) {
    return { id, context_window, ...extra };
}
const OPENAI = 'openai';
function defaultWorkbuddyModels() {
    return [
        model('workbuddy-default', 200000),
        model('workbuddy-fast', 128000),
        model('workbuddy-deep', 200000),
    ];
}
function defaultQoderModels() {
    return [model('qoder-default', 200000), model('auto', 200000)];
}
function defaultTraeModels() {
    return [model('trae-default', 200000), model('auto', 200000)];
}
function createDefaultProvidersConfig() {
    const providers = [
        {
            id: workbuddyProfiles_1.WORKBUDDY_SOURCE_CN,
            label: 'WorkBuddy CN',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            cli_command: 'workbuddy',
            workbuddySource: 'cn',
            resetTimezone: timezone_1.DEFAULT_RESET_TIMEZONE_CN,
            models: defaultWorkbuddyModels(),
        },
        {
            id: workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL,
            label: 'WorkBuddy INTL',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            cli_command: 'workbuddy',
            workbuddySource: 'intl',
            resetTimezone: timezone_1.DEFAULT_RESET_TIMEZONE_INTL,
            models: defaultWorkbuddyModels(),
        },
        {
            id: 'qoder-cn',
            label: 'Qoder CN',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            cli_command: 'qodercli',
            resetTimezone: timezone_1.DEFAULT_RESET_TIMEZONE_CN,
            models: defaultQoderModels(),
        },
        {
            id: 'qoder-global',
            label: 'Qoder Global',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            cli_command: 'qodercli',
            resetTimezone: timezone_1.DEFAULT_RESET_TIMEZONE_INTL,
            models: defaultQoderModels(),
        },
        {
            id: 'trae-cn',
            label: 'Trae CN',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            cli_command: 'trae-cli',
            resetTimezone: timezone_1.DEFAULT_RESET_TIMEZONE_CN,
            models: defaultTraeModels(),
        },
        {
            id: 'trae-global',
            label: 'Trae Global',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            cli_command: 'trae-cli',
            resetTimezone: timezone_1.DEFAULT_RESET_TIMEZONE_INTL,
            models: defaultTraeModels(),
        },
        {
            id: 'deepseek',
            label: 'DeepSeek',
            driver: 'api_agent',
            quota_driver: 'balance_api',
            api_format: OPENAI,
            base_url: 'https://api.deepseek.com',
            api_key_ref: 'custom_model:auto:deepseek',
            thinking_mapping: { kind: 'field', field: 'reasoning_effort', map: { off: 'none', low: 'low', medium: 'medium', high: 'high' } },
            models: [
                model('deepseek-chat', 65536, { price_per_1m_in: 0.27, price_per_1m_out: 1.1 }),
                model('deepseek-reasoner', 65536, { price_per_1m_in: 0.55, price_per_1m_out: 2.19 }),
            ],
        },
        {
            id: 'openrouter_free',
            label: 'OpenRouter (Free)',
            driver: 'api_agent',
            quota_driver: 'rate_limit',
            api_format: OPENAI,
            base_url: 'https://openrouter.ai/api/v1',
            api_key_ref: 'env:OPENROUTER_API_KEY',
            dynamic_models: true,
            models: [
                model('qwen/qwen-2.5-72b-instruct:free', 32768, { is_free: true }),
            ],
        },
        {
            id: 'google_gemini',
            label: 'Google Gemini',
            driver: 'api_agent',
            quota_driver: 'rate_limit',
            api_format: 'google',
            base_url: 'https://generativelanguage.googleapis.com',
            api_key_ref: 'env:GEMINI_API_KEY',
            thinking_mapping: {
                kind: 'field',
                field: 'thinkingConfig.thinkingBudget',
                map: { off: 0, low: 1024, medium: 4096, high: 8192 },
            },
            models: [
                model('gemini-3.5-flash-lite', 1048576, { price_per_1m_in: 0.3, price_per_1m_out: 2.5 }),
                model('gemini-2.5-pro', 1048576, { price_per_1m_in: 1.25, price_per_1m_out: 10 }),
            ],
        },
        {
            id: 'zhipu',
            label: 'Zhipu GLM',
            driver: 'api_agent',
            quota_driver: 'balance_api',
            api_format: OPENAI,
            base_url: 'https://open.bigmodel.cn/api/paas/v4',
            api_key_ref: 'env:ZHIPU_API_KEY',
            models: [
                model('glm-4.5', 131072, { price_per_1m_in: 0.6, price_per_1m_out: 2.2 }),
                model('glm-4.5-air', 131072, { price_per_1m_in: 0.2, price_per_1m_out: 1.1 }),
            ],
        },
        {
            id: 'dashscope',
            label: 'DashScope (Qwen)',
            driver: 'api_agent',
            quota_driver: 'balance_api',
            api_format: OPENAI,
            base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            api_key_ref: 'env:DASHSCOPE_API_KEY',
            models: [
                model('qwen3-coder-plus', 262144, { price_per_1m_in: 0.5, price_per_1m_out: 2 }),
                model('qwen3-max', 131072, { price_per_1m_in: 1.2, price_per_1m_out: 6 }),
            ],
        },
        {
            id: 'minimax',
            label: 'MiniMax',
            driver: 'api_agent',
            quota_driver: 'balance_api',
            api_format: OPENAI,
            base_url: 'https://api.minimax.chat/v1',
            api_key_ref: 'env:MINIMAX_API_KEY',
            models: [
                model('MiniMax-M2', 204800, { price_per_1m_in: 0.3, price_per_1m_out: 1.2 }),
                model('MiniMax-Text-01', 1000000, { price_per_1m_in: 0.2, price_per_1m_out: 1.1 }),
            ],
        },
        {
            id: 'agy_official',
            label: 'Agy Official',
            category: 'native',
            driver: 'agy_official_native',
            quota_driver: 'agy_official_ledger',
            dynamic_models: true,
            enabled: false,
            escalation_only: true,
            models: [],
        },
    ];
    return { version: 1, providers };
}
// Default tier chains place the dual WorkBuddy sources first (CN before INTL),
// followed by the other free / cheap providers.
const LEGACY_FREE_FIRST_CHAIN = ['openrouter_free', 'google_gemini', 'deepseek'];
const LEGACY_CHEAP_WORKHORSE_CHAIN = ['deepseek', 'zhipu', 'dashscope', 'minimax'];
const PREVIOUS_MERGED_FREE_FIRST_CHAIN = ['openrouter_free', 'ollama', 'workbuddy:free', 'google_gemini', 'deepseek'];
const PREVIOUS_MERGED_CHEAP_WORKHORSE_CHAIN = ['deepseek', 'workbuddy:lowcost', 'zhipu', 'dashscope', 'minimax'];
const PREVIOUS_SPLIT_FREE_FIRST_CHAIN = ['openrouter_free', 'ollama', 'workbuddy-cn:free', 'workbuddy-intl:free', 'google_gemini', 'deepseek'];
const PREVIOUS_SPLIT_CHEAP_WORKHORSE_CHAIN = ['deepseek', 'workbuddy-cn:lowcost', 'workbuddy-intl:lowcost', 'zhipu', 'dashscope', 'minimax'];
const MERGED_FREE_FIRST_CHAIN = ['workbuddy-cn:free', 'workbuddy-intl:free', 'ollama', 'openrouter_free', 'google_gemini', 'deepseek'];
const MERGED_CHEAP_WORKHORSE_CHAIN = ['workbuddy-cn:lowcost', 'workbuddy-intl:lowcost', 'deepseek', 'zhipu', 'dashscope', 'minimax'];
function createDefaultTiersConfig() {
    const tiers = {
        free_first: {
            label: 'Free First',
            chain: [...MERGED_FREE_FIRST_CHAIN],
            fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
        },
        cheap_workhorse: {
            label: 'Workhorse',
            chain: [...MERGED_CHEAP_WORKHORSE_CHAIN],
            fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
        },
    };
    return { version: 1, tiers };
}
// ───────────────────────────── Load / ensure ─────────────────────────────
function writeJsonIfMissing(file, value) {
    if (fs.existsSync(file))
        return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
        fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, file);
    }
    finally {
        if (fs.existsSync(temporary))
            fs.unlinkSync(temporary);
    }
}
function ensureHubConfigFiles(hubDir) {
    const providersPath = path.join(hubDir, 'providers.json');
    const tiersPath = path.join(hubDir, 'tiers.json');
    fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
    writeJsonIfMissing(providersPath, createDefaultProvidersConfig());
    writeJsonIfMissing(tiersPath, createDefaultTiersConfig());
    return { providersPath, tiersPath };
}
function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    catch {
        return undefined;
    }
}
// ───────────────────────────── REQ-017 §4.2 helpers ─────────────────────────────
function isHttpUrl(value) {
    try {
        const parsed = new URL(value.trim());
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    }
    catch {
        return false;
    }
}
function isApiFormat(value) {
    return (value === 'openai' ||
        value === 'anthropic' ||
        value === 'google' ||
        value === 'ollama' ||
        value === 'auto');
}
/** Extract + validate all pricing metadata (canonical USD/1M + optional display fields). */
function priceFieldsFrom(src) {
    const out = {};
    const nonNeg = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
    if (typeof src.is_free === 'boolean')
        out.is_free = src.is_free;
    const priceIn = nonNeg(src.price_per_1m_in);
    if (priceIn !== undefined)
        out.price_per_1m_in = priceIn;
    const priceOut = nonNeg(src.price_per_1m_out);
    if (priceOut !== undefined)
        out.price_per_1m_out = priceOut;
    const cacheRead = nonNeg(src.price_per_1m_cache_read);
    if (cacheRead !== undefined)
        out.price_per_1m_cache_read = cacheRead;
    if (src.price_currency === 'USD' || src.price_currency === 'CNY')
        out.price_currency = src.price_currency;
    const rawIn = nonNeg(src.price_raw_in);
    if (rawIn !== undefined)
        out.price_raw_in = rawIn;
    const rawOut = nonNeg(src.price_raw_out);
    if (rawOut !== undefined)
        out.price_raw_out = rawOut;
    if (src.price_source === 'manual' ||
        src.price_source === 'provider_api' ||
        src.price_source === 'models_dev' ||
        src.price_source === 'official_web' ||
        src.price_source === 'builtin') {
        out.price_source = src.price_source;
    }
    if (typeof src.price_source_url === 'string' && isHttpUrl(src.price_source_url)) {
        out.price_source_url = src.price_source_url.trim();
    }
    if (typeof src.price_updated_at === 'string' && src.price_updated_at.trim()) {
        out.price_updated_at = src.price_updated_at.trim();
    }
    if (src.user_billing_tag === 'free_verified' ||
        src.user_billing_tag === 'paid_subscription' ||
        src.user_billing_tag === 'paid_payg' ||
        src.user_billing_tag === 'unknown') {
        out.user_billing_tag = src.user_billing_tag;
    }
    return out;
}
function normalizeModelSpec(m) {
    const out = {
        id: String(m.id),
        context_window: typeof m.context_window === 'number' && m.context_window > 0 ? m.context_window : 32768,
        ...priceFieldsFrom(m),
    };
    if (typeof m.available === 'boolean')
        out.available = m.available;
    if (typeof m.unavailableReason === 'string' && m.unavailableReason.trim()) {
        out.unavailableReason = m.unavailableReason.trim().slice(0, 120);
    }
    return out;
}
/** REQ-017 §4.2 — apply a validated pricing patch to the first model. */
function applyPricingPatch(models, patch) {
    if (!patch || typeof patch !== 'object' || !models.length)
        return models;
    const clean = priceFieldsFrom(patch);
    if (!Object.keys(clean).length)
        return models;
    return models.map((m, index) => (index === 0 ? { ...m, ...clean } : m));
}
/** REQ-017 §3.4 — merge discovered models while preserving manual price overrides. */
function mergeProviderModels(existing, incoming, mode) {
    if (mode === 'replace' || !existing.length)
        return incoming;
    const byId = new Map();
    for (const m of existing)
        byId.set(m.id, m);
    for (const m of incoming) {
        const prev = byId.get(m.id);
        if (!prev) {
            byId.set(m.id, m);
            continue;
        }
        let merged = m;
        if (prev.price_source === 'manual') {
            const preserved = {};
            for (const key of Object.keys(prev)) {
                if (key.startsWith('price_') || key === 'is_free') {
                    const value = prev[key];
                    if (value !== undefined)
                        preserved[key] = value;
                }
            }
            merged = { ...m, ...preserved };
        }
        byId.set(m.id, merged);
    }
    return [...byId.values()];
}
function normalizeProviderEntry(p, onLegacyMigrated) {
    const id = String(p.id);
    const driver = p.driver === 'cli_subagent'
        ? 'cli_subagent'
        : p.driver === 'ide'
            ? 'ide'
            : p.driver === 'agy_official_native'
                ? 'agy_official_native'
                : 'api_agent';
    const quotaDriver = p.quota_driver === 'balance_api' ||
        p.quota_driver === 'rate_limit' ||
        p.quota_driver === 'local_ledger' ||
        p.quota_driver === 'oauth_credits' ||
        p.quota_driver === 'agy_official_ledger'
        ? p.quota_driver
        : 'rate_limit';
    const models = Array.isArray(p.models)
        ? p.models
            .filter((m) => !!m && typeof m === 'object')
            .filter((m) => typeof m.id === 'string' && m.id)
            .map(normalizeModelSpec)
        : [];
    let workbuddySource;
    if (typeof p.workbuddySource === 'string' && p.workbuddySource.trim()) {
        const normalized = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(p.workbuddySource);
        if (normalized)
            workbuddySource = (0, workbuddyProfiles_1.editionForSourceId)(normalized);
    }
    else if (id === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN ||
        id === 'workbuddy' ||
        id === 'workbuddy_cli') {
        workbuddySource = 'cn';
    }
    else if (id === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL) {
        workbuddySource = 'intl';
    }
    const defaultResetTz = workbuddySource === 'intl'
        ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL
        : workbuddySource === 'cn'
            ? timezone_1.DEFAULT_RESET_TIMEZONE_CN
            : undefined;
    let resetTimezone;
    if (typeof p.resetTimezone === 'string' && p.resetTimezone.trim()) {
        resetTimezone = workbuddySource
            ? (0, timezone_1.normalizeResetTimezone)(p.resetTimezone, defaultResetTz)
            : p.resetTimezone.trim();
    }
    else if (defaultResetTz) {
        resetTimezone = defaultResetTz;
    }
    const profileDirName = typeof p.profileDirName === 'string' && p.profileDirName.trim()
        ? p.profileDirName.trim()
        : undefined;
    const isOpenRouterFreePool = id === 'openrouter_free' || /^openrouter[_-]?free(?:[_-]\d+)?$/i.test(id);
    const normalizedModels = isOpenRouterFreePool
        ? (() => {
            const freeOnly = models.filter((m) => m.id.toLowerCase().endsWith(':free') ||
                (typeof m.price_per_1m_in === 'number' &&
                    m.price_per_1m_in === 0 &&
                    typeof m.price_per_1m_out === 'number' &&
                    m.price_per_1m_out === 0));
            if (freeOnly.length > 0)
                return freeOnly.map((m) => ({ ...m, is_free: true }));
            return [
                model('z-ai/glm-5.3:free', 131072, { is_free: true }),
            ];
        })()
        : models;
    const normalizedApiKeys = [];
    if (Array.isArray(p.apiKeys)) {
        const seenSlotIds = new Set();
        p.apiKeys.forEach((rawSlot, idx) => {
            if (!rawSlot || typeof rawSlot !== 'object')
                return;
            const s = rawSlot;
            const rawId = typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `key-${idx + 1}`;
            if (seenSlotIds.has(rawId))
                return;
            seenSlotIds.add(rawId);
            const slot = {
                id: rawId,
                ...(typeof s.label === 'string' && s.label.trim() ? { label: s.label.trim().slice(0, 40) } : {}),
                ...(typeof s.apiKey === 'string' && s.apiKey.trim() ? { apiKey: s.apiKey.trim() } : {}),
                ...(typeof s.apiKeyEnc === 'string' && s.apiKeyEnc.trim() ? { apiKeyEnc: s.apiKeyEnc.trim() } : {}),
                ...(typeof s.api_key_ref === 'string' && s.api_key_ref.trim() ? { api_key_ref: s.api_key_ref.trim() } : {}),
                ...(typeof s.enabled === 'boolean' ? { enabled: s.enabled } : {}),
            };
            normalizedApiKeys.push(slot);
        });
    }
    const entry = {
        id,
        ...(typeof p.label === 'string' ? { label: p.label } : {}),
        driver,
        quota_driver: quotaDriver,
        ...(isApiFormat(p.api_format) ? { api_format: p.api_format } : {}),
        ...(typeof p.base_url === 'string' ? { base_url: p.base_url } : {}),
        ...(typeof p.api_key_ref === 'string' ? { api_key_ref: p.api_key_ref } : {}),
        ...(typeof p.apiKey === 'string' && p.apiKey.trim() ? { apiKey: p.apiKey.trim() } : {}),
        ...(typeof p.apiKeyEnc === 'string' && p.apiKeyEnc.trim() ? { apiKeyEnc: p.apiKeyEnc.trim() } : {}),
        ...(normalizedApiKeys.length > 0 ? { apiKeys: normalizedApiKeys } : {}),
        ...(typeof p.primaryKeyLabel === 'string' && p.primaryKeyLabel.trim()
            ? { primaryKeyLabel: p.primaryKeyLabel.trim().slice(0, 40) }
            : {}),
        ...(p.thinking_mapping && typeof p.thinking_mapping === 'object'
            ? { thinking_mapping: p.thinking_mapping }
            : {}),
        ...((0, types_1.isThinkingLevel)(p.thinking_level) ? { thinking_level: p.thinking_level } : {}),
        ...(typeof p.cli_command === 'string' ? { cli_command: p.cli_command } : {}),
        ...(typeof p.dynamic_models === 'boolean' ? { dynamic_models: p.dynamic_models } : {}),
        ...(p.category === 'native' ||
            p.category === 'official' ||
            p.category === 'cli' ||
            p.category === 'relay' ||
            p.category === 'local' ||
            p.category === 'ide'
            ? p.id === 'agy_official'
                ? { category: 'native' }
                : { category: p.category }
            : {}),
        ...(typeof p.ideType === 'string' && p.ideType.trim() ? { ideType: p.ideType.trim() } : {}),
        ...(workbuddySource ? { workbuddySource } : {}),
        ...(resetTimezone ? { resetTimezone } : {}),
        ...(profileDirName ? { profileDirName } : {}),
        ...(typeof p.userAdded === 'boolean' ? { userAdded: p.userAdded } : {}),
        ...(typeof p.enabled === 'boolean' ? { enabled: p.enabled } : {}),
        ...(typeof p.escalation_only === 'boolean' ? { escalation_only: p.escalation_only } : {}),
        ...(() => {
            const b = p.billing;
            if (!b || typeof b !== 'object')
                return {};
            const tag = b.userBillingTag;
            if (tag !== 'free_verified' &&
                tag !== 'paid_subscription' &&
                tag !== 'paid_payg' &&
                tag !== 'unknown') {
                return {};
            }
            return {
                billing: {
                    userBillingTag: tag,
                    ...(typeof b.monthlySubscriptionUsd === 'number' && Number.isFinite(b.monthlySubscriptionUsd) && b.monthlySubscriptionUsd >= 0
                        ? { monthlySubscriptionUsd: b.monthlySubscriptionUsd }
                        : {}),
                    ...(typeof b.costSensitivity === 'number' && Number.isFinite(b.costSensitivity) && b.costSensitivity >= 0
                        ? { costSensitivity: Math.min(3, b.costSensitivity) }
                        : {}),
                    ...(typeof b.note === 'string' && b.note.trim() ? { note: b.note.trim().slice(0, 80) } : {}),
                    ...(typeof b.updatedAt === 'string' && b.updatedAt.trim() ? { updatedAt: b.updatedAt.trim() } : {}),
                },
            };
        })(),
        models: normalizedModels,
    };
    const legacyResult = (0, legacyModelMigration_1.migrateLegacyProviderEntry)(entry);
    if (legacyResult.changed) {
        onLegacyMigrated?.();
    }
    return legacyResult.provider;
}
function migrateLegacyWorkbuddyProviderConfig(legacy) {
    const defaultCn = createDefaultProvidersConfig().providers.find((p) => p.id === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN);
    return {
        ...legacy,
        id: workbuddyProfiles_1.WORKBUDDY_SOURCE_CN,
        label: typeof legacy.label === 'string' && legacy.label.trim() && legacy.label !== 'WorkBuddy'
            ? legacy.label
            : 'WorkBuddy CN',
        driver: legacy.driver || 'cli_subagent',
        quota_driver: legacy.quota_driver || 'oauth_credits',
        cli_command: legacy.cli_command ?? defaultCn.cli_command,
        workbuddySource: legacy.workbuddySource ?? 'cn',
        resetTimezone: (0, timezone_1.normalizeResetTimezone)(legacy.resetTimezone ?? timezone_1.DEFAULT_RESET_TIMEZONE_CN, timezone_1.DEFAULT_RESET_TIMEZONE_CN),
        models: legacy.models.length ? legacy.models : defaultCn.models,
    };
}
function normalizeProviders(raw) {
    const fallback = createDefaultProvidersConfig();
    if (!raw || typeof raw !== 'object')
        return { value: fallback, changed: false };
    const root = raw;
    if (!Array.isArray(root.providers))
        return { value: fallback, changed: false };
    const providers = [];
    let changed = false;
    for (const entry of root.providers) {
        if (!entry || typeof entry !== 'object')
            continue;
        const p = entry;
        if (typeof p.id !== 'string' || !p.id)
            continue;
        providers.push(normalizeProviderEntry(p, () => { changed = true; }));
    }
    // Contract v1 §B — migrate legacy `workbuddy` provider to `workbuddy-cn` +
    // add `workbuddy-intl` without losing customized settings (models, cli_command, etc.).
    const legacyProviders = providers.filter((p) => p.id === 'workbuddy' || p.id === 'workbuddy_cli');
    if (legacyProviders.length > 0) {
        changed = true;
        const migratedCn = migrateLegacyWorkbuddyProviderConfig(legacyProviders[0]);
        const next = [];
        let insertedLegacyCn = false;
        for (const prov of providers) {
            if (prov.id === 'workbuddy' || prov.id === 'workbuddy_cli') {
                if (!providers.some((p) => p.id === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN) && !insertedLegacyCn) {
                    next.push(migratedCn);
                    insertedLegacyCn = true;
                }
                continue;
            }
            if (prov.id === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN) {
                next.push({
                    ...migratedCn,
                    ...prov,
                    label: prov.label ?? migratedCn.label,
                    cli_command: prov.cli_command ?? migratedCn.cli_command,
                    workbuddySource: prov.workbuddySource ?? migratedCn.workbuddySource,
                    resetTimezone: prov.resetTimezone ?? migratedCn.resetTimezone,
                    models: prov.models.length ? prov.models : migratedCn.models,
                });
                continue;
            }
            next.push(prov);
        }
        providers.length = 0;
        providers.push(...next);
        if (!providers.some((p) => p.id === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL)) {
            const intl = fallback.providers.find((p) => p.id === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL);
            const cnIndex = providers.findIndex((p) => p.id === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN);
            if (cnIndex >= 0)
                providers.splice(cnIndex + 1, 0, intl);
            else
                providers.push(intl);
        }
    }
    // Merge missing built-in provider definitions into older persisted configs
    // (e.g. qoder-cn/qoder-global/trae-cn/trae-global) without touching existing
    // entries, their order, or user customizations.
    const presentIds = new Set(providers.map((p) => p.id));
    for (const builtin of fallback.providers) {
        if (presentIds.has(builtin.id))
            continue;
        providers.push(JSON.parse(JSON.stringify(builtin)));
        presentIds.add(builtin.id);
        changed = true;
    }
    return {
        value: providers.length ? { version: 1, providers } : fallback,
        changed,
    };
}
function chainEquals(chain, expected) {
    return chain.length === expected.length && chain.every((entry, index) => entry === expected[index]);
}
function normalizeTiers(raw) {
    const fallback = createDefaultTiersConfig();
    if (!raw || typeof raw !== 'object')
        return { value: fallback, changed: false };
    const root = raw;
    if (!root.tiers || typeof root.tiers !== 'object')
        return { value: fallback, changed: false };
    const tiers = {};
    for (const [key, value] of Object.entries(root.tiers)) {
        if (!value || typeof value !== 'object')
            continue;
        const t = value;
        if (!Array.isArray(t.chain))
            continue;
        tiers[key] = {
            label: typeof t.label === 'string' ? t.label : key,
            chain: t.chain.filter((c) => typeof c === 'string'),
            fallback_on: Array.isArray(t.fallback_on)
                ? t.fallback_on.filter((c) => typeof c === 'string')
                : ['rate_limit', 'quota', 'error', 'timeout', 'context'],
            ...(typeof t.max_context_pct === 'number' ? { max_context_pct: t.max_context_pct } : {}),
            ...(typeof t.timeout_ms === 'number' ? { timeout_ms: t.timeout_ms } : {}),
            ...(typeof t.max_steps === 'number' ? { max_steps: t.max_steps } : {}),
        };
    }
    // Contract UI v3.3 §1.1 / Contract v1 §B — merge the standalone WorkBuddy CLI
    // tier into the two active tiers and migrate older persisted default chains to
    // the WorkBuddy-first ordering. Only exact known default/previous chains are
    // rewritten; custom user chains (even with legacy `workbuddy:*` sentinels) stay intact.
    let changed = false;
    if ('workbuddy_cli' in tiers) {
        delete tiers.workbuddy_cli;
        changed = true;
    }
    if (tiers.free_first) {
        const chain = tiers.free_first.chain;
        if (chainEquals(chain, LEGACY_FREE_FIRST_CHAIN) ||
            chainEquals(chain, PREVIOUS_MERGED_FREE_FIRST_CHAIN) ||
            chainEquals(chain, PREVIOUS_SPLIT_FREE_FIRST_CHAIN)) {
            tiers.free_first = {
                ...tiers.free_first,
                label: 'Free First',
                chain: [...MERGED_FREE_FIRST_CHAIN],
            };
            changed = true;
        }
    }
    if (tiers.cheap_workhorse) {
        const chain = tiers.cheap_workhorse.chain;
        if (chainEquals(chain, LEGACY_CHEAP_WORKHORSE_CHAIN) ||
            chainEquals(chain, PREVIOUS_MERGED_CHEAP_WORKHORSE_CHAIN) ||
            chainEquals(chain, PREVIOUS_SPLIT_CHEAP_WORKHORSE_CHAIN)) {
            tiers.cheap_workhorse = {
                ...tiers.cheap_workhorse,
                label: 'Workhorse',
                chain: [...MERGED_CHEAP_WORKHORSE_CHAIN],
            };
            changed = true;
        }
        else if (tiers.cheap_workhorse.label === 'Cheap Workhorse') {
            tiers.cheap_workhorse = { ...tiers.cheap_workhorse, label: 'Workhorse' };
        }
    }
    return {
        value: Object.keys(tiers).length ? { version: 1, tiers } : fallback,
        changed,
    };
}
function loadHubConfigs(hubDir) {
    const { providersPath, tiersPath } = ensureHubConfigFiles(hubDir);
    const compactionPath = path.join(hubDir, 'compaction.json');
    const normalizedProviders = normalizeProviders(readJson(providersPath));
    let providers = normalizedProviders.value;
    let providersChanged = normalizedProviders.changed;
    if (isSafeStorageAvailable()) {
        let apiKeyMigrationChanged = false;
        const migrated = providers.providers.map((entry) => {
            const result = migrateProviderApiKey(entry);
            if (result.migrated)
                apiKeyMigrationChanged = true;
            return result.provider;
        });
        if (apiKeyMigrationChanged) {
            providers = { version: 1, providers: migrated };
            providersChanged = true;
        }
    }
    const normalizedTiers = normalizeTiers(readJson(tiersPath));
    const tiers = normalizedTiers.value;
    const legacyMigration = (0, legacyModelMigration_1.migrateLegacyProvidersConfig)(providers);
    if (legacyMigration.changed) {
        providers = legacyMigration.config;
        providersChanged = true;
    }
    // Write normalized migrations back atomically so stale on-disk configs are
    // upgraded once (idempotent; untouched when nothing migrated).
    if (providersChanged) {
        try {
            writeJsonAtomic(providersPath, providers);
        }
        catch {
            /* best-effort migration write */
        }
    }
    if (normalizedTiers.changed) {
        try {
            writeJsonAtomic(tiersPath, tiers);
        }
        catch {
            /* best-effort migration write */
        }
    }
    return {
        providers,
        tiers,
        compaction: (0, contextCompactor_1.normalizeCompactionConfig)(readJson(compactionPath), contextCompactor_1.DEFAULT_CONTEXT_COMPACTION_CONFIG),
    };
}
/**
 * Contract UI v3.7 §1 — encrypt legacy plaintext `apiKey` / `api_key_ref: inline:`
 * values in place into `apiKeyEnc` (`dpapi:<base64>`) and strip plaintext fields.
 */
function migrateApiKeySlot(slot) {
    if (!isSafeStorageAvailable())
        return { slot, migrated: false };
    if (slot.apiKeyEnc) {
        const copy = { ...slot };
        let migrated = false;
        if ('apiKey' in copy) {
            delete copy.apiKey;
            migrated = true;
        }
        if (copy.api_key_ref?.startsWith('inline:')) {
            delete copy.api_key_ref;
            migrated = true;
        }
        return { slot: migrated ? copy : slot, migrated };
    }
    const plain = typeof slot.apiKey === 'string' && slot.apiKey.trim()
        ? slot.apiKey.trim()
        : typeof slot.api_key_ref === 'string' && slot.api_key_ref.startsWith('inline:')
            ? slot.api_key_ref.slice('inline:'.length).trim()
            : '';
    if (!plain || plain === 'none')
        return { slot, migrated: false };
    const encrypted = encryptApiKey(plain);
    if (!encrypted)
        return { slot, migrated: false };
    const copy = { ...slot, apiKeyEnc: encrypted };
    delete copy.apiKey;
    if (copy.api_key_ref?.startsWith('inline:'))
        delete copy.api_key_ref;
    return { slot: copy, migrated: true };
}
function migrateProviderApiKey(provider) {
    if (!isSafeStorageAvailable())
        return { provider, migrated: false };
    let slotsMigrated = false;
    let nextApiKeys = provider.apiKeys;
    if (Array.isArray(provider.apiKeys) && provider.apiKeys.length > 0) {
        nextApiKeys = provider.apiKeys.map((slot) => {
            const res = migrateApiKeySlot(slot);
            if (res.migrated)
                slotsMigrated = true;
            return res.slot;
        });
    }
    const base = slotsMigrated ? { ...provider, apiKeys: nextApiKeys } : provider;
    if (base.apiKeyEnc) {
        const copy = { ...base };
        let migrated = slotsMigrated;
        if ('apiKey' in copy) {
            delete copy.apiKey;
            migrated = true;
        }
        if (copy.api_key_ref?.startsWith('inline:')) {
            delete copy.api_key_ref;
            migrated = true;
        }
        return { provider: copy, migrated };
    }
    const legacyPlain = typeof base.apiKey === 'string' && base.apiKey.trim()
        ? base.apiKey.trim()
        : typeof base.api_key_ref === 'string' && base.api_key_ref.startsWith('inline:')
            ? base.api_key_ref.slice('inline:'.length).trim()
            : '';
    if (!legacyPlain || legacyPlain === 'none') {
        const copy = { ...base };
        let migrated = slotsMigrated;
        if ('apiKey' in copy) {
            delete copy.apiKey;
            migrated = true;
        }
        if (legacyPlain === 'none' && copy.api_key_ref?.startsWith('inline:')) {
            delete copy.api_key_ref;
            migrated = true;
        }
        return { provider: migrated ? copy : base, migrated };
    }
    const encrypted = encryptApiKey(legacyPlain);
    if (!encrypted)
        return { provider: base, migrated: slotsMigrated };
    const copy = { ...base, apiKeyEnc: encrypted };
    delete copy.apiKey;
    if (copy.api_key_ref?.startsWith('inline:'))
        delete copy.api_key_ref;
    return { provider: copy, migrated: true };
}
function sanitizeProvidersForWrite(providers) {
    if (!isSafeStorageAvailable())
        return providers;
    return providers.map((entry) => {
        const migrated = migrateProviderApiKey(entry).provider;
        if ('apiKey' in migrated) {
            const stripped = { ...migrated };
            delete stripped.apiKey;
            return stripped;
        }
        return migrated;
    });
}
// ───────────────────────────── API key resolution ─────────────────────────────
function usableKey(value) {
    if (typeof value !== 'string')
        return undefined;
    const trimmed = value.trim();
    if (!trimmed || trimmed === 'none' || trimmed.startsWith('DECRYPTION_FAILED'))
        return undefined;
    return trimmed;
}
function resolveSingleKeySource(source, deps = {}) {
    if (source.apiKeyEnc) {
        return usableKey(decryptApiKey(source.apiKeyEnc, deps.env));
    }
    if (typeof source.apiKey === 'string') {
        const legacy = usableKey(source.apiKey);
        if (legacy)
            return legacy;
    }
    const ref = source.api_key_ref;
    if (!ref)
        return undefined;
    if (ref.startsWith('inline:')) {
        return usableKey(ref.slice('inline:'.length));
    }
    if (ref.startsWith('env:')) {
        const env = deps.env ?? process.env;
        return usableKey(env[ref.slice(4)]);
    }
    if (ref.startsWith('custom_model:')) {
        const selector = ref.slice('custom_model:'.length);
        let models = [];
        try {
            models = deps.loadCustomModels?.() ?? [];
        }
        catch {
            return undefined;
        }
        const enabled = models.filter((m) => m && m.enabled !== false);
        if (selector.startsWith('auto:')) {
            const providerId = selector.slice('auto:'.length).toLowerCase();
            const match = enabled.find((m) => {
                const p = (m.provider || '').toLowerCase();
                const url = (m.apiUrl || '').toLowerCase();
                return p === providerId || url.includes(providerId);
            });
            return usableKey(match?.apiKey);
        }
        const exact = enabled.find((m) => m.name === selector);
        return usableKey(exact?.apiKey);
    }
    return undefined;
}
/**
 * Resolve ALL enabled usable API keys configured for a provider (primary key + multi-key pool).
 * Deduplicates by resolved key value while preserving deterministic slot order.
 */
function resolveProviderApiKeys(provider, deps = {}) {
    const out = [];
    const seenValues = new Set();
    const primary = resolveSingleKeySource(provider, deps);
    if (primary) {
        seenValues.add(primary);
        out.push({ id: 'default', label: 'Primary', apiKey: primary });
    }
    if (Array.isArray(provider.apiKeys)) {
        provider.apiKeys.forEach((slot, idx) => {
            if (!slot || slot.enabled === false)
                return;
            const resolved = resolveSingleKeySource(slot, deps);
            if (!resolved || seenValues.has(resolved))
                return;
            seenValues.add(resolved);
            const id = typeof slot.id === 'string' && slot.id.trim() ? slot.id.trim() : `key-${idx + 1}`;
            const label = typeof slot.label === 'string' && slot.label.trim() ? slot.label.trim() : id;
            out.push({ id, label, apiKey: resolved });
        });
    }
    return out;
}
/**
 * Resolve a provider's API key. Supports `env:<NAME>`, `custom_model:auto:<providerId>`,
 * `custom_model:<exactName>`, and multi-key `apiKeys` pool. Fail-closed: returns undefined when missing/disabled.
 */
function resolveProviderApiKey(provider, deps = {}) {
    const primary = resolveSingleKeySource(provider, deps);
    if (primary)
        return primary;
    const slots = resolveProviderApiKeys(provider, deps);
    return slots[0]?.apiKey;
}
/** Mask an API key so only the first few and last few characters are visible. */
function maskApiKeyPreview(rawKey) {
    const k = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!k)
        return undefined;
    if (k.length >= 12)
        return `${k.slice(0, 4)}...${k.slice(-4)}`;
    if (k.length >= 7)
        return `${k.slice(0, 3)}...${k.slice(-3)}`;
    if (k.length >= 5)
        return `${k.slice(0, 2)}...${k.slice(-2)}`;
    return `${k.slice(0, 1)}***`;
}
/** Sanitized public projection of ALL imported API keys (legacy primary + multi-API pool, never raw secrets). */
function getProviderApiKeySlotsPublic(provider, deps = {}) {
    const out = [];
    const seenValues = new Set();
    const primaryResolved = resolveSingleKeySource(provider, deps);
    const hasPrimaryStored = Boolean(primaryResolved ||
        (typeof provider.apiKey === 'string' && provider.apiKey.trim()) ||
        (typeof provider.apiKeyEnc === 'string' && provider.apiKeyEnc.trim()));
    if (hasPrimaryStored) {
        if (primaryResolved)
            seenValues.add(primaryResolved);
        out.push({
            id: 'default',
            label: typeof provider.primaryKeyLabel === 'string' && provider.primaryKeyLabel.trim()
                ? provider.primaryKeyLabel.trim()
                : 'API #1',
            enabled: true,
            configured: Boolean(primaryResolved),
            ...(primaryResolved ? { maskedKey: maskApiKeyPreview(primaryResolved) } : {}),
            isPrimary: true,
        });
    }
    if (Array.isArray(provider.apiKeys)) {
        provider.apiKeys.forEach((slot, idx) => {
            if (!slot)
                return;
            const resolved = resolveSingleKeySource(slot, deps);
            if (resolved && seenValues.has(resolved))
                return;
            if (resolved)
                seenValues.add(resolved);
            const id = typeof slot.id === 'string' && slot.id.trim() ? slot.id.trim() : `key-${idx + 1}`;
            const defaultNum = out.length + 1;
            const label = typeof slot.label === 'string' && slot.label.trim()
                ? slot.label.trim()
                : `API #${defaultNum}`;
            out.push({
                id,
                label,
                enabled: slot.enabled !== false,
                configured: Boolean(resolved),
                ...(resolved ? { maskedKey: maskApiKeyPreview(resolved) } : {}),
            });
        });
    }
    return out;
}
// ───────────────────────────── Visible providers ─────────────────────────────
function thinkingKinds(mapping) {
    if (!mapping || mapping.kind === 'none')
        return 'none';
    return mapping.kind;
}
const DEFAULT_OPENCODE_THINKING_MAPPING = {
    kind: 'field',
    field: 'reasoning_effort',
    map: { off: null, low: 'low', medium: 'medium', high: 'high' },
};
/**
 * Effective thinking_mapping for a provider: explicit config in providers.json always wins
 * (including `{ kind: 'none' }` to disable), while OpenCode providers automatically default
 * to OpenAI-compatible `reasoning_effort` so thinking level works out of the box.
 */
function getEffectiveThinkingMapping(provider) {
    if (provider.thinking_mapping)
        return provider.thinking_mapping;
    const id = String(provider.id || '').trim().toLowerCase();
    const base = String(provider.base_url || '').trim().toLowerCase();
    if (id === 'opencode' || id.startsWith('opencode') || base.includes('opencode.ai')) {
        return DEFAULT_OPENCODE_THINKING_MAPPING;
    }
    return undefined;
}
/**
 * REQ-017 §1.1 / §2.3 — built-in provider ids protected from hard deletion.
 * Only `custom_config` providers (user-created in providers.json) are deletable.
 */
exports.BUILTIN_PROVIDER_IDS = new Set([
    workbuddyProfiles_1.WORKBUDDY_SOURCE_CN,
    workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL,
    'workbuddy',
    'workbuddy_cli',
    'deepseek',
    'openrouter_free',
    'google_gemini',
    'zhipu',
    'dashscope',
    'minimax',
    'trae-cn',
    'trae-global',
    'qoder-cn',
    'qoder-global',
    'agy_official',
]);
/** Canonicalize WorkBuddy aliases before a built-in protection check. */
function canonicalProtectedProviderId(providerId) {
    const id = providerId.trim().toLowerCase();
    return id === 'workbuddy' || id === 'workbuddy_cli' || id === 'workbuddy:active'
        ? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN
        : id;
}
/** REQ-017 §1.1 — true when `providerId` is a protected built-in provider. */
function isBuiltinProviderId(providerId) {
    return exports.BUILTIN_PROVIDER_IDS.has(canonicalProtectedProviderId(providerId));
}
/** Contract v2 §4 — category tagging for the default provider set. */
const DEFAULT_PROVIDER_CATEGORIES = {
    agy_official: 'native',
    deepseek: 'official',
    google_gemini: 'official',
    zhipu: 'official',
    dashscope: 'official',
    minimax: 'official',
    workbuddy: 'cli',
    'workbuddy-cn': 'cli',
    'workbuddy-intl': 'cli',
    'trae-cn': 'cli',
    'trae-global': 'cli',
    'qoder-cn': 'cli',
    'qoder-global': 'cli',
    openrouter_free: 'relay',
};
/** Contract v2 §4 — local provider ids that need no API key. */
const LOCAL_PROVIDER_IDS = new Set([
    'ollama',
    'lmstudio',
    'llamacpp',
    'vllm',
    'localai',
    'tabby',
    'textgen',
    'litellm',
    'aphrodite',
]);
function categoryForProvider(provider) {
    if (provider.id === 'agy_official')
        return 'native';
    if (provider.category === 'native' ||
        provider.category === 'official' ||
        provider.category === 'cli' ||
        provider.category === 'relay' ||
        provider.category === 'local' ||
        provider.category === 'ide') {
        return provider.category;
    }
    const known = DEFAULT_PROVIDER_CATEGORIES[provider.id];
    if (known)
        return known;
    if (provider.driver === 'ide')
        return 'ide';
    if (provider.driver === 'cli_subagent')
        return 'cli';
    if (LOCAL_PROVIDER_IDS.has(provider.id))
        return 'local';
    return 'relay';
}
/** Derive a stable provider id from a custom-model entry's `provider` or `apiUrl`. */
function customModelProviderId(entry) {
    const raw = (entry.provider || '').trim().toLowerCase();
    if (raw)
        return raw;
    const url = (entry.apiUrl || '').trim().toLowerCase();
    if (!url)
        return 'custom';
    try {
        const host = new URL(url).hostname.replace(/^www\./, '');
        const first = host.split('.')[0];
        return first || 'custom';
    }
    catch {
        return 'custom';
    }
}
function customModelEndpoint(entry) {
    const url = (entry.apiUrl || '').trim();
    return url || undefined;
}
function customModelSpec(entry) {
    return { id: entry.name, context_window: 32768 };
}
function getVisibleProviders(config, deps = {}) {
    const result = [];
    const coveredIds = new Set();
    for (const provider of config.providers) {
        coveredIds.add(provider.id);
        const label = provider.label || provider.id;
        const category = categoryForProvider(provider);
        const isLocal = category === 'local';
        const explicitlyConfigured = provider.category !== undefined;
        // REQ-017 §1.1 — dual-source projection: built-ins are read-only, only
        // `custom_config` entries are hard-deletable; legacy non-builtin ids stay deletable.
        const builtin = isBuiltinProviderId(provider.id);
        const source = builtin ? 'builtin' : 'custom_config';
        const key = resolveProviderApiKey(provider, deps);
        const hasApiKey = Boolean(key);
        const apiKeySlots = getProviderApiKeySlotsPublic(provider, deps);
        const common = {
            id: provider.id,
            label,
            driver: provider.driver,
            quota_driver: provider.quota_driver,
            models: provider.models,
            thinkingKinds: thinkingKinds(getEffectiveThinkingMapping(provider)),
            ...(provider.thinking_level ? { defaultThinkingLevel: provider.thinking_level } : {}),
            category,
            hasApiKey,
            ...(apiKeySlots.length > 0 ? { apiKeySlots } : {}),
            source,
            deletable: !builtin,
            ...(builtin ? {} : { userAdded: provider.userAdded === true }),
            ...(provider.base_url ? { endpoint: provider.base_url, baseUrl: provider.base_url } : {}),
            ...(provider.workbuddySource ? { workbuddySource: provider.workbuddySource } : {}),
            ...(provider.resetTimezone ? { resetTimezone: provider.resetTimezone } : {}),
            ...(provider.profileDirName ? { profileDirName: provider.profileDirName } : {}),
            ...(provider.ideType ? { ideType: provider.ideType } : {}),
            ...(provider.billing ? { billing: provider.billing } : {}),
        };
        if (provider.driver === 'ide') {
            // REQ-056 — IDE workers connect via local MCP/CDP and are configured by
            // provider row presence (no API key / base URL required).
            result.push({
                ...common,
                configured: true,
            });
            continue;
        }
        if (provider.driver === 'cli_subagent') {
            // CLI providers are always listed so the UI can render an install guide,
            // but routing skips them when the CLI is unavailable. WorkBuddy keeps the
            // global cliReady signal; Qoder/Trae use their own CLI binary readiness.
            result.push({
                ...common,
                configured: cliProviderConfigured(provider.id, deps),
            });
            continue;
        }
        if (!key && !isLocal && !explicitlyConfigured)
            continue;
        result.push({
            ...common,
            configured: hasApiKey || isLocal,
        });
    }
    // REQ-018 part A — synthetic built-in check-in providers (Trae / Qoder).
    // These stay out of routing config (providers.json) and are projection-only:
    // read-only CLI entries that obtain quota via the provider_checkin driver.
    const CHECKIN_BUILTINS = [
        { id: 'trae-cn', label: 'Trae CN', models: defaultTraeModels },
        { id: 'trae-global', label: 'Trae Global', models: defaultTraeModels },
        { id: 'qoder-cn', label: 'Qoder CN', models: defaultQoderModels },
        { id: 'qoder-global', label: 'Qoder Global', models: defaultQoderModels },
    ];
    for (const builtin of CHECKIN_BUILTINS) {
        if (coveredIds.has(builtin.id))
            continue;
        result.push({
            id: builtin.id,
            label: builtin.label,
            driver: 'cli_subagent',
            quota_driver: 'provider_checkin',
            configured: cliProviderConfigured(builtin.id, deps),
            models: builtin.models(),
            thinkingKinds: 'none',
            category: 'cli',
            hasApiKey: false,
            source: 'builtin',
            deletable: false,
        });
        coveredIds.add(builtin.id);
    }
    // Contract v2 §4 — scan enabled custom models for local providers & custom relays.
    let customModels = [];
    try {
        customModels = deps.loadCustomModels?.() ?? [];
    }
    catch {
        customModels = [];
    }
    const enabledCustom = customModels.filter((m) => m && m.enabled !== false && typeof m.name === 'string' && m.name);
    const groups = new Map();
    for (const entry of enabledCustom) {
        const providerId = customModelProviderId(entry);
        const isLocal = LOCAL_PROVIDER_IDS.has(providerId);
        if (!isLocal && coveredIds.has(providerId))
            continue;
        const category = isLocal ? 'local' : 'relay';
        const endpoint = customModelEndpoint(entry);
        let group = groups.get(providerId);
        if (!group) {
            group = { id: providerId, category, ...(endpoint ? { endpoint } : {}), models: [], hasApiKey: false };
            groups.set(providerId, group);
        }
        else if (!group.endpoint && endpoint) {
            group.endpoint = endpoint;
        }
        if (usableKey(entry.apiKey))
            group.hasApiKey = true;
        if (!group.models.some((m) => m.id === entry.name)) {
            group.models.push(customModelSpec(entry));
        }
    }
    for (const group of groups.values()) {
        if (!group.models.length)
            continue;
        result.push({
            id: group.id,
            label: group.id,
            driver: 'api_agent',
            quota_driver: group.category === 'local' ? 'local_ledger' : 'rate_limit',
            configured: true,
            models: group.models,
            thinkingKinds: 'none',
            category: group.category,
            hasApiKey: group.hasApiKey,
            /** REQ-017 §1.1 — custom_models pseudo-provider: read-only, never hard-deletable. */
            source: 'custom_models',
            deletable: false,
            ...(group.endpoint ? { endpoint: group.endpoint, baseUrl: group.endpoint } : {}),
        });
    }
    return result;
}
// ───────────────────────────── Atomic config updates ─────────────────────────────
function writeJsonAtomic(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
        fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', {
            encoding: 'utf8',
            mode: 0o600,
            flag: 'wx',
        });
        fs.renameSync(temporary, file);
    }
    finally {
        if (fs.existsSync(temporary))
            fs.unlinkSync(temporary);
    }
}
function normalizeBaseUrl(value) {
    if (typeof value !== 'string') {
        throw new HubConfigError('invalid_base_url', 'baseUrl must be a valid http(s) URL');
    }
    const trimmed = value.trim();
    if (!trimmed) {
        throw new HubConfigError('invalid_base_url', 'baseUrl is required');
    }
    let parsed;
    try {
        parsed = new URL(trimmed);
    }
    catch {
        throw new HubConfigError('invalid_base_url', 'baseUrl must be a valid http(s) URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new HubConfigError('invalid_base_url', 'baseUrl must use http or https');
    }
    return trimmed;
}
function slugifyProviderId(value) {
    const slug = value
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '_')
        .replace(/^[._-]+|[._-]+$/g, '');
    return slug || 'custom';
}
function normalizeExplicitProviderId(value) {
    const trimmed = value.trim().toLowerCase();
    if (!trimmed || !/^[a-z0-9][a-z0-9._-]*$/.test(trimmed)) {
        throw new HubConfigError('invalid_provider_id', 'id must contain only lowercase letters, digits, ., _, -');
    }
    return trimmed;
}
function updateProviderConfigInFile(hubDir, providerId, patch) {
    const rawId = typeof providerId === 'string' ? providerId.trim() : '';
    if (!rawId)
        throw new HubConfigError('provider_id_required', 'providerId is required', 400);
    const id = rawId === 'workbuddy' || rawId === 'workbuddy_cli' || rawId === 'workbuddy:active'
        ? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN
        : rawId;
    if (!patch || typeof patch !== 'object') {
        throw new HubConfigError('patch_required', 'Provider config patch is required', 400);
    }
    const hasApiKey = patch.apiKey !== undefined;
    const hasApiKeys = Array.isArray(patch.apiKeys);
    const hasAddApiKey = patch.addApiKey !== undefined;
    const hasRemoveApiKey = typeof patch.removeApiKeyId === 'string' && patch.removeApiKeyId.trim().length > 0;
    const hasSetApiKeyEnabled = patch.setApiKeyEnabled !== undefined;
    const hasRenameApiKey = patch.renameApiKey !== undefined;
    const hasBaseUrl = patch.baseUrl !== undefined;
    const hasApiFormat = patch.apiFormat !== undefined;
    const hasModels = Array.isArray(patch.models);
    const hasPricing = patch.pricing !== undefined;
    const hasThinkingLevel = patch.thinkingLevel !== undefined;
    const hasThinkingMapping = patch.thinkingMapping !== undefined;
    const hasBilling = patch.billing !== undefined;
    if (!hasApiKey &&
        !hasApiKeys &&
        !hasAddApiKey &&
        !hasRemoveApiKey &&
        !hasSetApiKeyEnabled &&
        !hasRenameApiKey &&
        !hasBaseUrl &&
        !hasApiFormat &&
        !hasModels &&
        !hasPricing &&
        !hasThinkingLevel &&
        !hasThinkingMapping &&
        !hasBilling) {
        throw new HubConfigError('patch_required', 'apiKey, apiKeys, addApiKey, removeApiKeyId, setApiKeyEnabled, renameApiKey, baseUrl, apiFormat, models, pricing, thinkingLevel, thinkingMapping or billing is required', 400);
    }
    const { providersPath } = ensureHubConfigFiles(hubDir);
    const { value: config } = normalizeProviders(readJson(providersPath));
    const index = config.providers.findIndex((p) => p.id === id);
    if (index < 0) {
        throw new HubConfigError('provider_not_found', `Provider not found: ${id}`, 404);
    }
    const provider = {
        ...config.providers[index],
        models: [...config.providers[index].models],
        ...(Array.isArray(config.providers[index].apiKeys)
            ? { apiKeys: config.providers[index].apiKeys.map((s) => ({ ...s })) }
            : {}),
    };
    if (hasApiKey) {
        if (typeof patch.apiKey !== 'string') {
            throw new HubConfigError('invalid_api_key', 'apiKey must be a string', 400);
        }
        const trimmedKey = patch.apiKey.trim();
        delete provider.apiKey;
        if (trimmedKey) {
            const encrypted = encryptApiKey(trimmedKey);
            if (encrypted) {
                provider.apiKeyEnc = encrypted;
                delete provider.api_key_ref;
            }
            else {
                // Graceful headless/non-Electron fallback when safeStorage is unavailable.
                delete provider.apiKeyEnc;
                provider.api_key_ref = `inline:${trimmedKey}`;
            }
        }
        else {
            delete provider.apiKeyEnc;
            delete provider.api_key_ref;
        }
    }
    if (hasApiKeys) {
        const nextSlots = [];
        const seen = new Set();
        for (const raw of patch.apiKeys ?? []) {
            if (!raw || typeof raw !== 'object')
                continue;
            const slotId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `key-${nextSlots.length + 1}`;
            if (seen.has(slotId))
                continue;
            seen.add(slotId);
            const slot = {
                id: slotId,
                ...(typeof raw.label === 'string' && raw.label.trim() ? { label: raw.label.trim().slice(0, 40) } : {}),
                enabled: raw.enabled !== false,
            };
            if (typeof raw.apiKey === 'string' && raw.apiKey.trim()) {
                const encrypted = encryptApiKey(raw.apiKey.trim());
                if (encrypted)
                    slot.apiKeyEnc = encrypted;
                else
                    slot.api_key_ref = `inline:${raw.apiKey.trim()}`;
            }
            else if (typeof raw.apiKeyEnc === 'string' && raw.apiKeyEnc.trim()) {
                slot.apiKeyEnc = raw.apiKeyEnc.trim();
            }
            else if (typeof raw.api_key_ref === 'string' && raw.api_key_ref.trim()) {
                slot.api_key_ref = raw.api_key_ref.trim();
            }
            nextSlots.push(slot);
        }
        if (nextSlots.length > 0)
            provider.apiKeys = nextSlots;
        else
            delete provider.apiKeys;
    }
    if (hasAddApiKey && patch.addApiKey) {
        const rawKey = typeof patch.addApiKey.apiKey === 'string' ? patch.addApiKey.apiKey.trim() : '';
        if (!rawKey) {
            throw new HubConfigError('invalid_api_key', 'addApiKey.apiKey must be a non-empty string', 400);
        }
        const current = Array.isArray(provider.apiKeys) ? [...provider.apiKeys] : [];
        const existingIds = new Set(current.map((s) => s.id));
        let slotId = typeof patch.addApiKey.id === 'string' && patch.addApiKey.id.trim()
            ? patch.addApiKey.id.trim().replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32)
            : '';
        if (!slotId || existingIds.has(slotId)) {
            let n = current.length + 1;
            while (existingIds.has(`key-${n}`))
                n += 1;
            slotId = `key-${n}`;
        }
        const hasPrimary = Boolean((typeof provider.apiKey === 'string' && provider.apiKey.trim()) ||
            (typeof provider.apiKeyEnc === 'string' && provider.apiKeyEnc.trim()) ||
            (typeof provider.api_key_ref === 'string' && provider.api_key_ref.trim()));
        const existingLabels = new Set([
            ...(hasPrimary ? [provider.primaryKeyLabel || 'API #1'] : []),
            ...current.map((s) => s.label || s.id),
        ].map((l) => l.toLowerCase()));
        let defaultLabelNum = current.length + (hasPrimary ? 2 : 1);
        while (existingLabels.has(`api #${defaultLabelNum}`))
            defaultLabelNum += 1;
        const label = typeof patch.addApiKey.label === 'string' && patch.addApiKey.label.trim()
            ? patch.addApiKey.label.trim().slice(0, 40)
            : `API #${defaultLabelNum}`;
        const encrypted = encryptApiKey(rawKey);
        const slot = {
            id: slotId,
            label,
            enabled: patch.addApiKey.enabled !== false,
            ...(encrypted ? { apiKeyEnc: encrypted } : { api_key_ref: `inline:${rawKey}` }),
        };
        current.push(slot);
        provider.apiKeys = current;
    }
    if (hasRemoveApiKey) {
        const targetId = patch.removeApiKeyId.trim();
        if (targetId === 'default') {
            delete provider.apiKey;
            delete provider.apiKeyEnc;
            delete provider.api_key_ref;
            delete provider.primaryKeyLabel;
        }
        else {
            const current = Array.isArray(provider.apiKeys) ? provider.apiKeys : [];
            const remaining = current.filter((s) => s.id !== targetId);
            if (remaining.length > 0)
                provider.apiKeys = remaining;
            else
                delete provider.apiKeys;
        }
    }
    if (hasRenameApiKey && patch.renameApiKey) {
        const targetId = String(patch.renameApiKey.id || '').trim();
        const nextLabel = String(patch.renameApiKey.label || '').trim().slice(0, 40);
        if (targetId && nextLabel) {
            if (targetId === 'default') {
                provider.primaryKeyLabel = nextLabel;
            }
            else if (Array.isArray(provider.apiKeys)) {
                provider.apiKeys = provider.apiKeys.map((s) => s.id === targetId ? { ...s, label: nextLabel } : s);
            }
        }
    }
    if (hasSetApiKeyEnabled && patch.setApiKeyEnabled) {
        const targetId = String(patch.setApiKeyEnabled.id || '').trim();
        const nextEnabled = patch.setApiKeyEnabled.enabled !== false;
        if (Array.isArray(provider.apiKeys)) {
            provider.apiKeys = provider.apiKeys.map((s) => s.id === targetId ? { ...s, enabled: nextEnabled } : s);
        }
    }
    if (hasBaseUrl) {
        provider.base_url = normalizeBaseUrl(patch.baseUrl);
    }
    if (hasApiFormat) {
        if (!isApiFormat(patch.apiFormat)) {
            throw new HubConfigError('invalid_api_format', "apiFormat must be 'openai' | 'anthropic' | 'google' | 'ollama' | 'auto'", 400);
        }
        provider.api_format = patch.apiFormat;
    }
    if (hasThinkingLevel) {
        if (patch.thinkingLevel === null) {
            delete provider.thinking_level;
        }
        else if ((0, types_1.isThinkingLevel)(patch.thinkingLevel)) {
            provider.thinking_level = patch.thinkingLevel;
        }
        else {
            throw new HubConfigError('invalid_thinking_level', "thinkingLevel must be 'off' | 'low' | 'medium' | 'high' or null", 400);
        }
    }
    if (hasThinkingMapping) {
        if (patch.thinkingMapping === null) {
            delete provider.thinking_mapping;
        }
        else if (patch.thinkingMapping && typeof patch.thinkingMapping === 'object') {
            provider.thinking_mapping = patch.thinkingMapping;
        }
        else {
            throw new HubConfigError('invalid_thinking_mapping', 'thinkingMapping must be a ThinkingMapping object or null', 400);
        }
    }
    if (hasBilling) {
        if (patch.billing === null) {
            delete provider.billing;
        }
        else if (patch.billing && typeof patch.billing === 'object') {
            const tag = patch.billing.userBillingTag;
            if (tag !== 'free_verified' &&
                tag !== 'paid_subscription' &&
                tag !== 'paid_payg' &&
                tag !== 'unknown') {
                throw new HubConfigError('invalid_billing_tag', "billing.userBillingTag must be 'free_verified' | 'paid_subscription' | 'paid_payg' | 'unknown'", 400);
            }
            provider.billing = {
                userBillingTag: tag,
                ...(typeof patch.billing.monthlySubscriptionUsd === 'number' &&
                    Number.isFinite(patch.billing.monthlySubscriptionUsd) &&
                    patch.billing.monthlySubscriptionUsd >= 0
                    ? { monthlySubscriptionUsd: patch.billing.monthlySubscriptionUsd }
                    : {}),
                ...(typeof patch.billing.costSensitivity === 'number' &&
                    Number.isFinite(patch.billing.costSensitivity) &&
                    patch.billing.costSensitivity >= 0
                    ? { costSensitivity: Math.min(3, patch.billing.costSensitivity) }
                    : {}),
                ...(typeof patch.billing.note === 'string' && patch.billing.note.trim()
                    ? { note: patch.billing.note.trim().slice(0, 80) }
                    : {}),
                updatedAt: new Date().toISOString(),
            };
        }
        else {
            throw new HubConfigError('invalid_billing', 'billing must be an object or null', 400);
        }
    }
    if (hasModels) {
        const incoming = (patch.models ?? [])
            .filter((m) => !!m && typeof m === 'object' && typeof m.id === 'string' && !!m.id)
            .map((m) => normalizeModelSpec(m));
        const priced = applyPricingPatch(incoming, patch.pricing);
        provider.models = mergeProviderModels(provider.models, priced, patch.mergeMode === 'replace' ? 'replace' : 'merge_preserve_manual');
    }
    else if (hasPricing) {
        provider.models = applyPricingPatch(provider.models, patch.pricing);
    }
    const cleanProvider = isSafeStorageAvailable() ? migrateProviderApiKey(provider).provider : provider;
    const nextConfig = {
        version: 1,
        providers: sanitizeProvidersForWrite(config.providers.map((p, idx) => (idx === index ? cleanProvider : p))),
    };
    writeJsonAtomic(providersPath, nextConfig);
    return { providers: nextConfig, provider: cleanProvider };
}
function addProviderToConfigFile(hubDir, input) {
    if (!input || typeof input !== 'object') {
        throw new HubConfigError('invalid_provider_input', 'Provider input is required', 400);
    }
    const label = typeof input.label === 'string' ? input.label.trim() : '';
    if (!label)
        throw new HubConfigError('label_required', 'label is required', 400);
    if (input.kind !== 'api' && input.kind !== 'local' && input.kind !== 'ide') {
        throw new HubConfigError('invalid_kind', "kind must be 'api', 'local' or 'ide'", 400);
    }
    const isIde = input.kind === 'ide';
    const baseUrl = isIde
        ? typeof input.baseUrl === 'string' && input.baseUrl.trim()
            ? normalizeBaseUrl(input.baseUrl)
            : ''
        : normalizeBaseUrl(input.baseUrl);
    if (input.apiKey !== undefined && typeof input.apiKey !== 'string') {
        throw new HubConfigError('invalid_api_key', 'apiKey must be a string', 400);
    }
    if (input.defaultModel !== undefined && typeof input.defaultModel !== 'string') {
        throw new HubConfigError('invalid_default_model', 'defaultModel must be a string', 400);
    }
    if (input.id !== undefined && typeof input.id !== 'string') {
        throw new HubConfigError('invalid_provider_id', 'id must be a string', 400);
    }
    const { providersPath } = ensureHubConfigFiles(hubDir);
    const { value: config } = normalizeProviders(readJson(providersPath));
    const existingIds = new Set(config.providers.map((p) => p.id));
    let id;
    if (typeof input.id === 'string' && input.id.trim()) {
        id = normalizeExplicitProviderId(input.id);
        if (existingIds.has(id)) {
            throw new HubConfigError('provider_exists', `Provider already exists: ${id}`, 409);
        }
    }
    else {
        const base = slugifyProviderId(label);
        id = base;
        let suffix = 2;
        while (existingIds.has(id)) {
            id = `${base}_${suffix}`;
            suffix += 1;
        }
    }
    const keyTrimmed = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    const encryptedKey = keyTrimmed ? encryptApiKey(keyTrimmed) : undefined;
    const modelId = typeof input.defaultModel === 'string' && input.defaultModel.trim()
        ? input.defaultModel.trim()
        : isIde
            ? 'trae-ide'
            : 'default';
    const normalizedInputModels = Array.isArray(input.models)
        ? input.models
            .filter((m) => !!m && typeof m === 'object' && typeof m.id === 'string' && !!m.id)
            .map((m) => normalizeModelSpec(m))
        : [];
    const models = normalizedInputModels.length
        ? normalizedInputModels
        : [model(modelId, 32768)];
    const ideType = isIde
        ? typeof input.ideType === 'string' && input.ideType.trim()
            ? input.ideType.trim()
            : 'trae'
        : undefined;
    const provider = isIde
        ? {
            id,
            label,
            driver: 'ide',
            quota_driver: 'local_ledger',
            ...(ideType ? { ideType } : {}),
            ...(baseUrl ? { base_url: baseUrl } : {}),
            ...(encryptedKey
                ? { apiKeyEnc: encryptedKey }
                : keyTrimmed
                    ? { api_key_ref: `inline:${keyTrimmed}` }
                    : {}),
            category: 'ide',
            userAdded: true,
            models: applyPricingPatch(models, input.pricing),
        }
        : {
            id,
            label,
            driver: 'api_agent',
            quota_driver: input.kind === 'local' ? 'local_ledger' : 'rate_limit',
            api_format: isApiFormat(input.apiFormat) ? input.apiFormat : 'openai',
            base_url: baseUrl,
            ...(encryptedKey
                ? { apiKeyEnc: encryptedKey }
                : keyTrimmed
                    ? { api_key_ref: `inline:${keyTrimmed}` }
                    : {}),
            category: input.kind === 'local' ? 'local' : 'relay',
            userAdded: true,
            models: applyPricingPatch(models, input.pricing),
        };
    const cleanProvider = isSafeStorageAvailable() ? migrateProviderApiKey(provider).provider : provider;
    const nextConfig = {
        version: 1,
        providers: sanitizeProvidersForWrite([...config.providers, cleanProvider]),
    };
    writeJsonAtomic(providersPath, nextConfig);
    return { providers: nextConfig, provider: cleanProvider };
}
/**
 * REQ-017 §1.1 / §2.3 — hard-delete a user-created provider from `providers.json`.
 * Built-in / protected ids and `custom_models` pseudo-providers are rejected; the
 * remaining entries and all credential fields are preserved and written atomically.
 */
function deleteProviderFromConfigFile(hubDir, providerId, opts = {}) {
    const rawId = typeof providerId === 'string' ? providerId.trim() : '';
    if (!rawId)
        throw new HubConfigError('provider_id_required', 'providerId is required', 400);
    if (rawId.length > 200 || /[\u0000-\u001f\u007f]/.test(rawId)) {
        throw new HubConfigError('invalid_provider_id', 'Invalid providerId', 400);
    }
    if (opts?.source === 'custom_models') {
        throw new HubConfigError('custom_models_readonly', 'custom_models providers are read-only; disable in Hub or promote to a Hub provider instead', 403);
    }
    const id = rawId === 'workbuddy' || rawId === 'workbuddy_cli' || rawId === 'workbuddy:active'
        ? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN
        : rawId;
    if (opts?.source === 'builtin' || isBuiltinProviderId(id)) {
        throw new HubConfigError('builtin_provider_protected', `Built-in provider cannot be deleted: ${id}`, 403);
    }
    const { providersPath } = ensureHubConfigFiles(hubDir);
    const { value: config } = normalizeProviders(readJson(providersPath));
    const index = config.providers.findIndex((p) => p.id === id);
    if (index < 0) {
        throw new HubConfigError('provider_not_found', `Provider not found: ${id}`, 404);
    }
    if (isBuiltinProviderId(config.providers[index].id)) {
        throw new HubConfigError('builtin_provider_protected', `Built-in provider cannot be deleted: ${id}`, 403);
    }
    const found = config.providers[index];
    const provider = isSafeStorageAvailable() ? migrateProviderApiKey(found).provider : found;
    const nextConfig = {
        version: 1,
        providers: sanitizeProvidersForWrite(config.providers.filter((_, idx) => idx !== index)),
    };
    writeJsonAtomic(providersPath, nextConfig);
    return { providers: nextConfig, provider };
}
// ───────────────────────────── Watching ─────────────────────────────
function watchHubConfigs(hubDir, onReload, debounceMs = 250) {
    const watchers = [];
    let timer = null;
    const fire = () => {
        if (timer)
            clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            try {
                onReload();
            }
            catch {
                /* reload errors must not crash the watcher */
            }
        }, debounceMs);
        timer.unref?.();
    };
    for (const file of ['providers.json', 'tiers.json', 'compaction.json']) {
        try {
            const watcher = fs.watch(path.join(hubDir, file), { persistent: false }, fire);
            watcher.on('error', () => undefined);
            watchers.push(watcher);
        }
        catch {
            /* file may not exist yet; ensureHubConfigFiles creates it on load */
        }
    }
    return {
        close() {
            if (timer)
                clearTimeout(timer);
            timer = null;
            for (const watcher of watchers) {
                try {
                    watcher.close();
                }
                catch {
                    /* ignore */
                }
            }
            watchers.length = 0;
        },
    };
}
//# sourceMappingURL=config.js.map