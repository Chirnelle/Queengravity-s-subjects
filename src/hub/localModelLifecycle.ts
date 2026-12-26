/**
 * REQ-011 — idle auto-unload for local model endpoints and managed processes.
 *
 * Local providers (Ollama, LM Studio, llama.cpp, vLLM, ...) are normally external
 * HTTP servers configured in providers.json. The primary unload strategy is an
 * Ollama `keep_alive: 0` request; managed child processes can register a stopper
 * hook. No credentials are ever sent to unload endpoints.
 */

export type IdleShutdownCategory = 'local' | 'cli' | 'ide';

export interface LocalModelIdleConfig {
  enabled: boolean;
  idleTimeoutMs: number;
  cliEnabled?: boolean;
  cliIdleTimeoutMs?: number;
  ideEnabled?: boolean;
  ideIdleTimeoutMs?: number;
}

export const LOCAL_MODEL_IDLE_TIMEOUT_MIN_MS = 60_000;
export const LOCAL_MODEL_IDLE_TIMEOUT_MAX_MS = 24 * 60 * 60_000;
export const DEFAULT_LOCAL_MODEL_IDLE_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_CLI_IDLE_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_IDE_IDLE_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_LOCAL_MODEL_IDLE_CONFIG: LocalModelIdleConfig = {
  enabled: true,
  idleTimeoutMs: DEFAULT_LOCAL_MODEL_IDLE_TIMEOUT_MS,
  cliEnabled: true,
  cliIdleTimeoutMs: DEFAULT_CLI_IDLE_TIMEOUT_MS,
  ideEnabled: true,
  ideIdleTimeoutMs: DEFAULT_IDE_IDLE_TIMEOUT_MS,
};
export const DEFAULT_LOCAL_MODEL_CHECK_INTERVAL_MS = 30_000;
export const LOCAL_MODEL_UNLOAD_TIMEOUT_MS = 5_000;

export interface LocalModelProviderStatus {
  providerId: string;
  endpoint?: string;
  category?: IdleShutdownCategory;
  models: string[];
  inFlight: number;
  lastActivityAt: number | null;
  lastUnloadAt: number | null;
  lastUnloadReason?: string;
  lastUnloadError?: string;
  hasManagedStopper: boolean;
  nextUnloadAt: number | null;
}

export interface LocalModelLifecyclePublicSnapshot {
  config: LocalModelIdleConfig;
  providers: LocalModelProviderStatus[];
  updatedAt: number;
}

export interface LocalUnloadResult {
  providerId: string;
  modelId?: string;
  unloaded: boolean;
  status: 'unloaded' | 'busy' | 'skipped' | 'unsupported' | 'error';
  reason?: string;
  error?: string;
}

export interface LocalModelLifecycleOptions {
  config?: Partial<LocalModelIdleConfig> | Record<string, unknown> | null;
  checkIntervalMs?: number;
  now?: () => number;
  fetch?: typeof fetch;
  onStateChange?: (snapshot: LocalModelLifecyclePublicSnapshot) => void;
  unloadTimeoutMs?: number;
  resolveEndpoint?: (providerId: string) => string | undefined;
}

interface ProviderRecord {
  providerId: string;
  endpoint?: string;
  category: IdleShutdownCategory;
  models: Set<string>;
  inFlight: number;
  lastActivityAt: number | null;
  lastUnloadAt: number | null;
  lastUnloadAttemptAt: number | null;
  lastUnloadReason?: string;
  lastUnloadError?: string;
  unloadInFlight: boolean;
}

function clampIdleTimeout(value: number): number {
  return Math.min(
    LOCAL_MODEL_IDLE_TIMEOUT_MAX_MS,
    Math.max(LOCAL_MODEL_IDLE_TIMEOUT_MIN_MS, value),
  );
}

function resolveTimeout(
  value: unknown,
  fallback: number,
): number {
  const raw = typeof value === 'number' ? value : Number(value);
  const timeout = Number.isFinite(raw) && raw > 0 ? Math.round(raw) : fallback;
  return clampIdleTimeout(timeout);
}

