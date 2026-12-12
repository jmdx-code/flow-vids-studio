import {
  convertZawgyiToUnicode,
  hasBurmeseScript,
  isLikelyZawgyi,
} from '../../domain/language-packs/myanmar.js';

export type TtsFetchFn = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface TtsSynthesizeOptions {
  text: string;
  lang?: string;
  speed?: number;
  signal?: AbortSignal;
}

export interface TtsSynthesizeResult {
  audioBuffer: Buffer;
  contentType: 'audio/mpeg';
  resolvedLang: string;
  chunkCount: number;
  cached: boolean;
}

export class TtsSynthesizerError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  public constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'TtsSynthesizerError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const MAX_CHUNK_CHARS = 180;
const MAX_CACHE_ENTRIES = 64;
const REQUEST_TIMEOUT_MS = 15_000;

const SAFE_TTS_LANG_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,2}$/;

export function detectTtsLanguage(text: string, requestedLang?: string): string {
  const req = typeof requestedLang === 'string' ? requestedLang.trim() : '';
  if (req && req.toLowerCase() !== 'auto') {
    if (!SAFE_TTS_LANG_RE.test(req)) {
      throw new TtsSynthesizerError(400, 'INVALID_TTS_LANG', '不支持的语言代码格式');
    }
    if (req.toLowerCase().startsWith('my')) return 'my';
    if (req.toLowerCase().startsWith('zh')) {
      return /tw|hk|hant/i.test(req) ? 'zh-TW' : 'zh-CN';
    }
    return req;
  }
  if (hasBurmeseScript(text)) return 'my';
  if (/[\u0E00-\u0E7F]/.test(text)) return 'th';
  if (/[\u3040-\u30FF]/.test(text)) return 'ja';
  if (/[\uAC00-\uD7AF\u1100-\u11FF]/.test(text)) return 'ko';
  if (/[\u4E00-\u9FFF]/.test(text)) return 'zh-CN';
  return 'en';
}

