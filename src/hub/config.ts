/**
 * Hub configuration: default providers/tiers, loading, API-key resolution,
 * visible-provider projection, and debounced file watching (Contract v1 §3, v2 §4).
 */
import * as crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  isThinkingLevel,
  type ApiFormat,
  type PriceCurrency,
  type PriceSource,
  type ProviderApiKeySlot,
  type ProviderApiKeySlotPublic,
  type ProviderCategory,
  type ProviderConfig,
  type ProviderModelSpec,
  type ProvidersConfigFile,
  type ProviderSource,
  type ThinkingLevel,
  type ThinkingMapping,
  type TierConfig,
  type TiersConfigFile,
  type VisibleProviderSummary,
} from './types';

import {
  DEFAULT_CONTEXT_COMPACTION_CONFIG,
  createDefaultCompactionConfig,
  normalizeCompactionConfig,
  type ContextCompactionConfig,
} from './contextCompactor';
import {
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  editionForSourceId,
  normalizeWorkbuddySourceId,
} from './workbuddyProfiles';
import {
  migrateLegacyProviderEntry,
  migrateLegacyProvidersConfig,
} from './legacyModelMigration';
import {
  buildQoderTraeCliProbeEnv,
  qoderTraeFamilyOf,
  resolveQoderTraeCliBinary,
  type QoderTraeFamily,
} from './drivers/qoderTraeCli';
import {
  DEFAULT_RESET_TIMEZONE_CN,
  DEFAULT_RESET_TIMEZONE_INTL,
  normalizeResetTimezone,
} from './timezone';
export { createDefaultCompactionConfig, normalizeCompactionConfig } from './contextCompactor';

export interface CustomModelLike {
  name: string;
  provider?: string;
  apiUrl?: string;
  apiKey?: string;
  enabled?: boolean;
}

export interface ResolveDeps {
  env?: NodeJS.ProcessEnv;
  loadCustomModels?: () => CustomModelLike[];
  /** Managed-account CLI env resolution (profile-aware TRAE_HOME/QODER_CONFIG_DIR). */
  resolveAccountCliEnv?: (providerId: string, accountKey?: string) => {
    configDir?: string;
    traeHome?: string;
    hasProfileAuth?: boolean;
    accountKey?: string;
  };
  /** Testable binary availability seam; defaults to real CLI lookup. */
  resolveCliBinary?: (family: QoderTraeFamily, env: NodeJS.ProcessEnv) => { available: boolean };
  /** Optional real login-state check for Qoder/Trae CLI providers (returns false when not logged in). */
  isCliLoggedIn?: (providerId: string) => boolean;
}

function cliProviderConfigured(providerId: string, deps: ResolveDeps & { cliReady?: boolean }): boolean {
  const family = qoderTraeFamilyOf(providerId);
  if (!family) return deps.cliReady === true;
  const baseEnv = deps.env ?? process.env;
  const env = deps.resolveAccountCliEnv
    ? buildQoderTraeCliProbeEnv(
        family,
        providerId,
        { resolveAccountCliEnv: deps.resolveAccountCliEnv },
        baseEnv,
      )
    : baseEnv;
  try {
    const binAvailable = deps.resolveCliBinary
      ? Boolean(deps.resolveCliBinary(family, env).available)
      : resolveQoderTraeCliBinary(family, env).available;
    if (!binAvailable) return false;
    if (typeof deps.isCliLoggedIn === 'function') {
      const profileAuthed = deps.resolveAccountCliEnv?.(providerId)?.hasProfileAuth === true;
      return profileAuthed || deps.isCliLoggedIn(providerId) === true;
    }
    return true;
  } catch {
    return false;
  }
}

export interface UpdateProviderConfigInput {
  apiKey?: string;
  /** Replace the multi-API key slot list. */
  apiKeys?: ProviderApiKeySlot[];
  /** Add a new API key slot to the provider's key pool. */
  addApiKey?: { id?: string; label?: string; apiKey: string; enabled?: boolean };
  /** Remove an API key slot by its slot id. */
  removeApiKeyId?: string;
  /** Toggle an API key slot enabled/disabled without deleting it. */
  setApiKeyEnabled?: { id: string; enabled: boolean };
  /** Rename an imported API key slot (including legacy primary key `default`). */
  renameApiKey?: { id: string; label: string };
  baseUrl?: string;
  /** REQ-017 §3.4 — API format; additive, defaults to preserved value. */
  apiFormat?: ApiFormat;
  /** REQ-017 §3.4 — fetched model list; overrides a single default model. */
  models?: ProviderModelSpec[];
  mergeMode?: 'replace' | 'merge_preserve_manual';
  /** REQ-017 §4.2 — pricing patch applied to the first model (or all when no models). */
  pricing?: Partial<ProviderModelSpec>;
  /** Default thinking level saved in providers.json (null clears it). */
  thinkingLevel?: ThinkingLevel | null;
  /** Custom thinking_mapping saved in providers.json (null clears it). */
  thinkingMapping?: ThinkingMapping | null;
  /** User-declared real billing profile saved in providers.json (null clears it). */
  billing?: import('./types').ProviderBillingProfile | null;
}

export interface AddProviderInput {
  id?: string;
  label: string;
  kind: 'api' | 'local' | 'ide';
  baseUrl?: string;
  /** REQ-056 — IDE worker adapter type (defaults to `trae` for `kind: 'ide'`). */
  ideType?: string;
  apiKey?: string;
  defaultModel?: string;
  /** REQ-017 §3.4 — no longer hardcoded to `openai`. */
  apiFormat?: ApiFormat;
  /** REQ-017 §3.4 — when non-empty, replaces the single default model. */
  models?: ProviderModelSpec[];
  /** REQ-017 §4.2 — pricing patch applied to the default / first model. */
  pricing?: Partial<ProviderModelSpec>;
}

export class HubConfigError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'HubConfigError';
    this.code = code;
    this.status = status;
  }
}

// ───────────────────────────── DPAPI / safeStorage ─────────────────────────────

export interface DpapiSafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

let safeStorageProvider: DpapiSafeStorageLike | null = null;

/** Override the Electron safeStorage adapter for headless tests (pass null to restore auto-detection). */
export function setSafeStorageProvider(provider: DpapiSafeStorageLike | null): void {
  safeStorageProvider = provider;
}

function getSafeStorage(): DpapiSafeStorageLike | undefined {
  if (safeStorageProvider) return safeStorageProvider;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = require('electron') as { safeStorage?: DpapiSafeStorageLike };
    const safeStorage = electron?.safeStorage;
    if (
      safeStorage &&
      typeof safeStorage.isEncryptionAvailable === 'function' &&
      typeof safeStorage.encryptString === 'function' &&
      typeof safeStorage.decryptString === 'function'
    ) {
      return safeStorage;
    }
  } catch {
    /* headless/non-Electron runtime */
  }
  return undefined;
}

/** True when Electron's OS-backed safeStorage (Windows DPAPI) is usable. */
export function isSafeStorageAvailable(): boolean {
  const safeStorage = getSafeStorage();
  if (!safeStorage) return false;
  try {
    return Boolean(safeStorage.isEncryptionAvailable());
  } catch {
    return false;
  }
}

/** Encrypt an API key into the persisted `apiKeyEnc` format (`dpapi:<base64>`). */
export function encryptApiKey(plainText: string): string | undefined {
  const trimmed = typeof plainText === 'string' ? plainText.trim() : '';
  if (!trimmed || trimmed === 'none') return undefined;
  const safeStorage = getSafeStorage();
  if (!safeStorage) return undefined;
  try {
    if (!safeStorage.isEncryptionAvailable()) return undefined;
    const encrypted = safeStorage.encryptString(trimmed);
    if (!encrypted || encrypted.length === 0) return undefined;
    return `dpapi:${Buffer.from(encrypted).toString('base64')}`;
  } catch {
    return undefined;
  }
}

/**
 * Headless Windows OS decryption hooks. Production uses PowerShell ProtectedData
 * (CurrentUser); tests inject a deterministic unprotect function so no real
 * PowerShell or live key material is ever touched.
 */
export interface OsDpapiHooks {
  /** Raw DPAPI unprotect for the CurrentUser scope; undefined on failure. */
  unprotect?: (blob: Buffer) => Buffer | undefined;
}

let osDpapiHooks: OsDpapiHooks = {};
const osMasterKeyCache = new Map<string, { signature: string; key: Buffer }>();
const osDpapiFailureCache = new Map<string, number>();
const OS_DPAPI_FAILURE_TTL_MS = 120_000;

/** Inject a headless OS DPAPI decrypt seam (null restores the default PowerShell path). */
export function setOsDpapiHooks(hooks: OsDpapiHooks | null): void {
  osDpapiHooks = hooks ?? {};
  osMasterKeyCache.clear();
  osDpapiFailureCache.clear();
}

const DPAPI_BLOB_MAGIC = Buffer.from([0x01, 0x00, 0x00, 0x00]);

function unprotectDpapiRaw(blob: Buffer): Buffer | undefined {
  if (osDpapiHooks.unprotect) {
    try {
      const result = osDpapiHooks.unprotect(blob);
      return Buffer.isBuffer(result) && result.length ? result : undefined;
    } catch {
      return undefined;
    }
  }
  // Only the real Windows OS path may invoke PowerShell; never run it in Vitest.
  if (process.platform !== 'win32' || process.env.VITEST === 'true') return undefined;
  const failureKey = crypto.createHash('sha256').update(blob).digest('hex');
  const retryAfterMs = osDpapiFailureCache.get(failureKey);
  if (retryAfterMs !== undefined) {
    if (Date.now() < retryAfterMs) return undefined;
    osDpapiFailureCache.delete(failureKey);
  }
  const rememberFailure = (): undefined => {
    if (osDpapiFailureCache.size >= 64) {
      const oldest = osDpapiFailureCache.keys().next().value;
      if (typeof oldest === 'string') osDpapiFailureCache.delete(oldest);
    }
    osDpapiFailureCache.set(failureKey, Date.now() + OS_DPAPI_FAILURE_TTL_MS);
    return undefined;
  };
  try {
    // stdin protocol: Node writes base64 text; Windows PowerShell's
    // [Console]::In has no ReadAllBytes(), so decode the text inside PowerShell.
    const script = [
      "Add-Type -AssemblyName System.Security",
      "$ErrorActionPreference='Stop'",
      '$b=[Convert]::FromBase64String(([Console]::In.ReadToEnd()).Trim())',
      '$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
      '[Console]::Out.Write([Convert]::ToBase64String($p))',
    ].join('; ');
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      input: `${blob.toString('base64')}\n`,
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    if (res.error || res.status !== 0 || typeof res.stdout !== 'string') return rememberFailure();
    const encoded = res.stdout.trim();
    if (!encoded) return rememberFailure();
    const decoded = Buffer.from(encoded, 'base64');
    if (!decoded.length) return rememberFailure();
    osDpapiFailureCache.delete(failureKey);
    return decoded;
  } catch {
    return rememberFailure();
  }
}

