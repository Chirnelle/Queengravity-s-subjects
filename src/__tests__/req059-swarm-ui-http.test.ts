import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { handleHubRequest } from '../hub/httpRoutes';
import { HubStateStore } from '../hub/stateStore';
import { createFloatingHub } from '../hud/floatingHub';
import { renderOverviewPanel, renderRoutingStrip } from '../hud/overviewPanel';
import { HUD_CSS } from '../hud/styles';
import type { HubPublicSnapshot } from '../hud/types';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const mcpSchemaPromise = import('../../scripts/hub-mcp-schema.mjs');
const mcpInstallPromise = import('../../scripts/hub-mcp-install.mjs');

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('REQ-059 — Swarm Per-Session Settings, HUD Card/Modal, and MCP Schema', () => {
  it('isolates Swarm toggle and policy switches independently per conversation session', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-req059-'));
    tempDirs.push(dir);
    const store = new HubStateStore({ dataDir: dir });
    try {
      expect(store.getSessionSwarmSettings('conv-a')).toEqual({
        enabled: false,
        exclusiveWrite: true,
        allowWorkerSpawn: false,
      });

      store.setSessionSwarmSettings('conv-a', { enabled: true, exclusiveWrite: false, allowWorkerSpawn: true });
      expect(store.getSessionSwarmSettings('conv-a')).toEqual({
        enabled: true,
        exclusiveWrite: false,
        allowWorkerSpawn: true,
      });
      // Session B remains unaffected
      expect(store.getSessionSwarmSettings('conv-b')).toEqual({
        enabled: false,
        exclusiveWrite: true,
        allowWorkerSpawn: false,
      });
    } finally {
      store.dispose();
    }
  });

  it('renders Swarm toggle right of Workhorse, Swarm card above Task drawer, and scrollable Swarm modal', () => {
    const snap = {
      version: 1,
      providers: [],
      tiers: {},
      cliReady: true,
      state: {
        version: 1,
        updatedAt: new Date().toISOString(),
        routing: { allowAgentPickEngine: true, lockedTarget: null },
        tasks: [{ taskId: 't1', title: 'Task 1', status: 'running', logs: [], createdAt: '', updatedAt: '' }],
        sessionSettings: {
          'conv-a': {
            swarmEnabled: true,
            swarmExclusiveWrite: true,
            swarmAllowWorkerSpawn: false,
            updatedAt: Date.now(),
          },
        },
      },
      swarm: {
        activeRuns: [
          {
            runId: 'swarm-1234',
            sessionId: 'conv-a',
            title: 'Feature Swarm',
            goal: 'Build backend and HUD in parallel',
            status: 'running',
            policy: { exclusiveWrite: true, allowWorkerSpawn: false, maxParallel: 3, maxMembers: 6, maxMessages: 24 },
            messageCount: 3,
            maxMessages: 24,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            members: [
              {
                name: 'backend',
                role: 'API Dev',
                provider: 'groq_free',
                tier: 'tier_standard',
                depth: 0,
                readOnly: false,
                writeDomain: 'src/hub',
                allowedPaths: ['src/hub/a.ts'],
                status: 'working',
                currentActivity: 'Implementing HTTP routes',
                turns: 1,
                updatedAt: Date.now(),
              },
            ],
            recentMessages: [],
          },
        ],
        recentRuns: [],
      },
    } as unknown as HubPublicSnapshot;

    // 1. Toggle placed right of Workhorse in routing strip, independent per session
    const stripA = renderRoutingStrip(snap, 'conv-a');
    const stripB = renderRoutingStrip(snap, 'conv-b');
    expect(stripA.indexOf('Workhorse')).toBeGreaterThan(-1);
    expect(stripA.indexOf('data-agy-hub-control="swarm-toggle"')).toBeGreaterThan(stripA.indexOf('Workhorse'));
    expect(stripA).toContain('Swarm ON');
    expect(stripB).toContain('Swarm OFF');

    // 2. Swarm card placed above Task drawer with both switches + modal trigger
    const panelHtml = renderOverviewPanel({
      stats: null,
      snapshot: snap,
      subagentConfig: null,
      now: Date.now(),
      activeSessionId: 'conv-a',
      swarmModalOpen: true,
      taskDrawerHtml: '<section data-test-task-drawer="1">Tasks</section>',
    });
    const swarmCardIdx = panelHtml.indexOf('data-agy-hub-card="swarm"');
    const taskDrawerIdx = panelHtml.indexOf('data-test-task-drawer="1"');
    expect(swarmCardIdx).toBeGreaterThan(-1);
    expect(taskDrawerIdx).toBeGreaterThan(swarmCardIdx);
    expect(panelHtml).toContain('data-agy-hub-control="swarm-exclusive-write"');
    expect(panelHtml).toContain('data-agy-hub-control="swarm-allow-spawn"');
    expect(panelHtml).toContain('data-agy-hub-control="swarm-modal-open"');

    // 3. Scrollable Swarm modal shows active runs and what each subagent is doing
    expect(panelHtml).toContain('data-agy-swarm-modal="open"');
    expect(panelHtml).toContain('data-agy-swarm-list="true"');
    expect(panelHtml).toContain('@backend');
    expect(panelHtml).toContain('Implementing HTTP routes');
    expect(panelHtml).toContain('data-agy-hub-control="swarm-stop-run"');
    expect(HUD_CSS).toContain('.agy-swarm-list{');
    expect(HUD_CSS).toContain('overflow-y:auto');
  });

  it('registers swarm_control in MCP orchestrator schema with clear judgment criteria', async () => {
    const schema = await mcpSchemaPromise;
    expect(schema.HUB_ORCHESTRATOR_TOOL_NAMES).toContain('swarm_control');
    const tools = schema.buildOrchestratorTools(null);
    const swarmTool = tools.find((t: { name: string }) => t.name === 'swarm_control');
    expect(swarmTool).toBeDefined();
    expect(swarmTool.description).toContain('409 SWARM_DISABLED');
    expect(swarmTool.description).toContain('Workhorse');
    expect(swarmTool.description).toContain('IDE-type subagents are excluded');
  });

  it('toggles Swarm ON -> OFF, Exclusive Write ON -> OFF -> ON, Allow Spawn OFF -> ON -> OFF, and Modal open/close in live DOM', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-req059-dom-'));
    tempDirs.push(dir);
    const store = new HubStateStore({ dataDir: dir });
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    let revision = 1;
    const makeSnap = (): HubPublicSnapshot => {
      revision += 1;
      const base = store.getPublicSnapshot() as unknown as HubPublicSnapshot;
      return { ...base, revision, swarm: { activeRuns: [], recentRuns: [] } };
    };
    const ipc = {
      on: () => {},
      removeListener: () => {},
      invoke: async (channel: string, ...args: unknown[]) => {
        if (channel === 'hub:get-state') return makeSnap();
        if (channel === 'hub:swarm-action') {
          const [action, payload] = args as [string, Record<string, unknown>];
          const sid = String(payload?.sessionId || 'default');
          if (action === 'set-enabled') {
            store.setSessionSwarmSettings(sid, { enabled: payload.enabled === true });
          } else if (action === 'set-policy') {
            store.setSessionSwarmSettings(sid, {
              ...(typeof payload.exclusiveWrite === 'boolean' ? { exclusiveWrite: payload.exclusiveWrite } : {}),
              ...(typeof payload.allowWorkerSpawn === 'boolean' ? { allowWorkerSpawn: payload.allowWorkerSpawn } : {}),
            });
          }
          return { success: true, ok: true, snapshot: makeSnap() };
        }
        return {};
      },
    };

    const hub = createFloatingHub({
      document: dom.window.document,
      window: dom.window as unknown as Window,
      ipc,
    });
    try {
      hub.setStats({
        balance: 0,
        sessionTokens: 0,
        totalTokens: 0,
        requests: 0,
        isAvailable: true,
      } as never);
      hub.setSnapshot(makeSnap());
      hub.badge?.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 25));

      const root = hub.popover!;
      const clickEl = (el: HTMLElement | null) => {
        expect(el).toBeTruthy();
        el!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      };
      const overviewBtn = root.querySelector<HTMLElement>(
        'button.agy-hub-keystone[data-agy-hub-control="select-provider"][data-agy-hub-value="overview"]',
      );
      if (overviewBtn) {
        clickEl(overviewBtn);
        await new Promise((r) => setTimeout(r, 20));
      }
      const getSwarmBtn = () => root.querySelector<HTMLButtonElement>('[data-agy-hub-control="swarm-toggle"]');
      const getExclBtn = () => root.querySelector<HTMLButtonElement>('[data-agy-hub-control="swarm-exclusive-write"]');
      const getSpawnBtn = () => root.querySelector<HTMLButtonElement>('[data-agy-hub-control="swarm-allow-spawn"]');

      // Swarm toggle: OFF -> ON -> OFF
      expect(getSwarmBtn()?.textContent).toContain('Swarm OFF');
      clickEl(getSwarmBtn());
      await new Promise((r) => setTimeout(r, 30));
      expect(getSwarmBtn()?.textContent).toContain('Swarm ON');
      expect(getSwarmBtn()?.getAttribute('aria-pressed')).toBe('true');

      clickEl(getSwarmBtn());
      await new Promise((r) => setTimeout(r, 30));
      expect(getSwarmBtn()?.textContent).toContain('Swarm OFF');
      expect(getSwarmBtn()?.getAttribute('aria-pressed')).toBe('false');

      // Exclusive write switch: ON -> OFF -> ON
      expect(getExclBtn()?.textContent).toContain('ON');
      clickEl(getExclBtn());
      await new Promise((r) => setTimeout(r, 30));
      expect(getExclBtn()?.textContent).toContain('OFF');
      clickEl(getExclBtn());
      await new Promise((r) => setTimeout(r, 30));
      expect(getExclBtn()?.textContent).toContain('ON');

      // Allow worker spawn switch: OFF -> ON -> OFF
      expect(getSpawnBtn()?.textContent).toContain('OFF');
      clickEl(getSpawnBtn());
      await new Promise((r) => setTimeout(r, 30));
      expect(getSpawnBtn()?.textContent).toContain('ON');
      clickEl(getSpawnBtn());
      await new Promise((r) => setTimeout(r, 30));
      expect(getSpawnBtn()?.textContent).toContain('OFF');

      // Swarm list modal open -> close
      clickEl(root.querySelector<HTMLButtonElement>('[data-agy-hub-control="swarm-modal-open"]'));
      await new Promise((r) => setTimeout(r, 20));
      expect(root.querySelector('[data-agy-swarm-modal="open"]')).not.toBeNull();
      clickEl(root.querySelector<HTMLButtonElement>('[data-agy-hub-control="swarm-modal-close"]'));
      await new Promise((r) => setTimeout(r, 20));
      expect(root.querySelector('[data-agy-swarm-modal="open"]')).toBeNull();
    } finally {
      hub.destroy();
      store.dispose();
    }
  });

  it('migrates an older 15-tool hub-mcp-install manifest in-place to include swarm_control without INVALID_STATE', async () => {
    const { configureHubMcp } = await mcpInstallPromise;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-req059-mcp-mig-'));
    tempDirs.push(root);
    const config = path.join(root, 'mcp_config.json');
    const dataDir = path.join(root, 'antigravity');
    fs.writeFileSync(config, '{}\n', 'utf8');

    const initial = configureHubMcp({ config, dataDir, action: 'apply', skipPlugin: true });
    expect(initial).toMatchObject({ applied: true, status: 'configured' });

    // Downgrade both mcp_config.json and installer state.json to an older 15-tool manifest missing swarm_control
    const statePath = path.join(`${config}.antigravity-subagent-hub`, 'state.json');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const oldServer = {
      ...state.server,
      enabledTools: (state.server.enabledTools as string[]).filter((t) => t !== 'swarm_control'),
      tools: Object.fromEntries(
        Object.entries(state.server.tools as Record<string, unknown>).filter(([k]) => k !== 'swarm_control'),
      ),
    };
    expect(oldServer.enabledTools).not.toContain('swarm_control');

    const cfgJson = JSON.parse(fs.readFileSync(config, 'utf8'));
    cfgJson.mcpServers['subagent-hub'] = oldServer;
    const downgradedBytes = Buffer.from(JSON.stringify(cfgJson, null, 2) + '\n', 'utf8');
    fs.writeFileSync(config, downgradedBytes);

    state.server = oldServer;
    state.patchedHash = createHash('sha256').update(downgradedBytes).digest('hex');
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8');

    // status should not throw INVALID_STATE
    expect(configureHubMcp({ config, dataDir, action: 'status', skipPlugin: true })).toMatchObject({
      applied: true,
      status: 'configured',
    });

    // apply should migrate in-place to include swarm_control
    const migrated = configureHubMcp({ config, dataDir, action: 'apply', skipPlugin: true });
    expect(migrated).toMatchObject({ applied: true, status: 'configured', migrated: true });

    const updatedCfg = JSON.parse(fs.readFileSync(config, 'utf8'));
    expect(updatedCfg.mcpServers['subagent-hub'].enabledTools).toContain('swarm_control');
    expect(updatedCfg.mcpServers['subagent-hub'].tools.swarm_control).toEqual({ eager: true });

    const updatedState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(updatedState.server.enabledTools).toContain('swarm_control');
    expect(updatedState.patchedHash).toBe(
      createHash('sha256').update(fs.readFileSync(config)).digest('hex'),
    );

    // Subsequent apply is a no-op
    expect(configureHubMcp({ config, dataDir, action: 'apply', skipPlugin: true })).toMatchObject({
      applied: true,
      status: 'unchanged',
    });
  });

  it('resolves sessionless /_hub/orchestrator/capabilities and /_hub/swarm/status to a single Swarm-enabled session', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-req059-caps-'));
    tempDirs.push(dir);

    const invokeRoute = async (store: HubStateStore, pathname: string) => {
      const req: any = Readable.from([]);
      req.method = 'GET';
      req.url = pathname;
      req.headers = { authorization: 'Bearer test-token' };
      let status = 0;
      let text = '';
      const res: any = {
        writableEnded: false,
        destroyed: false,
        writeHead(code: number) {
          status = code;
          return this;
        },
        end(chunk?: unknown) {
          if (chunk !== undefined) text += String(chunk);
          this.writableEnded = true;
        },
      };
      const swarm = {
        getCapabilities: (sid: string) => ({
          ...store.getSessionSwarmSettings(sid),
          activeRunCount: 0,
          maxParallel: 3,
          maxMembers: 6,
        }),
        getPublicSnapshot: () => ({ activeRuns: [], recentRuns: [] }),
      } as any;
      const orchestrator = {
        getCapabilities: () => ({
          ok: true,
          architecture: { mode: 'demiurge' },
          tiers: {},
        }),
      } as any;
      const handled = handleHubRequest(req, res, {
        token: 'test-token',
        store,
        tasks: { getBusyChannels: () => [] } as any,
        orchestrator,
        swarm,
      });
      expect(handled).toBe(true);
      await new Promise((r) => setImmediate(r));
      return { status, body: JSON.parse(text) };
    };

    // 1. In-memory lastActiveSessionId path
    const store1 = new HubStateStore({ dataDir: dir });
    try {
      store1.setSessionSwarmSettings('conv-solo', { enabled: true });
      expect(store1.getLastActiveSessionId()).toBe('conv-solo');
      expect(store1.getSwarmEnabledSessions()).toEqual(['conv-solo']);

      const res1 = await invokeRoute(store1, '/_hub/orchestrator/capabilities');
      expect(res1.status).toBe(200);
      expect(res1.body.swarm).toMatchObject({
        enabled: true,
        resolvedSessionId: 'conv-solo',
        swarmEnabledSessions: ['conv-solo'],
      });
    } finally {
      store1.dispose();
    }

    // 2. Fresh store reloaded from disk (lastActiveSessionId === null -> sole Swarm-enabled session fallback)
    const store2 = new HubStateStore({ dataDir: dir });
    try {
      expect(store2.getLastActiveSessionId()).toBeNull();
      expect(store2.getSwarmEnabledSessions()).toEqual(['conv-solo']);

      const capsRes = await invokeRoute(store2, '/_hub/orchestrator/capabilities');
      expect(capsRes.status).toBe(200);
      expect(capsRes.body.swarm).toMatchObject({
        enabled: true,
        resolvedSessionId: 'conv-solo',
        swarmEnabledSessions: ['conv-solo'],
      });

      const statusRes = await invokeRoute(store2, '/_hub/swarm/status');
      expect(statusRes.status).toBe(200);
      expect(statusRes.body.capabilities).toMatchObject({
        enabled: true,
        resolvedSessionId: 'conv-solo',
        swarmEnabledSessions: ['conv-solo'],
      });
    } finally {
      store2.dispose();
    }
  });

  it('documents swarm_control usage, HUD toggle reminder, and ide_cdp exclusion in buildHubInstructions()', async () => {
    const schema = await mcpSchemaPromise;
    for (const profile of ['orchestrator', 'all']) {
      const instructions = schema.buildHubInstructions(null, profile);
      expect(instructions).toContain('Swarm (swarm_control)');
      expect(instructions).toContain('swarm_control');
      expect(instructions).toContain('get_worker_capabilities().swarm.enabled');
      expect(instructions).toContain('Workhorse');
      expect(instructions).toContain('ide_cdp');
    }
  });
});
