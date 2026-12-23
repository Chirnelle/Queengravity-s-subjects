"use strict";
/**
 * Layered pricing catalog (plan-provider.md §4.1–4.4, §5.1 Phase 1).
 *
 * Priority (highest wins): manual override > provider API pricing (parsed by
 * `discoverModels`) > models.dev public catalog > builtin defaults.
 * Official-site HTML allowlist (L3) is explicitly deferred per user decision 3.
 *
 * Internal prices are always canonical USD per 1M tokens; display metadata
 * keeps the provider's official default currency (user decision 5). All
 * network / filesystem / clock access goes through injectable seams so unit
 * tests stay offline and deterministic.
 */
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
exports.PricingCatalog = exports.PRICING_STALE_WARNING = exports.PRICING_CACHE_FILENAME = exports.MODELS_DEV_MAX_BYTES = exports.MODELS_DEV_TIMEOUT_MS = exports.DISK_TTL_MS = exports.MEMORY_TTL_MS = exports.MODELS_DEV_URL = exports.DEFAULT_USD_TO_CNY = void 0;
exports.emptyPricingState = emptyPricingState;
exports.normalizeModelId = normalizeModelId;
exports.pricingKey = pricingKey;
exports.fromModelPricing = fromModelPricing;
exports.parseModelsDevCatalog = parseModelsDevCatalog;
exports.resolvePricing = resolvePricing;
exports.toProviderModelPriceFields = toProviderModelPriceFields;
const fs = __importStar(require("node:fs"));
const fsp = __importStar(require("node:fs/promises"));
const https = __importStar(require("node:https"));
const path = __importStar(require("node:path"));
const modelDiscovery_1 = require("../shared/modelDiscovery");
var modelDiscovery_2 = require("../shared/modelDiscovery");
Object.defineProperty(exports, "DEFAULT_USD_TO_CNY", { enumerable: true, get: function () { return modelDiscovery_2.DEFAULT_USD_TO_CNY; } });
// ───────────────────────────── Constants ─────────────────────────────
/** Fixed public URL — never derived from user input. */
exports.MODELS_DEV_URL = 'https://models.dev/api.json';
exports.MEMORY_TTL_MS = 5 * 60 * 1000;
exports.DISK_TTL_MS = 24 * 60 * 60 * 1000;
exports.MODELS_DEV_TIMEOUT_MS = 8000;
exports.MODELS_DEV_MAX_BYTES = 16 * 1024 * 1024;
exports.PRICING_CACHE_FILENAME = 'pricing-cache.json';
exports.PRICING_STALE_WARNING = 'pricing stale';
// ───────────────────────────── Pure helpers ─────────────────────────────
function emptyPricingState() {
    return { version: 1, entries: {}, manual: {}, stale: false };
}
function normalizeModelId(id, providerHint) {
    let out = String(id ?? '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, '')
        .replace(/^models\//, '');
    const hint = String(providerHint ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_');
    if (hint && out.startsWith(`${hint}/`))
        out = out.slice(hint.length + 1);
    return out;
}
function pricingKey(providerHint, modelId) {
    const hint = String(providerHint ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_');
    const id = normalizeModelId(modelId ?? '', hint);
    return hint && id ? `${hint}:${id}` : id;
}
function positive(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0)
        return value;
    if (typeof value === 'string' && value.trim()) {
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed >= 0)
            return parsed;
    }
    return undefined;
}
function toRecord(rawPrompt, rawCompletion, currency, source, now, extra = {}) {
    return {
        promptUsd: (0, modelDiscovery_1.normalizeToUsd)(rawPrompt, currency),
        completionUsd: (0, modelDiscovery_1.normalizeToUsd)(rawCompletion, currency),
        ...(extra.cacheReadUsd !== undefined ? { cacheReadUsd: extra.cacheReadUsd } : {}),
        currency,
        rawPrompt,
        rawCompletion,
        ...(extra.rawCacheRead !== undefined ? { rawCacheRead: extra.rawCacheRead } : {}),
        source,
        ...(extra.sourceUrl ? { sourceUrl: extra.sourceUrl } : {}),
        updatedAt: new Date(now).toISOString(),
        ...(extra.contextWindow ? { contextWindow: extra.contextWindow } : {}),
    };
}
/** L1: convert pricing already embedded in a discoverModels response. */
function fromModelPricing(pricing, providerHint, sourceUrl, now = Date.now()) {
    const prompt = pricing.promptUsd;
    const completion = pricing.completionUsd;
    if (positive(prompt) === undefined && positive(completion) === undefined)
        return undefined;
    const currency = (0, modelDiscovery_1.normalizeCurrency)(pricing.currency ?? (0, modelDiscovery_1.officialCurrencyFor)(providerHint));
    const canonicalPrompt = (0, modelDiscovery_1.normalizeToUsd)(pricing.rawPrompt ?? positive(prompt) ?? 0, pricing.rawPrompt !== undefined ? currency : 'USD');
    const canonicalCompletion = (0, modelDiscovery_1.normalizeToUsd)(pricing.rawCompletion ?? positive(completion) ?? 0, pricing.rawCompletion !== undefined ? currency : 'USD');
    const cacheIsCanonical = pricing.cacheReadUsd !== undefined;
    const rawCacheRead = pricing.cacheReadUsd ?? pricing.rawCacheRead;
    const cacheUsd = positive(rawCacheRead) !== undefined ? (0, modelDiscovery_1.normalizeToUsd)(rawCacheRead, cacheIsCanonical ? 'USD' : currency) : undefined;
    return {
        promptUsd: canonicalPrompt,
        completionUsd: canonicalCompletion,
        ...(cacheUsd !== undefined ? { cacheReadUsd: cacheUsd } : {}),
        currency,
        ...(positive(pricing.rawPrompt) !== undefined ? { rawPrompt: pricing.rawPrompt } : {}),
        ...(positive(pricing.rawCompletion) !== undefined ? { rawCompletion: pricing.rawCompletion } : {}),
        ...(cacheUsd !== undefined && !cacheIsCanonical ? { rawCacheRead } : {}),
        source: 'provider_api',
        ...(sourceUrl ? { sourceUrl } : {}),
        updatedAt: new Date(now).toISOString(),
    };
}
function specFromModelsDev(spec, providerHint, now) {
    const cost = spec.cost && typeof spec.cost === 'object' ? spec.cost : {};
    const prompt = positive(cost.input ?? cost.prompt);
    const completion = positive(cost.output ?? cost.completion);
    if (prompt === undefined && completion === undefined)
        return undefined;
    const currency = (0, modelDiscovery_1.normalizeCurrency)(spec.currency ?? cost.currency ?? (0, modelDiscovery_1.officialCurrencyFor)(providerHint));
    const cacheRead = positive(cost.cache_read ?? cost.cacheRead);
    const contextWindow = positive(spec.limit?.context ?? spec.context_window ?? spec.contextWindow);
    return toRecord(prompt ?? 0, completion ?? 0, currency, 'models_dev', now, {
        ...(cacheRead !== undefined ? { cacheReadUsd: (0, modelDiscovery_1.normalizeToUsd)(cacheRead, currency), rawCacheRead: cacheRead } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        sourceUrl: exports.MODELS_DEV_URL,
    });
}
/** L2: parse a models.dev/api.json payload into canonical entries. Pure. */
function parseModelsDevCatalog(data, now = Date.now()) {
    const out = {};
    if (!data || typeof data !== 'object')
        return out;
    const root = data;
    const providers = root.providers && typeof root.providers === 'object' ? root.providers : root;
    const addModels = (hint, models) => {
        if (!models)
            return;
        const keyOf = (id) => pricingKey(hint, id);
        if (Array.isArray(models)) {
            for (const spec of models) {
                if (!spec || typeof spec !== 'object')
                    continue;
                const item = spec;
                const id = String(item.id ?? item.name ?? item.model ?? '');
                if (!id)
                    continue;
                const record = specFromModelsDev(item, hint, now);
                if (record)
                    out[keyOf(id)] = record;
            }
            return;
        }
        if (typeof models !== 'object')
            return;
        for (const [id, spec] of Object.entries(models)) {
            if (!spec || typeof spec !== 'object')
                continue;
            const record = specFromModelsDev(spec, hint, now);
            if (record)
                out[keyOf(id)] = record;
        }
    };
    for (const [providerId, provider] of Object.entries(providers)) {
        if (!provider || typeof provider !== 'object')
            continue;
        const value = provider;
        addModels(providerId, value.models ?? (Array.isArray(value) ? value : undefined));
    }
    return out;
}
/** Candidate keys allow `openai/gpt-4o` (OpenRouter style) to match models.dev. */
function candidateKeys(model) {
    const hint = String(model.providerHint ?? model.provider ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_');
    const normalized = normalizeModelId(model.id ?? '', hint);
    const lastSegment = normalized.includes('/') ? normalized.slice(normalized.lastIndexOf('/') + 1) : '';
    const hints = [hint];
    if (hint === 'google_gemini' || hint === 'google_ai_studio' || hint === 'aistudio')
        hints.push('google');
    else if (hint === 'opencode')
        hints.push('opencode_go');
    else if (hint === 'opencode_go')
        hints.push('opencode');
    const keys = [];
    for (const h of hints) {
        keys.push(pricingKey(h, normalized));
        if (lastSegment && lastSegment !== normalized) {
            keys.push(pricingKey(h, lastSegment));
            const prefix = normalized.slice(0, normalized.indexOf('/'));
            if (prefix)
                keys.push(pricingKey(prefix, lastSegment));
        }
    }
    if (!hint)
        keys.push(pricingKey('', lastSegment || normalized));
    return [...new Set(keys.filter(Boolean))];
}
/** Layered resolution: L0 manual > L1 provider API > L2 models.dev. */
function resolvePricing(model, state) {
    const keys = candidateKeys(model);
    for (const key of keys) {
        if (state.manual[key]) {
            return { record: state.manual[key], source: 'manual', stale: false };
        }
    }
    if (model.pricing) {
        const record = fromModelPricing(model.pricing, model.providerHint ?? model.provider);
        if (record)
            return { record, source: 'provider_api', stale: false };
    }
    for (const key of keys) {
        if (state.entries[key]) {
            return { record: state.entries[key], source: 'models_dev', stale: state.stale };
        }
    }
    return undefined;
}
/** Shape consumed by HUD cards / costRouter (§4.3). Pure. */
function toProviderModelPriceFields(record) {
    return {
        price_per_1m_in: record.promptUsd,
        price_per_1m_out: record.completionUsd,
        ...(record.cacheReadUsd !== undefined ? { price_per_1m_cache_read: record.cacheReadUsd } : {}),
        price_currency: record.currency,
        price_raw_in: record.rawPrompt ?? record.promptUsd,
        price_raw_out: record.rawCompletion ?? record.completionUsd,
        ...(record.rawCacheRead !== undefined ? { price_raw_cache_read: record.rawCacheRead } : {}),
        price_source: record.source,
        price_source_url: record.sourceUrl ?? '',
        price_updated_at: record.updatedAt,
        is_free: record.promptUsd === 0 && record.completionUsd === 0,
    };
}
// ───────────────────────────── Default seams ─────────────────────────────
function flattenHeaders(headers) {
    const out = {};
    for (const [name, value] of Object.entries(headers)) {
        if (typeof value === 'string')
            out[name.toLowerCase()] = value;
        else if (Array.isArray(value))
            out[name.toLowerCase()] = value.join(', ');
    }
    return out;
}
/** https-only streaming transport with hard byte cap and timeout. */
const defaultRequestFn = (url, options) => new Promise((resolve, reject) => {
    let parsed;
    try {
        parsed = new URL(url);
    }
    catch (error) {
        reject(error);
        return;
    }
    if (parsed.protocol !== 'https:') {
        reject(new Error('Only https is allowed for the pricing catalog'));
        return;
    }
    const req = https.request(parsed, {
        method: options.method,
        headers: options.headers,
        rejectUnauthorized: !options.allowUnauthorized,
    }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
            size += chunk.length;
            if (size > options.maxBytes) {
                req.destroy();
                res.resume();
                reject(new Error(`Response exceeds ${options.maxBytes} bytes`));
                return;
            }
            chunks.push(chunk);
        });
        res.on('end', () => resolve({
            status: res.statusCode || 502,
            headers: flattenHeaders(res.headers),
            body: Buffer.concat(chunks).toString('utf8'),
        }));
        res.on('error', reject);
    });
    req.setTimeout(options.timeoutMs, () => req.destroy(new Error(`Request timed out after ${options.timeoutMs}ms`)));
    req.on('error', reject);
    req.end();
});
const defaultFs = {
    readFile: (file) => fsp.readFile(file, 'utf8'),
    writeFile: (file, data, options) => fsp.writeFile(file, data, { encoding: 'utf8', mode: options?.mode, flag: (options?.flag ?? 'w') }),
    mkdir: async (dir, options) => {
        await fsp.mkdir(dir, { recursive: options?.recursive ?? true, mode: options?.mode });
    },
    rename: (from, to) => fsp.rename(from, to),
    unlink: (file) => fsp.unlink(file),
    exists: async (file) => {
        try {
            await fsp.access(file, fs.constants.F_OK);
            return true;
        }
        catch {
            return false;
        }
    },
};
// ───────────────────────────── Catalog ─────────────────────────────
class PricingCatalog {
    constructor(hubDir, deps = {}) {
        this.state = emptyPricingState();
        this.memoryFetchedAt = 0;
        this.hubDir = hubDir;
        this.deps = deps;
        this.fs = {
            readFile: deps.fs?.readFile ?? defaultFs.readFile,
            writeFile: deps.fs?.writeFile ?? defaultFs.writeFile,
            mkdir: deps.fs?.mkdir ?? defaultFs.mkdir,
            rename: deps.fs?.rename ?? defaultFs.rename,
            unlink: deps.fs?.unlink ?? defaultFs.unlink,
            exists: deps.fs?.exists ?? defaultFs.exists,
        };
    }
    get cachePath() {
        return path.join(this.hubDir, exports.PRICING_CACHE_FILENAME);
    }
    getState() {
        return this.state;
    }
    now() {
        return this.deps.now ? this.deps.now() : Date.now();
    }
    redact(message) {
        return (0, modelDiscovery_1.redactSecrets)(message, this.deps.secrets ?? []);
    }
    /** Load the 24h disk cache. Expired data is retained but marked stale. */
    async load() {
        try {
            const text = await this.fs.readFile(this.cachePath);
            const parsed = JSON.parse(text);
            const entries = this.validRecords(parsed.entries);
            const manual = this.validRecords(parsed.manual);
            const fetchedAt = positive(parsed.fetchedAt);
            const stale = fetchedAt === undefined || this.now() - fetchedAt > exports.DISK_TTL_MS;
            this.state = {
                version: 1,
                ...(fetchedAt !== undefined ? { fetchedAt } : {}),
                ...(typeof parsed.etag === 'string' && parsed.etag ? { etag: parsed.etag } : {}),
                entries,
                manual,
                stale,
            };
            this.memoryFetchedAt = this.now();
        }
        catch {
            this.state = emptyPricingState();
        }
        return this.state;
    }
    validRecords(value) {
        const out = {};
        if (!value || typeof value !== 'object' || Array.isArray(value))
            return out;
        for (const [key, raw] of Object.entries(value)) {
            const record = raw;
            if (!record || typeof record !== 'object')
                continue;
            const promptUsd = positive(record.promptUsd);
            const completionUsd = positive(record.completionUsd);
            if (promptUsd === undefined && completionUsd === undefined)
                continue;
            out[key] = {
                promptUsd: promptUsd ?? 0,
                completionUsd: completionUsd ?? 0,
                currency: (0, modelDiscovery_1.normalizeCurrency)(record.currency),
                ...(positive(record.cacheReadUsd) !== undefined ? { cacheReadUsd: positive(record.cacheReadUsd) } : {}),
                ...(positive(record.rawPrompt) !== undefined ? { rawPrompt: positive(record.rawPrompt) } : {}),
                ...(positive(record.rawCompletion) !== undefined ? { rawCompletion: positive(record.rawCompletion) } : {}),
                ...(positive(record.rawCacheRead) !== undefined ? { rawCacheRead: positive(record.rawCacheRead) } : {}),
                source: this.validSource(record.source),
                ...(typeof record.sourceUrl === 'string' ? { sourceUrl: record.sourceUrl } : {}),
                updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : new Date(this.now()).toISOString(),
                ...(positive(record.contextWindow) !== undefined ? { contextWindow: positive(record.contextWindow) } : {}),
            };
        }
        return out;
    }
    validSource(value) {
        const allowed = ['manual', 'provider_api', 'models_dev', 'official_web', 'builtin'];
        return allowed.includes(value) ? value : 'models_dev';
    }
    /** Atomic temp-file + rename write (mirrors hub/config.ts writeJsonAtomic). */
    async persist() {
        const file = this.cachePath;
        await this.fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        const suffix = this.deps.randomId
            ? this.deps.randomId()
            : `${process.pid}.${this.now()}.${Math.random().toString(36).slice(2)}`;
        const temporary = `${file}.${suffix}.tmp`;
        try {
            await this.fs.writeFile(temporary, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
            await this.fs.rename(temporary, file);
        }
        finally {
            if (await this.fs.exists(temporary))
                await this.fs.unlink(temporary);
        }
    }
    /**
     * Refresh L2 from models.dev. Never sends user credentials, custom headers
     * or cookies; only Accept + conditional If-None-Match. Any failure retains
     * the previous pricing and is reported non-blockingly.
     */
    async refresh(options = {}) {
        const now = this.now();
        if (!options.force &&
            this.memoryFetchedAt > 0 &&
            now - this.memoryFetchedAt < exports.MEMORY_TTL_MS &&
            !this.state.stale) {
            return { ok: true, status: 'fresh', entries: Object.keys(this.state.entries).length, stale: false, warnings: [] };
        }
        const fail = (code, message, status) => {
            this.state = { ...this.state, stale: true };
            return {
                ok: false,
                status: 'failed',
                entries: Object.keys(this.state.entries).length,
                stale: true,
                warnings: [exports.PRICING_STALE_WARNING],
                error: { code, message: this.redact(message), ...(status === undefined ? {} : { status }) },
            };
        };
        try {
            const url = new URL(exports.MODELS_DEV_URL);
            if (url.protocol !== 'https:' || !(0, modelDiscovery_1.isSafePublicHost)(url.hostname)) {
                return fail('blocked_target', 'Pricing catalog target blocked');
            }
            const guard = await (0, modelDiscovery_1.assertSafeTargetUrl)(url, { kind: 'api', dnsLookup: this.deps.dnsLookup });
            if (!guard.ok)
                return fail('blocked_target', `Pricing catalog target blocked: ${guard.reason}`);
            // Zero credentials: no apiKey, no customHeaders, no cookies on this hop.
            const headers = { Accept: 'application/json' };
            if (this.state.etag)
                headers['If-None-Match'] = this.state.etag;
            const requestFn = this.deps.requestFn ?? defaultRequestFn;
            const response = await requestFn(exports.MODELS_DEV_URL, {
                method: 'GET',
                headers,
                timeoutMs: exports.MODELS_DEV_TIMEOUT_MS,
                maxBytes: exports.MODELS_DEV_MAX_BYTES,
                allowUnauthorized: false,
            });
            // 304 is a cache revalidation response, not a redirect.
            if (response.status === 304) {
                this.state = { ...this.state, fetchedAt: now, stale: false };
                this.memoryFetchedAt = now;
                await this.persist();
                return { ok: true, status: 'not_modified', entries: Object.keys(this.state.entries).length, stale: false, warnings: [] };
            }
            // No redirect following (redirect: 'manual' semantics).
            if (response.status >= 300 && response.status < 400)
                return fail('redirect_refused', 'Redirect refused', response.status);
            if (response.status < 200 || response.status >= 300) {
                return fail('http_error', `Pricing catalog returned HTTP ${response.status}`, response.status);
            }
            let data;
            try {
                data = response.body ? JSON.parse(response.body) : undefined;
            }
            catch {
                return fail('invalid_json', 'Invalid models.dev JSON');
            }
            const entries = parseModelsDevCatalog(data, now);
            if (!Object.keys(entries).length)
                return fail('invalid_catalog', 'models.dev catalog had no usable prices');
            const etag = response.headers['etag'] ?? response.headers['if-none-match'];
            this.state = {
                version: 1,
                fetchedAt: now,
                ...(etag ? { etag } : {}),
                entries,
                manual: { ...this.state.manual },
                stale: false,
            };
            this.memoryFetchedAt = now;
            await this.persist();
            return { ok: true, status: 'updated', entries: Object.keys(entries).length, stale: false, warnings: [] };
        }
        catch (error) {
            return fail('discovery_error', error instanceof Error ? error.message : String(error));
        }
    }
    /** L0 write; never affected by refresh. */
    async setManualOverride(providerHint, modelId, input) {
        const now = this.now();
        const currency = (0, modelDiscovery_1.normalizeCurrency)(input.currency ?? (0, modelDiscovery_1.officialCurrencyFor)(providerHint));
        const rawPrompt = input.rawPrompt ?? positive(input.promptUsd) ?? 0;
        const rawCompletion = input.rawCompletion ?? positive(input.completionUsd) ?? 0;
        const rawCacheRead = input.rawCacheRead ?? input.cacheReadUsd;
        const promptUsd = input.promptUsd !== undefined ? positive(input.promptUsd) ?? 0 : (0, modelDiscovery_1.normalizeToUsd)(rawPrompt, currency);
        const completionUsd = input.completionUsd !== undefined ? positive(input.completionUsd) ?? 0 : (0, modelDiscovery_1.normalizeToUsd)(rawCompletion, currency);
        const record = toRecord(rawPrompt, rawCompletion, currency, 'manual', now, {
            cacheReadUsd: rawCacheRead !== undefined && positive(rawCacheRead) !== undefined
                ? (0, modelDiscovery_1.normalizeToUsd)(rawCacheRead, currency)
                : undefined,
            rawCacheRead: rawCacheRead !== undefined ? positive(rawCacheRead) : undefined,
            sourceUrl: '',
        });
        record.promptUsd = promptUsd;
        record.completionUsd = completionUsd;
        this.state = {
            ...this.state,
            manual: { ...this.state.manual, [pricingKey(providerHint, modelId)]: record },
        };
        await this.persist();
        return record;
    }
    /** Returns true when an override actually existed. */
    async clearManualOverride(providerHint, modelId) {
        const key = pricingKey(providerHint, modelId);
        if (!this.state.manual[key])
            return false;
        const manual = { ...this.state.manual };
        delete manual[key];
        this.state = { ...this.state, manual };
        await this.persist();
        return true;
    }
    resolve(model) {
        return resolvePricing(model, this.state);
    }
}
exports.PricingCatalog = PricingCatalog;
//# sourceMappingURL=pricingCatalog.js.map