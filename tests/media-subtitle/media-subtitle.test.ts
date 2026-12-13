import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LanguagePack } from '../../src/domain/language-packs/types.js';
import {
  buildClipTargetPath,
  cleanupTempDir,
  detectMediaHeaderFormat,
  relocateClip,
  verifyClipFile,
} from '../../src/infrastructure/media/clip-relocator.js';
import {
  buildReencodeFilterComplex,
  canUseLosslessConcat,
  concatVideoClips,
  inspectClipQuality,
  parseFfprobeJsonOutput,
  probeVideoClip,
  type VideoProbeInfo,
} from '../../src/infrastructure/media/video-qc-concat.js';
import { alignAnchoredLines } from '../../src/infrastructure/subtitle/align-pipeline.js';
import {
  createAlignmentWorkerController,
  type AlignmentWorkerResponse,
} from '../../src/infrastructure/subtitle/alignment-worker.js';
import { refineAlignmentBoundaries } from '../../src/infrastructure/subtitle/boundary-refiner.js';
import {
  checkFfmpegAvailable,
  computeRmsFrames,
  extractAudioTo16kMonoFloat32,
  extractWaveformPeaks,
  probeMediaDurationMs,
} from '../../src/infrastructure/subtitle/ffmpeg-audio.js';
import {
  alignLines,
  forcedAlignCtc,
  getCandidateExecutionProviders,
  type EmissionsResult,
  type MmsAlignerVocab,
  type RawAlignedCue,
} from '../../src/infrastructure/subtitle/mms-aligner.js';
import {
  DEFAULT_ALIGNMENT_SETTINGS,
  type PronunciationEntry,
} from '../../src/shared/types.js';

function createMockLanguagePack(): LanguagePack {
  return {
    id: 'mock-en',
    displayName: 'Mock English',
    nativeName: 'Mock English',
    defaultSyllablesPerSec: 3,
    defaultMaxSyllablesPerSegment: 12,
    normalizeText(raw: string): string {
      return String(raw ?? '').normalize('NFC');
    },
    countUnits(text: string): number {
      return String(text ?? '')
        .trim()
        .split(/\s+/)
        .filter(Boolean).length;
    },
    splitIntoUnits(text: string): string[] {
      return String(text ?? '')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    },
    cleanAndSplitScript(rawText: string) {
      const lines = rawText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      return {
        cleanedText: lines.join('\n'),
        lines,
        zawgyiConverted: false,
        originalLineCount: lines.length,
        outputLineCount: lines.length,
      };
    },
    wrapLineForSrt(text: string): string {
      return text;
    },
    prepareForAlignment(
      text: string,
      pronunciationDict: ReadonlyArray<PronunciationEntry>,
      ignoreParenthesizedNotes: boolean,
    ): string {
      let out = text.trim();
      if (ignoreParenthesizedNotes) {
        out = out.replace(/\([^)]{1,80}\)/g, ' ');
      }
      for (const entry of pronunciationDict) {
        if (!entry.enabled) continue;
        out = out.replaceAll(entry.pattern, entry.replacement);
      }
      return out.replace(/[^a-zA-Z' ]/g, ' ').replace(/\s+/g, ' ').trim();
    },
    romanizeForMms(text: string): string[] {
      return text
        .toLowerCase()
        .replace(/[^a-z' ]/g, ' ')
        .split(/\s+/)
        .filter(Boolean);
    },
  };
}

function createSyntheticMp4Buffer(byteLength = 4096): Buffer {
  const buf = Buffer.alloc(byteLength, 0);
  buf.writeUInt32BE(24, 0);
  buf.write('ftypisom', 4, 'ascii');
  return buf;
}

function createSyntheticWebmBuffer(byteLength = 4096): Buffer {
  const buf = Buffer.alloc(byteLength, 0);
  buf[0] = 0x1a;
  buf[1] = 0x45;
  buf[2] = 0xdf;
  buf[3] = 0xa3;
  return buf;
}

function runFfmpegCommand(args: ReadonlyArray<string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', [...args], {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${String(code)}: ${stderr}`));
    });
  });
}