function localStateCandidates(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  const add = (candidate: string | undefined) => {
    if (candidate && candidate.trim() && !out.includes(candidate)) out.push(candidate);
  };
  add(env.AGY_LOCAL_STATE_PATH);
  const appData = env.APPDATA?.trim();
  if (appData) {
    add(path.join(appData, 'Antigravity', 'Local State'));
  }
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) {
    add(path.join(localAppData, 'Antigravity', 'Local State'));
  }
  return out;
}

/** Resolve the 32-byte OSCrypt master key from Antigravity Local State, cached by path+mtime. */
function loadOsMasterKey(env: NodeJS.ProcessEnv): Buffer | undefined {
  for (const candidate of localStateCandidates(env)) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(candidate);
    } catch {
      continue;
    }
    const signature = `${stat.mtimeMs}:${stat.size}`;
    const cached = osMasterKeyCache.get(candidate);
    if (cached && cached.signature === signature) return cached.key;
    let encryptedKey: unknown;
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as Record<string, unknown>;
      encryptedKey = (parsed.os_crypt as Record<string, unknown> | undefined)?.encrypted_key;
    } catch {
      continue;
    }
    if (typeof encryptedKey !== 'string') continue;
    const wrapped = Buffer.from(encryptedKey, 'base64');
    if (wrapped.length <= 5 || wrapped.subarray(0, 5).toString('ascii') !== 'DPAPI') continue;
    const masterKey = unprotectDpapiRaw(wrapped.subarray(5));
    if (!masterKey || masterKey.length !== 32) continue;
    osMasterKeyCache.set(candidate, { signature, key: masterKey });
    return masterKey;
  }
  return undefined;
}

function decryptWithWindowsOs(payload: Buffer, env: NodeJS.ProcessEnv): string | undefined {
  if (payload.length >= 31 && payload.subarray(0, 3).toString('ascii') === 'v10') {
    const masterKey = loadOsMasterKey(env);
    if (!masterKey) return undefined;
    try {
      const nonce = payload.subarray(3, 15);
      const tag = payload.subarray(payload.length - 16);
      const ciphertext = payload.subarray(15, payload.length - 16);
      const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, nonce);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      return plain || undefined;
    } catch {
      return undefined;
    }
  }
  if (payload.subarray(0, 4).equals(DPAPI_BLOB_MAGIC)) {
    const plain = unprotectDpapiRaw(payload)?.toString('utf8');
    return plain || undefined;
  }
  return undefined;
}

/** Decrypt a persisted `apiKeyEnc` value (`dpapi:<base64>`) via OS safeStorage or headless DPAPI. */
export function decryptApiKey(encryptedValue: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (typeof encryptedValue !== 'string' || !encryptedValue.startsWith('dpapi:')) return undefined;
  const rawBase64 = encryptedValue.slice('dpapi:'.length);
  let payload: Buffer;
  try {
    payload = Buffer.from(rawBase64, 'base64');
    if (!payload.length) return undefined;
  } catch {
    return undefined;
  }
  const safeStorage = getSafeStorage();
  if (safeStorage) {
    try {
      if (safeStorage.isEncryptionAvailable()) {
        const plain = safeStorage.decryptString(payload);
        if (typeof plain === 'string' && plain) return plain;
      }
    } catch {
      /* fall through to headless OS decryption */
    }
  }
  try {
    return decryptWithWindowsOs(payload, env);
  } catch {
    return undefined;
  }
}

// ───────────────────────────── Defaults ─────────────────────────────

function model(
  id: string,
  context_window: number,
  extra: Partial<ProviderModelSpec> = {},
): ProviderModelSpec {
  return { id, context_window, ...extra };
}

const OPENAI: ApiFormat = 'openai';

function defaultWorkbuddyModels(): ProviderModelSpec[] {
  return [
    model('workbuddy-default', 200000),
    model('workbuddy-fast', 128000),
    model('workbuddy-deep', 200000),
  ];
}

function defaultQoderModels(): ProviderModelSpec[] {
  return [model('qoder-default', 200000), model('auto', 200000)];
}

function defaultTraeModels(): ProviderModelSpec[] {
  return [model('trae-default', 200000), model('auto', 200000)];
}

export function createDefaultProvidersConfig(): ProvidersConfigFile {
  const providers: ProviderConfig[] = [
    {
      id: WORKBUDDY_SOURCE_CN,
      label: 'WorkBuddy CN',
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
      cli_command: 'workbuddy',
      workbuddySource: 'cn',
      resetTimezone: DEFAULT_RESET_TIMEZONE_CN,
      models: defaultWorkbuddyModels(),
    },
    {
      id: WORKBUDDY_SOURCE_INTL,
      label: 'WorkBuddy INTL',
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
      cli_command: 'workbuddy',
      workbuddySource: 'intl',
      resetTimezone: DEFAULT_RESET_TIMEZONE_INTL,
      models: defaultWorkbuddyModels(),
    },
    {
      id: 'qoder-cn',
      label: 'Qoder CN',
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
      cli_command: 'qodercli',
      resetTimezone: DEFAULT_RESET_TIMEZONE_CN,
      models: defaultQoderModels(),
    },
    {
      id: 'qoder-global',
      label: 'Qoder Global',
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
      cli_command: 'qodercli',
      resetTimezone: DEFAULT_RESET_TIMEZONE_INTL,
      models: defaultQoderModels(),
    },
    {
      id: 'trae-cn',
      label: 'Trae CN',
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
      cli_command: 'trae-cli',
      resetTimezone: DEFAULT_RESET_TIMEZONE_CN,
      models: defaultTraeModels(),
    },
    {
      id: 'trae-global',
      label: 'Trae Global',
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
      cli_command: 'trae-cli',
      resetTimezone: DEFAULT_RESET_TIMEZONE_INTL,
      models: defaultTraeModels(),
    },
    {
      id: 'deepseek',
      label: 'DeepSeek',
      driver: 'api_agent',
      quota_driver: 'balance_api',
      api_format: OPENAI,
      base_url: 'https://api.deepseek.com',
      api_key_ref: 'custom_model:auto:deepseek',
      thinking_mapping: { kind: 'field', field: 'reasoning_effort', map: { off: 'none', low: 'low', medium: 'medium', high: 'high' } },
      models: [
        model('deepseek-chat', 65536, { price_per_1m_in: 0.27, price_per_1m_out: 1.1 }),
        model('deepseek-reasoner', 65536, { price_per_1m_in: 0.55, price_per_1m_out: 2.19 }),
      ],
    },
    {
      id: 'openrouter_free',
      label: 'OpenRouter (Free)',
      driver: 'api_agent',
      quota_driver: 'rate_limit',
      api_format: OPENAI,
      base_url: 'https://openrouter.ai/api/v1',
      api_key_ref: 'env:OPENROUTER_API_KEY',
      dynamic_models: true,
      models: [
        model('qwen/qwen-2.5-72b-instruct:free', 32768, { is_free: true }),
      ],
    },
    {
      id: 'google_gemini',
      label: 'Google Gemini',
      driver: 'api_agent',
      quota_driver: 'rate_limit',
      api_format: 'google',
      base_url: 'https://generativelanguage.googleapis.com',
      api_key_ref: 'env:GEMINI_API_KEY',
      thinking_mapping: {
        kind: 'field',
        field: 'thinkingConfig.thinkingBudget',
        map: { off: 0, low: 1024, medium: 4096, high: 8192 },
      },
      models: [
        model('gemini-3.5-flash-lite', 1048576, { price_per_1m_in: 0.3, price_per_1m_out: 2.5 }),
        model('gemini-2.5-pro', 1048576, { price_per_1m_in: 1.25, price_per_1m_out: 10 }),
      ],
    },
    {
      id: 'zhipu',
      label: 'Zhipu GLM',
      driver: 'api_agent',
      quota_driver: 'balance_api',
      api_format: OPENAI,
      base_url: 'https://open.bigmodel.cn/api/paas/v4',
      api_key_ref: 'env:ZHIPU_API_KEY',
      models: [
        model('glm-4.5', 131072, { price_per_1m_in: 0.6, price_per_1m_out: 2.2 }),
        model('glm-4.5-air', 131072, { price_per_1m_in: 0.2, price_per_1m_out: 1.1 }),
      ],
    },
    {
      id: 'dashscope',
      label: 'DashScope (Qwen)',
      driver: 'api_agent',
      quota_driver: 'balance_api',
      api_format: OPENAI,
      base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      api_key_ref: 'env:DASHSCOPE_API_KEY',
      models: [
        model('qwen3-coder-plus', 262144, { price_per_1m_in: 0.5, price_per_1m_out: 2 }),
        model('qwen3-max', 131072, { price_per_1m_in: 1.2, price_per_1m_out: 6 }),
      ],
    },
    {
      id: 'minimax',
      label: 'MiniMax',
      driver: 'api_agent',
      quota_driver: 'balance_api',
      api_format: OPENAI,
      base_url: 'https://api.minimax.chat/v1',
      api_key_ref: 'env:MINIMAX_API_KEY',
      models: [
        model('MiniMax-M2', 204800, { price_per_1m_in: 0.3, price_per_1m_out: 1.2 }),
        model('MiniMax-Text-01', 1000000, { price_per_1m_in: 0.2, price_per_1m_out: 1.1 }),
      ],
    },
    {
      id: 'agy_official',
      label: 'Agy Official',
      category: 'native',
      driver: 'agy_official_native',
      quota_driver: 'agy_official_ledger',
      dynamic_models: true,
      enabled: false,
      escalation_only: true,
      models: [],
    },
  ];
  return { version: 1, providers };
}

// Default tier chains place the dual WorkBuddy sources first (CN before INTL),
// followed by the other free / cheap providers.
const LEGACY_FREE_FIRST_CHAIN = ['openrouter_free', 'google_gemini', 'deepseek'];
const LEGACY_CHEAP_WORKHORSE_CHAIN = ['deepseek', 'zhipu', 'dashscope', 'minimax'];
const PREVIOUS_MERGED_FREE_FIRST_CHAIN = ['openrouter_free', 'ollama', 'workbuddy:free', 'google_gemini', 'deepseek'];
const PREVIOUS_MERGED_CHEAP_WORKHORSE_CHAIN = ['deepseek', 'workbuddy:lowcost', 'zhipu', 'dashscope', 'minimax'];
const PREVIOUS_SPLIT_FREE_FIRST_CHAIN = ['openrouter_free', 'ollama', 'workbuddy-cn:free', 'workbuddy-intl:free', 'google_gemini', 'deepseek'];
const PREVIOUS_SPLIT_CHEAP_WORKHORSE_CHAIN = ['deepseek', 'workbuddy-cn:lowcost', 'workbuddy-intl:lowcost', 'zhipu', 'dashscope', 'minimax'];
const MERGED_FREE_FIRST_CHAIN = ['workbuddy-cn:free', 'workbuddy-intl:free', 'ollama', 'openrouter_free', 'google_gemini', 'deepseek'];
const MERGED_CHEAP_WORKHORSE_CHAIN = ['workbuddy-cn:lowcost', 'workbuddy-intl:lowcost', 'deepseek', 'zhipu', 'dashscope', 'minimax'];

