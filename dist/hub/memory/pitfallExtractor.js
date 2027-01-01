"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.extractOrUpdatePitfall = extractOrUpdatePitfall;
exports.decayExpiredPitfalls = decayExpiredPitfalls;
exports.listActivePitfalls = listActivePitfalls;
/**
 * Layer 2 Procedural / Episodic Memory: Pitfall Rule Extractor.
 *
 * Only emits a concise constraint rule (<= 20 CJK chars / <= 60 ASCII chars)
 * when the same failure pattern occurs >= 2 times within 14 days.
 * Automatically decays stale pitfalls after 30 days or 10 clean successes.
 */
const node_crypto_1 = require("node:crypto");
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_RULE_CHARS = 36;
function clipRuleText(text) {
    const clean = text.replace(/\s+/g, ' ').trim();
    const chars = Array.from(clean);
    if (chars.length <= MAX_RULE_CHARS)
        return clean;
    return `${chars.slice(0, MAX_RULE_CHARS - 1).join('')}…`;
}
function derivePatternAndRule(run) {
    if (run.faultLayer !== 'capability_failure' || !run.errorType)
        return null;
    switch (run.errorType) {
        case 'context_overflow': {
            if (run.taskType === 'retrieval' || run.taskType === 'analysis') {
                const exp = Math.round(Math.max(2, run.expansionRatio));
                return {
                    patternKey: 'overflow:retrieval_expansion',
                    ruleText: clipRuleText(`检索膨胀约${exp}x，派发前需限定目录`),
                };
            }
            return {
                patternKey: 'overflow:input_scope',
                ruleText: clipRuleText('大范围多文件易爆上下文，需按模块拆分'),
            };
        }
        case 'tool_schema':
            return {
                patternKey: 'tool_schema:malformed',
                ruleText: clipRuleText('复杂工具参数易报错，宜派发单文件任务'),
            };
        case 'tool_loop':
            return {
                patternKey: 'tool_loop:repeated',
                ruleText: clipRuleText('大范围排查易重复读盘，请附行号锚点'),
            };
        case 'max_turns_exhausted':
            return {
                patternKey: 'max_turns:exhausted',
                ruleText: clipRuleText(`超${run.turnsUsed || 8}轮未交付，需缩小任务边界`),
            };
        case 'verify_failed':
            return {
                patternKey: 'verify:failed',
                ruleText: clipRuleText('改动易破坏单测，需附验收命令与小范围路径'),
            };
        case 'contract_violation':
            return {
                patternKey: 'contract:scope',
                ruleText: clipRuleText('易越界或零改动，需明确 allowedPaths'),
            };
        case 'empty_output':
            return {
                patternKey: 'output:empty',
                ruleText: clipRuleText('复杂指令易空回复，请精简单步目标'),
            };
        default:
            return null;
    }
}
function rowToPitfall(row) {
    return {
        pitfallId: String(row.pitfall_id),
        subagentId: String(row.subagent_id),
        taskType: String(row.task_type),
        errorType: String(row.error_type),
        patternKey: String(row.pattern_key),
        ruleText: String(row.rule_text),
        evidenceCount: Number(row.evidence_count) || 2,
        confidence: Number(row.confidence) || 0.7,
        source: String(row.source) || 'rule_template',
        status: String(row.status) || 'active',
        lastTriggeredAtMs: Number(row.last_triggered_at_ms) || 0,
        createdAtMs: Number(row.created_at_ms) || 0,
        updatedAtMs: Number(row.updated_at_ms) || 0,
    };
}
function extractOrUpdatePitfall(db, run, nowMs = Date.now()) {
    if (run.faultLayer !== 'capability_failure' || !run.errorType) {
        // On clean success, gently decay confidence of old active pitfalls for this (subagent, taskType)
        if (run.outcome === 'success') {
            db.prepare(`UPDATE subagent_pitfalls
         SET confidence = MAX(0.0, confidence - 0.04),
             status = CASE WHEN confidence - 0.04 < 0.35 THEN 'decayed' ELSE status END,
             updated_at_ms = ?
         WHERE subagent_id = ? AND (task_type = ? OR task_type = '*') AND status = 'active'`).run(nowMs, run.subagentId, run.taskType);
        }
        return null;
    }
    const derived = derivePatternAndRule(run);
    if (!derived)
        return null;
    const sinceMs = nowMs - FOURTEEN_DAYS_MS;
    const countRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM subagent_runs
       WHERE subagent_id = ? AND task_type = ? AND error_type = ? AND created_at_ms >= ?`)
        .get(run.subagentId, run.taskType, run.errorType, sinceMs);
    const occurrences = Number(countRow?.cnt) || 0;
    if (occurrences < 2)
        return null;
    const confidence = Math.min(0.98, 0.60 + Math.min(0.38, (occurrences - 1) * 0.12));
    const pitfallId = `pf-${(0, node_crypto_1.randomUUID)().slice(0, 8)}`;
    db.prepare(`INSERT INTO subagent_pitfalls (
      pitfall_id, subagent_id, task_type, error_type, pattern_key, rule_text,
      evidence_count, confidence, source, status, last_triggered_at_ms, created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'rule_template', 'active', ?, ?, ?)
    ON CONFLICT(subagent_id, task_type, pattern_key) DO UPDATE SET
      rule_text = excluded.rule_text,
      evidence_count = excluded.evidence_count,
      confidence = excluded.confidence,
      status = 'active',
      last_triggered_at_ms = excluded.last_triggered_at_ms,
      updated_at_ms = excluded.updated_at_ms`).run(pitfallId, run.subagentId, run.taskType, run.errorType, derived.patternKey, derived.ruleText, occurrences, Math.round(confidence * 1000) / 1000, nowMs, nowMs, nowMs);
    const saved = db
        .prepare('SELECT * FROM subagent_pitfalls WHERE subagent_id = ? AND task_type = ? AND pattern_key = ?')
        .get(run.subagentId, run.taskType, derived.patternKey);
    return saved ? rowToPitfall(saved) : null;
}
function decayExpiredPitfalls(db, nowMs = Date.now()) {
    const cutoff = nowMs - THIRTY_DAYS_MS;
    const res = db
        .prepare(`UPDATE subagent_pitfalls
       SET status = 'decayed', updated_at_ms = ?
       WHERE status = 'active' AND last_triggered_at_ms < ?`)
        .run(nowMs, cutoff);
    return Number(res.changes) || 0;
}
function listActivePitfalls(db, subagentId, minConfidence = 0.6) {
    if (subagentId) {
        const rows = db
            .prepare(`SELECT * FROM subagent_pitfalls
         WHERE status = 'active' AND subagent_id = ? AND confidence >= ?
         ORDER BY confidence DESC, last_triggered_at_ms DESC LIMIT 3`)
            .all(subagentId, minConfidence);
        return rows.map(rowToPitfall);
    }
    const rows = db
        .prepare(`SELECT * FROM subagent_pitfalls
       WHERE status = 'active' AND confidence >= ?
       ORDER BY confidence DESC, last_triggered_at_ms DESC LIMIT 20`)
        .all(minConfidence);
    return rows.map(rowToPitfall);
}
//# sourceMappingURL=pitfallExtractor.js.map