export function normalizeTextForTts(rawText: string, resolvedLang: string): string {
  let cleaned = String(rawText ?? '')
    .replace(/\uFEFF/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();

  if (resolvedLang === 'my' && isLikelyZawgyi(cleaned)) {
    cleaned = convertZawgyiToUnicode(cleaned);
  }
  return cleaned.normalize('NFC');
}

export function chunkTextForTts(text: string, maxChars = MAX_CHUNK_CHARS): string[] {
  const normalized = text.trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const chunks: string[] = [];
  let cursor = 0;

  while (cursor < normalized.length) {
    while (cursor < normalized.length && /\s/.test(normalized[cursor] ?? '')) {
      cursor += 1;
    }
    if (cursor >= normalized.length) break;

    const remaining = normalized.length - cursor;
    if (remaining <= maxChars) {
      chunks.push(normalized.slice(cursor).trim());
      break;
    }

    const windowEnd = cursor + maxChars;
    const slice = normalized.slice(cursor, windowEnd);

    // Prefer sentence/clause punctuation, then whitespace, then codepoint boundary
    let breakOffset = -1;
    for (let i = slice.length - 1; i >= Math.floor(maxChars * 0.35); i--) {
      const ch = slice[i] ?? '';
      if ('။၊.!?。！？,;:，、；：—–-'.includes(ch)) {
        breakOffset = i + 1;
        break;
      }
    }
    if (breakOffset === -1) {
      for (let i = slice.length - 1; i >= Math.floor(maxChars * 0.25); i--) {
        if (/\s/.test(slice[i] ?? '')) {
          breakOffset = i;
          break;
        }
      }
    }
    if (breakOffset <= 0) {
      breakOffset = slice.length;
      const lastCode = slice.charCodeAt(breakOffset - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff && breakOffset > 1) {
        breakOffset -= 1;
      }
    }

    const piece = normalized.slice(cursor, cursor + breakOffset).trim();
    if (piece) chunks.push(piece);
    cursor += breakOffset;
  }

  return chunks;
}

export function stripLeadingId3v2(mp3: Buffer): Buffer {
  if (
    mp3.length >= 10 &&
    mp3[0] === 0x49 &&
    mp3[1] === 0x44 &&
    mp3[2] === 0x33
  ) {
    const flags = mp3[5] ?? 0;
    const tagSize =
      ((mp3[6]! & 0x7f) << 21) |
      ((mp3[7]! & 0x7f) << 14) |
      ((mp3[8]! & 0x7f) << 7) |
      (mp3[9]! & 0x7f);
    const footerBytes = (flags & 0x10) !== 0 ? 10 : 0;
    const skip = 10 + tagSize + footerBytes;
    if (skip > 0 && skip < mp3.length) {
      return mp3.subarray(skip);
    }
  }
  return mp3;
}

export function concatenateMp3Chunks(chunks: ReadonlyArray<Buffer>): Buffer {
  if (chunks.length === 0) return Buffer.alloc(0);
  if (chunks.length === 1) return chunks[0]!;
  const normalized = chunks.map((chunk, idx) =>
    idx === 0 ? chunk : stripLeadingId3v2(chunk),
  );
  return Buffer.concat(normalized);
}

export class TtsSynthesizer {
  private readonly fetchFn: TtsFetchFn;
  private readonly cache = new Map<string, { buffer: Buffer; lang: string }>();

  public constructor(options?: { fetchFn?: TtsFetchFn }) {
    this.fetchFn = options?.fetchFn ?? ((url, init) => globalThis.fetch(url, init));
  }

  private getFromCache(key: string): { buffer: Buffer; lang: string } | null {
    const hit = this.cache.get(key);
    if (!hit) return null;
    this.cache.delete(key);
    this.cache.set(key, hit);
    return hit;
  }

  private putInCache(key: string, value: { buffer: Buffer; lang: string }): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, value);
  }

  private async fetchSingleChunk(
    chunkText: string,
    resolvedLang: string,
    speed: number,
    externalSignal?: AbortSignal,
  ): Promise<Buffer> {
    const url = new URL('https://translate.googleapis.com/translate_tts');
    url.searchParams.set('ie', 'UTF-8');
    url.searchParams.set('client', 'gtx');
    url.searchParams.set('tl', resolvedLang);
    url.searchParams.set('q', chunkText);
    url.searchParams.set('ttsspeed', String(speed));

    let lastError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (externalSignal?.aborted) {
        throw new TtsSynthesizerError(499, 'TTS_ABORTED', '语音合成请求已取消');
      }
      const timeoutCtrl = new AbortController();
      const timeoutId = setTimeout(() => timeoutCtrl.abort(), REQUEST_TIMEOUT_MS);
      const combinedSignal =
        externalSignal && typeof AbortSignal.any === 'function'
          ? AbortSignal.any([externalSignal, timeoutCtrl.signal])
          : timeoutCtrl.signal;

      try {
        const res = await this.fetchFn(url.toString(), {
          method: 'GET',
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
            Accept: 'audio/mpeg,audio/*;q=0.9,*/*;q=0.8',
          },
          signal: combinedSignal,
        });

        if (!res.ok) {
          throw new TtsSynthesizerError(
            res.status === 429 ? 429 : 502,
            res.status === 429 ? 'TTS_RATE_LIMITED' : 'TTS_UPSTREAM_HTTP_ERROR',
            res.status === 429
              ? '朗读服务请求过于频繁，请稍后再试'
              : `朗读服务响应异常 (HTTP ${res.status})`,
          );
        }

        const arrBuf = await res.arrayBuffer();
        const buf = Buffer.from(arrBuf);
        if (buf.length < 32) {
          throw new TtsSynthesizerError(
            502,
            'TTS_EMPTY_AUDIO',
            '朗读服务未返回有效音频数据',
          );
        }
        return buf;
      } catch (err: unknown) {
        lastError = err;
        if (err instanceof TtsSynthesizerError) {
          if (err.statusCode === 429 || err.statusCode === 499) throw err;
        }
        if (externalSignal?.aborted) {
          throw new TtsSynthesizerError(499, 'TTS_ABORTED', '语音合成请求已取消');
        }
        if (timeoutCtrl.signal.aborted) {
          lastError = new TtsSynthesizerError(
            504,
            'TTS_TIMEOUT',
            '朗读服务请求超时，请检查网络代理是否畅通',
          );
        }
      } finally {
        clearTimeout(timeoutId);
      }
    }

    if (lastError instanceof TtsSynthesizerError) throw lastError;
    const msg = lastError instanceof Error ? lastError.message : String(lastError);
    throw new TtsSynthesizerError(502, 'TTS_FETCH_FAILED', `在线朗读合成失败: ${msg}`);
  }

  public async synthesize(options: TtsSynthesizeOptions): Promise<TtsSynthesizeResult> {
    const raw = String(options.text ?? '').trim();
    if (!raw) {
      throw new TtsSynthesizerError(400, 'INVALID_TTS_TEXT', '朗读文本不能为空');
    }

    const resolvedLang = detectTtsLanguage(raw, options.lang);
    const normalized = normalizeTextForTts(raw, resolvedLang);
    if (!normalized) {
      throw new TtsSynthesizerError(400, 'INVALID_TTS_TEXT', '朗读文本不能为空');
    }

    const speed =
      typeof options.speed === 'number' && Number.isFinite(options.speed)
        ? Math.max(0.5, Math.min(1.5, Math.round(options.speed * 100) / 100))
        : 1;

    const cacheKey = `${resolvedLang}|${speed}|${normalized}`;
    const cachedHit = this.getFromCache(cacheKey);
    if (cachedHit) {
      return {
        audioBuffer: cachedHit.buffer,
        contentType: 'audio/mpeg',
        resolvedLang: cachedHit.lang,
        chunkCount: 1,
        cached: true,
      };
    }

    const chunks = chunkTextForTts(normalized, MAX_CHUNK_CHARS);
    const buffers: Buffer[] = [];
    for (const chunk of chunks) {
      buffers.push(await this.fetchSingleChunk(chunk, resolvedLang, speed, options.signal));
    }

    const merged = concatenateMp3Chunks(buffers);
    this.putInCache(cacheKey, { buffer: merged, lang: resolvedLang });

    return {
      audioBuffer: merged,
      contentType: 'audio/mpeg',
      resolvedLang,
      chunkCount: chunks.length,
      cached: false,
    };
  }
}
