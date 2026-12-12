import {
  findModelSpec,
  isUnlimitedFlowModelId,
  resolveSupportedDuration,
  type FlowModelId,
} from '../../../shared/platform-models.js';
import type { CdpBridgeTransport } from '../../bridge/cdp-session-relay.js';
import type { TabWorkerCluster, TabWorkerHandle } from '../../bridge/tab-worker-cluster.js';
import type { GenerationDriverInput, GenerationDriverResult } from '../driver-contract.js';
import {
  buildFlowErrorDiagnostic,
  extractAppliedDurationFromSettings,
  isFlowModelId,
} from './flow-parsers.js';

export interface FlowSessionInitResult {
  ok: true;
  handle: TabWorkerHandle;
  email: string | null;
  creditsBefore: number | null;
  currentPageUrl: string;
  effectiveSelectedModelId: FlowModelId;
  snappedDurationSec: number;
  appliedDurationSec: number | null;
  strictModelLock: boolean;
  requireZeroCredits: boolean;
}

export interface FlowSessionBlockedResult {
  ok: false;
  failureResult: GenerationDriverResult;
}

export type FlowSessionOutcome = FlowSessionInitResult | FlowSessionBlockedResult;

const MODEL_CACHE_TTL_MS = 10 * 60_000;
const FRESH_PROBE_TTL_MS = 180_000;

export class FlowTabSessionManager {
  private readonly verifiedModelByTab = new Map<
    string,
    { url: string; modelId: FlowModelId; verifiedAt: number }
  >();

  public invalidateVerifiedModel(clientId: string, tabId: number): void {
    this.verifiedModelByTab.delete(`${clientId}:${tabId}`);
  }

  public getVerifiedModel(
    clientId: string,
    tabId: number,
  ): { url: string; modelId: FlowModelId; verifiedAt: number } | undefined {
    return this.verifiedModelByTab.get(`${clientId}:${tabId}`);
  }

  public async openTempTabIfNeeded(
    transport: CdpBridgeTransport,
    input: GenerationDriverInput,
  ): Promise<{ activeTabId: number; openedTempTabId: number | null }> {
    if (!input.useTempTab) {
      return { activeTabId: input.tabId, openedTempTabId: null };
    }
    const opened = await transport.sendCommand<{ tabId: number; url: string }>(
      input.clientId,
      'tabs.openTemp',
      { url: input.tempTabUrl ?? 'https://flow.google.com/', active: false },
      15_000,
    );
    return { activeTabId: opened.tabId, openedTempTabId: opened.tabId };
  }

  public async closeTempTab(
    transport: CdpBridgeTransport,
    clientId: string,
    openedTempTabId: number | null,
  ): Promise<void> {
    if (openedTempTabId === null) return;
    await transport
      .sendCommand(clientId, 'tabs.closeTemp', { tabId: openedTempTabId }, 5_000)
      .catch(() => undefined);
  }

  public async ensureWorkerHandle(
    cluster: TabWorkerCluster,
    clientId: string,
    tabId: number,
    signal?: AbortSignal,
  ): Promise<TabWorkerHandle> {
    return cluster.ensure(
      {
        clientId,
        workerKey: 'studio--flow',
        url: 'https://flow.google.com/',
        tabId,
        reuseExisting: true,
        openIfMissing: false,
      },
      signal,
    );
  }

