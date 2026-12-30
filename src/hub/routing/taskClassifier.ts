/**
 * Phase 2 Track 2A — task complexity / type layered router.
 *
 * Pure rule engine: zero I/O, zero new dependencies, no hub imports. Callers
 * hand in a prompt (plus optional context/limits) and receive a coarse routing
 * profile that decides whether a free/cheap tier is enough or a workhorse model
 * is required, plus a model-fit score used to rank candidates.
 */

export type TaskType = 'read_summarize' | 'coding' | 'debug_refactor' | 'reasoning' | 'web_research' | 'general';

export type TaskComplexity = 'light' | 'medium' | 'heavy';

export type TaskRecommendedStrategy = 'free_only' | 'free_first' | 'cheap_workhorse';

export interface TaskProfileInput {
  prompt: string;
  context?: string;
  readOnly?: boolean;
  allowedPaths?: string[];
  webAccess?: boolean;
  estimatedTokens?: number;
  toolName?: string;
}

export interface TaskProfile {
  taskType: TaskType;
  complexity: TaskComplexity;
  recommendedStrategy: TaskRecommendedStrategy;
  preferFastModel: boolean;
  /** Prompt + context size in tokens (caller-supplied estimate wins). */
  estimatedTokens: number;
  /** Context window the selected model must hold without truncation. */
  requiredContextWindowTokens: number;
  readOnly: boolean;
  webAccess: boolean;
  /** Rule hits in evaluation order; useful for diagnostics and assertions. */
  reasons: string[];
}

// ───────────────────────────── keyword rule tables ─────────────────────────────

const CODE_CHANGE_PATTERNS: readonly RegExp[] = [
  /\b(?:implement|build|create|add|write|wire|scaffold|generate)\b/,
  /\b(?:feature|endpoint|component|module|route|handler|migration|schema|interface)\b/,
  /实现|开发|编写|新增|添加|创建|接入|搭建|生成|写一个|加一个/,
  /接口|组件|模块|路由|功能|脚本/,
];

const DEBUG_PATTERNS: readonly RegExp[] = [
  /\b(?:bug|fix|broken|crash(?:es|ed|ing)?|error|exception|stack ?trace|traceback|failing|failure|regression|debug)\b/,
  /\b(?:refactor|rename|clean ?up|simplify|dedupe|optimi[sz]e)\b/,
  /修复|报错|错误|崩溃|异常|调试|排查|定位|重构|重命名|清理|优化/,
];

const READ_SUMMARIZE_PATTERNS: readonly RegExp[] = [
  /\b(?:summar|summary|explain|describe|overview|walk me through|analy[sz]e|review|read|inspect|understand)\b/,
  /\b(?:what does|what is|how does)\b/,
  /总结|摘要|概述|解释|说明|分析|梳理|阅读|看一下|通读|概览|什么意思/,
];

const REASONING_PATTERNS: readonly RegExp[] = [
  /\b(?:why|design|architecture|trade-?offs?|pros and cons|compare|evaluate|decide|strategy|approach|reasoning|prove|derive)\b/,
  /为什么|设计|架构|权衡|取舍|方案|比较|评估|规划|推理|思路|选型|论证/,
];

const WEB_PATTERNS: readonly RegExp[] = [
  /\b(?:search|browse|scrape|fetch|look ?up|research|latest|newest|news|release notes?|changelog|website|url|https?)\b/,
  /最新|新闻|搜索|查找|联网|网页|官网|调研|网址/,
];

/** Patterns that imply the task genuinely needs live web data. */
const STRONG_WEB_PATTERNS: readonly RegExp[] = [
  /\b(?:search|browse|scrape|fetch|look ?up|research|latest|newest|news|changelog|https?:\/\/)\b/,
  /最新|新闻|搜索|联网|网页|官网|调研/,
];

const HEAVY_PATTERNS: readonly RegExp[] = [
  /\b(?:architecture|migration|end-to-end|e2e|multi-?file|entire|whole codebase|full rewrite|overhaul|redesign)\b/,
  /全量|整体|架构|迁移|端到端|多文件|整个|全仓库|全面重构/,
];

