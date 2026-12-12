import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';

export const SAMPLE_RATE = 16000;
export const FRAME_STRIDE_SAMPLES = 320; // 20ms at 16kHz
export const DEFAULT_RMS_FRAME_LEN = 400; // 25ms at 16kHz

const MAX_STDERR_CHARS = 64 * 1024;

export interface DecodedAudio {
  samples: Float32Array;
  sampleRate: number;
  durationMs: number;
}

export interface RmsFrames {
  numFrames: number;
  strideMs: number;
  rmsLinear: Float32Array;
  rmsDb: Float32Array;
  peakLinear: Float32Array;
}

export interface ExtractedWaveformPeaks {
  durationMs: number;
  peaksPerSecond: number;
  peaks: number[];
}

export interface ProbeMediaDurationOptions {
  ffmpegPath?: string;
  signal?: AbortSignal;
}

/**
 * Cross-platform FFmpeg binary resolution:
 * explicit override -> process.env.FFMPEG_PATH -> 'ffmpeg' on PATH.
 */
export function resolveFfmpegPath(explicitPath?: string): string {
  const candidates: string[] = [];

  if (explicitPath && explicitPath.trim().length > 0) {
    candidates.push(explicitPath.trim());
  }
  const envPath = process.env['FFMPEG_PATH'];
  if (envPath && envPath.trim().length > 0) {
    candidates.push(envPath.trim());
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return 'ffmpeg';
}

/**
 * Cross-platform ffprobe binary resolution:
 * explicit override -> process.env.FFPROBE_PATH -> sibling ffprobe(.exe) beside ffmpegPath -> 'ffprobe' on PATH.
 */
export function resolveFfprobePath(explicitPath?: string, ffmpegPath?: string): string {
  const candidates: string[] = [];

  if (explicitPath && explicitPath.trim().length > 0) {
    candidates.push(explicitPath.trim());
  }
  const envPath = process.env['FFPROBE_PATH'];
  if (envPath && envPath.trim().length > 0) {
    candidates.push(envPath.trim());
  }

  const resolvedFfmpeg = ffmpegPath?.trim() || process.env['FFMPEG_PATH']?.trim();
  if (resolvedFfmpeg && existsSync(resolvedFfmpeg)) {
    const dir = path.dirname(resolvedFfmpeg);
    const exeName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
    candidates.push(path.join(dir, exeName));
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return 'ffprobe';
}

/**
 * Probe whether resolved FFmpeg binary is executable.
 */
export async function checkFfmpegAvailable(
  explicitPath?: string,
): Promise<{ available: boolean; path: string | null }> {
  const bin = resolveFfmpegPath(explicitPath);
  if (bin !== 'ffmpeg' && !existsSync(bin)) {
    return { available: false, path: null };
  }

  return new Promise((resolve) => {
    const child = spawn(bin, ['-version'], { windowsHide: true, shell: false });
    let settled = false;
    const finish = (available: boolean) => {
      if (settled) return;
      settled = true;
      resolve({ available, path: available ? bin : null });
    };
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
  });
}

function createAbortError(message = 'Operation aborted'): Error {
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

function runSpawnCapture(
  bin: string,
  args: ReadonlyArray<string>,
  signal?: AbortSignal,
): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError('FFmpeg aborted before start'));
  }

  return new Promise((resolve, reject) => {
    const child = spawn(bin, [...args], {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    let stderrTail = '';
    let settled = false;

    const cleanup = () => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const onAbort = signal
      ? () => {
          if (settled) return;
          settled = true;
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore kill error if already exited
          }
          cleanup();
          reject(createAbortError('FFmpeg process aborted'));
        }
      : null;

    if (signal && onAbort) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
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
        stdout: Buffer.concat(stdoutChunks),
        stderr: stderrTail,
      });
    });
  });
}

function parseDurationFromFfmpegStderr(stderr: string): number | null {
  const match = stderr.match(/Duration:\s*(\d{1,3}):(\d{2}):(\d{2}(?:\.\d+)?)/);
  if (match) {
    const hh = Number(match[1]);
    const mm = Number(match[2]);
    const ss = Number(match[3]);
    if (Number.isFinite(hh) && Number.isFinite(mm) && Number.isFinite(ss)) {
      return Math.round((hh * 3600 + mm * 60 + ss) * 1000);
    }
  }

  const timeMatches = [...stderr.matchAll(/time=(\d{1,3}):(\d{2}):(\d{2}(?:\.\d+)?)/g)];
  const last = timeMatches[timeMatches.length - 1];
  if (last) {
    const hh = Number(last[1]);
    const mm = Number(last[2]);
    const ss = Number(last[3]);
    if (Number.isFinite(hh) && Number.isFinite(mm) && Number.isFinite(ss)) {
      return Math.round((hh * 3600 + mm * 60 + ss) * 1000);
    }
  }
  return null;
}

