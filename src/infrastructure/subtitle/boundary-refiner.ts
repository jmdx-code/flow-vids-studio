import type { LanguagePack } from '../../domain/language-packs/types.js';
import type { AlignmentSettings, CueQa, CueQaFlag, SubtitleCue } from '../../shared/types.js';
import type { RmsFrames } from './ffmpeg-audio.js';
import type { RawAlignedCue } from './mms-aligner.js';
import type { SileroVadResult } from './silero-vad.js';

export interface BoundaryRefinerAudioContext {
  durationMs: number;
  rms?: RmsFrames;
  vad?: SileroVadResult;
}

export interface CueAcousticDiagnostic {
  index: number;
  rawStartMs: number;
  rawEndMs: number;
  score: number;
  silenceRatio: number;
  startVadDeltaMs: number | null;
  endVadDeltaMs: number | null;
}

export interface RefinedBoundariesResult {
  cues: SubtitleCue[];
  diagnostics: CueAcousticDiagnostic[];
}

export interface BoundaryRefinerOptions {
  countUnits?: (text: string) => number;
}

const TAIL_PRONUNCIATION_SCAN_MS = 60;
const MIN_CUE_DURATION_MS = 80;
const MAX_PAREN_SPEECH_PAUSE_MS = 2200;
const MAX_PAREN_TOUCHING_PAUSE_MS = 1500;
const MIN_STANDALONE_PAREN_SPEECH_MS = 200;
const MIN_TOUCHING_PAREN_SPEECH_MS = 350;
const MAX_PAREN_EXTENSION_MS = 10_000;

interface TimeInterval {
  startMs: number;
  endMs: number;
}

function defaultCountUnits(text: string): number {
  const cleaned = String(text ?? '').trim();
  if (!cleaned) return 0;
  const words = cleaned.split(/\s+/).filter(Boolean);
  return words.length > 0 ? words.length : [...cleaned].length;
}

function collectSpeechSegments(
  audio: BoundaryRefinerAudioContext,
  energyThresh: number,
): TimeInterval[] {
  // Prefer Silero VAD islands whenever VAD ran so low-energy background music never triggers false extension
  if (audio.vad) {
    return [...audio.vad.speechIslands].sort((a, b) => a.startMs - b.startMs);
  }

  const rmsLinear = audio.rms?.rmsLinear;
  const frameMs = audio.rms?.strideMs ?? 20;
  if (!rmsLinear || rmsLinear.length === 0) {
    return [];
  }

  const raw: TimeInterval[] = [];
  let active = false;
  let startIdx = 0;
  for (let f = 0; f < rmsLinear.length; f++) {
    const isSpeech = (rmsLinear[f] ?? 0) >= energyThresh;
    if (!active && isSpeech) {
      active = true;
      startIdx = f;
    } else if (active && !isSpeech) {
      active = false;
      raw.push({
        startMs: Math.round(startIdx * frameMs),
        endMs: Math.round(f * frameMs),
      });
    }
  }
  if (active) {
    raw.push({
      startMs: Math.round(startIdx * frameMs),
      endMs: Math.round(rmsLinear.length * frameMs),
    });
  }

  const merged: TimeInterval[] = [];
  for (const seg of raw) {
    const last = merged[merged.length - 1];
    if (last && seg.startMs - last.endMs <= 120) {
      last.endMs = seg.endMs;
    } else {
      merged.push({ ...seg });
    }
  }
  return merged.filter((seg) => seg.endMs - seg.startMs >= 80);
}

