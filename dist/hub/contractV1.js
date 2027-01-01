"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.ContractRetryGate = exports.ContractViolationError = exports.DEFAULT_RETRY_POLICY = exports.ARTIFACT_KINDS = exports.FAILURE_KINDS = exports.CONTRACT_VERSION = void 0;
exports.normalizeRelativePath = normalizeRelativePath;
exports.isPathWithinWriteDomain = isPathWithinWriteDomain;
exports.isArtifactRef = isArtifactRef;
exports.normalizeArtifactRef = normalizeArtifactRef;
exports.isDeepSeekTarget = isDeepSeekTarget;
exports.isSoloModeActive = isSoloModeActive;
exports.resolveArchitecturePolicy = resolveArchitecturePolicy;
exports.assertArchitectureActionAllowed = assertArchitectureActionAllowed;
exports.applyArchitecturePolicyToPacket = applyArchitecturePolicyToPacket;
exports.architecturePromptSuffix = architecturePromptSuffix;
exports.assertDispatchAllowed = assertDispatchAllowed;
exports.parseTaskPacket = parseTaskPacket;
exports.validateTaskPacket = validateTaskPacket;
exports.buildSubagentReportDirective = buildSubagentReportDirective;
exports.buildDispatchEnvelope = buildDispatchEnvelope;
exports.redactContractSecrets = redactContractSecrets;
exports.sanitizeContractText = sanitizeContractText;
exports.shouldOffloadContractText = shouldOffloadContractText;
exports.summarizeContractText = summarizeContractText;
exports.artifactDir = artifactDir;
exports.writeArtifact = writeArtifact;
exports.resolveArtifactPath = resolveArtifactPath;
exports.verifyArtifactRef = verifyArtifactRef;
exports.normalizeDiffText = normalizeDiffText;
exports.computeDiffHash = computeDiffHash;
exports.computeWorkspaceChangesHash = computeWorkspaceChangesHash;
exports.isChangedPathAllowed = isChangedPathAllowed;
exports.parseSubagentReportTrailer = parseSubagentReportTrailer;
exports.buildSubagentReport = buildSubagentReport;
exports.buildSubagentReportFromTaskResult = buildSubagentReportFromTaskResult;
exports.acceptSubagentReport = acceptSubagentReport;
exports.classifyContractFailure = classifyContractFailure;
/**
 * REQ-015 Contract v1 — Stage A (frozen, additive).
 * Self-contained validation / envelope / report / retry contract for Hub subagent dispatch.
 */
const node_crypto_1 = require("node:crypto");
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const contextCompactor_1 = require("./contextCompactor");
const types_1 = require("./types");
exports.CONTRACT_VERSION = 'req-015-contract-v1';
exports.FAILURE_KINDS = [
    'app-logic', 'test-logic', 'env/dep', 'api/network', 'config/data', 'unknown', 'terminal',
];
exports.ARTIFACT_KINDS = ['log', 'diff', 'patch', 'report', 'snapshot'];
exports.DEFAULT_RETRY_POLICY = Object.freeze({
    envRetries: 2,
    codeRepairRounds: 2,
    fallbackOn: ['quota_exhausted', '429', 'timeout', '503', 'context'],
});
const DEFAULT_ACCEPTANCE = 'Task objective completed and reported via SubagentReport.';
class ContractViolationError extends Error {
    constructor(code, messageOrIssues, status = 400, details) {
        const message = typeof messageOrIssues === 'string'
            ? messageOrIssues
            : messageOrIssues.map((i) => (i.field ? `${i.field}: ${i.message}` : i.message)).join('; ');
        super(message);
        this.name = 'ContractViolationError';
        this.code = code;
        this.status = status;
        this.details = details ?? (typeof messageOrIssues === 'string' ? undefined : { issues: messageOrIssues });
    }
}
exports.ContractViolationError = ContractViolationError;
const PERMISSION_MODES = ['acceptEdits', 'bypassPermissions', 'default', 'plan', 'dontAsk', 'auto'];
const HASH = /^[a-fA-F0-9]{64}$/;
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function str(value) {
    return typeof value === 'string' ? value.trim() : '';
}
function toPosix(p) {
    return String(p ?? '').replace(/\\/g, '/');
}
function nonNegInt(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}
function sha256Hex(data) {
    return (0, node_crypto_1.createHash)('sha256').update(data).digest('hex');
}
function normalizeHashOrEmpty(value) {
    return typeof value === 'string' && HASH.test(value) ? value.toLowerCase() : '';
}
function intInRange(v, min, max) {
    return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}
