import type { SubtitleCue } from './types.js';

const NATURAL_TOKEN_RE = /(\d+|\D+)/g;

export function naturalCompare(a: string, b: string): number {
  const aStr = String(a ?? '');
  const bStr = String(b ?? '');
  if (aStr === bStr) return 0;

  const aTokens = aStr.match(NATURAL_TOKEN_RE) ?? [];
  const bTokens = bStr.match(NATURAL_TOKEN_RE) ?? [];
  const len = Math.min(aTokens.length, bTokens.length);

  for (let i = 0; i < len; i++) {
    const ta = aTokens[i] ?? '';
    const tb = bTokens[i] ?? '';
    const aIsNum = /^\d+$/.test(ta);
    const bIsNum = /^\d+$/.test(tb);

    if (aIsNum && bIsNum) {
      const na = Number(ta);
      const nb = Number(tb);
      if (na !== nb) return na - nb;
      if (ta.length !== tb.length) return ta.length - tb.length;
      continue;
    }

    const cmp = ta.localeCompare(tb, undefined, { sensitivity: 'base' });
    if (cmp !== 0) return cmp;
    if (ta !== tb) return ta < tb ? -1 : 1;
  }

  return aTokens.length - bTokens.length;
}

export function sortByNaturalFilename(items: ReadonlyArray<string>): string[];
export function sortByNaturalFilename<T>(
  items: ReadonlyArray<T>,
  getName: (item: T) => string,
): T[];
export function sortByNaturalFilename<T>(
  items: ReadonlyArray<T>,
  getName?: (item: T) => string,
): T[] {
  const selector = getName ?? ((item: T) => String(item));
  return [...items].sort((a, b) => naturalCompare(selector(a), selector(b)));
}

export interface ClampResizeOptions {
  minDurationMs?: number;
  minGapMs?: number;
  maxDurationMs?: number;
  shiftLinked?: boolean;
}

export interface ClampMoveOptions {
  minGapMs?: number;
  maxDurationMs?: number;
}

export interface EnforceNonOverlapOptions {
  minGapMs?: number;
  minDurationMs?: number;
  maxDurationMs?: number;
}

function cloneCueWithTiming(
  cue: SubtitleCue,
  startMs: number,
  endMs: number,
): SubtitleCue {
  const safeStart = Math.max(0, Math.round(startMs));
  const safeEnd = Math.max(safeStart, Math.round(endMs));
  const nextCue: SubtitleCue = {
    ...cue,
    startMs: safeStart,
    endMs: safeEnd,
  };
  if (cue.qa) {
    const durationMs = Math.max(0, safeEnd - safeStart);
    nextCue.qa = {
      ...cue.qa,
      durationMs,
      syllablesPerSec:
        durationMs > 0
          ? Number(((cue.qa.syllableCount * 1000) / durationMs).toFixed(2))
          : 0,
    };
  }
  return nextCue;
}

function clamp(val: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(val, min), max);
}

export function clampCueResize(
  cues: ReadonlyArray<SubtitleCue>,
  index: number,
  edge: 'start' | 'end',
  targetMs: number,
  options: ClampResizeOptions = {},
): SubtitleCue[] {
  const result = cues.map((c) => ({ ...c }));
  const target = result[index];
  if (!target) return result;

  const minDurationMs = Math.max(1, Math.round(options.minDurationMs ?? 100));
  const minGapMs = Math.max(0, Math.round(options.minGapMs ?? 0));
  const maxDurationMs =
    options.maxDurationMs !== undefined && Number.isFinite(options.maxDurationMs)
      ? Math.max(minDurationMs, Math.round(options.maxDurationMs))
      : Number.POSITIVE_INFINITY;
  const shiftLinked = options.shiftLinked ?? false;

  if (edge === 'start') {
    const prev = index > 0 ? result[index - 1] : undefined;
    const maxStart = target.endMs - minDurationMs;
    if (shiftLinked && prev) {
      const minStart = prev.startMs + minDurationMs + minGapMs;
      const newStart = clamp(Math.round(targetMs), minStart, maxStart);
      const newPrevEnd = Math.max(prev.startMs + minDurationMs, newStart - minGapMs);
      result[index - 1] = cloneCueWithTiming(prev, prev.startMs, newPrevEnd);
      result[index] = cloneCueWithTiming(target, newStart, target.endMs);
    } else {
      const minStart = prev ? prev.endMs + minGapMs : 0;
      const newStart = clamp(Math.round(targetMs), minStart, maxStart);
      result[index] = cloneCueWithTiming(target, newStart, target.endMs);
    }
    return result;
  }

  const next = index < result.length - 1 ? result[index + 1] : undefined;
  const minEnd = target.startMs + minDurationMs;
  if (shiftLinked && next) {
    const maxEnd = Math.min(maxDurationMs, next.endMs - minDurationMs - minGapMs);
    const newEnd = clamp(Math.round(targetMs), minEnd, maxEnd);
    const newNextStart = Math.min(next.endMs - minDurationMs, newEnd + minGapMs);
    result[index] = cloneCueWithTiming(target, target.startMs, newEnd);
    result[index + 1] = cloneCueWithTiming(next, newNextStart, next.endMs);
  } else {
    const maxEnd = next
      ? Math.min(maxDurationMs, next.startMs - minGapMs)
      : maxDurationMs;
    const newEnd = clamp(Math.round(targetMs), minEnd, maxEnd);
    result[index] = cloneCueWithTiming(target, target.startMs, newEnd);
  }
  return result;
}