function resolveSpokenParenTailEndMs(
  baseEndMs: number,
  maxAllowedEndMs: number,
  speechSegments: ReadonlyArray<TimeInterval>,
): number {
  if (maxAllowedEndMs <= baseEndMs || speechSegments.length === 0) {
    return baseEndMs;
  }

  const hardLimitMs = Math.min(maxAllowedEndMs, baseEndMs + MAX_PAREN_EXTENSION_MS);
  let curEnd = baseEndMs;

  for (const seg of speechSegments) {
    if (seg.endMs <= curEnd) continue;
    if (seg.startMs >= hardLimitMs) break;

    const gap = Math.max(0, seg.startMs - curEnd);
    const touchesNext = seg.endMs > maxAllowedEndMs;
    const maxPause = touchesNext
      ? MAX_PAREN_TOUCHING_PAUSE_MS
      : MAX_PAREN_SPEECH_PAUSE_MS;
    if (gap > maxPause) {
      break;
    }

    const clippedStart = Math.max(curEnd, seg.startMs);
    const clippedEnd = Math.min(hardLimitMs, seg.endMs);
    const clippedDur = clippedEnd - clippedStart;
    const minDur = touchesNext
      ? MIN_TOUCHING_PAREN_SPEECH_MS
      : MIN_STANDALONE_PAREN_SPEECH_MS;

    if (clippedDur < minDur) {
      if (touchesNext) {
        break;
      }
      continue;
    }

    curEnd = clippedEnd;
  }

  return curEnd;
}

function resolveSpokenParenLeadStartMs(
  baseStartMs: number,
  minAllowedStartMs: number,
  speechSegments: ReadonlyArray<TimeInterval>,
): number {
  if (minAllowedStartMs >= baseStartMs || speechSegments.length === 0) {
    return baseStartMs;
  }

  const hardMinMs = Math.max(minAllowedStartMs, baseStartMs - MAX_PAREN_EXTENSION_MS);
  let curStart = baseStartMs;

  for (let i = speechSegments.length - 1; i >= 0; i--) {
    const seg = speechSegments[i];
    if (!seg) continue;
    if (seg.startMs >= curStart) continue;
    if (seg.endMs <= hardMinMs) break;

    const gap = Math.max(0, curStart - seg.endMs);
    const touchesPrev = seg.startMs < minAllowedStartMs;
    const maxPause = touchesPrev
      ? MAX_PAREN_TOUCHING_PAUSE_MS
      : MAX_PAREN_SPEECH_PAUSE_MS;
    if (gap > maxPause) {
      break;
    }

    const clippedStart = Math.max(hardMinMs, seg.startMs);
    const clippedEnd = Math.min(curStart, seg.endMs);
    const clippedDur = clippedEnd - clippedStart;
    const minDur = touchesPrev
      ? MIN_TOUCHING_PAREN_SPEECH_MS
      : MIN_STANDALONE_PAREN_SPEECH_MS;

    if (clippedDur < minDur) {
      if (touchesPrev) {
        break;
      }
      continue;
    }

    curStart = clippedStart;
  }

  return curStart;
}

function computeNoiseFloor(rmsLinear?: Float32Array): number {
  if (!rmsLinear || rmsLinear.length === 0) return 0.006;
  const sorted = Float32Array.from(rmsLinear).sort();
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.15));
  const p15 = sorted[idx] ?? 0.006;
  return Math.min(0.03, Math.max(0.002, p15));
}

function isFrameActive(
  frameIdx: number,
  rmsLinear: Float32Array | undefined,
  speechProb20ms: Float32Array | undefined,
  energyThresh: number,
  vadThresh: number,
): boolean {
  const rmsVal = rmsLinear?.[frameIdx] ?? 0;
  const vadVal = speechProb20ms?.[frameIdx] ?? 0;
  return rmsVal >= energyThresh || vadVal >= vadThresh;
}

