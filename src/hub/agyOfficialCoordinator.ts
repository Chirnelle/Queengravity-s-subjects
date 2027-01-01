/**
 * Unified control plane for `Agy Official` (`agy_official`).
 *
 * Enforces default disabled (`enabled: false`), dual-condition unlock
 * (`loop_deadlock` vs `user_verbal_auth` single-use grant), dynamic high-end
 * model resolution, 3K-token EscalationBriefV1 guard, hard concurrency=1,
 * daily/session/command caps, and cooldown on 429/403.
 */
import { randomUUID } from 'node:crypto';
import {
  AgyOfficialCatalog,
  sharedAgyOfficialCatalog,
  type AgyOfficialCatalogSnapshot,
  type AgyOfficialSelectionMode,
} from './agyOfficialCatalog';
import {
  LoopDeadlockDetector,
  sharedLoopDeadlockDetector,
  type LoopDeadlockEvaluation,
} from './loopDeadlockDetector';
import {
  DEFAULT_MAX_ADVISOR_INPUT_TOKENS,
  DEFAULT_MAX_ADVISOR_OUTPUT_TOKENS,
  HARD_MAX_ADVISOR_INPUT_TOKENS,
  validateAndCompileEscalationBrief,
  type EscalationBriefV1,
} from './agyOfficialBrief';

export type AgyOfficialTrigger = 'loop_deadlock' | 'user_verbal_auth';

export interface AgyOfficialSettings {
  enabled: boolean;
  selectionMode: AgyOfficialSelectionMode;
  pinnedModelSlug?: string;
  maxInputTokens: number;
  maxPerCommand: number;
  maxPerSession: number;
  maxPerDay: number;
  cooldownMinutes: number;
}

export interface VerbalAuthorizationGrant {
  grantId: string;
  sessionId: string;
  userAuthorizationQuote: string;
  issuedAt: number;
  expiresAt: number;
  consumed: boolean;
}

export interface AgyOfficialTicket {
  ticketId: string;
  sessionId: string;
  commandId?: string;
  resolvedModel: string;
  displayName?: string;
  trigger: AgyOfficialTrigger;
  advisorMode: 'pure_report';
  compiledPrompt: string;
  estimatedInputTokens: number;
  maxOutputTokens: number;
  issuedAt: number;
  expiresAt: number;
  grantId?: string;
  fallbackNotice?: string;
}

export interface AgyOfficialAuditEntry {
  ticketId: string;
  sessionId: string;
  trigger: AgyOfficialTrigger;
  model: string;
  status: 'issued' | 'completed' | 'failed' | 'expired' | 'revoked';
  estimatedInputTokens: number;
  actualInputTokens?: number;
  actualOutputTokens?: number;
  durationMs?: number;
  error?: string;
  timestamp: number;
}

export interface RequestAdvisoryInput {
  sessionId: string;
  commandId?: string;
  trigger: AgyOfficialTrigger;
  userAuthorizationQuote?: string;
  requiredAttemptIds?: string[];
  brief: EscalationBriefV1;
  allowCatalogRefresh?: boolean;
}

export interface RequestAdvisoryResult {
  ok: boolean;
  status: number;
  code: string;
  reason?: string;
  ticket?: AgyOfficialTicket;
  loopEvaluation?: LoopDeadlockEvaluation;
  offendingFields?: string[];
}

export interface AgyOfficialStatusSnapshot {
  providerId: 'agy_official';
  label: 'Agy Official';
  settings: AgyOfficialSettings;
  emergencyStop: boolean;
  cooldownUntil: number;
  activeTicketId: string | null;
  activeGrant: VerbalAuthorizationGrant | null;
  counts: {
    today: number;
    bySession: Record<string, number>;
  };
  catalog: AgyOfficialCatalogSnapshot | null;
  resolvedPreviewModel?: string;
  audit: AgyOfficialAuditEntry[];
}

