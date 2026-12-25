/** REQ-051 — Standalone TRAE IDE CDP CLI + stdio MCP server tests. */
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  TRAE_CLI_USAGE,
  buildTraeMcpTools,
  createTraeMcpServer,
  parseTraeCliArgs,
  runTraeCliCommand,
} from '../../scripts/trae-cdp-cli.mjs';

const SECRET_TOKEN = 'deadbeef0123456789abcdef0123456789abcdef01234567';

function createMockManager(overrides: Record<string, any> = {}) {
  const calls: string[] = [];
  const manager: any = {
    calls,
    config: { localToken: SECRET_TOKEN },
    start: vi.fn(async () => {
      calls.push('start');
      return true;
    }),
    stop: vi.fn(async () => {
      calls.push('stop');
    }),
    getPublicStatus: vi.fn(() => {
      calls.push('getPublicStatus');
      return {
        state: 'idle',
        listening: true,
        singleFlight: true,
        bridgeUrl: 'http://127.0.0.1:18765/mcp',
        cdpUrl: 'http://127.0.0.1:9222',
        cdpPort: 9222,
        mcpPort: 18765,
        hasLocalToken: true,
        tokenMasked: 'dead...4567',
        localToken: SECRET_TOKEN, // should be stripped by sanitizer
        queueLength: 0,
        activeTask: null,
      };
    }),
    selfCheck: vi.fn(async () => {
      calls.push('selfCheck');
      return {
        ok: true,
        checkedAt: 1700000000000,
        cdp: { ok: true, targetTitle: 'TRAE - Workspace', websocketUrl: 'ws://127.0.0.1:9222/devtools/page/1' },
        mcp: { ok: true, status: 200, tools: ['report_progress', 'submit_result'] },
        selectors: { ok: true, path: '/tmp/trae-selectors.json' },
      };
    }),
    launchTrae: vi.fn((workspacePath?: string) => {
      calls.push('launchTrae');
      return {
        ok: true,
        pid: 43210,
        args: ['--remote-debugging-port=9222', ...(workspacePath ? [workspacePath] : [])],
        command: `trae.exe --remote-debugging-port=9222${workspacePath ? ` ${workspacePath}` : ''}`,
      };
    }),
    runTask: vi.fn(async (input: any) => {
      calls.push('runTask');
      return {
        taskId: input.taskId,
        status: 'success',
        text: 'TRAE IDE subagent success\nSummary: Implemented feature.',
        summary: 'Implemented feature.',
        changedFiles: ['src/example.ts'],
        verification: 'vitest passed',
        errorDetail: '',
        nudgeSent: false,
        callbackTimedOut: false,
        submittedAt: 1700000001000,
        tokens: { input: 120, output: 45 },
      };
    }),
    ...overrides,
  };
  return manager;
}

