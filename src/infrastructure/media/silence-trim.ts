import {
  computeRmsFrames,
  computeWaveformPeaks,
  extractAudioTo16kMonoFloat32,
  SAMPLE_RATE,
} from '../subtitle/ffmpeg-audio.js';

export interface EdgeSilenceTrimOptions {
  thresholdDb?: number;
  relativeDropDb?: number;
  softHysteresisDb?: number;
  minSpeechRunMs?: number;
  headPadMs?: number;
  tailPadMs?: number;
  minTrimSilenceMs?: number;
  minKeptDurationMs?: number;
}

export interface EdgeSilenceAnalysis {
  durationMs: number;
  speechP90Db: number;
  noiseFloorP20Db: number;
  adaptiveThresholdDb: number;
  speechOnsetMs: number;
  speechOffsetMs: number;
  trimStartMs: number;
  trimEndMs: number;
  trimmedHeadMs: number;
  trimmedTailMs: number;
  hasSpeech: boolean;
}

export interface SegmentAudioAnalysis {
  durationMs: number;
  peaksPerSecond: number;
  peaks: number[];
  silence: EdgeSilenceAnalysis;
}

const DEFAULT_THRESHOLD_DB = -34;
const DEFAULT_RELATIVE_DROP_DB = 14;
const DEFAULT_SOFT_HYSTERESIS_DB = 6;
const DEFAULT_MIN_SPEECH_RUN_MS = 100;
const DEFAULT_HEAD_PAD_MS = 120;
const DEFAULT_TAIL_PAD_MS = 150;
const DEFAULT_MIN_TRIM_SILENCE_MS = 250;
const DEFAULT_MIN_KEPT_DURATION_MS = 800;

function round1(val: number): number {
  return Number.isFinite(val) ? Math.round(val * 10) / 10 : 0;
}

/**
 * Analyze leading and trailing silence in 16kHz mono float samples using an adaptive
 * 20ms RMS dB envelope with hysteresis padding so soft Burmese speech edges stay intact.
 */