const READ_ONLY_TOOL_PATTERN =
  /(?:^|[_\s-])(?:read|view|open|grep|glob|ls|list|search_files|codebase_search|fetch_file)(?:$|[_\s-])/;
const WEB_TOOL_PATTERN =
  /(?:^|[_\s-])(?:web_search|web_fetch|web_research|browse|http_get|fetch_url|search_web)(?:$|[_\s-])/;

// ───────────────────────────────── helpers ─────────────────────────────────────

function countHits(text: string, patterns: readonly RegExp[]): number {
  let hits = 0;
  for (const pattern of patterns) {
    if (pattern.test(text)) hits += 1;
  }
  return hits;
}

/** Rough token estimate: CJK chars count as 1, latin text ~4 chars per token. */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let total = 0;
  let cjk = 0;
  for (const char of text) {
    total += 1;
    const code = char.codePointAt(0) || 0;
    if (code >= 0x2e80) cjk += 1;
  }
  const latin = total - cjk;
  return cjk + Math.ceil(latin / 4);
}

function countListSteps(text: string): number {
  const matches = text.match(/(?:^|\n)\s*(?:\d+[.)]|[-*+])\s+/g);
  return matches ? matches.length : 0;
}

function resolveTokens(input: TaskProfileInput, combinedText: string): number {
  const declared = input.estimatedTokens;
  if (typeof declared === 'number' && Number.isFinite(declared) && declared > 0) {
    return Math.ceil(declared);
  }
  return estimateTextTokens(combinedText);
}

function resolveTaskType(input: { text: string; toolName: string; readOnly: boolean; webAccess: boolean }): {
  taskType: TaskType;
  reasons: string[];
} {
  const codeHits = countHits(input.text, CODE_CHANGE_PATTERNS);
  const debugHits = countHits(input.text, DEBUG_PATTERNS);
  const readHits = countHits(input.text, READ_SUMMARIZE_PATTERNS);
  const reasonHits = countHits(input.text, REASONING_PATTERNS);
  const webHits = countHits(input.text, WEB_PATTERNS);
  const strongWebHits = countHits(input.text, STRONG_WEB_PATTERNS);
  const webTool = WEB_TOOL_PATTERN.test(input.toolName);
  const readOnlyTool = READ_ONLY_TOOL_PATTERN.test(input.toolName);

  const reasons: string[] = [];
  if (codeHits) reasons.push(`code_hits=${codeHits}`);
  if (debugHits) reasons.push(`debug_hits=${debugHits}`);
  if (readHits) reasons.push(`read_hits=${readHits}`);
  if (reasonHits) reasons.push(`reason_hits=${reasonHits}`);
  if (webHits) reasons.push(`web_hits=${webHits}`);

  const wantsWeb = webTool || ((input.webAccess || strongWebHits > 0) && webHits > 0);
  if (wantsWeb) {
    reasons.push(webTool ? 'web_tool' : 'web_intent');
    return { taskType: 'web_research', reasons };
  }
  if (debugHits > 0) {
    reasons.push('debug_keywords');
    return { taskType: 'debug_refactor', reasons };
  }
  if (codeHits >= 2 || (codeHits >= 1 && !input.readOnly)) {
    reasons.push('code_change_intent');
    return { taskType: 'coding', reasons };
  }
  if (reasonHits > 0 && reasonHits >= readHits) {
    reasons.push('reasoning_keywords');
    return { taskType: 'reasoning', reasons };
  }
  if (input.readOnly || readOnlyTool || readHits > 0) {
    reasons.push(input.readOnly || readOnlyTool ? 'read_only_scope' : 'read_keywords');
    return { taskType: 'read_summarize', reasons };
  }
  reasons.push('no_signal');
  return { taskType: 'general', reasons };
}