function buildMockVocab(): MmsAlignerVocab {
  const tokens = ['<blank>', 'a', 'b', 'c', 'd', 'e', 'h', 'i', 'l', 'o', 't', 'w', 'r'];
  const vocab: Record<string, number> = {};
  tokens.forEach((tok, idx) => {
    vocab[tok] = idx;
  });
  const baseVocabSize = tokens.length;
  vocab['<star>'] = baseVocabSize;
  const idxToToken = [...tokens, '<star>'];
  return {
    vocab,
    idxToToken,
    blankId: 0,
    starId: baseVocabSize,
    baseVocabSize,
    numClasses: baseVocabSize + 1,
  };
}

function createSyntheticEmissions(
  aligner: MmsAlignerVocab,
  numFrames: number,
  activeCharSpans: ReadonlyArray<{ char: string; startFrame: number; endFrame: number }>,
  strideMs = 20,
): EmissionsResult {
  const emissions = new Float32Array(numFrames * aligner.numClasses);
  for (let f = 0; f < numFrames; f++) {
    const base = f * aligner.numClasses;
    for (let c = 0; c < aligner.baseVocabSize; c++) {
      emissions[base + c] = -8.0;
    }
    emissions[base + aligner.blankId] = -0.2;
    emissions[base + aligner.starId] = 0.0;
  }

  for (const span of activeCharSpans) {
    const tokenId = aligner.vocab[span.char];
    if (tokenId === undefined) continue;
    for (let f = Math.max(0, span.startFrame); f < Math.min(numFrames, span.endFrame); f++) {
      const base = f * aligner.numClasses;
      emissions[base + aligner.blankId] = -5.0;
      emissions[base + tokenId] = -0.05;
    }
  }

  return {
    emissions,
    numFrames,
    numClasses: aligner.numClasses,
    strideMs,
    elapsedMs: 1,
  };
}

describe('clip-relocator', () => {
  let rootTmpDir = '';

  beforeAll(async () => {
    rootTmpDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-relocator-test-'));
  });

  afterAll(async () => {
    await cleanupTempDir(rootTmpDir);
  });

  it('detects MP4 (ftyp) and WebM (EBML) signatures accurately', () => {
    expect(detectMediaHeaderFormat(createSyntheticMp4Buffer(32))).toBe('mp4');
    expect(detectMediaHeaderFormat(createSyntheticWebmBuffer(32))).toBe('webm');
    expect(detectMediaHeaderFormat(Buffer.from('not a video header payload'))).toBe('unknown');
  });

  it('atomically relocates valid MP4 clips into <projectOutputDir>/clips/seg_<001>_<segmentId>.mp4', async () => {
    const sourcePath = path.join(rootTmpDir, 'download-raw.mp4');
    const projectDir = path.join(rootTmpDir, 'proj-1');
    const payload = createSyntheticMp4Buffer(8192);
    await writeFile(sourcePath, payload);

    const res = await relocateClip({
      sourcePath,
      projectOutputDir: projectDir,
      segmentIndex: 0,
      segmentId: 'seg-alpha/01',
    });

    const expectedPath = buildClipTargetPath(projectDir, 0, 'seg-alpha/01');
    expect(res.targetPath).toBe(expectedPath);
    expect(path.basename(res.targetPath)).toBe('seg_001_seg-alpha_01.mp4');
    expect(res.format).toBe('mp4');
    expect(res.sizeBytes).toBe(8192);
    expect(existsSync(res.targetPath)).toBe(true);
    expect(existsSync(sourcePath)).toBe(false);

    const copiedBytes = await readFile(res.targetPath);
    expect(copiedBytes.equals(payload)).toBe(true);
  });

  it('handles EXDEV-style copy -> .tmp -> atomic rename cleanly without leaving .tmp files', async () => {
    const sourcePath = path.join(rootTmpDir, 'cross-dev-source.webm');
    const projectDir = path.join(rootTmpDir, 'proj-exdev');
    await writeFile(sourcePath, createSyntheticWebmBuffer(4096));

    const res = await relocateClip({
      sourcePath,
      projectOutputDir: projectDir,
      segmentIndex: 2,
      segmentId: 'clipC',
      forceCopyThenRename: true,
    });

    expect(res.strategyUsed).toBe('copy_rename');
    expect(res.format).toBe('webm');
    expect(path.basename(res.targetPath)).toBe('seg_003_clipC.mp4');
    expect(existsSync(sourcePath)).toBe(false);

    const entries = await readdir(path.join(projectDir, 'clips'));
    expect(entries).toEqual(['seg_003_clipC.mp4']);
  });

  it('rejects tiny files (<= 1024 bytes) and invalid headers', async () => {
    const tinyPath = path.join(rootTmpDir, 'tiny.mp4');
    await writeFile(tinyPath, createSyntheticMp4Buffer(512));

    const tinyCheck = await verifyClipFile(tinyPath);
    expect(tinyCheck.valid).toBe(false);
    await expect(
      relocateClip({
        sourcePath: tinyPath,
        projectOutputDir: path.join(rootTmpDir, 'proj-bad'),
        segmentIndex: 0,
        segmentId: 'bad1',
      }),
    ).rejects.toThrow(/too small/i);

    const corruptPath = path.join(rootTmpDir, 'corrupt.mp4');
    await writeFile(corruptPath, Buffer.alloc(4096, 0x41));
    const corruptCheck = await verifyClipFile(corruptPath);
    expect(corruptCheck.valid).toBe(false);
    await expect(
      relocateClip({
        sourcePath: corruptPath,
        projectOutputDir: path.join(rootTmpDir, 'proj-bad'),
        segmentIndex: 0,
        segmentId: 'bad2',
      }),
    ).rejects.toThrow(/header signature/i);
  });

  it('safely removes temp directories and never throws on missing or root paths', async () => {
    const scratch = await mkdtemp(path.join(rootTmpDir, 'scratch-'));
    await writeFile(path.join(scratch, 'leftover.tmp'), 'temp');
    expect(existsSync(scratch)).toBe(true);

    const removed = await cleanupTempDir(scratch);
    expect(removed.removed).toBe(true);
    expect(existsSync(scratch)).toBe(false);

    const missing = await cleanupTempDir(path.join(rootTmpDir, 'does-not-exist-999'));
    expect(missing.removed).toBe(true);

    const rootGuard = await cleanupTempDir(path.parse(rootTmpDir).root);
    expect(rootGuard.removed).toBe(false);
  });
});

