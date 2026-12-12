import path from 'node:path';
import type { AccountCreditLedger } from '../domain/credit-ledger.js';
import { FlowAutomationDriver } from '../infrastructure/automation/flow-driver.js';
import { VidsAutomationDriver } from '../infrastructure/automation/vids-driver.js';
import type { BrowserServiceRegistry } from '../infrastructure/bridge/browser-service-registry.js';
import type { TabWorkerCluster } from '../infrastructure/bridge/tab-worker-cluster.js';
import type {
  BridgeCleanupResult,
  BridgeClientDisconnectedEvent,
  BridgeClientHeartbeatEvent,
  BridgeTabRemovedEvent,
  ConnectedBridgeClient,
  WsGateway,
} from '../infrastructure/bridge/ws-gateway.js';
import type {
  ApplyCalibrationRequest,
  ApplyClusterFlowModelRequest,
  ApplyClusterFlowModelResponse,
  AutoTrimSilenceResponse,
  BrowserServicesSnapshotResponse,
  ClaimBrowserClipsResponse,
  ExportProjectSrtResponse,
  PipelineRuntimeStatus,
  ReloadBrowserTabRequest,
  ReloadBrowserTabResponse,
  ReloadExtensionsResponse,
  RerunSegmentRequest,
  SegmentAudioAnalysisResponse,
  UpdateProjectSubtitlesRequest,
} from '../shared/api-contract.js';
import type { FlowModelId, PlatformId } from '../shared/platform-models.js';
import type {
  BatchStartRequest,
  BatchWorkflowStatus,
  BrowserWorkerState,
  CreditCalibrationSuggestion,
  StudioSettings,
  VideoProject,
  WaveformPeaksPayload,
} from '../shared/types.js';
import { MediaBatchCoordinator } from './orchestrator/media-batch-coordinator.js';
import type {
  AutomationDriverFactory,
  OrchestratorAutomationDriver,
  OrchestratorDriverInput,
  OrchestratorDriverResult,
  PipelineOrchestratorOptions,
} from './orchestrator/orchestrator-types.js';
import { SchedulerCoordinator } from './orchestrator/scheduler-coordinator.js';
import { SegmentExecutionCoordinator } from './orchestrator/segment-execution-coordinator.js';
import { WorkerPoolCoordinator } from './orchestrator/worker-pool-coordinator.js';
import type { ProjectService } from './project-service.js';

export type {
  AutomationDriverFactory,
  OrchestratorAutomationDriver,
  OrchestratorDriverInput,
  OrchestratorDriverResult,
  PipelineOrchestratorOptions,
};

/**
 * Pull-based multi-browser video pipeline orchestrator.
 *
 * Thin facade wiring four isolated domain coordinators:
 * - `WorkerPoolCoordinator`: bridge client lifecycle, service registry, credit ledger, tab inspection.
 * - `SchedulerCoordinator`: pull scheduling, canary gating, watchdog, start/stop/rerun/retry.
 * - `SegmentExecutionCoordinator`: task launch/execution, QC/dedup/speech QA finalization, failure/failover, auto-claim.
 * - `MediaBatchCoordinator`: FFmpeg concat, silence trim, forced-alignment subtitles, batch workflow.
 */
export class PipelineOrchestrator {
  private readonly projectService: ProjectService;
  private readonly wsGateway: WsGateway;
  public readonly tabWorkerCluster: TabWorkerCluster;
  public readonly serviceRegistry: BrowserServiceRegistry;
  public readonly ledger: AccountCreditLedger;

  private readonly driverFactory: AutomationDriverFactory;
  private readonly driverByPlatform = new Map<PlatformId, OrchestratorAutomationDriver>();

  private readonly workerPool: WorkerPoolCoordinator;
  private readonly scheduler: SchedulerCoordinator;
  private readonly segmentExecution: SegmentExecutionCoordinator;
  private readonly mediaBatch: MediaBatchCoordinator;

  private shutdownComplete = false;

