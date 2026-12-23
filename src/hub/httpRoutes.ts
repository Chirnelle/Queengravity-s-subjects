/**
 * HTTP + SSE routes for `/_hub/*` (Contract v1 §1, §4; v2 §5). Node stdlib only.
 * Security: reject any request carrying an Origin header (403); require a
 * Bearer token verified with timingSafeEqual (401).
 */
import * as http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { HubStateStore } from './stateStore';
import type { AdvisorCoordinator } from './bridges/advisorCoordinator';
import { normalizeLocalModelIdleConfig, type LocalModelLifecycleManager } from './localModelLifecycle';
import type { TaskManager } from './taskManager';
import type { QuotaManager } from './quota';
import type { WorkbuddyModelsManager, WorkbuddyModelOverride } from './workbuddyModels';
import type { WorkbuddyAuthService } from './workbuddyAuthService';
import type { HubAnalyticsStore } from './analytics';
import type { OrchestratorSummary, SubagentTelemetry } from './telemetry';
import { applyDeepseekStatsFallback, buildProviderStats } from './telemetry';
import type { AnalyticsRange, HubFlashEvent, HubPublicSnapshot, SessionArchitecturePatch, SessionRoutingPatch } from './types';
import { normalizeSessionId, validateRoutingTargetInput } from './types';
import type {
  AddProviderInput,
  UpdateProviderConfigInput,
} from './config';
import {
  createHudVisualStateTracker,
  deriveHudVisualTelemetry,
  type HudVisualSignals,
  type HudVisualStateTracker,
  type HudVisualTelemetry,
} from './hudVisualState';
import { normalizeFreeQuotaUnit } from './workbuddyFreeQuota';
import { projectPublicWorkbuddyQuad } from './quota/oauthCredits';
import { checkinWorkbuddySource } from './workbuddyCheckin';
import {
  buildQoderTraeCliProbeEnv,
  probeQoderTraeCliModels,
  qoderTraeFamilyOf,
} from './drivers/qoderTraeCli';
import {
  buildSafePoolSummary,
  FREE_PROVIDER_BLUEPRINTS,
  parseBatchProviderImport,
  type BatchImportRow,
} from './freeProviderCatalog';
import { ProviderGroupManager } from './providerGroups';
import type { WorkbuddyCheckinScheduler } from './workbuddyCheckinScheduler';
import type { ProviderCheckinScheduler } from './providers/providerCheckinScheduler';
import { buildProviderCheckinSnapshot } from './providers/providerCheckinSnapshot';
import { parseProviderId, type ProviderRegistry } from './providers/types';
import { deleteProviderForHub } from './providerDelete';
import { discoverProviderModelsForHub } from './providerDiscovery';
import { autoRefreshProviderPricingForHub, refreshProviderPricingForHub } from './providerPricing';
import type { PricingCatalog } from './pricingCatalog';
import {
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  WORKBUDDY_SOURCE_IDS,
  editionForSourceId,
  getWorkbuddyProfileDir,
  labelForWorkbuddySource,
  normalizeWorkbuddySourceId,
  isWorkbuddyAuthLoggedIn,
  normalizeWorkbuddyAuthInfo,
  reconcileWorkbuddyAuthForProfile,
  type WorkbuddySourceId,
} from './workbuddyProfiles';
import {
  DEFAULT_RESET_TIMEZONE_CN,
  DEFAULT_RESET_TIMEZONE_INTL,
  normalizeResetTimezone,
} from './timezone';
import {
  createDefaultCompactionConfig,
  sanitizeZeroBodyPayload,
  type ContextCompactionConfig,
  type ContextMessage,
} from './contextCompactor';
import {
  CONTRACT_VERSION,
  validateTaskPacket,
  ContractViolationError,
  isSoloModeActive,
  resolveArchitecturePolicy,
  buildDispatchEnvelope,
  buildSubagentReport,
  buildSubagentReportFromTaskResult,
  acceptSubagentReport,
  classifyContractFailure,
} from './contractV1';
import { assertMainAgentPacketDispatchAllowed, buildMainAgentCompactReturn } from './stateStore';

import { ProviderAccountError, parseProviderAccountKey, toProviderAccountPublic } from './providers/accounts';
import type {
  OrchestratorService,
  CreateOrchestratorRunInput,
  OrchestratorCheckpointSaveInput,
} from './orchestrator/adapters';
import { createOrchestratorService } from './orchestrator/adapters';
import type { WorkbuddyProfileLock } from './workspaceLock';

export interface HubRoutesOptions {
  store: HubStateStore;
  env?: NodeJS.ProcessEnv;
  tasks: TaskManager;
  quota: QuotaManager;
  workbuddyModels?: WorkbuddyModelsManager;
  workbuddyModelsBySource?: Partial<Record<WorkbuddySourceId, WorkbuddyModelsManager>>;
  workbuddyAuth?: WorkbuddyAuthService;
  checkinScheduler?: WorkbuddyCheckinScheduler;
  providerCheckinScheduler?: ProviderCheckinScheduler;
  providerRegistry?: ProviderRegistry;
  openExternal?: (url: string) => Promise<boolean> | boolean;
  hubDir?: string;
  orchestrator?: OrchestratorService;
  profileLock?: WorkbuddyProfileLock;
  cliReady?: boolean;
  token: string;
  instance: string;
  getDeepseekStats?: () => unknown;
  analytics?: HubAnalyticsStore;
  telemetry?: SubagentTelemetry;
  onTelemetryReport?: (payload: Record<string, unknown>) => void;
  visualTracker?: HudVisualStateTracker;
  getHudSignals?: (snapshot: HubPublicSnapshot, nowMs: number) => HudVisualSignals;
  getCompactionConfig?: () => ContextCompactionConfig;
  compaction?: ContextCompactionConfig;
  providerAccounts?: import('./providers/accounts').ProviderAccountStore;
  localModelLifecycle?: LocalModelLifecycleManager;
  advisorCoordinator?: AdvisorCoordinator;
  allowDeepseekWorker?: boolean;
  accountKeysByProvider?: Record<string, string[]>;
  broadcastState?: () => void;
  pricingCatalog?: PricingCatalog;
  providerDiscoveryDeps?: import('./providerDiscovery').ProviderDiscoveryDeps;
  providerPricingDeps?: import('./providerPricing').ProviderPricingDeps;
  now?: () => number;
}

const MAX_BODY_BYTES = 512 * 1024;
const HEARTBEAT_MS = 25_000;
const MAX_SSE_BUFFERED_BYTES = 262_144;
const ANALYTICS_RANGES: readonly AnalyticsRange[] = ['hour', 'week', 'month', 'year'];
const TELEMETRY_PHASES: readonly string[] = ['start', 'end', 'error'];

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(payload);
}

function sendHtml(res: http.ServerResponse, status: number, html: string): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
  });
  res.end(html);
}

const ORCHESTRATOR_STATUS_BY_CODE: Record<string, number> = {
  SOLO_MODE_ACTIVE: 409,
  ARCHITECTURE_MODE_BLOCKED: 409,
  ORCH_RUN_EXISTS: 409,
  ORCH_RUN_NOT_ACTIVE: 409,
  ORCH_RUN_NOT_FOUND: 404,
  ORCH_TASK_NOT_FOUND: 404,
  ORCH_TIER_POOL_EXHAUSTED: 422,
  TIER_POOL_EXHAUSTED: 422,
};

function orchestratorHttpStatus(error: unknown): number {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === 'number' && status >= 400 && status < 600) return status;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string') {
    if (ORCHESTRATOR_STATUS_BY_CODE[code]) return ORCHESTRATOR_STATUS_BY_CODE[code];
    if (code.startsWith('ORCH_')) return 400;
  }
  return 500;
}

function sendOrchestratorRouteError(res: http.ServerResponse, error: unknown): void {
  const message = error instanceof Error ? error.message : 'internal_error';
  const code = (error as { code?: unknown } | null)?.code;
  const rawDetails = (error as { details?: unknown } | null)?.details;
  const details =
    rawDetails && typeof rawDetails === 'object' && !Array.isArray(rawDetails)
      ? (rawDetails as Record<string, unknown>)
      : {};
  sendJson(res, orchestratorHttpStatus(error), {
    ...details,
    ok: false,
    error: message,
    ...(typeof code === 'string' && code ? { code } : {}),
  });
}

const lazyOrchestratorServices = new WeakMap<HubRoutesOptions, OrchestratorService>();

function getOrchestratorService(options: HubRoutesOptions): OrchestratorService {
  if (options.orchestrator) return options.orchestrator;
  let service = lazyOrchestratorServices.get(options);
  if (!service) {
    service = createOrchestratorService({
      store: options.store,
      tasks: options.tasks,
      hubDir: options.hubDir,
      profileLock: options.profileLock,
      cliReady: options.cliReady,
      now: options.now,
      telemetry: options.telemetry,
      ...(options.providerAccounts ? { providerAccounts: options.providerAccounts } : {}),
      ...(options.allowDeepseekWorker === true ? { allowDeepseekWorker: true } : {}),
      ...(options.accountKeysByProvider ? { accountKeysByProvider: options.accountKeysByProvider } : {}),
    });
    lazyOrchestratorServices.set(options, service);
  }
  return service;
}

function isSameOriginLoopback(origin: string | undefined, host: string | undefined): boolean {
  if (!origin || typeof host !== 'string') return false;
  if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(host)) return false;
  return origin === `http://${host}` || origin === `https://${host}`;
}

/**
 * Lightweight local WorkBuddy free-quota UI (Contract UI v3.4 §1.3).
 * Renders at `GET /_hub/ui#workbuddy` with manual cap override, a 14-day
 * sample table, and sanitized field-name diagnostics. All DOM writes use
 * `textContent`; no external resources are loaded.
 */
