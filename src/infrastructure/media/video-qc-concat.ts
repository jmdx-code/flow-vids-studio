import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AspectRatio } from '../../shared/platform-models.js';
import type { ConcatModeUsed, ConcatStrategy } from '../../shared/types.js';
import { resolveFfmpegPath, resolveFfprobePath } from '../subtitle/ffmpeg-audio.js';
import { cleanupTempDir, MIN_VALID_CLIP_BYTES, verifyClipFile } from './clip-relocator.js';
import { detectEdgeSilenceForFile } from './silence-trim.js';

export interface VideoProbeInfo {
  filePath: string;
  durationMs: number;
  width: number;
  height: number;
  videoCodec: string | null;
  pixFmt: string | null;
  fps: number | null;
  hasVideo: boolean;
  hasAudio: boolean;
  audioCodec: string | null;
  audioSampleRate: number | null;
  audioChannels: number | null;
  sizeBytes: number;
}

export type ClipQualityStatus = 'ok' | 'needs_check';

export interface ClipQualityResult {
  status: ClipQualityStatus;
  reasons: string[];
  warnings: string[];
  durationShortfallMs: number;
  probe: VideoProbeInfo;
}

export interface ClipConcatInput {
  filePath: string;
  segmentIndex: number;
  segmentId: string;
  text: string;
  trimStartMs?: number | null;
  trimEndMs?: number | null;
  autoTrimSilence?: boolean;
}

export interface AppliedClipTrim {
  segmentIndex: number;
  segmentId: string;
  originalDurationMs: number;
  startMs: number;
  endMs: number;
  trimmedHeadMs: number;
  trimmedTailMs: number;
}

export interface ClipAnchor {
  segmentIndex: number;
  segmentId: string;
  text: string;
  startMs: number;
  endMs: number;
}

export interface ProbeVideoOptions {
  ffmpegPath?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ConcatVideoOptions {
  clips: ReadonlyArray<ClipConcatInput>;
  outputPath: string;
  strategy?: ConcatStrategy;
  targetWidth?: number;
  targetHeight?: number;
  targetAspectRatio?: AspectRatio;
  targetFps?: number;
  ffmpegPath?: string;
  ffprobePath?: string;
  tempDir?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  silenceTrim?: {
    enabled: boolean;
    thresholdDb?: number;
    headPadMs?: number;
    tailPadMs?: number;
    minTrimSilenceMs?: number;
  };
  /** Optional override for encoder order (defaults to probing available H.264 encoders: libx264 -> libopenh264) */
  preferredEncoders?: ReadonlyArray<'libx264' | 'libopenh264'>;
  onProgress?: (info: {
    phase: 'probing' | 'concat_copy' | 'concat_reencode' | 'verifying';
    message: string;
  }) => void;
}

export interface ConcatVideoResult {
  outputPath: string;
  modeUsed: ConcatModeUsed;
  fallbackReason: string | null;
  videoEncoderUsed: string | null;
  durationMs: number;
  probes: VideoProbeInfo[];
  finalProbe: VideoProbeInfo;
  anchors: ClipAnchor[];
  appliedTrims: AppliedClipTrim[];
}

const DEFAULT_PROBE_TIMEOUT_MS = 30_000;
const DEFAULT_CONCAT_TIMEOUT_MS = 600_000;
const MAX_STDERR_CHARS = 64 * 1024;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const FPS_COMPATIBILITY_TOLERANCE = 0.5;
const MIN_CLIP_QUALITY_DURATION_MS = 800;

interface SpawnProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function getErrnoCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function runProcess(
  bin: string,
  args: ReadonlyArray<string>,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<SpawnProcessResult> {
  if (options.signal?.aborted) {
    return Promise.reject(createAbortError('Media process aborted before start'));
  }

  return new Promise((resolve, reject) => {
    const child = spawn(bin, [...args], {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrTail = '';
    let settled = false;

    const timeoutMs = options.timeoutMs ?? DEFAULT_CONCAT_TIMEOUT_MS;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore kill error
      }
      cleanup();
      reject(new Error(`Media process timed out after ${timeoutMs}ms: ${bin}`));
    }, timeoutMs);

    const onAbort = options.signal
      ? () => {
          if (settled) return;
          settled = true;
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore kill error
          }
          cleanup();
          reject(createAbortError('Media process aborted'));
        }
      : null;

    const cleanup = () => {
      clearTimeout(timer);
      if (options.signal && onAbort) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    if (options.signal && onAbort) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutBytes < MAX_STDOUT_BYTES) {
        const remaining = MAX_STDOUT_BYTES - stdoutBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stdoutChunks.push(Buffer.from(slice));
        stdoutBytes += slice.length;
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-MAX_STDERR_CHARS);
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: stderrTail,
      });
    });
  });
}

