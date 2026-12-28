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
exports.isProviderDisabled = exports.createDefaultTiersConfig = exports.createDefaultProvidersConfig = exports.HubStateStore = exports.MAX_PINNED_SLOTS = exports.MAIN_AGENT_MAX_RETURN_TOKENS = exports.MAIN_AGENT_MIN_RETURN_TOKENS = exports.DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS = exports.MAIN_AGENT_STATE_VERSION = void 0;
exports.normalizeMainAgentMaxTokens = normalizeMainAgentMaxTokens;
exports.normalizeMainAgentOperatingMode = normalizeMainAgentOperatingMode;
exports.normalizeMainAgentPath = normalizeMainAgentPath;
exports.mainAgentOwnerKey = mainAgentOwnerKey;
exports.createDefaultMainAgentPermissions = createDefaultMainAgentPermissions;
exports.createDefaultMainAgentState = createDefaultMainAgentState;
exports.deriveDefaultMainAgentState = deriveDefaultMainAgentState;
exports.normalizeMainAgentState = normalizeMainAgentState;
exports.collectMainAgentSelectedModels = collectMainAgentSelectedModels;
exports.listMainAgentCandidates = listMainAgentCandidates;
exports.buildMainAgentView = buildMainAgentView;
exports.evaluateMainAgentPermissions = evaluateMainAgentPermissions;
exports.parseMainAgentTakeoverRequest = parseMainAgentTakeoverRequest;
exports.planMainAgentTakeover = planMainAgentTakeover;
exports.assertMainAgentPacketDispatchAllowed = assertMainAgentPacketDispatchAllowed;
exports.buildMainAgentCompactReturn = buildMainAgentCompactReturn;
exports.getWorkbuddySourceState = getWorkbuddySourceState;
exports.cleanupProviderState = cleanupProviderState;
exports.readRuntimeFile = readRuntimeFile;
exports.writeRuntimeFile = writeRuntimeFile;
exports.removeRuntimeFile = removeRuntimeFile;
/**
 * Hub persistent state + runtime discovery file (Contract v1 §1, §3).
 * Node stdlib only; no Electron imports.
 */
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const node_crypto_1 = require("node:crypto");
const autoTune_1 = require("./autoTune");
const providerAvailability_1 = require("./providerAvailability");
const config_1 = require("./config");
Object.defineProperty(exports, "createDefaultProvidersConfig", { enumerable: true, get: function () { return config_1.createDefaultProvidersConfig; } });
Object.defineProperty(exports, "createDefaultTiersConfig", { enumerable: true, get: function () { return config_1.createDefaultTiersConfig; } });
const localModelLifecycle_1 = require("./localModelLifecycle");
const webTools_1 = require("./webTools");
const types_1 = require("./types");
const cliSubagent_1 = require("./drivers/cliSubagent");
const workbuddyProfiles_1 = require("./workbuddyProfiles");
const timezone_1 = require("./timezone");
const contextCompactor_1 = require("./contextCompactor");
const contextCompactor_2 = require("./contextCompactor");
const taskMetadata_1 = require("./taskMetadata");
const contractV1_1 = require("./contractV1");
const types_2 = require("./types");
exports.MAIN_AGENT_STATE_VERSION = 1;
exports.DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS = contextCompactor_2.DEFAULT_COMPACT_RETURN_MAX_TOKENS;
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
function clampReturnTokens(value, fallback) {
    const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
    const base = Number.isFinite(n) ? n : exports.DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS;
    return Math.max(exports.MAIN_AGENT_MIN_RETURN_TOKENS, Math.min(exports.MAIN_AGENT_MAX_RETURN_TOKENS, base));
}
function normalizeMainAgentMaxTokens(value, fallback = exports.DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS) {
    return clampReturnTokens(value, clampReturnTokens(fallback, exports.DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS));
}
function normalizeMainAgentOperatingMode(value) {
    if (typeof value !== 'string')
        return null;
    const normalized = value.trim().toLowerCase();
    if (normalized === 'direct')
        return 'direct';
    if (normalized === 'packet_only' || normalized === 'packet-only' || normalized === 'packetonly') {
        return 'packet_only';
    }
    return null;
}
function isPermissionMode(value) {
    return typeof value === 'string' && types_2.WORKBUDDY_PERMISSION_MODES.includes(value);
}
function redactAgentText(text) {
    const source = (0, contractV1_1.sanitizeContractText)(typeof text === 'string' ? text : String(text ?? ''));
    return source
        .replace(/\b(?:sk|pk|ghp|gho|xox[baprs])-[A-Za-z0-9_-]{8,}\b/g, '[redacted-secret]')
        .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, 'Bearer [redacted]')
        .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1$2[redacted]');
}
function boundedSummary(text, maxTokens) {
    const safe = redactAgentText(text);
    if (!safe.trim())
        return '';
    return (0, contractV1_1.summarizeContractText)(safe, maxTokens);
}
function normalizeMainAgentPath(value) {
    return String(value ?? '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/\/+$/, '');
}
function pathCompareKey(p) {
    const normalized = normalizeMainAgentPath(p);
    return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
}
function normalizePathList(value) {
    if (!Array.isArray(value))
        return [];
    const seen = new Set();
    const out = [];
    for (const item of value) {
        const normalized = normalizeMainAgentPath(item);
        if (!normalized)
            continue;
        const key = pathCompareKey(normalized);
        if (seen.has(key))
            continue;
        seen.add(key);
        out.push(normalized);
    }
    return out;
}
function pathCoveredBy(candidate, allowed) {
    const target = pathCompareKey(candidate);
    if (!target)
        return true;
    return allowed.some((base) => {
        const prefix = pathCompareKey(base);
        if (!prefix)
            return false;
        return target === prefix || target.startsWith(`${prefix}/`);
    });
}
function mainAgentOwnerKey(identity) {
    return `main:${str(identity.providerId) || 'unknown'}:${str(identity.modelId) || 'default'}`;
}
function createDefaultMainAgentPermissions() {
    return { mode: 'acceptEdits', grantedPaths: [], bypassReauthorized: false };
}
function createDefaultMainAgentState(seed = {}) {
    const modelId = str(seed.modelId) || 'deepseek-chat';
    const active = {
        role: 'main',
        providerId: 'deepseek',
        modelId,
        label: `DeepSeek ${modelId}`,
        driver: 'orchestrator',
        ...(seed.thinkingLevel ? { thinkingLevel: seed.thinkingLevel } : {}),
        ...(seed.sessionId ? { sessionId: seed.sessionId } : {}),
        ...(seed.cwd ? { cwd: normalizeMainAgentPath(seed.cwd) } : {}),
    };
    return {
        version: exports.MAIN_AGENT_STATE_VERSION,
        operatingMode: 'direct',
        active,
        openTasks: [],
        decisions: [],
        writeDomains: [],
        permissions: createDefaultMainAgentPermissions(),
        compactedSummary: '',
        compactedTokens: 0,
        maxReturnTokens: exports.DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS,
        handoffCount: 0,
    };
}
function deriveDefaultMainAgentState(hubState) {
    const model = str(hubState.deepseek?.selectedModel) || 'deepseek-chat';
    const thinking = hubState.deepseek?.thinkingLevel;
    return createDefaultMainAgentState({
        modelId: model,
        ...(isThinkingLevel(thinking) ? { thinkingLevel: thinking } : {}),
    });
}
function normalizeIdentity(raw, fallback, forcedRole) {
    const obj = isRecord(raw) ? raw : {};
    const providerId = str(obj.providerId) || fallback.providerId;
    const modelId = str(obj.modelId) || fallback.modelId;
    const roleRaw = str(obj.role);
    const role = forcedRole ?? (roleRaw === 'subagent' || roleRaw === 'standby' ? roleRaw : 'main');
    const driverRaw = str(obj.driver);
    const driver = driverRaw === 'api_agent' || driverRaw === 'cli_subagent' || driverRaw === 'native' || driverRaw === 'orchestrator' ? driverRaw : fallback.driver;
    const label = str(obj.label) ? redactAgentText(str(obj.label)).slice(0, 160) : fallback.label;
    const thinking = isThinkingLevel(obj.thinkingLevel) ? obj.thinkingLevel : fallback.thinkingLevel;
    const sessionId = str(obj.sessionId) || fallback.sessionId;
    const cwd = normalizeMainAgentPath(obj.cwd) || fallback.cwd;
    const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? Math.floor(obj.updatedAt) : fallback.updatedAt;
    return {
        role,
        providerId,
        modelId,
        ...(label ? { label } : {}),
        ...(driver ? { driver } : {}),
        ...(thinking ? { thinkingLevel: thinking } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(cwd ? { cwd } : {}),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
    };
}
function normalizeOpenTasks(raw) {
    if (!Array.isArray(raw))
        return [];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
        if (!isRecord(item))
            continue;
        const taskId = str(item.taskId);
        if (!taskId || seen.has(taskId))
            continue;
        seen.add(taskId);
        const packetId = str(item.packetId);
        const title = str(item.title);
        const status = str(item.status);
        const providerId = str(item.providerId);
        const modelId = str(item.modelId);
        const sessionId = str(item.sessionId);
        const writeDomain = normalizeMainAgentPath(item.writeDomain);
        const tool = item.tool === 'offload_fast_task' || item.tool === 'delegate_heavy_subagent' ? item.tool : undefined;
        const tier = str(item.tier);
        const updatedAt = typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? Math.floor(item.updatedAt) : undefined;
        out.push({
            taskId,
            ...(packetId ? { packetId } : {}),
            ...(title ? { title: redactAgentText(title).slice(0, 200) } : {}),
            ...(status ? { status } : {}),
            ...(providerId ? { providerId } : {}),
            ...(modelId ? { modelId } : {}),
            ...(sessionId ? { sessionId } : {}),
            ...(writeDomain ? { writeDomain } : {}),
            ...(tool ? { tool } : {}),
            ...(tier ? { tier } : {}),
            ...(updatedAt !== undefined ? { updatedAt } : {}),
        });
        if (out.length >= MAX_OPEN_TASKS)
            break;
    }
    return out;
}
function normalizeWriteDomains(raw) {
    if (!Array.isArray(raw))
        return [];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
        if (!isRecord(item))
            continue;
        const cwd = normalizeMainAgentPath(item.cwd);
        const lockOwner = str(item.lockOwner);
        if (!cwd || !lockOwner)
            continue;
        const key = pathCompareKey(cwd);
        if (seen.has(key))
            continue;
        seen.add(key);
        const state = item.state === 'frozen' || item.state === 'released' ? item.state : 'held';
        const previousOwner = str(item.previousOwner);
        const transferredAt = typeof item.transferredAt === 'number' && Number.isFinite(item.transferredAt) ? Math.floor(item.transferredAt) : undefined;
        out.push({
            cwd,
            lockOwner,
            state,
            ...(previousOwner ? { previousOwner } : {}),
            ...(transferredAt !== undefined ? { transferredAt } : {}),
        });
        if (out.length >= MAX_WRITE_DOMAINS)
            break;
    }
    return out;
}
function normalizePermissions(raw) {
    const obj = isRecord(raw) ? raw : {};
    const mode = isPermissionMode(obj.mode) ? obj.mode : 'acceptEdits';
    return {
        mode,
        grantedPaths: normalizePathList(obj.grantedPaths),
        bypassReauthorized: obj.bypassReauthorized === true && mode === 'bypassPermissions',
    };
}
function normalizeDecisions(raw) {
    if (!Array.isArray(raw))
        return [];
    const out = [];
    for (const item of raw) {
        if (typeof item !== 'string')
            continue;
        const cleaned = redactAgentText(item).replace(/\s+/g, ' ').trim().slice(0, MAX_DECISION_CHARS);
        if (cleaned)
            out.push(cleaned);
    }
    return out.slice(-MAX_DECISIONS);
}
function normalizeCheckpoint(raw, fallback) {
    const obj = isRecord(raw) ? raw : {};
    const providerId = str(obj.providerId) || fallback.providerId;
    const modelId = str(obj.modelId) || fallback.modelId;
    const thinking = isThinkingLevel(obj.thinkingLevel) ? obj.thinkingLevel : fallback.thinkingLevel;
    const sessionId = str(obj.sessionId) || fallback.sessionId;
    const cwd = normalizeMainAgentPath(obj.cwd) || fallback.cwd;
    const promptRaw = typeof obj.prompt === 'string' ? obj.prompt : fallback.prompt;
    const prompt = promptRaw ? boundedSummary(promptRaw, exports.DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS) : '';
    const savedAt = typeof obj.savedAt === 'number' && Number.isFinite(obj.savedAt) ? Math.floor(obj.savedAt) : fallback.savedAt;
    return {
        providerId,
        modelId,
        ...(thinking ? { thinkingLevel: thinking } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(prompt ? { prompt } : {}),
        ...(cwd ? { cwd } : {}),
        savedAt,
    };
}
function normalizeHandoffSummary(raw) {
    if (!isRecord(raw))
        return undefined;
    const action = raw.action === 'switch' ? 'switch' : 'promote';
    const handoffId = str(raw.handoffId);
    const fromProviderId = str(raw.fromProviderId);
    const fromModelId = str(raw.fromModelId);
    const toProviderId = str(raw.toProviderId);
    const toModelId = str(raw.toModelId);
    if (!handoffId || !fromProviderId || !toProviderId)
        return undefined;
    const permissionMode = isPermissionMode(raw.permissionMode) ? raw.permissionMode : 'acceptEdits';
    return {
        handoffId,
        action,
        fromProviderId,
        fromModelId,
        toProviderId,
        toModelId,
        ...(str(raw.sessionId) ? { sessionId: str(raw.sessionId) } : {}),
        openTaskIds: Array.isArray(raw.openTaskIds) ? raw.openTaskIds.filter((v) => typeof v === 'string' && !!v).slice(0, MAX_OPEN_TASKS) : [],
        writeDomains: normalizePathList(raw.writeDomains).slice(0, MAX_WRITE_DOMAINS),
        permissionMode,
        soloGuardActive: raw.soloGuardActive === true,
        deepseekGuardPassed: raw.deepseekGuardPassed !== false,
        compactedTokens: Math.max(0, finiteInt(raw.compactedTokens, 0)),
        createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? Math.floor(raw.createdAt) : Date.now(),
    };
}
/** Normalize persisted MainAgent state; returns undefined when no state was persisted. */
function normalizeMainAgentState(raw, fallback) {
    if (!isRecord(raw))
        return undefined;
    const base = fallback ?? createDefaultMainAgentState();
    const operatingMode = normalizeMainAgentOperatingMode(raw.operatingMode) ?? base.operatingMode;
    const maxReturnTokens = normalizeMainAgentMaxTokens(raw.maxReturnTokens, base.maxReturnTokens);
    const active = normalizeIdentity(raw.active, base.active, 'main');
    const standbyRaw = isRecord(raw.standby) ? raw.standby : undefined;
    const standby = standbyRaw
        ? {
            identity: normalizeIdentity(standbyRaw.identity, base.active, 'standby'),
            dispatchableAsSubagent: standbyRaw.dispatchableAsSubagent === true,
            parkedAt: Math.max(0, finiteInt(standbyRaw.parkedAt, base.lastHandoffAt ?? 0)),
        }
        : undefined;
    const openTasks = normalizeOpenTasks(raw.openTasks);
    const decisions = normalizeDecisions(raw.decisions);
    const writeDomains = normalizeWriteDomains(raw.writeDomains);
    const permissions = normalizePermissions(raw.permissions);
    const compactedSummary = boundedSummary(raw.compactedSummary ?? '', maxReturnTokens);
    const compactedTokens = (0, contextCompactor_2.estimateTokens)(compactedSummary);
    const handoffCount = Math.max(0, finiteInt(raw.handoffCount, base.handoffCount));
    const lastHandoffAt = typeof raw.lastHandoffAt === 'number' && Number.isFinite(raw.lastHandoffAt) ? Math.floor(raw.lastHandoffAt) : undefined;
    const lastHandoff = normalizeHandoffSummary(raw.lastHandoff);
    let sessionSnapshot;
    if (isRecord(raw.sessionSnapshot)) {
        const fallbackSession = {
            providerId: active.providerId,
            modelId: active.modelId,
            ...(active.thinkingLevel ? { thinkingLevel: active.thinkingLevel } : {}),
            ...(active.sessionId ? { sessionId: active.sessionId } : {}),
            ...(active.cwd ? { cwd: active.cwd } : {}),
            savedAt: lastHandoffAt ?? Date.now(),
        };
        sessionSnapshot = normalizeCheckpoint(raw.sessionSnapshot, fallbackSession);
    }
    return {
        version: exports.MAIN_AGENT_STATE_VERSION,
        operatingMode,
        active,
        ...(standby ? { standby } : {}),
        ...(sessionSnapshot ? { sessionSnapshot } : {}),
        openTasks,
        decisions,
        writeDomains,
        permissions,
        compactedSummary,
        compactedTokens,
        maxReturnTokens,
        handoffCount,
        ...(lastHandoffAt !== undefined ? { lastHandoffAt } : {}),
        ...(lastHandoff ? { lastHandoff } : {}),
    };
}
function collectMainAgentSelectedModels(hubState) {
    const out = {};
    for (const [providerId, setting] of Object.entries(hubState.providerSettings ?? {})) {
        const selected = str(setting?.selectedModel);
        if (selected)
            out[providerId] = selected;
    }
    for (const [sourceId, source] of Object.entries(hubState.workbuddySources ?? {})) {
        const selected = str(source?.selectedModel);
        if (selected && !out[sourceId])
            out[sourceId] = selected;
    }
    return out;
}
function isCooldownActive(entry, now) {
    if (!entry)
        return false;
    const until = Date.parse(entry.until);
    if (Number.isFinite(until) && until > now)
        return true;
    return typeof entry.retryAfterSec === 'number' && entry.retryAfterSec > 0;
}
/** Every configured, non-DeepSeek subagent provider is a takeover candidate; availability is annotated. */
function listMainAgentCandidates(input) {
    const disabled = new Set((input.disabledProviders ?? []).map((id) => String(id).trim().toLowerCase()));
    const now = input.now ?? Date.now();
    const selectedModels = input.selectedModels ?? {};
    const out = [];
    for (const provider of input.providers ?? []) {
        if (!provider || typeof provider.id !== 'string' || !provider.id.trim())
            continue;
        const providerId = provider.id.trim();
        if ((0, contractV1_1.isDeepSeekTarget)(providerId))
            continue;
        const models = Array.isArray(provider.models) ? provider.models : [];
        const requested = str(selectedModels[providerId]);
        const modelId = (requested && models.some((m) => m.id === requested) ? requested : '') || (models[0]?.id ? String(models[0].id) : '');
        let available = true;
        let reason;
        if (disabled.has(providerId.toLowerCase())) {
            available = false;
            reason = 'disabled';
        }
        else if (modelId && (0, contractV1_1.isDeepSeekTarget)(`${providerId}:${modelId}`)) {
            available = false;
            reason = 'deepseek_forbidden';
        }
        else if (provider.configured !== true) {
            available = false;
            reason = 'not_configured';
        }
        else if (!modelId) {
            available = false;
            reason = 'no_models';
        }
        else {
            const cooldownKeys = [providerId, `${providerId}:${modelId}`];
            if (cooldownKeys.some((key) => isCooldownActive(input.cooldowns?.[key], now))) {
                available = false;
                reason = 'cooldown';
            }
        }
        out.push({
            providerId,
            modelId,
            providerLabel: str(provider.label) || providerId,
            driver: provider.driver,
            available,
            ...(reason ? { reason } : {}),
            isCurrentMain: input.currentProviderId === providerId && (!input.currentModelId || !modelId || input.currentModelId === modelId),
        });
    }
    return out.sort((a, b) => {
        if (a.available !== b.available)
            return a.available ? -1 : 1;
        return a.providerId.localeCompare(b.providerId);
    });
}
function defaultEnvSoloActive(env) {
    const source = env ?? {};
    if (['1', 'true'].includes(str(source.AGY_SOLO).toLowerCase()))
        return true;
    const depth = Number(str(source.AGY_DELEGATION_DEPTH));
    return Number.isFinite(depth) && depth >= 1;
}
function buildMainAgentView(input) {
    const now = input.now ?? Date.now();
    const fallback = deriveDefaultMainAgentState(input.state);
    const normalizedMainState = normalizeMainAgentState(input.state.mainAgent, fallback) ?? fallback;
    const architecturePolicy = (0, contractV1_1.resolveArchitecturePolicy)(input.state.architecture);
    const mainState = architecturePolicy.dispatchOnly && normalizedMainState.operatingMode !== 'packet_only'
        ? { ...normalizedMainState, operatingMode: 'packet_only' }
        : normalizedMainState;
    const architectureMode = architecturePolicy.mode;
    const selectedModels = collectMainAgentSelectedModels(input.state);
    const candidates = listMainAgentCandidates({
        providers: input.providers,
        disabledProviders: input.state.disabledProviders,
        cooldowns: input.state.cooldowns,
        selectedModels,
        currentProviderId: mainState.active.providerId,
        currentModelId: mainState.active.modelId,
        now,
    });
    return {
        state: mainState,
        activeOwner: mainAgentOwnerKey(mainState.active),
        candidates,
        soloGuard: {
            active: architectureMode === 'solo' || defaultEnvSoloActive(input.env),
            architectureMode,
        },
        contractVersion: contractV1_1.CONTRACT_VERSION,
        updatedAt: new Date(mainState.lastHandoffAt ?? mainState.active.updatedAt ?? mainState.standby?.parkedAt ?? 0).toISOString(),
    };
}
/**
 * Re-evaluate permissions during handoff. Never escalates permissions; bypassPermissions
 * must be explicitly re-authorized and is otherwise downgraded to acceptEdits.
 */
function evaluateMainAgentPermissions(input) {
    const current = input.current ? normalizePermissions(input.current) : createDefaultMainAgentPermissions();
    const baseline = normalizePathList([...current.grantedPaths, ...(input.baselinePaths ?? [])]);
    const requested = input.requested ?? undefined;
    let nextMode = current.mode;
    let downgradedBypass = false;
    let bypassReauthorized = false;
    if (current.mode === 'bypassPermissions' && input.reauthorizeBypass !== true) {
        nextMode = 'acceptEdits';
        downgradedBypass = true;
    }
    if (requested && requested.mode !== undefined) {
        if (!isPermissionMode(requested.mode)) {
            throw new contractV1_1.ContractViolationError('INVALID_PERMISSION_MODE', `Unknown permission mode: ${String(requested.mode)}`, 400);
        }
        if (requested.mode === 'bypassPermissions') {
            if (current.mode !== 'bypassPermissions') {
                throw new contractV1_1.ContractViolationError('PERMISSION_ESCALATION_FORBIDDEN', `Handoff cannot escalate permission mode from ${current.mode} to bypassPermissions.`, 403);
            }
            if (input.reauthorizeBypass !== true) {
                throw new contractV1_1.ContractViolationError('BYPASS_REQUIRES_EXPLICIT_GRANT', 'bypassPermissions requires explicit re-authorization during handoff.', 403);
            }
            nextMode = 'bypassPermissions';
            bypassReauthorized = true;
        }
        else {
            const requestedLevel = PERMISSION_LEVEL[requested.mode];
            const originalLevel = PERMISSION_LEVEL[current.mode];
            if (requestedLevel > originalLevel) {
                throw new contractV1_1.ContractViolationError('PERMISSION_ESCALATION_FORBIDDEN', `Handoff cannot escalate permission mode from ${current.mode} to ${requested.mode}.`, 403);
            }
            nextMode = requested.mode;
        }
    }
    else if (nextMode === 'bypassPermissions') {
        bypassReauthorized = true;
    }
    let nextPaths = baseline;
    if (Array.isArray(requested?.grantedPaths)) {
        const requestedPaths = normalizePathList(requested.grantedPaths);
        const outside = requestedPaths.filter((p) => !pathCoveredBy(p, baseline));
        if (outside.length > 0) {
            throw new contractV1_1.ContractViolationError('PERMISSION_ESCALATION_FORBIDDEN', 'Handoff cannot grant new paths outside the existing permission set.', 403, { outside });
        }
        nextPaths = requestedPaths;
    }
    return {
        permissions: {
            mode: nextMode,
            grantedPaths: nextPaths,
            bypassReauthorized: nextMode === 'bypassPermissions' && bypassReauthorized,
        },
        downgradedBypass,
        bypassReauthorized,
    };
}
/** Flexible parser for HTTP/IPC takeover payloads (nested target/sessionSnapshot or flat aliases). */
function parseMainAgentTakeoverRequest(raw) {
    if (!isRecord(raw)) {
        throw new contractV1_1.ContractViolationError('INVALID_MAIN_AGENT_TAKEOVER_PAYLOAD', 'Main-agent takeover payload must be an object.', 400);
    }
    const actionRaw = str(raw.action).toLowerCase();
    let action = 'promote';
    if (actionRaw === 'switch' || actionRaw === 'switch_main')
        action = 'switch';
    else if (actionRaw === '' || actionRaw === 'promote' || actionRaw === 'takeover')
        action = 'promote';
    else {
        throw new contractV1_1.ContractViolationError('INVALID_MAIN_AGENT_ACTION', `Unsupported main-agent action: ${actionRaw}`, 400);
    }
    const targetRaw = raw.target ?? raw.to ?? raw.candidate;
    const targetObj = typeof targetRaw === 'string' ? { providerId: targetRaw } : isRecord(targetRaw) ? targetRaw : raw;
    const sessionRaw = isRecord(raw.sessionSnapshot) ? raw.sessionSnapshot : {};
    const providerId = str(targetObj.providerId) || str(raw.providerId) || str(raw.toProviderId) || str(sessionRaw.providerId);
    const modelId = str(targetObj.modelId) || str(raw.modelId) || str(raw.toModelId) || str(sessionRaw.modelId);
    const thinkingRaw = targetObj.thinkingLevel ?? raw.thinkingLevel ?? sessionRaw.thinkingLevel;
    const thinkingLevel = isThinkingLevel(thinkingRaw) ? thinkingRaw : undefined;
    const promptRaw = targetObj.prompt ?? raw.prompt ?? sessionRaw.prompt;
    const prompt = typeof promptRaw === 'string' ? promptRaw : '';
    const sessionId = str(targetObj.sessionId) || str(raw.sessionId) || str(sessionRaw.sessionId);
    const cwd = normalizeMainAgentPath(targetObj.cwd) || normalizeMainAgentPath(raw.cwd) || normalizeMainAgentPath(sessionRaw.cwd);
    const permissionsRaw = isRecord(raw.permissions) ? raw.permissions : {};
    const requestedMode = typeof permissionsRaw.mode === 'string' ? permissionsRaw.mode : typeof raw.permissionMode === 'string' ? raw.permissionMode : undefined;
    const requestedPathRaw = permissionsRaw.grantedPaths !== undefined ? permissionsRaw.grantedPaths : raw.grantedPaths;
    const requestedPaths = Array.isArray(requestedPathRaw) ? requestedPathRaw.filter((p) => typeof p === 'string') : undefined;
    const reauthorizeBypass = raw.reauthorizeBypass === true || raw.allowBypassReauth === true || raw.reauthorizeBypassPermissions === true;
    const compactedSummary = typeof raw.compactedSummary === 'string' ? raw.compactedSummary : typeof raw.summary === 'string' ? raw.summary : '';
    const decisions = Array.isArray(raw.decisions) ? raw.decisions.filter((d) => typeof d === 'string') : [];
    const maxReturnTokens = typeof raw.maxReturnTokens === 'number' && Number.isFinite(raw.maxReturnTokens) ? raw.maxReturnTokens : undefined;
    const sessionSnapshot = {
        providerId: str(sessionRaw.providerId) || providerId,
        modelId: str(sessionRaw.modelId) || modelId,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(prompt ? { prompt } : {}),
        ...(cwd ? { cwd } : {}),
    };
    return {
        action,
        target: {
            providerId,
            ...(modelId ? { modelId } : {}),
            ...(str(targetObj.label) ? { label: str(targetObj.label) } : {}),
            ...(thinkingLevel ? { thinkingLevel } : {}),
            ...(sessionId ? { sessionId } : {}),
            ...(prompt ? { prompt } : {}),
            ...(cwd ? { cwd } : {}),
        },
        ...(requestedMode !== undefined || requestedPaths !== undefined
            ? {
                permissions: {
                    ...(requestedMode !== undefined ? { mode: requestedMode } : {}),
                    ...(requestedPaths !== undefined ? { grantedPaths: requestedPaths } : {}),
                },
            }
            : {}),
        reauthorizeBypass,
        compactedSummary,
        decisions,
        ...(maxReturnTokens !== undefined ? { maxReturnTokens } : {}),
        sessionSnapshot,
    };
}
function collectOpenTasksFromState(current, taskSnapshots, existingBindings) {
    const byId = new Map();
    for (const binding of existingBindings) {
        if (binding.taskId)
            byId.set(binding.taskId, { ...binding });
    }
    for (const existing of current.openTasks) {
        if (existing.taskId && !byId.has(existing.taskId))
            byId.set(existing.taskId, { ...existing });
    }
    for (const snapshot of taskSnapshots ?? []) {
        if (!snapshot || typeof snapshot.taskId !== 'string' || !snapshot.taskId)
            continue;
        if (snapshot.status !== 'queued' && snapshot.status !== 'running')
            continue;
        const prior = byId.get(snapshot.taskId);
        const updatedAt = Date.parse(snapshot.updatedAt);
        const binding = {
            taskId: snapshot.taskId,
            ...(prior?.packetId ? { packetId: prior.packetId } : {}),
            ...(prior?.title ? { title: prior.title } : {}),
            status: snapshot.status,
            ...(snapshot.provider ? { providerId: snapshot.provider } : {}),
            ...(snapshot.model ? { modelId: snapshot.model } : {}),
            ...(snapshot.sessionId ? { sessionId: snapshot.sessionId } : {}),
            ...(snapshot.cwd ? { writeDomain: normalizeMainAgentPath(snapshot.cwd) } : prior?.writeDomain ? { writeDomain: prior.writeDomain } : {}),
            ...(snapshot.tool ? { tool: snapshot.tool } : {}),
            ...(snapshot.tier ? { tier: snapshot.tier } : {}),
            ...(Number.isFinite(updatedAt) ? { updatedAt: Math.floor(updatedAt) } : {}),
        };
        byId.set(snapshot.taskId, binding);
    }
    return [...byId.values()].slice(0, MAX_OPEN_TASKS);
}
function collectAndTransferWriteDomains(current, openTasks, targetCwd, oldOwner, newOwner, now) {
    const map = new Map();
    const addLease = (cwdRaw, lockOwner, state) => {
        const cwd = normalizeMainAgentPath(cwdRaw);
        if (!cwd)
            return;
        const key = pathCompareKey(cwd);
        const existing = map.get(key);
        if (!existing) {
            map.set(key, { cwd, lockOwner, state });
        }
    };
    for (const lease of current.writeDomains) {
        addLease(lease.cwd, lease.lockOwner, lease.state);
    }
    for (const task of openTasks) {
        if (task.writeDomain)
            addLease(task.writeDomain, oldOwner, 'held');
    }
    if (targetCwd)
        addLease(targetCwd, oldOwner, 'held');
    if (map.size === 0)
        return { leases: [], transitions: [] };
    for (const lease of map.values()) {
        if (lease.state === 'held' && lease.lockOwner !== oldOwner) {
            throw new contractV1_1.ContractViolationError('WRITE_DOMAIN_LOCK_CONFLICT', `Write domain ${lease.cwd} is held by another lock owner (${lease.lockOwner}).`, 409, {
                cwd: lease.cwd,
                lockOwner: lease.lockOwner,
                expectedOwner: oldOwner,
            });
        }
    }
    const leases = [];
    const transitions = [];
    for (const lease of map.values()) {
        // Explicit freeze -> release -> reacquire; old owner never retains a held lease.
        const fromOwner = lease.lockOwner;
        leases.push({
            cwd: lease.cwd,
            lockOwner: newOwner,
            state: 'held',
            previousOwner: fromOwner,
            transferredAt: now,
        });
        transitions.push({
            cwd: lease.cwd,
            fromOwner,
            toOwner: newOwner,
            steps: ['freeze', 'release', 'reacquire'],
        });
    }
    return { leases: leases.slice(0, MAX_WRITE_DOMAINS), transitions: transitions.slice(0, MAX_WRITE_DOMAINS) };
}
/**
 * Promote any available subagent to unified MainAgent role with lossless continuity:
 * task IDs/packet IDs, session snapshot, non-escalated permissions, and write-domain
 * lock ownership transfer. Solo/DeepSeek guards are re-evaluated on every handoff.
 */
function planMainAgentTakeover(input) {
    const now = input.now ?? Date.now();
    const request = input.request;
    const architectureMode = input.architectureMode ?? 'demiurge';
    const providerId = str(request.target.providerId);
    if (!providerId) {
        throw new contractV1_1.ContractViolationError('INVALID_MAIN_AGENT_TARGET', 'providerId is required for main-agent takeover.', 400);
    }
    const requestedModel = str(request.target.modelId);
    if ((0, contractV1_1.isDeepSeekTarget)(providerId) || (requestedModel && (0, contractV1_1.isDeepSeekTarget)(`${providerId}:${requestedModel}`))) {
        throw new contractV1_1.ContractViolationError('DEEPSEEK_SUBAGENT_FORBIDDEN', `DeepSeek target cannot be promoted through a subagent handoff: ${providerId}`, 422);
    }
    const provider = (input.providers ?? []).find((p) => p.id === providerId);
    if (!provider) {
        throw new contractV1_1.ContractViolationError('MAIN_AGENT_TARGET_UNAVAILABLE', `Provider "${providerId}" is not an available subagent.`, 422, { providerId, reason: 'not_found' });
    }
    const selectedModels = input.selectedModels ?? {};
    const candidates = listMainAgentCandidates({
        providers: input.providers,
        disabledProviders: input.disabledProviders,
        cooldowns: input.cooldowns,
        selectedModels,
        currentProviderId: input.current.active.providerId,
        currentModelId: input.current.active.modelId,
        now,
    });
    const candidate = candidates.find((c) => c.providerId === providerId);
    if (!candidate) {
        throw new contractV1_1.ContractViolationError('DEEPSEEK_SUBAGENT_FORBIDDEN', `Provider "${providerId}" is excluded from the subagent pool.`, 422);
    }
    if (!candidate.available) {
        const code = candidate.reason === 'deepseek_forbidden' ? 'DEEPSEEK_SUBAGENT_FORBIDDEN' : 'MAIN_AGENT_TARGET_UNAVAILABLE';
        throw new contractV1_1.ContractViolationError(code, `Provider "${providerId}" is unavailable for takeover (${candidate.reason ?? 'unavailable'}).`, 422, {
            providerId,
            reason: candidate.reason ?? 'unavailable',
        });
    }
    const models = Array.isArray(provider.models) ? provider.models : [];
    if (requestedModel && !models.some((m) => m.id === requestedModel)) {
        throw new contractV1_1.ContractViolationError('MAIN_AGENT_TARGET_MODEL_UNAVAILABLE', `Model "${requestedModel}" is not configured for provider "${providerId}".`, 422, {
            providerId,
            modelId: requestedModel,
        });
    }
    const modelId = requestedModel || candidate.modelId || (models[0]?.id ? String(models[0].id) : '');
    if (!modelId) {
        throw new contractV1_1.ContractViolationError('MAIN_AGENT_TARGET_UNAVAILABLE', `Provider "${providerId}" has no available model for takeover.`, 422, { providerId, reason: 'no_models' });
    }
    if ((0, contractV1_1.isDeepSeekTarget)(`${providerId}:${modelId}`)) {
        throw new contractV1_1.ContractViolationError('DEEPSEEK_SUBAGENT_FORBIDDEN', `DeepSeek target cannot be promoted through a subagent handoff: ${providerId}:${modelId}`, 422);
    }
    if ([providerId, `${providerId}:${modelId}`].some((key) => isCooldownActive(input.cooldowns?.[key], now))) {
        throw new contractV1_1.ContractViolationError('MAIN_AGENT_TARGET_UNAVAILABLE', `Provider "${providerId}" is cooling down and cannot take over now.`, 422, {
            providerId,
            reason: 'cooldown',
        });
    }
    const current = normalizeMainAgentState(input.current) ?? input.current;
    const oldOwner = mainAgentOwnerKey(current.active);
    const newOwner = mainAgentOwnerKey({ providerId, modelId });
    const openTasks = collectOpenTasksFromState(current, input.tasks, current.openTasks);
    const targetCwd = normalizeMainAgentPath(request.target.cwd);
    const { leases, transitions } = collectAndTransferWriteDomains(current, openTasks, targetCwd, oldOwner, newOwner, now);
    const dirs = [...leases.map((l) => l.cwd), ...openTasks.map((t) => t.writeDomain ?? '').filter(Boolean), ...(targetCwd ? [targetCwd] : [])];
    const soloActive = architectureMode === 'solo' || (0, contractV1_1.isSoloModeActive)({ env: input.env ?? process.env, dirs });
    const previousMainForbiddenAsSubagent = (0, contractV1_1.isDeepSeekTarget)(current.active.providerId) || (0, contractV1_1.isDeepSeekTarget)(`${current.active.providerId}:${current.active.modelId}`);
    const baselinePaths = [...leases.map((l) => l.cwd), ...openTasks.map((t) => t.writeDomain ?? '').filter(Boolean), ...(targetCwd ? [targetCwd] : [])];
    const permissionResult = evaluateMainAgentPermissions({
        current: current.permissions,
        requested: request.permissions,
        baselinePaths,
        reauthorizeBypass: request.reauthorizeBypass === true,
    });
    const maxReturnTokens = normalizeMainAgentMaxTokens(request.maxReturnTokens, current.maxReturnTokens);
    const matchingTask = [...openTasks].reverse().find((t) => t.providerId === providerId);
    const sessionId = str(request.target.sessionId) ||
        str(request.sessionSnapshot?.sessionId) ||
        (matchingTask?.sessionId ?? '') ||
        (current.active.providerId === providerId ? (current.active.sessionId ?? '') : '');
    const sessionCwd = targetCwd || normalizeMainAgentPath(request.sessionSnapshot?.cwd) || (matchingTask?.writeDomain ?? '') || (leases[0]?.cwd ?? '');
    const thinkingLevel = request.target.thinkingLevel ??
        (isThinkingLevel(request.sessionSnapshot?.thinkingLevel) ? request.sessionSnapshot?.thinkingLevel : undefined) ??
        (current.active.providerId === providerId ? current.active.thinkingLevel : undefined);
    const providerLabel = str(request.target.label) || str(provider.label) || providerId;
    const fallbackCheckpoint = {
        providerId,
        modelId,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(sessionCwd ? { cwd: sessionCwd } : {}),
        savedAt: now,
    };
    const sessionSnapshot = normalizeCheckpoint({
        ...(request.sessionSnapshot ?? {}),
        providerId,
        modelId,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(request.target.prompt ? { prompt: request.target.prompt } : {}),
        ...(sessionCwd ? { cwd: sessionCwd } : {}),
        savedAt: now,
    }, fallbackCheckpoint);
    const nextIdentity = {
        role: 'main',
        providerId,
        modelId,
        label: redactAgentText(providerLabel).slice(0, 160),
        driver: provider.driver,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(sessionCwd ? { cwd: sessionCwd } : {}),
        updatedAt: now,
    };
    const standby = {
        identity: {
            ...current.active,
            role: 'standby',
            updatedAt: now,
        },
        dispatchableAsSubagent: !previousMainForbiddenAsSubagent,
        parkedAt: now,
    };
    const rawSummary = [current.compactedSummary, request.compactedSummary].filter((part) => typeof part === 'string' && part.trim()).join('\n\n');
    const compactedSummary = boundedSummary(rawSummary, maxReturnTokens);
    const compactedTokens = (0, contextCompactor_2.estimateTokens)(compactedSummary);
    const decisions = normalizeDecisions([...current.decisions, ...request.decisions]);
    const handoffId = `handoff-${now.toString(36)}-${providerId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const activeCooldowns = Object.entries(input.cooldowns ?? {})
        .filter(([, entry]) => isCooldownActive(entry, now))
        .map(([key]) => key)
        .sort();
    const deepseekGuard = {
        passed: true,
        previousMainForbiddenAsSubagent,
        targetForbidden: false,
    };
    const soloGuard = { active: soloActive, architectureMode };
    const handoff = {
        handoffId,
        action: request.action,
        fromRole: 'subagent',
        toRole: 'main',
        from: { ...current.active },
        to: nextIdentity,
        previousMain: standby,
        sessionSnapshot,
        openPackets: openTasks.map((task) => ({ ...task })),
        decisions: [...decisions],
        writeDomains: leases.map((lease) => ({ ...lease })),
        lockTransitions: transitions.map((transition) => ({
            ...transition,
            steps: [...transition.steps],
        })),
        permissions: {
            mode: permissionResult.permissions.mode,
            grantedPaths: [...permissionResult.permissions.grantedPaths],
            bypassReauthorized: permissionResult.permissions.bypassReauthorized,
        },
        quotaContext: { cooldowns: activeCooldowns },
        compactedSummary,
        compactedTokens,
        contractVersion: contractV1_1.CONTRACT_VERSION,
        soloGuard,
        deepseekGuard,
    };
    const summaryRecord = {
        handoffId,
        action: request.action,
        fromProviderId: current.active.providerId,
        fromModelId: current.active.modelId,
        toProviderId: providerId,
        toModelId: modelId,
        ...(sessionId ? { sessionId } : {}),
        openTaskIds: openTasks.map((task) => task.taskId),
        writeDomains: leases.map((lease) => lease.cwd),
        permissionMode: permissionResult.permissions.mode,
        soloGuardActive: soloActive,
        deepseekGuardPassed: true,
        compactedTokens,
        createdAt: now,
    };
    const nextState = {
        version: exports.MAIN_AGENT_STATE_VERSION,
        operatingMode: normalizeMainAgentOperatingMode(current.operatingMode) ?? 'direct',
        active: nextIdentity,
        standby,
        sessionSnapshot,
        openTasks: openTasks.map((task) => ({ ...task })),
        decisions,
        writeDomains: leases.map((lease) => ({ ...lease })),
        permissions: {
            mode: permissionResult.permissions.mode,
            grantedPaths: [...permissionResult.permissions.grantedPaths],
            bypassReauthorized: permissionResult.permissions.bypassReauthorized,
        },
        compactedSummary,
        compactedTokens,
        maxReturnTokens,
        handoffCount: Math.max(0, finiteInt(current.handoffCount, 0)) + 1,
        lastHandoffAt: now,
        lastHandoff: summaryRecord,
    };
    return { nextState, handoff };
}
/** Re-assert Solo/DeepSeek dispatch guards with MainAgent write-domain context. */
function assertMainAgentPacketDispatchAllowed(packet, ctx = {}) {
    const dirs = [packet.writeDomain, ...(ctx.dirs ?? []), ...(ctx.mainAgentState?.writeDomains ?? []).map((lease) => lease.cwd)].filter((dir) => typeof dir === 'string' && !!dir);
    (0, contractV1_1.assertDispatchAllowed)(packet, {
        env: ctx.env ?? process.env,
        dirs,
        lockedTarget: ctx.lockedTarget,
        mainModel: ctx.mainModel,
        architectureMode: ctx.architectureMode,
        architectureState: ctx.architectureState,
        soloMode: ctx.soloMode,
    });
}
/** Build the bounded, sanitized packet-only return handed back to the Main Agent. */
function buildMainAgentCompactReturn(input) {
    const maxTokens = normalizeMainAgentMaxTokens(input.maxTokens, exports.DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS);
    const report = input.report;
    const rawSummary = typeof report?.summary === 'string' && report.summary.trim() ? report.summary : typeof input.rawText === 'string' ? input.rawText : '';
    const artifacts = Array.isArray(report?.artifacts)
        ? report.artifacts
            .filter((ref) => isRecord(ref))
            .map((ref) => ({
            kind: ref.kind,
            path: String(ref.path ?? ''),
            sha256: String(ref.sha256 ?? ''),
            bytes: Number.isFinite(Number(ref.bytes)) ? Math.max(0, Math.floor(Number(ref.bytes))) : 0,
            offloaded: ref.offloaded === true,
        }))
        : [];
    const changedPaths = Array.isArray(report?.changedPaths) ? report.changedPaths.filter((p) => typeof p === 'string' && !!p.trim()).slice(0, 100) : [];
    const failure = report?.failure
        ? {
            code: String(report.failure.code ?? 'unknown'),
            kind: report.failure.kind,
            terminal: report.failure.terminal === true,
            retryable: report.failure.retryable === true,
        }
        : undefined;
    const accepted = input.acceptance?.accepted === true;
    const reasons = (input.acceptance?.reasons ?? []).map((r) => redactAgentText(r).slice(0, 240));
    const blind = input.blind === true;
    const manifestSummary = `[manifests-only] packet=${String(report?.packetId ?? '')} task=${String(report?.taskId ?? '')} ` +
        `status=${report?.status ?? 'failed'} accepted=${accepted} changedPaths=${changedPaths.length} artifacts=${artifacts.length}`;
    const summary = boundedSummary(blind ? manifestSummary : rawSummary, maxTokens);
    const tokenEstimate = (0, contextCompactor_2.estimateTokens)(summary);
    let nextAction = 'done';
    if (failure?.terminal)
        nextAction = 'escalate';
    else if (report?.status === 'failed' || !accepted)
        nextAction = failure?.retryable === false ? 'escalate' : 'retry';
    else if (report?.status === 'needs_input')
        nextAction = 'continue';
    const decisions = input.decisions ? normalizeDecisions(input.decisions) : undefined;
    return {
        mode: 'packet_only',
        contractVersion: contractV1_1.CONTRACT_VERSION,
        packetId: String(report?.packetId ?? ''),
        taskId: String(report?.taskId ?? ''),
        ...(typeof report?.sessionId === 'string' && report.sessionId ? { sessionId: report.sessionId } : {}),
        status: report?.status ?? 'failed',
        accepted,
        reasons,
        summary,
        tokenEstimate,
        maxTokens,
        truncated: blind ? false : rawSummary.length > summary.length,
        changedPaths,
        diffHash: String(report?.diffHash ?? ''),
        artifacts,
        tokens: {
            input: Math.max(0, finiteInt(report?.tokens?.input, 0)),
            output: Math.max(0, finiteInt(report?.tokens?.output, 0)),
            ...(typeof report?.tokens?.cached === 'number' ? { cached: Math.max(0, finiteInt(report.tokens.cached, 0)) } : {}),
        },
        ...(failure ? { failure } : {}),
        nextAction,
        ...(decisions && decisions.length > 0 ? { decisions } : {}),
    };
}
const MAX_TASKS = 50;
const MAX_LOGS_PER_TASK = 200;
const MAX_TASK_LOG_CHARS = 32000;
/** Contract UI v3.4 §2.3 — maximum pinned favorite providers (excluding Hub keystone). */
exports.MAX_PINNED_SLOTS = 8;
function iso(ms) {
    return new Date(ms).toISOString();
}
function createDefaultWorkbuddySourceState(sourceId) {
    const isIntl = sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL;
    return {
        enabled: true,
        edition: isIntl ? 'intl' : 'cn',
        selectedModel: 'workbuddy-default',
        allowAutoModelSwitch: true,
        autoSwitchScope: 'per_task',
        allowedAutoModels: ['workbuddy-default', 'workbuddy-fast', 'workbuddy-deep'],
        maxTurns: 15,
        creditFuseLimit: 0,
        officialCredits: null,
        activeTaskSpentCredits: 0,
        expiringSoon: [],
        quotaSource: 'unconfigured',
        lastSyncAt: null,
        resetTimezone: isIntl ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL : timezone_1.DEFAULT_RESET_TIMEZONE_CN,
    };
}
function createDefaultState(now) {
    const cnState = createDefaultWorkbuddySourceState(workbuddyProfiles_1.WORKBUDDY_SOURCE_CN);
    const intlState = createDefaultWorkbuddySourceState(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL);
    return {
        version: 1,
        updatedAt: iso(now),
        routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
        deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
        workbuddy: cnState,
        workbuddySources: {
            [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: cnState,
            [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: intlState,
        },
        workbuddyActiveSource: workbuddyProfiles_1.WORKBUDDY_SOURCE_CN,
        providerSettings: {},
        cooldowns: {},
        quotas: {},
        tasks: [],
        ui: { pinnedSlots: ['deepseek'] },
        subagentOverrides: {},
        disabledProviders: [],
        providerPriority: { enabled: false, order: [] },
        architecture: { mode: types_1.FRESH_INSTALL_ARCHITECTURE_MODE },
        peerReview: (0, types_1.createDefaultPeerReviewPolicy)(),
        localModelLifecycle: { ...localModelLifecycle_1.DEFAULT_LOCAL_MODEL_IDLE_CONFIG },
    };
}
function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
const CAPSULE_METRIC_IDS = new Set([
    'auto',
    'rate',
    'quota',
    'today_tokens',
    'today_cost',
    'checkin',
]);
function normalizeCapsuleMetric(value) {
    return typeof value === 'string' && CAPSULE_METRIC_IDS.has(value)
        ? value
        : 'auto';
}
function throwStateError(code, message, hint) {
    const error = new Error(message);
    error.code = code;
    if (hint)
        error.hint = hint;
    throw error;
}
function validateCustomArchitectureRulePatch(raw) {
    if (!isObject(raw)) {
        throwStateError('invalid_custom_rule', 'customRule must be an object', 'Provide a structured CustomArchitectureRule object.');
    }
    const out = {};
    if (raw.version !== undefined && raw.version !== 1) {
        throwStateError('invalid_custom_rule_version', 'customRule.version must be 1');
    }
    for (const key of ['allowSubagents', 'allowDagOrchestrator', 'blindMainAgent']) {
        if (raw[key] === undefined)
            continue;
        if (typeof raw[key] !== 'boolean') {
            throwStateError('invalid_custom_rule', `customRule.${key} must be a boolean`);
        }
        out[key] = raw[key];
    }
    if (raw.maxSubagentTurns !== undefined) {
        if (raw.maxSubagentTurns === null) {
            out.maxSubagentTurns = null;
        }
        else if (typeof raw.maxSubagentTurns !== 'number' || !Number.isFinite(raw.maxSubagentTurns)) {
            throwStateError('invalid_custom_rule', 'customRule.maxSubagentTurns must be a finite number or null');
        }
        else {
            out.maxSubagentTurns = Math.min(100, Math.max(1, Math.round(raw.maxSubagentTurns)));
        }
    }
    if (raw.allowedTiers !== undefined) {
        if (raw.allowedTiers === null) {
            out.allowedTiers = null;
        }
        else if (!Array.isArray(raw.allowedTiers) ||
            raw.allowedTiers.some((entry) => typeof entry !== 'string')) {
            throwStateError('invalid_custom_rule', 'customRule.allowedTiers must be an array of strings or null');
        }
        else {
            out.allowedTiers = raw.allowedTiers;
        }
    }
    if (raw.customPromptSnippet !== undefined) {
        if (raw.customPromptSnippet === null) {
            out.customPromptSnippet = null;
        }
        else if (typeof raw.customPromptSnippet !== 'string') {
            throwStateError('invalid_custom_rule', 'customRule.customPromptSnippet must be a string or null');
        }
        else {
            out.customPromptSnippet = raw.customPromptSnippet;
        }
    }
    return out;
}
function validatePeerReviewPatch(raw) {
    if (!isObject(raw)) {
        throwStateError('invalid_peer_review_policy', 'peerReview patch must be an object');
    }
    const out = {};
    let touched = false;
    if (raw.enabled !== undefined) {
        if (typeof raw.enabled !== 'boolean') {
            throwStateError('invalid_peer_review_policy', 'peerReview.enabled must be a boolean');
        }
        out.enabled = raw.enabled;
        touched = true;
    }
    if (raw.maxRounds !== undefined) {
        if (typeof raw.maxRounds !== 'number' || !Number.isFinite(raw.maxRounds)) {
            throwStateError('invalid_peer_review_policy', 'peerReview.maxRounds must be a finite number (1 or 2)');
        }
        const rounded = Math.min(2, Math.max(1, Math.round(raw.maxRounds)));
        out.maxRounds = rounded === 2 ? 2 : 1;
        touched = true;
    }
    if (raw.reviewerStrategy !== undefined) {
        if (typeof raw.reviewerStrategy !== 'string' ||
            !types_1.PEER_REVIEW_STRATEGIES.includes(raw.reviewerStrategy)) {
            throwStateError('invalid_peer_review_policy', `peerReview.reviewerStrategy must be one of: ${types_1.PEER_REVIEW_STRATEGIES.join(', ')}`);
        }
        out.reviewerStrategy = raw.reviewerStrategy;
        touched = true;
    }
    if (raw.maxReviewCostUsd !== undefined) {
        if (typeof raw.maxReviewCostUsd !== 'number' || !Number.isFinite(raw.maxReviewCostUsd)) {
            throwStateError('invalid_peer_review_policy', 'peerReview.maxReviewCostUsd must be a finite number');
        }
        out.maxReviewCostUsd = Math.max(0, Math.min(1000, raw.maxReviewCostUsd));
        touched = true;
    }
    if (raw.stopOnPassOrNoDiff !== undefined) {
        if (typeof raw.stopOnPassOrNoDiff !== 'boolean') {
            throwStateError('invalid_peer_review_policy', 'peerReview.stopOnPassOrNoDiff must be a boolean');
        }
        out.stopOnPassOrNoDiff = raw.stopOnPassOrNoDiff;
        touched = true;
    }
    if (raw.onExhausted !== undefined) {
        if (typeof raw.onExhausted !== 'string' ||
            !types_1.PEER_REVIEW_ON_EXHAUSTED.includes(raw.onExhausted)) {
            throwStateError('invalid_peer_review_policy', `peerReview.onExhausted must be one of: ${types_1.PEER_REVIEW_ON_EXHAUSTED.join(', ')}`);
        }
        out.onExhausted = raw.onExhausted;
        touched = true;
    }
    if (!touched) {
        throwStateError('peer_review_fields_required', 'Provide at least one peerReview field to update');
    }
    return out;
}
function clampPinned(slots) {
    if (!Array.isArray(slots))
        return [];
    const seen = new Set();
    const out = [];
    for (const slot of slots) {
        if (typeof slot !== 'string' || !slot || seen.has(slot))
            continue;
        // The Subject Harness keystone (Overview) is always slot 1 and never counts toward favorites.
        if (slot === 'overview')
            continue;
        seen.add(slot);
        out.push(slot);
        if (out.length >= exports.MAX_PINNED_SLOTS)
            break;
    }
    return out;
}
const SUBAGENT_OVERRIDE_MODES = [
    'inherit',
    'lock',
    'fixed',
    'free_then_cheap',
];
const SUBAGENT_DEFAULT_STRATEGIES = [
    'free_first',
    'free_then_cheap',
    'cheap_workhorse',
    'workbuddy_or_workhorse',
];
function isThinkingLevel(value) {
    return value === 'off' || value === 'low' || value === 'medium' || value === 'high';
}
function isSubagentDefaultStrategy(value) {
    return typeof value === 'string' && SUBAGENT_DEFAULT_STRATEGIES.includes(value);
}
/** Sanitize a persisted subagentOverrides map into a clean record. */
function sanitizeSubagentOverrides(raw) {
    const out = {};
    if (!isObject(raw))
        return out;
    for (const [key, value] of Object.entries(raw)) {
        if (typeof key !== 'string' || !key || !isObject(value))
            continue;
        const mode = value.mode;
        if (typeof mode !== 'string' || !SUBAGENT_OVERRIDE_MODES.includes(mode))
            continue;
        const policy = { mode: mode };
        if (typeof value.target === 'string')
            policy.target = value.target;
        if (isThinkingLevel(value.thinkingLevel))
            policy.thinkingLevel = value.thinkingLevel;
        out[key] = policy;
    }
    return out;
}
/** Sanitize a persisted subagentDefaults map into a clean record. */
function sanitizeSubagentDefaults(raw) {
    const out = {};
    if (!isObject(raw))
        return out;
    for (const [key, value] of Object.entries(raw)) {
        if (typeof key !== 'string' || !key || !isObject(value))
            continue;
        if (!isSubagentDefaultStrategy(value.strategy))
            continue;
        const policy = { strategy: value.strategy };
        if (isThinkingLevel(value.thinkingLevel))
            policy.thinkingLevel = value.thinkingLevel;
        out[key] = policy;
    }
    return out;
}
function sanitizeDisabledProviders(raw) {
    if (!Array.isArray(raw))
        return [];
    const seen = new Set();
    for (const item of raw) {
        if (typeof item === 'string' && item.trim())
            seen.add(item.trim());
    }
    return [...seen].sort();
}
const MAX_LOW_PRIVACY_PROVIDERS = 256;
function sanitizeLowPrivacyProviders(raw) {
    if (!Array.isArray(raw))
        return [];
    const seen = new Set();
    for (const item of raw) {
        if (seen.size >= MAX_LOW_PRIVACY_PROVIDERS)
            break;
        if (typeof item !== 'string')
            continue;
        const trimmed = item.trim();
        if (!trimmed || trimmed.length > 128 || /[\u0000-\u001f\u007f]/.test(trimmed))
            continue;
        seen.add(trimmed);
    }
    return [...seen].sort();
}
const PROVIDER_PRIORITY_ALIAS_EXPANSIONS = {
    workbuddy: ['workbuddy-cn', 'workbuddy-intl'],
    workbuddy_cli: ['workbuddy-cn', 'workbuddy-intl'],
    'wb-cn': ['workbuddy-cn'],
    cn: ['workbuddy-cn'],
    'wb-intl': ['workbuddy-intl'],
    intl: ['workbuddy-intl'],
};
function sanitizeProviderPriorityOrder(raw) {
    if (!Array.isArray(raw))
        return [];
    const seen = new Set();
    const out = [];
    const push = (value) => {
        if (!value || seen.has(value))
            return;
        seen.add(value);
        out.push(value);
    };
    for (const item of raw) {
        if (typeof item !== 'string')
            continue;
        const trimmed = item.trim();
        if (!trimmed)
            continue;
        const lower = trimmed.toLowerCase();
        const expanded = PROVIDER_PRIORITY_ALIAS_EXPANSIONS[lower];
        if (expanded) {
            for (const key of expanded)
                push(key);
        }
        else if (lower === 'workbuddy-cn' || lower === 'workbuddy-intl') {
            push(lower);
        }
        else {
            push(trimmed);
        }
    }
    return out;
}
function sanitizeProviderPriority(raw) {
    if (!isObject(raw))
        return { enabled: false, order: [] };
    return {
        enabled: raw.enabled === true,
        order: sanitizeProviderPriorityOrder(raw.order),
    };
}
function sanitizeWorkbuddySourceState(raw, defaults, sourceId) {
    const out = {
        ...defaults,
        allowedAutoModels: [...defaults.allowedAutoModels],
        expiringSoon: defaults.expiringSoon.map((entry) => ({ ...entry })),
    };
    if (isObject(raw)) {
        for (const key of WORKBUDDY_SOURCE_STATE_KEYS) {
            if (raw[key] !== undefined) {
                out[key] = raw[key];
            }
        }
    }
    out.edition = (0, types_1.normalizeWorkbuddyEdition)(out.edition ?? defaults.edition);
    if (Array.isArray(out.allowedAutoModels)) {
        out.allowedAutoModels = out.allowedAutoModels.filter((m) => typeof m === 'string');
    }
    else {
        out.allowedAutoModels = [...defaults.allowedAutoModels];
    }
    if (!Array.isArray(out.expiringSoon))
        out.expiringSoon = [];
    out.resetTimezone = (0, timezone_1.normalizeResetTimezone)(out.resetTimezone, sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL : timezone_1.DEFAULT_RESET_TIMEZONE_CN);
    const permissionMode = (0, cliSubagent_1.normalizeWorkbuddyPermissionMode)(out.permissionMode);
    if (permissionMode)
        out.permissionMode = permissionMode;
    else
        delete out.permissionMode;
    // Contract P0 v1 §R3.3: legacy hub-state.json has no `auth`; preserve
    // legacy loggedIn and leave auth unset so index/httpRoutes can reconcile
    // strict local auth and persist it.
    const isLegacyWithoutAuth = isObject(raw) && !Object.prototype.hasOwnProperty.call(raw, 'auth');
    if (isLegacyWithoutAuth) {
        delete out.auth;
        out.loggedIn = raw.loggedIn === true;
        return out;
    }
    out.auth = (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(out.auth);
    out.loggedIn = (0, workbuddyProfiles_1.isWorkbuddyAuthLoggedIn)(out.auth.state);
    return out;
}
function ensureWorkbuddySources(state) {
    const existingSources = state.workbuddySources;
    const cnSource = existingSources?.[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN] ?? state.workbuddy;
    const intlSource = existingSources?.[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL] ?? createDefaultWorkbuddySourceState(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL);
    if (cnSource !== state.workbuddy) {
        Object.assign(state.workbuddy, cnSource);
    }
    state.workbuddySources = {
        [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: state.workbuddy,
        [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: intlSource,
    };
    state.workbuddyActiveSource =
        (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(state.workbuddyActiveSource) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
    return state.workbuddySources;
}
/** Read per-source WorkBuddy state (legacy aliases and omitted ids resolve to CN). */
function getWorkbuddySourceState(state, sourceId) {
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
    if (canonical === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN) {
        return state.workbuddySources?.[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN] ?? state.workbuddy;
    }
    return (state.workbuddySources?.[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL] ??
        createDefaultWorkbuddySourceState(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL));
}
/** Merge a persisted (possibly older) state document onto defaults. */
function sanitizeSessionRouting(raw, base, targetCtx) {
    if (!isObject(raw))
        return undefined;
    const out = {
        allowAgentPickEngine: base.allowAgentPickEngine,
        lockedTarget: base.lockedTarget,
        ...(base.paidFamilyOrder ? { paidFamilyOrder: base.paidFamilyOrder } : {}),
        ...(base.nativeTierFallbackMode ? { nativeTierFallbackMode: base.nativeTierFallbackMode } : {}),
    };
    if (typeof raw.allowAgentPickEngine === 'boolean') {
        out.allowAgentPickEngine = raw.allowAgentPickEngine;
    }
    if (typeof raw.lockedTarget === 'string') {
        const parsed = (0, types_1.validateRoutingTargetInput)(raw.lockedTarget, targetCtx);
        if (parsed.ok) {
            out.lockedTarget = parsed.canonical;
        }
        else {
            out.lockedTarget = 'auto';
            if (typeof raw.allowAgentPickEngine !== 'boolean')
                out.allowAgentPickEngine = true;
        }
    }
    if (raw.paidFamilyOrder === 'workbuddy_first' || raw.paidFamilyOrder === 'api_first') {
        out.paidFamilyOrder = raw.paidFamilyOrder;
    }
    if (raw.nativeTierFallbackMode === 'passthrough_with_warning' ||
        raw.nativeTierFallbackMode === 'block') {
        out.nativeTierFallbackMode = raw.nativeTierFallbackMode;
    }
    return out;
}
function sanitizeSessionSettings(raw, now, targetCtx, baseRouting) {
    if (!isObject(raw))
        return undefined;
    const fallbackRouting = baseRouting ?? { allowAgentPickEngine: true, lockedTarget: 'auto' };
    const entries = [];
    for (const [rawKey, rawEntry] of Object.entries(raw)) {
        const sessionId = (0, types_1.normalizeSessionId)(rawKey);
        if (!sessionId || !isObject(rawEntry))
            continue;
        const updatedAt = typeof rawEntry.updatedAt === 'number' && Number.isFinite(rawEntry.updatedAt)
            ? rawEntry.updatedAt
            : 0;
        if (updatedAt <= 0 || now - updatedAt > types_1.SESSION_SETTINGS_TTL_MS)
            continue;
        const entry = { updatedAt };
        if (rawEntry.architecture !== undefined && rawEntry.architecture !== null) {
            if (isObject(rawEntry.architecture)) {
                entry.architecture = (0, types_1.normalizeArchitectureState)(rawEntry.architecture);
            }
        }
        const auto = (0, types_1.normalizeAutoLevelState)(rawEntry.auto);
        if (auto)
            entry.auto = auto;
        if (rawEntry.routing !== undefined && rawEntry.routing !== null) {
            const routing = sanitizeSessionRouting(rawEntry.routing, fallbackRouting, targetCtx);
            if (routing)
                entry.routing = routing;
        }
        if (Array.isArray(rawEntry.disabledProviders)) {
            entry.disabledProviders = Array.from(new Set(rawEntry.disabledProviders
                .filter((v) => typeof v === 'string' && v.trim().length > 0)
                .map((v) => v.trim()))).sort();
        }
        if (rawEntry.providerPriority !== undefined && rawEntry.providerPriority !== null && isObject(rawEntry.providerPriority)) {
            entry.providerPriority = sanitizeProviderPriority(rawEntry.providerPriority);
        }
        if (rawEntry.lowPrivacyDisabled === true) {
            entry.lowPrivacyDisabled = true;
        }
        if (rawEntry.swarmEnabled === true) {
            entry.swarmEnabled = true;
        }
        if (typeof rawEntry.swarmExclusiveWrite === 'boolean') {
            entry.swarmExclusiveWrite = rawEntry.swarmExclusiveWrite;
        }
        if (typeof rawEntry.swarmAllowWorkerSpawn === 'boolean') {
            entry.swarmAllowWorkerSpawn = rawEntry.swarmAllowWorkerSpawn;
        }
        if (!entry.architecture &&
            !entry.auto &&
            !entry.routing &&
            !entry.disabledProviders &&
            !entry.providerPriority &&
            entry.lowPrivacyDisabled !== true &&
            entry.swarmEnabled !== true &&
            typeof entry.swarmExclusiveWrite !== 'boolean' &&
            typeof entry.swarmAllowWorkerSpawn !== 'boolean')
            continue;
        entries.push([sessionId, entry]);
    }
    if (entries.length === 0)
        return undefined;
    entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    const out = {};
    for (const [sessionId, entry] of entries.slice(0, types_1.MAX_SESSION_SETTINGS_ENTRIES)) {
        out[sessionId] = entry;
    }
    return out;
}
function migrateState(raw, now, targetCtx) {
    const base = createDefaultState(now);
    if (!isObject(raw))
        return base;
    const state = base;
    if (isObject(raw.routing)) {
        if (typeof raw.routing.allowAgentPickEngine === 'boolean')
            state.routing.allowAgentPickEngine = raw.routing.allowAgentPickEngine;
        if (typeof raw.routing.lockedTarget === 'string') {
            const parsed = (0, types_1.validateRoutingTargetInput)(raw.routing.lockedTarget, targetCtx);
            if (parsed.ok) {
                state.routing.lockedTarget = parsed.canonical;
            }
            else {
                // Invalid persisted lock (stale alias/typo): self-heal to an unlocked state.
                state.routing.lockedTarget = 'auto';
                state.routing.allowAgentPickEngine = true;
            }
        }
        if (raw.routing.paidFamilyOrder === 'workbuddy_first' || raw.routing.paidFamilyOrder === 'api_first')
            state.routing.paidFamilyOrder = raw.routing.paidFamilyOrder;
        if (raw.routing.nativeTierFallbackMode === 'passthrough_with_warning' ||
            raw.routing.nativeTierFallbackMode === 'block')
            state.routing.nativeTierFallbackMode = raw.routing.nativeTierFallbackMode;
    }
    if (isObject(raw.deepseek)) {
        if (typeof raw.deepseek.selectedModel === 'string')
            state.deepseek.selectedModel = raw.deepseek.selectedModel;
        if (typeof raw.deepseek.thinkingLevel === 'string')
            state.deepseek.thinkingLevel = raw.deepseek.thinkingLevel;
        if (typeof raw.deepseek.balanceCny === 'number' || raw.deepseek.balanceCny === null)
            state.deepseek.balanceCny = raw.deepseek.balanceCny;
    }
    const rawWorkbuddySources = isObject(raw.workbuddySources) ? raw.workbuddySources : undefined;
    const findRawWorkbuddySource = (sourceId) => {
        if (!rawWorkbuddySources)
            return undefined;
        for (const [key, value] of Object.entries(rawWorkbuddySources)) {
            if ((0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(key) === sourceId && value !== undefined)
                return value;
        }
        return undefined;
    };
    const legacyWorkbuddyPresent = isObject(raw.workbuddy);
    const legacyWorkbuddy = legacyWorkbuddyPresent
        ? raw.workbuddy
        : {};
    const explicitCn = findRawWorkbuddySource(workbuddyProfiles_1.WORKBUDDY_SOURCE_CN);
    const cnSeed = {
        ...legacyWorkbuddy,
        ...(isObject(explicitCn) ? explicitCn : {}),
    };
    // One-time legacy migration: pre-dual-source state persisted a single
    // `workbuddy` object that could be `enabled: false` even when logged in.
    // Only apply while there is no explicit per-source CN state so later user
    // disables in `workbuddySources` are respected on subsequent loads.
    if (legacyWorkbuddyPresent &&
        !isObject(explicitCn) &&
        legacyWorkbuddy.loggedIn === true &&
        cnSeed.enabled !== true) {
        cnSeed.enabled = true;
    }
    const cnState = sanitizeWorkbuddySourceState(cnSeed, createDefaultWorkbuddySourceState(workbuddyProfiles_1.WORKBUDDY_SOURCE_CN), workbuddyProfiles_1.WORKBUDDY_SOURCE_CN);
    const explicitIntl = findRawWorkbuddySource(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL);
    const intlState = sanitizeWorkbuddySourceState(isObject(explicitIntl) ? explicitIntl : undefined, createDefaultWorkbuddySourceState(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL), workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL);
    state.workbuddySources = {
        [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: cnState,
        [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: intlState,
    };
    // Legacy `workbuddy` mirrors CN for backward compatibility.
    state.workbuddy = cnState;
    state.workbuddyActiveSource =
        (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(raw.workbuddyActiveSource) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
    if (isObject(raw.providerSettings))
        state.providerSettings = raw.providerSettings;
    if (isObject(raw.cooldowns))
        state.cooldowns = raw.cooldowns;
    if (isObject(raw.quotas))
        state.quotas = raw.quotas;
    if (Array.isArray(raw.tasks)) {
        let recoveredOrphan = false;
        state.tasks = raw.tasks
            .filter((task) => isObject(task) && typeof task.taskId === 'string')
            .map((task) => {
            // Boot recovery: anything still queued/running was orphaned by the previous process.
            let recovered = task;
            if (task.status === 'queued' || task.status === 'running') {
                recoveredOrphan = true;
                recovered = { ...task, status: 'interrupted', updatedAt: iso(now), endedAt: iso(now) };
            }
            // Zero-body history guard + bounded/reducted metadata + legacy-safe fallbacks.
            const sanitizedTask = (0, taskMetadata_1.sanitizeTaskForStorage)(recovered, { nowIso: iso(now) });
            return Array.isArray(sanitizedTask.logs)
                ? { ...sanitizedTask, logs: boundTaskLogs(sanitizedTask.logs) }
                : sanitizedTask;
        })
            .slice(-MAX_TASKS);
        // Crashed tasks must not leave stale deducted credits behind.
        if (recoveredOrphan) {
            state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN].activeTaskSpentCredits = 0;
            state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL].activeTaskSpentCredits = 0;
            state.workbuddy = state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN];
        }
    }
    if (isObject(raw.ui) && Array.isArray(raw.ui.pinnedSlots)) {
        state.ui.pinnedSlots = clampPinned(raw.ui.pinnedSlots);
    }
    if (isObject(raw.ui) && raw.ui.capsuleMetric !== undefined) {
        state.ui.capsuleMetric = normalizeCapsuleMetric(raw.ui.capsuleMetric);
    }
    const migratedOverrides = sanitizeSubagentOverrides(raw.subagentOverrides);
    const migratedDefaults = sanitizeSubagentDefaults(raw.subagentDefaults);
    for (const [key, policy] of Object.entries(migratedOverrides)) {
        if (policy.mode === 'free_then_cheap') {
            const def = { strategy: 'free_then_cheap' };
            if (policy.thinkingLevel)
                def.thinkingLevel = policy.thinkingLevel;
            migratedDefaults[key] = def;
            delete migratedOverrides[key];
        }
        else if (policy.mode === 'fixed') {
            const normalized = { mode: 'lock' };
            if (policy.target !== undefined)
                normalized.target = policy.target;
            if (policy.thinkingLevel !== undefined)
                normalized.thinkingLevel = policy.thinkingLevel;
            migratedOverrides[key] = normalized;
        }
    }
    state.subagentOverrides = migratedOverrides;
    if (Object.keys(migratedDefaults).length > 0)
        state.subagentDefaults = migratedDefaults;
    else
        delete state.subagentDefaults;
    state.disabledProviders = sanitizeDisabledProviders(raw.disabledProviders);
    const migratedLowPrivacyProviders = sanitizeLowPrivacyProviders(raw.lowPrivacyProviders);
    if (migratedLowPrivacyProviders.length > 0)
        state.lowPrivacyProviders = migratedLowPrivacyProviders;
    state.providerPriority = sanitizeProviderPriority(raw.providerPriority);
    state.architecture = (0, types_1.normalizeArchitectureState)(raw.architecture);
    state.peerReview = (0, types_1.normalizePeerReviewPolicy)(raw.peerReview);
    state.localModelLifecycle = (0, localModelLifecycle_1.normalizeLocalModelIdleConfig)(raw.localModelLifecycle);
    if (raw.webAccess !== undefined) {
        state.webAccess = (0, webTools_1.normalizeWebAccessConfig)(raw.webAccess, webTools_1.DEFAULT_WEB_ACCESS_CONFIG);
    }
    if (raw.agentAutoTune !== undefined) {
        state.agentAutoTune = (0, autoTune_1.normalizeAgentAutoTuneState)(raw.agentAutoTune);
    }
    if (raw.providerAvailability && typeof raw.providerAvailability === 'object' && !Array.isArray(raw.providerAvailability)) {
        const cleanAvail = {};
        for (const [k, v] of Object.entries(raw.providerAvailability)) {
            if (!v || typeof v !== 'object' || Array.isArray(v))
                continue;
            const rec = v;
            const pid = (0, providerAvailability_1.normalizeProviderKey)(typeof rec.providerId === 'string' ? rec.providerId : k);
            if (!pid || rec.status !== 'unavailable')
                continue;
            cleanAvail[pid] = {
                providerId: pid,
                status: 'unavailable',
                reason: (typeof rec.reason === 'string' ? rec.reason : 'transient_failure'),
                detail: typeof rec.detail === 'string' ? rec.detail : '',
                actionHint: typeof rec.actionHint === 'string' ? rec.actionHint : '',
                since: typeof rec.since === 'string' ? rec.since : iso(now),
                recoverAt: typeof rec.recoverAt === 'string' ? rec.recoverAt : null,
                nextProbeAt: typeof rec.nextProbeAt === 'string' ? rec.nextProbeAt : iso(now + 1800000),
                failureCount: typeof rec.failureCount === 'number' && Number.isFinite(rec.failureCount) ? Math.max(1, Math.floor(rec.failureCount)) : 1,
                ...(typeof rec.lastErrorCode === 'string' ? { lastErrorCode: rec.lastErrorCode } : {}),
                ...(typeof rec.lastTaskId === 'string' ? { lastTaskId: rec.lastTaskId } : {}),
                acknowledgedByUserAt: typeof rec.acknowledgedByUserAt === 'string' ? rec.acknowledgedByUserAt : null,
            };
        }
        if (Object.keys(cleanAvail).length > 0)
            state.providerAvailability = cleanAvail;
    }
    const migratedSessionSettings = sanitizeSessionSettings(raw.sessionSettings, now, targetCtx, state.routing);
    if (migratedSessionSettings)
        state.sessionSettings = migratedSessionSettings;
    else
        delete state.sessionSettings;
    const migratedMainAgent = normalizeMainAgentState(raw.mainAgent);
    if (migratedMainAgent)
        state.mainAgent = migratedMainAgent;
    else
        delete state.mainAgent;
    state.updatedAt = iso(now);
    return state;
}
function boundTaskLogs(logs) {
    if (!Array.isArray(logs))
        return [];
    const lines = logs.filter((line) => typeof line === 'string');
    const bounded = lines.slice(-MAX_LOGS_PER_TASK);
    const kept = [];
    let chars = 0;
    for (let i = bounded.length - 1; i >= 0; i -= 1) {
        const line = bounded[i];
        if (kept.length > 0 && chars + line.length > MAX_TASK_LOG_CHARS)
            break;
        const clipped = line.length > MAX_TASK_LOG_CHARS ? line.slice(-MAX_TASK_LOG_CHARS) : line;
        kept.push(clipped);
        chars += clipped.length;
    }
    return kept.reverse();
}
function renameSyncWithRetry(src, dst) {
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            fs.renameSync(src, dst);
            return;
        }
        catch (err) {
            lastErr = err;
            const code = err?.code;
            if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')
                throw err;
        }
    }
    throw lastErr;
}
function writeJsonAtomic(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${(0, node_crypto_1.randomUUID)()}.tmp`;
    try {
        // Persist compact JSON: hub-state.json is internal machine state and can be
        // written on every task/log update, so indentation only adds CPU/disk I/O.
        fs.writeFileSync(temporary, JSON.stringify(value) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        renameSyncWithRetry(temporary, file);
    }
    finally {
        try {
            if (fs.existsSync(temporary))
                fs.unlinkSync(temporary);
        }
        catch {
            /* best-effort temp cleanup */
        }
    }
}
const WORKBUDDY_SOURCE_STATE_KEYS = [
    'enabled',
    'edition',
    'loggedIn',
    'auth',
    'selectedModel',
    'allowAutoModelSwitch',
    'autoSwitchScope',
    'allowedAutoModels',
    'maxTurns',
    'creditFuseLimit',
    'officialCredits',
    'activeTaskSpentCredits',
    'expiringSoon',
    'quotaSource',
    'lastSyncAt',
    'freeQuota',
    'credentialHealth',
    'resetTimezone',
    'permissionMode',
];
function normalizedSubagentOverrides(raw) {
    const clean = sanitizeSubagentOverrides(raw ?? {});
    return Object.keys(clean)
        .sort()
        .map((key) => [key, clean[key]]);
}
function normalizedSubagentDefaults(raw) {
    const clean = sanitizeSubagentDefaults(raw ?? {});
    return Object.keys(clean)
        .sort()
        .map((key) => [key, clean[key]]);
}
/** Canonical fingerprint of the schema-relevant slice of state. */
function schemaFingerprint(state, providers) {
    return JSON.stringify({
        routing: state.routing,
        workbuddy: {
            enabled: state.workbuddy.enabled,
            selectedModel: state.workbuddy.selectedModel,
            allowAutoModelSwitch: state.workbuddy.allowAutoModelSwitch,
            allowedAutoModels: state.workbuddy.allowedAutoModels,
        },
        workbuddySources: state.workbuddySources
            ? {
                [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: {
                    enabled: state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN].enabled,
                    selectedModel: state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN].selectedModel,
                    allowAutoModelSwitch: state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN].allowAutoModelSwitch,
                    allowedAutoModels: state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN].allowedAutoModels,
                },
                [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: {
                    enabled: state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL].enabled,
                    selectedModel: state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL].selectedModel,
                    allowAutoModelSwitch: state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL].allowAutoModelSwitch,
                    allowedAutoModels: state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL].allowedAutoModels,
                },
            }
            : undefined,
        cooldowns: Object.keys(state.cooldowns).sort(),
        providers: providers.map((p) => `${p.id}:${p.configured ? 1 : 0}`).sort(),
        subagentOverrides: normalizedSubagentOverrides(state.subagentOverrides),
        subagentDefaults: normalizedSubagentDefaults(state.subagentDefaults),
        disabledProviders: [...(state.disabledProviders ?? [])].sort(),
        architecture: state.architecture,
        autoProjectSessions: Object.entries(state.sessionSettings ?? {})
            .filter(([, entry]) => entry?.auto?.level === 'project')
            .map(([sessionId]) => sessionId)
            .sort(),
        peerReview: state.peerReview,
    });
}
/** True when a routing/override target equals `providerId` or a `${providerId}:*` model key. */
function providerRefMatches(target, providerId) {
    if (typeof target !== 'string')
        return false;
    const value = target.trim();
    return value === providerId || value.startsWith(`${providerId}:`);
}
/**
 * Remove every reference to `providerId` from a HubState in place (Contract v1 §2.4).
 * Pure state mutation only — no config/IO — so it is safe inside `HubStateStore.commit`.
 * WorkBuddy virtual sources / `deepseek` are built-in and never reference a deletable
 * provider id, so they are intentionally left intact.
 */
