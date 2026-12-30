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

import { resolveFormat, type ApiFormat } from '../../shared/modelDiscovery';

export type ProbeApiFormat = 'openai' | 'anthropic' | 'google';

export type CapabilityProbeErrorKind =
  | 'auth'
  | 'not_found'
  | 'rate_limit'
  | 'tools_unsupported'
  | 'timeout'
  | 'network'
  | 'http';

export interface ModelCapabilityProbeResult {
  modelId: string;
  reachable: boolean;
  supportsTools: boolean;
  supportsReasoning: boolean;
  latencyMs: number;
  statusCode?: number;
  errorKind?: CapabilityProbeErrorKind;
}

export interface CapabilityProbeInput {
  modelId: string;
  baseUrl: string;
  /** `openai` | `anthropic` | `google` | `auto` (default: auto-detect). */
  apiFormat?: string;
  apiKey?: string;
  /** Overrides the default `ping` prompt for the single dummy turn. */
  prompt?: string;
  /** Provider id hint used only to resolve `apiFormat: 'auto'`. */
  providerHint?: string;
  customHeaders?: Record<string, string>;
  /** Per-request timeout, default 8000 ms. */
  timeoutMs?: number;
  /** Test seam. Falls back to the global `fetch` when omitted. */
  fetchImpl?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
}

export interface CapabilityProbeTarget {
  modelId: string;
  baseUrl?: string;
  apiFormat?: string;
  apiKey?: string;
  prompt?: string;
  providerHint?: string;
  customHeaders?: Record<string, string>;
}

export interface ProbeProviderModelsBatchInput {
  /** Model ids or per-model targets (each may override provider-level fields). */
  models: Array<string | CapabilityProbeTarget>;
  baseUrl?: string;
  apiFormat?: string;
  apiKey?: string;
  providerHint?: string;
  customHeaders?: Record<string, string>;
  timeoutMs?: number;
  /** Max in-flight probes, default 2 (keeps free-tier RPM safe). */
  concurrency?: number;
  /** Overall wall-clock budget, default 30000 ms. */
  totalBudgetMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
}

export interface ProbeProviderModelsBatchResult {
  results: ModelCapabilityProbeResult[];
  healthyToolModels: ModelCapabilityProbeResult[];
  textOnlyModels: ModelCapabilityProbeResult[];
  failedModels: ModelCapabilityProbeResult[];
}

export const DEFAULT_PROBE_TIMEOUT_MS = 8000;
export const DEFAULT_PROBE_CONCURRENCY = 2;
export const DEFAULT_BATCH_TOTAL_BUDGET_MS = 30_000;
export const DUMMY_TOOL_NAME = 'ping';

// ───────────────────────────── Endpoint + payloads ─────────────────────────────

function resolveProbeFormat(apiFormat: unknown, baseUrl: string, providerHint?: string): ProbeApiFormat {
  const raw = String(apiFormat ?? 'auto')
    .trim()
    .toLowerCase();
  if (raw === 'openai' || raw === 'anthropic' || raw === 'google') return raw;
  const resolved = resolveFormat('auto' as ApiFormat, baseUrl, providerHint);
  if (resolved === 'anthropic' || resolved === 'google') return resolved;
  return 'openai';
}