describe('video-qc-concat unit checks', () => {
  const baseProbe: VideoProbeInfo = {
    filePath: '/tmp/a.mp4',
    durationMs: 4000,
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
    sizeBytes: 120_000,
  };

  it('parses ffprobe JSON format and streams accurately', () => {
    const json = JSON.stringify({
      format: { duration: '4.250000', size: '987654' },
      streams: [
        {
          codec_type: 'video',
          codec_name: 'h264',
          width: 720,
          height: 1280,
          pix_fmt: 'yuv420p',
          avg_frame_rate: '30000/1001',
        },
        {
          codec_type: 'audio',
          codec_name: 'aac',
          sample_rate: '48000',
          channels: 2,
        },
      ],
    });
    const probe = parseFfprobeJsonOutput(json, '/tmp/sample.mp4');
    expect(probe.durationMs).toBe(4250);
    expect(probe.sizeBytes).toBe(987654);
    expect(probe.width).toBe(720);
    expect(probe.height).toBe(1280);
    expect(probe.videoCodec).toBe('h264');
    expect(probe.pixFmt).toBe('yuv420p');
    expect(probe.fps).toBeCloseTo(29.97, 2);
    expect(probe.hasAudio).toBe(true);
    expect(probe.audioCodec).toBe('aac');
    expect(probe.audioSampleRate).toBe(48000);
    expect(probe.audioChannels).toBe(2);
  });

  it('evaluates clip quality (ok vs needs_check)', () => {
    expect(inspectClipQuality(baseProbe, 4).status).toBe('ok');

    const tooShort = inspectClipQuality({ ...baseProbe, durationMs: 500 }, 4);
    expect(tooShort.status).toBe('needs_check');
    expect(tooShort.reasons).toContain('duration_too_short');

    const noVideo = inspectClipQuality({ ...baseProbe, hasVideo: false, videoCodec: null });
    expect(noVideo.status).toBe('needs_check');
    expect(noVideo.reasons).toContain('missing_video_stream');

    const brokenDims = inspectClipQuality({ ...baseProbe, width: 0, height: 0 });
    expect(brokenDims.status).toBe('needs_check');
    expect(brokenDims.reasons).toContain('broken_dimensions');
  });

  it('strictly validates lossless concat eligibility via canUseLosslessConcat', () => {
    expect(canUseLosslessConcat([])).toBe(false);
    expect(canUseLosslessConcat([baseProbe, { ...baseProbe, fps: 29.97 }])).toBe(true);
    expect(canUseLosslessConcat([baseProbe, { ...baseProbe, fps: 24 }])).toBe(false);
    expect(canUseLosslessConcat([baseProbe, { ...baseProbe, width: 1080 }])).toBe(false);
    expect(canUseLosslessConcat([baseProbe, { ...baseProbe, pixFmt: 'yuv444p' }])).toBe(false);
    expect(canUseLosslessConcat([baseProbe, { ...baseProbe, videoCodec: 'vp9' }])).toBe(false);
    expect(
      canUseLosslessConcat([
        baseProbe,
        { ...baseProbe, hasAudio: false, audioCodec: null, audioSampleRate: null, audioChannels: null },
      ]),
    ).toBe(false);
    expect(canUseLosslessConcat([baseProbe, { ...baseProbe, audioSampleRate: 44100 }])).toBe(false);
    expect(canUseLosslessConcat([baseProbe, { ...baseProbe, audioChannels: 1 }])).toBe(false);

    // Two identical silent clips can use lossless copy too
    const silentProbe: VideoProbeInfo = {
      ...baseProbe,
      hasAudio: false,
      audioCodec: null,
      audioSampleRate: null,
      audioChannels: null,
    };
    expect(canUseLosslessConcat([silentProbe, { ...silentProbe }])).toBe(true);
  });

  it('builds standardized filter_complex with anullsrc for silent clips', () => {
    const silentProbe: VideoProbeInfo = {
      ...baseProbe,
      durationMs: 1500,
      hasAudio: false,
      audioCodec: null,
      audioSampleRate: null,
      audioChannels: null,
    };
    const graph = buildReencodeFilterComplex([baseProbe, silentProbe], 720, 1280, 30);
    expect(graph).toContain('setsar=1,fps=30,format=yuv420p');
    expect(graph).toContain('anullsrc=r=48000:cl=stereo:d=1.500');
    expect(graph).toContain('[v0][a0][v1][a1]concat=n=2:v=1:a=1[vout][aout]');
  });
});