function normalizeRelativePath(p) {
    if (typeof p !== 'string')
        return '';
    return toPosix(p).split('/').filter((seg) => seg !== '' && seg !== '.').join('/');
}
function lexicalNormalize(p) {
    const s = toPosix(p).trim();
    const isAbs = s.startsWith('/') || /^[A-Za-z]:\//.test(s);
    const out = [];
    for (const seg of s.split('/')) {
        if (!seg || seg === '.')
            continue;
        if (seg === '..') {
            if (out.length && out[out.length - 1] !== '..')
                out.pop();
            else if (!isAbs)
                out.push('..');
        }
        else {
            out.push(seg);
        }
    }
    const joined = out.join('/');
    return isAbs ? `/${joined}` : joined;
}
function isPathWithinWriteDomain(candidate, writeDomain) {
    const c = str(candidate);
    const w = str(writeDomain);
    if (!c)
        return false;
    const isAbs = c.startsWith('/') || /^[A-Za-z]:\//.test(c);
    let depth = 0;
    for (const seg of c.split('/')) {
        if (!seg || seg === '.')
            continue;
        if (seg === '..') {
            depth -= 1;
            if (depth < 0)
                return false;
        }
        else {
            depth += 1;
        }
    }
    if (!isAbs)
        return true;
    const cn = lexicalNormalize(c);
    const wn = lexicalNormalize(w);
    return !!wn && (cn === wn || cn.startsWith(wn.endsWith('/') ? wn : `${wn}/`));
}
function isArtifactRef(value) {
    if (!isRecord(value))
        return false;
    return exports.ARTIFACT_KINDS.includes(value.kind)
        && typeof value.path === 'string' && value.path.trim().length > 0
        && typeof value.sha256 === 'string' && HASH.test(value.sha256)
        && typeof value.bytes === 'number' && Number.isInteger(value.bytes) && value.bytes >= 0
        && typeof value.offloaded === 'boolean';
}
function normalizeArtifactRef(value) {
    return {
        kind: value.kind,
        path: normalizeRelativePath(value.path),
        sha256: value.sha256.toLowerCase(),
        bytes: value.bytes,
        offloaded: value.offloaded,
    };
}
function optionalString(value, field, add) {
    if (value === undefined)
        return undefined;
    const s = str(value);
    if (!s) {
        add('INVALID_FIELD', field, `${field} must be a non-empty string`);
        return undefined;
    }
    return s;
}
function isDeepSeekTarget(target) {
    const canonical = (0, types_1.normalizeRoutingTarget)(target);
    return canonical === 'deepseek' || canonical.startsWith('deepseek:');
}
function fileDeclaresSolo(content) {
    for (const raw of String(content).split(/\r?\n/)) {
        let line = raw.trim();
        if (!line)
            continue;
        line = line.replace(/^(?:[-*+]\s+|#{1,6}\s+|\d+[.)]\s+)/, '').trim();
        if (/^AGY_SOLO\s*=\s*1\s*$/i.test(line))
            return true;
        const m = line.match(/^(?:solo\s+mode|单人模式)\s*[:：]\s*(.+)$/i);
        if (!m)
            continue;
        const value = m[1].trim().toLowerCase().replace(/[.;,，。]$/, '');
        if (['on', 'enabled', 'true', '1', 'yes', '开启', '启用', '是'].includes(value))
            return true;
    }
    return false;
}
function isSoloModeActive(input = {}) {
    const env = input.env ?? process.env;
    if (['1', 'true'].includes(str(env.AGY_SOLO).toLowerCase()))
        return true;
    const depth = Number(str(env.AGY_DELEGATION_DEPTH));
    if (Number.isFinite(depth) && depth >= 1)
        return true;
    for (const dir of input.dirs ?? []) {
        for (const name of ['AGENTS.md', 'GEMINI.md']) {
            try {
                if (fileDeclaresSolo(node_fs_1.default.readFileSync(node_path_1.default.join(dir, name), 'utf8')))
                    return true;
            }
            catch {
                /* absent or unreadable — ignore */
            }
        }
    }
    return false;
}
const ARCHITECTURE_MODES_FOR_POLICY = [
    'solo', 'auto', 'demiurge', 'orchestrator', 'boss', 'custom',
];
function isArchitecturePolicyInput(value) {
    return Boolean(value &&
        typeof value === 'object' &&
        'canImplement' in value &&
        'allowSubagents' in value);
}
function resolveArchitecturePolicy(architecture) {
    const rawMode = architecture && typeof architecture === 'object'
        ? String(architecture.mode ?? '').trim().toLowerCase()
        : '';
    const safeArchitecture = architecture &&
        typeof architecture === 'object' &&
        ARCHITECTURE_MODES_FOR_POLICY.includes(rawMode)
        ? architecture
        : undefined;
    const normalized = (0, types_1.normalizeArchitectureState)(safeArchitecture);
    const mode = normalized.mode;
    if (mode === 'solo') {
        return {
            mode,
            allowSubagents: false,
            allowDagOrchestrator: false,
            blindMainAgent: false,
            dispatchOnly: false,
            canImplement: true,
            requiresPacket: false,
            verificationRequired: false,
        };
    }
    if (mode === 'boss') {
        return {
            mode,
            allowSubagents: true,
            allowDagOrchestrator: true,
            blindMainAgent: true,
            dispatchOnly: true,
            canImplement: false,
            requiresPacket: true,
            verificationRequired: true,
        };
    }
    if (mode === 'custom') {
        const rule = normalized.customRule;
        const maxSubagentTurns = rule && typeof rule.maxSubagentTurns === 'number' && Number.isFinite(rule.maxSubagentTurns)
            ? Math.min(100, Math.max(1, Math.round(rule.maxSubagentTurns)))
            : undefined;
        const allowedTiers = rule?.allowedTiers?.map((tier) => tier.trim()).filter(Boolean);
        const customPromptSnippet = typeof rule?.customPromptSnippet === 'string'
            ? rule.customPromptSnippet.trim().slice(0, types_1.MAX_CUSTOM_PROMPT_SNIPPET_LENGTH)
            : '';
        return {
            mode,
            allowSubagents: rule?.allowSubagents !== false,
            allowDagOrchestrator: rule?.allowDagOrchestrator !== false,
            blindMainAgent: rule?.blindMainAgent === true,
            dispatchOnly: false,
            canImplement: true,
            requiresPacket: false,
            verificationRequired: rule?.blindMainAgent === true,
            ...(maxSubagentTurns !== undefined ? { maxSubagentTurns } : {}),
            ...(allowedTiers && allowedTiers.length > 0 ? { allowedTiers } : {}),
            ...(customPromptSnippet ? { customPromptSnippet } : {}),
        };
    }
    const autoLevel = mode === 'auto' ? (safeArchitecture?.autoLevel === 'project' ? 'project' : 'light') : undefined;
    if (autoLevel === 'light') {
        return {
            mode,
            autoLevel,
            allowSubagents: true,
            allowDagOrchestrator: true,
            blindMainAgent: false,
            dispatchOnly: false,
            canImplement: true,
            requiresPacket: false,
            verificationRequired: false,
        };
    }
    // Demiurge is a controlled "subagents as a tool" mode with deterministic write gates.
    // Orchestrator and legacy states remain permissive for DAG/backward compatibility.
    const resolvedMode = mode === 'orchestrator' ? 'orchestrator' : 'demiurge';
    if (resolvedMode === 'demiurge') {
        return {
            mode: resolvedMode,
            ...(autoLevel ? { autoLevel } : {}),
            allowSubagents: true,
            allowDagOrchestrator: true,
            blindMainAgent: false,
            dispatchOnly: false,
            canImplement: true,
            requiresPacket: false,
            verificationRequired: false,
            requiresPacketForWrite: true,
            maxAllowedPaths: 3,
            maxTurnsCap: 20,
            maxDeadlineMs: 180000,
            requireVerifyCriteria: true,
            allowWildcardWrite: false,
        };
    }
    return {
        mode: resolvedMode,
        allowSubagents: true,
        allowDagOrchestrator: true,
        blindMainAgent: false,
        dispatchOnly: false,
        canImplement: true,
        requiresPacket: false,
        verificationRequired: false,
    };
}
function coerceArchitecturePolicy(input) {
    if (isArchitecturePolicyInput(input))
        return input;
    return resolveArchitecturePolicy(input);
}
function assertArchitectureActionAllowed(input, action) {
    const policy = coerceArchitecturePolicy(input);
    if (action === 'dispatch') {
        if (policy.mode === 'solo') {
            throw new ContractViolationError('SOLO_MODE_ACTIVE', 'Solo mode active; dispatch forbidden', 409);
        }
        if (!policy.allowSubagents) {
            throw new ContractViolationError('ARCHITECTURE_MODE_BLOCKED', 'Custom architecture rule disables subagent dispatch (allowSubagents=false).', 409, { mode: policy.mode, rule: 'allowSubagents' });
        }
    }
    else if (action === 'dag') {
        if (policy.mode === 'solo') {
            throw new ContractViolationError('SOLO_MODE_ACTIVE', 'Solo mode active; DAG orchestration forbidden', 409);
        }
        if (!policy.allowDagOrchestrator) {
            throw new ContractViolationError('ARCHITECTURE_MODE_BLOCKED', 'Custom architecture rule disables DAG orchestration (allowDagOrchestrator=false).', 409, { mode: policy.mode, rule: 'allowDagOrchestrator' });
        }
    }
    else if (action === 'direct-implement' || action === 'set-direct-mode') {
        if (policy.dispatchOnly || !policy.canImplement) {
            throw new ContractViolationError('BOSS_IMPLEMENTATION_FORBIDDEN', 'BOSS architecture is dispatch-and-verify only; direct implementation is forbidden.', 409, { mode: policy.mode });
        }
    }
    return policy;
}
function applyArchitecturePolicyToPacket(packet, architecture) {
    const policy = coerceArchitecturePolicy(architecture);
    assertArchitectureActionAllowed(policy, 'dispatch');
    let effective = { ...packet };
    let derivedTier;
    let derivedMaxTurns;
    if (policy.mode === 'demiurge' &&
        policy.requiresPacketForWrite === true &&
        effective.tool === 'delegate_heavy_subagent') {
        const maxPaths = policy.maxAllowedPaths ?? 3;
        const wildcard = effective.allowedPaths.filter((p) => p === '.' || /[*?]/.test(p) || p.includes('..') || p.trim() === '');
        if (wildcard.length > 0 && policy.allowWildcardWrite !== true) {
            throw new ContractViolationError('WILDCARD_WRITE_FORBIDDEN', `Wildcard or directory-wide allowedPaths are forbidden in Demiurge mode: ${wildcard.join(', ')}`, 422, {
                allowedPaths: wildcard,
                splitHint: 'Use 1-3 explicit repo-relative file paths inside writeDomain.',
            });
        }
        if (effective.allowedPaths.length === 0) {
            throw new ContractViolationError('MISSING_ALLOWED_PATHS', 'Demiurge write dispatches require explicit allowedPaths (1-3 files).', 422, { splitHint: 'Set allowedPaths to 1-3 concrete files inside writeDomain.' });
        }
        if (effective.allowedPaths.length > maxPaths) {
            throw new ContractViolationError('PACKET_TOO_BROAD', `Demiurge write packet covers ${effective.allowedPaths.length} files; the limit is ${maxPaths}. Split into atomic packets or use Orchestrator submit_and_wait.`, 422, {
                allowedPaths: effective.allowedPaths,
                limit: maxPaths,
                splitHint: `Split into ${Math.ceil(effective.allowedPaths.length / maxPaths)} packets with <=${maxPaths} files each, or switch to orchestrator submit_and_wait.`,
            });
        }
        if (policy.requireVerifyCriteria !== false) {
            const onlyDefault = effective.acceptanceCriteria.length === 0 ||
                (effective.acceptanceCriteria.length === 1 && effective.acceptanceCriteria[0] === DEFAULT_ACCEPTANCE);
            if (onlyDefault && !effective.verify) {
                throw new ContractViolationError('VERIFY_REQUIRED', 'Demiurge write packets require explicit acceptanceCriteria or a verify command.', 422, { splitHint: 'Add acceptanceCriteria and/or verify (for example "npx vitest run src/__tests__/foo.test.ts").' });
            }
        }
        const maxTurnsCap = policy.maxTurnsCap ?? 20;
        if (typeof effective.maxTurns === 'number' && effective.maxTurns > maxTurnsCap) {
            throw new ContractViolationError('MAX_TURNS_EXCEEDED', `maxTurns ${effective.maxTurns} exceeds the Demiurge cap ${maxTurnsCap}.`, 422, { maxTurns: effective.maxTurns, limit: maxTurnsCap });
        }
        const maxDeadline = policy.maxDeadlineMs ?? 180000;
        if (typeof effective.deadlineMs === 'number' && effective.deadlineMs > maxDeadline) {
            throw new ContractViolationError('DEADLINE_EXCEEDED', `deadlineMs ${effective.deadlineMs} exceeds the Demiurge cap ${maxDeadline}.`, 422, { deadlineMs: effective.deadlineMs, limit: maxDeadline });
        }
    }
    const allowedTiers = (policy.allowedTiers ?? []).map((tier) => tier.trim()).filter(Boolean);
    if (allowedTiers.length > 0) {
        const explicitTier = typeof effective.tier === 'string' ? effective.tier.trim() : '';
        if (explicitTier) {
            if (!allowedTiers.some((tier) => tier.toLowerCase() === explicitTier.toLowerCase())) {
                throw new ContractViolationError('ARCHITECTURE_TIER_NOT_ALLOWED', `Tier "${explicitTier}" is not allowed by the Custom architecture rule.`, 422, { tier: explicitTier, allowedTiers });
            }
        }
        else {
            const first = allowedTiers[0];
            effective = { ...effective, tier: first };
            derivedTier = first;
        }
    }
    if (policy.maxSubagentTurns !== undefined) {
        const cap = policy.maxSubagentTurns;
        if (typeof effective.maxTurns === 'number' && Number.isFinite(effective.maxTurns)) {
            if (effective.maxTurns > cap) {
                throw new ContractViolationError('ARCHITECTURE_MAX_TURNS_EXCEEDED', `maxTurns ${effective.maxTurns} exceeds the Custom architecture rule limit ${cap}.`, 422, { maxTurns: effective.maxTurns, limit: cap });
            }
        }
        else {
            effective = { ...effective, maxTurns: cap };
            derivedMaxTurns = cap;
        }
    }
    const promptSnippet = typeof policy.customPromptSnippet === 'string' && policy.customPromptSnippet
        ? policy.customPromptSnippet
        : undefined;
    return {
        packet: effective,
        policy,
        ...(derivedTier !== undefined ? { derivedTier } : {}),
        ...(derivedMaxTurns !== undefined ? { derivedMaxTurns } : {}),
        ...(promptSnippet ? { promptSnippet } : {}),
    };
}
function architecturePromptSuffix(snippet) {
    const clean = typeof snippet === 'string'
        ? sanitizeContractText(snippet).trim().slice(0, types_1.MAX_CUSTOM_PROMPT_SNIPPET_LENGTH)
        : '';
    return clean ? `\n\nCustom architecture rule:\n${clean}` : '';
}
function assertDispatchAllowed(packet, ctx = {}) {
    const dirs = [packet.cwd, packet.writeDomain, ...(ctx.dirs ?? [])].filter((d) => typeof d === 'string' && !!d);
    const architecturePolicy = ctx.architecturePolicy ??
        (ctx.architectureState ? resolveArchitecturePolicy(ctx.architectureState) : undefined);
    if (ctx.architectureMode === 'solo' ||
        architecturePolicy?.mode === 'solo' ||
        ctx.soloMode === true ||
        isSoloModeActive({ env: ctx.env ?? process.env, dirs })) {
        throw new ContractViolationError('SOLO_MODE_ACTIVE', 'Solo mode active; dispatch forbidden', 409);
    }
    if (architecturePolicy) {
        if (!architecturePolicy.allowSubagents) {
            throw new ContractViolationError('ARCHITECTURE_MODE_BLOCKED', 'Custom architecture rule disables subagent dispatch (allowSubagents=false).', 409, { mode: architecturePolicy.mode });
        }
        const allowedTiers = architecturePolicy.allowedTiers ?? [];
        const packetTier = typeof packet.tier === 'string' ? packet.tier.trim() : '';
        if (allowedTiers.length > 0 &&
            packetTier &&
            !allowedTiers.some((tier) => tier.toLowerCase() === packetTier.toLowerCase())) {
            throw new ContractViolationError('ARCHITECTURE_TIER_NOT_ALLOWED', `Tier "${packetTier}" is not allowed by the Custom architecture rule.`, 422, { tier: packetTier, allowedTiers });
        }
        if (architecturePolicy.maxSubagentTurns !== undefined &&
            typeof packet.maxTurns === 'number' &&
            packet.maxTurns > architecturePolicy.maxSubagentTurns) {
            throw new ContractViolationError('ARCHITECTURE_MAX_TURNS_EXCEEDED', `maxTurns ${packet.maxTurns} exceeds the Custom architecture rule limit ${architecturePolicy.maxSubagentTurns}.`, 422, { maxTurns: packet.maxTurns, limit: architecturePolicy.maxSubagentTurns });
        }
    }
    for (const target of [packet.engine, packet.tier, ctx.lockedTarget]) {
        if (typeof target === 'string' && target && isDeepSeekTarget(target)) {
            throw new ContractViolationError('DEEPSEEK_SUBAGENT_FORBIDDEN', `DeepSeek subagent forbidden: ${target}`, 422);
        }
    }
}
function parseTaskPacket(raw, options = {}) {
    const issues = [];
    const add = (code, field, message = code) => { issues.push({ code, field, message }); };
    const obj = isRecord(raw) ? raw : {};
    if (!isRecord(raw))
        add('INVALID_TASK_PACKET', undefined, 'packet must be an object');
    const packetId = str(obj.packetId);
    const title = str(obj.title);
    const objective = str(obj.objective);
    const writeDomain = str(obj.writeDomain);
    if (!packetId)
        add('MISSING_PACKET_ID', 'packetId', 'packetId is required');
    if (!title)
        add('MISSING_TITLE', 'title', 'title is required');
    if (!objective)
        add('MISSING_OBJECTIVE', 'objective', 'objective is required');
    if (!writeDomain)
        add('MISSING_WRITE_DOMAIN', 'writeDomain', 'writeDomain is required and must not be blank (D9)');
    const contractVersionRaw = obj.contractVersion === undefined ? exports.CONTRACT_VERSION : str(obj.contractVersion);
    if (contractVersionRaw !== exports.CONTRACT_VERSION) {
        add('CONTRACT_VERSION_MISMATCH', 'contractVersion', `contractVersion must be ${exports.CONTRACT_VERSION}`);
    }
    const tool = str(obj.tool);
    if (tool !== 'offload_fast_task' && tool !== 'delegate_heavy_subagent') {
        add('INVALID_TOOL', 'tool', 'tool must be offload_fast_task or delegate_heavy_subagent');
    }
    const permissionRaw = obj.permissionMode === undefined ? 'acceptEdits' : str(obj.permissionMode);
    if (!PERMISSION_MODES.includes(permissionRaw)) {
        add('INVALID_PERMISSION_MODE', 'permissionMode', 'invalid permissionMode');
    }
    if (permissionRaw === 'bypassPermissions' && options.allowBypassPermissions !== true) {
        add('BYPASS_REQUIRES_EXPLICIT_GRANT', 'permissionMode', 'bypassPermissions requires explicit grant');
    }
    const permissionMode = permissionRaw;
    const rawCriteria = Array.isArray(obj.acceptanceCriteria) ? obj.acceptanceCriteria : [];
    const acceptanceCriteria = rawCriteria.map(str).filter(Boolean);
    if (acceptanceCriteria.length === 0)
        acceptanceCriteria.push(DEFAULT_ACCEPTANCE);
    const allowedPaths = [];
    for (const entry of Array.isArray(obj.allowedPaths) ? obj.allowedPaths : []) {
        if (typeof entry !== 'string') {
            add('INVALID_ALLOWED_PATH', 'allowedPaths', 'allowedPaths entries must be strings');
            continue;
        }
        if (writeDomain && !isPathWithinWriteDomain(entry, writeDomain)) {
            add('PATH_ESCAPES_WRITE_DOMAIN', 'allowedPaths', `allowed path escapes writeDomain: ${entry}`);
            continue;
        }
        const normalized = normalizeRelativePath(entry);
        if (normalized)
            allowedPaths.push(normalized);
    }
    const readOnlyPaths = Array.isArray(obj.readOnlyPaths)
        ? obj.readOnlyPaths.filter((x) => typeof x === 'string').map(normalizeRelativePath).filter(Boolean)
        : undefined;
    const inputRefs = [];
    for (const ref of Array.isArray(obj.inputRefs) ? obj.inputRefs : []) {
        if (!isArtifactRef(ref)) {
            add('INVALID_ARTIFACT_REF', 'inputRefs', 'invalid ArtifactRef');
            continue;
        }
        inputRefs.push(normalizeArtifactRef(ref));
    }
    const rawRetry = isRecord(obj.retry) ? obj.retry : {};
    const envRetries = rawRetry.envRetries === undefined ? exports.DEFAULT_RETRY_POLICY.envRetries : rawRetry.envRetries;
    const codeRepairRounds = rawRetry.codeRepairRounds === undefined
        ? exports.DEFAULT_RETRY_POLICY.codeRepairRounds : rawRetry.codeRepairRounds;
    if (!intInRange(envRetries, 0, 2))
        add('RETRY_BUDGET_EXCEEDED', 'retry.envRetries', 'envRetries must be 0..2');
    if (!intInRange(codeRepairRounds, 0, 2)) {
        add('RETRY_BUDGET_EXCEEDED', 'retry.codeRepairRounds', 'codeRepairRounds must be 0..2');
    }
    const fallbackOn = Array.isArray(rawRetry.fallbackOn)
        ? rawRetry.fallbackOn.filter((x) => typeof x === 'string')
        : [...exports.DEFAULT_RETRY_POLICY.fallbackOn];
    const retry = {
        envRetries: intInRange(envRetries, 0, 2) ? envRetries : exports.DEFAULT_RETRY_POLICY.envRetries,
        codeRepairRounds: intInRange(codeRepairRounds, 0, 2) ? codeRepairRounds : exports.DEFAULT_RETRY_POLICY.codeRepairRounds,
        fallbackOn,
    };
    let maxTurns;
    if (obj.maxTurns !== undefined) {
        if (intInRange(obj.maxTurns, 1, Number.MAX_SAFE_INTEGER))
            maxTurns = obj.maxTurns;
        else
            add('INVALID_MAX_TURNS', 'maxTurns', 'maxTurns must be a positive integer');
    }
    let deadlineMs;
    if (obj.deadlineMs !== undefined) {
        if (typeof obj.deadlineMs === 'number' && Number.isFinite(obj.deadlineMs) && obj.deadlineMs > 0) {
            deadlineMs = Math.floor(obj.deadlineMs);
        }
        else {
            add('INVALID_DEADLINE_MS', 'deadlineMs', 'deadlineMs must be a positive number');
        }
    }
    const verify = optionalString(obj.verify, 'verify', add);
    const cwd = optionalString(obj.cwd, 'cwd', add);
    const engine = optionalString(obj.engine, 'engine', add);
    const tier = optionalString(obj.tier, 'tier', add);
    for (const [field, value] of [['engine', engine], ['tier', tier]]) {
        if (value && isDeepSeekTarget(value)) {
            add('DEEPSEEK_SUBAGENT_FORBIDDEN', field, `DeepSeek target forbidden in ${field}`);
        }
    }
    const sessionHint = optionalString(obj.sessionHint, 'sessionHint', add);
    const budgetHint = optionalString(obj.budgetHint, 'budgetHint', add);
    const allowNoChanges = typeof obj.allowNoChanges === 'boolean' ? obj.allowNoChanges : undefined;
    if (issues.length > 0)
        return { ok: false, issues };
    return {
        ok: true,
        packet: {
            packetId, title, objective, writeDomain, ...(cwd ? { cwd } : {}), permissionMode, tool, allowedPaths,
            readOnlyPaths, inputRefs, acceptanceCriteria, retry, tier, engine, sessionHint,
            maxTurns, ...(deadlineMs !== undefined ? { deadlineMs } : {}),
            ...(verify ? { verify } : {}), budgetHint,
            ...(allowNoChanges !== undefined ? { allowNoChanges } : {}),
            contractVersion: exports.CONTRACT_VERSION,
        },
    };
}
function validateTaskPacket(raw, options) {
    const effectiveOptions = options?.allowBypassPermissions === undefined && options?.architectureState?.mode === 'boss'
        ? { ...options, allowBypassPermissions: true }
        : options;
    const parsed = parseTaskPacket(raw, effectiveOptions);
    if (parsed.ok === true) {
        if (options?.architectureState !== undefined) {
            return applyArchitecturePolicyToPacket(parsed.packet, options.architectureState).packet;
        }
        return parsed.packet;
    }
    const issues = parsed.issues;
    if (issues.some((issue) => issue.code === 'DEEPSEEK_SUBAGENT_FORBIDDEN')) {
        throw new ContractViolationError('DEEPSEEK_SUBAGENT_FORBIDDEN', issues, 422);
    }
    throw new ContractViolationError('INVALID_TASK_PACKET', issues, 400);
}
function buildSubagentReportDirective(_packet) {
    const base = (0, contextCompactor_1.buildCompactReturnDirective)({ maxTokens: contextCompactor_1.DEFAULT_COMPACT_RETURN_MAX_TOKENS });
    return `${base}\n\nEnd your reply with exactly one trailing contract block and no text after it:\n`
        + '<subagent_report>{"status":"completed|failed|needs_input","summary":"...","changedPaths":["..."],"diffHash":"64-hex or empty"}</subagent_report>';
}
function buildDispatchEnvelope(packet, options = {}) {
    const applied = options.architectureState !== undefined
        ? applyArchitecturePolicyToPacket(packet, options.architectureState)
        : undefined;
    const effectivePacket = applied ? applied.packet : packet;
    const policy = applied?.policy;
    const suffix = policy?.customPromptSnippet ? architecturePromptSuffix(policy.customPromptSnippet) : '';
    const criteria = effectivePacket.acceptanceCriteria.map((c) => `- ${c}`).join('\n');
    const prompt = `${effectivePacket.objective}\n\nAcceptance criteria:\n${criteria}${suffix}\n\n${buildSubagentReportDirective(effectivePacket)}`;
    const isAbsPath = (value) => value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value);
    const resolvedCwd = effectivePacket.cwd && isAbsPath(effectivePacket.cwd) && !isAbsPath(effectivePacket.writeDomain)
        ? effectivePacket.cwd
        : effectivePacket.writeDomain;
    const request = {
        prompt,
        cwd: resolvedCwd,
        permission_mode: effectivePacket.permissionMode,
    };
    const files = Array.from(new Set(effectivePacket.inputRefs.map((r) => r.path)));
    if (files.length)
        request.files = files;
    if (effectivePacket.tier !== undefined)
        request.tier = effectivePacket.tier;
    if (effectivePacket.engine !== undefined)
        request.engine = effectivePacket.engine;
    if (effectivePacket.maxTurns !== undefined)
        request.maxTurns = effectivePacket.maxTurns;
    if (effectivePacket.tool === 'delegate_heavy_subagent' && effectivePacket.allowedPaths.length > 0) {
        request.allowedPaths = [...effectivePacket.allowedPaths];
    }
    const demiurgeWrite = policy?.mode === 'demiurge' && policy.requiresPacketForWrite === true && effectivePacket.tool === 'delegate_heavy_subagent';
    const resolvedDeadline = effectivePacket.deadlineMs ??
        (demiurgeWrite ? Math.min(150000, policy?.maxDeadlineMs ?? 180000) : undefined);
    if (resolvedDeadline !== undefined)
        request.deadlineMs = resolvedDeadline;
    if (demiurgeWrite)
        request.stallTimeoutMs = 90000;
    if (effectivePacket.sessionHint !== undefined)
        request.session_id = effectivePacket.sessionHint;
    if (suffix)
        request.architecturePromptApplied = true;
    if (options.compaction !== undefined)
        request.compaction = options.compaction;
    return {
        packet: effectivePacket,
        request,
        ...(policy ? { architecturePolicy: policy } : {}),
    };
}
/** Redact credentials only; keeps indentation and long lines intact, unlike sanitizeContractText. */
function redactContractSecrets(text) {
    return text
        .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9]{16,}\b/gi, '[REDACTED]')
        .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, '[REDACTED]')
        .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]')
        .replace(/\b(api_key|access_token|refresh_token|local_token|password|secret|authorization)(\s*[:=]\s*)(["']?)([^\s"',;}\[\]]+)\3/gi, '$1$2$3[REDACTED]$3');
}
function sanitizeContractText(text) {
    if (typeof text !== 'string')
        return '';
    const out = [];
    for (const line of text.split(/\r?\n/)) {
        const clean = (0, contextCompactor_1.sanitizeHistoryLogLine)(line);
        if (clean === null || clean === undefined)
            continue;
        out.push(redactContractSecrets(clean));
    }
    return out.join('\n');
}
function shouldOffloadContractText(text) {
    if (typeof text !== 'string')
        return false;
    return text.length > contextCompactor_1.DEFAULT_TOOL_OUTPUT_MAX_CHARS
        || text.split('\n').length > contextCompactor_1.DEFAULT_TOOL_OUTPUT_MAX_LINES;
}
function stripReportTrailer(text) {
    const idx = text.lastIndexOf('<subagent_report>');
    return idx === -1 ? text : text.slice(0, idx);
}
function truncateTokens(text, maxTokens) {
    if ((0, contextCompactor_1.estimateTokens)(text) <= maxTokens)
        return text;
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
        const mid = Math.floor((lo + hi + 1) / 2);
        if ((0, contextCompactor_1.estimateTokens)(text.slice(0, mid) + '…') <= maxTokens)
            lo = mid;
        else
            hi = mid - 1;
    }
    return text.slice(0, lo) + '…';
}
function summarizeContractText(text, maxTokens = contextCompactor_1.DEFAULT_COMPACT_RETURN_MAX_TOKENS) {
    const clean = stripReportTrailer(sanitizeContractText(text)).trimEnd();
    return truncateTokens(clean, maxTokens);
}
function safeSegment(value) {
    const s = toPosix(String(value ?? '')).replace(/[^A-Za-z0-9._-]/g, '_');
    const cleaned = s.replace(/^\.+/, '').replace(/\.+$/, '');
    return cleaned || 'item';
}
function artifactDir(hubDir, taskId, packetId) {
    return node_path_1.default.posix.join(toPosix(hubDir), 'artifacts', safeSegment(taskId), safeSegment(packetId));
}
function writeArtifact(input) {
    const relDir = node_path_1.default.posix.join('artifacts', safeSegment(input.taskId), safeSegment(input.packetId));
    const absDir = node_path_1.default.join(input.hubDir, ...relDir.split('/'));
    node_fs_1.default.mkdirSync(absDir, { recursive: true });
    const filename = safeSegment(input.filename);
    const absFile = node_path_1.default.join(absDir, filename);
    const buf = Buffer.from(sanitizeContractText(input.content), 'utf8');
    node_fs_1.default.writeFileSync(absFile, buf, 'utf8');
    return {
        kind: input.kind,
        path: node_path_1.default.posix.join(relDir, filename),
        sha256: sha256Hex(buf),
        bytes: buf.length,
        offloaded: true,
    };
}
function resolveArtifactPath(hubDir, ref, writeDomain) {
    const rel = normalizeRelativePath(ref?.path);
    if (!rel || rel.startsWith('..') || toPosix(rel).startsWith('/') || /^[A-Za-z]:/.test(rel)) {
        throw new ContractViolationError('ARTIFACT_PATH_INVALID', 'Artifact path escapes hubDir', 400);
    }
    const abs = node_path_1.default.join(hubDir, ...rel.split('/'));
    const resolvedRoot = node_path_1.default.resolve(hubDir);
    if (!node_path_1.default.resolve(abs).startsWith(resolvedRoot + node_path_1.default.sep) && node_path_1.default.resolve(abs) !== resolvedRoot) {
        throw new ContractViolationError('ARTIFACT_PATH_INVALID', 'Artifact path escapes hubDir', 400);
    }
    if (writeDomain && node_path_1.default.isAbsolute(writeDomain) && !isPathWithinWriteDomain(abs, writeDomain)) {
        throw new ContractViolationError('ARTIFACT_PATH_INVALID', 'Artifact path escapes writeDomain', 400);
    }
    return abs;
}
function verifyArtifactRef(hubDir, ref) {
    try {
        const abs = resolveArtifactPath(hubDir, ref);
        if (!node_fs_1.default.existsSync(abs) || !node_fs_1.default.statSync(abs).isFile())
            return false;
        const buf = node_fs_1.default.readFileSync(abs);
        return sha256Hex(buf) === normalizeHashOrEmpty(ref.sha256) && buf.length === ref.bytes;
    }
    catch {
        return false;
    }
}
function normalizeDiffText(diff) {
    if (typeof diff !== 'string')
        return '';
    const lines = diff.replace(/\r\n?/g, '\n').split('\n').map((line) => line.replace(/[ \t]+$/, ''));
    while (lines.length && lines[lines.length - 1] === '')
        lines.pop();
    return lines.join('\n');
}
function computeDiffHash(diffText) {
    return sha256Hex(normalizeDiffText(diffText));
}
function computeWorkspaceChangesHash(writeDomain, changedPaths) {
    const canonical = (Array.isArray(changedPaths) ? changedPaths : [])
        .map((p) => normalizeRelativePath(p))
        .filter(Boolean)
        .sort();
    const lines = [];
    for (const rel of canonical) {
        if (!isPathWithinWriteDomain(rel, writeDomain)) {
            throw new ContractViolationError('PATH_ESCAPES_WRITE_DOMAIN', `changed path escapes writeDomain: ${rel}`, 400);
        }
        const abs = node_path_1.default.join(writeDomain, ...rel.split('/'));
        let digest = 'missing';
        try {
            if (node_fs_1.default.existsSync(abs) && node_fs_1.default.statSync(abs).isFile())
                digest = sha256Hex(node_fs_1.default.readFileSync(abs));
        }
        catch {
            digest = 'missing';
        }
        lines.push(`${rel}\t${digest}`);
    }
    return sha256Hex(lines.join('\n'));
}
function globToRegExp(glob) {
    let re = '';
    for (let i = 0; i < glob.length; i += 1) {
        const c = glob[i];
        if (c === '*') {
            if (glob[i + 1] === '*') {
                i += 1;
                if (glob[i + 1] === '/') {
                    i += 1;
                    re += '(?:[^/]+/)*';
                }
                else {
                    re += '.*';
                }
            }
            else {
                re += '[^/]*';
            }
        }
        else if (c === '?') {
            re += '[^/]';
        }
        else {
            re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }
    }
    return new RegExp(`^${re}$`);
}
function isChangedPathAllowed(changedPath, writeDomain, allowedPaths) {
    if (!isPathWithinWriteDomain(changedPath, writeDomain))
        return false;
    const rel = normalizeRelativePath(changedPath);
    if (!rel || !Array.isArray(allowedPaths))
        return false;
    for (const raw of allowedPaths) {
        const pat = normalizeRelativePath(raw);
        if (!pat)
            continue;
        if (rel === pat || rel.startsWith(`${pat}/`))
            return true;
        if ((pat.includes('*') || pat.includes('?')) && globToRegExp(pat).test(rel))
            return true;
    }
    return false;
}
function parseSubagentReportTrailer(text) {
    if (typeof text !== 'string')
        return null;
    const open = '<subagent_report>';
    const close = '</subagent_report>';
    const end = text.lastIndexOf(close);
    if (end === -1)
        return null;
    const start = text.lastIndexOf(open, end);
    if (start === -1 || start + open.length > end)
        return null;
    try {
        const parsed = JSON.parse(text.slice(start + open.length, end).trim());
        if (!isRecord(parsed))
            return null;
        return parsed;
    }
    catch {
        return null;
    }
}
function normalizeTokens(tokens) {
    const t = isRecord(tokens) ? tokens : {};
    const out = {
        input: nonNegInt(t.input),
        output: nonNegInt(t.output),
    };
    if (typeof t.cached === 'number' && Number.isFinite(t.cached) && t.cached >= 0)
        out.cached = Math.floor(t.cached);
    return out;
}
function buildSubagentReport(input) {
    const trailer = parseSubagentReportTrailer(input.rawText ?? '');
    const status = input.status ?? trailer?.status ?? 'completed';
    const summary = truncateTokens(sanitizeContractText(str(input.summary ?? trailer?.summary ?? '')), contextCompactor_1.DEFAULT_COMPACT_RETURN_MAX_TOKENS);
    const changedPaths = (input.changedPaths ?? (Array.isArray(trailer?.changedPaths) ? trailer?.changedPaths : []))
        .map((p) => normalizeRelativePath(p))
        .filter(Boolean);
    const artifacts = (Array.isArray(input.artifacts) ? input.artifacts : [])
        .filter(isArtifactRef)
        .map(normalizeArtifactRef);
    if (input.hubDir) {
        if (input.rawText && shouldOffloadContractText(input.rawText) && input.offloadLog !== false) {
            artifacts.push(writeArtifact({
                hubDir: input.hubDir, taskId: input.taskId, packetId: input.packet.packetId,
                filename: 'stdout.log', kind: 'log', content: input.rawText,
            }));
        }
        if (typeof input.diff === 'string') {
            artifacts.push(writeArtifact({
                hubDir: input.hubDir, taskId: input.taskId, packetId: input.packet.packetId,
                filename: 'diff.patch', kind: 'diff', content: input.diff,
            }));
        }
    }
    const diffHash = input.diffHash !== undefined
        ? normalizeHashOrEmpty(input.diffHash)
        : typeof input.diff === 'string'
            ? computeDiffHash(input.diff)
            : trailer?.diffHash !== undefined
                ? normalizeHashOrEmpty(trailer.diffHash)
                : computeDiffHash('');
    return {
        packetId: input.packet.packetId,
        taskId: input.taskId,
        sessionId: input.sessionId,
        status,
        summary,
        changedPaths,
        diffHash,
        artifacts,
        tokens: normalizeTokens(input.tokens),
        contractVersion: exports.CONTRACT_VERSION,
        failure: input.failure,
        checkpoint: input.checkpoint,
    };
}
function buildSubagentReportFromTaskResult(packet, result, options = {}) {
    const trailer = parseSubagentReportTrailer(result.text ?? '');
    const actualModified = Array.isArray(result.modifiedFiles)
        ? result.modifiedFiles.map((p) => normalizeRelativePath(p)).filter(Boolean)
        : [];
    const trailerPaths = Array.isArray(trailer?.changedPaths)
        ? trailer.changedPaths.map((p) => normalizeRelativePath(p)).filter(Boolean)
        : [];
    const mergedChangedPaths = actualModified.length > 0
        ? Array.from(new Set([...actualModified, ...trailerPaths]))
        : trailerPaths;
    let fallbackSummary = '';
    if (!str(trailer?.summary) && actualModified.length > 0) {
        const snippet = str(result.text ?? '');
        fallbackSummary = `Modified ${actualModified.join(', ')}.${snippet ? ' ' + snippet.slice(0, 300) : ''}`.trim();
    }
    return buildSubagentReport({
        packet,
        taskId: result.taskId,
        sessionId: result.sessionId,
        rawText: result.text,
        tokens: result.tokens,
        checkpoint: options.checkpoint,
        hubDir: options.hubDir,
        ...(fallbackSummary ? { summary: fallbackSummary } : {}),
        ...(mergedChangedPaths.length > 0 ? { changedPaths: mergedChangedPaths } : {}),
    });
}
function acceptSubagentReport(packet, report, options = {}) {
    const reasons = [];
    if (!isRecord(report))
        return { accepted: false, reasons: ['report is not an object'] };
    if (report.contractVersion !== exports.CONTRACT_VERSION)
        reasons.push(`contractVersion mismatch: expected ${exports.CONTRACT_VERSION}`);
    if (report.packetId !== packet.packetId)
        reasons.push('packetId mismatch');
    if (report.status !== 'completed')
        reasons.push(`status is ${String(report.status)}, expected completed`);
    if (report.failure)
        reasons.push(`failure present: ${report.failure.code}`);
    if (!str(report.summary))
        reasons.push('summary is empty');
    else if ((0, contextCompactor_1.estimateTokens)(report.summary) > contextCompactor_1.DEFAULT_COMPACT_RETURN_MAX_TOKENS)
        reasons.push('summary exceeds 800 tokens');
    const changedPaths = Array.isArray(report.changedPaths) ? report.changedPaths : [];
    for (const p of changedPaths) {
        if (typeof p !== 'string' || !isChangedPathAllowed(p, packet.writeDomain, packet.allowedPaths)) {
            reasons.push(`changedPath not allowed: ${String(p)}`);
        }
    }
    // Write-task zero-change hard gate (parity with orchestrator/adapters.ts).
    // Only completed reports can be flagged: a failed/needs_input report already
    // reports why nothing was written and must keep its own failure classification.
    if (report.status === 'completed' &&
        !report.failure &&
        packet.tool === 'delegate_heavy_subagent' &&
        Array.isArray(packet.allowedPaths) &&
        packet.allowedPaths.length > 0 &&
        packet.allowNoChanges !== true &&
        changedPaths.length === 0) {
        reasons.push('NO_CHANGES_WRITTEN: write task modified 0 files');
    }
    if (typeof report.diffHash !== 'string' || (report.diffHash !== '' && !HASH.test(report.diffHash))) {
        reasons.push('invalid diffHash format');
    }
    if (options.expectedDiffHash !== undefined && report.diffHash !== options.expectedDiffHash) {
        reasons.push('diffHash does not match expectedDiffHash');
    }
    if (options.hubDir) {
        const refs = Array.isArray(report.artifacts) ? report.artifacts : [];
        for (const rawRef of refs) {
            if (!isArtifactRef(rawRef)) {
                reasons.push(`invalid artifact ref: ${String(isRecord(rawRef) ? rawRef.path : rawRef)}`);
                continue;
            }
            const ref = rawRef;
            if ((ref.kind === 'log' || ref.kind === 'diff' || ref.kind === 'patch') && ref.offloaded !== true) {
                reasons.push(`artifact ${ref.kind} is not offloaded`);
            }
            if (!verifyArtifactRef(options.hubDir, ref))
                reasons.push(`artifact disk verification failed: ${ref.path}`);
        }
        const validRefs = refs.filter(isArtifactRef);
        const diffRef = validRefs.find((r) => r.kind === 'diff');
        if (diffRef && HASH.test(report.diffHash ?? '')) {
            try {
                const actual = computeDiffHash(node_fs_1.default.readFileSync(resolveArtifactPath(options.hubDir, diffRef), 'utf8'));
                if (actual !== report.diffHash)
                    reasons.push('diff artifact content does not match diffHash');
            }
            catch {
                reasons.push('diff artifact unreadable');
            }
        }
    }
    return { accepted: reasons.length === 0, reasons };
}
const TERMINAL_CODES = new Set(['MAX_TURNS_EXCEEDED', 'APPROVAL_REQUIRED', 'ABORTED', 'CREDIT_FUSE_TRIPPED']);
function guessCode(message, status) {
    if (status !== undefined && status >= 500)
        return `HTTP_${status}`;
    if (status === 429)
        return 'RATE_LIMITED_429';
    if (/\b429\b/.test(message))
        return 'RATE_LIMITED_429';
    if (/\b503\b/.test(message))
        return 'SERVICE_UNAVAILABLE_503';
    if (/quota_exhausted/.test(message))
        return 'QUOTA_EXHAUSTED';
    if (/\btimeout\b|\betimedout\b/.test(message))
        return 'TIMEOUT';
    if (/aborterror/.test(message))
        return 'ABORT_ERROR';
    if (/\beconn[a-z]*\b/.test(message))
        return 'ECONN_ERROR';
    if (/fetch failed/.test(message))
        return 'FETCH_FAILED';
    if (/\benoent\b|module_not_found/.test(message))
        return 'MODULE_NOT_FOUND';
    return 'UNKNOWN';
}
function classifyContractFailure(error, options = {}) {
    const e = isRecord(error) ? error : {};
    const message = String(e.message ?? error ?? '').toLowerCase();
    const details = isRecord(e.details) ? e.details : undefined;
    const upstreamStatus = typeof e.upstream_status === 'number' ? e.upstream_status
        : details && typeof details.upstream_status === 'number' ? details.upstream_status : undefined;
    const status = typeof e.status === 'number' ? e.status : undefined;
    const rawCode = options.code ?? (typeof e.code === 'string' ? e.code : '');
    const rawUpper = rawCode.toUpperCase();
    const httpStatus = upstreamStatus ?? status;
    const httpMessageMatch = /http\s+([45]\d\d)/i.exec(message);
    const configData = rawCode === 'POLICY_DISABLED'
        || /missing[-_ ]?config|configuration (?:missing|invalid|not configured)|\bconfig\b.*\b(missing|invalid|not found)\b/.test(message);
    const otherLogicHint = /test|expect|assert|vitest|jest|\bspec\b|typeerror|referenceerror|syntaxerror|cannot read|undefined is not|\blogic\b|\bthrow\b/.test(message);
    let code = rawCode || guessCode(message, status);
    if (rawUpper === 'HTTP' && httpStatus !== undefined) {
        code = `UPSTREAM_HTTP_${httpStatus}`;
    }
    else if ((!rawCode || code === 'UNKNOWN') && !configData && !otherLogicHint && httpMessageMatch) {
        code = `UPSTREAM_HTTP_${httpMessageMatch[1]}`;
    }
    const upper = code.toUpperCase();
    if (TERMINAL_CODES.has(code) || TERMINAL_CODES.has(upper)) {
        return { code, kind: 'terminal', terminal: true, retryable: false };
    }
    const envDep = code === 'CLI_NOT_CONFIGURED'
        || upper === 'ENOENT' || upper === 'MODULE_NOT_FOUND'
        || /\benoent\b|module_not_found|command not found/.test(message);
    if (envDep)
        return { code, kind: 'env/dep', terminal: false, retryable: true };
    const upstreamFailure = !configData && (upper.startsWith('UPSTREAM_') || rawUpper === 'CLI_FAILED' || rawUpper === 'HTTP'
        || upstreamStatus !== undefined || (httpMessageMatch !== null && !otherLogicHint));
    const apiNetwork = upstreamFailure
        || upper.includes('ECONN') || upper === 'ETIMEDOUT' || upper === 'ABORT_ERR'
        || status === 429 || /RATE.?LIMIT|QUOTA|TIMEOUT|UNAVAILABLE|429|503/.test(upper)
        || /quota_exhausted|\b429\b|\b503\b|\btimeout\b|aborterror|fetch failed|\beconn[a-z]*\b/.test(message)
        || (status !== undefined && status >= 500);
    if (apiNetwork)
        return { code, kind: 'api/network', terminal: false, retryable: true };
    if (configData)
        return { code, kind: 'config/data', terminal: false, retryable: false };
    if (options.kindHint && exports.FAILURE_KINDS.includes(options.kindHint)) {
        const kind = options.kindHint;
        return { code, kind, terminal: false, retryable: kind !== 'config/data' && kind !== 'terminal' };
    }
    if (/test|expect|assert|vitest|jest|\bspec\b/.test(message)) {
        return { code, kind: 'test-logic', terminal: false, retryable: false };
    }
    if (/typeerror|referenceerror|syntaxerror|cannot read|undefined is not|\blogic\b|\bthrow\b/.test(message)) {
        return { code, kind: 'app-logic', terminal: false, retryable: false };
    }
    return { code, kind: 'unknown', terminal: false, retryable: true };
}
const ENV_COOLDOWN_MS = 60000;
class ContractRetryGate {
    constructor(policy = {}, now = () => Date.now()) {
        this.envUsed = 0;
        this.codeRoundsUsed = 0;
        this.policy = { ...exports.DEFAULT_RETRY_POLICY, ...policy };
        this.now = now;
    }
    recordEnvFailure(error, kindHint) {
        const failure = classifyContractFailure(error, { kindHint });
        const retryableKind = failure.kind === 'env/dep' || failure.kind === 'api/network';
        if (!retryableKind || failure.terminal) {
            return { action: 'circuit_break', failure: { ...failure, retryable: false }, remaining: 0 };
        }
        if (this.envUsed >= this.policy.envRetries) {
            const cooldownUntil = this.now() + ENV_COOLDOWN_MS;
            return {
                action: 'circuit_break',
                failure: { ...failure, retryable: false },
                remaining: 0,
                cooldownMs: ENV_COOLDOWN_MS,
                cooldownUntil,
            };
        }
        this.envUsed += 1;
        const cooldownUntil = this.now() + ENV_COOLDOWN_MS;
        return {
            action: 'retry_env',
            failure,
            remaining: this.policy.envRetries - this.envUsed,
            cooldownMs: ENV_COOLDOWN_MS,
            cooldownUntil,
        };
    }
    recordCodeFailure(error, kindHint) {
        const failure = classifyContractFailure(error, { kindHint });
        if (failure.terminal) {
            return { action: 'circuit_break', failure: { ...failure, retryable: false }, remaining: 0 };
        }
        if (this.codeRoundsUsed >= this.policy.codeRepairRounds) {
            return { action: 'circuit_break', failure: { ...failure, retryable: false }, remaining: 0 };
        }
        this.codeRoundsUsed += 1;
        if (this.codeRoundsUsed >= this.policy.codeRepairRounds) {
            return { action: 'circuit_break', failure: { ...failure, retryable: false }, remaining: 0 };
        }
        return {
            action: 'retry_code',
            failure,
            remaining: this.policy.codeRepairRounds - this.codeRoundsUsed,
        };
    }
}
exports.ContractRetryGate = ContractRetryGate;
//# sourceMappingURL=contractV1.js.map