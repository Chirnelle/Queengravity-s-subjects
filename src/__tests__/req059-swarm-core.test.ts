import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SwarmError,
  SwarmService,
  isSwarmExcludedDriver,
  type SwarmMemberExecutionContext,
} from '../hub/swarm';
import { executeLocalToolCall, getOpenAiToolSchemas } from '../hub/drivers/apiAgentTools';
import { HubStateStore } from '../hub/stateStore';
import { QuotaManager } from '../hub/quota';
import { TaskManager } from '../hub/taskManager';

describe('REQ-059 — Swarm Core Engine & Hard Guardrails', () => {
  it('hard-rejects Swarm creation with 409 SWARM_DISABLED when session toggle is OFF', () => {
    const service = new SwarmService({
      isSwarmEnabled: () => false,
      executeMember: async () => ({ text: 'ok' }),
    });
    expect(() =>
      service.createRun({ sessionId: 's1', title: 'Test', goal: 'Do work' }),
    ).toThrowError(SwarmError);
    try {
      service.createRun({ sessionId: 's1', title: 'Test', goal: 'Do work' });
    } catch (err) {
      expect((err as SwarmError).code).toBe('SWARM_DISABLED');
      expect((err as SwarmError).status).toBe(409);
    }
    const caps = service.getCapabilities('s1');
    expect(caps.enabled).toBe(false);
    expect(caps.hint).toContain('Workhorse');
  });

  it('excludes IDE-type subagents from Swarm mode', () => {
    expect(isSwarmExcludedDriver('ide_cdp')).toBe(true);
    expect(isSwarmExcludedDriver('api_agent', 'ide')).toBe(true);
    expect(isSwarmExcludedDriver('api_agent', 'free')).toBe(false);

    const service = new SwarmService({
      isSwarmEnabled: () => true,
      isIdeProvider: (id) => id === 'trae_local' || id === 'cursor_ide',
      executeMember: async () => ({ text: 'ok' }),
    });
    expect(() =>
      service.createRun({
        sessionId: 's1',
        title: 'IDE Test',
        goal: 'Should reject IDE provider',
        members: [{ name: 'worker1', role: 'Dev', brief: 'Code', provider: 'trae_local' }],
      }),
    ).toThrowError(/excluded from Swarm/);
  });

  it('enforces exclusive write domains when exclusiveWrite=true and allows overlap when false', () => {
    let exclusive = true;
    const service = new SwarmService({
      isSwarmEnabled: () => true,
      getSwarmPolicy: () => ({ exclusiveWrite: exclusive }),
      executeMember: async () => new Promise(() => {}),
    });

    const run = service.createRun({
      sessionId: 's1',
      title: 'Exclusive Test',
      goal: 'Check write isolation',
      members: [{ name: 'w1', role: 'Backend', brief: 'Edit hub', writeDomain: 'src/hub', allowedPaths: ['src/hub/a.ts'] }],
    });

    expect(() =>
      service.addMember(run.runId, {
        name: 'w2',
        role: 'Backend2',
        brief: 'Also edit a.ts',
        writeDomain: 'src/hub',
        allowedPaths: ['src/hub/a.ts'],
      }),
    ).toThrowError(/overlaps active writer/);

    // Non-overlapping path succeeds
    const w3 = service.addMember(run.runId, {
      name: 'w3',
      role: 'Frontend',
      brief: 'Edit hud',
      writeDomain: 'src/hud',
      allowedPaths: ['src/hud/b.ts'],
    });
    expect(w3.name).toBe('w3');
    service.stopRun(run.runId);

    // When exclusiveWrite=false, overlapping paths are allowed
    exclusive = false;
    const run2 = service.createRun({
      sessionId: 's1',
      title: 'Shared Test',
      goal: 'Shared write allowed',
      members: [
        { name: 'w1', role: 'A', brief: 'A', allowedPaths: ['src/hub/a.ts'] },
        { name: 'w2', role: 'B', brief: 'B', allowedPaths: ['src/hub/a.ts'] },
      ],
    });
    expect(run2.members).toHaveLength(2);
    service.stopRun(run2.runId);
  });

  it('enforces all 5 hard guardrails for Subagent helper spawning', () => {
    let allowSpawn = false;
    const service = new SwarmService({
      isSwarmEnabled: () => true,
      getSwarmPolicy: () => ({ allowWorkerSpawn: allowSpawn, maxHelpersPerWorker: 2, maxMembers: 6 }),
      executeMember: async () => new Promise(() => {}),
    });

    const run1 = service.createRun({
      sessionId: 's1',
      title: 'Spawn Disabled',
      goal: 'Block worker spawn',
      members: [{ name: 'lead', role: 'Lead', brief: 'Work', writeDomain: 'src/hub', allowedPaths: ['src/hub/a.ts', 'src/hub/b.ts'] }],
    });
    expect(() =>
      service.addMember(run1.runId, { name: 'h1', role: 'Helper', brief: 'Help' }, 'lead'),
    ).toThrowError(/disabled/);
    service.stopRun(run1.runId);

    allowSpawn = true;
    const run2 = service.createRun({
      sessionId: 's1',
      title: 'Spawn Guardrails',
      goal: 'Verify depth/cap/subset',
      members: [{ name: 'lead', role: 'Lead', brief: 'Work', writeDomain: 'src/hub', allowedPaths: ['src/hub/a.ts', 'src/hub/b.ts'] }],
    });

    // Privilege escalation: bypassPermissions rejected
    expect(() =>
      service.addMember(run2.runId, { name: 'bad1', role: 'H', brief: 'H', permissionMode: 'bypassPermissions' }, 'lead'),
    ).toThrowError(/bypass/);

    // Privilege escalation: write outside parent scope rejected
    expect(() =>
      service.addMember(run2.runId, { name: 'bad2', role: 'H', brief: 'H', readOnly: false, allowedPaths: ['src/hud/x.ts'] }, 'lead'),
    ).toThrowError(/escapes parent/);

    // Valid read-only helper #1 defaults to depth=1, readOnly=true, tier_fast
    const h1 = service.addMember(run2.runId, { name: 'h1', role: 'Scout', brief: 'Read' }, 'lead');
    expect(h1.depth).toBe(1);
    expect(h1.readOnly).toBe(true);
    expect(h1.tier).toBe('tier_fast');

    // Depth=1 helper cannot recursively spawn another helper
    expect(() =>
      service.addMember(run2.runId, { name: 'h1_sub', role: 'Sub', brief: 'Sub' }, 'h1'),
    ).toThrowError(/depth=1/);

    // Valid helper #2 with strict subset write scope succeeds
    const h2 = service.addMember(run2.runId, { name: 'h2', role: 'Patcher', brief: 'Edit b', readOnly: false, allowedPaths: ['src/hub/b.ts'] }, 'lead');
    expect(h2.readOnly).toBe(false);

    // Helper #3 exceeds maxHelpersPerWorker=2
    expect(() =>
      service.addMember(run2.runId, { name: 'h3', role: 'Extra', brief: 'Extra' }, 'lead'),
    ).toThrowError(/helper limit/);

    service.stopRun(run2.runId);
  });

  it('wakes peers via @mention and enforces ping-pong round limit', async () => {
    const turns: string[] = [];
    const service = new SwarmService({
      isSwarmEnabled: () => true,
      getSwarmPolicy: () => ({ maxPingPongRounds: 1, maxMessages: 20 }),
      executeMember: async (ctx: SwarmMemberExecutionContext) => {
        turns.push(`${ctx.member.name}:${ctx.member.turns}`);
        if (ctx.member.name === 'alpha' && ctx.member.turns === 1) {
          ctx.postMessage({ to: ['beta'], kind: 'handoff', text: '@beta please review' });
        }
        return { text: `${ctx.member.name} done` };
      },
    });

    const run = service.createRun({
      sessionId: 's-collab',
      title: 'Collab',
      goal: 'Alpha hands off to Beta',
      members: [
        { name: 'alpha', role: 'Author', brief: 'Write code', readOnly: true },
        { name: 'beta', role: 'Reviewer', brief: 'Review code', readOnly: true },
      ],
    });

    await service.waitForRun(run.runId, { timeoutMs: 2000 });
    await new Promise((r) => setTimeout(r, 30));
    const finalRun = service.getRun(run.runId);
    expect(finalRun?.status).toBe('completed');
    expect(turns).toContain('alpha:1');
    expect(turns).toContain('beta:1');
  });

  it('exposes swarm_post/swarm_read in apiAgentTools only when swarmEnabled is true', async () => {
    const normalTools = getOpenAiToolSchemas(false, { readOnly: true }).map((t: any) => t.function.name);
    expect(normalTools).not.toContain('swarm_post');

    const swarmTools = getOpenAiToolSchemas(false, { readOnly: true, swarmEnabled: true, swarmAllowSpawn: false }).map(
      (t: any) => t.function.name,
    );
    expect(swarmTools).toContain('swarm_post');
    expect(swarmTools).toContain('swarm_read');
    expect(swarmTools).not.toContain('swarm_spawn_helper');

    const posted: string[] = [];
    const res = await executeLocalToolCall(
      { name: 'swarm_post', args: { to: ['beta'], kind: 'update', text: 'hello beta' } },
      {
        cwd: process.cwd(),
        allowShell: false,
        modifiedFiles: new Set(),
        readOnly: true,
        swarm: {
          runId: 'swarm-1',
          memberName: 'alpha',
          postMessage: (m) => {
            posted.push(`${m.kind}:${m.text}`);
            return { seq: 1, from: 'alpha', to: m.to, kind: m.kind, text: m.text };
          },
          readMessages: () => [{ seq: 1, from: 'alpha', to: ['beta'], kind: 'update', text: 'hi' }],
        },
      },
    );
    expect(res.ok).toBe(true);
    expect(posted).toEqual(['update:hello beta']);
  });

  it('forwards request.swarm through TaskManager to runApiAgentTask and skips IDE providers', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-req059-e2e-'));
    const store = new HubStateStore({ dataDir: tmpDir });
    try {
      const seenTools: string[][] = [];
      let callCount = 0;
      const mockFetch = (async (_url: string, init?: RequestInit) => {
        callCount += 1;
        const parsed = JSON.parse(String(init?.body || '{}')) as { tools?: Array<{ function?: { name?: string } }> };
        seenTools.push((parsed.tools ?? []).map((t) => t.function?.name || ''));
        if (callCount === 1) {
          // Turn 1: @alpha calls swarm_post to wake @beta
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'tc-1',
                        type: 'function',
                        function: {
                          name: 'swarm_post',
                          arguments: JSON.stringify({ to: ['beta'], kind: 'handoff', text: '@beta check this' }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Swarm member completed cleanly.' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      store.addProvider({
        id: 'mock_swarm_api',
        label: 'Mock Swarm API',
        kind: 'api',
        apiFormat: 'openai',
        baseUrl: 'https://mock.swarm.local/v1',
        apiKey: 'sk-mock-swarm-key',
        models: ['mock-model'],
      } as never);

      const quota = new QuotaManager({ store, hubDir: path.join(tmpDir, 'hub') });
      const tasks = new TaskManager({ store, quota, fetch: mockFetch });

      const service = new SwarmService({
        isSwarmEnabled: () => true,
        executeMember: async (ctx) => {
          const res = await tasks.runDelegate({
            prompt: ctx.prompt,
            cwd: tmpDir,
            engine: 'mock_swarm_api',
            readOnly: ctx.member.readOnly,
            excludeIdeProviders: true,
            swarm: {
              runId: ctx.runId,
              memberName: ctx.member.name,
              postMessage: ctx.postMessage,
              readMessages: ctx.readMessages,
            },
          });
          return { text: res.text, sessionId: res.sessionId, provider: res.provider };
        },
      });

      const run = service.createRun({
        sessionId: 's-e2e',
        title: 'E2E Swarm Bridge',
        goal: 'Verify TaskManager forwards swarm_post to apiAgent',
        cwd: tmpDir,
        members: [
          { name: 'alpha', role: 'Author', brief: 'Hand off to beta', readOnly: true },
          { name: 'beta', role: 'Reviewer', brief: 'Review alpha', readOnly: true },
        ],
      });

      await service.waitForRun(run.runId, { timeoutMs: 3000 });
      await new Promise((r) => setTimeout(r, 50));
      const finalRun = service.getRun(run.runId);
      expect(finalRun?.status).toBe('completed');
      expect(seenTools.length).toBeGreaterThanOrEqual(2);
      expect(seenTools[0]).toContain('swarm_post');
      expect(seenTools[0]).toContain('swarm_read');
      expect(finalRun?.recentMessages.some((m) => m.from === 'alpha' && m.kind === 'handoff' && m.to.includes('beta'))).toBe(true);
    } finally {
      store.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
