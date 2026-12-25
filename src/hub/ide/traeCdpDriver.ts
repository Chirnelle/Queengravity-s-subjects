import {
  TRAE_BRIDGE_HOST,
  TraeSelectorsConfig,
  TraeWorkerError,
  assertSelectorsDispatchable,
  wrapTraeTaskPrompt,
} from './types';

export interface TraeCdpTarget {
  id?: string;
  type?: string;
  title: string;
  url: string;
  webSocketDebuggerUrl: string;
}

export interface TraeCdpDriverOptions {
  cdpPort: number;
  getSelectors: () => TraeSelectorsConfig;
  fetchImpl?: typeof fetch;
  webSocketImpl?: new (url: string, protocols?: string | string[]) => any;
  now?: () => number;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
  listTimeoutMs?: number;
  settleMs?: number;
}

interface TraeCdpPageInfo {
  title: string;
  href: string;
  pathname: string;
}

interface CdpConnection {
  send(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<any>;
  close(): void;
}

const DEFAULT_LIST_TIMEOUT_MS = 4000;
const DEFAULT_CONNECT_TIMEOUT_MS = 6000;
const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizePathForMatch(value: string): string {
  return safeDecode(String(value || ''))
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
    .toLowerCase();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stripPromptFromPageText(pageText: string, wrappedPrompt: string): string {
  let text = String(pageText || '');
  const prompt = String(wrappedPrompt || '');
  if (!text || !prompt) return text;
  if (text.includes(prompt)) {
    text = text.split(prompt).join(' ');
  } else {
    // innerText may collapse newlines/spaces; remove a whitespace-tolerant copy.
    const tokens = prompt.split(/\s+/).filter(Boolean);
    if (tokens.length > 0) {
      const pattern = tokens.map(escapeRegExp).join('\\s+');
      try {
        text = text.replace(new RegExp(pattern, 'g'), ' ');
      } catch {
        /* fall through with original text */
      }
    }
  }
  return text;
}

/** Detect TRAE page quota / rate-limit messages (after removing our own prompt). */
export function detectTraeLimitKind(text: string): 'quota_exhausted' | 'rate_limit' | null {
  const value = String(text || '');
  if (!value.trim()) return null;
  if (
    /(?:quota|credits?|credit)\s*(?:is\s+|has\s+been\s+)?(?:exhausted|exceeded|depleted|insufficient|limit\s*(?:reached|exceeded)?)/i.test(value) ||
    /insufficient\s+(?:credits?|quota|balance|points)/i.test(value) ||
    /(?:usage|daily|monthly|free)\s+limit\s*(?:reached|exceeded|exhausted)/i.test(value) ||
    /(?:reached|exceeded)\s+(?:your\s+)?(?:free\s+|daily\s+|monthly\s+|usage\s+|plan\s+)?(?:quota|limit|credits?)/i.test(value) ||
    /(?:余额不足|额度不足|额度已用尽|额度用尽|积分不足|积分已用尽|积分耗尽|免费额度已用尽)/.test(value)
  ) {
    return 'quota_exhausted';
  }
  if (
    /rate[-\s]?limit(?:ed|ing)?|too many requests|\b429\b|请求过于频繁|操作过于频繁|操作频繁|触发限流|已被限流|请稍后再试/.test(value)
  ) {
    return 'rate_limit';
  }
  return null;
}

export function validateTraeWorkspaceMatch(
  workspacePath: string,
  page: TraeCdpPageInfo,
): { ok: true } | { ok: false; expected: string; title: string; href: string; pathname: string } {
  const workspace = String(workspacePath || '').trim();
  const expectedNorm = normalizePathForMatch(workspace);
  if (!expectedNorm) {
    throw new TraeWorkerError('WORKSPACE_REQUIRED', 'workspace_path is required for TRAE IDE dispatch', {
      status: 422,
    });
  }
  const title = String(page.title || '');
  const href = String(page.href || '');
  const pathname = String(page.pathname || '');
  const titleLower = title.toLowerCase();
  const titleNorm = normalizePathForMatch(title);
  const hrefLower = href.toLowerCase();
  const hrefDecodedNorm = normalizePathForMatch(safeDecode(href));
  const pathNorm = normalizePathForMatch(safeDecode(pathname));
  const parts = expectedNorm.split('/').filter(Boolean);
  const basename = parts.length ? parts[parts.length - 1] : '';

  const matched =
    titleNorm.includes(expectedNorm) ||
    hrefLower.includes(expectedNorm) ||
    hrefDecodedNorm.includes(expectedNorm) ||
    pathNorm.includes(expectedNorm) ||
    (basename.length >= 2 && titleLower.includes(basename.toLowerCase()));

  if (matched) return { ok: true };
  return {
    ok: false,
    expected: workspace,
    title,
    href,
    pathname,
  };
}

function findSelectorExpression(selectors: string[]): string {
  return `(function(){var sels=${JSON.stringify(selectors)};for(var i=0;i<sels.length;i++){var el=null;try{el=document.querySelector(sels[i]);}catch(e){el=null;}if(el)return el;}return null;})()`;
}

function clickSelectorExpression(selectors: string[]): string {
  return `(function(){var sels=${JSON.stringify(selectors)};for(var i=0;i<sels.length;i++){var el=null;try{el=document.querySelector(sels[i]);}catch(e){el=null;}if(el){try{if(typeof el.scrollIntoView==='function')el.scrollIntoView({block:'center'});}catch(e){};try{if(typeof el.focus==='function')el.focus();}catch(e){};var disabled=el.disabled===true||el.getAttribute&&el.getAttribute('aria-disabled')==='true';try{el.click();}catch(e){};return {found:true,disabled:disabled,tag:el.tagName||''};}}return {found:false};})()`;
}

function focusAndSelectExpression(selectors: string[]): string {
  return `(function(){var sels=${JSON.stringify(selectors)};for(var i=0;i<sels.length;i++){var el=null;try{el=document.querySelector(sels[i]);}catch(e){el=null;}if(el){try{if(typeof el.focus==='function')el.focus();}catch(e){};try{if(typeof el.select==='function'){el.select();}else if(el.isContentEditable){var r=document.createRange();r.selectNodeContents(el);var s=window.getSelection&&window.getSelection();if(s){s.removeAllRanges();s.addRange(r);}}else if(typeof el.setSelectionRange==='function'&&typeof el.value==='string'){el.setSelectionRange(0,el.value.length);}}catch(e){};return {found:true,tag:el.tagName||'',contentEditable:el.isContentEditable===true};}}return {found:false};})()`;
}

function anySelectorExistsExpression(selectors: string[]): string {
  return `(function(){var sels=${JSON.stringify(selectors)};for(var i=0;i<sels.length;i++){try{if(document.querySelector(sels[i]))return true;}catch(e){}}return false;})()`;
}

class WebSocketCdpConnection implements CdpConnection {
  private ws: any;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: unknown) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private closed = false;
  private defaultTimeoutMs: number;
  private readonly onCloseListener?: () => void;

  private constructor(ws: any, defaultTimeoutMs: number, onCloseListener?: () => void) {
    this.ws = ws;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.onCloseListener = onCloseListener;
    this.attach();
  }

  static connect(
    url: string,
    WebSocketImpl: new (url: string, protocols?: string | string[]) => any,
    options: { connectTimeoutMs: number; commandTimeoutMs: number; onClose?: () => void },
  ): Promise<WebSocketCdpConnection> {
    return new Promise((resolve, reject) => {
      let ws: any;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws?.close?.();
        } catch {
          /* ignore */
        }
        reject(
          new TraeWorkerError('CDP_UNAVAILABLE', `Timed out connecting to TRAE CDP WebSocket`, {
            status: 503,
            details: { url },
          }),
        );
      }, options.connectTimeoutMs);
      timer.unref?.();
      const onOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(new WebSocketCdpConnection(ws, options.commandTimeoutMs, options.onClose));
      };
      const onError = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(
          new TraeWorkerError('CDP_UNAVAILABLE', 'Failed to connect to TRAE CDP WebSocket', {
            status: 503,
            details: { url },
          }),
        );
      };
      try {
        ws = new WebSocketImpl(url);
      } catch (error) {
        clearTimeout(timer);
        reject(
          new TraeWorkerError(
            'CDP_UNAVAILABLE',
            `CDP WebSocket construction failed: ${error instanceof Error ? error.message : String(error)}`,
            { status: 503 },
          ),
        );
        return;
      }
      if (typeof ws.addEventListener === 'function') {
        ws.addEventListener('open', onOpen);
        ws.addEventListener('error', onError);
      } else {
        ws.onopen = onOpen;
        ws.onerror = onError;
      }
    });
  }

  private attach(): void {
    const onMessage = (event: any) => {
      const data = event && typeof event === 'object' && 'data' in event ? event.data : event;
      let raw = '';
      try {
        if (typeof data === 'string') raw = data;
        else if (data instanceof ArrayBuffer) raw = Buffer.from(data).toString('utf8');
        else if (ArrayBuffer.isView(data)) {
          const view = data as Uint8Array;
          raw = Buffer.from(view.buffer as ArrayBuffer, view.byteOffset, view.byteLength).toString('utf8');
        }
        else raw = String(data ?? '');
      } catch {
        raw = '';
      }
      let msg: any;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!msg || typeof msg.id !== 'number') return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(
          new TraeWorkerError(
            'CDP_COMMAND_FAILED',
            `CDP error: ${typeof msg.error.message === 'string' ? msg.error.message : JSON.stringify(msg.error)}`,
            { status: 502, details: { code: msg.error.code } },
          ),
        );
      } else {
        entry.resolve(msg.result);
      }
    };
    const onClose = () => {
      if (this.closed) return;
      this.closed = true;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(
          new TraeWorkerError('CDP_UNAVAILABLE', 'TRAE CDP WebSocket closed unexpectedly', {
            status: 503,
          }),
        );
      }
      this.pending.clear();
      try {
        this.onCloseListener?.();
      } catch {
        /* ignore */
      }
    };
    const onError = () => {
      /* close event follows; reject pending on close */
    };
    if (typeof this.ws.addEventListener === 'function') {
      this.ws.addEventListener('message', onMessage);
      this.ws.addEventListener('close', onClose);
      this.ws.addEventListener('error', onError);
    } else {
      this.ws.onmessage = onMessage;
      this.ws.onclose = onClose;
      this.ws.onerror = onError;
    }
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<any> {
    if (this.closed) {
      return Promise.reject(
        new TraeWorkerError('CDP_UNAVAILABLE', 'TRAE CDP WebSocket is closed', { status: 503 }),
      );
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const waitMs = timeoutMs ?? this.defaultTimeoutMs;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new TraeWorkerError('CDP_COMMAND_TIMEOUT', `CDP command ${method} timed out after ${waitMs}ms`, {
            status: 504,
            details: { method },
          }),
        );
      }, waitMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          new TraeWorkerError(
            'CDP_UNAVAILABLE',
            `Failed to send CDP command ${method}: ${error instanceof Error ? error.message : String(error)}`,
            { status: 503 },
          ),
        );
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new TraeWorkerError('ABORTED', 'CDP connection closed', { status: 499 }));
    }
    this.pending.clear();
    try {
      this.ws.close?.();
    } catch {
      /* ignore */
    }
  }
}

