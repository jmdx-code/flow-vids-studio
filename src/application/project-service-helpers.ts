import path from 'node:path';
import type { EventLogRecord } from '../infrastructure/persistence/persistence-client.js';
import type {
  PipelineRuntimeStatus,
  StudioLogEntry,
} from '../shared/api-contract.js';
import {
  findModelSpec,
  isRetiredFlowModelId,
  type ModelId,
  type PlatformId,
} from '../shared/platform-models.js';
import {
  DEFAULT_PROMPT_TEMPLATES,
  type ComponentCenterStatus,
  type StudioSettings,
  type VideoProject,
  type VideoSegment,
} from '../shared/types.js';

export const TRANSIENT_SEGMENT_STATUSES = new Set<VideoSegment['status']>([
  'claimed',
  'uploading',
  'submitting',
  'polling',
  'downloading',
  'qc_checking',
]);

export const ALLOWED_DROP_IMAGE_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
]);

export function cloneProject(project: VideoProject): VideoProject {
  return structuredClone(project);
}

export function cloneSettings(settings: StudioSettings): StudioSettings {
  return structuredClone(settings);
}

export function isStrictSubpath(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedParent, resolvedCandidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function toStudioLogEntry(rec: EventLogRecord): StudioLogEntry {
  const level: StudioLogEntry['level'] =
    rec.level === 'warn' || rec.level === 'error' ? rec.level : 'info';
  return {
    id: rec.id,
    ts: rec.ts,
    level,
    category: rec.category,
    message: rec.message,
    metaJson: rec.meta ? JSON.stringify(rec.meta) : null,
  };
}

export function defaultEmptyComponentsStatus(): ComponentCenterStatus {
  const emptyItem = {
    ready: false,
    exists: false,
    verified: false,
    reusedLocal: false,
    path: null,
    sizeBytes: 0,
    version: null,
    error: null,
  };
  return {
    allReady: false,
    modelsDir: '',
    runtimeDir: '',
    ffmpeg: { ...emptyItem },
    ffprobe: { ...emptyItem },
    mmsFa: { ...emptyItem, vocabExists: false, vocabPath: null },
    sileroVad: { ...emptyItem },
    downloading: false,
    downloadingLabel: null,
    downloadProgress: 0,
    error: null,
  };
}

export function defaultIdlePipelineStatus(): PipelineRuntimeStatus {
  return {
    running: false,
    stopping: false,
    activeProjectIds: [],
    activeSegmentIds: [],
    queuedSegmentIds: [],
    totalPendingSegments: 0,
    totalActiveSegments: 0,
    totalReadySegments: 0,
    totalFailedSegments: 0,
    totalOnlineBrowsers: 0,
    totalAvailableCredits: 0,
    startedAt: null,
  };
}

export function resolveInitialModelAndPlatform(
  settings: StudioSettings,
  requestedPlatform?: PlatformId,
  requestedModelId?: ModelId,
): { platform: PlatformId; modelId: ModelId } {
  if (requestedModelId) {
    if (isRetiredFlowModelId(requestedModelId)) {
      return { platform: 'flow', modelId: settings.flowPrimaryModelId ?? 'omni_1_2_flash' };
    }
    const spec = findModelSpec(requestedModelId, settings.modelSpecs);
    if (requestedPlatform === 'flow' && spec.platform !== 'flow') {
      return { platform: 'flow', modelId: settings.flowPrimaryModelId ?? 'omni_1_2_flash' };
    }
    return { platform: spec.platform, modelId: spec.id };
  }
  const platform = requestedPlatform ?? settings.defaultPlatform;
  if (platform === 'vids') {
    return { platform: 'vids', modelId: 'vids_default' };
  }
  const primaryFlowId = settings.flowPrimaryModelId ?? settings.defaultModelId;
  const defaultSpec = findModelSpec(primaryFlowId, settings.modelSpecs);
  if (defaultSpec.platform === 'flow') {
    return { platform: 'flow', modelId: defaultSpec.id };
  }
  return { platform: 'flow', modelId: 'omni_1_2_flash' };
}

export function resolveDefaultTemplateId(
  settings: StudioSettings,
  languageId: string,
  requestedTemplateId?: string,
): string {
  if (requestedTemplateId && requestedTemplateId.trim().length > 0) {
    return requestedTemplateId.trim();
  }
  const pool = settings.templates.length > 0 ? settings.templates : DEFAULT_PROMPT_TEMPLATES;
  const byLangDefault =
    pool.find((t) => t.languageId === languageId && t.isDefault) ??
    pool.find((t) => t.languageId === languageId) ??
    pool.find((t) => t.isDefault) ??
    pool[0];
  return byLangDefault?.id ?? 'tpl_my_general';
}

export function resolveTemplateBodyForProject(
  settings: StudioSettings,
  project: VideoProject,
): string {
  const pool = settings.templates.length > 0 ? settings.templates : DEFAULT_PROMPT_TEMPLATES;
  const match =
    pool.find((t) => t.id === project.templateId) ??
    DEFAULT_PROMPT_TEMPLATES.find((t) => t.id === project.templateId) ??
    pool.find((t) => t.languageId === project.languageId && t.isDefault) ??
    pool[0];
  return match?.body ?? '{{segment_text}}';
}
