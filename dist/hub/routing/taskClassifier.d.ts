/**
 * Phase 2 Track 2A — task complexity / type layered router.
 *
 * Pure rule engine: zero I/O, zero new dependencies, no hub imports. Callers
 * hand in a prompt (plus optional context/limits) and receive a coarse routing
 * profile that decides whether a free/cheap tier is enough or a workhorse model
 * is required, plus a model-fit score used to rank candidates.
 */
export type TaskType = 'read_summarize' | 'coding' | 'debug_refactor' | 'reasoning' | 'web_research' | 'general';
export type TaskComplexity = 'light' | 'medium' | 'heavy';
export type TaskRecommendedStrategy = 'free_only' | 'free_first' | 'cheap_workhorse';
export interface TaskProfileInput {
    prompt: string;
    context?: string;
    readOnly?: boolean;
    allowedPaths?: string[];
    webAccess?: boolean;
    estimatedTokens?: number;
    toolName?: string;
}
export interface TaskProfile {
    taskType: TaskType;
    complexity: TaskComplexity;
    recommendedStrategy: TaskRecommendedStrategy;
    preferFastModel: boolean;
    /** Prompt + context size in tokens (caller-supplied estimate wins). */
    estimatedTokens: number;
    /** Context window the selected model must hold without truncation. */
    requiredContextWindowTokens: number;
    readOnly: boolean;
    webAccess: boolean;
    /** Rule hits in evaluation order; useful for diagnostics and assertions. */
    reasons: string[];
}
/** Rough token estimate: CJK chars count as 1, latin text ~4 chars per token. */
export declare function estimateTextTokens(text: string): number;
/**
 * Classify a task into a coarse routing profile using deterministic rules only.
 * Unknown / empty prompts degrade to `general` + `light` + `free_only`.
 */
export declare function classifyTaskProfile(input: TaskProfileInput): TaskProfile;
/**
 * Score how well `modelId` fits a task profile, in [0, 1].
 * Unknown model ids return a neutral 0.5; long tasks penalise small windows.
 */
export declare function computeTaskModelFitScore(profile: TaskProfile, modelId: string, contextWindow?: number): number;
//# sourceMappingURL=taskClassifier.d.ts.map