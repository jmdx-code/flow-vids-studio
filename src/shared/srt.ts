export interface ParsedSrtCue {
  index: number;
  startMs: number;
  endMs: number;
  text: string;
}

export interface SrtSerializableCue {
  index?: number;
  startMs: number;
  endMs: number;
  text: string;
}

export interface SerializeSrtOptions {
  utf8Bom?: boolean;
  autoWrapLines?: boolean;
  maxLineSyllables?: number;
  /** Optional language-specific line wrapper supplied by LanguagePack */
  wrapLine?: (text: string, maxUnits: number) => string;
}

export function parseSrtTime(timeStr: string): number {
  const m = String(timeStr)
    .trim()
    .match(/^(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!m) {
    throw new Error(`Invalid SRT timestamp: "${timeStr}"`);
  }
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  const seconds = Number(m[3]);
  const millis = Number((m[4] ?? '0').padEnd(3, '0'));
  if (minutes > 59 || seconds > 59) {
    throw new Error(`Out-of-range SRT timestamp: "${timeStr}"`);
  }
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;
}

export function formatSrtTime(ms: number): string {
  const safeMs = Number.isFinite(ms) ? ms : 0;
  const clamped = Math.max(0, Math.round(safeMs));
  const hours = Math.floor(clamped / 3_600_000);
  const remAfterHours = clamped % 3_600_000;
  const minutes = Math.floor(remAfterHours / 60_000);
  const remAfterMinutes = remAfterHours % 60_000;
  const seconds = Math.floor(remAfterMinutes / 1000);
  const millis = remAfterMinutes % 1000;
  return (
    String(hours).padStart(2, '0') +
    ':' +
    String(minutes).padStart(2, '0') +
    ':' +
    String(seconds).padStart(2, '0') +
    ',' +
    String(millis).padStart(3, '0')
  );
}

export function parseSrt(rawText: string): ParsedSrtCue[] {
  const text = String(rawText ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
  const blocks = text.split(/\n{2,}/);
  const cues: ParsedSrtCue[] = [];

  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const lines = trimmed.split('\n');
    if (lines.length < 2) continue;

    let timeLineIdx = 0;
    let index = cues.length + 1;
    const firstLine = lines[0]?.trim() ?? '';
    if (/^\d+$/.test(firstLine)) {
      index = Number(firstLine);
      timeLineIdx = 1;
    }

    const timeLine = lines[timeLineIdx];
    if (!timeLine || !timeLine.includes('-->')) continue;

    const arrowIdx = timeLine.indexOf('-->');
    const startRaw = timeLine.slice(0, arrowIdx).trim();
    const afterArrow = timeLine.slice(arrowIdx + 3).trim();
    const endRaw = afterArrow.split(/\s+/)[0] ?? '';
    if (!startRaw || !endRaw) continue;

    const startMs = parseSrtTime(startRaw);
    const endMs = parseSrtTime(endRaw);
    const cueText = lines
      .slice(timeLineIdx + 1)
      .join('\n')
      .trim();
    cues.push({ index, startMs, endMs, text: cueText });
  }
  return cues;
}

export function serializeSrt(
  cues: ReadonlyArray<SrtSerializableCue>,
  options?: SerializeSrtOptions,
): string {
  const bom = options?.utf8Bom ? '\uFEFF' : '';
  if (cues.length === 0) return bom;
  const autoWrapLines = Boolean(options?.autoWrapLines);
  const maxLineSyllables = options?.maxLineSyllables ?? 8;
  const body =
    cues
      .map((cue, i) => {
        const idx = cue.index ?? i + 1;
        const start = formatSrtTime(cue.startMs);
        const end = formatSrtTime(Math.max(cue.startMs, cue.endMs));
        const cueText =
          autoWrapLines && options?.wrapLine
            ? options.wrapLine(cue.text, maxLineSyllables)
            : cue.text;
        return `${idx}\n${start} --> ${end}\n${cueText}`;
      })
      .join('\n\n') + '\n';
  return bom + body;
}
