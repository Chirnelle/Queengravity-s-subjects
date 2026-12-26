"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isRelativePathWithin = isRelativePathWithin;
exports.createAdvisorDirectiveExecutor = createAdvisorDirectiveExecutor;
const config_1 = require("../config");
const contractV1_1 = require("../contractV1");
const fallbackRouter_1 = require("../fallbackRouter");
const routingPlan_1 = require("../routingPlan");
const workspaceLock_1 = require("../workspaceLock");
const apiAgent_1 = require("../drivers/apiAgent");
const advisorFacts_1 = require("./advisorFacts");
const advisorDirectiveBridge_1 = require("./advisorDirectiveBridge");
function normalizeRel(rel) {
    return rel.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}
function pathCompare(input) {
    const norm = normalizeRel(input);
    return process.platform === 'win32' ? norm.toLowerCase() : norm;
}
function isRelativePathWithin(rel, allowed) {
    const r = pathCompare(rel);
    const a = pathCompare(allowed);
    if (!a || a === '.')
        return true;
    return r === a || r.startsWith(`${a}/`);
}
function isDeepSeekCandidate(provider, modelId) {
    const pid = String(provider.id || '').toLowerCase();
    const mid = String(modelId || '').toLowerCase();
    return pid.includes('deepseek') || mid.includes('deepseek');
}
function createAdvisorDirectiveExecutor(deps) {
    const workspacePath = deps.workspacePath;
    const lock = deps.lock ?? new workspaceLock_1.WorkspaceLock();
    const env = deps.env ?? process.env;
    const resolveDeps = { env, ...(deps.resolveDeps ?? {}) };
    return async (input) => {
        const directive = input.directive;
        const allowWriteEdits = typeof deps.allowWriteEdits === 'function' ? deps.allowWriteEdits() === true : deps.allowWriteEdits === true;
        const effectiveState = deps.store.getEffectiveState(directive.sessionId);
        const archMode = effectiveState.architecture?.mode ?? 'demiurge';
        const policy = (0, contractV1_1.resolveArchitecturePolicy)(effectiveState.architecture);
        if (archMode === 'solo' || (0, contractV1_1.isSoloModeActive)({ env, dirs: [workspacePath] }) || policy.mode === 'solo') {
            return {
                ok: false,
                errorCode: 'SOLO_MODE_ACTIVE',
                summary: 'Solo mode is active; web directives cannot execute.',
            };
        }
        if (policy.mode !== 'boss') {
            return {
                ok: false,
                errorCode: 'BOSS_MODE_REQUIRED',
                summary: `Gemini-Advisor directive execution requires BOSS architecture (current: ${policy.mode}).`,
            };
        }
        if (directive.kind !== 'task_packet') {
            return {
                ok: false,
                errorCode: 'UNSUPPORTED_KIND',
                summary: `Directive kind "${directive.kind}" is not supported in phase 1.`,
            };
        }
        if (directive.allowShell === true) {
            return {
                ok: false,
                errorCode: 'SHELL_FORBIDDEN',
                summary: 'Shell execution is forbidden for web-sourced directives.',
            };
        }
        const isWrite = directive.permissionMode === 'acceptEdits';
        if (isWrite && !allowWriteEdits) {
            return {
                ok: false,
                errorCode: 'CLI_WRITE_FORBIDDEN',
                summary: 'Advisor bridge writes are disabled (allowWriteEdits=false).',
            };
        }
        let writeDomain;
        if (directive.writeDomain && directive.writeDomain.trim()) {
            const normalized = normalizeRel(directive.writeDomain);
            if ((0, advisorDirectiveBridge_1.isForbiddenDirectivePath)(normalized, workspacePath)) {
                return {
                    ok: false,
                    errorCode: 'FORBIDDEN_PATH',
                    summary: `writeDomain is forbidden or outside workspace: ${normalized}`,
                };
            }
            writeDomain = normalized;
        }
        const allowedWritePaths = [];
        if (Array.isArray(directive.allowedPaths)) {
            for (const raw of directive.allowedPaths) {
                if (typeof raw !== 'string' || !raw.trim())
                    continue;
                const normalized = normalizeRel(raw);
                if ((0, advisorDirectiveBridge_1.isForbiddenDirectivePath)(normalized, workspacePath)) {
                    return {
                        ok: false,
                        errorCode: 'FORBIDDEN_PATH',
                        summary: `allowedPaths entry is forbidden or outside workspace: ${(0, advisorFacts_1.redactAdvisorText)(normalized, { workspacePath, maxChars: 200 })}`,
                    };
                }
                allowedWritePaths.push(normalized);
            }
        }
        if (isWrite && !writeDomain && allowedWritePaths.length === 0) {
            return {
                ok: false,
                errorCode: 'FORBIDDEN_PATH',
                summary: 'Write directive must specify writeDomain or allowedPaths.',
            };
        }
        try {
            (0, contractV1_1.assertDispatchAllowed)({
                writeDomain: writeDomain ?? '.',
                allowedPaths: allowedWritePaths,
                maxTurns: 8,
            }, {
                env,
                dirs: [workspacePath],
                architectureState: effectiveState.architecture,
                architecturePolicy: policy,
            });
        }
        catch (error) {
            const code = error.code ?? 'ARCHITECTURE_MODE_BLOCKED';
            return {
                ok: false,
                errorCode: code,
                summary: (0, advisorFacts_1.redactAdvisorText)(error instanceof Error ? error.message : String(error), {
                    workspacePath,
                    maxChars: 600,
                }),
            };
        }
        const configs = deps.store.getConfigs();
        const visibleProviders = deps.store.getVisibleProviders();
        const visibleProviderIds = new Set(visibleProviders.filter((p) => p.configured || p.driver === 'cli_subagent').map((p) => p.id));
        const now = deps.now ? deps.now() : Date.now();
        const plan = (0, routingPlan_1.resolveRoutingPlan)({
            channel: 'hub_mcp',
            tool: 'delegate_heavy_subagent',
            estimatedTokens: (0, fallbackRouter_1.estimateRequestTokens)(input.wrappedPrompt),
            visibleProviderIds,
            cliReady: true,
            now,
            ...(directive.sessionId ? { sessionId: directive.sessionId } : {}),
        }, effectiveState, { providers: configs.providers, tiers: configs.tiers });
        if (!plan.allowed) {
            return {
                ok: false,
                errorCode: plan.decisionMeta.rejectedCode ?? 'NO_CANDIDATES',
                summary: (0, advisorFacts_1.redactAdvisorText)(plan.decisionMeta.reason || 'No eligible api_agent candidate for directive.', { workspacePath, maxChars: 600 }),
            };
        }
        const chosen = plan.candidates.find((candidate) => candidate.provider.driver === 'api_agent' &&
            !isDeepSeekCandidate(candidate.provider, candidate.model.id));
        if (!chosen) {
            return {
                ok: false,
                errorCode: 'NO_CANDIDATES',
                summary: 'No eligible non-DeepSeek api_agent candidate is available for directive execution.',
            };
        }
        const apiKey = (0, config_1.resolveProviderApiKey)(chosen.provider, resolveDeps);
        if (!apiKey) {
            return {
                ok: false,
                errorCode: 'CLI_NOT_CONFIGURED',
                summary: `Provider ${chosen.provider.id} has no API key.`,
            };
        }
        const maxWallMs = Math.max(5000, Math.min(300000, typeof directive.budget?.maxWallTimeMs === 'number' && Number.isFinite(directive.budget.maxWallTimeMs)
            ? Math.floor(directive.budget.maxWallTimeMs)
            : 120000));
        const maxTurns = Math.min(8, typeof policy.maxSubagentTurns === 'number' ? policy.maxSubagentTurns : 8);
        try {
            const apiResult = await lock.withLock(workspacePath, () => (0, apiAgent_1.runApiAgentTask)({
                provider: chosen.provider,
                model: chosen.model,
                apiKey,
                prompt: input.wrappedPrompt,
                injectReturnDirective: true,
                enableLocalTools: true,
                cwd: workspacePath,
                permissionMode: 'acceptEdits',
                readOnly: !isWrite,
                ...(isWrite && writeDomain ? { writeDomain } : {}),
                ...(isWrite && allowedWritePaths.length > 0 ? { allowedWritePaths } : {}),
                denyPath: (rel) => (0, advisorDirectiveBridge_1.isForbiddenDirectivePath)(rel, workspacePath),
                maxTurns,
                timeoutMs: maxWallMs,
                signal: input.signal,
                ...(deps.fetch ? { fetch: deps.fetch } : {}),
            }), { signal: input.signal, timeoutMs: 10000 });
            const modifiedPaths = (apiResult.modifiedFiles ?? []).map(normalizeRel).filter(Boolean);
            if (!isWrite && modifiedPaths.length > 0) {
                return {
                    ok: false,
                    errorCode: 'WRITE_FORBIDDEN_IN_PLAN',
                    summary: 'Read-only plan directive unexpectedly modified files.',
                    modifiedPaths,
                };
            }
            for (const mod of modifiedPaths) {
                if ((0, advisorDirectiveBridge_1.isForbiddenDirectivePath)(mod, workspacePath)) {
                    return {
                        ok: false,
                        errorCode: 'FORBIDDEN_PATH',
                        summary: `Modified path is forbidden: ${(0, advisorFacts_1.redactAdvisorText)(mod, { workspacePath, maxChars: 200 })}`,
                        modifiedPaths,
                    };
                }
                if (writeDomain && !isRelativePathWithin(mod, writeDomain)) {
                    return {
                        ok: false,
                        errorCode: 'FORBIDDEN_PATH',
                        summary: `Modified path is outside writeDomain "${writeDomain}": ${(0, advisorFacts_1.redactAdvisorText)(mod, { workspacePath, maxChars: 200 })}`,
                        modifiedPaths,
                    };
                }
                if (allowedWritePaths.length > 0 && !allowedWritePaths.some((allowed) => isRelativePathWithin(mod, allowed))) {
                    return {
                        ok: false,
                        errorCode: 'FORBIDDEN_PATH',
                        summary: `Modified path is outside allowedPaths: ${(0, advisorFacts_1.redactAdvisorText)(mod, { workspacePath, maxChars: 200 })}`,
                        modifiedPaths,
                    };
                }
            }
            return {
                ok: true,
                summary: (0, advisorFacts_1.redactAdvisorText)(apiResult.text || 'Directive completed.', {
                    workspacePath,
                    maxChars: 8000,
                }),
                ...(modifiedPaths.length > 0 ? { modifiedPaths } : {}),
            };
        }
        catch (error) {
            if (input.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
                const abortError = new Error('Directive execution aborted.');
                abortError.name = 'AbortError';
                throw abortError;
            }
            const message = error instanceof Error ? error.message : String(error);
            const code = error?.code ||
                (/lock/i.test(message) ? 'WORKSPACE_LOCK_FAILED' : 'EXECUTION_FAILED');
            return {
                ok: false,
                errorCode: String(code),
                summary: (0, advisorFacts_1.redactAdvisorText)(message, { workspacePath, maxChars: 800 }),
            };
        }
    };
}
//# sourceMappingURL=advisorExecutor.js.map