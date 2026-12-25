"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isRealCheapFailure = isRealCheapFailure;
exports.isIneligibleNativeTask = isIneligibleNativeTask;
exports.evaluateNativeEscalation = evaluateNativeEscalation;
function isRealCheapFailure(f) {
    if (f.reason && /(env\/dep|api\/network|auth|config\/data|rate-limit|quota)/i.test(f.reason)) {
        return false;
    }
    if (typeof f.exitCode === 'number' && f.exitCode !== 0)
        return true;
    return f.failed === true || f.verifyFailed === true;
}
function isIneligibleNativeTask(input) {
    const kind = input.taskKind ?? 'unknown';
    if (kind === 'single_file' || kind === 'format' || kind === 'comments' || kind === 'docs') {
        return `TASK_KIND_NOT_ELIGIBLE:${kind}`;
    }
    if ((input.fileCount ?? 0) <= 1)
        return 'SINGLE_FILE_NOT_ELIGIBLE';
    if ((input.complexity ?? 'medium') === 'low')
        return 'LOW_COMPLEXITY_NOT_ELIGIBLE';
    if (!input.hasVerifyCmd)
        return 'NO_VERIFY_CMD';
    return null;
}
function evaluateNativeEscalation(input) {
    const routingMode = input.routingMode ?? 'external_cheap_first';
    const now = input.nowMs ?? Date.now();
    const checks = {};
    const cheapAttempts = Math.max(0, Number(input.priorCheapAttempts ?? 0));
    const realFailures = Math.max(0, typeof input.priorCheapFailureCount === 'number'
        ? input.priorCheapFailureCount
        : (input.priorCheapFailures ?? []).filter(isRealCheapFailure).length);
    const minCheap = Math.max(1, Number(input.minCheapAttempts ?? 2));
    const maxPerCommand = Math.max(1, Number(input.maxPerCommand ?? 1));
    const maxPerSession = Math.max(1, Number(input.maxPerSession ?? 2));
    const maxPerDay = Math.max(1, Number(input.maxPerDay ?? 5));
    const maxTokens = Math.max(1000, Number(input.maxTokensPerTask ?? 120000));
    const shareCap = Math.min(1, Math.max(0, Number(input.quotaShareCap ?? 0.15)));
    const totalTasks = Math.max(0, Number(input.totalTasksInWindow ?? 0));
    const nativeTasks = Math.max(0, Number(input.nativeTasksInWindow ?? 0));
    const turboActive = Boolean(input.turboGrant?.active &&
        (!input.turboGrant.expiresAt || input.turboGrant.expiresAt > now));
    const base = { checks };
    if (routingMode === 'external_only') {
        return {
            ...base,
            allowed: true,
            channel: 'external_cheap',
            billingDomain: 'external_cheap',
            tier: 'cheap',
            code: 'EXTERNAL_ONLY_ROUTE',
            reason: 'Routing mode external_only forbids native dispatch.',
            requiresLocalConfirmation: false,
        };
    }
    if (!input.nativeEnabled) {
        return {
            ...base,
            allowed: true,
            channel: 'external_cheap',
            billingDomain: 'external_cheap',
            tier: 'cheap',
            code: 'NATIVE_DISABLED_EXTERNAL_FIRST',
            reason: 'Native subagent is disabled; route to external cheap pool first.',
            requiresLocalConfirmation: false,
        };
    }
    // Manual override is local-user only; remote/agent confirmation is never enough.
    if (input.manualOverride) {
        const role = String(input.actorRole ?? 'unknown').toLowerCase();
        const localOk = input.localUserConfirmed === true && (role === 'local_user' || role === 'user' || role === 'local_ui');
        checks.local_override = localOk;
        if (!localOk) {
            return {
                ...base,
                allowed: true,
                channel: 'external_cheap',
                billingDomain: 'external_cheap',
                tier: 'cheap',
                code: 'POLICY_OVERRIDE_LOCAL_CONFIRM_REQUIRED',
                reason: 'Manual native override requires local user confirmation; using external cheap pool.',
                requiresLocalConfirmation: true,
            };
        }
    }
    const hardChecks = {
        per_command_budget: Number(input.usedPerCommand ?? 0) < maxPerCommand,
        per_session_budget: Number(input.usedPerSession ?? 0) < maxPerSession,
        per_day_budget: Number(input.usedPerDay ?? 0) < maxPerDay,
        token_budget: Number(input.estimatedTokens ?? 0) <= maxTokens,
        native_available: input.nativeAvailable !== false,
        native_not_cooling_down: input.nativeCooldown !== true,
        concurrency_free: input.nativeConcurrencyBusy !== true,
    };
    Object.assign(checks, hardChecks);
    const shareBlocked = !turboActive && totalTasks >= 10 && (nativeTasks + 1) / (totalTasks + 1) > shareCap;
    checks.quota_share_cap = !shareBlocked;
    const eligibilityCode = isIneligibleNativeTask(input);
    checks.task_eligible = eligibilityCode === null;
    const priorFailureOk = realFailures >= (input.requirePriorFailure === false ? 0 : minCheap);
    checks.prior_real_failures = priorFailureOk;
    const cheapAttemptsOk = cheapAttempts >= minCheap;
    checks.min_cheap_attempts = cheapAttemptsOk;
    const needsLadder = routingMode === 'external_cheap_first' || routingMode === 'native_first' || routingMode === 'native_only';
    const midRequired = routingMode === 'external_cheap_first' &&
        input.tryExternalMidBeforeNative !== false &&
        Number(input.priorExternalMidAttempts ?? 0) < 1;
    checks.external_mid_attempted = !midRequired;
    // Cheap/mid ladder is decided before native eligibility is checked.
    if (input.manualOverride && checks.local_override) {
        // fall through to hard checks only
    }
    else if (needsLadder && routingMode !== 'native_first' && routingMode !== 'native_only') {
        if (!cheapAttemptsOk) {
            return {
                ...base,
                allowed: true,
                channel: 'external_cheap',
                billingDomain: 'external_cheap',
                tier: 'cheap',
                code: 'EXTERNAL_CHEAP_FIRST',
                reason: 'External cheap pool must be tried before native escalation.',
                requiresLocalConfirmation: false,
            };
        }
        if (input.requirePriorFailure !== false && !priorFailureOk) {
            return {
                ...base,
                allowed: true,
                channel: 'external_cheap',
                billingDomain: 'external_cheap',
                tier: 'cheap',
                code: 'PRIOR_FAILURE_EVIDENCE_REQUIRED',
                reason: 'Native escalation requires real non-zero cheap failure evidence.',
                requiresLocalConfirmation: false,
            };
        }
        if (midRequired) {
            return {
                ...base,
                allowed: true,
                channel: 'external_mid',
                billingDomain: 'external_mid',
                tier: 'mid',
                code: 'EXTERNAL_MID_BUFFER',
                reason: 'Cheap attempts failed with evidence; try one external mid attempt before native pro.',
                requiresLocalConfirmation: false,
            };
        }
    }
    if (routingMode === 'native_first' || routingMode === 'native_only') {
        const hardOk = Object.values(hardChecks).every(Boolean);
        if (!hardOk) {
            if (routingMode === 'native_only') {
                return {
                    ...base,
                    allowed: false,
                    channel: 'antigravity_native',
                    billingDomain: 'antigravity_native',
                    tier: 'pro',
                    code: 'NATIVE_BUDGET_OR_POOL_BLOCKED',
                    reason: 'Native-only route blocked by budget, cooldown, concurrency or availability.',
                    requiresLocalConfirmation: false,
                };
            }
            return {
                ...base,
                allowed: true,
                channel: 'external_cheap',
                billingDomain: 'external_cheap',
                tier: 'cheap',
                code: 'NATIVE_FIRST_FALLBACK_EXTERNAL',
                reason: 'Native first unavailable; fallback to external cheap pool.',
                requiresLocalConfirmation: false,
            };
        }
    }
    else if (!eligibilityCode && !priorFailureOk) {
        return {
            ...base,
            allowed: true,
            channel: 'external_cheap',
            billingDomain: 'external_cheap',
            tier: 'cheap',
            code: 'PRIOR_FAILURE_EVIDENCE_REQUIRED',
            reason: 'Native escalation requires real non-zero cheap failure evidence.',
            requiresLocalConfirmation: false,
        };
    }
    else if (eligibilityCode) {
        return {
            ...base,
            allowed: true,
            channel: 'external_cheap',
            billingDomain: 'external_cheap',
            tier: 'cheap',
            code: eligibilityCode,
            reason: 'Task is not eligible for native pro escalation; keep using external workers.',
            requiresLocalConfirmation: false,
        };
    }
    const hardFailure = Object.entries(hardChecks).find(([, ok]) => !ok)?.[0];
    if (hardFailure) {
        const codeByCheck = {
            per_command_budget: 'NATIVE_MAX_PER_COMMAND',
            per_session_budget: 'NATIVE_MAX_PER_SESSION',
            per_day_budget: 'NATIVE_MAX_PER_DAY',
            token_budget: 'NATIVE_TOKEN_BUDGET_EXCEEDED',
            native_available: 'NATIVE_NOT_AVAILABLE',
            native_not_cooling_down: 'NATIVE_COOLDOWN_ACTIVE',
            concurrency_free: 'NATIVE_CONCURRENCY_BUSY',
        };
        return {
            ...base,
            allowed: true,
            channel: 'external_cheap',
            billingDomain: 'external_cheap',
            tier: 'cheap',
            code: codeByCheck[hardFailure] ?? `NATIVE_BLOCKED_${hardFailure.toUpperCase()}`,
            reason: `Native pro blocked by ${hardFailure}; route to external worker.`,
            requiresLocalConfirmation: false,
        };
    }
    if (shareBlocked) {
        return {
            ...base,
            allowed: true,
            channel: 'external_mid',
            billingDomain: 'external_mid',
            tier: 'mid',
            code: 'NATIVE_QUOTA_SHARE_CAP',
            reason: `Native share cap ${(shareCap * 100).toFixed(0)}% exceeded for rolling window.`,
            requiresLocalConfirmation: false,
        };
    }
    if (!input.escalationEnabled && !turboActive && !input.manualOverride) {
        return {
            ...base,
            allowed: true,
            channel: 'external_mid',
            billingDomain: 'external_mid',
            tier: 'mid',
            code: 'NATIVE_ESCALATION_DISABLED',
            reason: 'Native escalation is disabled by configuration.',
            requiresLocalConfirmation: false,
        };
    }
    return {
        ...base,
        allowed: true,
        channel: 'antigravity_native',
        billingDomain: 'antigravity_native',
        tier: 'pro',
        code: 'NATIVE_PRO_ELIGIBLE',
        reason: 'All evidence, eligibility and hard budget checks passed; native pro allowed.',
        requiresLocalConfirmation: false,
    };
}
//# sourceMappingURL=nativeEscalationPolicy.js.map