export function analyzeEdgeSilenceFromSamples(
  samples: Float32Array,
  sampleRate = SAMPLE_RATE,
  options: EdgeSilenceTrimOptions = {},
): EdgeSilenceAnalysis {
  const safeRate = Math.max(1000, Math.round(sampleRate));
  const durationMs = Math.max(0, Math.round((samples.length / safeRate) * 1000));

  const thresholdDb = options.thresholdDb ?? DEFAULT_THRESHOLD_DB;
  const relativeDropDb = options.relativeDropDb ?? DEFAULT_RELATIVE_DROP_DB;
  const softHysteresisDb = options.softHysteresisDb ?? DEFAULT_SOFT_HYSTERESIS_DB;
  const minSpeechRunMs = options.minSpeechRunMs ?? DEFAULT_MIN_SPEECH_RUN_MS;
  const headPadMs = Math.max(0, Math.round(options.headPadMs ?? DEFAULT_HEAD_PAD_MS));
  const tailPadMs = Math.max(0, Math.round(options.tailPadMs ?? DEFAULT_TAIL_PAD_MS));
  const minTrimSilenceMs = Math.max(
    0,
    Math.round(options.minTrimSilenceMs ?? DEFAULT_MIN_TRIM_SILENCE_MS),
  );
  const minKeptDurationMs = Math.max(
    200,
    Math.round(options.minKeptDurationMs ?? DEFAULT_MIN_KEPT_DURATION_MS),
  );

  if (samples.length === 0 || durationMs < minKeptDurationMs) {
    return {
      durationMs,
      speechP90Db: -120,
      noiseFloorP20Db: -120,
      adaptiveThresholdDb: thresholdDb,
      speechOnsetMs: 0,
      speechOffsetMs: durationMs,
      trimStartMs: 0,
      trimEndMs: durationMs,
      trimmedHeadMs: 0,
      trimmedTailMs: 0,
      hasSpeech: false,
    };
  }

  const strideSamples = Math.max(1, Math.round((safeRate * 20) / 1000));
  const frameLenSamples = Math.max(1, Math.round((safeRate * 25) / 1000));
  const rms = computeRmsFrames(samples, strideSamples, frameLenSamples);
  const frameMs = (strideSamples * 1000) / safeRate;
  const numFrames = rms.numFrames;

  const safeRmsDb = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const v = rms.rmsDb[f] ?? -120;
    safeRmsDb[f] = Number.isFinite(v) ? v : -120;
  }

  const sorted = Float32Array.from(safeRmsDb).sort();
  const p20Idx = Math.min(numFrames - 1, Math.max(0, Math.floor(numFrames * 0.2)));
  const p90Idx = Math.min(numFrames - 1, Math.max(0, Math.floor(numFrames * 0.9)));
  const p95Idx = Math.min(numFrames - 1, Math.max(0, Math.floor(numFrames * 0.95)));
  const noiseFloorP20Db = sorted[p20Idx] ?? -120;
  const speechP90Db = sorted[p90Idx] ?? -120;
  const speechP95Db = sorted[p95Idx] ?? -120;

  // All-silent or ultra-quiet clip guard: leave unclipped
  if (speechP90Db < -45 && speechP95Db < -45) {
    return {
      durationMs,
      speechP90Db: round1(speechP90Db),
      noiseFloorP20Db: round1(noiseFloorP20Db),
      adaptiveThresholdDb: thresholdDb,
      speechOnsetMs: 0,
      speechOffsetMs: durationMs,
      trimStartMs: 0,
      trimEndMs: durationMs,
      trimmedHeadMs: 0,
      trimmedTailMs: 0,
      hasSpeech: false,
    };
  }

  const effectiveSpeechDb =
    speechP90Db >= -45 ? speechP90Db : Math.max(speechP90Db, speechP95Db - 4);
  const adaptiveThresholdDb = Math.max(
    thresholdDb,
    Math.min(-24, effectiveSpeechDb - relativeDropDb),
  );
  // Protect soft initial/final Burmese aspirates & fricatives when noise floor is quiet,
  // while keeping softThresholdDb safely above the ambient noise floor.
  const floorGuardedSoftDb = Math.max(
    noiseFloorP20Db + 5,
    thresholdDb - softHysteresisDb,
  );
  const desiredSoftDb = Math.min(
    adaptiveThresholdDb - softHysteresisDb,
    thresholdDb - Math.min(2, softHysteresisDb),
  );
  const softThresholdDb = Math.max(desiredSoftDb, floorGuardedSoftDb);
  const requiredFrames = Math.max(2, Math.round(minSpeechRunMs / Math.max(1, frameMs)));

  let firstFrame = -1;
  for (let f = 0; f <= numFrames - requiredFrames; f++) {
    let runOk = true;
    for (let k = 0; k < requiredFrames; k++) {
      if ((safeRmsDb[f + k] ?? -120) < adaptiveThresholdDb) {
        runOk = false;
        break;
      }
    }
    if (runOk) {
      firstFrame = f;
      break;
    }
  }

  if (firstFrame < 0) {
    return {
      durationMs,
      speechP90Db: round1(speechP90Db),
      noiseFloorP20Db: round1(noiseFloorP20Db),
      adaptiveThresholdDb: round1(adaptiveThresholdDb),
      speechOnsetMs: 0,
      speechOffsetMs: durationMs,
      trimStartMs: 0,
      trimEndMs: durationMs,
      trimmedHeadMs: 0,
      trimmedTailMs: 0,
      hasSpeech: false,
    };
  }

  while (firstFrame > 0) {
    if ((safeRmsDb[firstFrame - 1] ?? -120) >= softThresholdDb) {
      firstFrame--;
      continue;
    }
    // Bridge at most one 20ms stop-closure dip only if preceded by >=2 soft-speech frames
    if (
      firstFrame >= 3 &&
      (safeRmsDb[firstFrame - 2] ?? -120) >= softThresholdDb &&
      (safeRmsDb[firstFrame - 3] ?? -120) >= softThresholdDb
    ) {
      firstFrame -= 2;
      continue;
    }
    break;
  }

  let lastFrame = numFrames - 1;
  let foundLast = -1;
  for (let f = numFrames - 1; f >= requiredFrames - 1; f--) {
    let runOk = true;
    for (let k = 0; k < requiredFrames; k++) {
      if ((safeRmsDb[f - k] ?? -120) < adaptiveThresholdDb) {
        runOk = false;
        break;
      }
    }
    if (runOk) {
      foundLast = f;
      break;
    }
  }
  if (foundLast >= 0) {
    lastFrame = foundLast;
    while (lastFrame < numFrames - 1) {
      if ((safeRmsDb[lastFrame + 1] ?? -120) >= softThresholdDb) {
        lastFrame++;
        continue;
      }
      if (
        lastFrame <= numFrames - 4 &&
        (safeRmsDb[lastFrame + 2] ?? -120) >= softThresholdDb &&
        (safeRmsDb[lastFrame + 3] ?? -120) >= softThresholdDb
      ) {
        lastFrame += 2;
        continue;
      }
      break;
    }
  }

  const speechOnsetMs = Math.max(0, Math.min(durationMs, Math.round(firstFrame * frameMs)));
  const speechOffsetMs = Math.max(
    speechOnsetMs,
    Math.min(durationMs, Math.round((lastFrame + 1) * frameMs)),
  );

  const candidateStartMs = Math.max(0, speechOnsetMs - headPadMs);
  const candidateEndMs = Math.min(durationMs, speechOffsetMs + tailPadMs);

  let trimStartMs = candidateStartMs >= minTrimSilenceMs ? candidateStartMs : 0;
  let trimEndMs =
    durationMs - candidateEndMs >= minTrimSilenceMs ? candidateEndMs : durationMs;

  if (trimEndMs - trimStartMs < minKeptDurationMs) {
    trimStartMs = 0;
    trimEndMs = durationMs;
  }

  return {
    durationMs,
    speechP90Db: round1(speechP90Db),
    noiseFloorP20Db: round1(noiseFloorP20Db),
    adaptiveThresholdDb: round1(adaptiveThresholdDb),
    speechOnsetMs,
    speechOffsetMs,
    trimStartMs,
    trimEndMs,
    trimmedHeadMs: trimStartMs,
    trimmedTailMs: Math.max(0, durationMs - trimEndMs),
    hasSpeech: true,
  };
}

