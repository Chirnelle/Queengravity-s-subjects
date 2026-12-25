/**
 * REQ-056 — TRAE desktop IDE Worker (CDP dispatch + local MCP callback).
 *
 * Contract constants and data shapes are kept in one place so the bridge
 * server, CDP driver, manager, HTTP routes and HUD share identical names.
 */

export const TRAE_BRIDGE_HOST = '127.0.0.1';
export const TRAE_DEFAULT_CDP_PORT = 9222;
export const TRAE_DEFAULT_MCP_PORT = 18765;
export const TRAE_MCP_PATH = '/mcp';
export const TRAE_WORKER_CONFIG_FILE = 'trae-worker.json';
export const TRAE_SELECTORS_FILE = 'trae-selectors.json';
export const TRAE_MCP_SERVER_NAME = 'ag_trae_bridge';
export const TRAE_REPORT_PROGRESS_TOOL = 'report_progress';
export const TRAE_SUBMIT_RESULT_TOOL = 'submit_result';

/* ---- Ultra-low-footprint lifecycle / slim profile (REQ-056 extension) ---- */
export type TraeLifecycleMode = 'on_demand' | 'persistent';
export const TRAE_LIFECYCLE_MODES: ReadonlyArray<TraeLifecycleMode> = ['on_demand', 'persistent'];
export const TRAE_DEFAULT_LIFECYCLE_MODE: TraeLifecycleMode = 'on_demand';
export const TRAE_DEFAULT_IDLE_TTL_MS = 180000;
export const TRAE_MIN_IDLE_TTL_MS = 5000;
export const TRAE_MAX_IDLE_TTL_MS = 3600000;
export const TRAE_DEFAULT_OFFSCREEN_WINDOW = true;
export const TRAE_DEFAULT_SLIM_PROFILE = false;

export type TraeSubmissionStatus = 'success' | 'partial' | 'failed' | 'blocked';

export const TRAE_SUBMISSION_STATUSES: ReadonlyArray<TraeSubmissionStatus> = [
  'success',
  'partial',
  'failed',
  'blocked',
];

export interface TraeSelectorsConfig {
  targetTitleKeywords: string[];
  actions: {
    newChat: string[];
    chatInput: string[];
    sendButton: string[];
    stopButton: string[];
  };
  /** Optional selector list used when scraping the last reply on timeout. */
  lastReply?: string[];
}

export interface TraeSelectorsStatus {
  path: string;
  loaded: boolean;
  ok: boolean;
  error: string | null;
  targetTitleKeywords: string[];
  counts: {
    newChat: number;
    chatInput: number;
    sendButton: number;
    stopButton: number;
    lastReply: number;
  };
  reloadedAt: number | null;
}

export interface TraeWorkerConfig {
  exePath: string;
  cdpPort: number;
  mcpPort: number;
  localToken: string;
  selectorsPath: string;
  lightweightMode: boolean;
  userDataDir?: string;
  extensionsDir?: string;
  lifecycleMode?: TraeLifecycleMode;
  idleTtlMs?: number;
  offscreenWindow?: boolean;
  slimProfile?: boolean;
  profileSeedDir?: string;
}

export interface TraeWorkerConfigPatch {
  exePath?: string;
  cdpPort?: number;
  mcpPort?: number;
  selectorsPath?: string;
  lightweightMode?: boolean;
  userDataDir?: string;
  extensionsDir?: string;
  lifecycleMode?: TraeLifecycleMode;
  idleTtlMs?: number;
  offscreenWindow?: boolean;
  slimProfile?: boolean;
  profileSeedDir?: string;
}

export interface TraeLifecycleSettings {
  lifecycleMode: TraeLifecycleMode;
  idleTtlMs: number;
  offscreenWindow: boolean;
  slimProfile: boolean;
}

export interface TraeTaskSubmission {
  task_id: string;
  status: TraeSubmissionStatus;
  summary: string;
  changed_files: string[];
  verification: string;
  error_detail: string;
}

export interface TraeProgressUpdate {
  task_id: string;
  stage: string;
  note?: string;
}

export interface TraeWorkerRunInput {
  taskId: string;
  providerId: string;
  modelId: string;
  prompt: string;
  workspacePath: string;
  allowedFiles?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: { taskId: string; stage: string; note?: string }) => void;
}

export interface TraeWorkerRunResult {
  taskId: string;
  status: TraeSubmissionStatus;
  text: string;
  summary: string;
  changedFiles: string[];
  verification: string;
  errorDetail: string;
  nudgeSent: boolean;
  callbackTimedOut: boolean;
  scrapedReply?: string;
  submittedAt: number;
  tokens?: { input: number; output: number };
}

