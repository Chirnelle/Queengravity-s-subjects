import { type ContextCompactionConfig } from './contextCompactor';
import { type AgentArchitectureMode, type ArchitectureState, type AutoArchitectureLevel, type HubToolName, type WorkbuddyPermissionMode, type SubagentCheckpoint } from './types';
import type { OffloadRequest, DelegateRequest, TaskResult } from './taskManager';
export declare const CONTRACT_VERSION = "req-015-contract-v1";
export type ContractVersion = typeof CONTRACT_VERSION;
export declare const FAILURE_KINDS: readonly ["app-logic", "test-logic", "env/dep", "api/network", "config/data", "unknown", "terminal"];
export type FailureKind = (typeof FAILURE_KINDS)[number];
export declare const ARTIFACT_KINDS: readonly ["log", "diff", "patch", "report", "snapshot"];
export interface ArtifactRef {
    kind: 'log' | 'diff' | 'patch' | 'report' | 'snapshot';
    path: string;
    sha256: string;
    bytes: number;
    offloaded: boolean;
}
export interface RetryPolicy {
    envRetries: number;
    codeRepairRounds: number;
    fallbackOn: string[];
}
export declare const DEFAULT_RETRY_POLICY: Readonly<RetryPolicy>;
export interface TaskPacket {
    packetId: string;
    title: string;
    objective: string;
    writeDomain: string;
    cwd?: string;
    permissionMode: WorkbuddyPermissionMode;
    tool: HubToolName;
    allowedPaths: string[];
    readOnlyPaths?: string[];
    inputRefs: ArtifactRef[];
    acceptanceCriteria: string[];
    retry: RetryPolicy;
    tier?: string;
    engine?: string;
    sessionHint?: string;
    maxTurns?: number;
    deadlineMs?: number;
    verify?: string;
    budgetHint?: string;
    /** Explicit opt-in for write tasks that are expected to complete without touching files. */
    allowNoChanges?: boolean;
    contractVersion: ContractVersion;
}
export interface SubagentReport {
    packetId: string;
    taskId: string;
    sessionId?: string;
    status: 'completed' | 'failed' | 'needs_input';
    summary: string;
    changedPaths: string[];
    diffHash: string;
    artifacts: ArtifactRef[];
    tokens: {
        input: number;
        output: number;
        cached?: number;
    };
    contractVersion: ContractVersion;
    failure?: {
        code: string;
        kind: FailureKind;
        terminal: boolean;
        retryable: boolean;
    };
    checkpoint?: SubagentCheckpoint;
}
export interface ContractIssue {
    code: string;
    field?: string;
    message: string;
}
export declare class ContractViolationError extends Error {
    readonly code: string;
    readonly status: number;
    readonly details?: Record<string, unknown>;
    constructor(code: string, messageOrIssues: string | ContractIssue[], status?: number, details?: Record<string, unknown>);
}
export declare function normalizeRelativePath(p: string): string;
export declare function isPathWithinWriteDomain(candidate: string, writeDomain: string): boolean;
export declare function isArtifactRef(value: unknown): value is ArtifactRef;
export declare function normalizeArtifactRef(value: ArtifactRef): ArtifactRef;
export declare function isDeepSeekTarget(target: string | null | undefined): boolean;
export declare function isSoloModeActive(input?: {
    env?: NodeJS.ProcessEnv;
    dirs?: string[];
}): boolean;
export type ArchitectureAction = 'dispatch' | 'dag' | 'direct-implement' | 'set-direct-mode';
export interface ArchitecturePolicy {
    /** Auto at project level resolves to the Demiurge gates, so it reports `demiurge` here. */
    mode: AgentArchitectureMode;
    autoLevel?: AutoArchitectureLevel;
    allowSubagents: boolean;
    allowDagOrchestrator: boolean;
    blindMainAgent: boolean;
    /** BOSS only: dispatch tasks and verify requirement completion, never implement locally. */
    dispatchOnly: boolean;
    canImplement: boolean;
    requiresPacket: boolean;
    verificationRequired: boolean;
    /** Demiurge: write dispatches must carry a Contract v1 TaskPacket (read-only offload is exempt). */
    requiresPacketForWrite?: boolean;
    /** Demiurge: maximum files in allowedPaths for one write packet. */
    maxAllowedPaths?: number;
    /** Demiurge: maximum turns allowed for one task. */
    maxTurnsCap?: number;
    /** Demiurge: maximum wall-clock deadline for one task. */
    maxDeadlineMs?: number;
    /** Demiurge: require explicit acceptanceCriteria or verify command. */
    requireVerifyCriteria?: boolean;
    /** Demiurge: wildcard/directory-wide writes are forbidden by default. */
    allowWildcardWrite?: boolean;
    maxSubagentTurns?: number;
    allowedTiers?: string[];
    customPromptSnippet?: string;
}
export declare function resolveArchitecturePolicy(architecture?: ArchitectureState | null): ArchitecturePolicy;
export declare function assertArchitectureActionAllowed(input: ArchitecturePolicy | ArchitectureState | null | undefined, action: ArchitectureAction): ArchitecturePolicy;
export interface AppliedArchitecturePolicy {
    packet: TaskPacket;
    policy: ArchitecturePolicy;
    derivedTier?: string;
    derivedMaxTurns?: number;
    promptSnippet?: string;
}
export declare function applyArchitecturePolicyToPacket(packet: TaskPacket, architecture?: ArchitectureState | ArchitecturePolicy | null): AppliedArchitecturePolicy;
export declare function architecturePromptSuffix(snippet?: string | null): string;
export declare function assertDispatchAllowed(packet: TaskPacket, ctx?: {
    env?: NodeJS.ProcessEnv;
    dirs?: string[];
    lockedTarget?: string | null;
    mainModel?: string;
    architectureMode?: string | null;
    architectureState?: ArchitectureState | null;
    architecturePolicy?: ArchitecturePolicy | null;
    soloMode?: boolean;
}): void;
export type ParseTaskPacketResult = {
    ok: true;
    packet: TaskPacket;
} | {
    ok: false;
    issues: ContractIssue[];
};
export declare function parseTaskPacket(raw: unknown, options?: {
    allowBypassPermissions?: boolean;
}): ParseTaskPacketResult;
export declare function validateTaskPacket(raw: unknown, options?: {
    allowBypassPermissions?: boolean;
    architectureState?: ArchitectureState | null;
}): TaskPacket;
export declare function buildSubagentReportDirective(_packet?: TaskPacket): string;
export interface DispatchEnvelope {
    packet: TaskPacket;
    request: OffloadRequest | DelegateRequest;
    architecturePolicy?: ArchitecturePolicy;
}
export declare function buildDispatchEnvelope(packet: TaskPacket, options?: {
    compaction?: Partial<ContextCompactionConfig>;
    architectureState?: ArchitectureState | null;
}): DispatchEnvelope;
/** Redact credentials only; keeps indentation and long lines intact, unlike sanitizeContractText. */
export declare function redactContractSecrets(text: string): string;
export declare function sanitizeContractText(text: string): string;
export declare function shouldOffloadContractText(text: string): boolean;
export declare function summarizeContractText(text: string, maxTokens?: number): string;
export declare function artifactDir(hubDir: string, taskId: string, packetId: string): string;
export declare function writeArtifact(input: {
    hubDir: string;
    taskId: string;
    packetId: string;
    filename: string;
    kind: ArtifactRef['kind'];
    content: string;
}): ArtifactRef;
export declare function resolveArtifactPath(hubDir: string, ref: ArtifactRef, writeDomain?: string): string;
export declare function verifyArtifactRef(hubDir: string, ref: ArtifactRef): boolean;
export declare function normalizeDiffText(diff: string): string;
export declare function computeDiffHash(diffText: string): string;
export declare function computeWorkspaceChangesHash(writeDomain: string, changedPaths: string[]): string;
export declare function isChangedPathAllowed(changedPath: string, writeDomain: string, allowedPaths: string[]): boolean;
export interface SubagentReportTrailer {
    status?: string;
    summary?: string;
    changedPaths?: string[];
    diffHash?: string;
}
export declare function parseSubagentReportTrailer(text: string): SubagentReportTrailer | null;
export interface BuildSubagentReportInput {
    packet: TaskPacket;
    taskId: string;
    sessionId?: string;
    status?: SubagentReport['status'];
    summary?: string;
    rawText?: string;
    changedPaths?: string[];
    diff?: string;
    diffHash?: string;
    artifacts?: ArtifactRef[];
    tokens?: {
        input: number;
        output: number;
        cached?: number;
        reasoning?: number;
    };
    failure?: SubagentReport['failure'];
    checkpoint?: SubagentCheckpoint;
    hubDir?: string;
    offloadLog?: boolean;
}
export declare function buildSubagentReport(input: BuildSubagentReportInput): SubagentReport;
export declare function buildSubagentReportFromTaskResult(packet: TaskPacket, result: TaskResult, options?: {
    hubDir?: string;
    checkpoint?: SubagentCheckpoint;
}): SubagentReport;
export declare function acceptSubagentReport(packet: TaskPacket, report: SubagentReport, options?: {
    hubDir?: string;
    expectedDiffHash?: string;
}): {
    accepted: boolean;
    reasons: string[];
};
export interface ContractFailure {
    code: string;
    kind: FailureKind;
    terminal: boolean;
    retryable: boolean;
}
export interface ClassifyContractFailureOptions {
    kindHint?: FailureKind;
    code?: string;
}
export declare function classifyContractFailure(error: unknown, options?: ClassifyContractFailureOptions): ContractFailure;
export interface RetryDecision {
    action: 'retry_env' | 'retry_code' | 'circuit_break';
    failure: ContractFailure;
    remaining: number;
    cooldownMs?: number;
    cooldownUntil?: number;
}
export declare class ContractRetryGate {
    envUsed: number;
    codeRoundsUsed: number;
    private readonly policy;
    private readonly now;
    constructor(policy?: Partial<RetryPolicy>, now?: () => number);
    recordEnvFailure(error: unknown, kindHint?: FailureKind): RetryDecision;
    recordCodeFailure(error?: unknown, kindHint?: FailureKind): RetryDecision;
}
//# sourceMappingURL=contractV1.d.ts.map