export function renderWorkbuddyLocalUiHtml(token: string): string {
  const tokenLiteral = JSON.stringify(String(token ?? '')).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Subagent Hub — WorkBuddy Free Quota</title>
<style>
  body { font: 13px/1.45 system-ui, -apple-system, Segoe UI, sans-serif; margin: 0; padding: 18px; background: #0f1419; color: #e6edf3; }
  main { max-width: 1120px; margin: 0 auto; }
  h1 { font-size: 19px; margin: 0 0 6px; }
  h2 { font-size: 15px; margin: 22px 0 8px; color: #8fb7ff; }
  p { color: #9fb0c0; margin: 4px 0 10px; }
  section { background: #161d25; border: 1px solid #263241; border-radius: 10px; padding: 16px; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #263241; vertical-align: top; }
  th { color: #9fb0c0; font-weight: 600; font-size: 12px; }
  tr.clickable { cursor: pointer; }
  tr.clickable:hover { background: #1d2733; }
  tr.selected { background: #1f2d3d; }
  input, select, button { font: inherit; background: #0f1419; color: #e6edf3; border: 1px solid #33465a; border-radius: 6px; padding: 5px 8px; }
  button { cursor: pointer; background: #1c3350; border-color: #2a4d74; }
  button:hover { background: #244468; }
  button.secondary { background: #242e3a; border-color: #3a4b5e; }
  form { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-end; }
  label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #9fb0c0; }
  pre { background: #0b1015; border: 1px solid #263241; border-radius: 8px; padding: 10px; overflow: auto; max-height: 360px; font-size: 12px; }
  .badge { display: inline-block; padding: 1px 6px; border-radius: 999px; font-size: 11px; border: 1px solid #33465a; }
  .badge--warn { color: #f3c46b; border-color: #725b2a; }
  .badge--bad { color: #ff8e8e; border-color: #733636; }
  .badge--ok { color: #7bd88f; border-color: #2f6a42; }
  .muted { color: #8296a8; }
</style>
</head>
<body>
<main>
<section id="workbuddy" data-section="workbuddy">
  <h1>WorkBuddy Free Quota</h1>
  <p>Local diagnostics and manual cap override. Field-name diagnostics never contain values, tokens, or cookies.</p>
  <div id="wb-status" class="muted">Loading snapshot...</div>
  <table id="wb-models-table">
    <thead><tr><th>Model</th><th>Mode</th><th>Unit</th><th>Server / Cap</th><th>Used</th><th>Status</th><th>Samples</th></tr></thead>
    <tbody id="wb-models-body"></tbody>
  </table>

  <h2>Manual Cap Override</h2>
  <form id="wb-override-form">
    <label>Model ID<input id="wb-model-id" name="modelId" placeholder="Hy4 flash" autocomplete="off" /></label>
    <label>Unit
      <select id="wb-unit" name="unit">
        <option value="billable_tokens">billable_tokens</option>
        <option value="total_tokens">total_tokens</option>
        <option value="input_tokens">input_tokens</option>
        <option value="cache_read_tokens">cache_read_tokens</option>
        <option value="output_tokens">output_tokens</option>
        <option value="requests">requests</option>
        <option value="percent">percent</option>
      </select>
    </label>
    <label>Cap value<input id="wb-value" name="value" type="number" min="0.000001" step="any" placeholder="250000" /></label>
    <button type="submit">Save Override</button>
    <button type="button" id="wb-clear-override" class="secondary">Clear Override</button>
    <button type="button" id="wb-reset-day" class="secondary">Reset Today</button>
  </form>

  <h2>14-Day Cap Samples</h2>
  <table id="wb-samples">
    <thead><tr><th>Date</th><th>Unit</th><th>Value</th><th>Billable</th><th>Total</th><th>Input</th><th>Cache Read</th><th>Output</th><th>Requests</th><th>Reason</th></tr></thead>
    <tbody id="wb-samples-body"></tbody>
  </table>

  <h2>Sanitized Field-Name Diagnostics</h2>
  <p>Sanitized field-name tree only — no values, auth tokens, or cookies.</p>
  <pre id="wb-inspect-fields">Loading...</pre>
</section>
</main>
<script>
(function () {
  var HUB_TOKEN = ${tokenLiteral};
  var selectedModelId = '';

  function authHeaders(hasJson) {
    var headers = { Authorization: 'Bearer ' + HUB_TOKEN };
    if (hasJson) headers['Content-Type'] = 'application/json';
    return headers;
  }

  function api(path, method, body) {
    var opts = { method: method || 'GET', headers: authHeaders(body !== undefined) };
    if (body !== undefined) opts.body = JSON.stringify(body);
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
        return data;
      });
    });
  }

  function td(text, cls) {
    var cell = document.createElement('td');
    cell.textContent = text === undefined || text === null ? '' : String(text);
    if (cls) cell.className = cls;
    return cell;
  }

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function fmtNum(n) {
    if (typeof n !== 'number' || !isFinite(n)) return '-';
    if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\\.0$/, '') + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\\.0$/, '') + 'k';
    return String(Math.round(n * 100) / 100);
  }

  function usedInUnit(q, unit) {
    if (!q) return 0;
    if (unit === 'total_tokens') return q.usedTotalTokens || 0;
    if (unit === 'input_tokens') return q.usedInputTokens || 0;
    if (unit === 'cache_read_tokens') return q.usedCacheReadTokens || 0;
    if (unit === 'output_tokens') return q.usedOutputTokens || 0;
    if (unit === 'requests') return q.usedRequests || 0;
    return q.usedBillableTokens || 0;
  }

  function renderModels(snapshot) {
    var body = document.getElementById('wb-models-body');
    clearChildren(body);
    var quotas = (snapshot && snapshot.freeQuotas) || {};
    var ids = Object.keys(quotas).sort();
    document.getElementById('wb-status').textContent = ids.length
      ? 'Loaded ' + ids.length + ' tracked free model(s).'
      : 'No free-quota samples recorded yet.';
    if (!selectedModelId && ids.length) selectedModelId = ids[0];
    ids.forEach(function (id) {
      var q = quotas[id];
      var cap = q.manualCapOverride || q.learnedCap;
      var unit = (cap && cap.unit) || q.serverUnit || q.unit || 'billable_tokens';
      var serverPart = (q.serverRemaining !== undefined || q.serverLimit !== undefined)
        ? (fmtNum(q.serverRemaining) + ' / ' + fmtNum(q.serverLimit))
        : (cap ? ('~' + fmtNum(cap.value) + (cap === q.manualCapOverride ? ' (manual)' : ' (learned)')) : '—');
      var usedPart = fmtNum(usedInUnit(q, unit)) + ' ' + unit;
      var statusText = q.exhaustedToday ? ('exhausted · ' + (q.exhaustedReason || '') + ' · resets ' + (q.resetAt || '')) : (q.nearLimitWarned ? 'near limit (>=85%)' : 'ok');
      var tr = document.createElement('tr');
      tr.className = 'clickable' + (id === selectedModelId ? ' selected' : '');
      tr.addEventListener('click', function () {
        selectedModelId = id;
        renderModels(snapshot);
        renderAll();
      });
      tr.appendChild(td(id));
      tr.appendChild(td(q.mode));
      tr.appendChild(td(unit));
      tr.appendChild(td(serverPart));
      tr.appendChild(td(usedPart));
      tr.appendChild(td(statusText, q.exhaustedToday ? 'badge badge--bad' : (q.nearLimitWarned ? 'badge badge--warn' : 'badge badge--ok')));
      tr.appendChild(td((q.recentSamples || []).length + ' / 14'));
      body.appendChild(tr);
    });
    var modelInput = document.getElementById('wb-model-id');
    if (modelInput && !modelInput.value && selectedModelId) modelInput.value = selectedModelId;
    if (selectedModelId && !quotas[selectedModelId] && ids.length) selectedModelId = ids[0];
  }

  function renderSamples(snapshot) {
    var body = document.getElementById('wb-samples-body');
    clearChildren(body);
    var quotas = (snapshot && snapshot.freeQuotas) || {};
    var q = quotas[selectedModelId];
    var samples = (q && q.recentSamples) || [];
    if (!samples.length) {
      var tr = document.createElement('tr');
      tr.appendChild(td('No exhaustion samples yet for ' + (selectedModelId || '—'), 'muted'));
      tr.appendChild(td('')); tr.appendChild(td('')); tr.appendChild(td('')); tr.appendChild(td(''));
      tr.appendChild(td('')); tr.appendChild(td('')); tr.appendChild(td('')); tr.appendChild(td(''));
      body.appendChild(tr);
      return;
    }
    samples.slice().reverse().forEach(function (s) {
      var tr = document.createElement('tr');
      tr.appendChild(td(s.date));
      tr.appendChild(td(s.unit));
      tr.appendChild(td(fmtNum(s.value)));
      tr.appendChild(td(fmtNum(s.billableTokens)));
      tr.appendChild(td(fmtNum(s.totalTokens)));
      tr.appendChild(td(fmtNum(s.inputTokens)));
      tr.appendChild(td(fmtNum(s.cacheReadTokens)));
      tr.appendChild(td(fmtNum(s.outputTokens)));
      tr.appendChild(td(s.requests));
      tr.appendChild(td(s.reason || ''));
      body.appendChild(tr);
    });
  }

  function renderInspect(inspection) {
    var pre = document.getElementById('wb-inspect-fields');
    pre.textContent = JSON.stringify({
      sanitized: inspection.sanitized === true,
      sources: inspection.sources || [],
      fieldPaths: inspection.fieldPaths || [],
      tree: inspection.tree || []
    }, null, 2);
  }

  function refreshInspect() {
    return api('/_hub/workbuddy/free-quota/inspect-fields', 'GET')
      .then(renderInspect)
      .catch(function (err) { document.getElementById('wb-inspect-fields').textContent = String(err.message || err); });
  }

  function renderAll() {
    return api('/_hub/workbuddy/snapshot', 'GET').then(function (snapshot) {
      renderModels(snapshot);
      renderSamples(snapshot);
      return snapshot;
    }).catch(function (err) {
      document.getElementById('wb-status').textContent = 'Error: ' + (err.message || err);
    });
  }

  document.getElementById('wb-override-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var modelId = document.getElementById('wb-model-id').value.trim();
    var unit = document.getElementById('wb-unit').value;
    var value = Number(document.getElementById('wb-value').value);
    if (!modelId) return;
    api('/_hub/workbuddy/free-quota/override', 'PUT', { modelId: modelId, unit: unit, value: value })
      .then(function () { selectedModelId = modelId; return renderAll(); })
      .catch(function (err) { alert('Override failed: ' + (err.message || err)); });
  });

  document.getElementById('wb-clear-override').addEventListener('click', function () {
    var modelId = document.getElementById('wb-model-id').value.trim() || selectedModelId;
    if (!modelId) return;
    api('/_hub/workbuddy/free-quota/override?modelId=' + encodeURIComponent(modelId), 'DELETE')
      .then(renderAll)
      .catch(function (err) { alert('Clear failed: ' + (err.message || err)); });
  });

  document.getElementById('wb-reset-day').addEventListener('click', function () {
    var modelId = document.getElementById('wb-model-id').value.trim() || selectedModelId;
    if (!modelId) return;
    api('/_hub/workbuddy/free-quota/reset-day', 'POST', { modelId: modelId })
      .then(function () { selectedModelId = modelId; return renderAll(); })
      .catch(function (err) { alert('Reset failed: ' + (err.message || err)); });
  });

  renderAll().then(refreshInspect);
})();
</script>
</body>
</html>
`;
}

function readBody(req: http.IncomingMessage, signal: AbortSignal): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onAbort = () => reject(new Error('request aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('payload too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      signal.removeEventListener('abort', onAbort);
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {});
      } catch {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', (error) => {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });
  });
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function strArray(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : undefined;
}

function pickWorkbuddyDriver(options: HubRoutesOptions, sourceId: WorkbuddySourceId) {
  const quota = options.quota as QuotaManager & {
    getOAuthCredits?: (selector?: WorkbuddySourceId | string) => QuotaManager['oauthCredits'];
  };
  if (quota && typeof quota.getOAuthCredits === 'function') {
    return quota.getOAuthCredits(sourceId);
  }
  return quota?.oauthCredits;
}

function pickWorkbuddyModelsManager(
  options: HubRoutesOptions,
  sourceId: WorkbuddySourceId,
): WorkbuddyModelsManager | undefined {
  const bySource = options.workbuddyModelsBySource;
  if (bySource) return bySource[sourceId];
  return sourceId === WORKBUDDY_SOURCE_CN ? options.workbuddyModels : undefined;
}

function getActiveWorkbuddySource(options: HubRoutesOptions): WorkbuddySourceId {
  try {
    const store = options.store as HubStateStore & {
      getWorkbuddyActiveSource?: () => WorkbuddySourceId | undefined;
    };
    const direct = normalizeWorkbuddySourceId(store.getWorkbuddyActiveSource?.());
    if (direct) return direct;
    const snapshot = options.store.getPublicSnapshot?.();
    return (
      normalizeWorkbuddySourceId(snapshot?.workbuddyActiveSource) ?? WORKBUDDY_SOURCE_CN
    );
  } catch {
    return WORKBUDDY_SOURCE_CN;
  }
}

function resolveWorkbuddyRequestSource(
  options: HubRoutesOptions,
  body: Record<string, unknown> | undefined,
  url: URL,
): { sourceId: WorkbuddySourceId; explicit: boolean } {
  const candidates: unknown[] = [
    body?.sourceId,
    body?.providerId,
    body?.source,
    url.searchParams.get('sourceId'),
    url.searchParams.get('providerId'),
    url.searchParams.get('source'),
  ];
  for (const candidate of candidates) {
    const normalized = normalizeWorkbuddySourceId(candidate);
    if (normalized) return { sourceId: normalized, explicit: true };
  }
  return { sourceId: getActiveWorkbuddySource(options), explicit: false };
}

function workbuddySourceMeta(sourceId: WorkbuddySourceId) {
  return { sourceId, source: sourceId, edition: editionForSourceId(sourceId) };
}

function resolveCompactionConfig(options: HubRoutesOptions): ContextCompactionConfig {
  if (typeof options.getCompactionConfig === 'function') return options.getCompactionConfig();
  if (options.compaction) return options.compaction;
  const storeGetter = (options.store as unknown as { getCompactionConfig?: () => ContextCompactionConfig })
    .getCompactionConfig;
  if (typeof storeGetter === 'function') return storeGetter.call(options.store);
  return createDefaultCompactionConfig();
}

type HubPublicSnapshotWithOrchestrator = HubPublicSnapshot & {
  orchestratorSummary?: OrchestratorSummary;
};

/**
 * Merge telemetry + HUD visual telemetry into a public snapshot
 * (Contract v2 §1, §5; Contract UI v3.2 §3).
 */
function enrichSnapshot(
  snapshot: HubPublicSnapshot,
  options: HubRoutesOptions,
  tracker?: HudVisualStateTracker,
): HubPublicSnapshotWithOrchestrator {
  const at = options.now ? options.now() : Date.now();
  let enriched = snapshot;
  const telemetrySnapshot = options.telemetry?.getSnapshot(at);
  const dailyStats = options.analytics?.getProviderDailyStats(at);
  const deepseekStats = options.getDeepseekStats?.() ?? enriched.deepseekStats;
  if (telemetrySnapshot || dailyStats) {
    const baseStats = buildProviderStats(
      telemetrySnapshot?.providerStats,
      dailyStats,
      enriched.providers.map((provider) => provider.id),
    );
    const providerStats = applyDeepseekStatsFallback(baseStats, deepseekStats);
    enriched = {
      ...enriched,
      ...(telemetrySnapshot
        ? {
            activeSubagents: telemetrySnapshot.activeSubagents,
            errorAgentCount: telemetrySnapshot.errorAgentCount,
            tokensPerSec: telemetrySnapshot.tokensPerSec,
            ...(telemetrySnapshot.lastSessionTopBurn
              ? { lastSessionTopBurn: telemetrySnapshot.lastSessionTopBurn }
              : {}),
          }
        : {}),
      providerStats,
    };
  }
  if (options.analytics) {
    const currencyByProvider: Record<string, string> = {};
    const quotas = enriched.state?.quotas;
    if (quotas && typeof quotas === 'object') {
      for (const [providerId, quotaSnapshot] of Object.entries(quotas)) {
        if (quotaSnapshot && typeof quotaSnapshot.currency === 'string' && quotaSnapshot.currency) {
          currencyByProvider[providerId] = quotaSnapshot.currency;
        }
      }
    }
    const windowStats = options.analytics.getWindowStats(at, {
      currencyByProvider,
      providerIds: (enriched.providers ?? []).map((provider) => provider.id),
      deepseekStats,
    });
    enriched = { ...enriched, windowStats };
  }
  const activeSource = normalizeWorkbuddySourceId(enriched.workbuddyActiveSource) ?? getActiveWorkbuddySource(options);
  const quadsBySource: Partial<Record<WorkbuddySourceId, unknown>> = {};
  const modelsBySourceSnapshot: Partial<Record<WorkbuddySourceId, unknown>> = {};
  let enrichedSources = enriched.workbuddySources;
  const shouldEnrichSources =
    Boolean(enrichedSources) || Boolean(options.workbuddyModelsBySource) || Boolean(options.hubDir);
  if (shouldEnrichSources) {
    const nextSources = { ...(enrichedSources ?? {}) } as Record<WorkbuddySourceId, any>;
    let nextState = enriched.state;
    let stateChanged = false;
    for (const sourceId of WORKBUDDY_SOURCE_IDS) {
      const existing = nextSources[sourceId] ?? {
        providerId: sourceId,
        label: labelForWorkbuddySource(sourceId),
        edition: editionForSourceId(sourceId),
        loggedIn: false,
        profileDir: options.hubDir ? getWorkbuddyProfileDir(options.hubDir, sourceId) : '',
        profileIsolated: true,
        resetTimezone:
          sourceId === WORKBUDDY_SOURCE_INTL
            ? DEFAULT_RESET_TIMEZONE_INTL
            : DEFAULT_RESET_TIMEZONE_CN,
        selectedModel: 'workbuddy-default',
      };
      const profileDir = existing.profileDir || (options.hubDir ? getWorkbuddyProfileDir(options.hubDir, sourceId) : '');
      const sourceState =
        nextState?.workbuddySources?.[sourceId] ??
        (sourceId === WORKBUDDY_SOURCE_CN ? nextState?.workbuddy : undefined);
      const existingAuth = existing.auth;
      const auth = existingAuth
        ? normalizeWorkbuddyAuthInfo(existingAuth)
        : reconcileWorkbuddyAuthForProfile(
            profileDir,
            sourceState?.auth,
            sourceState?.loggedIn ?? existing.loggedIn,
          );
      const loggedIn = isWorkbuddyAuthLoggedIn(auth.state);
      const persistedAuth = sourceState?.auth
        ? normalizeWorkbuddyAuthInfo(sourceState.auth)
        : undefined;
      const authDiffers =
        !persistedAuth ||
        persistedAuth.state !== auth.state ||
        persistedAuth.verifiedAt !== auth.verifiedAt ||
        persistedAuth.lastAuthError !== auth.lastAuthError ||
        persistedAuth.lastErrorCode !== auth.lastErrorCode;
      if (authDiffers) {
        try {
          options.store.setWorkbuddyConfig({ auth }, sourceId);
        } catch {
          /* best-effort persistence */
        }
      }
      existing.auth = auth;
      existing.loggedIn = loggedIn;
      const resetTimezone = normalizeResetTimezone(
        existing.resetTimezone ?? sourceState?.resetTimezone,
        sourceId === WORKBUDDY_SOURCE_INTL
          ? DEFAULT_RESET_TIMEZONE_INTL
          : DEFAULT_RESET_TIMEZONE_CN,
      );
      if (nextState && sourceState && (sourceState.loggedIn !== loggedIn || authDiffers)) {
        const updatedSource = { ...sourceState, loggedIn, auth };
        const prevSources = nextState.workbuddySources ?? {};
        nextState = {
          ...nextState,
          ...(sourceId === WORKBUDDY_SOURCE_CN ? { workbuddy: updatedSource } : {}),
          workbuddySources: {
            ...prevSources,
            [sourceId]: updatedSource,
          } as Record<WorkbuddySourceId, typeof updatedSource>,
        };
        stateChanged = true;
      }
      const driver = pickWorkbuddyDriver(options, sourceId);
      const manager = pickWorkbuddyModelsManager(options, sourceId);
      let quad: unknown;
      try {
        const discoveredQuad = driver?.getQuadState?.(at, { includeLedgerSeen: false });
        quad = discoveredQuad !== undefined ? projectPublicWorkbuddyQuad(discoveredQuad) : undefined;
        if (quad !== undefined) quadsBySource[sourceId] = quad;
      } catch {
        /* WorkBuddy quad telemetry is best-effort */
      }
      let modelsSnapshot: unknown;
      try {
        modelsSnapshot = manager?.getSnapshot(at);
        if (modelsSnapshot !== undefined) modelsBySourceSnapshot[sourceId] = modelsSnapshot;
      } catch {
        /* WorkBuddy models snapshot is best-effort */
      }
      let freeQuota: unknown;
      try {
        freeQuota = driver?.getFreeQuota?.();
      } catch {
        freeQuota = existing.freeQuota;
      }
      const quadObj = quad as { credentialHealth?: unknown } | undefined;
      const credentialHealth =
        quadObj?.credentialHealth ?? existing.credentialHealth ?? sourceState?.credentialHealth;
      nextSources[sourceId] = {
        ...existing,
        providerId: sourceId,
        label: existing.label ?? labelForWorkbuddySource(sourceId),
        edition: editionForSourceId(sourceId),
        auth,
        loggedIn,
        profileDir,
        profileIsolated: true,
        resetTimezone,
        selectedModel: sourceState?.selectedModel ?? existing.selectedModel,
        ...(quad !== undefined ? { quad } : {}),
        ...(modelsSnapshot !== undefined ? { models: modelsSnapshot } : {}),
        ...(freeQuota !== undefined
          ? { freeQuota }
          : existing.freeQuota !== undefined
            ? { freeQuota: existing.freeQuota }
            : {}),
        ...(credentialHealth !== undefined ? { credentialHealth } : {}),
      };
    }
    enrichedSources = nextSources as typeof enrichedSources;
    enriched = {
      ...enriched,
      ...(stateChanged ? { state: nextState } : {}),
      workbuddySources: enrichedSources,
      workbuddyActiveSource: activeSource,
    };
  }
  let workbuddyQuad =
    (quadsBySource[activeSource] as ReturnType<typeof options.quota.oauthCredits.getQuadState>) ??
    (quadsBySource[WORKBUDDY_SOURCE_CN] as ReturnType<typeof options.quota.oauthCredits.getQuadState>);
  if (workbuddyQuad === undefined) {
    try {
      const fallbackQuad = pickWorkbuddyDriver(options, activeSource)?.getQuadState(at, {
        includeLedgerSeen: false,
      });
      workbuddyQuad = fallbackQuad !== undefined ? projectPublicWorkbuddyQuad(fallbackQuad) : undefined;
    } catch {
      /* WorkBuddy quad telemetry is best-effort */
    }
  }
  let workbuddyModelsSnapshot =
    (modelsBySourceSnapshot[activeSource] as ReturnType<WorkbuddyModelsManager['getSnapshot']>) ??
    (modelsBySourceSnapshot[WORKBUDDY_SOURCE_CN] as ReturnType<WorkbuddyModelsManager['getSnapshot']>);
  if (workbuddyModelsSnapshot === undefined) {
    try {
      workbuddyModelsSnapshot = pickWorkbuddyModelsManager(options, activeSource)?.getSnapshot(at);
    } catch {
      /* WorkBuddy models snapshot is best-effort */
    }
  }
  if (options.checkinScheduler) {
    const checkinStates: NonNullable<HubPublicSnapshot['workbuddyCheckinStates']> = {};
    for (const rec of options.checkinScheduler.getRecords()) {
      checkinStates[rec.sourceId] = {
        sourceId: rec.sourceId,
        lastBizDate: rec.lastBizDate,
        status: rec.status,
        lastAttemptAt: rec.lastAttemptAt,
        nextRetryAt: rec.nextRetryAt,
        retryCountToday: rec.retryCountToday,
        lastErrorCode: rec.lastErrorCode,
        running: options.checkinScheduler.isRunning(rec.sourceId),
      };
    }
    enriched = { ...enriched, workbuddyCheckinStates: checkinStates };
  }
  if (options.providerCheckinScheduler || options.providerAccounts) {
    const providerCheckinProjection = buildProviderCheckinSnapshot({
      providerCheckinScheduler: options.providerCheckinScheduler,
      providerRegistry: options.providerRegistry,
      providerAccounts: options.providerAccounts,
    });
    enriched = {
      ...enriched,
      ...(providerCheckinProjection.providerCheckins
        ? { providerCheckins: providerCheckinProjection.providerCheckins }
        : {}),
      ...(providerCheckinProjection.providerAccounts
        ? { providerAccounts: providerCheckinProjection.providerAccounts }
        : {}),
    };
  }
  const hudSignals = options.getHudSignals ? options.getHudSignals(enriched, at) : undefined;
  const visualInput = {
    ...enriched,
    ...(hudSignals ? { hudSignals } : {}),
    ...(workbuddyQuad ? { workbuddyQuad } : {}),
    ...(workbuddyModelsSnapshot ? { workbuddyModels: workbuddyModelsSnapshot } : {}),
    ...(enrichedSources ? { workbuddySources: enrichedSources } : {}),
    workbuddyActiveSource: activeSource,
  };
  const activeTracker = tracker ?? options.visualTracker;
  const visualState: HudVisualTelemetry = activeTracker
    ? activeTracker.update(visualInput, at)
    : deriveHudVisualTelemetry(visualInput, at);
  const compaction = enriched.compaction ?? resolveCompactionConfig(options);
  let orchestratorSummary: OrchestratorSummary | undefined = telemetrySnapshot?.orchestratorSummary;
  try {
    const orchestratorService = options.orchestrator ?? lazyOrchestratorServices.get(options);
    if (orchestratorService && typeof orchestratorService.getSummary === 'function') {
      const candidate = orchestratorService.getSummary();
      if (candidate && candidate.totalRuns > 0 && Array.isArray(candidate.runs) && candidate.runs.length > 0) {
        orchestratorSummary = candidate;
      }
    }
  } catch {
    /* orchestrator summary must not break snapshots */
  }
  return {
    ...enriched,
    compaction,
    ...(workbuddyQuad ? { workbuddyQuad } : {}),
    ...(workbuddyModelsSnapshot ? { workbuddyModels: workbuddyModelsSnapshot } : {}),
    ...(orchestratorSummary ? { orchestratorSummary } : {}),
    visualState,
  };
}

/**
 * REQ-029 — resolve an optional conversation/session scope from body, headers, or query.
 * `provided` is true when a non-empty value was supplied; `sessionId` is null when invalid.
 */
function extractSessionIdFromRequest(
  req: http.IncomingMessage,
  url: URL,
  body?: Record<string, unknown>,
): { provided: boolean; sessionId: string | null } {
  const headerCandidates = [req.headers['x-agy-session-id'], req.headers['x-session-id']];
  const candidates: unknown[] = [
    body?.sessionId,
    body?.session_id,
    body?.conversationId,
    body?.conversation_id,
    ...headerCandidates,
    url.searchParams.get('sessionId'),
    url.searchParams.get('session_id'),
    url.searchParams.get('conversationId'),
    url.searchParams.get('conversation_id'),
  ];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    const raw = Array.isArray(candidate) ? candidate[0] : candidate;
    if (raw === undefined || raw === null) continue;
    if (typeof raw === 'string' && raw.trim() === '') continue;
    return { provided: true, sessionId: normalizeSessionId(raw) };
  }
  return { provided: false, sessionId: null };
}

/**
 * Handle a `/_hub/*` request. Returns `true` when the request was handled,
 * `false` when the path is not a hub route (caller should continue).
 */
export function handleHubRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: HubRoutesOptions,
): boolean {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (!url.pathname.startsWith('/_hub/')) return false;
  const pathname = url.pathname;
  const method = req.method ?? 'GET';

  // Lightweight local HTML page: browser navigation GET without Bearer token.
  // The proxy's loopback guard enforces loopback-only Host/Origin before this point.
  if (method === 'GET' && pathname === '/_hub/ui') {
    if (
      req.headers.origin !== undefined &&
      !isSameOriginLoopback(req.headers.origin, req.headers.host)
    ) {
      sendJson(res, 403, { ok: false, error: 'origin_not_allowed' });
      return true;
    }
    sendHtml(res, 200, renderWorkbuddyLocalUiHtml(options.token));
    return true;
  }

  if (req.headers.origin !== undefined) {
    const allowSameOriginUiFetch =
      (pathname === '/_hub/ui' || pathname.startsWith('/_hub/workbuddy/free-quota')) &&
      isSameOriginLoopback(req.headers.origin, req.headers.host);
    if (!allowSameOriginUiFetch) {
      sendJson(res, 403, { ok: false, error: 'origin_not_allowed' });
      return true;
    }
  }
  const auth = req.headers.authorization ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  if (!match || !safeEqual(match[1], options.token)) {
    sendJson(res, 401, { ok: false, error: 'unauthorized' });
    return true;
  }

  if (method === 'GET' && pathname === '/_hub/health') {
    sendJson(res, 200, { ok: true, instance: options.instance, version: 1 });
    return true;
  }
  if (method === 'GET' && pathname === '/_hub/state') {
    const sessionLookup = extractSessionIdFromRequest(req, url);
    if (sessionLookup.provided && !sessionLookup.sessionId) {
      sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
      return true;
    }
    let snapshot = options.store.getPublicSnapshot(options.getDeepseekStats?.());
    if (sessionLookup.sessionId) {
      const effective = options.store.getEffectiveState(sessionLookup.sessionId);
      if (effective !== options.store.getState()) {
        snapshot = { ...snapshot, state: effective };
      }
    }
    const advisorSummary = options.advisorCoordinator?.getSnapshotSummary();
    if (advisorSummary) snapshot = { ...snapshot, advisor: advisorSummary };
    sendJson(res, 200, sanitizeZeroBodyPayload(enrichSnapshot(snapshot, options)));
    return true;
  }
  if (method === 'GET' && pathname.startsWith('/_hub/tasks/')) {
    const rawId = pathname.slice('/_hub/tasks/'.length);
    let taskId = '';
    try {
      taskId = decodeURIComponent(rawId);
    } catch {
      taskId = '';
    }
    if (!taskId || taskId.includes('/')) {
      sendJson(res, 404, { ok: false, error: 'task_not_found', code: 'task_not_found' });
      return true;
    }
    const detail = options.tasks.getTaskDetail(taskId);
    if (!detail) {
      sendJson(res, 404, { ok: false, error: 'task_not_found', code: 'task_not_found' });
      return true;
    }
    sendJson(res, 200, { ok: true, ...detail });
    return true;
  }
  if (method === 'GET' && pathname === '/_hub/architecture') {
    const sessionLookup = extractSessionIdFromRequest(req, url);
    if (sessionLookup.provided && !sessionLookup.sessionId) {
      sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
      return true;
    }
    const state = options.store.getEffectiveState(sessionLookup.sessionId);
    sendJson(res, 200, {
      ok: true,
      architecture: state.architecture,
      policy: resolveArchitecturePolicy(state.architecture),
      peerReview: state.peerReview,
      ...(sessionLookup.sessionId ? { sessionId: sessionLookup.sessionId } : {}),
    });
    return true;
  }
  if (method === 'GET' && pathname === '/_hub/session-settings') {
    const sessionLookup = extractSessionIdFromRequest(req, url);
    if (sessionLookup.provided && !sessionLookup.sessionId) {
      sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
      return true;
    }
    const globalState = options.store.getState();
    if (!sessionLookup.sessionId) {
      const sessions = options.store
        .listSessionSettings()
        .map(({ sessionId, settings }) => ({ sessionId, settings }));
      sendJson(res, 200, {
        ok: true,
        sessions,
        defaults: { architecture: globalState.architecture, routing: globalState.routing },
      });
      return true;
    }
    const settings = options.store.getSessionSettings(sessionLookup.sessionId) ?? null;
    const effective = options.store.getEffectiveState(sessionLookup.sessionId);
    sendJson(res, 200, {
      ok: true,
      sessionId: sessionLookup.sessionId,
      settings,
      inherited: !settings,
      effective: { architecture: effective.architecture, routing: effective.routing },
      defaults: { architecture: globalState.architecture, routing: globalState.routing },
    });
    return true;
  }
  if (method === 'GET' && pathname.startsWith('/_hub/advisor/')) {
    const coordinator = options.advisorCoordinator;
    if (!coordinator) {
      sendJson(res, 503, { ok: false, error: 'advisor_not_configured' });
      return true;
    }
    if (pathname === '/_hub/advisor/status') {
      sendJson(res, 200, { ok: true, advisor: coordinator.getStatus() });
      return true;
    }
    if (pathname === '/_hub/advisor/facts' || pathname === '/_hub/advisor/manager/inbox') {
      const sessionLookup = extractSessionIdFromRequest(req, url);
      if (sessionLookup.provided && !sessionLookup.sessionId) {
        sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
        return true;
      }
      try {
        if (pathname === '/_hub/advisor/facts') {
          const facts = coordinator.getFacts(sessionLookup.sessionId ? { sessionId: sessionLookup.sessionId } : {});
          sendJson(res, 200, { ok: true, facts });
          return true;
        }
        const inbox = coordinator.getManagerInbox({ sessionId: sessionLookup.sessionId ?? undefined });
        sendJson(res, 200, inbox);
        return true;
      } catch (error) {
        const code = (error as { code?: string }).code;
        const statusMap: Record<string, number> = {
          ADVISOR_NOT_INITIALIZED: 409,
          SESSION_REQUIRED: 400,
          INVALID_SESSION: 400,
          SESSION_OUT_OF_SCOPE: 403,
          SOLO_MODE_ACTIVE: 409,
        };
        const status = typeof code === 'string' ? (statusMap[code] ?? 500) : 500;
        sendJson(res, status, {
          ok: false,
          error: error instanceof Error ? error.message : 'internal_error',
          ...(code ? { code } : {}),
        });
        return true;
      }
    }
    sendJson(res, 404, {
      ok: false,
      error: 'not_found',
      code: 'HUB_ROUTE_NOT_FOUND',
      hint: 'This Hub build may be stale; rebuild/restart the standalone Hub so /_hub/advisor/* routes are served.',
    });
    return true;
  }
  if (method === 'GET' && pathname === '/_hub/local-model') {
    const config = normalizeLocalModelIdleConfig(options.store.getLocalModelLifecycleConfig());
    const localModelsStatus =
      options.localModelLifecycle?.getStatus() ?? options.store.getPublicSnapshot().localModelsStatus;
    sendJson(res, 200, { ok: true, config, localModelsStatus });
    return true;
  }
  if (method === 'GET' && (pathname === '/_hub/main-agent' || pathname === '/_hub/main-agent/status')) {
    const state = options.store.getState();
    sendJson(res, 200, {
      ok: true,
      mainAgent: options.store.getMainAgentView(),
      architecturePolicy: resolveArchitecturePolicy(state.architecture),
    });
    return true;
  }
  if (method === 'GET' && pathname === '/_hub/compaction') {
    const compaction = resolveCompactionConfig(options);
    const tasks = options.store.getState().tasks ?? [];
    let totalCompactions = 0;
    let savedTokensEst = 0;
    let tasksWithCompaction = 0;
    for (const task of tasks) {
      const c = Number(task.compactionCount ?? 0);
      const s = Number(task.savedTokensEst ?? 0);
      if (Number.isFinite(c) && c > 0) {
        totalCompactions += Math.floor(c);
        tasksWithCompaction += 1;
      }
      if (Number.isFinite(s) && s > 0) savedTokensEst += Math.floor(s);
    }
    sendJson(res, 200, {
      ok: true,
      compaction,
      stats: { totalCompactions, savedTokensEst, tasksWithCompaction },
    });
    return true;
  }
  if (method === 'GET' && pathname === '/_hub/analytics') {
    if (!options.analytics) {
      sendJson(res, 503, { ok: false, error: 'analytics_unavailable' });
      return true;
    }
    const provider = url.searchParams.get('provider') ?? 'all';
    const rangeParam = url.searchParams.get('range') ?? 'hour';
    if (!(ANALYTICS_RANGES as readonly string[]).includes(rangeParam)) {
      sendJson(res, 400, { ok: false, error: 'invalid_range' });
      return true;
    }
    const series = options.analytics.query(provider, rangeParam as AnalyticsRange);
    sendJson(res, 200, { ok: true, series });
    return true;
  }
  if (method === 'GET' && pathname === '/_hub/workbuddy/snapshot') {
    const { sourceId } = resolveWorkbuddyRequestSource(options, undefined, url);
    const activeSource = getActiveWorkbuddySource(options);
    const cliReady = options.cliReady ?? options.store.getPublicSnapshot().cliReady;
    const buildSourceSnapshot = (sid: WorkbuddySourceId) => {
      const driver = pickWorkbuddyDriver(options, sid);
      const manager = pickWorkbuddyModelsManager(options, sid);
      return {
        ...workbuddySourceMeta(sid),
        models: manager?.getSnapshot() ?? null,
        quad: driver?.getQuadState?.() ?? null,
        credits: driver?.getData?.() ?? null,
        freeQuota: driver?.getFreeQuota?.() ?? null,
        freeQuotas: driver?.getFreeQuotas?.() ?? [],
        freeQuotaAlerts: driver?.getFreeQuotaAlerts?.() ?? [],
        cliReady,
      };
    };
    const sources: Record<string, unknown> = {};
    for (const sid of WORKBUDDY_SOURCE_IDS) {
      sources[sid] = buildSourceSnapshot(sid);
    }
    const selected = buildSourceSnapshot(sourceId);
    sendJson(res, 200, {
      ok: true,
      ...selected,
      activeSource,
      sources,
    });
    return true;
  }
  if (method === 'GET' && pathname === '/_hub/workbuddy/checkin/status') {
    const scheduler = options.checkinScheduler;
    const records = scheduler
      ? scheduler.getRecords().map((rec) => ({
          ...rec,
          running: scheduler.isRunning(rec.sourceId),
        }))
      : [];
    sendJson(res, 200, { ok: true, records });
    return true;
  }
  if (method === 'GET' && pathname === '/_hub/provider-groups') {
    const mgr = new ProviderGroupManager(options.store.getProviderGroups());
    const state = options.store.getState();
    const groups = mgr.listGroups().map((g) => ({
      ...g,
      status: mgr.getGroupStatus(g.id, state),
    }));
    sendJson(res, 200, { ok: true, groups });
    return true;
  }
  if (method === 'GET' && pathname === '/_hub/free-pool/blueprints') {
    sendJson(res, 200, { ok: true, blueprints: FREE_PROVIDER_BLUEPRINTS });
    return true;
  }
  if (method === 'GET' && pathname === '/_hub/free-pool/status') {
    const busyChannels = typeof options.tasks.getBusyChannels === 'function'
      ? options.tasks.getBusyChannels()
      : [];
    const summary = buildSafePoolSummary(
      options.store.getConfigs().providers.providers,
      options.store.getState(),
      Date.now(),
      busyChannels,
    );
    sendJson(res, 200, { ok: true, pool: summary });
    return true;
  }
  if (method === 'GET' && pathname === '/_hub/providers/checkin/status') {
    const scheduler = options.providerCheckinScheduler;
    const records = scheduler
      ? scheduler.getRecords().map((rec) => ({
          ...rec,
          running: scheduler.isRunning(rec.providerId),
        }))
      : [];
    sendJson(res, 200, { ok: true, records });
    return true;
  }
  if (method === 'GET' && pathname === '/_hub/providers/accounts') {
    const store = options.providerAccounts;
    if (!store) {
      sendJson(res, 503, { ok: false, error: 'provider_accounts_unavailable' });
      return true;
    }
    const accounts = store.listAccounts().map((account) =>
      toProviderAccountPublic(account, store.getActiveAccount(account.providerId)?.accountKey),
    );
    const activeByProvider: Record<string, string> = {};
    for (const account of accounts) {
      if (account.active) activeByProvider[account.providerId] = account.accountKey;
    }
    sendJson(res, 200, { ok: true, accounts, activeByProvider });
    return true;
  }
  if (method === 'GET' && pathname === '/_hub/workbuddy/free-quota/inspect-fields') {
    const { sourceId } = resolveWorkbuddyRequestSource(options, undefined, url);
    const driver = pickWorkbuddyDriver(options, sourceId);
    const inspection = driver?.getFreeQuotaFieldInspection?.() ?? {};
    sendJson(res, 200, { ok: true, ...workbuddySourceMeta(sourceId), ...inspection });
    return true;
  }
  if (method === 'GET' && pathname === '/_hub/orchestrator/capabilities') {
    const sessionLookup = extractSessionIdFromRequest(req, url);
    if (sessionLookup.provided && !sessionLookup.sessionId) {
      sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
      return true;
    }
    try {
      const caps = getOrchestratorService(options).getCapabilities(sessionLookup.sessionId ?? undefined);
      const busyChannels = typeof options.tasks.getBusyChannels === 'function'
        ? options.tasks.getBusyChannels()
        : [];
      sendJson(res, 200, {
        ...caps,
        ...(sessionLookup.sessionId ? { sessionId: sessionLookup.sessionId } : {}),
        busyChannels,
      });
    } catch (error) {
      sendOrchestratorRouteError(res, error);
    }
    return true;
  }
  const orchManifestMatch =
    method === 'GET' ? /^\/_hub\/orchestrator\/runs\/([^/]+)\/manifests\/([^/]+)$/.exec(pathname) : null;
  if (orchManifestMatch) {
    try {
      let runId: string;
      let taskId: string;
      try {
        runId = decodeURIComponent(orchManifestMatch[1]);
        taskId = decodeURIComponent(orchManifestMatch[2]);
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid_path_id' });
        return true;
      }
      sendJson(res, 200, getOrchestratorService(options).readManifest(runId, taskId));
    } catch (error) {
      sendOrchestratorRouteError(res, error);
    }
    return true;
  }
  const orchCheckpointMatch =
    method === 'GET'
      ? /^\/_hub\/orchestrator\/runs\/([^/]+)\/checkpoints\/([^/]+)$/.exec(pathname)
      : null;
  if (orchCheckpointMatch) {
    try {
      let runId: string;
      let taskId: string;
      try {
        runId = decodeURIComponent(orchCheckpointMatch[1]);
        taskId = decodeURIComponent(orchCheckpointMatch[2]);
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid_path_id' });
        return true;
      }
      sendJson(res, 200, getOrchestratorService(options).readCheckpoint(runId, taskId));
    } catch (error) {
      sendOrchestratorRouteError(res, error);
    }
    return true;
  }
  const orchWaitMatch =
    method === 'GET' ? /^\/_hub\/orchestrator\/runs\/([^/]+)\/wait$/.exec(pathname) : null;
  if (orchWaitMatch) {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    void (async () => {
      try {
        let runId: string;
        try {
          runId = decodeURIComponent(orchWaitMatch[1]);
        } catch {
          sendJson(res, 400, { ok: false, error: 'invalid_run_id' });
          return;
        }
        const sinceRaw = url.searchParams.get('sinceSeq');
        const timeoutRaw = url.searchParams.get('timeoutMs');
        const sinceSeq = sinceRaw !== null && sinceRaw !== '' ? Number(sinceRaw) : undefined;
        if (sinceRaw !== null && sinceRaw !== '' && (typeof sinceSeq !== 'number' || !Number.isFinite(sinceSeq) || sinceSeq < 0)) {
          sendJson(res, 400, { ok: false, error: 'invalid_sinceSeq' });
          return;
        }
        const timeoutMs = timeoutRaw !== null && timeoutRaw !== '' ? Number(timeoutRaw) : undefined;
        if (timeoutRaw !== null && timeoutRaw !== '' && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0)) {
          sendJson(res, 400, { ok: false, error: 'invalid_timeoutMs' });
          return;
        }
        const response = await getOrchestratorService(options).waitForRun(runId, {
          ...(sinceSeq !== undefined ? { sinceSeq } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          signal: controller.signal,
        });
        sendJson(res, 200, response);
      } catch (error) {
        if (controller.signal.aborted) return;
        sendOrchestratorRouteError(res, error);
      }
    })();
    return true;
  }
  if (method === 'GET' && pathname === '/_hub/events') {
    handleEvents(req, res, options);
    return true;
  }

  if ((method === 'PUT' || method === 'DELETE') && pathname === '/_hub/workbuddy/models/override') {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    void (async () => {
      try {
        if (!options.workbuddyModels && !options.workbuddyModelsBySource) {
          return sendJson(res, 503, { ok: false, error: 'workbuddy_models_unavailable' });
        }
        const body = await readBody(req, controller.signal);
        const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
        const modelsManager = pickWorkbuddyModelsManager(options, sourceId);
        if (!modelsManager) {
          return sendJson(res, 503, { ok: false, error: 'workbuddy_models_unavailable' });
        }
        if (method === 'PUT') {
          const modelId = str(body.modelId) ?? str(body.id);
          if (!modelId) return sendJson(res, 400, { ok: false, error: 'model_id_required' });
          const rawPatch =
            body.override && typeof body.override === 'object' && !Array.isArray(body.override)
              ? (body.override as WorkbuddyModelOverride)
              : body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch)
                ? (body.patch as WorkbuddyModelOverride)
                : (body as WorkbuddyModelOverride);
          const snapshot = modelsManager.setOverride(modelId, rawPatch);
          sendJson(res, 200, { ok: true, ...workbuddySourceMeta(sourceId), snapshot });
          return;
        }
        const modelId = url.searchParams.get('modelId') ?? str(body.modelId) ?? str(body.id);
        const snapshot = modelsManager.resetOverride(modelId);
        sendJson(res, 200, { ok: true, ...workbuddySourceMeta(sourceId), snapshot });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'internal_error';
        sendJson(res, 500, { ok: false, error: message });
      }
    })();
    return true;
  }

  if (
    (method === 'PUT' || method === 'DELETE') &&
    pathname === '/_hub/workbuddy/free-quota/override'
  ) {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    void (async () => {
      try {
        const body = await readBody(req, controller.signal);
        const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
        const driver = pickWorkbuddyDriver(options, sourceId);
        if (!driver) {
          return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
        }
        const modelId =
          method === 'PUT'
            ? str(body.modelId) ?? str(body.id) ?? ''
            : url.searchParams.get('modelId') ?? str(body.modelId) ?? str(body.id) ?? '';
        if (!modelId) return sendJson(res, 400, { ok: false, error: 'model_id_required' });
        if (method === 'PUT') {
          const unitInput = body.unit === undefined ? 'billable_tokens' : body.unit;
          const unit = normalizeFreeQuotaUnit(unitInput);
          if (!unit) return sendJson(res, 400, { ok: false, error: 'invalid_unit' });
          const value = body.value;
          if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
            return sendJson(res, 400, { ok: false, error: 'invalid_value' });
          }
          const freeQuota = driver.setFreeQuotaOverride(modelId, unit, value);
          sendJson(res, 200, {
            ok: true,
            ...workbuddySourceMeta(sourceId),
            modelId,
            freeQuota,
            freeQuotas: driver.getFreeQuotas(),
            quad: driver.getQuadState(),
          });
          return;
        }
        const freeQuota = driver.clearFreeQuotaOverride(modelId);
        sendJson(res, 200, {
          ok: true,
          ...workbuddySourceMeta(sourceId),
          modelId,
          freeQuota: freeQuota ?? null,
          freeQuotas: driver.getFreeQuotas(),
          quad: driver.getQuadState(),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'internal_error';
        sendJson(res, 400, { ok: false, error: message });
      }
    })();
    return true;
  }

  if (method === 'POST') {
    const controller = new AbortController();
    // Node 22 fires `req.on('close')` as soon as the request body is fully read,
    // which would abort every POST prematurely. Abort only when the *response*
    // closes before it finished writing (i.e. the client actually disconnected).
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    void (async () => {
      try {
        const body = await readBody(req, controller.signal);

        if (pathname === '/_hub/orchestrator/runs') {
          const sessionLookup = extractSessionIdFromRequest(req, url, body);
          if (sessionLookup.provided && !sessionLookup.sessionId) {
            sendJson(res, 400, {
              ok: false,
              error: 'invalid_session_id',
              hint: 'Provide a valid sessionId (1-128 chars).',
            });
            return;
          }
          const routingSessionId = sessionLookup.sessionId ?? undefined;
          const orchArchitecture = options.store.getEffectiveState(routingSessionId).architecture;
          const orchArchitectureMode = resolveArchitecturePolicy(orchArchitecture).mode;
          if (
            orchArchitectureMode === 'boss' &&
            !options.advisorCoordinator?.hasClaimedManagerDirective(routingSessionId)
          ) {
            sendJson(res, 409, {
              ok: false,
              error: 'BOSS_DIRECTIVE_REQUIRED',
              code: 'BOSS_DIRECTIVE_REQUIRED',
              hint: 'Gemini 主导模式下必须先调用 boss_manager_inbox 并经 boss_manager_claim 认领用户已确认的 Gemini 指令；无已认领指令时禁止派发任何 subagent。',
            });
            return;
          }
          const created = await getOrchestratorService(options).createRun(
            body as unknown as CreateOrchestratorRunInput,
          );
          sendJson(res, 200, created);
          return;
        }
        const orchAbortMatch = /^\/_hub\/orchestrator\/runs\/([^/]+)\/abort$/.exec(pathname);
        if (orchAbortMatch) {
          let runId: string;
          try {
            runId = decodeURIComponent(orchAbortMatch[1]);
          } catch {
            sendJson(res, 400, { ok: false, error: 'invalid_run_id' });
            return;
          }
          const result = await getOrchestratorService(options).abortRun(runId);
          sendJson(res, 200, result);
          return;
        }
        const orchCheckpointSaveMatch =
          /^\/_hub\/orchestrator\/runs\/([^/]+)\/checkpoints\/([^/]+)$/.exec(pathname);
        if (orchCheckpointSaveMatch) {
          let runId: string;
          let taskId: string;
          try {
            runId = decodeURIComponent(orchCheckpointSaveMatch[1]);
            taskId = decodeURIComponent(orchCheckpointSaveMatch[2]);
          } catch {
            sendJson(res, 400, { ok: false, error: 'invalid_path_id' });
            return;
          }
          const result = getOrchestratorService(options).saveCheckpoint(
            runId,
            taskId,
            body as unknown as OrchestratorCheckpointSaveInput,
          );
          sendJson(res, 200, result);
          return;
        }
        const orchResumeMatch = /^\/_hub\/orchestrator\/runs\/([^/]+)\/resume$/.exec(pathname);
        if (orchResumeMatch) {
          let runId: string;
          try {
            runId = decodeURIComponent(orchResumeMatch[1]);
          } catch {
            sendJson(res, 400, { ok: false, error: 'invalid_run_id' });
            return;
          }
          const result = await getOrchestratorService(options).resumeRun(runId);
          sendJson(res, 200, result);
          return;
        }

        if (pathname === '/_hub/providers/accounts') {
          const store = options.providerAccounts;
          if (!store) {
            sendJson(res, 503, { ok: false, error: 'provider_accounts_unavailable' });
            return;
          }
          const actionName = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
          const buildKey = (providerId: string, accountId: string): string | null => {
            const pid = parseProviderId(providerId);
            if (!pid) return null;
            const family = pid.startsWith('qoder') ? 'qoder' : 'trae';
            const region = pid.endsWith('-cn') ? 'cn' : 'global';
            return `${family}:${region}:${accountId}`;
          };
          const broadcast = () => {
            try {
              options.broadcastState?.();
            } catch {
              /* best-effort */
            }
          };
          try {
            if (actionName === 'add') {
              const providerId = parseProviderId(body.providerId ?? body.provider);
              if (!providerId) {
                sendJson(res, 400, { ok: false, error: 'invalid_provider' });
                return;
              }
              const accountId = body.accountId;
              if (typeof accountId !== 'string' || !accountId.trim()) {
                sendJson(res, 400, { ok: false, error: 'invalid_account_id' });
                return;
              }
              const account = store.addAccount({
                providerId,
                accountId,
                ...(typeof body.label === 'string' ? { label: body.label } : {}),
              });
              broadcast();
              sendJson(res, 200, {
                ok: true,
                account: toProviderAccountPublic(account, store.getActiveAccount(providerId)?.accountKey),
              });
              return;
            }
            if (actionName === 'activate') {
              let providerId = parseProviderId(body.providerId ?? body.provider);
              let accountId = typeof body.accountId === 'string' ? body.accountId : undefined;
              const fromKey = parseProviderAccountKey(body.accountKey);
              if (!providerId && fromKey) providerId = parseProviderId(fromKey.providerId);
              if (!accountId && fromKey) accountId = fromKey.accountId;
              if (!providerId || !accountId) {
                sendJson(res, 400, { ok: false, error: 'invalid_account' });
                return;
              }
              const account = store.setActive(providerId, accountId);
              broadcast();
              sendJson(res, 200, {
                ok: true,
                account: toProviderAccountPublic(account, store.getActiveAccount(providerId)?.accountKey),
              });
              return;
            }
            if (actionName === 'remove') {
              let accountKey = typeof body.accountKey === 'string' ? body.accountKey : undefined;
              if (!accountKey) {
                const providerId = parseProviderId(body.providerId ?? body.provider);
                if (providerId && typeof body.accountId === 'string') {
                  accountKey = buildKey(providerId, body.accountId) ?? undefined;
                }
              }
              if (!accountKey) {
                sendJson(res, 400, { ok: false, error: 'invalid_account' });
                return;
              }
              store.removeAccount(accountKey);
              broadcast();
              sendJson(res, 200, { ok: true });
              return;
            }
            if (actionName === 'launch-info') {
              const key = typeof body.accountKey === 'string' ? body.accountKey.trim() : '';
              if (!key) {
                sendJson(res, 400, { ok: false, error: 'invalid_account' });
                return;
              }
              const launch = store.getLaunchDescriptor(key);
              if (!launch) {
                sendJson(res, 404, { ok: false, error: 'ACCOUNT_NOT_FOUND' });
                return;
              }
              sendJson(res, 200, { ok: true, launch });
              return;
            }
            sendJson(res, 400, { ok: false, error: 'unknown_action' });
            return;
          } catch (error) {
            if (error instanceof ProviderAccountError) {
              const status = error.code === 'ACCOUNT_NOT_FOUND' ? 404 : 400;
              sendJson(res, status, { ok: false, error: error.code, message: error.message });
              return;
            }
            throw error;
          }
        }

        if (pathname === '/_hub/provider-groups') {
          const action = str(body.action) || 'upsert';
          const mgr = new ProviderGroupManager(options.store.getProviderGroups());
          if (action === 'delete') {
            const groupId = str(body.id) || str(body.groupId);
            if (!groupId) return sendJson(res, 400, { ok: false, error: 'missing_group_id' });
            const deleted = mgr.deleteGroup(groupId);
            options.store.setProviderGroups(mgr.toRecord());
            try { options.broadcastState?.(); } catch { /* best-effort */ }
            return sendJson(res, 200, { ok: true, deleted, groups: mgr.listGroups() });
          }
          const id = str(body.id) || str(body.groupId) || 'free-pool';
          const providerIds = Array.isArray(body.providerIds)
            ? body.providerIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            : [];
          const group = mgr.upsertGroup({
            id,
            ...(typeof body.name === 'string' && body.name.trim() ? { name: body.name.trim() } : {}),
            ...(providerIds.length > 0 ? { providerIds } : {}),
            ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
            ...(typeof body.taskScope === 'string' ? { taskScope: body.taskScope as any } : {}),
            ...(typeof body.maxConcurrencyPerProvider === 'number' ? { maxConcurrencyPerProvider: body.maxConcurrencyPerProvider } : {}),
            ...(typeof body.maxGroupConcurrency === 'number' ? { maxGroupConcurrency: body.maxGroupConcurrency } : {}),
            ...(typeof body.autoBalance === 'boolean' ? { autoBalance: body.autoBalance } : {}),
          });
          options.store.setProviderGroups(mgr.toRecord());
          try { options.broadcastState?.(); } catch { /* best-effort */ }
          return sendJson(res, 200, {
            ok: true,
            group,
            status: mgr.getGroupStatus(group.id, options.store.getState()),
          });
        }

        if (pathname === '/_hub/free-pool/batch') {
          const action = str(body.action);
          const allProviders = options.store.getConfigs().providers.providers;
          const summaryBefore = buildSafePoolSummary(allProviders, options.store.getState());
          const group = str(body.group);
          const targetIds: string[] = Array.isArray(body.providerIds)
            ? body.providerIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            : group
              ? (summaryBefore.groups[group] ?? [])
              : [];

          if (action === 'enable' || action === 'disable') {
            const disable = action === 'disable';
            for (const pid of targetIds) {
              options.store.setProviderDisabled(pid, disable);
            }
            try { options.broadcastState?.(); } catch { /* best-effort */ }
            const pool = buildSafePoolSummary(allProviders, options.store.getState());
            return sendJson(res, 200, { ok: true, action, affected: targetIds, pool });
          }
          if (action === 'clear_cooldown') {
            const state = options.store.getState();
            const keys = Object.keys(state.cooldowns || {}).filter((k) =>
              targetIds.length === 0 || targetIds.some((pid) => k === pid || k.startsWith(`${pid}:`)),
            );
            for (const key of keys) {
              options.store.setCooldown(key, { until: new Date(0).toISOString(), reason: 'manual_clear' });
            }
            try { options.broadcastState?.(); } catch { /* best-effort */ }
            const pool = buildSafePoolSummary(allProviders, options.store.getState());
            return sendJson(res, 200, { ok: true, action, cleared: keys, pool });
          }
          if (action === 'set_priority') {
            const order = Array.isArray(body.order)
              ? body.order.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              : targetIds;
            const enabled = typeof body.enabled === 'boolean' ? body.enabled : true;
            options.store.setProviderPriority({ enabled, order });
            try { options.broadcastState?.(); } catch { /* best-effort */ }
            return sendJson(res, 200, { ok: true, action, order, enabled });
          }
          if (action === 'import') {
            const rawInput = typeof body.input === 'string' || Array.isArray(body.input)
              ? (body.input as string | BatchImportRow[])
              : '';
            const parsed = parseBatchProviderImport(rawInput);
            return sendJson(res, 200, {
              ok: true,
              action,
              importedCount: parsed.items.length,
              providerIds: parsed.items.map((i) => i.config.id),
              errors: parsed.errors,
            });
          }
          return sendJson(res, 400, {
            ok: false,
            error: 'invalid_batch_action',
            hint: 'Use enable, disable, clear_cooldown, set_priority, or import.',
          });
        }
        if (pathname === '/_hub/providers/accounts/import-local') {
          if (!options.providerAccounts) {
            return sendJson(res, 503, { ok: false, error: 'provider_accounts_unavailable' });
          }
          const pid = str(body.providerId);
          if (pid !== 'qoder-cn' && pid !== 'qoder-global' && pid !== 'trae-cn' && pid !== 'trae-global') {
            return sendJson(res, 400, { ok: false, error: 'invalid_provider', hint: 'Use qoder-cn, qoder-global, trae-cn, or trae-global.' });
          }
          const imported = options.providerAccounts.importLocalLoginSnapshot(pid, {
            ...(str(body.accountId) ? { accountId: str(body.accountId) } : {}),
            ...(str(body.label) ? { label: str(body.label) } : {}),
          });
          try { options.broadcastState?.(); } catch { /* best-effort */ }
          return sendJson(res, 200, { ok: true, ...imported });
        }
        if (pathname === '/_hub/providers/cli/probe') {
          const rawId = str(body.providerId) || str(body.family);
          const providerId = parseProviderId(rawId);
          const family = qoderTraeFamilyOf(providerId ?? rawId);
          if (!family) {
            return sendJson(res, 400, { ok: false, error: 'invalid_provider', hint: 'Use qoder or trae.' });
          }
          const probeEnv = buildQoderTraeCliProbeEnv(
            family,
            providerId ?? rawId,
            options.providerAccounts,
            options.env ?? process.env,
          );
          const probe = probeQoderTraeCliModels(family, probeEnv);
          const ok = probe.available && probe.models.length > 0;
          return sendJson(res, 200, {
            ...probe,
            ok,
            family,
            ...(ok ? {} : { error: probe.error ?? `${family} CLI returned no models` }),
          });
        }
        const providerCheckinRoute = /^\/_hub\/providers\/checkin\/(claim|trigger)$/.test(pathname);
        const providerQuotaRoute = pathname === '/_hub/providers/quota/refresh';
        if (providerCheckinRoute || providerQuotaRoute) {
          const rawId = [
            body.providerId,
            body.provider,
            body.accountKey,
            url.searchParams.get('providerId'),
            url.searchParams.get('provider'),
          ].find(
            (candidate) =>
              candidate !== undefined &&
              candidate !== null &&
              (typeof candidate !== 'string' || candidate.trim() !== ''),
          );
          const providerId = parseProviderId(rawId);
          const invalidHint = 'Use trae-cn, trae-global, qoder-cn, or qoder-global.';
          if (!providerId) {
            sendJson(res, 400, { ok: false, error: 'invalid_provider', hint: invalidHint });
            return;
          }
          const scheduler = options.providerCheckinScheduler;
          if (!scheduler) {
            sendJson(res, 503, { ok: false, error: 'provider_checkin_unavailable' });
            return;
          }
          if (!scheduler.getRecords().some((rec) => rec.providerId === providerId)) {
            sendJson(res, 400, { ok: false, error: 'invalid_provider', hint: invalidHint });
            return;
          }
          if (providerCheckinRoute) {
            try {
              const result = await scheduler.trigger(providerId);
              const record = scheduler.getRecords().find((rec) => rec.providerId === providerId);
              sendJson(res, 200, {
                ok: result.ok,
                providerId,
                result,
                ...(record
                  ? { record: { ...record, running: scheduler.isRunning(providerId) } }
                  : {}),
              });
            } catch {
              sendJson(res, 500, { ok: false, error: 'provider_checkin_failed' });
            }
            return;
          }
          try {
            const refreshed = await scheduler.refreshQuota(providerId);
            sendJson(res, 200, {
              ok: refreshed.ok,
              providerId,
              ...(refreshed.quota ? { quota: refreshed.quota } : {}),
              ...(refreshed.code ? { code: refreshed.code } : {}),
            });
          } catch {
            sendJson(res, 500, { ok: false, error: 'provider_quota_failed' });
          }
          return;
        }
        const wbAuthMatch = /^\/_hub\/workbuddy(?:\/([^/]+))?\/(login|logout|verify)$/.exec(pathname);
        if (wbAuthMatch) {
          const action = wbAuthMatch[2] as 'login' | 'logout' | 'verify';
          let sourceId: WorkbuddySourceId | undefined;
          if (wbAuthMatch[1] !== undefined) {
            const normalizedPath = normalizeWorkbuddySourceId(wbAuthMatch[1]);
            if (!normalizedPath) return sendJson(res, 400, { ok: false, error: 'invalid_source' });
            sourceId = normalizedPath;
          } else {
            const rawCandidates: unknown[] = [
              body.sourceId,
              body.providerId,
              body.source,
              url.searchParams.get('sourceId'),
              url.searchParams.get('providerId'),
              url.searchParams.get('source'),
            ];
            for (const candidate of rawCandidates) {
              if (candidate === undefined || candidate === null) continue;
              if (typeof candidate === 'string' && !candidate.trim()) continue;
              const normalized = normalizeWorkbuddySourceId(candidate);
              if (!normalized) return sendJson(res, 400, { ok: false, error: 'invalid_source' });
              sourceId = normalized;
              break;
            }
            if (!sourceId) sourceId = getActiveWorkbuddySource(options);
          }
          const authService = options.workbuddyAuth;
          if (!authService) {
            return sendJson(res, 503, { ok: false, error: 'workbuddy_auth_unavailable' });
          }
          const meta = workbuddySourceMeta(sourceId);
          const readAuth = () => {
            try {
              const fromService = authService.getAuth?.(sourceId);
              if (fromService) return fromService;
            } catch {
              /* fall through */
            }
            try {
              const state = options.store.getState() as unknown as {
                workbuddySources?: Partial<Record<WorkbuddySourceId, { auth?: unknown }>>;
                workbuddy?: { auth?: unknown };
              };
              return (
                state.workbuddySources?.[sourceId]?.auth ??
                (sourceId === WORKBUDDY_SOURCE_CN ? state.workbuddy?.auth : undefined)
              );
            } catch {
              return undefined;
            }
          };
          const readQuad = () => {
            try {
              return pickWorkbuddyDriver(options, sourceId)?.getQuadState?.();
            } catch {
              return undefined;
            }
          };
          if (action === 'login') {
            const result = await authService.login(sourceId, {
              forceReauth: body.forceReauth === true,
              ...(options.openExternal
                ? {
                    openExternal: options.openExternal as (
                      url: string,
                    ) => void | Promise<unknown>,
                  }
                : {}),
            });
            return sendJson(res, 200, {
              ...result,
              ok: result.ok,
              ...meta,
              auth: readAuth(),
              quad: readQuad(),
            });
          }
          if (action === 'logout') {
            const result = await authService.logout(sourceId);
            return sendJson(res, 200, {
              ...result,
              ok: result.ok,
              ...meta,
              auth: readAuth(),
              quad: readQuad(),
            });
          }
          const result = await authService.probe(sourceId);
          return sendJson(res, 200, {
            ok: result.ok,
            ...meta,
            result,
            auth: readAuth(),
            quad: readQuad(),
          });
        }
        if (pathname === '/_hub/telemetry/report') {
          const phase = str(body.phase);
          const id = str(body.id);
          if (!phase || !TELEMETRY_PHASES.includes(phase)) {
            return sendJson(res, 400, { ok: false, error: 'invalid_phase' });
          }
          if (!id) return sendJson(res, 400, { ok: false, error: 'id_required' });
          options.onTelemetryReport?.(body);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (pathname.startsWith('/_hub/advisor/')) {
          const coordinator = options.advisorCoordinator;
          if (!coordinator) {
            sendJson(res, 503, { ok: false, error: 'advisor_not_configured' });
            return;
          }
          if (pathname === '/_hub/advisor/poll-once') {
            const workspacePath = str(body.workspacePath);
            const sessionId = str(body.sessionId);
            const result = await coordinator.pollOnce({
              ...(workspacePath ? { workspacePath } : {}),
              ...(sessionId ? { sessionId } : {}),
            });
            sendJson(res, 200, result);
            return;
          }
          if (pathname === '/_hub/advisor/wake') {
            const directiveId = str(body.directiveId);
            const workspacePath = str(body.workspacePath);
            const result = coordinator.wake({
              ...(directiveId ? { directiveId } : {}),
              ...(workspacePath ? { workspacePath } : {}),
            });
            sendJson(res, 200, result);
            return;
          }
          if (pathname === '/_hub/advisor/enable') {
            const workspacePath = str(body.workspacePath);
            sendJson(res, 200, coordinator.enable(workspacePath ? { workspacePath } : {}));
            return;
          }
          if (pathname === '/_hub/advisor/disable') {
            sendJson(res, 200, coordinator.disable());
            return;
          }
          if (pathname === '/_hub/advisor/emergency-stop') {
            const reason = str(body.reason);
            sendJson(res, 200, coordinator.emergencyStop(reason || undefined));
            return;
          }
          if (pathname === '/_hub/advisor/push-facts') {
            const sessionId = str(body.sessionId);
            const result = await coordinator.pushFacts(sessionId ? { sessionId } : {});
            if (!result.ok) {
              sendJson(res, result.code === 'ADVISOR_UNAVAILABLE' ? 503 : 502, result);
              return;
            }
            sendJson(res, 200, result);
            return;
          }
          if (pathname === '/_hub/advisor/lead/enter') {
            const result = await coordinator.leadEnter({
              sessionId: body.sessionId,
              workspacePath: body.workspacePath,
            });
            sendJson(res, 200, result);
            return;
          }
          if (pathname === '/_hub/advisor/lead/exit') {
            const result = await coordinator.leadExit({
              sessionId: body.sessionId,
              workspacePath: body.workspacePath,
              restoreArchitecture: body.restoreArchitecture,
              previousArchitecture: body.previousArchitecture,
            });
            sendJson(res, 200, result);
            return;
          }
          if (pathname === '/_hub/advisor/lead/register-fork') {
            const result = coordinator.leadRegisterFork({
              parentSessionId: body.parentSessionId,
              forkSessionId: body.forkSessionId,
              workspacePath: body.workspacePath,
            });
            sendJson(res, 200, result);
            return;
          }
          if (pathname === '/_hub/advisor/manager/claim') {
            const sessionLookup = extractSessionIdFromRequest(req, url, body);
            if (sessionLookup.provided && !sessionLookup.sessionId) {
              sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
              return;
            }
            const result = coordinator.claimManagerItem({
              directiveId: body.directiveId,
              sessionId: body.sessionId ?? sessionLookup.sessionId ?? undefined,
            });
            sendJson(res, 200, result);
            return;
          }
          if (pathname === '/_hub/advisor/manager/report') {
            const sessionLookup = extractSessionIdFromRequest(req, url, body);
            if (sessionLookup.provided && !sessionLookup.sessionId) {
              sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
              return;
            }
            const result = await coordinator.reportManagerItem({
              directiveId: body.directiveId,
              sessionId: body.sessionId ?? sessionLookup.sessionId ?? undefined,
              status: body.status,
              summary: body.summary,
              modifiedPaths: body.modifiedPaths,
              code: body.code,
            });
            sendJson(res, 200, result);
            return;
          }
          sendJson(res, 404, { ok: false, error: 'not_found' });
          return;
        }
        if (pathname === '/_hub/offload' || pathname === '/_hub/delegate') {
          const sessionLookup = extractSessionIdFromRequest(req, url, body);
          if (sessionLookup.provided && !sessionLookup.sessionId) {
            sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
            return;
          }
          const routingSessionId = sessionLookup.sessionId ?? undefined;
          const effectiveDispatchState = options.store.getEffectiveState(routingSessionId);
          const isOffload = pathname === '/_hub/offload';
          const packetRaw = body.packet;
          const packetObj =
            packetRaw !== null && typeof packetRaw === 'object' && !Array.isArray(packetRaw)
              ? (packetRaw as Record<string, unknown>)
              : undefined;
          const soloDirs = [str(body.cwd), str(packetObj?.writeDomain)].filter(Boolean);
          const archState = effectiveDispatchState.architecture;
          const archPolicy = resolveArchitecturePolicy(archState);
          const architectureMode = archPolicy.mode;
          if (architectureMode === 'solo' || isSoloModeActive({ env: options.env ?? process.env, dirs: soloDirs })) {
            sendJson(res, 409, {
              ok: false,
              error: 'SOLO_MODE_ACTIVE',
              code: 'SOLO_MODE_ACTIVE',
              hint:
                architectureMode === 'solo'
                  ? 'Solo mode is active in Subagent Hub; switch architecture away from Solo to dispatch subagents.'
                  : 'Solo mode is active; the main agent must implement directly without dispatching subagents.',
            });
            return;
          }
          if (!archPolicy.allowSubagents) {
            sendJson(res, 409, {
              ok: false,
              error: 'ARCHITECTURE_MODE_BLOCKED',
              code: 'ARCHITECTURE_MODE_BLOCKED',
              hint: 'Custom architecture rule disables subagent dispatch (allowSubagents=false).',
              architecturePolicy: archPolicy,
            });
            return;
          }
          if (architectureMode === 'boss' && !options.advisorCoordinator?.hasClaimedManagerDirective(routingSessionId)) {
            sendJson(res, 409, {
              ok: false,
              error: 'BOSS_DIRECTIVE_REQUIRED',
              code: 'BOSS_DIRECTIVE_REQUIRED',
              hint: 'Gemini 主导模式下必须先调用 boss_manager_inbox 并经 boss_manager_claim 认领用户已确认的 Gemini 指令；无已认领指令时禁止派发任何 subagent。',
            });
            return;
          }

          const mainAgentView = options.store.getMainAgentView();
          const packetOnly = mainAgentView.state.operatingMode === 'packet_only';
          if (packetOnly && packetRaw === undefined) {
            const bossRequired = archPolicy.requiresPacket && archPolicy.dispatchOnly;
            sendJson(res, 400, {
              ok: false,
              error: bossRequired ? 'BOSS_PACKET_REQUIRED' : 'MAIN_AGENT_PACKET_REQUIRED',
              code: bossRequired ? 'BOSS_PACKET_REQUIRED' : 'MAIN_AGENT_PACKET_REQUIRED',
              ...(bossRequired ? { mainAgentCode: 'MAIN_AGENT_PACKET_REQUIRED' } : {}),
              hint: bossRequired
                ? 'BOSS architecture dispatches Contract v1 packets only; direct/legacy implementation is forbidden.'
                : 'MainAgent is in packet_only mode; provide a Contract v1 packet for dispatch.',
            });
            return;
          }

          if (packetRaw !== undefined) {
            const packet = validateTaskPacket(packetRaw, { architectureState: archState });
            const requiredTool = isOffload ? 'offload_fast_task' : 'delegate_heavy_subagent';
            if (packet.tool !== requiredTool) {
              throw new ContractViolationError(
                'TOOL_ROUTE_MISMATCH',
                `${pathname} requires packet.tool === "${requiredTool}" (got "${packet.tool}")`,
                400,
              );
            }
            assertMainAgentPacketDispatchAllowed(packet, {
              env: options.env ?? process.env,
              lockedTarget: effectiveDispatchState.routing?.lockedTarget,
              architectureMode,
              architectureState: archState,
              mainAgentState: mainAgentView.state,
            });
            const envelope = buildDispatchEnvelope(packet, {
              compaction: options.getCompactionConfig?.(),
              architectureState: archState,
            });
            const effectivePacket = envelope.packet;
            if (routingSessionId) {
              (envelope.request as { routing_session_id?: string }).routing_session_id = routingSessionId;
            }
            const reportOpts = options.hubDir ? { hubDir: options.hubDir } : {};
            try {
              const result = isOffload
                ? await options.tasks.runOffload(
                    envelope.request as Parameters<typeof options.tasks.runOffload>[0],
                  )
                : await options.tasks.runDelegate(
                    envelope.request as Parameters<typeof options.tasks.runDelegate>[0],
                  );
              const report = buildSubagentReportFromTaskResult(effectivePacket, result, reportOpts);
              const acceptance = acceptSubagentReport(effectivePacket, report, reportOpts);
              const blind = archPolicy.blindMainAgent === true;
              if (packetOnly || blind) {
                const compact = buildMainAgentCompactReturn({
                  report,
                  acceptance,
                  maxTokens: mainAgentView.state.maxReturnTokens,
                  blind,
                  ...(typeof result.text === 'string' ? { rawText: result.text } : {}),
                  ...(archPolicy.dispatchOnly
                    ? { decisions: ['BOSS: dispatch + verify only; implementation delegated.'] }
                    : {}),
                });
                const bossVerification = archPolicy.dispatchOnly
                  ? {
                      dispatchOnly: true,
                      canImplement: false,
                      verificationRequired: true,
                      verified: acceptance.accepted,
                      requirementsImplemented: acceptance.accepted,
                      reasons: acceptance.reasons,
                      nextAction: compact.nextAction,
                    }
                  : undefined;
                sendJson(res, 200, {
                  ok: true,
                  taskId: result.taskId,
                  ...(result.sessionId ? { sessionId: result.sessionId } : {}),
                  provider: result.provider,
                  model: result.model,
                  spent: result.spent,
                  tokens: result.tokens,
                  ...(result.metaLine ? { metaLine: result.metaLine } : {}),
                  text: compact.summary,
                  contract: { version: CONTRACT_VERSION, accepted: acceptance.accepted, reasons: acceptance.reasons },
                  mainAgent: compact,
                  architecturePolicy: archPolicy,
                  ...(blind ? { blind: true } : {}),
                  ...(bossVerification ? { bossVerification } : {}),
                });
                return;
              }
              sendJson(res, 200, {
                ok: true,
                ...result,
                report,
                contract: { version: CONTRACT_VERSION, accepted: acceptance.accepted, reasons: acceptance.reasons },
                architecturePolicy: archPolicy,
              });
              return;
            } catch (error) {
              const failure = classifyContractFailure(error);
              const message = error instanceof Error ? error.message : String(error);
              const errObj =
                error !== null && typeof error === 'object'
                  ? (error as Record<string, unknown>)
                  : {};
              const failureReport = buildSubagentReport({
                packet: effectivePacket,
                taskId: str(errObj.taskId) || str(errObj.task_id),
                status: 'failed',
                summary: message,
                failure,
                ...reportOpts,
              });
              const errStatus =
                typeof errObj.status === 'number' && errObj.status >= 400 && errObj.status < 500
                  ? errObj.status
                  : 500;
              sendJson(res, errStatus, {
                ok: false,
                error: message,
                code: str(errObj.code) || failure.code,
                report: failureReport,
                contract: { version: CONTRACT_VERSION, accepted: false, reasons: [failure.kind] },
              });
              return;
            }
          }

          // Legacy path (no contract packet): exact original mapping, plus BOSS/blind guards.
          if (archPolicy.requiresPacket) {
            sendJson(res, 400, {
              ok: false,
              error: 'BOSS_PACKET_REQUIRED',
              code: 'BOSS_PACKET_REQUIRED',
              mainAgentCode: 'MAIN_AGENT_PACKET_REQUIRED',
              hint: 'BOSS architecture dispatches Contract v1 packets only; direct/legacy implementation is forbidden.',
            });
            return;
          }
          const prompt = str(body.prompt);
          if (!prompt) return sendJson(res, 400, { ok: false, error: 'prompt_required' });
          const request = {
            prompt,
            ...(str(body.context) ? { context: str(body.context)! } : {}),
            ...(strArray(body.files) ? { files: strArray(body.files)! } : {}),
            ...(str(body.tier) ? { tier: str(body.tier)! } : {}),
            ...(str(body.engine) ? { engine: str(body.engine)! } : {}),
            ...(str(body.workbuddy_model) ? { workbuddy_model: str(body.workbuddy_model)! } : {}),
            ...(str(body.session_id) ? { session_id: str(body.session_id)! } : {}),
            ...(routingSessionId ? { routing_session_id: routingSessionId } : {}),
            ...(str(body.thinking_level) ? { thinking_level: body.thinking_level as never } : {}),
            ...(typeof body.permission_mode === 'string' ? { permission_mode: body.permission_mode } : {}),
            ...(str(body.cwd) ? { cwd: str(body.cwd)! } : {}),
            ...(Array.isArray(body.messages) ? { messages: body.messages as ContextMessage[] } : {}),
          };
          const result = isOffload
            ? await options.tasks.runOffload(request)
            : await options.tasks.runDelegate(request);
          if (archPolicy.blindMainAgent) {
            const outputChars = typeof result.text === 'string' ? result.text.length : 0;
            const manifestSummary =
              `[manifests-only] task=${result.taskId} status=completed provider=${result.provider} ` +
              `model=${result.model} changedPaths=0 artifacts=0 outputChars=${outputChars}`;
            const { text: _rawText, ...rest } = result;
            sendJson(res, 200, {
              ok: true,
              ...rest,
              text: manifestSummary,
              blind: true,
              architecturePolicy: archPolicy,
              manifest: {
                taskId: result.taskId,
                ...(result.sessionId ? { sessionId: result.sessionId } : {}),
                provider: result.provider,
                model: result.model,
                spent: result.spent,
                tokens: result.tokens,
                outputChars,
              },
            });
            return;
          }
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        if (pathname.startsWith('/_hub/tasks/') && pathname.endsWith('/message')) {
          const rawId = pathname.slice('/_hub/tasks/'.length, -'/message'.length);
          let taskId = '';
          try {
            taskId = decodeURIComponent(rawId);
          } catch {
            taskId = '';
          }
          if (!taskId || taskId.includes('/')) {
            sendJson(res, 404, { ok: false, error: 'task_not_found', code: 'task_not_found' });
            return;
          }
          const message = str(body.message) ?? str(body.text) ?? '';
          const result = await options.tasks.sendTaskMessage(taskId, message);
          sendJson(res, result.httpStatus, result);
          return;
        }
        if (pathname === '/_hub/abort') {
          const taskId = str(body.task_id);
          if (!taskId) return sendJson(res, 400, { ok: false, error: 'task_id_required' });
          const result = options.tasks.abortTask(taskId);
          sendJson(res, 200, result);
          return;
        }
        if (pathname === '/_hub/config/reload') {
          options.store.reloadConfigs();
          sendJson(res, 200, { ok: true });
          return;
        }
        if (pathname === '/_hub/provider/config') {
          const rawProviderId =
            str(body.providerId) ?? str(body.id) ?? str(body.sourceId) ?? str(body.source);
          const providerId = normalizeWorkbuddySourceId(rawProviderId) ?? rawProviderId;
          if (!providerId) return sendJson(res, 400, { ok: false, error: 'provider_id_required' });
          const patch: UpdateProviderConfigInput = {};
          if (body.apiKey !== undefined) {
            if (typeof body.apiKey !== 'string') {
              return sendJson(res, 400, { ok: false, error: 'invalid_api_key' });
            }
            patch.apiKey = body.apiKey;
          }
          if (body.baseUrl !== undefined) {
            if (typeof body.baseUrl !== 'string') {
              return sendJson(res, 400, { ok: false, error: 'invalid_base_url' });
            }
            patch.baseUrl = body.baseUrl;
          }
          if (body.apiFormat !== undefined) {
            if (typeof body.apiFormat !== 'string') return sendJson(res, 400, { ok: false, error: 'invalid_api_format' });
            patch.apiFormat = body.apiFormat as UpdateProviderConfigInput['apiFormat'];
          }
          if (body.models !== undefined) {
            if (!Array.isArray(body.models)) return sendJson(res, 400, { ok: false, error: 'invalid_models' });
            patch.models = body.models as UpdateProviderConfigInput['models'];
          }
          if (body.mergeMode !== undefined) {
            if (body.mergeMode !== 'replace' && body.mergeMode !== 'merge_preserve_manual') return sendJson(res, 400, { ok: false, error: 'invalid_merge_mode' });
            patch.mergeMode = body.mergeMode;
          }
          if (body.pricing !== undefined) {
            if (typeof body.pricing !== 'object' || body.pricing === null || Array.isArray(body.pricing)) return sendJson(res, 400, { ok: false, error: 'invalid_pricing' });
            patch.pricing = body.pricing as UpdateProviderConfigInput['pricing'];
          }
          if (Object.keys(patch).length === 0) {
            return sendJson(res, 400, { ok: false, error: 'patch_required' });
          }
          let snapshot = options.store.updateProviderConfig(providerId, patch);
          const autoPricing = patch.models !== undefined && options.hubDir
            ? await autoRefreshProviderPricingForHub(
                { store: options.store, hubDir: options.hubDir, providerId, trigger: 'models_update' },
                { ...(options.env ? { env: options.env } : {}), ...(options.providerPricingDeps ?? {}), ...(options.pricingCatalog ? { pricingCatalog: options.pricingCatalog } : {}) },
              )
            : undefined;
          if (autoPricing && autoPricing.updatedModels > 0) snapshot = options.store.getPublicSnapshot();
          sendJson(res, 200, { ok: true, snapshot: enrichSnapshot(snapshot, options), ...(autoPricing?.attempted ? { pricingRefresh: autoPricing } : {}) });
          return;
        }
        if (pathname === '/_hub/provider/add') {
          const input: AddProviderInput = {
            label: typeof body.label === 'string' ? body.label : '',
            kind: body.kind as AddProviderInput['kind'],
            baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : '',
            ...(body.id !== undefined ? { id: body.id as string } : {}),
            ...(body.apiKey !== undefined ? { apiKey: body.apiKey as string } : {}),
            ...(body.defaultModel !== undefined ? { defaultModel: body.defaultModel as string } : {}),
            ...(typeof body.apiFormat === 'string' ? { apiFormat: body.apiFormat as AddProviderInput['apiFormat'] } : {}),
            ...(Array.isArray(body.models) ? { models: body.models as AddProviderInput['models'] } : {}),
            ...(typeof body.pricing === 'object' && body.pricing !== null && !Array.isArray(body.pricing) ? { pricing: body.pricing as AddProviderInput['pricing'] } : {}),
          };
          const snapshot = options.store.addProvider(input);
          sendJson(res, 200, { ok: true, snapshot: enrichSnapshot(snapshot, options) });
          return;
        }
        if (pathname === '/_hub/provider/disabled') {
          const rawProviderId =
            str(body.providerId) ?? str(body.sourceId) ?? str(body.source);
          const providerId = normalizeWorkbuddySourceId(rawProviderId) ?? rawProviderId;
          if (!providerId) return sendJson(res, 400, { ok: false, error: 'provider_id_required' });
          if (typeof body.disabled !== 'boolean') {
            return sendJson(res, 400, { ok: false, error: 'disabled_boolean_required' });
          }
          const sessionId = str(body.sessionId);
          const state = options.store.setProviderDisabled(providerId, body.disabled, sessionId);
          const effective = sessionId ? options.store.getEffectiveState(sessionId) : state;
          const wbSource = normalizeWorkbuddySourceId(providerId);
          sendJson(res, 200, {
            ok: true,
            providerId,
            ...(sessionId ? { sessionId } : {}),
            ...(wbSource ? workbuddySourceMeta(wbSource) : {}),
            state: effective,
          });
          return;
        }
        if (pathname === '/_hub/provider/delete') {
          const rawId = str(body.providerId) ?? str(body.id) ?? str(body.sourceId) ?? str(body.source);
          if (!rawId) return sendJson(res, 400, { ok: false, error: 'provider_id_required' });
          const source = body.source === 'builtin' || body.source === 'custom_config' || body.source === 'custom_models' ? body.source : undefined;
          const result = deleteProviderForHub({ store: options.store, tasks: options.tasks, providerId: rawId, force: body.force === true, ...(source ? { source } : {}) });
          options.broadcastState?.();
          sendJson(res, 200, { ok: true, providerId: result.providerId, abortedTaskIds: result.abortedTaskIds, snapshot: enrichSnapshot(result.snapshot, options) });
          return;
        }
        if (pathname === '/_hub/provider/discover-models') {
          const params: import('./providerDiscovery').DiscoverProviderModelsParams = { kind: body.kind === 'local' ? 'local' : 'api', allowLan: body.allowLan === true };
          const rawId = str(body.providerId) ?? str(body.id) ?? str(body.sourceId) ?? str(body.source);
          if (rawId) params.providerId = rawId;
          if (str(body.baseUrl)) params.baseUrl = str(body.baseUrl);
          if (str(body.apiFormat)) params.apiFormat = str(body.apiFormat);
          if (str(body.apiKey)) params.apiKey = str(body.apiKey);
          const hint = str(body.providerHint) ?? str(body.provider);
          if (hint) params.providerHint = hint;
          const result = await discoverProviderModelsForHub({ store: options.store, ...params }, {
            ...(options.env ? { env: options.env } : {}),
            ...(options.providerAccounts ? { providerAccounts: options.providerAccounts } : {}),
            ...(options.providerDiscoveryDeps ?? {}),
          });
          if (!result.ok) {
            const status = result.error?.code === 'blocked_target' ? 403 : (typeof result.error?.status === 'number' && result.error.status >= 400 && result.error.status < 500 ? result.error.status : 400);
            return sendJson(res, status, { ok: false, error: result.error?.code ?? 'discovery_failed', code: result.error?.code ?? 'discovery_failed', message: result.error?.message ?? 'Model discovery failed', ...(result.warnings.length ? { warnings: result.warnings } : {}) });
          }
          const autoPricing = rawId && options.hubDir
            ? await autoRefreshProviderPricingForHub(
                { store: options.store, hubDir: options.hubDir, providerId: rawId, trigger: 'discovery' },
                { ...(options.env ? { env: options.env } : {}), ...(options.providerPricingDeps ?? {}), ...(options.pricingCatalog ? { pricingCatalog: options.pricingCatalog } : {}) },
              )
            : undefined;
          if (autoPricing && autoPricing.updatedModels > 0) options.broadcastState?.();
          sendJson(res, 200, { ...result, ...(autoPricing?.attempted ? { pricingRefresh: autoPricing } : {}) });
          return;
        }
        if (pathname === '/_hub/provider/refresh-pricing') {
          if (!options.hubDir) return sendJson(res, 503, { ok: false, error: 'hub_dir_unavailable' });
          const rawId = str(body.providerId) ?? str(body.id) ?? str(body.sourceId) ?? str(body.source);
          if (!rawId) return sendJson(res, 400, { ok: false, error: 'provider_id_required' });
          const result = await refreshProviderPricingForHub({ store: options.store, hubDir: options.hubDir, providerId: rawId, force: body.force !== false }, { ...(options.env ? { env: options.env } : {}), ...(options.providerPricingDeps ?? {}), ...(options.pricingCatalog ? { pricingCatalog: options.pricingCatalog } : {}) });
          if (result.updatedModels > 0) options.broadcastState?.();
          sendJson(res, 200, { ...result, snapshot: enrichSnapshot(result.snapshot, options) });
          return;
        }
        if (pathname === '/_hub/quota/refresh') {
          await options.quota.refreshAll();
          sendJson(res, 200, { ok: true });
          return;
        }
        if (pathname === '/_hub/workbuddy/models/refresh') {
          const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
          const modelsManager = pickWorkbuddyModelsManager(options, sourceId);
          if (!modelsManager) {
            return sendJson(res, 503, { ok: false, error: 'workbuddy_models_unavailable' });
          }
          const snapshot = await modelsManager.refresh();
          sendJson(res, 200, {
            ok: true,
            ...workbuddySourceMeta(sourceId),
            source: snapshot.syncSource,
            lastSyncedAt: snapshot.lastSyncedAt,
            stale: snapshot.stale === true,
            models: snapshot.models,
            snapshot,
          });
          return;
        }
        if (pathname === '/_hub/workbuddy/models/select') {
          const modelId = str(body.modelId);
          if (!modelId) return sendJson(res, 400, { ok: false, error: 'model_id_required' });
          const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
          const modelsManager = pickWorkbuddyModelsManager(options, sourceId);
          const snapshot = modelsManager ? modelsManager.selectModel(modelId) : null;
          options.store.setWorkbuddyConfig({ selectedModel: modelId }, sourceId);
          sendJson(res, 200, { ok: true, ...workbuddySourceMeta(sourceId), snapshot });
          return;
        }
        if (pathname === '/_hub/workbuddy/free-quota/reset-day') {
          const rawModelId = body.modelId ?? body.id;
          if (rawModelId !== undefined && typeof rawModelId !== 'string') {
            return sendJson(res, 400, { ok: false, error: 'invalid_model_id' });
          }
          const modelId = typeof rawModelId === 'string' && rawModelId.trim() ? rawModelId.trim() : undefined;
          const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
          const driver = pickWorkbuddyDriver(options, sourceId);
          if (!driver) return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
          const freeQuotas = driver.resetFreeQuotaDay(modelId);
          sendJson(res, 200, {
            ok: true,
            ...workbuddySourceMeta(sourceId),
            modelId: modelId ?? '*',
            freeQuotas,
            freeQuotaAlerts: driver.getFreeQuotaAlerts(),
            quad: driver.getQuadState(),
          });
          return;
        }
        if (pathname === '/_hub/workbuddy/checkin/dismiss-today') {
          const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
          const driver = pickWorkbuddyDriver(options, sourceId);
          if (!driver) return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
          const checkin = driver.dismissCheckinToday();
          sendJson(res, 200, {
            ok: true,
            ...workbuddySourceMeta(sourceId),
            checkin,
            quad: driver.getQuadState(),
          });
          return;
        }
        if (pathname === '/_hub/workbuddy/checkin/mark') {
          // Legacy route kept for safety: also dismisses locally (ignores claimSource).
          const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
          const driver = pickWorkbuddyDriver(options, sourceId);
          if (!driver) return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
          const checkin = driver.dismissCheckinToday();
          sendJson(res, 200, {
            ok: true,
            ...workbuddySourceMeta(sourceId),
            checkin,
            quad: driver.getQuadState(),
          });
          return;
        }
        if (pathname === '/_hub/workbuddy/checkin/claim') {
          const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
          const driver = pickWorkbuddyDriver(options, sourceId);
          if (!driver) return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
          if (!str(body.endpoint) && (options.checkinScheduler || options.hubDir)) {
            const checkinResult = options.checkinScheduler
              ? await options.checkinScheduler.trigger(sourceId)
              : await checkinWorkbuddySource(options.hubDir!, sourceId);
            const checkin =
              checkinResult.ok && checkinResult.outcome !== 'unsupported'
                ? driver.dismissCheckinToday()
                : undefined;
            sendJson(res, 200, {
              ok: checkinResult.ok,
              ...workbuddySourceMeta(sourceId),
              result: checkinResult,
              ...(checkin ? { checkin } : {}),
              quad: driver.getQuadState(),
            });
            return;
          }
          const result = await driver.claimViaApi(undefined, {
            ...(str(body.endpoint) ? { endpoint: str(body.endpoint)! } : {}),
            ...(str(body.token) ? { token: str(body.token)! } : {}),
          });
          sendJson(res, 200, {
            ok: result.ok,
            ...workbuddySourceMeta(sourceId),
            result,
            quad: driver.getQuadState(),
          });
          return;
        }
        if (pathname === '/_hub/workbuddy/health/reset') {
          const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
          const driver = pickWorkbuddyDriver(options, sourceId);
          if (!driver) return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
          const cliInstalled =
            typeof body.cliInstalled === 'boolean'
              ? body.cliInstalled
              : (options.cliReady ?? options.store.getPublicSnapshot().cliReady);
          const cliVersion = str(body.cliVersion);
          const credentialHealth = driver.resetCredentialHealth(cliInstalled, cliVersion);
          sendJson(res, 200, {
            ok: true,
            ...workbuddySourceMeta(sourceId),
            credentialHealth,
            quad: driver.getQuadState(),
          });
          return;
        }
        if (pathname === '/_hub/workbuddy/reconcile') {
          let remainingCredits: number | undefined;
          if (body.remainingCredits !== undefined) {
            if (typeof body.remainingCredits !== 'number' || !Number.isFinite(body.remainingCredits) || body.remainingCredits < 0) {
              return sendJson(res, 400, { ok: false, error: 'invalid_remaining_credits' });
            }
            remainingCredits = body.remainingCredits;
          }
          let expiringSoon: Array<{ amount: number; daysLeft: number }> | undefined;
          if (body.expiringSoon !== undefined) {
            if (!Array.isArray(body.expiringSoon)) {
              return sendJson(res, 400, { ok: false, error: 'invalid_expiring_soon' });
            }
            const parsedList: Array<{ amount: number; daysLeft: number }> = [];
            for (const entry of body.expiringSoon) {
              if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                return sendJson(res, 400, { ok: false, error: 'invalid_expiring_soon' });
              }
              const obj = entry as Record<string, unknown>;
              if (
                typeof obj.amount !== 'number' ||
                !Number.isFinite(obj.amount) ||
                obj.amount < 0 ||
                typeof obj.daysLeft !== 'number' ||
                !Number.isFinite(obj.daysLeft) ||
                obj.daysLeft < 0
              ) {
                return sendJson(res, 400, { ok: false, error: 'invalid_expiring_soon' });
              }
              parsedList.push({ amount: obj.amount, daysLeft: obj.daysLeft });
            }
            expiringSoon = parsedList;
          }
          const expiringAmount =
            typeof body.expiringAmount === 'number' && Number.isFinite(body.expiringAmount) && body.expiringAmount >= 0
              ? body.expiringAmount
              : undefined;
          let freeQuotaPercent: number | null | undefined;
          if (body.freeQuotaPercent !== undefined) {
            if (body.freeQuotaPercent === null) {
              freeQuotaPercent = null;
            } else if (
              typeof body.freeQuotaPercent !== 'number' ||
              !Number.isFinite(body.freeQuotaPercent) ||
              body.freeQuotaPercent < 0 ||
              body.freeQuotaPercent > 100
            ) {
              return sendJson(res, 400, { ok: false, error: 'invalid_free_quota_percent' });
            } else {
              freeQuotaPercent = body.freeQuotaPercent;
            }
          }
          const expiresAt = str(body.expiresAt);
          if (
            remainingCredits === undefined &&
            expiringSoon === undefined &&
            expiringAmount === undefined &&
            freeQuotaPercent === undefined
          ) {
            return sendJson(res, 400, { ok: false, error: 'reconcile_fields_required' });
          }
          const note = typeof body.note === 'string' ? body.note : undefined;
          const { sourceId, explicit: explicitSource } = resolveWorkbuddyRequestSource(options, body, url);
          const driver = pickWorkbuddyDriver(options, sourceId);
          const result = options.quota.reconcileWorkbuddyCredits(
            {
              ...(remainingCredits !== undefined ? { remainingCredits } : {}),
              ...(expiringSoon !== undefined ? { expiringSoon } : {}),
              ...(freeQuotaPercent !== undefined ? { freeQuotaPercent } : {}),
              ...(note !== undefined ? { note } : {}),
            },
            explicitSource ? sourceId : undefined,
          );
          if (expiringAmount !== undefined && expiresAt) {
            const packages = [
              { id: 'expiring', label: 'Expiring', remaining: expiringAmount, expiresAt },
              ...(remainingCredits !== undefined && remainingCredits > expiringAmount
                ? [{ id: 'base', label: 'Base', remaining: Number((remainingCredits - expiringAmount).toFixed(6)) }]
                : []),
            ];
            driver?.setPackages?.(packages);
          } else if (remainingCredits !== undefined) {
            driver?.setPackages?.([{ id: 'base', label: 'Base', remaining: remainingCredits }]);
          }
          sendJson(res, 200, {
            ok: true,
            ...workbuddySourceMeta(sourceId),
            data: result.data,
            snapshot: result.snapshot,
            quad: driver?.getQuadState?.(),
            freeQuota: driver?.getFreeQuota?.(),
          });
          return;
        }
        if (pathname === '/_hub/routing') {
          const sessionLookup = extractSessionIdFromRequest(req, url, body);
          if (sessionLookup.provided && !sessionLookup.sessionId) {
            return sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
          }
          const patch: { allowAgentPickEngine?: boolean; lockedTarget?: string | null } = {};
          if (body.allowAgentPickEngine !== undefined) {
            if (typeof body.allowAgentPickEngine !== 'boolean') {
              return sendJson(res, 400, {
                ok: false,
                error: 'invalid_allow_agent_pick_engine',
                hint: 'allowAgentPickEngine must be a boolean.',
              });
            }
            patch.allowAgentPickEngine = body.allowAgentPickEngine;
          }
          if (body.lockedTarget !== undefined) {
            const parsed = validateRoutingTargetInput(body.lockedTarget);
            if (!parsed.ok) {
              return sendJson(res, 400, {
                ok: false,
                error: parsed.error ?? 'invalid_locked_target',
                ...(parsed.hint ? { hint: parsed.hint } : {}),
              });
            }
            patch.lockedTarget = parsed.canonical;
          }
          if (patch.allowAgentPickEngine === undefined && patch.lockedTarget === undefined) {
            return sendJson(res, 400, {
              ok: false,
              error: 'routing_fields_required',
              hint: 'Provide allowAgentPickEngine and/or lockedTarget (null, "", or "auto" to unlock).',
            });
          }
          try {
            if (sessionLookup.sessionId) {
              const state = options.store.setSessionSettings(sessionLookup.sessionId, {
                routing: patch as SessionRoutingPatch,
              });
              try {
                options.broadcastState?.();
              } catch {
                /* best-effort */
              }
              const effective = options.store.getEffectiveState(sessionLookup.sessionId);
              sendJson(res, 200, {
                ok: true,
                sessionId: sessionLookup.sessionId,
                routing: effective.routing,
                sessionSettings: options.store.getSessionSettings(sessionLookup.sessionId) ?? null,
                state,
              });
            } else {
              const state = options.store.setRouting(patch);
              sendJson(res, 200, { ok: true, routing: state.routing, state });
            }
          } catch (error) {
            const routeError = error as { code?: string; hint?: string; message?: string };
            sendJson(res, 400, {
              ok: false,
              error: routeError.code ?? 'invalid_locked_target',
              ...(routeError.hint ? { hint: routeError.hint } : {}),
              ...(routeError.message ? { message: routeError.message } : {}),
            });
          }
          return;
        }
        if (pathname === '/_hub/architecture') {
          const sessionLookup = extractSessionIdFromRequest(req, url, body);
          if (sessionLookup.provided && !sessionLookup.sessionId) {
            return sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
          }
          if (body.restorePrevious !== undefined && typeof body.restorePrevious !== 'boolean') {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_restore_previous',
              hint: 'restorePrevious must be a boolean.',
            });
          }
          const restorePrevious = body.restorePrevious === true;
          const hasMode = body.mode !== undefined && body.mode !== null && String(body.mode).trim() !== '';
          const hasCustomRule = body.customRule !== undefined;
          if (!restorePrevious && !hasMode && !hasCustomRule) {
            return sendJson(res, 400, {
              ok: false,
              error: 'mode_required',
              hint: 'Provide mode (solo|demiurge|orchestrator|boss|custom), restorePrevious: true, or customRule.',
            });
          }
          if (hasCustomRule && (body.customRule === null || typeof body.customRule !== 'object' || Array.isArray(body.customRule))) {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_custom_rule',
              hint: 'customRule must be an object.',
            });
          }
          try {
            if (sessionLookup.sessionId) {
              const architecturePatch: SessionArchitecturePatch = {};
              if (hasMode) architecturePatch.mode = body.mode as string;
              if (restorePrevious) architecturePatch.restorePrevious = true;
              if (hasCustomRule) architecturePatch.customRule = body.customRule as Record<string, unknown>;
              const state = options.store.setSessionSettings(sessionLookup.sessionId, {
                architecture: architecturePatch,
              });
              try {
                options.broadcastState?.();
              } catch {
                /* best-effort */
              }
              const effective = options.store.getEffectiveState(sessionLookup.sessionId);
              sendJson(res, 200, {
                ok: true,
                sessionId: sessionLookup.sessionId,
                architecture: effective.architecture,
                policy: resolveArchitecturePolicy(effective.architecture),
                peerReview: effective.peerReview,
                sessionSettings: options.store.getSessionSettings(sessionLookup.sessionId) ?? null,
                effective: { architecture: effective.architecture, routing: effective.routing },
                state,
              });
            } else {
              let state;
              if (!hasMode && !restorePrevious && hasCustomRule) {
                state = options.store.setCustomArchitectureRule(body.customRule as Record<string, unknown>);
              } else {
                const opts: { restorePrevious?: boolean; customRule?: Record<string, unknown> } = {};
                if (restorePrevious) opts.restorePrevious = true;
                if (hasCustomRule) opts.customRule = body.customRule as Record<string, unknown>;
                state = options.store.setArchitectureMode(hasMode ? (body.mode as string) : undefined, opts);
              }
              try {
                options.broadcastState?.();
              } catch {
                /* best-effort */
              }
              sendJson(res, 200, {
                ok: true,
                architecture: state.architecture,
                policy: resolveArchitecturePolicy(state.architecture),
                peerReview: state.peerReview,
                state,
              });
            }
          } catch (error) {
            const routeError = error as { code?: string; hint?: string; message?: string };
            sendJson(res, 400, {
              ok: false,
              error: routeError.code ?? 'invalid_architecture',
              ...(routeError.hint ? { hint: routeError.hint } : {}),
              ...(routeError.message ? { message: routeError.message } : {}),
            });
          }
          return;
        }
        if (pathname === '/_hub/session-settings') {
          const sessionLookup = extractSessionIdFromRequest(req, url, body);
          if (!sessionLookup.provided || !sessionLookup.sessionId) {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_session_id',
              hint: 'Provide a valid sessionId (body.sessionId/session_id, header, or query).',
            });
          }
          const sessionId = sessionLookup.sessionId;
          try {
            if (body.clear === true || body.action === 'clear') {
              const state = options.store.clearSessionSettings(sessionId);
              try {
                options.broadcastState?.();
              } catch {
                /* best-effort */
              }
              const effective = options.store.getEffectiveState(sessionId);
              sendJson(res, 200, {
                ok: true,
                sessionId,
                cleared: true,
                settings: null,
                effective: { architecture: effective.architecture, routing: effective.routing },
                state,
              });
              return;
            }
            const patch: { architecture?: SessionArchitecturePatch; routing?: SessionRoutingPatch } = {};
            if (body.architecture !== undefined) {
              if (body.architecture === null || typeof body.architecture !== 'object' || Array.isArray(body.architecture)) {
                return sendJson(res, 400, { ok: false, error: 'invalid_architecture', hint: 'architecture must be an object.' });
              }
              patch.architecture = body.architecture as SessionArchitecturePatch;
            }
            if (body.routing !== undefined) {
              if (body.routing === null || typeof body.routing !== 'object' || Array.isArray(body.routing)) {
                return sendJson(res, 400, { ok: false, error: 'invalid_routing', hint: 'routing must be an object.' });
              }
              patch.routing = body.routing as SessionRoutingPatch;
            }
            if (!patch.architecture && !patch.routing) {
              return sendJson(res, 400, {
                ok: false,
                error: 'session_settings_fields_required',
                hint: 'Provide architecture and/or routing overrides, or clear: true.',
              });
            }
            const state = options.store.setSessionSettings(sessionId, patch);
            try {
              options.broadcastState?.();
            } catch {
              /* best-effort */
            }
            const effective = options.store.getEffectiveState(sessionId);
            sendJson(res, 200, {
              ok: true,
              sessionId,
              settings: options.store.getSessionSettings(sessionId) ?? null,
              architecture: effective.architecture,
              routing: effective.routing,
              policy: resolveArchitecturePolicy(effective.architecture),
              peerReview: effective.peerReview,
              effective: { architecture: effective.architecture, routing: effective.routing },
              state,
            });
            return;
          } catch (error) {
            const routeError = error as { code?: string; hint?: string; message?: string };
            sendJson(res, 400, {
              ok: false,
              error: routeError.code ?? 'invalid_session_settings',
              ...(routeError.hint ? { hint: routeError.hint } : {}),
              ...(routeError.message ? { message: routeError.message } : {}),
            });
            return;
          }
        }
        if (pathname === '/_hub/main-agent/mode') {
          const modeRaw = body.operatingMode ?? body.mode;
          if (typeof modeRaw !== 'string' || !modeRaw.trim()) {
            return sendJson(res, 400, {
              ok: false, error: 'invalid_main_agent_mode', code: 'invalid_main_agent_mode',
              hint: 'Provide operatingMode: "direct" or "packet_only".',
            });
          }
          const maxTokensRaw = body.maxReturnTokens;
          if (maxTokensRaw !== undefined && (typeof maxTokensRaw !== 'number' || !Number.isFinite(maxTokensRaw))) {
            return sendJson(res, 400, {
              ok: false, error: 'invalid_max_return_tokens', code: 'invalid_max_return_tokens',
              hint: 'maxReturnTokens must be a finite number.',
            });
          }
          try {
            const archPolicy = resolveArchitecturePolicy(options.store.getState().architecture);
            const normalizedRequested = typeof modeRaw === 'string' ? modeRaw.trim().toLowerCase() : '';
            if (normalizedRequested === 'direct' && (archPolicy.dispatchOnly || !archPolicy.canImplement)) {
              return sendJson(res, 409, {
                ok: false,
                error: 'BOSS_IMPLEMENTATION_FORBIDDEN',
                code: 'BOSS_IMPLEMENTATION_FORBIDDEN',
                hint: 'BOSS architecture is dispatch-and-verify only; direct implementation is forbidden.',
              });
            }
            const maxReturnTokens = typeof maxTokensRaw === 'number' && Number.isFinite(maxTokensRaw) ? maxTokensRaw : undefined;
            const result = options.store.setMainAgentOperatingMode(modeRaw, maxReturnTokens !== undefined ? { maxReturnTokens } : {});
            try { options.broadcastState?.(); } catch { /* best-effort */ }
            sendJson(res, 200, { ok: true, operatingMode: result.state.mainAgent?.operatingMode ?? 'direct', mainAgent: result.mainAgent, state: result.state });
          } catch (error) {
            const routeError = error as { code?: string; hint?: string; message?: string; status?: number };
            const status = typeof routeError.status === 'number' && routeError.status >= 400 && routeError.status < 500 ? routeError.status : 400;
            sendJson(res, status, {
              ok: false, error: routeError.code ?? 'invalid_main_agent_mode', code: routeError.code ?? 'invalid_main_agent_mode',
              ...(routeError.hint ? { hint: routeError.hint } : {}), ...(routeError.message ? { message: routeError.message } : {}),
            });
          }
          return;
        }
        if (pathname === '/_hub/main-agent/takeover') {
          try {
            const result = options.store.takeoverMainAgent(body, { env: options.env ?? process.env });
            try { options.broadcastState?.(); } catch { /* best-effort */ }
            sendJson(res, 200, { ok: true, action: result.action, handoff: result.handoff, mainAgent: result.mainAgent, state: result.state });
          } catch (error) {
            const routeError = error as { code?: string; hint?: string; message?: string; status?: number; details?: unknown };
            const status = typeof routeError.status === 'number' && routeError.status >= 400 && routeError.status < 500 ? routeError.status : 400;
            sendJson(res, status, {
              ok: false, error: routeError.code ?? 'main_agent_takeover_failed',
              ...(routeError.hint ? { hint: routeError.hint } : {}), ...(routeError.message ? { message: routeError.message } : {}),
              ...(routeError.details !== undefined ? { details: routeError.details } : {}),
            });
          }
          return;
        }
        if (pathname === '/_hub/main-agent/compact-return') {
          if (!body.report || typeof body.report !== 'object' || Array.isArray(body.report)) {
            return sendJson(res, 400, {
              ok: false, error: 'invalid_subagent_report', code: 'invalid_subagent_report',
              hint: 'Provide a Contract v1 SubagentReport object in report.',
            });
          }
          const compactPolicy = resolveArchitecturePolicy(options.store.getState().architecture);
          const compactBlind = compactPolicy.blindMainAgent || body.blind === true;
          try {
            const compact = buildMainAgentCompactReturn({
              report: body.report as Parameters<typeof buildMainAgentCompactReturn>[0]['report'],
              ...(body.acceptance && typeof body.acceptance === 'object' && !Array.isArray(body.acceptance)
                ? { acceptance: body.acceptance as { accepted: boolean; reasons: string[] } } : {}),
              ...(typeof body.maxTokens === 'number' && Number.isFinite(body.maxTokens) ? { maxTokens: body.maxTokens } : {}),
              ...(typeof body.rawText === 'string' ? { rawText: body.rawText } : {}),
              ...(Array.isArray(body.decisions) ? { decisions: body.decisions.filter((d): d is string => typeof d === 'string') } : {}),
              blind: compactBlind,
            });
            sendJson(res, 200, { ok: true, mainAgent: compact, ...(compactBlind ? { blind: true } : {}) });
          } catch (error) {
            const routeError = error as { code?: string; hint?: string; message?: string };
            sendJson(res, 400, {
              ok: false, error: routeError.code ?? 'invalid_compact_return',
              ...(routeError.hint ? { hint: routeError.hint } : {}), ...(routeError.message ? { message: routeError.message } : {}),
            });
          }
          return;
        }
        if (pathname === '/_hub/peer-review') {
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_peer_review_policy',
              hint: 'Provide a peerReview patch object.',
            });
          }
          const patch: Record<string, unknown> = {};
          for (const key of [
            'enabled',
            'maxRounds',
            'reviewerStrategy',
            'maxReviewCostUsd',
            'stopOnPassOrNoDiff',
            'onExhausted',
          ] as const) {
            if (body[key] !== undefined) patch[key] = body[key];
          }
          try {
            const state = options.store.setPeerReviewPolicy(patch);
            try {
              options.broadcastState?.();
            } catch {
              /* best-effort */
            }
            sendJson(res, 200, {
              ok: true,
              architecture: state.architecture,
              peerReview: state.peerReview,
              state,
            });
          } catch (error) {
            const routeError = error as { code?: string; hint?: string; message?: string };
            sendJson(res, 400, {
              ok: false,
              error: routeError.code ?? 'invalid_peer_review_policy',
              ...(routeError.hint ? { hint: routeError.hint } : {}),
              ...(routeError.message ? { message: routeError.message } : {}),
            });
          }
          return;
        }
        if (pathname === '/_hub/provider-priority') {
          const patch: { enabled?: boolean; order?: string[] } = {};
          if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
          if (Array.isArray(body.order)) {
            patch.order = body.order.filter((v): v is string => typeof v === 'string');
          }
          const sessionId = str(body.sessionId);
          const state = options.store.setProviderPriority(patch, sessionId);
          const effective = sessionId ? options.store.getEffectiveState(sessionId) : state;
          sendJson(res, 200, {
            ok: true,
            ...(sessionId ? { sessionId } : {}),
            providerPriority: effective.providerPriority,
            state: effective,
          });
          return;
        }
        if (pathname === '/_hub/local-model/config') {
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_local_model_config',
              hint: 'Provide a JSON object with enabled and/or idleTimeoutMs/idleTimeoutMinutes.',
            });
          }
          const patch: { enabled?: boolean; idleTimeoutMs?: number } = {};
          if (body.enabled !== undefined) {
            if (typeof body.enabled !== 'boolean') {
              return sendJson(res, 400, {
                ok: false,
                error: 'invalid_enabled',
                hint: 'enabled must be a boolean.',
              });
            }
            patch.enabled = body.enabled;
          }
          if (body.idleTimeoutMinutes !== undefined) {
            const minutes = Number(body.idleTimeoutMinutes);
            if (!Number.isFinite(minutes) || minutes <= 0) {
              return sendJson(res, 400, {
                ok: false,
                error: 'invalid_idle_timeout',
                hint: 'idleTimeoutMinutes must be a positive number.',
              });
            }
            patch.idleTimeoutMs = Math.round(minutes * 60_000);
          } else if (body.idleTimeoutMs !== undefined) {
            const ms = Number(body.idleTimeoutMs);
            if (!Number.isFinite(ms) || ms <= 0) {
              return sendJson(res, 400, {
                ok: false,
                error: 'invalid_idle_timeout',
                hint: 'idleTimeoutMs must be a positive number.',
              });
            }
            patch.idleTimeoutMs = Math.round(ms);
          }
          try {
            const state = options.store.setLocalModelLifecycleConfig(patch);
            const config = normalizeLocalModelIdleConfig(state.localModelLifecycle);
            options.localModelLifecycle?.setConfig(config);
            try {
              options.broadcastState?.();
            } catch {
              /* best-effort */
            }
            sendJson(res, 200, {
              ok: true,
              config,
              ...(options.localModelLifecycle ? { localModelsStatus: options.localModelLifecycle.getStatus() } : {}),
            });
          } catch (error) {
            const routeError = error as { code?: string; hint?: string; message?: string };
            sendJson(res, 400, {
              ok: false,
              error: routeError.code ?? 'invalid_local_model_config',
              ...(routeError.hint ? { hint: routeError.hint } : {}),
              ...(routeError.message ? { message: routeError.message } : {}),
            });
          }
          return;
        }
        if (pathname === '/_hub/local-model/unload') {
          const raw = body && typeof body === 'object' && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : {};
          const providerRaw = raw.providerId ?? raw.provider_id;
          const modelRaw = raw.modelId ?? raw.model_id;
          if (providerRaw !== undefined && (typeof providerRaw !== 'string' || !providerRaw.trim())) {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_provider_id',
              hint: 'providerId must be a non-empty string.',
            });
          }
          if (modelRaw !== undefined && (typeof modelRaw !== 'string' || !modelRaw.trim())) {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_model_id',
              hint: 'modelId must be a non-empty string.',
            });
          }
          if (!options.localModelLifecycle) {
            return sendJson(res, 503, {
              ok: false,
              error: 'local_model_lifecycle_unavailable',
              hint: 'Local model lifecycle manager is not available in this runtime.',
            });
          }
          const results = await options.localModelLifecycle.unloadNow(
            typeof providerRaw === 'string' ? providerRaw.trim() : undefined,
            typeof modelRaw === 'string' ? modelRaw.trim() : undefined,
          );
          try {
            options.broadcastState?.();
          } catch {
            /* best-effort */
          }
          sendJson(res, 200, {
            ok: true,
            results,
            localModelsStatus: options.localModelLifecycle.getStatus(),
          });
          return;
        }
        sendJson(res, 404, { ok: false, error: 'not_found' });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'internal_error';
        const code = (error as { code?: string }).code;
        const status = (error as { status?: number }).status;
        const rawDetails = (error as { details?: unknown }).details;
        const details =
          rawDetails && typeof rawDetails === 'object' && !Array.isArray(rawDetails)
            ? (rawDetails as Record<string, unknown>)
            : {};
        const statusByCode: Record<string, number> = {
          CLI_NOT_CONFIGURED: 409,
          SOLO_MODE_ACTIVE: 409,
          ARCHITECTURE_MODE_BLOCKED: 409,
          BOSS_IMPLEMENTATION_FORBIDDEN: 409,
          BOSS_PACKET_REQUIRED: 400,
          NO_CANDIDATES: 422,
          POLICY_DISABLED: 422,
          CONTEXT_TOO_LARGE: 422,
          ARCHITECTURE_TIER_NOT_ALLOWED: 422,
          ARCHITECTURE_MAX_TURNS_EXCEEDED: 422,
          MAX_TURNS_EXCEEDED: 422,
          APPROVAL_REQUIRED: 422,
          ADVISOR_NOT_INITIALIZED: 409,
          ADVISOR_UNAVAILABLE: 503,
          WORKSPACE_CONFLICT: 409,
          INVALID_WORKSPACE: 400,
          SESSION_REQUIRED: 400,
          INVALID_SESSION: 400,
          SESSION_OUT_OF_SCOPE: 403,
          LEAD_SCOPE_NOT_FOUND: 409,
          SESSION_SCOPE_CONFLICT: 409,
          MANAGER_ITEM_NOT_FOUND: 404,
          MANAGER_ITEM_DUPLICATE: 409,
          MANAGER_ITEM_CLAIMED: 409,
          MANAGER_ITEM_TERMINAL: 409,
          MANAGER_ITEM_NOT_CLAIMED: 409,
          REPORT_DELIVERY_FAILED: 502,
          FACTS_PUSH_FAILED: 502,
          INVALID_DIRECTIVE: 400,
          INVALID_REPORT_STATUS: 400,
          INVALID_REPORT_SUMMARY: 400,
          INVALID_PATHS: 400,
          FORBIDDEN_PATH: 400,
          PLAN_MODE_WRITE_FORBIDDEN: 409,
          WRITE_DOMAIN_VIOLATION: 403,
          ALLOWED_PATHS_VIOLATION: 403,
          ...ORCHESTRATOR_STATUS_BY_CODE,
        };
        const mappedStatus =
          typeof code === 'string'
            ? (statusByCode[code] ?? (code.startsWith('ORCH_') ? 400 : undefined))
            : undefined;
        const httpStatus =
          mappedStatus ??
          (typeof status === 'number' && status >= 400 && status < 500 ? status : 500);
        sendJson(res, httpStatus, {
          ...details,
          ok: false,
          error: message,
          ...(code ? { code } : {}),
        });
      }
    })();
    return true;
  }

  sendJson(res, 404, { ok: false, error: 'not_found' });
  return true;
}

