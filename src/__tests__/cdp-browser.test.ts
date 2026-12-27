import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CdpBrowserManager,
  createLocalBrowserBridge,
  findLocalBrowserExecutable,
  type CdpBrowserOptions,
} from '../hub/browser/cdpBrowser';
import {
  buildLocalToolsSystemNote,
  executeLocalToolCall,
  getAnthropicToolSchemas,
  getGoogleToolSchemas,
  getOpenAiToolSchemas,
} from '../hub/drivers/apiAgentTools';

class FakeChild extends EventEmitter {
  pid = 4242;
  exitCode: number | null = null;
  kill = vi.fn();
}

interface SnapshotState {
  href: string;
  title: string;
  text: string;
  refs: string[];
  captcha: string;
  missing: boolean;
}

type SendHandler = (ws: FakeWebSocket, msg: any) => void;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static onSend: SendHandler | null = null;

  url: string;
  closed = false;
  sent: any[] = [];
  private listeners = new Map<string, Array<(...args: any[]) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
    setTimeout(() => this.emit('open'), 0);
  }

  on(event: string, cb: (...args: any[]) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(cb);
    this.listeners.set(event, list);
  }

  emit(event: string, ...args: any[]): void {
    for (const cb of [...(this.listeners.get(event) ?? [])]) cb(...args);
  }

  send(raw: string): void {
    const msg = JSON.parse(raw);
    this.sent.push(msg);
    FakeWebSocket.onSend?.(this, msg);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createHarness(overrides: Partial<CdpBrowserOptions> = {}) {
  const hubDir = makeTempDir('agy-cdp-browser-');
  const child = new FakeChild();
  const children: FakeChild[] = [child];
  const snapshot: SnapshotState = {
    href: 'https://example.com/',
    title: 'Example',
    text: 'Hello world',
    refs: [],
    captcha: '',
    missing: false,
  };
  let actResult: any = { message: 'ok' };
  const activity: Array<'start' | 'end'> = [];

  const fetchImpl = vi.fn(async (input: any) => {
    expect(String(input)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/json\/list$/);
    return {
      ok: true,
      json: async () => [
        { type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/fake' },
      ],
    } as unknown as Response;
  });

  const spawnImpl = vi.fn((command: string, args: string[]) => {
    if (command === 'taskkill') return new EventEmitter() as any;
    return child as any;
  }) as unknown as typeof import('node:child_process').spawn;

  FakeWebSocket.onSend = (ws: FakeWebSocket, msg: any) => {
    const reply = (result: any) => {
      setTimeout(() => ws.emit('message', JSON.stringify({ id: msg.id, result })), 0);
    };
    if (msg.method === 'Page.navigate') {
      reply({});
      return;
    }
    if (msg.method === 'Runtime.evaluate') {
      const expression = String(msg.params?.expression ?? '');
      if (expression === 'document.readyState') {
        reply({ result: { value: 'complete' } });
        return;
      }
      if (expression.includes('const CAP =')) {
        reply({ result: { value: { ...snapshot, refs: [...snapshot.refs] } } });
        return;
      }
      if (expression.includes('const action =')) {
        reply({ result: { value: actResult } });
        return;
      }
      reply({ result: { value: null } });
      return;
    }
    reply({});
  };

  const manager = new CdpBrowserManager({
    hubDir,
    executablePath: '/fake/browser',
    headless: true,
    fetchImpl,
    webSocketImpl: FakeWebSocket as any,
    spawnImpl,
    commandTimeoutMs: 2000,
    navigationTimeoutMs: 2000,
    skipDnsCheck: true,
    onActivity: (phase) => activity.push(phase),
    ...overrides,
  });

  return {
    manager,
    hubDir,
    child,
    children,
    snapshot,
    activity,
    fetchImpl,
    spawnImpl,
    setActResult(value: any) {
      actResult = value;
    },
  };
}

let fetchSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  FakeWebSocket.instances = [];
  FakeWebSocket.onSend = null;
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((async () => {
    throw new Error('Unexpected real network fetch in cdp-browser tests');
  }) as unknown as typeof fetch);
});

afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
  vi.restoreAllMocks();
  FakeWebSocket.onSend = null;
  FakeWebSocket.instances = [];
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('findLocalBrowserExecutable', () => {
  it('finds Microsoft Edge / Chrome on win32 from Program Files roots', () => {
    const edgePath = 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe';
    const edge = findLocalBrowserExecutable({
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files' },
      existsSync: (p) => p === edgePath,
    });
    expect(edge).toBe(edgePath);

    const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const chrome = findLocalBrowserExecutable({
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files' },
      existsSync: (p) => p === chromePath,
    });
    expect(chrome).toBe(chromePath);
  });

  it('finds Edge / Chrome app bundles on darwin (system and user Applications)', () => {
    const homeChrome = '/Users/tester/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const found = findLocalBrowserExecutable({
      platform: 'darwin',
      env: { HOME: '/Users/tester' },
      existsSync: (p) => p === homeChrome,
    });
    expect(found).toBe(homeChrome);

    const sysEdge = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
    const edge = findLocalBrowserExecutable({
      platform: 'darwin',
      env: { HOME: '/Users/tester' },
      existsSync: (p) => p === sysEdge,
    });
    expect(edge).toBe(sysEdge);
  });

  it('finds linux Chromium / Chrome binaries under /usr/bin', () => {
    const found = findLocalBrowserExecutable({
      platform: 'linux',
      env: {},
      existsSync: (p) => p === '/usr/bin/chromium',
    });
    expect(found).toBe('/usr/bin/chromium');

    const chrome = findLocalBrowserExecutable({
      platform: 'linux',
      env: {},
      existsSync: (p) => p === '/usr/bin/google-chrome-stable',
    });
    expect(chrome).toBe('/usr/bin/google-chrome-stable');
  });

  it('returns null when no local browser exists or platform is unsupported', () => {
    expect(findLocalBrowserExecutable({ platform: 'linux', env: {}, existsSync: () => false })).toBeNull();
    expect(findLocalBrowserExecutable({ platform: 'darwin', env: {}, existsSync: () => false })).toBeNull();
    expect(findLocalBrowserExecutable({ platform: 'win32', env: {}, existsSync: () => true })).toBeNull();
    expect(findLocalBrowserExecutable({ platform: 'aix', env: {}, existsSync: () => true })).toBeNull();
  });
});

