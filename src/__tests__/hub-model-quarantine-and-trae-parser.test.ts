import { describe, it, expect, vi } from 'vitest';
import { parseQoderTraeModelList } from '../hub/drivers/qoderTraeCli';
import {
  MODEL_QUARANTINE_COOLDOWN_SEC,
  executeWithFallback,
  isModelUnavailableError,
  type Candidate,
} from '../hub/fallbackRouter';

describe('Trae/Qoder CLI help-page guard & dead-model quarantine', () => {
  it('does not parse CLI --help prose or subcommands as model IDs', () => {
    const helpOutput = [
      'Usage: traecli [OPTIONS] <COMMAND>',
      '',
      'Commands:',
      '  exec    Run non-interactive prompt',
      '  resume  Resume an existing thread',
      '  fork    Fork a thread',
      '',
      'Options:',
      '  -m, --model <MODEL>  Model to use',
      '  -h, --help           Print help',
      '',
      'Additional information:',
      '  traecli supports config profiles.',
    ].join('\n');

    expect(parseQoderTraeModelList(helpOutput)).toEqual([]);
    expect(parseQoderTraeModelList(helpOutput, { helpOutputOnly: true })).toEqual([]);
  });

  it('still extracts explicit --model (choices: ...) from --help output', () => {
    const helpWithChoices = [
      'Usage: qodercli [options]',
      'Options:',
      '  --model <name>  Select model (choices: "Auto", "DeepSeek-Flash", "Ultimate")',
    ].join('\n');

    expect(parseQoderTraeModelList(helpWithChoices, { helpOutputOnly: true }).map((m) => m.id)).toEqual([
      'Auto',
      'DeepSeek-Flash',
      'Ultimate',
    ]);
  });

  it('detects 404 retired, 400 non-tool-calling, and Trae metadata-unavailable errors', () => {
    expect(isModelUnavailableError({ status: 404, message: 'HTTP 404: model not found' })).toBe(true);
    expect(
      isModelUnavailableError({
        status: 400,
        message: 'Function calling is not enabled for models/antigravity-preview-05-2026',
      }),
    ).toBe(true);
    expect(
      isModelUnavailableError(
        new Error('This model is unavailable for free. The paid version is available now.'),
      ),
    ).toBe(true);
    expect(
      isModelUnavailableError(
        new Error('thread/start failed: model `Additional` is unavailable because its metadata could not be resolved'),
      ),
    ).toBe(true);
    expect(isModelUnavailableError({ status: 429, message: 'rate limit exceeded' })).toBe(false);
  });

  it('quarantines dead/unsupported models for 6h and falls back to the next candidate', async () => {
    const c1 = { nodeKey: 'google_gemini:antigravity-preview-05-2026' } as Candidate;
    const c2 = { nodeKey: 'qoder-cn:DeepSeek-Flash' } as Candidate;
    const onCooldown = vi.fn();

    const res = await executeWithFallback({
      candidates: [c1, c2],
      fallbackOn: ['429', '503', 'timeout', 'quota_exhausted'],
      execute: async (cand) => {
        if (cand.nodeKey === c1.nodeKey) {
          throw Object.assign(
            new Error('Function calling is not enabled for models/antigravity-preview-05-2026'),
            { status: 400 },
          );
        }
        return 'ok';
      },
      onCooldown,
    });

    expect(res.result).toBe('ok');
    expect(res.candidate.nodeKey).toBe(c2.nodeKey);
    expect(onCooldown).toHaveBeenCalledWith(
      c1.nodeKey,
      '503',
      MODEL_QUARANTINE_COOLDOWN_SEC,
    );
  });
});
