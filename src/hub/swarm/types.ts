/**
 * REQ-059 — Subject Harness Swarm types, policy defaults, and error codes.
 * Node stdlib only; no Electron imports.
 */

export type SwarmMemberStatus = 'waiting' | 'working' | 'done' | 'blocked' | 'killed';
export type SwarmRunStatus = 'running' | 'completed' | 'stopped' | 'failed' | 'timeout';
export type SwarmMessageKind =
  | 'brief'
  | 'update'
  | 'question'
  | 'handoff'
  | 'review'
  | 'blocker'
  | 'done';

export interface SwarmPolicy {
  /** Default true: concurrent writers must have disjoint writeDomain / allowedPaths. */
  exclusiveWrite: boolean;
  /** Default false: only Main Agent may add/remove members unless toggled on. */
  allowWorkerSpawn: boolean;
  /** Maximum concurrently working members in one Swarm run (default 3). */
  maxParallel: number;
  /** Total member hard cap per Swarm run (default 6). */
  maxMembers: number;
  /** Max helpers a single primary worker (depth=0) may spawn (default 2). */
  maxHelpersPerWorker: number;
  /** Max consecutive back-and-forth ping-pong rounds between any pair (default 3). */
  maxPingPongRounds: number;
  /** Global message budget per Swarm run (default 24). */
  maxMessages: number;
  /** Overall Swarm run timeout in ms (default 15 minutes). */
  timeoutMs: number;
}

export const DEFAULT_SWARM_POLICY: Readonly<SwarmPolicy> = Object.freeze({
  exclusiveWrite: true,
  allowWorkerSpawn: false,
  maxParallel: 3,
  maxMembers: 6,
  maxHelpersPerWorker: 2,
  maxPingPongRounds: 3,
  maxMessages: 24,
  timeoutMs: 15 * 60 * 1000,
});

export interface SwarmMessage {
  seq: number;
  ts: number;
  from: string;
  to: string[];
  kind: SwarmMessageKind;
  text: string;
  artifacts?: string[];
}

export interface SwarmMemberSpec {
  name: string;
  role: string;
  brief: string;
  provider?: string;
  tier?: 'tier_fast' | 'tier_standard' | 'tier_reasoning';
  readOnly?: boolean;
  writeDomain?: string;
  allowedPaths?: string[];
  permissionMode?: string;
}

export interface SwarmMemberState {
  name: string;
  role: string;
  brief: string;
  provider?: string;
  tier: 'tier_fast' | 'tier_standard' | 'tier_reasoning';
  depth: 0 | 1;
  parentName?: string;
  spawnedHelpers: string[];
  readOnly: boolean;
  writeDomain: string;
  allowedPaths: string[];
  status: SwarmMemberStatus;
  currentActivity: string;
  lastSeenSeq: number;
  sessionId?: string;
  turns: number;
  updatedAt: number;
  error?: string;
}

export interface SwarmMemberPublicSummary {
  name: string;
  role: string;
  provider?: string;
  tier: string;
  depth: 0 | 1;
  parentName?: string;
  readOnly: boolean;
  writeDomain: string;
  allowedPaths: string[];
  status: SwarmMemberStatus;
  currentActivity: string;
  turns: number;
  updatedAt: number;
  error?: string;
}

export interface SwarmRunPublicSummary {
  runId: string;
  sessionId: string;
  title: string;
  goal: string;
  status: SwarmRunStatus;
  policy: SwarmPolicy;
  messageCount: number;
  maxMessages: number;
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
  stopReason?: string;
  members: SwarmMemberPublicSummary[];
  recentMessages: SwarmMessage[];
}

export interface SwarmPublicSnapshot {
  activeRuns: SwarmRunPublicSummary[];
  recentRuns: SwarmRunPublicSummary[];
}

export interface SwarmCapabilitiesSummary {
  enabled: boolean;
  exclusiveWrite: boolean;
  allowWorkerSpawn: boolean;
  activeRuns: number;
  excludedDrivers: string[];
  hint?: string;
}

export type SwarmErrorCode =
  | 'SWARM_DISABLED'
  | 'SWARM_SOLO_FORBIDDEN'
  | 'SWARM_SESSION_LIMIT'
  | 'SWARM_IDE_EXCLUDED'
  | 'SWARM_WRITE_CONFLICT'
  | 'SWARM_SPAWN_FORBIDDEN'
  | 'SWARM_SPAWN_DEPTH_EXCEEDED'
  | 'SWARM_HELPER_LIMIT'
  | 'SWARM_MEMBER_LIMIT'
  | 'SWARM_PRIVILEGE_ESCALATION'
  | 'SWARM_MESSAGE_LIMIT'
  | 'SWARM_PINGPONG_LIMIT'
  | 'SWARM_INVALID_INPUT'
  | 'SWARM_NOT_FOUND';

export class SwarmError extends Error {
  readonly code: SwarmErrorCode;
  readonly status: number;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: SwarmErrorCode,
    message: string,
    options: { status?: number; hint?: string; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = 'SwarmError';
    this.code = code;
    this.status = options.status ?? 400;
    this.hint = options.hint;
    this.details = options.details;
  }
}

export const SWARM_EXCLUDED_DRIVERS: ReadonlySet<string> = new Set(['ide', 'ide_cdp']);

/** IDE-type subagents execute in external IDEs and are excluded from Swarm mode. */
export function isSwarmExcludedDriver(driver?: string, category?: string): boolean {
  if (typeof driver === 'string' && SWARM_EXCLUDED_DRIVERS.has(driver.trim().toLowerCase())) {
    return true;
  }
  if (typeof category === 'string' && category.trim().toLowerCase() === 'ide') {
    return true;
  }
  return false;
}

export function normalizeSwarmPolicy(raw?: Partial<SwarmPolicy>): SwarmPolicy {
  const clamp = (val: unknown, fallback: number, min: number, max: number): number => {
    const num = typeof val === 'number' && Number.isFinite(val) ? Math.floor(val) : fallback;
    return Math.max(min, Math.min(max, num));
  };
  return {
    exclusiveWrite: typeof raw?.exclusiveWrite === 'boolean' ? raw.exclusiveWrite : DEFAULT_SWARM_POLICY.exclusiveWrite,
    allowWorkerSpawn: typeof raw?.allowWorkerSpawn === 'boolean' ? raw.allowWorkerSpawn : DEFAULT_SWARM_POLICY.allowWorkerSpawn,
    maxParallel: clamp(raw?.maxParallel, DEFAULT_SWARM_POLICY.maxParallel, 1, 6),
    maxMembers: clamp(raw?.maxMembers, DEFAULT_SWARM_POLICY.maxMembers, 2, 8),
    maxHelpersPerWorker: clamp(raw?.maxHelpersPerWorker, DEFAULT_SWARM_POLICY.maxHelpersPerWorker, 0, 4),
    maxPingPongRounds: clamp(raw?.maxPingPongRounds, DEFAULT_SWARM_POLICY.maxPingPongRounds, 1, 6),
    maxMessages: clamp(raw?.maxMessages, DEFAULT_SWARM_POLICY.maxMessages, 4, 100),
    timeoutMs: clamp(raw?.timeoutMs, DEFAULT_SWARM_POLICY.timeoutMs, 10_000, 30 * 60 * 1000),
  };
}
