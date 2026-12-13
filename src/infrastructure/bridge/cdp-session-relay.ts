import { randomUUID } from 'node:crypto';
import { setTimeout as waitForRetry } from 'node:timers/promises';
import type {
  BridgeCdpDetachedEvent,
  BridgeCdpEvent,
  BridgeDownloadEvent,
} from './ws-gateway.js';

export interface CdpBridgeTransport {
  sendCommand<T = unknown>(
    clientId: string,
    command: string,
    payload?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
  on(event: 'cdpEvent', listener: (ev: BridgeCdpEvent) => void): unknown;
  off(event: 'cdpEvent', listener: (ev: BridgeCdpEvent) => void): unknown;
  on(event: 'cdpDetached', listener: (ev: BridgeCdpDetachedEvent) => void): unknown;
  off(event: 'cdpDetached', listener: (ev: BridgeCdpDetachedEvent) => void): unknown;
  on(event: 'downloadEvent', listener: (ev: BridgeDownloadEvent) => void): unknown;
  off(event: 'downloadEvent', listener: (ev: BridgeDownloadEvent) => void): unknown;
}

export interface CdpSessionRelayOptions {
  defaultTimeoutMs?: number;
}

export interface EvaluateOptions {
  awaitPromise?: boolean;
  returnByValue?: boolean;
  userGesture?: boolean;
  timeoutMs?: number;
}

export interface FileChooserOptions {
  selector?: string;
  triggerExpression?: string;
  timeoutMs?: number;
  detachAfter?: boolean;
}

export interface ControlledDownloadOptions {
  url: string;
  filename: string;
  mediaId?: string;
  correlationId?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  retryTransient?: boolean;
  signal?: AbortSignal;
  onProgress?: (percent: number) => void;
}

class DownloadInterrupted extends Error {
  constructor(readonly reason: string) {
    super(`Download interrupted: ${reason}`);
  }
}

type CdpEventHandler = (params: Record<string, unknown>) => void;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class CdpSessionRelay {
  public readonly clientId: string;
  public readonly tabId: number;
  private readonly transport: CdpBridgeTransport;
  private readonly defaultTimeoutMs: number;
  private readonly eventListeners = new Map<string, Set<CdpEventHandler>>();
  private attached = false;
  private detachedReason: string | null = null;

  private readonly boundCdpEvent: (ev: BridgeCdpEvent) => void;
  private readonly boundCdpDetached: (ev: BridgeCdpDetachedEvent) => void;

  constructor(
    transport: CdpBridgeTransport,
    clientId: string,
    tabId: number,
    options: CdpSessionRelayOptions = {},
  ) {
    this.transport = transport;
    this.clientId = clientId;
    this.tabId = tabId;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;

    this.boundCdpEvent = (ev) => {
      if (ev.clientId !== this.clientId || ev.tabId !== this.tabId) return;
      const handlers = this.eventListeners.get(ev.method);
      if (handlers) {
        for (const handler of Array.from(handlers)) {
          try {
            handler(ev.params);
          } catch {
            // Isolate listener errors so other CDP listeners still receive events.
          }
        }
      }
      const wildcardHandlers = this.eventListeners.get('*');
      if (wildcardHandlers) {
        for (const handler of Array.from(wildcardHandlers)) {
          try {
            handler({ method: ev.method, params: ev.params });
          } catch {
            // Isolate wildcard listener errors.
          }
        }
      }
    };

    this.boundCdpDetached = (ev) => {
      if (ev.clientId !== this.clientId || ev.tabId !== this.tabId) return;
      this.attached = false;
      this.detachedReason = ev.reason;
      const handlers = this.eventListeners.get('Inspector.detached');
      if (handlers) {
        for (const handler of Array.from(handlers)) {
          try {
            handler({ reason: ev.reason });
          } catch {
            // Ignore.
          }
        }
      }
    };
  }

  public isAttached(): boolean {
    return this.attached;
  }

  public getDetachedReason(): string | null {
    return this.detachedReason;
  }

  public async attach(): Promise<void> {
    if (this.attached) return;
    this.detachedReason = null;
    this.transport.on('cdpEvent', this.boundCdpEvent);
    this.transport.on('cdpDetached', this.boundCdpDetached);
    try {
      await this.transport.sendCommand(
        this.clientId,
        'cdp.attach',
        { tabId: this.tabId },
        this.defaultTimeoutMs,
      );
      this.attached = true;
    } catch (err: unknown) {
      this.transport.off('cdpEvent', this.boundCdpEvent);
      this.transport.off('cdpDetached', this.boundCdpDetached);
      throw err;
    }
  }

  public async detach(): Promise<void> {
    const wasAttached = this.attached;
    this.attached = false;
    this.transport.off('cdpEvent', this.boundCdpEvent);
    this.transport.off('cdpDetached', this.boundCdpDetached);
    this.eventListeners.clear();

    if (wasAttached) {
      await this.transport
        .sendCommand(this.clientId, 'cdp.detach', { tabId: this.tabId }, 5_000)
        .catch(() => undefined);
    }
  }

  /**
   * Executes a callback with an attached CDP session and guarantees clean detach
   * in `try / finally` regardless of success or error.
   */
  public async withAttached<T>(fn: (session: CdpSessionRelay) => Promise<T>): Promise<T> {
    await this.attach();
    try {
      return await fn(this);
    } finally {
      await this.detach();
    }
  }

  public on(eventMethod: string, handler: CdpEventHandler): () => void {
    let set = this.eventListeners.get(eventMethod);
    if (!set) {
      set = new Set();
      this.eventListeners.set(eventMethod, set);
    }
    set.add(handler);
    return () => {
      const current = this.eventListeners.get(eventMethod);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.eventListeners.delete(eventMethod);
      }
    };
  }