export function createDefaultTiersConfig(): TiersConfigFile {
  const tiers: Record<string, TierConfig> = {
    free_first: {
      label: 'Free First',
      chain: [...MERGED_FREE_FIRST_CHAIN],
      fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
    },
    cheap_workhorse: {
      label: 'Workhorse',
      chain: [...MERGED_CHEAP_WORKHORSE_CHAIN],
      fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
    },
  };
  return { version: 1, tiers };
}

// ───────────────────────────── Load / ensure ─────────────────────────────

function writeJsonIfMissing(file: string, value: unknown): void {
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

export function ensureHubConfigFiles(hubDir: string): { providersPath: string; tiersPath: string } {
  const providersPath = path.join(hubDir, 'providers.json');
  const tiersPath = path.join(hubDir, 'tiers.json');
  fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
  writeJsonIfMissing(providersPath, createDefaultProvidersConfig());
  writeJsonIfMissing(tiersPath, createDefaultTiersConfig());
  return { providersPath, tiersPath };
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

// ───────────────────────────── REQ-017 §4.2 helpers ─────────────────────────────

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isApiFormat(value: unknown): value is ApiFormat {
  return (
    value === 'openai' ||
    value === 'anthropic' ||
    value === 'google' ||
    value === 'ollama' ||
    value === 'auto'
  );
}

/** Extract + validate all pricing metadata (canonical USD/1M + optional display fields). */
function priceFieldsFrom(src: Record<string, unknown>): Partial<ProviderModelSpec> {
  const out: Partial<ProviderModelSpec> = {};
  const nonNeg = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
  if (typeof src.is_free === 'boolean') out.is_free = src.is_free;
  const priceIn = nonNeg(src.price_per_1m_in);
  if (priceIn !== undefined) out.price_per_1m_in = priceIn;
  const priceOut = nonNeg(src.price_per_1m_out);
  if (priceOut !== undefined) out.price_per_1m_out = priceOut;
  const cacheRead = nonNeg(src.price_per_1m_cache_read);
  if (cacheRead !== undefined) out.price_per_1m_cache_read = cacheRead;
  if (src.price_currency === 'USD' || src.price_currency === 'CNY') out.price_currency = src.price_currency;
  const rawIn = nonNeg(src.price_raw_in);
  if (rawIn !== undefined) out.price_raw_in = rawIn;
  const rawOut = nonNeg(src.price_raw_out);
  if (rawOut !== undefined) out.price_raw_out = rawOut;
  if (
    src.price_source === 'manual' ||
    src.price_source === 'provider_api' ||
    src.price_source === 'models_dev' ||
    src.price_source === 'official_web' ||
    src.price_source === 'builtin'
  ) {
    out.price_source = src.price_source;
  }
  if (typeof src.price_source_url === 'string' && isHttpUrl(src.price_source_url)) {
    out.price_source_url = src.price_source_url.trim();
  }
  if (typeof src.price_updated_at === 'string' && src.price_updated_at.trim()) {
    out.price_updated_at = src.price_updated_at.trim();
  }
  if (
    src.user_billing_tag === 'free_verified' ||
    src.user_billing_tag === 'paid_subscription' ||
    src.user_billing_tag === 'paid_payg' ||
    src.user_billing_tag === 'unknown'
  ) {
    out.user_billing_tag = src.user_billing_tag;
  }
  return out;
}

function normalizeModelSpec(m: Record<string, unknown>): ProviderModelSpec {
  const out: ProviderModelSpec = {
    id: String(m.id),
    context_window:
      typeof m.context_window === 'number' && m.context_window > 0 ? m.context_window : 32768,
    ...priceFieldsFrom(m),
  };
  if (typeof m.available === 'boolean') out.available = m.available;
  if (typeof m.unavailableReason === 'string' && m.unavailableReason.trim()) {
    out.unavailableReason = m.unavailableReason.trim().slice(0, 120);
  }
  return out;
}

/** REQ-017 §4.2 — apply a validated pricing patch to the first model. */
function applyPricingPatch(
  models: ProviderModelSpec[],
  patch?: Partial<ProviderModelSpec>,
): ProviderModelSpec[] {
  if (!patch || typeof patch !== 'object' || !models.length) return models;
  const clean = priceFieldsFrom(patch as unknown as Record<string, unknown>);
  if (!Object.keys(clean).length) return models;
  return models.map((m, index) => (index === 0 ? { ...m, ...clean } : m));
}

/** REQ-017 §3.4 — merge discovered models while preserving manual price overrides. */
function mergeProviderModels(
  existing: ProviderModelSpec[],
  incoming: ProviderModelSpec[],
  mode: 'replace' | 'merge_preserve_manual',
): ProviderModelSpec[] {
  if (mode === 'replace' || !existing.length) return incoming;
  const byId = new Map<string, ProviderModelSpec>();
  for (const m of existing) byId.set(m.id, m);
  for (const m of incoming) {
    const prev = byId.get(m.id);
    if (!prev) {
      byId.set(m.id, m);
      continue;
    }
    let merged = m;
    if (prev.price_source === 'manual') {
      const preserved: Record<string, unknown> = {};
      for (const key of Object.keys(prev) as Array<keyof ProviderModelSpec>) {
        if (key.startsWith('price_') || key === 'is_free') {
          const value = prev[key];
          if (value !== undefined) preserved[key] = value;
        }
      }
      merged = { ...m, ...preserved } as ProviderModelSpec;
    }
    byId.set(m.id, merged);
  }
  return [...byId.values()];
}

function normalizeProviderEntry(
  p: Record<string, unknown>,
  onLegacyMigrated?: () => void,
): ProviderConfig {
  const id = String(p.id);
  const driver =
    p.driver === 'cli_subagent'
      ? 'cli_subagent'
      : p.driver === 'ide'
        ? 'ide'
        : p.driver === 'agy_official_native'
          ? 'agy_official_native'
          : 'api_agent';
  const quotaDriver =
    p.quota_driver === 'balance_api' ||
    p.quota_driver === 'rate_limit' ||
    p.quota_driver === 'local_ledger' ||
    p.quota_driver === 'oauth_credits' ||
    p.quota_driver === 'agy_official_ledger'
      ? p.quota_driver
      : 'rate_limit';
  const models: ProviderModelSpec[] = Array.isArray(p.models)
    ? p.models
        .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object')
        .filter((m) => typeof m.id === 'string' && m.id)
        .map(normalizeModelSpec)
    : [];

  let workbuddySource: 'cn' | 'intl' | undefined;
  if (typeof p.workbuddySource === 'string' && p.workbuddySource.trim()) {
    const normalized = normalizeWorkbuddySourceId(p.workbuddySource);
    if (normalized) workbuddySource = editionForSourceId(normalized);
  } else if (
    id === WORKBUDDY_SOURCE_CN ||
    id === 'workbuddy' ||
    id === 'workbuddy_cli'
  ) {
    workbuddySource = 'cn';
  } else if (id === WORKBUDDY_SOURCE_INTL) {
    workbuddySource = 'intl';
  }

  const defaultResetTz =
    workbuddySource === 'intl'
      ? DEFAULT_RESET_TIMEZONE_INTL
      : workbuddySource === 'cn'
        ? DEFAULT_RESET_TIMEZONE_CN
        : undefined;
  let resetTimezone: string | undefined;
  if (typeof p.resetTimezone === 'string' && p.resetTimezone.trim()) {
    resetTimezone = workbuddySource
      ? normalizeResetTimezone(p.resetTimezone, defaultResetTz!)
      : p.resetTimezone.trim();
  } else if (defaultResetTz) {
    resetTimezone = defaultResetTz;
  }
  const profileDirName =
    typeof p.profileDirName === 'string' && p.profileDirName.trim()
      ? p.profileDirName.trim()
      : undefined;

  const isOpenRouterFreePool =
    id === 'openrouter_free' || /^openrouter[_-]?free(?:[_-]\d+)?$/i.test(id);
  const normalizedModels = isOpenRouterFreePool
    ? (() => {
        const freeOnly = models.filter(
          (m) =>
            m.id.toLowerCase().endsWith(':free') ||
            (typeof m.price_per_1m_in === 'number' &&
              m.price_per_1m_in === 0 &&
              typeof m.price_per_1m_out === 'number' &&
              m.price_per_1m_out === 0),
        );
        if (freeOnly.length > 0) return freeOnly.map((m) => ({ ...m, is_free: true }));
        return [
          model('z-ai/glm-5.3:free', 131072, { is_free: true }),
        ];
      })()
    : models;

  const normalizedApiKeys: ProviderApiKeySlot[] = [];
  if (Array.isArray(p.apiKeys)) {
    const seenSlotIds = new Set<string>();
    p.apiKeys.forEach((rawSlot, idx) => {
      if (!rawSlot || typeof rawSlot !== 'object') return;
      const s = rawSlot as Record<string, unknown>;
      const rawId = typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `key-${idx + 1}`;
      if (seenSlotIds.has(rawId)) return;
      seenSlotIds.add(rawId);
      const slot: ProviderApiKeySlot = {
        id: rawId,
        ...(typeof s.label === 'string' && s.label.trim() ? { label: s.label.trim().slice(0, 40) } : {}),
        ...(typeof s.apiKey === 'string' && s.apiKey.trim() ? { apiKey: s.apiKey.trim() } : {}),
        ...(typeof s.apiKeyEnc === 'string' && s.apiKeyEnc.trim() ? { apiKeyEnc: s.apiKeyEnc.trim() } : {}),
        ...(typeof s.api_key_ref === 'string' && s.api_key_ref.trim() ? { api_key_ref: s.api_key_ref.trim() } : {}),
        ...(typeof s.enabled === 'boolean' ? { enabled: s.enabled } : {}),
      };
      normalizedApiKeys.push(slot);
    });
  }

  const entry: ProviderConfig = {
    id,
    ...(typeof p.label === 'string' ? { label: p.label } : {}),
    driver,
    quota_driver: quotaDriver,
    ...(isApiFormat(p.api_format) ? { api_format: p.api_format } : {}),
    ...(typeof p.base_url === 'string' ? { base_url: p.base_url } : {}),
    ...(typeof p.api_key_ref === 'string' ? { api_key_ref: p.api_key_ref } : {}),
    ...(typeof p.apiKey === 'string' && p.apiKey.trim() ? { apiKey: p.apiKey.trim() } : {}),
    ...(typeof p.apiKeyEnc === 'string' && p.apiKeyEnc.trim() ? { apiKeyEnc: p.apiKeyEnc.trim() } : {}),
    ...(normalizedApiKeys.length > 0 ? { apiKeys: normalizedApiKeys } : {}),
    ...(typeof p.primaryKeyLabel === 'string' && p.primaryKeyLabel.trim()
      ? { primaryKeyLabel: p.primaryKeyLabel.trim().slice(0, 40) }
      : {}),
    ...(p.thinking_mapping && typeof p.thinking_mapping === 'object'
      ? { thinking_mapping: p.thinking_mapping as ThinkingMapping }
      : {}),
    ...(isThinkingLevel(p.thinking_level) ? { thinking_level: p.thinking_level } : {}),
    ...(typeof p.cli_command === 'string' ? { cli_command: p.cli_command } : {}),
    ...(typeof p.dynamic_models === 'boolean' ? { dynamic_models: p.dynamic_models } : {}),
    ...(p.category === 'native' ||
    p.category === 'official' ||
    p.category === 'cli' ||
    p.category === 'relay' ||
    p.category === 'local' ||
    p.category === 'ide'
      ? p.id === 'agy_official'
        ? { category: 'native' as ProviderCategory }
        : { category: p.category as ProviderCategory }
      : {}),
    ...(typeof p.ideType === 'string' && p.ideType.trim() ? { ideType: p.ideType.trim() } : {}),
    ...(workbuddySource ? { workbuddySource } : {}),
    ...(resetTimezone ? { resetTimezone } : {}),
    ...(profileDirName ? { profileDirName } : {}),
    ...(typeof p.userAdded === 'boolean' ? { userAdded: p.userAdded } : {}),
    ...(typeof p.enabled === 'boolean' ? { enabled: p.enabled } : {}),
    ...(typeof p.escalation_only === 'boolean' ? { escalation_only: p.escalation_only } : {}),
    ...((): { billing?: import('./types').ProviderBillingProfile } => {
      const b = p.billing as Record<string, unknown> | undefined;
      if (!b || typeof b !== 'object') return {};
      const tag = b.userBillingTag;
      if (
        tag !== 'free_verified' &&
        tag !== 'paid_subscription' &&
        tag !== 'paid_payg' &&
        tag !== 'unknown'
      ) {
        return {};
      }
      return {
        billing: {
          userBillingTag: tag,
          ...(typeof b.monthlySubscriptionUsd === 'number' && Number.isFinite(b.monthlySubscriptionUsd) && b.monthlySubscriptionUsd >= 0
            ? { monthlySubscriptionUsd: b.monthlySubscriptionUsd }
            : {}),
          ...(typeof b.costSensitivity === 'number' && Number.isFinite(b.costSensitivity) && b.costSensitivity >= 0
            ? { costSensitivity: Math.min(3, b.costSensitivity) }
            : {}),
          ...(typeof b.note === 'string' && b.note.trim() ? { note: b.note.trim().slice(0, 80) } : {}),
          ...(typeof b.updatedAt === 'string' && b.updatedAt.trim() ? { updatedAt: b.updatedAt.trim() } : {}),
        },
      };
    })(),
    models: normalizedModels,
  };
  const legacyResult = migrateLegacyProviderEntry(entry);
  if (legacyResult.changed) {
    onLegacyMigrated?.();
  }
  return legacyResult.provider;
}

function migrateLegacyWorkbuddyProviderConfig(legacy: ProviderConfig): ProviderConfig {
  const defaultCn = createDefaultProvidersConfig().providers.find(
    (p) => p.id === WORKBUDDY_SOURCE_CN,
  )!;
  return {
    ...legacy,
    id: WORKBUDDY_SOURCE_CN,
    label:
      typeof legacy.label === 'string' && legacy.label.trim() && legacy.label !== 'WorkBuddy'
        ? legacy.label
        : 'WorkBuddy CN',
    driver: legacy.driver || 'cli_subagent',
    quota_driver: legacy.quota_driver || 'oauth_credits',
    cli_command: legacy.cli_command ?? defaultCn.cli_command,
    workbuddySource: legacy.workbuddySource ?? 'cn',
    resetTimezone: normalizeResetTimezone(
      legacy.resetTimezone ?? DEFAULT_RESET_TIMEZONE_CN,
      DEFAULT_RESET_TIMEZONE_CN,
    ),
    models: legacy.models.length ? legacy.models : defaultCn.models,
  };
}

interface NormalizedConfigValue<T> {
  value: T;
  changed: boolean;
}

function normalizeProviders(raw: unknown): NormalizedConfigValue<ProvidersConfigFile> {
  const fallback = createDefaultProvidersConfig();
  if (!raw || typeof raw !== 'object') return { value: fallback, changed: false };
  const root = raw as Record<string, unknown>;
  if (!Array.isArray(root.providers)) return { value: fallback, changed: false };
  const providers: ProviderConfig[] = [];
  let changed = false;
  for (const entry of root.providers) {
    if (!entry || typeof entry !== 'object') continue;
    const p = entry as Record<string, unknown>;
    if (typeof p.id !== 'string' || !p.id) continue;
    providers.push(normalizeProviderEntry(p, () => { changed = true; }));
  }

  // Contract v1 §B — migrate legacy `workbuddy` provider to `workbuddy-cn` +
  // add `workbuddy-intl` without losing customized settings (models, cli_command, etc.).
  const legacyProviders = providers.filter((p) => p.id === 'workbuddy' || p.id === 'workbuddy_cli');
  if (legacyProviders.length > 0) {
    changed = true;
    const migratedCn = migrateLegacyWorkbuddyProviderConfig(legacyProviders[0]);
    const next: ProviderConfig[] = [];
    let insertedLegacyCn = false;
    for (const prov of providers) {
      if (prov.id === 'workbuddy' || prov.id === 'workbuddy_cli') {
        if (!providers.some((p) => p.id === WORKBUDDY_SOURCE_CN) && !insertedLegacyCn) {
          next.push(migratedCn);
          insertedLegacyCn = true;
        }
        continue;
      }
      if (prov.id === WORKBUDDY_SOURCE_CN) {
        next.push({
          ...migratedCn,
          ...prov,
          label: prov.label ?? migratedCn.label,
          cli_command: prov.cli_command ?? migratedCn.cli_command,
          workbuddySource: prov.workbuddySource ?? migratedCn.workbuddySource,
          resetTimezone: prov.resetTimezone ?? migratedCn.resetTimezone,
          models: prov.models.length ? prov.models : migratedCn.models,
        });
        continue;
      }
      next.push(prov);
    }
    providers.length = 0;
    providers.push(...next);
    if (!providers.some((p) => p.id === WORKBUDDY_SOURCE_INTL)) {
      const intl = fallback.providers.find((p) => p.id === WORKBUDDY_SOURCE_INTL)!;
      const cnIndex = providers.findIndex((p) => p.id === WORKBUDDY_SOURCE_CN);
      if (cnIndex >= 0) providers.splice(cnIndex + 1, 0, intl);
      else providers.push(intl);
    }
  }

  // Merge missing built-in provider definitions into older persisted configs
  // (e.g. qoder-cn/qoder-global/trae-cn/trae-global) without touching existing
  // entries, their order, or user customizations.
  const presentIds = new Set(providers.map((p) => p.id));
  for (const builtin of fallback.providers) {
    if (presentIds.has(builtin.id)) continue;
    providers.push(JSON.parse(JSON.stringify(builtin)) as ProviderConfig);
    presentIds.add(builtin.id);
    changed = true;
  }
  return {
    value: providers.length ? { version: 1, providers } : fallback,
    changed,
  };
}

function chainEquals(chain: string[], expected: string[]): boolean {
  return chain.length === expected.length && chain.every((entry, index) => entry === expected[index]);
}

function normalizeTiers(raw: unknown): NormalizedConfigValue<TiersConfigFile> {
  const fallback = createDefaultTiersConfig();
  if (!raw || typeof raw !== 'object') return { value: fallback, changed: false };
  const root = raw as Record<string, unknown>;
  if (!root.tiers || typeof root.tiers !== 'object') return { value: fallback, changed: false };
  const tiers: Record<string, TierConfig> = {};
  for (const [key, value] of Object.entries(root.tiers as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const t = value as Record<string, unknown>;
    if (!Array.isArray(t.chain)) continue;
    tiers[key] = {
      label: typeof t.label === 'string' ? t.label : key,
      chain: t.chain.filter((c): c is string => typeof c === 'string'),
      fallback_on: Array.isArray(t.fallback_on)
        ? t.fallback_on.filter((c): c is string => typeof c === 'string')
        : ['rate_limit', 'quota', 'error', 'timeout', 'context'],
      ...(typeof t.max_context_pct === 'number' ? { max_context_pct: t.max_context_pct } : {}),
      ...(typeof t.timeout_ms === 'number' ? { timeout_ms: t.timeout_ms } : {}),
      ...(typeof t.max_steps === 'number' ? { max_steps: t.max_steps } : {}),
    };
  }

  // Contract UI v3.3 §1.1 / Contract v1 §B — merge the standalone WorkBuddy CLI
  // tier into the two active tiers and migrate older persisted default chains to
  // the WorkBuddy-first ordering. Only exact known default/previous chains are
  // rewritten; custom user chains (even with legacy `workbuddy:*` sentinels) stay intact.
  let changed = false;
  if ('workbuddy_cli' in tiers) {
    delete tiers.workbuddy_cli;
    changed = true;
  }
  if (tiers.free_first) {
    const chain = tiers.free_first.chain;
    if (
      chainEquals(chain, LEGACY_FREE_FIRST_CHAIN) ||
      chainEquals(chain, PREVIOUS_MERGED_FREE_FIRST_CHAIN) ||
      chainEquals(chain, PREVIOUS_SPLIT_FREE_FIRST_CHAIN)
    ) {
      tiers.free_first = {
        ...tiers.free_first,
        label: 'Free First',
        chain: [...MERGED_FREE_FIRST_CHAIN],
      };
      changed = true;
    }
  }
  if (tiers.cheap_workhorse) {
    const chain = tiers.cheap_workhorse.chain;
    if (
      chainEquals(chain, LEGACY_CHEAP_WORKHORSE_CHAIN) ||
      chainEquals(chain, PREVIOUS_MERGED_CHEAP_WORKHORSE_CHAIN) ||
      chainEquals(chain, PREVIOUS_SPLIT_CHEAP_WORKHORSE_CHAIN)
    ) {
      tiers.cheap_workhorse = {
        ...tiers.cheap_workhorse,
        label: 'Workhorse',
        chain: [...MERGED_CHEAP_WORKHORSE_CHAIN],
      };
      changed = true;
    } else if (tiers.cheap_workhorse.label === 'Cheap Workhorse') {
      tiers.cheap_workhorse = { ...tiers.cheap_workhorse, label: 'Workhorse' };
    }
  }

  return {
    value: Object.keys(tiers).length ? { version: 1, tiers } : fallback,
    changed,
  };
}

export function loadHubConfigs(hubDir: string): {
  providers: ProvidersConfigFile;
  tiers: TiersConfigFile;
  compaction: ContextCompactionConfig;
} {
  const { providersPath, tiersPath } = ensureHubConfigFiles(hubDir);
  const compactionPath = path.join(hubDir, 'compaction.json');
  const normalizedProviders = normalizeProviders(readJson(providersPath));
  let providers = normalizedProviders.value;
  let providersChanged = normalizedProviders.changed;
  if (isSafeStorageAvailable()) {
    let apiKeyMigrationChanged = false;
    const migrated = providers.providers.map((entry) => {
      const result = migrateProviderApiKey(entry);
      if (result.migrated) apiKeyMigrationChanged = true;
      return result.provider;
    });
    if (apiKeyMigrationChanged) {
      providers = { version: 1, providers: migrated };
      providersChanged = true;
    }
  }
  const normalizedTiers = normalizeTiers(readJson(tiersPath));
  const tiers = normalizedTiers.value;
  const legacyMigration = migrateLegacyProvidersConfig(providers);
  if (legacyMigration.changed) {
    providers = legacyMigration.config;
    providersChanged = true;
  }
  // Write normalized migrations back atomically so stale on-disk configs are
  // upgraded once (idempotent; untouched when nothing migrated).
  if (providersChanged) {
    try {
      writeJsonAtomic(providersPath, providers);
    } catch {
      /* best-effort migration write */
    }
  }
  if (normalizedTiers.changed) {
    try {
      writeJsonAtomic(tiersPath, tiers);
    } catch {
      /* best-effort migration write */
    }
  }
  return {
    providers,
    tiers,
    compaction: normalizeCompactionConfig(readJson(compactionPath), DEFAULT_CONTEXT_COMPACTION_CONFIG),
  };
}

/**
 * Contract UI v3.7 §1 — encrypt legacy plaintext `apiKey` / `api_key_ref: inline:`
 * values in place into `apiKeyEnc` (`dpapi:<base64>`) and strip plaintext fields.
 */
function migrateApiKeySlot(slot: ProviderApiKeySlot): {
  slot: ProviderApiKeySlot;
  migrated: boolean;
} {
  if (!isSafeStorageAvailable()) return { slot, migrated: false };
  if (slot.apiKeyEnc) {
    const copy: ProviderApiKeySlot = { ...slot };
    let migrated = false;
    if ('apiKey' in copy) {
      delete copy.apiKey;
      migrated = true;
    }
    if (copy.api_key_ref?.startsWith('inline:')) {
      delete copy.api_key_ref;
      migrated = true;
    }
    return { slot: migrated ? copy : slot, migrated };
  }
  const plain =
    typeof slot.apiKey === 'string' && slot.apiKey.trim()
      ? slot.apiKey.trim()
      : typeof slot.api_key_ref === 'string' && slot.api_key_ref.startsWith('inline:')
        ? slot.api_key_ref.slice('inline:'.length).trim()
        : '';
  if (!plain || plain === 'none') return { slot, migrated: false };
  const encrypted = encryptApiKey(plain);
  if (!encrypted) return { slot, migrated: false };
  const copy: ProviderApiKeySlot = { ...slot, apiKeyEnc: encrypted };
  delete copy.apiKey;
  if (copy.api_key_ref?.startsWith('inline:')) delete copy.api_key_ref;
  return { slot: copy, migrated: true };
}

function migrateProviderApiKey(provider: ProviderConfig): {
  provider: ProviderConfig;
  migrated: boolean;
} {
  if (!isSafeStorageAvailable()) return { provider, migrated: false };
  let slotsMigrated = false;
  let nextApiKeys = provider.apiKeys;
  if (Array.isArray(provider.apiKeys) && provider.apiKeys.length > 0) {
    nextApiKeys = provider.apiKeys.map((slot) => {
      const res = migrateApiKeySlot(slot);
      if (res.migrated) slotsMigrated = true;
      return res.slot;
    });
  }
  const base = slotsMigrated ? { ...provider, apiKeys: nextApiKeys } : provider;
  if (base.apiKeyEnc) {
    const copy: ProviderConfig = { ...base };
    let migrated = slotsMigrated;
    if ('apiKey' in copy) {
      delete copy.apiKey;
      migrated = true;
    }
    if (copy.api_key_ref?.startsWith('inline:')) {
      delete copy.api_key_ref;
      migrated = true;
    }
    return { provider: copy, migrated };
  }
  const legacyPlain =
    typeof base.apiKey === 'string' && base.apiKey.trim()
      ? base.apiKey.trim()
      : typeof base.api_key_ref === 'string' && base.api_key_ref.startsWith('inline:')
        ? base.api_key_ref.slice('inline:'.length).trim()
        : '';
  if (!legacyPlain || legacyPlain === 'none') {
    const copy: ProviderConfig = { ...base };
    let migrated = slotsMigrated;
    if ('apiKey' in copy) {
      delete copy.apiKey;
      migrated = true;
    }
    if (legacyPlain === 'none' && copy.api_key_ref?.startsWith('inline:')) {
      delete copy.api_key_ref;
      migrated = true;
    }
    return { provider: migrated ? copy : base, migrated };
  }
  const encrypted = encryptApiKey(legacyPlain);
  if (!encrypted) return { provider: base, migrated: slotsMigrated };
  const copy: ProviderConfig = { ...base, apiKeyEnc: encrypted };
  delete copy.apiKey;
  if (copy.api_key_ref?.startsWith('inline:')) delete copy.api_key_ref;
  return { provider: copy, migrated: true };
}

function sanitizeProvidersForWrite(providers: ProviderConfig[]): ProviderConfig[] {
  if (!isSafeStorageAvailable()) return providers;
  return providers.map((entry) => {
    const migrated = migrateProviderApiKey(entry).provider;
    if ('apiKey' in migrated) {
      const stripped: ProviderConfig = { ...migrated };
      delete stripped.apiKey;
      return stripped;
    }
    return migrated;
  });
}

// ───────────────────────────── API key resolution ─────────────────────────────

function usableKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'none' || trimmed.startsWith('DECRYPTION_FAILED')) return undefined;
  return trimmed;
}

function resolveSingleKeySource(
  source: { apiKeyEnc?: string; apiKey?: string; api_key_ref?: string },
  deps: ResolveDeps = {},
): string | undefined {
  if (source.apiKeyEnc) {
    return usableKey(decryptApiKey(source.apiKeyEnc, deps.env));
  }
  if (typeof source.apiKey === 'string') {
    const legacy = usableKey(source.apiKey);
    if (legacy) return legacy;
  }
  const ref = source.api_key_ref;
  if (!ref) return undefined;
  if (ref.startsWith('inline:')) {
    return usableKey(ref.slice('inline:'.length));
  }
  if (ref.startsWith('env:')) {
    const env = deps.env ?? process.env;
    return usableKey(env[ref.slice(4)]);
  }
  if (ref.startsWith('custom_model:')) {
    const selector = ref.slice('custom_model:'.length);
    let models: CustomModelLike[] = [];
    try {
      models = deps.loadCustomModels?.() ?? [];
    } catch {
      return undefined;
    }
    const enabled = models.filter((m) => m && m.enabled !== false);
    if (selector.startsWith('auto:')) {
      const providerId = selector.slice('auto:'.length).toLowerCase();
      const match = enabled.find((m) => {
        const p = (m.provider || '').toLowerCase();
        const url = (m.apiUrl || '').toLowerCase();
        return p === providerId || url.includes(providerId);
      });
      return usableKey(match?.apiKey);
    }
    const exact = enabled.find((m) => m.name === selector);
    return usableKey(exact?.apiKey);
  }
  return undefined;
}

export interface ResolvedProviderApiKeySlot {
  id: string;
  label: string;
  apiKey: string;
}

/**
 * Resolve ALL enabled usable API keys configured for a provider (primary key + multi-key pool).
 * Deduplicates by resolved key value while preserving deterministic slot order.
 */
export function resolveProviderApiKeys(
  provider: ProviderConfig,
  deps: ResolveDeps = {},
): ResolvedProviderApiKeySlot[] {
  const out: ResolvedProviderApiKeySlot[] = [];
  const seenValues = new Set<string>();
  const primary = resolveSingleKeySource(provider, deps);
  if (primary) {
    seenValues.add(primary);
    out.push({ id: 'default', label: 'Primary', apiKey: primary });
  }
  if (Array.isArray(provider.apiKeys)) {
    provider.apiKeys.forEach((slot, idx) => {
      if (!slot || slot.enabled === false) return;
      const resolved = resolveSingleKeySource(slot, deps);
      if (!resolved || seenValues.has(resolved)) return;
      seenValues.add(resolved);
      const id = typeof slot.id === 'string' && slot.id.trim() ? slot.id.trim() : `key-${idx + 1}`;
      const label = typeof slot.label === 'string' && slot.label.trim() ? slot.label.trim() : id;
      out.push({ id, label, apiKey: resolved });
    });
  }
  return out;
}

/**
 * Resolve a provider's API key. Supports `env:<NAME>`, `custom_model:auto:<providerId>`,
 * `custom_model:<exactName>`, and multi-key `apiKeys` pool. Fail-closed: returns undefined when missing/disabled.
 */
export function resolveProviderApiKey(provider: ProviderConfig, deps: ResolveDeps = {}): string | undefined {
  const primary = resolveSingleKeySource(provider, deps);
  if (primary) return primary;
  const slots = resolveProviderApiKeys(provider, deps);
  return slots[0]?.apiKey;
}

/** Mask an API key so only the first few and last few characters are visible. */
export function maskApiKeyPreview(rawKey: string | undefined): string | undefined {
  const k = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!k) return undefined;
  if (k.length >= 12) return `${k.slice(0, 4)}...${k.slice(-4)}`;
  if (k.length >= 7) return `${k.slice(0, 3)}...${k.slice(-3)}`;
  if (k.length >= 5) return `${k.slice(0, 2)}...${k.slice(-2)}`;
  return `${k.slice(0, 1)}***`;
}

