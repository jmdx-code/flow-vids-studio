import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { countBurmeseSyllables } from '../../src/domain/language-packs/myanmar.js';
import {
  evaluateSpeechCompletenessFromMetrics,
  speechReviewText,
  extractEdgeSilenceMetrics,
  unalignedTailRatio,
} from '../../src/infrastructure/media/speech-completeness-qa.js';
import { SegmentSpeechQaReportSchema } from '../../src/shared/types.js';

function buildBurmeseTextWithSyllables(targetCount: number): string {
  // 'မင်္ဂလာပါ' -> 4 Burmese syllables ('မ', 'ဂ', 'လာ', 'ပါ')
  const unit = 'မင်္ဂလာပါ';
  const singleSyllable = 'ပါ';
  const blocks = Math.floor(targetCount / 4);
  const rem = targetCount % 4;
  const parts: string[] = [];
  for (let i = 0; i < blocks; i++) {
    parts.push(unit);
  }
  for (let i = 0; i < rem; i++) {
    parts.push(singleSyllable);
  }
  const text = parts.join(' ');
  expect(countBurmeseSyllables(text)).toBe(targetCount);
  return text;
}

function resolveInstalledFfmpegPair(): { ffmpegPath: string; ffprobePath: string } | null {
  const base = path.join(
    process.env['APPDATA'] ?? path.join(os.homedir(), 'AppData', 'Roaming'),
    'Flow-Vids Studio',
    'runtime',
    'ffmpeg',
    'bin',
  );
  const ffmpegPath = path.join(base, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  const ffprobePath = path.join(base, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
  if (existsSync(ffmpegPath) && existsSync(ffprobePath)) {
    return { ffmpegPath, ffprobePath };
  }
  return null;
}

function runFfmpeg(ffmpegPath: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr}`));
    });
  });
}

describe('Speech-completeness QA evaluator & Electron ONNX isolation', () => {
  let tmpDir = '';

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-speech-qa-'));
  });

  afterAll(async () => {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('keeps src/infrastructure/media/** 100% free of onnxruntime-node, silero-vad, and mms-aligner imports', async () => {
    const mediaDir = path.resolve('src/infrastructure/media');
    for (const fileName of [
      'speech-completeness-qa.ts',
      'silence-trim.ts',
      'video-qc-concat.ts',
    ]) {
      const content = await readFile(path.join(mediaDir, fileName), 'utf8');
      expect(content).not.toMatch(/onnxruntime-node/);
      expect(content).not.toMatch(/silero-vad/);
      expect(content).not.toMatch(/mms-aligner/);
    }
  });

  it('ignores emoji sequences for speech QA without dropping Burmese marks or spoken digits', () => {
    expect(speechReviewText('👍🏽၁၂🇲🇲မင်္ဂလာပါ👩‍💻❤️ 40')).toBe('၁၂မင်္ဂလာပါ 40');
    expect(speechReviewText('🎤 1️⃣')).toBe('');
    const sample = { languageId: 'my', targetDurationSec: 8, clipDurationMs: 8000,
      speechOnsetMs: 200, speechOffsetMs: 7500, vadSpeechMs: 5000, hasVad: true, trailingSilenceMs: 500, lastVadSpeechEndMs: 7500,
      alignmentConfidence: 0.2, unalignedTrailingRatio: 0, evaluatedAt: 1 };
    const text = buildBurmeseTextWithSyllables(26);
    const withEmoji = evaluateSpeechCompletenessFromMetrics({ ...sample, scriptText: '🔥' + text + '✅' });
    expect(withEmoji).toEqual(evaluateSpeechCompletenessFromMetrics({ ...sample, scriptText: text }));
    expect(withEmoji).toMatchObject({ severity: 'warn', passed: true });
  });

  it('passes empirical healthy Burmese clips seg_001 and seg_005', () => {
    // seg_001: 8s -> 8043ms, 29 syl (expected 6444ms), VAD 5540ms (0.86), ends 6660ms (1383ms gap), MMS 0.8725
    const seg1 = evaluateSpeechCompletenessFromMetrics({
      scriptText: buildBurmeseTextWithSyllables(29),
      languageId: 'my',
      targetDurationSec: 8,
      clipDurationMs: 8043,
      speechOnsetMs: 1040,
      speechOffsetMs: 6660,
      trailingSilenceMs: 1383,
      vadSpeechMs: 5540,
      lastVadSpeechEndMs: 6660,
      hasVad: true,
      alignmentConfidence: 0.8725,
      unalignedTrailingRatio: 0.04,
      evaluatedAt: 1000,
    });
    expect(SegmentSpeechQaReportSchema.safeParse(seg1).success).toBe(true);
    expect(seg1.passed).toBe(true);
    expect(seg1.status).toBe('passed');
    expect(seg1.severity).toBe('ok');
    expect(seg1.reasonCodes).toEqual([]);
    expect(seg1.speechCoverageRatio).toBeCloseTo(0.92, 2);

    // seg_005: 6s -> 6037ms, 25 syl (expected 5556ms), VAD 5020ms (0.90), ends 5900ms (137ms gap), MMS 0.8776
    const seg5 = evaluateSpeechCompletenessFromMetrics({
      scriptText: buildBurmeseTextWithSyllables(25),
      languageId: 'my',
      targetDurationSec: 6,
      clipDurationMs: 6037,
      speechOnsetMs: 880,
      speechOffsetMs: 5900,
      trailingSilenceMs: 137,
      vadSpeechMs: 5020,
      lastVadSpeechEndMs: 5900,
      hasVad: true,
      alignmentConfidence: 0.8776,
      unalignedTrailingRatio: 0.03,
      evaluatedAt: 1000,
    });
    expect(SegmentSpeechQaReportSchema.safeParse(seg5).success).toBe(true);
    expect(seg5.passed).toBe(true);
    expect(seg5.status).toBe('passed');
    expect(seg5.severity).toBe('ok');
    expect(seg5.reasonCodes).toEqual([]);
  });

  it('fails truncated empirical Burmese clips seg_002, seg_003, and seg_004', () => {
    // seg_002: 8s -> 6037ms, 32 syl (expected 7111ms), VAD 4860ms (0.68), ends 6020ms (17ms gap), MMS 0.3692
    const seg2 = evaluateSpeechCompletenessFromMetrics({
      scriptText: buildBurmeseTextWithSyllables(32),
      languageId: 'my',
      targetDurationSec: 8,
      clipDurationMs: 6037,
      speechOnsetMs: 740,
      speechOffsetMs: 6020,
      trailingSilenceMs: 17,
      vadSpeechMs: 4860,
      lastVadSpeechEndMs: 6020,
      hasVad: true,
      alignmentConfidence: 0.3692,
      unalignedTrailingRatio: 0.45,
      evaluatedAt: 1000,
    });
    expect(SegmentSpeechQaReportSchema.safeParse(seg2).success).toBe(true);
    expect(seg2.passed).toBe(false);
    expect(seg2.status).toBe('truncated');
    expect(seg2.severity).toBe('fail');
    expect(seg2.reasonCodes).toContain('speech_cutoff_at_eof');
    expect(seg2.reasonCodes).toContain('low_alignment_confidence');
    expect(seg2.reasonCodes).toContain('duration_shortfall_cutoff');

    // seg_003: 8s -> 6014ms, 30 syl (expected 6667ms), VAD 4880ms (0.73), ends 6000ms (14ms gap), MMS 0.8339
    const seg3 = evaluateSpeechCompletenessFromMetrics({
      scriptText: buildBurmeseTextWithSyllables(30),
      languageId: 'my',
      targetDurationSec: 8,
      clipDurationMs: 6014,
      speechOnsetMs: 1020,
      speechOffsetMs: 6000,
      trailingSilenceMs: 14,
      vadSpeechMs: 4880,
      lastVadSpeechEndMs: 6000,
      hasVad: true,
      alignmentConfidence: 0.8339,
      unalignedTrailingRatio: 0.08,
      evaluatedAt: 1000,
    });
    expect(seg3.passed).toBe(false);
    expect(seg3.status).toBe('truncated');
    expect(seg3.severity).toBe('fail');
    expect(seg3.reasonCodes).toContain('speech_cutoff_at_eof');
    expect(seg3.reasonCodes).toContain('duration_shortfall_cutoff');

    // seg_004: 8s -> 6037ms, 31 syl (expected 6889ms), VAD 5160ms (0.75), ends 6020ms (17ms gap), MMS 0.8437
    const seg4 = evaluateSpeechCompletenessFromMetrics({
      scriptText: buildBurmeseTextWithSyllables(31),
      languageId: 'my',
      targetDurationSec: 8,
      clipDurationMs: 6037,
      speechOnsetMs: 820,
      speechOffsetMs: 6020,
      trailingSilenceMs: 17,
      vadSpeechMs: 5160,
      lastVadSpeechEndMs: 6020,
      hasVad: true,
      alignmentConfidence: 0.8437,
      unalignedTrailingRatio: 0.05,
      evaluatedAt: 1000,
    });
    expect(seg4.passed).toBe(false);
    expect(seg4.status).toBe('truncated');
    expect(seg4.severity).toBe('fail');
    expect(seg4.reasonCodes).toContain('speech_cutoff_at_eof');
    expect(seg4.reasonCodes).toContain('duration_shortfall_cutoff');
  });

  it('downgrades fast speaker with high MMS confidence (0.85) & matched targetDurationSec to warn instead of failing', () => {
    const fastSpeaker = evaluateSpeechCompletenessFromMetrics({
      scriptText: buildBurmeseTextWithSyllables(30),
      languageId: 'my',
      targetDurationSec: 6,
      clipDurationMs: 6000,
      speechOnsetMs: 400,
      speechOffsetMs: 5920,
      trailingSilenceMs: 80,
      vadSpeechMs: 5000, // ratio = 5000 / 6667 = 0.75 >= 0.72
      lastVadSpeechEndMs: 5920, // gap = 80 <= 120
      hasVad: true,
      alignmentConfidence: 0.85,
      unalignedTrailingRatio: 0.05,
      evaluatedAt: 1000,
    });
    expect(fastSpeaker.passed).toBe(true);
    expect(fastSpeaker.status).toBe('warn');
    expect(fastSpeaker.severity).toBe('warn');
    expect(fastSpeaker.reasonCodes).toContain('fast_speaker_marginal_coverage');
  });

  it('fails speech_cutoff_at_eof when unalignedTrailingRatio > 0.15 even if alignmentConfidence >= 0.78', () => {
    const trailingUnaligned = evaluateSpeechCompletenessFromMetrics({
      scriptText: buildBurmeseTextWithSyllables(30),
      languageId: 'my',
      targetDurationSec: 6,
      clipDurationMs: 6000,
      speechOnsetMs: 400,
      speechOffsetMs: 5920,
      trailingSilenceMs: 80,
      vadSpeechMs: 5000, // ratio = 0.75 < 0.85
      lastVadSpeechEndMs: 5920, // gap = 80 <= 120
      hasVad: true,
      alignmentConfidence: 0.85,
      unalignedTrailingRatio: 0.25,
      evaluatedAt: 1000,
    });
    expect(trailingUnaligned.passed).toBe(false);
    expect(trailingUnaligned.status).toBe('truncated');
    expect(trailingUnaligned.severity).toBe('fail');
    expect(trailingUnaligned.reasonCodes).toContain('speech_cutoff_at_eof');
  });

  it('fails with missing_speech and no_speech_detected when clip has almost no speech', () => {
    const silent = evaluateSpeechCompletenessFromMetrics({
      scriptText: buildBurmeseTextWithSyllables(18),
      languageId: 'my',
      targetDurationSec: 6,
      clipDurationMs: 6000,
      speechOnsetMs: null,
      speechOffsetMs: null,
      trailingSilenceMs: 6000,
      vadSpeechMs: 120,
      lastVadSpeechEndMs: null,
      hasVad: true,
      alignmentConfidence: null,
      unalignedTrailingRatio: null,
      evaluatedAt: 1000,
    });
    expect(silent.passed).toBe(false);
    expect(silent.status).toBe('missing_speech');
    expect(silent.severity).toBe('fail');
    expect(silent.reasonCodes).toContain('no_speech_detected');

    // 2-syllable line (e.g. 'အာမင်') with zero speech must also fail no_speech_detected
    const shortSilent = evaluateSpeechCompletenessFromMetrics({
      scriptText: 'အာမင်',
      languageId: 'my',
      targetDurationSec: 4,
      clipDurationMs: 4000,
      speechOnsetMs: null,
      speechOffsetMs: null,
      trailingSilenceMs: 4000,
      vadSpeechMs: 0,
      lastVadSpeechEndMs: null,
      hasVad: true,
      alignmentConfidence: null,
      unalignedTrailingRatio: null,
      evaluatedAt: 1000,
    });
    expect(shortSilent.syllableCount).toBe(2);
    expect(shortSilent.passed).toBe(false);
    expect(shortSilent.status).toBe('missing_speech');
    expect(shortSilent.severity).toBe('fail');
    expect(shortSilent.reasonCodes).toContain('no_speech_detected');
  });

  it('keeps marginal coverage on either side of 58% without corroborating cutoff evidence', () => {
    for (const vadSpeechMs of [2750, 2800]) {
      const result = evaluateSpeechCompletenessFromMetrics({
        scriptText: buildBurmeseTextWithSyllables(23), languageId: 'my', targetDurationSec: 8,
        clipDurationMs: 8000, speechOnsetMs: 400, speechOffsetMs: 5300, trailingSilenceMs: 2700,
        vadSpeechMs, lastVadSpeechEndMs: 5300, hasVad: true,
        alignmentConfidence: 0.36, unalignedTrailingRatio: 0,
      });
      expect(result.passed).toBe(true);
      expect(result.status).toBe('warn');
    }
  });

  it('fails low_speech_coverage when half a sentence is missing even with long trailing silence', () => {
    const halfMissing = evaluateSpeechCompletenessFromMetrics({
      scriptText: buildBurmeseTextWithSyllables(30), // expected 6667ms
      languageId: 'my',
      targetDurationSec: 8,
      clipDurationMs: 8000,
      speechOnsetMs: 800,
      speechOffsetMs: 3900,
      trailingSilenceMs: 4100,
      vadSpeechMs: 3000, // ratio = 0.45 < 0.58
      lastVadSpeechEndMs: 3900,
      hasVad: true,
      alignmentConfidence: 0.6,
      unalignedTrailingRatio: 0.25,
      evaluatedAt: 1000,
    });
    expect(halfMissing.passed).toBe(false);
    expect(halfMissing.status).toBe('truncated');
    expect(halfMissing.reasonCodes).toContain('low_speech_coverage');
  });

  it('falls back cleanly to RMS envelope metrics when Silero VAD is unavailable (hasVad: false)', () => {
    const envelopeOnlyCutoff = evaluateSpeechCompletenessFromMetrics({
      scriptText: buildBurmeseTextWithSyllables(30),
      languageId: 'my',
      targetDurationSec: 8,
      clipDurationMs: 6020,
      speechOnsetMs: 1200,
      speechOffsetMs: 5980,
      trailingSilenceMs: 40,
      hasVad: false,
      evaluatedAt: 1000,
    });
    expect(envelopeOnlyCutoff.hasVad).toBe(false);
    expect(envelopeOnlyCutoff.trailingVadGapMs).toBeNull();
    expect(envelopeOnlyCutoff.activeSpeechMs).toBe(4780);
    expect(envelopeOnlyCutoff.passed).toBe(false);
    expect(envelopeOnlyCutoff.reasonCodes).toContain('speech_cutoff_at_eof');
    expect(envelopeOnlyCutoff.reasonCodes).toContain('duration_shortfall_cutoff');
  });

  it('evaluates non-Burmese scripts cleanly using language pack baseline', () => {
    const enHealthy = evaluateSpeechCompletenessFromMetrics({
      scriptText: 'Welcome back everyone, today we are presenting our newest product line.',
      languageId: 'en',
      targetDurationSec: 6,
      clipDurationMs: 6000,
      speechOnsetMs: 300,
      speechOffsetMs: 4800,
      trailingSilenceMs: 1200,
      vadSpeechMs: 4100,
      lastVadSpeechEndMs: 4800,
      hasVad: true,
      evaluatedAt: 1000,
    });
    expect(enHealthy.passed).toBe(true);
    expect(enHealthy.status).toBe('passed');
    expect(enHealthy.syllableCount).toBe(11);
  });

  it('extractEdgeSilenceMetrics extracts FFmpeg-only probe and silence metrics for audio & silent MP4s', async () => {
    const bins = resolveInstalledFfmpegPair();
    if (!bins) return;

    const audioClip = path.join(tmpDir, 'qa_audio.mp4');
    const silentClip = path.join(tmpDir, 'qa_no_audio.mp4');
    await runFfmpeg(bins.ffmpegPath, [
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=320x240:r=24:d=3.2',
      '-f',
      'lavfi',
      '-i',
      "sine=frequency=240:sample_rate=44100:duration=3.2,volume='if(lt(t,0.8),0.002,0.3)':eval=frame",
      '-c:v',
      'libopenh264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      audioClip,
    ]);
    await runFfmpeg(bins.ffmpegPath, [
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=320x240:r=24:d=2.0',
      '-an',
      '-c:v',
      'libopenh264',
      '-pix_fmt',
      'yuv420p',
      silentClip,
    ]);

    const metricsAudio = await extractEdgeSilenceMetrics(audioClip, {
      ffmpegPath: bins.ffmpegPath,
      ffprobePath: bins.ffprobePath,
    });
    expect(metricsAudio.hasAudio).toBe(true);
    expect(metricsAudio.hasSpeech).toBe(true);
    expect(metricsAudio.speechOnsetMs).toBeGreaterThanOrEqual(740);
    expect(metricsAudio.trimStartMs).toBeGreaterThanOrEqual(600);
    expect(metricsAudio.trailingSilenceMs).toBeLessThanOrEqual(150);

    const metricsNoAudio = await extractEdgeSilenceMetrics(silentClip, {
      ffmpegPath: bins.ffmpegPath,
      ffprobePath: bins.ffprobePath,
    });
    expect(metricsNoAudio.hasAudio).toBe(false);
    expect(metricsNoAudio.hasSpeech).toBe(false);
    expect(metricsNoAudio.speechOnsetMs).toBeNull();
    expect(metricsNoAudio.speechOffsetMs).toBeNull();
  });

  it('does not count weak but timed end cues twice for the 8s Burmese #5 and #8 profiles', () => {
    const aligned = { startMs: 20, endMs: 1500 };
    const weak = { startMs: 1510, endMs: 4400, qa: {
      syllablesPerSec: 4, durationMs: 2890, charCount: 22, syllableCount: 11,
      flags: ['low_confidence' as const], severity: 'warn' as const,
    } };
    expect(unalignedTailRatio([])).toBeNull();
    for (const [units, vad, end, mms] of [[15, 3280, 4480, 0.4577], [30, 6140, 6660, 0.5051]] as const) {
      const cues = units === 15 ? [aligned, weak] : [aligned, aligned, weak];
      const profile = {
        scriptText: buildBurmeseTextWithSyllables(units), languageId: 'my',
        targetDurationSec: 8, clipDurationMs: 8000, hasVad: true, vadSpeechMs: vad,
        speechOnsetMs: 140, speechOffsetMs: end, trailingSilenceMs: 8000 - end,
        lastVadSpeechEndMs: end, alignmentConfidence: mms,
      };
      expect(unalignedTailRatio(cues)).toBe(0);
      expect(evaluateSpeechCompletenessFromMetrics({
        ...profile, unalignedTrailingRatio: unalignedTailRatio(cues),
      })).toMatchObject({ status: 'warn', passed: true });
      expect(evaluateSpeechCompletenessFromMetrics({
        ...profile, unalignedTrailingRatio: unalignedTailRatio([...cues.slice(0, -1),
          { ...weak, qa: { ...weak.qa, flags: ['unaligned'] } }]),
      })).toMatchObject({ status: 'warn', passed: true });
    }
  });

  it('decouples MMS alignmentConfidence & unalignedTrailingRatio from coverage/EOF and surfaces warn band cleanly', () => {
    const garbledFullLength = evaluateSpeechCompletenessFromMetrics({
      scriptText: buildBurmeseTextWithSyllables(14),
      languageId: 'my',
      targetDurationSec: 8,
      clipDurationMs: 8011,
      speechOnsetMs: 140,
      speechOffsetMs: 7880,
      trailingSilenceMs: 131,
      vadSpeechMs: 3060,
      lastVadSpeechEndMs: 3300,
      hasVad: true,
      alignmentConfidence: 0.42,
      unalignedTrailingRatio: 1,
      evaluatedAt: 1000,
    });
    expect(garbledFullLength.passed).toBe(true);
    expect(garbledFullLength.status).toBe('warn');
    expect(garbledFullLength.severity).toBe('warn');
    expect(garbledFullLength.reasonCodes).toContain('low_alignment_confidence');
    expect(garbledFullLength.reasonCodes).toContain('trailing_speech_unaligned');
    expect(garbledFullLength.summary).toContain('建议复听');
    const mildCleanBorderline = evaluateSpeechCompletenessFromMetrics({
      scriptText: buildBurmeseTextWithSyllables(30),
      languageId: 'my',
      targetDurationSec: 8,
      clipDurationMs: 8000,
      speechOnsetMs: 200,
      speechOffsetMs: 7120,
      trailingSilenceMs: 880,
      vadSpeechMs: 6200,
      lastVadSpeechEndMs: 7120,
      hasVad: true,
      alignmentConfidence: 0.4621,
      unalignedTrailingRatio: 0,
      evaluatedAt: 1000,
    });
    expect(mildCleanBorderline.passed).toBe(true);
    expect(mildCleanBorderline.status).toBe('warn');
    expect(mildCleanBorderline.severity).toBe('warn');
    expect(mildCleanBorderline.reasonCodes).toContain('low_alignment_confidence');

    const borderlineWithUnalignedTail = evaluateSpeechCompletenessFromMetrics({
      scriptText: buildBurmeseTextWithSyllables(30),
      languageId: 'my',
      targetDurationSec: 8,
      clipDurationMs: 8000,
      speechOnsetMs: 200,
      speechOffsetMs: 7120,
      trailingSilenceMs: 880,
      vadSpeechMs: 6200,
      lastVadSpeechEndMs: 7120,
      hasVad: true,
      alignmentConfidence: 0.48,
      unalignedTrailingRatio: 0.5,
      evaluatedAt: 1000,
    });
    expect(borderlineWithUnalignedTail.passed).toBe(true);
    expect(borderlineWithUnalignedTail.status).toBe('warn');
    expect(borderlineWithUnalignedTail.reasonCodes).toContain('low_alignment_confidence');

    // 4. Borderline MMS 0.60 (< 0.68 warn ceiling) flags warn band for manual review
    const warnPronunciation = evaluateSpeechCompletenessFromMetrics({
      scriptText: buildBurmeseTextWithSyllables(24),
      languageId: 'my',
      targetDurationSec: 8,
      clipDurationMs: 8000,
      speechOnsetMs: 200,
      speechOffsetMs: 5600,
      trailingSilenceMs: 2400,
      vadSpeechMs: 5200,
      lastVadSpeechEndMs: 5600,
      hasVad: true,
      alignmentConfidence: 0.6,
      unalignedTrailingRatio: 0.25,
      evaluatedAt: 1000,
    });
    expect(warnPronunciation.passed).toBe(true);
    expect(warnPronunciation.status).toBe('warn');
    expect(warnPronunciation.severity).toBe('warn');
    expect(warnPronunciation.reasonCodes).toContain('moderate_alignment_confidence');

    const cleanFullSpeech = evaluateSpeechCompletenessFromMetrics({
      scriptText: buildBurmeseTextWithSyllables(24), languageId: 'my', targetDurationSec: 8,
      clipDurationMs: 8000, speechOnsetMs: 600, speechOffsetMs: 5780, trailingSilenceMs: 2220,
      vadSpeechMs: 5140, lastVadSpeechEndMs: 5780, hasVad: true, alignmentConfidence: 0.6694,
      unalignedTrailingRatio: 0, evaluatedAt: 1000,
    });
    expect(cleanFullSpeech.severity).toBe('ok');
    expect(cleanFullSpeech.alignmentConfidence).toBeCloseTo(0.6694);

  });
});