export class TraeCdpSession {
  private readonly conn: CdpConnection;
  private readonly selectors: TraeSelectorsConfig;
  private readonly driverOptions: TraeCdpDriverOptions;
  private wrappedPrompt = '';
  private closed = false;
  readonly target: TraeCdpTarget;
  readonly pageInfo: TraeCdpPageInfo;

  constructor(
    conn: CdpConnection,
    selectors: TraeSelectorsConfig,
    target: TraeCdpTarget,
    pageInfo: TraeCdpPageInfo,
    driverOptions: TraeCdpDriverOptions,
  ) {
    this.conn = conn;
    this.selectors = selectors;
    this.target = target;
    this.pageInfo = pageInfo;
    this.driverOptions = driverOptions;
  }

  private async evaluate(expression: string): Promise<any> {
    const response = await this.conn.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (response?.exceptionDetails) {
      const detail =
        response.exceptionDetails?.text ||
        response.exceptionDetails?.exception?.description ||
        'Runtime.evaluate exception';
      throw new TraeWorkerError('DISPATCH_FAILED', `TRAE page evaluation failed: ${detail}`, {
        status: 502,
      });
    }
    return response?.result?.value;
  }

  private async settle(): Promise<void> {
    const ms = this.driverOptions.settleMs ?? 180;
    if (ms > 0) await delay(ms);
  }