/** Sanitized public projection of ALL imported API keys (legacy primary + multi-API pool, never raw secrets). */
export function getProviderApiKeySlotsPublic(
  provider: ProviderConfig,
  deps: ResolveDeps = {},
): ProviderApiKeySlotPublic[] {
  const out: ProviderApiKeySlotPublic[] = [];
  const seenValues = new Set<string>();
  const primaryResolved = resolveSingleKeySource(provider, deps);
  const hasPrimaryStored = Boolean(
    primaryResolved ||
      (typeof provider.apiKey === 'string' && provider.apiKey.trim()) ||
      (typeof provider.apiKeyEnc === 'string' && provider.apiKeyEnc.trim()),
  );
  if (hasPrimaryStored) {
    if (primaryResolved) seenValues.add(primaryResolved);
    out.push({
      id: 'default',
      label:
        typeof provider.primaryKeyLabel === 'string' && provider.primaryKeyLabel.trim()
          ? provider.primaryKeyLabel.trim()
          : 'API #1',
      enabled: true,
      configured: Boolean(primaryResolved),
      ...(primaryResolved ? { maskedKey: maskApiKeyPreview(primaryResolved) } : {}),
      isPrimary: true,
    });
  }
  if (Array.isArray(provider.apiKeys)) {
    provider.apiKeys.forEach((slot, idx) => {
      if (!slot) return;
      const resolved = resolveSingleKeySource(slot, deps);
      if (resolved && seenValues.has(resolved)) return;
      if (resolved) seenValues.add(resolved);
      const id = typeof slot.id === 'string' && slot.id.trim() ? slot.id.trim() : `key-${idx + 1}`;
      const defaultNum = out.length + 1;
      const label =
        typeof slot.label === 'string' && slot.label.trim()
          ? slot.label.trim()
          : `API #${defaultNum}`;
      out.push({
        id,
        label,
        enabled: slot.enabled !== false,
        configured: Boolean(resolved),
        ...(resolved ? { maskedKey: maskApiKeyPreview(resolved) } : {}),
      });
    });
  }
  return out;
}

