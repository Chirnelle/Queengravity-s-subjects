"use strict";
/**
 * Shared types for Subject Harness Router Memory, Telemetry, Weighting,
 * Capability Circuit Breaker, Pitfall Memory, and Context Budget Guard.
 *
 * Pure TypeScript types; zero I/O, zero Electron imports.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_ROUTER_MEMORY_CONFIG = void 0;
exports.DEFAULT_ROUTER_MEMORY_CONFIG = Object.freeze({
    enabled: true,
    precheckGuardMode: 'enforce',
    routingMode: 'active',
    policy: 'ema_ucb_v1',
    pitfallsEnabled: true,
    emaAlpha: 0.25,
    safeContextRatio: 0.75,
    clampContextRatio: 0.60,
    retentionDays: 30,
    maxRunsRows: 50000,
});
//# sourceMappingURL=types.js.map