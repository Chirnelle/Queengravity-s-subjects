/**
 * Auto architecture mode: light level by default, project level once the work has
 * outgrown it. Covers policy, persistence, the decision rules, the plugin hook
 * process against a live Hub, the MCP tool list and the panel.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AUTO_MAX_DIRECT_FILES, AutoModeController, countDagWriteTasks } from '../hub/autoMode';
import { resolveArchitecturePolicy } from '../hub/contractV1';
import { createHubRuntime } from '../hub/index';
import { HubStateStore } from '../hub/stateStore';
import type { ProviderConfig } from '../hub/types';
import { renderArchitectureBar } from '../hud/overviewPanel';
import {
  buildActivity,
  detectLevelRequest,
  readCheckOutcome,
} from '../../plugin/antigravity-subagent-hub/scripts/auto-mode-hook.mjs';
import {
  HUB_LIGHT_TOOL_NAMES,
  buildHubInstructions,
  buildHubToolsForProfile,
} from '../../scripts/hub-mcp-schema.mjs';

const HOOK_SCRIPT = path.resolve(__dirname, '../../plugin/antigravity-subagent-hub/scripts/auto-mode-hook.mjs');
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-auto-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function openStore(dataDir = tempDir(), mode: 'auto' | 'fresh' = 'auto'): HubStateStore {
  const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env: {} as NodeJS.ProcessEnv });
  if (mode === 'auto') store.setArchitectureMode('auto');
  cleanups.push(() => store.dispose());
  return store;
}

const levelOf = (store: HubStateStore, sessionId: string) =>
  store.getEffectiveState(sessionId).architecture?.autoLevel ?? 'light';

describe('Auto mode policy and persistence', () => {
  it('needs no packet at light level and applies the Demiurge gates at project level', () => {
    const light = resolveArchitecturePolicy({ mode: 'auto' });
    expect(light).toMatchObject({ mode: 'auto', autoLevel: 'light', allowSubagents: true, canImplement: true });
    expect(light.requiresPacketForWrite).toBeUndefined();

    const { autoLevel, ...gates } = resolveArchitecturePolicy({ mode: 'auto', autoLevel: 'project' });
    expect(autoLevel).toBe('project');
    expect(gates).toEqual(resolveArchitecturePolicy({ mode: 'demiurge' }));
    // The level means nothing outside Auto mode.
    expect(resolveArchitecturePolicy({ mode: 'orchestrator', autoLevel: 'project' }).mode).toBe('orchestrator');
  });

  it('is the default for new installs only', () => {
    expect(openStore(tempDir(), 'fresh').getState().architecture).toEqual({ mode: 'demiurge' });
    for (const [saved, expected] of [[{ mode: 'demiurge' }, 'demiurge'], [undefined, 'demiurge'], [{ mode: 'auto' }, 'auto']] as const) {
      const dir = tempDir();
      fs.mkdirSync(path.join(dir, 'hub'));
      fs.writeFileSync(path.join(dir, 'hub', 'hub-state.json'), JSON.stringify({ version: 1, architecture: saved }));
      expect(openStore(dir, 'fresh').getState().architecture?.mode).toBe(expected);
    }
  });

  it('keeps the level per conversation across restarts until a mode is chosen again', () => {
    const dir = tempDir();
    const store = openStore(dir);
    store.setSessionAutoLevel('a', { level: 'project', pinned: false, reason: 'files', files: ['/p/1.ts'] });
    expect([levelOf(store, 'a'), levelOf(store, 'b')]).toEqual(['project', 'light']);
    // Unrelated per-conversation settings must not drop it.
    store.setLowPrivacyDisabled(true, 'a');
    store.setLowPrivacyDisabled(false, 'a');
    store.setSessionArchitectureOverride('a', { mode: 'boss' });
    store.setSessionArchitectureOverride('a', null);

    const reloaded = openStore(dir);
    expect(reloaded.getSessionSettings('a')?.auto).toMatchObject({ level: 'project', reason: 'files', files: ['/p/1.ts'] });
    reloaded.setSessionSettings('a', { architecture: { mode: 'auto' } });
    expect(levelOf(reloaded, 'a')).toBe('light');
  });

  it('accepts a level from the panel only while the conversation is in Auto mode', () => {
    const store = openStore();
    store.setSessionSettings('a', { architecture: { autoLevel: 'project' } });
    expect(store.getSessionSettings('a')).toMatchObject({ auto: { level: 'project', pinned: true, reason: 'panel' } });
    expect(store.getSessionSettings('a')?.architecture).toBeUndefined();
    expect(() => store.setSessionSettings('a', { architecture: { autoLevel: 'huge' } })).toThrowError(/light or project/);
    store.setArchitectureMode('demiurge');
    expect(() => store.setSessionSettings('b', { architecture: { autoLevel: 'light' } })).toThrowError(/Auto mode/);
    expect(store.getEffectiveState('a').architecture).toEqual({ mode: 'demiurge' });
  });

  it('announces a level change so MCP hosts re-read the tool list', () => {
    const store = openStore();
    let dirty = 0;
    store.onSchemaDirty(() => { dirty += 1; });
    store.setSessionAutoLevel('a', { level: 'project', pinned: false, reason: 'dag' });
    expect(dirty).toBe(1);
  });
});

describe('Auto mode decisions', () => {
  const project = path.resolve('/work/app');
  const write = (file: string, extra: Record<string, unknown> = {}) => ({
    sessionId: 'a',
    writePath: path.join(project, file),
    cwd: project,
    workspacePaths: [project],
    ...extra,
  });
  const check = (outcome: 'passed' | 'failed', callId: string) => ({ sessionId: 'a', check: outcome, callId, workspacePaths: [project] });

  function setup(options: { canDispatch?: () => boolean } = {}) {
    const store = openStore();
    const auto = new AutoModeController({ store, env: {}, ...options });
    const edit = (count: number) => {
      for (let i = 1; i <= count; i += 1) expect(auto.observe(write(`f${i}.ts`)).decision).toBe('allow');
    };
    return { store, auto, edit };
  }

  it('lets a conversation change five files and moves the sixth to project level', () => {
    const { store, auto, edit } = setup();
    edit(AUTO_MAX_DIRECT_FILES);
    edit(AUTO_MAX_DIRECT_FILES); // the same files again do not count
    expect(levelOf(store, 'a')).toBe('light');

    const sixth = auto.observe(write('f6.ts'));
    expect(sixth).toMatchObject({ active: true, decision: 'deny', level: 'project' });
    expect(sixth.reason).toContain('submit_and_wait');
    expect(store.getSessionSettings('a')?.auto).toMatchObject({ level: 'project', pinned: false, reason: 'files' });
    // Started work can be finished, other conversations are untouched.
    expect(auto.observe(write('f1.ts')).decision).toBe('allow');
    expect(auto.observe(write('f6.ts', { sessionId: 'b' })).decision).toBe('allow');

    const afterRestart = new AutoModeController({ store, env: {} });
    expect(afterRestart.observe(write('f1.ts')).decision).toBe('allow');
    expect(afterRestart.observe(write('f7.ts')).decision).toBe('deny');
  });

  it('ignores artifacts and files outside the project', () => {
    const { store, auto } = setup();
    const artifactDir = path.join(project, '.brain');
    for (let i = 0; i < 10; i += 1) {
      auto.observe(write(path.join('.brain', `plan${i}.md`), { artifactDir }));
      auto.observe({ ...write('x'), writePath: path.resolve(`/elsewhere/${i}.txt`) });
    }
    expect(auto.observe(write('f1.ts', { artifactDir })).decision).toBe('allow');
    expect(levelOf(store, 'a')).toBe('light');
  });

  it('moves up after two failed fixes in a row, not after re-running the same failure', () => {
    const { store, auto, edit } = setup();
    auto.observe(check('failed', '1'));
    auto.observe(check('failed', '2'));
    expect(levelOf(store, 'a')).toBe('light');
    edit(1);
    auto.observe(check('passed', '3'));
    edit(1);
    auto.observe(check('failed', '4'));
    edit(1);
    expect(levelOf(store, 'a')).toBe('light');
    auto.observe(check('failed', '5'));
    expect(store.getSessionSettings('a')?.auto).toMatchObject({ level: 'project', reason: 'verify' });
  });

  it('counts a check reported by two installed hooks once', () => {
    const { store, auto, edit } = setup();
    auto.observe(check('failed', '1'));
    edit(1);
    auto.observe(check('failed', '1'));
    expect(levelOf(store, 'a')).toBe('light');
  });

  it('follows the user: a request or panel choice wins and stays', () => {
    const { store, auto, edit } = setup();
    expect(auto.observe(write('f1.ts', { promptId: 'p1', request: 'project' })).decision).toBe('deny');
    expect(store.getSessionSettings('a')?.auto).toMatchObject({ pinned: true, reason: 'request' });

    // Later tool calls of the same prompt must not undo a panel change.
    store.setSessionSettings('a', { architecture: { autoLevel: 'light' } });
    expect(auto.observe(write('f1.ts', { promptId: 'p1', request: 'project' })).decision).toBe('allow');
    edit(12);
    auto.noteDag('a', 5);
    expect(levelOf(store, 'a')).toBe('light');
    auto.observe(write('f1.ts', { promptId: 'p2' }));
    expect(auto.observe(write('new.ts', { promptId: 'p1', request: 'project' })).decision).toBe('deny');
  });

  it('moves up on a multi-task plan but not on a single or read-only one', () => {
    const task = (taskId: string, allowedPaths: string[]) => ({ taskId, allowedPaths });
    const readOnly = { tasks: [task('a', []), task('b', []), task('c', ['x.ts'])] };
    expect(countDagWriteTasks(readOnly)).toBe(1);
    expect(countDagWriteTasks({ dag: { tasks: [task('a', ['x.ts']), task('b', ['y.ts'])] } })).toBe(2);
    const { store, auto } = setup();
    auto.noteDag('a', 1);
    expect(levelOf(store, 'a')).toBe('light');
    auto.noteDag('a', 2);
    expect(store.getSessionSettings('a')?.auto).toMatchObject({ level: 'project', reason: 'dag' });
  });

  it('never blocks direct work when no worker can take it, in Solo projects or in other modes', () => {
    const stranded = setup({ canDispatch: () => false });
    stranded.edit(8);
    expect(levelOf(stranded.store, 'a')).toBe('project');

    const { store, auto } = setup();
    const toy = tempDir();
    fs.writeFileSync(path.join(toy, 'AGENTS.md'), 'AGY_SOLO=1\n');
    for (let i = 0; i < 8; i += 1) {
      expect(auto.observe({ sessionId: 'a', writePath: path.join(toy, `${i}.ts`), workspacePaths: [toy] }).active).toBe(false);
    }
    store.setArchitectureMode('demiurge');
    expect(auto.observe(write('f1.ts', { promptId: 'p', request: 'project' }))).toEqual({ active: false, decision: 'allow' });
    expect(auto.observe({ writePath: path.join(project, 'f.ts') })).toEqual({ active: false, decision: 'allow' });
    expect(store.getSessionSettings('a')).toBeUndefined();
  });
});

describe('Auto mode hook payload', () => {
  it('recognises explicit level requests only', () => {
    for (const prompt of ['这个按大工程做', '请切换到工程模式再开始', 'Use project mode for this', 'treat this as a big project']) {
      expect(detectLevelRequest(prompt), prompt).toBe('project');
    }
    for (const prompt of ['按轻量做就行', '切回轻量档', 'switch back to light mode']) {
      expect(detectLevelRequest(prompt), prompt).toBe('light');
    }
    for (const prompt of ['不要按大工程做', "don't use project mode", '这是个大工程', '修一下按钮颜色', '用轻量还是按大工程做？', '', undefined]) {
      expect(detectLevelRequest(prompt), String(prompt)).toBeNull();
    }
  });

  it('reads the outcome of test and build commands only', () => {
    const failed = 'The command failed with exit code: 1\nOutput: 2 tests failed';
    expect(readCheckOutcome('npm test', failed, '')).toBe('failed');
    expect(readCheckOutcome('cd app && npx vitest run', 'ok', 'exit status 1')).toBe('failed');
    expect(readCheckOutcome('npx tsc --noEmit', 'The command completed successfully.', '')).toBe('passed');
    expect(readCheckOutcome('cargo test', `Exit code: 0\n${'x'.repeat(2000)} exit code 1 ${'x'.repeat(2000)}`, '')).toBe('passed');
    expect(readCheckOutcome('npm test', 'Command is running in the background', '')).toBeNull();
    expect(readCheckOutcome('npm test', '', '')).toBeNull();
    expect(readCheckOutcome('ls missing', failed, '')).toBeNull();
    expect(readCheckOutcome('npm install', failed, '')).toBeNull();
  });

  it('reports facts, never prompt text, file contents or command output', () => {
    const base = {
      conversationId: 'child',
      rootConversationId: 'root',
      stepIdx: 7,
      lastUserInput: 'secret prompt 按大工程做',
      workspacePaths: ['/w'],
    };
    const pre = buildActivity({
      ...base,
      hookEventName: 'PreToolUse',
      toolCall: { id: 't1', name: 'write_file', args: { Path: '/w/a.ts', Content: 'secret content' } },
    });
    expect(pre).toMatchObject({ sessionId: 'root', writePath: '/w/a.ts', request: 'project', callId: 't1' });
    const post = buildActivity({
      ...base,
      hookEventName: 'PostToolUse',
      result: 'exit code: 1 secret output',
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test -- secret' } },
    });
    expect(post).toMatchObject({ check: 'failed', callId: '7' });
    expect(JSON.stringify([pre, post])).not.toContain('secret');
    expect(buildActivity({ ...base, hookEventName: 'PreToolUse', toolCall: { name: 'replace_file_content', args: { TargetFile: '/w/b.ts' } } }))
      .toMatchObject({ writePath: '/w/b.ts' });
    expect(buildActivity({ conversationId: 'c', hookEventName: 'PostToolUse', result: 'ok', toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } })).toBeNull();
  });
});

describe('Auto mode end to end', () => {
  const provider: ProviderConfig = {
    id: 'ollama',
    label: 'Ollama',
    driver: 'api_agent',
    quota_driver: 'local_ledger',
    api_format: 'openai',
    base_url: 'http://127.0.0.1:9/v1',
    api_key_ref: 'env:TEST_LOCAL_KEY',
    category: 'local',
    models: [{ id: 'qwen4', context_window: 32768 }],
  };

  async function startHub() {
    const dataDir = tempDir();
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir);
    fs.writeFileSync(path.join(hubDir, 'providers.json'), JSON.stringify({ version: 1, providers: [provider] }));
    const tier = { label: 'Free', chain: ['ollama:qwen4'], fallback_on: ['error'] };
    fs.writeFileSync(path.join(hubDir, 'tiers.json'), JSON.stringify({ version: 1, tiers: { free_first: tier, cheap_workhorse: tier } }));
    const runtime = await createHubRuntime({
      dataDir,
      port: 0,
      watch: false,
      cliReady: false,
      env: { TEST_LOCAL_KEY: 'local-dummy' } as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    runtime.store.setArchitectureMode('auto');
    let stopped = false;
    const stop = async () => { if (!stopped) { stopped = true; await runtime.stop(); } };
    cleanups.push(stop);
    const request = async (pathname: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${runtime.port}${pathname}`, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: `Bearer ${runtime.token}`, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, json: (await response.json()) as any };
    };
    return { dataDir, runtime, request, stop };
  }

  function runHook(dataDir: string, payload: unknown, env: Record<string, string> = {}): Promise<any> {
    return new Promise((resolve, reject) => {
      const childEnv = { ...process.env, ...env };
      if (!env.AGY_DELEGATION_DEPTH) delete childEnv.AGY_DELEGATION_DEPTH;
      delete childEnv.AGY_SOLO;
      const child = spawn(process.execPath, [HOOK_SCRIPT, '--data-dir', dataDir], { env: childEnv });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${code}`))));
      child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });
  }

  it('escalates through the real hook process, then lets writes through once the Hub is gone', async () => {
    const { dataDir, request, stop } = await startHub();
    const workspace = tempDir();
    const payload = (file: string) => ({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-1',
      workspacePaths: [workspace],
      cwd: workspace,
      toolCall: { id: file, name: 'write_file', args: { Path: path.join(workspace, file), Content: 'x' } },
    });
    const packetless = { prompt: 'edit a file', cwd: workspace, sessionId: 'conv-1' };
    // Asked from another conversation: the failed call puts the only provider in cooldown.
    for (let i = 1; i <= 5; i += 1) expect(await runHook(dataDir, payload(`${i}.ts`))).toEqual({});
    expect(await runHook(dataDir, payload('6.ts'), { AGY_DELEGATION_DEPTH: '1' })).toEqual({});
    expect(await runHook(dataDir, payload('6.ts'))).toMatchObject({ decision: 'deny', reason: expect.stringContaining('submit_and_wait') });

    const arch = await request('/_hub/architecture?sessionId=conv-1');
    expect(arch.json).toMatchObject({ architecture: { mode: 'auto', autoLevel: 'project' }, policy: { requiresPacketForWrite: true } });
    const after = await request('/_hub/delegate', packetless);
    expect(after).toMatchObject({ status: 422, json: { code: 'DEMIURGE_PACKET_REQUIRED' } });

    const lowered = await request('/_hub/architecture', { sessionId: 'conv-1', autoLevel: 'light' });
    expect(lowered.json.architecture).toMatchObject({ mode: 'auto', autoLevel: 'light' });
    expect(await runHook(dataDir, payload('6.ts'))).toEqual({});
    await request('/_hub/architecture', { sessionId: 'conv-1', autoLevel: 'project' });
    expect(await runHook(dataDir, payload('7.ts'))).toMatchObject({ decision: 'deny' });

    expect(await runHook(dataDir, 'not json')).toEqual({});
    await stop();
    expect(await runHook(dataDir, payload('8.ts'))).toEqual({});
  });
});

describe('Auto mode MCP tool list', () => {
  const names = (snapshot: unknown, sessionId?: string) =>
    buildHubToolsForProfile('all', snapshot, sessionId).map((tool: { name: string }) => tool.name);
  const full = names(null);
  const snapshot = (state: Record<string, unknown>) => ({ state: { architecture: { mode: 'auto' }, ...state } });

  it('lists only the light tools until a conversation needs the rest', () => {
    expect(names(snapshot({}))).toEqual(HUB_LIGHT_TOOL_NAMES);
    expect(HUB_LIGHT_TOOL_NAMES.length).toBeLessThan(full.length);
    const light = JSON.stringify(buildHubToolsForProfile('all', snapshot({})));
    expect(light).toContain('light level');
    expect(light).not.toContain('demiurge');

    const project = { auto: { level: 'project', at: Date.now() } };
    const stale = { auto: { level: 'project', at: Date.now() - 48 * 3_600_000 } };
    expect(names(snapshot({ sessionSettings: { a: project } }))).toEqual(full);
    expect(names(snapshot({ sessionSettings: { a: stale } }))).toEqual(HUB_LIGHT_TOOL_NAMES);
    expect(names(snapshot({ sessionSettings: { a: { swarmEnabled: true } } }))).toEqual(full);
    expect(names(snapshot({ sessionSettings: { a: { architecture: { mode: 'boss' } } } }))).toEqual(full);
    // A server bound to one conversation ignores the others.
    expect(names(snapshot({ sessionSettings: { a: project } }), 'b')).toEqual(HUB_LIGHT_TOOL_NAMES);
    expect(names({ state: { architecture: { mode: 'demiurge' } } })).toEqual(full);
  });

  it('starts with a short guide in Auto mode and the full one otherwise', () => {
    const guide = buildHubInstructions(null, 'all', 'auto');
    expect(guide).toContain('architecture mode: auto');
    expect(guide).not.toMatch(/MANDATORY/);
    expect(guide.length).toBeLessThan(buildHubInstructions(null, 'all').length / 5);
    expect(buildHubInstructions(null, 'all', 'demiurge')).toBe(buildHubInstructions(null, 'all'));
  });
});

describe('Auto mode panel', () => {
  const bar = (state: Record<string, unknown>, activeSessionId: string | null = 'conv-1') =>
    renderArchitectureBar({ snapshot: { state } as never, activeSessionId, hudScopeMode: 'session' });

  it('shows the level, why it changed, and a switch to the other level', () => {
    const light = bar({ architecture: { mode: 'auto' } });
    expect(light).toContain('data-agy-arch-mode="auto"');
    expect(light).toContain('data-agy-auto-level="light"');
    expect(light).toMatch(/data-agy-hub-control="auto-level" data-agy-hub-value="project"/);

    const raised = bar({
      architecture: { mode: 'auto' },
      sessionSettings: { 'conv-1': { auto: { level: 'project', pinned: false, reason: 'files' } } },
    });
    expect(raised).toContain('more than 5 files changed');
    expect(raised).toMatch(/data-agy-hub-control="auto-level" data-agy-hub-value="light"/);

    expect(bar({ architecture: { mode: 'auto' } }, null)).not.toContain('data-agy-hub-control="auto-level"');
    expect(bar({ architecture: { mode: 'demiurge' } })).not.toContain('data-agy-auto-level');
  });
});