export function normalizeLocalModelIdleConfig(
  input?: Partial<LocalModelIdleConfig> | Record<string, unknown> | null,
  base: LocalModelIdleConfig = DEFAULT_LOCAL_MODEL_IDLE_CONFIG,
): LocalModelIdleConfig {
  const source = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const enabled = typeof source.enabled === 'boolean' ? source.enabled : base.enabled;
  const cliEnabled = typeof source.cliEnabled === 'boolean' ? source.cliEnabled : (base.cliEnabled ?? true);
  const ideEnabled = typeof source.ideEnabled === 'boolean' ? source.ideEnabled : (base.ideEnabled ?? true);
  const cliFallback =
    typeof base.cliIdleTimeoutMs === 'number' && Number.isFinite(base.cliIdleTimeoutMs) && base.cliIdleTimeoutMs > 0
      ? Math.round(base.cliIdleTimeoutMs)
      : DEFAULT_CLI_IDLE_TIMEOUT_MS;
  const ideFallback =
    typeof base.ideIdleTimeoutMs === 'number' && Number.isFinite(base.ideIdleTimeoutMs) && base.ideIdleTimeoutMs > 0
      ? Math.round(base.ideIdleTimeoutMs)
      : DEFAULT_IDE_IDLE_TIMEOUT_MS;
  return {
    enabled,
    idleTimeoutMs: resolveTimeout(source.idleTimeoutMs, base.idleTimeoutMs),
    cliEnabled,
    cliIdleTimeoutMs: resolveTimeout(source.cliIdleTimeoutMs, cliFallback),
    ideEnabled,
    ideIdleTimeoutMs: resolveTimeout(source.ideIdleTimeoutMs, ideFallback),
  };
}

/** Only loopback / RFC1918 private endpoints may receive unload requests. */
export function isLoopbackOrPrivateLocalEndpoint(endpoint: string | undefined | null): boolean {
  if (!endpoint || typeof endpoint !== 'string') return false;
  let url: URL;
  try {
    url = new URL(endpoint.trim());
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '::1') return true;
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => Number(part));
  if (!octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return false;
  if (octets[0] === 127) return true;
  if (octets[0] === 10) return true;
  if (octets[0] === 192 && octets[1] === 168) return true;
  if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true;
  return false;
}

function isOllamaProvider(providerId: string, endpoint?: string): boolean {
  const lower = providerId.trim().toLowerCase();
  if (lower.includes('ollama')) return true;
  if (!endpoint) return false;
  try {
    return new URL(endpoint).port === '11434';
  } catch {
    return false;
  }
}

function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, 200);
}

export class LocalModelLifecycleManager {
  private config: LocalModelIdleConfig;
  private readonly checkIntervalMs: number;
  private readonly now: () => number;
  private readonly fetchImpl?: typeof fetch;
  private readonly onStateChange?: (snapshot: LocalModelLifecyclePublicSnapshot) => void;
  private readonly unloadTimeoutMs: number;
  private readonly resolveEndpoint?: (providerId: string) => string | undefined;

  private readonly providers = new Map<string, ProviderRecord>();
  private readonly activeKeys = new Map<string, string>();
  private readonly managedStoppers = new Map<string, Set<() => void | Promise<void>>>();
  private readonly stopperCategories = new Map<string, IdleShutdownCategory>();
  private timer: NodeJS.Timeout | null = null;
  private updatedAt: number;

  constructor(options: LocalModelLifecycleOptions = {}) {
    this.config = normalizeLocalModelIdleConfig(options.config);
    this.checkIntervalMs = Math.max(50, Math.floor(options.checkIntervalMs ?? DEFAULT_LOCAL_MODEL_CHECK_INTERVAL_MS));
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetch;
    this.onStateChange = options.onStateChange;
    this.unloadTimeoutMs = Math.max(100, Math.floor(options.unloadTimeoutMs ?? LOCAL_MODEL_UNLOAD_TIMEOUT_MS));
    this.resolveEndpoint = options.resolveEndpoint;
    this.updatedAt = this.now();
  }

