/**
 * REQ-010 — BossFactsV1 builder for Gemini-Advisor.
 *
 * - Compact target: <= 8KB UTF-8; hard cap <= 16KB.
 * - Trims in strict order: planningDigest -> recentExecutions -> dirtySummary.
 * - Redacts secrets, tokens, and absolute local paths before leaving the Hub.
 */
import { createHash, randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { isSoloModeActive, resolveArchitecturePolicy, sanitizeContractText } from '../contractV1';
import type { HubStateStore } from '../stateStore';
import type { AdvisorBridgeStatus } from './advisorDirectiveBridge';
import { collectWorkspaceEvidence, computeWorkspaceId } from './advisorSnapshot';

export const ADVISOR_FACTS_COMPACT_BYTES = 8 * 1024;
export const ADVISOR_FACTS_HARD_BYTES = 16 * 1024;
export const ADVISOR_FACTS_TTL_SEC = 900;

export interface AdvisorRecentExecution {
  id: string;
  status: string;
  changedPaths?: string[];
  diffHash?: string;
  failureCode?: string;
  summary?: string;
  at?: string;
}

export interface BossFactsMeta {
  version: 1;
  factsId: string;
  factsSha256: string;
  generatedAt: string;
  ttlSec: number;
  age_sec: number;
  stale: boolean;
}

export interface BossFactsV1 {
  version: 1;
  meta: BossFactsMeta;
  runtime: {
    workspaceId: string;
    sessionId: string | null;
    architectureMode: string;
    soloActive: boolean;
    dispatchOnly: boolean;
    hubInstance: string;
  };
  bridge: {
    enabled: boolean;
    state: string;
    allowWriteEdits: boolean;
    activeDirectiveId: string | null;
    consecutiveFailures: number;
    maxHops: number;
    lastError: string | null;
  };
  routingAndPool: {
    routingMode: string;
    lockedTarget: string;
    providerPriority: unknown;
    disabledProviders: string[];
    eligibleApiProviders: Array<{
      id: string;
      apiFormat: string;
      status: string;
      freeModelsCount: number;
      selectedModel: string | null;
    }>;
  };
  workspaceEvidence: {
    snapshotHash: string;
    gitBranch: string | null;
    gitHeadShort: string | null;
    dirtySummary: { count: number; files: string[] };
    planningDigest?: { brief: string | null; currentPhase: string | null };
  };
  recentExecutions: AdvisorRecentExecution[];
  guardrails: {
    writeDomainWhitelist: boolean;
    allowShell: boolean;
    cliWriteForbidden: boolean;
    maxHops: number;
    maxTurns: number;
    maxWallTimeMs: number;
    allowUnattendedExecutor: boolean;
    managerMode: string;
  };
}

export interface BuildBossFactsInput {
  workspacePath: string;
  sessionId?: string;
  store: HubStateStore;
  bridgeStatus: AdvisorBridgeStatus;
  instance: string;
  recentExecutions?: AdvisorRecentExecution[];
  now?: number;
  env?: NodeJS.ProcessEnv;
  allowUnattendedExecutor?: boolean;
  managerMode?: string;
}

export function redactAdvisorText(
  input: unknown,
  opts: { workspacePath?: string; maxChars?: number } = {},
): string {
  let text = sanitizeContractText(input == null ? '' : String(input));
  if (opts.workspacePath) {
    const resolved = path.resolve(opts.workspacePath);
    text = text.split(resolved).join('<workspace>');
    text = text.split(opts.workspacePath).join('<workspace>');
  }
  const home = os.homedir();
  if (home) text = text.split(home).join('~');
  text = text
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_KEY]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(
      /\b(local_token|api[_-]?key|authorization|password|secret)\b\s*[:=]\s*['"]?[A-Za-z0-9._\-+/=]{8,}['"]?/gi,
      '$1=[REDACTED_SECRET]',
    )
    .replace(/\b[A-Za-z]:\\[^\s"'<>|]+/g, '<local-path>')
    .replace(/([\s"'(])\/(?:Users|home|root|var|opt|etc)\/[^\s"'<>|]+/g, '$1<local-path>')
    .replace(/\\\\[^\s"'<>|]+/g, '<local-path>');
  if (opts.maxChars && text.length > opts.maxChars) {
    text = `${text.slice(0, Math.max(0, opts.maxChars - 1))}…`;
  }
  return text;
}

function sanitizeDeep(value: unknown, workspacePath: string, maxString = 4000): unknown {
  if (typeof value === 'string') return redactAdvisorText(value, { workspacePath, maxChars: maxString });
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeDeep(item, workspacePath, maxString));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[redactAdvisorText(key, { workspacePath, maxChars: 120 })] = sanitizeDeep(item, workspacePath, maxString);
    }
    return out;
  }
  return null;
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

export function buildBossFacts(input: BuildBossFactsInput): BossFactsV1 {
  const nowMs = input.now ?? Date.now();
  const workspacePath = path.resolve(input.workspacePath);
  const effective = input.store.getEffectiveState(input.sessionId);
  const archMode = effective.architecture?.mode ?? 'demiurge';
  const soloActive =
    archMode === 'solo' || isSoloModeActive({ env: input.env ?? process.env, dirs: [workspacePath] });
  const policy = resolveArchitecturePolicy(effective.architecture);
  const configs = input.store.getConfigs();
  const providerCfgById = new Map(configs.providers.providers.map((p) => [p.id, p]));
  const eligibleApiProviders = input.store
    .getVisibleProviders()
    .filter((p) => p.driver === 'api_agent' && p.configured)
    .slice(0, 20)
    .map((p) => ({
      id: redactAdvisorText(p.id, { workspacePath, maxChars: 120 }),
      apiFormat: providerCfgById.get(p.id)?.api_format ?? 'openai',
      status: p.hasApiKey ? 'ready' : 'missing_key',
      freeModelsCount: Array.isArray(p.models) ? p.models.filter((m) => m.is_free === true).length : 0,
      selectedModel: p.models?.[0]?.id ? redactAdvisorText(p.models[0].id, { workspacePath, maxChars: 160 }) : null,
    }));

  const evidence = collectWorkspaceEvidence(workspacePath);
  const recentExecutions = (input.recentExecutions ?? []).slice(0, 5).map((exec) => ({
    id: redactAdvisorText(exec.id, { workspacePath, maxChars: 120 }),
    status: redactAdvisorText(exec.status, { workspacePath, maxChars: 32 }),
    ...(exec.changedPaths
      ? {
          changedPaths: exec.changedPaths
            .slice(0, 50)
            .map((p) => redactAdvisorText(p, { workspacePath, maxChars: 300 })),
        }
      : {}),
    ...(exec.diffHash ? { diffHash: redactAdvisorText(exec.diffHash, { workspacePath, maxChars: 80 }) } : {}),
    ...(exec.failureCode
      ? { failureCode: redactAdvisorText(exec.failureCode, { workspacePath, maxChars: 80 }) }
      : {}),
    ...(exec.summary ? { summary: redactAdvisorText(exec.summary, { workspacePath, maxChars: 240 }) } : {}),
    ...(exec.at ? { at: exec.at } : {}),
  }));

  const factsBody = {
    version: 1 as const,
    runtime: {
      workspaceId: computeWorkspaceId(workspacePath),
      sessionId: input.sessionId
        ? redactAdvisorText(input.sessionId, { workspacePath, maxChars: 128 })
        : null,
      architectureMode: archMode,
      soloActive,
      dispatchOnly: policy.dispatchOnly === true,
      hubInstance: redactAdvisorText(input.instance, { workspacePath, maxChars: 120 }),
    },
    bridge: {
      enabled: input.bridgeStatus.enabled,
      state: input.bridgeStatus.state,
      allowWriteEdits: input.bridgeStatus.allowWriteEdits,
      activeDirectiveId: input.bridgeStatus.activeDirectiveId
        ? redactAdvisorText(input.bridgeStatus.activeDirectiveId, { workspacePath, maxChars: 120 })
        : null,
      consecutiveFailures: input.bridgeStatus.consecutiveFailures,
      maxHops: input.bridgeStatus.maxHops,
      lastError: input.bridgeStatus.lastError
        ? redactAdvisorText(input.bridgeStatus.lastError, { workspacePath, maxChars: 400 })
        : null,
    },
    routingAndPool: {
      routingMode: effective.routing.allowAgentPickEngine === false ? 'locked' : 'auto',
      lockedTarget: redactAdvisorText(effective.routing.lockedTarget || 'auto', {
        workspacePath,
        maxChars: 160,
      }),
      providerPriority: sanitizeDeep(
        effective.providerPriority ?? effective.routing.paidFamilyOrder ?? null,
        workspacePath,
        120,
      ),
      disabledProviders: (effective.disabledProviders ?? [])
        .slice(0, 40)
        .map((p) => redactAdvisorText(p, { workspacePath, maxChars: 100 })),
      eligibleApiProviders,
    },
    workspaceEvidence: {
      snapshotHash: evidence.snapshotHash,
      gitBranch: evidence.gitBranch
        ? redactAdvisorText(evidence.gitBranch, { workspacePath, maxChars: 120 })
        : null,
      gitHeadShort: evidence.gitHeadShort
        ? redactAdvisorText(evidence.gitHeadShort, { workspacePath, maxChars: 40 })
        : null,
      dirtySummary: {
        count: evidence.dirtySummary.count,
        files: evidence.dirtySummary.files.map((f) =>
          redactAdvisorText(f, { workspacePath, maxChars: 300 }),
        ),
      },
      planningDigest: {
        brief:
          evidence.planningDigest.brief != null
            ? redactAdvisorText(evidence.planningDigest.brief, { workspacePath, maxChars: 800 })
            : null,
        currentPhase:
          evidence.planningDigest.currentPhase != null
            ? redactAdvisorText(evidence.planningDigest.currentPhase, { workspacePath, maxChars: 800 })
            : null,
      },
    },
    recentExecutions,
    guardrails: {
      writeDomainWhitelist: true,
      allowShell: false,
      cliWriteForbidden: true,
      maxHops: 5,
      maxTurns: 8,
      maxWallTimeMs: 300_000,
      allowUnattendedExecutor: input.allowUnattendedExecutor === true,
      managerMode: input.managerMode ?? 'main_agent_required',
    },
  };

  const working = sanitizeDeep(factsBody, workspacePath, 4000) as typeof factsBody;

  const trimOnce = (): boolean => {
    if (byteLength(working) <= ADVISOR_FACTS_COMPACT_BYTES) return false;
    // 1. Trim planningDigest first.
    const planning = working.workspaceEvidence?.planningDigest;
    if (planning) {
      if (typeof planning.brief === 'string' && planning.brief.length > 240) {
        planning.brief = `${planning.brief.slice(0, 239)}…`;
        return true;
      }
      if (typeof planning.currentPhase === 'string' && planning.currentPhase.length > 240) {
        planning.currentPhase = `${planning.currentPhase.slice(0, 239)}…`;
        return true;
      }
      if (typeof planning.brief === 'string') {
        planning.brief = null;
        return true;
      }
      if (typeof planning.currentPhase === 'string') {
        planning.currentPhase = null;
        return true;
      }
      delete working.workspaceEvidence.planningDigest;
      return true;
    }
    // 2. Drop oldest recentExecutions entries.
    if (Array.isArray(working.recentExecutions) && working.recentExecutions.length > 0) {
      working.recentExecutions.pop();
      return true;
    }
    // 3. Shrink dirtySummary.files.
    const dirty = working.workspaceEvidence?.dirtySummary;
    if (dirty && Array.isArray(dirty.files) && dirty.files.length > 0) {
      dirty.files = dirty.files.slice(0, Math.max(0, Math.floor(dirty.files.length / 2)));
      return true;
    }
    // 4. Shrink eligibleApiProviders.
    const eligible = working.routingAndPool?.eligibleApiProviders;
    if (Array.isArray(eligible) && eligible.length > 1) {
      eligible.length = Math.max(1, Math.floor(eligible.length / 2));
      return true;
    }
    // 5. Drop providerPriority details.
    if (working.routingAndPool && working.routingAndPool.providerPriority !== null) {
      working.routingAndPool.providerPriority = null;
      return true;
    }
    return false;
  };

  let guard = 0;
  while (byteLength(working) > ADVISOR_FACTS_COMPACT_BYTES && guard < 80) {
    guard += 1;
    if (!trimOnce()) break;
  }

  if (byteLength(working) > ADVISOR_FACTS_HARD_BYTES) {
    working.recentExecutions = [];
    if (working.workspaceEvidence) {
      working.workspaceEvidence.dirtySummary = {
        count: working.workspaceEvidence.dirtySummary?.count ?? 0,
        files: [],
      };
    }
    working.routingAndPool.eligibleApiProviders = working.routingAndPool.eligibleApiProviders.slice(0, 3);
    working.routingAndPool.providerPriority = null;
  }

  const factsSha256 = createHash('sha256')
    .update(JSON.stringify(working), 'utf8')
    .digest('hex');
  const meta: BossFactsMeta = {
    version: 1,
    factsId: `facts_${randomUUID()}`,
    factsSha256,
    generatedAt: new Date(nowMs).toISOString(),
    ttlSec: ADVISOR_FACTS_TTL_SEC,
    age_sec: 0,
    stale: false,
  };

  return { ...working, meta } as BossFactsV1;
}
