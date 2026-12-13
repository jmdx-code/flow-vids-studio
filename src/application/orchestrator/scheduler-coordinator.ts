import { AccountCreditLedger, normalizeEmail } from '../../domain/credit-ledger.js';
import { planFlowTaskExecution, type FlowPolicyContextInput } from '../../domain/execution-planner.js';
import {
  computeQueuedSegmentIds,
  isSegmentActiveStatus,
  reconcileProjectStatus,
} from '../../domain/pipeline-state-machine.js';
import {
  canWorkerClaimTask,
  hasIdleEligibleVidsWorker,
  selectBestSegmentForWorker,
  type FlowClusterPolicyContext,
  type SchedulableTask,
} from '../../domain/scheduler-rules.js';
import type { WsGateway } from '../../infrastructure/bridge/ws-gateway.js';
import type {
  ClaimBrowserClipsResponse,
  PipelineRuntimeStatus,
  RerunSegmentRequest,
} from '../../shared/api-contract.js';
import { SSE_EVENTS, WORKER_LEASE_TIMEOUT_MS } from '../../shared/ipc-channels.js';
import {
  estimateGenerationCredits,
  findModelSpec,
  type FlowModelId,
  type ModelId,
  type PlatformId,
} from '../../shared/platform-models.js';
import type { BrowserWorkerState, StudioSettings, VideoProject, VideoSegment } from '../../shared/types.js';
import type { StudioEventHub } from '../event-hub.js';
import { ServiceHttpError, type ProjectService } from '../project-service.js';
import {
  DEFAULT_WATCHDOG_INTERVAL_MS,
  type InFlightTaskHandle,
  type LaunchSegmentTaskParams,
} from './orchestrator-types.js';

export interface SchedulerCoordinatorDeps {
  projectService: ProjectService;
  wsGateway: WsGateway;
  eventHub: StudioEventHub;
  ledger: AccountCreditLedger;
  watchdogIntervalMs?: number;
  flowLaunchStaggerMs?: number;
  canaryProveDelayMs?: number;
  isShutdown: () => boolean;
  isBatchActive: () => boolean;
  notifyBatchWaiters: () => void;
  maybeFinalizeProject: (projectId: string) => Promise<void>;
  getPostProcessingCount: () => number;
  isProjectPostProcessing: (projectId: string) => boolean;
  claimBrowserClipsForProject: (
    projectId: string,
    options?: { clientIds?: string[]; silent?: boolean },
  ) => Promise<ClaimBrowserClipsResponse>;
  clearSegmentClipFingerprint: (projectId: string, segmentId: string) => void;
  clearSegmentTransientState: (segmentId: string) => void;
  rejectRetainedNeedsCheckClip?: (project: VideoProject, segment: VideoSegment) => Promise<void>;
  launchSegmentTask: (params: LaunchSegmentTaskParams) => void;
  syncWorkerState: (worker: BrowserWorkerState, now?: number) => void;
  syncAllWorkersAndBroadcast: () => void;
  getBrowsers: () => BrowserWorkerState[];
  getWorkersSnapshot: () => BrowserWorkerState[];
  getFlowClusterPolicy: (settings?: StudioSettings) => FlowClusterPolicyContext;
  isClientProbing: (clientId: string) => boolean;
  getProbingCount: () => number;
  probeWorkerAccount: (clientId: string, force?: boolean) => Promise<BrowserWorkerState | null>;
}

export class SchedulerCoordinator {
  private readonly projectService: ProjectService;
  private readonly wsGateway: WsGateway;
  private readonly eventHub: StudioEventHub;
  private readonly ledger: AccountCreditLedger;
  private readonly deps: SchedulerCoordinatorDeps;
  private readonly watchdogIntervalMs: number;
  private readonly flowLaunchStaggerMs: number;
  private readonly canaryProveDelayMs: number;

  private running = false;
  private stopping = false;
  private dispatchPause: 'verification' | 'fault' | null = null;

  public pauseForVerification(): void {
    if (!this.running || this.stopping || this.dispatchPause) return;
    this.dispatchPause = 'verification';
    this.clearStaggerTimer();
    this.broadcastPipelineStatus(true);
    this.triggerScheduleTick();
  }

  private checkDispatchAllowed(): void {
    if (this.stopping) {
      throw new ServiceHttpError(409, 'PIPELINE_STOPPING', '队列正在停止，请等待在途任务结束');
    }
    if (this.dispatchPause === 'fault') {
      throw new ServiceHttpError(409, 'DISPATCH_PAUSED', '调度异常，正在等待已提交任务结束');
    }
    if (this.dispatchPause === 'verification') {
      throw new ServiceHttpError(409, 'VERIFICATION_REQUIRED', '安全验证已暂停派发，请等待在途任务结束后再手动恢复');
    }
  }
  private startedAt: number | null = null;
  private activeProjectIds: string[] = [];
  private activeSegmentIds = new Set<string>();
  private readonly inFlightBySegment = new Map<string, InFlightTaskHandle>();
  private readonly inFlightByClient = new Map<string, Set<string>>();
  private readonly activeCanaryKeys = new Map<
    string,
    { projectId: string; segmentId: string; submittedAt: number | null }
  >();
  private readonly provenCanaryKeys = new Set<string>();
  private readonly canaryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private staggerTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly flowRestUntil = new Map<string, number>();
  private staggerDueAt = 0;
  private lastFlowLaunchAt = 0;
  private scheduling = false;
  private scheduleQueued = false;
  private lastCooldownWaitNoticeAt = 0;
  private stalledSince: number | null = null;
  private lastBroadcastPipelineSig = '';

  public constructor(deps: SchedulerCoordinatorDeps) {
    this.deps = deps;
    this.projectService = deps.projectService;
    this.wsGateway = deps.wsGateway;
    this.eventHub = deps.eventHub;
    this.ledger = deps.ledger;
    this.watchdogIntervalMs = Math.max(
      100,
      deps.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS,
    );
    this.flowLaunchStaggerMs = Math.max(0, deps.flowLaunchStaggerMs ?? 0);
    this.canaryProveDelayMs = Math.max(0, deps.canaryProveDelayMs ?? 5_000);
  }

  public isRunning(): boolean {
    return this.running;
  }

