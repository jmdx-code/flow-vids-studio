import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { open as openZip, type Entry, type ZipFile } from 'yauzl';
import { z } from 'zod';
import { macDownloadUrls, macFfmpegAssets } from './mac-ffmpeg.js';
import type {
  ComponentCenterStatus,
  ComponentItemStatus,
} from '../../shared/types.js';

const execFileAsync = promisify(execFile);

export type ModelArtifactKey = 'mmsModel' | 'mmsVocab' | 'sileroVad';

export interface OfficialModelSpec {
  readonly key: ModelArtifactKey;
  readonly label: string;
  readonly relativePath: string;
  readonly candidateRelativePaths: ReadonlyArray<string>;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly officialUrl: string;
}

/**
 * Official HuggingFace model artifacts ONLY.
 * Exact byte sizes and SHA-256 digests are pinned for offline integrity verification.
 */
export const OFFICIAL_MODEL_MANIFEST: ReadonlyArray<OfficialModelSpec> = [
  {
    key: 'mmsModel',
    label: 'Meta MMS-FA ONNX INT8',
    relativePath: path.join('mms-fa', 'model_int8.onnx'),
    candidateRelativePaths: [
      path.join('mms-fa', 'model_int8.onnx'),
      path.join('onnx', 'model_int8.onnx'),
      'model_int8.onnx',
    ],
    sizeBytes: 317_341_664,
    sha256: '2eb5c3d2f6db2ef476aa7a7e1e5800145973e9064eb5292b1b9b8ada1207712a',
    officialUrl:
      'https://huggingface.co/onnx-community/mms-300m-1130-forced-aligner-ONNX/resolve/main/onnx/model_int8.onnx',
  },
  {
    key: 'mmsVocab',
    label: 'Meta MMS-FA Vocab',
    relativePath: path.join('mms-fa', 'vocab.json'),
    candidateRelativePaths: [path.join('mms-fa', 'vocab.json'), 'vocab.json'],
    sizeBytes: 351,
    sha256: '0ff83fc9d044537f7c72d92db15b04917f1e50cada799957963bca61e4305971',
    officialUrl:
      'https://huggingface.co/onnx-community/mms-300m-1130-forced-aligner-ONNX/resolve/main/vocab.json',
  },
  {
    key: 'sileroVad',
    label: 'Silero VAD v5',
    relativePath: path.join('silero-vad', 'model.onnx'),
    candidateRelativePaths: [
      path.join('silero-vad', 'model.onnx'),
      path.join('silero-vad', 'silero_vad.onnx'),
      path.join('silero-vad', 'onnx', 'model.onnx'),
      'silero_vad.onnx',
      path.join('onnx', 'model.onnx'),
      'model.onnx',
    ],
    sizeBytes: 2_243_022,
    sha256: 'a4a068cd6cf1ea8355b84327595838ca748ec29a25bc91fc82e6c299ccdc5808',
    officialUrl:
      'https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx',
  },
];

export const MediaRuntimeDescriptorSchema = z.object({
  version: z.number().int().positive(),
  platform: z.string().min(1),
  provider: z.literal('BtbN/FFmpeg-Builds'),
  release: z.string().min(1),
  directory: z.string().min(1),
  archiveUrl: z
    .string()
    .url()
    .refine(
      (u) =>
        u.startsWith('https://github.com/BtbN/FFmpeg-Builds/releases/download/') ||
        u.startsWith('https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/'),
      'FFmpeg archive URL must be an official BtbN/FFmpeg-Builds GitHub Release URL',
    ),
  archiveBytes: z.number().int().positive(),
  archiveSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  license: z.string().min(1),
  encoder: z.string().min(1),
  binarySha256: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/i)),
});
export type MediaRuntimeDescriptor = z.infer<typeof MediaRuntimeDescriptorSchema>;

export interface ResolvedComponentPaths {
  readonly modelsDir: string;
  readonly runtimeDir: string;
  readonly mmsModelPath: string | null;
  readonly mmsVocabPath: string | null;
  readonly sileroVadPath: string | null;
  readonly ffmpegPath: string | null;
  readonly ffprobePath: string | null;
}

export interface BinaryProbeResult {
  readonly ok: boolean;
  readonly version: string | null;
  readonly error?: string;
}

export type BinaryProbeFn = (executablePath: string) => Promise<BinaryProbeResult>;
export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ComponentManagerOptions {
  /** Studio managed directory for ONNX models. */
  modelsDir: string;
  /** Studio managed directory for FFmpeg/ffprobe binaries. */
  runtimeDir: string;
  /** Optional user-configured override directory for models. */
  customModelsDir?: string | null;
  /** Optional user-configured override directory for FFmpeg/ffprobe. */
  customFfmpegDir?: string | null;
  /** Optional path to config/media-runtime.json (auto-discovered if omitted). */
  mediaRuntimeConfigPath?: string;
  /** Optional platform-arch override (defaults to `${process.platform}-${process.arch}`). */
  platformArch?: string;
  /** Optional custom fetch transport (defaults to Electron net.fetch in Electron, else global fetch). */
  fetchFn?: FetchFn;
  /** Optional extra legacy model search dirs (defaults to BurmaSub Studio models directory). */
  legacyModelsDirs?: ReadonlyArray<string>;
  /** Whether to probe system PATH for ffmpeg/ffprobe (default true). */
  searchSystemPath?: boolean;
  /** Optional executable probe override for deterministic tests. */
  probeBinaryFn?: BinaryProbeFn;
  /** Optional model manifest override for tests with lightweight fixtures. */
  modelSpecs?: ReadonlyArray<OfficialModelSpec>;
  /** Download timeout per artifact in milliseconds (default 600_000). */
  downloadTimeoutMs?: number;
}

export interface SafeZipExtractOptions {
  readonly archivePath: string;
  readonly destinationDir: string;
  /**
   * Optional allowlist mapping exact archive entry names to relative paths inside destinationDir.
   * When omitted, all non-directory entries passing Zip-Slip checks are extracted.
   */
  readonly allowedEntries?: ReadonlyMap<string, string>;
  /**
   * Optional predicate/mapper to select entries dynamically (e.g. `bin/*.dll` + `bin/*.exe`
   * from an official BtbN `latest` archive) while still enforcing Zip-Slip protection.
   */
  readonly entryMapper?: (normalizedEntryName: string) => string | null;
  /** When true and `allowedEntries` is provided, every allowlisted entry must be present. */
  readonly requireAllAllowed?: boolean;
  /** Max cumulative uncompressed bytes allowed (default 1 GiB). */
  readonly maxTotalBytes?: number;
  readonly signal?: AbortSignal;
}

const MAX_ZIP_UNCOMPRESSED_BYTES = 1024 ** 3; // 1 GiB
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 600_000;
const PROGRESS_THROTTLE_MS = 150;

const HUGGINGFACE_OFFICIAL_PREFIX = 'https://huggingface.co/';
const BTBN_OFFICIAL_PREFIXES = [
  'https://github.com/BtbN/FFmpeg-Builds/releases/download/',
  'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/',
] as const;
const BTBN_LATEST_RELEASE_API_URL =
  'https://api.github.com/repos/BtbN/FFmpeg-Builds/releases/tags/latest';

/**
 * Validate that a download URL belongs strictly to an official upstream source
 * (HuggingFace official for ONNX models, or pinned GitHub Releases for FFmpeg).
 */
