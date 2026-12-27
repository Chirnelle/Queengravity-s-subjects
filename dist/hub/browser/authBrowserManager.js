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
exports.AuthBrowserManager = void 0;
exports.createAuthBrowserBridge = createAuthBrowserBridge;
const path = __importStar(require("node:path"));
const webTools_1 = require("../webTools");
const cdpBrowser_1 = require("./cdpBrowser");
class AuthBrowserManager {
    constructor(opts) {
        this.offscreen = true;
        this.authRoot = path.join(opts.hubDir, 'auth-browser');
        this.allowLocalhost = opts.allowLocalhost === true;
        this.skipDnsCheck = opts.skipDnsCheck === true;
        this.manager = new cdpBrowser_1.CdpBrowserManager({
            ...opts,
            hubDir: this.authRoot,
            headless: false,
            offscreen: true,
        });
    }
    inner() {
        return this.manager;
    }
    get cdpUrl() {
        return this.manager.cdpUrl;
    }
    set cdpUrl(value) {
        this.manager.cdpUrl = value;
    }
    isRunning() {
        return this.manager.isRunning();
    }
    open(url, opts = {}) {
        return this.manager.open(url, opts);
    }
    act(opts) {
        return this.manager.act(opts);
    }
    extract(opts = {}) {
        return this.manager.extract(opts);
    }
    screenshot(opts) {
        return this.manager.screenshot(opts);
    }
    stop() {
        return this.manager.stop();
    }
    async openLoginWindow(startUrl) {
        const raw = startUrl?.trim() || 'https://www.google.com';
        const safe = await (0, webTools_1.assertSafeWebUrl)(raw, {
            allowLocalhost: this.allowLocalhost,
            skipDnsCheck: this.skipDnsCheck,
        });
        if (this.offscreen && this.manager.isRunning()) {
            await this.manager.stop();
        }
        this.manager.setOffscreen(false);
        this.offscreen = false;
        await this.manager.open(safe.href);
        return {
            ok: true,
            url: safe.href,
            profileDir: path.join(this.authRoot, 'browser-profile'),
        };
    }
}
exports.AuthBrowserManager = AuthBrowserManager;
function createAuthBrowserBridge(manager, opts = {}) {
    return (0, cdpBrowser_1.createLocalBrowserBridge)(manager.inner(), opts);
}
//# sourceMappingURL=authBrowserManager.js.map