import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  computeExtensionIdFromManifestKey,
  readExtensionBuildInfo,
  writeExtensionBridgeConfig,
} from '../../src/infrastructure/bridge/extension-sync.js';
import { detectTtsLanguage, TtsSynthesizerError } from '../../src/infrastructure/media/tts-synthesizer.js';
import { formatConcatListLine } from '../../src/infrastructure/media/video-qc-concat.js';
import { StudioHttpApiServer } from '../../src/server/http-api.js';

describe('Security hardening invariants', () => {
  it('derives constant Chrome extension ID from pinned manifest.json key and writes bridge-config.json', async () => {
    const manifestPath = path.resolve(process.cwd(), 'extension', 'manifest.json');
    const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8')) as {
      key?: string;
      host_permissions?: string[];
    };
    expect(typeof manifest.key).toBe('string');
    expect(manifest.host_permissions).toContain('https://accounts.google.com/*');

    const derivedId = computeExtensionIdFromManifestKey(manifest.key);
    expect(derivedId).toMatch(/^[a-p]{32}$/);
    expect(derivedId).toBe('jemchbjkcamodoenlajiknaighfjhljj');

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fvs-ext-sec-'));
    try {
      await fsp.copyFile(manifestPath, path.join(tmpDir, 'manifest.json'));
      const info = await readExtensionBuildInfo(tmpDir);
      expect(info.extensionId).toBe(derivedId);

      const cfgPath = await writeExtensionBridgeConfig(tmpDir, {
        bridgeToken: 'a'.repeat(64),
        bridgePort: 18788,
      });
      const written = JSON.parse(await fsp.readFile(cfgPath, 'utf8')) as {
        bridgeToken: string;
        bridgePort: number;
      };
      expect(written.bridgeToken).toBe('a'.repeat(64));
      expect(written.bridgePort).toBe(18788);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects Origin: null and file:// in HTTP API CORS while allowing loopback http origins', async () => {
    const server = http.createServer();
    const api = new StudioHttpApiServer({
      server,
      port: 0,
      authToken: 'sec-cors-token',
      projectService: { getSettings: () => ({}) } as never,
      orchestrator: { getBatchStatus: () => ({ active: false }) } as never,
      subtitleStudioService: {} as never,
      componentManager: {} as never,
      eventHub: { closeAll: () => undefined } as never,
    });

    const addr = await api.start();
    try {
      const nullOriginRes = await fetch(`${addr.baseUrl}/api/settings`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${addr.authToken}`,
          Origin: 'null',
        },
      });
      expect(nullOriginRes.status).toBe(200);
      expect(nullOriginRes.headers.get('access-control-allow-origin')).toBeNull();

      const fileOriginRes = await fetch(`${addr.baseUrl}/api/settings`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${addr.authToken}`,
          Origin: 'file://',
        },
      });
      expect(fileOriginRes.status).toBe(200);
      expect(fileOriginRes.headers.get('access-control-allow-origin')).toBeNull();

      const loopbackRes = await fetch(`${addr.baseUrl}/api/settings`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${addr.authToken}`,
          Origin: addr.baseUrl,
        },
      });
      expect(loopbackRes.status).toBe(200);
      expect(loopbackRes.headers.get('access-control-allow-origin')).toBe(addr.baseUrl);
    } finally {
      await api.close();
    }
  });

  it('rejects malformed TTS lang values and control characters in FFmpeg concat lines', () => {
    expect(() => detectTtsLanguage('hello', 'en\r\nX-Injected: 1')).toThrow(TtsSynthesizerError);
    expect(() => detectTtsLanguage('hello', 'en;rm -rf')).toThrow(TtsSynthesizerError);
    expect(detectTtsLanguage('hello', 'zh-TW')).toBe('zh-TW');

    expect(() => formatConcatListLine('/tmp/a.mp4\nfile /etc/passwd')).toThrow();
    expect(() => formatConcatListLine('/tmp/a.mp4\0b')).toThrow();
  });
});
