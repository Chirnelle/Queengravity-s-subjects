"use strict";
/**
 * Online brand icon resolver (Contract UI v1 §1.4, upgraded per Contract UI v2 §3).
 *
 * Fetches provider icons from trusted HTTPS sources in the Electron main
 * process and caches them as `data:` URLs in memory. No image files are ever
 * written to disk. All network access is HTTPS-only, size-capped, MIME-checked
 * and SSRF-guarded; SVG payloads are sanitized and theme-normalized before
 * being returned.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.APPICONS_AI_BASE = exports.OVERVIEW_ICON_SLUG = exports.WORKBUDDY_ICON_SLUGS = exports.PROVIDER_LOGIN_URLS = exports.WORKBUDDY_LOGIN_URLS = exports.PRESET_DOCK_PROVIDER_IDS = void 0;
exports.getWorkbuddyLoginUrl = getWorkbuddyLoginUrl;
exports.getProviderLoginUrl = getProviderLoginUrl;
exports.resolveAppIconsAiPageUrl = resolveAppIconsAiPageUrl;
exports.extractAppIconsImageUrl = extractAppIconsImageUrl;
exports.resolvePresetIconUrls = resolvePresetIconUrls;
exports.isSafePublicHost = isSafePublicHost;
exports.sanitizeSvg = sanitizeSvg;
exports.createIconResolver = createIconResolver;
const types_1 = require("./types");
exports.PRESET_DOCK_PROVIDER_IDS = [
    'deepseek',
    'google_gemini',
    'openai',
    'anthropic',
    'openrouter_free',
    'openrouter',
    'zhipu',
    'dashscope',
    'minimax',
    'workbuddy-cn',
    'workbuddy-intl',
    'workbuddy',
    'ollama',
];
/** Strict HTTPS allowlist of official login/API-key URLs per provider. */
/** Contract UI v3.10 §1 — WorkBuddy official login URLs by CLI environment. */
exports.WORKBUDDY_LOGIN_URLS = {
    cn: 'https://www.codebuddy.cn/',
    intl: 'https://www.codebuddy.ai/',
    cloudhosted: 'https://www.codebuddy.cn/',
    selfhosted: 'https://www.codebuddy.cn/',
    iOA: 'https://www.codebuddy.cn/',
};
function getWorkbuddyLoginUrl(edition) {
    return exports.WORKBUDDY_LOGIN_URLS[(0, types_1.normalizeWorkbuddyEdition)(edition)];
}
exports.PROVIDER_LOGIN_URLS = {
    deepseek: 'https://platform.deepseek.com/',
    workbuddy: exports.WORKBUDDY_LOGIN_URLS.cn,
    'workbuddy-cn': exports.WORKBUDDY_LOGIN_URLS.cn,
    'workbuddy-intl': exports.WORKBUDDY_LOGIN_URLS.intl,
    'wb-cn': exports.WORKBUDDY_LOGIN_URLS.cn,
    'wb-intl': exports.WORKBUDDY_LOGIN_URLS.intl,
    'trae-cn': 'https://www.trae.cn',
    'trae-global': 'https://www.trae.ai',
    'qoder-cn': 'https://qoder.com.cn',
    'qoder-global': 'https://qoder.com',
    openrouter: 'https://openrouter.ai/settings/keys',
    openrouter_free: 'https://openrouter.ai/settings/keys',
    google_gemini: 'https://aistudio.google.com/apikey',
    'google-ai-studio': 'https://aistudio.google.com/apikey',
    google_ai_studio: 'https://aistudio.google.com/apikey',
    aistudio: 'https://aistudio.google.com/apikey',
    nvidia_nim: 'https://build.nvidia.com/explore/discover',
    cloudflare_workers_ai: 'https://dash.cloudflare.com/?to=/:account/ai/workers-ai',
    groq_free: 'https://console.groq.com/keys',
    zai_anthropic: 'https://z.ai/manage-apikey/apikey-list',
    modelscope_free: 'https://modelscope.cn/my/myaccesstoken',
    kilo_gateway: 'https://app.kilo.ai/',
    vercel_ai_gateway: 'https://vercel.com/ai-gateway',
    meganova_free: 'https://studio.meganova.ai/',
    ovh_ai_endpoints: 'https://endpoints.ai.cloud.ovh.net/',
    cerebras_free: 'https://cloud.cerebras.ai/',
    sambanova_free: 'https://cloud.sambanova.ai/apis',
    github_models: 'https://github.com/settings/tokens',
    huggingface_router: 'https://huggingface.co/settings/tokens',
    mistral_free: 'https://console.mistral.ai/api-keys/',
    siliconflow_free: 'https://cloud.siliconflow.cn/account/ak',
    opencode_go: 'https://opencode.ai/',
    freeai_free: 'https://www.freeai.com/',
    freeai: 'https://www.freeai.com/',
    opencode: 'https://opencode.ai/',
    openai: 'https://platform.openai.com/api-keys',
    anthropic: 'https://console.anthropic.com/settings/keys',
    zhipu: 'https://open.bigmodel.cn/',
    dashscope: 'https://dashscope.console.aliyun.com/',
    minimax: 'https://platform.minimaxi.com/',
    ollama: 'https://ollama.com/',
};
/** Returns the official HTTPS login/console URL for `providerId`, or undefined. */
function getProviderLoginUrl(providerId, edition) {
    if (!providerId || typeof providerId !== 'string')
        return undefined;
    const id = providerId.trim().toLowerCase();
    if (id === 'workbuddy-cn' || id === 'wb-cn' || id === 'cn') {
        return exports.WORKBUDDY_LOGIN_URLS.cn;
    }
    if (id === 'workbuddy-intl' || id === 'wb-intl' || id === 'intl') {
        return exports.WORKBUDDY_LOGIN_URLS.intl;
    }
    if (id === 'workbuddy' || id === 'workbuddy_cli' || id === 'workbuddy:active') {
        return getWorkbuddyLoginUrl(edition);
    }
    const url = exports.PROVIDER_LOGIN_URLS[id];
    if (!url || !url.startsWith('https://'))
        return undefined;
    return url;
}
/** Ordered LobeHub slugs for WorkBuddy before falling back to Tencent Cloud. */
exports.WORKBUDDY_ICON_SLUGS = [
    'workbuddy-color',
    'work-buddy-color',
    'tencentcloud-color',
];
/** LobeHub colored slug for Subject Harness / Overview icon. */
exports.OVERVIEW_ICON_SLUG = 'antigravity-color';
const PRESET_ICON_SLUGS = {
    deepseek: 'deepseek-color',
    google_gemini: 'gemini-color',
    gemini: 'gemini-color',
    openai: 'openai',
    anthropic: 'claude-color',
    claude: 'claude-color',
    openrouter_free: 'openrouter',
    openrouter: 'openrouter',
    zhipu: 'zhipu-color',
    glm: 'zhipu-color',
    dashscope: 'qwen-color',
    qwen: 'qwen-color',
    minimax: 'minimax-color',
    ollama: 'ollama',
    lmstudio: 'lmstudio',
    vllm: 'vllm-color',
    workbuddy: 'workbuddy-color',
    'workbuddy-cn': 'workbuddy-color',
    'workbuddy-intl': 'workbuddy-color',
    'wb-cn': 'workbuddy-color',
    'wb-intl': 'workbuddy-color',
    tencentcloud: 'tencentcloud-color',
    kimi: 'kimi-color',
    doubao: 'doubao-color',
    groq: 'groq',
    mistral: 'mistral-color',
    grok: 'grok',
    siliconcloud: 'siliconcloud-color',
    together: 'together-color',
    fireworks: 'fireworks-color',
    perplexity: 'perplexity-color',
    azure: 'azure-color',
    bedrock: 'bedrock-color',
    vertexai: 'vertexai-color',
    cohere: 'cohere-color',
    huggingface: 'huggingface-color',
};
const OVERVIEW_ALIASES = new Set(['overview', 'antigravity', 'agy_official']);
const ALLOWED_CONTENT_TYPES = new Set([
    'image/svg+xml',
    'image/png',
    'image/x-icon',
    'image/vnd.microsoft.icon',
    'image/webp',
]);
const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_MAX_BYTES = 65536;
const DEFAULT_SUCCESS_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_FAIL_TTL_MS = 5 * 60 * 1000;
const DARK_FILL = '#f4f4f5';
const LIGHT_FILL = '#18181b';
/** REQ-031 — Trusted AI icon directory (`https://appicons.co/ai-icons`). */
exports.APPICONS_AI_BASE = 'https://appicons.co/ai-icons';
const APPICONS_AI_SLUGS = {
    qoder: 'qoder',
    'qoder-cn': 'qoder',
    'qoder-global': 'qoder',
    'qoder-intl': 'qoder',
    trae: 'trae',
    'trae-cn': 'trae',
    'trae-global': 'trae',
    'trae-intl': 'trae',
    deepseek: 'deepseek',
    groq: 'groq',
    groq_free: 'groq',
    openrouter: 'openrouter',
    openrouter_free: 'openrouter',
    anthropic: 'claude',
    openai: 'openai',
    google_gemini: 'aistudio',
    'google-ai-studio': 'aistudio',
    google_ai_studio: 'aistudio',
    aistudio: 'aistudio',
    ollama: 'ollama',
    mistral: 'mistral',
    mistral_free: 'mistral',
    cerebras_free: 'cerebras',
    huggingface_router: 'huggingface',
    nvidia_nim: 'nvidia',
};
function resolveAppIconsAiPageUrl(providerId) {
    if (!providerId || typeof providerId !== 'string')
        return null;
    const key = providerId.trim().toLowerCase();
    const mapped = APPICONS_AI_SLUGS[key];
    const slug = mapped ?? key.replace(/[-_](?:cn|global|intl|free)$/i, '').replace(/[^a-z0-9-]/g, '');
    if (!slug)
        return null;
    return `${exports.APPICONS_AI_BASE}/${encodeURIComponent(slug)}`;
}
function extractAppIconsImageUrl(html, pageUrl) {
    if (!html || typeof html !== 'string')
        return null;
    const patterns = [
        /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
        /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
        /<img[^>]+src=["']([^"']+\.(?:svg|png|webp)(?:\?[^"']*)?)["']/i,
        /<link[^>]+rel=["'][^"']*icon[^"']*["'][^>]+href=["']([^"']+)["']/i,
    ];
    for (const re of patterns) {
        const m = re.exec(html);
        if (!m?.[1])
            continue;
        try {
            const resolved = new URL(m[1], pageUrl);
            if (resolved.protocol === 'https:' && isSafePublicHost(resolved.hostname)) {
                return resolved.toString();
            }
        }
        catch {
            /* ignore invalid URL */
        }
    }
    return null;
}
/** Returns the ordered list of trusted CDN mirror URLs for a preset icon slug. */
function resolvePresetIconUrls(slug) {
    return [
        `https://registry.npmmirror.com/@lobehub/icons-static-svg/latest/files/icons/${slug}.svg`,
        `https://unpkg.com/@lobehub/icons-static-svg@latest/icons/${slug}.svg`,
        `https://cdn.jsdelivr.net/npm/@lobehub/icons-static-svg@latest/icons/${slug}.svg`,
        `https://raw.githubusercontent.com/lobehub/lobe-icons/refs/heads/master/packages/static-svg/icons/${slug}.svg`,
    ];
}
function overviewFallbackIconUrls() {
    return [
        'https://antigravity.google/favicon.ico',
        'https://www.google.com/s2/favicons?domain=antigravity.google&sz=128',
        ...resolvePresetIconUrls('google-color'),
    ];
}
function isPrivateIpv4(host) {
    const parts = host.split('.');
    if (parts.length !== 4)
        return false;
    const nums = parts.map((p) => Number(p));
    if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
        return false;
    const [a, b] = nums;
    if (a === 10)
        return true;
    if (a === 127)
        return true;
    if (a === 0)
        return true;
    if (a === 169 && b === 254)
        return true;
    if (a === 172 && b >= 16 && b <= 31)
        return true;
    if (a === 192 && b === 168)
        return true;
    if (a === 100 && b >= 64 && b <= 127)
        return true;
    if (a >= 224)
        return true;
    return false;
}
function isPrivateIpv6(host) {
    const h = host.replace(/^\[|\]$/g, '').toLowerCase();
    if (h === '::1' || h === '::')
        return true;
    if (h.startsWith('fc') || h.startsWith('fd'))
        return true; // unique local
    if (h.startsWith('fe80'))
        return true; // link-local
    if (h.startsWith('::ffff:')) {
        const mapped = h.slice('::ffff:'.length);
        return isPrivateIpv4(mapped);
    }
    return false;
}
/**
 * SSRF guard: accepts only public, non-loopback, non-private hostnames.
 * Rejects IP literals (v4/v6), localhost-style names and non-public suffixes.
 */