describe('CdpBrowserManager SSRF and CAPTCHA guards', () => {
  it('blocks http://127.0.0.1 and file:// before spawning a browser', async () => {
    const h = createHarness();
    await expect(h.manager.open('http://127.0.0.1:8080/admin')).rejects.toThrow(/private or reserved/i);
    await expect(h.manager.open('file:///etc/passwd')).rejects.toThrow(/Blocked URL scheme/i);

    expect(h.spawnImpl).not.toHaveBeenCalled();
    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(h.manager.isRunning()).toBe(false);
  });

  it('blocks a post-navigation redirect to http://169.254.169.254', async () => {
    const h = createHarness();
    h.snapshot.href = 'http://169.254.169.254/latest/meta-data/';
    h.snapshot.title = 'Instance metadata';
    h.snapshot.text = 'secret-credential-material';

    await expect(h.manager.open('https://example.com/redirect')).rejects.toThrow(/private or reserved/i);

    expect(FakeWebSocket.instances).toHaveLength(1);
    const evaluateCalls = FakeWebSocket.instances[0].sent.filter((m) => m.method === 'Runtime.evaluate');
    expect(evaluateCalls.length).toBeGreaterThan(0);
    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('returns BLOCKED_CAPTCHA when the page reports captcha markers without bypassing', async () => {
    const h = createHarness();
    h.snapshot.href = 'https://example.com/challenge';
    h.snapshot.title = 'Just a moment...';
    h.snapshot.captcha = 'CAPTCHA/bot-challenge marker detected (div.g-recaptcha)';
    h.snapshot.text = 'page body that must not be returned';

    const output = await h.manager.open('https://example.com/');

    expect(output).toContain('BLOCKED_CAPTCHA:');
    expect(output).toContain('CAPTCHA/bot-challenge marker detected');
    expect(output).toContain('<untrusted_web_content source="https://example.com/challenge">');
    expect(output).toContain('</untrusted_web_content>');
    expect(output).not.toContain('page body that must not be returned');

    const bridge = createLocalBrowserBridge(h.manager);
    const bridged = await bridge.browserOpen('https://example.com/');
    expect(bridged.ok).toBe(false);
    expect(bridged.output).toContain('BLOCKED_CAPTCHA:');
  });
});

describe('CdpBrowserManager open/act/extract and lifecycle', () => {
  it('open/act/extract return [eN] refs, redact sk-/ghp_ secrets, wrap in untrusted fence and fire onActivity', async () => {
    const h = createHarness();
    h.snapshot.href = 'https://example.com/page';
    h.snapshot.title = 'Example Page';
    h.snapshot.text = 'Hello sk-live1234567890 and ghp_abcdefghij1234567890';
    h.snapshot.refs = ['e1 [a] Docs', 'e2 [button] Submit'];

    const opened = await h.manager.open('https://example.com/page');
    expect(opened).toContain('<untrusted_web_content source="https://example.com/page">');
    expect(opened).toContain('</untrusted_web_content>');
    expect(opened).toContain('Interactive elements (2):');
    expect(opened).toContain('e1 [a] Docs');
    expect(opened).toContain('e2 [button] Submit');
    expect(opened).toContain('[REDACTED]');
    expect(opened).not.toContain('sk-live1234567890');
    expect(opened).not.toContain('ghp_abcdefghij1234567890');
    expect(h.activity).toEqual(['start', 'end']);

    h.setActResult({ message: 'Clicked e1' });
    const acted = await h.manager.act({ action: 'click', ref: 'e1' });
    expect(acted).toContain('Action: Clicked e1');
    expect(acted).toContain('e1 [a] Docs');
    expect(acted).toContain('<untrusted_web_content source="https://example.com/page">');
    expect(h.activity).toEqual(['start', 'end', 'start', 'end']);

    const extracted = await h.manager.extract({ selector: 'main', maxChars: 500 });
    expect(extracted).toContain('Hello [REDACTED] and [REDACTED]');
    expect(extracted).toContain('<untrusted_web_content');
    expect(extracted).not.toContain('Interactive elements');
    expect(h.activity).toEqual(['start', 'end', 'start', 'end', 'start', 'end']);

    await expect(h.manager.act({ action: 'click', ref: 'evil' })).rejects.toThrow(/Invalid element ref/);
    await expect(h.manager.act({ action: 'hack' as any })).rejects.toThrow(/Unsupported browser action/);
  });

  it('stop() closes the WebSocket and terminates the browser process cleanly', async () => {
    const h = createHarness();
    await h.manager.open('https://example.com/');
    expect(h.manager.isRunning()).toBe(true);
    const ws = FakeWebSocket.instances[0];
    expect(ws.closed).toBe(false);

    await h.manager.stop();

    expect(ws.closed).toBe(true);
    expect(h.manager.isRunning()).toBe(false);
    if (process.platform === 'win32') {
      expect(h.spawnImpl).toHaveBeenCalledWith(
        'taskkill',
        ['/PID', '4242', '/T', '/F'],
        expect.objectContaining({ stdio: 'ignore' }),
      );
    } else {
      expect(h.child.kill).toHaveBeenCalledWith('SIGTERM');
    }

    await expect(h.manager.stop()).resolves.toBeUndefined();
  });
});

describe('apiAgentTools with createLocalBrowserBridge', () => {
  it('exposes browser_open/browser_act/browser_extract while hiding write_file/edit_file/run_command', () => {
    const opts = { webEnabled: true, browserEnabled: true };
    const openaiNames = getOpenAiToolSchemas(true, opts).map((s: any) => s.function.name);
    const anthropicNames = getAnthropicToolSchemas(true, opts).map((s: any) => s.name);
    const googleSchemas = getGoogleToolSchemas(true, opts) as Array<{ functionDeclarations: any[] }>;
    const googleNames = googleSchemas[0].functionDeclarations.map((d) => d.name);

    for (const names of [openaiNames, anthropicNames, googleNames]) {
      expect(names).toContain('browser_open');
      expect(names).toContain('browser_act');
      expect(names).toContain('browser_extract');
      expect(names).not.toContain('write_file');
      expect(names).not.toContain('edit_file');
      expect(names).not.toContain('run_command');
    }

    const note = buildLocalToolsSystemNote('/tmp/ws', true, opts);
    expect(note).toContain('browser_open, browser_act, browser_extract');
    expect(note).toMatch(/read-only/i);
  });

  it('routes browser tools through the bridge and strictly rejects write_file/edit_file/run_command', async () => {
    const h = createHarness();
    h.snapshot.href = 'https://example.com/app';
    h.snapshot.title = 'App';
    h.snapshot.text = 'Token sk-live1234567890';
    h.snapshot.refs = ['e1 [button] Go'];
    const bridge = createLocalBrowserBridge(h.manager);
    const cwd = makeTempDir('agy-cdp-tools-');
    const ctx = {
      cwd,
      allowShell: true,
      modifiedFiles: new Set<string>(),
      web: { search: vi.fn(), fetch: vi.fn(), ...bridge },
    };

    const openRes = await executeLocalToolCall(
      { name: 'browser_open', args: { url: 'https://example.com/app' } },
      ctx,
    );
    expect(openRes.ok).toBe(true);
    expect(openRes.output).toContain('e1 [button] Go');
    expect(openRes.output).toContain('[REDACTED]');
    expect(openRes.output).toContain('<untrusted_web_content');

    h.setActResult({ message: 'Clicked e1' });
    const actRes = await executeLocalToolCall(
      { name: 'browser_act', args: { action: 'click', ref: 'e1' } },
      ctx,
    );
    expect(actRes.ok).toBe(true);
    expect(actRes.output).toContain('Action: Clicked e1');

    const extractRes = await executeLocalToolCall(
      { name: 'browser_extract', args: { selector: 'body', maxChars: 1000 } },
      ctx,
    );
    expect(extractRes.ok).toBe(true);
    expect(extractRes.output).toContain('Token [REDACTED]');

    const ssrfRes = await executeLocalToolCall(
      { name: 'browser_open', args: { url: 'http://127.0.0.1:8080/' } },
      ctx,
    );
    expect(ssrfRes.ok).toBe(false);
    expect(ssrfRes.output).toMatch(/private or reserved/i);

    const rejectedCalls = [
      { name: 'write_file', args: { path: 'should-not-exist.txt', content: 'x' } },
      { name: 'edit_file', args: { path: 'should-not-exist.txt', target: 'a', replacement: 'b' } },
      { name: 'run_command', args: { command: 'echo hi' } },
    ];
    for (const call of rejectedCalls) {
      const res = await executeLocalToolCall(call, ctx);
      expect(res.ok).toBe(false);
      expect(res.output).toMatch(/disabled in read-only mode/i);
    }
    expect(fs.existsSync(path.join(cwd, 'should-not-exist.txt'))).toBe(false);
    expect(ctx.modifiedFiles.size).toBe(0);

    await h.manager.stop();
  });
});
