export interface FindBrowserOptions {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    existsSync?: (p: string) => boolean;
}
export interface CdpBrowserOptions {
    hubDir: string;
    headless?: boolean;
    offscreen?: boolean;
    executablePath?: string;
    fetchImpl?: typeof fetch;
    webSocketImpl?: new (url: string) => any;
    spawnImpl?: typeof import('node:child_process').spawn;
    commandTimeoutMs?: number;
    navigationTimeoutMs?: number;
    allowLocalhost?: boolean;
    skipDnsCheck?: boolean;
    onActivity?: (phase: 'start' | 'end') => void;
}
export interface UrlOptions {
    allowLocalhost?: boolean;
    skipDnsCheck?: boolean;
}
export type BrowserAction = 'click' | 'type' | 'select' | 'scroll' | 'press' | 'wait';
export interface ActOptions extends UrlOptions {
    action: BrowserAction;
    ref?: string;
    value?: string | number;
}
export interface ExtractOptions extends UrlOptions {
    selector?: string;
    maxChars?: number;
    format?: 'text' | 'html';
}
export declare function findLocalBrowserExecutable(opts?: FindBrowserOptions): string | null;
export declare class CdpBrowserManager {
    private readonly hubDir;
    private readonly headless;
    private offscreen;
    private readonly executablePath;
    private readonly fetchImpl;
    private readonly webSocketImpl?;
    private readonly spawnImpl;
    private readonly commandTimeoutMs;
    private readonly navigationTimeoutMs;
    private readonly allowLocalhost;
    private readonly skipDnsCheck;
    private readonly onActivity?;
    private child;
    private ws;
    private wsOpen;
    private cdpUrlValue;
    private exited;
    private starting;
    private nextId;
    private activities;
    private pending;
    constructor(opts: CdpBrowserOptions);
    isRunning(): boolean;
    setOffscreen(v: boolean): void;
    get cdpUrl(): string | null;
    set cdpUrl(value: string | null);
    private urlOpts;
    private track;
    ensureStarted(): Promise<void>;
    private startInternal;
    private pickPort;
    private doStart;
    private attachWs;
    private connectWs;
    private handleMessage;
    private dropSocket;
    private rejectPending;
    private send;
    private evaluate;
    private waitReady;
    private snapshot;
    private finalUrl;
    private blocked;
    private format;
    open(url: string, opts?: UrlOptions): Promise<string>;
    act(opts: ActOptions): Promise<string>;
    extract(opts?: ExtractOptions): Promise<string>;
    screenshot(opts?: {
        fullPage?: boolean;
    }): Promise<{
        path: string;
        url: string;
    }>;
    stop(): Promise<void>;
}
export interface LocalBrowserBridgeOptions extends UrlOptions {
    maxChars?: number;
}
export interface BridgeResult {
    ok: boolean;
    output: string;
}
export declare function createLocalBrowserBridge(manager: CdpBrowserManager, opts?: LocalBrowserBridgeOptions): {
    browserOpen: (url: string, o?: UrlOptions) => Promise<BridgeResult>;
    browserAct: (o: ActOptions) => Promise<BridgeResult>;
    browserExtract: (selectorOrOpts?: string | ExtractOptions, maxChars?: number, format?: "text" | "html") => Promise<BridgeResult>;
    browserScreenshot: (fullPage?: boolean) => Promise<BridgeResult>;
};
//# sourceMappingURL=cdpBrowser.d.ts.map