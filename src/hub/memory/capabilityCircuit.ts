/**
 * Persistent L2 Capability Circuit Breaker (SQLite-backed).
 *
 * Strictly decoupled from L1 transport/network circuit breaker (`sharedNodeCircuitBreaker`):
 *  - Only reacts to L2 `capability_failure` on `<subagentId>|<taskType>`.
 *  - 3 consecutive capability failures -> OPEN (10 min cooldown, exponential backoff cap 60 min).
 *  - OPEN -> HALF_OPEN after cooldown elapses -> single probe -> CLOSED on success or OPEN (x2) on failure.
 *  - L1 `infra_transient` NEVER increments L2 failure counts.
 */
import type { SqliteDbHandle } from './sqliteAdapter';
import type { CapabilityCircuitState, FaultLayer, RouterTaskType } from './types';

export const L2_FAILURE_THRESHOLD = 3;
export const L2_BASE_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes
export const L2_MAX_COOLDOWN_MS = 60 * 60 * 1000;  // 60 minutes

export function circuitKeyFor(subagentId: string, taskType: RouterTaskType | '*'): string {
  return `${subagentId}|${taskType}`;
}

function rowToCircuit(row: Record<string, unknown>): CapabilityCircuitState {
  return {
    circuitKey: String(row.circuit_key),
    state: (String(row.state) as CapabilityCircuitState['state']) || 'CLOSED',
    consecutiveCapFailures: Number(row.consecutive_cap_failures) || 0,
    openedAtMs: Number(row.opened_at_ms) || 0,
    cooldownMs: Number(row.cooldown_ms) || L2_BASE_COOLDOWN_MS,
    halfOpenProbing: Number(row.half_open_probing) === 1,
    lastErrorType: typeof row.last_error_type === 'string' ? row.last_error_type : null,
    updatedAtMs: Number(row.updated_at_ms) || 0,
  };
}

export class CapabilityCircuitBreaker {
  constructor(
    private readonly db: SqliteDbHandle,
    private readonly options: {
      threshold?: number;
      baseCooldownMs?: number;
      maxCooldownMs?: number;
    } = {},
  ) {}

  private get threshold(): number {
    return this.options.threshold ?? L2_FAILURE_THRESHOLD;
  }

  private get baseCooldownMs(): number {
    return this.options.baseCooldownMs ?? L2_BASE_COOLDOWN_MS;
  }

  private get maxCooldownMs(): number {
    return this.options.maxCooldownMs ?? L2_MAX_COOLDOWN_MS;
  }

  evaluate(
    subagentId: string,
    taskType: RouterTaskType,
    nowMs: number = Date.now(),
  ): CapabilityCircuitState {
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

  weightMultiplier(state: CapabilityCircuitState): number {
    if (state.state === 'OPEN') return 0.10;
    if (state.state === 'HALF_OPEN') return 0.65;
    return 1.0;
  }

  recordOutcome(
    subagentId: string,
    taskType: RouterTaskType,
    faultLayer: FaultLayer | null,
    errorType: string | null,
    nowMs: number = Date.now(),
  ): CapabilityCircuitState {
    const current = this.evaluate(subagentId, taskType, nowMs);
    // L1 infra/network/rate-limit & policy guard do not touch L2 capability circuit
    if (faultLayer === 'infra_transient' || faultLayer === 'policy_guard') {
      return current;
    }

    if (faultLayer === null) {
      // Success resets L2 circuit to CLOSED
      const closed: CapabilityCircuitState = {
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
    } else if (current.state === 'CLOSED' && nextFailures >= this.threshold) {
      nextState = 'OPEN';
      nextOpenedAt = nowMs;
      nextCooldown = this.baseCooldownMs;
    }

    const updated: CapabilityCircuitState = {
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

  listOpenOrHalfOpen(nowMs: number = Date.now()): CapabilityCircuitState[] {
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

  reset(subagentId?: string): void {
    if (!subagentId) {
      this.db.prepare('DELETE FROM circuit_states').run();
      return;
    }
    this.db.prepare('DELETE FROM circuit_states WHERE circuit_key LIKE ?').run(`${subagentId}|%`);
  }

  private save(rec: CapabilityCircuitState): void {
    this.db
      .prepare(
        `INSERT INTO circuit_states (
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
          updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        rec.circuitKey,
        rec.state,
        rec.consecutiveCapFailures,
        rec.openedAtMs,
        rec.cooldownMs,
        rec.halfOpenProbing ? 1 : 0,
        rec.lastErrorType ?? null,
        rec.updatedAtMs,
      );
  }
}
