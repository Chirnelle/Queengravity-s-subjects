"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createDefaultWorkbuddySourceState = createDefaultWorkbuddySourceState;
exports.ensureWorkbuddySources = ensureWorkbuddySources;
exports.getWorkbuddySourceState = getWorkbuddySourceState;
exports.applyMigratedWorkbuddyState = applyMigratedWorkbuddyState;
exports.buildWorkbuddySourceSnapshotFor = buildWorkbuddySourceSnapshotFor;
exports.applyWorkbuddyConfigPatch = applyWorkbuddyConfigPatch;
const types_1 = require("../types");
const workbuddyProfiles_1 = require("../workbuddyProfiles");
const timezone_1 = require("../timezone");
const cliSubagent_1 = require("../drivers/cliSubagent");
function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
function createDefaultWorkbuddySourceState(sourceId) {
    const isIntl = sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL;
    return {
        enabled: true,
        edition: isIntl ? 'intl' : 'cn',
        selectedModel: 'workbuddy-default',
        allowAutoModelSwitch: true,
        autoSwitchScope: 'per_task',
        allowedAutoModels: ['workbuddy-default', 'workbuddy-fast', 'workbuddy-deep'],
        maxTurns: 15,
        creditFuseLimit: 0,
        officialCredits: null,
        activeTaskSpentCredits: 0,
        expiringSoon: [],
        quotaSource: 'unconfigured',
        lastSyncAt: null,
        resetTimezone: isIntl ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL : timezone_1.DEFAULT_RESET_TIMEZONE_CN,
    };
}
function sanitizeWorkbuddySourceState(raw, defaults, sourceId) {
    const out = {
        ...defaults,
        allowedAutoModels: [...defaults.allowedAutoModels],
        expiringSoon: defaults.expiringSoon.map((entry) => ({ ...entry })),
    };
    if (isObject(raw)) {
        for (const key of WORKBUDDY_SOURCE_STATE_KEYS) {
            if (raw[key] !== undefined) {
                out[key] = raw[key];
            }
        }
    }
    out.edition = (0, types_1.normalizeWorkbuddyEdition)(out.edition ?? defaults.edition);
    if (Array.isArray(out.allowedAutoModels)) {
        out.allowedAutoModels = out.allowedAutoModels.filter((m) => typeof m === 'string');
    }
    else {
        out.allowedAutoModels = [...defaults.allowedAutoModels];
    }
    if (!Array.isArray(out.expiringSoon))
        out.expiringSoon = [];
    out.resetTimezone = (0, timezone_1.normalizeResetTimezone)(out.resetTimezone, sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL : timezone_1.DEFAULT_RESET_TIMEZONE_CN);
    const permissionMode = (0, cliSubagent_1.normalizeWorkbuddyPermissionMode)(out.permissionMode);
    if (permissionMode)
        out.permissionMode = permissionMode;
    else
        delete out.permissionMode;
    // Contract P0 v1 §R3.3: legacy hub-state.json has no `auth`; preserve
    // legacy loggedIn and leave auth unset so index/httpRoutes can reconcile
    // strict local auth and persist it.
    const isLegacyWithoutAuth = isObject(raw) && !Object.prototype.hasOwnProperty.call(raw, 'auth');
    if (isLegacyWithoutAuth) {
        delete out.auth;
        out.loggedIn = raw.loggedIn === true;
        return out;
    }
    out.auth = (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(out.auth);
    out.loggedIn = (0, workbuddyProfiles_1.isWorkbuddyAuthLoggedIn)(out.auth.state);
    return out;
}
function ensureWorkbuddySources(state) {
    const existingSources = state.workbuddySources;
    const cnSource = existingSources?.[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN] ?? state.workbuddy;
    const intlSource = existingSources?.[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL] ?? createDefaultWorkbuddySourceState(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL);
    if (cnSource !== state.workbuddy) {
        Object.assign(state.workbuddy, cnSource);
    }
    state.workbuddySources = {
        [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: state.workbuddy,
        [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: intlSource,
    };
    state.workbuddyActiveSource =
        (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(state.workbuddyActiveSource) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
    return state.workbuddySources;
}
/** Read per-source WorkBuddy state (legacy aliases and omitted ids resolve to CN). */
function getWorkbuddySourceState(state, sourceId) {
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
    if (canonical === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN) {
        return state.workbuddySources?.[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN] ?? state.workbuddy;
    }
    return (state.workbuddySources?.[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL] ??
        createDefaultWorkbuddySourceState(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL));
}
const WORKBUDDY_SOURCE_STATE_KEYS = [
    'enabled',
    'edition',
    'loggedIn',
    'auth',
    'selectedModel',
    'allowAutoModelSwitch',
    'autoSwitchScope',
    'allowedAutoModels',
    'maxTurns',
    'creditFuseLimit',
    'officialCredits',
    'activeTaskSpentCredits',
    'expiringSoon',
    'quotaSource',
    'lastSyncAt',
    'freeQuota',
    'credentialHealth',
    'resetTimezone',
    'permissionMode',
];
/** Migrate the persisted dual-source WorkBuddy slice onto a fresh HubState. */
function applyMigratedWorkbuddyState(state, raw) {
    const rawWorkbuddySources = isObject(raw.workbuddySources) ? raw.workbuddySources : undefined;
    const findRawWorkbuddySource = (sourceId) => {
        if (!rawWorkbuddySources)
            return undefined;
        for (const [key, value] of Object.entries(rawWorkbuddySources)) {
            if ((0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(key) === sourceId && value !== undefined)
                return value;
        }
        return undefined;
    };
    const legacyWorkbuddyPresent = isObject(raw.workbuddy);
    const legacyWorkbuddy = legacyWorkbuddyPresent
        ? raw.workbuddy
        : {};
    const explicitCn = findRawWorkbuddySource(workbuddyProfiles_1.WORKBUDDY_SOURCE_CN);
    const cnSeed = {
        ...legacyWorkbuddy,
        ...(isObject(explicitCn) ? explicitCn : {}),
    };
    // One-time legacy migration: pre-dual-source state persisted a single
    // `workbuddy` object that could be `enabled: false` even when logged in.
    if (legacyWorkbuddyPresent &&
        !isObject(explicitCn) &&
        legacyWorkbuddy.loggedIn === true &&
        cnSeed.enabled !== true) {
        cnSeed.enabled = true;
    }
    const cnState = sanitizeWorkbuddySourceState(cnSeed, createDefaultWorkbuddySourceState(workbuddyProfiles_1.WORKBUDDY_SOURCE_CN), workbuddyProfiles_1.WORKBUDDY_SOURCE_CN);
    const explicitIntl = findRawWorkbuddySource(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL);
    const intlState = sanitizeWorkbuddySourceState(isObject(explicitIntl) ? explicitIntl : undefined, createDefaultWorkbuddySourceState(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL), workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL);
    state.workbuddySources = {
        [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: cnState,
        [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: intlState,
    };
    // Legacy `workbuddy` mirrors CN for backward compatibility.
    state.workbuddy = cnState;
    state.workbuddyActiveSource =
        (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(raw.workbuddyActiveSource) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
}
/** Build the public snapshot for one WorkBuddy source without leaking credentials. */
function buildWorkbuddySourceSnapshotFor(input) {
    const { hubDir, state, sourceId, provider } = input;
    const sourceState = getWorkbuddySourceState(state, sourceId);
    const edition = (0, workbuddyProfiles_1.editionForSourceId)(sourceId);
    const resetTimezone = (0, timezone_1.normalizeResetTimezone)(sourceState.resetTimezone ?? provider?.resetTimezone, edition === 'intl' ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL : timezone_1.DEFAULT_RESET_TIMEZONE_CN);
    let safeConfig;
    if (provider) {
        const { apiKey: _apiKey, apiKeyEnc: _apiKeyEnc, ...rest } = provider;
        const cleaned = { ...rest };
        if (cleaned.api_key_ref?.startsWith('inline:'))
            delete cleaned.api_key_ref;
        safeConfig = cleaned;
    }
    return {
        providerId: sourceId,
        label: provider?.label ?? (0, workbuddyProfiles_1.labelForWorkbuddySource)(sourceId),
        edition,
        loggedIn: sourceState.loggedIn ?? false,
        profileDir: (0, workbuddyProfiles_1.getWorkbuddyProfileDir)(hubDir, sourceId),
        profileIsolated: true,
        resetTimezone,
        selectedModel: sourceState.selectedModel,
        ...(safeConfig ? { config: safeConfig } : {}),
        ...(sourceState.freeQuota ? { freeQuota: sourceState.freeQuota } : {}),
        ...(sourceState.credentialHealth ? { credentialHealth: sourceState.credentialHealth } : {}),
    };
}
/** Apply a validated WorkBuddy config patch onto the target source (in place). */
function applyWorkbuddyConfigPatch(state, patch, sourceIdOrOptions) {
    const sources = ensureWorkbuddySources(state);
    let selector;
    let patchSelectedSource = false;
    if (typeof sourceIdOrOptions === 'string') {
        selector = sourceIdOrOptions;
    }
    else if (isObject(sourceIdOrOptions)) {
        selector =
            sourceIdOrOptions.sourceId ??
                sourceIdOrOptions.providerId ??
                sourceIdOrOptions.source ??
                sourceIdOrOptions.edition;
    }
    if (selector === undefined) {
        const patchSelector = patch.sourceId ?? patch.providerId ?? patch.source;
        if (patchSelector !== undefined) {
            selector = patchSelector;
            patchSelectedSource = true;
        }
    }
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(selector) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
    const target = sources[canonical];
    const cleanPatch = {};
    for (const key of WORKBUDDY_SOURCE_STATE_KEYS) {
        const value = patch[key];
        if (value !== undefined) {
            cleanPatch[key] = value;
        }
    }
    if (cleanPatch.edition !== undefined) {
        cleanPatch.edition = (0, types_1.normalizeWorkbuddyEdition)(cleanPatch.edition);
    }
    if (cleanPatch.allowedAutoModels !== undefined) {
        cleanPatch.allowedAutoModels = Array.isArray(cleanPatch.allowedAutoModels)
            ? cleanPatch.allowedAutoModels.filter((m) => typeof m === 'string')
            : [];
    }
    if (cleanPatch.resetTimezone !== undefined) {
        cleanPatch.resetTimezone = (0, timezone_1.normalizeResetTimezone)(cleanPatch.resetTimezone, canonical === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL
            ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL
            : timezone_1.DEFAULT_RESET_TIMEZONE_CN);
    }
    if (cleanPatch.loggedIn === true && cleanPatch.enabled === undefined) {
        cleanPatch.enabled = true;
    }
    // Contract P0 v1 §R3.2 — auth is authoritative; loggedIn is always derived.
    const authPatched = cleanPatch.auth !== undefined;
    const loggedInPatched = cleanPatch.loggedIn !== undefined;
    delete cleanPatch.auth;
    delete cleanPatch.loggedIn;
    Object.assign(target, cleanPatch);
    if (authPatched) {
        target.auth = (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(patch.auth);
    }
    else if (loggedInPatched) {
        if (patch.loggedIn === true) {
            target.auth = { state: 'unverified_local', verifiedAt: null };
        }
        else {
            const existingState = (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(target.auth).state;
            if (existingState !== 'auth_expired' && existingState !== 'account_restricted') {
                target.auth = { state: 'disconnected', verifiedAt: null };
            }
            else {
                target.auth = (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(target.auth);
            }
        }
    }
    else if (target.auth !== undefined) {
        target.auth = (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(target.auth);
    }
    if (target.auth !== undefined) {
        target.loggedIn = (0, workbuddyProfiles_1.isWorkbuddyAuthLoggedIn)(target.auth.state);
    }
    if (canonical === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN) {
        if (state.workbuddy !== target) {
            Object.assign(state.workbuddy, target);
        }
        state.workbuddySources = {
            [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: state.workbuddy,
            [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: sources[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL],
        };
    }
    else {
        state.workbuddySources = {
            [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: state.workbuddy,
            [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: target,
        };
    }
    if (patchSelectedSource) {
        state.workbuddyActiveSource = canonical;
    }
    if (isObject(sourceIdOrOptions) && sourceIdOrOptions.setActive === true) {
        state.workbuddyActiveSource = canonical;
    }
}
//# sourceMappingURL=workbuddyState.js.map