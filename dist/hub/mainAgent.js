"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.planMainAgentTakeover = exports.parseMainAgentTakeoverRequest = exports.normalizeMainAgentState = exports.normalizeMainAgentPath = exports.normalizeMainAgentOperatingMode = exports.normalizeMainAgentMaxTokens = exports.mainAgentOwnerKey = exports.listMainAgentCandidates = exports.evaluateMainAgentPermissions = exports.deriveDefaultMainAgentState = exports.createDefaultMainAgentState = exports.createDefaultMainAgentPermissions = exports.collectMainAgentSelectedModels = exports.buildMainAgentView = exports.buildMainAgentCompactReturn = exports.assertMainAgentPacketDispatchAllowed = exports.MAIN_AGENT_MAX_RETURN_TOKENS = exports.MAIN_AGENT_MIN_RETURN_TOKENS = exports.DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS = exports.MAIN_AGENT_STATE_VERSION = void 0;
/**
 * REQ-015 MVP2+ 鈥?unified MainAgent role, lossless subagent -> main takeover,
 * packet-only operating mode and context-minimized returns.
 *
 * Pure logic + persistence normalizers (no network / CLI / Electron imports).
 * Reuses Contract v1 guards/compaction helpers and never bypasses Solo/DeepSeek guards.
 */
const contextCompactor_1 = require("./contextCompactor");
exports.MAIN_AGENT_STATE_VERSION = 1;
exports.DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS = contextCompactor_1.DEFAULT_COMPACT_RETURN_MAX_TOKENS;
exports.MAIN_AGENT_MIN_RETURN_TOKENS = 64;
exports.MAIN_AGENT_MAX_RETURN_TOKENS = 3200;
const MAX_OPEN_TASKS = 64;
const MAX_WRITE_DOMAINS = 64;
const MAX_DECISIONS = 24;
const MAX_DECISION_CHARS = 400;
const THINKING_LEVELS = ['off', 'low', 'medium', 'high'];
const PERMISSION_LEVEL = {
    plan: 0,
    default: 1,
    acceptEdits: 2,
    dontAsk: 2,
    auto: 2,
    bypassPermissions: 3,
};
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function str(value) {
    return typeof value === 'string' ? value.trim() : '';
}
function finiteInt(value, fallback = 0) {
    const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
    return n;
}
var stateStore_1 = require("./stateStore");
Object.defineProperty(exports, "assertMainAgentPacketDispatchAllowed", { enumerable: true, get: function () { return stateStore_1.assertMainAgentPacketDispatchAllowed; } });
Object.defineProperty(exports, "buildMainAgentCompactReturn", { enumerable: true, get: function () { return stateStore_1.buildMainAgentCompactReturn; } });
Object.defineProperty(exports, "buildMainAgentView", { enumerable: true, get: function () { return stateStore_1.buildMainAgentView; } });
Object.defineProperty(exports, "collectMainAgentSelectedModels", { enumerable: true, get: function () { return stateStore_1.collectMainAgentSelectedModels; } });
Object.defineProperty(exports, "createDefaultMainAgentPermissions", { enumerable: true, get: function () { return stateStore_1.createDefaultMainAgentPermissions; } });
Object.defineProperty(exports, "createDefaultMainAgentState", { enumerable: true, get: function () { return stateStore_1.createDefaultMainAgentState; } });
Object.defineProperty(exports, "deriveDefaultMainAgentState", { enumerable: true, get: function () { return stateStore_1.deriveDefaultMainAgentState; } });
Object.defineProperty(exports, "evaluateMainAgentPermissions", { enumerable: true, get: function () { return stateStore_1.evaluateMainAgentPermissions; } });
Object.defineProperty(exports, "listMainAgentCandidates", { enumerable: true, get: function () { return stateStore_1.listMainAgentCandidates; } });
Object.defineProperty(exports, "mainAgentOwnerKey", { enumerable: true, get: function () { return stateStore_1.mainAgentOwnerKey; } });
Object.defineProperty(exports, "normalizeMainAgentMaxTokens", { enumerable: true, get: function () { return stateStore_1.normalizeMainAgentMaxTokens; } });
Object.defineProperty(exports, "normalizeMainAgentOperatingMode", { enumerable: true, get: function () { return stateStore_1.normalizeMainAgentOperatingMode; } });
Object.defineProperty(exports, "normalizeMainAgentPath", { enumerable: true, get: function () { return stateStore_1.normalizeMainAgentPath; } });
Object.defineProperty(exports, "normalizeMainAgentState", { enumerable: true, get: function () { return stateStore_1.normalizeMainAgentState; } });
Object.defineProperty(exports, "parseMainAgentTakeoverRequest", { enumerable: true, get: function () { return stateStore_1.parseMainAgentTakeoverRequest; } });
Object.defineProperty(exports, "planMainAgentTakeover", { enumerable: true, get: function () { return stateStore_1.planMainAgentTakeover; } });
//# sourceMappingURL=mainAgent.js.map