#!/usr/bin/env node
/**
 * Capability & layout-family detector for Antigravity Desktop host builds (P3).
 *
 * Replaces fragile version-string checks ("2.41.1" / "2.41.3" / "2.42.0") with
 * structural capability detection over `app.asar` and `language_server.exe`.
 * Minor/patch version bumps with unchanged layout families produce the exact
 * same capability fingerprint and require zero code updates.
 */
import * as asar from '@electron/asar';
import fs from 'node:fs';
import path from 'node:path';
import { ORIGINAL_LANGUAGE_SERVER_URL, PATCHED_LANGUAGE_SERVER_URL } from './language-server-binary-patch.mjs';
import { resolveLanguageServerBinary } from './app-process.mjs';

export const CAPABILITY_SCHEMA_VERSION = 1;

export const LS_LAYOUT_FAMILIES = Object.freeze({
  SHARED_HTTP_SPREAD: 'shared-ls-http-spread',
  SHARED_CSRF_SPREAD: 'shared-ls-csrf-spread',
  SHARED_LEGACY: 'shared-ls-legacy',
  INLINE: 'inline-ls',
  UNKNOWN: 'unknown',
});

export const PRELOAD_FAMILIES = Object.freeze({
  SCRIPTJAIL_V2: 'preload-scriptjail-v2',
  STANDARD: 'preload-standard',
  UNKNOWN: 'unknown',
});

export const BINARY_ENDPOINT_MODES = Object.freeze({
  ORIGINAL_URL: 'original-url',
  PATCHED_URL: 'patched-url',
  MISSING: 'missing-binary',
  UNKNOWN: 'unknown',
});

function toUtf8(value) {
  if (value === null || value === undefined) return '';
  return Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
}

/**
 * Detect host layout family and structural capabilities from an abstract reader.
 *
 * @param {object} input
 * @param {(relPath: string) => Buffer | string | null | undefined} input.readVendorFile
 * @param {(relPath: string) => boolean} [input.hasVendorFile]
 * @param {Buffer | null} [input.binaryBuffer]
 * @param {string} [input.appVersion]
 */
