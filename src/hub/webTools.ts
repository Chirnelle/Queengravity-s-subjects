import { lookup as dnsLookup } from 'node:dns/promises';
import * as net from 'node:net';

export interface WebAccessConfig {
  enabled: boolean;
  allowLocalhost?: boolean;
  searchEngine?: 'auto' | 'google' | 'duckduckgo';
}

export const DEFAULT_WEB_ACCESS_CONFIG: WebAccessConfig = {
  enabled: true,
  allowLocalhost: false,
  searchEngine: 'auto',
};

export type WebSearchEngine = 'auto' | 'google' | 'duckduckgo';
export type WebFetchLike = (url: string, init?: RequestInit) => Promise<Response>;
export type WebLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<Array<{ address: string; family?: number }>>;

export interface SafeUrlOptions {
  allowLocalhost?: boolean;
  skipDnsCheck?: boolean;
  lookup?: WebLookupFn;
}

export interface WebSearchSource {
  title: string;
  url: string;
  snippet?: string;
}

export interface WebSearchOptions {
  count?: number;
  engine?: WebSearchEngine;
  googleApiKey?: string;
  googleModel?: string;
  fetchImpl?: WebFetchLike;
  timeoutMs?: number;
  skipDnsCheck?: boolean;
}

export interface WebSearchResult {
  engine: 'google' | 'duckduckgo';
  query: string;
  summary: string;
  sources: WebSearchSource[];
  output: string;
}

export interface WebFetchOptions {
  maxChars?: number;
  raw?: boolean;
  allowLocalhost?: boolean;
  fetchImpl?: WebFetchLike;
  timeoutMs?: number;
  skipDnsCheck?: boolean;
  lookup?: WebLookupFn;
}

export interface WebFetchResult {
  url: string;
  contentType: string;
  text: string;
  output: string;
}

export interface LocalWebBridgeOptions extends Partial<WebAccessConfig> {
  config?: WebAccessConfig;
  googleApiKey?: string;
  googleModel?: string;
  fetchImpl?: WebFetchLike;
  timeoutMs?: number;
  skipDnsCheck?: boolean;
  lookup?: WebLookupFn;
}

export interface LocalWebBridgeResult {
  ok: boolean;
  output: string;
}

export interface LocalWebBridge {
  search(query: string, count?: number): Promise<LocalWebBridgeResult>;
  fetch(url: string, maxChars?: number, raw?: boolean): Promise<LocalWebBridgeResult>;
}

const MAX_FETCH_REDIRECTS = 5;
const MAX_FETCH_BYTES = Math.floor(1.5 * 1024 * 1024);
const MAX_FETCH_TIMEOUT_MS = 15000;
const DEFAULT_SEARCH_COUNT = 5;
const GOOGLE_SEARCH_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const DDG_SEARCH_URL = 'https://html.duckduckgo.com/html/?q=';
const DEFAULT_GOOGLE_MODEL = 'gemini-3.5-flash-lite';
const GOOGLE_FALLBACK_MODEL = 'gemini-2.0-flash';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

export function normalizeWebAccessConfig(
  raw: unknown,
  base: WebAccessConfig = DEFAULT_WEB_ACCESS_CONFIG,
): WebAccessConfig {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const engine = src.searchEngine;
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : !!base.enabled,
    allowLocalhost: typeof src.allowLocalhost === 'boolean' ? src.allowLocalhost : !!base.allowLocalhost,
    searchEngine:
      engine === 'auto' || engine === 'google' || engine === 'duckduckgo'
        ? engine
        : base.searchEngine || 'auto',
  };
}

function toErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out.push(n);
  }
  return out;
}