function parseFractionFps(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Number(raw.toFixed(4)) : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.includes('/')) {
    const parts = trimmed.split('/');
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0) {
      return Number((num / den).toFixed(4));
    }
    return null;
  }

  const val = Number(trimmed);
  return Number.isFinite(val) && val > 0 ? Number(val.toFixed(4)) : null;
}

function parsePositiveNumber(raw: unknown): number | null {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isFinite(num) && num > 0 ? num : null;
}

interface RawFfprobeStream {
  codec_type?: unknown;
  codec_name?: unknown;
  width?: unknown;
  height?: unknown;
  pix_fmt?: unknown;
  avg_frame_rate?: unknown;
  r_frame_rate?: unknown;
  sample_rate?: unknown;
  channels?: unknown;
  duration?: unknown;
  disposition?: {
    attached_pic?: unknown;
  };
}

interface RawFfprobeJson {
  format?: {
    duration?: unknown;
    size?: unknown;
  };
  streams?: RawFfprobeStream[];
}

/**
 * Parse raw JSON stdout produced by `ffprobe -v error -print_format json -show_format -show_streams`.
 */
export function parseFfprobeJsonOutput(
  rawJson: string,
  filePath: string,
  fallbackSizeBytes = 0,
): VideoProbeInfo {
  const parsed = JSON.parse(rawJson) as RawFfprobeJson;
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];

  const videoStreams = streams.filter((s) => s.codec_type === 'video');
  const primaryVideo =
    videoStreams.find((s) => Number(s.disposition?.attached_pic ?? 0) !== 1) ?? videoStreams[0];
  const primaryAudio = streams.find((s) => s.codec_type === 'audio');

  const formatDurationSec = parsePositiveNumber(parsed.format?.duration);
  const videoDurationSec = parsePositiveNumber(primaryVideo?.duration);
  const audioDurationSec = parsePositiveNumber(primaryAudio?.duration);
  const durationSec = formatDurationSec ?? videoDurationSec ?? audioDurationSec ?? 0;

  const sizeFromFormat = parsePositiveNumber(parsed.format?.size);
  const sizeBytes = sizeFromFormat !== null ? Math.round(sizeFromFormat) : fallbackSizeBytes;

  const width = Math.max(0, Math.round(parsePositiveNumber(primaryVideo?.width) ?? 0));
  const height = Math.max(0, Math.round(parsePositiveNumber(primaryVideo?.height) ?? 0));
  const videoCodec =
    typeof primaryVideo?.codec_name === 'string' && primaryVideo.codec_name.trim().length > 0
      ? primaryVideo.codec_name.trim().toLowerCase()
      : null;
  const pixFmt =
    typeof primaryVideo?.pix_fmt === 'string' && primaryVideo.pix_fmt.trim().length > 0
      ? primaryVideo.pix_fmt.trim().toLowerCase()
      : null;
  const fps =
    parseFractionFps(primaryVideo?.avg_frame_rate) ?? parseFractionFps(primaryVideo?.r_frame_rate);

  const hasVideo = primaryVideo !== undefined && videoCodec !== null;
  const hasAudio = primaryAudio !== undefined;
  const audioCodec =
    typeof primaryAudio?.codec_name === 'string' && primaryAudio.codec_name.trim().length > 0
      ? primaryAudio.codec_name.trim().toLowerCase()
      : null;
  const audioSampleRate = parsePositiveNumber(primaryAudio?.sample_rate);
  const audioChannels = parsePositiveNumber(primaryAudio?.channels);

  return {
    filePath,
    durationMs: Math.max(0, Math.round(durationSec * 1000)),
    width,
    height,
    videoCodec,
    pixFmt,
    fps,
    hasVideo,
    hasAudio,
    audioCodec,
    audioSampleRate: audioSampleRate !== null ? Math.round(audioSampleRate) : null,
    audioChannels: audioChannels !== null ? Math.round(audioChannels) : null,
    sizeBytes,
  };
}

function parseChannelLayoutCount(rawLayout: string): number | null {
  const lower = rawLayout.trim().toLowerCase();
  if (!lower) return null;
  if (lower.startsWith('mono')) return 1;
  if (lower.startsWith('stereo') || lower.startsWith('2.0')) return 2;
  if (lower.startsWith('2.1') || lower.startsWith('3.0')) return 3;
  if (lower.startsWith('4.0') || lower.startsWith('quad')) return 4;
  if (lower.startsWith('5.0')) return 5;
  if (lower.startsWith('5.1')) return 6;
  if (lower.startsWith('7.1')) return 8;
  const chMatch = lower.match(/^(\d+)\s*channels?/);
  if (chMatch) {
    return parsePositiveNumber(chMatch[1]);
  }
  return null;
}

/**
 * Fallback parser for `ffmpeg -nostdin -hide_banner -i <file>` stderr output
 * when `ffprobe` is not installed alongside `ffmpeg`.
 */
