#!/usr/bin/env node
/**
 * Per-turn PreInvocation reminder hook for Subject Harness.
 *
 * Reads local Hub state/providers in <5ms (zero network calls) and injects a
 * single-line reminder near the latest user turn so long conversations never
 * forget to delegate to free subagents. Silent in Solo mode or solo-fallback.
 *
 * Omits `HookSystemMessage.metadata` for Antigravity 2.38+ compatibility.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_DATA_DIR = path.join(os.homedir(), '.gemini', 'antigravity');
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_REMINDER_INTERVAL = 6;
const REMINDER_TIME_COOLDOWN_MS = 3 * 60 * 1000;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value), 'utf8');
  } catch {
    /* fail open on throttle bookkeeping errors */
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function simpleHash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function shouldInjectReminder({ hubDir, sid, promptText, now, interval }) {
  if (!sid || interval <= 1) return true;
  const file = path.join(hubDir, 'reminder-throttle.json');
  const doc = readJson(file);
  const sessions = doc && typeof doc.sessions === 'object' && !Array.isArray(doc.sessions) ? doc.sessions : {};
  const prev = sessions[sid];
  const promptHash = promptText ? simpleHash(promptText) : '';
  const elapsed = prev ? now - Number(prev.lastInjectedAt || 0) : Infinity;
  const isNewPrompt = Boolean(promptHash && prev && prev.lastPromptHash && prev.lastPromptHash !== promptHash);
  const count = prev ? Number(prev.count || 0) : 0;

  const shouldFire = !prev || isNewPrompt || count >= interval || elapsed >= REMINDER_TIME_COOLDOWN_MS;
  if (shouldFire) {
    sessions[sid] = {
      count: 1,
      lastInjectedAt: now,
      ...(promptHash ? { lastPromptHash: promptHash } : prev?.lastPromptHash ? { lastPromptHash: prev.lastPromptHash } : {}),
    };
  } else {
    sessions[sid] = {
      count: count + 1,
      lastInjectedAt: Number(prev.lastInjectedAt || now),
      ...(promptHash ? { lastPromptHash: promptHash } : prev?.lastPromptHash ? { lastPromptHash: prev.lastPromptHash } : {}),
    };
  }

  const keys = Object.keys(sessions);
  if (keys.length > 64) {
    for (const key of keys.slice(0, keys.length - 64)) {
      if (key !== sid) delete sessions[key];
    }
  }
  writeJson(file, { version: 1, sessions });
  return shouldFire;
}

