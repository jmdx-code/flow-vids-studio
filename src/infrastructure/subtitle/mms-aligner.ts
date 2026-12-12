import { readFile } from 'node:fs/promises';
import * as ort from 'onnxruntime-node';
import type { LanguagePack } from '../../domain/language-packs/types.js';
import type {
  ComputeDevicePreference,
  ExecutionProvider,
  PronunciationEntry,
} from '../../shared/types.js';
import { FRAME_STRIDE_SAMPLES, SAMPLE_RATE } from './ffmpeg-audio.js';

export interface MmsAlignerVocab {
  vocab: Record<string, number>;
  idxToToken: string[];
  blankId: number;
  starId: number;
  baseVocabSize: number;
  numClasses: number;
}

export interface MmsAligner extends MmsAlignerVocab {
  session: ort.InferenceSession;
  modelPath: string;
  vocabPath: string;
  intraOpNumThreads: number;
  activeExecutionProvider: ExecutionProvider;
  executionProvider: ExecutionProvider;
  fallbackReason: string | null;
  computeDevice: ComputeDevicePreference;
}

export interface EmissionsResult {
  emissions: Float32Array;
  numFrames: number;
  numClasses: number;
  strideMs: number;
  elapsedMs: number;
}

export interface WordSpan {
  startMs: number;
  endMs: number;
  startFrame: number;
  endFrameExclusive: number;
  score: number;
}

export interface RawAlignedCue {
  index: number;
  displayText: string;
  alignText: string;
  romanText: string;
  convertedZawgyi: boolean;
  hasIgnoredLeadingParen?: boolean;
  hasIgnoredTrailingParen?: boolean;
  rawStartMs: number;
  rawEndMs: number;
  startFrame: number;
  endFrameExclusive: number;
  score: number;
  wordSpans: WordSpan[];
}

export interface AlignLinesResult {
  starFrequency: 'segment' | 'line' | 'edges';
  alignElapsedMs: number;
  cues: RawAlignedCue[];
}

export interface GenerateEmissionsOptions {
  windowSeconds?: number;
  contextSeconds?: number;
  normalizeInput?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: { completedWindows: number; totalWindows: number; ratio: number }) => void;
}

export interface AlignLinesOptions {
  aligner: MmsAlignerVocab;
  emissionsResult: EmissionsResult;
  lines: ReadonlyArray<string>;
  languagePack: LanguagePack;
  pronunciationDict?: ReadonlyArray<PronunciationEntry>;
  starFrequency?: 'segment' | 'line' | 'edges';
  ignoreParenthesizedNotes?: boolean;
}

export interface LoadMmsAlignerOptions {
  intraOpNumThreads?: number;
  computeDevice?: ComputeDevicePreference;
  platform?: NodeJS.Platform;
}