describe('REAL FFmpeg concat & audio extraction integration', () => {
  let workDir = '';
  let ffmpegReady = false;
  let clipAudioA = '';
  let clipAudioB = '';
  let clipSilent = '';

  beforeAll(async () => {
    const check = await checkFfmpegAvailable();
    ffmpegReady = check.available;
    if (!ffmpegReady) return;

    workDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-ffmpeg-int-'));
    clipAudioA = path.join(workDir, 'clip_audio_a.mp4');
    clipAudioB = path.join(workDir, 'clip_audio_b.mp4');
    clipSilent = path.join(workDir, 'clip_silent.mp4');

    // Clip A: 1.5s video + 440Hz stereo 48kHz AAC audio
    await runFfmpegCommand([
      '-nostdin',
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=30:duration=1.5',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=1.5',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-shortest',
      clipAudioA,
    ]);

    // Clip B: matching 1.5s video + 660Hz stereo 48kHz AAC audio
    await runFfmpegCommand([
      '-nostdin',
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=30:duration=1.5',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=660:sample_rate=48000:duration=1.5',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-shortest',
      clipAudioB,
    ]);

    // Clip Silent: 1.5s video WITHOUT audio stream
    await runFfmpegCommand([
      '-nostdin',
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=30:duration=1.5',
      '-an',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      clipSilent,
    ]);
  });

  afterAll(async () => {
    if (workDir) {
      await cleanupTempDir(workDir);
    }
  });

  it('probes, decodes 16kHz mono Float32, and extracts waveform peaks from real MP4', async () => {
    if (!ffmpegReady) return;

    const probeA = await probeVideoClip(clipAudioA);
    expect(probeA.hasVideo).toBe(true);
    expect(probeA.hasAudio).toBe(true);
    expect(probeA.width).toBe(320);
    expect(probeA.height).toBe(180);
    expect(probeA.durationMs).toBeGreaterThanOrEqual(1300);
    expect(probeA.durationMs).toBeLessThanOrEqual(1700);
    expect(inspectClipQuality(probeA, 1.5).status).toBe('ok');

    const probeSilent = await probeVideoClip(clipSilent);
    expect(probeSilent.hasVideo).toBe(true);
    expect(probeSilent.hasAudio).toBe(false);

    const durMs = await probeMediaDurationMs(clipAudioA);
    expect(durMs).toBeGreaterThanOrEqual(1300);
    expect(durMs).toBeLessThanOrEqual(1700);

    const decoded = await extractAudioTo16kMonoFloat32(clipAudioA);
    expect(decoded.sampleRate).toBe(16000);
    expect(decoded.samples.length).toBeGreaterThan(20_000);
    const rms = computeRmsFrames(decoded.samples);
    expect(rms.numFrames).toBeGreaterThan(60);

    const peaksRes = await extractWaveformPeaks(clipAudioA, 50);
    expect(peaksRes.peaks.length).toBeGreaterThan(60);
    expect(Math.max(...peaksRes.peaks)).toBeGreaterThan(0.5);
  });

  it('keeps the previous final video when verification is interrupted', async () => {
    if (!ffmpegReady) return;
    const outputPath = path.join(workDir, 'preserve-existing.mp4');
    await writeFile(outputPath, 'previous output');
    const controller = new AbortController();
    let verifying = false;
    await expect(concatVideoClips({
      clips: [clipAudioA, clipAudioB].map((filePath, segmentIndex) => ({
        filePath, segmentIndex, segmentId: String(segmentIndex), text: 'test',
      })),
      outputPath, strategy: 'smart_dual', signal: controller.signal,
      onProgress: ({ phase }) => {
        if (phase === 'verifying') {
          verifying = true;
          controller.abort();
        }
      },
    })).rejects.toThrow();
    expect(verifying).toBe(true);
    expect(await readFile(outputPath, 'utf8')).toBe('previous output');
  });

  it('honors portrait output even when every source clip is landscape and copy-compatible', async () => {
    if (!ffmpegReady) return;
    const outputPath = path.join(workDir, 'portrait.mp4');
    const result = await concatVideoClips({
      clips: [clipAudioA, clipAudioB].map((filePath, segmentIndex) => ({
        filePath, segmentIndex, segmentId: String(segmentIndex), text: 'test',
      })),
      outputPath, strategy: 'smart_dual', targetAspectRatio: '9:16',
    });
    expect(result.finalProbe.filePath).toBe(outputPath);
    expect(result.modeUsed).toBe('reencode');
    expect(await probeVideoClip(outputPath)).toMatchObject({ width: 180, height: 320, hasAudio: true });
  });

  it('concatenates two matching clips via Mode A lossless (-c copy) with zero leaked temp files', async () => {
    if (!ffmpegReady) return;

    const outDir = path.join(workDir, 'out-mode-a');
    const tmpRoot = path.join(workDir, 'tmp-mode-a');
    const outPath = path.join(outDir, 'merged-copy.mp4');

    const result = await concatVideoClips({
      clips: [
        { filePath: clipAudioA, segmentIndex: 0, segmentId: 'segA', text: 'First line' },
        { filePath: clipAudioB, segmentIndex: 1, segmentId: 'segB', text: 'Second line' },
      ],
      outputPath: outPath,
      strategy: 'smart_dual',
      tempDir: tmpRoot,
    });

    expect(result.modeUsed).toBe('copy');
    expect(result.fallbackReason).toBeNull();
    expect(existsSync(outPath)).toBe(true);
    expect(result.durationMs).toBeGreaterThanOrEqual(2700);
    expect(result.durationMs).toBeLessThanOrEqual(3400);
    expect(result.anchors).toHaveLength(2);
    expect(result.anchors[0]?.startMs).toBe(0);
    expect(result.anchors[1]?.startMs).toBe(result.anchors[0]?.endMs);
    expect(result.anchors[1]?.endMs).toBeGreaterThanOrEqual(2700);

    // Zero leaked temp files
    const tmpEntries = await readdir(tmpRoot);
    expect(tmpEntries).toHaveLength(0);
    const outEntries = await readdir(outDir);
    expect(outEntries).toEqual(['merged-copy.mp4']);
  });

  it('concatenates mixed audio + silent clips via Mode B re-encode (anullsrc) with zero leaked temp files', async () => {
    if (!ffmpegReady) return;

    const outDir = path.join(workDir, 'out-mode-b');
    const tmpRoot = path.join(workDir, 'tmp-mode-b');
    const outPath = path.join(outDir, 'merged-mixed.mp4');

    const result = await concatVideoClips({
      clips: [
        { filePath: clipAudioA, segmentIndex: 0, segmentId: 'segA', text: 'Spoken clip' },
        { filePath: clipSilent, segmentIndex: 1, segmentId: 'segSilent', text: 'Silent clip' },
      ],
      outputPath: outPath,
      strategy: 'smart_dual',
      tempDir: tmpRoot,
    });

    expect(result.modeUsed).toBe('reencode');
    expect(result.videoEncoderUsed).toBeTruthy();
    expect(existsSync(outPath)).toBe(true);
    expect(result.finalProbe.hasVideo).toBe(true);
    expect(result.finalProbe.hasAudio).toBe(true);
    expect(result.finalProbe.audioSampleRate).toBe(48000);
    expect(result.finalProbe.audioChannels).toBe(2);
    expect(result.durationMs).toBeGreaterThanOrEqual(2700);
    expect(result.durationMs).toBeLessThanOrEqual(3400);
    expect(result.anchors).toHaveLength(2);
    expect(result.anchors[0]?.startMs).toBe(0);
    expect(result.anchors[1]?.startMs).toBe(result.anchors[0]?.endMs);

    // Zero leaked temp files
    const tmpEntries = await readdir(tmpRoot);
    expect(tmpEntries).toHaveLength(0);
    const outEntries = await readdir(outDir);
    expect(outEntries).toEqual(['merged-mixed.mp4']);
  });

  it('supports LGPL libopenh264 fallback encoder cleanly in Mode B', async () => {
    if (!ffmpegReady) return;

    const outDir = path.join(workDir, 'out-openh264');
    const tmpRoot = path.join(workDir, 'tmp-openh264');
    const outPath = path.join(outDir, 'merged-openh264.mp4');

    const result = await concatVideoClips({
      clips: [
        { filePath: clipAudioA, segmentIndex: 0, segmentId: 'segA', text: 'Clip A' },
        { filePath: clipSilent, segmentIndex: 1, segmentId: 'segB', text: 'Clip B' },
      ],
      outputPath: outPath,
      strategy: 'always_reencode',
      preferredEncoders: ['libopenh264'],
      tempDir: tmpRoot,
    });

    expect(result.modeUsed).toBe('reencode');
    expect(result.videoEncoderUsed).toBe('libopenh264');
    expect(result.finalProbe.hasAudio).toBe(true);
    expect(result.durationMs).toBeGreaterThanOrEqual(2700);
    expect(await readdir(tmpRoot)).toHaveLength(0);
  });

  it('cleans up stale orphaned concat temp files (>10m old) while keeping recent ones intact', async () => {
    if (!ffmpegReady) return;

    const outDir = path.join(workDir, 'out-stale-cleanup');
    const tmpRoot = path.join(workDir, 'tmp-stale-cleanup');
    await mkdir(outDir, { recursive: true });
    const outPath = path.join(outDir, 'merged-cleanup.mp4');

    const staleTmpName = '.merged-cleanup.mp4.deadbeef1111.tmp.mp4';
    const freshTmpName = '.merged-cleanup.mp4.cafe22223333.tmp.mp4';
    const staleTmpPath = path.join(outDir, staleTmpName);
    const freshTmpPath = path.join(outDir, freshTmpName);

    await writeFile(staleTmpPath, Buffer.from('stale-partial-mp4'));
    await writeFile(freshTmpPath, Buffer.from('fresh-partial-mp4'));

    const twentyMinutesAgo = new Date(Date.now() - 20 * 60 * 1000);
    await utimes(staleTmpPath, twentyMinutesAgo, twentyMinutesAgo);

    const result = await concatVideoClips({
      clips: [{ filePath: clipAudioA, segmentIndex: 0, segmentId: 'segA', text: 'Clip A' }],
      outputPath: outPath,
      strategy: 'smart_dual',
      tempDir: tmpRoot,
    });

    expect(result.durationMs).toBeGreaterThanOrEqual(1300);
    expect(existsSync(staleTmpPath)).toBe(false);
    expect(existsSync(freshTmpPath)).toBe(true);
    expect(existsSync(outPath)).toBe(true);
  });
});

