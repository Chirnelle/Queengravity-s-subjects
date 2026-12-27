import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { assertSafeWebUrl, redactWebSecrets, wrapUntrustedWebContent } from '../webTools';

export interface FindBrowserOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  existsSync?: (p: string) => boolean;
}

export interface CdpBrowserOptions {
  hubDir: string;
  headless?: boolean;
  offscreen?: boolean;
  executablePath?: string;
  fetchImpl?: typeof fetch;
  webSocketImpl?: new (url: string) => any;
  spawnImpl?: typeof import('node:child_process').spawn;
  commandTimeoutMs?: number;
  navigationTimeoutMs?: number;
  allowLocalhost?: boolean;
  skipDnsCheck?: boolean;
  onActivity?: (phase: 'start' | 'end') => void;
}

export interface UrlOptions {
  allowLocalhost?: boolean;
  skipDnsCheck?: boolean;
}

export type BrowserAction = 'click' | 'type' | 'select' | 'scroll' | 'press' | 'wait';

export interface ActOptions extends UrlOptions {
  action: BrowserAction;
  ref?: string;
  value?: string | number;
}

export interface ExtractOptions extends UrlOptions {
  selector?: string;
  maxChars?: number;
  format?: 'text' | 'html';
}

export function findLocalBrowserExecutable(opts: FindBrowserOptions = {}): string | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const exists = opts.existsSync ?? ((p: string) => fs.existsSync(p));
  const candidates: string[] = [];
  if (platform === 'win32') {
    const roots = [env['PROGRAMFILES(X86)'], env.ProgramFiles, env.PROGRAMFILES, env.PROGRAMW6432, env.LOCALAPPDATA];
    for (const root of roots) {
      if (!root) continue;
      candidates.push(path.win32.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      candidates.push(path.win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
  } else if (platform === 'darwin') {
    const roots = ['/Applications', env.HOME ? `${env.HOME.replace(/[\\/]+$/, '')}/Applications` : ''];
    for (const root of roots) {
      if (!root) continue;
      candidates.push(`${root}/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`);
      candidates.push(`${root}/Google Chrome.app/Contents/MacOS/Google Chrome`);
    }
  } else if (platform === 'linux') {
    candidates.push(
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
    );
  }
  for (const candidate of candidates) {
    try {
      if (exists(candidate)) return candidate;
    } catch {
      /* ignore inaccessible path */
    }
  }
  return null;
}

const INTERACTIVE_SELECTOR =
  'a[href],button,input:not([type="hidden"]),select,textarea,[role="button"],[role="link"],[role="checkbox"],[role="menuitem"],[role="tab"],[role="combobox"],[contenteditable="true"],summary';
const CAPTCHA_SELECTOR =
  'iframe[src*="recaptcha" i],iframe[src*="hcaptcha" i],iframe[src*="turnstile" i],iframe[src*="challenges.cloudflare.com" i],script[src*="recaptcha" i],script[src*="hcaptcha" i],script[src*="turnstile" i],script[src*="challenges.cloudflare.com" i],.g-recaptcha,.h-captcha,.cf-turnstile,#challenge-form,#challenge-running,#cf-challenge-running,[data-sitekey]';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function snapExpr(maxChars: number, selector = '', tagRefs = true): string {
  return `(() => {
const CAP = ${JSON.stringify(CAPTCHA_SELECTOR)};
const SEL = ${JSON.stringify(selector)};
let captcha = '';
const capEl = document.querySelector(CAP);
if (capEl) {
  captcha = 'CAPTCHA/bot-challenge marker detected (' + capEl.tagName.toLowerCase() + (capEl.id ? '#' + capEl.id : '') + ')';
} else {
  const hay = ((document.title || '') + ' ' + String((document.body && document.body.innerText) || '').slice(0, 1500));
  const m = hay.match(/(checking your browser|verify you are human|human verification|are you a robot|attention required!?\s*\|\s*cloudflare|just a moment\.\.\.|cf-challenge|recaptcha|hcaptcha|turnstile)/i);
  if (m) captcha = 'CAPTCHA/bot-challenge marker detected (' + m[1] + ')';
}
let refs = [];
if (${tagRefs ? 'true' : 'false'}) {
  document.querySelectorAll('[data-agy-ref]').forEach((e) => e.removeAttribute('data-agy-ref'));
  const nodes = document.querySelectorAll(${JSON.stringify(INTERACTIVE_SELECTOR)});
  for (const el of nodes) {
    if (refs.length >= 60) break;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (r.width < 2 || r.height < 2 || cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
    if (el.closest('[aria-hidden="true"]')) continue;
    const ref = 'e' + (refs.length + 1);
    el.setAttribute('data-agy-ref', ref);
    const tag = el.tagName.toLowerCase();
    const type = el.getAttribute('type');
    let label = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '';
    if (!label && (tag === 'input' || tag === 'textarea' || tag === 'select')) label = el.value || '';
    if (!label) label = el.innerText || el.textContent || el.getAttribute('alt') || '';
    if (!label && tag === 'a') label = el.getAttribute('href') || '';
    label = String(label).replace(/\\s+/g, ' ').trim().slice(0, 80);
    refs.push(ref + ' [' + tag + (type ? ' ' + type : '') + '] ' + (label || '(unlabeled)'));
  }
}
const root = SEL ? document.querySelector(SEL) : (document.body || document.documentElement);
const missing = Boolean(SEL && !root);
const text = root ? String(root.innerText || root.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, ${Math.max(1, Math.floor(maxChars))}) : '';
return { href: String(location.href), title: String(document.title || ''), captcha, refs, text, missing };
})()`;
}

function actExpr(action: BrowserAction, ref: string | undefined, value: string | number | undefined): string {
  return `(() => {
const action = ${JSON.stringify(action)};
const ref = ${JSON.stringify(ref || '')};
const value = ${JSON.stringify(value ?? '')};
const find = () => ref ? Array.from(document.querySelectorAll('[data-agy-ref]')).find((e) => e.getAttribute('data-agy-ref') === ref) : null;
const el = find();
if (ref && !el) return { error: 'Element ref not found: ' + ref };
if (action === 'click') {
  if (!el) return { error: 'click requires ref' };
  el.scrollIntoView({ block: 'center' });
  if (el.focus) el.focus();
  el.click();
  return { message: 'Clicked ' + ref };
}
if (action === 'type') {
  if (!el) return { error: 'type requires ref' };
  el.scrollIntoView({ block: 'center' });
  if (el.focus) el.focus();
  if (el.isContentEditable) { el.textContent = value; }
  else {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value');
    if (setter && setter.set) setter.set.call(el, value); else el.value = value;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { message: 'Typed into ' + ref };
}
if (action === 'select') {
  if (!el) return { error: 'select requires ref' };
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { message: 'Selected ' + value + ' on ' + ref };
}
if (action === 'scroll') {
  if (el) { el.scrollIntoView({ block: 'center' }); return { message: 'Scrolled to ' + ref }; }
  const n = value === 'up' ? -600 : value === 'down' ? 600 : Number(value);
  const delta = Number.isFinite(n) && n !== 0 ? n : 600;
  window.scrollBy(0, delta);
  return { message: 'Scrolled by ' + delta };
}
if (action === 'press') {
  const key = value || 'Enter';
  const target = el || document.activeElement || document.body;
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  target.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
  if (key === 'Enter' && target.click) target.click();
  return { message: 'Pressed ' + key };
}
return { message: 'Waited' };
})()`;
}

export class CdpBrowserManager {
  private readonly hubDir: string;
  private readonly headless: boolean;
  private offscreen: boolean;
  private readonly executablePath: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketImpl?: new (url: string) => any;
  private readonly spawnImpl: typeof spawn;
  private readonly commandTimeoutMs: number;
  private readonly navigationTimeoutMs: number;
  private readonly allowLocalhost: boolean;
  private readonly skipDnsCheck: boolean;
  private readonly onActivity?: (phase: 'start' | 'end') => void;
  private child: any = null;
  private ws: any = null;
  private wsOpen = false;
  private cdpUrlValue: string | null = null;
  private exited = false;
  private starting: Promise<void> | null = null;
  private nextId = 1;
  private activities = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  constructor(opts: CdpBrowserOptions) {
    this.hubDir = opts.hubDir;
    this.headless = opts.headless !== false;
    this.offscreen = opts.offscreen === true;
    this.executablePath = opts.executablePath ?? findLocalBrowserExecutable();
    this.fetchImpl = opts.fetchImpl ?? ((input: any, init?: any) => fetch(input, init));
    this.webSocketImpl = opts.webSocketImpl ?? (globalThis as any).WebSocket;
    this.spawnImpl = opts.spawnImpl ?? spawn;
    this.commandTimeoutMs = opts.commandTimeoutMs ?? 15000;
    this.navigationTimeoutMs = opts.navigationTimeoutMs ?? 30000;
    this.allowLocalhost = opts.allowLocalhost === true;
    this.skipDnsCheck = opts.skipDnsCheck === true;
    this.onActivity = opts.onActivity;
  }

  isRunning(): boolean {
    return Boolean(this.child) && !this.exited;
  }

  setOffscreen(v: boolean): void {
    this.offscreen = v === true;
  }

  get cdpUrl(): string | null {
    return this.cdpUrlValue;
  }

  set cdpUrl(value: string | null) {
    this.cdpUrlValue = value;
  }

  private urlOpts(opts?: UrlOptions): UrlOptions {
    return {
      allowLocalhost: opts?.allowLocalhost ?? this.allowLocalhost,
      skipDnsCheck: opts?.skipDnsCheck ?? this.skipDnsCheck,
    };
  }

  private track<T>(fn: () => Promise<T>): Promise<T> {
    this.activities++;
    if (this.activities === 1) {
      try { this.onActivity?.('start'); } catch { /* ignore */ }
    }
    return fn().finally(() => {
      this.activities--;
      if (this.activities === 0) {
        try { this.onActivity?.('end'); } catch { /* ignore */ }
      }
    });
  }

  async ensureStarted(): Promise<void> {
    return this.track(() => this.startInternal());
  }

  private async startInternal(): Promise<void> {
    if (this.ws && this.wsOpen) return;
    if (this.starting) return this.starting;
    this.starting = this.doStart();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private pickPort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.unref();
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close((err) => {
          if (err) reject(err);
          else if (!port) reject(new Error('Failed to allocate loopback debugging port.'));
          else resolve(port);
        });
      });
    });
  }

  private async doStart(): Promise<void> {
    if (!this.executablePath) throw new Error('No local Edge/Chrome executable found for CDP browser.');
    const port = await this.pickPort();
    const profileDir = path.join(this.hubDir, 'browser-profile');
    fs.mkdirSync(profileDir, { recursive: true });
    const offscreen = !this.headless && this.offscreen;
    const args = [
      ...(this.headless ? ['--headless=new'] : []),
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${profileDir}`,
      '--disable-extensions',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      ...(offscreen
        ? [
            '--window-size=1280,860',
            '--window-position=-2400,-2400',
            '--disable-backgrounding-occluded-windows',
            '--disable-renderer-backgrounding',
          ]
        : ['--window-size=1280,900']),
      'about:blank',
    ];
    const child = this.spawnImpl(this.executablePath, args, { stdio: 'ignore', windowsHide: true });
    this.child = child;
    this.exited = false;
    const onExit = () => {
      if (this.child !== child) return;
      this.exited = true;
      this.child = null;
      this.dropSocket(this.ws, new Error('Browser process exited.'));
    };
    if (typeof child.once === 'function') child.once('exit', onExit);
    if (typeof child.on === 'function') child.on('error', onExit);
    const deadline = Date.now() + this.commandTimeoutMs;
    let wsUrl = '';
    while (!wsUrl) {
      if (this.exited || this.child !== child) throw new Error('Browser process exited before CDP became available.');
      try {
        const res = await this.fetchImpl(`http://127.0.0.1:${port}/json/list`);
        if (res && res.ok) {
          const targets: any[] = await res.json();
          const target = Array.isArray(targets)
            ? targets.find((t) => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string')
            : null;
          if (target) wsUrl = target.webSocketDebuggerUrl;
        }
      } catch {
        /* keep polling */
      }
      if (wsUrl) break;
      if (Date.now() >= deadline) throw new Error('Timed out waiting for local browser CDP target.');
      await sleep(120);
    }
    this.cdpUrlValue = wsUrl;
    await this.connectWs(wsUrl);
  }

  private attachWs(ws: any, handlers: { open: () => void; message: (a: any, b?: any) => void; error: (e: any) => void; close: () => void }): void {
    if (typeof ws.on === 'function') {
      ws.on('open', handlers.open);
      ws.on('message', handlers.message);
      ws.on('error', handlers.error);
      ws.on('close', handlers.close);
    } else if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('open', handlers.open);
      ws.addEventListener('message', handlers.message);
      ws.addEventListener('error', handlers.error);
      ws.addEventListener('close', handlers.close);
    } else {
      ws.onopen = handlers.open;
      ws.onmessage = handlers.message;
      ws.onerror = handlers.error;
      ws.onclose = handlers.close;
    }
  }

  private connectWs(wsUrl: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const Ctor = this.webSocketImpl;
      if (!Ctor) { reject(new Error('No WebSocket implementation available for CDP.')); return; }
      let ws: any;
      try { ws = new Ctor(wsUrl); } catch (err) { reject(err instanceof Error ? err : new Error(String(err))); return; }
      this.ws = ws;
      this.wsOpen = false;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('Timed out connecting to browser CDP WebSocket.'));
        this.dropSocket(ws, new Error('CDP connect timeout'));
      }, this.commandTimeoutMs);
      const fail = (err: Error) => {
        if (!settled) { settled = true; clearTimeout(timer); reject(err); }
        this.dropSocket(ws, err);
      };
      this.attachWs(ws, {
        open: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.wsOpen = true;
          resolve();
        },
        message: (arg1: any, arg2?: any) => {
          let raw = arg2 === undefined && arg1 && typeof arg1 === 'object' && !Buffer.isBuffer(arg1) && 'data' in arg1 ? arg1.data : arg1;
          if (Buffer.isBuffer(raw)) raw = raw.toString('utf8');
          else if (raw instanceof ArrayBuffer) raw = Buffer.from(raw).toString('utf8');
          this.handleMessage(raw);
        },
        error: (ev: any) => fail(ev instanceof Error ? ev : new Error(ev?.message || 'CDP WebSocket error.')),
        close: () => fail(new Error('CDP WebSocket closed.')),
      });
    });
  }

  private handleMessage(raw: any): void {
    let msg: any;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (msg && msg.id != null) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result ?? {});
    }
  }

  private dropSocket(ws: any, err: Error): void {
    if (this.ws !== ws) return;
    this.ws = null;
    this.wsOpen = false;
    this.cdpUrlValue = null;
    this.rejectPending(err);
    try { ws?.close?.(); } catch { /* ignore */ }
  }

  private rejectPending(err: Error): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  private send(method: string, params: Record<string, any> = {}, timeoutMs = this.commandTimeoutMs): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.ws || !this.wsOpen) { reject(new Error('Browser CDP connection is not open.')); return; }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async evaluate(expression: string): Promise<any> {
    const res = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Page script exception.');
    }
    return res?.result?.value !== undefined ? res.result.value : res?.value;
  }

  private async waitReady(): Promise<void> {
    const deadline = Date.now() + this.navigationTimeoutMs;
    while (true) {
      try {
        const state = await this.evaluate('document.readyState');
        if (state !== 'loading' && state !== 'interactive') return;
      } catch {
        if (Date.now() >= deadline) return;
      }
      if (Date.now() >= deadline) return;
      await sleep(100);
    }
  }

  private async snapshot(maxChars: number, selector?: string, tagRefs = true): Promise<any> {
    const raw = await this.evaluate(snapExpr(maxChars, selector || '', tagRefs));
    let snap = raw;
    if (typeof snap === 'string') {
      try { snap = JSON.parse(snap); } catch { snap = null; }
    }
    if (!snap || typeof snap !== 'object') snap = {};
    return {
      href: typeof snap.href === 'string' && snap.href ? snap.href : '',
      title: typeof snap.title === 'string' ? snap.title : '',
      captcha: typeof snap.captcha === 'string' ? snap.captcha : '',
      refs: Array.isArray(snap.refs) ? snap.refs.map(String) : [],
      text: typeof snap.text === 'string' ? snap.text : '',
      missing: Boolean(snap.missing),
    };
  }

  private async finalUrl(snapHref: string, fallback: string, opts?: UrlOptions): Promise<string> {
    const href = snapHref || fallback;
    if (!href) throw new Error('Unable to determine current page URL.');
    return (await assertSafeWebUrl(href, this.urlOpts(opts))).href;
  }

  private blocked(url: string, reason: string): string {
    return wrapUntrustedWebContent(url, redactWebSecrets(`BLOCKED_CAPTCHA: ${reason}\nURL: ${url}`));
  }

  private format(url: string, title: string, body: string, refs?: string[]): string {
    const parts: string[] = [];
    if (body) parts.push(body);
    parts.push(`URL: ${url}`);
    if (title) parts.push(`Title: ${title}`);
    if (refs) {
      parts.push(`Interactive elements (${refs.length}):\n${refs.length ? refs.join('\n') : '(none)'}`);
    }
    return wrapUntrustedWebContent(url, redactWebSecrets(parts.join('\n\n')));
  }

  async open(url: string, opts: UrlOptions = {}): Promise<string> {
    return this.track(async () => {
      const safe = await assertSafeWebUrl(url, this.urlOpts(opts));
      await this.startInternal();
      const nav = await this.send('Page.navigate', { url: safe.href }, this.navigationTimeoutMs);
      if (nav && nav.errorText) throw new Error(`Navigation failed: ${nav.errorText}`);
      await this.waitReady();
      const snap = await this.snapshot(4000);
      const finalUrl = await this.finalUrl(snap.href, safe.href, opts);
      if (snap.captcha) return this.blocked(finalUrl, snap.captcha);
      const text = `Page text:\n${snap.text || '(empty)'}`;
      return this.format(finalUrl, snap.title, text, snap.refs);
    });
  }

  async act(opts: ActOptions): Promise<string> {
    return this.track(async () => {
      const { action, ref, value } = opts;
      const allowed: BrowserAction[] = ['click', 'type', 'select', 'scroll', 'press', 'wait'];
      if (!allowed.includes(action)) throw new Error(`Unsupported browser action: ${action}`);
      if (ref && !/^e(?:[1-9]|[1-5]\d|60)$/.test(ref)) throw new Error(`Invalid element ref: ${ref}`);
      await this.startInternal();
      let message = 'Waited';
      if (action === 'wait') {
        const ms = Math.max(0, Math.min(10000, Number(value) || 500));
        await sleep(ms);
      } else {
        const res = await this.evaluate(actExpr(action, ref, value));
        if (res && typeof res === 'object' && res.error) throw new Error(String(res.error));
        if (res && typeof res === 'object' && res.message) message = String(res.message);
        else if (typeof res === 'string' && res) message = res;
        if (action === 'click' || action === 'press') await sleep(120);
        await this.waitReady();
      }
      const snap = await this.snapshot(4000);
      const finalUrl = await this.finalUrl(snap.href, '', opts);
      if (snap.captcha) return this.blocked(finalUrl, snap.captcha);
      return this.format(finalUrl, snap.title, `Action: ${message}\n\nPage text:\n${snap.text || '(empty)'}`, snap.refs);
    });
  }

  async extract(opts: ExtractOptions = {}): Promise<string> {
    return this.track(async () => {
      const maxChars = Math.max(1, Math.min(20000, Math.floor(Number(opts.maxChars) || 4000)));
      const selector = opts.selector || '';
      const format = opts.format === 'html' ? 'html' : 'text';
      await this.startInternal();
      if (format === 'html') {
        const snap = await this.snapshot(1, selector, false);
        const finalUrl = await this.finalUrl(snap.href, '', opts);
        if (snap.captcha) return this.blocked(finalUrl, snap.captcha);
        if (snap.missing) {
          return this.format(finalUrl, snap.title, `No element matched selector: ${selector}`);
        }
        const html = await this.evaluate(
          `(() => {
const SEL = ${JSON.stringify(selector)};
const el = SEL ? document.querySelector(SEL) : document.documentElement;
return el ? String(el.outerHTML || '') : '';
})()`,
        );
        const capped = String(html ?? '').slice(0, maxChars);
        return this.format(finalUrl, snap.title, capped);
      }
      const snap = await this.snapshot(maxChars, selector, false);
      const finalUrl = await this.finalUrl(snap.href, '', opts);
      if (snap.captcha) return this.blocked(finalUrl, snap.captcha);
      if (snap.missing) {
        return this.format(finalUrl, snap.title, `No element matched selector: ${selector}`);
      }
      return this.format(finalUrl, snap.title, snap.text || '(empty)');
    });
  }

  async screenshot(opts: { fullPage?: boolean } = {}): Promise<{ path: string; url: string }> {
    return this.track(async () => {
      await this.startInternal();
      const params: Record<string, any> = { format: 'png' };
      if (opts?.fullPage) params.captureBeyondViewport = true;
      const res = await this.send('Page.captureScreenshot', params);
      const data = res?.data;
      if (typeof data !== 'string' || !data) {
        throw new Error('CDP Page.captureScreenshot returned no image data.');
      }
      const snap = await this.snapshot(1, '', false);
      const url = snap.href || '';
      const dir = path.join(this.hubDir, 'browser-screenshots');
      fs.mkdirSync(dir, { recursive: true });
      const filePath = path.join(dir, `shot-${Date.now()}.png`);
      fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
      try {
        const pngs = fs
          .readdirSync(dir)
          .filter((name) => name.toLowerCase().endsWith('.png'))
          .map((name) => {
            const full = path.join(dir, name);
            return { full, mtime: fs.statSync(full).mtimeMs };
          })
          .sort((a, b) => b.mtime - a.mtime);
        for (const stale of pngs.slice(50)) {
          try { fs.unlinkSync(stale.full); } catch { /* ignore */ }
        }
      } catch {
        /* pruning is best-effort */
      }
      return { path: filePath, url };
    });
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    const ws = this.ws;
    this.ws = null;
    this.wsOpen = false;
    this.cdpUrlValue = null;
    this.rejectPending(new Error('Browser stopped.'));
    try { ws?.close?.(); } catch { /* ignore */ }
    if (child && !this.exited && child.exitCode == null && child.pid) {
      try {
        if (process.platform === 'win32') {
          this.spawnImpl('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        /* process may already be gone */
      }
    }
    this.exited = true;
  }
}

export interface LocalBrowserBridgeOptions extends UrlOptions {
  maxChars?: number;
}

export interface BridgeResult {
  ok: boolean;
  output: string;
}

export function createLocalBrowserBridge(manager: CdpBrowserManager, opts: LocalBrowserBridgeOptions = {}) {
  const run = async (fn: () => Promise<string>): Promise<BridgeResult> => {
    try {
      const output = await fn();
      return { ok: !output.includes('BLOCKED_CAPTCHA:'), output };
    } catch (err) {
      return { ok: false, output: err instanceof Error ? err.message : String(err) };
    }
  };
  return {
    browserOpen: (url: string, o: UrlOptions = {}) =>
      run(() => manager.open(url, { allowLocalhost: opts.allowLocalhost, skipDnsCheck: opts.skipDnsCheck, ...o })),
    browserAct: (o: ActOptions) =>
      run(() => manager.act({ allowLocalhost: opts.allowLocalhost, skipDnsCheck: opts.skipDnsCheck, ...o })),
    browserExtract: (
      selectorOrOpts?: string | ExtractOptions,
      maxChars?: number,
      format?: 'text' | 'html',
    ) => {
      const o: ExtractOptions =
        typeof selectorOrOpts === 'string'
          ? {
              selector: selectorOrOpts,
              ...(maxChars !== undefined ? { maxChars } : {}),
              ...(format !== undefined ? { format } : {}),
            }
          : selectorOrOpts === undefined
            ? {
                ...(maxChars !== undefined ? { maxChars } : {}),
                ...(format !== undefined ? { format } : {}),
              }
            : selectorOrOpts;
      return run(() => manager.extract({
        maxChars: opts.maxChars,
        allowLocalhost: opts.allowLocalhost,
        skipDnsCheck: opts.skipDnsCheck,
        ...o,
      }));
    },
    browserScreenshot: async (fullPage?: boolean): Promise<BridgeResult> => {
      try {
        const res = await manager.screenshot({ fullPage: Boolean(fullPage) });
        return { ok: true, output: `Screenshot saved: ${res.path} (url: ${res.url})` };
      } catch (err) {
        return { ok: false, output: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
