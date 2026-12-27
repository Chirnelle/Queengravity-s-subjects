import { CdpBrowserManager, type ActOptions, type ExtractOptions, type UrlOptions } from './cdpBrowser';
export interface AuthBrowserOptions {
    hubDir: string;
    executablePath?: string;
    allowLocalhost?: boolean;
    skipDnsCheck?: boolean;
    onActivity?: (phase: 'start' | 'end') => void;
    fetchImpl?: typeof fetch;
    webSocketImpl?: new (url: string) => any;
    spawnImpl?: typeof import('node:child_process').spawn;
}
export interface AuthBrowserBridgeOptions {
    allowLocalhost?: boolean;
}
export interface LoginWindowResult {
    ok: true;
    url: string;
    profileDir: string;
}
export declare class AuthBrowserManager {
    private readonly authRoot;
    private readonly allowLocalhost;
    private readonly skipDnsCheck;
    private readonly manager;
    private offscreen;
    constructor(opts: AuthBrowserOptions);
    inner(): CdpBrowserManager;
    get cdpUrl(): string | null;
    set cdpUrl(value: string | null);
    isRunning(): boolean;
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
    openLoginWindow(startUrl?: string): Promise<LoginWindowResult>;
}
export declare function createAuthBrowserBridge(manager: AuthBrowserManager, opts?: AuthBrowserBridgeOptions): {
    browserOpen: (url: string, o?: UrlOptions) => Promise<import("./cdpBrowser").BridgeResult>;
    browserAct: (o: ActOptions) => Promise<import("./cdpBrowser").BridgeResult>;
    browserExtract: (selectorOrOpts?: string | ExtractOptions, maxChars?: number, format?: "text" | "html") => Promise<import("./cdpBrowser").BridgeResult>;
    browserScreenshot: (fullPage?: boolean) => Promise<import("./cdpBrowser").BridgeResult>;
};
//# sourceMappingURL=authBrowserManager.d.ts.map