"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.FREE_PROVIDER_ACCOUNT_ID_ENV_VARS = exports.FREE_PROVIDER_ENV_VARS = void 0;
exports.parseFreeProviderOnboardingInput = parseFreeProviderOnboardingInput;
exports.enrollFreeProviderConfig = enrollFreeProviderConfig;
exports.runFreeProviderAutoOnboard = runFreeProviderAutoOnboard;
/**
 * REQ-063 — Automated discovery, verification, and enrollment for the 19
 * built-in free-provider blueprints (REQ-052 / freeProviderCatalog).
 *
 * Node-only: no Electron imports. Never prints, persists into responses, or
 * includes raw API keys in errors/warnings. Verification uses model discovery
 * (`discoverProviderModelsForHub`) and enrollment reuses the Hub's existing
 * config store path (`store.addProvider` / `store.updateProviderConfig`).
 */
const config_1 = require("./config");
const freeProviderCatalog_1 = require("./freeProviderCatalog");
const providerGroups_1 = require("./providerGroups");
const providerDiscovery_1 = require("./providerDiscovery");
const modelDiscovery_1 = require("../shared/modelDiscovery");
exports.FREE_PROVIDER_ENV_VARS = {
    groq_free: ['GROQ_API_KEY'],
    cerebras_free: ['CEREBRAS_API_KEY'],
    sambanova_free: ['SAMBANOVA_API_KEY', 'SAMBANOVA_AI_API_KEY'],
    openrouter_free: ['OPENROUTER_API_KEY'],
    google_gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
    nvidia_nim: ['NVIDIA_NIM_API_KEY', 'NVIDIA_API_KEY'],
    // Deliberately never reads GITHUB_TOKEN or `gh auth token` (REQ-052).
    github_models: ['GITHUB_MODELS_TOKEN', 'GITHUB_MODELS_API_KEY'],
    cloudflare_workers_ai: ['CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN'],
    huggingface_router: ['HF_TOKEN', 'HUGGINGFACE_API_KEY', 'HUGGINGFACE_HUB_TOKEN'],
    mistral_free: ['MISTRAL_API_KEY'],
    siliconflow_free: ['SILICONFLOW_API_KEY'],
    zai_anthropic: ['ZAI_API_KEY', 'Z_AI_API_KEY'],
    opencode_go: ['OPENCODE_API_KEY', 'OPENCODE_GO_API_KEY'],
    modelscope_free: ['MODELSCOPE_API_KEY', 'MODELSCOPE_TOKEN'],
    kilo_gateway: ['KILO_API_KEY', 'KILO_GATEWAY_API_KEY'],
    vercel_ai_gateway: ['AI_GATEWAY_API_KEY', 'VERCEL_AI_GATEWAY_API_KEY'],
    meganova_free: ['MEGANOVA_API_KEY'],
    ovh_ai_endpoints: ['OVH_AI_ENDPOINTS_ACCESS_TOKEN', 'OVH_AI_API_KEY'],
    freeai_free: ['FREEAI_API_KEY', 'FREEAI_TOKEN'],
};
exports.FREE_PROVIDER_ACCOUNT_ID_ENV_VARS = [
    'CLOUDFLARE_ACCOUNT_ID',
    'CF_ACCOUNT_ID',
];
const DEFAULT_ACCOUNT_ID_PATTERN = '^[a-fA-F0-9]{32}$';
const GROUP_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
function stripInternal(item) {
    const { _blueprint, _row, _key, _existing, _group, ...pub } = item;
    return pub;
}
function stripQuotes(value) {
    const trimmed = value.trim();
    if (trimmed.length >= 2) {
        const first = trimmed[0];
        const last = trimmed[trimmed.length - 1];
        if ((first === '"' || first === "'" || first === '`') && first === last) {
            return trimmed.slice(1, -1).trim();
        }
    }
    return trimmed;
}
function usableKey(value) {
    if (typeof value !== 'string')
        return undefined;
    const trimmed = value.trim();
    if (!trimmed || trimmed === 'none' || trimmed === 'null' || trimmed === 'undefined')
        return undefined;
    if (trimmed.startsWith('DECRYPTION_FAILED'))
        return undefined;
    if (trimmed.length > 8192)
        return undefined;
    return trimmed;
}
function envValue(env, name) {
    if (!env)
        return undefined;
    return usableKey(env[name]);
}
function isValidGroupId(value) {
    return GROUP_ID_PATTERN.test(value);
}
function isHttpsUrl(value) {
    if (value.length > 512 || !value.startsWith('https://') || value.includes('{accountId}'))
        return false;
    try {
        return new URL(value).protocol === 'https:';
    }
    catch {
        return false;
    }
}
function normalizeUrlForCompare(value) {
    return String(value || '').trim().replace(/\/+$/, '').toLowerCase();
}
function trimUrlSlashes(value) {
    return String(value || '').trim().replace(/\/+$/, '');
}
function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function extractAccountIdFromTemplate(template, candidate) {
    if (!template.includes('{accountId}') || !candidate)
        return undefined;
    const [prefix, ...rest] = template.split('{accountId}');
    const suffix = rest.join('{accountId}').replace(/\/+$/, '');
    const re = new RegExp(`^${escapeRegExp(trimUrlSlashes(prefix))}([^/?#]+)${escapeRegExp(suffix)}/?$`, 'i');
    const match = re.exec(trimUrlSlashes(candidate));
    return match ? match[1] : undefined;
}
function requiresAccountId(blueprint) {
    return (blueprint.baseUrl.includes('{accountId}') ||
        Boolean(blueprint.authSpec?.extraFields?.some((field) => field.key === 'accountId')));
}
function accountIdPattern(blueprint) {
    return (blueprint.authSpec?.extraFields?.find((field) => field.key === 'accountId')?.pattern ||
        DEFAULT_ACCOUNT_ID_PATTERN);
}
function normalizeRowModels(raw) {
    if (!Array.isArray(raw))
        return undefined;
    const out = [];
    for (const entry of raw) {
        if (typeof entry === 'string' && entry.trim()) {
            out.push({ id: entry.trim(), context_window: 131072, is_free: true });
            continue;
        }
        if (!entry || typeof entry !== 'object')
            continue;
        const obj = entry;
        const id = typeof obj.id === 'string' ? obj.id.trim() : '';
        if (!id)
            continue;
        const cwRaw = typeof obj.context_window === 'number'
            ? obj.context_window
            : typeof obj.contextWindow === 'number'
                ? obj.contextWindow
                : 131072;
        const context_window = Number.isFinite(cwRaw) && cwRaw > 0 ? cwRaw : 131072;
        const freeRaw = typeof obj.is_free === 'boolean' ? obj.is_free : typeof obj.isFree === 'boolean' ? obj.isFree : true;
        out.push({ id, context_window, is_free: freeRaw });
    }
    return out.length > 0 ? out : undefined;
}
function parseJsonRows(parsed, errors) {
    const rawList = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : null;
    if (!rawList) {
        errors.push('JSON input must be an array of objects or a single object');
        return [];
    }
    const rows = [];
    rawList.forEach((entry, idx) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            errors.push(`Row ${idx + 1}: expected an object`);
            return;
        }
        rows.push(entry);
    });
    return rows;
}
/**
 * Parse `provider=API_KEY` lines, CSV/pipe rows, or JSON arrays/objects into
 * blueprint-keyed onboarding rows. Error messages never echo raw input/key text.
 */
