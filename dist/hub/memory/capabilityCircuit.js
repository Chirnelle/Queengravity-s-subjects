"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CapabilityCircuitBreaker = exports.L2_MAX_COOLDOWN_MS = exports.L2_BASE_COOLDOWN_MS = exports.L2_FAILURE_THRESHOLD = void 0;
exports.circuitKeyFor = circuitKeyFor;
exports.L2_FAILURE_THRESHOLD = 3;
exports.L2_BASE_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes
exports.L2_MAX_COOLDOWN_MS = 60 * 60 * 1000; // 60 minutes
function circuitKeyFor(subagentId, taskType) {
    return `${subagentId}|${taskType}`;
}
function rowToCircuit(row) {
    return {
        circuitKey: String(row.circuit_key),
        state: String(row.state) || 'CLOSED',
        consecutiveCapFailures: Number(row.consecutive_cap_failures) || 0,
        openedAtMs: Number(row.opened_at_ms) || 0,
        cooldownMs: Number(row.cooldown_ms) || exports.L2_BASE_COOLDOWN_MS,
        halfOpenProbing: Number(row.half_open_probing) === 1,
        lastErrorType: typeof row.last_error_type === 'string' ? row.last_error_type : null,
        updatedAtMs: Number(row.updated_at_ms) || 0,
    };
}
class CapabilityCircuitBreaker {
    constructor(db, options = {}) {
        this.db = db;
        this.options = options;
    }
    get threshold() {
        return this.options.threshold ?? exports.L2_FAILURE_THRESHOLD;
    }
    get baseCooldownMs() {
        return this.options.baseCooldownMs ?? exports.L2_BASE_COOLDOWN_MS;
    }
    get maxCooldownMs() {
        return this.options.maxCooldownMs ?? exports.L2_MAX_COOLDOWN_MS;
    }
    evaluate(subagentId, taskType, nowMs = Date.now()) {
        const key = circuitKeyFor(subagentId, taskType);
        const row = this.db.prepare('SELECT * FROM circuit_states WHERE circuit_key = ?').get(key);
        if (!row) {
            return {
                circuitKey: key,
                state: 'CLOSED',
                consecutiveCapFailures: 0,
                openedAtMs: 0,
                cooldownMs: this.baseCooldownMs,
                halfOpenProbing: false,
                lastErrorType: null,
                updatedAtMs: nowMs,
            };
        }
        const rec = rowToCircuit(row);
        if (rec.state === 'OPEN' && nowMs - rec.openedAtMs >= rec.cooldownMs) {
            rec.state = 'HALF_OPEN';
            rec.halfOpenProbing = false;
            rec.updatedAtMs = nowMs;
            this.save(rec);
        }
        return rec;
    }
    weightMultiplier(state) {
        if (state.state === 'OPEN')
            return 0.10;
        if (state.state === 'HALF_OPEN')
            return 0.65;
        return 1.0;
    }
    recordOutcome(subagentId, taskType, faultLayer, errorType, nowMs = Date.now()) {
        const current = this.evaluate(subagentId, taskType, nowMs);
        // L1 infra/network/rate-limit & policy guard do not touch L2 capability circuit
        if (faultLayer === 'infra_transient' || faultLayer === 'policy_guard') {
            return current;
        }
        if (faultLayer === null) {
            // Success resets L2 circuit to CLOSED
            const closed = {
                circuitKey: current.circuitKey,
                state: 'CLOSED',
                consecutiveCapFailures: 0,
                openedAtMs: 0,
                cooldownMs: this.baseCooldownMs,
                halfOpenProbing: false,
                lastErrorType: null,
                updatedAtMs: nowMs,
            };
            this.save(closed);
            return closed;
        }
        // L2 capability_failure
        const nextFailures = current.consecutiveCapFailures + 1;
        let nextState = current.state;
        let nextOpenedAt = current.openedAtMs;
        let nextCooldown = current.cooldownMs;
        if (current.state === 'HALF_OPEN') {
            nextState = 'OPEN';
            nextOpenedAt = nowMs;
            nextCooldown = Math.min(this.maxCooldownMs, Math.max(this.baseCooldownMs, current.cooldownMs * 2));
        }
        else if (current.state === 'CLOSED' && nextFailures >= this.threshold) {
            nextState = 'OPEN';
            nextOpenedAt = nowMs;
            nextCooldown = this.baseCooldownMs;
        }
        const updated = {
            circuitKey: current.circuitKey,
            state: nextState,
            consecutiveCapFailures: nextFailures,
            openedAtMs: nextOpenedAt,
            cooldownMs: nextCooldown,
            halfOpenProbing: false,
            lastErrorType: errorType,
            updatedAtMs: nowMs,
        };
        this.save(updated);
        return updated;
    }
    listOpenOrHalfOpen(nowMs = Date.now()) {
        const rows = this.db
            .prepare("SELECT * FROM circuit_states WHERE state IN ('OPEN', 'HALF_OPEN') ORDER BY updated_at_ms DESC")
            .all();
        return rows.map((r) => {
            const rec = rowToCircuit(r);
            if (rec.state === 'OPEN' && nowMs - rec.openedAtMs >= rec.cooldownMs) {
                rec.state = 'HALF_OPEN';
                rec.halfOpenProbing = false;
            }
            return rec;
        });
    }
    reset(subagentId) {
        if (!subagentId) {
            this.db.prepare('DELETE FROM circuit_states').run();
            return;
        }
        this.db.prepare('DELETE FROM circuit_states WHERE circuit_key LIKE ?').run(`${subagentId}|%`);
    }
    save(rec) {
        this.db
            .prepare(`INSERT INTO circuit_states (
          circuit_key, state, consecutive_cap_failures, opened_at_ms,
          cooldown_ms, half_open_probing, last_error_type, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(circuit_key) DO UPDATE SET
          state = excluded.state,
          consecutive_cap_failures = excluded.consecutive_cap_failures,
          opened_at_ms = excluded.opened_at_ms,
          cooldown_ms = excluded.cooldown_ms,
          half_open_probing = excluded.half_open_probing,
          last_error_type = excluded.last_error_type,
          updated_at_ms = excluded.updated_at_ms`)
            .run(rec.circuitKey, rec.state, rec.consecutiveCapFailures, rec.openedAtMs, rec.cooldownMs, rec.halfOpenProbing ? 1 : 0, rec.lastErrorType ?? null, rec.updatedAtMs);
    }
}
exports.CapabilityCircuitBreaker = CapabilityCircuitBreaker;
//# sourceMappingURL=capabilityCircuit.js.map