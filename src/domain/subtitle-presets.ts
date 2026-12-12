import { normalizeSpreadsheetCellQuotes } from '../shared/clipboard-parser.js';
import {
  DEFAULT_SUBTITLE_PRESETS,
  type AlignmentSettings,
  type CueQaFlag,
  type StudioSettings,
  type SubtitleCleanerPreset,
  type SubtitleCue,
  type SubtitleLanguagePreset,
} from '../shared/types.js';
import { cleanAndSplitBurmeseScript } from './language-packs/myanmar.js';
import { cleanAndSplitGenericScript, getLanguagePack } from './language-packs/registry.js';

const SRT_ARROW_TIMESTAMP_LINE_RE =
  /^\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}(?:\s+.*)?$/;
const SRT_SINGLE_TIMESTAMP_LINE_RE = /^\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}$/;
const EMOJI_MATCH_RE = /[\p{Extended_Pictographic}\uFE0F\u200D]/gu;

export interface PresetCleanAndSplitResult {
  cleanedText: string;
  lines: string[];
  lineUnits: number[];
  zawgyiConverted: boolean;
  strippedArtifactsCount: number;
}

function matchesLanguageId(presetLang: string, targetLang: string): boolean {
  const a = presetLang.trim().toLowerCase();
  const b = targetLang.trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  const aBase = a.split(/[-_]/)[0] ?? '';
  const bBase = b.split(/[-_]/)[0] ?? '';
  return Boolean(aBase && bBase && aBase === bBase);
}

/**
 * Resolve the active SubtitleLanguagePreset from StudioSettings, falling back
 * to a preset matching `preferredLanguageId` (when `presetId` is absent/missing),
 * then `defaultSubtitlePresetId`, any preset marked `isDefault`, or the built-in defaults.
 */
export function resolveSubtitlePreset(
  settings: Pick<StudioSettings, 'subtitlePresets' | 'defaultSubtitlePresetId'>,
  presetId?: string | null,
  preferredLanguageId?: string | null,
): SubtitleLanguagePreset {
  const pool =
    settings.subtitlePresets && settings.subtitlePresets.length > 0
      ? settings.subtitlePresets
      : DEFAULT_SUBTITLE_PRESETS;

  const requested = typeof presetId === 'string' ? presetId.trim() : '';
  if (requested) {
    const matched =
      pool.find((p) => p.id === requested) ??
      DEFAULT_SUBTITLE_PRESETS.find((p) => p.id === requested);
    if (matched) return matched;
  }

  const defaultId =
    typeof settings.defaultSubtitlePresetId === 'string'
      ? settings.defaultSubtitlePresetId.trim()
      : '';
  const matchedDefault = defaultId
    ? pool.find((p) => p.id === defaultId) ??
      DEFAULT_SUBTITLE_PRESETS.find((p) => p.id === defaultId)
    : undefined;

  const preferredLang =
    typeof preferredLanguageId === 'string' ? preferredLanguageId.trim() : '';
  if (preferredLang) {
    if (matchedDefault && matchesLanguageId(matchedDefault.languageId, preferredLang)) {
      return matchedDefault;
    }
    const langMatch =
      pool.find((p) => p.isDefault && matchesLanguageId(p.languageId, preferredLang)) ??
      pool.find((p) => matchesLanguageId(p.languageId, preferredLang)) ??
      DEFAULT_SUBTITLE_PRESETS.find((p) => matchesLanguageId(p.languageId, preferredLang));
    if (langMatch) return langMatch;
  }

  if (matchedDefault) return matchedDefault;

  return pool.find((p) => p.isDefault) ?? pool[0] ?? DEFAULT_SUBTITLE_PRESETS[0]!;
}

/**
 * Preserve manually locked cues (`cue.locked === true`) across re-alignment
 * by matching on `id` first and falling back to 1-based `index`.
 */
