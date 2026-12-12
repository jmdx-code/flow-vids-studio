import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isMainThread, parentPort } from 'node:worker_threads';
import type { LanguagePack } from '../../domain/language-packs/types.js';
import type {
  AlignmentSettings,
  ExecutionProvider,
  PronunciationEntry,
  SubtitleCue,
  SubtitleProgressStage,
} from '../../shared/types.js';
import {
  alignAudioAndScript,
  disposeCachedSessions,
  resolveModelPaths,
  type ClipAlignmentAnchor,
  type ModelPathSet,
} from './align-pipeline.js';
import type { CueAcousticDiagnostic } from './boundary-refiner.js';
import {
  extractAudioTo16kMonoFloat32,
  writePreviewWav16k,
} from './ffmpeg-audio.js';
import { runSileroVad, type SpeechIsland } from './silero-vad.js';

export interface AlignWorkerRequest {
  type: 'align';
  requestId: string;
  batchId?: string;
  rowId?: string;
  audioPath: string;
  scriptLines: string[];
  languageId?: string;
  settings?: AlignmentSettings;
  pronunciationDict?: PronunciationEntry[];
  modelsDir?: string;
  modelPaths?: Partial<ModelPathSet>;
  ffmpegPath?: string;
  previewCacheDir?: string;
  clipAnchors?: ClipAlignmentAnchor[];
  anchorToleranceMs?: number;
  peaksPerSecond?: number;
  starFrequency?: 'segment' | 'line' | 'edges';
}

export interface VadWorkerRequest {
  type: 'vad';
  requestId: string;
  audioPath: string;
  modelsDir?: string;
  sileroVadPath?: string;
  ffmpegPath?: string;
  reservedCpuCores?: number;
}

export interface CancelWorkerRequest {
  type: 'cancel';
  requestId?: string;
  batchId?: string;
}

export interface DisposeWorkerRequest {
  type: 'dispose';
  exitProcess?: boolean;
}

export type AlignmentWorkerRequest =
  | AlignWorkerRequest
  | VadWorkerRequest
  | CancelWorkerRequest
  | DisposeWorkerRequest;

export type AlignmentWorkerResponse =
  | {
      type: 'progress';
      requestId: string;
      batchId?: string;
      rowId?: string;
      stage: SubtitleProgressStage;
      progress: number;
      message?: string;
    }
  | {
      type: 'result';
      requestId: string;
      batchId?: string;
      rowId?: string;
      cues: SubtitleCue[];
      diagnostics: CueAcousticDiagnostic[];
      durationMs: number;
      peaks: number[];
      vadIslands: SpeechIsland[];
      previewWavPath: string | null;
      elapsedMs: number;
      activeExecutionProvider: ExecutionProvider;
      executionProvider: ExecutionProvider;
      fallbackReason: string | null;
    }
  | {
      type: 'vadResult';
      requestId: string;
      vadIslands: SpeechIsland[];
    }
  | {
      type: 'cancelled';
      requestId: string;
      batchId?: string;
      rowId?: string;
    }
  | {
      type: 'error';
      requestId: string;
      batchId?: string;
      rowId?: string;
      error: string;
    }
  | {
      type: 'disposed';
    };

export function getPreviewWavPathForAudio(
  previewCacheDir: string,
  audioPath: string,
): string {
  const hash = crypto
    .createHash('sha256')
    .update(path.resolve(audioPath))
    .digest('hex')
    .slice(0, 24);
  return path.join(previewCacheDir, `${hash}.wav`);
}

