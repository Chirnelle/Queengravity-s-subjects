export interface LocalToolContext {
    cwd: string;
    allowShell: boolean;
    modifiedFiles: Set<string>;
    /** When true, write tools are hidden and rejected; only read-only tools are available. */
    readOnly?: boolean;
    /** Optional write domain (relative to cwd). Writes must stay inside this directory. */
    writeDomain?: string;
    /** Optional explicit write allowlist (relative to cwd). Writes must match one of these paths. */
    allowedWritePaths?: string[];
    /** Optional caller-supplied denylist hook; return true to block read or write. */
    denyPath?: (rel: string, abs: string, op: 'read' | 'write') => boolean;
}
export interface LocalToolSpecOptions {
    readOnly?: boolean;
}
export interface LocalToolCall {
    name: string;
    args: Record<string, unknown>;
}
export interface LocalToolResult {
    ok: boolean;
    output: string;
    modifiedPath?: string;
}
export declare function isShellAuthorized(permissionMode?: string): boolean;
/** Resolve `targetPath` strictly inside `cwd`; throws on traversal outside `cwd` or symlink escape. */
export declare function resolveSafeWorkspacePath(cwd: string, targetPath: string): {
    abs: string;
    rel: string;
};
export declare function getOpenAiToolSchemas(allowShell: boolean, opts?: LocalToolSpecOptions): Array<Record<string, unknown>>;
export declare function getAnthropicToolSchemas(allowShell: boolean, opts?: LocalToolSpecOptions): Array<Record<string, unknown>>;
export declare function getGoogleToolSchemas(allowShell: boolean, opts?: LocalToolSpecOptions): Array<Record<string, unknown>>;
export declare function buildLocalToolsSystemNote(cwd: string, allowShell: boolean, opts?: LocalToolSpecOptions): string;
export declare function executeLocalToolCall(call: LocalToolCall, ctx: LocalToolContext): Promise<LocalToolResult>;
export declare function isUnsupportedToolsError(status: number, bodyText: string): boolean;
//# sourceMappingURL=apiAgentTools.d.ts.map