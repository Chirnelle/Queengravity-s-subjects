/**
 * Shared types for Subject Harness Router Memory, Telemetry, Weighting,
 * Capability Circuit Breaker, Pitfall Memory, and Context Budget Guard.
 *
 * Pure TypeScript types; zero I/O, zero Electron imports.
 */

export type UserBillingTag = 'free_verified' | 'paid_subscription' | 'paid_payg' | 'unknown';

export interface ProviderBillingProfile {
  /** User-declared real billing status (overrides catalog `is_free` & regex heuristics). */
  userBillingTag: UserBillingTag;
  /** Optional monthly subscription spend in USD for amortized weighting. */
  monthlySubscriptionUsd?: number;
  /** Optional cost sensitivity multiplier (0 = ignore cost, 1 = default, 2 = aggressive cost saving). */
  costSensitivity?: number;
  /** Optional short user note (e.g., "company card", "prepaid credits"). */
  note?: string;
  /** Explicit user declaration that this provider (free or paid) includes a daily-resetting allowance/quota. */
  hasDailyAllowance?: boolean;
  /** Optional IANA timezone for daily allowance reset (e.g. "Asia/Shanghai", "UTC"). */
  dailyResetTimezone?: string;
  /** Whether credit pools for this provider are gifted/free credits or paid credits ('auto' treats CLI credits as gifted). */
  creditOrigin?: 'gifted' | 'paid' | 'auto';
  updatedAt?: string;
}

export type RouterTaskType =
  | 'coding'
  | 'retrieval'
  | 'refactoring'
  | 'analysis'
  | 'reasoning'
  | 'web_research'
  | 'general';

export type RouterTaskComplexity = 'light' | 'medium' | 'heavy';

export type FaultLayer = 'infra_transient' | 'capability_failure' | 'policy_guard';

export type ClassifiedErrorType =
  // L1: infra_transient — short backoff / key rotation / provider switch only; NEVER pollutes Q/R
  | 'rate_limit_429'
  | 'network_timeout'
  | 'provider_5xx'
  | 'quota_exhausted_402'
  | 'auth_config'
  | 'cli_unavailable'
  | 'provider_busy'
  // L2: capability_failure — updates Q/R EMA, capability circuit breaker, and pitfalls
  | 'context_overflow'
  | 'tool_schema'
  | 'tool_loop'
  | 'max_turns_exhausted'
  | 'logic_fail'
  | 'verify_failed'
  | 'empty_output'
  | 'contract_violation'
  // Policy / user abort — neutral
  | 'precheck_rejected_budget'
  | 'user_aborted';

export type RunOutcomeKind =
  | 'success'
  | 'partial'
  | 'failed'
  | 'overflow'
  | 'aborted'
  | 'rejected_budget';

export interface RunTelemetryRecord {
  runId: string;
  traceId?: string;
  sessionId: string;
  subagentId: string; // canonical "<providerId>:<modelId>"
  providerId: string;
  modelId: string;
  driver: string;
  toolName: string;
  taskType: RouterTaskType;
  complexity: RouterTaskComplexity;
  promptFingerprint?: string;
  billingTagSnapshot: UserBillingTag;

  inputTokens: number;
  peakContextTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  cachedInputTokens: number;
  contextLimit: number;
  expansionRatio: number;
  peakUtilization: number;

  turnsUsed: number;
  maxTurnsBudget?: number;
  toolCalls: number;
  toolErrorCount: number;
  toolSchemaErrorCount: number;
  emptySearchCount: number;
  repeatedCallCount: number;
  compactionCount: number;
  toolTruncationCount: number;

  outcome: RunOutcomeKind;
  faultLayer: FaultLayer | null;
  errorType: ClassifiedErrorType | null;
  errorFingerprint?: string;
  errorMessageRedacted?: string;

  qualityScore: number | null;
  qualitySignals?: Record<string, number | boolean | string>;
  reworkDetected?: boolean;
  retrievalCited?: boolean | null;
  verifyStatus?: 'passed' | 'failed' | 'skipped' | null;
  estimatedCostUsd: number;
  latencyMs: number;
  createdAtMs: number;
}

export interface SubagentProfileRecord {
  subagentId: string;
  taskType: RouterTaskType;
  providerId: string;
  modelId: string;
  configFingerprint: string;

  sampleCount: number;
  successCount: number;
  capFailureCount: number;
  overflowCount: number;

  qualityEma: number;
  capErrorRateEma: number;
  expansionEma: number;
  expansionP90Est: number;
  latencyMsEma: number;
  costUsdEma: number;
  toolErrorRateEma: number;

  lastRunAtMs: number;
  updatedAtMs: number;
}