  public async prepareSession(params: {
    cluster: TabWorkerCluster;
    input: GenerationDriverInput;
    flowModelId: FlowModelId;
    activeTabId: number;
    openedTempTabId: number | null;
  }): Promise<FlowSessionOutcome> {
    const { cluster, input, flowModelId, activeTabId, openedTempTabId } = params;
    const primarySpec = findModelSpec(flowModelId);
    const strictModelLock = Boolean(input.lockedModel);
    const requireZeroCredits = Boolean(
      input.requireZeroCredits || (strictModelLock && isUnlimitedFlowModelId(flowModelId)),
    );
    const fallbackSpec =
      strictModelLock || requireZeroCredits
        ? null
        : input.fallbackModelId && input.fallbackModelId !== flowModelId
          ? findModelSpec(input.fallbackModelId)
          : null;

    let effectiveSelectedModelId: FlowModelId = flowModelId;
    let snappedDurationSec = resolveSupportedDuration(input.durationSec, primarySpec);
    let email: string | null = null;
    let creditsBefore: number | null = null;

    const handle = await this.ensureWorkerHandle(cluster, input.clientId, activeTabId, input.signal);

    const hasFreshKnown = Boolean(
      input.knownEmail &&
        input.knownCredits !== null &&
        input.knownCredits !== undefined &&
        input.knownActiveModelId &&
        input.knownProbedAt &&
        Date.now() - input.knownProbedAt < FRESH_PROBE_TTL_MS,
    );

    const isNewTempTab = openedTempTabId !== null || Boolean(input.useTempTab);
    // The stored service URL may still be the library while the tab is editing a clip.
    let currentPageUrl = handle.url || (isNewTempTab ? '' : (input.knownPageUrl ?? ''));
    let activeModelId: string | null = null;

    if (hasFreshKnown) {
      await handle
        .call('dismissPopups', { closeTransientOverlays: true }, { signal: input.signal })
        .catch(() => undefined);
      email = input.knownEmail ?? null;
      creditsBefore = input.knownCredits ?? null;
      if (
        !isNewTempTab &&
        !strictModelLock &&
        !requireZeroCredits &&
        input.knownActiveModelId &&
        isFlowModelId(input.knownActiveModelId) &&
        (input.knownActiveModelId === flowModelId ||
          (fallbackSpec && input.knownActiveModelId === fallbackSpec.id))
      ) {
        effectiveSelectedModelId = input.knownActiveModelId;
        snappedDurationSec = resolveSupportedDuration(
          input.durationSec,
          findModelSpec(effectiveSelectedModelId),
        );
        activeModelId = effectiveSelectedModelId;
      }
    } else {
      input.onProgress?.({ stage: 'probing', progress: 0, message: 'Probing Flow tab state & credits' });
      const gateProbe = await handle.call<{
        url?: string;
        email?: string | null;
        creditsBalance?: number | null;
        hasProjectPage?: boolean;
        activeModelId?: string | null;
        activeModelCost?: number | null;
      }>(
        'checkGateAndCredits',
        {
          primaryModelId: flowModelId,
          fallbackModelId: fallbackSpec?.id ?? null,
          locked: strictModelLock,
          requireZeroCredits,
        },
        { timeoutMs: 35_000, signal: input.signal },
      );
      if (gateProbe?.email) email = gateProbe.email;
      if (typeof gateProbe?.creditsBalance === 'number') creditsBefore = gateProbe.creditsBalance;
      if (gateProbe?.url) currentPageUrl = gateProbe.url;
      activeModelId = gateProbe?.activeModelId ?? null;
      if (
        activeModelId &&
        isFlowModelId(activeModelId) &&
        (activeModelId === flowModelId || (fallbackSpec && activeModelId === fallbackSpec.id)) &&
        !(requireZeroCredits && typeof gateProbe?.activeModelCost === 'number' && gateProbe.activeModelCost > 0)
      ) {
        effectiveSelectedModelId = activeModelId;
        snappedDurationSec = resolveSupportedDuration(
          input.durationSec,
          findModelSpec(effectiveSelectedModelId),
        );
      } else if (strictModelLock || requireZeroCredits) {
        activeModelId = null;
      }
    }

    if (!/\/project\/[^/?#]+\/?(?:[?#].*)?$/.test(currentPageUrl)) {
      input.onProgress?.({
        stage: 'configuring',
        progress: 0,
        message: 'Entering editable Flow /project/ workspace',
      });
      const entered = await handle.call<{ entered: boolean; url: string }>(
        'ensureProjectWorkspace',
        undefined,
        { timeoutMs: 35_000, signal: input.signal },
      );
      if (!entered?.entered) {
        throw new Error('Flow tab is not on an editable /project/ page and could not auto-enter one');
      }
      if (entered.url) currentPageUrl = entered.url;
      // Navigating from '/' into '/project/' invalidates any pre-project known/cached model state.
      activeModelId = null;
      this.verifiedModelByTab.delete(`${input.clientId}:${activeTabId}`);
    }

    const tabModelKey = `${input.clientId}:${activeTabId}`;
    const cachedTabModel =
      !strictModelLock && !requireZeroCredits
        ? this.verifiedModelByTab.get(tabModelKey)
        : undefined;
    if (
      !activeModelId &&
      cachedTabModel &&
      currentPageUrl &&
      cachedTabModel.url === currentPageUrl &&
      Date.now() - cachedTabModel.verifiedAt < MODEL_CACHE_TTL_MS &&
      (cachedTabModel.modelId === flowModelId ||
        (fallbackSpec && cachedTabModel.modelId === fallbackSpec.id))
    ) {
      effectiveSelectedModelId = cachedTabModel.modelId;
      snappedDurationSec = resolveSupportedDuration(
        input.durationSec,
        findModelSpec(effectiveSelectedModelId),
      );
      activeModelId = effectiveSelectedModelId;
    }

    if (
      strictModelLock ||
      requireZeroCredits ||
      (activeModelId !== flowModelId && !(fallbackSpec && activeModelId === fallbackSpec.id))
    ) {
      input.onProgress?.({
        stage: 'configuring',
        progress: 0,
        message: `Selecting Flow model ${primarySpec.displayName}`,
      });
      const modelRes = await handle.call<{
        activeModelId: string | null;
        activeModelLabel: string | null;
        activeModelCost?: number | null;
      }>(
        'probeAndApplyModel',
        {
          primaryModelId: flowModelId,
          fallbackModelId: fallbackSpec?.id ?? null,
          locked: strictModelLock,
          requireZeroCredits,
        },
        { timeoutMs: 35_000, signal: input.signal },
      );
      const probedId = modelRes?.activeModelId ?? null;
      const probedCost =
        typeof modelRes?.activeModelCost === 'number' && Number.isFinite(modelRes.activeModelCost)
          ? modelRes.activeModelCost
          : null;
      const matchesAllowedModel = Boolean(
        probedId &&
          isFlowModelId(probedId) &&
          (probedId === flowModelId || (fallbackSpec && probedId === fallbackSpec.id)),
      );
      const passesZeroGate =
        !requireZeroCredits ||
        (probedId !== null &&
          isUnlimitedFlowModelId(probedId) &&
          (probedCost === null || probedCost === 0));

      if (matchesAllowedModel && passesZeroGate && probedId && isFlowModelId(probedId)) {
        effectiveSelectedModelId = probedId;
        snappedDurationSec = resolveSupportedDuration(
          input.durationSec,
          findModelSpec(effectiveSelectedModelId),
        );
      } else if (strictModelLock || requireZeroCredits) {
        const lockErrCode = requireZeroCredits
          ? 'FLOW_ZERO_CREDIT_GUARD_BLOCKED'
          : 'FLOW_MODEL_LOCK_MISMATCH';
        const lockMsg = requireZeroCredits
          ? `锁定 0 分无限刷模型「${primarySpec.displayName}」未生效（页面当前为「${modelRes?.activeModelLabel ?? probedId ?? '未知模型'}」${probedCost !== null ? `，预计 ${probedCost} 积分` : ''}），已硬拦截中止（0 扣分）并退回队列`
          : `锁定模型「${primarySpec.displayName}」不可用（页面当前为「${modelRes?.activeModelLabel ?? probedId ?? '未知模型'}」），已中止提交并退回队列`;
        return {
          ok: false,
          failureResult: {
            ok: false,
            email,
            creditsBefore,
            creditsAfter: creditsBefore,
            mediaId: null,
            downloadUrl: null,
            downloadedFilePath: null,
            actualModelId: probedId && isFlowModelId(probedId) ? probedId : effectiveSelectedModelId,
            alreadySubmitted: false,
            assignedClientId: input.clientId,
            assignedTabId: activeTabId,
            submittedAt: null,
            assetSignature: null,
            errorCode: lockErrCode,
            failoverCode: 'model_lock_blocked',
            diagnosticMessage: buildFlowErrorDiagnostic(lockErrCode, lockMsg),
            error: lockMsg,
            tempTabId: openedTempTabId,
          },
        };
      } else {
        throw new Error(`Failed to select Flow model ${flowModelId}`);
      }
    }

    if (currentPageUrl) {
      this.verifiedModelByTab.set(tabModelKey, {
        url: currentPageUrl,
        modelId: effectiveSelectedModelId,
        verifiedAt: Date.now(),
      });
    }

    let settingsRes = await handle.call<{
      ok: boolean;
      error?: string;
      appliedDurationSec?: number | null;
      summaryText?: string;
    }>(
      'configureGenerationSettings',
      {
        aspectRatio: input.aspectRatio,
        resolution: input.resolution,
        durationSec: snappedDurationSec,
        outputsPerPrompt: input.outputsPerPrompt,
      },
      { timeoutMs: 35_000, signal: input.signal },
    );
    if (settingsRes && settingsRes.ok === false) {
      throw new Error(settingsRes.error ?? 'Failed to configure Flow video settings');
    }
    let appliedDurationSec = extractAppliedDurationFromSettings(settingsRes);
    if (
      appliedDurationSec !== null &&
      appliedDurationSec < snappedDurationSec &&
      snappedDurationSec >= 7
    ) {
      // (a) Invalidate verified tab model cache & re-probe model/slider max before retrying settings
      this.verifiedModelByTab.delete(tabModelKey);
      const reprobeModel = await handle
        .call<{ activeModelId?: string | null }>(
          'probeAndApplyModel',
          {
            primaryModelId: effectiveSelectedModelId,
            fallbackModelId: strictModelLock || requireZeroCredits ? null : (fallbackSpec?.id ?? null),
            locked: strictModelLock,
            requireZeroCredits,
          },
          { timeoutMs: 35_000, signal: input.signal },
        )
        .catch(() => null);
      if (
        reprobeModel?.activeModelId &&
        isFlowModelId(reprobeModel.activeModelId) &&
        (reprobeModel.activeModelId === flowModelId ||
          (fallbackSpec && reprobeModel.activeModelId === fallbackSpec.id))
      ) {
        effectiveSelectedModelId = reprobeModel.activeModelId;
        snappedDurationSec = resolveSupportedDuration(
          input.durationSec,
          findModelSpec(effectiveSelectedModelId),
        );
        if (currentPageUrl) {
          this.verifiedModelByTab.set(tabModelKey, {
            url: currentPageUrl,
            modelId: effectiveSelectedModelId,
            verifiedAt: Date.now(),
          });
        }
      }

      // (b) Retry configureGenerationSettings
      settingsRes = await handle.call<{
        ok: boolean;
        error?: string;
        appliedDurationSec?: number | null;
        summaryText?: string;
      }>(
        'configureGenerationSettings',
        {
          aspectRatio: input.aspectRatio,
          resolution: input.resolution,
          durationSec: snappedDurationSec,
          outputsPerPrompt: input.outputsPerPrompt,
        },
        { timeoutMs: 35_000, signal: input.signal },
      );
      if (settingsRes && settingsRes.ok === false) {
        throw new Error(settingsRes.error ?? 'Failed to configure Flow video settings');
      }
      appliedDurationSec = extractAppliedDurationFromSettings(settingsRes) ?? appliedDurationSec;

      // (c) If still clamped and fallbackModelId differs & supports target duration, try switching to fallback
      if (
        !strictModelLock &&
        !requireZeroCredits &&
        appliedDurationSec !== null &&
        appliedDurationSec < snappedDurationSec &&
        snappedDurationSec >= 7 &&
        fallbackSpec &&
        fallbackSpec.id !== effectiveSelectedModelId &&
        resolveSupportedDuration(input.durationSec, fallbackSpec) >= snappedDurationSec
      ) {
        const fallbackModelRes = await handle
          .call<{ activeModelId?: string | null }>(
            'probeAndApplyModel',
            {
              primaryModelId: fallbackSpec.id,
              fallbackModelId: null,
            },
            { timeoutMs: 35_000, signal: input.signal },
          )
          .catch(() => null);
        if (fallbackModelRes?.activeModelId === fallbackSpec.id) {
          effectiveSelectedModelId = fallbackSpec.id;
          snappedDurationSec = resolveSupportedDuration(input.durationSec, fallbackSpec);
          if (currentPageUrl) {
            this.verifiedModelByTab.set(tabModelKey, {
              url: currentPageUrl,
              modelId: effectiveSelectedModelId,
              verifiedAt: Date.now(),
            });
          }
          const fbSettingsRes = await handle.call<{
            ok: boolean;
            error?: string;
            appliedDurationSec?: number | null;
            summaryText?: string;
          }>(
            'configureGenerationSettings',
            {
              aspectRatio: input.aspectRatio,
              resolution: input.resolution,
              durationSec: snappedDurationSec,
              outputsPerPrompt: input.outputsPerPrompt,
            },
            { timeoutMs: 35_000, signal: input.signal },
          );
          if (fbSettingsRes && fbSettingsRes.ok === false) {
            throw new Error(fbSettingsRes.error ?? 'Failed to configure Flow video settings');
          }
          appliedDurationSec =
            extractAppliedDurationFromSettings(fbSettingsRes) ?? appliedDurationSec;
        }
      }

      if (
        appliedDurationSec !== null &&
        appliedDurationSec < snappedDurationSec &&
        snappedDurationSec >= 7
      ) {
        return {
          ok: false,
          failureResult: {
            ok: false,
            email,
            creditsBefore,
            creditsAfter: null,
            mediaId: null,
            downloadUrl: null,
            downloadedFilePath: null,
            actualModelId: effectiveSelectedModelId,
            appliedDurationSec,
            alreadySubmitted: false,
            assignedClientId: input.clientId,
            assignedTabId: activeTabId,
            submittedAt: null,
            assetSignature: null,
            errorCode: 'FLOW_DURATION_CLAMPED',
            failoverCode: 'duration_clamped',
            diagnosticMessage: buildFlowErrorDiagnostic(
              'FLOW_DURATION_CLAMPED',
              `Flow clamped duration to ${appliedDurationSec}s (target ${snappedDurationSec}s)`,
            ),
            error: `FLOW_DURATION_CLAMPED: Flow clamped duration to ${appliedDurationSec}s (target ${snappedDurationSec}s)`,
            tempTabId: openedTempTabId,
          },
        };
      }
    }

    return {
      ok: true,
      handle,
      email,
      creditsBefore,
      currentPageUrl,
      effectiveSelectedModelId,
      snappedDurationSec,
      appliedDurationSec,
      strictModelLock,
      requireZeroCredits,
    };
  }
}