// ───────────────────────────── Visible providers ─────────────────────────────

function thinkingKinds(mapping: ThinkingMapping | undefined): 'none' | 'model_switch' | 'field' {
  if (!mapping || mapping.kind === 'none') return 'none';
  return mapping.kind;
}

const DEFAULT_OPENCODE_THINKING_MAPPING: ThinkingMapping = {
  kind: 'field',
  field: 'reasoning_effort',
  map: { off: null, low: 'low', medium: 'medium', high: 'high' },
};

/**
 * Effective thinking_mapping for a provider: explicit config in providers.json always wins
 * (including `{ kind: 'none' }` to disable), while OpenCode providers automatically default
 * to OpenAI-compatible `reasoning_effort` so thinking level works out of the box.
 */
export function getEffectiveThinkingMapping(
  provider: Pick<ProviderConfig, 'id' | 'base_url' | 'thinking_mapping'>,
): ThinkingMapping | undefined {
  if (provider.thinking_mapping) return provider.thinking_mapping;
  const id = String(provider.id || '').trim().toLowerCase();
  const base = String(provider.base_url || '').trim().toLowerCase();
  if (id === 'opencode' || id.startsWith('opencode') || base.includes('opencode.ai')) {
    return DEFAULT_OPENCODE_THINKING_MAPPING;
  }
  return undefined;
}

