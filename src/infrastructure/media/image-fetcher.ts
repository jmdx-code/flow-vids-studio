import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import type { MediaAsset, MediaSourceType } from '../../shared/types.js';

const execFileAsync = promisify(execFile);

export type ImageFormat = 'png' | 'jpeg' | 'webp' | 'gif' | 'bmp';

export interface DetectedImageMagic {
  readonly format: ImageFormat;
  readonly mimeType: string;
  readonly ext: string;
}

export interface DnsAddress {
  readonly address: string;
  readonly family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<ReadonlyArray<DnsAddress>>;
export type ImageFetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface SsrfCheckOptions {
  /** ONLY for unit tests hitting a local loopback mock HTTP server. */
  allowLoopbackForTest?: boolean;
  /** Optional DNS lookup override for unit tests. */
  lookupFn?: DnsLookupFn;
}

export interface IngestImageOptions extends SsrfCheckOptions {
  readonly input: string;
  readonly projectId: string;
  readonly cacheDir: string;
  readonly startingOrderIndex?: number;
  readonly existingAssets?: ReadonlyArray<MediaAsset>;
  readonly ffmpegPath?: string | null;
  readonly fetchFn?: ImageFetchFn;
  readonly signal?: AbortSignal;
  /** Max allowed image download size in bytes (default 25 MiB). */
  readonly maxImageBytes?: number;
  /** Per-request network timeout in milliseconds (default 20_000). */
  readonly timeoutMs?: number;
}

export interface IngestImageResult {
  /** Newly added unique assets (deduplicated by SHA-256 against `existingAssets` and within batch). */
  readonly assets: MediaAsset[];
  /** Existing assets matched by SHA-256 deduplication. */
  readonly reusedAssets: MediaAsset[];
  readonly deduplicatedCount: number;
  readonly warnings: string[];
}

export const MAX_IMAGE_DOWNLOAD_BYTES = 25 * 1024 * 1024;
export const DEFAULT_IMAGE_TIMEOUT_MS = 20_000;
export const MAX_REDIRECT_HOPS = 5;

const ALLOWED_LOCAL_IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
]);

const GOOGLE_DRIVE_HOSTS = new Set([
  'drive.google.com',
  'docs.google.com',
  'drive.usercontent.google.com',
]);

const GOOGLE_PHOTOS_HOSTS = new Set(['photos.app.goo.gl', 'photos.google.com']);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  const results = await dns.lookup(hostname, { all: true, verbatim: true });
  return results;
};

// ============================================================================
// 1. Source Classification & Google Drive URL Parsing
// ============================================================================

function hasNonHttpUriScheme(input: string): string | null {
  // Single-letter prefixes like "C:\..." or "D:/..." are Windows drive paths, not URI schemes.
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]+):/.exec(input);
  if (!match) return null;
  const scheme = (match[1] ?? '').toLowerCase();
  if (scheme === 'http' || scheme === 'https') return null;
  return scheme;
}

export function classifyImageSource(input: string): MediaSourceType {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('IMAGE_SOURCE_EMPTY');
  }

  const forbiddenScheme = hasNonHttpUriScheme(trimmed);
  if (forbiddenScheme) {
    throw new Error(`SSRF_SCHEME_REJECTED: unsupported scheme "${forbiddenScheme}:"`);
  }

  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`IMAGE_URL_INVALID: "${trimmed}"`);
    }
    const host = parsed.hostname.toLowerCase();
    if (GOOGLE_DRIVE_HOSTS.has(host)) {
      return 'google_drive';
    }
    if (GOOGLE_PHOTOS_HOSTS.has(host)) {
      return 'google_photos';
    }
    return 'https_url';
  }

  // Reject Windows UNC/SMB network paths (\\host\share or //host/share) and NTFS ADS (file.png:stream).
  if (/^(?:\\\\|\/\/)/.test(trimmed)) {
    throw new Error(`SSRF_UNC_PATH_REJECTED: network UNC/SMB path is not allowed ("${trimmed}")`);
  }
  const pathWithoutDrive = /^[a-zA-Z]:/.test(trimmed) ? trimmed.slice(2) : trimmed;
  if (pathWithoutDrive.includes(':')) {
    throw new Error(`LOCAL_PATH_ADS_REJECTED: alternate data stream path is not allowed ("${trimmed}")`);
  }

  return 'local_file';
}

export function extractGoogleDriveFolderId(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!GOOGLE_DRIVE_HOSTS.has(host)) return null;

  const match = /\/folders\/([a-zA-Z0-9_-]{3,})/.exec(parsed.pathname);
  return match?.[1] ?? null;
}

