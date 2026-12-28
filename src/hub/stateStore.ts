/**
 * Hub persistent state + runtime discovery file (Contract v1 §1, §3).
 * Node stdlib only; no Electron imports.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  createAutoTuneId,
  normalizeAgentAutoTuneState,
  validateAutoTuneChanges,
} from './autoTune';
import {
  acknowledgeProviderAlerts as ackProviderAlertsMap,
  classifyProviderFailure,
  evaluateProviderPreflight,
  isBusyOccupancyError,
  markProviderAvailable as clearProviderUnavailableMap,
  markProviderUnavailable as recordProviderUnavailableMap,
  normalizeProviderKey,
  wasProviderRecentlyHealthy,
} from './providerAvailability';
import type {
  AgentAutoTuneMode,
  AgentAutoTuneState,
  AutoTuneChanges,
  AutoTuneProposal,
  AutoTuneSnapshot,
} from './types';
import {
  addProviderToConfigFile,
  createDefaultProvidersConfig,
  createDefaultTiersConfig,
  deleteProviderFromConfigFile,
  ensureHubConfigFiles,
  getVisibleProviders,
  HubConfigError,
  loadHubConfigs,
  updateProviderConfigInFile,
  watchHubConfigs,
  type AddProviderInput,
  type CustomModelLike,
  type DeleteProviderOptions,
  type ResolveDeps,
  type UpdateProviderConfigInput,
} from './config';
import {
  DEFAULT_LOCAL_MODEL_IDLE_CONFIG,
  normalizeLocalModelIdleConfig,
  type LocalModelIdleConfig,
  type LocalModelLifecyclePublicSnapshot,
} from './localModelLifecycle';
import {
  DEFAULT_WEB_ACCESS_CONFIG,
  normalizeWebAccessConfig,
  type WebAccessConfig,
} from './webTools';
import type {
  AgentArchitectureMode,
  ArchitectureState,
  CapsuleMetricId,
  CooldownEntry,
  CustomArchitectureRule,
  HubFlashEvent,
  HubPublicSnapshot,
  HubRuntimeInfo,
  HubState,
  MainAgentPublicSnapshot,
  MainAgentState,
  PeerReviewPolicy,
  ProviderConfig,
  ProviderPriorityConfig,
  ProviderQuotaSnapshot,
  ProvidersConfigFile,
  SessionOverrideSettings,
  SessionRoutingPatch,
  SessionSettingsPatch,
  SubagentDefaultPolicy,
  SubagentDefaultStrategy,
  SubagentOverridePolicy,
  TaskSnapshot,
  ThinkingLevel,
  TiersConfigFile,
  VisibleProviderSummary,
  WorkbuddySourceId,
  WorkbuddySourcePublicSnapshot,
  WorkbuddySourceState,
} from './types';
import {
  createDefaultCustomArchitectureRule,
  createDefaultPeerReviewPolicy,
  FRESH_INSTALL_ARCHITECTURE_MODE,
  isStrictRestrictionsAllowedMode,
  MAX_SESSION_SETTINGS_ENTRIES,
  SESSION_SETTINGS_TTL_MS,
  normalizeAgentArchitectureMode,
  normalizeArchitectureState,
  normalizeAutoLevelState,
  normalizeCustomArchitectureRule,
  normalizePeerReviewPolicy,
  normalizeSessionId,
  resolveEffectiveStateForSession,
  PEER_REVIEW_ON_EXHAUSTED,
  PEER_REVIEW_STRATEGIES,
  normalizeWorkbuddyEdition,
  validateRoutingTargetInput,
  type AutoArchitectureLevel,
  type AutoLevelState,
  type RoutingTargetParseResult,
} from './types';
import { normalizeWorkbuddyPermissionMode } from './drivers/cliSubagent';
import {
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  editionForSourceId,
  getWorkbuddyProfileDir,
  isWorkbuddyAuthLoggedIn,
  labelForWorkbuddySource,
  migrateLegacyWorkbuddyStateFiles,
  normalizeWorkbuddyAuthInfo,
  normalizeWorkbuddySourceId,
} from './workbuddyProfiles';
import {
  DEFAULT_RESET_TIMEZONE_CN,
  DEFAULT_RESET_TIMEZONE_INTL,
  normalizeResetTimezone,
} from './timezone';
import {
  createDefaultCompactionConfig,
  normalizeCompactionConfig,
  sanitizeHistoryLogLine,
  sanitizeZeroBodyPayload,
  type ContextCompactionConfig,
} from './contextCompactor';
import { DEFAULT_COMPACT_RETURN_MAX_TOKENS, estimateTokens } from './contextCompactor';
import { sanitizeTaskForStorage } from './taskMetadata';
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
} from './contractV1';
import { WORKBUDDY_PERMISSION_MODES } from './types';
import type {
  MainAgentCandidateView,
  MainAgentHandoffSummary,
  MainAgentIdentity,
  MainAgentOperatingMode,
  MainAgentPermissions,
  MainAgentStandby,
  MainAgentTaskBinding,
  MainAgentWriteDomainLease,
  ProviderDriver,
  SubagentCheckpoint,
  WorkbuddyPermissionMode,
} from './types';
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
  MainAgentTakeoverTarget,
} from './mainAgent';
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
function isCooldownActive(entry: CooldownEntry | undefined, now: number): boolean {
  if (!entry) return false;
  const until = Date.parse(entry.until);
  if (Number.isFinite(until) && until > now) return true;
  return typeof entry.retryAfterSec === 'number' && entry.retryAfterSec > 0;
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

const MAX_TASKS = 50;
const MAX_LOGS_PER_TASK = 200;
const MAX_TASK_LOG_CHARS = 32_000;
/** Contract UI v3.4 §2.3 — maximum pinned favorite providers (excluding Hub keystone). */
export const MAX_PINNED_SLOTS = 8;

export interface HubStateStoreOptions {
  dataDir: string;
  now?: () => number;
  loadCustomModels?: () => CustomModelLike[];
  env?: NodeJS.ProcessEnv;
  cliReady?: boolean;
  /** Profile-aware CLI capability projection (Trae/Qoder binary readiness). */
  resolveAccountCliEnv?: ResolveDeps['resolveAccountCliEnv'];
  resolveCliBinary?: ResolveDeps['resolveCliBinary'];
  watch?: boolean;
  /** Contract UI v3.6 §1 — optional runtime compaction overrides. */
  compaction?: Partial<ContextCompactionConfig>;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function createDefaultWorkbuddySourceState(sourceId: WorkbuddySourceId): WorkbuddySourceState {
  const isIntl = sourceId === WORKBUDDY_SOURCE_INTL;
  return {
    enabled: true,
    edition: isIntl ? 'intl' : 'cn',
    selectedModel: 'workbuddy-default',
    allowAutoModelSwitch: true,
    autoSwitchScope: 'per_task',
    allowedAutoModels: ['workbuddy-default', 'workbuddy-fast', 'workbuddy-deep'],
    maxTurns: 15,
    creditFuseLimit: 0,
    officialCredits: null,
    activeTaskSpentCredits: 0,
    expiringSoon: [],
    quotaSource: 'unconfigured',
    lastSyncAt: null,
    resetTimezone: isIntl ? DEFAULT_RESET_TIMEZONE_INTL : DEFAULT_RESET_TIMEZONE_CN,
  };
}

function createDefaultState(now: number): HubState {
  const cnState = createDefaultWorkbuddySourceState(WORKBUDDY_SOURCE_CN);
  const intlState = createDefaultWorkbuddySourceState(WORKBUDDY_SOURCE_INTL);
  return {
    version: 1,
    updatedAt: iso(now),
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
    workbuddy: cnState,
    workbuddySources: {
      [WORKBUDDY_SOURCE_CN]: cnState,
      [WORKBUDDY_SOURCE_INTL]: intlState,
    },
    workbuddyActiveSource: WORKBUDDY_SOURCE_CN,
    providerSettings: {},
    cooldowns: {},
    quotas: {},
    tasks: [],
    ui: { pinnedSlots: ['deepseek'] },
    subagentOverrides: {},
    disabledProviders: [],
    providerPriority: { enabled: false, order: [] },
    architecture: { mode: FRESH_INSTALL_ARCHITECTURE_MODE },
    peerReview: createDefaultPeerReviewPolicy(),
    localModelLifecycle: { ...DEFAULT_LOCAL_MODEL_IDLE_CONFIG },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const CAPSULE_METRIC_IDS: ReadonlySet<CapsuleMetricId> = new Set([
  'auto',
  'rate',
  'quota',
  'today_tokens',
  'today_cost',
  'checkin',
]);

function normalizeCapsuleMetric(value: unknown): CapsuleMetricId {
  return typeof value === 'string' && CAPSULE_METRIC_IDS.has(value as CapsuleMetricId)
    ? (value as CapsuleMetricId)
    : 'auto';
}

function throwStateError(code: string, message: string, hint?: string): never {
  const error = new Error(message) as Error & { code?: string; hint?: string };
  error.code = code;
  if (hint) error.hint = hint;
  throw error;
}

function validateCustomArchitectureRulePatch(raw: unknown): Record<string, unknown> {
  if (!isObject(raw)) {
    throwStateError('invalid_custom_rule', 'customRule must be an object', 'Provide a structured CustomArchitectureRule object.');
  }
  const out: Record<string, unknown> = {};
  if (raw.version !== undefined && raw.version !== 1) {
    throwStateError('invalid_custom_rule_version', 'customRule.version must be 1');
  }
  for (const key of ['allowSubagents', 'allowDagOrchestrator', 'blindMainAgent'] as const) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== 'boolean') {
      throwStateError('invalid_custom_rule', `customRule.${key} must be a boolean`);
    }
    out[key] = raw[key];
  }
  if (raw.maxSubagentTurns !== undefined) {
    if (raw.maxSubagentTurns === null) {
      out.maxSubagentTurns = null;
    } else if (typeof raw.maxSubagentTurns !== 'number' || !Number.isFinite(raw.maxSubagentTurns)) {
      throwStateError('invalid_custom_rule', 'customRule.maxSubagentTurns must be a finite number or null');
    } else {
      out.maxSubagentTurns = Math.min(100, Math.max(1, Math.round(raw.maxSubagentTurns)));
    }
  }
  if (raw.allowedTiers !== undefined) {
    if (raw.allowedTiers === null) {
      out.allowedTiers = null;
    } else if (
      !Array.isArray(raw.allowedTiers) ||
      raw.allowedTiers.some((entry) => typeof entry !== 'string')
    ) {
      throwStateError('invalid_custom_rule', 'customRule.allowedTiers must be an array of strings or null');
    } else {
      out.allowedTiers = raw.allowedTiers;
    }
  }
  if (raw.customPromptSnippet !== undefined) {
    if (raw.customPromptSnippet === null) {
      out.customPromptSnippet = null;
    } else if (typeof raw.customPromptSnippet !== 'string') {
      throwStateError('invalid_custom_rule', 'customRule.customPromptSnippet must be a string or null');
    } else {
      out.customPromptSnippet = raw.customPromptSnippet;
    }
  }
  return out;
}

function validatePeerReviewPatch(raw: unknown): Partial<PeerReviewPolicy> {
  if (!isObject(raw)) {
    throwStateError('invalid_peer_review_policy', 'peerReview patch must be an object');
  }
  const out: Partial<PeerReviewPolicy> = {};
  let touched = false;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      throwStateError('invalid_peer_review_policy', 'peerReview.enabled must be a boolean');
    }
    out.enabled = raw.enabled;
    touched = true;
  }
  if (raw.maxRounds !== undefined) {
    if (typeof raw.maxRounds !== 'number' || !Number.isFinite(raw.maxRounds)) {
      throwStateError('invalid_peer_review_policy', 'peerReview.maxRounds must be a finite number (1 or 2)');
    }
    const rounded = Math.min(2, Math.max(1, Math.round(raw.maxRounds)));
    out.maxRounds = rounded === 2 ? 2 : 1;
    touched = true;
  }
  if (raw.reviewerStrategy !== undefined) {
    if (
      typeof raw.reviewerStrategy !== 'string' ||
      !(PEER_REVIEW_STRATEGIES as readonly string[]).includes(raw.reviewerStrategy)
    ) {
      throwStateError(
        'invalid_peer_review_policy',
        `peerReview.reviewerStrategy must be one of: ${PEER_REVIEW_STRATEGIES.join(', ')}`,
      );
    }
    out.reviewerStrategy = raw.reviewerStrategy as PeerReviewPolicy['reviewerStrategy'];
    touched = true;
  }
  if (raw.maxReviewCostUsd !== undefined) {
    if (typeof raw.maxReviewCostUsd !== 'number' || !Number.isFinite(raw.maxReviewCostUsd)) {
      throwStateError('invalid_peer_review_policy', 'peerReview.maxReviewCostUsd must be a finite number');
    }
    out.maxReviewCostUsd = Math.max(0, Math.min(1000, raw.maxReviewCostUsd));
    touched = true;
  }
  if (raw.stopOnPassOrNoDiff !== undefined) {
    if (typeof raw.stopOnPassOrNoDiff !== 'boolean') {
      throwStateError('invalid_peer_review_policy', 'peerReview.stopOnPassOrNoDiff must be a boolean');
    }
    out.stopOnPassOrNoDiff = raw.stopOnPassOrNoDiff;
    touched = true;
  }
  if (raw.onExhausted !== undefined) {
    if (
      typeof raw.onExhausted !== 'string' ||
      !(PEER_REVIEW_ON_EXHAUSTED as readonly string[]).includes(raw.onExhausted)
    ) {
      throwStateError(
        'invalid_peer_review_policy',
        `peerReview.onExhausted must be one of: ${PEER_REVIEW_ON_EXHAUSTED.join(', ')}`,
      );
    }
    out.onExhausted = raw.onExhausted as PeerReviewPolicy['onExhausted'];
    touched = true;
  }
  if (!touched) {
    throwStateError('peer_review_fields_required', 'Provide at least one peerReview field to update');
  }
  return out;
}

function clampPinned(slots: unknown): string[] {
  if (!Array.isArray(slots)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const slot of slots) {
    if (typeof slot !== 'string' || !slot || seen.has(slot)) continue;
    // The Subject Harness keystone (Overview) is always slot 1 and never counts toward favorites.
    if (slot === 'overview') continue;
    seen.add(slot);
    out.push(slot);
    if (out.length >= MAX_PINNED_SLOTS) break;
  }
  return out;
}

const SUBAGENT_OVERRIDE_MODES: ReadonlyArray<string> = [
  'inherit',
  'lock',
  'fixed',
  'free_then_cheap',
];
const SUBAGENT_DEFAULT_STRATEGIES: ReadonlyArray<string> = [
  'free_first',
  'free_then_cheap',
  'cheap_workhorse',
  'workbuddy_or_workhorse',
];

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return value === 'off' || value === 'low' || value === 'medium' || value === 'high';
}

function isSubagentDefaultStrategy(value: unknown): value is SubagentDefaultStrategy {
  return typeof value === 'string' && SUBAGENT_DEFAULT_STRATEGIES.includes(value);
}

