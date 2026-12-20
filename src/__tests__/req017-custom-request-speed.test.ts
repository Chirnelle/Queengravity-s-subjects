import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import { randomUUID } from 'node:crypto';

import type { CustomModel } from '../proxy';
import { runCustomModelRequest, stopCustomRequests } from '../proxy/customRequest';
import { stopCleanupInterval } from '../proxy/shared';

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const servers: http.Server[] = [];

async function startServer(handler: http.RequestListener): Promise<{ url: string }> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deepseekModel(apiUrl: string): CustomModel {
  return {
    name: `models/${randomUUID()}`,
    displayName: 'deepseek-speed',
    description: '',
    provider: 'deepseek',
    apiKey: 'test-key',
    externalModelName: 'deepseek-chat',
    apiUrl,
    apiFormat: 'openai',
    maxRetries: 0,
    fallbackModels: [],
  };
}

afterEach(() => {
  stopCustomRequests();
});

afterAll(() => {
  stopCleanupInterval();
  for (const server of servers) {
    server.close();
  }
});

describe('req017 custom request speed', () => {
  it('reports tokens/sec only for positive output token deltas', async () => {
    const upstream = await startServer(async (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const send = (value: unknown) => res.write(`data: ${JSON.stringify(value)}\n\n`);
      await sleep(1200);
      send({ choices: [], usage: { prompt_tokens: 5000 } });
      await sleep(250);
      send({ choices: [{ delta: { content: 'word '.repeat(20) } }] });
      await sleep(280);
      send({ choices: [{ delta: { content: 'alpha '.repeat(20) } }] });
      await sleep(20);
      send({ choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 50000, completion_tokens: 600, total_tokens: 50600 } });
      await sleep(100);
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const model = deepseekModel(upstream.url);
    const events: Record<string, any>[] = [];

    const proxyServer = await startServer((_req, res) => {
      void runCustomModelRequest(res, model, { contents: [{ role: 'user', parts: [{ text: 'speed' }] }] }, true, [model], false, 'req-speed', (ev) => events.push(ev as unknown as Record<string, any>));
    });

    const response = await fetch(`${proxyServer.url}/v1/speed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'speed' }] }] }),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('done');
    await sleep(50);

    const inputOnly = events.find(
      (ev) => ev.phase === 'chunk' && ev.inputTokens === 5000 && !ev.outputTokens,
    );
    expect(inputOnly).toBeDefined();
    expect(inputOnly!.tokensPerSec).toBeUndefined();

    const positiveChunks = events.filter(
      (ev) =>
        ev.phase === 'chunk' &&
        typeof ev.tokensPerSec === 'number' &&
        Number.isFinite(ev.tokensPerSec) &&
        ev.tokensPerSec > 0,
    );
    expect(positiveChunks.length).toBeGreaterThanOrEqual(2);
    for (const ev of events) {
      if (typeof ev.tokensPerSec === 'number' && ev.tokensPerSec > 0) {
        expect(ev.outputTokens ?? 0).toBeGreaterThan(0);
      }
    }

    const end = events.find((ev) => ev.phase === 'end');
    expect(end).toBeDefined();
    expect(end!.outcome).toBe('completed');
    expect(end!.inputTokens).toBe(50000);
    expect(end!.outputTokens).toBe(600);
    expect(end!.totalTokens).toBe(50600);
    expect(end!.tokensPerSec).toBeGreaterThan(400);
    expect(end!.tokensPerSec).toBeLessThan(5000);
  }, 10000);
});