function resolveOnsetStartMs(
  rawStartMs: number,
  minAllowedStartMs: number,
  onsetBacktrackMs: number,
  frameMs: number,
  rmsLinear: Float32Array | undefined,
  speechProb20ms: Float32Array | undefined,
  energyThresh: number,
): number {
  const safeRawStart = Math.max(minAllowedStartMs, rawStartMs);
  if (onsetBacktrackMs <= 0) {
    return safeRawStart;
  }

  const windowMinMs = Math.max(minAllowedStartMs, safeRawStart - onsetBacktrackMs);
  if (!rmsLinear && !speechProb20ms) {
    return windowMinMs;
  }

  const totalFrames = Math.max(rmsLinear?.length ?? 0, speechProb20ms?.length ?? 0);
  if (totalFrames === 0) {
    return windowMinMs;
  }

  const startFrame = Math.min(totalFrames - 1, Math.max(0, Math.floor(safeRawStart / frameMs)));
  const minFrame = Math.min(startFrame, Math.max(0, Math.floor(windowMinMs / frameMs)));

  let earliestActiveFrame = startFrame;
  let consecutiveSilent = 0;
  let seenActive = false;

  for (let f = startFrame; f >= minFrame; f--) {
    if (isFrameActive(f, rmsLinear, speechProb20ms, energyThresh, 0.3)) {
      earliestActiveFrame = f;
      consecutiveSilent = 0;
      seenActive = true;
    } else if (seenActive) {
      break;
    } else {
      consecutiveSilent++;
      if (consecutiveSilent > 1) {
        break;
      }
    }
  }

  const backtrackedMs = Math.round(earliestActiveFrame * frameMs);
  return Math.max(windowMinMs, Math.min(safeRawStart, backtrackedMs));
}

function resolveAcousticTailEndMs(
  rawEndMs: number,
  maxAllowedEndMs: number,
  frameMs: number,
  rmsLinear: Float32Array | undefined,
  speechProb20ms: Float32Array | undefined,
  energyThresh: number,
): number {
  const safeRawEnd = Math.min(maxAllowedEndMs, rawEndMs);
  const scanLimitMs = Math.min(maxAllowedEndMs, safeRawEnd + TAIL_PRONUNCIATION_SCAN_MS);
  if (!rmsLinear && !speechProb20ms) {
    return safeRawEnd;
  }

  const totalFrames = Math.max(rmsLinear?.length ?? 0, speechProb20ms?.length ?? 0);
  if (totalFrames === 0) {
    return safeRawEnd;
  }

  const endFrame = Math.min(totalFrames - 1, Math.max(0, Math.floor(safeRawEnd / frameMs)));
  const maxFrame = Math.min(totalFrames - 1, Math.max(endFrame, Math.ceil(scanLimitMs / frameMs)));

  let latestActiveFrame = endFrame;
  for (let f = endFrame; f <= maxFrame; f++) {
    if (isFrameActive(f, rmsLinear, speechProb20ms, energyThresh, 0.3)) {
      latestActiveFrame = f + 1;
    } else {
      break;
    }
  }

  const extendedMs = Math.round(latestActiveFrame * frameMs);
  return Math.min(scanLimitMs, Math.max(safeRawEnd, extendedMs));
}