/** Sanitize a persisted subagentOverrides map into a clean record. */
function sanitizeSubagentOverrides(raw: unknown): Record<string, SubagentOverridePolicy> {
  const out: Record<string, SubagentOverridePolicy> = {};
  if (!isObject(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key !== 'string' || !key || !isObject(value)) continue;
    const mode = value.mode;
    if (typeof mode !== 'string' || !SUBAGENT_OVERRIDE_MODES.includes(mode)) continue;
    const policy: SubagentOverridePolicy = { mode: mode as SubagentOverridePolicy['mode'] };
    if (typeof value.target === 'string') policy.target = value.target;
    if (isThinkingLevel(value.thinkingLevel)) policy.thinkingLevel = value.thinkingLevel;
    out[key] = policy;
  }
  return out;
}

/** Sanitize a persisted subagentDefaults map into a clean record. */
function sanitizeSubagentDefaults(raw: unknown): Record<string, SubagentDefaultPolicy> {
  const out: Record<string, SubagentDefaultPolicy> = {};
  if (!isObject(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key !== 'string' || !key || !isObject(value)) continue;
    if (!isSubagentDefaultStrategy(value.strategy)) continue;
    const policy: SubagentDefaultPolicy = { strategy: value.strategy };
    if (isThinkingLevel(value.thinkingLevel)) policy.thinkingLevel = value.thinkingLevel;
    out[key] = policy;
  }
  return out;
}

function sanitizeDisabledProviders(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) seen.add(item.trim());
  }
  return [...seen].sort();
}

const MAX_LOW_PRIVACY_PROVIDERS = 256;

function sanitizeLowPrivacyProviders(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (seen.size >= MAX_LOW_PRIVACY_PROVIDERS) break;
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 128 || /[\u0000-\u001f\u007f]/.test(trimmed)) continue;
    seen.add(trimmed);
  }
  return [...seen].sort();
}

const PROVIDER_PRIORITY_ALIAS_EXPANSIONS: Record<string, ReadonlyArray<string>> = {
  workbuddy: ['workbuddy-cn', 'workbuddy-intl'],
  workbuddy_cli: ['workbuddy-cn', 'workbuddy-intl'],
  'wb-cn': ['workbuddy-cn'],
  cn: ['workbuddy-cn'],
  'wb-intl': ['workbuddy-intl'],
  intl: ['workbuddy-intl'],
};

function sanitizeProviderPriorityOrder(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (value: string): void => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    out.push(value);
  };
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    const expanded = PROVIDER_PRIORITY_ALIAS_EXPANSIONS[lower];
    if (expanded) {
      for (const key of expanded) push(key);
    } else if (lower === 'workbuddy-cn' || lower === 'workbuddy-intl') {
      push(lower);
    } else {
      push(trimmed);
    }
  }
  return out;
}

function sanitizeProviderPriority(raw: unknown): ProviderPriorityConfig {
  if (!isObject(raw)) return { enabled: false, order: [] };
  return {
    enabled: raw.enabled === true,
    order: sanitizeProviderPriorityOrder(raw.order),
  };
}

function sanitizeWorkbuddySourceState(
  raw: unknown,
  defaults: WorkbuddySourceState,
  sourceId: WorkbuddySourceId,
): WorkbuddySourceState {
  const out: WorkbuddySourceState = {
    ...defaults,
    allowedAutoModels: [...defaults.allowedAutoModels],
    expiringSoon: defaults.expiringSoon.map((entry) => ({ ...entry })),
  };
  if (isObject(raw)) {
    for (const key of WORKBUDDY_SOURCE_STATE_KEYS) {
      if (raw[key] !== undefined) {
        (out as unknown as Record<string, unknown>)[key] = raw[key];
      }
    }
  }
  out.edition = normalizeWorkbuddyEdition(out.edition ?? defaults.edition);
  if (Array.isArray(out.allowedAutoModels)) {
    out.allowedAutoModels = out.allowedAutoModels.filter((m): m is string => typeof m === 'string');
  } else {
    out.allowedAutoModels = [...defaults.allowedAutoModels];
  }
  if (!Array.isArray(out.expiringSoon)) out.expiringSoon = [];
  out.resetTimezone = normalizeResetTimezone(
    out.resetTimezone,
    sourceId === WORKBUDDY_SOURCE_INTL ? DEFAULT_RESET_TIMEZONE_INTL : DEFAULT_RESET_TIMEZONE_CN,
  );
  const permissionMode = normalizeWorkbuddyPermissionMode(out.permissionMode);
  if (permissionMode) out.permissionMode = permissionMode;
  else delete out.permissionMode;
  // Contract P0 v1 §R3.3: legacy hub-state.json has no `auth`; preserve
  // legacy loggedIn and leave auth unset so index/httpRoutes can reconcile
  // strict local auth and persist it.
  const isLegacyWithoutAuth =
    isObject(raw) && !Object.prototype.hasOwnProperty.call(raw, 'auth');
  if (isLegacyWithoutAuth) {
    delete out.auth;
    out.loggedIn = (raw as Record<string, unknown>).loggedIn === true;
    return out;
  }
  out.auth = normalizeWorkbuddyAuthInfo(out.auth);
  out.loggedIn = isWorkbuddyAuthLoggedIn(out.auth.state);
  return out;
}

function ensureWorkbuddySources(
  state: HubState,
): Record<WorkbuddySourceId, WorkbuddySourceState> {
  const existingSources = state.workbuddySources;
  const cnSource = existingSources?.[WORKBUDDY_SOURCE_CN] ?? state.workbuddy;
  const intlSource =
    existingSources?.[WORKBUDDY_SOURCE_INTL] ?? createDefaultWorkbuddySourceState(WORKBUDDY_SOURCE_INTL);
  if (cnSource !== state.workbuddy) {
    Object.assign(state.workbuddy, cnSource);
  }
  state.workbuddySources = {
    [WORKBUDDY_SOURCE_CN]: state.workbuddy,
    [WORKBUDDY_SOURCE_INTL]: intlSource,
  };
  state.workbuddyActiveSource =
    normalizeWorkbuddySourceId(state.workbuddyActiveSource) ?? WORKBUDDY_SOURCE_CN;
  return state.workbuddySources;
}

/** Read per-source WorkBuddy state (legacy aliases and omitted ids resolve to CN). */
export function getWorkbuddySourceState(
  state: HubState,
  sourceId?: WorkbuddySourceId | string | null,
): WorkbuddySourceState {
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? WORKBUDDY_SOURCE_CN;
  if (canonical === WORKBUDDY_SOURCE_CN) {
    return state.workbuddySources?.[WORKBUDDY_SOURCE_CN] ?? state.workbuddy;
  }
  return (
    state.workbuddySources?.[WORKBUDDY_SOURCE_INTL] ??
    createDefaultWorkbuddySourceState(WORKBUDDY_SOURCE_INTL)
  );
}

/** Merge a persisted (possibly older) state document onto defaults. */
function sanitizeSessionRouting(
  raw: unknown,
  base: HubState['routing'],
  targetCtx?: { providers: ReadonlyArray<{ id: string }>; tiers: Record<string, unknown> },
): HubState['routing'] | undefined {
  if (!isObject(raw)) return undefined;
  const out: HubState['routing'] = {
    allowAgentPickEngine: base.allowAgentPickEngine,
    lockedTarget: base.lockedTarget,
    ...(base.paidFamilyOrder ? { paidFamilyOrder: base.paidFamilyOrder } : {}),
    ...(base.nativeTierFallbackMode ? { nativeTierFallbackMode: base.nativeTierFallbackMode } : {}),
  };
  if (typeof raw.allowAgentPickEngine === 'boolean') {
    out.allowAgentPickEngine = raw.allowAgentPickEngine;
  }
  if (typeof raw.lockedTarget === 'string') {
    const parsed = validateRoutingTargetInput(raw.lockedTarget, targetCtx);
    if (parsed.ok) {
      out.lockedTarget = parsed.canonical;
    } else {
      out.lockedTarget = 'auto';
      if (typeof raw.allowAgentPickEngine !== 'boolean') out.allowAgentPickEngine = true;
    }
  }
  if (raw.paidFamilyOrder === 'workbuddy_first' || raw.paidFamilyOrder === 'api_first') {
    out.paidFamilyOrder = raw.paidFamilyOrder;
  }
  if (
    raw.nativeTierFallbackMode === 'passthrough_with_warning' ||
    raw.nativeTierFallbackMode === 'block'
  ) {
    out.nativeTierFallbackMode = raw.nativeTierFallbackMode;
  }
  return out;
}

function sanitizeSessionSettings(
  raw: unknown,
  now: number,
  targetCtx?: { providers: ReadonlyArray<{ id: string }>; tiers: Record<string, unknown> },
  baseRouting?: HubState['routing'],
): Record<string, SessionOverrideSettings> | undefined {
  if (!isObject(raw)) return undefined;
  const fallbackRouting = baseRouting ?? { allowAgentPickEngine: true, lockedTarget: 'auto' };
  const entries: Array<[string, SessionOverrideSettings]> = [];
  for (const [rawKey, rawEntry] of Object.entries(raw)) {
    const sessionId = normalizeSessionId(rawKey);
    if (!sessionId || !isObject(rawEntry)) continue;
    const updatedAt =
      typeof rawEntry.updatedAt === 'number' && Number.isFinite(rawEntry.updatedAt)
        ? rawEntry.updatedAt
        : 0;
    if (updatedAt <= 0 || now - updatedAt > SESSION_SETTINGS_TTL_MS) continue;
    const entry: SessionOverrideSettings = { updatedAt };
    if (rawEntry.architecture !== undefined && rawEntry.architecture !== null) {
      if (isObject(rawEntry.architecture)) {
        entry.architecture = normalizeArchitectureState(rawEntry.architecture);
      }
    }
    const auto = normalizeAutoLevelState(rawEntry.auto);
    if (auto) entry.auto = auto;
    if (rawEntry.routing !== undefined && rawEntry.routing !== null) {
      const routing = sanitizeSessionRouting(rawEntry.routing, fallbackRouting, targetCtx);
      if (routing) entry.routing = routing;
    }
    if (Array.isArray(rawEntry.disabledProviders)) {
      entry.disabledProviders = Array.from(
        new Set(
          rawEntry.disabledProviders
            .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            .map((v) => v.trim()),
        ),
      ).sort();
    }
    if (rawEntry.providerPriority !== undefined && rawEntry.providerPriority !== null && isObject(rawEntry.providerPriority)) {
      entry.providerPriority = sanitizeProviderPriority(rawEntry.providerPriority);
    }
    if (rawEntry.lowPrivacyDisabled === true) {
      entry.lowPrivacyDisabled = true;
    }
    if (rawEntry.swarmEnabled === true) {
      entry.swarmEnabled = true;
    }
    if (typeof rawEntry.swarmExclusiveWrite === 'boolean') {
      entry.swarmExclusiveWrite = rawEntry.swarmExclusiveWrite;
    }
    if (typeof rawEntry.swarmAllowWorkerSpawn === 'boolean') {
      entry.swarmAllowWorkerSpawn = rawEntry.swarmAllowWorkerSpawn;
    }
    if (
      !entry.architecture &&
      !entry.auto &&
      !entry.routing &&
      !entry.disabledProviders &&
      !entry.providerPriority &&
      entry.lowPrivacyDisabled !== true &&
      entry.swarmEnabled !== true &&
      typeof entry.swarmExclusiveWrite !== 'boolean' &&
      typeof entry.swarmAllowWorkerSpawn !== 'boolean'
    ) continue;
    entries.push([sessionId, entry]);
  }
  if (entries.length === 0) return undefined;
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  const out: Record<string, SessionOverrideSettings> = {};
  for (const [sessionId, entry] of entries.slice(0, MAX_SESSION_SETTINGS_ENTRIES)) {
    out[sessionId] = entry;
  }
  return out;
}

