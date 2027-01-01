import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as cp from 'node:child_process';
import { createStreamJsonAccumulator } from '../hub/drivers/cli/streamAccumulator';
import { extractSafeCliErrorSummary, classifyCliError } from '../hub/drivers/cli/errorClassifier';
import { CliSubagentError, foldInboundCliPrompt, runCliSubagentTask } from '../hub/drivers/cliSubagent';
import { buildHubHealthReport } from '../hub/autoTune';
import type { HubState } from '../hub/types';

describe('WorkBuddy CN/INTL stream/auth resilience', () => {
  it('parses CN errors[] + errors_info[] auth result frame as structured auth error', () => {
    const acc = createStreamJsonAccumulator();
    acc.push({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['401 Authentication required. Please use /login to continue'],
      errors_info: [
        {
          status: 401,
          code: 401,
          category: 'auth',
          details: '401 Authentication required. Please use /login to continue',
        },
      ],
    });
    const err = acc.getError();
    expect(err).toBeDefined();
    expect(err?.kind).toBe('auth');
    expect(err?.code).toBe(401);
    expect(err?.message).toContain('401 Authentication required');
  });

  it('detects INTL max-turn text inside result errors[] frames', () => {
    const acc = createStreamJsonAccumulator();
    acc.push({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['Max turns (10) exceeded'],
      errors_info: [{ category: 'limit', details: 'Max turns (10) exceeded' }],
    });
    expect(acc.getMaxTurnsReached()).toBe(true);
    expect(acc.getError()?.message).toContain('Max turns (10) exceeded');
  });

  it('extracts errors/errors_info and truncated JSON details in error classifier', () => {
    const raw = JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['401 Authentication required. Please use /login'],
      errors_info: [
        {
          status: 401,
          code: 401,
          category: 'auth',
          details: '401 Authentication required. Please use /login',
        },
      ],
    });
    expect(extractSafeCliErrorSummary(raw)).toContain('401 Authentication required');
    const truncated =
      '{"type":"result","errors_info":[{"details":"401 Authentication required"';
    expect(extractSafeCliErrorSummary(truncated)).toContain('401 Authentication required');
    expect(classifyCliError(undefined, raw)).toBe('auth_expired');
  });

  it('foldInboundCliPrompt keeps long plain task prompts when foldPlainText is false', () => {
    const longPlain = 'step '.repeat(900).trim();
    const withBlock = `${longPlain}\n\n<tool_output>\n${'X'.repeat(5000)}\n</tool_output>`;
    const preserved = foldInboundCliPrompt(withBlock, { foldPlainText: false });
    expect(preserved.text).toContain(longPlain);
    expect(preserved.foldedCount).toBe(1);
    const foldedDefault = foldInboundCliPrompt(withBlock);
    expect(foldedDefault.foldedCount).toBeGreaterThanOrEqual(2);
    expect(foldedDefault.text).not.toContain(longPlain);
  });

  it('runCliSubagentTask surfaces CN 401 result frames as AUTH_ERROR', async () => {
    const child = new EventEmitter() as any;
    child.pid = 8881;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin.setEncoding('utf8');
    child.stdin.on('data', () => {});
    child.kill = vi.fn(() => true);
    const spawnImpl = vi.fn(() => {
      queueMicrotask(() => {
        child.stdout.write(
          JSON.stringify({
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            errors: ['401 Authentication required. Please use /login to continue'],
            errors_info: [
              {
                status: 401,
                code: 401,
                category: 'auth',
                details: '401 Authentication required. Please use /login to continue',
              },
            ],
          }) + '\n',
        );
        child.stdout.end();
        child.emit('close', 1);
      });
      return child;
    });
    let caught: unknown;
    try {
      await runCliSubagentTask({
        prompt: 'Do work',
        cwd: '/repo',
        model: 'Hy4 flash',
        permissionMode: 'plan',
        binary: {
          available: true,
          command: 'C:\\bin\\codebuddy.cmd',
          entryJs: 'C:\\bin\\codebuddy.js',
          source: 'path',
        },
        spawnImpl: spawnImpl as unknown as typeof cp.spawn,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CliSubagentError);
    const cliErr = caught as CliSubagentError;
    expect(cliErr.code).toBe('AUTH_ERROR');
    expect(cliErr.errorCategory).toBe('auth_expired');
    expect(cliErr.message).toContain('401 Authentication required');
  });

  it('attributes failed fallback attempts to the failing provider/model in hub health report', () => {
    const state = {
      tasks: [
        {
          taskId: 't-1',
          status: 'completed',
          provider: 'workbuddy-intl',
          model: '5.4',
          startedAt: '2026-01-01T00:00:00.000Z',
          endedAt: '2026-01-01T00:00:05.000Z',
          failedAttempts: [
            {
              provider: 'workbuddy-cn',
              model: 'Hy4 flash',
              error: '401 Authentication required. Please use /login',
              failureKind: 'auth_expired',
              at: '2026-01-01T00:00:01.000Z',
            },
          ],
        },
      ],
    } as unknown as HubState;
    const report = buildHubHealthReport(state);
    const intl = report.providerStats.find((p) => p.provider === 'workbuddy-intl');
    const cn = report.providerStats.find((p) => p.provider === 'workbuddy-cn');
    expect(intl).toMatchObject({ provider: 'workbuddy-intl', ok: 1, failed: 0 });
    expect(cn).toMatchObject({ provider: 'workbuddy-cn', model: 'Hy4 flash', ok: 0, failed: 1 });
    expect(cn?.topError).toContain('401 Authentication required');
  });
});