  public once(eventMethod: string, timeoutMs = this.defaultTimeoutMs): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      let unsubscribe: () => void = () => undefined;
      const timer = setTimeout(() => {
        unsubscribe();
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for CDP event "${eventMethod}"`));
      }, timeoutMs);

      unsubscribe = this.on(eventMethod, (params) => {
        clearTimeout(timer);
        unsubscribe();
        resolve(params);
      });
    });
  }

  public async send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<T> {
    if (method === 'Runtime.enable') {
      throw new Error(
        'Runtime.enable is forbidden in CdpSessionRelay (Google anti-bot detection invariant)',
      );
    }
    if (!this.attached) {
      throw new Error(`Cannot send CDP method "${method}": session is not attached`);
    }
    const response = await this.transport.sendCommand<{ result?: T }>(
      this.clientId,
      'cdp.send',
      {
        tabId: this.tabId,
        method,
        params,
      },
      timeoutMs,
    );
    return (response?.result ?? {}) as T;
  }

  public async evaluate<T = unknown>(
    expression: string,
    options: EvaluateOptions = {},
  ): Promise<T> {
    const res = await this.send<{
      result?: { type?: string; value?: T; description?: string };
      exceptionDetails?: {
        text?: string;
        exception?: { description?: string; value?: unknown };
      };
    }>(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: options.awaitPromise ?? true,
        returnByValue: options.returnByValue ?? true,
        userGesture: options.userGesture ?? false,
      },
      options.timeoutMs ?? this.defaultTimeoutMs,
    );

    if (res.exceptionDetails) {
      const msg =
        res.exceptionDetails.exception?.description ??
        (typeof res.exceptionDetails.exception?.value === 'string'
          ? res.exceptionDetails.exception.value
          : undefined) ??
        res.exceptionDetails.text ??
        'Runtime.evaluate threw an exception';
      throw new Error(msg);
    }

    return res.result?.value as T;
  }

  public async enableNetworkCapture(options?: {
    maxTotalBufferSize?: number;
    maxResourceBufferSize?: number;
  }): Promise<void> {
    await this.send('Network.enable', {
      maxTotalBufferSize: options?.maxTotalBufferSize ?? 20 * 1024 * 1024,
      maxResourceBufferSize: options?.maxResourceBufferSize ?? 5 * 1024 * 1024,
    });
  }

  public async getResponseBody(
    requestId: string,
  ): Promise<{ body: string; base64Encoded: boolean }> {
    const res = await this.send<{ body?: string; base64Encoded?: boolean }>(
      'Network.getResponseBody',
      { requestId },
      10_000,
    );
    return {
      body: typeof res.body === 'string' ? res.body : '',
      base64Encoded: Boolean(res.base64Encoded),
    };
  }

  public async interceptFileChooserAndSetFiles(
    files: ReadonlyArray<string>,
    options: FileChooserOptions = {},
  ): Promise<{ ok: boolean; method: string; filesCount: number }> {
    if (files.length === 0) {
      throw new Error('interceptFileChooserAndSetFiles requires at least one file path');
    }

    const detachAfter = options.detachAfter ?? false;
    try {
      return await this.transport.sendCommand<{ ok: boolean; method: string; filesCount: number }>(
        this.clientId,
        'upload.fileChooser',
        {
          tabId: this.tabId,
          files: Array.from(files),
          selector: options.selector,
          triggerExpression: options.triggerExpression,
          timeoutMs: options.timeoutMs ?? 15_000,
          detachAfter,
        },
        (options.timeoutMs ?? 15_000) + 5_000,
      );
    } finally {
      if (detachAfter) {
        this.attached = false;
        this.transport.off('cdpEvent', this.boundCdpEvent);
        this.transport.off('cdpDetached', this.boundCdpDetached);
        this.eventListeners.clear();
      }
    }
  }

  public async dispatchTrustedMouseClick(
    x: number,
    y: number,
    options?: {
      detachAfter?: boolean;
      preserveFocusEmulation?: boolean;
      resolvePoint?: (
        session: CdpSessionRelay,
        fallbackX: number,
        fallbackY: number,
      ) => Promise<{ x: number; y: number } | null>;
      beforePress?: (session: CdpSessionRelay, x: number, y: number) => Promise<void>;
      afterRelease?: (session: CdpSessionRelay, x: number, y: number) => Promise<void>;
    },
  ): Promise<void> {
    const initialX = Math.max(1, Math.round(x));
    const initialY = Math.max(1, Math.round(y));

    const runClick = async (session: CdpSessionRelay): Promise<void> => {
      if (!options?.preserveFocusEmulation) await session
        .send('Emulation.setFocusEmulationEnabled', { enabled: true }, 4_000)
        .catch(() => undefined);
      try {
        let cx = initialX;
        let cy = initialY;
        if (options?.resolvePoint) {
          const resolved = await options.resolvePoint(session, cx, cy);
          if (
            resolved &&
            Number.isFinite(resolved.x) &&
            Number.isFinite(resolved.y) &&
            resolved.x > 0 &&
            resolved.y > 0
          ) {
            cx = Math.max(1, Math.round(resolved.x));
            cy = Math.max(1, Math.round(resolved.y));
          }
        }
        const preX = Math.max(1, cx - 12);
        const preY = Math.max(1, cy - 8);
        await session.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: preX,
          y: preY,
          button: 'none',
        });
        await sleep(35);
        await session.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: cx,
          y: cy,
          button: 'none',
        });
        await sleep(45);
        await options?.beforePress?.(session, cx, cy);
        await session.send('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: cx,
          y: cy,
          button: 'left',
          clickCount: 1,
        });
        await sleep(45);
        await session.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: cx,
          y: cy,
          button: 'left',
          clickCount: 1,
        });
        await options?.afterRelease?.(session, cx, cy);
      } finally {
        if (!options?.preserveFocusEmulation) await session
          .send('Emulation.setFocusEmulationEnabled', { enabled: false }, 4_000)
          .catch(() => undefined);
      }
    };

    if (this.attached || options?.detachAfter === false) {
      if (!this.attached) {
        await this.attach();
      }
      await runClick(this);
      return;
    }

    await this.withAttached(async (session) => {
      await runClick(session);
    });
  }

  public async dispatchNativeFileDrag(
    files: ReadonlyArray<string>,
    x: number,
    y: number,
    options?: { detachAfter?: boolean; preserveFocusEmulation?: boolean },
  ): Promise<{ ok: boolean; method: string; filesCount: number }> {
    if (files.length === 0) {
      throw new Error('dispatchNativeFileDrag requires at least one file path');
    }
    const detachAfter = options?.detachAfter ?? false;
    try {
      return await this.transport.sendCommand<{ ok: boolean; method: string; filesCount: number }>(
        this.clientId,
        'upload.dragDrop',
        {
          tabId: this.tabId,
          files: Array.from(files),
          x,
          y,
          detachAfter,
          preserveFocusEmulation: options?.preserveFocusEmulation ?? false,
        },
        30_000,
      );
    } finally {
      if (detachAfter) {
        this.attached = false;
        this.transport.off('cdpEvent', this.boundCdpEvent);
        this.transport.off('cdpDetached', this.boundCdpDetached);
        this.eventListeners.clear();
      }
    }
  }

  public async waitForSelector(
    selector: string,
    timeoutMs = 15_000,
    pollIntervalMs = 200,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const expr = `Boolean(document.querySelector(${JSON.stringify(selector)}))`;
    while (Date.now() <= deadline) {
      const found = await this.evaluate<boolean>(expr, { awaitPromise: false });
      if (found) return true;
      await sleep(pollIntervalMs);
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for selector "${selector}"`);
  }

