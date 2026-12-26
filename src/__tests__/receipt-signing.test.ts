import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeReceiptSha256, receiptMessage, verifyWorkerReceipt } from '../hub/bossPolicy';
import { executeNativeSubagent } from '../hub/nativeSubagentExecutor';
import type { AgyNativeRunResult } from '../hub/drivers/agyNativeDriver';
import { advisorReceiptKeyPath, resolveReceiptSecret } from '../hub/receiptKey';

/*
 * Worker receipts v2, shared with Ask-Neon `compute_receipt_sha256`
 * (daemon/harness_ledger.py). The vectors were produced by Ask-Neon's Python
 * and are asserted verbatim by Ask-Neon tests/test_receipt_signing.py.
 */
const VECTOR_SECRET = 'agy-receipt-test-key';
const VECTOR_1 = {
  taskId: 'cmd_123',
  workerId: 'native_subagent:pro',
  billingDomain: 'antigravity_native',
  postSnapshotHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  verifyExitCode: 0,
};
const VECTOR_1_MESSAGE =
  '14:agy-receipt-v2,7:cmd_123,19:native_subagent:pro,18:antigravity_native,' +
  '64:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855,1:0,';
const VECTOR_1_RECEIPT = '0744dbb2e41df106b8af05573520bd0639b15d985063efee6a0c62c85e0084e2';
const VECTOR_2 = {
  taskId: '任务|1',
  workerId: 'w:|x',
  billingDomain: 'antigravity_native',
  postSnapshotHash: '',
  verifyExitCode: -1,
};
const VECTOR_2_RECEIPT = '0518a3dfd88c75c99c4326b56b60d5d136b94f277a60c6cf73ab49f7573aecc1';

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-receipt-'));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('worker receipt v2 (Ask-Neon parity)', () => {
  it('matches the Ask-Neon vectors', () => {
    expect(receiptMessage(VECTOR_1).toString('utf8')).toBe(VECTOR_1_MESSAGE);
    expect(computeReceiptSha256({ ...VECTOR_1, daemonSecret: VECTOR_SECRET })).toBe(VECTOR_1_RECEIPT);
    expect(computeReceiptSha256({ ...VECTOR_2, daemonSecret: `  ${VECTOR_SECRET}  ` })).toBe(VECTOR_2_RECEIPT);
  });

  it('refuses to sign without a secret', () => {
    expect(() => computeReceiptSha256({ ...VECTOR_1, daemonSecret: '  ' })).toThrow('RECEIPT_KEY_MISSING');
    expect(() => computeReceiptSha256({ ...VECTOR_1 })).toThrow('RECEIPT_KEY_MISSING');
  });

  it('verifies only the signed facts', () => {
    const signed = { ...VECTOR_1, daemonSecret: VECTOR_SECRET };
    expect(verifyWorkerReceipt(signed, VECTOR_1_RECEIPT).ok).toBe(true);
    expect(verifyWorkerReceipt(signed, VECTOR_1_RECEIPT.toUpperCase()).ok).toBe(true);
    const changes: Array<Partial<typeof VECTOR_1>> = [
      { taskId: 'cmd_124' },
      { workerId: 'native_subagent:flash' },
      { billingDomain: 'external_cheap' },
      { postSnapshotHash: '0'.repeat(64) },
      { verifyExitCode: 1 },
    ];
    for (const change of changes) {
      expect(verifyWorkerReceipt({ ...signed, ...change }, VECTOR_1_RECEIPT).code).toBe('RECEIPT_MISMATCH');
    }
    expect(verifyWorkerReceipt({ ...signed, daemonSecret: 'other' }, VECTOR_1_RECEIPT).code).toBe('RECEIPT_MISMATCH');
    expect(verifyWorkerReceipt({ ...signed, daemonSecret: '' }, VECTOR_1_RECEIPT).code).toBe('RECEIPT_KEY_MISSING');
    expect(verifyWorkerReceipt(signed, 'nope').code).toBe('RECEIPT_MISSING');
  });
});

