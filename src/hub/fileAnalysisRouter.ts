/**
 * R47 — read-only file analysis fan-out router for external free/cheap workers.
 *
 * Hard guarantees:
 * - Only allowlisted free/cheap providers can be selected; native / high-cost /
 *   unknown providers are rejected before every dispatch.
 * - Every dispatch is pinned to a single allowlisted provider with internal
 *   failover disabled; callers cannot supply provider/model/cwd/files fields.
 * - Worker output is treated as untrusted; strict JSON is required by default.
 */

export type FileAnalysisTier = 'free' | 'cheap';

export interface FileAnalysisProviderSpec {
  id: string;
  tier: FileAnalysisTier;
  priority: number;
  quotaDriver?: string;
}

export const ALLOWED_FILE_ANALYSIS_PROVIDERS: readonly FileAnalysisProviderSpec[] = Object.freeze([
  { id: 'groq_free', tier: 'free', priority: 1, quotaDriver: 'groq_free' },
  { id: 'cloudflare_workers_ai', tier: 'free', priority: 2, quotaDriver: 'cloudflare_workers_ai' },
  { id: 'deepseek', tier: 'cheap', priority: 3, quotaDriver: 'deepseek' },
  { id: 'qwen', tier: 'cheap', priority: 4, quotaDriver: 'qwen_local' },
  { id: 'modelscope_free', tier: 'free', priority: 5, quotaDriver: 'modelscope_free' },
  { id: 'freeai_free', tier: 'free', priority: 6, quotaDriver: 'freeai_free' },
  { id: 'openrouter_free', tier: 'free', priority: 7, quotaDriver: 'openrouter_free' },
  { id: 'zhipu', tier: 'cheap', priority: 8, quotaDriver: 'zhipu' },
  { id: 'dashscope', tier: 'cheap', priority: 9, quotaDriver: 'dashscope' },
  { id: 'minimax', tier: 'cheap', priority: 10, quotaDriver: 'minimax' },
  { id: 'nvidia_nim', tier: 'cheap', priority: 11, quotaDriver: 'nvidia_nim' },
  { id: 'trae-cn', tier: 'cheap', priority: 12, quotaDriver: 'cli_subagent' },
  { id: 'qoder-cn', tier: 'cheap', priority: 13, quotaDriver: 'cli_subagent' },
  { id: 'workbuddy-cn', tier: 'cheap', priority: 14, quotaDriver: 'workbuddy' },
  { id: 'workbuddy-intl', tier: 'cheap', priority: 15, quotaDriver: 'workbuddy' },
]);

export const HARD_EXCLUDED_PROVIDER_IDS: readonly string[] = Object.freeze([
  'antigravity',
  'native',
  'google_gemini',
  'google_ai_studio',
  'zai_anthropic',
  'opencode',
  'trae-global',
  'qoder-global',
]);

const HARD_EXCLUDED_FRAGMENTS = ['antigravity', 'native', 'google_gemini', 'google_ai_studio', 'zai_anthropic', 'opencode', 'trae-global', 'qoder-global'] as const;

const ALLOWED_BY_ID = new Map(ALLOWED_FILE_ANALYSIS_PROVIDERS.map((spec) => [spec.id, spec]));

export class FileAnalysisRoutingError extends Error {
  code: string;
  status?: number;
  constructor(code: string, message?: string, status?: number) {
    super(message || code);
    this.name = 'FileAnalysisRoutingError';
    this.code = code;
    if (typeof status === 'number') this.status = status;
  }
}