function createAbortError(message = 'MMS alignment aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/**
 * Determine ordered ONNX Runtime execution providers for MMS-FA INT8 wav2vec2 inference.
 * - `cpu`: always `['cpu']`
 * - `auto` on macOS (`darwin`): directly `['cpu']` (CoreML crashes on INT8 wav2vec2)
 * - `auto` on Windows (`win32`): `['dml', 'cpu']`
 * - `auto` on Linux (`linux`): `['cuda', 'cpu']`
 */
export function getCandidateExecutionProviders(
  computeDevice: ComputeDevicePreference,
  platform: NodeJS.Platform = process.platform,
): ExecutionProvider[] {
  if (computeDevice === 'cpu') {
    return ['cpu'];
  }
  if (platform === 'darwin') {
    return ['cpu'];
  }
  if (platform === 'win32') {
    return ['dml', 'cpu'];
  }
  if (platform === 'linux') {
    return ['cuda', 'cpu'];
  }
  return ['cpu'];
}

function verifyLogitsSampleFinite(
  logitsData: Float32Array,
  sampleLimit = 64,
): boolean {
  if (logitsData.length === 0) return false;
  const headCount = Math.min(sampleLimit, logitsData.length);
  for (let i = 0; i < headCount; i++) {
    if (!Number.isFinite(logitsData[i])) return false;
  }
  const tailStart = Math.max(headCount, logitsData.length - sampleLimit);
  for (let i = tailStart; i < logitsData.length; i++) {
    if (!Number.isFinite(logitsData[i])) return false;
  }
  return true;
}

async function createMmsSessionForProvider(
  modelPath: string,
  provider: ExecutionProvider,
  intraOpNumThreads: number,
  expectedBaseVocabSize: number,
): Promise<ort.InferenceSession> {
  const sessionOptions: ort.InferenceSession.SessionOptions = {
    executionProviders: [provider],
    intraOpNumThreads,
    interOpNumThreads: 1,
    logSeverityLevel: 3,
    ...(provider === 'dml'
      ? {
          executionMode: 'sequential',
          enableMemPattern: false,
          graphOptimizationLevel: 'all',
        }
      : provider !== 'cpu'
        ? {
            graphOptimizationLevel: 'all',
          }
        : {}),
  };

  const session = await ort.InferenceSession.create(modelPath, sessionOptions);
  if (provider === 'cpu') {
    return session;
  }

  try {
    const probeSamples = new Float32Array(SAMPLE_RATE);
    for (let i = 0; i < probeSamples.length; i++) {
      probeSamples[i] = 0.001 * Math.sin(i * 0.05);
    }
    const inputName = session.inputNames[0] ?? 'input_values';
    const outputName = session.outputNames[0] ?? 'logits';
    const probeTensor = new ort.Tensor('float32', probeSamples, [1, SAMPLE_RATE]);
    const outputs = await session.run({ [inputName]: probeTensor });
    const logitsTensor = outputs[outputName];
    if (!logitsTensor) {
      throw new Error(`Probe output missing tensor "${outputName}"`);
    }
    const dims = logitsTensor.dims;
    if (
      dims.length !== 3 ||
      (dims[1] ?? 0) <= 0 ||
      (dims[2] ?? 0) !== expectedBaseVocabSize
    ) {
      throw new Error(`Unexpected probe output dims: [${dims.join(',')}]`);
    }
    const logitsData = logitsTensor.data as Float32Array;
    if (!verifyLogitsSampleFinite(logitsData, 128)) {
      throw new Error('Probe logits contained non-finite values');
    }
    return session;
  } catch (err) {
    await session.release().catch(() => undefined);
    throw err;
  }
}

export async function loadMmsAligner(
  modelPath: string,
  vocabPath: string,
  options: LoadMmsAlignerOptions = {},
): Promise<MmsAligner> {
  const rawJson = await readFile(vocabPath, 'utf8');
  const vocabRaw = JSON.parse(rawJson) as Record<string, unknown>;
  const vocab: Record<string, number> = {};
  for (const [k, v] of Object.entries(vocabRaw)) {
    vocab[k.toLowerCase()] = Number(v);
  }
  const baseVocabSize = Object.keys(vocab).length;
  vocab['<star>'] = baseVocabSize;
  const blankId = vocab['<blank>'] ?? 0;

  const idxToToken = new Array<string>(baseVocabSize + 1).fill('<unk>');
  for (const [tok, id] of Object.entries(vocab)) {
    if (id >= 0 && id < idxToToken.length) {
      idxToToken[id] = tok;
    }
  }

  const intraOpNumThreads = Math.max(1, Math.floor(options.intraOpNumThreads ?? 2));
  const computeDevice: ComputeDevicePreference = options.computeDevice ?? 'auto';
  const platform = options.platform ?? process.platform;
  const candidates = getCandidateExecutionProviders(computeDevice, platform);

  let session: ort.InferenceSession | null = null;
  let activeExecutionProvider: ExecutionProvider = 'cpu';
  const fallbackNotes: string[] = [];

  if (computeDevice === 'auto' && platform === 'darwin') {
    fallbackNotes.push('darwin: CoreML bypassed for INT8 wav2vec2 stability (using CPU)');
  }

  for (const candidate of candidates) {
    try {
      session = await createMmsSessionForProvider(
        modelPath,
        candidate,
        intraOpNumThreads,
        baseVocabSize,
      );
      activeExecutionProvider = candidate;
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (candidate === 'cpu') {
        throw err;
      }
      fallbackNotes.push(`${candidate}: ${msg}`);
    }
  }

  if (!session) {
    throw new Error('Failed to create MMS ONNX InferenceSession on any execution provider');
  }

  return {
    session,
    vocab,
    idxToToken,
    blankId,
    starId: baseVocabSize,
    baseVocabSize,
    numClasses: baseVocabSize + 1,
    modelPath,
    vocabPath,
    intraOpNumThreads,
    activeExecutionProvider,
    executionProvider: activeExecutionProvider,
    fallbackReason: fallbackNotes.length > 0 ? fallbackNotes.join('; ') : null,
    computeDevice,
  };
}

function normalizeWaveform(samples: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    sum += samples[i] ?? 0;
  }
  const mean = sum / Math.max(1, samples.length);

  let sqSum = 0;
  for (let i = 0; i < samples.length; i++) {
    const d = (samples[i] ?? 0) - mean;
    sqSum += d * d;
  }
  const invStd = 1 / Math.sqrt(sqSum / Math.max(1, samples.length) + 1e-7);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    out[i] = ((samples[i] ?? 0) - mean) * invStd;
  }
  return out;
}

