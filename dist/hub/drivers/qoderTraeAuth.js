"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.launchQoderTraeOneClickAuth = void 0;
/**
 * REQ-045 — Thin re-export shim.
 *
 * The one-click authorization orchestrator lives in `qoderTraeCli.ts` so
 * `customIpc.ts` can depend on a single whitelisted driver module without a
 * separate `qoderTraeAuth` dependency or circular import.
 */
var qoderTraeCli_1 = require("./qoderTraeCli");
Object.defineProperty(exports, "launchQoderTraeOneClickAuth", { enumerable: true, get: function () { return qoderTraeCli_1.launchQoderTraeOneClickAuth; } });
//# sourceMappingURL=qoderTraeAuth.js.map