import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

interface RegisteredAudio {
  readonly rawPath: string;
  readonly previewWavPath: string | null;
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
};

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

function hashAudioPath(audioPath: string): string {
  return crypto.createHash('sha256').update(path.resolve(audioPath)).digest('hex').slice(0, 24);
}

interface ByteRange {
  readonly start: number;
  readonly end: number;
}

function parseRangeHeader(headerValue: string, fileSize: number): ByteRange | 'invalid' {
  const trimmed = headerValue.trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) return 'invalid';

  const startStr = match[1] ?? '';
  const endStr = match[2] ?? '';
  if (startStr === '' && endStr === '') return 'invalid';
  if (fileSize <= 0) return 'invalid';

  if (startStr === '') {
    const suffixLen = Number(endStr);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) return 'invalid';
    const start = Math.max(0, fileSize - suffixLen);
    return { start, end: fileSize - 1 };
  }

  const start = Number(startStr);
  if (!Number.isInteger(start) || start < 0 || start >= fileSize) {
    return 'invalid';
  }

  if (endStr === '') {
    return { start, end: fileSize - 1 };
  }

  const end = Number(endStr);
  if (!Number.isInteger(end) || end < start) {
    return 'invalid';
  }

  return { start, end: Math.min(end, fileSize - 1) };
}

/**
 * Loopback-only (`127.0.0.1`, ephemeral port 0) HTTP server with per-session
 * token auth, strict `Host` validation (DNS-rebinding mitigation), byte-exact
 * HTTP 206 Range streaming, and `closeAllConnections()` teardown so Electron
 * never hangs on quit.
 */
export class AudioStreamServer {
  private readonly sessionToken = crypto.randomBytes(24).toString('hex');
  private readonly registry = new Map<string, RegisteredAudio>();
  private server: http.Server | null = null;
  private port: number | null = null;
  private startPromise: Promise<number> | null = null;

  public async ensureStarted(): Promise<number> {
    if (this.port !== null && this.server) {
      return this.port;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = new Promise<number>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void this.handleRequest(req, res);
      });

      srv.once('error', (err) => {
        this.startPromise = null;
        reject(err);
      });

      srv.listen(0, '127.0.0.1', () => {
        const address = srv.address();
        if (!address || typeof address === 'string') {
          this.startPromise = null;
          srv.close();
          reject(new Error('Failed to bind ephemeral loopback audio HTTP port'));
          return;
        }
        this.server = srv;
        this.port = address.port;
        this.startPromise = null;
        resolve(address.port);
      });
    });

    return this.startPromise;
  }

  public getPort(): number | null {
    return this.port;
  }

  public registerAudio(audioPath: string, previewWavPath?: string | null): string {
    const resolvedRaw = path.resolve(audioPath);
    const id = hashAudioPath(resolvedRaw);
    const existing = this.registry.get(id);
    const nextPreview =
      previewWavPath !== undefined
        ? previewWavPath
          ? path.resolve(previewWavPath)
          : null
        : (existing?.previewWavPath ?? null);

    this.registry.set(id, {
      rawPath: resolvedRaw,
      previewWavPath: nextPreview,
    });
    return id;
  }

  public unregisterAudio(audioPath: string): void {
    const id = hashAudioPath(path.resolve(audioPath));
    this.registry.delete(id);
  }

  public async getPlayUrl(audioPath: string, previewWavPath?: string | null): Promise<string> {
    const port = await this.ensureStarted();
    const id = this.registerAudio(audioPath, previewWavPath);
    return `http://127.0.0.1:${port}/audio?id=${encodeURIComponent(id)}&token=${encodeURIComponent(this.sessionToken)}`;
  }

  public async close(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.port = null;
    this.startPromise = null;
    this.registry.clear();
    if (!srv) return;

    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1000);
      timer.unref?.();
      srv.close(() => {
        clearTimeout(timer);
        resolve();
      });
      srv.closeAllConnections?.();
    });
  }

  private async resolveTargetFile(entry: RegisteredAudio): Promise<string | null> {
    if (entry.previewWavPath) {
      try {
        const info = await fsp.stat(entry.previewWavPath);
        if (info.isFile() && info.size > 44) {
          return entry.previewWavPath;
        }
      } catch {
        // Fall through to raw path if preview WAV is unavailable.
      }
    }

    try {
      const info = await fsp.stat(entry.rawPath);
      if (info.isFile()) {
        return entry.rawPath;
      }
    } catch {
      return null;
    }
    return null;
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      res.end();
      return;
    }

    // Strict Host header validation prevents DNS rebinding attacks.
    const hostHeader = (req.headers.host ?? '').toLowerCase();
    const expectedHost = this.port !== null ? `127.0.0.1:${this.port}` : null;
    if (!expectedHost || hostHeader !== expectedHost) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }

    if (url.pathname !== '/audio') {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }

    const token = url.searchParams.get('token') ?? '';
    const tokenBuf = Buffer.from(token);
    const expectedBuf = Buffer.from(this.sessionToken);
    if (
      tokenBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(tokenBuf, expectedBuf)
    ) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    const id = url.searchParams.get('id') ?? '';
    const entry = this.registry.get(id);
    if (!entry) {
      res.writeHead(404);
      res.end('Unknown audio ID');
      return;
    }

    const filePath = await this.resolveTargetFile(entry);
    if (!filePath) {
      res.writeHead(404);
      res.end('Audio file not found');
      return;
    }

    let info: fs.Stats;
    try {
      info = await fsp.stat(filePath);
    } catch {
      res.writeHead(404);
      res.end('Audio file unavailable');
      return;
    }

    const fileSize = info.size;
    const contentType = getMimeType(filePath);
    const rangeHeader = req.headers.range;

    if (typeof rangeHeader === 'string' && rangeHeader.trim().length > 0) {
      const parsed = parseRangeHeader(rangeHeader, fileSize);
      if (parsed === 'invalid') {
        res.writeHead(416, {
          'Content-Range': `bytes */${fileSize}`,
          'Accept-Ranges': 'bytes',
        });
        res.end();
        return;
      }

      const chunkSize = parsed.end - parsed.start + 1;
      res.writeHead(206, {
        'Content-Type': contentType,
        'Content-Length': String(chunkSize),
        'Content-Range': `bytes ${parsed.start}-${parsed.end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });

      if (method === 'HEAD') {
        res.end();
        return;
      }

      this.pipeFileSlice(filePath, parsed.start, parsed.end, res);
      return;
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': String(fileSize),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });

    if (method === 'HEAD') {
      res.end();
      return;
    }

    if (fileSize === 0) {
      res.end();
      return;
    }

    this.pipeFileSlice(filePath, 0, fileSize - 1, res);
  }

  private pipeFileSlice(
    filePath: string,
    start: number,
    end: number,
    res: http.ServerResponse,
  ): void {
    const stream = fs.createReadStream(filePath, { start, end });
    res.once('close', () => {
      stream.destroy();
    });
    stream.once('error', () => {
      if (!res.headersSent) {
        res.writeHead(500);
      }
      res.end();
    });
    stream.pipe(res);
  }
}
