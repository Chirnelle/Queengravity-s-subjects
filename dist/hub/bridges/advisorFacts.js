"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.ADVISOR_FACTS_TTL_SEC = exports.ADVISOR_FACTS_HARD_BYTES = exports.ADVISOR_FACTS_COMPACT_BYTES = void 0;
exports.redactAdvisorText = redactAdvisorText;
exports.buildBossFacts = buildBossFacts;
/**
 * REQ-010 — BossFactsV1 builder for Gemini-Advisor.
 *
 * - Compact target: <= 8KB UTF-8; hard cap <= 16KB.
 * - Trims in strict order: planningDigest -> recentExecutions -> dirtySummary.
 * - Redacts secrets, tokens, and absolute local paths before leaving the Hub.
 */
const node_crypto_1 = require("node:crypto");
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const contractV1_1 = require("../contractV1");
const advisorSnapshot_1 = require("./advisorSnapshot");
exports.ADVISOR_FACTS_COMPACT_BYTES = 8 * 1024;
exports.ADVISOR_FACTS_HARD_BYTES = 16 * 1024;
exports.ADVISOR_FACTS_TTL_SEC = 900;
function redactAdvisorText(input, opts = {}) {
    let text = (0, contractV1_1.sanitizeContractText)(input == null ? '' : String(input));
    if (opts.workspacePath) {
        const resolved = path.resolve(opts.workspacePath);
        text = text.split(resolved).join('<workspace>');
        text = text.split(opts.workspacePath).join('<workspace>');
    }
    const home = os.homedir();
    if (home)
        text = text.split(home).join('~');
    text = text
        .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]')
        .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_KEY]')
        .replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, '[REDACTED_TOKEN]')
        .replace(/\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi, 'Bearer [REDACTED_TOKEN]')
        .replace(/\b(local_token|api[_-]?key|authorization|password|secret)\b\s*[:=]\s*['"]?[A-Za-z0-9._\-+/=]{8,}['"]?/gi, '$1=[REDACTED_SECRET]')
        .replace(/\b[A-Za-z]:\\[^\s"'<>|]+/g, '<local-path>')
        .replace(/([\s"'(])\/(?:Users|home|root|var|opt|etc)\/[^\s"'<>|]+/g, '$1<local-path>')
        .replace(/\\\\[^\s"'<>|]+/g, '<local-path>');
    if (opts.maxChars && text.length > opts.maxChars) {
        text = `${text.slice(0, Math.max(0, opts.maxChars - 1))}…`;
    }
    return text;
}
function sanitizeDeep(value, workspacePath, maxString = 4000) {
    if (typeof value === 'string')
        return redactAdvisorText(value, { workspacePath, maxChars: maxString });
    if (typeof value === 'number' || typeof value === 'boolean' || value === null)
        return value;
    if (Array.isArray(value))
        return value.map((item) => sanitizeDeep(item, workspacePath, maxString));
    if (value && typeof value === 'object') {
        const out = {};
        for (const [key, item] of Object.entries(value)) {
            out[redactAdvisorText(key, { workspacePath, maxChars: 120 })] = sanitizeDeep(item, workspacePath, maxString);
        }
        return out;
    }
    return null;
}
function byteLength(value) {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
}
function buildBossFacts(input) {
    const nowMs = input.now ?? Date.now();
    const workspacePath = path.resolve(input.workspacePath);
    const effective = input.store.getEffectiveState(input.sessionId);
    const archMode = effective.architecture?.mode ?? 'demiurge';
    const soloActive = archMode === 'solo' || (0, contractV1_1.isSoloModeActive)({ env: input.env ?? process.env, dirs: [workspacePath] });
    const policy = (0, contractV1_1.resolveArchitecturePolicy)(effective.architecture);
    const configs = input.store.getConfigs();
    const providerCfgById = new Map(configs.providers.providers.map((p) => [p.id, p]));
    const eligibleApiProviders = input.store
        .getVisibleProviders()
        .filter((p) => p.driver === 'api_agent' && p.configured)
        .slice(0, 20)
        .map((p) => ({
        id: redactAdvisorText(p.id, { workspacePath, maxChars: 120 }),
        apiFormat: providerCfgById.get(p.id)?.api_format ?? 'openai',
        status: p.hasApiKey ? 'ready' : 'missing_key',
        freeModelsCount: Array.isArray(p.models) ? p.models.filter((m) => m.is_free === true).length : 0,
        selectedModel: p.models?.[0]?.id ? redactAdvisorText(p.models[0].id, { workspacePath, maxChars: 160 }) : null,
    }));
    const evidence = (0, advisorSnapshot_1.collectWorkspaceEvidence)(workspacePath);
    const recentExecutions = (input.recentExecutions ?? []).slice(0, 5).map((exec) => ({
        id: redactAdvisorText(exec.id, { workspacePath, maxChars: 120 }),
        status: redactAdvisorText(exec.status, { workspacePath, maxChars: 32 }),
        ...(exec.changedPaths
            ? {
                changedPaths: exec.changedPaths
                    .slice(0, 50)
                    .map((p) => redactAdvisorText(p, { workspacePath, maxChars: 300 })),
            }
            : {}),
        ...(exec.diffHash ? { diffHash: redactAdvisorText(exec.diffHash, { workspacePath, maxChars: 80 }) } : {}),
        ...(exec.failureCode
            ? { failureCode: redactAdvisorText(exec.failureCode, { workspacePath, maxChars: 80 }) }
            : {}),
        ...(exec.summary ? { summary: redactAdvisorText(exec.summary, { workspacePath, maxChars: 240 }) } : {}),
        ...(exec.at ? { at: exec.at } : {}),
    }));
    const factsBody = {
        version: 1,
        runtime: {
            workspaceId: (0, advisorSnapshot_1.computeWorkspaceId)(workspacePath),
            sessionId: input.sessionId
                ? redactAdvisorText(input.sessionId, { workspacePath, maxChars: 128 })
                : null,
            architectureMode: archMode,
            soloActive,
            dispatchOnly: policy.dispatchOnly === true,
            hubInstance: redactAdvisorText(input.instance, { workspacePath, maxChars: 120 }),
        },
        bridge: {
            enabled: input.bridgeStatus.enabled,
            state: input.bridgeStatus.state,
            allowWriteEdits: input.bridgeStatus.allowWriteEdits,
            activeDirectiveId: input.bridgeStatus.activeDirectiveId
                ? redactAdvisorText(input.bridgeStatus.activeDirectiveId, { workspacePath, maxChars: 120 })
                : null,
            consecutiveFailures: input.bridgeStatus.consecutiveFailures,
            maxHops: input.bridgeStatus.maxHops,
            lastError: input.bridgeStatus.lastError
                ? redactAdvisorText(input.bridgeStatus.lastError, { workspacePath, maxChars: 400 })
                : null,
        },
        routingAndPool: {
            routingMode: effective.routing.allowAgentPickEngine === false ? 'locked' : 'auto',
            lockedTarget: redactAdvisorText(effective.routing.lockedTarget || 'auto', {
                workspacePath,
                maxChars: 160,
            }),
            providerPriority: sanitizeDeep(effective.providerPriority ?? effective.routing.paidFamilyOrder ?? null, workspacePath, 120),
            disabledProviders: (effective.disabledProviders ?? [])
                .slice(0, 40)
                .map((p) => redactAdvisorText(p, { workspacePath, maxChars: 100 })),
            eligibleApiProviders,
        },
        workspaceEvidence: {
            snapshotHash: evidence.snapshotHash,
            gitBranch: evidence.gitBranch
                ? redactAdvisorText(evidence.gitBranch, { workspacePath, maxChars: 120 })
                : null,
            gitHeadShort: evidence.gitHeadShort
                ? redactAdvisorText(evidence.gitHeadShort, { workspacePath, maxChars: 40 })
                : null,
            dirtySummary: {
                count: evidence.dirtySummary.count,
                files: evidence.dirtySummary.files.map((f) => redactAdvisorText(f, { workspacePath, maxChars: 300 })),
            },
            planningDigest: {
                brief: evidence.planningDigest.brief != null
                    ? redactAdvisorText(evidence.planningDigest.brief, { workspacePath, maxChars: 800 })
                    : null,
                currentPhase: evidence.planningDigest.currentPhase != null
                    ? redactAdvisorText(evidence.planningDigest.currentPhase, { workspacePath, maxChars: 800 })
                    : null,
            },
        },
        recentExecutions,
        guardrails: {
            writeDomainWhitelist: true,
            allowShell: false,
            cliWriteForbidden: true,
            maxHops: 5,
            maxTurns: 8,
            maxWallTimeMs: 300000,
            allowUnattendedExecutor: input.allowUnattendedExecutor === true,
            managerMode: input.managerMode ?? 'main_agent_required',
        },
    };
    const working = sanitizeDeep(factsBody, workspacePath, 4000);
    const trimOnce = () => {
        if (byteLength(working) <= exports.ADVISOR_FACTS_COMPACT_BYTES)
            return false;
        // 1. Trim planningDigest first.
        const planning = working.workspaceEvidence?.planningDigest;
        if (planning) {
            if (typeof planning.brief === 'string' && planning.brief.length > 240) {
                planning.brief = `${planning.brief.slice(0, 239)}…`;
                return true;
            }
            if (typeof planning.currentPhase === 'string' && planning.currentPhase.length > 240) {
                planning.currentPhase = `${planning.currentPhase.slice(0, 239)}…`;
                return true;
            }
            if (typeof planning.brief === 'string') {
                planning.brief = null;
                return true;
            }
            if (typeof planning.currentPhase === 'string') {
                planning.currentPhase = null;
                return true;
            }
            delete working.workspaceEvidence.planningDigest;
            return true;
        }
        // 2. Drop oldest recentExecutions entries.
        if (Array.isArray(working.recentExecutions) && working.recentExecutions.length > 0) {
            working.recentExecutions.pop();
            return true;
        }
        // 3. Shrink dirtySummary.files.
        const dirty = working.workspaceEvidence?.dirtySummary;
        if (dirty && Array.isArray(dirty.files) && dirty.files.length > 0) {
            dirty.files = dirty.files.slice(0, Math.max(0, Math.floor(dirty.files.length / 2)));
            return true;
        }
        // 4. Shrink eligibleApiProviders.
        const eligible = working.routingAndPool?.eligibleApiProviders;
        if (Array.isArray(eligible) && eligible.length > 1) {
            eligible.length = Math.max(1, Math.floor(eligible.length / 2));
            return true;
        }
        // 5. Drop providerPriority details.
        if (working.routingAndPool && working.routingAndPool.providerPriority !== null) {
            working.routingAndPool.providerPriority = null;
            return true;
        }
        return false;
    };
    let guard = 0;
    while (byteLength(working) > exports.ADVISOR_FACTS_COMPACT_BYTES && guard < 80) {
        guard += 1;
        if (!trimOnce())
            break;
    }
    if (byteLength(working) > exports.ADVISOR_FACTS_HARD_BYTES) {
        working.recentExecutions = [];
        if (working.workspaceEvidence) {
            working.workspaceEvidence.dirtySummary = {
                count: working.workspaceEvidence.dirtySummary?.count ?? 0,
                files: [],
            };
        }
        working.routingAndPool.eligibleApiProviders = working.routingAndPool.eligibleApiProviders.slice(0, 3);
        working.routingAndPool.providerPriority = null;
    }
    const factsSha256 = (0, node_crypto_1.createHash)('sha256')
        .update(JSON.stringify(working), 'utf8')
        .digest('hex');
    const meta = {
        version: 1,
        factsId: `facts_${(0, node_crypto_1.randomUUID)()}`,
        factsSha256,
        generatedAt: new Date(nowMs).toISOString(),
        ttlSec: exports.ADVISOR_FACTS_TTL_SEC,
        age_sec: 0,
        stale: false,
    };
    return { ...working, meta };
}
//# sourceMappingURL=advisorFacts.js.map