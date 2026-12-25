"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.FreeProviderAuthManager = void 0;
/**
 * REQ-052 Ticket 1 — free-provider auth metadata manager.
 * Node-only: no Electron imports. Never stores or emits plaintext
 * apiKey / authorization code / PKCE verifier in public objects or errors.
 */
const node_crypto_1 = require("node:crypto");
const node_http_1 = require("node:http");
const freeProviderCatalog_1 = require("./freeProviderCatalog");
const DEFAULT_TIMEOUT_MS = 180000;
const ACTIVE_PHASES = new Set(['awaiting_user', 'exchanging', 'verifying']);
const SUBMITTABLE_PHASES = new Set(['awaiting_user', 'failed']);
const MSG_AUTH_DENIED = 'Authorization was denied or cancelled. Try again or paste an API key manually.';
const MSG_KEY_EXCHANGE_FAILED = 'Key exchange failed. Try again or paste an API key manually.';
const MSG_VERIFY_FAILED = 'Key verification failed. Check the key and try again.';
const MSG_ENROLL_FAILED = 'Failed to save provider configuration. Try again later.';
const MSG_TIMED_OUT = 'Authorization timed out. Please start over.';
const MSG_API_KEY_REQUIRED = 'API key is required.';
const MSG_ACCOUNT_ID_INVALID = 'Account ID must match the required format.';
function base64Url(input) {
    return input.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function generatePkce() {
    const verifier = base64Url((0, node_crypto_1.randomBytes)(32));
    const challenge = base64Url((0, node_crypto_1.createHash)('sha256').update(verifier).digest());
    return { verifier, challenge };
}
class FreeProviderAuthManager {
    constructor(deps) {
        this.active = null;
        this.disposed = false;
        this.verifyKey = deps.verifyKey;
        this.enroll = deps.enroll;
        this.fetchFn = deps.fetch ?? (typeof fetch === 'function' ? fetch : undefined);
        this.now = deps.now ?? (() => Date.now());
        this.timeoutMs = typeof deps.timeoutMs === 'number' && deps.timeoutMs > 0 ? deps.timeoutMs : DEFAULT_TIMEOUT_MS;
        this.onChange = deps.onChange;
    }
    async start(providerId) {
        if (this.disposed)
            return { ok: false, errorCode: 'disposed' };
        this.expireIfNeeded();
        const blueprint = (0, freeProviderCatalog_1.findFreeProviderBlueprint)(typeof providerId === 'string' ? providerId : '');
        if (!blueprint || !blueprint.authSpec) {
            return { ok: false, errorCode: 'auth_not_supported' };
        }
        const spec = blueprint.authSpec;
        if (this.active && ACTIVE_PHASES.has(this.active.pub.phase)) {
            if (this.active.pub.providerId === blueprint.id) {
                return {
                    ok: true,
                    session: this.clonePublic(this.active),
                    ...(this.active.openUrl ? { openUrl: this.active.openUrl } : {}),
                };
            }
            return { ok: false, errorCode: 'auth_busy', session: this.clonePublic(this.active) };
        }
        this.cleanupActive();
        const expiresAt = this.now() + this.timeoutMs;
        const publicSession = {
            sessionId: (0, node_crypto_1.randomBytes)(16).toString('hex'),
            providerId: blueprint.id,
            label: blueprint.label,
            kind: spec.kind,
            phase: 'awaiting_user',
            promptUser: true,
            steps: [...spec.steps],
            ...(spec.extraFields ? { extraFields: spec.extraFields.map((f) => ({ ...f })) } : {}),
            expiresAt,
        };
        const session = {
            pub: publicSession,
            blueprint,
            spec,
        };
        this.active = session;
        session.timer = setTimeout(() => {
            this.handleTimeout(session);
        }, this.timeoutMs);
        if (spec.kind === 'oauth_pkce_loopback' && spec.pkce) {
            try {
                const pkce = generatePkce();
                session.pkceVerifier = pkce.verifier;
                const { server, port } = await this.startLoopbackServer(session);
                if (!this.isCurrent(session) || this.disposed) {
                    this.closeServer(server);
                    return { ok: false, errorCode: 'cancelled' };
                }
                session.server = server;
                const callbackUrl = `http://127.0.0.1:${port}${spec.pkce.callbackPath}`;
                const openUrl = `${spec.pkce.authUrl}?callback_url=${encodeURIComponent(callbackUrl)}` +
                    `&code_challenge=${encodeURIComponent(pkce.challenge)}&code_challenge_method=S256`;
                session.openUrl = openUrl;
                this.notify(session);
                return { ok: true, session: this.clonePublic(session), openUrl };
            }
            catch {
                if (this.isCurrent(session)) {
                    session.pub.phase = 'failed';
                    session.pub.promptUser = true;
                    session.pub.errorCode = 'key_exchange_failed';
                    session.pub.errorMessage = MSG_KEY_EXCHANGE_FAILED;
                    this.clearTimer(session);
                    this.notify(session);
                }
                return { ok: false, errorCode: 'key_exchange_failed', session: this.getPublicSession() ?? undefined };
            }
        }
        session.openUrl = spec.consoleUrl;
        this.notify(session);
        return { ok: true, session: this.clonePublic(session), openUrl: spec.consoleUrl };
    }
    async submitManual(sessionId, input) {
        this.expireIfNeeded();
        const session = this.active;
        if (!session || session.pub.sessionId !== sessionId) {
            return {
                ok: false,
                errorCode: 'session_not_found',
                ...(session ? { session: this.clonePublic(session) } : {}),
            };
        }
        if (!SUBMITTABLE_PHASES.has(session.pub.phase)) {
            return { ok: false, errorCode: 'invalid_state', session: this.clonePublic(session) };
        }
        const rawKey = typeof input?.apiKey === 'string' ? input.apiKey.trim() : '';
        if (!rawKey || rawKey.length > 4096) {
            session.pub.errorCode = 'api_key_required';
            session.pub.errorMessage = MSG_API_KEY_REQUIRED;
            return { ok: false, errorCode: 'api_key_required', session: this.clonePublic(session) };
        }
        const accountField = session.spec.extraFields?.find((f) => f.key === 'accountId');
        let accountId;
        if (accountField) {
            const rawAccount = typeof input?.accountId === 'string' ? input.accountId.trim() : '';
            let patternOk = false;
            try {
                patternOk = Boolean(rawAccount) && new RegExp(accountField.pattern).test(rawAccount);
            }
            catch {
                patternOk = false;
            }
            if (!patternOk) {
                session.pub.errorCode = 'account_id_invalid';
                session.pub.errorMessage = MSG_ACCOUNT_ID_INVALID;
                return { ok: false, errorCode: 'account_id_invalid', session: this.clonePublic(session) };
            }
            accountId = rawAccount.toLowerCase();
        }
        let baseUrl = session.blueprint.baseUrl;
        if (accountId) {
            baseUrl = baseUrl.split('{accountId}').join(accountId);
        }
        return this.runVerifyAndEnroll(session, rawKey, baseUrl, accountId);
    }
    cancel(sessionId) {
        this.expireIfNeeded();
        const session = this.active;
        if (sessionId !== undefined) {
            if (!session || session.pub.sessionId !== sessionId) {
                return { ok: false, errorCode: 'session_not_found' };
            }
        }
        if (!session)
            return { ok: true };
        if (this.isTerminal(session.pub.phase)) {
            return { ok: true, session: this.clonePublic(session) };
        }
        this.closeSessionTransport(session);
        session.pub.phase = 'cancelled';
        session.pub.promptUser = false;
        session.pub.errorCode = undefined;
        session.pub.errorMessage = undefined;
        this.notify(session);
        return { ok: true, session: this.clonePublic(session) };
    }
    getPublicSession() {
        if (this.disposed)
            return null;
        this.expireIfNeeded();
        if (!this.active)
            return null;
        return this.clonePublic(this.active);
    }
    getOpenUrl(sessionId) {
        if (this.disposed)
            return null;
        this.expireIfNeeded();
        const session = this.active;
        if (!session)
            return null;
        if (sessionId !== undefined && session.pub.sessionId !== sessionId)
            return null;
        if (!ACTIVE_PHASES.has(session.pub.phase))
            return null;
        const url = session.openUrl;
        if (!url || !url.startsWith('https://'))
            return null;
        return url;
    }
    dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        this.cleanupActive();
        this.active = null;
    }
    async runVerifyAndEnroll(session, apiKey, baseUrl, accountId) {
        session.pub.phase = 'verifying';
        session.pub.promptUser = false;
        delete session.pub.errorCode;
        delete session.pub.errorMessage;
        this.notify(session);
        let verifyFail = false;
        let verifyModels;
        try {
            const result = await this.verifyKey({
                providerId: session.blueprint.id,
                baseUrl,
                apiFormat: session.blueprint.apiFormat,
                apiKey,
                ...(accountId ? { accountId } : {}),
            });
            if (result && result.ok) {
                verifyModels = result.models;
            }
            else {
                verifyFail = true;
            }
        }
        catch {
            verifyFail = true;
        }
        if (!this.isCurrent(session) || this.disposed) {
            return { ok: false, errorCode: 'invalid_state' };
        }
        if (session.pub.phase !== 'verifying') {
            return { ok: false, errorCode: 'invalid_state', session: this.clonePublic(session) };
        }
        if (verifyFail) {
            session.pub.phase = 'failed';
            session.pub.promptUser = true;
            session.pub.errorCode = 'verify_failed';
            session.pub.errorMessage = MSG_VERIFY_FAILED;
            this.notify(session);
            return { ok: false, errorCode: 'verify_failed', session: this.clonePublic(session) };
        }
        let enrollFail = false;
        try {
            const result = await this.enroll({
                providerId: session.blueprint.id,
                baseUrl,
                apiFormat: session.blueprint.apiFormat,
                apiKey,
                ...(accountId ? { accountId } : {}),
                label: session.blueprint.label,
                ...(verifyModels ? { models: verifyModels } : {}),
            });
            if (!result || !result.ok)
                enrollFail = true;
        }
        catch {
            enrollFail = true;
        }
        if (!this.isCurrent(session) || this.disposed) {
            return { ok: false, errorCode: 'invalid_state' };
        }
        if (session.pub.phase !== 'verifying') {
            return { ok: false, errorCode: 'invalid_state', session: this.clonePublic(session) };
        }
        if (enrollFail) {
            session.pub.phase = 'failed';
            session.pub.promptUser = true;
            session.pub.errorCode = 'enroll_failed';
            session.pub.errorMessage = MSG_ENROLL_FAILED;
            this.notify(session);
            return { ok: false, errorCode: 'enroll_failed', session: this.clonePublic(session) };
        }
        session.pub.phase = 'enrolled';
        session.pub.promptUser = false;
        session.pub.modelCount = verifyModels?.length ?? 0;
        delete session.pub.errorCode;
        delete session.pub.errorMessage;
        this.clearTimer(session);
        this.notify(session);
        return { ok: true, session: this.clonePublic(session) };
    }
    startLoopbackServer(session) {
        return new Promise((resolve, reject) => {
            const server = (0, node_http_1.createServer)((req, res) => {
                void this.handleCallbackRequest(session, req, res);
            });
            const onError = (err) => {
                try {
                    server.close();
                }
                catch {
                    /* ignore */
                }
                reject(err);
            };
            server.once('error', onError);
            server.listen(0, '127.0.0.1', () => {
                server.removeListener('error', onError);
                const addr = server.address();
                if (!addr || typeof addr === 'string') {
                    reject(new Error('loopback_address_unavailable'));
                    return;
                }
                resolve({ server, port: addr.port });
            });
        });
    }
    async handleCallbackRequest(session, req, res) {
        try {
            const method = (req.method || 'GET').toUpperCase();
            const rawUrl = req.url || '/';
            let url;
            try {
                url = new URL(rawUrl, 'http://127.0.0.1');
            }
            catch {
                this.respond(res, 400, 'Invalid request');
                return;
            }
            if (method !== 'GET' || url.pathname !== session.spec.pkce?.callbackPath) {
                this.respond(res, 404, 'Not found');
                return;
            }
            if (session.callbackHandled) {
                this.respond(res, 400, 'Authorization callback already handled');
                return;
            }
            if (url.searchParams.get('error')) {
                session.callbackHandled = true;
                this.respond(res, 200, 'Authorization not completed. Return to the app and try again.');
                this.closeServer(session.server);
                session.server = undefined;
                if (this.isCurrent(session) && !this.disposed) {
                    session.pub.phase = 'failed';
                    session.pub.promptUser = true;
                    session.pub.errorCode = 'auth_denied';
                    session.pub.errorMessage = MSG_AUTH_DENIED;
                    this.notify(session);
                }
                return;
            }
            const code = url.searchParams.get('code');
            if (!code) {
                this.respond(res, 400, 'Missing authorization code');
                return;
            }
            const verifier = session.pkceVerifier;
            if (!verifier) {
                this.respond(res, 400, 'Invalid authorization session');
                return;
            }
            session.callbackHandled = true;
            this.respond(res, 200, 'Authorization complete. Return to the app to view status.');
            // Close the loopback server immediately after responding.
            const server = session.server;
            session.server = undefined;
            this.closeServer(server);
            if (!this.isCurrent(session) || this.disposed)
                return;
            session.pub.phase = 'exchanging';
            session.pub.promptUser = false;
            delete session.pub.errorCode;
            delete session.pub.errorMessage;
            this.notify(session);
            await this.exchangeCodeAndEnroll(session, code, verifier);
        }
        catch {
            if (!res.writableEnded) {
                try {
                    this.respond(res, 400, 'Invalid request');
                }
                catch {
                    /* ignore */
                }
            }
        }
    }
    async exchangeCodeAndEnroll(session, code, verifier) {
        const tokenUrl = session.spec.pkce?.tokenUrl;
        if (!tokenUrl || !this.fetchFn) {
            this.failExchange(session);
            return;
        }
        let exchangedKey = '';
        try {
            const response = await this.fetchFn(tokenUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    code,
                    code_verifier: verifier,
                    code_challenge_method: 'S256',
                }),
            });
            if (!response || (typeof response.ok === 'boolean' && !response.ok)) {
                this.failExchange(session);
                return;
            }
            const data = (await response.json());
            const key = data && typeof data === 'object' && !Array.isArray(data)
                ? data.key
                : undefined;
            if (typeof key !== 'string' || !key.trim()) {
                this.failExchange(session);
                return;
            }
            exchangedKey = key.trim();
        }
        catch {
            this.failExchange(session);
            return;
        }
        if (!this.isCurrent(session) || this.disposed)
            return;
        if (session.pub.phase !== 'exchanging')
            return;
        session.pkceVerifier = undefined;
        await this.runVerifyAndEnroll(session, exchangedKey, session.blueprint.baseUrl, undefined);
    }
    failExchange(session) {
        if (!this.isCurrent(session) || this.disposed)
            return;
        session.pub.phase = 'failed';
        session.pub.promptUser = true;
        session.pub.errorCode = 'key_exchange_failed';
        session.pub.errorMessage = MSG_KEY_EXCHANGE_FAILED;
        this.notify(session);
    }
    respond(res, status, message) {
        if (res.writableEnded || res.destroyed)
            return;
        const html = '<!doctype html><html><head><meta charset="utf-8"><title>Authorization callback</title></head>' +
            `<body><p>${message}</p></body></html>`;
        res.statusCode = status;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Connection', 'close');
        res.setHeader('Cache-Control', 'no-store');
        res.end(html);
    }
    handleTimeout(session) {
        if (this.disposed || !this.isCurrent(session))
            return;
        if (this.isTerminal(session.pub.phase))
            return;
        session.timer = undefined;
        this.closeServer(session.server);
        session.server = undefined;
        session.pub.phase = 'timed_out';
        session.pub.promptUser = false;
        session.pub.errorCode = 'timed_out';
        session.pub.errorMessage = MSG_TIMED_OUT;
        this.notify(session);
    }
    expireIfNeeded() {
        const session = this.active;
        if (!session)
            return;
        if (session.pub.phase === 'timed_out')
            return;
        if (this.isTerminal(session.pub.phase) && session.pub.phase !== 'failed')
            return;
        if (this.now() < session.pub.expiresAt)
            return;
        if (session.pub.phase === 'failed') {
            // Retry window elapsed; move to timed_out so callers see an expired session.
            session.pub.phase = 'timed_out';
            session.pub.promptUser = false;
            session.pub.errorCode = 'timed_out';
            session.pub.errorMessage = MSG_TIMED_OUT;
            this.closeSessionTransport(session);
            this.notify(session);
            return;
        }
        this.handleTimeout(session);
    }
    isTerminal(phase) {
        return phase === 'enrolled' || phase === 'cancelled' || phase === 'timed_out';
    }
    isCurrent(session) {
        return this.active === session;
    }
    notify(session) {
        if (this.disposed)
            return;
        if (!this.onChange)
            return;
        try {
            this.onChange(this.clonePublic(session));
        }
        catch {
            /* ignore listener failures */
        }
    }
    clonePublic(session) {
        const p = session.pub;
        return {
            sessionId: p.sessionId,
            providerId: p.providerId,
            label: p.label,
            kind: p.kind,
            phase: p.phase,
            promptUser: p.promptUser,
            steps: [...p.steps],
            ...(p.extraFields ? { extraFields: p.extraFields.map((f) => ({ ...f })) } : {}),
            expiresAt: p.expiresAt,
            ...(p.errorCode !== undefined ? { errorCode: p.errorCode } : {}),
            ...(p.errorMessage !== undefined ? { errorMessage: p.errorMessage } : {}),
            ...(p.modelCount !== undefined ? { modelCount: p.modelCount } : {}),
        };
    }
    clearTimer(session) {
        if (session.timer) {
            clearTimeout(session.timer);
            session.timer = undefined;
        }
    }
    closeSessionTransport(session) {
        this.clearTimer(session);
        if (session.server) {
            this.closeServer(session.server);
            session.server = undefined;
        }
        session.pkceVerifier = undefined;
    }
    closeServer(server) {
        if (!server)
            return;
        try {
            server.close();
        }
        catch {
            /* ignore */
        }
    }
    cleanupActive() {
        const session = this.active;
        if (!session)
            return;
        this.closeSessionTransport(session);
        this.active = null;
    }
}
exports.FreeProviderAuthManager = FreeProviderAuthManager;
//# sourceMappingURL=freeProviderAuth.js.map