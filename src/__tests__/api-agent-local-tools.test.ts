import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runApiAgentTask } from '../hub/drivers/apiAgent';
import { executeLocalToolCall, resolveSafeWorkspacePath } from '../hub/drivers/apiAgentTools';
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

  it('gracefully falls back without tools when an older model rejects tool-calling', async () => {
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
      prompt: 'Edit foo.py',
      enableLocalTools: true,
      cwd,
      fetch: mockFetch,
    });

    expect(callCount).toBe(2);
    expect(res.text).toContain('Here is the suggested patch.');
    expect(res.text).toContain('does not support tool-calling; no local files were modified');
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
    expect(sawTools).toEqual(['list_dir', 'read_file']);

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
});