/**
 * REQ-017 §1.1 / §2.3 — built-in provider ids protected from hard deletion.
 * Only `custom_config` providers (user-created in providers.json) are deletable.
 */
export const BUILTIN_PROVIDER_IDS: ReadonlySet<string> = new Set([
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  'workbuddy',
  'workbuddy_cli',
  'deepseek',
  'openrouter_free',
  'google_gemini',
  'zhipu',
  'dashscope',
  'minimax',
  'trae-cn',
  'trae-global',
  'qoder-cn',
  'qoder-global',
  'agy_official',
]);

/** Canonicalize WorkBuddy aliases before a built-in protection check. */
function canonicalProtectedProviderId(providerId: string): string {
  const id = providerId.trim().toLowerCase();
  return id === 'workbuddy' || id === 'workbuddy_cli' || id === 'workbuddy:active'
    ? WORKBUDDY_SOURCE_CN
    : id;
}

/** REQ-017 §1.1 — true when `providerId` is a protected built-in provider. */
export function isBuiltinProviderId(providerId: string): boolean {
  return BUILTIN_PROVIDER_IDS.has(canonicalProtectedProviderId(providerId));
}

/** Contract v2 §4 — category tagging for the default provider set. */
const DEFAULT_PROVIDER_CATEGORIES: Record<string, ProviderCategory> = {
  agy_official: 'native',
  deepseek: 'official',
  google_gemini: 'official',
  zhipu: 'official',
  dashscope: 'official',
  minimax: 'official',
  workbuddy: 'cli',
  'workbuddy-cn': 'cli',
  'workbuddy-intl': 'cli',
  'trae-cn': 'cli',
  'trae-global': 'cli',
  'qoder-cn': 'cli',
  'qoder-global': 'cli',
  openrouter_free: 'relay',
};

/** Contract v2 §4 — local provider ids that need no API key. */
const LOCAL_PROVIDER_IDS: ReadonlySet<string> = new Set([
  'ollama',
  'lmstudio',
  'llamacpp',
  'vllm',
  'localai',
  'tabby',
  'textgen',
  'litellm',
  'aphrodite',
]);

function categoryForProvider(provider: ProviderConfig): ProviderCategory {
  if (provider.id === 'agy_official') return 'native';
  if (
    provider.category === 'native' ||
    provider.category === 'official' ||
    provider.category === 'cli' ||
    provider.category === 'relay' ||
    provider.category === 'local' ||
    provider.category === 'ide'
  ) {
    return provider.category;
  }
  const known = DEFAULT_PROVIDER_CATEGORIES[provider.id];
  if (known) return known;
  if (provider.driver === 'ide') return 'ide';
  if (provider.driver === 'cli_subagent') return 'cli';
  if (LOCAL_PROVIDER_IDS.has(provider.id)) return 'local';
  return 'relay';
}

/** Derive a stable provider id from a custom-model entry's `provider` or `apiUrl`. */
function customModelProviderId(entry: CustomModelLike): string {
  const raw = (entry.provider || '').trim().toLowerCase();
  if (raw) return raw;
  const url = (entry.apiUrl || '').trim().toLowerCase();
  if (!url) return 'custom';
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    const first = host.split('.')[0];
    return first || 'custom';
  } catch {
    return 'custom';
  }
}

function customModelEndpoint(entry: CustomModelLike): string | undefined {
  const url = (entry.apiUrl || '').trim();
  return url || undefined;
}

function customModelSpec(entry: CustomModelLike): ProviderModelSpec {
  return { id: entry.name, context_window: 32768 };
}

export function getVisibleProviders(
  config: ProvidersConfigFile,
  deps: ResolveDeps & { cliReady?: boolean } = {},
): VisibleProviderSummary[] {
  const result: VisibleProviderSummary[] = [];
  const coveredIds = new Set<string>();
  for (const provider of config.providers) {
    coveredIds.add(provider.id);
    const label = provider.label || provider.id;
    const category = categoryForProvider(provider);
    const isLocal = category === 'local';
    const explicitlyConfigured = provider.category !== undefined;
    // REQ-017 §1.1 — dual-source projection: built-ins are read-only, only
    // `custom_config` entries are hard-deletable; legacy non-builtin ids stay deletable.
    const builtin = isBuiltinProviderId(provider.id);
    const source: ProviderSource = builtin ? 'builtin' : 'custom_config';
    const key = resolveProviderApiKey(provider, deps);
    const hasApiKey = Boolean(key);
    const apiKeySlots = getProviderApiKeySlotsPublic(provider, deps);
    const common = {
      id: provider.id,
      label,
      driver: provider.driver,
      quota_driver: provider.quota_driver,
      models: provider.models,
      thinkingKinds: thinkingKinds(getEffectiveThinkingMapping(provider)),
      ...(provider.thinking_level ? { defaultThinkingLevel: provider.thinking_level } : {}),
      category,
      hasApiKey,
      ...(apiKeySlots.length > 0 ? { apiKeySlots } : {}),
      source,
      deletable: !builtin,
      ...(builtin ? {} : { userAdded: provider.userAdded === true }),
      ...(provider.base_url ? { endpoint: provider.base_url, baseUrl: provider.base_url } : {}),
      ...(provider.workbuddySource ? { workbuddySource: provider.workbuddySource } : {}),
      ...(provider.resetTimezone ? { resetTimezone: provider.resetTimezone } : {}),
      ...(provider.profileDirName ? { profileDirName: provider.profileDirName } : {}),
      ...(provider.ideType ? { ideType: provider.ideType } : {}),
      ...(provider.billing ? { billing: provider.billing } : {}),
    };
    if (provider.driver === 'ide') {
      // REQ-056 — IDE workers connect via local MCP/CDP and are configured by
      // provider row presence (no API key / base URL required).
      result.push({
        ...common,
        configured: true,
      });
      continue;
    }
    if (provider.driver === 'cli_subagent') {
      // CLI providers are always listed so the UI can render an install guide,
      // but routing skips them when the CLI is unavailable. WorkBuddy keeps the
      // global cliReady signal; Qoder/Trae use their own CLI binary readiness.
      result.push({
        ...common,
        configured: cliProviderConfigured(provider.id, deps),
      });
      continue;
    }
    if (!key && !isLocal && !explicitlyConfigured) continue;
    result.push({
      ...common,
      configured: hasApiKey || isLocal,
    });
  }

  // REQ-018 part A — synthetic built-in check-in providers (Trae / Qoder).
  // These stay out of routing config (providers.json) and are projection-only:
  // read-only CLI entries that obtain quota via the provider_checkin driver.
  const CHECKIN_BUILTINS: ReadonlyArray<{ id: string; label: string; models: () => ProviderModelSpec[] }> = [
    { id: 'trae-cn', label: 'Trae CN', models: defaultTraeModels },
    { id: 'trae-global', label: 'Trae Global', models: defaultTraeModels },
    { id: 'qoder-cn', label: 'Qoder CN', models: defaultQoderModels },
    { id: 'qoder-global', label: 'Qoder Global', models: defaultQoderModels },
  ];
  for (const builtin of CHECKIN_BUILTINS) {
    if (coveredIds.has(builtin.id)) continue;
    result.push({
      id: builtin.id,
      label: builtin.label,
      driver: 'cli_subagent',
      quota_driver: 'provider_checkin',
      configured: cliProviderConfigured(builtin.id, deps),
      models: builtin.models(),
      thinkingKinds: 'none',
      category: 'cli',
      hasApiKey: false,
      source: 'builtin',
      deletable: false,
    });
    coveredIds.add(builtin.id);
  }

  // Contract v2 §4 — scan enabled custom models for local providers & custom relays.
  let customModels: CustomModelLike[] = [];
  try {
    customModels = deps.loadCustomModels?.() ?? [];
  } catch {
    customModels = [];
  }
  const enabledCustom = customModels.filter((m) => m && m.enabled !== false && typeof m.name === 'string' && m.name);

  interface Group {
    id: string;
    category: ProviderCategory;
    endpoint?: string;
    models: ProviderModelSpec[];
    hasApiKey: boolean;
  }
  const groups = new Map<string, Group>();

  for (const entry of enabledCustom) {
    const providerId = customModelProviderId(entry);
    const isLocal = LOCAL_PROVIDER_IDS.has(providerId);
    if (!isLocal && coveredIds.has(providerId)) continue;
    const category: ProviderCategory = isLocal ? 'local' : 'relay';
    const endpoint = customModelEndpoint(entry);
    let group = groups.get(providerId);
    if (!group) {
      group = { id: providerId, category, ...(endpoint ? { endpoint } : {}), models: [], hasApiKey: false };
      groups.set(providerId, group);
    } else if (!group.endpoint && endpoint) {
      group.endpoint = endpoint;
    }
    if (usableKey(entry.apiKey)) group.hasApiKey = true;
    if (!group.models.some((m) => m.id === entry.name)) {
      group.models.push(customModelSpec(entry));
    }
  }

  for (const group of groups.values()) {
    if (!group.models.length) continue;
    result.push({
      id: group.id,
      label: group.id,
      driver: 'api_agent',
      quota_driver: group.category === 'local' ? 'local_ledger' : 'rate_limit',
      configured: true,
      models: group.models,
      thinkingKinds: 'none',
      category: group.category,
      hasApiKey: group.hasApiKey,
      /** REQ-017 §1.1 — custom_models pseudo-provider: read-only, never hard-deletable. */
      source: 'custom_models',
      deletable: false,
      ...(group.endpoint ? { endpoint: group.endpoint, baseUrl: group.endpoint } : {}),
    });
  }

  return result;
}