function resolveProbeUrl(baseUrl: string, format: ProbeApiFormat, modelId: string): string {
  const url = new URL(baseUrl);
  let path = url.pathname.replace(/\/+$/, '');
  path = path.replace(/\/(chat\/completions|completions|responses|messages)$/i, '');
  const versioned = /\/(?:v\d+(?:beta\d*)?|api\/v\d+)$/i.test(path);
  if (format === 'anthropic') {
    url.pathname = versioned ? `${path}/messages` : `${path}/v1/messages`;
  } else if (format === 'google') {
    const model = modelId.replace(/^models\//, '');
    const root = versioned ? path : `${path}/v1beta`;
    url.pathname = `${root}/models/${model}:generateContent`;
  } else {
    url.pathname = versioned ? `${path}/chat/completions` : `${path}/v1/chat/completions`;
  }
  url.search = '';
  url.hash = '';
  return url.toString();
}

function resolveRequestHeaders(
  format: ProbeApiFormat,
  apiKey?: string,
  customHeaders?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...(customHeaders ?? {}), 'content-type': 'application/json' };
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const hasKey = key.length > 0 && key !== 'none' && key !== 'keyless';
  if (format === 'anthropic') {
    if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';
    if (hasKey) headers['x-api-key'] = key;
  } else if (format === 'google') {
    if (hasKey) headers['x-goog-api-key'] = key;
  } else if (hasKey) {
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

function missingArgsSchema(): Record<string, unknown> {
  return { type: 'object', properties: {} };
}

function buildProbeBody(format: ProbeApiFormat, modelId: string, prompt?: string): Record<string, unknown> {
  const content = typeof prompt === 'string' && prompt.trim() ? prompt.trim() : 'ping';
  if (format === 'anthropic') {
    return {
      model: modelId,
      max_tokens: 16,
      messages: [{ role: 'user', content }],
      tools: [{ name: DUMMY_TOOL_NAME, description: 'Liveness check.', input_schema: missingArgsSchema() }],
      tool_choice: { type: 'auto' },
    };
  }
  if (format === 'google') {
    return {
      contents: [{ role: 'user', parts: [{ text: content }] }],
      generationConfig: { maxOutputTokens: 16 },
      tools: [
        {
          functionDeclarations: [{ name: DUMMY_TOOL_NAME, description: 'Liveness check.', parameters: missingArgsSchema() }],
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
        function: { name: DUMMY_TOOL_NAME, description: 'Liveness check.', parameters: missingArgsSchema() },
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
export function isToolsUnsupportedError(text: string): boolean {
  const detail = String(text ?? '').slice(0, 800);
  if (!detail || !TOOL_FIELD_HINT_RE.test(detail)) return false;
  return (
    /tools?[^.;\n]{0,80}(?:not\s+supported|unsupported|not\s+(?:allowed|permitted|recognized|available)|unknown|unrecognized|invalid|unexpected|extra\s+inputs|does\s+not\s+support|isn'?t|aren'?t|cannot\s+be)/i.test(
      detail,
    ) ||
    /(?:not\s+supported|unsupported|does\s+not\s+support|not\s+(?:allowed|permitted|recognized)|unknown|unrecognized|extra\s+inputs|invalid|unexpected|cannot)[^.;\n]{0,80}(?:tools?|function\s*calling|tool\s*calling|tool_use|function\s*declaration)/i.test(
      detail,
    ) ||
    /(?:tool_calling|tool\s*calling|function\s*calling|function\s*declaration|tool_use)[^.;\n]{0,80}(?:not\s+(?:supported|enabled|available|allowed)|unsupported|isn'?t|aren'?t|disabled)/i.test(
      detail,
    )
  );
}

function extractProbeErrorText(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  try {
    const data = JSON.parse(trimmed) as Record<string, any>;
    const parts: string[] = [];
    const push = (value: unknown) => {
      if (typeof value === 'string' && value.trim()) parts.push(value.trim());
    };
    const error = data?.error;
    if (typeof error === 'string') push(error);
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
  } catch {
    return trimmed.slice(0, 500);
  }
}

// ───────────────────────────── Reasoning detection ─────────────────────────────

const REASONING_MODEL_RE =
  /(?:^|[^a-z])(?:o1|o3|o4|r1|qwq|qvq|reason(?:er|ing)?|magistral|glm-z|think(?:ing)?|deepseek-r|sonnet-3-7|o3-mini)/i;

export function looksLikeReasoningModel(modelId: string): boolean {
  return REASONING_MODEL_RE.test(String(modelId ?? ''));
}

function responseShowsReasoning(data: unknown, format: ProbeApiFormat): boolean {
  if (!data || typeof data !== 'object') return false;
  const root = data as Record<string, any>;
  if (format === 'anthropic') {
    const content = root.content;
    return (
      Array.isArray(content) &&
      content.some((block: any) => block && (block.type === 'thinking' || block.type === 'redacted_thinking'))
    );
  }
  if (format === 'google') {
    const parts = root.candidates?.[0]?.content?.parts;
    return (
      Array.isArray(parts) &&
      parts.some((part: any) => part && (part.thought === true || typeof part.thoughtSignature === 'string'))
    );
  }
  const message = root.choices?.[0]?.message;
  if (!message || typeof message !== 'object') return false;
  return (
    (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) ||
    (typeof message.reasoning === 'string' && message.reasoning.length > 0) ||
    (message.reasoning !== undefined && message.reasoning !== null && typeof message.reasoning === 'object')
  );
}

function isAbortError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    ((error as { name?: string }).name === 'AbortError' || (error as { name?: string }).name === 'TimeoutError')
  );
}

// ───────────────────────────── Single probe ─────────────────────────────

export async function probeModelCapabilities(input: CapabilityProbeInput): Promise<ModelCapabilityProbeResult> {
  const modelId = String(input?.modelId ?? '').trim();
  const now = typeof input?.now === 'function' ? input.now : Date.now;
  const startedAt = now();
  const elapsed = () => Math.max(0, now() - startedAt);

  const fail = (errorKind: CapabilityProbeErrorKind, statusCode?: number): ModelCapabilityProbeResult => ({
    modelId,
    reachable: false,
    supportsTools: false,
    supportsReasoning: false,
    latencyMs: elapsed(),
    ...(statusCode === undefined ? {} : { statusCode }),
    errorKind,
  });

  const baseUrl = String(input?.baseUrl ?? '').trim();
  if (!baseUrl) return fail('network');

  let format: ProbeApiFormat;
  let url: string;
  try {
    format = resolveProbeFormat(input?.apiFormat, baseUrl, input?.providerHint);
    url = resolveProbeUrl(baseUrl, format, modelId);
  } catch {
    return fail('network');
  }

  const fetchImpl = input?.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!fetchImpl) return fail('network');

  const timeoutMs =
    typeof input?.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? Math.floor(input.timeoutMs)
      : DEFAULT_PROBE_TIMEOUT_MS;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const external = input?.signal;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }

  const headers = resolveRequestHeaders(format, input?.apiKey, input?.customHeaders);
  const body = JSON.stringify(buildProbeBody(format, modelId, input?.prompt));

  let response: Response;
  try {
    response = await fetchImpl(url, { method: 'POST', headers, body, signal: controller.signal });
  } catch (error) {
    clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
    if (timedOut || isAbortError(error)) return fail('timeout');
    return fail('network');
  }
  clearTimeout(timer);
  external?.removeEventListener('abort', onExternalAbort);

  const status = typeof response?.status === 'number' ? response.status : 0;
  let raw = '';
  try {
    raw = await response.text();
  } catch {
    raw = '';
  }

  if (status >= 200 && status < 300) {
    let data: unknown;
    try {
      data = raw ? JSON.parse(raw) : undefined;
    } catch {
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

  if (status === 401 || status === 403) return fail('auth', status);
  if (status === 404) return fail('not_found', status);
  if (status === 429) return fail('rate_limit', status);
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

function clampConcurrency(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_PROBE_CONCURRENCY;
  return Math.min(64, Math.max(1, Math.floor(value)));
}

export async function probeProviderModelsBatch(
  input: ProbeProviderModelsBatchInput,
): Promise<ProbeProviderModelsBatchResult> {
  const now = typeof input?.now === 'function' ? input.now : Date.now;
  const rawModels = Array.isArray(input?.models) ? input.models : [];
  const targets: CapabilityProbeTarget[] = rawModels
    .filter((entry) => entry !== null && entry !== undefined)
    .map((entry) => (typeof entry === 'string' ? { modelId: entry } : { ...entry }));
  const concurrency = clampConcurrency(input?.concurrency);
  const budgetMs =
    typeof input?.totalBudgetMs === 'number' && Number.isFinite(input.totalBudgetMs) && input.totalBudgetMs > 0
      ? Math.floor(input.totalBudgetMs)
      : DEFAULT_BATCH_TOTAL_BUDGET_MS;
  const deadline = now() + budgetMs;
  const signal = input?.signal;

  const results: Array<ModelCapabilityProbeResult | undefined> = new Array(targets.length);
  const skipped = (target: CapabilityProbeTarget): ModelCapabilityProbeResult => ({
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

  const worker = async (): Promise<void> => {
    for (;;) {
      if (stop()) return;
      const index = cursor;
      cursor += 1;
      if (index >= targets.length) return;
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