const DEFAULT_TICKET_TTL_MS = 180_000;
const DEFAULT_GRANT_TTL_MS = 5 * 60_000;
const MAX_AUDIT_ENTRIES = 30;

export class AgyOfficialCoordinator {
  private settings: AgyOfficialSettings;
  private emergencyStop = false;
  private cooldownUntil = 0;
  private activeTicket: AgyOfficialTicket | null = null;
  private activeGrant: VerbalAuthorizationGrant | null = null;
  private dayKey: string;
  private todayCount = 0;
  private readonly sessionCounts = new Map<string, number>();
  private readonly commandCounts = new Map<string, number>();
  private readonly audit: AgyOfficialAuditEntry[] = [];

  private readonly catalog: AgyOfficialCatalog;
  private readonly deadlock: LoopDeadlockDetector;
  private readonly now: () => number;

  constructor(options: {
    catalog?: AgyOfficialCatalog;
    deadlock?: LoopDeadlockDetector;
    now?: () => number;
    initialSettings?: Partial<AgyOfficialSettings>;
  } = {}) {
    this.catalog = options.catalog ?? sharedAgyOfficialCatalog;
    this.deadlock = options.deadlock ?? sharedLoopDeadlockDetector;
    this.now = options.now ?? Date.now;
    this.dayKey = this.currentDayKey();
    this.settings = {
      enabled: false,
      selectionMode: 'auto_highest',
      maxInputTokens: DEFAULT_MAX_ADVISOR_INPUT_TOKENS,
      maxPerCommand: 1,
      maxPerSession: 2,
      maxPerDay: 5,
      cooldownMinutes: 15,
      ...options.initialSettings,
    };
  }

  private currentDayKey(): string {
    return new Date(this.now()).toISOString().slice(0, 10);
  }

  private rolloverDayIfNeeded(): void {
    const key = this.currentDayKey();
    if (key !== this.dayKey) {
      this.dayKey = key;
      this.todayCount = 0;
    }
  }

  private pruneExpired(): void {
    const t = this.now();
    if (this.activeTicket && t >= this.activeTicket.expiresAt) {
      this.pushAudit({
        ticketId: this.activeTicket.ticketId,
        sessionId: this.activeTicket.sessionId,
        trigger: this.activeTicket.trigger,
        model: this.activeTicket.resolvedModel,
        status: 'expired',
        estimatedInputTokens: this.activeTicket.estimatedInputTokens,
        timestamp: t,
      });
      this.activeTicket = null;
    }
    if (this.activeGrant && (this.activeGrant.consumed || t >= this.activeGrant.expiresAt)) {
      this.activeGrant = null;
    }
  }

  private pushAudit(entry: AgyOfficialAuditEntry): void {
    this.audit.unshift(entry);
    if (this.audit.length > MAX_AUDIT_ENTRIES) {
      this.audit.length = MAX_AUDIT_ENTRIES;
    }
  }

  getSettings(): AgyOfficialSettings {
    return { ...this.settings };
  }

  setEnabled(enabled: boolean): AgyOfficialSettings {
    this.settings.enabled = Boolean(enabled);
    if (enabled) this.emergencyStop = false;
    return this.getSettings();
  }