export function preserveLockedCues(
  nextCues: ReadonlyArray<SubtitleCue>,
  previousCues: ReadonlyArray<SubtitleCue>,
): SubtitleCue[] {
  if (!previousCues || previousCues.length === 0) {
    return nextCues.map((c) => ({ ...c }));
  }

  const lockedById = new Map<string, SubtitleCue>();
  const lockedByIndex = new Map<number, SubtitleCue>();
  for (const prev of previousCues) {
    if (!prev || !prev.locked) continue;
    if (prev.id) lockedById.set(prev.id, prev);
    lockedByIndex.set(prev.index, prev);
  }

  if (lockedById.size === 0 && lockedByIndex.size === 0) {
    return nextCues.map((c) => ({ ...c }));
  }

  return nextCues.map((cue, idx) => {
    const cueIndex = cue.index || idx + 1;
    const lockedMatch = lockedById.get(cue.id) ?? lockedByIndex.get(cueIndex);
    if (!lockedMatch) {
      return { ...cue };
    }
    return {
      ...lockedMatch,
      id: cue.id || lockedMatch.id,
      index: cueIndex,
      locked: true,
    };
  });
}

function countStrippedArtifacts(
  rawText: string,
  cleaner: SubtitleCleanerPreset,
): number {
  const normalizedRaw = String(rawText ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
  const unwrapped = normalizeSpreadsheetCellQuotes(normalizedRaw);
  let count = 0;
  if (unwrapped !== normalizedRaw) {
    count += 1;
  }

  if (cleaner.cleanBlankAndTimestamps) {
    const rawLines = unwrapped.split('\n');
    for (let i = 0; i < rawLines.length; i++) {
      const trimmed = (rawLines[i] ?? '').trim();
      if (!trimmed || trimmed === '"') {
        if (rawLines.length > 1) count += 1;
        continue;
      }
      if (
        SRT_ARROW_TIMESTAMP_LINE_RE.test(trimmed) ||
        SRT_SINGLE_TIMESTAMP_LINE_RE.test(trimmed)
      ) {
        count += 1;
        continue;
      }
      if (/^\d+$/.test(trimmed)) {
        const nextTrimmed = (rawLines[i + 1] ?? '').trim();
        if (SRT_ARROW_TIMESTAMP_LINE_RE.test(nextTrimmed)) {
          count += 1;
        }
      }
    }
  }

  if (cleaner.emojiMode === 'strip') {
    const emojiMatches = unwrapped.match(EMOJI_MATCH_RE);
    if (emojiMatches) {
      count += emojiMatches.length;
    }
  }

  return count;
}

/**
 * Clean and split raw text according to a SubtitleLanguagePreset's language pack and cleaner options.
 */
export function cleanAndSplitTextWithPreset(
  rawText: string,
  preset: SubtitleLanguagePreset,
): PresetCleanAndSplitResult {
  const pack = getLanguagePack(preset.languageId);
  const { cleaner } = preset;

  const result =
    pack.id === 'my'
      ? cleanAndSplitBurmeseScript(rawText, cleaner.maxUnitsPerLine, {
          cleanBlankAndTimestamps: cleaner.cleanBlankAndTimestamps,
          fixZawgyi: cleaner.fixLegacyEncoding,
          emojiMode: cleaner.emojiMode,
          autoSplit: cleaner.autoSplit,
          preferPunctuationBreaks: cleaner.preferPunctuationBreaks,
        })
      : pack.id === 'en' || pack.id === 'es' || pack.id === 'generic'
        ? cleanAndSplitGenericScript(rawText, cleaner.maxUnitsPerLine, {
            cleanBlankAndTimestamps: cleaner.cleanBlankAndTimestamps,
            emojiMode: cleaner.emojiMode,
            autoSplit: cleaner.autoSplit,
            preferPunctuationBreaks: cleaner.preferPunctuationBreaks,
          })
        : pack.cleanAndSplitScript(rawText, cleaner.maxUnitsPerLine);

  const lineUnits = result.lines.map((line) => pack.countUnits(line));
  const strippedArtifactsCount = countStrippedArtifacts(rawText, cleaner);

  return {
    cleanedText: result.cleanedText,
    lines: result.lines,
    lineUnits,
    zawgyiConverted: result.zawgyiConverted,
    strippedArtifactsCount,
  };
}

/**
 * Derive an AlignmentSettings object by overlaying a SubtitleLanguagePreset's alignment parameters
 * onto base runtime alignment settings (preserving computeDevice, reservedCpuCores, etc.).
 */
export function buildAlignmentSettingsFromPreset(
  baseAlignment: AlignmentSettings,
  preset: SubtitleLanguagePreset,
): AlignmentSettings {
  return {
    ...baseAlignment,
    onsetBacktrackMs: preset.alignment.onsetBacktrackMs,
    tailHoldMs: preset.alignment.tailHoldMs,
    minGapMs: preset.alignment.minGapMs,
    bridgeGapMs: preset.alignment.bridgeGapMs,
    ignoreParenthesizedNotes: preset.alignment.ignoreParenthesizedNotes,
  };
}

/**
 * Recompute per-cue QA metrics and flags using the target SubtitleLanguagePreset's language unit counter
 * and `maxUnitsPerSecQa` threshold.
 */
export function recomputeCueQaWithPreset(
  cues: ReadonlyArray<SubtitleCue>,
  preset: SubtitleLanguagePreset,
): SubtitleCue[] {
  const pack = getLanguagePack(preset.languageId);
  const maxUnitsPerSec = preset.alignment.maxUnitsPerSecQa;
  const minUnitsPerSec = pack.id === 'my' ? 1.5 : 0.8;

  const out: SubtitleCue[] = [];
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (!cue) continue;

    const prevEndMs = i > 0 ? (cues[i - 1]?.endMs ?? null) : null;
    const durationMs = Math.max(0, Math.round(cue.endMs - cue.startMs));
    const effectiveDurMs = Math.max(50, durationMs);
    const unitSource = cue.alignText && cue.alignText.trim().length > 0 ? cue.alignText : cue.text;
    const syllableCount = Math.max(0, Math.round(pack.countUnits(unitSource)));
    const syllablesPerSec = Number(((syllableCount * 1000) / effectiveDurMs).toFixed(2));
    const charCount = [...cue.text].length;
    const confidence = cue.confidence ?? cue.qa?.confidence;

    const prevFlags = cue.qa?.flags ?? [];
    const flags: CueQaFlag[] = [];

    if (!unitSource.trim()) {
      flags.push('empty_align');
    }
    const isUnaligned = prevFlags.includes('unaligned') || confidence === 0;
    if (isUnaligned) {
      flags.push('unaligned');
    }
    if (prevEndMs !== null && cue.startMs < prevEndMs) {
      flags.push('overlap');
    }
    if (durationMs < 250) {
      flags.push('too_short');
    }
    if (durationMs > 8000) {
      flags.push('too_long');
    }
    if (!isUnaligned && syllableCount > 0) {
      if (syllablesPerSec > maxUnitsPerSec) {
        flags.push('too_fast');
      } else if (syllablesPerSec < minUnitsPerSec) {
        flags.push('too_slow');
      }
    }
    if (
      prevFlags.includes('low_confidence') ||
      (confidence !== undefined && confidence > 0 && confidence < 0.03)
    ) {
      flags.push('low_confidence');
    }

    let severity: 'ok' | 'warn' | 'error' = 'ok';
    if (
      flags.includes('unaligned') ||
      flags.includes('overlap') ||
      flags.length >= 2 ||
      (cue.qa?.severity === 'error' && flags.includes('low_confidence'))
    ) {
      severity = 'error';
    } else if (flags.length === 1) {
      severity = 'warn';
    }

    out.push({
      ...cue,
      qa: {
        syllablesPerSec,
        durationMs,
        charCount,
        syllableCount,
        ...(confidence !== undefined ? { confidence } : {}),
        flags,
        severity,
      },
    });
  }

  return out;
}
