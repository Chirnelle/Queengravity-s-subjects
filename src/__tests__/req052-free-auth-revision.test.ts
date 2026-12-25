import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createHubRuntime, type HubRuntime } from '../hub/index';

const tempDirs: string[] = [];
const runtimes: HubRuntime[] = [];

function makeTempDir(prefix = 'req052-t4a-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (runtimes.length) {
    const runtime = runtimes.pop()!;
    try {
      runtime.freeProviderAuth?.dispose();
    } catch {
      /* ignore */
    }
    try {
      await runtime.stop();
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('REQ-052 Ticket 4A freeAuthSession snapshot revision', () => {
  it('bumps snapshot revision for freeAuthSession phase/session changes and not otherwise', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 500 }));
    const runtime = await createHubRuntime({
      dataDir: makeTempDir(),
      port: 0,
      host: '127.0.0.1',
      cliReady: false,
      watch: false,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    runtimes.push(runtime);

    const before = runtime.getPublicSnapshot();
    expect(before.freeAuthSession).toBeUndefined();
    expect(Number.isFinite(before.revision)).toBe(true);

    const started = await runtime.freeProviderAuth!.start('openrouter_free');
    expect(started.ok).toBe(true);
    expect(started.session?.sessionId).toBeTruthy();

    const mid = runtime.getPublicSnapshot();
    expect(mid.freeAuthSession?.providerId).toBe('openrouter_free');
    expect(mid.revision).toBeGreaterThan(before.revision);

    const cancelled = runtime.freeProviderAuth!.cancel(started.session!.sessionId);
    expect(cancelled.ok).toBe(true);
    const after = runtime.getPublicSnapshot();
    expect(after.freeAuthSession?.phase).toBe('cancelled');
    expect(after.revision).toBeGreaterThan(mid.revision);

    const after2 = runtime.getPublicSnapshot();
    expect(after2.revision).toBe(after.revision);

    const sessionJson = JSON.stringify(after.freeAuthSession);
    expect(sessionJson).not.toMatch(/"(apiKey|api_key|code|verifier)"\s*:/i);
    expect(sessionJson).not.toMatch(/(apiKey|api_key|code_verifier|pkceVerifier|verifier)/i);
  });
});
