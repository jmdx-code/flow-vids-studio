import type { PlatformId } from '../../shared/platform-models.js';
import { CdpSessionRelay, type CdpBridgeTransport } from '../bridge/cdp-session-relay.js';
import { TabWorkerCluster } from '../bridge/tab-worker-cluster.js';
import type { WsGateway } from '../bridge/ws-gateway.js';
import {
  validateFlowLocalAssetPath,
  type AccountProbeResult,
  type AutomationDriver,
  type FailoverCode,
  type GenerationDriverInput,
  type GenerationDriverResult,
} from './flow-driver.js';
import type { DismissPopupsResult } from './popup-dismiss.js';
import { attachCdpSubmissionSessionCapture } from './shared/cdp-network-capture.js';
import {
  VIDS_DEFAULT_DURATION_SEC,
  VIDS_MAX_DURATION_SEC,
  VIDS_MIN_DURATION_SEC,
  clampVidsDurationSec,
  classifyVidsHttpError,
  isVidsNetworkUrl,
  mapVidsWorkerPollFailure,
  parseVidsQuotaMessage,
  type VidsHttpErrorClassification,
  type VidsQuotaKind,
  type VidsQuotaParseResult,
} from './vids/vids-parsers.js';
import {
  buildVidsCheckImagePreviewScript,
  buildVidsCheckPromptTextScript,
  buildVidsClickAddImageScript,
  buildVidsDismissPopupsScript,
  buildVidsFocusAndClearPromptScript,
  buildVidsInjectPromptScript,
  buildVidsInspectSubmitButtonScript,
  buildVidsPollScript,
  buildVidsPostClickVerifyScript,
  buildVidsPrepareSidebarScript,
  buildVidsProbeScript,
  buildVidsScanCardsScript,
  buildVidsSettingsScript,
  buildVidsSnapshotScript,
  buildVidsStartFrameDropPointScript,
  buildVidsUploadTriggerScript,
  buildVidsWaitAndSubmitScript,
} from './vids/vids-scripts.js';
import {
  executeVidsSubmitPhase,
  type VidsBaselineSnapshot,
} from './vids/vids-submit-session.js';

export {
  VIDS_DEFAULT_DURATION_SEC,
  VIDS_MAX_DURATION_SEC,
  VIDS_MIN_DURATION_SEC,
  clampVidsDurationSec,
  classifyVidsHttpError,
  parseVidsQuotaMessage,
  type VidsHttpErrorClassification,
  type VidsQuotaKind,
  type VidsQuotaParseResult,
} from './vids/vids-parsers.js';
export {
  buildVidsCheckImagePreviewScript,
  buildVidsCheckPromptTextScript,
  buildVidsClickAddImageScript,
  buildVidsDismissPopupsScript,
  buildVidsFocusAndClearPromptScript,
  buildVidsInjectPromptScript,
  buildVidsInspectSubmitButtonScript,
  buildVidsPollScript,
  buildVidsPostClickVerifyScript,
  buildVidsPrepareSidebarScript,
  buildVidsProbeScript,
  buildVidsScanCardsScript,
  buildVidsSettingsScript,
  buildVidsSnapshotScript,
  buildVidsStartFrameDropPointScript,
  buildVidsUploadTriggerScript,
  buildVidsWaitAndSubmitScript,
} from './vids/vids-scripts.js';

/**
 * Google Vids Automation Driver.
 *
 * CRITICAL SAFETY INVARIANT:
 * Google Vids seals `Object.prototype` and performs strict runtime integrity checks.
 * Therefore this driver NEVER touches, wraps, or mutates `window.fetch`,
 * `XMLHttpRequest.prototype`, or `Object.prototype` in any injected script.
 * All HTTP 429 / 403 / 401 / quota interception is performed exclusively via
 * out-of-band CDP `Network.responseReceived` + `Network.loadingFinished` + `Network.getResponseBody` events.
 */

export interface VidsDriverOptions {
  /**
   * When true, supplying a non-null `endAssetPath` returns an explicit failure result.
   * When false (default), `endAssetPath` is safely ignored and NEVER uploaded/attached
   * because Google Vids does not support end-frames.
   */
  rejectEndFrame?: boolean;
  /** Optional TabWorkerCluster for zero-CDP ISOLATED-world polling during generation. */
  tabWorkerCluster?: TabWorkerCluster;
  /**
   * Event-driven post-submit CDP capture window (ms, max 3000ms, default 2500ms)
   * before detaching CDP prior to ISOLATED-world polling.
   */
  submitCaptureWindowMs?: number;
}

export interface VidsScannedClipCard {
  generationId: string | null;
  mediaId: string | null;
  videoSrc: string | null;
  prompt: string | null;
  inProgress: boolean;
  failed: boolean;
}

