import type { FlowModelId, PlatformId } from '../../shared/platform-models.js';
import type { CdpBridgeTransport } from '../bridge/cdp-session-relay.js';
import { TabWorkerCluster, TabWorkerError } from '../bridge/tab-worker-cluster.js';
import type { WsGateway } from '../bridge/ws-gateway.js';
import {
  validateLocalImageAssetPath,
  type AccountProbeResult,
  type AutomationDriver,
  type FailoverCode,
  type GenerationDriverInput,
  type GenerationDriverProgress,
  type GenerationDriverResult,
  type FlowGenerationResult,
} from './driver-contract.js';
import { FlowAssetManager } from './flow/flow-assets.js';
import {
  buildFlowErrorDiagnostic,
  classifyFlowHttpError,
  deriveFlowAssetSignature,
  extractAppliedDurationFromSettings,
  extractUrlMediaId,
  isFlowModelId,
  matchFlowModelOption,
  normalizeFlowMediaUrlKey,
  parseFlowCreditText,
  type FlowHttpErrorClassification,
  type FlowReadyVideo,
} from './flow/flow-parsers.js';
import {
  FlowClaimScopeTracker,
  pollAndRecoverFlowTile,
} from './flow/flow-poller.js';
import { FlowTabSessionManager } from './flow/flow-session.js';
import { submitFlowPromptAndVerify } from './flow/flow-submission.js';

export type {
  AccountProbeResult,
  AutomationDriver,
  FailoverCode,
  FlowGenerationResult,
  FlowHttpErrorClassification,
  FlowReadyVideo,
  GenerationDriverInput,
  GenerationDriverProgress,
  GenerationDriverResult,
};

export {
  buildFlowErrorDiagnostic,
  classifyFlowHttpError,
  deriveFlowAssetSignature,
  extractAppliedDurationFromSettings,
  extractUrlMediaId,
  isFlowModelId,
  matchFlowModelOption,
  normalizeFlowMediaUrlKey,
  parseFlowCreditText,
  validateLocalImageAssetPath,
  validateLocalImageAssetPath as validateFlowLocalAssetPath,
};

// ============================================================================
// FlowAutomationDriver
// ============================================================================

export interface FlowAutomationDriverOptions {
  tabWorkerCluster?: TabWorkerCluster;
}

export type FlowDriverOptions = FlowAutomationDriverOptions;

function isWsGatewayLike(transport: CdpBridgeTransport): boolean {
  const rec = transport as unknown as Partial<WsGateway>;
  return typeof rec.isClientConnected === 'function' && typeof rec.getClient === 'function';
}

export class FlowAutomationDriver implements AutomationDriver {
  public readonly platform: PlatformId = 'flow';
  private readonly transport: CdpBridgeTransport;
  private readonly tabWorkerCluster: TabWorkerCluster | null;
  private readonly sessionManager = new FlowTabSessionManager();
  private readonly assetManager = new FlowAssetManager();
  private readonly claimTracker = new FlowClaimScopeTracker();

  constructor(transport: CdpBridgeTransport, options: FlowAutomationDriverOptions = {}) {
    this.transport = transport;
    this.tabWorkerCluster =
      options.tabWorkerCluster ??
      (isWsGatewayLike(transport) ? new TabWorkerCluster(transport as unknown as WsGateway) : null);
  }

  public async probeAccount(clientId: string, tabId: number): Promise<AccountProbeResult> {
    if (!this.tabWorkerCluster || !this.tabWorkerCluster.isSupported(clientId)) {
      throw new TabWorkerError(
        'CAPABILITY_MISSING',
        `浏览器 ${clientId} 扩展缺少 tab-workers-v1 能力，请在扩展管理页点击刷新扩展`,
        { clientId, tabId, retryable: false },
      );
    }

    const res = await this.tabWorkerCluster.call<{
      email?: string | null;
      creditsBalance?: number | null;
    }>({
      clientId,
      tabId,
      workerKey: 'studio--flow',
      method: 'checkGateAndCredits',
      params: { skipModelProbeIfCached: true },
      timeoutMs: 20_000,
    });

    return {
      email: res?.email ?? null,
      creditsBalance: typeof res?.creditsBalance === 'number' ? res.creditsBalance : null,
    };
  }

