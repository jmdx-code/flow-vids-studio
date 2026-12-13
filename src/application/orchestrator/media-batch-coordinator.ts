import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isSegmentActiveStatus } from '../../domain/pipeline-state-machine.js';
import {
  buildAlignmentSettingsFromPreset,
  cleanAndSplitTextWithPreset,
  preserveLockedCues,
  recomputeCueQaWithPreset,
  resolveSubtitlePreset,
} from '../../domain/subtitle-presets.js';
import type { ComponentManager } from '../../infrastructure/media/component-manager.js';
import {
  detectEdgeSilenceForFile,
  extractSegmentAudioAnalysis,
  refineEdgeTrimWithVad,
  type SegmentAudioAnalysis,
} from '../../infrastructure/media/silence-trim.js';
import {
  concatVideoClips,
  type ClipAnchor,
  type ClipConcatInput,
} from '../../infrastructure/media/video-qc-concat.js';
import type { PersistenceClient } from '../../infrastructure/persistence/persistence-client.js';
import type { ClipAlignmentAnchor } from '../../infrastructure/subtitle/align-pipeline.js';
import type {
  AutoTrimSilenceResponse,
  ExportProjectSrtResponse,
  PipelineRuntimeStatus,
  SegmentAudioAnalysisResponse,
  UpdateProjectSubtitlesRequest,
} from '../../shared/api-contract.js';
import { SSE_EVENTS } from '../../shared/ipc-channels.js';
import {
  BatchStartRequestSchema,
  createIdleBatchWorkflowStatus,
  type BatchStartRequest,
  type BatchWorkflowProjectOutcome,
  type BatchWorkflowStatus,
  type ResolvedBatchStartRequest,
  type StudioSettings,
  type VideoProject,
  type VideoSegment,
  type WaveformPeaksPayload,
} from '../../shared/types.js';
import type { StudioEventHub } from '../event-hub.js';
import { ServiceHttpError, type ProjectService } from '../project-service.js';
import {
  resolveSrtOutputPath,
  writeSrtFileAtomic,
  type SubtitleStudioService,
} from '../subtitle-studio-service.js';
import { sanitizeDirSegment } from './orchestrator-types.js';

export interface MediaBatchCoordinatorDeps {
  projectService: ProjectService;
  subtitleStudioService: SubtitleStudioService;
  componentManager: ComponentManager;
  persistence: PersistenceClient;
  eventHub: StudioEventHub;
  tempDir?: string;
  resolveProjectOutputDir: (project: VideoProject) => string;
  clearSegmentClipFingerprint: (projectId: string, segmentId: string) => void;
  rejectRetainedNeedsCheckClip?: (project: VideoProject, segment: VideoSegment) => Promise<void>;
  isShutdown: () => boolean;
  isPipelineRunning: () => boolean;
  getInFlightCount: () => number;
  startPipelineInternal: (projectIds?: string[]) => Promise<PipelineRuntimeStatus>;
  stopPipeline: () => Promise<PipelineRuntimeStatus>;
  getPipelineStatus: () => PipelineRuntimeStatus;
}

export class MediaBatchCoordinator {
  private readonly projectService: ProjectService;
  private readonly subtitleStudioService: SubtitleStudioService;
  private readonly componentManager: ComponentManager;
  private readonly persistence: PersistenceClient;
  private readonly eventHub: StudioEventHub;
  private readonly tempDir?: string;
  private readonly deps: MediaBatchCoordinatorDeps;

  private readonly postProcessingProjects = new Set<string>();
  private readonly activeMediaStages = new Set<string>();
  private readonly projectAnchors = new Map<string, ClipAnchor[]>();
  private readonly segmentAudioCache = new Map<
    string,
    { signature: string; analysis: SegmentAudioAnalysis }
  >();
  private batchStatus: BatchWorkflowStatus = createIdleBatchWorkflowStatus();
  private activeBatchRunId: string | null = null;
  private activeBatchPromise: Promise<void> | null = null;
  private batchStopRequested = false;
  private readonly batchWaiters = new Set<() => void>();

  public constructor(deps: MediaBatchCoordinatorDeps) {
    this.deps = deps;
    this.projectService = deps.projectService;
    this.subtitleStudioService = deps.subtitleStudioService;
    this.componentManager = deps.componentManager;
    this.persistence = deps.persistence;
    this.eventHub = deps.eventHub;
    this.tempDir = deps.tempDir ? path.resolve(deps.tempDir) : undefined;
  }

  public isBatchActive(): boolean {
    return (
      this.batchStatus.active ||
      this.activeBatchRunId !== null ||
      this.activeBatchPromise !== null
    );
  }

  public isProjectPostProcessing(projectId: string): boolean {
    return this.postProcessingProjects.has(projectId) || this.activeMediaStages.has(projectId);
  }

  public getPostProcessingCount(): number {
    return new Set([...this.postProcessingProjects, ...this.activeMediaStages]).size;
  }

  public refreshAndEmitBatchGenerationMetrics(): void {
    if (this.activeBatchRunId !== null) {
      this.refreshBatchGenerationMetrics(this.batchStatus.targetProjectIds);
      this.emitBatchStatus();
    }
  }

  public getBatchStatus(): BatchWorkflowStatus {
    return structuredClone(this.batchStatus);
  }

  private emitBatchStatus(): void {
    this.batchStatus.updatedAt = Date.now();
    this.eventHub.broadcast(SSE_EVENTS.batchStatus, structuredClone(this.batchStatus));
  }

  public notifyBatchWaiters(): void {
    for (const wake of Array.from(this.batchWaiters)) {
      try {
        wake();
      } catch {
        // ignore waiter error
      }
    }
  }

