import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildQoderCliArgs,
  buildTraeCliArgs,
  classifyQoderTraeCliError,
  isQoderTraeProviderId,
  parseQoderTraeOutput,
  runQoderTraeCliTask,
} from '../hub/drivers/qoderTraeCli';
import { ProviderAccountStore } from '../hub/providers/accounts';
import { createDefaultProvidersConfig } from '../hub/config';
import { renderHubPanel, renderOverviewPanel } from '../hud/providerCards';
import type { HubPublicSnapshot } from '../hub/types';

const roots: string[] = [];

function tempDir(prefix = 'agy-qoder-trae-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  while (roots.length) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe('REQ-025 — Qoder & Trae CLI driver, local login snapshot, and unified HUD', () => {
  it('registers qoder-cn, qoder-global, trae-cn, and trae-global as built-in CLI providers', () => {
    const cfg = createDefaultProvidersConfig();
    const ids = cfg.providers.map((p) => p.id);
    for (const id of ['qoder-cn', 'qoder-global', 'trae-cn', 'trae-global']) {
      expect(ids).toContain(id);
      expect(isQoderTraeProviderId(id)).toBe(true);
      const p = cfg.providers.find((x) => x.id === id)!;
      expect(p.driver).toBe('cli_subagent');
    }
  });

  it('builds exact non-interactive CLI args for qodercli and trae-cli exec', () => {
    const qArgs = buildQoderCliArgs({
      providerId: 'qoder-cn',
      prompt: 'hi',
      model: 'qoder-pro',
      cwd: '/tmp/work',
      configDir: '/tmp/prof',
      sessionId: 'sess-q1',
      mode: 'delegate',
      permissionMode: 'bypassPermissions',
    });
    expect(qArgs).toContain('-p');
    expect(qArgs).toContain('-o');
    expect(qArgs).toContain('json');
    expect(qArgs).toContain('--config-dir');
    expect(qArgs).toContain('/tmp/prof');
    expect(qArgs).toContain('--permission-mode');
    expect(qArgs).toContain('bypass_permissions');
    expect(qArgs).toContain('-r');
    expect(qArgs).toContain('sess-q1');

    const tArgs = buildTraeCliArgs({
      providerId: 'trae-cn',
      prompt: 'hi',
      model: 'trae-pro',
      cwd: '/tmp/work',
      mode: 'offload',
      permissionMode: 'auto',
    });
    expect(tArgs[0]).toBe('exec');
    expect(tArgs).toContain('-C');
    expect(tArgs).toContain('/tmp/work');
    // `auto` maps to the native permission mode (mutually exclusive with `-s`).
    expect(tArgs).toContain('--permission-mode');
    expect(tArgs).toContain('auto');
    expect(tArgs).not.toContain('-s');
    expect(tArgs[tArgs.length - 1]).toBe('-');
  });

  it('parses JSON/NDJSON and plain-text outputs and classifies CLI errors', () => {
    const jsonOut = parseQoderTraeOutput(
      'log line\n{"result":"Done!","session_id":"s-123","model":"q-1","usage":{"input_tokens":10,"output_tokens":20}}',
    );
    expect(jsonOut.text).toBe('Done!');
    expect(jsonOut.sessionId).toBe('s-123');
    expect(jsonOut.tokens).toEqual({ input: 10, output: 20, total: 30 });

    const plainOut = parseQoderTraeOutput('Plain answer', 'fallback-m');
    expect(plainOut.text).toBe('Plain answer');
    expect(plainOut.model).toBe('fallback-m');

    expect(classifyQoderTraeCliError(1, '', '401 Unauthorized: not logged in', 'qoder').code).toBe('AUTH_REQUIRED');
    expect(classifyQoderTraeCliError(1, '', '429 Too Many Requests', 'trae').code).toBe('RATE_LIMITED');
    expect(classifyQoderTraeCliError(1, '', 'Quota exhausted', 'qoder').code).toBe('QUOTA_EXHAUSTED');
  });

  it('imports local Qoder & Trae login files atomically with SHA-256 verification and resolves CLI env', () => {
    const root = tempDir();
    const fakeHome = path.join(root, 'home');
    const fakeAppData = path.join(root, 'appdata');
    const hubDir = path.join(root, 'hub');

    fs.mkdirSync(path.join(fakeHome, '.qoder-cn', '.auth'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.qoder-cn', '.auth', 'user'), '{"u":"cn"}', 'utf8');
    fs.writeFileSync(path.join(fakeHome, '.qoder-cn', '.auth', 'machine_id'), 'mid-1234567890123456', 'utf8');

    fs.mkdirSync(path.join(fakeHome, '.trae-cn'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.trae-cn', 'auth.json'), '{"jwt":"mock"}', 'utf8');

    const store = new ProviderAccountStore({ hubDir });
    const env = { USERPROFILE: fakeHome, HOME: fakeHome, APPDATA: fakeAppData };

    const qRes = store.importLocalLoginSnapshot('qoder-cn', { env });
    expect(qRes.copiedFiles).toEqual(['.auth/user', '.auth/machine_id']);
    expect(fs.existsSync(path.join(qRes.profileDir, 'snapshot-manifest.json'))).toBe(true);
    const qEnv = store.resolveAccountCliEnv('qoder-cn');
    expect(qEnv.hasProfileAuth).toBe(true);
    expect(qEnv.configDir).toBe(qRes.profileDir);

    const tRes = store.importLocalLoginSnapshot('trae-cn', { env });
    expect(tRes.copiedFiles).toEqual(['auth.json']);
    const tEnv = store.resolveAccountCliEnv('trae-cn');
    expect(tEnv.hasProfileAuth).toBe(true);
    expect(tEnv.traeHome).toBe(tRes.profileDir);
  });

  it('executes a real stub CLI binary with stdin prompt and anti-recursion env', async () => {
    const root = tempDir();
    const stubScript = path.join(root, process.platform === 'win32' ? 'fake-qoder.cmd' : 'fake-qoder.sh');
    if (process.platform === 'win32') {
      fs.writeFileSync(
        stubScript,
        `@echo off\r\nnode -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>console.log(JSON.stringify({result:'echo:'+d.trim()+'|depth='+process.env.AGY_DELEGATION_DEPTH,session_id:'s-ok',usage:{input_tokens:5,output_tokens:7}})))"\r\n`,
        'utf8',
      );
    } else {
      fs.writeFileSync(
        stubScript,
        `#!/bin/sh\nnode -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>console.log(JSON.stringify({result:'echo:'+d.trim()+'|depth='+process.env.AGY_DELEGATION_DEPTH,session_id:'s-ok',usage:{input_tokens:5,output_tokens:7}})))"\n`,
        { mode: 0o755 },
      );
    }
    const res = await runQoderTraeCliTask({
      providerId: 'qoder-cn',
      prompt: 'hello-qoder',
      mode: 'offload',
      binaryOverride: stubScript,
      cwd: root,
    });
    expect(res.text).toContain('echo:hello-qoder');
    expect(res.text).toContain('depth=1');
    expect(res.sessionId).toBe('s-ok');
    expect(res.tokens).toEqual({ input: 5, output: 7, total: 12 });
  });

  it('collapses Qoder CN/Global and Trae CN/Global into unified Overview rows with region switchers', () => {
    const snapshot = {
      version: 1,
      providers: [
        { id: 'qoder-cn', label: 'Qoder CN', driver: 'cli_subagent', configured: true, models: [{ id: 'qoder-default' }] },
        { id: 'qoder-global', label: 'Qoder Global', driver: 'cli_subagent', configured: true, models: [{ id: 'qoder-default' }] },
        { id: 'trae-cn', label: 'Trae CN', driver: 'cli_subagent', configured: true, models: [{ id: 'trae-default' }] },
        { id: 'trae-global', label: 'Trae Global', driver: 'cli_subagent', configured: true, models: [{ id: 'trae-default' }] },
      ],
      state: {
        routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
        tasks: [],
        quotas: {},
        cooldowns: {},
        disabledProviders: [],
        providerSettings: {},
        ui: { pinnedSlots: [] },
      },
      activeSubagents: [],
      providerAccounts: {
        'qoder-cn': [{ accountKey: 'qoder:cn:default', providerId: 'qoder-cn', accountId: 'default', label: 'CN Main', active: true }],
      },
    } as unknown as HubPublicSnapshot;

    const overviewHtml = renderOverviewPanel({
      snapshot,
      stats: null,
      selectedProviderId: 'overview',
      now: Date.now(),
    });
    expect((overviewHtml.match(/class="agy-hub-prov-name">Qoder</g) || []).length).toBe(1);
    expect((overviewHtml.match(/class="agy-hub-prov-name">Trae</g) || []).length).toBe(1);

    const qoderHtml = renderHubPanel({
      snapshot,
      stats: null,
      selectedProviderId: 'qoder-cn',
      now: Date.now(),
    });
    expect(qoderHtml).toContain('<div class="agy-hub-panel-body" data-agy-cli-template="true"><div class="agy-hub-wb-switch"');
    expect(qoderHtml).toContain('data-agy-region-switch="qoder"');
    expect(qoderHtml).toContain('data-agy-hub-value="qoder-cn"');
    expect(qoderHtml).toContain('data-agy-hub-value="qoder-global"');
    expect(qoderHtml).toContain('data-agy-hub-control="provider-import-local"');
    expect(qoderHtml).toContain('data-agy-hub-control="provider-checkin"');
    expect(qoderHtml).toContain('data-agy-hub-control="provider-cli-probe"');

    const traeHtml = renderHubPanel({
      snapshot,
      stats: null,
      selectedProviderId: 'trae-cn',
      now: Date.now(),
    });
    expect(traeHtml).toContain('data-agy-region-switch="trae"');
    expect(traeHtml).toContain('data-agy-hub-value="trae-cn"');
    expect(traeHtml).toContain('data-agy-hub-value="trae-global"');
    expect(traeHtml).toContain('data-agy-region-active="cn"');

    const traeGlobalHtml = renderHubPanel({
      snapshot,
      stats: null,
      selectedProviderId: 'trae-global',
      now: Date.now(),
    });
    expect(traeGlobalHtml).toContain('data-agy-region-switch="trae"');
    expect(traeGlobalHtml).toContain('data-agy-hub-value="trae-cn"');
    expect(traeGlobalHtml).toContain('data-agy-hub-value="trae-global"');
    expect(traeGlobalHtml).toContain('data-agy-region-active="global"');

    const priorityHtml = renderHubPanel({
      snapshot,
      stats: null,
      selectedProviderId: 'overview',
      priorityModalOpen: true,
      now: Date.now(),
    });
    expect(priorityHtml).toContain('data-agy-hub-provider="trae-cn"');
    expect(priorityHtml).toContain('data-agy-hub-provider="trae-global"');
    expect(priorityHtml).toContain('<span class="agy-hub-priority-name">Trae CN</span>');
    expect(priorityHtml).toContain('<span class="agy-hub-priority-name">Trae Global</span>');

    // Generic future single-region CLI provider uses the same unified CLI template without a region switch.
    const genericCliSnapshot = {
      ...snapshot,
      providers: [
        ...snapshot.providers,
        { id: 'codex-cli', label: 'Codex CLI', driver: 'cli_subagent', configured: true, models: [{ id: 'codex-1' }] },
      ],
    } as unknown as HubPublicSnapshot;
    const genericHtml = renderHubPanel({
      snapshot: genericCliSnapshot,
      stats: null,
      selectedProviderId: 'codex-cli',
      now: Date.now(),
    });
    expect(genericHtml).toContain('data-agy-cli-template="true"');
    expect(genericHtml).not.toContain('data-agy-region-switch=');
  });
});
