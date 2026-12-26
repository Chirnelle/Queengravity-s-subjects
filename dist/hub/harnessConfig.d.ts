/**
 * R46 — Subject Harness compatibility config and route normalization.
 * Supports `SUBJECT_HARNESS_*` with `SUBAGENT_HUB_*` fallback.
 */
import { type ReceiptSecretSource } from './receiptKey';
export type NativeRoutingMode = 'external_cheap_first' | 'native_first' | 'native_only' | 'external_only';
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
export declare function readHarnessConfig(env?: NodeJS.ProcessEnv): HarnessRuntimeConfig;
/**
 * Accept legacy `/_hub/*` plus R46 aliases `/_harness/*`, `/api/harness/*` and
 * `/api/hub/*`. Maps harness status/emergency-stop to canonical `/ _hub/harness/*`.
 */
export declare function normalizeHarnessPathname(rawPathname: string): string | null;
//# sourceMappingURL=harnessConfig.d.ts.map