function handleEvents(req: http.IncomingMessage, res: http.ServerResponse, options: HubRoutesOptions): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-store',
    connection: 'keep-alive',
  });

  let closed = false;
  let unsubState: (() => void) | undefined;
  let unsubSchema: (() => void) | undefined;
  let unsubFlash: (() => void) | undefined;
  let heartbeat: NodeJS.Timeout | undefined;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    unsubState?.();
    unsubSchema?.();
    unsubFlash?.();
  };

  // Backpressure guard: if the client is slow and the socket buffer exceeds the
  // cap, drop the connection rather than buffering unboundedly in memory.
  const overloaded = (): boolean => {
    if (res.writableEnded || res.destroyed) return true;
    if (res.writableLength > MAX_SSE_BUFFERED_BYTES) {
      cleanup();
      try {
        res.end();
      } catch {
        /* ignore */
      }
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
      return true;
    }
    return false;
  };

  const write = (event: string, data: unknown): void => {
    if (closed || overloaded()) return;
    try {
      const ok = res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      if (!ok) overloaded();
    } catch {
      cleanup();
    }
  };

  write('ready', { ok: true });
  if (closed) return;

  const tracker = options.visualTracker ?? createHudVisualStateTracker({ now: options.now });
  const initialSnapshot = options.store.getPublicSnapshot(options.getDeepseekStats?.());
  write('state', sanitizeZeroBodyPayload(enrichSnapshot(initialSnapshot, options, tracker)));
  unsubState = options.store.onStateChange((snapshot: HubPublicSnapshot) =>
    write('state', sanitizeZeroBodyPayload(enrichSnapshot(snapshot, options, tracker))),
  );
  unsubSchema = options.store.onSchemaDirty((reason: string) =>
    write('schema_dirty', sanitizeZeroBodyPayload({ reason })),
  );
  unsubFlash = options.store.onFlash((event: HubFlashEvent) =>
    write('flash', sanitizeZeroBodyPayload(event)),
  );

  heartbeat = setInterval(() => {
    if (closed || overloaded()) return;
    try {
      const ok = res.write(': heartbeat\n\n');
      if (!ok) overloaded();
    } catch {
      cleanup();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
}
