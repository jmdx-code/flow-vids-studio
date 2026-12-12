import { normalizeSpreadsheetCellQuotes } from '../../shared/clipboard-parser.js';
import type { PronunciationEntry } from '../../shared/types.js';
import { applyPronunciationDict, MYANMAR_LANGUAGE_PACK } from './myanmar.js';
import type { LanguagePack, ScriptCleanResult } from './types.js';

const SRT_ARROW_TIMESTAMP_LINE_RE =
  /^\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}(?:\s+.*)?$/;
const SRT_SINGLE_TIMESTAMP_LINE_RE = /^\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}$/;
const SENTENCE_END_RE = /[.!?。！？]+["'”’)\]]*$/;
const CLAUSE_END_RE = /(?:[,;:，、；：—–]+|-(?=["'”’)\]]*$))["'”’)\]]*$/;

interface GenericPackConfig {
  id: string;
  displayName: string;
  nativeName: string;
  defaultSyllablesPerSec: number;
  defaultMaxSyllablesPerSegment: number;
}

function splitGenericWordUnits(text: string): string[] {
  const normalized = String(text ?? '')
    .normalize('NFC')
    .trim();
  if (!normalized) return [];
  return normalized.split(/\s+/).filter((token) => token.length > 0);
}

function splitGenericTokensRespectingPunct(
  text: string,
  preferPunctuationBreaks: boolean,
): string[] {
  const baseWords = splitGenericWordUnits(text);
  if (!preferPunctuationBreaks) return baseWords;

  const out: string[] = [];
  for (const word of baseWords) {
    // Tier 2: split unspaced internal clause/sentence punctuation while keeping decimals (3.5), times (12:30),
    // contractions (don't), and hyphenated words (brand-new) intact.
    const parts = word.split(/(?<=[,;；：、—–!?。！？])(?=[\p{L}\p{N}"'“‘(\[])/u);
    for (const p of parts) {
      const trimmed = p.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

function countGenericWords(text: string): number {
  const tokens = splitGenericWordUnits(text);
  let count = 0;
  for (const token of tokens) {
    if (/[\p{L}\p{N}]/u.test(token)) {
      count++;
    }
  }
  return count;
}

function splitWordListBalanced(
  words: ReadonlyArray<string>,
  maxUnitsPerLine: number,
  preferPunctuationBreaks = true,
): string[] {
  if (words.length === 0) return [];
  const cap = Math.max(1, Math.floor(maxUnitsPerLine));
  if (words.length <= cap) {
    return [words.join(' ')];
  }

  const numLines = Math.max(2, Math.ceil(words.length / cap));
  const target = words.length / numLines;
  const lines: string[] = [];

  let cursor = 0;
  let remainingLines = numLines;
  while (cursor < words.length) {
    const remainingWords = words.length - cursor;
    if (remainingLines <= 1 || remainingWords <= cap) {
      lines.push(words.slice(cursor).join(' '));
      break;
    }

    const minTake = Math.max(1, remainingWords - (remainingLines - 1) * cap);
    const maxTake = Math.min(cap, remainingWords - (remainingLines - 1));
    let bestTake = Math.min(maxTake, Math.max(minTake, Math.round(target)));
    let bestScore = Number.POSITIVE_INFINITY;

    for (let take = minTake; take <= maxTake; take++) {
      const endWord = words[cursor + take - 1] ?? '';
      const diff = take - target;
      let breakPen = preferPunctuationBreaks ? 2 : 0;
      if (preferPunctuationBreaks) {
        if (SENTENCE_END_RE.test(endWord)) {
          breakPen = 0;
        } else if (CLAUSE_END_RE.test(endWord)) {
          breakPen = 0.5;
        }
      }
      const score = diff * diff + breakPen;
      if (score < bestScore) {
        bestScore = score;
        bestTake = take;
      }
    }

    lines.push(words.slice(cursor, cursor + bestTake).join(' '));
    cursor += bestTake;
    remainingLines--;
  }

  return lines;
}

export interface GenericCleanScriptOptions {
  cleanBlankAndTimestamps?: boolean;
  emojiMode?: 'keep' | 'strip';
  autoSplit?: boolean;
  preferPunctuationBreaks?: boolean;
}

/**
 * Clean and optionally split whitespace-delimited scripts (e.g. English, Spanish, generic)
 * according to preset cleaner flags.
 */
export function cleanAndSplitGenericScript(
  rawText: string,
  maxUnitsPerLine: number,
  options: GenericCleanScriptOptions = {},
): ScriptCleanResult {
  const cleanBlankAndTimestamps = options.cleanBlankAndTimestamps ?? true;
  const emojiMode = options.emojiMode ?? 'keep';
  const autoSplit = options.autoSplit ?? true;
  const preferPunctuationBreaks = options.preferPunctuationBreaks ?? true;

  const normalizedRaw = String(rawText ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
  const originalLineCount = normalizedRaw
    .split('\n')
    .filter((l) => l.trim().length > 0).length;

  let unwrapped = normalizeSpreadsheetCellQuotes(normalizedRaw).normalize('NFC');
  if (emojiMode === 'strip') {
    unwrapped = unwrapped
      .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
      .replace(/[^\S\n]{2,}/g, ' ');
  }

  const rawLines = unwrapped.split('\n');
  const keptLines: string[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = (rawLines[i] ?? '').trim();
    if (!cleanBlankAndTimestamps) {
      if (trimmed.length > 0) {
        keptLines.push(trimmed);
      }
      continue;
    }
    if (!trimmed || trimmed === '"') continue;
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
    keptLines.push(trimmed);
  }

  if (!autoSplit) {
    return {
      cleanedText: keptLines.join('\n'),
      lines: keptLines,
      zawgyiConverted: false,
      originalLineCount,
      outputLineCount: keptLines.length,
    };
  }

  const cap = Math.max(1, Math.floor(maxUnitsPerLine));
  const outputLines: string[] = [];

  for (const para of keptLines) {
    const words = splitGenericTokensRespectingPunct(para, preferPunctuationBreaks);
    if (words.length === 0) continue;

    if (!preferPunctuationBreaks) {
      outputLines.push(...splitWordListBalanced(words, cap, false));
      continue;
    }

    const clauses: string[][] = [];
    let cur: string[] = [];
    for (const word of words) {
      cur.push(word);
      if (SENTENCE_END_RE.test(word) || CLAUSE_END_RE.test(word)) {
        clauses.push(cur);
        cur = [];
      }
    }
    if (cur.length > 0) {
      clauses.push(cur);
    }

    for (const clause of clauses) {
      outputLines.push(...splitWordListBalanced(clause, cap, true));
    }
  }

  return {
    cleanedText: outputLines.join('\n'),
    lines: outputLines,
    zawgyiConverted: false,
    originalLineCount,
    outputLineCount: outputLines.length,
  };
}

function createGenericWordLanguagePack(config: GenericPackConfig): LanguagePack {
  return {
    id: config.id,
    displayName: config.displayName,
    nativeName: config.nativeName,
    defaultSyllablesPerSec: config.defaultSyllablesPerSec,
    defaultMaxSyllablesPerSegment: config.defaultMaxSyllablesPerSegment,

    normalizeText(raw: string): string {
      return String(raw ?? '')
        .replace(/^\uFEFF/, '')
        .replace(/\r\n?/g, '\n')
        .normalize('NFC');
    },

    countUnits(text: string): number {
      return countGenericWords(text);
    },

    splitIntoUnits(text: string): string[] {
      return splitGenericWordUnits(text);
    },

    cleanAndSplitScript(
      rawText: string,
      maxUnitsPerLine: number,
      options?: GenericCleanScriptOptions,
    ): ScriptCleanResult {
      return cleanAndSplitGenericScript(rawText, maxUnitsPerLine, options);
    },

    wrapLineForSrt(text: string, maxUnitsPerLine: number): string {
      const normalized = String(text ?? '')
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
        .join(' ')
        .normalize('NFC');
      if (!normalized) return '';

      const words = splitGenericWordUnits(normalized);
      const cap = Math.max(2, Math.floor(maxUnitsPerLine));
      if (words.length <= cap || words.length <= 1) {
        return normalized;
      }

      const target = words.length / 2;
      let bestCut = Math.ceil(words.length / 2);
      let bestScore = Number.POSITIVE_INFINITY;

      for (let cut = 1; cut < words.length; cut++) {
        const endWord = words[cut - 1] ?? '';
        const diff = cut - target;
        let breakPen = 2;
        if (SENTENCE_END_RE.test(endWord)) {
          breakPen = 0;
        } else if (CLAUSE_END_RE.test(endWord)) {
          breakPen = 0.5;
        }
        const score = diff * diff + breakPen;
        if (score < bestScore) {
          bestScore = score;
          bestCut = cut;
        }
      }

      return `${words.slice(0, bestCut).join(' ')}\n${words.slice(bestCut).join(' ')}`;
    },

    prepareForAlignment(
      text: string,
      pronunciationDict: ReadonlyArray<PronunciationEntry>,
      ignoreParenthesizedNotes: boolean,
    ): string {
      let alignText = String(text ?? '')
        .trim()
        .normalize('NFKC')
        .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ');

      if (ignoreParenthesizedNotes) {
        const withoutParens = alignText.replace(
          /[(\uFF08][^()\uFF08\uFF09]{1,80}[)\uFF09]/g,
          ' ',
        );
        if (/[\p{L}\p{N}]/u.test(withoutParens)) {
          alignText = withoutParens;
        }
      }

      if (pronunciationDict.length > 0) {
        alignText = applyPronunciationDict(alignText, pronunciationDict);
      }

      return alignText
        .replace(/[….,!?;:"“”‘’()[\]{}<>«»/\\|@#$%^&*_+=~`—–-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    },

    romanizeForMms(text: string): string[] {
      const ascii = String(text ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z' ]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!ascii) return [];
      return ascii
        .split(/\s+/)
        .map((tok) => tok.replace(/[^a-z']/g, ''))
        .filter((tok) => tok.length > 0);
    },
  };
}

export const ENGLISH_LANGUAGE_PACK: LanguagePack = createGenericWordLanguagePack({
  id: 'en',
  displayName: '英语 (English)',
  nativeName: 'English',
  defaultSyllablesPerSec: 2.6,
  defaultMaxSyllablesPerSegment: 20,
});

export const SPANISH_LANGUAGE_PACK: LanguagePack = createGenericWordLanguagePack({
  id: 'es',
  displayName: '西班牙语 (Spanish)',
  nativeName: 'Español',
  defaultSyllablesPerSec: 3.0,
  defaultMaxSyllablesPerSegment: 24,
});

export const GENERIC_LANGUAGE_PACK: LanguagePack = createGenericWordLanguagePack({
  id: 'generic',
  displayName: '通用语言 (Generic)',
  nativeName: 'Generic',
  defaultSyllablesPerSec: 2.8,
  defaultMaxSyllablesPerSegment: 20,
});

const registry = new Map<string, LanguagePack>([
  [MYANMAR_LANGUAGE_PACK.id, MYANMAR_LANGUAGE_PACK],
  [ENGLISH_LANGUAGE_PACK.id, ENGLISH_LANGUAGE_PACK],
  [SPANISH_LANGUAGE_PACK.id, SPANISH_LANGUAGE_PACK],
  [GENERIC_LANGUAGE_PACK.id, GENERIC_LANGUAGE_PACK],
]);

/**
 * Register a custom or replacement LanguagePack by its lowercase ID.
 */
export function registerLanguagePack(pack: LanguagePack): void {
  const key = String(pack.id ?? '').trim().toLowerCase();
  if (!key) {
    throw new Error('LanguagePack id must be a non-empty string');
  }
  registry.set(key, pack);
}

/**
 * Look up a registered LanguagePack by ID (supports BCP-47 prefixes like "my-MM" / "en-US").
 * Defaults to Myanmar when omitted, and falls back to the generic whitespace/word pack for unknown IDs.
 */
export function getLanguagePack(languageId?: string): LanguagePack {
  const raw = String(languageId ?? '').trim().toLowerCase();
  if (!raw) {
    return registry.get('my') ?? MYANMAR_LANGUAGE_PACK;
  }

  const exact = registry.get(raw);
  if (exact) return exact;

  const baseLang = raw.split(/[-_]/)[0] ?? '';
  if (baseLang) {
    const byBase = registry.get(baseLang);
    if (byBase) return byBase;
  }

  return registry.get('generic') ?? GENERIC_LANGUAGE_PACK;
}

/**
 * List all currently registered LanguagePacks in registration order.
 */
export function listLanguagePacks(): LanguagePack[] {
  return Array.from(registry.values());
}