export interface VidsScanReadyClipsResult {
  url: string;
  cards: VidsScannedClipCard[];
  errorCount: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isWsGatewayLike(transport: CdpBridgeTransport): boolean {
  const rec = transport as unknown as Partial<WsGateway>;
  return typeof rec.isClientConnected === 'function' && typeof rec.getClient === 'function';
}

export class VidsAutomationDriver implements AutomationDriver {
  public readonly platform: PlatformId = 'vids';
  private readonly transport: CdpBridgeTransport;
  private readonly options: VidsDriverOptions;
  private readonly tabWorkerCluster: TabWorkerCluster | null;

  constructor(transport: CdpBridgeTransport, options: VidsDriverOptions = {}) {
    this.transport = transport;
    this.options = options;
    this.tabWorkerCluster =
      options.tabWorkerCluster ??
      (isWsGatewayLike(transport) ? new TabWorkerCluster(transport as unknown as WsGateway) : null);
  }

  public async probeAccount(clientId: string, tabId: number): Promise<AccountProbeResult> {
    if (this.tabWorkerCluster && this.tabWorkerCluster.isSupported(clientId)) {
      const res = await this.tabWorkerCluster.call<{ email?: string | null }>({
        clientId,
        tabId,
        workerKey: 'studio--vids',
        method: 'checkGateAndAccount',
        timeoutMs: 20_000,
      });
      return {
        email: res?.email ?? null,
        creditsBalance: null,
      };
    }

    const session = new CdpSessionRelay(this.transport, clientId, tabId);
    return session.withAttached(async (cdp) => {
      const probe = await cdp.evaluate<{ email: string | null }>(buildVidsProbeScript());
      return {
        email: probe?.email ?? null,
        creditsBalance: null,
      };
    });
  }

  /**
   * Read-only scan of generated / in-progress / failed Vids video cards on the active tab,
   * used for post-submit timeout recovery and clip auto-claim.
   */
  public async scanReadyClips(
    clientId: string,
    tabId: number,
    options?: { maxCards?: number; pageUrl?: string },
  ): Promise<VidsScanReadyClipsResult> {
    const maxCards = options?.maxCards ?? 24;
    type RawCard = {
      generationId?: string | null;
      mediaId?: string | null;
      videoSrc?: string | null;
      src?: string | null;
      url?: string | null;
      prompt?: string | null;
      promptText?: string | null;
      inProgress?: boolean;
      hasProgress?: boolean;
      failed?: boolean;
      isError?: boolean;
    };

    const normalizeResult = (raw: {
      url?: string;
      cards?: RawCard[];
      errorCount?: number;
    } | null): VidsScanReadyClipsResult => {
      const cards: VidsScannedClipCard[] = Array.isArray(raw?.cards)
        ? raw.cards.map((c) => {
            const gid = String(c.generationId ?? c.mediaId ?? '').trim() || null;
            const rawSrc = String(c.videoSrc ?? c.src ?? c.url ?? '').trim();
            return {
              generationId: gid,
              mediaId: gid,
              videoSrc: rawSrc.startsWith('https://') ? rawSrc : null,
              prompt: String(c.prompt ?? c.promptText ?? '').trim() || null,
              inProgress: Boolean(c.inProgress || c.hasProgress),
              failed: Boolean(c.failed || c.isError),
            };
          })
        : [];
      return {
        url: raw?.url || options?.pageUrl || '',
        cards,
        errorCount: typeof raw?.errorCount === 'number' ? raw.errorCount : 0,
      };
    };

    if (this.tabWorkerCluster && this.tabWorkerCluster.isSupported(clientId)) {
      const workerRes = await this.tabWorkerCluster.call<{
        url?: string;
        cards?: RawCard[];
        errorCount?: number;
      }>({
        clientId,
        tabId,
        workerKey: 'studio--vids',
        method: 'scanVidsVideoCards',
        params: { maxCards },
        timeoutMs: 12_000,
      });
      return normalizeResult(workerRes);
    }

    const session = new CdpSessionRelay(this.transport, clientId, tabId);
    const domRes = await session.withAttached((cdp) =>
      cdp.evaluate<{ url?: string; cards?: RawCard[]; errorCount?: number }>(
        buildVidsScanCardsScript(maxCards),
      ),
    );
    return normalizeResult(domRes);
  }

