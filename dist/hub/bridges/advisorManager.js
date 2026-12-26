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
exports.AdvisorManagerQueue = exports.MANAGER_INSTRUCTIONS = void 0;
/**
 * REQ-010 — Middle-manager work queue (Hub BOSS queue + MCP/HUD inbox).
 *
 * Claimed directives are handed to the Antigravity main agent as middle manager:
 * decompose into Contract v1 TaskPackets -> dispatch subagents -> verify -> report.
 * Default `main_agent_required`: nothing executes unattended.
 */
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const advisorSnapshot_1 = require("./advisorSnapshot");
const advisorFacts_1 = require("./advisorFacts");
const MAX_ITEMS = 64;
const ITEM_TTL_MS = 24 * 60 * 60000;
const MAX_STORE_BYTES = 512 * 1024;
const MAX_SUMMARY_CHARS = 10000;
exports.MANAGER_INSTRUCTIONS = [
    'You are the Antigravity main agent acting as middle manager under Hub BOSS mode.',
    'Do NOT implement files directly (Hub rejects direct implementation with 409 BOSS_IMPLEMENTATION_FORBIDDEN).',
    'Decompose this directive into 1..N Contract v1 TaskPackets scoped to writeDomain/allowedPaths.',
    'Dispatch via Hub /_hub/offload or /_hub/delegate (or Orchestrator) to sandboxed subagents; honor permissionMode.',
    'Until this item is claimed via boss_manager_claim, Hub rejects all dispatch with 409 BOSS_DIRECTIVE_REQUIRED; all dispatches must stay within this directive.',
    'Verify subagent results against acceptanceCriteria and modifiedPaths, then call boss_manager_report with a sanitized summary (<=10,000 chars).',
    'Never call Gemini-Advisor Remote MCP tools or mark the directive confirmed/RELEASED yourself.',
];
function makeError(code, message, status) {
    const err = new Error(message);
    err.code = code;
    err.status = status;
    return err;
}
class AdvisorManagerQueue {
    constructor(options) {
        this.items = new Map();
        this.storeFilePath = options.storeFilePath;
        this.now = options.now ?? Date.now;
        this.workspaceId = (0, advisorSnapshot_1.computeWorkspaceId)(options.workspacePath);
        this.workspacePath = options.workspacePath;
        this.load();
    }
    iso(ms = this.now()) {
        return new Date(ms).toISOString();
    }
    load() {
        if (!this.storeFilePath)
            return;
        try {
            if (!fs.existsSync(this.storeFilePath))
                return;
            const st = fs.lstatSync(this.storeFilePath);
            if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_STORE_BYTES)
                return;
            const parsed = JSON.parse(fs.readFileSync(this.storeFilePath, 'utf8'));
            if (!parsed || typeof parsed !== 'object')
                return;
            // Stores written before workspace ids were canonicalized carry the legacy id;
            // accept it once. Loaded items are re-stamped with the current id below.
            if (parsed.workspaceId !== this.workspaceId &&
                parsed.workspaceId !== (0, advisorSnapshot_1.computeLegacyWorkspaceId)(this.workspacePath)) {
                return;
            }
            if (!Array.isArray(parsed.items))
                return;
            for (const raw of parsed.items) {
                if (!raw || typeof raw !== 'object')
                    continue;
                const rec = raw;
                if (typeof rec.directiveId !== 'string' || !rec.directiveId.trim())
                    continue;
                if (typeof rec.objective !== 'string')
                    continue;
                const item = {
                    directiveId: rec.directiveId,
                    chainId: typeof rec.chainId === 'string' ? rec.chainId : '',
                    ...(typeof rec.sessionId === 'string' && rec.sessionId ? { sessionId: rec.sessionId } : {}),
                    workspaceId: this.workspaceId,
                    kind: 'task_packet',
                    objective: rec.objective,
                    acceptanceCriteria: Array.isArray(rec.acceptanceCriteria)
                        ? rec.acceptanceCriteria.filter((c) => typeof c === 'string')
                        : [],
                    writeDomain: typeof rec.writeDomain === 'string' ? rec.writeDomain : '',
                    allowedPaths: Array.isArray(rec.allowedPaths)
                        ? rec.allowedPaths.filter((p) => typeof p === 'string')
                        : [],
                    permissionMode: rec.permissionMode === 'acceptEdits' ? 'acceptEdits' : 'plan',
                    snapshotHash: typeof rec.snapshotHash === 'string' ? rec.snapshotHash : '',
                    hopCount: typeof rec.hopCount === 'number' ? rec.hopCount : 1,
                    maxHops: typeof rec.maxHops === 'number' ? rec.maxHops : 2,
                    ...(rec.budget ? { budget: rec.budget } : {}),
                    ...(rec.targetDriver ? { targetDriver: rec.targetDriver } : {}),
                    status: rec.status === 'claimed' ||
                        rec.status === 'completed' ||
                        rec.status === 'failed' ||
                        rec.status === 'aborted'
                        ? rec.status
                        : 'pending',
                    createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : this.iso(),
                    updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : this.iso(),
                    claimedBy: typeof rec.claimedBy === 'string' ? rec.claimedBy : null,
                    claimedAt: typeof rec.claimedAt === 'string' ? rec.claimedAt : null,
                    ...(typeof rec.factsSha256 === 'string' || rec.factsSha256 === null
                        ? { factsSha256: rec.factsSha256 }
                        : {}),
                    ...(rec.report ? { report: rec.report } : {}),
                };
                this.items.set(item.directiveId, item);
            }
            this.prune(false);
        }
        catch {
            // Corrupt store is ignored safely; fresh queue will be written on next mutation.
        }
    }
    save() {
        if (!this.storeFilePath)
            return;
        try {
            const dir = path.dirname(this.storeFilePath);
            fs.mkdirSync(dir, { recursive: true });
            try {
                if (fs.lstatSync(this.storeFilePath).isSymbolicLink())
                    return;
            }
            catch {
                /* does not exist yet */
            }
            const payload = JSON.stringify({
                workspaceId: this.workspaceId,
                items: Array.from(this.items.values()),
            });
            if (Buffer.byteLength(payload, 'utf8') > MAX_STORE_BYTES)
                return;
            const tmpPath = `${this.storeFilePath}.${process.pid}.${this.now()}.tmp`;
            fs.writeFileSync(tmpPath, payload, 'utf8');
            fs.renameSync(tmpPath, this.storeFilePath);
        }
        catch {
            // Best-effort persistence; in-memory queue remains authoritative.
        }
    }
    prune(persist = true) {
        const cutoff = this.now() - ITEM_TTL_MS;
        let changed = false;
        for (const [id, item] of this.items.entries()) {
            const terminal = item.status === 'completed' || item.status === 'failed' || item.status === 'aborted';
            const updatedMs = Date.parse(item.updatedAt);
            if (terminal && Number.isFinite(updatedMs) && updatedMs < cutoff) {
                this.items.delete(id);
                changed = true;
            }
        }
        while (this.items.size > MAX_ITEMS) {
            const oldest = this.items.keys().next().value;
            if (oldest === undefined)
                break;
            this.items.delete(oldest);
            changed = true;
        }
        if (persist && changed)
            this.save();
    }
    has(directiveId) {
        return this.items.has(directiveId);
    }
    get(directiveId) {
        return this.items.get(directiveId);
    }
    enqueue(directive, opts = {}) {
        this.prune(false);
        const existing = this.items.get(directive.directiveId);
        if (existing) {
            if (existing.status === 'completed' || existing.status === 'failed' || existing.status === 'aborted') {
                throw makeError('MANAGER_ITEM_DUPLICATE', `Directive ${directive.directiveId} was already processed by the manager queue.`, 409);
            }
            return existing;
        }
        const nowIso = this.iso();
        const item = {
            directiveId: directive.directiveId,
            chainId: directive.chainId,
            ...(directive.sessionId ? { sessionId: directive.sessionId } : {}),
            workspaceId: this.workspaceId,
            kind: 'task_packet',
            objective: directive.objective,
            acceptanceCriteria: Array.isArray(directive.acceptanceCriteria)
                ? [...directive.acceptanceCriteria]
                : [],
            writeDomain: directive.writeDomain ?? '',
            allowedPaths: Array.isArray(directive.allowedPaths) ? [...directive.allowedPaths] : [],
            permissionMode: directive.permissionMode === 'acceptEdits' ? 'acceptEdits' : 'plan',
            snapshotHash: directive.snapshotHash ?? '',
            hopCount: Number.isFinite(directive.hopCount) ? directive.hopCount : 1,
            maxHops: Number.isFinite(directive.maxHops) ? directive.maxHops : 2,
            ...(directive.budget ? { budget: { ...directive.budget } } : {}),
            ...(directive.targetDriver ? { targetDriver: directive.targetDriver } : {}),
            status: 'pending',
            createdAt: nowIso,
            updatedAt: nowIso,
            claimedBy: null,
            claimedAt: null,
            ...(opts.factsSha256 !== undefined ? { factsSha256: opts.factsSha256 } : {}),
            report: null,
        };
        this.items.set(item.directiveId, item);
        this.prune(false);
        this.save();
        return item;
    }
    list(opts = {}) {
        this.prune();
        const out = [];
        for (const item of this.items.values()) {
            if (!opts.includeTerminal) {
                if (item.status !== 'pending' && item.status !== 'claimed')
                    continue;
            }
            if (opts.sessionIds) {
                if (!item.sessionId || !opts.sessionIds.has(item.sessionId))
                    continue;
            }
            out.push(item);
        }
        const limit = Math.max(1, Math.min(100, opts.limit ?? 50));
        return out.slice(0, limit).map((item) => this.toPublic(item));
    }
    claim(directiveId, claimedBy) {
        this.prune(false);
        const item = this.items.get(directiveId);
        if (!item) {
            throw makeError('MANAGER_ITEM_NOT_FOUND', `Manager work item not found: ${directiveId}`, 404);
        }
        if (item.status === 'completed' || item.status === 'failed' || item.status === 'aborted') {
            throw makeError('MANAGER_ITEM_TERMINAL', `Manager work item ${directiveId} is already ${item.status}.`, 409);
        }
        const caller = claimedBy.trim();
        if (!caller) {
            throw makeError('SESSION_REQUIRED', 'claimedBy/sessionId is required to claim a manager item.', 400);
        }
        if (item.claimedBy && item.claimedBy !== caller) {
            throw makeError('MANAGER_ITEM_CLAIMED', `Manager work item ${directiveId} is already claimed by another session.`, 409);
        }
        if (!item.claimedBy) {
            item.claimedBy = caller;
            item.claimedAt = this.iso();
        }
        item.status = 'claimed';
        item.updatedAt = this.iso();
        this.save();
        return this.toPublic(item);
    }
    assertClaimOwner(directiveId, caller) {
        const item = this.items.get(directiveId);
        if (!item) {
            throw makeError('MANAGER_ITEM_NOT_FOUND', `Manager work item not found: ${directiveId}`, 404);
        }
        if (item.status === 'completed' || item.status === 'failed' || item.status === 'aborted') {
            throw makeError('MANAGER_ITEM_TERMINAL', `Manager work item ${directiveId} is already ${item.status}.`, 409);
        }
        const who = caller.trim();
        if (item.claimedBy && item.claimedBy !== who) {
            throw makeError('MANAGER_ITEM_CLAIMED', `Manager work item ${directiveId} is claimed by another session.`, 409);
        }
        return item;
    }
    markReported(directiveId, caller, report) {
        const item = this.assertClaimOwner(directiveId, caller);
        const who = caller.trim();
        if (!item.claimedBy) {
            item.claimedBy = who;
            item.claimedAt = this.iso();
        }
        const sanitizedSummary = (0, advisorFacts_1.redactAdvisorText)(report.summary ?? '', { maxChars: MAX_SUMMARY_CHARS });
        item.status =
            report.status === 'COMPLETED' ? 'completed' : report.status === 'FAILED' ? 'failed' : 'aborted';
        item.report = {
            status: report.status,
            ...(report.code ? { code: report.code } : {}),
            summary: sanitizedSummary,
            ...(Array.isArray(report.modifiedPaths) ? { modifiedPaths: [...report.modifiedPaths] } : {}),
            reportedAt: this.iso(),
        };
        item.updatedAt = this.iso();
        this.save();
        return item;
    }
    abortScope(sessionIds) {
        this.prune(false);
        const aborted = [];
        for (const item of this.items.values()) {
            if (item.status !== 'pending' && item.status !== 'claimed')
                continue;
            if (!item.sessionId || !sessionIds.has(item.sessionId))
                continue;
            item.status = 'aborted';
            item.updatedAt = this.iso();
            item.report = {
                status: 'ABORTED',
                code: 'LEAD_EXITED',
                summary: 'Gemini lead scope exited before this directive was reported.',
                reportedAt: this.iso(),
            };
            aborted.push(item);
        }
        if (aborted.length > 0)
            this.save();
        return aborted;
    }
    counts() {
        this.prune();
        let pending = 0;
        let claimed = 0;
        let terminal = 0;
        for (const item of this.items.values()) {
            if (item.status === 'pending')
                pending += 1;
            else if (item.status === 'claimed')
                claimed += 1;
            else
                terminal += 1;
        }
        return { pending, claimed, terminal };
    }
    toPublic(item) {
        const redact = (value, maxChars) => (0, advisorFacts_1.redactAdvisorText)(value, { workspacePath: this.workspacePath, maxChars });
        const publicItem = {
            ...item,
            itemId: item.directiveId,
            objective: redact(item.objective, 4000),
            acceptanceCriteria: item.acceptanceCriteria.map((c) => redact(c, 2000)),
            writeDomain: redact(item.writeDomain, 300),
            allowedPaths: item.allowedPaths.map((p) => redact(p, 300)),
            instructions: [...exports.MANAGER_INSTRUCTIONS],
        };
        if (item.report) {
            publicItem.report = {
                ...item.report,
                ...(item.report.code !== undefined ? { code: redact(item.report.code, 120) } : {}),
                summary: redact(item.report.summary, 10000),
                ...(item.report.modifiedPaths !== undefined
                    ? { modifiedPaths: item.report.modifiedPaths.map((p) => redact(p, 300)) }
                    : {}),
            };
        }
        return publicItem;
    }
}
exports.AdvisorManagerQueue = AdvisorManagerQueue;
//# sourceMappingURL=advisorManager.js.map