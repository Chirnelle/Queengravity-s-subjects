export type ReceiptSecretSource = 'hub_env' | 'advisor_env' | 'advisor_key_file' | 'none';
export interface ResolvedReceiptSecret {
    secret: string;
    source: ReceiptSecretSource;
}
export declare const RECEIPT_KEY_FILENAME = "receipt.key";
/** Mirrors Ask-Neon `receipt_key_path()` (daemon/harness_ledger.py). */
export declare function advisorReceiptKeyPath(env?: NodeJS.ProcessEnv): string;
/** Reads a receipt key file without following symlinks; "" when missing or invalid. */
export declare function readReceiptKeyFile(filePath: string): string;
export declare function resolveReceiptSecret(env?: NodeJS.ProcessEnv): ResolvedReceiptSecret;
//# sourceMappingURL=receiptKey.d.ts.map