function computeComplexity(input: { text: string; contextText: string; tokens: number; paths: number }): {
  complexity: TaskComplexity;
  weight: number;
  reasons: string[];
} {
  const reasons: string[] = [];
  let weight = 0;

  if (input.tokens >= 60000) {
    weight += 4;
    reasons.push('tokens>=60k');
  } else if (input.tokens >= 24000) {
    weight += 3;
    reasons.push('tokens>=24k');
  } else if (input.tokens >= 8000) {
    weight += 2;
    reasons.push('tokens>=8k');
  } else if (input.tokens >= 3000) {
    weight += 1;
    reasons.push('tokens>=3k');
  } else {
    reasons.push('tokens<3k');
  }

  if (input.paths >= 10) {
    weight += 2;
    reasons.push('paths>=10');
  } else if (input.paths >= 4) {
    weight += 1;
    reasons.push('paths>=4');
  }

  if (estimateTextTokens(input.contextText) >= 12000) {
    weight += 1;
    reasons.push('context>=12k');
  }

  const steps = countListSteps(input.text);
  if (steps >= 8) {
    weight += 2;
    reasons.push('steps>=8');
  } else if (steps >= 4) {
    weight += 1;
    reasons.push('steps>=4');
  }

  const heavyHits = countHits(input.text, HEAVY_PATTERNS);
  if (heavyHits >= 2) {
    weight += 3;
    reasons.push('heavy_scope>=2');
  } else if (heavyHits === 1) {
    weight += 2;
    reasons.push('heavy_scope');
  }

  const complexity: TaskComplexity = weight <= 1 ? 'light' : weight <= 3 ? 'medium' : 'heavy';
  reasons.push(`weight=${weight}`);
  return { complexity, weight, reasons };
}

function pickStrategy(taskType: TaskType, complexity: TaskComplexity, readOnly: boolean): TaskRecommendedStrategy {
  if (complexity === 'heavy') return 'cheap_workhorse';
  if (complexity === 'medium') return 'free_first';
  if ((taskType === 'coding' || taskType === 'debug_refactor') && !readOnly) return 'free_first';
  return 'free_only';
}

/**
 * Classify a task into a coarse routing profile using deterministic rules only.
 * Unknown / empty prompts degrade to `general` + `light` + `free_only`.
 */
export function classifyTaskProfile(input: TaskProfileInput): TaskProfile {
  const safe = input && typeof input === 'object' ? input : ({} as TaskProfileInput);
  const prompt = typeof safe.prompt === 'string' ? safe.prompt : '';
  const context = typeof safe.context === 'string' ? safe.context : '';
  const toolName = typeof safe.toolName === 'string' ? safe.toolName.toLowerCase() : '';
  const readOnly = safe.readOnly === true;
  const webAccess = safe.webAccess === true;
  const allowedPaths = Array.isArray(safe.allowedPaths) ? safe.allowedPaths.filter((p) => typeof p === 'string') : [];
  const text = `${prompt}\n${context}`.toLowerCase();

  const tokens = resolveTokens(safe, `${prompt}\n${context}`);
  const typeInfo = resolveTaskType({ text, toolName, readOnly, webAccess });
  const complexityInfo = computeComplexity({ text, contextText: context, tokens, paths: allowedPaths.length });
  const recommendedStrategy = pickStrategy(typeInfo.taskType, complexityInfo.complexity, readOnly);
  const preferFastModel = complexityInfo.complexity === 'light' && typeInfo.taskType !== 'reasoning';

  return {
    taskType: typeInfo.taskType,
    complexity: complexityInfo.complexity,
    recommendedStrategy,
    preferFastModel,
    estimatedTokens: tokens,
    requiredContextWindowTokens: Math.max(tokens, 1),
    readOnly,
    webAccess,
    reasons: [...typeInfo.reasons, ...complexityInfo.reasons],
  };
}

// ──────────────────────────── model fit scoring ────────────────────────────────

interface ModelTraits {
  coder: boolean;
  fast: boolean;
  deepseek: boolean;
  sonnet: boolean;
  opus: boolean;
  pro: boolean;
  reasoning: boolean;
}

function detectTraits(modelId: string): ModelTraits {
  return {
    coder: /coder|codestral|starcoder|codex|devstral|code-llama/.test(modelId),
    fast: /flash|mini|nano|lite|haiku|small|turbo|instant|\bair\b/.test(modelId),
    deepseek: /deepseek/.test(modelId),
    sonnet: /sonnet/.test(modelId),
    opus: /opus/.test(modelId),
    pro: /(?:^|[-_/])pro(?:$|[-_/])|(?:^|[-_/])plus(?:$|[-_/])|ultra|max|large/.test(modelId),
    reasoning: /(?:^|[-_/])o[134](?:$|[-_/])|reason|thinking|qwq|deepseek-r|\br1\b/.test(modelId),
  };
}

