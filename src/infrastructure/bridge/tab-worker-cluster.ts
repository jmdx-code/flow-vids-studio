import type { BrowserServiceErrorCode } from '../../shared/types.js';
import type { ConnectedBridgeClient, ExtensionTabSummary, WsGateway } from './ws-gateway.js';

export const TAB_WORKER_CAP = 'tab-workers-v1';

const RETRYABLE_CODES = new Set<BrowserServiceErrorCode>([
  'TAB_CLOSED',
  'WORKER_TIMEOUT',
  'TRANSPORT_ERROR',
]);

const ERROR_PATTERNS: ReadonlyArray<readonly [BrowserServiceErrorCode, RegExp]> = [
  ['BROWSER_OFFLINE', /BROWSER_OFFLINE|PEER_OFFLINE|NOT CONNECTED|DISCONNECTED/i],
  ['CAPABILITY_MISSING', /CAPABILITY_MISSING|EXTENSION_RELOAD_REQUIRED/i],
  ['LOGIN_REQUIRED', /LOGIN_REQUIRED|ACCOUNTS\.GOOGLE\.COM/i],
  ['VERIFICATION_REQUIRED', /VERIFICATION_REQUIRED|CAPTCHA|CHECKPOINT|CHALLENGE|UNUSUAL/i],
  ['ACCESS_DENIED', /\bACCESS_DENIED\b/i],
  ['RATE_LIMITED', /\bRATE_LIMITED\b/i],
  ['QUOTA_FULL', /QUOTA_FULL|DAILY\s+LIMIT|QUOTA/i],
  ['TAB_CLOSED', /TAB_CLOSED|NO TAB WITH ID|TAB_NOT_FOUND|NO_TAB/i],
  ['WORKER_TIMEOUT', /WORKER_TIMEOUT|TIMEOUT|TIMED OUT/i],
  ['TRANSPORT_ERROR', /TRANSPORT_ERROR|ABORT|WEBSOCKET|CONNECTION_CLOSED|SUPERSEDED/i],
];

const KNOWN_CODES = new Set<string>([
  ...ERROR_PATTERNS.map(([code]) => code),
  'BUSINESS_ERROR',
  'UNVERIFIED',
]);

export class TabWorkerError extends Error {
  public readonly code: BrowserServiceErrorCode;
  public readonly retryable: boolean;
  public readonly clientId: string;
  public readonly tabId?: number;

  constructor(
    code: BrowserServiceErrorCode,
    message: string,
    opts: {
      clientId: string;
      tabId?: number;
      retryable?: boolean;
      cause?: unknown;
    },
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'TabWorkerError';
    this.code = code;
    this.clientId = opts.clientId;
    this.tabId = opts.tabId;
    this.retryable = opts.retryable ?? RETRYABLE_CODES.has(code);
  }
}

export function mapTabWorkerError(
  err: unknown,
  fallback: BrowserServiceErrorCode,
  ctx: { clientId: string; tabId?: number },
): TabWorkerError {
  if (err instanceof TabWorkerError) return err;
  const message = err instanceof Error ? err.message : String(err ?? fallback);
  const rawCode =
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code.trim().toUpperCase()
      : '';

  if (KNOWN_CODES.has(rawCode)) {
    return new TabWorkerError(rawCode as BrowserServiceErrorCode, message, ctx);
  }
  const combined = `${rawCode} ${message}`;
  for (const [code, regex] of ERROR_PATTERNS) {
    if (regex.test(combined)) {
      return new TabWorkerError(code, message, ctx);
    }
  }
  return new TabWorkerError(fallback, message, ctx);
}

function abortError(signal: AbortSignal, ctx: { clientId: string; tabId?: number }): TabWorkerError {
  const reason = signal.reason;
  const msg =
    typeof reason === 'string' && reason.trim()
      ? reason.trim()
      : reason instanceof Error && reason.message.trim()
        ? reason.message.trim()
        : 'OPERATION_ABORTED';
  return new TabWorkerError('TRANSPORT_ERROR', msg, { ...ctx, retryable: false });
}

