import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ApplyClusterFlowModelRequest,
  ApplySegmentPromptRequest,
  AutoTrimSilenceRequest,
  BatchStartRequest,
  ConcatProjectRequest,
  CreateProjectRequest,
  DownloadComponentsRequest,
  ImportClipboardProjectsRequest,
  PipelineRuntimeStatus,
  ReloadBrowserTabRequest,
  RerunSegmentRequest,
  SegmentAudioAnalysisResponse,
  ServerConnectionInfo,
  StudioSnapshot,
  SynthesizeTtsRequest,
} from '../../shared/api-contract';
import { extractReusablePromptTemplate, resolveSegmentPrompt } from '../../domain/prompt-renderer';
import type { PlatformId } from '../../shared/platform-models';
import {
  createIdleBatchWorkflowStatus,
  DEFAULT_STUDIO_SETTINGS,
  type BatchWorkflowStatus,
  type BrowserWorkerState,
  type ComponentCenterStatus,
  type CreditCalibrationSuggestion,
  type StudioSettings,
  type StudioSettingsPatch,
  type SubtitleBatchRow,
  type SubtitleCue,
  type VideoProject,
  type VideoProjectPatch,
  type VideoSegmentPatch,
  type WaveformPeaksPayload,
} from '../../shared/types';
import {
  recomputeCueQaWithPreset,
  resolveSubtitlePreset,
} from '../../domain/subtitle-presets';
import { recalculateProjectPlan } from '../../domain/script-splitter';
import { getLanguagePack } from '../../domain/language-packs/registry';
import { resolveServerConnection, StudioApiClient } from '../lib/api';
import {
  INITIAL_COMPONENTS,
  INITIAL_PIPELINE,
  makePreviewId,
  sortProjects,
  upsertProject,
} from './pipeline-store-helpers';

export interface ToastMessage {
  id: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  ts: number;
}