function parseFreeProviderOnboardingInput(input) {
    const errors = [];
    const secretSet = new Set();
    const rawRows = [];
    if (typeof input === 'string') {
        const trimmed = input.trim();
        if (!trimmed)
            return { rows: [], errors: [], secrets: [] };
        if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
            try {
                const parsed = JSON.parse(trimmed);
                const rows = parseJsonRows(parsed, errors);
                rows.forEach((row, idx) => rawRows.push({ row, rowNo: idx + 1 }));
            }
            catch {
                // Never echo JSON.parse error text: V8 may include source excerpts containing keys.
                return { rows: [], errors: ['Invalid JSON input'], secrets: [] };
            }
        }
        else {
            const lines = trimmed.split(/\r?\n/);
            lines.forEach((rawLine, idx) => {
                const rowNo = idx + 1;
                const line = rawLine.trim();
                if (!line || line.startsWith('#') || line.startsWith('//'))
                    return;
                if (line.startsWith('{') && line.endsWith('}')) {
                    try {
                        const parsed = JSON.parse(line);
                        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                            rawRows.push({ row: parsed, rowNo });
                            return;
                        }
                    }
                    catch {
                        errors.push(`Line ${rowNo}: invalid JSON row`);
                        return;
                    }
                }
                const emptyValueMatch = /^([^=,\t|]+?)\s*=\s*$/.exec(line) || /^([^=,\t|]+)\s*:\s*$/.exec(line);
                if (emptyValueMatch) {
                    const id = stripQuotes(emptyValueMatch[1]);
                    rawRows.push({ row: { providerId: id, blueprintId: id }, rowNo });
                    return;
                }
                const sepMatch = /^([^=,\t|]+?)\s*=\s*(.+)$/.exec(line) ||
                    /^([^=,\t|]+)\s*:\s*(.+)$/.exec(line);
                if (sepMatch) {
                    const id = stripQuotes(sepMatch[1]);
                    const apiKey = stripQuotes(sepMatch[2]);
                    rawRows.push({ row: { providerId: id, blueprintId: id, apiKey }, rowNo });
                    return;
                }
                const columns = line.split(/[,\t|]/).map((part) => stripQuotes(part));
                if (columns.length === 1) {
                    rawRows.push({ row: { providerId: columns[0], blueprintId: columns[0] }, rowNo });
                    return;
                }
                const [id, apiKey, third, group] = columns;
                rawRows.push({
                    row: {
                        providerId: id,
                        blueprintId: id,
                        ...(apiKey ? { apiKey } : {}),
                        ...(third ? (third.startsWith('http') ? { baseUrl: third } : { accountId: third }) : {}),
                        ...(group ? { group } : {}),
                    },
                    rowNo,
                });
            });
        }
    }
    else if (Array.isArray(input)) {
        input.forEach((row, idx) => {
            if (row && typeof row === 'object' && !Array.isArray(row)) {
                rawRows.push({ row, rowNo: idx + 1 });
            }
            else {
                errors.push(`Row ${idx + 1}: expected an object`);
            }
        });
    }
    else {
        errors.push('Unsupported input format');
    }
    const byBlueprint = new Map();
    for (const { row, rowNo } of rawRows) {
        const rawIdCandidate = (typeof row.providerId === 'string' && row.providerId) ||
            (typeof row.blueprintId === 'string' && row.blueprintId) ||
            (typeof row.id === 'string' && row.id) ||
            '';
        const rawId = rawIdCandidate.trim();
        if (!rawId) {
            errors.push(`Row ${rowNo}: missing provider id`);
            continue;
        }
        const blueprint = (0, freeProviderCatalog_1.findFreeProviderBlueprint)(rawId);
        if (!blueprint) {
            // Do not echo raw input: a pasted key could land in the id column.
            errors.push(`Row ${rowNo}: unknown provider`);
            continue;
        }
        const rawKey = row.apiKey ?? row.api_key ?? row.key ?? row.token;
        if (rawKey !== undefined && typeof rawKey !== 'string') {
            errors.push(`Row ${rowNo} (${blueprint.id}): invalid API key`);
            continue;
        }
        const apiKey = typeof rawKey === 'string' ? stripQuotes(rawKey) : undefined;
        if (apiKey) {
            if (apiKey.length > 8192) {
                errors.push(`Row ${rowNo} (${blueprint.id}): API key is too long`);
                continue;
            }
            secretSet.add(apiKey);
        }
        const rawAccount = row.accountId ?? row.account_id;
        let accountId;
        if (rawAccount !== undefined) {
            if (typeof rawAccount !== 'string') {
                errors.push(`Row ${rowNo} (${blueprint.id}): invalid accountId`);
                continue;
            }
            const trimmedAccount = stripQuotes(rawAccount);
            if (trimmedAccount.length > 128) {
                errors.push(`Row ${rowNo} (${blueprint.id}): invalid accountId`);
                continue;
            }
            if (trimmedAccount)
                accountId = trimmedAccount;
        }
        const rawBaseUrl = row.baseUrl ?? row.base_url;
        let baseUrl;
        if (rawBaseUrl !== undefined) {
            if (typeof rawBaseUrl !== 'string') {
                errors.push(`Row ${rowNo} (${blueprint.id}): invalid baseUrl`);
                continue;
            }
            const trimmedBase = stripQuotes(rawBaseUrl);
            if (trimmedBase) {
                const template = trimmedBase.includes('{accountId}');
                const checkUrl = template ? trimmedBase.replace('{accountId}', '00000000000000000000000000000000') : trimmedBase;
                if (!isHttpsUrl(checkUrl)) {
                    errors.push(`Row ${rowNo} (${blueprint.id}): baseUrl must be an https URL`);
                    continue;
                }
                baseUrl = trimUrlSlashes(trimmedBase);
            }
        }
        let group;
        if (row.group !== undefined) {
            if (typeof row.group !== 'string') {
                errors.push(`Row ${rowNo} (${blueprint.id}): invalid group`);
                continue;
            }
            const trimmedGroup = stripQuotes(row.group);
            if (trimmedGroup) {
                if (!isValidGroupId(trimmedGroup)) {
                    errors.push(`Row ${rowNo} (${blueprint.id}): invalid group`);
                    continue;
                }
                group = trimmedGroup;
            }
        }
        const models = normalizeRowModels(row.models);
        if (row.models !== undefined && !models) {
            errors.push(`Row ${rowNo} (${blueprint.id}): invalid models list`);
            continue;
        }
        const label = typeof row.label === 'string' && row.label.trim() ? row.label.trim().slice(0, 80) : undefined;
        // Duplicate rows: last one wins.
        byBlueprint.set(blueprint.id, {
            blueprintId: blueprint.id,
            ...(apiKey ? { apiKey } : {}),
            ...(accountId ? { accountId } : {}),
            ...(baseUrl ? { baseUrl } : {}),
            ...(group ? { group } : {}),
            ...(models ? { models } : {}),
            ...(label ? { label } : {}),
        });
    }
    return {
        rows: Array.from(byBlueprint.values()),
        errors,
        secrets: Array.from(secretSet),
    };
}
function isApiProvider(provider) {
    return provider.driver === 'api_agent' || !provider.driver;
}
function findExistingProviderForBlueprint(providers, blueprint) {
    const apiProviders = providers.filter(isApiProvider);
    const withAccount = (provider) => {
        const accountId = extractAccountIdFromTemplate(blueprint.baseUrl, provider.base_url);
        return accountId ? { accountId } : {};
    };
    const exact = apiProviders.find((provider) => provider.id === blueprint.id);
    if (exact)
        return { provider: exact, matchedBy: 'id', ...withAccount(exact) };
    const alias = apiProviders.find((provider) => (0, freeProviderCatalog_1.findFreeProviderBlueprint)(provider.id)?.id === blueprint.id);
    if (alias)
        return { provider: alias, matchedBy: 'alias', ...withAccount(alias) };
    const targetUrl = normalizeUrlForCompare(blueprint.baseUrl);
    const byUrl = apiProviders.find((provider) => {
        if (!provider.base_url)
            return false;
        if (blueprint.baseUrl.includes('{accountId}')) {
            return Boolean(extractAccountIdFromTemplate(blueprint.baseUrl, provider.base_url));
        }
        return normalizeUrlForCompare(provider.base_url) === targetUrl;
    });
    if (byUrl)
        return { provider: byUrl, matchedBy: 'base_url', ...withAccount(byUrl) };
    return undefined;
}
function toProviderModelSpec(model) {
    const spec = {
        id: model.id,
        context_window: typeof model.context_window === 'number' && Number.isFinite(model.context_window) && model.context_window > 0
            ? model.context_window
            : 32768,
    };
    if (model.is_free !== undefined)
        spec.is_free = model.is_free;
    if (model.price_per_1m_in !== undefined)
        spec.price_per_1m_in = model.price_per_1m_in;
    if (model.price_per_1m_out !== undefined)
        spec.price_per_1m_out = model.price_per_1m_out;
    if (model.price_per_1m_cache_read !== undefined)
        spec.price_per_1m_cache_read = model.price_per_1m_cache_read;
    if (model.price_currency !== undefined)
        spec.price_currency = model.price_currency;
    if (model.price_raw_in !== undefined)
        spec.price_raw_in = model.price_raw_in;
    if (model.price_raw_out !== undefined)
        spec.price_raw_out = model.price_raw_out;
    if (model.price_source !== undefined)
        spec.price_source = model.price_source;
    if (model.price_source_url !== undefined)
        spec.price_source_url = model.price_source_url;
    if (model.price_updated_at !== undefined)
        spec.price_updated_at = model.price_updated_at;
    if (model.available !== undefined)
        spec.available = model.available;
    if (model.unavailableReason !== undefined)
        spec.unavailableReason = model.unavailableReason;
    return spec;
}
function defaultBlueprintModels(blueprint) {
    return blueprint.defaultModels.map((model) => ({
        id: model.id,
        context_window: model.contextWindow,
        is_free: model.isFree ?? true,
    }));
}
function safeGetProviders(store) {
    try {
        if (typeof store.getConfigs !== 'function')
            return [];
        const configs = store.getConfigs();
        const list = configs?.providers?.providers;
        return Array.isArray(list) ? list : [];
    }
    catch {
        return [];
    }
}
function safeGetState(store) {
    try {
        return typeof store.getState === 'function' ? store.getState() : {};
    }
    catch {
        return {};
    }
}
function collectEnvRefNames(provider) {
    if (!provider)
        return [];
    const names = [];
    const addRef = (ref) => {
        if (typeof ref !== 'string' || !ref.startsWith('env:'))
            return;
        const name = ref.slice(4).trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
            names.push(name);
    };
    addRef(provider.api_key_ref);
    for (const slot of provider.apiKeys ?? [])
        addRef(slot?.api_key_ref);
    return names;
}
function isActiveCooldown(entry, nowMs) {
    if (!entry)
        return false;
    const raw = entry.until;
    const untilMs = typeof raw === 'number' ? raw : typeof raw === 'string' ? Date.parse(raw) : NaN;
    return Number.isFinite(untilMs) && untilMs > nowMs;
}
function ensureProviderInGroup(store, providerId, groupId) {
    if (typeof store.getProviderGroups !== 'function' || typeof store.setProviderGroups !== 'function') {
        return { grouped: false, changed: false };
    }
    try {
        const mgr = new providerGroups_1.ProviderGroupManager(store.getProviderGroups());
        const existingGroup = mgr.getGroup(groupId);
        if (existingGroup?.providerIds?.includes(providerId))
            return { grouped: true, changed: false };
        let seedIds = [];
        if (!existingGroup && groupId === 'free-pool') {
            try {
                const summary = (0, freeProviderCatalog_1.buildSafePoolSummary)(safeGetProviders(store), safeGetState(store));
                seedIds = summary.groups['free-pool'] ?? [];
            }
            catch {
                seedIds = [];
            }
        }
        mgr.upsertGroup({
            id: groupId,
            name: existingGroup?.name || (groupId === 'free-pool' ? 'Free Pool' : groupId),
            providerIds: Array.from(new Set([...(existingGroup?.providerIds ?? []), ...seedIds, providerId])),
            enabled: existingGroup?.enabled ?? true,
            autoBalance: existingGroup?.autoBalance ?? true,
            maxConcurrencyPerProvider: existingGroup?.maxConcurrencyPerProvider ?? 2,
        });
        store.setProviderGroups(mgr.toRecord());
        return { grouped: true, changed: true };
    }
    catch {
        return { grouped: false, changed: false };
    }
}
/**
 * Persist a verified provider credential into Hub config and ensure group
 * membership. Shared by FreeProviderAuthManager enrollment and automated
 * onboarding so there is a single enrollment path.
 */
