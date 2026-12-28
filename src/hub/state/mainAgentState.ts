/**
 * MainAgent state slice — constants, normalization, candidate listing, takeover
 * planning and compact-return builders. Pure functions only; re-exported by
 * ../stateStore for backward compatibility.
 */
import {
  CONTRACT_VERSION,
  ContractViolationError,
  assertDispatchAllowed,
  isDeepSeekTarget,
  isSoloModeActive,
  resolveArchitecturePolicy,
  sanitizeContractText,
  summarizeContractText,
  type ArtifactRef,
  type SubagentReport,
  type TaskPacket,
} from '../contractV1';
import { DEFAULT_COMPACT_RETURN_MAX_TOKENS, estimateTokens } from '../contextCompactor';
import { isCooldownActive } from './cooldownState';
import type {
  AgentArchitectureMode,
  ArchitectureState,
  HubState,
  MainAgentCandidateView,
  MainAgentHandoffSummary,
  MainAgentIdentity,
  MainAgentOperatingMode,
  MainAgentPermissions,
  MainAgentPublicSnapshot,
  MainAgentStandby,
  MainAgentState,
  MainAgentTaskBinding,
  MainAgentWriteDomainLease,
  SubagentCheckpoint,
  TaskSnapshot,
  ThinkingLevel,
  VisibleProviderSummary,
  WorkbuddyPermissionMode,
} from '../types';
import { WORKBUDDY_PERMISSION_MODES } from '../types';
import type {
  EvaluateMainAgentPermissionInput,
  EvaluateMainAgentPermissionResult,
  ListMainAgentCandidatesInput,
  MainAgentCompactReturn,
  MainAgentHandoffPackage,
  MainAgentLockTransition,
  MainAgentTakeoverInput,
  MainAgentTakeoverRequest,
  MainAgentTakeoverResult,
} from '../mainAgent';