export function parseFfmpegInspectStderr(
  stderr: string,
  filePath: string,
  sizeBytes: number,
): VideoProbeInfo {
  let durationMs = 0;
  const durMatch = stderr.match(/Duration:\s*(\d{1,3}):(\d{2}):(\d{2}(?:\.\d+)?)/);
  if (durMatch) {
    const hh = Number(durMatch[1]);
    const mm = Number(durMatch[2]);
    const ss = Number(durMatch[3]);
    if (Number.isFinite(hh) && Number.isFinite(mm) && Number.isFinite(ss)) {
      durationMs = Math.round((hh * 3600 + mm * 60 + ss) * 1000);
    }
  }

  let hasVideo = false;
  let videoCodec: string | null = null;
  let pixFmt: string | null = null;
  let width = 0;
  let height = 0;
  let fps: number | null = null;

  let hasAudio = false;
  let audioCodec: string | null = null;
  let audioSampleRate: number | null = null;
  let audioChannels: number | null = null;

  const lines = stderr.split(/\r?\n/);
  for (const line of lines) {
    if (!hasVideo && /Stream\s+#\d+:\d+.*:\s+Video:\s+/.test(line)) {
      if (/\(attached pic\)/i.test(line)) continue;
      hasVideo = true;
      const videoBody = line.split(/Video:\s+/)[1] ?? '';
      const codecMatch = videoBody.match(/^([a-zA-Z0-9_]+)/);
      videoCodec = codecMatch?.[1]?.toLowerCase() ?? null;

      // Extract comma-separated fields while ignoring parenthesized descriptions
      const fields = videoBody.replace(/\([^)]*\)/g, '').split(',').map((s) => s.trim());
      if (fields[1]) {
        const pfToken = fields[1].split(/\s+/)[0];
        pixFmt = pfToken ? pfToken.toLowerCase() : null;
      }

      const dimMatch = videoBody.match(/\b(\d{2,5})x(\d{2,5})\b/);
      if (dimMatch) {
        width = Number(dimMatch[1]);
        height = Number(dimMatch[2]);
      }

      const fpsMatch =
        videoBody.match(/([\d.]+)\s*fps\b/i) ?? videoBody.match(/([\d.]+)\s*tbr\b/i);
      if (fpsMatch) {
        fps = parseFractionFps(fpsMatch[1]);
      }
    } else if (!hasAudio && /Stream\s+#\d+:\d+.*:\s+Audio:\s+/.test(line)) {
      hasAudio = true;
      const audioBody = line.split(/Audio:\s+/)[1] ?? '';
      const codecMatch = audioBody.match(/^([a-zA-Z0-9_]+)/);
      audioCodec = codecMatch?.[1]?.toLowerCase() ?? null;

      const srMatch = audioBody.match(/(\d+)\s*Hz\b/i);
      if (srMatch) {
        audioSampleRate = Math.round(Number(srMatch[1]));
      }

      const cleanAudio = audioBody.replace(/\([^)]*\)/g, '');
      const audioFields = cleanAudio.split(',').map((s) => s.trim());
      const hzIdx = audioFields.findIndex((f) => /\d+\s*Hz/i.test(f));
      if (hzIdx >= 0 && audioFields[hzIdx + 1]) {
        audioChannels = parseChannelLayoutCount(audioFields[hzIdx + 1] ?? '');
      }
    }
  }

  return {
    filePath,
    durationMs,
    width,
    height,
    videoCodec,
    pixFmt,
    fps,
    hasVideo,
    hasAudio,
    audioCodec,
    audioSampleRate,
    audioChannels,
    sizeBytes,
  };
}

/**
 * Probe video/audio container and stream parameters via `ffprobe -v error -print_format json -show_format -show_streams`.
 * If `ffprobe` is missing on the host (ENOENT), falls back cleanly to `ffmpeg -i` header inspection.
 */
export async function probeVideoClip(
  filePath: string,
  ffprobePath?: string,
  options: ProbeVideoOptions = {},
): Promise<VideoProbeInfo> {
  const fileStat = await stat(filePath);
  const sizeBytes = fileStat.size;
  const resolvedFfprobe = resolveFfprobePath(ffprobePath, options.ffmpegPath);
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  const args = [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    filePath,
  ];

  try {
    const res = await runProcess(resolvedFfprobe, args, {
      signal: options.signal,
      timeoutMs,
    });
    if (res.code !== 0) {
      throw new Error(`ffprobe failed (code ${String(res.code)}): ${res.stderr.slice(-400)}`);
    }
    return parseFfprobeJsonOutput(res.stdout, filePath, sizeBytes);
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') {
      throw err;
    }
    // Fallback when only ffmpeg binary is present on PATH without sibling ffprobe
    const resolvedFfmpeg = resolveFfmpegPath(options.ffmpegPath);
    const inspect = await runProcess(
      resolvedFfmpeg,
      ['-nostdin', '-hide_banner', '-i', filePath],
      { signal: options.signal, timeoutMs },
    );
    const parsed = parseFfmpegInspectStderr(inspect.stderr, filePath, sizeBytes);
    if (!parsed.hasVideo && !parsed.hasAudio && parsed.durationMs === 0) {
      throw new Error(
        `Failed to probe clip "${filePath}" (ffprobe unavailable and ffmpeg inspection found no streams): ${inspect.stderr.slice(-400)}`,
      );
    }
    return parsed;
  }
}

