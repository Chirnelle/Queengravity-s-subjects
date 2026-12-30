"use strict";
/**
 * Phase 4 / Track 4B — Liveness + Tool-Calling capability prober.
 *
 * Zero-dependency, side-effect-free-by-default module. It sends an ultra-light
 * single-turn probe (`max_tokens: 16` plus one minimal dummy `ping` tool) to an
 * OpenAI-compatible / Anthropic / Google chat endpoint and tags the model with:
 *
 *   - `reachable`      — the endpoint answered authoritatively for this model;
 *   - `supportsTools`  — the endpoint accepted the tool payload (2xx), or was
 *                        explicitly rejected as "tools unsupported" (400/422);
 *   - `supportsReasoning` — reasoning-capable by model-id or response evidence.
 *
 * The "tools unsupported" case is deliberately NOT an error for dispatch: such
 * models are marked `reachable: true, supportsTools: false` so they can still be
 * used for plain-text / read-only work while write-tool tasks are isolated away
 * from them.
 *
 * Node builtins + global `fetch` only (Node >= 22). `fetchImpl`, `now`,
 * `timeoutMs` and `signal` are all injectable for deterministic testing.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.DUMMY_TOOL_NAME = exports.DEFAULT_BATCH_TOTAL_BUDGET_MS = exports.DEFAULT_PROBE_CONCURRENCY = exports.DEFAULT_PROBE_TIMEOUT_MS = void 0;
exports.isToolsUnsupportedError = isToolsUnsupportedError;
exports.looksLikeReasoningModel = looksLikeReasoningModel;
exports.probeModelCapabilities = probeModelCapabilities;
exports.probeProviderModelsBatch = probeProviderModelsBatch;
const modelDiscovery_1 = require("../../shared/modelDiscovery");
exports.DEFAULT_PROBE_TIMEOUT_MS = 8000;
exports.DEFAULT_PROBE_CONCURRENCY = 2;
exports.DEFAULT_BATCH_TOTAL_BUDGET_MS = 30000;
exports.DUMMY_TOOL_NAME = 'ping';
// ───────────────────────────── Endpoint + payloads ─────────────────────────────
function resolveProbeFormat(apiFormat, baseUrl, providerHint) {
    const raw = String(apiFormat ?? 'auto')
        .trim()
        .toLowerCase();
    if (raw === 'openai' || raw === 'anthropic' || raw === 'google')
        return raw;
    const resolved = (0, modelDiscovery_1.resolveFormat)('auto', baseUrl, providerHint);
    if (resolved === 'anthropic' || resolved === 'google')
        return resolved;
    return 'openai';
}
function resolveProbeUrl(baseUrl, format, modelId) {
    const url = new URL(baseUrl);
    let path = url.pathname.replace(/\/+$/, '');
    path = path.replace(/\/(chat\/completions|completions|responses|messages)$/i, '');
    const versioned = /\/(?:v\d+(?:beta\d*)?|api\/v\d+)$/i.test(path);
    if (format === 'anthropic') {
        url.pathname = versioned ? `${path}/messages` : `${path}/v1/messages`;
    }
    else if (format === 'google') {
        const model = modelId.replace(/^models\//, '');
        const root = versioned ? path : `${path}/v1beta`;
        url.pathname = `${root}/models/${model}:generateContent`;
    }
    else {
        url.pathname = versioned ? `${path}/chat/completions` : `${path}/v1/chat/completions`;
    }
    url.search = '';
    url.hash = '';
    return url.toString();
}
function resolveRequestHeaders(format, apiKey, customHeaders) {
    const headers = { ...(customHeaders ?? {}), 'content-type': 'application/json' };
    const key = typeof apiKey === 'string' ? apiKey.trim() : '';
    const hasKey = key.length > 0 && key !== 'none' && key !== 'keyless';
    if (format === 'anthropic') {
        if (!headers['anthropic-version'])
            headers['anthropic-version'] = '2023-06-01';
        if (hasKey)
            headers['x-api-key'] = key;
    }
    else if (format === 'google') {
        if (hasKey)
            headers['x-goog-api-key'] = key;
    }
    else if (hasKey) {
        headers.Authorization = `Bearer ${key}`;
    }
    return headers;
}
function missingArgsSchema() {
    return { type: 'object', properties: {} };
}
function buildProbeBody(format, modelId, prompt) {
    const content = typeof prompt === 'string' && prompt.trim() ? prompt.trim() : 'ping';
    if (format === 'anthropic') {
        return {
            model: modelId,
            max_tokens: 16,
            messages: [{ role: 'user', content }],
            tools: [{ name: exports.DUMMY_TOOL_NAME, description: 'Liveness check.', input_schema: missingArgsSchema() }],
            tool_choice: { type: 'auto' },
        };
    }
    if (format === 'google') {
        return {
            contents: [{ role: 'user', parts: [{ text: content }] }],
            generationConfig: { maxOutputTokens: 16 },
            tools: [
                {
                    functionDeclarations: [{ name: exports.DUMMY_TOOL_NAME, description: 'Liveness check.', parameters: missingArgsSchema() }],
                },
            ],
        };
    }
    return {
        model: modelId,
        max_tokens: 16,
        messages: [{ role: 'user', content }],
        tools: [
            {
                type: 'function',
                function: { name: exports.DUMMY_TOOL_NAME, description: 'Liveness check.', parameters: missingArgsSchema() },
            },
        ],
        tool_choice: 'auto',
        stream: false,
    };
}
// ───────────────────────────── Error classification ─────────────────────────────
const TOOL_FIELD_HINT_RE = /tool|function[_ ]?call|function[_ ]?declaration/i;
/**
 * True when a 400/422 body blames the `tools` payload. Requires both a
 * tool-ish token and a rejection phrasing near it, so unrelated 400s (bad
 * temperature, unknown model, …) are not misclassified.
 */