/** Normalize and reject any non-allowlisted / native / high-cost provider id. */
export function enforceNoNativeGuard(providerId: string): string {
  const raw = typeof providerId === 'string' ? providerId.trim().toLowerCase() : '';
  if (!raw) {
    throw new FileAnalysisRoutingError('PROVIDER_NOT_ALLOWED', 'provider id is required');
  }
  if (HARD_EXCLUDED_PROVIDER_IDS.includes(raw) || HARD_EXCLUDED_FRAGMENTS.some((frag) => raw.includes(frag))) {
    throw new FileAnalysisRoutingError('NATIVE_PROVIDER_FORBIDDEN', `provider "${raw}" is forbidden for file analysis offload`);
  }
  const spec = ALLOWED_BY_ID.get(raw);
  if (!spec) {
    throw new FileAnalysisRoutingError('PROVIDER_NOT_ALLOWED', `provider "${raw}" is not allowlisted for file analysis offload`);
  }
  return spec.id;
}

function normalizePreferredTiers(preferredTiers: unknown): FileAnalysisTier[] {
  if (!Array.isArray(preferredTiers)) return ['free', 'cheap'];
  const seen = new Set<FileAnalysisTier>();
  const out: FileAnalysisTier[] = [];
  for (const item of preferredTiers) {
    if (item === 'free' || item === 'cheap') {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out.length > 0 ? out : ['free', 'cheap'];
}

interface VisibleProviderLike {
  id?: string;
  configured?: boolean;
  driver?: string;
}

export interface SelectCheapAnalysisWorkersOptions {
  store?: { getVisibleProviders?: () => Array<{ id?: string; configured?: boolean; driver?: string }> } | unknown;
  preferredTiers?: FileAnalysisTier[];
  limit?: number;
}

/**
 * Select allowlisted free/cheap analysis workers in priority order.
 * When the store exposes a non-empty visible provider list, only providers
 * present there with `configured === true` are eligible.
 */
export function selectCheapAnalysisWorkers(options: SelectCheapAnalysisWorkersOptions = {}): string[] {
  const tiers = normalizePreferredTiers(options.preferredTiers);
  const specs = ALLOWED_FILE_ANALYSIS_PROVIDERS
    .filter((spec) => tiers.includes(spec.tier))
    .slice()
    .sort((a, b) => a.priority - b.priority);

  let visibleList: VisibleProviderLike[] | null = null;
  const store = options.store as { getVisibleProviders?: () => unknown } | null | undefined;
  if (store && typeof store.getVisibleProviders === 'function') {
    try {
      const raw = store.getVisibleProviders();
      if (Array.isArray(raw) && raw.length > 0) {
        visibleList = raw.filter((item): item is VisibleProviderLike => Boolean(item) && typeof item === 'object');
      }
    } catch {
      visibleList = null;
    }
  }

  let eligible = specs;
  if (visibleList && visibleList.length > 0) {
    const visibleById = new Map<string, VisibleProviderLike>();
    for (const item of visibleList) {
      if (typeof item.id !== 'string') continue;
      visibleById.set(item.id.trim().toLowerCase(), item);
    }
    eligible = specs.filter((spec) => {
      const visible = visibleById.get(spec.id);
      return Boolean(visible && visible.configured === true);
    });
  }

  let limit = 15;
  if (typeof options.limit === 'number' && Number.isFinite(options.limit)) {
    limit = Math.max(1, Math.min(15, Math.trunc(options.limit)));
  }
  return eligible.slice(0, limit).map((spec) => enforceNoNativeGuard(spec.id));
}

export interface FileAnalysisChunkInput {
  chunk_id: string;
  prompt: string;
  timeout_ms?: number;
  require_json?: boolean;
  max_output_chars?: number;
}

export interface FileAnalysisRequest {
  analysis_id: string;
  chunks: FileAnalysisChunkInput[];
  max_parallel?: number;
  timeout_ms?: number;
  preferred_tiers?: FileAnalysisTier[];
  routing_session_id?: string;
}

export interface FileAnalysisChunkResult {
  chunk_id: string;
  ok: boolean;
  provider_id?: string;
  model?: string;
  text?: string;
  tokens?: { input?: number; output?: number };
  spent?: 'free' | 'cheap';
  billing_domain?: 'external_free' | 'external_cheap';
  duration_ms?: number;
  attempts: number;
  error_code?: string;
  error_message?: string;
}

export interface FileAnalysisResponse {
  ok: boolean;
  schema_version: 1;
  analysis_id: string;
  status: 'completed' | 'partial' | 'offload_pool_unavailable';
  error_code?: string;
  results: FileAnalysisChunkResult[];
  provider_calls: number;
}

export interface FileAnalysisFanoutDeps {
  store?: unknown;
  tasks: { runOffload: (req: Record<string, unknown>) => Promise<Record<string, unknown>> };
  clock?: () => number;
  env?: NodeJS.ProcessEnv;
}

const MAX_CHUNKS = 20;
const MAX_PROMPT_CHARS = 100_000;
const DEFAULT_MAX_PARALLEL = 3;
const DEFAULT_TOTAL_TIMEOUT_MS = 120_000;
const DEFAULT_CHUNK_TIMEOUT_MS = 35_000;
const MAX_CHUNK_TIMEOUT_MS = 35_000;

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.max(min, Math.min(max, num));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Parse a worker response into a strict JSON object, tolerating ```json fences. */
export function parseWorkerJsonForAnalysis(text: string): Record<string, unknown> | null {
  if (typeof text !== 'string') return null;
  let cleaned = text.trim();
  if (!cleaned) return null;
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

interface ValidatedChunk {
  chunk_id: string;
  prompt: string;
  timeout_ms: number;
  require_json: boolean;
  max_output_chars?: number;
}

interface ValidatedRequest {
  analysis_id: string;
  chunks: ValidatedChunk[];
  max_parallel: number;
  timeout_ms: number;
  preferred_tiers: FileAnalysisTier[];
  routing_session_id?: string;
}

function validateRequest(request: unknown): ValidatedRequest {
  if (!isPlainObject(request)) {
    throw new FileAnalysisRoutingError('INVALID_REQUEST', 'request must be an object', 400);
  }
  const analysisId = typeof request.analysis_id === 'string' ? request.analysis_id.trim() : '';
  if (!analysisId || analysisId.length > 256) {
    throw new FileAnalysisRoutingError('INVALID_REQUEST', 'analysis_id must be a non-empty string (<=256 chars)', 400);
  }
  const rawChunks = request.chunks;
  if (!Array.isArray(rawChunks) || rawChunks.length < 1 || rawChunks.length > MAX_CHUNKS) {
    throw new FileAnalysisRoutingError('INVALID_REQUEST', `chunks must be an array of 1..${MAX_CHUNKS} items`, 400);
  }
  const totalTimeoutMs = clampInt(request.timeout_ms, 1000, 180_000, DEFAULT_TOTAL_TIMEOUT_MS);
  const seenIds = new Set<string>();
  const chunks: ValidatedChunk[] = [];
  for (const raw of rawChunks) {
    if (!isPlainObject(raw)) {
      throw new FileAnalysisRoutingError('INVALID_REQUEST', 'each chunk must be an object', 400);
    }
    const chunkId = typeof raw.chunk_id === 'string' ? raw.chunk_id.trim() : '';
    if (!chunkId || chunkId.length > 256 || seenIds.has(chunkId)) {
      throw new FileAnalysisRoutingError('INVALID_REQUEST', 'chunk_id must be unique and non-empty (<=256 chars)', 400);
    }
    seenIds.add(chunkId);
    const prompt = typeof raw.prompt === 'string' ? raw.prompt : '';
    if (!prompt.trim() || prompt.length > MAX_PROMPT_CHARS) {
      throw new FileAnalysisRoutingError('INVALID_REQUEST', `chunk prompt must be non-empty and <=${MAX_PROMPT_CHARS} chars`, 400);
    }
    const upper = Math.max(1000, Math.min(totalTimeoutMs, MAX_CHUNK_TIMEOUT_MS));
    const lower = Math.min(3000, upper);
    const requestedTimeout = typeof raw.timeout_ms === 'number' && Number.isFinite(raw.timeout_ms) ? Math.trunc(raw.timeout_ms) : upper;
    const chunkTimeoutMs = Math.max(lower, Math.min(upper, requestedTimeout));
    const chunk: ValidatedChunk = {
      chunk_id: chunkId,
      prompt,
      timeout_ms: chunkTimeoutMs,
      require_json: raw.require_json !== false,
    };
    if (typeof raw.max_output_chars === 'number' && Number.isFinite(raw.max_output_chars) && raw.max_output_chars > 0) {
      chunk.max_output_chars = Math.max(256, Math.min(64_000, Math.trunc(raw.max_output_chars)));
    }
    chunks.push(chunk);
  }
  const routingSessionId =
    typeof request.routing_session_id === 'string' && request.routing_session_id.trim()
      ? request.routing_session_id.trim()
      : undefined;
  return {
    analysis_id: analysisId,
    chunks,
    max_parallel: clampInt(request.max_parallel, 1, 3, DEFAULT_MAX_PARALLEL),
    timeout_ms: totalTimeoutMs,
    preferred_tiers: normalizePreferredTiers(request.preferred_tiers),
    ...(routingSessionId ? { routing_session_id: routingSessionId } : {}),
  };
}

function sanitizeErrorMessage(value: unknown, maxLen = 200): string {
  let text = typeof value === 'string' ? value : value instanceof Error ? value.message : '';
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  text = text.replace(/[\r\n\t]+/g, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  return text.slice(0, maxLen);
}

interface AttemptError {
  code: string;
  message: string;
  retryable: boolean;
}

function toAttemptError(error: unknown): AttemptError {
  if (error instanceof FileAnalysisRoutingError) {
    return { code: error.code || 'PROVIDER_ERROR', message: sanitizeErrorMessage(error.message), retryable: true };
  }
  const anyErr = error as { code?: unknown; status?: unknown; message?: unknown; payload?: { code?: unknown; error?: unknown }; name?: unknown } | null;
  const payloadCode = anyErr?.payload && typeof anyErr.payload.code === 'string' ? anyErr.payload.code : undefined;
  const payloadError = anyErr?.payload && typeof anyErr.payload.error === 'string' ? anyErr.payload.error : undefined;
  const rawCode = typeof anyErr?.code === 'string' && anyErr.code
    ? anyErr.code
    : payloadCode || payloadError || 'PROVIDER_ERROR';
  const status = typeof anyErr?.status === 'number' ? anyErr.status : 0;
  const retryable = !status || status === 408 || status === 429 || status >= 500;
  return {
    code: String(rawCode).slice(0, 80),
    message: sanitizeErrorMessage(anyErr?.message ?? (error instanceof Error ? error.message : String(error ?? ''))),
    retryable,
  };
}

function withAbortRace<T>(promise: Promise<T>, signal: AbortSignal, timeoutError: () => AttemptError): Promise<T> {
  if (signal.aborted) return Promise.reject(timeoutError());
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const finish = (err: unknown, value?: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err); else resolve(value as T);
    };
    const onAbort = () => finish(timeoutError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => finish(null, value),
      (err) => finish(err),
    );
    if (signal.aborted) onAbort();
  });
}

interface AttemptOutcome {
  ok: boolean;
  result: FileAnalysisChunkResult;
  error?: AttemptError;
}

async function runSingleAttempt(
  chunk: ValidatedChunk,
  providerId: string,
  deps: FileAnalysisFanoutDeps,
  overallSignal: AbortSignal,
  chunkTimeoutMs: number,
  attempt: number,
  clock: () => number,
  routingSessionId?: string,
): Promise<AttemptOutcome> {
  const canonical = enforceNoNativeGuard(providerId);
  const spec = ALLOWED_BY_ID.get(canonical);
  if (!spec) {
    return {
      ok: false,
      error: { code: 'PROVIDER_NOT_ALLOWED', message: `provider "${canonical}" is not allowlisted`, retryable: true },
      result: {
        chunk_id: chunk.chunk_id,
        ok: false,
        provider_id: canonical,
        model: '',
        attempts: attempt + 1,
        error_code: 'PROVIDER_NOT_ALLOWED',
        error_message: `provider "${canonical}" is not allowlisted`,
      },
    };
  }
  const chunkController = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onOverallAbort = () => {
    timedOut = true;
    chunkController.abort();
  };
  if (overallSignal.aborted) {
    timedOut = true;
    chunkController.abort();
  } else {
    overallSignal.addEventListener('abort', onOverallAbort, { once: true });
  }
  timer = setTimeout(() => {
    timedOut = true;
    chunkController.abort();
  }, chunkTimeoutMs);
  const startedAt = clock();
  const timeoutError = (): AttemptError => ({
    code: 'CHUNK_TIMEOUT',
    message: `chunk "${chunk.chunk_id}" timed out after ${chunkTimeoutMs}ms`,
    retryable: true,
  });
  try {
    const req: Record<string, unknown> = {
      prompt: chunk.prompt,
      signal: chunkController.signal,
      pinnedProviderId: canonical,
      disableInternalFailover: true,
      deadlineMs: chunkTimeoutMs,
      stallTimeoutMs: chunkTimeoutMs,
      ...(routingSessionId ? { routing_session_id: routingSessionId } : {}),
    };
    const rawRes = await withAbortRace(
      Promise.resolve().then(() => deps.tasks.runOffload(req)),
      chunkController.signal,
      timeoutError,
    );
    const res = isPlainObject(rawRes) ? rawRes : {};
    const rawText = typeof res.text === 'string' ? res.text : String(res.text ?? '');
    const text = rawText.trim();
    if (!text) {
      throw Object.assign(new Error('provider returned an empty response'), { code: 'EMPTY_RESPONSE' });
    }
    if (chunk.require_json !== false) {
      const parsed = parseWorkerJsonForAnalysis(text);
      if (!parsed) {
        throw Object.assign(new Error('provider returned invalid JSON'), { code: 'INVALID_JSON' });
      }
    }
    const tokens = isPlainObject(res.tokens) ? (res.tokens as { input?: number; output?: number }) : {};
    const durationMs = Math.max(0, Math.round(clock() - startedAt));
    const result: FileAnalysisChunkResult = {
      chunk_id: chunk.chunk_id,
      ok: true,
      provider_id: canonical,
      model: typeof res.model === 'string' ? res.model : String(res.model ?? ''),
      text,
      tokens: {
        ...(typeof tokens.input === 'number' ? { input: tokens.input } : {}),
        ...(typeof tokens.output === 'number' ? { output: tokens.output } : {}),
      },
      spent: spec.tier === 'free' ? 'free' : 'cheap',
      billing_domain: spec.tier === 'free' ? 'external_free' : 'external_cheap',
      duration_ms: durationMs,
      attempts: attempt + 1,
    };
    return { ok: true, result };
  } catch (error) {
    const err = timedOut ? timeoutError() : toAttemptError(error);
    return {
      ok: false,
      error: err,
      result: {
        chunk_id: chunk.chunk_id,
        ok: false,
        provider_id: canonical,
        model: '',
        attempts: attempt + 1,
        error_code: err.code,
        error_message: err.message,
      },
    };
  } finally {
    if (timer) clearTimeout(timer);
    overallSignal.removeEventListener('abort', onOverallAbort);
  }
}

export async function fanOutAndReduce(
  request: FileAnalysisRequest,
  deps: FileAnalysisFanoutDeps,
): Promise<FileAnalysisResponse> {
  if (!deps || !deps.tasks || typeof deps.tasks.runOffload !== 'function') {
    throw new FileAnalysisRoutingError('INVALID_REQUEST', 'tasks.runOffload is required', 400);
  }
  void deps.env;
  const validated = validateRequest(request);
  const workers = selectCheapAnalysisWorkers({
    store: deps.store,
    preferredTiers: validated.preferred_tiers,
  });
  const clock = typeof deps.clock === 'function' ? deps.clock : () => Date.now();

  if (workers.length === 0) {
    const results: FileAnalysisChunkResult[] = validated.chunks.map((chunk) => ({
      chunk_id: chunk.chunk_id,
      ok: false,
      model: '',
      attempts: 0,
      error_code: 'NO_ELIGIBLE_WORKERS',
      error_message: 'No configured free/cheap analysis providers are available.',
    }));
    return {
      ok: false,
      schema_version: 1,
      analysis_id: validated.analysis_id,
      status: 'offload_pool_unavailable',
      error_code: 'OFFLOAD_POOL_UNAVAILABLE',
      results,
      provider_calls: 0,
    };
  }

  const overallController = new AbortController();
  const overallTimer = setTimeout(() => overallController.abort(), validated.timeout_ms);
  const results: FileAnalysisChunkResult[] = new Array(validated.chunks.length);
  let providerCalls = 0;
  let nextIndex = 0;

  async function processChunk(index: number): Promise<void> {
    const chunk = validated.chunks[index];
    const maxAttempts = workers.length > 1 ? 2 : 1;
    let lastOutcome: AttemptOutcome | null = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const workerId = workers[(index + attempt) % workers.length];
      providerCalls += 1;
      const outcome = await runSingleAttempt(
        chunk,
        workerId,
        deps,
        overallController.signal,
        chunk.timeout_ms,
        attempt,
        clock,
        validated.routing_session_id,
      );
      lastOutcome = outcome;
      if (outcome.ok) {
        results[index] = outcome.result;
        return;
      }
      const canRetry = attempt === 0 && maxAttempts > 1;
      if (!canRetry) break;
      if (overallController.signal.aborted) break;
    }
    results[index] = lastOutcome
      ? lastOutcome.result
      : {
          chunk_id: chunk.chunk_id,
          ok: false,
          attempts: 1,
          error_code: 'PROVIDER_ERROR',
          error_message: 'chunk analysis failed',
        };
  }

  async function workerLoop(): Promise<void> {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= validated.chunks.length) return;
      try {
        await processChunk(current);
      } catch (error) {
        const err = toAttemptError(error);
        results[current] = {
          chunk_id: validated.chunks[current].chunk_id,
          ok: false,
          attempts: 1,
          error_code: err.code || 'PROVIDER_ERROR',
          error_message: err.message,
        };
      }
    }
  }

  try {
    const workerCount = Math.min(validated.max_parallel, validated.chunks.length);
    await Promise.all(Array.from({ length: workerCount }, () => workerLoop()));
  } finally {
    clearTimeout(overallTimer);
  }

  const okCount = results.filter((item) => item && item.ok).length;
  const status: FileAnalysisResponse['status'] =
    okCount === validated.chunks.length
      ? 'completed'
      : okCount > 0
        ? 'partial'
        : 'offload_pool_unavailable';
  const response: FileAnalysisResponse = {
    ok: okCount > 0,
    schema_version: 1,
    analysis_id: validated.analysis_id,
    status,
    results: results.map((item, index) =>
      item && typeof item === 'object'
        ? item
        : {
            chunk_id: validated.chunks[index].chunk_id,
            ok: false,
            attempts: 1,
            error_code: 'PROVIDER_ERROR',
            error_message: 'chunk analysis failed',
          },
    ),
    provider_calls: providerCalls,
  };
  if (okCount === 0) response.error_code = 'OFFLOAD_POOL_UNAVAILABLE';
  return response;
}