export interface PitfallRecord {
  pitfallId: string;
  subagentId: string;
  taskType: string; // RouterTaskType | '*'
  errorType: ClassifiedErrorType;
  patternKey: string;
  ruleText: string; // <= 20 CJK chars / <= 60 ASCII chars
  evidenceCount: number;
  confidence: number;
  source: 'rule_template' | 'small_llm' | 'manual';
  status: 'active' | 'decayed' | 'resolved';
  lastTriggeredAtMs: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export type CapabilityCircuitPhase = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CapabilityCircuitState {
  circuitKey: string;
  state: CapabilityCircuitPhase;
  consecutiveCapFailures: number;
  openedAtMs: number;
  cooldownMs: number;
  halfOpenProbing: boolean;
  lastErrorType?: string | null;
  updatedAtMs: number;
}

export interface RoutingDecisionRecord {
  decisionId: string;
  runId?: string | null;
  sessionId: string;
  taskType: RouterTaskType;
  estInputTokens: number;
  policyName: string;
  selectedSubagentId: string;
  selectedWeight: number;
  propensityScore: number;
  candidatesSnapshotJson: string;
  budgetGuardAction: 'allow' | 'allow_clamped' | 'reject_budget';
  createdAtMs: number;
}

export type RouterWeightStrategy = 'balanced' | 'free_first' | 'quality_first' | 'low_latency';

export interface RoutingFeatureContext {
  taskType: RouterTaskType;
  complexity: RouterTaskComplexity;
  estInputTokens: number;
  fileCount: number;
  isWriteTask: boolean;
  requiresWeb: boolean;
  strategy: RouterWeightStrategy;
}

export interface ResolvedBillingInfo {
  tag: UserBillingTag;
  /** True only when user verified free or local model with zero real spend. */
  isRealFree: boolean;
  /** True when user declared paid_subscription or paid_payg. */
  isRealPaid: boolean;
  costSensitivity: number;
  /** Cost utility in [0, 1] where 1.0 = zero real spend, lower = higher real spend. */
  costUtility: number;
  estimatedRunCostUsd: number;
}

export interface PolicyScoreComponents {
  quality: number;
  reliability: number;
  headroom: number;
  cost: number;
  latency: number;
  explore: number;
  circuitMultiplier: number;
}

export interface PolicyScoreResult {
  weight: number;
  propensity: number;
  components: PolicyScoreComponents;
}

export interface ContextBudgetRejection {
  ok: false;
  status: 'rejected_budget';
  code: 'PRECHECK_CONTEXT_OVERFLOW_RISK';
  target_subagent: string;
  task_type: RouterTaskType;
  metrics: {
    estimated_input_tokens: number;
    historical_expansion_ratio: number;
    predicted_peak_tokens: number;
    context_limit: number;
    safe_threshold_tokens: number;
    recommended_max_input_tokens: number;
  };
  suggested_actions: Array<{
    action: 'split_task' | 'compress_first' | 'switch_large_window';
    detail: string;
  }>;
}

export interface ContextBudgetDecision {
  action: 'allow' | 'allow_clamped' | 'reject_budget';
  predictedPeakTokens: number;
  safeThresholdTokens: number;
  expansionRatioUsed: number;
  maxTurnsBudget: number;
  maxToolOutputChars: number;
  rejection?: ContextBudgetRejection;
}

export interface RoutingCardPayload {
  version: 1;
  generatedAtMs: number;
  cardHash: string;
  estimatedTokens: number;
  text: string;
  entries: Array<{
    subagentId: string;
    billingLabel: string;
    codingScore: number;
    retrievalScore: number;
    safeInputTokens: number;
    status: string;
    pitfall?: string;
  }>;
}

export interface RouterMemoryConfig {
  enabled: boolean;
  precheckGuardMode: 'off' | 'warn' | 'enforce';
  routingMode: 'shadow' | 'active';
  policy: 'ema_ucb_v1' | 'linucb_v1';
  pitfallsEnabled: boolean;
  emaAlpha: number;
  safeContextRatio: number;
  clampContextRatio: number;
  retentionDays: number;
  maxRunsRows: number;
}

export const DEFAULT_ROUTER_MEMORY_CONFIG: Readonly<RouterMemoryConfig> = Object.freeze({
  enabled: true,
  precheckGuardMode: 'enforce',
  routingMode: 'active',
  policy: 'ema_ucb_v1',
  pitfallsEnabled: true,
  emaAlpha: 0.25,
  safeContextRatio: 0.75,
  clampContextRatio: 0.60,
  retentionDays: 30,
  maxRunsRows: 50_000,
});
