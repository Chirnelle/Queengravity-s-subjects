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
exports.RECEIPT_KEY_FILENAME = void 0;
exports.advisorReceiptKeyPath = advisorReceiptKeyPath;
exports.readReceiptKeyFile = readReceiptKeyFile;
exports.resolveReceiptSecret = resolveReceiptSecret;
/**
 * Worker-receipt secret shared with Ask-Neon (daemon/harness_ledger.py).
 *
 * Ask-Neon owns the secret: it creates `<advisor home>/receipt.key` (64 hex
 * chars, owner-only) on startup and verifies Hub receipts by recomputing their
 * HMAC. The Hub resolves the secret in this order:
 *   1. SUBJECT_HARNESS_RECEIPT_SECRET / SUBAGENT_HUB_RECEIPT_SECRET (Hub-only
 *      override; receipts only verify in Ask-Neon if it equals Ask-Neon's secret)
 *   2. AG_ADVISOR_DAEMON_SECRET (the env name Ask-Neon reads too)
 *   3. `$AG_ADVISOR_HOME/receipt.key`, else `~/.ag-advisor/receipt.key`
 * With none of these the Hub signs nothing (receipt_signed: false).
 */
const fs = __importStar(require("node:fs"));
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
exports.RECEIPT_KEY_FILENAME = 'receipt.key';
const MAX_RECEIPT_KEY_BYTES = 256;
const RECEIPT_KEY_RE = /^[0-9a-f]{64}$/;
function envValue(env, name) {
    const raw = env[name];
    return typeof raw === 'string' ? raw.trim() : '';
}
function expandHome(p) {
    if (p === '~' || p.startsWith('~/') || p.startsWith('~\\'))
        return path.join(os.homedir(), p.slice(1));
    return p;
}
/** Mirrors Ask-Neon `receipt_key_path()` (daemon/harness_ledger.py). */
function advisorReceiptKeyPath(env = process.env) {
    const home = envValue(env, 'AG_ADVISOR_HOME');
    const base = home ? expandHome(home) : path.join(os.homedir(), '.ag-advisor');
    return path.join(base, exports.RECEIPT_KEY_FILENAME);
}
/** Reads a receipt key file without following symlinks; "" when missing or invalid. */
function readReceiptKeyFile(filePath) {
    try {
        const st = fs.lstatSync(filePath);
        if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_RECEIPT_KEY_BYTES)
            return '';
        const raw = fs.readFileSync(filePath, 'utf8').trim();
        return RECEIPT_KEY_RE.test(raw) ? raw : '';
    }
    catch {
        return '';
    }
}
function resolveReceiptSecret(env = process.env) {
    const hubOverride = envValue(env, 'SUBJECT_HARNESS_RECEIPT_SECRET') || envValue(env, 'SUBAGENT_HUB_RECEIPT_SECRET');
    if (hubOverride)
        return { secret: hubOverride, source: 'hub_env' };
    const shared = envValue(env, 'AG_ADVISOR_DAEMON_SECRET');
    if (shared)
        return { secret: shared, source: 'advisor_env' };
    const fromFile = readReceiptKeyFile(advisorReceiptKeyPath(env));
    if (fromFile)
        return { secret: fromFile, source: 'advisor_key_file' };
    return { secret: '', source: 'none' };
}
//# sourceMappingURL=receiptKey.js.map