/**
 * Decode an audio/video file once via FFmpeg and detect leading/trailing long silence.
 */
export async function detectEdgeSilenceForFile(
  filePath: string,
  ffmpegPath?: string,
  options: EdgeSilenceTrimOptions = {},
  signal?: AbortSignal,
): Promise<EdgeSilenceAnalysis> {
  const decoded = await extractAudioTo16kMonoFloat32(filePath, ffmpegPath, signal);
  return analyzeEdgeSilenceFromSamples(decoded.samples, decoded.sampleRate, options);
}

/**
 * Decode a segment audio/video file in a single FFmpeg pass, returning both
 * normalized waveform peaks and adaptive edge-silence trim boundaries.
 */
export async function extractSegmentAudioAnalysis(
  filePath: string,
  options: {
    peaksPerSecond?: number;
    ffmpegPath?: string;
    silenceOptions?: EdgeSilenceTrimOptions;
    signal?: AbortSignal;
  } = {},
): Promise<SegmentAudioAnalysis> {
  const peaksPerSecond = Math.max(1, Math.round(options.peaksPerSecond ?? 80));
  const decoded = await extractAudioTo16kMonoFloat32(
    filePath,
    options.ffmpegPath,
    options.signal,
  );
  const peaks = computeWaveformPeaks(decoded.samples, peaksPerSecond);
  const silence = analyzeEdgeSilenceFromSamples(
    decoded.samples,
    decoded.sampleRate,
    options.silenceOptions,
  );
  return {
    durationMs: decoded.durationMs,
    peaksPerSecond,
    peaks,
    silence,
  };
}