// ───────────────────────────── Atomic config updates ─────────────────────────────

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function normalizeBaseUrl(value: unknown): string {
  if (typeof value !== 'string') {
    throw new HubConfigError('invalid_base_url', 'baseUrl must be a valid http(s) URL');
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new HubConfigError('invalid_base_url', 'baseUrl is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HubConfigError('invalid_base_url', 'baseUrl must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HubConfigError('invalid_base_url', 'baseUrl must use http or https');
  }
  return trimmed;
}

function slugifyProviderId(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');
  return slug || 'custom';
}

function normalizeExplicitProviderId(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || !/^[a-z0-9][a-z0-9._-]*$/.test(trimmed)) {
    throw new HubConfigError(
      'invalid_provider_id',
      'id must contain only lowercase letters, digits, ., _, -',
    );
  }
  return trimmed;
}

export function updateProviderConfigInFile(
  hubDir: string,
  providerId: string,
  patch: UpdateProviderConfigInput,
): { providers: ProvidersConfigFile; provider: ProviderConfig } {
  const rawId = typeof providerId === 'string' ? providerId.trim() : '';
  if (!rawId) throw new HubConfigError('provider_id_required', 'providerId is required', 400);
  const id =
    rawId === 'workbuddy' || rawId === 'workbuddy_cli' || rawId === 'workbuddy:active'
      ? WORKBUDDY_SOURCE_CN
      : rawId;
  if (!patch || typeof patch !== 'object') {
    throw new HubConfigError('patch_required', 'Provider config patch is required', 400);
  }
  const hasApiKey = patch.apiKey !== undefined;
  const hasApiKeys = Array.isArray(patch.apiKeys);
  const hasAddApiKey = patch.addApiKey !== undefined;
  const hasRemoveApiKey = typeof patch.removeApiKeyId === 'string' && patch.removeApiKeyId.trim().length > 0;
  const hasSetApiKeyEnabled = patch.setApiKeyEnabled !== undefined;
  const hasRenameApiKey = patch.renameApiKey !== undefined;
  const hasBaseUrl = patch.baseUrl !== undefined;
  const hasApiFormat = patch.apiFormat !== undefined;
  const hasModels = Array.isArray(patch.models);
  const hasPricing = patch.pricing !== undefined;
  const hasThinkingLevel = patch.thinkingLevel !== undefined;
  const hasThinkingMapping = patch.thinkingMapping !== undefined;
  const hasBilling = patch.billing !== undefined;
  if (
    !hasApiKey &&
    !hasApiKeys &&
    !hasAddApiKey &&
    !hasRemoveApiKey &&
    !hasSetApiKeyEnabled &&
    !hasRenameApiKey &&
    !hasBaseUrl &&
    !hasApiFormat &&
    !hasModels &&
    !hasPricing &&
    !hasThinkingLevel &&
    !hasThinkingMapping &&
    !hasBilling
  ) {
    throw new HubConfigError(
      'patch_required',
      'apiKey, apiKeys, addApiKey, removeApiKeyId, setApiKeyEnabled, renameApiKey, baseUrl, apiFormat, models, pricing, thinkingLevel, thinkingMapping or billing is required',
      400,
    );
  }
  const { providersPath } = ensureHubConfigFiles(hubDir);
  const { value: config } = normalizeProviders(readJson(providersPath));
  const index = config.providers.findIndex((p) => p.id === id);
  if (index < 0) {
    throw new HubConfigError('provider_not_found', `Provider not found: ${id}`, 404);
  }
  const provider: ProviderConfig = {
    ...config.providers[index],
    models: [...config.providers[index].models],
    ...(Array.isArray(config.providers[index].apiKeys)
      ? { apiKeys: config.providers[index].apiKeys.map((s) => ({ ...s })) }
      : {}),
  };
  if (hasApiKey) {
    if (typeof patch.apiKey !== 'string') {
      throw new HubConfigError('invalid_api_key', 'apiKey must be a string', 400);
    }
    const trimmedKey = patch.apiKey.trim();
    delete provider.apiKey;
    if (trimmedKey) {
      const encrypted = encryptApiKey(trimmedKey);
      if (encrypted) {
        provider.apiKeyEnc = encrypted;
        delete provider.api_key_ref;
      } else {
        // Graceful headless/non-Electron fallback when safeStorage is unavailable.
        delete provider.apiKeyEnc;
        provider.api_key_ref = `inline:${trimmedKey}`;
      }
    } else {
      delete provider.apiKeyEnc;
      delete provider.api_key_ref;
    }
  }
  if (hasApiKeys) {
    const nextSlots: ProviderApiKeySlot[] = [];
    const seen = new Set<string>();
    for (const raw of patch.apiKeys ?? []) {
      if (!raw || typeof raw !== 'object') continue;
      const slotId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `key-${nextSlots.length + 1}`;
      if (seen.has(slotId)) continue;
      seen.add(slotId);
      const slot: ProviderApiKeySlot = {
        id: slotId,
        ...(typeof raw.label === 'string' && raw.label.trim() ? { label: raw.label.trim().slice(0, 40) } : {}),
        enabled: raw.enabled !== false,
      };
      if (typeof raw.apiKey === 'string' && raw.apiKey.trim()) {
        const encrypted = encryptApiKey(raw.apiKey.trim());
        if (encrypted) slot.apiKeyEnc = encrypted;
        else slot.api_key_ref = `inline:${raw.apiKey.trim()}`;
      } else if (typeof raw.apiKeyEnc === 'string' && raw.apiKeyEnc.trim()) {
        slot.apiKeyEnc = raw.apiKeyEnc.trim();
      } else if (typeof raw.api_key_ref === 'string' && raw.api_key_ref.trim()) {
        slot.api_key_ref = raw.api_key_ref.trim();
      }
      nextSlots.push(slot);
    }
    if (nextSlots.length > 0) provider.apiKeys = nextSlots;
    else delete provider.apiKeys;
  }
  if (hasAddApiKey && patch.addApiKey) {
    const rawKey = typeof patch.addApiKey.apiKey === 'string' ? patch.addApiKey.apiKey.trim() : '';
    if (!rawKey) {
      throw new HubConfigError('invalid_api_key', 'addApiKey.apiKey must be a non-empty string', 400);
    }
    const current = Array.isArray(provider.apiKeys) ? [...provider.apiKeys] : [];
    const existingIds = new Set(current.map((s) => s.id));
    let slotId =
      typeof patch.addApiKey.id === 'string' && patch.addApiKey.id.trim()
        ? patch.addApiKey.id.trim().replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32)
        : '';
    if (!slotId || existingIds.has(slotId)) {
      let n = current.length + 1;
      while (existingIds.has(`key-${n}`)) n += 1;
      slotId = `key-${n}`;
    }
    const hasPrimary = Boolean(
      (typeof provider.apiKey === 'string' && provider.apiKey.trim()) ||
        (typeof provider.apiKeyEnc === 'string' && provider.apiKeyEnc.trim()) ||
        (typeof provider.api_key_ref === 'string' && provider.api_key_ref.trim()),
    );
    const existingLabels = new Set(
      [
        ...(hasPrimary ? [provider.primaryKeyLabel || 'API #1'] : []),
        ...current.map((s) => s.label || s.id),
      ].map((l) => l.toLowerCase()),
    );
    let defaultLabelNum = current.length + (hasPrimary ? 2 : 1);
    while (existingLabels.has(`api #${defaultLabelNum}`)) defaultLabelNum += 1;
    const label =
      typeof patch.addApiKey.label === 'string' && patch.addApiKey.label.trim()
        ? patch.addApiKey.label.trim().slice(0, 40)
        : `API #${defaultLabelNum}`;
    const encrypted = encryptApiKey(rawKey);
    const slot: ProviderApiKeySlot = {
      id: slotId,
      label,
      enabled: patch.addApiKey.enabled !== false,
      ...(encrypted ? { apiKeyEnc: encrypted } : { api_key_ref: `inline:${rawKey}` }),
    };
    current.push(slot);
    provider.apiKeys = current;
  }
  if (hasRemoveApiKey) {
    const targetId = patch.removeApiKeyId!.trim();
    if (targetId === 'default') {
      delete provider.apiKey;
      delete provider.apiKeyEnc;
      delete provider.api_key_ref;
      delete provider.primaryKeyLabel;
    } else {
      const current = Array.isArray(provider.apiKeys) ? provider.apiKeys : [];
      const remaining = current.filter((s) => s.id !== targetId);
      if (remaining.length > 0) provider.apiKeys = remaining;
      else delete provider.apiKeys;
    }
  }
  if (hasRenameApiKey && patch.renameApiKey) {
    const targetId = String(patch.renameApiKey.id || '').trim();
    const nextLabel = String(patch.renameApiKey.label || '').trim().slice(0, 40);
    if (targetId && nextLabel) {
      if (targetId === 'default') {
        provider.primaryKeyLabel = nextLabel;
      } else if (Array.isArray(provider.apiKeys)) {
        provider.apiKeys = provider.apiKeys.map((s) =>
          s.id === targetId ? { ...s, label: nextLabel } : s,
        );
      }
    }
  }
  if (hasSetApiKeyEnabled && patch.setApiKeyEnabled) {
    const targetId = String(patch.setApiKeyEnabled.id || '').trim();
    const nextEnabled = patch.setApiKeyEnabled.enabled !== false;
    if (Array.isArray(provider.apiKeys)) {
      provider.apiKeys = provider.apiKeys.map((s) =>
        s.id === targetId ? { ...s, enabled: nextEnabled } : s,
      );
    }
  }
  if (hasBaseUrl) {
    provider.base_url = normalizeBaseUrl(patch.baseUrl);
  }
  if (hasApiFormat) {
    if (!isApiFormat(patch.apiFormat)) {
      throw new HubConfigError(
        'invalid_api_format',
        "apiFormat must be 'openai' | 'anthropic' | 'google' | 'ollama' | 'auto'",
        400,
      );
    }
    provider.api_format = patch.apiFormat;
  }
  if (hasThinkingLevel) {
    if (patch.thinkingLevel === null) {
      delete provider.thinking_level;
    } else if (isThinkingLevel(patch.thinkingLevel)) {
      provider.thinking_level = patch.thinkingLevel;
    } else {
      throw new HubConfigError(
        'invalid_thinking_level',
        "thinkingLevel must be 'off' | 'low' | 'medium' | 'high' or null",
        400,
      );
    }
  }
  if (hasThinkingMapping) {
    if (patch.thinkingMapping === null) {
      delete provider.thinking_mapping;
    } else if (patch.thinkingMapping && typeof patch.thinkingMapping === 'object') {
      provider.thinking_mapping = patch.thinkingMapping;
    } else {
      throw new HubConfigError(
        'invalid_thinking_mapping',
        'thinkingMapping must be a ThinkingMapping object or null',
        400,
      );
    }
  }
  if (hasBilling) {
    if (patch.billing === null) {
      delete provider.billing;
    } else if (patch.billing && typeof patch.billing === 'object') {
      const tag = patch.billing.userBillingTag;
      if (
        tag !== 'free_verified' &&
        tag !== 'paid_subscription' &&
        tag !== 'paid_payg' &&
        tag !== 'unknown'
      ) {
        throw new HubConfigError(
          'invalid_billing_tag',
          "billing.userBillingTag must be 'free_verified' | 'paid_subscription' | 'paid_payg' | 'unknown'",
          400,
        );
      }
      provider.billing = {
        userBillingTag: tag,
        ...(typeof patch.billing.monthlySubscriptionUsd === 'number' &&
        Number.isFinite(patch.billing.monthlySubscriptionUsd) &&
        patch.billing.monthlySubscriptionUsd >= 0
          ? { monthlySubscriptionUsd: patch.billing.monthlySubscriptionUsd }
          : {}),
        ...(typeof patch.billing.costSensitivity === 'number' &&
        Number.isFinite(patch.billing.costSensitivity) &&
        patch.billing.costSensitivity >= 0
          ? { costSensitivity: Math.min(3, patch.billing.costSensitivity) }
          : {}),
        ...(typeof patch.billing.note === 'string' && patch.billing.note.trim()
          ? { note: patch.billing.note.trim().slice(0, 80) }
          : {}),
        updatedAt: new Date().toISOString(),
      };
    } else {
      throw new HubConfigError('invalid_billing', 'billing must be an object or null', 400);
    }
  }
  if (hasModels) {
    const incoming = (patch.models ?? [])
      .filter(
        (m): m is ProviderModelSpec =>
          !!m && typeof m === 'object' && typeof m.id === 'string' && !!m.id,
      )
      .map((m) => normalizeModelSpec(m as unknown as Record<string, unknown>));
    const priced = applyPricingPatch(incoming, patch.pricing);
    provider.models = mergeProviderModels(
      provider.models,
      priced,
      patch.mergeMode === 'replace' ? 'replace' : 'merge_preserve_manual',
    );
  } else if (hasPricing) {
    provider.models = applyPricingPatch(provider.models, patch.pricing);
  }
  const cleanProvider = isSafeStorageAvailable() ? migrateProviderApiKey(provider).provider : provider;
  const nextConfig: ProvidersConfigFile = {
    version: 1,
    providers: sanitizeProvidersForWrite(
      config.providers.map((p, idx) => (idx === index ? cleanProvider : p)),
    ),
  };
  writeJsonAtomic(providersPath, nextConfig);
  return { providers: nextConfig, provider: cleanProvider };
}

