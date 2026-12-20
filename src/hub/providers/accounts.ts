/**
 * Isolated account slots for scheduled providers (Trae / Qoder).
 *
 * SECURITY: this module persists SANITIZED METADATA ONLY. It never reads, writes,
 * logs or stores plaintext credentials/tokens. Disk profiles are separate private
 * directories that a user populates by logging in with the provider CLI; the
 * credential adapters read those profiles directly at call time.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  SCHEDULED_PROVIDER_IDS,
  accountKeyForProvider,
  providerFamilyOf,
  providerRegionOf,
  type ProviderFamily,
  type ProviderId,
  type ProviderRegion,
} from './types';

export interface ProviderAccountRecord {
  accountKey: string;
  providerId: ProviderId;
  family: ProviderFamily;
  region: ProviderRegion;
  accountId: string;
  label: string;
  createdAt: number;
  updatedAt: number;
}

/** Sanitized, transport-safe account slot: no credentials, tokens or absolute paths. */
export interface ProviderAccountPublic {
  accountKey: string;
  providerId: ProviderId;
  accountId: string;
  label: string;
  active: boolean;
}

/** Project a stored account into its public form (never exposes profileDir or secrets). */
export function toProviderAccountPublic(
  account: ProviderAccountRecord,
  activeAccountKey?: string,
): ProviderAccountPublic {
  return {
    accountKey: account.accountKey,
    providerId: account.providerId,
    accountId: account.accountId,
    label: account.label,
    active: account.accountKey === activeAccountKey,
  };
}

export class ProviderAccountError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ProviderAccountError';
    this.code = code;
  }
}

export interface ProviderAccountStoreOptions {
  hubDir: string;
  now?: () => number;
  managedProviderIds?: readonly ProviderId[];
}

interface ProviderAccountsFile {
  version: 1;
  accounts: ProviderAccountRecord[];
  activeByProvider: Record<string, string>;
}

const ACCOUNT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

function isManagedProvider(id: unknown): id is ProviderId {
  return typeof id === 'string' && (SCHEDULED_PROVIDER_IDS as readonly string[]).includes(id);
}

function sanitizeLabel(label: unknown, fallback: string): string {
  if (typeof label !== 'string') return fallback;
  const cleaned = label.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
  return cleaned || fallback;
}

function defaultRecord(providerId: ProviderId, nowMs: number): ProviderAccountRecord {
  return {
    accountKey: accountKeyForProvider(providerId),
    providerId,
    family: providerFamilyOf(providerId),
    region: providerRegionOf(providerId),
    accountId: 'default',
    label: 'Default',
    createdAt: nowMs,
    updatedAt: nowMs,
  };
}

function validRecord(value: unknown): value is ProviderAccountRecord {
  if (!value || typeof value !== 'object') return false;
  const r = value as Partial<ProviderAccountRecord>;
  return (
    typeof r.accountKey === 'string' &&
    isManagedProvider(r.providerId) &&
    typeof r.accountId === 'string' &&
    ACCOUNT_ID_RE.test(r.accountId) &&
    typeof r.label === 'string' &&
    typeof r.createdAt === 'number' &&
    typeof r.updatedAt === 'number' &&
    r.family === providerFamilyOf(r.providerId) &&
    r.region === providerRegionOf(r.providerId)
  );
}

/** Private on-disk profile directory for one provider account. */
export function getProfileDir(hubDir: string, providerId: ProviderId, accountId: string): string {
  if (!isManagedProvider(providerId)) {
    throw new ProviderAccountError('INVALID_PROVIDER', `Unsupported provider: ${String(providerId)}`);
  }
  if (!ACCOUNT_ID_RE.test(accountId)) {
    throw new ProviderAccountError('INVALID_ACCOUNT_ID', `Invalid account id: ${String(accountId)}`);
  }
  return path.join(hubDir, 'profiles', providerId, accountId);
}

/** Parse a canonical account key (`family:region:accountId`), with `intl` -> `global`. */
export function parseProviderAccountKey(raw: unknown): {
  family: ProviderFamily;
  region: ProviderRegion;
  providerId: ProviderId;
  accountId: string;
  accountKey: string;
} | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.trim().split(':').map((p) => p.trim());
  if (parts.length < 2 || parts.length > 3) return null;
  const [family, regionToken, accountId = 'default'] = parts;
  if (family !== 'trae' && family !== 'qoder') return null;
  let region: ProviderRegion;
  if (regionToken === 'cn') region = 'cn';
  else if (regionToken === 'global' || regionToken === 'intl') region = 'global';
  else return null;
  if (!ACCOUNT_ID_RE.test(accountId)) return null;
  const providerId = `${family}-${region}` as ProviderId;
  return {
    family,
    region,
    providerId,
    accountId,
    accountKey: accountKeyForProvider(providerId, accountId),
  };
}

