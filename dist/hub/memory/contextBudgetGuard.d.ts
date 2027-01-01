/**
 * Pre-dispatch Context Budget Guard & dynamic execution-time turn/tool caps.
 *
 * Prevents multi-turn tool-calling snowball overflows BEFORE wasting upstream tokens,
 * and scales `maxTurns` and `maxToolOutputChars` according to remaining safe headroom.
 */
import type { ContextBudgetDecision, RouterTaskType } from './types';
export declare const DEFAULT_EXPANSION_PRIOR_BY_TASK: Record<RouterTaskType, number>;
export interface BudgetGuardInput {
    subagentId: string;
    taskType: RouterTaskType;
    driver: string;
    estInputTokens: number;
    contextLimit: number;
    expansionEma?: number;
    expansionP90Est?: number;
    policyMaxTurnsCap?: number;
    safeContextRatio?: number;
    clampContextRatio?: number;
    largerAlternativeHint?: {
        subagentId: string;
        safeInputTokens: number;
    };
}
export declare function effectiveExpansionRatio(taskType: RouterTaskType, expansionEma?: number, expansionP90Est?: number): number;
export declare function reservedOutputTokens(contextLimit: number, driver: string): number;
export declare function computeSafeInputTokens(contextLimit: number, driver: string, expansionRatio: number, safeRatio?: number): number;
export declare function computeDynamicToolOutputChars(contextLimit: number, currentContextTokens: number, safeRatio?: number): number;
export declare function evaluateContextBudget(input: BudgetGuardInput): ContextBudgetDecision;
//# sourceMappingURL=contextBudgetGuard.d.ts.map