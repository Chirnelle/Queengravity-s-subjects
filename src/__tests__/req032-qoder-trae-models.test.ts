import { describe, expect, it } from 'vitest';
import { parseQoderTraeModelList } from '../hub/drivers/qoderTraeCli';
import { getVisibleProviders } from '../hub/config';

describe('REQ-032: Qoder / Trae model list parsing and plan-unavailable marking', () => {
  it('parses JSON model list and preserves plan-restricted unavailable markers', () => {
    const jsonOut = JSON.stringify({
      models: [
        { id: 'qoder-auto', available: true },
        { id: 'claude-3.7-sonnet', available: false, reason: 'Pro plan required' },
        { id: 'gpt-4o', locked: true },
      ],
    });
    const parsed = parseQoderTraeModelList(jsonOut);
    expect(parsed).toEqual([
      { id: 'qoder-auto', available: true },
      { id: 'claude-3.7-sonnet', available: false, unavailableReason: 'Pro plan required' },
      { id: 'gpt-4o', available: false, unavailableReason: 'plan_restricted' },
    ]);
  });

  it('parses table/text model lists and flags locked/unavailable/Chinese plan-restricted entries', () => {
    const tableOut = [
      'MODEL                 STATUS',
      '----------------------------',
      'auto                  available',
      'deepseek-v3           available',
      'claude-sonnet-4       (Pro only / locked)',
      'gemini-2.5-pro        套餐不支持',
    ].join('\n');
    const parsed = parseQoderTraeModelList(tableOut);
    expect(parsed).toEqual([
      { id: 'auto', available: true },
      { id: 'deepseek-v3', available: true },
      { id: 'claude-sonnet-4', available: false, unavailableReason: 'plan_restricted' },
      { id: 'gemini-2.5-pro', available: false, unavailableReason: 'plan_restricted' },
    ]);
  });

  it('falls back to parsing --help --model choices', () => {
    const helpOut = '  -m, --model <name>   Model to use (choices: "auto", "qwen3-coder", "deepseek-r1")';
    const parsed = parseQoderTraeModelList(helpOut);
    expect(parsed.map((m) => m.id)).toEqual(['auto', 'qwen3-coder', 'deepseek-r1']);
    expect(parsed.every((m) => m.available)).toBe(true);
  });
});

describe('REQ-032: synthetic Trae/Qoder check-in provider projection', () => {
  // An empty providers config forces getVisibleProviders to fall back to the
  // synthetic CHECKIN_BUILTINS projection (the only path that yields
  // quota_driver: 'provider_checkin' for these ids).
  const expectedModels: Record<string, string[]> = {
    'trae-cn': ['trae-default', 'auto'],
    'trae-global': ['trae-default', 'auto'],
    'qoder-cn': ['qoder-default', 'auto'],
    'qoder-global': ['qoder-default', 'auto'],
  };

  for (const [id, modelIds] of Object.entries(expectedModels)) {
    it(`projects ${id} as a read-only check-in builtin with models ${modelIds.join(', ')}`, () => {
      const visible = getVisibleProviders({ version: 1, providers: [] });
      const provider = visible.find((p) => p.id === id);
      expect(provider, `${id} must be visible`).toBeDefined();
      expect(provider!.models.map((m) => m.id)).toEqual(modelIds);
      expect(provider!.driver).toBe('cli_subagent');
      expect(provider!.quota_driver).toBe('provider_checkin');
      expect(provider!.source).toBe('builtin');
    });
  }
});