interface QueuedTask {
  kind: 'align' | 'vad';
  requestId: string;
  batchId?: string;
  rowId?: string;
  run: (signal: AbortSignal) => Promise<void>;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

async function loadLanguagePackById(languageId?: string): Promise<LanguagePack> {
  const { getLanguagePack } = await import('../../domain/language-packs/registry.js');
  return getLanguagePack(languageId);
}

interface UtilityParentPort {
  postMessage: (msg: unknown) => void;
  on: (event: 'message', listener: (ev: { data: unknown }) => void) => void;
}

function resolveMessagePort(): {
  postMessage: (msg: AlignmentWorkerResponse) => void;
  onMessage: (listener: (msg: AlignmentWorkerRequest) => void) => void;
} | null {
  // Primary path: Electron utilityProcess.fork() isolates onnxruntime-node / DirectML.dll
  const utilityPort = (
    process as NodeJS.Process & {
      parentPort?: UtilityParentPort;
    }
  ).parentPort;

  if (utilityPort) {
    return {
      postMessage: (msg) => utilityPort.postMessage(msg),
      onMessage: (listener) => {
        utilityPort.on('message', (ev) => {
          listener(ev.data as AlignmentWorkerRequest);
        });
      },
    };
  }

  // Secondary path: Node.js worker_threads fallback
  if (!isMainThread && parentPort) {
    const workerPort = parentPort;
    return {
      postMessage: (msg) => workerPort.postMessage(msg),
      onMessage: (listener) => {
        workerPort.on('message', (msg: AlignmentWorkerRequest) => {
          listener(msg);
        });
      },
    };
  }

  return null;
}

export function createAlignmentWorkerController(
  post: (msg: AlignmentWorkerResponse) => void,
  options: { onExit?: () => void } = {},
): {
  handleMessage: (msg: AlignmentWorkerRequest) => void;
} {
  const queue: QueuedTask[] = [];
  const cancelledRequestIds = new Set<string>();
  const cancelledBatchIds = new Set<string>();
  let activeTask: {
    requestId: string;
    batchId?: string;
    controller: AbortController;
  } | null = null;
  let processing = false;
  let disposing = false;

  const isTaskCancelled = (requestId: string, batchId?: string): boolean => {
    if (cancelledRequestIds.has(requestId)) return true;
    if (batchId && cancelledBatchIds.has(batchId)) return true;
    return false;
  };

  const drainQueue = async (): Promise<void> => {
    if (processing) return;
    processing = true;

    try {
      while (!disposing) {
        const next = queue.shift();
        if (!next) break;

        if (isTaskCancelled(next.requestId, next.batchId)) {
          post({
            type: 'cancelled',
            requestId: next.requestId,
            batchId: next.batchId,
            rowId: next.rowId,
          });
          continue;
        }

        const controller = new AbortController();
        activeTask = {
          requestId: next.requestId,
          batchId: next.batchId,
          controller,
        };

        try {
          await next.run(controller.signal);
        } catch (err) {
          if (isAbortError(err) || controller.signal.aborted) {
            post({
              type: 'cancelled',
              requestId: next.requestId,
              batchId: next.batchId,
              rowId: next.rowId,
            });
          } else {
            const message = err instanceof Error ? err.message : String(err);
            post({
              type: 'error',
              requestId: next.requestId,
              batchId: next.batchId,
              rowId: next.rowId,
              error: message,
            });
          }
        } finally {
          activeTask = null;
        }
      }
    } finally {
      processing = false;
    }
  };

  const handleMessage = (msg: AlignmentWorkerRequest): void => {
    switch (msg.type) {
      case 'align': {
        if (disposing) {
          post({
            type: 'cancelled',
            requestId: msg.requestId,
            batchId: msg.batchId,
            rowId: msg.rowId,
          });
          return;
        }

        queue.push({
          kind: 'align',
          requestId: msg.requestId,
          batchId: msg.batchId,
          rowId: msg.rowId,
          run: async (signal) => {
            const languagePack = await loadLanguagePackById(msg.languageId);
            const result = await alignAudioAndScript({
              audioPath: msg.audioPath,
              scriptLines: msg.scriptLines,
              languagePack,
              settings: msg.settings,
              pronunciationDict: msg.pronunciationDict,
              modelsDir: msg.modelsDir,
              modelPaths: msg.modelPaths,
              ffmpegPath: msg.ffmpegPath,
              clipAnchors: msg.clipAnchors,
              anchorToleranceMs: msg.anchorToleranceMs,
              peaksPerSecond: msg.peaksPerSecond,
              starFrequency: msg.starFrequency,
              signal,
              onProgress: (update) => {
                post({
                  type: 'progress',
                  requestId: msg.requestId,
                  batchId: msg.batchId,
                  rowId: msg.rowId,
                  stage: update.stage,
                  progress: update.progress,
                  message: update.message,
                });
              },
            });

            if (signal.aborted) {
              const abortErr = new Error('Alignment aborted before preview cache');
              abortErr.name = 'AbortError';
              throw abortErr;
            }

            let resolvedPreviewPath: string | null = null;
            if (msg.previewCacheDir && msg.previewCacheDir.trim().length > 0) {
              const previewWavPath = getPreviewWavPathForAudio(
                msg.previewCacheDir,
                msg.audioPath,
              );
              try {
                if (!fs.existsSync(previewWavPath)) {
                  await writePreviewWav16k(
                    msg.audioPath,
                    previewWavPath,
                    msg.ffmpegPath,
                    signal,
                  );
                }
                resolvedPreviewPath = previewWavPath;
              } catch (err) {
                if (isAbortError(err)) throw err;
                resolvedPreviewPath = null;
              }
            }

            post({
              type: 'result',
              requestId: msg.requestId,
              batchId: msg.batchId,
              rowId: msg.rowId,
              cues: result.cues,
              diagnostics: result.diagnostics,
              durationMs: result.durationMs,
              peaks: result.peaks,
              vadIslands: result.vadIslands,
              previewWavPath: resolvedPreviewPath,
              elapsedMs: result.elapsedMs,
              activeExecutionProvider: result.activeExecutionProvider,
              executionProvider: result.executionProvider,
              fallbackReason: result.fallbackReason,
            });
          },
        });
        void drainQueue();
        break;
      }

      case 'vad': {
        if (disposing) {
          post({
            type: 'cancelled',
            requestId: msg.requestId,
          });
          return;
        }

        queue.push({
          kind: 'vad',
          requestId: msg.requestId,
          run: async (signal) => {
            const paths = resolveModelPaths({
              modelsDir: msg.modelsDir,
              modelPaths: msg.sileroVadPath ? { sileroVadPath: msg.sileroVadPath } : undefined,
            });
            if (!fs.existsSync(paths.sileroVadPath)) {
              post({
                type: 'vadResult',
                requestId: msg.requestId,
                vadIslands: [],
              });
              return;
            }
            const decoded = await extractAudioTo16kMonoFloat32(
              msg.audioPath,
              msg.ffmpegPath,
              signal,
            );
            const reserved = Math.max(0, Math.floor(msg.reservedCpuCores ?? 0));
            const vad = await runSileroVad(decoded.samples, paths.sileroVadPath, {
              intraOpNumThreads: Math.max(1, 2 - Math.min(1, reserved)),
              signal,
            });
            post({
              type: 'vadResult',
              requestId: msg.requestId,
              vadIslands: vad.speechIslands,
            });
          },
        });
        void drainQueue();
        break;
      }

      case 'cancel': {
        if (msg.requestId) {
          cancelledRequestIds.add(msg.requestId);
        }
        if (msg.batchId) {
          cancelledBatchIds.add(msg.batchId);
        }
        if (!msg.requestId && !msg.batchId) {
          if (activeTask) {
            activeTask.controller.abort();
          }
          for (const queued of queue) {
            cancelledRequestIds.add(queued.requestId);
          }
          break;
        }
        if (
          activeTask &&
          ((msg.requestId && activeTask.requestId === msg.requestId) ||
            (msg.batchId && activeTask.batchId === msg.batchId))
        ) {
          activeTask.controller.abort();
        }
        break;
      }

      case 'dispose': {
        disposing = true;
        if (activeTask) {
          activeTask.controller.abort();
        }
        while (queue.length > 0) {
          const pending = queue.shift();
          if (pending) {
            post({
              type: 'cancelled',
              requestId: pending.requestId,
              batchId: pending.batchId,
              rowId: pending.rowId,
            });
          }
        }
        void disposeCachedSessions().finally(() => {
          post({ type: 'disposed' });
          if (msg.exitProcess !== false) {
            options.onExit?.();
          }
        });
        break;
      }
    }
  };

  return { handleMessage };
}

function startWorkerLoop(): void {
  const port = resolveMessagePort();
  if (!port) {
    throw new Error('alignment-worker started without parentPort');
  }

  const controller = createAlignmentWorkerController(
    (msg) => port.postMessage(msg),
    {
      onExit: () => {
        process.exit(0);
      },
    },
  );

  port.onMessage((msg) => {
    controller.handleMessage(msg);
  });
}

if (resolveMessagePort()) {
  startWorkerLoop();
}
