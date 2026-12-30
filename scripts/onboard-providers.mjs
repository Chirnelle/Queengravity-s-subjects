#!/usr/bin/env node
/**
 * REQ-063 — Free-provider auto-onboarding CLI.
 *
 * Connects to the local Hub (runtime.json in <data-dir>/hub/runtime.json) and
 * discovers, verifies, and enrolls the 19 built-in free API provider blueprints
 * (REQ-052) from existing Hub config, environment variables, or stdin/file rows.
 *
 * Security:
 * - Loopback only (127.0.0.1) using the runtime token; token/keys are never printed.
 * - Only https external launch URLs are opened.
 * - Supports both the new /_hub/free-pool/onboard endpoint and a legacy fallback
 *   for older live Hubs (free-pool blueprints/status + auth/start+submit +
 *   discover-models + provider-groups).
 *
 * Usage:
 *   node scripts/onboard-providers.mjs --dry-run [--json]
 *   printf 'groq_free=...\n' | node scripts/onboard-providers.mjs --stdin
 *   node scripts/onboard-providers.mjs --provider opencode_go
 *   node scripts/onboard-providers.mjs --start-auth openrouter_free --wait-seconds 180
 */
import { spawn } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

const MAX_INPUT_BYTES = 256 * 1024;
const DEFAULT_ACCOUNT_ID_PATTERN = '^[a-fA-F0-9]{32}$';
const TERMINAL_AUTH_PHASES = new Set(['enrolled', 'failed', 'cancelled', 'timed_out']);

const FREE_PROVIDER_ENV_VARS = {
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

const FREE_PROVIDER_ACCOUNT_ID_ENV_VARS = ['CLOUDFLARE_ACCOUNT_ID', 'CF_ACCOUNT_ID'];

const FREE_PROVIDER_ALIASES = {
  opencode_go: 'opencode_go',
  openrouter: 'openrouter_free',
  groq: 'groq_free',
  cerebras: 'cerebras_free',
  sambanova: 'sambanova_free',
  github: 'github_models',
  github_models: 'github_models',
  cloudflare: 'cloudflare_workers_ai',
  cloudflare_workers: 'cloudflare_workers_ai',
  huggingface: 'huggingface_router',
  hf: 'huggingface_router',
  mistral: 'mistral_free',
  siliconflow: 'siliconflow_free',
  zai: 'zai_anthropic',
  z_ai: 'zai_anthropic',
  modelscope: 'modelscope_free',
  kilo: 'kilo_gateway',
  vercel: 'vercel_ai_gateway',
  meganova: 'meganova_free',
  ovh: 'ovh_ai_endpoints',
  freeai: 'freeai_free',
  google: 'google_gemini',
  gemini: 'google_gemini',
  nvidia: 'nvidia_nim',
  nim: 'nvidia_nim',
};

function usageError(message) {
  process.stderr.write(`onboard-providers: ${message}\n`);
  process.exit(2);
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: node scripts/onboard-providers.mjs [options]',
      '',
      'Discover, verify, and enroll the 19 built-in free API providers into the local Hub.',
      '',
      'Options:',
      '  --data-dir <dir>         Antigravity data dir (default: ~/.gemini/antigravity)',
      '  --runtime-file <path>    Hub runtime.json path (default: <data-dir>/hub/runtime.json)',
      '  --provider <id[,id]>     Limit to specific blueprint ids/aliases (repeatable)',
      '  --all                    Include all 19 blueprints (default when no provider filter)',
      '  --dry-run                Show the onboarding plan without verifying or writing',
      '  --json                   Print machine-readable JSON (never includes secrets)',
      '  --stdin                  Read provider=API_KEY rows from stdin',
      '  --input-file <path|->    Read rows from a file (use - for stdin)',
      '  --input <text>           Provide inline rows (prefer --stdin / --input-file)',
      '  --start-auth [ids]       Start official PKCE sign-in (e.g. openrouter_free)',
      '  --wait-seconds <n>       Poll sign-in status up to n seconds (0-600, default 0)',
      '  --no-open                Do not open the browser for sign-in/console URLs',
      '  --no-env                 Do not read API keys from environment variables',
      '  --no-verify              Skip model verification (new Hub endpoint only)',
      '  --no-existing            Do not inspect existing Hub provider config',
      '  --enable                 Enable verified/enrolled providers that were disabled',
      '  --clear-cooldowns        Clear active cooldowns for verified/enrolled providers',
      '  --group <id>             Target provider group (default: free-pool)',
      '  --no-group               Do not add providers to a group',
      '  -h, --help               Show this help',
      '',
      'Input row formats: provider=API_KEY, provider: API_KEY, JSON/JSONL,',
      'or CSV/pipe rows: provider,API_KEY[,accountIdOrBaseUrl[,group]].',
    ].join('\n') + '\n',
  );
}

function splitIds(value) {
  return String(value || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

function parseArgs(argv) {
  const opts = {
    dataDir: path.join(homedir(), '.gemini', 'antigravity'),
    runtimeFile: '',
    providerIds: [],
    startAuth: false,
    waitSeconds: 0,
    open: true,
    useEnv: true,
    useExisting: true,
    verify: true,
    dryRun: false,
    json: false,
    stdin: false,
    inputFile: '',
    inputParts: [],
    enable: false,
    clearCooldowns: false,
    group: 'free-pool',
    addToGroup: true,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    const value = () => {
      if (inline !== undefined) return inline;
      if (i + 1 >= argv.length) usageError(`missing value for ${arg}`);
      return argv[++i];
    };
    switch (flag) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--data-dir':
        opts.dataDir = value();
        break;
      case '--runtime-file':
        opts.runtimeFile = value();
        break;
      case '--provider':
        opts.providerIds.push(...splitIds(value()));
        break;
      case '--all':
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--json':
        opts.json = true;
        break;
      case '--stdin':
        opts.stdin = true;
        break;
      case '--input-file':
        opts.inputFile = value();
        break;
      case '--input':
        opts.inputParts.push(value());
        break;
      case '--start-auth': {
        opts.startAuth = true;
        if (inline !== undefined) {
          if (inline) opts.providerIds.push(...splitIds(inline));
        } else if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
          opts.providerIds.push(...splitIds(argv[++i]));
        }
        break;
      }
      case '--wait-seconds': {
        const parsed = Number(value());
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 600) {
          usageError('--wait-seconds must be a number between 0 and 600');
        }
        opts.waitSeconds = Math.floor(parsed);
        break;
      }
      case '--no-open':
        opts.open = false;
        break;
      case '--no-env':
        opts.useEnv = false;
        break;
      case '--no-verify':
        opts.verify = false;
        break;
      case '--no-existing':
        opts.useExisting = false;
        break;
      case '--enable':
        opts.enable = true;
        break;
      case '--clear-cooldowns':
        opts.clearCooldowns = true;
        break;
      case '--group': {
        const group = value().trim();
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(group)) {
          usageError('--group must match [A-Za-z0-9_-]{1,64}');
        }
        opts.group = group;
        break;
      }
      case '--no-group':
        opts.addToGroup = false;
        break;
      default:
        usageError(`unknown option: ${flag}`);
    }
  }
  opts.providerIds = Array.from(new Set(opts.providerIds));
  return opts;
}