export function extractGoogleDriveFileId(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!GOOGLE_DRIVE_HOSTS.has(host)) return null;

  // Folder links are not single files.
  if (parsed.pathname.includes('/folders/')) {
    return null;
  }

  const filePathMatch = /\/file\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]{3,})/.exec(parsed.pathname);
  if (filePathMatch?.[1]) {
    return filePathMatch[1];
  }

  const shortDMatch = /\/d\/([a-zA-Z0-9_-]{3,})/.exec(parsed.pathname);
  if (shortDMatch?.[1]) {
    return shortDMatch[1];
  }

  const queryId = parsed.searchParams.get('id')?.trim();
  if (queryId && /^[a-zA-Z0-9_-]{3,}$/.test(queryId)) {
    return queryId;
  }

  return null;
}

// ============================================================================
// 2. IP Classification & SSRF Guard
// ============================================================================

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  const a = nums[0];
  const b = nums[1];
  const c = nums[2];
  const d = nums[3];
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
  return [a, b, c, d];
}

function isPrivateIpv4Octets(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function expandIpv6Groups(rawIp: string): number[] | null {
  if (!net.isIPv6(rawIp)) return null;

  let ip = rawIp.toLowerCase();
  // Convert embedded IPv4 tail (e.g., ::ffff:127.0.0.1) into two hex groups.
  const lastColon = ip.lastIndexOf(':');
  if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(ip.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      out.push(parseInt(token, 16));
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parseSide(halves[0] ?? '');
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(halves[0] ?? '');
  const right = parseSide(halves[1] ?? '');
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function normalizeIpLiteral(raw: string): string {
  let s = raw.trim();
  if (s.startsWith('[') && s.endsWith(']')) {
    s = s.slice(1, -1);
  }
  const zoneIdx = s.indexOf('%');
  if (zoneIdx >= 0) {
    s = s.slice(0, zoneIdx);
  }
  return s;
}

function groupsToEmbeddedIpv4(hi: number, lo: number): [number, number, number, number] {
  return [(hi >>> 8) & 0xff, hi & 0xff, (lo >>> 8) & 0xff, lo & 0xff];
}

export function isLoopbackIp(rawIp: string): boolean {
  const ip = normalizeIpLiteral(rawIp);
  const v4 = parseIpv4Octets(ip);
  if (v4) {
    return v4[0] === 127;
  }
  const v6 = expandIpv6Groups(ip);
  if (!v6) return false;
  const isV6Loopback =
    v6[0] === 0 &&
    v6[1] === 0 &&
    v6[2] === 0 &&
    v6[3] === 0 &&
    v6[4] === 0 &&
    v6[5] === 0 &&
    v6[6] === 0 &&
    v6[7] === 1;
  if (isV6Loopback) return true;

  // IPv4-mapped ::ffff:127.x.x.x
  if (
    v6[0] === 0 &&
    v6[1] === 0 &&
    v6[2] === 0 &&
    v6[3] === 0 &&
    v6[4] === 0 &&
    v6[5] === 0xffff
  ) {
    const mapped = groupsToEmbeddedIpv4(v6[6] ?? 0, v6[7] ?? 0);
    return mapped[0] === 127;
  }
  return false;
}

/**
 * Returns `true` if `rawIp` is a private, loopback, link-local, CGNAT, multicast,
 * reserved, or invalid IP address (fails closed on malformed input).
 */
export function isPrivateIp(rawIp: string): boolean {
  const ip = normalizeIpLiteral(rawIp);
  if (!ip) return true;

  const v4 = parseIpv4Octets(ip);
  if (v4) {
    return isPrivateIpv4Octets(v4);
  }

  const v6 = expandIpv6Groups(ip);
  if (!v6) {
    return true;
  }

  const g0 = v6[0] ?? 0;
  const g1 = v6[1] ?? 0;
  const g2 = v6[2] ?? 0;
  const g3 = v6[3] ?? 0;
  const g4 = v6[4] ?? 0;
  const g5 = v6[5] ?? 0;
  const g6 = v6[6] ?? 0;
  const g7 = v6[7] ?? 0;

  // Unspecified :: and loopback ::1
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0) {
    if (g7 === 0 || g7 === 1) return true;
  }

  // IPv4-mapped ::ffff:0:0/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateIpv4Octets(groupsToEmbeddedIpv4(g6, g7));
  }

  // Deprecated IPv4-compatible ::/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPrivateIpv4Octets(groupsToEmbeddedIpv4(g6, g7));
  }

  // NAT64 64:ff9b::/96
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPrivateIpv4Octets(groupsToEmbeddedIpv4(g6, g7));
  }

  // 6to4 2002::/16
  if (g0 === 0x2002) {
    return isPrivateIpv4Octets(groupsToEmbeddedIpv4(g1, g2));
  }

  // Unique Local fc00::/7
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // Link-Local fe80::/10
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // Deprecated site-local fec0::/10
  if ((g0 & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((g0 & 0xff00) === 0xff00) return true;
  // Documentation 2001:db8::/32
  if (g0 === 0x2001 && g1 === 0x0db8) return true;

  return false;
}

export async function assertUrlSafeForFetch(
  rawUrl: string,
  options: SsrfCheckOptions = {},
): Promise<URL> {
  const trimmed = rawUrl.trim();
  const forbiddenScheme = hasNonHttpUriScheme(trimmed);
  if (forbiddenScheme) {
    throw new Error(`SSRF_SCHEME_REJECTED: unsupported scheme "${forbiddenScheme}:"`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`SSRF_URL_INVALID: "${rawUrl}"`);
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`SSRF_SCHEME_REJECTED: "${parsed.protocol}"`);
  }

  if (parsed.protocol === 'http:' && !options.allowLoopbackForTest) {
    throw new Error(`SSRF_HTTPS_REQUIRED: plain HTTP URL rejected "${parsed.href}"`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('SSRF_CREDENTIALS_REJECTED: URLs with embedded credentials are not allowed');
  }

  const rawHost = parsed.hostname.toLowerCase();
  const host = normalizeIpLiteral(rawHost);
  if (!host) {
    throw new Error('SSRF_HOST_EMPTY');
  }

  const allowLoopback = options.allowLoopbackForTest === true;

  // Reject local/internal pseudo-TLDs unless explicitly testing localhost loopback.
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    if (!(allowLoopback && (host === 'localhost' || host.endsWith('.localhost')))) {
      throw new Error(`SSRF_PRIVATE_HOST_REJECTED: "${host}"`);
    }
  }

  // Direct IP literal check.
  if (net.isIP(host) !== 0) {
    if (isPrivateIp(host) && !(allowLoopback && isLoopbackIp(host))) {
      throw new Error(`SSRF_PRIVATE_IP_REJECTED: "${host}"`);
    }
    return parsed;
  }

  const lookupFn = options.lookupFn ?? defaultDnsLookup;
  const addresses = await lookupFn(host);
  if (!addresses || addresses.length === 0) {
    throw new Error(`SSRF_DNS_EMPTY: could not resolve "${host}"`);
  }

  for (const record of addresses) {
    if (isPrivateIp(record.address) && !(allowLoopback && isLoopbackIp(record.address))) {
      throw new Error(
        `SSRF_PRIVATE_IP_REJECTED: "${host}" resolved to private address "${record.address}"`,
      );
    }
  }

  return parsed;
}

