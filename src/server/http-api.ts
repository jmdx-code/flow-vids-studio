import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { StudioEventHub } from '../application/event-hub.js';
import type { PipelineOrchestrator } from '../application/pipeline-orchestrator.js';
import { ServiceHttpError, type ProjectService } from '../application/project-service.js';
import { isSafeLocalMediaPath, type SubtitleStudioService } from '../application/subtitle-studio-service.js';
import type { ComponentManager } from '../infrastructure/media/component-manager.js';
import { classifyImageSource } from '../infrastructure/media/image-fetcher.js';
import {
  TtsSynthesizer,
  TtsSynthesizerError,
  type TtsFetchFn,
} from '../infrastructure/media/tts-synthesizer.js';
import type {
  AddProjectAssetsRequest,
  AlignProjectSubtitlesRequest,
  ApplyCalibrationRequest,
  ApplyClusterFlowModelRequest,
  ApplySegmentPromptRequest,
  AutoTrimSilenceRequest,
  BatchStartRequest,
  BrowserAliasPatchRequest,
  BrowserFocusTabRequest,
  BrowserModelLockPatchRequest,
  BrowserServiceRecheckRequest,
  BrowserServiceToggleRequest,
  ConcatProjectRequest,
  CreateProjectRequest,
  DownloadComponentsRequest,
  ImportClipboardProjectsRequest,
  ReloadBrowserTabRequest,
  ReloadExtensionsRequest,
  RerunSegmentRequest,
  StartPipelineRequest,
  SynthesizeTtsRequest,
  UpdateProjectSubtitlesRequest,
} from '../shared/api-contract.js';
import { DEFAULT_BRIDGE_PORT, SSE_EVENTS } from '../shared/ipc-channels.js';
import type {
  ComponentCenterStatus,
  StudioSettingsPatch,
  SubtitleBatchRow,
  VideoProjectPatch,
  VideoSegmentPatch,
} from '../shared/types.js';

export interface StudioHttpApiServerOptions {
  /** Optional pre-created HTTP server shared with WsGateway (`/bridge`). */
  server?: http.Server;
  /** Desired loopback port (0 for ephemeral; defaults to STUDIO_BRIDGE_PORT or 18788). */
  port?: number;
  /** Whether to fall back to ephemeral port 0 if the requested port is busy (default true). */
  fallbackToEphemeralPort?: boolean;
  /** Per-session bearer/query token required for every `/api/*` request. */
  authToken?: string;
  projectService: ProjectService;
  orchestrator: PipelineOrchestrator;
  subtitleStudioService: SubtitleStudioService;
  componentManager: ComponentManager;
  eventHub: StudioEventHub;
  /** Optional directory picker callback if client calls import-models/import-ffmpeg without dirPath. */
  pickDirectory?: (title: string) => Promise<string | null>;
  /** Optional built renderer directory to serve Web workbench on loopback non-/api routes. */
  rendererDistDir?: string;
  /** Optional custom fetch function (e.g. Electron net.fetch) for outbound TTS synthesis. */
  ttsFetchFn?: TtsFetchFn;
  /** Optional zero-close extension sync & reload callback for live development/diagnostics. */
  syncExtensionFromDir?: (options?: {
    sourceDir?: string;
    forceReload?: boolean;
  }) => Promise<{
    extensionDir: string;
    sourceDir: string;
    version: string;
    buildHash: string;
    changedFiles: string[];
    reload: unknown;
  }>;
}

export interface StudioHttpApiAddress {
  host: '127.0.0.1';
  port: number;
  baseUrl: string;
  authToken: string;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const LOOPBACK_REMOTE_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const MAX_JSON_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB

const STATIC_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

function safeEqualToken(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isAllowedHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return false;
  const colonIdx = trimmed.indexOf(':');
  const hostOnly = colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
  return LOOPBACK_HOSTS.has(hostOnly);
}

function resolveAllowedCorsOrigin(originHeader: string | undefined): string | null {
  if (!originHeader || originHeader.trim().length === 0) return null;
  const trimmed = originHeader.trim();
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return parsed.origin;
    }
  } catch {
    return null;
  }
  return null;
}

function decodeSegment(raw: string | undefined): string {
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ServiceHttpError(400, 'INVALID_PATH_PARAM', 'Malformed URL path parameter');
  }
}

function writeJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody<T = unknown>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new ServiceHttpError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Request body exceeds limit of ${MAX_JSON_BODY_BYTES} bytes`,
      );
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) {
    return {} as T;
  }

  const rawText = Buffer.concat(chunks, totalBytes).toString('utf8').trim();
  if (!rawText) {
    return {} as T;
  }

  try {
    return JSON.parse(rawText) as T;
  } catch {
    throw new ServiceHttpError(400, 'INVALID_JSON', 'Request body is not valid JSON');
  }
}

function resolveRequestedPort(explicitPort?: number): number {
  if (
    typeof explicitPort === 'number' &&
    Number.isInteger(explicitPort) &&
    explicitPort >= 0 &&
    explicitPort <= 65535
  ) {
    return explicitPort;
  }
  const envRaw = process.env['STUDIO_BRIDGE_PORT']?.trim();
  if (envRaw) {
    const parsed = Number.parseInt(envRaw, 10);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
      return parsed;
    }
  }
  return DEFAULT_BRIDGE_PORT;
}

/**
 * Loopback-only (`127.0.0.1`) HTTP REST + SSE API server for Flow-Vids Studio.
 * Enforces strict loopback Host checks, restricted CORS, and per-session token auth on all `/api/*` routes.
 */
export class StudioHttpApiServer {
  private readonly server: http.Server;
  private readonly requestedPort: number;
  private readonly fallbackToEphemeralPort: boolean;
  public readonly authToken: string;

  private readonly projectService: ProjectService;
  private readonly orchestrator: PipelineOrchestrator;
  private readonly subtitleStudioService: SubtitleStudioService;
  private readonly componentManager: ComponentManager;
  private readonly eventHub: StudioEventHub;
  private readonly ttsSynthesizer: TtsSynthesizer;
  private readonly pickDirectory?: (title: string) => Promise<string | null>;
  private readonly rendererDistDir: string | null;
  private readonly syncExtensionFromDir?: StudioHttpApiServerOptions['syncExtensionFromDir'];

