import crypto from 'node:crypto';
import {
  copyFile,
  mkdir,
  open,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import path from 'node:path';

export const MIN_VALID_CLIP_BYTES = 1024;

export type DetectedContainerFormat = 'mp4' | 'webm' | 'unknown';

export interface ClipSignatureCheckResult {
  valid: boolean;
  format: DetectedContainerFormat;
  sizeBytes: number;
  reason?: string;
}

export interface RelocateClipOptions {
  sourcePath: string;
  projectOutputDir: string;
  /** 0-based segment index (formatted as 1-based 3-digit prefix seg_001_...) */
  segmentIndex: number;
  segmentId: string;
  /** Preserve the source file instead of moving it (default: false) */
  keepSource?: boolean;
  /** Overwrite an existing destination clip if present (default: true) */
  overwrite?: boolean;
  preservePrevious?: boolean;
  /** Minimum valid byte size (file must be strictly larger than this; default: 1024) */
  minSizeBytes?: number;
  /** Force copy-to-tmp + atomic rename path (useful for testing EXDEV behavior) */
  forceCopyThenRename?: boolean;
}

export interface RelocateClipResult {
  targetPath: string;
  sizeBytes: number;
  format: DetectedContainerFormat;
  strategyUsed: 'already_in_place' | 'rename' | 'copy_rename';
}

export interface CleanupTempDirResult {
  removed: boolean;
  error?: string;
}

const HEADER_READ_BYTES = 32;

/**
 * Inspect the leading bytes of a media file for MP4/ISO-BMFF ('ftyp') or WebM/Matroska (EBML) signatures.
 */
export function detectMediaHeaderFormat(header: Buffer): DetectedContainerFormat {
  // WebM / Matroska EBML header: 0x1A 0x45 0xDF 0xA3
  if (
    header.length >= 4 &&
    header[0] === 0x1a &&
    header[1] === 0x45 &&
    header[2] === 0xdf &&
    header[3] === 0xa3
  ) {
    return 'webm';
  }

  // ISO Base Media File Format (MP4 / MOV / M4V): bytes 4..7 === 'ftyp'
  if (
    header.length >= 8 &&
    header[4] === 0x66 && // 'f'
    header[5] === 0x74 && // 't'
    header[6] === 0x79 && // 'y'
    header[7] === 0x70 // 'p'
  ) {
    return 'mp4';
  }

  return 'unknown';
}

/**
 * Verify that a downloaded video clip exists, exceeds minimum valid byte size (> 1024 bytes),
 * and starts with a valid MP4 ('ftyp') or WebM (EBML) header signature.
 */
export async function verifyClipFile(
  filePath: string,
  minSizeBytes = MIN_VALID_CLIP_BYTES,
): Promise<ClipSignatureCheckResult> {
  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      valid: false,
      format: 'unknown',
      sizeBytes: 0,
      reason: `Clip file not accessible: ${msg}`,
    };
  }

  if (!fileStat.isFile()) {
    return {
      valid: false,
      format: 'unknown',
      sizeBytes: 0,
      reason: 'Clip path is not a regular file',
    };
  }

  const sizeBytes = fileStat.size;
  if (sizeBytes <= minSizeBytes) {
    return {
      valid: false,
      format: 'unknown',
      sizeBytes,
      reason: `Clip file is too small (${sizeBytes} bytes, must be > ${minSizeBytes} bytes)`,
    };
  }

  const handle = await open(filePath, 'r');
  try {
    const header = Buffer.alloc(Math.min(HEADER_READ_BYTES, sizeBytes));
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const slice = header.subarray(0, bytesRead);
    const format = detectMediaHeaderFormat(slice);
    if (format === 'unknown') {
      return {
        valid: false,
        format,
        sizeBytes,
        reason: 'Clip file does not start with a valid MP4 (ftyp) or WebM (EBML) header signature',
      };
    }
    return { valid: true, format, sizeBytes };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export function sanitizeSegmentIdForFile(segmentId: string): string {
  const cleaned = String(segmentId ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 64) : 'segment';
}

export function buildClipTargetPath(
  projectOutputDir: string,
  segmentIndex: number,
  segmentId: string,
  ext = '.mp4',
): string {
  const safeIndex = Number.isFinite(segmentIndex) ? Math.max(0, Math.floor(segmentIndex)) : 0;
  const seq = String(safeIndex + 1).padStart(3, '0');
  const safeId = sanitizeSegmentIdForFile(segmentId);
  const normalizedExt = ext.startsWith('.') ? ext : `.${ext}`;
  return path.join(projectOutputDir, 'clips', `seg_${seq}_${safeId}${normalizedExt}`);
}

function getErrnoCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

async function syncFileToDisk(filePath: string): Promise<void> {
  let handle;
  try {
    handle = await open(filePath, 'r+');
    await handle.sync();
  } catch {
    // Ignore sync errors on virtual/network filesystems that do not support fsync
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Move or copy a file atomically into `targetPath`.
 * Falls back on EXDEV (cross-device move) to copying into a sibling `.tmp` file,
 * syncing, verifying size, atomically renaming to `targetPath`, and cleaning `.tmp` on failure.
 */
export async function moveFileAtomically(
  sourcePath: string,
  targetPath: string,
  options: {
    keepSource?: boolean;
    forceCopyThenRename?: boolean;
  } = {},
): Promise<'rename' | 'copy_rename'> {
  const targetDir = path.dirname(targetPath);
  await mkdir(targetDir, { recursive: true });

  const keepSource = Boolean(options.keepSource);
  const forceCopy = Boolean(options.forceCopyThenRename);

  if (!keepSource && !forceCopy) {
    try {
      await rename(sourcePath, targetPath);
      return 'rename';
    } catch (err) {
      const code = getErrnoCode(err);
      if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'EBUSY') {
        throw err;
      }
      // Fall through to copy -> .tmp -> atomic rename
    }
  }

  const tmpName = `.${path.basename(targetPath)}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(targetDir, tmpName);

  try {
    const srcStat = await stat(sourcePath);
    await copyFile(sourcePath, tmpPath);
    await syncFileToDisk(tmpPath);

    const tmpStat = await stat(tmpPath);
    if (tmpStat.size !== srcStat.size) {
      throw new Error(
        `Temporary copy size mismatch: expected ${srcStat.size} bytes, got ${tmpStat.size} bytes`,
      );
    }

    await rename(tmpPath, targetPath);

    if (!keepSource) {
      await rm(sourcePath, { force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
    }
    return 'copy_rename';
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** Keep the last version per reason outside the active clips list. */
export async function archiveClip(file: string, reason: 'manual' | 'qa' | 'previous'): Promise<void> {
  const parsed = path.parse(file);
  const target = path.join(parsed.dir, 'history', `${parsed.name}.${reason}${parsed.ext}`);
  try {
    if (!(await stat(file)).isFile()) return;
    await moveFileAtomically(file, target, { keepSource: reason === 'previous' });
  } catch (error) {
    if (getErrnoCode(error) !== 'ENOENT') throw error;
  }
}

/**
 * Validate and relocate a downloaded browser/temp clip into `<projectOutputDir>/clips/seg_<001>_<segmentId>.mp4`.
 */
export async function relocateClip(options: RelocateClipOptions): Promise<RelocateClipResult> {
  const minSizeBytes = options.minSizeBytes ?? MIN_VALID_CLIP_BYTES;
  const check = await verifyClipFile(options.sourcePath, minSizeBytes);
  if (!check.valid) {
    throw new Error(check.reason ?? `Invalid clip file: ${options.sourcePath}`);
  }

  const targetPath = buildClipTargetPath(
    options.projectOutputDir,
    options.segmentIndex,
    options.segmentId,
    '.mp4',
  );

  if (path.resolve(options.sourcePath) === path.resolve(targetPath)) {
    return {
      targetPath,
      sizeBytes: check.sizeBytes,
      format: check.format,
      strategyUsed: 'already_in_place',
    };
  }

  if (options.overwrite === false) {
    try {
      const existing = await stat(targetPath);
      if (existing.isFile() && existing.size > minSizeBytes) {
        throw new Error(`Destination clip already exists and overwrite is disabled: ${targetPath}`);
      }
    } catch (err) {
      if (getErrnoCode(err) !== 'ENOENT') {
        throw err;
      }
    }
  }

  if (options.preservePrevious) await archiveClip(targetPath, 'previous');
  const strategyUsed = await moveFileAtomically(options.sourcePath, targetPath, {
    keepSource: options.keepSource,
    forceCopyThenRename: options.forceCopyThenRename,
  });

  return {
    targetPath,
    sizeBytes: check.sizeBytes,
    format: check.format,
    strategyUsed,
  };
}

/**
 * Safely remove a temporary directory (and all files inside it) without ever throwing.
 * Refuses to delete empty paths or filesystem root directories.
 */
export async function cleanupTempDir(dirPath: string): Promise<CleanupTempDirResult> {
  if (typeof dirPath !== 'string' || dirPath.trim().length === 0) {
    return { removed: false, error: 'Empty temp directory path' };
  }
  const resolved = path.resolve(dirPath.trim());
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) {
    return { removed: false, error: 'Refusing to delete filesystem root directory' };
  }

  try {
    await rm(resolved, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
    return { removed: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { removed: false, error: message };
  }
}