  private readonly boundOnConnected: (client: ConnectedBridgeClient) => void;
  private readonly boundOnUpdated: (client: ConnectedBridgeClient) => void;
  private readonly boundOnHeartbeat: (ev: BridgeClientHeartbeatEvent) => void;
  private readonly boundOnDisconnected: (ev: BridgeClientDisconnectedEvent) => void;
  private readonly boundOnTabRemoved: (ev: BridgeTabRemovedEvent) => void;

  public constructor(options: PipelineOrchestratorOptions) {
    this.projectService = options.projectService;
    this.wsGateway = options.wsGateway;

    this.workerPool = new WorkerPoolCoordinator({
      projectService: options.projectService,
      wsGateway: options.wsGateway,
      tabWorkerCluster: options.tabWorkerCluster,
      serviceRegistry: options.serviceRegistry,
      localBrowserLabels: options.localBrowserLabels,
      extensionUpdates: options.extensionUpdates,
      persistence: options.persistence,
      eventHub: options.eventHub,
      getInFlightCount: (clientId) => this.scheduler.getInFlightCount(clientId),
      abortInFlightForClient: (clientId) => this.scheduler.abortInFlightForClient(clientId),
      isPipelineRunning: () => this.scheduler.isRunning(),
      isPipelineStopping: () => this.scheduler.isStopping(),
      getActiveProjectIds: () => this.scheduler.getActiveProjectIds(),
      getPipelineStatus: () => this.scheduler.getPipelineStatus(),
      getBatchStatus: () => this.mediaBatch.getBatchStatus(),
      isShutdown: () => this.shutdownComplete,
      triggerScheduleTick: () => this.scheduler.triggerScheduleTick(),
      maybeAutoClaimForReconnectedClient: (clientId) =>
        this.segmentExecution.maybeAutoClaimForReconnectedClient(clientId),
      claimBrowserClipsForProject: (projectId, opts) =>
        this.segmentExecution.claimBrowserClipsForProject(projectId, opts),
      getPostProcessingCount: () => this.mediaBatch.getPostProcessingCount(),
      getDriver: (platform) => this.getDriver(platform),
    });

    this.tabWorkerCluster = this.workerPool.tabWorkerCluster;
    this.serviceRegistry = this.workerPool.serviceRegistry;
    this.ledger = this.workerPool.ledger;

    this.driverFactory =
      options.driverFactory ??
      ((platform, transport) =>
        platform === 'vids'
          ? new VidsAutomationDriver(transport)
          : new FlowAutomationDriver(transport, {
              tabWorkerCluster: this.tabWorkerCluster,
            }));

    this.scheduler = new SchedulerCoordinator({
      projectService: options.projectService,
      wsGateway: options.wsGateway,
      eventHub: options.eventHub,
      ledger: this.ledger,
      watchdogIntervalMs: options.watchdogIntervalMs,
      flowLaunchStaggerMs: options.flowLaunchStaggerMs,
      canaryProveDelayMs: options.canaryProveDelayMs,
      isShutdown: () => this.shutdownComplete,
      isBatchActive: () => this.mediaBatch.isBatchActive(),
      notifyBatchWaiters: () => this.mediaBatch.notifyBatchWaiters(),
      maybeFinalizeProject: (projectId) => this.mediaBatch.maybeFinalizeProject(projectId),
      getPostProcessingCount: () => this.mediaBatch.getPostProcessingCount(),
      isProjectPostProcessing: (projectId) =>
        this.mediaBatch.isProjectPostProcessing(projectId),
      claimBrowserClipsForProject: (projectId, opts) =>
        this.segmentExecution.claimBrowserClipsForProject(projectId, opts),
      clearSegmentClipFingerprint: (projectId, segmentId) =>
        this.segmentExecution.clearSegmentClipFingerprint(projectId, segmentId),
      clearSegmentTransientState: (segmentId) =>
        this.segmentExecution.clearSegmentTransientState(segmentId),
      rejectRetainedNeedsCheckClip: (project, segment) =>
        this.segmentExecution.rejectRetainedNeedsCheckClip(project, segment),
      launchSegmentTask: (params) => this.segmentExecution.launchSegmentTask(params),
      syncWorkerState: (worker, now) => this.workerPool.syncWorkerState(worker, now),
      syncAllWorkersAndBroadcast: () => this.workerPool.syncAllWorkersAndBroadcast(),
      getBrowsers: () => this.workerPool.getBrowsers(),
      getWorkersSnapshot: () => this.workerPool.getWorkersSnapshot(),
      getFlowClusterPolicy: (settings) => this.workerPool.getFlowClusterPolicy(settings),
      isClientProbing: (clientId) => this.workerPool.isClientProbing(clientId),
      getProbingCount: () => this.workerPool.getProbingCount(),
      probeWorkerAccount: (clientId, force) =>
        this.workerPool.probeWorkerAccount(clientId, force),
    });

    this.segmentExecution = new SegmentExecutionCoordinator({
      projectService: options.projectService,
      subtitleStudioService: options.subtitleStudioService,
      wsGateway: options.wsGateway,
      tabWorkerCluster: this.tabWorkerCluster,
      serviceRegistry: this.serviceRegistry,
      componentManager: options.componentManager,
      persistence: options.persistence,
      eventHub: options.eventHub,
      ledger: this.ledger,
      defaultOutputRootDir: path.resolve(options.defaultOutputRootDir),
      maxTransientRetries: options.maxTransientRetries,
      getDriver: (platform) => this.getDriver(platform),
      getWorker: (clientId) => this.workerPool.getWorker(clientId),
      getAllWorkers: () => this.workerPool.getWorkersSnapshot(),
      getBrowsers: () => this.workerPool.getBrowsers(),
      syncWorkerState: (worker, now) => this.workerPool.syncWorkerState(worker, now),
      getPipelineStatus: () => this.scheduler.getPipelineStatus(),
      isPipelineRunning: () => this.scheduler.isRunning(),
      isPipelineStopping: () => this.scheduler.isStopping(),
      isShutdown: () => this.shutdownComplete,
      triggerScheduleTick: () => this.scheduler.triggerScheduleTick(),
      broadcastPipelineStatus: (force) => this.scheduler.broadcastPipelineStatus(force),
      pauseForVerification: () => this.scheduler.pauseForVerification(),
      registerInFlightTask: (handle) => this.scheduler.registerInFlightTask(handle),
      unregisterInFlightTask: (segmentId, clientId) =>
        this.scheduler.unregisterInFlightTask(segmentId, clientId),
      hasInFlightSegment: (segmentId) => this.scheduler.hasInFlightSegment(segmentId),
      getInFlightClientCount: (clientId) => this.scheduler.getInFlightCount(clientId),
      hasConcurrentFlowActive: (segmentId, clientId, email) =>
        this.scheduler.hasConcurrentFlowActive(segmentId, clientId, email),
      maybeAutoReloadExtension: (clientId) =>
        this.workerPool.maybeAutoReloadExtension(clientId),
      markCanarySegmentSubmitted: (segmentId) =>
        this.scheduler.markCanarySegmentSubmitted(segmentId),
      promoteCanaryForSegment: (projectId, segmentId, startAssetSha256) =>
        this.scheduler.promoteCanaryForSegment(projectId, segmentId, startAssetSha256),
      clearCanaryForSegment: (segmentId) =>
        this.scheduler.clearCanaryForSegment(segmentId),
      maybeFinalizeProject: (projectId) => this.mediaBatch.maybeFinalizeProject(projectId),
      isBatchActive: () => this.mediaBatch.isBatchActive(),
      refreshBatchOnQaReject: () => this.mediaBatch.refreshAndEmitBatchGenerationMetrics(),
      notifyBatchWaiters: () => this.mediaBatch.notifyBatchWaiters(),
    });

    this.mediaBatch = new MediaBatchCoordinator({
      projectService: options.projectService,
      subtitleStudioService: options.subtitleStudioService,
      componentManager: options.componentManager,
      persistence: options.persistence,
      eventHub: options.eventHub,
      tempDir: options.tempDir,
      resolveProjectOutputDir: (project) =>
        this.segmentExecution.resolveProjectOutputDir(project),
      clearSegmentClipFingerprint: (projectId, segmentId) =>
        this.segmentExecution.clearSegmentClipFingerprint(projectId, segmentId),
      rejectRetainedNeedsCheckClip: (project, segment) =>
        this.segmentExecution.rejectRetainedNeedsCheckClip(project, segment),
      isShutdown: () => this.shutdownComplete,
      isPipelineRunning: () => this.scheduler.isRunning(),
      getInFlightCount: () => this.scheduler.getInFlightCount(),
      startPipelineInternal: (projectIds) => this.scheduler.startPipelineInternal(projectIds),
      stopPipeline: () => this.scheduler.stop(),
      getPipelineStatus: () => this.scheduler.getPipelineStatus(),
    });

    this.workerPool.initialize();

    this.boundOnConnected = (client) => {
      this.workerPool.handleClientConnected(client);
    };
    this.boundOnUpdated = (client) => {
      this.workerPool.handleClientUpdated(client);
    };
    this.boundOnHeartbeat = (ev) => {
      this.workerPool.handleClientHeartbeat(ev);
    };
    this.boundOnDisconnected = (ev) => {
      this.workerPool.handleClientDisconnected(ev);
    };
    this.boundOnTabRemoved = (ev) => {
      void this.serviceRegistry
        .onTabRemoved(ev.clientId, ev.tabId)
        .catch(() => undefined);
    };

    this.wsGateway.on('clientConnected', this.boundOnConnected);
    this.wsGateway.on('clientUpdated', this.boundOnUpdated);
    this.wsGateway.on('clientHeartbeat', this.boundOnHeartbeat);
    this.wsGateway.on('clientDisconnected', this.boundOnDisconnected);
    this.wsGateway.on('tabRemoved', this.boundOnTabRemoved);

    for (const existing of this.wsGateway.listClients()) {
      this.workerPool.handleClientConnected(existing);
    }
  }

