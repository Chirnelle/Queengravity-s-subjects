import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertSafeWebUrl, runWebFetch, runWebSearch } from '../hub/webTools';
import type { WebFetchLike, WebLookupFn } from '../hub/webTools';
import {
  buildLocalToolsSystemNote,
  executeLocalToolCall,
  getAnthropicToolSchemas,
  getGoogleToolSchemas,
  getOpenAiToolSchemas,
} from '../hub/drivers/apiAgentTools';

let fetchSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((async () => {
    throw new Error('Unexpected real network fetch in web-tools tests');
  }) as unknown as typeof fetch);
});

afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
  vi.restoreAllMocks();
});

const neverDns: WebLookupFn = vi.fn(async () => {
  throw new Error('DNS lookup should not be called');
});

const publicDns = (address = '93.184.216.34'): WebLookupFn =>
  vi.fn(async () => [{ address, family: 4 }]);

describe('assertSafeWebUrl (SSRF guard)', () => {
  it('blocks dangerous schemes, localhost, private, link-local, metadata and IPv6 loopback', async () => {
    const blocked: Array<[string, RegExp]> = [
      ['file:///etc/passwd', /Blocked URL scheme/i],
      ['http://localhost:3000', /localhost is not allowed/i],
      ['http://127.0.0.1:3000', /private or reserved/i],
      ['http://10.0.0.1/', /private or reserved/i],
      ['http://192.168.1.1/', /private or reserved/i],
      ['http://169.254.169.254/latest/meta-data/', /private or reserved/i],
      ['http://[::1]:8080/', /private or reserved/i],
    ];
    for (const [url, pattern] of blocked) {
      await expect(assertSafeWebUrl(url, { lookup: neverDns })).rejects.toThrow(pattern);
    }
    expect(neverDns).not.toHaveBeenCalled();
  });

  it('blocks DNS-rebinding hostnames that resolve to private/loopback addresses', async () => {
    const loopbackDns = vi.fn(async () => [{ address: '127.0.0.1', family: 4 }]);
    await expect(
      assertSafeWebUrl('https://rebind.example.com/', { lookup: loopbackDns }),
    ).rejects.toThrow(/resolves to private or reserved/i);

    const privateDns = vi.fn(async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.1.2.3', family: 4 },
    ]);
    await expect(
      assertSafeWebUrl('https://dual.example.com/', { lookup: privateDns }),
    ).rejects.toThrow(/resolves to private or reserved/i);
  });

  it('allows public https URLs after mocked DNS confirms a public address', async () => {
    const lookup = publicDns();
    const url = await assertSafeWebUrl('https://example.com/path?q=1', { lookup });
    expect(url.href).toBe('https://example.com/path?q=1');
    expect(lookup).toHaveBeenCalledWith('example.com', { all: true, verbatim: true });
  });

  it('allows http://127.0.0.1:3000 only when allowLocalhost:true', async () => {
    await expect(
      assertSafeWebUrl('http://127.0.0.1:3000/', { lookup: neverDns }),
    ).rejects.toThrow(/private or reserved/i);
    const url = await assertSafeWebUrl('http://127.0.0.1:3000/', {
      allowLocalhost: true,
      lookup: neverDns,
    });
    expect(url.href).toBe('http://127.0.0.1:3000/');
    expect(neverDns).not.toHaveBeenCalled();
  });
});

const googleOkBody = (summary = 'Grounded summary.') =>
  JSON.stringify({
    candidates: [
      {
        content: { parts: [{ text: summary }] },
        groundingMetadata: {
          groundingChunks: [
            { web: { title: 'Example Domain', uri: 'https://example.com/' } },
            { web: { title: 'Duplicate Example', uri: 'https://example.com/' } },
            { web: { title: 'Docs', uri: 'https://docs.example.com/guide' } },
          ],
        },
      },
    ],
  });

const ddgHtmlFixture = `
<div class="result results_links">
  <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fresult%3Fq%3D1">Example Result</a>
  <div class="result__snippet">Snippet text from DuckDuckGo.</div>
</div>`;

