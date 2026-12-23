/**
 * REQ-045 — Thin re-export shim.
 *
 * The one-click authorization orchestrator lives in `qoderTraeCli.ts` so
 * `customIpc.ts` can depend on a single whitelisted driver module without a
 * separate `qoderTraeAuth` dependency or circular import.
 */
export { launchQoderTraeOneClickAuth, type QoderTraeAuthDeps, type QoderTraeOneClickAuthInput, type QoderTraeOneClickAuthResult, } from './qoderTraeCli';
//# sourceMappingURL=qoderTraeAuth.d.ts.map