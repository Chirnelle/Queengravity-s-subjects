import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runApiAgentTask } from '../hub/drivers/apiAgent';
import { createStreamJsonAccumulator } from '../hub/drivers/cliSubagent';
import { computeExponentialCooldownSec } from '../hub/taskManager';
import type { ProviderConfig } from '../hub/types';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-resilience-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors on Windows */
    }
  }
});

describe('CLI error frame diagnostics', () => {
  it('preserves raw frame JSON instead of bare "CLI reported an error" when message is missing', () => {
    const acc = createStreamJsonAccumulator();
    const raw = JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      session_id: 'sess-1',
    });
    expect(acc.pushLine(raw)).toBe(true);
    const err = acc.getError();
    expect(err).toBeDefined();
    expect(err?.message).not.toBe('CLI reported an error');
    expect(err?.message).toContain('error_during_execution');
    expect(acc.getLastRawLine?.()).toContain('error_during_execution');
  });

  it('extracts detail / error_message / reason fields from structured error frames', () => {
    const acc = createStreamJsonAccumulator();
    acc.push({ type: 'error', detail: 'upstream gateway reset' });
    expect(acc.getError()?.message).toBe('upstream gateway reset');
  });
});

describe('API agent summary extraction & fallback', () => {
  const model = { id: 'mock-model', context_window: 32000 };
  const provider: ProviderConfig = {
    id: 'mock_openai',
    label: 'Mock OpenAI',
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    api_format: 'openai',
    base_url: 'https://mock.local/v1',
    models: [model],
  };

  it('extracts text from array content blocks and reasoning_content fallback', async () => {
    const fetchArray = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        choices: [
          {
            message: {
              content: [
                { type: 'text', text: 'Hello ' },
                { type: 'text', text: 'world!' },
              ],
            },
          },
        ],
      }),
    })) as unknown as typeof fetch;

    const res1 = await runApiAgentTask({
      provider,
      model,
      apiKey: 'k',
      prompt: 'hi',
      fetch: fetchArray,
    });
    expect(res1.text).toBe('Hello world!');

    const fetchReasoning = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        choices: [
          {
            message: {
              content: null,
              reasoning_content: 'Final reasoning summary.',
            },
          },
        ],
      }),
    })) as unknown as typeof fetch;

    const res2 = await runApiAgentTask({
      provider,
      model,
      apiKey: 'k',
      prompt: 'hi',
      fetch: fetchReasoning,
    });
    expect(res2.text).toBe('Final reasoning summary.');
  });

  it('retains prior non-empty text when maxToolTurns ends with tool_calls and null content', async () => {
    const cwd = makeTempDir();
    let call = 0;
    const fetchMock = vi.fn(async () => {
      call += 1;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          choices: [
            {
              message: {
                content: call === 1 ? 'Updated note.txt as requested.' : null,
                tool_calls: [
                  {
                    id: `tc-${call}`,
                    type: 'function',
                    function: {
                      name: 'write_file',
                      arguments: JSON.stringify({ path: 'note.txt', content: `v${call}` }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      };
    }) as unknown as typeof fetch;

    const res = await runApiAgentTask({
      provider,
      model,
      apiKey: 'k',
      prompt: 'write note.txt',
      enableLocalTools: true,
      cwd,
      permissionMode: 'acceptEdits',
      maxToolTurns: 2,
      fetch: fetchMock,
    });
    expect(res.text).toBe('Updated note.txt as requested.');
    expect(res.modifiedFiles).toEqual(['note.txt']);
    expect(fs.readFileSync(path.join(cwd, 'note.txt'), 'utf8')).toMatch(/^v\d+$/);
  });

  it('synthesizes non-empty fallback summary when all tool turns have null content', async () => {
    const cwd = makeTempDir();
    let call = 0;
    const fetchMock = vi.fn(async () => {
      call += 1;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: `tc-${call}`,
                    type: 'function',
                    function: {
                      name: 'write_file',
                      arguments: JSON.stringify({ path: 'out.txt', content: 'done' }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      };
    }) as unknown as typeof fetch;

    const res = await runApiAgentTask({
      provider,
      model,
      apiKey: 'k',
      prompt: 'write out.txt',
      enableLocalTools: true,
      cwd,
      permissionMode: 'acceptEdits',
      maxToolTurns: 2,
      fetch: fetchMock,
    });
    expect(res.text).toContain('write_file');
    expect(res.text).toContain('out.txt');
    expect(res.modifiedFiles).toEqual(['out.txt']);
  });
});

describe('TaskManager exponential cooldown ladder', () => {
  it('backs off network/error/timeout/429/quota_exhausted across consecutive failures', () => {
    expect(computeExponentialCooldownSec('network', 1)).toBe(60);
    expect(computeExponentialCooldownSec('network', 2)).toBe(300);
    expect(computeExponentialCooldownSec('network', 3)).toBe(900);

    expect(computeExponentialCooldownSec('error', 1)).toBe(60);
    expect(computeExponentialCooldownSec('error', 2)).toBe(300);
    expect(computeExponentialCooldownSec('error', 4)).toBe(900);

    expect(computeExponentialCooldownSec('timeout', 1)).toBe(30);
    expect(computeExponentialCooldownSec('timeout', 2)).toBe(300);
    expect(computeExponentialCooldownSec('timeout', 3)).toBe(900);

    expect(computeExponentialCooldownSec('429', 1)).toBe(120);
    expect(computeExponentialCooldownSec('429', 2)).toBe(300);
    expect(computeExponentialCooldownSec('429', 3)).toBe(900);

    expect(computeExponentialCooldownSec('quota_exhausted', 1)).toBe(600);
    expect(computeExponentialCooldownSec('quota_exhausted', 2)).toBe(1200);
    expect(computeExponentialCooldownSec('quota_exhausted', 3)).toBe(1800);
  });
});
