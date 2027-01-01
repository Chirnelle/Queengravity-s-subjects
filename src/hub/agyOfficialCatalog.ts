/**
 * Dynamic official model catalog for `Agy Official` (`agy_official`).
 *
 * Anti-ban & zero-hardcoding guarantees:
 * - Never hardcodes official model codenames (e.g. "carbon", "neon", etc.).
 * - Discovers available official models on-demand via official `agy models`
 *   CLI (`discoverAgyModels`) or caller-supplied runtime model snapshots.
 * - Zero background polling (`setInterval` is never used); relies on TTL cache
 *   plus explicit user refresh from the HUD `Agy Official` tab.
 * - Fail-closed when no models are discovered: never guesses a model slug.
 */
import { discoverAgyModels, type AgyNativeModel } from './drivers/agyNativeDriver';

export const AGY_OFFICIAL_PROVIDER_ID = 'agy_official' as const;
export const DEFAULT_CATALOG_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

export type AgyOfficialSelectionMode = 'auto_highest' | 'pinned';

export interface AgyOfficialDiscoveredModel {
  slug: string;
  displayName?: string;
  tier?: 'pro' | 'flash' | 'flash_lite' | 'unknown';
  /** Dynamic rank score computed from metadata (higher = stronger advisor). */
  advisorScore: number;
  source: 'agy_cli' | 'runtime_snapshot';
}

export interface AgyOfficialCatalogSnapshot {
  available: boolean;
  models: AgyOfficialDiscoveredModel[];
  fetchedAt: number;
  source: 'agy_cli' | 'runtime_snapshot' | 'none';
  error?: string;
}

export interface AgyOfficialResolveConfig {
  mode?: AgyOfficialSelectionMode;
  pinnedModelSlug?: string;
}

export interface AgyOfficialModelResolution {
  ok: boolean;
  modelSlug?: string;
  displayName?: string;
  modeUsed?: 'pinned' | 'auto_highest';
  fallbackNotice?: string;
  code?: 'AGY_OFFICIAL_MODEL_UNRESOLVED';
  reason?: string;
}

export type AgyModelsDiscoverFn = typeof discoverAgyModels;

/**
 * Score a discovered official model for high-end advisory duty using generic
 * capability/tier signals only (no hardcoded release codenames).
 */
export function scoreOfficialModelForAdvisor(model: AgyNativeModel, index = 0): number {
  const slug = String(model.slug || '').trim().toLowerCase();
  const display = String(model.displayName || '').trim().toLowerCase();
  const combined = `${slug} ${display}`;

  let score = 50;

  // Explicit tier metadata from `agy models`
  if (model.tier === 'pro') score += 35;
  else if (model.tier === 'flash') score -= 15;
  else if (model.tier === 'flash_lite') score -= 35;

  // Generic capability / tier keywords (never release-specific codenames)
  if (/\b(ultra|flagship|opus|max|xhigh|pro)\b/.test(combined)) score += 25;
  if (/\b(thinking|reason(?:er|ing)?|deep|high)\b/.test(combined)) score += 15;
  if (/\b(lite|mini|nano|small|tiny|fast|flash[-_]?lite|haiku)\b/.test(combined)) score -= 30;
  if (/\bflash\b/.test(combined) && !/\bpro\b/.test(combined)) score -= 10;

  // Preserve slight preference for earlier-listed models when scores tie
  score -= Math.min(index, 20) * 0.01;
  return Number(score.toFixed(3));
}

export function normalizeDiscoveredModels(
  rawModels: AgyNativeModel[],
  source: 'agy_cli' | 'runtime_snapshot',
): AgyOfficialDiscoveredModel[] {
  const seen = new Set<string>();
  const out: AgyOfficialDiscoveredModel[] = [];
  rawModels.forEach((item, index) => {
    const slug = String(item?.slug || '').trim();
    if (!slug) return;
    const key = slug.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      slug,
      ...(item.displayName ? { displayName: item.displayName } : {}),
      tier: item.tier ?? 'unknown',
      advisorScore: scoreOfficialModelForAdvisor(item, index),
      source,
    });
  });
  out.sort((a, b) => b.advisorScore - a.advisorScore);
  return out;
}

/**
 * Resolve the target high-end official model dynamically from the discovered
 * catalog. Fail-closed if no models are available (never guesses a codename).
 */
