import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LanguagePack } from '../../domain/language-packs/types.js';
import {
  DEFAULT_ALIGNMENT_SETTINGS,
  type AlignmentSettings,
  type ComputeDevicePreference,
  type ExecutionProvider,
  type PronunciationEntry,
  type SubtitleCue,
  type SubtitleProgressStage,
} from '../../shared/types.js';
import {
  refineAlignmentBoundaries,
  type CueAcousticDiagnostic,
} from './boundary-refiner.js';
import {
  computeRmsFrames,
  computeWaveformPeaks,
  extractAudioTo16kMonoFloat32,
} from './ffmpeg-audio.js';
import {
  alignLines,
  generateEmissions,
  loadMmsAligner,
  type AlignLinesResult,
  type EmissionsResult,
  type MmsAligner,
  type MmsAlignerVocab,
  type RawAlignedCue,
} from './mms-aligner.js';
import {
  loadSileroVad,
  runSileroVad,
  type SileroVadSession,
  type SpeechIsland,
} from './silero-vad.js';

export interface ModelPathSet {
  modelsDir: string;
  mmsModelPath: string;
  mmsVocabPath: string;
  sileroVadPath: string;
}

export interface ClipAlignmentAnchor {
  startMs: number;
  endMs: number;
  text: string;
  lines?: ReadonlyArray<string>;
  segmentIndex?: number;
  segmentId?: string;
}

export interface PipelineProgressUpdate {
  stage: SubtitleProgressStage;
  progress: number;
  message?: string;
}

export interface AlignAudioAndScriptInput {
  audioPath: string;
  scriptLines: ReadonlyArray<string>;
  languagePack: LanguagePack;
  settings?: AlignmentSettings;
  pronunciationDict?: ReadonlyArray<PronunciationEntry>;
  modelsDir?: string;
  defaultModelsDir?: string;
  modelPaths?: Partial<ModelPathSet>;
  ffmpegPath?: string;
  signal?: AbortSignal;
  onProgress?: (update: PipelineProgressUpdate) => void;
  peaksPerSecond?: number;
  starFrequency?: 'segment' | 'line' | 'edges';
  /**
   * Optional clip timing anchors for Page 1 concatenated multi-clip alignment.
   * When provided, each segment is forced-aligned inside its bounded [startMs, endMs] window
   * (with a small tolerance margin) for zero-drift SRT generation.
   * When omitted (Page 2 standalone mode), full-audio forced alignment is executed.
   */
  clipAnchors?: ReadonlyArray<ClipAlignmentAnchor>;
  /** Tolerance margin (ms) added to each side of a clip anchor window (default: 250ms). */
  anchorToleranceMs?: number;
}

export interface AlignAudioAndScriptResult {
  cues: SubtitleCue[];
  diagnostics: CueAcousticDiagnostic[];
  durationMs: number;
  peaks: number[];
  vadIslands: SpeechIsland[];
  elapsedMs: number;
  activeExecutionProvider: ExecutionProvider;
  executionProvider: ExecutionProvider;
  fallbackReason: string | null;
}

export interface AlignAnchoredLinesOptions {
  aligner: MmsAlignerVocab;
  emissionsResult: EmissionsResult;
  clipAnchors: ReadonlyArray<ClipAlignmentAnchor>;
  durationMs: number;
  languagePack: LanguagePack;
  pronunciationDict?: ReadonlyArray<PronunciationEntry>;
  starFrequency?: 'segment' | 'line' | 'edges';
  ignoreParenthesizedNotes?: boolean;
  anchorToleranceMs?: number;
}

const DEFAULT_ANCHOR_TOLERANCE_MS = 250;

interface CachedEngineSessions {
  key: string;
  alignerPromise: Promise<MmsAligner>;
  vadPromise: Promise<SileroVadSession>;
}

let cachedSessions: CachedEngineSessions | null = null;

/**
 * Resolve local ONNX model file paths from explicit overrides or a base models directory.
 */
export function resolveModelPaths(options: {
  modelsDir?: string;
  defaultModelsDir?: string;
  modelPaths?: Partial<ModelPathSet>;
}): ModelPathSet {
  const baseDir = path.resolve(
    options.modelPaths?.modelsDir ||
      options.modelsDir ||
      options.defaultModelsDir ||
      path.join(process.cwd(), 'models'),
  );

  const mmsModelPath =
    options.modelPaths?.mmsModelPath ?? path.join(baseDir, 'mms-fa', 'model_int8.onnx');
  const mmsVocabPath =
    options.modelPaths?.mmsVocabPath ?? path.join(baseDir, 'mms-fa', 'vocab.json');

  let sileroVadPath = options.modelPaths?.sileroVadPath;
  if (!sileroVadPath) {
    const standardSilero = path.join(baseDir, 'silero-vad', 'model.onnx');
    const altSilero = path.join(baseDir, 'silero-vad', 'silero_vad.onnx');
    sileroVadPath =
      !existsSync(standardSilero) && existsSync(altSilero) ? altSilero : standardSilero;
  }

  return {
    modelsDir: baseDir,
    mmsModelPath,
    mmsVocabPath,
    sileroVadPath,
  };
}

