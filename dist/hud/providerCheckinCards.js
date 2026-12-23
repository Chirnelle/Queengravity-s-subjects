"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.providerCheckinLabel = providerCheckinLabel;
exports.renderProviderCheckinCard = renderProviderCheckinCard;
exports.renderProviderCheckinSection = renderProviderCheckinSection;
/**
 * Trae / Qoder quota + check-in cards for the HUD Overview panel.
 * Pure string renderer (no DOM access); only relative imports allowed.
 */
const types_1 = require("./types");
const PROVIDER_ORDER = ['trae-cn', 'trae-global', 'qoder-cn', 'qoder-global'];
function providerCheckinLabel(providerId) {
    switch (providerId) {
        case 'trae-cn':
            return 'Trae CN';
        case 'trae-global':
            return 'Trae Global';
        case 'qoder-cn':
            return 'Qoder CN';
        case 'qoder-global':
            return 'Qoder Global';
        default:
            return providerId;
    }
}
function synthesizedCheckinState(providerId) {
    return {
        providerId,
        accountKey: '',
        provider: '',
        region: '',
        label: providerCheckinLabel(providerId),
        loggedIn: false,
        routable: false,
        capabilities: { supportsQuota: false, supportsCheckin: false, routable: false },
        lastBizDate: null,
        status: 'idle',
        lastAttemptAt: null,
        nextRetryAt: null,
        retryCountToday: 0,
        lastErrorCode: null,
        running: false,
        quota: null,
    };
}
function statusText(rec, now) {
    const code = rec.lastErrorCode ? ` (${rec.lastErrorCode})` : '';
    switch (rec.status) {
        case 'signed':
            return 'Signed today';
        case 'already_signed':
            return 'Already signed';
        case 'retry_waiting': {
            if (typeof rec.nextRetryAt === 'number' && rec.nextRetryAt > now) {
                const mins = Math.max(1, Math.ceil((rec.nextRetryAt - now) / 60000));
                return `Retry in ${mins}m${code}`;
            }
            return rec.retryCountToday >= 4 ? `Retry paused until tomorrow${code}` : `Retrying${code}`;
        }
        case 'auth_required':
            return `Login required${code}`;
        case 'unsupported':
            return `Not supported${code}`;
        case 'fatal':
            return `Error${code}`;
        default:
            return `Idle${code}`;
    }
}
function quotaText(rec) {
    const quota = rec.quota;
    if (!quota)
        return 'Quota: --';
    const base = `Quota: ${quota.remaining} / ${quota.total}`;
    return quota.planName ? `${base} · ${quota.planName}` : base;
}
function loginStatusOf(rec) {
    if (rec.loginStatus === 'logged_in' ||
        rec.loginStatus === 'expired' ||
        rec.loginStatus === 'invalid' ||
        rec.loginStatus === 'missing' ||
        rec.loginStatus === 'unverified') {
        return rec.loginStatus;
    }
    return rec.loggedIn ? 'logged_in' : 'missing';
}
function loginTextOf(rec, loginStatus) {
    if (rec.loggedIn)
        return 'Local login detected';
    if (loginStatus === 'expired')
        return 'Login expired \u2014 re-authorize';
    if (loginStatus === 'invalid')
        return 'Login invalid \u2014 re-authorize';
    return 'No local login detected';
}
function renderProviderCheckinCard(providerId, snapshot, now, options) {
    const rec = snapshot?.providerCheckins?.[providerId] ?? synthesizedCheckinState(providerId);
    const running = rec.running === true;
    const status = running ? 'Signing…' : statusText(rec, now);
    const loginStatus = loginStatusOf(rec);
    const login = loginTextOf(rec, loginStatus);
    const disabled = running ? ' disabled' : '';
    const authBusy = options?.authBusy === rec.providerId;
    const authDisabled = running || authBusy;
    const authLabel = rec.loggedIn ? 'Re-login \u2197' : 'Authorize \u2197';
    const authFlash = options?.authStatus?.[rec.providerId];
    const accounts = snapshot?.providerAccounts?.[rec.providerId];
    const accountSwitch = options?.accounts !== false && Array.isArray(accounts) && accounts.length > 0
        ? `<div class="agy-hub-provider-checkin-accounts">` +
            accounts
                .map((acct) => {
                const active = acct.active === true || acct.accountKey === rec.accountKey;
                return (`<button type="button" class="agy-hub-btn agy-hub-btn--sm${active ? ' agy-hub-btn--active' : ''}" data-agy-hub-control="provider-account-switch" data-agy-hub-value="${(0, types_1.esc)(acct.accountKey)}" data-agy-provider-id="${(0, types_1.esc)(rec.providerId)}" aria-pressed="${active ? 'true' : 'false'}"${disabled}>${(0, types_1.esc)(acct.label || acct.accountId)}</button>`);
            })
                .join('') +
            `</div>`
        : '';
    return (`<div class="agy-hub-card agy-hub-provider-checkin-card" data-agy-provider-checkin="${(0, types_1.esc)(rec.providerId)}">` +
        `<div class="agy-hub-provider-checkin-head">` +
        `<span class="agy-hub-provider-checkin-label">${(0, types_1.esc)(rec.label || rec.providerId)}</span>` +
        `<span class="agy-hub-badge agy-hub-provider-checkin-status" data-agy-checkin-status="${(0, types_1.esc)(rec.status)}">${(0, types_1.esc)(status)}</span>` +
        `</div>` +
        `<div class="agy-hub-provider-checkin-meta">${(0, types_1.esc)(quotaText(rec))}</div>` +
        `<div class="agy-hub-provider-checkin-meta" data-agy-login-status="${(0, types_1.esc)(loginStatus)}">${(0, types_1.esc)(login)}</div>` +
        `${accountSwitch}` +
        (authFlash
            ? `<div class="agy-hub-provider-checkin-meta agy-hub-provider-checkin-auth-status" role="status">${(0, types_1.esc)(authFlash)}</div>`
            : '') +
        (options?.actions !== false
            ? `<div class="agy-hub-provider-checkin-actions">` +
                `<button type="button" class="agy-hub-btn agy-hub-btn--sm" data-agy-hub-control="open-login" data-agy-hub-value="${(0, types_1.esc)(rec.providerId)}"${authDisabled ? ' disabled' : ''}>${authBusy ? 'Authorizing…' : authLabel}</button>` +
                `<button type="button" class="agy-hub-btn agy-hub-btn--sm" data-agy-hub-control="provider-checkin-claim" data-agy-hub-value="${(0, types_1.esc)(rec.providerId)}"${disabled}>${running ? 'Signing…' : 'Check in'}</button>` +
                `<button type="button" class="agy-hub-btn agy-hub-btn--sm" data-agy-hub-control="provider-checkin-refresh" data-agy-hub-value="${(0, types_1.esc)(rec.providerId)}"${disabled}>Refresh quota</button>` +
                `</div>`
            : '') +
        `</div>`);
}
function renderProviderCheckinSection(snapshot, now, options) {
    const states = snapshot?.providerCheckins;
    if (!states)
        return '';
    const ids = Array.from(new Set([...PROVIDER_ORDER, ...Object.keys(states)]));
    const present = ids
        .map((id) => states[id])
        .filter((rec) => Boolean(rec));
    if (present.length === 0)
        return '';
    const cards = present
        .map((rec) => renderProviderCheckinCard(rec.providerId, snapshot, now, options))
        .join('');
    return (`<div class="agy-hub-card agy-hub-provider-checkins" data-agy-hub-card="provider-checkins">` +
        `<div class="agy-hub-card-title">Trae / Qoder Check-in</div>` +
        `<div class="agy-hub-provider-checkin-grid">${cards}</div>` +
        `</div>`);
}
//# sourceMappingURL=providerCheckinCards.js.map