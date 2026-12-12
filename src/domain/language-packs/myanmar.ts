import { normalizeSpreadsheetCellQuotes } from '../../shared/clipboard-parser.js';
import type { PronunciationEntry } from '../../shared/types.js';
import type { LanguagePack, ScriptCleanResult } from './types.js';

const MYANMAR_CONSONANTS = new Map<string, string>([
  ['က', 'k'],
  ['ခ', 'kh'],
  ['ဂ', 'g'],
  ['ဃ', 'gh'],
  ['င', 'ng'],
  ['စ', 'c'],
  ['ဆ', 'ch'],
  ['ဇ', 'j'],
  ['ဈ', 'jh'],
  ['ဉ', 'nya'],
  ['ည', 'nnya'],
  ['ဋ', 'tt'],
  ['ဌ', 'tth'],
  ['ဍ', 'dd'],
  ['ဎ', 'ddh'],
  ['ဏ', 'nn'],
  ['တ', 't'],
  ['ထ', 'th'],
  ['ဒ', 'd'],
  ['ဓ', 'dh'],
  ['န', 'n'],
  ['ပ', 'p'],
  ['ဖ', 'ph'],
  ['ဗ', 'b'],
  ['ဘ', 'bh'],
  ['မ', 'm'],
  ['ယ', 'y'],
  ['ရ', 'r'],
  ['လ', 'l'],
  ['ဝ', 'w'],
  ['သ', 's'],
  ['ဟ', 'h'],
  ['ဠ', 'll'],
  ['ဿ', 's'],
]);

const MYANMAR_INDEP_VOWELS = new Map<string, string>([
  ['အ', 'a'],
  ['ဢ', 'a'],
  ['ဣ', 'i'],
  ['ဤ', 'ii'],
  ['ဥ', 'u'],
  ['ဦ', 'uu'],
  ['ဧ', 'e'],
  ['ဨ', 'e'],
  ['ဩ', 'o'],
  ['ဪ', 'au'],
]);

const MYANMAR_DEP_VOWELS = new Map<string, string>([
  ['ါ', 'aa'],
  ['ာ', 'aa'],
  ['ိ', 'i'],
  ['ီ', 'ii'],
  ['ု', 'u'],
  ['ူ', 'uu'],
  ['ေ', 'e'],
  ['ဲ', 'ai'],
  ['ဳ', 'ii'],
  ['ဴ', 'o'],
  ['ဵ', 'e'],
]);

const MYANMAR_MEDIALS = new Map<string, string>([
  ['ျ', 'ya'],
  ['ြ', 'ra'],
  ['ွ', 'wa'],
  ['ှ', 'ha'],
]);

const MYANMAR_LIGATURES = new Map<string, string>([
  ['၌', 'nai'],
  ['၍', 'jwe'],
  ['၎', 'legau'],
  ['၏', 'i'],
]);

const MYANMAR_TONE_MARKS = new Set(['့', 'း']);
const MYANMAR_KILLERS = new Set(['်', '္']);

const MYANMAR_DIGIT_WORDS = [
  'သုည',
  'တစ်',
  'နှစ်',
  'သုံး',
  'လေး',
  'ငါး',
  'ခြောက်',
  'ခုနစ်',
  'ရှစ်',
  'ကိုး',
] as const;

const BURMESE_CHAR_RE = /[\u1000-\u109F\uA9E0-\uA9FF\uAA60-\uAA7F]/;
const SENTENCE_BREAK_PUNCT = new Set(['။', '.', '!', '?', '。', '！', '？']);
const CLAUSE_BREAK_PUNCT = new Set([
  '၊',
  ',',
  ';',
  ':',
  '…',
  '—',
  '–',
  '-',
  '－',
  '―',
  '‒',
  '，',
  '、',
  '；',
  '：',
]);
const OPENING_LEADING_PUNCT = new Set(['“', '‘', '(', '[', '{', '«']);
const ATTACHABLE_TRAILING_PUNCT = new Set([
  '။',
  '၊',
  '.',
  ',',
  '!',
  '?',
  ';',
  ':',
  '…',
  '—',
  '–',
  '-',
  '－',
  '―',
  '‒',
  '。',
  '！',
  '？',
  '，',
  '、',
  '；',
  '：',
  '”',
  '’',
  ')',
  ']',
  '}',
  '»',
  '"',
  "'",
]);
const BURMESE_NUMBER_UNIT_PREFIX_RE =
  /^(?:ရာခိုင်နှုန်း|ခုနှစ်|ကျပ်|ဒေါ်လာ|နာရီ|မိနစ်|စက္ကန့်|ရက်|လ|နှစ်|အခန်း|အပိုဒ်|ယောက်|ဦး|ပါး|ခု|လုံး|ကြိမ်|ခါ|ချက်|မျိုး|တန်|ပေ|မိုင်|ကီလို)/;
const STANDALONE_PAREN_LINE_RE = /^[(\uFF08][^()\uFF08\uFF09]{1,80}[)\uFF09]$/;
const SRT_ARROW_TIMESTAMP_LINE_RE =
  /^\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}(?:\s+.*)?$/;
const SRT_SINGLE_TIMESTAMP_LINE_RE = /^\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}$/;
const MAX_DICT_REGEX_LEN = 200;

const BURMESE_CLAUSE_STARTERS = new Set([
  'ဘာလို့လဲဆိုတော့',
  'ဘာဖြစ်လို့လဲဆိုတော့',
  'ဘာကြောင့်လဲဆိုတော့',
  'ဒါပေမဲ့',
  'ဒါပေမယ့်',
  'သို့သော်',
  'သို့သော်လည်း',
  'ဒါကြောင့်',
  'ဒါ့ကြောင့်',
  'ထို့ကြောင့်',
  'အဲဒါကြောင့်',
  'ပြီးတော့',
  'နောက်ပြီး',
  'ဒါ့အပြင်',
  'ထို့အပြင်',
  'အကယ်၍',
  'တကယ်လို့',
  'ဒါဆိုရင်',
  'အဲဒါဆိုရင်',
  'အဲဒီနောက်',
  'ထို့နောက်',
]);

// Ordered longest-first so suffix checks prefer full clause-linking forms.
const BURMESE_CLAUSE_END_SUFFIXES = [
  'ပြီးနောက်',
  'ပြီးရင်',
  'ပြီးတော့',
  'မယ်ဆိုရင်',
  'တယ်ဆိုရင်',
  'တဲ့အတွက်',
  'သောကြောင့်',
  'ဖို့အတွက်',
  'တဲ့အခါ',
  'သော်လည်း',
  'ဆိုရင်',
  'ပေမဲ့',
  'ပေမယ့်',
  'ကြောင့်',
  'ပါတယ်',
  'မှာပါ',
  'ပါစေ',
  'ပါဘူး',
  'ခဲ့ပါ',
  'လိုက်ပါ',
  'ပါပဲ',
  'အခါ',
  'ပြီး',
  'ဖို့',
  'ရင်',
  'လို့',
  'မို့',
] as const;