  public isStopping(): boolean {
    return this.stopping;
  }

  public getActiveProjectIds(): string[] {
    return [...this.activeProjectIds];
  }

  public getInFlightCount(clientId?: string): number {
    if (clientId !== undefined) {
      return this.inFlightByClient.get(clientId)?.size ?? 0;
    }
    return this.inFlightBySegment.size;
  }

  public hasInFlightSegment(segmentId: string): boolean {
    return this.inFlightBySegment.has(segmentId);
  }

  public hasConcurrentFlowActive(
    segmentId: string,
    clientId: string,
    normalizedEmail: string,
  ): boolean {
    for (const [otherSegId, handle] of this.inFlightBySegment.entries()) {
      if (otherSegId === segmentId) continue;
      if (handle.clientId === clientId) return true;
      if (normalizedEmail && normalizeEmail(handle.email) === normalizedEmail) {
        return true;
      }
    }
    return false;
  }

  public registerInFlightTask(handle: InFlightTaskHandle): void {
    this.stalledSince = null;
    const clientSet = this.inFlightByClient.get(handle.clientId) ?? new Set<string>();
    clientSet.add(handle.segmentId);
    this.inFlightByClient.set(handle.clientId, clientSet);
    this.inFlightBySegment.set(handle.segmentId, handle);
  }

  public unregisterInFlightTask(segmentId: string, clientId: string): boolean {
    if (this.inFlightBySegment.get(segmentId)?.effectivePlatform === 'flow') {
      const seconds = this.projectService.getSettings().flowRestSeconds ?? 0;
      if (seconds > 0) this.flowRestUntil.set(clientId, Date.now() + seconds * 1000);
      else this.flowRestUntil.delete(clientId);
    }
    this.inFlightBySegment.delete(segmentId);
    // A rejected download or a missing submit callback must not strand siblings.
    this.clearCanaryForSegment(segmentId);
    const set = this.inFlightByClient.get(clientId);
    if (set) {
      set.delete(segmentId);
      if (set.size === 0) {
        this.inFlightByClient.delete(clientId);
        return true;
      }
    }
    return false;
  }

  public abortInFlightForClient(clientId: string): void {
    const activeSegIds = this.inFlightByClient.get(clientId);
    if (!activeSegIds) return;
    for (const segId of Array.from(activeSegIds)) {
      const handle = this.inFlightBySegment.get(segId);
      if (handle) {
        handle.abortController.abort('client_disconnected');
      }
    }
  }

  public getPipelineStatus(): PipelineRuntimeStatus {
    const projects = this.projectService.listProjects();
    const activeSet = new Set(this.activeProjectIds);
    const scopeProjects =
      this.running && activeSet.size > 0
        ? projects.filter((p) => activeSet.has(p.id))
        : projects.filter((p) => p.selected);

    let totalPendingSegments = 0;
    let totalActiveSegments = 0;
    let totalReadySegments = 0;
    let totalFailedSegments = 0;

    for (const proj of scopeProjects) {
      for (const seg of proj.segments) {
        if (seg.status === 'pending') totalPendingSegments += 1;
        else if (isSegmentActiveStatus(seg.status)) totalActiveSegments += 1;
        else if (seg.status === 'ready') totalReadySegments += 1;
        else if (seg.status === 'failed' || seg.status === 'needs_check') totalFailedSegments += 1;
      }
    }

    const browsers = this.deps.getBrowsers();
    let totalOnlineBrowsers = 0;
    const seenEmails = new Set<string>();
    let totalAvailableCredits = 0;

    for (const b of browsers) {
      if (b.visualState === 'offline' || !b.online) continue;
      totalOnlineBrowsers += 1;
      const flowCapable = b.supportsTabWorkers
        ? b.services.flow.enabled || b.creditsBalance !== null
        : b.pageMode === 'flow';
      if (flowCapable) {
        const key = normalizeEmail(b.email);
        if (key && !seenEmails.has(key)) {
          seenEmails.add(key);
          const avail = this.ledger.getAvailableCredits(key);
          if (avail !== null) {
            totalAvailableCredits += avail;
          }
        }
      }
    }

    const queuedSegmentIds = this.dispatchPause ? [] : computeQueuedSegmentIds({
      projects,
      running: this.running,
      stopping: this.stopping,
      activeProjectIds: this.activeProjectIds,
      activeSegmentIds: this.activeSegmentIds,
      inFlightSegmentIds: new Set(this.inFlightBySegment.keys()),
    });
    const inFlightSegmentIds = Array.from(this.inFlightBySegment.keys());

    return {
      running: this.running,
      stopping: this.stopping,
      activeProjectIds: [...this.activeProjectIds],
      activeSegmentIds: Array.from(this.activeSegmentIds),
      queuedSegmentIds,
      inFlightSegmentIds,
      totalPendingSegments: this.running ? queuedSegmentIds.length : totalPendingSegments,
      totalActiveSegments,
      totalReadySegments,
      totalFailedSegments,
      totalOnlineBrowsers,
      totalAvailableCredits,
      startedAt: this.startedAt,
    };
  }

  public broadcastPipelineStatus(force = false): void {
    if (this.deps.isShutdown()) return;
    const status = this.getPipelineStatus();
    const sig = [
      status.running ? 1 : 0,
      status.stopping ? 1 : 0,
      status.totalPendingSegments,
      status.totalActiveSegments,
      status.totalReadySegments,
      status.totalFailedSegments,
      status.totalOnlineBrowsers,
      status.totalAvailableCredits,
      (status.activeSegmentIds ?? []).join(','),
      (status.queuedSegmentIds ?? []).join(','),
      (status.inFlightSegmentIds ?? []).join(','),
    ].join('|');
    if (!force && sig === this.lastBroadcastPipelineSig) return;
    this.lastBroadcastPipelineSig = sig;
    this.eventHub.broadcast(SSE_EVENTS.pipelineStatus, status);
  }

  public async start(projectIds?: string[]): Promise<PipelineRuntimeStatus> {
    if (this.deps.isShutdown()) {
      throw new ServiceHttpError(400, 'ORCHESTRATOR_SHUTDOWN', 'Orchestrator has been shut down');
    }
    if (this.deps.isBatchActive()) {
      throw new ServiceHttpError(
        409,
        'BATCH_OR_PIPELINE_ACTIVE',
        '一键批量任务正在运行中，请等待完成或先停止',
      );
    }
    return this.startPipelineInternal(projectIds);
  }

