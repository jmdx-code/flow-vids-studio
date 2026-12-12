export interface ClipboardInput {
  html?: string;
  plain?: string;
}

export interface ParsedClipboardCell {
  text: string;
  links: string[];
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

const HTTP_URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;

function isSafeUnicodeCodePoint(cp: number): boolean {
  return (
    Number.isInteger(cp) &&
    cp > 0 &&
    cp <= 0x10ffff &&
    !(cp >= 0xd800 && cp <= 0xdfff)
  );
}

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const cp = Number.parseInt(entity.slice(2), 16);
      return isSafeUnicodeCodePoint(cp) ? String.fromCodePoint(cp) : full;
    }
    if (entity.startsWith('#')) {
      const cp = Number.parseInt(entity.slice(1), 10);
      return isSafeUnicodeCodePoint(cp) ? String.fromCodePoint(cp) : full;
    }
    return NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

function extractUrlsFromText(text: string): string[] {
  const matches = text.match(HTTP_URL_RE) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;!?]+$/, '');
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

function extractLinksFromHtmlCell(cellInnerHtml: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const hrefRe = /href\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  let m: RegExpExecArray | null;
  while ((m = hrefRe.exec(cellInnerHtml)) !== null) {
    const raw = decodeHtmlEntities((m[1] ?? m[2] ?? '').trim());
    if (/^https?:\/\//i.test(raw) && !seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

function cleanHtmlCellFragment(cellInnerHtml: string): string {
  let s = cellInnerHtml
    .replace(/\r\n?/g, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6])>/gi, '\n')
    .replace(/<(?:p|div|li|h[1-6])(?:\s[^>]*)?>/gi, '');

  // Strip inline tags (<span>, <b>, <font>, <a>) without inserting newlines, preserving Burmese combining marks.
  s = s.replace(/<[^>]+>/g, '');
  s = decodeHtmlEntities(s);
  s = s.replace(/^\n+|\n+$/g, '');
  return s
    .split('\n')
    .map((line) => line.replace(/^\s+|\s+$/g, ''))
    .join('\n')
    .trim();
}

function parseHtmlTableRich(html: string): ParsedClipboardCell[][] {
  const cleanedHtml = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '');

  if (!/<table[\s>]/i.test(cleanedHtml)) return [];

  const rows: ParsedClipboardCell[][] = [];
  const trRe = /<tr(?:\s[^>]*)?>([\s\S]*?)<\/tr>/gi;
  let trMatch: RegExpExecArray | null;

  while ((trMatch = trRe.exec(cleanedHtml)) !== null) {
    const rowBody = trMatch[1] ?? '';
    const cells: ParsedClipboardCell[] = [];
    const tdRe = /<t[dh](?:\s[^>]*)?>([\s\S]*?)<\/t[dh]>/gi;
    let tdMatch: RegExpExecArray | null;

    while ((tdMatch = tdRe.exec(rowBody)) !== null) {
      const cellHtml = tdMatch[1] ?? '';
      const text = normalizeSpreadsheetCellQuotes(cleanHtmlCellFragment(cellHtml));
      const htmlLinks = extractLinksFromHtmlCell(cellHtml);
      const textLinks = extractUrlsFromText(text);
      const links = Array.from(new Set([...htmlLinks, ...textLinks]));
      cells.push({ text, links });
    }
    if (cells.length > 0) rows.push(cells);
  }
  return rows;
}

export function parseDelimitedRfc4180(
  plainText: string,
  delimiter = '\t',
): string[][] {
  const input = String(plainText ?? '').replace(/^\uFEFF/, '');
  if (!input) return [];

  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;
  let fieldStarted = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === undefined) break;

    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          currentField += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else if (ch === '\r') {
        if (input[i + 1] === '\n') i++;
        currentField += '\n';
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      continue;
    }

    if (ch === delimiter) {
      currentRow.push(currentField);
      currentField = '';
      fieldStarted = false;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i++;
      currentRow.push(currentField);
      rows.push(currentRow);
      currentRow = [];
      currentField = '';
      fieldStarted = false;
      continue;
    }

    currentField += ch;
    fieldStarted = true;
  }

  if (fieldStarted || currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    rows.push(currentRow);
  }
  return rows;
}

function unwrapSingleRfc4180Envelope(text: string): string | null {
  if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) return null;
  let inner = '';
  for (let i = 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === undefined) break;
    if (ch === '"') {
      if (i === text.length - 1) return inner;
      if (text[i + 1] === '"') {
        inner += '"';
        i++;
        continue;
      }
      return null;
    }
    inner += ch;
  }
  return null;
}

export function normalizeSpreadsheetCellQuotes(rawText: string): string {
  let current = String(rawText ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');

  for (let pass = 0; pass < 4; pass++) {
    const trimmed = current.trim();
    const decoded = unwrapSingleRfc4180Envelope(trimmed);
    if (decoded === null) break;

    const sentencePunctMatches = decoded.match(/[။.!?]/g);
    const hasMultiSentence = (sentencePunctMatches?.length ?? 0) >= 2;
    const isOuterRepeated = /^"{2,}/.test(trimmed) && /"{2,}$/.test(trimmed);
    const shouldUnwrap =
      decoded.includes('\n') ||
      decoded.includes('""') ||
      hasMultiSentence ||
      isOuterRepeated;

    if (!shouldUnwrap) break;
    current = decoded.trim();
  }

  return current.replace(/"{2,}/g, '"');
}

export function parseGoogleSheetsClipboardRich(
  input: ClipboardInput,
): ParsedClipboardCell[][] {
  const html = input.html?.trim() ?? '';
  if (html) {
    const htmlRows = parseHtmlTableRich(html);
    if (htmlRows.length > 0) return htmlRows;
  }

  const plain = input.plain ?? '';
  if (!plain.trim()) return [];

  const delimiter = plain.includes('\t') ? '\t' : ',';
  return parseDelimitedRfc4180(plain, delimiter).map((row) =>
    row.map((cell) => {
      const text = normalizeSpreadsheetCellQuotes(cell);
      return { text, links: extractUrlsFromText(text) };
    }),
  );
}

export function parseGoogleSheetsClipboard(input: ClipboardInput): string[][] {
  return parseGoogleSheetsClipboardRich(input).map((row) => row.map((c) => c.text));
}

export function extractClipboardLines(
  input: ClipboardInput,
  columnIndex = 0,
): string[] {
  const rows = parseGoogleSheetsClipboard(input);
  const out: string[] = [];
  for (const row of rows) {
    const cell = row[columnIndex];
    if (cell === undefined) continue;
    const trimmed = cell.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}
