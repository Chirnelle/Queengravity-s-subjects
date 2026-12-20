import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ANTIGRAVITY_241_PROBE,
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
  options: { guard?: boolean; cwd?: string } = {},
): HookRunResult {
  const env = { ...process.env };
  if (options.guard) {
    env.AGY_DISPATCHER_GUARD = '1';
  } else {
    delete env.AGY_DISPATCHER_GUARD;
  }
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
});

describe('workspace .agents/hooks.json guards', () => {
  it('declares node-only Windows hooks with expected matchers and bounded timeouts', () => {
    const hooksFile = readHooks();
    expect(Object.keys(hooksFile).sort()).toEqual(['deny_direct_io', 'truncate_result']);
    const deny = hooksFile.deny_direct_io as HookEventConfig;
    const truncate = hooksFile.truncate_result as HookEventConfig;
    expect(deny.enabled).toBe(true);
    expect(truncate.enabled).toBe(true);
    expect(deny.PreToolUse).toHaveLength(1);
    expect(truncate.PostToolUse).toHaveLength(1);

    const preGroup = deny.PreToolUse![0] as HookGroup;
    expect(preGroup.matcher).toBe('read_file|edit_file|write_file|run_command');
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
  });

  it('PreToolUse denies direct I/O only when AGY_DISPATCHER_GUARD=1 and fails closed', () => {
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
});
