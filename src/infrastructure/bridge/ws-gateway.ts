import { randomUUID, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  BRIDGE_WS_PATH,
  DEFAULT_BRIDGE_PORT,
  HEARTBEAT_INTERVAL_MS,
  WORKER_LEASE_TIMEOUT_MS,
} from '../../shared/ipc-channels.js';
import type { PlatformId } from '../../shared/platform-models.js';

export interface ExtensionTabSummary {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  pageMode: PlatformId | null;
}

export interface ConnectedBridgeClient {
  clientId: string;
  extensionId: string;
  extensionVersion: string;
  buildHash: string;
  capabilities: string[];
  pageMode: PlatformId;
  pageUrl: string;
  tabId: number | null;
  email: string | null;
  connectedAt: number;
  lastHeartbeatAt: number;
  attachedTabIds: number[];
  tempTabIds: number[];
  tabs: ExtensionTabSummary[];
}

export interface BridgeCdpEvent {
  clientId: string;
  tabId: number;
  method: string;
  params: Record<string, unknown>;
}

export interface BridgeCdpDetachedEvent {
  clientId: string;
  tabId: number;
  reason: string;
}

export interface BridgeDownloadEvent {
  clientId: string;
  downloadId: number;
  correlationId?: string;
  mediaId?: string;
  filename?: string;
  state: 'in_progress' | 'complete' | 'interrupted';
  bytesReceived?: number;
  totalBytes?: number;
  error?: string;
}

export interface BridgeClientDisconnectedEvent {
  clientId: string;
  reason: string;
}

export interface BridgeCleanupResult {
  detachedTabIds: number[];
  closedTabIds: number[];
}

export interface BridgeClientHeartbeatEvent {
  clientId: string;
  lastHeartbeatAt: number;
}

export interface BridgeTabRemovedEvent {
  clientId: string;
  tabId: number;
  isWindowClosing: boolean;
}

export interface WsGatewayEventMap {
  clientConnected: [client: ConnectedBridgeClient];
  clientUpdated: [client: ConnectedBridgeClient];
  clientHeartbeat: [event: BridgeClientHeartbeatEvent];
  clientDisconnected: [event: BridgeClientDisconnectedEvent];
  tabRemoved: [event: BridgeTabRemovedEvent];
  cdpEvent: [event: BridgeCdpEvent];
  cdpDetached: [event: BridgeCdpDetachedEvent];
  downloadEvent: [event: BridgeDownloadEvent];
}

export interface WsGatewayOptions {
  /** Existing loopback HTTP server to attach `/bridge` upgrade handling onto. */
  server?: http.Server;
  /** Port for standalone loopback HTTP+WS mode (0 selects an ephemeral port). */
  port?: number;
  /** Bind host — must be loopback (`127.0.0.1`). */
  host?: string;
  /** WebSocket endpoint path (defaults to `/bridge`). */
  path?: string;
  /** Optional shared session token verified via header, query param, or hello.token. */
  sessionToken?: string;
  /** Optional explicit Chrome extension ID allowlist (32-char a-p IDs). */
  allowedExtensionIds?: ReadonlyArray<string>;
  /** Lease timeout before an unresponsive client is dropped. */
  leaseTimeoutMs?: number;
  /** Heartbeat ping interval sent to connected extensions. */
  heartbeatIntervalMs?: number;
  /** Interval for sweeping expired client leases. */
  leaseSweepIntervalMs?: number;
  /** Default RPC command timeout. */
  defaultCommandTimeoutMs?: number;
  /** Max incoming WebSocket message payload bytes (defaults to 64MB). */
  maxPayloadBytes?: number;
}

