"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ALL_FREE_PROVIDER_BLUEPRINTS = exports.CHEAP_PROVIDER_BLUEPRINTS = exports.FREE_PROVIDER_BLUEPRINTS = void 0;
exports.findFreeProviderBlueprint = findFreeProviderBlueprint;
exports.listBlueprintsByTier = listBlueprintsByTier;
exports.parseBatchProviderImport = parseBatchProviderImport;
exports.buildSafePoolSummary = buildSafePoolSummary;
const OPENROUTER_AUTH_SPEC = {
    kind: 'oauth_pkce_loopback',
    consoleUrl: 'https://openrouter.ai/settings/keys',
    steps: [
        'Open the OpenRouter OAuth authorization page',
        'Approve access in the browser and allow creating an API key',
        'After callback, the key is exchanged automatically, verified, and added to the pool',
    ],
    pkce: {
        authUrl: 'https://openrouter.ai/auth',
        tokenUrl: 'https://openrouter.ai/api/v1/auth/keys',
        callbackPath: '/callback',
    },
};
const CLOUDFLARE_AUTH_SPEC = {
    kind: 'guided_template_console',
    consoleUrl: 'https://dash.cloudflare.com/?to=/:account/ai/workers-ai',
    steps: [
        'Open the Cloudflare dashboard and go to Workers AI',
        'Copy the 32-character hex Account ID and create an API Token',
        'Return here and paste the Account ID and API key to verify and add to the pool',
    ],
    extraFields: [
        {
            key: 'accountId',
            label: 'Cloudflare Account ID (32-character hex)',
            pattern: '^[a-fA-F0-9]{32}$',
        },
    ],
};
exports.FREE_PROVIDER_BLUEPRINTS = [
    {
        id: 'groq_free',
        label: 'Groq (Free)',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://api.groq.com/openai/v1',
        defaultGroup: 'free-pool',
        tierKind: 'permanent_free',
        noCardRequired: true,
        defaultModels: [
            { id: 'llama-3.3-70b-versatile', contextWindow: 131072, isFree: true },
            { id: 'qwen-qwq-32b', contextWindow: 131072, isFree: true },
        ],
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://console.groq.com/keys',
            steps: ['Open Groq Console and sign in', 'Create or copy an API key', 'Return here and paste the key to verify and add to the pool'],
        },
    },
    {
        id: 'cerebras_free',
        label: 'Cerebras (Free)',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://api.cerebras.ai/v1',
        defaultGroup: 'free-pool',
        tierKind: 'permanent_free',
        noCardRequired: true,
        defaultModels: [{ id: 'llama-3.3-70b', contextWindow: 128000, isFree: true }],
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://cloud.cerebras.ai/',
            steps: ['Open Cerebras Cloud and sign in', 'Create or copy an API key on the API Keys page', 'Return here and paste the key to verify and add to the pool'],
        },
    },
    {
        id: 'sambanova_free',
        label: 'SambaNova (Free)',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://api.sambanova.ai/v1',
        defaultGroup: 'free-pool',
        tierKind: 'permanent_free',
        noCardRequired: true,
        defaultModels: [{ id: 'Meta-Llama-3.3-70B-Instruct', contextWindow: 131072, isFree: true }],
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://cloud.sambanova.ai/apis',
            steps: ['Open SambaNova Cloud and sign in', 'Copy an existing API key or create a new one', 'Return here and paste the key to verify and add to the pool'],
        },
    },
    {
        id: 'openrouter_free',
        label: 'OpenRouter (:free)',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://openrouter.ai/api/v1',
        defaultGroup: 'free-pool',
        tierKind: 'permanent_free',
        noCardRequired: true,
        defaultModels: [
            { id: 'z-ai/glm-5.3:free', contextWindow: 131072, isFree: true },
            { id: 'nvidia/nemotron-3.5-super-vl:free', contextWindow: 131072, isFree: true },
            { id: 'scaledown/toolcall:free', contextWindow: 131072, isFree: true },
            { id: 'meta-llama/llama-3.3-70b-instruct:free', contextWindow: 131072, isFree: true },
        ],
        authSpec: OPENROUTER_AUTH_SPEC,
    },
    {
        id: 'google_gemini',
        label: 'Google AI Studio',
        protocol: 'google_gemini',
        apiFormat: 'google',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        defaultGroup: 'free-pool',
        tierKind: 'permanent_free',
        noCardRequired: true,
        defaultModels: [
            { id: 'gemini-2.5-flash', contextWindow: 1048576, isFree: true },
            { id: 'gemini-2.5-pro', contextWindow: 1048576, isFree: true },
        ],
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://aistudio.google.com/apikey',
            steps: ['Open Google AI Studio and sign in', 'Click Create API key and copy the key', 'Return here and paste the key to verify and add to the pool'],
        },
    },
    {
        id: 'nvidia_nim',
        label: 'NVIDIA NIM',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://integrate.api.nvidia.com/v1',
        defaultGroup: 'free-pool',
        tierKind: 'renewing_credits',
        noCardRequired: true,
        defaultModels: [{ id: 'deepseek-ai/deepseek-r1', contextWindow: 131072, isFree: true }],
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://build.nvidia.com/explore/discover',
            steps: ['Open NVIDIA Build and sign in', 'Select a model and generate an API key', 'Return here and paste the key to verify and add to the pool'],
        },
    },
    {
        id: 'github_models',
        label: 'GitHub Models',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://models.inference.ai.azure.com',
        defaultGroup: 'free-pool',
        tierKind: 'permanent_free',
        noCardRequired: true,
        defaultModels: [{ id: 'gpt-4o-mini', contextWindow: 128000, isFree: true }],
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://github.com/settings/tokens',
            steps: ['Open the GitHub Tokens settings page and sign in', 'Generate an access token with Models permission', 'Return here and paste the token to verify and add to the pool'],
        },
    },
    {
        id: 'cloudflare_workers_ai',
        label: 'Cloudflare Workers AI',
        protocol: 'template_openai',
        apiFormat: 'openai',
        baseUrl: 'https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/v1',
        defaultGroup: 'free-pool',
        tierKind: 'permanent_free',
        noCardRequired: true,
        defaultModels: [{ id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', contextWindow: 128000, isFree: true }],
        notes: 'Replace {accountId} in baseUrl with your Cloudflare account ID.',
        authSpec: CLOUDFLARE_AUTH_SPEC,
    },
    {
        id: 'huggingface_router',
        label: 'HuggingFace Router',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://router.huggingface.co/v1',
        defaultGroup: 'free-pool',
        tierKind: 'renewing_credits',
        noCardRequired: true,
        defaultModels: [{ id: 'Qwen/Qwen2.5-Coder-32B-Instruct', contextWindow: 32768, isFree: true }],
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://huggingface.co/settings/tokens',
            steps: ['Open the HuggingFace Tokens settings page and sign in', 'Create an access token with inference permissions', 'Return here and paste the token to verify and add to the pool'],
        },
    },
    {
        id: 'mistral_free',
        label: 'Mistral (La Plateforme Free)',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://api.mistral.ai/v1',
        defaultGroup: 'free-pool',
        tierKind: 'permanent_free',
        noCardRequired: true,
        defaultModels: [{ id: 'codestral-latest', contextWindow: 256000, isFree: true }],
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://console.mistral.ai/api-keys/',
            steps: ['Open Mistral Console and sign in', 'Create a new API key and copy it', 'Return here and paste the key to verify and add to the pool'],
        },
    },
    {
        id: 'siliconflow_free',
        label: 'SiliconFlow (Free Tier)',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://api.siliconflow.cn/v1',
        defaultGroup: 'free-pool',
        tierKind: 'permanent_free',
        noCardRequired: true,
        defaultModels: [{ id: 'Qwen/Qwen2.5-7B-Instruct', contextWindow: 32768, isFree: true }],
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://cloud.siliconflow.cn/account/ak',
            steps: ['Open SiliconFlow console and sign in', 'Create and copy an API key', 'Return here and paste the key to verify and add to the pool'],
        },
    },
    {
        id: 'zai_anthropic',
        label: 'Z.AI (Anthropic Compat)',
        protocol: 'anthropic_compatible',
        apiFormat: 'anthropic',
        baseUrl: 'https://api.z.ai/api/anthropic',
        defaultGroup: 'free-pool',
        tierKind: 'renewing_credits',
        noCardRequired: true,
        defaultModels: [{ id: 'glm-4.5-air', contextWindow: 128000, isFree: true }],
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://z.ai/manage-apikey/apikey-list',
            steps: ['Open Z.AI console and sign in', 'Copy an existing API key or create a new one', 'Return here and paste the key to verify and add to the pool'],
        },
    },
    {
        id: 'opencode_go',
        label: 'OpenCode Go',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://opencode.ai/inference/go/v1',
        defaultGroup: 'go-plan',
        tierKind: 'renewing_credits',
        noCardRequired: false,
        defaultModels: [{ id: 'opencode-go-default', contextWindow: 200000, isFree: false }],
        notes: 'OpenCode Console Go plan with 5-hour rolling quota window.',
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://opencode.ai/',
            steps: ['Open OpenCode console and sign in', 'Copy the API key for your Go plan', 'Return here and paste the key to verify and add to the pool'],
        },
    },
    {
        id: 'modelscope_free',
        label: 'ModelScope (Free)',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://api-inference.modelscope.cn/v1',
        defaultGroup: 'free-pool',
        tierKind: 'permanent_free',
        noCardRequired: true,
        defaultModels: [
            { id: 'Qwen/Qwen2.5-Coder-32B-Instruct', contextWindow: 32768, isFree: true },
            { id: 'deepseek-ai/DeepSeek-R1', contextWindow: 65536, isFree: true },
        ],
        notes: 'Low-friction free inference tier via ModelScope API.',
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://modelscope.cn/my/myaccesstoken',
            steps: ['Open ModelScope access tokens and sign in', 'Copy an existing token or create a new one', 'Return here and paste the token to verify and add to the pool'],
        },
    },
    {
        id: 'kilo_gateway',
        label: 'Kilo AI Gateway / BlockRun',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://api.kilo.ai/api/gateway/v1',
        defaultGroup: 'free-pool',
        tierKind: 'renewing_credits',
        noCardRequired: true,
        defaultModels: [{ id: 'kilo/auto', contextWindow: 128000, isFree: true }],
        notes: 'OpenAI-compatible gateway (supports Kilo AI Gateway / BlockRun endpoints).',
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://app.kilo.ai/',
            steps: ['Open Kilo console and sign in', 'Copy an existing Gateway API key or create a new one', 'Return here and paste the key to verify and add to the pool'],
        },
    },
    {
        id: 'vercel_ai_gateway',
        label: 'Vercel AI Gateway',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://ai-gateway.vercel.sh/v1',
        defaultGroup: 'free-pool',
        tierKind: 'renewing_credits',
        noCardRequired: true,
        defaultModels: [{ id: 'openai/gpt-4o-mini', contextWindow: 128000, isFree: true }],
        notes: 'Unified OpenAI-compatible gateway with free developer credits.',
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://vercel.com/ai-gateway',
            steps: ['Open Vercel AI Gateway and sign in', 'Create or copy an API key', 'Return here and paste the key to verify and add to the pool'],
        },
    },
    {
        id: 'meganova_free',
        label: 'MegaNova AI',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://api.meganova.ai/v1',
        defaultGroup: 'free-pool',
        tierKind: 'permanent_free',
        noCardRequired: true,
        defaultModels: [{ id: 'meganova-free-default', contextWindow: 128000, isFree: true }],
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://studio.meganova.ai/',
            steps: ['Open MegaNova Studio and sign in', 'Create or copy an API key', 'Return here and paste the key to verify and add to the pool'],
        },
    },
    {
        id: 'ovh_ai_endpoints',
        label: 'OVH AI Endpoints',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1',
        defaultGroup: 'free-pool',
        tierKind: 'permanent_free',
        noCardRequired: true,
        defaultModels: [{ id: 'Meta-Llama-3_3-70B-Instruct', contextWindow: 131072, isFree: true }],
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://endpoints.ai.cloud.ovh.net/',
            steps: ['Open OVH AI Endpoints and sign in', 'Create or copy an API key', 'Return here and paste the key to verify and add to the pool'],
        },
    },
    {
        id: 'freeai_free',
        label: 'FreeAI.com (Free)',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://www.freeai.com/api/v1',
        defaultGroup: 'free-pool',
        tierKind: 'permanent_free',
        noCardRequired: true,
        defaultModels: [{ id: 'auto/coding:free', contextWindow: 128000, isFree: true }],
        notes: 'OpenAI-compatible free coding router; generate a dashboard API token (sk-...) at freeai.com.',
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://www.freeai.com/',
            steps: ['Open FreeAI.com and sign in', 'Generate or copy a dashboard API token (sk-...)', 'Return here and paste the token to verify and add to the pool'],
        },
    },
];
/**
 * REQ-026 (Phase 4) — High-value / free high-cost-performance channel blueprints.
 *
 * Kept in a dedicated array so the original 19-entry `FREE_PROVIDER_BLUEPRINTS`
 * (and its env-var mapping / onboarding enumeration) stays 100% backward
 * compatible. These blueprints are still fully discoverable through
 * `findFreeProviderBlueprint`, `listBlueprintsByTier`, and `buildSafePoolSummary`.
 */