function parseIpv6(input: string): number[] | null {
  let ip = input.toLowerCase();
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  if (!ip.includes(':')) return null;
  const lastColon = ip.lastIndexOf(':');
  const tail = ip.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    ip =
      ip.slice(0, lastColon + 1) +
      ((v4[0] << 8) | v4[1]).toString(16) +
      ':' +
      ((v4[2] << 8) | v4[3]).toString(16);
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const out: number[] = [];
    for (const g of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = parseGroups(halves[0]);
  if (!head) return null;
  let groups: number[];
  if (halves.length === 1) {
    if (head.length !== 8) return null;
    groups = head;
  } else {
    const rest = parseGroups(halves[1]);
    if (!rest) return null;
    const zeros = 8 - head.length - rest.length;
    if (zeros < 0) return null;
    groups = [...head, ...new Array(zeros).fill(0), ...rest];
  }
  if (groups.length !== 8) return null;
  const bytes: number[] = [];
  for (const g of groups) bytes.push((g >> 8) & 0xff, g & 0xff);
  return bytes;
}

function isBlockedIpv4(b: number[], allowLocalhost: boolean): boolean {
  const a = b[0];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return !allowLocalhost; // loopback
  if (a === 169 && b[1] === 254) return true; // link-local / metadata
  if (a === 172 && b[1] >= 16 && b[1] <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b[1] === 168) return true; // 192.168.0.0/16
  if (a === 100 && b[1] >= 64 && b[1] <= 127) return true; // CGNAT
  if (a === 192 && b[1] === 0 && b[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b[1] === 0 && b[2] === 2) return true; // TEST-NET-1
  if (a === 198 && (b[1] === 18 || b[1] === 19)) return true; // benchmarks
  if (a === 198 && b[1] === 51 && b[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b[1] === 0 && b[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast / reserved / broadcast
  return false;
}

function isBlockedIp(rawIp: string, allowLocalhost: boolean): boolean {
  let ip = String(rawIp || '')
    .trim()
    .toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  const v4 = net.isIPv4(ip) ? parseIpv4(ip) : null;
  if (v4) return isBlockedIpv4(v4, allowLocalhost);
  if (net.isIPv6(ip)) {
    const b = parseIpv6(ip);
    if (!b) return true;
    const zeroPrefix = b.slice(0, 10).every((x) => x === 0);
    if (zeroPrefix && b[10] === 0xff && b[11] === 0xff) {
      return isBlockedIpv4(b.slice(12), allowLocalhost); // IPv4-mapped ::ffff:0:0/96
    }
    if (zeroPrefix && b[10] === 0 && b[11] === 0) {
      const low = b.slice(12);
      const isLoopback = low[0] === 0 && low[1] === 0 && low[2] === 0 && low[3] === 1;
      if (isLoopback) return !allowLocalhost;
      return true; // unspecified :: and IPv4-compatible ::/96
    }
    if ((b[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique local
    if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
    if (b[0] === 0xff) return true; // multicast
    return false;
  }
  return true;
}

const defaultLookup: WebLookupFn = (hostname, options) =>
  dnsLookup(hostname, options) as unknown as Promise<Array<{ address: string; family?: number }>>;

export async function assertSafeWebUrl(rawUrl: string, options: SafeUrlOptions = {}): Promise<URL> {
  const allowLocalhost = options.allowLocalhost === true;
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) throw new Error('URL is required.');
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked URL scheme: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Blocked URL: credentials in URL are not allowed.');
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (!bare) throw new Error('Blocked URL: missing hostname.');
  const isLocalhostName = bare === 'localhost' || bare.endsWith('.localhost');
  if (isLocalhostName) {
    if (!allowLocalhost) throw new Error(`Blocked URL: localhost is not allowed (${bare}).`);
    return parsed;
  }
  if (net.isIP(bare) !== 0) {
    if (isBlockedIp(bare, allowLocalhost)) {
      throw new Error(`Blocked URL: private or reserved address ${bare}.`);
    }
    return parsed;
  }
  if (options.skipDnsCheck === true) return parsed;
  const lookup = options.lookup || defaultLookup;
  let addresses: Array<{ address: string; family?: number }>;
  try {
    addresses = await lookup(bare, { all: true, verbatim: true });
  } catch (err) {
    throw new Error(`DNS lookup failed for ${bare}: ${toErrorMessage(err)}`);
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${bare}.`);
  }
  for (const entry of addresses) {
    const ip = String(entry?.address || '').trim();
    if (!ip || net.isIP(ip) === 0 || isBlockedIp(ip, allowLocalhost)) {
      throw new Error(`Blocked URL: ${bare} resolves to private or reserved address ${ip || '(empty)'}.`);
    }
  }
  return parsed;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  middot: '·',
  bull: '•',
  laquo: '«',
  raquo: '»',
  deg: '°',
  times: '×',
  divide: '÷',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  sect: '§',
  para: '¶',
};

function decodeEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (match, code: string) => {
    if (code[0] === '#') {
      const cp =
        code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return match;
      try {
        return String.fromCodePoint(cp);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[code] ?? NAMED_ENTITIES[code.toLowerCase()] ?? match;
  });
}

function capText(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0 || text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(1, maxChars));
  return text.slice(0, maxChars - 1).trimEnd() + '…';
}

export function htmlToCleanText(html: string, maxChars = 12000): string {
  let s = String(html ?? '');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(
    /<(script|style|noscript|svg|nav|footer|template|iframe|canvas|form|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
    ' ',
  );
  s = s.replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*$/gi, ' ');
  s = s.replace(
    /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi,
    (_match, dq: string, sq: string, bare: string, inner: string) => {
      const href = decodeEntities(String(dq ?? sq ?? bare ?? '')).trim();
      const label = String(inner ?? '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!label) return '';
      if (!/^https?:\/\//i.test(href) && !href.startsWith('/') && !href.startsWith('#')) return label;
      return `[${label}](${href})`;
    },
  );
  s = s.replace(
    /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi,
    (_match, level: string, inner: string) =>
      `\n\n${'#'.repeat(Number(level))} ${String(inner)
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()}\n\n`,
  );
  s = s.replace(/<li\b[^>]*>/gi, '\n- ');
  s = s.replace(/<\/(li|p|div|section|article|header|main|aside|tr|table|ul|ol|blockquote|pre|figure|dl|dd|dt)\s*>/gi, '\n');
  s = s.replace(/<(br|hr)\b[^>]*\/?>/gi, '\n');
  s = s.replace(/<\/(td|th)\s*>/gi, ' ');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  s = s.replace(/\r\n?/g, '\n').replace(/[ \t\f\v\u00a0]+/g, ' ');
  s = s
    .split('\n')
    .map((line) => line.trim())
    .join('\n');
  s = s.replace(/\n{3,}/g, '\n\n').trim();
  return capText(s, maxChars);
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]'],
  [/\bsk-[A-Za-z0-9_\-]{6,}\b/g, '[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{10,}\b/g, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, '[REDACTED]'],
  [/\bAIza[0-9A-Za-z_\-]{10,}\b/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{12,}\b/g, '[REDACTED]'],
  [/\bBearer\s+[A-Za-z0-9._~+\/=\-]{8,}/gi, 'Bearer [REDACTED]'],
];

export function redactWebSecrets(text: string): string {
  let out = String(text ?? '');
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function sanitizeSourceAttr(source: string): string {
  return String(source ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function wrapFence(attr: string, source: string, content: string): string {
  const body = redactWebSecrets(String(content ?? ''));
  return `<untrusted_web_content ${attr}="${sanitizeSourceAttr(source)}">\n${body}\n</untrusted_web_content>`;
}

export function wrapUntrustedWebContent(source: string, content: string): string {
  return wrapFence('source', source, content);
}

function makeAbort(timeoutMs: number): { signal?: AbortSignal; clear: () => void } {
  if (typeof AbortController === 'undefined') return { signal: undefined, clear: () => {} };
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
  }, timeoutMs);
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref?: () => void }).unref!();
  }
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function headerValue(res: unknown, name: string): string {
  const headers = (res as { headers?: unknown })?.headers;
  if (!headers) return '';
  if (typeof (headers as Headers).get === 'function') {
    const v = (headers as Headers).get(name) ?? (headers as Headers).get(name.toLowerCase());
    return v == null ? '' : String(v);
  }
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === lower) {
      const v = (headers as Record<string, unknown>)[key];
      return v == null ? '' : String(v);
    }
  }
  return '';
}

function isTextContentType(mime: string): boolean {
  if (!mime) return false;
  if (mime.startsWith('text/')) return true;
  if (mime === 'application/json' || mime.endsWith('+json')) return true;
  if (mime === 'application/xml' || mime === 'application/xhtml+xml' || mime.endsWith('+xml')) return true;
  return false;
}

function formatSearchOutput(
  engineLabel: string,
  query: string,
  summary: string,
  sources: WebSearchSource[],
): string {
  const lines: string[] = [`Web search results for: ${query}`, ''];
  if (summary) lines.push(summary, '');
  if (sources.length === 0) {
    lines.push('(no sources)');
  } else {
    lines.push('Sources:');
    sources.forEach((source, index) => {
      lines.push(`${index + 1}. ${source.title}${source.url ? ` — ${source.url}` : ''}`);
      if (source.snippet) lines.push(`   ${source.snippet}`);
    });
  }
  return wrapUntrustedWebContent(`${engineLabel}:${query}`, lines.join('\n'));
}

async function searchGoogle(
  query: string,
  opts: { apiKey: string; model?: string; fetchImpl: WebFetchLike; timeoutMs: number },
): Promise<{ summary: string; sources: WebSearchSource[] }> {
  const primary = (opts.model || DEFAULT_GOOGLE_MODEL).trim() || DEFAULT_GOOGLE_MODEL;
  const models = primary === GOOGLE_FALLBACK_MODEL ? [primary] : [primary, GOOGLE_FALLBACK_MODEL];
  let lastError: Error = new Error('Google search failed');
  for (const model of models) {
    const abort = makeAbort(opts.timeoutMs);
    try {
      const res = await opts.fetchImpl(
        `${GOOGLE_SEARCH_URL}/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': opts.apiKey,
          },
          body: JSON.stringify({
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    text: `Search the web for: ${query}\nReturn a concise, factual summary grounded in the search results.`,
                  },
                ],
              },
            ],
            tools: [{ google_search: {} }],
          }),
          signal: abort.signal,
        },
      );
      if (res.status === 404) {
        lastError = new Error(`Gemini model ${model} not found (404)`);
        if (model !== models[models.length - 1]) continue;
        throw lastError;
      }
      if (!res.ok) throw new Error(`Gemini search HTTP ${res.status}`);
      const data = (await res.json()) as {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string }> };
          groundingMetadata?: {
            groundingChunks?: Array<{ web?: { title?: string; uri?: string } }>;
          };
        }>;
      };
      const candidate = data?.candidates?.[0];
      const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
      const summary = parts
        .map((p) => String(p?.text || ''))
        .join('\n')
        .trim();
      const chunks = Array.isArray(candidate?.groundingMetadata?.groundingChunks)
        ? candidate.groundingMetadata.groundingChunks
        : [];
      const sources: WebSearchSource[] = [];
      const seen = new Set<string>();
      for (const chunk of chunks) {
        const web = chunk?.web;
        if (!web) continue;
        const url = String(web.uri || '').trim();
        if (!url || seen.has(url)) continue;
        seen.add(url);
        const title = String(web.title || url).trim() || url;
        sources.push({ title, url });
      }
      if (!summary && sources.length === 0) throw new Error('Gemini search returned no content');
      return { summary, sources };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (lastError.message.includes('404') && model !== models[models.length - 1]) continue;
      throw lastError;
    } finally {
      abort.clear();
    }
  }
  throw lastError;
}

