"use strict";
/**
 * Track 4C (Agent 3) — dynamic free-model sync & smart whitelist curator.
 *
 * A pure, dependency-free curator that turns a raw provider model list into a
 * safe, ranked subagent whitelist:
 *   - hard-drops non-text / non-tool models (TTS, image, embeddings, guards, ...);
 *   - enforces free-only pools (`openrouter_free` / `*_free` / `freeOnly`) by
 *     keeping only models proven free (`is_free`, `:free` suffix, or zero price);
 *   - drops models below `minContextWindow` or with `reachable === false`
 *     (unknown context windows pass through but are down-weighted);
 *   - demotes `supportsTools === false` models to read-only candidates so they
 *     never enter the default write-task whitelist;
 *   - ranks the survivors by code/reasoning family strength, context window and
 *     probe latency, capping the recommendation list at `maxRecommended`.
 *
 * Constraints: Node/TS only, no I/O, no new dependencies, deterministic output.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.EXCLUSION_REASON = exports.CURATOR_WEIGHTS = exports.DEFAULT_MAX_RECOMMENDED = exports.DEFAULT_MIN_CONTEXT_WINDOW = void 0;
exports.isFreePoolProvider = isFreePoolProvider;
exports.scoreCuratedModel = scoreCuratedModel;
exports.curateSubagentModels = curateSubagentModels;
// ───────────────────────────── Defaults & weights ─────────────────────────────
/** Models with a known context window below this are dropped (default 16k). */
exports.DEFAULT_MIN_CONTEXT_WINDOW = 16384;
/** Maximum number of models returned in `recommended` by default. */
exports.DEFAULT_MAX_RECOMMENDED = 8;
/** Scoring weights for the quality/latency ranking (exported for transparency). */
exports.CURATOR_WEIGHTS = {
    codeFamily: 30,
    reasoningFamily: 25,
    freeBonus: 3,
    unknownContextPenalty: -12,
};
const CONTEXT_TIERS = [
    { min: 131072, score: 20, tag: '128k' },
    { min: 65536, score: 15, tag: '64k' },
    { min: 32768, score: 10, tag: '32k' },
    { min: 16384, score: 5, tag: '16k' },
];
const LATENCY_TIERS = [
    { max: 500, score: 15, tag: 'fast' },
    { max: 1500, score: 10, tag: 'normal' },
    { max: 4000, score: 5, tag: 'moderate' },
];
// ───────────────────────────── Exclusion reasons ─────────────────────────────
exports.EXCLUSION_REASON = {
    invalidId: 'invalid_model_id',
    nonText: 'non_text_or_non_tool_model',
    notFree: 'not_free_in_free_pool',
    unreachable: 'probe_unreachable',
    contextTooSmall: 'context_window_below_min',
};
// ───────────────────────────── Matching patterns ─────────────────────────────
/**
 * Non-text / non-tool model ids that must never be dispatched as subagents
 * (speech, image, embeddings, safety guards, moderation, audio/video, robotics).
 */
