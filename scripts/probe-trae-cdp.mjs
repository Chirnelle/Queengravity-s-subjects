#!/usr/bin/env node
/**
 * Probe a running TRAE desktop window over CDP (`/json/list`) and capture
 * real CSS selectors into `trae-selectors.json`.
 *
 * Usage:
 *   node scripts/probe-trae-cdp.mjs [--port 9222] [--out PATH] [--no-write]
 *
 * The script:
 *  - finds the TRAE page target via `http://127.0.0.1:<port>/json/list`
 *  - evaluates DOM heuristics in the page over WebSocket
 *  - merges newly discovered selectors with the existing selectors file
 *    (preserving existing entries; only adding/updating discovered ones)
 *  - writes the JSON file unless `--no-write` is passed
 *  - prints the resulting selector JSON to stdout (diagnostics go to stderr)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function parseArgs(argv) {
  const out = {
    port: Number(process.env.TRAE_CDP_PORT || 9222),
    outPath: '',
    workspace: process.env.TRAE_PROBE_WORKSPACE || '',
    titleKeywords: [],
    write: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) out.port = Number(argv[++i]);
    else if (arg === '--out' && argv[i + 1]) out.outPath = argv[++i];
    else if (arg === '--workspace' && argv[i + 1]) out.workspace = argv[++i];
    else if (arg === '--title-keyword' && argv[i + 1]) out.titleKeywords.push(argv[++i]);
    else if (arg === '--no-write') out.write = false;
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/probe-trae-cdp.mjs [--port 9222] [--out trae-selectors.json] [--no-write]\n' +
          'Run once while idle (newChat/chatInput/sendButton), then again while a reply is streaming (stopButton).',
      );
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }
  if (!Number.isInteger(out.port) || out.port < 1 || out.port > 65535) {
    console.error(`Invalid --port: ${out.port}`);
    process.exit(1);
  }
  return out;
}

function hubDir() {
  return path.join(os.homedir(), '.gemini', 'antigravity', 'hub');
}

function resolveSelectorsPath(explicit) {
  if (explicit && explicit.trim()) return path.resolve(explicit.trim());
  const dir = hubDir();
  const workerConfigPath = path.join(dir, 'trae-worker.json');
  try {
    if (fs.existsSync(workerConfigPath)) {
      const cfg = JSON.parse(fs.readFileSync(workerConfigPath, 'utf8'));
      if (cfg && typeof cfg.selectorsPath === 'string' && cfg.selectorsPath.trim()) {
        const value = cfg.selectorsPath.trim();
        return path.isAbsolute(value) ? path.normalize(value) : path.resolve(dir, value);
      }
    }
  } catch {
    /* fall back to default selectors path */
  }
  return path.join(dir, 'trae-selectors.json');
}

function stringArray(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim());
}

function readExisting(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch (error) {
    console.error(`Warning: could not parse existing selectors file ${filePath}: ${error.message}`);
    return null;
  }
}