function readStdinText() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      if (data.length + chunk.length > MAX_INPUT_BYTES) {
        reject(new Error('stdin input is too large'));
        process.stdin.destroy();
        return;
      }
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => reject(new Error('failed to read stdin')));
  });
}

async function readRawInput(opts) {
  const parts = [];
  for (const part of opts.inputParts) {
    if (part) parts.push(part);
  }
  if (opts.inputFile) {
    if (opts.inputFile === '-') {
      const text = await readStdinText();
      if (text) parts.push(text);
    } else {
      let st;
      try {
        st = lstatSync(opts.inputFile);
      } catch {
        throw new Error('input file not found');
      }
      if (!st.isFile()) throw new Error('input path is not a regular file');
      if (st.size > MAX_INPUT_BYTES) throw new Error('input file is too large');
      const text = readFileSync(opts.inputFile, 'utf8');
      if (text) parts.push(text);
    }
  }
  if (opts.stdin) {
    const text = await readStdinText();
    if (text) parts.push(text);
  }
  if (parts.length === 0) return undefined;
  return parts.join('\n');
}

function loadRuntime(opts) {
  const file = opts.runtimeFile
    ? path.resolve(opts.runtimeFile)
    : path.join(opts.dataDir, 'hub', 'runtime.json');
  let st;
  try {
    st = lstatSync(file);
  } catch {
    throw new Error(`Hub runtime file not found: ${file}`);
  }
  if (!st.isFile()) throw new Error('Hub runtime path is not a regular file');
  if (st.size > 8192) throw new Error('Hub runtime file is unexpectedly large');
  let info;
  try {
    info = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('Hub runtime file is not valid JSON');
  }
  const port = Number(info && info.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Hub runtime file has an invalid port');
  }
  if (typeof info?.token !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(info.token)) {
    throw new Error('Hub runtime file is missing a valid token');
  }
  return { file, baseUrl: `http://127.0.0.1:${port}`, token: info.token };
}

async function hubFetch(runtime, pathname, options = {}) {
  const method = options.method || 'GET';
  const timeoutMs = options.timeoutMs || 20000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { authorization: `Bearer ${runtime.token}` };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(runtime.baseUrl + pathname, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: controller.signal,
    });
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, ok: res.ok, json, text };
  } catch (error) {
    const reason = error && error.name === 'AbortError' ? 'timed out' : 'failed';
    throw new Error(`Hub request ${method} ${pathname} ${reason}`);
  } finally {
    clearTimeout(timer);
  }
}

function stripQuotes(value) {
  const text = String(value ?? '').trim();
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1).trim();
  }
  return text;
}

function normalizeId(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function matchBlueprint(candidate, blueprints) {
  const normalized = normalizeId(candidate);
  if (!normalized) return undefined;
  const direct = blueprints.find((bp) => normalizeId(bp.id) === normalized);
  if (direct) return direct;
  const alias = FREE_PROVIDER_ALIASES[normalized];
  if (alias) return blueprints.find((bp) => normalizeId(bp.id) === normalizeId(alias));
  const byLabel = blueprints.find((bp) => normalizeId(bp.label) === normalized);
  return byLabel;
}

function trimUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractAccountId(template, candidate) {
  if (!template || !template.includes('{accountId}') || !candidate) return '';
  const [prefix, ...rest] = template.split('{accountId}');
  const suffix = rest.join('{accountId}').replace(/\/+$/, '');
  const re = new RegExp(`^${escapeRegExp(trimUrl(prefix))}([^/?#]+)${escapeRegExp(suffix)}/?$`, 'i');
  const match = re.exec(trimUrl(candidate));
  return match ? match[1] : '';
}

function baseUrlMatchesBlueprint(template, candidate) {
  if (!template || !candidate) return false;
  if (template.includes('{accountId}')) return Boolean(extractAccountId(template, candidate));
  return trimUrl(template).toLowerCase() === trimUrl(candidate).toLowerCase();
}

function collectSecretsFromKnownEnv(secrets) {
  for (const names of Object.values(FREE_PROVIDER_ENV_VARS)) {
    for (const name of names) {
      const value = process.env[name];
      if (typeof value === 'string' && value.trim().length >= 4) secrets.add(value.trim());
    }
  }
}

function collectSecretsFromRawInput(rawInput, secrets) {
  if (!rawInput) return;
  if (typeof rawInput !== 'string') return;
  const trimmed = rawInput.trim();
  if (!trimmed) return;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const walk = (value) => {
        if (Array.isArray(value)) {
          value.forEach(walk);
        } else if (value && typeof value === 'object') {
          for (const [key, entry] of Object.entries(value)) {
            if (/^(apiKey|api_key|key|token)$/i.test(key) && typeof entry === 'string' && entry.trim().length >= 4) {
              secrets.add(entry.trim());
            } else if (entry && typeof entry === 'object') {
              walk(entry);
            } else if (typeof entry === 'string' && entry.trim().length >= 8 && !/^https?:\/\//i.test(entry.trim()) && !/^[A-Za-z0-9_-]+$/.test(key)) {
              secrets.add(entry.trim());
            }
          }
        }
      };
      walk(parsed);
    } catch {
      /* invalid JSON: fall through to line scraping */
    }
  }
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const sep = /^([^=:,\t|]+?)\s*[=:]\s*(.+)$/.exec(line);
    if (sep) {
      const value = stripQuotes(sep[2]);
      if (value.length >= 4 && !/^https?:\/\//i.test(value)) secrets.add(value);
      continue;
    }
    const cols = line.split(/[,\t|]/).map((part) => stripQuotes(part));
    if (cols.length >= 2) {
      const key = cols[1];
      if (key && key.length >= 4 && !/^https?:\/\//i.test(key)) secrets.add(key);
    }
  }
}