function computeIntraOpThreads(reservedCpuCores: number): number {
  const cpuCount = Math.max(1, os.cpus().length);
  const reserved = Math.max(0, Math.floor(reservedCpuCores));
  return Math.max(1, cpuCount - reserved);
}

function formatProviderLabel(provider: ExecutionProvider): string {
  switch (provider) {
    case 'dml':
      return 'DirectML GPU';
    case 'coreml':
      return 'CoreML GPU';
    case 'cuda':
      return 'CUDA GPU';
    default:
      return 'CPU';
  }
}

async function getOrLoadSessions(
  mmsModelPath: string,
  mmsVocabPath: string,
  sileroVadPath: string,
  intraOpNumThreads: number,
  computeDevice: ComputeDevicePreference,
): Promise<{ aligner: MmsAligner; vad: SileroVadSession }> {
  const key = `${mmsModelPath}|${mmsVocabPath}|${sileroVadPath}|${intraOpNumThreads}|${computeDevice}`;
  if (!cachedSessions || cachedSessions.key !== key) {
    if (cachedSessions) {
      void disposeCachedSessions();
    }
    const alignerPromise = loadMmsAligner(mmsModelPath, mmsVocabPath, {
      intraOpNumThreads,
      computeDevice,
    });
    const vadPromise = loadSileroVad(sileroVadPath, {
      intraOpNumThreads: Math.min(2, intraOpNumThreads),
    });
    cachedSessions = { key, alignerPromise, vadPromise };
  }

  try {
    const [aligner, vad] = await Promise.all([
      cachedSessions.alignerPromise,
      cachedSessions.vadPromise,
    ]);
    return { aligner, vad };
  } catch (err) {
    if (cachedSessions?.key === key) {
      cachedSessions = null;
    }
    throw err;
  }
}

/**
 * Release cached ONNX InferenceSessions cleanly (e.g. on worker disposal or thread config change).
 */
export async function disposeCachedSessions(): Promise<void> {
  const current = cachedSessions;
  cachedSessions = null;
  if (!current) return;

  const [aligner, vad] = await Promise.all([
    current.alignerPromise.catch(() => null),
    current.vadPromise.catch(() => null),
  ]);
  await Promise.all([
    aligner ? aligner.session.release().catch(() => undefined) : Promise.resolve(),
    vad ? vad.session.release().catch(() => undefined) : Promise.resolve(),
  ]);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error('Alignment pipeline aborted');
    err.name = 'AbortError';
    throw err;
  }
}

