import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HubStateStore } from '../hub/stateStore';

const dirs: string[] = [];
const stores: HubStateStore[] = [];

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-req007-'));
  dirs.push(dir);
  return dir;
}

function makeLogs(count: number, pad: number): string[] {
  return Array.from({ length: count }, (_, index) => `line-${index}-${'x'.repeat(pad)}`);
}

afterEach(() => {
  while (stores.length) stores.pop()!.dispose();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('REQ-007 bounded state store history and compact persistence', () => {
  it('bounds legacy persisted task logs on load and writes compact JSON', () => {
    const dir = makeDir();
    const hubDir = path.join(dir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const statePath = path.join(hubDir, 'hub-state.json');
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
        tasks: [
          {
            taskId: 'legacy-big',
            tool: 'offload_fast_task',
            status: 'completed',
            startedAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            logs: makeLogs(450, 1200),
          },
        ],
      }),
      'utf8',
    );

    const store = new HubStateStore({ dataDir: dir, watch: false, cliReady: true });
    stores.push(store);
    const migrated = store.getState().tasks.find((task) => task.taskId === 'legacy-big')!;
    expect(migrated).toBeTruthy();
    expect(migrated.logs.length).toBeLessThanOrEqual(200);
    expect(migrated.logs.reduce((sum, line) => sum + line.length, 0)).toBeLessThanOrEqual(32_000);
    expect(migrated.logs[migrated.logs.length - 1]).toContain('line-449-');

    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    expect(raw.trimEnd()).toBe(JSON.stringify(parsed));
    const persisted = parsed.tasks.find((task: { taskId: string }) => task.taskId === 'legacy-big');
    expect(persisted.logs).toEqual(migrated.logs);
  });

  it('enforces per-task log count and character budgets on upsertTask and appendTaskLog', () => {
    const dir = makeDir();
    const store = new HubStateStore({ dataDir: dir, watch: false, cliReady: true });
    stores.push(store);
    const now = new Date().toISOString();
    store.upsertTask({
      taskId: 'live-big',
      tool: 'offload_fast_task',
      status: 'running',
      startedAt: now,
      updatedAt: now,
      logs: makeLogs(240, 1500),
    } as never);

    let task = store.getState().tasks.find((item) => item.taskId === 'live-big')!;
    expect(task.logs.length).toBeLessThanOrEqual(200);
    expect(task.logs.reduce((sum, line) => sum + line.length, 0)).toBeLessThanOrEqual(32_000);
    expect(task.logs[task.logs.length - 1]).toContain('line-239-');

    for (let index = 0; index < 28; index += 1) {
      store.appendTaskLog('live-big', `appended-${index}-${'y'.repeat(1500)}`);
    }
    task = store.getState().tasks.find((item) => item.taskId === 'live-big')!;
    expect(task.logs.length).toBeLessThanOrEqual(200);
    expect(task.logs.reduce((sum, line) => sum + line.length, 0)).toBeLessThanOrEqual(32_000);
    expect(task.logs[task.logs.length - 1]).toContain('appended-27-');
    expect(task.logs.some((line) => line.startsWith('line-0-'))).toBe(false);

    // appendTaskLog coalesces bursty writes (250ms debounce); dispose flushes the pending persist.
    store.dispose();
    const persistedRaw = fs.readFileSync(path.join(dir, 'hub', 'hub-state.json'), 'utf8');
    const persistedParsed = JSON.parse(persistedRaw);
    const persistedTask = persistedParsed.tasks.find(
      (item: { taskId: string }) => item.taskId === 'live-big',
    );
    expect(persistedTask.logs).toEqual(task.logs);
    expect(persistedRaw.trimEnd()).toBe(JSON.stringify(persistedParsed));
  });
});
