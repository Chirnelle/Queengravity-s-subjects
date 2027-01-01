import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import type * as http from 'node:http';
import {
  extractSingleTurnPrompt,
  handleHarnessSingleTurnRequest,
  isHarnessSingleTurnTarget,
} from '../proxy/harnessSingleTurnBridge';

class MockServerResponse extends EventEmitter {
  statusCode = 0;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  writableEnded = false;
  destroyed = false;

  writeHead(status: number, headers: Record<string, string>): this {
    this.statusCode = status;
    this.headers = headers;
    return this;
  }

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }

  end(chunk?: string): this {
    if (chunk) this.chunks.push(chunk);
    this.writableEnded = true;
    return this;
  }
}

describe('Proxy Single-Turn Termination Bridge (Plan Phase 1)', () => {
  it('classifies Hub virtual targets vs reserved native targets', () => {
    expect(isHarnessSingleTurnTarget('auto')).toBe(true);
    expect(isHarnessSingleTurnTarget('free_first')).toBe(true);
    expect(isHarnessSingleTurnTarget('hub:batch')).toBe(true);
    expect(isHarnessSingleTurnTarget('workbuddy-cn')).toBe(true);
    expect(isHarnessSingleTurnTarget('qoder-global')).toBe(true);
    expect(isHarnessSingleTurnTarget('agy_official')).toBe(false);
    expect(isHarnessSingleTurnTarget('inherit')).toBe(false);
    expect(isHarnessSingleTurnTarget('pro')).toBe(false);
  });

  it('extracts latest user prompt + cascade_id while discarding bloated tools', () => {
    const extracted = extractSingleTurnPrompt({
      labels: { cascade_id: 'conv-abc-123' },
      tools: [{ functionDeclarations: Array.from({ length: 40 }, (_, i) => ({ name: `tool_${i}` })) }],
      contents: [
        { role: 'user', parts: [{ text: '[AGY_SUBAGENT_MODEL:free_first] Initial task' }] },
        { role: 'model', parts: [{ text: 'First answer' }] },
        { role: 'user', parts: [{ text: 'Follow-up refinement' }] },
      ],
    });
    expect(extracted.prompt).toBe('Follow-up refinement');
    expect(extracted.sessionKey).toBe('native-card:conv-abc-123');
    expect(extracted.isFollowUp).toBe(true);
    expect(extracted.userTurnCount).toBe(2);
  });

  it('streams immediate thought:true progress + heartbeat and finishes with STOP and zero functionCall', async () => {
    const res = new MockServerResponse();
    await handleHarnessSingleTurnRequest(
      res as unknown as http.ServerResponse,
      {
        labels: { cascade_id: 'card-42' },
        contents: [{ role: 'user', parts: [{ text: 'Refactor utils.ts' }] }],
      },
      { target: 'free_first' },
      async ({ onProgress }) => {
        onProgress({ phase: 'worker', text: 'Running workbuddy-cn on utils.ts' });
        await new Promise((r) => setTimeout(r, 75));
        onProgress({ phase: 'verify', text: 'vitest passed' });
        return { ok: true, text: 'Refactored utils.ts and verified.' };
      },
      { isStream: true, heartbeatMs: 55 },
    );

    expect(res.statusCode).toBe(200);
    expect(res.headers['Content-Type']).toContain('text/event-stream');
    expect(res.writableEnded).toBe(true);

    const parsed = res.chunks
      .filter((c) => c.startsWith('data: '))
      .map((c) => JSON.parse(c.slice(6)));

    // First chunk is immediate thought:true routing banner
    expect(parsed[0].response.candidates[0].content.parts[0].thought).toBe(true);
    expect(parsed[0].response.candidates[0].content.parts[0].text).toContain('Single-turn native UI dispatch');

    // Heartbeat + progress thoughts streamed
    const allThoughts = parsed
      .flatMap((p) => p.response.candidates[0].content.parts)
      .filter((part: { thought?: boolean }) => part.thought === true)
      .map((part: { text: string }) => part.text)
      .join('\n');
    expect(allThoughts).toContain('Running workbuddy-cn');
    expect(allThoughts).toContain('Worker executing...');
    expect(allThoughts).toContain('vitest passed');

    // Final chunk is non-thought text + STOP, zero functionCall anywhere
    const lastCandidate = parsed[parsed.length - 1].response.candidates[0];
    expect(lastCandidate.finishReason).toBe('STOP');
    expect(lastCandidate.content.parts[0].thought).toBeUndefined();
    expect(lastCandidate.content.parts[0].text).toBe('Refactored utils.ts and verified.');
    const rawAll = res.chunks.join('');
    expect(rawAll).not.toContain('functionCall');
  });

  it('supports non-streaming JSON responses cleanly', async () => {
    const res = new MockServerResponse();
    await handleHarnessSingleTurnRequest(
      res as unknown as http.ServerResponse,
      { contents: [{ role: 'user', parts: [{ text: 'Summarize README' }] }] },
      { target: 'auto' },
      async () => ({ ok: true, text: 'Summary complete.' }),
      { isStream: false, cloudEnvelope: false },
    );

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.chunks.join(''));
    expect(body.candidates[0].finishReason).toBe('STOP');
    expect(body.candidates[0].content.parts[0].text).toBe('Summary complete.');
  });
});
