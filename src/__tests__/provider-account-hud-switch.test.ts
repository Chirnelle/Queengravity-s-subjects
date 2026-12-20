import { describe, expect, it } from 'vitest';
import { renderProviderCheckinSection } from '../hud/providerCheckinCards';
import type { HubPublicSnapshot } from '../hud/types';

describe('provider account switch HUD control', () => {
  it('renders one switch button per account with active state and escaped labels', () => {
    const snapshot = {
      providerCheckins: {
        'trae-cn': {
          providerId: 'trae-cn',
          accountKey: 'trae:cn:acct-2',
          provider: 'trae',
          region: 'cn',
          label: 'Trae CN',
          loggedIn: true,
          routable: false,
          capabilities: { supportsQuota: true, supportsCheckin: true, routable: false, engineKind: 'none' },
          status: 'signed',
          running: false,
        },
      },
      providerAccounts: {
        'trae-cn': [
          { accountKey: 'trae:cn:default', accountId: 'default', label: 'Default', active: false },
          { accountKey: 'trae:cn:acct-2', accountId: 'acct-2', label: 'A <B> & "C"', active: true },
        ],
      },
    } as unknown as HubPublicSnapshot;

    const html = renderProviderCheckinSection(snapshot, Date.now());

    expect(html.match(/data-agy-hub-control="provider-account-switch"/g)).toHaveLength(2);
    expect(html).toContain('data-agy-hub-value="trae:cn:default"');
    expect(html).toContain('data-agy-hub-value="trae:cn:acct-2"');
    expect(html.match(/data-agy-provider-id="trae-cn"/g)).toHaveLength(2);
    expect(html).toContain(
      'data-agy-hub-value="trae:cn:acct-2" data-agy-provider-id="trae-cn" aria-pressed="true"',
    );
    expect(html).toContain(
      'data-agy-hub-value="trae:cn:default" data-agy-provider-id="trae-cn" aria-pressed="false"',
    );
    expect(html).toContain(
      'class="agy-hub-btn agy-hub-btn--sm agy-hub-btn--active" data-agy-hub-control="provider-account-switch" data-agy-hub-value="trae:cn:acct-2"',
    );
    expect(html).toContain('A &lt;B&gt;');
    expect(html).not.toContain('<B>');
  });
});