  private getDriver(platform: PlatformId): OrchestratorAutomationDriver {
    const existing = this.driverByPlatform.get(platform);
    if (existing) return existing;
    const created = this.driverFactory(platform, this.wsGateway);
    this.driverByPlatform.set(platform, created);
    return created;
  }

  public clearProjectClipFingerprints(projectId: string): void {
    this.segmentExecution.clearProjectClipFingerprints(projectId);
  }

  public clearSegmentClipFingerprint(projectId: string, segmentId: string): void {
    this.segmentExecution.clearSegmentClipFingerprint(projectId, segmentId);
  }

  public refreshBrowserCredits(clientId: string): Promise<BrowserWorkerState> {
    return this.workerPool.refreshBrowserCredits(clientId);
  }

  public getBrowserServicesSnapshot(): Promise<BrowserServicesSnapshotResponse> {
    return this.workerPool.getBrowserServicesSnapshot();
  }

  public toggleBrowserService(
    clientId: string,
    serviceId: PlatformId,
    enabled: boolean,
  ): Promise<BrowserWorkerState> {
    return this.workerPool.toggleBrowserService(clientId, serviceId, enabled);
  }

  public recheckBrowserService(
    clientId: string,
    serviceId: PlatformId,
  ): Promise<BrowserWorkerState> {
    return this.workerPool.recheckBrowserService(clientId, serviceId);
  }

