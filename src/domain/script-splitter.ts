import { normalizeSpreadsheetCellQuotes } from '../shared/clipboard-parser.js';
import {
  DEFAULT_PLATFORM_MODEL_SPECS,
  estimateGenerationCredits,
  findModelSpec,
  isRetiredFlowModelId,
  resolveDurationForSpeechSec,
  type ModelId,
  type PlatformModelSpec,
  type VideoResolution,
} from '../shared/platform-models.js';
import {
  DEFAULT_PROMPT_TEMPLATES,
  type PromptTemplate,
  type VideoProject,
  type VideoProjectPatch,
  type VideoSegment,
} from '../shared/types.js';
import { assignImagesToSegments } from './image-assigner.js';
import {
  cleanAndSplitBurmeseScript,
  isLikelyZawgyi,
} from './language-packs/myanmar.js';
import { getLanguagePack } from './language-packs/registry.js';
import type { LanguagePack } from './language-packs/types.js';
import { resolveSegmentPrompt } from './prompt-renderer.js';

const FORCED_SPLIT_MARKER_RE = /\s*\/\/\/\s*/;
const SRT_ARROW_TIMESTAMP_LINE_RE =
  /^\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}(?:\s+.*)?$/;
const SRT_SINGLE_TIMESTAMP_LINE_RE = /^\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}$/;

export interface SplitScriptParams {
  rawScript: string;
  languageId: string;
  maxSyllablesPerSegment: number;
  syllablesPerSec: number;
  modelSpec: PlatformModelSpec;
  resolution: VideoResolution;
  outputsPerPrompt: number;
  customSpecs?: ReadonlyArray<PlatformModelSpec>;
}

export interface PlannedScriptSegment {
  segmentIndex: number;
  segmentText: string;
  syllableCount: number;
  estimatedSpeechSec: number;
  targetDurationSec: number;
  estimatedCredits: number;
}

export interface SplitScriptResult {
  segments: PlannedScriptSegment[];
  estimatedTotalDurationSec: number;
  estimatedTotalCredits: number;
  zawgyiConverted: boolean;
}

export interface RecalculateProjectPlanInput {
  project: VideoProject;
  patch?: VideoProjectPatch;
  templates?: ReadonlyArray<PromptTemplate>;
  templateBodyOverride?: string;
  customSpecs?: ReadonlyArray<PlatformModelSpec>;
  immediateSpeechEnabled?: boolean;
  now?: number;
  createSegmentId?: (projectId: string, segmentIndex: number) => string;
}

function extractScriptParagraphGroups(rawText: string): string[][] {
  const unwrapped = normalizeSpreadsheetCellQuotes(
    String(rawText ?? '')
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n'),
  );
  const rawLines = unwrapped.split('\n');
  const groups: string[][] = [];
  let currentGroup: string[] = [];

  const flushGroup = (): void => {
    if (currentGroup.length > 0) {
      groups.push(currentGroup);
      currentGroup = [];
    }
  };

  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = (rawLines[i] ?? '').trim();
    if (!trimmed || trimmed === '"') {
      flushGroup();
      continue;
    }
    if (
      SRT_ARROW_TIMESTAMP_LINE_RE.test(trimmed) ||
      SRT_SINGLE_TIMESTAMP_LINE_RE.test(trimmed)
    ) {
      continue;
    }
    if (/^\d+$/.test(trimmed)) {
      const nextTrimmed = (rawLines[i + 1] ?? '').trim();
      if (SRT_ARROW_TIMESTAMP_LINE_RE.test(nextTrimmed)) continue;
    }
    // Split on explicit forced-split markers `///` within a paragraph, keeping each part as its own hard group
    if (FORCED_SPLIT_MARKER_RE.test(trimmed)) {
      flushGroup();
      const hardParts = trimmed.split(FORCED_SPLIT_MARKER_RE);
      for (const part of hardParts) {
        const cleanPart = part.trim();
        if (cleanPart.length > 0) {
          flushGroup();
          groups.push([cleanPart]);
        }
      }
      continue;
    }
    currentGroup.push(trimmed);
  }

  flushGroup();
  return groups;
}