const NON_TEXT_MODEL_RE = /(?:^|[-_/.])(tts|text[-_]?to[-_]?speech|speech|voice|audio|music|whisper|transcribe|transcription|image|imagen|img|imagegen|dall[-_]?e|stable[-_]?diffusion|sd3|sdxl|flux|midjourney|embedding|embed|guard|llama[-_]?guard|prompt[-_]?guard|safeguard|moderation|robotics|computer[-_]?use|video|veo|lyria|sora|rerank)(?:[-_/.]|$)/i;
/** Code-oriented model families that make strong write-task subagents. */
const CODE_FAMILY_RE = /(coder|codestral|codellama|starcoder|magicoder|codegemma|codeqwen|codegen|granite[-_]?code|devstral|qwen[\d.]*[-_]?coder|deepseek[-_]?coder|kimi[-_]?k2|glm[-_]?4\.[56]|gpt[-_]?5|gpt[-_]?oss|claude[-_]?[34]|sonnet|opus)/i;
/** Reasoning-oriented model families that excel at planning / analysis. */
const REASONING_FAMILY_RE = /(reasoner|reasoning|deepseek[-_]?r1|(?:^|[-_/])r1(?:[-_/]|$)|qwq|(?:^|[-_/])o1(?:[-_/]|$)|o3[-_]|o4[-_]?mini|(?:^|[-_/])thinking(?:[-_/]|$)|[-_]think)/i;
// ───────────────────────────── Small helpers ─────────────────────────────
function readNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function firstNumber(...values) {
    for (const value of values) {
        const n = readNumber(value);
        if (n !== undefined)
            return n;
    }
    return undefined;
}
function normalizePositiveInt(value, fallback) {
    const n = readNumber(value);
    return n !== undefined && n > 0 ? Math.floor(n) : fallback;
}
function normalizeNonNegativeInt(value, fallback) {
    const n = readNumber(value);
    return n !== undefined && n >= 0 ? Math.floor(n) : fallback;
}
function round2(value) {
    return Math.round(value * 100) / 100;
}
/** True when `providerId` looks like a free pool (`openrouter_free`, `groq_free`, `free`). */
function isFreePoolProvider(providerId) {
    const id = String(providerId ?? '').trim().toLowerCase();
    if (!id)
        return false;
    return /(?:^|[_-])free(?:$|[_-])/.test(id);
}
/** A model is free when flagged free, `:free`-suffixed, or explicitly zero-priced. */
function isFreeModel(model, id) {
    const priceIn = firstNumber(model.price_per_1m_in, model.price_in);
    const priceOut = firstNumber(model.price_per_1m_out, model.price_out);
    const hasNonZeroPrice = (priceIn !== undefined && priceIn > 0) || (priceOut !== undefined && priceOut > 0);
    if (hasNonZeroPrice)
        return false;
    if (model.is_free === true || model.isFree === true)
        return true;
    if (id.toLowerCase().endsWith(':free'))
        return true;
    return priceIn === 0 && priceOut === 0;
}
function knownContextWindow(model) {
    const n = firstNumber(model.context_window, model.contextWindow);
    return n !== undefined && n > 0 ? n : null;
}
function resolveSupportsTools(model, probe) {
    if (probe && typeof probe.supportsTools === 'boolean')
        return probe.supportsTools;
    if (typeof model.supportsTools === 'boolean')
        return model.supportsTools;
    return true;
}
function readLatency(probe) {
    const n = readNumber(probe?.latencyMs);
    return n !== undefined && n >= 0 ? n : null;
}
function buildProbeIndex(probeResults) {
    const index = new Map();
    if (!Array.isArray(probeResults))
        return index;
    for (const probe of probeResults) {
        if (!probe || typeof probe !== 'object')
            continue;
        const key = String(probe.modelId ?? probe.id ?? '')
            .trim()
            .toLowerCase();
        if (!key || index.has(key))
            continue;
        index.set(key, probe);
    }
    return index;
}
/** Score a passing model: code/reasoning family + context window + probe latency. */
function scoreCuratedModel(input) {
    const reasons = [];
    let score = 0;
    if (CODE_FAMILY_RE.test(input.id)) {
        score += exports.CURATOR_WEIGHTS.codeFamily;
        reasons.push('code_family');
    }
    if (REASONING_FAMILY_RE.test(input.id)) {
        score += exports.CURATOR_WEIGHTS.reasoningFamily;
        reasons.push('reasoning_family');
    }
    const window = input.contextWindow;
    if (window === null) {
        score += exports.CURATOR_WEIGHTS.unknownContextPenalty;
        reasons.push('unknown_context');
    }
    else {
        const tier = CONTEXT_TIERS.find((entry) => window >= entry.min);
        if (tier) {
            score += tier.score;
            reasons.push(`context_${tier.tag}`);
        }
    }
    const latency = input.latencyMs;
    if (latency !== null) {
        const tier = LATENCY_TIERS.find((entry) => latency <= entry.max);
        if (tier) {
            score += tier.score;
            reasons.push(`latency_${tier.tag}`);
        }
    }
    if (input.isFree) {
        score += exports.CURATOR_WEIGHTS.freeBonus;
        reasons.push('free');
    }
    return { score: round2(score), reasons };
}
// ───────────────────────────── Main entry point ─────────────────────────────
/**
 * Filter + rank a provider's models into a safe subagent whitelist.
 *
 * Never throws: malformed input yields empty result sets. Output ordering is
 * deterministic (score desc, then id asc) so callers can diff/audit safely.
 */
function curateSubagentModels(input) {
    const providerId = String(input?.providerId ?? '').trim();
    const models = Array.isArray(input?.models) ? input.models : [];
    const freeRequired = input?.freeOnly === true || isFreePoolProvider(providerId);
    const minContextWindow = normalizePositiveInt(input?.minContextWindow, exports.DEFAULT_MIN_CONTEXT_WINDOW);
    const maxRecommended = normalizeNonNegativeInt(input?.maxRecommended, exports.DEFAULT_MAX_RECOMMENDED);
    const probeIndex = buildProbeIndex(input?.probeResults);
    const recommended = [];
    const readOnlyCandidates = [];
    const excluded = [];
    const seen = new Set();
    for (const model of models) {
        const id = String(model?.id ?? '').trim();
        if (!id) {
            excluded.push({ id: '', reason: exports.EXCLUSION_REASON.invalidId });
            continue;
        }
        if (seen.has(id))
            continue;
        seen.add(id);
        if (NON_TEXT_MODEL_RE.test(id)) {
            excluded.push({ id, reason: exports.EXCLUSION_REASON.nonText });
            continue;
        }
        const isFree = isFreeModel(model, id);
        if (freeRequired && !isFree) {
            excluded.push({ id, reason: exports.EXCLUSION_REASON.notFree });
            continue;
        }
        const probe = probeIndex.get(id.toLowerCase());
        if (probe && probe.reachable === false) {
            excluded.push({ id, reason: exports.EXCLUSION_REASON.unreachable });
            continue;
        }
        const contextWindow = knownContextWindow(model);
        if (contextWindow !== null && contextWindow < minContextWindow) {
            excluded.push({ id, reason: exports.EXCLUSION_REASON.contextTooSmall });
            continue;
        }
        const supportsTools = resolveSupportsTools(model, probe);
        const latencyMs = readLatency(probe);
        const { score, reasons } = scoreCuratedModel({ id, isFree, contextWindow, latencyMs });
        const entry = {
            id,
            providerId,
            isFree,
            supportsTools,
            readOnlyOnly: supportsTools === false,
            contextWindow,
            latencyMs,
            score,
            reasons,
        };
        if (entry.readOnlyOnly)
            readOnlyCandidates.push(entry);
        else
            recommended.push(entry);
    }
    const byScore = (a, b) => {
        if (b.score !== a.score)
            return b.score - a.score;
        if (a.id === b.id)
            return 0;
        return a.id < b.id ? -1 : 1;
    };
    recommended.sort(byScore);
    readOnlyCandidates.sort(byScore);
    return {
        recommended: recommended.slice(0, maxRecommended),
        readOnlyCandidates,
        excluded,
    };
}
//# sourceMappingURL=freeModelCurator.js.map