  public async startDownloadAndWait(
    options: ControlledDownloadOptions,
  ): Promise<{ downloadId: number; filePath: string }> {
    const deadline = Date.now() + (options.timeoutMs ?? 120_000);
    // Only a terminal browser interruption proves the original download has stopped.
    // A missing acknowledgement, timeout or cancellation must never start another copy.
    for (let retry = 0; ; retry++) {
      options.signal?.throwIfAborted();
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Download timed out');
      try {
        return await this.downloadOnce(options, retry ? randomUUID() : options.correlationId ?? randomUUID(), remaining);
      } catch (err) {
        const delay = retry === 0 ? 1500 : 3500;
        if (!options.retryTransient || !(err instanceof DownloadInterrupted) ||
            !['SERVER_FAILED', 'NETWORK_FAILED', 'NETWORK_TIMEOUT', 'NETWORK_DISCONNECTED', 'SERVER_CONTENT_LENGTH_MISMATCH'].includes(err.reason) ||
            retry >= 2 || Date.now() + delay >= deadline || options.signal?.aborted) throw err;
        options.onProgress?.(0);
        await waitForRetry(delay, undefined, { signal: options.signal });
      }
    }
  }

  private async downloadOnce(
    options: ControlledDownloadOptions, correlationId: string, timeoutMs: number,
  ): Promise<{ downloadId: number; filePath: string }> {
    const pollIntervalMs = options.pollIntervalMs ?? 1_500;

    let downloadId = -1;
    let settled = false;
    let lastPercent = 0;

    const completionPromise = new Promise<{ downloadId: number; filePath: string }>(
      (resolve, reject) => {
        const cleanup = () => {
          settled = true;
          clearTimeout(timer);
          clearInterval(poller);
          this.transport.off('downloadEvent', onDownloadEvent);
        };

        const timer = setTimeout(() => {
          if (settled) return;
          cleanup();
          reject(new Error(`Download timed out after ${timeoutMs}ms for ${options.filename}`));
        }, timeoutMs);

        const handleEvent = (ev: BridgeDownloadEvent) => {
          if (settled) return;
          if (ev.clientId !== this.clientId) return;
          const matchesId = downloadId >= 0 && ev.downloadId === downloadId;
          const matchesCorr = ev.correlationId === correlationId;
          if (!matchesId && !matchesCorr) return;

          if (ev.state === 'complete') {
            cleanup();
            resolve({
              downloadId: ev.downloadId,
              filePath: ev.filename ?? options.filename,
            });
          } else if (ev.state === 'interrupted') {
            cleanup();
            reject(new DownloadInterrupted(ev.error ?? 'unknown error'));
          } else if (ev.state === 'in_progress' && ev.totalBytes && ev.totalBytes > 0 &&
              Number.isFinite(ev.bytesReceived) && (ev.bytesReceived ?? 0) > 0) {
            const percent = Math.min(99, Math.floor((ev.bytesReceived! / ev.totalBytes) * 100));
            if (percent > lastPercent) {
              lastPercent = percent;
              options.onProgress?.(percent);
            }
          }
        };

        const onDownloadEvent = (ev: BridgeDownloadEvent) => {
          handleEvent(ev);
        };

        this.transport.on('downloadEvent', onDownloadEvent);

        const poller = setInterval(() => {
          if (settled || downloadId < 0) return;
          void this.transport
            .sendCommand<BridgeDownloadEvent>(
              this.clientId,
              'download.status',
              { downloadId },
              5_000,
            )
            .then((status) => {
              if (!status) return;
              handleEvent({
                ...status,
                clientId: this.clientId,
                downloadId,
                correlationId,
              });
            })
            .catch(() => undefined);
        }, pollIntervalMs);

        void this.transport
          .sendCommand<{ downloadId: number; filename: string }>(
            this.clientId,
            'download.start',
            {
              url: options.url,
              filename: options.filename,
              mediaId: options.mediaId,
              correlationId,
              conflictAction: 'uniquify',
            },
            15_000,
          )
          .then((started) => {
            if (settled) return;
            downloadId = started.downloadId;
          })
          .catch((err: unknown) => {
            if (settled) return;
            cleanup();
            reject(err instanceof Error ? err : new Error(String(err)));
          });
      },
    );

    return completionPromise;
  }
}
