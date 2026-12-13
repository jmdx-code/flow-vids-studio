import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getLanguagePack } from '../domain/language-packs/registry.js';
import {
  cleanAndSplitTextWithPreset,
  preserveLockedCues,
  recomputeCueQaWithPreset,
  resolveSubtitlePreset,
} from '../domain/subtitle-presets.js';
import { unalignedTailRatio } from '../infrastructure/media/speech-completeness-qa.js';
import type { AudioStreamServer } from '../infrastructure/media/audio-stream-server.js';
import type { ComponentManager } from '../infrastructure/media/component-manager.js';
import type { PersistenceClient } from '../infrastructure/persistence/persistence-client.js';
import {
  alignAudioAndScript,
  disposeCachedSessions,
  resolveModelPaths,
  type ClipAlignmentAnchor,
  type ModelPathSet,
} from '../infrastructure/subtitle/align-pipeline.js';
import {
  getPreviewWavPathForAudio,
  type AlignmentWorkerRequest,
  type AlignmentWorkerResponse,
  type AlignWorkerRequest,
  type VadWorkerRequest,
} from '../infrastructure/subtitle/alignment-worker.js';
import {
  computeWaveformPeaks,
  extractAudioTo16kMonoFloat32,
  probeMediaDurationMs,
  writePreviewWav16k,
} from '../infrastructure/subtitle/ffmpeg-audio.js';
import {
  loadSileroVad,
  runSileroVad,
  type SileroVadSession,
  type SpeechIsland,
} from '../infrastructure/subtitle/silero-vad.js';
import type {
  HandoffSubtitleResponse,
  InspectedMediaFile,
  SubtitleAlignRowRequest,
  SubtitleAlignRowResponse,
  SubtitleExportBatchSrtRequest,
  SubtitleExportSrtRequest,
  SubtitleRunBatchRequest,
  SubtitleRunBatchResponse,
} from '../shared/api-contract.js';
import { sortByNaturalFilename } from '../shared/natural-sort.js';
import { parseSrt, serializeSrt } from '../shared/srt.js';
import {
  DEFAULT_STUDIO_SETTINGS,
  SubtitleBatchRowSchema,
  type AlignmentSettings,
  type ExecutionProvider,
  type ExportSettings,
  type PronunciationEntry,
  type StudioSettings,
  type SubtitleBatchRow,
  type SubtitleCue,
  type SubtitleProgressEvent,
  type SubtitleProgressStage,
  type VideoProject,
  type WaveformPeaksPayload,
} from '../shared/types.js';
import { ServiceHttpError } from './project-service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const SUPPORTED_MEDIA_EXTENSIONS = new Set([
  '.wav',
  '.mp3',
  '.m4a',
  '.aac',
  '.ogg',
  '.opus',
  '.flac',
  '.wma',
  '.mp4',
  '.mov',
  '.mkv',
  '.webm',
  '.avi',
  '.ts',
  '.m4v',
]);

const SKIPPED_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  '$recycle.bin',
  'system volume information',
]);

export interface UtilityProcessLike {
  postMessage(message: unknown): void;
  kill(): boolean;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  once(event: 'exit', listener: (code: number) => void): unknown;
}

export type UtilityProcessForkFn = (
  modulePath: string,
  args?: string[],
  options?: { serviceName?: string },
) => UtilityProcessLike;

export interface SubtitleStudioServiceOptions {
  persistence: PersistenceClient;
  componentManager: ComponentManager;
  audioServer: AudioStreamServer;
  previewCacheDir: string;
  /** Optional Electron utilityProcess.fork override (auto-detected when running inside Electron). */
  utilityProcessFork?: UtilityProcessForkFn | null;
  /** Optional override for interactive Save dialog when export target cannot be inferred. */
  promptSaveSrtPath?: (defaultFileName: string) => Promise<string | null>;
  /** Optional default language getter (defaults to 'my'). */
  getDefaultLanguageId?: () => string;
  /** Optional live StudioSettings getter for resolving subtitle presets. */
  getSettings?: () => StudioSettings;
}

export interface ProjectAnchoredAlignInput {
  audioPath: string;
  scriptLines: string[];
  languageId?: string;
  settings: AlignmentSettings;
  pronunciationDict: PronunciationEntry[];
  clipAnchors: ClipAlignmentAnchor[];
  anchorToleranceMs?: number;
  onProgress?: (update: {
    stage: SubtitleProgressStage;
    progress: number;
    message?: string;
  }) => void;
}

export interface ProjectAnchoredAlignResult {
  cues: SubtitleCue[];
  durationMs: number;
  executionProvider: ExecutionProvider;
  fallbackReason: string | null;
}

export interface InspectSpeechSignalsOptions {
  autoUseMmsVerify?: boolean;
  clipDurationMs?: number;
  targetDurationSec?: number;
  alignmentSettings?: AlignmentSettings;
  pronunciationDict?: PronunciationEntry[];
  signal?: AbortSignal;
}

export interface SpeechSignalsInspectionResult {
  hasVad: boolean;
  vadSpeechMs: number | null;
  lastVadSpeechEndMs: number | null;
  vadIslands: SpeechIsland[];
  alignmentConfidence: number | null;
  unalignedTrailingRatio: number | null;
}

interface PendingWorkerRequest {
  resolve: (msg: AlignmentWorkerResponse) => void;
  reject: (err: Error) => void;
  onProgress?: (event: {
    stage: SubtitleProgressStage;
    progress: number;
    message?: string;
  }) => void;
}

export function isSupportedMediaFile(filePath: string): boolean {
  return SUPPORTED_MEDIA_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function isSafeLocalMediaPath(rawPath: string): boolean {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0') || /[\r\n]/.test(trimmed)) return false;
  if (/^(?:\\\\|\/\/)/.test(trimmed)) return false;
  const pathWithoutDrive = /^[a-zA-Z]:/.test(trimmed) ? trimmed.slice(2) : trimmed;
  if (pathWithoutDrive.includes(':')) return false;
  return isSupportedMediaFile(trimmed);
}

export async function scanMediaFilesRecursive(rootDir: string): Promise<string[]> {
  const found: string[] = [];
  const stack: string[] = [path.resolve(rootDir)];

  while (stack.length > 0) {
    const currentDir = stack.pop();
    if (!currentDir) continue;

    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_SCAN_DIRS.has(entry.name.toLowerCase())) {
          stack.push(fullPath);
        }
      } else if (entry.isFile() && isSupportedMediaFile(fullPath)) {
        found.push(fullPath);
      }
    }
  }

  return sortByNaturalFilename(found, (filePath) => path.relative(rootDir, filePath));
}

async function mapWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  limit: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));

  const runWorker = async (): Promise<void> => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      const item = items[idx];
      if (item === undefined) continue;
      results[idx] = await mapper(item, idx);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