export function evaluatePreInvocation(input = {}, options = {}) {
  const dataDir = options.dataDir || process.env.AGY_HUB_DATA_DIR || DEFAULT_DATA_DIR;
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const interval = typeof options.interval === 'number' ? options.interval : DEFAULT_REMINDER_INTERVAL;
  if (process.env.AGY_SOLO === '1' || Number(process.env.AGY_DELEGATION_DEPTH || 0) >= 1) {
    return {};
  }
  const hubDir = path.join(dataDir, 'hub');
  const state = readJson(path.join(hubDir, 'hub-state.json'));
  if (!state || typeof state !== 'object') return {};

  const sid =
    (typeof input.rootConversationId === 'string' && input.rootConversationId.trim()) ||
    (typeof input.conversationId === 'string' && input.conversationId.trim()) ||
    (typeof input.sessionId === 'string' && input.sessionId.trim()) ||
    (typeof process.env.ANTIGRAVITY_CONVERSATION_ID === 'string' && process.env.ANTIGRAVITY_CONVERSATION_ID.trim()) ||
    '';

  const globalArch = state.architecture && typeof state.architecture === 'object' ? state.architecture : {};
  const globalMode = String(globalArch.mode || 'demiurge').trim().toLowerCase();
  // Global Solo overrides session mode to avoid Global-Solo vs Session-Demiurge 409 split-brain loops
  if (globalMode === 'solo') return {};

  const session = sid && state.sessionSettings?.[sid];
  const fresh =
    Boolean(session) &&
    typeof session === 'object' &&
    (!Number.isFinite(Number(session.updatedAt)) || now - Number(session.updatedAt) <= SESSION_TTL_MS);
  const sessionArch = fresh && session.architecture && typeof session.architecture === 'object' ? session.architecture : null;
  const mode = String(sessionArch?.mode || globalMode || 'demiurge').trim().toLowerCase();
  if (mode === 'solo' || mode === 'custom') return {};

  // In Auto mode, stay silent during light level (direct work is intended)
  if (mode === 'auto') {
    const autoLevel = String(
      (fresh && session?.auto?.level) ||
      sessionArch?.autoLevel ||
      state.auto?.level ||
      globalArch.autoLevel ||
      'light',
    ).trim().toLowerCase();
    if (autoLevel !== 'project') return {};
  }

  // Respect active solo-fallback circuit cooldown window
  const fallback = readJson(path.join(hubDir, 'solo-fallback.json'));
  const until = Number(fallback?.sessions?.[sid]?.until || fallback?.sessions?.default?.until || 0);
  if (until > now) return {};

  // If runtime.json exists with a dead PID, stay silent instead of pushing calls to an offline Hub
  const runtime = readJson(path.join(hubDir, 'runtime.json'));
  if (runtime && Number.isInteger(runtime.pid) && runtime.pid > 0 && !isPidAlive(runtime.pid)) {
    return {};
  }

  const disabled = new Set(Array.isArray(state.disabledProviders) ? state.disabledProviders : []);
  const availability = state.providerAvailability && typeof state.providerAvailability === 'object' ? state.providerAvailability : {};
  const workbuddySources =
    state.workbuddySources && typeof state.workbuddySources === 'object' && !Array.isArray(state.workbuddySources)
      ? state.workbuddySources
      : null;
  const cooldowns =
    state.cooldowns && typeof state.cooldowns === 'object' && !Array.isArray(state.cooldowns)
      ? state.cooldowns
      : {};
  const isUnavailable = (pid) => {
    const rec = availability[String(pid || '').toLowerCase()] || availability[pid];
    if (!rec || rec.status !== 'unavailable') return false;
    if (rec.recoverAt) {
      const recoverMs = Date.parse(rec.recoverAt);
      if (Number.isFinite(recoverMs) && recoverMs <= now) return false;
    }
    return true;
  };
  const isCooldownActive = (entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const raw = entry.until !== undefined ? entry.until : entry.expiresAt;
    const untilMs =
      typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Date.parse(raw) : NaN;
    return Number.isFinite(untilMs) && untilMs > now;
  };
  const isLocalEndpoint = (baseUrl) => {
    const raw = String(baseUrl || '').trim();
    if (!raw) return false;
    const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
    try {
      const host = new URL(candidate).hostname.toLowerCase().replace(/^\[|\]$/g, '');
      return (
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        host === '0.0.0.0' ||
        host === '::1' ||
        host === 'host.docker.internal' ||
        /^127(?:\.\d{1,3}){3}$/.test(host)
      );
    } catch {
      return /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::1\]?)(?::|\/|$)/i.test(raw);
    }
  };
  const KEYLESS_PROVIDER_IDS = new Set([
    'opencode',
    'opencode_free',
    'zen',
    'google-cloudcode',
    'ollama',
    'lmstudio',
    'llamacpp',
    'vllm',
    'localai',
    'tabby',
    'textgen',
    'litellm',
    'aphrodite',
    'custom',
  ]);
  const isKeylessProvider = (p) => {
    const id = String(p.id || '').trim().toLowerCase();
    const rawApiKey =
      typeof p.api_key === 'string'
        ? p.api_key.trim()
        : typeof p.apiKey === 'string'
          ? p.apiKey.trim()
          : '';
    if (rawApiKey === 'none' || rawApiKey === 'keyless') return true;
    if (KEYLESS_PROVIDER_IDS.has(id) || /^opencode(?:[-_]free)?$/.test(id)) return true;
    return false;
  };
  const providersDoc = readJson(path.join(hubDir, 'providers.json'));
  const providers = Array.isArray(providersDoc)
    ? providersDoc
    : Array.isArray(providersDoc?.providers)
      ? providersDoc.providers
      : [];

  const priorityOrder = Array.isArray(state.providerPriority?.order) ? state.providerPriority.order : [];
  const rank = new Map(priorityOrder.map((id, idx) => [id, idx]));

  const freeReady = providers
    .filter((p) => {
      if (!p || !p.id || disabled.has(p.id) || isUnavailable(p.id)) return false;
      const models = Array.isArray(p.models) ? p.models.filter((m) => m && typeof m === 'object') : [];
      if (models.length === 0) return false;
      const pid = String(p.id).trim().toLowerCase();
      if (pid === 'workbuddy-cn' || pid === 'workbuddy-intl') {
        if (workbuddySources) {
          const source = workbuddySources[pid] ?? workbuddySources[p.id];
          if (
            source &&
            (source.enabled === false ||
              source.loggedIn === false ||
              source.auth?.state === 'disconnected')
          ) {
            return false;
          }
        }
      }
      if (models.every((m) => m.available === false)) return false;
      if (isCooldownActive(cooldowns[`${p.id}:*`])) return false;
      const modelIds = models.map((m) => (m.id ? String(m.id) : '')).filter(Boolean);
      if (modelIds.length > 0 && modelIds.every((mid) => isCooldownActive(cooldowns[`${p.id}:${mid}`]))) {
        return false;
      }
      const driver = String(p.driver || '').trim().toLowerCase();
      if (driver === 'api_agent' && !isKeylessProvider(p) && !isLocalEndpoint(p.base_url ?? p.baseUrl)) {
        const rawApiKey =
          typeof p.api_key === 'string'
            ? p.api_key.trim()
            : typeof p.apiKey === 'string'
              ? p.apiKey.trim()
              : '';
        const encryptedKey =
          typeof p.apiKeyEnc === 'string' &&
          p.apiKeyEnc.trim() &&
          !p.apiKeyEnc.trim().startsWith('DECRYPTION_FAILED')
            ? p.apiKeyEnc.trim()
            : '';
        const hasKey =
          Boolean(rawApiKey && rawApiKey !== 'none' && rawApiKey !== 'keyless') ||
          Boolean(encryptedKey) ||
          Boolean(typeof p.api_key_ref === 'string' && p.api_key_ref.trim());
        if (!hasKey) return false;
      }
      const userBillingTag = p.billing && typeof p.billing === 'object' ? p.billing.userBillingTag : undefined;
      if (userBillingTag === 'paid_payg' || userBillingTag === 'paid_subscription') return false;
      const isFreePool =
        userBillingTag === 'free_verified' ||
        p.category === 'local' ||
        /free|gemini|google_ai_studio|groq|cloudflare|qoder|trae|workbuddy/i.test(p.id) ||
        models.some((m) => m && (m.is_free === true || String(m.id || '').endsWith(':free')));
      return isFreePool;
    })
    .map((p) => p.id)
    .sort((a, b) => (rank.get(a) ?? 999) - (rank.get(b) ?? 999));

  if (freeReady.length === 0 && mode !== 'boss') return {};

  const promptText =
    (typeof input.lastUserInput === 'string' && input.lastUserInput.trim()) ||
    (typeof input.userPrompt === 'string' && input.userPrompt.trim()) ||
    '';
  if (!shouldInjectReminder({ hubDir, sid, promptText, now, interval })) {
    return {};
  }

  const topList = freeReady.slice(0, 4).join(', ');
  const modeLabel = mode.toUpperCase();
  const cardCache = readJson(path.join(hubDir, 'routing-card-cache.json'));
  const cachedCardText =
    cardCache &&
    typeof cardCache.text === 'string' &&
    cardCache.text.trim().length > 0 &&
    cardCache.text.length <= 900
      ? cardCache.text.trim()
      : '';
  const msg =
    mode === 'boss'
      ? `[Subject Harness | Mode: BOSS | Check boss_manager_inbox & claim RELEASED directive before dispatching]`
      : cachedCardText
        ? `${cachedCardText}\n[Workers: ${freeReady.length} (${topList}) | reads: offload_fast_task, edits: delegate_heavy_subagent, 2+: submit_and_wait]`
        : `[Subject Harness | Mode: ${modeLabel} | Free Workers Ready: ${freeReady.length} (${topList}) | reads: offload_fast_task, edits: delegate_heavy_subagent, 2+: submit_and_wait]`;

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: msg,
        },
      },
    ],
  };
}

function main() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    raw = '';
  }
  let input = {};
  try {
    if (raw.trim()) input = JSON.parse(raw);
  } catch {
    input = {};
  }
  const out = evaluatePreInvocation(input);
  process.stdout.write(JSON.stringify(out));
}

function isEntrypoint(entryPath, moduleUrl) {
  if (!entryPath) return false;
  const selfPath = fileURLToPath(moduleUrl);
  try {
    return fs.realpathSync(entryPath) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(entryPath) === path.resolve(selfPath);
  }
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
  main();
}