  updateSettings(patch: Partial<AgyOfficialSettings>): AgyOfficialSettings {
    if (typeof patch.enabled === 'boolean') this.settings.enabled = patch.enabled;
    if (patch.selectionMode === 'auto_highest' || patch.selectionMode === 'pinned') {
      this.settings.selectionMode = patch.selectionMode;
    }
    if (typeof patch.pinnedModelSlug === 'string') {
      const slug = patch.pinnedModelSlug.trim();
      this.settings.pinnedModelSlug = slug || undefined;
    }
    if (typeof patch.maxInputTokens === 'number' && Number.isFinite(patch.maxInputTokens)) {
      this.settings.maxInputTokens = Math.min(
        HARD_MAX_ADVISOR_INPUT_TOKENS,
        Math.max(800, Math.floor(patch.maxInputTokens)),
      );
    }
    if (typeof patch.maxPerCommand === 'number' && Number.isFinite(patch.maxPerCommand)) {
      this.settings.maxPerCommand = Math.min(2, Math.max(1, Math.floor(patch.maxPerCommand)));
    }
    if (typeof patch.maxPerSession === 'number' && Number.isFinite(patch.maxPerSession)) {
      this.settings.maxPerSession = Math.min(10, Math.max(1, Math.floor(patch.maxPerSession)));
    }
    if (typeof patch.maxPerDay === 'number' && Number.isFinite(patch.maxPerDay)) {
      this.settings.maxPerDay = Math.min(20, Math.max(1, Math.floor(patch.maxPerDay)));
    }
    if (typeof patch.cooldownMinutes === 'number' && Number.isFinite(patch.cooldownMinutes)) {
      this.settings.cooldownMinutes = Math.min(120, Math.max(1, Math.floor(patch.cooldownMinutes)));
    }
    return this.getSettings();
  }

  revokeActiveGrantAndStop(options: { emergencyStop?: boolean } = {}): void {
    const t = this.now();
    if (this.activeGrant) {
      this.activeGrant.consumed = true;
      this.activeGrant = null;
    }
    if (this.activeTicket) {
      this.pushAudit({
        ticketId: this.activeTicket.ticketId,
        sessionId: this.activeTicket.sessionId,
        trigger: this.activeTicket.trigger,
        model: this.activeTicket.resolvedModel,
        status: 'revoked',
        estimatedInputTokens: this.activeTicket.estimatedInputTokens,
        timestamp: t,
      });
      this.activeTicket = null;
    }
    if (options.emergencyStop) {
      this.emergencyStop = true;
      this.settings.enabled = false;
    }
  }

  clearEmergencyStop(): void {
    this.emergencyStop = false;
    this.cooldownUntil = 0;
  }

  verifyTicket(ticketId: string): AgyOfficialTicket | null {
    this.pruneExpired();
    if (!this.activeTicket) return null;
    if (this.activeTicket.ticketId !== ticketId) return null;
    return { ...this.activeTicket };
  }

