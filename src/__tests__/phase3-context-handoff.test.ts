/**
 * Track 3A (Agent 1) — cross-account / cross-provider context handoff.
 *
 * Covers `buildDeterministicHandoff` distillation + bounds + redaction,
 * `formatHandoffPromptBlock` prompt-block rendering, the `ContextHandoffStore`
 * TTL/LRU behaviour, and the process-wide singleton.
 */
import { describe, expect, it } from 'vitest';
import {
  ContextHandoffStore,
  DEFAULT_HANDOFF_MAX_ENTRIES,
  DEFAULT_HANDOFF_TTL_MS,
  HANDOFF_ACTIVE_ENTITIES_MAX,
  HANDOFF_KEY_DECISIONS_MAX,
  HANDOFF_SUMMARY_MAX_CHARS,
  HANDOFF_TASK_PROGRESS_MAX_CHARS,
  buildDeterministicHandoff,
  formatHandoffPromptBlock,
  sanitizeHandoffText,
  sharedContextHandoffStore,
  type HandoffRecord,
} from '../hub/execution/contextHandoff';

describe('buildDeterministicHandoff — distillation', () => {
  it('distills a structured record from the provided inputs (no LLM)', () => {
    const record = buildDeterministicHandoff(
      {
        sessionId: 'sess-1',
        fromProvider: 'google',
        fromModel: 'gemini-2.5-pro',
        reason: 'quota exceeded',
        prompt: 'Refactor the router',
      },
      { now: 1_000 },
    );

    expect(record.sessionId).toBe('sess-1');
    expect(record.fromProvider).toBe('google');
    expect(record.fromModel).toBe('gemini-2.5-pro');
    expect(record.reason).toBe('quota exceeded');
    expect(record.summary).toContain('reason: quota exceeded');
    expect(record.summary).toContain('latest: Refactor the router');
    expect(record.createdAt).toBe(1_000);
    expect(record.createdAtIso).toBe(new Date(1_000).toISOString());
  });

  it('is deterministic for identical input + clock', () => {
    const input = {
      sessionId: 's',
      fromProvider: 'api',
      reason: 'switch',
      prompt: 'finish the migration',
      modifiedFiles: ['src/a.ts', 'src/b.ts'],
      keyDecisions: ['keep the public API'],
      pendingSteps: ['run tests'],
    };
    const first = buildDeterministicHandoff(input, { now: 42 });
    const second = buildDeterministicHandoff(input, { now: 42 });
    expect(first).toEqual(second);
  });

  it('falls back to the latest user message when no prompt is given', () => {
    const record = buildDeterministicHandoff({
      sessionId: 's',
      fromProvider: 'p',
      reason: 'r',
      messages: [
        { role: 'user', content: 'first ask' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'second ask' },
      ],
    });
    expect(record.summary).toContain('latest: second ask');
    expect(record.summary).toContain('history: 3 messages');
  });

  it('derives key decisions from assistant bullet lines when none are provided', () => {
    const record = buildDeterministicHandoff({
      sessionId: 's',
      fromProvider: 'p',
      reason: 'r',
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: 'Done.\n- Chose approach A\n- Kept the old schema' },
      ],
    });
    expect(record.keyDecisions).toEqual(['Chose approach A', 'Kept the old schema']);
  });

  it('prefers explicit key decisions and dedupes them', () => {
    const record = buildDeterministicHandoff({
      sessionId: 's',
      fromProvider: 'p',
      reason: 'r',
      keyDecisions: ['a', 'a', 'b', 'c', 'd', 'e', 'f', 'g'],
    });
    expect(record.keyDecisions).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });
});