  public async startPipelineInternal(projectIds?: string[]): Promise<PipelineRuntimeStatus> {
    if (this.deps.isShutdown()) {
      throw new ServiceHttpError(400, 'ORCHESTRATOR_SHUTDOWN', 'Orchestrator has been shut down');
    }

    this.checkDispatchAllowed();
    const allProjects = this.projectService.listProjects();
    let targetIds: string[];
    if (Array.isArray(projectIds) && projectIds.length > 0) {
      const idSet = new Set(projectIds);
      targetIds = allProjects.filter((p) => idSet.has(p.id)).map((p) => p.id);
    } else {
      targetIds = allProjects
        .filter((p) => p.selected && p.segments.length > 0)
        .map((p) => p.id);
    }

    if (targetIds.length === 0) return this.getPipelineStatus();
    // Adding a project must not strand existing jobs or broaden a single-segment rerun.
    if (this.running) {
      this.activeProjectIds = [...new Set([...this.activeProjectIds, ...targetIds])];
      if (this.activeSegmentIds.size > 0) {
        for (const project of allProjects) {
          if (!targetIds.includes(project.id)) continue;
          for (const segment of project.segments) this.activeSegmentIds.add(segment.id);
        }
      }
    } else {
      this.activeProjectIds = targetIds;
      this.activeSegmentIds.clear();
      this.stalledSince = null;
      this.running = true;
      this.startedAt = Date.now();
    }

    for (const pid of targetIds) {
      if (this.deps.isShutdown() || !this.running || this.stopping || this.dispatchPause) return this.getPipelineStatus();
      const proj = this.projectService.getProject(pid);
      if (
        proj &&
        proj.segments.some((s) => !s.videoPath && (s.status === 'needs_check' || s.status === 'failed'))
      ) {
        await this.deps.claimBrowserClipsForProject(pid, { silent: true }).catch(() => undefined);
      }
    }

    for (const pid of targetIds) {
      if (this.deps.isShutdown() || !this.running || this.stopping || this.dispatchPause) return this.getPipelineStatus();
      const proj = this.projectService.getProject(pid);
      if (proj && (proj.segments.some((s) => s.status === 'pending') ||
          (proj.status === 'failed' && proj.segments.every(s => s.status === 'ready' && s.videoPath)))) {
        await this.markRunning(proj);
      }
    }
    if (this.deps.isShutdown() || !this.running || this.stopping || this.dispatchPause) return this.getPipelineStatus();

    this.ensureWatchdog();
    this.deps.syncAllWorkersAndBroadcast();
    this.broadcastPipelineStatus(true);
    this.triggerScheduleTick();

    return this.getPipelineStatus();
  }

