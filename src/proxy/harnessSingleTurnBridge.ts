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
import { randomUUID } from 'node:crypto';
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

export type HarnessSingleTurnRunner = (
  input: HarnessSingleTurnExecutionInput,
) => Promise<HarnessSingleTurnExecutionResult>;

export interface ExtractedSingleTurnPrompt {
  prompt: string;
  sessionKey: string;
  isFollowUp: boolean;
  userTurnCount: number;
}

const NATIVE_RESERVED_SELECTORS = new Set([
  'agy_official',
  'inherit',
  'pro',
  'flash',
  'flash_lite',
]);

const HARNESS_EXACT_TARGETS = new Set([
  'auto',
  'free_first',
  'cheap_workhorse',
  'free_then_cheap',
]);

const HARNESS_PREFIXES = ['hub:', 'tier:', 'workbuddy', 'qoder', 'trae'];

export function isHarnessSingleTurnTarget(selector: string | undefined | null): boolean {
  const norm = String(selector ?? '').trim().toLowerCase();
  if (!norm || NATIVE_RESERVED_SELECTORS.has(norm)) return false;
  if (HARNESS_EXACT_TARGETS.has(norm)) return true;
  return HARNESS_PREFIXES.some((prefix) => norm.startsWith(prefix));
}

function stripRoutingMarkers(text: string): string {
  return text.replace(/\[AGY_SUBAGENT_MODEL:[^\]]+\]\s*/g, '').trim();
}

export function extractSingleTurnPrompt(body: GeminiBody): ExtractedSingleTurnPrompt {
  const contents = Array.isArray(body?.contents) ? body.contents : [];
  let userTurnCount = 0;
  let latestUserText = '';

  for (const entry of contents) {
    if (!entry || entry.role !== 'user' || !Array.isArray(entry.parts)) continue;
    const textParts: string[] = [];
    for (const part of entry.parts) {
      if (!part || typeof part !== 'object') continue;
      if ('functionCall' in part && part.functionCall) continue;
      if ('functionResponse' in part && part.functionResponse) continue;
      if (typeof part.text === 'string' && part.text.trim()) {
        textParts.push(part.text);
      }
    }
    if (textParts.length > 0) {
      userTurnCount += 1;
      latestUserText = stripRoutingMarkers(textParts.join('\n'));
    }
  }

  const labels = body?.labels && typeof body.labels === 'object' ? (body.labels as Record<string, unknown>) : undefined;
  const rawId =
    (typeof labels?.cascade_id === 'string' && labels.cascade_id.trim()) ||
    (typeof body?.conversationId === 'string' && body.conversationId.trim()) ||
    randomUUID();

  return {
    prompt: latestUserText,
    sessionKey: `native-card:${rawId}`,
    isFollowUp: userTurnCount > 1,
    userTurnCount,
  };
}

export function formatGeminiPayload(
  parts: Array<{ text: string; thought?: boolean }>,
  options: { finishReason?: 'STOP'; cloudEnvelope?: boolean } = {},
): Record<string, unknown> {
  const candidate: Record<string, unknown> = {
    content: {
      role: 'model',
      parts,
    },
    ...(options.finishReason ? { finishReason: options.finishReason } : {}),
  };
  const payload = { candidates: [candidate] };
  return options.cloudEnvelope !== false ? { response: payload } : payload;
}

export function formatGeminiSseChunk(
  parts: Array<{ text: string; thought?: boolean }>,
  options: { finishReason?: 'STOP'; cloudEnvelope?: boolean } = {},
): string {
  return `data: ${JSON.stringify(formatGeminiPayload(parts, options))}\n\n`;
}

export async function handleHarnessSingleTurnRequest(
  res: http.ServerResponse,
  body: GeminiBody,
  target: HarnessSingleTurnTarget,
  runner: HarnessSingleTurnRunner,
  options: {
    isStream?: boolean;
    cloudEnvelope?: boolean;
    heartbeatMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<void> {
  const isStream = options.isStream !== false;
  const cloudEnvelope = options.cloudEnvelope !== false;
  const heartbeatMs = Math.max(50, Math.floor(options.heartbeatMs ?? 10_000));
  const extracted = extractSingleTurnPrompt(body);
  const sessionKey = target.sessionKey ?? extracted.sessionKey;
  const taskMode = target.taskMode ?? (target.target.toLowerCase() === 'hub:batch' ? 'batch' : 'write');

  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  if (options.signal) {
    if (options.signal.aborted) abort();
    else options.signal.addEventListener('abort', abort, { once: true });
  }
  res.once('close', abort);

  const startedAt = Date.now();
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  const writeThought = (text: string) => {
    if (!isStream || res.writableEnded || res.destroyed) return;
    const line = text.endsWith('\n') ? text : `${text}\n`;
    res.write(formatGeminiSseChunk([{ text: line, thought: true }], { cloudEnvelope }));
  };

  try {
    if (isStream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      writeThought(
        `[Subject Harness] Single-turn native UI dispatch -> ${target.target} (${extracted.isFollowUp ? 'follow-up' : 'new'} session ${sessionKey})`,
      );
      heartbeatTimer = setInterval(() => {
        const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        writeThought(`[Subject Harness] Worker executing... (${elapsedSec}s elapsed)`);
      }, heartbeatMs);
      heartbeatTimer.unref?.();
    }

    const result = await runner({
      prompt: extracted.prompt,
      target: target.target,
      taskMode,
      sessionKey,
      isFollowUp: extracted.isFollowUp,
      signal: controller.signal,
      onProgress: (ev) => {
        writeThought(`[${ev.phase}] ${ev.text}`);
      },
    });

    const finalText = result.ok
      ? result.text || 'Completed.'
      : `[Subject Harness Error] ${result.error || result.text || 'Task failed.'}`;

    if (res.writableEnded || res.destroyed) return;

    if (isStream) {
      res.write(formatGeminiSseChunk([{ text: finalText }], { finishReason: 'STOP', cloudEnvelope }));
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(formatGeminiPayload([{ text: finalText }], { finishReason: 'STOP', cloudEnvelope })));
    }
  } catch (error) {
    if (!res.writableEnded && !res.destroyed) {
      const msg = error instanceof Error ? error.message : String(error);
      if (isStream) {
        res.write(
          formatGeminiSseChunk([{ text: `[Subject Harness Error] ${msg}` }], {
            finishReason: 'STOP',
            cloudEnvelope,
          }),
        );
        res.end();
      } else {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { message: msg } }));
      }
    }
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    res.off('close', abort);
    options.signal?.removeEventListener('abort', abort);
  }
}