exports.CHEAP_PROVIDER_BLUEPRINTS = [
    {
        id: 'zhipu_bigmodel',
        label: 'Zhipu BigModel (GLM)',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        defaultGroup: 'free-pool',
        tierKind: 'permanent_free',
        noCardRequired: true,
        defaultModels: [
            { id: 'glm-4.5-flash', contextWindow: 128000, isFree: true },
            { id: 'glm-4-flash', contextWindow: 128000, isFree: true },
        ],
        notes: 'Zhipu BigModel OpenAI-compatible endpoint with permanently free GLM flash models.',
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
            steps: ['Open the Zhipu BigModel console and sign in', 'Create or copy an API key on the API keys page', 'Return here and paste the key to verify and add to the pool'],
        },
    },
    {
        id: 'qwen_dashscope',
        label: 'Qwen DashScope (Alibaba Bailian)',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        defaultGroup: 'free-pool',
        tierKind: 'renewing_credits',
        noCardRequired: true,
        defaultModels: [
            { id: 'qwen-coder-plus', contextWindow: 128000, isFree: true },
            { id: 'qwen-plus', contextWindow: 1000000, isFree: true },
        ],
        notes: 'Alibaba Cloud Bailian (DashScope) OpenAI-compatible endpoint with renewing free quotas.',
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://bailian.console.aliyun.com/',
            steps: ['Open the Alibaba Cloud Bailian (DashScope) console and sign in', 'Create or copy an API key on the API-KEY page', 'Return here and paste the key to verify and add to the pool'],
        },
    },
    {
        id: 'moonshot_kimi',
        label: 'Moonshot / Kimi (Open Platform)',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://api.moonshot.cn/v1',
        defaultGroup: 'free-pool',
        tierKind: 'trial_credits',
        noCardRequired: true,
        defaultModels: [
            { id: 'kimi-k2-0905-preview', contextWindow: 262144, isFree: true },
            { id: 'moonshot-v1-128k', contextWindow: 131072, isFree: true },
        ],
        notes: 'Moonshot AI (Kimi) open platform with trial credits on sign-up.',
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://platform.moonshot.cn/console/api-keys',
            steps: ['Open the Moonshot AI open platform and sign in', 'Create or copy an API key', 'Return here and paste the key to verify and add to the pool'],
        },
    },
    {
        id: 'deepseek_direct',
        label: 'DeepSeek (Official Direct)',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        defaultGroup: 'cheap-pool',
        tierKind: 'trial_credits',
        noCardRequired: false,
        defaultModels: [
            { id: 'deepseek-chat', contextWindow: 65536, isFree: false },
            { id: 'deepseek-reasoner', contextWindow: 65536, isFree: false },
        ],
        notes: 'DeepSeek official low-price direct API (OpenAI compatible); top-up required.',
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://platform.deepseek.com/api_keys',
            steps: ['Open the DeepSeek platform and sign in', 'Create or copy an API key', 'Return here and paste the key to verify and add to the pool'],
        },
    },
    {
        id: 'chutes_free',
        label: 'Chutes AI (Free)',
        protocol: 'openai_compatible',
        apiFormat: 'openai',
        baseUrl: 'https://llm.chutes.ai/v1',
        defaultGroup: 'free-pool',
        tierKind: 'permanent_free',
        noCardRequired: true,
        defaultModels: [{ id: 'deepseek-ai/DeepSeek-V3-0324', contextWindow: 131072, isFree: true }],
        notes: 'Chutes AI open-source free / ultra-low-cost inference gateway.',
        authSpec: {
            kind: 'guided_console',
            consoleUrl: 'https://chutes.ai/app/api',
            steps: ['Open the Chutes AI console and sign in', 'Create or copy an API key', 'Return here and paste the key to verify and add to the pool'],
        },
    },
];
/** Combined blueprint pool: the original 19 free blueprints plus the added cheap/high-value channels. */
exports.ALL_FREE_PROVIDER_BLUEPRINTS = [
    ...exports.FREE_PROVIDER_BLUEPRINTS,
    ...exports.CHEAP_PROVIDER_BLUEPRINTS,
];
function normalizeBlueprintLookupKey(value) {
    return String(value ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
}
const FREE_PROVIDER_ALIASES = {
    google_ai_studio: 'google_gemini',
    google_ai: 'google_gemini',
    google: 'google_gemini',
    gemini: 'google_gemini',
    aistudio: 'google_gemini',
    freeai: 'freeai_free',
    'freeai.com': 'freeai_free',
    'www.freeai.com': 'freeai_free',
    freeai_com: 'freeai_free',
    freeai_com_free: 'freeai_free',
    opencode_go_v1: 'opencode_go',
    groq: 'groq_free',
    cerebras: 'cerebras_free',
    sambanova: 'sambanova_free',
    openrouter: 'openrouter_free',
    nvidia: 'nvidia_nim',
    nvidia_nim_api: 'nvidia_nim',
    github: 'github_models',
    github_models_inference: 'github_models',
    cloudflare: 'cloudflare_workers_ai',
    workers_ai: 'cloudflare_workers_ai',
    cf_workers_ai: 'cloudflare_workers_ai',
    huggingface: 'huggingface_router',
    hugging_face: 'huggingface_router',
    hf: 'huggingface_router',
    hf_router: 'huggingface_router',
    mistral: 'mistral_free',
    mistral_ai: 'mistral_free',
    siliconflow: 'siliconflow_free',
    silicon_flow: 'siliconflow_free',
    zai: 'zai_anthropic',
    z_ai: 'zai_anthropic',
    glm: 'zai_anthropic',
    modelscope: 'modelscope_free',
    model_scope: 'modelscope_free',
    kilo: 'kilo_gateway',
    kilo_ai: 'kilo_gateway',
    kilogateway: 'kilo_gateway',
    blockrun: 'kilo_gateway',
    vercel: 'vercel_ai_gateway',
    ai_gateway: 'vercel_ai_gateway',
    meganova: 'meganova_free',
    meganova_ai: 'meganova_free',
    mega_nova: 'meganova_free',
    ovh: 'ovh_ai_endpoints',
    ovh_ai: 'ovh_ai_endpoints',
    ovh_endpoints: 'ovh_ai_endpoints',
    // Phase 4 — high-value / free channel aliases.
    zhipu: 'zhipu_bigmodel',
    zhipuai: 'zhipu_bigmodel',
    bigmodel: 'zhipu_bigmodel',
    glm_bigmodel: 'zhipu_bigmodel',
    dashscope: 'qwen_dashscope',
    qwen: 'qwen_dashscope',
    aliyun: 'qwen_dashscope',
    bailian: 'qwen_dashscope',
    moonshot: 'moonshot_kimi',
    moonshot_ai: 'moonshot_kimi',
    kimi: 'moonshot_kimi',
    kimi_open_platform: 'moonshot_kimi',
    deepseek: 'deepseek_direct',
    deepseek_api: 'deepseek_direct',
    deepseek_official: 'deepseek_direct',
    deepseek_com: 'deepseek_direct',
    chutes: 'chutes_free',
    chutes_ai: 'chutes_free',
};
function findFreeProviderBlueprint(id) {
    const raw = String(id ?? '').trim().toLowerCase();
    if (!raw)
        return undefined;
    const aliased = FREE_PROVIDER_ALIASES[raw];
    const candidates = new Set([raw, normalizeBlueprintLookupKey(raw)]);
    if (aliased) {
        candidates.add(aliased);
        candidates.add(normalizeBlueprintLookupKey(aliased));
    }
    const direct = exports.ALL_FREE_PROVIDER_BLUEPRINTS.find((b) => candidates.has(b.id) ||
        candidates.has(normalizeBlueprintLookupKey(b.id)) ||
        candidates.has(normalizeBlueprintLookupKey(b.label)));
    if (direct)
        return direct;
    const byAlias = FREE_PROVIDER_ALIASES[normalizeBlueprintLookupKey(raw)];
    if (byAlias) {
        return exports.ALL_FREE_PROVIDER_BLUEPRINTS.find((b) => b.id === byAlias);
    }
    return undefined;
}
const TIER_KIND_RANK = {
    permanent_free: 0,
    renewing_credits: 1,
    trial_credits: 2,
};
/**
 * Return the blueprint pool ordered by value tier:
 * no-card permanent-free > renewing credits > trial / low-cost.
 *
 * @param filter optional narrowing by `tierKind`, `noCardRequired`, and/or `defaultGroup`.
 */
function listBlueprintsByTier(filter) {
    const selected = exports.ALL_FREE_PROVIDER_BLUEPRINTS.filter((bp) => {
        if (filter?.tierKind && bp.tierKind !== filter.tierKind)
            return false;
        if (filter?.noCardRequired !== undefined && bp.noCardRequired !== filter.noCardRequired)
            return false;
        if (filter?.group && bp.defaultGroup !== filter.group)
            return false;
        return true;
    });
    return [...selected].sort((a, b) => {
        const tierDelta = TIER_KIND_RANK[a.tierKind] - TIER_KIND_RANK[b.tierKind];
        if (tierDelta !== 0)
            return tierDelta;
        return Number(b.noCardRequired) - Number(a.noCardRequired);
    });
}
function protocolToApiFormat(protocol) {
    if (protocol === 'anthropic_compatible')
        return 'anthropic';
    if (protocol === 'google_gemini')
        return 'google';
    return 'openai';
}
/**
 * Parse batch import payloads (structured array or CSV/pipe lines) into ready-to-save ProviderConfigs.
 * Line format: `blueprintOrId,apiKey[,baseUrlOrAccountId[,group]]`
 */
function parseBatchProviderImport(input) {
    const rows = [];
    const errors = [];
    if (typeof input === 'string') {
        const trimmed = input.trim();
        if (trimmed.startsWith('[')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) {
                    for (const entry of parsed) {
                        if (entry && typeof entry === 'object')
                            rows.push(entry);
                    }
                }
            }
            catch (err) {
                return { items: [], errors: [`Invalid JSON array: ${err.message}`] };
            }
        }
        else {
            for (const rawLine of trimmed.split(/\r?\n/)) {
                const line = rawLine.trim();
                if (!line || line.startsWith('#'))
                    continue;
                const parts = line.split(/[,\t|]/).map((s) => s.trim());
                const id = parts[0];
                if (!id)
                    continue;
                rows.push({
                    providerId: id,
                    blueprintId: id,
                    ...(parts[1] ? { apiKey: parts[1] } : {}),
                    ...(parts[2]
                        ? parts[2].startsWith('http')
                            ? { baseUrl: parts[2] }
                            : { accountId: parts[2] }
                        : {}),
                    ...(parts[3] ? { group: parts[3] } : {}),
                });
            }
        }
    }
    else if (Array.isArray(input)) {
        rows.push(...input);
    }
    const items = [];
    for (const row of rows) {
        const rawId = (row.providerId || row.blueprintId || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
        if (!rawId) {
            errors.push('Skipped row with empty providerId');
            continue;
        }
        const bp = findFreeProviderBlueprint(row.blueprintId || rawId);
        const protocol = row.protocol || bp?.protocol || 'openai_compatible';
        let baseUrl = (row.baseUrl || bp?.baseUrl || '').trim();
        if (baseUrl.includes('{accountId}')) {
            if (row.accountId && row.accountId.trim()) {
                baseUrl = baseUrl.replace('{accountId}', row.accountId.trim());
            }
            else {
                errors.push(`${rawId}: baseUrl template requires accountId`);
                continue;
            }
        }
        if (!baseUrl) {
            errors.push(`${rawId}: missing baseUrl (not in blueprint catalog)`);
            continue;
        }
        const group = (row.group || bp?.defaultGroup || 'free-pool').trim();
        const models = Array.isArray(row.models) && row.models.length > 0
            ? row.models.map((m) => ({
                id: m.trim(),
                context_window: 128000,
                is_free: true,
                price_per_1m_in: 0,
                price_per_1m_out: 0,
            }))
            : (bp?.defaultModels ?? [{ id: 'default', contextWindow: 128000, isFree: true }]).map((m) => ({
                id: m.id,
                context_window: m.contextWindow,
                is_free: m.isFree ?? true,
                price_per_1m_in: 0,
                price_per_1m_out: 0,
            }));
        items.push({
            config: {
                id: rawId,
                label: row.label?.trim() || bp?.label || rawId,
                driver: 'api_agent',
                quota_driver: 'rate_limit',
                api_format: bp?.apiFormat ?? protocolToApiFormat(protocol),
                base_url: baseUrl,
                models,
            },
            ...(row.apiKey?.trim() ? { apiKey: row.apiKey.trim() } : {}),
            group,
            ...(bp ? { blueprintId: bp.id } : {}),
        });
    }
    return { items, errors };
}
/** Secret-free pool summary suitable for Agent-delegated pool management. */
function buildSafePoolSummary(providers, state, nowMs = Date.now(), busyChannels = []) {
    const disabledSet = new Set(state.disabledProviders || []);
    const groups = {};
    const entries = [];
    const safeBusy = busyChannels.map((b) => ({
        key: b.key,
        ...(b.providerId ? { providerId: b.providerId } : {}),
        ...(b.accountKey ? { accountKey: b.accountKey } : {}),
        holderTaskId: b.holderTaskId,
        elapsedMs: b.elapsedMs,
    }));
    for (const p of providers) {
        const bp = findFreeProviderBlueprint(p.id);
        const group = bp?.defaultGroup || (p.driver === 'cli_subagent' ? 'cli-pool' : 'custom-pool');
        (groups[group] ?? (groups[group] = [])).push(p.id);
        const cooldownEntry = Object.entries(state.cooldowns || {}).find(([k, v]) => (k === p.id || k.startsWith(`${p.id}:`)) && Date.parse(v.until) > nowMs);
        const disabled = disabledSet.has(p.id);
        const pidLower = p.id.toLowerCase();
        const provBusyCount = safeBusy.filter((b) => b.providerId?.toLowerCase() === pidLower || b.key.toLowerCase().startsWith(`cli:${pidLower}:`)).length;
        entries.push({
            id: p.id,
            label: p.label,
            group,
            protocol: bp?.protocol || p.api_format || p.driver,
            driver: p.driver,
            disabled,
            coolingDown: Boolean(cooldownEntry),
            ...(cooldownEntry ? { cooldownUntil: cooldownEntry[1].until } : {}),
            modelCount: p.models?.length ?? 0,
            hasFreeModel: Boolean(p.models?.some((m) => m.is_free === true || (m.price_per_1m_in === 0 && m.price_per_1m_out === 0))),
            busy: provBusyCount > 0,
            busyCount: provBusyCount,
        });
    }
    return {
        total: entries.length,
        enabled: entries.filter((e) => !e.disabled).length,
        coolingDown: entries.filter((e) => e.coolingDown).length,
        busyCount: safeBusy.length,
        busyChannels: safeBusy,
        groups,
        providers: entries,
    };
}
//# sourceMappingURL=freeProviderCatalog.js.map