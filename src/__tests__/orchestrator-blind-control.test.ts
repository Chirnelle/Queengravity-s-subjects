import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ANTIGRAVITY_241_PROBE,
  ANTIGRAVITY_242_PROBE,
  ANTIGRAVITY_CAPABILITY_PROBE,
  ANTIGRAVITY_CURRENT_PROBE,
  buildDispatcherSystemPrompt,
  DISPATCHER_ALLOWED_TOOLS,
  DISPATCHER_BLIND_CONTROL_CONFIG,
  DISPATCHER_DESCRIPTION,
  DISPATCHER_LEAK_GUARDS,
  DISPATCHER_PROMPT_BUDGET_TOKENS,
  DISPATCHER_STAGES,
  DISPATCHER_SYSTEM_PROMPT,
  DISPATCHER_THINKING_LEVEL,
  estimateDispatcherPromptTokens,
  isDispatcherToolAllowed,
} from '../hub/orchestrator';
import { isSoloModeActive } from '../hub/contractV1';

const repoRoot = process.cwd();
const dispatcherMdPath = path.join(repoRoot, '.agents', 'agents', 'dispatcher.md');
const hooksJsonPath = path.join(repoRoot, '.agents', 'hooks.json');

interface HookCommand {
  type: string;
  command: string;
  timeout?: number;
}

interface HookGroup {
  matcher: string;
  hooks: HookCommand[];
}

interface HookEventConfig {
  enabled?: boolean;
  PreToolUse?: HookGroup[];
  PostToolUse?: HookGroup[];
}

type HooksFile = Record<string, HookEventConfig>;

const tempDirs: string[] = [];

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-blind-control-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function readDispatcher(): {
  frontmatter: Record<string, string | string[]>;
  body: string;
} {
  const raw = fs.readFileSync(dispatcherMdPath, 'utf8').replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw);
  expect(match).not.toBeNull();
  const matched = match as RegExpExecArray;
  const fmRaw = matched[1];
  const body = (matched[2] ?? '').trim();
  const frontmatter: Record<string, string | string[]> = {};
  let currentListKey: string | null = null;
  for (const line of fmRaw.split('\n')) {
    if (/^\s+-\s+/.test(line) && currentListKey) {
      const item = line.replace(/^\s+-\s+/, '').trim();
      const existing = frontmatter[currentListKey];
      if (Array.isArray(existing)) {
        existing.push(item);
      }
      continue;
    }
    const fieldMatch = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
    if (!fieldMatch) {
      continue;
    }
    const key = fieldMatch[1];
    const value = fieldMatch[2].trim();
    if (value === '') {
      frontmatter[key] = [];
      currentListKey = key;
    } else {
      frontmatter[key] = value.replace(/^['"]|['"]$/g, '');
      currentListKey = null;
    }
  }
  return { frontmatter, body };
}

function readHooks(): HooksFile {
  return JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8')) as HooksFile;
}

function hookCommands(): { pre: string; post: string } {
  const hooksFile = readHooks();
  return {
    pre: hooksFile.deny_direct_io?.PreToolUse?.[0]?.hooks?.[0]?.command ?? '',
    post: hooksFile.truncate_result?.PostToolUse?.[0]?.hooks?.[0]?.command ?? '',
  };
}

interface HookRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  parsed: Record<string, unknown>;
}