  private waitForBatchGenerationSignal(timeoutMs = 500): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.batchWaiters.delete(done);
        resolve();
      };
      this.batchWaiters.add(done);
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
    });
  }

  public async startBatchRun(rawReq: BatchStartRequest = {}): Promise<BatchWorkflowStatus> {
    if (this.deps.isShutdown()) {
      throw new ServiceHttpError(400, 'ORCHESTRATOR_SHUTDOWN', 'Orchestrator has been shut down');
    }
    if (
      this.isBatchActive() ||
      this.getPostProcessingCount() > 0 ||
      this.deps.isPipelineRunning() ||
      this.deps.getInFlightCount() > 0
    ) {
      throw new ServiceHttpError(
        409,
        'BATCH_OR_PIPELINE_ACTIVE',
        '已有流水线或一键批量任务正在运行中，请等待完成或先停止',
      );
    }

    const parsed = BatchStartRequestSchema.safeParse(rawReq ?? {});
    if (!parsed.success) {
      throw new ServiceHttpError(
        400,
        'INVALID_BATCH_REQUEST',
        parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      );
    }
    const req: ResolvedBatchStartRequest = parsed.data;

    const allProjects = this.projectService.listProjects();
    let targetProjects: VideoProject[];
    if (Array.isArray(req.projectIds) && req.projectIds.length > 0) {
      const seen = new Set<string>();
      const byId = new Map(allProjects.map((p) => [p.id, p]));
      targetProjects = [];
      for (const pid of req.projectIds) {
        if (seen.has(pid)) continue;
        seen.add(pid);
        const found = byId.get(pid);
        if (found && found.segments.length > 0) {
          targetProjects.push(found);
        }
      }
    } else {
      targetProjects = allProjects.filter((p) => p.selected && p.segments.length > 0);
    }

    if (targetProjects.length === 0) {
      throw new ServiceHttpError(
        400,
        'NO_RUNNABLE_PROJECTS',
        '没有可执行的项目（请先勾选项目并添加台词分句）',
      );
    }

    const normalizedProjects: VideoProject[] = [];
    const needsGenerationIds: string[] = [];
    for (const proj of targetProjects) {
      let currentProj = proj;
      if (proj.segments.some((s) => !s.awaitingClaim && (s.status === 'failed' || s.status === 'needs_check'))) {
        for (const seg of proj.segments) {
          if (seg.awaitingClaim) continue;
          if (seg.status === 'needs_check') {
            await this.deps.rejectRetainedNeedsCheckClip?.(proj, seg);
          }
          if (seg.status === 'failed' || seg.status === 'needs_check') {
            this.deps.clearSegmentClipFingerprint(proj.id, seg.id);
          }
        }
        currentProj = await this.projectService.retryFailedSegments(proj.id, { preserveSubmitted: true });
      }
      normalizedProjects.push(currentProj);
      if (currentProj.segments.some((s) => s.awaitingClaim || s.status === 'pending' || isSegmentActiveStatus(s.status))) {
        needsGenerationIds.push(currentProj.id);
      }
    }

    const runId = `batch_${crypto.randomUUID().slice(0, 12)}`;
    const now = Date.now();
    const outcomes: BatchWorkflowProjectOutcome[] = normalizedProjects.map((proj) => ({
      projectId: proj.id,
      projectName: proj.name,
      status: 'pending',
      readySegments: proj.segments.filter((s) => s.status === 'ready').length,
      totalSegments: proj.segments.length,
      qaRetriedSegments: proj.segments.filter((s) => (s.qaRetryCount ?? 0) > 0).length,
      qaFailedSegments: proj.segments.filter(
        (s) => s.speechQaStatus === 'failed' || s.status === 'needs_check' || s.status === 'failed',
      ).length,
      finalVideoPath: proj.finalVideoPath,
      srtPath: proj.finalSrtPath,
      message: null,
    }));

    this.activeBatchRunId = runId;
    this.batchStopRequested = false;
    this.batchStatus = {
      active: true,
      runId,
      phase: needsGenerationIds.length > 0 ? 'generating' : 'concatenating',
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
      targetProjectIds: normalizedProjects.map((p) => p.id),
      currentStepLabel:
        needsGenerationIds.length > 0
          ? `正在批量生成视频 (${needsGenerationIds.length} 个项目)...`
          : '片段已就绪，正在进入后处理拼接...',
      totalProjects: normalizedProjects.length,
      completedProjects: 0,
      warningProjects: 0,
      failedProjects: 0,
      outcomes,
      lastError: null,
    };
    this.emitBatchStatus();

    if (needsGenerationIds.length > 0) {
      try {
        await this.deps.startPipelineInternal(needsGenerationIds);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.activeBatchRunId = null;
        this.batchStatus = {
          ...this.batchStatus,
          active: false,
          runId: null,
          phase: 'failed',
          finishedAt: Date.now(),
          currentStepLabel: `批量启动失败: ${msg}`,
          lastError: msg,
        };
        this.emitBatchStatus();
        throw err;
      }
    }

    this.activeBatchPromise = this.runBatchLifecycle(runId, req, needsGenerationIds).catch(
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (this.activeBatchRunId === runId) {
          this.activeBatchRunId = null;
          this.batchStatus = {
            ...this.batchStatus,
            active: false,
            phase: 'failed',
            finishedAt: Date.now(),
            currentStepLabel: `批量流程异常中断: ${msg}`,
            lastError: msg,
          };
          this.emitBatchStatus();
        }
      },
    );

    return this.getBatchStatus();
  }

  public async stopBatchRun(): Promise<BatchWorkflowStatus> {
    if (!this.isBatchActive()) {
      return this.getBatchStatus();
    }
    this.batchStopRequested = true;
    this.activeBatchRunId = null;
    this.notifyBatchWaiters();
    await this.deps.stopPipeline().catch(() => undefined);

    const pendingBatch = this.activeBatchPromise;
    if (pendingBatch) {
      await pendingBatch.catch(() => undefined);
    }
    return this.getBatchStatus();
  }

  public async shutdown(): Promise<void> {
    this.batchStopRequested = true;
    this.activeBatchRunId = null;
    this.notifyBatchWaiters();
    if (this.activeBatchPromise) {
      await Promise.race([
        this.activeBatchPromise,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_000);
          timer.unref?.();
        }),
      ]);
    }
  }

  public refreshBatchGenerationMetrics(targetProjectIds: ReadonlyArray<string>): boolean {
    let changed = false;
    let anyQaRetrying = false;

    for (const outcome of this.batchStatus.outcomes) {
      if (!targetProjectIds.includes(outcome.projectId)) continue;
      const proj = this.projectService.getProject(outcome.projectId);
      if (!proj) continue;

      const readySegments = proj.segments.filter((s) => s.status === 'ready').length;
      const totalSegments = proj.segments.length;
      const qaRetriedSegments = proj.segments.filter((s) => (s.qaRetryCount ?? 0) > 0).length;
      const qaFailedSegments = proj.segments.filter(
        (s) => s.speechQaStatus === 'failed' || s.status === 'needs_check' || s.status === 'failed',
      ).length;
      const hasPendingOrActive = proj.segments.some(
        (s) => s.status === 'pending' || isSegmentActiveStatus(s.status),
      );
      const nextStatus: BatchWorkflowProjectOutcome['status'] = hasPendingOrActive
        ? 'running'
        : outcome.status === 'running' || outcome.status === 'pending'
          ? 'pending'
          : outcome.status;

      if (
        proj.segments.some(
          (s) =>
            s.speechQaStatus === 'retrying' &&
            (s.status === 'pending' || isSegmentActiveStatus(s.status)),
        )
      ) {
        anyQaRetrying = true;
      }

      if (
        outcome.readySegments !== readySegments ||
        outcome.totalSegments !== totalSegments ||
        outcome.qaRetriedSegments !== qaRetriedSegments ||
        outcome.qaFailedSegments !== qaFailedSegments ||
        outcome.status !== nextStatus
      ) {
        outcome.readySegments = readySegments;
        outcome.totalSegments = totalSegments;
        outcome.qaRetriedSegments = qaRetriedSegments;
        outcome.qaFailedSegments = qaFailedSegments;
        outcome.status = nextStatus;
        changed = true;
      }
    }

    const desiredPhase = anyQaRetrying ? 'qa_retrying' : 'generating';
    if (this.batchStatus.phase !== desiredPhase) {
      this.batchStatus.phase = desiredPhase;
      this.batchStatus.currentStepLabel = anyQaRetrying
        ? '疑似漏读，已保留原片，安排一次补跑…'
        : '正在调度生成分句视频...';
      changed = true;
    }

    return changed;
  }

  public async runBatchLifecycle(
    runId: string,
    req: ResolvedBatchStartRequest,
    needsGenerationIds: ReadonlyArray<string>,
  ): Promise<void> {
    const isCancelled = (): boolean =>
      this.batchStopRequested || this.activeBatchRunId !== runId || this.deps.isShutdown();

    const finalizeStopped = (): void => {
      for (const outcome of this.batchStatus.outcomes) {
        if (outcome.status === 'pending' || outcome.status === 'running') {
          outcome.status = 'skipped';
          outcome.message = outcome.message ?? '已手动停止';
        }
      }
      this.activeBatchRunId = null;
      this.batchStatus = {
        ...this.batchStatus,
        active: false,
        phase: 'stopped',
        finishedAt: Date.now(),
        currentStepLabel: '已停止一键批量流程',
      };
      this.emitBatchStatus();
    };

    try {
      // Stage 1: Wait for generation + QA retries on projects needing generation
      if (needsGenerationIds.length > 0) {
        while (!isCancelled()) {
          const changed = this.refreshBatchGenerationMetrics(this.batchStatus.targetProjectIds);
          if (changed) {
            this.emitBatchStatus();
          }

          const anyPendingOrActive = needsGenerationIds.some((pid) => {
            const p = this.projectService.getProject(pid);
            return Boolean(
              p &&
                p.segments.some(
                  (s) => s.status === 'pending' || isSegmentActiveStatus(s.status),
                ),
            );
          });

          if (!anyPendingOrActive && !this.deps.isPipelineRunning() && this.deps.getInFlightCount() === 0) {
            break;
          }
          if (!this.deps.isPipelineRunning() && this.deps.getInFlightCount() === 0) {
            // Scheduler stopped early (e.g., all accounts offline/depleted/unschedulable).
            break;
          }
          await this.waitForBatchGenerationSignal(300);
        }

        if (isCancelled()) {
          finalizeStopped();
          return;
        }
        this.refreshBatchGenerationMetrics(this.batchStatus.targetProjectIds);
        this.emitBatchStatus();
      }

      // Stage 2: Per-project post-processing (concat -> align -> export SRT)
      for (const outcome of this.batchStatus.outcomes) {
        if (isCancelled()) {
          finalizeStopped();
          return;
        }

        let proj = this.projectService.getProject(outcome.projectId);
        if (!proj) {
          outcome.status = 'failed';
          outcome.message = '项目不存在或已被删除';
          this.batchStatus.failedProjects += 1;
          this.emitBatchStatus();
          continue;
        }

        outcome.readySegments = proj.segments.filter((s) => s.status === 'ready').length;
        outcome.totalSegments = proj.segments.length;
        outcome.qaRetriedSegments = proj.segments.filter((s) => (s.qaRetryCount ?? 0) > 0).length;
        outcome.qaFailedSegments = proj.segments.filter(
          (s) =>
            s.speechQaStatus === 'failed' || s.status === 'needs_check' || s.status === 'failed',
        ).length;

        const allReady =
          proj.segments.length > 0 &&
          proj.segments.every((s) => s.status === 'ready' && Boolean(s.videoPath));

        if (!allReady) {
          const problemSeg = proj.segments.find(
            (s) => s.status === 'needs_check' || s.status === 'failed' || s.status === 'pending',
          );
          const diag =
            problemSeg?.error ??
            (problemSeg?.status === 'pending'
              ? '可用浏览器或积分不足，部分片段未完成生成'
              : '部分片段需要人工核查');
          const anyReady = proj.segments.some((s) => s.status === 'ready');
          const anyFailedOrNeedsCheck = proj.segments.some(
            (s) => s.status === 'failed' || s.status === 'needs_check',
          );
          const nextProjStatus: VideoProject['status'] = anyReady
            ? 'partial_failed'
            : anyFailedOrNeedsCheck
              ? 'failed'
              : 'ready';
          if (proj.status !== nextProjStatus) {
            await this.projectService.saveProject({
              ...proj,
              status: nextProjStatus,
              updatedAt: Date.now(),
            });
          }
          outcome.status = 'needs_check';
          outcome.message = diag;
          this.batchStatus.warningProjects += 1;
          this.emitBatchStatus();
          continue;
        }

        outcome.status = 'running';
        this.emitBatchStatus();

        const warnings: string[] = [];

        if (req.autoConcat) {
          if (isCancelled()) {
            finalizeStopped();
            return;
          }
          this.batchStatus.phase = 'concatenating';
          this.batchStatus.currentStepLabel = `正在拼接成片: ${proj.name}`;
          this.emitBatchStatus();
          try {
            proj = await this.concatProject(proj.id, {
              autoTrimSilence: req.autoTrimSilence,
            });
            outcome.finalVideoPath = proj.finalVideoPath;
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            outcome.status = 'failed';
            outcome.message = `成片拼接失败: ${msg}`;
            this.batchStatus.failedProjects += 1;
            this.batchStatus.lastError = outcome.message;
            this.emitBatchStatus();
            continue;
          }
          if (isCancelled()) {
            finalizeStopped();
            return;
          }
        }

        if (req.autoAlignSubtitles) {
          if (isCancelled()) {
            finalizeStopped();
            return;
          }
          this.batchStatus.phase = 'aligning_subtitles';
          this.batchStatus.currentStepLabel = `正在对齐字幕: ${proj.name}`;
          this.emitBatchStatus();

          if (proj.subtitleLocked) {
            warnings.push('字幕已锁定，已保留原有字幕未覆盖');
          } else if (proj.finalVideoPath && fs.existsSync(proj.finalVideoPath)) {
            try {
              proj = await this.alignProjectSubtitles(proj.id, {
                forceOverwrite: false,
                auto: true,
              });
              outcome.srtPath = proj.finalSrtPath;
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              if (err instanceof ServiceHttpError && err.code === 'OFFLINE_MODELS_NOT_READY') {
                warnings.push('离线对齐模型未就绪，已跳过自动对齐字幕');
              } else {
                warnings.push(`自动对齐字幕跳过/失败: ${msg}`);
              }
            }
          }
          if (isCancelled()) {
            finalizeStopped();
            return;
          }
        }

        if (req.autoExportSrt) {
          if (isCancelled()) {
            finalizeStopped();
            return;
          }
          proj = this.projectService.getProject(proj.id) ?? proj;
          if (proj.subtitleCues && proj.subtitleCues.length > 0) {
            this.batchStatus.phase = 'exporting';
            this.batchStatus.currentStepLabel = `正在导出 SRT: ${proj.name}`;
            this.emitBatchStatus();
            try {
              const exp = await this.exportProjectSrt(proj.id);
              proj = exp.project;
              outcome.srtPath = exp.outputPath;
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              warnings.push(`SRT 导出失败: ${msg}`);
            }
          }
          if (isCancelled()) {
            finalizeStopped();
            return;
          }
        }

        outcome.finalVideoPath = proj.finalVideoPath;
        outcome.srtPath = proj.finalSrtPath ?? outcome.srtPath;
        if (outcome.qaFailedSegments > 0) {
          warnings.push(outcome.qaFailedSegments + ' 段疑似漏读，已合并，建议复听');
        }
        outcome.status = 'completed';
        this.batchStatus.completedProjects += 1;
        if (warnings.length > 0) {
          outcome.message = warnings.join('；');
          this.batchStatus.warningProjects += 1;
        } else {
          outcome.message = '已完成成片与字幕导出';
        }
        this.emitBatchStatus();
      }

      if (isCancelled()) {
        finalizeStopped();
        return;
      }

      const { completedProjects, warningProjects, failedProjects } = this.batchStatus;
      let finalPhase: BatchWorkflowStatus['phase'] = 'completed';
      let finalLabel = '一键批量全流程已完成';
      if (failedProjects > 0 && completedProjects === 0 && warningProjects === 0) {
        finalPhase = 'failed';
        finalLabel = '批量流程执行失败';
      } else if (warningProjects > 0 || failedProjects > 0) {
        finalPhase = 'completed_with_warnings';
        finalLabel = '批量流程已完成（含警告或待核查项）';
      }

      this.activeBatchRunId = null;
      this.batchStatus = {
        ...this.batchStatus,
        active: false,
        phase: finalPhase,
        finishedAt: Date.now(),
        currentStepLabel: finalLabel,
      };
      this.emitBatchStatus();
    } finally {
      if (this.activeBatchRunId === runId) {
        this.activeBatchRunId = null;
      }
      this.activeBatchPromise = null;
      this.notifyBatchWaiters();
    }
  }

  public async maybeFinalizeProject(projectId: string): Promise<void> {
    if (this.deps.isShutdown() || this.isProjectPostProcessing(projectId)) return;

    const project = this.projectService.getProject(projectId);
    if (!project || project.segments.length === 0) return;

    const hasPendingOrActive = project.segments.some(
      (s) => s.status === 'pending' || isSegmentActiveStatus(s.status),
    );
    if (hasPendingOrActive) return;

    if (
      this.activeBatchRunId !== null &&
      this.batchStatus.targetProjectIds.includes(projectId)
    ) {
      this.notifyBatchWaiters();
      return;
    }

    const allReady = project.segments.every((s) => s.status === 'ready' && Boolean(s.videoPath));
    if (allReady) {
      if (project.status === 'done' && project.finalVideoPath && fs.existsSync(project.finalVideoPath)) {
        return;
      }
      // A failed merge must not be retried on every scheduler heartbeat.
      if (project.status === 'failed' && project.error) {
        return;
      }

      this.postProcessingProjects.add(projectId);
      try {
        const concatenated = await this.concatProject(projectId);
        if (concatenated.autoGenerateSubtitles && !concatenated.subtitleLocked) {
          const compStatus = await this.componentManager.getStatus();
          if (compStatus.mmsFa.ready && compStatus.sileroVad.ready) {
            try {
              await this.alignProjectSubtitles(projectId, {
                forceOverwrite: false,
                auto: true,
              });
            } catch (alignErr: unknown) {
              const alignMsg = alignErr instanceof Error ? alignErr.message : String(alignErr);
              const latestAfterConcat = this.projectService.getProject(projectId) ?? concatenated;
              await this.projectService.saveProject({
                ...latestAfterConcat,
                status: 'done',
                error: `成片已合并，但自动生成字幕失败: ${alignMsg}`,
                updatedAt: Date.now(),
              });
              this.eventHub.emitNotice(
                'warn',
                `项目「${concatenated.name}」成片已合并，自动生成字幕失败（可在“批量对字幕”手动重试）: ${alignMsg}`,
              );
            }
          } else {
            this.eventHub.emitNotice(
              'info',
              `项目「${concatenated.name}」成片已合并；离线对齐模型尚未安装，已跳过自动生成字幕`,
            );
          }
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const latest = this.projectService.getProject(projectId);
        if (latest) {
          await this.projectService.saveProject({
            ...latest,
            status: 'failed',
            error: msg,
            updatedAt: Date.now(),
          });
        }
        this.eventHub.emitNotice('error', `项目后处理失败: ${msg}`);
      } finally {
        this.postProcessingProjects.delete(projectId);
        this.eventHub.broadcast(SSE_EVENTS.pipelineStatus, this.deps.getPipelineStatus());
      }
      return;
    }

    // No pending/active segments, but some failed or need manual check
    const anyReady = project.segments.some((s) => s.status === 'ready');
    const targetStatus: VideoProject['status'] = anyReady ? 'partial_failed' : 'failed';
    if (project.status !== targetStatus) {
      await this.projectService.saveProject({
        ...project,
        status: targetStatus,
        updatedAt: Date.now(),
      });
    }
  }

  public async syncUnlockedLinkedSubtitleRow(
    saved: VideoProject,
    settings: StudioSettings,
  ): Promise<void> {
    const existingRows = await this.subtitleStudioService.listRows().catch(() => []);
    const normalizedFinalVideo = saved.finalVideoPath
      ? path.resolve(saved.finalVideoPath).toLowerCase()
      : null;
    const linkedRow = existingRows.find(
      (r) =>
        r.sourceProjectId === saved.id ||
        (normalizedFinalVideo !== null &&
          typeof r.audioPath === 'string' &&
          r.audioPath.length > 0 &&
          path.resolve(r.audioPath).toLowerCase() === normalizedFinalVideo),
    );
    if (linkedRow && !linkedRow.locked) {
      await this.subtitleStudioService.handoffFromProject(saved, settings).catch(() => undefined);
    }
  }

  // Manual, batch and automatic calls must release the stage on every error path.
  private async runMediaStage(
    projectId: string,
    stage: 'concatenating' | 'aligning_subtitles',
    operation: () => Promise<VideoProject>,
  ): Promise<VideoProject> {
    if (this.activeMediaStages.has(projectId)) {
      throw new ServiceHttpError(409, 'PROJECT_MEDIA_BUSY', '此项目正在合并或对齐字幕，请等待完成');
    }
    this.activeMediaStages.add(projectId);
    try {
      return await operation();
    } catch (error) {
      const latest = this.projectService.getProject(projectId);
      if (latest?.status === stage) {
        const hasFinal = stage === 'aligning_subtitles' &&
          latest.finalVideoPath && fs.existsSync(latest.finalVideoPath);
        const reason = error instanceof Error ? error.message : String(error);
        await this.projectService.saveProject({
          ...latest,
          status: hasFinal ? 'done' : 'failed',
          error: (hasFinal ? '已保留成片，字幕未完成：' : '后处理未完成：') + reason,
          updatedAt: Date.now(),
        }, true, 'statusOnly');
      }
      throw error;
    } finally {
      this.activeMediaStages.delete(projectId);
    }
  }

  public async concatProject(
    projectId: string,
    options: { allowPartial?: boolean; autoTrimSilence?: boolean } = {},
  ): Promise<VideoProject> {
    return this.runMediaStage(projectId, 'concatenating',
      () => this.concatProjectInternal(projectId, options));
  }

  private async concatProjectInternal(
    projectId: string,
    options: { allowPartial?: boolean; autoTrimSilence?: boolean },
  ): Promise<VideoProject> {
    const project = this.projectService.getProject(projectId);
    if (!project) {
      throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
    }

    const orderedSegments = [...project.segments].sort((a, b) => a.segmentIndex - b.segmentIndex);
    const clips: ClipConcatInput[] = [];
    for (const seg of orderedSegments) {
      const hasFile =
        seg.status === 'ready' && Boolean(seg.videoPath && fs.existsSync(seg.videoPath));
      if (!hasFile) {
        if (options.allowPartial) {
          continue;
        }
        throw new ServiceHttpError(
          400,
          'INCOMPLETE_PROJECT_CLIPS',
          `片段 #${seg.segmentIndex + 1} 尚未就绪或缺少有效视频文件，无法合并`,
        );
      }
      clips.push({
        filePath: seg.videoPath!,
        segmentIndex: seg.segmentIndex,
        segmentId: seg.id,
        text: seg.segmentText,
        trimStartMs: options.autoTrimSilence === false ? null : (seg.trimStartMs ?? null),
        trimEndMs: options.autoTrimSilence === false ? null : (seg.trimEndMs ?? null),
        autoTrimSilence:
          options.autoTrimSilence !== undefined ? options.autoTrimSilence : seg.autoTrimSilence,
      });
    }

    if (clips.length === 0) {
      throw new ServiceHttpError(400, 'NO_CLIPS_TO_CONCAT', '项目没有可合并的就绪视频片段');
    }
    const includedAll = clips.length === orderedSegments.length;

    await this.projectService.saveProject({
      ...project,
      status: 'concatenating',
      error: null,
      updatedAt: Date.now(),
    });

    const settings = this.projectService.getSettings();
    const resolvedBins = await this.componentManager.resolvePaths();
    const outputDir = this.deps.resolveProjectOutputDir(project);
    const fileStem = sanitizeDirSegment(project.name, project.id);
    const outputPath = path.join(outputDir, `${fileStem}_final.mp4`);

    const autoTrimEnabled =
      options.autoTrimSilence !== undefined
        ? options.autoTrimSilence
        : project.autoTrimSilence !== undefined
          ? project.autoTrimSilence
          : settings.silenceTrim.enabledOnConcat;

    const concatRes = await concatVideoClips({
      clips,
      outputPath,
      targetAspectRatio: project.aspectRatio,
      strategy: settings.concatStrategy,
      ffmpegPath: resolvedBins.ffmpegPath ?? undefined,
      ffprobePath: resolvedBins.ffprobePath ?? undefined,
      tempDir: this.tempDir,
      silenceTrim: {
        enabled: autoTrimEnabled,
        thresholdDb: settings.silenceTrim.thresholdDb,
        headPadMs: settings.silenceTrim.headPadMs,
        tailPadMs: settings.silenceTrim.tailPadMs,
        minTrimSilenceMs: settings.silenceTrim.minTrimSilenceMs,
      },
    });

    this.projectAnchors.set(projectId, concatRes.anchors);
    const trimBySegId = new Map(concatRes.appliedTrims.map((t) => [t.segmentId, t]));

    const latest = this.projectService.getProject(projectId) ?? project;
    const now = Date.now();
    const updatedSegments = latest.segments.map((seg) => {
      const applied = trimBySegId.get(seg.id);
      if (!applied) return seg;
      return {
        ...seg,
        effectiveTrimStartMs: applied.startMs,
        effectiveTrimEndMs: applied.endMs,
        updatedAt: now,
      };
    });
    const hasPendingOrActive = latest.segments.some(
      (s) => s.status === 'pending' || isSegmentActiveStatus(s.status),
    );
    const nextStatus: VideoProject['status'] = includedAll
      ? 'done'
      : hasPendingOrActive
        ? 'ready'
        : 'partial_failed';

    const saved = await this.projectService.saveProject({
      ...latest,
      status: nextStatus,
      segments: updatedSegments,
      finalVideoPath: concatRes.outputPath,
      finalVideoDurationMs: concatRes.durationMs,
      concatModeUsed: concatRes.modeUsed,
      concatAnchors: concatRes.anchors,
      error: null,
      updatedAt: now,
    });

    await this.syncUnlockedLinkedSubtitleRow(saved, settings);

    await this.persistence
      .appendLog(
        'info',
        'concat',
        `项目成片合并完成 (${saved.name}, mode=${concatRes.modeUsed}, clips=${clips.length}/${orderedSegments.length})`,
        {
          projectId,
          outputPath: concatRes.outputPath,
          durationMs: concatRes.durationMs,
          modeUsed: concatRes.modeUsed,
          appliedTrims: concatRes.appliedTrims,
        },
      )
      .catch(() => undefined);

    return saved;
  }

  public async getSegmentAudioAnalysis(
    projectId: string,
    segmentId: string,
  ): Promise<SegmentAudioAnalysisResponse> {
    const project = this.projectService.getProject(projectId);
    if (!project) {
      throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
    }
    const seg = project.segments.find((s) => s.id === segmentId);
    if (!seg) {
      throw new ServiceHttpError(404, 'SEGMENT_NOT_FOUND', `Segment not found: ${segmentId}`);
    }
    if (!seg.videoPath || !fs.existsSync(seg.videoPath)) {
      throw new ServiceHttpError(404, 'CLIP_FILE_MISSING', '该分句尚未生成有效视频文件');
    }

    const st = fs.statSync(seg.videoPath);
    const sig = `${seg.videoPath}|${st.size}|${Math.round(st.mtimeMs)}`;
    const settings = this.projectService.getSettings();
    const silenceSig = `${sig}|${settings.silenceTrim.thresholdDb}|${settings.silenceTrim.headPadMs}|${settings.silenceTrim.tailPadMs}|${settings.silenceTrim.minTrimSilenceMs}`;

    const cached = this.segmentAudioCache.get(segmentId);
    if (cached && cached.signature === silenceSig) {
      return {
        projectId,
        segmentId,
        ...cached.analysis,
      };
    }

    const bins = await this.componentManager.resolvePaths();
    const analysis = await extractSegmentAudioAnalysis(seg.videoPath, {
      peaksPerSecond: 80,
      ffmpegPath: bins.ffmpegPath ?? undefined,
      silenceOptions: {
        thresholdDb: settings.silenceTrim.thresholdDb,
        headPadMs: settings.silenceTrim.headPadMs,
        tailPadMs: settings.silenceTrim.tailPadMs,
        minTrimSilenceMs: settings.silenceTrim.minTrimSilenceMs,
      },
    });

    if (this.segmentAudioCache.size >= 64) {
      const oldestKey = this.segmentAudioCache.keys().next().value;
      if (oldestKey) this.segmentAudioCache.delete(oldestKey);
    }
    this.segmentAudioCache.set(segmentId, { signature: silenceSig, analysis });

    return {
      projectId,
      segmentId,
      ...analysis,
    };
  }

  public async autoTrimProjectSilence(
    projectId: string,
    options: { segmentIds?: string[]; overwriteManual?: boolean } = {},
  ): Promise<AutoTrimSilenceResponse> {
    const project = this.projectService.getProject(projectId);
    if (!project) {
      throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
    }

    const targetIds =
      Array.isArray(options.segmentIds) && options.segmentIds.length > 0
        ? new Set(options.segmentIds)
        : null;
    const overwriteManual = Boolean(options.overwriteManual);
    if (project.autoTrimSilence === false) {
      return {
        project,
        analyzedCount: 0,
        trimmedCount: 0,
        totalSavedMs: 0,
      };
    }
    const settings = this.projectService.getSettings();
    const bins = await this.componentManager.resolvePaths();

    let analyzedCount = 0;
    let trimmedCount = 0;
    let totalSavedMs = 0;

    for (const seg of project.segments) {
      if (targetIds && !targetIds.has(seg.id)) {
        continue;
      }
      if (seg.autoTrimSilence === false) {
        continue;
      }
      const segHasManualTrim =
        (seg.trimStartMs !== null && seg.trimStartMs !== undefined) ||
        (seg.trimEndMs !== null && seg.trimEndMs !== undefined);
      if (!overwriteManual && segHasManualTrim) {
        continue;
      }
      if (!seg.videoPath || !fs.existsSync(seg.videoPath)) {
        continue;
      }

      const silence = await detectEdgeSilenceForFile(
        seg.videoPath,
        bins.ffmpegPath ?? undefined,
        {
          thresholdDb: settings.silenceTrim.thresholdDb,
          headPadMs: settings.silenceTrim.headPadMs,
          tailPadMs: settings.silenceTrim.tailPadMs,
          minTrimSilenceMs: settings.silenceTrim.minTrimSilenceMs,
        },
      );
      analyzedCount++;

      let effTrimStartMs = silence.trimStartMs;
      let effTrimEndMs = silence.trimEndMs;
      let effTrimmedHeadMs = silence.trimmedHeadMs;
      let effTrimmedTailMs = silence.trimmedTailMs;

      if (silence.durationMs > 0) {
        try {
          const vadSignals = await this.subtitleStudioService.inspectSpeechSignals(
            seg.videoPath,
            seg.segmentText,
            project.languageId,
            { autoUseMmsVerify: false, signal: AbortSignal.timeout(30_000) },
          );
          if (vadSignals.hasVad && vadSignals.vadIslands.length > 0) {
            const refined = refineEdgeTrimWithVad({
              clipDurationMs: silence.durationMs,
              rmsTrimStartMs: silence.trimStartMs,
              rmsTrimEndMs: silence.trimEndMs,
              vadIslands: vadSignals.vadIslands,
              headPadMs: settings.silenceTrim.headPadMs,
              tailPadMs: settings.silenceTrim.tailPadMs,
              minTrimSilenceMs: settings.silenceTrim.minTrimSilenceMs,
            });
            if (refined.vadRefined) {
              effTrimStartMs = refined.trimStartMs;
              effTrimEndMs = refined.trimEndMs;
              effTrimmedHeadMs = refined.trimStartMs;
              effTrimmedTailMs = Math.max(0, silence.durationMs - refined.trimEndMs);
            }
          }
        } catch {
          // Degrade cleanly to RMS silence detection when Silero VAD is unavailable.
        }
      }

      let appliedSavedMs = 0;
      await this.projectService.updateSegmentState(
        projectId,
        seg.id,
        (cur) => {
          if (cur.autoTrimSilence === false) {
            return cur;
          }
          const hasManualTrim =
            (cur.trimStartMs !== null && cur.trimStartMs !== undefined) ||
            (cur.trimEndMs !== null && cur.trimEndMs !== undefined);
          const shouldApply = overwriteManual || !hasManualTrim;

          const nextTrimStart = shouldApply ? effTrimStartMs : cur.trimStartMs ?? null;
          const nextTrimEnd = shouldApply ? effTrimEndMs : cur.trimEndMs ?? null;
          appliedSavedMs =
            shouldApply && silence.hasSpeech
              ? Math.max(0, effTrimmedHeadMs + effTrimmedTailMs)
              : 0;

          return {
            ...cur,
            detectedTrimStartMs: effTrimStartMs,
            detectedTrimEndMs: effTrimEndMs,
            trimStartMs: nextTrimStart,
            trimEndMs: nextTrimEnd,
            updatedAt: Date.now(),
          };
        },
        { broadcastProject: true },
      );

      if (appliedSavedMs >= 20) {
        trimmedCount++;
        totalSavedMs += appliedSavedMs;
      }
    }

    const saved = this.projectService.getProject(projectId) ?? project;
    return {
      project: saved,
      analyzedCount,
      trimmedCount,
      totalSavedMs,
    };
  }

  public async alignProjectSubtitles(
    projectId: string,
    options: { presetId?: string; forceOverwrite?: boolean; auto?: boolean } = {},
  ): Promise<VideoProject> {
    return this.runMediaStage(projectId, 'aligning_subtitles',
      () => this.alignProjectSubtitlesInternal(projectId, options));
  }

  private async alignProjectSubtitlesInternal(
    projectId: string,
    options: { presetId?: string; forceOverwrite?: boolean; auto?: boolean },
  ): Promise<VideoProject> {
    const project = this.projectService.getProject(projectId);
    if (!project) {
      throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
    }
    if (project.subtitleLocked && !options.forceOverwrite) {
      if (options.auto) {
        return project;
      }
      throw new ServiceHttpError(
        409,
        'SUBTITLE_LOCKED',
        '当前项目字幕已锁定，若需重新对齐覆盖请先解锁',
      );
    }
    if (!project.finalVideoPath || !fs.existsSync(project.finalVideoPath)) {
      throw new ServiceHttpError(
        400,
        'FINAL_VIDEO_REQUIRED',
        '请先完成视频合并成片，再生成对齐字幕',
      );
    }

    const compStatus = await this.componentManager.getStatus();
    if (!compStatus.mmsFa.ready || !compStatus.sileroVad.ready) {
      throw new ServiceHttpError(
        400,
        'OFFLINE_MODELS_NOT_READY',
        '离线字幕对齐模型（MMS-FA / Silero VAD）未就绪，请先在组件中心下载或导入',
      );
    }

    await this.projectService.saveProject({
      ...project,
      status: 'aligning_subtitles',
      error: null,
      updatedAt: Date.now(),
    });

    const settings = this.projectService.getSettings();
    const preset = resolveSubtitlePreset(
      settings,
      options.presetId ?? project.subtitlePresetId,
      project.languageId,
    );

    const cachedAnchors = this.projectAnchors.get(projectId) ?? project.concatAnchors;
    const rawAnchors: Array<{
      startMs: number;
      endMs: number;
      text: string;
      segmentIndex: number;
      segmentId: string;
    }> = [];
    if (cachedAnchors && cachedAnchors.length > 0) {
      for (const a of cachedAnchors) {
        rawAnchors.push({
          startMs: a.startMs,
          endMs: a.endMs,
          text: a.text,
          segmentIndex: a.segmentIndex,
          segmentId: a.segmentId,
        });
      }
    } else {
      const ordered = [...project.segments]
        .filter(
          (s) => s.status === 'ready' && Boolean(s.videoPath && fs.existsSync(s.videoPath)),
        )
        .sort((a, b) => a.segmentIndex - b.segmentIndex);
      let cursorMs = 0;
      for (const seg of ordered) {
        const rawDurMs = seg.actualDurationMs ?? seg.targetDurationSec * 1000;
        const startOff = seg.effectiveTrimStartMs ?? seg.trimStartMs ?? 0;
        const endOff = seg.effectiveTrimEndMs ?? seg.trimEndMs ?? rawDurMs;
        const durMs = Math.max(50, Math.round(endOff - startOff));
        rawAnchors.push({
          startMs: cursorMs,
          endMs: cursorMs + durMs,
          text: seg.segmentText,
          segmentIndex: seg.segmentIndex,
          segmentId: seg.id,
        });
        cursorMs += durMs;
      }
    }

    const clipAnchors: ClipAlignmentAnchor[] = [];
    const scriptLines: string[] = [];
    for (const anchor of rawAnchors) {
      const cleaned = cleanAndSplitTextWithPreset(anchor.text, preset);
      const lines =
        cleaned.lines.length > 0
          ? cleaned.lines
          : anchor.text.trim().length > 0
            ? [anchor.text.trim()]
            : [];
      clipAnchors.push({
        startMs: anchor.startMs,
        endMs: anchor.endMs,
        text: anchor.text,
        lines,
        segmentIndex: anchor.segmentIndex,
        segmentId: anchor.segmentId,
      });
      scriptLines.push(...lines);
    }

    const alignSettings = buildAlignmentSettingsFromPreset(settings.alignment, preset);
    const aligned = await this.subtitleStudioService.alignWithAnchors({
      audioPath: project.finalVideoPath,
      scriptLines,
      languageId: preset.languageId,
      settings: alignSettings,
      pronunciationDict: preset.pronunciationDict,
      clipAnchors,
    });

    const latestBeforeSave = this.projectService.getProject(projectId) ?? project;
    if (latestBeforeSave.subtitleLocked && !options.forceOverwrite) {
      if (latestBeforeSave.status === 'aligning_subtitles') {
        const restored = await this.projectService.saveProject({
          ...latestBeforeSave,
          status: 'done',
          updatedAt: Date.now(),
        });
        if (options.auto) return restored;
      } else if (options.auto) {
        return latestBeforeSave;
      }
      throw new ServiceHttpError(
        409,
        'SUBTITLE_LOCKED',
        '当前项目字幕已锁定，若需重新对齐覆盖请先解锁',
      );
    }

    const mergedCues = preserveLockedCues(aligned.cues, latestBeforeSave.subtitleCues);
    const qaCues = recomputeCueQaWithPreset(mergedCues, preset);
    const parsedVideo = path.parse(project.finalVideoPath);
    const srtPath =
      resolveSrtOutputPath(
        project.finalVideoPath,
        path.basename(project.finalVideoPath),
        project.id,
        settings.export,
      ) ?? path.join(parsedVideo.dir, `${parsedVideo.name}.srt`);
    await writeSrtFileAtomic(srtPath, qaCues, settings.export, preset.languageId);

    const latest = this.projectService.getProject(projectId) ?? latestBeforeSave;
    const saved = await this.projectService.saveProject({
      ...latest,
      status: 'done',
      subtitlePresetId: preset.id,
      subtitleCues: qaCues,
      subtitleScriptLines: scriptLines,
      finalSrtPath: srtPath,
      finalCueCount: qaCues.length,
      error: null,
      updatedAt: Date.now(),
    });

    await this.syncUnlockedLinkedSubtitleRow(saved, settings);

    await this.persistence
      .appendLog('info', 'subtitle', `项目自动字幕对齐完成 (${saved.name}, ${qaCues.length} 条)`, {
        projectId,
        presetId: preset.id,
        srtPath,
        cueCount: qaCues.length,
        executionProvider: aligned.executionProvider,
      })
      .catch(() => undefined);

    return saved;
  }

  public async getProjectFinalWaveform(projectId: string): Promise<WaveformPeaksPayload> {
    const project = this.projectService.getProject(projectId);
    if (!project) {
      throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
    }
    if (!project.finalVideoPath || !fs.existsSync(project.finalVideoPath)) {
      throw new ServiceHttpError(
        400,
        'FINAL_VIDEO_REQUIRED',
        '请先生成合并成片，再加载成片波形图',
      );
    }
    return this.subtitleStudioService.extractPeaks({
      rowId: project.id,
      audioPath: project.finalVideoPath,
      peaksPerSecond: 100,
    });
  }

  public async updateProjectSubtitles(
    projectId: string,
    req: UpdateProjectSubtitlesRequest,
  ): Promise<VideoProject> {
    const project = this.projectService.getProject(projectId);
    if (!project) {
      throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
    }
    if (!req || !Array.isArray(req.cues)) {
      throw new ServiceHttpError(400, 'INVALID_SUBTITLE_CUES', 'cues array is required');
    }

    const settings = this.projectService.getSettings();
    const preset = resolveSubtitlePreset(settings, project.subtitlePresetId);
    const normalizedCues = req.cues.map((cue, idx) => ({
      ...cue,
      index: idx + 1,
      startMs: Math.max(0, Math.round(cue.startMs)),
      endMs: Math.max(Math.max(0, Math.round(cue.startMs)), Math.round(cue.endMs)),
    }));
    const qaCues = recomputeCueQaWithPreset(normalizedCues, preset);
    const nextLocked = req.locked !== undefined ? Boolean(req.locked) : project.subtitleLocked;

    let nextSrtPath = project.finalSrtPath;
    if (req.exportSrt && qaCues.length > 0 && project.finalVideoPath) {
      const parsedVideo = path.parse(project.finalVideoPath);
      const targetPath =
        resolveSrtOutputPath(
          project.finalVideoPath,
          path.basename(project.finalVideoPath),
          project.id,
          settings.export,
        ) ?? path.join(parsedVideo.dir, `${parsedVideo.name}.srt`);
      nextSrtPath = await writeSrtFileAtomic(
        targetPath,
        qaCues,
        settings.export,
        preset.languageId,
      );
    }

    const saved = await this.projectService.saveProject({
      ...project,
      subtitlePresetId: project.subtitlePresetId ?? preset.id,
      subtitleCues: qaCues,
      finalCueCount: qaCues.length,
      subtitleLocked: nextLocked,
      finalSrtPath: nextSrtPath,
      updatedAt: Date.now(),
    });
    return saved;
  }

  public async exportProjectSrt(projectId: string): Promise<ExportProjectSrtResponse> {
    const project = this.projectService.getProject(projectId);
    if (!project) {
      throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
    }
    if (!project.subtitleCues || project.subtitleCues.length === 0) {
      throw new ServiceHttpError(
        400,
        'NO_SUBTITLE_CUES',
        '当前项目还没有可导出的字幕条目，请先对齐字幕',
      );
    }

    const settings = this.projectService.getSettings();
    const preset = resolveSubtitlePreset(settings, project.subtitlePresetId);
    const safeStem = sanitizeDirSegment(project.name, project.id);

    let targetPath: string | null = null;
    if (project.finalVideoPath) {
      const parsedVideo = path.parse(project.finalVideoPath);
      targetPath =
        resolveSrtOutputPath(
          project.finalVideoPath,
          path.basename(project.finalVideoPath),
          project.id,
          settings.export,
        ) ?? path.join(parsedVideo.dir, `${parsedVideo.name}.srt`);
    } else if (project.outputDir) {
      targetPath = path.join(project.outputDir, `${safeStem}.srt`);
    } else {
      targetPath = resolveSrtOutputPath(null, safeStem, project.id, settings.export);
    }

    if (!targetPath) {
      throw new ServiceHttpError(
        400,
        'EXPORT_PATH_REQUIRED',
        '请先生成合并成片或在导出设置中指定输出目录',
      );
    }

    const outputPath = await writeSrtFileAtomic(
      targetPath,
      project.subtitleCues,
      settings.export,
      preset.languageId,
    );

    const saved = await this.projectService.saveProject({
      ...project,
      finalSrtPath: outputPath,
      finalCueCount: project.subtitleCues.length,
      updatedAt: Date.now(),
    });

    return { project: saved, outputPath };
  }
}
