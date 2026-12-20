/**
 * REQ-015 MVP2+ 鈥?unified MainAgent role, lossless subagent -> main takeover,
 * packet-only operating mode and context-minimized returns.
 *
 * Pure logic + persistence normalizers (no network / CLI / Electron imports).
 * Reuses Contract v1 guards/compaction helpers and never bypasses Solo/DeepSeek guards.
 */
import { DEFAULT_COMPACT_RETURN_MAX_TOKENS, estimateTokens } from './contextCompactor';
import {
  CONTRACT_VERSION,
  ContractViolationError,
  assertDispatchAllowed,
  isDeepSeekTarget,
  isSoloModeActive,
  sanitizeContractText,
  summarizeContractText,
  type ArtifactRef,
  type SubagentReport,
  type TaskPacket,
} from './contractV1';
import {
  WORKBUDDY_PERMISSION_MODES,
  type AgentArchitectureMode,
  type CooldownEntry,
  type HubState,
  type MainAgentCandidateView,
  type MainAgentHandoffSummary,
  type MainAgentIdentity,
  type MainAgentOperatingMode,
  type MainAgentPermissions,
  type MainAgentPublicSnapshot,
  type MainAgentStandby,
  type MainAgentState,
  type MainAgentTaskBinding,
  type MainAgentWriteDomainLease,
  type ProviderDriver,
  type SubagentCheckpoint,
  type TaskSnapshot,
  type ThinkingLevel,
  type VisibleProviderSummary,
  type WorkbuddyPermissionMode,
} from './types';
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
export interface ListMainAgentCandidatesInput {
  providers: VisibleProviderSummary[];
  disabledProviders?: string[];
  cooldowns?: Record<string, CooldownEntry>;
  selectedModels?: Record<string, string>;
  currentProviderId?: string;
  currentModelId?: string;
  now?: number;
}
export interface EvaluateMainAgentPermissionInput {
  current?: MainAgentPermissions | null;
  requested?: { mode?: string; grantedPaths?: string[] } | null;
  baselinePaths?: string[];
  reauthorizeBypass?: boolean;
}
export interface EvaluateMainAgentPermissionResult {
  permissions: MainAgentPermissions;
  downgradedBypass: boolean;
  bypassReauthorized: boolean;
}
export interface MainAgentTakeoverTarget {
  providerId: string;
  modelId?: string;
  label?: string;
  thinkingLevel?: ThinkingLevel;
  sessionId?: string;
  prompt?: string;
  cwd?: string;
}
export interface MainAgentTakeoverRequest {
  action: 'promote' | 'switch';
  target: MainAgentTakeoverTarget;
  permissions?: { mode?: string; grantedPaths?: string[] };
  reauthorizeBypass: boolean;
  compactedSummary: string;
  decisions: string[];
  maxReturnTokens?: number;
  sessionSnapshot?: Partial<SubagentCheckpoint>;
}
export interface MainAgentLockTransition {
  cwd: string;
  fromOwner: string;
  toOwner: string;
  steps: ['freeze', 'release', 'reacquire'];
}
export interface MainAgentHandoffPackage {
  handoffId: string;
  action: 'promote' | 'switch';
  fromRole: 'subagent';
  toRole: 'main';
  from: MainAgentIdentity;
  to: MainAgentIdentity;
  previousMain: MainAgentStandby;
  sessionSnapshot: SubagentCheckpoint;
  openPackets: MainAgentTaskBinding[];
  decisions: string[];
  writeDomains: MainAgentWriteDomainLease[];
  lockTransitions: MainAgentLockTransition[];
  permissions: MainAgentPermissions;
  quotaContext: { remainingCredits?: number; freeQuotaRemainingPct?: number; cooldowns: string[] };
  compactedSummary: string;
  compactedTokens: number;
  contractVersion: string;
  soloGuard: { active: boolean; architectureMode: AgentArchitectureMode };
  deepseekGuard: { passed: boolean; previousMainForbiddenAsSubagent: boolean; targetForbidden: boolean };
}
export interface MainAgentTakeoverInput {
  current: MainAgentState;
  request: MainAgentTakeoverRequest;
  providers: VisibleProviderSummary[];
  tasks?: TaskSnapshot[];
  cooldowns?: Record<string, CooldownEntry>;
  disabledProviders?: string[];
  selectedModels?: Record<string, string>;
  architectureMode?: AgentArchitectureMode;
  env?: NodeJS.ProcessEnv;
  now?: number;
}
export interface MainAgentTakeoverResult {
  nextState: MainAgentState;
  handoff: MainAgentHandoffPackage;
}
export interface MainAgentCompactReturn {
  mode: 'packet_only';
  contractVersion: string;
  packetId: string;
  taskId: string;
  sessionId?: string;
  status: SubagentReport['status'];
  accepted: boolean;
  reasons: string[];
  summary: string;
  tokenEstimate: number;
  maxTokens: number;
  truncated: boolean;
  changedPaths: string[];
  diffHash: string;
  artifacts: ArtifactRef[];
  tokens: { input: number; output: number; cached?: number };
  failure?: SubagentReport['failure'];
  nextAction: 'continue' | 'retry' | 'escalate' | 'done';
  decisions?: string[];
}

export {
  assertMainAgentPacketDispatchAllowed,
  buildMainAgentCompactReturn,
  buildMainAgentView,
  collectMainAgentSelectedModels,
  createDefaultMainAgentPermissions,
  createDefaultMainAgentState,
  deriveDefaultMainAgentState,
  evaluateMainAgentPermissions,
  listMainAgentCandidates,
  mainAgentOwnerKey,
  normalizeMainAgentMaxTokens,
  normalizeMainAgentOperatingMode,
  normalizeMainAgentPath,
  normalizeMainAgentState,
  parseMainAgentTakeoverRequest,
  planMainAgentTakeover,
} from './stateStore';