export function resolveHighEndOfficialModel(
  snapshot: AgyOfficialCatalogSnapshot | null | undefined,
  config: AgyOfficialResolveConfig = {},
): AgyOfficialModelResolution {
  const models = snapshot?.models ?? [];
  if (models.length === 0) {
    return {
      ok: false,
      code: 'AGY_OFFICIAL_MODEL_UNRESOLVED',
      reason:
        snapshot?.error
          ? `No official models discovered (${snapshot.error}). Refresh the Agy Official catalog in HUD.`
          : 'No official models discovered yet. Refresh the Agy Official catalog in HUD.',
    };
  }

  const mode: AgyOfficialSelectionMode = config.mode === 'pinned' ? 'pinned' : 'auto_highest';
  const pinned = String(config.pinnedModelSlug || '').trim();

  if (mode === 'pinned' && pinned) {
    const exact = models.find((m) => m.slug.toLowerCase() === pinned.toLowerCase());
    if (exact) {
      return {
        ok: true,
        modelSlug: exact.slug,
        displayName: exact.displayName ?? exact.slug,
        modeUsed: 'pinned',
      };
    }
    // Pinned model disappeared after an official Antigravity update -> gracefully fall back
    const best = models[0];
    return {
      ok: true,
      modelSlug: best.slug,
      displayName: best.displayName ?? best.slug,
      modeUsed: 'auto_highest',
      fallbackNotice: `Pinned official model "${pinned}" is no longer in the discovered catalog; dynamically selected "${best.slug}".`,
    };
  }

  const best = models[0];
  return {
    ok: true,
    modelSlug: best.slug,
    displayName: best.displayName ?? best.slug,
    modeUsed: 'auto_highest',
  };
}

/**
 * Compliance guard: `agy_official` must NEVER enter multi-account Google Pool
 * failover (`googlePoolFailover.ts`) or private token extraction paths.
 */
export function assertNotAgyOfficialPoolTarget(providerId: string | undefined | null): void {
  if (String(providerId || '').trim().toLowerCase() === AGY_OFFICIAL_PROVIDER_ID) {
    throw new Error('COMPLIANCE_VIOLATION: agy_official is forbidden from multi-account Google Pool failover.');
  }
}

export class AgyOfficialCatalog {
  private snapshot: AgyOfficialCatalogSnapshot | null = null;
  private readonly ttlMs: number;
  private readonly discoverFn: AgyModelsDiscoverFn;
  private readonly now: () => number;

  constructor(options: {
    ttlMs?: number;
    discoverFn?: AgyModelsDiscoverFn;
    now?: () => number;
  } = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_CATALOG_TTL_MS;
    this.discoverFn = options.discoverFn ?? discoverAgyModels;
    this.now = options.now ?? Date.now;
  }

  getCachedSnapshot(): AgyOfficialCatalogSnapshot | null {
    return this.snapshot;
  }

  isFresh(): boolean {
    if (!this.snapshot || this.snapshot.fetchedAt <= 0) return false;
    return this.now() - this.snapshot.fetchedAt < this.ttlMs;
  }

  /** Allow the IDE host / main agent to supply a runtime official model list. */
  ingestRuntimeSnapshot(rawModels: AgyNativeModel[]): AgyOfficialCatalogSnapshot {
    const models = normalizeDiscoveredModels(rawModels, 'runtime_snapshot');
    this.snapshot = {
      available: models.length > 0,
      models,
      fetchedAt: this.now(),
      source: models.length > 0 ? 'runtime_snapshot' : 'none',
    };
    return this.snapshot;
  }

  /** On-demand discovery (never called on a background timer). */
  async refresh(options: {
    force?: boolean;
    binPath?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  } = {}): Promise<AgyOfficialCatalogSnapshot> {
    if (!options.force && this.isFresh() && this.snapshot) {
      return this.snapshot;
    }
    const result = await this.discoverFn(options.binPath, options.env, options.timeoutMs);
    const models = normalizeDiscoveredModels(result.models ?? [], 'agy_cli');
    this.snapshot = {
      available: result.available && models.length > 0,
      models,
      fetchedAt: this.now(),
      source: models.length > 0 ? 'agy_cli' : 'none',
      ...(result.error ? { error: result.error } : {}),
    };
    return this.snapshot;
  }

  async resolveHighEndModel(
    config: AgyOfficialResolveConfig = {},
    options: { binPath?: string; env?: NodeJS.ProcessEnv; allowRefresh?: boolean } = {},
  ): Promise<AgyOfficialModelResolution> {
    if ((!this.snapshot || !this.isFresh()) && options.allowRefresh !== false) {
      await this.refresh({ binPath: options.binPath, env: options.env });
    }
    return resolveHighEndOfficialModel(this.snapshot, config);
  }
}

export const sharedAgyOfficialCatalog = new AgyOfficialCatalog();