export const MAIN_AGENT_STATE_VERSION = 1 as const;
export const DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS = DEFAULT_COMPACT_RETURN_MAX_TOKENS;
export const MAIN_AGENT_MIN_RETURN_TOKENS = 64;
export const MAIN_AGENT_MAX_RETURN_TOKENS = 3200;
const MAX_OPEN_TASKS = 64;
const MAX_WRITE_DOMAINS = 64;
const MAX_DECISIONS = 24;
const MAX_DECISION_CHARS = 400;
const THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'low', 'medium', 'high'];
const PERMISSION_LEVEL: Record<WorkbuddyPermissionMode, number> = {
  plan: 0,
  default: 1,
  acceptEdits: 2,
  dontAsk: 2,
  auto: 2,
  bypassPermissions: 3,
};
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
function finiteInt(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return n;
}
function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return value === 'off' || value === 'low' || value === 'medium' || value === 'high';
}
function clampReturnTokens(value: unknown, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  const base = Number.isFinite(n) ? n : DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS;
  return Math.max(MAIN_AGENT_MIN_RETURN_TOKENS, Math.min(MAIN_AGENT_MAX_RETURN_TOKENS, base));
}
export function normalizeMainAgentMaxTokens(value: unknown, fallback = DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS): number {
  return clampReturnTokens(value, clampReturnTokens(fallback, DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS));
}
export function normalizeMainAgentOperatingMode(value: unknown): MainAgentOperatingMode | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'direct') return 'direct';
  if (normalized === 'packet_only' || normalized === 'packet-only' || normalized === 'packetonly') {
    return 'packet_only';
  }
  return null;
}
function isPermissionMode(value: unknown): value is WorkbuddyPermissionMode {
  return typeof value === 'string' && (WORKBUDDY_PERMISSION_MODES as readonly string[]).includes(value);
}
function redactAgentText(text: unknown): string {
  const source = sanitizeContractText(typeof text === 'string' ? text : String(text ?? ''));
  return source
    .replace(/\b(?:sk|pk|ghp|gho|xox[baprs])-[A-Za-z0-9_-]{8,}\b/g, '[redacted-secret]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, 'Bearer [redacted]')
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1$2[redacted]');
}
function boundedSummary(text: unknown, maxTokens: number): string {
  const safe = redactAgentText(text);
  if (!safe.trim()) return '';
  return summarizeContractText(safe, maxTokens);
}
export function normalizeMainAgentPath(value: unknown): string {
  return String(value ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
}
function pathCompareKey(p: string): string {
  const normalized = normalizeMainAgentPath(p);
  return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
}
function normalizePathList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const normalized = normalizeMainAgentPath(item);
    if (!normalized) continue;
    const key = pathCompareKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}
function pathCoveredBy(candidate: string, allowed: string[]): boolean {
  const target = pathCompareKey(candidate);
  if (!target) return true;
  return allowed.some((base) => {
    const prefix = pathCompareKey(base);
    if (!prefix) return false;
    return target === prefix || target.startsWith(`${prefix}/`);
  });
}
export function mainAgentOwnerKey(identity: Pick<MainAgentIdentity, 'providerId' | 'modelId'>): string {
  return `main:${str(identity.providerId) || 'unknown'}:${str(identity.modelId) || 'default'}`;
}
export function createDefaultMainAgentPermissions(): MainAgentPermissions {
  return { mode: 'acceptEdits', grantedPaths: [], bypassReauthorized: false };
}
export function createDefaultMainAgentState(seed: { modelId?: string; thinkingLevel?: ThinkingLevel; sessionId?: string; cwd?: string } = {}): MainAgentState {
  const modelId = str(seed.modelId) || 'deepseek-chat';
  const active: MainAgentIdentity = {
    role: 'main',
    providerId: 'deepseek',
    modelId,
    label: `DeepSeek ${modelId}`,
    driver: 'orchestrator',
    ...(seed.thinkingLevel ? { thinkingLevel: seed.thinkingLevel } : {}),
    ...(seed.sessionId ? { sessionId: seed.sessionId } : {}),
    ...(seed.cwd ? { cwd: normalizeMainAgentPath(seed.cwd) } : {}),
  };
  return {
    version: MAIN_AGENT_STATE_VERSION,
    operatingMode: 'direct',
    active,
    openTasks: [],
    decisions: [],
    writeDomains: [],
    permissions: createDefaultMainAgentPermissions(),
    compactedSummary: '',
    compactedTokens: 0,
    maxReturnTokens: DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS,
    handoffCount: 0,
  };
}
export function deriveDefaultMainAgentState(hubState: Pick<HubState, 'deepseek' | 'providerSettings' | 'workbuddySources'>): MainAgentState {
  const model = str(hubState.deepseek?.selectedModel) || 'deepseek-chat';
  const thinking = hubState.deepseek?.thinkingLevel;
  return createDefaultMainAgentState({
    modelId: model,
    ...(isThinkingLevel(thinking) ? { thinkingLevel: thinking } : {}),
  });
}
function normalizeIdentity(raw: unknown, fallback: MainAgentIdentity, forcedRole?: MainAgentIdentity['role']): MainAgentIdentity {
  const obj = isRecord(raw) ? raw : {};
  const providerId = str(obj.providerId) || fallback.providerId;
  const modelId = str(obj.modelId) || fallback.modelId;
  const roleRaw = str(obj.role);
  const role: MainAgentIdentity['role'] = forcedRole ?? (roleRaw === 'subagent' || roleRaw === 'standby' ? roleRaw : 'main');
  const driverRaw = str(obj.driver);
  const driver = driverRaw === 'api_agent' || driverRaw === 'cli_subagent' || driverRaw === 'native' || driverRaw === 'orchestrator' ? driverRaw : fallback.driver;
  const label = str(obj.label) ? redactAgentText(str(obj.label)).slice(0, 160) : fallback.label;
  const thinking = isThinkingLevel(obj.thinkingLevel) ? obj.thinkingLevel : fallback.thinkingLevel;
  const sessionId = str(obj.sessionId) || fallback.sessionId;
  const cwd = normalizeMainAgentPath(obj.cwd) || fallback.cwd;
  const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? Math.floor(obj.updatedAt) : fallback.updatedAt;
  return {
    role,
    providerId,
    modelId,
    ...(label ? { label } : {}),
    ...(driver ? { driver } : {}),
    ...(thinking ? { thinkingLevel: thinking } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(cwd ? { cwd } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}
function normalizeOpenTasks(raw: unknown): MainAgentTaskBinding[] {
  if (!Array.isArray(raw)) return [];
  const out: MainAgentTaskBinding[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const taskId = str(item.taskId);
    if (!taskId || seen.has(taskId)) continue;
    seen.add(taskId);
    const packetId = str(item.packetId);
    const title = str(item.title);
    const status = str(item.status);
    const providerId = str(item.providerId);
    const modelId = str(item.modelId);
    const sessionId = str(item.sessionId);
    const writeDomain = normalizeMainAgentPath(item.writeDomain);
    const tool = item.tool === 'offload_fast_task' || item.tool === 'delegate_heavy_subagent' ? item.tool : undefined;
    const tier = str(item.tier);
    const updatedAt = typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? Math.floor(item.updatedAt) : undefined;
    out.push({
      taskId,
      ...(packetId ? { packetId } : {}),
      ...(title ? { title: redactAgentText(title).slice(0, 200) } : {}),
      ...(status ? { status } : {}),
      ...(providerId ? { providerId } : {}),
      ...(modelId ? { modelId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(writeDomain ? { writeDomain } : {}),
      ...(tool ? { tool } : {}),
      ...(tier ? { tier } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    });
    if (out.length >= MAX_OPEN_TASKS) break;
  }
  return out;
}
function normalizeWriteDomains(raw: unknown): MainAgentWriteDomainLease[] {
  if (!Array.isArray(raw)) return [];
  const out: MainAgentWriteDomainLease[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const cwd = normalizeMainAgentPath(item.cwd);
    const lockOwner = str(item.lockOwner);
    if (!cwd || !lockOwner) continue;
    const key = pathCompareKey(cwd);
    if (seen.has(key)) continue;
    seen.add(key);
    const state = item.state === 'frozen' || item.state === 'released' ? item.state : 'held';
    const previousOwner = str(item.previousOwner);
    const transferredAt = typeof item.transferredAt === 'number' && Number.isFinite(item.transferredAt) ? Math.floor(item.transferredAt) : undefined;
    out.push({
      cwd,
      lockOwner,
      state,
      ...(previousOwner ? { previousOwner } : {}),
      ...(transferredAt !== undefined ? { transferredAt } : {}),
    });
    if (out.length >= MAX_WRITE_DOMAINS) break;
  }
  return out;
}
function normalizePermissions(raw: unknown): MainAgentPermissions {
  const obj = isRecord(raw) ? raw : {};
  const mode = isPermissionMode(obj.mode) ? obj.mode : 'acceptEdits';
  return {
    mode,
    grantedPaths: normalizePathList(obj.grantedPaths),
    bypassReauthorized: obj.bypassReauthorized === true && mode === 'bypassPermissions',
  };
}
function normalizeDecisions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = redactAgentText(item).replace(/\s+/g, ' ').trim().slice(0, MAX_DECISION_CHARS);
    if (cleaned) out.push(cleaned);
  }
  return out.slice(-MAX_DECISIONS);
}
function normalizeCheckpoint(raw: unknown, fallback: SubagentCheckpoint): SubagentCheckpoint {
  const obj = isRecord(raw) ? raw : {};
  const providerId = str(obj.providerId) || fallback.providerId;
  const modelId = str(obj.modelId) || fallback.modelId;
  const thinking = isThinkingLevel(obj.thinkingLevel) ? obj.thinkingLevel : fallback.thinkingLevel;
  const sessionId = str(obj.sessionId) || fallback.sessionId;
  const cwd = normalizeMainAgentPath(obj.cwd) || fallback.cwd;
  const promptRaw = typeof obj.prompt === 'string' ? obj.prompt : fallback.prompt;
  const prompt = promptRaw ? boundedSummary(promptRaw, DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS) : '';
  const savedAt = typeof obj.savedAt === 'number' && Number.isFinite(obj.savedAt) ? Math.floor(obj.savedAt) : fallback.savedAt;
  return {
    providerId,
    modelId,
    ...(thinking ? { thinkingLevel: thinking } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(prompt ? { prompt } : {}),
    ...(cwd ? { cwd } : {}),
    savedAt,
  };
}
function normalizeHandoffSummary(raw: unknown): MainAgentHandoffSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const action = raw.action === 'switch' ? 'switch' : 'promote';
  const handoffId = str(raw.handoffId);
  const fromProviderId = str(raw.fromProviderId);
  const fromModelId = str(raw.fromModelId);
  const toProviderId = str(raw.toProviderId);
  const toModelId = str(raw.toModelId);
  if (!handoffId || !fromProviderId || !toProviderId) return undefined;
  const permissionMode = isPermissionMode(raw.permissionMode) ? raw.permissionMode : 'acceptEdits';
  return {
    handoffId,
    action,
    fromProviderId,
    fromModelId,
    toProviderId,
    toModelId,
    ...(str(raw.sessionId) ? { sessionId: str(raw.sessionId) } : {}),
    openTaskIds: Array.isArray(raw.openTaskIds) ? raw.openTaskIds.filter((v): v is string => typeof v === 'string' && !!v).slice(0, MAX_OPEN_TASKS) : [],
    writeDomains: normalizePathList(raw.writeDomains).slice(0, MAX_WRITE_DOMAINS),
    permissionMode,
    soloGuardActive: raw.soloGuardActive === true,
    deepseekGuardPassed: raw.deepseekGuardPassed !== false,
    compactedTokens: Math.max(0, finiteInt(raw.compactedTokens, 0)),
    createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? Math.floor(raw.createdAt) : Date.now(),
  };
}
/** Normalize persisted MainAgent state; returns undefined when no state was persisted. */
export function normalizeMainAgentState(raw: unknown, fallback?: MainAgentState): MainAgentState | undefined {
  if (!isRecord(raw)) return undefined;
  const base = fallback ?? createDefaultMainAgentState();
  const operatingMode = normalizeMainAgentOperatingMode(raw.operatingMode) ?? base.operatingMode;
  const maxReturnTokens = normalizeMainAgentMaxTokens(raw.maxReturnTokens, base.maxReturnTokens);
  const active = normalizeIdentity(raw.active, base.active, 'main');
  const standbyRaw = isRecord(raw.standby) ? raw.standby : undefined;
  const standby: MainAgentStandby | undefined = standbyRaw
    ? {
        identity: normalizeIdentity(standbyRaw.identity, base.active, 'standby'),
        dispatchableAsSubagent: standbyRaw.dispatchableAsSubagent === true,
        parkedAt: Math.max(0, finiteInt(standbyRaw.parkedAt, base.lastHandoffAt ?? 0)),
      }
    : undefined;
  const openTasks = normalizeOpenTasks(raw.openTasks);
  const decisions = normalizeDecisions(raw.decisions);
  const writeDomains = normalizeWriteDomains(raw.writeDomains);
  const permissions = normalizePermissions(raw.permissions);
  const compactedSummary = boundedSummary(raw.compactedSummary ?? '', maxReturnTokens);
  const compactedTokens = estimateTokens(compactedSummary);
  const handoffCount = Math.max(0, finiteInt(raw.handoffCount, base.handoffCount));
  const lastHandoffAt = typeof raw.lastHandoffAt === 'number' && Number.isFinite(raw.lastHandoffAt) ? Math.floor(raw.lastHandoffAt) : undefined;
  const lastHandoff = normalizeHandoffSummary(raw.lastHandoff);
  let sessionSnapshot: SubagentCheckpoint | undefined;
  if (isRecord(raw.sessionSnapshot)) {
    const fallbackSession: SubagentCheckpoint = {
      providerId: active.providerId,
      modelId: active.modelId,
      ...(active.thinkingLevel ? { thinkingLevel: active.thinkingLevel } : {}),
      ...(active.sessionId ? { sessionId: active.sessionId } : {}),
      ...(active.cwd ? { cwd: active.cwd } : {}),
      savedAt: lastHandoffAt ?? Date.now(),
    };
    sessionSnapshot = normalizeCheckpoint(raw.sessionSnapshot, fallbackSession);
  }
  return {
    version: MAIN_AGENT_STATE_VERSION,
    operatingMode,
    active,
    ...(standby ? { standby } : {}),
    ...(sessionSnapshot ? { sessionSnapshot } : {}),
    openTasks,
    decisions,
    writeDomains,
    permissions,
    compactedSummary,
    compactedTokens,
    maxReturnTokens,
    handoffCount,
    ...(lastHandoffAt !== undefined ? { lastHandoffAt } : {}),
    ...(lastHandoff ? { lastHandoff } : {}),
  };
}
export function collectMainAgentSelectedModels(hubState: Pick<HubState, 'providerSettings' | 'workbuddySources'>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [providerId, setting] of Object.entries(hubState.providerSettings ?? {})) {
    const selected = str(setting?.selectedModel);
    if (selected) out[providerId] = selected;
  }
  for (const [sourceId, source] of Object.entries(hubState.workbuddySources ?? {})) {
    const selected = str(source?.selectedModel);
    if (selected && !out[sourceId]) out[sourceId] = selected;
  }
  return out;
}
/** Every configured, non-DeepSeek subagent provider is a takeover candidate; availability is annotated. */
export function listMainAgentCandidates(input: ListMainAgentCandidatesInput): MainAgentCandidateView[] {
  const disabled = new Set((input.disabledProviders ?? []).map((id) => String(id).trim().toLowerCase()));
  const now = input.now ?? Date.now();
  const selectedModels = input.selectedModels ?? {};
  const out: MainAgentCandidateView[] = [];
  for (const provider of input.providers ?? []) {
    if (!provider || typeof provider.id !== 'string' || !provider.id.trim()) continue;
    const providerId = provider.id.trim();
    if (isDeepSeekTarget(providerId)) continue;
    const models = Array.isArray(provider.models) ? provider.models : [];
    const requested = str(selectedModels[providerId]);
    const modelId = (requested && models.some((m) => m.id === requested) ? requested : '') || (models[0]?.id ? String(models[0].id) : '');
    let available = true;
    let reason: string | undefined;
    if (disabled.has(providerId.toLowerCase())) {
      available = false;
      reason = 'disabled';
    } else if (modelId && isDeepSeekTarget(`${providerId}:${modelId}`)) {
      available = false;
      reason = 'deepseek_forbidden';
    } else if (provider.configured !== true) {
      available = false;
      reason = 'not_configured';
    } else if (!modelId) {
      available = false;
      reason = 'no_models';
    } else {
      const cooldownKeys = [providerId, `${providerId}:${modelId}`];
      if (cooldownKeys.some((key) => isCooldownActive(input.cooldowns?.[key], now))) {
        available = false;
        reason = 'cooldown';
      }
    }
    out.push({
      providerId,
      modelId,
      providerLabel: str(provider.label) || providerId,
      driver: provider.driver,
      available,
      ...(reason ? { reason } : {}),
      isCurrentMain: input.currentProviderId === providerId && (!input.currentModelId || !modelId || input.currentModelId === modelId),
    });
  }
  return out.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    return a.providerId.localeCompare(b.providerId);
  });
}
function defaultEnvSoloActive(env: NodeJS.ProcessEnv | undefined): boolean {
  const source = env ?? {};
  if (['1', 'true'].includes(str(source.AGY_SOLO).toLowerCase())) return true;
  const depth = Number(str(source.AGY_DELEGATION_DEPTH));
  return Number.isFinite(depth) && depth >= 1;
}
export function buildMainAgentView(input: { state: HubState; providers: VisibleProviderSummary[]; env?: NodeJS.ProcessEnv; now?: number }): MainAgentPublicSnapshot {
  const now = input.now ?? Date.now();
  const fallback = deriveDefaultMainAgentState(input.state);
  const normalizedMainState = normalizeMainAgentState(input.state.mainAgent, fallback) ?? fallback;
  const architecturePolicy = resolveArchitecturePolicy(input.state.architecture);
  const mainState =
    architecturePolicy.dispatchOnly && normalizedMainState.operatingMode !== 'packet_only'
      ? { ...normalizedMainState, operatingMode: 'packet_only' as const }
      : normalizedMainState;
  const architectureMode = architecturePolicy.mode;
  const selectedModels = collectMainAgentSelectedModels(input.state);
  const candidates = listMainAgentCandidates({
    providers: input.providers,
    disabledProviders: input.state.disabledProviders,
    cooldowns: input.state.cooldowns,
    selectedModels,
    currentProviderId: mainState.active.providerId,
    currentModelId: mainState.active.modelId,
    now,
  });
  return {
    state: mainState,
    activeOwner: mainAgentOwnerKey(mainState.active),
    candidates,
    soloGuard: {
      active: architectureMode === 'solo' || defaultEnvSoloActive(input.env),
      architectureMode,
    },
    contractVersion: CONTRACT_VERSION,
    updatedAt: new Date(mainState.lastHandoffAt ?? mainState.active.updatedAt ?? mainState.standby?.parkedAt ?? 0).toISOString(),
  };
}
/**
 * Re-evaluate permissions during handoff. Never escalates permissions; bypassPermissions
 * must be explicitly re-authorized and is otherwise downgraded to acceptEdits.
 */
export function evaluateMainAgentPermissions(input: EvaluateMainAgentPermissionInput): EvaluateMainAgentPermissionResult {
  const current = input.current ? normalizePermissions(input.current) : createDefaultMainAgentPermissions();
  const baseline = normalizePathList([...current.grantedPaths, ...(input.baselinePaths ?? [])]);
  const requested = input.requested ?? undefined;
  let nextMode: WorkbuddyPermissionMode = current.mode;
  let downgradedBypass = false;
  let bypassReauthorized = false;
  if (current.mode === 'bypassPermissions' && input.reauthorizeBypass !== true) {
    nextMode = 'acceptEdits';
    downgradedBypass = true;
  }
  if (requested && requested.mode !== undefined) {
    if (!isPermissionMode(requested.mode)) {
      throw new ContractViolationError('INVALID_PERMISSION_MODE', `Unknown permission mode: ${String(requested.mode)}`, 400);
    }
    if (requested.mode === 'bypassPermissions') {
      if (current.mode !== 'bypassPermissions') {
        throw new ContractViolationError('PERMISSION_ESCALATION_FORBIDDEN', `Handoff cannot escalate permission mode from ${current.mode} to bypassPermissions.`, 403);
      }
      if (input.reauthorizeBypass !== true) {
        throw new ContractViolationError('BYPASS_REQUIRES_EXPLICIT_GRANT', 'bypassPermissions requires explicit re-authorization during handoff.', 403);
      }
      nextMode = 'bypassPermissions';
      bypassReauthorized = true;
    } else {
      const requestedLevel = PERMISSION_LEVEL[requested.mode];
      const originalLevel = PERMISSION_LEVEL[current.mode];
      if (requestedLevel > originalLevel) {
        throw new ContractViolationError('PERMISSION_ESCALATION_FORBIDDEN', `Handoff cannot escalate permission mode from ${current.mode} to ${requested.mode}.`, 403);
      }
      nextMode = requested.mode;
    }
  } else if (nextMode === 'bypassPermissions') {
    bypassReauthorized = true;
  }
  let nextPaths = baseline;
  if (Array.isArray(requested?.grantedPaths)) {
    const requestedPaths = normalizePathList(requested.grantedPaths);
    const outside = requestedPaths.filter((p) => !pathCoveredBy(p, baseline));
    if (outside.length > 0) {
      throw new ContractViolationError('PERMISSION_ESCALATION_FORBIDDEN', 'Handoff cannot grant new paths outside the existing permission set.', 403, { outside });
    }
    nextPaths = requestedPaths;
  }
  return {
    permissions: {
      mode: nextMode,
      grantedPaths: nextPaths,
      bypassReauthorized: nextMode === 'bypassPermissions' && bypassReauthorized,
    },
    downgradedBypass,
    bypassReauthorized,
  };
}
/** Flexible parser for HTTP/IPC takeover payloads (nested target/sessionSnapshot or flat aliases). */
export function parseMainAgentTakeoverRequest(raw: unknown): MainAgentTakeoverRequest {
  if (!isRecord(raw)) {
    throw new ContractViolationError('INVALID_MAIN_AGENT_TAKEOVER_PAYLOAD', 'Main-agent takeover payload must be an object.', 400);
  }
  const actionRaw = str(raw.action).toLowerCase();
  let action: 'promote' | 'switch' = 'promote';
  if (actionRaw === 'switch' || actionRaw === 'switch_main') action = 'switch';
  else if (actionRaw === '' || actionRaw === 'promote' || actionRaw === 'takeover') action = 'promote';
  else {
    throw new ContractViolationError('INVALID_MAIN_AGENT_ACTION', `Unsupported main-agent action: ${actionRaw}`, 400);
  }
  const targetRaw = raw.target ?? raw.to ?? raw.candidate;
  const targetObj: Record<string, unknown> = typeof targetRaw === 'string' ? { providerId: targetRaw } : isRecord(targetRaw) ? targetRaw : raw;
  const sessionRaw = isRecord(raw.sessionSnapshot) ? raw.sessionSnapshot : {};
  const providerId = str(targetObj.providerId) || str(raw.providerId) || str(raw.toProviderId) || str(sessionRaw.providerId);
  const modelId = str(targetObj.modelId) || str(raw.modelId) || str(raw.toModelId) || str(sessionRaw.modelId);
  const thinkingRaw = targetObj.thinkingLevel ?? raw.thinkingLevel ?? sessionRaw.thinkingLevel;
  const thinkingLevel = isThinkingLevel(thinkingRaw) ? thinkingRaw : undefined;
  const promptRaw = targetObj.prompt ?? raw.prompt ?? sessionRaw.prompt;
  const prompt = typeof promptRaw === 'string' ? promptRaw : '';
  const sessionId = str(targetObj.sessionId) || str(raw.sessionId) || str(sessionRaw.sessionId);
  const cwd = normalizeMainAgentPath(targetObj.cwd) || normalizeMainAgentPath(raw.cwd) || normalizeMainAgentPath(sessionRaw.cwd);
  const permissionsRaw = isRecord(raw.permissions) ? raw.permissions : {};
  const requestedMode = typeof permissionsRaw.mode === 'string' ? permissionsRaw.mode : typeof raw.permissionMode === 'string' ? raw.permissionMode : undefined;
  const requestedPathRaw = permissionsRaw.grantedPaths !== undefined ? permissionsRaw.grantedPaths : raw.grantedPaths;
  const requestedPaths = Array.isArray(requestedPathRaw) ? requestedPathRaw.filter((p): p is string => typeof p === 'string') : undefined;
  const reauthorizeBypass = raw.reauthorizeBypass === true || raw.allowBypassReauth === true || raw.reauthorizeBypassPermissions === true;
  const compactedSummary = typeof raw.compactedSummary === 'string' ? raw.compactedSummary : typeof raw.summary === 'string' ? raw.summary : '';
  const decisions = Array.isArray(raw.decisions) ? raw.decisions.filter((d): d is string => typeof d === 'string') : [];
  const maxReturnTokens = typeof raw.maxReturnTokens === 'number' && Number.isFinite(raw.maxReturnTokens) ? raw.maxReturnTokens : undefined;
  const sessionSnapshot: Partial<SubagentCheckpoint> = {
    providerId: str(sessionRaw.providerId) || providerId,
    modelId: str(sessionRaw.modelId) || modelId,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(prompt ? { prompt } : {}),
    ...(cwd ? { cwd } : {}),
  };
  return {
    action,
    target: {
      providerId,
      ...(modelId ? { modelId } : {}),
      ...(str(targetObj.label) ? { label: str(targetObj.label) } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(prompt ? { prompt } : {}),
      ...(cwd ? { cwd } : {}),
    },
    ...(requestedMode !== undefined || requestedPaths !== undefined
      ? {
          permissions: {
            ...(requestedMode !== undefined ? { mode: requestedMode } : {}),
            ...(requestedPaths !== undefined ? { grantedPaths: requestedPaths } : {}),
          },
        }
      : {}),
    reauthorizeBypass,
    compactedSummary,
    decisions,
    ...(maxReturnTokens !== undefined ? { maxReturnTokens } : {}),
    sessionSnapshot,
  };
}
function collectOpenTasksFromState(current: MainAgentState, taskSnapshots: TaskSnapshot[] | undefined, existingBindings: MainAgentTaskBinding[]): MainAgentTaskBinding[] {
  const byId = new Map<string, MainAgentTaskBinding>();
  for (const binding of existingBindings) {
    if (binding.taskId) byId.set(binding.taskId, { ...binding });
  }
  for (const existing of current.openTasks) {
    if (existing.taskId && !byId.has(existing.taskId)) byId.set(existing.taskId, { ...existing });
  }
  for (const snapshot of taskSnapshots ?? []) {
    if (!snapshot || typeof snapshot.taskId !== 'string' || !snapshot.taskId) continue;
    if (snapshot.status !== 'queued' && snapshot.status !== 'running') continue;
    const prior = byId.get(snapshot.taskId);
    const updatedAt = Date.parse(snapshot.updatedAt);
    const binding: MainAgentTaskBinding = {
      taskId: snapshot.taskId,
      ...(prior?.packetId ? { packetId: prior.packetId } : {}),
      ...(prior?.title ? { title: prior.title } : {}),
      status: snapshot.status,
      ...(snapshot.provider ? { providerId: snapshot.provider } : {}),
      ...(snapshot.model ? { modelId: snapshot.model } : {}),
      ...(snapshot.sessionId ? { sessionId: snapshot.sessionId } : {}),
      ...(snapshot.cwd ? { writeDomain: normalizeMainAgentPath(snapshot.cwd) } : prior?.writeDomain ? { writeDomain: prior.writeDomain } : {}),
      ...(snapshot.tool ? { tool: snapshot.tool } : {}),
      ...(snapshot.tier ? { tier: snapshot.tier } : {}),
      ...(Number.isFinite(updatedAt) ? { updatedAt: Math.floor(updatedAt) } : {}),
    };
    byId.set(snapshot.taskId, binding);
  }
  return [...byId.values()].slice(0, MAX_OPEN_TASKS);
}
function collectAndTransferWriteDomains(
  current: MainAgentState,
  openTasks: MainAgentTaskBinding[],
  targetCwd: string,
  oldOwner: string,
  newOwner: string,
  now: number,
): { leases: MainAgentWriteDomainLease[]; transitions: MainAgentLockTransition[] } {
  const map = new Map<string, MainAgentWriteDomainLease>();
  const addLease = (cwdRaw: string, lockOwner: string, state: MainAgentWriteDomainLease['state']): void => {
    const cwd = normalizeMainAgentPath(cwdRaw);
    if (!cwd) return;
    const key = pathCompareKey(cwd);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, { cwd, lockOwner, state });
    }
  };
  for (const lease of current.writeDomains) {
    addLease(lease.cwd, lease.lockOwner, lease.state);
  }
  for (const task of openTasks) {
    if (task.writeDomain) addLease(task.writeDomain, oldOwner, 'held');
  }
  if (targetCwd) addLease(targetCwd, oldOwner, 'held');
  if (map.size === 0) return { leases: [], transitions: [] };
  for (const lease of map.values()) {
    if (lease.state === 'held' && lease.lockOwner !== oldOwner) {
      throw new ContractViolationError('WRITE_DOMAIN_LOCK_CONFLICT', `Write domain ${lease.cwd} is held by another lock owner (${lease.lockOwner}).`, 409, {
        cwd: lease.cwd,
        lockOwner: lease.lockOwner,
        expectedOwner: oldOwner,
      });
    }
  }
  const leases: MainAgentWriteDomainLease[] = [];
  const transitions: MainAgentLockTransition[] = [];
  for (const lease of map.values()) {
    // Explicit freeze -> release -> reacquire; old owner never retains a held lease.
    const fromOwner = lease.lockOwner;
    leases.push({
      cwd: lease.cwd,
      lockOwner: newOwner,
      state: 'held',
      previousOwner: fromOwner,
      transferredAt: now,
    });
    transitions.push({
      cwd: lease.cwd,
      fromOwner,
      toOwner: newOwner,
      steps: ['freeze', 'release', 'reacquire'],
    });
  }
  return { leases: leases.slice(0, MAX_WRITE_DOMAINS), transitions: transitions.slice(0, MAX_WRITE_DOMAINS) };
}
/**
 * Promote any available subagent to unified MainAgent role with lossless continuity:
 * task IDs/packet IDs, session snapshot, non-escalated permissions, and write-domain
 * lock ownership transfer. Solo/DeepSeek guards are re-evaluated on every handoff.
 */
export function planMainAgentTakeover(input: MainAgentTakeoverInput): MainAgentTakeoverResult {
  const now = input.now ?? Date.now();
  const request = input.request;
  const architectureMode: AgentArchitectureMode = input.architectureMode ?? 'demiurge';
  const providerId = str(request.target.providerId);
  if (!providerId) {
    throw new ContractViolationError('INVALID_MAIN_AGENT_TARGET', 'providerId is required for main-agent takeover.', 400);
  }
  const requestedModel = str(request.target.modelId);
  if (isDeepSeekTarget(providerId) || (requestedModel && isDeepSeekTarget(`${providerId}:${requestedModel}`))) {
    throw new ContractViolationError('DEEPSEEK_SUBAGENT_FORBIDDEN', `DeepSeek target cannot be promoted through a subagent handoff: ${providerId}`, 422);
  }
  const provider = (input.providers ?? []).find((p) => p.id === providerId);
  if (!provider) {
    throw new ContractViolationError('MAIN_AGENT_TARGET_UNAVAILABLE', `Provider "${providerId}" is not an available subagent.`, 422, { providerId, reason: 'not_found' });
  }
  const selectedModels = input.selectedModels ?? {};
  const candidates = listMainAgentCandidates({
    providers: input.providers,
    disabledProviders: input.disabledProviders,
    cooldowns: input.cooldowns,
    selectedModels,
    currentProviderId: input.current.active.providerId,
    currentModelId: input.current.active.modelId,
    now,
  });
  const candidate = candidates.find((c) => c.providerId === providerId);
  if (!candidate) {
    throw new ContractViolationError('DEEPSEEK_SUBAGENT_FORBIDDEN', `Provider "${providerId}" is excluded from the subagent pool.`, 422);
  }
  if (!candidate.available) {
    const code = candidate.reason === 'deepseek_forbidden' ? 'DEEPSEEK_SUBAGENT_FORBIDDEN' : 'MAIN_AGENT_TARGET_UNAVAILABLE';
    throw new ContractViolationError(code, `Provider "${providerId}" is unavailable for takeover (${candidate.reason ?? 'unavailable'}).`, 422, {
      providerId,
      reason: candidate.reason ?? 'unavailable',
    });
  }
  const models = Array.isArray(provider.models) ? provider.models : [];
  if (requestedModel && !models.some((m) => m.id === requestedModel)) {
    throw new ContractViolationError('MAIN_AGENT_TARGET_MODEL_UNAVAILABLE', `Model "${requestedModel}" is not configured for provider "${providerId}".`, 422, {
      providerId,
      modelId: requestedModel,
    });
  }
  const modelId = requestedModel || candidate.modelId || (models[0]?.id ? String(models[0].id) : '');
  if (!modelId) {
    throw new ContractViolationError('MAIN_AGENT_TARGET_UNAVAILABLE', `Provider "${providerId}" has no available model for takeover.`, 422, { providerId, reason: 'no_models' });
  }
  if (isDeepSeekTarget(`${providerId}:${modelId}`)) {
    throw new ContractViolationError('DEEPSEEK_SUBAGENT_FORBIDDEN', `DeepSeek target cannot be promoted through a subagent handoff: ${providerId}:${modelId}`, 422);
  }
  if ([providerId, `${providerId}:${modelId}`].some((key) => isCooldownActive(input.cooldowns?.[key], now))) {
    throw new ContractViolationError('MAIN_AGENT_TARGET_UNAVAILABLE', `Provider "${providerId}" is cooling down and cannot take over now.`, 422, {
      providerId,
      reason: 'cooldown',
    });
  }
  const current = normalizeMainAgentState(input.current) ?? input.current;
  const oldOwner = mainAgentOwnerKey(current.active);
  const newOwner = mainAgentOwnerKey({ providerId, modelId });
  const openTasks = collectOpenTasksFromState(current, input.tasks, current.openTasks);
  const targetCwd = normalizeMainAgentPath(request.target.cwd);
  const { leases, transitions } = collectAndTransferWriteDomains(current, openTasks, targetCwd, oldOwner, newOwner, now);
  const dirs = [...leases.map((l) => l.cwd), ...openTasks.map((t) => t.writeDomain ?? '').filter(Boolean), ...(targetCwd ? [targetCwd] : [])];
  const soloActive = architectureMode === 'solo' || isSoloModeActive({ env: input.env ?? process.env, dirs });
  const previousMainForbiddenAsSubagent = isDeepSeekTarget(current.active.providerId) || isDeepSeekTarget(`${current.active.providerId}:${current.active.modelId}`);
  const baselinePaths = [...leases.map((l) => l.cwd), ...openTasks.map((t) => t.writeDomain ?? '').filter(Boolean), ...(targetCwd ? [targetCwd] : [])];
  const permissionResult = evaluateMainAgentPermissions({
    current: current.permissions,
    requested: request.permissions,
    baselinePaths,
    reauthorizeBypass: request.reauthorizeBypass === true,
  });
  const maxReturnTokens = normalizeMainAgentMaxTokens(request.maxReturnTokens, current.maxReturnTokens);
  const matchingTask = [...openTasks].reverse().find((t) => t.providerId === providerId);
  const sessionId =
    str(request.target.sessionId) ||
    str(request.sessionSnapshot?.sessionId) ||
    (matchingTask?.sessionId ?? '') ||
    (current.active.providerId === providerId ? (current.active.sessionId ?? '') : '');
  const sessionCwd = targetCwd || normalizeMainAgentPath(request.sessionSnapshot?.cwd) || (matchingTask?.writeDomain ?? '') || (leases[0]?.cwd ?? '');
  const thinkingLevel =
    request.target.thinkingLevel ??
    (isThinkingLevel(request.sessionSnapshot?.thinkingLevel) ? request.sessionSnapshot?.thinkingLevel : undefined) ??
    (current.active.providerId === providerId ? current.active.thinkingLevel : undefined);
  const providerLabel = str(request.target.label) || str(provider.label) || providerId;
  const fallbackCheckpoint: SubagentCheckpoint = {
    providerId,
    modelId,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(sessionCwd ? { cwd: sessionCwd } : {}),
    savedAt: now,
  };
  const sessionSnapshot = normalizeCheckpoint(
    {
      ...(request.sessionSnapshot ?? {}),
      providerId,
      modelId,
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(request.target.prompt ? { prompt: request.target.prompt } : {}),
      ...(sessionCwd ? { cwd: sessionCwd } : {}),
      savedAt: now,
    },
    fallbackCheckpoint,
  );
  const nextIdentity: MainAgentIdentity = {
    role: 'main',
    providerId,
    modelId,
    label: redactAgentText(providerLabel).slice(0, 160),
    driver: provider.driver,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(sessionCwd ? { cwd: sessionCwd } : {}),
    updatedAt: now,
  };
  const standby: MainAgentStandby = {
    identity: {
      ...current.active,
      role: 'standby',
      updatedAt: now,
    },
    dispatchableAsSubagent: !previousMainForbiddenAsSubagent,
    parkedAt: now,
  };
  const rawSummary = [current.compactedSummary, request.compactedSummary].filter((part) => typeof part === 'string' && part.trim()).join('\n\n');
  const compactedSummary = boundedSummary(rawSummary, maxReturnTokens);
  const compactedTokens = estimateTokens(compactedSummary);
  const decisions = normalizeDecisions([...current.decisions, ...request.decisions]);
  const handoffId = `handoff-${now.toString(36)}-${providerId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const activeCooldowns = Object.entries(input.cooldowns ?? {})
    .filter(([, entry]) => isCooldownActive(entry, now))
    .map(([key]) => key)
    .sort();
  const deepseekGuard = {
    passed: true,
    previousMainForbiddenAsSubagent,
    targetForbidden: false,
  };
  const soloGuard = { active: soloActive, architectureMode };
  const handoff: MainAgentHandoffPackage = {
    handoffId,
    action: request.action,
    fromRole: 'subagent',
    toRole: 'main',
    from: { ...current.active },
    to: nextIdentity,
    previousMain: standby,
    sessionSnapshot,
    openPackets: openTasks.map((task) => ({ ...task })),
    decisions: [...decisions],
    writeDomains: leases.map((lease) => ({ ...lease })),
    lockTransitions: transitions.map((transition) => ({
      ...transition,
      steps: [...transition.steps] as ['freeze', 'release', 'reacquire'],
    })),
    permissions: {
      mode: permissionResult.permissions.mode,
      grantedPaths: [...permissionResult.permissions.grantedPaths],
      bypassReauthorized: permissionResult.permissions.bypassReauthorized,
    },
    quotaContext: { cooldowns: activeCooldowns },
    compactedSummary,
    compactedTokens,
    contractVersion: CONTRACT_VERSION,
    soloGuard,
    deepseekGuard,
  };
  const summaryRecord: MainAgentHandoffSummary = {
    handoffId,
    action: request.action,
    fromProviderId: current.active.providerId,
    fromModelId: current.active.modelId,
    toProviderId: providerId,
    toModelId: modelId,
    ...(sessionId ? { sessionId } : {}),
    openTaskIds: openTasks.map((task) => task.taskId),
    writeDomains: leases.map((lease) => lease.cwd),
    permissionMode: permissionResult.permissions.mode,
    soloGuardActive: soloActive,
    deepseekGuardPassed: true,
    compactedTokens,
    createdAt: now,
  };
  const nextState: MainAgentState = {
    version: MAIN_AGENT_STATE_VERSION,
    operatingMode: normalizeMainAgentOperatingMode(current.operatingMode) ?? 'direct',
    active: nextIdentity,
    standby,
    sessionSnapshot,
    openTasks: openTasks.map((task) => ({ ...task })),
    decisions,
    writeDomains: leases.map((lease) => ({ ...lease })),
    permissions: {
      mode: permissionResult.permissions.mode,
      grantedPaths: [...permissionResult.permissions.grantedPaths],
      bypassReauthorized: permissionResult.permissions.bypassReauthorized,
    },
    compactedSummary,
    compactedTokens,
    maxReturnTokens,
    handoffCount: Math.max(0, finiteInt(current.handoffCount, 0)) + 1,
    lastHandoffAt: now,
    lastHandoff: summaryRecord,
  };
  return { nextState, handoff };
}
/** Re-assert Solo/DeepSeek dispatch guards with MainAgent write-domain context. */
export function assertMainAgentPacketDispatchAllowed(
  packet: TaskPacket,
  ctx: {
    env?: NodeJS.ProcessEnv;
    dirs?: string[];
    lockedTarget?: string | null;
    mainModel?: string;
    architectureMode?: AgentArchitectureMode | string | null;
    architectureState?: ArchitectureState | null;
    soloMode?: boolean;
    mainAgentState?: MainAgentState;
  } = {},
): void {
  const dirs = [packet.writeDomain, ...(ctx.dirs ?? []), ...(ctx.mainAgentState?.writeDomains ?? []).map((lease) => lease.cwd)].filter(
    (dir): dir is string => typeof dir === 'string' && !!dir,
  );
  assertDispatchAllowed(packet, {
    env: ctx.env ?? process.env,
    dirs,
    lockedTarget: ctx.lockedTarget,
    mainModel: ctx.mainModel,
    architectureMode: ctx.architectureMode,
    architectureState: ctx.architectureState,
    soloMode: ctx.soloMode,
  });
}
/** Build the bounded, sanitized packet-only return handed back to the Main Agent. */
export function buildMainAgentCompactReturn(input: {
  report: SubagentReport;
  acceptance?: { accepted: boolean; reasons: string[] };
  maxTokens?: number;
  rawText?: string;
  decisions?: string[];
  blind?: boolean;
}): MainAgentCompactReturn {
  const maxTokens = normalizeMainAgentMaxTokens(input.maxTokens, DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS);
  const report = input.report;
  const rawSummary = typeof report?.summary === 'string' && report.summary.trim() ? report.summary : typeof input.rawText === 'string' ? input.rawText : '';
  const artifacts: ArtifactRef[] = Array.isArray(report?.artifacts)
    ? report.artifacts
        .filter((ref) => isRecord(ref))
        .map((ref) => ({
          kind: ref.kind,
          path: String(ref.path ?? ''),
          sha256: String(ref.sha256 ?? ''),
          bytes: Number.isFinite(Number(ref.bytes)) ? Math.max(0, Math.floor(Number(ref.bytes))) : 0,
          offloaded: ref.offloaded === true,
        }))
    : [];
  const changedPaths = Array.isArray(report?.changedPaths) ? report.changedPaths.filter((p): p is string => typeof p === 'string' && !!p.trim()).slice(0, 100) : [];
  const failure = report?.failure
    ? {
        code: String(report.failure.code ?? 'unknown'),
        kind: report.failure.kind,
        terminal: report.failure.terminal === true,
        retryable: report.failure.retryable === true,
      }
    : undefined;
  const accepted = input.acceptance?.accepted === true;
  const reasons = (input.acceptance?.reasons ?? []).map((r) => redactAgentText(r).slice(0, 240));
  const blind = input.blind === true;
  const manifestSummary =
    `[manifests-only] packet=${String(report?.packetId ?? '')} task=${String(report?.taskId ?? '')} ` +
    `status=${report?.status ?? 'failed'} accepted=${accepted} changedPaths=${changedPaths.length} artifacts=${artifacts.length}`;
  const summary = boundedSummary(blind ? manifestSummary : rawSummary, maxTokens);
  const tokenEstimate = estimateTokens(summary);
  let nextAction: MainAgentCompactReturn['nextAction'] = 'done';
  if (failure?.terminal) nextAction = 'escalate';
  else if (report?.status === 'failed' || !accepted) nextAction = failure?.retryable === false ? 'escalate' : 'retry';
  else if (report?.status === 'needs_input') nextAction = 'continue';
  const decisions = input.decisions ? normalizeDecisions(input.decisions) : undefined;
  return {
    mode: 'packet_only',
    contractVersion: CONTRACT_VERSION,
    packetId: String(report?.packetId ?? ''),
    taskId: String(report?.taskId ?? ''),
    ...(typeof report?.sessionId === 'string' && report.sessionId ? { sessionId: report.sessionId } : {}),
    status: report?.status ?? 'failed',
    accepted,
    reasons,
    summary,
    tokenEstimate,
    maxTokens,
    truncated: blind ? false : rawSummary.length > summary.length,
    changedPaths,
    diffHash: String(report?.diffHash ?? ''),
    artifacts,
    tokens: {
      input: Math.max(0, finiteInt(report?.tokens?.input, 0)),
      output: Math.max(0, finiteInt(report?.tokens?.output, 0)),
      ...(typeof report?.tokens?.cached === 'number' ? { cached: Math.max(0, finiteInt(report.tokens.cached, 0)) } : {}),
    },
    ...(failure ? { failure } : {}),
    nextAction,
    ...(decisions && decisions.length > 0 ? { decisions } : {}),
  };
}