  getConfig(): LocalModelIdleConfig {
    return { ...this.config };
  }

  setConfig(patch: Partial<LocalModelIdleConfig> | Record<string, unknown>): LocalModelIdleConfig {
    const next = normalizeLocalModelIdleConfig(patch, this.config);
    const changed =
      next.enabled !== this.config.enabled ||
      next.idleTimeoutMs !== this.config.idleTimeoutMs ||
      next.cliEnabled !== this.config.cliEnabled ||
      next.cliIdleTimeoutMs !== this.config.cliIdleTimeoutMs ||
      next.ideEnabled !== this.config.ideEnabled ||
      next.ideIdleTimeoutMs !== this.config.ideIdleTimeoutMs;
    this.config = next;
    if (changed) {
      this.updatedAt = this.now();
      this.notify();
    }
    return { ...this.config };
  }

  timeoutForCategory(category: IdleShutdownCategory = 'local'): number {
    if (category === 'cli') {
      const value = this.config.cliIdleTimeoutMs;
      return typeof value === 'number' && Number.isFinite(value) && value > 0
        ? clampIdleTimeout(Math.round(value))
        : DEFAULT_CLI_IDLE_TIMEOUT_MS;
    }
    if (category === 'ide') {
      const value = this.config.ideIdleTimeoutMs;
      return typeof value === 'number' && Number.isFinite(value) && value > 0
        ? clampIdleTimeout(Math.round(value))
        : DEFAULT_IDE_IDLE_TIMEOUT_MS;
    }
    return this.config.idleTimeoutMs;
  }

  isCategoryEnabled(category: IdleShutdownCategory = 'local'): boolean {
    if (!this.config.enabled) return false;
    if (category === 'cli') return this.config.cliEnabled !== false;
    if (category === 'ide') return this.config.ideEnabled !== false;
    return true;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.checkIdle().catch(() => undefined);
    }, this.checkIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /** Record a request/activity without an in-flight counter (e.g. chat chunks). */
  touch(providerId: string, modelId?: string, endpoint?: string): void {
    const record = this.recordFor(providerId, endpoint);
    if (typeof modelId === 'string' && modelId.trim() && modelId !== providerId) {
      record.models.add(modelId.trim());
    }
    record.lastActivityAt = this.now();
  }

  markStart(
    key: string,
    providerId: string,
    modelId?: string,
    endpoint?: string,
    category?: IdleShutdownCategory,
  ): void {
    const normalizedKey = String(key || '').trim();
    if (!normalizedKey || !providerId.trim()) return;
    if (this.activeKeys.has(normalizedKey)) this.markEnd(normalizedKey);
    const record = this.recordFor(providerId, endpoint, category);
    if (typeof modelId === 'string' && modelId.trim() && modelId !== providerId) {
      record.models.add(modelId.trim());
    }
    this.activeKeys.set(normalizedKey, record.providerId);
    record.inFlight += 1;
    record.lastActivityAt = this.now();
  }

  markEnd(key: string): void {
    const normalizedKey = String(key || '').trim();
    const providerId = this.activeKeys.get(normalizedKey);
    if (!providerId) return;
    this.activeKeys.delete(normalizedKey);
    const record = this.providers.get(providerId);
    if (!record) return;
    record.inFlight = Math.max(0, record.inFlight - 1);
    record.lastActivityAt = this.now();
  }