describe('receipt secret resolution', () => {
  function advisorHomeWithKey(content: string): string {
    const home = makeTmp();
    fs.writeFileSync(path.join(home, 'receipt.key'), content);
    return home;
  }

  it('reads the key file Ask-Neon writes under AG_ADVISOR_HOME', () => {
    const key = 'a'.repeat(64);
    const home = advisorHomeWithKey(`${key}\n`);
    expect(advisorReceiptKeyPath({ AG_ADVISOR_HOME: home })).toBe(path.join(home, 'receipt.key'));
    expect(resolveReceiptSecret({ AG_ADVISOR_HOME: home })).toEqual({ secret: key, source: 'advisor_key_file' });
  });

  it('prefers the Hub override, then the shared env var, then the key file', () => {
    const home = advisorHomeWithKey('b'.repeat(64));
    expect(
      resolveReceiptSecret({
        AG_ADVISOR_HOME: home,
        AG_ADVISOR_DAEMON_SECRET: 'shared',
        SUBJECT_HARNESS_RECEIPT_SECRET: ' hub-only ',
      }),
    ).toEqual({ secret: 'hub-only', source: 'hub_env' });
    expect(resolveReceiptSecret({ AG_ADVISOR_HOME: home, AG_ADVISOR_DAEMON_SECRET: 'shared' })).toEqual({
      secret: 'shared',
      source: 'advisor_env',
    });
  });

  it('ignores a missing or malformed key file', () => {
    expect(resolveReceiptSecret({ AG_ADVISOR_HOME: makeTmp() })).toEqual({ secret: '', source: 'none' });
    expect(resolveReceiptSecret({ AG_ADVISOR_HOME: advisorHomeWithKey('not-a-key') }).source).toBe('none');
  });

  it.skipIf(process.platform === 'win32')('ignores a symlinked key file', () => {
    const home = makeTmp();
    const target = path.join(home, 'elsewhere.key');
    fs.writeFileSync(target, 'c'.repeat(64));
    fs.symlinkSync(target, path.join(home, 'receipt.key'));
    expect(resolveReceiptSecret({ AG_ADVISOR_HOME: home }).source).toBe('none');
  });
});

describe('native-run receipts', () => {
  const fakeRun = async (): Promise<AgyNativeRunResult> => ({
    ok: true,
    exitCode: 0,
    signal: null,
    timedOut: false,
    modelSlug: 'pro',
    finalText: 'done',
    events: [],
    tokenUsage: {},
    durationMs: 1,
    billingDomain: 'antigravity_native',
    quotaExhausted: false,
    rateLimited: false,
    stderr: '',
  });

  function nativeEnv(advisorHome: string): NodeJS.ProcessEnv {
    return {
      SUBJECT_HARNESS_NATIVE_SUBAGENT_ENABLED: 'true',
      SUBJECT_HARNESS_NATIVE_ESCALATION_ENABLED: 'true',
      AG_ADVISOR_HOME: advisorHome,
    };
  }

  function run(env: NodeJS.ProcessEnv, taskId: string) {
    const dir = makeTmp();
    return executeNativeSubagent(
      {
        taskId,
        prompt: 'fix multi-file bug',
        cwd: dir,
        commandId: taskId,
        sessionId: 'sess-1',
        taskKind: 'multi_file',
        complexity: 'high',
        fileCount: 3,
        hasVerifyCmd: true,
        priorCheapAttempts: 2,
        priorCheapFailures: [{ exitCode: 1 }, { verifyFailed: true }],
        priorExternalMidAttempts: 1,
        postSnapshotHash: 'ab'.repeat(32),
      },
      { hubDir: dir, env, runAgy: fakeRun },
    );
  }

  it("signs with Ask-Neon's key file and returns the facts needed to verify", async () => {
    const key = 'd'.repeat(64);
    const home = makeTmp();
    fs.writeFileSync(path.join(home, 'receipt.key'), key);
    const outcome = await run(nativeEnv(home), 'cmd_native_1');
    expect(outcome.dispatched).toBe(true);
    expect(outcome.receipt_signed).toBe(true);
    expect(outcome.receipt_version).toBe('v2');
    expect(outcome).toMatchObject({
      task_id: 'cmd_native_1',
      worker_id: 'native_subagent:pro',
      post_snapshot_hash: 'ab'.repeat(32),
      verify_exit_code: 0,
      billing_domain: 'antigravity_native',
    });
    const check = verifyWorkerReceipt(
      {
        taskId: outcome.task_id ?? '',
        workerId: outcome.worker_id ?? '',
        billingDomain: outcome.billing_domain,
        postSnapshotHash: outcome.post_snapshot_hash ?? '',
        verifyExitCode: outcome.verify_exit_code ?? -1,
        daemonSecret: key,
      },
      outcome.receipt_sha256,
    );
    expect(check.ok).toBe(true);
  });

  it('signs nothing when no secret is configured', async () => {
    const outcome = await run(nativeEnv(makeTmp()), 'cmd_native_2');
    expect(outcome.dispatched).toBe(true);
    expect(outcome.receipt_sha256).toBe('');
    expect(outcome.receipt_signed).toBe(false);
    expect(outcome.receipt_error).toBe('RECEIPT_KEY_MISSING');
  });
});
