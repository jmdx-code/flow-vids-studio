/**
 * Stateless chrome.debugger (CDP 1.3) relay for the Flow-Vids Studio MV3 extension.
 * Guarantees clean detach on explicit command, external detach, or WebSocket disconnect
 * so Chromium's yellow debugging banner never lingers.
 */

export interface CdpRelayEvent {
  tabId: number;
  method: string;
  params: Record<string, unknown>;
}

export interface CdpRelayCallbacks {
  onEvent: (event: CdpRelayEvent) => void;
  onDetached: (tabId: number, reason: string) => void;
}

type LocalCdpListener = (tabId: number, method: string, params: Record<string, unknown>) => void;

const CDP_PROTOCOL_VERSION = '1.3';
const MAX_NETWORK_POST_DATA_BYTES = 512 * 1024;

function toRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function sanitizeCdpEventParams(
  method: string,
  rawParams: Record<string, unknown>,
): Record<string, unknown> {
  if (method !== 'Network.requestWillBeSent') {
    return rawParams;
  }
  const request = rawParams['request'];
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    return rawParams;
  }
  const reqObj = request as Record<string, unknown>;
  const postData = reqObj['postData'];
  if (typeof postData === 'string' && postData.length > MAX_NETWORK_POST_DATA_BYTES) {
    return {
      ...rawParams,
      request: {
        ...reqObj,
        postData: `${postData.slice(0, MAX_NETWORK_POST_DATA_BYTES)}...[truncated]`,
        postDataTruncated: true,
      },
    };
  }
  return rawParams;
}

export class CdpRelay {
  private readonly attachedTabs = new Set<number>();
  private readonly tabLocks = new Map<number, Promise<void>>();
  private readonly localListeners = new Set<LocalCdpListener>();
  private readonly callbacks: CdpRelayCallbacks;
  private readonly boundOnEvent: (
    source: chrome.debugger.Debuggee,
    method: string,
    params?: object,
  ) => void;
  private readonly boundOnDetach: (
    source: chrome.debugger.Debuggee,
    reason: string,
  ) => void;

  constructor(callbacks: CdpRelayCallbacks) {
    this.callbacks = callbacks;

    this.boundOnEvent = (source, method, params) => {
      const tabId = source.tabId;
      if (typeof tabId !== 'number') return;
      const normalizedParams = sanitizeCdpEventParams(method, toRecord(params));

      for (const listener of this.localListeners) {
        try {
          listener(tabId, method, normalizedParams);
        } catch {
          // Ignore isolated listener errors so relay continues cleanly.
        }
      }

      if (this.attachedTabs.has(tabId)) {
        this.callbacks.onEvent({
          tabId,
          method,
          params: normalizedParams,
        });
      }
    };

    this.boundOnDetach = (source, reason) => {
      const tabId = source.tabId;
      if (typeof tabId !== 'number') return;
      const wasAttached = this.attachedTabs.delete(tabId);
      if (wasAttached) {
        this.callbacks.onDetached(tabId, reason || 'detached');
      }
    };

    if (typeof chrome !== 'undefined' && chrome.debugger) {
      chrome.debugger.onEvent.addListener(this.boundOnEvent);
      chrome.debugger.onDetach.addListener(this.boundOnDetach);
    }
  }

  public dispose(): void {
    if (typeof chrome !== 'undefined' && chrome.debugger) {
      chrome.debugger.onEvent.removeListener(this.boundOnEvent);
      chrome.debugger.onDetach.removeListener(this.boundOnDetach);
    }
    this.localListeners.clear();
  }

  public addLocalListener(listener: LocalCdpListener): () => void {
    this.localListeners.add(listener);
    return () => {
      this.localListeners.delete(listener);
    };
  }

  public isAttached(tabId: number): boolean {
    return this.attachedTabs.has(tabId);
  }

  public getAttachedTabIds(): number[] {
    return Array.from(this.attachedTabs);
  }

  private runSerialized<T>(tabId: number, work: () => Promise<T>): Promise<T> {
    const prev = this.tabLocks.get(tabId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(work);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.tabLocks.set(tabId, tail);
    void tail.finally(() => {
      if (this.tabLocks.get(tabId) === tail) {
        this.tabLocks.delete(tabId);
      }
    });
    return next;
  }

  public async attach(tabId: number): Promise<{ attached: boolean; tabId: number }> {
    return this.runSerialized(tabId, async () => {
      if (this.attachedTabs.has(tabId)) {
        return { attached: true, tabId };
      }
      try {
        await chrome.debugger.attach({ tabId }, CDP_PROTOCOL_VERSION);
        this.attachedTabs.add(tabId);
        return { attached: true, tabId };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        if (/already attached to the tab with id/i.test(message)) {
          this.attachedTabs.add(tabId);
          return { attached: true, tabId };
        }
        throw new Error(`Failed to attach debugger to tab ${tabId}: ${message}`);
      }
    });
  }

  public async detach(tabId: number): Promise<{ detached: boolean; tabId: number }> {
    return this.runSerialized(tabId, async () => {
      const had = this.attachedTabs.delete(tabId);
      try {
        await chrome.debugger.detach({ tabId });
        return { detached: true, tabId };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        if (/not attached/i.test(message) || /no tab with given id/i.test(message)) {
          return { detached: had, tabId };
        }
        return { detached: had, tabId };
      }
    });
  }

  public async detachAll(): Promise<number[]> {
    const tabIds = new Set<number>(this.attachedTabs);

    // Also inspect live Chrome debugger targets in case service worker restarted
    // while a tab remained attached from an earlier execution.
    if (typeof chrome !== 'undefined' && chrome.debugger?.getTargets) {
      try {
        const targets = await chrome.debugger.getTargets();
        for (const target of targets) {
          if (target.attached && typeof target.tabId === 'number') {
            tabIds.add(target.tabId);
          }
        }
      } catch {
        // Ignore target enumeration failure during shutdown.
      }
    }

    const detachedTabIds: number[] = [];
    for (const tabId of tabIds) {
      const res = await this.detach(tabId);
      if (res.detached) {
        detachedTabIds.push(tabId);
      }
    }
    return detachedTabIds;
  }

  public async sendCommand<T = Record<string, unknown>>(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T> {
    if (!this.attachedTabs.has(tabId)) {
      await this.attach(tabId);
    }
    try {
      const result = await chrome.debugger.sendCommand({ tabId }, method, params);
      return (result ?? {}) as T;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (/not attached/i.test(message)) {
        this.attachedTabs.delete(tabId);
      }
      throw new Error(`CDP ${method} on tab ${tabId} failed: ${message}`);
    }
  }
}