  registerManagedStopper(
    providerId: string,
    stopper: () => void | Promise<void>,
    category?: IdleShutdownCategory,
  ): () => void {
    const id = providerId.trim();
    if (!id || typeof stopper !== 'function') return () => undefined;
    let set = this.managedStoppers.get(id);
    if (!set) {
      set = new Set();
      this.managedStoppers.set(id, set);
    }
    set.add(stopper);
    if (category) this.stopperCategories.set(id, category);
    const existing = this.providers.get(id);
    if (existing && category) existing.category = category;
    return () => {
      const current = this.managedStoppers.get(id);
      if (!current) return;
      current.delete(stopper);
      if (current.size === 0) {
        this.managedStoppers.delete(id);
        this.stopperCategories.delete(id);
      }
    };
  }

  getRemainingMs(providerId: string, nowMs: number = this.now()): number | null {
    const record = this.providers.get(providerId.trim());
    if (!record || !this.isCategoryEnabled(record.category) || record.inFlight > 0 || record.lastActivityAt === null) {
      return null;
    }
    const hasPendingAttempt =
      record.lastUnloadAttemptAt !== null && record.lastUnloadAttemptAt >= record.lastActivityAt;
    if (hasPendingAttempt) return null;
    return Math.max(0, record.lastActivityAt + this.timeoutForCategory(record.category) - nowMs);
  }

  getStatus(): LocalModelLifecyclePublicSnapshot {
    const providers: LocalModelProviderStatus[] = Array.from(this.providers.values())
      .map((record) => {
        const hasPendingAttempt =
          record.lastUnloadAttemptAt !== null &&
          record.lastActivityAt !== null &&
          record.lastUnloadAttemptAt >= record.lastActivityAt;
        const nextUnloadAt =
          this.isCategoryEnabled(record.category) &&
          record.inFlight === 0 &&
          record.lastActivityAt !== null &&
          !hasPendingAttempt
            ? record.lastActivityAt + this.timeoutForCategory(record.category)
            : null;
        return {
          providerId: record.providerId,
          ...(record.endpoint ? { endpoint: record.endpoint } : {}),
          category: record.category,
          models: Array.from(record.models).sort(),
          inFlight: record.inFlight,
          lastActivityAt: record.lastActivityAt,
          lastUnloadAt: record.lastUnloadAt,
          ...(record.lastUnloadReason ? { lastUnloadReason: record.lastUnloadReason } : {}),
          ...(record.lastUnloadError ? { lastUnloadError: record.lastUnloadError } : {}),
          hasManagedStopper: (this.managedStoppers.get(record.providerId)?.size ?? 0) > 0,
          nextUnloadAt,
        };
      })
      .sort((a, b) => a.providerId.localeCompare(b.providerId));
    return {
      config: { ...this.config },
      providers,
      updatedAt: this.updatedAt,
    };
  }

  /** Periodic check: unload providers idle beyond the configured timeout. */
  async checkIdle(nowMs: number = this.now()): Promise<LocalUnloadResult[]> {
    if (!this.config.enabled) return [];
    const targets: ProviderRecord[] = [];
    for (const record of this.providers.values()) {
      if (!this.isCategoryEnabled(record.category)) continue;
      if (record.inFlight > 0 || record.lastActivityAt === null || record.unloadInFlight) continue;
      const attemptedForCurrentActivity =
        record.lastUnloadAttemptAt !== null && record.lastUnloadAttemptAt >= record.lastActivityAt;
      if (attemptedForCurrentActivity) continue;
      if (nowMs - record.lastActivityAt < this.timeoutForCategory(record.category)) continue;
      targets.push(record);
    }
    const results: LocalUnloadResult[] = [];
    for (const record of targets) {
      results.push(...(await this.unloadRecord(record, undefined, 'idle')));
    }
    return results;
  }