/** Qoder path overrides that pin every read to a profile, never to host credentials. */
export interface QoderProfilePathOverrides {
  cliAuthFile: string;
  cliMachineIdFile: string;
  desktopAuthFile: string;
  desktopLocalStateFile: string;
}

export function getQoderProfilePathOverrides(profileDir: string): QoderProfilePathOverrides {
  const disabled = path.join(profileDir, '.disabled');
  return {
    cliAuthFile: path.join(profileDir, '.auth', 'user'),
    cliMachineIdFile: path.join(profileDir, '.auth', 'machine_id'),
    desktopAuthFile: path.join(disabled, 'auth.v1.dat'),
    desktopLocalStateFile: path.join(disabled, 'Local State'),
  };
}

export interface ProviderLaunchDescriptor {
  accountKey: string;
  providerId: ProviderId;
  profileDir: string;
  commandHint: string;
  args: string[];
  env: Record<string, string>;
}

export function buildProviderLaunchDescriptor(
  account: ProviderAccountRecord,
  hubDir: string,
): ProviderLaunchDescriptor {
  const profileDir = getProfileDir(hubDir, account.providerId, account.accountId);
  const base = {
    accountKey: account.accountKey,
    providerId: account.providerId,
    profileDir,
  };
  if (account.family === 'qoder') {
    return {
      ...base,
      commandHint: 'qoder',
      args: ['--config-dir', profileDir],
      env: { QODER_CONFIG_DIR: profileDir },
    };
  }
  return {
    ...base,
    commandHint: 'trae',
    args: [],
    env: { TRAE_HOME: profileDir, TRAECLI_HOME: profileDir },
  };
}

export class ProviderAccountStore {
  private readonly hubDir: string;
  private readonly now: () => number;
  private readonly managedProviderIds: readonly ProviderId[];
  private readonly filePath: string;
  private state: ProviderAccountsFile;

  constructor(opts: ProviderAccountStoreOptions) {
    this.hubDir = opts.hubDir;
    this.now = opts.now ?? (() => Date.now());
    this.managedProviderIds = opts.managedProviderIds ?? SCHEDULED_PROVIDER_IDS;
    this.filePath = path.join(this.hubDir, 'provider-accounts.json');
    this.state = this.load();
    if (this.ensureDefaults()) this.persist();
  }