describe('buildDeterministicHandoff — bounds', () => {
  it('bounds summary, keyDecisions, activeEntities and taskProgress', () => {
    const record = buildDeterministicHandoff({
      sessionId: 's',
      fromProvider: 'p',
      reason: 'r'.repeat(2000),
      prompt: 'p'.repeat(2000),
      modifiedFiles: Array.from({ length: 40 }, (_, i) => `src/dir/file-${i}.ts`),
      keyDecisions: Array.from({ length: 20 }, (_, i) => `decision ${i}`),
      pendingSteps: Array.from({ length: 20 }, (_, i) => `step ${i} ${'y'.repeat(60)}`),
    });

    expect(record.summary.length).toBeLessThanOrEqual(HANDOFF_SUMMARY_MAX_CHARS);
    expect(record.taskProgress.length).toBeLessThanOrEqual(HANDOFF_TASK_PROGRESS_MAX_CHARS);
    expect(record.keyDecisions.length).toBeLessThanOrEqual(HANDOFF_KEY_DECISIONS_MAX);
    expect(record.activeEntities.length).toBeLessThanOrEqual(HANDOFF_ACTIVE_ENTITIES_MAX);
  });
});

describe('buildDeterministicHandoff — redaction', () => {
  it('redacts secrets / Bearer tokens / JWTs and masks absolute paths', () => {
    const record = buildDeterministicHandoff({
      sessionId: 's',
      fromProvider: 'api',
      reason: 'switch',
      prompt:
        'use sk-abcdef123456 and Bearer abcdefghijklmnop token, burn eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature ' +
        'on file /home/chirnelle/proj/src/a.ts with api_key: supersecretvalue',
    });

    expect(record.summary).not.toContain('sk-abcdef123456');
    expect(record.summary).not.toContain('abcdefghijklmnop');
    expect(record.summary).not.toContain('supersecretvalue');
    expect(record.summary).not.toContain('chirnelle');
    expect(record.summary).toContain('[REDACTED]');
    expect(record.summary).toContain('<home>');
    expect(record.summary).not.toContain('eyJhbGciOiJIUzI1NiJ9');
  });

  it('sanitizeHandoffText is idempotent and a no-op for clean text', () => {
    const clean = 'wrote src/hub/execution/contextHandoff.ts';
    expect(sanitizeHandoffText(clean)).toBe(clean);
    const once = sanitizeHandoffText('sk-abcdef123456 at /home/bob/x.ts');
    expect(sanitizeHandoffText(once)).toBe(once);
    expect(once).toBe('[REDACTED] at <home>/x.ts');
  });

  it('collects modified files (masked) plus referenced path tokens as entities', () => {
    const record = buildDeterministicHandoff({
      sessionId: 's',
      fromProvider: 'p',
      reason: 'r',
      prompt: 'patch src/hub/execution/contextHandoff.ts',
      modifiedFiles: ['/home/chirnelle/proj/src/a.ts', 'src/b.ts'],
    });

    expect(record.activeEntities).toContain('<home>/proj/src/a.ts');
    expect(record.activeEntities).toContain('src/b.ts');
    expect(record.activeEntities).toContain('src/hub/execution/contextHandoff.ts');
    expect(record.activeEntities.join(' ')).not.toContain('chirnelle');
  });
});

describe('formatHandoffPromptBlock', () => {
  it('renders a compact, self-describing [Context Handoff] block', () => {
    const record = buildDeterministicHandoff(
      {
        sessionId: 'sess-42',
        fromProvider: 'google',
        fromModel: 'gemini-2.5-pro',
        reason: 'quota',
        prompt: 'finish the tests',
        modifiedFiles: ['src/a.ts'],
        keyDecisions: ['keep the public API'],
        pendingSteps: ['run the build'],
      },
      { now: 0 },
    );

    const block = formatHandoffPromptBlock(record);
    expect(block.startsWith('[Context Handoff]')).toBe(true);
    expect(block).toContain('session: sess-42');
    expect(block).toContain('from: google (gemini-2.5-pro)');
    expect(block).toContain('reason: quota');
    expect(block).toContain('summary:');
    expect(block).toContain('keyDecisions:');
    expect(block).toContain('- keep the public API');
    expect(block).toContain('activeEntities: src/a.ts');
    expect(block).toContain('pending: run the build');
    expect(block).toContain('Resume seamlessly');
  });

  it('re-sanitizes externally constructed records (defense in depth)', () => {
    const dirty: HandoffRecord = {
      sessionId: 's',
      fromProvider: 'p',
      reason: 'r',
      summary: 'leaked sk-abcdefghijkl and /home/bob/secret.ts',
      keyDecisions: ['token Bearer abcdefghijklmnop'],
      activeEntities: ['/home/bob/secret.ts'],
      taskProgress: 'pending',
      createdAt: 0,
      createdAtIso: new Date(0).toISOString(),
    };
    const block = formatHandoffPromptBlock(dirty);
    expect(block).not.toContain('sk-abcdefghijkl');
    expect(block).not.toContain('abcdefghijklmnop');
    expect(block).not.toContain('/home/bob');
    expect(block).toContain('<home>');
  });
});