function makeRedactor(secrets) {
  const list = Array.from(secrets)
    .filter((s) => typeof s === 'string' && s.length >= 4)
    .sort((a, b) => b.length - a.length);
  const redact = (value) => {
    let text = String(value ?? '');
    for (const secret of list) {
      if (secret && text.includes(secret)) text = text.split(secret).join('***');
    }
    return text;
  };
  const sanitize = (value) => {
    if (typeof value === 'string') return redact(value);
    if (Array.isArray(value)) return value.map(sanitize);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [key, entry] of Object.entries(value)) {
        if (/^(apiKey|api_key|token|_key)$/.test(key)) continue;
        out[key] = sanitize(entry);
      }
      return out;
    }
    return value;
  };
  return { redact, sanitize };
}

/**
 * Parse onboarding rows for the legacy fallback (mirrors freeProviderOnboarding.ts).
 */
function parseInputRows(rawInput, blueprints, errors) {
  const rawRows = [];
  const secrets = new Set();
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed) return { rows: [], errors, secrets: [] };
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return { rows: [], errors: ['Invalid JSON input'], secrets: [] };
      }
      if (Array.isArray(parsed)) {
        parsed.forEach((entry, idx) => {
          if (entry && typeof entry === 'object' && !Array.isArray(entry)) rawRows.push({ row: entry, rowNo: idx + 1 });
          else errors.push(`Row ${idx + 1}: expected an object`);
        });
      } else if (parsed && typeof parsed === 'object') {
        const keys = Object.keys(parsed);
        const looksLikeRow = keys.some((key) =>
          ['providerId', 'blueprintId', 'id', 'apiKey', 'api_key', 'key', 'token'].includes(key),
        );
        if (looksLikeRow) {
          rawRows.push({ row: parsed, rowNo: 1 });
        } else {
          for (const [key, entry] of Object.entries(parsed)) {
            const rowNo = rawRows.length + 1;
            if (typeof entry === 'string') rawRows.push({ row: { providerId: key, apiKey: entry }, rowNo });
            else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
              rawRows.push({ row: { providerId: key, ...entry }, rowNo });
            } else {
              errors.push(`Row ${rowNo}: expected an object`);
            }
          }
        }
      }
    } else {
      trimmed.split(/\r?\n/).forEach((rawLine, idx) => {
        const rowNo = idx + 1;
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || line.startsWith('//')) return;
        if (line.startsWith('{') && line.endsWith('}')) {
          try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              rawRows.push({ row: parsed, rowNo });
              return;
            }
          } catch {
            errors.push(`Line ${rowNo}: invalid JSON row`);
            return;
          }
        }
        const emptyMatch =
          /^([^=,\t|]+?)\s*=\s*$/.exec(line) || /^([^=,\t|]+)\s*:\s*$/.exec(line);
        if (emptyMatch) {
          rawRows.push({ row: { providerId: stripQuotes(emptyMatch[1]) }, rowNo });
          return;
        }
        const sepMatch =
          /^([^=,\t|]+?)\s*=\s*(.+)$/.exec(line) ||
          /^([^=,\t|]+)\s*:\s*(.+)$/.exec(line);
        if (sepMatch) {
          rawRows.push({
            row: { providerId: stripQuotes(sepMatch[1]), apiKey: stripQuotes(sepMatch[2]) },
            rowNo,
          });
          return;
        }
        const cols = line.split(/[,\t|]/).map((part) => stripQuotes(part));
        if (cols.length === 1) {
          rawRows.push({ row: { providerId: cols[0] }, rowNo });
          return;
        }
        const [id, apiKey, third, group] = cols;
        rawRows.push({
          row: {
            providerId: id,
            ...(apiKey ? { apiKey } : {}),
            ...(third ? (third.startsWith('http') ? { baseUrl: third } : { accountId: third }) : {}),
            ...(group ? { group } : {}),
          },
          rowNo,
        });
      });
    }
  } else if (Array.isArray(rawInput)) {
    rawInput.forEach((row, idx) => {
      if (row && typeof row === 'object' && !Array.isArray(row)) rawRows.push({ row, rowNo: idx + 1 });
      else errors.push(`Row ${idx + 1}: expected an object`);
    });
  }

  const byBlueprint = new Map();
  for (const { row, rowNo } of rawRows) {
    const rawId = String(row.providerId || row.blueprintId || row.id || '').trim();
    if (!rawId) {
      errors.push(`Row ${rowNo}: missing provider id`);
      continue;
    }
    const bp = matchBlueprint(rawId, blueprints);
    if (!bp) {
      errors.push(`Row ${rowNo}: unknown provider`);
      continue;
    }
    const rawKey = row.apiKey ?? row.api_key ?? row.key ?? row.token;
    if (rawKey !== undefined && typeof rawKey !== 'string') {
      errors.push(`Row ${rowNo} (${bp.id}): invalid API key`);
      continue;
    }
    const apiKey = typeof rawKey === 'string' ? stripQuotes(rawKey) : '';
    if (apiKey) {
      if (apiKey.length > 8192) {
        errors.push(`Row ${rowNo} (${bp.id}): API key is too long`);
        continue;
      }
      secrets.add(apiKey);
    }
    let accountId = '';
    const rawAccount = row.accountId ?? row.account_id;
    if (rawAccount !== undefined) {
      if (typeof rawAccount !== 'string') {
        errors.push(`Row ${rowNo} (${bp.id}): invalid accountId`);
        continue;
      }
      const trimmedAccount = stripQuotes(rawAccount);
      if (trimmedAccount.length > 128) {
        errors.push(`Row ${rowNo} (${bp.id}): invalid accountId`);
        continue;
      }
      accountId = trimmedAccount;
    }
    let baseUrl = '';
    const rawBaseUrl = row.baseUrl ?? row.base_url;
    if (rawBaseUrl !== undefined) {
      if (typeof rawBaseUrl !== 'string') {
        errors.push(`Row ${rowNo} (${bp.id}): invalid baseUrl`);
        continue;
      }
      const trimmedBase = stripQuotes(rawBaseUrl);
      if (trimmedBase) {
        const check = trimmedBase.includes('{accountId}')
          ? trimmedBase.replace('{accountId}', '0'.repeat(32))
          : trimmedBase;
        if (!/^https:\/\//i.test(check)) {
          errors.push(`Row ${rowNo} (${bp.id}): baseUrl must be an https URL`);
          continue;
        }
        baseUrl = trimUrl(trimmedBase);
      }
    }
    let group = '';
    if (row.group !== undefined) {
      if (typeof row.group !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(row.group.trim())) {
        errors.push(`Row ${rowNo} (${bp.id}): invalid group`);
        continue;
      }
      group = row.group.trim();
    }
    byBlueprint.set(bp.id, {
      providerId: bp.id,
      blueprintId: bp.id,
      ...(apiKey ? { apiKey } : {}),
      ...(accountId ? { accountId } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(group ? { group } : {}),
    });
  }
  return { rows: Array.from(byBlueprint.values()), errors, secrets: Array.from(secrets) };
}