function evaluateCueQa(
  cue: RawAlignedCue,
  finalStartMs: number,
  finalEndMs: number,
  prevEndMs: number | null,
  audio: BoundaryRefinerAudioContext,
  countUnits: (text: string) => number,
): { qa: CueQa; confidence: number; diagnostic: CueAcousticDiagnostic } {
  const speechProb = audio.vad?.speechProb20ms;
  const islands = audio.vad?.speechIslands ?? [];
  const frameMs = audio.vad?.frameMs ?? audio.rms?.strideMs ?? 20;

  const hasRawAlign = cue.rawEndMs > cue.rawStartMs && cue.score > -50;
  const hasAlignText = cue.alignText.trim().length > 0 && cue.romanText.trim().length > 0;

  let silenceRatio = 0;
  if (hasRawAlign && speechProb && speechProb.length > 0) {
    const startF = Math.max(0, Math.min(speechProb.length - 1, Math.floor(cue.rawStartMs / frameMs)));
    const endF = Math.max(startF + 1, Math.min(speechProb.length, Math.ceil(cue.rawEndMs / frameMs)));
    let silentFrames = 0;
    const totalFrames = Math.max(1, endF - startF);
    for (let f = startF; f < endF; f++) {
      if ((speechProb[f] ?? 0) < 0.25) {
        silentFrames++;
      }
    }
    silenceRatio = silentFrames / totalFrames;
  }

  let nearestStartDelta: number | null = null;
  let nearestEndDelta: number | null = null;
  if (hasRawAlign && islands.length > 0) {
    let bestStartDist = Infinity;
    let bestEndDist = Infinity;
    for (const isl of islands) {
      const dStart = cue.rawStartMs - isl.startMs;
      if (Math.abs(dStart) < bestStartDist) {
        bestStartDist = Math.abs(dStart);
        nearestStartDelta = dStart;
      }
      const dEnd = cue.rawEndMs - isl.endMs;
      if (Math.abs(dEnd) < bestEndDist) {
        bestEndDist = Math.abs(dEnd);
        nearestEndDelta = dEnd;
      }
    }
  }

  const subtitleDurationMs = Math.max(0, finalEndMs - finalStartMs);
  const acousticDurationMs = hasRawAlign
    ? Math.max(50, cue.rawEndMs - cue.rawStartMs)
    : Math.max(50, subtitleDurationMs);
  const syllableCount = Math.max(0, Math.round(countUnits(cue.alignText || cue.displayText)));
  const syllablesPerSec = Number(((syllableCount * 1000) / acousticDurationMs).toFixed(2));
  const charCount = [...cue.displayText].length;

  const confidence = hasRawAlign
    ? Math.min(1, Math.max(0, Number(Math.exp(cue.score).toFixed(4))))
    : 0;

  const flags: CueQaFlag[] = [];
  if (!hasAlignText) {
    flags.push('empty_align');
  }
  if (!hasRawAlign) {
    flags.push('unaligned');
  }
  if (prevEndMs !== null && finalStartMs < prevEndMs) {
    flags.push('overlap');
  }
  if (subtitleDurationMs < 250) {
    flags.push('too_short');
  }
  if (subtitleDurationMs > 8000) {
    flags.push('too_long');
  }
  if (hasRawAlign && syllableCount > 0) {
    if (syllablesPerSec > 13.0) {
      flags.push('too_fast');
    } else if (syllablesPerSec < 1.5) {
      flags.push('too_slow');
    }
  }

  const farFromVad =
    nearestStartDelta !== null && Math.abs(nearestStartDelta) > 650 && cue.score < -2.2;
  if (hasRawAlign && (cue.score < -3.5 || silenceRatio > 0.45 || farFromVad)) {
    flags.push('low_confidence');
  }

  let severity: 'ok' | 'warn' | 'error' = 'ok';
  if (
    flags.includes('unaligned') ||
    flags.includes('overlap') ||
    (hasRawAlign && (cue.score < -5.0 || silenceRatio > 0.65)) ||
    flags.length >= 2
  ) {
    severity = 'error';
  } else if (flags.length === 1) {
    severity = 'warn';
  }

  return {
    confidence,
    qa: {
      syllablesPerSec,
      durationMs: subtitleDurationMs,
      charCount,
      syllableCount,
      confidence,
      flags,
      severity,
    },
    diagnostic: {
      index: cue.index,
      rawStartMs: cue.rawStartMs,
      rawEndMs: cue.rawEndMs,
      score: cue.score,
      silenceRatio: Number(silenceRatio.toFixed(3)),
      startVadDeltaMs: nearestStartDelta,
      endVadDeltaMs: nearestEndDelta,
    },
  };
}

/**
 * Refine raw acoustic [rawStartMs, rawEndMs] intervals into subtitle-ready, non-overlapping
 * SubtitleCue items per AlignmentSettings, and evaluate the 4-metric acoustic QA gate.
 */
