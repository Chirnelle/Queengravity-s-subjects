"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.verifyWorkerReceipt = exports.normalizeActorRole = exports.isBossStrictActive = exports.evaluateBossConstraint = exports.computeReceiptSha256 = exports.classifyToolAction = exports.WORKBUDDY_NATIVE_FALLBACK_WARNING = void 0;
exports.evaluatePolicy = evaluatePolicy;
exports.evaluateNativeSubagentPolicy = evaluateNativeSubagentPolicy;
const routingPlan_1 = require("./routingPlan");
/**
 * Two-layer policy: (1) global routing lock, (2) WorkBuddy model lock + whitelist.
 */
function evaluatePolicy(state, configs, request) {
    const plan = (0, routingPlan_1.resolveRoutingPlan)({
        channel: 'hub_mcp',
        tool: request.tool,
        subagentKey: request.subagentKey,
        engine: request.engine,
        tier: request.tier,
        workbuddyModel: request.workbuddyModel,
        estimatedTokens: 0,
        visibleProviderIds: new Set(configs.providers.providers.map((p) => p.id)),
        cliReady: true,
        workbuddyModels: request.workbuddyModels,
        now: request.now,
        ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    }, state, configs);
    const { scopeSource: _scopeSource, skipped: _skipped, ...decision } = plan.decisionMeta;
    return decision;
}
/** Kept for export compatibility; the native guard no longer emits this warning. */
exports.WORKBUDDY_NATIVE_FALLBACK_WARNING = 'WorkBuddy CLI locked -> falling back to Workhorse for native subagent';
const NATIVE_CLI_LOCK_REASON = (target) => `Routing locked to CLI source (${target}); use delegate_heavy_subagent instead.`;
/**
 * Native `invoke_subagent` guard, converged on the unified routing plan.
 * CLI-source locks are rejected; broad tiers and unlocked defaults stay allowed.
 */
function evaluateNativeSubagentPolicy(state, selector, configs, sessionId) {
    const plan = (0, routingPlan_1.resolveRoutingPlan)({
        channel: 'native_subagent',
        selector,
        estimatedTokens: 0,
        cliReady: true,
        ...(sessionId ? { sessionId } : {}),
    }, state, configs);
    const { scope, decisionMeta } = plan;
    if (decisionMeta.rejectedCode === 'SOLO_MODE_ACTIVE') {
        return {
            allowed: false,
            reason: decisionMeta.reason,
            resolvedTarget: scope.target,
            ...(decisionMeta.hint ? { hint: decisionMeta.hint } : {}),
        };
    }
    if (decisionMeta.rejectedCode === 'POLICY_DISABLED') {
        return {
            allowed: false,
            reason: decisionMeta.reason,
            resolvedTarget: scope.target,
        };
    }
    if (decisionMeta.rejectedCode === 'LOCKED_TARGET_COOLDOWN') {
        return {
            allowed: false,
            reason: decisionMeta.reason,
            resolvedTarget: scope.target,
            ...(decisionMeta.hint ? { hint: decisionMeta.hint } : {}),
            ...(decisionMeta.suggestedAction ? { suggestedAction: decisionMeta.suggestedAction } : {}),
        };
    }
    const directPlan = (0, routingPlan_1.resolveRoutingPlan)({
        channel: 'native_subagent',
        selector,
        engine: selector,
        estimatedTokens: 0,
        cliReady: true,
        ...(sessionId ? { sessionId } : {}),
    }, state, configs);
    if (directPlan.decisionMeta.rejectedCode === 'SOLO_MODE_ACTIVE') {
        return {
            allowed: false,
            reason: directPlan.decisionMeta.reason,
            resolvedTarget: directPlan.scope.target,
            ...(directPlan.decisionMeta.hint ? { hint: directPlan.decisionMeta.hint } : {}),
        };
    }
    if (directPlan.decisionMeta.rejectedCode === 'POLICY_DISABLED') {
        return {
            allowed: false,
            reason: directPlan.decisionMeta.reason,
            resolvedTarget: directPlan.scope.target,
        };
    }
    if (directPlan.scope.isCliSingleLock) {
        return {
            allowed: false,
            reason: directPlan.decisionMeta.reason || NATIVE_CLI_LOCK_REASON(directPlan.scope.target),
            resolvedTarget: directPlan.scope.target,
        };
    }
    if (scope.isCliSingleLock) {
        return {
            allowed: false,
            reason: decisionMeta.reason || NATIVE_CLI_LOCK_REASON(scope.target),
            resolvedTarget: scope.target,
        };
    }
    if (scope.source === 'global_lock' || scope.source === 'subagent_lock') {
        return { allowed: true, resolvedTarget: scope.target };
    }
    if (scope.strategy === 'free_then_cheap') {
        return { allowed: true, resolvedTarget: 'tier:free_then_cheap' };
    }
    return { allowed: true, resolvedTarget: selector };
}
var bossPolicy_1 = require("./bossPolicy");
Object.defineProperty(exports, "classifyToolAction", { enumerable: true, get: function () { return bossPolicy_1.classifyToolAction; } });
Object.defineProperty(exports, "computeReceiptSha256", { enumerable: true, get: function () { return bossPolicy_1.computeReceiptSha256; } });
Object.defineProperty(exports, "evaluateBossConstraint", { enumerable: true, get: function () { return bossPolicy_1.evaluateBossConstraint; } });
Object.defineProperty(exports, "isBossStrictActive", { enumerable: true, get: function () { return bossPolicy_1.isBossStrictActive; } });
Object.defineProperty(exports, "normalizeActorRole", { enumerable: true, get: function () { return bossPolicy_1.normalizeActorRole; } });
Object.defineProperty(exports, "verifyWorkerReceipt", { enumerable: true, get: function () { return bossPolicy_1.verifyWorkerReceipt; } });
//# sourceMappingURL=policyGuard.js.map