  /** Manual unload (all providers, or a single provider/model). Busy providers are skipped. */
  async unloadNow(providerId?: string, modelId?: string): Promise<LocalUnloadResult[]> {
    if (providerId === undefined) {
      const results: LocalUnloadResult[] = [];
      for (const record of this.providers.values()) {
        if (record.inFlight > 0) {
          results.push({ providerId: record.providerId, status: 'busy', unloaded: false, reason: 'in_flight' });
          continue;
        }
        results.push(...(await this.unloadRecord(record, modelId, 'manual')));
      }
      return results;
    }
    const id = providerId.trim();
    if (!id) return [];
    let record = this.providers.get(id);
    if (!record) {
      const endpoint = this.resolveEndpoint?.(id);
      if (!endpoint) {
        return [{ providerId: id, status: 'skipped', unloaded: false, reason: 'unknown_provider' }];
      }
      record = this.recordFor(id, endpoint);
    }
    if (record.inFlight > 0) {
      return [{ providerId: record.providerId, status: 'busy', unloaded: false, reason: 'in_flight' }];
    }
    return this.unloadRecord(record, modelId, 'manual');
  }

  private recordFor(
    providerId: string,
    endpoint?: string,
    category?: IdleShutdownCategory,
  ): ProviderRecord {
    const id = providerId.trim();
    let record = this.providers.get(id);
    if (!record) {
      record = {
        providerId: id,
        ...(endpoint ? { endpoint } : {}),
        category: category ?? this.stopperCategories.get(id) ?? 'local',
        models: new Set<string>(),
        inFlight: 0,
        lastActivityAt: null,
        lastUnloadAt: null,
        lastUnloadAttemptAt: null,
        unloadInFlight: false,
      };
      this.providers.set(id, record);
    } else {
      if (endpoint && !record.endpoint) record.endpoint = endpoint;
      if (category) record.category = category;
    }
    if (!record.endpoint) {
      const resolved = this.resolveEndpoint?.(id);
      if (resolved) record.endpoint = resolved;
    }
    return record;
  }

  private async unloadRecord(
    record: ProviderRecord,
    modelId: string | undefined,
    reason: 'idle' | 'manual',
  ): Promise<LocalUnloadResult[]> {
    if (record.unloadInFlight) {
      return [{ providerId: record.providerId, status: 'skipped', unloaded: false, reason: 'in_progress' }];
    }
    record.unloadInFlight = true;
    record.lastUnloadAttemptAt = this.now();
    const results: LocalUnloadResult[] = [];
    try {
      const stoppers = this.managedStoppers.get(record.providerId);
      if (stoppers && stoppers.size > 0) {
        for (const stopper of Array.from(stoppers)) {
          try {
            await stopper();
            results.push({
              providerId: record.providerId,
              unloaded: true,
              status: 'unloaded',
              reason: 'managed_process',
            });
          } catch (error) {
            results.push({
              providerId: record.providerId,
              unloaded: false,
              status: 'error',
              reason: 'managed_process',
              error: errorMessage(error),
            });
          }
        }
      }

      const endpoint = record.endpoint ?? this.resolveEndpoint?.(record.providerId);
      if (endpoint) record.endpoint = endpoint;
      if (!endpoint) {
        if (results.length === 0) {
          results.push({ providerId: record.providerId, unloaded: false, status: 'skipped', reason: 'no_endpoint' });
        }
      } else if (!isLoopbackOrPrivateLocalEndpoint(endpoint)) {
        results.push({
          providerId: record.providerId,
          unloaded: false,
          status: 'skipped',
          reason: 'non_local_endpoint',
        });
      } else if (!isOllamaProvider(record.providerId, endpoint)) {
        if (!results.some((entry) => entry.unloaded)) {
          results.push({
            providerId: record.providerId,
            unloaded: false,
            status: 'unsupported',
            reason: 'http_unload_unsupported',
          });
        }
      } else {
        results.push(...(await this.unloadOllama(record, endpoint, modelId)));
      }
    } finally {
      record.unloadInFlight = false;
    }

    const unloaded = results.some((entry) => entry.unloaded);
    const failed = results.find((entry) => entry.status === 'error');
    const unsupported = results.some((entry) => entry.status === 'unsupported');
    if (unloaded) {
      record.lastUnloadAt = this.now();
      record.lastUnloadReason = reason;
      record.models.clear();
    } else if (unsupported) {
      record.lastUnloadReason = 'unsupported';
    } else if (reason === 'manual') {
      record.lastUnloadReason = reason;
    }
    if (failed?.error) {
      record.lastUnloadError = failed.error;
    } else if (unloaded) {
      delete record.lastUnloadError;
    }
    this.updatedAt = this.now();
    this.notify();
    return results;
  }