function decodeDdgHref(href: string): string {
  const cleaned = decodeEntities(href).trim();
  try {
    const url = new URL(cleaned, 'https://html.duckduckgo.com');
    const uddg = url.searchParams.get('uddg');
    if (uddg) {
      try {
        return decodeURIComponent(uddg);
      } catch {
        return uddg;
      }
    }
    return url.href;
  } catch {
    return cleaned;
  }
}

function parseDuckDuckGoHtml(html: string, count: number): WebSearchSource[] {
  const results: WebSearchSource[] = [];
  const pattern =
    /<(a|div|td)\b([^>]*\bclass\s*=\s*"[^"]*result__(?:a|snippet)[^"]*"[^>]*)>([\s\S]*?)<\/\1\s*>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null && results.length < count) {
    const attrs = match[2];
    const inner = match[3];
    if (/result__a/.test(attrs)) {
      const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
      if (!hrefMatch) continue;
      const url = decodeDdgHref(hrefMatch[1] ?? hrefMatch[2] ?? '');
      if (!url) continue;
      const title = htmlToCleanText(inner, 300).replace(/\s+/g, ' ').trim() || url;
      results.push({ title, url });
    } else {
      const last = results[results.length - 1];
      if (!last) continue;
      const snippet = htmlToCleanText(inner, 500).replace(/\s+/g, ' ').trim();
      if (snippet) last.snippet = snippet;
    }
  }
  return results;
}

