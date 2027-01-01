"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.renderWorkbuddyLocalUiHtml = void 0;
exports.handleHubRequest = handleHubRequest;
const harnessConfig_1 = require("./harnessConfig");
const workbuddyUiHtml_1 = require("./routes/workbuddyUiHtml");
Object.defineProperty(exports, "renderWorkbuddyLocalUiHtml", { enumerable: true, get: function () { return workbuddyUiHtml_1.renderWorkbuddyLocalUiHtml; } });
const routeContext_1 = require("./routes/routeContext");
const healthRoutes_1 = require("./routes/healthRoutes");
const dispatchRoutes_1 = require("./routes/dispatchRoutes");
const providerAuthRoutes_1 = require("./routes/providerAuthRoutes");
const orchestratorRoutes_1 = require("./routes/orchestratorRoutes");
const bossRoutes_1 = require("./routes/bossRoutes");
const swarmRoutes_1 = require("./routes/swarmRoutes");
const agyOfficialRoutes_1 = require("./routes/agyOfficialRoutes");
/**
 * Handle a `/_hub/*` request. Returns `true` when the request was handled,
 * `false` when the path is not a hub route (caller should continue).
 */
function handleHubRequest(req, res, options) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const normalizedPath = (0, harnessConfig_1.normalizeHarnessPathname)(url.pathname);
    if (!normalizedPath)
        return false;
    const pathname = normalizedPath;
    const method = req.method ?? 'GET';
    // Lightweight local HTML page: browser navigation GET without Bearer token.
    // The proxy's loopback guard enforces loopback-only Host/Origin before this point.
    if (method === 'GET' && pathname === '/_hub/ui') {
        if (req.headers.origin !== undefined &&
            !(0, routeContext_1.isSameOriginLoopback)(req.headers.origin, req.headers.host)) {
            (0, routeContext_1.sendJson)(res, 403, { ok: false, error: 'origin_not_allowed' });
            return true;
        }
        (0, routeContext_1.sendHtml)(res, 200, (0, workbuddyUiHtml_1.renderWorkbuddyLocalUiHtml)(options.token));
        return true;
    }
    if (!(0, routeContext_1.authorizeHubRequest)(req, res, options, pathname))
        return true;
    const ctx = { req, res, options, url, pathname, method };
    if ((0, healthRoutes_1.handleHealthRoutes)(ctx))
        return true;
    if ((0, providerAuthRoutes_1.handleProviderAuthRoutes)(ctx))
        return true;
    if ((0, orchestratorRoutes_1.handleOrchestratorRoutes)(ctx))
        return true;
    if ((0, bossRoutes_1.handleBossRoutes)(ctx))
        return true;
    if ((0, dispatchRoutes_1.handleDispatchRoutes)(ctx))
        return true;
    if ((0, swarmRoutes_1.handleSwarmRoutes)(ctx))
        return true;
    if ((0, agyOfficialRoutes_1.handleAgyOfficialRoutes)(ctx))
        return true;
    if (method === 'POST') {
        const controller = new AbortController();
        // Node 22 fires `req.on('close')` as soon as the request body is fully read,
        // which would abort every POST prematurely. Abort only when the *response*
        // closes before it finished writing (i.e. the client actually disconnected).
        res.on('close', () => {
            if (!res.writableEnded)
                controller.abort();
        });
        void (async () => {
            try {
                const body = await (0, routeContext_1.readJsonBody)(req, controller.signal);
                if ((await (0, healthRoutes_1.handleHealthPostRoutes)(ctx, body)) !== false)
                    return;
                if ((await (0, providerAuthRoutes_1.handleProviderAuthPostRoutes)(ctx, body)) !== false)
                    return;
                if ((await (0, orchestratorRoutes_1.handleOrchestratorPostRoutes)(ctx, body)) !== false)
                    return;
                if ((await (0, bossRoutes_1.handleBossPostRoutes)(ctx, body)) !== false)
                    return;
                if ((await (0, dispatchRoutes_1.handleDispatchPostRoutes)(ctx, body)) !== false)
                    return;
                if ((await (0, swarmRoutes_1.handleSwarmPostRoutes)(ctx, body)) !== false)
                    return;
                if ((await (0, agyOfficialRoutes_1.handleAgyOfficialPostRoutes)(ctx, body)) !== false)
                    return;
                (0, routeContext_1.sendJson)(res, 404, { ok: false, error: 'not_found' });
            }
            catch (error) {
                (0, routeContext_1.sendUnhandledPostRouteError)(res, error);
            }
        })();
        return true;
    }
    (0, routeContext_1.sendJson)(res, 404, { ok: false, error: 'not_found' });
    return true;
}
//# sourceMappingURL=httpRoutes.js.map