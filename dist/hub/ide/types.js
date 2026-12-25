"use strict";
/**
 * REQ-056 — TRAE desktop IDE Worker (CDP dispatch + local MCP callback).
 *
 * Contract constants and data shapes are kept in one place so the bridge
 * server, CDP driver, manager, HTTP routes and HUD share identical names.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.TraeWorkerError = exports.TRAE_SUBMISSION_STATUSES = exports.TRAE_DEFAULT_SLIM_PROFILE = exports.TRAE_DEFAULT_OFFSCREEN_WINDOW = exports.TRAE_MAX_IDLE_TTL_MS = exports.TRAE_MIN_IDLE_TTL_MS = exports.TRAE_DEFAULT_IDLE_TTL_MS = exports.TRAE_DEFAULT_LIFECYCLE_MODE = exports.TRAE_LIFECYCLE_MODES = exports.TRAE_SUBMIT_RESULT_TOOL = exports.TRAE_REPORT_PROGRESS_TOOL = exports.TRAE_MCP_SERVER_NAME = exports.TRAE_SELECTORS_FILE = exports.TRAE_WORKER_CONFIG_FILE = exports.TRAE_MCP_PATH = exports.TRAE_DEFAULT_MCP_PORT = exports.TRAE_DEFAULT_CDP_PORT = exports.TRAE_BRIDGE_HOST = void 0;
exports.createDefaultTraeSelectors = createDefaultTraeSelectors;
exports.normalizeStringArray = normalizeStringArray;
exports.normalizeTraeSelectors = normalizeTraeSelectors;
exports.assertSelectorsDispatchable = assertSelectorsDispatchable;
exports.wrapTraeTaskPrompt = wrapTraeTaskPrompt;
exports.buildTraeMcpConfigTemplate = buildTraeMcpConfigTemplate;
exports.resolveTraeLifecycleSettings = resolveTraeLifecycleSettings;
exports.maskTraeToken = maskTraeToken;
exports.TRAE_BRIDGE_HOST = '127.0.0.1';
exports.TRAE_DEFAULT_CDP_PORT = 9222;
exports.TRAE_DEFAULT_MCP_PORT = 18765;
exports.TRAE_MCP_PATH = '/mcp';
exports.TRAE_WORKER_CONFIG_FILE = 'trae-worker.json';
exports.TRAE_SELECTORS_FILE = 'trae-selectors.json';
exports.TRAE_MCP_SERVER_NAME = 'ag_trae_bridge';
exports.TRAE_REPORT_PROGRESS_TOOL = 'report_progress';
exports.TRAE_SUBMIT_RESULT_TOOL = 'submit_result';
exports.TRAE_LIFECYCLE_MODES = ['on_demand', 'persistent'];
exports.TRAE_DEFAULT_LIFECYCLE_MODE = 'on_demand';
exports.TRAE_DEFAULT_IDLE_TTL_MS = 180000;
exports.TRAE_MIN_IDLE_TTL_MS = 5000;
exports.TRAE_MAX_IDLE_TTL_MS = 3600000;
exports.TRAE_DEFAULT_OFFSCREEN_WINDOW = true;
exports.TRAE_DEFAULT_SLIM_PROFILE = false;
exports.TRAE_SUBMISSION_STATUSES = [
    'success',
    'partial',
    'failed',
    'blocked',
];
class TraeWorkerError extends Error {
    constructor(code, message, options = {}) {
        super(message);
        this.name = 'TraeWorkerError';
        this.code = code;
        this.status = options.status ?? 503;
        if (options.retryAfterSec !== undefined)
            this.retryAfterSec = options.retryAfterSec;
        if (options.errorCategory !== undefined)
            this.errorCategory = options.errorCategory;
        if (options.details !== undefined)
            this.details = options.details;
    }
}
exports.TraeWorkerError = TraeWorkerError;
function createDefaultTraeSelectors() {
    return {
        targetTitleKeywords: ['TRAE'],
        actions: {
            newChat: [],
            chatInput: [],
            sendButton: [],
            stopButton: [],
        },
        lastReply: [],
    };
}
function normalizeStringArray(value, field) {
    if (value === undefined || value === null)
        return [];
    if (!Array.isArray(value)) {
        throw new TraeWorkerError('INVALID_SELECTORS', `${field} must be an array of strings`, {
            status: 400,
            details: { field },
        });
    }
    const out = [];
    for (const item of value) {
        if (typeof item !== 'string') {
            throw new TraeWorkerError('INVALID_SELECTORS', `${field} must contain only strings`, {
                status: 400,
                details: { field },
            });
        }
        const trimmed = item.trim();
        if (trimmed)
            out.push(trimmed);
    }
    return out;
}
function normalizeTraeSelectors(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new TraeWorkerError('INVALID_SELECTORS', 'Selectors config must be a JSON object', {
            status: 400,
        });
    }
    const input = raw;
    const keywordsRaw = input.targetTitleKeywords;
    if (!Array.isArray(keywordsRaw)) {
        throw new TraeWorkerError('INVALID_SELECTORS', 'targetTitleKeywords is required and must be a string array', { status: 400, details: { field: 'targetTitleKeywords' } });
    }
    const targetTitleKeywords = normalizeStringArray(keywordsRaw, 'targetTitleKeywords');
    const actionsRaw = input.actions;
    if (!actionsRaw || typeof actionsRaw !== 'object' || Array.isArray(actionsRaw)) {
        throw new TraeWorkerError('INVALID_SELECTORS', 'actions is required and must be an object', {
            status: 400,
            details: { field: 'actions' },
        });
    }
    const actions = actionsRaw;
    const normalized = {
        targetTitleKeywords,
        actions: {
            newChat: normalizeStringArray(actions.newChat, 'actions.newChat'),
            chatInput: normalizeStringArray(actions.chatInput, 'actions.chatInput'),
            sendButton: normalizeStringArray(actions.sendButton, 'actions.sendButton'),
            stopButton: normalizeStringArray(actions.stopButton, 'actions.stopButton'),
        },
        ...(input.lastReply !== undefined
            ? { lastReply: normalizeStringArray(input.lastReply, 'lastReply') }
            : {}),
    };
    return normalized;
}
function assertSelectorsDispatchable(selectors) {
    if (!selectors.actions.chatInput.length) {
        throw new TraeWorkerError('SELECTORS_INVALID', 'actions.chatInput must contain at least one CSS selector in trae-selectors.json', { status: 400, details: { field: 'actions.chatInput' } });
    }
    if (!selectors.actions.sendButton.length) {
        throw new TraeWorkerError('SELECTORS_INVALID', 'actions.sendButton must contain at least one CSS selector in trae-selectors.json', { status: 400, details: { field: 'actions.sendButton' } });
    }
}
/** Exact protocol header/footer wrapped around every dispatched prompt. */
function wrapTraeTaskPrompt(input) {
    const files = Array.isArray(input.allowedFiles)
        ? input.allowedFiles.filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim())
        : [];
    const scopeLimit = files.length ? files.join(', ') : '(workspace)';
    return (`[ANTIGRAVITY_SUBAGENT_TASK]\n` +
        `task_id: ${input.taskId}\n` +
        `workspace: ${input.workspacePath}\n` +
        `scope_limit: ${scopeLimit}\n` +
        `\n` +
        `### 任务要求\n` +
        `${input.taskPrompt}\n` +
        `\n` +
        `### 强制交付规则\n` +
        `完成后或遇到阻塞时，必须调用 MCP 工具 ag_trae_bridge.submit_result，原样传入 task_id="${input.taskId}"，不要仅在对话框输出文本就结束。`);
}
function buildTraeMcpConfigTemplate(mcpPort, localToken) {
    return {
        mcpServers: {
            [exports.TRAE_MCP_SERVER_NAME]: {
                url: `http://${exports.TRAE_BRIDGE_HOST}:${mcpPort}${exports.TRAE_MCP_PATH}`,
                headers: {
                    Authorization: `Bearer ${localToken}`,
                },
            },
        },
    };
}
/**
 * Applies lifecycle defaults and clamps. Pure: never throws, never touches disk.
 * Invalid/missing values fall back to defaults; idleTtlMs is clamped to [min,max].
 */