  private boundPort: number | null = null;
  private started = false;
  private closed = false;
  private activeComponentDownload: Promise<void> | null = null;

  private readonly boundOnRequest: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => void;

  public constructor(options: StudioHttpApiServerOptions) {
    this.server = options.server ?? http.createServer();
    this.requestedPort = resolveRequestedPort(options.port);
    this.fallbackToEphemeralPort = options.fallbackToEphemeralPort ?? true;
    this.authToken =
      typeof options.authToken === 'string' && options.authToken.trim().length > 0
        ? options.authToken.trim()
        : crypto.randomBytes(24).toString('hex');

    this.projectService = options.projectService;
    this.orchestrator = options.orchestrator;
    this.subtitleStudioService = options.subtitleStudioService;
    this.componentManager = options.componentManager;
    this.eventHub = options.eventHub;
    this.ttsSynthesizer = new TtsSynthesizer({ fetchFn: options.ttsFetchFn });
    this.pickDirectory = options.pickDirectory;
    this.rendererDistDir =
      typeof options.rendererDistDir === 'string' && options.rendererDistDir.trim().length > 0
        ? path.resolve(options.rendererDistDir)
        : null;
    this.syncExtensionFromDir = options.syncExtensionFromDir;

    this.boundOnRequest = (req, res) => {
      void this.handleRequest(req, res);
    };
    this.server.on('request', this.boundOnRequest);
  }

  public getHttpServer(): http.Server {
    return this.server;
  }

  public getAddress(): StudioHttpApiAddress | null {
    if (this.boundPort === null) return null;
    return {
      host: '127.0.0.1',
      port: this.boundPort,
      baseUrl: `http://127.0.0.1:${this.boundPort}`,
      authToken: this.authToken,
    };
  }