const BURMESE_SPEECH_HEADROOM_SEC = 0.55;
const SENTENCE_TERMINAL_RE = /[။.!?。！？]['"”’)\]]*$/;

// Choose breakpoints across a whole soft group. A greedy 40 + 2 split
// can often be replaced with two balanced clauses without changing words.
function balanceBurmeseClauses(pieces: string[], pack: LanguagePack, cap: number): string[] {
  const n = pieces.length;
  const sizes = pieces.map(piece => pack.countUnits(piece));
  const cost = new Array<number>(n + 1).fill(Infinity);
  const next = new Array<number>(n);
  cost[n] = 0;
  const low = Math.min(32, Math.round(cap * 0.8));
  const high = Math.min(38, cap);
  for (let i = n - 1; i >= 0; i--) {
    let sum = 0;
    for (let j = i; j < n; j++) {
      sum += sizes[j]!;
      if (sum > cap && j > i) break;
      // Avoid attaching a short opening address to the preceding sentence.
      const strandedAddress = j > i && j + 1 < n && sizes[j]! < 12 &&
        SENTENCE_TERMINAL_RE.test(pieces[j - 1]!) && !SENTENCE_TERMINAL_RE.test(pieces[j]!) &&
        sizes[j]! + sizes[j + 1]! <= cap;
      const score = 32 + Math.max(0, low - sum) ** 2 + 4 * Math.max(0, sum - high) ** 2 +
        (strandedAddress ? 1024 : 0) + cost[j + 1]!;
      if (score < cost[i]!) {
        cost[i] = score;
        next[i] = j + 1;
      }
    }
  }
  const result: string[] = [];
  for (let i = 0; i < n; i = next[i]!) result.push(pieces.slice(i, next[i]).join(' '));
  return result;
}

function mergeShortSegmentsForLongMinDuration(
  pieces: ReadonlyArray<string>,
  pack: LanguagePack,
  maxUnits: number,
): string[] {
  const cleaned = pieces.map((p) => p.trim()).filter(Boolean);
  if (cleaned.length <= 1) return cleaned;

  const shortThreshold = Math.max(12, Math.round(maxUnits * 0.65));
  const merged: string[] = [];
  let current = '';

  for (let i = 0; i < cleaned.length; i++) {
    const next = cleaned[i]!;
    if (!current) {
      current = next;
      continue;
    }

    const combined = `${current} ${next}`;
    if (pack.countUnits(combined) > maxUnits) {
      merged.push(current);
      current = next;
      continue;
    }

    const curUnits = pack.countUnits(current);
    const nextUnits = pack.countUnits(next);
    if (curUnits >= shortThreshold && nextUnits >= shortThreshold) {
      merged.push(current);
      current = next;
      continue;
    }

    // Keep a complete closing phrase together instead of stranding its last
    // one or two syllables in a clip of their own.
    const after = cleaned[i + 1];
    if (pack.id === 'my' && after && SENTENCE_TERMINAL_RE.test(current) &&
        pack.countUnits(after) < 12 && pack.countUnits(`${combined} ${after}`) > maxUnits &&
        pack.countUnits(`${next} ${after}`) <= maxUnits) {
      merged.push(current);
      current = next;
      continue;
    }

    // Lookahead guard: don't glue a short vocative/clause-starter (like `အို သခင်ဘုရား၊`) onto the
    // end of a full terminal sentence if it can instead merge forward into the next line.
    if (
      after !== undefined &&
      curUnits >= 22 &&
      SENTENCE_TERMINAL_RE.test(current) &&
      nextUnits < 12 &&
      !SENTENCE_TERMINAL_RE.test(next) &&
      pack.countUnits(`${next} ${after}`) <= maxUnits
    ) {
      merged.push(current);
      current = next;
      continue;
    }

    current = combined;
  }

  if (current) {
    merged.push(current);
  }
  return merged;
}

function splitParagraphIntoSegments(
  paragraph: string,
  pack: LanguagePack,
  maxUnits: number,
  modelSpec: PlatformModelSpec,
  safeRate: number,
  balanceSpeech: boolean,
): string[] {
  const normalizedPara = pack.normalizeText(paragraph).trim();
  if (!normalizedPara) return [];

  if (pack.countUnits(normalizedPara) <= maxUnits) {
    return [normalizedPara];
  }

  let punctuationOverflowTolerance = 0;
  if (pack.id === 'my') {
    const modelMaxSec = Math.max(
      ...modelSpec.supportedDurations,
      modelSpec.defaultDurationSec,
    );
    const modelHardBudget = modelSpec.isUnlimited && modelSpec.supportedDurations.length === 1
      ? maxUnits
      : Math.round(modelMaxSec * safeRate * 1.16);
    const softPunctCap = Math.max(
      maxUnits,
      Math.min(Math.round(maxUnits * 1.25), Math.max(maxUnits, modelHardBudget)),
    );
    punctuationOverflowTolerance = Math.max(0, softPunctCap - maxUnits);
  }

  // Split by natural sentences first, then balanced syllable/word splitting for any sentence > maxUnits
  const sentencePieces =
    pack.id === 'my'
      ? cleanAndSplitBurmeseScript(normalizedPara, maxUnits, {
          cleanBlankAndTimestamps: true,
          fixZawgyi: true,
          autoSplit: true,
          preferPunctuationBreaks: true,
          trailingParenTolerance: 0,
          punctuationOverflowTolerance,
        }).lines
      : pack.cleanAndSplitScript(normalizedPara, maxUnits).lines;

  if (sentencePieces.length <= 1 || balanceSpeech) {
    return sentencePieces;
  }

  // Greedily merge adjacent short sentences within the same paragraph up to maxUnits
  const merged: string[] = [];
  let current = '';

  for (const piece of sentencePieces) {
    const trimmed = piece.trim();
    if (!trimmed) continue;

    if (!current) {
      current = trimmed;
      continue;
    }

    const candidate = `${current} ${trimmed}`;
    if (pack.countUnits(candidate) <= maxUnits) {
      current = candidate;
    } else {
      merged.push(current);
      current = trimmed;
    }
  }

  if (current) {
    merged.push(current);
  }

  return merged;
}

/**
 * Split raw script into model-constrained segments without breaking mid-syllable/mid-word,
 * snapping each segment duration to `modelSpec.supportedDurations` and estimating per-segment credits.
 */
export function splitScriptIntoSegments(
  params: SplitScriptParams,
): SplitScriptResult {
  const pack = getLanguagePack(params.languageId);
  const maxUnits = Math.max(
    1,
    Math.floor(
      Number.isFinite(params.maxSyllablesPerSegment)
        ? params.maxSyllablesPerSegment
        : pack.defaultMaxSyllablesPerSegment,
    ),
  );
  const safeRate = Math.max(
    0.5,
    Number.isFinite(params.syllablesPerSec) && params.syllablesPerSec > 0
      ? params.syllablesPerSec
      : pack.defaultSyllablesPerSec,
  );
  const effectiveResolution: VideoResolution =
    params.modelSpec.supportsResolution.includes(params.resolution)
      ? params.resolution
      : (params.modelSpec.supportsResolution[0] ?? '720p');
  const outputsPerPrompt = Math.max(1, Math.floor(params.outputsPerPrompt || 1));

  const zawgyiConverted =
    pack.id === 'my' && isLikelyZawgyi(String(params.rawScript ?? ''));

  const minModelSec = Math.min(
    ...params.modelSpec.supportedDurations,
    params.modelSpec.defaultDurationSec,
  );
  // The 8s unlimited speech preset uses the configured cap (normally 40).
  // Speech rate estimates duration, it does not silently shorten that cap.
  const fixedBurmese = pack.id === 'my' && params.modelSpec.isUnlimited === true &&
    params.modelSpec.supportedDurations.length === 1;
  const balanceSpeech = fixedBurmese && minModelSec === 8;
  const segmentBudget = fixedBurmese && !balanceSpeech
    ? Math.min(maxUnits, Math.max(1, Math.round((minModelSec - BURMESE_SPEECH_HEADROOM_SEC) * safeRate)))
    : maxUnits;
  const paragraphGroups = extractScriptParagraphGroups(params.rawScript);
  const segmentTexts: string[] = [];

  for (const group of paragraphGroups) {
    const groupPieces: string[] = [];
    for (const para of group) {
      groupPieces.push(
        ...splitParagraphIntoSegments(para, pack, segmentBudget, params.modelSpec, safeRate, balanceSpeech),
      );
    }
    if (balanceSpeech && groupPieces.length > 1) {
      segmentTexts.push(...balanceBurmeseClauses(groupPieces, pack, segmentBudget));
    } else if (minModelSec >= 6 && groupPieces.length > 1) {
      segmentTexts.push(...mergeShortSegmentsForLongMinDuration(groupPieces, pack, segmentBudget));
    } else {
      segmentTexts.push(...groupPieces);
    }
  }

  const segments: PlannedScriptSegment[] = [];
  let estimatedTotalDurationSec = 0;
  let estimatedTotalCredits = 0;

  for (let i = 0; i < segmentTexts.length; i++) {
    const segmentText = segmentTexts[i] ?? '';
    if (!segmentText) continue;

    const syllableCount = pack.countUnits(segmentText);
    const rawSpeechSec =
      syllableCount > 0 ? syllableCount / safeRate : params.modelSpec.defaultDurationSec;
    const estimatedSpeechSec =
      syllableCount > 0
        ? Math.max(0.5, Math.round(rawSpeechSec * 10) / 10)
        : params.modelSpec.defaultDurationSec;
    // Protect tight >=26-syllable Burmese lines near a 6s ceiling so 8s/10s-capable models
    // reserve ~0.55s leading-silence headroom instead of clamping down to 6s.
    const durationLookupSec =
      pack.id === 'my' && syllableCount >= 26
        ? rawSpeechSec + BURMESE_SPEECH_HEADROOM_SEC
        : rawSpeechSec;
    const targetDurationSec = resolveDurationForSpeechSec(
      durationLookupSec,
      params.modelSpec,
    );
    const estimatedCredits = estimateGenerationCredits({
      modelId: params.modelSpec.id,
      resolution: effectiveResolution,
      durationSec: targetDurationSec,
      outputsPerPrompt,
      customSpecs: params.customSpecs,
    });

    segments.push({
      segmentIndex: segments.length,
      segmentText,
      syllableCount,
      estimatedSpeechSec,
      targetDurationSec,
      estimatedCredits,
    });

    estimatedTotalDurationSec += targetDurationSec;
    estimatedTotalCredits += estimatedCredits;
  }

  return {
    segments,
    estimatedTotalDurationSec,
    estimatedTotalCredits,
    zawgyiConverted,
  };
}

function resolveTemplateBody(
  templateId: string,
  languageId: string,
  templates?: ReadonlyArray<PromptTemplate>,
  overrideBody?: string,
): string {
  if (overrideBody !== undefined) {
    return overrideBody;
  }
  const pool =
    templates && templates.length > 0 ? templates : DEFAULT_PROMPT_TEMPLATES;
  const byId =
    pool.find((t) => t.id === templateId) ??
    DEFAULT_PROMPT_TEMPLATES.find((t) => t.id === templateId);
  if (byId) return byId.body;

  const byLangDefault =
    pool.find((t) => t.languageId === languageId && t.isDefault) ??
    pool.find((t) => t.languageId === languageId) ??
    DEFAULT_PROMPT_TEMPLATES[0];
  return byLangDefault?.body ?? '{{segment_text}}';
}

function resolveModelIdForPatch(
  currentModelId: ModelId,
  patch: VideoProjectPatch | undefined,
  customSpecs?: ReadonlyArray<PlatformModelSpec>,
): ModelId {
  if (patch?.modelId !== undefined) {
    return patch.modelId;
  }
  if (patch?.platform !== undefined) {
    const curSpec = findModelSpec(currentModelId, customSpecs);
    if (curSpec.platform !== patch.platform) {
      if (patch.platform === 'vids') {
        return 'vids_default';
      }
      const specs =
        customSpecs && customSpecs.length > 0
          ? customSpecs
          : DEFAULT_PLATFORM_MODEL_SPECS;
      const flowSpec =
        specs.find((s) => s.id === 'omni_1_2_flash') ??
        specs.find((s) => s.id === 'veo_3_1_lite') ??
        specs.find((s) => s.platform === 'flow' && !isRetiredFlowModelId(s.id));
      return flowSpec?.id ?? 'omni_1_2_flash';
    }
  }
  return currentModelId;
}

function isPreservableCompletedSegment(segment: VideoSegment): boolean {
  return (
    segment.status === 'ready' ||
    (segment.videoPath !== null && segment.status === 'needs_check')
  );
}

/**
 * Deterministically recalculate a project's segments, snapped durations, rendered prompts,
 * start/end asset assignments, and credit totals after editing any parameter, while preserving
 * `customPromptOverride` and already-completed segment artifacts whenever segment index/text matches.
 */
export function recalculateProjectPlan(
  input: RecalculateProjectPlanInput,
): VideoProject {
  const now = input.now ?? Date.now();
  const prevProject = input.project;
  const patch = input.patch;

  const nextModelId = resolveModelIdForPatch(
    prevProject.modelId,
    patch,
    input.customSpecs,
  );
  const modelSpec = findModelSpec(nextModelId, input.customSpecs);

  const rawResolution = patch?.resolution ?? prevProject.resolution;
  const effectiveResolution: VideoResolution =
    modelSpec.supportsResolution.includes(rawResolution)
      ? rawResolution
      : (modelSpec.supportsResolution[0] ?? '720p');

  const merged: VideoProject = {
    ...prevProject,
    ...(patch ?? {}),
    platform: modelSpec.platform,
    modelId: modelSpec.id,
    resolution: effectiveResolution,
  };

  const pack = getLanguagePack(merged.languageId);
  const templateBody = resolveTemplateBody(
    merged.templateId,
    merged.languageId,
    input.templates,
    input.templateBodyOverride,
  );

  const splitResult = splitScriptIntoSegments({
    rawScript: merged.rawScript,
    languageId: merged.languageId,
    maxSyllablesPerSegment: merged.maxSyllablesPerSegment,
    syllablesPerSec: merged.syllablesPerSec,
    modelSpec,
    resolution: effectiveResolution,
    outputsPerPrompt: merged.outputsPerPrompt,
    customSpecs: input.customSpecs,
  });

  const assignments = assignImagesToSegments({
    segmentCount: splitResult.segments.length,
    assets: merged.assets,
    useEndFrames: merged.useEndFrames,
    modelSpec,
  });

  const normalizeKey = (text: string): string =>
    pack.normalizeText(text).replace(/\s+/g, ' ').trim();

  // Match previous segments deterministically:
  // Pass 1: exact (index + normalized text) match
  // Pass 2: fallback normalized text match among unclaimed previous segments
  const prevSegments = prevProject.segments;
  const claimedPrevIndices = new Set<number>();
  const matchedPrevByNewIdx = new Array<VideoSegment | undefined>(
    splitResult.segments.length,
  ).fill(undefined);

  for (let i = 0; i < splitResult.segments.length; i++) {
    const planned = splitResult.segments[i];
    const prevAtSameIdx = prevSegments[i];
    if (
      planned &&
      prevAtSameIdx &&
      normalizeKey(prevAtSameIdx.segmentText) === normalizeKey(planned.segmentText)
    ) {
      matchedPrevByNewIdx[i] = prevAtSameIdx;
      claimedPrevIndices.add(i);
    }
  }

  for (let i = 0; i < splitResult.segments.length; i++) {
    if (matchedPrevByNewIdx[i]) continue;
    const planned = splitResult.segments[i];
    if (!planned) continue;
    const plannedKey = normalizeKey(planned.segmentText);

    for (let p = 0; p < prevSegments.length; p++) {
      if (claimedPrevIndices.has(p)) continue;
      const prevSeg = prevSegments[p];
      if (prevSeg && normalizeKey(prevSeg.segmentText) === plannedKey) {
        matchedPrevByNewIdx[i] = prevSeg;
        claimedPrevIndices.add(p);
        break;
      }
    }
  }

  const totalCount = splitResult.segments.length;
  const nextSegments: VideoSegment[] = [];
  // An insertion can claim the old numeric ID of a completed segment that
  // moved down. Reserve matched IDs before allocating new queue keys.
  const reservedIds = new Set(matchedPrevByNewIdx.map(s => s?.id).filter(Boolean));
  const usedIds = new Set<string>();

  for (let i = 0; i < totalCount; i++) {
    const planned = splitResult.segments[i];
    if (!planned) continue;

    const matchedPrev = matchedPrevByNewIdx[i];
    const assetAssign = assignments[i];
    const prevText = splitResult.segments[i - 1]?.segmentText ?? '';
    const nextText = splitResult.segments[i + 1]?.segmentText ?? '';

    const customPromptOverride = matchedPrev?.customPromptOverride ?? null;
    const renderedPrompt = resolveSegmentPrompt({
      templateBody,
      customPromptOverride,
      immediateSpeechEnabled: input.immediateSpeechEnabled ?? false,
      context: {
        segmentText: planned.segmentText,
        segmentIndex: i,
        segmentTotal: totalCount,
        durationSec: planned.targetDurationSec,
        projectName: merged.name,
        languageName: pack.displayName,
        prevSegmentText: prevText,
        nextSegmentText: nextText,
      },
    });

    const preserveCompleted =
      matchedPrev !== undefined && isPreservableCompletedSegment(matchedPrev);
    const baseId = matchedPrev?.id ?? input.createSegmentId?.(merged.id, i) ?? `${merged.id}-seg-${i + 1}`;
    let id = baseId;
    let suffix = 1;
    while (usedIds.has(id) || (!matchedPrev && reservedIds.has(id))) {
      id = `${baseId}-${suffix++}`;
    }
    usedIds.add(id);

    nextSegments.push({
      id,
      projectId: merged.id,
      segmentIndex: i,
      segmentText: planned.segmentText,
      syllableCount: planned.syllableCount,
      estimatedSpeechSec: planned.estimatedSpeechSec,
      targetDurationSec: planned.targetDurationSec,
      estimatedCredits: planned.estimatedCredits,
      actualCreditsDelta: preserveCompleted
        ? (matchedPrev.actualCreditsDelta ?? null)
        : null,
      renderedPrompt,
      customPromptOverride,
      startAssetId: assetAssign?.startAssetId ?? null,
      endAssetId: assetAssign?.endAssetId ?? null,
      status: preserveCompleted ? matchedPrev.status : 'pending',
      progress: preserveCompleted ? matchedPrev.progress : 0,
      assignedClientId: preserveCompleted ? matchedPrev.assignedClientId : null,
      assignedEmail: preserveCompleted ? matchedPrev.assignedEmail : null,
      assignedPlatform: preserveCompleted ? matchedPrev.assignedPlatform : null,
      mediaId: preserveCompleted ? matchedPrev.mediaId : null,
      sourceUrlKey: preserveCompleted ? (matchedPrev.sourceUrlKey ?? null) : null,
      videoPath: preserveCompleted ? matchedPrev.videoPath : null,
      actualDurationMs: preserveCompleted ? matchedPrev.actualDurationMs : null,
      trimStartMs: preserveCompleted ? (matchedPrev.trimStartMs ?? null) : null,
      trimEndMs: preserveCompleted ? (matchedPrev.trimEndMs ?? null) : null,
      autoTrimSilence: preserveCompleted ? matchedPrev.autoTrimSilence : undefined,
      detectedTrimStartMs: preserveCompleted ? (matchedPrev.detectedTrimStartMs ?? null) : null,
      detectedTrimEndMs: preserveCompleted ? (matchedPrev.detectedTrimEndMs ?? null) : null,
      effectiveTrimStartMs: preserveCompleted ? (matchedPrev.effectiveTrimStartMs ?? null) : null,
      effectiveTrimEndMs: preserveCompleted ? (matchedPrev.effectiveTrimEndMs ?? null) : null,
      qaRetryCount: preserveCompleted ? (matchedPrev.qaRetryCount ?? 0) : 0,
      speechQaStatus: preserveCompleted
        ? (matchedPrev.speechQaStatus ?? (matchedPrev.status === 'ready' ? 'passed' : 'pending'))
        : 'pending',
      speechQaReport: preserveCompleted ? (matchedPrev.speechQaReport ?? null) : null,
      failoverNote: preserveCompleted ? matchedPrev.failoverNote : null,
      error: preserveCompleted ? matchedPrev.error : null,
      retryCount: preserveCompleted ? matchedPrev.retryCount : 0,
      pageRetryCount: preserveCompleted ? (matchedPrev.pageRetryCount ?? 0) : 0,
      audioRetryCount: preserveCompleted ? (matchedPrev.audioRetryCount ?? 0) : 0,
      updatedAt: preserveCompleted ? matchedPrev.updatedAt : now,
    });
  }

  return {
    ...merged,
    segments: nextSegments,
    estimatedTotalDurationSec: splitResult.estimatedTotalDurationSec,
    estimatedTotalCredits: splitResult.estimatedTotalCredits,
    updatedAt: now,
  };
}