function isSafePublicHost(host) {
    if (!host || typeof host !== 'string')
        return false;
    const h = host.trim().toLowerCase().replace(/\.$/, '');
    if (!h)
        return false;
    if (h === 'localhost' || h.endsWith('.localhost'))
        return false;
    if (h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan'))
        return false;
    if (h.endsWith('.home.arpa'))
        return false;
    // IPv6 literal (bracketed or containing colons)
    if (h.includes(':'))
        return !isPrivateIpv6(h);
    // IPv4 literal
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h))
        return !isPrivateIpv4(h);
    // Bare hostname must contain a dot and a valid TLD-ish label
    if (!h.includes('.'))
        return false;
    if (!/^[a-z0-9.-]+$/.test(h))
        return false;
    const labels = h.split('.');
    if (labels.some((l) => !l || l.length > 63))
        return false;
    const tld = labels[labels.length - 1];
    if (!/^[a-z]{2,}$/.test(tld))
        return false;
    return true;
}
const DARK_MONO_RE = /#(?:000|000000|111)\b|rgb\(\s*0\s*,\s*0\s*,\s*0\s*\)/gi;
const WHITE_MONO_RE = /#(?:fff|ffffff)\b|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\)/gi;
const MASK_BLOCK_RE = /<mask\b[\s\S]*?<\/mask\s*>/gi;
const GRAYSCALE_OR_KEYWORD_COLORS = new Set([
    'none',
    'transparent',
    'currentcolor',
    'inherit',
    'black',
    'white',
    'gray',
    'grey',
    'silver',
    'darkgray',
    'darkgrey',
    'dimgray',
    'dimgrey',
    'lightgray',
    'lightgrey',
    'gainsboro',
    'whitesmoke',
]);
function isGrayscaleHex(hex) {
    const h = hex.toLowerCase();
    if (h.length === 3 || h.length === 4) {
        return h[0] === h[1] && h[1] === h[2];
    }
    if (h.length === 6 || h.length === 8) {
        return h.slice(0, 2) === h.slice(2, 4) && h.slice(2, 4) === h.slice(4, 6);
    }
    return true;
}
/**
 * Returns true if the SVG contains gradients or non-grayscale colors outside `<mask>` blocks.
 */
