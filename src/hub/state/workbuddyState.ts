/**
 * WorkBuddy dual-source state slice — workbuddySources / legacy workbuddy
 * normalization, migration and config-patch helpers.
 */
import type {
  HubState,
  ProviderConfig,
  WorkbuddySourceId,
  WorkbuddySourcePublicSnapshot,
  WorkbuddySourceState,
} from '../types';
import { normalizeWorkbuddyEdition } from '../types';
import {
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  editionForSourceId,
  getWorkbuddyProfileDir,
  isWorkbuddyAuthLoggedIn,
  labelForWorkbuddySource,
  normalizeWorkbuddyAuthInfo,
  normalizeWorkbuddySourceId,
} from '../workbuddyProfiles';
import {
  DEFAULT_RESET_TIMEZONE_CN,
  DEFAULT_RESET_TIMEZONE_INTL,
  normalizeResetTimezone,
} from '../timezone';
import { normalizeWorkbuddyPermissionMode } from '../drivers/cliSubagent';

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function createDefaultWorkbuddySourceState(sourceId: WorkbuddySourceId): WorkbuddySourceState {
  const isIntl = sourceId === WORKBUDDY_SOURCE_INTL;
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
    resetTimezone: isIntl ? DEFAULT_RESET_TIMEZONE_INTL : DEFAULT_RESET_TIMEZONE_CN,
  };
}

function sanitizeWorkbuddySourceState(
  raw: unknown,
  defaults: WorkbuddySourceState,
  sourceId: WorkbuddySourceId,
): WorkbuddySourceState {
  const out: WorkbuddySourceState = {
    ...defaults,
    allowedAutoModels: [...defaults.allowedAutoModels],
    expiringSoon: defaults.expiringSoon.map((entry) => ({ ...entry })),
  };
  if (isObject(raw)) {
    for (const key of WORKBUDDY_SOURCE_STATE_KEYS) {
      if (raw[key] !== undefined) {
        (out as unknown as Record<string, unknown>)[key] = raw[key];
      }
    }
  }
  out.edition = normalizeWorkbuddyEdition(out.edition ?? defaults.edition);
  if (Array.isArray(out.allowedAutoModels)) {
    out.allowedAutoModels = out.allowedAutoModels.filter((m): m is string => typeof m === 'string');
  } else {
    out.allowedAutoModels = [...defaults.allowedAutoModels];
  }
  if (!Array.isArray(out.expiringSoon)) out.expiringSoon = [];
  out.resetTimezone = normalizeResetTimezone(
    out.resetTimezone,
    sourceId === WORKBUDDY_SOURCE_INTL ? DEFAULT_RESET_TIMEZONE_INTL : DEFAULT_RESET_TIMEZONE_CN,
  );
  const permissionMode = normalizeWorkbuddyPermissionMode(out.permissionMode);
  if (permissionMode) out.permissionMode = permissionMode;
  else delete out.permissionMode;
  // Contract P0 v1 §R3.3: legacy hub-state.json has no `auth`; preserve
  // legacy loggedIn and leave auth unset so index/httpRoutes can reconcile
  // strict local auth and persist it.
  const isLegacyWithoutAuth =
    isObject(raw) && !Object.prototype.hasOwnProperty.call(raw, 'auth');
  if (isLegacyWithoutAuth) {
    delete out.auth;
    out.loggedIn = (raw as Record<string, unknown>).loggedIn === true;
    return out;
  }
  out.auth = normalizeWorkbuddyAuthInfo(out.auth);
  out.loggedIn = isWorkbuddyAuthLoggedIn(out.auth.state);
  return out;
}

export function ensureWorkbuddySources(
  state: HubState,
): Record<WorkbuddySourceId, WorkbuddySourceState> {
  const existingSources = state.workbuddySources;
  const cnSource = existingSources?.[WORKBUDDY_SOURCE_CN] ?? state.workbuddy;
  const intlSource =
    existingSources?.[WORKBUDDY_SOURCE_INTL] ?? createDefaultWorkbuddySourceState(WORKBUDDY_SOURCE_INTL);
  if (cnSource !== state.workbuddy) {
    Object.assign(state.workbuddy, cnSource);
  }
  state.workbuddySources = {
    [WORKBUDDY_SOURCE_CN]: state.workbuddy,
    [WORKBUDDY_SOURCE_INTL]: intlSource,
  };
  state.workbuddyActiveSource =
    normalizeWorkbuddySourceId(state.workbuddyActiveSource) ?? WORKBUDDY_SOURCE_CN;
  return state.workbuddySources;
}

