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
exports.NativeQuotaLedger = void 0;
exports.defaultNativeLedgerPath = defaultNativeLedgerPath;
exports.budgetFromHarnessConfig = budgetFromHarnessConfig;
exports.computeHubReceipt = computeHubReceipt;
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const bossPolicy_1 = require("./bossPolicy");
function defaultNativeLedgerPath(hubDir) {
    const base = hubDir && hubDir.trim() ? hubDir : path.join(process.cwd(), 'hub');
    return path.join(base, 'native-ledger.json');
}
function budgetFromHarnessConfig(cfg) {
    return {
        maxPerCommand: cfg.nativeMaxPerCommand,
        maxPerSession: cfg.nativeMaxPerSession,
        maxPerDay: cfg.nativeMaxPerDay,
        maxConcurrency: cfg.nativeMaxConcurrency,
        quotaShareCap: cfg.nativeQuotaShareCap,
        cooldownBaseMin: cfg.nativeCooldownBaseMin,
        maxTokensPerTask: cfg.nativeMaxTokensPerTask,
    };
}
function emptyState() {
    return {
        version: 1,
        records: [],
        cooldowns: {},
        active: {},
        halted: false,
        haltedReason: '',
        haltedAt: null,
        updatedAt: new Date().toISOString(),
    };
}
class NativeQuotaLedger {
    constructor(filePath, now = Date.now) {
        this.filePath = filePath;
        this.now = now;
        this.state = this.load();
    }
    load() {
        try {
            if (!fs.existsSync(this.filePath))
                return emptyState();
            const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
            const base = emptyState();
            return {
                ...base,
                ...(Array.isArray(raw.records) ? { records: raw.records } : {}),
                ...(raw.cooldowns && typeof raw.cooldowns === 'object' ? { cooldowns: raw.cooldowns } : {}),
                ...(raw.active && typeof raw.active === 'object' ? { active: raw.active } : {}),
                halted: raw.halted === true,
                haltedReason: typeof raw.haltedReason === 'string' ? raw.haltedReason : '',
                haltedAt: typeof raw.haltedAt === 'number' ? raw.haltedAt : null,
                updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : base.updatedAt,
            };
        }
        catch {
            return emptyState();
        }
    }
    save() {
        this.state.updatedAt = new Date(this.now()).toISOString();
        try {
            fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
            const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
            fs.renameSync(tmp, this.filePath);
        }
        catch {
            /* best-effort ledger persistence */
        }
    }
    dayKey(ms) {
        return new Date(ms).toISOString().slice(0, 10);
    }
    snapshot() {
        return JSON.parse(JSON.stringify(this.state));
    }
    recordExecution(record) {
        const full = {
            ...record,
            ledgerId: record.ledgerId ?? `led_${this.now()}_${this.state.records.length + 1}`,
            createdAt: record.createdAt ?? new Date(this.now()).toISOString(),
        };
        this.state.records.push(full);
        if (this.state.records.length > 5000) {
            this.state.records = this.state.records.slice(-5000);
        }
        if (full.exitCode === 3 || full.failureKind === 'quota_exhausted') {
            this.markFailure('pro', full.failureKind ?? 'quota_exhausted');
        }
        this.save();
        return full;
    }
    markFailure(key, reason, baseMinOverride) {
        const baseMin = Math.max(1, Number(baseMinOverride ?? 30));
        const prev = this.state.cooldowns[key];
        const strikes = (prev?.strikes ?? 0) + 1;
        const minutes = Math.min(24 * 60, baseMin * Math.pow(2, Math.min(strikes - 1, 6)));
        const until = this.now() + minutes * 60000;
        this.state.cooldowns[key] = {
            until,
            strikes,
            reason: String(reason || 'native_quota_failure').slice(0, 200),
            updatedAt: this.now(),
        };
        this.save();
        return this.state.cooldowns[key];
    }
    clearCooldown(key) {
        if (this.state.cooldowns[key]) {
            delete this.state.cooldowns[key];
            this.save();
        }
    }
    isCoolingDown(key = 'pro', now = this.now()) {
        const cd = this.state.cooldowns[key];
        return Boolean(cd && cd.until > now);
    }
    activeCount() {
        return Object.keys(this.state.active).length;
    }
    beginRun(taskId, modelSlug) {
        if (this.state.halted)
            return { ok: false, code: 'HARNESS_EMERGENCY_STOPPED' };
        if (this.activeCount() >= 1)
            return { ok: false, code: 'NATIVE_CONCURRENCY_BUSY' };
        this.state.active[taskId] = { taskId, startedAt: this.now(), ...(modelSlug ? { modelSlug } : {}) };
        this.save();
        return { ok: true };
    }
    endRun(taskId) {
        if (this.state.active[taskId]) {
            delete this.state.active[taskId];
            this.save();
        }
    }
    setEmergencyStop(enabled, reason = '') {
        this.state.halted = enabled;
        this.state.haltedReason = enabled ? String(reason || 'dead_man_switch').slice(0, 200) : '';
        this.state.haltedAt = enabled ? this.now() : null;
        if (enabled) {
            for (const cdKey of Object.keys(this.state.cooldowns)) {
                this.state.cooldowns[cdKey] = {
                    ...this.state.cooldowns[cdKey],
                    until: Math.max(this.state.cooldowns[cdKey].until, this.now() + 60000),
                    reason: 'harness_emergency_stop',
                    updatedAt: this.now(),
                };
            }
        }
        this.save();
        return { halted: this.state.halted, haltedReason: this.state.haltedReason, haltedAt: this.state.haltedAt };
    }
    isHalted() {
        return this.state.halted;
    }
    getUsageBreakdown(now = this.now()) {
        const today = this.dayKey(now);
        const byDomain = {
            external_free: 0,
            external_cheap: 0,
            external_mid: 0,
            antigravity_native: 0,
        };
        let todayTasks = 0;
        for (const r of this.state.records) {
            byDomain[r.billingDomain] = (byDomain[r.billingDomain] ?? 0) + 1;
            if (String(r.createdAt ?? '').slice(0, 10) === today)
                todayTasks += 1;
        }
        const totalTasks = this.state.records.length;
        const nativeTasks = byDomain.antigravity_native ?? 0;
        return {
            totalTasks,
            todayTasks,
            byBillingDomain: byDomain,
            nativeTasks,
            externalCheapTasks: byDomain.external_cheap ?? 0,
            externalMidTasks: byDomain.external_mid ?? 0,
            nativeShare: totalTasks > 0 ? nativeTasks / totalTasks : 0,
        };
    }
    canStartNative(input, limits, options) {
        const now = input.now ?? this.now();
        const usage = this.getUsageBreakdown(now);
        if (this.state.halted) {
            return { allowed: false, code: 'HARNESS_EMERGENCY_STOPPED', reason: this.state.haltedReason || 'harness halted', usage };
        }
        const cdKeys = ['pro', 'antigravity_native', 'antigravity_native:pro'];
        const cooling = cdKeys.find((k) => this.isCoolingDown(k, now));
        if (cooling) {
            return { allowed: false, code: 'NATIVE_COOLDOWN_ACTIVE', reason: `native cooldown active (${cooling})`, usage };
        }
        if (this.activeCount() >= limits.maxConcurrency) {
            return { allowed: false, code: 'NATIVE_CONCURRENCY_BUSY', reason: 'native concurrency limit reached', usage };
        }
        if (input.estimatedTokens && input.estimatedTokens > limits.maxTokensPerTask) {
            return { allowed: false, code: 'NATIVE_TOKEN_BUDGET_EXCEEDED', reason: 'estimated task tokens exceed cap', usage };
        }
        const today = this.dayKey(now);
        const nativeRecs = this.state.records.filter((r) => r.billingDomain === 'antigravity_native');
        const todayRecs = this.state.records.filter((r) => String(r.createdAt ?? '').slice(0, 10) === today);
        const perCommand = input.commandId
            ? nativeRecs.filter((r) => r.leadCommandId === input.commandId).length
            : 0;
        const perSession = input.sessionId
            ? nativeRecs.filter((r) => r.sessionId === input.sessionId).length
            : 0;
        const perDay = todayRecs.filter((r) => r.billingDomain === 'antigravity_native').length;
        if (perCommand >= limits.maxPerCommand) {
            return { allowed: false, code: 'NATIVE_MAX_PER_COMMAND', reason: `per-command budget ${limits.maxPerCommand} reached`, usage };
        }
        if (perSession >= limits.maxPerSession) {
            return { allowed: false, code: 'NATIVE_MAX_PER_SESSION', reason: `per-session budget ${limits.maxPerSession} reached`, usage };
        }
        if (perDay >= limits.maxPerDay) {
            return { allowed: false, code: 'NATIVE_MAX_PER_DAY', reason: `per-day budget ${limits.maxPerDay} reached`, usage };
        }
        if (!options?.ignoreShareCap && usage.totalTasks >= 10) {
            const projected = (usage.nativeTasks + 1) / (usage.totalTasks + 1);
            if (usage.nativeShare > limits.quotaShareCap || projected > limits.quotaShareCap) {
                return {
                    allowed: false,
                    code: 'NATIVE_QUOTA_SHARE_CAP',
                    reason: `native rolling share ${(usage.nativeShare * 100).toFixed(1)}% exceeds ${(limits.quotaShareCap * 100).toFixed(0)}%`,
                    usage,
                };
            }
        }
        return { allowed: true, usage };
    }
    getStatus(limits, now = this.now()) {
        const usage = this.getUsageBreakdown(now);
        const cooldowns = {};
        for (const [key, cd] of Object.entries(this.state.cooldowns)) {
            cooldowns[key] = { ...cd, active: cd.until > now };
        }
        return {
            halted: this.state.halted,
            haltedReason: this.state.haltedReason,
            haltedAt: this.state.haltedAt,
            activeCount: this.activeCount(),
            cooldowns,
            usage,
            limits: limits ?? {},
            updatedAt: this.state.updatedAt,
        };
    }
    debugSnapshot() {
        return this.snapshot();
    }
}
exports.NativeQuotaLedger = NativeQuotaLedger;
function computeHubReceipt(input) {
    return (0, bossPolicy_1.computeReceiptSha256)(input);
}
//# sourceMappingURL=nativeQuotaLedger.js.map