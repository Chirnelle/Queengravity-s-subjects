import { describe, expect, it } from 'vitest';
import {
  renderFreeAuthModal,
  renderOverviewPanel,
  type ProviderCardDeps,
} from '../hud/overviewPanel';
import type { HudFreeAuthSession, HubPublicSnapshot } from '../hud/types';

function makeSnapshot(freeAuthSession?: HudFreeAuthSession | null): HubPublicSnapshot {
  const snapshot = {
    version: 1,
    providers: [],
    tiers: {},
    cliReady: true,
    state: {
      version: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      routing: { allowAgentPickEngine: true, lockedTarget: '' },
      deepseek: { selectedModel: '', thinkingLevel: 'off', balanceCny: null },
      workbuddy: {},
      providerSettings: {},
      cooldowns: {},
      quotas: {},
      tasks: [],
      ui: { pinnedSlots: [] },
    },
    ...(freeAuthSession !== undefined ? { freeAuthSession } : {}),
  };
  return snapshot as unknown as HubPublicSnapshot;
}

function makeDeps(overrides: Partial<ProviderCardDeps> = {}): ProviderCardDeps {
  return {
    stats: null,
    snapshot: makeSnapshot(),
    subagentConfig: null,
    now: 1_000_000,
    selectedProviderId: 'overview',
    ...overrides,
  };
}

function baseSession(overrides: Partial<HudFreeAuthSession> = {}): HudFreeAuthSession {
  return {
    sessionId: 'sess-1',
    providerId: 'groq_free',
    label: 'Groq (Free)',
    kind: 'guided_console',
    phase: 'awaiting_user',
    promptUser: true,
    steps: ['Open console', 'Create API key', 'Paste key'],
    expiresAt: 1_015_000,
    ...overrides,
  };
}

