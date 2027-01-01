export interface LocalToolSwarmBridge {
    runId: string;
    memberName: string;
    postMessage: (input: {
        to: string[];
        kind: 'update' | 'question' | 'handoff' | 'review' | 'blocker' | 'done';
        text: string;
        artifacts?: string[];
    }) => {
        seq: number;
        from: string;
        to: string[];
        kind: string;
        text: string;
    };
    readMessages: (sinceSeq?: number, limit?: number) => Array<{
        seq: number;
        from: string;
        to: string[];
        kind: string;
        text: string;
    }>;
    spawnHelper?: (spec: {
        name: string;
        role: string;
        brief: string;
        readOnly?: boolean;
        writeDomain?: string;
        allowedPaths?: string[];
    }) => {
        name: string;
        role: string;
        status: string;
    };
}
export interface LocalToolWebBridge {
    search: (query: string, count?: number) => Promise<LocalToolResult>;
    fetch: (url: string, maxChars?: number, raw?: boolean) => Promise<LocalToolResult>;
    /** L2 interactive browser tools (optional). */
    browserOpen?: (url: string) => Promise<LocalToolResult>;
    browserAct?: (input: {
        action: string;
        ref?: string;
        value?: string;
    }) => Promise<LocalToolResult>;
    browserExtract?: (selector?: string, maxChars?: number, format?: 'text' | 'html') => Promise<LocalToolResult>;
    browserScreenshot?: (fullPage?: boolean) => Promise<LocalToolResult>;
}
export interface LocalToolContext {
    cwd: string;
    allowShell: boolean;
    modifiedFiles: Set<string>;
    /** When true, write tools are hidden and rejected; only read-only tools are available. */
    readOnly?: boolean;
    /** Optional L1 web bridge (web_search/web_fetch). Implies read-only isolation. */
    web?: LocalToolWebBridge;
    /** Optional write domain (absolute, or relative to cwd). Writes must stay inside this directory. */
    writeDomain?: string;
    /** Optional explicit write allowlist (absolute, relative to cwd, or globs). Writes must match one entry. */
    allowedWritePaths?: string[];
    /** Optional caller-supplied denylist hook; return true to block read or write. */
    denyPath?: (rel: string, abs: string, op: 'read' | 'write') => boolean;
    /** REQ-059: Active Swarm board bridge (only present when Swarm is enabled for this run). */
    swarm?: LocalToolSwarmBridge;
    /** Dynamic per-tool output character ceiling computed from remaining context headroom. */
    maxToolOutputChars?: number;
}
export interface LocalToolSpecOptions {
    readOnly?: boolean;
    swarmEnabled?: boolean;
    swarmAllowSpawn?: boolean;
    webEnabled?: boolean;
    browserEnabled?: boolean;
}
export interface LocalToolCall {
    name: string;
    args: Record<string, unknown>;
}
export interface LocalToolResult {
    ok: boolean;
    output: string;
    modifiedPath?: string;
    /** True when the output was folded/truncated to respect `maxToolOutputChars`. */
    truncated?: boolean;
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