// ============================================================================
// 3. Magic-Byte Inspection & Lightweight Dimension Parsing
// ============================================================================

export function detectImageMagic(buf: Uint8Array): DetectedImageMagic | null {
  if (buf.byteLength < 3) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.byteLength >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { format: 'png', mimeType: 'image/png', ext: '.png' };
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { format: 'jpeg', mimeType: 'image/jpeg', ext: '.jpg' };
  }

  // WebP: RIFF .... WEBP
  if (
    buf.byteLength >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { format: 'webp', mimeType: 'image/webp', ext: '.webp' };
  }

  // GIF87a / GIF89a
  if (
    buf.byteLength >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return { format: 'gif', mimeType: 'image/gif', ext: '.gif' };
  }

  // BMP: BM (42 4D)
  if (buf.byteLength >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return { format: 'bmp', mimeType: 'image/bmp', ext: '.bmp' };
  }

  return null;
}

function parseImageDimensions(
  buf: Buffer,
  format: ImageFormat,
): { width: number | null; height: number | null } {
  try {
    if (format === 'png' && buf.byteLength >= 24) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      return width > 0 && height > 0 ? { width, height } : { width: null, height: null };
    }
    if (format === 'gif' && buf.byteLength >= 10) {
      const width = buf.readUInt16LE(6);
      const height = buf.readUInt16LE(8);
      return width > 0 && height > 0 ? { width, height } : { width: null, height: null };
    }
    if (format === 'bmp' && buf.byteLength >= 26) {
      const width = Math.abs(buf.readInt32LE(18));
      const height = Math.abs(buf.readInt32LE(22));
      return width > 0 && height > 0 ? { width, height } : { width: null, height: null };
    }
    if (format === 'jpeg' && buf.byteLength >= 4) {
      let offset = 2;
      while (offset + 4 < buf.byteLength) {
        if (buf[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = buf[offset + 1];
        if (marker === undefined) break;
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2;
          continue;
        }
        if (marker === 0xd9 || marker === 0xda) break;
        const segmentLen = buf.readUInt16BE(offset + 2);
        if (segmentLen < 2 || offset + 2 + segmentLen > buf.byteLength) break;
        if (
          marker === 0xc0 ||
          marker === 0xc1 ||
          marker === 0xc2 ||
          marker === 0xc3
        ) {
          if (offset + 9 <= buf.byteLength) {
            const height = buf.readUInt16BE(offset + 5);
            const width = buf.readUInt16BE(offset + 7);
            if (width > 0 && height > 0) return { width, height };
          }
          break;
        }
        offset += 2 + segmentLen;
      }
    }
    if (format === 'webp' && buf.byteLength >= 30) {
      const chunkHeader = buf.toString('ascii', 12, 16);
      if (chunkHeader === 'VP8X') {
        const width = 1 + ((buf[24] ?? 0) | ((buf[25] ?? 0) << 8) | ((buf[26] ?? 0) << 16));
        const height = 1 + ((buf[27] ?? 0) | ((buf[28] ?? 0) << 8) | ((buf[29] ?? 0) << 16));
        if (width > 0 && height > 0) return { width, height };
      } else if (chunkHeader === 'VP8 ' && buf.byteLength >= 30) {
        const width = buf.readUInt16LE(26) & 0x3fff;
        const height = buf.readUInt16LE(28) & 0x3fff;
        if (width > 0 && height > 0) return { width, height };
      } else if (chunkHeader === 'VP8L' && buf.byteLength >= 25) {
        const bits = buf.readUInt32LE(21);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >>> 14) & 0x3fff) + 1;
        if (width > 0 && height > 0) return { width, height };
      }
    }
  } catch {
    // Dimension extraction is best-effort.
  }
  return { width: null, height: null };
}