describe('ContextHandoffStore — TTL / LRU / lifecycle', () => {
  const build = (sessionId: string, now: number) =>
    buildDeterministicHandoff({ sessionId, fromProvider: 'p', reason: 'r' }, { now });

  it('stores, retrieves, deletes and clears records', () => {
    let t = 0;
    const store = new ContextHandoffStore({ now: () => t, ttlMs: 1_000 });
    store.put(build('a', t));
    expect(store.get('a')?.sessionId).toBe('a');
    expect(store.has('a')).toBe(true);
    expect(store.size()).toBe(1);

    store.put(build('b', t));
    expect(store.size()).toBe(2);
    expect(store.delete('a')).toBe(true);
    expect(store.delete('a')).toBe(false);
    expect(store.has('a')).toBe(false);

    store.clear();
    expect(store.size()).toBe(0);
  });

  it('replaces an existing record for the same session', () => {
    let t = 0;
    const store = new ContextHandoffStore({ now: () => t, ttlMs: 1_000 });
    store.put(build('a', t));
    t = 10;
    store.put(build('a', t));
    expect(store.size()).toBe(1);
    expect(store.get('a')?.createdAt).toBe(10);
  });

  it('expires records once the TTL is reached', () => {
    let t = 0;
    const store = new ContextHandoffStore({ now: () => t, ttlMs: 1_000 });
    store.put(build('a', 0));

    t = 999;
    expect(store.has('a')).toBe(true);

    t = 1_000;
    expect(store.has('a')).toBe(false);
    expect(store.get('a')).toBeUndefined();
    expect(store.size()).toBe(0);
  });

  it('sweeps expired entries automatically', () => {
    let t = 0;
    const store = new ContextHandoffStore({ now: () => t, ttlMs: 1_000 });
    store.put(build('a', 0));
    store.put(build('b', 0));

    t = 5_000;
    expect(store.sweep()).toBe(2);
    expect(store.size()).toBe(0);
  });

  it('evicts the least-recently-used entry past maxEntries', () => {
    let t = 0;
    const store = new ContextHandoffStore({ now: () => t, ttlMs: 10_000, maxEntries: 2 });
    store.put(build('a', t));
    store.put(build('b', t));
    // Touch "a" so "b" becomes the LRU tail.
    expect(store.get('a')?.sessionId).toBe('a');
    store.put(build('c', t));

    expect(store.size()).toBe(2);
    expect(store.has('a')).toBe(true);
    expect(store.has('b')).toBe(false);
    expect(store.has('c')).toBe(true);
    expect(store.keys()).toEqual(['a', 'c']);
  });

  it('defaults to a 2 hour TTL and 100 entry cap', () => {
    expect(DEFAULT_HANDOFF_TTL_MS).toBe(2 * 60 * 60 * 1000);
    expect(DEFAULT_HANDOFF_MAX_ENTRIES).toBe(100);

    const store = new ContextHandoffStore();
    for (let i = 0; i < 105; i += 1) store.put(build(`s${i}`, Date.now()));
    expect(store.size()).toBe(100);
    expect(store.has('s0')).toBe(false);
    expect(store.has('s104')).toBe(true);
  });
});

describe('sharedContextHandoffStore', () => {
  it('is a process-wide ContextHandoffStore singleton', () => {
    expect(sharedContextHandoffStore).toBeInstanceOf(ContextHandoffStore);

    sharedContextHandoffStore.clear();
    sharedContextHandoffStore.put(
      buildDeterministicHandoff({ sessionId: 'shared-1', fromProvider: 'p', reason: 'r' }),
    );
    expect(sharedContextHandoffStore.has('shared-1')).toBe(true);
    expect(sharedContextHandoffStore.get('shared-1')?.sessionId).toBe('shared-1');
    sharedContextHandoffStore.clear();
  });
});
