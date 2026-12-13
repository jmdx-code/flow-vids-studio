import {
  matchClaimableFlowTiles,
  type ClaimableFlowTile,
} from '../../../domain/auto-claim-matcher.js';
import type { FlowModelId } from '../../../shared/platform-models.js';
import { CdpSessionRelay, type CdpBridgeTransport } from '../../bridge/cdp-session-relay.js';
import { MAX_PAGE_RELOADS } from '../driver-contract.js';
import { TabWorkerError, type TabWorkerCluster, type TabWorkerHandle } from '../../bridge/tab-worker-cluster.js';
import type {
  FailoverCode,
  GenerationDriverInput,
  GenerationDriverResult,
} from '../driver-contract.js';
import {
  buildFlowErrorDiagnostic,
  extractUrlMediaId,
  normalizeFlowMediaUrlKey,
  sleep,
  type FlowReadyVideo,
} from './flow-parsers.js';

const MAX_CLAIMS_PER_SCOPE = 512;

export interface FlowRunClaimScope {
  recordRunClaim: (token: string | null | undefined) => void;
  collectOtherScopeClaims: () => string[];
  cleanupOnExit: (hasReadyVideo: boolean, hasSubmitted: boolean) => void;
}

export class FlowClaimScopeTracker {
  private readonly activeClaimsByScope = new Map<string, Set<string>>();

  private addScopedEntry(scopeKey: string, token: string): void {
    let set = this.activeClaimsByScope.get(scopeKey);
    if (!set) {
      set = new Set<string>();
      this.activeClaimsByScope.set(scopeKey, set);
    }
    if (set.size >= MAX_CLAIMS_PER_SCOPE && !set.has(token)) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(token);
  }

  public getScopeTokens(scopeKey: string): ReadonlySet<string> | undefined {
    return this.activeClaimsByScope.get(scopeKey);
  }

  public createRunScope(
    clientId: string,
    getTabId: () => number,
    getEmail: () => string | null,
  ): FlowRunClaimScope {
    const runOwnedClaims = new Set<string>();
    const runInFlightEmailClaims = new Set<string>();
    const getTabScopeKey = (): string => `tab:${clientId}:${getTabId()}`;
    const getEmailScopeKey = (): string | null => {
      const em = getEmail();
      return em ? `email:${em.trim().toLowerCase()}` : null;
    };

    const recordRunClaim = (token: string | null | undefined): void => {
      if (!token || token.startsWith('flow_')) return;
      runOwnedClaims.add(token);
      this.addScopedEntry(getTabScopeKey(), token);
      const emailKey = getEmailScopeKey();
      if (emailKey) {
        this.addScopedEntry(emailKey, token);
        runInFlightEmailClaims.add(token);
      }
    };

    const collectOtherScopeClaims = (): string[] => {
      const tokens = new Set<string>();
      const keys = [getTabScopeKey(), getEmailScopeKey()].filter((k): k is string => Boolean(k));
      for (const scopeKey of keys) {
        const set = this.activeClaimsByScope.get(scopeKey);
        if (!set) continue;
        for (const tok of set) {
          if (!runOwnedClaims.has(tok)) tokens.add(tok);
        }
      }
      return Array.from(tokens);
    };

    const cleanupOnExit = (hasReadyVideo: boolean, hasSubmitted: boolean): void => {
      const emailKey = getEmailScopeKey();
      if (emailKey) {
        const emailSet = this.activeClaimsByScope.get(emailKey);
        if (emailSet) {
          for (const token of runInFlightEmailClaims) {
            emailSet.delete(token);
          }
        }
      }
      if (!hasReadyVideo && !hasSubmitted) {
        const tabSet = this.activeClaimsByScope.get(getTabScopeKey());
        if (tabSet) {
          for (const token of runOwnedClaims) {
            tabSet.delete(token);
          }
        }
      }
    };

    return {
      recordRunClaim,
      collectOtherScopeClaims,
      cleanupOnExit,
    };
  }
}

type TileCheck =
  | { status: 'ready'; video: FlowReadyVideo }
  | { status: 'in_progress'; mediaId: string | null }
  | { status: 'none' };

