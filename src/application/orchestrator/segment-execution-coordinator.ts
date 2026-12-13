import { quotaReview, VIDS_DAILY_LIMIT_RE } from '../../shared/browser-prompts.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as waitForRender } from 'node:timers/promises';
import {
  extractClaimTokensFromTile,
  matchClaimableFlowTiles,
  normalizeClaimText,
  normalizeFlowPageKey,
  type ClaimableFlowTile,
  type ClaimableSegmentTarget,
} from '../../domain/auto-claim-matcher.js';
import {
  AccountCreditLedger,
  normalizeEmail,
  type CooldownScope,
} from '../../domain/credit-ledger.js';
import { getLanguagePack } from '../../domain/language-packs/registry.js';
import { isSegmentActiveStatus } from '../../domain/pipeline-state-machine.js';
import {
  DEFAULT_CAMERA_MOTION_TEXT,
  resolveSegmentPrompt,
} from '../../domain/prompt-renderer.js';
import {
  canWorkerClaimTask,
  classifyAutomationFailure,
  resolveNextQaRetryDurationSec,
  type FlowClusterPolicyContext,
  type SchedulableTask,
} from '../../domain/scheduler-rules.js';
import { MAX_PAGE_RELOADS } from '../../infrastructure/automation/driver-contract.js';
import { normalizeFlowMediaUrlKey } from '../../infrastructure/automation/flow-driver.js';
import type { BrowserServiceRegistry } from '../../infrastructure/bridge/browser-service-registry.js';
import { CdpSessionRelay } from '../../infrastructure/bridge/cdp-session-relay.js';
import type { TabWorkerCluster } from '../../infrastructure/bridge/tab-worker-cluster.js';
import type { WsGateway } from '../../infrastructure/bridge/ws-gateway.js';
import { archiveClip, relocateClip } from '../../infrastructure/media/clip-relocator.js';
import type { ComponentManager } from '../../infrastructure/media/component-manager.js';
import { refineEdgeTrimWithVad } from '../../infrastructure/media/silence-trim.js';
import {
  evaluateSpeechCompletenessFromMetrics,
  speechReviewText,
  extractEdgeSilenceMetrics,
  type ExtractedEdgeSilenceMetrics,
} from '../../infrastructure/media/speech-completeness-qa.js';
import {
  inspectClipQuality,
  probeVideoClip,
} from '../../infrastructure/media/video-qc-concat.js';
import type { PersistenceClient } from '../../infrastructure/persistence/persistence-client.js';
import type {
  ClaimBrowserClipsResponse,
  PipelineRuntimeStatus,
} from '../../shared/api-contract.js';
import { SSE_EVENTS, WORKER_LEASE_TIMEOUT_MS } from '../../shared/ipc-channels.js';
import {
  estimateGenerationCredits,
  findModelSpec,
  resolveSupportedDuration,
  type FlowModelId,
  type ModelId,
  type PlatformId,
} from '../../shared/platform-models.js';
import {
  DEFAULT_PROMPT_TEMPLATES,
  type BrowserServiceErrorCode,
  type BrowserWorkerState,
  type SegmentSpeechQaReport,
  type VideoProject,
  type VideoSegment,
} from '../../shared/types.js';
import type { StudioEventHub } from '../event-hub.js';
import { ServiceHttpError, type ProjectService } from '../project-service.js';
import type { SubtitleStudioService } from '../subtitle-studio-service.js';
import {
  DEFAULT_MAX_TRANSIENT_RETRIES,
  formatWorkerBrowserLabel,
  mapDriverStageToSegmentStatus,
  normalizeRealMediaId,
  sanitizeDirSegment,
  type ClaimedClipFingerprint,
  type InFlightTaskHandle,
  type LaunchSegmentTaskParams,
  type OrchestratorAutomationDriver,
  type OrchestratorDriverInput,
  type OrchestratorDriverResult,
  type SubmissionTelemetryRecord,
  type SubmittedOrphanRecord,
} from './orchestrator-types.js';

export interface SegmentExecutionCoordinatorDeps {
  projectService: ProjectService;
  subtitleStudioService: SubtitleStudioService;
  wsGateway: WsGateway;
  tabWorkerCluster: TabWorkerCluster;
  serviceRegistry: BrowserServiceRegistry;
  componentManager: ComponentManager;
  persistence: PersistenceClient;
  eventHub: StudioEventHub;
  ledger: AccountCreditLedger;
  defaultOutputRootDir: string;
  maxTransientRetries?: number;
  getDriver: (platform: PlatformId) => OrchestratorAutomationDriver;
  getWorker: (clientId: string) => BrowserWorkerState | undefined;
  getAllWorkers: () => BrowserWorkerState[];
  getBrowsers: () => BrowserWorkerState[];
  syncWorkerState: (worker: BrowserWorkerState, now?: number) => void;
  getPipelineStatus: () => PipelineRuntimeStatus;
  isPipelineRunning: () => boolean;
  isPipelineStopping: () => boolean;
  pauseForVerification: () => void;
  isShutdown: () => boolean;
  triggerScheduleTick: () => void;
  broadcastPipelineStatus?: (force?: boolean) => void;
  registerInFlightTask: (handle: InFlightTaskHandle) => void;
  unregisterInFlightTask: (segmentId: string, clientId: string) => boolean;
  hasInFlightSegment: (segmentId: string) => boolean;
  getInFlightClientCount: (clientId: string) => number;
  hasConcurrentFlowActive: (segmentId: string, clientId: string, email: string) => boolean;
  maybeAutoReloadExtension: (clientId: string) => Promise<unknown>;
  markCanarySegmentSubmitted: (segmentId: string) => void;
  promoteCanaryForSegment: (
    projectId: string,
    segmentId: string,
    startAssetSha256?: string | null,
  ) => void;
  clearCanaryForSegment: (segmentId: string) => void;
  maybeFinalizeProject: (projectId: string) => Promise<void>;
  isBatchActive: () => boolean;
  refreshBatchOnQaReject: () => void;
  notifyBatchWaiters: () => void;
}

const WAITING_FOR_TAKEOVER = '等待其他可用浏览器接管';
const TAKEOVER_AUDIT_RE = /由其他浏览器接管|切换其他(?:可用)?浏览器/;

export class SegmentExecutionCoordinator {
  private readonly projectService: ProjectService;
  private readonly subtitleStudioService: SubtitleStudioService;
  private readonly wsGateway: WsGateway;
  private readonly tabWorkerCluster: TabWorkerCluster;
  private readonly serviceRegistry: BrowserServiceRegistry;
  private readonly componentManager: ComponentManager;
  private readonly persistence: PersistenceClient;
  private readonly eventHub: StudioEventHub;
  private readonly ledger: AccountCreditLedger;
  private readonly defaultOutputRootDir: string;
  private readonly maxTransientRetries: number;
  private readonly deps: SegmentExecutionCoordinatorDeps;

  private readonly projectClipMutexes = new Map<string, Promise<void>>();
  private readonly projectClipFingerprints = new Map<
    string,
    Map<string, ClaimedClipFingerprint>
  >();
  private readonly submittedOrphanBySegment = new Map<string, SubmittedOrphanRecord>();
  private readonly submissionTelemetryBySegment = new Map<string, SubmissionTelemetryRecord>();
  private readonly vidsBaselineBySegment = new Map<
    string,
    { genIds: string[]; videoSrcs: string[] }
  >();
  private readonly tabReloadSelfHealCounts = new Map<string, number>();
  private readonly autoClaimingClients = new Set<string>();
  private readonly pendingAutoClaimTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly clipSha256Cache = new Map<
    string,
    { signature: string; sha256: string }
  >();

  public constructor(deps: SegmentExecutionCoordinatorDeps) {
    this.deps = deps;
    this.projectService = deps.projectService;
    this.subtitleStudioService = deps.subtitleStudioService;
    this.wsGateway = deps.wsGateway;
    this.tabWorkerCluster = deps.tabWorkerCluster;
    this.serviceRegistry = deps.serviceRegistry;
    this.componentManager = deps.componentManager;
    this.persistence = deps.persistence;
    this.eventHub = deps.eventHub;
    this.ledger = deps.ledger;
    this.defaultOutputRootDir = path.resolve(deps.defaultOutputRootDir);
    this.maxTransientRetries = Math.max(
      0,
      deps.maxTransientRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES,
    );
  }

  public clearSegmentTransientState(segmentId: string): void {
    this.submissionTelemetryBySegment.delete(segmentId);
    this.submittedOrphanBySegment.delete(segmentId);
    this.vidsBaselineBySegment.delete(segmentId);
    this.tabReloadSelfHealCounts.delete(segmentId);
  }

  public async rejectRetainedNeedsCheckClip(
    project: VideoProject,
    segment: VideoSegment,
  ): Promise<void> {
    if (segment.status === 'needs_check' && segment.videoPath) {
      await archiveClip(segment.videoPath, 'manual');
    }

    const email = normalizeEmail(segment.assignedEmail ?? '');
    if (!email) return;

    const tokenSet = new Set<string>();
    if (segment.mediaId) {
      const normMid = normalizeRealMediaId(segment.mediaId);
      if (normMid) tokenSet.add(normMid);
      tokenSet.add(segment.mediaId);
    }
    if (segment.sourceUrlKey) {
      tokenSet.add(segment.sourceUrlKey);
    }
    const tokens = Array.from(tokenSet).filter((t) => Boolean(t && t.trim()));
    if (tokens.length === 0) return;

    const worker =
      (segment.assignedClientId ? this.deps.getWorker(segment.assignedClientId) : undefined) ??
      this.deps.getAllWorkers().find((w) => normalizeEmail(w.email) === email);
    const rawUrl = project.platform === 'vids'
      ? (worker?.services.vids.url || worker?.pageUrl || '')
      : (worker?.services.flow.url || worker?.pageUrl || '');
    const pageKey = rawUrl ? normalizeFlowPageKey(rawUrl) : '';

    const nowTs = Date.now();
    await this.persistence
      .upsertMediaClaims?.(
        tokens.map((mediaToken) => ({
          email,
          pageKey,
          mediaToken,
          segmentId: segment.id,
          projectId: project.id,
          kind: 'rejected' as const,
          createdAt: nowTs,
        })),
      )
      .catch(() => undefined);
  }

  private reservePageReload(segmentId: string): number {
    const count = this.getTabReloadSelfHealCount(segmentId);
    if (count >= MAX_PAGE_RELOADS || this.deps.isShutdown() || this.deps.isPipelineStopping()) return 0;
    this.tabReloadSelfHealCounts.set(segmentId, count + 1);
    return count + 1;
  }

  public getTabReloadSelfHealCount(segmentId: string): number {
    return this.tabReloadSelfHealCounts.get(segmentId) ?? 0;
  }

  public clearProjectClipFingerprints(projectId: string): void {
    this.projectClipFingerprints.delete(projectId);
  }

  public clearSegmentClipFingerprint(projectId: string, segmentId: string): void {
    const projectMap = this.projectClipFingerprints.get(projectId);
    if (!projectMap) return;
    projectMap.delete(segmentId);
    if (projectMap.size === 0) {
      this.projectClipFingerprints.delete(projectId);
    }
  }

