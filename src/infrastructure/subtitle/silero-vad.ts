import * as ort from 'onnxruntime-node';
import { FRAME_STRIDE_SAMPLES, SAMPLE_RATE } from './ffmpeg-audio.js';

export interface SpeechIsland {
  startMs: number;
  endMs: number;
}

export interface SileroVadOptions {
  intraOpNumThreads?: number;
  startThreshold?: number;
  endThreshold?: number;
  minSpeechMs?: number;
  mergeGapMs?: number;
  padMs?: number;
  signal?: AbortSignal;
}

export interface SileroVadResult {
  chunkProbs: Float32Array;
  chunkMs: number;
  speechProb20ms: Float32Array;
  frameMs: number;
  speechIslands: SpeechIsland[];
}

export interface SileroVadSession {
  session: ort.InferenceSession;
  modelPath: string;
  intraOpNumThreads: number;
}

const CHUNK_SIZE = 512; // 32ms at 16kHz
const CONTEXT_SIZE = 64;
const EFFECTIVE_SIZE = CHUNK_SIZE + CONTEXT_SIZE; // 576
const STATE_SIZE = 2 * 1 * 128;

function createAbortError(message = 'Silero VAD aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export async function loadSileroVad(
  modelPath: string,
  options: { intraOpNumThreads?: number } = {},
): Promise<SileroVadSession> {
  const intraOpNumThreads = Math.max(1, Math.floor(options.intraOpNumThreads ?? 1));
  const session = await ort.InferenceSession.create(modelPath, {
    executionProviders: ['cpu'],
    intraOpNumThreads,
    interOpNumThreads: 1,
  });
  return { session, modelPath, intraOpNumThreads };
}

/**
 * Extract contiguous speech islands using hysteresis thresholding + short gap merging.
 */
export function extractSpeechIslands(
  speechProb20ms: Float32Array,
  frameMs = 20,
  options: Pick<
    SileroVadOptions,
    'startThreshold' | 'endThreshold' | 'minSpeechMs' | 'mergeGapMs' | 'padMs'
  > = {},
): SpeechIsland[] {
  const startThreshold = options.startThreshold ?? 0.45;
  const endThreshold = options.endThreshold ?? 0.25;
  const minSpeechMs = options.minSpeechMs ?? 80;
  const mergeGapMs = options.mergeGapMs ?? 120;
  const padMs = options.padMs ?? 40;

  const raw: SpeechIsland[] = [];
  let active = false;
  let startIdx = 0;

  for (let i = 0; i < speechProb20ms.length; i++) {
    const p = speechProb20ms[i] ?? 0;
    if (!active && p >= startThreshold) {
      active = true;
      startIdx = i;
    } else if (active && p < endThreshold) {
      active = false;
      raw.push({
        startMs: Math.round(startIdx * frameMs),
        endMs: Math.round(i * frameMs),
      });
    }
  }
  if (active) {
    raw.push({
      startMs: Math.round(startIdx * frameMs),
      endMs: Math.round(speechProb20ms.length * frameMs),
    });
  }

  const merged: SpeechIsland[] = [];
  for (const seg of raw) {
    const last = merged[merged.length - 1];
    if (last && seg.startMs - last.endMs <= mergeGapMs) {
      last.endMs = seg.endMs;
    } else {
      merged.push({ ...seg });
    }
  }

  const totalMs = Math.round(speechProb20ms.length * frameMs);
  return merged
    .filter((seg) => seg.endMs - seg.startMs >= minSpeechMs)
    .map((seg) => ({
      startMs: Math.max(0, seg.startMs - padMs),
      endMs: Math.min(totalMs, seg.endMs + padMs),
    }));
}

/**
 * Run Silero VAD v5 ONNX on 16kHz mono waveform (512-sample chunks + 64-sample context = 576 float32).
 * Maps 32ms chunk probabilities onto the 20ms frame grid and extracts hysteresis speech islands.
 */
export async function runSileroVad(
  samples: Float32Array,
  modelPathOrSession: string | SileroVadSession,
  options: SileroVadOptions = {},
): Promise<SileroVadResult> {
  if (options.signal?.aborted) {
    throw createAbortError();
  }

  const ownsSession = typeof modelPathOrSession === 'string';
  const vadSession = ownsSession
    ? await loadSileroVad(modelPathOrSession, {
        intraOpNumThreads: options.intraOpNumThreads,
      })
    : modelPathOrSession;

  try {
    const numChunks = Math.max(1, Math.ceil(samples.length / CHUNK_SIZE));
    const chunkProbs = new Float32Array(numChunks);

    let state = new Float32Array(STATE_SIZE);
    let context = new Float32Array(CONTEXT_SIZE);
    const srTensor = new ort.Tensor('int64', BigInt64Array.from([BigInt(SAMPLE_RATE)]), []);

    for (let c = 0; c < numChunks; c++) {
      if (c % 16 === 0 && options.signal?.aborted) {
        throw createAbortError();
      }

      const start = c * CHUNK_SIZE;
      const windowBuf = new Float32Array(EFFECTIVE_SIZE);
      windowBuf.set(context, 0);
      const available = Math.min(CHUNK_SIZE, Math.max(0, samples.length - start));
      if (available > 0) {
        windowBuf.set(samples.subarray(start, start + available), CONTEXT_SIZE);
      }

      const inputTensor = new ort.Tensor('float32', windowBuf, [1, EFFECTIVE_SIZE]);
      const stateTensor = new ort.Tensor('float32', state, [2, 1, 128]);
      const out = await vadSession.session.run({
        input: inputTensor,
        state: stateTensor,
        sr: srTensor,
      });

      const outputTensor = out['output'];
      const stateNTensor = out['stateN'];
      if (!outputTensor || !stateNTensor) {
        throw new Error('Silero VAD ONNX output missing "output" or "stateN" tensor');
      }

      const probRaw = outputTensor.data[0];
      chunkProbs[c] = typeof probRaw === 'number' ? probRaw : Number(probRaw ?? 0);

      const nextStateData = stateNTensor.data;
      if (nextStateData instanceof Float32Array) {
        state = Float32Array.from(nextStateData);
      } else {
        const nextState = new Float32Array(STATE_SIZE);
        for (let i = 0; i < Math.min(STATE_SIZE, nextStateData.length); i++) {
          nextState[i] = Number(nextStateData[i] ?? 0);
        }
        state = nextState;
      }
      context = Float32Array.from(windowBuf.subarray(EFFECTIVE_SIZE - CONTEXT_SIZE));
    }

    const numFrames = Math.max(1, Math.floor(samples.length / FRAME_STRIDE_SAMPLES));
    const speechProb20ms = new Float32Array(numFrames);
    const chunkMs = (CHUNK_SIZE * 1000) / SAMPLE_RATE; // 32ms
    const frameMs = (FRAME_STRIDE_SAMPLES * 1000) / SAMPLE_RATE; // 20ms

    for (let f = 0; f < numFrames; f++) {
      const centerMs = (f + 0.5) * frameMs;
      const cIdx = Math.min(numChunks - 1, Math.max(0, Math.floor(centerMs / chunkMs)));
      speechProb20ms[f] = chunkProbs[cIdx] ?? 0;
    }

    const speechIslands = extractSpeechIslands(speechProb20ms, frameMs, options);
    return {
      chunkProbs,
      chunkMs,
      speechProb20ms,
      frameMs,
      speechIslands,
    };
  } finally {
    if (ownsSession) {
      await vadSession.session.release().catch(() => undefined);
    }
  }
}
