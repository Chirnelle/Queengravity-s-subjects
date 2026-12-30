/**
 * Phase 2 Track 2A (Agent 1) — task classifier + model fit scoring.
 * Covers the pure rule engine in src/hub/routing/taskClassifier.ts.
 */
import { describe, expect, it } from 'vitest';
import {
  classifyTaskProfile,
  computeTaskModelFitScore,
  estimateTextTokens,
  type TaskProfile,
  type TaskProfileInput,
} from '../hub/routing/taskClassifier';

function profileFor(prompt: string, extra: Partial<Omit<TaskProfileInput, 'prompt'>> = {}): TaskProfile {
  return classifyTaskProfile({ prompt, ...extra });
}

describe('classifyTaskProfile — task type routing', () => {
  it('degrades to general/light/free_only for an empty prompt', () => {
    const profile = classifyTaskProfile({ prompt: '' });
    expect(profile.taskType).toBe('general');
    expect(profile.complexity).toBe('light');
    expect(profile.recommendedStrategy).toBe('free_only');
    expect(profile.preferFastModel).toBe(true);
    expect(profile.estimatedTokens).toBeLessThan(5);
  });

  it('treats read-only summarisation as read_summarize + free_only', () => {
    const profile = profileFor('Summarize src/hub/costRouter.ts and list the exported helpers', {
      readOnly: true,
      allowedPaths: ['src/hub/costRouter.ts'],
    });
    expect(profile.taskType).toBe('read_summarize');
    expect(profile.complexity).toBe('light');
    expect(profile.recommendedStrategy).toBe('free_only');
    expect(profile.preferFastModel).toBe(true);
  });

  it('infers read_summarize from a read-only tool name even without keywords', () => {
    const profile = profileFor('src/hub/types.ts', { toolName: 'read_file' });
    expect(profile.taskType).toBe('read_summarize');
    expect(profile.readOnly).toBe(false);
  });

  it('routes bug reports and stack traces to debug_refactor', () => {
    const profile = profileFor('Fix the crash in src/proxy.ts — the stack trace shows an exception at startup');
    expect(profile.taskType).toBe('debug_refactor');
    expect(profile.recommendedStrategy).toBe('free_first');
    expect(profile.preferFastModel).toBe(true);
  });

  it('routes Chinese bug reports to debug_refactor', () => {
    expect(profileFor('帮我修复这个报错，程序崩溃了').taskType).toBe('debug_refactor');
  });

  it('routes implementation work to coding', () => {
    const profile = profileFor('Implement the new routing feature and add unit tests', { estimatedTokens: 12000 });
    expect(profile.taskType).toBe('coding');
    expect(profile.complexity).toBe('medium');
    expect(profile.recommendedStrategy).toBe('free_first');
    expect(profile.preferFastModel).toBe(false);
  });

  it('routes design questions to reasoning without flagging fast models', () => {
    const profile = profileFor('Why does the failover strategy prefer free providers? Compare the design trade-offs.');
    expect(profile.taskType).toBe('reasoning');
    expect(profile.complexity).toBe('light');
    expect(profile.preferFastModel).toBe(false);
    expect(profile.recommendedStrategy).toBe('free_only');
  });

  it('detects web research from keywords + web access', () => {
    const profile = profileFor('Search the latest release notes for the provider SDK caching', { webAccess: true });
    expect(profile.taskType).toBe('web_research');
    expect(profile.webAccess).toBe(true);
  });

  it('detects web research from a web tool name', () => {
    const profile = profileFor('provider limits', { toolName: 'web_fetch' });
    expect(profile.taskType).toBe('web_research');
  });

  it('routes Chinese summarisation requests to read_summarize', () => {
    expect(profileFor('总结一下这个文件的内容', { readOnly: true }).taskType).toBe('read_summarize');
  });
});