async function searchDuckDuckGo(
  query: string,
  count: number,
  opts: { fetchImpl: WebFetchLike; timeoutMs: number },
): Promise<{ summary: string; sources: WebSearchSource[] }> {
  const abort = makeAbort(opts.timeoutMs);
  try {
    const res = await opts.fetchImpl(`${DDG_SEARCH_URL}${encodeURIComponent(query)}`, {
      method: 'GET',
      headers: {
        accept: 'text/html,application/xhtml+xml',
        'user-agent': BROWSER_UA,
      },
      signal: abort.signal,
    });
    if (!res.ok) throw new Error(`DuckDuckGo HTTP ${res.status}`);
    const html = await res.text();
    const sources = parseDuckDuckGoHtml(html, count);
    if (sources.length === 0) throw new Error('DuckDuckGo returned no results');
    const summary = sources
      .map((s) => s.snippet || '')
      .filter(Boolean)
      .slice(0, 3)
      .join(' ');
    return { summary, sources };
  } finally {
    abort.clear();
  }
}

export async function runWebSearch(query: string, options: WebSearchOptions = {}): Promise<WebSearchResult> {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('Search query is required.');
  const count = clampNumber(options.count, DEFAULT_SEARCH_COUNT, 1, 10);
  const engine: WebSearchEngine = options.engine || 'auto';
  const fetchImpl: WebFetchLike = options.fetchImpl || (fetch as unknown as WebFetchLike);
  const timeoutMs = clampNumber(options.timeoutMs, 15000, 1000, 60000);
  const apiKey = String(options.googleApiKey ?? '').trim();
  let googleError: string | null = null;
  if (engine !== 'duckduckgo' && apiKey) {
    try {
      const { summary, sources } = await searchGoogle(q, {
        apiKey,
        model: options.googleModel,
        fetchImpl,
        timeoutMs,
      });
      return {
        engine: 'google',
        query: q,
        summary,
        sources,
        output: formatSearchOutput('google_search', q, summary, sources),
      };
    } catch (err) {
      googleError = toErrorMessage(err);
    }
  }
  try {
    const { summary, sources } = await searchDuckDuckGo(q, count, { fetchImpl, timeoutMs });
    return {
      engine: 'duckduckgo',
      query: q,
      summary,
      sources,
      output: formatSearchOutput('duckduckgo', q, summary, sources),
    };
  } catch (err) {
    const ddgError = toErrorMessage(err);
    throw new Error(
      googleError
        ? `Web search failed (google: ${googleError}; duckduckgo: ${ddgError})`
        : `Web search failed: ${ddgError}`,
    );
  }
}

