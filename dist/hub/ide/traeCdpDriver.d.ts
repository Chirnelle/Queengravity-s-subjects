import { TraeSelectorsConfig } from './types';
export interface TraeCdpTarget {
    id?: string;
    type?: string;
    title: string;
    url: string;
    webSocketDebuggerUrl: string;
}
export interface TraeCdpDriverOptions {
    cdpPort: number;
    getSelectors: () => TraeSelectorsConfig;
    fetchImpl?: typeof fetch;
    webSocketImpl?: new (url: string, protocols?: string | string[]) => any;
    now?: () => number;
    connectTimeoutMs?: number;
    commandTimeoutMs?: number;
    listTimeoutMs?: number;
    settleMs?: number;
}
interface TraeCdpPageInfo {
    title: string;
    href: string;
    pathname: string;
}
interface CdpConnection {
    send(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<any>;
    close(): void;
}
export declare function stripPromptFromPageText(pageText: string, wrappedPrompt: string): string;
/** Detect TRAE page quota / rate-limit messages (after removing our own prompt). */
export declare function detectTraeLimitKind(text: string): 'quota_exhausted' | 'rate_limit' | null;
export declare function validateTraeWorkspaceMatch(workspacePath: string, page: TraeCdpPageInfo): {
    ok: true;
} | {
    ok: false;
    expected: string;
    title: string;
    href: string;
    pathname: string;
};
export declare class TraeCdpSession {
    private readonly conn;
    private readonly selectors;
    private readonly driverOptions;
    private wrappedPrompt;
    private closed;
    readonly target: TraeCdpTarget;
    readonly pageInfo: TraeCdpPageInfo;
    constructor(conn: CdpConnection, selectors: TraeSelectorsConfig, target: TraeCdpTarget, pageInfo: TraeCdpPageInfo, driverOptions: TraeCdpDriverOptions);
    private evaluate;
    private settle;
    private clickFirst;
    private focusInput;
    private dispatchEnterKey;
    private submitCurrentInput;
    private insertTextIntoInput;
    dispatch(input: {
        taskId: string;
        workspacePath: string;
        allowedFiles?: string[];
        prompt: string;
    }): Promise<{
        wrappedPrompt: string;
        method: 'clicked' | 'enter';
        newChatClicked: boolean;
    }>;
    sendNudge(taskId: string): Promise<void>;
    hasStopButton(): Promise<boolean>;
    readSanitizedPageText(): Promise<string>;
    readLastReplyText(): Promise<string>;
    close(): void;
}
export declare class TraeCdpDriver {
    private readonly options;
    constructor(options: TraeCdpDriverOptions);
    private get fetchImpl();
    cdpBaseUrl(): string;
    listTargets(): Promise<TraeCdpTarget[]>;
    pickTarget(targets: TraeCdpTarget[], keywords: string[]): TraeCdpTarget;
    probe(): Promise<{
        ok: true;
        targetTitle: string;
        targetUrl: string;
        websocketUrl: string;
    }>;
    openSession(workspacePath: string): Promise<TraeCdpSession>;
}
export {};
//# sourceMappingURL=traeCdpDriver.d.ts.map