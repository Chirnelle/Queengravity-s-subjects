/**
 * Worker-receipt secret shared with Ask-Neon (daemon/harness_ledger.py).
 *
 * Ask-Neon owns the secret: it creates `<advisor home>/receipt.key` (64 hex
 * chars, owner-only) on startup and verifies Hub receipts by recomputing their
 * HMAC. The Hub resolves the secret in this order:
 *   1. SUBJECT_HARNESS_RECEIPT_SECRET / SUBAGENT_HUB_RECEIPT_SECRET (Hub-only
 *      override; receipts only verify in Ask-Neon if it equals Ask-Neon's secret)
 *   2. AG_ADVISOR_DAEMON_SECRET (the env name Ask-Neon reads too)
 *   3. `$AG_ADVISOR_HOME/receipt.key`, else `~/.ag-advisor/receipt.key`
 * With none of these the Hub signs nothing (receipt_signed: false).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type ReceiptSecretSource = 'hub_env' | 'advisor_env' | 'advisor_key_file' | 'none';

export interface ResolvedReceiptSecret {
  secret: string;
  source: ReceiptSecretSource;
}

export const RECEIPT_KEY_FILENAME = 'receipt.key';
const MAX_RECEIPT_KEY_BYTES = 256;
const RECEIPT_KEY_RE = /^[0-9a-f]{64}$/;

function envValue(env: NodeJS.ProcessEnv, name: string): string {
  const raw = env[name];
  return typeof raw === 'string' ? raw.trim() : '';
}

function expandHome(p: string): string {
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(1));
  return p;
}

/** Mirrors Ask-Neon `receipt_key_path()` (daemon/harness_ledger.py). */
export function advisorReceiptKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = envValue(env, 'AG_ADVISOR_HOME');
  const base = home ? expandHome(home) : path.join(os.homedir(), '.ag-advisor');
  return path.join(base, RECEIPT_KEY_FILENAME);
}

/** Reads a receipt key file without following symlinks; "" when missing or invalid. */
export function readReceiptKeyFile(filePath: string): string {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_RECEIPT_KEY_BYTES) return '';
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    return RECEIPT_KEY_RE.test(raw) ? raw : '';
  } catch {
    return '';
  }
}

export function resolveReceiptSecret(env: NodeJS.ProcessEnv = process.env): ResolvedReceiptSecret {
  const hubOverride = envValue(env, 'SUBJECT_HARNESS_RECEIPT_SECRET') || envValue(env, 'SUBAGENT_HUB_RECEIPT_SECRET');
  if (hubOverride) return { secret: hubOverride, source: 'hub_env' };
  const shared = envValue(env, 'AG_ADVISOR_DAEMON_SECRET');
  if (shared) return { secret: shared, source: 'advisor_env' };
  const fromFile = readReceiptKeyFile(advisorReceiptKeyPath(env));
  if (fromFile) return { secret: fromFile, source: 'advisor_key_file' };
  return { secret: '', source: 'none' };
}