/**
 * Inspect probed clip metadata to classify whether the clip is healthy ('ok') or requires review ('needs_check').
 */
export function inspectClipQuality(
  probe: VideoProbeInfo,
  expectedDurationSec?: number,
): ClipQualityResult {
  const reasons: string[] = [];
  const warnings: string[] = [];
  let durationShortfallMs = 0;

  if (!probe.hasVideo || !probe.videoCodec) {
    reasons.push('missing_video_stream');
  }
  if (
    !Number.isFinite(probe.width) ||
    !Number.isFinite(probe.height) ||
    probe.width <= 0 ||
    probe.height <= 0
  ) {
    reasons.push('broken_dimensions');
  }
  if (!Number.isFinite(probe.durationMs) || probe.durationMs < MIN_CLIP_QUALITY_DURATION_MS) {
    reasons.push('duration_too_short');
  }
  if (!Number.isFinite(probe.sizeBytes) || probe.sizeBytes <= MIN_VALID_CLIP_BYTES) {
    reasons.push('file_too_small');
  }

  if (
    expectedDurationSec !== undefined &&
    Number.isFinite(expectedDurationSec) &&
    expectedDurationSec > 0 &&
    probe.durationMs >= MIN_CLIP_QUALITY_DURATION_MS
  ) {
    const expectedMs = expectedDurationSec * 1000;
    const diffMs = Math.abs(probe.durationMs - expectedMs);
    if (
      diffMs > 1500 &&
      (probe.durationMs < expectedMs * 0.45 || probe.durationMs > expectedMs * 2.2)
    ) {
      reasons.push('duration_mismatch');
    }
    if (expectedDurationSec >= 7 && probe.durationMs < expectedMs - 1500) {
      warnings.push('duration_shortfall');
      durationShortfallMs = Math.max(0, Math.round(expectedMs - probe.durationMs));
    }
  }

  return {
    status: reasons.length === 0 ? 'ok' : 'needs_check',
    reasons,
    warnings,
    durationShortfallMs,
    probe,
  };
}

