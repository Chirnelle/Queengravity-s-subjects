"use strict";
/**
 * Plan A Step 1 — Pure-code orchestrator contracts (frozen).
 *
 * Zero Electron / network / filesystem dependencies beyond pure types.
 * All modules under `src/hub/orchestrator/` are deterministic and injectable.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.OrchestratorKernelCrashError = exports.OrchestratorValidationError = exports.OrchestratorError = exports.TIER_POOL_EXHAUSTED = exports.ORCH_RESUME_INVALID = exports.ORCH_RUN_NOT_FOUND = exports.ORCH_MANIFEST_INVALID = exports.ORCH_TIER_POOL_EXHAUSTED = exports.ORCH_TASK_SPEC_INVALID = exports.ORCH_INVALID_TASK_ID = exports.ORCH_WRITE_DOMAIN_INVALID = exports.ORCH_DUPLICATE_TASK = exports.ORCH_UNKNOWN_DEP = exports.ORCH_DAG_CYCLE = exports.WORKER_TIERS = void 0;
exports.workerTierRank = workerTierRank;
exports.isWorkerTier = isWorkerTier;
exports.createEmptyRunStats = createEmptyRunStats;
exports.WORKER_TIERS = ['tier_reasoning', 'tier_standard', 'tier_fast'];
/** Higher number = stronger tier. Never downgrade a task to a lower rank. */
function workerTierRank(tier) {
    switch (tier) {
        case 'tier_reasoning':
            return 3;
        case 'tier_standard':
            return 2;
        case 'tier_fast':
            return 1;
        default:
            return 0;
    }
}
function isWorkerTier(value) {
    return typeof value === 'string' && exports.WORKER_TIERS.includes(value);
}
function createEmptyRunStats(total = 0) {
    return {
        total,
        done: 0,
        escalated: 0,
        skipped: 0,
        workerSwitches: 0,
        logicFailures: 0,
        reviewRejects: 0,
        workerFaults: 0,
        mainWakeups: 0,
        rpcRounds: 0,
        bytesReturnedToMain: 0,
        savedTokensEst: 0,
    };
}
exports.ORCH_DAG_CYCLE = 'ORCH_DAG_CYCLE';
exports.ORCH_UNKNOWN_DEP = 'ORCH_UNKNOWN_DEP';
exports.ORCH_DUPLICATE_TASK = 'ORCH_DUPLICATE_TASK';
exports.ORCH_WRITE_DOMAIN_INVALID = 'ORCH_WRITE_DOMAIN_INVALID';
exports.ORCH_INVALID_TASK_ID = 'ORCH_INVALID_TASK_ID';
exports.ORCH_TASK_SPEC_INVALID = 'ORCH_TASK_SPEC_INVALID';
exports.ORCH_TIER_POOL_EXHAUSTED = 'ORCH_TIER_POOL_EXHAUSTED';
exports.ORCH_MANIFEST_INVALID = 'ORCH_MANIFEST_INVALID';
exports.ORCH_RUN_NOT_FOUND = 'ORCH_RUN_NOT_FOUND';
exports.ORCH_RESUME_INVALID = 'ORCH_RESUME_INVALID';
exports.TIER_POOL_EXHAUSTED = 'TIER_POOL_EXHAUSTED';
class OrchestratorError extends Error {
    constructor(code, message, details) {
        super(message);
        this.name = 'OrchestratorError';
        this.code = code;
        this.details = details;
    }
}
exports.OrchestratorError = OrchestratorError;
class OrchestratorValidationError extends OrchestratorError {
    constructor(code, message, details) {
        super(code, message, details);
        this.name = 'OrchestratorValidationError';
    }
}
exports.OrchestratorValidationError = OrchestratorValidationError;
/** Test-only hook to simulate an abrupt process crash between persist points. */
class OrchestratorKernelCrashError extends Error {
    constructor(message = 'Simulated orchestrator kernel crash') {
        super(message);
        this.isSimulatedCrash = true;
        this.name = 'OrchestratorKernelCrashError';
    }
}
exports.OrchestratorKernelCrashError = OrchestratorKernelCrashError;
//# sourceMappingURL=types.js.map