describe('REQ-051 parseTraeCliArgs', () => {
  it('parses --help, -h, and empty argv', () => {
    expect(parseTraeCliArgs(['--help'])).toMatchObject({ command: 'help', help: true });
    expect(parseTraeCliArgs(['-h'])).toMatchObject({ command: 'help', help: true });
    expect(parseTraeCliArgs([])).toMatchObject({ command: 'help', help: true });
  });

  it('parses probe with --data-dir and --cdp-port', () => {
    const parsed = parseTraeCliArgs(['probe', '--data-dir', './tmp-data', '--cdp-port', '9333']);
    expect(parsed.command).toBe('probe');
    expect(parsed.dataDir).toBe(path.resolve('./tmp-data'));
    expect(parsed.cdpPort).toBe(9333);
    expect(parsed.mcp).toBe(false);
  });

  it('parses status with --data-dir', () => {
    const parsed = parseTraeCliArgs(['status', '--data-dir', './hub-data']);
    expect(parsed.command).toBe('status');
    expect(parsed.dataDir).toBe(path.resolve('./hub-data'));
  });

  it('parses launch with --data-dir, --cwd, and --cdp-port', () => {
    const parsed = parseTraeCliArgs(['launch', '--data-dir', './d', '--cwd', './proj', '--cdp-port', '9229']);
    expect(parsed.command).toBe('launch');
    expect(parsed.dataDir).toBe(path.resolve('./d'));
    expect(parsed.cwd).toBe(path.resolve('./proj'));
    expect(parsed.cwdExplicit).toBe(true);
    expect(parsed.cdpPort).toBe(9229);
  });

  it('parses exec with all flags', () => {
    const parsed = parseTraeCliArgs([
      'exec',
      '--prompt',
      'Fix the bug',
      '--cwd',
      './repo',
      '--data-dir',
      './data',
      '--cdp-port',
      '9444',
      '--timeout-ms',
      '45000',
      '--allowed-file',
      'src/a.ts',
      '--json',
    ]);
    expect(parsed.command).toBe('exec');
    expect(parsed.prompt).toBe('Fix the bug');
    expect(parsed.cwd).toBe(path.resolve('./repo'));
    expect(parsed.dataDir).toBe(path.resolve('./data'));
    expect(parsed.cdpPort).toBe(9444);
    expect(parsed.timeoutMs).toBe(45000);
    expect(parsed.allowedFiles).toEqual(['src/a.ts']);
    expect(parsed.json).toBe(true);
  });

  it('parses --mcp mode with --data-dir and --cdp-port', () => {
    const parsed = parseTraeCliArgs(['--mcp', '--data-dir', './mcp-data', '--cdp-port', '9555']);
    expect(parsed.command).toBe('mcp');
    expect(parsed.mcp).toBe(true);
    expect(parsed.dataDir).toBe(path.resolve('./mcp-data'));
    expect(parsed.cdpPort).toBe(9555);
  });

  it('rejects invalid commands and missing required flags', () => {
    expect(() => parseTraeCliArgs(['unknown-cmd'])).toThrow(/Unknown command/);
    expect(() => parseTraeCliArgs(['exec'])).toThrow(/--prompt/);
    expect(() => parseTraeCliArgs(['probe', '--cdp-port', '99999'])).toThrow(/--cdp-port/);
    expect(() => parseTraeCliArgs(['exec', '--prompt', 'hi', '--timeout-ms', '50'])).toThrow(/--timeout-ms/);
    expect(() => parseTraeCliArgs(['status', '--mcp'])).toThrow(/Cannot combine --mcp/);
  });
});