async function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  ctx: { clientId: string; tabId?: number },
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) throw abortError(signal, ctx);
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortError(signal, ctx));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  void promise.catch(() => undefined);
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export interface TabWorkerEnsureOptions {
  readonly clientId: string;
  readonly workerKey: string;
  readonly url: string;
  readonly matchUrlPrefix?: string;
  readonly matchUrlPrefixes?: ReadonlyArray<string>;
  readonly tabId?: number;
  readonly reuseExisting?: boolean;
  readonly openIfMissing?: boolean;
  readonly active?: boolean;
  readonly preventDiscard?: boolean;
  readonly groupTitle?: string;
  readonly loadTimeoutMs?: number;
}

export interface TabWorkerCallOptions {
  readonly clientId: string;
  readonly tabId: number;
  readonly workerKey: string;
  readonly method: string;
  readonly params?: unknown;
  readonly timeoutMs?: number;
}

export interface TabWorkerHandle {
  readonly clientId: string;
  readonly tabId: number;
  readonly url: string;
  readonly title: string;
  readonly workerKey: string;
  readonly workerVersion: string;
  readonly reused: boolean;
  readonly created: boolean;
  readonly loginRequired: boolean;
  call<T = unknown>(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T>;
  close(): Promise<boolean>;
}

/**
 * Desktop control-plane wrapper over WsGateway for lightweight no-CDP extension TabWorkers.
 * Includes Singleflight + 1500ms TTL + cacheEpoch tab cache invalidation.
 */
export class TabWorkerCluster {
  private readonly wsGateway: WsGateway;
  private readonly tabsCacheTtlMs: number;
  private readonly tabCache = new Map<
    string,
    { tabs: ExtensionTabSummary[]; expiresAtMs: number }
  >();
  private readonly inFlightTabLists = new Map<string, Promise<ExtensionTabSummary[]>>();
  private readonly cacheEpoch = new Map<string, number>();

  constructor(wsGateway: WsGateway, options: { tabsCacheTtlMs?: number } = {}) {
    this.wsGateway = wsGateway;
    this.tabsCacheTtlMs = Math.max(0, options.tabsCacheTtlMs ?? 1500);
  }

  public getConnectedClient(clientId: string): ConnectedBridgeClient | undefined {
    if (!this.wsGateway.isClientConnected(clientId)) return undefined;
    return this.wsGateway.getClient(clientId);
  }

  public isSupported(clientId: string): boolean {
    const client = this.getConnectedClient(clientId);
    return Boolean(client && client.capabilities.includes(TAB_WORKER_CAP));
  }

  public invalidateTabsCache(clientId: string): void {
    this.tabCache.delete(clientId);
    this.inFlightTabLists.delete(clientId);
    this.cacheEpoch.set(clientId, (this.cacheEpoch.get(clientId) ?? 0) + 1);
  }

  private assertPeerReady(clientId: string): ConnectedBridgeClient {
    const client = this.getConnectedClient(clientId);
    if (!client) {
      throw new TabWorkerError('BROWSER_OFFLINE', `浏览器 ${clientId} 未在线`, { clientId });
    }
    if (!client.capabilities.includes(TAB_WORKER_CAP)) {
      throw new TabWorkerError(
        'CAPABILITY_MISSING',
        `浏览器 ${clientId} 扩展缺少 ${TAB_WORKER_CAP} 能力，请在扩展管理页点击刷新扩展`,
        { clientId, retryable: false },
      );
    }
    return client;
  }