function computeSummary(items) {
  const count = (fn) => items.filter(fn).length;
  return {
    total: items.length,
    configured: count((item) => item.configured),
    ready: count((item) => item.keyAvailable && !['failed', 'needs_auth', 'needs_account_id'].includes(item.status)),
    needsAuth: count((item) => item.status === 'needs_auth'),
    needsAccountId: count((item) => item.status === 'needs_account_id'),
    enrolled: count((item) => item.status === 'enrolled'),
    updated: count((item) => item.status === 'updated'),
    verifiedExisting: count((item) => item.result === 'verified_existing'),
    authStarted: count((item) => item.status === 'auth_started'),
    failed: count((item) => item.status === 'failed'),
    skipped: count((item) => item.result === 'skipped'),
  };
}

function openExternalUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('https://')) return;
  let command;
  let args;
  if (process.platform === 'darwin') {
    command = 'open';
    args = [url];
  } else if (process.platform === 'win32') {
    command = 'cmd';
    args = ['/c', 'start', '', url];
  } else {
    command = 'xdg-open';
    args = [url];
  }
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* best-effort browser launch */
  }
}

function applyAuthSessionToItem(item, session) {
  if (!session || typeof session !== 'object') return false;
  const phase = String(session.phase || '');
  if (phase === 'enrolled') {
    item.status = item.configured ? 'updated' : 'enrolled';
    item.result = item.status;
    item.configProviderId = session.providerId || item.existingProviderId || item.providerId;
    if (typeof session.modelCount === 'number') item.modelCount = session.modelCount;
    item.grouped = true;
    item.groupId = item.groupId || item.defaultGroup || 'free-pool';
    delete item.errorCode;
    delete item.errorMessage;
    return true;
  }
  if (phase === 'failed' || phase === 'cancelled' || phase === 'timed_out') {
    item.status = 'failed';
    item.result = 'failed';
    item.errorCode = session.errorCode || phase;
    item.errorMessage = session.errorMessage || `Sign-in ${phase.replace('_', ' ')}.`;
    return true;
  }
  return false;
}

async function pollAuthStatus(runtime, waitSeconds, sessionId, secrets) {
  const deadline = Date.now() + Math.max(0, waitSeconds) * 1000;
  let lastSession = null;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const res = await hubFetch(runtime, '/_hub/free-pool/auth/status', {
      timeoutMs: Math.max(1000, Math.min(10000, remaining)),
    });
    if (res.ok && res.json?.session) {
      const session = res.json.session;
      if (!sessionId || session.sessionId === sessionId) {
        lastSession = session;
        if (TERMINAL_AUTH_PHASES.has(String(session.phase || ''))) return session;
      }
    }
    const sleepMs = Math.min(1000, Math.max(0, deadline - Date.now()));
    if (sleepMs > 0) await new Promise((resolve) => setTimeout(resolve, sleepMs));
  }
  return lastSession;
}

async function resolveAuthStartedItems(runtime, report, opts, secrets) {
  for (const item of report.items) {
    if (item.status !== 'auth_started') continue;
    if (typeof item.openUrl === 'string' && item.openUrl.startsWith('https://') && opts.open) {
      openExternalUrl(item.openUrl);
    }
    if (opts.waitSeconds > 0 && item.sessionId) {
      const session = await pollAuthStatus(runtime, opts.waitSeconds, item.sessionId, secrets);
      if (session && TERMINAL_AUTH_PHASES.has(String(session.phase || ''))) {
        const changed = applyAuthSessionToItem(item, session);
        if (changed && session.phase === 'enrolled') {
          item.sessionId = session.sessionId || item.sessionId;
        } else if (changed && session.errorMessage) {
          item.errorMessage = session.errorMessage;
        }
      }
    }
  }
  report.summary = computeSummary(report.items);
  report.ok = report.errors.length === 0 && report.summary.failed === 0;
  return report;
}

async function resolveExistingProvider(runtime, blueprint, poolProviders, visibleProviders) {
  const bpNorm = normalizeId(blueprint.id);
  for (const entry of poolProviders) {
    const entryNorm = normalizeId(entry.id);
    if (entryNorm === bpNorm || normalizeId(FREE_PROVIDER_ALIASES[entryNorm] || '') === bpNorm) {
      return {
        pool: entry,
        visible: visibleProviders.find((provider) => provider.id === entry.id),
      };
    }
  }
  for (const entry of poolProviders) {
    if (normalizeId(entry.label) === normalizeId(blueprint.label)) {
      return {
        pool: entry,
        visible: visibleProviders.find((provider) => provider.id === entry.id),
      };
    }
  }
  for (const visible of visibleProviders) {
    if (visible.baseUrl && baseUrlMatchesBlueprint(blueprint.baseUrl, visible.baseUrl)) {
      return {
        pool: poolProviders.find((entry) => entry.id === visible.id),
        visible,
      };
    }
  }
  return {};
}

async function addProviderToGroup(runtime, groupId, providerId, poolGroups, explicitGroups, secrets) {
  const { sanitize } = makeRedactor(secrets);
  const explicit = explicitGroups.find((group) => String(group.id) === groupId);
  const merged = Array.from(
    new Set([
      ...(Array.isArray(explicit?.providerIds) ? explicit.providerIds : []),
      ...(Array.isArray(poolGroups?.[groupId]) ? poolGroups[groupId] : []),
      providerId,
    ]),
  );
  const res = await hubFetch(runtime, '/_hub/provider-groups', {
    method: 'POST',
    body: {
      id: groupId,
      ...(explicit?.name ? { name: explicit.name } : groupId === 'free-pool' ? { name: 'Free Pool' } : {}),
      providerIds: merged,
    },
  });
  if (!res.ok || res.json?.ok === false) {
    return { grouped: false, error: sanitize(res.json?.error || 'group_update_failed') };
  }
  return { grouped: true };
}

