import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CHECKPOINT_MESSAGE_KEYS,
  appendTaskCheckpoint,
  buildLogCompressionRequest,
  buildResumeContext,
  buildResumeContextWithCompressor,
  deriveMechanicalHandoff,
  getCheckpointPaths,
  isSameModelFamily,
  neutralizeCheckpointMessage,
  normalizeDiskTree,
  normalizeModelFamily,
  parseCheckpointJsonl,
  parseHandoff,
  parseHandoffFields,
  readTaskCheckpoint,
  readTaskHandoff,
  renderHandoff,
  serializeCheckpointJsonl,
  writeTaskCheckpoint,
  writeTaskHandoff,
  type OrchestratorCheckpointMessage,
  type ResumeContextInput,
} from '../hub/orchestrator';

const tempDirs: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-checkpoint-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop() as string;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function fakeSk(): string {
  return ['sk', 'test0123456789abcdef'].join('-');
}

describe('checkpoint message neutralization', () => {
  it('keeps only the five neutral fields and strips private provider fields recursively', () => {
    const raw = {
      role: 'assistant',
      content: 'Checking files',
      reasoning_content: 'PRIVATE_REASONING_VALUE',
      thought_signature: 'PRIVATE_SIGNATURE_VALUE',
      provider_metadata: { trace: 'PRIVATE_TRACE' },
      extra_content: { enc: 'PRIVATE_EXTRA' },
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"src/a.ts"}' },
          thought_signature: 'PRIVATE_NESTED_SIG',
          reasoning_content: 'PRIVATE_NESTED_REASONING',
        },
      ],
      tool_call_id: 'tc_1',
      name: 'coder',
      private_state: { secret: 1 },
      arbitrary_extra: 'drop-me',
    };

    const message = neutralizeCheckpointMessage(raw);
    expect(message).toBeTruthy();
    expect(Object.keys(message as object).sort()).toEqual(['content', 'name', 'role', 'tool_call_id', 'tool_calls']);
    expect(message?.content).toBe('Checking files');
    expect(message?.name).toBe('coder');
    expect(message?.tool_call_id).toBe('tc_1');

    const call = (message?.tool_calls as Array<Record<string, any>>)[0];
    expect(call.id).toBe('call_1');
    expect(call.function.name).toBe('read_file');
    expect(call.function.arguments).toBe('{"path":"src/a.ts"}');
    expect(call.thought_signature).toBeUndefined();
    expect(call.reasoning_content).toBeUndefined();

    const serialized = JSON.stringify(message);
    expect(serialized).not.toContain('PRIVATE_');
    expect(serialized).not.toContain('drop-me');
  });

  it('filters invalid roles and non-array tool_calls while preserving tool messages', () => {
    expect(neutralizeCheckpointMessage(null)).toBeNull();
    expect(neutralizeCheckpointMessage({ role: 'invalid', content: 'x' })).toBeNull();
    expect(
      neutralizeCheckpointMessage({ role: 'user', content: 'hello', tool_calls: 'not-an-array', extra: 1 }),
    ).toEqual({ role: 'user', content: 'hello' });
    expect(
      neutralizeCheckpointMessage({
        role: 'tool',
        content: 'ok',
        tool_call_id: 'tc_9',
        name: 'read_file',
        extra_state: { foo: 'bar' },
      }),
    ).toEqual({ role: 'tool', content: 'ok', tool_call_id: 'tc_9', name: 'read_file' });
  });

  it('redacts secrets in content, structured fields, tool arguments and secret-named keys', () => {
    const sk = fakeSk();
    const apiKey = ['runtime', 'secret', 'value', '987'].join('_');
    const bearerToken = ['synthetic', 'bearer', 'token', '12345'].join('-');
    const passwordValue = ['p@ss', 'value'].join('-');
    const accessToken = ['tok', '123'].join('-');
    const plainToken = ['plain', 'token', 'value'].join('-');
    const redactedValue = '[REDACTED]';
    const raw = {
      role: 'assistant',
      content: [
        `key ${sk}`,
        `Authorization: ${['Bearer', bearerToken].join(' ')}`,
        'Cookie: session=abcdef123456',
        `apiKey=${apiKey}`,
      ].join('\n'),
      tool_calls: [
        {
          id: 'c1',
          type: 'function',
          function: {
            name: 'http',
            arguments: JSON.stringify({ apiKey, nested: { password: passwordValue } }),
          },
        },
      ],
      metadata: { reasoning_content: 'PRIVATE_REASON', access_token: accessToken },
    };

    const message = neutralizeCheckpointMessage(raw);
    const blob = JSON.stringify(message);
    expect(blob).not.toContain(sk);
    expect(blob).not.toContain(bearerToken);
    expect(blob).not.toContain('abcdef123456');
    expect(blob).not.toContain(apiKey);
    expect(blob).not.toContain(passwordValue);
    expect(blob).toContain(redactedValue);

    const structured = neutralizeCheckpointMessage({
      role: 'user',
      content: { apiKey, token: plainToken, safe: 'visible' },
    });
    expect(structured?.content).toEqual({
      apiKey: redactedValue,
      token: redactedValue,
      safe: 'visible',
    });
  });
});

