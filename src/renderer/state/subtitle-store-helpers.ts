import type { LanguagePack } from '../../domain/language-packs/types';
import {
  parseGoogleSheetsClipboard,
  type ClipboardInput,
} from '../../shared/clipboard-parser';
import type {
  CueQaFlag,
  SubtitleBatchRow,
  SubtitleCue,
} from '../../shared/types';

export const DEFAULT_ROW_HEIGHT = 156;
export const MIN_ROW_HEIGHT = 84;
export const MAX_ROW_HEIGHT = 280;

const SUPPORTED_MEDIA_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.mkv',
  '.webm',
  '.avi',
  '.wav',
  '.mp3',
  '.m4a',
  '.aac',
  '.flac',
  '.ogg',
  '.opus',
]);

export function isSupportedMediaFilename(fileName: string): boolean {
  const idx = fileName.lastIndexOf('.');
  if (idx < 0) return false;
  return SUPPORTED_MEDIA_EXTENSIONS.has(fileName.slice(idx).toLowerCase());
}

export function extractBaseFilename(filePath: string): string {
  const parts = filePath.split(/[/\\]/);
  return parts[parts.length - 1] ?? filePath;
}

export function deriveSrtFilename(
  audioName: string,
  outputPath?: string | null,
): string {
  if (outputPath && outputPath.trim()) {
    return extractBaseFilename(outputPath.trim());
  }
  const cleanName = audioName.trim() || 'subtitle';
  const dotIdx = cleanName.lastIndexOf('.');
  const stem = dotIdx > 0 ? cleanName.slice(0, dotIdx) : cleanName;
  return `${stem}.srt`;
}

export function formatDurationClock(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) {
    return '--:--.---';
  }
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3_600_000);
  const remAfterHours = safe % 3_600_000;
  const minutes = Math.floor(remAfterHours / 60_000);
  const remAfterMinutes = remAfterHours % 60_000;
  const seconds = Math.floor(remAfterMinutes / 1000);
  const millis = remAfterMinutes % 1000;

  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

export function formatShortSeconds(ms: number): string {
  if (!Number.isFinite(ms)) return '0.000s';
  return `${(Math.max(0, ms) / 1000).toFixed(3)}s`;
}

export function qaFlagLabel(flag: CueQaFlag): string {
  switch (flag) {
    case 'too_fast':
      return '语速过快';
    case 'too_slow':
      return '语速偏慢';
    case 'too_short':
      return '时长过短';
    case 'too_long':
      return '时长过长';
    case 'overlap':
      return '时间轴重叠';
    case 'low_confidence':
      return '低置信度';
    case 'empty_align':
      return '对齐词为空';
    case 'unaligned':
      return '未匹配到音素';
    default:
      return flag;
  }
}

export function stageLabel(stage?: string): string {
  switch (stage) {
    case 'queued':
      return '排队等待中';
    case 'decoding':
      return '解码 16kHz 单声道音频';
    case 'vad':
      return 'Silero VAD 语音段检测';
    case 'mms':
      return 'MMS-FA 离线声学对齐';
    case 'postprocess':
      return '边界精修与质检';
    case 'exporting':
      return '导出 SRT 文件';
    case 'done':
      return '已完成对齐';
    case 'cancelled':
      return '已取消';
    case 'error':
      return '对齐失败';
    default:
      return stage || '离线声学对齐运行中';
  }
}

export function countRowQaWarnings(cues: ReadonlyArray<SubtitleCue>): number {
  let count = 0;
  for (const cue of cues) {
    if (cue.qa && cue.qa.severity !== 'ok') {
      count++;
    }
  }
  return count;
}

/**
 * Find the subtitle cue actively spoken at `timeMs`.
 * Prefers half-open `[startMs, endMs)` so touching cues switch cleanly at the exact
 * boundary millisecond without flicker, falling back to inclusive `[startMs, endMs]`
 * for the final millisecond of a cue. Returns `null` inside silent gaps between cues.
 */
