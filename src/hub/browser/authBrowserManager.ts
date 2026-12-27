import * as path from 'node:path';
import { assertSafeWebUrl } from '../webTools';
import {
  CdpBrowserManager,
  createLocalBrowserBridge,
  type ActOptions,
  type ExtractOptions,
  type UrlOptions,
} from './cdpBrowser';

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

export class AuthBrowserManager {
  private readonly authRoot: string;
  private readonly allowLocalhost: boolean;
  private readonly skipDnsCheck: boolean;
  private readonly manager: CdpBrowserManager;
  private offscreen = true;

  constructor(opts: AuthBrowserOptions) {
    this.authRoot = path.join(opts.hubDir, 'auth-browser');
    this.allowLocalhost = opts.allowLocalhost === true;
    this.skipDnsCheck = opts.skipDnsCheck === true;
    this.manager = new CdpBrowserManager({
      ...opts,
      hubDir: this.authRoot,
      headless: false,
      offscreen: true,
    });
  }

  inner(): CdpBrowserManager {
    return this.manager;
  }

  get cdpUrl(): string | null {
    return this.manager.cdpUrl;
  }

  set cdpUrl(value: string | null) {
    this.manager.cdpUrl = value;
  }

  isRunning(): boolean {
    return this.manager.isRunning();
  }

  open(url: string, opts: UrlOptions = {}): Promise<string> {
    return this.manager.open(url, opts);
  }

  act(opts: ActOptions): Promise<string> {
    return this.manager.act(opts);
  }

  extract(opts: ExtractOptions = {}): Promise<string> {
    return this.manager.extract(opts);
  }

  screenshot(opts?: { fullPage?: boolean }): Promise<{ path: string; url: string }> {
    return this.manager.screenshot(opts);
  }

  stop(): Promise<void> {
    return this.manager.stop();
  }

  async openLoginWindow(startUrl?: string): Promise<LoginWindowResult> {
    const raw = startUrl?.trim() || 'https://www.google.com';
    const safe = await assertSafeWebUrl(raw, {
      allowLocalhost: this.allowLocalhost,
      skipDnsCheck: this.skipDnsCheck,
    });
    if (this.offscreen && this.manager.isRunning()) {
      await this.manager.stop();
    }
    this.manager.setOffscreen(false);
    this.offscreen = false;
    await this.manager.open(safe.href);
    return {
      ok: true,
      url: safe.href,
      profileDir: path.join(this.authRoot, 'browser-profile'),
    };
  }
}

export function createAuthBrowserBridge(
  manager: AuthBrowserManager,
  opts: AuthBrowserBridgeOptions = {},
) {
  return createLocalBrowserBridge(manager.inner(), opts);
}