function logSoftmaxInPlace(arr: Float32Array, offset: number, len: number): void {
  let maxVal = -Infinity;
  for (let i = 0; i < len; i++) {
    const v = arr[offset + i] ?? -Infinity;
    if (v > maxVal) maxVal = v;
  }
  let sumExp = 0;
  for (let i = 0; i < len; i++) {
    sumExp += Math.exp((arr[offset + i] ?? -Infinity) - maxVal);
  }
  const logSumExp = maxVal + Math.log(Math.max(sumExp, 1e-30));
  for (let i = 0; i < len; i++) {
    arr[offset + i] = (arr[offset + i] ?? -Infinity) - logSumExp;
  }
}

/**
 * Run windowed MMS-FA ONNX inference and return flat Float32Array [numFrames * (baseVocabSize + 1)]
 * where the last class is <star> with logProb = 0.0.
 */
export async function generateEmissions(
  aligner: MmsAligner,
  samples: Float32Array,
  options: GenerateEmissionsOptions = {},
): Promise<EmissionsResult> {
  if (options.signal?.aborted) {
    throw createAbortError();
  }

  const tStart = performance.now();
  const windowSeconds = options.windowSeconds ?? 30;
  const contextSeconds = options.contextSeconds ?? 2;
  const normalizeInput = options.normalizeInput ?? false;

  const ratio = FRAME_STRIDE_SAMPLES; // 320 samples = 20ms
  const windowSamples = windowSeconds * SAMPLE_RATE;
  const contextSamples = contextSeconds * SAMPLE_RATE;
  const windowFrames = Math.floor(windowSamples / ratio);
  const contextFrames = Math.floor(contextSamples / ratio);

  const workSamples = normalizeInput ? normalizeWaveform(samples) : samples;
  const numWindows = Math.max(1, Math.ceil(workSamples.length / windowSamples));
  const extensionSamples = Math.max(0, numWindows * windowSamples - workSamples.length);
  const paddedLen = contextSamples + workSamples.length + extensionSamples + contextSamples;
  const padded = new Float32Array(paddedLen);
  padded.set(workSamples, contextSamples);

  const chunkLen = windowSamples + 2 * contextSamples;
  const totalRealFrames = Math.max(1, Math.floor(workSamples.length / ratio));
  const numClasses = aligner.numClasses;
  const baseClasses = aligner.baseVocabSize;
  const emissions = new Float32Array(totalRealFrames * numClasses);

  const inputName = aligner.session.inputNames[0] ?? 'input_values';
  const outputName = aligner.session.outputNames[0] ?? 'logits';

  let outFrameCursor = 0;
  for (let w = 0; w < numWindows; w++) {
    if (options.signal?.aborted) {
      throw createAbortError('MMS inference cancelled');
    }

    const sliceStart = w * windowSamples;
    const chunk = padded.subarray(sliceStart, sliceStart + chunkLen);

    let logitsTensor: ort.Tensor | undefined;
    try {
      const activeInputName = aligner.session.inputNames[0] ?? inputName;
      const activeOutputName = aligner.session.outputNames[0] ?? outputName;
      const inputTensor = new ort.Tensor('float32', chunk, [1, chunkLen]);
      const outputs = await aligner.session.run({ [activeInputName]: inputTensor });
      logitsTensor = outputs[activeOutputName];
      if (!logitsTensor) {
        throw new Error(`MMS ONNX output missing tensor "${activeOutputName}"`);
      }
      if (!verifyLogitsSampleFinite(logitsTensor.data as Float32Array)) {
        throw new Error(
          `MMS ${aligner.activeExecutionProvider} logits contained non-finite values`,
        );
      }
    } catch (err) {
      if (isAbortError(err) || options.signal?.aborted) {
        throw createAbortError('MMS inference cancelled');
      }
      if (aligner.activeExecutionProvider === 'cpu') {
        throw err;
      }

      const failedProvider = aligner.activeExecutionProvider;
      const failMsg = err instanceof Error ? err.message : String(err);
      await aligner.session.release().catch(() => undefined);
      const cpuSession = await createMmsSessionForProvider(
        aligner.modelPath,
        'cpu',
        aligner.intraOpNumThreads,
        aligner.baseVocabSize,
      );
      aligner.session = cpuSession;
      aligner.activeExecutionProvider = 'cpu';
      aligner.executionProvider = 'cpu';
      aligner.fallbackReason = `${failedProvider} runtime fallback: ${failMsg}`;

      const cpuInputName = aligner.session.inputNames[0] ?? inputName;
      const cpuOutputName = aligner.session.outputNames[0] ?? outputName;
      const retryInput = new ort.Tensor('float32', chunk, [1, chunkLen]);
      const retryOutputs = await aligner.session.run({ [cpuInputName]: retryInput });
      logitsTensor = retryOutputs[cpuOutputName];
      if (!logitsTensor) {
        throw new Error(`MMS CPU fallback output missing tensor "${cpuOutputName}"`);
      }
    }

    const dims = logitsTensor.dims;
    const tChunk = dims[1] ?? 0;
    const cChunk = dims[2] ?? 0;
    const logitsData = logitsTensor.data as Float32Array;

    const framesToCopy = Math.min(
      windowFrames,
      totalRealFrames - outFrameCursor,
      Math.max(0, tChunk - contextFrames),
    );

    const rowScratch = new Float32Array(cChunk);
    for (let f = 0; f < framesToCopy; f++) {
      const srcFrame = contextFrames + f;
      const srcOffset = srcFrame * cChunk;
      for (let c = 0; c < cChunk; c++) {
        rowScratch[c] = Number(logitsData[srcOffset + c] ?? -100);
      }
      logSoftmaxInPlace(rowScratch, 0, cChunk);

      const dstOffset = (outFrameCursor + f) * numClasses;
      for (let c = 0; c < baseClasses; c++) {
        emissions[dstOffset + c] = rowScratch[c] ?? -100;
      }
      emissions[dstOffset + aligner.starId] = 0.0;
    }
    outFrameCursor += framesToCopy;

    options.onProgress?.({
      completedWindows: w + 1,
      totalWindows: numWindows,
      ratio: (w + 1) / numWindows,
    });
  }

  const totalDurationMs = (samples.length * 1000) / SAMPLE_RATE;
  const strideMs = totalDurationMs / totalRealFrames;
  return {
    emissions,
    numFrames: totalRealFrames,
    numClasses,
    strideMs,
    elapsedMs: Math.round(performance.now() - tStart),
  };
}