  public focusBrowserTab(clientId: string, tabId: number): Promise<void> {
    return this.workerPool.focusBrowserTab(clientId, tabId);
  }

  public applyClusterFlowModel(
    req: ApplyClusterFlowModelRequest,
  ): Promise<ApplyClusterFlowModelResponse> {
    return this.workerPool.applyClusterFlowModel(req);
  }

  public setBrowserModelLock(
    clientId: string,
    modelId: FlowModelId | null,
    opts?: { applyNow?: boolean },
  ): Promise<BrowserWorkerState> {
    return this.workerPool.setBrowserModelLock(clientId, modelId, opts);
  }

  public setBrowserAlias(clientId: string, alias: string): Promise<BrowserWorkerState> {
    return this.workerPool.setBrowserAlias(clientId, alias);
  }

  public reloadBrowserExtensions(clientIds?: string[]): Promise<ReloadExtensionsResponse> {
    return this.workerPool.reloadBrowserExtensions(clientIds);
  }

  public getExtensionTargetInfo(): {
    expectedVersion: string;
    expectedBuildHash: string;
    extensionDir: string;
  } {
    return this.workerPool.getExtensionTargetInfo();
  }

  public getOutdatedClientIds(): string[] {
    return this.workerPool.getOutdatedClientIds();
  }