  public async withProjectClipLock<T>(
    projectId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.projectClipMutexes.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextTail = prev.then(
      () => gate,
      () => gate,
    );
    this.projectClipMutexes.set(projectId, nextTail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.projectClipMutexes.get(projectId) === nextTail) {
        this.projectClipMutexes.delete(projectId);
      }
    }
  }

  public async getOrComputeClipSha256(filePath: string): Promise<string> {
    const resolved = path.resolve(filePath);
    const st = await fs.promises.stat(resolved);
    const signature = `${st.size}|${Math.round(st.mtimeMs)}`;
    const cached = this.clipSha256Cache.get(resolved);
    if (cached && cached.signature === signature) {
      return cached.sha256;
    }

    const sha256 = await new Promise<string>((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(resolved);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    });

    if (this.clipSha256Cache.size >= 256) {
      const oldestKey = this.clipSha256Cache.keys().next().value;
      if (oldestKey) this.clipSha256Cache.delete(oldestKey);
    }
    this.clipSha256Cache.set(resolved, { signature, sha256 });
    return sha256;
  }

  public resolveProjectOutputDir(project: VideoProject): string {
    if (project.outputDir && project.outputDir.trim().length > 0) {
      return path.resolve(project.outputDir.trim());
    }
    const settingsDir = this.projectService.getSettings().defaultOutputDir.trim();
    const baseRoot = settingsDir.length > 0 ? path.resolve(settingsDir) : this.defaultOutputRootDir;
    const folderName = sanitizeDirSegment(project.name, project.id);
    const collision = this.projectService.listProjects().some((other) =>
      other.id !== project.id && !other.outputDir?.trim() &&
      sanitizeDirSegment(other.name, other.id).toLowerCase() === folderName.toLowerCase(),
    );
    if (collision) return path.join(baseRoot, folderName + '-' + sanitizeDirSegment(project.id, 'project'));
    return path.join(baseRoot, folderName);
  }

  public launchSegmentTask(params: LaunchSegmentTaskParams): void {
    const {
      project,
      segment,
      worker,
      effectivePlatform,
      effectiveModelId,
      effectiveFallbackModelId,
      lockedModel,
      requireZeroCredits,
      effectiveCost,
      startAssetSha256,
      endAssetSha256,
    } = params;

    const abortController = new AbortController();

    const serviceTabId =
      effectivePlatform === 'flow'
        ? worker.services.flow.tabId
        : worker.services.vids.tabId;
    const resolvedTabId = worker.supportsTabWorkers
      ? (serviceTabId ?? worker.tabId ?? 0)
      : (worker.tabId ?? 0);

    const promise = this.executeSegmentTask({
      projectId: project.id,
      segmentId: segment.id,
      clientId: worker.clientId,
      workerEmail: worker.email,
      tabId: resolvedTabId,
      effectivePlatform,
      effectiveModelId,
      effectiveFallbackModelId,
      lockedModel,
      requireZeroCredits,
      effectiveCost,
      startAssetSha256,
      endAssetSha256,
      abortController,
    }).finally(() => {
      const becameIdle = this.deps.unregisterInFlightTask(segment.id, worker.clientId);
      if (becameIdle) {
        void this.deps.maybeAutoReloadExtension(worker.clientId).catch(() => undefined);
      }
      this.deps.broadcastPipelineStatus?.();
      this.deps.notifyBatchWaiters();
      if (this.deps.isPipelineRunning() && !this.deps.isPipelineStopping()) {
        this.deps.triggerScheduleTick();
      }
    });

    this.deps.registerInFlightTask({
      projectId: project.id,
      segmentId: segment.id,
      clientId: worker.clientId,
      email: worker.email,
      effectivePlatform,
      abortController,
      promise,
    });
  }

  public async executeSegmentTask(params: {
    projectId: string;
    segmentId: string;
    clientId: string;
    workerEmail: string;
    tabId: number;
    effectivePlatform: PlatformId;
    effectiveModelId: ModelId;
    effectiveFallbackModelId: FlowModelId | null;
    lockedModel: boolean;
    requireZeroCredits: boolean;
    effectiveCost: number;
    startAssetSha256: string | null;
    endAssetSha256: string | null;
    abortController: AbortController;
  }): Promise<void> {
    const {
      projectId,
      segmentId,
      clientId,
      tabId,
      effectivePlatform,
      effectiveModelId,
      effectiveFallbackModelId,
      lockedModel,
      requireZeroCredits,
      effectiveCost,
      startAssetSha256,
      endAssetSha256,
      abortController,
    } = params;

    let currentEmail = normalizeEmail(params.workerEmail);
    let submissionObserved = false;
    const settings = this.projectService.getSettings();
    const cooldownMs = Math.max(1, settings.cooldownMinutesOnLimit) * 60_000;
    const balanceBeforeClaim = this.ledger.getBalance(currentEmail);

    try {
      const initialBrowserLabel = formatWorkerBrowserLabel(
        this.deps.getWorker(clientId),
        currentEmail,
      );
      const claimedUpdate = await this.projectService.updateSegmentState(
        projectId,
        segmentId,
        (seg) => {
          const isCrossBrowserFromOtherEmail =
            typeof seg.failoverNote === 'string' &&
            (seg.failoverNote.endsWith(WAITING_FOR_TAKEOVER) || TAKEOVER_AUDIT_RE.test(seg.failoverNote)) &&
            (!currentEmail || !seg.failoverNote.toLowerCase().includes(currentEmail.toLowerCase()));
          const clearStaleSelfNote =
            typeof seg.failoverNote === 'string' &&
            seg.speechQaStatus !== 'retrying' &&
            !isCrossBrowserFromOtherEmail;

          return {
            ...seg,
            status: 'claimed',
            progress: 0,
            assignedClientId: clientId,
            assignedEmail: currentEmail,
            assignedPlatform: effectivePlatform,
            assignedBrowserLabel: initialBrowserLabel,
            ...(clearStaleSelfNote ? { failoverNote: null } : isCrossBrowserFromOtherEmail
              ? { failoverNote: seg.failoverNote!.replace(WAITING_FOR_TAKEOVER, '已由其他浏览器接管') }
              : {}),
            error: null,
            updatedAt: Date.now(),
          };
        },
        { broadcastProject: true },
      );
      if (!claimedUpdate) {
        this.ledger.release(currentEmail, segmentId);
        return;
      }

      const { project, segment } = claimedUpdate;
      const assetById = new Map(project.assets.map((a) => [a.id, a]));
      const startAsset = segment.startAssetId ? assetById.get(segment.startAssetId) : undefined;
      const endAsset =
        effectivePlatform === 'flow' && segment.endAssetId
          ? assetById.get(segment.endAssetId)
          : undefined;

      const allowedAssetRoots = [this.projectService.assetCacheRootDir];
      if (startAsset) allowedAssetRoots.push(path.dirname(startAsset.localPath));
      if (endAsset) allowedAssetRoots.push(path.dirname(endAsset.localPath));

      const workerRef = this.deps.getWorker(clientId);
      const uploadedHashesSnapshot = workerRef ? [...workerRef.uploadedAssetHashes] : [];
      const knownPageUrl =
        effectivePlatform === 'flow'
          ? (workerRef?.services.flow.url || workerRef?.pageUrl || null)
          : (workerRef?.services.vids.url || workerRef?.pageUrl || null);
      const pageKey = knownPageUrl ? normalizeFlowPageKey(knownPageUrl) : '';
      let observedSegmentPageUrl: string | null = knownPageUrl;

      let knownUploadedAssets: NonNullable<OrchestratorDriverInput['knownUploadedAssets']> = [];
      let knownBaselineTokens: string[] = [];
      if (effectivePlatform === 'flow' && currentEmail && pageKey) {
        const uploadedRows =
          (await this.persistence.listUploadedAssets?.(currentEmail, pageKey).catch(() => [])) ?? [];
        knownUploadedAssets = uploadedRows.map((r) => ({
          sha256: r.sha256,
          fileName: r.fileName,
          mediaId: r.mediaId,
          src: r.src,
        }));
        const claimRows =
          (await this.persistence.listMediaClaims?.(currentEmail, pageKey).catch(() => [])) ?? [];
        knownBaselineTokens = claimRows
          .map((r) => r.mediaToken)
          .filter((t) => typeof t === 'string' && t.length > 0);
      }

      if (effectivePlatform === 'vids' && workerRef?.supportsTabWorkers && tabId > 0) {
        const preBaseline = await this.tabWorkerCluster
          .call<{ genIds?: string[]; videoSrcs?: string[] }>({
            clientId,
            tabId,
            workerKey: 'studio--vids',
            method: 'snapshotVidsBaseline',
            timeoutMs: 8_000,
          })
          .catch(() => null);
        if (preBaseline) {
          const genIds = Array.isArray(preBaseline.genIds)
            ? preBaseline.genIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
            : [];
          const videoSrcs = Array.isArray(preBaseline.videoSrcs)
            ? preBaseline.videoSrcs.filter((x): x is string => typeof x === 'string' && x.length > 0)
            : [];
          this.vidsBaselineBySegment.set(segmentId, { genIds, videoSrcs });
          if (currentEmail && pageKey) {
            const nowTs = Date.now();
            const tokenSet = new Set<string>(['__baseline_recorded__', ...genIds]);
            for (const src of videoSrcs) {
              tokenSet.add(normalizeFlowMediaUrlKey(src) ?? src);
            }
            const records = Array.from(tokenSet).map((mediaToken) => ({
              email: currentEmail,
              pageKey,
              mediaToken,
              segmentId: null,
              projectId: null,
              kind: 'baseline' as const,
              createdAt: nowTs,
            }));
            void this.persistence.upsertMediaClaims?.(records).catch(() => undefined);
          }
        }
      }

      let attemptActive = true;
      const driver = this.deps.getDriver(effectivePlatform);
      const seq = String(segment.segmentIndex + 1).padStart(3, '0');
      const hasConcurrentFlowActive = (): boolean =>
        this.deps.hasConcurrentFlowActive(segmentId, clientId, currentEmail);
      const launchConcurrent = hasConcurrentFlowActive();
      this.submissionTelemetryBySegment.delete(segmentId);
      const pack = getLanguagePack(project.languageId);
      const templatesPool =
        settings.templates.length > 0 ? settings.templates : DEFAULT_PROMPT_TEMPLATES;
      const matchedTemplate =
        templatesPool.find((t) => t.id === project.templateId) ??
        DEFAULT_PROMPT_TEMPLATES.find((t) => t.id === project.templateId);
      const prevSegText = project.segments[segment.segmentIndex - 1]?.segmentText ?? '';
      const nextSegText = project.segments[segment.segmentIndex + 1]?.segmentText ?? '';
      const useTemplateRender = Boolean(
        matchedTemplate &&
          (!segment.renderedPrompt ||
            !segment.segmentText ||
            segment.renderedPrompt.includes(segment.segmentText)),
      );
      const effectiveRenderedPrompt = resolveSegmentPrompt({
        templateBody: useTemplateRender ? matchedTemplate!.body : segment.renderedPrompt,
        customPromptOverride: segment.customPromptOverride,
        immediateSpeechEnabled: settings.promptImmediateSpeechEnabled ?? true,
        qaRetryPacingCue: (segment.qaRetryCount ?? 0) > 0,
        context: {
          segmentText: segment.segmentText,
          segmentIndex: segment.segmentIndex,
          segmentTotal: project.segments.length,
          durationSec: segment.targetDurationSec,
          projectName: project.name,
          languageName: pack.displayName,
          prevSegmentText: prevSegText,
          nextSegmentText: nextSegText,
          cameraMotion: DEFAULT_CAMERA_MOTION_TEXT,
        },
      });
      const driverInput: OrchestratorDriverInput = {
        flowManualSubmit: effectivePlatform === 'flow' && settings.flowManualSubmit,
        onManualSubmitReady: async (targetTabId) => {
          abortController.signal.throwIfAborted();
          const note = `第 ${segment.segmentIndex + 1} 段已准备，请核对模型和积分，在 Flow 点击一次生成（等待 90 秒）`;
          this.eventHub.emitNotice('info', note);
          await this.tabWorkerCluster.focusTab(clientId, targetTabId).catch(() => {
            this.eventHub.emitNotice('warn', '无法切换窗口，请打开对应的 Flow 标签页手动提交');
          });
        },
        beforeSubmit: async () => {
          const updated = await this.projectService.updateSegmentState(projectId, segmentId, current => {
            abortController.signal.throwIfAborted();
            if (!attemptActive || this.deps.isPipelineStopping() || current.assignedClientId !== clientId ||
                current.segmentText !== segment.segmentText || current.renderedPrompt !== segment.renderedPrompt ||
                current.targetDurationSec !== segment.targetDurationSec || current.startAssetId !== segment.startAssetId ||
                current.endAssetId !== segment.endAssetId ||
                !['claimed', 'uploading', 'submitting'].includes(current.status)) {
              throw new Error('片段内容或归属已改变，取消本次提交');
            }
            return { ...current, status: 'submitting', progress: 0, updatedAt: Date.now() };
          });
          if (!updated) throw new Error('片段已移除，取消提交');
        },
        clientId,
        tabId,
        projectId,
        segmentId,
        segmentIndex: segment.segmentIndex,
        platform: effectivePlatform,
        modelId: effectiveModelId,
        fallbackModelId:
          effectivePlatform === 'flow'
            ? (lockedModel || requireZeroCredits ? null : effectiveFallbackModelId)
            : null,
        lockedModel: effectivePlatform === 'flow' ? lockedModel : false,
        requireZeroCredits: effectivePlatform === 'flow' ? requireZeroCredits : false,
        resolution: project.resolution,
        aspectRatio: project.aspectRatio,
        durationSec: segment.targetDurationSec,
        outputsPerPrompt: project.outputsPerPrompt,
        renderedPrompt: effectiveRenderedPrompt,
        segmentText: segment.segmentText,
        startAssetPath: startAsset?.localPath ?? null,
        endAssetPath: endAsset?.localPath ?? null,
        startAssetSha256,
        endAssetSha256: effectivePlatform === 'flow' ? endAssetSha256 : null,
        workerUploadedAssetHashes: uploadedHashesSnapshot,
        concurrentSiblingsActive: launchConcurrent,
        isConcurrentActive: hasConcurrentFlowActive,
        reservePageReload: () => {
          const count = this.reservePageReload(segmentId);
          if (count > 0) {
            void this.persistence.appendLog('info', 'pipeline',
              `片段 #${segment.segmentIndex + 1} 刷新 Flow 页面复检原任务（${count}/${MAX_PAGE_RELOADS}）`,
              { projectId, segmentId, clientId, count }).catch(() => undefined);
          }
          return count;
        },
        allowUnboundFallback: launchConcurrent ? false : undefined,
        allowedAssetRoots,
        downloadFilename: `flow-vids-studio/${project.id}/seg_${seq}_${segment.id}.mp4`,
        knownEmail: currentEmail || null,
        knownCredits:
          workerRef?.services.flow.creditsBalance ?? this.ledger.getBalance(currentEmail),
        knownActiveModelId:
          effectivePlatform === 'flow' && !lockedModel && !requireZeroCredits
            ? (workerRef?.services.flow.activeModelId ?? null)
            : null,
        knownPageUrl,
        knownProbedAt:
          effectivePlatform === 'flow' ? (workerRef?.services.flow.updatedAt ?? null) : null,
        knownUploadedAssets,
        knownBaselineTokens,
        onAssetUploaded: (asset) => {
          if (asset.pageUrl && asset.pageUrl.trim().length > 0) {
            observedSegmentPageUrl = asset.pageUrl.trim();
          }
          const assetEmail = normalizeEmail(asset.email ?? currentEmail);
          const assetPageKey = normalizeFlowPageKey(asset.pageUrl || knownPageUrl || '');
          if (!asset.sha256) return;
          const activeW = this.deps.getWorker(clientId);
          if (activeW && !activeW.uploadedAssetHashes.includes(asset.sha256)) {
            activeW.uploadedAssetHashes = [...activeW.uploadedAssetHashes, asset.sha256];
          }
          if (!assetEmail || !assetPageKey) return;
          void this.persistence
            .upsertUploadedAsset?.({
              email: assetEmail,
              pageKey: assetPageKey,
              sha256: asset.sha256,
              fileName: asset.fileName,
              mediaId: asset.mediaId ?? null,
              src: asset.src ?? null,
              updatedAt: Date.now(),
            })
            .catch(() => undefined);
        },
        onBaselineObserved: (info) => {
          if (info.pageUrl && info.pageUrl.trim().length > 0) {
            observedSegmentPageUrl = info.pageUrl.trim();
          }
          const obsEmail = normalizeEmail(info.email ?? currentEmail);
          const obsPageKey = normalizeFlowPageKey(info.pageUrl || knownPageUrl || '');
          if (!obsEmail || !obsPageKey || !Array.isArray(info.tokens)) return;
          const nowTs = Date.now();
          const normalizedSet = new Set<string>();
          for (const rawTok of info.tokens) {
            const trimmed = typeof rawTok === 'string' ? rawTok.trim() : '';
            if (!trimmed) continue;
            normalizedSet.add(normalizeFlowMediaUrlKey(trimmed) ?? trimmed);
          }
          // Always persist a page baseline marker so even an initially empty Flow page sets hasBaselineForPage.
          normalizedSet.add('__baseline_recorded__');
          const records = Array.from(normalizedSet).map((mediaToken) => ({
            email: obsEmail,
            pageKey: obsPageKey,
            mediaToken,
            segmentId: null,
            projectId: null,
            kind: 'baseline' as const,
            createdAt: nowTs,
          }));
          void this.persistence.upsertMediaClaims?.(records).catch(() => undefined);
        },
        onSubmitted: (info) => {
          if (!attemptActive) return;
          submissionObserved = true;
          if (info.pageUrl && info.pageUrl.trim().length > 0) {
            observedSegmentPageUrl = info.pageUrl.trim();
          }
          this.deps.markCanarySegmentSubmitted(segmentId);
          const cleanMediaId = typeof info.mediaId === 'string' ? info.mediaId.trim() : '';
          const submittedEmail = info.email ? normalizeEmail(info.email) : '';
          const submittedPageKey = normalizeFlowPageKey(info.pageUrl || knownPageUrl || '');
          this.submittedOrphanBySegment.set(segmentId, {
            email: submittedEmail || currentEmail,
            pageKey: submittedPageKey,
            submittedAt: Date.now(),
          });
          void this.projectService
              .updateSegmentState(projectId, segmentId, (seg) => ({
                ...seg,
                status: seg.status === 'claimed' || seg.status === 'uploading' || seg.status === 'submitting'
                  ? 'polling' : seg.status,
                ...(cleanMediaId ? { mediaId: cleanMediaId } : {}),
                ...(submittedEmail ? { assignedEmail: submittedEmail } : {}),
                updatedAt: Date.now(),
              }))
              .catch(() => undefined);
        },
        onSubmissionTelemetry: (info) => {
          if (!attemptActive) return;
          submissionObserved = true;
          if (info.pageUrl && info.pageUrl.trim().length > 0) {
            observedSegmentPageUrl = info.pageUrl.trim();
          }
          const teleEmail = info.email ? normalizeEmail(info.email) : currentEmail;
          const telePageKey = normalizeFlowPageKey(info.pageUrl || knownPageUrl || '');
          this.submissionTelemetryBySegment.set(segmentId, {
            email: teleEmail,
            pageKey: telePageKey,
            assignedClientId: info.assignedClientId,
            assignedTabId: info.assignedTabId,
            submittedAt: info.submittedAt,
            assetSignature: info.assetSignature,
          });
          if (!this.submittedOrphanBySegment.has(segmentId)) {
            this.submittedOrphanBySegment.set(segmentId, {
              email: teleEmail,
              pageKey: telePageKey,
              submittedAt: info.submittedAt,
            });
          }
        },
        signal: abortController.signal,
        onProgress: (ev) => {
          if (!attemptActive) return;
          const stage = mapDriverStageToSegmentStatus(ev.stage);
          if (stage === 'polling' || stage === 'downloading' || stage === 'qc_checking' || stage === 'ready') {
            submissionObserved = true;
          }
          // The driver has only downloaded a temp file. Readiness belongs to local clip verification.
          const nextStatus = stage === 'ready' ? 'qc_checking' : stage;
          const pct =
            (nextStatus === 'polling' || nextStatus === 'downloading') && Number.isFinite(ev.progress) && ev.progress > 0
              ? Math.min(99, Math.round(ev.progress))
              : 0;
          const w = this.deps.getWorker(clientId);
          if (w && w.activeSegmentId === segmentId) {
            w.activeStage = nextStatus;
            w.activeProgress = pct;
            this.eventHub.broadcast(SSE_EVENTS.browserPoolUpdated, {
              browsers: this.deps.getBrowsers(),
            });
          }
          void this.projectService.updateSegmentState(projectId, segmentId, (seg) => {
            if (!attemptActive) return seg;
            if (
              seg.assignedClientId !== clientId ||
              seg.status === 'pending' ||
              seg.status === 'ready' ||
              seg.status === 'failed' ||
              seg.status === 'needs_check'
            ) {
              return seg;
            }
            return {
              ...seg,
              status: nextStatus,
              progress: pct,
              updatedAt: Date.now(),
            };
          }).catch(() => undefined);
        },
      };

      let result: OrchestratorDriverResult;
      try {
        // Driver polling has its own shorter limits. This also bounds non-returning RPCs,
        // downloads and a driver that never acknowledges an abort.
        const { signal } = abortController;
        signal.throwIfAborted();
        let rejectStall!: (error: Error) => void;
        const stalled = new Promise<never>((_, reject) => { rejectStall = reject; });
        let grace: ReturnType<typeof setTimeout> | undefined;
        const onAbort = () => {
          grace = setTimeout(() => {
            // Late completion is possible. Wait for a claim instead of paying for a second job.
            submissionObserved = true;
            rejectStall(new Error('浏览器未响应停止请求，已结束等待，提交结果待确认'));
          }, 3_000);
          grace.unref?.();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        const deadline = setTimeout(() => {
          submissionObserved = true;
          abortController.abort('generation_timeout');
        }, 12 * 60_000);
        deadline.unref?.();
        try {
          result = await Promise.race([driver.generate(driverInput), stalled]);
        } finally {
          signal.removeEventListener('abort', onAbort);
          clearTimeout(deadline);
          if (grace) clearTimeout(grace);
        }
      } finally {
        attemptActive = false;
      }

      if (result.email && result.email.trim().length > 0) {
        const normalizedDriverEmail = normalizeEmail(result.email);
        if (normalizedDriverEmail && normalizedDriverEmail !== currentEmail) {
          // Transfer reservation cleanly if the driver discovered the real Google email.
          this.ledger.release(currentEmail, segmentId);
          currentEmail = normalizedDriverEmail;
          if (workerRef) {
            workerRef.email = currentEmail;
          }
          if (result.creditsBefore !== null) {
            this.ledger.updateBalance(currentEmail, result.creditsBefore);
          }
          if (effectiveCost > 0) {
            this.ledger.reserve(currentEmail, segmentId, effectiveCost);
          }
        }
      }

      if (!result.ok) {
        this.ledger.release(currentEmail, segmentId);
        if (result.creditsAfter !== null) {
          this.ledger.updateBalance(currentEmail, result.creditsAfter);
          this.serviceRegistry.recordObservedEmailAndCredits({
            clientId,
            serviceId: effectivePlatform,
            email: currentEmail,
            creditsBalance: result.creditsAfter,
          });
        }

        await this.handleSegmentFailure({
          projectId,
          segmentId,
          email: currentEmail,
          clientId,
          result: submissionObserved && (result.alreadySubmitted === undefined || abortController.signal.aborted)
            ? { ...result, alreadySubmitted: true }
            : result,
          signal: abortController.signal,
          abortedByStop:
            this.deps.isPipelineStopping() ||
            (abortController.signal.aborted && abortController.signal.reason !== 'client_disconnected'),
          cooldownMs,
          effectiveCost,
          requireZeroCredits,
        });
        return;
      }

      submissionObserved = true;
      if (!result.downloadedFilePath) {
        this.ledger.release(currentEmail, segmentId);
        await this.handleSegmentFailure({
          projectId,
          segmentId,
          email: currentEmail,
          clientId,
          result: {
            ...result,
            ok: false,
            alreadySubmitted: true,
            error: 'Driver returned ok=true without downloadedFilePath',
          },
          signal: abortController.signal,
          abortedByStop: false,
          cooldownMs,
          effectiveCost,
          requireZeroCredits,
        });
        return;
      }

      const live = this.projectService.getProject(projectId)?.segments.find(s => s.id === segmentId);
      if (!live || live.assignedClientId !== clientId || live.segmentText !== segment.segmentText ||
          live.renderedPrompt !== segment.renderedPrompt || live.startAssetId !== segment.startAssetId ||
          live.endAssetId !== segment.endAssetId || live.targetDurationSec !== segment.targetDurationSec) {
        this.ledger.release(currentEmail, segmentId);
        if (live?.assignedClientId === clientId) {
          await this.projectService.updateSegmentState(projectId, segmentId, cur => ({
            ...cur, status: 'needs_check', error: '生成期间内容已改变，旧结果未覆盖当前片段', updatedAt: Date.now(),
          }), { broadcastProject: true });
        }
        return;
      }

      // Record successfully uploaded asset hashes on this worker for future affinity & failover tracking.
      const activeWorker = this.deps.getWorker(clientId);
      if (activeWorker) {
        const hashSet = new Set(activeWorker.uploadedAssetHashes);
        if (startAssetSha256) hashSet.add(startAssetSha256);
        if (effectivePlatform === 'flow' && endAssetSha256) hashSet.add(endAssetSha256);
        if (Array.isArray(result.uploadedAssetHashes)) {
          for (const h of result.uploadedAssetHashes) {
            if (typeof h === 'string' && h.length > 0) hashSet.add(h);
          }
        }
        activeWorker.uploadedAssetHashes = Array.from(hashSet);
      }

      // Finalize the downloaded clip first so observed duration reflects the actual probed clip
      // before attributing credit spend to a duration bucket in credit_observations.
      const beforeForSettle = result.creditsBefore ?? balanceBeforeClaim;
      const afterForSettle = result.creditsAfter;
      const rawActualDelta =
        beforeForSettle !== null &&
        afterForSettle !== null &&
        Number.isFinite(beforeForSettle) &&
        Number.isFinite(afterForSettle)
          ? beforeForSettle - afterForSettle
          : null;

      const latestWorker = this.deps.getWorker(clientId);
      const latestWorkerPageUrl =
        effectivePlatform === 'flow'
          ? (latestWorker?.services.flow.url || latestWorker?.pageUrl || null)
          : (latestWorker?.services.vids.url || latestWorker?.pageUrl || null);
      const postGeneratePageUrl =
        observedSegmentPageUrl && normalizeFlowPageKey(observedSegmentPageUrl) !== 'flow_root'
          ? observedSegmentPageUrl
          : latestWorkerPageUrl && normalizeFlowPageKey(latestWorkerPageUrl) !== 'flow_root'
            ? latestWorkerPageUrl
            : observedSegmentPageUrl ?? latestWorkerPageUrl ?? knownPageUrl;

      this.vidsBaselineBySegment.delete(segmentId);

      const executedModelId = result.actualModelId ?? effectiveModelId;
      const finalized = await this.finalizeDownloadedSegmentClip({
        signal: abortController.signal,
        projectId,
        segmentId,
        clientId,
        browserLabel: formatWorkerBrowserLabel(latestWorker, currentEmail),
        email: currentEmail,
        platform: effectivePlatform,
        executedModelId,
        downloadedFilePath: result.downloadedFilePath,
        mediaId: result.mediaId,
        downloadUrl: result.downloadUrl,
        actualCreditsDelta: rawActualDelta,
        appliedDurationSec: result.appliedDurationSec ?? null,
        pageUrl: postGeneratePageUrl,
        finalizeAfter: false,
      });

      const actualClipDurationSec =
        finalized.segment?.actualDurationMs && finalized.segment.actualDurationMs > 0
          ? Math.max(1, Math.round(finalized.segment.actualDurationMs / 1000))
          : null;
      const executedSpecForLog = findModelSpec(executedModelId, settings.modelSpecs);
      const supportedDurationForLog = resolveSupportedDuration(
        segment.targetDurationSec,
        executedSpecForLog,
      );
      const expectedDurationForLog =
        typeof result.appliedDurationSec === 'number' &&
        Number.isFinite(result.appliedDurationSec) &&
        result.appliedDurationSec >= segment.targetDurationSec &&
        result.appliedDurationSec <= supportedDurationForLog
          ? result.appliedDurationSec
          : Math.max(segment.targetDurationSec, supportedDurationForLog);
      if (
        actualClipDurationSec !== null &&
        Math.abs(actualClipDurationSec - expectedDurationForLog) > 1.5
      ) {
        console.warn(
          `[PipelineOrchestrator] Segment ${segmentId} actual duration ${actualClipDurationSec}s diverged from target ${expectedDurationForLog}s (model=${executedModelId})`,
        );
      }
      const observedDurationSec = actualClipDurationSec ?? expectedDurationForLog;

      // Settle credits and detect pricing drift for calibration suggestions using actual executed model & clip duration.
      const configuredUnitCost = estimateGenerationCredits({
        modelId: executedModelId,
        resolution: project.resolution,
        durationSec: observedDurationSec,
        outputsPerPrompt: 1,
        customSpecs: settings.modelSpecs,
        planTier: latestWorker?.services?.flow?.planTier,
      });
      const settle = this.ledger.settle(
        currentEmail,
        segmentId,
        beforeForSettle,
        afterForSettle,
        {
          modelId: executedModelId,
          resolution: project.resolution,
          durationSec: observedDurationSec,
          configuredCost: configuredUnitCost,
          outputsPerPrompt: project.outputsPerPrompt,
        },
      );
      const settledBalance = this.ledger.getBalance(currentEmail);
      if (settledBalance !== null) {
        this.serviceRegistry.recordObservedEmailAndCredits({
          clientId,
          serviceId: effectivePlatform,
          email: currentEmail,
          creditsBalance: settledBalance,
        });
      }

      if (settle.observedUnitCost !== null) {
        await this.persistence
          .recordCreditObservation({
            modelId: executedModelId,
            resolution: project.resolution,
            durationSec: observedDurationSec,
            observedCost: settle.observedUnitCost,
            email: currentEmail,
          })
          .catch(() => undefined);
      }

      if (settle.calibrationSuggestion !== null) {
        this.eventHub.broadcast(
          SSE_EVENTS.creditCalibrationSuggested,
          settle.calibrationSuggestion,
        );
      }
    } catch (err: unknown) {
      this.ledger.release(currentEmail, segmentId);
      const message = err instanceof Error ? err.message : String(err);
      await this.handleSegmentFailure({
        projectId,
        segmentId,
        email: currentEmail,
        clientId,
        result: {
          ok: false,
          email: currentEmail,
          creditsBefore: null,
          creditsAfter: null,
          mediaId: null,
          downloadUrl: null,
          downloadedFilePath: null,
          alreadySubmitted: submissionObserved,
          error: message,
        },
        signal: abortController.signal,
        abortedByStop:
          this.deps.isPipelineStopping() ||
          (abortController.signal.aborted && abortController.signal.reason !== 'client_disconnected'),
        cooldownMs,
        effectiveCost,
        requireZeroCredits,
      });
    } finally {
      this.ledger.release(currentEmail, segmentId);
      const worker = this.deps.getWorker(clientId);
      if (worker && worker.activeSegmentId === segmentId) {
        worker.activeSegmentId = null;
        worker.activeProjectName = null;
        worker.activeSegmentLabel = null;
        worker.activeStage = null;
        worker.activeProgress = 0;
        this.deps.syncWorkerState(worker);
      }

      this.eventHub.broadcast(SSE_EVENTS.browserPoolUpdated, {
        browsers: this.deps.getBrowsers(),
      });
      this.eventHub.broadcast(SSE_EVENTS.pipelineStatus, this.deps.getPipelineStatus());

      await this.deps.maybeFinalizeProject(projectId);
      if (this.deps.isPipelineRunning() && !this.deps.isPipelineStopping()) {
        this.deps.triggerScheduleTick();
      }
    }
  }

  public async finalizeDownloadedSegmentClip(params: {
    projectId: string;
    segmentId: string;
    clientId?: string | null;
    browserLabel?: string | null;
    email: string;
    platform: PlatformId;
    executedModelId?: ModelId | null;
    downloadedFilePath: string;
    mediaId: string | null;
    downloadUrl: string | null;
    actualCreditsDelta?: number | null;
    appliedDurationSec?: number | null;
    pageUrl?: string | null;
    claimTokens?: ReadonlyArray<string>;
    logLabel?: string;
    finalizeAfter?: boolean;
    signal?: AbortSignal;
    /** Manual claims are always advisory and never start another generation. */
    skipSpeechRetry?: boolean;
  }): Promise<{ status: VideoSegment['status']; segment: VideoSegment | null }> {
    const {
      projectId,
      segmentId,
      clientId,
      browserLabel,
      platform,
      executedModelId,
      downloadedFilePath,
      mediaId,
      downloadUrl,
      actualCreditsDelta,
      appliedDurationSec,
      pageUrl,
      claimTokens,
      logLabel,
      finalizeAfter,
      skipSpeechRetry,
    } = params;
    const currentEmail = normalizeEmail(params.email);
    const project = this.projectService.getProject(projectId);
    const segment = project?.segments.find((s) => s.id === segmentId);
    if (!project || !segment) {
      return { status: 'failed', segment: null };
    }

    const settings = this.projectService.getSettings();
    await this.projectService.updateSegmentState(projectId, segmentId, (seg) => ({
      ...seg,
      status: 'qc_checking',
      progress: 0,
      ...(actualCreditsDelta !== undefined ? { actualCreditsDelta } : {}),
      updatedAt: Date.now(),
    }));

    const projectOutputDir = this.resolveProjectOutputDir(project);
    const relocated = await relocateClip({
      sourcePath: downloadedFilePath,
      preservePrevious: !segment.qaFallback || !fs.existsSync(segment.qaFallback.videoPath),
      projectOutputDir,
      segmentIndex: segment.segmentIndex,
      segmentId: segment.id,
    });

    const resolvedBins = await this.componentManager.resolvePaths();
    const silenceOptions = {
      thresholdDb: settings.silenceTrim.thresholdDb,
      headPadMs: settings.silenceTrim.headPadMs,
      tailPadMs: settings.silenceTrim.tailPadMs,
      minTrimSilenceMs: settings.silenceTrim.minTrimSilenceMs,
    };

    let edgeMetrics: ExtractedEdgeSilenceMetrics | null = null;
    try {
      edgeMetrics = await extractEdgeSilenceMetrics(relocated.targetPath, {
        signal: AbortSignal.timeout(30_000),
        ffmpegPath: resolvedBins.ffmpegPath ?? undefined,
        ffprobePath: resolvedBins.ffprobePath ?? undefined,
        silenceOptions,
      });
    } catch {
      edgeMetrics = null;
    }

    const probe =
      edgeMetrics?.probe ??
      (await probeVideoClip(
        relocated.targetPath,
        resolvedBins.ffprobePath ?? undefined,
        { ffmpegPath: resolvedBins.ffmpegPath ?? undefined, signal: AbortSignal.timeout(15_000) },
      ));
    const executedModelSpec = findModelSpec(
      executedModelId ?? project.modelId,
      settings.modelSpecs,
    );
    const supportedTargetDurationSec = resolveSupportedDuration(
      segment.targetDurationSec,
      executedModelSpec,
    );
    const expectedQcDurationSec =
      typeof appliedDurationSec === 'number' &&
      Number.isFinite(appliedDurationSec) &&
      appliedDurationSec >= segment.targetDurationSec &&
      appliedDurationSec <= supportedTargetDurationSec
        ? appliedDurationSec
        : supportedTargetDurationSec;
    const qc = inspectClipQuality(probe, expectedQcDurationSec);

    const clipSha256 = await this.getOrComputeClipSha256(relocated.targetPath);
    const curRealMediaId = normalizeRealMediaId(mediaId);
    const curUrlKey = downloadUrl ? normalizeFlowMediaUrlKey(downloadUrl) : null;

    const autoTrimEnabled =
      segment.autoTrimSilence !== undefined
        ? segment.autoTrimSilence
        : project.autoTrimSilence !== undefined
          ? project.autoTrimSilence
          : settings.silenceTrim.enabledOnConcat;
    let detectedTrimStartMs: number | null | undefined;
    let detectedTrimEndMs: number | null | undefined;
    if (qc.status === 'ok' && autoTrimEnabled && edgeMetrics?.silence) {
      detectedTrimStartMs = edgeMetrics.trimStartMs;
      detectedTrimEndMs = edgeMetrics.trimEndMs;
    }

    const findDuplicateError = async (): Promise<string | null> => {
      const latestForDupCheck = this.projectService.getProject(projectId) ?? project;
      let projectMap = this.projectClipFingerprints.get(projectId);
      if (!projectMap) {
        projectMap = new Map<string, ClaimedClipFingerprint>();
        this.projectClipFingerprints.set(projectId, projectMap);
      }

      const segmentById = new Map(latestForDupCheck.segments.map((s) => [s.id, s]));
      for (const cachedSegId of Array.from(projectMap.keys())) {
        const liveSeg = segmentById.get(cachedSegId);
        if (!liveSeg || liveSeg.status === 'pending' || liveSeg.status === 'failed') {
          projectMap.delete(cachedSegId);
        }
      }

      for (const [otherSegId, fp] of projectMap.entries()) {
        if (otherSegId === segmentId) continue;
        if (curRealMediaId && fp.mediaId && fp.mediaId === curRealMediaId) {
          return `检测到与片段 #${fp.segmentIndex + 1} 重复的生成视频（mediaId 相同: ${curRealMediaId}），可能抓取到串台或历史素材，请核查或重跑`;
        }
        if (curUrlKey && fp.urlKey && fp.urlKey === curUrlKey) {
          return `检测到与片段 #${fp.segmentIndex + 1} 重复的生成视频（下载源相同: ${curUrlKey}），可能抓取到串台或历史素材，请核查或重跑`;
        }
        if (fp.sha256 === clipSha256) {
          return `检测到与片段 #${fp.segmentIndex + 1} 重复的生成视频（文件 SHA-256 相同），可能抓取到串台或历史素材，请核查或重跑`;
        }
      }

      for (const original of latestForDupCheck.segments) {
        const sibling = original.qaFallback
          ? { ...original, ...original.qaFallback, status: 'ready' as const } : original;
        if (sibling.id === segmentId) continue;
        if (sibling.status === 'pending' || sibling.status === 'failed' || isSegmentActiveStatus(sibling.status)) {
          continue;
        }
        const sibRealMediaId = normalizeRealMediaId(sibling.mediaId);
        if (curRealMediaId && sibRealMediaId && sibRealMediaId === curRealMediaId) {
          return `检测到与片段 #${sibling.segmentIndex + 1} 重复的生成视频（mediaId 相同: ${curRealMediaId}），可能抓取到串台或历史素材，请核查或重跑`;
        }
        if (curUrlKey && sibling.sourceUrlKey && sibling.sourceUrlKey === curUrlKey) {
          return `检测到与片段 #${sibling.segmentIndex + 1} 重复的生成视频（下载源相同: ${curUrlKey}），可能抓取到串台或历史素材，请核查或重跑`;
        }
        if (sibling.videoPath && fs.existsSync(sibling.videoPath)) {
          try {
            const sibSha256 = await this.getOrComputeClipSha256(sibling.videoPath);
            if (sibSha256 === clipSha256) {
              return `检测到与片段 #${sibling.segmentIndex + 1} 重复的生成视频（文件 SHA-256 相同），可能抓取到串台或历史素材，请核查或重跑`;
            }
          } catch {
            // Ignore unreadable sibling clip during hash check.
          }
        }
      }

      if (
        platform === 'flow' &&
        currentEmail &&
        (clipSha256 || curRealMediaId || curUrlKey)
      ) {
        const allProjects = this.projectService.listProjects();
        for (const otherProj of allProjects) {
          if (otherProj.id === projectId) continue;
          const otherMap = this.projectClipFingerprints.get(otherProj.id);
          for (const original of otherProj.segments) {
            const otherSeg = original.qaFallback
              ? { ...original, ...original.qaFallback, status: 'ready' as const } : original;
            if (otherSeg.status === 'pending' || otherSeg.status === 'failed' || isSegmentActiveStatus(otherSeg.status)) {
              continue;
            }
            const sameAccount = normalizeEmail(otherSeg.assignedEmail ?? '') === currentEmail;
            if (!sameAccount) continue;
            const otherFp = otherMap?.get(otherSeg.id);
            const otherRealMediaId = normalizeRealMediaId(otherSeg.mediaId) ?? otherFp?.mediaId ?? null;
            const otherUrlKey = otherSeg.sourceUrlKey ?? otherFp?.urlKey ?? null;
            const mediaCollision = Boolean(
              curRealMediaId && otherRealMediaId && otherRealMediaId === curRealMediaId,
            );
            const urlCollision = Boolean(
              curUrlKey && otherUrlKey && otherUrlKey === curUrlKey,
            );
            if (mediaCollision || urlCollision) {
              const reason = mediaCollision
                ? `mediaId 相同: ${curRealMediaId}`
                : `下载源相同: ${curUrlKey}`;
              return `检测到与项目「${otherProj.name}」片段 #${otherSeg.segmentIndex + 1} 重复的同账号视频（${reason}），可能抓取到历史素材，请核查或重跑`;
            }
            const hasDistinctMediaIds = Boolean(
              curRealMediaId && otherRealMediaId && curRealMediaId !== otherRealMediaId,
            );
            const hasDistinctUrlKeys = Boolean(
              curUrlKey && otherUrlKey && curUrlKey !== otherUrlKey,
            );
            const hasMutuallyExclusiveIdentity =
              (hasDistinctMediaIds && hasDistinctUrlKeys) ||
              (hasDistinctMediaIds && !curUrlKey && !otherUrlKey);
            if (!hasMutuallyExclusiveIdentity && otherSeg.videoPath && fs.existsSync(otherSeg.videoPath)) {
              try {
                const otherSha = otherFp?.sha256 ?? (await this.getOrComputeClipSha256(otherSeg.videoPath));
                if (otherSha === clipSha256) {
                  return `检测到与项目「${otherProj.name}」片段 #${otherSeg.segmentIndex + 1} 重复的同账号视频（文件 SHA-256 相同），可能抓取到历史素材，请核查或重跑`;
                }
              } catch {
                // Ignore unreadable clip from other project.
              }
            }
          }
        }
      }

      return null;
    };

    const runLockedDupCheck = (): Promise<string | null> =>
      platform === 'flow' && currentEmail
        ? this.withProjectClipLock(`acct:${currentEmail}`, () =>
            this.withProjectClipLock(projectId, findDuplicateError),
          )
        : this.withProjectClipLock(projectId, findDuplicateError);

    const preDupError = await runLockedDupCheck();

    const reviewText = speechReviewText(segment.segmentText);
    let speechQaReport: SegmentSpeechQaReport | null = null;
    if (
      !preDupError &&
      qc.status === 'ok' &&
      settings.speechQa?.enabled !== false &&
      /[\p{L}\p{N}]/u.test(reviewText)
    ) {
      let signals: {
        hasVad: boolean;
        vadSpeechMs: number | null;
        lastVadSpeechEndMs: number | null;
        vadIslands: ReadonlyArray<{ startMs: number; endMs: number }>;
        alignmentConfidence: number | null;
        unalignedTrailingRatio: number | null;
      } = {
        hasVad: false,
        vadSpeechMs: null,
        lastVadSpeechEndMs: null,
        vadIslands: [],
        alignmentConfidence: null,
        unalignedTrailingRatio: null,
      };
      const timeout = AbortSignal.timeout(30_000);
      const inspectionSignal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout;
      try {
        signals = await this.subtitleStudioService.inspectSpeechSignals(
          relocated.targetPath,
          reviewText,
          project.languageId,
          {
            signal: inspectionSignal,
            autoUseMmsVerify: settings.speechQa.autoUseMmsVerify,
            clipDurationMs: edgeMetrics?.clipDurationMs ?? probe.durationMs,
            targetDurationSec: segment.targetDurationSec,
          },
        );
      } catch {
        // Degrade gracefully to FFmpeg envelope signals.
      }

      if (
        qc.status === 'ok' &&
        autoTrimEnabled &&
        detectedTrimStartMs != null &&
        detectedTrimEndMs != null &&
        signals.hasVad &&
        signals.vadIslands.length > 0
      ) {
        const refined = refineEdgeTrimWithVad({
          clipDurationMs: edgeMetrics?.clipDurationMs ?? probe.durationMs,
          rmsTrimStartMs: detectedTrimStartMs,
          rmsTrimEndMs: detectedTrimEndMs,
          vadIslands: signals.vadIslands,
          headPadMs: silenceOptions.headPadMs,
          tailPadMs: silenceOptions.tailPadMs,
          minTrimSilenceMs: silenceOptions.minTrimSilenceMs,
        });
        detectedTrimStartMs = refined.trimStartMs;
        detectedTrimEndMs = refined.trimEndMs;
      }

      speechQaReport = evaluateSpeechCompletenessFromMetrics(
        {
          scriptText: reviewText,
          languageId: project.languageId,
          targetDurationSec: segment.targetDurationSec,
          appliedDurationSec: appliedDurationSec ?? null,
          clipDurationMs: edgeMetrics?.clipDurationMs ?? probe.durationMs,
          speechOnsetMs: edgeMetrics?.speechOnsetMs ?? null,
          speechOffsetMs: edgeMetrics?.speechOffsetMs ?? null,
          trailingSilenceMs:
            edgeMetrics?.trailingSilenceMs ?? Math.max(0, Math.round(probe.durationMs)),
          vadSpeechMs: signals.vadSpeechMs,
          lastVadSpeechEndMs: signals.lastVadSpeechEndMs,
          hasVad: signals.hasVad,
          alignmentConfidence: signals.alignmentConfidence,
          unalignedTrailingRatio: signals.unalignedTrailingRatio,
        },
        settings.speechQa,
      );
      if (inspectionSignal.aborted || (!edgeMetrics && (!signals.hasVad || signals.vadSpeechMs == null))) {
        speechQaReport = {
          ...speechQaReport, passed: true, status: 'warn', severity: 'warn',
          reasonCodes: ['analysis_unavailable'], summary: '语音分析不可用，建议复听',
        };
      }
    }

    const collectClaimTokens = (): string[] => {
      const tokenSet = new Set<string>();
      if (curRealMediaId) tokenSet.add(curRealMediaId);
      if (curUrlKey) tokenSet.add(curUrlKey);
      if (Array.isArray(claimTokens)) {
        for (const token of claimTokens) {
          if (typeof token === 'string' && token.trim() && token.trim() !== '__baseline_recorded__') {
            const value = token.trim();
            tokenSet.add(platform === 'vids' ? normalizeFlowMediaUrlKey(value) ?? value : value);
          }
        }
      }
      return Array.from(tokenSet);
    };

    const runPersist = async (): Promise<{
      status: VideoSegment['status'];
      segment: VideoSegment | null;
      rejectedForSpeechQaRetry: boolean;
    }> => {
      return this.withProjectClipLock(projectId, async () => {
        const duplicateError = preDupError ?? (await findDuplicateError());
        let projectMap = this.projectClipFingerprints.get(projectId);
        if (!projectMap) {
          projectMap = new Map<string, ClaimedClipFingerprint>();
          this.projectClipFingerprints.set(projectId, projectMap);
        }

        if (duplicateError || qc.status !== 'ok') {
          projectMap.delete(segmentId);
          const finalSegStatus: VideoSegment['status'] = 'needs_check';
          const finalSegError = duplicateError ?? `质检提示: ${qc.reasons.join(', ')}`;
          const savedUpdate = await this.projectService.updateSegmentState(
            projectId,
            segmentId,
            (seg) => ({
              ...seg,
              status: finalSegStatus,
              awaitingClaim: false,
              progress: 100,
              ...(clientId ? { assignedClientId: clientId } : {}),
              assignedEmail: currentEmail,
              ...(browserLabel !== undefined ? { assignedBrowserLabel: browserLabel } : {}),
              mediaId: mediaId ?? seg.mediaId,
              sourceUrlKey: curUrlKey,
              videoPath: relocated.targetPath,
              actualDurationMs: probe.durationMs,
              ...(actualCreditsDelta !== undefined ? { actualCreditsDelta } : {}),
              error: finalSegError,
              updatedAt: Date.now(),
            }),
            { broadcastProject: true },
          );
          return {
            status: savedUpdate?.segment.status ?? finalSegStatus,
            segment: savedUpdate?.segment ?? null,
            rejectedForSpeechQaRetry: false,
          };
        }

        if (speechQaReport && !speechQaReport.passed &&
            (segment.qaRetryCount ?? 0) === 0 && (settings.speechQa?.maxQaRetries ?? 1) > 0 &&
            !skipSpeechRetry && !params.signal?.aborted && !this.deps.isPipelineStopping() && !this.deps.isShutdown()) {
          const projModelSpec = findModelSpec(project.modelId, settings.modelSpecs);
          const needsDurationComp =
            probe.durationMs < segment.targetDurationSec * 1000 - 500 ||
            speechQaReport.reasonCodes.includes('low_speech_coverage') ||
            speechQaReport.reasonCodes.includes('duration_shortfall_cutoff') ||
            speechQaReport.reasonCodes.includes('speech_cutoff_at_eof');
          const compensatedDuration = needsDurationComp
            ? resolveNextQaRetryDurationSec(
                Math.round(probe.durationMs / 1000),
                segment.targetDurationSec,
                projModelSpec,
              )
            : null;
          const nextTargetDurationSec = compensatedDuration ?? segment.targetDurationSec;
          const nextEstimatedCredits =
            projModelSpec.quotaType === 'credits' && !projModelSpec.isUnlimited
              ? estimateGenerationCredits({
                  modelId: project.modelId,
                  resolution: project.resolution,
                  durationSec: nextTargetDurationSec,
                  outputsPerPrompt: project.outputsPerPrompt,
                  customSpecs: settings.modelSpecs,
                })
              : 0;

          const historyDir = path.join(path.dirname(relocated.targetPath), 'history');
          const backupPath = path.join(historyDir, path.basename(relocated.targetPath, '.mp4') + '.' + crypto.randomUUID() + '.qa.mp4');
          const backedUp = await fs.promises.mkdir(historyDir, { recursive: true })
            .then(() => fs.promises.copyFile(relocated.targetPath, backupPath, fs.constants.COPYFILE_EXCL))
            .then(() => true, () => false);
          if (backedUp && !params.signal?.aborted && !this.deps.isPipelineStopping()) {
            projectMap.delete(segmentId);
            const retryDiagnostic = '疑似漏读，已保留原片，安排一次补跑';
            const savedUpdate = await this.projectService.updateSegmentState(
              projectId,
              segmentId,
              (seg) => ({
                ...seg,
                status: 'pending',
                progress: 0,
                assignedClientId: null,
                assignedEmail: null,
                assignedPlatform: null,
                assignedBrowserLabel: null,
                mediaId: null,
                sourceUrlKey: null,
                videoPath: null,
                actualDurationMs: null,
                trimStartMs: null,
                trimEndMs: null,
                detectedTrimStartMs: null,
                detectedTrimEndMs: null,
                effectiveTrimStartMs: null,
                effectiveTrimEndMs: null,
                ...(actualCreditsDelta !== undefined ? { actualCreditsDelta } : {}),
                targetDurationSec: nextTargetDurationSec,
                estimatedCredits: nextEstimatedCredits,
                awaitingClaim: false,
                qaRetryCount: 1,
                qaFallback: {
                  videoPath: backupPath,
                  actualDurationMs: probe.durationMs,
                  targetDurationSec: seg.targetDurationSec,
                  estimatedCredits: seg.estimatedCredits,
                  assignedClientId: clientId ?? seg.assignedClientId,
                  assignedEmail: currentEmail,
                  assignedPlatform: platform,
                  assignedBrowserLabel: browserLabel ?? seg.assignedBrowserLabel,
                  mediaId: mediaId ?? seg.mediaId,
                  sourceUrlKey: curUrlKey,
                  detectedTrimStartMs, detectedTrimEndMs,
                  trimStartMs: seg.trimStartMs ?? (seg.autoTrimSilence !== false ? detectedTrimStartMs : null),
                  trimEndMs: seg.trimEndMs ?? (seg.autoTrimSilence !== false ? detectedTrimEndMs : null),
                },
                speechQaStatus: 'retrying',
                speechQaReport,
                failoverNote: retryDiagnostic,
                error: null,
                updatedAt: Date.now(),
              }),
              { broadcastProject: true },
            );
            return {
              status: 'pending',
              segment: savedUpdate?.segment ?? null,
              rejectedForSpeechQaRetry: true,
            };
          }

        }

        // Speech notices never block a technically valid, distinct video.
        projectMap.set(segmentId, {
          segmentIndex: segment.segmentIndex,
          mediaId: curRealMediaId,
          urlKey: curUrlKey,
          sha256: clipSha256,
        });

        const savedUpdate = await this.projectService.updateSegmentState(
          projectId,
          segmentId,
          (seg) => {
            const canPopulateAutoTrim =
              detectedTrimStartMs !== undefined &&
              detectedTrimEndMs !== undefined &&
              seg.autoTrimSilence !== false &&
              seg.trimStartMs == null &&
              seg.trimEndMs == null;

            const isCrossBrowserFailoverAudit =
              typeof seg.failoverNote === 'string' &&
              TAKEOVER_AUDIT_RE.test(seg.failoverNote);
            const shouldClearTransientNote =
              typeof seg.failoverNote === 'string' && !isCrossBrowserFailoverAudit;

            return {
              ...seg,
              status: 'ready',
              progress: 100,
              ...(clientId ? { assignedClientId: clientId } : {}),
              assignedEmail: currentEmail,
              ...(browserLabel !== undefined ? { assignedBrowserLabel: browserLabel } : {}),
              mediaId: mediaId ?? seg.mediaId,
              sourceUrlKey: curUrlKey,
              videoPath: relocated.targetPath,
              actualDurationMs: probe.durationMs,
              ...(actualCreditsDelta !== undefined ? { actualCreditsDelta } : {}),
              ...(detectedTrimStartMs !== undefined ? { detectedTrimStartMs } : {}),
              ...(detectedTrimEndMs !== undefined ? { detectedTrimEndMs } : {}),
              ...(canPopulateAutoTrim
                ? {
                    trimStartMs: detectedTrimStartMs,
                    trimEndMs: detectedTrimEndMs,
                  }
                : {}),
              awaitingClaim: false,
              qaFallback: null,
              speechQaStatus: speechQaReport
                ? !speechQaReport.passed ? 'failed' : speechQaReport.status === 'warn' ? 'warn' : 'passed'
                : 'pending',
              speechQaReport,
              ...(shouldClearTransientNote ? { failoverNote: null } : {}),
              error: null,
              updatedAt: Date.now(),
            };
          },
          { broadcastProject: true },
        );
        return {
          status: 'ready',
          segment: savedUpdate?.segment ?? null,
          rejectedForSpeechQaRetry: false,
        };
      });
    };

    const dupResult =
      platform === 'flow' && currentEmail
        ? await this.withProjectClipLock(`acct:${currentEmail}`, runPersist)
        : await runPersist();
    const finalSegStatus = dupResult.status;
    const updatedSeg = dupResult.segment;

    const telemetryPageKey =
      this.submissionTelemetryBySegment.get(segmentId)?.pageKey ??
      this.submittedOrphanBySegment.get(segmentId)?.pageKey ??
      '';
    const rawPageKey = normalizeFlowPageKey(pageUrl ?? '');
    const resolvedClaimPageKey =
      rawPageKey && rawPageKey !== 'flow_root'
        ? rawPageKey
        : telemetryPageKey || rawPageKey;

    if (dupResult.rejectedForSpeechQaRetry) {
      this.clearSegmentClipFingerprint(projectId, segmentId);
      this.submittedOrphanBySegment.delete(segmentId);
      this.submissionTelemetryBySegment.delete(segmentId);

      if ((platform === 'flow' || platform === 'vids') && currentEmail) {
        const rejectedTokens = collectClaimTokens();
        if (rejectedTokens.length > 0) {
          const claimPageKey = resolvedClaimPageKey;
          const nowTs = Date.now();
          const records = rejectedTokens.map((mediaToken) => ({
            email: currentEmail,
            pageKey: claimPageKey,
            mediaToken,
            segmentId,
            projectId,
            kind: 'rejected' as const,
            createdAt: nowTs,
          }));
          await this.persistence.upsertMediaClaims?.(records).catch(() => undefined);
        }
      }

      if (this.deps.isBatchActive()) {
        this.deps.refreshBatchOnQaReject();
      }
    }

    if (finalSegStatus === 'ready') {
      this.tabReloadSelfHealCounts.delete(segmentId);
      this.submittedOrphanBySegment.delete(segmentId);
      this.submissionTelemetryBySegment.delete(segmentId);
      this.vidsBaselineBySegment.delete(segmentId);
      const startAsset = segment.startAssetId
        ? project.assets.find((a) => a.id === segment.startAssetId)
        : undefined;
      this.deps.promoteCanaryForSegment(projectId, segmentId, startAsset?.sha256 ?? null);

      if (updatedSeg?.videoPath === relocated.targetPath && currentEmail) {
        const claimedTokens = collectClaimTokens();
        if (claimedTokens.length > 0) {
          const claimPageKey = resolvedClaimPageKey;
          const nowTs = Date.now();
          const records = claimedTokens.map((mediaToken) => ({
            email: currentEmail,
            pageKey: claimPageKey,
            mediaToken,
            segmentId,
            projectId,
            kind: 'claimed' as const,
            createdAt: nowTs,
          }));
          await this.persistence.upsertMediaClaims?.(records).catch(() => undefined);
        }
      }
    }

    const speechNotice = dupResult.rejectedForSpeechQaRetry ||
      updatedSeg?.speechQaStatus === 'warn' || updatedSeg?.speechQaStatus === 'failed';
    await this.persistence
      .appendLog(
        speechNotice || finalSegStatus === 'needs_check' ? 'warn' : 'info',
        'pipeline',
        speechNotice
          ? `片段 #${segment.segmentIndex + 1} ${dupResult.rejectedForSpeechQaRetry ? '疑似漏读，安排一次补跑' : '语音提示，保留成片'} (${project.name})：${updatedSeg?.speechQaReport?.summary ?? ''}`
          : finalSegStatus === 'needs_check'
            ? `片段 #${segment.segmentIndex + 1} 待检查 (${project.name})：${updatedSeg?.error ?? '质检未通过'}`
            : `片段 #${segment.segmentIndex + 1} ${logLabel ?? '生成完成'} (${project.name})`,
        {
          projectId,
          segmentId,
          email: currentEmail,
          platform,
          durationMs: probe.durationMs,
          actualCreditsDelta: actualCreditsDelta ?? null,
          speechQaStatus: updatedSeg?.speechQaStatus ?? null,
        },
      )
      .catch(() => undefined);

    if (finalizeAfter !== false) {
      await this.deps.maybeFinalizeProject(projectId);
    }

    return { status: finalSegStatus, segment: updatedSeg };
  }

  public clearPendingAutoClaimTimer(clientId: string): void {
    const existing = this.pendingAutoClaimTimers.get(clientId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.pendingAutoClaimTimers.delete(clientId);
    }
  }

  public clearAllAutoClaimTimers(): void {
    for (const timer of this.pendingAutoClaimTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingAutoClaimTimers.clear();
  }

  public async maybeAutoClaimForReconnectedClient(
    clientId: string,
    attempt = 0,
    retryDelayMs = 10_000,
  ): Promise<void> {
    this.clearPendingAutoClaimTimer(clientId);
    if (this.deps.isShutdown() || this.autoClaimingClients.has(clientId)) return;
    const worker = this.deps.getWorker(clientId);
    if (!worker || !worker.online || !worker.supportsTabWorkers) return;
    const services = this.serviceRegistry.getServicesForClient(clientId);
    const flowReady = services.flow.status === 'ready' && services.flow.tabId !== null;
    const vidsReady = services.vids.status === 'ready' && services.vids.tabId !== null;
    if (!flowReady && !vidsReady) return;
    const flowEmail = normalizeEmail(services.flow.email ?? worker.email ?? '');
    const vidsEmail = normalizeEmail(services.vids.email ?? worker.email ?? '');

    const candidateProjectIds: string[] = [];
    for (const proj of this.projectService.listProjects()) {
      const hasRecoverable = proj.segments.some((s) => {
        if ((s.status !== 'needs_check' && s.status !== 'failed') || Boolean(s.videoPath)) return false;
        const segEmail = normalizeEmail(s.assignedEmail ?? '');
        if (proj.platform === 'flow' && flowReady && flowEmail && segEmail === flowEmail) {
          return true;
        }
        if (proj.platform === 'vids') {
          if (s.assignedPlatform === 'flow' && flowReady && flowEmail && segEmail === flowEmail) {
            return true;
          }
          if (vidsReady && vidsEmail && segEmail === vidsEmail) {
            return true;
          }
        }
        return false;
      });
      if (hasRecoverable) {
        candidateProjectIds.push(proj.id);
      }
    }
    if (candidateProjectIds.length === 0) return;

    this.autoClaimingClients.add(clientId);
    let totalInProgress = 0;
    try {
      for (const pid of candidateProjectIds) {
        if (this.deps.isShutdown()) break;
        const res = await this.claimBrowserClipsForProject(pid, {
          clientIds: [clientId],
          silent: true,
        }).catch(() => undefined);
        totalInProgress += res?.inProgressCount ?? 0;
      }
    } finally {
      this.autoClaimingClients.delete(clientId);
    }

    if (
      totalInProgress > 0 &&
      attempt < 15 &&
      !this.deps.isShutdown() &&
      this.wsGateway.isClientConnected(clientId)
    ) {
      const delayMs = Math.max(20, retryDelayMs);
      const timer = setTimeout(() => {
        this.pendingAutoClaimTimers.delete(clientId);
        void this.maybeAutoClaimForReconnectedClient(clientId, attempt + 1, retryDelayMs);
      }, delayMs);
      timer.unref?.();
      this.pendingAutoClaimTimers.set(clientId, timer);
    }
  }

  public async claimBrowserClipsForProject(
    projectId: string,
    options: { clientIds?: string[]; segmentIds?: string[]; silent?: boolean } = {},
  ): Promise<ClaimBrowserClipsResponse> {
    const project = this.projectService.getProject(projectId);
    if (!project) {
      throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
    }

    const segmentIdFilter =
      Array.isArray(options.segmentIds) && options.segmentIds.length > 0
        ? new Set(options.segmentIds)
        : null;

    const isClaimableStatus = (s: VideoSegment): boolean => {
      if (segmentIdFilter) {
        return (
          segmentIdFilter.has(s.id) &&
          s.status !== 'ready' &&
          s.status !== 'qc_checking'
        );
      }
      return (
        !this.deps.hasInFlightSegment(s.id) &&
        !s.videoPath &&
        ((s.status === 'pending' && !options.silent) || s.status === 'needs_check' || s.status === 'failed')
      );
    };

    const unfinishedTargets: ClaimableSegmentTarget[] = project.segments
      .filter((s) => isClaimableStatus(s) && (project.platform === 'flow' || s.assignedPlatform === 'flow'))
      .map((s) => ({
        projectId: project.id,
        segmentId: s.id,
        segmentIndex: s.segmentIndex,
        segmentText: s.segmentText,
        renderedPrompt: s.renderedPrompt,
        targetDurationSec: s.targetDurationSec,
        mediaId: s.mediaId,
        status: s.status,
      }));

    const unfinishedVidsTargets: ClaimableSegmentTarget[] = project.segments
      .filter(
        (s) =>
          isClaimableStatus(s) &&
          project.platform === 'vids' &&
          s.assignedPlatform !== 'flow',
      )
      .map((s) => ({
        projectId: project.id,
        segmentId: s.id,
        segmentIndex: s.segmentIndex,
        segmentText: s.segmentText,
        renderedPrompt: s.renderedPrompt,
        targetDurationSec: s.targetDurationSec,
        mediaId: s.mediaId,
        status: s.status,
      }));

    if (unfinishedTargets.length === 0 && unfinishedVidsTargets.length === 0) {
      return {
        project,
        scannedBrowsers: 0,
        claimedCount: 0,
        inProgressCount: 0,
        ambiguousCount: 0,
        skippedErrorCount: 0,
      };
    }

    const clientIdFilter =
      Array.isArray(options.clientIds) && options.clientIds.length > 0
        ? new Set(options.clientIds)
        : null;

    const candidateWorkers = this.deps.getAllWorkers().filter((w) => {
      if (clientIdFilter && !clientIdFilter.has(w.clientId)) return false;
      if (!w.online || w.visualState === 'offline') return false;
      if (!this.wsGateway.isClientConnected(w.clientId)) return false;
      if (!w.supportsTabWorkers) return false;
      const flowSvc = this.serviceRegistry.getServicesForClient(w.clientId).flow;
      return flowSvc.status === 'ready' && flowSvc.tabId !== null;
    });

    let scannedBrowsers = 0;
    let claimedCount = 0;
    let needsCheckClaimedCount = 0;
    let inProgressCount = 0;
    let ambiguousCount = 0;
    let skippedErrorCount = 0;
    const skipClaimRetry = options.silent !== true || !this.deps.isPipelineRunning();

    const remainingSegmentIds = new Set(unfinishedTargets.map((t) => t.segmentId));

    for (const worker of candidateWorkers) {
      if (remainingSegmentIds.size === 0) break;
      const flowSvc = this.serviceRegistry.getServicesForClient(worker.clientId).flow;
      const flowTabId = flowSvc.tabId;
      if (flowSvc.status !== 'ready' || flowTabId === null) continue;
      const inFlightBeforeScan = this.deps.getInFlightClientCount(worker.clientId);

      let scanRes: {
        url?: string;
        errorTileCount?: number;
        gateError?: boolean;
        tiles?: ClaimableFlowTile[];
      };
      try {
        scanRes = await this.tabWorkerCluster.call<{
          url?: string;
          errorTileCount?: number;
          gateError?: boolean;
          tiles?: ClaimableFlowTile[];
        }>({
          clientId: worker.clientId,
          tabId: flowTabId,
          workerKey: 'studio--flow',
          method: 'scanVideoTiles',
          params: { maxTiles: 36, scrollTop: inFlightBeforeScan === 0 },
          timeoutMs: 20_000,
        });
      } catch {
        continue;
      }

      if (scanRes?.gateError) {
        continue;
      }
      scannedBrowsers += 1;

      const tiles = Array.isArray(scanRes?.tiles) ? scanRes.tiles : [];
      const pageUrl = scanRes?.url || flowSvc.url || worker.pageUrl || '';
      if (/\/project\/[^/?#]+\/edit\b/.test(pageUrl)) continue;
      const pageKey = normalizeFlowPageKey(pageUrl);
      const email = normalizeEmail(flowSvc.email || worker.email || '');

      const excludedTokens = new Set<string>();
      let hasBaselineForPage = false;
      if (email && pageKey) {
        const claimRows =
          (await this.persistence.listMediaClaims?.(email, pageKey).catch(() => [])) ?? [];
        hasBaselineForPage = claimRows.some((r) => r.kind === 'baseline');
        for (const row of claimRows) {
          if (!row.mediaToken || row.mediaToken === '__baseline_recorded__') continue;
          excludedTokens.add(row.mediaToken);
          const normToken = normalizeFlowMediaUrlKey(row.mediaToken);
          if (normToken) excludedTokens.add(normToken);
        }
      }

      for (const proj of this.projectService.listProjects()) {
        for (const seg of proj.segments) {
          if (seg.status !== 'ready') continue;
          const sameAccount = Boolean(email && normalizeEmail(seg.assignedEmail ?? '') === email);
          const sameProject = proj.id === projectId;
          if (!sameAccount && !sameProject) continue;
          const realMid = normalizeRealMediaId(seg.mediaId);
          if (realMid) excludedTokens.add(realMid);
          if (seg.sourceUrlKey) {
            excludedTokens.add(seg.sourceUrlKey);
            const normUrlKey = normalizeFlowMediaUrlKey(seg.sourceUrlKey);
            if (normUrlKey) excludedTokens.add(normUrlKey);
          }
        }
      }

      const latestProj = this.projectService.getProject(projectId) ?? project;
      const liveSegMap = new Map(latestProj.segments.map((s) => [s.id, s]));
      const inFlightOnWorker = this.deps.getInFlightClientCount(worker.clientId);
      const sameTabTargetCount = remainingSegmentIds.size > 0
        ? Array.from(remainingSegmentIds).filter((sid) => {
            const tele = this.submissionTelemetryBySegment.get(sid);
            return tele?.assignedClientId === worker.clientId && tele?.assignedTabId === flowTabId;
          }).length
        : 0;
      const remainingTargets: ClaimableSegmentTarget[] = [];
      for (const target of unfinishedTargets) {
        if (!remainingSegmentIds.has(target.segmentId)) continue;
        const live = liveSegMap.get(target.segmentId);
        if (!live || live.status === 'ready' || live.status === 'qc_checking' || live.videoPath ||
            (this.deps.hasInFlightSegment(live.id) &&
              (!segmentIdFilter?.has(live.id) || live.assignedClientId !== worker.clientId))) {
          remainingSegmentIds.delete(target.segmentId);
          continue;
        }
        if (live.awaitingClaim && ((live.assignedEmail && normalizeEmail(live.assignedEmail) !== email) ||
            (live.assignedClientId && live.assignedClientId !== worker.clientId))) continue;
        const tele = this.submissionTelemetryBySegment.get(target.segmentId);
        if (tele && (tele.assignedClientId !== worker.clientId || tele.assignedTabId !== flowTabId ||
            (tele.pageKey && tele.pageKey !== 'flow_root' && tele.pageKey !== pageKey))) continue;
        const matchesThisTab =
          tele?.assignedClientId === worker.clientId && tele?.assignedTabId === flowTabId;
        remainingTargets.push({
          ...target,
          mediaId: live.mediaId,
          status: live.status,
          assignedClientId: tele?.assignedClientId ?? live.assignedClientId ?? null,
          assignedTabId: tele?.assignedTabId ?? null,
          submittedAt: tele?.submittedAt ?? null,
          tabInFlightCount: matchesThisTab
            ? inFlightOnWorker + Math.max(1, sameTabTargetCount) -
              (this.deps.hasInFlightSegment(live.id) ? 1 : 0)
            : inFlightOnWorker,
          assetSignature: tele?.assetSignature ?? null,
        });
      }
      // An account mismatch only excludes this browser. The owner may be last in the pool.
      if (remainingTargets.length === 0) continue;

      const scanObsAt = Date.now();
      const normalizedScanTiles: ClaimableFlowTile[] = tiles.map((t) => ({
        ...t,
        clientId: t.clientId ?? worker.clientId,
        tabId: t.tabId ?? flowTabId,
        observedAt: t.observedAt ?? scanObsAt,
        completedAt:
          t.completedAt !== undefined
            ? t.completedAt
            : !t.hasProgress &&
                !t.hasError &&
                !t.isErrorTile &&
                Boolean(t.videoSrc || t.imgSrc || t.asbToken || t.tileId || t.mediaId)
              ? scanObsAt
              : null,
      }));

      const submittedOrphanSegmentIds = new Set<string>();
      const hasMatchingInMemoryOrphan = Array.from(this.submittedOrphanBySegment.values()).some(
        (rec) => (!rec.email || rec.email === email) && (!rec.pageKey || rec.pageKey === pageKey),
      );
      if (hasBaselineForPage || hasMatchingInMemoryOrphan) {
        for (const target of remainingTargets) {
          const orphanRec = this.submittedOrphanBySegment.get(target.segmentId);
          const matchesMemoryOrphan = Boolean(
            orphanRec &&
              (!orphanRec.email || orphanRec.email === email) &&
              (!orphanRec.pageKey || orphanRec.pageKey === pageKey),
          );
          const matchesNeedsCheckOrphan =
            target.status === 'needs_check' &&
            normalizeEmail(liveSegMap.get(target.segmentId)?.assignedEmail ?? '') === email &&
            hasBaselineForPage;
          if (matchesMemoryOrphan || matchesNeedsCheckOrphan) {
            submittedOrphanSegmentIds.add(target.segmentId);
          }
        }
      }

      let plan = matchClaimableFlowTiles({
        tiles: normalizedScanTiles,
        segments: remainingTargets,
        excludedTokens,
        submittedOrphanSegmentIds,
        hasBaselineForPage,
      });

      // When Flow rewrote tile aria-labels into generic AI summaries (e.g. "Person speaking Burmese in studio")
      // or rotated /asb/ signed tokens, read back the exact original prompts via Flow's Reuse Prompt control
      // during explicit user claim while the browser is idle (0 in-flight tasks, 0 credits spent) to disambiguate deterministically.
      if (options.silent !== true && inFlightOnWorker === 0 && plan.matches.length < remainingTargets.length) {
        const matchedTileIndices = new Set(plan.matches.map((m) => m.tile.index));
        const probeIndices = normalizedScanTiles
          .filter((tile) => {
            if (tile.hasError || tile.isErrorTile || tile.hasProgress) return false;
            if (matchedTileIndices.has(tile.index)) return false;
            const toks = extractClaimTokensFromTile(tile);
            if (toks.some((tok) => excludedTokens.has(tok))) return false;
            return true;
          })
          .slice(0, 12)
          .map((tile) => tile.index);

        if (probeIndices.length > 0 && this.deps.getInFlightClientCount(worker.clientId) === 0) {
          const promptReadback = await this.tabWorkerCluster
            .call<{
              ok?: boolean;
              items?: Array<{
                index: number;
                asbToken?: string | null;
                originalPrompt?: string | null;
              }>;
            }>({
              clientId: worker.clientId,
              tabId: flowTabId,
              workerKey: 'studio--flow',
              method: 'readTileOriginalPrompts',
              params: { indices: probeIndices, waitMs: 1400 },
              timeoutMs: 25_000,
            })
            .catch(() => null);

          if (promptReadback?.ok && Array.isArray(promptReadback.items) && promptReadback.items.length > 0) {
            const promptByIndex = new Map<number, { asbToken?: string | null; originalPrompt: string }>();
            for (const item of promptReadback.items) {
              if (
                typeof item?.index === 'number' &&
                typeof item?.originalPrompt === 'string' &&
                item.originalPrompt.trim().length > 0
              ) {
                promptByIndex.set(item.index, {
                  asbToken: item.asbToken,
                  originalPrompt: item.originalPrompt.trim(),
                });
              }
            }
            if (promptByIndex.size > 0) {
              const enrichedTiles = normalizedScanTiles.map((tile) => {
                const hit = promptByIndex.get(tile.index);
                if (!hit) return tile;
                if (hit.asbToken && tile.asbToken && hit.asbToken !== tile.asbToken) return tile;
                return { ...tile, originalPrompt: hit.originalPrompt };
              });
              plan = matchClaimableFlowTiles({
                tiles: enrichedTiles,
                segments: remainingTargets,
                excludedTokens,
                submittedOrphanSegmentIds,
                hasBaselineForPage,
              });
            }
          }
        }
      }

      ambiguousCount += plan.ambiguous.length;
      skippedErrorCount +=
        plan.skippedErrorCount > 0 ? plan.skippedErrorCount : (scanRes?.errorTileCount ?? 0);

      const claimBrowserLabel = formatWorkerBrowserLabel(
        this.deps.getWorker(worker.clientId) ?? worker,
        email,
      );

      for (const match of plan.matches) {
        if (!remainingSegmentIds.has(match.segment.segmentId)) continue;

        if (match.inProgress) {
          const resolvedMid = normalizeRealMediaId(match.tile.mediaId ?? match.tile.tileId);
          await this.projectService.updateSegmentState(
            projectId,
            match.segment.segmentId,
            (seg) => ({
              ...seg,
              ...(resolvedMid && !seg.mediaId ? { mediaId: resolvedMid } : {}),
              ...(worker.clientId && !seg.assignedClientId ? { assignedClientId: worker.clientId } : {}),
              ...(email && !seg.assignedEmail ? { assignedEmail: email } : {}),
              ...(claimBrowserLabel && !seg.assignedBrowserLabel
                ? { assignedBrowserLabel: claimBrowserLabel }
                : {}),
              failoverNote: '检测到浏览器正在渲染该片段，已自动关联追踪，避免重复提交',
              updatedAt: Date.now(),
            }),
            { broadcastProject: true },
          );
          inProgressCount += 1;
          remainingSegmentIds.delete(match.segment.segmentId);
          continue;
        }

        let videoSrc = match.tile.videoSrc;
        let durationSec = match.tile.durationSec;
        let tileMediaId = match.tile.mediaId ?? match.tile.tileId;

        if (match.needsHoverVerify) {
          const hovered = await this.tabWorkerCluster
            .call<{
              videoSrc?: string | null;
              durationSec?: number | null;
              mediaId?: string | null;
              tileId?: string | null;
            }>({
              clientId: worker.clientId,
              tabId: flowTabId,
              workerKey: 'studio--flow',
              method: 'hoverTileAndRead',
              params: {
                tileId: match.tile.tileId,
                asbToken: match.tile.asbToken ?? null,
                index: match.tile.index,
                waitMs: 2000,
              },
              timeoutMs: 15_000,
            })
            .catch(() => null);
          if (hovered) {
            if (typeof hovered.videoSrc === 'string' && hovered.videoSrc.trim()) {
              videoSrc = hovered.videoSrc.trim();
            }
            if (typeof hovered.durationSec === 'number' && Number.isFinite(hovered.durationSec)) {
              durationSec = hovered.durationSec;
            }
            if (typeof hovered.mediaId === 'string' && hovered.mediaId.trim()) {
              tileMediaId = hovered.mediaId.trim();
            } else if (!tileMediaId && typeof hovered.tileId === 'string' && hovered.tileId.trim()) {
              tileMediaId = hovered.tileId.trim();
            }
          }
        }

        if (!videoSrc || !videoSrc.startsWith('https://')) {
          continue;
        }
        if (
          durationSec !== null &&
          Number.isFinite(durationSec) &&
          Math.abs(durationSec - match.segment.targetDurationSec) > 1.8
        ) {
          continue;
        }

        try {
          const seq = String(match.segment.segmentIndex + 1).padStart(3, '0');
          const resolvedMediaId = normalizeRealMediaId(tileMediaId) ?? tileMediaId ?? match.tile.asbToken ?? undefined;
          const dl = await new CdpSessionRelay(
            this.wsGateway,
            worker.clientId,
            flowTabId,
          ).startDownloadAndWait({
            url: videoSrc,
            filename: `flow-vids-studio/${project.id}/seg_${seq}_${match.segment.segmentId}.mp4`,
            mediaId: resolvedMediaId,
            retryTransient: true,
          });

          const extraTokens = extractClaimTokensFromTile({
            tileId: match.tile.tileId,
            mediaId: tileMediaId,
            asbToken: match.tile.asbToken,
            imgSrc: match.tile.imgSrc,
            videoSrc,
          });
          const finalized = await this.finalizeDownloadedSegmentClip({
            projectId,
            segmentId: match.segment.segmentId,
            clientId: worker.clientId,
            browserLabel: claimBrowserLabel,
            email,
            platform: 'flow',
            downloadedFilePath: dl.filePath,
            mediaId: resolvedMediaId ?? null,
            downloadUrl: videoSrc,
            pageUrl,
            claimTokens: [...match.claimTokens, ...extraTokens],
            logLabel: '自动认领完成',
            finalizeAfter: false,
            skipSpeechRetry: skipClaimRetry || !segmentIdFilter,
          });
          if (finalized.status === 'pending') remainingSegmentIds.delete(match.segment.segmentId);
          if (finalized.status === 'ready') {
            claimedCount += 1;
            remainingSegmentIds.delete(match.segment.segmentId);
          } else if (finalized.status === 'needs_check' && Boolean(finalized.segment?.videoPath)) {
            claimedCount += 1;
            needsCheckClaimedCount += 1;
            remainingSegmentIds.delete(match.segment.segmentId);
          }
        } catch {
          // Leave segment untouched so manual retry or subsequent claim can recover safely.
        }
      }
    }

    if (unfinishedVidsTargets.length > 0) {
      const vidsRes = await this.claimVidsClipsForProject({
        project,
        targets: unfinishedVidsTargets,
        clientIdFilter,
        allowInFlightTarget: segmentIdFilter !== null,
      });
      scannedBrowsers += vidsRes.scannedBrowsers;
      claimedCount += vidsRes.claimedCount;
      inProgressCount += vidsRes.inProgressCount;
      ambiguousCount += vidsRes.ambiguousCount;
      skippedErrorCount += vidsRes.skippedErrorCount;
    }

    if (claimedCount > 0) {
      await this.deps.maybeFinalizeProject(projectId);
    }

    const latestProject = this.projectService.getProject(projectId) ?? project;
    return {
      project: latestProject,
      scannedBrowsers,
      claimedCount,
      needsCheckClaimedCount,
      inProgressCount,
      ambiguousCount,
      skippedErrorCount,
    };
  }

  private async claimVidsClipsForProject(params: {
    project: VideoProject;
    targets: ReadonlyArray<ClaimableSegmentTarget>;
    clientIdFilter: Set<string> | null;
    allowInFlightTarget: boolean;
  }): Promise<{
    scannedBrowsers: number;
    claimedCount: number;
    inProgressCount: number;
    ambiguousCount: number;
    skippedErrorCount: number;
  }> {
    const { project, targets, clientIdFilter, allowInFlightTarget } = params;
    const candidateWorkers = this.deps.getAllWorkers().filter((w) => {
      if (clientIdFilter && !clientIdFilter.has(w.clientId)) return false;
      if (!w.online || w.visualState === 'offline') return false;
      if (!this.wsGateway.isClientConnected(w.clientId)) return false;
      if (!w.supportsTabWorkers) return false;
      const vidsSvc = this.serviceRegistry.getServicesForClient(w.clientId).vids;
      return vidsSvc.status === 'ready' && vidsSvc.tabId !== null;
    });

    let scannedBrowsers = 0;
    let claimedCount = 0;
    let inProgressCount = 0;
    let ambiguousCount = 0;
    let skippedErrorCount = 0;

    const remainingIds = new Set(targets.map((t) => t.segmentId));

    for (const worker of candidateWorkers) {
      if (remainingIds.size === 0) break;
      const vidsSvc = this.serviceRegistry.getServicesForClient(worker.clientId).vids;
      const vidsTabId = vidsSvc.tabId;
      if (vidsSvc.status !== 'ready' || vidsTabId === null) continue;

      const email = normalizeEmail(vidsSvc.email || worker.email || '');
      const pageUrl = vidsSvc.url || worker.pageUrl || '';
      const pageKey = normalizeFlowPageKey(pageUrl);
      const claimBrowserLabel = formatWorkerBrowserLabel(
        this.deps.getWorker(worker.clientId) ?? worker,
        email,
      );

      const excludedTokens = new Set<string>();
      let hasBaselineForPage = false;
      if (email && pageKey) {
        const claimRows =
          (await this.persistence.listMediaClaims?.(email, pageKey).catch(() => [])) ?? [];
        hasBaselineForPage = claimRows.some((r) => r.kind === 'baseline');
        for (const row of claimRows) {
          if (!row.mediaToken || row.mediaToken === '__baseline_recorded__') continue;
          excludedTokens.add(row.mediaToken);
          const normToken = normalizeFlowMediaUrlKey(row.mediaToken);
          if (normToken) excludedTokens.add(normToken);
        }
      }
      for (const proj of this.projectService.listProjects()) {
        for (const seg of proj.segments) {
          if (seg.status !== 'ready') continue;
          const sameAccount = Boolean(email && normalizeEmail(seg.assignedEmail ?? '') === email);
          if (!sameAccount && proj.id !== project.id) continue;
          const realMid = normalizeRealMediaId(seg.mediaId);
          if (realMid) excludedTokens.add(realMid);
          if (seg.sourceUrlKey) {
            excludedTokens.add(seg.sourceUrlKey);
            const normUrlKey = normalizeFlowMediaUrlKey(seg.sourceUrlKey);
            if (normUrlKey) excludedTokens.add(normUrlKey);
          }
        }
      }

      const latestProj = this.projectService.getProject(project.id) ?? project;
      const liveSegMap = new Map(latestProj.segments.map((s) => [s.id, s]));
      const activeTargets: ClaimableSegmentTarget[] = [];
      for (const t of targets) {
        if (!remainingIds.has(t.segmentId)) continue;
        const live = liveSegMap.get(t.segmentId);
        if (!live || live.status === 'ready' || live.videoPath || live.status === 'qc_checking' ||
            (!allowInFlightTarget && this.deps.hasInFlightSegment(live.id))) {
          remainingIds.delete(t.segmentId);
          continue;
        }
        if (live.awaitingClaim && ((live.assignedEmail && normalizeEmail(live.assignedEmail) !== email) ||
            (live.assignedClientId && live.assignedClientId !== worker.clientId))) continue;
        const submission = this.submissionTelemetryBySegment.get(t.segmentId);
        if (submission && (submission.assignedClientId !== worker.clientId ||
            submission.assignedTabId !== vidsTabId)) continue;
        activeTargets.push({ ...t, mediaId: live.mediaId, status: live.status });
      }
      if (activeTargets.length === 0) continue;

      type VidsScannedCard = {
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
      const scanCardsRes = await this.tabWorkerCluster
        .call<{
          url?: string;
          cards?: VidsScannedCard[];
          errorCount?: number;
        }>({
          clientId: worker.clientId,
          tabId: vidsTabId,
          workerKey: 'studio--vids',
          method: 'scanVidsVideoCards',
          params: { maxCards: 24 },
          timeoutMs: 12_000,
        })
        .catch(() => null);

      if (scanCardsRes && Array.isArray(scanCardsRes.cards)) {
        scannedBrowsers += 1;
        if (typeof scanCardsRes.errorCount === 'number' && scanCardsRes.errorCount > 0) {
          skippedErrorCount += scanCardsRes.errorCount;
        }
        const resolvedUrl = scanCardsRes.url || pageUrl;
        const readyCards: Array<{
          mediaId: string | null;
          videoSrc: string;
          normPrompt: string;
        }> = [];
        let hasAnyInProgressCard = false;

        for (const card of scanCardsRes.cards) {
          if (card.failed || card.isError) {
            skippedErrorCount += 1;
            continue;
          }
          const gid = String(card.generationId ?? card.mediaId ?? '').trim() || null;
          if (gid && excludedTokens.has(gid)) continue;
          if (card.inProgress || card.hasProgress) {
            const target = activeTargets[0]!;
            const knownId = normalizeRealMediaId(target.mediaId);
            if (gid && knownId && gid !== knownId) continue;
            if (gid && this.vidsBaselineBySegment.get(target.segmentId)?.genIds.includes(gid)) continue;
            hasAnyInProgressCard = true;
            continue;
          }
          const src = String(card.videoSrc ?? card.src ?? card.url ?? '').trim();
          if (!src.startsWith('https://')) continue;
          const urlKey = normalizeFlowMediaUrlKey(src) ?? src;
          if (excludedTokens.has(src) || excludedTokens.has(urlKey)) {
            continue;
          }
          const rawPrompt = String(card.prompt ?? card.promptText ?? '').trim();
          readyCards.push({
            mediaId: gid,
            videoSrc: src,
            normPrompt: rawPrompt ? normalizeClaimText(rawPrompt) : '',
          });
        }

        if (hasAnyInProgressCard && activeTargets.length === 1 &&
            !readyCards.some((card) => card.mediaId && card.mediaId === activeTargets[0]?.mediaId)) {
          const onlyTarget = activeTargets[0]!;
          await this.projectService.updateSegmentState(
            project.id,
            onlyTarget.segmentId,
            (seg) => ({
              ...seg,
              ...(worker.clientId && !seg.assignedClientId ? { assignedClientId: worker.clientId } : {}),
              ...(email && !seg.assignedEmail ? { assignedEmail: email } : {}),
              ...(claimBrowserLabel && !seg.assignedBrowserLabel
                ? { assignedBrowserLabel: claimBrowserLabel }
                : {}),
              failoverNote: '检测到浏览器正在渲染该片段，已自动关联追踪，避免重复提交',
              updatedAt: Date.now(),
            }),
            { broadcastProject: true },
          );
          inProgressCount += 1;
          remainingIds.delete(onlyTarget.segmentId);
          continue;
        }

        const matchedPairs: Array<{
          target: ClaimableSegmentTarget;
          card: (typeof readyCards)[number];
        }> = [];
        const usedCardSrcs = new Set<string>();
        const matchedTargetIds = new Set<string>();

        // Pass 1: exact mediaId match
        for (const t of activeTargets) {
          const mid = normalizeRealMediaId(t.mediaId);
          if (!mid) continue;
          const card = readyCards.find((c) => c.mediaId === mid && !usedCardSrcs.has(c.videoSrc));
          if (card) {
            matchedPairs.push({ target: t, card });
            usedCardSrcs.add(card.videoSrc);
            matchedTargetIds.add(t.segmentId);
          }
        }

        // Pass 2: unique prompt match
        for (const t of activeTargets) {
          if (matchedTargetIds.has(t.segmentId)) continue;
          const normSeg = normalizeClaimText(t.segmentText);
          const normRendered = normalizeClaimText(t.renderedPrompt);
          const matchingCards = readyCards.filter((c) => {
            const prior = this.vidsBaselineBySegment.get(t.segmentId);
            if (normalizeRealMediaId(t.mediaId) || usedCardSrcs.has(c.videoSrc) || !c.normPrompt ||
                (c.mediaId && prior?.genIds.includes(c.mediaId)) || prior?.videoSrcs.includes(c.videoSrc)) return false;
            return (
              (normSeg.length >= 6 && c.normPrompt.includes(normSeg)) ||
              (normRendered.length >= 6 && c.normPrompt === normRendered)
            );
          });
          if (matchingCards.length === 1) {
            const card = matchingCards[0]!;
            matchedPairs.push({ target: t, card });
            usedCardSrcs.add(card.videoSrc);
            matchedTargetIds.add(t.segmentId);
          } else if (matchingCards.length > 1) {
            ambiguousCount += 1;
          }
        }

        // Pass 3: single-target baseline-correlated orphan recovery
        const remainingForWorker = activeTargets.filter((t) => !matchedTargetIds.has(t.segmentId));
        const unconsumedCards = readyCards.filter((c) => !usedCardSrcs.has(c.videoSrc));
        if (remainingForWorker.length === 1 && unconsumedCards.length >= 1) {
          const t = remainingForWorker[0]!;
          const segBase = this.vidsBaselineBySegment.get(t.segmentId);
          const freshCards = !normalizeRealMediaId(t.mediaId) && segBase
            ? unconsumedCards.filter(c => !(c.mediaId && segBase.genIds.includes(c.mediaId)) &&
                !segBase.videoSrcs.includes(c.videoSrc) && !c.normPrompt)
            : [];
          if (freshCards.length === 1) {
            matchedPairs.push({ target: t, card: freshCards[0]! });
            usedCardSrcs.add(freshCards[0]!.videoSrc);
            matchedTargetIds.add(t.segmentId);
          } else if (freshCards.length > 1) {
            ambiguousCount += 1;
          }
        }

        for (const { target, card } of matchedPairs) {
          try {
            const seq = String(target.segmentIndex + 1).padStart(3, '0');
            const resolvedMediaId = card.mediaId ?? `vids_${target.segmentId}`;
            const dl = await new CdpSessionRelay(
              this.wsGateway,
              worker.clientId,
              vidsTabId,
            ).startDownloadAndWait({
              url: card.videoSrc,
              filename: `flow-vids-studio/${project.id}/seg_${seq}_${target.segmentId}.mp4`,
              mediaId: resolvedMediaId,
            });
            const finalized = await this.finalizeDownloadedSegmentClip({
              projectId: project.id,
              segmentId: target.segmentId,
              clientId: worker.clientId,
              browserLabel: claimBrowserLabel,
              email,
              platform: 'vids',
              downloadedFilePath: dl.filePath,
              mediaId: resolvedMediaId,
              downloadUrl: card.videoSrc,
              pageUrl: resolvedUrl,
              claimTokens: [card.mediaId ?? '', card.videoSrc].filter(Boolean),
              logLabel: 'Vids 自动认领完成',
              skipSpeechRetry: !allowInFlightTarget || !this.deps.isPipelineRunning(),
              finalizeAfter: false,
            });
            if (finalized.status === 'pending') remainingIds.delete(target.segmentId);
            if (finalized.status === 'ready') {
              claimedCount += 1;
              remainingIds.delete(target.segmentId);
              this.vidsBaselineBySegment.delete(target.segmentId);
            }
          } catch {
            // Leave untouched so manual retry or subsequent claim can recover safely.
          }
        }
        continue;
      }

      // Fallback when `scanVidsVideoCards` is unavailable: use `pollVidsGenerationStatus`
      // strictly for deterministically baselined single-target recovery.
      const workerTarget =
        activeTargets.find((t) => this.vidsBaselineBySegment.has(t.segmentId)) ??
        (activeTargets.length === 1 &&
        (hasBaselineForPage ||
          liveSegMap.get(activeTargets[0]!.segmentId)?.assignedClientId === worker.clientId ||
          (Boolean(email) &&
            normalizeEmail(liveSegMap.get(activeTargets[0]!.segmentId)?.assignedEmail ?? '') === email))
          ? activeTargets[0]
          : undefined);
      if (!workerTarget) continue;

      const segBase = this.vidsBaselineBySegment.get(workerTarget.segmentId);
      if (!segBase && !hasBaselineForPage) continue;

      const baseGenIds = new Set<string>(segBase?.genIds ?? []);
      const baseVideoSrcs = new Set<string>(segBase?.videoSrcs ?? []);
      for (const tok of excludedTokens) {
        if (tok.startsWith('https://')) baseVideoSrcs.add(tok);
        else baseGenIds.add(tok);
      }

      const pollRes = await this.tabWorkerCluster
        .call<{
          state?: string;
          ready?: boolean;
          failed?: boolean;
          mediaId?: string | null;
          url?: string | null;
        }>({
          clientId: worker.clientId,
          tabId: vidsTabId,
          workerKey: 'studio--vids',
          method: 'pollVidsGenerationStatus',
          params: {
            acceptedGenerationId: normalizeRealMediaId(workerTarget.mediaId),
            baselineGenIds: Array.from(baseGenIds),
            baselineVideoSrcs: Array.from(baseVideoSrcs),
          },
          timeoutMs: 12_000,
        })
        .catch(() => null);
      if (!pollRes) continue;
      scannedBrowsers += 1;

      if (pollRes.ready && pollRes.url && pollRes.url.startsWith('https://')) {
        if (normalizeRealMediaId(workerTarget.mediaId) && pollRes.mediaId !== workerTarget.mediaId) continue;
        if ((pollRes.mediaId && excludedTokens.has(pollRes.mediaId)) ||
            excludedTokens.has(normalizeFlowMediaUrlKey(pollRes.url) ?? pollRes.url)) continue;
        try {
          const seq = String(workerTarget.segmentIndex + 1).padStart(3, '0');
          const resolvedMediaId = pollRes.mediaId ?? `vids_${workerTarget.segmentId}`;
          const dl = await new CdpSessionRelay(
            this.wsGateway,
            worker.clientId,
            vidsTabId,
          ).startDownloadAndWait({
            url: pollRes.url,
            filename: `flow-vids-studio/${project.id}/seg_${seq}_${workerTarget.segmentId}.mp4`,
            mediaId: resolvedMediaId,
          });
          const finalized = await this.finalizeDownloadedSegmentClip({
            projectId: project.id,
            segmentId: workerTarget.segmentId,
            clientId: worker.clientId,
            browserLabel: claimBrowserLabel,
            email,
            platform: 'vids',
            downloadedFilePath: dl.filePath,
            mediaId: resolvedMediaId,
            downloadUrl: pollRes.url,
            pageUrl,
            claimTokens: [pollRes.mediaId ?? '', pollRes.url].filter(Boolean),
            logLabel: 'Vids 超时自动认领完成',
            skipSpeechRetry: !allowInFlightTarget || !this.deps.isPipelineRunning(),
            finalizeAfter: false,
          });
          if (finalized.status === 'pending') remainingIds.delete(workerTarget.segmentId);
          if (finalized.status === 'ready') {
            claimedCount += 1;
            remainingIds.delete(workerTarget.segmentId);
            this.vidsBaselineBySegment.delete(workerTarget.segmentId);
          }
        } catch {
          // Leave untouched for user check or retry.
        }
      } else if (pollRes.state === 'in_progress') {
        await this.projectService.updateSegmentState(
          project.id,
          workerTarget.segmentId,
          (seg) => ({
            ...seg,
            ...(worker.clientId && !seg.assignedClientId ? { assignedClientId: worker.clientId } : {}),
            ...(email && !seg.assignedEmail ? { assignedEmail: email } : {}),
            ...(claimBrowserLabel && !seg.assignedBrowserLabel
              ? { assignedBrowserLabel: claimBrowserLabel }
              : {}),
            failoverNote: '检测到浏览器正在渲染该片段，已自动关联追踪，避免重复提交',
            updatedAt: Date.now(),
          }),
          { broadcastProject: true },
        );
        inProgressCount += 1;
        remainingIds.delete(workerTarget.segmentId);
      }
    }

    return {
      scannedBrowsers,
      claimedCount,
      inProgressCount,
      ambiguousCount,
      skippedErrorCount,
    };
  }

  private async applyAccountCooldownAndServiceError(params: {
    projectId: string;
    segmentId: string;
    email: string;
    clientId: string;
    effectivePlatform: PlatformId;
    cooldownScope: CooldownScope;
    appliedCooldownMs: number;
    reasonCode: string;
    rawReasonText: string;
    serviceErrorCode: BrowserServiceErrorCode | null;
    serviceMessage: string | null;
    noticeMessage: string;
    pendingReceipt?: boolean;
    receiptMediaId?: string | null;
    failureStage?: string;
    driverErrorCode?: string;
    failoverNote: string;
  }): Promise<void> {
    const {
      projectId,
      segmentId,
      email,
      clientId,
      effectivePlatform,
      cooldownScope,
      appliedCooldownMs,
      reasonCode,
      rawReasonText,
      serviceErrorCode,
      serviceMessage,
      noticeMessage,
      failoverNote,
    } = params;

    const verification = serviceErrorCode === 'VERIFICATION_REQUIRED';
    if (verification) this.deps.pauseForVerification();
    const now = Date.now();
    this.ledger.setCooldown(email, appliedCooldownMs, reasonCode, now, cooldownScope);

    if (serviceErrorCode !== null) {
      this.serviceRegistry.reportRuntimeServiceError?.({
        clientId,
        serviceId: effectivePlatform,
        errorCode: serviceErrorCode,
        message: serviceMessage ?? noticeMessage,
        cooldownUntil: serviceErrorCode === 'QUOTA_FULL' ? now + appliedCooldownMs : null,
        cooldownReason: reasonCode,
        notify: false,
      });
    }

    const workerRef = this.deps.getWorker(clientId);
    if (workerRef) {
      this.deps.syncWorkerState(workerRef, now);
    }

    await this.projectService.updateSegmentState(
      projectId,
      segmentId,
      (seg) => ({
        ...seg,
        status: verification || params.pendingReceipt ? 'needs_check' : 'pending',
        progress: 0,
        awaitingClaim: Boolean(params.pendingReceipt),
        ...(params.pendingReceipt && params.receiptMediaId ? { mediaId: params.receiptMediaId } : {}),
        assignedClientId: params.pendingReceipt ? clientId : null,
        assignedEmail: params.pendingReceipt ? email : null,
        assignedPlatform: params.pendingReceipt ? effectivePlatform : null,
        assignedBrowserLabel: params.pendingReceipt ? seg.assignedBrowserLabel : null,
        ...((verification || params.pendingReceipt) && seg.speechQaStatus === 'retrying' ? { speechQaStatus: 'failed' as const } : {}),
        failoverNote: params.pendingReceipt ? '结果待确认，请先认领，避免重复提交' : verification ? null : failoverNote,
        error: verification || params.pendingReceipt ? serviceMessage : null,
        updatedAt: Date.now(),
      }),
      { broadcastProject: true },
    );

    this.eventHub.broadcast(SSE_EVENTS.browserPoolUpdated, {
      browsers: this.deps.getBrowsers(),
    });
    this.eventHub.emitNotice('warn', noticeMessage);

    await this.persistence
      .appendLog('warn', 'failover', `账号 ${email} 进入冷却 (${reasonCode}, scope=${cooldownScope}): ${rawReasonText}`, {
        projectId,
        segmentId,
        email,
        clientId,
        platform: effectivePlatform,
        cooldownScope,
        appliedCooldownMs,
        failoverCode: reasonCode,
        serviceErrorCode,
        stage: params.failureStage,
        driverErrorCode: params.driverErrorCode,
        awaitingClaim: Boolean(params.pendingReceipt),
      })
      .catch(() => undefined);
  }

  public async handleSegmentFailure(params: {
    projectId: string;
    segmentId: string;
    email: string;
    clientId: string;
    result: OrchestratorDriverResult;
    signal?: AbortSignal;
    abortedByStop: boolean;
    cooldownMs: number;
    effectiveCost?: number;
    requireZeroCredits?: boolean;
  }): Promise<void> {
    const {
      projectId,
      segmentId,
      email,
      clientId,
      result,
      abortedByStop,
      cooldownMs,
      effectiveCost,
      requireZeroCredits,
    } = params;
    this.deps.clearCanaryForSegment(segmentId);

    const projForFail = this.projectService.getProject(projectId);
    const segForFail = projForFail?.segments.find((s) => s.id === segmentId);
    const effectivePlatform: PlatformId =
      segForFail?.assignedPlatform ?? projForFail?.platform ?? 'flow';

    if (
      result.assignedClientId &&
      typeof result.assignedTabId === 'number' &&
      typeof result.submittedAt === 'number'
    ) {
      const workerRef = this.deps.getWorker(result.assignedClientId);
      const knownUrl =
        effectivePlatform === 'vids'
          ? (workerRef?.services.vids.url || workerRef?.pageUrl || '')
          : (workerRef?.services.flow.url || workerRef?.pageUrl || '');
      this.submissionTelemetryBySegment.set(segmentId, {
        email,
        pageKey: normalizeFlowPageKey(knownUrl),
        assignedClientId: result.assignedClientId,
        assignedTabId: result.assignedTabId,
        submittedAt: result.submittedAt,
        assetSignature: result.assetSignature ?? null,
      });
    }

    const stopping = this.deps.isPipelineStopping();

    // Stopping a local wait does not cancel an accepted remote render.
    if (abortedByStop && (result.alreadySubmitted || this.submittedOrphanBySegment.has(segmentId))) {
      await this.projectService.updateSegmentState(projectId, segmentId, seg => ({
        ...seg, status: 'needs_check', progress: 0, awaitingClaim: true,
        mediaId: result.mediaId ?? seg.mediaId, assignedEmail: email, assignedClientId: clientId,
        error: params.signal?.reason === 'generation_timeout'
          ? '浏览器生成或下载超过 12 分钟，已结束等待。请先认领成片，避免重复提交。'
          : '已停止等待，原任务可能仍在生成。再次运行时会先查找成片，避免重复提交。',
        failoverNote: null, updatedAt: Date.now(),
      }), { broadcastProject: true });
      return;
    }
    if (abortedByStop) {
      this.submittedOrphanBySegment.delete(segmentId);
      this.submissionTelemetryBySegment.delete(segmentId);
      await this.projectService.updateSegmentState(
        projectId,
        segmentId,
        (seg) => ({
          ...seg,
          status: 'pending',
          progress: 0,
          assignedClientId: null,
          assignedEmail: null,
          assignedPlatform: null,
          assignedBrowserLabel: null,
          error: null,
          updatedAt: Date.now(),
        }),
        { broadcastProject: true },
      );
      return;
    }

    // 2. SILENT CREDIT DEPLETION: never emit error notice unless a 0-credit model loops repeatedly.
    if (result.failoverCode === 'credits_exhausted' && !result.alreadySubmitted) {
      const isZeroCreditTask = requireZeroCredits === true || effectiveCost === 0;
      if (isZeroCreditTask) {
        const guardCooldownMs = Math.min(cooldownMs, 2 * 60_000);
        this.ledger.setCooldown(
          email,
          guardCooldownMs,
          'zero_credit_warning_blocked',
          Date.now(),
          effectivePlatform,
        );
        const zeroWarnWorker = this.deps.getWorker(clientId);
        if (zeroWarnWorker) {
          this.deps.syncWorkerState(zeroWarnWorker);
        }

        const prevRetry = segForFail?.retryCount ?? 0;
        const nextRetry = prevRetry + 1;
        if (nextRetry > this.maxTransientRetries) {
          const pausedMsg =
            '0 分无限刷模型持续触发页面积分不足警告，已暂停避免空转循环，请核查 Flow 页面模型与账号状态';
          await this.projectService.updateSegmentState(
            projectId,
            segmentId,
            (seg) => ({
              ...seg,
              status: 'needs_check',
              progress: 0,
              assignedClientId: clientId,
              assignedEmail: email,
              assignedPlatform: effectivePlatform,
              assignedBrowserLabel: formatWorkerBrowserLabel(zeroWarnWorker, email),
              failoverNote: null,
              error: pausedMsg,
              updatedAt: Date.now(),
            }),
            { broadcastProject: true },
          );
          this.eventHub.emitNotice('warn', pausedMsg);
          return;
        }

        await this.projectService.updateSegmentState(
          projectId,
          segmentId,
          (seg) => ({
            ...seg,
            status: 'pending',
            progress: 0,
            assignedClientId: null,
            assignedEmail: null,
            assignedPlatform: null,
            assignedBrowserLabel: null,
            retryCount: nextRetry,
            failoverNote: '0 分模型提交前检测到页面瞬态积分警告，已短暂冷却并等待重试',
            error: null,
            updatedAt: Date.now(),
          }),
          { broadcastProject: true },
        );
        return;
      }

      const rawNextCredits = result.creditsAfter ?? 0;
      const numericCost = typeof effectiveCost === 'number' && Number.isFinite(effectiveCost) ? effectiveCost : 0;
      let nextCredits = rawNextCredits;
      if (numericCost > 0 && rawNextCredits >= numericCost) {
        const loopGuardCooldownMs = Math.min(cooldownMs, 2 * 60_000);
        this.ledger.setCooldown(
          email,
          loopGuardCooldownMs,
          'credits_exhausted',
          Date.now(),
          effectivePlatform,
        );
        nextCredits = Math.max(0, numericCost - 1);
      }

      this.ledger.updateBalance(email, nextCredits);
      this.serviceRegistry.recordObservedEmailAndCredits({
        clientId,
        serviceId: effectivePlatform,
        email,
        creditsBalance: nextCredits,
      });
      const depletedWorker = this.deps.getWorker(clientId);
      if (depletedWorker) {
        this.deps.syncWorkerState(depletedWorker);
      }
      await this.projectService.updateSegmentState(
        projectId,
        segmentId,
        (seg) => ({
          ...seg,
          status: 'pending',
          progress: 0,
          assignedClientId: null,
          assignedEmail: null,
          assignedPlatform: null,
          assignedBrowserLabel: null,
          failoverNote: `账号 ${email} 积分不足，已静默切换其他可用浏览器`,
          error: null,
          updatedAt: Date.now(),
        }),
        { broadcastProject: true },
      );
      return;
    }

    // 2.5 Pre-submit locked-model / 0-credit hard gate abort (0 credits spent -> return segment to queue & alert clearly)
    if (
      result.failoverCode === 'model_lock_blocked' ||
      result.errorCode === 'FLOW_ZERO_CREDIT_GUARD_BLOCKED' ||
      result.errorCode === 'FLOW_MODEL_LOCK_MISMATCH'
    ) {
      const guardCooldownMs = Math.min(cooldownMs, 3 * 60_000);
      this.ledger.setCooldown(email, guardCooldownMs, 'model_lock_blocked');
      const isZeroGate = result.errorCode === 'FLOW_ZERO_CREDIT_GUARD_BLOCKED';
      const detail =
        result.diagnosticMessage ??
        result.error ??
        (isZeroGate
          ? `账号 ${email} 触发 0 分无限刷硬闸门拦截（0 扣分），已退回队列交由其他可用浏览器处理`
          : `账号 ${email} 锁定模型校验未通过，已退回队列交由其他可用浏览器处理`);
      await this.projectService.updateSegmentState(
        projectId,
        segmentId,
        (seg) => ({
          ...seg,
          status: 'pending',
          progress: 0,
          assignedClientId: null,
          assignedEmail: null,
          assignedPlatform: null,
          assignedBrowserLabel: null,
          failoverNote: detail,
          error: null,
          updatedAt: Date.now(),
        }),
        { broadcastProject: true },
      );
      this.eventHub.emitNotice('warn', detail);
      await this.persistence
        .appendLog('warn', 'failover', detail, {
          projectId,
          segmentId,
          email,
          failoverCode: 'model_lock_blocked',
          errorCode: result.errorCode ?? 'FLOW_MODEL_LOCK_MISMATCH',
        })
        .catch(() => undefined);
      return;
    }

    // 3. Explicit account quota / rate limit / auth / unusual activity / duration clamped -> lightweight cooldown + clean failover
    if (
      result.failoverCode === 'vids_quota_exceeded' ||
      result.failoverCode === 'rate_limited' ||
      result.failoverCode === 'access_denied' ||
      result.failoverCode === 'auth_expired' ||
      result.failoverCode === 'unusual_activity' ||
      result.failoverCode === 'duration_clamped' ||
      result.errorCode === 'FLOW_DURATION_CLAMPED'
    ) {
      const effectiveFailoverCode =
        result.failoverCode ??
        (result.errorCode === 'FLOW_DURATION_CLAMPED' ? 'duration_clamped' : 'rate_limited');
      const reasonText = result.error ?? effectiveFailoverCode;
      const isVidsDailyLimit =
        effectiveFailoverCode === 'vids_quota_exceeded' &&
        (result.errorCode === 'DAILY_LIMIT' || VIDS_DAILY_LIMIT_RE.test(reasonText));

      const appliedCooldownMs =
        isVidsDailyLimit
          ? Math.max(cooldownMs * 4, 60 * 60_000)
          : effectiveFailoverCode === 'unusual_activity'
            ? Math.max(cooldownMs, 15 * 60_000)
            : effectiveFailoverCode === 'duration_clamped'
              ? Math.min(cooldownMs, 3 * 60_000)
              : cooldownMs;

      const cooldownScope: CooldownScope =
        effectiveFailoverCode === 'vids_quota_exceeded'
          ? 'vids'
          : effectiveFailoverCode === 'duration_clamped'
            ? 'flow'
            : effectiveFailoverCode === 'auth_expired' ||
                effectiveFailoverCode === 'unusual_activity'
              ? 'all'
              : effectivePlatform;

      const serviceErrorCode: BrowserServiceErrorCode | null =
        effectiveFailoverCode === 'vids_quota_exceeded' || effectiveFailoverCode === 'rate_limited'
          ? 'QUOTA_FULL'
          : effectiveFailoverCode === 'access_denied'
            ? 'ACCESS_DENIED'
          : effectiveFailoverCode === 'auth_expired'
            ? 'LOGIN_REQUIRED'
            : effectiveFailoverCode === 'unusual_activity'
              ? 'VERIFICATION_REQUIRED'
              : null;

      const workerRef = this.deps.getWorker(clientId);
      const browserLabel = formatWorkerBrowserLabel(workerRef, email) ?? clientId;
      const platformDisplay = effectivePlatform === 'vids' ? 'Vids' : 'Flow';
      const minutes = Math.max(1, Math.round(appliedCooldownMs / 60_000));

      let serviceMessage: string | null = null;
      let noticeMessage = `浏览器 ${browserLabel} (${email}) ${platformDisplay} 触发 ${effectiveFailoverCode}，已进入冷却并自动切换其他账号继续`;
      let failoverNote = `账号 ${email} 触发 ${effectiveFailoverCode}，已进入冷却，${WAITING_FOR_TAKEOVER}`;

      if (effectiveFailoverCode === 'duration_clamped') {
        failoverNote = `账号 ${email} 目标时长受限 (duration_clamped)，已进入短暂冷却，${WAITING_FOR_TAKEOVER}`;
        noticeMessage = `浏览器 ${browserLabel} (${email}) Flow 目标时长受限，已短暂冷却并自动切换其他浏览器`;
      } else if (effectiveFailoverCode === 'vids_quota_exceeded') {
        const limitDesc = !isVidsDailyLimit ? '触发短期限额'
          : /monthly|weekly|本月|本周|本週/i.test(reasonText) ? '触发周期配额上限' : '触发日配额上限';
        const review = quotaReview(reasonText);
        serviceMessage = `Vids ${isVidsDailyLimit ? review.label : limitDesc}${review.reset}，${minutes} 分钟后复检`;
        noticeMessage = `浏览器 ${browserLabel} (${email}) ${platformDisplay} ${limitDesc}，已进入冷却，等待可用账号接管`;
        failoverNote = `账号 ${email} ${platformDisplay} ${limitDesc} (${effectiveFailoverCode})，已进入 ${minutes} 分钟冷却，${WAITING_FOR_TAKEOVER}`;
      } else if (effectiveFailoverCode === 'rate_limited') {
        serviceMessage = `${platformDisplay} 请求过于频繁，已进入 ${minutes} 分钟冷却`;
        noticeMessage = `浏览器 ${browserLabel} (${email}) ${platformDisplay} 触发限流，已进入冷却，等待可用账号接管`;
      } else if (effectiveFailoverCode === 'access_denied') {
        serviceMessage = `当前账号缺少 ${platformDisplay} 使用权限，请检查账号或共享权限`;
        noticeMessage = `浏览器 ${browserLabel} (${email}) ${serviceMessage}`;
        failoverNote = `账号 ${email} 缺少 ${platformDisplay} 使用权限，${WAITING_FOR_TAKEOVER}`;
      } else if (effectiveFailoverCode === 'auth_expired') {
        serviceMessage = `${platformDisplay} 登录已失效，请在浏览器窗口完成登录后重试`;
        noticeMessage = `浏览器 ${browserLabel} (${email}) ${platformDisplay} 登录已失效，等待可用账号接管`;
        failoverNote = `账号 ${email} 登录已失效 (auth_expired)，${WAITING_FOR_TAKEOVER}`;
      } else if (effectiveFailoverCode === 'unusual_activity') {
        serviceMessage = `${platformDisplay} 触发安全验证，请在浏览器窗口手动处理后重试`;
        noticeMessage = `浏览器 ${browserLabel} (${email}) ${platformDisplay} 提示异常活动或安全验证，已暂停新任务派发。请在浏览器检查后手动恢复`;
        failoverNote = serviceMessage;
      }

      await this.applyAccountCooldownAndServiceError({
        projectId,
        segmentId,
        email,
        clientId,
        effectivePlatform,
        cooldownScope,
        appliedCooldownMs,
        reasonCode: effectiveFailoverCode,
        rawReasonText: reasonText,
        serviceErrorCode,
        serviceMessage,
        failureStage: segForFail?.status,
        driverErrorCode: result.errorCode,
        pendingReceipt: result.alreadySubmitted === true,
        receiptMediaId: result.mediaId,
        noticeMessage: result.alreadySubmitted && effectiveFailoverCode !== 'unusual_activity'
          ? `${platformDisplay} 已点击生成后遇到限制，原结果待认领，未转交其他账号重复提交`
          : noticeMessage,
        failoverNote,
      });
      return;
    }

    // 4. Explicit policy violation -> terminal segment error without punishing account
    if (result.failoverCode === 'policy_violation') {
      await this.projectService.updateSegmentState(
        projectId,
        segmentId,
        (seg) => ({
          ...seg,
          status: 'failed',
          progress: 0,
          error: result.error ?? '内容触发平台安全政策限制',
          updatedAt: Date.now(),
        }),
        { broadcastProject: true },
      );
      return;
    }

    // Keep the original lease while a matching render is still visible. Never
    // re-submit or switch tabs to recover a download after an accepted click.
    if (result.alreadySubmitted) {
      let observedRender = false;
      const downloadFailed = effectivePlatform === 'flow' && Boolean(result.downloadUrl);
      // The download handler already exhausted its bounded recovery or received a
      // terminal rejection. Retain its exact identity instead of matching a sibling.
      if (!downloadFailed && !abortedByStop && !stopping) {
        const originalTab = result.assignedTabId ?? this.deps.getWorker(clientId)?.services[effectivePlatform].tabId;
        const deadline = Date.now() + 60_000;
        const maxChecks = 6;
        for (let check = 0; check <= maxChecks; check++) {
          if (check > 0) {
            if (Date.now() + 8_000 > deadline || !this.deps.isPipelineRunning()) break;
            await waitForRender(8_000, undefined, { signal: params.signal }).catch(() => undefined);
          }
          const worker = this.deps.getWorker(clientId);
          const svc = worker?.services[effectivePlatform];
          if (this.deps.isShutdown() || this.deps.isPipelineStopping() || params.signal?.aborted ||
              !worker?.supportsTabWorkers || !this.wsGateway.isClientConnected(clientId) ||
              svc?.status !== 'ready' || originalTab == null || svc.tabId !== originalTab ||
              (result.assignedClientId && result.assignedClientId !== clientId) ||
              (email && svc.email && normalizeEmail(svc.email) !== normalizeEmail(email))) break;
          const recovered = await this.claimBrowserClipsForProject(projectId, {
            clientIds: [clientId],
            segmentIds: [segmentId],
            silent: true,
          }).catch(() => undefined);
          const refreshedSeg = this.projectService
            .getProject(projectId)
            ?.segments.find((s) => s.id === segmentId);
          // A recovered download already ran QA. Preserve a planned retry or retained clip.
          if (!refreshedSeg || refreshedSeg.status === 'ready' || refreshedSeg.videoPath ||
              (refreshedSeg?.status === 'pending' && refreshedSeg.speechQaStatus === 'retrying')) {
            return;
          }
          if (!recovered || recovered.ambiguousCount > 0) break;
          if (!recovered.inProgressCount) {
            if (result.errorCode === 'VIDS_SUBMIT_UNCERTAIN' && check < 2) continue;
            break;
          }
          observedRender = true;
          if (check < maxChecks) {
            await this.projectService.updateSegmentState(projectId, segmentId, (cur) => ({
              ...cur,
              failoverNote: `原任务仍在渲染，等待成片复检（${check + 1}/${maxChecks}），不会重复提交`,
              updatedAt: Date.now(),
            }), { broadcastProject: true });
          }
        }
      }

      const timeoutSourceUrlKey = result.downloadUrl
        ? normalizeFlowMediaUrlKey(result.downloadUrl)
        : null;
      const platformLabel = effectivePlatform === 'vids' ? 'Vids' : 'Flow';
      const timeoutBrowserLabel = formatWorkerBrowserLabel(
        this.deps.getWorker(clientId),
        email,
      );
      await this.projectService.updateSegmentState(
        projectId,
        segmentId,
        (seg) => ({
          ...seg,
          status: 'needs_check',
          awaitingClaim: true,
          progress: 0,
          assignedClientId: clientId,
          assignedEmail: email,
          assignedPlatform: seg.assignedPlatform,
          assignedBrowserLabel: timeoutBrowserLabel ?? seg.assignedBrowserLabel ?? null,
          mediaId: result.mediaId ?? seg.mediaId,
          sourceUrlKey: timeoutSourceUrlKey ?? seg.sourceUrlKey ?? null,
          ...(seg.speechQaStatus === 'retrying' ? { speechQaStatus: 'failed' as const } : {}),
          failoverNote:
            downloadFailed ? '已生成视频，但下载未完成。已保留媒体编号，请认领原片，无需重新生成' : observedRender
              ? '曾检测到原任务正在渲染，复检结束仍未取到成片，请先认领成片，防止重复提交'
              : result.errorCode === 'FLOW_SUBMIT_NOT_ACCEPTED' || result.errorCode === 'VIDS_SUBMIT_UNCERTAIN'
                ? `未确认 ${platformLabel} 是否已接收任务，已暂停重复提交，请先核查浏览器`
                : `已提交至 ${platformLabel} 但未检出成片，为防重复提交已暂停自动重跑，请先认领或核查浏览器`,
          error: result.error ?? '已提交但超时未检出成片',
          updatedAt: Date.now(),
        }),
        { broadcastProject: true },
      );
      await this.persistence
        .appendLog(
          'warn',
          'failover',
          `片段 #${(segForFail?.segmentIndex ?? 0) + 1} ${downloadFailed ? '成片下载未完成' : '提交后待核查'} (${email}): ${result.error ?? 'already_submitted_timeout'}`,
          { projectId, segmentId, email },
        )
        .catch(() => undefined);
      return;
    }

    // 5. Fallback heuristic classification via domain scheduler rules
    const classified = classifyAutomationFailure(
      result.error ?? result.failoverCode ?? 'unknown_error',
      result.httpStatus,
      cooldownMs,
    );

    if (classified.category === 'account_cooldown') {
      const cooldownScope: CooldownScope =
        classified.reasonCode === 'vids_daily_limit'
          ? 'vids'
          : classified.reasonCode === 'auth_expired' ||
              classified.reasonCode === 'account_restricted' ||
              classified.reasonCode === 'model_lock_blocked'
            ? 'all'
            : effectivePlatform;
      const serviceErrorCode: BrowserServiceErrorCode | null =
        classified.reasonCode === 'vids_daily_limit' ||
        classified.reasonCode === 'quota_exceeded' ||
        classified.reasonCode === 'rate_limit_429'
          ? 'QUOTA_FULL'
          : classified.reasonCode === 'auth_expired'
            ? 'LOGIN_REQUIRED'
            : classified.reasonCode === 'account_restricted'
              ? 'VERIFICATION_REQUIRED'
              : null;

      const workerRef = this.deps.getWorker(clientId);
      const browserLabel = formatWorkerBrowserLabel(workerRef, email) ?? clientId;
      const platformDisplay = effectivePlatform === 'vids' ? 'Vids' : 'Flow';
      const minutes = Math.max(1, Math.round(classified.recommendedCooldownMs / 60_000));
      const serviceMessage =
        serviceErrorCode === 'QUOTA_FULL'
          ? `${platformDisplay} ${classified.reasonCode === 'vids_daily_limit' ? '触发周期配额上限' : '触发限流'}，已进入 ${minutes} 分钟冷却`
          : serviceErrorCode === 'LOGIN_REQUIRED'
            ? `${platformDisplay} 登录已失效，请在浏览器窗口完成登录后重试`
            : serviceErrorCode === 'VERIFICATION_REQUIRED'
              ? `${platformDisplay} 触发安全验证，请在浏览器窗口手动处理后重试`
              : null;

      await this.applyAccountCooldownAndServiceError({
        projectId,
        segmentId,
        email,
        clientId,
        effectivePlatform,
        cooldownScope,
        appliedCooldownMs: classified.recommendedCooldownMs,
        reasonCode: classified.reasonCode,
        rawReasonText: result.error ?? classified.reasonCode,
        serviceErrorCode,
        serviceMessage,
        noticeMessage: serviceErrorCode === 'VERIFICATION_REQUIRED' ? `浏览器 ${browserLabel} 需安全验证，已暂停新任务派发` :
          `浏览器 ${browserLabel} (${email}) ${platformDisplay} 触发 ${classified.reasonCode}，已进入冷却，等待可用账号接管`,
        failoverNote: `账号 ${email} 触发 ${classified.reasonCode}，已进入冷却并切换其他浏览器`,
      });
      return;
    }

    if (classified.category === 'terminal_segment_error') {
      await this.projectService.updateSegmentState(
        projectId,
        segmentId,
        (seg) => ({
          ...seg,
          status: 'failed',
          progress: 0,
          error: result.error ?? classified.reasonCode,
          updatedAt: Date.now(),
        }),
        { broadcastProject: true },
      );
      return;
    }

    // The page failed before any click, or Flow explicitly rejected the audio
    // after a successful scan ruled out an existing render. Neither calls for a reload.
    const pageFailure = result.errorCode === 'FLOW_SUBMIT_NOT_ACCEPTED';
    const audioFailure = result.errorCode === 'FLOW_AUDIO_GENERATION_FAILED';
    if (effectivePlatform === 'flow' && (pageFailure || audioFailure) &&
        result.alreadySubmitted === false && !result.failoverCode && segForFail &&
        !segForFail.awaitingClaim && !segForFail.videoPath && !stopping) {
      const field = pageFailure ? 'pageRetryCount' : 'audioRetryCount';
      const limit = pageFailure ? this.maxTransientRetries : (requireZeroCredits && !this.projectService.getSettings().flowManualSubmit ? 1 : 0);
      const detail = pageFailure ? result.error || '生成按钮未就绪，未点击' : 'Flow 返回音频生成失败，未生成可用视频';
      const label = pageFailure ? '页面准备' : '音频生成';
      let message = '';
      let retry = false;
      let count = 0;
      const updated = await this.projectService.updateSegmentState(projectId, segmentId, current => {
        if (current.videoPath || current.awaitingClaim || current.status === 'ready' ||
            (current.assignedClientId && current.assignedClientId !== clientId)) return current;
        count = current[field] ?? 0;
        retry = count < limit && !params.signal?.aborted && !this.deps.isPipelineStopping();
        if (retry) count++;
        message = retry ? `${label}重试（${count}/${limit}）· ${detail}`
          : limit === 0 ? `${detail}，请检查后手动重跑`
          : `${detail}，${label}已重试 ${count} 次，已停止本段`;
        return {
          ...current, [field]: count, status: retry ? 'pending' : 'failed', progress: 0,
          mediaId: null, sourceUrlKey: null, assignedClientId: null, assignedEmail: null,
          assignedPlatform: null, assignedBrowserLabel: null,
          ...(!retry && current.speechQaStatus === 'retrying' ? { speechQaStatus: 'failed' as const } : {}),
          failoverNote: retry ? message : null, error: retry ? null : message, updatedAt: Date.now(),
        };
      }, { broadcastProject: true });
      if (!message || !updated) return;
      this.submittedOrphanBySegment.delete(segmentId);
      this.submissionTelemetryBySegment.delete(segmentId);
      await this.persistence.appendLog(retry ? 'warn' : 'error', 'pipeline',
        `片段 #${segForFail.segmentIndex + 1} ${message}`,
        { projectId, segmentId, clientId, errorCode: result.errorCode, [field]: count,
          generationRetryCount: segForFail.retryCount, retry, detail: result.error })
        .catch(() => undefined);
      return;
    }

    // Risk/account failover codes (unusual_activity, auth_expired, policy_violation, credits_exhausted,
    // vids_quota_exceeded) have already returned above, so only transient transport/server errors reach here.
    const isNonRiskTransient = classified.category === 'transient_retry';

    if (
      isNonRiskTransient &&
      (result.errorCode !== 'FLOW_SUBMIT_NOT_ACCEPTED' || result.alreadySubmitted === false) &&
      !abortedByStop &&
      !stopping &&
      segForFail &&
      segForFail.retryCount + 1 <= this.maxTransientRetries
    ) {
      if (
        this.deps.getInFlightClientCount(clientId) <= 1 &&
        this.wsGateway.isClientConnected(clientId)
      ) {
        const worker = this.deps.getWorker(clientId);
        const serviceTabId =
          effectivePlatform === 'flow'
            ? worker?.services.flow.tabId
            : worker?.services.vids.tabId;
        const attempt = worker?.supportsTabWorkers && serviceTabId != null &&
          worker.services[effectivePlatform].status === 'ready' ? this.reservePageReload(segmentId) : 0;
        if (attempt && serviceTabId != null) {
          await this.projectService.updateSegmentState(
            projectId,
            segmentId,
            (seg) => ({
              ...seg,
              status: 'claimed',
              progress: 0,
              failoverNote: `正在刷新页面并复检成片（${attempt}/${MAX_PAGE_RELOADS}）`,
              updatedAt: Date.now(),
            }),
            { broadcastProject: true },
          );
          await this.tabWorkerCluster.reloadTab(clientId, serviceTabId).catch(() => undefined);
          if (this.deps.isShutdown() || this.deps.isPipelineStopping() || !this.deps.isPipelineRunning()) {
            await this.handleSegmentFailure({ ...params, abortedByStop: true });
            return;
          }
          const checked = await this.serviceRegistry.recheck(clientId, effectivePlatform, {
            allowProbeReload: false,
          }).catch(() => undefined);
          if (this.deps.isShutdown() || this.deps.isPipelineStopping() || !this.deps.isPipelineRunning()) {
            await this.handleSegmentFailure({ ...params, abortedByStop: true });
            return;
          }
          if (checked?.errorCode === 'VERIFICATION_REQUIRED' || checked?.errorCode === 'LOGIN_REQUIRED' ||
              checked?.errorCode === 'ACCESS_DENIED') {
            await this.handleSegmentFailure({
              ...params,
              result: {
                ...result, errorCode: checked.errorCode, error: checked.message ?? checked.errorCode,
                failoverCode: checked.errorCode === 'VERIFICATION_REQUIRED' ? 'unusual_activity'
                  : checked.errorCode === 'ACCESS_DENIED' ? 'access_denied' : 'auth_expired',
              },
            });
            return;
          }
          const rescan = await this.claimBrowserClipsForProject(projectId, {
            clientIds: [clientId],
            segmentIds: [segmentId],
            silent: true,
          }).catch(() => undefined);
          const healedSeg = this.projectService
            .getProject(projectId)
            ?.segments.find((s) => s.id === segmentId);
          if (healedSeg?.status === 'ready' || healedSeg?.videoPath ||
              (healedSeg?.status === 'pending' && healedSeg.speechQaStatus === 'retrying')) {
            return;
          }
          if (rescan?.inProgressCount) {
            await this.handleSegmentFailure({ ...params, result: { ...result, alreadySubmitted: true } });
            return;
          }
        }
      }

      if (effectivePlatform === 'flow') {
        const now = Date.now();
        const normalizedFailingEmail = normalizeEmail(email);
        const proj = this.projectService.getProject(projectId);
        const settings = this.projectService.getSettings();
        const flowPolicy: FlowClusterPolicyContext = {
          flowPrimaryModelId: settings.flowPrimaryModelId,
          flowFallbackModelId: settings.flowFallbackModelId ?? null,
          ultraLockUnlimitedFlowModel: settings.ultraLockUnlimitedFlowModel,
          modelSpecs: settings.modelSpecs,
        };
        const candidateTask: SchedulableTask | null =
          proj && segForFail
            ? {
                segment: { ...segForFail, status: 'pending' },
                projectId: proj.id,
                platform: 'flow',
                modelSpec: findModelSpec(proj.modelId, settings.modelSpecs),
                resolution: proj.resolution,
                outputsPerPrompt: proj.outputsPerPrompt,
                estimatedCredits: segForFail.estimatedCredits,
                startAssetSha256: null,
                endAssetSha256: null,
              }
            : null;
        const hasHealthyAlternative =
          candidateTask !== null &&
          this.deps.getAllWorkers().some((w) => {
            if (w.clientId === clientId) return false;
            const wEmail = normalizeEmail(w.email);
            if (normalizedFailingEmail && wEmail && wEmail === normalizedFailingEmail) return false;
            return canWorkerClaimTask({
              worker: w,
              task: candidateTask,
              ledger: this.ledger,
              now,
              flowPolicy,
              workerLeaseTimeoutMs: WORKER_LEASE_TIMEOUT_MS,
              ignoreBusy: true,
            }).eligible;
          });
        if (hasHealthyAlternative && normalizedFailingEmail) {
          this.ledger.setCooldown(normalizedFailingEmail, 15_000, 'transient_retry_failover');
          const failingWorker = this.deps.getWorker(clientId);
          if (failingWorker) {
            this.deps.syncWorkerState(failingWorker, now);
            this.eventHub.broadcast(SSE_EVENTS.browserPoolUpdated, {
              browsers: this.deps.getBrowsers(),
            });
          }
        }
      }
    }

    // Transient retry (network/disconnect/timeout/5xx)
    let willRetryTransient = false;
    let recordedRetryCount = segForFail?.retryCount ?? 0;
    const errDetail = result.error ?? classified.reasonCode;
    await this.projectService.updateSegmentState(
      projectId,
      segmentId,
      (seg) => {
        const nextRetry = seg.retryCount + 1;
        recordedRetryCount = nextRetry;
        if (nextRetry <= this.maxTransientRetries) {
          willRetryTransient = true;
          return {
            ...seg,
            status: 'pending',
            progress: 0,
            assignedClientId: null,
            assignedEmail: null,
            assignedPlatform: null,
            assignedBrowserLabel: null,
            retryCount: nextRetry,
            failoverNote: `临时错误重试 (${nextRetry}/${this.maxTransientRetries}): ${errDetail}`,
            error: null,
            updatedAt: Date.now(),
          };
        }
        return {
          ...seg,
          status: 'failed',
          progress: 0,
          retryCount: nextRetry,
          ...(seg.speechQaStatus === 'retrying' ? { speechQaStatus: 'failed' as const } : {}),
          error: errDetail,
          updatedAt: Date.now(),
        };
      },
      { broadcastProject: true },
    );
    await this.persistence
      .appendLog(
        willRetryTransient ? 'warn' : 'error',
        'pipeline',
        willRetryTransient
          ? `片段 #${(segForFail?.segmentIndex ?? 0) + 1} 临时错误退回队列重试 (${recordedRetryCount}/${this.maxTransientRetries}): ${errDetail}`
          : `片段 #${(segForFail?.segmentIndex ?? 0) + 1} 重试耗尽并标记失败 (${recordedRetryCount}): ${errDetail}`,
        {
          projectId,
          segmentId,
          clientId,
          email,
          retryCount: recordedRetryCount,
          errorCode: result.errorCode ?? classified.reasonCode,
          error: errDetail,
        },
      )
      .catch(() => undefined);
  }
}