export function findActiveCueAtTimeMs(
  cues: ReadonlyArray<SubtitleCue>,
  timeMs: number,
): SubtitleCue | null {
  if (!Number.isFinite(timeMs) || cues.length === 0) return null;
  let inclusiveFallback: SubtitleCue | null = null;
  for (const cue of cues) {
    if (timeMs >= cue.startMs && timeMs < cue.endMs) {
      return cue;
    }
    if (
      inclusiveFallback === null &&
      timeMs >= cue.startMs &&
      timeMs <= cue.endMs
    ) {
      inclusiveFallback = cue;
    }
  }
  return inclusiveFallback;
}

export function splitScriptToLines(raw: string): string[] {
  return String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function isRowAlignable(
  row: SubtitleBatchRow,
  languagePack: LanguagePack,
): boolean {
  if (!row.audioPath) return false;
  if (row.scriptLines.length === 0 && !row.rawScript.trim()) return false;
  return languagePack.countUnits(row.rawScript || row.scriptLines.join('\n')) > 0;
}

export function createId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function deriveRowStatus(
  row: SubtitleBatchRow,
  languagePack: LanguagePack,
): SubtitleBatchRow['status'] {
  if (row.status === 'processing' || row.status === 'queued') {
    return row.status;
  }
  if (row.cues.length > 0 && row.status === 'done') {
    return 'done';
  }
  if (row.error) {
    return 'error';
  }
  if (isRowAlignable(row, languagePack)) {
    return 'ready';
  }
  return 'idle';
}

export function chooseScriptColumnIndex(matrix: string[][]): number {
  const firstRow = matrix[0];
  if (!firstRow || firstRow.length <= 1) return 0;

  let bestCol = 0;
  let bestScore = -1;
  for (let col = 0; col < firstRow.length; col++) {
    let score = 0;
    for (const row of matrix) {
      const cell = (row[col] ?? '').trim();
      if (!cell) continue;
      const myanmarMatches = cell.match(/[\u1000-\u109F]/g);
      if (myanmarMatches) {
        score += myanmarMatches.length * 3;
      } else if (
        !/^\d+$/.test(cell) &&
        !/\.(wav|mp3|mp4|mov|mkv|m4a|srt)$/i.test(cell) &&
        !/^https?:\/\//i.test(cell)
      ) {
        score += cell.length;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestCol = col;
    }
  }
  return bestCol;
}

/**
 * Parse clipboard content from Google Sheets (HTML table / TSV) OR Google Docs (multi-paragraph text).
 */
export function extractScriptsFromClipboard(input: ClipboardInput): string[] {
  const html = input.html?.trim() ?? '';
  const plain = input.plain ?? '';

  const isHtmlTable = /<table[\s>]/i.test(html);
  const isTsv = plain.includes('\t');

  if (isHtmlTable || isTsv) {
    const matrix = parseGoogleSheetsClipboard({ html, plain });
    if (matrix.length > 0) {
      const colIdx = chooseScriptColumnIndex(matrix);
      const cellScripts = matrix
        .map((r) => (r[colIdx] ?? '').trim())
        .filter((cell) => cell.length > 0);
      if (cellScripts.length > 0) {
        return cellScripts;
      }
    }
  }

  const normalizedPlain = plain
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!normalizedPlain) return [];

  const paragraphs = normalizedPlain
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  if (paragraphs.length > 1) {
    return paragraphs;
  }

  return [normalizedPlain];
}

export function computePersistFingerprint(rows: ReadonlyArray<SubtitleBatchRow>): string {
  const normalized = rows.map((row) => ({
    id: row.id,
    order: row.order,
    audioPath: row.audioPath,
    audioName: row.audioName,
    sourceProjectLabel: row.sourceProjectLabel ?? null,
    durationMs: row.durationMs,
    rawScript: row.rawScript,
    scriptLines: row.scriptLines,
    status:
      row.status === 'processing' || row.status === 'queued'
        ? 'ready'
        : row.status,
    locked: row.locked,
    error: row.error ?? null,
    outputPath: row.outputPath ?? null,
    subtitlePresetId: row.subtitlePresetId ?? null,
    languageId: row.languageId ?? null,
    cues: row.cues.map((c) => ({
      id: c.id,
      index: c.index,
      startMs: c.startMs,
      endMs: c.endMs,
      text: c.text,
      locked: Boolean(c.locked),
    })),
  }));
  return JSON.stringify(normalized);
}