  public async stop(): Promise<PipelineRuntimeStatus> {
    if (!this.running && this.inFlightBySegment.size === 0) {
      return this.getPipelineStatus();
    }

    this.dispatchPause = null;
    this.stopping = true;
    this.running = false;
    this.stopWatchdog();
    this.clearStaggerTimer();
    this.clearAllCanaryTimers();
    this.activeCanaryKeys.clear();
    if (!this.deps.isShutdown()) {
      this.broadcastPipelineStatus(true);
    }

    const activeHandles = Array.from(this.inFlightBySegment.values());
    for (const handle of activeHandles) {
      handle.abortController.abort('pipeline_stop');
    }

    if (activeHandles.length > 0) {
      await Promise.race([
        Promise.allSettled(activeHandles.map((h) => h.promise)),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_200);
          timer.unref?.();
        }),
      ]);
    }

    await this.reconcileIdleProjects();

    this.stopping = false;
    this.startedAt = null;
    this.activeProjectIds = [];
    this.activeSegmentIds.clear();

    if (this.deps.isShutdown()) {
      this.deps.notifyBatchWaiters();
      return this.getPipelineStatus();
    }

    if (this.projectService.getSettings().closeTempTabsOnFinish) {
      await this.wsGateway.cleanupAllClients(true).catch(() => undefined);
    }

    if (this.deps.isShutdown()) {
      this.deps.notifyBatchWaiters();
      return this.getPipelineStatus();
    }

    this.deps.syncAllWorkersAndBroadcast();
    this.broadcastPipelineStatus(true);
    this.deps.notifyBatchWaiters();
    return this.getPipelineStatus();
  }

  public async shutdown(): Promise<void> {
    await this.stop().catch(() => undefined);
    this.stopWatchdog();
    this.clearStaggerTimer();
    this.clearAllCanaryTimers();
  }

  public async rerunSegment(
    projectId: string,
    segmentId: string,
    req: RerunSegmentRequest = {},
  ): Promise<{ project: VideoProject; pipeline: PipelineRuntimeStatus }> {
    if (this.deps.isShutdown()) {
      throw new ServiceHttpError(400, 'ORCHESTRATOR_SHUTDOWN', 'Orchestrator has been shut down');
    }
    this.checkDispatchAllowed();
    const beforeRerunProj = this.projectService.getProject(projectId);
    const beforeRerunSeg = beforeRerunProj?.segments.find((s) => s.id === segmentId);
    if (this.inFlightBySegment.has(segmentId) || (beforeRerunSeg && isSegmentActiveStatus(beforeRerunSeg.status))) {
      throw new ServiceHttpError(409, 'SEGMENT_BUSY', '该片段正在执行，请勿重复提交');
    }
    if (beforeRerunProj && beforeRerunSeg && beforeRerunSeg.status === 'needs_check') {
      await this.deps.rejectRetainedNeedsCheckClip?.(beforeRerunProj, beforeRerunSeg);
    }
    this.deps.clearSegmentClipFingerprint(projectId, segmentId);
    this.deps.clearSegmentTransientState(segmentId);
    const { project } = await this.projectService.prepareSegmentRerun(projectId, segmentId, req);

    if (req.startImmediately !== false) {
      this.checkDispatchAllowed();
      if (this.running && !this.stopping) {
        if (this.activeSegmentIds.size === 0) {
          const snapshotted = new Set<string>();
          const scopeProjectIds =
            this.activeProjectIds.length > 0
              ? this.activeProjectIds
              : this.projectService
                  .listProjects()
                  .filter((p) => p.selected)
                  .map((p) => p.id);
          for (const pid of scopeProjectIds) {
            if (pid === projectId && !this.activeProjectIds.includes(projectId)) continue;
            const existingProj = this.projectService.getProject(pid);
            if (!existingProj) continue;
            for (const s of existingProj.segments) {
              if (
                s.status === 'pending' ||
                isSegmentActiveStatus(s.status) ||
                this.inFlightBySegment.has(s.id)
              ) {
                snapshotted.add(s.id);
              }
            }
          }
          snapshotted.add(segmentId);
          this.activeSegmentIds = snapshotted;
        } else {
          this.activeSegmentIds.add(segmentId);
        }
        if (!this.activeProjectIds.includes(projectId)) {
          this.activeProjectIds = [...this.activeProjectIds, projectId];
        }
        const savedRunning = await this.markRunning(project);
        this.ensureWatchdog();
        this.deps.syncAllWorkersAndBroadcast();
        this.broadcastPipelineStatus(true);
        this.triggerScheduleTick();
        return { project: savedRunning, pipeline: this.getPipelineStatus() };
      }

      this.activeProjectIds = [projectId];
      this.activeSegmentIds = new Set([segmentId]);
      this.stalledSince = null;
      this.running = true;
      this.stopping = false;
      this.startedAt = Date.now();

      const savedRunning = await this.markRunning(project);
      this.ensureWatchdog();
      this.deps.syncAllWorkersAndBroadcast();
      this.broadcastPipelineStatus(true);
      this.triggerScheduleTick();
      return { project: savedRunning, pipeline: this.getPipelineStatus() };
    }

    return { project, pipeline: this.getPipelineStatus() };
  }

  public async retryFailedSegments(
    projectId: string,
    options: { startImmediately?: boolean } = {},
  ): Promise<VideoProject> {
    if (this.deps.isShutdown()) {
      throw new ServiceHttpError(400, 'ORCHESTRATOR_SHUTDOWN', 'Orchestrator has been shut down');
    }

    this.checkDispatchAllowed();
    let beforeProj = this.projectService.getProject(projectId);
    if (beforeProj?.segments.some(s => s.awaitingClaim)) {
      await this.deps.claimBrowserClipsForProject(projectId, { silent: true }).catch(() => undefined);
      beforeProj = this.projectService.getProject(projectId);
      if (beforeProj?.segments.some(s => s.awaitingClaim)) {
        this.eventHub.emitNotice('warn', '有片段可能已提交，已跳过批量重试。请先认领，确认没有成片后可单独重跑。');
      }
    }
    if (beforeProj) {
      for (const seg of beforeProj.segments) {
        if (seg.status === 'needs_check' && !seg.awaitingClaim) {
          await this.deps.rejectRetainedNeedsCheckClip?.(beforeProj, seg);
        }
      }
    }
    const affectedIds = new Set<string>(
      (beforeProj?.segments ?? [])
        .filter((s) => !s.awaitingClaim && (s.status === 'failed' || s.status === 'needs_check' || s.status === 'pending'))
        .map((s) => s.id),
    );

    const updated = await this.projectService.retryFailedSegments(projectId, { preserveSubmitted: true });
    for (const seg of updated.segments) {
      if (seg.status === 'pending' || affectedIds.has(seg.id)) {
        this.deps.clearSegmentClipFingerprint(projectId, seg.id);
        this.deps.clearSegmentTransientState(seg.id);
      }
    }

    const pendingIds = updated.segments.filter((s) => s.status === 'pending').map((s) => s.id);
    if (options.startImmediately !== false && pendingIds.length > 0) {
      this.checkDispatchAllowed();
      if (this.running && !this.stopping) {
        if (!this.activeProjectIds.includes(projectId)) {
          this.activeProjectIds = [...this.activeProjectIds, projectId];
        }
        if (this.activeSegmentIds.size > 0) {
          for (const segId of pendingIds) {
            this.activeSegmentIds.add(segId);
          }
        }
        const savedRunning = await this.markRunning(updated);
        this.ensureWatchdog();
        this.deps.syncAllWorkersAndBroadcast();
        this.broadcastPipelineStatus(true);
        this.triggerScheduleTick();
        return savedRunning;
      }

      if (!this.deps.isBatchActive()) {
        await this.start([projectId]);
        return this.projectService.getProject(projectId) ?? updated;
      }
    }

    return updated;
  }

  public ensureWatchdog(): void {
    if (this.watchdogTimer !== null) return;
    this.watchdogTimer = setInterval(() => {
      if (!this.running || this.stopping) {
        this.stopWatchdog();
        return;
      }
      this.triggerScheduleTick();
    }, this.watchdogIntervalMs);
    this.watchdogTimer.unref?.();
  }

  public stopWatchdog(): void {
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  public clearAllCanaryTimers(): void {
    for (const timer of this.canaryTimers.values()) {
      clearTimeout(timer);
    }
    this.canaryTimers.clear();
  }

  public getCanaryKeysForTask(
    project: VideoProject,
    task: SchedulableTask,
    workersSnapshot?: ReadonlyArray<BrowserWorkerState>,
  ): string[] {
    if (task.platform !== 'flow') return [];
    if (this.wsGateway.listClients().length <= 1) return [];

    const pool = workersSnapshot ?? this.deps.getWorkersSnapshot();
    let flowWorkerCount = 0;
    for (const w of pool) {
      if (!w.online || w.visualState === 'offline') continue;
      const flowCapable = w.supportsTabWorkers
        ? w.services.flow.status === 'ready' || w.services.flow.enabled
        : w.pageMode === 'flow';
      if (flowCapable) {
        flowWorkerCount += 1;
        if (flowWorkerCount > 1) break;
      }
    }
    if (flowWorkerCount <= 1) return [];

    const keys: string[] = [];
    if (!project.segments.some((s) => s.status === 'ready')) {
      const projKey = `proj:${project.id}`;
      if (!this.provenCanaryKeys.has(projKey)) {
        keys.push(projKey);
      }
    }
    if (task.startAssetSha256) {
      const assetKey = `asset:${task.startAssetSha256}`;
      if (!this.provenCanaryKeys.has(assetKey)) {
        keys.push(assetKey);
      }
    }
    return keys;
  }

  public registerActiveCanary(
    projectId: string,
    segmentId: string,
    keys: ReadonlyArray<string>,
  ): void {
    for (const key of keys) {
      if (!this.provenCanaryKeys.has(key) && !this.activeCanaryKeys.has(key)) {
        this.activeCanaryKeys.set(key, {
          projectId,
          segmentId,
          submittedAt: null,
        });
      }
    }
  }

  public markCanarySegmentSubmitted(segmentId: string): void {
    const now = Date.now();
    for (const [key, entry] of this.activeCanaryKeys.entries()) {
      if (entry.segmentId !== segmentId) continue;
      entry.submittedAt = now;
      if (this.canaryTimers.has(key)) continue;
      const timer = setTimeout(() => {
        this.canaryTimers.delete(key);
        const current = this.activeCanaryKeys.get(key);
        if (!current || current.segmentId !== segmentId) return;
        const proj = this.projectService.getProject(current.projectId);
        const seg = proj?.segments.find((s) => s.id === segmentId);
        if (seg && (seg.status === 'failed' || seg.status === 'needs_check')) {
          this.activeCanaryKeys.delete(key);
          return;
        }
        this.provenCanaryKeys.add(key);
        this.activeCanaryKeys.delete(key);
        if (this.running && !this.stopping) {
          this.triggerScheduleTick();
        }
      }, this.canaryProveDelayMs);
      timer.unref?.();
      this.canaryTimers.set(key, timer);
    }
  }

  public promoteCanaryForSegment(
    projectId: string,
    segmentId: string,
    startAssetSha256?: string | null,
  ): void {
    this.provenCanaryKeys.add(`proj:${projectId}`);
    if (startAssetSha256) {
      this.provenCanaryKeys.add(`asset:${startAssetSha256}`);
    }
    for (const [key, entry] of Array.from(this.activeCanaryKeys.entries())) {
      if (entry.segmentId === segmentId) {
        this.provenCanaryKeys.add(key);
        this.activeCanaryKeys.delete(key);
        const timer = this.canaryTimers.get(key);
        if (timer) {
          clearTimeout(timer);
          this.canaryTimers.delete(key);
        }
      }
    }
  }

  public clearCanaryForSegment(segmentId: string): void {
    for (const [key, entry] of Array.from(this.activeCanaryKeys.entries())) {
      if (entry.segmentId === segmentId) {
        this.activeCanaryKeys.delete(key);
        const timer = this.canaryTimers.get(key);
        if (timer) {
          clearTimeout(timer);
          this.canaryTimers.delete(key);
        }
      }
    }
  }

  private wakeForNextFlowSlot(dueAt: number): void {
    if (this.staggerTimer && this.staggerDueAt <= dueAt) return;
    this.clearStaggerTimer();
    this.staggerDueAt = dueAt;
    this.staggerTimer = setTimeout(() => {
      this.staggerTimer = null;
      if (this.running && !this.stopping) this.triggerScheduleTick();
    }, Math.max(100, dueAt - Date.now()));
    this.staggerTimer.unref?.();
  }

  public clearStaggerTimer(): void {
    if (this.staggerTimer !== null) {
      clearTimeout(this.staggerTimer);
      this.staggerTimer = null;
    }
  }

  public triggerScheduleTick(): void {
    if (this.deps.isShutdown()) return;
    if (this.scheduling) {
      this.scheduleQueued = true;
      return;
    }
    this.scheduling = true;
    queueMicrotask(() => {
      void this.runScheduleTick().catch(error => this.handleDispatchError(error)).finally(() => {
        this.scheduling = false;
        if (this.scheduleQueued && !this.deps.isShutdown()) {
          this.scheduleQueued = false;
          this.triggerScheduleTick();
        }
      });
    });
  }

  public buildPendingCandidates(): SchedulableTask[] {
    const settings = this.projectService.getSettings();
    const activeSet = new Set(this.activeProjectIds);
    const projects = this.projectService.listProjects();
    const candidates: SchedulableTask[] = [];

    for (const project of projects) {
      if (activeSet.size > 0 && !activeSet.has(project.id)) continue;
      if (activeSet.size === 0 && !project.selected) continue;

      const modelSpec = findModelSpec(project.modelId, settings.modelSpecs);
      const assetById = new Map(project.assets.map((a) => [a.id, a]));

      for (const segment of project.segments) {
        if (segment.status !== 'pending') continue;
        if (this.activeSegmentIds.size > 0 && !this.activeSegmentIds.has(segment.id)) continue;
        if (this.inFlightBySegment.has(segment.id)) continue;

        const startAsset = segment.startAssetId ? assetById.get(segment.startAssetId) : undefined;
        const endAsset = segment.endAssetId ? assetById.get(segment.endAssetId) : undefined;

        candidates.push({
          segment,
          projectId: project.id,
          projectOrderIndex: project.orderIndex,
          platform: project.platform,
          modelSpec,
          resolution: project.resolution,
          outputsPerPrompt: project.outputsPerPrompt,
          estimatedCredits: segment.estimatedCredits,
          startAssetSha256: startAsset?.sha256 ?? null,
          endAssetSha256: endAsset?.sha256 ?? null,
        });
      }
    }

    return candidates;
  }

  public resolveFlowOverflowModel(settings: StudioSettings): ModelId {
    const primarySpec = findModelSpec(settings.flowPrimaryModelId, settings.modelSpecs);
    if (primarySpec.platform === 'flow') {
      return primarySpec.id;
    }
    const defaultSpec = findModelSpec(settings.defaultModelId, settings.modelSpecs);
    if (defaultSpec.platform === 'flow') {
      return defaultSpec.id;
    }
    return 'omni_1_2_flash';
  }

  private async markRunning(project: VideoProject): Promise<VideoProject> {
    try {
      return await this.projectService.saveProject({
        ...project, status: 'running', error: null, updatedAt: Date.now(),
      }, true, 'statusOnly');
    } catch (error) {
      await this.handleDispatchError(error);
      throw error;
    }
  }

  private async handleDispatchError(error: unknown): Promise<void> {
    if (this.deps.isShutdown() || this.stopping) return;
    const message = error instanceof Error ? error.message : String(error);
    this.eventHub.emitNotice('error', '调度出错，已暂停派发：' + message);
    if (!this.running) {
      this.broadcastPipelineStatus(true);
      this.deps.notifyBatchWaiters();
      return;
    }
    this.dispatchPause ??= 'fault';
    if (this.inFlightBySegment.size || this.deps.getPostProcessingCount()) {
      this.ensureWatchdog();
      this.broadcastPipelineStatus(true);
      return;
    }
    try {
      await this.pausePendingWork([], this.dispatchPause === 'verification');
    } catch (recoveryError) {
      // The persistence layer itself can be unavailable. Still release the visible queue.
      this.broadcastPipelineStatus(true);
      this.deps.notifyBatchWaiters();
      this.eventHub.emitNotice('error', '项目状态保存失败：' + String(recoveryError));
    }
  }

  private async reconcileIdleProjects(
    affectedProjectIds = new Set(this.activeProjectIds),
    verification?: boolean,
  ): Promise<void> {
    // Sweep orphan statuses too, including projects that were dropped by older versions.
    for (const project of this.projectService.listProjects()) {
      if (project.status === 'running') affectedProjectIds.add(project.id);
    }
    for (const pid of affectedProjectIds) {
      if (this.running) return;
      const p = this.projectService.getProject(pid);
      if (!p) continue;
      const retryingSegs = p.segments.filter(
        (s) => (verification !== undefined || s.qaFallback) && s.status === 'pending' && s.speechQaStatus === 'retrying',
      );
      for (const retryingSeg of retryingSegs) {
        await this.projectService.updateSegmentState(
          pid,
          retryingSeg.id,
          (cur) => cur.status !== 'pending' || cur.speechQaStatus !== 'retrying' ? cur : ({
            ...cur,
            status: 'needs_check',
            progress: 100,
            speechQaStatus: 'failed',
            failoverNote: null,
            error: verification
              ? '安全验证已暂停自动质检重跑，请在浏览器检查后手动恢复'
              : '在线单账号可用积分不足或服务/模型不可用，自动质检重跑已暂停（请补充积分或切换模型后手动重跑，或点击「认领成片」找回浏览器已有视频）',
            updatedAt: Date.now(),
          }),
          { broadcastProject: true },
        );
        if (this.running) return;
      }
      const refreshed = this.projectService.getProject(pid);
      if (refreshed && (refreshed.status === 'running' || retryingSegs.length > 0)) {
        const targetStatus = reconcileProjectStatus(refreshed, {
          isProjectActivelyScheduled: false,
          hasInFlightInProject: false,
          isPostProcessing: this.deps.isProjectPostProcessing(pid),
        });
        if (refreshed.status !== targetStatus && refreshed.status !== 'done') {
          await this.projectService.saveProject({
            ...refreshed,
            status: targetStatus,
            updatedAt: Date.now(),
          }, true, 'statusOnly');
        }
      }
    }
  }

  private async pausePendingWork(candidates: SchedulableTask[], verification: boolean, notice?: string): Promise<void> {
    const affectedProjectIds = new Set<string>([
      ...this.activeProjectIds,
      ...candidates.map((c) => c.projectId),
    ]);
    this.activeSegmentIds.clear();
    this.activeProjectIds = [];
    this.running = false;
    this.dispatchPause = null;
    this.startedAt = null;
    this.stopWatchdog();
    this.clearStaggerTimer();
    this.clearAllCanaryTimers();
    this.activeCanaryKeys.clear();
    this.stopping = true;
    try {
      await this.reconcileIdleProjects(affectedProjectIds, verification);
    } finally {
      this.stopping = false;
    }
    if (this.deps.isShutdown()) return;
    this.deps.syncAllWorkersAndBroadcast();
    this.broadcastPipelineStatus(true);
    this.deps.notifyBatchWaiters();
    if (notice) this.eventHub.emitNotice('warn', notice);
  }

  public async runScheduleTick(): Promise<void> {
    if (this.deps.isShutdown() || !this.running || this.stopping) return;

    const now = Date.now();
    const settings = this.projectService.getSettings();
    const candidates = this.buildPendingCandidates();

    // Drain already dispatched jobs without aborting downloads or moving work
    // to a different account in response to a verification challenge.
    if (this.dispatchPause) {
      if (this.inFlightBySegment.size === 0 && this.deps.getPostProcessingCount() === 0) {
        await this.pausePendingWork(candidates, this.dispatchPause === 'verification');
      }
      return;
    }
    const allWorkersSnapshot = this.deps.getWorkersSnapshot();
    for (const worker of allWorkersSnapshot) {
      this.deps.syncWorkerState(worker, now);
    }

    if (candidates.length === 0) {
      // Check if any active projects need auto-finalization, or if entire pipeline is finished.
      for (const pid of this.activeProjectIds) {
        await this.deps.maybeFinalizeProject(pid);
        if (this.deps.isShutdown() || !this.running || this.stopping || this.dispatchPause) return;
      }

      if (
        this.inFlightBySegment.size === 0 &&
        this.deps.getPostProcessingCount() === 0 &&
        this.buildPendingCandidates().length === 0
      ) {
        this.activeSegmentIds.clear();
        this.activeProjectIds = [];
        this.running = false;
        this.startedAt = null;
        this.stopWatchdog();

        await this.reconcileIdleProjects();
        if (this.deps.isShutdown() || this.running) return;
        if (settings.closeTempTabsOnFinish) {
          await this.wsGateway.cleanupAllClients(true).catch(() => undefined);
        }
        if (this.deps.isShutdown()) return;
        this.deps.syncAllWorkersAndBroadcast();
        this.broadcastPipelineStatus(true);
        this.deps.notifyBatchWaiters();
      }
      return;
    }

    const flowPolicy = this.deps.getFlowClusterPolicy(settings);
    const overflowModelId = this.resolveFlowOverflowModel(settings);
    const overflowSpec = findModelSpec(overflowModelId, settings.modelSpecs);
    const overflowCost = estimateGenerationCredits({
      modelId: overflowModelId,
      resolution: settings.defaultResolution,
      durationSec: overflowSpec.defaultDurationSec,
      outputsPerPrompt: 1,
      customSpecs: settings.modelSpecs,
    });

    const claimedSegmentIds = new Set<string>();
    let browsersChanged = false;
    let anyNeedsBalanceProbe = false;
    let waitingForSlot = false;

    for (const worker of allWorkersSnapshot) {
      if (worker.visualState === 'offline') continue;
      if (worker.activeSegmentId !== null) continue;
      if (this.deps.isClientProbing(worker.clientId)) continue;

      const isCanaryBlocked = (c: SchedulableTask): boolean => {
        if (c.platform !== 'flow') return false;
        const proj = this.projectService.getProject(c.projectId);
        if (!proj) return false;
        const canaryKeys = this.getCanaryKeysForTask(proj, c, allWorkersSnapshot);
        return canaryKeys.some((key) => {
          const active = this.activeCanaryKeys.get(key);
          return Boolean(active && active.segmentId !== c.segment.id);
        });
      };

      const remainingCandidates = candidates.filter(
        (c) => !claimedSegmentIds.has(c.segment.id) && !isCanaryBlocked(c),
      );
      if (remainingCandidates.length === 0) break;

      const prevVisual = worker.visualState;
      const selection = selectBestSegmentForWorker({
        worker,
        candidates: remainingCandidates,
        ledger: this.ledger,
        allWorkers: allWorkersSnapshot,
        allowVidsOverflowToFlow: settings.allowVidsOverflowToFlow,
        overflowModelId: overflowSpec.platform === 'flow' ? overflowSpec.id : 'omni_1_2_flash',
        overflowCreditsCost: overflowCost,
        flowPolicy,
        now,
        workerLeaseTimeoutMs: WORKER_LEASE_TIMEOUT_MS,
      });

      if (selection.task && selection.eligibility?.eligible) {
        const task = selection.task;
        const isOverflow = selection.eligibility.isVidsOverflow;
        const effectivePlatform: PlatformId = isOverflow ? 'flow' : task.platform;
        const project = this.projectService.getProject(task.projectId);
        if (!project) continue;

        const executionPlan =
          effectivePlatform === 'flow'
            ? (selection.eligibility.executionPlan ??
              planFlowTaskExecution({
                worker,
                task,
                flowPolicy: flowPolicy as FlowPolicyContextInput,
                isVidsOverflow: isOverflow,
                overflowModelId:
                  overflowSpec.platform === 'flow' ? overflowSpec.id : 'omni_1_2_flash',
                overflowCreditsCost: overflowCost,
              }))
            : null;
        if (executionPlan && !executionPlan.compatible) {
          continue;
        }

        const effectiveModelId: ModelId = executionPlan ? executionPlan.modelId : project.modelId;
        const effectiveFallbackModelId: FlowModelId | null = executionPlan
          ? executionPlan.fallbackModelId
          : null;
        const lockedModel = executionPlan ? executionPlan.lockedModel : false;
        const requireZeroCredits = executionPlan ? executionPlan.requireZeroCredits : false;
        const effectiveCost = executionPlan ? executionPlan.effectiveCost : 0;

        if (effectivePlatform === 'flow') {
          if (settings.flowManualSubmit &&
              [...this.inFlightBySegment.values()].some(h => h.effectivePlatform === 'flow')) continue;
          const nowMs = Date.now();
          const restUntil = this.flowRestUntil.get(worker.clientId) ?? 0;
          if (restUntil <= nowMs) this.flowRestUntil.delete(worker.clientId);
          const dueAt = Math.max(restUntil, this.lastFlowLaunchAt + this.flowLaunchStaggerMs);
          if (dueAt > nowMs) {
            waitingForSlot = true;
            this.wakeForNextFlowSlot(dueAt);
            continue;
          }
        }

        if (effectiveCost > 0) {
          const reserved = this.ledger.reserve(worker.email, task.segment.id, effectiveCost);
          if (!reserved) {
            // Silently skip depleted account with zero error alerts.
            worker.visualState = 'depleted_silent';
            if (prevVisual !== worker.visualState) {
              browsersChanged = true;
            }
            continue;
          }
        }

        claimedSegmentIds.add(task.segment.id);
        worker.activeSegmentId = task.segment.id;
        worker.activeProjectName = project.name;
        worker.activeSegmentLabel = `#${task.segment.segmentIndex + 1}`;
        worker.activeStage = 'claimed';
        worker.activeProgress = 0;
        worker.visualState = 'busy';
        worker.creditsReserved = this.ledger.getReservedCredits(worker.email);
        browsersChanged = true;

        if (effectivePlatform === 'flow') {
          this.lastFlowLaunchAt = Date.now();
          const canaryKeys = this.getCanaryKeysForTask(project, task, allWorkersSnapshot);
          this.registerActiveCanary(project.id, task.segment.id, canaryKeys);
        }
        try {
          this.deps.launchSegmentTask({
            project, segment: task.segment, worker, effectivePlatform, effectiveModelId,
            effectiveFallbackModelId, lockedModel, requireZeroCredits, effectiveCost,
            startAssetSha256: task.startAssetSha256,
            endAssetSha256: task.endAssetSha256,
          });
        } catch (error) {
          if (!this.inFlightBySegment.has(task.segment.id)) {
            this.ledger.release(worker.email, task.segment.id);
            this.clearCanaryForSegment(task.segment.id);
            worker.activeSegmentId = worker.activeProjectName = worker.activeSegmentLabel = null;
            worker.activeStage = null;
            worker.activeProgress = 0;
            this.deps.syncWorkerState(worker, Date.now());
          }
          throw error;
        }
      } else {
        // Update visual state silently (e.g. 'depleted_silent' or 'cooldown').
        worker.visualState = selection.workerVisualState;
        if (prevVisual !== worker.visualState) {
          browsersChanged = true;
        }
        if (selection.needsBalanceProbe && (worker.tabId !== null || worker.services.flow.tabId !== null)) {
          anyNeedsBalanceProbe = true;
          void this.deps.probeWorkerAccount(worker.clientId, false).catch(() => undefined);
        }
      }
    }

    if (
      candidates.length > 0 &&
      this.inFlightBySegment.size === 0 &&
      claimedSegmentIds.size === 0 &&
      this.deps.getPostProcessingCount() === 0 &&
      !waitingForSlot
    ) {
      // A discretionary second take must never keep the queue waiting for capacity.
      const optional = candidates.filter(({ segment }) => segment.qaFallback);
      if (optional.length) {
        for (const { projectId, segment } of optional) {
          await this.projectService.updateSegmentState(projectId, segment.id, cur =>
            cur.status === 'pending' && cur.qaFallback
              ? { ...cur, status: 'needs_check', error: '补跑不可用，原片备份缺失', speechQaStatus: 'failed' }
              : cur, { broadcastProject: true });
        }
        this.triggerScheduleTick();
        return;
      }
      const anyStartingService = allWorkersSnapshot.some(
        (w) =>
          w.online &&
          w.visualState !== 'offline' &&
          (w.services.flow.status === 'starting' || w.services.vids.status === 'starting'),
      );
      const waitingForProbe = anyStartingService || anyNeedsBalanceProbe || this.deps.getProbingCount() > 0;
      const unblockCheck = this.analyzeUnschedulableCandidates({
        candidates,
        workers: allWorkersSnapshot,
        allowVidsOverflowToFlow: settings.allowVidsOverflowToFlow,
        overflowModelId: overflowSpec.platform === 'flow' ? overflowSpec.id : 'omni_1_2_flash',
        overflowCost,
        flowPolicy,
        now,
      });
      if (!waitingForProbe && !unblockCheck.anyRunnableIgnoringCooldown) {
        await this.pausePendingWork(candidates, false,
          unblockCheck.blockedByModelCompatibility
            ? '当前无支持项目所选模型（如 Ultra 无限刷）的在线可用浏览器，流水线已自动暂停'
            : '所有在线浏览器均无足够积分或可用服务，流水线已自动暂停',
        );
        return;
      }
      if (unblockCheck.shortestCooldownMs !== null) {
        this.stalledSince = null;
        if (now - this.lastCooldownWaitNoticeAt >= 60_000) {
          this.lastCooldownWaitNoticeAt = now;
          const waitSec = Math.max(1, Math.ceil(unblockCheck.shortestCooldownMs / 1000));
          this.eventHub.emitNotice(
            'warn',
            `所有可用账号均在冷却中，约 ${waitSec} 秒后自动复检，服务可用后继续调度`,
          );
        }
      } else {
        // Bound a stuck startup/probe or stale busy state. Real cooldowns and
        // active downloads are tracked independently and never use this limit.
        this.stalledSince ??= now;
        if (now - this.stalledSince >= 75_000) {
          await this.pausePendingWork(candidates, false, waitingForProbe
            ? '浏览器服务或积分复检持续 75 秒未就绪，已暂停派发并保留待运行片段。请检查服务状态。'
            : '连续 75 秒未能派发且没有在途任务，队列已暂停，请检查浏览器连接。');
          return;
        }
      }
    } else {
      this.stalledSince = null;
    }

    if (browsersChanged) {
      this.eventHub.broadcast(SSE_EVENTS.browserPoolUpdated, {
        browsers: this.deps.getBrowsers(),
      });
    }
    this.broadcastPipelineStatus();
  }

  public analyzeUnschedulableCandidates(params: {
    candidates: ReadonlyArray<SchedulableTask>;
    workers: ReadonlyArray<BrowserWorkerState>;
    allowVidsOverflowToFlow: boolean;
    overflowModelId: FlowModelId;
    overflowCost: number;
    flowPolicy: FlowClusterPolicyContext;
    now: number;
  }): {
    anyRunnableIgnoringCooldown: boolean;
    shortestCooldownMs: number | null;
    blockedByModelCompatibility: boolean;
  } {
    const {
      candidates,
      workers,
      allowVidsOverflowToFlow,
      overflowModelId,
      overflowCost,
      flowPolicy,
      now,
    } = params;
    const vidsIdleAvailable = hasIdleEligibleVidsWorker(
      workers,
      this.ledger,
      now,
      WORKER_LEASE_TIMEOUT_MS,
    );
    let anyRunnableIgnoringCooldown = false;
    let shortestCooldownMs = Number.POSITIVE_INFINITY;
    let sawModelMismatch = false;
    let sawCreditOrServiceBlock = false;

    for (const worker of workers) {
      for (const task of candidates) {
        const elig = canWorkerClaimTask({
          worker,
          task,
          ledger: this.ledger,
          now,
          allowVidsOverflowToFlow,
          hasIdleEligibleVidsWorker: vidsIdleAvailable,
          flowPolicy,
          overflowModelId,
          overflowCreditsCost: overflowCost,
          workerLeaseTimeoutMs: WORKER_LEASE_TIMEOUT_MS,
          ignoreCooldown: true,
          ignoreBusy: true,
        });
        if (elig.eligible) {
          anyRunnableIgnoringCooldown = true;
          const targetPlatform: PlatformId = elig.isVidsOverflow ? 'flow' : task.platform;
          const snap = this.ledger.getAccountSnapshot(worker.email, now);
          const platUntil = snap?.cooldowns?.[targetPlatform]?.until ?? 0;
          const svcUntil = worker.services?.[targetPlatform]?.cooldownUntil ?? 0;
          const fallbackUntil =
            platUntil === 0 && svcUntil === 0
              ? Math.max(snap?.cooldownUntil ?? 0, worker.cooldownUntil ?? 0)
              : 0;
          const until = Math.max(platUntil, svcUntil, fallbackUntil);
          if (until > now) {
            shortestCooldownMs = Math.min(shortestCooldownMs, until - now);
          }
        } else if (
          elig.reason === 'project_model_unavailable' ||
          elig.reason === 'worker_locked_to_other_model' ||
          elig.reason === 'locked_model_unavailable'
        ) {
          sawModelMismatch = true;
        } else if (
          elig.reason === 'credits_depleted_silent' ||
          elig.reason === 'service_not_ready' ||
          elig.reason === 'platform_mismatch'
        ) {
          sawCreditOrServiceBlock = true;
        }
      }
    }

    return {
      anyRunnableIgnoringCooldown,
      shortestCooldownMs: Number.isFinite(shortestCooldownMs) ? shortestCooldownMs : null,
      blockedByModelCompatibility: sawModelMismatch && !sawCreditOrServiceBlock,
    };
  }
}