async function readBodyCapped(res: Response, maxBytes: number): Promise<string> {
  const body = (res as unknown as { body?: ReadableStream<Uint8Array> | null }).body;
  if (body && typeof (body as ReadableStream<Uint8Array>).getReader === 'function') {
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const buf = Buffer.isBuffer(value)
        ? value
        : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (total + buf.length > maxBytes) {
        const remaining = Math.max(0, maxBytes - total);
        if (remaining > 0) chunks.push(buf.subarray(0, remaining));
        total += remaining;
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        break;
      }
      chunks.push(buf);
      total += buf.length;
    }
    return Buffer.concat(chunks, total).toString('utf8');
  }
  const text = typeof res.text === 'function' ? await res.text() : '';
  const buf = Buffer.from(String(text ?? ''), 'utf8');
  return (buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf).toString('utf8');
}

export async function runWebFetch(rawUrl: string, options: WebFetchOptions = {}): Promise<WebFetchResult> {
  const maxChars = clampNumber(options.maxChars, 12000, 100, 200000);
  const allowLocalhost = options.allowLocalhost === true;
  const fetchImpl: WebFetchLike = options.fetchImpl || (fetch as unknown as WebFetchLike);
  const timeoutMs = clampNumber(options.timeoutMs, MAX_FETCH_TIMEOUT_MS, 500, MAX_FETCH_TIMEOUT_MS);
  const urlOptions: SafeUrlOptions = {
    allowLocalhost,
    skipDnsCheck: options.skipDnsCheck,
    lookup: options.lookup,
  };
  let current = await assertSafeWebUrl(rawUrl, urlOptions);
  const abort = makeAbort(timeoutMs);
  try {
    for (let hop = 0; hop <= MAX_FETCH_REDIRECTS; hop++) {
      const res = await fetchImpl(current.href, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          accept: 'text/html,application/xhtml+xml,application/json,application/xml,text/plain;q=0.9,*/*;q=0.5',
          'user-agent': BROWSER_UA,
        },
        signal: abort.signal,
      });
      const status = Number((res as { status?: number }).status || 0);
      const location = headerValue(res, 'location');
      if (status >= 300 && status < 400 && location) {
        try {
          const cancel = (res as unknown as { body?: { cancel?: () => Promise<void> } }).body?.cancel;
          if (cancel) await cancel.call((res as unknown as { body: unknown }).body);
        } catch {
          /* ignore */
        }
        if (hop === MAX_FETCH_REDIRECTS) {
          throw new Error(`Too many redirects (max ${MAX_FETCH_REDIRECTS}).`);
        }
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw new Error(`Invalid redirect location: ${location}`);
        }
        current = await assertSafeWebUrl(next.href, urlOptions);
        continue;
      }
      if (status < 200 || status >= 300) {
        throw new Error(`HTTP ${status || 'error'} while fetching ${current.href}`);
      }
      const contentTypeRaw = headerValue(res, 'content-type');
      const mime = contentTypeRaw.split(';')[0].trim().toLowerCase();
      if (!isTextContentType(mime)) {
        throw new Error(`Unsupported content-type: ${mime || '(missing)'}`);
      }
      const raw = await readBodyCapped(res, MAX_FETCH_BYTES);
      const cleaned =
        options.raw === true
          ? capText(raw.trim(), maxChars)
          : mime === 'application/json' || mime.endsWith('+json')
            ? capText(raw.trim(), maxChars)
            : htmlToCleanText(raw, maxChars);
      const text = redactWebSecrets(cleaned);
      const output = wrapFence('url', current.href, text);
      return { url: current.href, contentType: mime, text, output };
    }
    throw new Error(`Too many redirects (max ${MAX_FETCH_REDIRECTS}).`);
  } finally {
    abort.clear();
  }
}

