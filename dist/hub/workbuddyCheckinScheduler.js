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
exports.WorkbuddyCheckinScheduler = void 0;
exports.bizDateIn = bizDateIn;
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const workbuddyCheckin_1 = require("./workbuddyCheckin");
const workbuddyProfiles_1 = require("./workbuddyProfiles");
const BACKOFF_MS = [5 * 60000, 15 * 60000, 45 * 60000, 2 * 3600000];
const MAX_RETRIES_PER_DAY = BACKOFF_MS.length;
const TICK_MS = 15 * 60000;
const STARTUP_DELAY_MS = 20000;
function bizDateIn(timezone, nowMs) {
    try {
        const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(nowMs));
        return parts;
    }
    catch {
        return new Date(nowMs).toISOString().slice(0, 10);
    }
}
/** Hub-main-process singleton: all automatic and manual check-ins go through here. */
class WorkbuddyCheckinScheduler {
    constructor(opts) {
        this.opts = opts;
        this.records = new Map();
        this.inFlight = new Map();
        this.timer = null;
        this.stopped = false;
        this.now = opts.now ?? Date.now;
        this.random = opts.random ?? Math.random;
        this.stateFile = path.join(opts.hubDir, 'checkin-state.json');
        this.load();
        for (const sourceId of opts.sourceIds)
            this.record(sourceId);
    }
    start() {
        if (this.timer)
            (this.opts.clearTimeoutFn ?? clearTimeout)(this.timer);
        this.timer = null;
        this.stopped = false;
        this.schedule(STARTUP_DELAY_MS);
    }
    stop() {
        this.stopped = true;
        if (this.timer)
            (this.opts.clearTimeoutFn ?? clearTimeout)(this.timer);
        this.timer = null;
    }
    getRecords() {
        return [...this.records.values()].map((r) => ({ ...r }));
    }
    isRunning(sourceId) {
        return this.inFlight.has(sourceId);
    }
    /** Manual trigger: bypasses backoff/auth-pause but shares the in-flight promise. */
    trigger(sourceId) {
        return this.run(sourceId, true);
    }
    /** One scan over all sources; sources run serially with a small random gap. */
    async tick() {
        const ids = this.opts.sourceIds;
        for (let i = 0; i < ids.length; i += 1) {
            const sourceId = ids[i];
            if (this.stopped)
                return;
            if (!this.due(sourceId))
                continue;
            await this.run(sourceId, false);
            if (i < ids.length - 1 && this.stopped === false) {
                await this.sleep(2000 + Math.floor(this.random() * 3000));
            }
        }
    }
    due(sourceId) {
        const now = this.now();
        const rec = this.record(sourceId);
        const today = bizDateIn(this.region(sourceId).timezone, now);
        if (rec.status === 'auth_required')
            return this.authMtime(sourceId) !== rec.authMtimeMs;
        if (rec.lastBizDate !== today)
            return this.hasCredential(sourceId);
        if (rec.status === 'signed' || rec.status === 'already_signed' || rec.status === 'unsupported' || rec.status === 'fatal')
            return false;
        if (rec.status === 'retry_waiting') {
            return rec.retryCountToday < MAX_RETRIES_PER_DAY && (rec.nextRetryAt ?? 0) <= now;
        }
        return this.hasCredential(sourceId);
    }
    run(sourceId, manual) {
        const existing = this.inFlight.get(sourceId);
        if (existing)
            return existing;
        const p = this.execute(sourceId, manual).finally(() => this.inFlight.delete(sourceId));
        this.inFlight.set(sourceId, p);
        return p;
    }
    async execute(sourceId, manual) {
        const now = this.now();
        const tz = this.region(sourceId).timezone;
        const today = bizDateIn(tz, now);
        let rec = this.record(sourceId);
        if (rec.lastBizDate !== today) {
            rec = this.set(sourceId, { lastBizDate: today, status: 'idle', retryCountToday: 0, nextRetryAt: null, lastErrorCode: null, authMtimeMs: null });
        }
        const result = await (0, workbuddyCheckin_1.checkinWorkbuddySource)(this.opts.hubDir, sourceId, this.opts.fetchFn, this.now());
        this.apply(sourceId, result, manual);
        try {
            this.opts.onSettled?.(sourceId, result);
        }
        catch {
            /* UI sync is best-effort */
        }
        return result;
    }
    apply(sourceId, result, manual) {
        const now = this.now();
        const rec = this.record(sourceId);
        const base = { lastAttemptAt: now, lastErrorCode: result.ok ? null : String(result.code ?? result.outcome) };
        const map = {
            checked_in_now: () => ({ status: 'signed', nextRetryAt: null }),
            already_checked_in: () => ({ status: 'already_signed', nextRetryAt: null }),
            unsupported: () => ({ status: 'unsupported', nextRetryAt: null }),
            fatal: () => ({ status: 'fatal', nextRetryAt: null }),
            auth_required: () => ({ status: 'auth_required', nextRetryAt: null, authMtimeMs: this.authMtime(sourceId) }),
            retryable: () => {
                const count = rec.retryCountToday + 1;
                if (count >= MAX_RETRIES_PER_DAY && !manual) {
                    return { status: 'retry_waiting', retryCountToday: count, nextRetryAt: null };
                }
                const step = BACKOFF_MS[Math.min(count - 1, BACKOFF_MS.length - 1)];
                const jitter = 1 + (this.random() * 0.4 - 0.2);
                return { status: 'retry_waiting', retryCountToday: count, nextRetryAt: now + Math.round(step * jitter) };
            },
        };
        this.set(sourceId, { ...base, ...map[result.outcome]() });
    }
    schedule(delayMs) {
        if (this.stopped)
            return;
        const st = this.opts.setTimeoutFn ?? setTimeout;
        this.timer = st(async () => {
            try {
                await this.tick();
            }
            catch {
                /* scheduler must never crash the hub */
            }
            this.schedule(TICK_MS + Math.floor(this.random() * 60000));
        }, delayMs);
        this.timer.unref?.();
    }
    sleep(ms) {
        if (this.opts.sleepFn)
            return this.opts.sleepFn(ms);
        return new Promise((resolve) => {
            const t = (this.opts.setTimeoutFn ?? setTimeout)(resolve, ms);
            t.unref?.();
        });
    }
    region(sourceId) {
        return workbuddyCheckin_1.WORKBUDDY_CHECKIN_REGION_PROFILES[(0, workbuddyProfiles_1.editionForSourceId)(sourceId)];
    }
    authMtime(sourceId) {
        try {
            return fs.statSync((0, workbuddyProfiles_1.getWorkbuddyProfileAuthPath)((0, workbuddyProfiles_1.getWorkbuddyProfileDir)(this.opts.hubDir, sourceId))).mtimeMs;
        }
        catch {
            return null;
        }
    }
    hasCredential(sourceId) {
        return this.authMtime(sourceId) !== null;
    }
    record(sourceId) {
        let rec = this.records.get(sourceId);
        if (!rec) {
            rec = { sourceId, lastBizDate: null, status: 'idle', lastAttemptAt: null, nextRetryAt: null, retryCountToday: 0, lastErrorCode: null, authMtimeMs: null };
            this.records.set(sourceId, rec);
        }
        return rec;
    }
    set(sourceId, patch) {
        const next = { ...this.record(sourceId), ...patch };
        this.records.set(sourceId, next);
        this.persist();
        return next;
    }
    load() {
        try {
            const arr = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
            for (const r of Array.isArray(arr) ? arr : []) {
                if (r && typeof r.sourceId === 'string')
                    this.records.set(r.sourceId, { ...this.record(r.sourceId), ...r });
            }
        }
        catch {
            /* first run */
        }
    }
    persist() {
        try {
            fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
            const tmp = `${this.stateFile}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify([...this.records.values()], null, 2), { mode: 0o600 });
            fs.renameSync(tmp, this.stateFile);
        }
        catch {
            /* state is best-effort; never stores tokens */
        }
    }
}
exports.WorkbuddyCheckinScheduler = WorkbuddyCheckinScheduler;
//# sourceMappingURL=workbuddyCheckinScheduler.js.map