  public async generate(input: GenerationDriverInput): Promise<GenerationDriverResult> {
    // Google Vids does NOT support end-frames.
    if (input.endAssetPath !== null && this.options.rejectEndFrame) {
      return {
        ok: false,
        email: null,
        creditsBefore: null,
        creditsAfter: null,
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: null,
        error: 'Google Vids does not support end-frame images',
      };
    }

    // Validate optional start-frame image path upfront (NEVER touch endAssetPath).
    let validatedStartPath: string | null = null;
    if (input.startAssetPath !== null) {
      try {
        validatedStartPath = validateFlowLocalAssetPath(
          input.startAssetPath,
          input.allowedAssetRoots,
        );
      } catch (err: unknown) {
        return {
          ok: false,
          email: null,
          creditsBefore: null,
          creditsAfter: null,
          mediaId: null,
          downloadUrl: null,
          downloadedFilePath: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const clampedDurationSec = clampVidsDurationSec(input.durationSec);
    if (this.tabWorkerCluster && this.tabWorkerCluster.isSupported(input.clientId)) {
      return await this.generateViaIsolatedWorker(
        this.tabWorkerCluster,
        input,
        validatedStartPath,
        clampedDurationSec,
      );
    }

    const maxWaitMs = input.maxWaitMs ?? 360_000;
    const pollIntervalMs = input.pollIntervalMs ?? 1_500;

    let activeTabId = input.tabId;
    let openedTempTabId: number | null = null;
    let email: string | null = null;
    let hasSubmitted = false;

    try {
      if (input.useTempTab) {
        const opened = await this.transport.sendCommand<{ tabId: number; url: string }>(
          input.clientId,
          'tabs.openTemp',
          { url: input.tempTabUrl ?? 'https://docs.google.com/videos/create', active: false },
          15_000,
        );
        activeTabId = opened.tabId;
        openedTempTabId = opened.tabId;
      }

      const session = new CdpSessionRelay(this.transport, input.clientId, activeTabId);
      return await session.withAttached(async (cdp) => {
        const netCapture = await attachCdpSubmissionSessionCapture<FailoverCode>(cdp, {
          isTargetUrl: isVidsNetworkUrl,
          classifyHttpError: classifyVidsHttpError,
          maxTrackedRequests: 256,
        });

        let clickAttemptStarted = false;
        let observedPostRequest = false;
        const postReqIds = new Set<string>();
        const offReq = cdp.on('Network.requestWillBeSent', (params) => {
          if (!clickAttemptStarted) return;
          const req = params['request'] as Record<string, unknown> | undefined;
          const reqId = params['requestId'];
          const url = typeof req?.['url'] === 'string' ? req['url'] : '';
          const method = typeof req?.['method'] === 'string' ? req['method'].toUpperCase() : '';
          if (method === 'POST' && isVidsNetworkUrl(url) && typeof reqId === 'string') {
            postReqIds.add(reqId);
            observedPostRequest = true;
          }
        });

        try {
          // 0. Dismiss benign popups/welcome modals first (gate-safe)
          const preDismiss = await cdp
            .evaluate<DismissPopupsResult>(buildVidsDismissPopupsScript())
            .catch(() => null);
          if (preDismiss?.gateDetected === 'verification') {
            return {
              ok: false,
              email,
              creditsBefore: null,
              creditsAfter: null,
              mediaId: null,
              downloadUrl: null,
              downloadedFilePath: null,
              failoverCode: 'unusual_activity',
              error: 'Google Vids reported verification check',
              tempTabId: openedTempTabId,
            };
          }
          if (preDismiss?.gateDetected === 'auth') {
            return {
              ok: false,
              email,
              creditsBefore: null,
              creditsAfter: null,
              mediaId: null,
              downloadUrl: null,
              downloadedFilePath: null,
              failoverCode: 'auth_expired',
              error: 'Google Vids login session expired',
              tempTabId: openedTempTabId,
            };
          }

          // 1. Probe Vids page, account email, and existing quota banners
          input.onProgress?.({ stage: 'probing', progress: 0, message: 'Probing Google Vids editor & account' });
          let probe = await cdp.evaluate<{
            email: string | null;
            authRedirect: boolean;
            inEditor?: boolean;
            sidebarOpen: boolean;
            editorReady: boolean;
            quotaBannerText: string;
          }>(buildVidsProbeScript());

          if (probe?.inEditor === false && !probe.authRedirect) {
            input.onProgress?.({ stage: 'probing', progress: 0, message: 'Navigating to Google Vids video editor' });
            await cdp.send('Page.navigate', { url: 'https://docs.google.com/videos/create' });
            const navDeadline = Date.now() + 15_000;
            while (Date.now() < navDeadline) {
              await sleep(500);
              probe = await cdp.evaluate<{
                email: string | null;
                authRedirect: boolean;
                inEditor?: boolean;
                sidebarOpen: boolean;
                editorReady: boolean;
                quotaBannerText: string;
              }>(buildVidsProbeScript());
              if (probe?.authRedirect || probe?.inEditor) {
                break;
              }
            }
            if (!probe?.authRedirect && probe?.inEditor === false) {
              throw new Error('Google Vids tab could not enter an editable /videos/d/ document');
            }
            await cdp.evaluate(buildVidsDismissPopupsScript()).catch(() => null);
          }

          email = probe?.email ?? null;
          if (probe?.authRedirect) {
            return {
              ok: false,
              email,
              creditsBefore: null,
              creditsAfter: null,
              mediaId: null,
              downloadUrl: null,
              downloadedFilePath: null,
              failoverCode: 'auth_expired',
              error: 'Redirected to accounts.google.com — Google Vids login expired',
              tempTabId: openedTempTabId,
            };
          }

          if (probe?.quotaBannerText) {
            const parsedQuota = parseVidsQuotaMessage(probe.quotaBannerText);
            if (parsedQuota.failoverCode) {
              return {
                ok: false,
                email,
                creditsBefore: null,
                creditsAfter: null,
                mediaId: null,
                downloadUrl: null,
                downloadedFilePath: null,
                failoverCode: parsedQuota.failoverCode,
                error: parsedQuota.reason ?? 'Google Vids quota limit reached',
                tempTabId: openedTempTabId,
              };
            }
          }

          // 2..7. Shared submit phase (dismiss -> prepare sidebar -> settings -> start frame -> prompt -> baseline -> click)
          const submitRes = await executeVidsSubmitPhase(cdp, {
            input,
            validatedStartPath,
            clampedDurationSec,
            focusEmulated: netCapture.isFocusEmulated(),
            onClickAttempt: () => {
              clickAttemptStarted = true;
            },
            hasNetworkActivity: () => observedPostRequest || netCapture.getFailover() !== null,
            onSubmittedClick: () => {
              hasSubmitted = true;
            },
          });
          if (!submitRes.ok) {
            return {
              ok: false,
              email,
              creditsBefore: null,
              creditsAfter: null,
              mediaId: null,
              downloadUrl: null,
              downloadedFilePath: null,
              alreadySubmitted: false,
              ...(submitRes.errorCode ? { errorCode: submitRes.errorCode } : {}),
              ...(submitRes.failoverCode ? { failoverCode: submitRes.failoverCode } : {}),
              error: submitRes.error,
              tempTabId: openedTempTabId,
            };
          }

          const actualAppliedDurationSec = submitRes.appliedDurationSec ?? clampedDurationSec;

          // 8. Poll CDP Network + Vids DOM for completion or quota failover
          input.onProgress?.({ stage: 'polling', progress: 0, message: 'Waiting for Google Vids generation' });
          const deadline = Date.now() + maxWaitMs;
          let readyUrl: string | null = null;
          let readyMediaId: string | null = null;

          while (Date.now() <= deadline) {
            if (input.signal?.aborted) {
              throw new Error('Google Vids generation aborted');
            }
            await netCapture.flushPendingBodies();
            const netFail = netCapture.getFailover();
            if (netFail !== null) {
              return {
                ok: false,
                email,
                creditsBefore: null,
                creditsAfter: null,
                mediaId: null,
                downloadUrl: null,
                downloadedFilePath: null,
                appliedDurationSec: actualAppliedDurationSec,
                failoverCode: netFail.code,
                httpStatus: netFail.httpStatus,
                error: netFail.reason,
                tempTabId: openedTempTabId,
              };
            }

            const poll = await cdp.evaluate<{
              ready: boolean;
              failed: boolean;
              errorText: string | null;
              mediaId: string | null;
              url: string | null;
            }>(buildVidsPollScript(submitRes.baseline));

            if (poll?.failed) {
              const classified = parseVidsQuotaMessage(poll.errorText ?? '');
              return {
                ok: false,
                email,
                creditsBefore: null,
                creditsAfter: null,
                mediaId: null,
                downloadUrl: null,
                downloadedFilePath: null,
                appliedDurationSec: actualAppliedDurationSec,
                failoverCode: classified.failoverCode,
                error: poll.errorText ?? 'Google Vids generation failed',
                tempTabId: openedTempTabId,
              };
            }

            if (poll?.ready && poll.url) {
              readyUrl = poll.url;
              readyMediaId = poll.mediaId ?? `vids_${input.segmentId}`;
              break;
            }

            await sleep(pollIntervalMs);
          }

          if (!readyUrl || !readyMediaId) {
            return {
              ok: false,
              email,
              creditsBefore: null,
              creditsAfter: null,
              mediaId: null,
              downloadUrl: null,
              downloadedFilePath: null,
              appliedDurationSec: actualAppliedDurationSec,
              alreadySubmitted: true,
              error: `Google Vids generation timed out after ${maxWaitMs}ms`,
              tempTabId: openedTempTabId,
            };
          }

          // 9. Controlled download
          input.onProgress?.({ stage: 'downloading', progress: 0, message: 'Downloading Google Vids clip' });
          const dl = await cdp.startDownloadAndWait({
            url: readyUrl,
            filename: input.downloadFilename,
            mediaId: readyMediaId,
          });

          input.onProgress?.({ stage: 'ready', progress: 100, message: 'Google Vids clip downloaded' });
          return {
            ok: true,
            email,
            creditsBefore: null,
            creditsAfter: null,
            mediaId: readyMediaId,
            downloadUrl: readyUrl,
            downloadedFilePath: dl.filePath,
            appliedDurationSec: actualAppliedDurationSec,
            assignedClientId: input.clientId,
            assignedTabId: activeTabId,
            tempTabId: openedTempTabId,
          };
        } finally {
          offReq();
          postReqIds.clear();
          await netCapture.dispose();
        }
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const isDisconnect = /not connected|not attached|disconnected|detached|aborted/i.test(message);
      return {
        ok: false,
        email,
        creditsBefore: null,
        creditsAfter: null,
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: null,
        alreadySubmitted: hasSubmitted,
        failoverCode: isDisconnect ? 'browser_disconnected' : undefined,
        error: message,
        tempTabId: openedTempTabId,
      };
    } finally {
      if (openedTempTabId !== null) {
        await this.transport
          .sendCommand(input.clientId, 'tabs.closeTemp', { tabId: openedTempTabId }, 5_000)
          .catch(() => undefined);
      }
    }
  }

  private async generateViaIsolatedWorker(
    cluster: TabWorkerCluster,
    input: GenerationDriverInput,
    validatedStartPath: string | null,
    clampedDurationSec: number,
  ): Promise<GenerationDriverResult> {
    const maxWaitMs = input.maxWaitMs ?? 360_000;
    const pollIntervalMs = input.pollIntervalMs ?? 1_500;
    const submitCaptureWindowMs = Math.max(0, Math.min(3_000, this.options.submitCaptureWindowMs ?? 2_500));

    let activeTabId = input.tabId;
    let openedTempTabId: number | null = null;
    let email: string | null = input.knownEmail ?? null;
    let currentPageUrl = input.knownPageUrl ?? '';
    let hasSubmitted = false;
    let submittedAt = 0;
    let actualAppliedDurationSec = clampedDurationSec;

    try {
      if (input.useTempTab) {
        const opened = await this.transport.sendCommand<{ tabId: number; url: string }>(
          input.clientId,
          'tabs.openTemp',
          { url: input.tempTabUrl ?? 'https://docs.google.com/videos/create', active: false },
          15_000,
        );
        activeTabId = opened.tabId;
        openedTempTabId = opened.tabId;
      }

      let handle = await cluster.ensure(
        {
          clientId: input.clientId,
          workerKey: 'studio--vids',
          url: 'https://docs.google.com/videos/create',
          tabId: activeTabId,
          reuseExisting: true,
          openIfMissing: false,
        },
        input.signal,
      );
      activeTabId = handle.tabId;
      if (handle.url) currentPageUrl = handle.url;

      // 1. Pre-flight ISOLATED-world gate & account check (zero CDP)
      input.onProgress?.({ stage: 'probing', progress: 0, message: 'Probing Google Vids editor & account' });
      const gateRes = await handle.call<{
        email?: string | null;
        url?: string;
      }>('checkGateAndAccount', undefined, { signal: input.signal });
      if (gateRes?.email) email = gateRes.email;
      if (gateRes?.url) currentPageUrl = gateRes.url;

      const preErr = await handle
        .call<{
          hasError: boolean;
          errorCode?: string;
          failoverCode?: string;
          quotaKind?: string;
          httpStatus?: number;
          error?: string;
        }>('checkVidsErrorState', undefined, { signal: input.signal })
        .catch(() => null);
      if (preErr?.hasError) {
        const mapped = mapVidsWorkerPollFailure({
          errorCode: preErr.errorCode,
          failoverCode: preErr.failoverCode,
          quotaKind: preErr.quotaKind,
          httpStatus: preErr.httpStatus,
          errorText: preErr.error,
        });
        return {
          ok: false,
          email,
          creditsBefore: null,
          creditsAfter: null,
          mediaId: null,
          downloadUrl: null,
          downloadedFilePath: null,
          appliedDurationSec: actualAppliedDurationSec,
          assignedClientId: input.clientId,
          assignedTabId: activeTabId,
          errorCode: mapped.errorCode,
          failoverCode: mapped.failoverCode,
          httpStatus: mapped.httpStatus,
          error: mapped.reason,
          tempTabId: openedTempTabId,
        };
      }

      // 2. Short scoped CDP attach ONLY for sidebar prep, settings, upload, prompt inject & submit.
      //    Event-driven capture window waits at most `submitCaptureWindowMs` for confirmed POST/error,
      //    then detaches CDP + focus emulation IMMEDIATELY before long generation polling!
      let baseline: VidsBaselineSnapshot = {
        genIds: [],
        videoSrcs: [],
        failedCount: 0,
        failedTexts: [],
        alertTexts: [],
      };

      const shortCdpSession = new CdpSessionRelay(this.transport, input.clientId, activeTabId);
      const submitPhaseFailure = await shortCdpSession.withAttached<{
        failoverCode?: FailoverCode;
        errorCode?: string;
        httpStatus?: number;
        error: string;
      } | null>(async (cdp) => {
        const netCapture = await attachCdpSubmissionSessionCapture<FailoverCode>(cdp, {
          isTargetUrl: isVidsNetworkUrl,
          classifyHttpError: classifyVidsHttpError,
          maxTrackedRequests: 128,
        });

        let clickAttemptStarted = false;
        let observedPostRequest = false;
        let confirmedPostResponse = false;
        const postRequestIds = new Set<string>();

        const offReq = cdp.on('Network.requestWillBeSent', (params) => {
          if (!clickAttemptStarted) return;
          const req = params['request'] as Record<string, unknown> | undefined;
          const reqId = params['requestId'];
          const url = typeof req?.['url'] === 'string' ? req['url'] : '';
          const method = typeof req?.['method'] === 'string' ? req['method'].toUpperCase() : '';
          if (method === 'POST' && isVidsNetworkUrl(url) && typeof reqId === 'string') {
            postRequestIds.add(reqId);
            observedPostRequest = true;
          }
        });

        const offResp = cdp.on('Network.responseReceived', (params) => {
          const reqId = params['requestId'];
          const resp = params['response'] as Record<string, unknown> | undefined;
          if (typeof reqId !== 'string' || !resp) return;
          const url = typeof resp['url'] === 'string' ? resp['url'] : '';
          const status = typeof resp['status'] === 'number' ? resp['status'] : 0;
          if (!isVidsNetworkUrl(url)) return;
          if (
            postRequestIds.has(reqId) &&
            (status === 200 || status === 401 || status === 403 || status === 429 || status >= 500)
          ) {
            confirmedPostResponse = true;
          } else if (
            clickAttemptStarted &&
            (status === 401 || status === 403 || status === 429 || status >= 500)
          ) {
            confirmedPostResponse = true;
          }
        });

        try {
          const submitRes = await executeVidsSubmitPhase(cdp, {
            input,
            validatedStartPath,
            clampedDurationSec,
            focusEmulated: netCapture.isFocusEmulated(),
            takeBaseline: async () => {
              const workerBaseline = await handle
                .call<VidsBaselineSnapshot>('snapshotVidsBaseline', undefined, { signal: input.signal })
                .catch(() => null);
              if (workerBaseline) return workerBaseline;
              return cdp
                .evaluate<{ genIds: string[]; videoSrcs: string[]; failedCount: number }>(
                  buildVidsSnapshotScript(),
                )
                .catch(() => null);
            },
            onClickAttempt: () => {
              clickAttemptStarted = true;
            },
            hasNetworkActivity: () =>
              observedPostRequest || confirmedPostResponse || netCapture.getFailover() !== null,
            onSubmittedClick: (ts) => {
              hasSubmitted = true;
              submittedAt = ts;
            },
          });

          if (!submitRes.ok) {
            return {
              ...(submitRes.failoverCode ? { failoverCode: submitRes.failoverCode } : {}),
              ...(submitRes.errorCode ? { errorCode: submitRes.errorCode } : {}),
              error: submitRes.error,
            };
          }

          baseline = submitRes.baseline;
          actualAppliedDurationSec = submitRes.appliedDurationSec ?? clampedDurationSec;

          if (submitCaptureWindowMs > 0) {
            const captureDeadline = Date.now() + submitCaptureWindowMs;
            while (Date.now() < captureDeadline) {
              await netCapture.flushPendingBodies();
              if (netCapture.getFailover() !== null || confirmedPostResponse) {
                break;
              }
              await sleep(Math.min(50, Math.max(5, captureDeadline - Date.now())));
            }
          }
          await netCapture.flushPendingBodies();
          const netFail = netCapture.getFailover();
          if (netFail !== null) {
            return {
              failoverCode: netFail.code,
              httpStatus: netFail.httpStatus,
              error: netFail.reason,
            };
          }
          return null;
        } finally {
          offReq();
          offResp();
          postRequestIds.clear();
          await netCapture.dispose();
        }
      });

      if (submitPhaseFailure) {
        return {
          ok: false,
          email,
          creditsBefore: null,
          creditsAfter: null,
          mediaId: null,
          downloadUrl: null,
          downloadedFilePath: null,
          appliedDurationSec: actualAppliedDurationSec,
          alreadySubmitted: hasSubmitted,
          assignedClientId: input.clientId,
          assignedTabId: activeTabId,
          submittedAt: submittedAt || null,
          ...(submitPhaseFailure.errorCode ? { errorCode: submitPhaseFailure.errorCode } : {}),
          ...(submitPhaseFailure.failoverCode ? { failoverCode: submitPhaseFailure.failoverCode } : {}),
          httpStatus: submitPhaseFailure.httpStatus,
          error: submitPhaseFailure.error,
          tempTabId: openedTempTabId,
        };
      }

      input.onSubmitted?.({
        email,
        pageUrl: currentPageUrl,
        mediaId: null,
      });
      input.onSubmissionTelemetry?.({
        email,
        pageUrl: currentPageUrl,
        assignedClientId: input.clientId,
        assignedTabId: activeTabId,
        submittedAt,
        assetSignature: null,
      });

      // 3. Long generation polling strictly via ISOLATED-world `studio--vids.ts` (zero CDP attached!)
      input.onProgress?.({ stage: 'polling', progress: 0, message: 'Waiting for Google Vids generation' });
      const deadline = Date.now() + maxWaitMs;
      let readyUrl: string | null = null;
      let readyMediaId: string | null = null;
      let selfHealAttempted = false;

      const pollParams = {
        baselineGenIds: baseline.genIds,
        baselineVideoSrcs: baseline.videoSrcs,
        baselineFailedCount: baseline.failedCount,
        ...(baseline.failedTexts ? { baselineFailedTexts: baseline.failedTexts } : {}),
        ...(baseline.alertTexts ? { baselineAlertTexts: baseline.alertTexts } : {}),
      };

      while (Date.now() <= deadline) {
        if (input.signal?.aborted) {
          throw new Error('Google Vids generation aborted');
        }

        let poll: {
          state?: 'ready' | 'error' | 'in_progress' | 'waiting';
          ready: boolean;
          failed: boolean;
          errorCode?: string;
          failoverCode?: string;
          quotaKind?: string;
          httpStatus?: number;
          errorText: string | null;
          error?: string;
          mediaId: string | null;
          url: string | null;
        };

        try {
          poll = await handle.call('pollVidsGenerationStatus', pollParams, { signal: input.signal });
        } catch (pollErr: unknown) {
          if (input.signal?.aborted) throw pollErr;
          const errMsg = pollErr instanceof Error ? pollErr.message : String(pollErr);
          const rawCode =
            pollErr !== null && typeof pollErr === 'object' && 'code' in pollErr
              ? String((pollErr as { code?: unknown }).code || '').toUpperCase()
              : '';
          const isRecoverablePollErr =
            rawCode === 'WORKER_TIMEOUT' ||
            rawCode === 'TAB_CLOSED' ||
            rawCode === 'TRANSPORT_ERROR' ||
            /TAB_CLOSED|WORKER_TIMEOUT|TRANSPORT_ERROR|timeout|no tab with id/i.test(errMsg);

          if (isRecoverablePollErr && !selfHealAttempted) {
            selfHealAttempted = true;
            try {
              if (rawCode !== 'TAB_CLOSED' && typeof cluster.reloadTab === 'function') {
                await cluster.reloadTab(input.clientId, activeTabId).catch(() => undefined);
              }
              if (typeof cluster.invalidateTabsCache === 'function') {
                cluster.invalidateTabsCache(input.clientId);
              }
              handle = await cluster.ensure(
                {
                  clientId: input.clientId,
                  workerKey: 'studio--vids',
                  url: currentPageUrl || 'https://docs.google.com/videos/create',
                  tabId: rawCode === 'TAB_CLOSED' ? undefined : activeTabId,
                  reuseExisting: true,
                  openIfMissing: false,
                },
                input.signal,
              );
              activeTabId = handle.tabId;
              continue;
            } catch {
              // Fall through to structured error return below.
            }
          }
          throw pollErr;
        }

        if (poll?.failed || poll?.state === 'error') {
          const mapped = mapVidsWorkerPollFailure({
            errorCode: poll.errorCode,
            failoverCode: poll.failoverCode,
            quotaKind: poll.quotaKind,
            httpStatus: poll.httpStatus,
            errorText: poll.errorText ?? poll.error,
          });
          return {
            ok: false,
            email,
            creditsBefore: null,
            creditsAfter: null,
            mediaId: null,
            downloadUrl: null,
            downloadedFilePath: null,
            appliedDurationSec: actualAppliedDurationSec,
            alreadySubmitted: hasSubmitted,
            assignedClientId: input.clientId,
            assignedTabId: activeTabId,
            submittedAt,
            errorCode: mapped.errorCode,
            failoverCode: mapped.failoverCode,
            httpStatus: mapped.httpStatus,
            error: mapped.reason,
            tempTabId: openedTempTabId,
          };
        }

        if (poll?.ready && poll.url) {
          readyUrl = poll.url;
          readyMediaId = poll.mediaId ?? `vids_${input.segmentId}`;
          break;
        }

        await sleep(pollIntervalMs);
      }

      if (!readyUrl || !readyMediaId) {
        const finalErr = await handle
          .call<{
            hasError: boolean;
            errorCode?: string;
            failoverCode?: string;
            quotaKind?: string;
            httpStatus?: number;
            error?: string;
          }>('checkVidsErrorState', pollParams, { signal: input.signal })
          .catch(() => null);
        if (finalErr?.hasError) {
          const mapped = mapVidsWorkerPollFailure({
            errorCode: finalErr.errorCode,
            failoverCode: finalErr.failoverCode,
            quotaKind: finalErr.quotaKind,
            httpStatus: finalErr.httpStatus,
            errorText: finalErr.error,
          });
          return {
            ok: false,
            email,
            creditsBefore: null,
            creditsAfter: null,
            mediaId: null,
            downloadUrl: null,
            downloadedFilePath: null,
            appliedDurationSec: actualAppliedDurationSec,
            alreadySubmitted: hasSubmitted,
            assignedClientId: input.clientId,
            assignedTabId: activeTabId,
            submittedAt,
            errorCode: mapped.errorCode,
            failoverCode: mapped.failoverCode,
            httpStatus: mapped.httpStatus,
            error: mapped.reason,
            tempTabId: openedTempTabId,
          };
        }

        return {
          ok: false,
          email,
          creditsBefore: null,
          creditsAfter: null,
          mediaId: null,
          downloadUrl: null,
          downloadedFilePath: null,
          appliedDurationSec: actualAppliedDurationSec,
          alreadySubmitted: true,
          assignedClientId: input.clientId,
          assignedTabId: activeTabId,
          submittedAt,
          errorCode: 'WORKER_TIMEOUT',
          error: `Google Vids generation timed out after ${maxWaitMs}ms`,
          tempTabId: openedTempTabId,
        };
      }

      // 4. Controlled download via extension download API (no debugger attached)
      input.onProgress?.({ stage: 'downloading', progress: 0, message: 'Downloading Google Vids clip' });
      const dlRelay = new CdpSessionRelay(this.transport, input.clientId, activeTabId);
      const dl = await dlRelay.startDownloadAndWait({
        url: readyUrl,
        filename: input.downloadFilename,
        mediaId: readyMediaId,
      });

      input.onProgress?.({ stage: 'ready', progress: 100, message: 'Google Vids clip downloaded' });
      return {
        ok: true,
        email,
        creditsBefore: null,
        creditsAfter: null,
        mediaId: readyMediaId,
        downloadUrl: readyUrl,
        downloadedFilePath: dl.filePath,
        appliedDurationSec: actualAppliedDurationSec,
        assignedClientId: input.clientId,
        assignedTabId: activeTabId,
        submittedAt,
        tempTabId: openedTempTabId,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const rawCode =
        err !== null && typeof err === 'object' && 'code' in err
          ? String((err as { code?: unknown }).code || '').toUpperCase()
          : '';
      const mapped = mapVidsWorkerPollFailure({
        errorCode: rawCode || undefined,
        errorText: message,
      });
      const isDisconnect =
        rawCode === 'BROWSER_OFFLINE' ||
        rawCode === 'TAB_CLOSED' ||
        /not connected|not attached|disconnected|detached|aborted|tab_closed/i.test(message);

      return {
        ok: false,
        email,
        creditsBefore: null,
        creditsAfter: null,
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: null,
        appliedDurationSec: actualAppliedDurationSec,
        alreadySubmitted: hasSubmitted,
        assignedClientId: input.clientId,
        assignedTabId: activeTabId,
        submittedAt: submittedAt || null,
        errorCode: rawCode || mapped.errorCode,
        failoverCode: mapped.failoverCode ?? (isDisconnect ? 'browser_disconnected' : undefined),
        httpStatus: mapped.httpStatus,
        error: mapped.reason || message,
        tempTabId: openedTempTabId,
      };
    } finally {
      if (openedTempTabId !== null) {
        await this.transport
          .sendCommand(input.clientId, 'tabs.closeTemp', { tabId: openedTempTabId }, 5_000)
          .catch(() => undefined);
      }
    }
  }
}
