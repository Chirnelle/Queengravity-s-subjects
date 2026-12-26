/**
 * R46 — BOSS strict main-agent constraint and worker receipt verification.
 *
 * When Gemini is the lead (`collab_mode === 'gemini_lead'`) and the Hub is in
 * BOSS architecture mode, the Antigravity main agent is a manager only:
 * it may read, report, schedule and dispatch, but must not implement changes
 * with write/edit/shell tools. The only exception is an explicit local-user
 * escape hatch (`allowGeminiException`).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export type ActorRole =
  | 'gemini_lead'
  | 'ag_boss_manager'
  | 'native_subagent'
  | 'external_subagent'
  | 'local_user'
  | 'system'
  | 'unknown';

export type BossActionClass = 'read' | 'dispatch' | 'manage' | 'implement' | 'unknown';

export interface BossConstraintRequest {
  architectureMode: string;
  collabMode?: string;
  actorRole?: ActorRole | string;
  action?: string;
  toolName?: string;
  leadCommandId?: string;
  bossStrictMode?: boolean;
  allowGeminiException?: boolean;
}

export interface BossConstraintDecision {
  allowed: boolean;
  code?: string;
  reason?: string;
  actionClass: BossActionClass;
  active: boolean;
  failOpen?: boolean;
}

export interface WorkerReceiptInput {
  taskId: string;
  workerId: string;
  billingDomain: string;
  postSnapshotHash: string;
  verifyExitCode: number;
  daemonSecret?: string;
}

const IMPLEMENT_TOOL_PATTERNS = [
  /write_file/i,
  /edit_file/i,
  /apply_edits?/i,
  /create_file/i,
  /replace_file/i,
  /delete_file/i,
  /move_file/i,
  /run_command/i,
  /shell/i,
  /terminal/i,
  /exec/i,
  /bash/i,
  /powershell/i,
  /patch/i,
  /mkdir/i,
  /rmdir/i,
];

const DISPATCH_TOOL_PATTERNS = [
  /delegate_heavy_subagent/i,
  /offload_fast_task/i,
  /submit_and_wait/i,
  /abort_subagent/i,
  /harness_/i,
  /native_subagent/i,
  /boss_manager_/i,
  /advisor_/i,
  /schedule/i,
  /dispatch/i,
  /report/i,
  /claim/i,
];

const READ_TOOL_PATTERNS = [
  /read_file/i,
  /read_slices/i,
  /search/i,
  /find/i,
  /list/i,
  /status/i,
  /get_/i,
  /inspect/i,
  /view/i,
  /grep/i,
  /glob/i,
  /stat/i,
  /diff/i,
  /outline/i,
];

export function normalizeActorRole(value: unknown): ActorRole {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'gemini_lead' || raw === 'gemini-lead' || raw === 'gemini') return 'gemini_lead';
  if (raw === 'ag_boss_manager' || raw === 'boss_manager' || raw === 'main_agent' || raw === 'antigravity') {
    return 'ag_boss_manager';
  }
  if (raw === 'native_subagent' || raw === 'native' || raw === 'antigravity_native') return 'native_subagent';
  if (raw === 'external_subagent' || raw === 'external' || raw === 'subagent') return 'external_subagent';
  if (raw === 'local_user' || raw === 'user' || raw === 'local_ui') return 'local_user';
  if (raw === 'system') return 'system';
  return 'unknown';
}

export function classifyToolAction(toolName: string | undefined, action?: string): BossActionClass {
  const label = `${toolName ?? ''} ${action ?? ''}`.trim();
  if (!label) return 'unknown';
  if (IMPLEMENT_TOOL_PATTERNS.some((re) => re.test(label))) return 'implement';
  if (DISPATCH_TOOL_PATTERNS.some((re) => re.test(label))) return 'dispatch';
  if (READ_TOOL_PATTERNS.some((re) => re.test(label))) return 'read';
  if (/manage|configure|toggle|pause|resume/i.test(label)) return 'manage';
  return 'unknown';
}

export function isBossStrictActive(input: {
  architectureMode?: string;
  collabMode?: string;
  bossStrictMode?: boolean;
}): boolean {
  return (
    input.bossStrictMode !== false &&
    String(input.architectureMode ?? '').toLowerCase() === 'boss' &&
    String(input.collabMode ?? '').toLowerCase() === 'gemini_lead'
  );
}

/** Pure decision for BOSS main-agent constraint. */
export function evaluateBossConstraint(req: BossConstraintRequest): BossConstraintDecision {
  const actionClass = classifyToolAction(req.toolName, req.action);
  const active = isBossStrictActive(req);
  if (!active) {
    return { allowed: true, actionClass, active: false };
  }
  const role = normalizeActorRole(req.actorRole ?? 'ag_boss_manager');
  if (role === 'gemini_lead' || role === 'local_user' || role === 'system') {
    return { allowed: true, actionClass, active: true };
  }
  if (req.allowGeminiException === true) {
    return {
      allowed: true,
      actionClass,
      active: true,
      code: 'BOSS_EXCEPTION_ESCAPE_HATCH',
      reason: 'Explicit local-user Gemini exception is enabled.',
    };
  }
  if (actionClass === 'implement') {
    if (role === 'ag_boss_manager' || role === 'unknown') {
      return {
        allowed: false,
        actionClass,
        active: true,
        code: 'BOSS_MAIN_AGENT_IMPLEMENTATION_FORBIDDEN',
        reason:
          'BOSS strict mode: the Antigravity main agent may only report, schedule, and manage. ' +
          'Dispatch implementation to a worker instead of editing or shelling directly.',
      };
    }
    return { allowed: true, actionClass, active: true };
  }
  if (actionClass === 'unknown') {
    return {
      allowed: true,
      actionClass,
      active: true,
      failOpen: true,
      code: 'FAIL_OPEN_UNKNOWN_TOOL',
      reason: 'Unrecognized non-write tool; fail-open logged.',
    };
  }
  return { allowed: true, actionClass, active: true };
}