function sanitizeFileStem(raw: string, fallback: string): string {
  const base = path.basename(raw.replace(/[\0<>:"|?*]/g, '_'));
  const ext = path.extname(base);
  const stem = (ext ? base.slice(0, -ext.length) : base)
    .replace(/[\\/]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return stem.length > 0 && stem !== '.' && stem !== '..' ? stem : fallback;
}

function isPathInsideDir(targetPath: string, baseDir: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function resolveSrtOutputPath(
  audioPath: string | null,
  audioName: string,
  rowId: string,
  exportSettings: ExportSettings,
): string | null {
  const safeRowId = rowId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'row';
  const rawName = audioPath ? path.basename(audioPath) : audioName;
  const baseName = sanitizeFileStem(rawName, `subtitle-${safeRowId}`);

  if (exportSettings.outputMode === 'folder' && exportSettings.outputDir.trim().length > 0) {
    const outDir = path.resolve(exportSettings.outputDir.trim());
    const candidate = path.join(outDir, `${baseName}.srt`);
    if (!isPathInsideDir(candidate, outDir)) {
      throw new Error('Invalid SRT output path outside target directory');
    }
    return candidate;
  }

  if (audioPath && audioPath.trim().length > 0) {
    const audioDir = path.dirname(path.resolve(audioPath));
    const candidate = path.join(audioDir, `${baseName}.srt`);
    if (!isPathInsideDir(candidate, audioDir)) {
      throw new Error('Invalid SRT output path outside audio directory');
    }
    return candidate;
  }

  if (exportSettings.outputDir.trim().length > 0) {
    const outDir = path.resolve(exportSettings.outputDir.trim());
    const candidate = path.join(outDir, `${baseName}.srt`);
    if (!isPathInsideDir(candidate, outDir)) {
      throw new Error('Invalid SRT output path outside target directory');
    }
    return candidate;
  }

  return null;
}

export async function writeSrtFileAtomic(
  outputPath: string,
  cues: ReadonlyArray<SubtitleCue>,
  exportSettings: ExportSettings,
  languageId?: string,
): Promise<string> {
  const resolved = path.resolve(outputPath);
  await fsp.mkdir(path.dirname(resolved), { recursive: true });
  const pack = getLanguagePack(languageId);
  const content = serializeSrt(cues, {
    utf8Bom: exportSettings.utf8Bom,
    autoWrapLines: exportSettings.autoWrapLines,
    maxLineSyllables: exportSettings.maxLineSyllables,
    wrapLine: (text, maxUnits) => pack.wrapLineForSrt(text, maxUnits),
  });
  const tmpPath = `${resolved}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmpPath, content, 'utf8');
    await fsp.rename(tmpPath, resolved);
    return resolved;
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function writeFloat32AsWav16k(
  samples: Float32Array,
  outWavPath: string,
): Promise<string> {
  await fsp.mkdir(path.dirname(outWavPath), { recursive: true });
  const dataBytes = samples.length * 2;
  const buf = Buffer.allocUnsafe(44 + dataBytes);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i] ?? 0;
    const clamped = Math.max(-32768, Math.min(32767, Math.round(sample * 32768)));
    buf.writeInt16LE(clamped, 44 + i * 2);
  }

  const tmpPath = `${outWavPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmpPath, buf);
    await fsp.rename(tmpPath, outWavPath);
    return outWavPath;
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

function resolveAlignmentWorkerPath(): string | null {
  const candidates = [
    path.resolve(__dirname, '../infrastructure/subtitle/alignment-worker.js'),
    path.resolve(__dirname, '../../dist/infrastructure/subtitle/alignment-worker.js'),
  ];

  for (const candidate of candidates) {
    const unpackedPosix = candidate.replace('/app.asar/', '/app.asar.unpacked/');
    const unpackedWin = unpackedPosix.replace('\\app.asar\\', '\\app.asar.unpacked\\');
    if (unpackedWin !== candidate && fs.existsSync(unpackedWin)) {
      return unpackedWin;
    }
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function resolveElectronUtilityProcessFork(): Promise<UtilityProcessForkFn | null> {
  if (typeof process.versions['electron'] !== 'string') {
    return null;
  }
  try {
    const moduleName = 'electron';
    const electronMod = (await import(moduleName)) as {
      utilityProcess?: { fork?: UtilityProcessForkFn };
    };
    if (electronMod.utilityProcess && typeof electronMod.utilityProcess.fork === 'function') {
      return electronMod.utilityProcess.fork.bind(electronMod.utilityProcess);
    }
  } catch {
    // Fall back to direct execution outside Electron main process.
  }
  return null;
}

export class IsolatedAlignmentRunner {
  private readonly explicitFork?: UtilityProcessForkFn | null;
  private worker: UtilityProcessLike | null = null;
  private readonly pending = new Map<string, PendingWorkerRequest>();
  private readonly activeFallbackControllers = new Map<string, { batchId?: string; controller: AbortController }>();
  private activeCount = 0;
  private disposed = false;

  public constructor(explicitFork?: UtilityProcessForkFn | null) {
    this.explicitFork = explicitFork;
  }

  public isBusy(): boolean {
    return this.activeCount > 0;
  }

  private async ensureUtilityWorker(): Promise<UtilityProcessLike | null> {
    if (this.disposed) return null;
    if (this.worker) return this.worker;

    const forkFn =
      this.explicitFork !== undefined
        ? this.explicitFork
        : await resolveElectronUtilityProcessFork();
    if (!forkFn) return null;

    const workerPath = resolveAlignmentWorkerPath();
    if (!workerPath) return null;

    // Isolate ONNX Runtime (DirectML / CoreML / CPU) inside Electron UtilityProcess
    // so DirectML.dll NEVER enters the main browser process.
    const worker = forkFn(workerPath, [], {
      serviceName: 'Flow-Vids Alignment Engine',
    });

    worker.on('message', (rawMsg: unknown) => {
      const msg = rawMsg as AlignmentWorkerResponse;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'disposed') return;

      const entry = this.pending.get(msg.requestId);
      if (!entry) return;

      if (msg.type === 'progress') {
        entry.onProgress?.({
          stage: msg.stage,
          progress: msg.progress,
          message: msg.message,
        });
        return;
      }

      this.pending.delete(msg.requestId);
      if (msg.type === 'error') {
        entry.reject(new Error(msg.error));
        return;
      }
      entry.resolve(msg);
    });

    worker.on('exit', (code: number) => {
      const err =
        code !== 0
          ? new Error(`Alignment utilityProcess exited with code ${code}`)
          : new Error('Alignment utilityProcess stopped');
      this.rejectAllPending(err);
      if (this.worker === worker) {
        this.worker = null;
      }
    });

    this.worker = worker;
    return worker;
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  private async requestAnalysis(
    worker: UtilityProcessLike,
    request: AlignWorkerRequest | VadWorkerRequest,
    signal?: AbortSignal,
    onProgress?: PendingWorkerRequest['onProgress'],
  ): Promise<AlignmentWorkerResponse> {
    const { requestId } = request;
    // Release this waiter even if the worker is stuck and never acknowledges cancellation.
    const onAbort = () => {
      const pending = this.pending.get(requestId);
      if (!pending) return;
      this.pending.delete(requestId);
      pending.resolve({ type: 'cancelled', requestId });
      try { worker.postMessage({ type: 'cancel', requestId }); } catch { /* worker exited */ }
    };
    try {
      return await new Promise<AlignmentWorkerResponse>((resolve, reject) => {
        this.pending.set(requestId, { resolve, reject, onProgress });
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) return onAbort();
        worker.postMessage(request);
      });
    } finally {
      this.pending.delete(requestId);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  public async runAlign(
    payload: Omit<AlignWorkerRequest, 'type' | 'requestId'>,
    onProgress?: PendingWorkerRequest['onProgress'],
    signal?: AbortSignal,
  ): Promise<
    | { cancelled: true }
    | {
        cancelled: false;
        cues: SubtitleCue[];
        durationMs: number;
        peaks: number[];
        vadIslands: SpeechIsland[];
        previewWavPath: string | null;
        elapsedMs: number;
        executionProvider: ExecutionProvider;
        fallbackReason: string | null;
      }
  > {
    const requestId = crypto.randomUUID();
    this.activeCount += 1;

    try {
      const worker = await this.ensureUtilityWorker();
      if (signal?.aborted) return { cancelled: true };
      if (worker) {
        const response = await this.requestAnalysis(worker, {
          type: 'align', requestId, ...payload,
        }, signal, onProgress);

        if (response.type === 'cancelled') {
          return { cancelled: true };
        }
        if (response.type !== 'result') {
          throw new Error(`Unexpected alignment worker response: ${response.type}`);
        }
        return {
          cancelled: false,
          cues: response.cues,
          durationMs: response.durationMs,
          peaks: response.peaks,
          vadIslands: response.vadIslands,
          previewWavPath: response.previewWavPath,
          elapsedMs: response.elapsedMs,
          executionProvider: response.executionProvider,
          fallbackReason: response.fallbackReason,
        };
      }

      // Direct fallback ONLY when Electron utilityProcess is unavailable (e.g. bare Node tests).
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.activeFallbackControllers.set(requestId, {
        batchId: payload.batchId,
        controller,
      });
      try {
        const languagePack = getLanguagePack(payload.languageId);
        const result = await alignAudioAndScript({
          audioPath: payload.audioPath,
          scriptLines: payload.scriptLines,
          languagePack,
          settings: payload.settings,
          pronunciationDict: payload.pronunciationDict,
          modelsDir: payload.modelsDir,
          modelPaths: payload.modelPaths,
          ffmpegPath: payload.ffmpegPath,
          clipAnchors: payload.clipAnchors,
          anchorToleranceMs: payload.anchorToleranceMs,
          peaksPerSecond: payload.peaksPerSecond,
          starFrequency: payload.starFrequency,
          signal: controller.signal,
          onProgress,
        });

        let previewWavPath: string | null = null;
        if (payload.previewCacheDir && payload.previewCacheDir.trim().length > 0) {
          const target = getPreviewWavPathForAudio(payload.previewCacheDir, payload.audioPath);
          try {
            if (!fs.existsSync(target)) {
              await writePreviewWav16k(
                payload.audioPath,
                target,
                payload.ffmpegPath,
                controller.signal,
              );
            }
            previewWavPath = target;
          } catch {
            previewWavPath = null;
          }
        }

        return {
          cancelled: false,
          cues: result.cues,
          durationMs: result.durationMs,
          peaks: result.peaks,
          vadIslands: result.vadIslands,
          previewWavPath,
          elapsedMs: result.elapsedMs,
          executionProvider: result.executionProvider,
          fallbackReason: result.fallbackReason,
        };
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          return { cancelled: true };
        }
        throw err;
      } finally {
        signal?.removeEventListener('abort', onAbort);
        this.activeFallbackControllers.delete(requestId);
      }
    } finally {
      this.activeCount = Math.max(0, this.activeCount - 1);
    }
  }

  public async runVad(
    audioPath: string,
    options: {
      modelsDir?: string;
      sileroVadPath?: string;
      ffmpegPath?: string;
      reservedCpuCores?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ cancelled: true } | { cancelled: false; vadIslands: SpeechIsland[] }> {
    const requestId = crypto.randomUUID();
    this.activeCount += 1;

    try {
      if (options.signal?.aborted) {
        return { cancelled: true };
      }

      const worker = await this.ensureUtilityWorker();
      if (options.signal?.aborted) return { cancelled: true };
      if (worker) {
        const response = await this.requestAnalysis(worker, {
          type: 'vad', requestId, audioPath,
          modelsDir: options.modelsDir, sileroVadPath: options.sileroVadPath,
          ffmpegPath: options.ffmpegPath, reservedCpuCores: options.reservedCpuCores,
        }, options.signal);
        if (response.type === 'cancelled') return { cancelled: true };
        if (response.type !== 'vadResult') {
          throw new Error(`Unexpected VAD worker response: ${response.type}`);
        }
        return { cancelled: false, vadIslands: response.vadIslands };
      }

      // Direct fallback ONLY when Electron utilityProcess is unavailable (e.g. bare Node tests).
      const resolvedVadPath =
        options.sileroVadPath ??
        resolveModelPaths({ modelsDir: options.modelsDir }).sileroVadPath;
      if (!resolvedVadPath || !fs.existsSync(resolvedVadPath)) {
        return { cancelled: false, vadIslands: [] };
      }

      const controller = new AbortController();
      const onExternalAbort = () => controller.abort();
      options.signal?.addEventListener('abort', onExternalAbort, { once: true });
      this.activeFallbackControllers.set(requestId, { controller });
      try {
        const decoded = await extractAudioTo16kMonoFloat32(
          audioPath,
          options.ffmpegPath,
          controller.signal,
        );
        const reserved = Math.max(0, Math.floor(options.reservedCpuCores ?? 0));
        const vad = await runSileroVad(decoded.samples, resolvedVadPath, {
          intraOpNumThreads: Math.max(1, 2 - Math.min(1, reserved)),
          signal: controller.signal,
        });
        return {
          cancelled: false,
          vadIslands: vad.speechIslands,
        };
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          return { cancelled: true };
        }
        throw err;
      } finally {
        options.signal?.removeEventListener('abort', onExternalAbort);
        this.activeFallbackControllers.delete(requestId);
      }
    } finally {
      this.activeCount = Math.max(0, this.activeCount - 1);
    }
  }

  public cancel(batchId?: string): void {
    if (this.worker) {
      const req: AlignmentWorkerRequest = {
        type: 'cancel',
        ...(batchId ? { batchId } : {}),
      };
      try {
        this.worker.postMessage(req);
      } catch {
        // Ignore if worker already terminated.
      }
    }

    for (const entry of this.activeFallbackControllers.values()) {
      if (!batchId || entry.batchId === batchId) {
        entry.controller.abort();
      }
    }
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    for (const entry of this.activeFallbackControllers.values()) {
      entry.controller.abort();
    }
    this.activeFallbackControllers.clear();

    const worker = this.worker;
    this.worker = null;
    this.rejectAllPending(new Error('SubtitleStudioService disposing'));

    if (!worker) {
      await disposeCachedSessions().catch(() => undefined);
      return;
    }

    try {
      const req: AlignmentWorkerRequest = { type: 'dispose', exitProcess: true };
      worker.postMessage(req);
    } catch {
      // Ignore if worker already closed.
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let forceResolveTimer: ReturnType<typeof setTimeout> | undefined;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (killTimer) clearTimeout(killTimer);
        if (forceResolveTimer) clearTimeout(forceResolveTimer);
        resolve();
      };

      killTimer = setTimeout(() => {
        try {
          worker.kill();
        } catch {
          // Ignore kill error.
        }
        forceResolveTimer = setTimeout(finish, 300);
        forceResolveTimer.unref?.();
      }, 900);
      killTimer.unref?.();

      worker.once('exit', finish);
    });
  }
}

/**
 * Manages Page 2 independent Batch Subtitle Workbench rows, waveform/preview audio,
 * SRT export, Page 1 -> Page 2 handoff, and isolated ONNX alignment execution.
 */
export class SubtitleStudioService {
  private readonly persistence: PersistenceClient;
  private readonly componentManager: ComponentManager;
  private readonly audioServer: AudioStreamServer;
  private readonly previewCacheDir: string;
  private readonly promptSaveSrtPath?: (defaultFileName: string) => Promise<string | null>;
  private readonly getDefaultLanguageId?: () => string;
  private readonly getSettings?: () => StudioSettings;
  private readonly runner: IsolatedAlignmentRunner;

  private readonly activeBatches = new Set<string>();
  private readonly cancelledBatches = new Set<string>();
  private cachedVadSession: { modelPath: string; sessionPromise: Promise<SileroVadSession> } | null = null;
  private lastExecutionProvider: ExecutionProvider | undefined;
  private lastExecutionFallbackReason: string | null = null;

  public constructor(options: SubtitleStudioServiceOptions) {
    this.persistence = options.persistence;
    this.componentManager = options.componentManager;
    this.audioServer = options.audioServer;
    this.previewCacheDir = path.resolve(options.previewCacheDir);
    this.promptSaveSrtPath = options.promptSaveSrtPath;
    this.getDefaultLanguageId = options.getDefaultLanguageId;
    this.getSettings = options.getSettings;
    this.runner = new IsolatedAlignmentRunner(options.utilityProcessFork);
  }

  private async resolveStudioSettings(): Promise<StudioSettings> {
    if (this.getSettings) {
      return this.getSettings();
    }
    return this.persistence.getSettings().catch(() => DEFAULT_STUDIO_SETTINGS);
  }

  public getLastExecutionProviderInfo(): {
    activeExecutionProvider?: ExecutionProvider;
    executionFallbackReason: string | null;
  } {
    return {
      activeExecutionProvider: this.lastExecutionProvider,
      executionFallbackReason: this.lastExecutionFallbackReason,
    };
  }

  public clearExecutionProviderCache(): void {
    this.lastExecutionProvider = undefined;
    this.lastExecutionFallbackReason = null;
  }

  public async listRows(): Promise<SubtitleBatchRow[]> {
    const rows = await this.persistence.listSubtitleRows();
    if (this.activeBatches.size > 0) {
      return rows;
    }
    let dirty = false;
    const sanitized = rows.map((row) => {
      if (row.status === 'queued' || row.status === 'processing') {
        dirty = true;
        return {
          ...row,
          status: (row.cues.length > 0 ? 'done' : 'ready') as SubtitleBatchRow['status'],
          progress: row.cues.length > 0 ? 100 : 0,
        };
      }
      return row;
    });
    if (dirty) {
      await this.persistence.replaceSubtitleRows(sanitized).catch(() => undefined);
    }
    return sanitized;
  }

  public async replaceRows(rawRows: SubtitleBatchRow[]): Promise<SubtitleBatchRow[]> {
    const parsed = SubtitleBatchRowSchema.array().safeParse(rawRows);
    if (!parsed.success) {
      throw new ServiceHttpError(
        400,
        'INVALID_SUBTITLE_ROWS',
        parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      );
    }

    const normalized = parsed.data.map((row, idx) => ({
      ...row,
      order: idx,
    }));

    for (const row of normalized) {
      if (row.audioPath && row.audioPath.trim().length > 0) {
        if (!isSafeLocalMediaPath(row.audioPath)) {
          throw new ServiceHttpError(
            400,
            'INVALID_AUDIO_PATH',
            `Unsupported or unsafe media file path in subtitle row "${row.id}"`,
          );
        }
        this.audioServer.registerAudio(row.audioPath);
      }
    }

    await this.persistence.replaceSubtitleRows(normalized);
    return normalized;
  }

  public async handoffFromProject(
    project: VideoProject,
    settingsOverride?: StudioSettings,
  ): Promise<HandoffSubtitleResponse> {
    if (!project.finalVideoPath || project.finalVideoPath.trim().length === 0) {
      throw new ServiceHttpError(
        400,
        'FINAL_VIDEO_REQUIRED',
        '项目尚未生成合并成片，无法送入批量对字幕工作台',
      );
    }

    const studioSettings = settingsOverride ?? (await this.resolveStudioSettings());
    const preset = resolveSubtitlePreset(
      studioSettings,
      project.subtitlePresetId,
      project.languageId,
    );
    const existingRows = await this.listRows();
    const resolvedPaths = await this.componentManager.resolvePaths();

    let durationMs = project.finalVideoDurationMs;
    if (durationMs === null) {
      try {
        durationMs = await probeMediaDurationMs(
          project.finalVideoPath,
          resolvedPaths.ffprobePath ?? undefined,
          { ffmpegPath: resolvedPaths.ffmpegPath ?? undefined },
        );
      } catch {
        durationMs = null;
      }
    }

    const anchors =
      Array.isArray(project.concatAnchors) && project.concatAnchors.length > 0
        ? project.concatAnchors
        : null;
    let selectedSegments = project.segments;
    if (anchors) {
      const segById = new Map(project.segments.map((s) => [s.id, s]));
      const seen = new Set<string>();
      const orderedAnchored: typeof project.segments = [];
      for (const anchor of anchors) {
        if (seen.has(anchor.segmentId)) continue;
        seen.add(anchor.segmentId);
        const seg = segById.get(anchor.segmentId);
        if (seg) {
          orderedAnchored.push(seg);
        }
      }
      if (orderedAnchored.length > 0) {
        selectedSegments = orderedAnchored;
      }
    }
    const segmentLines = selectedSegments
      .map((s) => s.segmentText.trim())
      .filter((s) => s.length > 0);
    const isPartialAnchorSubset =
      anchors !== null &&
      selectedSegments.length > 0 &&
      selectedSegments.length < project.segments.length;
    const effectiveRawScript =
      isPartialAnchorSubset && segmentLines.length > 0
        ? segmentLines.join('\n')
        : project.rawScript;
    const scriptLines =
      !isPartialAnchorSubset &&
      project.subtitleScriptLines &&
      project.subtitleScriptLines.length > 0
        ? project.subtitleScriptLines
        : segmentLines.length > 0
          ? segmentLines
          : cleanAndSplitTextWithPreset(effectiveRawScript, preset).lines;

    let preloadedCues: SubtitleCue[] =
      project.subtitleCues && project.subtitleCues.length > 0
        ? structuredClone(project.subtitleCues)
        : [];
    let outputPath: string | null =
      preloadedCues.length > 0 ? (project.finalSrtPath ?? null) : null;
    if (preloadedCues.length === 0 && project.finalSrtPath && fs.existsSync(project.finalSrtPath)) {
      try {
        const rawSrt = await fsp.readFile(project.finalSrtPath, 'utf8');
        const parsed = parseSrt(rawSrt);
        if (parsed.length > 0) {
          preloadedCues = parsed.map((c, idx) => ({
            id: `cue_${crypto.randomUUID().slice(0, 10)}`,
            index: idx + 1,
            startMs: c.startMs,
            endMs: c.endMs,
            text: c.text,
          }));
          outputPath = project.finalSrtPath;
        }
      } catch {
        preloadedCues = [];
      }
    }

    const normalizedTargetVideo = path.resolve(project.finalVideoPath).toLowerCase();
    const existingMatch = existingRows.find(
      (r) =>
        (r.sourceProjectId && r.sourceProjectId === project.id) ||
        (r.audioPath && path.resolve(r.audioPath).toLowerCase() === normalizedTargetVideo),
    );

    const existingRowLocked = Boolean(existingMatch?.locked);
    const projectLocked = Boolean(project.subtitleLocked);
    // When existingMatch is locked on Page 2, never overwrite Page 2 cues/outputPath/status.
    // When existingMatch is unlocked and project.subtitleLocked is true, prefer Page 1's locked cues & scriptLines.
    const lockedMatch = existingMatch && existingRowLocked ? existingMatch : null;
    const rowCues = lockedMatch
      ? structuredClone(lockedMatch.cues)
      : preloadedCues;
    const rowOutputPath = lockedMatch
      ? (lockedMatch.outputPath ?? null)
      : outputPath;
    const rowStatus = lockedMatch
      ? lockedMatch.status
      : preloadedCues.length > 0
        ? 'done'
        : scriptLines.length > 0
          ? 'ready'
          : 'idle';
    const rowProgress = lockedMatch
      ? lockedMatch.progress
      : preloadedCues.length > 0
        ? 100
        : 0;
    const rowStage = lockedMatch
      ? lockedMatch.stage
      : preloadedCues.length > 0
        ? 'done'
        : undefined;
    const rowLocked = existingRowLocked || projectLocked;

    const row: SubtitleBatchRow = {
      id: existingMatch ? existingMatch.id : `sub_${crypto.randomUUID().slice(0, 12)}`,
      order: existingMatch ? existingMatch.order : existingRows.length,
      audioPath: project.finalVideoPath,
      audioName: path.basename(project.finalVideoPath),
      sourceProjectId: project.id,
      sourceProjectLabel: `来自视频制片 #${project.orderIndex + 1}`,
      durationMs,
      scriptLines: lockedMatch ? [...lockedMatch.scriptLines] : scriptLines,
      rawScript: lockedMatch ? lockedMatch.rawScript : effectiveRawScript,
      cues: rowCues,
      status: rowStatus,
      locked: rowLocked,
      progress: rowProgress,
      stage: rowStage,
      error: lockedMatch ? (lockedMatch.error ?? null) : null,
      outputPath: rowOutputPath,
      subtitlePresetId: lockedMatch
        ? (lockedMatch.subtitlePresetId ?? preset.id)
        : (project.subtitlePresetId ?? preset.id),
      languageId: lockedMatch
        ? (lockedMatch.languageId ?? preset.languageId)
        : project.languageId,
      updatedAt: Date.now(),
    };

    this.audioServer.registerAudio(project.finalVideoPath);
    await this.persistence.upsertSubtitleRow(row);
    const subtitleRows = await this.listRows();

    return { row, subtitleRows };
  }

  public async inspectMediaPaths(rawPaths: string[]): Promise<InspectedMediaFile[]> {
    if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
      return [];
    }

    const unique = new Map<string, string>();
    for (const rawPath of rawPaths) {
      if (typeof rawPath !== 'string' || rawPath.trim().length === 0) continue;
      const resolved = path.resolve(rawPath);
      try {
        const stat = await fsp.stat(resolved);
        if (stat.isDirectory()) {
          const scanned = await scanMediaFilesRecursive(resolved);
          for (const file of scanned) {
            const abs = path.resolve(file);
            unique.set(abs, abs);
          }
        } else if (stat.isFile() && isSupportedMediaFile(resolved)) {
          unique.set(resolved, resolved);
        }
      } catch {
        // Ignore non-existent or inaccessible paths.
      }
    }

    const sortedFiles = sortByNaturalFilename([...unique.values()], (p) => path.basename(p));
    const resolvedBins = await this.componentManager.resolvePaths();

    return mapWithConcurrency(sortedFiles, 4, async (filePath) => {
      this.audioServer.registerAudio(filePath);
      let durationMs: number | null = null;
      try {
        durationMs = await probeMediaDurationMs(
          filePath,
          resolvedBins.ffprobePath ?? undefined,
          { ffmpegPath: resolvedBins.ffmpegPath ?? undefined },
        );
      } catch {
        durationMs = null;
      }
      return {
        path: filePath,
        name: path.basename(filePath),
        durationMs,
      };
    });
  }

  public async extractPeaks(payload: {
    rowId: string;
    audioPath: string;
    peaksPerSecond?: number;
  }): Promise<WaveformPeaksPayload> {
    return this.extractWaveformPeaks(payload);
  }

  private async detectVadIslandsBestEffort(
    samples: Float32Array,
    sileroVadPath: string | null,
  ): Promise<SpeechIsland[] | undefined> {
    if (!sileroVadPath || !fs.existsSync(sileroVadPath)) {
      return undefined;
    }
    try {
      if (!this.cachedVadSession || this.cachedVadSession.modelPath !== sileroVadPath) {
        if (this.cachedVadSession) {
          const prev = this.cachedVadSession;
          this.cachedVadSession = null;
          void prev.sessionPromise.then((s) => s.session.release().catch(() => undefined)).catch(() => undefined);
        }
        this.cachedVadSession = {
          modelPath: sileroVadPath,
          sessionPromise: loadSileroVad(sileroVadPath, { intraOpNumThreads: 1 }),
        };
      }
      const vadSession = await this.cachedVadSession.sessionPromise;
      const vadResult = await runSileroVad(samples, vadSession);
      return vadResult.speechIslands;
    } catch {
      if (this.cachedVadSession?.modelPath === sileroVadPath) {
        this.cachedVadSession = null;
      }
      return undefined;
    }
  }

  public async extractWaveformPeaks(payload: {
    rowId: string;
    audioPath: string;
    peaksPerSecond?: number;
  }): Promise<WaveformPeaksPayload> {
    if (!payload || !isSafeLocalMediaPath(payload.audioPath)) {
      throw new ServiceHttpError(400, 'INVALID_MEDIA_PATH', 'Unsupported or invalid media file path');
    }

    const resolvedBins = await this.componentManager.resolvePaths();
    const peaksPerSecond = Math.max(1, payload.peaksPerSecond ?? 100);
    const decoded = await extractAudioTo16kMonoFloat32(
      payload.audioPath,
      resolvedBins.ffmpegPath ?? undefined,
    );
    const peaks = computeWaveformPeaks(decoded.samples, peaksPerSecond);
    const vadIslands = await this.detectVadIslandsBestEffort(
      decoded.samples,
      resolvedBins.sileroVadPath ?? null,
    );

    const previewWavPath = getPreviewWavPathForAudio(this.previewCacheDir, payload.audioPath);
    try {
      if (!fs.existsSync(previewWavPath)) {
        await writeFloat32AsWav16k(decoded.samples, previewWavPath);
      }
      this.audioServer.registerAudio(payload.audioPath, previewWavPath);
    } catch {
      this.audioServer.registerAudio(payload.audioPath);
    }

    return {
      rowId: payload.rowId,
      durationMs: decoded.durationMs,
      peaksPerSecond,
      peaks,
      ...(vadIslands ? { vadIslands } : {}),
    };
  }

  private async resolveModelPathsForAlignment(): Promise<{
    modelsDir: string;
    modelPaths: Partial<ModelPathSet>;
    ffmpegPath?: string;
  }> {
    const resolved = await this.componentManager.resolvePaths();
    if (!resolved.mmsModelPath || !resolved.mmsVocabPath || !resolved.sileroVadPath) {
      throw new ServiceHttpError(
        400,
        'OFFLINE_MODELS_NOT_READY',
        '离线字幕对齐模型（MMS-FA / Silero VAD）未就绪，请先在组件中心下载或导入模型',
      );
    }
    return {
      modelsDir: resolved.modelsDir,
      modelPaths: {
        modelsDir: resolved.modelsDir,
        mmsModelPath: resolved.mmsModelPath,
        mmsVocabPath: resolved.mmsVocabPath,
        sileroVadPath: resolved.sileroVadPath,
      },
      ffmpegPath: resolved.ffmpegPath ?? undefined,
    };
  }

  public async alignWithAnchors(
    input: ProjectAnchoredAlignInput,
  ): Promise<ProjectAnchoredAlignResult> {
    const { modelsDir, modelPaths, ffmpegPath } = await this.resolveModelPathsForAlignment();
    const languageId = input.languageId ?? this.getDefaultLanguageId?.() ?? 'my';

    // Allow longer films proportionally more time without leaving short projects waiting forever.
    const duration = input.clipAnchors.reduce((end, anchor) => Math.max(end, anchor.endMs), 0);
    const deadline = AbortSignal.timeout(Math.min(3_600_000, Math.max(120_000, Math.ceil(duration * 3))));
    const res = await this.runner.runAlign(
      {
        audioPath: input.audioPath,
        scriptLines: input.scriptLines,
        languageId,
        settings: input.settings,
        pronunciationDict: input.pronunciationDict,
        modelsDir,
        modelPaths,
        ffmpegPath,
        previewCacheDir: this.previewCacheDir,
        clipAnchors: input.clipAnchors,
        anchorToleranceMs: input.anchorToleranceMs,
      },
      input.onProgress,
      deadline,
    );

    if (res.cancelled) {
      throw new Error(deadline.aborted
        ? '字幕对齐超时，已结束本次等待，可单独重新对齐字幕'
        : 'Alignment cancelled');
    }

    if (res.previewWavPath) {
      this.audioServer.registerAudio(input.audioPath, res.previewWavPath);
    }
    this.lastExecutionProvider = res.executionProvider;
    this.lastExecutionFallbackReason = res.fallbackReason;

    return {
      cues: res.cues,
      durationMs: res.durationMs,
      executionProvider: res.executionProvider,
      fallbackReason: res.fallbackReason,
    };
  }

  public async inspectSpeechSignals(
    audioPath: string,
    scriptText: string,
    languageId = 'my',
    options: InspectSpeechSignalsOptions = {},
  ): Promise<SpeechSignalsInspectionResult> {
    const empty: SpeechSignalsInspectionResult = {
      hasVad: false,
      vadSpeechMs: null,
      lastVadSpeechEndMs: null,
      vadIslands: [],
      alignmentConfidence: null,
      unalignedTrailingRatio: null,
    };

    if (!audioPath || !fs.existsSync(audioPath)) {
      return empty;
    }

    const studioSettings = await this.resolveStudioSettings();
    const resolved = await this.componentManager.resolvePaths();
    const hasSilero = Boolean(resolved.sileroVadPath && fs.existsSync(resolved.sileroVadPath));
    const hasMms = Boolean(
      resolved.mmsModelPath &&
        fs.existsSync(resolved.mmsModelPath) &&
        resolved.mmsVocabPath &&
        fs.existsSync(resolved.mmsVocabPath),
    );

    let hasVad = false;
    let vadIslands: SpeechIsland[] = [];
    let vadSpeechMs: number | null = null;
    let lastVadSpeechEndMs: number | null = null;

    if (hasSilero && resolved.sileroVadPath) {
      try {
        const vadRes = await this.runner.runVad(audioPath, {
          modelsDir: resolved.modelsDir,
          sileroVadPath: resolved.sileroVadPath,
          ffmpegPath: resolved.ffmpegPath ?? undefined,
          reservedCpuCores: studioSettings.alignment.reservedCpuCores,
          signal: options.signal,
        });
        if (!vadRes.cancelled) {
          hasVad = true;
          vadIslands = vadRes.vadIslands;
          vadSpeechMs = Math.round(
            vadIslands.reduce((sum, isl) => sum + Math.max(0, isl.endMs - isl.startMs), 0),
          );
          lastVadSpeechEndMs =
            vadIslands.length > 0
              ? Math.max(...vadIslands.map((isl) => Math.round(isl.endMs)))
              : null;
        }
      } catch {
        hasVad = false;
        vadIslands = [];
        vadSpeechMs = null;
        lastVadSpeechEndMs = null;
      }
    }

    const normLang = String(languageId ?? 'my').trim().toLowerCase();
    const isMy =
      !normLang || normLang === 'my' || normLang.startsWith('my-') || normLang.startsWith('my_');
    const autoUseMmsVerify =
      options.autoUseMmsVerify ?? studioSettings.speechQa?.autoUseMmsVerify ?? true;
    const trimmedScript = String(scriptText ?? '').trim();

    let alignmentConfidence: number | null = null;
    let unalignedTrailingRatio: number | null = null;

    if (!options.signal?.aborted && autoUseMmsVerify && isMy && hasMms && hasSilero && trimmedScript.length > 0) {
      try {
        const preset = resolveSubtitlePreset(studioSettings, undefined, 'my');
        const cleaned = cleanAndSplitTextWithPreset(trimmedScript, preset).lines;
        const scriptLines = cleaned.length > 0 ? cleaned : [trimmedScript];
        const alignRes = await this.runner.runAlign({
          audioPath,
          scriptLines,
          languageId: 'my',
          settings: options.alignmentSettings ?? studioSettings.alignment,
          pronunciationDict: options.pronunciationDict ?? preset.pronunciationDict,
          modelsDir: resolved.modelsDir,
          modelPaths: {
            modelsDir: resolved.modelsDir,
            mmsModelPath: resolved.mmsModelPath!,
            mmsVocabPath: resolved.mmsVocabPath!,
            sileroVadPath: resolved.sileroVadPath!,
          },
          ffmpegPath: resolved.ffmpegPath ?? undefined,
        }, undefined, options.signal);

        if (!alignRes.cancelled) {
          if (!hasVad) {
            hasVad = true;
            vadIslands = alignRes.vadIslands;
            vadSpeechMs = Math.round(
              vadIslands.reduce((sum, isl) => sum + Math.max(0, isl.endMs - isl.startMs), 0),
            );
            lastVadSpeechEndMs =
              vadIslands.length > 0
                ? Math.max(...vadIslands.map((isl) => Math.round(isl.endMs)))
                : null;
          }

          const cues = alignRes.cues;
          const confidences = cues
            .map((c) => c.confidence)
            .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
          if (confidences.length > 0) {
            alignmentConfidence = Number(
              (confidences.reduce((sum, v) => sum + v, 0) / confidences.length).toFixed(4),
            );
          }

          unalignedTrailingRatio = unalignedTailRatio(cues);
        }
      } catch {
        // Gracefully fall back to VAD / envelope signals if MMS alignment fails.
      }
    }

    return {
      hasVad,
      vadSpeechMs,
      lastVadSpeechEndMs,
      vadIslands,
      alignmentConfidence,
      unalignedTrailingRatio,
    };
  }

  private async alignSingleRowInternal(params: {
    batchId: string;
    row: SubtitleBatchRow;
    languageId: string;
    settings: AlignmentSettings;
    pronunciationDict: PronunciationEntry[];
    exportSettings?: ExportSettings;
    onProgress?: (event: SubtitleProgressEvent) => void;
  }): Promise<{
    cancelled: boolean;
    cues: SubtitleCue[];
    outputPath: string | null;
    durationMs: number;
    elapsedMs: number;
    executionProvider?: ExecutionProvider;
  }> {
    const { batchId, row, languageId, settings, pronunciationDict, exportSettings, onProgress } =
      params;

    if (row.locked) {
      throw new ServiceHttpError(
        409,
        'SUBTITLE_ROW_LOCKED',
        `字幕行「${row.audioName}」已锁定，请先解锁后再重新对齐`,
      );
    }

    if (!row.audioPath || row.audioPath.trim().length === 0) {
      throw new Error(`Row "${row.audioName}" has no audio file path`);
    }

    const studioSettings = await this.resolveStudioSettings();
    const preset = resolveSubtitlePreset(
      studioSettings,
      row.subtitlePresetId,
      row.languageId ?? languageId,
    );
    const effectiveLanguageId = row.languageId ?? preset.languageId ?? languageId;

    const cleanLines =
      row.scriptLines.map((l) => l.trim()).filter((l) => l.length > 0).length > 0
        ? row.scriptLines.map((l) => l.trim()).filter((l) => l.length > 0)
        : cleanAndSplitTextWithPreset(row.rawScript, preset).lines;

    if (cleanLines.length === 0) {
      throw new Error(`Row "${row.audioName}" has no script lines to align`);
    }

    const { modelsDir, modelPaths, ffmpegPath } = await this.resolveModelPathsForAlignment();
    const res = await this.runner.runAlign(
      {
        batchId,
        rowId: row.id,
        audioPath: row.audioPath,
        scriptLines: cleanLines,
        languageId: effectiveLanguageId,
        settings,
        pronunciationDict,
        modelsDir,
        modelPaths,
        ffmpegPath,
        previewCacheDir: this.previewCacheDir,
      },
      (progress) => {
        onProgress?.({
          batchId,
          rowId: row.id,
          status: 'processing',
          stage: progress.stage,
          progress: progress.progress,
          message: progress.message,
        });
      },
    );

    if (res.cancelled) {
      return {
        cancelled: true,
        cues: row.cues,
        outputPath: row.outputPath ?? null,
        durationMs: row.durationMs ?? 0,
        elapsedMs: 0,
      };
    }

    if (res.previewWavPath) {
      this.audioServer.registerAudio(row.audioPath, res.previewWavPath);
    }
    this.lastExecutionProvider = res.executionProvider;
    this.lastExecutionFallbackReason = res.fallbackReason;

    const mergedCues = preserveLockedCues(res.cues, row.cues);
    const finalCues = recomputeCueQaWithPreset(mergedCues, preset);

    let outputPath: string | null = row.outputPath ?? null;
    if (exportSettings) {
      const targetPath = resolveSrtOutputPath(
        row.audioPath,
        row.audioName,
        row.id,
        exportSettings,
      );
      if (targetPath) {
        onProgress?.({
          batchId,
          rowId: row.id,
          status: 'processing',
          stage: 'exporting',
          progress: 97,
          message: `正在导出 ${path.basename(targetPath)}`,
        });
        outputPath = await writeSrtFileAtomic(
          targetPath,
          finalCues,
          exportSettings,
          effectiveLanguageId,
        );
      }
    }

    // Best-effort update persisted row if present in SQLite.
    try {
      const updatedRow: SubtitleBatchRow = {
        ...row,
        scriptLines: cleanLines,
        cues: finalCues,
        durationMs: res.durationMs,
        status: 'done',
        progress: 100,
        stage: 'done',
        error: null,
        outputPath,
        subtitlePresetId: row.subtitlePresetId ?? preset.id,
        languageId: row.languageId ?? effectiveLanguageId,
        updatedAt: Date.now(),
      };
      await this.persistence.upsertSubtitleRow(updatedRow);
    } catch {
      // Do not fail alignment return if persistence upsert fails.
    }

    return {
      cancelled: false,
      cues: finalCues,
      outputPath,
      durationMs: res.durationMs,
      elapsedMs: res.elapsedMs,
      executionProvider: res.executionProvider,
    };
  }

  public async alignRow(
    req: SubtitleAlignRowRequest,
    onProgress?: (event: SubtitleProgressEvent) => void,
  ): Promise<SubtitleAlignRowResponse> {
    if (req.row.locked) {
      throw new ServiceHttpError(
        409,
        'SUBTITLE_ROW_LOCKED',
        `字幕行「${req.row.audioName}」已锁定，请先解锁后再重新对齐`,
      );
    }

    const batchId = `single-${crypto.randomUUID()}`;
    const languageId = req.languageId ?? this.getDefaultLanguageId?.() ?? 'my';
    this.activeBatches.add(batchId);

    try {
      const res = await this.alignSingleRowInternal({
        batchId,
        row: req.row,
        languageId,
        settings: req.settings,
        pronunciationDict: req.pronunciationDict,
        exportSettings: req.exportSettings,
        onProgress,
      });

      if (res.cancelled) {
        onProgress?.({
          batchId,
          rowId: req.row.id,
          status: req.row.cues.length > 0 ? 'done' : 'ready',
          stage: 'cancelled',
          progress: 0,
          message: '对齐已取消',
        });
        throw new Error('Alignment cancelled');
      }

      onProgress?.({
        batchId,
        rowId: req.row.id,
        status: 'done',
        stage: 'done',
        progress: 100,
        cues: res.cues,
        outputPath: res.outputPath,
        durationMs: res.durationMs,
        elapsedMs: res.elapsedMs,
        executionProvider: res.executionProvider,
      });

      return {
        rowId: req.row.id,
        cues: res.cues,
        outputPath: res.outputPath,
        durationMs: res.durationMs,
        executionProvider: res.executionProvider,
      };
    } catch (err) {
      if (!this.cancelledBatches.has(batchId)) {
        const message = err instanceof Error ? err.message : String(err);
        onProgress?.({
          batchId,
          rowId: req.row.id,
          status: 'error',
          stage: 'error',
          progress: 0,
          error: message,
          message,
        });
      }
      throw err;
    } finally {
      this.activeBatches.delete(batchId);
      this.cancelledBatches.delete(batchId);
    }
  }

  public async runBatch(
    req: SubtitleRunBatchRequest,
    onProgress?: (event: SubtitleProgressEvent) => void,
  ): Promise<SubtitleRunBatchResponse> {
    const batchId = crypto.randomUUID();
    const languageId = req.languageId ?? this.getDefaultLanguageId?.() ?? 'my';
    this.activeBatches.add(batchId);

    let completed = 0;
    let failed = 0;
    let skipped = 0;

    const eligible: SubtitleBatchRow[] = [];
    for (const row of req.rows) {
      const hasAudio = typeof row.audioPath === 'string' && row.audioPath.trim().length > 0;
      const hasScript =
        row.scriptLines.some((l) => l.trim().length > 0) || row.rawScript.trim().length > 0;
      const lockedSkip = Boolean(row.locked);

      if (!hasAudio || !hasScript || lockedSkip) {
        skipped += 1;
        continue;
      }
      eligible.push(row);
    }

    for (const row of eligible) {
      onProgress?.({
        batchId,
        rowId: row.id,
        status: 'queued',
        stage: 'queued',
        progress: 0,
        message: '排队等待对齐',
      });
    }

    try {
      for (const row of eligible) {
        if (this.cancelledBatches.has(batchId)) {
          onProgress?.({
            batchId,
            rowId: row.id,
            status: row.cues.length > 0 ? 'done' : 'ready',
            stage: 'cancelled',
            progress: 0,
            message: '已取消',
          });
          continue;
        }

        try {
          const res = await this.alignSingleRowInternal({
            batchId,
            row,
            languageId,
            settings: req.settings,
            pronunciationDict: req.pronunciationDict,
            exportSettings: req.exportSettings,
            onProgress,
          });

          if (res.cancelled || this.cancelledBatches.has(batchId)) {
            onProgress?.({
              batchId,
              rowId: row.id,
              status: row.cues.length > 0 ? 'done' : 'ready',
              stage: 'cancelled',
              progress: 0,
              message: '已取消',
            });
            continue;
          }

          completed += 1;
          onProgress?.({
            batchId,
            rowId: row.id,
            status: 'done',
            stage: 'done',
            progress: 100,
            cues: res.cues,
            outputPath: res.outputPath,
            durationMs: res.durationMs,
            elapsedMs: res.elapsedMs,
            executionProvider: res.executionProvider,
            message: `已完成 (${res.cues.length} 条字幕)`,
          });
        } catch (err) {
          failed += 1;
          const message = err instanceof Error ? err.message : String(err);
          onProgress?.({
            batchId,
            rowId: row.id,
            status: 'error',
            stage: 'error',
            progress: 0,
            error: message,
            message,
          });
        }
      }
    } finally {
      this.activeBatches.delete(batchId);
      this.cancelledBatches.delete(batchId);
    }

    return { batchId, completed, failed, skipped };
  }

  public async cancelBatch(batchId?: string): Promise<void> {
    if (batchId) {
      this.cancelledBatches.add(batchId);
      this.runner.cancel(batchId);
      return;
    }
    for (const activeId of this.activeBatches) {
      this.cancelledBatches.add(activeId);
    }
    this.runner.cancel();
  }

  public async exportSrt(req: SubtitleExportSrtRequest): Promise<{ outputPath: string }> {
    const languageId = req.languageId ?? this.getDefaultLanguageId?.() ?? 'my';
    let targetPath = resolveSrtOutputPath(
      req.audioPath,
      req.audioName,
      req.rowId,
      req.exportSettings,
    );

    if (!targetPath) {
      if (this.promptSaveSrtPath) {
        const fallbackName =
          sanitizeFileStem(req.audioName || `subtitle-${req.rowId}`, `subtitle-${req.rowId}`) +
          '.srt';
        targetPath = await this.promptSaveSrtPath(fallbackName);
      }
      if (!targetPath) {
        throw new Error('Export cancelled');
      }
    }

    const outputPath = await writeSrtFileAtomic(
      targetPath,
      req.cues,
      req.exportSettings,
      languageId,
    );
    return { outputPath };
  }

  public async exportBatchSrt(
    req: SubtitleExportBatchSrtRequest,
  ): Promise<{ exported: Array<{ rowId: string; outputPath: string }> }> {
    const languageId = req.languageId ?? this.getDefaultLanguageId?.() ?? 'my';
    const exported: Array<{ rowId: string; outputPath: string }> = [];
    const usedPaths = new Set<string>();

    for (const row of req.rows) {
      if (row.cues.length === 0) continue;
      const resolved = resolveSrtOutputPath(
        row.audioPath,
        row.audioName,
        row.id,
        req.exportSettings,
      );
      if (!resolved) continue;

      let finalPath = resolved;
      if (usedPaths.has(finalPath.toLowerCase())) {
        const dir = path.dirname(resolved);
        const stem = path.basename(resolved, '.srt');
        finalPath = path.join(dir, `${stem}_${row.order + 1}.srt`);
      }
      usedPaths.add(finalPath.toLowerCase());

      const outputPath = await writeSrtFileAtomic(
        finalPath,
        row.cues,
        req.exportSettings,
        languageId,
      );
      exported.push({ rowId: row.id, outputPath });
    }

    return { exported };
  }

  public async getAudioPlayUrl(audioPath: string): Promise<string> {
    if (!isSafeLocalMediaPath(audioPath)) {
      throw new ServiceHttpError(400, 'INVALID_AUDIO_PATH', 'Unsupported or invalid audio file path');
    }

    const previewWavPath = getPreviewWavPathForAudio(this.previewCacheDir, audioPath);
    const hasPreview = fs.existsSync(previewWavPath);
    this.audioServer.registerAudio(audioPath, hasPreview ? previewWavPath : undefined);
    return this.audioServer.getPlayUrl(audioPath);
  }

  public async dispose(): Promise<void> {
    for (const activeId of this.activeBatches) {
      this.cancelledBatches.add(activeId);
    }
    const vadHolder = this.cachedVadSession;
    this.cachedVadSession = null;
    if (vadHolder) {
      await vadHolder.sessionPromise
        .then((s) => s.session.release().catch(() => undefined))
        .catch(() => undefined);
    }
    await this.runner.dispose();
  }
}
