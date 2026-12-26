/**
 * R46 — Subject Harness compatibility config and route normalization.
 * Supports `SUBJECT_HARNESS_*` with `SUBAGENT_HUB_*` fallback.
 */
import { resolveReceiptSecret, type ReceiptSecretSource } from './receiptKey';

export type NativeRoutingMode =
  | 'external_cheap_first'
  | 'native_first'
  | 'native_only'
  | 'external_only';

export interface HarnessRuntimeConfig {
  nativeSubagentEnabled: boolean;
  nativeRoutingMode: NativeRoutingMode;
  nativeEscalationEnabled: boolean;
  nativeRequirePriorFailure: boolean;
  nativeMinCheapAttempts: number;
  nativeTryExternalMidBeforeNative: boolean;
  nativeAllowedTier: 'pro';
  nativeMaxConcurrency: number;
  nativeMaxPerCommand: number;
  nativeMaxPerSession: number;
  nativeMaxPerDay: number;
  nativeQuotaShareCap: number;
  nativeMaxTokensPerTask: number;
  nativeCooldownBaseMin: number;
  bossStrictMode: boolean;
  bossAllowGeminiException: boolean;
  turboEnabled: boolean;
  turboScope: string;
  turboMaxTtlMin: number;
  turboRequireShadowSandbox: boolean;
  turboRequireLocalConfirm: boolean;
  harnessBaseUrl: string;
  agyBinPath: string;
  /** Worker-receipt HMAC secret; see receiptKey.ts for the lookup order. */
  receiptSecret: string;
  receiptSecretSource: ReceiptSecretSource;
}

function pickEnv(env: NodeJS.ProcessEnv, suffix: string): string | undefined {
  const primary = env[`SUBJECT_HARNESS_${suffix}`];
  if (primary !== undefined && String(primary).trim() !== '') return String(primary);
  const legacy = env[`SUBAGENT_HUB_${suffix}`];
  if (legacy !== undefined && String(legacy).trim() !== '') return String(legacy);
  return undefined;
}

function envBool(env: NodeJS.ProcessEnv, suffix: string, fallback: boolean): boolean {
  const raw = pickEnv(env, suffix);
  if (raw === undefined) return fallback;
  const v = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return fallback;
}

function envInt(env: NodeJS.ProcessEnv, suffix: string, fallback: number, min: number, max: number): number {
  const raw = pickEnv(env, suffix);
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function envFloat(env: NodeJS.ProcessEnv, suffix: string, fallback: number, min: number, max: number): number {
  const raw = pickEnv(env, suffix);
  if (raw === undefined) return fallback;
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeRoutingMode(raw: string | undefined): NativeRoutingMode {
  const value = String(raw ?? '').trim().toLowerCase();
  if (
    value === 'external_cheap_first' ||
    value === 'native_first' ||
    value === 'native_only' ||
    value === 'external_only'
  ) {
    return value;
  }
  return 'external_cheap_first';
}

export function readHarnessConfig(env: NodeJS.ProcessEnv = process.env): HarnessRuntimeConfig {
  const receipt = resolveReceiptSecret(env);
  return {
    nativeSubagentEnabled: envBool(env, 'NATIVE_SUBAGENT_ENABLED', false),
    nativeRoutingMode: normalizeRoutingMode(pickEnv(env, 'NATIVE_ROUTING_MODE')),
    nativeEscalationEnabled: envBool(env, 'NATIVE_ESCALATION_ENABLED', false),
    nativeRequirePriorFailure: envBool(env, 'NATIVE_REQUIRE_PRIOR_FAILURE', true),
    nativeMinCheapAttempts: envInt(env, 'NATIVE_MIN_CHEAP_ATTEMPTS', 2, 1, 10),
    nativeTryExternalMidBeforeNative: envBool(env, 'NATIVE_TRY_EXTERNAL_MID_BEFORE_NATIVE', true),
    nativeAllowedTier: 'pro',
    nativeMaxConcurrency: envInt(env, 'NATIVE_MAX_CONCURRENCY', 1, 1, 4),
    nativeMaxPerCommand: envInt(env, 'NATIVE_MAX_PER_COMMAND', 1, 1, 20),
    nativeMaxPerSession: envInt(env, 'NATIVE_MAX_PER_SESSION', 2, 1, 50),
    nativeMaxPerDay: envInt(env, 'NATIVE_MAX_PER_DAY', 5, 1, 200),
    nativeQuotaShareCap: envFloat(env, 'NATIVE_QUOTA_SHARE_CAP', 0.15, 0, 1),
    nativeMaxTokensPerTask: envInt(env, 'NATIVE_MAX_TOKENS_PER_TASK', 120000, 1000, 2000000),
    nativeCooldownBaseMin: envInt(env, 'NATIVE_COOLDOWN_BASE_MIN', 30, 1, 1440),
    bossStrictMode: envBool(env, 'BOSS_STRICT_MODE', true),
    bossAllowGeminiException: envBool(env, 'BOSS_ALLOW_GEMINI_EXCEPTION', false),
    turboEnabled: envBool(env, 'TURBO_ENABLED', false),
    turboScope: pickEnv(env, 'TURBO_SCOPE') ?? 'task',
    turboMaxTtlMin: envInt(env, 'TURBO_MAX_TTL_MIN', 20, 1, 240),
    turboRequireShadowSandbox: envBool(env, 'TURBO_REQUIRE_SHADOW_SANDBOX', true),
    turboRequireLocalConfirm: envBool(env, 'TURBO_REQUIRE_LOCAL_CONFIRM', true),
    harnessBaseUrl: pickEnv(env, 'HARNESS_BASE_URL') ?? 'http://127.0.0.1:50999',
    agyBinPath: pickEnv(env, 'AGY_BIN_PATH') ?? pickEnv(env, 'AGY_BIN') ?? '',
    receiptSecret: receipt.secret,
    receiptSecretSource: receipt.source,
  };
}

/**
 * Accept legacy `/_hub/*` plus R46 aliases `/_harness/*`, `/api/harness/*` and
 * `/api/hub/*`. Maps harness status/emergency-stop to canonical `/ _hub/harness/*`.
 */
export function normalizeHarnessPathname(rawPathname: string): string | null {
  const raw = String(rawPathname ?? '');
  if (raw.startsWith('/_hub/')) return raw;
  const prefixes = ['/_harness/', '/api/harness/', '/api/hub/'];
  for (const prefix of prefixes) {
    if (!raw.startsWith(prefix)) continue;
    const rem = raw.slice(prefix.length);
    if (rem === 'status' || rem === 'status/') return '/_hub/harness/status';
    if (rem === 'emergency-stop' || rem === 'emergency-stop/') return '/_hub/harness/emergency-stop';
    if (rem === 'native-run' || rem === 'native-run/' || rem.startsWith('turbo/')) return `/_hub/harness/${rem}`;
    return `/_hub/${rem}`;
  }
  return null;
}