/**
 * Probe media duration in milliseconds via ffprobe, with FFmpeg header/null-mux fallback
 * when ffprobe is unavailable or the container omits duration metadata.
 */
export async function probeMediaDurationMs(
  filePath: string,
  ffprobePath?: string,
  options: ProbeMediaDurationOptions = {},
): Promise<number> {
  const resolvedFfprobe = resolveFfprobePath(ffprobePath, options.ffmpegPath);

  try {
    const probeRes = await runSpawnCapture(
      resolvedFfprobe,
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      options.signal,
    );
    if (probeRes.code === 0) {
      const parsedSec = Number(probeRes.stdout.toString('utf8').trim());
      if (Number.isFinite(parsedSec) && parsedSec > 0) {
        return Math.round(parsedSec * 1000);
      }
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw err;
    }
    if (getErrnoCode(err) !== 'ENOENT') {
      // Fall through to FFmpeg inspection below
    }
  }

  const ffmpegBin = resolveFfmpegPath(options.ffmpegPath);
  const headerRes = await runSpawnCapture(
    ffmpegBin,
    ['-nostdin', '-hide_banner', '-i', filePath],
    options.signal,
  );
  const parsedHeader = parseDurationFromFfmpegStderr(headerRes.stderr);
  if (parsedHeader !== null && parsedHeader > 0) {
    return parsedHeader;
  }

  const scanRes = await runSpawnCapture(
    ffmpegBin,
    ['-nostdin', '-hide_banner', '-i', filePath, '-vn', '-f', 'null', '-'],
    options.signal,
  );
  if (scanRes.code !== 0) {
    throw new Error(
      `FFmpeg duration probe failed (code ${String(scanRes.code)}): ${scanRes.stderr.slice(-400)}`,
    );
  }
  const parsedScan = parseDurationFromFfmpegStderr(scanRes.stderr);
  if (parsedScan !== null) {
    return parsedScan;
  }
  throw new Error(`Could not determine media duration for ${filePath}`);
}

/**
 * Decode any audio/video file supported by FFmpeg into 16kHz mono Float32Array in [-1, 1].
 * Always passes `-loglevel error -nostats` so stderr never overflows buffers.
 */
export async function extractAudioTo16kMonoFloat32(
  filePath: string,
  ffmpegPath?: string,
  signal?: AbortSignal,
): Promise<DecodedAudio> {
  const bin = resolveFfmpegPath(ffmpegPath);
  const args = [
    '-nostdin',
    '-loglevel',
    'error',
    '-nostats',
    '-threads',
    '0',
    '-i',
    filePath,
    '-vn',
    '-f',
    's16le',
    '-ac',
    '1',
    '-acodec',
    'pcm_s16le',
    '-ar',
    String(SAMPLE_RATE),
    '-',
  ];

  const { code, stdout, stderr } = await runSpawnCapture(bin, args, signal);
  if (code !== 0) {
    throw new Error(`FFmpeg decode failed (code ${String(code)}): ${stderr.slice(-500)}`);
  }

  const sampleCount = Math.floor(stdout.byteLength / 2);
  const samples = new Float32Array(sampleCount);
  const view = new DataView(stdout.buffer, stdout.byteOffset, sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = view.getInt16(i * 2, true) / 32768.0;
  }

  return {
    samples,
    sampleRate: SAMPLE_RATE,
    durationMs: Math.round((sampleCount / SAMPLE_RATE) * 1000),
  };
}

export const decodeAudio16kMono = extractAudioTo16kMonoFloat32;

/**
 * Transcode audio/video to cached 16kHz mono PCM WAV for zero-drift preview seeking.
 */