function isMultiColorSvg(svg) {
    const stripped = svg.replace(MASK_BLOCK_RE, '');
    if (/<(?:linearGradient|radialGradient)\b/i.test(stripped)) {
        return true;
    }
    const hexColorRe = /(?:fill|stroke|stop-color|color)\s*(?:=\s*["']\s*|:\s*)#([0-9a-f]{3,8})\b/gi;
    let match;
    while ((match = hexColorRe.exec(stripped)) !== null) {
        if (!isGrayscaleHex(match[1]))
            return true;
    }
    const rgbColorRe = /\brgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*[\d.]+)?\s*\)/gi;
    while ((match = rgbColorRe.exec(stripped)) !== null) {
        const r = Number(match[1]);
        const g = Number(match[2]);
        const b = Number(match[3]);
        if (r !== g || g !== b)
            return true;
    }
    const hslColorRe = /\bhsla?\(\s*[\d.]+\s*,\s*([\d.]+)%\s*,/gi;
    while ((match = hslColorRe.exec(stripped)) !== null) {
        if (Number(match[1]) > 0)
            return true;
    }
    const namedColorRe = /(?:^|[\s;"'])(?:fill|stroke|stop-color)\s*(?:=\s*["']\s*|:\s*)([a-z]+)(?!\s*\()/gi;
    while ((match = namedColorRe.exec(stripped)) !== null) {
        if (!GRAYSCALE_OR_KEYWORD_COLORS.has(match[1].toLowerCase()))
            return true;
    }
    return false;
}
function replaceOutsideMasks(svg, re, replacement) {
    const parts = [];
    let lastIndex = 0;
    MASK_BLOCK_RE.lastIndex = 0;
    let match;
    while ((match = MASK_BLOCK_RE.exec(svg)) !== null) {
        parts.push(svg.slice(lastIndex, match.index).replace(re, replacement));
        parts.push(match[0]);
        lastIndex = match.index + match[0].length;
    }
    parts.push(svg.slice(lastIndex).replace(re, replacement));
    return parts.join('');
}
/**
 * Strips dangerous constructs from SVG markup and applies theme-aware contrast
 * normalization. Security stripping: `<script>`, `<foreignObject>`, `on*=`
 * event handlers, `javascript:` URIs and external `href`/`xlink:href`.
 */
function sanitizeSvg(svg, theme = 'light') {
    if (typeof svg !== 'string')
        return '';
    let out = svg;
    // Remove script / foreignObject blocks (including nested content).
    out = out.replace(/<script\b[\s\S]*?<\/script\s*>/gi, '');
    out = out.replace(/<script\b[^>]*\/>/gi, '');
    out = out.replace(/<foreignObject\b[\s\S]*?<\/foreignObject\s*>/gi, '');
    out = out.replace(/<foreignObject\b[^>]*\/>/gi, '');
    // Remove inline event handler attributes (on*=...).
    out = out.replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, '');
    out = out.replace(/\son[a-z]+\s*=\s*'[^']*'/gi, '');
    out = out.replace(/\son[a-z]+\s*=\s*[^\s>]+/gi, '');
    // Neutralize javascript: URIs anywhere in the markup.
    out = out.replace(/javascript\s*:/gi, 'about:blank:');
    // Strip external href / xlink:href (keep fragment-only references).
    out = out.replace(/\s(?:xlink:)?href\s*=\s*"([^"]*)"/gi, (match, value) => value.trim().startsWith('#') ? match : '');
    out = out.replace(/\s(?:xlink:)?href\s*=\s*'([^']*)'/gi, (match, value) => value.trim().startsWith('#') ? match : '');
    // Theme-aware contrast normalization.
    const target = theme === 'dark' ? DARK_FILL : LIGHT_FILL;
    out = out.replace(/currentColor/gi, target);
    if (!isMultiColorSvg(out)) {
        if (theme === 'dark')
            out = replaceOutsideMasks(out, DARK_MONO_RE, DARK_FILL);
        else
            out = replaceOutsideMasks(out, WHITE_MONO_RE, LIGHT_FILL);
    }
    // Normalize root <svg> dimensions to fill its slot, preserving viewBox.
    out = out.replace(/<svg\b([^>]*)>/i, (_match, attrs) => {
        const cleaned = attrs
            .replace(/\swidth\s*=\s*"[^"]*"/gi, '')
            .replace(/\swidth\s*=\s*'[^']*'/gi, '')
            .replace(/\sheight\s*=\s*"[^"]*"/gi, '')
            .replace(/\sheight\s*=\s*'[^']*'/gi, '');
        return `<svg${cleaned} width="100%" height="100%">`;
    });
    return out;
}
function contentTypeBase(header) {
    if (!header)
        return '';
    return header.split(';')[0].trim().toLowerCase();
}
function toDataUrl(contentType, bytes) {
    const base64 = Buffer.from(bytes).toString('base64');
    return `data:${contentType};base64,${base64}`;
}
function extractHostname(endpoint) {
    try {
        const url = new URL(endpoint);
        if (url.protocol !== 'https:')
            return null;
        return url.hostname || null;
    }
    catch {
        return null;
    }
}
function createIconResolver(options = {}) {
    const fetchFn = options.fetchFn ?? (typeof fetch === 'function' ? fetch : undefined);
    const getAppIcon = options.getAppIcon;
    const now = options.now ?? (() => Date.now());
    const successTtlMs = options.successTtlMs ?? DEFAULT_SUCCESS_TTL_MS;
    const failTtlMs = options.failTtlMs ?? DEFAULT_FAIL_TTL_MS;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const cache = new Map();
    const inFlight = new Map();
    function cacheKey(providerId, endpoint, theme) {
        return `${providerId}::${endpoint ?? ''}::${theme}`;
    }
    async function fetchOne(url, theme) {
        if (!fetchFn)
            return null;
        let parsed;
        try {
            parsed = new URL(url);
        }
        catch {
            return null;
        }
        if (parsed.protocol !== 'https:')
            return null;
        if (!isSafePublicHost(parsed.hostname))
            return null;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetchFn(url, {
                signal: controller.signal,
                redirect: 'follow',
                headers: { accept: 'image/svg+xml,image/png,image/webp,image/x-icon,image/*' },
            });
            if (!res || !res.ok)
                return null;
            const contentType = contentTypeBase(res.headers.get('content-type'));
            if (!ALLOWED_CONTENT_TYPES.has(contentType))
                return null;
            const lengthHeader = res.headers.get('content-length');
            if (lengthHeader) {
                const declared = Number(lengthHeader);
                if (Number.isFinite(declared) && declared > maxBytes)
                    return null;
            }
            const buffer = new Uint8Array(await res.arrayBuffer());
            if (buffer.byteLength === 0 || buffer.byteLength > maxBytes)
                return null;
            if (contentType === 'image/svg+xml') {
                const text = Buffer.from(buffer).toString('utf8');
                const clean = sanitizeSvg(text, theme);
                if (!clean.trim())
                    return null;
                return toDataUrl(contentType, Buffer.from(clean, 'utf8'));
            }
            return toDataUrl(contentType, buffer);
        }
        catch {
            return null;
        }
        finally {
            clearTimeout(timer);
        }
    }
    async function fetchFirst(urls, theme) {
        for (const url of urls) {
            const result = await fetchOne(url, theme);
            if (result)
                return result;
        }
        return null;
    }
    async function resolveOverview(theme) {
        // Contract UI v3.2 §2: prioritize LobeHub colored `antigravity-color`
        // before falling back to the local app icon / favicon mirrors.
        const lobeIcon = await fetchFirst(resolvePresetIconUrls(exports.OVERVIEW_ICON_SLUG), theme);
        if (lobeIcon)
            return lobeIcon;
        if (getAppIcon) {
            try {
                const appIcon = await getAppIcon();
                if (appIcon && typeof appIcon === 'string' && appIcon.startsWith('data:'))
                    return appIcon;
            }
            catch {
                // fall through to favicon mirrors
            }
        }
        return fetchFirst(overviewFallbackIconUrls(), theme);
    }
    async function fetchJsonWithTimeout(url) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetchFn(url, {
                method: 'GET',
                headers: { Accept: 'application/json' },
                signal: controller.signal,
            });
            if (!res.ok)
                return null;
            const data = (await res.json());
            return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
        }
        catch {
            return null;
        }
        finally {
            clearTimeout(timer);
        }
    }
    async function resolveFromAppIconsAi(providerId, theme) {
        if (!providerId || typeof providerId !== 'string')
            return null;
        const key = providerId.trim().toLowerCase();
        const mapped = APPICONS_AI_SLUGS[key];
        const queryText = key.replace(/[-_](?:cn|global|intl|free)$/i, '').replace(/[-_]+/g, ' ').trim();
        let slug = mapped || '';
        try {
            // 1. Official AppIcons.co API: search_ai_icons -> get_ai_icon -> verified asset_url
            if (!slug && queryText) {
                const searchUrl = `https://appicons.co/api/ai-icons?query=${encodeURIComponent(queryText)}&limit=5`;
                const searchJson = await fetchJsonWithTimeout(searchUrl);
                const results = Array.isArray(searchJson?.results) ? searchJson.results : [];
                if (results[0] && typeof results[0].slug === 'string' && results[0].slug.trim()) {
                    slug = results[0].slug.trim();
                }
            }
            if (slug) {
                const getAssetUrl = async (variant, format) => {
                    const detailUrl = `https://appicons.co/api/ai-icons/${encodeURIComponent(slug)}?variant=${encodeURIComponent(variant)}&format=${encodeURIComponent(format)}&theme=${encodeURIComponent(theme)}`;
                    const detail = await fetchJsonWithTimeout(detailUrl);
                    const assetUrl = typeof detail?.asset_url === 'string' && detail.asset_url.startsWith('https://') ? detail.asset_url : null;
                    const variants = Array.isArray(detail?.available_variants)
                        ? detail.available_variants
                        : [];
                    return { assetUrl, variants };
                };
                const first = await getAssetUrl('color', 'svg');
                let assetUrl = first.assetUrl;
                if (!assetUrl && first.variants.length > 0) {
                    const variantOrder = ['color', 'mono', 'avatar', 'text'];
                    const formatOrder = ['svg', 'png', 'webp'];
                    const chosenVariant = variantOrder.map((id) => first.variants.find((v) => v.id === id)).find(Boolean) ?? first.variants[0];
                    const availFormats = Array.isArray(chosenVariant?.formats) ? chosenVariant.formats : [];
                    const chosenFormat = formatOrder.find((f) => availFormats.includes(f)) ?? availFormats[0] ?? 'svg';
                    if (chosenVariant?.id) {
                        const retry = await getAssetUrl(chosenVariant.id, chosenFormat);
                        assetUrl = retry.assetUrl;
                    }
                }
                if (assetUrl) {
                    const resolved = new URL(assetUrl);
                    if (resolved.protocol === 'https:' && isSafePublicHost(resolved.hostname)) {
                        const dataUrl = await fetchOne(assetUrl, theme);
                        if (dataUrl)
                            return dataUrl;
                    }
                }
            }
            // 2. Legacy HTML fallback (for offline/mocked tests)
            const pageUrl = resolveAppIconsAiPageUrl(providerId);
            if (!pageUrl)
                return null;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            let html = '';
            try {
                const res = await fetchFn(pageUrl, {
                    method: 'GET',
                    headers: { Accept: 'text/html,application/xhtml+xml' },
                    signal: controller.signal,
                });
                if (!res.ok)
                    return null;
                html = (await res.text()).slice(0, 128000);
            }
            finally {
                clearTimeout(timer);
            }
            const imgUrl = extractAppIconsImageUrl(html, pageUrl);
            if (!imgUrl)
                return null;
            return fetchOne(imgUrl, theme);
        }
        catch {
            return null;
        }
    }
    async function resolvePreset(providerId, theme) {
        const isWorkbuddyId = providerId === 'workbuddy' ||
            providerId === 'workbuddy_cli' ||
            providerId === 'workbuddy-cn' ||
            providerId === 'workbuddy-intl' ||
            providerId === 'wb-cn' ||
            providerId === 'wb-intl' ||
            providerId.startsWith('workbuddy') ||
            providerId.startsWith('wb-cn') ||
            providerId.startsWith('wb-intl');
        if (isWorkbuddyId) {
            return fetchFirst(exports.WORKBUDDY_ICON_SLUGS.flatMap((slug) => resolvePresetIconUrls(slug)), theme);
        }
        const slug = PRESET_ICON_SLUGS[providerId];
        if (slug) {
            const lobe = await fetchFirst(resolvePresetIconUrls(slug), theme);
            if (lobe)
                return lobe;
        }
        return resolveFromAppIconsAi(providerId, theme);
    }
    async function resolveCustom(endpoint, theme) {
        const host = extractHostname(endpoint);
        if (!host || !isSafePublicHost(host))
            return null;
        const urls = [
            `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=64`,
            `https://${host}/favicon.ico`,
        ];
        return fetchFirst(urls, theme);
    }
    async function doResolve(providerId, endpoint, theme) {
        if (!providerId || typeof providerId !== 'string')
            return null;
        const id = providerId.trim().toLowerCase();
        if (OVERVIEW_ALIASES.has(id))
            return resolveOverview(theme);
        const isWorkbuddyId = id === 'workbuddy' ||
            id === 'workbuddy_cli' ||
            id === 'workbuddy-cn' ||
            id === 'workbuddy-intl' ||
            id === 'wb-cn' ||
            id === 'wb-intl' ||
            id.startsWith('workbuddy') ||
            id.startsWith('wb-cn') ||
            id.startsWith('wb-intl');
        if (isWorkbuddyId || PRESET_ICON_SLUGS[id] || APPICONS_AI_SLUGS[id])
            return resolvePreset(id, theme);
        const appIcon = await resolveFromAppIconsAi(id, theme);
        if (appIcon)
            return appIcon;
        if (endpoint) {
            const custom = await resolveCustom(endpoint, theme);
            if (custom)
                return custom;
        }
        return null;
    }
    return {
        async resolve(providerId, endpoint, theme = 'light') {
            const key = cacheKey(providerId, endpoint, theme);
            const cached = cache.get(key);
            if (cached && cached.expiresAt > now())
                return cached.value;
            const pending = inFlight.get(key);
            if (pending)
                return pending;
            const promise = (async () => {
                try {
                    const value = await doResolve(providerId, endpoint, theme);
                    const ttl = value ? successTtlMs : failTtlMs;
                    cache.set(key, { value, expiresAt: now() + ttl });
                    return value;
                }
                catch {
                    cache.set(key, { value: null, expiresAt: now() + failTtlMs });
                    return null;
                }
                finally {
                    inFlight.delete(key);
                }
            })();
            inFlight.set(key, promise);
            return promise;
        },
        clearCache() {
            cache.clear();
            inFlight.clear();
        },
    };
}
//# sourceMappingURL=iconResolver.js.map