export function createLocalWebBridge(options: LocalWebBridgeOptions = {}): LocalWebBridge {
  const config = normalizeWebAccessConfig(
    { ...(options.config ?? {}), ...options },
    DEFAULT_WEB_ACCESS_CONFIG,
  );
  return {
    async search(query: string, count?: number): Promise<LocalWebBridgeResult> {
      if (!config.enabled) return { ok: false, output: 'Error: web search is disabled.' };
      try {
        const result = await runWebSearch(query, {
          count,
          engine: config.searchEngine,
          googleApiKey: options.googleApiKey,
          googleModel: options.googleModel,
          fetchImpl: options.fetchImpl,
          timeoutMs: options.timeoutMs,
          skipDnsCheck: options.skipDnsCheck,
        });
        return { ok: true, output: result.output };
      } catch (err) {
        return { ok: false, output: `Error: ${toErrorMessage(err)}` };
      }
    },
    async fetch(url: string, maxChars?: number, raw?: boolean): Promise<LocalWebBridgeResult> {
      if (!config.enabled) return { ok: false, output: 'Error: web fetch is disabled.' };
      try {
        const result = await runWebFetch(url, {
          maxChars,
          raw,
          allowLocalhost: config.allowLocalhost,
          fetchImpl: options.fetchImpl,
          timeoutMs: options.timeoutMs,
          skipDnsCheck: options.skipDnsCheck,
          lookup: options.lookup,
        });
        return { ok: true, output: result.output };
      } catch (err) {
        return { ok: false, output: `Error: ${toErrorMessage(err)}` };
      }
    },
  };
}