function migrateState(
  raw: unknown,
  now: number,
  targetCtx?: { providers: ReadonlyArray<{ id: string }>; tiers: Record<string, unknown> },
): HubState {
  const base = createDefaultState(now);
  if (!isObject(raw)) return base;
  const state = base;
  if (isObject(raw.routing)) {
    if (typeof raw.routing.allowAgentPickEngine === 'boolean')
      state.routing.allowAgentPickEngine = raw.routing.allowAgentPickEngine;
    if (typeof raw.routing.lockedTarget === 'string') {
      const parsed = validateRoutingTargetInput(raw.routing.lockedTarget, targetCtx);
      if (parsed.ok) {
        state.routing.lockedTarget = parsed.canonical;
      } else {
        // Invalid persisted lock (stale alias/typo): self-heal to an unlocked state.
        state.routing.lockedTarget = 'auto';
        state.routing.allowAgentPickEngine = true;
      }
    }
    if (raw.routing.paidFamilyOrder === 'workbuddy_first' || raw.routing.paidFamilyOrder === 'api_first')
      state.routing.paidFamilyOrder = raw.routing.paidFamilyOrder;
    if (
      raw.routing.nativeTierFallbackMode === 'passthrough_with_warning' ||
      raw.routing.nativeTierFallbackMode === 'block'
    )
      state.routing.nativeTierFallbackMode = raw.routing.nativeTierFallbackMode;
  }
  if (isObject(raw.deepseek)) {
    if (typeof raw.deepseek.selectedModel === 'string') state.deepseek.selectedModel = raw.deepseek.selectedModel;
    if (typeof raw.deepseek.thinkingLevel === 'string')
      state.deepseek.thinkingLevel = raw.deepseek.thinkingLevel as ThinkingLevel;
    if (typeof raw.deepseek.balanceCny === 'number' || raw.deepseek.balanceCny === null)
      state.deepseek.balanceCny = raw.deepseek.balanceCny as number | null;
  }
  const rawWorkbuddySources = isObject(raw.workbuddySources) ? raw.workbuddySources : undefined;
  const findRawWorkbuddySource = (sourceId: WorkbuddySourceId): unknown => {
    if (!rawWorkbuddySources) return undefined;
    for (const [key, value] of Object.entries(rawWorkbuddySources)) {
      if (normalizeWorkbuddySourceId(key) === sourceId && value !== undefined) return value;
    }
    return undefined;
  };
  const legacyWorkbuddyPresent = isObject(raw.workbuddy);
  const legacyWorkbuddy = legacyWorkbuddyPresent
    ? (raw.workbuddy as Record<string, unknown>)
    : {};
  const explicitCn = findRawWorkbuddySource(WORKBUDDY_SOURCE_CN);
  const cnSeed: Record<string, unknown> = {
    ...legacyWorkbuddy,
    ...(isObject(explicitCn) ? explicitCn : {}),
  };
  // One-time legacy migration: pre-dual-source state persisted a single
  // `workbuddy` object that could be `enabled: false` even when logged in.
  // Only apply while there is no explicit per-source CN state so later user
  // disables in `workbuddySources` are respected on subsequent loads.
  if (
    legacyWorkbuddyPresent &&
    !isObject(explicitCn) &&
    legacyWorkbuddy.loggedIn === true &&
    cnSeed.enabled !== true
  ) {
    cnSeed.enabled = true;
  }
  const cnState = sanitizeWorkbuddySourceState(
    cnSeed,
    createDefaultWorkbuddySourceState(WORKBUDDY_SOURCE_CN),
    WORKBUDDY_SOURCE_CN,
  );
  const explicitIntl = findRawWorkbuddySource(WORKBUDDY_SOURCE_INTL);
  const intlState = sanitizeWorkbuddySourceState(
    isObject(explicitIntl) ? explicitIntl : undefined,
    createDefaultWorkbuddySourceState(WORKBUDDY_SOURCE_INTL),
    WORKBUDDY_SOURCE_INTL,
  );
  state.workbuddySources = {
    [WORKBUDDY_SOURCE_CN]: cnState,
    [WORKBUDDY_SOURCE_INTL]: intlState,
  };
  // Legacy `workbuddy` mirrors CN for backward compatibility.
  state.workbuddy = cnState;
  state.workbuddyActiveSource =
    normalizeWorkbuddySourceId(raw.workbuddyActiveSource) ?? WORKBUDDY_SOURCE_CN;
  if (isObject(raw.providerSettings)) state.providerSettings = raw.providerSettings as HubState['providerSettings'];
  if (isObject(raw.cooldowns)) state.cooldowns = raw.cooldowns as Record<string, CooldownEntry>;
  if (isObject(raw.quotas)) state.quotas = raw.quotas as Record<string, ProviderQuotaSnapshot>;
  if (Array.isArray(raw.tasks)) {
    let recoveredOrphan = false;
    state.tasks = (raw.tasks as TaskSnapshot[])
      .filter((task) => isObject(task) && typeof task.taskId === 'string')
      .map((task): TaskSnapshot => {
        // Boot recovery: anything still queued/running was orphaned by the previous process.
        let recovered: TaskSnapshot = task;
        if (task.status === 'queued' || task.status === 'running') {
          recoveredOrphan = true;
          recovered = { ...task, status: 'interrupted', updatedAt: iso(now), endedAt: iso(now) };
        }
        // Zero-body history guard + bounded/reducted metadata + legacy-safe fallbacks.
        const sanitizedTask = sanitizeTaskForStorage(recovered, { nowIso: iso(now) });
        return Array.isArray(sanitizedTask.logs)
          ? { ...sanitizedTask, logs: boundTaskLogs(sanitizedTask.logs) }
          : sanitizedTask;
      })
      .slice(-MAX_TASKS);
    // Crashed tasks must not leave stale deducted credits behind.
    if (recoveredOrphan) {
      state.workbuddySources![WORKBUDDY_SOURCE_CN].activeTaskSpentCredits = 0;
      state.workbuddySources![WORKBUDDY_SOURCE_INTL].activeTaskSpentCredits = 0;
      state.workbuddy = state.workbuddySources![WORKBUDDY_SOURCE_CN];
    }
  }
  if (isObject(raw.ui) && Array.isArray(raw.ui.pinnedSlots)) {
    state.ui.pinnedSlots = clampPinned(raw.ui.pinnedSlots);
  }
  if (isObject(raw.ui) && raw.ui.capsuleMetric !== undefined) {
    state.ui.capsuleMetric = normalizeCapsuleMetric(raw.ui.capsuleMetric);
  }
  const migratedOverrides = sanitizeSubagentOverrides(raw.subagentOverrides);
  const migratedDefaults = sanitizeSubagentDefaults(raw.subagentDefaults);
  for (const [key, policy] of Object.entries(migratedOverrides)) {
    if (policy.mode === 'free_then_cheap') {
      const def: SubagentDefaultPolicy = { strategy: 'free_then_cheap' };
      if (policy.thinkingLevel) def.thinkingLevel = policy.thinkingLevel;
      migratedDefaults[key] = def;
      delete migratedOverrides[key];
    } else if (policy.mode === 'fixed') {
      const normalized: SubagentOverridePolicy = { mode: 'lock' };
      if (policy.target !== undefined) normalized.target = policy.target;
      if (policy.thinkingLevel !== undefined) normalized.thinkingLevel = policy.thinkingLevel;
      migratedOverrides[key] = normalized;
    }
  }
  state.subagentOverrides = migratedOverrides;
  if (Object.keys(migratedDefaults).length > 0) state.subagentDefaults = migratedDefaults;
  else delete state.subagentDefaults;
  state.disabledProviders = sanitizeDisabledProviders(raw.disabledProviders);
  const migratedLowPrivacyProviders = sanitizeLowPrivacyProviders(raw.lowPrivacyProviders);
  if (migratedLowPrivacyProviders.length > 0) state.lowPrivacyProviders = migratedLowPrivacyProviders;
  state.providerPriority = sanitizeProviderPriority(raw.providerPriority);
  state.architecture = normalizeArchitectureState(raw.architecture);
  state.peerReview = normalizePeerReviewPolicy(raw.peerReview);
  state.localModelLifecycle = normalizeLocalModelIdleConfig(raw.localModelLifecycle);
  if (raw.webAccess !== undefined) {
    state.webAccess = normalizeWebAccessConfig(raw.webAccess, DEFAULT_WEB_ACCESS_CONFIG);
  }
  if (raw.agentAutoTune !== undefined) {
    state.agentAutoTune = normalizeAgentAutoTuneState(raw.agentAutoTune);
  }
  if (raw.providerAvailability && typeof raw.providerAvailability === 'object' && !Array.isArray(raw.providerAvailability)) {
    const cleanAvail: Record<string, import('./types').ProviderAvailabilityRecord> = {};
    for (const [k, v] of Object.entries(raw.providerAvailability as Record<string, unknown>)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const rec = v as Record<string, unknown>;
      const pid = normalizeProviderKey(typeof rec.providerId === 'string' ? rec.providerId : k);
      if (!pid || rec.status !== 'unavailable') continue;
      cleanAvail[pid] = {
        providerId: pid,
        status: 'unavailable',
        reason: (typeof rec.reason === 'string' ? rec.reason : 'transient_failure') as import('./types').ProviderUnavailableReason,
        detail: typeof rec.detail === 'string' ? rec.detail : '',
        actionHint: typeof rec.actionHint === 'string' ? rec.actionHint : '',
        since: typeof rec.since === 'string' ? rec.since : iso(now),
        recoverAt: typeof rec.recoverAt === 'string' ? rec.recoverAt : null,
        nextProbeAt: typeof rec.nextProbeAt === 'string' ? rec.nextProbeAt : iso(now + 1800_000),
        failureCount: typeof rec.failureCount === 'number' && Number.isFinite(rec.failureCount) ? Math.max(1, Math.floor(rec.failureCount)) : 1,
        ...(typeof rec.lastErrorCode === 'string' ? { lastErrorCode: rec.lastErrorCode } : {}),
        ...(typeof rec.lastTaskId === 'string' ? { lastTaskId: rec.lastTaskId } : {}),
        acknowledgedByUserAt: typeof rec.acknowledgedByUserAt === 'string' ? rec.acknowledgedByUserAt : null,
      };
    }
    if (Object.keys(cleanAvail).length > 0) state.providerAvailability = cleanAvail;
  }
  const migratedSessionSettings = sanitizeSessionSettings(
    raw.sessionSettings,
    now,
    targetCtx,
    state.routing,
  );
  if (migratedSessionSettings) state.sessionSettings = migratedSessionSettings;
  else delete state.sessionSettings;
  const migratedMainAgent = normalizeMainAgentState(raw.mainAgent);
  if (migratedMainAgent) state.mainAgent = migratedMainAgent;
  else delete state.mainAgent;
  state.updatedAt = iso(now);
  return state;
}

function boundTaskLogs(logs: unknown): string[] {
  if (!Array.isArray(logs)) return [];
  const lines = logs.filter((line): line is string => typeof line === 'string');
  const bounded = lines.slice(-MAX_LOGS_PER_TASK);
  const kept: string[] = [];
  let chars = 0;
  for (let i = bounded.length - 1; i >= 0; i -= 1) {
    const line = bounded[i];
    if (kept.length > 0 && chars + line.length > MAX_TASK_LOG_CHARS) break;
    const clipped = line.length > MAX_TASK_LOG_CHARS ? line.slice(-MAX_TASK_LOG_CHARS) : line;
    kept.push(clipped);
    chars += clipped.length;
  }
  return kept.reverse();
}

function renameSyncWithRetry(src: string, dst: string): void {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw err;
    }
  }
  throw lastErr;
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    // Persist compact JSON: hub-state.json is internal machine state and can be
    // written on every task/log update, so indentation only adds CPU/disk I/O.
    fs.writeFileSync(temporary, JSON.stringify(value) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSyncWithRetry(temporary, file);
  } finally {
    try {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    } catch {
      /* best-effort temp cleanup */
    }
  }
}

const WORKBUDDY_SOURCE_STATE_KEYS: ReadonlyArray<keyof WorkbuddySourceState> = [
  'enabled',
  'edition',
  'loggedIn',
  'auth',
  'selectedModel',
  'allowAutoModelSwitch',
  'autoSwitchScope',
  'allowedAutoModels',
  'maxTurns',
  'creditFuseLimit',
  'officialCredits',
  'activeTaskSpentCredits',
  'expiringSoon',
  'quotaSource',
  'lastSyncAt',
  'freeQuota',
  'credentialHealth',
  'resetTimezone',
  'permissionMode',
];

function normalizedSubagentOverrides(
  raw: Record<string, SubagentOverridePolicy> | undefined,
): Array<[string, SubagentOverridePolicy]> {
  const clean = sanitizeSubagentOverrides(raw ?? {});
  return Object.keys(clean)
    .sort()
    .map((key) => [key, clean[key]]);
}

function normalizedSubagentDefaults(
  raw: Record<string, SubagentDefaultPolicy> | undefined,
): Array<[string, SubagentDefaultPolicy]> {
  const clean = sanitizeSubagentDefaults(raw ?? {});
  return Object.keys(clean)
    .sort()
    .map((key) => [key, clean[key]]);
}

/** Canonical fingerprint of the schema-relevant slice of state. */
function schemaFingerprint(state: HubState, providers: VisibleProviderSummary[]): string {
  return JSON.stringify({
    routing: state.routing,
    workbuddy: {
      enabled: state.workbuddy.enabled,
      selectedModel: state.workbuddy.selectedModel,
      allowAutoModelSwitch: state.workbuddy.allowAutoModelSwitch,
      allowedAutoModels: state.workbuddy.allowedAutoModels,
    },
    workbuddySources: state.workbuddySources
      ? {
          [WORKBUDDY_SOURCE_CN]: {
            enabled: state.workbuddySources[WORKBUDDY_SOURCE_CN].enabled,
            selectedModel: state.workbuddySources[WORKBUDDY_SOURCE_CN].selectedModel,
            allowAutoModelSwitch: state.workbuddySources[WORKBUDDY_SOURCE_CN].allowAutoModelSwitch,
            allowedAutoModels: state.workbuddySources[WORKBUDDY_SOURCE_CN].allowedAutoModels,
          },
          [WORKBUDDY_SOURCE_INTL]: {
            enabled: state.workbuddySources[WORKBUDDY_SOURCE_INTL].enabled,
            selectedModel: state.workbuddySources[WORKBUDDY_SOURCE_INTL].selectedModel,
            allowAutoModelSwitch: state.workbuddySources[WORKBUDDY_SOURCE_INTL].allowAutoModelSwitch,
            allowedAutoModels: state.workbuddySources[WORKBUDDY_SOURCE_INTL].allowedAutoModels,
          },
        }
      : undefined,
    cooldowns: Object.keys(state.cooldowns).sort(),
    providers: providers.map((p) => `${p.id}:${p.configured ? 1 : 0}`).sort(),
    subagentOverrides: normalizedSubagentOverrides(state.subagentOverrides),
    subagentDefaults: normalizedSubagentDefaults(state.subagentDefaults),
    disabledProviders: [...(state.disabledProviders ?? [])].sort(),
    architecture: state.architecture,
    autoProjectSessions: Object.entries(state.sessionSettings ?? {})
      .filter(([, entry]) => entry?.auto?.level === 'project')
      .map(([sessionId]) => sessionId)
      .sort(),
    peerReview: state.peerReview,
  });
}

/** Result of a provider-state cleanup, surfaced for UI hints (Contract v1 §2.4). */
export interface ProviderStateCleanupResult {
  /** Subagent override keys whose provider target was cleared (reset to inherit). */
  clearedOverrides: string[];
  /** True when an explicit routing lock on the deleted provider was unlocked. */
  unlockedRouting: boolean;
  /** True when the active WorkBuddy source pointed at the deleted id and was reset. */
  switchedWorkbuddyActiveSource: boolean;
}

/** True when a routing/override target equals `providerId` or a `${providerId}:*` model key. */
function providerRefMatches(target: string | undefined, providerId: string): boolean {
  if (typeof target !== 'string') return false;
  const value = target.trim();
  return value === providerId || value.startsWith(`${providerId}:`);
}

/**
 * Remove every reference to `providerId` from a HubState in place (Contract v1 §2.4).
 * Pure state mutation only — no config/IO — so it is safe inside `HubStateStore.commit`.
 * WorkBuddy virtual sources / `deepseek` are built-in and never reference a deletable
 * provider id, so they are intentionally left intact.
 */
export function cleanupProviderState(
  state: HubState,
  providerId: string,
): ProviderStateCleanupResult {
  const id = typeof providerId === 'string' ? providerId.trim() : '';
  const result: ProviderStateCleanupResult = {
    clearedOverrides: [],
    unlockedRouting: false,
    switchedWorkbuddyActiveSource: false,
  };
  if (!id) return result;

  delete state.providerSettings[id];
  delete state.quotas[id];

  delete state.cooldowns[id];
  for (const key of Object.keys(state.cooldowns)) {
    if (key.startsWith(`${id}:`)) delete state.cooldowns[key];
  }

  state.ui.pinnedSlots = state.ui.pinnedSlots.filter((slot) => slot !== id);

  if (Array.isArray(state.disabledProviders)) {
    state.disabledProviders = state.disabledProviders.filter((entry) => entry !== id);
  }

  if (state.providerPriority && Array.isArray(state.providerPriority.order)) {
    state.providerPriority.order = state.providerPriority.order.filter((entry) => entry !== id);
  }

  if (state.subagentOverrides) {
    for (const [key, policy] of Object.entries(state.subagentOverrides)) {
      if (providerRefMatches(policy.target, id)) {
        delete state.subagentOverrides[key];
        result.clearedOverrides.push(key);
      }
    }
  }

  if (providerRefMatches(state.routing?.lockedTarget, id)) {
    state.routing.lockedTarget = 'auto';
    state.routing.allowAgentPickEngine = true;
    result.unlockedRouting = true;
  }

  if (state.workbuddyActiveSource === id) {
    state.workbuddyActiveSource = WORKBUDDY_SOURCE_CN;
    result.switchedWorkbuddyActiveSource = true;
  }

  return result;
}