function runHook(
  command: string,
  input: string,
  options: { guard?: boolean; cwd?: string; hubStatePath?: string; env?: Record<string, string> } = {},
): HookRunResult {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // The developer's own session must not decide what the hook sees.
  for (const key of ['AGY_SOLO', 'AGY_DELEGATION_DEPTH', 'AGY_SESSION_ID', 'AGY_CONVERSATION_ID']) delete env[key];
  Object.assign(env, options.env);
  if (options.guard) {
    env.AGY_DISPATCHER_GUARD = '1';
  } else {
    delete env.AGY_DISPATCHER_GUARD;
  }
  env.AGY_HUB_STATE_PATH = options.hubStatePath ?? path.join(repoRoot, '.agents', '__missing_hub_state__.json');
  const res = spawnSync(command, {
    shell: true,
    input,
    cwd: options.cwd ?? repoRoot,
    env,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  const stdout = res.stdout ? res.stdout.toString() : '';
  const stderr = res.stderr ? res.stderr.toString() : '';
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    parsed = { __raw: stdout };
  }
  return { status: res.status, stdout, stderr, parsed };
}

describe('dispatcher blind-control prompt and 2.41.x probe', () => {
  it('keeps dispatcher.md frontmatter, tools, body and TS prompt in sync under 400 tokens', () => {
    const { frontmatter, body } = readDispatcher();
    expect(frontmatter.description).toBe(DISPATCHER_DESCRIPTION);
    expect(frontmatter.mainAgent).toBe('true');
    expect(frontmatter.subagent).toBe('false');
    expect(frontmatter.excludeDefaultComponents).toBe('true');
    expect(frontmatter.tools).toEqual([...DISPATCHER_ALLOWED_TOOLS]);
    expect(body).toBe(DISPATCHER_SYSTEM_PROMPT);
    expect(body).toBe(buildDispatcherSystemPrompt());
    expect(DISPATCHER_PROMPT_BUDGET_TOKENS).toBe(400);
    expect(estimateDispatcherPromptTokens(body)).toBeLessThan(
      DISPATCHER_PROMPT_BUDGET_TOKENS,
    );
  });

  it('restricts the dispatcher to three stages, four tools and five leak guards', () => {
    const { body } = readDispatcher();
    expect(DISPATCHER_STAGES).toEqual(['plan', 'escalation', 'final_reduce']);
    expect(body).toContain('Plan -> Escalation -> Final Reduce');
    for (const stage of ['plan', 'escalation', 'final reduce']) {
      expect(body.toLowerCase()).toContain(stage);
    }
    expect(DISPATCHER_LEAK_GUARDS).toHaveLength(5);
    for (const guard of DISPATCHER_LEAK_GUARDS) {
      expect(guard.id.trim().length).toBeGreaterThan(0);
      expect(guard.rule.trim().length).toBeGreaterThan(0);
      expect(body.toLowerCase()).toContain(guard.keyword.toLowerCase());
    }
    for (const keyword of ['/context', 'injectsteps', '/btw', '/compact', '/clear', 'low', 'medium']) {
      expect(body.toLowerCase()).toContain(keyword);
    }
    expect(DISPATCHER_BLIND_CONTROL_CONFIG.mainAgent).toBe(true);
    expect(DISPATCHER_BLIND_CONTROL_CONFIG.subagent).toBe(false);
    expect(DISPATCHER_BLIND_CONTROL_CONFIG.excludeDefaultComponents).toBe(true);
    expect(DISPATCHER_BLIND_CONTROL_CONFIG.tools).toEqual(DISPATCHER_ALLOWED_TOOLS);
    expect(DISPATCHER_BLIND_CONTROL_CONFIG.promptBudgetTokens).toBe(400);
    expect(DISPATCHER_BLIND_CONTROL_CONFIG.thinkingLevel).toBe(DISPATCHER_THINKING_LEVEL);
    expect(['low', 'medium']).toContain(DISPATCHER_THINKING_LEVEL);
    for (const allowed of DISPATCHER_ALLOWED_TOOLS) {
      expect(isDispatcherToolAllowed(allowed)).toBe(true);
    }
    for (const blocked of ['read_file', 'edit_file', 'write_file', 'run_command', 'manage_task']) {
      expect(isDispatcherToolAllowed(blocked)).toBe(false);
    }
  });

  it('records read-only 2.41.x findings with explicit fallbacks and degradation plan', () => {
    expect(ANTIGRAVITY_241_PROBE.targetVersion).toMatch(/^2\.41\./);
    expect(ANTIGRAVITY_241_PROBE.probeMode).toBe('read-only');
    expect(ANTIGRAVITY_241_PROBE.probedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(ANTIGRAVITY_241_PROBE.findings.length).toBeGreaterThanOrEqual(4);
    for (const finding of ANTIGRAVITY_241_PROBE.findings) {
      expect(finding.evidencePath).toContain('language_server.exe');
      expect(finding.detail.trim().length).toBeGreaterThan(20);
      expect(finding.fallback.trim().length).toBeGreaterThan(5);
    }
    const frontmatterFinding = ANTIGRAVITY_241_PROBE.findings.find((f) =>
      f.feature.includes('frontmatter'),
    );
    expect(frontmatterFinding?.verdict).toBe('supported');
    const hooksFinding = ANTIGRAVITY_241_PROBE.findings.find((f) => f.feature.includes('hooks.json'));
    expect(hooksFinding?.verdict).toBe('supported');
    const resultFinding = ANTIGRAVITY_241_PROBE.findings.find((f) =>
      f.feature.includes('stdin result'),
    );
    expect(resultFinding?.verdict).toBe('unverified');
    expect(resultFinding?.fallback).toContain('read_manifest');
    const timeoutFinding = ANTIGRAVITY_241_PROBE.findings.find((f) =>
      f.feature.includes('timeoutSeconds'),
    );
    expect(timeoutFinding?.verdict).toBe('unverified');
    expect(timeoutFinding?.fallback).toContain('25s');
    expect(timeoutFinding?.fallback).toMatch(/progress|心跳/);
    expect(ANTIGRAVITY_241_PROBE.degradationPlan.length).toBeGreaterThanOrEqual(3);
    expect(ANTIGRAVITY_241_PROBE.degradationPlan.join('\n')).toContain('.agents/hooks.json');
  });

  it('records read-only 2.42.0 findings including app.asar preload/scriptJail compatibility', () => {
    expect(ANTIGRAVITY_CURRENT_PROBE).toBe(ANTIGRAVITY_242_PROBE);
    expect(ANTIGRAVITY_242_PROBE.targetVersion).toMatch(/^2\.42\./);
    expect(ANTIGRAVITY_242_PROBE.probeMode).toBe('read-only');
    expect(ANTIGRAVITY_242_PROBE.probedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(ANTIGRAVITY_242_PROBE.findings.length).toBeGreaterThanOrEqual(5);
    const preloadFinding = ANTIGRAVITY_242_PROBE.findings.find((f) =>
      f.feature.includes('scriptJailLockdown'),
    );
    expect(preloadFinding?.verdict).toBe('supported');
    expect(preloadFinding?.evidencePath).toContain('app.asar');
    expect(preloadFinding?.detail).toContain('dist/preload.js');
    expect(ANTIGRAVITY_242_PROBE.degradationPlan.length).toBeGreaterThanOrEqual(3);
    expect(ANTIGRAVITY_CAPABILITY_PROBE.targetVersion).toBe('>=2.41');
    expect(ANTIGRAVITY_CAPABILITY_PROBE.findings.length).toBeGreaterThanOrEqual(5);
  });
});

describe('workspace .agents/hooks.json guards', () => {
  it('declares node-only Windows hooks with expected matchers and bounded timeouts', () => {
    const hooksFile = readHooks();
    expect(Object.keys(hooksFile).sort()).toEqual([
      'block_adhoc_hub_wrapper',
      'deny_direct_io',
      'truncate_read_file',
      'truncate_result',
    ]);
    const deny = hooksFile.deny_direct_io as HookEventConfig;
    const truncate = hooksFile.truncate_result as HookEventConfig;
    const block = hooksFile.block_adhoc_hub_wrapper as HookEventConfig;
    const readTruncate = hooksFile.truncate_read_file as HookEventConfig;
    expect(deny.enabled).toBe(true);
    expect(truncate.enabled).toBe(true);
    expect(block.enabled).toBe(true);
    expect(readTruncate.enabled).toBe(true);
    expect(deny.PreToolUse).toHaveLength(1);
    expect(truncate.PostToolUse).toHaveLength(1);
    expect(block.PreToolUse).toHaveLength(1);
    expect(readTruncate.PostToolUse).toHaveLength(1);

    const preGroup = deny.PreToolUse![0] as HookGroup;
    expect(preGroup.matcher).toBe('read_file|edit_file|write_file|run_command|run_workflow|agy[-_]?fast[-_]?fast');
    expect(preGroup.hooks).toHaveLength(1);
    const preHook = preGroup.hooks[0] as HookCommand;
    expect(preHook.type).toBe('command');
    expect(preHook.timeout).toBeGreaterThan(0);
    expect(preHook.timeout).toBeLessThanOrEqual(30);
    expect(preHook.command).toMatch(/^node\s+-e\s+"/);
    expect(preHook.command).toContain('AGY_DISPATCHER_GUARD');
    expect(preHook.command).not.toMatch(/\.sh\b/);
    const preMatcher = new RegExp(preGroup.matcher);
    for (const tool of ['read_file', 'edit_file', 'write_file', 'run_command']) {
      expect(preMatcher.test(tool)).toBe(true);
    }
    expect(preMatcher.test('call_mcp_tool')).toBe(false);
    expect(preMatcher.test('mcp_agy-fast_fast_apply_edits')).toBe(true);
    expect(preMatcher.test('run_workflow')).toBe(true);
    expect(preMatcher.test('mcp_subagent-hub_offload_fast_task')).toBe(false);

    const postGroup = truncate.PostToolUse![0] as HookGroup;
    expect(postGroup.matcher).toBe('call_mcp_tool|mcp__.*|run_command');
    expect(postGroup.hooks).toHaveLength(1);
    const postHook = postGroup.hooks[0] as HookCommand;
    expect(postHook.type).toBe('command');
    expect(postHook.timeout).toBeGreaterThan(0);
    expect(postHook.timeout).toBeLessThanOrEqual(30);
    expect(postHook.command).toMatch(/^node\s+-e\s+"/);
    expect(postHook.command).not.toMatch(/\.sh\b/);
    for (const needle of ['overwriteResult', '.orchestrator', 'overflow', '3000', '500']) {
      expect(postHook.command).toContain(needle);
    }
    const postMatcher = new RegExp(postGroup.matcher);
    for (const tool of ['call_mcp_tool', 'mcp__orchestrator__submit_and_wait', 'run_command']) {
      expect(postMatcher.test(tool)).toBe(true);
    }
    expect(postMatcher.test('read_file')).toBe(false);

    const blockGroup = block.PreToolUse![0] as HookGroup;
    expect(blockGroup.matcher).toBe('run_command|write_file|edit_file');
    expect(blockGroup.hooks).toHaveLength(1);
    const blockHook = blockGroup.hooks[0] as HookCommand;
    expect(blockHook.type).toBe('command');
    expect(blockHook.timeout).toBeGreaterThan(0);
    expect(blockHook.timeout).toBeLessThanOrEqual(30);
    expect(blockHook.command).toMatch(/^node\s+-e\s+"/);
    expect(blockHook.command).toContain('Anti-adhoc guard');
    const blockMatcher = new RegExp(blockGroup.matcher);
    for (const tool of ['run_command', 'write_file', 'edit_file']) {
      expect(blockMatcher.test(tool)).toBe(true);
    }
    expect(blockMatcher.test('read_file')).toBe(false);

    const readGroup = readTruncate.PostToolUse![0] as HookGroup;
    expect(readGroup.matcher).toBe('read_file');
    expect(readGroup.hooks).toHaveLength(1);
    const readHook = readGroup.hooks[0] as HookCommand;
    expect(readHook.type).toBe('command');
    expect(readHook.timeout).toBeGreaterThan(0);
    expect(readHook.timeout).toBeLessThanOrEqual(30);
    expect(readHook.command).toMatch(/^node\s+-e\s+"/);
    for (const needle of ['overwriteResult', '.orchestrator', 'overflow', '12000', '500']) {
      expect(readHook.command).toContain(needle);
    }
  });

  it('PreToolUse denies direct I/O when AGY_DISPATCHER_GUARD=1 and fails closed', () => {
    const { pre } = hookCommands();
    expect(pre.length).toBeGreaterThan(0);
    const dir = tmp();
    const payload = JSON.stringify({
      toolCall: { id: 'pre-1', name: 'read_file', args: { Path: 'x' } },
      stepIdx: 1,
      cwd: dir,
    });

    const denied = runHook(pre, payload, { guard: true, cwd: dir });
    expect(denied.status).toBe(0);
    expect(denied.stderr.trim()).toBe('');
    expect(denied.parsed.decision).toBe('deny');
    expect(Object.keys(denied.parsed).sort()).toEqual(['decision', 'reason']);
    expect(String(denied.parsed.reason)).toContain('orchestrator MCP');

    const allowed = runHook(pre, payload, { guard: false, cwd: dir });
    expect(allowed.status).toBe(0);
    expect(allowed.stderr.trim()).toBe('');
    expect(allowed.parsed.decision).toBe('allow');
    expect(Object.keys(allowed.parsed)).toEqual(['decision']);

    const failClosed = runHook(pre, 'not-json{{', { guard: true, cwd: dir });
    expect(failClosed.status).toBe(0);
    expect(failClosed.parsed.decision).toBe('deny');
    expect(String(failClosed.parsed.reason)).toContain('fail-closed');

    const failOpenOff = runHook(pre, 'not-json{{', { guard: false, cwd: dir });
    expect(failOpenOff.status).toBe(0);
    expect(failOpenOff.parsed.decision).toBe('allow');
  });

  describe('Demiurge direct I/O guard', () => {
    const children: ChildProcess[] = [];
    const stop = async (child: ChildProcess): Promise<void> => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        child.kill('SIGKILL');
      });
    };
    afterEach(async () => {
      for (const child of children.splice(0)) await stop(child);
    });

    /** Runs in its own process because runHook blocks this one. */
    async function liveHub(
      handler = "(q,r)=>{r.statusCode=q.url==='/_hub/health'?200:404;r.end(JSON.stringify({ok:q.url==='/_hub/health'}))}",
    ): Promise<{ dir: string; statePath: string; runtimePath: string; port: number }> {
      const child = spawn(
        process.execPath,
        ['-e', `const s=require('http').createServer(${handler});s.listen(0,'127.0.0.1',()=>console.log(s.address().port))`],
        { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true },
      );
      children.push(child);
      const port = await new Promise<number>((resolve, reject) => {
        child.stdout!.once('data', (chunk) => resolve(Number(String(chunk).trim())));
        child.once('exit', () => reject(new Error('fake Hub exited early')));
      });
      const dir = tmp();
      const statePath = path.join(dir, 'hub-state.json');
      const runtimePath = path.join(dir, 'runtime.json');
      fs.writeFileSync(statePath, JSON.stringify({ architecture: { mode: 'demiurge' } }), 'utf8');
      fs.writeFileSync(runtimePath, JSON.stringify({ version: 1, port, pid: child.pid, token: 'test-token' }), 'utf8');
      return { dir, statePath, runtimePath, port };
    }

    function decide(
      hub: { dir: string; statePath: string },
      options: { conversationId?: string; workspacePaths?: string[]; env?: Record<string, string>; guard?: boolean } = {},
    ): HookRunResult {
      const payload = JSON.stringify({
        toolCall: { id: 'pre-2', name: 'edit_file', args: { Path: 'src/x.ts' } },
        stepIdx: 1,
        cwd: hub.dir,
        ...(options.conversationId ? { conversationId: options.conversationId } : {}),
        ...(options.workspacePaths ? { workspacePaths: options.workspacePaths } : {}),
      });
      const result = runHook(hookCommands().pre, payload, {
        guard: options.guard ?? false,
        cwd: hub.dir,
        hubStatePath: hub.statePath,
        env: options.env,
      });
      expect(result.status).toBe(0);
      expect(result.stderr.trim()).toBe('');
      return result;
    }

    it('denies while the Hub is reachable and Demiurge is the effective mode', async () => {
      const hub = await liveHub();
      const denied = decide(hub);
      expect(denied.parsed.decision).toBe('deny');
      expect(String(denied.parsed.reason)).toContain('Demiurge mandatory tool-use guard');
      expect(String(denied.parsed.reason)).toContain('Hub MCP tools');
      fs.writeFileSync(hub.statePath, JSON.stringify({ architecture: { mode: 'solo' } }), 'utf8');
      expect(decide(hub).parsed.decision).toBe('allow');
    });

    it('allows Solo fallback when the Hub is gone, even if runtime.json was left behind', async () => {
      const hub = await liveHub();
      const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
      fs.writeFileSync(hub.runtimePath, JSON.stringify({ port: hub.port, pid: deadPid }), 'utf8');
      expect(decide(hub).parsed.decision).toBe('allow');

      // The pid was reused by another program, but nothing listens on the Hub port.
      await stop(children[0]);
      fs.writeFileSync(hub.runtimePath, JSON.stringify({ port: hub.port, pid: process.pid }), 'utf8');
      expect(decide(hub).parsed.decision).toBe('allow');

      fs.unlinkSync(hub.runtimePath);
      expect(decide(hub).parsed.decision).toBe('allow');
    });

    it('allows Solo fallback when the Hub hangs or another program owns its port', async () => {
      expect(decide(await liveHub('()=>{}')).parsed.decision).toBe('allow');
      expect(decide(await liveHub("(q,r)=>r.end('<html>not the hub</html>')")).parsed.decision).toBe('allow');
    });

    it('respects a per-session mode over the global one until it expires', async () => {
      const hub = await liveHub();
      const saveSession = (updatedAt: number) =>
        fs.writeFileSync(
          hub.statePath,
          JSON.stringify({
            architecture: { mode: 'demiurge' },
            sessionSettings: { s1: { updatedAt, architecture: { mode: 'solo' } } },
          }),
          'utf8',
        );
      saveSession(Date.now());
      expect(decide(hub, { conversationId: 's1' }).parsed.decision).toBe('allow');
      expect(decide(hub, { conversationId: 's2' }).parsed.decision).toBe('deny');
      expect(decide(hub, { conversationId: 'toString' }).parsed.decision).toBe('deny');
      saveSession(Date.now() - 8 * 24 * 60 * 60 * 1000);
      expect(decide(hub, { conversationId: 's1' }).parsed.decision).toBe('deny');
    });

    it('opens only for the session whose circuit told it to work solo, and only until it closes', async () => {
      const hub = await liveHub();
      const grant = (sessions: Record<string, { until: number }>) =>
        fs.writeFileSync(path.join(hub.dir, 'solo-fallback.json'), JSON.stringify({ version: 1, sessions }), 'utf8');
      grant({ s1: { until: Date.now() + 60_000 } });
      expect(decide(hub, { conversationId: 's1' }).parsed.decision).toBe('allow');
      expect(decide(hub, { conversationId: 's2' }).parsed.decision).toBe('deny');
      grant({ default: { until: Date.now() + 60_000 } });
      expect(decide(hub, { conversationId: 's2' }).parsed.decision).toBe('allow');
      grant({ s1: { until: Date.now() - 1 } });
      expect(decide(hub, { conversationId: 's1' }).parsed.decision).toBe('deny');
    });

    it('agrees with the Hub on which projects declare Solo in AGENTS.md or GEMINI.md', async () => {
      const hub = await liveHub();
      const workspace = path.join(hub.dir, 'toy');
      const nested = path.join(workspace, '.agents');
      fs.mkdirSync(nested, { recursive: true });
      const file = path.join(workspace, 'AGENTS.md');
      const decisions = (content: string) => {
        fs.writeFileSync(file, content, 'utf8');
        return {
          hub: isSoloModeActive({ env: {}, dirs: [workspace] }) ? 'allow' : 'deny',
          hook: decide({ dir: workspace, statePath: hub.statePath }).parsed.decision,
        };
      };
      for (const declared of ['AGY_SOLO=1', '# Toy\r\n- agy_solo = 1\r\n', 'Solo mode: on.', '## 单人模式：开启。']) {
        expect(decisions(declared), declared).toEqual({ hub: 'allow', hook: 'allow' });
      }
      for (const other of ['AGY_SOLO=0', 'Solo (`AGY_SOLO=1`) skips delegation.', 'Solo mode: off', '单人模式：关闭', '']) {
        expect(decisions(other), other).toEqual({ hub: 'deny', hook: 'deny' });
      }

      fs.unlinkSync(file);
      fs.writeFileSync(path.join(workspace, 'GEMINI.md'), 'AGY_SOLO=1\n', 'utf8');
      expect(decide({ dir: nested, statePath: hub.statePath }).parsed.decision).toBe('allow');
      expect(decide(hub, { workspacePaths: [workspace] }).parsed.decision).toBe('allow');
      expect(decide(hub).parsed.decision).toBe('deny');
      expect(decide({ dir: workspace, statePath: hub.statePath }, { guard: true }).parsed.decision).toBe('deny');
    });

    it('lets explicit Solo and delegated processes through, but never past the dispatcher guard', async () => {
      const hub = await liveHub();
      expect(decide(hub, { env: { AGY_SOLO: '1' } }).parsed.decision).toBe('allow');
      expect(decide(hub, { env: { AGY_DELEGATION_DEPTH: '1' } }).parsed.decision).toBe('allow');
      expect(decide(hub, { env: { AGY_DELEGATION_DEPTH: '0' } }).parsed.decision).toBe('deny');
      expect(decide(hub, { env: { AGY_SOLO: '1' }, guard: true }).parsed.decision).toBe('deny');
    });
  });

  it('PostToolUse redacts and spills >3000 chars to overflow while short results stay untouched', () => {
    const { post } = hookCommands();
    expect(post.length).toBeGreaterThan(0);
    const dir = tmp();
    const keyName = ['api', 'key'].join('_');
    const rawSecret = ['Z'.repeat(12), 'Y'.repeat(12)].join('');
    const rawBearer = ['Q'.repeat(12), 'R'.repeat(12)].join('');
    const longResult =
      keyName + '=' + rawSecret + ' Bearer ' + rawBearer + ' ' + 'A'.repeat(3100) + ' tail';
    const payload = JSON.stringify({
      toolCall: { id: 'call/long-1', name: 'call_mcp_tool' },
      stepIdx: 3,
      cwd: dir,
      result: longResult,
    });

    const longRun = runHook(post, payload, { cwd: dir });
    expect(longRun.status).toBe(0);
    expect(longRun.stderr.trim()).toBe('');
    expect(Object.keys(longRun.parsed)).toEqual(['overwriteResult']);
    const overwritten = String(longRun.parsed.overwriteResult);
    expect(overwritten.startsWith('[已落盘，禁直读，头500字: ')).toBe(true);
    expect(overwritten).toContain('头500字');
    expect(overwritten).toContain('[REDACTED]');
    expect(overwritten).not.toContain(rawSecret);
    expect(overwritten).not.toContain(rawBearer);
    expect(overwritten.length).toBeLessThan(650);

    const overflowPath = path.join(dir, '.orchestrator', 'overflow', 'call_long-1.txt');
    expect(fs.existsSync(overflowPath)).toBe(true);
    const saved = fs.readFileSync(overflowPath, 'utf8');
    expect(saved).toContain(keyName + '=[REDACTED]');
    expect(saved).toContain('Bearer [REDACTED]');
    expect(saved).not.toContain(rawSecret);
    expect(saved).not.toContain(rawBearer);
    expect(saved.length).toBeGreaterThan(3000);
    expect(saved.length).toBeLessThan(longResult.length);

    const boundaryPayload = JSON.stringify({
      toolCall: { id: 'call-boundary' },
      cwd: dir,
      result: 'x'.repeat(3000),
    });
    const boundaryRun = runHook(post, boundaryPayload, { cwd: dir });
    expect(boundaryRun.status).toBe(0);
    expect(boundaryRun.parsed).toEqual({});
    expect(
      fs.existsSync(path.join(dir, '.orchestrator', 'overflow', 'call-boundary.txt')),
    ).toBe(false);

    const failed = runHook(post, 'not-json{{', { cwd: dir });
    expect(failed.status).toBe(0);
    expect(failed.parsed).toEqual({});
  });

  it('PostToolUse resolves workspace root from .agents cwd fallback when payload cwd is absent', () => {
    const { post } = hookCommands();
    const workspaceDir = tmp();
    const agentsDir = path.join(workspaceDir, '.agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    const payload = JSON.stringify({ stepIdx: 7, result: 'B'.repeat(3200) });
    const run = runHook(post, payload, { cwd: agentsDir });
    expect(run.status).toBe(0);
    expect(typeof run.parsed.overwriteResult).toBe('string');
    expect(
      fs.existsSync(path.join(workspaceDir, '.orchestrator', 'overflow', '7.txt')),
    ).toBe(true);
  });

  it('PreToolUse blocks ad-hoc Hub HTTP/MCP wrapper scripts but allows normal test commands and source edits', () => {
    const blockCmd =
      readHooks().block_adhoc_hub_wrapper?.PreToolUse?.[0]?.hooks?.[0]?.command ?? '';
    expect(blockCmd.length).toBeGreaterThan(0);
    const dir = tmp();
    const hubCall = ['hub', 'call'].join('_');
    const deniedShell = runHook(
      blockCmd,
      JSON.stringify({
        toolCall: {
          id: 'block-1',
          name: 'run_command',
          args: { command: `node -e "write ${hubCall} wrapper"` },
        },
        cwd: dir,
      }),
      { cwd: dir },
    );
    expect(deniedShell.status).toBe(0);
    expect(deniedShell.parsed.decision).toBe('deny');
    expect(String(deniedShell.parsed.reason)).toContain('Anti-adhoc guard');

    const allowedShell = runHook(
      blockCmd,
      JSON.stringify({
        toolCall: {
          id: 'block-2',
          name: 'run_command',
          args: { command: 'npx vitest run src/__tests__/demiurge-policy-guards.test.ts' },
        },
        cwd: dir,
      }),
      { cwd: dir },
    );
    expect(allowedShell.parsed.decision).toBe('allow');

    const deniedWrite = runHook(
      blockCmd,
      JSON.stringify({
        toolCall: {
          id: 'block-3',
          name: 'write_file',
          args: {
            path: path.join(dir, 'scratch', 'hub_call.mjs'),
            content: `fetch('http://127.0.0.1:1/_hub/${'delegate'}')`,
          },
        },
        cwd: dir,
      }),
      { cwd: dir },
    );
    expect(deniedWrite.parsed.decision).toBe('deny');

    const allowedSourceWrite = runHook(
      blockCmd,
      JSON.stringify({
        toolCall: {
          id: 'block-4',
          name: 'write_file',
          args: {
            path: 'src/__tests__/dummy.test.ts',
            content: `const route = '/_hub/${'delegate'}'; const name = '${hubCall}';`,
          },
        },
        cwd: dir,
      }),
      { cwd: dir },
    );
    expect(allowedSourceWrite.parsed.decision).toBe('allow');
  });

  it('PostToolUse caps read_file overflow above 12000 chars and leaves boundary content untouched', () => {
    const readCmd = readHooks().truncate_read_file?.PostToolUse?.[0]?.hooks?.[0]?.command ?? '';
    expect(readCmd.length).toBeGreaterThan(0);
    const dir = tmp();
    const keyName = ['api', 'key'].join('_');
    const rawSecret = 'S'.repeat(24);
    const longResult = `${keyName}=${rawSecret} ` + 'R'.repeat(12100) + ' TAIL';
    const longRun = runHook(
      readCmd,
      JSON.stringify({
        toolCall: { id: 'read/long-1', name: 'read_file' },
        cwd: dir,
        result: longResult,
      }),
      { cwd: dir },
    );
    expect(longRun.status).toBe(0);
    expect(Object.keys(longRun.parsed)).toEqual(['overwriteResult']);
    const overwritten = String(longRun.parsed.overwriteResult);
    expect(overwritten.startsWith('[已落盘，禁直读，头500字: ')).toBe(true);
    expect(overwritten).not.toContain(rawSecret);
    const overflowPath = path.join(dir, '.orchestrator', 'overflow', 'read_long-1.txt');
    expect(fs.existsSync(overflowPath)).toBe(true);
    expect(fs.readFileSync(overflowPath, 'utf8')).not.toContain(rawSecret);

    const boundary = runHook(
      readCmd,
      JSON.stringify({
        toolCall: { id: 'read-boundary', name: 'read_file' },
        cwd: dir,
        result: 'B'.repeat(12000),
      }),
      { cwd: dir },
    );
    expect(boundary.parsed).toEqual({});
    expect(fs.existsSync(path.join(dir, '.orchestrator', 'overflow', 'read-boundary.txt'))).toBe(false);
  });
});