interface PendingRpc {
  requestId: string;
  command: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface InternalClientRecord {
  socket: WebSocket;
  state: ConnectedBridgeClient;
  pendingRpcs: Map<string, PendingRpc>;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const LOOPBACK_REMOTE_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const CHROME_EXT_ORIGIN_RE = /^chrome-extension:\/\/([a-p]{32})$/;
const MAX_DEFAULT_PAYLOAD = 64 * 1024 * 1024;
const HELLO_TIMEOUT_MS = 8_000;
export const WAIT_FOR_ONLINE_GRACE_MS = 15_000;

function safeEqualToken(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const bracketEnd = trimmed.indexOf(']');
    if (bracketEnd === -1) return false;
    const hostPart = trimmed.slice(0, bracketEnd + 1);
    return LOOPBACK_HOSTS.has(hostPart);
  }
  const colonIdx = trimmed.indexOf(':');
  const hostOnly = colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
  return LOOPBACK_HOSTS.has(hostOnly);
}

function isLoopbackRemoteAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return LOOPBACK_REMOTE_ADDRS.has(addr);
}

function isAllowedOrigin(
  originHeader: string | undefined,
  allowedExtensionIds?: ReadonlySet<string>,
): boolean {
  // Native local clients & test harnesses omit Origin.
  if (!originHeader || originHeader.trim() === '') return true;
  const match = CHROME_EXT_ORIGIN_RE.exec(originHeader.trim());
  if (!match) return false;
  const extId = match[1];
  if (!extId) return false;
  if (allowedExtensionIds && allowedExtensionIds.size > 0) {
    return allowedExtensionIds.has(extId);
  }
  return true;
}

function parsePageMode(value: unknown, fallback: PlatformId = 'flow'): PlatformId {
  return value === 'vids' || value === 'flow' ? value : fallback;
}

function parseNumberArray(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0);
}

function parseTabsArray(value: unknown): ExtensionTabSummary[] {
  if (!Array.isArray(value)) return [];
  const result: ExtensionTabSummary[] = [];
  for (const raw of value) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const tabId = rec['tabId'];
    if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) continue;
    const windowId = typeof rec['windowId'] === 'number' ? rec['windowId'] : 0;
    const url = typeof rec['url'] === 'string' ? rec['url'] : '';
    const title = typeof rec['title'] === 'string' ? rec['title'] : '';
    const active = Boolean(rec['active']);
    const rawMode = rec['pageMode'];
    const pageMode: PlatformId | null =
      rawMode === 'flow' || rawMode === 'vids' ? rawMode : null;
    result.push({ tabId, windowId, url, title, active, pageMode });
  }
  return result;
}

function parseCapabilitiesArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const clean = item.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
  }
  return out;
}

