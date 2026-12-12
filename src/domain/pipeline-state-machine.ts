import type { VideoProject, VideoSegment } from '../shared/types.js';

export function isSegmentActiveStatus(status: VideoSegment['status']): boolean {
  return (
    status === 'claimed' ||
    status === 'uploading' ||
    status === 'submitting' ||
    status === 'polling' ||
    status === 'downloading' ||
    status === 'qc_checking'
  );
}

export interface QueuedSegmentsComputationInput {
  projects: ReadonlyArray<VideoProject>;
  running: boolean;
  stopping: boolean;
  activeProjectIds: ReadonlyArray<string>;
  activeSegmentIds: ReadonlySet<string>;
  inFlightSegmentIds: ReadonlySet<string>;
}

/**
 * Authoritative computation of segments that are genuinely queued in an active scheduler run.
 * Uses the exact same project/segment scope rules as `buildPendingCandidates()`.
 */
export function computeQueuedSegmentIds(
  params: QueuedSegmentsComputationInput,
): string[] {
  if (!params.running || params.stopping) {
    return [];
  }

  const activeProjSet = new Set(params.activeProjectIds);
  const queued: string[] = [];

  for (const project of params.projects) {
    if (activeProjSet.size > 0 && !activeProjSet.has(project.id)) continue;
    if (activeProjSet.size === 0 && !project.selected) continue;

    for (const seg of project.segments) {
      if (seg.status !== 'pending') continue;
      if (params.inFlightSegmentIds.has(seg.id)) continue;
      if (params.activeSegmentIds.size > 0 && !params.activeSegmentIds.has(seg.id)) continue;
      queued.push(seg.id);
    }
  }

  return queued;
}

export interface ProjectStatusReconciliationOptions {
  isProjectActivelyScheduled: boolean;
  hasInFlightInProject: boolean;
  isPostProcessing: boolean;
}

/**
 * Reconcile a project's persisted lifecycle status against live scheduler runtime state so a
 * project never remains stuck in `'running'` when the scheduler is stopped or paused.
 */
export function reconcileProjectStatus(
  project: VideoProject,
  opts: ProjectStatusReconciliationOptions,
): VideoProject['status'] {
  if (opts.isPostProcessing) {
    return project.status;
  }
  if (project.segments.length === 0) {
    return 'draft';
  }
  if (opts.isProjectActivelyScheduled || opts.hasInFlightInProject) {
    return 'running';
  }

  const hasIssues = project.segments.some(
    (s) => s.status === 'failed' || s.status === 'needs_check',
  );
  const anyReady = project.segments.some((s) => s.status === 'ready');
  const anyPendingOrActive = project.segments.some(
    (s) => s.status === 'pending' || isSegmentActiveStatus(s.status),
  );

  if (
    project.segments.every((s) => s.status === 'ready' && Boolean(s.videoPath)) &&
    Boolean(project.finalVideoPath)
  ) {
    return 'done';
  }
  if (hasIssues) {
    if (!anyPendingOrActive) {
      return anyReady ? 'partial_failed' : 'failed';
    }
    return 'ready';
  }
  return 'ready';
}
