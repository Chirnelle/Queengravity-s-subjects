"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.handleSwarmRoutes = handleSwarmRoutes;
exports.handleSwarmPostRoutes = handleSwarmPostRoutes;
/**
 * REQ-059 Subject Harness Swarm routes.
 */
const types_1 = require("../swarm/types");
const routeContext_1 = require("./routeContext");
function sendSwarmError(res, error) {
    if (error instanceof types_1.SwarmError) {
        (0, routeContext_1.sendJson)(res, error.status, {
            ok: false,
            code: error.code,
            error: error.message,
            ...(error.hint ? { hint: error.hint } : {}),
            ...(error.details ? { details: error.details } : {}),
        });
        return;
    }
    (0, routeContext_1.sendJson)(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
}
function resolveSwarmSession(ctx) {
    const { req, url, options } = ctx;
    const sessionLookup = (0, routeContext_1.extractSessionIdFromRequest)(req, url);
    const swarmEnabledSessions = typeof options.store.getSwarmEnabledSessions === 'function'
        ? options.store.getSwarmEnabledSessions()
        : [];
    const sid = sessionLookup.sessionId ??
        (typeof options.store.getLastActiveSessionId === 'function'
            ? options.store.getLastActiveSessionId()
            : null) ??
        (swarmEnabledSessions.length === 1 ? swarmEnabledSessions[0] : 'default');
    return { sessionId: sessionLookup.sessionId, swarmEnabledSessions, sid };
}
function handleSwarmRoutes(ctx) {
    const { req, res, options, url, pathname, method } = ctx;
    if (!pathname.startsWith('/_hub/swarm'))
        return false;
    const swarm = options.swarm;
    if (!swarm) {
        (0, routeContext_1.sendJson)(res, 503, { ok: false, code: 'SWARM_UNAVAILABLE', error: 'Swarm service is unavailable.' });
        return true;
    }
    const { sessionId, swarmEnabledSessions, sid } = resolveSwarmSession(ctx);
    if (method === 'GET' && pathname === '/_hub/swarm/status') {
        try {
            (0, routeContext_1.sendJson)(res, 200, {
                ok: true,
                capabilities: {
                    ...swarm.getCapabilities(sid),
                    resolvedSessionId: sid,
                    swarmEnabledSessions,
                },
                snapshot: swarm.getPublicSnapshot(sessionId ?? (sid !== 'default' ? sid : undefined)),
            });
        }
        catch (error) {
            sendSwarmError(res, error);
        }
        return true;
    }
    const swarmRunAction = /^\/_hub\/swarm\/runs\/([^/]+)\/(members|post|messages|wait|stop)$/.exec(pathname);
    if (swarmRunAction && method === 'GET') {
        const runId = decodeURIComponent(swarmRunAction[1]);
        const action = swarmRunAction[2];
        if (action === 'messages') {
            try {
                const sinceSeq = Number(url.searchParams.get('sinceSeq') ?? 0) || 0;
                const limit = Number(url.searchParams.get('limit') ?? 20) || 20;
                (0, routeContext_1.sendJson)(res, 200, { ok: true, runId, messages: swarm.readMessages(runId, sinceSeq, limit) });
            }
            catch (error) {
                sendSwarmError(res, error);
            }
            return true;
        }
        if (action === 'wait') {
            void (async () => {
                try {
                    const sinceSeq = Number(url.searchParams.get('sinceSeq') ?? 0) || 0;
                    const timeoutMs = Number(url.searchParams.get('timeoutMs') ?? 20000) || 20000;
                    const result = await swarm.waitForRun(runId, { sinceSeq, timeoutMs });
                    (0, routeContext_1.sendJson)(res, 200, { ok: true, ...result });
                }
                catch (error) {
                    sendSwarmError(res, error);
                }
            })();
            return true;
        }
    }
    return false;
}
async function handleSwarmPostRoutes(ctx, body) {
    const { res, options, url, pathname, method } = ctx;
    if (!pathname.startsWith('/_hub/swarm'))
        return false;
    if (method !== 'POST')
        return false;
    const swarm = options.swarm;
    if (!swarm) {
        (0, routeContext_1.sendJson)(res, 503, { ok: false, code: 'SWARM_UNAVAILABLE', error: 'Swarm service is unavailable.' });
        return;
    }
    const { sid } = resolveSwarmSession(ctx);
    if (pathname === '/_hub/swarm/runs') {
        try {
            const run = swarm.createRun({
                sessionId: (typeof body.session_id === 'string' && body.session_id.trim()) || sid,
                title: typeof body.title === 'string' ? body.title : 'Swarm Run',
                goal: typeof body.goal === 'string' ? body.goal : '',
                cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
                maxParallel: typeof body.max_parallel === 'number' ? body.max_parallel : undefined,
                members: Array.isArray(body.members) ? body.members : undefined,
            });
            (0, routeContext_1.sendJson)(res, 201, { ok: true, run });
        }
        catch (error) {
            sendSwarmError(res, error);
        }
        return;
    }
    const swarmRunAction = /^\/_hub\/swarm\/runs\/([^/]+)\/(members|post|messages|wait|stop)$/.exec(pathname);
    if (swarmRunAction) {
        const runId = decodeURIComponent(swarmRunAction[1]);
        const action = swarmRunAction[2];
        try {
            if (action === 'members') {
                const member = swarm.addMember(runId, {
                    name: typeof body.name === 'string' ? body.name : '',
                    role: typeof body.role === 'string' ? body.role : 'Worker',
                    brief: typeof body.brief === 'string' ? body.brief : '',
                    provider: typeof body.provider === 'string' ? body.provider : undefined,
                    tier: typeof body.tier === 'string' ? body.tier : undefined,
                    readOnly: typeof body.readOnly === 'boolean' ? body.readOnly : undefined,
                    writeDomain: typeof body.writeDomain === 'string' ? body.writeDomain : undefined,
                    allowedPaths: Array.isArray(body.allowedPaths)
                        ? body.allowedPaths.filter((x) => typeof x === 'string')
                        : undefined,
                }, typeof body.caller === 'string' ? body.caller : undefined);
                (0, routeContext_1.sendJson)(res, 201, { ok: true, runId, member });
                return;
            }
            if (action === 'post') {
                const message = swarm.postMessage(runId, {
                    from: typeof body.from === 'string' ? body.from : 'coordinator',
                    to: Array.isArray(body.to)
                        ? body.to.filter((x) => typeof x === 'string')
                        : [],
                    kind: (typeof body.kind === 'string' ? body.kind : 'update'),
                    text: typeof body.text === 'string' ? body.text : '',
                    artifacts: Array.isArray(body.artifacts)
                        ? body.artifacts.filter((x) => typeof x === 'string')
                        : undefined,
                });
                (0, routeContext_1.sendJson)(res, 201, { ok: true, runId, message });
                return;
            }
            if (action === 'stop') {
                const run = swarm.stopRun(runId, typeof body.reason === 'string' ? body.reason : 'stopped');
                (0, routeContext_1.sendJson)(res, 200, { ok: true, run });
                return;
            }
        }
        catch (error) {
            sendSwarmError(res, error);
        }
        return;
    }
    return false;
}
//# sourceMappingURL=swarmRoutes.js.map