import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { readRuntimeFile, writeRuntimeFile } from '../hub/stateStore';

const tempDirs: string[] = [];
const runtimes: HubRuntime[] = [];

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    try {
      await rt.stop();
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Single-Authority Hub Runtime (Desktop takes precedence over daemon)', () => {
  it('writes owner=desktop on attachToExternalServer and prevents daemon from stealing runtime.json', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-single-auth-'));
    tempDirs.push(dataDir);
    const hubDir = path.join(dataDir, 'hub');

    const desktopRt = await createHubRuntime({ dataDir, attachToExternalServer: true });
    runtimes.push(desktopRt);
    const bound = desktopRt.bindRuntimePort(45123);
    expect(bound.owner).toBe('desktop');
    expect(readRuntimeFile(hubDir)?.owner).toBe('desktop');
    expect(readRuntimeFile(hubDir)?.port).toBe(45123);

    // Simulate a live desktop Hub owned by another PID so daemon yields instead of overwriting.
    writeRuntimeFile(hubDir, {
      version: 1,
      port: 45123,
      pid: process.ppid || 1,
      instance: bound.instance,
      token: bound.token,
      owner: 'desktop',
    });

    const daemonRt = await createHubRuntime({ dataDir, attachToExternalServer: false, port: 0 });
    runtimes.push(daemonRt);
    const afterDaemon = readRuntimeFile(hubDir);
    expect(afterDaemon?.owner).toBe('desktop');
    expect(afterDaemon?.port).toBe(45123);
  });
});