export class HubStateStore {
  private readonly hubDir: string;
  private readonly statePath: string;
  private readonly now: () => number;
  private readonly loadCustomModels?: () => CustomModelLike[];
  private readonly env?: NodeJS.ProcessEnv;
  private readonly resolveAccountCliEnv?: ResolveDeps['resolveAccountCliEnv'];
  private readonly resolveCliBinary?: ResolveDeps['resolveCliBinary'];
  private cliReady: boolean;
  private state: HubState;
  private configs: {
    providers: ProvidersConfigFile;
    tiers: TiersConfigFile;
    compaction: ContextCompactionConfig;
  };
  private compaction: ContextCompactionConfig;
  private readonly compactionOverride?: Partial<ContextCompactionConfig>;
  private visible: VisibleProviderSummary[];
  private fingerprint: string;
  private revision = 0;
  private stateListeners = new Set<(snapshot: HubPublicSnapshot) => void>();
  private schemaListeners = new Set<(reason: string, snapshot: HubPublicSnapshot) => void>();
  private flashListeners = new Set<(event: HubFlashEvent) => void>();
  private localModelStatusProvider?: () => LocalModelLifecyclePublicSnapshot | undefined;
  private watcher: { close(): void } | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private persistDirty = false;
  private disposed = false;
  private lastActiveSessionId: string | null = null;

  constructor(options: HubStateStoreOptions) {
    this.hubDir = path.join(options.dataDir, 'hub');
    this.statePath = path.join(this.hubDir, 'hub-state.json');
    this.now = options.now ?? Date.now;
    this.loadCustomModels = options.loadCustomModels;
    this.env = options.env;
    this.resolveAccountCliEnv = options.resolveAccountCliEnv;
    this.resolveCliBinary = options.resolveCliBinary;
    this.cliReady = options.cliReady === true;
    this.compactionOverride = options.compaction;
    ensureHubConfigFiles(this.hubDir);
    try {
      migrateLegacyWorkbuddyStateFiles(this.hubDir);
    } catch {
      /* best-effort legacy per-source file copy */
    }
    this.configs = loadHubConfigs(this.hubDir);
    this.compaction = normalizeCompactionConfig(
      { ...this.configs.compaction, ...(this.compactionOverride ?? {}) },
      createDefaultCompactionConfig(),
    );
    this.state = this.loadState();
    this.visible = this.computeVisible();
    this.fingerprint = schemaFingerprint(this.state, this.visible);
    if (options.watch) {
      this.watcher = watchHubConfigs(this.hubDir, () => this.reloadConfigs());
    }
  }