  private load(): ProviderAccountsFile {
    const empty: ProviderAccountsFile = { version: 1, accounts: [], activeByProvider: {} };
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return empty;
      const file = parsed as Partial<ProviderAccountsFile>;
      if (file.version !== 1 || !Array.isArray(file.accounts)) return empty;
      const seen = new Set<string>();
      const accounts: ProviderAccountRecord[] = [];
      for (const candidate of file.accounts) {
        if (
          validRecord(candidate) &&
          candidate.providerId === accountProviderId(candidate.accountKey) &&
          !seen.has(candidate.accountKey)
        ) {
          seen.add(candidate.accountKey);
          accounts.push(candidate);
        }
      }
      const activeByProvider: Record<string, string> = {};
      const rawActive = file.activeByProvider;
      if (rawActive && typeof rawActive === 'object') {
        for (const pid of this.managedProviderIds) {
          const wanted = (rawActive as Record<string, unknown>)[pid];
          if (
            typeof wanted === 'string' &&
            accounts.some((a) => a.providerId === pid && a.accountId === wanted)
          ) {
            activeByProvider[pid] = wanted;
          }
        }
      }
      return { version: 1, accounts, activeByProvider };
    } catch {
      return empty;
    }
  }

  /** Seed a default slot for each managed provider; return whether anything changed. */
  private ensureDefaults(): boolean {
    let changed = false;
    for (const pid of this.managedProviderIds) {
      if (!isManagedProvider(pid)) continue;
      if (!this.state.accounts.some((a) => a.providerId === pid && a.accountId === 'default')) {
        this.state.accounts.push(defaultRecord(pid, this.now()));
        changed = true;
      }
      if (!this.state.activeByProvider[pid]) {
        this.state.activeByProvider[pid] = 'default';
        changed = true;
      }
    }
    return changed;
  }

  private persist(): void {
    fs.mkdirSync(this.hubDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(tmp, this.filePath);
      try {
        fs.chmodSync(this.filePath, 0o600);
      } catch {
        /* best-effort on platforms without POSIX modes */
      }
    } catch (err) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        /* ignore cleanup error */
      }
      throw err;
    }
  }

  private findByKey(accountKey: string): ProviderAccountRecord | undefined {
    return this.state.accounts.find((a) => a.accountKey === accountKey);
  }

  listAccounts(): ProviderAccountRecord[] {
    return this.state.accounts.map((a) => ({ ...a }));
  }

  getAccount(accountKey: string): ProviderAccountRecord | null {
    const found = this.findByKey(accountKey);
    return found ? { ...found } : null;
  }

  getLaunchDescriptor(accountKey: string): ProviderLaunchDescriptor | null {
    const account = this.getAccount(accountKey);
    return account ? buildProviderLaunchDescriptor(account, this.hubDir) : null;
  }

  getActiveAccount(providerId: ProviderId): ProviderAccountRecord | null {
    const accountId = this.state.activeByProvider[providerId] ?? 'default';
    const found = this.state.accounts.find((a) => a.providerId === providerId && a.accountId === accountId);
    return found ? { ...found } : null;
  }

  addAccount(input: {
    providerId: ProviderId;
    accountId: string;
    label?: string;
  }): ProviderAccountRecord {
    const { providerId, accountId } = input;
    if (!isManagedProvider(providerId)) {
      throw new ProviderAccountError('INVALID_PROVIDER', `Unsupported provider: ${String(providerId)}`);
    }
    if (typeof accountId !== 'string' || !ACCOUNT_ID_RE.test(accountId)) {
      throw new ProviderAccountError('INVALID_ACCOUNT_ID', `Invalid account id: ${String(accountId)}`);
    }
    const accountKey = accountKeyForProvider(providerId, accountId);
    if (accountId === 'default' || this.findByKey(accountKey)) {
      throw new ProviderAccountError('ACCOUNT_EXISTS', `Account already exists: ${accountKey}`);
    }
    const nowMs = this.now();
    const record: ProviderAccountRecord = {
      accountKey,
      providerId,
      family: providerFamilyOf(providerId),
      region: providerRegionOf(providerId),
      accountId,
      label: sanitizeLabel(input.label, accountId),
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    // Create the private profile directory; credentials themselves are never written here by us.
    fs.mkdirSync(getProfileDir(this.hubDir, providerId, accountId), {
      recursive: true,
      mode: 0o700,
    });
    this.state.accounts.push(record);
    this.persist();
    return { ...record };
  }

  setActive(providerId: ProviderId, accountId: string): ProviderAccountRecord {
    if (!isManagedProvider(providerId)) {
      throw new ProviderAccountError('INVALID_PROVIDER', `Unsupported provider: ${String(providerId)}`);
    }
    const found = this.state.accounts.find(
      (a) => a.providerId === providerId && a.accountId === accountId,
    );
    if (!found) {
      throw new ProviderAccountError('ACCOUNT_NOT_FOUND', `Unknown account: ${providerId}/${String(accountId)}`);
    }
    found.updatedAt = this.now();
    this.state.activeByProvider[providerId] = accountId;
    this.persist();
    return { ...found };
  }

  removeAccount(accountKey: string): void {
    const index = this.state.accounts.findIndex((a) => a.accountKey === accountKey);
    if (index < 0) {
      throw new ProviderAccountError('ACCOUNT_NOT_FOUND', `Unknown account: ${accountKey}`);
    }
    const removed = this.state.accounts[index];
    if (removed.accountId === 'default') {
      throw new ProviderAccountError('DEFAULT_IMMUTABLE', 'The default account cannot be removed');
    }
    this.state.accounts.splice(index, 1);
    if (this.state.activeByProvider[removed.providerId] === removed.accountId) {
      this.state.activeByProvider[removed.providerId] = 'default';
    }
    // Metadata only: intentionally leave the on-disk profile untouched.
    this.persist();
  }
}

/** Reverse-map a canonical account key to its ProviderId (sanitized data only). */
function accountProviderId(accountKey: string): ProviderId | null {
  const parsed = parseProviderAccountKey(accountKey);
  return parsed ? parsed.providerId : null;
}