async function runLegacyOnboard(runtime, opts, rawInput) {
  const [bpRes, statusRes, stateRes, groupsRes] = await Promise.all([
    hubFetch(runtime, '/_hub/free-pool/blueprints'),
    hubFetch(runtime, '/_hub/free-pool/status'),
    hubFetch(runtime, '/_hub/state'),
    hubFetch(runtime, '/_hub/provider-groups'),
  ]);
  if (!bpRes.ok || !Array.isArray(bpRes.json?.blueprints)) {
    throw new Error('Hub does not expose free-provider blueprints');
  }
  if (!statusRes.ok || !statusRes.json?.pool) {
    throw new Error('Hub does not expose free-pool status');
  }
  const blueprints = bpRes.json.blueprints;
  const pool = statusRes.json.pool;
  const poolProviders = Array.isArray(pool.providers) ? pool.providers : [];
  const poolGroups = pool.groups && typeof pool.groups === 'object' ? pool.groups : {};
  const visibleProviders = Array.isArray(stateRes.json?.providers) ? stateRes.json.providers : [];
  const state = stateRes.json?.state && typeof stateRes.json.state === 'object' ? stateRes.json.state : {};
  const disabledSet = new Set(Array.isArray(state.disabledProviders) ? state.disabledProviders : []);
  const explicitGroups = Array.isArray(groupsRes.json?.groups) ? groupsRes.json.groups : [];

  const warnings = [];
  const errors = [];
  const secrets = new Set();
  collectSecretsFromRawInput(rawInput, secrets);
  const parsed = rawInput
    ? parseInputRows(rawInput, blueprints, errors)
    : { rows: [], errors: [], secrets: [] };
  parsed.secrets.forEach((secret) => secrets.add(secret));
  const rowByBlueprint = new Map(parsed.rows.map((row) => [row.blueprintId, row]));

  let selected = blueprints;
  if (opts.providerIds.length > 0) {
    const selectedIds = new Set();
    opts.providerIds.forEach((rawId, idx) => {
      const bp = matchBlueprint(rawId, blueprints);
      if (!bp) warnings.push(`Ignored unknown provider id at position ${idx + 1}`);
      else selectedIds.add(bp.id);
    });
    selected = blueprints.filter((bp) => selectedIds.has(bp.id));
  }

  const envAccountId =
    opts.useEnv
      ? FREE_PROVIDER_ACCOUNT_ID_ENV_VARS.map((name) => process.env[name]).find((value) => value && value.trim()) || ''
      : '';

  const items = [];
  for (const bp of selected) {
    const requiresAccount =
      String(bp.baseUrl || '').includes('{accountId}') ||
      Boolean(Array.isArray(bp.authSpec?.extraFields) && bp.authSpec.extraFields.some((f) => f.key === 'accountId'));
    const existing = opts.useExisting
      ? await resolveExistingProvider(runtime, bp, poolProviders, visibleProviders)
      : {};
    const existingId = existing.visible?.id || existing.pool?.id;
    const actualId = existingId || bp.id;
    const row = rowByBlueprint.get(bp.id);

    let accountId = row?.accountId || '';
    if (!accountId && existing.visible?.baseUrl) {
      accountId = extractAccountId(bp.baseUrl, existing.visible.baseUrl);
    }
    if (!accountId && row?.baseUrl) accountId = extractAccountId(bp.baseUrl, row.baseUrl);
    if (!accountId && requiresAccount && envAccountId) accountId = envAccountId.trim();

    let accountIdValid;
    if (requiresAccount) {
      const pattern =
        bp.authSpec?.extraFields?.find?.((field) => field.key === 'accountId')?.pattern ||
        DEFAULT_ACCOUNT_ID_PATTERN;
      if (!accountId) {
        accountIdValid = false;
      } else {
        try {
          accountIdValid =
            new RegExp(pattern).test(accountId) ||
            Boolean(existing.visible?.baseUrl && extractAccountId(bp.baseUrl, existing.visible.baseUrl) === accountId);
        } catch {
          accountIdValid = /^[a-fA-F0-9]{32}$/.test(accountId);
        }
      }
    }

    let resolvedBaseUrl = trimUrl(bp.baseUrl);
    if (row?.baseUrl) {
      resolvedBaseUrl = row.baseUrl.includes('{accountId}') && accountId
        ? row.baseUrl.replace('{accountId}', accountId)
        : row.baseUrl;
    } else if (bp.baseUrl.includes('{accountId}')) {
      if (accountId && accountIdValid) resolvedBaseUrl = bp.baseUrl.replace('{accountId}', accountId);
      else if (existing.visible?.baseUrl && !existing.visible.baseUrl.includes('{accountId}')) {
        resolvedBaseUrl = trimUrl(existing.visible.baseUrl);
      }
    } else if (existing.visible?.baseUrl && !existing.visible.baseUrl.includes('{accountId}')) {
      resolvedBaseUrl = trimUrl(existing.visible.baseUrl);
    }

    let apiKey = '';
    let keySource = 'none';
    let envVarName = '';
    if (row?.apiKey) {
      apiKey = row.apiKey;
      keySource = 'input';
    } else if (opts.useEnv) {
      for (const name of FREE_PROVIDER_ENV_VARS[bp.id] || []) {
        const value = process.env[name];
        if (typeof value === 'string' && value.trim()) {
          apiKey = value.trim();
          keySource = 'env';
          envVarName = name;
          secrets.add(apiKey);
          break;
        }
      }
    }
    const configured = Boolean(existing.pool || existing.visible);
    if (!apiKey && configured) keySource = 'hub_config';

    let status;
    let action;
    let errorCode;
    let errorMessage;
    if (requiresAccount && (!accountId || !accountIdValid || resolvedBaseUrl.includes('{accountId}'))) {
      status = 'needs_account_id';
      action = 'need_account_id';
      if (accountId && !accountIdValid) {
        errorCode = 'account_id_invalid';
        errorMessage = 'Account ID does not match the required format.';
      }
    } else if (apiKey) {
      status = 'ready';
      action = 'verify_and_enroll';
    } else if (configured) {
      status = 'configured';
      action = 'verify_existing';
    } else {
      status = 'needs_auth';
      action = bp.authSpec?.kind === 'oauth_pkce_loopback' ? 'start_oauth' : 'open_console';
    }

    const disabled = Boolean(existing.pool?.disabled) || disabledSet.has(actualId);
    const coolingDown = Boolean(existing.pool?.coolingDown);
    items.push({
      providerId: bp.id,
      blueprintId: bp.id,
      label: bp.label,
      configured,
      ...(existingId ? { existingProviderId: existingId } : {}),
      status,
      action,
      apiFormat: bp.apiFormat,
      protocol: bp.protocol,
      baseUrl: resolvedBaseUrl,
      defaultGroup: bp.defaultGroup || 'free-pool',
      tierKind: bp.tierKind,
      noCardRequired: bp.noCardRequired !== false,
      requiresAccountId: requiresAccount,
      hasAccountId: Boolean(accountId),
      ...(requiresAccount ? { accountIdValid } : {}),
      keyAvailable: Boolean(apiKey) || configured,
      keySource,
      envVars: Array.from(
        new Set([
          ...(FREE_PROVIDER_ENV_VARS[bp.id] || []),
          ...(Array.isArray(existing.visible?.envRefNames) ? existing.visible.envRefNames : []),
        ]),
      ),
      ...(envVarName ? { envVarName } : {}),
      ...(bp.authSpec?.kind ? { authKind: bp.authSpec.kind } : {}),
      ...(/^https:\/\//i.test(String(bp.authSpec?.consoleUrl || '')) ? { consoleUrl: bp.authSpec.consoleUrl } : {}),
      steps: Array.isArray(bp.authSpec?.steps) ? [...bp.authSpec.steps] : [],
      disabled,
      coolingDown,
      cooldownKeys: coolingDown ? [actualId] : [],
      ...(errorCode ? { errorCode } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      warnings: [],
      result: status === 'needs_auth' ? 'needs_auth' : status === 'needs_account_id' ? 'needs_account_id' : 'planned',
    });
  }

  const report = {
    ok: errors.length === 0,
    dryRun: opts.dryRun === true,
    generatedAt: new Date().toISOString(),
    mode: 'legacy',
    summary: computeSummary(items),
    items,
    warnings,
    errors,
  };
  if (opts.dryRun) return { report, secrets, runtimeState: { poolGroups, explicitGroups } };

  const targetGroup =
    opts.addToGroup === false ? null : opts.group && /^[A-Za-z0-9_-]{1,64}$/.test(opts.group) ? opts.group : 'free-pool';

  for (const item of items) {
    if (item.status === 'needs_account_id' || item.status === 'needs_auth') continue;
    const bp = blueprints.find((entry) => entry.id === item.blueprintId);
    const existing = opts.useExisting
      ? await resolveExistingProvider(runtime, bp, poolProviders, visibleProviders)
      : {};
    const existingId = existing.visible?.id || existing.pool?.id;
    const actualId = existingId || bp.id;
    const row = rowByBlueprint.get(bp.id);
    const itemGroup = row?.group || targetGroup;

    if (item.status === 'configured') {
      let verifyResult;
      try {
        verifyResult = await hubFetch(runtime, '/_hub/provider/discover-models', {
          method: 'POST',
          body: { providerId: actualId, kind: 'api' },
          timeoutMs: 30000,
        });
      } catch (error) {
        item.status = 'failed';
        item.result = 'failed';
        item.errorCode = 'verify_failed';
        item.errorMessage = error instanceof Error ? error.message : 'Verification failed.';
        continue;
      }
      if (!verifyResult.ok || verifyResult.json?.ok === false) {
        item.status = 'failed';
        item.result = 'failed';
        item.verified = false;
        item.errorCode = verifyResult.json?.error || verifyResult.json?.code || 'verify_failed';
        item.errorMessage = verifyResult.json?.message || 'Key verification failed.';
        continue;
      }
      item.status = 'verified_existing';
      item.result = 'verified_existing';
      item.verified = true;
      item.configProviderId = actualId;
      item.modelCount = Array.isArray(verifyResult.json?.models)
        ? verifyResult.json.models.length
        : item.modelCount || 0;
      if (itemGroup) {
        try {
          const grouped = await addProviderToGroup(
            runtime,
            itemGroup,
            actualId,
            poolGroups,
            explicitGroups,
            secrets,
          );
          item.grouped = grouped.grouped;
          if (grouped.grouped) item.groupId = itemGroup;
        } catch {
          item.grouped = false;
        }
      }
    } else if (item.status === 'ready' && (row?.apiKey || item.envVarName)) {
      const apiKey = row?.apiKey || process.env[item.envVarName]?.trim() || '';
      const isAliasExisting = Boolean(existingId) && existingId !== bp.id;
      if (isAliasExisting) {
        const verifyRes = await hubFetch(runtime, '/_hub/provider/discover-models', {
          method: 'POST',
          body: {
            baseUrl: item.baseUrl,
            apiFormat: bp.apiFormat,
            apiKey,
            providerHint: bp.id,
            kind: 'api',
          },
          timeoutMs: 30000,
        });
        if (!verifyRes.ok || verifyRes.json?.ok === false) {
          item.status = 'failed';
          item.result = 'failed';
          item.verified = false;
          item.errorCode = verifyRes.json?.error || verifyRes.json?.code || 'verify_failed';
          item.errorMessage = verifyRes.json?.message || 'Key verification failed.';
          continue;
        }
        const updateRes = await hubFetch(runtime, '/_hub/provider/config', {
          method: 'POST',
          body: {
            providerId: actualId,
            apiKey,
            ...(row?.baseUrl ? { baseUrl: item.baseUrl } : {}),
          },
        });
        if (!updateRes.ok || updateRes.json?.ok === false) {
          item.status = 'failed';
          item.result = 'failed';
          item.errorCode = updateRes.json?.error || 'enroll_failed';
          item.errorMessage = updateRes.json?.message || 'Failed to update provider configuration.';
          continue;
        }
        item.status = 'updated';
        item.result = 'updated';
        item.verified = true;
        item.configProviderId = actualId;
        item.modelCount = Array.isArray(verifyRes.json?.models)
          ? verifyRes.json.models.length
          : existing.visible?.models?.length ?? item.modelCount ?? 0;
        if (itemGroup) {
          const grouped = await addProviderToGroup(
            runtime,
            itemGroup,
            actualId,
            poolGroups,
            explicitGroups,
            secrets,
          );
          item.grouped = grouped.grouped;
          if (grouped.grouped) item.groupId = itemGroup;
        }
      } else {
        let started;
        try {
          started = await hubFetch(runtime, '/_hub/free-pool/auth/start', {
            method: 'POST',
            body: { providerId: bp.id },
          });
        } catch (error) {
          item.status = 'failed';
          item.result = 'failed';
          item.errorCode = 'auth_start_failed';
          item.errorMessage = error instanceof Error ? error.message : 'Failed to start auth session.';
          continue;
        }
        if (!started.ok || started.json?.ok === false || !started.json?.session?.sessionId) {
          item.status = started.status === 409 ? 'needs_auth' : 'failed';
          item.result = item.status === 'needs_auth' ? 'needs_auth' : 'failed';
          item.errorCode = started.json?.error || 'auth_start_failed';
          item.errorMessage =
            started.status === 409
              ? 'Another provider sign-in is already active. Finish or cancel it first.'
              : 'Failed to start provider sign-in.';
          if (started.status === 409) {
            report.warnings.push(`${bp.id}: another provider sign-in is already active`);
          }
          continue;
        }
        const sessionId = started.json.session.sessionId;
        let submitted;
        try {
          submitted = await hubFetch(runtime, '/_hub/free-pool/auth/submit', {
            method: 'POST',
            body: {
              sessionId,
              apiKey,
              ...(item.requiresAccountId && item.hasAccountId
                ? { accountId: extractAccountId(bp.baseUrl, item.baseUrl) || row?.accountId || envAccountId.trim() }
                : {}),
            },
            timeoutMs: 30000,
          });
        } catch (error) {
          item.status = 'failed';
          item.result = 'failed';
          item.errorCode = 'submit_failed';
          item.errorMessage = error instanceof Error ? error.message : 'Failed to submit provider key.';
          continue;
        }
        if (!submitted.ok || submitted.json?.ok === false) {
          item.status = 'failed';
          item.result = 'failed';
          item.errorCode = submitted.json?.error || submitted.json?.session?.errorCode || 'verify_failed';
          item.errorMessage =
            submitted.json?.session?.errorMessage || submitted.json?.error || 'Key verification failed.';
          continue;
        }
        item.status = existingId ? 'updated' : 'enrolled';
        item.result = item.status;
        item.verified = true;
        item.configProviderId = bp.id;
        item.modelCount = submitted.json?.session?.modelCount ?? item.modelCount ?? 0;
        item.grouped = true;
        item.groupId = bp.defaultGroup || 'free-pool';
        if (row?.baseUrl) {
          await hubFetch(runtime, '/_hub/provider/config', {
            method: 'POST',
            body: { providerId: bp.id, baseUrl: item.baseUrl },
          }).catch(() => {});
        }
        if (itemGroup && itemGroup !== (item.groupId || 'free-pool')) {
          const grouped = await addProviderToGroup(
            runtime,
            itemGroup,
            bp.id,
            poolGroups,
            explicitGroups,
            secrets,
          );
          if (grouped.grouped) item.groupId = itemGroup;
        }
      }
    }

    if (
      item.status === 'enrolled' ||
      item.status === 'updated' ||
      item.status === 'verified_existing'
    ) {
      const idForBatch = item.configProviderId || actualId;
      if (opts.enable && item.disabled) {
        try {
          const enableRes = await hubFetch(runtime, '/_hub/free-pool/batch', {
            method: 'POST',
            body: { action: 'enable', providerIds: [idForBatch] },
          });
          if (enableRes.ok && enableRes.json?.ok !== false) {
            item.disabled = false;
            item.enabled = true;
          }
        } catch {
          /* best-effort */
        }
      }
      if (opts.clearCooldowns && item.coolingDown) {
        try {
          const clearRes = await hubFetch(runtime, '/_hub/free-pool/batch', {
            method: 'POST',
            body: { action: 'clear_cooldown', providerIds: [idForBatch] },
          });
          if (clearRes.ok && clearRes.json?.ok !== false) {
            const cleared = Array.isArray(clearRes.json?.cleared) ? clearRes.json.cleared.length : 0;
            item.coolingDown = false;
            item.cooldownKeys = [];
            item.cooldownsCleared = cleared;
          }
        } catch {
          /* best-effort */
        }
      }
    }
  }

  if (opts.startAuth) {
    for (const item of items) {
      if (item.status !== 'needs_auth') continue;
      if (item.authKind !== 'oauth_pkce_loopback') {
        if (opts.providerIds.length > 0) {
          report.warnings.push(
            `${item.providerId}: guided console provider requires a pasted API key; sign-in not started`,
          );
        }
        continue;
      }
      try {
        const started = await hubFetch(runtime, '/_hub/free-pool/auth/start', {
          method: 'POST',
          body: { providerId: item.providerId },
        });
        if (started.ok && started.json?.ok && started.json.session) {
          item.status = 'auth_started';
          item.result = 'auth_started';
          item.sessionId = started.json.session.sessionId;
          if (typeof started.json.session.expiresAt === 'number') {
            item.expiresAt = started.json.session.expiresAt;
          }
          if (typeof started.json.openUrl === 'string' && started.json.openUrl.startsWith('https://')) {
            item.openUrl = started.json.openUrl;
          }
        } else if (started.status === 409 || started.json?.error === 'auth_busy') {
          item.errorCode = 'auth_busy';
          item.errorMessage = 'Another provider sign-in is already active. Finish or cancel it first.';
          report.warnings.push(`${item.providerId}: another provider sign-in is already active`);
        } else {
          item.status = 'failed';
          item.result = 'failed';
          item.errorCode = started.json?.error || 'auth_start_failed';
          item.errorMessage = 'Failed to start provider sign-in.';
        }
      } catch (error) {
        item.status = 'failed';
        item.result = 'failed';
        item.errorCode = 'auth_start_failed';
        item.errorMessage = error instanceof Error ? error.message : 'Failed to start provider sign-in.';
      }
    }
  }

  report.summary = computeSummary(items);
  report.ok = report.errors.length === 0 && report.summary.failed === 0;
  return { report, secrets, runtimeState: { poolGroups, explicitGroups } };
}

async function runDirectOnboard(runtime, opts, rawInput, secrets) {
  const body = {
    ...(opts.providerIds.length > 0 ? { providerIds: opts.providerIds } : {}),
    ...(rawInput !== undefined ? { input: rawInput } : {}),
    dryRun: opts.dryRun === true,
    verify: opts.verify !== false,
    startAuth: opts.startAuth === true,
    useEnv: opts.useEnv !== false,
    useExisting: opts.useExisting !== false,
    enable: opts.enable === true,
    clearCooldowns: opts.clearCooldowns === true,
    ...(opts.addToGroup === false ? { addToGroup: false } : { addToGroup: true, group: opts.group }),
  };
  const res = await hubFetch(runtime, '/_hub/free-pool/onboard', {
    method: 'POST',
    body,
    timeoutMs: 120000,
  });
  if (!res.ok || !res.json || typeof res.json !== 'object' || !Array.isArray(res.json.items)) {
    const errorCode = res.json?.error || `request_failed_${res.status}`;
    throw new Error(`Hub onboarding request failed (${errorCode})`);
  }
  const report = { ...res.json, mode: 'direct' };
  if (!report.dryRun) {
    await resolveAuthStartedItems(runtime, report, opts, secrets);
  }
  return report;
}

function printHuman(report, redact) {
  const mode = optsDebugMode(report);
  const summary = report.summary || {};
  const lines = [];
  lines.push(
    `Free provider onboarding ${report.dryRun ? 'plan (dry-run)' : 'result'} [${mode}]${report.dryRun ? '' : report.ok ? ' — OK' : ' — completed with issues'}`,
  );
  lines.push(
    `Summary: total=${summary.total ?? 0} configured=${summary.configured ?? 0} ready=${summary.ready ?? 0} needs-auth=${summary.needsAuth ?? 0} needs-account-id=${summary.needsAccountId ?? 0} enrolled=${summary.enrolled ?? 0} updated=${summary.updated ?? 0} verified=${summary.verifiedExisting ?? 0} auth-started=${summary.authStarted ?? 0} failed=${summary.failed ?? 0}`,
  );
  for (const item of report.items || []) {
    const parts = [];
    parts.push(`${item.providerId} (${item.label || item.providerId}): ${item.status}`);
    if (item.existingProviderId && item.existingProviderId !== item.providerId) {
      parts.push(`config=${item.existingProviderId}`);
    }
    if (item.keyAvailable) {
      if (item.keySource === 'env' && item.envVarName) parts.push(`key=env:${item.envVarName}`);
      else parts.push(`key=${item.keySource}`);
    } else {
      parts.push('key=none');
    }
    if (typeof item.modelCount === 'number') parts.push(`models=${item.modelCount}`);
    if (item.grouped && item.groupId) parts.push(`group=${item.groupId}`);
    if (item.disabled) parts.push('disabled');
    if (item.coolingDown) parts.push('cooling-down');
    if (item.enabled) parts.push('enabled');
    if (item.errorCode || item.errorMessage) {
      parts.push(`${item.errorCode || 'error'}${item.errorMessage ? `: ${item.errorMessage}` : ''}`);
    }
    lines.push(`  [${item.status}] ${parts.join(' | ')}`);
    if (item.status === 'needs_auth' || item.status === 'needs_account_id' || item.status === 'auth_started') {
      const hints = [];
      if (item.status === 'needs_account_id') hints.push('set CLOUDFLARE_ACCOUNT_ID or include accountId in input');
      if (Array.isArray(item.envVars) && item.envVars.length > 0) {
        hints.push(`env: ${item.envVars.join(' / ')}`);
      }
      if (typeof item.consoleUrl === 'string' && item.consoleUrl.startsWith('https://')) {
        hints.push(`console: ${item.consoleUrl}`);
      }
      if (item.status === 'auth_started' && typeof item.openUrl === 'string') {
        hints.push(`open: ${item.openUrl}`);
      }
      if (hints.length > 0) lines.push(`      → ${hints.join(' | ')}`);
    }
    if (item.status === 'failed' && Array.isArray(item.warnings) && item.warnings.length > 0) {
      lines.push(`      → ${item.warnings.join('; ')}`);
    }
  }
  for (const warning of report.warnings || []) {
    lines.push(`Warning: ${warning}`);
  }
  for (const error of report.errors || []) {
    lines.push(`Error: ${error}`);
  }
  const text = lines.map((line) => redact(line)).join('\n');
  process.stdout.write(`${text}\n`);
}

function optsDebugMode(report) {
  return typeof report.mode === 'string' ? report.mode : 'direct';
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return 0;
  }
  const secrets = new Set();
  collectSecretsFromKnownEnv(secrets);
  const { redact, sanitize } = makeRedactor(secrets);

  let report;
  try {
    const runtime = loadRuntime(opts);
    const rawInput = await readRawInput(opts);
    if (typeof rawInput === 'string') collectSecretsFromRawInput(rawInput, secrets);
    // Probe the new onboarding route first; older live Hubs return 404 not_found.
    const planProbe = await hubFetch(runtime, '/_hub/free-pool/onboard/plan');
    let supportsDirect = false;
    if (planProbe.status === 200 && planProbe.json && Array.isArray(planProbe.json.items)) {
      supportsDirect = true;
    } else if (planProbe.status === 404 && planProbe.json?.error === 'not_found') {
      supportsDirect = false;
    } else if (planProbe.status === 401 || planProbe.status === 403) {
      throw new Error('Hub rejected the runtime token');
    } else if (planProbe.status >= 500) {
      throw new Error(`Hub returned ${planProbe.status} while probing onboarding support`);
    }

    if (!supportsDirect && !opts.verify) {
      // Legacy Hub auth/submit always verifies server-side.
      opts.verify = true;
    }
    if (supportsDirect) {
      report = await runDirectOnboard(runtime, opts, rawInput, secrets);
    } else {
      const legacy = await runLegacyOnboard(runtime, opts, rawInput);
      report = legacy.report;
      legacy.secrets.forEach((secret) => secrets.add(secret));
      if (!report.dryRun) {
        await resolveAuthStartedItems(runtime, report, opts, secrets);
      }
    }
  } catch (error) {
    const message = makeRedactor(secrets).redact(error instanceof Error ? error.message : 'Onboarding failed');
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, dryRun: opts.dryRun, error: message })}\n`);
    } else {
      process.stderr.write(`onboard-providers: ${message}\n`);
    }
    return 1;
  }

  // Recompute redactor with any secrets discovered during legacy parsing.
  const finalRedactor = makeRedactor(secrets);
  const sanitized = finalRedactor.sanitize(report);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(sanitized, null, 2)}\n`);
  } else {
    printHuman(sanitized, finalRedactor.redact);
  }
  return sanitized.ok && sanitized.summary?.failed === 0 ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    process.stderr.write(`onboard-providers: ${error instanceof Error ? error.message : 'unexpected error'}\n`);
    process.exitCode = 1;
  });