function extractAnchorLines(anchor: ClipAlignmentAnchor): string[] {
  if (anchor.lines && anchor.lines.length > 0) {
    return anchor.lines.map((l) => l.trim()).filter((l) => l.length > 0);
  }
  return String(anchor.text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/**
 * Clip-offset anchored forced alignment:
 * Slices precomputed emissions around each clip's known `[startMs, endMs]` window (plus a small
 * tolerance margin) and aligns that clip's lines independently so silence or errors in one clip
 * can never cause timing drift in neighboring clips.
 */
export function alignAnchoredLines({
  aligner,
  emissionsResult,
  clipAnchors,
  durationMs,
  languagePack,
  pronunciationDict = [],
  starFrequency = 'segment',
  ignoreParenthesizedNotes = true,
  anchorToleranceMs = DEFAULT_ANCHOR_TOLERANCE_MS,
}: AlignAnchoredLinesOptions): AlignLinesResult {
  const tStart = performance.now();
  const { emissions, numFrames, numClasses, strideMs } = emissionsResult;
  const safeDurationMs = Math.max(0, Math.round(durationMs));
  const safeToleranceMs = Math.max(0, Math.round(anchorToleranceMs));
  const safeStrideMs = strideMs > 0 ? strideMs : 20;

  const allRawCues: RawAlignedCue[] = [];
  let runningIndex = 1;

  for (const anchor of clipAnchors) {
    const anchorLines = extractAnchorLines(anchor);
    if (anchorLines.length === 0) {
      continue;
    }

    const clampedAnchorStart = Math.max(0, Math.min(safeDurationMs, Math.round(anchor.startMs)));
    const clampedAnchorEnd = Math.max(
      clampedAnchorStart,
      Math.min(safeDurationMs, Math.round(anchor.endMs)),
    );

    const windowStartMs = Math.max(0, clampedAnchorStart - safeToleranceMs);
    const windowEndMs = Math.min(safeDurationMs, clampedAnchorEnd + safeToleranceMs);

    const startFrame = Math.max(
      0,
      Math.min(Math.max(0, numFrames - 1), Math.floor(windowStartMs / safeStrideMs)),
    );
    const endFrame = Math.max(
      startFrame + 1,
      Math.min(numFrames, Math.ceil(windowEndMs / safeStrideMs)),
    );
    const windowNumFrames = Math.max(0, endFrame - startFrame);
    const frameOffsetMs = startFrame * safeStrideMs;

    if (windowNumFrames <= 0) {
      for (const line of anchorLines) {
        const alignText = languagePack.prepareForAlignment(
          line,
          pronunciationDict,
          ignoreParenthesizedNotes,
        );
        allRawCues.push({
          index: runningIndex++,
          displayText: line,
          alignText,
          romanText: languagePack.romanizeForMms(alignText).join(' '),
          convertedZawgyi: false,
          rawStartMs: clampedAnchorStart,
          rawEndMs: clampedAnchorEnd,
          startFrame,
          endFrameExclusive: startFrame,
          score: -99,
          wordSpans: [],
        });
      }
      continue;
    }

    const windowEmissions = emissions.subarray(startFrame * numClasses, endFrame * numClasses);
    const windowEmissionsResult: EmissionsResult = {
      emissions: windowEmissions,
      numFrames: windowNumFrames,
      numClasses,
      strideMs: safeStrideMs,
      elapsedMs: 0,
    };

    try {
      const localResult = alignLines({
        aligner,
        emissionsResult: windowEmissionsResult,
        lines: anchorLines,
        languagePack,
        pronunciationDict,
        starFrequency,
        ignoreParenthesizedNotes,
      });

      for (const localCue of localResult.cues) {
        const isAligned = localCue.rawEndMs > localCue.rawStartMs && localCue.score > -50;
        const shiftedStartMs = isAligned
          ? Math.max(
              windowStartMs,
              Math.min(windowEndMs, Math.round(localCue.rawStartMs + frameOffsetMs)),
            )
          : clampedAnchorStart;
        const shiftedEndMs = isAligned
          ? Math.max(
              shiftedStartMs,
              Math.min(windowEndMs, Math.round(localCue.rawEndMs + frameOffsetMs)),
            )
          : clampedAnchorStart;

        const shiftedWordSpans = localCue.wordSpans.map((ws) => ({
          startMs: Math.max(
            windowStartMs,
            Math.min(windowEndMs, Math.round(ws.startMs + frameOffsetMs)),
          ),
          endMs: Math.max(
            windowStartMs,
            Math.min(windowEndMs, Math.round(ws.endMs + frameOffsetMs)),
          ),
          startFrame: ws.startFrame + startFrame,
          endFrameExclusive: ws.endFrameExclusive + startFrame,
          score: ws.score,
        }));

        allRawCues.push({
          ...localCue,
          index: runningIndex++,
          rawStartMs: shiftedStartMs,
          rawEndMs: shiftedEndMs,
          startFrame: isAligned ? localCue.startFrame + startFrame : startFrame,
          endFrameExclusive: isAligned ? localCue.endFrameExclusive + startFrame : startFrame,
          wordSpans: shiftedWordSpans,
        });
      }
    } catch {
      // Isolate per-clip alignment errors (e.g. clip too short for CTC) inside the clip's own window
      for (const line of anchorLines) {
        const alignText = languagePack.prepareForAlignment(
          line,
          pronunciationDict,
          ignoreParenthesizedNotes,
        );
        allRawCues.push({
          index: runningIndex++,
          displayText: line,
          alignText,
          romanText: languagePack.romanizeForMms(alignText).join(' '),
          convertedZawgyi: false,
          rawStartMs: clampedAnchorStart,
          rawEndMs: clampedAnchorEnd,
          startFrame,
          endFrameExclusive: startFrame,
          score: -99,
          wordSpans: [],
        });
      }
    }
  }

  return {
    starFrequency,
    alignElapsedMs: Math.round(performance.now() - tStart),
    cues: allRawCues,
  };
}

/**
 * End-to-end offline forced alignment pipeline:
 * FFmpeg 16kHz decode -> RMS + waveform peaks + Silero VAD v5 -> MMS-FA CTC
 * (full-audio or clip-offset anchored) -> Boundary refiner & 4-metric QA.
 */
export async function alignAudioAndScript(
  input: AlignAudioAndScriptInput,
): Promise<AlignAudioAndScriptResult> {
  const tStart = performance.now();
  const settings = input.settings ?? DEFAULT_ALIGNMENT_SETTINGS;
  const pronunciationDict = input.pronunciationDict ?? [];
  const peaksPerSecond = input.peaksPerSecond ?? 100;
  const starFrequency = input.starFrequency ?? 'segment';

  throwIfAborted(input.signal);

  const modelPaths = resolveModelPaths({
    modelsDir: input.modelsDir,
    defaultModelsDir: input.defaultModelsDir,
    modelPaths: input.modelPaths,
  });

  // 1. Decode 16kHz mono PCM
  input.onProgress?.({
    stage: 'decoding',
    progress: 5,
    message: 'Decoding 16kHz mono audio',
  });
  const decoded = await extractAudioTo16kMonoFloat32(
    input.audioPath,
    input.ffmpegPath,
    input.signal,
  );
  throwIfAborted(input.signal);

  // 2. Compute waveform peaks, RMS envelope, and Silero VAD
  input.onProgress?.({
    stage: 'vad',
    progress: 20,
    message: 'Extracting RMS envelope & Silero VAD speech islands',
  });
  const intraOpNumThreads = computeIntraOpThreads(settings.reservedCpuCores);
  const computeDevice = settings.computeDevice ?? 'auto';
  const sessionsPromise = getOrLoadSessions(
    modelPaths.mmsModelPath,
    modelPaths.mmsVocabPath,
    modelPaths.sileroVadPath,
    intraOpNumThreads,
    computeDevice,
  );

  const rms = computeRmsFrames(decoded.samples);
  const peaks = computeWaveformPeaks(decoded.samples, peaksPerSecond);
  const { aligner, vad: vadSession } = await sessionsPromise;
  throwIfAborted(input.signal);

  const vadResult = await runSileroVad(decoded.samples, vadSession, {
    signal: input.signal,
  });
  throwIfAborted(input.signal);

  // 3. Generate MMS-FA emissions (windowed, cancellable between chunks)
  const providerLabel = formatProviderLabel(aligner.activeExecutionProvider);
  input.onProgress?.({
    stage: 'mms',
    progress: 38,
    message: `Running MMS-FA acoustic inference (${providerLabel})`,
  });
  const emissionsResult = await generateEmissions(aligner, decoded.samples, {
    windowSeconds: 30,
    contextSeconds: 2,
    normalizeInput: false,
    signal: input.signal,
    onProgress: ({ ratio }) => {
      input.onProgress?.({
        stage: 'mms',
        progress: Math.round(38 + ratio * 48),
        message: `Running MMS-FA acoustic inference (${formatProviderLabel(aligner.activeExecutionProvider)})`,
      });
    },
  });
  throwIfAborted(input.signal);

  // 4. Band-pruned Viterbi CTC forced alignment (anchored per clip or full-audio standalone)
  input.onProgress?.({
    stage: 'postprocess',
    progress: 90,
    message:
      input.clipAnchors && input.clipAnchors.length > 0
        ? 'Aligning clip-anchored segments & refining subtitle boundaries'
        : 'Aligning lines & refining subtitle boundaries',
  });

  const aligned =
    input.clipAnchors && input.clipAnchors.length > 0
      ? alignAnchoredLines({
          aligner,
          emissionsResult,
          clipAnchors: input.clipAnchors,
          durationMs: decoded.durationMs,
          languagePack: input.languagePack,
          pronunciationDict,
          starFrequency,
          ignoreParenthesizedNotes: settings.ignoreParenthesizedNotes,
          anchorToleranceMs: input.anchorToleranceMs,
        })
      : alignLines({
          aligner,
          emissionsResult,
          lines: input.scriptLines,
          languagePack: input.languagePack,
          pronunciationDict,
          starFrequency,
          ignoreParenthesizedNotes: settings.ignoreParenthesizedNotes,
        });

  // 5. Refine boundaries + 4-metric QA gate
  const refined = refineAlignmentBoundaries(
    aligned.cues,
    {
      durationMs: decoded.durationMs,
      rms,
      vad: vadResult,
    },
    settings,
    input.languagePack,
  );

  const elapsedMs = Math.round(performance.now() - tStart);
  input.onProgress?.({
    stage: 'done',
    progress: 100,
    message: `Aligned ${refined.cues.length} cues in ${elapsedMs}ms`,
  });

  return {
    cues: refined.cues,
    diagnostics: refined.diagnostics,
    durationMs: decoded.durationMs,
    peaks,
    vadIslands: vadResult.speechIslands,
    elapsedMs,
    activeExecutionProvider: aligner.activeExecutionProvider,
    executionProvider: aligner.activeExecutionProvider,
    fallbackReason: aligner.fallbackReason,
  };
}