function resolveTraeLifecycleSettings(config) {
    const src = config ?? {};
    const lifecycleMode = exports.TRAE_LIFECYCLE_MODES.includes(String(src.lifecycleMode))
        ? src.lifecycleMode
        : exports.TRAE_DEFAULT_LIFECYCLE_MODE;
    let idleTtlMs = exports.TRAE_DEFAULT_IDLE_TTL_MS;
    if (typeof src.idleTtlMs === 'number' && Number.isFinite(src.idleTtlMs)) {
        idleTtlMs = Math.min(exports.TRAE_MAX_IDLE_TTL_MS, Math.max(exports.TRAE_MIN_IDLE_TTL_MS, Math.round(src.idleTtlMs)));
    }
    const offscreenWindow = typeof src.offscreenWindow === 'boolean' ? src.offscreenWindow : exports.TRAE_DEFAULT_OFFSCREEN_WINDOW;
    const slimProfile = typeof src.slimProfile === 'boolean' ? src.slimProfile : exports.TRAE_DEFAULT_SLIM_PROFILE;
    return { lifecycleMode, idleTtlMs, offscreenWindow, slimProfile };
}
function maskTraeToken(token) {
    if (!token)
        return '';
    if (token.length <= 8)
        return '••••••••';
    return `${token.slice(0, 4)}…${token.slice(-4)}`;
}
//# sourceMappingURL=types.js.map