describe('classifyTaskProfile — complexity and strategy', () => {
  it('escalates multi-file end-to-end work to heavy + cheap_workhorse', () => {
    const profile = profileFor('Implement an end-to-end multi-file migration for the billing module', {
      estimatedTokens: 30000,
      allowedPaths: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts'],
    });
    expect(profile.taskType).toBe('coding');
    expect(profile.complexity).toBe('heavy');
    expect(profile.recommendedStrategy).toBe('cheap_workhorse');
    expect(profile.preferFastModel).toBe(false);
  });

  it('escalates large refactors to heavy', () => {
    const profile = profileFor('Refactor the entire codebase to a new architecture', {
      estimatedTokens: 30000,
    });
    expect(profile.taskType).toBe('debug_refactor');
    expect(profile.complexity).toBe('heavy');
    expect(profile.recommendedStrategy).toBe('cheap_workhorse');
  });

  it('honours the caller token estimate over the prompt heuristic', () => {
    const profile = profileFor('summarize the log', { estimatedTokens: 60000 });
    expect(profile.estimatedTokens).toBe(60000);
    expect(profile.requiredContextWindowTokens).toBe(60000);
    expect(profile.complexity).toBe('heavy');
    expect(profile.recommendedStrategy).toBe('cheap_workhorse');
  });

  it('keeps small writable code edits on free_first, not workhorse', () => {
    const profile = profileFor('add a null guard to src/proxy.ts');
    expect(profile.taskType).toBe('coding');
    expect(profile.complexity).toBe('light');
    expect(profile.recommendedStrategy).toBe('free_first');
  });

  it('is pure: deterministic and does not mutate the input', () => {
    const input = {
      prompt: 'Fix the failing test in src/hub/autoMode.ts',
      allowedPaths: ['src/hub/autoMode.ts'],
      estimatedTokens: 5000,
    };
    const before = JSON.stringify(input);
    const first = classifyTaskProfile(input);
    const second = classifyTaskProfile(input);
    expect(second).toEqual(first);
    expect(JSON.stringify(input)).toBe(before);
  });

  it('never throws on malformed input', () => {
    const profile = classifyTaskProfile({} as never);
    expect(profile.taskType).toBe('general');
    expect(profile.complexity).toBe('light');
  });

  it('estimates tokens with CJK awareness', () => {
    expect(estimateTextTokens('')).toBe(0);
    expect(estimateTextTokens('abcd')).toBe(1);
    expect(estimateTextTokens('中文')).toBe(2);
  });
});

describe('computeTaskModelFitScore', () => {
  const coding = profileFor('Implement a new caching module for the router', { estimatedTokens: 12000 });
  const summarize = profileFor('Summarize this file', { readOnly: true });
  const reasoning = profileFor('Why is this design better? Compare the trade-offs.');

  it('prefers coder/deepseek models for coding tasks', () => {
    const coder = computeTaskModelFitScore(coding, 'qwen3-coder', 128000);
    const deepseek = computeTaskModelFitScore(coding, 'deepseek-chat', 128000);
    const flash = computeTaskModelFitScore(coding, 'gemini-2.5-flash', 128000);
    expect(coder).toBeGreaterThan(flash);
    expect(deepseek).toBeGreaterThan(flash);
    expect(deepseek).toBeGreaterThan(0.8);
  });

  it('prefers fast/mini models for light read + summarize tasks', () => {
    const mini = computeTaskModelFitScore(summarize, 'gpt-4o-mini', 128000);
    const flash = computeTaskModelFitScore(summarize, 'gemini-2.5-flash', 128000);
    const opus = computeTaskModelFitScore(summarize, 'claude-opus-4', 128000);
    expect(mini).toBeGreaterThan(opus);
    expect(flash).toBeGreaterThan(opus);
  });

  it('prefers strong reasoning models for reasoning tasks', () => {
    const opus = computeTaskModelFitScore(reasoning, 'claude-opus-4', 200000);
    const sonnet = computeTaskModelFitScore(reasoning, 'claude-sonnet-4', 200000);
    const flash = computeTaskModelFitScore(reasoning, 'gemini-2.5-flash', 128000);
    expect(opus).toBeGreaterThan(sonnet);
    expect(sonnet).toBeGreaterThan(flash);
  });

  it('penalises small context windows on long tasks', () => {
    const long = profileFor('Summarize this file', { readOnly: true, estimatedTokens: 90000 });
    const wide = computeTaskModelFitScore(long, 'gpt-4o-mini', 1000000);
    const narrow = computeTaskModelFitScore(long, 'gpt-4o-mini', 128000);
    const tight = computeTaskModelFitScore(long, 'gpt-4o-mini', 90000);
    expect(wide).toBeGreaterThan(narrow);
    expect(narrow).toBeGreaterThan(tight);
    expect(tight).toBeLessThan(0.5);
  });

  it('stays inside [0, 1] and is neutral for unknown models', () => {
    expect(computeTaskModelFitScore(summarize, '', 128000)).toBe(0.5);
    const known = ['qwen3-coder', 'gpt-4o-mini', 'deepseek-reasoner', 'claude-opus-4', 'mystery-model'];
    for (const modelId of known) {
      const score = computeTaskModelFitScore(coding, modelId, 8000);
      expect(score).toBeGreaterThanOrEqual(0);
      expect(score).toBeLessThanOrEqual(1);
    }
  });

  it('does not punish models when no context window is supplied', () => {
    const withWindow = computeTaskModelFitScore(coding, 'deepseek-chat', 128000);
    const withoutWindow = computeTaskModelFitScore(coding, 'deepseek-chat');
    expect(withoutWindow).toBe(withWindow);
  });
});