export function refineAlignmentBoundaries(
  rawCues: ReadonlyArray<RawAlignedCue>,
  audio: BoundaryRefinerAudioContext,
  settings: AlignmentSettings,
  options?: BoundaryRefinerOptions | Pick<LanguagePack, 'countUnits'>,
): RefinedBoundariesResult {
  if (rawCues.length === 0) {
    return { cues: [], diagnostics: [] };
  }

  const countUnits = options?.countUnits ?? defaultCountUnits;
  const durationMs = Math.max(0, Math.round(audio.durationMs));
  const minGapMs = Math.max(0, Math.round(settings.minGapMs));
  const onsetBacktrackMs = Math.max(0, Math.round(settings.onsetBacktrackMs));
  const tailHoldMs = Math.max(0, Math.round(settings.tailHoldMs));
  const bridgeGapMs = Math.max(0, Math.round(settings.bridgeGapMs));

  const rmsLinear = audio.rms?.rmsLinear;
  const speechProb20ms = audio.vad?.speechProb20ms;
  const frameMs = audio.vad?.frameMs ?? audio.rms?.strideMs ?? 20;
  const noiseFloor = computeNoiseFloor(rmsLinear);
  const energyThresh = Math.max(noiseFloor * 1.6, 0.008);
  const speechSegments = collectSpeechSegments(audio, energyThresh);

  // Pre-fill placeholders for unaligned cues so every cue sits monotonically in [0, durationMs]
  const workingRaw = rawCues.map((c) => ({ ...c }));
  for (let i = 0; i < workingRaw.length; i++) {
    const cur = workingRaw[i];
    if (!cur) continue;
    const isUnaligned = cur.rawEndMs <= cur.rawStartMs || cur.score <= -50;
    if (!isUnaligned) continue;

    const prevEnd = i > 0 ? (workingRaw[i - 1]?.rawEndMs ?? 0) : 0;
    let nextStart = durationMs;
    for (let j = i + 1; j < workingRaw.length; j++) {
      const candidate = workingRaw[j];
      if (candidate && candidate.rawEndMs > candidate.rawStartMs && candidate.score > -50) {
        nextStart = candidate.rawStartMs;
        break;
      }
    }
    const slotStart = Math.min(durationMs, prevEnd + minGapMs);
    const slotEnd = Math.min(
      durationMs,
      Math.max(slotStart + MIN_CUE_DURATION_MS, nextStart - minGapMs),
    );
    cur.rawStartMs = slotStart;
    cur.rawEndMs = Math.max(slotStart, slotEnd);
  }

  // Pass 1: Onset backtrack (scan backward up to onsetBacktrackMs on RMS/VAD rise, never intruding into prev speech)
  const refinedStarts = new Array<number>(workingRaw.length).fill(0);
  for (let i = 0; i < workingRaw.length; i++) {
    const cur = workingRaw[i];
    if (!cur) continue;
    const prevRawEnd = i > 0 ? (workingRaw[i - 1]?.rawEndMs ?? 0) : 0;
    const minAllowedStart = i > 0 ? prevRawEnd + minGapMs : 0;

    if (cur.rawStartMs < minAllowedStart && i > 0) {
      const mid = Math.round((prevRawEnd + cur.rawStartMs) / 2);
      refinedStarts[i] = Math.max(0, Math.min(durationMs, mid + Math.ceil(minGapMs / 2)));
    } else {
      let startMs = Math.min(
        durationMs,
        resolveOnsetStartMs(
          cur.rawStartMs,
          minAllowedStart,
          onsetBacktrackMs,
          frameMs,
          rmsLinear,
          speechProb20ms,
          energyThresh,
        ),
      );
      if (
        cur.hasIgnoredLeadingParen &&
        cur.rawEndMs > cur.rawStartMs &&
        cur.score > -50
      ) {
        const leadMinStart =
          i > 0
            ? Math.min(startMs, prevRawEnd + TAIL_PRONUNCIATION_SCAN_MS + minGapMs)
            : 0;
        startMs = resolveSpokenParenLeadStartMs(
          startMs,
          leadMinStart,
          speechSegments,
        );
      }
      refinedStarts[i] = startMs;
    }
  }

  // Pass 2: Full pronunciation tail (+60ms RMS scan) + spoken paren absorption + tailHoldMs + gap bridging (<= bridgeGapMs)
  const refinedEnds = new Array<number>(workingRaw.length).fill(0);
  for (let i = 0; i < workingRaw.length; i++) {
    const cur = workingRaw[i];
    if (!cur) continue;
    const startMs = refinedStarts[i] ?? 0;
    const nextStartMs =
      i < workingRaw.length - 1 ? (refinedStarts[i + 1] ?? durationMs) : durationMs;
    const maxEndMs =
      i < workingRaw.length - 1
        ? Math.min(durationMs, nextStartMs - minGapMs)
        : durationMs;

    let acousticEndMs = resolveAcousticTailEndMs(
      cur.rawEndMs,
      maxEndMs,
      frameMs,
      rmsLinear,
      speechProb20ms,
      energyThresh,
    );

    if (
      cur.hasIgnoredTrailingParen &&
      cur.rawEndMs > cur.rawStartMs &&
      cur.score > -50
    ) {
      acousticEndMs = resolveSpokenParenTailEndMs(
        acousticEndMs,
        maxEndMs,
        speechSegments,
      );
    }

    let targetEndMs = acousticEndMs + tailHoldMs;
    if (i < workingRaw.length - 1) {
      const silenceGap = nextStartMs - acousticEndMs;
      if (silenceGap <= bridgeGapMs) {
        targetEndMs = nextStartMs - minGapMs;
      }
    }

    const clampedEnd = Math.min(targetEndMs, maxEndMs, durationMs);
    refinedEnds[i] = Math.max(startMs, clampedEnd);
  }

  // Pass 3: Strict non-overlap & bounds safety sweep
  for (let i = 0; i < workingRaw.length; i++) {
    let startMs = Math.max(0, Math.round(refinedStarts[i] ?? 0));
    let endMs = Math.min(durationMs, Math.round(refinedEnds[i] ?? startMs));

    if (i > 0) {
      const prevEnd = refinedEnds[i - 1] ?? 0;
      const minStart = prevEnd + minGapMs;
      if (startMs < minStart) {
        startMs = Math.min(durationMs, minStart);
      }
    }
    if (endMs < startMs) {
      endMs = startMs;
    }

    if (i < workingRaw.length - 1) {
      const nextStart = Math.round(refinedStarts[i + 1] ?? durationMs);
      const maxAllowedEnd = Math.min(durationMs, nextStart - minGapMs);
      if (endMs > maxAllowedEnd) {
        endMs = Math.max(startMs, maxAllowedEnd);
      }
      if (endMs > nextStart) {
        endMs = Math.max(startMs, nextStart);
      }
    }

    refinedStarts[i] = startMs;
    refinedEnds[i] = endMs;
  }

  const cues: SubtitleCue[] = [];
  const diagnostics: CueAcousticDiagnostic[] = [];

  for (let i = 0; i < rawCues.length; i++) {
    const raw = rawCues[i];
    if (!raw) continue;
    const startMs = refinedStarts[i] ?? 0;
    const endMs = refinedEnds[i] ?? startMs;
    const prevEndMs = i > 0 ? (cues[i - 1]?.endMs ?? null) : null;

    const { qa, confidence, diagnostic } = evaluateCueQa(
      raw,
      startMs,
      endMs,
      prevEndMs,
      audio,
      countUnits,
    );
    cues.push({
      id: `cue-${raw.index}`,
      index: raw.index,
      startMs,
      endMs,
      text: raw.displayText,
      alignText: raw.alignText,
      confidence,
      qa,
    });
    diagnostics.push(diagnostic);
  }

  return { cues, diagnostics };
}