  public async listTabs(clientId: string): Promise<ExtensionTabSummary[]> {
    this.assertPeerReady(clientId);
    const cached = this.tabCache.get(clientId);
    if (cached && cached.expiresAtMs > Date.now()) {
      return cached.tabs.map((t) => ({ ...t }));
    }

    const inFlight = this.inFlightTabLists.get(clientId);
    if (inFlight) {
      const list = await inFlight;
      return list.map((t) => ({ ...t }));
    }

    const epoch = this.cacheEpoch.get(clientId) ?? 0;
    const req = this.wsGateway
      .sendCommand<{ tabs?: ExtensionTabSummary[] }>(clientId, 'tabs.listAll', {}, 8_000)
      .then((res) => {
        const tabs = Array.isArray(res?.tabs) ? res.tabs : [];
        if (this.tabsCacheTtlMs > 0 && (this.cacheEpoch.get(clientId) ?? 0) === epoch) {
          this.tabCache.set(clientId, {
            tabs: tabs.map((t) => ({ ...t })),
            expiresAtMs: Date.now() + this.tabsCacheTtlMs,
          });
        }
        return tabs;
      })
      .finally(() => {
        if (this.inFlightTabLists.get(clientId) === req) {
          this.inFlightTabLists.delete(clientId);
        }
      });

    this.inFlightTabLists.set(clientId, req);
    try {
      const list = await req;
      return list.map((t) => ({ ...t }));
    } catch (err: unknown) {
      throw mapTabWorkerError(err, 'TRANSPORT_ERROR', { clientId });
    }
  }

  public async ensure(
    options: TabWorkerEnsureOptions,
    signal?: AbortSignal,
  ): Promise<TabWorkerHandle> {
    this.assertPeerReady(options.clientId);
    if (signal?.aborted) {
      throw abortError(signal, { clientId: options.clientId });
    }

    const timeoutMs = (options.loadTimeoutMs ?? 25_000) + 10_000;
    this.invalidateTabsCache(options.clientId);
    try {
      const res = await raceWithSignal(
        this.wsGateway.sendCommand<Record<string, unknown>>(
          options.clientId,
          'tabWorker.ensure',
          {
            workerKey: options.workerKey,
            url: options.url,
            ...(options.matchUrlPrefix ? { matchUrlPrefix: options.matchUrlPrefix } : {}),
            ...(options.matchUrlPrefixes ? { matchUrlPrefixes: [...options.matchUrlPrefixes] } : {}),
            ...(options.tabId !== undefined ? { tabId: options.tabId } : {}),
            ...(options.reuseExisting !== undefined ? { reuseExisting: options.reuseExisting } : {}),
            ...(options.openIfMissing !== undefined ? { openIfMissing: options.openIfMissing } : {}),
            ...(options.active !== undefined ? { active: options.active } : {}),
            ...(options.preventDiscard !== undefined
              ? { preventDiscard: options.preventDiscard }
              : {}),
            ...(options.groupTitle ? { groupTitle: options.groupTitle } : {}),
            ...(options.loadTimeoutMs !== undefined ? { loadTimeoutMs: options.loadTimeoutMs } : {}),
          },
          timeoutMs,
        ),
        signal,
        { clientId: options.clientId },
      );
      this.invalidateTabsCache(options.clientId);

      const tabId = Number(res['tabId']);
      if (!Number.isInteger(tabId) || tabId < 0) {
        throw new TabWorkerError('TRANSPORT_ERROR', '扩展未返回有效标签页 ID', {
          clientId: options.clientId,
        });
      }

      const url = typeof res['url'] === 'string' ? res['url'] : options.url;
      const title = typeof res['title'] === 'string' ? res['title'] : '';
      const workerVersion =
        typeof res['workerVersion'] === 'string' ? res['workerVersion'] : '1.0.0';
      const reused = Boolean(res['reused']);
      const created = Boolean(res['created']);
      const loginRequired = Boolean(res['loginRequired']);

      return {
        clientId: options.clientId,
        tabId,
        url,
        title,
        workerKey: options.workerKey,
        workerVersion,
        reused,
        created,
        loginRequired,
        call: <T = unknown>(
          method: string,
          params?: unknown,
          callOpts?: { timeoutMs?: number; signal?: AbortSignal },
        ) =>
          this.call<T>(
            {
              clientId: options.clientId,
              tabId,
              workerKey: options.workerKey,
              method,
              ...(params !== undefined ? { params } : {}),
              ...(callOpts?.timeoutMs !== undefined ? { timeoutMs: callOpts.timeoutMs } : {}),
            },
            callOpts?.signal ?? signal,
          ),
        close: () => this.closeTab(options.clientId, tabId),
      };
    } catch (err: unknown) {
      throw mapTabWorkerError(err, 'TRANSPORT_ERROR', { clientId: options.clientId });
    }
  }