function mergeUnique(discovered, existing, limit = 6) {
  const out = [];
  const seen = new Set();
  for (const item of [...stringArray(existing), ...stringArray(discovered)]) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

function pageProbeExpression() {
  return `(function(){
    const visible = (el) => {
      try {
        if (!el || !(el instanceof Element)) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) return false;
        const st = window.getComputedStyle(el);
        if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        return true;
      } catch (e) { return false; }
    };
    const clean = (v, max) => String(v == null ? '' : v).replace(/\\s+/g, ' ').trim().slice(0, max || 160);
    const cssStr = (v) => JSON.stringify(String(v));
    const escapeId = (id) => (window.CSS && CSS.escape) ? CSS.escape(id) : String(id).replace(/([^A-Za-z0-9_-])/g, '\\\\$1');
    const uniqueSelector = (selector, el) => {
      try {
        if (!selector || !selector.trim()) return false;
        const list = document.querySelectorAll(selector);
        return list.length === 1 && list[0] === el;
      } catch (e) { return false; }
    };
    const selectorCandidates = (el) => {
      const out = [];
      const push = (sel) => {
        if (!sel || out.includes(sel)) return;
        out.push(sel);
      };
      const tag = String(el.tagName || '').toLowerCase();
      if (!tag) return out;
      const attrs = el.attributes || [];
      const dataAttrs = [];
      for (const a of attrs) {
        const name = a.name || '';
        if (!name.startsWith('data-')) continue;
        if (!/(testid|test|cy|qa|role|component|slot|action|type|id)/i.test(name)) continue;
        const value = clean(a.value, 90);
        if (!value || value.length > 80 || /[\\r\\n]/.test(value)) continue;
        dataAttrs.push('[' + name + '=' + cssStr(value) + ']');
      }
      dataAttrs.sort((a, b) => {
        const score = (s) => /testid|testid|data-test|data-cy|data-qa/i.test(s) ? 3 : /role|action|component|slot|type/i.test(s) ? 2 : 1;
        return score(b) - score(a);
      });
      for (const sel of dataAttrs) if (uniqueSelector(sel, el)) push(sel);
      const id = clean(el.id, 80);
      if (id && /^[A-Za-z][A-Za-z0-9_-]{1,70}$/.test(id)) {
        const sel = '#' + escapeId(id);
        if (uniqueSelector(sel, el)) push(sel);
      }
      const aria = clean(el.getAttribute && el.getAttribute('aria-label'), 80);
      if (aria) {
        const sel = '[' + 'aria-label=' + cssStr(aria) + ']';
        if (uniqueSelector(sel, el)) push(sel);
      }
      const title = clean(el.getAttribute && el.getAttribute('title'), 80);
      if (title) {
        const sel = '[title=' + cssStr(title) + ']';
        if (uniqueSelector(sel, el)) push(sel);
      }
      for (const name of ['name', 'placeholder', 'role']) {
        const value = clean(el.getAttribute && el.getAttribute(name), 80);
        if (!value) continue;
        const sel = '[' + name + '=' + cssStr(value) + ']';
        if (uniqueSelector(sel, el)) push(sel);
      }
      const ce = el.getAttribute && el.getAttribute('contenteditable');
      if (ce && ce !== 'false') {
        const sel = '[contenteditable="true"]';
        if (uniqueSelector(sel, el)) push(sel);
        const ph = clean(el.getAttribute('data-placeholder') || el.getAttribute('placeholder'), 80);
        if (ph) {
          const combo = '[contenteditable="true"][data-placeholder=' + cssStr(ph) + ']';
          if (uniqueSelector(combo, el)) push(combo);
          const combo2 = '[contenteditable="true"][placeholder=' + cssStr(ph) + ']';
          if (uniqueSelector(combo2, el)) push(combo2);
        }
      }
      const classes = Array.from(el.classList || []).filter((c) =>
        c && c.length <= 60 &&
        !/^(active|open|focused|focus|hover|disabled|selected|show|hide|visible|hidden|expanded|collapsed)$/i.test(c) &&
        !/^[a-f0-9]{8,}$/i.test(c) &&
        !/\\d{5,}/.test(c)
      );
      // TRAE SOLO sidebar renders its primary "新任务" button as a plain DIV
      // with hashed CSS-module classes. Add a hash-tolerant structural selector.
      if (classes.some((c) => /new-task-button/i.test(c)) && !classes.some((c) => /marketplace-button/i.test(c))) {
        for (const sel of [
          '.part.soloaisidebar [class*="new-task-button"]:not([class*="marketplace-button"])',
          tag + '[class*="new-task-button"]:not([class*="marketplace-button"])',
        ]) {
          try {
            const list = document.querySelectorAll(sel);
            if (list.length === 1 && list[0] === el) push(sel);
          } catch (e) {}
        }
      }
      for (const c of classes) {
        const sel = '.' + escapeId(c);
        if (uniqueSelector(sel, el)) push(sel);
      }
      for (let i = 0; i < classes.length && i < 4; i++) {
        for (let j = i + 1; j < classes.length && j < 5; j++) {
          const sel = '.' + escapeId(classes[i]) + '.' + escapeId(classes[j]);
          if (uniqueSelector(sel, el)) push(sel);
        }
      }
      if (classes.length) {
        const sel = tag + '.' + escapeId(classes.slice(0, 2).join('.'));
        if (uniqueSelector(sel, el)) push(sel);
        const sel2 = tag + '.' + escapeId(classes[0]);
        if (uniqueSelector(sel2, el)) push(sel2);
      }
      // Structural fallback rooted at a nearby stable id / tag path.
      try {
        let node = el;
        const parts = [];
        for (let depth = 0; node && node.nodeType === 1 && depth < 6; depth++) {
          let part = String(node.tagName || '').toLowerCase();
          if (!part) break;
          const parent = node.parentElement;
          if (parent) {
            const sameTag = Array.from(parent.children || []).filter((c) => c.tagName === node.tagName);
            if (sameTag.length > 1) {
              part += ':nth-of-type(' + (sameTag.indexOf(node) + 1) + ')';
            }
          }
          parts.unshift(part);
          const candidate = parts.join(' > ');
          if (uniqueSelector(candidate, el)) { push(candidate); break; }
          node = parent;
        }
      } catch (e) {}
      return out;
    };
    const metaOf = (el) => {
      const text = clean(el.innerText || el.textContent, 160);
      const get = (name) => clean(el.getAttribute && el.getAttribute(name), 120);
      return {
        tag: String(el.tagName || '').toLowerCase(),
        text,
        aria: get('aria-label'),
        title: get('title'),
        placeholder: get('placeholder') || get('data-placeholder'),
        testid: get('data-testid') || get('data-test') || get('data-cy') || get('data-qa'),
        name: get('name'),
        role: get('role'),
        id: clean(el.id, 80),
        cls: clean(el.className && typeof el.className === 'string' ? el.className : Array.from(el.classList || []).join(' '), 160),
        contenteditable: get('contenteditable'),
        disabled: el.disabled === true || get('aria-disabled') === 'true',
        rect: (() => { try { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; } catch (e) { return null; } })(),
      };
    };
    const metaText = (m) => [m.text, m.aria, m.title, m.placeholder, m.testid, m.name, m.role, m.id, m.cls].filter(Boolean).join(' | ');
    const controls = () => {
      const sel = 'button, a, [role="button"], [role="link"], input[type="button"], input[type="submit"], [aria-label], [title], [class*="new-task-button"], [data-testid*="new-session"], [data-testid*="new-chat"], svg[class*="stop" i]';
      const list = [];
      for (const el of Array.from(document.querySelectorAll(sel))) {
        if (!visible(el)) continue;
        const m = metaOf(el);
        const text = metaText(m);
        if (!text) continue;
        list.push({ el, m, text });
      }
      return list;
    };
    const scored = (items, scorer, limit) => {
      const rows = [];
      for (const item of items) {
        const score = scorer(item);
        if (!(score > 0)) continue;
        const sels = selectorCandidates(item.el);
        if (!sels.length) continue;
        rows.push({ score, selectors: sels, m: item.m });
      }
      rows.sort((a, b) => b.score - a.score);
      const out = [];
      const debug = [];
      for (const row of rows) {
        for (const sel of row.selectors) {
          if (!out.includes(sel)) out.push(sel);
          if (out.length >= limit) break;
        }
        debug.push({ score: row.score, selector: row.selectors[0], meta: row.m });
        if (debug.length >= 8) break;
      }
      return { selectors: out, debug };
    };

    const allControls = controls();
    const newChatScored = scored(allControls, (item) => {
      const t = item.text;
      if (/plugin\\s*market|插件市场|marketplace|我的部署|限免/i.test(t)) return 0;
      if (/new\\s*(file|folder|terminal|window|tab|project|workspace)|新建\\s*(文件|文件夹|窗口|标签|项目|工作区)/i.test(t) && !/chat|conversation|session|对话|会话|任务/i.test(t)) return 0;
      let s = 0;
      if (/new\\s*(chat|session|conversation|task)|newchat|new-session|new_conversation|start\\s*new\\s*chat/i.test(t)) s += 14;
      if (item.m.testid && /new.*(chat|session|task)|create.*(chat|session|task)/i.test(item.m.testid)) s += 16;
      if (/新建\\s*(会话|对话|聊天|任务)|新任务|新对话|新会话|开启新对话|创建新对话|开始新对话/.test(t)) s += 14;
      if (item.m.cls && /new-task-button/i.test(item.m.cls) && !/marketplace-button/i.test(item.m.cls)) s += 10;
      if (/\\bplus\\b|新增对话|添加对话/i.test(t)) s += 3;
      return s;
    }, 5);

    const inputEls = [];
    const inputSel = 'textarea, input[type="text"], input:not([type]), [contenteditable="true"], [role="textbox"]';
    for (const el of Array.from(document.querySelectorAll(inputSel))) {
      if (!visible(el)) continue;
      const m = metaOf(el);
      const text = metaText(m);
      const ce = m.contenteditable === 'true' || el.isContentEditable === true;
      inputEls.push({ el, m, text, ce });
    }
    const chatInputScored = scored(inputEls, (item) => {
      const t = item.text;
      if (/search|搜索|查找|rename|重命名|filter|筛选|terminal|终端|command\\s*palette|命令面板|monaco|code editor|editor/i.test(t)) {
        if (!/chat|message|prompt|ask|question|提问|对话/i.test(t)) return 0;
      }
      let s = 0;
      if (/chat|message|prompt|ask|question|send\\s*a\\s*message|输入消息|输入问题|提问|发送消息|对话框|对话输入|有什么可以帮|想聊什么/i.test(t)) s += 8;
      if (item.m.placeholder) s += 2;
      if (item.m.contenteditable === 'true' || item.ce) s += 2;
      if (item.m.tag === 'textarea') s += 2;
      if (item.m.tag === 'input') s += 1;
      if (item.m.role === 'textbox') s += 1;
      if (!item.m.text && !item.m.placeholder && item.m.tag === 'textarea') s += 1;
      return s;
    }, 5);

    const sendScored = scored(allControls, (item) => {
      const t = item.text;
      if (/stop|cancel|abort|停止|取消|终止|中断/i.test(t)) return 0;
      if (/new\\s*chat|new\\s*session|新建|新对话|settings|设置|attachment|附件|upload|上传|voice|语音|mic|麦克风/i.test(t)) return 0;
      let s = 0;
      if (/\\bsend\\b|send\\s*(button|message)?|发送|提交|sendmessage|chat[-_]?send|send[-_]?btn/i.test(t)) s += 10;
      if (/arrow[-_]?up|paper[-_]?plane|发送按钮|submit/i.test(t)) s += 6;
      if (item.m.testid && /send|submit/i.test(item.m.testid)) s += 8;
      if (item.m.cls && /send/i.test(item.m.cls)) s += 4;
      return s;
    }, 5);

    const stopScored = scored(allControls, (item) => {
      const t = item.text;
      if (/stop\\s*(server|debug|profile)|debug\\s*stop|停止服务|停止调试/i.test(t)) return 0;
      let s = 0;
      if (/\\bstop\\b|stop\\s*(generating|response|stream|running|task)?|取消生成|停止生成|停止回答|停止输出|终止生成|中断生成|停止任务|结束生成|中止生成/i.test(t)) s += 10;
      if (/\\bcancel\\b|取消|终止|中断|中止/i.test(t) && /generat|生成|response|回复|stream|输出|task|任务/i.test(t)) s += 6;
      if (item.m.testid && /stop|cancel|abort/i.test(item.m.testid)) s += 8;
      if (item.m.cls && /stop|cancel|abort/i.test(item.m.cls)) s += 5;
      return s;
    }, 5);

    // Best-effort last-reply container selectors (used only by timeout partial fallback).
    const replySelectors = [];
    const replyDebug = [];
    const replyClasses = ['.markdown', '[class*="markdown"]', '[class*="assistant"]', '[class*="chat-message"]', '[class*="message"]', '[data-role="assistant"]', '[data-testid*="message"]'];
    for (const sel of replyClasses) {
      let list = [];
      try { list = Array.from(document.querySelectorAll(sel)); } catch (e) { list = []; }
      const visibleNodes = list.filter((el) => visible(el) && clean(el.innerText || el.textContent, 200).length > 0);
      if (visibleNodes.length) {
        const count = visibleNodes.length;
        const last = visibleNodes[visibleNodes.length - 1];
        const lastText = clean(last.innerText || last.textContent, 120);
        if (!replySelectors.includes(sel)) replySelectors.push(sel);
        replyDebug.push({ selector: sel, count, lastText });
        if (replySelectors.length >= 3) break;
      }
    }

    return {
      page: {
        title: document.title || '',
        href: location.href || '',
        pathname: location.pathname || '',
      },
      discovered: {
        newChat: newChatScored.selectors,
        chatInput: chatInputScored.selectors,
        sendButton: sendScored.selectors,
        stopButton: stopScored.selectors,
        lastReply: replySelectors,
      },
      debug: {
        controlsCount: allControls.length,
        inputCount: inputEls.length,
        newChat: newChatScored.debug,
        chatInput: chatInputScored.debug,
        sendButton: sendScored.debug,
        stopButton: stopScored.debug,
        lastReply: replyDebug,
      },
    };
  })()`;
}

async function fetchTargets(port) {
  const url = `http://127.0.0.1:${port}/json/list`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = await res.json();
    if (!Array.isArray(list)) throw new Error('response is not an array');
    return list.filter((t) => t && typeof t === 'object');
  } finally {
    clearTimeout(timer);
  }
}