  private listenOnPort(port: number): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        this.server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.off('error', onError);
        const addr = this.server.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to determine bound HTTP server address'));
          return;
        }
        resolve(addr.port);
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(port, '127.0.0.1');
    });
  }

  public async start(): Promise<StudioHttpApiAddress> {
    if (this.closed) {
      throw new Error('Cannot start a closed StudioHttpApiServer');
    }
    if (this.started && this.boundPort !== null) {
      return this.getAddress()!;
    }

    let bound: number;
    try {
      bound = await this.listenOnPort(this.requestedPort);
    } catch (err: unknown) {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
      if (code === 'EADDRINUSE' && this.requestedPort !== 0 && this.fallbackToEphemeralPort) {
        bound = await this.listenOnPort(0);
      } else {
        throw err;
      }
    }

    this.boundPort = bound;
    this.started = true;
    return this.getAddress()!;
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    this.eventHub.closeAll();
    this.server.off('request', this.boundOnRequest);

    if (!this.started) {
      this.boundPort = null;
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(fallbackTimer);
        resolve();
      };
      const fallbackTimer = setTimeout(done, 1_000);
      fallbackTimer.unref?.();

      this.server.close(done);
      this.server.closeAllConnections?.();
    });

    this.started = false;
    this.boundPort = null;
  }

  private async getEnrichedComponentsStatus(): Promise<ComponentCenterStatus> {
    const status = await this.componentManager.getStatus();
    const providerInfo = this.subtitleStudioService.getLastExecutionProviderInfo();
    return {
      ...status,
      ...(providerInfo.activeExecutionProvider
        ? {
            activeExecutionProvider: providerInfo.activeExecutionProvider,
            executionFallbackReason: providerInfo.executionFallbackReason,
          }
        : {}),
    };
  }

  private isRequestAuthenticated(
    req: http.IncomingMessage,
    url: URL,
    allowQueryToken: boolean,
  ): boolean {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string') {
      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (match?.[1] && safeEqualToken(match[1].trim(), this.authToken)) {
        return true;
      }
    }
    if (allowQueryToken) {
      const queryToken = url.searchParams.get('token') ?? '';
      if (queryToken && safeEqualToken(queryToken, this.authToken)) {
        return true;
      }
    }
    return false;
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const remoteAddr = req.socket.remoteAddress;
    if (!remoteAddr || !LOOPBACK_REMOTE_ADDRS.has(remoteAddr)) {
      writeJson(res, 403, { error: 'Loopback access only', code: 'LOOPBACK_ONLY' });
      return;
    }

    if (!isAllowedHostHeader(req.headers.host)) {
      writeJson(res, 403, { error: 'Invalid Host header', code: 'INVALID_HOST' });
      return;
    }

    const corsOrigin = resolveAllowedCorsOrigin(req.headers.origin);
    const corsHeaders: Record<string, string> = {};
    if (corsOrigin) {
      corsHeaders['Access-Control-Allow-Origin'] = corsOrigin;
      corsHeaders['Vary'] = 'Origin';
      corsHeaders['Access-Control-Allow-Methods'] = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
      corsHeaders['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      writeJson(res, 400, { error: 'Malformed request URL', code: 'BAD_URL' }, corsHeaders);
      return;
    }

    const pathname = url.pathname;
    if (!pathname.startsWith('/api/')) {
      if ((method === 'GET' || method === 'HEAD') && pathname === '/favicon.ico') {
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }
      if (this.rendererDistDir && (method === 'GET' || method === 'HEAD')) {
        await this.serveStaticRenderer(pathname, method === 'HEAD', res, corsHeaders);
        return;
      }
      writeJson(res, 404, { error: 'Not Found', code: 'NOT_FOUND' }, corsHeaders);
      return;
    }

    const isEventsRoute = method === 'GET' && pathname === '/api/events';
    const isAssetReadRoute =
      method === 'GET' &&
      (/^\/api\/assets\/[^/]+\/[^/]+$/.test(pathname) ||
        /^\/api\/projects\/[^/]+\/segments\/[^/]+\/video$/.test(pathname) ||
        /^\/api\/projects\/[^/]+\/final-video$/.test(pathname) ||
        /^\/api\/subtitle-rows\/[^/]+\/audio$/.test(pathname));
    const allowQueryToken = isEventsRoute || isAssetReadRoute;

    if (!this.isRequestAuthenticated(req, url, allowQueryToken)) {
      writeJson(
        res,
        401,
        { error: 'Unauthorized', code: 'UNAUTHORIZED' },
        { ...corsHeaders, 'WWW-Authenticate': 'Bearer' },
      );
      return;
    }

    try {
      await this.dispatchApiRoute(method, pathname, req, res, corsHeaders);
    } catch (err: unknown) {
      if (err instanceof ServiceHttpError) {
        writeJson(
          res,
          err.statusCode,
          { error: err.message, code: err.code },
          corsHeaders,
        );
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      writeJson(res, 500, { error: message, code: 'INTERNAL_ERROR' }, corsHeaders);
    }
  }

  private async serveStaticRenderer(
    pathname: string,
    headOnly: boolean,
    res: http.ServerResponse,
    corsHeaders: Record<string, string>,
  ): Promise<void> {
    if (!this.rendererDistDir) {
      writeJson(res, 404, { error: 'Not Found', code: 'NOT_FOUND' }, corsHeaders);
      return;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      writeJson(res, 400, { error: 'Bad URL path', code: 'BAD_URL' }, corsHeaders);
      return;
    }

    if (decodedPath.includes('\0')) {
      writeJson(res, 403, { error: 'Forbidden', code: 'FORBIDDEN' }, corsHeaders);
      return;
    }

    const relPath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    const targetPath = path.resolve(this.rendererDistDir, relPath);
    if (
      targetPath !== this.rendererDistDir &&
      !targetPath.startsWith(this.rendererDistDir + path.sep)
    ) {
      writeJson(res, 403, { error: 'Forbidden', code: 'FORBIDDEN' }, corsHeaders);
      return;
    }

    let finalPath = targetPath;
    let data: Buffer | null = null;
    try {
      const st = await fsp.stat(finalPath);
      if (st.isDirectory()) {
        finalPath = path.join(this.rendererDistDir, 'index.html');
      }
      data = await fsp.readFile(finalPath);
    } catch {
      if (!path.extname(relPath)) {
        finalPath = path.join(this.rendererDistDir, 'index.html');
        data = await fsp.readFile(finalPath).catch(() => null);
      }
    }

    if (!data) {
      writeJson(res, 404, { error: 'Not Found', code: 'NOT_FOUND' }, corsHeaders);
      return;
    }

    const ext = path.extname(finalPath).toLowerCase();
    const contentType = STATIC_MIME_BY_EXT[ext] ?? 'application/octet-stream';
    res.writeHead(200, {
      ...corsHeaders,
      'Content-Type': contentType,
      'Content-Length': String(data.byteLength),
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    });
    if (headOnly) {
      res.end();
    } else {
      res.end(data);
    }
  }

  private async dispatchApiRoute(
    method: string,
    pathname: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    corsHeaders: Record<string, string>,
  ): Promise<void> {
    // 1. Snapshot & SSE Events
    if (method === 'GET' && pathname === '/api/snapshot') {
      const snapshot = await this.projectService.getSnapshot();
      writeJson(
        res,
        200,
        { ...snapshot, batch: this.orchestrator.getBatchStatus() },
        corsHeaders,
      );
      return;
    }

    if (method === 'GET' && pathname === '/api/events') {
      const snapshot = await this.projectService.getSnapshot();
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...corsHeaders,
      });
      this.eventHub.subscribe(res, {
        ...snapshot,
        batch: this.orchestrator.getBatchStatus(),
      });
      return;
    }

    // 2. Registered Project Media Assets (safe local thumbnail serving)
    const assetMatch = /^\/api\/assets\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && assetMatch) {
      const projectId = decodeSegment(assetMatch[1]);
      const assetId = decodeSegment(assetMatch[2]);
      await this.serveRegisteredAsset(projectId, assetId, res, corsHeaders);
      return;
    }

    // 3. Projects CRUD & Actions
    if (method === 'POST' && pathname === '/api/projects') {
      const body = await readJsonBody<CreateProjectRequest>(req);
      const created = await this.projectService.createProject(body);
      writeJson(res, 201, created, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/api/projects/import-clipboard') {
      const body = await readJsonBody<ImportClipboardProjectsRequest>(req);
      const imported = await this.projectService.importClipboardProjects(body);
      writeJson(res, 201, imported, corsHeaders);
      return;
    }

    const projectIdMatch = /^\/api\/projects\/([^/]+)$/.exec(pathname);
    if (projectIdMatch) {
      const projectId = decodeSegment(projectIdMatch[1]);
      if (method === 'PATCH') {
        const body = await readJsonBody<VideoProjectPatch>(req);
        const updated = await this.projectService.patchProject(projectId, body);
        writeJson(res, 200, updated, corsHeaders);
        return;
      }
      if (method === 'DELETE') {
        await this.projectService.deleteProject(projectId);
        this.orchestrator.clearProjectClipFingerprints(projectId);
        writeJson(res, 200, { ok: true, id: projectId }, corsHeaders);
        return;
      }
    }

    const projectAssetsLocalMatch = /^\/api\/projects\/([^/]+)\/assets\/local$/.exec(pathname);
    if (method === 'POST' && projectAssetsLocalMatch) {
      const projectId = decodeSegment(projectAssetsLocalMatch[1]);
      const body = await readJsonBody<AddProjectAssetsRequest>(req);
      if (!Array.isArray(body.sources) || body.sources.length === 0) {
        throw new ServiceHttpError(400, 'EMPTY_SOURCES', 'sources array is required');
      }
      for (const src of body.sources) {
        if (typeof src !== 'string' || classifyImageSource(src) !== 'local_file') {
          throw new ServiceHttpError(
            400,
            'LOCAL_FILE_REQUIRED',
            `Expected local file path, received: ${String(src)}`,
          );
        }
      }
      const result = await this.projectService.addProjectAssets(projectId, body.sources);
      writeJson(res, 200, result, corsHeaders);
      return;
    }

    const projectAssetsUrlMatch = /^\/api\/projects\/([^/]+)\/assets\/url$/.exec(pathname);
    if (method === 'POST' && projectAssetsUrlMatch) {
      const projectId = decodeSegment(projectAssetsUrlMatch[1]);
      const body = await readJsonBody<AddProjectAssetsRequest>(req);
      if (!Array.isArray(body.sources) || body.sources.length === 0) {
        throw new ServiceHttpError(400, 'EMPTY_SOURCES', 'sources array is required');
      }
      for (const src of body.sources) {
        if (typeof src !== 'string' || classifyImageSource(src) === 'local_file') {
          throw new ServiceHttpError(
            400,
            'REMOTE_URL_REQUIRED',
            `Expected HTTP/HTTPS image URL, received: ${String(src)}`,
          );
        }
      }
      const result = await this.projectService.addProjectAssets(projectId, body.sources);
      writeJson(res, 200, result, corsHeaders);
      return;
    }

    const projectAssetDeleteMatch = /^\/api\/projects\/([^/]+)\/assets\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && projectAssetDeleteMatch) {
      const projectId = decodeSegment(projectAssetDeleteMatch[1]);
      const assetId = decodeSegment(projectAssetDeleteMatch[2]);
      const updated = await this.projectService.removeProjectAsset(projectId, assetId);
      writeJson(res, 200, updated, corsHeaders);
      return;
    }

    const segmentVideoMatch =
      /^\/api\/projects\/([^/]+)\/segments\/([^/]+)\/video$/.exec(pathname);
    if (method === 'GET' && segmentVideoMatch) {
      const projectId = decodeSegment(segmentVideoMatch[1]);
      const segmentId = decodeSegment(segmentVideoMatch[2]);
      const project = this.projectService.getProject(projectId);
      if (!project) {
        throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
      }
      const seg = project.segments.find((s) => s.id === segmentId);
      if (!seg || !seg.videoPath) {
        throw new ServiceHttpError(404, 'CLIP_FILE_MISSING', 'Segment video not found');
      }
      await this.serveVideoWithRange(seg.videoPath, req, res, corsHeaders);
      return;
    }

    const segmentAudioAnalysisMatch =
      /^\/api\/projects\/([^/]+)\/segments\/([^/]+)\/audio-analysis$/.exec(pathname);
    if (method === 'GET' && segmentAudioAnalysisMatch) {
      const projectId = decodeSegment(segmentAudioAnalysisMatch[1]);
      const segmentId = decodeSegment(segmentAudioAnalysisMatch[2]);
      const analysis = await this.orchestrator.getSegmentAudioAnalysis(projectId, segmentId);
      writeJson(res, 200, analysis, corsHeaders);
      return;
    }

    const finalVideoMatch = /^\/api\/projects\/([^/]+)\/final-video$/.exec(pathname);
    if (method === 'GET' && finalVideoMatch) {
      const projectId = decodeSegment(finalVideoMatch[1]);
      const project = this.projectService.getProject(projectId);
      if (!project || !project.finalVideoPath) {
        throw new ServiceHttpError(404, 'FINAL_VIDEO_MISSING', 'Final concatenated video not found');
      }
      await this.serveVideoWithRange(project.finalVideoPath, req, res, corsHeaders);
      return;
    }

    const finalWaveformMatch = /^\/api\/projects\/([^/]+)\/final-waveform$/.exec(pathname);
    if (method === 'GET' && finalWaveformMatch) {
      const projectId = decodeSegment(finalWaveformMatch[1]);
      const waveform = await this.orchestrator.getProjectFinalWaveform(projectId);
      writeJson(res, 200, waveform, corsHeaders);
      return;
    }

    const projectSubtitlesMatch = /^\/api\/projects\/([^/]+)\/subtitles$/.exec(pathname);
    if (method === 'PATCH' && projectSubtitlesMatch) {
      const projectId = decodeSegment(projectSubtitlesMatch[1]);
      const body = await readJsonBody<UpdateProjectSubtitlesRequest>(req);
      const updated = await this.orchestrator.updateProjectSubtitles(projectId, body);
      writeJson(res, 200, updated, corsHeaders);
      return;
    }

    const segmentApplyPromptMatch =
      /^\/api\/projects\/([^/]+)\/segments\/([^/]+)\/apply-prompt$/.exec(pathname);
    if (method === 'POST' && segmentApplyPromptMatch) {
      const projectId = decodeSegment(segmentApplyPromptMatch[1]);
      const segmentId = decodeSegment(segmentApplyPromptMatch[2]);
      const body = await readJsonBody<ApplySegmentPromptRequest>(req);
      const result = await this.projectService.applyCustomPromptToSegments(
        projectId,
        segmentId,
        body,
      );
      writeJson(res, 200, result, corsHeaders);
      return;
    }

    const segmentRerunMatch =
      /^\/api\/projects\/([^/]+)\/segments\/([^/]+)\/rerun$/.exec(pathname);
    if (method === 'POST' && segmentRerunMatch) {
      const projectId = decodeSegment(segmentRerunMatch[1]);
      const segmentId = decodeSegment(segmentRerunMatch[2]);
      const body = await readJsonBody<RerunSegmentRequest>(req).catch(() => ({}));
      const result = await this.orchestrator.rerunSegment(projectId, segmentId, body);
      writeJson(res, 200, result, corsHeaders);
      return;
    }

    const segmentApproveMatch =
      /^\/api\/projects\/([^/]+)\/segments\/([^/]+)\/approve$/.exec(pathname);
    if (method === 'POST' && segmentApproveMatch) {
      const projectId = decodeSegment(segmentApproveMatch[1]);
      const segmentId = decodeSegment(segmentApproveMatch[2]);
      const updated = await this.orchestrator.approveSegment(projectId, segmentId);
      writeJson(res, 200, updated, corsHeaders);
      return;
    }

    const segmentPatchMatch = /^\/api\/projects\/([^/]+)\/segments\/([^/]+)$/.exec(pathname);
    if (method === 'PATCH' && segmentPatchMatch) {
      const projectId = decodeSegment(segmentPatchMatch[1]);
      const segmentId = decodeSegment(segmentPatchMatch[2]);
      const body = await readJsonBody<VideoSegmentPatch>(req);
      const updated = await this.projectService.patchSegment(projectId, segmentId, body);
      writeJson(res, 200, updated, corsHeaders);
      return;
    }

    const projectActionMatch =
      /^\/api\/projects\/([^/]+)\/(retry-failed|concat|auto-trim-silence|align-subtitles|export-srt|handoff-subtitle|claim-browser-clips)$/.exec(
        pathname,
      );
    if (method === 'POST' && projectActionMatch) {
      const projectId = decodeSegment(projectActionMatch[1]);
      const action = projectActionMatch[2];
      if (action === 'claim-browser-clips') {
        const claimed = await this.orchestrator.claimBrowserClipsForProject(projectId);
        writeJson(res, 200, claimed, corsHeaders);
        return;
      }
      if (action === 'retry-failed') {
        const body = await readJsonBody<{ startImmediately?: boolean }>(req).catch(
          (): { startImmediately?: boolean } => ({}),
        );
        const updated = await this.orchestrator.retryFailedSegments(projectId, {
          startImmediately: body?.startImmediately !== false,
        });
        writeJson(res, 200, updated, corsHeaders);
        return;
      }
      if (action === 'concat') {
        const body = await readJsonBody<ConcatProjectRequest>(req).catch(
          (): ConcatProjectRequest => ({}),
        );
        const updated = await this.orchestrator.concatProject(projectId, {
          allowPartial: Boolean(body?.allowPartial),
        });
        writeJson(res, 200, updated, corsHeaders);
        return;
      }
      if (action === 'auto-trim-silence') {
        const body = await readJsonBody<AutoTrimSilenceRequest>(req).catch(() => ({}));
        const result = await this.orchestrator.autoTrimProjectSilence(projectId, body);
        writeJson(res, 200, result, corsHeaders);
        return;
      }
      if (action === 'align-subtitles') {
        const body = await readJsonBody<AlignProjectSubtitlesRequest & { forceOverwrite?: boolean }>(
          req,
        ).catch((): AlignProjectSubtitlesRequest & { forceOverwrite?: boolean } => ({}));
        const updated = await this.orchestrator.alignProjectSubtitles(projectId, {
          presetId: typeof body?.presetId === 'string' ? body.presetId : undefined,
          forceOverwrite: Boolean(body?.forceOverwrite),
        });
        writeJson(res, 200, updated, corsHeaders);
        return;
      }
      if (action === 'export-srt') {
        const exported = await this.orchestrator.exportProjectSrt(projectId);
        writeJson(res, 200, exported, corsHeaders);
        return;
      }
      if (action === 'handoff-subtitle') {
        const project = this.projectService.getProject(projectId);
        if (!project) {
          throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
        }
        const handoff = await this.subtitleStudioService.handoffFromProject(project);
        writeJson(res, 200, handoff, corsHeaders);
        return;
      }
    }

    // 4. Pipeline Controls
    if (method === 'POST' && pathname === '/api/pipeline/start') {
      const body = await readJsonBody<StartPipelineRequest>(req);
      const status = await this.orchestrator.start(body?.projectIds);
      writeJson(res, 200, status, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/api/pipeline/stop') {
      const status = await this.orchestrator.stop();
      writeJson(res, 200, status, corsHeaders);
      return;
    }

    // 4.5 One-Click Batch Workflow Controls (R4)
    if (method === 'POST' && pathname === '/api/batch/start') {
      const body = await readJsonBody<BatchStartRequest>(req);
      const batch = await this.orchestrator.startBatchRun(body ?? {});
      const pipeline = this.orchestrator.getPipelineStatus();
      writeJson(res, 200, { pipeline, batch }, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/api/batch/stop') {
      const batch = await this.orchestrator.stopBatchRun();
      writeJson(res, 200, batch, corsHeaders);
      return;
    }

    if (method === 'GET' && pathname === '/api/batch/status') {
      writeJson(res, 200, this.orchestrator.getBatchStatus(), corsHeaders);
      return;
    }

    // 5. Browser Worker Pool & Browser Microservice Cluster
    if (method === 'GET' && pathname === '/api/browsers') {
      writeJson(res, 200, this.orchestrator.getBrowsers(), corsHeaders);
      return;
    }

    if (method === 'GET' && pathname === '/api/browser-services/state') {
      const snapshot = await this.orchestrator.getBrowserServicesSnapshot();
      writeJson(res, 200, snapshot, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/api/browser-services/toggle') {
      const body = await readJsonBody<BrowserServiceToggleRequest>(req);
      if (
        !body ||
        typeof body.clientId !== 'string' ||
        !body.clientId.trim() ||
        (body.serviceId !== 'flow' && body.serviceId !== 'vids') ||
        typeof body.enabled !== 'boolean'
      ) {
        throw new ServiceHttpError(
          400,
          'INVALID_SERVICE_TOGGLE_REQUEST',
          'clientId, serviceId (flow|vids), and boolean enabled are required',
        );
      }
      const worker = await this.orchestrator.toggleBrowserService(
        body.clientId.trim(),
        body.serviceId,
        body.enabled,
      );
      writeJson(res, 200, worker, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/api/browser-services/recheck') {
      const body = await readJsonBody<BrowserServiceRecheckRequest>(req);
      if (
        !body ||
        typeof body.clientId !== 'string' ||
        !body.clientId.trim() ||
        (body.serviceId !== 'flow' && body.serviceId !== 'vids')
      ) {
        throw new ServiceHttpError(
          400,
          'INVALID_SERVICE_RECHECK_REQUEST',
          'clientId and serviceId (flow|vids) are required',
        );
      }
      const worker = await this.orchestrator.recheckBrowserService(
        body.clientId.trim(),
        body.serviceId,
      );
      writeJson(res, 200, worker, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/api/browser-services/apply-flow-model') {
      const body = await readJsonBody<ApplyClusterFlowModelRequest>(req);
      if (!body || typeof body.flowPrimaryModelId !== 'string') {
        throw new ServiceHttpError(
          400,
          'INVALID_FLOW_MODEL_REQUEST',
          'flowPrimaryModelId is required',
        );
      }
      const result = await this.orchestrator.applyClusterFlowModel(body);
      writeJson(res, 200, result, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/api/browser-services/focus-tab') {
      const body = await readJsonBody<BrowserFocusTabRequest>(req);
      if (
        !body ||
        typeof body.clientId !== 'string' ||
        !body.clientId.trim() ||
        typeof body.tabId !== 'number' ||
        !Number.isInteger(body.tabId)
      ) {
        throw new ServiceHttpError(
          400,
          'INVALID_FOCUS_TAB_REQUEST',
          'clientId and integer tabId are required',
        );
      }
      await this.orchestrator.focusBrowserTab(body.clientId.trim(), body.tabId);
      writeJson(res, 200, { ok: true }, corsHeaders);
      return;
    }

    const browserAliasMatch = /^\/api\/browsers\/([^/]+)\/alias$/.exec(pathname);
    if (method === 'PATCH' && browserAliasMatch) {
      const clientId = decodeSegment(browserAliasMatch[1]);
      const body = await readJsonBody<BrowserAliasPatchRequest>(req);
      if (!body || typeof body.alias !== 'string') {
        throw new ServiceHttpError(400, 'INVALID_ALIAS_REQUEST', 'alias string is required');
      }
      const worker = await this.orchestrator.setBrowserAlias(clientId, body.alias);
      writeJson(res, 200, worker, corsHeaders);
      return;
    }

    const browserModelLockMatch = /^\/api\/browsers\/([^/]+)\/model-lock$/.exec(pathname);
    if (method === 'PATCH' && browserModelLockMatch) {
      const clientId = decodeSegment(browserModelLockMatch[1]);
      const body = await readJsonBody<BrowserModelLockPatchRequest>(req);
      if (
        !body ||
        (body.modelId !== null && typeof body.modelId !== 'string')
      ) {
        throw new ServiceHttpError(
          400,
          'INVALID_MODEL_LOCK_REQUEST',
          'modelId must be a Flow model id string or null',
        );
      }
      const worker = await this.orchestrator.setBrowserModelLock(clientId, body.modelId, {
        applyNow: body.applyNow,
      });
      writeJson(res, 200, worker, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/api/browsers/reload-extensions') {
      const body = await readJsonBody<ReloadExtensionsRequest>(req).catch(() => null);
      const clientIds = Array.isArray(body?.clientIds)
        ? body.clientIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        : undefined;
      const result = await this.orchestrator.reloadBrowserExtensions(clientIds);
      writeJson(res, 200, result, corsHeaders);
      return;
    }

    const browserActionMatch =
      /^\/api\/browsers\/([^/]+)\/(refresh-credits|clear-cooldown|cleanup-tabs|reload-tab)$/.exec(
        pathname,
      );
    if (method === 'POST' && browserActionMatch) {
      const clientId = decodeSegment(browserActionMatch[1]);
      const action = browserActionMatch[2];
      if (action === 'reload-tab') {
        const body = await readJsonBody<ReloadBrowserTabRequest>(req).catch(
          (): ReloadBrowserTabRequest => ({}),
        );
        const reloaded = await this.orchestrator.reloadBrowserTab(clientId, body ?? {});
        writeJson(res, 200, reloaded, corsHeaders);
        return;
      }
      if (action === 'refresh-credits') {
        const worker = await this.orchestrator.refreshBrowserCredits(clientId);
        writeJson(res, 200, worker, corsHeaders);
        return;
      }
      if (action === 'clear-cooldown') {
        const worker = await this.orchestrator.clearBrowserCooldown(clientId);
        writeJson(res, 200, worker, corsHeaders);
        return;
      }
      if (action === 'cleanup-tabs') {
        const cleanup = await this.orchestrator.cleanupBrowserTabs(clientId);
        writeJson(res, 200, cleanup, corsHeaders);
        return;
      }
    }

    // 6. Credit Calibration
    if (method === 'POST' && pathname === '/api/credits/apply-calibration') {
      const body = await readJsonBody<ApplyCalibrationRequest>(req);
      if (
        !body ||
        typeof body.modelId !== 'string' ||
        (body.resolution !== '720p' && body.resolution !== '1080p') ||
        typeof body.durationSec !== 'number' ||
        typeof body.observedCost !== 'number'
      ) {
        throw new ServiceHttpError(
          400,
          'INVALID_CALIBRATION_REQUEST',
          'modelId, resolution, durationSec, and observedCost are required',
        );
      }
      const settings = await this.orchestrator.applyCalibration(body);
      writeJson(res, 200, settings, corsHeaders);
      return;
    }

    // 7. Settings
    if (method === 'GET' && pathname === '/api/settings') {
      writeJson(res, 200, this.projectService.getSettings(), corsHeaders);
      return;
    }

    if (method === 'PATCH' && pathname === '/api/settings') {
      const body = await readJsonBody<StudioSettingsPatch>(req);
      const saved = await this.projectService.patchSettings(body);
      writeJson(res, 200, saved, corsHeaders);
      return;
    }

    // 8. Unified Component Center
    if (method === 'GET' && pathname === '/api/components/status') {
      const status = await this.getEnrichedComponentsStatus();
      writeJson(res, 200, status, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/api/components/download') {
      const body = await readJsonBody<DownloadComponentsRequest>(req);
      const target = body?.target ?? 'all';
      if (target !== 'all' && target !== 'models' && target !== 'ffmpeg') {
        throw new ServiceHttpError(400, 'INVALID_DOWNLOAD_TARGET', 'target must be all | models | ffmpeg');
      }

      if (!this.activeComponentDownload) {
        const onProgress = (status: ComponentCenterStatus) => {
          this.eventHub.broadcast(SSE_EVENTS.componentProgress, status);
        };
        const runPromise =
          target === 'models'
            ? this.componentManager.downloadMissingModels(onProgress)
            : target === 'ffmpeg'
              ? this.componentManager.downloadFfmpeg(onProgress)
              : this.componentManager.downloadAllMissing(onProgress);

        this.activeComponentDownload = runPromise
          .then((finalStatus) => {
            this.eventHub.broadcast(SSE_EVENTS.componentProgress, finalStatus);
            this.eventHub.emitNotice('info', '离线组件下载与校验完成');
          })
          .catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            if (!/cancel|abort/i.test(msg)) {
              this.eventHub.emitNotice('error', `组件下载失败: ${msg}`);
            }
          })
          .finally(() => {
            this.activeComponentDownload = null;
          });
      }

      const currentStatus = await this.getEnrichedComponentsStatus();
      writeJson(res, 202, currentStatus, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/api/components/cancel') {
      this.componentManager.cancelDownload();
      const status = await this.getEnrichedComponentsStatus();
      this.eventHub.broadcast(SSE_EVENTS.componentProgress, status);
      writeJson(res, 200, status, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/api/components/import-models') {
      const body = await readJsonBody<{ dirPath?: string }>(req);
      let dirPath = typeof body?.dirPath === 'string' ? body.dirPath.trim() : '';
      if (!dirPath && this.pickDirectory) {
        dirPath = (await this.pickDirectory('选择离线模型目录（包含 mms-fa 与 silero-vad）')) ?? '';
      }
      if (!dirPath) {
        const current = await this.getEnrichedComponentsStatus();
        writeJson(res, 200, current, corsHeaders);
        return;
      }
      const status = await this.componentManager.importLocalModelsDir(dirPath);
      this.eventHub.broadcast(SSE_EVENTS.componentProgress, status);
      writeJson(res, 200, status, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/api/components/import-ffmpeg') {
      const body = await readJsonBody<{ dirPath?: string }>(req);
      let dirPath = typeof body?.dirPath === 'string' ? body.dirPath.trim() : '';
      if (!dirPath && this.pickDirectory) {
        dirPath = (await this.pickDirectory('选择本地 FFmpeg / ffprobe 所在目录')) ?? '';
      }
      if (!dirPath) {
        const current = await this.getEnrichedComponentsStatus();
        writeJson(res, 200, current, corsHeaders);
        return;
      }
      const status = await this.componentManager.importLocalFfmpegDir(dirPath);
      this.eventHub.broadcast(SSE_EVENTS.componentProgress, status);
      writeJson(res, 200, status, corsHeaders);
      return;
    }

    // 8. Text-to-Speech Preview Proxy (Burmese / Multilingual read-aloud)
    if (method === 'POST' && pathname === '/api/tts/speak') {
      const body = await readJsonBody<SynthesizeTtsRequest>(req);
      const rawText = typeof body?.text === 'string' ? body.text.trim() : '';
      if (!rawText || rawText.length > 1000) {
        throw new ServiceHttpError(
          400,
          'INVALID_TTS_TEXT',
          '朗读文本长度需在 1 至 1000 个字符之间',
        );
      }
      const abortCtrl = new AbortController();
      res.once('close', () => {
        if (!res.writableEnded) abortCtrl.abort();
      });
      try {
        const result = await this.ttsSynthesizer.synthesize({
          text: rawText,
          lang: typeof body?.lang === 'string' ? body.lang : undefined,
          speed: typeof body?.speed === 'number' ? body.speed : undefined,
          signal: abortCtrl.signal,
        });
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, {
          'Content-Type': result.contentType,
          'Content-Length': String(result.audioBuffer.byteLength),
          'Cache-Control': 'private, max-age=300',
          'X-Content-Type-Options': 'nosniff',
          'X-TTS-Resolved-Lang': result.resolvedLang,
          ...corsHeaders,
        });
        res.end(result.audioBuffer);
      } catch (err: unknown) {
        if (res.writableEnded || res.destroyed) return;
        if (err instanceof TtsSynthesizerError) {
          throw new ServiceHttpError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
      return;
    }

    // 9. Page 2 Subtitle Studio Persisted Rows
    if (method === 'GET' && pathname === '/api/subtitle-rows') {
      const rows = await this.subtitleStudioService.listRows();
      writeJson(res, 200, rows, corsHeaders);
      return;
    }

    const subtitleRowAudioMatch = /^\/api\/subtitle-rows\/([^/]+)\/audio$/.exec(pathname);
    if (method === 'GET' && subtitleRowAudioMatch) {
      const rowId = decodeSegment(subtitleRowAudioMatch[1]);
      const rows = await this.subtitleStudioService.listRows();
      const row = rows.find((r) => r.id === rowId);
      if (!row || !row.audioPath) {
        throw new ServiceHttpError(404, 'SUBTITLE_AUDIO_MISSING', 'Subtitle row audio not found');
      }
      await this.serveVideoWithRange(row.audioPath, req, res, corsHeaders);
      return;
    }

    if (method === 'PUT' && pathname === '/api/subtitle-rows') {
      const body = await readJsonBody<SubtitleBatchRow[] | { rows?: SubtitleBatchRow[] }>(req);
      const rows = Array.isArray(body) ? body : Array.isArray(body?.rows) ? body.rows : null;
      if (!rows) {
        throw new ServiceHttpError(400, 'INVALID_SUBTITLE_ROWS', 'Expected subtitle rows array');
      }
      const saved = await this.subtitleStudioService.replaceRows(rows);
      writeJson(res, 200, saved, corsHeaders);
      return;
    }

    // 10. Zero-Close Live Diagnostics & Hot Extension Sync
    if (method === 'GET' && pathname === '/api/debug/state') {
      const reqUrl = new URL(req.url ?? pathname, 'http://127.0.0.1');
      const rawLogLimit = reqUrl.searchParams.get('logLimit');
      const parsedLogLimit = rawLogLimit ? Number.parseInt(rawLogLimit, 10) : undefined;
      const includeTabsParam = reqUrl.searchParams.get('includeTabs');
      const includeTabs = includeTabsParam !== '0' && includeTabsParam !== 'false';
      const state = await this.orchestrator.getDebugState({
        logLimit: Number.isInteger(parsedLogLimit) ? parsedLogLimit : undefined,
        includeTabs,
      });
      writeJson(res, 200, state, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/api/debug/inspect-tab') {
      const body = await readJsonBody<{
        clientId?: string;
        tabId?: number;
        serviceId?: 'flow' | 'vids';
        captureScreenshot?: boolean;
      }>(req);
      if (!body || typeof body.clientId !== 'string' || !body.clientId.trim()) {
        throw new ServiceHttpError(400, 'INVALID_INSPECT_REQUEST', 'clientId is required');
      }
      if (body.serviceId !== undefined && body.serviceId !== 'flow' && body.serviceId !== 'vids') {
        throw new ServiceHttpError(
          400,
          'INVALID_INSPECT_REQUEST',
          'serviceId must be flow or vids',
        );
      }
      const inspected = await this.orchestrator.inspectBrowserTab({
        clientId: body.clientId.trim(),
        tabId: typeof body.tabId === 'number' ? body.tabId : undefined,
        serviceId: body.serviceId,
        captureScreenshot: Boolean(body.captureScreenshot),
      });
      writeJson(res, 200, inspected, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/api/extension/sync-reload') {
      if (!this.syncExtensionFromDir) {
        throw new ServiceHttpError(
          501,
          'EXTENSION_SYNC_UNAVAILABLE',
          'Extension hot-sync is not configured on this server',
        );
      }
      const body = await readJsonBody<{ sourceDir?: string; forceReload?: boolean }>(req).catch(
        () => ({} as { sourceDir?: string; forceReload?: boolean }),
      );
      const synced = await this.syncExtensionFromDir({
        sourceDir:
          typeof body?.sourceDir === 'string' && body.sourceDir.trim().length > 0
            ? body.sourceDir.trim()
            : undefined,
        forceReload: body?.forceReload === true,
      });
      writeJson(res, 200, synced, corsHeaders);
      return;
    }

    writeJson(res, 404, { error: `Route not found: ${method} ${pathname}`, code: 'NOT_FOUND' }, corsHeaders);
  }

  private async serveRegisteredAsset(
    projectId: string,
    assetId: string,
    res: http.ServerResponse,
    corsHeaders: Record<string, string>,
  ): Promise<void> {
    const project = this.projectService.getProject(projectId);
    if (!project) {
      throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
    }
    const asset = project.assets.find((a) => a.id === assetId);
    if (!asset) {
      throw new ServiceHttpError(404, 'ASSET_NOT_FOUND', `Asset not found: ${assetId}`);
    }

    let info: fs.Stats;
    try {
      info = await fsp.stat(asset.localPath);
      if (!info.isFile()) {
        throw new Error('Not a regular file');
      }
    } catch {
      throw new ServiceHttpError(404, 'ASSET_FILE_MISSING', 'Cached asset file is missing on disk');
    }

    res.writeHead(200, {
      'Content-Type': asset.mimeType,
      'Content-Length': String(info.size),
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders,
    });

    const stream = fs.createReadStream(asset.localPath);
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

  private async serveVideoWithRange(
    filePath: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    corsHeaders: Record<string, string>,
  ): Promise<void> {
    if (!isSafeLocalMediaPath(filePath)) {
      throw new ServiceHttpError(403, 'UNSAFE_MEDIA_PATH', 'Media path is not permitted');
    }

    let realPath: string;
    let info: fs.Stats;
    try {
      realPath = await fsp.realpath(filePath);
      if (!isSafeLocalMediaPath(realPath)) {
        throw new ServiceHttpError(403, 'UNSAFE_MEDIA_PATH', 'Resolved media target is not permitted');
      }
      info = await fsp.stat(realPath);
      if (!info.isFile()) {
        throw new Error('Not a regular file');
      }
    } catch (err) {
      if (err instanceof ServiceHttpError) throw err;
      throw new ServiceHttpError(404, 'VIDEO_FILE_MISSING', 'Video file is missing on disk');
    }

    const ext = path.extname(realPath).toLowerCase();
    const mimeType =
      ext === '.webm'
        ? 'video/webm'
        : ext === '.mov'
          ? 'video/quicktime'
          : ext === '.mkv'
            ? 'video/x-matroska'
            : ext === '.wav'
              ? 'audio/wav'
              : ext === '.mp3'
                ? 'audio/mpeg'
                : ext === '.m4a'
                  ? 'audio/mp4'
                  : ext === '.aac'
                    ? 'audio/aac'
                    : ext === '.ogg'
                      ? 'audio/ogg'
                      : ext === '.opus'
                        ? 'audio/opus'
                        : ext === '.flac'
                          ? 'audio/flac'
                          : 'video/mp4';

    const fileSize = info.size;
    const rangeHeader = req.headers.range;
    if (typeof rangeHeader === 'string' && rangeHeader.trim().length > 0) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
      if (!m || (!m[1] && !m[2]) || fileSize <= 0) {
        res.writeHead(416, { 'Content-Range': `bytes */${fileSize}`, ...corsHeaders });
        res.end();
        return;
      }
      let start = 0;
      let end = fileSize - 1;
      if (!m[1]) {
        const suffixLen = Number(m[2]);
        if (!Number.isInteger(suffixLen) || suffixLen <= 0) {
          res.writeHead(416, { 'Content-Range': `bytes */${fileSize}`, ...corsHeaders });
          res.end();
          return;
        }
        start = Math.max(0, fileSize - suffixLen);
      } else {
        start = Number(m[1]);
        end = m[2] ? Math.min(fileSize - 1, Number(m[2])) : fileSize - 1;
      }
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= fileSize || end < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${fileSize}`, ...corsHeaders });
        res.end();
        return;
      }

      const contentLength = end - start + 1;
      res.writeHead(206, {
        'Content-Type': mimeType,
        'Content-Length': String(contentLength),
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...corsHeaders,
      });

      const stream = fs.createReadStream(realPath, { start, end });
      res.once('close', () => stream.destroy());
      stream.once('error', () => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(200, {
      'Content-Type': mimeType,
      'Content-Length': String(fileSize),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders,
    });
    const stream = fs.createReadStream(realPath);
    res.once('close', () => stream.destroy());
    stream.once('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    stream.pipe(res);
  }
}