  public notifyExtensionUpdated(
    target: {
      version: string;
      buildHash: string;
      extensionDir: string;
    },
    options: { autoReload?: boolean } = {},
  ): Promise<void> {
    return this.workerPool.notifyExtensionUpdated(target, options);
  }

  public clearBrowserCooldown(clientId: string): Promise<BrowserWorkerState> {
    return this.workerPool.clearBrowserCooldown(clientId);
  }

  public reloadBrowserTab(
    clientId: string,
    options: ReloadBrowserTabRequest = {},
  ): Promise<ReloadBrowserTabResponse> {
    return this.workerPool.reloadBrowserTab(clientId, options);
  }

  public cleanupBrowserTabs(clientId: string): Promise<BridgeCleanupResult> {
    return this.workerPool.cleanupBrowserTabs(clientId);
  }

  public applyCalibration(req: ApplyCalibrationRequest): Promise<StudioSettings> {
    return this.workerPool.applyCalibration(req);
  }

  public getCalibrationSuggestions(): CreditCalibrationSuggestion[] {
    return this.workerPool.getCalibrationSuggestions();
  }

  public getBrowsers(): BrowserWorkerState[] {
    return this.workerPool.getBrowsers();
  }

  public getDebugState(
    options: { logLimit?: number; includeTabs?: boolean } = {},
  ): Promise<{
    timestamp: number;
    pid: number;
    extensionTarget: {
      expectedVersion: string;
      expectedBuildHash: string;
      extensionDir: string;
    };
    pipeline: PipelineRuntimeStatus;
    batchStatus: BatchWorkflowStatus;
    browsers: BrowserWorkerState[];
    tabsByClient: Record<string, unknown[]>;
    projects: VideoProject[];
    recentLogs: unknown[];
  }> {
    return this.workerPool.getDebugState(options);
  }

  public inspectBrowserTab(params: {
    clientId: string;
    tabId?: number;
    serviceId?: 'flow' | 'vids';
    captureScreenshot?: boolean;
  }): Promise<{
    ok: true;
    clientId: string;
    tabId: number;
    capturedAt: number;
    dom: unknown;
    screenshotBase64: string | null;
  }> {
    return this.workerPool.inspectBrowserTab(params);
  }

  public getPipelineStatus(): PipelineRuntimeStatus {
    return this.scheduler.getPipelineStatus();
  }

  public start(projectIds?: string[]): Promise<PipelineRuntimeStatus> {
    return this.scheduler.start(projectIds);
  }

  public stop(): Promise<PipelineRuntimeStatus> {
    return this.scheduler.stop();
  }

  public getBatchStatus(): BatchWorkflowStatus {
    return this.mediaBatch.getBatchStatus();
  }

  public startBatchRun(rawReq: BatchStartRequest = {}): Promise<BatchWorkflowStatus> {
    return this.mediaBatch.startBatchRun(rawReq);
  }

  public stopBatchRun(): Promise<BatchWorkflowStatus> {
    return this.mediaBatch.stopBatchRun();
  }

