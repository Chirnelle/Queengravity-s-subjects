import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  CONTRACT_VERSION,
  DEFAULT_RETRY_POLICY,
  FAILURE_KINDS,
  ContractViolationError,
  parseTaskPacket,
  validateTaskPacket,
  isDeepSeekTarget,
  isSoloModeActive,
  assertDispatchAllowed,
  buildDispatchEnvelope,
  buildSubagentReportDirective,
  sanitizeContractText,
  shouldOffloadContractText,
  summarizeContractText,
  artifactDir,
  writeArtifact,
  resolveArtifactPath,
  verifyArtifactRef,
  normalizeDiffText,
  computeDiffHash,
  computeWorkspaceChangesHash,
  normalizeRelativePath,
  isPathWithinWriteDomain,
  isChangedPathAllowed,
  parseSubagentReportTrailer,
  buildSubagentReport,
  buildSubagentReportFromTaskResult,
  acceptSubagentReport,
  classifyContractFailure,
  ContractRetryGate,
  type TaskPacket,
  type ArtifactRef,
} from '../hub/contractV1';
import { DEFAULT_TOOL_OUTPUT_MAX_CHARS, estimateTokens } from '../hub/contextCompactor';
import type { TaskResult } from '../hub/taskManager';

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-v1-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const RAW = {
  packetId: 'p-1',
  title: 'Task',
  objective: 'Do the work',
  writeDomain: '/workspace/proj',
  tool: 'offload_fast_task' as const,
};
function basePacket(overrides: Record<string, unknown> = {}): TaskPacket {
  const parsed = parseTaskPacket({ ...RAW, ...overrides });
  if (!parsed.ok) throw new Error(`bad fixture: ${JSON.stringify(parsed.issues)}`);
  return parsed.packet;
}
const emptyEnv = {} as NodeJS.ProcessEnv;