  public async generate(input: GenerationDriverInput): Promise<GenerationDriverResult> {
    if (!isFlowModelId(input.modelId)) {
      return {
        ok: false,
        email: null,
        creditsBefore: null,
        creditsAfter: null,
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: null,
        error: `Model "${input.modelId}" is not a Flow model`,
      };
    }
    const flowModelId: FlowModelId = input.modelId;

    // Validate local image paths upfront before touching browser state.
    let validatedStartPath: string | null = null;
    let validatedEndPath: string | null = null;
    try {
      if (input.startAssetPath !== null) {
        validatedStartPath = validateLocalImageAssetPath(
          input.startAssetPath,
          input.allowedAssetRoots,
        );
      }
      if (input.endAssetPath !== null) {
        validatedEndPath = validateLocalImageAssetPath(
          input.endAssetPath,
          input.allowedAssetRoots,
        );
      }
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

    if (!this.tabWorkerCluster || !this.tabWorkerCluster.isSupported(input.clientId)) {
      const capMsg = `浏览器 ${input.clientId} 扩展缺少 tab-workers-v1 能力，请在扩展管理页点击刷新扩展`;
      return {
        ok: false,
        email: null,
        creditsBefore: null,
        creditsAfter: null,
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: null,
        alreadySubmitted: false,
        assignedClientId: input.clientId,
        assignedTabId: input.tabId,
        errorCode: 'CAPABILITY_MISSING',
        diagnosticMessage: buildFlowErrorDiagnostic('CAPABILITY_MISSING', capMsg),
        error: capMsg,
      };
    }

    const cluster = this.tabWorkerCluster;
    const uploadedHashes = new Set<string>(
      [input.startAssetSha256, input.endAssetSha256].filter((h): h is string => Boolean(h)),
    );

    let activeTabId = input.tabId;
    let openedTempTabId: number | null = null;
    let email: string | null = null;
    let creditsBefore: number | null = null;
    let creditsAfter: number | null = null;
    let boundMediaId: string | null = null;
    let readyVideo: FlowReadyVideo | null = null;
    let hasSubmitted = false;
    let submittedAt = 0;
    let effectiveSelectedModelId: FlowModelId = flowModelId;
    let appliedDurationSec: number | null = null;
    let assetSignature: string | null = null;

    const runScope = this.claimTracker.createRunScope(
      input.clientId,
      () => activeTabId,
      () => email,
    );

    try {
      const tempTab = await this.sessionManager.openTempTabIfNeeded(this.transport, input);
      activeTabId = tempTab.activeTabId;
      openedTempTabId = tempTab.openedTempTabId;

      const sessionRes = await this.sessionManager.prepareSession({
        cluster,
        input,
        flowModelId,
        activeTabId,
        openedTempTabId,
      });
      if (!sessionRes.ok) {
        return sessionRes.failureResult;
      }

      const { handle } = sessionRes;
      email = sessionRes.email;
      creditsBefore = sessionRes.creditsBefore;
      effectiveSelectedModelId = sessionRes.effectiveSelectedModelId;
      appliedDurationSec = sessionRes.appliedDurationSec;

      const frameOutcome = await this.assetManager.prepareStartAndEndFrames({
        handle,
        transport: this.transport,
        input,
        activeTabId,
        currentPageUrl: sessionRes.currentPageUrl,
        email,
        validatedStartPath,
        validatedEndPath,
      });
      assetSignature = frameOutcome.assetSignature;

      const submitOutcome = await submitFlowPromptAndVerify({
        handle,
        transport: this.transport,
        input,
        flowModelId,
        effectiveSelectedModelId,
        appliedDurationSec,
        strictModelLock: sessionRes.strictModelLock,
        requireZeroCredits: sessionRes.requireZeroCredits,
        activeTabId,
        openedTempTabId,
        email,
        creditsBefore,
        creditsAfter,
        currentPageUrl: sessionRes.currentPageUrl,
        assetSignature,
        otherScopeClaims: runScope.collectOtherScopeClaims(),
      });
      if (!submitOutcome.ok) {
        hasSubmitted = submitOutcome.failureResult.alreadySubmitted === true;
        return submitOutcome.failureResult;
      }

      hasSubmitted = true;
      submittedAt = submitOutcome.submittedAt;

      return await pollAndRecoverFlowTile({
        cluster,
        transport: this.transport,
        handle,
        input,
        activeTabId,
        openedTempTabId,
        currentPageUrl: submitOutcome.currentPageUrl,
        email,
        creditsBefore,
        effectiveSelectedModelId,
        snappedDurationSec: sessionRes.snappedDurationSec,
        appliedDurationSec,
        submittedAt,
        assetSignature,
        uploadedHashes,
        baselineIds: submitOutcome.baselineIds,
        baselineVideoTileCount: submitOutcome.baselineVideoTileCount,
        baselineContainerCount: submitOutcome.baselineContainerCount,
        baselineErrorTileCount: submitOutcome.baselineErrorTileCount,
        baselineErrorSignatures: submitOutcome.baselineErrorSignatures,
        baselineErrorTexts: submitOutcome.baselineErrorTexts,
        baselineAlertTexts: submitOutcome.baselineAlertTexts,
        recordRunClaim: runScope.recordRunClaim,
        collectOtherScopeClaims: runScope.collectOtherScopeClaims,
        onStateChange: (state) => {
          activeTabId = state.activeTabId;
          boundMediaId = state.boundMediaId;
          readyVideo = state.readyVideo;
          creditsAfter = state.creditsAfter;
        },
      });
    } catch (err: unknown) {
      this.sessionManager.invalidateVerifiedModel(input.clientId, activeTabId);
      const rawMessage = err instanceof Error ? err.message : String(err);
      const message =
        !rawMessage || rawMessage.trim() === '' || rawMessage.trim().toLowerCase() === 'unknown_error'
          ? 'Flow 自动化执行中断'
          : rawMessage;
      const code =
        err !== null && typeof err === 'object' && 'code' in err
          ? String((err as { code?: unknown }).code || '').toUpperCase()
          : '';
      let failoverCode: FailoverCode | undefined;
      if (code === 'VERIFICATION_REQUIRED' || /unusual\s*activity|异常活动|人机验证/i.test(message)) {
        failoverCode = 'unusual_activity';
      } else if (code === 'LOGIN_REQUIRED' || /accounts\.google\.com|登录/i.test(message)) {
        failoverCode = 'auth_expired';
      } else if (code === 'ACCESS_DENIED') {
        failoverCode = 'access_denied';
      } else if (code === 'RATE_LIMITED') {
        failoverCode = 'rate_limited';
      } else if (code === 'QUOTA_FULL') {
        failoverCode = 'credits_exhausted';
      } else if (
        code === 'BROWSER_OFFLINE' ||
        code === 'TAB_CLOSED' ||
        /not connected|not attached|disconnected|detached|aborted|offline|tab_closed/i.test(message)
      ) {
        failoverCode = 'browser_disconnected';
      }
      const normalizedErrorCode =
        code ||
        (/TAB_CLOSED/i.test(message)
          ? 'TAB_CLOSED'
          : /timeout|timed out/i.test(message)
            ? 'WORKER_TIMEOUT'
            : 'FLOW_GENERATION_FAILED');
      const diagnosticMessage = buildFlowErrorDiagnostic(normalizedErrorCode, message);

      return {
        ok: false,
        email,
        creditsBefore,
        creditsAfter,
        mediaId: boundMediaId,
        downloadUrl: readyVideo ? (readyVideo as FlowReadyVideo).url : null,
        downloadedFilePath: null,
        actualModelId: effectiveSelectedModelId,
        appliedDurationSec,
        alreadySubmitted: hasSubmitted,
        assignedClientId: input.clientId,
        assignedTabId: activeTabId,
        submittedAt: submittedAt || null,
        assetSignature,
        errorCode: normalizedErrorCode,
        diagnosticMessage,
        failoverCode,
        error: message,
        tempTabId: openedTempTabId,
      };
    } finally {
      runScope.cleanupOnExit(readyVideo !== null, hasSubmitted);
      if (!hasSubmitted || readyVideo) {
        await this.sessionManager.closeTempTab(this.transport, input.clientId, openedTempTabId);
      }
    }
  }
}