export type FlowTileRecoveryResult = TileCheck & {
  handle: TabWorkerHandle;
  activeTabId: number;
  currentPageUrl: string;
  confirmedEmpty: boolean;
};

export async function tryRecoverPostSubmitTile(params: {
  cluster: TabWorkerCluster;
  handle: TabWorkerHandle;
  input: GenerationDriverInput;
  activeTabId: number;
  currentPageUrl: string;
  snappedDurationSec: number;
  boundMediaId: string | null;
  submittedAt: number;
  assetSignature: string | null;
  baselineIds: ReadonlySet<string>;
  deadline?: number;
  lastProgress?: number;
  allowReload: boolean;
  reasonCode?: string;
  recordRunClaim: (token: string | null | undefined) => void;
  onTabChanged?: (newTabId: number) => void;
}): Promise<FlowTileRecoveryResult> {
  const {
    cluster,
    input,
    snappedDurationSec,
    boundMediaId,
    submittedAt,
    assetSignature,
    baselineIds,
    allowReload,
    reasonCode,
    recordRunClaim,
    onTabChanged,
  } = params;

  let handle = params.handle;
  let activeTabId = params.activeTabId;
  let currentPageUrl = params.currentPageUrl;
  const root = (url: string) => url.split(/[?#]/)[0]!.replace(/\/$/, '');
  const changedWorkspace = (url?: string) => Boolean(url && params.currentPageUrl.includes('/project/') &&
    root(url) !== root(params.currentPageUrl));
  let leftWorkspace = false;
  let checkedEmpty = false;
  const checkAccess = (candidate: TabWorkerHandle) => {
    if (candidate.loginRequired) {
      throw new TabWorkerError('LOGIN_REQUIRED', 'Flow 需要重新登录', { clientId: input.clientId });
    }
    if (changedWorkspace(candidate.url)) leftWorkspace = true;
  };

  const isConcurrentNow = (): boolean =>
    Boolean(input.concurrentSiblingsActive || input.isConcurrentActive?.());

  const inspectTilesOnce = async (
    targetHandle: TabWorkerHandle,
    targetTabId: number,
  ): Promise<TileCheck> => {
    checkedEmpty = false;
    const scan = await targetHandle.call<{
      url?: string;
      gateError?: boolean;
      gateCode?: string;
      gateMessage?: string;
      errorTileCount?: number;
      tiles?: Array<{
        index: number;
        tileId: string | null;
        asbToken?: string | null;
        mediaId: string | null;
        imgSrc: string | null;
        videoSrc: string | null;
        durationSec: number | null;
        promptAria: string;
        hasProgress: boolean;
        hasError: boolean;
        isErrorTile?: boolean;
        observedAt?: number;
        completedAt?: number | null;
        assetSignature?: string | null;
      }>;
    }>(
      'scanVideoTiles',
      { maxTiles: 36, scrollTop: false },
      { signal: input.signal },
    );

    if (scan?.gateError) {
      const code = scan.gateCode;
      const reason = code === 'VERIFICATION_REQUIRED' || code === 'LOGIN_REQUIRED' || code === 'ACCESS_DENIED' ||
        code === 'RATE_LIMITED' || code === 'QUOTA_FULL' ? code : 'BUSINESS_ERROR';
      throw new TabWorkerError(reason, scan.gateMessage || 'Flow 复检受阻，已停止刷新并保留原任务', {
        clientId: input.clientId, tabId: activeTabId,
      });
    }
    if (changedWorkspace(scan?.url)) {
      leftWorkspace = true;
      return { status: 'none' };
    }
    const rawTiles = Array.isArray(scan?.tiles) ? scan.tiles : [];
    const failureVisible = (scan?.errorTileCount ?? 0) > 0 || rawTiles.some(t => t.hasError || t.isErrorTile);
    if (rawTiles.length === 0) {
      checkedEmpty = failureVisible && Array.isArray(scan?.tiles) && baselineIds.size === 0;
      return { status: 'none' };
    }

    const nowTs = Date.now();
    const normalizedTiles: ClaimableFlowTile[] = rawTiles.map((t) => {
      const obsAt = typeof t.observedAt === 'number' ? t.observedAt : nowTs;
      const compAt =
        !t.hasProgress &&
        !t.hasError &&
        !t.isErrorTile &&
        Boolean(t.videoSrc || t.imgSrc || t.asbToken || t.tileId || t.mediaId)
          ? (t.completedAt ?? obsAt)
          : null;
      return {
        index: t.index,
        tileId: t.tileId ?? null,
        mediaId: t.mediaId ?? null,
        asbToken: t.asbToken ?? null,
        imgSrc: t.imgSrc ?? null,
        videoSrc: t.videoSrc ?? null,
        durationSec: t.durationSec ?? null,
        promptAria: t.promptAria ?? '',
        hasProgress: Boolean(t.hasProgress),
        hasError: Boolean(t.hasError),
        isErrorTile: Boolean(t.isErrorTile),
        clientId: input.clientId,
        tabId: targetTabId,
        observedAt: obsAt,
        completedAt: compAt,
        assetSignature: t.assetSignature ?? null,
      };
    });

    const plan = matchClaimableFlowTiles({
      tiles: normalizedTiles,
      segments: [
        {
          projectId: input.projectId,
          segmentId: input.segmentId,
          segmentIndex: input.segmentIndex,
          segmentText: input.segmentText,
          renderedPrompt: input.renderedPrompt,
          targetDurationSec: snappedDurationSec,
          mediaId: boundMediaId,
          status: 'polling',
          assignedClientId: input.clientId,
          assignedTabId: targetTabId,
          submittedAt,
          tabInFlightCount: isConcurrentNow() ? 2 : 1,
          assetSignature,
        },
      ],
      excludedTokens: baselineIds,
      hasBaselineForPage: true,
      submittedOrphanSegmentIds: new Set([input.segmentId]),
    });

    const match = plan.matches[0];
    if (match) {
      if (match.inProgress) {
        return {
          status: 'in_progress',
          mediaId: match.tile.mediaId ?? match.tile.tileId ?? match.tile.asbToken ?? boundMediaId,
        };
      }
      let videoUrl = match.tile.videoSrc;
      let resolvedTileId = match.tile.tileId;
      let resolvedMediaId = match.tile.mediaId;
      let resolvedAsbToken = match.tile.asbToken ?? null;

      if (!videoUrl) {
        const hovered = await targetHandle
          .call<{
            found?: boolean;
            tileId?: string | null;
            asbToken?: string | null;
            mediaId?: string | null;
            videoSrc?: string | null;
          }>(
            'hoverTileAndRead',
            {
              tileId: match.tile.tileId,
              asbToken: match.tile.asbToken ?? null,
              index: match.tile.index,
              waitMs: 2200,
            },
            { signal: input.signal },
          )
          .catch(() => null);
        if (hovered?.found && hovered.videoSrc) {
          videoUrl = hovered.videoSrc;
          resolvedTileId = hovered.tileId ?? resolvedTileId;
          resolvedMediaId = hovered.mediaId ?? resolvedMediaId;
          resolvedAsbToken = hovered.asbToken ?? resolvedAsbToken;
        }
      }

      if (videoUrl && videoUrl.startsWith('https://')) {
        const fallbackId =
          resolvedMediaId ?? resolvedTileId ?? resolvedAsbToken ?? `flow_${input.segmentId}`;
        recordRunClaim(resolvedAsbToken);
        recordRunClaim(resolvedTileId);
        recordRunClaim(resolvedMediaId);
        const urlKey = normalizeFlowMediaUrlKey(videoUrl);
        if (urlKey) recordRunClaim(urlKey);
        return {
          status: 'ready',
          video: {
            mediaId: fallbackId,
            urlMediaId: extractUrlMediaId(videoUrl, fallbackId),
            url: videoUrl,
          },
        };
      }
    }

    const activeTile = normalizedTiles.find((t) => {
      if (!t.hasProgress || t.hasError || t.isErrorTile) return false;
      const toks = [t.asbToken, t.tileId, t.mediaId, t.imgSrc, t.videoSrc].filter(
        (x): x is string => Boolean(x),
      );
      return !toks.some((tok) => baselineIds.has(tok));
    });
    if (activeTile) {
      return {
        status: 'in_progress',
        mediaId: activeTile.mediaId ?? activeTile.tileId ?? activeTile.asbToken ?? boundMediaId,
      };
    }

    checkedEmpty = failureVisible && plan.ambiguous.length === 0 && !match && !rawTiles.some(t => t.hasProgress);
    return { status: 'none' };
  };

  const result = (check: TileCheck): FlowTileRecoveryResult =>
    ({ ...check, handle, activeTabId, currentPageUrl,
      confirmedEmpty: checkedEmpty && !leftWorkspace && !isConcurrentNow() && !input.signal?.aborted });
  const attach = async (closed: boolean) => {
    cluster.invalidateTabsCache?.(input.clientId);
    const candidate = await cluster.ensure({
      clientId: input.clientId,
      workerKey: 'studio--flow',
      url: currentPageUrl || 'https://flow.google.com/',
      tabId: closed ? undefined : activeTabId,
      reuseExisting: true,
      openIfMissing: false,
    }, input.signal);
    checkAccess(candidate);
    if (leftWorkspace || (!closed && candidate.tabId !== activeTabId)) {
      leftWorkspace = true;
      return;
    }
    handle = candidate;
    activeTabId = candidate.tabId;
    if (candidate.url) currentPageUrl = candidate.url;
    onTabChanged?.(activeTabId);
  };
  const transientOnly = (err: unknown) => {
    if (input.signal?.aborted || !(err instanceof TabWorkerError) ||
        (err.code !== 'WORKER_TIMEOUT' && err.code !== 'TRANSPORT_ERROR')) throw err;
  };
  const canRefresh = () => allowReload && !leftWorkspace && reasonCode !== 'TAB_CLOSED' &&
    !input.signal?.aborted && !isConcurrentNow() && Date.now() < (params.deadline ?? Infinity);
  // Inspect before reloading. If a card appears after a slow first refresh,
  // wait for it instead of refreshing the page a second time.
  let reloads = 0;
  for (;;) {
    try {
      if (reasonCode === 'TAB_CLOSED') await attach(true);
      if (leftWorkspace || input.signal?.aborted) break;
      const check = await inspectTilesOnce(handle, activeTabId);
      if (check.status !== 'none') return result(check);
    } catch (err) {
      transientOnly(err);
    }
    if (!canRefresh() || reloads >= MAX_PAGE_RELOADS || !cluster.reloadTab) break;
    if (reloads > 0) {
      await sleep(Math.min(2500, input.pollIntervalMs ?? 1500));
      if (!canRefresh()) break;
      try {
        const delayed = await inspectTilesOnce(handle, activeTabId);
        if (delayed.status !== 'none') return result(delayed);
      } catch (err) {
        transientOnly(err);
      }
    }
    if (!canRefresh()) break;
    const attempt = input.reservePageReload?.() ?? reloads + 1;
    if (!attempt) break;
    reloads++;
    input.onProgress?.({ stage: 'polling', progress: params.lastProgress ?? 0,
      message: `刷新 Flow 页面复检原任务（${attempt}/${MAX_PAGE_RELOADS}）` });
    try {
      const refreshed = await cluster.reloadTab(input.clientId, activeTabId);
      if (input.signal?.aborted || refreshed?.reloaded === false ||
          (refreshed && refreshed.tabId !== activeTabId) || changedWorkspace(refreshed?.url)) break;
      await attach(false);
    } catch (err) {
      transientOnly(err);
    }
  }
  return result({ status: 'none' });
}

export async function pollAndRecoverFlowTile(params: {
  cluster: TabWorkerCluster;
  transport: CdpBridgeTransport;
  handle: TabWorkerHandle;
  input: GenerationDriverInput;
  activeTabId: number;
  openedTempTabId: number | null;
  currentPageUrl: string;
  email: string | null;
  creditsBefore: number | null;
  effectiveSelectedModelId: FlowModelId;
  snappedDurationSec: number;
  appliedDurationSec: number | null;
  submittedAt: number;
  assetSignature: string | null;
  uploadedHashes: ReadonlySet<string>;
  baselineIds: Set<string>;
  baselineVideoTileCount: number | undefined;
  baselineContainerCount: number | undefined;
  baselineErrorTileCount: number;
  baselineErrorSignatures: string[] | undefined;
  baselineErrorTexts: string[] | undefined;
  baselineAlertTexts: string[] | undefined;
  recordRunClaim: (token: string | null | undefined) => void;
  collectOtherScopeClaims: () => string[];
  onStateChange?: (state: {
    activeTabId: number;
    boundMediaId: string | null;
    readyVideo: FlowReadyVideo | null;
    creditsAfter: number | null;
  }) => void;
}): Promise<GenerationDriverResult> {
  const {
    cluster,
    transport,
    input,
    openedTempTabId,
    email,
    creditsBefore,
    effectiveSelectedModelId,
    snappedDurationSec,
    appliedDurationSec,
    submittedAt,
    assetSignature,
    uploadedHashes,
    baselineIds,
    baselineVideoTileCount,
    baselineContainerCount,
    baselineErrorTileCount,
    baselineErrorSignatures,
    baselineErrorTexts,
    baselineAlertTexts,
    recordRunClaim,
    collectOtherScopeClaims,
    onStateChange,
  } = params;

  const maxWaitMs = input.maxWaitMs ?? 300_000;
  const pollIntervalMs = input.pollIntervalMs ?? 1_500;

  let handle = params.handle;
  let activeTabId = params.activeTabId;
  let currentPageUrl = params.currentPageUrl;
  let boundMediaId: string | null = null;
  let readyVideo: FlowReadyVideo | null = null;
  let creditsAfter: number | null = null;
  let deadline = submittedAt + maxWaitMs;
  let lastReportedPollPct = 0;
  let standaloneReloads = 0;
  const recoveryInput = input.reservePageReload ? input : {
    ...input,
    reservePageReload: () => standaloneReloads < MAX_PAGE_RELOADS ? ++standaloneReloads : 0,
  };

  const syncState = (): void => {
    onStateChange?.({ activeTabId, boundMediaId, readyVideo, creditsAfter });
  };

  const runRecovery = async (opts: {
    allowReload: boolean;
    reasonCode?: string;
  }) => {
    const recovered = await tryRecoverPostSubmitTile({
      cluster,
      handle,
      input: recoveryInput,
      activeTabId,
      currentPageUrl,
      snappedDurationSec,
      boundMediaId,
      submittedAt,
      assetSignature,
      baselineIds,
      deadline,
      lastProgress: lastReportedPollPct,
      allowReload: opts.allowReload,
      reasonCode: opts.reasonCode,
      recordRunClaim,
      onTabChanged: (newTabId) => {
        activeTabId = newTabId;
        syncState();
      },
    });
    handle = recovered.handle;
    activeTabId = recovered.activeTabId;
    currentPageUrl = recovered.currentPageUrl;
    syncState();
    return recovered;
  };

  input.onProgress?.({ stage: 'polling', progress: 0, message: 'Flow 已接收任务，跑图中' });
  let graceExtended = false;
  let restoredWorkspace = false;
  let sawRendering = false;
  let emptyWait = false;
  let lostWorkspace = false;

  while (Date.now() <= deadline) {
    if (input.signal?.aborted) {
      throw new Error('Flow generation aborted');
    }

    let pollRes: {
      state: 'ready' | 'in_progress' | 'error' | 'waiting' | 'workspace_lost';
      url?: string;
      failoverCode?: FailoverCode;
      errorCode?: string;
      error?: string;
      tile?: {
        index: number;
        tileId: string | null;
        asbToken: string | null;
        mediaId: string | null;
        imgSrc: string | null;
        videoSrc: string | null;
        durationSec: number | null;
        progressPercent?: number | null;
      };
    };

    try {
      pollRes = await handle.call(
        'pollGenerationStatus',
        {
          expectedPageUrl: currentPageUrl,
          baselineTokens: Array.from(baselineIds),
          ...(baselineVideoTileCount !== undefined ? { baselineVideoTileCount } : {}),
          ...(baselineContainerCount !== undefined ? { baselineContainerCount } : {}),
          baselineErrorTileCount,
          ...(baselineErrorSignatures ? { baselineErrorSignatures } : {}),
          ...(baselineErrorTexts ? { baselineErrorTexts } : {}),
          ...(baselineAlertTexts ? { baselineAlertTexts } : {}),
          activeClaimTokens: collectOtherScopeClaims(),
        },
        { signal: input.signal },
      );
    } catch (pollErr: unknown) {
      if (input.signal?.aborted) {
        throw pollErr;
      }
      const errMsg = pollErr instanceof Error ? pollErr.message : String(pollErr);
      const rawCode =
        pollErr !== null && typeof pollErr === 'object' && 'code' in pollErr
          ? String((pollErr as { code?: unknown }).code || '').toUpperCase()
          : '';
      const inferredCode =
        rawCode ||
        (/TAB_CLOSED|no tab with id|tab.*closed/i.test(errMsg)
          ? 'TAB_CLOSED'
          : /WORKER_TIMEOUT|timeout|timed out/i.test(errMsg)
            ? 'WORKER_TIMEOUT'
            : /TRANSPORT_ERROR|frame.*removed|receiving end/i.test(errMsg)
              ? 'TRANSPORT_ERROR'
              : '');

      if (
        inferredCode === 'WORKER_TIMEOUT' ||
        inferredCode === 'TAB_CLOSED' ||
        inferredCode === 'TRANSPORT_ERROR'
      ) {
        const recovered = await runRecovery({
          allowReload: true,
          reasonCode: inferredCode,
        });
        if (recovered.status === 'ready') {
          boundMediaId = recovered.video.mediaId;
          readyVideo = recovered.video;
          syncState();
          break;
        }
        if (recovered.status === 'in_progress') {
          if (recovered.mediaId) boundMediaId = recovered.mediaId;
          syncState();
          if (Date.now() + pollIntervalMs <= deadline) {
            await sleep(pollIntervalMs);
            continue;
          }
        }
        const diagnosticMessage = buildFlowErrorDiagnostic(inferredCode, errMsg);
        return {
          ok: false,
          email,
          creditsBefore,
          creditsAfter,
          mediaId: boundMediaId,
          downloadUrl: null,
          downloadedFilePath: null,
          actualModelId: effectiveSelectedModelId,
          appliedDurationSec,
          alreadySubmitted: true,
          assignedClientId: input.clientId,
          assignedTabId: activeTabId,
          submittedAt,
          assetSignature,
          errorCode: inferredCode,
          diagnosticMessage,
          failoverCode: inferredCode === 'TAB_CLOSED' ? 'browser_disconnected' : undefined,
          error: `${inferredCode}: ${errMsg || diagnosticMessage}`,
          tempTabId: openedTempTabId,
        };
      }
      throw pollErr;
    }

    if (pollRes?.state === 'workspace_lost') {
      const root = currentPageUrl.split(/[?#]/)[0]!.replace(/\/$/, '');
      lostWorkspace = true;
      if (!restoredWorkspace && !input.concurrentSiblingsActive && !input.isConcurrentActive?.() &&
          pollRes.url?.startsWith(root + '/edit/')) {
        restoredWorkspace = true;
        const restored = await handle.call<{ entered: boolean; url: string }>(
          'ensureProjectWorkspace', undefined, { timeoutMs: 20_000, signal: input.signal },
        ).catch(() => null);
        if (restored?.entered && restored.url.split(/[?#]/)[0]!.replace(/\/$/, '') === root) {
          lostWorkspace = false;
          continue;
        }
      }
      break;
    }
    if (pollRes?.state === 'waiting' && !sawRendering && Date.now() - submittedAt >= 45_000) {
      // Recheck the original request within the remaining refresh budget. Never click again.
      const recovered = await runRecovery({ allowReload: true, reasonCode: 'WORKER_TIMEOUT' });
      if (recovered.status === 'ready') {
        readyVideo = recovered.video;
        boundMediaId = readyVideo.mediaId;
        syncState();
        break;
      }
      if (recovered.status === 'in_progress') {
        sawRendering = true;
        boundMediaId = recovered.mediaId ?? boundMediaId;
        syncState();
        await sleep(pollIntervalMs);
        continue;
      }
      emptyWait = true;
      break;
    }

    if (pollRes?.state === 'error') {
      const explicitAccountFailover =
        pollRes.failoverCode === 'credits_exhausted' ||
        pollRes.failoverCode === 'rate_limited' ||
        pollRes.failoverCode === 'access_denied' ||
        pollRes.failoverCode === 'auth_expired' ||
        pollRes.failoverCode === 'unusual_activity' ||
        pollRes.failoverCode === 'policy_violation';
      if (explicitAccountFailover) {
        return {
          ok: false,
          email,
          creditsBefore,
          creditsAfter,
          mediaId: boundMediaId,
          downloadUrl: null,
          downloadedFilePath: null,
          actualModelId: effectiveSelectedModelId,
          appliedDurationSec,
          assignedClientId: input.clientId,
          assignedTabId: activeTabId,
          submittedAt,
          assetSignature,
          ...(pollRes.errorCode ? { errorCode: pollRes.errorCode } : {}),
          failoverCode: pollRes.failoverCode,
          error: pollRes.error ?? 'Flow generation error',
          tempTabId: openedTempTabId,
        };
      }

      const rawErrText = pollRes.error ?? 'Flow generation failed';
      const errCode =
        pollRes.errorCode ||
        (/無法載入影片|无法加载视频|视频加载失败|影片載入失敗|failed\s+to\s+load\s+video|unable\s+to\s+load\s+video/i.test(
          rawErrText,
        )
          ? 'FLOW_TILE_LOAD_FAILED'
          : 'FLOW_GENERATION_FAILED');

      const recovered = await runRecovery({
        allowReload: errCode === 'FLOW_TILE_LOAD_FAILED',
        reasonCode: errCode,
      });
      if (recovered.status === 'ready') {
        boundMediaId = recovered.video.mediaId;
        readyVideo = recovered.video;
        syncState();
        break;
      }
      if (recovered.status === 'in_progress') {
        if (recovered.mediaId) boundMediaId = recovered.mediaId;
        syncState();
        if (Date.now() + pollIntervalMs <= deadline) {
          await sleep(pollIntervalMs);
          continue;
        }
        const diagnosticMessage = buildFlowErrorDiagnostic(errCode, rawErrText);
        return {
          ok: false,
          email,
          creditsBefore,
          creditsAfter,
          mediaId: boundMediaId,
          downloadUrl: null,
          downloadedFilePath: null,
          actualModelId: effectiveSelectedModelId,
          appliedDurationSec,
          alreadySubmitted: true,
          assignedClientId: input.clientId,
          assignedTabId: activeTabId,
          submittedAt,
          assetSignature,
          errorCode: errCode,
          diagnosticMessage,
          error: `${errCode}: ${rawErrText}`,
          tempTabId: openedTempTabId,
        };
      }

      const diagnosticMessage = buildFlowErrorDiagnostic(errCode, rawErrText);
      return {
        ok: false,
        email,
        creditsBefore,
        creditsAfter,
        mediaId: boundMediaId,
        downloadUrl: null,
        downloadedFilePath: null,
        actualModelId: effectiveSelectedModelId,
        appliedDurationSec,
        // A failed preview does not prove that generation failed.
        alreadySubmitted: errCode !== 'FLOW_AUDIO_GENERATION_FAILED' || !recovered.confirmedEmpty ||
          Boolean(input.concurrentSiblingsActive || input.isConcurrentActive?.()),
        assignedClientId: input.clientId,
        assignedTabId: activeTabId,
        submittedAt,
        assetSignature,
        errorCode: errCode,
        diagnosticMessage,
        failoverCode: pollRes.failoverCode,
        error: `${errCode}: ${rawErrText}`,
        tempTabId: openedTempTabId,
      };
    }

    if (pollRes?.state === 'ready' && pollRes.tile?.videoSrc) {
      const tile = pollRes.tile;
      const videoUrl = tile.videoSrc;
      if (videoUrl) {
        const fallbackId =
          tile.mediaId ?? tile.tileId ?? tile.asbToken ?? `flow_${input.segmentId}`;
        boundMediaId = fallbackId;
        readyVideo = {
          mediaId: fallbackId,
          urlMediaId: extractUrlMediaId(videoUrl, fallbackId),
          url: videoUrl,
        };
        recordRunClaim(tile.asbToken);
        recordRunClaim(tile.tileId);
        recordRunClaim(tile.mediaId);
        const urlKey = normalizeFlowMediaUrlKey(videoUrl);
        if (urlKey) recordRunClaim(urlKey);
        syncState();
        break;
      }
    }

    if (pollRes?.state === 'in_progress' && pollRes.tile) {
      sawRendering = true;
      recordRunClaim(pollRes.tile.asbToken);
      recordRunClaim(pollRes.tile.tileId);
      recordRunClaim(pollRes.tile.mediaId);
      const realPct =
        typeof pollRes.tile.progressPercent === 'number' &&
        Number.isFinite(pollRes.tile.progressPercent) &&
        pollRes.tile.progressPercent > 0 &&
        pollRes.tile.progressPercent < 100
          ? Math.round(pollRes.tile.progressPercent)
          : null;
      if (realPct !== null && realPct !== lastReportedPollPct) {
        lastReportedPollPct = realPct;
        input.onProgress?.({
          stage: 'polling',
          progress: realPct,
          message: `Flow 跑图中 ${realPct}%`,
        });
      }
      if (Date.now() + pollIntervalMs > deadline && !graceExtended && !input.signal?.aborted) {
        graceExtended = true;
        deadline =
          Date.now() + Math.min(120_000, Math.max(15_000, Math.round(maxWaitMs * 0.4)));
        input.onProgress?.({
          stage: 'polling',
          progress: lastReportedPollPct,
          message: 'Flow clip still rendering, extending wait grace window',
        });
      }
    }

    await sleep(pollIntervalMs);
  }

  if (!readyVideo && !lostWorkspace && !emptyWait) {
    const finalCheck = await runRecovery({
      allowReload: false,
      reasonCode: 'WORKER_TIMEOUT',
    });
    if (finalCheck.status === 'ready') {
      boundMediaId = finalCheck.video.mediaId;
      readyVideo = finalCheck.video;
      syncState();
    }
  }

  if (!readyVideo) {
    const timeoutMsg = lostWorkspace
      ? 'Flow 已离开生成项目，无法确认结果'
      : emptyWait ? 'Flow 连续 45 秒没有显示生成进度或可认领的视频'
      : `Flow generation timed out after ${maxWaitMs}ms`;
    return {
      ok: false,
      email,
      creditsBefore,
      creditsAfter,
      mediaId: boundMediaId,
      downloadUrl: null,
      downloadedFilePath: null,
      actualModelId: effectiveSelectedModelId,
      appliedDurationSec,
      alreadySubmitted: true,
      assignedClientId: input.clientId,
      assignedTabId: activeTabId,
      submittedAt,
      assetSignature,
      errorCode: 'WORKER_TIMEOUT',
      diagnosticMessage: buildFlowErrorDiagnostic('WORKER_TIMEOUT', timeoutMsg),
      error: `WORKER_TIMEOUT: ${timeoutMsg}`,
      tempTabId: openedTempTabId,
    };
  }

  input.onProgress?.({
    stage: 'downloading',
    progress: 0,
    message: 'Probing post-generation credits & downloading video',
  });
  const postProbe = await handle
    .call<{ creditsBalance?: number | null }>('checkGateAndCredits', {
      skipModelProbeIfCached: true,
    })
    .catch(() => null);
  if (typeof postProbe?.creditsBalance === 'number') {
    creditsAfter = postProbe.creditsBalance;
    syncState();
  }

  const relay = new CdpSessionRelay(transport, input.clientId, activeTabId);
  const dl = await relay.startDownloadAndWait({
    url: readyVideo.url,
    filename: input.downloadFilename,
    mediaId: readyVideo.mediaId,
    retryTransient: true,
    signal: input.signal,
    onProgress: progress => input.onProgress?.({ stage: 'downloading', progress,
      message: progress ? `下载中 ${progress}%` : '下载中断，准备重新下载同一成片' }),
  });

  input.onProgress?.({ stage: 'ready', progress: 100, message: 'Flow clip downloaded' });
  return {
    ok: true,
    email,
    creditsBefore,
    creditsAfter,
    mediaId: readyVideo.mediaId,
    downloadUrl: readyVideo.url,
    downloadedFilePath: dl.filePath,
    actualModelId: effectiveSelectedModelId,
    appliedDurationSec,
    uploadedAssetHashes: Array.from(uploadedHashes),
    assignedClientId: input.clientId,
    assignedTabId: activeTabId,
    submittedAt: submittedAt || null,
    assetSignature,
    tempTabId: openedTempTabId,
  };
}
