import type { PronunciationEntry } from '../../shared/types.js';

export interface ScriptCleanResult {
  cleanedText: string;
  lines: string[];
  zawgyiConverted: boolean;
  originalLineCount: number;
  outputLineCount: number;
}

export interface LanguagePack {
  readonly id: string;
  readonly displayName: string;
  readonly nativeName: string;
  readonly defaultSyllablesPerSec: number;
  readonly defaultMaxSyllablesPerSegment: number;

  /** Detect legacy non-Unicode encodings (e.g. Zawgyi) and normalize to clean Unicode NFC. */
  normalizeText(raw: string): string;

  /** Count linguistic units (syllables for Burmese, words/clusters for other languages). */
  countUnits(text: string): number;

  /** Split text into linguistic units for balanced wrapping and splitting. */
  splitIntoUnits(text: string): string[];

  /** Clean raw script and split into balanced lines without breaking words/syllables. */
  cleanAndSplitScript(rawText: string, maxUnitsPerLine: number): ScriptCleanResult;

  /** Wrap a single subtitle cue onto <= 2 balanced lines for SRT display. */
  wrapLineForSrt(text: string, maxUnitsPerLine: number): string;

  /** Prepare text for acoustic forced alignment (pronunciation dict, strip stage notes). */
  prepareForAlignment(
    text: string,
    pronunciationDict: ReadonlyArray<PronunciationEntry>,
    ignoreParenthesizedNotes: boolean,
  ): string;

  /** Transliterate native script into lowercase ASCII tokens compatible with Meta MMS-FA vocab. */
  romanizeForMms(text: string): string[];
}