  async requestAdvisoryTicket(input: RequestAdvisoryInput): Promise<RequestAdvisoryResult> {
    this.rolloverDayIfNeeded();
    this.pruneExpired();
    const t = this.now();

    if (this.emergencyStop) {
      return {
        ok: false,
        status: 409,
        code: 'AGY_OFFICIAL_EMERGENCY_STOPPED',
        reason: 'Agy Official is halted by emergency stop. Clear it in HUD before requesting advisory.',
      };
    }

    if (this.cooldownUntil > t) {
      const waitSec = Math.ceil((this.cooldownUntil - t) / 1000);
      return {
        ok: false,
        status: 429,
        code: 'AGY_OFFICIAL_COOLDOWN',
        reason: `Agy Official is in cooldown for ${waitSec}s after a prior rate-limit/error.`,
      };
    }

    if (this.activeTicket) {
      return {
        ok: false,
        status: 409,
        code: 'AGY_OFFICIAL_CONCURRENCY_BUSY',
        reason: `Another Agy Official advisory ticket (${this.activeTicket.ticketId}) is already active.`,
      };
    }

    if (this.todayCount >= this.settings.maxPerDay) {
      return {
        ok: false,
        status: 429,
        code: 'AGY_OFFICIAL_DAILY_CAP_REACHED',
        reason: `Daily Agy Official advisory cap (${this.settings.maxPerDay}) reached.`,
      };
    }
    const sessionUsed = this.sessionCounts.get(input.sessionId) ?? 0;
    if (input.trigger !== 'user_verbal_auth' && sessionUsed >= this.settings.maxPerSession) {
      return {
        ok: false,
        status: 429,
        code: 'AGY_OFFICIAL_SESSION_CAP_REACHED',
        reason: `Session Agy Official cap (${this.settings.maxPerSession}) reached.`,
      };
    }
    if (input.commandId) {
      const cmdUsed = this.commandCounts.get(input.commandId) ?? 0;
      if (cmdUsed >= this.settings.maxPerCommand) {
        return {
          ok: false,
          status: 429,
          code: 'AGY_OFFICIAL_COMMAND_CAP_REACHED',
          reason: `Command Agy Official cap (${this.settings.maxPerCommand}) reached.`,
        };
      }
    }

    let loopEval: LoopDeadlockEvaluation | undefined;
    let issuedGrant: VerbalAuthorizationGrant | undefined;

    if (input.trigger === 'loop_deadlock') {
      if (!this.settings.enabled) {
        return {
          ok: false,
          status: 403,
          code: 'AGY_OFFICIAL_DISABLED_NEED_CONFIRM',
          reason:
            'Agy Official is disabled by default to save quota. Explain the deadlock to the user and ask for explicit verbal authorization (or enable Agy Official in HUD).',
        };
      }
      loopEval = this.deadlock.evaluate(input.sessionId, {
        requiredAttemptIds: input.requiredAttemptIds,
      });
      if (!loopEval.stuck) {
        return {
          ok: false,
          status: 403,
          code: 'LOOP_DEADLOCK_EVIDENCE_REQUIRED',
          reason: loopEval.detail,
          loopEvaluation: loopEval,
        };
      }
    } else if (input.trigger === 'user_verbal_auth') {
      const quote = String(input.userAuthorizationQuote ?? '').trim();
      if (quote.length < 4) {
        return {
          ok: false,
          status: 400,
          code: 'USER_AUTHORIZATION_QUOTE_REQUIRED',
          reason: 'Explicit user verbal authorization quote is required for user_verbal_auth trigger.',
        };
      }
      issuedGrant = {
        grantId: `grant_${randomUUID().slice(0, 8)}`,
        sessionId: input.sessionId,
        userAuthorizationQuote: quote.slice(0, 240),
        issuedAt: t,
        expiresAt: t + DEFAULT_GRANT_TTL_MS,
        consumed: false,
      };
    } else {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_TRIGGER',
        reason: 'Trigger must be "loop_deadlock" or "user_verbal_auth".',
      };
    }

    const modelRes = await this.catalog.resolveHighEndModel(
      {
        mode: this.settings.selectionMode,
        pinnedModelSlug: this.settings.pinnedModelSlug,
      },
      { allowRefresh: input.allowCatalogRefresh },
    );
    if (!modelRes.ok || !modelRes.modelSlug) {
      return {
        ok: false,
        status: 503,
        code: modelRes.code ?? 'AGY_OFFICIAL_MODEL_UNRESOLVED',
        reason: modelRes.reason ?? 'Unable to dynamically resolve an official model.',
      };
    }

    const ticketId = `agyo_${randomUUID().slice(0, 10)}`;
    const compiled = validateAndCompileEscalationBrief(input.brief, {
      ticketId,
      maxInputTokens: this.settings.maxInputTokens,
      maxOutputTokens: DEFAULT_MAX_ADVISOR_OUTPUT_TOKENS,
    });
    if (!compiled.ok || !compiled.compiledPrompt) {
      return {
        ok: false,
        status: compiled.status,
        code: compiled.code ?? 'ESCALATION_BRIEF_TOO_LARGE',
        reason: compiled.error,
        offendingFields: compiled.offendingFields,
      };
    }

    const ticket: AgyOfficialTicket = {
      ticketId,
      sessionId: input.sessionId,
      ...(input.commandId ? { commandId: input.commandId } : {}),
      resolvedModel: modelRes.modelSlug,
      ...(modelRes.displayName ? { displayName: modelRes.displayName } : {}),
      trigger: input.trigger,
      advisorMode: 'pure_report',
      compiledPrompt: compiled.compiledPrompt,
      estimatedInputTokens: compiled.estimatedTokens,
      maxOutputTokens: DEFAULT_MAX_ADVISOR_OUTPUT_TOKENS,
      issuedAt: t,
      expiresAt: t + DEFAULT_TICKET_TTL_MS,
      ...(issuedGrant ? { grantId: issuedGrant.grantId } : {}),
      ...(modelRes.fallbackNotice ? { fallbackNotice: modelRes.fallbackNotice } : {}),
    };