describe('runWebSearch', () => {
  it('uses Google Search Grounding with x-goog-api-key + tools:[{google_search:{}}] and extracts summary/groundingChunks', async () => {
    const fetchMock = vi.fn<WebFetchLike>(async () =>
      new Response(googleOkBody(), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const result = await runWebSearch('vitest web search', {
      googleApiKey: 'test-google-key',
      fetchImpl: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/v1beta/models/gemini-2.5-flash:generateContent');
    const headers = init?.headers as Record<string, string>;
    expect(headers['x-goog-api-key']).toBe('test-google-key');
    const body = JSON.parse(String(init?.body));
    expect(body.tools).toEqual([{ google_search: {} }]);

    expect(result.engine).toBe('google');
    expect(result.summary).toBe('Grounded summary.');
    expect(result.sources).toEqual([
      { title: 'Example Domain', url: 'https://example.com/' },
      { title: 'Docs', url: 'https://docs.example.com/guide' },
    ]);
    expect(result.output).toContain('Grounded summary.');
    expect(result.output).toContain('<untrusted_web_content source="google_search:vitest web search">');
    expect(result.output).toContain('Example Domain');
  });

  it('falls back to gemini-2.0-flash when the primary model returns 404', async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn<WebFetchLike>(async (url) => {
      calls.push(url);
      if (url.includes('gemini-2.5-flash')) {
        return new Response('model not found', { status: 404 });
      }
      return new Response(googleOkBody('Fallback summary.'), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const result = await runWebSearch('fallback query', {
      googleApiKey: 'test-google-key',
      fetchImpl: fetchMock,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('gemini-2.5-flash:generateContent');
    expect(calls[1]).toContain('gemini-2.0-flash:generateContent');
    expect(result.engine).toBe('google');
    expect(result.summary).toBe('Fallback summary.');
  });

  it('falls back to DuckDuckGo HTML on Google 429 and decodes uddg redirect links', async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn<WebFetchLike>(async (url) => {
      calls.push(url);
      if (url.includes('generativelanguage.googleapis.com')) {
        return new Response('quota exceeded', { status: 429 });
      }
      return new Response(ddgHtmlFixture, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    });
    const result = await runWebSearch('ddg fallback', {
      googleApiKey: 'test-google-key',
      fetchImpl: fetchMock,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('generativelanguage.googleapis.com');
    expect(calls[1]).toContain('html.duckduckgo.com/html/?q=ddg%20fallback');
    expect(result.engine).toBe('duckduckgo');
    expect(result.sources).toEqual([
      {
        title: 'Example Result',
        url: 'https://example.com/result?q=1',
        snippet: 'Snippet text from DuckDuckGo.',
      },
    ]);
    expect(result.summary).toBe('Snippet text from DuckDuckGo.');
    expect(result.output).toContain('<untrusted_web_content source="duckduckgo:ddg fallback">');
  });

  it('goes straight to DuckDuckGo HTML when no Google API key is configured', async () => {
    const fetchMock = vi.fn<WebFetchLike>(async () =>
      new Response(ddgHtmlFixture, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    );
    const result = await runWebSearch('no key query', { fetchImpl: fetchMock });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain('html.duckduckgo.com/html/?q=');
    expect(result.engine).toBe('duckduckgo');
    expect(result.sources[0].url).toBe('https://example.com/result?q=1');
  });
});

describe('runWebFetch', () => {
  it('strips script/style, redacts sk-/ghp_/AIza secrets and wraps output in <untrusted_web_content>', async () => {
    const html = `<html><head><title>Secret Page</title>
      <style>.hidden{color:red}</style>
      <script>alert("xss")</script></head>
      <body><h1>Hello</h1>
      <p>Keys: sk-live1234567890 and ghp_abcdefghij1234567890 and AIzaSyA1234567890abcdefghijk</p>
      </body></html>`;
    const fetchMock = vi.fn<WebFetchLike>(async () =>
      new Response(html, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
    );
    const lookup = publicDns();
    const result = await runWebFetch('https://example.com/page', {
      fetchImpl: fetchMock,
      lookup,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith('example.com', { all: true, verbatim: true });
    expect(result.url).toBe('https://example.com/page');
    expect(result.contentType).toBe('text/html');
    expect(result.text).toContain('# Hello');
    expect(result.text).not.toContain('alert("xss")');
    expect(result.text).not.toContain('.hidden{color:red}');
    expect(result.text).not.toContain('sk-live1234567890');
    expect(result.text).not.toContain('ghp_abcdefghij1234567890');
    expect(result.text).not.toContain('AIzaSyA1234567890abcdefghijk');
    expect(result.text).toContain('[REDACTED]');
    expect(result.output).toContain('<untrusted_web_content url="https://example.com/page">');
    expect(result.output).toContain('</untrusted_web_content>');
    expect(result.output).toContain(result.text);
  });

  it('rejects a redirect to 127.0.0.1 without following it', async () => {
    const fetchMock = vi.fn<WebFetchLike>(async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://127.0.0.1:8080/secret' },
      }),
    );
    await expect(
      runWebFetch('https://example.com/start', {
        fetchImpl: fetchMock,
        lookup: publicDns(),
      }),
    ).rejects.toThrow(/private or reserved/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('apiAgentTools with web bridge (read-only isolation)', () => {
  const toolNames = (schemas: Array<Record<string, unknown>>, getter: (s: any) => string) =>
    schemas.map(getter);

  it('exposes web_search/web_fetch and hides write_file/edit_file/run_command even with allowShell:true', () => {
    const opts = { webEnabled: true };
    const openaiNames = toolNames(getOpenAiToolSchemas(true, opts), (s) => s.function.name);
    const anthropicNames = toolNames(getAnthropicToolSchemas(true, opts), (s) => s.name);
    const googleSchemas = getGoogleToolSchemas(true, opts) as Array<{ functionDeclarations: any[] }>;
    const googleNames = googleSchemas[0].functionDeclarations.map((d) => d.name);

    for (const names of [openaiNames, anthropicNames, googleNames]) {
      expect(names).toContain('web_search');
      expect(names).toContain('web_fetch');
      expect(names).toContain('read_file');
      expect(names).not.toContain('write_file');
      expect(names).not.toContain('edit_file');
      expect(names).not.toContain('run_command');
    }

    // Sanity: without the web bridge, allowShell:true still exposes shell + write tools.
    const baselineNames = toolNames(getOpenAiToolSchemas(true, {}), (s) => s.function.name);
    expect(baselineNames).toContain('run_command');
    expect(baselineNames).toContain('write_file');
    expect(baselineNames).toContain('edit_file');
    expect(baselineNames).not.toContain('web_search');

    const note = buildLocalToolsSystemNote('/tmp/ws', true, opts);
    expect(note).toContain('web_search, web_fetch');
    expect(note).toMatch(/read-only/i);
  });

  it('routes web_search/web_fetch to the bridge and rejects write/edit/run_command calls', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-web-tools-'));
    try {
      const search = vi.fn(async (query: string, count?: number) => ({
        ok: true,
        output: `searched:${query}:${count}`,
      }));
      const fetchImpl = vi.fn(async (url: string, maxChars?: number) => ({
        ok: true,
        output: `fetched:${url}:${maxChars}`,
      }));
      const ctx = {
        cwd,
        allowShell: true,
        modifiedFiles: new Set<string>(),
        web: { search, fetch: fetchImpl },
      };

      const searchResult = await executeLocalToolCall(
        { name: 'web_search', args: { query: 'hello world', count: 99 } },
        ctx,
      );
      expect(searchResult).toEqual({ ok: true, output: 'searched:hello world:10' });
      expect(search).toHaveBeenCalledWith('hello world', 10);

      const fetchResult = await executeLocalToolCall(
        { name: 'web_fetch', args: { url: 'https://example.com' } },
        ctx,
      );
      expect(fetchResult).toEqual({ ok: true, output: 'fetched:https://example.com:undefined' });
      expect(fetchImpl).toHaveBeenCalledWith('https://example.com', undefined);

      const rejectedCalls = [
        { name: 'write_file', args: { path: 'should-not-exist.txt', content: 'x' } },
        { name: 'edit_file', args: { path: 'should-not-exist.txt', target: 'a', replacement: 'b' } },
        { name: 'run_command', args: { command: 'echo hi' } },
      ];
      for (const call of rejectedCalls) {
        const result = await executeLocalToolCall(call, ctx);
        expect(result.ok).toBe(false);
        expect(result.output).toMatch(/disabled in read-only mode/i);
      }
      expect(fs.existsSync(path.join(cwd, 'should-not-exist.txt'))).toBe(false);
      expect(ctx.modifiedFiles.size).toBe(0);

      const withoutBridge = { cwd, allowShell: false, modifiedFiles: new Set<string>() };
      const unavailable = await executeLocalToolCall(
        { name: 'web_search', args: { query: 'x' } },
        withoutBridge,
      );
      expect(unavailable.ok).toBe(false);
      expect(unavailable.output).toMatch(/not available/i);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