/**
 * Band-pruned Viterbi CTC forced alignment.
 */
export function forcedAlignCtc(
  emissions: Float32Array,
  numFrames: number,
  numClasses: number,
  targets: Int32Array,
  blankId = 0,
): { path: Int32Array; scores: Float32Array } {
  const T = numFrames;
  const L = targets.length;
  if (L === 0) {
    throw new Error('forcedAlignCtc: targets cannot be empty');
  }

  let R = 0;
  for (let i = 1; i < L; i++) {
    if (targets[i] === targets[i - 1]) R++;
  }
  if (T < L + R) {
    throw new Error(`Targets length too long for CTC: T=${T}, L=${L}, R=${R}`);
  }

  const S = 2 * L + 1;
  const alphas = new Float32Array(2 * S);
  alphas.fill(-Infinity);

  const backPtrOffset = new Int32Array(Math.max(1, T - 1));
  const backPtrSeek = new Int32Array(Math.max(1, T - 1));
  const backPtrSteps = new Uint8Array(S * Math.max(1, T));

  let start = T - (L + R) > 0 ? 0 : 1;
  let end = S === 1 ? 1 : 2;
  for (let i = start; i < end; i++) {
    const labelIdx = i % 2 === 0 ? blankId : (targets[i >> 1] ?? blankId);
    alphas[i] = emissions[labelIdx] ?? -Infinity;
  }

  let seek = 0;
  for (let t = 1; t < T; t++) {
    if (T - t <= L + R) {
      if (start % 2 === 1 && targets[start >> 1] !== targets[(start >> 1) + 1]) {
        start += 1;
      }
      start += 1;
    }
    if (t <= L + R) {
      if (end % 2 === 0 && end < 2 * L && targets[(end >> 1) - 1] !== targets[end >> 1]) {
        end += 1;
      }
      end += 1;
    }

    let startLoop = start;
    const curBase = (t % 2) * S;
    const prevBase = ((t - 1) % 2) * S;
    alphas.fill(-Infinity, curBase, curBase + S);

    backPtrSeek[t - 1] = seek;
    backPtrOffset[t - 1] = start;
    const frameBase = t * numClasses;

    if (start === 0) {
      alphas[curBase] =
        (alphas[prevBase] ?? -Infinity) + (emissions[frameBase + blankId] ?? -Infinity);
      startLoop += 1;
      seek += 1;
    }

    for (let i = startLoop; i < end; i++) {
      const x0 = alphas[prevBase + i] ?? -Infinity;
      const x1 = alphas[prevBase + i - 1] ?? -Infinity;
      let x2 = -Infinity;
      const labelIdx = i % 2 === 0 ? blankId : (targets[i >> 1] ?? blankId);

      if (i % 2 !== 0 && i !== 1 && targets[i >> 1] !== targets[(i >> 1) - 1]) {
        x2 = alphas[prevBase + i - 2] ?? -Infinity;
      }

      let best = x0;
      let step = 0;
      if (x1 > best) {
        best = x1;
        step = 1;
      }
      if (x2 > best) {
        best = x2;
        step = 2;
      }

      backPtrSteps[seek + i - startLoop] = step;
      alphas[curBase + i] = best + (emissions[frameBase + labelIdx] ?? -Infinity);
    }
    seek += end - startLoop;
  }

  const lastBase = ((T - 1) % 2) * S;
  const lastA = alphas[lastBase + S - 1] ?? -Infinity;
  const lastB = alphas[lastBase + S - 2] ?? -Infinity;
  let ltrIdx = lastA > lastB ? S - 1 : S - 2;
  const path = new Int32Array(T);
  const scores = new Float32Array(T);

  for (let t = T - 1; t >= 0; t--) {
    const lblIdx = ltrIdx % 2 === 0 ? blankId : (targets[ltrIdx >> 1] ?? blankId);
    path[t] = lblIdx;
    scores[t] = emissions[t * numClasses + lblIdx] ?? -Infinity;
    if (t > 0) {
      const bpIdx = (backPtrSeek[t - 1] ?? 0) + ltrIdx - (backPtrOffset[t - 1] ?? 0);
      ltrIdx -= backPtrSteps[bpIdx] ?? 0;
    }
  }

  return { path, scores };
}

