/**
 * Track B / Agent 2 — seamless failover acceptance tests.
 *
 * 1. Write tasks: dirty allowed paths are rolled back to their baseline snapshot so the
 *    next provider candidate can run on a clean workspace (no 409 DIRTY_WRITE_ABORTED).
 * 2. Model-level: a dead model id rotates to a same-provider, same-family sibling first.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  captureAllowedPathsBaseline,
  guardDirtyWriteBeforeFallback,
  tryRollbackDirtyAllowedPaths,
  type DirtyTargetEntry,
} from '../hub/execution/fallbackGuard';
import {
  findSiblingModelsInProvider,
  normalizeModelId,
  resolveModelFamilyId,
} from '../hub/execution/modelFamilyFallback';
import type { ProviderConfig, ProviderModelSpec } from '../hub/types';

const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;

function sha256(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

function expectDirtyWriteAbort(fn: () => unknown): { code?: string; status?: number; details?: any } {
  let caught: any;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  expect(caught.code).toBe('DIRTY_WRITE_ABORTED');
  expect(caught.status).toBe(409);
  return caught;
}

function makeProvider(id: string, models: Array<{ id: string } & Partial<ProviderModelSpec>>): ProviderConfig {
  return {
    id,
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    models: models.map((model) => ({ context_window: 128000, ...model })),
  };
}

describe('seamless failover — write rollback snapshots', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'phase1-failover-'));
    fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('captures an in-memory content snapshot for regular files up to 2 MiB', () => {
    const existing = path.join(cwd, 'src', 'a.ts');
    const oversized = path.join(cwd, 'src', 'big.ts');
    fs.writeFileSync(existing, 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(oversized, Buffer.alloc(MAX_SNAPSHOT_BYTES + 1, 0x61));

    const baseline = captureAllowedPathsBaseline(cwd, ['src/a.ts', 'src/big.ts', 'src/new.ts']);

    const existingEntry = baseline.get('src/a.ts');
    expect(existingEntry?.exists).toBe(true);
    expect(existingEntry?.contentSnapshot?.toString('utf8')).toBe('export const a = 1;\n');
    expect(existingEntry?.sha256).toBe(sha256('export const a = 1;\n'));

    // Oversize files keep the fingerprint but can never be rolled back from memory.
    expect(baseline.get('src/big.ts')?.sha256.startsWith('oversize:')).toBe(true);
    expect(baseline.get('src/big.ts')?.contentSnapshot).toBeUndefined();

    // Missing files are recorded as absent so a rollback can delete what the candidate created.
    expect(baseline.get('src/new.ts')).toMatchObject({ exists: false, size: 0, sha256: '' });
    expect(baseline.get('src/new.ts')?.contentSnapshot).toBeUndefined();
  });

  it('restores modified content, recreates deleted files and deletes candidate-created files', () => {
    const modified = path.join(cwd, 'src', 'a.ts');
    const deleted = path.join(cwd, 'src', 'b.ts');
    const created = path.join(cwd, 'src', 'c.ts');
    fs.writeFileSync(modified, 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(deleted, 'export const b = 2;\n', 'utf8');
    const allowedPaths = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
    const baseline = captureAllowedPathsBaseline(cwd, allowedPaths);

    // A failed candidate half-writes, deletes and creates files.
    fs.writeFileSync(modified, 'export const a = 2; // partial\n', 'utf8');
    fs.unlinkSync(deleted);
    fs.writeFileSync(created, 'export const c = 3;\n', 'utf8');

    const outcome = tryRollbackDirtyAllowedPaths(cwd, allowedPaths, baseline);

    expect(outcome.ok).toBe(true);
    expect(outcome.rolledBackPaths).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(outcome.unrestorablePaths).toEqual([]);
    expect(fs.readFileSync(modified, 'utf8')).toBe('export const a = 1;\n');
    expect(fs.readFileSync(deleted, 'utf8')).toBe('export const b = 2;\n');
    expect(fs.existsSync(created)).toBe(false);

    // The post-rollback fingerprint must match the baseline SHA-256 again.
    const after = captureAllowedPathsBaseline(cwd, allowedPaths);
    for (const p of allowedPaths) {
      expect(after.get(p)?.exists).toBe(baseline.get(p)?.exists);
      expect(after.get(p)?.sha256).toBe(baseline.get(p)?.sha256);
    }
  });

  it('refuses to roll back when any dirty path has no restorable snapshot (oversize)', () => {
    const oversized = path.join(cwd, 'src', 'big.ts');
    fs.writeFileSync(oversized, Buffer.alloc(MAX_SNAPSHOT_BYTES + 1, 0x61));
    const baseline = captureAllowedPathsBaseline(cwd, ['src/big.ts']);

    const dirtyContent = Buffer.alloc(MAX_SNAPSHOT_BYTES + 2, 0x62);
    fs.writeFileSync(oversized, dirtyContent);

    const outcome = tryRollbackDirtyAllowedPaths(cwd, ['src/big.ts'], baseline);

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe('snapshot_unavailable');
    expect(outcome.unrestorablePaths).toEqual(['src/big.ts']);
    expect(outcome.rolledBackPaths).toEqual([]);
    // Nothing was touched: the workspace stays exactly as the failed candidate left it.
    expect(fs.readFileSync(oversized)).toEqual(dirtyContent);
  });

  it('returns undefined when the candidate left the workspace clean', () => {
    fs.writeFileSync(path.join(cwd, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    const baseline = captureAllowedPathsBaseline(cwd, ['src/a.ts']);
    const dirtyTargets = new Map<string, DirtyTargetEntry>();

    const outcome = guardDirtyWriteBeforeFallback({
      isWriteTask: true,
      cwd,
      allowedPaths: ['src/a.ts'],
      baseline,
      inflightKey: 'sess:src/a.ts',
      taskId: 'task-1',
      nodeKey: 'prov_a:model-a',
      dirtyTargets,
      autoRollback: true,
      log: () => undefined,
      now: () => 1_000,
    });

    expect(outcome).toBeUndefined();
    expect(dirtyTargets.size).toBe(0);
  });

  it('keeps the hard 409 DIRTY_WRITE_ABORTED abort when autoRollback is not enabled', () => {
    const target = path.join(cwd, 'src', 'a.ts');
    fs.writeFileSync(target, 'export const a = 1;\n', 'utf8');
    const baseline = captureAllowedPathsBaseline(cwd, ['src/a.ts']);
    fs.writeFileSync(target, 'export const a = 2; // partial\n', 'utf8');
    const dirtyTargets = new Map<string, DirtyTargetEntry>();

    const caught = expectDirtyWriteAbort(() =>
      guardDirtyWriteBeforeFallback({
        isWriteTask: true,
        cwd,
        allowedPaths: ['src/a.ts'],
        baseline,
        inflightKey: 'sess:src/a.ts',
        taskId: 'task-2',
        nodeKey: 'prov_a:model-a',
        dirtyTargets,
        log: () => undefined,
        now: () => 2_000,
      }),
    );

    expect(caught.details?.dirtyPaths).toEqual(['src/a.ts']);
    expect(caught.details?.partialWriteState).toBe('dirty_modified');
    expect(caught.details?.failed_candidate).toBe('prov_a:model-a');
    expect(caught.details?.autoRollbackAttempted).toBeUndefined();
    expect(dirtyTargets.size).toBe(1);
  });

  it('rolls back dirty writes and allows seamless failover when autoRollback is enabled', () => {
    const target = path.join(cwd, 'src', 'a.ts');
    const created = path.join(cwd, 'src', 'new.ts');
    fs.writeFileSync(target, 'export const a = 1;\n', 'utf8');
    const baseline = captureAllowedPathsBaseline(cwd, ['src/a.ts', 'src/new.ts']);
    fs.writeFileSync(target, 'export const a = 2; // partial\n', 'utf8');
    fs.writeFileSync(created, 'export const newFile = true;\n', 'utf8');
    const dirtyTargets = new Map<string, DirtyTargetEntry>();
    const logs: string[] = [];

    const outcome = guardDirtyWriteBeforeFallback({
      isWriteTask: true,
      cwd,
      allowedPaths: ['src/a.ts', 'src/new.ts'],
      baseline,
      inflightKey: 'sess:src/a.ts',
      taskId: 'task-3',
      nodeKey: 'prov_a:model-a',
      dirtyTargets,
      autoRollback: true,
      log: (line) => logs.push(line),
      now: () => 3_000,
    });

    expect(outcome).toEqual({ rolledBackPaths: ['src/a.ts', 'src/new.ts'] });
    expect(fs.readFileSync(target, 'utf8')).toBe('export const a = 1;\n');
    expect(fs.existsSync(created)).toBe(false);
    // A successful rollback must not poison the next request with a dirty lock.
    expect(dirtyTargets.size).toBe(0);
    expect(logs.some((line) => line.startsWith('rolled_back_dirty_writes'))).toBe(true);
  });

  it('still aborts with 409 when autoRollback cannot restore an oversize dirty file', () => {
    const oversized = path.join(cwd, 'src', 'big.ts');
    fs.writeFileSync(oversized, Buffer.alloc(MAX_SNAPSHOT_BYTES + 1, 0x61));
    const baseline = captureAllowedPathsBaseline(cwd, ['src/big.ts']);
    const dirtyContent = Buffer.alloc(MAX_SNAPSHOT_BYTES + 2, 0x62);
    fs.writeFileSync(oversized, dirtyContent);
    const dirtyTargets = new Map<string, DirtyTargetEntry>();

    const caught = expectDirtyWriteAbort(() =>
      guardDirtyWriteBeforeFallback({
        isWriteTask: true,
        cwd,
        allowedPaths: ['src/big.ts'],
        baseline,
        inflightKey: 'sess:src/big.ts',
        taskId: 'task-4',
        nodeKey: 'prov_a:model-a',
        dirtyTargets,
        autoRollback: true,
        log: () => undefined,
        now: () => 4_000,
      }),
    );

    expect(caught.details?.autoRollbackAttempted).toBe(true);
    expect(caught.details?.rollbackFailureReason).toBe('snapshot_unavailable');
    expect(caught.details?.unrestorablePaths).toEqual(['src/big.ts']);
    expect(dirtyTargets.size).toBe(1);
    expect(fs.readFileSync(oversized)).toEqual(dirtyContent);
  });
});

describe('seamless failover — same-family model siblings', () => {
  const claudeProvider = makeProvider('anthropic', [
    { id: 'claude-opus-4', context_window: 200000 },
    { id: 'claude-sonnet-3-7', context_window: 200000 },
    { id: 'claude-sonnet-4-5', context_window: 200000 },
    { id: 'claude-haiku-3-5', context_window: 200000 },
    { id: 'gpt-4o', context_window: 128000 },
  ]);

  it('normalizes vendor namespaces and decorations', () => {
    expect(normalizeModelId('anthropic/claude-sonnet-4:free')).toBe('claude-sonnet-4');
    expect(normalizeModelId('  Gemini-2.5-PRO  ')).toBe('gemini-2.5-pro');
    expect(normalizeModelId('qwen/qwen-2.5-72b-instruct:free')).toBe('qwen-2.5-72b-instruct');
  });

  it('resolves the lightweight family table', () => {
    expect(resolveModelFamilyId('claude-sonnet-4-5')).toBe('claude');
    expect(resolveModelFamilyId('gemini-2.5-pro')).toBe('gemini');
    expect(resolveModelFamilyId('gpt-5')).toBe('gpt');
    expect(resolveModelFamilyId('deepseek-chat')).toBe('deepseek');
    expect(resolveModelFamilyId('qwen3-coder-plus')).toBe('qwen-coder');
    // Unrelated families (and non-coder Qwen models) are deliberately not mapped.
    expect(resolveModelFamilyId('glm-4.5')).toBeNull();
    expect(resolveModelFamilyId('qwen3-max')).toBeNull();
    expect(resolveModelFamilyId('')).toBeNull();
  });

  it('prefers same-tier Claude siblings and never returns another family', () => {
    const siblings = findSiblingModelsInProvider(claudeProvider, 'claude-sonnet-4-5');
    expect(siblings.map((m) => m.id)).toEqual(['claude-sonnet-3-7', 'claude-opus-4', 'claude-haiku-3-5']);
    expect(siblings.some((m) => m.id === 'gpt-4o')).toBe(false);
    expect(siblings.some((m) => m.id === 'claude-sonnet-4-5')).toBe(false);
  });

  it('finds Gemini Pro/Flash, GPT-4o/5, DeepSeek V3/R1 and Qwen Coder siblings', () => {
    const gemini = makeProvider('google', [
      { id: 'gemini-2.5-pro', context_window: 1048576 },
      { id: 'gemini-2.5-flash', context_window: 1048576, is_free: true },
      { id: 'gemini-3.5-flash-lite', context_window: 1048576, price_per_1m_in: 0.3 },
      { id: 'claude-sonnet-4-5', context_window: 200000 },
    ]);
    expect(findSiblingModelsInProvider(gemini, 'gemini-2.5-pro').map((m) => m.id)).toEqual([
      'gemini-2.5-flash',
      'gemini-3.5-flash-lite',
    ]);

    const openai = makeProvider('openai', [
      { id: 'gpt-5', context_window: 400000 },
      { id: 'gpt-4o', context_window: 128000, price_per_1m_in: 2.5 },
      { id: 'gpt-4o-mini', context_window: 128000, price_per_1m_in: 0.15 },
      { id: 'o3', context_window: 200000 },
    ]);
    expect(findSiblingModelsInProvider(openai, 'gpt-5').map((m) => m.id)).toEqual(['gpt-4o-mini', 'gpt-4o', 'o3']);

    const deepseek = makeProvider('deepseek', [
      { id: 'deepseek-chat', context_window: 65536, price_per_1m_in: 0.27 },
      { id: 'deepseek-reasoner', context_window: 65536, price_per_1m_in: 0.55 },
    ]);
    expect(findSiblingModelsInProvider(deepseek, 'deepseek-reasoner').map((m) => m.id)).toEqual(['deepseek-chat']);

    const dashscope = makeProvider('dashscope', [
      { id: 'qwen3-coder-plus', context_window: 262144 },
      { id: 'qwen3-coder-flash', context_window: 262144, price_per_1m_in: 0.1 },
      { id: 'qwen3-max', context_window: 131072 },
    ]);
    expect(findSiblingModelsInProvider(dashscope, 'qwen3-coder-plus').map((m) => m.id)).toEqual(['qwen3-coder-flash']);
    // qwen3-max is not part of the coder family.
    expect(findSiblingModelsInProvider(dashscope, 'qwen3-max')).toEqual([]);
  });

  it('returns nothing for models without a known family or an empty model list', () => {
    const zhipu = makeProvider('zhipu', [
      { id: 'glm-4.5', context_window: 131072 },
      { id: 'glm-4.5-air', context_window: 131072 },
    ]);
    expect(findSiblingModelsInProvider(zhipu, 'glm-4.5')).toEqual([]);
    expect(findSiblingModelsInProvider(makeProvider('empty', []), 'claude-sonnet-4-5')).toEqual([]);
  });

  it('drops unavailable models and duplicate ids from a namespaced list', () => {
    const provider = makeProvider('anthropic', [
      { id: 'anthropic/claude-sonnet-4-5', context_window: 200000 },
      { id: 'claude-sonnet-4-5', context_window: 200000 },
      { id: 'claude-opus-4', context_window: 200000, available: false, unavailableReason: 'plan' },
      { id: 'claude-haiku-3-5', context_window: 200000 },
    ]);

    const siblings = findSiblingModelsInProvider(provider, 'claude-sonnet-4-5');
    expect(siblings.map((m) => m.id)).toEqual(['claude-haiku-3-5']);
  });

  it('applies an id whitelist or a predicate before returning siblings', () => {
    expect(
      findSiblingModelsInProvider(claudeProvider, 'claude-sonnet-4-5', ['claude-opus-4', 'gpt-4o']).map((m) => m.id),
    ).toEqual(['claude-opus-4']);

    // Whitelist ids are normalized, so a namespaced entry still matches.
    expect(
      findSiblingModelsInProvider(claudeProvider, 'claude-sonnet-4-5', ['Anthropic/Claude-Opus-4']).map((m) => m.id),
    ).toEqual(['claude-opus-4']);

    expect(
      findSiblingModelsInProvider(
        claudeProvider,
        'claude-sonnet-4-5',
        (model) => model.context_window > 150000 && !/opus|haiku/.test(model.id),
      ).map((m) => m.id),
    ).toEqual(['claude-sonnet-3-7']);

    expect(findSiblingModelsInProvider(claudeProvider, 'claude-sonnet-4-5', [])).toEqual([]);
  });
});