describe('REQ-052 Ticket 3A — HUD free-auth render', () => {
  it('renders 19 start-free-auth catalog buttons and keeps existing catalog controls', () => {
    const html = renderOverviewPanel(makeDeps());
    const startButtons = html.match(/data-agy-hub-control="start-free-auth"/g) || [];
    expect(startButtons).toHaveLength(19);
    expect(html).toContain('data-agy-hub-control="start-free-auth" data-agy-hub-value="openrouter_free"');
    expect(html).toContain('data-agy-hub-control="start-free-auth" data-agy-hub-value="groq_free"');
    expect(html).toContain('data-agy-hub-control="start-free-auth" data-agy-hub-value="cloudflare_workers_ai"');
    expect((html.match(/data-agy-hub-control="pick-free-blueprint"/g) || []).length).toBe(19);
    expect((html.match(/data-agy-hub-control="open-free-key-url"/g) || []).length).toBe(19);
  });

  it('renders no modal when there is no session', () => {
    const html = renderOverviewPanel(makeDeps());
    expect(html).not.toContain('data-agy-free-auth-modal');
    expect(renderFreeAuthModal(makeDeps())).toBe('');
  });

  it('renders PKCE awaiting modal with countdown, steps and reopen/cancel controls', () => {
    const session = baseSession({
      providerId: 'openrouter_free',
      label: 'OpenRouter (:free)',
      kind: 'oauth_pkce_loopback',
      phase: 'awaiting_user',
      steps: ['Complete authorization in browser', 'Wait for automatic key exchange'],
      expiresAt: 1_015_000,
    });
    const html = renderFreeAuthModal(makeDeps({ freeAuthSession: session, now: 1_000_000 }));
    expect(html).toContain('data-agy-free-auth-modal="open"');
    expect(html).toContain('data-agy-free-auth-phase="awaiting_user"');
    expect(html).toContain('data-agy-free-auth-provider="openrouter_free"');
    expect(html).toContain('One-click sign-in · OpenRouter (:free)');
    expect(html).toContain('data-agy-free-auth-steps="true"');
    expect(html).toContain('<li>Complete authorization in browser</li>');
    expect(html).toContain('Keep the authorization page open in your browser. The key will be exchanged and verified automatically after approval.');
    expect(html).toContain('data-agy-hub-control="reopen-free-auth"');
    expect(html).toContain('Reopen authorization page');
    expect(html).toContain('data-agy-hub-control="cancel-free-auth"');
    expect(html).not.toContain('data-agy-hub-input="free-auth-key"');
    expect(html).toContain('data-agy-free-auth-countdown="true">15s</span>');
  });

  it('renders guided Groq modal with password key input and manual submit controls', () => {
    const session = baseSession({
      providerId: 'groq_free',
      label: 'Groq (Free)',
      kind: 'guided_console',
      phase: 'awaiting_user',
    });
    const html = renderFreeAuthModal(makeDeps({ freeAuthSession: session }));
    expect(html).toContain('type="password"');
    expect(html).toContain('data-agy-hub-input="free-auth-key"');
    expect(html).toMatch(/data-agy-hub-input="free-auth-key"[^>]*value=""/);
    expect(html).toContain('data-agy-hub-control="paste-free-auth-key"');
    expect(html).toContain('Read clipboard');
    expect(html).toContain('data-agy-hub-control="submit-free-auth"');
    expect(html).toContain('Verify and add to free-pool');
    expect(html).toContain('data-agy-hub-control="cancel-free-auth"');
    expect(html).toContain('data-agy-hub-control="reopen-free-auth"');
    expect(html).toContain('Reopen console');
    expect(html).not.toContain('data-agy-hub-input="free-auth-extra-accountId"');
  });

  it('renders Cloudflare template modal with extraFields accountId input', () => {
    const session = baseSession({
      providerId: 'cloudflare_workers_ai',
      label: 'Cloudflare Workers AI',
      kind: 'guided_template_console',
      phase: 'awaiting_user',
      extraFields: [{ key: 'accountId', label: 'Account ID', pattern: '^[a-f0-9]{32}$' }],
    });
    const html = renderFreeAuthModal(makeDeps({ freeAuthSession: session }));
    expect(html).toContain('data-agy-hub-input="free-auth-extra-accountId"');
    expect(html).toMatch(/type="text"[^>]*data-agy-hub-input="free-auth-extra-accountId"/);
    expect(html).toContain('Account ID');
    expect(html).toContain('data-agy-hub-input="free-auth-key"');
    expect(html).toContain('type="password"');
  });

  it('escapes failed-phase error message and keeps retry controls', () => {
    const session = baseSession({
      phase: 'failed',
      errorMessage: 'bad <script>alert(1)</script>',
      errorCode: 'verify_failed',
    });
    const html = renderFreeAuthModal(makeDeps({ freeAuthSession: session }));
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('data-agy-free-auth-error="true"');
    expect(html).toContain('data-agy-free-auth-phase="failed"');
    expect(html).toContain('data-agy-hub-control="reopen-free-auth"');
    expect(html).toContain('data-agy-hub-control="submit-free-auth"');
    expect(html).toContain('data-agy-hub-control="cancel-free-auth"');
  });

  it('renders enrolled success with modelCount and close only', () => {
    const session = baseSession({
      phase: 'enrolled',
      promptUser: false,
      modelCount: 7,
    });
    const html = renderFreeAuthModal(makeDeps({ freeAuthSession: session }));
    expect(html).toContain('Discovered 7 models and added them to free-pool');
    expect(html).toContain('data-agy-hub-control="close-free-auth"');
    expect(html).not.toContain('data-agy-hub-input="free-auth-key"');
    expect(html).not.toContain('data-agy-hub-control="submit-free-auth"');
  });

  it('renders cancelled and timed_out with close button only', () => {
    for (const phase of ['cancelled', 'timed_out'] as const) {
      const session = baseSession({
        phase,
        promptUser: false,
        ...(phase === 'timed_out' ? { errorCode: 'timed_out', errorMessage: 'Authorization timed out. Please start again.' } : {}),
      });
      const html = renderFreeAuthModal(makeDeps({ freeAuthSession: session }));
      expect(html).toContain('data-agy-free-auth-phase="' + phase + '"');
      expect(html).toContain('data-agy-hub-control="close-free-auth"');
      expect(html).not.toContain('data-agy-hub-control="cancel-free-auth"');
      expect(html).not.toContain('data-agy-hub-control="reopen-free-auth"');
      expect(html).not.toContain('data-agy-hub-control="submit-free-auth"');
      expect(html).not.toContain('data-agy-hub-input="free-auth-key"');
    }
  });

  it('renders modal from snapshot.freeAuthSession when deps.freeAuthSession is omitted', () => {
    const session = baseSession({ phase: 'awaiting_user' });
    const snapshot = makeSnapshot(session);
    const deps = makeDeps({ snapshot });
    expect(deps.freeAuthSession).toBeUndefined();
    const html = renderOverviewPanel(deps);
    expect(html).toContain('data-agy-free-auth-modal="open"');
    expect(html).toContain('data-agy-free-auth-provider="groq_free"');
    expect(renderFreeAuthModal(deps)).toContain('data-agy-free-auth-modal="open"');
  });
});