// ============================================================================
// 4. SSRF-Guarded HTTP Fetcher with Manual Redirect Re-validation
// ============================================================================

interface CheckedFetchResult {
  readonly finalUrl: string;
  readonly status: number;
  readonly headers: Headers;
  readonly body: Buffer;
}

async function readResponseWithByteLimit(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const contentLenHeader = response.headers.get('content-length');
  if (contentLenHeader) {
    const declared = Number(contentLenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`IMAGE_TOO_LARGE: declared ${declared}B exceeds limit ${maxBytes}B`);
    }
  }

  if (!response.body) {
    return Buffer.alloc(0);
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`IMAGE_TOO_LARGE: stream exceeded ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  return Buffer.concat(chunks, total);
}

async function fetchWithSsrfGuard(
  initialUrl: string,
  options: {
    fetchFn: ImageFetchFn;
    allowLoopbackForTest?: boolean;
    lookupFn?: DnsLookupFn;
    maxBytes: number;
    timeoutMs: number;
    signal?: AbortSignal;
    accept?: string;
  },
): Promise<CheckedFetchResult> {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const validatedUrl = await assertUrlSafeForFetch(currentUrl, {
      allowLoopbackForTest: options.allowLoopbackForTest,
      lookupFn: options.lookupFn,
    });

    const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
    const combinedSignal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    const response = await options.fetchFn(validatedUrl.href, {
      method: 'GET',
      redirect: 'manual',
      signal: combinedSignal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        ...(options.accept ? { Accept: options.accept } : {}),
      },
    });

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location');
      // Cancel body to release socket before following redirect.
      await response.body?.cancel().catch(() => undefined);
      if (!location) {
        throw new Error(`IMAGE_REDIRECT_MISSING_LOCATION: HTTP ${response.status}`);
      }
      if (hop >= MAX_REDIRECT_HOPS) {
        throw new Error(`IMAGE_TOO_MANY_REDIRECTS: exceeded ${MAX_REDIRECT_HOPS} hops`);
      }
      currentUrl = new URL(location, validatedUrl).href;
      continue;
    }

    const body = await readResponseWithByteLimit(response, options.maxBytes, combinedSignal);
    return {
      finalUrl: validatedUrl.href,
      status: response.status,
      headers: response.headers,
      body,
    };
  }

  throw new Error(`IMAGE_TOO_MANY_REDIRECTS: exceeded ${MAX_REDIRECT_HOPS} hops`);
}

// ============================================================================
// 5. GIF Conversion, Deduplication & Atomic Cache Storage
// ============================================================================

async function convertGifFirstFrameToPng(
  gifBuffer: Buffer,
  cacheDir: string,
  ffmpegPath: string | null | undefined,
): Promise<Buffer> {
  if (!ffmpegPath || ffmpegPath.trim().length === 0) {
    throw new Error(
      'FFMPEG_REQUIRED_FOR_GIF: FFmpeg is required to convert GIF first frame to PNG.',
    );
  }

  await mkdir(cacheDir, { recursive: true });
  const tempId = randomUUID();
  const tempGif = path.join(cacheDir, `.gif-in-${tempId}.gif`);
  const tempPng = path.join(cacheDir, `.gif-out-${tempId}.png`);

  try {
    await writeFile(tempGif, gifBuffer);
    await execFileAsync(
      ffmpegPath,
      [
        '-nostdin',
        '-y',
        '-protocol_whitelist',
        'file,pipe',
        '-i',
        tempGif,
        '-frames:v',
        '1',
        tempPng,
      ],
      {
        windowsHide: true,
        timeout: 20_000,
        maxBuffer: 512 * 1024,
      },
    );
    const pngBuffer = await readFile(tempPng);
    const pngMagic = detectImageMagic(pngBuffer);
    if (!pngMagic || pngMagic.format !== 'png') {
      throw new Error('GIF_CONVERSION_INVALID_OUTPUT: FFmpeg did not produce a valid PNG');
    }
    return pngBuffer;
  } finally {
    await rm(tempGif, { force: true }).catch(() => undefined);
    await rm(tempPng, { force: true }).catch(() => undefined);
  }
}

function sanitizeFileName(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned.slice(0, 140);
}

function extractFilenameFromHeaders(headers: Headers, fallback: string): string {
  const cd = headers.get('content-disposition');
  if (cd) {
    const starMatch = /filename\*=UTF-8''([^;\s]+)/i.exec(cd);
    if (starMatch?.[1]) {
      try {
        return sanitizeFileName(decodeURIComponent(starMatch[1]), fallback);
      } catch {
        // Ignore malformed percent-encoding.
      }
    }
    const plainMatch = /filename="([^"]+)"/i.exec(cd) ?? /filename=([^;\s]+)/i.exec(cd);
    if (plainMatch?.[1]) {
      return sanitizeFileName(plainMatch[1], fallback);
    }
  }
  return sanitizeFileName(fallback, 'image');
}

async function storeVerifiedImageAsset(params: {
  rawBuffer: Buffer;
  sourceType: MediaSourceType;
  sourceUrl: string | null;
  suggestedFileName: string;
  projectId: string;
  cacheDir: string;
  orderIndex: number;
  ffmpegPath?: string | null;
  dedupeMap: Map<string, MediaAsset>;
}): Promise<{ asset: MediaAsset; deduplicated: boolean }> {
  const initialMagic = detectImageMagic(params.rawBuffer);
  if (!initialMagic) {
    throw new Error('IMAGE_INVALID_MAGIC_BYTES: content is not a supported PNG/JPEG/WebP/GIF/BMP image');
  }

  let finalBuffer = params.rawBuffer;
  let finalMagic = initialMagic;
  let convertedFromGif = false;

  if (initialMagic.format === 'gif') {
    finalBuffer = await convertGifFirstFrameToPng(
      params.rawBuffer,
      params.cacheDir,
      params.ffmpegPath,
    );
    finalMagic = { format: 'png', mimeType: 'image/png', ext: '.png' };
    convertedFromGif = true;
  }

  const sha256 = createHash('sha256').update(finalBuffer).digest('hex');
  const existing = params.dedupeMap.get(sha256);
  if (existing) {
    return { asset: existing, deduplicated: true };
  }

  await mkdir(params.cacheDir, { recursive: true });
  const cacheFileName = `${sha256.slice(0, 24)}${finalMagic.ext}`;
  const localPath = path.join(path.resolve(params.cacheDir), cacheFileName);

  if (!existsSync(localPath)) {
    const partPath = `${localPath}.${randomUUID()}.part`;
    try {
      await writeFile(partPath, finalBuffer);
      await rename(partPath, localPath);
    } catch (error) {
      await rm(partPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  const baseName = path.parse(params.suggestedFileName).name || sha256.slice(0, 12);
  const displayName = sanitizeFileName(`${baseName}${finalMagic.ext}`, cacheFileName);
  const dims = parseImageDimensions(finalBuffer, finalMagic.format);

  const asset: MediaAsset = {
    id: `asset_${randomUUID().slice(0, 12)}`,
    projectId: params.projectId,
    orderIndex: params.orderIndex,
    sourceType: params.sourceType,
    sourceUrl: params.sourceUrl,
    localPath,
    fileName: displayName,
    sha256,
    mimeType: finalMagic.mimeType,
    width: dims.width,
    height: dims.height,
    convertedFromGif,
    createdAt: Date.now(),
  };

  params.dedupeMap.set(sha256, asset);
  return { asset, deduplicated: false };
}

// ============================================================================
// 6. Google Drive & Google Photos Extractors
// ============================================================================

function extractGoogleDriveConfirmParams(html: string): { confirm: string; uuid?: string } | null {
  const urlMatch = /[?&]confirm=([a-zA-Z0-9_-]+)/.exec(html);
  const inputConfirm =
    /<input[^>]+name=["']confirm["'][^>]+value=["']([^"']+)["']/i.exec(html) ??
    /<input[^>]+value=["']([^"']+)["'][^>]+name=["']confirm["']/i.exec(html);
  const confirm = inputConfirm?.[1] ?? urlMatch?.[1];
  if (!confirm) return null;

  const inputUuid =
    /<input[^>]+name=["']uuid["'][^>]+value=["']([^"']+)["']/i.exec(html) ??
    /<input[^>]+value=["']([^"']+)["'][^>]+name=["']uuid["']/i.exec(html);
  return inputUuid?.[1] ? { confirm, uuid: inputUuid[1] } : { confirm };
}

async function downloadGoogleDriveSingleFile(
  fileId: string,
  fetchOpts: {
    fetchFn: ImageFetchFn;
    allowLoopbackForTest?: boolean;
    lookupFn?: DnsLookupFn;
    maxBytes: number;
    timeoutMs: number;
    signal?: AbortSignal;
  },
): Promise<{ body: Buffer; fileName: string; finalUrl: string }> {
  const initialUrl = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`;
  let result = await fetchWithSsrfGuard(initialUrl, fetchOpts);

  const contentType = (result.headers.get('content-type') ?? '').toLowerCase();
  if (result.status === 200 && contentType.includes('text/html') && !detectImageMagic(result.body)) {
    const html = result.body.toString('utf8');
    const confirmParams = extractGoogleDriveConfirmParams(html);
    if (confirmParams) {
      const qs = new URLSearchParams({
        id: fileId,
        export: 'download',
        confirm: confirmParams.confirm,
      });
      if (confirmParams.uuid) {
        qs.set('uuid', confirmParams.uuid);
      }
      const confirmUrl = `https://drive.usercontent.google.com/download?${qs.toString()}`;
      result = await fetchWithSsrfGuard(confirmUrl, fetchOpts);
    }
  }

  if (result.status !== 200) {
    throw new Error(`GOOGLE_DRIVE_DOWNLOAD_FAILED: HTTP ${result.status} for file ${fileId}`);
  }

  if (!detectImageMagic(result.body)) {
    throw new Error(
      `GOOGLE_DRIVE_NOT_IMAGE_OR_PRIVATE: file "${fileId}" did not return an image (ensure sharing is set to "Anyone with the link").`,
    );
  }

  const fileName = extractFilenameFromHeaders(result.headers, `drive_${fileId}`);
  return { body: result.body, fileName, finalUrl: result.finalUrl };
}