/** Read per-source WorkBuddy state (legacy aliases and omitted ids resolve to CN). */
export function getWorkbuddySourceState(
  state: HubState,
  sourceId?: WorkbuddySourceId | string | null,
): WorkbuddySourceState {
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? WORKBUDDY_SOURCE_CN;
  if (canonical === WORKBUDDY_SOURCE_CN) {
    return state.workbuddySources?.[WORKBUDDY_SOURCE_CN] ?? state.workbuddy;
  }
  return (
    state.workbuddySources?.[WORKBUDDY_SOURCE_INTL] ??
    createDefaultWorkbuddySourceState(WORKBUDDY_SOURCE_INTL)
  );
}

const WORKBUDDY_SOURCE_STATE_KEYS: ReadonlyArray<keyof WorkbuddySourceState> = [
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
export function applyMigratedWorkbuddyState(state: HubState, raw: Record<string, unknown>): void {
  const rawWorkbuddySources = isObject(raw.workbuddySources) ? raw.workbuddySources : undefined;
  const findRawWorkbuddySource = (sourceId: WorkbuddySourceId): unknown => {
    if (!rawWorkbuddySources) return undefined;
    for (const [key, value] of Object.entries(rawWorkbuddySources)) {
      if (normalizeWorkbuddySourceId(key) === sourceId && value !== undefined) return value;
    }
    return undefined;
  };
  const legacyWorkbuddyPresent = isObject(raw.workbuddy);
  const legacyWorkbuddy = legacyWorkbuddyPresent
    ? (raw.workbuddy as Record<string, unknown>)
    : {};
  const explicitCn = findRawWorkbuddySource(WORKBUDDY_SOURCE_CN);
  const cnSeed: Record<string, unknown> = {
    ...legacyWorkbuddy,
    ...(isObject(explicitCn) ? explicitCn : {}),
  };
  // One-time legacy migration: pre-dual-source state persisted a single
  // `workbuddy` object that could be `enabled: false` even when logged in.
  if (
    legacyWorkbuddyPresent &&
    !isObject(explicitCn) &&
    legacyWorkbuddy.loggedIn === true &&
    cnSeed.enabled !== true
  ) {
    cnSeed.enabled = true;
  }
  const cnState = sanitizeWorkbuddySourceState(
    cnSeed,
    createDefaultWorkbuddySourceState(WORKBUDDY_SOURCE_CN),
    WORKBUDDY_SOURCE_CN,
  );
  const explicitIntl = findRawWorkbuddySource(WORKBUDDY_SOURCE_INTL);
  const intlState = sanitizeWorkbuddySourceState(
    isObject(explicitIntl) ? explicitIntl : undefined,
    createDefaultWorkbuddySourceState(WORKBUDDY_SOURCE_INTL),
    WORKBUDDY_SOURCE_INTL,
  );
  state.workbuddySources = {
    [WORKBUDDY_SOURCE_CN]: cnState,
    [WORKBUDDY_SOURCE_INTL]: intlState,
  };
  // Legacy `workbuddy` mirrors CN for backward compatibility.
  state.workbuddy = cnState;
  state.workbuddyActiveSource =
    normalizeWorkbuddySourceId(raw.workbuddyActiveSource) ?? WORKBUDDY_SOURCE_CN;
}

/** Build the public snapshot for one WorkBuddy source without leaking credentials. */
export function buildWorkbuddySourceSnapshotFor(input: {
  hubDir: string;
  state: HubState;
  sourceId: WorkbuddySourceId;
  provider?: ProviderConfig;
}): WorkbuddySourcePublicSnapshot {
  const { hubDir, state, sourceId, provider } = input;
  const sourceState = getWorkbuddySourceState(state, sourceId);
  const edition = editionForSourceId(sourceId);
  const resetTimezone = normalizeResetTimezone(
    sourceState.resetTimezone ?? provider?.resetTimezone,
    edition === 'intl' ? DEFAULT_RESET_TIMEZONE_INTL : DEFAULT_RESET_TIMEZONE_CN,
  );
  let safeConfig: ProviderConfig | undefined;
  if (provider) {
    const { apiKey: _apiKey, apiKeyEnc: _apiKeyEnc, ...rest } = provider;
    const cleaned: ProviderConfig = { ...rest };
    if (cleaned.api_key_ref?.startsWith('inline:')) delete cleaned.api_key_ref;
    safeConfig = cleaned;
  }
  return {
    providerId: sourceId,
    label: provider?.label ?? labelForWorkbuddySource(sourceId),
    edition,
    loggedIn: sourceState.loggedIn ?? false,
    profileDir: getWorkbuddyProfileDir(hubDir, sourceId),
    profileIsolated: true,
    resetTimezone,
    selectedModel: sourceState.selectedModel,
    ...(safeConfig ? { config: safeConfig } : {}),
    ...(sourceState.freeQuota ? { freeQuota: sourceState.freeQuota } : {}),
    ...(sourceState.credentialHealth ? { credentialHealth: sourceState.credentialHealth } : {}),
  };
}

/** Apply a validated WorkBuddy config patch onto the target source (in place). */
export function applyWorkbuddyConfigPatch(
  state: HubState,
  patch: Partial<WorkbuddySourceState> & { sourceId?: string; providerId?: string; source?: string },
  sourceIdOrOptions?:
    | string
    | { sourceId?: string; providerId?: string; source?: string; edition?: string; setActive?: boolean },
): void {
  const sources = ensureWorkbuddySources(state);
  let selector: unknown;
  let patchSelectedSource = false;
  if (typeof sourceIdOrOptions === 'string') {
    selector = sourceIdOrOptions;
  } else if (isObject(sourceIdOrOptions)) {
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
  const canonical = normalizeWorkbuddySourceId(selector) ?? WORKBUDDY_SOURCE_CN;
  const target = sources[canonical];
  const cleanPatch: Partial<WorkbuddySourceState> = {};
  for (const key of WORKBUDDY_SOURCE_STATE_KEYS) {
    const value = (patch as Record<string, unknown>)[key];
    if (value !== undefined) {
      (cleanPatch as Record<string, unknown>)[key] = value;
    }
  }
  if (cleanPatch.edition !== undefined) {
    cleanPatch.edition = normalizeWorkbuddyEdition(cleanPatch.edition);
  }
  if (cleanPatch.allowedAutoModels !== undefined) {
    cleanPatch.allowedAutoModels = Array.isArray(cleanPatch.allowedAutoModels)
      ? cleanPatch.allowedAutoModels.filter((m): m is string => typeof m === 'string')
      : [];
  }
  if (cleanPatch.resetTimezone !== undefined) {
    cleanPatch.resetTimezone = normalizeResetTimezone(
      cleanPatch.resetTimezone,
      canonical === WORKBUDDY_SOURCE_INTL
        ? DEFAULT_RESET_TIMEZONE_INTL
        : DEFAULT_RESET_TIMEZONE_CN,
    );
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
    target.auth = normalizeWorkbuddyAuthInfo(patch.auth);
  } else if (loggedInPatched) {
    if (patch.loggedIn === true) {
      target.auth = { state: 'unverified_local', verifiedAt: null };
    } else {
      const existingState = normalizeWorkbuddyAuthInfo(target.auth).state;
      if (existingState !== 'auth_expired' && existingState !== 'account_restricted') {
        target.auth = { state: 'disconnected', verifiedAt: null };
      } else {
        target.auth = normalizeWorkbuddyAuthInfo(target.auth);
      }
    }
  } else if (target.auth !== undefined) {
    target.auth = normalizeWorkbuddyAuthInfo(target.auth);
  }
  if (target.auth !== undefined) {
    target.loggedIn = isWorkbuddyAuthLoggedIn(target.auth.state);
  }
  if (canonical === WORKBUDDY_SOURCE_CN) {
    if (state.workbuddy !== target) {
      Object.assign(state.workbuddy, target);
    }
    state.workbuddySources = {
      [WORKBUDDY_SOURCE_CN]: state.workbuddy,
      [WORKBUDDY_SOURCE_INTL]: sources[WORKBUDDY_SOURCE_INTL],
    };
  } else {
    state.workbuddySources = {
      [WORKBUDDY_SOURCE_CN]: state.workbuddy,
      [WORKBUDDY_SOURCE_INTL]: target,
    };
  }
  if (patchSelectedSource) {
    state.workbuddyActiveSource = canonical;
  }
  if (isObject(sourceIdOrOptions) && sourceIdOrOptions.setActive === true) {
    state.workbuddyActiveSource = canonical;
  }
}