function isToolsUnsupportedError(text) {
    const detail = String(text ?? '').slice(0, 800);
    if (!detail || !TOOL_FIELD_HINT_RE.test(detail))
        return false;
    return (/tools?[^.;\n]{0,80}(?:not\s+supported|unsupported|not\s+(?:allowed|permitted|recognized|available)|unknown|unrecognized|invalid|unexpected|extra\s+inputs|does\s+not\s+support|isn'?t|aren'?t|cannot\s+be)/i.test(detail) ||
        /(?:not\s+supported|unsupported|does\s+not\s+support|not\s+(?:allowed|permitted|recognized)|unknown|unrecognized|extra\s+inputs|invalid|unexpected|cannot)[^.;\n]{0,80}(?:tools?|function\s*calling|tool\s*calling|tool_use|function\s*declaration)/i.test(detail) ||
        /(?:tool_calling|tool\s*calling|function\s*calling|function\s*declaration|tool_use)[^.;\n]{0,80}(?:not\s+(?:supported|enabled|available|allowed)|unsupported|isn'?t|aren'?t|disabled)/i.test(detail));
}
function extractProbeErrorText(raw) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed)
        return '';
    try {
        const data = JSON.parse(trimmed);
        const parts = [];
        const push = (value) => {
            if (typeof value === 'string' && value.trim())
                parts.push(value.trim());
        };
        const error = data?.error;
        if (typeof error === 'string')
            push(error);
        else if (error && typeof error === 'object') {
            push(error.message);
            push(error.type);
            push(error.status);
            push(error.detail);
            if (Array.isArray(error.details)) {
                for (const item of error.details) {
                    if (item && typeof item === 'object') {
                        push(item.reason);
                        push(item.message);
                    }
                }
            }
        }
        push(data?.message);
        push(data?.detail);
        return parts.join(' ');
    }
    catch {
        return trimmed.slice(0, 500);
    }
}
// ───────────────────────────── Reasoning detection ─────────────────────────────
const REASONING_MODEL_RE = /(?:^|[^a-z])(?:o1|o3|o4|r1|qwq|qvq|reason(?:er|ing)?|magistral|glm-z|think(?:ing)?|deepseek-r|sonnet-3-7|o3-mini)/i;
function looksLikeReasoningModel(modelId) {
    return REASONING_MODEL_RE.test(String(modelId ?? ''));
}
function responseShowsReasoning(data, format) {
    if (!data || typeof data !== 'object')
        return false;
    const root = data;
    if (format === 'anthropic') {
        const content = root.content;
        return (Array.isArray(content) &&
            content.some((block) => block && (block.type === 'thinking' || block.type === 'redacted_thinking')));
    }
    if (format === 'google') {
        const parts = root.candidates?.[0]?.content?.parts;
        return (Array.isArray(parts) &&
            parts.some((part) => part && (part.thought === true || typeof part.thoughtSignature === 'string')));
    }
    const message = root.choices?.[0]?.message;
    if (!message || typeof message !== 'object')
        return false;
    return ((typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) ||
        (typeof message.reasoning === 'string' && message.reasoning.length > 0) ||
        (message.reasoning !== undefined && message.reasoning !== null && typeof message.reasoning === 'object'));
}
function isAbortError(error) {
    return (!!error &&
        typeof error === 'object' &&
        (error.name === 'AbortError' || error.name === 'TimeoutError'));
}
// ───────────────────────────── Single probe ─────────────────────────────
async function probeModelCapabilities(input) {
    const modelId = String(input?.modelId ?? '').trim();
    const now = typeof input?.now === 'function' ? input.now : Date.now;
    const startedAt = now();
    const elapsed = () => Math.max(0, now() - startedAt);
    const fail = (errorKind, statusCode) => ({
        modelId,
        reachable: false,
        supportsTools: false,
        supportsReasoning: false,
        latencyMs: elapsed(),
        ...(statusCode === undefined ? {} : { statusCode }),
        errorKind,
    });
    const baseUrl = String(input?.baseUrl ?? '').trim();
    if (!baseUrl)
        return fail('network');
    let format;
    let url;
    try {
        format = resolveProbeFormat(input?.apiFormat, baseUrl, input?.providerHint);
        url = resolveProbeUrl(baseUrl, format, modelId);
    }
    catch {
        return fail('network');
    }
    const fetchImpl = input?.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
    if (!fetchImpl)
        return fail('network');
    const timeoutMs = typeof input?.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? Math.floor(input.timeoutMs)
        : exports.DEFAULT_PROBE_TIMEOUT_MS;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);
    const external = input?.signal;
    const onExternalAbort = () => controller.abort();
    if (external) {
        if (external.aborted)
            controller.abort();
        else
            external.addEventListener('abort', onExternalAbort, { once: true });
    }
    const headers = resolveRequestHeaders(format, input?.apiKey, input?.customHeaders);
    const body = JSON.stringify(buildProbeBody(format, modelId, input?.prompt));
    let response;
    try {
        response = await fetchImpl(url, { method: 'POST', headers, body, signal: controller.signal });
    }
    catch (error) {
        clearTimeout(timer);
        external?.removeEventListener('abort', onExternalAbort);
        if (timedOut || isAbortError(error))
            return fail('timeout');
        return fail('network');
    }
    clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
    const status = typeof response?.status === 'number' ? response.status : 0;
    let raw = '';
    try {
        raw = await response.text();
    }
    catch {
        raw = '';
    }
    if (status >= 200 && status < 300) {
        let data;
        try {
            data = raw ? JSON.parse(raw) : undefined;
        }
        catch {
            data = undefined;
        }
        return {
            modelId,
            reachable: true,
            supportsTools: true,
            supportsReasoning: looksLikeReasoningModel(modelId) || responseShowsReasoning(data, format),
            latencyMs: elapsed(),
            statusCode: status,
        };
    }
    if (status === 401 || status === 403)
        return fail('auth', status);
    if (status === 404)
        return fail('not_found', status);
    if (status === 429)
        return fail('rate_limit', status);
    if (status === 400 || status === 422) {
        if (isToolsUnsupportedError(extractProbeErrorText(raw))) {
            return {
                modelId,
                reachable: true,
                supportsTools: false,
                supportsReasoning: false,
                latencyMs: elapsed(),
                statusCode: status,
                errorKind: 'tools_unsupported',
            };
        }
        return fail('http', status);
    }
    return fail('http', status);
}
// ───────────────────────────── Batch probe ─────────────────────────────
function clampConcurrency(value) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return exports.DEFAULT_PROBE_CONCURRENCY;
    return Math.min(64, Math.max(1, Math.floor(value)));
}
async function probeProviderModelsBatch(input) {
    const now = typeof input?.now === 'function' ? input.now : Date.now;
    const rawModels = Array.isArray(input?.models) ? input.models : [];
    const targets = rawModels
        .filter((entry) => entry !== null && entry !== undefined)
        .map((entry) => (typeof entry === 'string' ? { modelId: entry } : { ...entry }));
    const concurrency = clampConcurrency(input?.concurrency);
    const budgetMs = typeof input?.totalBudgetMs === 'number' && Number.isFinite(input.totalBudgetMs) && input.totalBudgetMs > 0
        ? Math.floor(input.totalBudgetMs)
        : exports.DEFAULT_BATCH_TOTAL_BUDGET_MS;
    const deadline = now() + budgetMs;
    const signal = input?.signal;
    const results = new Array(targets.length);
    const skipped = (target) => ({
        modelId: String(target.modelId ?? '').trim(),
        reachable: false,
        supportsTools: false,
        supportsReasoning: false,
        latencyMs: 0,
        errorKind: 'timeout',
    });
    let cursor = 0;
    const budgetSpent = () => now() >= deadline;
    const stop = () => Boolean(signal?.aborted) || budgetSpent();
    const worker = async () => {
        for (;;) {
            if (stop())
                return;
            const index = cursor;
            cursor += 1;
            if (index >= targets.length)
                return;
            const target = targets[index];
            if (stop()) {
                results[index] = skipped(target);
                continue;
            }
            results[index] = await probeModelCapabilities({
                modelId: String(target.modelId ?? '').trim(),
                baseUrl: target.baseUrl ?? input?.baseUrl,
                apiFormat: target.apiFormat ?? input?.apiFormat,
                apiKey: target.apiKey ?? input?.apiKey,
                providerHint: target.providerHint ?? input?.providerHint,
                customHeaders: target.customHeaders ?? input?.customHeaders,
                prompt: target.prompt,
                timeoutMs: input?.timeoutMs,
                fetchImpl: input?.fetchImpl,
                now,
                signal,
            });
        }
    };
    const workerCount = Math.max(1, Math.min(concurrency, targets.length));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    const finalResults = targets.map((target, index) => results[index] ?? skipped(target));
    return {
        results: finalResults,
        healthyToolModels: finalResults.filter((entry) => entry.reachable && entry.supportsTools),
        textOnlyModels: finalResults.filter((entry) => entry.reachable && !entry.supportsTools),
        failedModels: finalResults.filter((entry) => !entry.reachable),
    };
}
//# sourceMappingURL=capabilityProber.js.map