function normalizeCodec(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Return `true` ONLY when ALL clips share the exact same videoCodec, width, height, pixFmt,
 * compatible frame rate (within 0.5 fps), AND identical audio presence + audioCodec +
 * audioSampleRate + audioChannels.
 */
export function canUseLosslessConcat(probes: ReadonlyArray<VideoProbeInfo>): boolean {
  if (probes.length === 0) return false;

  const first = probes[0];
  if (!first) return false;

  const firstVideoCodec = normalizeCodec(first.videoCodec);
  const firstPixFmt = normalizeCodec(first.pixFmt);
  if (
    !first.hasVideo ||
    !firstVideoCodec ||
    !firstPixFmt ||
    first.width <= 0 ||
    first.height <= 0 ||
    first.fps === null ||
    !Number.isFinite(first.fps) ||
    first.fps <= 0
  ) {
    return false;
  }

  const firstAudioCodec = normalizeCodec(first.audioCodec);
  if (first.hasAudio) {
    if (
      !firstAudioCodec ||
      first.audioSampleRate === null ||
      first.audioSampleRate <= 0 ||
      first.audioChannels === null ||
      first.audioChannels <= 0
    ) {
      return false;
    }
  }

  for (let i = 1; i < probes.length; i++) {
    const cur = probes[i];
    if (!cur) return false;

    const curVideoCodec = normalizeCodec(cur.videoCodec);
    const curPixFmt = normalizeCodec(cur.pixFmt);
    if (
      !cur.hasVideo ||
      curVideoCodec !== firstVideoCodec ||
      cur.width !== first.width ||
      cur.height !== first.height ||
      curPixFmt !== firstPixFmt ||
      cur.fps === null ||
      !Number.isFinite(cur.fps) ||
      cur.fps <= 0 ||
      Math.abs(cur.fps - first.fps) > FPS_COMPATIBILITY_TOLERANCE
    ) {
      return false;
    }

    if (cur.hasAudio !== first.hasAudio) {
      return false;
    }

    if (cur.hasAudio) {
      const curAudioCodec = normalizeCodec(cur.audioCodec);
      if (
        curAudioCodec !== firstAudioCodec ||
        cur.audioSampleRate !== first.audioSampleRate ||
        cur.audioChannels !== first.audioChannels
      ) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Format a single safe UTF-8 concat demuxer line with forward slashes and escaped single quotes.
 */
export function formatConcatListLine(filePath: string): string {
  if (/[\r\n\0]/.test(filePath)) {
    throw new Error('Invalid control character in concat clip path');
  }
  const normalized = path.resolve(filePath).replace(/\\/g, '/');
  const escaped = normalized.replace(/'/g, "'\\''");
  return `file '${escaped}'`;
}

/**
 * Build FFmpeg `filter_complex` graph normalizing video resolution, fps=30, yuv420p, setsar=1,
 * and generating matching 48kHz stereo silent audio via `anullsrc` for any clip without an audio track.
 */
export function buildReencodeFilterComplex(
  probes: ReadonlyArray<VideoProbeInfo>,
  targetWidth: number,
  targetHeight: number,
  targetFps = 30,
  trims?: ReadonlyArray<{ startMs: number; endMs: number }>,
): string {
  const evenW = Math.max(2, Math.floor(targetWidth / 2) * 2);
  const evenH = Math.max(2, Math.floor(targetHeight / 2) * 2);
  const fps = Math.max(1, Math.round(targetFps));

  const filterLines: string[] = [];
  const concatInputs: string[] = [];

  for (let i = 0; i < probes.length; i++) {
    const probe = probes[i];
    if (!probe) continue;

    const rawDurMs = Math.max(50, Math.round(probe.durationMs));
    const rawStart = trims?.[i]?.startMs ?? 0;
    const rawEnd = trims?.[i]?.endMs ?? rawDurMs;
    const startMs = Math.max(0, Math.min(rawDurMs - 50, Math.round(rawStart)));
    const endMs = Math.max(startMs + 50, Math.min(rawDurMs, Math.round(rawEnd)));
    const isTrimmedHead = startMs > 20;
    const isTrimmedTail = rawDurMs - endMs > 20;
    const hasTrim = isTrimmedHead || isTrimmedTail;
    const clipDurSec = Math.max(0.05, (endMs - startMs) / 1000);
    const startSecStr = (startMs / 1000).toFixed(3);
    const endSecStr = (endMs / 1000).toFixed(3);

    const videoTrimPrefix = hasTrim
      ? `trim=start=${startSecStr}:end=${endSecStr},setpts=PTS-STARTPTS,`
      : '';
    const source = `[${i}:v:0]${videoTrimPrefix}`;
    const finish = `setsar=1,fps=${fps},format=yuv420p,setpts=PTS-STARTPTS[v${i}]`;
    if ((probe.width > probe.height) !== (evenW > evenH)) {
      // Preserve the whole foreground. Crop only the blurred background layer.
      filterLines.push(
        `${source}split=2[back${i}][front${i}]`,
        `[back${i}]scale=${evenW}:${evenH}:force_original_aspect_ratio=increase,crop=${evenW}:${evenH},` +
          `setsar=1,gblur=sigma=32,lutyuv=y=val*0.74[bg${i}]`,
        `[front${i}]scale=${evenW}:${evenH}:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1[fg${i}]`,
        `[bg${i}][fg${i}]overlay=(W-w)/2:(H-h)/2:shortest=1,${finish}`,
      );
    } else {
      filterLines.push(
        `${source}scale=${evenW}:${evenH}:force_original_aspect_ratio=decrease,` +
          `pad=${evenW}:${evenH}:(ow-iw)/2:(oh-ih)/2,${finish}`,
      );
    }

    if (probe.hasAudio) {
      const audioTrimPrefix = hasTrim
        ? `atrim=start=${startSecStr}:end=${endSecStr},asetpts=PTS-STARTPTS,`
        : '';
      const needsFadeIn = (isTrimmedHead || i > 0) && clipDurSec >= 0.08;
      const needsFadeOut = (isTrimmedTail || i < probes.length - 1) && clipDurSec >= 0.08;
      const fadeInFilter = needsFadeIn ? ',afade=t=in:st=0:d=0.015' : '';
      const fadeOutStart = Math.max(0.02, clipDurSec - 0.015).toFixed(3);
      const fadeOutFilter = needsFadeOut ? `,afade=t=out:st=${fadeOutStart}:d=0.015` : '';
      filterLines.push(
        `[${i}:a:0]${audioTrimPrefix}aresample=48000:async=1:first_pts=0,` +
          `aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo${fadeInFilter}${fadeOutFilter},asetpts=PTS-STARTPTS[a${i}]`,
      );
    } else {
      const clipSec = clipDurSec.toFixed(3);
      filterLines.push(
        `anullsrc=r=48000:cl=stereo:d=${clipSec},` +
          `aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS[a${i}]`,
      );
    }

    concatInputs.push(`[v${i}][a${i}]`);
  }

  filterLines.push(`${concatInputs.join('')}concat=n=${probes.length}:v=1:a=1[vout][aout]`);
  return filterLines.join(';\n');
}

async function safePublishTempFile(tmpPath: string, outputPath: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await rename(tmpPath, outputPath);
      return;
    } catch (err) {
      const code = getErrnoCode(err);
      if ((code === 'EBUSY' || code === 'EPERM') && attempt < 2) {
        await new Promise((r) => setTimeout(r, 150));
        continue;
      }
      throw err;
    }
  }
}

const encoderProbeCache = new Map<string, ReadonlyArray<'libx264' | 'libopenh264'>>();

/**
 * Inspect `ffmpeg -encoders` once per binary to choose `libx264` with automatic `libopenh264` fallback
 * (required for LGPL BtbN FFmpeg builds which ship `libopenh264` instead of GPL `libx264`).
 */
export async function resolveH264EncoderCandidates(
  ffmpegBin: string,
  signal?: AbortSignal,
): Promise<ReadonlyArray<'libx264' | 'libopenh264'>> {
  const cached = encoderProbeCache.get(ffmpegBin);
  if (cached) return cached;

  try {
    const res = await runProcess(ffmpegBin, ['-nostdin', '-hide_banner', '-encoders'], {
      signal,
      timeoutMs: 10_000,
    });
    const combined = `${res.stdout}\n${res.stderr}`;
    const hasLibx264 = /\blibx264\b/.test(combined);
    const hasOpenh264 = /\blibopenh264\b/.test(combined);
    const ordered: Array<'libx264' | 'libopenh264'> = [];
    if (hasLibx264) ordered.push('libx264');
    if (hasOpenh264) ordered.push('libopenh264');
    if (ordered.length === 0) {
      ordered.push('libx264', 'libopenh264');
    }
    encoderProbeCache.set(ffmpegBin, ordered);
    return ordered;
  } catch {
    return ['libx264', 'libopenh264'];
  }
}

function getVideoEncoderArgs(encoder: 'libx264' | 'libopenh264'): string[] {
  if (encoder === 'libx264') {
    return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'];
  }
  return ['-c:v', 'libopenh264', '-b:v', '4M', '-pix_fmt', 'yuv420p'];
}

/**
 * Best-effort cleanup of stale orphaned concat temp files (`.<output>.<hex>.tmp.mp4`)
 * left behind in `outputDir` by prior crashed runs.
 */
async function cleanupStaleConcatTempFiles(
  outputDir: string,
  outputBaseName: string,
  excludeBaseName: string,
  maxAgeMs = 10 * 60 * 1000,
): Promise<void> {
  const prefix = `.${outputBaseName}.`;
  const suffix = '.tmp.mp4';
  const now = Date.now();
  try {
    const entries = await readdir(outputDir);
    for (const name of entries) {
      if (name === excludeBaseName) continue;
      if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
      const fullPath = path.join(outputDir, name);
      try {
        const st = await stat(fullPath);
        if (now - st.mtimeMs >= maxAgeMs) {
          await rm(fullPath, { force: true });
        }
      } catch {
        // Best-effort cleanup; ignore per-file fs errors.
      }
    }
  } catch {
    // Best-effort cleanup; ignore directory read errors.
  }
}

/**
 * Concatenate ordered video clips with dual-mode FFmpeg strategy:
 * - Mode A (Lossless Copy) when `strategy === 'smart_dual'` and all clips match stream parameters,
 *   automatically falling back to Mode B if lossless copy fails.
 * - Mode B (Standardized Re-encode) normalizing video dimensions/30fps/yuv420p/SAR and injecting
 *   `anullsrc` 48kHz stereo silence for clips lacking audio, encoding with `libx264` -> `libopenh264` fallback.
 */
export async function concatVideoClips(options: ConcatVideoOptions): Promise<ConcatVideoResult> {
  if (options.clips.length === 0) {
    throw new Error('concatVideoClips requires at least one clip');
  }

  const strategy: ConcatStrategy = options.strategy ?? 'smart_dual';
  const ffmpegBin = resolveFfmpegPath(options.ffmpegPath);
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONCAT_TIMEOUT_MS;
  const outputDir = path.dirname(path.resolve(options.outputPath));
  await mkdir(outputDir, { recursive: true });

  const baseTempRoot = options.tempDir ? path.resolve(options.tempDir) : os.tmpdir();
  await mkdir(baseTempRoot, { recursive: true });
  const workTempDir = await mkdtemp(path.join(baseTempRoot, 'flow-vids-concat-'));
  const tmpOutputPath = path.join(
    outputDir,
    `.${path.basename(options.outputPath)}.${crypto.randomBytes(6).toString('hex')}.tmp.mp4`,
  );
  await cleanupStaleConcatTempFiles(
    outputDir,
    path.basename(options.outputPath),
    path.basename(tmpOutputPath),
  );

  try {
    options.onProgress?.({
      phase: 'probing',
      message: `Probing ${options.clips.length} video clip(s)`,
    });

    const probes: VideoProbeInfo[] = [];
    const appliedTrims: AppliedClipTrim[] = [];
    for (const clip of options.clips) {
      const probe = await probeVideoClip(clip.filePath, options.ffprobePath, {
        ffmpegPath: options.ffmpegPath,
        signal: options.signal,
      });
      if (!probe.hasVideo || probe.width <= 0 || probe.height <= 0) {
        throw new Error(`Clip "${clip.filePath}" has no valid video stream`);
      }
      probes.push(probe);

      const rawDurMs = Math.max(50, Math.round(probe.durationMs));
      let trimStartMs = 0;
      let trimEndMs = rawDurMs;

      if (
        (clip.trimStartMs !== null && clip.trimStartMs !== undefined) ||
        (clip.trimEndMs !== null && clip.trimEndMs !== undefined)
      ) {
        const s = Math.max(0, Math.min(rawDurMs, Math.round(clip.trimStartMs ?? 0)));
        const e = Math.max(0, Math.min(rawDurMs, Math.round(clip.trimEndMs ?? rawDurMs)));
        if (s === 0 && e >= rawDurMs - 50) {
          trimStartMs = 0;
          trimEndMs = rawDurMs;
        } else if (e - s >= 200) {
          trimStartMs = s;
          trimEndMs = e;
        }
      } else if (
        clip.autoTrimSilence !== false &&
        (clip.autoTrimSilence ?? options.silenceTrim?.enabled ?? false) &&
        probe.hasAudio
      ) {
        try {
          const analysis = await detectEdgeSilenceForFile(
            clip.filePath,
            ffmpegBin,
            options.silenceTrim,
            options.signal,
          );
          if (analysis.hasSpeech && analysis.trimEndMs - analysis.trimStartMs >= 200) {
            trimStartMs = Math.max(0, Math.min(rawDurMs, analysis.trimStartMs));
            trimEndMs = Math.max(trimStartMs + 200, Math.min(rawDurMs, analysis.trimEndMs));
          }
        } catch {
          // Non-fatal: keep full clip if silence analysis fails
        }
      }

      if (trimStartMs <= 20 && rawDurMs - trimEndMs <= 20) {
        trimStartMs = 0;
        trimEndMs = rawDurMs;
      }

      appliedTrims.push({
        segmentIndex: clip.segmentIndex,
        segmentId: clip.segmentId,
        originalDurationMs: rawDurMs,
        startMs: trimStartMs,
        endMs: trimEndMs,
        trimmedHeadMs: trimStartMs,
        trimmedTailMs: Math.max(0, rawDurMs - trimEndMs),
      });
    }

    const firstProbe = probes[0];
    if (!firstProbe) {
      throw new Error('No probed clips available for concatenation');
    }

    const hasActiveTrim = appliedTrims.some(
      (t) => t.trimmedHeadMs >= 20 || t.trimmedTailMs >= 20,
    );

    let modeUsed: ConcatModeUsed = 'reencode';
    let fallbackReason: string | null = null;
    let videoEncoderUsed: string | null = null;
    let succeeded = false;

    const portrait = options.targetAspectRatio === '9:16';
    const longSide = Math.max(firstProbe.width, firstProbe.height);
    const shortSide = Math.max(2, Math.round(longSide * 9 / 32) * 2);
    const targetW = options.targetWidth ?? (options.targetAspectRatio
      ? (portrait ? shortSide : longSide) : firstProbe.width);
    const targetH = options.targetHeight ?? (options.targetAspectRatio
      ? (portrait ? longSide : shortSide) : firstProbe.height);
    const needsResize = targetW !== firstProbe.width || targetH !== firstProbe.height;
    if (!needsResize && !hasActiveTrim && strategy === 'smart_dual' && canUseLosslessConcat(probes)) {
      options.onProgress?.({
        phase: 'concat_copy',
        message: 'Running lossless stream-copy concatenation',
      });

      const listPath = path.join(workTempDir, 'concat-list.txt');
      const listContent =
        options.clips.map((c) => formatConcatListLine(c.filePath)).join('\n') + '\n';
      await writeFile(listPath, listContent, 'utf8');

      const copyArgs = [
        '-nostdin',
        '-y',
        '-loglevel',
        'error',
        '-nostats',
        '-protocol_whitelist',
        'file,pipe',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        listPath,
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        tmpOutputPath,
      ];

      try {
        const res = await runProcess(ffmpegBin, copyArgs, {
          signal: options.signal,
          timeoutMs,
        });
        if (res.code === 0) {
          const check = await verifyClipFile(tmpOutputPath);
          if (check.valid) {
            modeUsed = 'copy';
            succeeded = true;
          } else {
            fallbackReason = `Lossless output validation failed: ${check.reason ?? 'invalid file'}`;
          }
        } else {
          fallbackReason = `Lossless concat exited with code ${String(res.code)}: ${res.stderr.slice(-300)}`;
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          throw err;
        }
        fallbackReason = `Lossless concat error: ${err instanceof Error ? err.message : String(err)}`;
      }

      if (!succeeded) {
        await rm(tmpOutputPath, { force: true }).catch(() => undefined);
      }
    }

    // Mode B: Standardized Re-encode (direct or automatic fallback from Mode A)
    if (!succeeded) {
      options.onProgress?.({
        phase: 'concat_reencode',
        message: fallbackReason
          ? 'Falling back to standardized re-encode concatenation'
          : 'Running standardized re-encode concatenation',
      });

      const targetFps = options.targetFps ?? 30;
      const filterGraph = buildReencodeFilterComplex(
        probes,
        targetW,
        targetH,
        targetFps,
        appliedTrims,
      );
      const compactFilterGraph = filterGraph.replace(/;\r?\n/g, ';');
      const useInlineFilter = compactFilterGraph.length <= 24_000;
      const filterScriptPath = path.join(workTempDir, 'filter-complex.txt');
      if (!useInlineFilter) {
        await writeFile(filterScriptPath, filterGraph, 'utf8');
      }

      const inputArgs: string[] = [];
      for (const clip of options.clips) {
        inputArgs.push('-i', path.resolve(clip.filePath));
      }

      const encoders =
        options.preferredEncoders && options.preferredEncoders.length > 0
          ? options.preferredEncoders
          : await resolveH264EncoderCandidates(ffmpegBin, options.signal);

      let lastError = 'No H.264 video encoder succeeded';
      for (const encoder of encoders) {
        await rm(tmpOutputPath, { force: true }).catch(() => undefined);
        const reencodeArgs = [
          '-nostdin',
          '-y',
          '-loglevel',
          'error',
          '-nostats',
          ...inputArgs,
          ...(useInlineFilter
            ? ['-filter_complex', compactFilterGraph]
            : ['-filter_complex_script', filterScriptPath]),
          '-map',
          '[vout]',
          '-map',
          '[aout]',
          ...getVideoEncoderArgs(encoder),
          '-c:a',
          'aac',
          '-ar',
          '48000',
          '-ac',
          '2',
          '-b:a',
          '192k',
          '-movflags',
          '+faststart',
          tmpOutputPath,
        ];

        const res = await runProcess(ffmpegBin, reencodeArgs, {
          signal: options.signal,
          timeoutMs,
        });
        if (res.code === 0) {
          const check = await verifyClipFile(tmpOutputPath);
          if (check.valid) {
            modeUsed = 'reencode';
            videoEncoderUsed = encoder;
            succeeded = true;
            break;
          }
          lastError = `Re-encoded output invalid (${encoder}): ${check.reason ?? 'unknown'}`;
        } else {
          lastError = `FFmpeg re-encode (${encoder}) failed with code ${String(res.code)}: ${res.stderr.slice(-500)}`;
        }
      }

      if (!succeeded) {
        throw new Error(lastError);
      }
    }

    // Validate the staged output before replacing any existing final video.
    options.onProgress?.({
      phase: 'verifying',
      message: 'Verifying concatenated video',
    });
    const finalProbe = await probeVideoClip(tmpOutputPath, options.ffprobePath, {
      ffmpegPath: options.ffmpegPath,
      signal: options.signal,
    });
    if (!finalProbe.hasVideo || !(finalProbe.durationMs > 0 && finalProbe.width > 0 && finalProbe.height > 0)) {
      throw new Error('合并结果缺少有效画面或时长，已保留原成片');
    }

    const anchors: ClipAnchor[] = [];
    let cursorMs = 0;
    for (let i = 0; i < options.clips.length; i++) {
      const clip = options.clips[i];
      const trim = appliedTrims[i];
      if (!clip || !trim) continue;
      const effectiveDurMs = Math.max(50, trim.endMs - trim.startMs);
      const startMs = cursorMs;
      const endMs = startMs + effectiveDurMs;
      anchors.push({
        segmentIndex: clip.segmentIndex,
        segmentId: clip.segmentId,
        text: clip.text,
        startMs,
        endMs,
      });
      cursorMs = endMs;
    }

    options.signal?.throwIfAborted();
    await safePublishTempFile(tmpOutputPath, options.outputPath);
    finalProbe.filePath = options.outputPath;

    return {
      outputPath: options.outputPath,
      modeUsed,
      fallbackReason,
      videoEncoderUsed,
      durationMs: finalProbe.durationMs,
      probes,
      finalProbe,
      anchors,
      appliedTrims,
    };
  } finally {
    await rm(tmpOutputPath, { force: true }).catch(() => undefined);
    await cleanupTempDir(workTempDir);
  }
}