  private async clickFirst(selectors: string[]): Promise<{ found: boolean; disabled?: boolean }> {
    if (!selectors.length) return { found: false };
    const value = await this.evaluate(clickSelectorExpression(selectors));
    return value && typeof value === 'object'
      ? { found: value.found === true, disabled: value.disabled === true }
      : { found: false };
  }

  private async focusInput(): Promise<{ found: boolean; tag?: string }> {
    const value = await this.evaluate(focusAndSelectExpression(this.selectors.actions.chatInput));
    return value && typeof value === 'object'
      ? { found: value.found === true, tag: typeof value.tag === 'string' ? value.tag : undefined }
      : { found: false };
  }

  private async dispatchEnterKey(): Promise<void> {
    await this.conn.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      text: '\r',
    });
    await this.conn.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
  }

  private async submitCurrentInput(): Promise<'clicked' | 'enter'> {
    const clicked = await this.clickFirst(this.selectors.actions.sendButton);
    if (clicked.found && !clicked.disabled) return 'clicked';
    await this.dispatchEnterKey();
    return 'enter';
  }

  private async insertTextIntoInput(text: string): Promise<void> {
    const focused = await this.focusInput();
    if (!focused.found) {
      throw new TraeWorkerError(
        'DISPATCH_FAILED',
        'TRAE chat input was not found; check actions.chatInput in trae-selectors.json',
        { status: 502, details: { stage: 'focus_chat_input' } },
      );
    }
    await this.conn.send('Input.insertText', { text });
  }

  async dispatch(input: {
    taskId: string;
    workspacePath: string;
    allowedFiles?: string[];
    prompt: string;
  }): Promise<{ wrappedPrompt: string; method: 'clicked' | 'enter'; newChatClicked: boolean }> {
    assertSelectorsDispatchable(this.selectors);
    const wrappedPrompt = wrapTraeTaskPrompt({
      taskId: input.taskId,
      workspacePath: input.workspacePath,
      allowedFiles: input.allowedFiles,
      taskPrompt: input.prompt,
    });
    this.wrappedPrompt = wrappedPrompt;
    // Always try to open a clean chat first to avoid dragging prior context / credits.
    const newChat = await this.clickFirst(this.selectors.actions.newChat);
    if (newChat.found) await this.settle();
    await this.insertTextIntoInput(wrappedPrompt);
    await this.settle();
    const method = await this.submitCurrentInput();
    return { wrappedPrompt, method, newChatClicked: newChat.found };
  }

  async sendNudge(taskId: string): Promise<void> {
    const nudge =
      `[ANTIGRAVITY_SUBAGENT_TASK_NUDGE]\n` +
      `task_id="${taskId}"\n` +
      `请立即调用 MCP 工具 ag_trae_bridge.submit_result，原样传入 task_id="${taskId}"，` +
      `并传入 status（success/partial/failed/blocked）、summary、changed_files、verification、error_detail。` +
      `不要仅在对话框输出文本就结束。`;
    await this.insertTextIntoInput(nudge);
    await this.settle();
    await this.submitCurrentInput();
  }

  async hasStopButton(): Promise<boolean> {
    if (!this.selectors.actions.stopButton.length) return false;
    const value = await this.evaluate(anySelectorExistsExpression(this.selectors.actions.stopButton));
    return value === true;
  }

  async readSanitizedPageText(): Promise<string> {
    const value = await this.evaluate(
      `(function(){var b=document.body;return b&&typeof b.innerText==='string'?b.innerText:(document.documentElement&&document.documentElement.innerText)||'';})()`,
    );
    const text = typeof value === 'string' ? value : '';
    return stripPromptFromPageText(text, this.wrappedPrompt);
  }

  async readLastReplyText(): Promise<string> {
    const replySelectors = this.selectors.lastReply ?? [];
    if (replySelectors.length) {
      const value = await this.evaluate(
        `(function(){var sels=${JSON.stringify(replySelectors)};var best=null;for(var i=0;i<sels.length;i++){var list=[];try{list=document.querySelectorAll(sels[i]);}catch(e){list=[];}if(list&&list.length){best=list[list.length-1];break;}}return best&&typeof best.innerText==='string'?best.innerText:null;})()`,
      );
      if (typeof value === 'string' && value.trim()) {
        return stripPromptFromPageText(value, this.wrappedPrompt).trim().slice(-4000);
      }
    }
    const pageText = await this.readSanitizedPageText();
    return pageText.trim().slice(-4000);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.conn.close();
    } catch {
      /* ignore */
    }
  }
}

