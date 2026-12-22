import crypto from 'node:crypto';
import fs from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { getLanguagePack } from '../domain/language-packs/registry.js';
import { reconcileProjectStatus } from '../domain/pipeline-state-machine.js';
import {
  DEFAULT_CAMERA_MOTION_TEXT,
  extractReusablePromptTemplate,
  resolveSegmentPrompt,
} from '../domain/prompt-renderer.js';
import { recalculateProjectPlan } from '../domain/script-splitter.js';
import { resolveSubtitlePreset } from '../domain/subtitle-presets.js';
import {
  ingestImageSource,
  type IngestImageOptions,
} from '../infrastructure/media/image-fetcher.js';
import type {
  PersistenceClient,
} from '../infrastructure/persistence/persistence-client.js';
import type {
  AddProjectAssetsResponse,
  ApplySegmentPromptRequest,
  ApplySegmentPromptResponse,
  CreateProjectRequest,
  ImportClipboardProjectsRequest,
  ImportClipboardProjectsResponse,
  PipelineRuntimeStatus,
  RerunSegmentRequest,
  StudioSnapshot,
} from '../shared/api-contract.js';
import { SSE_EVENTS } from '../shared/ipc-channels.js';
import {
  estimateGenerationCredits,
  findModelSpec,
  isRetiredFlowModelId,
  normalizeModelSpecPricing,
  resolveDurationForSpeechSec,
  resolveSupportedDuration,
  type FlowModelId,
  type FlowPlanTier,
  type ModelId,
  type VideoResolution,
} from '../shared/platform-models.js';
import {
  ClipboardColumnMappingSchema,
  createIdleBatchWorkflowStatus,
  DEFAULT_PROMPT_TEMPLATES,
  DEFAULT_STUDIO_SETTINGS,
  DEFAULT_SUBTITLE_PRESETS,
  StudioSettingsPatchSchema,
  StudioSettingsSchema,
  VideoProjectPatchSchema,
  VideoSegmentPatchSchema,
  type BatchWorkflowStatus,
  type BrowserWorkerState,
  type ComponentCenterStatus,
  type CreditCalibrationSuggestion,
  type FlowProbedModelInfo,
  type MediaAsset,
  type StudioSettings,
  type StudioSettingsPatch,
  type SubtitleBatchRow,
  type VideoProject,
  type VideoProjectPatch,
  type VideoSegment,
  type VideoSegmentPatch,
} from '../shared/types.js';
import type { StudioEventHub } from './event-hub.js';
import {
  ALLOWED_DROP_IMAGE_EXTS,
  cloneProject,
  cloneSettings,
  defaultEmptyComponentsStatus,
  defaultIdlePipelineStatus,
  isStrictSubpath,
  resolveDefaultTemplateId,
  resolveInitialModelAndPlatform,
  resolveTemplateBodyForProject,
  toStudioLogEntry,
  TRANSIENT_SEGMENT_STATUSES,
} from './project-service-helpers.js';

function recoverSpeechClip(seg: VideoSegment): VideoSegment | null {
  const report = seg.speechQaReport;
  const fallback = seg.qaFallback;
  const legacy = seg.status === 'needs_check' && seg.error?.startsWith('语音质检未通过');
  const file = fallback?.videoPath ?? (legacy ? seg.videoPath : null);
  if (!report || !file) return null;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || !stat.size) return null;
  } catch {
    return null;
  }
  const missing = report.reasonCodes.some(code =>
    ['no_speech_detected', 'speech_cutoff_at_eof', 'low_speech_coverage', 'duration_shortfall_cutoff'].includes(code));
  return {
    ...seg, ...fallback, status: 'ready', progress: 100, error: null, qaFallback: null, awaitingClaim: false,
    speechQaStatus: missing ? 'failed' : 'warn',
    speechQaReport: missing ? report : { ...report, status: 'warn', severity: 'warn', passed: true },
    failoverNote: fallback ? '补跑未完成，已保留原片，建议复听' : null,
    updatedAt: Date.now(),
  };
}

// Automatic plan migrations must not discard failed siblings, retained files
// or retry history, even if none of the clips has passed quality checks yet.
function hasUnstartedPlan(project: VideoProject): boolean {
  return project.segments.every((s) =>
    s.status === 'pending' && !s.videoPath && !s.mediaId && !s.retryCount &&
    !s.pageRetryCount && !s.audioRetryCount && !s.qaRetryCount && s.speechQaStatus !== 'retrying',
  );
}

export class ServiceHttpError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  public constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'ServiceHttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface ProjectServiceSnapshotProviders {
  getBrowsers?: () => BrowserWorkerState[];
  getPipelineStatus?: () => PipelineRuntimeStatus;
  getBatchStatus?: () => BatchWorkflowStatus;
  getComponentsStatus?: () => Promise<ComponentCenterStatus>;
  getCalibrationSuggestions?: () => CreditCalibrationSuggestion[];
  listSubtitleRows?: () => Promise<SubtitleBatchRow[]>;
}

export interface ProjectServiceOptions {
  persistence: PersistenceClient;
  eventHub: StudioEventHub;
  assetCacheRootDir: string;
  version?: string;
  getFfmpegPath?: () => Promise<string | null> | string | null;
  imageFetchOptions?: Pick<
    IngestImageOptions,
    'allowLoopbackForTest' | 'fetchFn' | 'lookupFn' | 'maxImageBytes' | 'timeoutMs'
  >;
  onSettingsUpdated?: (settings: StudioSettings) => void | Promise<void>;
  snapshotProviders?: ProjectServiceSnapshotProviders;
}

/**
 * Application service owning StudioSettings and VideoProject lifecycle,
 * backed by SQLite PersistenceClient and synchronized over StudioEventHub.
 */
export class ProjectService {
  private readonly persistence: PersistenceClient;
  private readonly eventHub: StudioEventHub;
  public readonly assetCacheRootDir: string;
  private readonly version: string;
  private readonly getFfmpegPath?: () => Promise<string | null> | string | null;
  private readonly imageFetchOptions?: ProjectServiceOptions['imageFetchOptions'];
  private readonly onSettingsUpdated?: ProjectServiceOptions['onSettingsUpdated'];
  private snapshotProviders: ProjectServiceSnapshotProviders;

  private settings: StudioSettings = cloneSettings(DEFAULT_STUDIO_SETTINGS);
  private readonly projects = new Map<string, VideoProject>();
  private readonly projectMutexes = new Map<string, Promise<void>>();
  private initialized = false;