  public rerunSegment(
    projectId: string,
    segmentId: string,
    req: RerunSegmentRequest = {},
  ): Promise<{ project: VideoProject; pipeline: PipelineRuntimeStatus }> {
    return this.scheduler.rerunSegment(projectId, segmentId, req);
  }

  public async approveSegment(projectId: string, segmentId: string): Promise<VideoProject> {
    const pipelineStatus = this.scheduler.getPipelineStatus();
    const isActivelyScheduled =
      pipelineStatus.running &&
      (pipelineStatus.activeProjectIds.length === 0 ||
        pipelineStatus.activeProjectIds.includes(projectId));
    const projBefore = this.projectService.getProject(projectId);
    const hasInFlightInProject = Boolean(
      projBefore?.segments.some((s) => this.scheduler.hasInFlightSegment(s.id)),
    );
    const { project, segment } = await this.projectService.approveSegment(projectId, segmentId, {
      isProjectActivelyScheduled: isActivelyScheduled,
      hasInFlightInProject,
    });
    await this.segmentExecution.registerApprovedSegmentClip(projectId, segment);
    this.scheduler.broadcastPipelineStatus(true);
    return project;
  }

  public retryFailedSegments(
    projectId: string,
    options: { startImmediately?: boolean } = {},
  ): Promise<VideoProject> {
    return this.scheduler.retryFailedSegments(projectId, options);
  }

  public claimBrowserClipsForProject(
    projectId: string,
    options: { clientIds?: string[]; silent?: boolean } = {},
  ): Promise<ClaimBrowserClipsResponse> {
    return this.segmentExecution.claimBrowserClipsForProject(projectId, options);
  }

  public concatProject(
    projectId: string,
    options: { allowPartial?: boolean; autoTrimSilence?: boolean } = {},
  ): Promise<VideoProject> {
    return this.mediaBatch.concatProject(projectId, options);
  }

  public getSegmentAudioAnalysis(
    projectId: string,
    segmentId: string,
  ): Promise<SegmentAudioAnalysisResponse> {
    return this.mediaBatch.getSegmentAudioAnalysis(projectId, segmentId);
  }

  public autoTrimProjectSilence(
    projectId: string,
    options: { segmentIds?: string[]; overwriteManual?: boolean } = {},
  ): Promise<AutoTrimSilenceResponse> {
    return this.mediaBatch.autoTrimProjectSilence(projectId, options);
  }

  public alignProjectSubtitles(
    projectId: string,
    options: { presetId?: string; forceOverwrite?: boolean; auto?: boolean } = {},
  ): Promise<VideoProject> {
    return this.mediaBatch.alignProjectSubtitles(projectId, options);
  }

  public getProjectFinalWaveform(projectId: string): Promise<WaveformPeaksPayload> {
    return this.mediaBatch.getProjectFinalWaveform(projectId);
  }

  public updateProjectSubtitles(
    projectId: string,
    req: UpdateProjectSubtitlesRequest,
  ): Promise<VideoProject> {
    return this.mediaBatch.updateProjectSubtitles(projectId, req);
  }

  public exportProjectSrt(projectId: string): Promise<ExportProjectSrtResponse> {
    return this.mediaBatch.exportProjectSrt(projectId);
  }

  public async shutdown(): Promise<void> {
    if (this.shutdownComplete) return;
    this.shutdownComplete = true;

    await this.mediaBatch.shutdown();
    this.segmentExecution.clearAllAutoClaimTimers();
    await this.scheduler.shutdown();

    this.wsGateway.off('clientConnected', this.boundOnConnected);
    this.wsGateway.off('clientUpdated', this.boundOnUpdated);
    this.wsGateway.off('clientHeartbeat', this.boundOnHeartbeat);
    this.wsGateway.off('clientDisconnected', this.boundOnDisconnected);
    this.wsGateway.off('tabRemoved', this.boundOnTabRemoved);

    if (this.projectService.getSettings().closeTempTabsOnFinish) {
      await this.wsGateway.cleanupAllClients(true).catch(() => undefined);
    }
  }
}
