import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runApiAgentTask } from '../hub/drivers/apiAgent';
import {
  buildLocalToolsSystemNote,
  executeLocalToolCall,
  getAnthropicToolSchemas,
  getGoogleToolSchemas,
  getOpenAiToolSchemas,
  resolveSafeWorkspacePath,
} from '../hub/drivers/apiAgentTools';
import { HubStateStore } from '../hub/stateStore';
import { QuotaManager } from '../hub/quota';
import { TaskManager } from '../hub/taskManager';
import type { ProviderConfig } from '../hub/types';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-req030-'): string {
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

describe('REQ-030: Bounded local tool-calling engine for all api_agent & custom providers', () => {
  it('enforces cwd sandbox and rejects path traversal outside cwd', async () => {
    const cwd = makeTempDir();
    expect(() => resolveSafeWorkspacePath(cwd, '../escape.txt')).toThrow(/escapes workspace cwd/i);
    const ctx = { cwd, allowShell: false, modifiedFiles: new Set<string>() };

    const escapeWrite = await executeLocalToolCall(
      { name: 'write_file', args: { path: '../outside.txt', content: 'nope' } },
      ctx,
    );
    expect(escapeWrite.ok).toBe(false);
    expect(escapeWrite.output).toMatch(/escapes workspace cwd/i);

    const blockedShell = await executeLocalToolCall(
      { name: 'run_command', args: { command: 'echo hi' } },
      ctx,
    );
    expect(blockedShell.ok).toBe(false);
    expect(blockedShell.output).toMatch(/disabled under current permissionMode/i);
  });

  it('applies absolute, relative and glob write scopes to the real target path', async () => {
    const cwd = makeTempDir();
    const attempt = async (target: string, writeDomain: string, allowedWritePaths: string[]) =>
      (
        await executeLocalToolCall(
          { name: 'write_file', args: { path: target, content: 'x' } },
          { cwd, allowShell: false, modifiedFiles: new Set<string>(), writeDomain, allowedWritePaths },
        )
      ).ok;
    for (const [domain, allowed] of [
      [cwd, ['src']],
      [cwd, [path.join(cwd, 'src')]],
      ['.', ['src']],
      [cwd, ['src/*.ts']],
      [cwd, [path.join(cwd, 'src', '*.ts')]],
    ] as Array<[string, string[]]>) {
      expect(await attempt('src/a.ts', domain, allowed)).toBe(true);
      expect(await attempt('src2/a.ts', domain, allowed)).toBe(false);
      expect(await attempt('other.ts', domain, allowed)).toBe(false);
    }
    expect(await attempt('b/a.ts', path.join(cwd, 'src'), [])).toBe(false);
    expect(await attempt('src/a.md', cwd, ['src/*.ts'])).toBe(false);
  });

  it('executes OpenAI-compatible tool-calling loop on OpenCode and modifies server.py on disk', async () => {
    const cwd = makeTempDir();
    const serverPy = path.join(cwd, 'server.py');
    fs.writeFileSync(serverPy, 'PORT = 8000\nprint("old")\n', 'utf8');

    let callCount = 0;
    const mockFetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body || '{}'));
      if (callCount === 1) {
        expect(Array.isArray(body.tools)).toBe(true);
        expect(body.tools.some((t: any) => t.function?.name === 'edit_file')).toBe(true);
        expect(body.tools.some((t: any) => t.function?.name === 'run_command')).toBe(false);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'tc_1',
                      type: 'function',
                      function: {
                        name: 'edit_file',
                        arguments: JSON.stringify({
                          path: 'server.py',
                          target: 'PORT = 8000',
                          replacement: 'PORT = 9000',
                        }),
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      // Second turn receives tool result and finishes
      const toolMsg = body.messages.find((m: any) => m.role === 'tool');
      expect(toolMsg?.tool_call_id).toBe('tc_1');
      expect(toolMsg?.content).toContain('Edited server.py successfully');
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Updated server.py PORT to 9000.' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 140, completion_tokens: 15 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const res = await runApiAgentTask({
      provider: {
        id: 'opencode',
        label: 'Opencode',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai',
        base_url: 'https://opencode.ai/inference/go',
        models: [{ id: 'deepseek-v4.1-flash', context_window: 1000000 }],
      },
      model: { id: 'deepseek-v4.1-flash', context_window: 1000000 },
      apiKey: 'oc_test_key',
      prompt: 'Change PORT to 9000 in server.py',
      enableLocalTools: true,
      cwd,
      permissionMode: 'acceptEdits',
      fetch: mockFetch,
    });

    expect(callCount).toBe(2);
    expect(fs.readFileSync(serverPy, 'utf8')).toContain('PORT = 9000');
    expect(res.modifiedFiles).toEqual(['server.py']);
    expect(res.usage?.input).toBe(240);
    expect(res.usage?.output).toBe(35);
  });

  it('executes Anthropic tool_use loop and creates a new file via write_file', async () => {
    const cwd = makeTempDir();
    let callCount = 0;
    const mockFetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body || '{}'));
      if (callCount === 1) {
        expect(body.tools.some((t: any) => t.name === 'write_file')).toBe(true);
        return new Response(
          JSON.stringify({
            content: [
              {
                type: 'tool_use',
                id: 'tu_1',
                name: 'write_file',
                input: { path: 'src/hello.txt', content: 'hello-anthropic' },
              },
            ],
            usage: { input_tokens: 50, output_tokens: 15 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          content: [{ type: 'text', text: 'Created src/hello.txt.' }],
          usage: { input_tokens: 70, output_tokens: 10 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const res = await runApiAgentTask({
      provider: {
        id: 'my-custom-anthropic',
        label: 'Custom Anthropic',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'anthropic',
        base_url: 'https://api.custom-anth.test',
        userAdded: true,
        models: [{ id: 'claude-test', context_window: 200000 }],
      },
      model: { id: 'claude-test', context_window: 200000 },
      apiKey: 'anth_key',
      prompt: 'Create src/hello.txt',
      enableLocalTools: true,
      cwd,
      fetch: mockFetch,
    });

    expect(callCount).toBe(2);
    expect(fs.readFileSync(path.join(cwd, 'src', 'hello.txt'), 'utf8')).toBe('hello-anthropic');
    expect(res.modifiedFiles).toEqual(['src/hello.txt']);
  });

  it('throws TOOLS_UNSUPPORTED in write mode when an older model rejects tool-calling', async () => {
    const cwd = makeTempDir();
    let callCount = 0;
    const mockFetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body || '{}'));
      if (callCount === 1) {
        expect(body.tools).toBeDefined();
        return new Response('{"error":"tools are not supported by this model"}', { status: 400 });
      }
      expect(body.tools).toBeUndefined();
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Here is the suggested patch.' } }],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    await expect(
      runApiAgentTask({
        provider: {
          id: 'legacy-api',
          driver: 'api_agent',
          quota_driver: 'rate_limit',
          api_format: 'openai',
          base_url: 'https://api.legacy.test/v1',
          models: [{ id: 'legacy-1', context_window: 32000 }],
        },
        model: { id: 'legacy-1', context_window: 32000 },
        apiKey: 'k',
        prompt: 'Edit foo.py',
        enableLocalTools: true,
        cwd,
        fetch: mockFetch,
      }),
    ).rejects.toMatchObject({ code: 'TOOLS_UNSUPPORTED' });
    expect(callCount).toBe(2);
  });

  it('read-only mode returns unsupportedTools notice instead of throwing when tools are unsupported', async () => {
    const cwd = makeTempDir();
    let callCount = 0;
    const mockFetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body || '{}'));
      if (callCount === 1) {
        expect(body.tools).toBeDefined();
        return new Response('{"error":"tools are not supported by this model"}', { status: 400 });
      }
      expect(body.tools).toBeUndefined();
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Here is the suggested patch.' } }],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const res = await runApiAgentTask({
      provider: {
        id: 'legacy-api',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai',
        base_url: 'https://api.legacy.test/v1',
        models: [{ id: 'legacy-1', context_window: 32000 }],
      },
      model: { id: 'legacy-1', context_window: 32000 },
      apiKey: 'k',
      prompt: 'Analyze foo.py',
      enableLocalTools: true,
      readOnly: true,
      cwd,
      fetch: mockFetch,
    });

    expect(callCount).toBe(2);
    expect(res.text).toContain('Here is the suggested patch.');
    expect(res.text).toContain('does not support tool-calling; no local files were modified');
    expect(res.unsupportedTools).toBe(true);
  });

  it('executes edit_file issued on the final allowed turn instead of dropping it', async () => {
    const cwd = makeTempDir();
    const target = path.join(cwd, 'app.ts');
    fs.writeFileSync(target, 'export const v = 1;\n', 'utf8');
    let callCount = 0;
    const mockFetch = vi.fn(async () => {
      callCount += 1;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'tc_final',
                    type: 'function',
                    function: {
                      name: 'edit_file',
                      arguments: JSON.stringify({
                        path: 'app.ts',
                        target: 'export const v = 1;',
                        replacement: 'export const v = 2;',
                      }),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 30, completion_tokens: 10 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const res = await runApiAgentTask({
      provider: {
        id: 'openai-test',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai',
        base_url: 'https://api.test/v1',
        models: [{ id: 'm1', context_window: 32000 }],
      },
      model: { id: 'm1', context_window: 32000 },
      apiKey: 'k',
      prompt: 'Bump v to 2',
      enableLocalTools: true,
      cwd,
      maxTurns: 1,
      fetch: mockFetch,
    });

    expect(callCount).toBe(1);
    expect(fs.readFileSync(target, 'utf8')).toBe('export const v = 2;\n');
    expect(res.modifiedFiles).toEqual(['app.ts']);
    expect(res.maxTurnsReached).toBe(true);
    expect(res.executedToolCallsCount).toBe(1);
  });

  it('throws API_MAX_TURNS_NO_CHANGES in write mode when turns run out with zero file changes', async () => {
    const cwd = makeTempDir();
    fs.writeFileSync(path.join(cwd, 'readme.txt'), 'hello world\n', 'utf8');
    let callCount = 0;
    const mockFetch = vi.fn(async () => {
      callCount += 1;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: `tc_${callCount}`,
                    type: 'function',
                    function: {
                      name: 'read_file',
                      arguments: JSON.stringify({ path: 'readme.txt' }),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 8 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    await expect(
      runApiAgentTask({
        provider: {
          id: 'openai-test',
          driver: 'api_agent',
          quota_driver: 'rate_limit',
          api_format: 'openai',
          base_url: 'https://api.test/v1',
          models: [{ id: 'm1', context_window: 32000 }],
        },
        model: { id: 'm1', context_window: 32000 },
        apiKey: 'k',
        prompt: 'Inspect only',
        enableLocalTools: true,
        cwd,
        maxTurns: 1,
        fetch: mockFetch,
      }),
    ).rejects.toMatchObject({ code: 'API_MAX_TURNS_NO_CHANGES' });
    expect(callCount).toBe(1);
  });

  it('read-only mode exposes maxTurnsReached without throwing when turns run out', async () => {
    const cwd = makeTempDir();
    fs.writeFileSync(path.join(cwd, 'readme.txt'), 'hello world\n', 'utf8');
    let callCount = 0;
    const mockFetch = vi.fn(async () => {
      callCount += 1;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: `tc_ro_${callCount}`,
                    type: 'function',
                    function: {
                      name: 'search_text',
                      arguments: JSON.stringify({ query: 'hello', path: 'readme.txt' }),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 8 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const res = await runApiAgentTask({
      provider: {
        id: 'openai-test',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai',
        base_url: 'https://api.test/v1',
        models: [{ id: 'm1', context_window: 32000 }],
      },
      model: { id: 'm1', context_window: 32000 },
      apiKey: 'k',
      prompt: 'Inspect only',
      enableLocalTools: true,
      readOnly: true,
      cwd,
      maxTurns: 1,
      fetch: mockFetch,
    });

    expect(callCount).toBe(1);
    expect(res.maxTurnsReached).toBe(true);
    expect(res.executedToolCallsCount).toBe(1);
    expect(res.modifiedFiles).toBeUndefined();
  });

  it('automatically enables local file editing for any newly added custom provider via TaskManager.runDelegate', async () => {
    const dataDir = makeTempDir();
    const cwd = makeTempDir('agy-custom-cwd-');
    const targetFile = path.join(cwd, 'app.ts');
    fs.writeFileSync(targetFile, 'export const v = 1;\n', 'utf8');

    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const providers: ProviderConfig[] = [
      {
        id: 'user-custom-llm',
        label: 'My Custom LLM',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai',
        base_url: 'https://my-custom-llm.test/v1',
        api_key_ref: 'env:MY_CUSTOM_KEY',
        userAdded: true,
        models: [{ id: 'my-coder-1', context_window: 128000 }],
      },
    ];
    fs.writeFileSync(path.join(hubDir, 'providers.json'), JSON.stringify({ version: 1, providers }), 'utf8');
    fs.writeFileSync(
      path.join(hubDir, 'tiers.json'),
      JSON.stringify({
        version: 1,
        tiers: { cheap_workhorse: { label: 'Workhorse', chain: ['user-custom-llm:my-coder-1'], fallback_on: ['error'] } },
      }),
      'utf8',
    );

    const env = { MY_CUSTOM_KEY: 'custom-secret-key' };
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env });
    const quota = new QuotaManager({ store, hubDir });

    let turn = 0;
    const mockFetch = vi.fn(async () => {
      turn += 1;
      if (turn === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: 'tc_custom',
                      type: 'function',
                      function: {
                        name: 'edit_file',
                        arguments: JSON.stringify({
                          path: 'app.ts',
                          target: 'export const v = 1;',
                          replacement: 'export const v = 2;',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 40, completion_tokens: 12 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Bumped v to 2 in app.ts.' } }],
          usage: { prompt_tokens: 60, completion_tokens: 8 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const tm = new TaskManager({
      store,
      quota,
      hubDir,
      cliReady: true,
      fetch: mockFetch,
      resolveDeps: { env },
    });

    const result = await tm.runDelegate({
      prompt: 'Bump v to 2 in app.ts',
      engine: 'user-custom-llm',
      cwd,
    });

    expect(result.provider).toBe('user-custom-llm');
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('export const v = 2;\n');
    const snap = store.getState().tasks.find((t) => t.taskId === result.taskId);
    expect(snap?.logs.some((l) => l.includes('modified_files: app.ts'))).toBe(true);
  });

  it('REQ-010: enforces readOnly schema slicing, writeDomain, allowedWritePaths, denyPath and forbidden reads', async () => {
    const cwd = makeTempDir('agy-req010-tools-');
    fs.mkdirSync(path.join(cwd, 'src', 'allowed'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.env'), 'SECRET=1\n', 'utf8');
    fs.writeFileSync(path.join(cwd, 'src', 'allowed', 'a.txt'), 'old\n', 'utf8');

    let sawTools: string[] = [];
    const mockFetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}'));
      sawTools = (body.tools || []).map((t: any) => t.function?.name);
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'read-only plan complete' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    await runApiAgentTask({
      provider: {
        id: 'openai-test',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai',
        base_url: 'https://api.test/v1',
        models: [{ id: 'm1', context_window: 32000 }],
      },
      model: { id: 'm1', context_window: 32000 },
      apiKey: 'k',
      prompt: 'Analyze only',
      enableLocalTools: true,
      readOnly: true,
      permissionMode: 'bypassPermissions',
      cwd,
      fetch: mockFetch,
    });
    expect(sawTools).toEqual(['list_dir', 'read_file', 'search_text']);

    const readOnlyCtx = { cwd, allowShell: false, modifiedFiles: new Set<string>(), readOnly: true };
    expect(
      (await executeLocalToolCall({ name: 'write_file', args: { path: 'src/x.txt', content: 'x' } }, readOnlyCtx)).ok,
    ).toBe(false);
    expect(
      (await executeLocalToolCall({ name: 'run_command', args: { command: 'echo hi' } }, readOnlyCtx)).ok,
    ).toBe(false);

    const writeCtx = {
      cwd,
      allowShell: false,
      modifiedFiles: new Set<string>(),
      writeDomain: 'src/allowed',
      allowedWritePaths: ['src/allowed/a.txt', 'src/allowed/denied.txt'],
      denyPath: (rel: string) => rel === 'src/allowed/denied.txt',
    };
    const okEdit = await executeLocalToolCall(
      { name: 'edit_file', args: { path: 'src/allowed/a.txt', target: 'old', replacement: 'new' } },
      writeCtx,
    );
    expect(okEdit.ok).toBe(true);
    expect(fs.readFileSync(path.join(cwd, 'src', 'allowed', 'a.txt'), 'utf8')).toBe('new\n');

    const outsideDomain = await executeLocalToolCall(
      { name: 'write_file', args: { path: 'src/other.txt', content: 'x' } },
      writeCtx,
    );
    expect(outsideDomain.ok).toBe(false);
    expect(outsideDomain.output).toMatch(/writeDomain/i);

    const outsideAllowList = await executeLocalToolCall(
      { name: 'write_file', args: { path: 'src/allowed/other.txt', content: 'x' } },
      writeCtx,
    );
    expect(outsideAllowList.ok).toBe(false);
    expect(outsideAllowList.output).toMatch(/allowed write paths/i);

    const deniedByHook = await executeLocalToolCall(
      { name: 'write_file', args: { path: 'src/allowed/denied.txt', content: 'x' } },
      writeCtx,
    );
    expect(deniedByHook.ok).toBe(false);
    expect(deniedByHook.output).toMatch(/forbidden/i);

    const envRead = await executeLocalToolCall({ name: 'read_file', args: { path: '.env' } }, writeCtx);
    expect(envRead.ok).toBe(false);
    expect(envRead.output).toMatch(/forbidden/i);
  });

  it('REQ-010: blocks symlink/junction escapes via realpath containment', () => {
    const cwd = makeTempDir('agy-req010-sym-');
    const outside = makeTempDir('agy-req010-out-');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside-secret', 'utf8');
    const linkDir = path.join(cwd, 'linked-outside');
    try {
      fs.symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return; // Environment blocks symlink/junction creation.
    }
    expect(() => resolveSafeWorkspacePath(cwd, 'linked-outside/secret.txt')).toThrow(
      /escapes workspace cwd|symlink/i,
    );
  });

  it('registers search_text in all three tool schemas and system notes for read/write modes', () => {
    for (const opts of [{}, { readOnly: true }, { webEnabled: true }]) {
      const openaiNames = getOpenAiToolSchemas(false, opts).map((t: any) => t.function.name);
      const anthropicNames = getAnthropicToolSchemas(false, opts).map((t: any) => t.name);
      const googleSchemas = getGoogleToolSchemas(false, opts) as Array<{ functionDeclarations: any[] }>;
      const googleNames = googleSchemas[0].functionDeclarations.map((d) => d.name);
      for (const names of [openaiNames, anthropicNames, googleNames]) {
        expect(names).toContain('search_text');
      }
      expect(buildLocalToolsSystemNote('/tmp/ws', false, opts)).toContain('search_text');
    }
  });

  describe('search_text (read-only sandboxed search)', () => {
    it('finds literal matches case-insensitively, formats relPath:lineNo and skips ignored/sensitive paths', async () => {
      const cwd = makeTempDir('agy-search-');
      fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
      fs.mkdirSync(path.join(cwd, 'node_modules', 'pkg'), { recursive: true });
      fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'src', 'a.ts'), 'const a = 1;\n// TODO: fix Alpha\n', 'utf8');
      fs.writeFileSync(path.join(cwd, 'src', 'b.ts'), 'export const b = 2;\n// todo lowercase\n', 'utf8');
      fs.writeFileSync(path.join(cwd, 'node_modules', 'pkg', 'x.js'), '// TODO ignored\n', 'utf8');
      fs.writeFileSync(path.join(cwd, '.git', 'config'), '// TODO ignored\n', 'utf8');
      fs.writeFileSync(path.join(cwd, '.env'), 'TODO=secret\n', 'utf8');
      const ctx = { cwd, allowShell: false, modifiedFiles: new Set<string>(), readOnly: true };

      const res = await executeLocalToolCall({ name: 'search_text', args: { query: 'TODO' } }, ctx);
      expect(res.ok).toBe(true);
      expect(res.output).toContain('src/a.ts:2: // TODO: fix Alpha');
      expect(res.output).toContain('src/b.ts:2: // todo lowercase');
      expect(res.output).not.toContain('node_modules');
      expect(res.output).not.toContain('.git');
      expect(res.output).not.toContain('.env');

      const caseSensitive = await executeLocalToolCall(
        { name: 'search_text', args: { query: 'TODO', caseSensitive: true } },
        ctx,
      );
      expect(caseSensitive.ok).toBe(true);
      expect(caseSensitive.output).toContain('src/a.ts:2:');
      expect(caseSensitive.output).not.toContain('src/b.ts');
    });

    it('supports regex search and maxResults', async () => {
      const cwd = makeTempDir('agy-search-regex-');
      fs.writeFileSync(
        path.join(cwd, 'nums.ts'),
        'const v1 = 10;\nconst v2 = 20;\nconst v3 = abc;\n',
        'utf8',
      );
      const ctx = { cwd, allowShell: false, modifiedFiles: new Set<string>() };

      const res = await executeLocalToolCall(
        {
          name: 'search_text',
          args: { query: 'v\\d+\\s*=\\s*\\d+', isRegex: true, maxResults: 1 },
        },
        ctx,
      );
      expect(res.ok).toBe(true);
      expect(res.output).toContain('nums.ts:1: const v1 = 10;');
      expect(res.output).not.toContain('nums.ts:2:');

      const invalid = await executeLocalToolCall(
        { name: 'search_text', args: { query: '(unclosed', isRegex: true } },
        ctx,
      );
      expect(invalid.ok).toBe(false);
      expect(invalid.output).toMatch(/invalid regular expression/i);
    });

    it('rejects paths escaping cwd', async () => {
      const cwd = makeTempDir('agy-search-escape-');
      const outside = makeTempDir('agy-search-outside-');
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside-secret-token\n', 'utf8');
      const ctx = { cwd, allowShell: false, modifiedFiles: new Set<string>() };

      const relativeEscape = await executeLocalToolCall(
        { name: 'search_text', args: { query: 'secret', path: '../' + path.basename(outside) } },
        ctx,
      );
      expect(relativeEscape.ok).toBe(false);
      expect(relativeEscape.output).toMatch(/escapes workspace cwd/i);

      const absoluteEscape = await executeLocalToolCall(
        { name: 'search_text', args: { query: 'secret', path: path.join(outside, 'secret.txt') } },
        ctx,
      );
      expect(absoluteEscape.ok).toBe(false);
      expect(absoluteEscape.output).toMatch(/escapes workspace cwd/i);
    });

    it('blocks sensitive files both as explicit targets and during directory walks', async () => {
      const cwd = makeTempDir('agy-search-sensitive-');
      fs.mkdirSync(path.join(cwd, '.agents'), { recursive: true });
      fs.mkdirSync(path.join(cwd, 'certs'), { recursive: true });
      fs.writeFileSync(path.join(cwd, '.env'), 'SECRET_TOKEN=abc123\n', 'utf8');
      fs.writeFileSync(path.join(cwd, '.agents', 'hooks.json'), '{"token":"abc123"}\n', 'utf8');
      fs.writeFileSync(path.join(cwd, 'certs', 'server.key'), 'abc123 private key\n', 'utf8');
      fs.writeFileSync(path.join(cwd, 'ok.txt'), 'abc123 is fine here\n', 'utf8');
      const ctx = { cwd, allowShell: false, modifiedFiles: new Set<string>() };

      for (const target of ['.env', '.agents/hooks.json', 'certs/server.key']) {
        const direct = await executeLocalToolCall(
          { name: 'search_text', args: { query: 'abc123', path: target } },
          ctx,
        );
        expect(direct.ok).toBe(false);
        expect(direct.output).toMatch(/forbidden/i);
      }

      const walk = await executeLocalToolCall({ name: 'search_text', args: { query: 'abc123' } }, ctx);
      expect(walk.ok).toBe(true);
      expect(walk.output).toContain('ok.txt:1:');
      expect(walk.output).not.toContain('.env');
      expect(walk.output).not.toContain('hooks.json');
      expect(walk.output).not.toContain('server.key');
    });

    it('returns a paging hint with total lines when read_file is truncated at MAX_READ_LINES', async () => {
      const cwd = makeTempDir('agy-read-hint-');
      const lines = Array.from({ length: 520 }, (_, i) => `line ${i + 1}`);
      fs.writeFileSync(path.join(cwd, 'big.txt'), lines.join('\n'), 'utf8');
      const ctx = { cwd, allowShell: false, modifiedFiles: new Set<string>() };

      const res = await executeLocalToolCall({ name: 'read_file', args: { path: 'big.txt' } }, ctx);
      expect(res.ok).toBe(true);
      expect(res.output).toContain('lines=1-400/520');
      expect(res.output).toContain('search_text');
      expect(res.output).toContain('startLine');
      expect(res.output).toContain('endLine');
      expect(res.output).toContain('520 total lines');
    });

    it('truncates large search output and caps default matches at 50', async () => {
      const cwd = makeTempDir('agy-search-cap-');
      const many = Array.from({ length: 80 }, (_, i) => `needle line ${i + 1}`).join('\n');
      fs.writeFileSync(path.join(cwd, 'many.txt'), many, 'utf8');
      const longLines = Array.from({ length: 60 }, (_, i) => `needle ${i + 1} ${'x'.repeat(1200)}`).join('\n');
      fs.writeFileSync(path.join(cwd, 'long.txt'), longLines, 'utf8');
      const ctx = { cwd, allowShell: false, modifiedFiles: new Set<string>() };

      const defaultCap = await executeLocalToolCall(
        { name: 'search_text', args: { query: 'needle', path: 'many.txt' } },
        ctx,
      );
      expect(defaultCap.ok).toBe(true);
      expect(defaultCap.output.split('\n')).toHaveLength(50);

      const sizeCapped = await executeLocalToolCall(
        { name: 'search_text', args: { query: 'needle', path: '.', maxResults: 50 } },
        ctx,
      );
      expect(sizeCapped.ok).toBe(true);
      expect(Buffer.byteLength(sizeCapped.output, 'utf8')).toBeLessThanOrEqual(16 * 1024);
      expect(sizeCapped.output).toContain('results truncated');
    });
  });
});