function cleanupProviderState(state, providerId) {
    const id = typeof providerId === 'string' ? providerId.trim() : '';
    const result = {
        clearedOverrides: [],
        unlockedRouting: false,
        switchedWorkbuddyActiveSource: false,
    };
    if (!id)
        return result;
    delete state.providerSettings[id];
    delete state.quotas[id];
    delete state.cooldowns[id];
    for (const key of Object.keys(state.cooldowns)) {
        if (key.startsWith(`${id}:`))
            delete state.cooldowns[key];
    }
    state.ui.pinnedSlots = state.ui.pinnedSlots.filter((slot) => slot !== id);
    if (Array.isArray(state.disabledProviders)) {
        state.disabledProviders = state.disabledProviders.filter((entry) => entry !== id);
    }
    if (state.providerPriority && Array.isArray(state.providerPriority.order)) {
        state.providerPriority.order = state.providerPriority.order.filter((entry) => entry !== id);
    }
    if (state.subagentOverrides) {
        for (const [key, policy] of Object.entries(state.subagentOverrides)) {
            if (providerRefMatches(policy.target, id)) {
                delete state.subagentOverrides[key];
                result.clearedOverrides.push(key);
            }
        }
    }
    if (providerRefMatches(state.routing?.lockedTarget, id)) {
        state.routing.lockedTarget = 'auto';
        state.routing.allowAgentPickEngine = true;
        result.unlockedRouting = true;
    }
    if (state.workbuddyActiveSource === id) {
        state.workbuddyActiveSource = workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
        result.switchedWorkbuddyActiveSource = true;
    }
    return result;
}
class HubStateStore {
    constructor(options) {
        this.revision = 0;
        this.stateListeners = new Set();
        this.schemaListeners = new Set();
        this.flashListeners = new Set();
        this.watcher = null;
        this.persistTimer = null;
        this.persistDirty = false;
        this.disposed = false;
        this.lastActiveSessionId = null;
        this.hubDir = path.join(options.dataDir, 'hub');
        this.statePath = path.join(this.hubDir, 'hub-state.json');
        this.now = options.now ?? Date.now;
        this.loadCustomModels = options.loadCustomModels;
        this.env = options.env;
        this.resolveAccountCliEnv = options.resolveAccountCliEnv;
        this.resolveCliBinary = options.resolveCliBinary;
        this.cliReady = options.cliReady === true;
        this.compactionOverride = options.compaction;
        (0, config_1.ensureHubConfigFiles)(this.hubDir);
        try {
            (0, workbuddyProfiles_1.migrateLegacyWorkbuddyStateFiles)(this.hubDir);
        }
        catch {
            /* best-effort legacy per-source file copy */
        }
        this.configs = (0, config_1.loadHubConfigs)(this.hubDir);
        this.compaction = (0, contextCompactor_1.normalizeCompactionConfig)({ ...this.configs.compaction, ...(this.compactionOverride ?? {}) }, (0, contextCompactor_1.createDefaultCompactionConfig)());
        this.state = this.loadState();
        this.visible = this.computeVisible();
        this.fingerprint = schemaFingerprint(this.state, this.visible);
        if (options.watch) {
            this.watcher = (0, config_1.watchHubConfigs)(this.hubDir, () => this.reloadConfigs());
        }
    }
    loadState() {
        let raw;
        try {
            raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
        }
        catch {
            raw = undefined;
        }
        const state = migrateState(raw, this.now(), {
            providers: this.configs.providers.providers,
            tiers: this.configs.tiers.tiers,
        });
        this.persist(state);
        return state;
    }
    persist(state) {
        if (this.persistTimer) {
            clearTimeout(this.persistTimer);
            this.persistTimer = null;
        }
        this.persistDirty = false;
        try {
            writeJsonAtomic(this.statePath, state);
        }
        catch {
            /* persistence failures must not crash the hub */
        }
    }
    /** Coalesce bursty per-line task log writes into a single atomic disk flush. */
    schedulePersist(delayMs = 250) {
        if (this.disposed)
            return;
        this.persistDirty = true;
        if (this.persistTimer)
            return;
        this.persistTimer = setTimeout(() => {
            this.persistTimer = null;
            if (this.persistDirty && !this.disposed) {
                this.persist(this.state);
            }
        }, delayMs);
        this.persistTimer.unref?.();
    }
    flushPendingPersist() {
        if (this.persistTimer) {
            clearTimeout(this.persistTimer);
            this.persistTimer = null;
        }
        if (this.persistDirty) {
            this.persist(this.state);
        }
    }
    computeVisible() {
        return (0, config_1.getVisibleProviders)(this.configs.providers, {
            env: this.env,
            loadCustomModels: this.loadCustomModels,
            cliReady: this.cliReady,
            ...(this.resolveAccountCliEnv ? { resolveAccountCliEnv: this.resolveAccountCliEnv } : {}),
            ...(this.resolveCliBinary ? { resolveCliBinary: this.resolveCliBinary } : {}),
        });
    }
    commit(mutate) {
        mutate(this.state);
        const nowMs = this.now();
        if (isObject(this.state.sessionSettings)) {
            const pruned = sanitizeSessionSettings(this.state.sessionSettings, nowMs, { providers: this.configs.providers.providers, tiers: this.configs.tiers.tiers }, this.state.routing);
            if (pruned)
                this.state.sessionSettings = pruned;
            else
                delete this.state.sessionSettings;
        }
        this.state.updatedAt = iso(nowMs);
        this.persist(this.state);
        this.flush();
        return this.state;
    }
    /** Emit state + schema-dirty notifications synchronously to all listeners. */
    flush() {
        if (this.disposed)
            return;
        this.revision += 1;
        const snapshot = this.getPublicSnapshot();
        for (const fn of this.stateListeners) {
            try {
                fn(snapshot);
            }
            catch {
                /* listener errors are isolated */
            }
        }
        const next = schemaFingerprint(this.state, this.visible);
        if (next !== this.fingerprint) {
            this.fingerprint = next;
            for (const fn of this.schemaListeners) {
                try {
                    fn('state', snapshot);
                }
                catch {
                    /* isolated */
                }
            }
        }
    }
    getState() {
        return this.state;
    }
    /** REQ-029 — list non-expired session override entries (newest first). */
    listSessionSettings(nowMs = this.now()) {
        const entries = this.state.sessionSettings;
        if (!isObject(entries))
            return [];
        const out = [];
        for (const [sessionId, entry] of Object.entries(entries)) {
            if (!(0, types_1.normalizeSessionId)(sessionId) || !isObject(entry))
                continue;
            const updatedAt = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0;
            if (updatedAt <= 0 || nowMs - updatedAt > types_1.SESSION_SETTINGS_TTL_MS)
                continue;
            out.push({ sessionId, settings: entry });
        }
        out.sort((a, b) => b.settings.updatedAt - a.settings.updatedAt);
        return out;
    }
    getSessionSettings(sessionIdInput, nowMs = this.now()) {
        const sessionId = (0, types_1.normalizeSessionId)(sessionIdInput);
        if (!sessionId)
            return undefined;
        const entries = this.state.sessionSettings;
        if (!isObject(entries) || !Object.prototype.hasOwnProperty.call(entries, sessionId))
            return undefined;
        const entry = entries[sessionId];
        if (!isObject(entry))
            return undefined;
        const updatedAt = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0;
        if (updatedAt <= 0 || nowMs - updatedAt > types_1.SESSION_SETTINGS_TTL_MS)
            return undefined;
        return entry;
    }
    /** REQ-029 — effective state for a session (global values remain fallback). */
    getEffectiveState(sessionIdInput) {
        const sessionId = (0, types_1.normalizeSessionId)(sessionIdInput);
        if (!sessionId)
            return this.state;
        const entry = this.getSessionSettings(sessionId);
        if (!entry)
            return this.state;
        return (0, types_1.resolveEffectiveStateForSession)(this.state, sessionId);
    }
    /** REQ-029 — update per-session architecture and/or routing overrides. */
    setSessionSettings(sessionIdInput, patch) {
        const sessionId = (0, types_1.normalizeSessionId)(sessionIdInput);
        if (!sessionId) {
            throwStateError('invalid_session_id', 'Invalid session id', 'Provide a non-empty sessionId up to 128 characters without control characters or reserved keys.');
        }
        if (!isObject(patch)) {
            throwStateError('invalid_session_settings', 'Session settings patch must be an object');
        }
        const hasArchitecture = patch.architecture !== undefined;
        const hasRouting = patch.routing !== undefined;
        if (!hasArchitecture && !hasRouting) {
            throwStateError('session_settings_fields_required', 'Session settings patch is empty', 'Provide architecture and/or routing overrides.');
        }
        const targetCtx = { providers: this.configs.providers.providers, tiers: this.configs.tiers.tiers };
        let nextArchitecture;
        let nextAutoLevel;
        if (hasArchitecture) {
            if (!isObject(patch.architecture)) {
                throwStateError('invalid_architecture', 'architecture must be an object');
            }
            const archPatch = patch.architecture;
            const hasMode = archPatch.mode !== undefined &&
                archPatch.mode !== null &&
                String(archPatch.mode).trim() !== '';
            const parsedMode = hasMode ? (0, types_1.normalizeAgentArchitectureMode)(archPatch.mode) : null;
            if (hasMode && !parsedMode) {
                throwStateError('invalid_architecture_mode', `Unknown architecture mode: ${String(archPatch.mode)}`, 'Use one of: solo, auto, demiurge, orchestrator, boss, custom.');
            }
            if (archPatch.restorePrevious !== undefined && typeof archPatch.restorePrevious !== 'boolean') {
                throwStateError('invalid_restore_previous', 'restorePrevious must be a boolean');
            }
            const restorePrevious = archPatch.restorePrevious === true;
            const hasStrict = archPatch.strictRestrictions !== undefined;
            if (hasStrict && typeof archPatch.strictRestrictions !== 'boolean') {
                throwStateError('invalid_strict_restrictions', 'strictRestrictions must be a boolean');
            }
            const rulePatch = archPatch.customRule !== undefined
                ? validateCustomArchitectureRulePatch(archPatch.customRule)
                : undefined;
            if (archPatch.autoLevel !== undefined) {
                if (archPatch.autoLevel !== 'light' && archPatch.autoLevel !== 'project') {
                    throwStateError('invalid_auto_level', 'autoLevel must be light or project');
                }
                nextAutoLevel = archPatch.autoLevel;
            }
            const changesArchitecture = Boolean(parsedMode) || restorePrevious || rulePatch !== undefined || hasStrict;
            if (!changesArchitecture && nextAutoLevel === undefined) {
                throwStateError('architecture_mode_required', 'Architecture mode is required', 'Provide mode (solo|auto|demiurge|orchestrator|boss|custom), restorePrevious: true, customRule, strictRestrictions, or autoLevel.');
            }
            const existing = this.getSessionSettings(sessionId);
            const current = (0, types_1.normalizeArchitectureState)(existing?.architecture ?? this.state.architecture);
            let nextMode = current.mode;
            if (restorePrevious) {
                nextMode =
                    current.mode === 'solo' ? current.previousNonSoloMode ?? 'demiurge' : parsedMode ?? current.mode;
            }
            else if (parsedMode) {
                nextMode = parsedMode;
            }
            if (nextMode === 'solo') {
                if (current.mode !== 'solo') {
                    current.previousNonSoloMode = current.mode;
                }
                else if (!current.previousNonSoloMode) {
                    current.previousNonSoloMode = 'demiurge';
                }
            }
            else {
                delete current.previousNonSoloMode;
            }
            current.mode = nextMode;
            if (hasStrict && archPatch.strictRestrictions === true && !(0, types_1.isStrictRestrictionsAllowedMode)(nextMode)) {
                throwStateError('strict_restrictions_not_allowed', 'Strict restrictions cannot be enabled in Solo or Custom architecture mode.');
            }
            if (hasStrict) {
                if (archPatch.strictRestrictions === true && (0, types_1.isStrictRestrictionsAllowedMode)(nextMode)) {
                    current.strictRestrictions = true;
                }
                else {
                    delete current.strictRestrictions;
                }
            }
            else if (!(0, types_1.isStrictRestrictionsAllowedMode)(nextMode)) {
                delete current.strictRestrictions;
            }
            if (rulePatch !== undefined) {
                const baseRule = (0, types_1.normalizeCustomArchitectureRule)(current.customRule, (0, types_1.createDefaultCustomArchitectureRule)());
                current.customRule = (0, types_1.normalizeCustomArchitectureRule)(rulePatch, baseRule);
            }
            else if (nextMode === 'custom' && !current.customRule) {
                current.customRule = (0, types_1.createDefaultCustomArchitectureRule)();
            }
            if (nextAutoLevel !== undefined && nextMode !== 'auto') {
                throwStateError('auto_level_requires_auto_mode', 'autoLevel can only be set while the conversation is in Auto mode', 'Switch the conversation to Auto first.');
            }
            if (changesArchitecture)
                nextArchitecture = (0, types_1.normalizeArchitectureState)(current);
        }
        let routingPatch;
        let parsedLock;
        if (hasRouting) {
            if (!isObject(patch.routing)) {
                throwStateError('invalid_routing', 'routing must be an object');
            }
            const rp = patch.routing;
            const hasAllow = rp.allowAgentPickEngine !== undefined;
            const hasLock = rp.lockedTarget !== undefined;
            const hasPaid = rp.paidFamilyOrder !== undefined;
            const hasNative = rp.nativeTierFallbackMode !== undefined;
            if (hasAllow && typeof rp.allowAgentPickEngine !== 'boolean') {
                throwStateError('invalid_allow_agent_pick_engine', 'allowAgentPickEngine must be a boolean');
            }
            if (hasLock) {
                if (rp.lockedTarget !== null && typeof rp.lockedTarget !== 'string') {
                    throwStateError('invalid_locked_target', 'lockedTarget must be a string or null', 'Use null, "", or "auto" to unlock routing.');
                }
                parsedLock = (0, types_1.validateRoutingTargetInput)(rp.lockedTarget, targetCtx);
                if (!parsedLock.ok) {
                    const error = new Error(parsedLock.hint ?? parsedLock.error ?? 'invalid_locked_target');
                    error.code = parsedLock.error ?? 'invalid_locked_target';
                    error.hint = parsedLock.hint;
                    throw error;
                }
            }
            if (hasPaid && rp.paidFamilyOrder !== 'workbuddy_first' && rp.paidFamilyOrder !== 'api_first') {
                throwStateError('invalid_paid_family_order', 'paidFamilyOrder must be workbuddy_first or api_first');
            }
            if (hasNative &&
                rp.nativeTierFallbackMode !== 'passthrough_with_warning' &&
                rp.nativeTierFallbackMode !== 'block') {
                throwStateError('invalid_native_tier_fallback_mode', 'nativeTierFallbackMode must be passthrough_with_warning or block');
            }
            if (!hasAllow && !hasLock && !hasPaid && !hasNative) {
                throwStateError('routing_fields_required', 'Routing patch is empty', 'Provide allowAgentPickEngine, lockedTarget, paidFamilyOrder, or nativeTierFallbackMode.');
            }
            routingPatch = rp;
        }
        const nowMs = this.now();
        return this.commit((state) => {
            const entries = isObject(state.sessionSettings) ? state.sessionSettings : {};
            const existing = entries[sessionId];
            const entry = {
                ...(isObject(existing) ? existing : {}),
                updatedAt: nowMs,
            };
            if (nextArchitecture) {
                entry.architecture = nextArchitecture;
                // Choosing a mode starts the conversation over at the light level.
                delete entry.auto;
            }
            if (nextAutoLevel) {
                entry.auto = {
                    level: nextAutoLevel,
                    pinned: true,
                    reason: 'panel',
                    at: nowMs,
                    ...(existing?.auto?.files ? { files: existing.auto.files } : {}),
                };
            }
            if (routingPatch) {
                const baseRouting = isObject(existing) && isObject(existing.routing) ? existing.routing : state.routing;
                const nextRouting = {
                    allowAgentPickEngine: baseRouting.allowAgentPickEngine,
                    lockedTarget: baseRouting.lockedTarget,
                    ...(baseRouting.paidFamilyOrder ? { paidFamilyOrder: baseRouting.paidFamilyOrder } : {}),
                    ...(baseRouting.nativeTierFallbackMode
                        ? { nativeTierFallbackMode: baseRouting.nativeTierFallbackMode }
                        : {}),
                };
                if (typeof routingPatch.allowAgentPickEngine === 'boolean') {
                    nextRouting.allowAgentPickEngine = routingPatch.allowAgentPickEngine;
                }
                if (parsedLock) {
                    nextRouting.lockedTarget = parsedLock.canonical;
                    if (parsedLock.isUnlock && typeof routingPatch.allowAgentPickEngine !== 'boolean') {
                        nextRouting.allowAgentPickEngine = true;
                    }
                }
                if (routingPatch.paidFamilyOrder === 'workbuddy_first' || routingPatch.paidFamilyOrder === 'api_first') {
                    nextRouting.paidFamilyOrder = routingPatch.paidFamilyOrder;
                }
                if (routingPatch.nativeTierFallbackMode === 'passthrough_with_warning' ||
                    routingPatch.nativeTierFallbackMode === 'block') {
                    nextRouting.nativeTierFallbackMode = routingPatch.nativeTierFallbackMode;
                }
                entry.routing = nextRouting;
            }
            if (!isObject(state.sessionSettings))
                state.sessionSettings = {};
            state.sessionSettings[sessionId] = entry;
        });
    }
    /** Record the Auto level of one conversation without touching its other overrides. */
    setSessionAutoLevel(sessionIdInput, next) {
        const sessionId = (0, types_1.normalizeSessionId)(sessionIdInput);
        if (!sessionId)
            throwStateError('invalid_session_id', 'Invalid session id');
        const nowMs = this.now();
        const auto = (0, types_1.normalizeAutoLevelState)({ ...next, at: nowMs });
        if (!auto)
            throwStateError('invalid_auto_level', 'autoLevel must be light or project');
        return this.commit((state) => {
            if (!isObject(state.sessionSettings))
                state.sessionSettings = {};
            const existing = state.sessionSettings[sessionId];
            state.sessionSettings[sessionId] = {
                ...(isObject(existing) ? existing : {}),
                auto,
                updatedAt: nowMs,
            };
        });
    }
    /** REQ-029 — drop one session's overrides so it falls back to global defaults. */
    getProviderGroups() {
        return this.state.providerGroups ? { ...this.state.providerGroups } : {};
    }
    setProviderGroups(groups) {
        return this.commit((s) => {
            s.providerGroups = { ...groups };
        });
    }
    clearSessionSettings(sessionIdInput) {
        const sessionId = (0, types_1.normalizeSessionId)(sessionIdInput);
        if (!sessionId) {
            throwStateError('invalid_session_id', 'Invalid session id');
        }
        return this.commit((state) => {
            const entries = state.sessionSettings;
            if (!isObject(entries))
                return;
            if (Object.prototype.hasOwnProperty.call(entries, sessionId))
                delete entries[sessionId];
            if (Object.keys(entries).length === 0)
                delete state.sessionSettings;
        });
    }
    /**
     * REQ-010 — set or clear ONLY one session's architecture override.
     * Preserves routing/disabledProviders/providerPriority overrides and never touches global state.
     */
    setSessionArchitectureOverride(sessionIdInput, architectureInput) {
        const sessionId = (0, types_1.normalizeSessionId)(sessionIdInput);
        if (!sessionId) {
            throwStateError('invalid_session_id', 'Invalid session id');
        }
        const nowMs = this.now();
        if (architectureInput === undefined || architectureInput === null) {
            return this.commit((state) => {
                const entries = state.sessionSettings;
                if (!isObject(entries) || !Object.prototype.hasOwnProperty.call(entries, sessionId))
                    return;
                const raw = entries[sessionId];
                if (!isObject(raw))
                    return;
                const entry = raw;
                if (entry.architecture !== undefined)
                    delete entry.architecture;
                const hasRouting = entry.routing !== undefined && entry.routing !== null;
                const hasDisabled = Array.isArray(entry.disabledProviders);
                const hasPriority = entry.providerPriority !== undefined && entry.providerPriority !== null;
                if (!hasRouting && !hasDisabled && !hasPriority && !entry.auto) {
                    delete entries[sessionId];
                    if (Object.keys(entries).length === 0)
                        delete state.sessionSettings;
                }
                else {
                    entry.updatedAt = nowMs;
                }
            });
        }
        const nextArchitecture = (0, types_1.normalizeArchitectureState)(architectureInput);
        return this.commit((state) => {
            const entries = isObject(state.sessionSettings) ? state.sessionSettings : {};
            const existing = entries[sessionId];
            const entry = {
                ...(isObject(existing) ? existing : {}),
                updatedAt: nowMs,
                architecture: nextArchitecture,
            };
            if (!isObject(state.sessionSettings))
                state.sessionSettings = {};
            state.sessionSettings[sessionId] = entry;
        });
    }
    getConfigs() {
        return this.configs;
    }
    getCompactionConfig() {
        return { ...this.compaction };
    }
    setCompactionConfig(patch) {
        this.compaction = (0, contextCompactor_1.normalizeCompactionConfig)({ ...this.compaction, ...(patch ?? {}) });
        this.flush();
        return { ...this.compaction };
    }
    getVisibleProviders() {
        return this.visible;
    }
    /** Contract UI v3.6 §2 — refresh CLI readiness after login/re-probe. */
    setCliReady(ready) {
        const next = Boolean(ready);
        if (next === this.cliReady)
            return false;
        this.cliReady = next;
        this.visible = this.computeVisible();
        this.flush();
        return true;
    }
    buildWorkbuddySourceSnapshot(sourceId) {
        const sourceState = getWorkbuddySourceState(this.state, sourceId);
        const provider = this.configs.providers.providers.find((p) => p.id === sourceId);
        const edition = (0, workbuddyProfiles_1.editionForSourceId)(sourceId);
        const resetTimezone = (0, timezone_1.normalizeResetTimezone)(sourceState.resetTimezone ?? provider?.resetTimezone, edition === 'intl' ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL : timezone_1.DEFAULT_RESET_TIMEZONE_CN);
        let safeConfig;
        if (provider) {
            const { apiKey: _apiKey, apiKeyEnc: _apiKeyEnc, ...rest } = provider;
            const cleaned = { ...rest };
            if (cleaned.api_key_ref?.startsWith('inline:'))
                delete cleaned.api_key_ref;
            safeConfig = cleaned;
        }
        return {
            providerId: sourceId,
            label: provider?.label ?? (0, workbuddyProfiles_1.labelForWorkbuddySource)(sourceId),
            edition,
            loggedIn: sourceState.loggedIn ?? false,
            profileDir: (0, workbuddyProfiles_1.getWorkbuddyProfileDir)(this.hubDir, sourceId),
            profileIsolated: true,
            resetTimezone,
            selectedModel: sourceState.selectedModel,
            ...(safeConfig ? { config: safeConfig } : {}),
            ...(sourceState.freeQuota ? { freeQuota: sourceState.freeQuota } : {}),
            ...(sourceState.credentialHealth ? { credentialHealth: sourceState.credentialHealth } : {}),
        };
    }
    getPublicSnapshot(deepseekStats) {
        const localModelsStatus = this.localModelStatusProvider?.();
        return {
            ...(localModelsStatus ? { localModelsStatus } : {}),
            version: 1,
            revision: this.revision,
            state: this.state,
            providers: this.visible,
            mainAgent: this.getMainAgentView(),
            tiers: this.configs.tiers.tiers,
            cliReady: this.cliReady,
            ...(deepseekStats !== undefined ? { deepseekStats } : {}),
            compaction: { ...this.compaction },
            workbuddyActiveSource: (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(this.state.workbuddyActiveSource) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN,
            workbuddySources: {
                [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: this.buildWorkbuddySourceSnapshot(workbuddyProfiles_1.WORKBUDDY_SOURCE_CN),
                [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: this.buildWorkbuddySourceSnapshot(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL),
            },
        };
    }
    setRouting(patch) {
        const hasLockedTarget = Object.prototype.hasOwnProperty.call(patch, 'lockedTarget') && patch.lockedTarget !== undefined;
        let parsedLock;
        if (hasLockedTarget) {
            parsedLock = (0, types_1.validateRoutingTargetInput)(patch.lockedTarget, {
                providers: this.configs.providers.providers,
                tiers: this.configs.tiers.tiers,
            });
            if (!parsedLock.ok) {
                const error = new Error(parsedLock.hint ?? parsedLock.error ?? 'invalid_locked_target');
                error.code = parsedLock.error ?? 'invalid_locked_target';
                error.hint = parsedLock.hint;
                throw error;
            }
        }
        return this.commit((state) => {
            if (typeof patch.allowAgentPickEngine === 'boolean')
                state.routing.allowAgentPickEngine = patch.allowAgentPickEngine;
            if (parsedLock) {
                state.routing.lockedTarget = parsedLock.canonical;
                if (parsedLock.isUnlock && typeof patch.allowAgentPickEngine !== 'boolean') {
                    state.routing.allowAgentPickEngine = true;
                }
            }
            if (patch.paidFamilyOrder === 'workbuddy_first' || patch.paidFamilyOrder === 'api_first')
                state.routing.paidFamilyOrder = patch.paidFamilyOrder;
            if (patch.nativeTierFallbackMode === 'passthrough_with_warning' ||
                patch.nativeTierFallbackMode === 'block')
                state.routing.nativeTierFallbackMode = patch.nativeTierFallbackMode;
        });
    }
    /** Single source of truth for explicit lock/unlock: null/""/"auto" unlock and clear stale targets. */
    setLockedTarget(rawTarget) {
        if (rawTarget === undefined)
            return this.getState();
        const parsed = (0, types_1.validateRoutingTargetInput)(rawTarget, {
            providers: this.configs.providers.providers,
            tiers: this.configs.tiers.tiers,
        });
        if (!parsed.ok) {
            const error = new Error(parsed.hint ?? parsed.error ?? 'invalid_locked_target');
            error.code = parsed.error ?? 'invalid_locked_target';
            error.hint = parsed.hint;
            throw error;
        }
        return this.setRouting({
            allowAgentPickEngine: parsed.isUnlock,
            lockedTarget: parsed.canonical,
        });
    }
    getWorkbuddyActiveSource() {
        return (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(this.state.workbuddyActiveSource) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
    }
    getWorkbuddySourceState(sourceId) {
        return getWorkbuddySourceState(this.state, sourceId);
    }
    setWorkbuddyActiveSource(sourceId) {
        return this.commit((state) => {
            ensureWorkbuddySources(state);
            state.workbuddyActiveSource = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
        });
    }
    setWorkbuddyConfig(patch, sourceIdOrOptions) {
        return this.commit((state) => {
            const sources = ensureWorkbuddySources(state);
            let selector;
            let patchSelectedSource = false;
            if (typeof sourceIdOrOptions === 'string') {
                selector = sourceIdOrOptions;
            }
            else if (isObject(sourceIdOrOptions)) {
                selector =
                    sourceIdOrOptions.sourceId ??
                        sourceIdOrOptions.providerId ??
                        sourceIdOrOptions.source ??
                        sourceIdOrOptions.edition;
            }
            if (selector === undefined) {
                const patchSelector = patch.sourceId ?? patch.providerId ?? patch.source;
                if (patchSelector !== undefined) {
                    selector = patchSelector;
                    patchSelectedSource = true;
                }
            }
            const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(selector) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
            const target = sources[canonical];
            const cleanPatch = {};
            for (const key of WORKBUDDY_SOURCE_STATE_KEYS) {
                const value = patch[key];
                if (value !== undefined) {
                    cleanPatch[key] = value;
                }
            }
            if (cleanPatch.edition !== undefined) {
                cleanPatch.edition = (0, types_1.normalizeWorkbuddyEdition)(cleanPatch.edition);
            }
            if (cleanPatch.allowedAutoModels !== undefined) {
                cleanPatch.allowedAutoModels = Array.isArray(cleanPatch.allowedAutoModels)
                    ? cleanPatch.allowedAutoModels.filter((m) => typeof m === 'string')
                    : [];
            }
            if (cleanPatch.resetTimezone !== undefined) {
                cleanPatch.resetTimezone = (0, timezone_1.normalizeResetTimezone)(cleanPatch.resetTimezone, canonical === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL
                    ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL
                    : timezone_1.DEFAULT_RESET_TIMEZONE_CN);
            }
            if (cleanPatch.loggedIn === true && cleanPatch.enabled === undefined) {
                cleanPatch.enabled = true;
            }
            // Contract P0 v1 §R3.2 — auth is authoritative; loggedIn is always derived.
            const authPatched = cleanPatch.auth !== undefined;
            const loggedInPatched = cleanPatch.loggedIn !== undefined;
            delete cleanPatch.auth;
            delete cleanPatch.loggedIn;
            Object.assign(target, cleanPatch);
            if (authPatched) {
                target.auth = (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(patch.auth);
            }
            else if (loggedInPatched) {
                if (patch.loggedIn === true) {
                    target.auth = { state: 'unverified_local', verifiedAt: null };
                }
                else {
                    const existingState = (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(target.auth).state;
                    if (existingState !== 'auth_expired' && existingState !== 'account_restricted') {
                        target.auth = { state: 'disconnected', verifiedAt: null };
                    }
                    else {
                        target.auth = (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(target.auth);
                    }
                }
            }
            else if (target.auth !== undefined) {
                target.auth = (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(target.auth);
            }
            if (target.auth !== undefined) {
                target.loggedIn = (0, workbuddyProfiles_1.isWorkbuddyAuthLoggedIn)(target.auth.state);
            }
            if (canonical === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN) {
                if (state.workbuddy !== target) {
                    Object.assign(state.workbuddy, target);
                }
                state.workbuddySources = {
                    [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: state.workbuddy,
                    [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: sources[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL],
                };
            }
            else {
                state.workbuddySources = {
                    [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: state.workbuddy,
                    [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: target,
                };
            }
            if (patchSelectedSource) {
                state.workbuddyActiveSource = canonical;
            }
            if (isObject(sourceIdOrOptions) && sourceIdOrOptions.setActive === true) {
                state.workbuddyActiveSource = canonical;
            }
        });
    }
    setProviderSetting(providerId, patch) {
        return this.commit((state) => {
            const current = state.providerSettings[providerId] ?? {};
            state.providerSettings[providerId] = { ...current, ...patch };
        });
    }
    setPinnedSlots(slots) {
        return this.commit((state) => {
            state.ui.pinnedSlots = clampPinned(slots);
        });
    }
    setCapsuleMetric(metric) {
        return this.commit((state) => {
            state.ui.capsuleMetric = normalizeCapsuleMetric(metric);
        });
    }
    getLocalModelLifecycleConfig() {
        return (0, localModelLifecycle_1.normalizeLocalModelIdleConfig)(this.state.localModelLifecycle);
    }
    setLocalModelLifecycleConfig(patch) {
        return this.commit((state) => {
            state.localModelLifecycle = (0, localModelLifecycle_1.normalizeLocalModelIdleConfig)(patch, (0, localModelLifecycle_1.normalizeLocalModelIdleConfig)(state.localModelLifecycle));
        });
    }
    getWebAccessConfig() {
        return (0, webTools_1.normalizeWebAccessConfig)(this.state.webAccess, webTools_1.DEFAULT_WEB_ACCESS_CONFIG);
    }
    setWebAccessConfig(patch) {
        return this.commit((state) => {
            state.webAccess = (0, webTools_1.normalizeWebAccessConfig)(patch, this.getWebAccessConfig());
        });
    }
    getAgentAutoTuneState() {
        return (0, autoTune_1.normalizeAgentAutoTuneState)(this.state.agentAutoTune);
    }
    /** Local HUD-only mode setter (never exposed to Agent MCP/HTTP). */
    setAgentAutoTuneMode(mode) {
        const cleanMode = mode === 'approve' || mode === 'auto_safe' ? mode : 'off';
        this.commit((state) => {
            const cur = (0, autoTune_1.normalizeAgentAutoTuneState)(state.agentAutoTune);
            const nowIso = new Date(this.now()).toISOString();
            cur.mode = cleanMode;
            cur.auditLog = [
                { at: nowIso, action: 'set_mode', summary: `Mode set to ${cleanMode}`, actor: 'user' },
                ...cur.auditLog,
            ].slice(0, 30);
            state.agentAutoTune = cur;
        });
        return this.getAgentAutoTuneState();
    }
    applyValidatedAutoTune(changes, reason, actor, proposalId) {
        const nowMs = this.now();
        const nowIso = new Date(nowMs).toISOString();
        const snapshotId = (0, autoTune_1.createAutoTuneId)('snap');
        const summaryParts = [];
        this.commit((state) => {
            const cur = (0, autoTune_1.normalizeAgentAutoTuneState)(state.agentAutoTune);
            const snap = {
                snapshotId,
                createdAt: nowIso,
                reason: reason.slice(0, 200),
                providerPriority: state.providerPriority ? JSON.parse(JSON.stringify(state.providerPriority)) : undefined,
                disabledProviders: Array.isArray(state.disabledProviders) ? [...state.disabledProviders] : [],
                cooldowns: state.cooldowns ? JSON.parse(JSON.stringify(state.cooldowns)) : {},
                localModelLifecycle: state.localModelLifecycle ? JSON.parse(JSON.stringify(state.localModelLifecycle)) : undefined,
            };
            cur.snapshots = [snap, ...cur.snapshots].slice(0, 10);
            if (changes.providerPriorityOrder && changes.providerPriorityOrder.length > 0) {
                state.providerPriority = {
                    enabled: true,
                    order: [...changes.providerPriorityOrder],
                };
                summaryParts.push(`priority(${changes.providerPriorityOrder.slice(0, 3).join('>')})`);
            }
            if (changes.clearStaleCooldowns) {
                const nextCd = {};
                let cleared = 0;
                for (const [k, v] of Object.entries(state.cooldowns || {})) {
                    const untilMs = v?.until ? Date.parse(v.until) : 0;
                    if (Number.isFinite(untilMs) && untilMs > nowMs)
                        nextCd[k] = v;
                    else
                        cleared += 1;
                }
                state.cooldowns = nextCd;
                summaryParts.push(`cleared_stale_cd(${cleared})`);
            }
            if (changes.quarantineModels && changes.quarantineModels.length > 0) {
                if (!state.cooldowns)
                    state.cooldowns = {};
                for (const item of changes.quarantineModels) {
                    const dur = item.durationSec ?? 3600;
                    state.cooldowns[item.nodeKey] = {
                        until: new Date(nowMs + dur * 1000).toISOString(),
                        reason: item.reason || 'auto_tune_quarantine',
                        retryAfterSec: dur,
                        lastFailedAt: nowIso,
                    };
                }
                summaryParts.push(`quarantined(${changes.quarantineModels.length})`);
            }
            if (changes.enableProviders && changes.enableProviders.length > 0) {
                const enableSet = new Set(changes.enableProviders);
                state.disabledProviders = (state.disabledProviders || []).filter((id) => !enableSet.has(id));
                summaryParts.push(`enabled(${changes.enableProviders.join(',')})`);
            }
            if (changes.disableProviders && changes.disableProviders.length > 0) {
                const curDisabled = new Set(state.disabledProviders || []);
                for (const id of changes.disableProviders)
                    curDisabled.add(id);
                state.disabledProviders = [...curDisabled];
                summaryParts.push(`disabled(${changes.disableProviders.join(',')})`);
            }
            if (changes.idleShutdownMinutes) {
                const curIdle = (0, localModelLifecycle_1.normalizeLocalModelIdleConfig)(state.localModelLifecycle);
                if (changes.idleShutdownMinutes.local !== undefined) {
                    curIdle.idleTimeoutMs = changes.idleShutdownMinutes.local * 60000;
                }
                if (changes.idleShutdownMinutes.cli !== undefined) {
                    curIdle.cliIdleTimeoutMs = changes.idleShutdownMinutes.cli * 60000;
                }
                if (changes.idleShutdownMinutes.ide !== undefined) {
                    curIdle.ideIdleTimeoutMs = changes.idleShutdownMinutes.ide * 60000;
                }
                state.localModelLifecycle = curIdle;
                summaryParts.push('idle_ttl');
            }
            if (proposalId) {
                cur.proposals = cur.proposals.map((p) => p.proposalId === proposalId
                    ? { ...p, status: 'applied', appliedAt: nowIso, snapshotId }
                    : p);
            }
            const summary = summaryParts.join(', ') || 'no-op';
            cur.auditLog = [
                { at: nowIso, action: 'apply', summary: `${reason.slice(0, 80)} [${summary}]`, actor },
                ...cur.auditLog,
            ].slice(0, 30);
            state.agentAutoTune = cur;
        });
        return { snapshotId, summary: summaryParts.join(', ') || 'no-op' };
    }
    proposeOrApplyAutoTune(input) {
        const cur = this.getAgentAutoTuneState();
        const validated = (0, autoTune_1.validateAutoTuneChanges)(input.changes);
        if (validated.ok === false) {
            return {
                ok: false,
                status: validated.status,
                code: validated.code,
                error: validated.error,
                mode: cur.mode,
            };
        }
        const reason = typeof input.reason === 'string' && input.reason.trim()
            ? input.reason.trim().slice(0, 200)
            : 'Agent optimization proposal';
        if (input.dryRun === true) {
            return {
                ok: true,
                status: 200,
                mode: cur.mode,
                outcome: 'dry_run',
                changes: validated.changes,
            };
        }
        if (cur.mode === 'off') {
            return {
                ok: false,
                status: 403,
                code: 'AUTO_TUNE_DISABLED',
                error: 'Agent Auto-Tune is OFF. Enable APPROVE or AUTO_SAFE in the Subject Harness HUD first.',
                mode: cur.mode,
            };
        }
        if (cur.mode === 'approve') {
            const proposalId = (0, autoTune_1.createAutoTuneId)('prop');
            const nowIso = new Date(this.now()).toISOString();
            const proposal = {
                proposalId,
                createdAt: nowIso,
                reason,
                changes: validated.changes,
                status: 'pending',
            };
            this.commit((state) => {
                const next = (0, autoTune_1.normalizeAgentAutoTuneState)(state.agentAutoTune);
                next.proposals = [proposal, ...next.proposals].slice(0, 10);
                next.auditLog = [
                    { at: nowIso, action: 'propose', summary: reason.slice(0, 120), actor: 'agent' },
                    ...next.auditLog,
                ].slice(0, 30);
                state.agentAutoTune = next;
            });
            return {
                ok: true,
                status: 200,
                mode: cur.mode,
                outcome: 'proposed',
                proposalId,
                changes: validated.changes,
            };
        }
        const applied = this.applyValidatedAutoTune(validated.changes, reason, 'agent');
        return {
            ok: true,
            status: 200,
            mode: cur.mode,
            outcome: 'applied',
            snapshotId: applied.snapshotId,
            summary: applied.summary,
            changes: validated.changes,
        };
    }
    reviewAutoTuneProposal(proposalId, action) {
        const cur = this.getAgentAutoTuneState();
        const target = cur.proposals.find((p) => p.proposalId === proposalId && p.status === 'pending');
        if (!target)
            return { ok: false, error: 'proposal_not_found' };
        if (action === 'reject') {
            const nowIso = new Date(this.now()).toISOString();
            this.commit((state) => {
                const next = (0, autoTune_1.normalizeAgentAutoTuneState)(state.agentAutoTune);
                next.proposals = next.proposals.map((p) => p.proposalId === proposalId ? { ...p, status: 'rejected' } : p);
                next.auditLog = [
                    { at: nowIso, action: 'reject', summary: `Rejected ${proposalId}`, actor: 'user' },
                    ...next.auditLog,
                ].slice(0, 30);
                state.agentAutoTune = next;
            });
            return { ok: true };
        }
        const res = this.applyValidatedAutoTune(target.changes, target.reason, 'user', proposalId);
        return { ok: true, snapshotId: res.snapshotId, summary: res.summary };
    }
    rollbackAutoTune(snapshotId) {
        const cur = this.getAgentAutoTuneState();
        const target = snapshotId
            ? cur.snapshots.find((s) => s.snapshotId === snapshotId)
            : cur.snapshots[0];
        if (!target)
            return { ok: false, error: 'snapshot_not_found' };
        const nowIso = new Date(this.now()).toISOString();
        this.commit((state) => {
            if (target.providerPriority)
                state.providerPriority = JSON.parse(JSON.stringify(target.providerPriority));
            if (Array.isArray(target.disabledProviders))
                state.disabledProviders = [...target.disabledProviders];
            if (target.cooldowns)
                state.cooldowns = JSON.parse(JSON.stringify(target.cooldowns));
            if (target.localModelLifecycle)
                state.localModelLifecycle = JSON.parse(JSON.stringify(target.localModelLifecycle));
            const next = (0, autoTune_1.normalizeAgentAutoTuneState)(state.agentAutoTune);
            next.snapshots = next.snapshots.filter((s) => s.snapshotId !== target.snapshotId);
            next.auditLog = [
                { at: nowIso, action: 'rollback', summary: `Rolled back ${target.snapshotId}`, actor: 'user' },
                ...next.auditLog,
            ].slice(0, 30);
            state.agentAutoTune = next;
        });
        return { ok: true, restoredSnapshotId: target.snapshotId };
    }
    setLocalModelStatusProvider(provider) {
        this.localModelStatusProvider = provider;
    }
    /** REQ-022 — switch main-agent architecture; Solo remembers the previous non-solo mode for one-click restore. */
    setArchitectureMode(modeInput, opts = {}) {
        const hasMode = modeInput !== undefined && modeInput !== null && String(modeInput).trim() !== '';
        const parsedMode = hasMode ? (0, types_1.normalizeAgentArchitectureMode)(modeInput) : null;
        if (hasMode && !parsedMode) {
            throwStateError('invalid_architecture_mode', `Unknown architecture mode: ${String(modeInput)}`, 'Use one of: solo, auto, demiurge, orchestrator, boss, custom.');
        }
        const hasStrict = opts.strictRestrictions !== undefined;
        if (hasStrict && typeof opts.strictRestrictions !== 'boolean') {
            throwStateError('invalid_strict_restrictions', 'strictRestrictions must be a boolean');
        }
        if (!parsedMode && opts.restorePrevious !== true && opts.customRule === undefined && !hasStrict) {
            throwStateError('architecture_mode_required', 'Architecture mode is required', 'Provide mode (solo|auto|demiurge|orchestrator|boss|custom), restorePrevious: true, customRule, or strictRestrictions.');
        }
        const rulePatch = opts.customRule !== undefined ? validateCustomArchitectureRulePatch(opts.customRule) : undefined;
        return this.commit((state) => {
            const current = (0, types_1.normalizeArchitectureState)(state.architecture);
            let nextMode = current.mode;
            if (opts.restorePrevious === true) {
                nextMode = current.mode === 'solo' ? current.previousNonSoloMode ?? 'demiurge' : parsedMode ?? current.mode;
            }
            else if (parsedMode) {
                nextMode = parsedMode;
            }
            if (opts.strictRestrictions === true && !(0, types_1.isStrictRestrictionsAllowedMode)(nextMode)) {
                throwStateError('strict_restrictions_not_allowed', 'Strict restrictions cannot be enabled in Solo or Custom architecture mode.');
            }
            if (nextMode === 'solo') {
                if (current.mode !== 'solo') {
                    current.previousNonSoloMode = current.mode;
                }
                else if (!current.previousNonSoloMode) {
                    current.previousNonSoloMode = 'demiurge';
                }
            }
            else {
                delete current.previousNonSoloMode;
            }
            current.mode = nextMode;
            if (hasStrict) {
                if (opts.strictRestrictions === true && (0, types_1.isStrictRestrictionsAllowedMode)(nextMode)) {
                    current.strictRestrictions = true;
                }
                else {
                    delete current.strictRestrictions;
                }
            }
            else if (!(0, types_1.isStrictRestrictionsAllowedMode)(nextMode)) {
                delete current.strictRestrictions;
            }
            if (rulePatch !== undefined) {
                const baseRule = (0, types_1.normalizeCustomArchitectureRule)(current.customRule, (0, types_1.createDefaultCustomArchitectureRule)());
                current.customRule = (0, types_1.normalizeCustomArchitectureRule)(rulePatch, baseRule);
            }
            else if (nextMode === 'custom' && !current.customRule) {
                current.customRule = (0, types_1.createDefaultCustomArchitectureRule)();
            }
            state.architecture = (0, types_1.normalizeArchitectureState)(current);
            if (nextMode === 'boss') {
                const fallbackMain = deriveDefaultMainAgentState(state);
                const currentMain = normalizeMainAgentState(state.mainAgent, fallbackMain) ?? fallbackMain;
                state.mainAgent = { ...currentMain, operatingMode: 'packet_only' };
            }
            state.peerReview = (0, types_1.normalizePeerReviewPolicy)(state.peerReview);
        });
    }
    /** REQ-022 — update the persisted Custom architecture rule without changing mode. */
    setCustomArchitectureRule(patch) {
        const rulePatch = validateCustomArchitectureRulePatch(patch);
        return this.commit((state) => {
            const current = (0, types_1.normalizeArchitectureState)(state.architecture);
            const baseRule = (0, types_1.normalizeCustomArchitectureRule)(current.customRule, (0, types_1.createDefaultCustomArchitectureRule)());
            current.customRule = (0, types_1.normalizeCustomArchitectureRule)(rulePatch, baseRule);
            state.architecture = current;
        });
    }
    /** REQ-023 — bounded peer-review policy switch (placeholder wired in Batch 1). */
    setPeerReviewPolicy(patch) {
        const nextPatch = validatePeerReviewPatch(patch);
        return this.commit((state) => {
            const base = (0, types_1.normalizePeerReviewPolicy)(state.peerReview);
            state.peerReview = (0, types_1.normalizePeerReviewPolicy)(nextPatch, base);
        });
    }
    /** REQ-015 MVP2+ — normalized MainAgent state (derived lazily when not yet persisted). */
    getMainAgentState() {
        const fallback = deriveDefaultMainAgentState(this.state);
        const current = normalizeMainAgentState(this.state.mainAgent, fallback) ?? fallback;
        return (0, contractV1_1.resolveArchitecturePolicy)(this.state.architecture).dispatchOnly && current.operatingMode !== 'packet_only'
            ? { ...current, operatingMode: 'packet_only' }
            : current;
    }
    /** REQ-015 MVP2+ — public MainAgent view + takeover candidates + guard telemetry. */
    getMainAgentView() {
        return buildMainAgentView({ state: this.state, providers: this.visible, env: this.env ?? process.env, now: this.now() });
    }
    /** REQ-015 MVP2+ — switch operating mode (direct | packet_only) and clamp return-token cap. */
    setMainAgentOperatingMode(modeInput, opts = {}) {
        const mode = normalizeMainAgentOperatingMode(modeInput);
        if (!mode)
            throwStateError('invalid_main_agent_mode', 'MainAgent operating mode must be "direct" or "packet_only".', 'Use one of: direct, packet_only.');
        if ((0, contractV1_1.resolveArchitecturePolicy)(this.state.architecture).dispatchOnly && mode === 'direct') {
            throw new contractV1_1.ContractViolationError('BOSS_IMPLEMENTATION_FORBIDDEN', 'BOSS architecture is dispatch-and-verify only; direct implementation is forbidden.', 409, { mode: 'boss' });
        }
        const state = this.commit((draft) => {
            const base = this.getMainAgentState();
            const maxReturnTokens = opts.maxReturnTokens !== undefined
                ? normalizeMainAgentMaxTokens(opts.maxReturnTokens, base.maxReturnTokens) : base.maxReturnTokens;
            draft.mainAgent = { ...base, operatingMode: mode, maxReturnTokens };
        });
        return { state, mainAgent: this.getMainAgentView() };
    }
    /** REQ-015 MVP2+ — lossless promote/switch takeover with Solo/DeepSeek guards re-checked. */
    takeoverMainAgent(payload, opts = {}) {
        const request = parseMainAgentTakeoverRequest(payload);
        const result = planMainAgentTakeover({
            current: this.getMainAgentState(), request, providers: this.visible, tasks: this.state.tasks, cooldowns: this.state.cooldowns,
            ...(this.state.disabledProviders ? { disabledProviders: this.state.disabledProviders } : {}),
            selectedModels: collectMainAgentSelectedModels(this.state),
            ...(this.state.architecture?.mode ? { architectureMode: this.state.architecture.mode } : {}),
            env: opts.env ?? this.env ?? process.env, now: this.now(),
        });
        const state = this.commit((draft) => { draft.mainAgent = result.nextState; });
        return { state, action: request.action, handoff: result.handoff, mainAgent: this.getMainAgentView() };
    }
    /** Atomically update a provider's credential/endpoint, reload configs, and return the public snapshot. */
    updateProviderConfig(providerId, patch) {
        (0, config_1.updateProviderConfigInFile)(this.hubDir, providerId, patch);
        this.reloadConfigs();
        this.markProviderAvailable(providerId);
        return this.getPublicSnapshot();
    }
    /** Record a classified provider failure into the auto-recovering availability ledger. */
    recordProviderFailure(providerId, error, opts) {
        const key = (0, providerAvailability_1.normalizeProviderKey)(providerId);
        if (!key)
            return null;
        // Concurrent busy/occupancy errors must never trigger long-term unavailability.
        if ((0, providerAvailability_1.isBusyOccupancyError)(error, opts?.fallbackKind))
            return null;
        const nowMs = this.now();
        const prior = this.state.providerAvailability?.[key];
        const recentlyHealthy = (0, providerAvailability_1.wasProviderRecentlyHealthy)(key, this.state.tasks || [], nowMs);
        const classified = (0, providerAvailability_1.classifyProviderFailure)(error, {
            fallbackKind: opts?.fallbackKind,
            retryAfterSec: opts?.retryAfterSec,
            priorFailureCount: prior?.failureCount ?? 0,
            recentlyHealthy,
        });
        let saved = null;
        this.commit((draft) => {
            if (!draft.providerAvailability)
                draft.providerAvailability = {};
            saved = (0, providerAvailability_1.markProviderUnavailable)(draft.providerAvailability, {
                providerId: key,
                reason: classified.reason,
                detail: classified.detail,
                actionHint: classified.actionHint,
                recoverAfterSec: classified.recoverAfterSec,
                errorCode: classified.errorCode,
                taskId: opts?.taskId,
            }, nowMs);
        });
        return saved;
    }
    /** Mark a provider available again (called on task success, login recovery, or recheck). */
    markProviderAvailable(providerId) {
        const key = (0, providerAvailability_1.normalizeProviderKey)(providerId);
        if (!key || !this.state.providerAvailability?.[key])
            return false;
        let cleared = false;
        this.commit((draft) => {
            cleared = (0, providerAvailability_1.markProviderAvailable)(draft.providerAvailability, key);
            if (draft.providerAvailability && Object.keys(draft.providerAvailability).length === 0) {
                delete draft.providerAvailability;
            }
        });
        return cleared;
    }
    /** Acknowledge unavailable-provider HUD alerts (clears capsule badge + yellow banner, keeps provider detail notice). */
    acknowledgeProviderAlerts(providerIds) {
        const nowMs = this.now();
        let acknowledged = 0;
        this.commit((draft) => {
            acknowledged = (0, providerAvailability_1.acknowledgeProviderAlerts)(draft.providerAvailability, providerIds, nowMs);
        });
        return { ok: true, acknowledged };
    }
    /** Re-evaluate a provider's local login/credit preflight and restore it if clear. */
    recheckProviderAvailability(providerId) {
        const key = (0, providerAvailability_1.normalizeProviderKey)(providerId);
        const nowMs = this.now();
        const stateWithoutPersisted = { ...this.state, providerAvailability: undefined };
        const preflight = (0, providerAvailability_1.evaluateProviderPreflight)(key, stateWithoutPersisted, nowMs);
        if (!preflight.unavailable) {
            this.markProviderAvailable(key);
            return { ok: true, providerId: key, available: true, record: null };
        }
        let rec = null;
        this.commit((draft) => {
            if (!draft.providerAvailability)
                draft.providerAvailability = {};
            rec = (0, providerAvailability_1.markProviderUnavailable)(draft.providerAvailability, {
                providerId: key,
                reason: preflight.reason ?? 'transient_failure',
                detail: preflight.detail,
                actionHint: preflight.actionHint,
                recoverAt: preflight.recoverAt ?? null,
            }, nowMs);
        });
        return { ok: true, providerId: key, available: false, record: rec };
    }
    /** Atomically append a new custom provider, reload configs, and return the public snapshot. */
    addProvider(input) {
        (0, config_1.addProviderToConfigFile)(this.hubDir, input);
        this.reloadConfigs();
        return this.getPublicSnapshot();
    }
    /**
     * Phase 2B — hard-delete a user-created provider and purge all of its references
     * from HubState. Built-in / custom_models / not-found ids are rejected with the
     * coded errors raised by `deleteProviderFromConfigFile` before any state mutation.
     */
    deleteProvider(providerId, opts) {
        const id = typeof providerId === 'string' ? providerId.trim() : '';
        const visible = this.visible.find((entry) => entry.id === id);
        if (visible?.source === 'custom_models') {
            throw new config_1.HubConfigError('custom_models_readonly', 'custom_models providers are read-only; disable in Hub or promote to a Hub provider instead', 403);
        }
        // Delegates to config: coded errors for builtin (403) / not-found (404) / invalid id (400).
        (0, config_1.deleteProviderFromConfigFile)(this.hubDir, providerId, opts);
        // Refresh configs from disk without emitting, so the single commit below flushes
        // a consistent snapshot carrying both fresh providers and the cleaned state.
        try {
            this.refreshConfigs();
        }
        catch {
            /* keep previous configs on reload failure */
        }
        this.commit((state) => {
            cleanupProviderState(state, id);
        });
        return this.getPublicSnapshot();
    }
    /** Enable or disable a provider (globally or scoped to a single session per REQ-039). */
    setProviderDisabled(providerId, disabled, sessionIdInput) {
        const id = typeof providerId === 'string' ? providerId.trim() : '';
        if (!id)
            return this.state;
        const sessionId = (0, types_1.normalizeSessionId)(sessionIdInput);
        if (sessionId) {
            const nowMs = this.now();
            return this.commit((state) => {
                if (!isObject(state.sessionSettings))
                    state.sessionSettings = {};
                const existing = isObject(state.sessionSettings[sessionId])
                    ? state.sessionSettings[sessionId]
                    : undefined;
                const baseList = existing && Array.isArray(existing.disabledProviders)
                    ? existing.disabledProviders
                    : (state.disabledProviders ?? []);
                const set = new Set(baseList);
                if (disabled)
                    set.add(id);
                else
                    set.delete(id);
                state.sessionSettings[sessionId] = {
                    ...(existing ?? {}),
                    disabledProviders: [...set].sort(),
                    updatedAt: nowMs,
                };
            });
        }
        return this.commit((state) => {
            const set = new Set(state.disabledProviders ?? []);
            if (disabled)
                set.add(id);
            else
                set.delete(id);
            state.disabledProviders = [...set].sort();
        });
    }
    /** REQ-055 — replace the user-defined low-privacy provider group (global list of provider IDs). */
    setLowPrivacyProviders(providerIds) {
        if (!Array.isArray(providerIds)) {
            throwStateError('invalid_low_privacy_providers', 'providerIds must be an array', 'Provide an array of provider IDs to include in the low-privacy group.');
        }
        const normalized = sanitizeLowPrivacyProviders(providerIds);
        return this.commit((state) => {
            if (normalized.length > 0)
                state.lowPrivacyProviders = normalized;
            else
                delete state.lowPrivacyProviders;
        });
    }
    /**
     * REQ-055 — one-click disable/enable all low-privacy providers for one session only.
     * Never touches global disabledProviders or other sessions; effective resolution unions
     * the session's disabled list with global lowPrivacyProviders while the flag is true.
     */
    setLowPrivacyDisabled(disabled, sessionIdInput) {
        const sessionId = (0, types_1.normalizeSessionId)(sessionIdInput);
        if (!sessionId) {
            throwStateError('invalid_session_id', 'Invalid session id', 'Provide a non-empty sessionId up to 128 characters without control characters or reserved keys.');
        }
        if (typeof disabled !== 'boolean') {
            throwStateError('invalid_low_privacy_disabled', 'disabled must be a boolean');
        }
        const nowMs = this.now();
        return this.commit((state) => {
            if (!isObject(state.sessionSettings)) {
                if (!disabled)
                    return;
                state.sessionSettings = {};
            }
            const entries = state.sessionSettings;
            const existing = isObject(entries[sessionId])
                ? entries[sessionId]
                : undefined;
            if (disabled) {
                entries[sessionId] = {
                    ...(existing ?? {}),
                    lowPrivacyDisabled: true,
                    updatedAt: nowMs,
                };
                return;
            }
            if (!existing)
                return;
            const entry = { ...existing, updatedAt: nowMs };
            delete entry.lowPrivacyDisabled;
            const hasArch = entry.architecture !== undefined && entry.architecture !== null;
            const hasRouting = entry.routing !== undefined && entry.routing !== null;
            const hasDisabled = Array.isArray(entry.disabledProviders);
            const hasPriority = entry.providerPriority !== undefined && entry.providerPriority !== null;
            const hasSwarm = entry.swarmEnabled === true ||
                typeof entry.swarmExclusiveWrite === 'boolean' ||
                typeof entry.swarmAllowWorkerSpawn === 'boolean';
            if (!hasArch && !entry.auto && !hasRouting && !hasDisabled && !hasPriority && !hasSwarm) {
                delete entries[sessionId];
                if (Object.keys(entries).length === 0)
                    delete state.sessionSettings;
            }
            else {
                entries[sessionId] = entry;
            }
        });
    }
    /** REQ-059 — Read per-session Swarm settings (defaults: enabled=false, exclusiveWrite=true, allowWorkerSpawn=false). */
    getSessionSwarmSettings(sessionIdInput) {
        const sessionId = (0, types_1.normalizeSessionId)(sessionIdInput);
        const entry = sessionId && isObject(this.state.sessionSettings)
            ? this.state.sessionSettings[sessionId]
            : undefined;
        return {
            enabled: entry?.swarmEnabled === true,
            exclusiveWrite: typeof entry?.swarmExclusiveWrite === 'boolean' ? entry.swarmExclusiveWrite : true,
            allowWorkerSpawn: entry?.swarmAllowWorkerSpawn === true,
        };
    }
    /** REQ-059 — Update per-session Swarm toggle / policy switches (HUD / IPC only). */
    setSessionSwarmSettings(sessionIdInput, patch) {
        const sessionId = (0, types_1.normalizeSessionId)(sessionIdInput);
        if (!sessionId) {
            throwStateError('invalid_session_id', 'Invalid session id', 'Provide a non-empty sessionId up to 128 characters without control characters or reserved keys.');
        }
        this.lastActiveSessionId = sessionId;
        const nowMs = this.now();
        return this.commit((state) => {
            if (!isObject(state.sessionSettings))
                state.sessionSettings = {};
            const entries = state.sessionSettings;
            const existing = isObject(entries[sessionId])
                ? entries[sessionId]
                : undefined;
            const entry = { ...(existing ?? {}), updatedAt: nowMs };
            if (typeof patch.enabled === 'boolean') {
                if (patch.enabled)
                    entry.swarmEnabled = true;
                else
                    delete entry.swarmEnabled;
            }
            if (typeof patch.exclusiveWrite === 'boolean') {
                if (patch.exclusiveWrite === false)
                    entry.swarmExclusiveWrite = false;
                else
                    delete entry.swarmExclusiveWrite;
            }
            if (typeof patch.allowWorkerSpawn === 'boolean') {
                if (patch.allowWorkerSpawn)
                    entry.swarmAllowWorkerSpawn = true;
                else
                    delete entry.swarmAllowWorkerSpawn;
            }
            const hasAny = (entry.architecture !== undefined && entry.architecture !== null) ||
                entry.auto !== undefined ||
                (entry.routing !== undefined && entry.routing !== null) ||
                Array.isArray(entry.disabledProviders) ||
                (entry.providerPriority !== undefined && entry.providerPriority !== null) ||
                entry.lowPrivacyDisabled === true ||
                entry.swarmEnabled === true ||
                typeof entry.swarmExclusiveWrite === 'boolean' ||
                typeof entry.swarmAllowWorkerSpawn === 'boolean';
            if (!hasAny) {
                delete entries[sessionId];
                if (Object.keys(entries).length === 0)
                    delete state.sessionSettings;
            }
            else {
                entries[sessionId] = entry;
            }
        });
    }
    /** REQ-059 — Return the most recently touched Swarm session id (in-memory). */
    getLastActiveSessionId() {
        return this.lastActiveSessionId;
    }
    /** REQ-059 — Return all session ids that currently have Swarm enabled. */
    getSwarmEnabledSessions() {
        const entries = isObject(this.state.sessionSettings) ? this.state.sessionSettings : null;
        if (!entries)
            return [];
        const out = [];
        for (const [sid, raw] of Object.entries(entries)) {
            if (isObject(raw) && raw.swarmEnabled === true) {
                out.push(sid);
            }
        }
        return out;
    }
    /** Update the user-defined subagent provider priority order and enabled flag (global or per-session REQ-039). */
    setProviderPriority(patch, sessionIdInput) {
        const sessionId = (0, types_1.normalizeSessionId)(sessionIdInput);
        if (sessionId) {
            const nowMs = this.now();
            return this.commit((state) => {
                if (!isObject(state.sessionSettings))
                    state.sessionSettings = {};
                const existing = isObject(state.sessionSettings[sessionId])
                    ? state.sessionSettings[sessionId]
                    : undefined;
                const current = sanitizeProviderPriority(existing?.providerPriority ?? state.providerPriority);
                const nextEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled;
                const nextOrder = patch.order !== undefined ? sanitizeProviderPriorityOrder(patch.order) : current.order;
                state.sessionSettings[sessionId] = {
                    ...(existing ?? {}),
                    providerPriority: { enabled: nextEnabled, order: nextOrder },
                    updatedAt: nowMs,
                };
            });
        }
        return this.commit((state) => {
            const current = sanitizeProviderPriority(state.providerPriority);
            const nextEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled;
            const nextOrder = patch.order !== undefined ? sanitizeProviderPriorityOrder(patch.order) : current.order;
            state.providerPriority = { enabled: nextEnabled, order: nextOrder };
        });
    }
    /** Set or clear a per-subagent model override policy. */
    setSubagentOverride(subagentKey, policy) {
        return this.commit((state) => {
            if (!subagentKey)
                return;
            if (!state.subagentOverrides)
                state.subagentOverrides = {};
            if (policy == null || policy.mode === 'inherit') {
                delete state.subagentOverrides[subagentKey];
                if (state.subagentDefaults) {
                    delete state.subagentDefaults[subagentKey];
                    if (Object.keys(state.subagentDefaults).length === 0)
                        delete state.subagentDefaults;
                }
                return;
            }
            if (policy.mode === 'free_then_cheap') {
                delete state.subagentOverrides[subagentKey];
                const clean = { strategy: 'free_then_cheap' };
                if (isThinkingLevel(policy.thinkingLevel))
                    clean.thinkingLevel = policy.thinkingLevel;
                if (!state.subagentDefaults)
                    state.subagentDefaults = {};
                state.subagentDefaults[subagentKey] = clean;
                return;
            }
            if (policy.mode === 'lock' || policy.mode === 'fixed') {
                const clean = { mode: 'lock' };
                if (typeof policy.target === 'string')
                    clean.target = policy.target;
                if (isThinkingLevel(policy.thinkingLevel))
                    clean.thinkingLevel = policy.thinkingLevel;
                state.subagentOverrides[subagentKey] = clean;
                if (state.subagentDefaults) {
                    delete state.subagentDefaults[subagentKey];
                    if (Object.keys(state.subagentDefaults).length === 0)
                        delete state.subagentDefaults;
                }
            }
        });
    }
    /** Set or clear a per-subagent default routing strategy. */
    setSubagentDefault(subagentKey, policy) {
        return this.commit((state) => {
            if (!subagentKey)
                return;
            if (policy == null) {
                if (state.subagentDefaults) {
                    delete state.subagentDefaults[subagentKey];
                    if (Object.keys(state.subagentDefaults).length === 0)
                        delete state.subagentDefaults;
                }
                return;
            }
            if (!isSubagentDefaultStrategy(policy.strategy))
                return;
            const clean = { strategy: policy.strategy };
            if (isThinkingLevel(policy.thinkingLevel))
                clean.thinkingLevel = policy.thinkingLevel;
            if (!state.subagentDefaults)
                state.subagentDefaults = {};
            state.subagentDefaults[subagentKey] = clean;
        });
    }
    setCooldown(nodeKey, entry) {
        const nowMs = this.now();
        return this.commit((state) => {
            state.cooldowns[nodeKey] = entry;
            if (nodeKey.endsWith(':*')) {
                const untilMs = Date.parse(entry.until);
                if (Number.isFinite(untilMs) && untilMs <= nowMs) {
                    (0, providerAvailability_1.markProviderAvailable)(state.providerAvailability, nodeKey.slice(0, -2));
                }
            }
        });
    }
    /** REQ-056 — clear all active cooldowns for a provider / IDE worker node keys. */
    clearCooldownsForProvider(providerId) {
        const id = typeof providerId === 'string' ? providerId.trim() : '';
        if (!id)
            return false;
        let changed = false;
        for (const key of Object.keys(this.state.cooldowns)) {
            if (key === id || key.startsWith(`${id}:`)) {
                delete this.state.cooldowns[key];
                changed = true;
            }
        }
        if (changed)
            this.commit(() => undefined);
        return changed;
    }
    clearExpiredCooldowns() {
        const now = this.now();
        let changed = false;
        for (const [key, entry] of Object.entries(this.state.cooldowns)) {
            const until = Date.parse(entry.until);
            if (!Number.isFinite(until) || until <= now) {
                delete this.state.cooldowns[key];
                changed = true;
            }
        }
        if (changed)
            this.commit(() => undefined);
        return changed;
    }
    isCoolingDown(nodeKey) {
        const entry = this.state.cooldowns[nodeKey];
        if (!entry)
            return false;
        const until = Date.parse(entry.until);
        return Number.isFinite(until) && until > this.now();
    }
    updateQuota(snapshot) {
        return this.commit((state) => {
            state.quotas[snapshot.providerId] = snapshot;
            if (snapshot.providerId === 'deepseek' &&
                typeof snapshot.balance === 'number' &&
                Number.isFinite(snapshot.balance)) {
                state.deepseek.balanceCny = snapshot.balance;
            }
        });
    }
    /** Contract UI v3.6 §2 — atomically sync live DeepSeek balance into state + quotas. */
    syncDeepseekBalance(balanceCny, patch = {}) {
        return this.commit((state) => {
            const hasBalance = typeof balanceCny === 'number' && Number.isFinite(balanceCny);
            if (hasBalance)
                state.deepseek.balanceCny = balanceCny;
            if (!hasBalance && patch.balance === undefined)
                return;
            const prev = state.quotas.deepseek;
            const next = {
                ...(prev ?? {}),
                providerId: 'deepseek',
                driver: patch.driver ?? prev?.driver ?? 'balance_api',
                status: patch.status ?? prev?.status ?? 'ok',
                source: patch.source ?? prev?.source ?? 'deepseek_monitor',
                currency: patch.currency ?? prev?.currency ?? 'CNY',
                updatedAt: patch.updatedAt ?? new Date(this.now()).toISOString(),
                ...(hasBalance ? { balance: balanceCny } : {}),
                ...(patch.balance !== undefined ? { balance: patch.balance } : {}),
            };
            state.quotas.deepseek = next;
        });
    }
    upsertTask(task) {
        return this.commit((state) => {
            const index = state.tasks.findIndex((t) => t.taskId === task.taskId);
            // Zero-body guard + bounded/redacted prompt/thinking/messages for persistence.
            const sanitized = (0, taskMetadata_1.sanitizeTaskForStorage)(task, { nowIso: iso(this.now()) });
            const trimmed = { ...sanitized, logs: boundTaskLogs(sanitized.logs) };
            if (index < 0)
                state.tasks.push(trimmed);
            else
                state.tasks[index] = trimmed;
            if (state.tasks.length > MAX_TASKS)
                state.tasks = state.tasks.slice(-MAX_TASKS);
        });
    }
    findTask(taskId) {
        const task = this.state.tasks.find((t) => t.taskId === taskId);
        return task ? (0, taskMetadata_1.sanitizeTaskForStorage)(task, { nowIso: iso(this.now()) }) : undefined;
    }
    appendTaskLog(taskId, line) {
        const task = this.state.tasks.find((t) => t.taskId === taskId);
        if (!task)
            return;
        const sanitizedLine = (0, contextCompactor_1.sanitizeHistoryLogLine)(line);
        if (sanitizedLine === null)
            return;
        task.logs = boundTaskLogs([...task.logs, sanitizedLine]);
        task.updatedAt = iso(this.now());
        this.schedulePersist();
        this.flush();
    }
    emitFlash(event) {
        const full = { ...event, timestamp: this.now() };
        for (const fn of this.flashListeners) {
            try {
                fn(full);
            }
            catch {
                /* isolated */
            }
        }
        return full;
    }
    /** Reload config files from disk into memory without emitting events. */
    refreshConfigs() {
        this.configs = (0, config_1.loadHubConfigs)(this.hubDir);
        this.compaction = (0, contextCompactor_1.normalizeCompactionConfig)({
            ...this.configs.compaction,
            ...(this.compactionOverride ?? {}),
        });
        this.visible = this.computeVisible();
    }
    reloadConfigs() {
        try {
            this.refreshConfigs();
            this.flush();
        }
        catch {
            /* keep previous configs on reload failure */
        }
    }
    onStateChange(fn) {
        this.stateListeners.add(fn);
        return () => this.stateListeners.delete(fn);
    }
    onSchemaDirty(fn) {
        this.schemaListeners.add(fn);
        return () => this.schemaListeners.delete(fn);
    }
    onFlash(fn) {
        this.flashListeners.add(fn);
        return () => this.flashListeners.delete(fn);
    }
    dispose() {
        this.flushPendingPersist();
        this.disposed = true;
        this.watcher?.close();
        this.watcher = null;
        this.stateListeners.clear();
        this.schemaListeners.clear();
        this.flashListeners.clear();
    }
}
exports.HubStateStore = HubStateStore;
// ───────────────────────────── runtime.json ─────────────────────────────
function lstatOrNull(file) {
    try {
        return fs.lstatSync(file);
    }
    catch {
        return null;
    }
}
/** Read runtime.json safely (returns null if missing, symlink, or invalid). */
function readRuntimeFile(hubDir) {
    const file = path.join(hubDir, 'runtime.json');
    const stat = lstatOrNull(file);
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.size > 8192)
        return null;
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed?.version !== 1 ||
            typeof parsed.port !== 'number' ||
            typeof parsed.pid !== 'number' ||
            typeof parsed.instance !== 'string' ||
            typeof parsed.token !== 'string') {
            return null;
        }
        return parsed;
    }
    catch {
        return null;
    }
}
/** Atomically write runtime.json (mode 0o600). Rejects symlinked targets. */
function writeRuntimeFile(hubDir, info) {
    const file = path.join(hubDir, 'runtime.json');
    fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
    const existing = lstatOrNull(file);
    if (existing && existing.isSymbolicLink())
        throw new Error('Refusing to write runtime.json: symlink detected');
    const temporary = `${file}.${process.pid}.${(0, node_crypto_1.randomUUID)()}.tmp`;
    try {
        fs.writeFileSync(temporary, JSON.stringify(info, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, file);
    }
    finally {
        if (fs.existsSync(temporary))
            fs.unlinkSync(temporary);
    }
    return file;
}
/** Remove runtime.json only when it belongs to `instance` (or when no instance is given). */
function removeRuntimeFile(hubDir, instance) {
    const file = path.join(hubDir, 'runtime.json');
    const stat = lstatOrNull(file);
    if (!stat || stat.isSymbolicLink())
        return;
    if (instance) {
        try {
            const current = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (current.instance && current.instance !== instance)
                return;
        }
        catch {
            return;
        }
    }
    try {
        fs.unlinkSync(file);
    }
    catch {
        /* already gone */
    }
}
var types_3 = require("./types");
Object.defineProperty(exports, "isProviderDisabled", { enumerable: true, get: function () { return types_3.isProviderDisabled; } });
//# sourceMappingURL=stateStore.js.map