function cloneClientState(state: ConnectedBridgeClient): ConnectedBridgeClient {
  return {
    ...state,
    capabilities: [...state.capabilities],
    attachedTabIds: [...state.attachedTabIds],
    tempTabIds: [...state.tempTabIds],
    tabs: state.tabs.map((t) => ({ ...t })),
  };
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

export class WsGateway {
  private readonly emitter = new EventEmitter();
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly path: string;
  private readonly sessionToken: string | null;
  private readonly allowedExtensionIds: ReadonlySet<string> | undefined;
  private readonly leaseTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly leaseSweepIntervalMs: number;
  private readonly defaultCommandTimeoutMs: number;

  private readonly wss: WebSocketServer;
  private readonly externalServer: http.Server | null;
  private ownedServer: http.Server | null = null;
  private readonly clients = new Map<string, InternalClientRecord>();
  private readonly recentlyDisconnected = new Map<
    string,
    { disconnectedAt: number; reason: string }
  >();
  private readonly onlineWaiters = new Map<string, Set<(online: boolean) => void>>();
  private readonly unauthedSockets = new Set<WebSocket>();
  private readonly boundOnUpgrade: (
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) => void;

  private leaseTimer: ReturnType<typeof setInterval> | null = null;
  private lastLeaseSweepAt = Date.now();
  private started = false;
  private closed = false;

  constructor(options: WsGatewayOptions = {}) {
    const requestedHost = options.host ?? '127.0.0.1';
    if (!LOOPBACK_HOSTS.has(requestedHost.toLowerCase())) {
      throw new Error(`WsGateway refuses to bind to non-loopback host: ${requestedHost}`);
    }
    this.host = requestedHost;
    this.requestedPort = options.port ?? DEFAULT_BRIDGE_PORT;
    this.path = options.path ?? BRIDGE_WS_PATH;
    this.sessionToken =
      typeof options.sessionToken === 'string' && options.sessionToken.length > 0
        ? options.sessionToken
        : null;
    this.allowedExtensionIds =
      options.allowedExtensionIds && options.allowedExtensionIds.length > 0
        ? new Set(options.allowedExtensionIds)
        : undefined;
    this.leaseTimeoutMs = options.leaseTimeoutMs ?? WORKER_LEASE_TIMEOUT_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.leaseSweepIntervalMs = options.leaseSweepIntervalMs ?? Math.min(1000, Math.max(100, Math.floor(this.leaseTimeoutMs / 4)));
    this.defaultCommandTimeoutMs = options.defaultCommandTimeoutMs ?? 30_000;
    this.externalServer = options.server ?? null;

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: options.maxPayloadBytes ?? MAX_DEFAULT_PAYLOAD,
    });

    this.boundOnUpgrade = (req, socket, head) => {
      this.handleHttpUpgrade(req, socket, head);
    };

    if (this.externalServer) {
      this.externalServer.on('upgrade', this.boundOnUpgrade);
      this.started = true;
      this.startLeaseSweeper();
    }
  }

  public on<K extends keyof WsGatewayEventMap>(
    event: K,
    listener: (...args: WsGatewayEventMap[K]) => void,
  ): this {
    this.emitter.on(event, listener as (...args: unknown[]) => void);
    return this;
  }

  public once<K extends keyof WsGatewayEventMap>(
    event: K,
    listener: (...args: WsGatewayEventMap[K]) => void,
  ): this {
    this.emitter.once(event, listener as (...args: unknown[]) => void);
    return this;
  }

  public off<K extends keyof WsGatewayEventMap>(
    event: K,
    listener: (...args: WsGatewayEventMap[K]) => void,
  ): this {
    this.emitter.off(event, listener as (...args: unknown[]) => void);
    return this;
  }

  public async start(): Promise<{ host: string; port: number; path: string }> {
    if (this.closed) {
      throw new Error('Cannot start a closed WsGateway');
    }
    if (this.externalServer) {
      const addr = this.getAddress();
      if (!addr) {
        throw new Error('Attached HTTP server is not currently listening');
      }
      return addr;
    }
    if (this.started && this.ownedServer) {
      const addr = this.getAddress();
      if (addr) return addr;
    }

    const server = http.createServer((_req, res) => {
      res.statusCode = 426;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Upgrade Required: connect via WebSocket');
    });
    server.on('upgrade', this.boundOnUpgrade);

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.requestedPort, this.host);
    });

    this.ownedServer = server;
    this.started = true;
    this.startLeaseSweeper();

    const address = this.getAddress();
    if (!address) {
      throw new Error('Failed to determine bound WsGateway address');
    }
    return address;
  }

  public getAddress(): { host: string; port: number; path: string } | null {
    const server = this.externalServer ?? this.ownedServer;
    if (!server) return null;
    const addr = server.address();
    if (!addr || typeof addr === 'string') return null;
    return {
      host: this.host,
      port: addr.port,
      path: this.path,
    };
  }

  public listClients(): ConnectedBridgeClient[] {
    return Array.from(this.clients.values()).map((rec) => cloneClientState(rec.state));
  }

  public getClient(clientId: string): ConnectedBridgeClient | undefined {
    const rec = this.clients.get(clientId);
    return rec ? cloneClientState(rec.state) : undefined;
  }

  public isClientConnected(clientId: string): boolean {
    const rec = this.clients.get(clientId);
    return Boolean(rec && rec.socket.readyState === WebSocket.OPEN);
  }

  public isClientOnlineOrReconnecting(
    clientId: string,
    graceMs = WAIT_FOR_ONLINE_GRACE_MS,
  ): boolean {
    if (this.isClientConnected(clientId)) return true;
    if (graceMs <= 0) return false;
    const recent = this.recentlyDisconnected.get(clientId);
    if (!recent) return false;
    if (recent.reason === 'SERVER_SHUTDOWN' || recent.reason === 'client_done') {
      return false;
    }
    return Date.now() - recent.disconnectedAt <= graceMs;
  }

  public async waitForClientOnline(
    clientId: string,
    graceMs = WAIT_FOR_ONLINE_GRACE_MS,
  ): Promise<boolean> {
    if (this.isClientConnected(clientId)) return true;
    if (this.closed || graceMs <= 0) return false;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      let waiters = this.onlineWaiters.get(clientId);
      if (!waiters) {
        waiters = new Set();
        this.onlineWaiters.set(clientId, waiters);
      }
      const onResult = (online: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const currentSet = this.onlineWaiters.get(clientId);
        if (currentSet) {
          currentSet.delete(onResult);
          if (currentSet.size === 0) this.onlineWaiters.delete(clientId);
        }
        resolve(online);
      };
      const timer = setTimeout(() => onResult(this.isClientConnected(clientId)), graceMs);
      timer.unref?.();
      waiters.add(onResult);
    });
  }

  public async sendCommand<T = unknown>(
    clientId: string,
    command: string,
    payload: Record<string, unknown> = {},
    timeoutMs = this.defaultCommandTimeoutMs,
    options?: { waitForOnlineGraceMs?: number },
  ): Promise<T> {
    let rec = this.clients.get(clientId);
    if (
      (!rec || rec.socket.readyState !== WebSocket.OPEN) &&
      options?.waitForOnlineGraceMs &&
      options.waitForOnlineGraceMs > 0 &&
      this.isClientOnlineOrReconnecting(clientId, options.waitForOnlineGraceMs)
    ) {
      await this.waitForClientOnline(clientId, options.waitForOnlineGraceMs);
      rec = this.clients.get(clientId);
    }
    if (!rec || rec.socket.readyState !== WebSocket.OPEN) {
      throw new Error(`Bridge client "${clientId}" is not connected`);
    }

    const requestId = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        rec.pendingRpcs.delete(requestId);
        reject(new Error(`Bridge command "${command}" to client "${clientId}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      rec.pendingRpcs.set(requestId, {
        requestId,
        command,
        timer,
        resolve: resolve as (value: unknown) => void,
        reject,
      });

      try {
        rec.socket.send(
          JSON.stringify({
            type: 'command',
            requestId,
            command,
            payload,
          }),
        );
      } catch (err: unknown) {
        clearTimeout(timer);
        rec.pendingRpcs.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public async cleanupClient(
    clientId: string,
    closeTempTabs = true,
  ): Promise<BridgeCleanupResult> {
    const res = await this.sendCommand<Partial<BridgeCleanupResult>>(
      clientId,
      'cleanup',
      {
        detachDebuggers: true,
        closeTempTabs,
      },
      5_000,
    );
    return {
      detachedTabIds: parseNumberArray(res?.detachedTabIds),
      closedTabIds: parseNumberArray(res?.closedTabIds),
    };
  }

  public async cleanupAllClients(closeTempTabs = true): Promise<void> {
    const ids = Array.from(this.clients.keys());
    await Promise.allSettled(ids.map((id) => this.cleanupClient(id, closeTempTabs)));
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.leaseTimer !== null) {
      clearInterval(this.leaseTimer);
      this.leaseTimer = null;
    }

    for (const waiters of this.onlineWaiters.values()) {
      for (const resolveWaiter of Array.from(waiters)) {
        resolveWaiter(false);
      }
    }
    this.onlineWaiters.clear();
    this.recentlyDisconnected.clear();

    // Best-effort cleanup notification to connected extensions before closing sockets.
    await this.cleanupAllClients(true).catch(() => undefined);

    for (const [clientId, rec] of Array.from(this.clients.entries())) {
      this.rejectAllPendingRpcs(rec, 'WsGateway shutting down');
      this.clients.delete(clientId);
      try {
        rec.socket.close(1001, 'SERVER_SHUTDOWN');
      } catch {
        // Ignore close errors.
      }
    }

    for (const ws of Array.from(this.unauthedSockets)) {
      this.unauthedSockets.delete(ws);
      try {
        ws.close(1001, 'SERVER_SHUTDOWN');
      } catch {
        // Ignore close errors.
      }
    }

    if (this.externalServer) {
      this.externalServer.off('upgrade', this.boundOnUpgrade);
    }

    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });

    if (this.ownedServer) {
      const serverToClose = this.ownedServer;
      this.ownedServer = null;
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(fallbackTimer);
          resolve();
        };
        const fallbackTimer = setTimeout(done, 1500);
        fallbackTimer.unref();
        serverToClose.close(done);
        serverToClose.closeAllConnections?.();
      });
    }
  }

  private startLeaseSweeper(): void {
    if (this.leaseTimer !== null) return;
    this.lastLeaseSweepAt = Date.now();
    this.leaseTimer = setInterval(() => {
      const now = Date.now();
      const loopGapMs = now - this.lastLeaseSweepAt;
      this.lastLeaseSweepAt = now;

      // Event-loop stall guard: when local CPU saturation or OS sleep delays this timer,
      // advance connected clients' lastHeartbeatAt by the stall excess and send a fresh ping
      // so healthy extensions are never falsely evicted by local CPU spikes.
      const stallThreshold = Math.max(2500, this.leaseSweepIntervalMs * 3);
      if (loopGapMs > stallThreshold) {
        const stallExcessMs = Math.max(0, loopGapMs - this.leaseSweepIntervalMs);
        for (const rec of this.clients.values()) {
          rec.state.lastHeartbeatAt = Math.min(now, rec.state.lastHeartbeatAt + stallExcessMs);
          if (rec.socket.readyState === WebSocket.OPEN) {
            try {
              rec.socket.send(JSON.stringify({ type: 'ping', timestamp: now }));
            } catch {
              // Socket error handler will perform cleanup.
            }
          }
        }
        return;
      }

      for (const [clientId, rec] of Array.from(this.clients.entries())) {
        const ageMs = now - rec.state.lastHeartbeatAt;
        if (ageMs > this.leaseTimeoutMs) {
          this.disconnectClient(clientId, rec, 'lease_timeout');
        } else if (ageMs >= this.heartbeatIntervalMs && rec.socket.readyState === WebSocket.OPEN) {
          try {
            rec.socket.send(JSON.stringify({ type: 'ping', timestamp: now }));
          } catch {
            // Socket error handler will perform cleanup.
          }
        }
      }
    }, this.leaseSweepIntervalMs);
  }

  private rejectHttpUpgrade(socket: Duplex, statusCode: number, reason: string): void {
    try {
      socket.write(
        `HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(reason)}\r\n\r\n${reason}`,
      );
    } catch {
      // Ignore write error on dead socket.
    }
    socket.destroy();
  }

  private handleHttpUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const rawUrl = req.url ?? '/';
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, `http://${this.host}`);
    } catch {
      this.rejectHttpUpgrade(socket, 400, 'Bad Request');
      return;
    }

    // Only intercept our bridge path so other upgrade handlers on a shared HTTP server still work.
    if (parsedUrl.pathname !== this.path) {
      if (this.ownedServer) {
        this.rejectHttpUpgrade(socket, 404, 'Not Found');
      }
      return;
    }

    if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) {
      this.rejectHttpUpgrade(socket, 403, 'Loopback Only');
      return;
    }

    if (!isLoopbackHostHeader(req.headers.host)) {
      this.rejectHttpUpgrade(socket, 403, 'Invalid Host');
      return;
    }

    if (!isAllowedOrigin(req.headers.origin, this.allowedExtensionIds)) {
      this.rejectHttpUpgrade(socket, 403, 'Origin Rejected');
      return;
    }

    const headerToken =
      typeof req.headers['x-bridge-token'] === 'string'
        ? req.headers['x-bridge-token']
        : undefined;
    const queryToken = parsedUrl.searchParams.get('token') ?? undefined;
    const upgradeToken = headerToken ?? queryToken;

    if (this.sessionToken && upgradeToken !== undefined && !safeEqualToken(upgradeToken, this.sessionToken)) {
      this.rejectHttpUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    const preAuthed = Boolean(
      this.sessionToken && upgradeToken && safeEqualToken(upgradeToken, this.sessionToken),
    );
    const originMatch = CHROME_EXT_ORIGIN_RE.exec((req.headers.origin ?? '').trim());
    const originExtensionId = originMatch?.[1] ?? '';

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.handleNewConnection(ws, preAuthed, originExtensionId);
    });
  }

  private handleNewConnection(
    ws: WebSocket,
    preAuthed: boolean,
    originExtensionId = '',
  ): void {
    this.unauthedSockets.add(ws);
    let registeredClientId: string | null = null;
    let registeredRecord: InternalClientRecord | null = null;

    const helloTimer = setTimeout(() => {
      if (!registeredClientId) {
        this.unauthedSockets.delete(ws);
        try {
          ws.close(4002, 'HELLO_TIMEOUT');
        } catch {
          // Ignore close errors.
        }
      }
    }, HELLO_TIMEOUT_MS);

    ws.on('message', (raw) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToString(raw));
      } catch {
        return;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return;
      }
      const msg = parsed as Record<string, unknown>;
      const type = msg['type'];

      if (!registeredClientId) {
        if (type !== 'hello') {
          try {
            ws.close(4003, 'HELLO_REQUIRED');
          } catch {
            // Ignore.
          }
          return;
        }

        if (this.sessionToken && !preAuthed) {
          const helloToken = typeof msg['token'] === 'string' ? msg['token'] : '';
          if (!safeEqualToken(helloToken, this.sessionToken)) {
            clearTimeout(helloTimer);
            this.unauthedSockets.delete(ws);
            try {
              ws.close(4001, 'UNAUTHORIZED');
            } catch {
              // Ignore.
            }
            return;
          }
        }

        const rawClientId = typeof msg['clientId'] === 'string' ? msg['clientId'].trim() : '';
        if (!rawClientId || rawClientId.length > 128) {
          clearTimeout(helloTimer);
          this.unauthedSockets.delete(ws);
          try {
            ws.close(4004, 'INVALID_CLIENT_ID');
          } catch {
            // Ignore.
          }
          return;
        }

        clearTimeout(helloTimer);
        this.unauthedSockets.delete(ws);

        // If clientId is already registered on an older socket, replace it cleanly.
        const existing = this.clients.get(rawClientId);
        if (existing && existing.socket !== ws) {
          this.rejectAllPendingRpcs(existing, 'Replaced by newer client connection');
          this.clients.delete(rawClientId);
          try {
            existing.socket.close(4009, 'REPLACED');
          } catch {
            // Ignore.
          }
        }

        const now = Date.now();
        const rawExtId =
          typeof msg['extensionId'] === 'string' ? msg['extensionId'].trim() : '';
        const extensionId = /^[a-p]{32}$/.test(rawExtId) ? rawExtId : originExtensionId;
        const buildHash =
          typeof msg['buildHash'] === 'string' ? msg['buildHash'].trim().slice(0, 64) : '';
        const state: ConnectedBridgeClient = {
          clientId: rawClientId,
          extensionId,
          extensionVersion:
            typeof msg['extensionVersion'] === 'string' ? msg['extensionVersion'] : '1.0.0',
          buildHash,
          capabilities: parseCapabilitiesArray(msg['capabilities']),
          pageMode: parsePageMode(msg['pageMode'], 'flow'),
          pageUrl: typeof msg['pageUrl'] === 'string' ? msg['pageUrl'] : '',
          tabId:
            typeof msg['tabId'] === 'number' && Number.isInteger(msg['tabId'])
              ? msg['tabId']
              : null,
          email:
            typeof msg['email'] === 'string' && msg['email'].trim().length > 0
              ? msg['email'].trim()
              : null,
          connectedAt: now,
          lastHeartbeatAt: now,
          attachedTabIds: parseNumberArray(msg['attachedTabIds']),
          tempTabIds: parseNumberArray(msg['tempTabIds']),
          tabs: parseTabsArray(msg['tabs']),
        };

        const rec: InternalClientRecord = {
          socket: ws,
          state,
          pendingRpcs: new Map(),
        };
        registeredClientId = rawClientId;
        registeredRecord = rec;
        this.clients.set(rawClientId, rec);
        this.recentlyDisconnected.delete(rawClientId);
        const waiters = this.onlineWaiters.get(rawClientId);
        if (waiters) {
          for (const resolveWaiter of Array.from(waiters)) {
            resolveWaiter(true);
          }
          this.onlineWaiters.delete(rawClientId);
        }

        try {
          ws.send(
            JSON.stringify({
              type: 'welcome',
              protocolVersion: 1,
              clientId: rawClientId,
              heartbeatIntervalMs: this.heartbeatIntervalMs,
              leaseTimeoutMs: this.leaseTimeoutMs,
            }),
          );
        } catch {
          // Ignore send failure; close handler will clean up.
        }

        this.emitter.emit('clientConnected', cloneClientState(state));
        return;
      }

      if (!registeredRecord) return;
      this.handleAuthenticatedMessage(registeredRecord, msg);
    });

    ws.on('pong', () => {
      if (registeredRecord) {
        registeredRecord.state.lastHeartbeatAt = Date.now();
        this.emitter.emit('clientHeartbeat', {
          clientId: registeredRecord.state.clientId,
          lastHeartbeatAt: registeredRecord.state.lastHeartbeatAt,
        });
      }
    });

    ws.on('close', (_code, reasonBuf) => {
      clearTimeout(helloTimer);
      this.unauthedSockets.delete(ws);
      if (registeredClientId && registeredRecord) {
        const current = this.clients.get(registeredClientId);
        // Only disconnect if this socket is still the active socket for clientId.
        if (current === registeredRecord) {
          const reason = reasonBuf.toString('utf8') || 'socket_closed';
          this.disconnectClient(registeredClientId, registeredRecord, reason);
        }
      }
    });

    ws.on('error', () => {
      clearTimeout(helloTimer);
      this.unauthedSockets.delete(ws);
      if (registeredClientId && registeredRecord) {
        const current = this.clients.get(registeredClientId);
        if (current === registeredRecord) {
          this.disconnectClient(registeredClientId, registeredRecord, 'socket_error');
        }
      }
    });
  }

  private handleAuthenticatedMessage(
    rec: InternalClientRecord,
    msg: Record<string, unknown>,
  ): void {
    const type = msg['type'];
    rec.state.lastHeartbeatAt = Date.now();

    switch (type) {
      case 'heartbeat': {
        let changed = false;
        if (Array.isArray(msg['capabilities'])) {
          const nextCaps = parseCapabilitiesArray(msg['capabilities']);
          if (JSON.stringify(nextCaps) !== JSON.stringify(rec.state.capabilities)) {
            rec.state.capabilities = nextCaps;
            changed = true;
          }
        }
        if (msg['pageMode'] === 'flow' || msg['pageMode'] === 'vids') {
          if (rec.state.pageMode !== msg['pageMode']) {
            rec.state.pageMode = msg['pageMode'];
            changed = true;
          }
        }
        if (typeof msg['pageUrl'] === 'string' && rec.state.pageUrl !== msg['pageUrl']) {
          rec.state.pageUrl = msg['pageUrl'];
          changed = true;
        }
        if (msg['tabId'] === null || (typeof msg['tabId'] === 'number' && Number.isInteger(msg['tabId']))) {
          if (rec.state.tabId !== msg['tabId']) {
            rec.state.tabId = msg['tabId'];
            changed = true;
          }
        }
        if (typeof msg['email'] === 'string' && msg['email'].trim().length > 0) {
          const nextEmail = msg['email'].trim();
          if (rec.state.email !== nextEmail) {
            rec.state.email = nextEmail;
            changed = true;
          }
        }
        if (Array.isArray(msg['attachedTabIds'])) {
          rec.state.attachedTabIds = parseNumberArray(msg['attachedTabIds']);
        }
        if (Array.isArray(msg['tempTabIds'])) {
          rec.state.tempTabIds = parseNumberArray(msg['tempTabIds']);
        }
        if (Array.isArray(msg['tabs'])) {
          rec.state.tabs = parseTabsArray(msg['tabs']);
        }
        this.emitter.emit('clientHeartbeat', {
          clientId: rec.state.clientId,
          lastHeartbeatAt: rec.state.lastHeartbeatAt,
        });
        if (changed) {
          this.emitter.emit('clientUpdated', cloneClientState(rec.state));
        }
        return;
      }

      case 'response': {
        const requestId = typeof msg['requestId'] === 'string' ? msg['requestId'] : '';
        if (!requestId) return;
        const pending = rec.pendingRpcs.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        rec.pendingRpcs.delete(requestId);
        if (msg['ok'] === true) {
          pending.resolve(msg['data']);
        } else {
          const errMsg =
            typeof msg['error'] === 'string' && msg['error'].trim().length > 0
              ? msg['error']
              : `Command "${pending.command}" failed`;
          pending.reject(new Error(errMsg));
        }
        return;
      }

      case 'cdp_event': {
        const tabId = msg['tabId'];
        const method = msg['method'];
        if (typeof tabId !== 'number' || typeof method !== 'string') return;
        const rawParams = msg['params'];
        const params =
          rawParams !== null && typeof rawParams === 'object' && !Array.isArray(rawParams)
            ? (rawParams as Record<string, unknown>)
            : {};
        const ev: BridgeCdpEvent = {
          clientId: rec.state.clientId,
          tabId,
          method,
          params,
        };
        this.emitter.emit('cdpEvent', ev);
        return;
      }

      case 'cdp_detached': {
        const tabId = msg['tabId'];
        if (typeof tabId !== 'number') return;
        const reason = typeof msg['reason'] === 'string' ? msg['reason'] : 'detached';
        rec.state.attachedTabIds = rec.state.attachedTabIds.filter((id) => id !== tabId);
        const ev: BridgeCdpDetachedEvent = {
          clientId: rec.state.clientId,
          tabId,
          reason,
        };
        this.emitter.emit('cdpDetached', ev);
        return;
      }

      case 'download_event': {
        const downloadId = msg['downloadId'];
        const rawState = msg['state'];
        if (
          typeof downloadId !== 'number' ||
          (rawState !== 'in_progress' && rawState !== 'complete' && rawState !== 'interrupted')
        ) {
          return;
        }
        const ev: BridgeDownloadEvent = {
          clientId: rec.state.clientId,
          downloadId,
          correlationId:
            typeof msg['correlationId'] === 'string' ? msg['correlationId'] : undefined,
          mediaId: typeof msg['mediaId'] === 'string' ? msg['mediaId'] : undefined,
          filename: typeof msg['filename'] === 'string' ? msg['filename'] : undefined,
          state: rawState,
          bytesReceived:
            typeof msg['bytesReceived'] === 'number' ? msg['bytesReceived'] : undefined,
          totalBytes: typeof msg['totalBytes'] === 'number' ? msg['totalBytes'] : undefined,
          error: typeof msg['error'] === 'string' ? msg['error'] : undefined,
        };
        this.emitter.emit('downloadEvent', ev);
        return;
      }

      case 'tab_removed': {
        const tabId = msg['tabId'];
        if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) return;
        rec.state.tabs = rec.state.tabs.filter((t) => t.tabId !== tabId);
        rec.state.attachedTabIds = rec.state.attachedTabIds.filter((id) => id !== tabId);
        rec.state.tempTabIds = rec.state.tempTabIds.filter((id) => id !== tabId);
        this.emitter.emit('tabRemoved', {
          clientId: rec.state.clientId,
          tabId,
          isWindowClosing: Boolean(msg['isWindowClosing']),
        });
        return;
      }

      default:
        return;
    }
  }

  private rejectAllPendingRpcs(rec: InternalClientRecord, reason: string): void {
    for (const pending of rec.pendingRpcs.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`RPC "${pending.command}" aborted: ${reason}`));
    }
    rec.pendingRpcs.clear();
  }

  private disconnectClient(
    clientId: string,
    rec: InternalClientRecord,
    reason: string,
  ): void {
    if (this.clients.get(clientId) !== rec) return;
    this.clients.delete(clientId);
    if (!this.closed) {
      this.recentlyDisconnected.set(clientId, {
        disconnectedAt: Date.now(),
        reason,
      });
    }
    this.rejectAllPendingRpcs(rec, reason);
    try {
      if (rec.socket.readyState === WebSocket.OPEN || rec.socket.readyState === WebSocket.CONNECTING) {
        rec.socket.close(1000, reason.slice(0, 80));
      }
    } catch {
      // Ignore close error.
    }
    this.emitter.emit('clientDisconnected', { clientId, reason });
  }
}