    this.activeTicket = ticket;
    if (issuedGrant) this.activeGrant = issuedGrant;
    this.todayCount += 1;
    this.sessionCounts.set(input.sessionId, sessionUsed + 1);
    if (input.commandId) {
      this.commandCounts.set(input.commandId, (this.commandCounts.get(input.commandId) ?? 0) + 1);
    }
    this.pushAudit({
      ticketId: ticket.ticketId,
      sessionId: ticket.sessionId,
      trigger: ticket.trigger,
      model: ticket.resolvedModel,
      status: 'issued',
      estimatedInputTokens: ticket.estimatedInputTokens,
      timestamp: t,
    });

    return {
      ok: true,
      status: 200,
      code: 'TICKET_ISSUED',
      ticket,
      ...(loopEval ? { loopEvaluation: loopEval } : {}),
    };
  }

  settleTicket(
    ticketId: string,
    outcome: {
      status: 'completed' | 'failed';
      actualInputTokens?: number;
      actualOutputTokens?: number;
      rateLimitedOrForbidden?: boolean;
      error?: string;
    },
  ): { ok: boolean; code: string } {
    this.pruneExpired();
    const t = this.now();
    const ticket = this.activeTicket;
    if (!ticket || ticket.ticketId !== ticketId) {
      return { ok: false, code: 'TICKET_NOT_FOUND' };
    }

    this.activeTicket = null;
    if (this.activeGrant && (!ticket.grantId || this.activeGrant.grantId === ticket.grantId)) {
      this.activeGrant.consumed = true;
      this.activeGrant = null;
    }

    if (outcome.rateLimitedOrForbidden) {
      this.cooldownUntil = t + this.settings.cooldownMinutes * 60_000;
    }

    this.pushAudit({
      ticketId: ticket.ticketId,
      sessionId: ticket.sessionId,
      trigger: ticket.trigger,
      model: ticket.resolvedModel,
      status: outcome.status,
      estimatedInputTokens: ticket.estimatedInputTokens,
      ...(typeof outcome.actualInputTokens === 'number' ? { actualInputTokens: outcome.actualInputTokens } : {}),
      ...(typeof outcome.actualOutputTokens === 'number' ? { actualOutputTokens: outcome.actualOutputTokens } : {}),
      durationMs: Math.max(0, t - ticket.issuedAt),
      ...(outcome.error ? { error: outcome.error.slice(0, 300) } : {}),
      timestamp: t,
    });

    return { ok: true, code: 'SETTLED' };
  }

  getStatusSnapshot(): AgyOfficialStatusSnapshot {
    this.rolloverDayIfNeeded();
    this.pruneExpired();
    const snap = this.catalog.getCachedSnapshot();
    const preview = snap?.models.length
      ? this.settings.selectionMode === 'pinned' && this.settings.pinnedModelSlug
        ? snap.models.find((m) => m.slug.toLowerCase() === this.settings.pinnedModelSlug!.toLowerCase())?.slug ??
          snap.models[0].slug
        : snap.models[0].slug
      : undefined;

    return {
      providerId: 'agy_official',
      label: 'Agy Official',
      settings: this.getSettings(),
      emergencyStop: this.emergencyStop,
      cooldownUntil: this.cooldownUntil,
      activeTicketId: this.activeTicket?.ticketId ?? null,
      activeGrant: this.activeGrant ? { ...this.activeGrant } : null,
      counts: {
        today: this.todayCount,
        bySession: Object.fromEntries(this.sessionCounts.entries()),
      },
      catalog: snap,
      ...(preview ? { resolvedPreviewModel: preview } : {}),
      audit: [...this.audit],
    };
  }
}

export const sharedAgyOfficialCoordinator = new AgyOfficialCoordinator();