export async function writePreviewWav16k(
  audioPath: string,
  outWavPath: string,
  ffmpegPath?: string,
  signal?: AbortSignal,
): Promise<string> {
  const bin = resolveFfmpegPath(ffmpegPath);
  await mkdir(path.dirname(outWavPath), { recursive: true });
  const tmpPath = `${outWavPath}.tmp`;

  const args = [
    '-nostdin',
    '-y',
    '-loglevel',
    'error',
    '-nostats',
    '-threads',
    '0',
    '-i',
    audioPath,
    '-vn',
    '-f',
    'wav',
    '-ac',
    '1',
    '-acodec',
    'pcm_s16le',
    '-ar',
    String(SAMPLE_RATE),
    tmpPath,
  ];

  try {
    const { code, stderr } = await runSpawnCapture(bin, args, signal);
    if (code !== 0) {
      throw new Error(
        `FFmpeg preview WAV write failed (code ${String(code)}): ${stderr.slice(-500)}`,
      );
    }
    await rename(tmpPath, outWavPath);
    return outWavPath;
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Compute 20ms-grid RMS envelope (linear & dB) + peak amplitude for boundary refinement & QA.
 */
export function computeRmsFrames(
  samples: Float32Array,
  stride = FRAME_STRIDE_SAMPLES,
  frameLen = DEFAULT_RMS_FRAME_LEN,
): RmsFrames {
  const safeStride = Math.max(1, Math.floor(stride));
  const safeFrameLen = Math.max(1, Math.floor(frameLen));
  const numFrames = Math.max(1, Math.floor(samples.length / safeStride));
  const rmsLinear = new Float32Array(numFrames);
  const rmsDb = new Float32Array(numFrames);
  const peakLinear = new Float32Array(numFrames);

  for (let f = 0; f < numFrames; f++) {
    const center = f * safeStride + Math.floor(safeStride / 2);
    const start = Math.max(0, center - Math.floor(safeFrameLen / 2));
    const end = Math.min(samples.length, start + safeFrameLen);
    let sumSq = 0;
    let peak = 0;
    const count = Math.max(1, end - start);
    for (let i = start; i < end; i++) {
      const v = samples[i] ?? 0;
      const absV = v < 0 ? -v : v;
      if (absV > peak) peak = absV;
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / count);
    rmsLinear[f] = rms;
    rmsDb[f] = 20 * Math.log10(Math.max(rms, 1e-6));
    peakLinear[f] = peak;
  }

  return {
    numFrames,
    strideMs: (safeStride * 1000) / SAMPLE_RATE,
    rmsLinear,
    rmsDb,
    peakLinear,
  };
}

/**
 * Downsample 16kHz audio samples into normalized [0..1] amplitude peaks.
 */
export function computeWaveformPeaks(
  samples: Float32Array,
  peaksPerSecond = 100,
): number[] {
  if (samples.length === 0) return [];
  const safeRate = Math.max(1, peaksPerSecond);
  const bucketSamples = Math.max(1, Math.round(SAMPLE_RATE / safeRate));
  const numPeaks = Math.max(1, Math.ceil(samples.length / bucketSamples));
  const rawPeaks = new Float32Array(numPeaks);
  let globalMax = 0;

  for (let p = 0; p < numPeaks; p++) {
    const start = p * bucketSamples;
    const end = Math.min(samples.length, start + bucketSamples);
    let peak = 0;
    for (let i = start; i < end; i++) {
      const v = samples[i] ?? 0;
      const absV = v < 0 ? -v : v;
      if (absV > peak) peak = absV;
    }
    rawPeaks[p] = peak;
    if (peak > globalMax) globalMax = peak;
  }

  const normDenom = globalMax > 0.02 ? globalMax : 1;
  const peaks: number[] = new Array<number>(numPeaks);
  for (let p = 0; p < numPeaks; p++) {
    const val = (rawPeaks[p] ?? 0) / normDenom;
    const clamped = Math.min(1, Math.max(0, Number.isFinite(val) ? val : 0));
    peaks[p] = Number(clamped.toFixed(4));
  }
  return peaks;
}

/**
 * Decode an audio/video file via FFmpeg and compute normalized [0..1] waveform peaks.
 */
export async function extractWaveformPeaks(
  filePath: string,
  peaksPerSecond = 100,
  ffmpegPath?: string,
  signal?: AbortSignal,
): Promise<ExtractedWaveformPeaks> {
  const safeRate = Math.max(1, peaksPerSecond);
  const decoded = await extractAudioTo16kMonoFloat32(filePath, ffmpegPath, signal);
  const peaks = computeWaveformPeaks(decoded.samples, safeRate);
  return {
    durationMs: decoded.durationMs,
    peaksPerSecond: safeRate,
    peaks,
  };
}