describe('mms-aligner provider selection, CTC & clip-anchored alignment', () => {
  it('selects execution providers cleanly with macOS CoreML bypass', () => {
    expect(getCandidateExecutionProviders('auto', 'darwin')).toEqual(['cpu']);
    expect(getCandidateExecutionProviders('auto', 'win32')).toEqual(['dml', 'cpu']);
    expect(getCandidateExecutionProviders('auto', 'linux')).toEqual(['cuda', 'cpu']);
    expect(getCandidateExecutionProviders('cpu', 'win32')).toEqual(['cpu']);
    expect(getCandidateExecutionProviders('cpu', 'darwin')).toEqual(['cpu']);
    expect(getCandidateExecutionProviders('cpu', 'linux')).toEqual(['cpu']);
  });

  it('runs forcedAlignCtc and LanguagePack-driven alignLines deterministically', () => {
    const aligner = buildMockVocab();
    const pack = createMockLanguagePack();
    const emissionsResult = createSyntheticEmissions(aligner, 100, [
      { char: 'h', startFrame: 10, endFrame: 15 },
      { char: 'i', startFrame: 16, endFrame: 22 },
      { char: 'b', startFrame: 50, endFrame: 56 },
      { char: 'o', startFrame: 57, endFrame: 63 },
      { char: 'b', startFrame: 64, endFrame: 70 },
    ]);

    // Direct CTC smoke check
    const targets = Int32Array.from([
      aligner.starId,
      aligner.vocab['h'] ?? 0,
      aligner.vocab['i'] ?? 0,
      aligner.starId,
    ]);
    const ctc = forcedAlignCtc(
      emissionsResult.emissions,
      emissionsResult.numFrames,
      emissionsResult.numClasses,
      targets,
      aligner.blankId,
    );
    expect(ctc.path.length).toBe(100);

    const aligned = alignLines({
      aligner,
      emissionsResult,
      lines: ['hi', 'bob'],
      languagePack: pack,
    });
    expect(aligned.cues).toHaveLength(2);
    expect(aligned.cues[0]?.rawStartMs).toBeGreaterThanOrEqual(180);
    expect(aligned.cues[0]?.rawEndMs).toBeLessThanOrEqual(480);
    expect(aligned.cues[1]?.rawStartMs).toBeGreaterThanOrEqual(960);
    expect(aligned.cues[1]?.rawEndMs).toBeLessThanOrEqual(1460);
  });

  it('bounds clip-offset anchored alignment inside each clip window with zero cross-clip drift', () => {
    const aligner = buildMockVocab();
    const pack = createMockLanguagePack();
    // 150 frames @ 20ms = 3000ms total:
    // Clip 1 [0..1500ms] has "hi" at frames 20..35 (400..700ms)
    // Clip 2 [1500..3000ms] has "bob" at frames 100..120 (2000..2400ms)
    const emissionsResult = createSyntheticEmissions(aligner, 150, [
      { char: 'h', startFrame: 20, endFrame: 27 },
      { char: 'i', startFrame: 28, endFrame: 35 },
      { char: 'b', startFrame: 100, endFrame: 106 },
      { char: 'o', startFrame: 107, endFrame: 113 },
      { char: 'b', startFrame: 114, endFrame: 120 },
    ]);

    const anchored = alignAnchoredLines({
      aligner,
      emissionsResult,
      durationMs: 3000,
      languagePack: pack,
      anchorToleranceMs: 100,
      clipAnchors: [
        { startMs: 0, endMs: 1500, text: 'hi' },
        { startMs: 1500, endMs: 3000, text: 'bob' },
      ],
    });

    expect(anchored.cues).toHaveLength(2);
    expect(anchored.cues[0]?.rawStartMs).toBeGreaterThanOrEqual(360);
    expect(anchored.cues[0]?.rawEndMs).toBeLessThanOrEqual(740);
    expect(anchored.cues[1]?.rawStartMs).toBeGreaterThanOrEqual(1960);
    expect(anchored.cues[1]?.rawEndMs).toBeLessThanOrEqual(2440);
  });

  it('isolates an unalignable/too-short clip anchor without drifting neighboring clips', () => {
    const aligner = buildMockVocab();
    const pack = createMockLanguagePack();
    const emissionsResult = createSyntheticEmissions(aligner, 150, [
      { char: 'b', startFrame: 100, endFrame: 106 },
      { char: 'o', startFrame: 107, endFrame: 113 },
      { char: 'b', startFrame: 114, endFrame: 120 },
    ]);

    const anchored = alignAnchoredLines({
      aligner,
      emissionsResult,
      durationMs: 3000,
      languagePack: pack,
      anchorToleranceMs: 20,
      clipAnchors: [
        // 40ms clip with huge text -> CTC impossible inside this window, must isolate
        { startMs: 0, endMs: 40, text: 'hello world hello world hello world' },
        { startMs: 1500, endMs: 3000, text: 'bob' },
      ],
    });

    expect(anchored.cues).toHaveLength(2);
    expect(anchored.cues[0]?.score).toBe(-99);
    expect(anchored.cues[0]?.rawStartMs).toBe(0);
    expect(anchored.cues[0]?.rawEndMs).toBe(40);
    // Neighboring clip 2 remains rock-solid at 2000..2400ms
    expect(anchored.cues[1]?.rawStartMs).toBeGreaterThanOrEqual(1960);
    expect(anchored.cues[1]?.rawEndMs).toBeLessThanOrEqual(2440);
  });
});