  private loadState(): HubState {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
    } catch {
      raw = undefined;
    }
    const state = migrateState(raw, this.now(), {
      providers: this.configs.providers.providers,
      tiers: this.configs.tiers.tiers,
    });
    this.persist(state);
    return state;
  }

  private persist(state: HubState): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.persistDirty = false;
    try {
      writeJsonAtomic(this.statePath, state);
    } catch {
      /* persistence failures must not crash the hub */
    }
  }

  /** Coalesce bursty per-line task log writes into a single atomic disk flush. */
  private schedulePersist(delayMs = 250): void {
    if (this.disposed) return;
    this.persistDirty = true;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      if (this.persistDirty && !this.disposed) {
        this.persist(this.state);
      }
    }, delayMs);
    this.persistTimer.unref?.();
  }

  private flushPendingPersist(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.persistDirty) {
      this.persist(this.state);
    }
  }

  private computeVisible(): VisibleProviderSummary[] {
    return getVisibleProviders(this.configs.providers, {
      env: this.env,
      loadCustomModels: this.loadCustomModels,
      cliReady: this.cliReady,
      ...(this.resolveAccountCliEnv ? { resolveAccountCliEnv: this.resolveAccountCliEnv } : {}),
      ...(this.resolveCliBinary ? { resolveCliBinary: this.resolveCliBinary } : {}),
    });
  }

  private commit(mutate: (state: HubState) => void): HubState {
    mutate(this.state);
    const nowMs = this.now();
    if (isObject(this.state.sessionSettings)) {
      const pruned = sanitizeSessionSettings(
        this.state.sessionSettings,
        nowMs,
        { providers: this.configs.providers.providers, tiers: this.configs.tiers.tiers },
        this.state.routing,
      );
      if (pruned) this.state.sessionSettings = pruned;
      else delete this.state.sessionSettings;
    }
    this.state.updatedAt = iso(nowMs);
    this.persist(this.state);
    this.flush();
    return this.state;
  }

  /** Emit state + schema-dirty notifications synchronously to all listeners. */
  private flush(): void {
    if (this.disposed) return;
    this.revision += 1;
    const snapshot = this.getPublicSnapshot();
    for (const fn of this.stateListeners) {
      try {
        fn(snapshot);
      } catch {
        /* listener errors are isolated */
      }
    }
    const next = schemaFingerprint(this.state, this.visible);
    if (next !== this.fingerprint) {
      this.fingerprint = next;
      for (const fn of this.schemaListeners) {
        try {
          fn('state', snapshot);
        } catch {
          /* isolated */
        }
      }
    }
  }

  getState(): HubState {
    return this.state;
  }

  /** REQ-029 — list non-expired session override entries (newest first). */
  listSessionSettings(nowMs: number = this.now()): Array<{ sessionId: string; settings: SessionOverrideSettings }> {
    const entries = this.state.sessionSettings;
    if (!isObject(entries)) return [];
    const out: Array<{ sessionId: string; settings: SessionOverrideSettings }> = [];
    for (const [sessionId, entry] of Object.entries(entries)) {
      if (!normalizeSessionId(sessionId) || !isObject(entry)) continue;
      const updatedAt =
        typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0;
      if (updatedAt <= 0 || nowMs - updatedAt > SESSION_SETTINGS_TTL_MS) continue;
      out.push({ sessionId, settings: entry as SessionOverrideSettings });
    }
    out.sort((a, b) => b.settings.updatedAt - a.settings.updatedAt);
    return out;
  }

  getSessionSettings(sessionIdInput?: string | null, nowMs: number = this.now()): SessionOverrideSettings | undefined {
    const sessionId = normalizeSessionId(sessionIdInput);
    if (!sessionId) return undefined;
    const entries = this.state.sessionSettings;
    if (!isObject(entries) || !Object.prototype.hasOwnProperty.call(entries, sessionId)) return undefined;
    const entry = entries[sessionId];
    if (!isObject(entry)) return undefined;
    const updatedAt =
      typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0;
    if (updatedAt <= 0 || nowMs - updatedAt > SESSION_SETTINGS_TTL_MS) return undefined;
    return entry as SessionOverrideSettings;
  }

  /** REQ-029 — effective state for a session (global values remain fallback). */
  getEffectiveState(sessionIdInput?: string | null): HubState {
    const sessionId = normalizeSessionId(sessionIdInput);
    if (!sessionId) return this.state;
    const entry = this.getSessionSettings(sessionId);
    if (!entry) return this.state;
    return resolveEffectiveStateForSession(this.state, sessionId);
  }

  /** REQ-029 — update per-session architecture and/or routing overrides. */
  setSessionSettings(sessionIdInput: string, patch: SessionSettingsPatch): HubState {
    const sessionId = normalizeSessionId(sessionIdInput);
    if (!sessionId) {
      throwStateError(
        'invalid_session_id',
        'Invalid session id',
        'Provide a non-empty sessionId up to 128 characters without control characters or reserved keys.',
      );
    }
    if (!isObject(patch)) {
      throwStateError('invalid_session_settings', 'Session settings patch must be an object');
    }
    const hasArchitecture = patch.architecture !== undefined;
    const hasRouting = patch.routing !== undefined;
    if (!hasArchitecture && !hasRouting) {
      throwStateError(
        'session_settings_fields_required',
        'Session settings patch is empty',
        'Provide architecture and/or routing overrides.',
      );
    }
    const targetCtx = { providers: this.configs.providers.providers, tiers: this.configs.tiers.tiers };
    let nextArchitecture: ArchitectureState | undefined;
    let nextAutoLevel: AutoArchitectureLevel | undefined;
    if (hasArchitecture) {
      if (!isObject(patch.architecture)) {
        throwStateError('invalid_architecture', 'architecture must be an object');
      }
      const archPatch = patch.architecture;
      const hasMode =
        archPatch.mode !== undefined &&
        archPatch.mode !== null &&
        String(archPatch.mode).trim() !== '';
      const parsedMode = hasMode ? normalizeAgentArchitectureMode(archPatch.mode) : null;
      if (hasMode && !parsedMode) {
        throwStateError(
          'invalid_architecture_mode',
          `Unknown architecture mode: ${String(archPatch.mode)}`,
          'Use one of: solo, auto, demiurge, orchestrator, boss, custom.',
        );
      }
      if (archPatch.restorePrevious !== undefined && typeof archPatch.restorePrevious !== 'boolean') {
        throwStateError('invalid_restore_previous', 'restorePrevious must be a boolean');
      }
      const restorePrevious = archPatch.restorePrevious === true;
      const hasStrict = archPatch.strictRestrictions !== undefined;
      if (hasStrict && typeof archPatch.strictRestrictions !== 'boolean') {
        throwStateError('invalid_strict_restrictions', 'strictRestrictions must be a boolean');
      }
      const rulePatch =
        archPatch.customRule !== undefined
          ? validateCustomArchitectureRulePatch(archPatch.customRule)
          : undefined;
      if (archPatch.autoLevel !== undefined) {
        if (archPatch.autoLevel !== 'light' && archPatch.autoLevel !== 'project') {
          throwStateError('invalid_auto_level', 'autoLevel must be light or project');
        }
        nextAutoLevel = archPatch.autoLevel;
      }
      const changesArchitecture = Boolean(parsedMode) || restorePrevious || rulePatch !== undefined || hasStrict;
      if (!changesArchitecture && nextAutoLevel === undefined) {
        throwStateError(
          'architecture_mode_required',
          'Architecture mode is required',
          'Provide mode (solo|auto|demiurge|orchestrator|boss|custom), restorePrevious: true, customRule, strictRestrictions, or autoLevel.',
        );
      }
      const existing = this.getSessionSettings(sessionId);
      const current = normalizeArchitectureState(existing?.architecture ?? this.state.architecture);
      let nextMode: AgentArchitectureMode = current.mode;
      if (restorePrevious) {
        nextMode =
          current.mode === 'solo' ? current.previousNonSoloMode ?? 'demiurge' : parsedMode ?? current.mode;
      } else if (parsedMode) {
        nextMode = parsedMode;
      }
      if (nextMode === 'solo') {
        if (current.mode !== 'solo') {
          current.previousNonSoloMode = current.mode as Exclude<AgentArchitectureMode, 'solo'>;
        } else if (!current.previousNonSoloMode) {
          current.previousNonSoloMode = 'demiurge';
        }
      } else {
        delete current.previousNonSoloMode;
      }
      current.mode = nextMode;
      if (hasStrict && archPatch.strictRestrictions === true && !isStrictRestrictionsAllowedMode(nextMode)) {
        throwStateError(
          'strict_restrictions_not_allowed',
          'Strict restrictions cannot be enabled in Solo or Custom architecture mode.',
        );
      }
      if (hasStrict) {
        if (archPatch.strictRestrictions === true && isStrictRestrictionsAllowedMode(nextMode)) {
          current.strictRestrictions = true;
        } else {
          delete current.strictRestrictions;
        }
      } else if (!isStrictRestrictionsAllowedMode(nextMode)) {
        delete current.strictRestrictions;
      }
      if (rulePatch !== undefined) {
        const baseRule = normalizeCustomArchitectureRule(
          current.customRule,
          createDefaultCustomArchitectureRule(),
        );
        current.customRule = normalizeCustomArchitectureRule(rulePatch, baseRule);
      } else if (nextMode === 'custom' && !current.customRule) {
        current.customRule = createDefaultCustomArchitectureRule();
      }
      if (nextAutoLevel !== undefined && nextMode !== 'auto') {
        throwStateError(
          'auto_level_requires_auto_mode',
          'autoLevel can only be set while the conversation is in Auto mode',
          'Switch the conversation to Auto first.',
        );
      }
      if (changesArchitecture) nextArchitecture = normalizeArchitectureState(current);
    }

    let routingPatch: SessionRoutingPatch | undefined;
    let parsedLock: RoutingTargetParseResult | undefined;
    if (hasRouting) {
      if (!isObject(patch.routing)) {
        throwStateError('invalid_routing', 'routing must be an object');
      }
      const rp = patch.routing as SessionRoutingPatch;
      const hasAllow = rp.allowAgentPickEngine !== undefined;
      const hasLock = rp.lockedTarget !== undefined;
      const hasPaid = rp.paidFamilyOrder !== undefined;
      const hasNative = rp.nativeTierFallbackMode !== undefined;
      if (hasAllow && typeof rp.allowAgentPickEngine !== 'boolean') {
        throwStateError('invalid_allow_agent_pick_engine', 'allowAgentPickEngine must be a boolean');
      }
      if (hasLock) {
        if (rp.lockedTarget !== null && typeof rp.lockedTarget !== 'string') {
          throwStateError(
            'invalid_locked_target',
            'lockedTarget must be a string or null',
            'Use null, "", or "auto" to unlock routing.',
          );
        }
        parsedLock = validateRoutingTargetInput(rp.lockedTarget, targetCtx);
        if (!parsedLock.ok) {
          const error = new Error(
            parsedLock.hint ?? parsedLock.error ?? 'invalid_locked_target',
          ) as Error & { code?: string; hint?: string };
          error.code = parsedLock.error ?? 'invalid_locked_target';
          error.hint = parsedLock.hint;
          throw error;
        }
      }
      if (hasPaid && rp.paidFamilyOrder !== 'workbuddy_first' && rp.paidFamilyOrder !== 'api_first') {
        throwStateError('invalid_paid_family_order', 'paidFamilyOrder must be workbuddy_first or api_first');
      }
      if (
        hasNative &&
        rp.nativeTierFallbackMode !== 'passthrough_with_warning' &&
        rp.nativeTierFallbackMode !== 'block'
      ) {
        throwStateError(
          'invalid_native_tier_fallback_mode',
          'nativeTierFallbackMode must be passthrough_with_warning or block',
        );
      }
      if (!hasAllow && !hasLock && !hasPaid && !hasNative) {
        throwStateError(
          'routing_fields_required',
          'Routing patch is empty',
          'Provide allowAgentPickEngine, lockedTarget, paidFamilyOrder, or nativeTierFallbackMode.',
        );
      }
      routingPatch = rp;
    }

    const nowMs = this.now();
    return this.commit((state) => {
      const entries = isObject(state.sessionSettings) ? state.sessionSettings : {};
      const existing = entries[sessionId];
      const entry: SessionOverrideSettings = {
        ...(isObject(existing) ? (existing as SessionOverrideSettings) : {}),
        updatedAt: nowMs,
      };
      if (nextArchitecture) {
        entry.architecture = nextArchitecture;
        // Choosing a mode starts the conversation over at the light level.
        delete entry.auto;
      }
      if (nextAutoLevel) {
        entry.auto = {
          level: nextAutoLevel,
          pinned: true,
          reason: 'panel',
          at: nowMs,
          ...(existing?.auto?.files ? { files: existing.auto.files } : {}),
        };
      }
      if (routingPatch) {
        const baseRouting =
          isObject(existing) && isObject(existing.routing) ? existing.routing : state.routing;
        const nextRouting: HubState['routing'] = {
          allowAgentPickEngine: baseRouting.allowAgentPickEngine,
          lockedTarget: baseRouting.lockedTarget,
          ...(baseRouting.paidFamilyOrder ? { paidFamilyOrder: baseRouting.paidFamilyOrder } : {}),
          ...(baseRouting.nativeTierFallbackMode
            ? { nativeTierFallbackMode: baseRouting.nativeTierFallbackMode }
            : {}),
        };
        if (typeof routingPatch.allowAgentPickEngine === 'boolean') {
          nextRouting.allowAgentPickEngine = routingPatch.allowAgentPickEngine;
        }
        if (parsedLock) {
          nextRouting.lockedTarget = parsedLock.canonical;
          if (parsedLock.isUnlock && typeof routingPatch.allowAgentPickEngine !== 'boolean') {
            nextRouting.allowAgentPickEngine = true;
          }
        }
        if (routingPatch.paidFamilyOrder === 'workbuddy_first' || routingPatch.paidFamilyOrder === 'api_first') {
          nextRouting.paidFamilyOrder = routingPatch.paidFamilyOrder;
        }
        if (
          routingPatch.nativeTierFallbackMode === 'passthrough_with_warning' ||
          routingPatch.nativeTierFallbackMode === 'block'
        ) {
          nextRouting.nativeTierFallbackMode = routingPatch.nativeTierFallbackMode;
        }
        entry.routing = nextRouting;
      }
      if (!isObject(state.sessionSettings)) state.sessionSettings = {};
      state.sessionSettings[sessionId] = entry;
    });
  }

  /** Record the Auto level of one conversation without touching its other overrides. */
  setSessionAutoLevel(sessionIdInput: string, next: Omit<AutoLevelState, 'at'>): HubState {
    const sessionId = normalizeSessionId(sessionIdInput);
    if (!sessionId) throwStateError('invalid_session_id', 'Invalid session id');
    const nowMs = this.now();
    const auto = normalizeAutoLevelState({ ...next, at: nowMs });
    if (!auto) throwStateError('invalid_auto_level', 'autoLevel must be light or project');
    return this.commit((state) => {
      if (!isObject(state.sessionSettings)) state.sessionSettings = {};
      const existing = state.sessionSettings[sessionId];
      state.sessionSettings[sessionId] = {
        ...(isObject(existing) ? (existing as SessionOverrideSettings) : {}),
        auto,
        updatedAt: nowMs,
      };
    });
  }

  /** REQ-029 — drop one session's overrides so it falls back to global defaults. */
  getProviderGroups(): NonNullable<HubState['providerGroups']> {
    return this.state.providerGroups ? { ...this.state.providerGroups } : {};
  }

  setProviderGroups(groups: NonNullable<HubState['providerGroups']>): HubState {
    return this.commit((s) => {
      s.providerGroups = { ...groups };
    });
  }

  clearSessionSettings(sessionIdInput: string): HubState {
    const sessionId = normalizeSessionId(sessionIdInput);
    if (!sessionId) {
      throwStateError('invalid_session_id', 'Invalid session id');
    }
    return this.commit((state) => {
      const entries = state.sessionSettings;
      if (!isObject(entries)) return;
      if (Object.prototype.hasOwnProperty.call(entries, sessionId)) delete entries[sessionId];
      if (Object.keys(entries).length === 0) delete state.sessionSettings;
    });
  }

  /**
   * REQ-010 — set or clear ONLY one session's architecture override.
   * Preserves routing/disabledProviders/providerPriority overrides and never touches global state.
   */
  setSessionArchitectureOverride(
    sessionIdInput: string,
    architectureInput?: ArchitectureState | null,
  ): HubState {
    const sessionId = normalizeSessionId(sessionIdInput);
    if (!sessionId) {
      throwStateError('invalid_session_id', 'Invalid session id');
    }
    const nowMs = this.now();
    if (architectureInput === undefined || architectureInput === null) {
      return this.commit((state) => {
        const entries = state.sessionSettings;
        if (!isObject(entries) || !Object.prototype.hasOwnProperty.call(entries, sessionId)) return;
        const raw = entries[sessionId];
        if (!isObject(raw)) return;
        const entry = raw as SessionOverrideSettings;
        if (entry.architecture !== undefined) delete entry.architecture;
        const hasRouting = entry.routing !== undefined && entry.routing !== null;
        const hasDisabled = Array.isArray(entry.disabledProviders);
        const hasPriority = entry.providerPriority !== undefined && entry.providerPriority !== null;
        if (!hasRouting && !hasDisabled && !hasPriority && !entry.auto) {
          delete entries[sessionId];
          if (Object.keys(entries).length === 0) delete state.sessionSettings;
        } else {
          entry.updatedAt = nowMs;
        }
      });
    }
    const nextArchitecture = normalizeArchitectureState(architectureInput);
    return this.commit((state) => {
      const entries = isObject(state.sessionSettings) ? state.sessionSettings : {};
      const existing = entries[sessionId];
      const entry: SessionOverrideSettings = {
        ...(isObject(existing) ? (existing as SessionOverrideSettings) : {}),
        updatedAt: nowMs,
        architecture: nextArchitecture,
      };
      if (!isObject(state.sessionSettings)) state.sessionSettings = {};
      state.sessionSettings[sessionId] = entry;
    });
  }

  getConfigs(): {
    providers: ProvidersConfigFile;
    tiers: TiersConfigFile;
    compaction: ContextCompactionConfig;
  } {
    return this.configs;
  }

  getCompactionConfig(): ContextCompactionConfig {
    return { ...this.compaction };
  }

  setCompactionConfig(patch: Partial<ContextCompactionConfig>): ContextCompactionConfig {
    this.compaction = normalizeCompactionConfig({ ...this.compaction, ...(patch ?? {}) });
    this.flush();
    return { ...this.compaction };
  }

  getVisibleProviders(): VisibleProviderSummary[] {
    return this.visible;
  }

  /** Contract UI v3.6 §2 — refresh CLI readiness after login/re-probe. */
  setCliReady(ready: boolean): boolean {
    const next = Boolean(ready);
    if (next === this.cliReady) return false;
    this.cliReady = next;
    this.visible = this.computeVisible();
    this.flush();
    return true;
  }

  private buildWorkbuddySourceSnapshot(sourceId: WorkbuddySourceId): WorkbuddySourcePublicSnapshot {
    const sourceState = getWorkbuddySourceState(this.state, sourceId);
    const provider = this.configs.providers.providers.find((p) => p.id === sourceId);
    const edition = editionForSourceId(sourceId);
    const resetTimezone = normalizeResetTimezone(
      sourceState.resetTimezone ?? provider?.resetTimezone,
      edition === 'intl' ? DEFAULT_RESET_TIMEZONE_INTL : DEFAULT_RESET_TIMEZONE_CN,
    );
    let safeConfig: ProviderConfig | undefined;
    if (provider) {
      const { apiKey: _apiKey, apiKeyEnc: _apiKeyEnc, ...rest } = provider;
      const cleaned: ProviderConfig = { ...rest };
      if (cleaned.api_key_ref?.startsWith('inline:')) delete cleaned.api_key_ref;
      safeConfig = cleaned;
    }
    return {
      providerId: sourceId,
      label: provider?.label ?? labelForWorkbuddySource(sourceId),
      edition,
      loggedIn: sourceState.loggedIn ?? false,
      profileDir: getWorkbuddyProfileDir(this.hubDir, sourceId),
      profileIsolated: true,
      resetTimezone,
      selectedModel: sourceState.selectedModel,
      ...(safeConfig ? { config: safeConfig } : {}),
      ...(sourceState.freeQuota ? { freeQuota: sourceState.freeQuota } : {}),
      ...(sourceState.credentialHealth ? { credentialHealth: sourceState.credentialHealth } : {}),
    };
  }

  getPublicSnapshot(deepseekStats?: unknown): HubPublicSnapshot {
    const localModelsStatus = this.localModelStatusProvider?.();
    return {
      ...(localModelsStatus ? { localModelsStatus } : {}),
      version: 1,
      revision: this.revision,
      state: this.state,
      providers: this.visible,
      mainAgent: this.getMainAgentView(),
      tiers: this.configs.tiers.tiers,
      cliReady: this.cliReady,
      ...(deepseekStats !== undefined ? { deepseekStats } : {}),
      compaction: { ...this.compaction },
      workbuddyActiveSource:
        normalizeWorkbuddySourceId(this.state.workbuddyActiveSource) ?? WORKBUDDY_SOURCE_CN,
      workbuddySources: {
        [WORKBUDDY_SOURCE_CN]: this.buildWorkbuddySourceSnapshot(WORKBUDDY_SOURCE_CN),
        [WORKBUDDY_SOURCE_INTL]: this.buildWorkbuddySourceSnapshot(WORKBUDDY_SOURCE_INTL),
      },
    };
  }

  setRouting(
    patch: Partial<Omit<HubState['routing'], 'lockedTarget'>> & { lockedTarget?: string | null },
  ): HubState {
    const hasLockedTarget =
      Object.prototype.hasOwnProperty.call(patch, 'lockedTarget') && patch.lockedTarget !== undefined;
    let parsedLock: RoutingTargetParseResult | undefined;
    if (hasLockedTarget) {
      parsedLock = validateRoutingTargetInput(patch.lockedTarget, {
        providers: this.configs.providers.providers,
        tiers: this.configs.tiers.tiers,
      });
      if (!parsedLock.ok) {
        const error = new Error(
          parsedLock.hint ?? parsedLock.error ?? 'invalid_locked_target',
        ) as Error & { code?: string; hint?: string };
        error.code = parsedLock.error ?? 'invalid_locked_target';
        error.hint = parsedLock.hint;
        throw error;
      }
    }
    return this.commit((state) => {
      if (typeof patch.allowAgentPickEngine === 'boolean')
        state.routing.allowAgentPickEngine = patch.allowAgentPickEngine;
      if (parsedLock) {
        state.routing.lockedTarget = parsedLock.canonical;
        if (parsedLock.isUnlock && typeof patch.allowAgentPickEngine !== 'boolean') {
          state.routing.allowAgentPickEngine = true;
        }
      }
      if (patch.paidFamilyOrder === 'workbuddy_first' || patch.paidFamilyOrder === 'api_first')
        state.routing.paidFamilyOrder = patch.paidFamilyOrder;
      if (
        patch.nativeTierFallbackMode === 'passthrough_with_warning' ||
        patch.nativeTierFallbackMode === 'block'
      )
        state.routing.nativeTierFallbackMode = patch.nativeTierFallbackMode;
    });
  }

  /** Single source of truth for explicit lock/unlock: null/""/"auto" unlock and clear stale targets. */
  setLockedTarget(rawTarget: string | null | undefined): HubState {
    if (rawTarget === undefined) return this.getState();
    const parsed = validateRoutingTargetInput(rawTarget, {
      providers: this.configs.providers.providers,
      tiers: this.configs.tiers.tiers,
    });
    if (!parsed.ok) {
      const error = new Error(
        parsed.hint ?? parsed.error ?? 'invalid_locked_target',
      ) as Error & { code?: string; hint?: string };
      error.code = parsed.error ?? 'invalid_locked_target';
      error.hint = parsed.hint;
      throw error;
    }
    return this.setRouting({
      allowAgentPickEngine: parsed.isUnlock,
      lockedTarget: parsed.canonical,
    });
  }

  getWorkbuddyActiveSource(): WorkbuddySourceId {
    return normalizeWorkbuddySourceId(this.state.workbuddyActiveSource) ?? WORKBUDDY_SOURCE_CN;
  }

  getWorkbuddySourceState(sourceId?: WorkbuddySourceId | string | null): WorkbuddySourceState {
    return getWorkbuddySourceState(this.state, sourceId);
  }

  setWorkbuddyActiveSource(sourceId: string): HubState {
    return this.commit((state) => {
      ensureWorkbuddySources(state);
      state.workbuddyActiveSource = normalizeWorkbuddySourceId(sourceId) ?? WORKBUDDY_SOURCE_CN;
    });
  }

  setWorkbuddyConfig(
    patch: Partial<WorkbuddySourceState> & { sourceId?: string; providerId?: string; source?: string },
    sourceIdOrOptions?:
      | string
      | { sourceId?: string; providerId?: string; source?: string; edition?: string; setActive?: boolean },
  ): HubState {
    return this.commit((state) => {
      const sources = ensureWorkbuddySources(state);
      let selector: unknown;
      let patchSelectedSource = false;
      if (typeof sourceIdOrOptions === 'string') {
        selector = sourceIdOrOptions;
      } else if (isObject(sourceIdOrOptions)) {
        selector =
          sourceIdOrOptions.sourceId ??
          sourceIdOrOptions.providerId ??
          sourceIdOrOptions.source ??
          sourceIdOrOptions.edition;
      }
      if (selector === undefined) {
        const patchSelector = patch.sourceId ?? patch.providerId ?? patch.source;
        if (patchSelector !== undefined) {
          selector = patchSelector;
          patchSelectedSource = true;
        }
      }
      const canonical = normalizeWorkbuddySourceId(selector) ?? WORKBUDDY_SOURCE_CN;
      const target = sources[canonical];
      const cleanPatch: Partial<WorkbuddySourceState> = {};
      for (const key of WORKBUDDY_SOURCE_STATE_KEYS) {
        const value = (patch as Record<string, unknown>)[key];
        if (value !== undefined) {
          (cleanPatch as Record<string, unknown>)[key] = value;
        }
      }
      if (cleanPatch.edition !== undefined) {
        cleanPatch.edition = normalizeWorkbuddyEdition(cleanPatch.edition);
      }
      if (cleanPatch.allowedAutoModels !== undefined) {
        cleanPatch.allowedAutoModels = Array.isArray(cleanPatch.allowedAutoModels)
          ? cleanPatch.allowedAutoModels.filter((m): m is string => typeof m === 'string')
          : [];
      }
      if (cleanPatch.resetTimezone !== undefined) {
        cleanPatch.resetTimezone = normalizeResetTimezone(
          cleanPatch.resetTimezone,
          canonical === WORKBUDDY_SOURCE_INTL
            ? DEFAULT_RESET_TIMEZONE_INTL
            : DEFAULT_RESET_TIMEZONE_CN,
        );
      }
      if (cleanPatch.loggedIn === true && cleanPatch.enabled === undefined) {
        cleanPatch.enabled = true;
      }
      // Contract P0 v1 §R3.2 — auth is authoritative; loggedIn is always derived.
      const authPatched = cleanPatch.auth !== undefined;
      const loggedInPatched = cleanPatch.loggedIn !== undefined;
      delete cleanPatch.auth;
      delete cleanPatch.loggedIn;
      Object.assign(target, cleanPatch);
      if (authPatched) {
        target.auth = normalizeWorkbuddyAuthInfo(patch.auth);
      } else if (loggedInPatched) {
        if (patch.loggedIn === true) {
          target.auth = { state: 'unverified_local', verifiedAt: null };
        } else {
          const existingState = normalizeWorkbuddyAuthInfo(target.auth).state;
          if (existingState !== 'auth_expired' && existingState !== 'account_restricted') {
            target.auth = { state: 'disconnected', verifiedAt: null };
          } else {
            target.auth = normalizeWorkbuddyAuthInfo(target.auth);
          }
        }
      } else if (target.auth !== undefined) {
        target.auth = normalizeWorkbuddyAuthInfo(target.auth);
      }
      if (target.auth !== undefined) {
        target.loggedIn = isWorkbuddyAuthLoggedIn(target.auth.state);
      }
      if (canonical === WORKBUDDY_SOURCE_CN) {
        if (state.workbuddy !== target) {
          Object.assign(state.workbuddy, target);
        }
        state.workbuddySources = {
          [WORKBUDDY_SOURCE_CN]: state.workbuddy,
          [WORKBUDDY_SOURCE_INTL]: sources[WORKBUDDY_SOURCE_INTL],
        };
      } else {
        state.workbuddySources = {
          [WORKBUDDY_SOURCE_CN]: state.workbuddy,
          [WORKBUDDY_SOURCE_INTL]: target,
        };
      }
      if (patchSelectedSource) {
        state.workbuddyActiveSource = canonical;
      }
      if (isObject(sourceIdOrOptions) && sourceIdOrOptions.setActive === true) {
        state.workbuddyActiveSource = canonical;
      }
    });
  }

  setProviderSetting(
    providerId: string,
    patch: { selectedModel?: string; thinkingLevel?: ThinkingLevel; enabledFreeModels?: string[] },
  ): HubState {
    return this.commit((state) => {
      const current = state.providerSettings[providerId] ?? {};
      state.providerSettings[providerId] = { ...current, ...patch };
    });
  }

  setPinnedSlots(slots: string[]): HubState {
    return this.commit((state) => {
      state.ui.pinnedSlots = clampPinned(slots);
    });
  }

  setCapsuleMetric(metric: CapsuleMetricId | string): HubState {
    return this.commit((state) => {
      state.ui.capsuleMetric = normalizeCapsuleMetric(metric);
    });
  }

  getLocalModelLifecycleConfig(): LocalModelIdleConfig {
    return normalizeLocalModelIdleConfig(this.state.localModelLifecycle);
  }

  setLocalModelLifecycleConfig(patch: Partial<LocalModelIdleConfig> | Record<string, unknown>): HubState {
    return this.commit((state) => {
      state.localModelLifecycle = normalizeLocalModelIdleConfig(
        patch,
        normalizeLocalModelIdleConfig(state.localModelLifecycle),
      );
    });
  }

  getWebAccessConfig(): WebAccessConfig {
    return normalizeWebAccessConfig(this.state.webAccess, DEFAULT_WEB_ACCESS_CONFIG);
  }

  setWebAccessConfig(patch: Partial<WebAccessConfig>): HubState {
    return this.commit((state) => {
      state.webAccess = normalizeWebAccessConfig(patch, this.getWebAccessConfig());
    });
  }

  getAgentAutoTuneState(): AgentAutoTuneState {
    return normalizeAgentAutoTuneState(this.state.agentAutoTune);
  }

  /** Local HUD-only mode setter (never exposed to Agent MCP/HTTP). */
  setAgentAutoTuneMode(mode: AgentAutoTuneMode): AgentAutoTuneState {
    const cleanMode: AgentAutoTuneMode = mode === 'approve' || mode === 'auto_safe' ? mode : 'off';
    this.commit((state) => {
      const cur = normalizeAgentAutoTuneState(state.agentAutoTune);
      const nowIso = new Date(this.now()).toISOString();
      cur.mode = cleanMode;
      cur.auditLog = [
        { at: nowIso, action: 'set_mode', summary: `Mode set to ${cleanMode}`, actor: 'user' as const },
        ...cur.auditLog,
      ].slice(0, 30);
      state.agentAutoTune = cur;
    });
    return this.getAgentAutoTuneState();
  }

  private applyValidatedAutoTune(
    changes: AutoTuneChanges,
    reason: string,
    actor: 'user' | 'agent',
    proposalId?: string,
  ): { snapshotId: string; summary: string } {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const snapshotId = createAutoTuneId('snap');
    const summaryParts: string[] = [];

    this.commit((state) => {
      const cur = normalizeAgentAutoTuneState(state.agentAutoTune);
      const snap: AutoTuneSnapshot = {
        snapshotId,
        createdAt: nowIso,
        reason: reason.slice(0, 200),
        providerPriority: state.providerPriority ? JSON.parse(JSON.stringify(state.providerPriority)) : undefined,
        disabledProviders: Array.isArray(state.disabledProviders) ? [...state.disabledProviders] : [],
        cooldowns: state.cooldowns ? JSON.parse(JSON.stringify(state.cooldowns)) : {},
        localModelLifecycle: state.localModelLifecycle ? JSON.parse(JSON.stringify(state.localModelLifecycle)) : undefined,
      };
      cur.snapshots = [snap, ...cur.snapshots].slice(0, 10);

      if (changes.providerPriorityOrder && changes.providerPriorityOrder.length > 0) {
        state.providerPriority = {
          enabled: true,
          order: [...changes.providerPriorityOrder],
        };
        summaryParts.push(`priority(${changes.providerPriorityOrder.slice(0, 3).join('>')})`);
      }

      if (changes.clearStaleCooldowns) {
        const nextCd: Record<string, CooldownEntry> = {};
        let cleared = 0;
        for (const [k, v] of Object.entries(state.cooldowns || {})) {
          const untilMs = v?.until ? Date.parse(v.until) : 0;
          if (Number.isFinite(untilMs) && untilMs > nowMs) nextCd[k] = v;
          else cleared += 1;
        }
        state.cooldowns = nextCd;
        summaryParts.push(`cleared_stale_cd(${cleared})`);
      }

      if (changes.quarantineModels && changes.quarantineModels.length > 0) {
        if (!state.cooldowns) state.cooldowns = {};
        for (const item of changes.quarantineModels) {
          const dur = item.durationSec ?? 3600;
          state.cooldowns[item.nodeKey] = {
            until: new Date(nowMs + dur * 1000).toISOString(),
            reason: item.reason || 'auto_tune_quarantine',
            retryAfterSec: dur,
            lastFailedAt: nowIso,
          };
        }
        summaryParts.push(`quarantined(${changes.quarantineModels.length})`);
      }

      if (changes.enableProviders && changes.enableProviders.length > 0) {
        const enableSet = new Set(changes.enableProviders);
        state.disabledProviders = (state.disabledProviders || []).filter((id) => !enableSet.has(id));
        summaryParts.push(`enabled(${changes.enableProviders.join(',')})`);
      }

      if (changes.disableProviders && changes.disableProviders.length > 0) {
        const curDisabled = new Set(state.disabledProviders || []);
        for (const id of changes.disableProviders) curDisabled.add(id);
        state.disabledProviders = [...curDisabled];
        summaryParts.push(`disabled(${changes.disableProviders.join(',')})`);
      }

      if (changes.idleShutdownMinutes) {
        const curIdle = normalizeLocalModelIdleConfig(state.localModelLifecycle);
        if (changes.idleShutdownMinutes.local !== undefined) {
          curIdle.idleTimeoutMs = changes.idleShutdownMinutes.local * 60_000;
        }
        if (changes.idleShutdownMinutes.cli !== undefined) {
          curIdle.cliIdleTimeoutMs = changes.idleShutdownMinutes.cli * 60_000;
        }
        if (changes.idleShutdownMinutes.ide !== undefined) {
          curIdle.ideIdleTimeoutMs = changes.idleShutdownMinutes.ide * 60_000;
        }
        state.localModelLifecycle = curIdle;
        summaryParts.push('idle_ttl');
      }

      if (proposalId) {
        cur.proposals = cur.proposals.map((p) =>
          p.proposalId === proposalId
            ? { ...p, status: 'applied' as const, appliedAt: nowIso, snapshotId }
            : p,
        );
      }

      const summary = summaryParts.join(', ') || 'no-op';
      cur.auditLog = [
        { at: nowIso, action: 'apply', summary: `${reason.slice(0, 80)} [${summary}]`, actor },
        ...cur.auditLog,
      ].slice(0, 30);
      state.agentAutoTune = cur;
    });

    return { snapshotId, summary: summaryParts.join(', ') || 'no-op' };
  }

  proposeOrApplyAutoTune(input: { reason?: unknown; changes?: unknown; dryRun?: unknown }): {
    ok: boolean;
    status: number;
    code?: string;
    error?: string;
    mode: AgentAutoTuneMode;
    outcome?: 'dry_run' | 'proposed' | 'applied';
    proposalId?: string;
    snapshotId?: string;
    summary?: string;
    changes?: AutoTuneChanges;
  } {
    const cur = this.getAgentAutoTuneState();
    const validated = validateAutoTuneChanges(input.changes);
    if (validated.ok === false) {
      return {
        ok: false,
        status: validated.status,
        code: validated.code,
        error: validated.error,
        mode: cur.mode,
      };
    }
    const reason =
      typeof input.reason === 'string' && input.reason.trim()
        ? input.reason.trim().slice(0, 200)
        : 'Agent optimization proposal';

    if (input.dryRun === true) {
      return {
        ok: true,
        status: 200,
        mode: cur.mode,
        outcome: 'dry_run',
        changes: validated.changes,
      };
    }

    if (cur.mode === 'off') {
      return {
        ok: false,
        status: 403,
        code: 'AUTO_TUNE_DISABLED',
        error: 'Agent Auto-Tune is OFF. Enable APPROVE or AUTO_SAFE in the Subject Harness HUD first.',
        mode: cur.mode,
      };
    }

    if (cur.mode === 'approve') {
      const proposalId = createAutoTuneId('prop');
      const nowIso = new Date(this.now()).toISOString();
      const proposal: AutoTuneProposal = {
        proposalId,
        createdAt: nowIso,
        reason,
        changes: validated.changes,
        status: 'pending',
      };
      this.commit((state) => {
        const next = normalizeAgentAutoTuneState(state.agentAutoTune);
        next.proposals = [proposal, ...next.proposals].slice(0, 10);
        next.auditLog = [
          { at: nowIso, action: 'propose', summary: reason.slice(0, 120), actor: 'agent' as const },
          ...next.auditLog,
        ].slice(0, 30);
        state.agentAutoTune = next;
      });
      return {
        ok: true,
        status: 200,
        mode: cur.mode,
        outcome: 'proposed',
        proposalId,
        changes: validated.changes,
      };
    }

    const applied = this.applyValidatedAutoTune(validated.changes, reason, 'agent');
    return {
      ok: true,
      status: 200,
      mode: cur.mode,
      outcome: 'applied',
      snapshotId: applied.snapshotId,
      summary: applied.summary,
      changes: validated.changes,
    };
  }

  reviewAutoTuneProposal(proposalId: string, action: 'apply' | 'reject'): {
    ok: boolean;
    error?: string;
    snapshotId?: string;
    summary?: string;
  } {
    const cur = this.getAgentAutoTuneState();
    const target = cur.proposals.find((p) => p.proposalId === proposalId && p.status === 'pending');
    if (!target) return { ok: false, error: 'proposal_not_found' };
    if (action === 'reject') {
      const nowIso = new Date(this.now()).toISOString();
      this.commit((state) => {
        const next = normalizeAgentAutoTuneState(state.agentAutoTune);
        next.proposals = next.proposals.map((p) =>
          p.proposalId === proposalId ? { ...p, status: 'rejected' as const } : p,
        );
        next.auditLog = [
          { at: nowIso, action: 'reject', summary: `Rejected ${proposalId}`, actor: 'user' as const },
          ...next.auditLog,
        ].slice(0, 30);
        state.agentAutoTune = next;
      });
      return { ok: true };
    }
    const res = this.applyValidatedAutoTune(target.changes, target.reason, 'user', proposalId);
    return { ok: true, snapshotId: res.snapshotId, summary: res.summary };
  }

  rollbackAutoTune(snapshotId?: string): { ok: boolean; error?: string; restoredSnapshotId?: string } {
    const cur = this.getAgentAutoTuneState();
    const target = snapshotId
      ? cur.snapshots.find((s) => s.snapshotId === snapshotId)
      : cur.snapshots[0];
    if (!target) return { ok: false, error: 'snapshot_not_found' };
    const nowIso = new Date(this.now()).toISOString();
    this.commit((state) => {
      if (target.providerPriority) state.providerPriority = JSON.parse(JSON.stringify(target.providerPriority));
      if (Array.isArray(target.disabledProviders)) state.disabledProviders = [...target.disabledProviders];
      if (target.cooldowns) state.cooldowns = JSON.parse(JSON.stringify(target.cooldowns));
      if (target.localModelLifecycle) state.localModelLifecycle = JSON.parse(JSON.stringify(target.localModelLifecycle));
      const next = normalizeAgentAutoTuneState(state.agentAutoTune);
      next.snapshots = next.snapshots.filter((s) => s.snapshotId !== target.snapshotId);
      next.auditLog = [
        { at: nowIso, action: 'rollback', summary: `Rolled back ${target.snapshotId}`, actor: 'user' as const },
        ...next.auditLog,
      ].slice(0, 30);
      state.agentAutoTune = next;
    });
    return { ok: true, restoredSnapshotId: target.snapshotId };
  }

  setLocalModelStatusProvider(
    provider: (() => LocalModelLifecyclePublicSnapshot | undefined) | undefined,
  ): void {
    this.localModelStatusProvider = provider;
  }

  /** REQ-022 — switch main-agent architecture; Solo remembers the previous non-solo mode for one-click restore. */
  setArchitectureMode(
    modeInput?: AgentArchitectureMode | string | null,
    opts: { restorePrevious?: boolean; customRule?: Record<string, unknown>; strictRestrictions?: boolean } = {},
  ): HubState {
    const hasMode = modeInput !== undefined && modeInput !== null && String(modeInput).trim() !== '';
    const parsedMode = hasMode ? normalizeAgentArchitectureMode(modeInput) : null;
    if (hasMode && !parsedMode) {
      throwStateError(
        'invalid_architecture_mode',
        `Unknown architecture mode: ${String(modeInput)}`,
        'Use one of: solo, auto, demiurge, orchestrator, boss, custom.',
      );
    }
    const hasStrict = opts.strictRestrictions !== undefined;
    if (hasStrict && typeof opts.strictRestrictions !== 'boolean') {
      throwStateError('invalid_strict_restrictions', 'strictRestrictions must be a boolean');
    }
    if (!parsedMode && opts.restorePrevious !== true && opts.customRule === undefined && !hasStrict) {
      throwStateError(
        'architecture_mode_required',
        'Architecture mode is required',
        'Provide mode (solo|auto|demiurge|orchestrator|boss|custom), restorePrevious: true, customRule, or strictRestrictions.',
      );
    }
    const rulePatch = opts.customRule !== undefined ? validateCustomArchitectureRulePatch(opts.customRule) : undefined;
    return this.commit((state) => {
      const current = normalizeArchitectureState(state.architecture);
      let nextMode: AgentArchitectureMode = current.mode;
      if (opts.restorePrevious === true) {
        nextMode = current.mode === 'solo' ? current.previousNonSoloMode ?? 'demiurge' : parsedMode ?? current.mode;
      } else if (parsedMode) {
        nextMode = parsedMode;
      }
      if (opts.strictRestrictions === true && !isStrictRestrictionsAllowedMode(nextMode)) {
        throwStateError(
          'strict_restrictions_not_allowed',
          'Strict restrictions cannot be enabled in Solo or Custom architecture mode.',
        );
      }
      if (nextMode === 'solo') {
        if (current.mode !== 'solo') {
          current.previousNonSoloMode = current.mode as Exclude<AgentArchitectureMode, 'solo'>;
        } else if (!current.previousNonSoloMode) {
          current.previousNonSoloMode = 'demiurge';
        }
      } else {
        delete current.previousNonSoloMode;
      }
      current.mode = nextMode;
      if (hasStrict) {
        if (opts.strictRestrictions === true && isStrictRestrictionsAllowedMode(nextMode)) {
          current.strictRestrictions = true;
        } else {
          delete current.strictRestrictions;
        }
      } else if (!isStrictRestrictionsAllowedMode(nextMode)) {
        delete current.strictRestrictions;
      }
      if (rulePatch !== undefined) {
        const baseRule = normalizeCustomArchitectureRule(
          current.customRule,
          createDefaultCustomArchitectureRule(),
        );
        current.customRule = normalizeCustomArchitectureRule(rulePatch, baseRule);
      } else if (nextMode === 'custom' && !current.customRule) {
        current.customRule = createDefaultCustomArchitectureRule();
      }
      state.architecture = normalizeArchitectureState(current);
      if (nextMode === 'boss') {
        const fallbackMain = deriveDefaultMainAgentState(state);
        const currentMain = normalizeMainAgentState(state.mainAgent, fallbackMain) ?? fallbackMain;
        state.mainAgent = { ...currentMain, operatingMode: 'packet_only' };
      }
      state.peerReview = normalizePeerReviewPolicy(state.peerReview);
    });
  }

  /** REQ-022 — update the persisted Custom architecture rule without changing mode. */
  setCustomArchitectureRule(patch: Record<string, unknown> | Partial<CustomArchitectureRule>): HubState {
    const rulePatch = validateCustomArchitectureRulePatch(patch);
    return this.commit((state) => {
      const current = normalizeArchitectureState(state.architecture);
      const baseRule = normalizeCustomArchitectureRule(current.customRule, createDefaultCustomArchitectureRule());
      current.customRule = normalizeCustomArchitectureRule(rulePatch, baseRule);
      state.architecture = current;
    });
  }

  /** REQ-023 — bounded peer-review policy switch (placeholder wired in Batch 1). */
  setPeerReviewPolicy(patch: Partial<PeerReviewPolicy> | Record<string, unknown>): HubState {
    const nextPatch = validatePeerReviewPatch(patch);
    return this.commit((state) => {
      const base = normalizePeerReviewPolicy(state.peerReview);
      state.peerReview = normalizePeerReviewPolicy(nextPatch, base);
    });
  }

  /** REQ-015 MVP2+ — normalized MainAgent state (derived lazily when not yet persisted). */
  getMainAgentState(): MainAgentState {
    const fallback = deriveDefaultMainAgentState(this.state);
    const current = normalizeMainAgentState(this.state.mainAgent, fallback) ?? fallback;
    return resolveArchitecturePolicy(this.state.architecture).dispatchOnly && current.operatingMode !== 'packet_only'
      ? { ...current, operatingMode: 'packet_only' as const }
      : current;
  }
  /** REQ-015 MVP2+ — public MainAgent view + takeover candidates + guard telemetry. */
  getMainAgentView(): MainAgentPublicSnapshot {
    return buildMainAgentView({ state: this.state, providers: this.visible, env: this.env ?? process.env, now: this.now() });
  }
  /** REQ-015 MVP2+ — switch operating mode (direct | packet_only) and clamp return-token cap. */
  setMainAgentOperatingMode(modeInput: unknown, opts: { maxReturnTokens?: number } = {}): { state: HubState; mainAgent: MainAgentPublicSnapshot } {
    const mode = normalizeMainAgentOperatingMode(modeInput);
    if (!mode) throwStateError('invalid_main_agent_mode', 'MainAgent operating mode must be "direct" or "packet_only".', 'Use one of: direct, packet_only.');
    if (resolveArchitecturePolicy(this.state.architecture).dispatchOnly && mode === 'direct') {
      throw new ContractViolationError(
        'BOSS_IMPLEMENTATION_FORBIDDEN',
        'BOSS architecture is dispatch-and-verify only; direct implementation is forbidden.',
        409,
        { mode: 'boss' },
      );
    }
    const state = this.commit((draft) => {
      const base = this.getMainAgentState();
      const maxReturnTokens = opts.maxReturnTokens !== undefined
        ? normalizeMainAgentMaxTokens(opts.maxReturnTokens, base.maxReturnTokens) : base.maxReturnTokens;
      draft.mainAgent = { ...base, operatingMode: mode, maxReturnTokens };
    });
    return { state, mainAgent: this.getMainAgentView() };
  }
  /** REQ-015 MVP2+ — lossless promote/switch takeover with Solo/DeepSeek guards re-checked. */
  takeoverMainAgent(payload: unknown, opts: { env?: NodeJS.ProcessEnv } = {}): {
    state: HubState; action: 'promote' | 'switch'; handoff: MainAgentHandoffPackage; mainAgent: MainAgentPublicSnapshot;
  } {
    const request = parseMainAgentTakeoverRequest(payload);
    const result = planMainAgentTakeover({
      current: this.getMainAgentState(), request, providers: this.visible, tasks: this.state.tasks, cooldowns: this.state.cooldowns,
      ...(this.state.disabledProviders ? { disabledProviders: this.state.disabledProviders } : {}),
      selectedModels: collectMainAgentSelectedModels(this.state),
      ...(this.state.architecture?.mode ? { architectureMode: this.state.architecture.mode } : {}),
      env: opts.env ?? this.env ?? process.env, now: this.now(),
    });
    const state = this.commit((draft) => { draft.mainAgent = result.nextState; });
    return { state, action: request.action, handoff: result.handoff, mainAgent: this.getMainAgentView() };
  }

  /** Atomically update a provider's credential/endpoint, reload configs, and return the public snapshot. */
  updateProviderConfig(providerId: string, patch: UpdateProviderConfigInput): HubPublicSnapshot {
    updateProviderConfigInFile(this.hubDir, providerId, patch);
    this.reloadConfigs();
    this.markProviderAvailable(providerId);
    return this.getPublicSnapshot();
  }

  /** Record a classified provider failure into the auto-recovering availability ledger. */
  recordProviderFailure(
    providerId: string,
    error: unknown,
    opts?: { fallbackKind?: string; retryAfterSec?: number; taskId?: string },
  ): import('./types').ProviderAvailabilityRecord | null {
    const key = normalizeProviderKey(providerId);
    if (!key) return null;
    // Concurrent busy/occupancy errors must never trigger long-term unavailability.
    if (isBusyOccupancyError(error, opts?.fallbackKind)) return null;
    const nowMs = this.now();
    const prior = this.state.providerAvailability?.[key];
    const recentlyHealthy = wasProviderRecentlyHealthy(key, this.state.tasks || [], nowMs);
    const classified = classifyProviderFailure(error, {
      fallbackKind: opts?.fallbackKind,
      retryAfterSec: opts?.retryAfterSec,
      priorFailureCount: prior?.failureCount ?? 0,
      recentlyHealthy,
    });
    let saved: import('./types').ProviderAvailabilityRecord | null = null;
    this.commit((draft) => {
      if (!draft.providerAvailability) draft.providerAvailability = {};
      saved = recordProviderUnavailableMap(
        draft.providerAvailability,
        {
          providerId: key,
          reason: classified.reason,
          detail: classified.detail,
          actionHint: classified.actionHint,
          recoverAfterSec: classified.recoverAfterSec,
          errorCode: classified.errorCode,
          taskId: opts?.taskId,
        },
        nowMs,
      );
    });
    return saved;
  }

  /** Mark a provider available again (called on task success, login recovery, or recheck). */
  markProviderAvailable(providerId: string): boolean {
    const key = normalizeProviderKey(providerId);
    if (!key || !this.state.providerAvailability?.[key]) return false;
    let cleared = false;
    this.commit((draft) => {
      cleared = clearProviderUnavailableMap(draft.providerAvailability, key);
      if (draft.providerAvailability && Object.keys(draft.providerAvailability).length === 0) {
        delete draft.providerAvailability;
      }
    });
    return cleared;
  }

  /** Acknowledge unavailable-provider HUD alerts (clears capsule badge + yellow banner, keeps provider detail notice). */
  acknowledgeProviderAlerts(providerIds?: string[]): { ok: true; acknowledged: number } {
    const nowMs = this.now();
    let acknowledged = 0;
    this.commit((draft) => {
      acknowledged = ackProviderAlertsMap(draft.providerAvailability, providerIds, nowMs);
    });
    return { ok: true, acknowledged };
  }

  /** Re-evaluate a provider's local login/credit preflight and restore it if clear. */
  recheckProviderAvailability(providerId: string): {
    ok: true;
    providerId: string;
    available: boolean;
    record: import('./types').ProviderAvailabilityRecord | null;
  } {
    const key = normalizeProviderKey(providerId);
    const nowMs = this.now();
    const stateWithoutPersisted = { ...this.state, providerAvailability: undefined };
    const preflight = evaluateProviderPreflight(key, stateWithoutPersisted, nowMs);
    if (!preflight.unavailable) {
      this.markProviderAvailable(key);
      return { ok: true, providerId: key, available: true, record: null };
    }
    let rec: import('./types').ProviderAvailabilityRecord | null = null;
    this.commit((draft) => {
      if (!draft.providerAvailability) draft.providerAvailability = {};
      rec = recordProviderUnavailableMap(
        draft.providerAvailability,
        {
          providerId: key,
          reason: preflight.reason ?? 'transient_failure',
          detail: preflight.detail,
          actionHint: preflight.actionHint,
          recoverAt: preflight.recoverAt ?? null,
        },
        nowMs,
      );
    });
    return { ok: true, providerId: key, available: false, record: rec };
  }

  /** Atomically append a new custom provider, reload configs, and return the public snapshot. */
  addProvider(input: AddProviderInput): HubPublicSnapshot {
    addProviderToConfigFile(this.hubDir, input);
    this.reloadConfigs();
    return this.getPublicSnapshot();
  }

  /**
   * Phase 2B — hard-delete a user-created provider and purge all of its references
   * from HubState. Built-in / custom_models / not-found ids are rejected with the
   * coded errors raised by `deleteProviderFromConfigFile` before any state mutation.
   */
  deleteProvider(providerId: string, opts?: DeleteProviderOptions): HubPublicSnapshot {
    const id = typeof providerId === 'string' ? providerId.trim() : '';
    const visible = this.visible.find((entry) => entry.id === id);
    if (visible?.source === 'custom_models') {
      throw new HubConfigError(
        'custom_models_readonly',
        'custom_models providers are read-only; disable in Hub or promote to a Hub provider instead',
        403,
      );
    }
    // Delegates to config: coded errors for builtin (403) / not-found (404) / invalid id (400).
    deleteProviderFromConfigFile(this.hubDir, providerId, opts);
    // Refresh configs from disk without emitting, so the single commit below flushes
    // a consistent snapshot carrying both fresh providers and the cleaned state.
    try {
      this.refreshConfigs();
    } catch {
      /* keep previous configs on reload failure */
    }
    this.commit((state) => {
      cleanupProviderState(state, id);
    });
    return this.getPublicSnapshot();
  }

  /** Enable or disable a provider (globally or scoped to a single session per REQ-039). */
  setProviderDisabled(providerId: string, disabled: boolean, sessionIdInput?: string | null): HubState {
    const id = typeof providerId === 'string' ? providerId.trim() : '';
    if (!id) return this.state;
    const sessionId = normalizeSessionId(sessionIdInput);
    if (sessionId) {
      const nowMs = this.now();
      return this.commit((state) => {
        if (!isObject(state.sessionSettings)) state.sessionSettings = {};
        const existing = isObject(state.sessionSettings[sessionId])
          ? (state.sessionSettings[sessionId] as SessionOverrideSettings)
          : undefined;
        const baseList = existing && Array.isArray(existing.disabledProviders)
          ? existing.disabledProviders
          : (state.disabledProviders ?? []);
        const set = new Set(baseList);
        if (disabled) set.add(id);
        else set.delete(id);
        state.sessionSettings[sessionId] = {
          ...(existing ?? {}),
          disabledProviders: [...set].sort(),
          updatedAt: nowMs,
        };
      });
    }
    return this.commit((state) => {
      const set = new Set(state.disabledProviders ?? []);
      if (disabled) set.add(id);
      else set.delete(id);
      state.disabledProviders = [...set].sort();
    });
  }

  /** REQ-055 — replace the user-defined low-privacy provider group (global list of provider IDs). */
  setLowPrivacyProviders(providerIds: unknown): HubState {
    if (!Array.isArray(providerIds)) {
      throwStateError(
        'invalid_low_privacy_providers',
        'providerIds must be an array',
        'Provide an array of provider IDs to include in the low-privacy group.',
      );
    }
    const normalized = sanitizeLowPrivacyProviders(providerIds);
    return this.commit((state) => {
      if (normalized.length > 0) state.lowPrivacyProviders = normalized;
      else delete state.lowPrivacyProviders;
    });
  }

  /**
   * REQ-055 — one-click disable/enable all low-privacy providers for one session only.
   * Never touches global disabledProviders or other sessions; effective resolution unions
   * the session's disabled list with global lowPrivacyProviders while the flag is true.
   */
  setLowPrivacyDisabled(disabled: boolean, sessionIdInput: string): HubState {
    const sessionId = normalizeSessionId(sessionIdInput);
    if (!sessionId) {
      throwStateError(
        'invalid_session_id',
        'Invalid session id',
        'Provide a non-empty sessionId up to 128 characters without control characters or reserved keys.',
      );
    }
    if (typeof disabled !== 'boolean') {
      throwStateError('invalid_low_privacy_disabled', 'disabled must be a boolean');
    }
    const nowMs = this.now();
    return this.commit((state) => {
      if (!isObject(state.sessionSettings)) {
        if (!disabled) return;
        state.sessionSettings = {};
      }
      const entries = state.sessionSettings;
      const existing = isObject(entries[sessionId])
        ? (entries[sessionId] as SessionOverrideSettings)
        : undefined;
      if (disabled) {
        entries[sessionId] = {
          ...(existing ?? {}),
          lowPrivacyDisabled: true,
          updatedAt: nowMs,
        };
        return;
      }
      if (!existing) return;
      const entry: SessionOverrideSettings = { ...existing, updatedAt: nowMs };
      delete entry.lowPrivacyDisabled;
      const hasArch = entry.architecture !== undefined && entry.architecture !== null;
      const hasRouting = entry.routing !== undefined && entry.routing !== null;
      const hasDisabled = Array.isArray(entry.disabledProviders);
      const hasPriority = entry.providerPriority !== undefined && entry.providerPriority !== null;
      const hasSwarm =
        entry.swarmEnabled === true ||
        typeof entry.swarmExclusiveWrite === 'boolean' ||
        typeof entry.swarmAllowWorkerSpawn === 'boolean';
      if (!hasArch && !entry.auto && !hasRouting && !hasDisabled && !hasPriority && !hasSwarm) {
        delete entries[sessionId];
        if (Object.keys(entries).length === 0) delete state.sessionSettings;
      } else {
        entries[sessionId] = entry;
      }
    });
  }

  /** REQ-059 — Read per-session Swarm settings (defaults: enabled=false, exclusiveWrite=true, allowWorkerSpawn=false). */
  getSessionSwarmSettings(sessionIdInput?: string | null): {
    enabled: boolean;
    exclusiveWrite: boolean;
    allowWorkerSpawn: boolean;
  } {
    const sessionId = normalizeSessionId(sessionIdInput);
    const entry =
      sessionId && isObject(this.state.sessionSettings)
        ? (this.state.sessionSettings[sessionId] as SessionOverrideSettings | undefined)
        : undefined;
    return {
      enabled: entry?.swarmEnabled === true,
      exclusiveWrite: typeof entry?.swarmExclusiveWrite === 'boolean' ? entry.swarmExclusiveWrite : true,
      allowWorkerSpawn: entry?.swarmAllowWorkerSpawn === true,
    };
  }

  /** REQ-059 — Update per-session Swarm toggle / policy switches (HUD / IPC only). */
  setSessionSwarmSettings(
    sessionIdInput: string | null | undefined,
    patch: { enabled?: boolean; exclusiveWrite?: boolean; allowWorkerSpawn?: boolean },
  ): HubState {
    const sessionId = normalizeSessionId(sessionIdInput);
    if (!sessionId) {
      throwStateError(
        'invalid_session_id',
        'Invalid session id',
        'Provide a non-empty sessionId up to 128 characters without control characters or reserved keys.',
      );
    }
    this.lastActiveSessionId = sessionId;
    const nowMs = this.now();
    return this.commit((state) => {
      if (!isObject(state.sessionSettings)) state.sessionSettings = {};
      const entries = state.sessionSettings;
      const existing = isObject(entries[sessionId])
        ? (entries[sessionId] as SessionOverrideSettings)
        : undefined;
      const entry: SessionOverrideSettings = { ...(existing ?? {}), updatedAt: nowMs };
      if (typeof patch.enabled === 'boolean') {
        if (patch.enabled) entry.swarmEnabled = true;
        else delete entry.swarmEnabled;
      }
      if (typeof patch.exclusiveWrite === 'boolean') {
        if (patch.exclusiveWrite === false) entry.swarmExclusiveWrite = false;
        else delete entry.swarmExclusiveWrite;
      }
      if (typeof patch.allowWorkerSpawn === 'boolean') {
        if (patch.allowWorkerSpawn) entry.swarmAllowWorkerSpawn = true;
        else delete entry.swarmAllowWorkerSpawn;
      }
      const hasAny =
        (entry.architecture !== undefined && entry.architecture !== null) ||
        entry.auto !== undefined ||
        (entry.routing !== undefined && entry.routing !== null) ||
        Array.isArray(entry.disabledProviders) ||
        (entry.providerPriority !== undefined && entry.providerPriority !== null) ||
        entry.lowPrivacyDisabled === true ||
        entry.swarmEnabled === true ||
        typeof entry.swarmExclusiveWrite === 'boolean' ||
        typeof entry.swarmAllowWorkerSpawn === 'boolean';
      if (!hasAny) {
        delete entries[sessionId];
        if (Object.keys(entries).length === 0) delete state.sessionSettings;
      } else {
        entries[sessionId] = entry;
      }
    });
  }

  /** REQ-059 — Return the most recently touched Swarm session id (in-memory). */
  getLastActiveSessionId(): string | null {
    return this.lastActiveSessionId;
  }

  /** REQ-059 — Return all session ids that currently have Swarm enabled. */
  getSwarmEnabledSessions(): string[] {
    const entries = isObject(this.state.sessionSettings) ? this.state.sessionSettings : null;
    if (!entries) return [];
    const out: string[] = [];
    for (const [sid, raw] of Object.entries(entries)) {
      if (isObject(raw) && (raw as SessionOverrideSettings).swarmEnabled === true) {
        out.push(sid);
      }
    }
    return out;
  }

  /** Update the user-defined subagent provider priority order and enabled flag (global or per-session REQ-039). */
  setProviderPriority(patch: Partial<ProviderPriorityConfig>, sessionIdInput?: string | null): HubState {
    const sessionId = normalizeSessionId(sessionIdInput);
    if (sessionId) {
      const nowMs = this.now();
      return this.commit((state) => {
        if (!isObject(state.sessionSettings)) state.sessionSettings = {};
        const existing = isObject(state.sessionSettings[sessionId])
          ? (state.sessionSettings[sessionId] as SessionOverrideSettings)
          : undefined;
        const current = sanitizeProviderPriority(existing?.providerPriority ?? state.providerPriority);
        const nextEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled;
        const nextOrder =
          patch.order !== undefined ? sanitizeProviderPriorityOrder(patch.order) : current.order;
        state.sessionSettings[sessionId] = {
          ...(existing ?? {}),
          providerPriority: { enabled: nextEnabled, order: nextOrder },
          updatedAt: nowMs,
        };
      });
    }
    return this.commit((state) => {
      const current = sanitizeProviderPriority(state.providerPriority);
      const nextEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled;
      const nextOrder =
        patch.order !== undefined ? sanitizeProviderPriorityOrder(patch.order) : current.order;
      state.providerPriority = { enabled: nextEnabled, order: nextOrder };
    });
  }

  /** Set or clear a per-subagent model override policy. */
  setSubagentOverride(subagentKey: string, policy: SubagentOverridePolicy | null): HubState {
    return this.commit((state) => {
      if (!subagentKey) return;
      if (!state.subagentOverrides) state.subagentOverrides = {};
      if (policy == null || policy.mode === 'inherit') {
        delete state.subagentOverrides[subagentKey];
        if (state.subagentDefaults) {
          delete state.subagentDefaults[subagentKey];
          if (Object.keys(state.subagentDefaults).length === 0) delete state.subagentDefaults;
        }
        return;
      }
      if (policy.mode === 'free_then_cheap') {
        delete state.subagentOverrides[subagentKey];
        const clean: SubagentDefaultPolicy = { strategy: 'free_then_cheap' };
        if (isThinkingLevel(policy.thinkingLevel)) clean.thinkingLevel = policy.thinkingLevel;
        if (!state.subagentDefaults) state.subagentDefaults = {};
        state.subagentDefaults[subagentKey] = clean;
        return;
      }
      if (policy.mode === 'lock' || policy.mode === 'fixed') {
        const clean: SubagentOverridePolicy = { mode: 'lock' };
        if (typeof policy.target === 'string') clean.target = policy.target;
        if (isThinkingLevel(policy.thinkingLevel)) clean.thinkingLevel = policy.thinkingLevel;
        state.subagentOverrides[subagentKey] = clean;
        if (state.subagentDefaults) {
          delete state.subagentDefaults[subagentKey];
          if (Object.keys(state.subagentDefaults).length === 0) delete state.subagentDefaults;
        }
      }
    });
  }

  /** Set or clear a per-subagent default routing strategy. */
  setSubagentDefault(subagentKey: string, policy: SubagentDefaultPolicy | null): HubState {
    return this.commit((state) => {
      if (!subagentKey) return;
      if (policy == null) {
        if (state.subagentDefaults) {
          delete state.subagentDefaults[subagentKey];
          if (Object.keys(state.subagentDefaults).length === 0) delete state.subagentDefaults;
        }
        return;
      }
      if (!isSubagentDefaultStrategy(policy.strategy)) return;
      const clean: SubagentDefaultPolicy = { strategy: policy.strategy };
      if (isThinkingLevel(policy.thinkingLevel)) clean.thinkingLevel = policy.thinkingLevel;
      if (!state.subagentDefaults) state.subagentDefaults = {};
      state.subagentDefaults[subagentKey] = clean;
    });
  }

  setCooldown(nodeKey: string, entry: CooldownEntry): HubState {
    const nowMs = this.now();
    return this.commit((state) => {
      state.cooldowns[nodeKey] = entry;
      if (nodeKey.endsWith(':*')) {
        const untilMs = Date.parse(entry.until);
        if (Number.isFinite(untilMs) && untilMs <= nowMs) {
          clearProviderUnavailableMap(state.providerAvailability, nodeKey.slice(0, -2));
        }
      }
    });
  }

  /** REQ-056 — clear all active cooldowns for a provider / IDE worker node keys. */
  clearCooldownsForProvider(providerId: string): boolean {
    const id = typeof providerId === 'string' ? providerId.trim() : '';
    if (!id) return false;
    let changed = false;
    for (const key of Object.keys(this.state.cooldowns)) {
      if (key === id || key.startsWith(`${id}:`)) {
        delete this.state.cooldowns[key];
        changed = true;
      }
    }
    if (changed) this.commit(() => undefined);
    return changed;
  }

  clearExpiredCooldowns(): boolean {
    const now = this.now();
    let changed = false;
    for (const [key, entry] of Object.entries(this.state.cooldowns)) {
      const until = Date.parse(entry.until);
      if (!Number.isFinite(until) || until <= now) {
        delete this.state.cooldowns[key];
        changed = true;
      }
    }
    if (changed) this.commit(() => undefined);
    return changed;
  }

  isCoolingDown(nodeKey: string): boolean {
    const entry = this.state.cooldowns[nodeKey];
    if (!entry) return false;
    const until = Date.parse(entry.until);
    return Number.isFinite(until) && until > this.now();
  }

  updateQuota(snapshot: ProviderQuotaSnapshot): HubState {
    return this.commit((state) => {
      state.quotas[snapshot.providerId] = snapshot;
      if (
        snapshot.providerId === 'deepseek' &&
        typeof snapshot.balance === 'number' &&
        Number.isFinite(snapshot.balance)
      ) {
        state.deepseek.balanceCny = snapshot.balance;
      }
    });
  }

  /** Contract UI v3.6 §2 — atomically sync live DeepSeek balance into state + quotas. */
  syncDeepseekBalance(
    balanceCny: number | null,
    patch: Partial<ProviderQuotaSnapshot> = {},
  ): HubState {
    return this.commit((state) => {
      const hasBalance = typeof balanceCny === 'number' && Number.isFinite(balanceCny);
      if (hasBalance) state.deepseek.balanceCny = balanceCny as number;
      if (!hasBalance && patch.balance === undefined) return;
      const prev = state.quotas.deepseek;
      const next: ProviderQuotaSnapshot = {
        ...(prev ?? {}),
        providerId: 'deepseek',
        driver: patch.driver ?? prev?.driver ?? 'balance_api',
        status: patch.status ?? prev?.status ?? 'ok',
        source: patch.source ?? prev?.source ?? 'deepseek_monitor',
        currency: patch.currency ?? prev?.currency ?? 'CNY',
        updatedAt: patch.updatedAt ?? new Date(this.now()).toISOString(),
        ...(hasBalance ? { balance: balanceCny as number } : {}),
        ...(patch.balance !== undefined ? { balance: patch.balance } : {}),
      };
      state.quotas.deepseek = next;
    });
  }

  upsertTask(task: TaskSnapshot): HubState {
    return this.commit((state) => {
      const index = state.tasks.findIndex((t) => t.taskId === task.taskId);
      // Zero-body guard + bounded/redacted prompt/thinking/messages for persistence.
      const sanitized = sanitizeTaskForStorage(task, { nowIso: iso(this.now()) });
      const trimmed: TaskSnapshot = { ...sanitized, logs: boundTaskLogs(sanitized.logs) };
      if (index < 0) state.tasks.push(trimmed);
      else state.tasks[index] = trimmed;
      if (state.tasks.length > MAX_TASKS) state.tasks = state.tasks.slice(-MAX_TASKS);
    });
  }

  findTask(taskId: string): TaskSnapshot | undefined {
    const task = this.state.tasks.find((t) => t.taskId === taskId);
    return task ? sanitizeTaskForStorage(task, { nowIso: iso(this.now()) }) : undefined;
  }

  appendTaskLog(taskId: string, line: string): void {
    const task = this.state.tasks.find((t) => t.taskId === taskId);
    if (!task) return;
    const sanitizedLine = sanitizeHistoryLogLine(line);
    if (sanitizedLine === null) return;
    task.logs = boundTaskLogs([...task.logs, sanitizedLine]);
    task.updatedAt = iso(this.now());
    this.schedulePersist();
    this.flush();
  }

  emitFlash(event: Omit<HubFlashEvent, 'timestamp'>): HubFlashEvent {
    const full: HubFlashEvent = { ...event, timestamp: this.now() };
    for (const fn of this.flashListeners) {
      try {
        fn(full);
      } catch {
        /* isolated */
      }
    }
    return full;
  }

  /** Reload config files from disk into memory without emitting events. */
  private refreshConfigs(): void {
    this.configs = loadHubConfigs(this.hubDir);
    this.compaction = normalizeCompactionConfig({
      ...this.configs.compaction,
      ...(this.compactionOverride ?? {}),
    });
    this.visible = this.computeVisible();
  }

  reloadConfigs(): void {
    try {
      this.refreshConfigs();
      this.flush();
    } catch {
      /* keep previous configs on reload failure */
    }
  }

  onStateChange(fn: (snapshot: HubPublicSnapshot) => void): () => void {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  onSchemaDirty(fn: (reason: string, snapshot: HubPublicSnapshot) => void): () => void {
    this.schemaListeners.add(fn);
    return () => this.schemaListeners.delete(fn);
  }

  onFlash(fn: (event: HubFlashEvent) => void): () => void {
    this.flashListeners.add(fn);
    return () => this.flashListeners.delete(fn);
  }

  dispose(): void {
    this.flushPendingPersist();
    this.disposed = true;
    this.watcher?.close();
    this.watcher = null;
    this.stateListeners.clear();
    this.schemaListeners.clear();
    this.flashListeners.clear();
  }
}