export function detectHostCapabilities({
  readVendorFile,
  hasVendorFile,
  binaryBuffer = null,
  appVersion,
}) {
  const safeRead = (rel) => {
    try {
      return toUtf8(readVendorFile(rel));
    } catch {
      return '';
    }
  };
  const exists = (rel) => {
    if (typeof hasVendorFile === 'function') {
      try {
        return Boolean(hasVendorFile(rel));
      } catch {
        return false;
      }
    }
    return safeRead(rel).length > 0;
  };

  let resolvedVersion = appVersion || 'unknown';
  if (!appVersion) {
    const pkgRaw = safeRead('package.json');
    if (pkgRaw) {
      try {
        const parsed = JSON.parse(pkgRaw);
        if (parsed?.version) resolvedVersion = String(parsed.version);
      } catch {
        /* keep unknown */
      }
    }
  }

  const lsDefaultsSrc = safeRead('dist/lsDefaults.js');
  const lsServerSrc = safeRead('dist/languageServer.js');
  const preloadSrc = safeRead('dist/preload.js');
  const hasScriptJailLockdown = exists('dist/scriptJailLockdown.js');

  const sharedLsDefaults = lsDefaultsSrc.includes('baseLsArgs');
  const optionalHttpPortSpread =
    sharedLsDefaults && /--http_server_port/.test(lsDefaultsSrc) && /\.\.\.\(/.test(lsDefaultsSrc);
  const optionalCsrfSpread =
    sharedLsDefaults && /\.\.\.\([^)]*csrfToken[^)]*--csrf_token/.test(lsDefaultsSrc);

  let lsLayoutFamily = LS_LAYOUT_FAMILIES.UNKNOWN;
  if (sharedLsDefaults) {
    if (optionalHttpPortSpread) lsLayoutFamily = LS_LAYOUT_FAMILIES.SHARED_HTTP_SPREAD;
    else if (optionalCsrfSpread) lsLayoutFamily = LS_LAYOUT_FAMILIES.SHARED_CSRF_SPREAD;
    else if (lsDefaultsSrc.includes('--csrf_token')) lsLayoutFamily = LS_LAYOUT_FAMILIES.SHARED_LEGACY;
  } else if (lsServerSrc.includes('startLanguageServer') && lsServerSrc.includes('--cloud_code_endpoint')) {
    lsLayoutFamily = LS_LAYOUT_FAMILIES.INLINE;
  }

  const scriptJailV2 =
    hasScriptJailLockdown ||
    /scriptJailProtocol\s*:\s*2/.test(preloadSrc) ||
    preloadSrc.includes('agyComputerPreview');
  const wcvHoleReporter = preloadSrc.includes('installWcvThreeLayerHoleReporter');
  const themeAutoSync = preloadSrc.includes('installHubSurfaceThemeAutoSync');

  let preloadFamily = PRELOAD_FAMILIES.UNKNOWN;
  if (preloadSrc.length > 0) {
    preloadFamily = scriptJailV2 ? PRELOAD_FAMILIES.SCRIPTJAIL_V2 : PRELOAD_FAMILIES.STANDARD;
  }

  let binaryEndpointMode = BINARY_ENDPOINT_MODES.MISSING;
  if (Buffer.isBuffer(binaryBuffer)) {
    const hasOriginal = binaryBuffer.includes(ORIGINAL_LANGUAGE_SERVER_URL);
    const hasPatched = binaryBuffer.includes(PATCHED_LANGUAGE_SERVER_URL);
    if (hasOriginal && !hasPatched) binaryEndpointMode = BINARY_ENDPOINT_MODES.ORIGINAL_URL;
    else if (hasPatched && !hasOriginal) binaryEndpointMode = BINARY_ENDPOINT_MODES.PATCHED_URL;
    else binaryEndpointMode = BINARY_ENDPOINT_MODES.UNKNOWN;
  }

  const capabilities = {
    sharedLsDefaults,
    optionalHttpPortSpread,
    optionalCsrfSpread,
    scriptJailV2,
    wcvHoleReporter,
    themeAutoSync,
    languageServerUrlPatchable:
      binaryEndpointMode === BINARY_ENDPOINT_MODES.ORIGINAL_URL ||
      binaryEndpointMode === BINARY_ENDPOINT_MODES.PATCHED_URL,
  };

  return {
    schemaVersion: CAPABILITY_SCHEMA_VERSION,
    appVersion: resolvedVersion,
    lsLayoutFamily,
    preloadFamily,
    binaryEndpointMode,
    capabilities,
    fingerprint: `${lsLayoutFamily}|${preloadFamily}|${binaryEndpointMode}`,
  };
}

/**
 * Inspect an installed Antigravity `resources/` directory (`app.asar` + `bin/language_server.exe`).
 */
export function detectHostCapabilitiesFromAsar(resourcesDir) {
  const archive = path.join(resourcesDir, 'app.asar');
  const binary = resolveLanguageServerBinary(resourcesDir);
  if (!fs.existsSync(archive)) {
    return detectHostCapabilities({
      readVendorFile: () => '',
      hasVendorFile: () => false,
      binaryBuffer: fs.existsSync(binary) ? fs.readFileSync(binary) : null,
    });
  }
  const entries = new Set(
    asar.listPackage(archive).map((entry) => entry.replace(/^[/\\]+/, '').replace(/\\/g, '/')),
  );
  return detectHostCapabilities({
    readVendorFile: (rel) => asar.extractFile(archive, rel),
    hasVendorFile: (rel) => entries.has(rel.replace(/^[/\\]+/, '').replace(/\\/g, '/')),
    binaryBuffer: fs.existsSync(binary) ? fs.readFileSync(binary) : null,
  });
}
