"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAIN_AGENT_MAX_RETURN_TOKENS = exports.MAIN_AGENT_MIN_RETURN_TOKENS = exports.DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS = exports.MAIN_AGENT_STATE_VERSION = void 0;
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
/**
 * MainAgent state slice — constants, normalization, candidate listing, takeover
 * planning and compact-return builders. Pure functions only; re-exported by
 * ../stateStore for backward compatibility.
 */
const contractV1_1 = require("../contractV1");
const contextCompactor_1 = require("../contextCompactor");
const cooldownState_1 = require("./cooldownState");
const types_1 = require("../types");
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
function isThinkingLevel(value) {
    return value === 'off' || value === 'low' || value === 'medium' || value === 'high';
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
    return typeof value === 'string' && types_1.WORKBUDDY_PERMISSION_MODES.includes(value);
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
    const compactedTokens = (0, contextCompactor_1.estimateTokens)(compactedSummary);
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
            if (cooldownKeys.some((key) => (0, cooldownState_1.isCooldownActive)(input.cooldowns?.[key], now))) {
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
    if ([providerId, `${providerId}:${modelId}`].some((key) => (0, cooldownState_1.isCooldownActive)(input.cooldowns?.[key], now))) {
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
    const compactedTokens = (0, contextCompactor_1.estimateTokens)(compactedSummary);
    const decisions = normalizeDecisions([...current.decisions, ...request.decisions]);
    const handoffId = `handoff-${now.toString(36)}-${providerId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const activeCooldowns = Object.entries(input.cooldowns ?? {})
        .filter(([, entry]) => (0, cooldownState_1.isCooldownActive)(entry, now))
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
    const tokenEstimate = (0, contextCompactor_1.estimateTokens)(summary);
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
//# sourceMappingURL=mainAgentState.js.map