  private async unloadOllama(
    record: ProviderRecord,
    endpoint: string,
    modelId?: string | undefined,
  ): Promise<LocalUnloadResult[]> {
    let origin: string;
    try {
      origin = new URL(endpoint).origin;
    } catch {
      return [{ providerId: record.providerId, unloaded: false, status: 'skipped', reason: 'invalid_endpoint' }];
    }
    let models: string[];
    if (modelId && modelId.trim()) {
      models = [modelId.trim()];
    } else if (record.models.size > 0) {
      models = Array.from(record.models);
    } else {
      const ps = await this.fetchOllamaLoadedModels(origin);
      if (!ps.ok) {
        return [
          {
            providerId: record.providerId,
            unloaded: false,
            status: 'error',
            reason: 'ollama_ps_failed',
            error: 'error' in ps ? ps.error : 'unknown error',
          },
        ];
      }
      models = ps.models;
    }
    if (models.length === 0) {
      return [
        {
          providerId: record.providerId,
          ...(modelId ? { modelId } : {}),
          unloaded: false,
          status: 'skipped',
          reason: 'no_loaded_model',
        },
      ];
    }
    const results: LocalUnloadResult[] = [];
    for (const model of models) {
      const outcome = await this.postOllamaUnload(origin, model);
      results.push({ providerId: record.providerId, modelId: model, ...outcome });
    }
    return results;
  }

  private async fetchOllamaLoadedModels(
    origin: string,
  ): Promise<{ ok: true; models: string[] } | { ok: false; error: string }> {
    const fetchFn = this.fetchImpl ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') return { ok: false, error: 'fetch unavailable' };
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(this.unloadTimeoutMs)
        : undefined;
    try {
      const response = await fetchFn(`${origin}/api/ps`, {
        method: 'GET',
        ...(signal ? { signal } : {}),
      });
      if (!response || !response.ok) {
        return { ok: false, error: `HTTP ${response ? response.status : 0}` };
      }
      const json = (await response.json()) as {
        models?: Array<{ name?: unknown; model?: unknown }>;
      };
      const models = Array.isArray(json?.models)
        ? json.models
            .map((entry) => {
              const name = entry && typeof entry === 'object' ? entry.name ?? entry.model : undefined;
              return typeof name === 'string' ? name.trim() : '';
            })
            .filter(Boolean)
        : [];
      return { ok: true, models };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  }

  private async postOllamaUnload(
    origin: string,
    model: string,
  ): Promise<Pick<LocalUnloadResult, 'unloaded' | 'status' | 'reason' | 'error'>> {
    const fetchFn = this.fetchImpl ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') {
      return { unloaded: false, status: 'error', reason: 'fetch_unavailable', error: 'fetch unavailable' };
    }
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(this.unloadTimeoutMs)
        : undefined;
    try {
      const response = await fetchFn(`${origin}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, keep_alive: 0, prompt: '' }),
        ...(signal ? { signal } : {}),
      });
      if (!response || !response.ok) {
        return {
          unloaded: false,
          status: 'error',
          reason: 'http_error',
          error: `HTTP ${response ? response.status : 0}`,
        };
      }
      return { unloaded: true, status: 'unloaded', reason: 'ollama_keep_alive_0' };
    } catch (error) {
      return { unloaded: false, status: 'error', reason: 'request_failed', error: errorMessage(error) };
    }
  }

  private notify(): void {
    if (!this.onStateChange) return;
    try {
      this.onStateChange(this.getStatus());
    } catch {
      /* listener errors are isolated */
    }
  }
}