const BURMESE_TIGHT_MODIFIER_ENDINGS = ['ရဲ့', '၏', 'နဲ့', 'နှင့်', 'တဲ့', 'သော', 'မယ့်', 'မည့်'] as const;
const BURMESE_STANDALONE_DEMONSTRATIVES = new Set(['ဒီ', 'အဲဒီ', 'ထို']);
const BURMESE_CASE_MARKERS = ['ကို', 'မှာ', 'က'] as const;
// Tier 4 intra-word meaning-preserving morpheme boundaries (when an unspaced token > maxSyllables)
const BURMESE_LEADING_BOUND_PREFIXES = new Set(['အ', 'မ', 'တ', 'ဒီ', 'ထို', 'ဟို', 'ကိုယ်']);
const BURMESE_INTRA_WORD_GOOD_ENDINGS = [
  'အတွက်',
  'ကြောင့်',
  'အောင်',
  'ပြီး',
  'တယ်',
  'မယ်',
  'ဘူး',
  'တွေ',
  'တို့',
  'မှာ',
  'ကို',
  'နဲ့',
  'နှင့်',
  'ရဲ့',
  'လို့',
  'ဖို့',
  'ရင်',
  'ပါ',
  'လဲ',
  'လား',
  'ပေါ့',
  'နော်',
] as const;
const BURMESE_DANGLING_SUFFIX_UNITS = new Set([
  'တွေ',
  'တို့',
  'နဲ့',
  'နှင့်',
  'ရဲ့',
  '၏',
  'ကို',
  'မှာ',
  'က',
  'တယ်',
  'မယ်',
  'ဘူး',
  'ပါ',
  'ပြီး',
  'လို့',
  'ဖို့',
  'ရင်',
  'တော့',
  'ပဲ',
  'လည်း',
  'အောင်',
  'ခဲ့',
  'လိုက်',
  'မယ့်',
  'မည့်',
  'တဲ့',
  'သော',
  'များ',
  'နိုင်',
]);
const BOUNDARY_STRIP_EDGE_RE =
  /^["'“”‘’()[\]{}«»]+|[။၊.,!?;:…—–\-－―‒"'“”‘’()[\]{}«»]+$/g;

export interface SplitBurmeseLineOptions {
  maxSyllables: number;
  preferPunctuationBreaks?: boolean;
  /** Extra syllables allowed on the last line to keep a trailing parenthesized citation attached (default 6). */
  trailingParenTolerance?: number;
  /**
   * Extra syllables allowed above `maxSyllables` to keep an intact punctuated sentence (`။`/`.`/`!`/`?`)
   * or clause (`၊`/`,`/`;`) together without cutting mid-sentence (default 0 for strict subtitle mode).
   */
  punctuationOverflowTolerance?: number;
}

export interface CleanBurmeseScriptOptions {
  cleanBlankAndTimestamps?: boolean;
  fixZawgyi?: boolean;
  emojiMode?: 'keep' | 'strip';
  autoSplit?: boolean;
  preferPunctuationBreaks?: boolean;
  trailingParenTolerance?: number;
  punctuationOverflowTolerance?: number;
}

export interface DualTrackBurmeseText {
  displayText: string;
  alignText: string;
  convertedZawgyi: boolean;
  hasIgnoredLeadingParen: boolean;
  hasIgnoredTrailingParen: boolean;
}

interface SyllableUnit {
  text: string;
  syllables: number;
  isWhitespace: boolean;
  isSentenceBreak: boolean;
  isClauseBreak: boolean;
  isPureNumber?: boolean;
  isParenthesizedNote?: boolean;
}

/**
 * Return true if the text contains Myanmar script characters.
 */
export function hasBurmeseScript(text: string): boolean {
  return BURMESE_CHAR_RE.test(String(text ?? ''));
}

/**
 * Conservative heuristic for legacy Zawgyi encoding vs standard Myanmar Unicode.
 * Avoids false positives on standard Unicode conjuncts (မင်္ဂလာ, မန္တလေး, ၎င်း).
 */
export function isLikelyZawgyi(text: string): boolean {
  if (!text) return false;
  const zgExclusive =
    /[\u1060-\u1097\u1033\u1034]|\u104E(?!\u1004\u103A\u1038)/;
  const zgLeadingOrder =
    /(?:^|[\s\u102B-\u1038\u103A\u104A-\u104F"'(«\[])[\u1031\u103C][\u1000-\u1021]/;
  const zgTrailing1039 = /\u1039(?![\u1000-\u1021\u103F])/;
  return (
    zgExclusive.test(text) ||
    zgLeadingOrder.test(text) ||
    zgTrailing1039.test(text)
  );
}

/**
 * Convert common legacy Zawgyi codepoints and visual ordering into standard Myanmar Unicode.
 */
export function convertZawgyiToUnicode(text: string): string {
  let s = String(text ?? '');
  const map: ReadonlyArray<readonly [string, string]> = [
    ['\u1064', '\u1004\u103A\u1039'],
    ['\u106A', 'ဉ'],
    ['\u106B', 'ည'],
    ['\u106E', 'ဏ္ဍ'],
    ['\u106F', 'ဏ္ဌ'],
    ['\u107D', 'ျ'],
    ['\u107E', 'ြ'],
    ['\u107F', 'ြ'],
    ['\u1080', 'ြ'],
    ['\u1081', 'ြ'],
    ['\u1082', 'ြ'],
    ['\u1083', 'ြ'],
    ['\u1084', 'ြ'],
    ['\u108A', 'ွှ'],
    ['\u108B', '\u1004\u103A\u1039\u102D'],
    ['\u108C', '\u1004\u103A\u1039\u102E'],
    ['\u108D', '\u1004\u103A\u1039\u1036'],
    ['\u108E', 'ိံ'],
    ['\u1094', '့'],
    ['\u1095', '့'],
    ['\u1033', 'ု'],
    ['\u1034', 'ူ'],
    ['\u104E', '၎'],
  ];
  for (const [zg, uni] of map) {
    s = s.replaceAll(zg, uni);
  }
  // Reorder leading medial ra (U+103C) + consonant -> consonant + U+103C (fixpoint for adjacent syllables)
  const medialRaRe =
    /(^|[\s\u102B-\u1038\u103A\u104A-\u104F"'(«\[])(\u103C)([\u1000-\u1021])/g;
  for (let pass = 0; pass < 8; pass++) {
    const next = s.replace(medialRaRe, '$1$3$2');
    if (next === s) break;
    s = next;
  }
  // Reorder leading vowel e (U+1031) + consonant + optional medials -> consonant + medials + U+1031
  const vowelERe =
    /(^|[\s\u102B-\u1038\u103A\u104A-\u104F"'(«\[])(\u1031)([\u1000-\u1021][\u103B-\u103E]*)/g;
  for (let pass = 0; pass < 8; pass++) {
    const next = s.replace(vowelERe, '$1$3$2');
    if (next === s) break;
    s = next;
  }
  // Convert visible U+1039 (not before consonant) to Unicode asat U+103A
  s = s.replace(/\u1039(?![\u1000-\u1021\u103F])/g, '\u103A');
  return s;
}

/**
 * Normalize Burmese text: strip BOM, unify newlines, convert Zawgyi when detected, and apply NFC.
 */
export function normalizeBurmeseText(raw: string): string {
  let s = String(raw ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
  if (isLikelyZawgyi(s)) {
    s = convertZawgyiToUnicode(s);
  }
  return s.normalize('NFC');
}

function digitWord(d: number): string {
  return MYANMAR_DIGIT_WORDS[d] ?? '';
}

function readDigitByDigit(digitStr: string): string {
  return digitStr
    .split('')
    .map((ch) => digitWord(Number(ch)))
    .filter(Boolean)
    .join(' ');
}

/**
 * Convert an integer in 0..99,999,999 to positional Burmese words.
 */
export function integerToBurmeseWords(n: number): string {
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
    return '';
  }
  if (n === 0) {
    return digitWord(0);
  }
  if (n > 99_999_999) {
    return readDigitByDigit(String(n));
  }

  const placeUnits: ReadonlyArray<readonly [number, string]> = [
    [10_000_000, 'ကုဋေ'],
    [1_000_000, 'သန်း'],
    [100_000, 'သိန်း'],
    [10_000, 'သောင်း'],
    [1_000, 'ထောင်'],
    [100, 'ရာ'],
  ];

  let rem = n;
  const parts: string[] = [];

  for (const [divisor, unitWord] of placeUnits) {
    if (rem >= divisor) {
      const q = Math.floor(rem / divisor);
      rem %= divisor;
      parts.push(`${digitWord(q)}${unitWord}`);
    }
  }

  if (rem >= 10) {
    const tens = Math.floor(rem / 10);
    const units = rem % 10;
    if (tens === 1) {
      parts.push(units === 0 ? 'တစ်ဆယ်' : `ဆယ့်${digitWord(units)}`);
    } else {
      parts.push(
        units === 0
          ? `${digitWord(tens)}ဆယ်`
          : `${digitWord(tens)}ဆယ့်${digitWord(units)}`,
      );
    }
    rem = 0;
  }

  if (rem > 0) {
    parts.push(digitWord(rem));
  }

  return parts.join('');
}

function normalizeMyanmarDigits(text: string): string {
  return text.replace(/[\u1040-\u1049]/g, (ch) =>
    String(ch.charCodeAt(0) - 0x1040),
  );
}

/**
 * Expand Arabic & Myanmar numbers (integers, decimals, percentages) into spoken Burmese words.
 */
export function expandBurmeseNumbers(text: string): string {
  const normalized = normalizeMyanmarDigits(String(text ?? ''));
  const numberPattern = /(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(%)?/g;

  return normalized.replace(
    numberPattern,
    (
      _full,
      rawInt: string,
      rawDec: string | undefined,
      pct: string | undefined,
    ) => {
      const cleanInt = rawInt.replace(/,/g, '');
      let intWords: string;
      if (cleanInt.length > 1 && cleanInt.startsWith('0')) {
        intWords = readDigitByDigit(cleanInt);
      } else {
        const val = Number(cleanInt);
        intWords =
          val <= 99_999_999
            ? integerToBurmeseWords(val)
            : readDigitByDigit(cleanInt);
      }

      let result = intWords;
      if (rawDec !== undefined) {
        const decWords = readDigitByDigit(rawDec);
        result = `${result} ဒသမ ${decWords}`;
      }
      if (pct === '%') {
        result = `${result} ရာခိုင်နှုန်း`;
      }
      return result;
    },
  );
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isSafeUserRegex(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > MAX_DICT_REGEX_LEN) {
    return false;
  }
  if (/\([^)]*[+*?]\)[+*?{]/.test(pattern)) {
    return false;
  }
  return true;
}

/**
 * Apply English/loanword phonetic replacements on the alignment track.
 */
export function applyPronunciationDict(
  text: string,
  dict: ReadonlyArray<PronunciationEntry>,
): string {
  let out = String(text ?? '');
  for (const entry of dict) {
    if (!entry.enabled || !entry.pattern) continue;
    const flags = entry.caseSensitive ? 'g' : 'gi';
    let re: RegExp;
    if (entry.isRegex) {
      if (!isSafeUserRegex(entry.pattern)) {
        continue;
      }
      try {
        re = new RegExp(entry.pattern, flags);
      } catch {
        continue;
      }
    } else {
      const escaped = escapeRegExp(entry.pattern);
      const isAsciiWord = /^[a-zA-Z0-9_]+$/.test(entry.pattern);
      re = new RegExp(isAsciiWord ? `\\b${escaped}\\b` : escaped, flags);
    }
    out = out.replace(re, entry.replacement);
  }
  return out;
}

/**
 * Prepare Display Track (exact) and Alignment Track (Unicode normalized, optional parenthesized notes removed,
 * pronunciation dict applied, numbers expanded, punctuation stripped).
 */
export function prepareDualTrackBurmeseText(
  rawLine: string,
  pronunciationDict: ReadonlyArray<PronunciationEntry> = [],
  ignoreParenthesizedNotes = true,
): DualTrackBurmeseText {
  const displayText = String(rawLine ?? '').trim();
  let alignText = displayText.normalize('NFKC');
  const convertedZawgyi = isLikelyZawgyi(alignText);
  if (convertedZawgyi) {
    alignText = convertZawgyiToUnicode(alignText);
  }
  // Strip emojis, pictographs, variation selectors, zero-width joiners
  alignText = alignText.replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ');

  let hasIgnoredLeadingParen = false;
  let hasIgnoredTrailingParen = false;
  if (ignoreParenthesizedNotes) {
    const preParenText = alignText.trim();
    const withoutParens = alignText.replace(
      /[(\uFF08][^()\uFF08\uFF09]{1,80}[)\uFF09]/g,
      ' ',
    );
    if (/[a-zA-Z0-9\u1000-\u109F]/.test(withoutParens)) {
      hasIgnoredTrailingParen =
        /[(\uFF08][^()\uFF08\uFF09]{1,80}[)\uFF09][\s။၊.,!?;:"'“”‘’]*$/.test(
          preParenText,
        );
      hasIgnoredLeadingParen =
        /^[\s။၊.,!?;:"'“”‘’]*[(\uFF08][^()\uFF08\uFF09]{1,80}[)\uFF09]/.test(
          preParenText,
        );
      alignText = withoutParens;
    }
  }

  if (pronunciationDict.length > 0) {
    alignText = applyPronunciationDict(alignText, pronunciationDict);
  }
  alignText = expandBurmeseNumbers(alignText);
  alignText = alignText.replace(
    /[။၊….,!?;:"'“”‘’()[\]{}<>«»/\\|@#$%^&*_+=~`—–-]/g,
    ' ',
  );
  alignText = alignText.replace(/\s+/g, ' ').trim();

  return {
    displayText,
    alignText,
    convertedZawgyi,
    hasIgnoredLeadingParen,
    hasIgnoredTrailingParen,
  };
}

/**
 * Returns true if the consonant at `consonantIdx` is killed by asat (U+103A),
 * stacked virama (U+1039), or canonical creaky-tone coda (dot-below U+1037 + asat U+103A).
 */
function isKilledConsonantAt(text: string, consonantIdx: number): boolean {
  const next = text[consonantIdx + 1];
  if (next === '\u103A' || next === '\u1039') return true;
  if (next === '\u1037' && text[consonantIdx + 2] === '\u103A') return true;
  return false;
}

/**
 * Romanize Myanmar script using uroman-compatible abugida rules for Meta MMS-FA.
 * Returns a space-normalized lowercase ASCII string matching MMS-FA vocab ([a-z' ]).
 */
export function uromanMyanmar(input: string): string {
  const raw = String(input ?? '');
  const text = isLikelyZawgyi(raw) ? convertZawgyiToUnicode(raw) : raw;
  const tokens: string[] = [];

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === undefined) continue;

    if (MYANMAR_CONSONANTS.has(ch) || MYANMAR_MEDIALS.has(ch)) {
      const base = MYANMAR_CONSONANTS.get(ch) ?? MYANMAR_MEDIALS.get(ch) ?? '';
      const next = text[i + 1];
      const suppressInherentA =
        next !== undefined &&
        (MYANMAR_MEDIALS.has(next) ||
          MYANMAR_DEP_VOWELS.has(next) ||
          MYANMAR_KILLERS.has(next) ||
          (next === '\u1037' && text[i + 2] === '\u103A'));

      if (suppressInherentA) {
        tokens.push(base.endsWith('a') ? base.slice(0, -1) : base);
      } else {
        tokens.push(base.endsWith('a') ? base : base + 'a');
      }
      continue;
    }

    const indepVowel = MYANMAR_INDEP_VOWELS.get(ch);
    if (indepVowel !== undefined) {
      tokens.push(indepVowel);
      continue;
    }

    const depVowel = MYANMAR_DEP_VOWELS.get(ch);
    if (depVowel !== undefined) {
      tokens.push(depVowel);
      continue;
    }

    const ligature = MYANMAR_LIGATURES.get(ch);
    if (ligature !== undefined) {
      tokens.push(ligature);
      continue;
    }

    if (ch === 'ံ') {
      tokens.push('n');
      continue;
    }
    if (MYANMAR_TONE_MARKS.has(ch) || MYANMAR_KILLERS.has(ch)) {
      continue;
    }
    if (/[a-zA-Z']/.test(ch)) {
      tokens.push(ch.toLowerCase());
      continue;
    }
    if (/\s/.test(ch)) {
      tokens.push(' ');
      continue;
    }
    tokens.push(' ');
  }

  return tokens
    .join('')
    .toLowerCase()
    .replace(/[^a-z' ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Transliterate Myanmar text into lowercase ASCII tokens compatible with Meta MMS-FA vocab (`a-z` + `'`).
 */
export function romanizeBurmeseForMms(text: string): string[] {
  const romanized = uromanMyanmar(text);
  if (!romanized) return [];
  return romanized
    .split(/\s+/)
    .map((tok) => tok.replace(/[^a-z']/g, ''))
    .filter((tok) => tok.length > 0);
}

/**
 * Count approximate Myanmar syllables (plus Latin words / numbers) for speaking-rate QA & splitting.
 */
export function countBurmeseSyllables(text: string): number {
  const raw = String(text ?? '').trim();
  if (!raw) return 0;
  const s = isLikelyZawgyi(raw) ? convertZawgyiToUnicode(raw) : raw;
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === undefined) continue;
    if (MYANMAR_INDEP_VOWELS.has(ch) || MYANMAR_LIGATURES.has(ch)) {
      count++;
      continue;
    }
    if (MYANMAR_CONSONANTS.has(ch)) {
      if (isKilledConsonantAt(s, i)) continue;
      count++;
    }
  }
  const wordOrNumTokens = s.match(
    /[a-zA-Z0-9]+(?:[.,:'][a-zA-Z0-9]+)*|[\u1040-\u1049]+(?:[.,:][\u1040-\u1049]+)*/g,
  );
  if (wordOrNumTokens) {
    count += wordOrNumTokens.length;
  }
  return count;
}

function isMyanmarDigitChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 0x1040 && code <= 0x1049;
}

function isDigitChar(ch: string): boolean {
  return isMyanmarDigitChar(ch) || (ch >= '0' && ch <= '9');
}

function isMyanmarBaseChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x1000 && code <= 0x102a) ||
    code === 0x103f ||
    (code >= 0x104c && code <= 0x104f)
  );
}

function isMyanmarConsonantChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 0x1000 && code <= 0x1021) || code === 0x103f;
}

function isMyanmarNonBaseExtension(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x102b && code <= 0x1038) ||
    code === 0x103a ||
    (code >= 0x103b && code <= 0x103e) ||
    (code >= 0x1087 && code <= 0x108d) ||
    (code >= 0x109a && code <= 0x109d)
  );
}

/**
 * Segment text into atomic display units so Myanmar conjuncts (U+1039),
 * asat codas (U+103A / U+1037+U+103A), medials (U+103B-103E), numbers/citations,
 * and dependent vowels/tones are never split across boundaries.
 */
function segmentSyllableUnits(text: string): SyllableUnit[] {
  const units: SyllableUnit[] = [];
  let pendingLeading = '';
  let openDoubleQuote = false;
  let openSingleQuote = false;
  let i = 0;

  const flushPendingLeading = () => {
    if (!pendingLeading) return;
    units.push({
      text: pendingLeading,
      syllables: 0,
      isWhitespace: false,
      isSentenceBreak: false,
      isClauseBreak: false,
    });
    pendingLeading = '';
  };

  const pushAtomicUnit = (unit: SyllableUnit) => {
    if (pendingLeading) {
      unit.text = pendingLeading + unit.text;
      pendingLeading = '';
    }
    units.push(unit);
  };

  while (i < text.length) {
    const ch = text[i];
    if (ch === undefined) break;

    if (ch === '\u200B' || ch === '\uFEFF') {
      i++;
      continue;
    }

    if (/\s/.test(ch)) {
      flushPendingLeading();
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j] ?? '')) {
        j++;
      }
      units.push({
        text: text.slice(i, j),
        syllables: 0,
        isWhitespace: true,
        isSentenceBreak: false,
        isClauseBreak: false,
      });
      i = j;
      continue;
    }

    // Atomic parenthesized citation / short note
    if (ch === '(' || ch === '\uFF08') {
      const closeCh = ch === '(' ? ')' : '\uFF09';
      const closeIdx = text.indexOf(closeCh, i + 1);
      if (closeIdx > i + 1 && closeIdx - i <= 80) {
        const inner = text.slice(i + 1, closeIdx);
        const hasNestedOpen = inner.includes('(') || inner.includes('\uFF08');
        const innerSyls = countBurmeseSyllables(inner);
        if (!hasNestedOpen && innerSyls >= 1 && innerSyls <= 12) {
          pushAtomicUnit({
            text: text.slice(i, closeIdx + 1),
            syllables: Math.max(1, innerSyls),
            isWhitespace: false,
            isSentenceBreak: false,
            isClauseBreak: false,
            isParenthesizedNote: true,
          });
          i = closeIdx + 1;
          continue;
        }
      }
    }

    // Opening quotes/brackets attach to the following unit using parity + boundary checks
    const nextChForQuote = text[i + 1];
    const prevChForQuote = i > 0 ? text[i - 1] : undefined;
    const prevUnit = units.length > 0 ? units[units.length - 1] : undefined;
    const isStraightQuote = ch === '"' || ch === "'";
    const isQuoteAlreadyOpen =
      ch === '"' ? openDoubleQuote : ch === "'" ? openSingleQuote : false;
    const isOpeningStraightQuote =
      isStraightQuote &&
      nextChForQuote !== undefined &&
      !/[\s\u200B\uFEFF]/.test(nextChForQuote) &&
      !ATTACHABLE_TRAILING_PUNCT.has(nextChForQuote) &&
      (!isQuoteAlreadyOpen ||
        i === 0 ||
        /\s/.test(prevChForQuote ?? '') ||
        OPENING_LEADING_PUNCT.has(prevChForQuote ?? '') ||
        prevChForQuote === '"' ||
        prevChForQuote === "'" ||
        pendingLeading.length > 0 ||
        Boolean(prevUnit?.isClauseBreak || prevUnit?.isSentenceBreak) ||
        (prevUnit !== undefined && !prevUnit.isWhitespace && prevUnit.syllables === 0));

    if (OPENING_LEADING_PUNCT.has(ch) || isOpeningStraightQuote) {
      if (ch === '"') openDoubleQuote = true;
      else if (ch === "'") openSingleQuote = true;
      pendingLeading += ch;
      i++;
      continue;
    }

    if (ch === '"' || ch === '”') openDoubleQuote = false;
    else if (ch === "'" || ch === '’') openSingleQuote = false;

    // Atomic numeric token (Myanmar digits ၀-၉ and ASCII digits 0-9)
    if (isDigitChar(ch)) {
      let j = i + 1;
      const startedAscii = ch >= '0' && ch <= '9';
      while (j < text.length) {
        const cur = text[j] ?? '';
        if (isDigitChar(cur)) {
          j++;
          continue;
        }
        if (
          (cur === ':' || cur === '.' || cur === ',') &&
          isDigitChar(text[j + 1] ?? '')
        ) {
          j += 2;
          continue;
        }
        break;
      }
      if (startedAscii) {
        while (
          j < text.length &&
          (/[a-zA-Z0-9_]/.test(text[j] ?? '') ||
            ((text[j] === "'" || text[j] === '-' || text[j] === '’') &&
              /[a-zA-Z0-9]/.test(text[j + 1] ?? '')))
        ) {
          j++;
        }
      }
      if (text[j] === '%') {
        j++;
      }
      const token = text.slice(i, j);
      pushAtomicUnit({
        text: token,
        syllables: 1,
        isWhitespace: false,
        isSentenceBreak: false,
        isClauseBreak: false,
        isPureNumber: /^[\u1040-\u10490-9]+$/.test(token),
      });
      i = j;
      continue;
    }

    // Myanmar syllable cluster (+ optional coda consonant + stacked virama conjuncts)
    if (isMyanmarBaseChar(ch)) {
      let j = i + 1;

      const consumeExtensions = () => {
        while (j < text.length) {
          const ext = text[j];
          if (ext !== undefined && isMyanmarNonBaseExtension(ext)) {
            j++;
            continue;
          }
          if (
            ext === '\u1039' &&
            j + 1 < text.length &&
            isMyanmarConsonantChar(text[j + 1] ?? '')
          ) {
            j += 2;
            continue;
          }
          break;
        }
      };

      consumeExtensions();

      while (j < text.length && isMyanmarConsonantChar(text[j] ?? '')) {
        if (isKilledConsonantAt(text, j)) {
          j++;
          consumeExtensions();
        } else {
          break;
        }
      }

      const rawCluster = text.slice(i, j);
      const sylCount = Math.max(1, countBurmeseSyllables(rawCluster));
      pushAtomicUnit({
        text: rawCluster,
        syllables: sylCount,
        isWhitespace: false,
        isSentenceBreak: false,
        isClauseBreak: false,
      });
      i = j;
      continue;
    }

    // ASCII word token
    if (/[a-zA-Z]/.test(ch)) {
      let j = i + 1;
      while (
        j < text.length &&
        (/[a-zA-Z0-9_]/.test(text[j] ?? '') ||
          ((text[j] === "'" || text[j] === '-' || text[j] === '’') &&
            /[a-zA-Z0-9]/.test(text[j + 1] ?? '')))
      ) {
        j++;
      }
      pushAtomicUnit({
        text: text.slice(i, j),
        syllables: 1,
        isWhitespace: false,
        isSentenceBreak: false,
        isClauseBreak: false,
      });
      i = j;
      continue;
    }

    // Trailing punctuation attaches to the previous non-whitespace unit
    if (ATTACHABLE_TRAILING_PUNCT.has(ch) && units.length > 0 && !pendingLeading) {
      const prev = units[units.length - 1];
      if (prev && !prev.isWhitespace) {
        const prevEndedWithComma = prev.text.endsWith('၊');
        prev.text += ch;
        if (SENTENCE_BREAK_PUNCT.has(ch) || (prevEndedWithComma && ch === '၊')) {
          prev.isSentenceBreak = true;
        }
        if (CLAUSE_BREAK_PUNCT.has(ch)) prev.isClauseBreak = true;
        i++;
        continue;
      }
    }

    // Emoji / grapheme cluster or standalone symbol
    flushPendingLeading();
    const cp = text.codePointAt(i) ?? ch.charCodeAt(0);
    let j = i + (cp > 0xffff ? 2 : 1);
    while (j < text.length) {
      const nextCh = text[j];
      if (nextCh === '\uFE0F' || nextCh === '\u200D') {
        j++;
        if (nextCh === '\u200D' && j < text.length) {
          const nextCp = text.codePointAt(j) ?? 0;
          j += nextCp > 0xffff ? 2 : 1;
        }
        continue;
      }
      break;
    }
    const sym = text.slice(i, j);
    units.push({
      text: sym,
      syllables: 0,
      isWhitespace: false,
      isSentenceBreak: SENTENCE_BREAK_PUNCT.has(sym),
      isClauseBreak: CLAUSE_BREAK_PUNCT.has(sym),
    });
    i = j;
  }

  flushPendingLeading();
  return units;
}

/**
 * Split Burmese text into atomic syllable/word display units without ever breaking conjuncts,
 * medials, codas, numbers, or attached punctuation.
 */
export function splitBurmeseSyllables(text: string): string[] {
  const normalized = normalizeBurmeseText(text).trim();
  if (!normalized) return [];
  return segmentSyllableUnits(normalized)
    .filter((u) => !u.isWhitespace && u.text.trim().length > 0)
    .map((u) => u.text);
}

function sumChunkSyllables(
  chunk: ReadonlyArray<SyllableUnit>,
  fromIdx: number,
  toIdxInclusive: number,
): number {
  let total = 0;
  for (let i = fromIdx; i <= toIdxInclusive && i < chunk.length; i++) {
    total += chunk[i]?.syllables ?? 0;
  }
  return total;
}

function isPureNumberBeforeClassifier(
  chunk: ReadonlyArray<SyllableUnit>,
  cutIdx: number,
): boolean {
  if (!chunk[cutIdx]?.isPureNumber) return false;
  let nextNonWs = cutIdx + 1;
  while (nextNonWs < chunk.length && chunk[nextNonWs]?.isWhitespace) {
    nextNonWs++;
  }
  if (nextNonWs >= chunk.length) return false;
  let lookaheadWord = '';
  for (
    let k = nextNonWs;
    k < chunk.length && k < nextNonWs + 6 && !chunk[k]?.isWhitespace;
    k++
  ) {
    lookaheadWord += chunk[k]?.text ?? '';
  }
  return BURMESE_NUMBER_UNIT_PREFIX_RE.test(lookaheadWord);
}

function isValidLineEndUnit(unit: SyllableUnit | undefined): boolean {
  if (!unit) return false;
  if (unit.isWhitespace) return false;
  if (
    unit.syllables === 0 &&
    !unit.isClauseBreak &&
    !unit.isSentenceBreak
  ) {
    return false;
  }
  return true;
}

function extractBoundaryWords(
  units: ReadonlyArray<SyllableUnit>,
  cutIdx: number,
  nextStart: number,
): { prevWord: string; nextWord: string } {
  let prevStart = cutIdx;
  while (prevStart > 0 && !units[prevStart - 1]?.isWhitespace) {
    prevStart--;
  }
  const prevRaw = units
    .slice(prevStart, cutIdx + 1)
    .map((u) => u.text)
    .join('');

  let nextEnd = nextStart;
  while (nextEnd < units.length && !units[nextEnd]?.isWhitespace) {
    nextEnd++;
  }
  const nextRaw = units
    .slice(nextStart, nextEnd)
    .map((u) => u.text)
    .join('');

  return {
    prevWord: prevRaw.replace(BOUNDARY_STRIP_EDGE_RE, '').trim(),
    nextWord: nextRaw.replace(BOUNDARY_STRIP_EDGE_RE, '').trim(),
  };
}

function hasLongerSuffix(word: string, suffixes: ReadonlyArray<string>): boolean {
  for (const suffix of suffixes) {
    if (word.length > suffix.length && word.endsWith(suffix)) {
      return true;
    }
  }
  return false;
}

function splitUnitsBalanced(
  rawUnits: ReadonlyArray<SyllableUnit>,
  maxFirstLinesSyls: number,
  preferPunct: boolean,
  maxLastLineSyls: number,
): string[] {
  let startTrim = 0;
  let endTrim = rawUnits.length - 1;
  while (startTrim <= endTrim && rawUnits[startTrim]?.isWhitespace) {
    startTrim++;
  }
  while (endTrim >= startTrim && rawUnits[endTrim]?.isWhitespace) {
    endTrim--;
  }
  if (startTrim > endTrim) return [];

  const units = rawUnits.slice(startTrim, endTrim + 1);
  const n = units.length;

  const prefSyl = new Array<number>(n + 1).fill(0);
  for (let i = 0; i < n; i++) {
    prefSyl[i + 1] = (prefSyl[i] ?? 0) + (units[i]?.syllables ?? 0);
  }
  const totalSyls = prefSyl[n] ?? 0;

  if (totalSyls <= maxFirstLinesSyls) {
    const single = units
      .map((u) => u.text)
      .join('')
      .trim();
    return single ? [single] : [];
  }

  const numLines = Math.max(2, Math.ceil(totalSyls / maxFirstLinesSyls));
  const targetSyls = totalSyls / numLines;

  const nextNonWs = new Array<number>(n + 1).fill(n);
  for (let k = n - 1; k >= 0; k--) {
    nextNonWs[k] = units[k]?.isWhitespace ? (nextNonWs[k + 1] ?? n) : k;
  }

  const dpCost = new Array<number>(n + 1).fill(Number.POSITIVE_INFINITY);
  const dpNextStart = new Array<number>(n + 1).fill(-1);
  const dpEndInclusive = new Array<number>(n + 1).fill(-1);
  dpCost[n] = 0;

  for (let i = n - 1; i >= 0; i--) {
    if (units[i]?.isWhitespace) continue;

    let bestCost = Number.POSITIVE_INFINITY;
    let bestNext = -1;
    let bestEnd = -1;

    let fallbackNext = -1;
    let fallbackEnd = -1;

    for (let j = i; j < n; j++) {
      const endUnit = units[j];
      if (!isValidLineEndUnit(endUnit)) {
        if (j !== n - 1) continue;
      }

      const nextStart = j + 1 < n ? (nextNonWs[j + 1] ?? n) : n;
      const isFinal = nextStart === n;
      const syls = (prefSyl[j + 1] ?? 0) - (prefSyl[i] ?? 0);
      const cap = isFinal ? maxLastLineSyls : maxFirstLinesSyls;

      if (fallbackEnd === -1 && (syls > 0 || isFinal)) {
        fallbackEnd = j;
        fallbackNext = nextStart;
      }

      if (syls > cap) {
        break;
      }

      const remCost = dpCost[nextStart] ?? Number.POSITIVE_INFINITY;
      if (!Number.isFinite(remCost)) continue;

      let breakPen = 0;
      if (!isFinal) {
        const nextU = units[j + 1];
        const hasSpaceAfter = Boolean(nextU?.isWhitespace);
        if (endUnit?.isSentenceBreak) {
          breakPen = 0;
        } else if (endUnit?.isClauseBreak) {
          breakPen = preferPunct ? 4 : 2;
        } else if (hasSpaceAfter) {
          breakPen = preferPunct ? 65 : 12;
        } else {
          // Tier 3 -> Tier 4 guarantee: space breaks ALWAYS beat mid-word breaks
          breakPen = 5000;
        }
        if (preferPunct && !endUnit?.isSentenceBreak && !endUnit?.isClauseBreak) {
          const { prevWord, nextWord } = extractBoundaryWords(units, j, nextStart);
          if (hasSpaceAfter) {
            if (BURMESE_CLAUSE_STARTERS.has(prevWord)) {
              breakPen += 140;
            } else if (BURMESE_CLAUSE_STARTERS.has(nextWord)) {
              breakPen = Math.max(8, breakPen - 45);
            } else if (hasLongerSuffix(prevWord, BURMESE_CLAUSE_END_SUFFIXES)) {
              breakPen = Math.max(10, breakPen - 40);
            } else if (
              BURMESE_STANDALONE_DEMONSTRATIVES.has(prevWord) ||
              hasLongerSuffix(prevWord, BURMESE_TIGHT_MODIFIER_ENDINGS)
            ) {
              breakPen += 35;
            } else if (hasLongerSuffix(prevWord, BURMESE_CASE_MARKERS)) {
              breakPen += 15;
            }
          } else {
            // Tier 4: Meaning-preserving intra-word morpheme boundaries when unspaced span > maxSyllables
            const endBare = (endUnit?.text ?? '').replace(BOUNDARY_STRIP_EDGE_RE, '');
            const nextBare = (units[nextStart]?.text ?? '').replace(BOUNDARY_STRIP_EDGE_RE, '');
            let leftRun = '';
            for (let k = j; k >= 0 && !units[k]?.isWhitespace && j - k < 5; k--) {
              leftRun = (units[k]?.text ?? '') + leftRun;
            }
            const leftClean = leftRun.replace(BOUNDARY_STRIP_EDGE_RE, '');
            if (BURMESE_LEADING_BOUND_PREFIXES.has(endBare)) {
              breakPen += 600;
            }
            if (BURMESE_DANGLING_SUFFIX_UNITS.has(nextBare)) {
              breakPen += 700;
            }
            if (BURMESE_INTRA_WORD_GOOD_ENDINGS.some((ending) => leftClean.endsWith(ending))) {
              breakPen -= 220;
            }
          }
        }
        if (isPureNumberBeforeClassifier(units, j)) {
          breakPen += 350;
        }
      }

      const minReasonable = Math.min(8, Math.max(3, Math.floor(maxFirstLinesSyls * 0.25)));
      const shortPen =
        syls <= 3
          ? 80
          : maxFirstLinesSyls >= 24 && syls < 7
            ? 55
            : syls < minReasonable
              ? 40
              : 0;
      const diff = syls - targetSyls;
      const balanceWeight = preferPunct ? 0.25 : 0.6;
      const balanceCost = balanceWeight * diff * diff;
      const earlierBias = !isFinal ? 0.03 * Math.max(0, targetSyls - syls) : 0;
      const candidateCost =
        200 + balanceCost + breakPen + shortPen + earlierBias + remCost;

      if (candidateCost < bestCost) {
        bestCost = candidateCost;
        bestNext = nextStart;
        bestEnd = j;
      }
    }

    if (bestEnd === -1 && fallbackEnd !== -1) {
      bestEnd = fallbackEnd;
      bestNext = fallbackNext;
      bestCost = 1000 + (dpCost[fallbackNext] ?? 0);
    }

    dpCost[i] = bestCost;
    dpNextStart[i] = bestNext;
    dpEndInclusive[i] = bestEnd;
  }

  const lines: string[] = [];
  let cur = nextNonWs[0] ?? 0;
  while (cur < n) {
    const endIdx = dpEndInclusive[cur] ?? -1;
    const nextIdx = dpNextStart[cur] ?? -1;
    if (endIdx < cur || nextIdx <= cur) {
      const rest = units
        .slice(cur)
        .map((u) => u.text)
        .join('')
        .trim();
      if (rest) lines.push(rest);
      break;
    }
    const lineText = units
      .slice(cur, endIdx + 1)
      .map((u) => u.text)
      .join('')
      .trim();
    if (lineText) {
      lines.push(lineText);
    }
    cur = nextIdx;
  }

  return lines;
}

function splitChunkByTiers(
  chunk: ReadonlyArray<SyllableUnit>,
  maxSyllables: number,
  softMaxSyllables: number,
  preferPunct: boolean,
): string[] {
  const chunkSyls = sumChunkSyllables(chunk, 0, chunk.length - 1);
  const allowCrossClauseMerge = softMaxSyllables > maxSyllables;

  if (preferPunct) {
    const clauseChunks: SyllableUnit[][] = [];
    let currentClause: SyllableUnit[] = [];
    for (const u of chunk) {
      if (currentClause.length === 0 && u.isWhitespace) continue;
      currentClause.push(u);
      if (u.isClauseBreak || u.isSentenceBreak) {
        clauseChunks.push(currentClause);
        currentClause = [];
      }
    }
    if (currentClause.length > 0) {
      clauseChunks.push(currentClause);
    }

    if (!allowCrossClauseMerge) {
      // Strict Tier 1 (punct + space) & Tier 2 (punct) -> Tier 3 (space) -> Tier 4 (semantic morpheme)
      const results: string[] = [];
      for (const clause of clauseChunks) {
        results.push(
          ...splitUnitsBalanced(clause, maxSyllables, true, maxSyllables),
        );
      }
      return results;
    }

    if (chunkSyls <= softMaxSyllables) {
      const intact = chunk
        .map((u) => u.text)
        .join('')
        .trim();
      return intact ? [intact] : [];
    }

    if (clauseChunks.length >= 2) {
      const results: string[] = [];
      let acc: SyllableUnit[] = [];
      let accSyls = 0;

      const flushAcc = () => {
        if (acc.length === 0) return;
        const text = acc
          .map((u) => u.text)
          .join('')
          .trim();
        if (text) results.push(text);
        acc = [];
        accSyls = 0;
      };

      const appendClauseUnits = (target: SyllableUnit[], addition: ReadonlyArray<SyllableUnit>) => {
        const lastTarget = target[target.length - 1];
        const firstAdd = addition[0];
        if (lastTarget && !lastTarget.isWhitespace && firstAdd && !firstAdd.isWhitespace) {
          target.push({
            text: ' ',
            syllables: 0,
            isWhitespace: true,
            isSentenceBreak: false,
            isClauseBreak: false,
          });
        }
        target.push(...addition);
      };

      for (const clause of clauseChunks) {
        const clauseSyls = sumChunkSyllables(clause, 0, clause.length - 1);
        if (acc.length === 0) {
          if (clauseSyls <= softMaxSyllables) {
            acc = [...clause];
            accSyls = clauseSyls;
          } else {
            results.push(
              ...splitUnitsBalanced(clause, maxSyllables, true, maxSyllables),
            );
          }
          continue;
        }

        if (accSyls + clauseSyls <= maxSyllables) {
          appendClauseUnits(acc, clause);
          accSyls += clauseSyls;
        } else {
          flushAcc();
          if (clauseSyls <= softMaxSyllables) {
            acc = [...clause];
            accSyls = clauseSyls;
          } else {
            results.push(
              ...splitUnitsBalanced(clause, maxSyllables, true, maxSyllables),
            );
          }
        }
      }

      flushAcc();
      return results;
    }
  } else if (chunkSyls <= softMaxSyllables) {
    const intact = chunk
      .map((u) => u.text)
      .join('')
      .trim();
    return intact ? [intact] : [];
  }

  return splitUnitsBalanced(chunk, maxSyllables, preferPunct, maxSyllables);
}

/**
 * Split Burmese text into lines respecting sentence punctuation, clause boundaries,
 * spaces, and syllable boundaries without breaking conjuncts/medials/codas.
 */
export function splitBurmeseLinesSyllableSafe(
  text: string,
  options: SplitBurmeseLineOptions,
): string[] {
  const maxSyllables = Math.max(1, Math.floor(options.maxSyllables));
  const preferPunct = options.preferPunctuationBreaks ?? true;
  const parenBonus = Math.max(0, Math.floor(options.trailingParenTolerance ?? 6));
  const punctOverflow = Math.max(0, Math.floor(options.punctuationOverflowTolerance ?? 0));
  const softMaxSyllables = maxSyllables + punctOverflow;
  const paragraphs = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const outputLines: string[] = [];

  for (const para of paragraphs) {
    const trimmedPara = para.trim();
    if (!trimmedPara) continue;

    if (
      parenBonus > 0 &&
      outputLines.length > 0 &&
      STANDALONE_PAREN_LINE_RE.test(trimmedPara)
    ) {
      const prevLine = outputLines[outputLines.length - 1] ?? '';
      const combinedSyls =
        countBurmeseSyllables(prevLine) + countBurmeseSyllables(trimmedPara);
      if (combinedSyls <= maxSyllables + parenBonus) {
        outputLines[outputLines.length - 1] = `${prevLine} ${trimmedPara}`;
        continue;
      }
    }

    const allUnits = segmentSyllableUnits(trimmedPara);
    if (allUnits.length === 0) continue;

    const sentenceChunks: SyllableUnit[][] = [];
    if (preferPunct) {
      let current: SyllableUnit[] = [];
      for (const u of allUnits) {
        if (current.length === 0 && u.isWhitespace) continue;
        current.push(u);
        if (u.isSentenceBreak) {
          sentenceChunks.push(current);
          current = [];
        }
      }
      if (current.length > 0) {
        sentenceChunks.push(current);
      }

      if (parenBonus > 0) {
        for (let k = sentenceChunks.length - 1; k >= 1; k--) {
          const curChunk = sentenceChunks[k];
          const prevChunk = sentenceChunks[k - 1];
          if (!curChunk || !prevChunk) continue;
          const nonWs = curChunk.filter((u) => !u.isWhitespace);
          if (nonWs.length === 1 && nonWs[0]?.isParenthesizedNote) {
            prevChunk.push(
              {
                text: ' ',
                syllables: 0,
                isWhitespace: true,
                isSentenceBreak: false,
                isClauseBreak: false,
              },
              ...nonWs,
            );
            sentenceChunks.splice(k, 1);
          }
        }
      }
    } else {
      sentenceChunks.push(allUnits);
    }

    for (const chunk of sentenceChunks) {
      let lastNonWsIdx = chunk.length - 1;
      while (lastNonWsIdx >= 0 && chunk[lastNonWsIdx]?.isWhitespace) {
        lastNonWsIdx--;
      }
      if (lastNonWsIdx < 0) continue;

      const lastUnit = chunk[lastNonWsIdx];
      const hasTrailingParen =
        parenBonus > 0 &&
        Boolean(lastUnit?.isParenthesizedNote) &&
        chunk
          .slice(0, lastNonWsIdx)
          .some((u) => !u.isWhitespace && u.syllables > 0);

      if (!hasTrailingParen) {
        const balanced = splitChunkByTiers(
          chunk,
          maxSyllables,
          softMaxSyllables,
          preferPunct,
        );
        outputLines.push(...balanced);
        continue;
      }

      const maxWithParen = maxSyllables + parenBonus;
      const totalChunkSyls = sumChunkSyllables(chunk, 0, lastNonWsIdx);
      const hasPunctBreakInPrefix =
        preferPunct &&
        punctOverflow === 0 &&
        chunk
          .slice(0, lastNonWsIdx)
          .some((u) => u.isClauseBreak || u.isSentenceBreak);
      if (!hasPunctBreakInPrefix && totalChunkSyls <= maxWithParen) {
        const combined = chunk
          .slice(0, lastNonWsIdx + 1)
          .map((u) => u.text)
          .join('')
          .trim();
        if (combined) outputLines.push(combined);
        continue;
      }

      const prefixLines = splitChunkByTiers(
        chunk.slice(0, lastNonWsIdx),
        maxSyllables,
        softMaxSyllables,
        preferPunct,
      );
      const parenText = lastUnit?.text.trim() ?? '';
      const parenSyls = lastUnit?.syllables ?? 0;

      if (prefixLines.length > 0 && parenText) {
        const lastPrefix = prefixLines[prefixLines.length - 1] ?? '';
        if (countBurmeseSyllables(lastPrefix) + parenSyls <= maxWithParen) {
          prefixLines[prefixLines.length - 1] = `${lastPrefix} ${parenText}`;
          outputLines.push(...prefixLines);
          continue;
        }
      }

      const balancedWithParen = splitUnitsBalanced(
        chunk,
        maxSyllables,
        preferPunct,
        maxWithParen,
      );
      outputLines.push(...balancedWithParen);
    }
  }

  return outputLines;
}

/**
 * Clean raw Burmese script (strip spreadsheet quote artifacts, SRT timestamps, blank lines,
 * auto-convert Zawgyi to Unicode NFC) and split into balanced lines without breaking syllables.
 */
export function cleanAndSplitBurmeseScript(
  rawText: string,
  maxSyllablesPerLine = 28,
  options: CleanBurmeseScriptOptions = {},
): ScriptCleanResult {
  const cleanBlankAndTimestamps = options.cleanBlankAndTimestamps ?? true;
  const fixZawgyi = options.fixZawgyi ?? true;
  const emojiMode = options.emojiMode ?? 'keep';
  const autoSplit = options.autoSplit ?? true;
  const preferPunctuationBreaks = options.preferPunctuationBreaks ?? true;
  const trailingParenTolerance = options.trailingParenTolerance ?? 6;
  const punctuationOverflowTolerance = options.punctuationOverflowTolerance ?? 0;

  const rawNormalized = String(rawText ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
  const originalLineCount = rawNormalized
    .split('\n')
    .filter((l) => l.trim().length > 0).length;

  let text = normalizeSpreadsheetCellQuotes(rawNormalized);

  if (cleanBlankAndTimestamps) {
    const rawLines = text.split('\n');
    const keptLines: string[] = [];
    for (let i = 0; i < rawLines.length; i++) {
      const trimmed = (rawLines[i] ?? '').trim();
      if (!trimmed || trimmed === '"') {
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
        if (SRT_ARROW_TIMESTAMP_LINE_RE.test(nextTrimmed)) {
          continue;
        }
      }
      keptLines.push(trimmed);
    }
    text = keptLines.join('\n');
  }

  let zawgyiConverted = false;
  if (fixZawgyi && isLikelyZawgyi(text)) {
    text = convertZawgyiToUnicode(text);
    zawgyiConverted = true;
  }
  text = text.normalize('NFC');

  if (emojiMode === 'strip') {
    text = text
      .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
      .replace(/[^\S\n]{2,}/g, ' ')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => (cleanBlankAndTimestamps ? l.length > 0 : true))
      .join('\n');
  }

  const lines = autoSplit
    ? splitBurmeseLinesSyllableSafe(text, {
        maxSyllables: Math.max(1, Math.floor(maxSyllablesPerLine)),
        preferPunctuationBreaks,
        trailingParenTolerance,
        punctuationOverflowTolerance,
      })
    : text
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0);

  return {
    cleanedText: lines.join('\n'),
    lines,
    zawgyiConverted,
    originalLineCount,
    outputLineCount: lines.length,
  };
}

/**
 * Find the single best balanced split point across SyllableUnits so the cue wraps onto exactly 2 balanced lines.
 */
function splitUnitsIntoTwoBalancedLines(
  rawUnits: ReadonlyArray<SyllableUnit>,
): string[] {
  let start = 0;
  let end = rawUnits.length - 1;
  while (start <= end && rawUnits[start]?.isWhitespace) start++;
  while (end >= start && rawUnits[end]?.isWhitespace) end--;
  if (start > end) return [];

  const units = rawUnits.slice(start, end + 1);
  const n = units.length;
  const prefSyl = new Array<number>(n + 1).fill(0);
  for (let i = 0; i < n; i++) {
    prefSyl[i + 1] = (prefSyl[i] ?? 0) + (units[i]?.syllables ?? 0);
  }
  const totalSyls = prefSyl[n] ?? 0;
  const target = totalSyls / 2;

  let bestCut = -1;
  let bestCost = Number.POSITIVE_INFINITY;

  for (let j = 0; j < n - 1; j++) {
    const endUnit = units[j];
    if (!isValidLineEndUnit(endUnit)) continue;

    let nextNonWs = j + 1;
    while (nextNonWs < n && units[nextNonWs]?.isWhitespace) {
      nextNonWs++;
    }
    if (nextNonWs >= n) continue;

    const leftSyls = prefSyl[j + 1] ?? 0;
    const rightSyls = totalSyls - leftSyls;
    if (leftSyls <= 0 || rightSyls <= 0) continue;

    let breakPen = 1200;
    const nextImmediate = units[j + 1];
    if (endUnit?.isSentenceBreak) {
      breakPen = 0;
    } else if (endUnit?.isClauseBreak) {
      breakPen = 2;
    } else if (nextImmediate?.isWhitespace) {
      breakPen = 20;
    } else {
      const endBare = (endUnit?.text ?? '').replace(BOUNDARY_STRIP_EDGE_RE, '');
      const nextBare = (units[nextNonWs]?.text ?? '').replace(BOUNDARY_STRIP_EDGE_RE, '');
      if (BURMESE_LEADING_BOUND_PREFIXES.has(endBare)) breakPen += 300;
      if (BURMESE_DANGLING_SUFFIX_UNITS.has(nextBare)) breakPen += 350;
    }
    if (isPureNumberBeforeClassifier(units, j)) {
      breakPen += 150;
    }

    const diff = leftSyls - target;
    const shortPen = leftSyls <= 2 || rightSyls <= 2 ? 20 : 0;
    const cost = 0.8 * diff * diff + breakPen + shortPen;

    if (cost < bestCost) {
      bestCost = cost;
      bestCut = j;
    }
  }

  if (bestCut === -1) {
    const full = units
      .map((u) => u.text)
      .join('')
      .trim();
    return full ? [full] : [];
  }

  const line1 = units
    .slice(0, bestCut + 1)
    .map((u) => u.text)
    .join('')
    .trim();
  const line2 = units
    .slice(bestCut + 1)
    .map((u) => u.text)
    .join('')
    .trim();

  return [line1, line2].filter((l) => l.length > 0);
}

/**
 * Wrap a single Burmese subtitle cue onto at most 2 balanced display lines without breaking syllables.
 */
export function wrapBurmeseLine(text: string, maxSyllablesPerLine = 8): string {
  const normalized = normalizeBurmeseText(text)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .join(' ')
    .trim();
  if (!normalized) return '';

  const maxSyls = Math.max(4, Math.floor(maxSyllablesPerLine));
  const totalSyls = countBurmeseSyllables(normalized);
  if (totalSyls <= maxSyls) {
    return normalized;
  }

  const units = segmentSyllableUnits(normalized);
  const balanced = splitUnitsBalanced(units, maxSyls, true, maxSyls);
  if (balanced.length > 0 && balanced.length <= 2) {
    return balanced.join('\n');
  }

  const twoLines = splitUnitsIntoTwoBalancedLines(units);
  return twoLines.length > 0 ? twoLines.join('\n') : normalized;
}

export const MYANMAR_LANGUAGE_PACK: LanguagePack = {
  id: 'my',
  displayName: '缅甸语 (Burmese)',
  nativeName: 'မြန်မာဘာသာ',
  defaultSyllablesPerSec: 4.8,
  defaultMaxSyllablesPerSegment: 40,

  normalizeText(raw: string): string {
    return normalizeBurmeseText(raw);
  },

  countUnits(text: string): number {
    return countBurmeseSyllables(text);
  },

  splitIntoUnits(text: string): string[] {
    return splitBurmeseSyllables(text);
  },

  cleanAndSplitScript(rawText: string, maxUnitsPerLine: number): ScriptCleanResult {
    return cleanAndSplitBurmeseScript(rawText, maxUnitsPerLine);
  },

  wrapLineForSrt(text: string, maxUnitsPerLine: number): string {
    return wrapBurmeseLine(text, maxUnitsPerLine);
  },

  prepareForAlignment(
    text: string,
    pronunciationDict: ReadonlyArray<PronunciationEntry>,
    ignoreParenthesizedNotes: boolean,
  ): string {
    return prepareDualTrackBurmeseText(
      text,
      pronunciationDict,
      ignoreParenthesizedNotes,
    ).alignText;
  },

  romanizeForMms(text: string): string[] {
    return romanizeBurmeseForMms(text);
  },
};