describe('checkpoint JSONL persistence', () => {
  it('serializes and parses only neutral messages and skips corrupt lines', () => {
    const sk = fakeSk();
    const rawMessages = [
      {
        role: 'user',
        content: `Please inspect ${sk}`,
        private_note: 'PRIVATE_NOTE',
      },
      { role: 'invalid', content: 'skipped' },
      {
        role: 'assistant',
        content: 'calling tool',
        reasoning_content: 'PRIVATE_REASON',
        thought_signature: 'PRIVATE_SIG',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
            thought_signature: 'PRIVATE_NESTED_SIG',
          },
        ],
      },
      {
        role: 'tool',
        content: 'file body',
        tool_call_id: 'call_1',
        name: 'read_file',
      },
    ];

    const jsonl = serializeCheckpointJsonl(rawMessages);
    const lines = jsonl.trim().split('\n');
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      const obj = JSON.parse(line) as Record<string, unknown>;
      for (const key of Object.keys(obj)) {
        expect((CHECKPOINT_MESSAGE_KEYS as readonly string[]).includes(key)).toBe(true);
      }
    }
    expect(jsonl).not.toContain('PRIVATE_');
    expect(jsonl).not.toContain(sk);
    expect(jsonl).toContain('[REDACTED]');

    const parsed = parseCheckpointJsonl(`${jsonl}{not json}\n{"role":"user","content":"tail"}\n`);
    expect(parsed).toHaveLength(4);
    expect(parsed[parsed.length - 1]).toEqual({ role: 'user', content: 'tail' });
    expect(parseCheckpointJsonl('')).toEqual([]);
    expect(parseCheckpointJsonl('   \n\n')).toEqual([]);
    expect(serializeCheckpointJsonl([])).toBe('');
  });

  it('writes, appends and reloads task checkpoint files safely', () => {
    const root = tmp();
    const tasksRoot = path.join(root, 'tasks');
    const paths = getCheckpointPaths(tasksRoot, 'task-1');
    expect(paths.taskDir).toBe(path.join(tasksRoot, 'task-1'));
    expect(paths.handoffFile.endsWith('handoff.md')).toBe(true);
    expect(paths.checkpointFile.endsWith('checkpoint.messages.jsonl')).toBe(true);

    writeTaskCheckpoint(tasksRoot, 'task-1', [
      { role: 'user', content: 'first', reasoning_content: 'PRIVATE_FIRST' },
    ]);
    appendTaskCheckpoint(tasksRoot, 'task-1', [
      { role: 'tool', content: 'second', tool_call_id: 't1', name: 'read_file' },
    ]);

    const loaded = readTaskCheckpoint(tasksRoot, 'task-1');
    expect(loaded).toEqual([
      { role: 'user', content: 'first' },
      { role: 'tool', content: 'second', tool_call_id: 't1', name: 'read_file' },
    ]);
    const raw = fs.readFileSync(paths.checkpointFile, 'utf8');
    expect(raw.split('\n').filter(Boolean)).toHaveLength(2);
    expect(raw).not.toContain('PRIVATE_FIRST');
    expect(readTaskCheckpoint(tasksRoot, 'missing-task')).toEqual([]);
  });

  it('rejects unsafe task ids and empty roots', () => {
    const root = tmp();
    expect(() => getCheckpointPaths(root, '../escape')).toThrow();
    expect(() => getCheckpointPaths(root, 'a/b')).toThrow();
    expect(() => getCheckpointPaths(root, '')).toThrow();
    expect(() => getCheckpointPaths('', 'task-1')).toThrow();
  });
});