describe('boundary-refiner & alignment-worker controller', () => {
  it('refines boundaries with onset backtrack, tail hold, gap bridging, non-overlap & QA flags', () => {
    const pack = createMockLanguagePack();
    const rawCues: RawAlignedCue[] = [
      {
        index: 1,
        displayText: 'Hello world today',
        alignText: 'Hello world today',
        romanText: 'hello world today',
        convertedZawgyi: false,
        rawStartMs: 500,
        rawEndMs: 1400,
        startFrame: 25,
        endFrameExclusive: 70,
        score: -0.3,
        wordSpans: [],
      },
      {
        index: 2,
        displayText: 'Next sentence',
        alignText: 'Next sentence',
        romanText: 'next sentence',
        convertedZawgyi: false,
        rawStartMs: 1650,
        rawEndMs: 2500,
        startFrame: 82,
        endFrameExclusive: 125,
        score: -0.4,
        wordSpans: [],
      },
      {
        index: 3,
        displayText: 'Unaligned line',
        alignText: 'Unaligned line',
        romanText: 'unaligned line',
        convertedZawgyi: false,
        rawStartMs: 0,
        rawEndMs: 0,
        startFrame: 0,
        endFrameExclusive: 0,
        score: -99,
        wordSpans: [],
      },
    ];

    const refined = refineAlignmentBoundaries(
      rawCues,
      { durationMs: 4000 },
      DEFAULT_ALIGNMENT_SETTINGS,
      pack,
    );

    expect(refined.cues).toHaveLength(3);
    const cue1 = refined.cues[0]!;
    const cue2 = refined.cues[1]!;
    const cue3 = refined.cues[2]!;

    // Onset backtrack without RMS/VAD pulls start back by onsetBacktrackMs (150ms)
    expect(cue1.startMs).toBe(350);
    // Gap between 1400 and 1500 (cue2 backtracked start) is <= bridgeGapMs (450ms) -> bridges up to nextStart - minGapMs
    expect(cue1.endMs).toBeLessThanOrEqual(cue2.startMs - DEFAULT_ALIGNMENT_SETTINGS.minGapMs);
    expect(cue2.endMs).toBeGreaterThanOrEqual(2500);
    expect(cue2.endMs).toBeLessThanOrEqual(cue3.startMs);

    // Unaligned cue gets placed monotonically and flagged with 'unaligned' + severity 'error'
    expect(cue3.qa?.flags).toContain('unaligned');
    expect(cue3.qa?.severity).toBe('error');
    expect(cue1.qa?.syllableCount).toBe(3);
  });

  it('handles cancel and dispose messages cleanly in worker controller', async () => {
    const messages: AlignmentWorkerResponse[] = [];
    let exitCalled = false;
    const controller = createAlignmentWorkerController((msg) => messages.push(msg), {
      onExit: () => {
        exitCalled = true;
      },
    });

    controller.handleMessage({ type: 'cancel', requestId: 'req-missing' });
    controller.handleMessage({ type: 'dispose', exitProcess: false });

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(messages.some((m) => m.type === 'disposed')).toBe(true);
    expect(exitCalled).toBe(false);
  });
});