export function usePipelineStore() {
  const apiRef = useRef<StudioApiClient | null>(null);
  const [connectionInfo, setConnectionInfo] = useState<ServerConnectionInfo | null>(null);
  const [standalonePreview, setStandalonePreview] = useState(false);
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(true);

  const [settings, setSettings] = useState<StudioSettings>(DEFAULT_STUDIO_SETTINGS);
  const [projects, setProjects] = useState<VideoProject[]>([]);
  const [subtitleRows, setSubtitleRows] = useState<SubtitleBatchRow[]>([]);
  const [browsers, setBrowsers] = useState<BrowserWorkerState[]>([]);
  const [pipeline, setPipeline] = useState<PipelineRuntimeStatus>(INITIAL_PIPELINE);
  const [batch, setBatch] = useState<BatchWorkflowStatus>(() =>
    createIdleBatchWorkflowStatus(),
  );
  const [dismissedBatchKey, setDismissedBatchKey] = useState<string | null>(null);
  const [components, setComponents] = useState<ComponentCenterStatus>(INITIAL_COMPONENTS);
  const [calibrationSuggestions, setCalibrationSuggestions] = useState<
    CreditCalibrationSuggestion[]
  >([]);

  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [selectedSegmentId, setSelectedSegmentId] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [busyProjectIds, setBusyProjectIds] = useState<Record<string, boolean>>({});
  const [pendingServiceKeys, setPendingServiceKeys] = useState<Record<string, boolean>>({});
  const [projectWaveforms, setProjectWaveforms] = useState<Record<string, WaveformPeaksPayload>>({});
  const [, setCueHistoryVersion] = useState(0);

  const projectWaveformsRef = useRef(projectWaveforms);
  projectWaveformsRef.current = projectWaveforms;
  const fetchingWaveformsRef = useRef<Set<string>>(new Set());
  const cueHistoryRef = useRef<
    Map<string, { past: SubtitleCue[][]; future: SubtitleCue[][] }>
  >(new Map());

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback(
    (level: 'info' | 'warn' | 'error', message: string) => {
      const id = makePreviewId('toast');
      const entry: ToastMessage = { id, level, message, ts: Date.now() };
      setToasts((prev) => [...prev.slice(-4), entry]);
      const ttl = level === 'error' ? 6500 : 4200;
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, ttl);
    },
    [],
  );

  const applySnapshot = useCallback((snap: StudioSnapshot) => {
    setSettings(snap.settings);
    const sorted = sortProjects(snap.projects);
    setProjects(sorted);
    setSubtitleRows(snap.subtitleRows);
    setBrowsers(snap.browsers);
    setPipeline(snap.pipeline);
    setBatch(snap.batch ?? createIdleBatchWorkflowStatus());
    setComponents(snap.components);
    setCalibrationSuggestions(snap.calibrationSuggestions);
    setSelectedProjectId((prev) => {
      if (prev && sorted.some((p) => p.id === prev)) return prev;
      return sorted[0]?.id ?? null;
    });
  }, []);

  useEffect(() => {
    let active = true;
    let unsubscribeSse: (() => void) | null = null;

    async function init() {
      try {
        const { info, standalonePreview: isPreview } = await resolveServerConnection();
        if (!active) return;
        setConnectionInfo(info);
        setStandalonePreview(isPreview);

        if (isPreview || !info.baseUrl) {
          setConnected(false);
          setLoading(false);
          return;
        }

        const client = new StudioApiClient(info);
        apiRef.current = client;

        try {
          const snap = await client.getSnapshot();
          if (active) {
            applySnapshot(snap);
            setConnected(true);
          }
        } catch (err) {
          if (active) {
            const msg = err instanceof Error ? err.message : '无法加载工作台快照';
            pushToast('error', msg);
          }
        } finally {
          if (active) setLoading(false);
        }

        unsubscribeSse = client.subscribeEvents({
          onConnectionChange: (isOnline) => {
            if (active) setConnected(isOnline);
          },
          onSnapshot: (snap) => {
            if (active) applySnapshot(snap);
          },
          onProjectUpdated: (project) => {
            if (!active) return;
            const prevProj = projectsRef.current.find((p) => p.id === project.id);
            setProjects((prev) => upsertProject(prev, project));
            const finalChanged =
              Boolean(project.finalVideoPath) &&
              (!prevProj ||
                prevProj.finalVideoPath !== project.finalVideoPath ||
                prevProj.finalVideoDurationMs !== project.finalVideoDurationMs ||
                prevProj.finalCueCount !== project.finalCueCount ||
                prevProj.status !== project.status);
            if (finalChanged) {
              void client
                .getSubtitleRows()
                .then((rows) => {
                  if (active) setSubtitleRows(rows);
                })
                .catch(() => undefined);
            }
          },
          onProjectDeleted: (projectId) => {
            if (!active) return;
            setProjects((prev) => prev.filter((p) => p.id !== projectId));
            cueHistoryRef.current.delete(projectId);
            setProjectWaveforms((prev) => {
              if (!(projectId in prev)) return prev;
              const next = { ...prev };
              delete next[projectId];
              return next;
            });
          },
          onSegmentUpdated: ({ projectId, segment }) => {
            if (!active) return;
            setProjects((prev) =>
              prev.map((proj) => {
                if (proj.id !== projectId) return proj;
                const idx = proj.segments.findIndex((s) => s.id === segment.id);
                if (idx === -1) return proj;
                const nextSegments = [...proj.segments];
                nextSegments[idx] = segment;
                return { ...proj, segments: nextSegments, updatedAt: Date.now() };
              }),
            );
          },
          onBrowserPoolUpdated: (nextBrowsers) => {
            if (active) setBrowsers(nextBrowsers);
          },
          onCreditCalibration: (incoming) => {
            if (!active) return;
            setCalibrationSuggestions((prev) => {
              const map = new Map<string, CreditCalibrationSuggestion>();
              for (const item of prev) {
                map.set(`${item.modelId}|${item.resolution}|${item.durationSec}`, item);
              }
              for (const item of incoming) {
                map.set(`${item.modelId}|${item.resolution}|${item.durationSec}`, item);
              }
              return Array.from(map.values());
            });
          },
          onComponentProgress: (status) => {
            if (active) setComponents(status);
          },
          onPipelineStatus: (status) => {
            if (active) setPipeline(status);
          },
          onBatchStatus: (status) => {
            if (active) {
              setBatch(status);
              if (status.active) {
                setDismissedBatchKey(null);
              }
            }
          },
          onNotice: (notice) => {
            if (active) pushToast(notice.level, notice.message);
          },
        });
      } catch (err) {
        if (active) {
          setLoading(false);
          const msg = err instanceof Error ? err.message : '初始化本地连接失败';
          pushToast('error', msg);
        }
      }
    }

    void init();

    return () => {
      active = false;
      unsubscribeSse?.();
    };
  }, [applySnapshot, pushToast]);

  // Keep selectedProjectId and selectedSegmentId synchronized with current projects list
  useEffect(() => {
    if (projects.length === 0) {
      if (selectedProjectId !== null) setSelectedProjectId(null);
      if (selectedSegmentId !== null) setSelectedSegmentId(null);
      return;
    }
    const currentProj = projects.find((p) => p.id === selectedProjectId) ?? projects[0];
    if (!currentProj) return;
    if (currentProj.id !== selectedProjectId) {
      setSelectedProjectId(currentProj.id);
    }
    const segExists = currentProj.segments.some((s) => s.id === selectedSegmentId);
    if (!segExists) {
      setSelectedSegmentId(currentProj.segments[0]?.id ?? null);
    }
  }, [projects, selectedProjectId, selectedSegmentId]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? projects[0] ?? null,
    [projects, selectedProjectId],
  );

  const selectedSegment = useMemo(() => {
    if (!selectedProject) return null;
    return (
      selectedProject.segments.find((s) => s.id === selectedSegmentId) ??
      selectedProject.segments[0] ??
      null
    );
  }, [selectedProject, selectedSegmentId]);

  const setProjectBusy = useCallback((projectId: string, busy: boolean) => {
    setBusyProjectIds((prev) => {
      if (busy) return { ...prev, [projectId]: true };
      const copy = { ...prev };
      delete copy[projectId];
      return copy;
    });
  }, []);

  const refreshSnapshot = useCallback(async () => {
    const client = apiRef.current;
    if (!client) return;
    try {
      const snap = await client.getSnapshot();
      applySnapshot(snap);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '刷新状态失败');
    }
  }, [applySnapshot, pushToast]);

  const createProject = useCallback(
    async (req: CreateProjectRequest = {}): Promise<VideoProject | null> => {
      const client = apiRef.current;
      if (!client) {
        // Standalone Vite preview fallback
        const curSettings = settingsRef.current;
        const langPack = getLanguagePack(req.languageId ?? curSettings.defaultLanguageId);
        const now = Date.now();
        const id = makePreviewId('prj');
        const nextOrder = projectsRef.current.length;
        const defaultTpl =
          curSettings.templates.find((t) => t.isDefault) ?? curSettings.templates[0];
        const draft: VideoProject = {
          id,
          orderIndex: nextOrder,
          name: req.name?.trim() || `未命名项目 ${nextOrder + 1}`,
          sourceType: req.sourceType ?? 'manual',
          languageId: req.languageId ?? curSettings.defaultLanguageId,
          rawScript: req.rawScript ?? '',
          maxSyllablesPerSegment:
            req.maxSyllablesPerSegment ?? langPack.defaultMaxSyllablesPerSegment,
          syllablesPerSec: req.syllablesPerSec ?? langPack.defaultSyllablesPerSec,
          templateId: req.templateId ?? defaultTpl?.id ?? 'tpl-my-default',
          platform: req.platform ?? curSettings.defaultPlatform,
          modelId: req.modelId ?? curSettings.flowPrimaryModelId ?? curSettings.defaultModelId,
          resolution: req.resolution ?? curSettings.defaultResolution,
          aspectRatio: req.aspectRatio ?? curSettings.defaultAspectRatio,
          outputsPerPrompt: req.outputsPerPrompt ?? 1,
          useEndFrames: req.useEndFrames ?? false,
          autoGenerateSubtitles: req.autoGenerateSubtitles ?? true,
          selected: true,
          status: 'draft',
          estimatedTotalDurationSec: 0,
          estimatedTotalCredits: 0,
          outputDir: req.outputDir ?? (curSettings.defaultOutputDir || null),
          finalVideoPath: null,
          finalVideoDurationMs: null,
          concatModeUsed: null,
          finalSrtPath: null,
          finalCueCount: null,
          subtitlePresetId: req.subtitlePresetId ?? curSettings.defaultSubtitlePresetId ?? null,
          subtitleCues: [],
          subtitleScriptLines: [],
          subtitleLocked: false,
          error: null,
          assets: [],
          segments: [],
          createdAt: now,
          updatedAt: now,
        };
        const planned = recalculateProjectPlan({
          project: draft,
          templates: curSettings.templates,
          customSpecs: curSettings.modelSpecs,
          now,
        });
        setProjects((prev) => upsertProject(prev, planned));
        setSelectedProjectId(planned.id);
        return planned;
      }

      try {
        const created = await client.createProject(req);
        setProjects((prev) => upsertProject(prev, created));
        setSelectedProjectId(created.id);
        return created;
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '新建项目失败');
        return null;
      }
    },
    [pushToast],
  );

  const importClipboardProjects = useCallback(
    async (req: ImportClipboardProjectsRequest): Promise<VideoProject[]> => {
      const client = apiRef.current;
      if (!client) {
        const createdList: VideoProject[] = [];
        for (const row of req.rows) {
          const item = await createProject({
            name: row.name,
            rawScript: row.rawScript,
            sourceType: 'clipboard_sheets',
            platform: req.platform,
            modelId: req.modelId,
            resolution: req.resolution,
            aspectRatio: req.aspectRatio,
            templateId: req.templateId,
            languageId: req.languageId,
            maxSyllablesPerSegment: req.maxSyllablesPerSegment,
            syllablesPerSec: req.syllablesPerSec,
          });
          if (item) createdList.push(item);
        }
        pushToast('info', `已导入 ${createdList.length} 个项目（预览模式）`);
        return createdList;
      }

      try {
        const res = await client.importClipboardProjects(req);
        if (res.projects.length > 0) {
          setProjects((prev) => {
            let next = prev;
            for (const p of res.projects) {
              next = upsertProject(next, p);
            }
            return next;
          });
          setSelectedProjectId(res.projects[0]?.id ?? null);
        }
        if (res.warnings.length > 0) {
          pushToast(
            'warn',
            `已导入 ${res.projects.length} 个项目，${res.warnings.length} 条图片提示：${res.warnings[0]}`,
          );
        } else {
          pushToast('info', `已批量导入 ${res.projects.length} 个制片项目`);
        }
        return res.projects;
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '剪贴板批量导入失败');
        return [];
      }
    },
    [createProject, pushToast],
  );

  const patchProject = useCallback(
    async (projectId: string, patch: VideoProjectPatch): Promise<VideoProject | null> => {
      const client = apiRef.current;
      if (!client) {
        let updatedResult: VideoProject | null = null;
        setProjects((prev) =>
          prev.map((proj) => {
            if (proj.id !== projectId) return proj;
            updatedResult = recalculateProjectPlan({
              project: proj,
              patch,
              templates: settingsRef.current.templates,
              customSpecs: settingsRef.current.modelSpecs,
            });
            return updatedResult;
          }),
        );
        return updatedResult;
      }

      try {
        const updated = await client.patchProject(projectId, patch);
        setProjects((prev) => upsertProject(prev, updated));
        return updated;
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '更新项目配置失败');
        return null;
      }
    },
    [pushToast],
  );

  const deleteProject = useCallback(
    async (projectId: string): Promise<void> => {
      const client = apiRef.current;
      if (!client) {
        setProjects((prev) => prev.filter((p) => p.id !== projectId));
        return;
      }
      try {
        await client.deleteProject(projectId);
        setProjects((prev) => prev.filter((p) => p.id !== projectId));
        pushToast('info', '已删除项目并清理其缓存');
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '删除项目失败');
      }
    },
    [pushToast],
  );

  const deleteProjects = useCallback(
    async (
      projectIds: ReadonlyArray<string>,
    ): Promise<{ deletedCount: number; failedCount: number }> => {
      const uniqueIds = Array.from(new Set(projectIds.filter(Boolean)));
      if (uniqueIds.length === 0) {
        return { deletedCount: 0, failedCount: 0 };
      }
      if (pipeline.running || batch?.active) {
        pushToast('warn', '任务运行中，请先停止后再批量删除');
        return { deletedCount: 0, failedCount: 0 };
      }

      const client = apiRef.current;
      if (!client) {
        const idSet = new Set(uniqueIds);
        setProjects((prev) => prev.filter((p) => !idSet.has(p.id)));
        pushToast('info', `已批量删除 ${uniqueIds.length} 个项目`);
        return { deletedCount: uniqueIds.length, failedCount: 0 };
      }

      const deletedIds = new Set<string>();
      let failedCount = 0;
      for (const id of uniqueIds) {
        try {
          await client.deleteProject(id);
          deletedIds.add(id);
        } catch {
          failedCount += 1;
        }
      }

      if (deletedIds.size > 0) {
        setProjects((prev) => prev.filter((p) => !deletedIds.has(p.id)));
      }

      if (failedCount === 0 && deletedIds.size > 0) {
        pushToast('info', `已批量删除 ${deletedIds.size} 个项目并清理其缓存`);
      } else if (deletedIds.size > 0 && failedCount > 0) {
        pushToast(
          'warn',
          `已删除 ${deletedIds.size} 个项目，另有 ${failedCount} 个删除失败`,
        );
      } else if (failedCount > 0) {
        pushToast('error', `批量删除失败（${failedCount} 个项目未能删除）`);
      }

      return { deletedCount: deletedIds.size, failedCount };
    },
    [batch?.active, pipeline.running, pushToast],
  );

  const addLocalAssets = useCallback(
    async (projectId: string, sources: string[]): Promise<void> => {
      if (sources.length === 0) return;
      const client = apiRef.current;
      if (!client) {
        pushToast('warn', '独立预览模式不支持本地图片导入');
        return;
      }
      setProjectBusy(projectId, true);
      try {
        const res = await client.addLocalAssets(projectId, sources);
        setProjects((prev) => upsertProject(prev, res.project));
        if (res.warnings.length > 0) {
          pushToast('warn', `已添加 ${res.addedCount} 张，提示：${res.warnings[0]}`);
        } else if (res.deduplicatedCount > 0) {
          pushToast(
            'info',
            `已添加 ${res.addedCount} 张图片（自动去重 ${res.deduplicatedCount} 张）`,
          );
        } else {
          pushToast('info', `已添加 ${res.addedCount} 张本地素材`);
        }
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '添加本地图片失败');
      } finally {
        setProjectBusy(projectId, false);
      }
    },
    [pushToast, setProjectBusy],
  );

  const addUrlAssets = useCallback(
    async (projectId: string, sources: string[]): Promise<boolean> => {
      if (sources.length === 0) return false;
      const client = apiRef.current;
      if (!client) {
        pushToast('warn', '独立预览模式不支持拉取谷歌图链');
        return false;
      }
      setProjectBusy(projectId, true);
      try {
        const res = await client.addUrlAssets(projectId, sources);
        setProjects((prev) => upsertProject(prev, res.project));
        if (res.warnings.length > 0) {
          pushToast('warn', `已拉取 ${res.addedCount} 张，提示：${res.warnings[0]}`);
        } else {
          pushToast('info', `已安全拉取 ${res.addedCount} 张网络/谷歌图片`);
        }
        return true;
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '拉取图片链接失败');
        return false;
      } finally {
        setProjectBusy(projectId, false);
      }
    },
    [pushToast, setProjectBusy],
  );

  const pickAndAddLocalImages = useCallback(
    async (targetProjectId?: string): Promise<void> => {
      const bridge = window.studioBridge;
      if (!bridge?.selectLocalImages) {
        pushToast('warn', '请在桌面端使用文件选择对话框');
        return;
      }
      const files = await bridge.selectLocalImages();
      if (!files || files.length === 0) return;

      let pid = targetProjectId ?? selectedProjectId;
      if (!pid) {
        const created = await createProject({
          sourceType: 'local_images',
          imageSources: files,
        });
        if (created) {
          pushToast('info', `已新建项目并导入 ${files.length} 张素材`);
        }
        return;
      }
      await addLocalAssets(pid, files);
    },
    [addLocalAssets, createProject, pushToast, selectedProjectId],
  );

  const pickAndAddImageFolder = useCallback(
    async (targetProjectId?: string): Promise<void> => {
      const bridge = window.studioBridge;
      if (!bridge?.selectImageFolder) {
        pushToast('warn', '请在桌面端使用文件夹选择对话框');
        return;
      }
      const res = await bridge.selectImageFolder();
      if (!res || res.files.length === 0) return;

      let pid = targetProjectId ?? selectedProjectId;
      if (!pid) {
        const folderParts = res.folderPath.split(/[\\/]/).filter(Boolean);
        const folderName = folderParts[folderParts.length - 1] ?? '图片文件夹项目';
        const created = await createProject({
          name: folderName,
          sourceType: 'local_images',
          imageSources: res.files,
        });
        if (created) {
          pushToast('info', `已从文件夹新建项目并导入 ${res.files.length} 张图片`);
        }
        return;
      }
      await addLocalAssets(pid, res.files);
    },
    [addLocalAssets, createProject, pushToast, selectedProjectId],
  );

  const removeAsset = useCallback(
    async (projectId: string, assetId: string): Promise<void> => {
      const client = apiRef.current;
      if (!client) return;
      try {
        const updated = await client.removeAsset(projectId, assetId);
        setProjects((prev) => upsertProject(prev, updated));
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '移除图片素材失败');
      }
    },
    [pushToast],
  );

  const patchSegment = useCallback(
    async (
      projectId: string,
      segmentId: string,
      patch: VideoSegmentPatch,
    ): Promise<void> => {
      const client = apiRef.current;
      if (!client) {
        setProjects((prev) =>
          prev.map((proj) => {
            if (proj.id !== projectId) return proj;
            return {
              ...proj,
              segments: proj.segments.map((seg) =>
                seg.id === segmentId ? { ...seg, ...patch, updatedAt: Date.now() } : seg,
              ),
            };
          }),
        );
        return;
      }
      try {
        const updated = await client.patchSegment(projectId, segmentId, patch);
        setProjects((prev) => upsertProject(prev, updated));
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '保存片段修改失败');
      }
    },
    [pushToast],
  );

  const applySegmentPrompt = useCallback(
    async (
      projectId: string,
      segmentId: string,
      req: ApplySegmentPromptRequest,
    ): Promise<number> => {
      const client = apiRef.current;
      if (!client) {
        // Standalone Vite preview fallback
        const curProj = projectsRef.current.find((p) => p.id === projectId);
        const srcSeg = curProj?.segments.find((s) => s.id === segmentId);
        if (!curProj || !srcSeg) return 0;
        const pattern =
          req.preserveEachSegmentText !== false
            ? extractReusablePromptTemplate(req.promptText, srcSeg.segmentText).template
            : req.promptText;
        let updatedCount = 0;
        const now = Date.now();
        setProjects((prev) =>
          prev.map((proj) => {
            if (req.targetScope !== 'all_projects' && proj.id !== projectId) return proj;
            let mutated = false;
            const segs = proj.segments.map((seg, idx) => {
              const hit =
                req.targetScope === 'all_projects' ||
                req.targetScope === 'project_others' ||
                (req.targetScope === 'project_pending' &&
                  (seg.id === segmentId ||
                    seg.status === 'pending' ||
                    seg.status === 'failed' ||
                    seg.status === 'needs_check')) ||
                (req.targetScope === 'selected_segments' &&
                  (seg.id === segmentId || Boolean(req.targetSegmentIds?.includes(seg.id))));
              if (!hit) return seg;
              mutated = true;
              updatedCount += 1;
              const rendered = resolveSegmentPrompt({
                templateBody: pattern,
                context: {
                  segmentText: seg.segmentText,
                  segmentIndex: idx,
                  segmentTotal: proj.segments.length,
                  durationSec: seg.targetDurationSec,
                  projectName: proj.name,
                },
              });
              return { ...seg, customPromptOverride: rendered, renderedPrompt: rendered, updatedAt: now };
            });
            return mutated ? { ...proj, segments: segs, updatedAt: now } : proj;
          }),
        );
        pushToast('info', `已将提示词批量应用至 ${updatedCount} 个片段（预览模式）`);
        return updatedCount;
      }
      try {
        const res = await client.applySegmentPrompt(projectId, segmentId, req);
        if (res.updatedProjects.length > 0) {
          setProjects((prev) => {
            let next = prev;
            for (const p of res.updatedProjects) {
              next = upsertProject(next, p);
            }
            return next;
          });
        }
        pushToast('info', `已将自定义提示词批量应用至 ${res.updatedSegmentCount} 个片段`);
        return res.updatedSegmentCount;
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '批量应用提示词失败');
        return 0;
      }
    },
    [pushToast],
  );

  const rerunSegment = useCallback(
    async (
      projectId: string,
      segmentId: string,
      req: RerunSegmentRequest = {},
    ): Promise<void> => {
      const client = apiRef.current;
      if (!client) {
        pushToast('warn', '桌面本地服务未连接，无法触发单个分句重跑');
        return;
      }
      try {
        const res = await client.rerunSegment(projectId, segmentId, req);
        setProjects((prev) => upsertProject(prev, res.project));
        setPipeline(res.pipeline);
        pushToast('info', '已重新派发该分句任务');
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '重跑分句任务失败');
      }
    },
    [pushToast],
  );

  const approveSegment = useCallback(
    async (projectId: string, segmentId: string): Promise<void> => {
      const client = apiRef.current;
      if (!client) {
        pushToast('warn', '桌面本地服务未连接，无法采纳分句视频');
        return;
      }
      try {
        const updatedProject = await client.approveSegment(projectId, segmentId);
        setProjects((prev) => upsertProject(prev, updatedProject));
        pushToast('info', '已采纳该分句视频并标记为就绪');
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '采纳分句视频失败');
      }
    },
    [pushToast],
  );

  const applyClusterFlowModel = useCallback(
    async (req: ApplyClusterFlowModelRequest): Promise<void> => {
      const client = apiRef.current;
      const prevSettings = settingsRef.current;
      const optimisticSettings: StudioSettings = {
        ...prevSettings,
        flowPrimaryModelId: req.flowPrimaryModelId,
        flowFallbackModelId: req.flowFallbackModelId,
        defaultModelId: req.flowPrimaryModelId,
        ...(typeof req.ultraLockUnlimitedFlowModel === 'boolean'
          ? { ultraLockUnlimitedFlowModel: req.ultraLockUnlimitedFlowModel }
          : {}),
      };
      setSettings(optimisticSettings);
      if (!client) {
        pushToast('info', '集群首选模型已更新（预览模式）');
        return;
      }
      try {
        const res = await client.applyClusterFlowModel(req);
        setSettings(res.settings);
        setBrowsers(res.browsers);
        pushToast('info', '已同步 Flow 模型策略至在线浏览器');
      } catch (err) {
        setSettings(prevSettings);
        pushToast('error', err instanceof Error ? err.message : '同步 Flow 模型策略失败');
      }
    },
    [pushToast],
  );

  const retryFailedSegments = useCallback(
    async (projectId: string): Promise<void> => {
      const client = apiRef.current;
      if (!client) return;
      try {
        const updated = await client.retryFailedSegments(projectId);
        setProjects((prev) => upsertProject(prev, updated));
        const snap = await client.getSnapshot().catch(() => null);
        if (snap?.pipeline) {
          setPipeline(snap.pipeline);
        }
        pushToast(
          'info',
          updated.status === 'running'
            ? '已重置异常片段并开始重跑'
            : '已将异常片段重新放回任务池',
        );
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '重试失败片段出错');
      }
    },
    [pushToast],
  );

  const claimProjectClips = useCallback(
    async (projectId: string): Promise<void> => {
      const client = apiRef.current;
      if (!client) return;
      setProjectBusy(projectId, true);
      try {
        const res = await client.claimProjectBrowserClips(projectId);
        setProjects((prev) => upsertProject(prev, res.project));
        if (res.claimedCount > 0) {
          const needsCheckCount = res.needsCheckClaimedCount ?? 0;
          pushToast(
            'info',
            needsCheckCount > 0
              ? `已从 ${res.scannedBrowsers} 个在线浏览器认领 ${res.claimedCount} 段成片（其中 ${needsCheckCount} 段需复听，可直接试看后点「采纳本段」或重跑）`
              : `已从 ${res.scannedBrowsers} 个在线浏览器认领 ${res.claimedCount} 段成片`,
          );
        } else if (res.inProgressCount > 0) {
          pushToast(
            'info',
            `已关联 ${res.inProgressCount} 段正在渲染中的浏览器任务，请稍候完成后再认领`,
          );
        } else if (res.ambiguousCount > 0) {
          pushToast(
            'warn',
            `扫描到 ${res.ambiguousCount} 个同台词歧义候选，为防串台未自动认领`,
          );
        } else {
          pushToast('info', '暂未在在线浏览器中匹配到可认领的新增成片');
        }
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '认领浏览器成片失败');
      } finally {
        setProjectBusy(projectId, false);
      }
    },
    [pushToast, setProjectBusy],
  );

  const concatProject = useCallback(
    async (projectId: string, options: ConcatProjectRequest = {}): Promise<void> => {
      const client = apiRef.current;
      if (!client) return;
      setProjectBusy(projectId, true);
      try {
        const updated = await client.concatProject(projectId, options);
        setProjects((prev) => upsertProject(prev, updated));
        setProjectWaveforms((prev) => {
          if (!(projectId in prev)) return prev;
          const next = { ...prev };
          delete next[projectId];
          return next;
        });
        pushToast('info', '长视频拼接完成（已同步去除首尾静音并重算字幕时间轴）');
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '拼接长视频失败');
      } finally {
        setProjectBusy(projectId, false);
      }
    },
    [pushToast, setProjectBusy],
  );

  const autoTrimProjectSilence = useCallback(
    async (projectId: string, req: AutoTrimSilenceRequest = {}): Promise<void> => {
      const client = apiRef.current;
      if (!client) return;
      setProjectBusy(projectId, true);
      try {
        const res = await client.autoTrimProjectSilence(projectId, req);
        setProjects((prev) => upsertProject(prev, res.project));
        if (res.trimmedCount > 0) {
          pushToast(
            'info',
            `已自动检测 ${res.analyzedCount} 个片段，预设裁除 ${res.trimmedCount} 段首尾长静音（共节省 ${(res.totalSavedMs / 1000).toFixed(2)}s）`,
          );
        } else {
          pushToast(
            'info',
            `已检测 ${res.analyzedCount} 个片段：未发现需要裁除的长静音`,
          );
        }
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '自动检测首尾静音失败');
      } finally {
        setProjectBusy(projectId, false);
      }
    },
    [pushToast, setProjectBusy],
  );

  const getSegmentAudioAnalysis = useCallback(
    async (
      projectId: string,
      segmentId: string,
    ): Promise<SegmentAudioAnalysisResponse | null> => {
      const client = apiRef.current;
      if (!client) return null;
      try {
        return await client.getSegmentAudioAnalysis(projectId, segmentId);
      } catch {
        return null;
      }
    },
    [],
  );

  const fetchProjectFinalWaveform = useCallback(
    async (projectId: string, force = false): Promise<WaveformPeaksPayload | null> => {
      const client = apiRef.current;
      if (!client) return null;
      if (!force && projectWaveformsRef.current[projectId]) {
        return projectWaveformsRef.current[projectId]!;
      }
      if (fetchingWaveformsRef.current.has(projectId)) {
        return projectWaveformsRef.current[projectId] ?? null;
      }
      fetchingWaveformsRef.current.add(projectId);
      try {
        const payload = await client.getProjectFinalWaveform(projectId);
        setProjectWaveforms((prev) => ({ ...prev, [projectId]: payload }));
        return payload;
      } catch {
        return null;
      } finally {
        fetchingWaveformsRef.current.delete(projectId);
      }
    },
    [],
  );

  const alignProjectSubtitles = useCallback(
    async (projectId: string, presetId?: string): Promise<void> => {
      const client = apiRef.current;
      if (!client) return;
      setProjectBusy(projectId, true);
      try {
        const updated = await client.alignProjectSubtitles(
          projectId,
          presetId ? { presetId } : {},
        );
        setProjects((prev) => upsertProject(prev, updated));
        pushToast('info', '离线字幕生成完成');
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '生成离线字幕失败');
      } finally {
        setProjectBusy(projectId, false);
      }
    },
    [pushToast, setProjectBusy],
  );

  const persistProjectCuesWithUndo = useCallback(
    async (
      projectId: string,
      cues: SubtitleCue[],
      options?: {
        locked?: boolean;
        exportSrt?: boolean;
        recordUndo?: boolean;
        prevSnapshot?: SubtitleCue[];
      },
    ): Promise<void> => {
      const targetProj = projectsRef.current.find((p) => p.id === projectId);
      const curSettings = settingsRef.current;
      const preset = resolveSubtitlePreset(curSettings, targetProj?.subtitlePresetId);
      const normalizedCues = cues.map((cue, idx) => ({ ...cue, index: idx + 1 }));
      const qaCues = recomputeCueQaWithPreset(normalizedCues, preset);

      if (options?.recordUndo !== false) {
        const snapshot = options?.prevSnapshot ?? targetProj?.subtitleCues ?? [];
        const entry = cueHistoryRef.current.get(projectId) ?? { past: [], future: [] };
        entry.past = [...entry.past.slice(-49), snapshot.map((c) => ({ ...c }))];
        entry.future = [];
        cueHistoryRef.current.set(projectId, entry);
        setCueHistoryVersion((v) => v + 1);
      }

      setProjects((prev) =>
        prev.map((p) =>
          p.id === projectId
            ? {
                ...p,
                subtitleCues: qaCues,
                finalCueCount: qaCues.length,
                ...(options?.locked !== undefined ? { subtitleLocked: options.locked } : {}),
                updatedAt: Date.now(),
              }
            : p,
        ),
      );

      if (options?.recordUndo === false) {
        return;
      }

      const client = apiRef.current;
      if (!client) return;
      try {
        const updated = await client.updateProjectSubtitles(projectId, {
          cues: qaCues,
          ...(options?.locked !== undefined ? { locked: options.locked } : {}),
          ...(options?.exportSrt !== undefined ? { exportSrt: options.exportSrt } : {}),
        });
        setProjects((prev) => upsertProject(prev, updated));
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '保存字幕修改失败');
      }
    },
    [pushToast],
  );

  const canUndoProjectCues = useCallback((projectId: string): boolean => {
    const entry = cueHistoryRef.current.get(projectId);
    return Boolean(entry && entry.past.length > 0);
  }, []);

  const canRedoProjectCues = useCallback((projectId: string): boolean => {
    const entry = cueHistoryRef.current.get(projectId);
    return Boolean(entry && entry.future.length > 0);
  }, []);

  const undoProjectCues = useCallback(
    async (projectId: string): Promise<void> => {
      const entry = cueHistoryRef.current.get(projectId);
      if (!entry || entry.past.length === 0) return;
      const targetProj = projectsRef.current.find((p) => p.id === projectId);
      const currentCues = targetProj?.subtitleCues ?? [];
      const previous = entry.past[entry.past.length - 1];
      if (!previous) return;
      entry.past = entry.past.slice(0, -1);
      entry.future = [...entry.future.slice(-49), currentCues.map((c) => ({ ...c }))];
      cueHistoryRef.current.set(projectId, entry);
      setCueHistoryVersion((v) => v + 1);

      setProjects((prev) =>
        prev.map((p) =>
          p.id === projectId
            ? {
                ...p,
                subtitleCues: previous,
                finalCueCount: previous.length,
                updatedAt: Date.now(),
              }
            : p,
        ),
      );

      const client = apiRef.current;
      if (!client) return;
      try {
        const updated = await client.updateProjectSubtitles(projectId, { cues: previous });
        setProjects((prev) => upsertProject(prev, updated));
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '撤销字幕修改失败');
      }
    },
    [pushToast],
  );

  const redoProjectCues = useCallback(
    async (projectId: string): Promise<void> => {
      const entry = cueHistoryRef.current.get(projectId);
      if (!entry || entry.future.length === 0) return;
      const targetProj = projectsRef.current.find((p) => p.id === projectId);
      const currentCues = targetProj?.subtitleCues ?? [];
      const next = entry.future[entry.future.length - 1];
      if (!next) return;
      entry.future = entry.future.slice(0, -1);
      entry.past = [...entry.past.slice(-49), currentCues.map((c) => ({ ...c }))];
      cueHistoryRef.current.set(projectId, entry);
      setCueHistoryVersion((v) => v + 1);

      setProjects((prev) =>
        prev.map((p) =>
          p.id === projectId
            ? {
                ...p,
                subtitleCues: next,
                finalCueCount: next.length,
                updatedAt: Date.now(),
              }
            : p,
        ),
      );

      const client = apiRef.current;
      if (!client) return;
      try {
        const updated = await client.updateProjectSubtitles(projectId, { cues: next });
        setProjects((prev) => upsertProject(prev, updated));
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '重做字幕修改失败');
      }
    },
    [pushToast],
  );

  const exportProjectSrt = useCallback(
    async (projectId: string): Promise<string | null> => {
      const client = apiRef.current;
      if (!client) return null;
      try {
        const res = await client.exportProjectSrt(projectId);
        setProjects((prev) => upsertProject(prev, res.project));
        pushToast('info', `已导出 SRT 字幕：${res.outputPath}`);
        return res.outputPath;
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '导出 SRT 字幕失败');
        return null;
      }
    },
    [pushToast],
  );

  const handoffToSubtitleStudio = useCallback(
    async (projectId: string): Promise<SubtitleBatchRow | null> => {
      const client = apiRef.current;
      if (!client) {
        pushToast('warn', '桌面本地服务未连接，无法送入对字幕页');
        return null;
      }
      try {
        const res = await client.handoffProjectToSubtitle(projectId);
        setSubtitleRows(res.subtitleRows);
        pushToast('info', '已送入「批量对字幕」工作台');
        return res.row;
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '送入批量对字幕失败');
        return null;
      }
    },
    [pushToast],
  );

  const startPipeline = useCallback(
    async (projectIds?: string[]): Promise<void> => {
      const client = apiRef.current;
      if (!client) {
        pushToast('warn', '独立预览模式无法启动浏览器跑图流水线');
        return;
      }
      try {
        const targetIds =
          projectIds ??
          projectsRef.current.filter((p) => p.selected).map((p) => p.id);
        const status = await client.startPipeline(
          targetIds.length > 0 ? { projectIds: targetIds } : {},
        );
        setPipeline(status);
        pushToast('info', '已开始多浏览器并发制片');
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '启动制片流水线失败');
      }
    },
    [pushToast],
  );

  const stopPipeline = useCallback(async (): Promise<void> => {
    const client = apiRef.current;
    if (!client) return;
    try {
      const status = await client.stopPipeline();
      setPipeline(status);
      pushToast('info', '正在停止制片任务并回收临时标签页');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '停止流水线失败');
    }
  }, [pushToast]);

  const startBatchRun = useCallback(
    async (req: BatchStartRequest = {}): Promise<void> => {
      const client = apiRef.current;
      if (!client) {
        pushToast('warn', '独立预览模式无法启动一键全流程');
        return;
      }
      try {
        const selectedIds = projectsRef.current
          .filter((p) => p.selected)
          .map((p) => p.id);
        const payload: BatchStartRequest = {
          autoTrimSilence: true,
          autoConcat: true,
          autoAlignSubtitles: true,
          autoExportSrt: true,
          ...req,
          ...(req.projectIds !== undefined
            ? { projectIds: req.projectIds }
            : selectedIds.length > 0
              ? { projectIds: selectedIds }
              : {}),
        };
        const res = await client.startBatch(payload);
        if (res.pipeline) setPipeline(res.pipeline);
        if (res.batch) setBatch(res.batch);
        setDismissedBatchKey(null);
        pushToast('info', '已启动一键全流程（生成 → 质检 → 去静音拼接 → 字幕导出）');
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '启动一键全流程失败');
      }
    },
    [pushToast],
  );

  const stopBatchRun = useCallback(async (): Promise<void> => {
    const client = apiRef.current;
    if (!client) return;
    try {
      const status = await client.stopBatch();
      setBatch(status);
      pushToast('info', '正在停止一键全流程任务');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '停止一键全流程失败');
    }
  }, [pushToast]);

  const batchRunKey = useMemo(
    () =>
      batch.runId
        ? `${batch.runId}:${batch.startedAt ?? 0}`
        : `${batch.phase}:${batch.startedAt ?? 0}:${batch.finishedAt ?? 0}`,
    [batch.runId, batch.startedAt, batch.phase, batch.finishedAt],
  );

  const batchBannerDismissed = !batch.active && dismissedBatchKey === batchRunKey;

  const dismissBatchBanner = useCallback(() => {
    if (batch.active) return;
    setDismissedBatchKey(batchRunKey);
  }, [batch.active, batchRunKey]);

  const mergeBrowserWorker = useCallback((worker: BrowserWorkerState): void => {
    setBrowsers((prev) => {
      const idx = prev.findIndex((b) => b.clientId === worker.clientId);
      if (idx === -1) return [...prev, worker];
      const next = prev.slice();
      next[idx] = worker;
      return next;
    });
  }, []);

  const refreshBrowserServicesState = useCallback(async (): Promise<void> => {
    const client = apiRef.current;
    if (!client) return;
    try {
      const snapshot = await client.getBrowserServicesState();
      setBrowsers(snapshot.browsers);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '刷新浏览器服务状态失败');
    }
  }, [pushToast]);

  const toggleBrowserService = useCallback(
    async (clientId: string, serviceId: PlatformId, enabled: boolean): Promise<void> => {
      const client = apiRef.current;
      if (!client) return;
      const key = `${clientId}:${serviceId}`;
      setPendingServiceKeys((prev) => ({ ...prev, [key]: true }));
      try {
        const updated = await client.toggleBrowserService(clientId, serviceId, enabled);
        mergeBrowserWorker(updated);
      } catch (err) {
        pushToast(
          'error',
          err instanceof Error
            ? err.message
            : `${enabled ? '开启' : '关闭'} ${serviceId.toUpperCase()} 服务失败`,
        );
      } finally {
        setPendingServiceKeys((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    },
    [mergeBrowserWorker, pushToast],
  );

  const recheckBrowserService = useCallback(
    async (clientId: string, serviceId: PlatformId): Promise<void> => {
      const client = apiRef.current;
      if (!client) return;
      const key = `${clientId}:${serviceId}`;
      setPendingServiceKeys((prev) => ({ ...prev, [key]: true }));
      try {
        const updated = await client.recheckBrowserService(clientId, serviceId);
        mergeBrowserWorker(updated);
      } catch (err) {
        pushToast(
          'error',
          err instanceof Error ? err.message : `重新检测 ${serviceId.toUpperCase()} 失败`,
        );
      } finally {
        setPendingServiceKeys((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    },
    [mergeBrowserWorker, pushToast],
  );

  const focusBrowserTab = useCallback(
    async (clientId: string, tabId: number): Promise<void> => {
      const client = apiRef.current;
      if (!client) return;
      try {
        await client.focusBrowserTab(clientId, tabId);
        pushToast('info', '已在对应浏览器中切换到该标签页');
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '切换浏览器标签页失败');
      }
    },
    [pushToast],
  );

  const setBrowserAlias = useCallback(
    async (clientId: string, alias: string): Promise<void> => {
      const client = apiRef.current;
      if (!client) return;
      try {
        const updated = await client.setBrowserAlias(clientId, alias);
        mergeBrowserWorker(updated);
        pushToast('info', '已更新浏览器备注名称');
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '更新浏览器备注失败');
      }
    },
    [mergeBrowserWorker, pushToast],
  );

  const setBrowserModelLock = useCallback(
    async (clientId: string, modelId: StudioSettings['flowPrimaryModelId'] | null): Promise<void> => {
      const client = apiRef.current;
      let prevLock: StudioSettings['flowPrimaryModelId'] | null | undefined;
      setBrowsers((prev) =>
        prev.map((b) => {
          if (b.clientId !== clientId) return b;
          prevLock = b.flowModelLock ?? null;
          return { ...b, flowModelLock: modelId };
        }),
      );
      if (!client) {
        return;
      }
      try {
        const updated = await client.setBrowserModelLock(clientId, modelId, true);
        mergeBrowserWorker(updated);
        pushToast(
          'info',
          modelId ? '已为该浏览器锁定 Flow 模型并同步' : '已恢复该浏览器跟随集群模型策略',
        );
      } catch (err) {
        if (prevLock !== undefined) {
          setBrowsers((prev) =>
            prev.map((b) => (b.clientId === clientId ? { ...b, flowModelLock: prevLock } : b)),
          );
        }
        pushToast('error', err instanceof Error ? err.message : '设置单浏览器模型锁定失败');
      }
    },
    [mergeBrowserWorker, pushToast],
  );

  const toggleAllService = useCallback(
    async (serviceId: PlatformId, enabled: boolean): Promise<void> => {
      const client = apiRef.current;
      if (!client) return;
      const serviceLabel = serviceId.toUpperCase();
      const targets = browsers.filter((b) => {
        if (!b.online || b.visualState === 'offline') return false;
        const currentEnabled = Boolean(
          serviceId === 'flow' ? b.services?.flow?.enabled : b.services?.vids?.enabled,
        );
        return currentEnabled !== enabled;
      });
      if (targets.length === 0) {
        pushToast(
          'info',
          `所有在线浏览器均已${enabled ? '开启' : '关闭'} ${serviceLabel}`,
        );
        return;
      }
      setPendingServiceKeys((prev) => {
        const next = { ...prev };
        for (const b of targets) {
          next[`${b.clientId}:${serviceId}`] = true;
        }
        return next;
      });
      try {
        const settled = await Promise.allSettled(
          targets.map((b) => client.toggleBrowserService(b.clientId, serviceId, enabled)),
        );
        let okCount = 0;
        for (const item of settled) {
          if (item.status === 'fulfilled') {
            mergeBrowserWorker(item.value);
            okCount += 1;
          }
        }
        pushToast(
          'info',
          `已为 ${okCount} 个在线浏览器${enabled ? '启用' : '关闭'} ${serviceLabel} 服务`,
        );
      } finally {
        setPendingServiceKeys((prev) => {
          const next = { ...prev };
          for (const b of targets) {
            delete next[`${b.clientId}:${serviceId}`];
          }
          return next;
        });
      }
    },
    [browsers, mergeBrowserWorker, pushToast],
  );

  const enableAllFlowServices = useCallback(async (): Promise<void> => {
    await toggleAllService('flow', true);
  }, [toggleAllService]);

  const enableAllVidsServices = useCallback(async (): Promise<void> => {
    await toggleAllService('vids', true);
  }, [toggleAllService]);

  const reloadBrowserExtensions = useCallback(
    async (clientIds?: string[]): Promise<void> => {
      const client = apiRef.current;
      if (!client) return;
      try {
        const res = await client.reloadBrowserExtensions(clientIds);
        if (res.reloaded > 0) {
          const notes: string[] = [];
          if (res.skippedBusy > 0) notes.push(`${res.skippedBusy} 个跑图中将空闲后自动更新`);
          if (res.skippedUnsupported > 0) notes.push(`${res.skippedUnsupported} 个旧扩展需手动点一次刷新`);
          pushToast(
            'info',
            `已热重载 ${res.reloaded} 个浏览器扩展${notes.length > 0 ? `（${notes.join('，')}）` : ''}`,
          );
        } else if (res.skippedBusy > 0) {
          pushToast('info', `${res.skippedBusy} 个浏览器正在跑图，完成后将自动热更新`);
        } else if (res.skippedUnsupported > 0) {
          pushToast('warn', `${res.skippedUnsupported} 个旧版本扩展需先在浏览器扩展页手动刷新一次`);
        } else {
          pushToast('info', '当前暂无需要热重载的在线扩展');
        }
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '热重载扩展失败');
      }
    },
    [pushToast],
  );

  const refreshBrowserCredits = useCallback(
    async (clientId: string): Promise<void> => {
      const client = apiRef.current;
      if (!client) return;
      try {
        const updated = await client.refreshBrowserCredits(clientId);
        if (updated && typeof updated === 'object' && 'clientId' in updated) {
          mergeBrowserWorker(updated);
        }
        pushToast('info', '已完成账号余额刷新');
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '刷新账号余额失败');
      }
    },
    [mergeBrowserWorker, pushToast],
  );

  const refreshAllBrowserCredits = useCallback(async (): Promise<void> => {
    const client = apiRef.current;
    if (!client) return;
    const online = browsers.filter((b) => b.online && b.visualState !== 'offline');
    if (online.length === 0) {
      pushToast('info', '当前暂无在线浏览器');
      return;
    }
    const results = await Promise.allSettled(
      online.map((b) => client.refreshBrowserCredits(b.clientId)),
    );
    let okCount = 0;
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value && typeof r.value === 'object' && 'clientId' in r.value) {
        mergeBrowserWorker(r.value);
        okCount += 1;
      }
    }
    if (okCount === 0) {
      pushToast('warn', '刷新余额未成功，请检查浏览器扩展连接或重新勾选 Flow');
      return;
    }
    pushToast('info', `已刷新 ${okCount}/${online.length} 个在线浏览器的账号余额`);
  }, [browsers, mergeBrowserWorker, pushToast]);

  const clearBrowserCooldown = useCallback(
    async (clientId: string): Promise<void> => {
      const client = apiRef.current;
      if (!client) return;
      try {
        await client.clearBrowserCooldown(clientId);
        pushToast('info', '已手动解除账号冷却状态');
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '解除冷却失败');
      }
    },
    [pushToast],
  );

  const reloadBrowserTab = useCallback(
    async (clientId: string, req: ReloadBrowserTabRequest = {}): Promise<void> => {
      const client = apiRef.current;
      if (!client) return;
      try {
        const res = await client.reloadBrowserTab(clientId, req);
        if (res.browser) {
          mergeBrowserWorker(res.browser);
        }
        const checked = req.serviceId && res.browser?.services[req.serviceId];
        if (checked && checked.status === 'error') {
          pushToast('error', checked.message || '页面复检未通过，请先检查浏览器');
          return;
        }
        pushToast(
          'info',
          res.claimedCount > 0
            ? `已刷新页面并自动认领 ${res.claimedCount} 段成片`
            : '已刷新浏览器标签页并重新探测服务状态',
        );
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '刷新浏览器标签页失败');
      }
    },
    [mergeBrowserWorker, pushToast],
  );

  const cleanupBrowserTabs = useCallback(
    async (clientId: string): Promise<void> => {
      const client = apiRef.current;
      if (!client) return;
      try {
        await client.cleanupBrowserTabs(clientId);
        pushToast('info', '已清理该浏览器的插件临时标签页');
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '清理临时标签页失败');
      }
    },
    [pushToast],
  );

  const cleanupAllBrowserTabs = useCallback(async (): Promise<void> => {
    const client = apiRef.current;
    if (!client) return;
    const online = browsers.filter((b) => b.visualState !== 'offline');
    if (online.length === 0) {
      pushToast('info', '当前暂无在线浏览器需要清理');
      return;
    }
    await Promise.allSettled(online.map((b) => client.cleanupBrowserTabs(b.clientId)));
    pushToast('info', `已请求清理 ${online.length} 个在线浏览器的临时标签页`);
  }, [browsers, pushToast]);

  const applyCalibration = useCallback(
    async (suggestion: CreditCalibrationSuggestion): Promise<void> => {
      const client = apiRef.current;
      if (!client) return;
      try {
        const res = await client.applyCreditCalibration({
          modelId: suggestion.modelId,
          resolution: suggestion.resolution,
          durationSec: suggestion.durationSec,
          observedCost: suggestion.observedCost,
        });
        if (res.settings) setSettings(res.settings);
        if (res.calibrationSuggestions) {
          setCalibrationSuggestions(res.calibrationSuggestions);
        } else {
          setCalibrationSuggestions((prev) =>
            prev.filter(
              (s) =>
                !(
                  s.modelId === suggestion.modelId &&
                  s.resolution === suggestion.resolution &&
                  s.durationSec === suggestion.durationSec
                ),
            ),
          );
        }
        pushToast('info', `已同步新单价：${suggestion.observedCost} 积分`);
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '应用单价校准失败');
      }
    },
    [pushToast],
  );

  const patchSettings = useCallback(
    async (patch: StudioSettingsPatch): Promise<void> => {
      const client = apiRef.current;
      if (!client) {
        setSettings((prev) => ({
          ...prev,
          ...patch,
          alignment: patch.alignment
            ? { ...prev.alignment, ...patch.alignment }
            : prev.alignment,
          export: patch.export ? { ...prev.export, ...patch.export } : prev.export,
          silenceTrim: patch.silenceTrim
            ? { ...prev.silenceTrim, ...patch.silenceTrim }
            : prev.silenceTrim,
          speechQa: patch.speechQa
            ? { ...prev.speechQa, ...patch.speechQa }
            : prev.speechQa,
          subtitlePresets: patch.subtitlePresets
            ? patch.subtitlePresets
            : prev.subtitlePresets,
        }));
        pushToast('info', '设置已更新（预览模式）');
        return;
      }
      try {
        const next = await client.patchSettings(patch);
        setSettings(next);
        pushToast('info', '设置已保存');
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '保存设置失败');
      }
    },
    [pushToast],
  );

  const downloadComponents = useCallback(
    async (target: DownloadComponentsRequest['target']): Promise<void> => {
      const client = apiRef.current;
      if (!client) {
        pushToast('warn', '请在桌面端下载离线组件');
        return;
      }
      try {
        const status = await client.downloadComponents(target);
        setComponents(status);
        if (status.error) {
          pushToast('warn', status.error);
        } else if (status.allReady) {
          pushToast('info', '离线组件已校验就绪');
        }
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '下载离线组件失败');
      }
    },
    [pushToast],
  );

  const cancelComponentsDownload = useCallback(async (): Promise<void> => {
    const client = apiRef.current;
    if (!client) return;
    try {
      const status = await client.cancelComponentsDownload();
      if (status) setComponents(status);
      pushToast('info', '已取消组件下载');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '取消下载失败');
    }
  }, [pushToast]);

  const importLocalModelsDir = useCallback(async (): Promise<void> => {
    const bridge = window.studioBridge;
    const client = apiRef.current;
    if (!bridge?.selectDirectory || !client) {
      pushToast('warn', '请在桌面端选择本地模型目录');
      return;
    }
    const dir = await bridge.selectDirectory('选择包含 MMS-FA 与 Silero VAD 模型的目录');
    if (!dir) return;
    try {
      const status = await client.importLocalModels(dir);
      setComponents(status);
      if (status.error) {
        pushToast('warn', `模型导入提示：${status.error}`);
      } else {
        pushToast('info', '本地模型已通过 SHA-256 校验并导入');
      }
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '导入本地模型目录失败');
    }
  }, [pushToast]);

  const importLocalFfmpegDir = useCallback(async (): Promise<void> => {
    const bridge = window.studioBridge;
    const client = apiRef.current;
    if (!bridge?.selectDirectory || !client) {
      pushToast('warn', '请在桌面端选择本地 FFmpeg 目录');
      return;
    }
    const dir = await bridge.selectDirectory('选择包含 ffmpeg 与 ffprobe 的目录');
    if (!dir) return;
    try {
      const status = await client.importLocalFfmpeg(dir);
      setComponents(status);
      if (status.error) {
        pushToast('warn', `FFmpeg 导入提示：${status.error}`);
      } else {
        pushToast('info', '本地 FFmpeg 与 ffprobe 已校验并导入');
      }
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '导入本地 FFmpeg 目录失败');
    }
  }, [pushToast]);

  const refreshComponentsStatus = useCallback(async (): Promise<void> => {
    const client = apiRef.current;
    if (!client) return;
    try {
      const status = await client.getComponentsStatus();
      setComponents(status);
      pushToast('info', status.allReady ? '全部离线组件校验通过' : '组件状态已刷新');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '刷新组件状态失败');
    }
  }, [pushToast]);

  const refreshSubtitleRows = useCallback(async (): Promise<void> => {
    const client = apiRef.current;
    if (!client) return;
    try {
      const rows = await client.getSubtitleRows();
      setSubtitleRows(rows);
    } catch {
      // Ignore transient refresh failures
    }
  }, []);

  const persistSubtitleRows = useCallback(
    async (rows: SubtitleBatchRow[]): Promise<void> => {
      setSubtitleRows(rows);
      const client = apiRef.current;
      if (!client) return;
      try {
        await client.putSubtitleRows(rows);
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '保存字幕队列失败');
      }
    },
    [pushToast],
  );

  const getAssetThumbUrl = useCallback((projectId: string, assetId: string): string => {
    return apiRef.current?.getAssetThumbUrl(projectId, assetId) ?? '';
  }, []);

  const getSegmentVideoUrl = useCallback(
    (projectId: string, segmentId: string, cacheBuster?: number | string): string => {
      return apiRef.current?.getSegmentVideoUrl(projectId, segmentId, cacheBuster) ?? '';
    },
    [],
  );

  const getFinalVideoUrl = useCallback(
    (projectId: string, cacheBuster?: number | string): string => {
      return apiRef.current?.getFinalVideoUrl(projectId, cacheBuster) ?? '';
    },
    [],
  );

  const openExtensionDir = useCallback(async (): Promise<void> => {
    const bridge = window.studioBridge;
    if (!bridge?.openExtensionDir) {
      pushToast('info', `请加载 unpacked 扩展目录：${connectionInfo?.extensionDir ?? 'extension-build'}`);
      return;
    }
    try {
      await bridge.openExtensionDir();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '打开扩展目录失败');
    }
  }, [connectionInfo?.extensionDir, pushToast]);

  const synthesizeTts = useCallback(
    async (req: SynthesizeTtsRequest, signal?: AbortSignal): Promise<Blob> => {
      const client = apiRef.current;
      if (!client) {
        throw new Error('桌面本地服务未连接，无法使用朗读功能');
      }
      return client.synthesizeTts(req, signal);
    },
    [],
  );

  const openPath = useCallback(
    async (targetPath: string): Promise<void> => {
      if (!targetPath) return;
      const bridge = window.studioBridge;
      if (!bridge?.openPath) return;
      try {
        await bridge.openPath(targetPath);
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '打开文件失败');
      }
    },
    [pushToast],
  );

  const revealInFolder = useCallback(
    async (targetPath: string): Promise<void> => {
      if (!targetPath) return;
      const bridge = window.studioBridge;
      if (!bridge?.revealInFolder) return;
      try {
        await bridge.revealInFolder(targetPath);
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : '打开所在目录失败');
      }
    },
    [pushToast],
  );

  const onlineBrowsers = useMemo(
    () => browsers.filter((b) => b.online && b.visualState !== 'offline'),
    [browsers],
  );

  // Deduplicate Flow credit totals by normalized Google email so multi-window same account isn't double-counted
  const totalAvailableCredits = useMemo(() => {
    const byEmail = new Map<string, number>();
    for (const b of onlineBrowsers) {
      const flowSvc = b.services?.flow;
      const flowCredits =
        b.creditsBalance !== null
          ? b.creditsBalance
          : flowSvc?.status === 'ready' && flowSvc.creditsBalance !== null
            ? flowSvc.creditsBalance
            : null;
      if (flowCredits === null) continue;
      const emailRaw =
        flowSvc?.status === 'ready' && flowSvc.email ? flowSvc.email : b.email || b.clientId;
      const key = emailRaw.trim().toLowerCase();
      const available = Math.max(0, flowCredits - b.creditsReserved);
      const prev = byEmail.get(key);
      if (prev === undefined || available < prev) {
        byEmail.set(key, available);
      }
    }
    let sum = 0;
    for (const v of byEmail.values()) sum += v;
    return sum;
  }, [onlineBrowsers]);

  return {
    connectionInfo,
    standalonePreview,
    connected,
    loading,
    settings,
    projects,
    subtitleRows,
    browsers,
    onlineBrowsers,
    pendingServiceKeys,
    totalAvailableCredits,
    pipeline,
    batch,
    batchBannerDismissed,
    dismissBatchBanner,
    components,
    calibrationSuggestions,
    selectedProjectId,
    setSelectedProjectId,
    selectedSegmentId,
    setSelectedSegmentId,
    selectedProject,
    selectedSegment,
    busyProjectIds,
    projectWaveforms,
    toasts,
    pushToast,
    dismissToast,
    refreshSnapshot,
    createProject,
    importClipboardProjects,
    patchProject,
    deleteProject,
    deleteProjects,
    addLocalAssets,
    addUrlAssets,
    pickAndAddLocalImages,
    pickAndAddImageFolder,
    removeAsset,
    patchSegment,
    applySegmentPrompt,
    rerunSegment,
    approveSegment,
    retryFailedSegments,
    claimProjectClips,
    concatProject,
    autoTrimProjectSilence,
    getSegmentAudioAnalysis,
    fetchProjectFinalWaveform,
    alignProjectSubtitles,
    updateProjectSubtitles: persistProjectCuesWithUndo,
    canUndoProjectCues,
    canRedoProjectCues,
    undoProjectCues,
    redoProjectCues,
    exportProjectSrt,
    handoffToSubtitleStudio,
    startPipeline,
    stopPipeline,
    startBatchRun,
    stopBatchRun,
    refreshBrowserServicesState,
    toggleBrowserService,
    recheckBrowserService,
    applyClusterFlowModel,
    focusBrowserTab,
    setBrowserAlias,
    setBrowserModelLock,
    enableAllFlowServices,
    enableAllVidsServices,
    reloadBrowserExtensions,
    refreshBrowserCredits,
    refreshAllBrowserCredits,
    clearBrowserCooldown,
    reloadBrowserTab,
    cleanupBrowserTabs,
    cleanupAllBrowserTabs,
    applyCalibration,
    patchSettings,
    downloadComponents,
    cancelComponentsDownload,
    importLocalModelsDir,
    importLocalFfmpegDir,
    refreshComponentsStatus,
    refreshSubtitleRows,
    persistSubtitleRows,
    getAssetThumbUrl,
    getSegmentVideoUrl,
    getFinalVideoUrl,
    synthesizeTts,
    openExtensionDir,
    openPath,
    revealInFolder,
  };
}

export type PipelineStore = ReturnType<typeof usePipelineStore>;
