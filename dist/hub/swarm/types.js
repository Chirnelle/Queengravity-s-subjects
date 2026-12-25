"use strict";
/**
 * REQ-059 — Subject Harness Swarm types, policy defaults, and error codes.
 * Node stdlib only; no Electron imports.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.SWARM_EXCLUDED_DRIVERS = exports.SwarmError = exports.DEFAULT_SWARM_POLICY = void 0;
exports.isSwarmExcludedDriver = isSwarmExcludedDriver;
exports.normalizeSwarmPolicy = normalizeSwarmPolicy;
exports.DEFAULT_SWARM_POLICY = Object.freeze({
    exclusiveWrite: true,
    allowWorkerSpawn: false,
    maxParallel: 3,
    maxMembers: 6,
    maxHelpersPerWorker: 2,
    maxPingPongRounds: 3,
    maxMessages: 24,
    timeoutMs: 15 * 60 * 1000,
});
class SwarmError extends Error {
    constructor(code, message, options = {}) {
        super(message);
        this.name = 'SwarmError';
        this.code = code;
        this.status = options.status ?? 400;
        this.hint = options.hint;
        this.details = options.details;
    }
}
exports.SwarmError = SwarmError;
exports.SWARM_EXCLUDED_DRIVERS = new Set(['ide', 'ide_cdp']);
/** IDE-type subagents execute in external IDEs and are excluded from Swarm mode. */
function isSwarmExcludedDriver(driver, category) {
    if (typeof driver === 'string' && exports.SWARM_EXCLUDED_DRIVERS.has(driver.trim().toLowerCase())) {
        return true;
    }
    if (typeof category === 'string' && category.trim().toLowerCase() === 'ide') {
        return true;
    }
    return false;
}
function normalizeSwarmPolicy(raw) {
    const clamp = (val, fallback, min, max) => {
        const num = typeof val === 'number' && Number.isFinite(val) ? Math.floor(val) : fallback;
        return Math.max(min, Math.min(max, num));
    };
    return {
        exclusiveWrite: typeof raw?.exclusiveWrite === 'boolean' ? raw.exclusiveWrite : exports.DEFAULT_SWARM_POLICY.exclusiveWrite,
        allowWorkerSpawn: typeof raw?.allowWorkerSpawn === 'boolean' ? raw.allowWorkerSpawn : exports.DEFAULT_SWARM_POLICY.allowWorkerSpawn,
        maxParallel: clamp(raw?.maxParallel, exports.DEFAULT_SWARM_POLICY.maxParallel, 1, 6),
        maxMembers: clamp(raw?.maxMembers, exports.DEFAULT_SWARM_POLICY.maxMembers, 2, 8),
        maxHelpersPerWorker: clamp(raw?.maxHelpersPerWorker, exports.DEFAULT_SWARM_POLICY.maxHelpersPerWorker, 0, 4),
        maxPingPongRounds: clamp(raw?.maxPingPongRounds, exports.DEFAULT_SWARM_POLICY.maxPingPongRounds, 1, 6),
        maxMessages: clamp(raw?.maxMessages, exports.DEFAULT_SWARM_POLICY.maxMessages, 4, 100),
        timeoutMs: clamp(raw?.timeoutMs, exports.DEFAULT_SWARM_POLICY.timeoutMs, 10000, 30 * 60 * 1000),
    };
}
//# sourceMappingURL=types.js.map