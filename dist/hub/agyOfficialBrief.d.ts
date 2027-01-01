export declare const DEFAULT_MAX_ADVISOR_INPUT_TOKENS = 3000;
export declare const HARD_MAX_ADVISOR_INPUT_TOKENS = 4500;
export declare const DEFAULT_MAX_ADVISOR_OUTPUT_TOKENS = 1200;
export declare const MAX_ATTEMPTS_IN_BRIEF = 4;
export declare const MAX_SNIPPETS_IN_BRIEF = 3;
export declare const MAX_SNIPPET_LINES = 50;
export declare const MAX_EXACT_ERROR_CHARS = 1500;
export interface EscalationAttemptSummary {
    worker: string;
    hypothesis: string;
    actionSummary: string;
    verifyErrorSummary: string;
}
export interface EscalationCodeSnippet {
    path: string;
    lineRange: string;
    code: string;
}
export interface EscalationBriefV1 {
    goal: string;
    acceptanceCriteria: string[];
    attempts: EscalationAttemptSummary[];
    exactError: string;
    minimalSnippets?: EscalationCodeSnippet[];
    question: string;
}
export interface CompiledAdvisoryBriefResult {
    ok: boolean;
    status: 200 | 400 | 422;
    code?: 'INVALID_ESCALATION_BRIEF' | 'ESCALATION_BRIEF_TOO_LARGE';
    error?: string;
    offendingFields?: string[];
    compiledPrompt?: string;
    estimatedTokens: number;
    maxTokens: number;
}
export declare const AGY_OFFICIAL_ADVISOR_ROLE_NAME: "agy-official-advisor";
export declare const AGY_OFFICIAL_ADVISOR_SYSTEM_PROMPT: string;
export declare function validateAndCompileEscalationBrief(raw: EscalationBriefV1, options: {
    ticketId: string;
    maxInputTokens?: number;
    maxOutputTokens?: number;
}): CompiledAdvisoryBriefResult;
//# sourceMappingURL=agyOfficialBrief.d.ts.map