interface CtcSegment {
  labelId: number;
  label: string;
  start: number;
  end: number;
}

function mergeRepeats(path: Int32Array, idxToToken: ReadonlyArray<string>): CtcSegment[] {
  const segments: CtcSegment[] = [];
  let i1 = 0;
  while (i1 < path.length) {
    let i2 = i1 + 1;
    while (i2 < path.length && path[i1] === path[i2]) {
      i2++;
    }
    const labelId = path[i1] ?? 0;
    segments.push({
      labelId,
      label: idxToToken[labelId] ?? '<unk>',
      start: i1,
      end: i2 - 1,
    });
    i1 = i2;
  }
  return segments;
}

function getTightTokenSpans(
  tokenCharsList: ReadonlyArray<ReadonlyArray<string>>,
  segments: ReadonlyArray<CtcSegment>,
  blankLabel: string,
): Array<{ startFrame: number; endFrameInclusive: number }> {
  let ltrIdx = 0;
  let tokIdx = 0;
  const intervals: Array<[number, number]> = [];
  let startSeg = 0;

  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const seg = segments[segIdx];
    if (!seg) continue;
    if (tokIdx >= tokenCharsList.length) break;
    if (seg.label === blankLabel) continue;

    const curToken = tokenCharsList[tokIdx];
    if (!curToken) continue;
    const expectedLtr = curToken[ltrIdx];
    if (seg.label !== expectedLtr) {
      throw new Error(
        `Span mismatch at token ${tokIdx}: got "${seg.label}", expected "${String(expectedLtr)}"`,
      );
    }
    if (ltrIdx === 0) startSeg = segIdx;
    if (ltrIdx === curToken.length - 1) {
      ltrIdx = 0;
      tokIdx++;
      intervals.push([startSeg, segIdx]);
      while (tokIdx < tokenCharsList.length && (tokenCharsList[tokIdx]?.length ?? 0) === 0) {
        intervals.push([segIdx, segIdx]);
        tokIdx++;
      }
    } else {
      ltrIdx++;
    }
  }

  return intervals.map(([s, e]) => ({
    startFrame: segments[s]?.start ?? 0,
    endFrameInclusive: segments[e]?.end ?? 0,
  }));
}