function baseAffinity(taskType: TaskType, traits: ModelTraits): number {
  switch (taskType) {
    case 'coding':
      if (traits.coder) return 0.97;
      if (traits.opus) return 0.92;
      if (traits.sonnet) return 0.9;
      if (traits.reasoning) return 0.88;
      if (traits.deepseek) return 0.85;
      if (traits.pro) return 0.85;
      if (traits.fast) return 0.55;
      return 0.68;
    case 'debug_refactor':
      if (traits.opus) return 0.94;
      if (traits.coder) return 0.93;
      if (traits.sonnet) return 0.92;
      if (traits.reasoning) return 0.88;
      if (traits.deepseek) return 0.86;
      if (traits.pro) return 0.85;
      if (traits.fast) return 0.55;
      return 0.68;
    case 'reasoning':
      if (traits.reasoning) return 0.95;
      if (traits.opus) return 0.93;
      if (traits.sonnet) return 0.86;
      if (traits.pro) return 0.85;
      if (traits.deepseek) return 0.82;
      if (traits.coder) return 0.74;
      if (traits.fast) return 0.5;
      return 0.68;
    case 'read_summarize':
      if (traits.fast) return 0.92;
      if (traits.deepseek) return 0.78;
      if (traits.pro) return 0.72;
      if (traits.sonnet) return 0.66;
      if (traits.coder) return 0.62;
      if (traits.opus) return 0.56;
      return 0.7;
    case 'web_research':
      if (traits.fast) return 0.86;
      if (traits.pro) return 0.8;
      if (traits.sonnet) return 0.76;
      if (traits.deepseek) return 0.72;
      if (traits.opus) return 0.68;
      if (traits.coder) return 0.6;
      return 0.7;
    case 'general':
    default:
      if (traits.fast) return 0.78;
      if (traits.deepseek) return 0.74;
      if (traits.pro) return 0.72;
      if (traits.sonnet) return 0.72;
      if (traits.opus) return 0.7;
      return 0.65;
  }
}

function applyComplexityBias(score: number, profile: TaskProfile, traits: ModelTraits): number {
  let next = score;
  if (profile.complexity === 'light') {
    if (traits.fast) next += 0.07;
    if (traits.opus && profile.taskType !== 'reasoning') next -= 0.1;
    if (traits.reasoning && profile.taskType !== 'reasoning') next -= 0.04;
  } else if (profile.complexity === 'heavy') {
    if (traits.fast) next -= 0.22;
    if (traits.coder || traits.opus || traits.sonnet || traits.reasoning) next += 0.03;
  }
  if (profile.preferFastModel && traits.fast) next += 0.05;
  return next;
}

function applyContextWindowPenalty(score: number, required: number, contextWindow?: number): number {
  if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) return score;
  if (required <= 0) return score;
  const ratio = required / contextWindow;
  if (ratio >= 1) return score * 0.25;
  if (ratio >= 0.75) return score * 0.55;
  if (ratio >= 0.5) return score * 0.8;
  return score;
}

/**
 * Score how well `modelId` fits a task profile, in [0, 1].
 * Unknown model ids return a neutral 0.5; long tasks penalise small windows.
 */
export function computeTaskModelFitScore(profile: TaskProfile, modelId: string, contextWindow?: number): number {
  const normalized = typeof modelId === 'string' ? modelId.trim().toLowerCase() : '';
  if (!normalized || !profile || typeof profile !== 'object') return 0.5;

  const traits = detectTraits(normalized);
  const base = baseAffinity(profile.taskType, traits);
  const biased = applyComplexityBias(base, profile, traits);
  const required =
    typeof profile.requiredContextWindowTokens === 'number' && profile.requiredContextWindowTokens > 0
      ? profile.requiredContextWindowTokens
      : typeof profile.estimatedTokens === 'number'
        ? profile.estimatedTokens
        : 0;
  const penalized = applyContextWindowPenalty(biased, required, contextWindow);
  const clamped = Math.min(1, Math.max(0, penalized));
  return Math.round(clamped * 1000) / 1000;
}
