"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.TraeBridgeServer = exports.TRAE_MCP_TOOLS = void 0;
const node_http_1 = __importDefault(require("node:http"));
const node_crypto_1 = require("node:crypto");
const types_1 = require("./types");
const MAX_MCP_BODY_BYTES = 512 * 1024;
const MAX_RECENT_OUTCOMES = 200;
function safeTokenEqual(provided, expected) {
    if (!provided || !expected)
        return false;
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length)
        return false;
    try {
        return (0, node_crypto_1.timingSafeEqual)(a, b);
    }
    catch {
        return false;
    }
}
function jsonRpcError(id, code, message, data) {
    return {
        jsonrpc: '2.0',
        id: id === undefined ? null : id,
        error: { code, message, ...(data !== undefined ? { data } : {}) },
    };
}
function jsonRpcResult(id, result) {
    return { jsonrpc: '2.0', id, result };
}
function toolTextResult(payload, isError) {
    return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        isError,
    };
}
exports.TRAE_MCP_TOOLS = [
    {
        name: types_1.TRAE_REPORT_PROGRESS_TOOL,
        description: 'Optional heartbeat for an active Subject Harness TRAE task. Refreshes the timeout timer and reports the current stage in the Hub panel.',
        inputSchema: {
            type: 'object',
            properties: {
                task_id: { type: 'string', description: 'Exact task_id from the dispatched prompt.' },
                stage: { type: 'string', description: 'Short machine-readable progress stage.' },
                note: { type: 'string', description: 'Optional human-readable progress note.' },
            },
            required: ['task_id', 'stage'],
        },
    },
    {
        name: types_1.TRAE_SUBMIT_RESULT_TOOL,
        description: 'Required final callback for a Subject Harness TRAE task. Resolves the pending task and releases the single-flight lock.',
        inputSchema: {
            type: 'object',
            properties: {
                task_id: { type: 'string', description: 'Exact task_id from the dispatched prompt.' },
                status: {
                    type: 'string',
                    enum: [...types_1.TRAE_SUBMISSION_STATUSES],
                    description: 'Final delivery status.',
                },
                summary: { type: 'string', description: 'Concise summary of what was done.' },
                changed_files: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Files changed by the task (workspace-relative or absolute paths).',
                },
                verification: { type: 'string', description: 'Commands/tests run and their results.' },
                error_detail: { type: 'string', description: 'Failure/block detail when not successful.' },
            },
            required: ['task_id', 'status', 'summary'],
        },
    },
];
/**
 * Local MCP Streamable HTTP callback bridge exposed to the TRAE desktop IDE.
 * Binds strictly to 127.0.0.1 and authenticates every request with
 * `Authorization: Bearer <local_token>`.
 */