/**
 * Worker receipt v2, shared with Ask-Neon `compute_receipt_sha256`
 * (daemon/harness_ledger.py): HMAC-SHA256 keyed by the UTF-8 bytes of the
 * trimmed secret, over netstrings ("<utf8 byte length>:<bytes>,") of
 * RECEIPT_TAG, taskId, workerId, billingDomain, postSnapshotHash and the
 * decimal verifyExitCode. Vectors: src/__tests__/receipt-signing.test.ts.
 */
export const RECEIPT_VERSION = 'v2';
export const RECEIPT_TAG = 'agy-receipt-v2';

function netstring(value: string): Buffer {
  const data = Buffer.from(value, 'utf8');
  return Buffer.concat([Buffer.from(`${data.length}:`, 'ascii'), data, Buffer.from(',', 'ascii')]);
}

export function receiptMessage(input: Omit<WorkerReceiptInput, 'daemonSecret'>): Buffer {
  if (!Number.isSafeInteger(input.verifyExitCode)) {
    throw new Error('verifyExitCode must be an integer');
  }
  return Buffer.concat(
    [
      RECEIPT_TAG,
      String(input.taskId ?? ''),
      String(input.workerId ?? ''),
      String(input.billingDomain ?? ''),
      String(input.postSnapshotHash ?? ''),
      String(input.verifyExitCode),
    ].map(netstring),
  );
}

/** Throws when no secret is given: an unkeyed receipt would prove nothing. */
export function computeReceiptSha256(input: WorkerReceiptInput): string {
  const secret = String(input.daemonSecret ?? '').trim();
  if (!secret) throw new Error('RECEIPT_KEY_MISSING: a receipt secret is required to sign receipts');
  return createHmac('sha256', Buffer.from(secret, 'utf8')).update(receiptMessage(input)).digest('hex');
}

export function verifyWorkerReceipt(
  input: WorkerReceiptInput,
  reportedSha256: string | undefined | null,
): { ok: boolean; code?: string; reason?: string } {
  const got = String(reportedSha256 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(got)) {
    return { ok: false, code: 'RECEIPT_MISSING', reason: 'receipt_sha256 is missing or malformed' };
  }
  if (!String(input.daemonSecret ?? '').trim()) {
    return { ok: false, code: 'RECEIPT_KEY_MISSING', reason: 'no receipt secret is configured' };
  }
  let expected: string;
  try {
    expected = computeReceiptSha256(input);
  } catch {
    return { ok: false, code: 'RECEIPT_MISMATCH', reason: 'receipt fields are invalid' };
  }
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(got, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, code: 'RECEIPT_MISMATCH', reason: 'receipt_sha256 does not match the signed execution facts' };
  }
  return { ok: true };
}