function pickTarget(targets, keywords) {
  const words = keywords.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean);
  const pages = targets.filter((t) => typeof t.webSocketDebuggerUrl === 'string' && t.webSocketDebuggerUrl.trim());
  const matches = pages.filter((t) => {
    if (t.type && t.type !== 'page') return false;
    const title = String(t.title || '').toLowerCase();
    return words.length === 0 || words.some((k) => title.includes(k));
  });
  if (matches.length) return matches[0];
  // Some Electron apps report target type without "page" for the renderer.
  const fallback = pages.find((t) => words.some((k) => String(t.title || '').toLowerCase().includes(k)));
  return fallback || null;
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      let msg;
      try {
        const data = event && typeof event === 'object' && 'data' in event ? event.data : event;
        msg = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg.id !== 'number') return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        entry.resolve(msg.result);
      }
    });
    ws.addEventListener('close', () => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error('CDP WebSocket closed'));
      }
      this.pending.clear();
    });
  }

  send(method, params = {}, timeoutMs = 8000) {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error('CDP WebSocket is not open'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }
}

async function connectCdp(wsUrl) {
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Error('This Node.js runtime has no global WebSocket (use Node 22+).');
  }
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      reject(new Error('Timed out connecting to CDP WebSocket'));
    }, 6000);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const fail = () => {
      clearTimeout(timer);
      reject(new Error('Failed to connect to CDP WebSocket'));
    };
    ws.addEventListener('open', done, { once: true });
    ws.addEventListener('error', fail, { once: true });
  });
  return new CdpClient(ws);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outPath = resolveSelectorsPath(args.outPath);
  const existing = readExisting(outPath);
  const titleKeywords = args.titleKeywords.length
    ? args.titleKeywords.map((s) => s.trim()).filter(Boolean)
    : stringArray(existing?.targetTitleKeywords);
  const keywords = titleKeywords.length ? titleKeywords : ['TRAE', 'Trae'];

  let targets;
  try {
    targets = await fetchTargets(args.port);
  } catch (error) {
    console.error(`CDP unavailable at http://127.0.0.1:${args.port}/json/list: ${error.message}`);
    console.error('Start TRAE with --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 --remote-allow-origins=* first.');
    process.exit(2);
  }
  const target = pickTarget(targets, keywords);
  if (!target) {
    console.error(`No TRAE page target matched title keywords ${JSON.stringify(keywords)}.`);
    for (const t of targets) {
      const ws = t.webSocketDebuggerUrl ? 'ws' : 'no-ws';
      console.error(`  - [${t.type || '?'}] title=${JSON.stringify(t.title || '')} url=${JSON.stringify(t.url || '')} (${ws})`);
    }
    process.exit(2);
  }

  let client;
  try {
    client = await connectCdp(target.webSocketDebuggerUrl);
    if (args.workspace && target.title && !String(target.title).toLowerCase().includes(path.basename(args.workspace).toLowerCase())) {
      console.error(`Warning: target title ${JSON.stringify(target.title)} does not include workspace basename ${JSON.stringify(path.basename(args.workspace))}.`);
    }
    const evalResult = await client.send('Runtime.evaluate', {
      expression: pageProbeExpression(),
      returnByValue: true,
      awaitPromise: true,
    });
    if (evalResult?.exceptionDetails) {
      const detail = evalResult.exceptionDetails.text || evalResult.exceptionDetails.exception?.description || 'page evaluation error';
      throw new Error(detail);
    }
    const probe = evalResult?.result?.value;
    if (!probe || typeof probe !== 'object') throw new Error('Page probe returned no data');

    const discovered = probe.discovered || {};
    const prevActions = existing && typeof existing.actions === 'object' && existing.actions ? existing.actions : {};
    const prevLastReply = existing && Array.isArray(existing.lastReply) ? existing.lastReply : [];
    const merged = {
      targetTitleKeywords: titleKeywords.length ? titleKeywords : keywords,
      actions: {
        newChat: mergeUnique(discovered.newChat, prevActions.newChat, 6),
        chatInput: mergeUnique(discovered.chatInput, prevActions.chatInput, 6),
        sendButton: mergeUnique(discovered.sendButton, prevActions.sendButton, 6),
        stopButton: mergeUnique(discovered.stopButton, prevActions.stopButton, 6),
      },
    };
    const mergedLastReply = mergeUnique(discovered.lastReply, prevLastReply, 4);
    if (mergedLastReply.length) merged.lastReply = mergedLastReply;

    if (args.write) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(merged, null, 2) + '\n', 'utf8');
      console.error(`Wrote ${outPath}`);
    }

    console.error(`Target: ${JSON.stringify(target.title || '')} (${target.url || ''})`);
    console.error(`Page: ${JSON.stringify(probe.page?.title || '')} ${probe.page?.href || ''}`);
    for (const key of ['newChat', 'chatInput', 'sendButton', 'stopButton', 'lastReply']) {
      const count = (probe.discovered && probe.discovered[key] ? probe.discovered[key] : []).length;
      console.error(`Probe ${key}: ${count} selector(s) discovered`);
    }
    if (!merged.actions.stopButton.length) {
      console.error('stopButton not found. Send a message so TRAE is generating, then run again while the Stop button is visible.');
    }
    if (!merged.actions.newChat.length) {
      console.error('Note: newChat selectors not found; existing/empty list preserved.');
    }
    console.error('Set AGY_TRAE_PROBE_DEBUG=1 to print candidate details.');
    if (process.env.AGY_TRAE_PROBE_DEBUG === '1') {
      console.error(JSON.stringify(probe.debug || {}, null, 2));
    }
    // stdout stays pure selector JSON so it can be copied into the panel import box.
    console.log(JSON.stringify(merged, null, 2));
  } catch (error) {
    console.error(`Probe failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  } finally {
    try {
      client?.ws?.close();
    } catch {
      /* ignore */
    }
  }
}

export { pageProbeExpression };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
