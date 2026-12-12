import type { PipelineRuntimeStatus } from '../../shared/api-contract';
import type {
  ComponentCenterStatus,
  VideoProject,
} from '../../shared/types';

export const EMPTY_COMPONENT_ITEM = {
  ready: false,
  exists: false,
  verified: false,
  reusedLocal: false,
  path: null,
  sizeBytes: 0,
  version: null,
  error: null,
};

export const INITIAL_COMPONENTS: ComponentCenterStatus = {
  allReady: false,
  modelsDir: '',
  runtimeDir: '',
  ffmpeg: { ...EMPTY_COMPONENT_ITEM },
  ffprobe: { ...EMPTY_COMPONENT_ITEM },
  mmsFa: { ...EMPTY_COMPONENT_ITEM, vocabExists: false, vocabPath: null },
  sileroVad: { ...EMPTY_COMPONENT_ITEM },
  downloading: false,
  downloadingLabel: null,
  downloadProgress: 0,
  activeExecutionProvider: undefined,
  executionFallbackReason: null,
  error: null,
};

export const INITIAL_PIPELINE: PipelineRuntimeStatus = {
  running: false,
  stopping: false,
  activeProjectIds: [],
  activeSegmentIds: [],
  queuedSegmentIds: [],
  inFlightSegmentIds: [],
  totalPendingSegments: 0,
  totalActiveSegments: 0,
  totalReadySegments: 0,
  totalFailedSegments: 0,
  totalOnlineBrowsers: 0,
  totalAvailableCredits: 0,
  startedAt: null,
};

export function sortProjects(list: VideoProject[]): VideoProject[] {
  return [...list].sort((a, b) => a.orderIndex - b.orderIndex || a.createdAt - b.createdAt);
}

export function upsertProject(list: VideoProject[], incoming: VideoProject): VideoProject[] {
  const idx = list.findIndex((p) => p.id === incoming.id);
  if (idx === -1) {
    return sortProjects([...list, incoming]);
  }
  const next = [...list];
  next[idx] = incoming;
  return sortProjects(next);
}

export function makePreviewId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}
