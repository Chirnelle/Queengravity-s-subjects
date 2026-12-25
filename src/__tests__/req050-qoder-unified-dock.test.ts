import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { renderSourceDock, selectDockProviders } from '../hud/sourceDock';
import {
  hudDualRegionFamilyMatch,
  hudDualRegionFamilyOf,
  type VisibleProviderSummary,
} from '../hud/types';

function makeProvider(
  id: string,
  label = id,
  overrides: Partial<VisibleProviderSummary> = {},
): VisibleProviderSummary {
  const isCli = id.startsWith('qoder') || id.startsWith('trae');
  return {
    id,
    label,
    driver: isCli ? 'cli_subagent' : 'api_agent',
    quota_driver: isCli ? 'oauth_credits' : 'balance_api',
    configured: true,
    hasApiKey: !isCli,
    thinkingKinds: isCli ? 'none' : 'field',
    category: isCli ? 'cli' : 'official',
    models: [],
    ...overrides,
  };
}

function familyProviders(): VisibleProviderSummary[] {
  return [
    makeProvider('deepseek', 'DeepSeek'),
    makeProvider('qoder-cn', 'Qoder CN'),
    makeProvider('qoder-global', 'Qoder Global'),
    makeProvider('trae-cn', 'Trae CN'),
    makeProvider('trae-global', 'Trae Global'),
    makeProvider('workbuddy-cn', 'WorkBuddy CN'),
    makeProvider('workbuddy-intl', 'WorkBuddy INTL'),
  ];
}

function dockDoc(options: {
  providers?: VisibleProviderSummary[];
  pinnedSlots: string[];
  activeProviderId: string;
  disabledProviders?: string[];
  activeWorkbuddySourceId?: string;
}): Document {
  const html = renderSourceDock({
    providers: options.providers ?? familyProviders(),
    pinnedSlots: options.pinnedSlots,
    activeProviderId: options.activeProviderId,
    ...(options.disabledProviders ? { disabledProviders: options.disabledProviders } : {}),
  });
  return new JSDOM(`<!doctype html><html><body>${html}</body></html>`).window.document;
}

function unifiedButtons(doc: Document, family: 'qoder' | 'trae'): HTMLElement[] {
  return Array.from(
    doc.querySelectorAll<HTMLElement>(
      `.agy-hub-dock-btn[data-agy-hub-unified-family="${family}"]`,
    ),
  );
}

describe('REQ-050 dual-region family helpers', () => {
  it('resolves Qoder/Trae aliases into unified families and never includes WorkBuddy', () => {
    expect(hudDualRegionFamilyOf('qoder')).toBe('qoder');
    expect(hudDualRegionFamilyOf(' Qoder-CN ')).toBe('qoder');
    expect(hudDualRegionFamilyOf('qoder-global')).toBe('qoder');
    expect(hudDualRegionFamilyOf('trae')).toBe('trae');
    expect(hudDualRegionFamilyOf('trae-cn')).toBe('trae');
    expect(hudDualRegionFamilyOf('TRAE-GLOBAL')).toBe('trae');
    expect(hudDualRegionFamilyOf('workbuddy-cn')).toBeNull();
    expect(hudDualRegionFamilyOf('workbuddy')).toBeNull();
    expect(hudDualRegionFamilyOf('deepseek')).toBeNull();
    expect(hudDualRegionFamilyOf(null)).toBeNull();

    expect(hudDualRegionFamilyMatch('qoder-cn', 'qoder-global')).toBe(true);
    expect(hudDualRegionFamilyMatch('qoder-cn', 'qoder')).toBe(true);
    expect(hudDualRegionFamilyMatch('trae-global', 'trae-cn')).toBe(true);
    expect(hudDualRegionFamilyMatch('qoder-cn', 'trae-cn')).toBe(false);
    expect(hudDualRegionFamilyMatch('workbuddy-cn', 'workbuddy-intl')).toBe(false);
  });
});

