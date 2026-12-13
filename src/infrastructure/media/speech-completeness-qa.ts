import { countBurmeseSyllables } from '../../domain/language-packs/myanmar.js';
import { getLanguagePack } from '../../domain/language-packs/registry.js';
import {
  DEFAULT_SPEECH_QA_SETTINGS,
  type SegmentSpeechQaReport,
  type SubtitleCue,
  type SpeechQaSettings,
} from '../../shared/types.js';
import {
  detectEdgeSilenceForFile,
  type EdgeSilenceAnalysis,
  type EdgeSilenceTrimOptions,
} from './silence-trim.js';
import { probeVideoClip, type VideoProbeInfo } from './video-qc-concat.js';

export const BURMESE_BASELINE_SYLLABLES_PER_SEC = 4.8;

const CJK_CHAR_RE = /[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/g;

// Weak confidence is already reflected in the mean MMS score. Counting the
// same signal again as a missing cue turned a single weak ending into 100% loss.
export function unalignedTailRatio(
  cues: ReadonlyArray<Pick<SubtitleCue, 'startMs' | 'endMs' | 'qa'>>,
): number | null {
  if (!cues.length) return null;
  const tail = cues.slice(-Math.ceil(cues.length / 2));
  const missing = tail.filter(cue =>
    cue.endMs <= cue.startMs ||
    cue.qa?.flags.some(flag => flag === 'unaligned' || flag === 'empty_align'),
  );
  return Number((missing.length / tail.length).toFixed(4));
}

export interface SpeechCompletenessMetricsInput {
  scriptText: string;
  languageId?: string;
  targetDurationSec: number;
  appliedDurationSec?: number | null;
  clipDurationMs: number;
  speechOnsetMs: number | null;
  speechOffsetMs: number | null;
  trailingSilenceMs: number;
  vadSpeechMs?: number | null;
  lastVadSpeechEndMs?: number | null;
  hasVad: boolean;
  alignmentConfidence?: number | null;
  unalignedTrailingRatio?: number | null;
  evaluatedAt?: number;
}

export interface ExtractEdgeSilenceMetricsOptions {
  ffmpegPath?: string;
  ffprobePath?: string;
  silenceOptions?: EdgeSilenceTrimOptions;
  signal?: AbortSignal;
}

export interface ExtractedEdgeSilenceMetrics {
  clipDurationMs: number;
  hasAudio: boolean;
  hasSpeech: boolean;
  speechOnsetMs: number | null;
  speechOffsetMs: number | null;
  trailingSilenceMs: number;
  trimStartMs: number;
  trimEndMs: number;
  trimmedHeadMs: number;
  trimmedTailMs: number;
  probe: VideoProbeInfo;
  silence: EdgeSilenceAnalysis | null;
}

function isBurmeseLanguage(languageId?: string): boolean {
  const norm = String(languageId ?? 'my').trim().toLowerCase();
  return !norm || norm === 'my' || norm.startsWith('my-') || norm.startsWith('my_');
}

/** Strip pictographs only from the QA input. Keep original prompts and subtitles. */
export function speechReviewText(text: string): string {
  return text.replace(/[#*0-9]\uFE0F?\u20E3|[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\uFE0F\u200D]/gu, '').trim();
}

function computeExpectedSpeechProfile(
  scriptText: string,
  languageId?: string,
): { syllableCount: number; expectedSpeechMs: number } {
  const text = speechReviewText(scriptText);
  if (!text) {
    return { syllableCount: 0, expectedSpeechMs: 0 };
  }

  if (isBurmeseLanguage(languageId)) {
    const syllableCount = Math.max(0, countBurmeseSyllables(text));
    const expectedSpeechMs =
      syllableCount > 0
        ? Math.round((syllableCount / BURMESE_BASELINE_SYLLABLES_PER_SEC) * 1000)
        : 0;
    return { syllableCount, expectedSpeechMs };
  }

  const pack = getLanguagePack(languageId);
  const wordOrUnitCount = Math.max(0, pack.countUnits(text));
  const cjkChars = text.match(CJK_CHAR_RE)?.length ?? 0;
  if (cjkChars >= 6 && wordOrUnitCount <= 2) {
    return {
      syllableCount: cjkChars,
      expectedSpeechMs: Math.round((cjkChars / 4.2) * 1000),
    };
  }

  const baselineRate = Math.max(1, pack.defaultSyllablesPerSec || 2.8);
  return {
    syllableCount: wordOrUnitCount,
    expectedSpeechMs:
      wordOrUnitCount > 0 ? Math.round((wordOrUnitCount / baselineRate) * 1000) : 0,
  };
}

function clampNonNegInt(value: number | null | undefined, fallback = 0): number {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.round(value));
}

function clampUnitInterval(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return null;
  }
  return Math.min(1, Math.max(0, Number(value.toFixed(4))));
}

function buildDiagnosticSummary(params: {
  status: SegmentSpeechQaReport['status'];
  reasonCodes: string[];
  activeSpeechMs: number;
  expectedSpeechMs: number;
  speechCoverageRatio: number;
  effectiveTrailingGapMs: number;
  clipDurationMs: number;
  targetDurationSec: number;
  alignmentConfidence: number | null;
  unalignedTrailingRatio: number | null;
}): string {
  const pct = Math.round(params.speechCoverageRatio * 100);
  const tailPct =
    params.unalignedTrailingRatio !== null
      ? Math.round(params.unalignedTrailingRatio * 100)
      : null;
  if (params.status === 'missing_speech') {
    return `未检测到有效人声（有效语音 ${params.activeSpeechMs}ms，预期约 ${params.expectedSpeechMs}ms），疑似静音或整句漏读`;
  }
  if (params.status === 'truncated') {
    const details: string[] = [];
    if (params.reasonCodes.includes('speech_cutoff_at_eof')) {
      details.push(`句尾贴近结束（余量 ${params.effectiveTrailingGapMs}ms）`);
    }
    if (params.reasonCodes.includes('duration_shortfall_cutoff')) {
      details.push(
        `实际时长 ${params.clipDurationMs}ms 短于目标 ${Math.round(params.targetDurationSec * 1000)}ms`,
      );
    }
    if (params.reasonCodes.includes('low_speech_coverage')) {
      details.push(`语音时长比仅 ${pct}%`);
    }
    if (
      params.reasonCodes.includes('low_alignment_confidence') &&
      params.alignmentConfidence !== null
    ) {
      details.push(`MMS 对齐置信度 ${params.alignmentConfidence.toFixed(2)}`);
    }
    if (params.reasonCodes.includes('trailing_speech_unaligned') && tailPct !== null) {
      details.push(`尾部未对齐 ${tailPct}%`);
    }
    return `疑似少读半句或句尾截断：${details.join('，') || `时长比 ${pct}%`}`;
  }
  if (params.status === 'warn') {
    if (params.reasonCodes.includes('low_speech_coverage')) {
      return `有效语音偏短（时长比 ${pct}%），未确认漏读，保留原片供复听`;
    }
    if (
      params.reasonCodes.includes('low_alignment_confidence') ||
      params.reasonCodes.includes('moderate_alignment_confidence') ||
      params.reasonCodes.includes('trailing_speech_unaligned')
    ) {
      const confStr =
        params.alignmentConfidence !== null ? params.alignmentConfidence.toFixed(2) : '-';
      return `语音对齐置信度偏低，建议复听（MMS 置信度 ${confStr}${tailPct !== null ? `，尾部未对齐 ${tailPct}%` : ''}）`;
    }
    if (params.reasonCodes.includes('fast_speaker_marginal_coverage')) {
      return `语速较快但对齐置信度高 (${params.alignmentConfidence?.toFixed(2) ?? '-'})，判定通过并保留关注（时长比 ${pct}%）`;
    }
    return `语音基本完整，存在边界提示（时长比 ${pct}%，句尾余量 ${params.effectiveTrailingGapMs}ms）`;
  }
  return `语音完整（有效语音 ${params.activeSpeechMs}ms / 预期 ${params.expectedSpeechMs}ms，时长比 ${pct}%）`;
}

/**
 * Pure, ONNX-free speech-completeness evaluator combining FFmpeg silence-envelope
 * metrics with optional Silero VAD & MMS-FA signals collected out-of-process.
 */
export function evaluateSpeechCompletenessFromMetrics(
  metrics: SpeechCompletenessMetricsInput,
  settings?: Partial<SpeechQaSettings>,
): SegmentSpeechQaReport {
  const cfg: SpeechQaSettings = {
    ...DEFAULT_SPEECH_QA_SETTINGS,
    ...settings,
  };
  const evaluatedAt =
    metrics.evaluatedAt !== undefined && Number.isFinite(metrics.evaluatedAt)
      ? Math.max(0, Math.round(metrics.evaluatedAt))
      : Date.now();

  const { syllableCount, expectedSpeechMs } = computeExpectedSpeechProfile(
    metrics.scriptText,
    metrics.languageId,
  );
  const isBurmese = isBurmeseLanguage(metrics.languageId);

  const clipDurationMs = clampNonNegInt(metrics.clipDurationMs);
  const speechOnsetMs =
    metrics.speechOnsetMs !== null &&
    metrics.speechOnsetMs !== undefined &&
    Number.isFinite(metrics.speechOnsetMs)
      ? Math.max(0, Math.round(metrics.speechOnsetMs))
      : null;
  const speechOffsetMs =
    metrics.speechOffsetMs !== null &&
    metrics.speechOffsetMs !== undefined &&
    Number.isFinite(metrics.speechOffsetMs)
      ? Math.max(0, Math.round(metrics.speechOffsetMs))
      : null;
  const trailingSilenceMs = clampNonNegInt(metrics.trailingSilenceMs);
  const hasVad = Boolean(metrics.hasVad);

  const activeSpeechMs =
    hasVad &&
    metrics.vadSpeechMs !== null &&
    metrics.vadSpeechMs !== undefined &&
    Number.isFinite(metrics.vadSpeechMs)
      ? Math.max(0, Math.round(metrics.vadSpeechMs))
      : speechOnsetMs !== null && speechOffsetMs !== null
        ? Math.max(0, speechOffsetMs - speechOnsetMs)
        : 0;

  const trailingVadGapMs =
    hasVad &&
    metrics.lastVadSpeechEndMs !== null &&
    metrics.lastVadSpeechEndMs !== undefined &&
    Number.isFinite(metrics.lastVadSpeechEndMs)
      ? Math.max(0, clipDurationMs - Math.round(metrics.lastVadSpeechEndMs))
      : null;

  const rawCoverageRatio =
    expectedSpeechMs > 0 ? activeSpeechMs / Math.max(1, expectedSpeechMs) : 1;
  const speechCoverageRatio = Number(Math.max(0, rawCoverageRatio).toFixed(4));

  const alignmentConfidence = clampUnitInterval(metrics.alignmentConfidence);
  const unalignedTrailingRatio = clampUnitInterval(metrics.unalignedTrailingRatio);

  const targetDurationSec = Number.isFinite(metrics.targetDurationSec)
    ? Math.max(0, metrics.targetDurationSec)
    : 0;
  const targetDurationMs = targetDurationSec * 1000;
  const effectiveTrailingGapMs = trailingVadGapMs ?? trailingSilenceMs;

  const failReasons: string[] = [];
  const warnReasons: string[] = [];

  // Rule 1: Missing or silent speech track when script requires speech
  if (syllableCount >= 1 && activeSpeechMs < 350) {
    failReasons.push('no_speech_detected');
  }

  // Fast-speaker high-confidence guard (prevents false-positive retries when MMS alignment
  // confirms full delivery inside target duration).
  const isFastSpeakerHighConfidence =
    alignmentConfidence !== null &&
    alignmentConfidence >= 0.78 &&
    (unalignedTrailingRatio ?? 0) <= 0.15 &&
    clipDurationMs >= targetDurationMs - 1200;

  const hasEofContact =
    effectiveTrailingGapMs <= cfg.eofCutoffGapMs &&
    trailingSilenceMs <= cfg.eofCutoffGapMs;

  // Rule 2: Speech runs straight into EOF with insufficient coverage or clamped 6s render
  if (
    hasEofContact &&
    (rawCoverageRatio < 0.72 ||
      (targetDurationSec >= 7 && clipDurationMs <= 6300 && syllableCount >= 26) ||
      (rawCoverageRatio < 0.85 &&
        (alignmentConfidence === null ||
          alignmentConfidence < 0.78 ||
          (unalignedTrailingRatio ?? 0) > 0.15)))
  ) {
    failReasons.push('speech_cutoff_at_eof');
  }

  // Rule 3: Substantially low speech coverage ("少读半句")
  if (syllableCount >= 8 && rawCoverageRatio < cfg.minSpeechCoverageRatio) {
    // Do not equate a brief pause or faster delivery with a missing sentence.
    const missingTail = unalignedTrailingRatio !== null && unalignedTrailingRatio >= 0.25;
    const shortEnvelope = speechOnsetMs !== null && speechOffsetMs !== null &&
      speechOffsetMs - speechOnsetMs < expectedSpeechMs * 0.5;
    (hasEofContact || (rawCoverageRatio < 0.52 && (shortEnvelope || missingTail))
      ? failReasons : warnReasons).push('low_speech_coverage');
  }

  if (isBurmese && syllableCount >= 8 && alignmentConfidence !== null &&
      alignmentConfidence < cfg.minMmsConfidence) {
    warnReasons.push('low_alignment_confidence');
  }

  // Rule 4b: Trailing half-clause failed to align cleanly (strong signal of misread/substituted ending)
  if (
    isBurmese &&
    syllableCount >= 8 &&
    unalignedTrailingRatio !== null &&
    unalignedTrailingRatio >= 0.75 &&
    (alignmentConfidence === null || alignmentConfidence < 0.62)
  ) {
    warnReasons.push('trailing_speech_unaligned');
  }

  // Rule 5: Severe duration shortfall vs target (>= 7s) coupled with tight EOF or low coverage
  if (
    targetDurationSec >= 7 &&
    clipDurationMs < targetDurationMs - 1500 &&
    (effectiveTrailingGapMs <= 200 || rawCoverageRatio < 0.82)
  ) {
    (effectiveTrailingGapMs <= 200 && rawCoverageRatio < 0.85 ? failReasons : warnReasons)
      .push('duration_shortfall_cutoff');
  }

  // A short render or imperfect pronunciation alone does not demonstrate missing audio.
  if (isFastSpeakerHighConfidence && !failReasons.includes('no_speech_detected')) {
    if (failReasons.length) warnReasons.push('fast_speaker_marginal_coverage');
    failReasons.length = 0;
  }
  // Borderline non-critical warnings (only when no truncation/missing rule triggered)
  if (failReasons.length === 0 && warnReasons.length === 0) {
    if (
      isBurmese &&
      syllableCount >= 8 &&
      alignmentConfidence !== null &&
      alignmentConfidence < Math.max(cfg.minMmsConfidence + 0.13, 0.68) &&
      (unalignedTrailingRatio !== 0 || rawCoverageRatio < 0.85 || hasEofContact || !hasVad)
    ) {
      warnReasons.push('moderate_alignment_confidence');
    } else if (
      isBurmese &&
      syllableCount >= 8 &&
      unalignedTrailingRatio !== null &&
      unalignedTrailingRatio >= 0.5
    ) {
      warnReasons.push('trailing_speech_unaligned');
    } else if (
      isFastSpeakerHighConfidence &&
      (rawCoverageRatio < 0.85 || hasEofContact)
    ) {
      warnReasons.push('fast_speaker_marginal_coverage');
    } else if (
      syllableCount >= 8 &&
      rawCoverageRatio >= cfg.minSpeechCoverageRatio &&
      rawCoverageRatio < 0.68
    ) {
      warnReasons.push('borderline_speech_coverage');
    } else if (
      metrics.appliedDurationSec !== null &&
      metrics.appliedDurationSec !== undefined &&
      Number.isFinite(metrics.appliedDurationSec) &&
      targetDurationSec >= 7 &&
      metrics.appliedDurationSec < targetDurationSec
    ) {
      warnReasons.push('applied_duration_clamped');
    }
  }

  let status: SegmentSpeechQaReport['status'];
  let passed: boolean;
  let severity: SegmentSpeechQaReport['severity'];
  let reasonCodes: string[];

  if (failReasons.length > 0) {
    status = failReasons.includes('no_speech_detected')
      ? 'missing_speech'
      : 'truncated';
    passed = false;
    severity = 'fail';
    reasonCodes = [...failReasons, ...warnReasons];
  } else if (warnReasons.length > 0) {
    status = 'warn';
    passed = true;
    severity = 'warn';
    reasonCodes = warnReasons;
  } else {
    status = 'passed';
    passed = true;
    severity = 'ok';
    reasonCodes = [];
  }

  const summary = buildDiagnosticSummary({
    status,
    reasonCodes,
    activeSpeechMs,
    expectedSpeechMs,
    speechCoverageRatio,
    effectiveTrailingGapMs,
    clipDurationMs,
    targetDurationSec,
    alignmentConfidence,
    unalignedTrailingRatio,
  });

  return {
    status,
    passed,
    severity,
    reasonCodes,
    summary,
    clipDurationMs,
    activeSpeechMs,
    expectedSpeechMs,
    speechCoverageRatio,
    speechOnsetMs,
    speechOffsetMs,
    trailingSilenceMs,
    trailingVadGapMs,
    hasVad,
    alignmentConfidence,
    unalignedTrailingRatio,
    syllableCount,
    evaluatedAt,
  };
}

/**
 * Extract FFmpeg/ffprobe-only audio envelope & edge-silence metrics for a clip.
 * Safe to run inside Electron main process (zero ONNX dependencies).
 */
export async function extractEdgeSilenceMetrics(
  filePath: string,
  options: ExtractEdgeSilenceMetricsOptions = {},
): Promise<ExtractedEdgeSilenceMetrics> {
  const probe = await probeVideoClip(filePath, options.ffprobePath, {
    ffmpegPath: options.ffmpegPath,
    signal: options.signal,
  });

  if (!probe.hasAudio) {
    const clipDurationMs = Math.max(0, Math.round(probe.durationMs));
    return {
      clipDurationMs,
      hasAudio: false,
      hasSpeech: false,
      speechOnsetMs: null,
      speechOffsetMs: null,
      trailingSilenceMs: clipDurationMs,
      trimStartMs: 0,
      trimEndMs: clipDurationMs,
      trimmedHeadMs: 0,
      trimmedTailMs: 0,
      probe,
      silence: null,
    };
  }

  const silence = await detectEdgeSilenceForFile(
    filePath,
    options.ffmpegPath,
    options.silenceOptions,
    options.signal,
  );
  const clipDurationMs =
    probe.durationMs > 0 ? Math.round(probe.durationMs) : silence.durationMs;

  if (!silence.hasSpeech) {
    return {
      clipDurationMs,
      hasAudio: true,
      hasSpeech: false,
      speechOnsetMs: null,
      speechOffsetMs: null,
      trailingSilenceMs: clipDurationMs,
      trimStartMs: 0,
      trimEndMs: clipDurationMs,
      trimmedHeadMs: 0,
      trimmedTailMs: 0,
      probe,
      silence,
    };
  }

  const speechOnsetMs = Math.max(0, Math.min(clipDurationMs, silence.speechOnsetMs));
  const speechOffsetMs = Math.max(
    speechOnsetMs,
    Math.min(clipDurationMs, silence.speechOffsetMs),
  );
  const trailingSilenceMs = Math.max(0, clipDurationMs - speechOffsetMs);

  return {
    clipDurationMs,
    hasAudio: true,
    hasSpeech: true,
    speechOnsetMs,
    speechOffsetMs,
    trailingSilenceMs,
    trimStartMs: Math.max(0, Math.min(clipDurationMs, silence.trimStartMs)),
    trimEndMs: Math.max(0, Math.min(clipDurationMs, silence.trimEndMs)),
    trimmedHeadMs: silence.trimmedHeadMs,
    trimmedTailMs: silence.trimmedTailMs,
    probe,
    silence,
  };
}