export class TraeCdpDriver {
  private readonly options: TraeCdpDriverOptions;

  constructor(options: TraeCdpDriverOptions) {
    this.options = options;
  }

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  cdpBaseUrl(): string {
    return `http://${TRAE_BRIDGE_HOST}:${this.options.cdpPort}`;
  }

  async listTargets(): Promise<TraeCdpTarget[]> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.options.listTimeoutMs ?? DEFAULT_LIST_TIMEOUT_MS,
    );
    timer.unref?.();
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.cdpBaseUrl()}/json/list`, {
        method: 'GET',
        signal: controller.signal,
      });
    } catch (error) {
      throw new TraeWorkerError(
        'CDP_UNAVAILABLE',
        `TRAE CDP endpoint unreachable at ${this.cdpBaseUrl()}/json/list: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { status: 503, details: { cdpUrl: this.cdpBaseUrl() } },
      );
    } finally {
      clearTimeout(timer);
    }
    if (!response || !response.ok) {
      throw new TraeWorkerError(
        'CDP_UNAVAILABLE',
        `TRAE CDP /json/list returned HTTP ${response?.status ?? 'unknown'}`,
        { status: 503, details: { httpStatus: response?.status } },
      );
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch (error) {
      throw new TraeWorkerError(
        'CDP_UNAVAILABLE',
        `TRAE CDP /json/list returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        { status: 503 },
      );
    }
    if (!Array.isArray(parsed)) {
      throw new TraeWorkerError('CDP_UNAVAILABLE', 'TRAE CDP /json/list did not return an array', {
        status: 503,
      });
    }
    const targets: TraeCdpTarget[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      if (typeof record.webSocketDebuggerUrl !== 'string' || !record.webSocketDebuggerUrl.trim()) continue;
      targets.push({
        ...(typeof record.id === 'string' ? { id: record.id } : {}),
        ...(typeof record.type === 'string' ? { type: record.type } : {}),
        title: typeof record.title === 'string' ? record.title : '',
        url: typeof record.url === 'string' ? record.url : '',
        webSocketDebuggerUrl: record.webSocketDebuggerUrl.trim(),
      });
    }
    return targets;
  }

  pickTarget(targets: TraeCdpTarget[], keywords: string[]): TraeCdpTarget {
    const normalizedKeywords = keywords
      .map((k) => String(k || '').trim().toLowerCase())
      .filter(Boolean);
    const matched = targets.find((target) => {
      const title = target.title.toLowerCase();
      return normalizedKeywords.some((keyword) => title.includes(keyword));
    });
    if (!matched) {
      throw new TraeWorkerError(
        'TARGET_NOT_FOUND',
        `No CDP page title matched targetTitleKeywords [${keywords.join(', ')}]. Observed titles: ${
          targets.map((t) => JSON.stringify(t.title)).join(', ') || '(none)'
        }`,
        { status: 503, details: { observedTitles: targets.map((t) => t.title) } },
      );
    }
    return matched;
  }

  async probe(): Promise<{
    ok: true;
    targetTitle: string;
    targetUrl: string;
    websocketUrl: string;
  }> {
    const selectors = this.options.getSelectors();
    const targets = await this.listTargets();
    const target = this.pickTarget(targets, selectors.targetTitleKeywords);
    return {
      ok: true,
      targetTitle: target.title,
      targetUrl: target.url,
      websocketUrl: target.webSocketDebuggerUrl,
    };
  }

  async openSession(workspacePath: string): Promise<TraeCdpSession> {
    const workspace = String(workspacePath || '').trim();
    if (!workspace) {
      throw new TraeWorkerError('WORKSPACE_REQUIRED', 'workspace_path is required for TRAE IDE dispatch', {
        status: 422,
      });
    }
    const selectors = this.options.getSelectors();
    const targets = await this.listTargets();
    const target = this.pickTarget(targets, selectors.targetTitleKeywords);
    const WebSocketImpl =
      this.options.webSocketImpl ??
      (globalThis as unknown as { WebSocket?: new (url: string) => any }).WebSocket;
    if (!WebSocketImpl) {
      throw new TraeWorkerError('CDP_UNAVAILABLE', 'WebSocket implementation is unavailable', {
        status: 503,
      });
    }
    const conn = await WebSocketCdpConnection.connect(target.webSocketDebuggerUrl, WebSocketImpl, {
      connectTimeoutMs: this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      commandTimeoutMs: this.options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    });
    try {
      const infoResponse = await conn.send('Runtime.evaluate', {
        expression: `({title:document.title||'',href:location.href||'',pathname:location.pathname||''})`,
        returnByValue: true,
        awaitPromise: true,
      });
      const value = infoResponse?.result?.value ?? {};
      const pageInfo: TraeCdpPageInfo = {
        title: typeof value.title === 'string' ? value.title : '',
        href: typeof value.href === 'string' ? value.href : '',
        pathname: typeof value.pathname === 'string' ? value.pathname : '',
      };
      const check = validateTraeWorkspaceMatch(workspace, pageInfo);
      if (!check.ok) {
        const mismatch = check as {
          expected: string;
          title: string;
          href: string;
          pathname: string;
        };
        throw new TraeWorkerError(
          'WORKSPACE_MISMATCH',
          `TRAE window workspace mismatch: expected "${mismatch.expected}", observed title="${mismatch.title}" href="${mismatch.href}" pathname="${mismatch.pathname}". Open the target workspace in TRAE before dispatching.`,
          {
            status: 409,
            details: {
              expected_workspace: mismatch.expected,
              observed_title: mismatch.title,
              observed_href: mismatch.href,
              observed_pathname: mismatch.pathname,
            },
          },
        );
      }
      return new TraeCdpSession(conn, selectors, target, pageInfo, this.options);
    } catch (error) {
      try {
        conn.close();
      } catch {
        /* ignore */
      }
      throw error;
    }
  }
}