export function addProviderToConfigFile(
  hubDir: string,
  input: AddProviderInput,
): { providers: ProvidersConfigFile; provider: ProviderConfig } {
  if (!input || typeof input !== 'object') {
    throw new HubConfigError('invalid_provider_input', 'Provider input is required', 400);
  }
  const label = typeof input.label === 'string' ? input.label.trim() : '';
  if (!label) throw new HubConfigError('label_required', 'label is required', 400);
  if (input.kind !== 'api' && input.kind !== 'local' && input.kind !== 'ide') {
    throw new HubConfigError('invalid_kind', "kind must be 'api', 'local' or 'ide'", 400);
  }
  const isIde = input.kind === 'ide';
  const baseUrl = isIde
    ? typeof input.baseUrl === 'string' && input.baseUrl.trim()
      ? normalizeBaseUrl(input.baseUrl)
      : ''
    : normalizeBaseUrl(input.baseUrl);
  if (input.apiKey !== undefined && typeof input.apiKey !== 'string') {
    throw new HubConfigError('invalid_api_key', 'apiKey must be a string', 400);
  }
  if (input.defaultModel !== undefined && typeof input.defaultModel !== 'string') {
    throw new HubConfigError('invalid_default_model', 'defaultModel must be a string', 400);
  }
  if (input.id !== undefined && typeof input.id !== 'string') {
    throw new HubConfigError('invalid_provider_id', 'id must be a string', 400);
  }
  const { providersPath } = ensureHubConfigFiles(hubDir);
  const { value: config } = normalizeProviders(readJson(providersPath));
  const existingIds = new Set(config.providers.map((p) => p.id));
  let id: string;
  if (typeof input.id === 'string' && input.id.trim()) {
    id = normalizeExplicitProviderId(input.id);
    if (existingIds.has(id)) {
      throw new HubConfigError('provider_exists', `Provider already exists: ${id}`, 409);
    }
  } else {
    const base = slugifyProviderId(label);
    id = base;
    let suffix = 2;
    while (existingIds.has(id)) {
      id = `${base}_${suffix}`;
      suffix += 1;
    }
  }
  const keyTrimmed = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  const encryptedKey = keyTrimmed ? encryptApiKey(keyTrimmed) : undefined;
  const modelId =
    typeof input.defaultModel === 'string' && input.defaultModel.trim()
      ? input.defaultModel.trim()
      : isIde
        ? 'trae-ide'
        : 'default';
  const normalizedInputModels = Array.isArray(input.models)
    ? input.models
        .filter(
          (m): m is ProviderModelSpec =>
            !!m && typeof m === 'object' && typeof m.id === 'string' && !!m.id,
        )
        .map((m) => normalizeModelSpec(m as unknown as Record<string, unknown>))
    : [];
  const models: ProviderModelSpec[] = normalizedInputModels.length
    ? normalizedInputModels
    : [model(modelId, 32768)];
  const ideType = isIde
    ? typeof input.ideType === 'string' && input.ideType.trim()
      ? input.ideType.trim()
      : 'trae'
    : undefined;
  const provider: ProviderConfig = isIde
    ? {
        id,
        label,
        driver: 'ide',
        quota_driver: 'local_ledger',
        ...(ideType ? { ideType } : {}),
        ...(baseUrl ? { base_url: baseUrl } : {}),
        ...(encryptedKey
          ? { apiKeyEnc: encryptedKey }
          : keyTrimmed
            ? { api_key_ref: `inline:${keyTrimmed}` }
            : {}),
        category: 'ide',
        userAdded: true,
        models: applyPricingPatch(models, input.pricing),
      }
    : {
        id,
        label,
        driver: 'api_agent',
        quota_driver: input.kind === 'local' ? 'local_ledger' : 'rate_limit',
        api_format: isApiFormat(input.apiFormat) ? input.apiFormat : 'openai',
        base_url: baseUrl,
        ...(encryptedKey
          ? { apiKeyEnc: encryptedKey }
          : keyTrimmed
            ? { api_key_ref: `inline:${keyTrimmed}` }
            : {}),
        category: input.kind === 'local' ? 'local' : 'relay',
        userAdded: true,
        models: applyPricingPatch(models, input.pricing),
      };
  const cleanProvider = isSafeStorageAvailable() ? migrateProviderApiKey(provider).provider : provider;
  const nextConfig: ProvidersConfigFile = {
    version: 1,
    providers: sanitizeProvidersForWrite([...config.providers, cleanProvider]),
  };
  writeJsonAtomic(providersPath, nextConfig);
  return { providers: nextConfig, provider: cleanProvider };
}

/**
 * REQ-017 §2.3 / §2.4 — options for a provider hard-delete.
 * `source` is the projection from `VisibleProviderSummary` so read-only sources
 * can be rejected explicitly; `force` is accepted for API symmetry with the
 * state layer (running-task guard lives there, never overrides these guards).
 */
export interface DeleteProviderOptions {
  source?: ProviderSource;
  force?: boolean;
}

/**
 * REQ-017 §1.1 / §2.3 — hard-delete a user-created provider from `providers.json`.
 * Built-in / protected ids and `custom_models` pseudo-providers are rejected; the
 * remaining entries and all credential fields are preserved and written atomically.
 */
export function deleteProviderFromConfigFile(
  hubDir: string,
  providerId: string,
  opts: DeleteProviderOptions = {},
): { providers: ProvidersConfigFile; provider: ProviderConfig } {
  const rawId = typeof providerId === 'string' ? providerId.trim() : '';
  if (!rawId) throw new HubConfigError('provider_id_required', 'providerId is required', 400);
  if (rawId.length > 200 || /[\u0000-\u001f\u007f]/.test(rawId)) {
    throw new HubConfigError('invalid_provider_id', 'Invalid providerId', 400);
  }
  if (opts?.source === 'custom_models') {
    throw new HubConfigError(
      'custom_models_readonly',
      'custom_models providers are read-only; disable in Hub or promote to a Hub provider instead',
      403,
    );
  }
  const id =
    rawId === 'workbuddy' || rawId === 'workbuddy_cli' || rawId === 'workbuddy:active'
      ? WORKBUDDY_SOURCE_CN
      : rawId;
  if (opts?.source === 'builtin' || isBuiltinProviderId(id)) {
    throw new HubConfigError(
      'builtin_provider_protected',
      `Built-in provider cannot be deleted: ${id}`,
      403,
    );
  }
  const { providersPath } = ensureHubConfigFiles(hubDir);
  const { value: config } = normalizeProviders(readJson(providersPath));
  const index = config.providers.findIndex((p) => p.id === id);
  if (index < 0) {
    throw new HubConfigError('provider_not_found', `Provider not found: ${id}`, 404);
  }
  if (isBuiltinProviderId(config.providers[index].id)) {
    throw new HubConfigError(
      'builtin_provider_protected',
      `Built-in provider cannot be deleted: ${id}`,
      403,
    );
  }
  const found = config.providers[index];
  const provider = isSafeStorageAvailable() ? migrateProviderApiKey(found).provider : found;
  const nextConfig: ProvidersConfigFile = {
    version: 1,
    providers: sanitizeProvidersForWrite(config.providers.filter((_, idx) => idx !== index)),
  };
  writeJsonAtomic(providersPath, nextConfig);
  return { providers: nextConfig, provider };
}

// ───────────────────────────── Watching ─────────────────────────────

export function watchHubConfigs(
  hubDir: string,
  onReload: () => void,
  debounceMs = 250,
): { close(): void } {
  const watchers: fs.FSWatcher[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const fire = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      try {
        onReload();
      } catch {
        /* reload errors must not crash the watcher */
      }
    }, debounceMs);
    timer.unref?.();
  };
  for (const file of ['providers.json', 'tiers.json', 'compaction.json']) {
    try {
      const watcher = fs.watch(path.join(hubDir, file), { persistent: false }, fire);
      watcher.on('error', () => undefined);
      watchers.push(watcher);
    } catch {
      /* file may not exist yet; ensureHubConfigFiles creates it on load */
    }
  }
  return {
    close() {
      if (timer) clearTimeout(timer);
      timer = null;
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch {
          /* ignore */
        }
      }
      watchers.length = 0;
    },
  };
}
