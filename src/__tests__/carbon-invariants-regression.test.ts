import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { JSDOM } from 'jsdom';
import { HubStateStore } from '../hub/stateStore';
import { AVAILABILITY_POLICY_VERSION, migrateState } from '../hub/state/taskHistoryState';
import { discoverModels } from '../shared/modelDiscovery';
import { isUnsupportedSubagentModel } from '../hub/routingPlan';
import { HUD_FREE_BLUEPRINTS } from '../hud/overviewPanel';
import { clearGoogleThinkingUnsupportedCache, runApiAgentTask } from '../hub/drivers/apiAgent';
import { createSubagentDetailPane } from '../hud/subagentDetailPane';
import type { ProviderConfig } from '../hub/types';

function makeTempHubDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-carbon-inv-'));
  return dir;
}

describe('Carbon Architectural Invariants Regression Suite', () => {
  beforeEach(() => {
    clearGoogleThinkingUnsupportedCache();
  });

  it('Invariant 1a: WorkBuddy Chinese 429 daily free limit cools down model only, NEVER locks out providerAvailability', () => {
    const hubDir = makeTempHubDir();
    const store = new HubStateStore({ dataDir: hubDir });
    const res = store.recordProviderFailure(
      'workbuddy-cn',
      '429 您的使用量已超出频率限制，将在 2027-01-03 02:05:14 UTC+8 重置，您也可以切换其他模型继续使用。',
      { modelId: 'Hy4 flash' },
    );
    expect(res).toBeNull();
    expect(store.getState().providerAvailability?.['workbuddy-cn']).toBeUndefined();
    expect(store.getState().cooldowns?.['workbuddy-cn:Hy4 flash']).toBeDefined();
    fs.rmSync(hubDir, { recursive: true, force: true });
  });

  it('Invariant 1b: Single delisted/404 model cools down model node only, NEVER writes provider-wide lockout', () => {
    const hubDir = makeTempHubDir();
    const store = new HubStateStore({ dataDir: hubDir });
    const res = store.recordProviderFailure(
      'google_gemini',
      'HTTP 404: { "error": { "code": 404, "message": "This model models/gemini-2.5-flash-lite is no longer available to new users." } }',
      { modelId: 'gemini-2.5-flash-lite' },
    );
    expect(res).toBeNull();
    expect(store.getState().providerAvailability?.['google_gemini']).toBeUndefined();
    expect(store.getState().cooldowns?.['google_gemini:gemini-2.5-flash-lite']?.reason).toBe('model_unavailable');
    fs.rmSync(hubDir, { recursive: true, force: true });
  });

  it('Invariant 2: migrateState self-heals legacy model_unavailable lockouts, WorkBuddy 429 lockouts, and bad selectedModels', () => {
    const now = Date.parse('2027-01-02T14:00:00Z');
    const dirtyRaw = {
      version: 1,
      // legacy state without availabilityPolicyVersion
      providerSettings: {
        google_gemini: { selectedModel: 'gemini-3.8-flash-tts', thinkingLevel: 'medium' },
        openrouter_free_2: { selectedModel: 'deepseek/deepseek-r1:free' },
      },
      cooldowns: {
        'openrouter_free_2:deepseek/deepseek-r1:free': { until: '2027-01-02T20:00:00Z', reason: '404' },
        'expired:model': { until: '2027-01-02T13:00:00Z', reason: '429' },
      },
      providerAvailability: {
        google_gemini: {
          providerId: 'google_gemini',
          status: 'unavailable',
          reason: 'model_unavailable',
          detail: 'HTTP 404: gemini-2.5-flash-lite is no longer available',
          recoverAt: '2027-01-02T20:00:00Z',
        },
        'workbuddy-cn': {
          providerId: 'workbuddy-cn',
          status: 'unavailable',
          reason: 'quota_exhausted',
          detail: '429 您的使用量已超出频率限制，将在 2027-01-03 02:05:14 UTC+8 重置，您也可以切换其他模型继续使用。',
          recoverAt: '2027-01-03T10:00:00Z',
        },
      },
    };
    const healed = migrateState(dirtyRaw, now);
    expect(healed.availabilityPolicyVersion).toBe(AVAILABILITY_POLICY_VERSION);
    expect(healed.providerAvailability?.google_gemini).toBeUndefined();
    expect(healed.providerAvailability?.['workbuddy-cn']).toBeUndefined();
    expect(healed.providerSettings?.google_gemini?.selectedModel).toBeUndefined();
    expect(healed.providerSettings?.openrouter_free_2?.selectedModel).toBeUndefined();
    expect(healed.cooldowns?.['openrouter_free_2:deepseek/deepseek-r1:free']).toBeUndefined();
    expect(healed.cooldowns?.['expired:model']).toBeUndefined();
  });

  it('Invariant 3: OpenRouter free pool & Google Gemini discovery filter strictly and no dead deepseek-r1:free in HUD blueprints', async () => {
    const orDisc = await discoverModels({
      baseUrl: 'https://openrouter.ai/api/v1',
      apiFormat: 'openai',
      providerHint: 'openrouter_free_2',
      requestFn: async () => ({
        status: 200,
        body: JSON.stringify({
          data: [
            { id: 'anthropic/claude-opus-5.6', pricing: { prompt: '0.000015', completion: '0.000075' } },
            { id: 'openai/gpt-6.3-astra', pricing: { prompt: '0.00001', completion: '0.00003' } },
            { id: 'z-ai/glm-5.3:free', pricing: { prompt: '0', completion: '0' } },
            { id: 'scaledown/toolcall:free', pricing: { prompt: '0', completion: '0' } },
          ],
        }),
      }),
    });
    expect(orDisc.models.map((m) => m.id)).toEqual(['z-ai/glm-5.3:free', 'scaledown/toolcall:free']);
    expect(orDisc.models.every((m) => m.is_free === true)).toBe(true);

    const gemDisc = await discoverModels({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiFormat: 'google',
      providerHint: 'google_gemini',
      requestFn: async () => ({
        status: 200,
        body: JSON.stringify({
          models: [
            { name: 'models/gemini-3.5-flash-lite' },
            { name: 'models/gemini-3.8-flash-tts' },
            { name: 'models/imagen-4.0-generate' },
            { name: 'models/gemini-2.5-pro' },
          ],
        }),
      }),
    });
    expect(gemDisc.models.map((m) => m.id)).toEqual(['gemini-3.5-flash-lite', 'gemini-2.5-pro']);

    expect(
      isUnsupportedSubagentModel('openrouter_free_2', { id: 'anthropic/claude-opus-5.6', is_free: true }),
    ).toBe('paid_model_in_free_provider');
    expect(HUD_FREE_BLUEPRINTS.some((b) => b.defaultModel === 'deepseek/deepseek-r1:free')).toBe(false);
  });

  it('Invariant 4: Google thinkingConfig 400 fallback populates negative cache so second call omits thinkingConfig upfront', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let callCount = 0;
    const mockFetch: typeof fetch = (async (_url, init) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      bodies.push(body);
      const genCfg = body.generationConfig as Record<string, unknown> | undefined;
      if (genCfg && 'thinkingConfig' in genCfg) {
        return new Response(
          JSON.stringify({
            error: { code: 400, message: 'Thinking budget is not supported for this model.', status: 'INVALID_ARGUMENT' },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'OK' }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const provider: ProviderConfig = {
      id: 'google_gemini',
      label: 'Google Gemini',
      driver: 'api_agent',
      quota_driver: 'rate_limit',
      api_format: 'google',
      base_url: 'https://generativelanguage.googleapis.com/v1beta',
      thinking_mapping: { kind: 'field', field: 'thinkingConfig.thinkingBudget', map: { low: 0, medium: 4096, high: 8192 } },
      models: [{ id: 'gemma-4-26b-a4b-it', context_window: 131072 }],
    };

    const r1 = await runApiAgentTask({
      provider,
      model: provider.models[0],
      apiKey: 'test-key',
      prompt: 'hi',
      thinkingLevel: 'medium',
      fetch: mockFetch,
    });
    expect(r1.text).toBe('OK');
    expect(callCount).toBe(2); // 1st had thinkingConfig (400), 2nd stripped it (200)

    const r2 = await runApiAgentTask({
      provider,
      model: provider.models[0],
      apiKey: 'test-key',
      prompt: 'hi again',
      thinkingLevel: 'medium',
      fetch: mockFetch,
    });
    expect(r2.text).toBe('OK');
    expect(callCount).toBe(3); // Only 1 HTTP call on 2nd run — negative cache prevented 400!
    const lastGenCfg = bodies[2]?.generationConfig as Record<string, unknown> | undefined;
    expect(lastGenCfg?.thinkingConfig).toBeUndefined();
  });

  it('Invariant 5: SubagentDetailPane keeps close button DOM node stable across polling/snapshot updates and closes on click or Escape', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;

    const pane = createSubagentDetailPane({
      doc,
      win,
      fetchTaskDetail: async () => null,
      onSendMessage: async () => ({ ok: true }),
      onAbortTask: () => {},
    });

    const task = {
      taskId: 't-1',
      title: 'Test Task',
      status: 'running' as const,
      provider: 'opencode-go',
      model: 'deepseek-v4.1-flash',
      startedAt: new Date().toISOString(),
      logs: ['step 1'],
    };
    pane.updateSnapshot({ state: { tasks: [task] } } as never);
    pane.open('t-1');

    const closeBtnBefore = doc.querySelector('[data-agy-action="close"]') as HTMLButtonElement | null;
    expect(closeBtnBefore).not.toBeNull();

    // Simulate snapshot update arriving between mousedown and click
    pane.updateSnapshot({
      state: { tasks: [{ ...task, logs: ['step 1', 'step 2'] }] },
    } as never);
    const closeBtnAfter = doc.querySelector('[data-agy-action="close"]') as HTMLButtonElement | null;
    expect(closeBtnAfter).toBe(closeBtnBefore);

    closeBtnAfter!.click();
    expect(pane.getOpenTaskId()).toBeNull();
    expect(doc.querySelector('[data-agy-subagent-pane="1"]')).toBeNull();

    // Re-open and verify Escape key closes cleanly
    pane.open('t-1');
    expect(pane.getOpenTaskId()).toBe('t-1');
    doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(pane.getOpenTaskId()).toBeNull();
    expect(doc.querySelector('[data-agy-subagent-pane="1"]')).toBeNull();
  });
});