describe('REQ-051 runTraeCliCommand', () => {
  it('prints usage and exits 0 for --help', async () => {
    let out = '';
    const res = await runTraeCliCommand(parseTraeCliArgs(['--help']), {
      stdout: { write: (s: string) => { out += s; } },
    });
    expect(res.exitCode).toBe(0);
    expect(out.trim()).toBe(TRAE_CLI_USAGE);
  });

  it('runs status and strips localToken while keeping masked metadata', async () => {
    const manager = createMockManager();
    let out = '';
    const res = await runTraeCliCommand(parseTraeCliArgs(['status']), {
      manager,
      stdout: { write: (s: string) => { out += s; } },
    });
    expect(res.exitCode).toBe(0);
    expect(manager.getPublicStatus).toHaveBeenCalledTimes(1);
    expect(out).not.toContain(SECRET_TOKEN);
    const json = JSON.parse(out);
    expect(json.state).toBe('idle');
    expect(json.hasLocalToken).toBe(true);
    expect(json.tokenMasked).toBe('dead...4567');
    expect(json.localToken).toBeUndefined();
  });

  it('runs probe and returns sanitized JSON with exit code matching ok', async () => {
    const manager = createMockManager({
      selfCheck: vi.fn(async () => ({
        ok: true,
        checkedAt: 1700000000000,
        cdp: { ok: true, targetTitle: 'TRAE' },
        mcp: { ok: true, status: 200, authHeader: `Bearer ${SECRET_TOKEN}`, tools: ['report_progress', 'submit_result'] },
        selectors: { ok: true, path: '/tmp/s.json' },
      })),
    });
    let out = '';
    const res = await runTraeCliCommand(parseTraeCliArgs(['probe']), {
      manager,
      stdout: { write: (s: string) => { out += s; } },
    });
    expect(res.exitCode).toBe(0);
    expect(out).not.toContain(SECRET_TOKEN);
    expect(JSON.parse(out).ok).toBe(true);

    const failingManager = createMockManager({
      selfCheck: vi.fn(async () => ({
        ok: false,
        checkedAt: 1700000000000,
        cdp: { ok: false, error: `Failed with Bearer ${SECRET_TOKEN}` },
        mcp: { ok: false, error: 'MCP bridge is not listening' },
        selectors: { ok: true, path: '/tmp/s.json' },
      })),
    });
    const failRes = await runTraeCliCommand(parseTraeCliArgs(['probe']), { manager: failingManager });
    expect(failRes.exitCode).toBe(1);
    expect(failRes.stdout).not.toContain(SECRET_TOKEN);
    expect(failRes.stdout).toContain('Bearer [redacted]');
  });

  it('runs launch with explicit cwd and prints JSON', async () => {
    const manager = createMockManager();
    const parsed = parseTraeCliArgs(['launch', '--cwd', './my-workspace']);
    const res = await runTraeCliCommand(parsed, { manager });
    expect(res.exitCode).toBe(0);
    expect(manager.launchTrae).toHaveBeenCalledWith(path.resolve('./my-workspace'));
    const json = JSON.parse(res.stdout);
    expect(json.ok).toBe(true);
    expect(json.pid).toBe(43210);
  });

  it('runs exec with start -> runTask -> stop lifecycle (text and --json)', async () => {
    const manager = createMockManager();
    const parsedText = parseTraeCliArgs(['exec', '--prompt', 'Summarize README', '--cwd', './ws', '--timeout-ms', '30000']);
    const textRes = await runTraeCliCommand(parsedText, { manager, taskId: 'task-cli-1' });
    expect(textRes.exitCode).toBe(0);
    expect(manager.calls).toEqual(['start', 'runTask', 'stop']);
    expect(manager.runTask).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 'task-cli-1',
        prompt: 'Summarize README',
        workspacePath: path.resolve('./ws'),
        timeoutMs: 30000,
      }),
    );
    expect(textRes.stdout).toContain('Implemented feature.');

    const managerJson = createMockManager();
    const parsedJson = parseTraeCliArgs(['exec', '--prompt', 'Audit code', '--json']);
    const jsonRes = await runTraeCliCommand(parsedJson, { manager: managerJson, taskId: 'task-cli-2' });
    expect(jsonRes.exitCode).toBe(0);
    expect(managerJson.calls).toEqual(['start', 'runTask', 'stop']);
    const payload = JSON.parse(jsonRes.stdout);
    expect(payload.taskId).toBe('task-cli-2');
    expect(payload.status).toBe('success');
    expect(payload.tokens).toEqual({ input: 120, output: 45 });
  });

  it('always calls stop() when exec runTask rejects', async () => {
    const manager = createMockManager({
      runTask: vi.fn(async () => {
        throw new Error('CDP disconnected');
      }),
    });
    await expect(
      runTraeCliCommand(parseTraeCliArgs(['exec', '--prompt', 'Run checks']), { manager }),
    ).rejects.toThrow('CDP disconnected');
    expect(manager.start).toHaveBeenCalledTimes(1);
    expect(manager.stop).toHaveBeenCalledTimes(1);
  });
});