export interface TraeActiveTaskPublic {
  taskId: string;
  providerId?: string;
  modelId?: string;
  startedAt: string;
  lastHeartbeatAt: string;
  stage: string;
  note?: string;
}

export interface TraeCooldownPublic {
  until: string;
  reason: string;
  retryAfterSec?: number;
}

export interface TraeSelfCheckResult {
  ok: boolean;
  checkedAt: number;
  cdp: { ok: boolean; error?: string; targetTitle?: string; targetUrl?: string; websocketUrl?: string };
  mcp: { ok: boolean; status?: number; tools?: string[]; error?: string };
  selectors: { ok: boolean; error?: string; path: string; counts?: TraeSelectorsStatus['counts'] };
}

export interface TraeWorkerPublicStatus {
  state: 'stopped' | 'idle' | 'running' | 'cooldown' | 'error';
  listening: boolean;
  singleFlight: true;
  bridgeUrl: string;
  cdpUrl: string;
  host: string;
  exePath: string;
  cdpPort: number;
  mcpPort: number;
  selectorsPath: string;
  lightweightMode: boolean;
  userDataDir?: string;
  extensionsDir?: string;
  hasLocalToken: boolean;
  tokenMasked: string;
  selectors: TraeSelectorsStatus;
  bridgeError: string | null;
  queueLength: number;
  activeTask: TraeActiveTaskPublic | null;
  cooldown: TraeCooldownPublic | null;
  timeoutStreak: number;
  lastError: string | null;
  lastSubmission: {
    taskId: string;
    status: TraeSubmissionStatus;
    summary: string;
    changedFiles: string[];
    verification: string;
    errorDetail: string;
    submittedAt: string;
  } | null;
  lastLaunch: { pid: number | null; launchedAt: number; args: string[]; error?: string } | null;
  lastSelfCheck: TraeSelfCheckResult | null;
  lifecycleMode?: TraeLifecycleMode;
  idleTtlMs?: number;
  offscreenWindow?: boolean;
  slimProfile?: boolean;
  profileSeedDir?: string;
  effectiveProfileDir?: string;
  effectiveExtensionsDir?: string;
  managedPid?: number | null;
  idleDeadlineAt?: string | null;
  lastIdleKill?: { at: string; pid: number | null; reason?: string } | null;
  lastColdStart?: { at: string; pid: number | null } | null;
}

export interface TraeMcpConfigTemplate {
  mcpServers: {
    ag_trae_bridge: {
      url: string;
      headers: {
        Authorization: string;
      };
    };
  };
}

export class TraeWorkerError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryAfterSec?: number;
  readonly errorCategory?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    options: {
      status?: number;
      retryAfterSec?: number;
      errorCategory?: string;
      details?: Record<string, unknown>;
    } = {},
  ) {
    super(message);
    this.name = 'TraeWorkerError';
    this.code = code;
    this.status = options.status ?? 503;
    if (options.retryAfterSec !== undefined) this.retryAfterSec = options.retryAfterSec;
    if (options.errorCategory !== undefined) this.errorCategory = options.errorCategory;
    if (options.details !== undefined) this.details = options.details;
  }
}

export function createDefaultTraeSelectors(): TraeSelectorsConfig {
  return {
    targetTitleKeywords: ['TRAE'],
    actions: {
      newChat: [],
      chatInput: [],
      sendButton: [],
      stopButton: [],
    },
    lastReply: [],
  };
}

export function normalizeStringArray(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new TraeWorkerError('INVALID_SELECTORS', `${field} must be an array of strings`, {
      status: 400,
      details: { field },
    });
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new TraeWorkerError('INVALID_SELECTORS', `${field} must contain only strings`, {
        status: 400,
        details: { field },
      });
    }
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

export function normalizeTraeSelectors(raw: unknown): TraeSelectorsConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TraeWorkerError('INVALID_SELECTORS', 'Selectors config must be a JSON object', {
      status: 400,
    });
  }
  const input = raw as Record<string, unknown>;
  const keywordsRaw = input.targetTitleKeywords;
  if (!Array.isArray(keywordsRaw)) {
    throw new TraeWorkerError(
      'INVALID_SELECTORS',
      'targetTitleKeywords is required and must be a string array',
      { status: 400, details: { field: 'targetTitleKeywords' } },
    );
  }
  const targetTitleKeywords = normalizeStringArray(keywordsRaw, 'targetTitleKeywords');
  const actionsRaw = input.actions;
  if (!actionsRaw || typeof actionsRaw !== 'object' || Array.isArray(actionsRaw)) {
    throw new TraeWorkerError('INVALID_SELECTORS', 'actions is required and must be an object', {
      status: 400,
      details: { field: 'actions' },
    });
  }
  const actions = actionsRaw as Record<string, unknown>;
  const normalized: TraeSelectorsConfig = {
    targetTitleKeywords,
    actions: {
      newChat: normalizeStringArray(actions.newChat, 'actions.newChat'),
      chatInput: normalizeStringArray(actions.chatInput, 'actions.chatInput'),
      sendButton: normalizeStringArray(actions.sendButton, 'actions.sendButton'),
      stopButton: normalizeStringArray(actions.stopButton, 'actions.stopButton'),
    },
    ...(input.lastReply !== undefined
      ? { lastReply: normalizeStringArray(input.lastReply, 'lastReply') }
      : {}),
  };
  return normalized;
}