class TraeBridgeServer {
    constructor(options) {
        this.pending = new Map();
        this.expiredTasks = new Set();
        this.completedTasks = new Set();
        this.server = null;
        this.listening = false;
        this.boundPort = 0;
        this.starting = null;
        this.options = options;
    }
    now() {
        return this.options.now ? this.options.now() : Date.now();
    }
    getPort() {
        return this.boundPort || this.options.port;
    }
    isListening() {
        return this.listening;
    }
    getPending(taskId) {
        return this.pending.get(taskId);
    }
    getPendingCount() {
        return this.pending.size;
    }
    registerPendingTask(taskId, meta = {}) {
        const id = String(taskId || '').trim();
        if (!id) {
            throw new types_1.TraeWorkerError('INVALID_TASK_ID', 'taskId is required to register a pending task', {
                status: 400,
            });
        }
        if (this.pending.has(id)) {
            throw new types_1.TraeWorkerError('DUPLICATE_PENDING_TASK', `Task ${id} is already pending`, {
                status: 409,
            });
        }
        let resolveFn;
        let rejectFn;
        const promise = new Promise((resolve, reject) => {
            resolveFn = resolve;
            rejectFn = reject;
        });
        // Prevent unhandled rejection noise when a pending task is cancelled during stop().
        promise.catch(() => undefined);
        this.expiredTasks.delete(id);
        this.completedTasks.delete(id);
        const now = this.now();
        const record = {
            taskId: id,
            ...(meta.providerId ? { providerId: meta.providerId } : {}),
            ...(meta.modelId ? { modelId: meta.modelId } : {}),
            startedAt: now,
            lastHeartbeatAt: now,
            stage: 'dispatched',
            settled: false,
            promise,
            resolve: (submission) => resolveFn(submission),
            reject: (error) => rejectFn(error),
        };
        this.pending.set(id, record);
        return record;
    }
    /** Remove an in-flight task without rejecting its promise (caller handles timeout). */
    expirePending(taskId, reason = 'expired') {
        const id = String(taskId || '').trim();
        const pending = this.pending.get(id);
        if (!pending) {
            if (!this.completedTasks.has(id))
                this.rememberExpired(id);
            return undefined;
        }
        pending.settled = true;
        this.pending.delete(id);
        this.rememberExpired(id);
        pending.note = pending.note ? `${pending.note} (${reason})` : reason;
        return pending;
    }
    /** Reject and remove a pending task (used on stop/abort). */
    cancelPending(taskId, error) {
        const id = String(taskId || '').trim();
        const pending = this.pending.get(id);
        if (!pending)
            return false;
        pending.settled = true;
        this.pending.delete(id);
        try {
            pending.reject(error);
        }
        catch {
            /* ignore */
        }
        return true;
    }
    rememberExpired(taskId) {
        this.expiredTasks.add(taskId);
        while (this.expiredTasks.size > MAX_RECENT_OUTCOMES) {
            const first = this.expiredTasks.values().next().value;
            if (typeof first !== 'string')
                break;
            this.expiredTasks.delete(first);
        }
    }
    rememberCompleted(taskId) {
        this.completedTasks.add(taskId);
        while (this.completedTasks.size > MAX_RECENT_OUTCOMES) {
            const first = this.completedTasks.values().next().value;
            if (typeof first !== 'string')
                break;
            this.completedTasks.delete(first);
        }
    }
    unknownTaskPayload(taskId) {
        if (taskId && this.completedTasks.has(taskId)) {
            return {
                ok: false,
                error: 'TASK_ALREADY_COMPLETED',
                message: 'This task_id already submitted a result; duplicate callbacks are ignored.',
                task_id: taskId,
            };
        }
        return {
            ok: false,
            error: 'UNKNOWN_OR_EXPIRED_TASK',
            message: 'Unknown or expired task_id: no pending TRAE task matches this id (it may have timed out, been aborted, or already completed).',
            task_id: taskId || null,
        };
    }
    handleReportProgress(args) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) {
            return {
                payload: { ok: false, error: 'INVALID_ARGUMENTS', message: 'arguments must be an object' },
                isError: true,
            };
        }
        const input = args;
        const taskId = typeof input.task_id === 'string' ? input.task_id.trim() : '';
        const stage = typeof input.stage === 'string' ? input.stage.trim() : '';
        const noteProvided = input.note !== undefined;
        if (!taskId) {
            return {
                payload: { ok: false, error: 'INVALID_ARGUMENTS', message: 'task_id is required' },
                isError: true,
            };
        }
        if (!stage) {
            return {
                payload: { ok: false, error: 'INVALID_ARGUMENTS', message: 'stage is required' },
                isError: true,
            };
        }
        if (noteProvided && typeof input.note !== 'string') {
            return {
                payload: { ok: false, error: 'INVALID_ARGUMENTS', message: 'note must be a string' },
                isError: true,
            };
        }
        const pending = this.pending.get(taskId);
        if (!pending || pending.settled) {
            return { payload: this.unknownTaskPayload(taskId), isError: true };
        }
        const now = this.now();
        pending.lastHeartbeatAt = now;
        pending.stage = stage;
        if (typeof input.note === 'string')
            pending.note = input.note;
        try {
            this.options.onProgress?.(pending, {
                stage,
                ...(typeof input.note === 'string' ? { note: input.note } : {}),
            });
        }
        catch {
            /* observer errors must not break MCP response */
        }
        return {
            payload: {
                ok: true,
                task_id: taskId,
                stage,
                last_heartbeat_at: new Date(now).toISOString(),
            },
            isError: false,
        };
    }
    handleSubmitResult(args) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) {
            return {
                payload: { ok: false, error: 'INVALID_ARGUMENTS', message: 'arguments must be an object' },
                isError: true,
            };
        }
        const input = args;
        const taskId = typeof input.task_id === 'string' ? input.task_id.trim() : '';
        if (!taskId) {
            return {
                payload: { ok: false, error: 'INVALID_ARGUMENTS', message: 'task_id is required' },
                isError: true,
            };
        }
        const statusRaw = typeof input.status === 'string' ? input.status.trim() : '';
        if (!types_1.TRAE_SUBMISSION_STATUSES.includes(statusRaw)) {
            return {
                payload: {
                    ok: false,
                    error: 'INVALID_STATUS',
                    message: 'status must be one of: success | partial | failed | blocked',
                    task_id: taskId,
                },
                isError: true,
            };
        }
        const summary = typeof input.summary === 'string' ? input.summary : '';
        if (!summary.trim()) {
            return {
                payload: {
                    ok: false,
                    error: 'INVALID_ARGUMENTS',
                    message: 'summary is required and must be a non-empty string',
                    task_id: taskId,
                },
                isError: true,
            };
        }
        let changedFiles = [];
        if (input.changed_files !== undefined) {
            if (!Array.isArray(input.changed_files) || input.changed_files.some((item) => typeof item !== 'string')) {
                return {
                    payload: {
                        ok: false,
                        error: 'INVALID_ARGUMENTS',
                        message: 'changed_files must be an array of strings',
                        task_id: taskId,
                    },
                    isError: true,
                };
            }
            changedFiles = input.changed_files.map((item) => item.trim()).filter(Boolean);
        }
        if (input.verification !== undefined && typeof input.verification !== 'string') {
            return {
                payload: { ok: false, error: 'INVALID_ARGUMENTS', message: 'verification must be a string' },
                isError: true,
            };
        }
        if (input.error_detail !== undefined && typeof input.error_detail !== 'string') {
            return {
                payload: { ok: false, error: 'INVALID_ARGUMENTS', message: 'error_detail must be a string' },
                isError: true,
            };
        }
        const pending = this.pending.get(taskId);
        if (!pending || pending.settled) {
            return { payload: this.unknownTaskPayload(taskId), isError: true };
        }
        pending.settled = true;
        this.pending.delete(taskId);
        this.rememberCompleted(taskId);
        const submission = {
            task_id: taskId,
            status: statusRaw,
            summary: summary.trim(),
            changed_files: changedFiles,
            verification: typeof input.verification === 'string' ? input.verification : '',
            error_detail: typeof input.error_detail === 'string' ? input.error_detail : '',
        };
        try {
            this.options.onSubmit?.(submission, pending);
        }
        catch {
            /* observer errors must not break resolution */
        }
        pending.resolve(submission);
        return {
            payload: {
                ok: true,
                accepted: true,
                task_id: taskId,
                status: submission.status,
                message: 'Result accepted; pending task resolved and single-flight lock will be released.',
            },
            isError: false,
        };
    }
    handleToolsCall(params) {
        const id = params?.__id;
        const call = params && typeof params === 'object' && !Array.isArray(params)
            ? params
            : {};
        const name = typeof call.name === 'string' ? call.name : '';
        const args = call.arguments;
        if (name === types_1.TRAE_REPORT_PROGRESS_TOOL) {
            const out = this.handleReportProgress(args);
            return { result: toolTextResult(out.payload, out.isError) };
        }
        if (name === types_1.TRAE_SUBMIT_RESULT_TOOL) {
            const out = this.handleSubmitResult(args);
            return { result: toolTextResult(out.payload, out.isError) };
        }
        return {
            error: jsonRpcError(id, -32602, `Unknown tool: ${name || '(missing)'}`, {
                availableTools: [types_1.TRAE_REPORT_PROGRESS_TOOL, types_1.TRAE_SUBMIT_RESULT_TOOL],
            }),
        };
    }
    processRpcMessage(message) {
        if (!message || typeof message !== 'object' || Array.isArray(message)) {
            return jsonRpcError(null, -32600, 'Invalid Request');
        }
        const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
        const id = message.id;
        if (message.jsonrpc !== '2.0') {
            return hasId ? jsonRpcError(id, -32600, 'Invalid Request (jsonrpc must be "2.0")') : undefined;
        }
        const method = typeof message.method === 'string' ? message.method : '';
        if (!method) {
            return hasId ? jsonRpcError(id, -32600, 'Invalid Request (method required)') : undefined;
        }
        // Notifications carry no id and expect no JSON-RPC response body.
        if (!hasId) {
            return undefined;
        }
        switch (method) {
            case 'initialize': {
                const params = message.params && typeof message.params === 'object'
                    ? message.params
                    : {};
                const protocolVersion = typeof params.protocolVersion === 'string' && params.protocolVersion
                    ? params.protocolVersion
                    : '2025-03-26';
                return jsonRpcResult(id, {
                    protocolVersion,
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: { name: 'ag_trae_bridge', version: '1.0.0' },
                });
            }
            case 'ping':
                return jsonRpcResult(id, {});
            case 'tools/list':
                return jsonRpcResult(id, { tools: exports.TRAE_MCP_TOOLS });
            case 'tools/call': {
                const params = message.params && typeof message.params === 'object'
                    ? { ...message.params, __id: id }
                    : { __id: id };
                const out = this.handleToolsCall(params);
                if (out.error)
                    return out.error;
                return jsonRpcResult(id, out.result);
            }
            case 'resources/list':
                return jsonRpcResult(id, { resources: [] });
            case 'prompts/list':
                return jsonRpcResult(id, { prompts: [] });
            default:
                return jsonRpcError(id, -32601, `Method not found: ${method}`);
        }
    }
    processPayload(payload) {
        if (Array.isArray(payload)) {
            if (payload.length === 0) {
                return { status: 400, body: jsonRpcError(null, -32600, 'Invalid Request (empty batch)') };
            }
            const responses = [];
            for (const item of payload) {
                const response = this.processRpcMessage(item);
                if (response !== undefined)
                    responses.push(response);
            }
            if (responses.length === 0)
                return { status: 202 };
            return { status: 200, body: responses };
        }
        const response = this.processRpcMessage(payload);
        if (response === undefined)
            return { status: 202 };
        return { status: 200, body: response };
    }
    checkAuth(req) {
        const header = req.headers.authorization;
        const raw = Array.isArray(header) ? header[0] : header;
        const match = raw ? /^Bearer\s+(.+)$/i.exec(raw.trim()) : null;
        if (!match)
            return false;
        let expected = '';
        try {
            expected = this.options.getToken() || '';
        }
        catch {
            expected = '';
        }
        return safeTokenEqual(match[1].trim(), expected);
    }
    readJsonBody(req) {
        return new Promise((resolve) => {
            const chunks = [];
            let total = 0;
            let done = false;
            const finish = (result) => {
                if (done)
                    return;
                done = true;
                resolve(result);
            };
            req.on('data', (chunk) => {
                if (done)
                    return;
                const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
                total += buf.length;
                if (total > MAX_MCP_BODY_BYTES) {
                    finish({ ok: false, status: 413, message: 'Request body too large' });
                    try {
                        req.destroy();
                    }
                    catch {
                        /* ignore */
                    }
                    return;
                }
                chunks.push(buf);
            });
            req.on('end', () => {
                if (done)
                    return;
                const raw = Buffer.concat(chunks).toString('utf8').trim();
                if (!raw) {
                    finish({ ok: false, status: 400, message: 'Empty request body' });
                    return;
                }
                try {
                    finish({ ok: true, value: JSON.parse(raw) });
                }
                catch (err) {
                    finish({
                        ok: false,
                        status: 400,
                        message: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
                    });
                }
            });
            req.on('error', () => {
                finish({ ok: false, status: 400, message: 'Request stream error' });
            });
        });
    }
    async handleHttp(req, res) {
        const send = (status, body, headers = {}) => {
            if (res.writableEnded || res.destroyed)
                return;
            if (body === undefined) {
                res.writeHead(status, { 'cache-control': 'no-store', ...headers });
                res.end();
                return;
            }
            const payload = JSON.stringify(body);
            res.writeHead(status, {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
                ...headers,
            });
            res.end(payload);
        };
        let pathname = '/';
        try {
            const url = new URL(req.url ?? '/', 'http://127.0.0.1');
            pathname = url.pathname;
        }
        catch {
            send(400, { ok: false, error: 'invalid_url' });
            return;
        }
        if (pathname !== types_1.TRAE_MCP_PATH) {
            send(404, { ok: false, error: 'not_found' });
            return;
        }
        if (!this.checkAuth(req)) {
            send(401, jsonRpcError(null, -32001, 'Unauthorized: missing or invalid Bearer token'));
            return;
        }
        const method = (req.method ?? 'GET').toUpperCase();
        if (method !== 'POST') {
            send(405, jsonRpcError(null, -32000, 'Method not allowed; use POST JSON-RPC on /mcp'), {
                Allow: 'POST',
            });
            return;
        }
        const body = await this.readJsonBody(req);
        if (!body.ok) {
            const failure = body;
            send(failure.status, jsonRpcError(null, failure.status === 413 ? -32002 : -32700, failure.message));
            return;
        }
        const out = this.processPayload(body.value);
        if (out.status === 202) {
            send(202);
            return;
        }
        send(out.status, out.body);
    }
    start() {
        if (this.listening)
            return Promise.resolve(this.getPort());
        if (this.starting)
            return this.starting;
        this.starting = new Promise((resolve, reject) => {
            const server = node_http_1.default.createServer((req, res) => {
                void this.handleHttp(req, res).catch(() => {
                    try {
                        if (!res.writableEnded) {
                            res.writeHead(500, { 'content-type': 'application/json' });
                            res.end(JSON.stringify(jsonRpcError(null, -32603, 'Internal error')));
                        }
                    }
                    catch {
                        /* ignore */
                    }
                });
            });
            const onError = (error) => {
                this.starting = null;
                this.server = null;
                this.listening = false;
                reject(error);
            };
            server.once('error', onError);
            server.listen(this.options.port, types_1.TRAE_BRIDGE_HOST, () => {
                server.removeListener('error', onError);
                server.on('error', () => {
                    /* runtime errors must not crash the Hub */
                });
                const address = server.address();
                this.server = server;
                this.listening = true;
                this.boundPort = typeof address === 'object' && address ? address.port : this.options.port;
                this.starting = null;
                resolve(this.boundPort);
            });
        });
        this.starting.catch(() => undefined);
        return this.starting;
    }
    async stop() {
        const server = this.server;
        this.server = null;
        this.listening = false;
        this.starting = null;
        for (const pending of [...this.pending.values()]) {
            pending.settled = true;
            try {
                pending.reject(new types_1.TraeWorkerError('ABORTED', `Bridge stopped while task ${pending.taskId} was pending`, {
                    status: 503,
                }));
            }
            catch {
                /* ignore */
            }
        }
        this.pending.clear();
        if (!server)
            return;
        await new Promise((resolve) => {
            try {
                server.close(() => resolve());
                server.closeAllConnections?.();
            }
            catch {
                resolve();
            }
        });
    }
}
exports.TraeBridgeServer = TraeBridgeServer;
//# sourceMappingURL=traeBridgeServer.js.map