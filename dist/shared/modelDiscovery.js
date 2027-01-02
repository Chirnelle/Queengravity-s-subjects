"use strict";
/**
 * Stateless shared model discovery engine (plan-provider.md §1.2, §3.1–3.4).
 *
 * Node builtins only: no Electron, no Store, no module-level mutable state.
 * Both the Hub and `src/modelManagement.ts` can call this module directly.
 *
 * Security invariants:
 *  - only http(s) URLs without embedded credentials;
 *  - `kind: 'api'` requires https (loopback proxy excepted), `kind: 'local'`
 *    permits loopback and LAN private IPs (per user decision 4), but never
 *    cloud metadata / link-local addresses;
 *  - DNS is resolved before every request so hostname rebinding is rejected;
 *  - at most 2 same-origin redirects, no cross-origin redirect, no credential
 *    forwarding on cross-origin hops;
 *  - bounded candidates (3), pages (50), time (30s), models (10000) and bytes
 *    (8MB default);
 *  - every error string is passed through `redactSecrets` before it leaves.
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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.PROVIDER_DEFAULT_CURRENCY = exports.DEFAULT_USD_TO_CNY = void 0;
exports.normalizeCurrency = normalizeCurrency;
exports.normalizeToUsd = normalizeToUsd;
exports.officialCurrencyFor = officialCurrencyFor;
exports.checkedUrl = checkedUrl;
exports.classifyIpAddress = classifyIpAddress;
exports.isSafePublicHost = isSafePublicHost;
exports.assertSafeTargetUrl = assertSafeTargetUrl;
exports.redactSecrets = redactSecrets;
exports.resolveFormat = resolveFormat;
exports.workersAiAccountPath = workersAiAccountPath;
exports.buildCandidateUrls = buildCandidateUrls;
exports.buildAuthHeaders = buildAuthHeaders;
exports.parseModelList = parseModelList;
exports.discoverModels = discoverModels;
const http = __importStar(require("node:http"));
const https = __importStar(require("node:https"));
const node_dns_1 = __importDefault(require("node:dns"));
/** Shared with the pricing catalog: internal prices are always USD per 1M tokens. */
exports.DEFAULT_USD_TO_CNY = 7.2;
/** Official default display currency per provider (user decision 5). */
exports.PROVIDER_DEFAULT_CURRENCY = {
    deepseek: 'CNY',
    zhipu: 'CNY',
    dashscope: 'CNY',
    minimax: 'CNY',
    openai: 'USD',
    anthropic: 'USD',
    google: 'USD',
    google_gemini: 'USD',
    openrouter: 'USD',
    openrouter_free: 'USD',
    ollama: 'USD',
};
// ───────────────────────────── Free / chat filters ─────────────────────────────
/** True when the provider hint/base URL points at an OpenRouter free pool. */
function isOpenRouterFreeHint(providerHint, baseUrl) {
    const hint = String(providerHint ?? '');
    if (/openrouter[_-]?free/i.test(hint))
        return true;
    return /openrouter\.ai/i.test(String(baseUrl ?? '')) && /(?:^|[_-])free(?:$|[_-\d])/i.test(hint);
}
/** True when a discovered model is free (`:free` suffix or zero prompt+completion price). */
function isDiscoveredFreeModel(m) {
    if (m.is_free === true)
        return true;
    if (m.id.toLowerCase().endsWith(':free'))
        return true;
    return m.pricing?.promptUsd === 0 && m.pricing?.completionUsd === 0;
}
/** Non-chat modalities (TTS, image, embeddings, guards, video, robotics). */
const NON_CHAT_DISCOVERY_RE = /(?:^|[-_/])(?:tts|audio|speech|imagen|veo|embedding|embed|aqa|lyria|robotics|computer-use|prompt-guard)(?:[-_/]|$)/i;
// ───────────────────────────── Currency helpers ─────────────────────────────
function normalizeCurrency(value) {
    const v = String(value ?? '').trim().toLowerCase();
    if (v === 'cny' || v === 'rmb' || v === '¥' || v === 'yuan')
        return 'CNY';
    return 'USD';
}
/** Convert an official-currency amount into the canonical internal USD/1M unit. */
function normalizeToUsd(value, currency = 'USD') {
    return currency === 'CNY' ? value / exports.DEFAULT_USD_TO_CNY : value;
}
function officialCurrencyFor(providerHint) {
    const key = String(providerHint ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_');
    return exports.PROVIDER_DEFAULT_CURRENCY[key] ?? 'USD';
}
// ───────────────────────────── URL + SSRF guards ─────────────────────────────
/** Mirrors `src/hub/iconResolver.ts:checkedUrl` semantics without a Hub dependency. */
function checkedUrl(value) {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('Use an HTTP(S) URL without embedded credentials');
    }
    url.hash = '';
    return url;
}
function classifyIpAddress(raw) {
    let a = String(raw ?? '')
        .trim()
        .toLowerCase();
    if (a === 'metadata.google.internal')
        return 'metadata';
    if (a.startsWith('::ffff:'))
        a = a.slice('::ffff:'.length);
    if (a === '::1' || a === '::')
        return 'loopback';
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(a)) {
        const nums = a.split('.').map(Number);
        if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
            return 'invalid';
        const [o, b, c, d] = nums;
        if (o === 169 && b === 254) {
            return (c === 169 && d === 254) || (c === 170 && d === 2) ? 'metadata' : 'linklocal';
        }
        if (o === 127 || o === 0)
            return 'loopback';
        if (o === 10)
            return 'private';
        if (o === 172 && b >= 16 && b <= 31)
            return 'private';
        if (o === 192 && b === 168)
            return 'private';
        if (o === 100 && b >= 64 && b <= 127)
            return 'private';
        if (o >= 224)
            return 'invalid';
        return 'public';
    }
    if (a.includes(':')) {
        if (a.startsWith('fc') || a.startsWith('fd'))
            return 'private';
        if (a.startsWith('fe80'))
            return 'linklocal';
        if (a.includes('.'))
            return classifyIpAddress(a.split(':').pop() || '');
        return 'public';
    }
    if (a === 'localhost' || a.endsWith('.localhost'))
        return 'loopback';
    if (a.endsWith('.local') || a.endsWith('.internal') || a.endsWith('.lan') || a.endsWith('.home.arpa')) {
        return 'private';
    }
    return 'invalid'; // a hostname must be DNS-resolved first
}
/** Strict IPv6 literal validation: no port, zone id, userinfo or URL syntax. */
function isIpv6Literal(value) {
    if (!value || value.includes('[') || value.includes(']'))
        return false;
    const halves = value.split('::');
    if (halves.length > 2)
        return false;
    const compressed = halves.length === 2;
    const groups = [...(halves[0] ? halves[0].split(':') : []), ...(compressed && halves[1] ? halves[1].split(':') : [])];
    if (groups.length > 8)
        return false;
    let ipv4Tail = false;
    for (let i = 0; i < groups.length; i++) {
        const group = groups[i];
        if (group.includes('.')) {
            if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(group))
                return false;
            if (group.split('.').map(Number).some((n) => !Number.isInteger(n) || n < 0 || n > 255))
                return false;
            if (ipv4Tail || i !== groups.length - 1)
                return false; // IPv4 may only be the final group
            ipv4Tail = true;
        }
        else if (!/^[0-9a-f]{1,4}$/.test(group)) {
            return false;
        }
    }
    if (ipv4Tail)
        return compressed ? groups.length < 8 : groups.length === 7;
    return compressed ? groups.length < 8 : groups.length === 8;
}
/** Pure hostname check mirroring `isSafePublicHost` in iconResolver.ts. */
function isSafePublicHost(host) {
    if (!host || typeof host !== 'string')
        return false;
    const h = host.trim().toLowerCase().replace(/\.$/, '');
    if (!h)
        return false;
    // Reject URL syntax outright: scheme, path, query, fragment, userinfo, port, zone id.
    if (/[/?#@%\s]/.test(h))
        return false;
    let candidate = h;
    if (candidate.startsWith('[')) {
        if (!candidate.endsWith(']'))
            return false;
        candidate = candidate.slice(1, -1);
        return isIpv6Literal(candidate) && classifyIpAddress(candidate) === 'public';
    }
    if (candidate.includes(':')) {
        // An unbracketed colon is only valid as part of a true IPv6 literal, never a port.
        return isIpv6Literal(candidate) && classifyIpAddress(candidate) === 'public';
    }
    if (!/^[a-z0-9.-]+$/.test(candidate))
        return false;
    if (candidate === 'localhost' || candidate.endsWith('.localhost'))
        return false;
    if (candidate.endsWith('.local') || candidate.endsWith('.internal') || candidate.endsWith('.lan') || candidate.endsWith('.home.arpa'))
        return false;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(candidate))
        return classifyIpAddress(candidate) === 'public';
    if (!candidate.includes('.'))
        return false;
    if (candidate.split('.').some((label) => !label || label.length > 63))
        return false;
    return /^[a-z]{2,}$/.test(candidate.split('.').pop() || '');
}
const defaultDnsLookup = (hostname) => new Promise((resolve, reject) => {
    node_dns_1.default.lookup(hostname, { all: true }, (error, addresses) => {
        if (error)
            reject(error);
        else
            resolve(addresses);
    });
});
/**
 * Validate a fetch target. DNS resolution is mandatory for hostnames so a
 * resolved private/rebound IP cannot slip past a string-only hostname check.
 */
async function assertSafeTargetUrl(url, options) {
    let parsed;
    try {
        parsed = url instanceof URL ? url : new URL(url);
    }
    catch {
        return { ok: false, reason: 'invalid_url' };
    }
    if (!['http:', 'https:'].includes(parsed.protocol))
        return { ok: false, reason: 'unsupported_protocol' };
    if (parsed.username || parsed.password)
        return { ok: false, reason: 'embedded_credentials' };
    const host = parsed.hostname
        .toLowerCase()
        .replace(/^\[|\]$/g, '')
        .replace(/\.$/, '');
    if (!host)
        return { ok: false, reason: 'missing_host' };
    const kind = options.kind ?? 'api';
    const allowLan = options.allowLan ?? (kind === 'local');
    let classes;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':') || host.includes('.')) {
        if (isIpLiteral(host) || host.includes(':') || !isDnsHostname(host)) {
            classes = [classifyIpAddress(host)];
        }
        else {
            try {
                const addresses = await (options.dnsLookup ?? defaultDnsLookup)(host);
                if (!addresses || !addresses.length)
                    return { ok: false, reason: 'dns_no_addresses' };
                classes = addresses.map((entry) => classifyIpAddress(entry.address));
            }
            catch {
                return { ok: false, reason: 'dns_resolution_failed' };
            }
        }
    }
    else {
        classes = [classifyIpAddress(host)];
    }
    if (classes.some((c) => c === 'invalid' || c === 'metadata' || c === 'linklocal')) {
        return { ok: false, reason: 'blocked_address', classes };
    }
    const hasLoopback = classes.includes('loopback');
    const hasPrivate = classes.includes('private');
    if (hasPrivate && !allowLan)
        return { ok: false, reason: 'private_address_blocked', classes };
    if (kind === 'api' && !hasLoopback && parsed.protocol !== 'https:') {
        return { ok: false, reason: 'https_required', classes };
    }
    return { ok: true, classes };
}
function isIpLiteral(host) {
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}
function isDnsHostname(host) {
    return /^[a-z0-9.-]+$/.test(host) && host.includes('.') && /^[a-z]{2,}$/.test(host.split('.').pop() || '');
}
// ───────────────────────────── Redaction ─────────────────────────────
/** Scrub known secrets plus common credential shapes from any outbound text. */
function redactSecrets(text, secrets = []) {
    let out = String(text ?? '');
    for (const secret of secrets) {
        if (typeof secret === 'string' && secret.length >= 4)
            out = out.split(secret).join('***REDACTED***');
    }
    out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***REDACTED***');
    out = out.replace(/(x-api-key["':\s]+)[A-Za-z0-9._~+/=-]+/gi, '$1***REDACTED***');
    out = out.replace(/(x-goog-api-key["':\s]+)[A-Za-z0-9._~+/=-]+/gi, '$1***REDACTED***');
    out = out.replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{10,})\b/g, '***REDACTED***');
    return out;
}
// ───────────────────────────── Candidate URLs ─────────────────────────────
function resolveFormat(apiFormat, baseUrl, providerHint) {
    if (apiFormat !== 'auto')
        return apiFormat;
    const hint = String(providerHint ?? '')
        .toLowerCase();
    let host = '';
    try {
        host = new URL(baseUrl).hostname.toLowerCase();
    }
    catch {
        // falls through to the openai default
    }
    if (/ollama|11434/.test(hint) || host === 'ollama')
        return 'ollama';
    if (/anthropic|claude/.test(hint) || host.includes('anthropic'))
        return 'anthropic';
    if (/google|gemini|generativelanguage/.test(hint) || host.includes('googleapis'))
        return 'google';
    return 'openai';
}
function joinPath(base, suffix) {
    const out = new URL(base.toString());
    const trimmed = out.pathname.replace(/\/+$/, '');
    out.pathname = trimmed ? `${trimmed}/${suffix.replace(/^\/+/, '')}` : `/${suffix.replace(/^\/+/, '')}`;
    out.search = '';
    return out.toString();
}
/**
 * Resolve the Cloudflare Workers AI account path (`/client/v4/accounts/<id>/ai`).
 * Mirrors `src/providers.ts:workersAiAccountPath` without an Electron dependency,
 * additionally recognizing Hub provider hints (`cloudflare_workers_ai`, `workers-ai`).
 */
function workersAiAccountPath(baseUrl, providerHint) {
    let url;
    try {
        url = checkedUrl(baseUrl);
    }
    catch {
        return undefined;
    }
    const hint = String(providerHint ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_');
    const hintMatch = hint === 'cloudflare_workers_ai' || hint === 'workers_ai';
    if (!hintMatch &&
        !(url.origin === 'https://api.cloudflare.com' && /^\/client\/v4\/accounts\//i.test(url.pathname))) {
        return undefined;
    }
    const match = url.pathname.match(/^(\/client\/v4\/accounts\/([^/]+)\/ai)\/v1(?:\/chat\/completions)?\/?$/i);
    if (!match || !/^[a-f0-9]{32}$/i.test(match[2]))
        return undefined;
    return match[1];
}
const CLOUDFLARE_MODELS_ERROR = 'Cloudflare model catalog request failed — check the Account ID and Workers AI token permissions';
/** Bounded, deduplicated candidate list (max 3) per protocol format. */
function buildCandidateUrls(baseUrl, format, providerHint) {
    const base = checkedUrl(baseUrl);
    const workersPath = workersAiAccountPath(base.toString(), providerHint);
    if (workersPath) {
        return [
            `${base.origin}${workersPath}/models/search?format=openrouter&task=Text%20Generation&per_page=100&page=1`,
        ];
    }
    const stripped = new URL(base.toString());
    stripped.search = '';
    stripped.hash = '';
    let pathname = stripped.pathname.replace(/\/+$/, '');
    pathname = pathname.replace(/\/(chat\/completions|completions|responses|messages|models)$/i, '');
    stripped.pathname = pathname;
    const versioned = /\/(?:v\d+(?:beta\d*)?|api\/v\d+)$/i.test(pathname);
    let candidates;
    if (format === 'ollama') {
        const origin = base.origin;
        candidates = [`${origin}/api/tags`, `${origin}/v1/models`];
        if (pathname && pathname !== '/') {
            candidates = [joinPath(stripped, 'api/tags'), ...candidates, joinPath(stripped, 'v1/models')];
        }
    }
    else if (format === 'anthropic') {
        candidates = [versioned ? joinPath(stripped, 'models') : joinPath(stripped, 'v1/models')];
    }
    else if (format === 'google') {
        candidates = [versioned ? joinPath(stripped, 'models') : joinPath(stripped, 'v1beta/models')];
    }
    else {
        candidates = versioned
            ? [joinPath(stripped, 'models')]
            : [joinPath(stripped, 'v1/models'), joinPath(stripped, 'models')];
    }
    if (providerHint === 'dashscope')
        candidates.unshift(joinPath(stripped, 'api/v1/models'));
    return [...new Set(candidates)].slice(0, 3);
}
function buildAuthHeaders(format, apiKey, customHeaders = {}) {
    const headers = { Accept: 'application/json' };
    for (const [name, value] of Object.entries(customHeaders)) {
        if (/^(host|content-length|connection|transfer-encoding)$/i.test(name)) {
            throw new Error(`Reserved HTTP header: ${name}`);
        }
        http.validateHeaderName(name);
        http.validateHeaderValue(name, String(value));
        headers[name] = String(value);
    }
    if (format === 'anthropic')
        headers['anthropic-version'] = '2023-06-01';
    // Never emit an empty Bearer header — it breaks unauthenticated local servers.
    if (apiKey && apiKey !== 'none') {
        if (format === 'anthropic')
            headers['x-api-key'] = apiKey;
        else if (format === 'google')
            headers['x-goog-api-key'] = apiKey;
        else
            headers.Authorization = `Bearer ${apiKey}`;
    }
    return headers;
}
// ───────────────────────────── Parsing ─────────────────────────────
function numberValue(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0)
        return value;
    if (typeof value === 'string' && value.trim()) {
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed >= 0)
            return parsed;
    }
    return undefined;
}
function perTokenToUsd(value) {
    const n = numberValue(value);
    // Round to 12 significant digits so binary-float noise (e.g. 0.0000072 *
    // 1e6 = 7.199999999999999) never leaks into rawPrompt/rawCompletion.
    return n === undefined ? undefined : Number((n * 1000000).toPrecision(12));
}
function positiveLimit(...values) {
    return values.find((value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 1000000000);
}
function extractPricing(item, format) {
    const providerPricing = item.pricing && typeof item.pricing === 'object' ? item.pricing : undefined;
    let prompt = perTokenToUsd(providerPricing?.prompt ?? providerPricing?.input);
    let completion = perTokenToUsd(providerPricing?.completion ?? providerPricing?.output);
    let cacheRead = perTokenToUsd(providerPricing?.input_cache_read ?? providerPricing?.cache_read);
    let currency = 'USD';
    if (prompt !== undefined || completion !== undefined || cacheRead !== undefined) {
        currency = normalizeCurrency(item.currency ?? providerPricing?.currency ?? officialCurrencyFor(item.provider));
    }
    // Direct USD/1M fields (ProviderModelSpec / common gateways) take precedence
    // when the provider-specific pricing object did not supply a value.
    if (prompt === undefined)
        prompt = numberValue(item.price_per_1m_in ?? item.pricePer1mIn ?? item.inputPrice);
    if (completion === undefined)
        completion = numberValue(item.price_per_1m_out ?? item.pricePer1mOut ?? item.outputPrice);
    if (cacheRead === undefined)
        cacheRead = numberValue(item.price_per_1m_cache_read ?? item.cacheReadPrice);
    if (prompt === undefined && completion === undefined && cacheRead === undefined)
        return undefined;
    return {
        ...(prompt !== undefined ? { promptUsd: normalizeToUsd(prompt, currency), rawPrompt: prompt } : {}),
        ...(completion !== undefined ? { completionUsd: normalizeToUsd(completion, currency), rawCompletion: completion } : {}),
        ...(cacheRead !== undefined ? { cacheReadUsd: normalizeToUsd(cacheRead, currency), rawCacheRead: cacheRead } : {}),
        currency,
        ...(format ? {} : {}),
    };
}
/** Parse model arrays from OpenAI/Anthropic/Google/Ollama/OpenRouter-shaped payloads. */
function parseModelList(data, format) {
    if (!data || typeof data !== 'object')
        return [];
    const root = data;
    const items = Array.isArray(data)
        ? data
        : Array.isArray(root.data)
            ? root.data
            : Array.isArray(root.models)
                ? root.models
                : Array.isArray(root.items)
                    ? root.items
                    : Array.isArray(root.result)
                        ? root.result
                        : Array.isArray(root.output?.models)
                            ? root.output.models
                            : [];
    if (!Array.isArray(items))
        return [];
    const seen = new Set();
    const result = [];
    for (const raw of items) {
        if (!raw || typeof raw !== 'object')
            continue;
        const item = raw;
        const id = String(item.id || item.name || item.model || '').replace(/^models\//, '');
        if (!id || seen.has(id))
            continue;
        seen.add(id);
        const contextWindow = positiveLimit(item.contextWindow, item.context_window, item.context_length, item.context_size, item.inputTokenLimit, item.top_provider?.context_length, item.model_info?.context_window, item.limit?.context);
        const maxOutputTokens = positiveLimit(item.maxOutputTokens, item.max_output_tokens, item.max_completion_tokens, item.outputTokenLimit, item.top_provider?.max_completion_tokens);
        const modalities = [item.input_modalities, item.architecture?.input_modalities].find(Array.isArray);
        const supportsVision = typeof item.supportsVision === 'boolean'
            ? item.supportsVision
            : Array.isArray(modalities)
                ? modalities.some((value) => typeof value === 'string' && value.toLowerCase() === 'image')
                : undefined;
        const supportsThinking = typeof item.supportsThinking === 'boolean'
            ? item.supportsThinking
            : Array.isArray(item.supported_parameters)
                ? item.supported_parameters.some((value) => value === 'reasoning' || value === 'reasoning_effort')
                : undefined;
        const displayName = String(item.displayName || item.display_name || item.title || item.name || item.id || item.model || '');
        const pricing = extractPricing(item, format);
        result.push({
            id,
            ...(displayName && displayName !== id ? { displayName } : {}),
            ...(contextWindow ? { contextWindow } : {}),
            ...(maxOutputTokens ? { maxOutputTokens } : {}),
            ...(supportsVision !== undefined ? { supportsVision } : {}),
            ...(supportsThinking !== undefined ? { supportsThinking } : {}),
            ...(pricing ? { pricing } : {}),
        });
    }
    return result;
}
/** Native Cloudflare Workers AI `/models/search` payload: `result[].name`, Text Generation only. */
function parseCloudflareModelList(data) {
    const items = Array.isArray(data.result) ? data.result : [];
    const chatItems = items
        .filter((item) => item?.name &&
        (!item?.task?.name || item.task.name === 'Text Generation'))
        .map((item) => ({
        ...item,
        id: String(item.name).replace(/^models\//, ''),
    }));
    return parseModelList({ result: chatItems }, 'openai');
}
function nextCursor(data, format) {
    if (format === 'anthropic' && data.has_more === true && typeof data.last_id === 'string' && data.last_id) {
        return { param: 'after_id', value: data.last_id };
    }
    if (typeof data.nextPageToken === 'string' && data.nextPageToken) {
        return { param: 'nextPageToken', value: data.nextPageToken };
    }
    if (typeof data.next_cursor === 'string' && data.next_cursor) {
        return { param: 'cursor', value: data.next_cursor };
    }
    if (format === 'anthropic' && data.has_more === true && typeof data.next_id === 'string' && data.next_id) {
        return { param: 'after_id', value: data.next_id };
    }
    return undefined;
}
function withCursor(url, cursor) {
    const parsed = new URL(url);
    parsed.searchParams.set(cursor.param, cursor.value);
    return parsed.toString();
}
// ───────────────────────────── HTTP transport ─────────────────────────────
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
const nodeRequest = (url, options) => new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.request(parsed, {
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
        res.on('aborted', () => reject(new Error('Server closed the response early')));
    });
    req.setTimeout(options.timeoutMs, () => req.destroy(new Error(`Request timed out after ${options.timeoutMs}ms`)));
    req.on('error', reject);
    req.end();
});
async function fetchWithRedirects(startUrl, headers, context) {
    let url = startUrl;
    for (let hop = 0; hop <= 2; hop++) {
        const guard = await assertSafeTargetUrl(url, context.guard);
        if (!guard.ok) {
            return { ok: false, fatal: true, code: 'blocked_target', message: `Redirect target blocked: ${guard.reason}` };
        }
        let response;
        try {
            response = await context.requestFn(url, {
                method: 'GET',
                headers,
                timeoutMs: context.timeoutMs,
                maxBytes: context.maxBytes,
                allowUnauthorized: context.allowUnauthorized,
            });
        }
        catch (error) {
            return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
        if ([301, 302, 307, 308].includes(response.status) && response.headers.location) {
            if (hop >= 2)
                return { ok: false, fatal: true, code: 'too_many_redirects', message: 'Too many redirects' };
            let target;
            try {
                target = new URL(response.headers.location, url);
            }
            catch {
                return { ok: false, fatal: true, code: 'invalid_redirect', message: 'Invalid redirect location' };
            }
            const origin = new URL(url).origin;
            if (target.origin !== origin) {
                return { ok: false, fatal: true, code: 'cross_origin_redirect', message: 'Cross-origin redirect refused' };
            }
            url = target.toString();
            continue;
        }
        if (response.status === 401 || response.status === 403) {
            return {
                ok: false,
                fatal: true,
                authFailure: true,
                code: 'auth_failed',
                status: response.status,
                message: `Authentication rejected (HTTP ${response.status})`,
            };
        }
        if (response.status < 200 || response.status >= 300) {
            return { ok: false, status: response.status, message: `Endpoint returned HTTP ${response.status}` };
        }
        let data;
        try {
            data = response.body ? JSON.parse(response.body) : {};
        }
        catch {
            return { ok: false, status: response.status, code: 'invalid_json', message: 'Invalid JSON response' };
        }
        return { ok: true, url, status: response.status, data };
    }
    return { ok: false, fatal: true, code: 'too_many_redirects', message: 'Too many redirects' };
}
// ───────────────────────────── Entry point ─────────────────────────────
async function discoverModels(input) {
    const warnings = [];
    const enforceFreeOnly = input.freeOnly === true || isOpenRouterFreeHint(input.providerHint, input.baseUrl);
    const isGoogleGemini = input.apiFormat === 'google' || /generativelanguage\.googleapis\.com/i.test(input.baseUrl || '');
    const secrets = [input.apiKey, ...Object.values(input.customHeaders ?? {})];
    let resolvedFormat = 'openai';
    const fail = (code, message, status) => ({
        ok: false,
        models: [],
        resolvedFormat,
        hasPricing: false,
        warnings,
        error: {
            code,
            message: redactSecrets(message, secrets),
            ...(status === undefined ? {} : { status }),
        },
    });
    try {
        const base = checkedUrl(input.baseUrl);
        resolvedFormat = resolveFormat(input.apiFormat, base.toString(), input.providerHint);
        const isWorkersAi = !!workersAiAccountPath(base.toString(), input.providerHint);
        const kind = input.kind ?? 'api';
        const guard = {
            kind,
            ...(input.allowLan === undefined ? {} : { allowLan: input.allowLan }),
            ...(input.dnsLookup ? { dnsLookup: input.dnsLookup } : {}),
        };
        const initialGuard = await assertSafeTargetUrl(base, guard);
        if (!initialGuard.ok)
            return fail('blocked_target', `Target blocked: ${initialGuard.reason}`);
        const headers = buildAuthHeaders(resolvedFormat, input.apiKey, input.customHeaders);
        const timeoutMs = input.timeoutMs ?? 12000;
        const maxBytes = input.maxBytes ?? 8 * 1024 * 1024;
        const requestFn = input.requestFn ?? nodeRequest;
        const context = {
            requestFn,
            timeoutMs,
            maxBytes,
            allowUnauthorized: input.allowUnauthorized === true,
            guard,
        };
        let resolvedUrl;
        let pageData;
        for (const candidate of buildCandidateUrls(base.toString(), resolvedFormat, input.providerHint)) {
            const fetched = await fetchWithRedirects(candidate, headers, context);
            if (fetched.fatal)
                return fail(fetched.code || 'discovery_error', fetched.message || 'Discovery failed', fetched.status);
            if (!fetched.ok) {
                warnings.push(redactSecrets(fetched.message || 'Endpoint unavailable', secrets));
                continue;
            }
            if (isWorkersAi && fetched.data.success === false) {
                return fail('cloudflare_error', CLOUDFLARE_MODELS_ERROR, fetched.status);
            }
            resolvedUrl = fetched.url;
            pageData = fetched.data;
            break;
        }
        if (!resolvedUrl || !pageData)
            return fail('no_endpoint', 'No model listing endpoint responded');
        const models = new Map();
        const cursors = new Set();
        const now = input.now ?? Date.now;
        const deadline = now() + 30000;
        for (let page = 1; page <= 50; page++) {
            if (now() >= deadline) {
                warnings.push('Model discovery exceeded its 30-second time budget');
                break;
            }
            const pageModels = isWorkersAi
                ? parseCloudflareModelList(pageData)
                : parseModelList(pageData, resolvedFormat);
            for (const m of pageModels) {
                if ((isGoogleGemini && NON_CHAT_DISCOVERY_RE.test(m.id)) ||
                    /(?:^|[-_/])(?:tts|prompt-guard)(?:[-_/]|$)/i.test(m.id)) {
                    continue;
                }
                if (enforceFreeOnly) {
                    if (!isDiscoveredFreeModel(m))
                        continue;
                    m.is_free = true;
                }
                else if (isDiscoveredFreeModel(m)) {
                    m.is_free = true;
                }
                models.set(m.id, m);
            }
            if (models.size > 10000) {
                warnings.push('Model catalog exceeds 10000 entries');
                break;
            }
            const cursor = nextCursor(pageData, resolvedFormat);
            if (!cursor)
                break;
            const signature = `${cursor.param}=${cursor.value}`;
            if (cursors.has(signature)) {
                warnings.push('Provider repeated a pagination cursor');
                break;
            }
            cursors.add(signature);
            const nextUrl = withCursor(resolvedUrl, cursor);
            const fetched = await fetchWithRedirects(nextUrl, headers, context);
            if (fetched.fatal)
                return fail(fetched.code || 'discovery_error', fetched.message || 'Discovery failed', fetched.status);
            if (!fetched.ok || !fetched.data) {
                warnings.push(redactSecrets(fetched.message || 'Pagination request failed', secrets));
                break;
            }
            pageData = fetched.data;
        }
        const list = [...models.values()];
        return {
            ok: true,
            models: list,
            resolvedFormat,
            resolvedUrl,
            hasPricing: list.some((model) => !!model.pricing),
            warnings,
        };
    }
    catch (error) {
        return fail('discovery_error', error instanceof Error ? error.message : String(error));
    }
}
//# sourceMappingURL=modelDiscovery.js.map