describe('REQ-015 contract v1 — validation & guards', () => {
  it('applies frozen v1 defaults', () => {
    const p = basePacket();
    expect(p.contractVersion).toBe(CONTRACT_VERSION);
    expect(p.permissionMode).toBe('acceptEdits');
    expect(p.acceptanceCriteria).toEqual(['Task objective completed and reported via SubagentReport.']);
    expect(p.allowedPaths).toEqual([]);
    expect(p.inputRefs).toEqual([]);
    expect(p.retry).toEqual(DEFAULT_RETRY_POLICY);
    expect(p.readOnlyPaths).toBeUndefined();
  });

  it('rejects missing writeDomain (D9), bad tool, version, permission, bypass, retry, deepseek, path, ref', () => {
    const codes = (raw: Record<string, unknown>, opts?: { allowBypassPermissions?: boolean }) => {
      const r = parseTaskPacket({ ...RAW, ...raw }, opts);
      return r.ok ? [] : r.issues.map((i) => i.code);
    };
    expect(codes({ writeDomain: '   ' })).toContain('MISSING_WRITE_DOMAIN');
    expect(codes({ title: '' })).toContain('MISSING_TITLE');
    expect(codes({ objective: '' })).toContain('MISSING_OBJECTIVE');
    expect(codes({ tool: 'bogus' })).toContain('INVALID_TOOL');
    expect(codes({ contractVersion: 'old' })).toContain('CONTRACT_VERSION_MISMATCH');
    expect(codes({ permissionMode: 'godmode' })).toContain('INVALID_PERMISSION_MODE');
    expect(codes({ permissionMode: 'bypassPermissions' })).toContain('BYPASS_REQUIRES_EXPLICIT_GRANT');
    expect(codes({ retry: { envRetries: 3 } })).toContain('RETRY_BUDGET_EXCEEDED');
    expect(codes({ engine: 'deepseek' })).toContain('DEEPSEEK_SUBAGENT_FORBIDDEN');
    expect(codes({ allowedPaths: ['../secret'] })).toContain('PATH_ESCAPES_WRITE_DOMAIN');
    expect(codes({ inputRefs: [{ kind: 'log', path: 'x', sha256: 'bad', bytes: -1, offloaded: true }] }))
      .toContain('INVALID_ARTIFACT_REF');

    const granted = parseTaskPacket({ ...RAW, permissionMode: 'bypassPermissions' }, { allowBypassPermissions: true });
    expect(granted.ok).toBe(true);
    if (granted.ok) expect(granted.packet.permissionMode).toBe('bypassPermissions');

    expect(() => validateTaskPacket({ ...RAW, writeDomain: '' })).toThrow(ContractViolationError);
    try {
      validateTaskPacket({ ...RAW, writeDomain: '' });
    } catch (error) {
      const e = error as ContractViolationError;
      expect(e.code).toBe('INVALID_TASK_PACKET');
      expect(e.status).toBe(400);
    }
  });

  it('detects DeepSeek routing targets including aliases', () => {
    expect(isDeepSeekTarget('deepseek')).toBe(true);
    expect(isDeepSeekTarget('deepseek:reasoning')).toBe(true);
    expect(isDeepSeekTarget('ds')).toBe(true);
    expect(isDeepSeekTarget('auto')).toBe(false);
    expect(isDeepSeekTarget('workbuddy_cli')).toBe(false);
  });

  it('detects Solo mode via env/depth but not explanatory prose or mainModel deepseek', () => {
    expect(isSoloModeActive({ env: { AGY_SOLO: '1' } })).toBe(true);
    expect(isSoloModeActive({ env: { AGY_SOLO: ' TRUE ' } })).toBe(true);
    expect(isSoloModeActive({ env: { AGY_DELEGATION_DEPTH: '2' } })).toBe(true);
    expect(isSoloModeActive({ env: emptyEnv })).toBe(false);

    const d1 = tmp();
    fs.writeFileSync(path.join(d1, 'AGENTS.md'),
      '# Rules\n- Solo Mode: enabled\nWhen Solo Mode is active (AGY_SOLO=1), do X.\nmainModel = deepseek\n');
    expect(isSoloModeActive({ env: emptyEnv, dirs: [d1] })).toBe(true);

    const d2 = tmp();
    fs.writeFileSync(path.join(d2, 'GEMINI.md'),
      'When Solo Mode is active, delegate nothing.\nAGY_SOLO=0\nmainModel=\'deepseek\'\n');
    expect(isSoloModeActive({ env: emptyEnv, dirs: [d2] })).toBe(false);
    expect(isSoloModeActive({ env: { mainModel: 'deepseek' } as unknown as NodeJS.ProcessEnv, dirs: [] })).toBe(false);
  });

  it('assertDispatchAllowed blocks Solo (409) and DeepSeek (422) but not mainModel deepseek', () => {
    const p = basePacket();
    expect(() => assertDispatchAllowed(p, { env: emptyEnv, dirs: [] })).not.toThrow();
    try {
      assertDispatchAllowed(p, { env: { AGY_SOLO: '1' }, dirs: [p.writeDomain] });
      throw new Error('expected Solo violation');
    } catch (error) {
      const e = error as ContractViolationError;
      expect(e.code).toBe('SOLO_MODE_ACTIVE');
      expect(e.status).toBe(409);
    }
    try {
      assertDispatchAllowed(p, { env: emptyEnv, dirs: [], lockedTarget: 'deepseek' });
      throw new Error('expected DeepSeek violation');
    } catch (error) {
      const e = error as ContractViolationError;
      expect(e.code).toBe('DEEPSEEK_SUBAGENT_FORBIDDEN');
      expect(e.status).toBe(422);
    }
    expect(() => assertDispatchAllowed(p, { env: emptyEnv, dirs: [], mainModel: 'deepseek' })).not.toThrow();
  });
});

