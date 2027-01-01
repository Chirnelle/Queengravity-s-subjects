"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.FAST_RECOVER_EMA_ALPHA = exports.DEFAULT_EMA_ALPHA = exports.COLD_START_TOOL_ERROR_PRIOR = exports.COLD_START_LATENCY_MS_PRIOR = exports.COLD_START_ERROR_RATE_PRIOR = exports.COLD_START_QUALITY_PRIOR = void 0;
exports.computeConfigFingerprint = computeConfigFingerprint;
exports.createDefaultProfile = createDefaultProfile;
exports.loadProfile = loadProfile;
exports.listAllProfiles = listAllProfiles;
exports.getTotalSamplesForTask = getTotalSamplesForTask;
exports.updateProfileEma = updateProfileEma;
exports.applyDelayedQualityDelta = applyDelayedQualityDelta;
/**
 * Layer 1 Numeric Memory: per-(subagent_id, task_type) EMA profile updater.
 *
 * Features:
 *  - Bayesian cold-start smoothing (prevents a single early outlier from locking out a node)
 *  - Config-fingerprint change detection (model/prompt upgrade triggers soft reset & alpha_fast = 0.45)
 *  - Asymmetric high-watermark expansion tracking (fast rise on spikes, slow decay)
 *  - Strict isolation: infra_transient runs NEVER update Q / R EMA
 */