describe('REQ-050 unified Qoder/Trae dock button', () => {
  it('keeps one Qoder button active and value-tracking when only the other region is pinned', () => {
    const pinnedGlobalActiveCn = dockDoc({
      pinnedSlots: ['qoder-global'],
      activeProviderId: 'qoder-cn',
    });
    const cnButtons = unifiedButtons(pinnedGlobalActiveCn, 'qoder');
    expect(cnButtons).toHaveLength(1);
    const cnBtn = cnButtons[0];
    expect(cnBtn.classList.contains('agy-hub-dock-btn--active')).toBe(true);
    expect(cnBtn.getAttribute('title')).toBe('Qoder');
    expect(cnBtn.getAttribute('aria-label')).toBe('Qoder');
    expect(cnBtn.getAttribute('data-agy-hub-control')).toBe('select-provider');
    expect(cnBtn.getAttribute('data-agy-hub-value')).toBe('qoder-cn');
    expect(pinnedGlobalActiveCn.querySelector('.agy-hub-dock-parent')).toBeNull();

    const pinnedCnActiveGlobal = dockDoc({
      pinnedSlots: ['qoder-cn'],
      activeProviderId: 'qoder-global',
    });
    const globalButtons = unifiedButtons(pinnedCnActiveGlobal, 'qoder');
    expect(globalButtons).toHaveLength(1);
    const globalBtn = globalButtons[0];
    expect(globalBtn.classList.contains('agy-hub-dock-btn--active')).toBe(true);
    expect(globalBtn.getAttribute('title')).toBe('Qoder');
    expect(globalBtn.getAttribute('aria-label')).toBe('Qoder');
    expect(globalBtn.getAttribute('data-agy-hub-value')).toBe('qoder-global');
    expect(pinnedCnActiveGlobal.querySelector('.agy-hub-dock-parent')).toBeNull();
  });

  it('dedupes both pinned Qoder regions in either order and tracks whichever region is active', () => {
    const providers = familyProviders();
    for (const order of [
      ['qoder-global', 'qoder-cn'],
      ['qoder-cn', 'qoder-global'],
    ]) {
      const selected = selectDockProviders(providers, order);
      expect(selected.filter((p) => hudDualRegionFamilyOf(p.id) === 'qoder')).toHaveLength(1);

      for (const active of ['qoder-cn', 'qoder-global']) {
        const doc = dockDoc({ pinnedSlots: order, activeProviderId: active });
        const buttons = unifiedButtons(doc, 'qoder');
        expect(buttons).toHaveLength(1);
        expect(buttons[0].classList.contains('agy-hub-dock-btn--active')).toBe(true);
        expect(buttons[0].getAttribute('data-agy-hub-value')).toBe(active);
        expect(
          doc.querySelectorAll(
            'button[data-agy-hub-control="select-provider"][data-agy-hub-value^="qoder"]',
          ),
        ).toHaveLength(1);
        expect(doc.querySelector('.agy-hub-dock-parent')).toBeNull();
      }
    }
  });

  it('does not apply agy-hub-dock-parent to the keystone when active region belongs to a pinned family', () => {
    for (const [pinned, active] of [
      [['qoder-global'], 'qoder-cn'],
      [['qoder-cn'], 'qoder-global'],
      [['trae-global'], 'trae-cn'],
      [['trae-cn'], 'trae-global'],
    ] as const) {
      const doc = dockDoc({ pinnedSlots: [...pinned], activeProviderId: active });
      expect(doc.querySelector('.agy-hub-dock-parent')).toBeNull();
    }

    const outOfFamily = dockDoc({
      pinnedSlots: ['qoder-global'],
      activeProviderId: 'trae-cn',
    });
    expect(outOfFamily.querySelector('.agy-hub-dock-parent')).not.toBeNull();
  });

  it('applies the same unified behavior to Trae in both directions', () => {
    const pinnedGlobalActiveCn = dockDoc({
      pinnedSlots: ['trae-global'],
      activeProviderId: 'trae-cn',
    });
    const cnButtons = unifiedButtons(pinnedGlobalActiveCn, 'trae');
    expect(cnButtons).toHaveLength(1);
    expect(cnButtons[0].classList.contains('agy-hub-dock-btn--active')).toBe(true);
    expect(cnButtons[0].getAttribute('title')).toBe('Trae');
    expect(cnButtons[0].getAttribute('data-agy-hub-value')).toBe('trae-cn');

    const pinnedCnActiveGlobal = dockDoc({
      pinnedSlots: ['trae-cn'],
      activeProviderId: 'trae-global',
    });
    const globalButtons = unifiedButtons(pinnedCnActiveGlobal, 'trae');
    expect(globalButtons).toHaveLength(1);
    expect(globalButtons[0].classList.contains('agy-hub-dock-btn--active')).toBe(true);
    expect(globalButtons[0].getAttribute('title')).toBe('Trae');
    expect(globalButtons[0].getAttribute('data-agy-hub-value')).toBe('trae-global');

    const both = dockDoc({
      pinnedSlots: ['trae-global', 'trae-cn'],
      activeProviderId: 'trae-cn',
    });
    expect(unifiedButtons(both, 'trae')).toHaveLength(1);
    expect(
      both.querySelectorAll(
        'button[data-agy-hub-control="select-provider"][data-agy-hub-value^="trae"]',
      ),
    ).toHaveLength(1);
  });

  it('keeps non-family active state and existing WorkBuddy unified dock button unaffected', () => {
    const deepseekActive = dockDoc({
      pinnedSlots: ['deepseek', 'workbuddy-cn', 'workbuddy-intl', 'qoder-global'],
      activeProviderId: 'deepseek',
    });
    const deepseekBtn = deepseekActive.querySelector<HTMLElement>(
      '.agy-hub-dock-btn[data-agy-hub-value="deepseek"]',
    );
    expect(deepseekBtn?.classList.contains('agy-hub-dock-btn--active')).toBe(true);
    expect(unifiedButtons(deepseekActive, 'qoder')).toHaveLength(1);
    expect(
      unifiedButtons(deepseekActive, 'qoder')[0].classList.contains('agy-hub-dock-btn--active'),
    ).toBe(false);
    const wbButtons = deepseekActive.querySelectorAll<HTMLElement>(
      '.agy-hub-dock-btn[data-agy-hub-wb-unified="true"]',
    );
    expect(wbButtons).toHaveLength(1);
    expect(wbButtons[0].getAttribute('data-agy-hub-value')).toBe('workbuddy-cn');
    expect(wbButtons[0].getAttribute('title')).toBe('WorkBuddy');
    expect(wbButtons[0].classList.contains('agy-hub-dock-btn--active')).toBe(false);

    const wbActive = dockDoc({
      pinnedSlots: ['deepseek', 'workbuddy-cn', 'workbuddy-intl', 'qoder-global'],
      activeProviderId: 'workbuddy-intl',
    });
    const wbActiveBtn = wbActive.querySelector<HTMLElement>(
      '.agy-hub-dock-btn[data-agy-hub-wb-unified="true"]',
    );
    expect(wbActiveBtn?.classList.contains('agy-hub-dock-btn--active')).toBe(true);
    expect(wbActiveBtn?.getAttribute('data-agy-hub-value')).toBe('workbuddy-intl');
    expect(wbActiveBtn?.getAttribute('title')).toBe('WorkBuddy');
    expect(unifiedButtons(wbActive, 'qoder')).toHaveLength(1);
    expect(unifiedButtons(wbActive, 'qoder')[0].classList.contains('agy-hub-dock-btn--active')).toBe(
      false,
    );
    expect(
      wbActive
        .querySelector<HTMLElement>('.agy-hub-dock-btn[data-agy-hub-value="deepseek"]')
        ?.classList.contains('agy-hub-dock-btn--active'),
    ).toBe(false);
  });

  it('treats a disabled family alias as disabled and resolves legacy family ids', () => {
    const disabledAlias = dockDoc({
      pinnedSlots: ['qoder-global'],
      activeProviderId: 'qoder-cn',
      disabledProviders: ['qoder-global'],
    });
    const disabledBtn = unifiedButtons(disabledAlias, 'qoder')[0];
    expect(disabledBtn.classList.contains('agy-hub-dock-btn--disabled')).toBe(true);
    expect(disabledBtn.classList.contains('agy-hub-dock-btn--active')).toBe(true);
    expect(disabledBtn.getAttribute('title')).toBe('Qoder (Disabled)');
    expect(disabledBtn.getAttribute('aria-label')).toBe('Qoder (Disabled)');

    const legacyPinned = dockDoc({
      pinnedSlots: ['qoder'],
      activeProviderId: 'qoder-global',
    });
    const legacyButtons = unifiedButtons(legacyPinned, 'qoder');
    expect(legacyButtons).toHaveLength(1);
    expect(legacyButtons[0].classList.contains('agy-hub-dock-btn--active')).toBe(true);
    expect(legacyButtons[0].getAttribute('data-agy-hub-value')).toBe('qoder-global');

    const legacyActive = dockDoc({
      pinnedSlots: ['qoder-global'],
      activeProviderId: 'qoder',
    });
    const legacyActiveBtn = unifiedButtons(legacyActive, 'qoder')[0];
    expect(legacyActiveBtn.classList.contains('agy-hub-dock-btn--active')).toBe(true);
    expect(legacyActiveBtn.getAttribute('data-agy-hub-value')).toBe('qoder-global');
    expect(legacyActive.querySelector('.agy-hub-dock-parent')).toBeNull();
  });
});
