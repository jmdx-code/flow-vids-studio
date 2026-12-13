import type { CdpSessionRelay } from '../../bridge/cdp-session-relay.js';

export interface CdpNetworkCaptureFailure<TCode extends string = string> {
  code: TCode;
  reason: string;
  httpStatus?: number;
}

export interface CdpHttpErrorMatch<TCode extends string = string> {
  failoverCode: TCode;
  reason: string;
  retryable?: boolean;
}

export interface CdpNetworkCaptureOptions<TCode extends string = string> {
  isTargetUrl: (url: string) => boolean;
  classifyHttpError: (status: number, bodyText: string) => CdpHttpErrorMatch<TCode> | null;
  maxTrackedRequests?: number;
}

export interface CdpNetworkCaptureHandle<TCode extends string = string> {
  isFocusEmulated: () => boolean;
  getFailover: () => CdpNetworkCaptureFailure<TCode> | null;
  flushPendingBodies: () => Promise<void>;
  dispose: () => Promise<void>;
}

/**
 * Attaches short-lived CDP JavaScript dialog auto-handling, conditional focus emulation,
 * and out-of-band Network response/body error capture (ZERO `window.fetch` or prototype tampering).
 */
export async function attachCdpSubmissionSessionCapture<TCode extends string = string>(
  cdp: CdpSessionRelay,
  options: CdpNetworkCaptureOptions<TCode>,
): Promise<CdpNetworkCaptureHandle<TCode>> {
  await cdp.enableNetworkCapture();
  await cdp.send('Page.enable').catch(() => undefined);

  const tabVisibility = await cdp.evaluate<string>('document.visibilityState').catch(() => 'hidden');
  let focusEmulated = false;
  if (tabVisibility !== 'visible') {
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined);
    await cdp.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => undefined);
    focusEmulated = true;
  }

  const offJsDialog = cdp.on('Page.javascriptDialogOpening', (params) => {
    const dialogType = String(params['type'] ?? '').toLowerCase();
    // Never affirm a site-defined confirm/prompt or consent to leaving the editor.
    const accept = dialogType === 'alert';
    void cdp.send('Page.handleJavaScriptDialog', { accept }).catch(() => undefined);
  });

  const maxTrackedRequests = Math.max(16, options.maxTrackedRequests ?? 256);
  const pendingBodyFetches = new Set<Promise<void>>();
  const trackedRequests = new Map<string, { url: string; status: number }>();
  let networkFailover: CdpNetworkCaptureFailure<TCode> | null = null;

  const trackNetworkRequest = (requestId: string, url: string, status: number): void => {
    if (trackedRequests.has(requestId)) {
      trackedRequests.delete(requestId);
    } else if (trackedRequests.size >= maxTrackedRequests) {
      const oldestKey = trackedRequests.keys().next().value;
      if (oldestKey !== undefined) {
        trackedRequests.delete(oldestKey);
      }
    }
    trackedRequests.set(requestId, { url, status });
  };

  const offResponseReceived = cdp.on('Network.responseReceived', (params) => {
    const requestId = params['requestId'];
    const response = params['response'] as Record<string, unknown> | undefined;
    if (typeof requestId !== 'string' || !response) return;

    const url = typeof response['url'] === 'string' ? response['url'] : '';
    const status = typeof response['status'] === 'number' ? response['status'] : 0;
    if (!options.isTargetUrl(url)) return;

    if (status === 401 || status === 429 || (status >= 500 && status <= 599)) {
      const immediateErr = options.classifyHttpError(status, '');
      if (immediateErr && !networkFailover) {
        networkFailover = {
          code: immediateErr.failoverCode,
          reason: immediateErr.reason,
          httpStatus: status,
        };
      }
      return;
    }

    if (status === 403 || (status >= 200 && status < 300)) {
      trackNetworkRequest(requestId, url, status);
    }
  });

  const offLoadingFinished = cdp.on('Network.loadingFinished', (params) => {
    const requestId = params['requestId'];
    if (typeof requestId !== 'string') return;
    const tracked = trackedRequests.get(requestId);
    if (!tracked) return;
    trackedRequests.delete(requestId);

    const work = (async () => {
      let bodyText = '';
      try {
        const bodyRes = await cdp.getResponseBody(requestId);
        bodyText = bodyRes.base64Encoded
          ? Buffer.from(bodyRes.body, 'base64').toString('utf8')
          : bodyRes.body;
      } catch {
        // Ignore unavailable body.
      }
      const httpErr = options.classifyHttpError(tracked.status, bodyText);
      if (httpErr && !networkFailover) {
        networkFailover = {
          code: httpErr.failoverCode,
          reason: httpErr.reason,
          httpStatus: tracked.status,
        };
      }
    })();

    pendingBodyFetches.add(work);
    void work.finally(() => pendingBodyFetches.delete(work));
  });

  const offLoadingFailed = cdp.on('Network.loadingFailed', (params) => {
    const requestId = params['requestId'];
    if (typeof requestId !== 'string') return;
    const tracked = trackedRequests.get(requestId);
    if (!tracked) return;
    trackedRequests.delete(requestId);

    if (!networkFailover) {
      const fallbackErr = options.classifyHttpError(tracked.status, '');
      if (fallbackErr) {
        networkFailover = {
          code: fallbackErr.failoverCode,
          reason: fallbackErr.reason,
          httpStatus: tracked.status,
        };
      }
    }
  });

  return {
    isFocusEmulated: () => focusEmulated,
    getFailover: () => networkFailover,
    flushPendingBodies: async () => {
      if (pendingBodyFetches.size > 0) {
        await Promise.allSettled(Array.from(pendingBodyFetches));
      }
    },
    dispose: async () => {
      offJsDialog();
      offResponseReceived();
      offLoadingFinished();
      offLoadingFailed();
      trackedRequests.clear();
      if (focusEmulated) {
        await cdp
          .send('Emulation.setFocusEmulationEnabled', { enabled: false })
          .catch(() => undefined);
      }
    },
  };
}