  private async withProjectLock<T>(
    projectId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.projectMutexes.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextTail = prev.then(
      () => gate,
      () => gate,
    );
    this.projectMutexes.set(projectId, nextTail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.projectMutexes.get(projectId) === nextTail) {
        this.projectMutexes.delete(projectId);
      }
    }
  }

  public constructor(options: ProjectServiceOptions) {
    this.persistence = options.persistence;
    this.eventHub = options.eventHub;
    this.assetCacheRootDir = path.resolve(options.assetCacheRootDir);
    this.version = options.version ?? '1.0.1';
    this.getFfmpegPath = options.getFfmpegPath;
    this.imageFetchOptions = options.imageFetchOptions;
    this.onSettingsUpdated = options.onSettingsUpdated;
    this.snapshotProviders = options.snapshotProviders ?? {};
  }

  public setSnapshotProviders(providers: ProjectServiceSnapshotProviders): void {
    this.snapshotProviders = { ...this.snapshotProviders, ...providers };
  }

  public async initialize(): Promise<void> {
    if (this.initialized) return;

    const loadedSettings = await this.persistence.getSettings();
    const storedPresets =
      Array.isArray(loadedSettings.subtitlePresets) && loadedSettings.subtitlePresets.length > 0
        ? loadedSettings.subtitlePresets
        : DEFAULT_SUBTITLE_PRESETS.map((p) => structuredClone(p));
    // Upgrade only the untouched, previously shipped speech preset. Existing
    // projects have their own budgets, including custom and completed work.
    const speechDefault = DEFAULT_SUBTITLE_PRESETS.find(p => p.id === 'preset_my_speech')!;
    const rawPresets = storedPresets.map(preset =>
      preset.id === speechDefault.id && preset.updatedAt === 0 &&
      preset.segmentSplitDefaults.maxUnitsPerSegment === 38 &&
      preset.segmentSplitDefaults.unitsPerSec === 4.5
        ? { ...preset, segmentSplitDefaults: { ...speechDefault.segmentSplitDefaults } }
        : preset,
    );
    const presetSynced = rawPresets.some((preset, i) => preset !== storedPresets[i]);
    const resolvedDefaultPreset = resolveSubtitlePreset(
      {
        subtitlePresets: rawPresets,
        defaultSubtitlePresetId: loadedSettings.defaultSubtitlePresetId ?? 'preset_my_speech',
      },
      loadedSettings.defaultSubtitlePresetId,
    );
    const normalizedModelSpecs = loadedSettings.modelSpecs.map((spec) =>
      normalizeModelSpecPricing(spec),
    );
    const pricingRepaired = normalizedModelSpecs.some(
      (spec, idx) => spec !== loadedSettings.modelSpecs[idx],
    );
    const syncedTemplateIds = new Set(['tpl_my_general', 'tpl_my_stage', 'tpl_my_walking']);
    let templatesSynced = false;
    const syncedTemplates = loadedSettings.templates.map((tpl) => {
      if (tpl.updatedAt === 0 && syncedTemplateIds.has(tpl.id)) {
        const latest = DEFAULT_PROMPT_TEMPLATES.find((d) => d.id === tpl.id);
        if (latest && latest.body !== tpl.body) {
          templatesSynced = true;
          return { ...tpl, body: latest.body };
        }
      }
      return tpl;
    });
    const needsMmsThresholdUpgrade =
      loadedSettings.speechQa && Math.abs(loadedSettings.speechQa.minMmsConfidence - 0.45) < 0.001;
    const syncedSpeechQa = needsMmsThresholdUpgrade
      ? { ...loadedSettings.speechQa, minMmsConfidence: 0.55 }
      : loadedSettings.speechQa;
    this.settings = {
      ...loadedSettings,
      modelSpecs: normalizedModelSpecs,
      templates: syncedTemplates,
      speechQa: syncedSpeechQa,
      defaultSubtitlePresetId: resolvedDefaultPreset.id,
      subtitlePresets: rawPresets,
    };
    if (pricingRepaired || templatesSynced || needsMmsThresholdUpgrade || presetSynced) {
      await this.persistence.saveSettings(this.settings);
    }
    const loadedProjects = await this.persistence.listProjects();
    this.projects.clear();

    const now = Date.now();
    for (const proj of loadedProjects) {
      let mutated = false;
      const recoveredSegments = proj.segments.map((seg) => {
        // Older manually accepted clips can retain a contradictory alignment-only failure report.
        const old = seg.speechQaReport;
        if (seg.status === 'ready' && seg.videoPath && seg.speechQaStatus === 'passed' &&
            old?.severity === 'fail' && old.reasonCodes.length > 0 &&
            old.reasonCodes.every(code => code === 'low_alignment_confidence' || code === 'trailing_speech_unaligned')) {
          mutated = true;
          return { ...seg, speechQaStatus: 'warn' as const,
            speechQaReport: { ...old, passed: true, status: 'warn' as const, severity: 'warn' as const } };
        }
        const recovered = recoverSpeechClip(seg);
        if (recovered) {
          mutated = true;
          return recovered;
        }
        if (seg.status === 'pending' && seg.speechQaStatus === 'retrying') {
          mutated = true;
          return {
            ...seg,
            status: 'needs_check' as const,
            speechQaStatus: 'failed' as const,
            failoverNote: null,
            error: '上次自动质检重跑已中断，请核查后手动恢复',
            updatedAt: now,
          };
        }
        // A browser job may outlive Studio. Keep its identity for automatic claim on reconnect.
        if (!seg.videoPath && (seg.status === 'polling' || seg.status === 'downloading' ||
            seg.status === 'qc_checking' || seg.status === 'submitting' || seg.status === 'ready' ||
            (TRANSIENT_SEGMENT_STATUSES.has(seg.status) && seg.mediaId))) {
          mutated = true;
          return {
            ...seg, status: 'needs_check' as const, awaitingClaim: true, progress: 0,
            error: '上次生成中断，正在等待认领原片，避免重复提交',
            failoverNote: '恢复连接或再次运行时会先查找原片。确认没有成片后可手动重跑。',
            updatedAt: now,
          };
        }
        if (TRANSIENT_SEGMENT_STATUSES.has(seg.status)) {
          mutated = true;
          return {
            ...seg,
            status: 'pending' as const,
            progress: 0,
            assignedClientId: null,
            assignedEmail: null,
            assignedPlatform: null,
            updatedAt: now,
          };
        }
        return seg;
      });

      let recoveredStatus = proj.status;
      let clearError = false;
      if (
        proj.status === 'running' ||
        proj.status === 'concatenating' ||
        proj.status === 'aligning_subtitles'
      ) {
        mutated = true;
        recoveredStatus = reconcileProjectStatus({ ...proj, segments: recoveredSegments }, {
          isProjectActivelyScheduled: false,
          hasInFlightInProject: false,
          isPostProcessing: false,
        });
      } else if (
        proj.status === 'partial_failed' &&
        recoveredSegments.every((s) => s.status === 'pending' || s.status === 'ready')
      ) {
        recoveredStatus = recoveredSegments.length > 0 ? 'ready' : 'draft';
        clearError = true;
        mutated = true;
      } else if (
        proj.status === 'failed' &&
        (recoveredSegments.length === 0 ||
          recoveredSegments.every((s) => s.status === 'pending') ||
          (!proj.error &&
            recoveredSegments.every((s) => s.status === 'pending' || s.status === 'ready')))
      ) {
        recoveredStatus = recoveredSegments.length > 0 ? 'ready' : 'draft';
        clearError = true;
        mutated = true;
      }

      let finalProj: VideoProject = mutated
        ? {
            ...proj,
            status: recoveredStatus,
            ...(clearError ? { error: null } : {}),
            segments: recoveredSegments,
            updatedAt: now,
          }
        : proj;

      if (
        finalProj.platform === 'flow' &&
        finalProj.status !== 'running' &&
        finalProj.status !== 'concatenating' &&
        finalProj.status !== 'aligning_subtitles' &&
        finalProj.status !== 'done' &&
        !finalProj.finalVideoPath &&
        hasUnstartedPlan(proj)
      ) {
        const myPack = getLanguagePack('my');
        const needsModelSync =
          finalProj.modelId === 'vids_default' || isRetiredFlowModelId(finalProj.modelId);
        const isLegacyBurmeseRate =
          finalProj.languageId === 'my' &&
          (Math.abs(finalProj.syllablesPerSec - 3.8) < 0.01 ||
            Math.abs(finalProj.syllablesPerSec - 3.25) < 0.01 ||
            Math.abs(finalProj.syllablesPerSec - 4.5) < 0.01);
        const isLegacyBurmeseMax =
          finalProj.languageId === 'my' &&
          (finalProj.maxSyllablesPerSegment === 26 ||
            finalProj.maxSyllablesPerSegment === 28);
        const missingSpeechEstimate = finalProj.segments.some(
          (s) => s.estimatedSpeechSec === undefined,
        );
        const effectiveProjModelId = needsModelSync
          ? this.settings.flowPrimaryModelId
          : finalProj.modelId;
        const targetSpec = findModelSpec(effectiveProjModelId, this.settings.modelSpecs);
        const hasUnsupportedDuration = finalProj.segments.some(
          (s) => !targetSpec.supportedDurations.includes(s.targetDurationSec),
        );

        if (
          needsModelSync ||
          isLegacyBurmeseRate ||
          isLegacyBurmeseMax ||
          missingSpeechEstimate ||
          hasUnsupportedDuration
        ) {
          const syncPatch: VideoProjectPatch = {};
          if (needsModelSync) {
            syncPatch.modelId = this.settings.flowPrimaryModelId;
          }
          if (isLegacyBurmeseRate) {
            syncPatch.syllablesPerSec = myPack.defaultSyllablesPerSec;
          }
          if (isLegacyBurmeseMax) {
            syncPatch.maxSyllablesPerSegment = myPack.defaultMaxSyllablesPerSegment;
          }
          finalProj = recalculateProjectPlan({
            project: finalProj,
            patch: syncPatch,
            templates: this.settings.templates,
            customSpecs: this.settings.modelSpecs,
            immediateSpeechEnabled: this.settings.promptImmediateSpeechEnabled ?? true,
            now,
          });
          mutated = true;
        }
      }

      this.projects.set(finalProj.id, finalProj);
      if (mutated) {
        await this.persistence.upsertProject(finalProj);
      }
    }

    this.initialized = true;
  }

  public getSettings(): StudioSettings {
    return cloneSettings(this.settings);
  }

  public async patchSettings(rawPatch: StudioSettingsPatch): Promise<StudioSettings> {
    const parsedPatch = StudioSettingsPatchSchema.safeParse(rawPatch);
    if (!parsedPatch.success) {
      throw new ServiceHttpError(
        400,
        'INVALID_SETTINGS_PATCH',
        parsedPatch.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      );
    }

    const patch = parsedPatch.data;
    const syncedPrimaryFlowId: FlowModelId =
      patch.flowPrimaryModelId ??
      (patch.defaultModelId && patch.defaultModelId !== 'vids_default'
        ? patch.defaultModelId
        : this.settings.flowPrimaryModelId);
    const syncedDefaultModelId: ModelId =
      patch.flowPrimaryModelId !== undefined && patch.defaultModelId === undefined
        ? patch.flowPrimaryModelId
        : (patch.defaultModelId ?? this.settings.defaultModelId);

    const candidate: StudioSettings = {
      ...this.settings,
      ...patch,
      flowPrimaryModelId: syncedPrimaryFlowId,
      defaultModelId: syncedDefaultModelId,
      alignment: patch.alignment
        ? { ...this.settings.alignment, ...patch.alignment }
        : { ...this.settings.alignment },
      export: patch.export
        ? { ...this.settings.export, ...patch.export }
        : { ...this.settings.export },
      silenceTrim: patch.silenceTrim
        ? { ...this.settings.silenceTrim, ...patch.silenceTrim }
        : { ...this.settings.silenceTrim },
      speechQa: patch.speechQa
        ? { ...this.settings.speechQa, ...patch.speechQa }
        : { ...this.settings.speechQa },
      promptImmediateSpeechEnabled:
        patch.promptImmediateSpeechEnabled ?? this.settings.promptImmediateSpeechEnabled ?? true,
      clipboardMapping: patch.clipboardMapping
        ? { ...patch.clipboardMapping }
        : { ...this.settings.clipboardMapping },
      modelSpecs: patch.modelSpecs
        ? structuredClone(patch.modelSpecs)
        : structuredClone(this.settings.modelSpecs),
      templates: patch.templates
        ? structuredClone(patch.templates)
        : structuredClone(this.settings.templates),
      pronunciationDict: patch.pronunciationDict
        ? structuredClone(patch.pronunciationDict)
        : structuredClone(this.settings.pronunciationDict),
      subtitlePresets:
        patch.subtitlePresets && patch.subtitlePresets.length > 0
          ? structuredClone(patch.subtitlePresets)
          : structuredClone(this.settings.subtitlePresets),
    };
    candidate.defaultSubtitlePresetId = resolveSubtitlePreset(
      candidate,
      patch.defaultSubtitlePresetId ?? candidate.defaultSubtitlePresetId,
    ).id;

    const previousPrimaryFlowId = this.settings.flowPrimaryModelId;
    const validated = StudioSettingsSchema.parse(candidate);
    const modelPolicyChanged =
      validated.flowPrimaryModelId !== this.settings.flowPrimaryModelId ||
      JSON.stringify(validated.modelSpecs) !== JSON.stringify(this.settings.modelSpecs);

    await this.persistence.saveSettings(validated);
    this.settings = validated;

    if (modelPolicyChanged) {
      await this.recalculateFlowProjectsForSettings(validated, previousPrimaryFlowId);
    }

    if (this.onSettingsUpdated) {
      await this.onSettingsUpdated(cloneSettings(validated));
    }

    return cloneSettings(validated);
  }

  private async recalculateFlowProjectsForSettings(
    settings: StudioSettings,
    previousPrimaryFlowId: FlowModelId,
  ): Promise<void> {
    const now = Date.now();
    for (const projId of Array.from(this.projects.keys())) {
      await this.withProjectLock(projId, async () => {
        const proj = this.projects.get(projId);
        if (!proj || proj.platform !== 'flow') return;
        if (
          proj.status === 'running' ||
          proj.status === 'concatenating' ||
          proj.status === 'aligning_subtitles' ||
          proj.status === 'done' ||
          Boolean(proj.finalVideoPath) ||
          !hasUnstartedPlan(proj)
        ) {
          return;
        }
        const followsClusterDefault =
          proj.modelId === previousPrimaryFlowId ||
          proj.modelId === 'vids_default' ||
          isRetiredFlowModelId(proj.modelId);
        if (!followsClusterDefault) {
          return;
        }
        const nextProj = recalculateProjectPlan({
          project: proj,
          patch: { modelId: settings.flowPrimaryModelId },
          templates: settings.templates,
          customSpecs: settings.modelSpecs,
          immediateSpeechEnabled: settings.promptImmediateSpeechEnabled ?? true,
          now,
        });
        await this.persistence.upsertProject(nextProj);
        this.projects.set(nextProj.id, nextProj);
        this.eventHub.broadcast(SSE_EVENTS.projectUpdated, cloneProject(nextProj));
      });
    }
  }

  public async syncProbedFlowModelSpecs(probe: {
    planTier?: FlowPlanTier;
    activeModelId: FlowModelId | null;
    activeModelCost: number | null;
    activeDurations: number[];
    hasDurationControl?: boolean | null;
    activeDurationSec?: number | null;
    activeResolution?: VideoResolution | null;
    probedModels: FlowProbedModelInfo[];
  }): Promise<boolean> {
    const updateByModelId = new Map<
      FlowModelId,
      {
        label: string;
        cost: number | null;
        durations?: number[];
        hasDurationControl?: boolean;
        activeDurationSec?: number | null;
        isUnlimited?: boolean;
        isActive?: boolean;
      }
    >();
    for (const item of probe.probedModels) {
      if (!item.id) continue;
      updateByModelId.set(item.id, {
        label: item.label,
        cost: item.creditCost,
        durations: item.supportedDurations,
        hasDurationControl: item.hasDurationControl,
        isUnlimited: item.isUnlimited ?? item.creditCost === 0,
        isActive: item.id === probe.activeModelId,
      });
    }
    if (probe.activeModelId) {
      const prev = updateByModelId.get(probe.activeModelId);
      const effectiveCost = probe.activeModelCost ?? prev?.cost ?? null;
      const effectiveHasDurCtrl =
        typeof probe.hasDurationControl === 'boolean'
          ? probe.hasDurationControl
          : prev?.hasDurationControl;
      const effectiveDurations =
        effectiveHasDurCtrl === false
          ? [probe.activeDurationSec ?? probe.activeDurations[0] ?? prev?.durations?.[0] ?? 8]
          : probe.activeDurations.length > 0
            ? probe.activeDurations
            : prev?.durations;
      updateByModelId.set(probe.activeModelId, {
        label: prev?.label ?? probe.activeModelId,
        cost: effectiveCost,
        durations: effectiveDurations,
        hasDurationControl: effectiveHasDurCtrl,
        activeDurationSec: probe.activeDurationSec ?? null,
        isUnlimited: prev?.isUnlimited ?? effectiveCost === 0,
        isActive: true,
      });
    }
    if (updateByModelId.size === 0) return false;

    const isUltraProbe = probe.planTier === 'ultra';
    const resKey: VideoResolution = probe.activeResolution ?? '720p';
    let changed = false;
    const seenSpecIds = new Set<string>();
    const nextSpecs = this.settings.modelSpecs.map((spec) => {
      seenSpecIds.add(spec.id);
      if (spec.platform !== 'flow') return spec;
      const update = updateByModelId.get(spec.id as FlowModelId);
      if (!update) return spec;

      let specChanged = false;
      const isCanonicalFixed8Lite =
        spec.id === 'veo_3_1_lite' || spec.id === 'veo_3_1_lite_low_priority';
      let nextSupported: number[];
      let nextDefaultDuration = spec.defaultDurationSec;
      if (isCanonicalFixed8Lite) {
        // Keep built-in Veo 3.1 - Lite & Lower Priority canonical fixed-8s in cluster settings
        // (even if Ultra UI renders 4/6/8s toggles) to prevent settings flip-flop across restarts.
        nextSupported = [8];
        nextDefaultDuration = 8;
      } else if (update.hasDurationControl === false) {
        const fixedDur = update.activeDurationSec ?? update.durations?.[0] ?? 8;
        nextSupported = [fixedDur];
        nextDefaultDuration = fixedDur;
      } else if (
        update.durations &&
        (update.durations.length >= 2 ||
          (update.durations.length === 1 && spec.supportedDurations.length <= 1))
      ) {
        const filtered =
          spec.id === 'omni_1_2_flash'
            ? update.durations.filter((d) => d >= 3 && d <= 10)
            : update.durations;
        nextSupported =
          filtered.length >= 2
            ? [...filtered].sort((a, b) => a - b)
            : [...spec.supportedDurations];
        if (!nextSupported.includes(nextDefaultDuration)) {
          nextDefaultDuration = nextSupported.includes(8) ? 8 : nextSupported[0]!;
        }
      } else {
        nextSupported = [...spec.supportedDurations];
      }
      if (
        JSON.stringify(nextSupported) !== JSON.stringify(spec.supportedDurations) ||
        nextDefaultDuration !== spec.defaultDurationSec
      ) {
        specChanged = true;
      }

      const nextResTables: Record<VideoResolution, Record<string, number>> = {
        '720p': { ...spec.creditCostByResolution['720p'] },
        '1080p': { ...spec.creditCostByResolution['1080p'] },
      };
      const nextUltra = spec.ultraCreditCostByResolution
        ? {
            '720p': { ...spec.ultraCreditCostByResolution['720p'] },
            '1080p': { ...spec.ultraCreditCostByResolution['1080p'] },
          }
        : undefined;

      // For non-active dropdown menu items, never apply the active model's 1080p resolution to another model's badge.
      const effectiveResKey: VideoResolution = update.isActive ? resKey : '720p';

      if (
        !spec.isUnlimited &&
        update.cost !== null &&
        Number.isFinite(update.cost)
      ) {
        const rounded = Math.max(0, Math.round(update.cost));
        const hasExactDurationCoord =
          nextSupported.length === 1 ||
          (Boolean(update.isActive) &&
            typeof update.activeDurationSec === 'number' &&
            Number.isInteger(update.activeDurationSec) &&
            nextSupported.includes(update.activeDurationSec));
        const durKey =
          nextSupported.length === 1
            ? String(nextSupported[0])
            : hasExactDurationCoord && update.activeDurationSec != null
              ? String(update.activeDurationSec)
              : String(nextDefaultDuration);

        if (isUltraProbe && (nextUltra || spec.id === 'veo_3_1_lite')) {
          const ultraTable = nextUltra ?? {
            '720p': { ...nextResTables['720p'] },
            '1080p': { ...nextResTables['1080p'] },
          };
          if (ultraTable[effectiveResKey][durKey] !== rounded) {
            ultraTable[effectiveResKey][durKey] = rounded;
            specChanged = true;
          }
          const candidateUltra = normalizeModelSpecPricing({
            ...spec,
            supportedDurations: nextSupported,
            defaultDurationSec: nextDefaultDuration,
            ultraCreditCostByResolution: ultraTable,
          });
          if (specChanged || JSON.stringify(candidateUltra) !== JSON.stringify(spec)) {
            changed = true;
            return candidateUltra;
          }
          return spec;
        }

        const targetResMap = nextResTables[effectiveResKey];
        if (hasExactDurationCoord) {
          if (targetResMap[durKey] !== rounded) {
            targetResMap[durKey] = rounded;
            specChanged = true;
          }
        } else {
          // Legacy fallback when exact duration coordinate wasn't reported: avoid polluting defaultDurationSec with another tier's cost.
          const positiveCosts = Object.entries(targetResMap).filter(
            ([, v]) => typeof v === 'number' && Number.isFinite(v) && v > 0,
          );
          const isVariableDurationPricing =
            nextSupported.length > 1 &&
            new Set(positiveCosts.map(([, v]) => v)).size > 1;
          const collidesWithOtherDuration =
            isVariableDurationPricing &&
            positiveCosts.some(([k, v]) => k !== durKey && v === rounded);
          if (!collidesWithOtherDuration && targetResMap[durKey] !== rounded) {
            targetResMap[durKey] = rounded;
            specChanged = true;
          }
        }
      }

      const candidateSpec = normalizeModelSpecPricing({
        ...spec,
        supportedDurations: nextSupported,
        defaultDurationSec: nextDefaultDuration,
        creditCostByResolution: nextResTables,
        ...(nextUltra ? { ultraCreditCostByResolution: nextUltra } : {}),
      });
      if (!specChanged && JSON.stringify(candidateSpec) === JSON.stringify(spec)) {
        return spec;
      }
      changed = true;
      return candidateSpec;
    });

    // Auto-register any unseen dynamic Flow model discovered in the live browser menu (never resurrect retired models)
    for (const [modelId, discovered] of updateByModelId.entries()) {
      if (seenSpecIds.has(modelId) || isRetiredFlowModelId(modelId)) continue;
      seenSpecIds.add(modelId);
      const durations =
        discovered.hasDurationControl === false
          ? [discovered.activeDurationSec ?? discovered.durations?.[0] ?? 8]
          : discovered.durations && discovered.durations.length > 0
            ? [...discovered.durations].sort((a, b) => a - b)
            : [8];
      const defaultDur = durations.includes(8) ? 8 : durations[0]!;
      const unitCost =
        discovered.isUnlimited || discovered.cost === 0
          ? 0
          : Math.max(0, Math.round(discovered.cost ?? 12));
      const costMap720: Record<string, number> = {};
      const costMap1080: Record<string, number> = {};
      for (const d of durations) {
        if (resKey === '1080p') {
          costMap1080[String(d)] = unitCost;
          costMap720[String(d)] = unitCost === 0 ? 0 : Math.max(1, Math.round(unitCost / 2));
        } else {
          costMap720[String(d)] = unitCost;
          costMap1080[String(d)] = unitCost === 0 ? 0 : unitCost * 2;
        }
      }
      nextSpecs.push({
        id: modelId,
        platform: 'flow',
        displayName: discovered.label || modelId,
        quotaType: 'credits',
        supportedDurations: durations,
        defaultDurationSec: defaultDur,
        supportsEndFrame: true,
        supportsResolution: ['720p', '1080p'],
        creditCostByResolution: {
          '720p': costMap720,
          '1080p': costMap1080,
        },
        isUnlimited: Boolean(discovered.isUnlimited || unitCost === 0),
        isDynamic: true,
        planRequirement: discovered.isUnlimited ? 'ultra' : 'any',
      });
      changed = true;
    }

    if (!changed) return false;
    await this.patchSettings({ modelSpecs: nextSpecs });
    return true;
  }

  public listProjects(): VideoProject[] {
    return Array.from(this.projects.values())
      .sort((a, b) =>
        a.orderIndex !== b.orderIndex ? a.orderIndex - b.orderIndex : a.createdAt - b.createdAt,
      )
      .map(cloneProject);
  }

  public getProject(id: string): VideoProject | null {
    const found = this.projects.get(id);
    return found ? cloneProject(found) : null;
  }

  public async saveProject(
    project: VideoProject,
    emitEvent = true,
    mode: 'replace' | 'statusOnly' = 'replace',
  ): Promise<VideoProject> {
    return this.withProjectLock(project.id, async () => {
      // A download may have committed while the scheduler waited for this lock.
      const latest = this.projects.get(project.id);
      if (mode === 'statusOnly' && !latest) {
        throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', '项目已不存在');
      }
      const stored = mode === 'statusOnly' && latest
        ? { ...latest, status: project.status, error: project.error, updatedAt: Date.now() }
        : cloneProject(project);
      await this.persistence.upsertProject(stored);
      this.projects.set(stored.id, stored);
      if (emitEvent) {
        this.eventHub.broadcast(SSE_EVENTS.projectUpdated, cloneProject(stored));
      }
      return cloneProject(stored);
    });
  }

  public async updateSegmentState(
    projectId: string,
    segmentId: string,
    updater: (segment: VideoSegment) => VideoSegment,
    options: { broadcastProject?: boolean } = {},
  ): Promise<{ project: VideoProject; segment: VideoSegment } | null> {
    return this.withProjectLock(projectId, async () => {
      const current = this.projects.get(projectId);
      if (!current) return null;

      const idx = current.segments.findIndex((s) => s.id === segmentId);
      if (idx < 0) return null;
      const existingSeg = current.segments[idx];
      if (!existingSeg) return null;

      let nextSeg = updater(structuredClone(existingSeg));
      if (existingSeg.qaFallback && (nextSeg.status === 'failed' || nextSeg.status === 'needs_check' ||
          (nextSeg.status === 'pending' && existingSeg.status !== 'pending'))) {
        nextSeg = recoverSpeechClip(existingSeg) ?? nextSeg;
      }
      const nextSegments = [...current.segments];
      nextSegments[idx] = nextSeg;

      const updatedProject: VideoProject = {
        ...current,
        segments: nextSegments,
        updatedAt: Date.now(),
      };

      await this.persistence.upsertProject(updatedProject);
      this.projects.set(projectId, updatedProject);

      this.eventHub.broadcast(SSE_EVENTS.segmentUpdated, {
        projectId,
        segment: structuredClone(nextSeg),
      });
      if (options.broadcastProject) {
        this.eventHub.broadcast(SSE_EVENTS.projectUpdated, cloneProject(updatedProject));
      }

      return {
        project: cloneProject(updatedProject),
        segment: structuredClone(nextSeg),
      };
    });
  }

  private nextOrderIndex(): number {
    let maxOrder = -1;
    for (const proj of this.projects.values()) {
      if (proj.orderIndex > maxOrder) {
        maxOrder = proj.orderIndex;
      }
    }
    return maxOrder + 1;
  }

  private async ingestSourcesForProject(
    projectId: string,
    sources: ReadonlyArray<string>,
    existingAssets: ReadonlyArray<MediaAsset>,
  ): Promise<{
    assets: MediaAsset[];
    addedCount: number;
    deduplicatedCount: number;
    warnings: string[];
  }> {
    const cacheDir = path.join(this.assetCacheRootDir, projectId);
    const ffmpegPath = this.getFfmpegPath ? await this.getFfmpegPath() : null;

    const combined: MediaAsset[] = existingAssets.map((a) => ({ ...a }));
    let addedCount = 0;
    let deduplicatedCount = 0;
    const warnings: string[] = [];

    const expandedSources: string[] = [];
    for (const rawSource of sources) {
      const trimmed = typeof rawSource === 'string' ? rawSource.trim() : '';
      if (!trimmed) continue;
      if (!/^https?:\/\//i.test(trimmed)) {
        try {
          if (fs.existsSync(trimmed) && fs.statSync(trimmed).isDirectory()) {
            const entries = fs
              .readdirSync(trimmed, { withFileTypes: true })
              .filter(
                (entry) =>
                  entry.isFile() &&
                  ALLOWED_DROP_IMAGE_EXTS.has(path.extname(entry.name).toLowerCase()),
              )
              .sort((a, b) =>
                a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
              );
            for (const entry of entries) {
              expandedSources.push(path.join(trimmed, entry.name));
            }
            continue;
          }
        } catch {
          // Fall back to regular source ingestion error reporting.
        }
      }
      expandedSources.push(trimmed);
    }

    for (const trimmed of expandedSources) {
      try {
        const res = await ingestImageSource({
          input: trimmed,
          projectId,
          cacheDir,
          startingOrderIndex: combined.length,
          existingAssets: combined,
          ffmpegPath,
          ...this.imageFetchOptions,
        });
        for (const asset of res.assets) {
          combined.push(asset);
        }
        addedCount += res.assets.length;
        deduplicatedCount += res.deduplicatedCount;
        warnings.push(...res.warnings);
      } catch (err: unknown) {
        const reason = err instanceof Error ? err.message : String(err);
        warnings.push(`图片源导入失败 (${trimmed}): ${reason}`);
      }
    }

    const reindexed = combined.map((asset, idx) => ({
      ...asset,
      orderIndex: idx,
    }));

    return {
      assets: reindexed,
      addedCount,
      deduplicatedCount,
      warnings,
    };
  }

  public async createProject(req: CreateProjectRequest = {}): Promise<VideoProject> {
    const { project } = await this.createProjectInternal(req);
    return project;
  }

  private async createProjectInternal(
    req: CreateProjectRequest,
  ): Promise<{ project: VideoProject; warnings: string[] }> {
    const now = Date.now();
    const orderIndex = this.nextOrderIndex();
    const id = `proj_${crypto.randomUUID().slice(0, 12)}`;

    const presetsPool =
      this.settings.subtitlePresets.length > 0
        ? this.settings.subtitlePresets
        : DEFAULT_SUBTITLE_PRESETS;
    const requestedPresetId =
      typeof req.subtitlePresetId === 'string' && req.subtitlePresetId.trim().length > 0
        ? req.subtitlePresetId.trim()
        : '';
    const requestedLanguageId =
      typeof req.languageId === 'string' && req.languageId.trim().length > 0
        ? req.languageId.trim()
        : '';

    const activeDefaultPreset = resolveSubtitlePreset(this.settings);
    const matchedPreset = requestedPresetId
      ? resolveSubtitlePreset(this.settings, requestedPresetId)
      : requestedLanguageId
        ? (activeDefaultPreset.languageId === requestedLanguageId
            ? activeDefaultPreset
            : presetsPool.find((p) => p.languageId === requestedLanguageId && p.isDefault) ??
              presetsPool.find((p) => p.languageId === requestedLanguageId) ??
              null)
        : activeDefaultPreset;

    const languageId =
      requestedLanguageId ||
      matchedPreset?.languageId ||
      this.settings.defaultLanguageId;
    const subtitlePresetId = matchedPreset?.id ?? null;
    const pack = getLanguagePack(languageId);

    const { platform, modelId } = resolveInitialModelAndPlatform(
      this.settings,
      req.platform,
      req.modelId,
    );
    const spec = findModelSpec(modelId, this.settings.modelSpecs);
    const requestedResolution: VideoResolution = req.resolution ?? this.settings.defaultResolution;
    const resolution: VideoResolution = spec.supportsResolution.includes(requestedResolution)
      ? requestedResolution
      : (spec.supportsResolution[0] ?? '720p');

    const aspectRatio = req.aspectRatio ?? this.settings.defaultAspectRatio;
    const outputsPerPrompt = Math.max(1, Math.min(4, Math.floor(req.outputsPerPrompt ?? 1)));
    const useEndFrames = Boolean(req.useEndFrames ?? false) && spec.supportsEndFrame;
    const autoGenerateSubtitles = Boolean(req.autoGenerateSubtitles ?? true);
    const templateId = resolveDefaultTemplateId(this.settings, languageId, req.templateId);
    const maxSyllablesPerSegment = Math.max(
      6,
      Math.min(
        80,
        Math.floor(
          req.maxSyllablesPerSegment ??
            matchedPreset?.segmentSplitDefaults.maxUnitsPerSegment ??
            pack.defaultMaxSyllablesPerSegment,
        ),
      ),
    );
    const syllablesPerSec = Math.max(
      1,
      Math.min(
        10,
        Number(
          req.syllablesPerSec ??
            matchedPreset?.segmentSplitDefaults.unitsPerSec ??
            pack.defaultSyllablesPerSec,
        ),
      ),
    );
    const name =
      typeof req.name === 'string' && req.name.trim().length > 0
        ? req.name.trim()
        : `视频项目 #${orderIndex + 1}`;
    const outputDir =
      req.outputDir !== undefined
        ? req.outputDir && req.outputDir.trim().length > 0
          ? req.outputDir.trim()
          : null
        : this.settings.defaultOutputDir.trim().length > 0
          ? this.settings.defaultOutputDir.trim()
          : null;

    let assets: MediaAsset[] = [];
    const warnings: string[] = [];
    if (Array.isArray(req.imageSources) && req.imageSources.length > 0) {
      const ingested = await this.ingestSourcesForProject(id, req.imageSources, []);
      assets = ingested.assets;
      warnings.push(...ingested.warnings);
    }

    const baseProject: VideoProject = {
      id,
      orderIndex,
      name,
      sourceType: req.sourceType ?? 'manual',
      languageId,
      rawScript: typeof req.rawScript === 'string' ? req.rawScript : '',
      maxSyllablesPerSegment,
      syllablesPerSec,
      templateId,
      platform,
      modelId,
      resolution,
      aspectRatio,
      outputsPerPrompt,
      useEndFrames,
      autoGenerateSubtitles,
      selected: true,
      status: 'draft',
      estimatedTotalDurationSec: 0,
      estimatedTotalCredits: 0,
      outputDir,
      finalVideoPath: null,
      finalVideoDurationMs: null,
      concatModeUsed: null,
      finalSrtPath: null,
      finalCueCount: null,
      subtitlePresetId,
      subtitleCues: [],
      subtitleScriptLines: [],
      subtitleLocked: false,
      error: null,
      assets,
      segments: [],
      createdAt: now,
      updatedAt: now,
    };

    const planned = recalculateProjectPlan({
      project: baseProject,
      templates: this.settings.templates,
      customSpecs: this.settings.modelSpecs,
      immediateSpeechEnabled: this.settings.promptImmediateSpeechEnabled ?? true,
      now,
    });
    const finalProject: VideoProject = {
      ...planned,
      status: planned.segments.length > 0 ? 'ready' : 'draft',
    };

    await this.persistence.upsertProject(finalProject);
    this.projects.set(finalProject.id, finalProject);
    this.eventHub.broadcast(SSE_EVENTS.projectUpdated, cloneProject(finalProject));

    return { project: cloneProject(finalProject), warnings };
  }

  public async importClipboardProjects(
    req: ImportClipboardProjectsRequest,
  ): Promise<ImportClipboardProjectsResponse> {
    if (!req || !Array.isArray(req.rows)) {
      throw new ServiceHttpError(400, 'INVALID_CLIPBOARD_IMPORT', 'rows array is required');
    }

    if (req.mapping) {
      const parsedMapping = ClipboardColumnMappingSchema.safeParse(req.mapping);
      if (!parsedMapping.success) {
        throw new ServiceHttpError(
          400,
          'INVALID_CLIPBOARD_MAPPING',
          parsedMapping.error.issues.map((i) => i.message).join('; '),
        );
      }
      await this.patchSettings({ clipboardMapping: parsedMapping.data });
    }

    const createdProjects: VideoProject[] = [];
    const warnings: string[] = [];

    for (let i = 0; i < req.rows.length; i++) {
      const row = req.rows[i];
      if (!row) continue;

      const rawScript = typeof row.rawScript === 'string' ? row.rawScript : '';
      const imageSources = Array.isArray(row.imageSources) ? row.imageSources : [];
      if (rawScript.trim().length === 0 && imageSources.length === 0) {
        warnings.push(`第 ${i + 1} 行内容为空，已跳过`);
        continue;
      }

      try {
        const { project, warnings: rowWarnings } = await this.createProjectInternal({
          name: row.name,
          sourceType: 'clipboard_sheets',
          rawScript,
          imageSources,
          platform: req.platform,
          modelId: req.modelId,
          resolution: req.resolution,
          aspectRatio: req.aspectRatio,
          templateId: req.templateId,
          languageId: req.languageId,
          maxSyllablesPerSegment: req.maxSyllablesPerSegment,
          syllablesPerSec: req.syllablesPerSec,
        });
        createdProjects.push(project);
        for (const w of rowWarnings) {
          warnings.push(`[${project.name}] ${w}`);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`第 ${i + 1} 行导入失败: ${msg}`);
      }
    }

    return {
      projects: createdProjects,
      warnings,
    };
  }

  public async patchProject(id: string, rawPatch: VideoProjectPatch): Promise<VideoProject> {
    return this.withProjectLock(id, async () => {
      const existing = this.projects.get(id);
      if (!existing) {
        throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${id}`);
      }

      const parsed = VideoProjectPatchSchema.safeParse(rawPatch);
      if (!parsed.success) {
        throw new ServiceHttpError(
          400,
          'INVALID_PROJECT_PATCH',
          parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        );
      }

      const patch = parsed.data;
      const planAffectingKeys: ReadonlyArray<keyof VideoProjectPatch> = [
        'name',
        'languageId',
        'rawScript',
        'maxSyllablesPerSegment',
        'syllablesPerSec',
        'templateId',
        'platform',
        'modelId',
        'resolution',
        'aspectRatio',
        'outputsPerPrompt',
        'useEndFrames',
      ];
      const affectsPlan = planAffectingKeys.some((k) => patch[k] !== undefined);

      let nextProject: VideoProject;
      if (affectsPlan) {
        const effectiveTargetPlatform = patch.platform ?? existing.platform;
        const isCompletedHistorical =
          existing.status === 'done' || Boolean(existing.finalVideoPath);
        const requestedFlowModelId =
          typeof patch.modelId === 'string' &&
          patch.modelId !== 'vids_default' &&
          !isRetiredFlowModelId(patch.modelId)
            ? patch.modelId
            : null;
        let resolvedFlowModelId: ModelId | undefined = patch.modelId;
        if (effectiveTargetPlatform === 'flow') {
          if (requestedFlowModelId) {
            resolvedFlowModelId = requestedFlowModelId;
          } else if (patch.modelId !== undefined) {
            // Explicitly passed retired or invalid Flow model -> fall back to cluster primary
            resolvedFlowModelId = this.settings.flowPrimaryModelId;
          } else if (existing.platform !== 'flow') {
            // Switching from Vids to Flow without specifying model -> cluster primary
            resolvedFlowModelId = this.settings.flowPrimaryModelId;
          } else if (
            !isCompletedHistorical &&
            (existing.modelId === 'vids_default' || isRetiredFlowModelId(existing.modelId))
          ) {
            resolvedFlowModelId = this.settings.flowPrimaryModelId;
          }
        }
        const enforcedPatch: VideoProjectPatch =
          effectiveTargetPlatform === 'flow' && resolvedFlowModelId !== undefined
            ? { ...patch, modelId: resolvedFlowModelId }
            : patch;
        const recalculated = recalculateProjectPlan({
          project: existing,
          patch: enforcedPatch,
          templates: this.settings.templates,
          customSpecs: this.settings.modelSpecs,
          immediateSpeechEnabled: this.settings.promptImmediateSpeechEnabled ?? true,
          now: Date.now(),
        });
        let nextStatus = recalculated.status;
        let clearError = false;
        if (recalculated.segments.length === 0) {
          nextStatus = 'draft';
          clearError = true;
        } else if (recalculated.status === 'draft') {
          nextStatus = 'ready';
        } else if (
          recalculated.status === 'done' &&
          recalculated.segments.some((s) => s.status !== 'ready')
        ) {
          nextStatus = 'ready';
        } else if (
          (recalculated.status === 'failed' || recalculated.status === 'partial_failed') &&
          recalculated.segments.every((s) => s.status === 'pending' || s.status === 'ready')
        ) {
          nextStatus = 'ready';
          clearError = true;
        }
        nextProject = {
          ...recalculated,
          status: nextStatus,
          ...(clearError ? { error: null } : {}),
        };
      } else {
        nextProject = {
          ...existing,
          ...patch,
          ...(patch.subtitleCues !== undefined
            ? { finalCueCount: patch.subtitleCues.length }
            : {}),
          updatedAt: Date.now(),
        };
      }

      await this.persistence.upsertProject(nextProject);
      this.projects.set(id, nextProject);
      this.eventHub.broadcast(SSE_EVENTS.projectUpdated, cloneProject(nextProject));
      return cloneProject(nextProject);
    });
  }

  public async patchSegment(
    projectId: string,
    segmentId: string,
    rawPatch: VideoSegmentPatch,
  ): Promise<VideoProject> {
    return this.withProjectLock(projectId, () =>
      this.patchSegmentUnlocked(projectId, segmentId, rawPatch),
    );
  }

  private async patchSegmentUnlocked(
    projectId: string,
    segmentId: string,
    rawPatch: VideoSegmentPatch,
  ): Promise<VideoProject> {
    const existing = this.projects.get(projectId);
    if (!existing) {
      throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
    }

    const parsed = VideoSegmentPatchSchema.safeParse(rawPatch);
    if (!parsed.success) {
      throw new ServiceHttpError(
        400,
        'INVALID_SEGMENT_PATCH',
        parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      );
    }
    const patch = parsed.data;

    const segIdx = existing.segments.findIndex((s) => s.id === segmentId);
    if (segIdx < 0) {
      throw new ServiceHttpError(404, 'SEGMENT_NOT_FOUND', `Segment not found: ${segmentId}`);
    }
    const currentSeg = existing.segments[segIdx];
    if (!currentSeg) {
      throw new ServiceHttpError(404, 'SEGMENT_NOT_FOUND', `Segment not found: ${segmentId}`);
    }
    if (TRANSIENT_SEGMENT_STATUSES.has(currentSeg.status)) {
      throw new ServiceHttpError(409, 'SEGMENT_BUSY', '片段正在生成或质检，请等完成或停止后再编辑');
    }

    const validAssetIds = new Set(existing.assets.map((a) => a.id));
    if (
      patch.startAssetId !== undefined &&
      patch.startAssetId !== null &&
      !validAssetIds.has(patch.startAssetId)
    ) {
      throw new ServiceHttpError(
        400,
        'INVALID_ASSET_ID',
        `startAssetId not found in project: ${patch.startAssetId}`,
      );
    }
    if (
      patch.endAssetId !== undefined &&
      patch.endAssetId !== null &&
      !validAssetIds.has(patch.endAssetId)
    ) {
      throw new ServiceHttpError(
        400,
        'INVALID_ASSET_ID',
        `endAssetId not found in project: ${patch.endAssetId}`,
      );
    }

    const pack = getLanguagePack(existing.languageId);
    const spec = findModelSpec(existing.modelId, this.settings.modelSpecs);
    const templateBody = resolveTemplateBodyForProject(this.settings, existing);

    const nextText =
      patch.segmentText !== undefined
        ? pack.normalizeText(patch.segmentText).trim()
        : currentSeg.segmentText;
    const nextSyllables = pack.countUnits(nextText);

    const rawSpeechSec =
      nextSyllables > 0
        ? nextSyllables / Math.max(0.5, existing.syllablesPerSec)
        : spec.defaultDurationSec;
    const nextSpeechSec =
      nextSyllables > 0
        ? Math.max(0.5, Math.round(rawSpeechSec * 10) / 10)
        : spec.defaultDurationSec;
    const nextDuration =
      patch.targetDurationSec !== undefined
        ? resolveSupportedDuration(patch.targetDurationSec, spec)
        : patch.segmentText !== undefined
          ? resolveDurationForSpeechSec(rawSpeechSec, spec)
          : currentSeg.targetDurationSec;

    const nextCredits = estimateGenerationCredits({
      modelId: spec.id,
      resolution: existing.resolution,
      durationSec: nextDuration,
      outputsPerPrompt: existing.outputsPerPrompt,
      customSpecs: this.settings.modelSpecs,
    });

    let nextCustomOverride: string | null;
    if (patch.customPromptOverride !== undefined) {
      nextCustomOverride =
        patch.customPromptOverride && patch.customPromptOverride.trim().length > 0
          ? patch.customPromptOverride
          : null;
    } else if (
      patch.segmentText !== undefined &&
      currentSeg.customPromptOverride &&
      currentSeg.segmentText.trim().length > 0 &&
      currentSeg.customPromptOverride.includes(currentSeg.segmentText)
    ) {
      nextCustomOverride = currentSeg.customPromptOverride.replace(
        currentSeg.segmentText,
        nextText,
      );
    } else {
      nextCustomOverride = currentSeg.customPromptOverride;
    }

    const prevText = existing.segments[segIdx - 1]?.segmentText ?? '';
    const nextNeighborText = existing.segments[segIdx + 1]?.segmentText ?? '';
    const renderedPrompt = resolveSegmentPrompt({
      templateBody,
      customPromptOverride: nextCustomOverride,
      immediateSpeechEnabled: this.settings.promptImmediateSpeechEnabled ?? true,
      context: {
        segmentText: nextText,
        segmentIndex: segIdx,
        segmentTotal: existing.segments.length,
        durationSec: nextDuration,
        projectName: existing.name,
        languageName: pack.displayName,
        prevSegmentText: prevText,
        nextSegmentText: nextNeighborText,
        cameraMotion: DEFAULT_CAMERA_MOTION_TEXT,
      },
    });

    const nextStartAssetId =
      patch.startAssetId !== undefined ? patch.startAssetId : currentSeg.startAssetId;
    const nextEndAssetId =
      !spec.supportsEndFrame
        ? null
        : patch.endAssetId !== undefined
          ? patch.endAssetId
          : currentSeg.endAssetId;

    const maxClipMs =
      currentSeg.actualDurationMs !== null && currentSeg.actualDurationMs > 0
        ? Math.round(currentSeg.actualDurationMs)
        : null;
    let nextTrimStartMs =
      patch.trimStartMs !== undefined ? patch.trimStartMs : (currentSeg.trimStartMs ?? null);
    let nextTrimEndMs =
      patch.trimEndMs !== undefined ? patch.trimEndMs : (currentSeg.trimEndMs ?? null);
    if (nextTrimStartMs !== null) {
      nextTrimStartMs = Math.max(0, Math.round(nextTrimStartMs));
      if (maxClipMs !== null) {
        nextTrimStartMs = Math.min(maxClipMs, nextTrimStartMs);
      }
    }
    if (nextTrimEndMs !== null) {
      nextTrimEndMs = Math.max(0, Math.round(nextTrimEndMs));
      if (maxClipMs !== null) {
        nextTrimEndMs = Math.min(maxClipMs, nextTrimEndMs);
      }
    }
    if (nextTrimStartMs !== null && nextTrimEndMs !== null && nextTrimEndMs - nextTrimStartMs < 200) {
      throw new ServiceHttpError(
        400,
        'INVALID_TRIM_RANGE',
        '裁剪有效时长至少需保留 200ms',
      );
    }
    const nextAutoTrimSilence =
      patch.autoTrimSilence !== undefined
        ? patch.autoTrimSilence
        : currentSeg.autoTrimSilence;

    const now = Date.now();
    const updatedSeg: VideoSegment = {
      ...currentSeg,
      segmentText: nextText,
      ...(nextText !== currentSeg.segmentText && currentSeg.videoPath && currentSeg.status === 'ready'
        ? { speechQaStatus: 'warn' as const, speechQaReport: null, failoverNote: '文案已修改，请复听原片' }
        : {}),
      syllableCount: nextSyllables,
      estimatedSpeechSec: nextSpeechSec,
      targetDurationSec: nextDuration,
      estimatedCredits: nextCredits,
      renderedPrompt,
      customPromptOverride: nextCustomOverride,
      startAssetId: nextStartAssetId,
      endAssetId: nextEndAssetId,
      trimStartMs: nextTrimStartMs,
      trimEndMs: nextTrimEndMs,
      autoTrimSilence: nextAutoTrimSilence,
      updatedAt: now,
    };

    const nextSegments = [...existing.segments];
    nextSegments[segIdx] = updatedSeg;

    let nextRawScript = existing.rawScript;
    if (
      patch.segmentText !== undefined &&
      currentSeg.segmentText.trim().length > 0 &&
      nextText !== currentSeg.segmentText
    ) {
      const firstIdx = existing.rawScript.indexOf(currentSeg.segmentText);
      const lastIdx = existing.rawScript.lastIndexOf(currentSeg.segmentText);
      if (firstIdx !== -1 && firstIdx === lastIdx) {
        nextRawScript =
          existing.rawScript.slice(0, firstIdx) +
          nextText +
          existing.rawScript.slice(firstIdx + currentSeg.segmentText.length);
      }
    }

    let estimatedTotalDurationSec = 0;
    let estimatedTotalCredits = 0;
    for (const seg of nextSegments) {
      estimatedTotalDurationSec += seg.targetDurationSec;
      estimatedTotalCredits += seg.estimatedCredits;
    }

    const updatedProject: VideoProject = {
      ...existing,
      rawScript: nextRawScript,
      segments: nextSegments,
      estimatedTotalDurationSec,
      estimatedTotalCredits,
      updatedAt: now,
    };

    await this.persistence.upsertProject(updatedProject);
    this.projects.set(projectId, updatedProject);

    this.eventHub.broadcast(SSE_EVENTS.segmentUpdated, {
      projectId,
      segment: structuredClone(updatedSeg),
    });
    this.eventHub.broadcast(SSE_EVENTS.projectUpdated, cloneProject(updatedProject));

    return cloneProject(updatedProject);
  }

  public async addProjectAssets(
    projectId: string,
    sources: ReadonlyArray<string>,
  ): Promise<AddProjectAssetsResponse> {
    if (!Array.isArray(sources) || sources.length === 0) {
      throw new ServiceHttpError(400, 'EMPTY_ASSET_SOURCES', 'sources array must not be empty');
    }

    return this.withProjectLock(projectId, async () => {
      const existing = this.projects.get(projectId);
      if (!existing) {
        throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
      }

      const ingested = await this.ingestSourcesForProject(projectId, sources, existing.assets);
      const withAssets: VideoProject = {
        ...existing,
        assets: ingested.assets,
      };

      const recalculated = recalculateProjectPlan({
        project: withAssets,
        templates: this.settings.templates,
        customSpecs: this.settings.modelSpecs,
        immediateSpeechEnabled: this.settings.promptImmediateSpeechEnabled ?? true,
        now: Date.now(),
      });

      await this.persistence.upsertProject(recalculated);
      this.projects.set(projectId, recalculated);
      this.eventHub.broadcast(SSE_EVENTS.projectUpdated, cloneProject(recalculated));

      return {
        project: cloneProject(recalculated),
        addedCount: ingested.addedCount,
        deduplicatedCount: ingested.deduplicatedCount,
        warnings: ingested.warnings,
      };
    });
  }

  public async removeProjectAsset(projectId: string, assetId: string): Promise<VideoProject> {
    return this.withProjectLock(projectId, async () => {
      const existing = this.projects.get(projectId);
      if (!existing) {
        throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
      }

      const target = existing.assets.find((a) => a.id === assetId);
      if (!target) {
        throw new ServiceHttpError(404, 'ASSET_NOT_FOUND', `Asset not found: ${assetId}`);
      }

      const remainingAssets = existing.assets
        .filter((a) => a.id !== assetId)
        .map((a, idx) => ({ ...a, orderIndex: idx }));

      const withAssets: VideoProject = {
        ...existing,
        assets: remainingAssets,
      };

      const recalculated = recalculateProjectPlan({
        project: withAssets,
        templates: this.settings.templates,
        customSpecs: this.settings.modelSpecs,
        immediateSpeechEnabled: this.settings.promptImmediateSpeechEnabled ?? true,
        now: Date.now(),
      });

      await this.persistence.upsertProject(recalculated);
      this.projects.set(projectId, recalculated);
      this.eventHub.broadcast(SSE_EVENTS.projectUpdated, cloneProject(recalculated));

      const projectCacheDir = path.join(this.assetCacheRootDir, projectId);
      const stillReferenced = remainingAssets.some(
        (a) => path.resolve(a.localPath) === path.resolve(target.localPath),
      );
      if (!stillReferenced && isStrictSubpath(projectCacheDir, target.localPath)) {
        await rm(target.localPath, { force: true }).catch(() => undefined);
      }

      return cloneProject(recalculated);
    });
  }

  public async deleteProject(id: string): Promise<void> {
    await this.withProjectLock(id, async () => {
      if (!this.projects.has(id)) {
        throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${id}`);
      }

      await this.persistence.deleteProject(id);
      this.projects.delete(id);

      const projectCacheDir = path.join(this.assetCacheRootDir, id);
      if (isStrictSubpath(this.assetCacheRootDir, projectCacheDir)) {
        await rm(projectCacheDir, { recursive: true, force: true }).catch(() => undefined);
      }

      this.eventHub.broadcast(SSE_EVENTS.projectDeleted, { id });
    });
  }

  public async retryFailedSegments(projectId: string, options: { preserveSubmitted?: boolean } = {}): Promise<VideoProject> {
    return this.withProjectLock(projectId, async () => {
      const existing = this.projects.get(projectId);
      if (!existing) {
        throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
      }

      const now = Date.now();
      const nextSegments = existing.segments.map((seg) => {
        if (options.preserveSubmitted && seg.awaitingClaim) return seg;
        if (seg.status === 'failed' || seg.status === 'needs_check') {
          return {
            ...seg,
            status: 'pending' as const,
            progress: 0,
            assignedClientId: null,
            assignedEmail: null,
            assignedPlatform: null,
            assignedBrowserLabel: null,
            mediaId: null,
            sourceUrlKey: null,
            videoPath: null,
            actualDurationMs: null,
            retryCount: 0, pageRetryCount: 0, audioRetryCount: 0,
            awaitingClaim: false,
            qaFallback: null,
            qaRetryCount: 0,
            speechQaStatus: 'pending' as const,
            speechQaReport: null,
            failoverNote: null,
            error: null,
            updatedAt: now,
          };
        }
        return seg;
      });

      const updated: VideoProject = {
        ...existing,
        status: nextSegments.length > 0 ? 'ready' : 'draft',
        error: null,
        segments: nextSegments,
        updatedAt: now,
      };

      await this.persistence.upsertProject(updated);
      this.projects.set(projectId, updated);
      this.eventHub.broadcast(SSE_EVENTS.projectUpdated, cloneProject(updated));
      return cloneProject(updated);
    });
  }

  public async applyCustomPromptToSegments(
    projectId: string,
    sourceSegmentId: string,
    req: ApplySegmentPromptRequest,
  ): Promise<ApplySegmentPromptResponse> {
    const sourceProj = this.projects.get(projectId);
    if (!sourceProj) {
      throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
    }
    const sourceSeg = sourceProj.segments.find((s) => s.id === sourceSegmentId);
    if (!sourceSeg) {
      throw new ServiceHttpError(404, 'SEGMENT_NOT_FOUND', `Segment not found: ${sourceSegmentId}`);
    }
    if (typeof req.promptText !== 'string' || !req.promptText.trim()) {
      throw new ServiceHttpError(400, 'EMPTY_PROMPT_TEXT', 'promptText is required');
    }

    const preserveEachText = req.preserveEachSegmentText !== false;
    const extracted = preserveEachText
      ? extractReusablePromptTemplate(req.promptText, sourceSeg.segmentText)
      : { template: req.promptText, detectedTextPlaceholder: false };
    const templatePattern = extracted.template;

    const selectedSet = new Set(req.targetSegmentIds ?? []);
    const targetProjectIds =
      req.targetScope === 'all_projects'
        ? this.listProjects().map((p) => p.id)
        : [projectId];

    const updatedProjects: VideoProject[] = [];
    let updatedSegmentCount = 0;

    for (const targetProjId of targetProjectIds) {
      await this.withProjectLock(targetProjId, async () => {
        const proj = this.projects.get(targetProjId);
        if (!proj) return;
        const pack = getLanguagePack(proj.languageId);
        const now = Date.now();
        let projectMutated = false;

        const nextSegments = proj.segments.map((seg, idx) => {
          let shouldApply = false;
          if (req.targetScope === 'all_projects' || req.targetScope === 'project_others') {
            shouldApply = true;
          } else if (req.targetScope === 'project_pending') {
            shouldApply =
              seg.id === sourceSegmentId ||
              seg.status === 'pending' ||
              seg.status === 'failed' ||
              seg.status === 'needs_check';
          } else if (req.targetScope === 'selected_segments') {
            shouldApply = seg.id === sourceSegmentId || selectedSet.has(seg.id);
          }
          if (!shouldApply) return seg;

          const prevText = proj.segments[idx - 1]?.segmentText ?? '';
          const nextNeighborText = proj.segments[idx + 1]?.segmentText ?? '';
          const nextOverride = resolveSegmentPrompt({
            templateBody: templatePattern,
            context: {
              segmentText: seg.segmentText,
              segmentIndex: idx,
              segmentTotal: proj.segments.length,
              durationSec: seg.targetDurationSec,
              projectName: proj.name,
              languageName: pack.displayName,
              prevSegmentText: prevText,
              nextSegmentText: nextNeighborText,
              cameraMotion: DEFAULT_CAMERA_MOTION_TEXT,
            },
          });

          projectMutated = true;
          updatedSegmentCount += 1;
          return {
            ...seg,
            customPromptOverride: nextOverride,
            renderedPrompt: nextOverride,
            updatedAt: now,
          };
        });

        if (projectMutated) {
          const savedProj: VideoProject = {
            ...proj,
            segments: nextSegments,
            updatedAt: now,
          };
          await this.persistence.upsertProject(savedProj);
          this.projects.set(savedProj.id, savedProj);
          this.eventHub.broadcast(SSE_EVENTS.projectUpdated, cloneProject(savedProj));
          updatedProjects.push(cloneProject(savedProj));
        }
      });
    }

    return {
      updatedProjects,
      updatedSegmentCount,
    };
  }

  public async prepareSegmentRerun(
    projectId: string,
    segmentId: string,
    req: RerunSegmentRequest = {},
  ): Promise<{ project: VideoProject; segment: VideoSegment }> {
    return this.withProjectLock(projectId, async () => {
      const existing = this.projects.get(projectId);
      if (!existing) {
        throw new ServiceHttpError(404, 'PROJECT_NOT_FOUND', `Project not found: ${projectId}`);
      }
      const existingSeg = existing.segments.find((s) => s.id === segmentId);
      if (!existingSeg) {
        throw new ServiceHttpError(404, 'SEGMENT_NOT_FOUND', `Segment not found: ${segmentId}`);
      }
      if (TRANSIENT_SEGMENT_STATUSES.has(existingSeg.status)) {
        throw new ServiceHttpError(
          409,
          'SEGMENT_ALREADY_RUNNING',
          `片段 #${existingSeg.segmentIndex + 1} 正在运行中，请等待完成或先停止流水线`,
        );
      }

      const patch: VideoSegmentPatch = {};
      if (req.segmentText !== undefined) patch.segmentText = req.segmentText;
      if (req.customPromptOverride !== undefined) patch.customPromptOverride = req.customPromptOverride;
      if (req.startAssetId !== undefined) patch.startAssetId = req.startAssetId;
      if (req.endAssetId !== undefined) patch.endAssetId = req.endAssetId;
      if (req.targetDurationSec !== undefined) patch.targetDurationSec = req.targetDurationSec;

      if (Object.keys(patch).length > 0) {
        await this.patchSegmentUnlocked(projectId, segmentId, patch);
      }

      const latest = this.projects.get(projectId)!;
      const now = Date.now();
      let updatedSeg: VideoSegment | null = null;
      const nextSegments = latest.segments.map((seg) => {
        if (seg.id !== segmentId) return seg;
        updatedSeg = {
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
          actualCreditsDelta: null,
          awaitingClaim: false,
          qaFallback: null,
          qaRetryCount: 0,
          speechQaStatus: 'pending',
          speechQaReport: null,
          failoverNote: null,
          error: null,
          retryCount: 0, pageRetryCount: 0, audioRetryCount: 0,
          updatedAt: now,
        };
        return updatedSeg;
      });

      if (!updatedSeg) {
        throw new ServiceHttpError(404, 'SEGMENT_NOT_FOUND', `Segment not found: ${segmentId}`);
      }

      const updatedProject: VideoProject = {
        ...latest,
        status: 'ready',
        error: null,
        segments: nextSegments,
        updatedAt: now,
      };

      await this.persistence.upsertProject(updatedProject);
      this.projects.set(projectId, updatedProject);
      this.eventHub.broadcast(SSE_EVENTS.segmentUpdated, {
        projectId,
        segment: structuredClone(updatedSeg),
      });
      this.eventHub.broadcast(SSE_EVENTS.projectUpdated, cloneProject(updatedProject));

      return {
        project: cloneProject(updatedProject),
        segment: structuredClone(updatedSeg),
      };
    });
  }

  public async getSnapshot(): Promise<StudioSnapshot> {
    const [subtitleRows, components, recentLogsRaw] = await Promise.all([
      this.snapshotProviders.listSubtitleRows
        ? this.snapshotProviders.listSubtitleRows()
        : this.persistence.listSubtitleRows(),
      this.snapshotProviders.getComponentsStatus
        ? this.snapshotProviders.getComponentsStatus()
        : Promise.resolve(defaultEmptyComponentsStatus()),
      this.persistence.listRecentLogs(100),
    ]);

    return {
      version: this.version,
      settings: this.getSettings(),
      projects: this.listProjects(),
      subtitleRows,
      browsers: this.snapshotProviders.getBrowsers ? this.snapshotProviders.getBrowsers() : [],
      pipeline: this.snapshotProviders.getPipelineStatus
        ? this.snapshotProviders.getPipelineStatus()
        : defaultIdlePipelineStatus(),
      batch: this.snapshotProviders.getBatchStatus
        ? this.snapshotProviders.getBatchStatus()
        : createIdleBatchWorkflowStatus(),
      components,
      calibrationSuggestions: this.snapshotProviders.getCalibrationSuggestions
        ? this.snapshotProviders.getCalibrationSuggestions()
        : [],
      recentLogs: recentLogsRaw.map(toStudioLogEntry),
    };
  }
}
