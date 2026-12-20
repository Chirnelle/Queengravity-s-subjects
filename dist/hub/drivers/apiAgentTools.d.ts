export interface LocalToolContext {
    cwd: string;
    allowShell: boolean;
    modifiedFiles: Set<string>;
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
/** Resolve `targetPath` strictly inside `cwd`; throws on traversal outside `cwd`. */
export declare function resolveSafeWorkspacePath(cwd: string, targetPath: string): {
    abs: string;
    rel: string;
};
export declare function getOpenAiToolSchemas(allowShell: boolean): Array<Record<string, unknown>>;
export declare function getAnthropicToolSchemas(allowShell: boolean): Array<Record<string, unknown>>;
export declare function getGoogleToolSchemas(allowShell: boolean): Array<Record<string, unknown>>;
export declare function buildLocalToolsSystemNote(cwd: string, allowShell: boolean): string;
export declare function executeLocalToolCall(call: LocalToolCall, ctx: LocalToolContext): Promise<LocalToolResult>;
export declare function isUnsupportedToolsError(status: number, bodyText: string): boolean;
//# sourceMappingURL=apiAgentTools.d.ts.map