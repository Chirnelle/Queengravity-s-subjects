import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
// @ts-expect-error ESM plugin hook script
import { evaluatePreInvocation } from '../../plugin/antigravity-subagent-hub/scripts/subagent-reminder-hook.mjs';
// @ts-expect-error ESM plugin hook script
import { evaluateDemiurgeGuard } from '../../plugin/antigravity-subagent-hub/scripts/demiurge-guard-hook.mjs';
// @ts-expect-error ESM plugin hook script
import { buildActivity } from '../../plugin/antigravity-subagent-hub/scripts/auto-mode-hook.mjs';

const tempDirs: string[] = [];

function setupHubDir(state: Record<string, unknown>, providers: unknown[], fallback?: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-reminder-'));
  tempDirs.push(dir);
  const hubDir = path.join(dir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(path.join(hubDir, 'hub-state.json'), JSON.stringify(state));
  fs.writeFileSync(path.join(hubDir, 'providers.json'), JSON.stringify({ version: 1, providers }));
  if (fallback) {
    fs.writeFileSync(path.join(hubDir, 'solo-fallback.json'), JSON.stringify(fallback));
  }
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('PreInvocation subagent-reminder-hook', () => {
  it('injects a single-line free-worker reminder in Demiurge mode without metadata', () => {
    const dataDir = setupHubDir(
      {
        architecture: { mode: 'demiurge' },
        disabledProviders: ['qwen'],
        providerPriority: { enabled: true, order: ['qoder-cn', 'freeai_free'] },
      },
      [
        { id: 'qoder-cn', models: [{ id: 'DeepSeek-Flash' }] },
        { id: 'freeai_free', models: [{ id: 'auto/coding:free', is_free: true }] },
        { id: 'qwen', models: [{ id: 'Qwen' }] },
      ],
    );

    const out = evaluatePreInvocation({ conversationId: 'conv-1' }, { dataDir, now: 10_000 });
    expect(out.injectSteps).toHaveLength(1);
    const msg = out.injectSteps[0].systemMessage;
    expect(msg.metadata).toBeUndefined();
    expect(msg.systemMessage).toContain('Mode: DEMIURGE');
    expect(msg.systemMessage).toContain('Free Workers Ready: 2 (qoder-cn, freeai_free)');
    expect(msg.systemMessage).toContain('offload_fast_task');
  });

  it('stays silent in Solo mode or during active solo-fallback cooldown', () => {
    const soloDir = setupHubDir(
      { architecture: { mode: 'solo' } },
      [{ id: 'qoder-cn', models: [{ id: 'DeepSeek-Flash' }] }],
    );
    expect(evaluatePreInvocation({ conversationId: 'conv-1' }, { dataDir: soloDir })).toEqual({});

    const fallbackDir = setupHubDir(
      { architecture: { mode: 'demiurge' } },
      [{ id: 'qoder-cn', models: [{ id: 'DeepSeek-Flash' }] }],
      { sessions: { 'conv-1': { until: 50_000 } } },
    );
    expect(evaluatePreInvocation({ conversationId: 'conv-1' }, { dataDir: fallbackDir, now: 10_000 })).toEqual({});
  });

  it('stays silent when global mode is solo even if session mode is demiurge (prevents 409 split-brain)', async () => {
    const dataDir = setupHubDir(
      {
        architecture: { mode: 'solo', strictRestrictions: true },
        sessionSettings: {
          'conv-1': { updatedAt: 10_000, architecture: { mode: 'demiurge', strictRestrictions: true } },
        },
      },
      [{ id: 'qoder-cn', models: [{ id: 'DeepSeek-Flash' }] }],
    );
    expect(evaluatePreInvocation({ conversationId: 'conv-1' }, { dataDir, now: 10_500 })).toEqual({});
    const guard = await evaluateDemiurgeGuard(
      { conversationId: 'conv-1', toolCall: { name: 'edit_file', args: { Path: '/w/a.ts' } } },
      { dataDir, now: 10_500 },
    );
    expect(guard.decision).toBe('allow');
  });

  it('skips auto-light, injects boss-specific directive reminder, and throttles every 6 invocations', () => {
    const autoLightDir = setupHubDir(
      {
        architecture: { mode: 'auto' },
        sessionSettings: { 'conv-auto': { updatedAt: 10_000, auto: { level: 'light' } } },
      },
      [{ id: 'qoder-cn', models: [{ id: 'DeepSeek-Flash' }] }],
    );
    expect(evaluatePreInvocation({ conversationId: 'conv-auto' }, { dataDir: autoLightDir, now: 10_500 })).toEqual({});

    const bossDir = setupHubDir(
      {
        architecture: { mode: 'demiurge' },
        sessionSettings: { 'conv-boss': { updatedAt: 10_000, architecture: { mode: 'boss' } } },
      },
      [],
    );
    const bossOut = evaluatePreInvocation({ conversationId: 'conv-boss' }, { dataDir: bossDir, now: 10_500 });
    expect(bossOut.injectSteps?.[0]?.systemMessage?.systemMessage).toContain('Mode: BOSS');
    expect(bossOut.injectSteps?.[0]?.systemMessage?.systemMessage).toContain('boss_manager_inbox');

    const throttleDir = setupHubDir(
      { architecture: { mode: 'demiurge' } },
      [{ id: 'qoder-cn', models: [{ id: 'DeepSeek-Flash' }] }],
    );
    // Turn 1 fires
    expect(evaluatePreInvocation({ conversationId: 'conv-t', lastUserInput: 'same' }, { dataDir: throttleDir, now: 10_000 }).injectSteps).toHaveLength(1);
    // Turns 2..6 stay silent
    for (let i = 2; i <= 6; i += 1) {
      expect(evaluatePreInvocation({ conversationId: 'conv-t', lastUserInput: 'same' }, { dataDir: throttleDir, now: 10_000 + i * 1000 })).toEqual({});
    }
    // Turn 7 fires again
    expect(evaluatePreInvocation({ conversationId: 'conv-t', lastUserInput: 'same' }, { dataDir: throttleDir, now: 17_000 }).injectSteps).toHaveLength(1);
    // New user prompt fires immediately
    expect(evaluatePreInvocation({ conversationId: 'conv-t', lastUserInput: 'next task' }, { dataDir: throttleDir, now: 18_000 }).injectSteps).toHaveLength(1);
  });

  it('auto-mode-hook extracts writePath from mcp_agy-fast_fast_apply_edits', () => {
    const act = buildActivity({
      conversationId: 'conv-1',
      hookEventName: 'PreToolUse',
      toolCall: {
        name: 'mcp_agy-fast_fast_apply_edits',
        args: { edits: [{ path: 'src/index.ts', hunks: [] }] },
      },
    });
    expect(act?.writePath).toBe('src/index.ts');
  });
});
