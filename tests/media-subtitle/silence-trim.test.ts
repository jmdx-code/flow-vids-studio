import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SubtitleStudioService } from '../../src/application/subtitle-studio-service.js';
import { AudioStreamServer } from '../../src/infrastructure/media/audio-stream-server.js';
import { ComponentManager } from '../../src/infrastructure/media/component-manager.js';
import {
  analyzeEdgeSilenceFromSamples,
  detectEdgeSilenceForFile,
  extractSegmentAudioAnalysis,
  refineEdgeTrimWithVad,
} from '../../src/infrastructure/media/silence-trim.js';
import {
  concatVideoClips,
  inspectClipQuality,
  probeVideoClip,
  type VideoProbeInfo,
} from '../../src/infrastructure/media/video-qc-concat.js';
import { PersistenceClient } from '../../src/infrastructure/persistence/persistence-client.js';
import {
  computeRmsFrames,
  extractAudioTo16kMonoFloat32,
  SAMPLE_RATE,
} from '../../src/infrastructure/subtitle/ffmpeg-audio.js';
import type { VideoProject } from '../../src/shared/types.js';

function makeSineTone(
  totalSec: number,
  segments: Array<{ startSec: number; endSec: number; amp: number; freqHz?: number }>,
): Float32Array {
  const len = Math.round(totalSec * SAMPLE_RATE);
  const out = new Float32Array(len);
  for (const seg of segments) {
    const s = Math.max(0, Math.round(seg.startSec * SAMPLE_RATE));
    const e = Math.min(len, Math.round(seg.endSec * SAMPLE_RATE));
    const freq = seg.freqHz ?? 220;
    for (let i = s; i < e; i++) {
      out[i] = (out[i] ?? 0) + seg.amp * Math.sin((2 * Math.PI * freq * i) / SAMPLE_RATE);
    }
  }
  return out;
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

describe('Adaptive edge-silence detection, trimmed concat & handoff idempotency', () => {
  let tmpDir = '';

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-silence-trim-'));
  });

  afterAll(async () => {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('trims digital leading silence while preserving 120ms breath pad', () => {
    // 0.00-0.90s ~ -60dB (0.001), 0.90-3.40s ~ -16dB (0.16)
    const samples = makeSineTone(3.4, [
      { startSec: 0, endSec: 0.9, amp: 0.001, freqHz: 60 },
      { startSec: 0.9, endSec: 3.4, amp: 0.16, freqHz: 240 },
    ]);
    const res = analyzeEdgeSilenceFromSamples(samples, SAMPLE_RATE);
    expect(res.hasSpeech).toBe(true);
    expect(res.speechOnsetMs).toBeGreaterThanOrEqual(860);
    expect(res.speechOnsetMs).toBeLessThanOrEqual(920);
    expect(res.trimStartMs).toBeGreaterThanOrEqual(740);
    expect(res.trimStartMs).toBeLessThanOrEqual(800);
    expect(res.trimmedTailMs).toBe(0);
  });

  it('catches leading silence with -39dB ambient noise floor via adaptive threshold', () => {
    // 0.00-0.80s ~ -39dB (0.015 sine = -39.5dB RMS), 0.80-3.50s ~ -17dB (0.20)
    const samples = makeSineTone(3.5, [
      { startSec: 0, endSec: 0.8, amp: 0.015, freqHz: 90 },
      { startSec: 0.8, endSec: 3.5, amp: 0.2, freqHz: 220 },
    ]);
    const res = analyzeEdgeSilenceFromSamples(samples, SAMPLE_RATE);
    expect(res.hasSpeech).toBe(true);
    expect(res.speechOnsetMs).toBeGreaterThanOrEqual(760);
    expect(res.speechOnsetMs).toBeLessThanOrEqual(820);
    expect(res.trimStartMs).toBeGreaterThanOrEqual(640);
    expect(res.trimStartMs).toBeLessThanOrEqual(700);
  });

  it('ignores isolated single-frame 20ms click in leading silence', () => {
    const samples = makeSineTone(3.4, [
      { startSec: 0, endSec: 0.9, amp: 0.001, freqHz: 60 },
      { startSec: 0.2, endSec: 0.22, amp: 0.35, freqHz: 800 },
      { startSec: 0.9, endSec: 3.4, amp: 0.2, freqHz: 220 },
    ]);
    const res = analyzeEdgeSilenceFromSamples(samples, SAMPLE_RATE);
    expect(res.hasSpeech).toBe(true);
    expect(res.speechOnsetMs).toBeGreaterThanOrEqual(860);
    expect(res.trimStartMs).toBeGreaterThanOrEqual(720);
  });

  it('trims both leading and trailing long silence while leaving both pads', () => {
    // 0.0-0.8s quiet, 0.8-2.6s speech, 2.6-3.6s quiet
    const samples = makeSineTone(3.6, [
      { startSec: 0, endSec: 0.8, amp: 0.002, freqHz: 70 },
      { startSec: 0.8, endSec: 2.6, amp: 0.2, freqHz: 240 },
      { startSec: 2.6, endSec: 3.6, amp: 0.002, freqHz: 70 },
    ]);
    const res = analyzeEdgeSilenceFromSamples(samples, SAMPLE_RATE);
    expect(res.hasSpeech).toBe(true);
    expect(res.trimmedHeadMs).toBeGreaterThanOrEqual(620);
    expect(res.trimmedTailMs).toBeGreaterThanOrEqual(780);
    expect(res.trimEndMs - res.trimStartMs).toBeGreaterThanOrEqual(1900);
  });

  it('leaves all-silent clips completely untouched', () => {
    const samples = makeSineTone(3.0, [{ startSec: 0, endSec: 3.0, amp: 0.0005, freqHz: 60 }]);
    const res = analyzeEdgeSilenceFromSamples(samples, SAMPLE_RATE);
    expect(res.hasSpeech).toBe(false);
    expect(res.trimStartMs).toBe(0);
    expect(res.trimEndMs).toBe(res.durationMs);
  });

  it('preserves soft Burmese initial aspirates/fricatives and 120ms breath cushion when trimming 660ms-1060ms leading silence', () => {
    // 0.00-0.84s digital silence (-66dB), 0.84-0.96s soft fricative/aspirate (-35dB, amp=0.025), 0.96-3.20s vowel (-14dB, amp=0.28)
    const samples = makeSineTone(3.2, [
      { startSec: 0, endSec: 0.84, amp: 0.0005, freqHz: 60 },
      { startSec: 0.84, endSec: 0.96, amp: 0.025, freqHz: 1800 },
      { startSec: 0.96, endSec: 3.2, amp: 0.28, freqHz: 220 },
    ]);
    const res = analyzeEdgeSilenceFromSamples(samples, SAMPLE_RATE);
    expect(res.hasSpeech).toBe(true);
    // Soft consonant starts at 840ms -> speechOnsetMs must include the soft consonant (<= 860ms)
    expect(res.speechOnsetMs).toBeLessThanOrEqual(860);
    // 120ms breath pad before soft onset: trimStartMs <= 740ms and >= 660ms
    expect(res.trimStartMs).toBeGreaterThanOrEqual(660);
    expect(res.trimStartMs).toBeLessThanOrEqual(740);
    expect(res.speechOnsetMs - res.trimStartMs).toBeGreaterThanOrEqual(100);
    expect(res.speechOnsetMs - res.trimStartMs).toBeLessThanOrEqual(140);

    // 1060ms leading silence with soft pre-aspiration (0.94-1.02s) + 20ms stop closure (1.02-1.04s) + vowel (1.04-3.4s)
    const aspiratedStop = makeSineTone(3.4, [
      { startSec: 0, endSec: 0.94, amp: 0.0005, freqHz: 60 },
      { startSec: 0.94, endSec: 1.02, amp: 0.025, freqHz: 1600 },
      { startSec: 1.02, endSec: 1.04, amp: 0.0005, freqHz: 60 },
      { startSec: 1.04, endSec: 3.4, amp: 0.28, freqHz: 220 },
    ]);
    const stopRes = analyzeEdgeSilenceFromSamples(aspiratedStop, SAMPLE_RATE);
    expect(stopRes.hasSpeech).toBe(true);
    expect(stopRes.speechOnsetMs).toBeLessThanOrEqual(960);
    expect(stopRes.trimStartMs).toBeGreaterThanOrEqual(780);
    expect(stopRes.trimStartMs).toBeLessThanOrEqual(860);
  });

  it('trims 800ms leading silence cleanly under -36dB and -29.9dB ambient noise floors without walking back to 0ms', () => {
    // -36dB noise floor (amp=0.022 -> ~ -36.1dB RMS) from 0..0.8s, speech -12dB (amp=0.35) from 0.8..3.2s
    const floor36 = makeSineTone(3.2, [
      { startSec: 0, endSec: 0.8, amp: 0.022, freqHz: 90 },
      { startSec: 0.8, endSec: 3.2, amp: 0.35, freqHz: 220 },
    ]);
    const res36 = analyzeEdgeSilenceFromSamples(floor36, SAMPLE_RATE);
    expect(res36.hasSpeech).toBe(true);
    expect(res36.noiseFloorP20Db).toBeGreaterThanOrEqual(-37.5);
    expect(res36.noiseFloorP20Db).toBeLessThanOrEqual(-35);
    expect(res36.speechOnsetMs).toBeGreaterThanOrEqual(760);
    expect(res36.speechOnsetMs).toBeLessThanOrEqual(820);
    expect(res36.trimStartMs).toBeGreaterThanOrEqual(640);
    expect(res36.trimStartMs).toBeLessThanOrEqual(700);

    // -29.9dB noise floor (amp=0.045 -> ~ -29.9dB RMS) from 0..0.8s, speech -12dB (amp=0.35) from 0.8..3.2s
    const floor299 = makeSineTone(3.2, [
      { startSec: 0, endSec: 0.8, amp: 0.045, freqHz: 90 },
      { startSec: 0.8, endSec: 3.2, amp: 0.35, freqHz: 220 },
    ]);
    const res299 = analyzeEdgeSilenceFromSamples(floor299, SAMPLE_RATE);
    expect(res299.hasSpeech).toBe(true);
    expect(res299.noiseFloorP20Db).toBeGreaterThanOrEqual(-31);
    expect(res299.noiseFloorP20Db).toBeLessThanOrEqual(-29);
    expect(res299.speechOnsetMs).toBeGreaterThanOrEqual(760);
    expect(res299.speechOnsetMs).toBeLessThanOrEqual(820);
    expect(res299.trimStartMs).toBeGreaterThanOrEqual(640);
    expect(res299.trimStartMs).toBeLessThanOrEqual(700);
  });

  it('inspectClipQuality surfaces duration_shortfall telemetry without false-failing healthy 4s test clips', () => {
    const baseProbe: VideoProbeInfo = {
      filePath: '/tmp/clip.mp4',
      durationMs: 6037,
      width: 720,
      height: 1280,
      videoCodec: 'h264',
      pixFmt: 'yuv420p',
      fps: 30,
      hasVideo: true,
      hasAudio: true,
      audioCodec: 'aac',
      audioSampleRate: 48000,
      audioChannels: 2,
      sizeBytes: 250_000,
    };

    const short8s = inspectClipQuality(baseProbe, 8);
    expect(short8s.status).toBe('ok');
    expect(short8s.warnings).toContain('duration_shortfall');
    expect(short8s.durationShortfallMs).toBe(1963);

    const healthy8s = inspectClipQuality({ ...baseProbe, durationMs: 8043 }, 8);
    expect(healthy8s.status).toBe('ok');
    expect(healthy8s.warnings).toEqual([]);
    expect(healthy8s.durationShortfallMs).toBe(0);

    const healthy6s = inspectClipQuality({ ...baseProbe, durationMs: 6037 }, 6);
    expect(healthy6s.status).toBe('ok');
    expect(healthy6s.warnings).toEqual([]);
    expect(healthy6s.durationShortfallMs).toBe(0);
  });

  it('trims silence in synthetic MP4 concat and respects manual trim overrides', async () => {
    const bins = resolveInstalledFfmpegPair();
    if (!bins) return;

    const clipA = path.join(tmpDir, 'synth_a.mp4');
    const clipB = path.join(tmpDir, 'synth_b.mp4');
    // Build 3.6s MP4 with 0.9s silence -> 1.9s tone -> 0.8s silence
    const makeFilter = "sine=frequency=220:sample_rate=44100:duration=3.6,volume='if(lt(t,0.9)+gt(t,2.8),0.01,0.35)':eval=frame";
    await runFfmpeg(bins.ffmpegPath, [
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=navy:s=720x1280:r=24:d=3.6',
      '-f',
      'lavfi',
      '-i',
      makeFilter,
      '-c:v',
      'libopenh264',
      '-b:v',
      '1M',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ac',
      '2',
      '-ar',
      '44100',
      clipA,
    ]);
    await copyFile(clipA, clipB);

    const autoOut = path.join(tmpDir, 'synth_auto_trimmed.mp4');
    const concatAuto = await concatVideoClips({
      clips: [
        { filePath: clipA, segmentIndex: 0, segmentId: 'sa', text: 'line A' },
        { filePath: clipB, segmentIndex: 1, segmentId: 'sb', text: 'line B' },
      ],
      outputPath: autoOut,
      strategy: 'smart_dual',
      ffmpegPath: bins.ffmpegPath,
      ffprobePath: bins.ffprobePath,
      tempDir: tmpDir,
      silenceTrim: { enabled: true },
    });

    expect(concatAuto.modeUsed).toBe('reencode');
    expect(concatAuto.appliedTrims[0]!.trimmedHeadMs).toBeGreaterThanOrEqual(650);
    expect(concatAuto.appliedTrims[0]!.trimmedTailMs).toBeGreaterThanOrEqual(500);
    const outProbe = await probeVideoClip(autoOut, bins.ffprobePath, { ffmpegPath: bins.ffmpegPath });
    expect(outProbe.hasVideo).toBe(true);
    expect(outProbe.hasAudio).toBe(true);
    expect(outProbe.audioSampleRate).toBe(48000);
    expect(Math.abs(outProbe.durationMs - concatAuto.anchors[1]!.endMs)).toBeLessThanOrEqual(180);

    // Check concatenated audio leading onset & splice continuity
    const analysisOut = await extractSegmentAudioAnalysis(autoOut, {
      ffmpegPath: bins.ffmpegPath,
    });
    expect(analysisOut.silence.speechOnsetMs).toBeLessThanOrEqual(220);

    const decoded = await extractAudioTo16kMonoFloat32(autoOut, bins.ffmpegPath);
    const rms = computeRmsFrames(decoded.samples);
    const spliceMs = concatAuto.anchors[0]!.endMs;
    const spliceFrame = Math.floor(spliceMs / rms.strideMs);
    let maxSilentRunFrames = 0;
    let curSilentFrames = 0;
    for (
      let f = Math.max(0, spliceFrame - 20);
      f <= Math.min(rms.numFrames - 1, spliceFrame + 20);
      f++
    ) {
      if ((rms.rmsDb[f] ?? -120) < -35) {
        curSilentFrames++;
        if (curSilentFrames > maxSilentRunFrames) maxSilentRunFrames = curSilentFrames;
      } else {
        curSilentFrames = 0;
      }
    }
    expect(maxSilentRunFrames * rms.strideMs).toBeLessThanOrEqual(320);

    // Manual override test
    const manualOut = path.join(tmpDir, 'synth_manual_trimmed.mp4');
    const concatManual = await concatVideoClips({
      clips: [
        {
          filePath: clipA,
          segmentIndex: 0,
          segmentId: 'sa',
          text: 'line A',
          trimStartMs: 1000,
          trimEndMs: 2500,
        },
      ],
      outputPath: manualOut,
      strategy: 'smart_dual',
      ffmpegPath: bins.ffmpegPath,
      ffprobePath: bins.ffprobePath,
      tempDir: tmpDir,
      silenceTrim: { enabled: true },
    });
    expect(concatManual.appliedTrims[0]!.startMs).toBe(1000);
    expect(concatManual.appliedTrims[0]!.endMs).toBe(2500);
    expect(Math.abs(concatManual.durationMs - 1500)).toBeLessThanOrEqual(150);
  });

  it('trims real Flow clips seg_002 + seg_005 cleanly without long silence at start or splice', async () => {
    const bins = resolveInstalledFfmpegPair();
    const realDir = path.join(
      process.env['APPDATA'] ?? path.join(os.homedir(), 'AppData', 'Roaming'),
      'Flow-Vids Studio',
      'outputs',
      '视频项目 #1',
      'clips',
    );
    const realClip1 = path.join(realDir, 'seg_002_proj_bb61a40e-bf5-seg-2.mp4');
    const realClip2 = path.join(realDir, 'seg_005_proj_bb61a40e-bf5-seg-7.mp4');
    if (!bins || !existsSync(realClip1) || !existsSync(realClip2)) {
      return;
    }

    const realOut = path.join(tmpDir, 'real_clips_trimmed_final.mp4');
    const concatRes = await concatVideoClips({
      clips: [
        { filePath: realClip1, segmentIndex: 1, segmentId: 'seg-2', text: 'Real clip 1' },
        { filePath: realClip2, segmentIndex: 4, segmentId: 'seg-7', text: 'Real clip 2' },
      ],
      outputPath: realOut,
      strategy: 'smart_dual',
      ffmpegPath: bins.ffmpegPath,
      ffprobePath: bins.ffprobePath,
      tempDir: tmpDir,
      silenceTrim: { enabled: true },
    });

    expect(concatRes.modeUsed).toBe('reencode');
    expect(concatRes.appliedTrims[0]!.trimmedHeadMs).toBeGreaterThanOrEqual(550);
    expect(concatRes.appliedTrims[1]!.trimmedHeadMs).toBeGreaterThanOrEqual(550);

    const outSilence = await detectEdgeSilenceForFile(realOut, bins.ffmpegPath);
    expect(outSilence.speechOnsetMs).toBeLessThanOrEqual(220);

    const decoded = await extractAudioTo16kMonoFloat32(realOut, bins.ffmpegPath);
    const rms = computeRmsFrames(decoded.samples);
    const spliceMs = concatRes.anchors[0]!.endMs;
    const spliceFrame = Math.floor(spliceMs / rms.strideMs);
    let maxSilentRunFrames = 0;
    let curSilentFrames = 0;
    for (
      let f = Math.max(0, spliceFrame - 20);
      f <= Math.min(rms.numFrames - 1, spliceFrame + 20);
      f++
    ) {
      if ((rms.rmsDb[f] ?? -120) < -34) {
        curSilentFrames++;
        if (curSilentFrames > maxSilentRunFrames) maxSilentRunFrames = curSilentFrames;
      } else {
        curSilentFrames = 0;
      }
    }
    expect(maxSilentRunFrames * rms.strideMs).toBeLessThanOrEqual(240);
  });

  it('SubtitleStudioService.handoffFromProject updates existing row in-place instead of creating duplicates', async () => {
    const dbPath = path.join(tmpDir, 'handoff.sqlite');
    const persistence = await PersistenceClient.open({ dbPath, inProcess: true });
    const audioServer = new AudioStreamServer();
    const bins = resolveInstalledFfmpegPair();
    const compManager = new ComponentManager({
      modelsDir: path.join(tmpDir, 'models'),
      runtimeDir: path.join(tmpDir, 'runtime'),
      customFfmpegDir: bins ? path.dirname(bins.ffmpegPath) : null,
    });
    const service = new SubtitleStudioService({
      persistence,
      componentManager: compManager,
      audioServer,
      previewCacheDir: path.join(tmpDir, 'preview'),
    });

    const dummyFinal = path.join(tmpDir, 'proj_final.mp4');
    if (bins) {
      await runFfmpeg(bins.ffmpegPath, [
        '-nostdin',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=320x240:d=1.2',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=44100:cl=stereo:d=1.2',
        '-c:v',
        'libopenh264',
        '-c:a',
        'aac',
        dummyFinal,
      ]);
    }

    const proj: VideoProject = {
      id: 'proj_test_handoff',
      orderIndex: 0,
      name: 'Handoff Test',
      sourceType: 'manual',
      languageId: 'my',
      rawScript: 'မင်္ဂလာပါ',
      maxSyllablesPerSegment: 18,
      syllablesPerSec: 3.4,
      templateId: 'tpl_my_general',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      resolution: '720p',
      aspectRatio: '9:16',
      outputsPerPrompt: 1,
      useEndFrames: false,
      autoGenerateSubtitles: true,
      selected: true,
      status: 'done',
      estimatedTotalDurationSec: 4,
      estimatedTotalCredits: 2,
      outputDir: tmpDir,
      finalVideoPath: dummyFinal,
      finalVideoDurationMs: 1200,
      concatModeUsed: 'reencode',
      finalSrtPath: null,
      finalCueCount: null,
      subtitleCues: [],
      subtitleScriptLines: [],
      subtitleLocked: false,
      error: null,
      assets: [],
      segments: [
        {
          id: 'seg-h-1',
          projectId: 'proj_test_handoff',
          segmentIndex: 0,
          segmentText: 'မင်္ဂလာပါ',
          syllableCount: 4,
          targetDurationSec: 4,
          estimatedCredits: 2,
          renderedPrompt: 'test',
          customPromptOverride: null,
          startAssetId: null,
          endAssetId: null,
          status: 'ready',
          progress: 100,
          assignedClientId: null,
          assignedEmail: null,
          assignedPlatform: 'flow',
          mediaId: null,
          videoPath: dummyFinal,
          actualDurationMs: 1200,
          failoverNote: null,
          error: null,
          retryCount: 0,
          updatedAt: Date.now(),
        },
      ],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    try {
      const first = await service.handoffFromProject(proj);
      const second = await service.handoffFromProject({
        ...proj,
        finalVideoDurationMs: 1350,
      });
      expect(first.subtitleRows).toHaveLength(1);
      expect(second.subtitleRows).toHaveLength(1);
      expect(second.row.id).toBe(first.row.id);
      expect(second.row.durationMs).toBe(1350);
    } finally {
      await audioServer.close().catch(() => undefined);
      await persistence.close().catch(() => undefined);
    }
  });

  it('refineEdgeTrimWithVad trims trailing & leading BGM outside Silero VAD speech islands cleanly', () => {
    // Project 3 seg #1: RMS sees [0, 8011] because of BGM, VAD ends at 3300ms
    const seg1Trim = refineEdgeTrimWithVad({
      clipDurationMs: 8011,
      rmsTrimStartMs: 0,
      rmsTrimEndMs: 8011,
      vadIslands: [{ startMs: 140, endMs: 3300 }],
      headPadMs: 120,
      tailPadMs: 150,
      minTrimSilenceMs: 250,
    });
    expect(seg1Trim.vadRefined).toBe(true);
    expect(seg1Trim.trimStartMs).toBe(0);
    expect(seg1Trim.trimEndMs).toBe(3450);

    // Project 3 seg #4: RMS sees [320, 7690], VAD covers [440, 5860] -> [320, 6010]
    const seg4Trim = refineEdgeTrimWithVad({
      clipDurationMs: 8011,
      rmsTrimStartMs: 320,
      rmsTrimEndMs: 7690,
      vadIslands: [{ startMs: 440, endMs: 5860 }],
      headPadMs: 120,
      tailPadMs: 150,
      minTrimSilenceMs: 250,
    });
    expect(seg4Trim.vadRefined).toBe(true);
    expect(seg4Trim.trimStartMs).toBe(320);
    expect(seg4Trim.trimEndMs).toBe(6010);
  });
});