describe('REQ-015 contract v1 — envelope & text', () => {
  it('maps packet to a legacy dispatch request and dedupes input files', () => {
    const ref: ArtifactRef = { kind: 'report', path: 'docs/a.md', sha256: 'a'.repeat(64), bytes: 3, offloaded: true };
    const parsed = parseTaskPacket({
      ...RAW, sessionHint: 'sess-9', tier: 'fast', engine: 'workbuddy_cli',
      inputRefs: [ref, { ...ref, path: 'docs/a.md' }],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const { request } = buildDispatchEnvelope(parsed.packet, { compaction: { enabled: false } });
    expect(request.prompt).toContain('Do the work');
    expect(request.prompt).toContain('Task objective completed and reported via SubagentReport.');
    expect(request.prompt).toContain('<subagent_report>');
    expect(request.cwd).toBe('/workspace/proj');
    expect(request.permission_mode).toBe('acceptEdits');
    expect(request.files).toEqual(['docs/a.md']);
    expect(request.session_id).toBe('sess-9');
    expect(request.tier).toBe('fast');
    expect(request.engine).toBe('workbuddy_cli');
    expect(request.compaction).toEqual({ enabled: false });
    expect(buildSubagentReportDirective()).toContain('<subagent_report>');
  });

  it('preserves absolute packet.cwd when writeDomain is a logical or relative label', () => {
    const parsed = parseTaskPacket({
      ...RAW,
      cwd: 'C:/Users/dev/project',
      writeDomain: 'hud_capsule_composer_anchor',
      tool: 'delegate_heavy_subagent',
      allowedPaths: ['src/hud/floatingHub.ts'],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const { request } = buildDispatchEnvelope(parsed.packet);
    expect(request.cwd).toBe('C:/Users/dev/project');
  });

  it('sanitizes text, offloads over threshold, summarizes <=800 tokens and parses trailers', () => {
    expect(sanitizeContractText('hello\nworld')).toContain('hello');
    const redacted = sanitizeContractText('x\nsk-abcdefghijklmnopqrstuvwxyz0123456789');
    expect(redacted).not.toContain('sk-abcdefghijklmnopqrstuvwxyz0123456789');
    expect(redacted).toContain('[REDACTED]');
    expect(shouldOffloadContractText('short')).toBe(false);
    expect(shouldOffloadContractText('x'.repeat(DEFAULT_TOOL_OUTPUT_MAX_CHARS + 1))).toBe(true);
    expect(shouldOffloadContractText(Array.from({ length: 81 }, (_, i) => `l${i}`).join('\n'))).toBe(true);

    const long = `${'word '.repeat(2000)}<subagent_report>{"status":"completed","summary":"trailer"}</subagent_report>`;
    const summary = summarizeContractText(long);
    expect(estimateTokens(summary)).toBeLessThanOrEqual(800);
    expect(summary).not.toContain('<subagent_report>');

    const trailer = parseSubagentReportTrailer(
      'done\n<subagent_report>{"status":"failed","summary":"oops","changedPaths":["a.ts"],"diffHash":""}</subagent_report>',
    );
    expect(trailer?.status).toBe('failed');
    expect(trailer?.changedPaths).toEqual(['a.ts']);
    expect(parseSubagentReportTrailer('no trailer')).toBeNull();
    expect(parseSubagentReportTrailer('<subagent_report>{bad}</subagent_report>')).toBeNull();
  });
});

describe('REQ-015 contract v1 — artifacts, diff & paths', () => {
  it('writes artifacts under artifacts/<task>/<packet>, verifies and rejects traversal', () => {
    const hub = tmp();
    const ref = writeArtifact({
      hubDir: hub, taskId: 'task 1', packetId: 'p-1',
      filename: 'stdout.log', kind: 'log', content: 'hello\nworld',
    });
    expect(ref.path).toBe('artifacts/task_1/p-1/stdout.log');
    expect(artifactDir(hub, 'task 1', 'p-1')).toContain('/artifacts/task_1/p-1');
    expect(ref.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(ref.bytes).toBeGreaterThan(0);
    expect(ref.offloaded).toBe(true);
    expect(verifyArtifactRef(hub, ref)).toBe(true);
    fs.writeFileSync(path.join(hub, ...ref.path.split('/')), 'tampered');
    expect(verifyArtifactRef(hub, ref)).toBe(false);
    expect(() => resolveArtifactPath(hub, { ...ref, path: '../../etc/passwd' })).toThrow(ContractViolationError);
  });

  it('normalizes diff hashes and computes deterministic workspace fallback', () => {
    expect(normalizeDiffText('a  \r\nb\t\r\n')).toBe('a\nb');
    expect(computeDiffHash('a  \r\nb')).toBe(computeDiffHash('a\nb\n'));

    const d = tmp();
    fs.writeFileSync(path.join(d, 'b.ts'), 'B');
    fs.writeFileSync(path.join(d, 'a.ts'), 'A');
    expect(computeWorkspaceChangesHash(d, ['a.ts', 'b.ts'])).toBe(computeWorkspaceChangesHash(d, ['b.ts', 'a.ts']));
    expect(computeWorkspaceChangesHash(d, ['missing.ts'])).not.toBe(computeWorkspaceChangesHash(d, ['a.ts']));
    expect(() => computeWorkspaceChangesHash(d, ['../escape'])).toThrow(ContractViolationError);

    expect(normalizeRelativePath('.\\a\\b.ts')).toBe('a/b.ts');
    expect(isPathWithinWriteDomain('../secret', d)).toBe(false);
    expect(isChangedPathAllowed('src/a.ts', d, ['src'])).toBe(true);
    expect(isChangedPathAllowed('src/a.ts', d, ['src/**/*.ts'])).toBe(true);
    expect(isChangedPathAllowed('../secret', d, ['**'])).toBe(false);
  });
});

describe('REQ-015 contract v1 — report acceptance', () => {
  it('accepts a valid report and rejects each violation', () => {
    const hub = tmp();
    const p = basePacket({ allowedPaths: ['src/**/*.ts'] });
    const rawText = `work done\n<subagent_report>{"status":"completed","summary":"all good","changedPaths":["src/a.ts"],"diffHash":""}</subagent_report>`;
    const diff = '--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n';
    const report = buildSubagentReport({ packet: p, taskId: 't-1', rawText, diff, hubDir: hub, tokens: { input: 10, output: 5 } });
    expect(report.contractVersion).toBe(CONTRACT_VERSION);
    expect(report.artifacts.some((a) => a.kind === 'diff')).toBe(true);
    expect(acceptSubagentReport(p, report, { hubDir: hub })).toEqual({ accepted: true, reasons: [] });

    const rejected = (r: SubagentReport, opts?: { hubDir?: string; expectedDiffHash?: string }) =>
      acceptSubagentReport(p, r, opts ?? { hubDir: hub }).accepted;
    expect(rejected({ ...report, contractVersion: 'bad' as never })).toBe(false);
    expect(rejected({ ...report, packetId: 'other' })).toBe(false);
    expect(rejected({ ...report, status: 'failed' })).toBe(false);
    expect(rejected({ ...report, failure: { code: 'X', kind: 'unknown', terminal: false, retryable: true } })).toBe(false);
    expect(rejected({ ...report, summary: '' })).toBe(false);
    expect(rejected({ ...report, summary: 'x'.repeat(4000) })).toBe(false);
    expect(rejected({ ...report, changedPaths: ['../secret'] })).toBe(false);
    expect(rejected({ ...report, diffHash: 'nope' })).toBe(false);
    expect(rejected(report, { hubDir: hub, expectedDiffHash: 'a'.repeat(64) })).toBe(false);
    expect(rejected({ ...report, artifacts: report.artifacts.map((a) => ({ ...a, sha256: '0'.repeat(64) })) })).toBe(false);
    expect(rejected({ ...report, artifacts: [{ ...report.artifacts[0], offloaded: false }] })).toBe(false);
  });

  it('maps a TaskResult through the report builder', () => {
    const p = basePacket();
    const result: TaskResult = {
      taskId: 't-2',
      text: '<subagent_report>{"status":"completed","summary":"ok"}</subagent_report>',
      metaLine: '', provider: 'p', model: 'm', spent: '0',
      tokens: { input: 1, output: 2, cached: 3 }, sessionId: 's-2',
    };
    const r = buildSubagentReportFromTaskResult(p, result);
    expect(r.taskId).toBe('t-2');
    expect(r.sessionId).toBe('s-2');
    expect(r.status).toBe('completed');
    expect(r.tokens).toEqual({ input: 1, output: 2, cached: 3 });
    expect(r.contractVersion).toBe(CONTRACT_VERSION);
  });
});

describe('REQ-015 contract v1 — failures & retry gate', () => {
  it('classifies failures across the matrix', () => {
    expect(classifyContractFailure({ code: 'MAX_TURNS_EXCEEDED', message: 'x' })).toMatchObject({ kind: 'terminal', retryable: false });
    expect(classifyContractFailure({ message: 'command not found' }).kind).toBe('env/dep');
    expect(classifyContractFailure({ code: 'ENOENT', message: 'no' }).kind).toBe('env/dep');
    expect(classifyContractFailure({ message: '429 quota_exhausted' }).kind).toBe('api/network');
    expect(classifyContractFailure({ status: 503, message: 'down' }).kind).toBe('api/network');
    expect(classifyContractFailure({ status: 429, code: 'RATE_LIMIT_EXCEEDED', message: 'rate limit exceeded' }).kind).toBe('api/network');
    try {
      validateTaskPacket({ ...RAW, engine: 'deepseek' });
      throw new Error('expected deepseek violation');
    } catch (error) {
      const e = error as ContractViolationError;
      expect(e.code).toBe('DEEPSEEK_SUBAGENT_FORBIDDEN');
      expect(e.status).toBe(422);
    }
    expect(classifyContractFailure({ code: 'POLICY_DISABLED', message: 'x' }).kind).toBe('config/data');
    expect(classifyContractFailure({ message: 'missing config' }).kind).toBe('config/data');
    expect(classifyContractFailure({ message: 'TypeError: cannot read property' }, { kindHint: 'app-logic' }).kind).toBe('app-logic');
    expect(classifyContractFailure({ message: 'weird' }).kind).toBe('unknown');
    expect(FAILURE_KINDS).toContain('terminal');
  });

  it('allows 2 env retries, 2 code rounds then circuit-breaks while preserving workspace', () => {
    const d = tmp();
    const sentinel = path.join(d, 'kept.txt');
    fs.writeFileSync(sentinel, 'keep-me');

    const gate = new ContractRetryGate({}, () => 1000);
    const e1 = gate.recordEnvFailure({ message: '429' });
    expect(e1.action).toBe('retry_env');
    expect(e1.remaining).toBe(1);
    expect(e1.cooldownMs).toBe(60000);
    expect(gate.recordEnvFailure({ message: 'timeout' }).action).toBe('retry_env');
    const e3 = gate.recordEnvFailure({ message: '503' });
    expect(e3.action).toBe('circuit_break');
    expect(e3.failure.retryable).toBe(false);
    expect(gate.envUsed).toBe(2);

    const gate2 = new ContractRetryGate({}, () => 1000);
    expect(gate2.recordCodeFailure({ message: 'TypeError' }).action).toBe('retry_code');
    expect(gate2.codeRoundsUsed).toBe(1);
    const code2 = gate2.recordCodeFailure({ message: 'assert failed' });
    expect(code2.action).toBe('circuit_break');
    expect(code2.failure.retryable).toBe(false);
    expect(gate2.codeRoundsUsed).toBe(2);
    expect(gate2.recordCodeFailure({ code: 'ABORTED' }).action).toBe('circuit_break');
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('keep-me');
  });
});
