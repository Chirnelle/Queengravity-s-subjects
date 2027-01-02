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
exports.nodeFetch = void 0;
exports.refreshDeepseekQuota = refreshDeepseekQuota;
exports.refreshOpenRouterQuota = refreshOpenRouterQuota;
exports.isOpenCodeProvider = isOpenCodeProvider;
exports.parseOpenCodeGoQuotaPayload = parseOpenCodeGoQuotaPayload;
exports.refreshOpenCodeGoQuota = refreshOpenCodeGoQuota;
exports.refreshBalanceApiQuota = refreshBalanceApiQuota;
/**
 * Balance-API quota driver (Contract v1 §2, §3).
 * DeepSeek: reuse the in-process monitor (getDeepseekStats / refreshDeepseekBalance)
 * and fall back to a direct GET /user/balance. OpenRouter: GET /api/v1/credits and
 * /api/v1/key. Keys are never logged or serialized.
 */
const https = __importStar(require("node:https"));
const http = __importStar(require("node:http"));
const deepseekMonitor_1 = require("../../proxy/deepseekMonitor");
const TIMEOUT_MS = 10000;
function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function num(value) {
    if (typeof value === 'number' && Number.isFinite(value))
        return value;
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value)))
        return Number(value);
    return undefined;
}
/** Default fetch over Node stdlib; never echoes the key in errors. */
const nodeFetch = (url, init) => new Promise((resolve, reject) => {
    const target = new URL(url);
    const lib = target.protocol === 'https:' ? https : http;
    const request = lib.request(target, { method: init.method, headers: init.headers, timeout: init.timeoutMs }, (response) => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
            data += chunk;
            if (data.length > 256 * 1024)
                request.destroy();
        });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: data }));
    });
    request.on('timeout', () => request.destroy(new Error('quota request timeout')));
    request.on('error', (error) => reject(new Error(`quota request failed: ${error.message}`)));
    request.end();
});
exports.nodeFetch = nodeFetch;
function snapshot(providerId, driver, patch) {
    return {
        providerId,
        driver,
        status: 'ok',
        source: driver,
        updatedAt: new Date().toISOString(),
        ...patch,
    };
}
// ───────────────────────────── DeepSeek ─────────────────────────────
async function deepseekDirect(apiKey, fetchImpl) {
    const response = await fetchImpl('https://api.deepseek.com/user/balance', {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
        timeoutMs: TIMEOUT_MS,
    });
    if (response.status !== 200)
        return snapshot('deepseek', 'balance_api', { status: 'warn', source: 'balance_api' });
    const root = asObject(JSON.parse(response.body));
    const infos = Array.isArray(root.balance_infos) ? root.balance_infos : [];
    const primary = asObject(infos[0]);
    const balance = num(primary.total_balance);
    return snapshot('deepseek', 'balance_api', {
        status: root.is_available === true ? 'ok' : 'warn',
        source: 'balance_api',
        ...(balance !== undefined ? { balance } : {}),
        ...(typeof primary.currency === 'string' ? { currency: primary.currency } : {}),
    });
}
async function refreshDeepseekQuota(provider, apiKey, fetchImpl = exports.nodeFetch) {
    // Prefer the in-process monitor so HUD and hub agree on the same balance.
    try {
        const stats = (0, deepseekMonitor_1.getDeepseekStats)();
        if (stats.configured) {
            await (0, deepseekMonitor_1.refreshDeepseekBalance)({ force: true });
            const summary = (0, deepseekMonitor_1.getDeepseekStats)().balance;
            if (summary) {
                const balance = num(summary.totalBalance);
                return snapshot(provider.id, 'balance_api', {
                    status: summary.isAvailable ? 'ok' : 'warn',
                    source: 'deepseek_monitor',
                    ...(balance !== undefined ? { balance } : {}),
                    ...(summary.currency ? { currency: summary.currency } : {}),
                });
            }
        }
    }
    catch {
        /* fall through to direct call */
    }
    if (!apiKey)
        return snapshot(provider.id, 'balance_api', { status: 'unconfigured', source: 'balance_api' });
    try {
        return await deepseekDirect(apiKey, fetchImpl);
    }
    catch {
        return snapshot(provider.id, 'balance_api', { status: 'warn', source: 'balance_api' });
    }
}
// ───────────────────────────── OpenRouter ─────────────────────────────
async function refreshOpenRouterQuota(provider, apiKey, fetchImpl = exports.nodeFetch) {
    if (!apiKey)
        return snapshot(provider.id, 'rate_limit', { status: 'unconfigured', source: 'openrouter' });
    const headers = { Accept: 'application/json', Authorization: `Bearer ${apiKey}` };
    let balance;
    let currency = 'USD';
    try {
        const credits = await fetchImpl('https://openrouter.ai/api/v1/credits', {
            method: 'GET',
            headers,
            timeoutMs: TIMEOUT_MS,
        });
        if (credits.status === 200) {
            const data = asObject(asObject(JSON.parse(credits.body)).data);
            const total = num(data.total_credits);
            const used = num(data.total_usage);
            if (total !== undefined)
                balance = Math.max(0, total - (used ?? 0));
        }
    }
    catch {
        /* key endpoint below may still succeed */
    }
    try {
        const key = await fetchImpl('https://openrouter.ai/api/v1/key', { method: 'GET', headers, timeoutMs: TIMEOUT_MS });
        if (key.status === 200) {
            const data = asObject(asObject(JSON.parse(key.body)).data);
            const remaining = num(data.limit_remaining);
            if (remaining !== undefined)
                balance = remaining;
            if (typeof data.currency === 'string')
                currency = data.currency;
        }
    }
    catch {
        /* keep whatever credits gave us */
    }
    return snapshot(provider.id, 'rate_limit', {
        status: balance === undefined ? 'warn' : 'ok',
        source: 'openrouter',
        ...(balance !== undefined ? { balance } : {}),
        currency,
    });
}
function isOpenCodeProvider(provider) {
    const id = (provider.id || '').toLowerCase();
    const base = (provider.base_url || '').toLowerCase();
    return id === 'opencode' || id === 'opencode_go' || id === 'opencode-go' || id.startsWith('opencode') || base.includes('opencode.ai');
}
function parseOpenCodeGoQuotaPayload(raw) {
    if (!raw || typeof raw !== 'object')
        return null;
    const obj = raw;
    const win = ((obj.window_5h && typeof obj.window_5h === 'object' ? obj.window_5h : null) ??
        (obj.five_hour && typeof obj.five_hour === 'object' ? obj.five_hour : null) ??
        (obj.rolling_5h && typeof obj.rolling_5h === 'object' ? obj.rolling_5h : null) ??
        (obj.quota && typeof obj.quota === 'object' ? obj.quota : null) ??
        obj);
    const num = (v) => {
        const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
        return Number.isFinite(n) ? n : undefined;
    };
    let usedPct = num(win.used_percent ?? win.usedPercent ?? win.percent_used ?? win.usage_percent);
    let remPct = num(win.remaining_percent ?? win.remainingPercent);
    const spentUsd = num(win.spent_usd ?? win.spentUsd ?? win.used_usd ?? win.used ?? obj.spent);
    const limitUsd = num(win.limit_usd ?? win.limitUsd ?? win.quota_usd ?? win.limit ?? obj.limit);
    const remainingUsd = num(win.remaining_usd ?? win.remainingUsd ?? win.balance_usd ?? win.balance) ??
        (limitUsd !== undefined && spentUsd !== undefined ? Math.max(0, limitUsd - spentUsd) : undefined);
    if (usedPct === undefined && remPct !== undefined)
        usedPct = Math.max(0, Math.min(100, 100 - remPct));
    if (usedPct === undefined && limitUsd && limitUsd > 0 && spentUsd !== undefined) {
        usedPct = Math.max(0, Math.min(100, (spentUsd / limitUsd) * 100));
    }
    if (usedPct === undefined)
        return null;
    usedPct = Math.round(Math.max(0, Math.min(100, usedPct)) * 10) / 10;
    remPct = Math.round(Math.max(0, Math.min(100, 100 - usedPct)) * 10) / 10;
    const resetAt = typeof win.reset_at === 'string'
        ? win.reset_at
        : typeof win.resetAt === 'string'
            ? win.resetAt
            : undefined;
    return {
        usedPercent: usedPct,
        remainingPercent: remPct,
        ...(spentUsd !== undefined ? { spentUsd } : {}),
        ...(limitUsd !== undefined ? { limitUsd } : {}),
        ...(remainingUsd !== undefined ? { remainingUsd } : {}),
        ...(resetAt ? { resetAt } : {}),
    };
}
/** REQ-027 — OpenCode Console Go plan 5-hour rolling window quota driver. */
async function refreshOpenCodeGoQuota(provider, apiKey, fetchImpl = exports.nodeFetch, localFallbackUsedPct) {
    if (!apiKey) {
        return snapshot(provider.id, 'balance_api', { status: 'unconfigured', source: 'opencode_go_5h' });
    }
    const headers = { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' };
    const endpoints = [
        'https://opencode.ai/zen/v1/usage',
        'https://opencode.ai/api/console/usage',
    ];
    for (const url of endpoints) {
        try {
            const res = await fetchImpl(url, { method: 'GET', headers, timeoutMs: TIMEOUT_MS });
            if (res.status >= 200 && res.status < 300) {
                const parsed = parseOpenCodeGoQuotaPayload(JSON.parse(res.body));
                if (parsed) {
                    const status = parsed.remainingPercent <= 10
                        ? 'cooldown'
                        : parsed.remainingPercent <= 25
                            ? 'warn'
                            : 'ok';
                    return snapshot(provider.id, 'balance_api', {
                        status,
                        source: 'opencode_go_5h',
                        balance: parsed.remainingUsd ?? parsed.remainingPercent,
                        currency: parsed.remainingUsd !== undefined ? 'USD' : '%',
                        window5hRemainingPct: parsed.remainingPercent,
                        ...(parsed.spentUsd !== undefined ? { spentTodayUsd: parsed.spentUsd } : {}),
                        ...(parsed.resetAt ? { cooldownUntil: parsed.resetAt } : {}),
                    });
                }
            }
        }
        catch {
            /* try next endpoint or fall back to local 5h window */
        }
    }
    if (typeof localFallbackUsedPct === 'number' && Number.isFinite(localFallbackUsedPct)) {
        const usedPct = Math.round(Math.max(0, Math.min(100, localFallbackUsedPct)) * 10) / 10;
        const remPct = Math.round(Math.max(0, Math.min(100, 100 - usedPct)) * 10) / 10;
        return snapshot(provider.id, 'balance_api', {
            status: remPct <= 10 ? 'cooldown' : remPct <= 25 ? 'warn' : 'ok',
            source: 'opencode_go_5h_local',
            balance: remPct,
            currency: '%',
            window5hRemainingPct: remPct,
        });
    }
    // No API response and no real local 5h usage: report unavailable without fabricated balance.
    return snapshot(provider.id, 'balance_api', {
        status: 'unavailable',
        source: 'opencode_go_5h_unavailable',
        cooldownReason: 'quota_api_unavailable',
    });
}
async function refreshBalanceApiQuota(provider, apiKey, fetchImpl = exports.nodeFetch, localFallbackUsedPct) {
    if (provider.id === 'deepseek')
        return refreshDeepseekQuota(provider, apiKey, fetchImpl);
    if (provider.id === 'openrouter_free' || /^openrouter[_-]?free(?:[_-]\d+)?$/i.test(provider.id)) {
        return refreshOpenRouterQuota(provider, apiKey, fetchImpl);
    }
    if (isOpenCodeProvider(provider))
        return refreshOpenCodeGoQuota(provider, apiKey, fetchImpl, localFallbackUsedPct);
    // Generic balance providers: no public balance endpoint, report configured state.
    return snapshot(provider.id, 'balance_api', {
        status: apiKey ? 'ok' : 'unconfigured',
        source: 'balance_api',
    });
}
//# sourceMappingURL=balanceApi.js.map