function extractDriveFolderFileIds(html: string, folderId: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>([folderId]);

  const add = (candidate: string) => {
    if (!candidate || seen.has(candidate)) return;
    if (!/^[a-zA-Z0-9_-]{20,64}$/.test(candidate)) return;
    seen.add(candidate);
    ids.push(candidate);
  };

  // Pattern 1: DOM attributes data-id="..."
  for (const match of html.matchAll(/data-id=["']([a-zA-Z0-9_-]{20,64})["']/g)) {
    if (match[1]) add(match[1]);
  }

  // Pattern 2: Embedded JSON referencing parent folder id: ["<fileId>",["<folderId>"]
  const escapedFolder = folderId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const jsonPairRe = new RegExp(
    `\\["([a-zA-Z0-9_-]{20,64})",\\["${escapedFolder}"\\]`,
    'g',
  );
  for (const match of html.matchAll(jsonPairRe)) {
    if (match[1]) add(match[1]);
  }

  // Pattern 3: /file/d/<id>/ references inside folder markup
  for (const match of html.matchAll(/\/file\/d\/([a-zA-Z0-9_-]{20,64})\//g)) {
    if (match[1]) add(match[1]);
  }

  return ids.slice(0, 100);
}

function extractGooglePhotosImageUrls(html: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();

  const regex = /https:\/\/lh3\.googleusercontent\.com\/([a-zA-Z0-9_./-]{24,})/g;
  for (const match of html.matchAll(regex)) {
    const raw = match[0];
    const pathPart = match[1] ?? '';
    // Skip tiny user avatar paths (e.g. /a/ACg8oc...).
    if (pathPart.startsWith('a/') || pathPart.startsWith('ogw/')) continue;
    // Strip any existing sizing suffix after '=' and request high-res =w2048.
    const base = raw.split('=')[0] ?? raw;
    if (base.length < 55) continue;
    const highRes = `${base}=w2048`;
    if (!seen.has(highRes)) {
      seen.add(highRes);
      urls.push(highRes);
    }
  }

  return urls.slice(0, 50);
}

// ============================================================================
// 7. Main Entry Point: ingestImageSource
// ============================================================================

export async function ingestImageSource(options: IngestImageOptions): Promise<IngestImageResult> {
  const sourceType = classifyImageSource(options.input);
  const trimmedInput = options.input.trim();
  const maxBytes = options.maxImageBytes ?? MAX_IMAGE_DOWNLOAD_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;
  const fetchFn: ImageFetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);

  const dedupeMap = new Map<string, MediaAsset>();
  for (const existing of options.existingAssets ?? []) {
    dedupeMap.set(existing.sha256, existing);
  }

  const assets: MediaAsset[] = [];
  const reusedAssets: MediaAsset[] = [];
  const warnings: string[] = [];
  let deduplicatedCount = 0;
  let nextOrder = options.startingOrderIndex ?? (options.existingAssets?.length ?? 0);

  const recordStored = (res: { asset: MediaAsset; deduplicated: boolean }) => {
    if (res.deduplicated) {
      deduplicatedCount += 1;
      reusedAssets.push(res.asset);
    } else {
      assets.push(res.asset);
      nextOrder += 1;
    }
  };

  if (sourceType === 'local_file') {
    const resolvedPath = path.resolve(trimmedInput);
    const ext = path.extname(resolvedPath).toLowerCase();
    if (!ALLOWED_LOCAL_IMAGE_EXTENSIONS.has(ext)) {
      throw new Error(
        `IMAGE_EXTENSION_REJECTED: unsupported extension "${ext || '(none)'}" for "${resolvedPath}"`,
      );
    }

    const fileInfo = await stat(resolvedPath);
    if (!fileInfo.isFile()) {
      throw new Error(`IMAGE_NOT_A_FILE: "${resolvedPath}"`);
    }
    if (fileInfo.size <= 0) {
      throw new Error(`IMAGE_EMPTY_FILE: "${resolvedPath}"`);
    }
    if (fileInfo.size > maxBytes) {
      throw new Error(
        `IMAGE_TOO_LARGE: "${resolvedPath}" (${fileInfo.size}B) exceeds limit ${maxBytes}B`,
      );
    }

    const buf = await readFile(resolvedPath);
    const stored = await storeVerifiedImageAsset({
      rawBuffer: buf,
      sourceType: 'local_file',
      sourceUrl: null,
      suggestedFileName: path.basename(resolvedPath),
      projectId: options.projectId,
      cacheDir: options.cacheDir,
      orderIndex: nextOrder,
      ffmpegPath: options.ffmpegPath,
      dedupeMap,
    });
    recordStored(stored);
    return { assets, reusedAssets, deduplicatedCount, warnings };
  }

  const networkOpts = {
    fetchFn,
    allowLoopbackForTest: options.allowLoopbackForTest,
    lookupFn: options.lookupFn,
    maxBytes,
    timeoutMs,
    signal: options.signal,
  };

  if (sourceType === 'google_drive') {
    const folderId = extractGoogleDriveFolderId(trimmedInput);
    if (folderId) {
      const folderPageUrl = `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`;
      const folderRes = await fetchWithSsrfGuard(folderPageUrl, {
        ...networkOpts,
        accept: 'text/html,application/xhtml+xml',
      });
      if (folderRes.status === 401 || folderRes.status === 403) {
        throw new Error(
          'GOOGLE_DRIVE_FOLDER_PRIVATE: folder is private. Please set sharing to "Anyone with the link can view".',
        );
      }
      if (folderRes.status !== 200) {
        throw new Error(`GOOGLE_DRIVE_FOLDER_FETCH_FAILED: HTTP ${folderRes.status}`);
      }
      const html = folderRes.body.toString('utf8');
      const fileIds = extractDriveFolderFileIds(html, folderId);
      if (fileIds.length === 0) {
        const looksPrivate =
          folderRes.finalUrl.includes('accounts.google.com') ||
          /ServiceLogin|Request access|You need access/i.test(html);
        if (looksPrivate) {
          throw new Error(
            'GOOGLE_DRIVE_FOLDER_PRIVATE: folder requires sign-in. Please share it publicly ("Anyone with the link").',
          );
        }
        throw new Error(
          'GOOGLE_DRIVE_FOLDER_EMPTY: no public image files could be extracted from the folder.',
        );
      }

      for (const fileId of fileIds) {
        try {
          const downloaded = await downloadGoogleDriveSingleFile(fileId, networkOpts);
          const stored = await storeVerifiedImageAsset({
            rawBuffer: downloaded.body,
            sourceType: 'google_drive',
            sourceUrl: `https://drive.google.com/file/d/${fileId}/view`,
            suggestedFileName: downloaded.fileName,
            projectId: options.projectId,
            cacheDir: options.cacheDir,
            orderIndex: nextOrder,
            ffmpegPath: options.ffmpegPath,
            dedupeMap,
          });
          recordStored(stored);
        } catch (err) {
          warnings.push(
            `Skipped Drive item ${fileId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return { assets, reusedAssets, deduplicatedCount, warnings };
    }

    const fileId = extractGoogleDriveFileId(trimmedInput);
    if (!fileId) {
      throw new Error(`GOOGLE_DRIVE_URL_UNRECOGNIZED: "${trimmedInput}"`);
    }

    const downloaded = await downloadGoogleDriveSingleFile(fileId, networkOpts);
    const stored = await storeVerifiedImageAsset({
      rawBuffer: downloaded.body,
      sourceType: 'google_drive',
      sourceUrl: trimmedInput,
      suggestedFileName: downloaded.fileName,
      projectId: options.projectId,
      cacheDir: options.cacheDir,
      orderIndex: nextOrder,
      ffmpegPath: options.ffmpegPath,
      dedupeMap,
    });
    recordStored(stored);
    return { assets, reusedAssets, deduplicatedCount, warnings };
  }

  if (sourceType === 'google_photos') {
    const pageRes = await fetchWithSsrfGuard(trimmedInput, {
      ...networkOpts,
      accept: 'text/html,application/xhtml+xml,image/*',
    });
    if (pageRes.status !== 200) {
      throw new Error(`GOOGLE_PHOTOS_FETCH_FAILED: HTTP ${pageRes.status}`);
    }

    // If link redirected directly to an image binary, store directly.
    if (detectImageMagic(pageRes.body)) {
      const stored = await storeVerifiedImageAsset({
        rawBuffer: pageRes.body,
        sourceType: 'google_photos',
        sourceUrl: trimmedInput,
        suggestedFileName: extractFilenameFromHeaders(pageRes.headers, 'google_photo'),
        projectId: options.projectId,
        cacheDir: options.cacheDir,
        orderIndex: nextOrder,
        ffmpegPath: options.ffmpegPath,
        dedupeMap,
      });
      recordStored(stored);
      return { assets, reusedAssets, deduplicatedCount, warnings };
    }

    const html = pageRes.body.toString('utf8');
    const photoUrls = extractGooglePhotosImageUrls(html);
    if (photoUrls.length === 0) {
      throw new Error(
        'GOOGLE_PHOTOS_NO_IMAGES_FOUND: could not locate public high-resolution images in Google Photos link.',
      );
    }

    for (let idx = 0; idx < photoUrls.length; idx++) {
      const photoUrl = photoUrls[idx];
      if (!photoUrl) continue;
      try {
        const imgRes = await fetchWithSsrfGuard(photoUrl, {
          ...networkOpts,
          accept: 'image/*',
        });
        if (imgRes.status !== 200) {
          warnings.push(`Skipped Google Photos item #${idx + 1}: HTTP ${imgRes.status}`);
          continue;
        }
        const stored = await storeVerifiedImageAsset({
          rawBuffer: imgRes.body,
          sourceType: 'google_photos',
          sourceUrl: photoUrl,
          suggestedFileName: extractFilenameFromHeaders(
            imgRes.headers,
            `google_photo_${idx + 1}`,
          ),
          projectId: options.projectId,
          cacheDir: options.cacheDir,
          orderIndex: nextOrder,
          ffmpegPath: options.ffmpegPath,
          dedupeMap,
        });
        recordStored(stored);
      } catch (err) {
        warnings.push(
          `Skipped Google Photos item #${idx + 1}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { assets, reusedAssets, deduplicatedCount, warnings };
  }

  // Generic https_url (or http:// when allowLoopbackForTest: true)
  const response = await fetchWithSsrfGuard(trimmedInput, {
    ...networkOpts,
    accept: 'image/*,*/*;q=0.8',
  });
  if (response.status !== 200) {
    throw new Error(`IMAGE_HTTP_ERROR: HTTP ${response.status} from ${response.finalUrl}`);
  }

  const parsedFinal = new URL(response.finalUrl);
  const urlBaseName = path.basename(parsedFinal.pathname) || 'remote_image';
  const fileName = extractFilenameFromHeaders(response.headers, urlBaseName);
  const stored = await storeVerifiedImageAsset({
    rawBuffer: response.body,
    sourceType: 'https_url',
    sourceUrl: trimmedInput,
    suggestedFileName: fileName,
    projectId: options.projectId,
    cacheDir: options.cacheDir,
    orderIndex: nextOrder,
    ffmpegPath: options.ffmpegPath,
    dedupeMap,
  });
  recordStored(stored);
  return { assets, reusedAssets, deduplicatedCount, warnings };
}