describe('handoff.md rendering and parsing', () => {
  it('renders exactly three sanitized single-line fields and round-trips', () => {
    const secret = ['runtime', 'secret', 'abc123'].join('_');
    const rendered = renderHandoff({
      done: 'write\nfiles  ',
      blocker: '',
      next: `run tests with api_key=${secret}`,
    });
    const lines = rendered.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('DONE: write files');
    expect(lines[1]).toBe('BLOCKER: none');
    expect(rendered).not.toContain(secret);
    expect(rendered).toContain('[REDACTED]');

    const parsed = parseHandoff(`\uFEFF${rendered.replace(/\n/g, '\r\n')}\r\n\r\n`);
    expect(parsed.ok).toBe(true);
    expect(parsed.issues).toEqual([]);
    expect(parseHandoffFields(rendered)).toEqual(parsed.handoff);
    expect(parseHandoffFields('DONE: a\nBLOCKER: b\nNEXT: c')).toEqual({
      done: 'a',
      blocker: 'b',
      next: 'c',
    });
  });

  it('rejects malformed handoff documents with explicit issues', () => {
    const twoLines = parseHandoff('DONE: a\nBLOCKER: b');
    expect(twoLines.ok).toBe(false);
    expect(twoLines.issues.some((i) => i.code === 'HANDOFF_LINE_COUNT')).toBe(true);

    const extraLine = parseHandoff('DONE: a\nBLOCKER: b\nNEXT: c\nextra');
    expect(extraLine.ok).toBe(false);
    expect(extraLine.issues.some((i) => i.code === 'HANDOFF_LINE_COUNT')).toBe(true);

    const wrongOrder = parseHandoff('DONE: a\nNEXT: c\nBLOCKER: b');
    expect(wrongOrder.ok).toBe(false);
    expect(wrongOrder.issues.some((i) => i.code === 'HANDOFF_INVALID_LINE')).toBe(true);

    const emptyValue = parseHandoff('DONE:\nBLOCKER: b\nNEXT: c');
    expect(emptyValue.ok).toBe(false);
    expect(emptyValue.issues.some((i) => i.code === 'HANDOFF_VALUE_EMPTY')).toBe(true);

    const notText = parseHandoff(123);
    expect(notText.ok).toBe(false);
    expect(notText.issues.some((i) => i.code === 'HANDOFF_NOT_TEXT')).toBe(true);
  });

  it('writes and reads task handoff files', () => {
    const root = tmp();
    const tasksRoot = path.join(root, 'tasks');
    const filePath = writeTaskHandoff(tasksRoot, 'task-2', {
      done: 'completed step 1',
      blocker: 'none',
      next: 'implement step 2',
    });
    expect(fs.readFileSync(filePath, 'utf8').split('\n')).toHaveLength(3);

    const read = readTaskHandoff(tasksRoot, 'task-2');
    expect(read?.ok).toBe(true);
    expect(read?.handoff).toEqual({
      done: 'completed step 1',
      blocker: 'none',
      next: 'implement step 2',
    });
    expect(readTaskHandoff(tasksRoot, 'missing-task')).toBeNull();
  });
});