export function assertSelectorsDispatchable(selectors: TraeSelectorsConfig): void {
  if (!selectors.actions.chatInput.length) {
    throw new TraeWorkerError(
      'SELECTORS_INVALID',
      'actions.chatInput must contain at least one CSS selector in trae-selectors.json',
      { status: 400, details: { field: 'actions.chatInput' } },
    );
  }
  if (!selectors.actions.sendButton.length) {
    throw new TraeWorkerError(
      'SELECTORS_INVALID',
      'actions.sendButton must contain at least one CSS selector in trae-selectors.json',
      { status: 400, details: { field: 'actions.sendButton' } },
    );
  }
}

/** Exact protocol header/footer wrapped around every dispatched prompt. */
export function wrapTraeTaskPrompt(input: {
  taskId: string;
  workspacePath: string;
  allowedFiles?: string[];
  taskPrompt: string;
}): string {
  const files = Array.isArray(input.allowedFiles)
    ? input.allowedFiles.filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim())
    : [];
  const scopeLimit = files.length ? files.join(', ') : '(workspace)';
  return (
    `[ANTIGRAVITY_SUBAGENT_TASK]\n` +
    `task_id: ${input.taskId}\n` +
    `workspace: ${input.workspacePath}\n` +
    `scope_limit: ${scopeLimit}\n` +
    `\n` +
    `### 任务要求\n` +
    `${input.taskPrompt}\n` +
    `\n` +
    `### 强制交付规则\n` +
    `完成后或遇到阻塞时，必须调用 MCP 工具 ag_trae_bridge.submit_result，原样传入 task_id="${input.taskId}"，不要仅在对话框输出文本就结束。`
  );
}

export function buildTraeMcpConfigTemplate(mcpPort: number, localToken: string): TraeMcpConfigTemplate {
  return {
    mcpServers: {
      [TRAE_MCP_SERVER_NAME]: {
        url: `http://${TRAE_BRIDGE_HOST}:${mcpPort}${TRAE_MCP_PATH}`,
        headers: {
          Authorization: `Bearer ${localToken}`,
        },
      },
    },
  };
}

/**
 * Applies lifecycle defaults and clamps. Pure: never throws, never touches disk.
 * Invalid/missing values fall back to defaults; idleTtlMs is clamped to [min,max].
 */
export function resolveTraeLifecycleSettings(
  config: Partial<Pick<TraeWorkerConfig, 'lifecycleMode' | 'idleTtlMs' | 'offscreenWindow' | 'slimProfile'>> | null | undefined,
): TraeLifecycleSettings {
  const src = config ?? {};
  const lifecycleMode = (TRAE_LIFECYCLE_MODES as ReadonlyArray<string>).includes(String(src.lifecycleMode))
    ? (src.lifecycleMode as TraeLifecycleMode)
    : TRAE_DEFAULT_LIFECYCLE_MODE;
  let idleTtlMs = TRAE_DEFAULT_IDLE_TTL_MS;
  if (typeof src.idleTtlMs === 'number' && Number.isFinite(src.idleTtlMs)) {
    idleTtlMs = Math.min(TRAE_MAX_IDLE_TTL_MS, Math.max(TRAE_MIN_IDLE_TTL_MS, Math.round(src.idleTtlMs)));
  }
  const offscreenWindow =
    typeof src.offscreenWindow === 'boolean' ? src.offscreenWindow : TRAE_DEFAULT_OFFSCREEN_WINDOW;
  const slimProfile = typeof src.slimProfile === 'boolean' ? src.slimProfile : TRAE_DEFAULT_SLIM_PROFILE;
  return { lifecycleMode, idleTtlMs, offscreenWindow, slimProfile };
}

export function maskTraeToken(token: string): string {
  if (!token) return '';
  if (token.length <= 8) return '••••••••';
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}
