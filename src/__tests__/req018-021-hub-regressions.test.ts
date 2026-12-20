import { describe, expect, it } from 'vitest';
import { classifyCliError } from '../hub/drivers/cliSubagent';
import { mergeModels, resolveWorkbuddyCliModelId } from '../hub/workbuddyModels';
import { resolveRoutingPlan } from '../hub/routingPlan';
import type { HubState } from '../hub/types';

const configs: any = { providers: { version: 1, providers: [{ id: 'deepseek', label: 'DeepSeek', driver: 'api_agent', quota_driver: 'balance_api', api_format: 'openai', base_url: 'https://api.deepseek.com/v1', models: [{ id: 'deepseek-chat', context_window: 128000 }] }] }, tiers: { version: 1, tiers: {} } };
const state = (): HubState => ({ version: 1, updatedAt: '2026-01-01T00:00:00.000Z', routing: { allowAgentPickEngine: true, lockedTarget: 'auto' }, deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'off', balanceCny: null }, workbuddy: {} as any, workbuddySources: {} as any, workbuddyActiveSource: 'workbuddy-cn', providerSettings: {}, cooldowns: {}, quotas: {}, tasks: [], ui: { pinnedSlots: [] } } as HubState);

describe('REQ-018..021 regressions', () => {
  it('classifies quota and network errors', () => {
    for (const text of ['Credits exhausted', 'quota_balance_exhausted', '额度已用尽', '余额不足']) expect(classifyCliError(1, text)).toBe('quota_exhausted');
    expect(classifyCliError(1, 'ECONNRESET')).toBe('network_error');
    expect(classifyCliError(1, 'fetch failed: socket hang up')).toBe('network_error');
  });
  it('maps INTL free slug and sanitizes DeepSeek metadata', () => {
    expect(resolveWorkbuddyCliModelId('Hy4 flash', 'workbuddy-intl')).toBe('hy4flash-free');
    const item = mergeModels([{ id: 'Deepseek-V4.1-Flash', label: 'Deepseek-V4.1-Flash', multiplier: 0, badge: 'free_now', iconKey: 'deepseek', source: 'preset' }], {}, 1_000_000)[0]!;
    expect(item).toMatchObject({ multiplier: 1, badge: null });
    expect(item.staleFreeBadge).toBeUndefined();
  });
  it('defaults Agent Auto delegate_heavy_subagent and global to free_then_cheap', () => {
    const native = resolveRoutingPlan({ channel: 'hub_mcp', tool: 'delegate_heavy_subagent', estimatedTokens: 100 } as any, state(), configs);
    expect(native.scope).toMatchObject({ source: 'subagent_default', strategy: 'free_then_cheap', target: 'free_then_cheap' });
    expect(native.allowed).toBe(true);
    expect(native.candidates.length).toBeGreaterThan(0);
    const global = resolveRoutingPlan({ channel: 'hub_mcp', tool: 'unknown_tool', estimatedTokens: 100 } as any, state(), configs);
    expect(global.scope).toMatchObject({ source: 'global_default', strategy: 'free_then_cheap' });
    expect(global.allowed).toBe(true);
  });
});