export function clampCueMove(
  cues: ReadonlyArray<SubtitleCue>,
  index: number,
  targetStartMs: number,
  options: ClampMoveOptions = {},
): SubtitleCue[] {
  const result = cues.map((c) => ({ ...c }));
  const target = result[index];
  if (!target) return result;

  const minGapMs = Math.max(0, Math.round(options.minGapMs ?? 0));
  const maxDurationMs =
    options.maxDurationMs !== undefined && Number.isFinite(options.maxDurationMs)
      ? Math.max(0, Math.round(options.maxDurationMs))
      : Number.POSITIVE_INFINITY;

  const duration = Math.max(0, target.endMs - target.startMs);
  const prev = index > 0 ? result[index - 1] : undefined;
  const next = index < result.length - 1 ? result[index + 1] : undefined;

  const minStart = prev ? prev.endMs + minGapMs : 0;
  const upperLimitEnd = next
    ? Math.min(maxDurationMs, next.startMs - minGapMs)
    : maxDurationMs;
  const maxStart = Number.isFinite(upperLimitEnd)
    ? upperLimitEnd - duration
    : Number.POSITIVE_INFINITY;

  if (maxStart < minStart) return result;

  const clampedStart = clamp(Math.round(targetStartMs), minStart, maxStart);
  result[index] = cloneCueWithTiming(target, clampedStart, clampedStart + duration);
  return result;
}

export function enforceNonOverlap(
  cues: ReadonlyArray<SubtitleCue>,
  options: EnforceNonOverlapOptions = {},
): SubtitleCue[] {
  if (cues.length === 0) return [];
  const minGapMs = Math.max(0, Math.round(options.minGapMs ?? 5));
  const minDurationMs = Math.max(1, Math.round(options.minDurationMs ?? 80));
  const maxDurationMs =
    options.maxDurationMs !== undefined && Number.isFinite(options.maxDurationMs)
      ? Math.max(minDurationMs, Math.round(options.maxDurationMs))
      : Number.POSITIVE_INFINITY;

  const sorted = cues
    .map((cue, originalOrder) => ({ cue, originalOrder }))
    .sort((a, b) =>
      a.cue.startMs !== b.cue.startMs
        ? a.cue.startMs - b.cue.startMs
        : a.originalOrder - b.originalOrder,
    );

  const out: SubtitleCue[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const entry = sorted[i];
    if (!entry) continue;
    const { cue } = entry;
    const prev = out[i - 1];
    const minStart = prev ? prev.endMs + minGapMs : 0;
    let startMs = Math.max(minStart, Math.round(cue.startMs));
    let endMs = Math.max(startMs + minDurationMs, Math.round(cue.endMs));

    if (Number.isFinite(maxDurationMs) && endMs > maxDurationMs) {
      endMs = maxDurationMs;
      if (endMs - startMs < minDurationMs) {
        startMs = Math.max(minStart, endMs - minDurationMs);
        endMs = Math.max(startMs, endMs);
      }
    }

    const updated = cloneCueWithTiming(cue, startMs, endMs);
    updated.index = i + 1;
    out.push(updated);
  }
  return out;
}
