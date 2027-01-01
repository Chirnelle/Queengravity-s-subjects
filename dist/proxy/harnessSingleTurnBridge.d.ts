/**
 * Proxy Single-Turn Termination Bridge (Plan Phase 1 / Option 1).
 *
 * Lets third-party API and free CLI workers (WorkBuddy, Qoder, DeepSeek,
 * OpenRouter, etc.) render inside Antigravity's official native Subagent UI
 * card (`invoke_subagent`) WITHOUT incurring Antigravity's per-tool cloud
 * safety review latency or bloated 35+ tool schemas:
 *
 * 1. Strips Antigravity's bloated `tools` and `systemInstruction`.
 * 2. Immediately emits a Gemini SSE `part: { text, thought: true }` chunk
 *    (<50ms TTFT) and streams live Harness progress + 10s keepalive heartbeats.
 * 3. Finishes with a single non-thought `text` part and `finishReason: "STOP"`
 *    (ZERO `functionCall` parts -> zero host cloud tool reviews).
 * 4. Maps `cascade_id` / `conversationId` to `native-card:<id>` for `send_message`
 *    multi-turn continuation.
 */
import type * as http from 'node:http';
import type { GeminiBody } from './requestOptions';
export interface HarnessSingleTurnTarget {
    target: string;
    taskMode?: 'read' | 'write' | 'batch';
    sessionKey?: string;
}
export interface HarnessSingleTurnProgressEvent {
    phase: 'routing' | 'worker' | 'tool' | 'verify' | 'heartbeat' | 'warning';
    text: string;
}
export interface HarnessSingleTurnExecutionInput {
    prompt: string;
    target: string;
    taskMode: 'read' | 'write' | 'batch';
    sessionKey: string;
    isFollowUp: boolean;
    signal: AbortSignal;
    onProgress: (ev: HarnessSingleTurnProgressEvent) => void;
}
export interface HarnessSingleTurnExecutionResult {
    ok: boolean;
    text: string;
    provider?: string;
    model?: string;
    error?: string;
}
export type HarnessSingleTurnRunner = (input: HarnessSingleTurnExecutionInput) => Promise<HarnessSingleTurnExecutionResult>;
export interface ExtractedSingleTurnPrompt {
    prompt: string;
    sessionKey: string;
    isFollowUp: boolean;
    userTurnCount: number;
}
export declare function isHarnessSingleTurnTarget(selector: string | undefined | null): boolean;
export declare function extractSingleTurnPrompt(body: GeminiBody): ExtractedSingleTurnPrompt;
export declare function formatGeminiPayload(parts: Array<{
    text: string;
    thought?: boolean;
}>, options?: {
    finishReason?: 'STOP';
    cloudEnvelope?: boolean;
}): Record<string, unknown>;
export declare function formatGeminiSseChunk(parts: Array<{
    text: string;
    thought?: boolean;
}>, options?: {
    finishReason?: 'STOP';
    cloudEnvelope?: boolean;
}): string;
export declare function handleHarnessSingleTurnRequest(res: http.ServerResponse, body: GeminiBody, target: HarnessSingleTurnTarget, runner: HarnessSingleTurnRunner, options?: {
    isStream?: boolean;
    cloudEnvelope?: boolean;
    heartbeatMs?: number;
    signal?: AbortSignal;
}): Promise<void>;
//# sourceMappingURL=harnessSingleTurnBridge.d.ts.map