describe('model family and resume context routing', () => {
  it('normalizes model families independent of provider and date suffixes', () => {
    expect(normalizeModelFamily('openrouter/anthropic/claude-3-5-sonnet-20241022')).toBe(
      'claude-3-5-sonnet',
    );
    expect(normalizeModelFamily('openai/gpt-4o:free')).toBe('gpt-4o');
    expect(isSameModelFamily('claude-sonnet:free', 'claude-sonnet:latest')).toBe(true);
    expect(
      isSameModelFamily(
        { providerId: 'p1', modelId: 'gpt-4o-2024-08-06' },
        { providerId: 'p2', modelId: 'openai/gpt-4o' },
      ),
    ).toBe(true);
    expect(isSameModelFamily('gpt-4o-mini', 'gpt-4o')).toBe(false);
    expect(isSameModelFamily('', 'gpt-4o')).toBe(false);
    expect(isSameModelFamily({ modelFamily: 'custom-family' }, 'Custom.Family')).toBe(true);
  });

  it('replays neutral messages for same-family key/channel switches', () => {
    const messages = [
      { role: 'user', content: 'Do task' },
      {
        role: 'assistant',
        content: 'reading',
        reasoning_content: 'PRIVATE_REASON_XYZ',
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
            thought_signature: 'PRIVATE_SIG_XYZ',
          },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', name: 'read_file', content: 'file content' },
    ] as unknown[];

    const result = buildResumeContext({
      originalTask: 'Do task',
      messages,
      fromModel: { providerId: 'account-a', modelId: 'claude-sonnet-4-20250514' },
      toModel: { providerId: 'account-b', modelId: 'claude-sonnet-4' },
      diskTree: ['b.ts', 'a.ts'],
    });

    expect(result.strategy).toBe('same_family_replay');
    expect(result.sameModelFamily).toBe(true);
    expect(result.sourceFamily).toBe('claude-sonnet-4');
    expect(result.targetFamily).toBe('claude-sonnet-4');
    expect(result.needsLogCompression).toBe(false);
    expect(result.logCompression).toBeUndefined();
    expect(result.messages).toEqual([
      { role: 'user', content: 'Do task' },
      {
        role: 'assistant',
        content: 'reading',
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', name: 'read_file', content: 'file content' },
    ]);
    expect(JSON.stringify(result.messages)).not.toContain('PRIVATE_');
    expect(result.fileTree).toEqual(['a.ts', 'b.ts']);
    expect(result.handoffSource).toBe('missing');
  });

  it('builds a bounded bridge prompt for cross-family switches with handoff and last 3 tool results', () => {
    const messages: unknown[] = [
      { role: 'user', content: 'Implement feature X' },
      { role: 'assistant', content: 'step1', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', name: 'read', content: 'TOOL_RESULT_ONE' },
      { role: 'assistant', content: 'step2', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c2', name: 'read', content: 'TOOL_RESULT_TWO' },
      { role: 'assistant', content: 'step3', tool_calls: [{ id: 'c3', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c3', name: 'read', content: 'TOOL_RESULT_THREE' },
      { role: 'assistant', content: 'step4', tool_calls: [{ id: 'c4', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c4', name: 'read', content: 'TOOL_RESULT_FOUR' },
    ];
    const handoff = { done: 'Implemented X', blocker: 'none', next: 'Run tests' };

    const result = buildResumeContext({
      originalTask: 'Implement feature X',
      messages,
      fromModel: 'anthropic/claude-sonnet-4',
      toModel: 'openai/gpt-4o',
      handoffFields: handoff,
      diskTree: ['src/x.ts', 'src/a.ts', 'src/a.ts', ''],
    });

    expect(result.strategy).toBe('cross_family_bridge');
    expect(result.sameModelFamily).toBe(false);
    expect(result.handoffSource).toBe('provided');
    expect(result.handoff).toEqual(handoff);
    expect(result.needsLogCompression).toBe(false);
    expect(result.logCompression).toBeUndefined();
    expect(result.fileTree).toEqual(['src/a.ts', 'src/x.ts']);
    expect(result.recentToolResults.map((m) => m.content)).toEqual([
      'TOOL_RESULT_TWO',
      'TOOL_RESULT_THREE',
      'TOOL_RESULT_FOUR',
    ]);
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0].role).toBe('system');
    const prompt = String(result.messages[1].content);
    expect(prompt).toContain('Implement feature X');
    expect(prompt).toContain('DONE: Implemented X\nBLOCKER: none\nNEXT: Run tests');
    expect(prompt).toContain('TOOL_RESULT_TWO');
    expect(prompt).toContain('TOOL_RESULT_THREE');
    expect(prompt).toContain('TOOL_RESULT_FOUR');
    expect(prompt).not.toContain('TOOL_RESULT_ONE');
    expect(prompt).toContain('src/a.ts');
    expect(prompt).toContain('src/x.ts');
  });

  it('requests cheap/local log compression when cross-family handoff.md is missing and supports async compressor', async () => {
    const baseInput: ResumeContextInput = {
      originalTask: 'Finish migration',
      messages: [
        { role: 'user', content: 'Finish migration' },
        { role: 'assistant', content: 'Migrated part A', reasoning_content: 'PRIVATE_REASON' },
        { role: 'tool', tool_call_id: 't1', name: 'test_runner', content: 'tests failing at B' },
      ],
      fromModel: 'qwen/qwen3-coder',
      toModel: 'anthropic/claude-sonnet-4',
      diskTree: ['src/b.ts'],
    };

    const fallback = buildResumeContext(baseInput);
    expect(fallback.strategy).toBe('cross_family_compress_logs');
    expect(fallback.needsLogCompression).toBe(true);
    expect(fallback.handoffSource).toBe('mechanical_fallback');
    expect(fallback.handoff).toBeTruthy();
    expect(parseHandoff(renderHandoff(fallback.handoff)).ok).toBe(true);
    expect(fallback.logCompression).toBeTruthy();
    expect(fallback.logCompression?.prompt).toContain('Finish migration');
    expect(fallback.logCompression?.prompt).toContain('DONE:');
    expect(fallback.logCompression?.prompt).toContain('BLOCKER:');
    expect(fallback.logCompression?.prompt).toContain('NEXT:');
    expect(fallback.logCompression?.messages).toHaveLength(2);
    expect(fallback.messages).toHaveLength(2);
    expect(String(fallback.messages[1].content)).toContain('mechanical fallback');

    const calls: unknown[] = [];
    const compressed = await buildResumeContextWithCompressor(baseInput, async (request) => {
      calls.push(request);
      return 'DONE: Migrated part A\nBLOCKER: test B failing\nNEXT: Fix B';
    });
    expect(calls).toHaveLength(1);
    expect(compressed.strategy).toBe('cross_family_bridge');
    expect(compressed.handoffSource).toBe('compressed');
    expect(compressed.needsLogCompression).toBe(false);
    expect(compressed.compressionAttempted).toBe(true);
    expect(compressed.handoff).toEqual({
      done: 'Migrated part A',
      blocker: 'test B failing',
      next: 'Fix B',
    });
    expect(String(compressed.messages[1].content)).toContain(
      'DONE: Migrated part A\nBLOCKER: test B failing\nNEXT: Fix B',
    );
    expect(String(compressed.messages[1].content)).toContain('synthesized from incomplete logs');

    const structured = await buildResumeContextWithCompressor(baseInput, () => ({
      done: 'D2',
      blocker: 'none',
      next: 'N2',
    }));
    expect(structured.handoff).toEqual({ done: 'D2', blocker: 'none', next: 'N2' });
    expect(structured.handoffSource).toBe('compressed');

    const failed = await buildResumeContextWithCompressor(baseInput, async () => {
      throw new Error('compressor offline api_key=runtime_secret_abc123');
    });
    expect(failed.strategy).toBe('cross_family_compress_logs');
    expect(failed.compressionAttempted).toBe(true);
    expect(failed.compressionError).toContain('[REDACTED]');
    expect(failed.compressionError).not.toContain('runtime_secret_abc123');
  });

  it('treats malformed handoff text as missing and enforces prompt/tree bounds', () => {
    const malformed = buildResumeContext({
      originalTask: 'Resume work',
      messages: [{ role: 'user', content: 'Resume work' }],
      fromModel: 'provider-a/model-a',
      toModel: 'provider-b/model-b',
      handoffText: 'DONE: only-one-line',
      diskTree: ['b.ts', 'a.ts'],
    });
    expect(malformed.needsLogCompression).toBe(true);
    expect(malformed.handoffSource).toBe('mechanical_fallback');

    const bounded = buildResumeContext({
      originalTask: `Resume work ${'y'.repeat(3000)}`,
      messages: [{ role: 'user', content: 'x'.repeat(3000) }],
      fromModel: 'provider-a/model-a',
      toModel: 'provider-b/model-b',
      handoffFields: { done: 'd', blocker: 'none', next: 'n' },
      diskTree: ['b.ts', 'a.ts', 'c.ts'],
      maxFileTreeEntries: 1,
      maxPromptChars: 1000,
    });
    expect(bounded.fileTree).toEqual(['a.ts']);
    const userContent = String(bounded.messages[1].content);
    expect(userContent.length).toBeLessThanOrEqual(1000);
    expect(userContent.endsWith('[bridge prompt truncated]')).toBe(true);

    expect(normalizeDiskTree('b.ts\r\na.ts\n\na.ts\n')).toEqual(['a.ts', 'b.ts']);
    expect(normalizeDiskTree(['z.ts', 'a.ts'], 1)).toEqual(['a.ts']);
  });

  it('derives a valid mechanical handoff and bounded compression request from incomplete logs', () => {
    const messages: OrchestratorCheckpointMessage[] = [
      { role: 'user', content: 'Task' },
      { role: 'assistant', content: 'Partial progress' },
      ...Array.from({ length: 12 }, (_, index) => ({
        role: 'tool' as const,
        content: `tool-${index}-${'x'.repeat(1800)}`,
        tool_call_id: `t${index}`,
        name: 'test',
      })),
    ];
    const fallback = deriveMechanicalHandoff(messages);
    expect(parseHandoff(renderHandoff(fallback)).ok).toBe(true);
    const request = buildLogCompressionRequest('Task', messages, ['src/a.ts']);
    expect(request.sourceMessageCount).toBe(14);
    expect(request.truncated).toBe(true);
    expect(request.prompt).toContain('src/a.ts');
    expect(request.prompt.length).toBeLessThan(22000);
    expect(request.messages).toHaveLength(2);
  });
});