/**
 * Refine FFmpeg RMS edge trims using neural Silero VAD speech islands so background music
 * or room tone outside real human speech does not defeat leading/trailing trim detection.
 */
export function refineEdgeTrimWithVad(params: {
  clipDurationMs: number;
  rmsTrimStartMs: number;
  rmsTrimEndMs: number;
  vadIslands: ReadonlyArray<{ startMs: number; endMs: number }>;
  headPadMs?: number;
  tailPadMs?: number;
  minTrimSilenceMs?: number;
  minKeptDurationMs?: number;
}): { trimStartMs: number; trimEndMs: number; vadRefined: boolean } {
  const durationMs = Math.max(0, Math.round(params.clipDurationMs));
  const rawStart = Math.max(0, Math.min(durationMs, Math.round(params.rmsTrimStartMs)));
  const rawEnd = Math.max(rawStart, Math.min(durationMs, Math.round(params.rmsTrimEndMs)));
  if (durationMs <= 0 || params.vadIslands.length === 0) {
    return { trimStartMs: rawStart, trimEndMs: rawEnd, vadRefined: false };
  }

  let firstSpeechStartMs = Number.POSITIVE_INFINITY;
  let lastSpeechEndMs = 0;
  for (const isl of params.vadIslands) {
    if (!Number.isFinite(isl.startMs) || !Number.isFinite(isl.endMs)) continue;
    if (isl.endMs <= isl.startMs) continue;
    firstSpeechStartMs = Math.min(firstSpeechStartMs, Math.max(0, isl.startMs));
    lastSpeechEndMs = Math.max(lastSpeechEndMs, Math.min(durationMs, isl.endMs));
  }
  if (!Number.isFinite(firstSpeechStartMs) || lastSpeechEndMs <= firstSpeechStartMs) {
    return { trimStartMs: rawStart, trimEndMs: rawEnd, vadRefined: false };
  }

  const headPadMs = Math.max(0, Math.round(params.headPadMs ?? DEFAULT_HEAD_PAD_MS));
  const tailPadMs = Math.max(0, Math.round(params.tailPadMs ?? DEFAULT_TAIL_PAD_MS));
  const minTrimSilenceMs = Math.max(
    0,
    Math.round(params.minTrimSilenceMs ?? DEFAULT_MIN_TRIM_SILENCE_MS),
  );
  const minKeptDurationMs = Math.max(
    200,
    Math.round(params.minKeptDurationMs ?? DEFAULT_MIN_KEPT_DURATION_MS),
  );
  const refineDiffThresholdMs = Math.max(minTrimSilenceMs, 350);

  const vadStartMs = Math.max(0, Math.round(firstSpeechStartMs - headPadMs));
  const vadEndMs = Math.min(durationMs, Math.round(lastSpeechEndMs + tailPadMs));

  let nextStart = rawStart;
  let nextEnd = rawEnd;
  let vadRefined = false;

  if (vadStartMs - rawStart >= refineDiffThresholdMs) {
    nextStart = vadStartMs;
    vadRefined = true;
  }
  if (rawEnd - vadEndMs >= refineDiffThresholdMs) {
    nextEnd = vadEndMs;
    vadRefined = true;
  }

  if (nextStart < minTrimSilenceMs) {
    nextStart = 0;
  }
  if (durationMs - nextEnd < minTrimSilenceMs) {
    nextEnd = durationMs;
  }
  if (nextEnd - nextStart < minKeptDurationMs) {
    return { trimStartMs: rawStart, trimEndMs: rawEnd, vadRefined: false };
  }

  return {
    trimStartMs: nextStart,
    trimEndMs: nextEnd,
    vadRefined: vadRefined && (nextStart !== rawStart || nextEnd !== rawEnd),
  };
}