interface TokenMeta {
  kind: 'star' | 'word';
  lineIndex: number;
  wordIndex?: number;
}

function detectIgnoredParens(
  normalizedText: string,
  ignoreParenthesizedNotes: boolean,
): { hasIgnoredLeadingParen: boolean; hasIgnoredTrailingParen: boolean } {
  if (!ignoreParenthesizedNotes) {
    return { hasIgnoredLeadingParen: false, hasIgnoredTrailingParen: false };
  }
  const trimmed = normalizedText.trim();
  const withoutParens = trimmed.replace(/[(\uFF08][^()\uFF08\uFF09]{1,80}[)\uFF09]/g, ' ');
  if (withoutParens === trimmed || withoutParens.trim().length === 0) {
    return { hasIgnoredLeadingParen: false, hasIgnoredTrailingParen: false };
  }
  const hasIgnoredTrailingParen =
    /[(\uFF08][^()\uFF08\uFF09]{1,80}[)\uFF09][\s။၊.,!?;:"'“”‘’]*$/.test(trimmed);
  const hasIgnoredLeadingParen =
    /^[\s။၊.,!?;:"'“”‘’]*[(\uFF08][^()\uFF08\uFF09]{1,80}[)\uFF09]/.test(trimmed);
  return { hasIgnoredLeadingParen, hasIgnoredTrailingParen };
}

/**
 * Align pre-split subtitle lines onto acoustic emissions via LanguagePack transliteration
 * while preserving exact Display Track text.
 */
export function alignLines({
  aligner,
  emissionsResult,
  lines,
  languagePack,
  pronunciationDict = [],
  starFrequency = 'segment',
  ignoreParenthesizedNotes = true,
}: AlignLinesOptions): AlignLinesResult {
  const tStart = performance.now();
  const { emissions, numFrames, numClasses, strideMs } = emissionsResult;

  const preparedLines = lines.map((raw, lineIndex) => {
    const displayText = String(raw ?? '').trim();
    const normalized = languagePack.normalizeText(displayText);
    const convertedZawgyi = normalized !== displayText.normalize('NFC');
    const { hasIgnoredLeadingParen, hasIgnoredTrailingParen } = detectIgnoredParens(
      normalized,
      ignoreParenthesizedNotes,
    );

    const alignText = languagePack
      .prepareForAlignment(displayText, pronunciationDict, ignoreParenthesizedNotes)
      .trim();

    const rawRomanTokens = languagePack
      .romanizeForMms(alignText)
      .map((token) => token.toLowerCase().replace(/\s+/g, ''))
      .filter(Boolean);

    const romanWords =
      starFrequency === 'line'
        ? rawRomanTokens.length > 0
          ? [rawRomanTokens.join('')]
          : []
        : rawRomanTokens;

    return {
      lineIndex,
      displayText,
      alignText,
      convertedZawgyi,
      hasIgnoredLeadingParen,
      hasIgnoredTrailingParen,
      romanWords,
    };
  });

  const tokenCharsList: string[][] = [];
  const tokenMeta: TokenMeta[] = [];

  if (starFrequency === 'segment' || starFrequency === 'line') {
    for (const item of preparedLines) {
      for (let wIdx = 0; wIdx < item.romanWords.length; wIdx++) {
        const romanWord = item.romanWords[wIdx] ?? '';
        const chars = [...romanWord].filter((ch) => aligner.vocab[ch] !== undefined);
        if (chars.length === 0) continue;
        tokenCharsList.push(['<star>']);
        tokenMeta.push({ kind: 'star', lineIndex: item.lineIndex });
        tokenCharsList.push(chars);
        tokenMeta.push({ kind: 'word', lineIndex: item.lineIndex, wordIndex: wIdx });
      }
    }
    tokenCharsList.push(['<star>']);
    tokenMeta.push({ kind: 'star', lineIndex: -1 });
  } else {
    tokenCharsList.push(['<star>']);
    tokenMeta.push({ kind: 'star', lineIndex: -1 });
    for (const item of preparedLines) {
      for (let wIdx = 0; wIdx < item.romanWords.length; wIdx++) {
        const romanWord = item.romanWords[wIdx] ?? '';
        const chars = [...romanWord].filter((ch) => aligner.vocab[ch] !== undefined);
        if (chars.length === 0) continue;
        tokenCharsList.push(chars);
        tokenMeta.push({ kind: 'word', lineIndex: item.lineIndex, wordIndex: wIdx });
      }
    }
    tokenCharsList.push(['<star>']);
    tokenMeta.push({ kind: 'star', lineIndex: -1 });
  }

  const targetIds: number[] = [];
  for (const chars of tokenCharsList) {
    for (const ch of chars) {
      const id = aligner.vocab[ch];
      if (id !== undefined) {
        targetIds.push(id);
      }
    }
  }

  // Handle degenerate case where all lines were non-speech symbols / empty
  const hasAlignableTokens = tokenMeta.some((m) => m.kind === 'word');
  if (!hasAlignableTokens || targetIds.length === 0) {
    return {
      starFrequency,
      alignElapsedMs: Math.round(performance.now() - tStart),
      cues: preparedLines.map((item, idx) => ({
        index: idx + 1,
        displayText: item.displayText,
        alignText: item.alignText,
        romanText: item.romanWords.join(' '),
        convertedZawgyi: item.convertedZawgyi,
        hasIgnoredLeadingParen: item.hasIgnoredLeadingParen,
        hasIgnoredTrailingParen: item.hasIgnoredTrailingParen,
        rawStartMs: 0,
        rawEndMs: 0,
        startFrame: 0,
        endFrameExclusive: 0,
        score: -99,
        wordSpans: [],
      })),
    };
  }

  const { path, scores } = forcedAlignCtc(
    emissions,
    numFrames,
    numClasses,
    Int32Array.from(targetIds),
    aligner.blankId,
  );
  const blankLabel = aligner.idxToToken[aligner.blankId] ?? '<blank>';
  const segments = mergeRepeats(path, aligner.idxToToken);
  const spans = getTightTokenSpans(tokenCharsList, segments, blankLabel);

  const lineWords: WordSpan[][] = preparedLines.map(() => []);
  for (let i = 0; i < spans.length; i++) {
    const meta = tokenMeta[i];
    const sp = spans[i];
    if (!meta || !sp || meta.kind !== 'word') continue;

    const fStart = sp.startFrame;
    const fEndExcl = sp.endFrameInclusive + 1;
    let sumScore = 0;
    for (let f = fStart; f < fEndExcl; f++) {
      sumScore += scores[f] ?? 0;
    }
    const meanScore = sumScore / Math.max(1, fEndExcl - fStart);
    const bucket = lineWords[meta.lineIndex];
    if (bucket) {
      bucket.push({
        startMs: Math.round(fStart * strideMs),
        endMs: Math.round(fEndExcl * strideMs),
        startFrame: fStart,
        endFrameExclusive: fEndExcl,
        score: meanScore,
      });
    }
  }

  const rawAligned: RawAlignedCue[] = preparedLines.map((item, idx) => {
    const ws = lineWords[idx] ?? [];
    const firstWord = ws[0];
    const lastWord = ws[ws.length - 1];
    const startMs = firstWord ? firstWord.startMs : 0;
    const endMs = lastWord ? lastWord.endMs : 0;
    const startFrame = firstWord ? firstWord.startFrame : 0;
    const endFrameExclusive = lastWord ? lastWord.endFrameExclusive : 0;

    let frameSum = 0;
    for (let f = startFrame; f < endFrameExclusive; f++) {
      frameSum += scores[f] ?? 0;
    }
    const meanScore =
      endFrameExclusive > startFrame
        ? frameSum / (endFrameExclusive - startFrame)
        : -99;

    return {
      index: idx + 1,
      displayText: item.displayText,
      alignText: item.alignText,
      romanText: item.romanWords.join(' '),
      convertedZawgyi: item.convertedZawgyi,
      hasIgnoredLeadingParen: item.hasIgnoredLeadingParen,
      hasIgnoredTrailingParen: item.hasIgnoredTrailingParen,
      rawStartMs: startMs,
      rawEndMs: endMs,
      startFrame,
      endFrameExclusive,
      score: Number(meanScore.toFixed(4)),
      wordSpans: ws,
    };
  });

  return {
    starFrequency,
    alignElapsedMs: Math.round(performance.now() - tStart),
    cues: rawAligned,
  };
}