const node_crypto_1 = require("node:crypto");
const contextBudgetGuard_1 = require("./contextBudgetGuard");
exports.COLD_START_QUALITY_PRIOR = 0.75;
exports.COLD_START_ERROR_RATE_PRIOR = 0.10;
exports.COLD_START_LATENCY_MS_PRIOR = 15000;
exports.COLD_START_TOOL_ERROR_PRIOR = 0.05;
exports.DEFAULT_EMA_ALPHA = 0.25;
exports.FAST_RECOVER_EMA_ALPHA = 0.45;
function computeConfigFingerprint(parts) {
    const raw = [
        parts.providerId,
        parts.modelId,
        parts.thinkingLevel ?? '',
        parts.baseUrl ?? '',
        parts.promptVersion ?? 'v1',
    ].join('|');
    return (0, node_crypto_1.createHash)('sha256').update(raw).digest('hex').slice(0, 12);
}
function createDefaultProfile(subagentId, taskType, providerId, modelId, configFingerprint = 'default', nowMs = Date.now()) {
    const expPrior = contextBudgetGuard_1.DEFAULT_EXPANSION_PRIOR_BY_TASK[taskType] ?? 6.0;
    return {
        subagentId,
        taskType,
        providerId,
        modelId,
        configFingerprint,
        sampleCount: 0,
        successCount: 0,
        capFailureCount: 0,
        overflowCount: 0,
        qualityEma: exports.COLD_START_QUALITY_PRIOR,
        capErrorRateEma: exports.COLD_START_ERROR_RATE_PRIOR,
        expansionEma: expPrior,
        expansionP90Est: expPrior * 1.25,
        latencyMsEma: exports.COLD_START_LATENCY_MS_PRIOR,
        costUsdEma: 0,
        toolErrorRateEma: exports.COLD_START_TOOL_ERROR_PRIOR,
        lastRunAtMs: 0,
        updatedAtMs: nowMs,
    };
}
function rowToProfile(row) {
    return {
        subagentId: String(row.subagent_id),
        taskType: String(row.task_type),
        providerId: String(row.provider_id),
        modelId: String(row.model_id),
        configFingerprint: String(row.config_fingerprint),
        sampleCount: Number(row.sample_count) || 0,
        successCount: Number(row.success_count) || 0,
        capFailureCount: Number(row.cap_failure_count) || 0,
        overflowCount: Number(row.overflow_count) || 0,
        qualityEma: Number(row.quality_ema) ?? exports.COLD_START_QUALITY_PRIOR,
        capErrorRateEma: Number(row.cap_error_rate_ema) ?? exports.COLD_START_ERROR_RATE_PRIOR,
        expansionEma: Number(row.expansion_ema) || 6.0,
        expansionP90Est: Number(row.expansion_p90_est) || 8.0,
        latencyMsEma: Number(row.latency_ms_ema) || exports.COLD_START_LATENCY_MS_PRIOR,
        costUsdEma: Number(row.cost_usd_ema) || 0,
        toolErrorRateEma: Number(row.tool_error_rate_ema) ?? exports.COLD_START_TOOL_ERROR_PRIOR,
        lastRunAtMs: Number(row.last_run_at_ms) || 0,
        updatedAtMs: Number(row.updated_at_ms) || 0,
    };
}
function loadProfile(db, subagentId, taskType) {
    const row = db
        .prepare('SELECT * FROM subagent_profiles WHERE subagent_id = ? AND task_type = ?')
        .get(subagentId, taskType);
    return row ? rowToProfile(row) : null;
}
function listAllProfiles(db) {
    const rows = db
        .prepare('SELECT * FROM subagent_profiles ORDER BY updated_at_ms DESC')
        .all();
    return rows.map(rowToProfile);
}
function getTotalSamplesForTask(db, taskType) {
    const row = db
        .prepare('SELECT COALESCE(SUM(sample_count), 0) AS total FROM subagent_profiles WHERE task_type = ?')
        .get(taskType);
    return Number(row?.total) || 0;
}
function updateProfileEma(db, run, configFingerprint, baseAlpha = exports.DEFAULT_EMA_ALPHA) {
    // Never pollute long-term capability profiles with transient infra or policy guard events
    if (run.faultLayer === 'infra_transient' || run.faultLayer === 'policy_guard') {
        return loadProfile(db, run.subagentId, run.taskType);
    }
    const nowMs = run.createdAtMs || Date.now();
    const existing = loadProfile(db, run.subagentId, run.taskType);
    const prev = existing ??
        createDefaultProfile(run.subagentId, run.taskType, run.providerId, run.modelId, configFingerprint, nowMs);
    // Detect model / prompt / thinking config change -> soft decay reset for fast wash-out
    const configChanged = Boolean(existing && existing.configFingerprint !== configFingerprint);
    const effectiveSampleCount = configChanged ? Math.min(prev.sampleCount, 2) : prev.sampleCount;
    const alpha = configChanged || effectiveSampleCount < 5
        ? Math.max(baseAlpha, exports.FAST_RECOVER_EMA_ALPHA)
        : baseAlpha;
    // Cold-start Bayesian damping for the first 3 samples so a single bad run doesn't crater Q to 0
    const effectiveAlpha = !configChanged && effectiveSampleCount < 3
        ? Math.min(alpha, 1 / (effectiveSampleCount + 2.5))
        : alpha;
    const isCapFail = run.faultLayer === 'capability_failure';
    const isOverflow = run.errorType === 'context_overflow' || run.outcome === 'overflow';
    const qSample = run.qualityScore !== null ? run.qualityScore : isCapFail ? 0.1 : 0.8;
    const nextQuality = effectiveAlpha * qSample + (1 - effectiveAlpha) * prev.qualityEma;
    const nextErrRate = effectiveAlpha * (isCapFail ? 1 : 0) + (1 - effectiveAlpha) * prev.capErrorRateEma;
    // Expansion ratio tracking (boosted aggressively on context overflow)
    let actualExp = Math.max(1.0, run.expansionRatio || 1.0);
    if (isOverflow && run.contextLimit > 0 && run.inputTokens > 0) {
        actualExp = Math.max(actualExp, (1.25 * run.contextLimit) / Math.max(1, run.inputTokens));
    }
    const nextExpEma = Math.max(1.0, Math.min(40.0, effectiveAlpha * actualExp + (1 - effectiveAlpha) * prev.expansionEma));
    const p90Alpha = actualExp > prev.expansionP90Est ? 0.35 : 0.10;
    const nextExpP90 = Math.max(nextExpEma, Math.min(50.0, p90Alpha * actualExp + (1 - p90Alpha) * prev.expansionP90Est));
    const nextLatency = run.latencyMs > 0
        ? baseAlpha * run.latencyMs + (1 - baseAlpha) * prev.latencyMsEma
        : prev.latencyMsEma;
    const nextCost = run.estimatedCostUsd >= 0
        ? baseAlpha * run.estimatedCostUsd + (1 - baseAlpha) * prev.costUsdEma
        : prev.costUsdEma;
    const toolErrSample = run.toolCalls > 0 ? run.toolErrorCount / run.toolCalls : 0;
    const nextToolErr = baseAlpha * toolErrSample + (1 - baseAlpha) * prev.toolErrorRateEma;
    const next = {
        subagentId: run.subagentId,
        taskType: run.taskType,
        providerId: run.providerId,
        modelId: run.modelId,
        configFingerprint,
        sampleCount: effectiveSampleCount + 1,
        successCount: prev.successCount + (isCapFail ? 0 : 1),
        capFailureCount: prev.capFailureCount + (isCapFail ? 1 : 0),
        overflowCount: prev.overflowCount + (isOverflow ? 1 : 0),
        qualityEma: Math.round(nextQuality * 10000) / 10000,
        capErrorRateEma: Math.round(nextErrRate * 10000) / 10000,
        expansionEma: Math.round(nextExpEma * 1000) / 1000,
        expansionP90Est: Math.round(nextExpP90 * 1000) / 1000,
        latencyMsEma: Math.round(nextLatency),
        costUsdEma: Math.round(nextCost * 1000000) / 1000000,
        toolErrorRateEma: Math.round(nextToolErr * 10000) / 10000,
        lastRunAtMs: nowMs,
        updatedAtMs: nowMs,
    };
    db.prepare(`INSERT INTO subagent_profiles (
      subagent_id, task_type, provider_id, model_id, config_fingerprint,
      sample_count, success_count, cap_failure_count, overflow_count,
      quality_ema, cap_error_rate_ema, expansion_ema, expansion_p90_est,
      latency_ms_ema, cost_usd_ema, tool_error_rate_ema, last_run_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(subagent_id, task_type) DO UPDATE SET
      provider_id = excluded.provider_id,
      model_id = excluded.model_id,
      config_fingerprint = excluded.config_fingerprint,
      sample_count = excluded.sample_count,
      success_count = excluded.success_count,
      cap_failure_count = excluded.cap_failure_count,
      overflow_count = excluded.overflow_count,
      quality_ema = excluded.quality_ema,
      cap_error_rate_ema = excluded.cap_error_rate_ema,
      expansion_ema = excluded.expansion_ema,
      expansion_p90_est = excluded.expansion_p90_est,
      latency_ms_ema = excluded.latency_ms_ema,
      cost_usd_ema = excluded.cost_usd_ema,
      tool_error_rate_ema = excluded.tool_error_rate_ema,
      last_run_at_ms = excluded.last_run_at_ms,
      updated_at_ms = excluded.updated_at_ms`).run(next.subagentId, next.taskType, next.providerId, next.modelId, next.configFingerprint, next.sampleCount, next.successCount, next.capFailureCount, next.overflowCount, next.qualityEma, next.capErrorRateEma, next.expansionEma, next.expansionP90Est, next.latencyMsEma, next.costUsdEma, next.toolErrorRateEma, next.lastRunAtMs, next.updatedAtMs);
    return next;
}
/** Apply a delayed delta (e.g. -0.25 rework penalty or +0.15 retrieval citation boost) to quality_ema. */
function applyDelayedQualityDelta(db, subagentId, taskType, delta, alpha = exports.DEFAULT_EMA_ALPHA, nowMs = Date.now()) {
    const prev = loadProfile(db, subagentId, taskType);
    if (!prev)
        return;
    const nextQ = Math.max(0, Math.min(1, prev.qualityEma + alpha * delta));
    db.prepare('UPDATE subagent_profiles SET quality_ema = ?, updated_at_ms = ? WHERE subagent_id = ? AND task_type = ?').run(Math.round(nextQ * 10000) / 10000, nowMs, subagentId, taskType);
}
//# sourceMappingURL=profileUpdater.js.map