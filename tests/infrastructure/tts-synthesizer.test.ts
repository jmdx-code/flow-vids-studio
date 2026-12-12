import http from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import {
  chunkTextForTts,
  concatenateMp3Chunks,
  detectTtsLanguage,
  normalizeTextForTts,
  stripLeadingId3v2,
  TtsSynthesizer,
} from '../../src/infrastructure/media/tts-synthesizer.js';
import { StudioHttpApiServer } from '../../src/server/http-api.js';

function makeFakeMp3WithId3(payloadByte: number, id3PayloadBytes = 8): Buffer {
  const id3Header = Buffer.alloc(10 + id3PayloadBytes);
  id3Header[0] = 0x49; // 'I'
  id3Header[1] = 0x44; // 'D'
  id3Header[2] = 0x33; // '3'
  id3Header[3] = 0x04;
  id3Header[4] = 0x00;
  id3Header[5] = 0x00;
  id3Header[6] = 0;
  id3Header[7] = 0;
  id3Header[8] = 0;
  id3Header[9] = id3PayloadBytes & 0x7f;
  const frames = Buffer.alloc(48, payloadByte);
  frames[0] = 0xff;
  frames[1] = 0xfb;
  return Buffer.concat([id3Header, frames]);
}

describe('TtsSynthesizer & /api/tts/speak', () => {
  it('auto-detects Burmese/Chinese/English, converts Zawgyi to Unicode, chunks long text, strips extra ID3v2 headers, and caches LRU hits', async () => {
    expect(detectTtsLanguage('မင်္ဂလာပါ ခင်ဗျာ။')).toBe('my');
    expect(detectTtsLanguage('你好世界')).toBe('zh-CN');
    expect(detectTtsLanguage('Hello world')).toBe('en');
    expect(detectTtsLanguage('Hello', 'my')).toBe('my');

    // Legacy Zawgyi converted to Unicode NFC
    const zg = '\u1031\u1014\u1031\u1000\u102C\u1004\u1039\u1038\u101C\u102C\u1038';
    expect(normalizeTextForTts(zg, 'my')).toBe('နေကောင်းလား');

    // Long text chunking (> 180 chars) breaks cleanly at punctuation/whitespace
    const sentenceA = 'မင်္ဂလာပါ ခင်ဗျာ။ '.repeat(8); // ~136 chars
    const sentenceB = 'ဒီနေ့တော့ ကျွန်တော်တို့ အထူးသတင်းတစ်ခု မျှဝေပေးချင်ပါတယ်။ '.repeat(3); // ~180+ chars
    const chunks = chunkTextForTts(`${sentenceA}${sentenceB}`, 180);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.every((c) => c.length <= 180)).toBe(true);

    // Strip leading ID3v2 only on chunks 1..N during concat
    const c0 = makeFakeMp3WithId3(0xaa, 12);
    const c1 = makeFakeMp3WithId3(0xbb, 12);
    const strippedC1 = stripLeadingId3v2(c1);
    expect(strippedC1.length).toBe(48);
    expect(strippedC1[0]).toBe(0xff);
    const merged = concatenateMp3Chunks([c0, c1]);
    expect(merged.length).toBe(c0.length + 48);

    const fetchCalls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      fetchCalls.push(url);
      const fakeMp3 = makeFakeMp3WithId3(fetchCalls.length === 1 ? 0xaa : 0xbb, 10);
      return new Response(new Uint8Array(fakeMp3), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      });
    });

    const synth = new TtsSynthesizer({ fetchFn: fetchMock });
    const first = await synth.synthesize({
      text: 'နေနိုင်မှာ မဟုတ်ပါဘူး- "ဟေ့ ဘာလို့လဲ"',
      lang: 'my',
    });
    expect(first.resolvedLang).toBe('my');
    expect(first.cached).toBe(false);
    expect(first.audioBuffer.length).toBeGreaterThan(32);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]).toContain('translate.googleapis.com/translate_tts');
    expect(fetchCalls[0]).toContain('tl=my');

    // Identical second request hits cache without calling fetchFn
    const second = await synth.synthesize({
      text: 'နေနိုင်မှာ မဟုတ်ပါဘူး- "ဟေ့ ဘာလို့လဲ"',
      lang: 'my',
    });
    expect(second.cached).toBe(true);
    expect(fetchCalls).toHaveLength(1);
  });

  it('serves authenticated POST /api/tts/speak over StudioHttpApiServer with audio/mpeg and validates bad input', async () => {
    const server = http.createServer();
    const fakeMp3 = makeFakeMp3WithId3(0xcc, 6);
    const api = new StudioHttpApiServer({
      server,
      port: 0,
      authToken: 'test-tts-token',
      projectService: {} as never,
      orchestrator: { getBatchStatus: () => ({ active: false }) } as never,
      subtitleStudioService: {} as never,
      componentManager: {} as never,
      eventHub: { closeAll: () => undefined } as never,
      ttsFetchFn: async () =>
        new Response(new Uint8Array(fakeMp3), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        }),
    });

    const addr = await api.start();
    try {
      const unauth = await fetch(`${addr.baseUrl}/api/tts/speak`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'မင်္ဂလာပါ' }),
      });
      expect(unauth.status).toBe(401);

      const emptyText = await fetch(`${addr.baseUrl}/api/tts/speak`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${addr.authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: '   ' }),
      });
      expect(emptyText.status).toBe(400);

      const okRes = await fetch(`${addr.baseUrl}/api/tts/speak`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${addr.authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: 'နေနိုင်မှာ မဟုတ်ပါဘူး', lang: 'auto' }),
      });
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get('content-type')).toBe('audio/mpeg');
      expect(okRes.headers.get('x-tts-resolved-lang')).toBe('my');
      const bytes = Buffer.from(await okRes.arrayBuffer());
      expect(bytes).toEqual(fakeMp3);
    } finally {
      await api.close();
    }
  });
});