// ───────────────────────────── runtime.json ─────────────────────────────

function lstatOrNull(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

/** Read runtime.json safely (returns null if missing, symlink, or invalid). */
export function readRuntimeFile(hubDir: string): HubRuntimeInfo | null {
  const file = path.join(hubDir, 'runtime.json');
  const stat = lstatOrNull(file);
  if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.size > 8192) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<HubRuntimeInfo>;
    if (
      parsed?.version !== 1 ||
      typeof parsed.port !== 'number' ||
      typeof parsed.pid !== 'number' ||
      typeof parsed.instance !== 'string' ||
      typeof parsed.token !== 'string'
    ) {
      return null;
    }
    return parsed as HubRuntimeInfo;
  } catch {
    return null;
  }
}

/** Atomically write runtime.json (mode 0o600). Rejects symlinked targets. */
export function writeRuntimeFile(hubDir: string, info: HubRuntimeInfo): string {
  const file = path.join(hubDir, 'runtime.json');
  fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
  const existing = lstatOrNull(file);
  if (existing && existing.isSymbolicLink()) throw new Error('Refusing to write runtime.json: symlink detected');
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(info, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
  return file;
}

/** Remove runtime.json only when it belongs to `instance` (or when no instance is given). */
export function removeRuntimeFile(hubDir: string, instance?: string): void {
  const file = path.join(hubDir, 'runtime.json');
  const stat = lstatOrNull(file);
  if (!stat || stat.isSymbolicLink()) return;
  if (instance) {
    try {
      const current = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<HubRuntimeInfo>;
      if (current.instance && current.instance !== instance) return;
    } catch {
      return;
    }
  }
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
}

export { createDefaultProvidersConfig, createDefaultTiersConfig };
export { isProviderDisabled } from './types';