function enrollFreeProviderConfig(params) {
    const { store, blueprint } = params;
    const apiKey = usableKey(params.apiKey);
    if (!apiKey) {
        return {
            ok: false,
            providerId: blueprint.id,
            action: 'none',
            grouped: false,
            modelCount: 0,
            errorCode: 'api_key_required',
            errorMessage: 'API key is required.',
        };
    }
    const secrets = [apiKey];
    const providers = safeGetProviders(store);
    const existing = (params.existingProviderId
        ? providers.find((provider) => provider.id === params.existingProviderId && isApiProvider(provider))
        : undefined) || findExistingProviderForBlueprint(providers, blueprint)?.provider;
    const targetId = existing?.id || blueprint.id;
    const rawBaseUrl = trimUrlSlashes(params.baseUrl || existing?.base_url || blueprint.baseUrl);
    if (!rawBaseUrl || rawBaseUrl.includes('{accountId}') || !isHttpsUrl(rawBaseUrl)) {
        return {
            ok: false,
            providerId: targetId,
            action: 'none',
            grouped: false,
            modelCount: 0,
            errorCode: rawBaseUrl.includes('{accountId}') ? 'account_id_required' : 'invalid_base_url',
            errorMessage: rawBaseUrl.includes('{accountId}')
                ? 'Account ID is required to build this provider baseUrl.'
                : 'A valid https baseUrl is required.',
        };
    }
    const explicitModels = Array.isArray(params.models) && params.models.length > 0 ? params.models : undefined;
    const models = explicitModels ||
        (existing && Array.isArray(existing.models) && existing.models.length > 0
            ? existing.models.map((model) => ({ ...model }))
            : defaultBlueprintModels(blueprint));
    const apiFormat = params.apiFormat || existing?.api_format || blueprint.apiFormat;
    try {
        if (existing) {
            store.updateProviderConfig(targetId, {
                apiKey,
                baseUrl: rawBaseUrl,
                apiFormat,
                models,
            });
        }
        else {
            store.addProvider({
                id: blueprint.id,
                label: (typeof params.label === 'string' && params.label.trim() ? params.label.trim() : blueprint.label).slice(0, 80),
                kind: 'api',
                baseUrl: rawBaseUrl,
                apiFormat: blueprint.apiFormat,
                defaultModel: models[0]?.id || blueprint.defaultModels[0]?.id || '',
                models,
                apiKey,
            });
        }
    }
    catch (error) {
        const code = error && typeof error === 'object' && typeof error.code === 'string'
            ? error.code
            : 'enroll_failed';
        const message = (0, modelDiscovery_1.redactSecrets)(error instanceof Error ? error.message : 'Failed to enroll provider configuration.', secrets);
        return {
            ok: false,
            providerId: targetId,
            action: 'none',
            grouped: false,
            modelCount: 0,
            errorCode: code,
            errorMessage: message,
        };
    }
    let grouped = false;
    let groupId;
    if (params.group !== false) {
        const wanted = typeof params.group === 'string' && isValidGroupId(params.group.trim()) ? params.group.trim() : 'free-pool';
        const result = ensureProviderInGroup(store, targetId, wanted);
        grouped = result.grouped;
        if (result.grouped)
            groupId = wanted;
    }
    let persistedModelCount = models.length;
    try {
        const persisted = safeGetProviders(store).find((provider) => provider.id === targetId);
        if (persisted && Array.isArray(persisted.models))
            persistedModelCount = persisted.models.length;
    }
    catch {
        /* best-effort count of merged models */
    }
    return {
        ok: true,
        providerId: targetId,
        action: existing ? 'updated' : 'added',
        grouped,
        ...(groupId ? { groupId } : {}),
        modelCount: persistedModelCount,
    };
}
function resolveRequestedGroup(params, row) {
    if (params.addToGroup === false)
        return false;
    if (typeof params.group === 'string' && params.group.trim()) {
        const trimmed = params.group.trim();
        return isValidGroupId(trimmed) ? trimmed : 'free-pool';
    }
    if (typeof params.addToGroup === 'string' && params.addToGroup.trim()) {
        const trimmed = params.addToGroup.trim();
        return isValidGroupId(trimmed) ? trimmed : 'free-pool';
    }
    if (row?.group && isValidGroupId(row.group))
        return row.group;
    return 'free-pool';
}
function collectSecrets(target, value) {
    if (typeof value === 'string' && value.trim())
        target.add(value.trim());
}
function buildInternalPlan(store, params, deps) {
    const env = deps.env ?? deps.providerDiscoveryDeps?.env ?? process.env;
    const nowMs = deps.now ? deps.now() : Date.now();
    const warnings = [];
    const errors = [];
    const secrets = new Set();
    let parsedRows = [];
    if (params.input !== undefined) {
        const parsed = parseFreeProviderOnboardingInput(params.input);
        parsedRows = parsed.rows;
        errors.push(...parsed.errors);
        for (const secret of parsed.secrets)
            collectSecrets(secrets, secret);
    }
    const rowByBlueprint = new Map();
    for (const row of parsedRows)
        rowByBlueprint.set(row.blueprintId, row);
    let selectedBlueprints;
    if (Array.isArray(params.providerIds)) {
        const selectedIds = new Set();
        params.providerIds.forEach((rawId, idx) => {
            if (typeof rawId !== 'string' || !rawId.trim()) {
                warnings.push(`Ignored invalid provider id at position ${idx + 1}`);
                return;
            }
            const bp = (0, freeProviderCatalog_1.findFreeProviderBlueprint)(rawId.trim());
            if (!bp) {
                warnings.push(`Ignored unknown provider id at position ${idx + 1}`);
                return;
            }
            selectedIds.add(bp.id);
        });
        selectedBlueprints = freeProviderCatalog_1.FREE_PROVIDER_BLUEPRINTS.filter((bp) => selectedIds.has(bp.id));
    }
    else {
        selectedBlueprints = [...freeProviderCatalog_1.FREE_PROVIDER_BLUEPRINTS];
    }
    const providers = safeGetProviders(store);
    const state = safeGetState(store);
    const disabledList = Array.isArray(state.disabledProviders) ? state.disabledProviders : [];
    const cooldowns = state.cooldowns && typeof state.cooldowns === 'object' ? state.cooldowns : {};
    const envAccountId = params.useEnv === false
        ? undefined
        : exports.FREE_PROVIDER_ACCOUNT_ID_ENV_VARS.map((name) => envValue(env, name)).find((value) => Boolean(value));
    const items = [];
    for (const blueprint of selectedBlueprints) {
        const row = rowByBlueprint.get(blueprint.id);
        const existingMatch = params.useExisting === false ? undefined : findExistingProviderForBlueprint(providers, blueprint);
        const existing = existingMatch?.provider;
        const needsAccount = requiresAccountId(blueprint);
        const actualId = existing?.id || blueprint.id;
        let accountId = '';
        if (row?.accountId)
            accountId = row.accountId;
        else if (existingMatch?.accountId)
            accountId = existingMatch.accountId;
        else if (needsAccount && row?.baseUrl) {
            accountId = extractAccountIdFromTemplate(blueprint.baseUrl, row.baseUrl) || '';
        }
        if (!accountId && needsAccount && envAccountId)
            accountId = envAccountId;
        let accountIdValid;
        if (needsAccount) {
            if (!accountId) {
                accountIdValid = false;
            }
            else {
                try {
                    const re = new RegExp(accountIdPattern(blueprint));
                    accountIdValid = re.test(accountId) || (Boolean(existingMatch?.accountId) && existingMatch?.accountId === accountId);
                }
                catch {
                    accountIdValid = /^[a-fA-F0-9]{32}$/.test(accountId);
                }
            }
        }
        let resolvedBaseUrl = '';
        if (row?.baseUrl) {
            resolvedBaseUrl =
                row.baseUrl.includes('{accountId}') && accountId && accountIdValid
                    ? row.baseUrl.replace('{accountId}', accountId)
                    : row.baseUrl;
        }
        else if (blueprint.baseUrl.includes('{accountId}')) {
            if (accountId && accountIdValid)
                resolvedBaseUrl = blueprint.baseUrl.replace('{accountId}', accountId);
            else if (existing?.base_url && !existing.base_url.includes('{accountId}'))
                resolvedBaseUrl = trimUrlSlashes(existing.base_url);
            else
                resolvedBaseUrl = blueprint.baseUrl;
        }
        else if (existing?.base_url && !existing.base_url.includes('{accountId}')) {
            resolvedBaseUrl = trimUrlSlashes(existing.base_url);
        }
        else {
            resolvedBaseUrl = trimUrlSlashes(blueprint.baseUrl);
        }
        let key;
        let keySource = 'none';
        let envVarName;
        if (row?.apiKey) {
            const candidate = usableKey(row.apiKey);
            if (candidate) {
                key = candidate;
                keySource = 'input';
            }
        }
        if (!key && existing) {
            try {
                const slots = (0, config_1.resolveProviderApiKeys)(existing, { env });
                const resolved = usableKey(slots[0]?.apiKey);
                if (resolved) {
                    key = resolved;
                    keySource = 'hub_config';
                    const primaryRef = typeof existing.api_key_ref === 'string' && existing.api_key_ref.startsWith('env:')
                        ? existing.api_key_ref.slice(4).trim()
                        : '';
                    if (primaryRef && envValue(env, primaryRef) === resolved) {
                        keySource = 'env';
                        envVarName = primaryRef;
                    }
                }
            }
            catch {
                /* resolve best-effort */
            }
        }
        if (!key && params.useEnv !== false) {
            for (const name of exports.FREE_PROVIDER_ENV_VARS[blueprint.id] ?? []) {
                const value = envValue(env, name);
                if (value) {
                    key = value;
                    keySource = 'env';
                    envVarName = name;
                    break;
                }
            }
        }
        if (key)
            collectSecrets(secrets, key);
        const envVars = Array.from(new Set([...(exports.FREE_PROVIDER_ENV_VARS[blueprint.id] ?? []), ...collectEnvRefNames(existing)]));
        const disabled = disabledList.some((id) => id === actualId || id === blueprint.id || String(id).toLowerCase() === actualId.toLowerCase());
        const cooldownKeys = Object.entries(cooldowns)
            .filter(([nodeKey, entry]) => {
            const matchesProvider = nodeKey === actualId ||
                nodeKey.startsWith(`${actualId}:`) ||
                nodeKey === blueprint.id ||
                nodeKey.startsWith(`${blueprint.id}:`);
            return matchesProvider && isActiveCooldown(entry, nowMs);
        })
            .map(([nodeKey]) => nodeKey);
        let status;
        let action;
        let errorCode;
        let errorMessage;
        if (needsAccount && (!accountId || !accountIdValid || resolvedBaseUrl.includes('{accountId}'))) {
            status = 'needs_account_id';
            action = 'need_account_id';
            if (accountId && !accountIdValid) {
                errorCode = 'account_id_invalid';
                errorMessage = 'Account ID does not match the required format.';
            }
        }
        else if (key) {
            if (keySource === 'hub_config' && existing) {
                status = 'configured';
                action = 'verify_existing';
            }
            else {
                status = 'ready';
                action = 'verify_and_enroll';
            }
        }
        else {
            status = 'needs_auth';
            action = blueprint.authSpec?.kind === 'oauth_pkce_loopback' ? 'start_oauth' : 'open_console';
        }
        const authSpec = blueprint.authSpec;
        const item = {
            providerId: blueprint.id,
            blueprintId: blueprint.id,
            label: blueprint.label,
            configured: Boolean(existing),
            ...(existing ? { existingProviderId: existing.id } : {}),
            ...(existingMatch ? { matchedBy: existingMatch.matchedBy } : {}),
            status,
            action,
            apiFormat: blueprint.apiFormat,
            protocol: blueprint.protocol,
            baseUrl: resolvedBaseUrl,
            defaultGroup: blueprint.defaultGroup,
            tierKind: blueprint.tierKind,
            noCardRequired: blueprint.noCardRequired,
            requiresAccountId: needsAccount,
            hasAccountId: Boolean(accountId),
            ...(needsAccount ? { accountIdValid } : {}),
            keyAvailable: Boolean(key),
            keySource,
            envVars,
            ...(envVarName ? { envVarName } : {}),
            ...(authSpec
                ? {
                    authKind: authSpec.kind,
                    ...(/^https:\/\//i.test(authSpec.consoleUrl) ? { consoleUrl: authSpec.consoleUrl } : {}),
                    steps: [...authSpec.steps],
                }
                : { steps: [] }),
            disabled,
            coolingDown: cooldownKeys.length > 0,
            cooldownKeys,
            ...(errorCode ? { errorCode } : {}),
            ...(errorMessage ? { errorMessage } : {}),
            warnings: [],
            result: status === 'needs_auth' ? 'needs_auth' : status === 'needs_account_id' ? 'needs_account_id' : 'planned',
            _blueprint: blueprint,
            ...(row ? { _row: row } : {}),
            ...(key ? { _key: key } : {}),
            ...(existing ? { _existing: existing } : {}),
            _group: resolveRequestedGroup(params, row),
        };
        items.push(item);
    }
    return { items, warnings, errors, secrets, env, nowMs };
}
async function verifyCandidate(store, blueprint, baseUrl, apiFormat, apiKey, deps, env, secrets) {
    const discoveryDeps = {
        ...(deps.providerDiscoveryDeps ?? {}),
        env,
    };
    const fn = deps.discoverModels ?? providerDiscovery_1.discoverProviderModelsForHub;
    let result;
    try {
        result = await fn({
            store,
            baseUrl,
            apiFormat,
            apiKey,
            providerHint: blueprint.id,
            kind: 'api',
        }, discoveryDeps);
    }
    catch (error) {
        return {
            ok: false,
            errorCode: 'discovery_failed',
            errorMessage: (0, modelDiscovery_1.redactSecrets)(error instanceof Error ? error.message : 'Model discovery failed.', secrets),
            warnings: [],
        };
    }
    const warnings = (result?.warnings ?? []).map((warning) => (0, modelDiscovery_1.redactSecrets)(warning, secrets));
    if (!result || !result.ok) {
        return {
            ok: false,
            errorCode: result?.error?.code ?? 'verify_failed',
            errorMessage: (0, modelDiscovery_1.redactSecrets)(result?.error?.message ?? 'Key verification failed.', secrets),
            warnings,
        };
    }
    let models = (result.models ?? []).map(toProviderModelSpec);
    if (models.length === 0) {
        models = defaultBlueprintModels(blueprint);
        warnings.push('No models returned by discovery; using blueprint defaults.');
    }
    return { ok: true, models, warnings };
}
function applyPostActions(store, item, params) {
    let mutated = false;
    let enabledApplied = false;
    let clearedCount = 0;
    const targetId = item.configProviderId || item.existingProviderId || item.providerId;
    if (params.enable === true && item.disabled) {
        try {
            store.setProviderDisabled(targetId, false);
            item.disabled = false;
            mutated = true;
            enabledApplied = true;
        }
        catch {
            /* best-effort */
        }
    }
    if (params.clearCooldowns === true && item.cooldownKeys.length > 0) {
        const keys = [...item.cooldownKeys];
        try {
            const storeAny = store;
            if (typeof storeAny.clearCooldownsForProvider === 'function') {
                if (storeAny.clearCooldownsForProvider(targetId))
                    clearedCount = keys.length;
            }
            else if (typeof store.setCooldown === 'function') {
                for (const key of keys) {
                    store.setCooldown(key, { until: new Date(0).toISOString(), reason: 'manual_clear' });
                }
                clearedCount = keys.length;
            }
            if (clearedCount > 0) {
                item.coolingDown = false;
                item.cooldownKeys = [];
                mutated = true;
            }
        }
        catch {
            /* best-effort */
        }
    }
    return { mutated, enabledApplied, clearedCount };
}
function summarizeItems(items) {
    return {
        total: items.length,
        configured: items.filter((item) => item.configured).length,
        ready: items.filter((item) => item.keyAvailable && !['failed', 'needs_auth', 'needs_account_id'].includes(item.status)).length,
        needsAuth: items.filter((item) => item.status === 'needs_auth').length,
        needsAccountId: items.filter((item) => item.status === 'needs_account_id').length,
        enrolled: items.filter((item) => item.status === 'enrolled').length,
        updated: items.filter((item) => item.status === 'updated').length,
        verifiedExisting: items.filter((item) => item.result === 'verified_existing').length,
        authStarted: items.filter((item) => item.status === 'auth_started').length,
        failed: items.filter((item) => item.status === 'failed').length,
        skipped: items.filter((item) => item.result === 'skipped').length,
    };
}
/**
 * Discover free-provider readiness from explicit input, environment variables,
 * and existing Hub configuration; when `dryRun !== true`, verify credentials
 * via model discovery and enroll/update them (plus optionally start PKCE auth).
 */
async function runFreeProviderAutoOnboard(params = {}, deps) {
    const dryRun = params.dryRun === true;
    const verify = params.verify !== false;
    const startAuth = params.startAuth === true;
    const plan = buildInternalPlan(deps.store, params, deps);
    const items = plan.items;
    const warnings = [...plan.warnings];
    const errors = [...plan.errors];
    const secretsList = Array.from(plan.secrets);
    const redact = (text) => (0, modelDiscovery_1.redactSecrets)(text || '', secretsList);
    let stateChanged = false;
    if (dryRun) {
        const summary = summarizeItems(items);
        return {
            ok: errors.length === 0 && summary.failed === 0,
            dryRun: true,
            generatedAt: new Date(plan.nowMs).toISOString(),
            summary,
            items: items.map(stripInternal),
            warnings,
            errors,
        };
    }
    for (const item of items) {
        if (item.status === 'needs_account_id' || item.status === 'needs_auth')
            continue;
        if (!item.keyAvailable || !item._key)
            continue;
        const blueprint = item._blueprint;
        const existing = item._existing;
        const targetId = existing?.id || blueprint.id;
        const group = item._group;
        const isExistingKeySource = item.keySource === 'hub_config' && Boolean(existing);
        if (isExistingKeySource) {
            let modelCount = existing?.models?.length ?? 0;
            if (verify) {
                const verified = await verifyCandidate(deps.store, blueprint, item.baseUrl, existing?.api_format || blueprint.apiFormat, item._key, deps, plan.env, secretsList);
                if (!verified.ok) {
                    item.status = 'failed';
                    item.result = 'failed';
                    item.verified = false;
                    if (verified.errorCode)
                        item.errorCode = verified.errorCode;
                    item.errorMessage = redact(verified.errorMessage || 'Key verification failed.');
                    item.warnings.push(...verified.warnings.map(redact));
                    continue;
                }
                item.verified = true;
                modelCount = verified.models?.length ?? modelCount;
                item.warnings.push(...verified.warnings.map(redact));
            }
            else {
                item.verified = false;
            }
            item.status = 'verified_existing';
            item.result = 'verified_existing';
            item.modelCount = modelCount;
            item.configProviderId = targetId;
            if (typeof group === 'string') {
                const grp = ensureProviderInGroup(deps.store, targetId, group);
                item.grouped = grp.grouped;
                if (grp.grouped)
                    item.groupId = group;
                if (grp.changed)
                    stateChanged = true;
            }
            else {
                item.grouped = false;
            }
            const post = applyPostActions(deps.store, item, params);
            if (post.mutated)
                stateChanged = true;
            if (post.enabledApplied || (params.enable === true && !item.disabled))
                item.enabled = true;
            if (post.clearedCount > 0)
                item.cooldownsCleared = post.clearedCount;
            continue;
        }
        let models;
        if (verify) {
            const verified = await verifyCandidate(deps.store, blueprint, item.baseUrl, existing?.api_format || blueprint.apiFormat, item._key, deps, plan.env, secretsList);
            if (!verified.ok) {
                item.status = 'failed';
                item.result = 'failed';
                item.verified = false;
                if (verified.errorCode)
                    item.errorCode = verified.errorCode;
                item.errorMessage = redact(verified.errorMessage || 'Key verification failed.');
                item.warnings.push(...verified.warnings.map(redact));
                continue;
            }
            item.verified = true;
            models = verified.models;
            item.warnings.push(...verified.warnings.map(redact));
        }
        else {
            item.verified = false;
            models = item._row?.models;
        }
        const enroll = enrollFreeProviderConfig({
            store: deps.store,
            blueprint,
            apiKey: item._key,
            baseUrl: item.baseUrl,
            apiFormat: existing?.api_format || blueprint.apiFormat,
            ...(models ? { models } : {}),
            ...(existing ? { existingProviderId: existing.id } : {}),
            group,
            ...(item._row?.label ? { label: item._row.label } : {}),
        });
        if (!enroll.ok) {
            item.status = 'failed';
            item.result = 'failed';
            if (enroll.errorCode)
                item.errorCode = enroll.errorCode;
            item.errorMessage = redact(enroll.errorMessage || 'Failed to enroll provider configuration.');
            continue;
        }
        item.status = enroll.action === 'added' ? 'enrolled' : 'updated';
        item.result = item.status;
        item.configProviderId = enroll.providerId;
        item.modelCount = enroll.modelCount;
        item.grouped = enroll.grouped;
        if (enroll.groupId)
            item.groupId = enroll.groupId;
        stateChanged = true;
        const post = applyPostActions(deps.store, item, params);
        if (post.mutated)
            stateChanged = true;
        if (post.enabledApplied || (params.enable === true && !item.disabled))
            item.enabled = true;
        if (post.clearedCount > 0)
            item.cooldownsCleared = post.clearedCount;
    }
    if (startAuth) {
        for (const item of items) {
            if (item.status !== 'needs_auth' || item.action !== 'start_oauth')
                continue;
            const blueprint = item._blueprint;
            if (!deps.freeProviderAuth) {
                item.status = 'failed';
                item.result = 'failed';
                item.errorCode = 'free_auth_unavailable';
                item.errorMessage = 'Free-provider auth manager is unavailable.';
                continue;
            }
            try {
                const started = await deps.freeProviderAuth.start(blueprint.id);
                if (started.ok && started.session) {
                    item.status = 'auth_started';
                    item.result = 'auth_started';
                    item.sessionId = started.session.sessionId;
                    item.expiresAt = started.session.expiresAt;
                    if (typeof started.openUrl === 'string' && started.openUrl.startsWith('https://')) {
                        item.openUrl = started.openUrl;
                    }
                    stateChanged = true;
                }
                else if (started.errorCode === 'auth_busy') {
                    item.status = 'needs_auth';
                    item.result = 'needs_auth';
                    item.errorCode = 'auth_busy';
                    item.errorMessage = 'Another provider sign-in is already active. Finish or cancel it first.';
                    if (started.session?.sessionId)
                        item.sessionId = started.session.sessionId;
                    warnings.push(`${blueprint.id}: another provider sign-in is already active`);
                }
                else {
                    item.status = 'failed';
                    item.result = 'failed';
                    item.errorCode = started.errorCode || 'auth_start_failed';
                    item.errorMessage = redact(started.errorCode === 'auth_not_supported'
                        ? 'This provider does not support OAuth sign-in.'
                        : 'Failed to start provider sign-in.');
                }
            }
            catch (error) {
                item.status = 'failed';
                item.result = 'failed';
                item.errorCode = 'auth_start_failed';
                item.errorMessage = redact(error instanceof Error ? error.message : 'Failed to start provider sign-in.');
            }
        }
    }
    if (stateChanged && typeof deps.broadcastState === 'function') {
        try {
            deps.broadcastState();
        }
        catch {
            /* state broadcast is best-effort */
        }
    }
    const summary = summarizeItems(items);
    return {
        ok: errors.length === 0 && summary.failed === 0,
        dryRun: false,
        generatedAt: new Date(plan.nowMs).toISOString(),
        summary,
        items: items.map(stripInternal),
        warnings,
        errors,
    };
}
//# sourceMappingURL=freeProviderOnboarding.js.map