describe('REQ-051 buildTraeMcpTools & createTraeMcpServer', () => {
  const clients: Client[] = [];

  afterEach(async () => {
    while (clients.length) {
      const client = clients.pop();
      await client?.close().catch(() => {});
    }
  });

  async function connectClient(manager: any) {
    const server = createTraeMcpServer({
      manager,
      cwd: path.resolve('./default-ws'),
      generateTaskId: () => 'trae-mcp-fixed',
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(clientTransport);
    clients.push(client);
    return { client, server };
  }

  it('defines trae_status, trae_probe, and trae_exec tool schemas', () => {
    const tools = buildTraeMcpTools();
    expect(tools.map((t) => t.name)).toEqual(['trae_status', 'trae_probe', 'trae_exec']);
    const execTool = tools.find((t) => t.name === 'trae_exec');
    expect(execTool?.inputSchema.required).toEqual(['prompt']);
    expect(Object.keys(execTool?.inputSchema.properties || {})).toEqual(
      expect.arrayContaining(['prompt', 'workspace_path', 'allowed_files', 'timeout_ms']),
    );
  });

  it('lists tools and invokes trae_status, trae_probe, and trae_exec via MCP', async () => {
    const manager = createMockManager();
    const { client } = await connectClient(manager);

    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toEqual(['trae_status', 'trae_probe', 'trae_exec']);

    const statusRes: any = await client.callTool({ name: 'trae_status', arguments: {} });
    expect(statusRes.isError).toBeFalsy();
    const statusText = statusRes.content[0].text;
    expect(statusText).not.toContain(SECRET_TOKEN);
    expect(JSON.parse(statusText)).toMatchObject({ state: 'idle', cdpPort: 9222, hasLocalToken: true });

    const probeRes: any = await client.callTool({ name: 'trae_probe', arguments: {} });
    expect(probeRes.isError).toBeFalsy();
    expect(JSON.parse(probeRes.content[0].text)).toMatchObject({ ok: true, cdp: { ok: true }, mcp: { ok: true } });

    const execRes: any = await client.callTool({
      name: 'trae_exec',
      arguments: {
        prompt: 'Refactor module',
        workspace_path: './custom-ws',
        allowed_files: ['src/mod.ts'],
        timeout_ms: 60000,
      },
    });
    expect(execRes.isError).toBeFalsy();
    expect(manager.start).toHaveBeenCalledTimes(1);
    expect(manager.runTask).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 'trae-mcp-fixed',
        prompt: 'Refactor module',
        workspacePath: path.resolve('./custom-ws'),
        allowedFiles: ['src/mod.ts'],
        timeoutMs: 60000,
      }),
    );
    expect(JSON.parse(execRes.content[0].text)).toMatchObject({
      taskId: 'trae-mcp-fixed',
      status: 'success',
      summary: 'Implemented feature.',
    });
  });

  it('validates arguments and redacts secrets in MCP errors', async () => {
    const manager = createMockManager({
      runTask: vi.fn(async () => {
        throw new Error(`Bridge rejected Bearer ${SECRET_TOKEN} (${SECRET_TOKEN})`);
      }),
    });
    const { client } = await connectClient(manager);

    const emptyPrompt: any = await client.callTool({ name: 'trae_exec', arguments: { prompt: '   ' } });
    expect(emptyPrompt.isError).toBe(true);
    expect(JSON.parse(emptyPrompt.content[0].text).code).toBe('INVALID_ARGS');

    const failedExec: any = await client.callTool({ name: 'trae_exec', arguments: { prompt: 'Do work' } });
    expect(failedExec.isError).toBe(true);
    expect(failedExec.content[0].text).not.toContain(SECRET_TOKEN);
    expect(failedExec.content[0].text).toContain('[redacted]');

    const unknown: any = await client.callTool({ name: 'nonexistent_tool', arguments: {} });
    expect(unknown.isError).toBe(true);
    expect(JSON.parse(unknown.content[0].text).code).toBe('UNKNOWN_TOOL');
  });
});