  public async call<T = unknown>(
    options: TabWorkerCallOptions,
    signal?: AbortSignal,
  ): Promise<T> {
    this.assertPeerReady(options.clientId);
    if (signal?.aborted) {
      throw abortError(signal, { clientId: options.clientId, tabId: options.tabId });
    }

    const callTimeoutMs = options.timeoutMs ?? 25_000;
    try {
      const res = await raceWithSignal(
        this.wsGateway.sendCommand<Record<string, unknown>>(
          options.clientId,
          'tabWorker.call',
          {
            tabId: options.tabId,
            workerKey: options.workerKey,
            method: options.method,
            ...(options.params !== undefined ? { params: options.params } : {}),
            timeoutMs: callTimeoutMs,
          },
          callTimeoutMs + 5_000,
        ),
        signal,
        { clientId: options.clientId, tabId: options.tabId },
      );

      if (res && res['ok'] === true) {
        return res['result'] as T;
      }
      const errMsg =
        typeof res?.['error'] === 'string' && res['error'].trim()
          ? res['error'].trim()
          : 'TabWorker call failed';
      const rawCode = typeof res?.['code'] === 'string' ? res['code'] : undefined;
      throw mapTabWorkerError(
        Object.assign(new Error(errMsg), rawCode ? { code: rawCode } : {}),
        'BUSINESS_ERROR',
        { clientId: options.clientId, tabId: options.tabId },
      );
    } catch (err: unknown) {
      const mapped = mapTabWorkerError(err, 'TRANSPORT_ERROR', {
        clientId: options.clientId,
        tabId: options.tabId,
      });
      if (mapped.code === 'WORKER_TIMEOUT' && !mapped.message.includes(options.method)) {
        throw new TabWorkerError(
          mapped.code,
          `TAB_WORKER_TIMEOUT (${options.method}, ${callTimeoutMs}ms)`,
          {
            clientId: options.clientId,
            tabId: options.tabId,
            retryable: mapped.retryable,
            cause: mapped,
          },
        );
      }
      throw mapped;
    }
  }

  public async closeTab(clientId: string, tabId: number): Promise<boolean> {
    if (!this.getConnectedClient(clientId)) return false;
    try {
      const res = await this.wsGateway.sendCommand<{ closed?: boolean }>(
        clientId,
        'tabWorker.closeTab',
        { tabId },
        6_000,
      );
      return Boolean(res?.closed);
    } catch {
      return false;
    } finally {
      this.invalidateTabsCache(clientId);
    }
  }

  public async focusTab(clientId: string, tabId: number): Promise<void> {
    this.assertPeerReady(clientId);
    try {
      await this.wsGateway.sendCommand(clientId, 'tab.focus', { tabId }, 6_000);
    } catch (err: unknown) {
      throw mapTabWorkerError(err, 'TRANSPORT_ERROR', { clientId, tabId });
    }
  }

  public async reloadTab(
    clientId: string,
    tabId: number,
    options?: { bypassCache?: boolean; timeoutMs?: number },
  ): Promise<{ reloaded: boolean; tabId: number; url: string; title: string }> {
    this.assertPeerReady(clientId);
    const timeoutMs = options?.timeoutMs ?? 25_000;
    try {
      const res = await this.wsGateway.sendCommand<{
        reloaded?: boolean;
        tabId?: number;
        url?: string;
        title?: string;
      }>(
        clientId,
        'tab.reload',
        {
          tabId,
          ...(options?.bypassCache !== undefined ? { bypassCache: options.bypassCache } : {}),
          ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        },
        timeoutMs + 5_000,
      );
      return {
        reloaded: res?.reloaded !== false,
        tabId: typeof res?.tabId === 'number' ? res.tabId : tabId,
        url: typeof res?.url === 'string' ? res.url : '',
        title: typeof res?.title === 'string' ? res.title : '',
      };
    } catch (err: unknown) {
      throw mapTabWorkerError(err, 'TRANSPORT_ERROR', { clientId, tabId });
    } finally {
      this.invalidateTabsCache(clientId);
    }
  }
}