export function assertOfficialDownloadUrl(
  rawUrl: string,
  expectedKind: 'huggingface' | 'btbn' | 'mac-ffmpeg',
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`OFFICIAL_URL_INVALID: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`OFFICIAL_URL_HTTPS_REQUIRED: ${rawUrl}`);
  }
  if (expectedKind === 'mac-ffmpeg') {
    if (!macDownloadUrls.includes(rawUrl)) throw new Error('OFFICIAL_FFMPEG_URL_REJECTED');
  } else if (expectedKind === 'huggingface') {
    if (parsed.hostname !== 'huggingface.co' || !rawUrl.startsWith(HUGGINGFACE_OFFICIAL_PREFIX)) {
      throw new Error(`OFFICIAL_MODEL_URL_REJECTED: ${rawUrl}`);
    }
  } else {
    if (
      parsed.hostname !== 'github.com' ||
      !BTBN_OFFICIAL_PREFIXES.some((prefix) => rawUrl.startsWith(prefix))
    ) {
      throw new Error(`OFFICIAL_FFMPEG_URL_REJECTED: ${rawUrl}`);
    }
  }
  return parsed;
}

function defaultMediaRuntimeConfigCandidates(): string[] {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(thisDir, '../../../config/media-runtime.json'),
    path.resolve(process.cwd(), 'config/media-runtime.json'),
  ];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
    candidates.push(path.join(resourcesPath, 'app.asar', 'config', 'media-runtime.json'));
    candidates.push(path.join(resourcesPath, 'config', 'media-runtime.json'));
  }
  return candidates;
}

export async function loadMediaRuntimeDescriptor(
  explicitConfigPath?: string,
): Promise<MediaRuntimeDescriptor> {
  const candidates = explicitConfigPath
    ? [path.resolve(explicitConfigPath)]
    : defaultMediaRuntimeConfigCandidates();

  let foundPath: string | null = null;
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      foundPath = candidate;
      break;
    }
  }
  if (!foundPath) {
    throw new Error(
      `MEDIA_RUNTIME_CONFIG_NOT_FOUND: searched ${candidates.join(', ')}`,
    );
  }

  const raw = await readFile(foundPath, 'utf8');
  const parsed = MediaRuntimeDescriptorSchema.parse(JSON.parse(raw));
  assertOfficialDownloadUrl(parsed.archiveUrl, 'btbn');
  return parsed;
}

/**
 * Returns every configured upstream download URL across models and FFmpeg runtime.
 */
export async function getOfficialDownloadUrls(
  mediaRuntimeConfigPath?: string,
): Promise<string[]> {
  const descriptor = await loadMediaRuntimeDescriptor(mediaRuntimeConfigPath);
  const urls: string[] = OFFICIAL_MODEL_MANIFEST.map((spec) => {
    assertOfficialDownloadUrl(spec.officialUrl, 'huggingface');
    return spec.officialUrl;
  });
  assertOfficialDownloadUrl(descriptor.archiveUrl, 'btbn');
  urls.push(descriptor.archiveUrl, ...macDownloadUrls);
  return urls;
}

export function getDefaultBurmaSubModelsDir(): string {
  if (process.platform === 'win32') {
    const appData =
      process.env['APPDATA']?.trim() || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'BurmaSub Studio', 'models');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'BurmaSub Studio', 'models');
  }
  const xdgConfig = process.env['XDG_CONFIG_HOME']?.trim() || path.join(os.homedir(), '.config');
  return path.join(xdgConfig, 'BurmaSub Studio', 'models');
}

function isSafeArchiveEntryPath(entryName: string): boolean {
  if (!entryName || entryName.includes('\0')) return false;
  if (entryName.startsWith('/') || entryName.startsWith('\\')) return false;
  if (/^[a-zA-Z]:/.test(entryName)) return false;

  const normalized = entryName.replace(/\\/g, '/');
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '..') return false;
  }
  return true;
}

function isWithinDirectory(baseDir: string, candidatePath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedBase, resolvedCandidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Extracts a ZIP archive using `yauzl` with strict Zip-Slip traversal protection,
 * symlink rejection, zip-bomb byte limit enforcement, and optional exact allowlist filtering.
 */
export async function extractZipSafely(options: SafeZipExtractOptions): Promise<string[]> {
  const {
    archivePath,
    destinationDir,
    allowedEntries,
    entryMapper,
    requireAllAllowed = Boolean(allowedEntries),
    maxTotalBytes = MAX_ZIP_UNCOMPRESSED_BYTES,
    signal,
  } = options;

  const resolvedDest = path.resolve(destinationDir);
  await mkdir(resolvedDest, { recursive: true });

  const zip = await new Promise<ZipFile>((resolve, reject) => {
    openZip(archivePath, { lazyEntries: true }, (err, zipFile) => {
      if (err || !zipFile) {
        reject(err ?? new Error('ZIP_OPEN_FAILED'));
      } else {
        resolve(zipFile);
      }
    });
  });

  const extractedFiles: string[] = [];

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let totalBytes = 0;
    let actualTotalBytes = 0;
    const seenNames = new Set<string>();

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        zip.close();
      } catch {
        // Ignore close errors during teardown.
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onAbort = () => {
      const abortErr = new Error('ZIP_EXTRACT_ABORTED');
      abortErr.name = 'AbortError';
      fail(abortErr);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    zip.once('error', (err: Error) => {
      if (/invalid relative path|absolute path|invalid characters in fileName/i.test(err.message)) {
        fail(new Error(`ZIP_SLIP_REJECTED: ${err.message}`));
        return;
      }
      fail(err);
    });
    zip.once('end', () => {
      if (allowedEntries && requireAllAllowed && seenNames.size !== allowedEntries.size) {
        const missing = [...allowedEntries.keys()].filter((k) => !seenNames.has(k));
        fail(new Error(`ZIP_MISSING_REQUIRED_ENTRIES: ${missing.join(', ')}`));
        return;
      }
      finish();
    });

    zip.on('entry', (entry: Entry) => {
      try {
        signal?.throwIfAborted();

        // 1. Validate entry path unconditionally BEFORE allowlist check so malicious
        // traversal entries always fail loudly rather than being silently skipped.
        if (!isSafeArchiveEntryPath(entry.fileName)) {
          throw new Error(`ZIP_SLIP_REJECTED: unsafe entry path "${entry.fileName}"`);
        }

        // 2. Reject symlinks unconditionally.
        if (((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000) {
          throw new Error(`ZIP_SYMLINK_REJECTED: "${entry.fileName}"`);
        }

        // Skip pure directory entries (already checked for traversal above).
        if (entry.fileName.endsWith('/') || entry.fileName.endsWith('\\')) {
          zip.readEntry();
          return;
        }

        let targetRelPath: string;
        const normalizedEntryName = entry.fileName.replace(/\\/g, '/');
        if (allowedEntries) {
          const mapped = allowedEntries.get(entry.fileName);
          if (!mapped) {
            zip.readEntry();
            return;
          }
          targetRelPath = mapped;
        } else if (entryMapper) {
          const mapped = entryMapper(normalizedEntryName);
          if (!mapped) {
            zip.readEntry();
            return;
          }
          targetRelPath = mapped;
        } else {
          targetRelPath = normalizedEntryName;
        }

        if (seenNames.has(entry.fileName)) {
          throw new Error(`ZIP_DUPLICATE_ENTRY: "${entry.fileName}"`);
        }

        const resolvedTarget = path.resolve(resolvedDest, targetRelPath);
        if (!isWithinDirectory(resolvedDest, resolvedTarget)) {
          throw new Error(`ZIP_SLIP_REJECTED: target escapes destination "${entry.fileName}"`);
        }

        totalBytes += entry.uncompressedSize;
        if (totalBytes > maxTotalBytes) {
          throw new Error(`ZIP_BOMB_REJECTED: uncompressed size exceeds ${maxTotalBytes} bytes`);
        }

        seenNames.add(entry.fileName);

        zip.openReadStream(entry, (streamErr, readStream) => {
          if (streamErr || !readStream) {
            fail(streamErr ?? new Error(`ZIP_STREAM_FAILED: ${entry.fileName}`));
            return;
          }

          void mkdir(path.dirname(resolvedTarget), { recursive: true })
            .then(() => {
              const mode =
                resolvedTarget.endsWith('.txt') || resolvedTarget.endsWith('.json')
                  ? 0o644
                  : 0o755;
              const writer = createWriteStream(resolvedTarget, { flags: 'wx', mode });
              const byteCounter = new Transform({
                transform(chunk: Buffer, _encoding, callback) {
                  actualTotalBytes += chunk.byteLength;
                  if (actualTotalBytes > maxTotalBytes) {
                    callback(
                      new Error(
                        `ZIP_BOMB_REJECTED: actual decompressed size exceeds ${maxTotalBytes} bytes`,
                      ),
                    );
                    return;
                  }
                  callback(null, chunk);
                },
              });
              return pipeline(readStream, byteCounter, writer, signal ? { signal } : {});
            })
            .then(() => {
              extractedFiles.push(resolvedTarget);
              zip.readEntry();
            }, fail);
        });
      } catch (error) {
        fail(error);
      }
    });

    zip.readEntry();
  });

  return extractedFiles;
}

async function safeFileStat(filePath: string): Promise<{ exists: boolean; sizeBytes: number; mtimeMs: number }> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) {
      return { exists: false, sizeBytes: 0, mtimeMs: 0 };
    }
    return { exists: true, sizeBytes: info.size, mtimeMs: info.mtimeMs };
  } catch {
    return { exists: false, sizeBytes: 0, mtimeMs: 0 };
  }
}

export async function computeFileSha256(filePath: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    signal?.throwIfAborted();
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

async function resolveDefaultFetch(): Promise<FetchFn> {
  if (typeof process.versions['electron'] === 'string') {
    try {
      const moduleName = 'electron';
      const electronMod = (await import(moduleName)) as {
        net?: { fetch?: FetchFn };
      };
      if (electronMod.net && typeof electronMod.net.fetch === 'function') {
        return electronMod.net.fetch.bind(electronMod.net);
      }
    } catch {
      // Fall back to global fetch when outside Electron main/utility context.
    }
  }
  return globalThis.fetch.bind(globalThis);
}

async function defaultProbeBinary(executablePath: string): Promise<BinaryProbeResult> {
  try {
    const { stdout, stderr } = await execFileAsync(executablePath, ['-version'], {
      timeout: 5_000,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    });
    const firstLine = (stdout || stderr).split(/\r?\n/)[0]?.trim() ?? '';
    return { ok: true, version: firstLine || null };
  } catch (error) {
    return {
      ok: false,
      version: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function findExecutableOnPath(binaryBaseName: 'ffmpeg' | 'ffprobe'): Promise<string | null> {
  const finder = process.platform === 'win32' ? 'where' : 'which';
  try {
    const { stdout } = await execFileAsync(finder, [binaryBaseName], {
      timeout: 5_000,
      windowsHide: true,
      maxBuffer: 128 * 1024,
    });
    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    for (const candidate of lines) {
      if (existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function exeName(base: 'ffmpeg' | 'ffprobe', platformArch: string): string {
  return platformArch.startsWith('win32') ? `${base}.exe` : base;
}

function emptyItemStatus(error: string | null = null): ComponentItemStatus {
  return {
    ready: false,
    exists: false,
    verified: false,
    reusedLocal: false,
    path: null,
    sizeBytes: 0,
    version: null,
    error,
  };
}

interface VerifiedArtifactLookup {
  readonly spec: OfficialModelSpec;
  readonly ready: boolean;
  readonly exists: boolean;
  readonly verified: boolean;
  readonly reusedLocal: boolean;
  readonly path: string | null;
  readonly sizeBytes: number;
  readonly error: string | null;
}

interface FfmpegLookupResult {
  readonly ffmpeg: ComponentItemStatus;
  readonly ffprobe: ComponentItemStatus;
}

/**
 * Manages offline components from the configured upstream releases:
 * - Meta MMS-FA ONNX INT8 + vocab.json (HuggingFace official)
 * - Silero VAD v5 ONNX (HuggingFace official)
 * - FFmpeg + ffprobe (BtbN Windows archives or pinned macOS ffmpeg-static builds)
 */
export class ComponentManager {
  public readonly modelsDir: string;
  public readonly runtimeDir: string;

  private customModelsDir: string | null;
  private customFfmpegDir: string | null;
  private readonly mediaRuntimeConfigPath?: string;
  private readonly platformArch: string;
  private readonly fetchFnOverride?: FetchFn;
  private readonly legacyModelsDirs: ReadonlyArray<string>;
  private readonly searchSystemPath: boolean;
  private readonly probeBinaryFn: BinaryProbeFn;
  private readonly modelSpecs: ReadonlyArray<OfficialModelSpec>;
  private readonly downloadTimeoutMs: number;

  private readonly hashVerifyCache = new Map<string, boolean>();
  private readonly binaryProbeCache = new Map<string, BinaryProbeResult>();

  private activeAbort: AbortController | null = null;
  private downloading = false;
  private downloadingLabel: string | null = null;
  private downloadProgress = 0;
  private lastDownloadError: string | null = null;

  public constructor(options: ComponentManagerOptions) {
    this.modelsDir = path.resolve(options.modelsDir);
    this.runtimeDir = path.resolve(options.runtimeDir);
    this.customModelsDir = options.customModelsDir ? path.resolve(options.customModelsDir) : null;
    this.customFfmpegDir = options.customFfmpegDir ? path.resolve(options.customFfmpegDir) : null;
    this.mediaRuntimeConfigPath = options.mediaRuntimeConfigPath;
    this.platformArch = options.platformArch ?? `${process.platform}-${process.arch}`;
    this.fetchFnOverride = options.fetchFn;
    this.legacyModelsDirs =
      options.legacyModelsDirs !== undefined
        ? options.legacyModelsDirs.map((d) => path.resolve(d))
        : [getDefaultBurmaSubModelsDir()];
    this.searchSystemPath = options.searchSystemPath ?? true;
    this.probeBinaryFn = options.probeBinaryFn ?? defaultProbeBinary;
    this.modelSpecs = options.modelSpecs ?? OFFICIAL_MODEL_MANIFEST;
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
  }

  public updateCustomDirs(dirs: {
    customModelsDir?: string | null;
    customFfmpegDir?: string | null;
  }): void {
    if (dirs.customModelsDir !== undefined) {
      this.customModelsDir =
        dirs.customModelsDir && dirs.customModelsDir.trim().length > 0
          ? path.resolve(dirs.customModelsDir.trim())
          : null;
    }
    if (dirs.customFfmpegDir !== undefined) {
      this.customFfmpegDir =
        dirs.customFfmpegDir && dirs.customFfmpegDir.trim().length > 0
          ? path.resolve(dirs.customFfmpegDir.trim())
          : null;
    }
  }

  private getModelSearchDirs(): Array<{ dir: string; isManaged: boolean }> {
    const ordered: Array<{ dir: string; isManaged: boolean }> = [];
    const seen = new Set<string>();
    const add = (dir: string | null | undefined, isManaged: boolean) => {
      if (!dir || dir.trim().length === 0) return;
      const resolved = path.resolve(dir.trim());
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      if (seen.has(key)) return;
      seen.add(key);
      ordered.push({ dir: resolved, isManaged });
    };

    const envDir = process.env['STUDIO_MODELS_DIR'];
    add(this.customModelsDir, this.customModelsDir !== null && path.resolve(this.customModelsDir) === this.modelsDir);
    add(envDir, Boolean(envDir && path.resolve(envDir) === this.modelsDir));
    add(this.modelsDir, true);
    for (const legacyDir of this.legacyModelsDirs) {
      add(legacyDir, path.resolve(legacyDir) === this.modelsDir);
    }
    return ordered;
  }

  private getFfmpegSearchDirs(): Array<{ dir: string; isManaged: boolean }> {
    const ordered: Array<{ dir: string; isManaged: boolean }> = [];
    const seen = new Set<string>();
    const add = (dir: string | null | undefined, isManaged: boolean) => {
      if (!dir || dir.trim().length === 0) return;
      const resolved = path.resolve(dir.trim());
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      if (seen.has(key)) return;
      seen.add(key);
      ordered.push({ dir: resolved, isManaged });
    };

    const envDir = process.env['STUDIO_FFMPEG_DIR'];
    add(this.customFfmpegDir, this.customFfmpegDir !== null && path.resolve(this.customFfmpegDir) === this.runtimeDir);
    add(envDir, Boolean(envDir && path.resolve(envDir) === this.runtimeDir));
    add(this.runtimeDir, true);
    // Finder launches do not normally inherit a user's shell PATH.
    if (this.searchSystemPath && this.platformArch.startsWith('darwin-')) {
      const apple = this.platformArch === 'darwin-arm64';
      add(apple ? '/opt/homebrew/bin' : '/usr/local/bin', false);
      add(apple ? '/usr/local/bin' : '/opt/homebrew/bin', false);
      add('/opt/local/bin', false);
    }
    return ordered;
  }

  private async verifyFileSha256Cached(
    filePath: string,
    expectedSize: number,
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; exists: boolean; sizeBytes: number; error: string | null }> {
    const info = await safeFileStat(filePath);
    if (!info.exists) {
      return { ok: false, exists: false, sizeBytes: 0, error: null };
    }
    if (info.sizeBytes !== expectedSize) {
      return {
        ok: false,
        exists: true,
        sizeBytes: info.sizeBytes,
        error: `Size mismatch: got ${info.sizeBytes}B, expected ${expectedSize}B`,
      };
    }

    const cacheKey = `${path.resolve(filePath)}|${info.sizeBytes}|${info.mtimeMs}|${expectedSha256.toLowerCase()}`;
    const cached = this.hashVerifyCache.get(cacheKey);
    if (cached === true) {
      return { ok: true, exists: true, sizeBytes: info.sizeBytes, error: null };
    }

    const actual = await computeFileSha256(filePath, signal);
    const match = actual.toLowerCase() === expectedSha256.toLowerCase();
    this.hashVerifyCache.set(cacheKey, match);
    if (!match) {
      return {
        ok: false,
        exists: true,
        sizeBytes: info.sizeBytes,
        error: `SHA-256 mismatch: got ${actual.slice(0, 12)}..., expected ${expectedSha256.slice(0, 12)}...`,
      };
    }
    return { ok: true, exists: true, sizeBytes: info.sizeBytes, error: null };
  }

  private async probeBinaryCached(filePath: string): Promise<BinaryProbeResult> {
    const info = await safeFileStat(filePath);
    if (!info.exists) {
      return { ok: false, version: null, error: 'Binary does not exist' };
    }
    const cacheKey = `${path.resolve(filePath)}|${info.sizeBytes}|${info.mtimeMs}`;
    const cached = this.binaryProbeCache.get(cacheKey);
    if (cached) return cached;

    const result = await this.probeBinaryFn(filePath);
    if (result.ok) {
      this.binaryProbeCache.set(cacheKey, result);
    }
    return result;
  }

  private async lookupModelArtifact(spec: OfficialModelSpec): Promise<VerifiedArtifactLookup> {
    const searchDirs = this.getModelSearchDirs();
    let bestPartial: VerifiedArtifactLookup | null = null;

    for (const { dir, isManaged } of searchDirs) {
      for (const relPath of spec.candidateRelativePaths) {
        const candidate = path.join(dir, relPath);
        const check = await this.verifyFileSha256Cached(candidate, spec.sizeBytes, spec.sha256);
        if (check.ok) {
          return {
            spec,
            ready: true,
            exists: true,
            verified: true,
            reusedLocal: !isManaged,
            path: candidate,
            sizeBytes: check.sizeBytes,
            error: null,
          };
        }
        if (check.exists && !bestPartial) {
          bestPartial = {
            spec,
            ready: false,
            exists: true,
            verified: false,
            reusedLocal: !isManaged,
            path: candidate,
            sizeBytes: check.sizeBytes,
            error: check.error,
          };
        }
      }
    }

    return (
      bestPartial ?? {
        spec,
        ready: false,
        exists: false,
        verified: false,
        reusedLocal: false,
        path: null,
        sizeBytes: 0,
        error: null,
      }
    );
  }

  private async checkManagedPinnedRuntime(
    baseDir: string,
    descriptor: MediaRuntimeDescriptor | null,
  ): Promise<FfmpegLookupResult | null> {
    const manifestPath = path.join(baseDir, 'component.json');
    if (!existsSync(manifestPath)) {
      return null;
    }

    let componentRecord: {
      platform?: string;
      provider?: string;
      release?: string;
      archiveSha256?: string;
      source?: string;
      binarySha256?: Record<string, string>;
    } | null = null;
    try {
      componentRecord = JSON.parse(await readFile(manifestPath, 'utf8')) as {
        platform?: string;
        provider?: string;
        release?: string;
        archiveSha256?: string;
        source?: string;
        binarySha256?: Record<string, string>;
      };
    } catch {
      return null;
    }

    if (!componentRecord) return null;
    if (componentRecord.platform && componentRecord.platform !== this.platformArch) {
      return null;
    }
    if (componentRecord.provider !== 'BtbN/FFmpeg-Builds') {
      return null;
    }
    if (componentRecord.source) {
      try {
        assertOfficialDownloadUrl(componentRecord.source, 'btbn');
      } catch {
        return null;
      }
    }

    // Legacy pinned record without per-binary map in component.json must match descriptor SHA-256
    const recordBins =
      componentRecord.binarySha256 &&
      typeof componentRecord.binarySha256 === 'object' &&
      Object.keys(componentRecord.binarySha256).length > 0
        ? componentRecord.binarySha256
        : descriptor &&
            descriptor.platform === this.platformArch &&
            componentRecord.archiveSha256 === descriptor.archiveSha256 &&
            Object.keys(descriptor.binarySha256).length > 0
          ? descriptor.binarySha256
          : null;

    if (!recordBins) {
      return null;
    }

    const binDir = path.join(baseDir, 'bin');
    for (const [name, expectedSha] of Object.entries(recordBins)) {
      const binFile = path.join(binDir, name);
      const info = await safeFileStat(binFile);
      if (!info.exists) {
        return null;
      }
      const cacheKey = `${path.resolve(binFile)}|${info.sizeBytes}|${info.mtimeMs}|${expectedSha.toLowerCase()}`;
      let ok = this.hashVerifyCache.get(cacheKey);
      if (ok === undefined) {
        const actual = await computeFileSha256(binFile);
        ok = actual.toLowerCase() === expectedSha.toLowerCase();
        this.hashVerifyCache.set(cacheKey, ok);
      }
      if (!ok) {
        return null;
      }
    }

    const ffmpegPath = path.join(binDir, exeName('ffmpeg', this.platformArch));
    const ffprobePath = path.join(binDir, exeName('ffprobe', this.platformArch));
    if (!recordBins[path.basename(ffmpegPath)] || !recordBins[path.basename(ffprobePath)]) {
      return null;
    }

    const [ffmpegStat, ffprobeStat] = await Promise.all([
      safeFileStat(ffmpegPath),
      safeFileStat(ffprobePath),
    ]);
    const versionTag = componentRecord.release || descriptor?.release || 'latest';

    return {
      ffmpeg: {
        ready: ffmpegStat.exists,
        exists: ffmpegStat.exists,
        verified: ffmpegStat.exists,
        reusedLocal: false,
        path: ffmpegStat.exists ? ffmpegPath : null,
        sizeBytes: ffmpegStat.sizeBytes,
        version: versionTag,
        error: null,
      },
      ffprobe: {
        ready: ffprobeStat.exists,
        exists: ffprobeStat.exists,
        verified: ffprobeStat.exists,
        reusedLocal: false,
        path: ffprobeStat.exists ? ffprobePath : null,
        sizeBytes: ffprobeStat.sizeBytes,
        version: versionTag,
        error: null,
      },
    };
  }

  private async lookupFfmpegPair(): Promise<FfmpegLookupResult> {
    const macAssets = macFfmpegAssets(this.platformArch);
    const descriptor = macAssets
      ? null
      : await loadMediaRuntimeDescriptor(this.mediaRuntimeConfigPath).catch(() => null);
    const ffmpegExe = exeName('ffmpeg', this.platformArch);
    const ffprobeExe = exeName('ffprobe', this.platformArch);

    let ffmpegItem: ComponentItemStatus | null = null;
    let ffprobeItem: ComponentItemStatus | null = null;

    const searchDirs = this.getFfmpegSearchDirs();
    for (const { dir, isManaged } of searchDirs) {
      if (isManaged && macAssets && existsSync(path.join(dir, 'component.json'))) {
        // Do not execute a corrupted/stale managed binary or trust a local checksum override.
        const checks = await Promise.all(macAssets.map(asset =>
          this.verifyFileSha256Cached(path.join(dir, 'bin', asset.name), asset.bytes, asset.sha256)));
        if (!checks.every(check => check.ok)) continue;
      } else if (isManaged && !macAssets) {
        const pinned = await this.checkManagedPinnedRuntime(dir, descriptor);
        if (pinned && pinned.ffmpeg.ready && pinned.ffprobe.ready) {
          return pinned;
        }
      }

      const subdirs = [path.join(dir, 'bin'), dir];
      for (const sub of subdirs) {
        if (!ffmpegItem?.ready) {
          const candidate = path.join(sub, ffmpegExe);
          const info = await safeFileStat(candidate);
          if (info.exists) {
            const probe = await this.probeBinaryCached(candidate);
            ffmpegItem = {
              ready: probe.ok,
              exists: true,
              verified: probe.ok,
              reusedLocal: !isManaged,
              path: candidate,
              sizeBytes: info.sizeBytes,
              version: probe.version,
              error: probe.ok ? null : (probe.error ?? 'FFmpeg binary not executable'),
            };
          }
        }
        if (!ffprobeItem?.ready) {
          const candidate = path.join(sub, ffprobeExe);
          const info = await safeFileStat(candidate);
          if (info.exists) {
            const probe = await this.probeBinaryCached(candidate);
            ffprobeItem = {
              ready: probe.ok,
              exists: true,
              verified: probe.ok,
              reusedLocal: !isManaged,
              path: candidate,
              sizeBytes: info.sizeBytes,
              version: probe.version,
              error: probe.ok ? null : (probe.error ?? 'ffprobe binary not executable'),
            };
          }
        }
      }
    }

    if (this.searchSystemPath) {
      if (!ffmpegItem?.ready) {
        const sysFfmpeg = await findExecutableOnPath('ffmpeg');
        if (sysFfmpeg) {
          const info = await safeFileStat(sysFfmpeg);
          const probe = await this.probeBinaryCached(sysFfmpeg);
          if (probe.ok) {
            ffmpegItem = {
              ready: true,
              exists: true,
              verified: true,
              reusedLocal: true,
              path: sysFfmpeg,
              sizeBytes: info.sizeBytes,
              version: probe.version,
              error: null,
            };
          }
        }
      }
      if (!ffprobeItem?.ready) {
        const sysFfprobe = await findExecutableOnPath('ffprobe');
        if (sysFfprobe) {
          const info = await safeFileStat(sysFfprobe);
          const probe = await this.probeBinaryCached(sysFfprobe);
          if (probe.ok) {
            ffprobeItem = {
              ready: true,
              exists: true,
              verified: true,
              reusedLocal: true,
              path: sysFfprobe,
              sizeBytes: info.sizeBytes,
              version: probe.version,
              error: null,
            };
          }
        }
      }
    }

    return {
      ffmpeg: ffmpegItem ?? emptyItemStatus('FFmpeg not installed'),
      ffprobe: ffprobeItem ?? emptyItemStatus('ffprobe not installed'),
    };
  }

  public async getStatus(): Promise<ComponentCenterStatus> {
    const mmsModelSpec = this.modelSpecs.find((s) => s.key === 'mmsModel');
    const mmsVocabSpec = this.modelSpecs.find((s) => s.key === 'mmsVocab');
    const sileroSpec = this.modelSpecs.find((s) => s.key === 'sileroVad');

    if (!mmsModelSpec || !mmsVocabSpec || !sileroSpec) {
      throw new Error('COMPONENT_MANIFEST_INCOMPLETE');
    }

    const [mmsModel, mmsVocab, sileroVad, mediaPair] = await Promise.all([
      this.lookupModelArtifact(mmsModelSpec),
      this.lookupModelArtifact(mmsVocabSpec),
      this.lookupModelArtifact(sileroSpec),
      this.lookupFfmpegPair(),
    ]);

    const mmsReady = mmsModel.ready && mmsVocab.ready;
    const mmsError = mmsModel.error ?? mmsVocab.error ?? (!mmsReady ? 'MMS-FA model not installed' : null);

    const mmsFaStatus: ComponentCenterStatus['mmsFa'] = {
      ready: mmsReady,
      exists: mmsModel.exists,
      verified: mmsModel.verified && mmsVocab.verified,
      reusedLocal: mmsModel.reusedLocal || mmsVocab.reusedLocal,
      path: mmsModel.path,
      sizeBytes: mmsModel.sizeBytes,
      vocabExists: mmsVocab.exists,
      vocabPath: mmsVocab.path,
      version: null,
      error: mmsError,
    };

    const sileroStatus: ComponentItemStatus = {
      ready: sileroVad.ready,
      exists: sileroVad.exists,
      verified: sileroVad.verified,
      reusedLocal: sileroVad.reusedLocal,
      path: sileroVad.path,
      sizeBytes: sileroVad.sizeBytes,
      version: null,
      error: sileroVad.error ?? (!sileroVad.ready ? 'Silero VAD not installed' : null),
    };

    const allReady =
      mediaPair.ffmpeg.ready &&
      mediaPair.ffprobe.ready &&
      mmsFaStatus.ready &&
      sileroStatus.ready;

    return {
      allReady,
      modelsDir: this.modelsDir,
      runtimeDir: this.runtimeDir,
      ffmpeg: mediaPair.ffmpeg,
      ffprobe: mediaPair.ffprobe,
      mmsFa: mmsFaStatus,
      sileroVad: sileroStatus,
      downloading: this.downloading,
      downloadingLabel: this.downloadingLabel,
      downloadProgress: this.downloadProgress,
      error: this.lastDownloadError,
    };
  }

  public async resolvePaths(): Promise<ResolvedComponentPaths> {
    const status = await this.getStatus();
    return {
      modelsDir: this.modelsDir,
      runtimeDir: this.runtimeDir,
      mmsModelPath: status.mmsFa.ready ? status.mmsFa.path : null,
      mmsVocabPath: status.mmsFa.ready ? status.mmsFa.vocabPath : null,
      sileroVadPath: status.sileroVad.ready ? status.sileroVad.path : null,
      ffmpegPath: status.ffmpeg.ready ? status.ffmpeg.path : null,
      ffprobePath: status.ffprobe.ready ? status.ffprobe.path : null,
    };
  }

  public cancelDownload(): void {
    this.activeAbort?.abort();
  }

  private async getFetchFn(): Promise<FetchFn> {
    return this.fetchFnOverride ?? (await resolveDefaultFetch());
  }

  private async downloadStreamVerified(params: {
    url: string;
    urlKind: 'huggingface' | 'btbn' | 'mac-ffmpeg';
    partPath: string;
    expectedBytes: number;
    expectedSha256: string;
    onChunkBytes: (delta: number) => void;
    signal: AbortSignal;
  }): Promise<void> {
    assertOfficialDownloadUrl(params.url, params.urlKind);
    await mkdir(path.dirname(params.partPath), { recursive: true });

    const fetchFn = await this.getFetchFn();
    const timeoutSignal = AbortSignal.timeout(this.downloadTimeoutMs);
    const combinedSignal = AbortSignal.any([params.signal, timeoutSignal]);

    let written = 0;
    try {
      const response = await fetchFn(params.url, {
        redirect: 'follow',
        signal: combinedSignal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status} while downloading ${params.url}`);
      }

      const hash = createHash('sha256');
      const source = Readable.fromWeb(
        response.body as unknown as import('node:stream/web').ReadableStream,
      );
      const dest = createWriteStream(params.partPath, { flags: 'w' });

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          combinedSignal.removeEventListener('abort', onAbort);
          source.destroy();
          dest.destroy();
          reject(err);
        };
        const onAbort = () => {
          const abortErr = new Error('COMPONENT_DOWNLOAD_ABORTED');
          abortErr.name = 'AbortError';
          fail(abortErr);
        };

        if (combinedSignal.aborted) {
          onAbort();
          return;
        }
        combinedSignal.addEventListener('abort', onAbort, { once: true });

        source.on('data', (chunk: Buffer) => {
          written += chunk.byteLength;
          if (written > params.expectedBytes) {
            fail(
              new Error(
                `DOWNLOAD_SIZE_EXCEEDED: received > ${params.expectedBytes} bytes from ${params.url}`,
              ),
            );
            return;
          }
          hash.update(chunk);
          params.onChunkBytes(chunk.byteLength);
          if (!dest.write(chunk)) {
            source.pause();
            dest.once('drain', () => source.resume());
          }
        });

        source.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
        dest.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
        source.on('end', () => {
          dest.end(() => {
            if (settled) return;
            settled = true;
            combinedSignal.removeEventListener('abort', onAbort);
            resolve();
          });
        });
      });

      if (written !== params.expectedBytes) {
        throw new Error(
          `DOWNLOAD_SIZE_MISMATCH: got ${written}B, expected ${params.expectedBytes}B`,
        );
      }

      const actualSha = hash.digest('hex');
      if (actualSha.toLowerCase() !== params.expectedSha256.toLowerCase()) {
        throw new Error(
          `DOWNLOAD_SHA256_MISMATCH: got ${actualSha.slice(0, 12)}..., expected ${params.expectedSha256.slice(0, 12)}...`,
        );
      }
    } catch (error) {
      await rm(params.partPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async runDownloadSession(
    label: string,
    onProgress: ((status: ComponentCenterStatus) => void) | undefined,
    work: (
      signal: AbortSignal,
      reportProgress: (pct: number, currentLabel: string, force?: boolean) => void,
    ) => Promise<void>,
  ): Promise<ComponentCenterStatus> {
    if (this.downloading) {
      throw new Error('COMPONENT_DOWNLOAD_ALREADY_IN_PROGRESS');
    }

    const abortController = new AbortController();
    this.activeAbort = abortController;
    this.downloading = true;
    this.downloadingLabel = label;
    this.downloadProgress = 0;
    this.lastDownloadError = null;

    let baseStatus: ComponentCenterStatus;
    let lastEmitAt = 0;

    const reportProgress = (pct: number, currentLabel: string, force = false) => {
      const clamped = Math.min(100, Math.max(0, Math.round(pct)));
      this.downloadProgress = clamped;
      this.downloadingLabel = currentLabel;
      if (!onProgress) return;
      const now = Date.now();
      if (!force && now - lastEmitAt < PROGRESS_THROTTLE_MS) return;
      lastEmitAt = now;
      onProgress({
        ...baseStatus,
        downloading: true,
        downloadingLabel: currentLabel,
        downloadProgress: clamped,
        error: null,
      });
    };

    try {
      baseStatus = await this.getStatus();
      reportProgress(0, label, true);
      await work(abortController.signal, reportProgress);
      this.downloading = false;
      this.downloadingLabel = null;
      this.downloadProgress = 100;
      this.lastDownloadError = null;
      const finalStatus = await this.getStatus();
      onProgress?.(finalStatus);
      return finalStatus;
    } catch (error) {
      const cancelled =
        abortController.signal.aborted ||
        (error instanceof Error && error.name === 'AbortError');
      this.downloading = false;
      this.downloadingLabel = null;
      this.downloadProgress = 0;
      this.lastDownloadError = cancelled
        ? 'Download cancelled'
        : error instanceof Error
          ? error.message
          : String(error);
      const finalStatus = await this.getStatus();
      onProgress?.(finalStatus);
      throw error;
    } finally {
      this.activeAbort = null;
    }
  }

  private async performModelsDownload(
    signal: AbortSignal,
    reportProgress: (pct: number, label: string, force?: boolean) => void,
    progressOffsetBytes = 0,
    overallTotalBytes?: number,
  ): Promise<number> {
    const pending: OfficialModelSpec[] = [];
    let completedBytes = progressOffsetBytes;
    const modelsTotal = this.modelSpecs.reduce((sum, spec) => sum + spec.sizeBytes, 0);
    const totalBytes = Math.max(1, overallTotalBytes ?? modelsTotal);

    for (const spec of this.modelSpecs) {
      const lookup = await this.lookupModelArtifact(spec);
      if (lookup.ready) {
        completedBytes += spec.sizeBytes;
      } else {
        pending.push(spec);
      }
    }

    reportProgress((completedBytes / totalBytes) * 100, pending[0]?.label ?? 'Models ready', true);

    for (const spec of pending) {
      signal.throwIfAborted();
      const destPath = path.join(this.modelsDir, spec.relativePath);
      const partPath = `${destPath}.part`;
      reportProgress((completedBytes / totalBytes) * 100, `Downloading ${spec.label}`, true);

      try {
        await this.downloadStreamVerified({
          url: spec.officialUrl,
          urlKind: 'huggingface',
          partPath,
          expectedBytes: spec.sizeBytes,
          expectedSha256: spec.sha256,
          onChunkBytes: (delta) => {
            completedBytes += delta;
            reportProgress((completedBytes / totalBytes) * 100, `Downloading ${spec.label}`);
          },
          signal,
        });
        await rm(destPath, { force: true }).catch(() => undefined);
        await rename(partPath, destPath);
      } catch (error) {
        await rm(partPath, { force: true }).catch(() => undefined);
        throw error;
      }

      reportProgress((completedBytes / totalBytes) * 100, `Verified ${spec.label}`, true);
    }

    return completedBytes;
  }

  private async resolveLatestBtbnWin64Asset(signal: AbortSignal): Promise<{
    name: string;
    archiveUrl: string;
    archiveBytes: number;
    archiveSha256: string;
  }> {
    const fetchFn = await this.getFetchFn();
    const res = await fetchFn(BTBN_LATEST_RELEASE_API_URL, {
      redirect: 'follow',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Flow-Vids-Studio',
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} while querying official BtbN FFmpeg release API`);
    }

    const data = (await res.json()) as {
      assets?: Array<{
        name?: unknown;
        size?: unknown;
        digest?: unknown;
        browser_download_url?: unknown;
      }>;
    };
    const assets = Array.isArray(data.assets) ? data.assets : [];

    // Prefer highest versioned LGPL win64 shared build (matches libopenh264 requirement), then master
    const versionedRe = /^ffmpeg-n(\d+)\.(\d+)-latest-win64-lgpl-shared-\1\.\2\.zip$/;
    const versioned = assets
      .filter((a) => typeof a.name === 'string' && versionedRe.test(a.name))
      .sort((a, b) => {
        const ma = versionedRe.exec(String(a.name));
        const mb = versionedRe.exec(String(b.name));
        const majDiff = Number(mb?.[1] ?? 0) - Number(ma?.[1] ?? 0);
        if (majDiff !== 0) return majDiff;
        return Number(mb?.[2] ?? 0) - Number(ma?.[2] ?? 0);
      });

    const chosen =
      versioned[0] ??
      assets.find((a) => a.name === 'ffmpeg-master-latest-win64-lgpl-shared.zip');

    if (
      !chosen ||
      typeof chosen.name !== 'string' ||
      typeof chosen.size !== 'number' ||
      chosen.size <= 0 ||
      typeof chosen.browser_download_url !== 'string'
    ) {
      throw new Error('BTBN_LATEST_ASSET_NOT_FOUND: no official win64-lgpl-shared zip asset found');
    }

    assertOfficialDownloadUrl(chosen.browser_download_url, 'btbn');

    let archiveSha256 = '';
    if (typeof chosen.digest === 'string') {
      const m = /^sha256:([0-9a-f]{64})$/i.exec(chosen.digest.trim());
      if (m?.[1]) archiveSha256 = m[1].toLowerCase();
    }

    if (!archiveSha256) {
      const checksumAsset = assets.find(
        (a) => a.name === 'checksums.sha256' && typeof a.browser_download_url === 'string',
      );
      if (checksumAsset && typeof checksumAsset.browser_download_url === 'string') {
        assertOfficialDownloadUrl(checksumAsset.browser_download_url, 'btbn');
        const cRes = await fetchFn(checksumAsset.browser_download_url, {
          redirect: 'follow',
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          headers: { 'User-Agent': 'Flow-Vids-Studio' },
        });
        if (cRes.ok) {
          const text = await cRes.text();
          for (const line of text.split(/\r?\n/)) {
            const lm = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
            if (lm?.[1] && lm[2]?.trim() === chosen.name) {
              archiveSha256 = lm[1].toLowerCase();
              break;
            }
          }
        }
      }
    }

    if (!archiveSha256) {
      throw new Error(`BTBN_LATEST_CHECKSUM_MISSING: unable to verify SHA-256 for ${chosen.name}`);
    }

    return {
      name: chosen.name,
      archiveUrl: chosen.browser_download_url,
      archiveBytes: chosen.size,
      archiveSha256,
    };
  }

  private async installRuntime(staged: string): Promise<void> {
    const backup = this.runtimeDir + '.previous-' + randomUUID();
    const hadRuntime = existsSync(this.runtimeDir);
    if (hadRuntime) await rename(this.runtimeDir, backup);
    try {
      await rename(staged, this.runtimeDir);
    } catch (error) {
      if (hadRuntime) await rename(backup, this.runtimeDir);
      throw error;
    }
    this.hashVerifyCache.clear();
    this.binaryProbeCache.clear();
    if (hadRuntime) await rm(backup, { recursive: true, force: true }).catch(() => undefined);
  }

  private async verifyMacPrograms(binDir: string): Promise<void> {
    for (const name of ['ffmpeg', 'ffprobe']) {
      const file = path.join(binDir, name);
      await chmod(file, 0o755);
      const probe = await this.probeBinaryFn(file);
      if (!probe.ok || !probe.version?.toLowerCase().startsWith(name + ' version ')) {
        throw new Error(`无法运行 ${name}（${this.platformArch}）。${probe.error || '请检查程序版本和执行权限。'}`);
      }
    }
  }

  private async performFfmpegDownload(
    signal: AbortSignal,
    reportProgress: (pct: number, label: string, force?: boolean) => void,
    progressOffsetBytes = 0,
    overallTotalBytes?: number,
  ): Promise<void> {
    const currentPair = await this.lookupFfmpegPair();
    if (currentPair.ffmpeg.ready && currentPair.ffprobe.ready) {
      reportProgress(100, 'FFmpeg ready', true);
      return;
    }
    const macAssets = macFfmpegAssets(this.platformArch);
    let completedBytes = progressOffsetBytes;
    if (macAssets) {
      const total = overallTotalBytes ?? macAssets.reduce((n, asset) => n + asset.bytes, completedBytes);
      const staged = path.join(path.dirname(this.runtimeDir), '.ffmpeg-install-' + randomUUID());
      const binDir = path.join(staged, 'bin');
      try {
        await mkdir(binDir, { recursive: true });
        for (const asset of macAssets) {
          signal.throwIfAborted();
          const label = `正在下载 ${asset.name}（${this.platformArch}）`;
          reportProgress(completedBytes / total * 100, label, true);
          await this.downloadStreamVerified({
            url: asset.url, urlKind: 'mac-ffmpeg', partPath: path.join(binDir, asset.name),
            expectedBytes: asset.bytes, expectedSha256: asset.sha256, signal,
            onChunkBytes: delta => {
              completedBytes += delta;
              reportProgress(Math.min(99, completedBytes / total * 100), label);
            },
          });
        }
        signal.throwIfAborted();
        reportProgress(99, '正在验证 FFmpeg 和 ffprobe 执行权限与版本', true);
        await this.verifyMacPrograms(binDir);
        await writeFile(path.join(staged, 'component.json'), JSON.stringify({
          platform: this.platformArch, installedAt: Date.now(), assets: macAssets,
        }), 'utf8');
        signal.throwIfAborted();
        await this.installRuntime(staged);
        reportProgress(100, 'FFmpeg 和 ffprobe 已安装', true);
      } finally {
        await rm(staged, { recursive: true, force: true }).catch(() => undefined);
      }
      return;
    }

    const descriptor = await loadMediaRuntimeDescriptor(this.mediaRuntimeConfigPath);
    if (descriptor.platform !== this.platformArch) {
      throw new Error(`FFMPEG_UNSUPPORTED_PLATFORM: ${this.platformArch} 暂无自动下载包，请手动导入包含 ffmpeg 和 ffprobe 的目录`);
    }
    const totalBytes = Math.max(1, overallTotalBytes ?? descriptor.archiveBytes);
    const parentDir = path.dirname(this.runtimeDir);
    await mkdir(parentDir, { recursive: true });
    const tempDir = path.join(parentDir, `.ffmpeg-install-${randomUUID()}`);
    await mkdir(tempDir, { recursive: true });

    try {
      const archivePartPath = path.join(tempDir, 'runtime.zip.part');
      const archivePath = path.join(tempDir, 'runtime.zip');

      let resolvedUrl = descriptor.archiveUrl;
      let resolvedBytes = descriptor.archiveBytes;
      let resolvedArchiveSha = descriptor.archiveSha256;
      let resolvedRelease = descriptor.release;
      let strictBinaryShaMap = descriptor.binarySha256;
      const bytesBeforeDownload = completedBytes;

      reportProgress((completedBytes / totalBytes) * 100, 'Downloading FFmpeg + ffprobe', true);
      try {
        await this.downloadStreamVerified({
          url: resolvedUrl,
          urlKind: 'btbn',
          partPath: archivePartPath,
          expectedBytes: resolvedBytes,
          expectedSha256: resolvedArchiveSha,
          onChunkBytes: (delta) => {
            completedBytes += delta;
            reportProgress((completedBytes / totalBytes) * 100, 'Downloading FFmpeg + ffprobe');
          },
          signal,
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const isRotatedOrMissing =
          /^HTTP (?:404|410)\b/i.test(msg) ||
          /DOWNLOAD_SIZE_EXCEEDED|DOWNLOAD_SIZE_MISMATCH|DOWNLOAD_SHA256_MISMATCH/.test(msg);
        if (!isRotatedOrMissing) {
          throw err;
        }

        // BtbN rotates autobuild tags and rolling `latest` zips on GitHub Releases:
        // resolve the current live official `latest` asset + official SHA-256 checksum.
        reportProgress(
          (bytesBeforeDownload / totalBytes) * 100,
          'Resolving official latest FFmpeg release',
          true,
        );
        const latestAsset = await this.resolveLatestBtbnWin64Asset(signal);
        resolvedUrl = latestAsset.archiveUrl;
        resolvedBytes = latestAsset.archiveBytes;
        resolvedArchiveSha = latestAsset.archiveSha256;
        resolvedRelease = latestAsset.name.replace(/\.zip$/i, '');
        strictBinaryShaMap = {};
        completedBytes = bytesBeforeDownload;

        await this.downloadStreamVerified({
          url: resolvedUrl,
          urlKind: 'btbn',
          partPath: archivePartPath,
          expectedBytes: resolvedBytes,
          expectedSha256: resolvedArchiveSha,
          onChunkBytes: (delta) => {
            completedBytes += delta;
            reportProgress((completedBytes / totalBytes) * 100, 'Downloading FFmpeg + ffprobe');
          },
          signal,
        });
      }
      await rename(archivePartPath, archivePath);

      reportProgress((completedBytes / totalBytes) * 100, 'Extracting & verifying FFmpeg', true);
      const stagedDir = path.join(tempDir, 'ready');
      const hasPinnedBinaryHashes = Object.keys(strictBinaryShaMap).length > 0;

      if (hasPinnedBinaryHashes) {
        const allowedEntries = new Map<string, string>();
        for (const binName of Object.keys(strictBinaryShaMap)) {
          if (!/^[a-zA-Z0-9._-]+$/.test(binName) || binName.includes('..')) {
            throw new Error(`MEDIA_RUNTIME_DESCRIPTOR_INVALID_BINARY: ${binName}`);
          }
          allowedEntries.set(`${descriptor.directory}/bin/${binName}`, path.join('bin', binName));
        }
        allowedEntries.set(`${descriptor.directory}/LICENSE.txt`, 'LICENSE.txt');

        await extractZipSafely({
          archivePath,
          destinationDir: stagedDir,
          allowedEntries,
          requireAllAllowed: true,
          signal,
        });
      } else {
        await extractZipSafely({
          archivePath,
          destinationDir: stagedDir,
          entryMapper: (norm) => {
            const binMatch = /^[^/]+\/bin\/([a-zA-Z0-9._-]+\.(?:exe|dll))$/i.exec(norm);
            if (binMatch?.[1]) {
              return path.join('bin', binMatch[1]);
            }
            if (/^[^/]+\/LICENSE\.txt$/i.test(norm)) {
              return 'LICENSE.txt';
            }
            return null;
          },
          signal,
        });
      }

      const persistedBinarySha256: Record<string, string> = {};
      if (hasPinnedBinaryHashes) {
        for (const [binName, expectedSha] of Object.entries(strictBinaryShaMap)) {
          signal.throwIfAborted();
          const extractedPath = path.join(stagedDir, 'bin', binName);
          const actualSha = await computeFileSha256(extractedPath, signal);
          if (actualSha.toLowerCase() !== expectedSha.toLowerCase()) {
            throw new Error(
              `FFMPEG_BINARY_SHA256_MISMATCH: ${binName} got ${actualSha.slice(0, 12)}..., expected ${expectedSha.slice(0, 12)}...`,
            );
          }
          persistedBinarySha256[binName] = actualSha.toLowerCase();
        }
      } else {
        const stagedBinDir = path.join(stagedDir, 'bin');
        const extractedBins = (await readdir(stagedBinDir).catch(() => [])).sort();
        for (const binName of extractedBins) {
          signal.throwIfAborted();
          const extractedPath = path.join(stagedBinDir, binName);
          const st = await safeFileStat(extractedPath);
          if (!st.exists) continue;
          persistedBinarySha256[binName] = (await computeFileSha256(extractedPath, signal)).toLowerCase();
        }
        const reqFfmpeg = exeName('ffmpeg', this.platformArch);
        const reqFfprobe = exeName('ffprobe', this.platformArch);
        if (!persistedBinarySha256[reqFfmpeg] || !persistedBinarySha256[reqFfprobe]) {
          throw new Error(`FFMPEG_ARCHIVE_INCOMPLETE: missing ${reqFfmpeg} or ${reqFfprobe}`);
        }
      }

      await writeFile(
        path.join(stagedDir, 'component.json'),
        JSON.stringify(
          {
            version: descriptor.version,
            platform: descriptor.platform,
            provider: descriptor.provider,
            release: resolvedRelease,
            archiveSha256: resolvedArchiveSha,
            source: resolvedUrl,
            binarySha256: persistedBinarySha256,
            installedAt: Date.now(),
          },
          null,
          2,
        ),
        'utf8',
      );

      signal.throwIfAborted();
      await this.installRuntime(stagedDir);
      reportProgress((completedBytes / totalBytes) * 100, 'FFmpeg + ffprobe installed', true);
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  public downloadMissingModels(
    onProgress?: (status: ComponentCenterStatus) => void,
  ): Promise<ComponentCenterStatus> {
    return this.runDownloadSession('Preparing alignment models', onProgress, async (signal, report) => {
      await this.performModelsDownload(signal, report);
    });
  }

  public downloadFfmpeg(
    onProgress?: (status: ComponentCenterStatus) => void,
  ): Promise<ComponentCenterStatus> {
    return this.runDownloadSession('Preparing FFmpeg runtime', onProgress, async (signal, report) => {
      await this.performFfmpegDownload(signal, report);
    });
  }

  public downloadAllMissing(
    onProgress?: (status: ComponentCenterStatus) => void,
  ): Promise<ComponentCenterStatus> {
    return this.runDownloadSession('Downloading offline components', onProgress, async (signal, report) => {
      const modelsBytes = this.modelSpecs.reduce((sum, spec) => sum + spec.sizeBytes, 0);
      const ffmpegPair = await this.lookupFfmpegPair();
      const needsFfmpeg = !ffmpegPair.ffmpeg.ready || !ffmpegPair.ffprobe.ready;
      const ffmpegBytes = needsFfmpeg
        ? macFfmpegAssets(this.platformArch)?.reduce((sum, asset) => sum + asset.bytes, 0)
          ?? (await loadMediaRuntimeDescriptor(this.mediaRuntimeConfigPath)).archiveBytes
        : 0;

      const overallBytes = Math.max(1, modelsBytes + ffmpegBytes);
      const afterModels = await this.performModelsDownload(signal, report, 0, overallBytes);
      if (needsFfmpeg) {
        await this.performFfmpegDownload(signal, report, afterModels, overallBytes);
      }
    });
  }

  /**
   * Offline import of model files from a user-chosen local folder into Studio's managed `modelsDir`.
   * Every file is verified for exact size & SHA-256 before atomic replacement.
   */
  public async importLocalModelsDir(dirPath: string): Promise<ComponentCenterStatus> {
    const trimmedDir = typeof dirPath === 'string' ? dirPath.trim() : '';
    if (!trimmedDir || trimmedDir.includes('\0') || /[\r\n]/.test(trimmedDir) || /^(?:\\\\|\/\/)/.test(trimmedDir)) {
      const status = await this.getStatus();
      return {
        ...status,
        error: 'Invalid or unsafe local models directory path (network UNC paths are not permitted)',
      };
    }
    const resolvedSrc = path.resolve(trimmedDir);
    const errors: string[] = [];

    for (const spec of this.modelSpecs) {
      let foundFile: string | null = null;
      for (const rel of spec.candidateRelativePaths) {
        const candidate = path.join(resolvedSrc, rel);
        if (existsSync(candidate)) {
          foundFile = candidate;
          break;
        }
      }
      if (!foundFile) {
        errors.push(`Missing ${spec.relativePath}`);
        continue;
      }

      const verified = await this.verifyFileSha256Cached(foundFile, spec.sizeBytes, spec.sha256);
      if (!verified.ok) {
        errors.push(`${spec.label}: ${verified.error ?? 'verification failed'}`);
        continue;
      }

      const destPath = path.join(this.modelsDir, spec.relativePath);
      if (path.resolve(foundFile) === path.resolve(destPath)) {
        continue;
      }

      await mkdir(path.dirname(destPath), { recursive: true });
      const partPath = `${destPath}.part`;
      try {
        await copyFile(foundFile, partPath);
        await rm(destPath, { force: true }).catch(() => undefined);
        await rename(partPath, destPath);
      } catch (err) {
        await rm(partPath, { force: true }).catch(() => undefined);
        throw err;
      }
    }

    this.hashVerifyCache.clear();
    const status = await this.getStatus();
    if (errors.length > 0) {
      return {
        ...status,
        error: errors.join('; '),
      };
    }
    return status;
  }

  /**
   * Offline import of FFmpeg + ffprobe (and companion shared DLLs on Windows) from a user-chosen directory.
   */
  public async importLocalFfmpegDir(dirPath: string): Promise<ComponentCenterStatus> {
    const trimmedDir = typeof dirPath === 'string' ? dirPath.trim() : '';
    if (!trimmedDir || trimmedDir.includes('\0') || /[\r\n]/.test(trimmedDir) || /^(?:\\\\|\/\/)/.test(trimmedDir)) {
      const status = await this.getStatus();
      return {
        ...status,
        error: 'Invalid or unsafe local FFmpeg directory path (network UNC paths are not permitted)',
      };
    }
    const resolvedSrc = path.resolve(trimmedDir);
    let descriptor: MediaRuntimeDescriptor | null = null;
    try {
      descriptor = await loadMediaRuntimeDescriptor(this.mediaRuntimeConfigPath);
    } catch {
      descriptor = null;
    }

    const ffmpegExe = exeName('ffmpeg', this.platformArch);
    const ffprobeExe = exeName('ffprobe', this.platformArch);

    const candidateBinDirs = [
      resolvedSrc,
      path.join(resolvedSrc, 'bin'),
      ...(descriptor ? [path.join(resolvedSrc, descriptor.directory, 'bin')] : []),
    ];

    let sourceBinDir: string | null = null;
    for (const candidate of candidateBinDirs) {
      if (
        existsSync(path.join(candidate, ffmpegExe)) &&
        existsSync(path.join(candidate, ffprobeExe))
      ) {
        sourceBinDir = candidate;
        break;
      }
    }

    if (!sourceBinDir) {
      const status = await this.getStatus();
      return {
        ...status,
        error: `Could not find both ${ffmpegExe} and ${ffprobeExe} in ${resolvedSrc}`,
      };
    }

    // Check if source matches pinned official descriptor hashes (require non-empty hash map).
    let matchesPinnedDescriptor = false;
    const pinnedHashEntries =
      descriptor && descriptor.platform === this.platformArch
        ? Object.entries(descriptor.binarySha256)
        : [];
    if (pinnedHashEntries.length > 0) {
      matchesPinnedDescriptor = true;
      for (const [binName, expectedSha] of pinnedHashEntries) {
        const candidateFile = path.join(sourceBinDir, binName);
        if (!existsSync(candidateFile)) {
          matchesPinnedDescriptor = false;
          break;
        }
        const actualSha = await computeFileSha256(candidateFile);
        if (actualSha.toLowerCase() !== expectedSha.toLowerCase()) {
          matchesPinnedDescriptor = false;
          break;
        }
      }
    }

    if (!matchesPinnedDescriptor && !this.platformArch.startsWith('darwin-')) {
      const [ffmpegProbe, ffprobeProbe] = await Promise.all([
        this.probeBinaryFn(path.join(sourceBinDir, ffmpegExe)),
        this.probeBinaryFn(path.join(sourceBinDir, ffprobeExe)),
      ]);
      if (!ffmpegProbe.ok || !ffprobeProbe.ok) {
        const status = await this.getStatus();
        return {
          ...status,
          error: `Selected FFmpeg binaries failed execution check (${ffmpegProbe.error ?? ffprobeProbe.error ?? 'unknown error'})`,
        };
      }
    }

    const parentDir = path.dirname(this.runtimeDir);
    await mkdir(parentDir, { recursive: true });
    const tempDir = path.join(parentDir, `.ffmpeg-import-${randomUUID()}`);
    const stagedBinDir = path.join(tempDir, 'bin');
    await mkdir(stagedBinDir, { recursive: true });

    try {
      const entries = await readdir(sourceBinDir, { withFileTypes: true });
      for (const entry of entries) {
        const program = entry.name === ffmpegExe || entry.name === ffprobeExe;
        if (!entry.isFile() && !(program && entry.isSymbolicLink())) continue;
        const lower = entry.name.toLowerCase();
        const shouldCopy =
          program ||
          (this.platformArch.startsWith('darwin-') ? lower.endsWith('.dylib') :
            lower.endsWith('.dll') || lower.includes('.so'));
        if (!shouldCopy) continue;
        await copyFile(path.join(sourceBinDir, entry.name), path.join(stagedBinDir, entry.name));
      }

      if (matchesPinnedDescriptor && descriptor) {
        const licenseCandidate = path.join(path.dirname(sourceBinDir), 'LICENSE.txt');
        if (existsSync(licenseCandidate)) {
          await copyFile(licenseCandidate, path.join(tempDir, 'LICENSE.txt'));
        }
        await writeFile(
          path.join(tempDir, 'component.json'),
          JSON.stringify(
            {
              version: descriptor.version,
              platform: descriptor.platform,
              provider: descriptor.provider,
              release: descriptor.release,
              archiveSha256: descriptor.archiveSha256,
              source: descriptor.archiveUrl,
              importedAt: Date.now(),
            },
            null,
            2,
          ),
          'utf8',
        );
      }

      if (this.platformArch.startsWith('darwin-')) await this.verifyMacPrograms(stagedBinDir);
      await this.installRuntime(tempDir);
      this.lastDownloadError = null;
    } catch (error) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    return this.getStatus();
  }
}
