import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  FolderOpen,
  ImagePlus,
  Layers,
  Loader2,
  RotateCcw,
  Square,
  X,
  XCircle,
} from 'lucide-react';
import type { BatchWorkflowPhase, SubtitleCue } from '../../../shared/types';
import { formatApproxSec, formatCredits } from '../../lib/format';
import { hasOpenModalDialog, isTextEditingTarget } from '../../lib/keyboard';
import type { PipelineStore } from '../../state/usePipelineStore';
import { findActiveCueAtTimeMs } from '../../state/subtitle-store-helpers';
import type { SettingsTabId } from '../shared-shell/SettingsModal';
import { BrowserClusterStrip } from './BrowserClusterStrip';
import { ClipboardImportModal } from './ClipboardImportModal';
import { FinalVideoPreviewModal } from './FinalVideoPreviewModal';
import { GoogleImagePopover } from './GoogleImagePopover';
import { ProjectPipelineTable } from './ProjectPipelineTable';
import type { SegmentMediaPlaybackControls } from './SegmentMediaPreview';
import {
  UnifiedInspectorDock,
  type InspectorDockMode,
} from './UnifiedInspectorDock';
import { VideoPipelineEmptyState } from './VideoPipelineEmptyState';

interface VideoPipelinePageProps {
  store: PipelineStore;
  clipboardModalOpen: boolean;
  onOpenClipboardModal: () => void;
  onCloseClipboardModal: () => void;
  onOpenBrowserPool: () => void;
  onOpenSettings?: (tab?: SettingsTabId) => void;
  onHandoffToSubtitlePage: (projectId: string) => Promise<void>;
  onRequestDeleteSelectedProjects?: () => void;
}

function extractDroppedPaths(e: DragEvent<HTMLElement>): string[] {
  const bridge = window.studioBridge;
  if (!bridge?.getPathForFile) return [];
  return Array.from(e.dataTransfer.files)
    .map((f) => bridge.getPathForFile(f))
    .filter((p): p is string => Boolean(p && p.trim().length > 0));
}

const BATCH_STAGE_STEPS: ReadonlyArray<{
  key: 'generating' | 'qa_retrying' | 'concatenating' | 'subtitles';
  label: string;
}> = [
  { key: 'generating', label: '生成中' },
  { key: 'qa_retrying', label: '语音质检/重跑' },
  { key: 'concatenating', label: '去静音拼接' },
  { key: 'subtitles', label: '对齐并导出字幕' },
];

function getBatchStageIndex(phase: BatchWorkflowPhase): number {
  switch (phase) {
    case 'generating':
      return 0;
    case 'qa_retrying':
      return 1;
    case 'concatenating':
      return 2;
    case 'aligning_subtitles':
    case 'exporting':
      return 3;
    case 'completed':
    case 'completed_with_warnings':
      return 4;
    default:
      return -1;
  }
}

function getBatchTerminalMeta(phase: BatchWorkflowPhase): {
  label: string;
  badgeClass: string;
  containerClass: string;
} {
  switch (phase) {
    case 'completed':
      return {
        label: '完成',
        badgeClass: 'border-emerald-200 bg-emerald-100 text-emerald-800',
        containerClass: 'border-emerald-200 bg-emerald-50/75 text-emerald-950',
      };
    case 'completed_with_warnings':
      return {
        label: '含警告完成',
        badgeClass: 'border-amber-300 bg-amber-100 text-amber-900',
        containerClass: 'border-amber-200 bg-amber-50/80 text-amber-950',
      };
    case 'stopped':
      return {
        label: '已停止',
        badgeClass: 'border-slate-300 bg-slate-200 text-slate-800',
        containerClass: 'border-slate-200 bg-slate-100/85 text-slate-900',
      };
    case 'failed':
      return {
        label: '失败',
        badgeClass: 'border-red-300 bg-red-100 text-red-800',
        containerClass: 'border-red-200 bg-red-50/85 text-red-950',
      };
    default:
      return {
        label: '全流程执行中',
        badgeClass: 'border-blue-200 bg-blue-100 text-blue-800',
        containerClass: 'border-blue-200 bg-blue-50/75 text-blue-950',
      };
  }
}

export function VideoPipelinePage({
  store,
  clipboardModalOpen,
  onOpenClipboardModal,
  onCloseClipboardModal,
  onOpenBrowserPool,
  onOpenSettings,
  onHandoffToSubtitlePage,
  onRequestDeleteSelectedProjects,
}: VideoPipelinePageProps) {
  const [googleImageTargetProjectId, setGoogleImageTargetProjectId] = useState<
    string | '__new__' | null
  >(null);
  const [previewFinalProjectId, setPreviewFinalProjectId] = useState<
    string | null
  >(null);

  // Unified right dock state
  const [dockWidth, setDockWidth] = useState<number>(400);
  const [dockMode, setDockMode] = useState<InspectorDockMode>('segment');
  const [selectedCueIdByProject, setSelectedCueIdByProject] = useState<
    Record<string, string | null>
  >({});

  // Single master video playback clock state (Col 5 <video> drives Col 6 WaveformLane)
  const videoElMapRef = useRef<Map<string, HTMLVideoElement>>(new Map());
  const playbackFocusRef = useRef<'segment' | 'timeline'>('segment');
  const segmentControlsRef = useRef<SegmentMediaPlaybackControls | null>(null);
  const ttsStopRef = useRef<(() => void) | null>(null);
  const [activePlaybackProjectId, setActivePlaybackProjectId] = useState<
    string | null
  >(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playheadMsByProject, setPlayheadMsByProject] = useState<
    Record<string, number>
  >({});
  const [loopCue, setLoopCue] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<0.75 | 1.0 | 1.25>(1.0);
  const projectsRef = useRef(store.projects);
  projectsRef.current = store.projects;
  const selectedCueIdByProjectRef = useRef(selectedCueIdByProject);
  selectedCueIdByProjectRef.current = selectedCueIdByProject;
  const loopCueRef = useRef(loopCue);
  loopCueRef.current = loopCue;

  // Bottom dropzone visual state
  const [dropStripMode, setDropStripMode] = useState<'single' | 'batch' | null>(
    null,
  );
  const fetchedWaveformKeysRef = useRef<Map<string, string>>(new Map());

  // Global Ctrl+V / Cmd+V shortcut opens Clipboard Import modal when not typing
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'v') return;
      if (clipboardModalOpen || googleImageTargetProjectId !== null) return;
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName.toLowerCase();
        if (
          tag === 'input' ||
          tag === 'textarea' ||
          tag === 'select' ||
          target.isContentEditable
        ) {
          return;
        }
      }
      e.preventDefault();
      onOpenClipboardModal();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [clipboardModalOpen, googleImageTargetProjectId, onOpenClipboardModal]);

  // Prevent Electron window default navigation on external file drag/drop
  useEffect(() => {
    const preventFileNav = (e: globalThis.DragEvent) => {
      if (e.dataTransfer?.types?.includes('Files')) {
        e.preventDefault();
      }
    };
    window.addEventListener('dragover', preventFileNav);
    window.addEventListener('drop', preventFileNav);
    return () => {
      window.removeEventListener('dragover', preventFileNav);
      window.removeEventListener('drop', preventFileNav);
    };
  }, []);

  // Auto-fetch final video waveform peaks whenever a project has a new/updated concatenated video
  useEffect(() => {
    for (const proj of store.projects) {
      if (!proj.finalVideoPath) continue;
      const cacheKey = `${proj.finalVideoPath}|${proj.finalVideoDurationMs ?? 0}`;
      const prevKey = fetchedWaveformKeysRef.current.get(proj.id);
      const existingWave = store.projectWaveforms[proj.id];
      if (existingWave && prevKey === cacheKey) {
        continue;
      }
      if (prevKey === cacheKey) continue;
      fetchedWaveformKeysRef.current.set(proj.id, cacheKey);
      void store.fetchProjectFinalWaveform(proj.id, Boolean(existingWave));
    }
  }, [store.projects, store.projectWaveforms, store.fetchProjectFinalWaveform]);

  const selectedProject = store.selectedProject;
  const selectedCueId = useMemo(() => {
    if (!selectedProject) return null;
    const stored = selectedCueIdByProject[selectedProject.id];
    if (
      stored &&
      selectedProject.subtitleCues.some((c) => c.id === stored)
    ) {
      return stored;
    }
    return selectedProject.subtitleCues[0]?.id ?? null;
  }, [selectedProject, selectedCueIdByProject]);

  // Register Col 5 <video> element as the single master playback clock
  const registerVideoElement = useCallback(
    (projectId: string, el: HTMLVideoElement | null) => {
      const map = videoElMapRef.current;
      const prev = map.get(projectId);
      if (prev && prev !== el) {
        prev.onplay = null;
        prev.onpause = null;
        prev.onended = null;
      }
      if (!el) {
        map.delete(projectId);
        return;
      }
      el.playbackRate = playbackRate;
      el.onplay = () => {
        playbackFocusRef.current = 'timeline';
        segmentControlsRef.current?.pause();
        ttsStopRef.current?.();
        for (const [pid, other] of map.entries()) {
          if (pid !== projectId && !other.paused) {
            other.pause();
          }
        }
        setActivePlaybackProjectId(projectId);
        setIsPlaying(true);
      };
      el.onpause = () => {
        setActivePlaybackProjectId((cur) => {
          if (cur === projectId) setIsPlaying(false);
          return cur;
        });
      };
      el.onended = () => {
        setActivePlaybackProjectId((cur) => {
          if (cur === projectId) setIsPlaying(false);
          return cur;
        });
      };
      map.set(projectId, el);
    },
    [playbackRate],
  );

  // Sync playbackRate across mounted video elements
  useEffect(() => {
    for (const el of videoElMapRef.current.values()) {
      el.playbackRate = playbackRate;
    }
  }, [playbackRate]);

  // Smooth RAF playhead sync + loop-cue enforcement + auto-switching active subtitle cue on Col 5 <video>
  useEffect(() => {
    if (!isPlaying || !activePlaybackProjectId) return;
    let rafId = 0;

    const tick = () => {
      const vid = videoElMapRef.current.get(activePlaybackProjectId);
      if (vid) {
        const ms = Math.round(vid.currentTime * 1000);
        setPlayheadMsByProject((prev) =>
          prev[activePlaybackProjectId] === ms
            ? prev
            : { ...prev, [activePlaybackProjectId]: ms },
        );

        const proj = projectsRef.current.find(
          (p) => p.id === activePlaybackProjectId,
        );
        if (proj && proj.subtitleCues.length > 0) {
          if (loopCueRef.current) {
            const cueId =
              selectedCueIdByProjectRef.current[activePlaybackProjectId] ??
              proj.subtitleCues[0]?.id ??
              null;
            const cue = proj.subtitleCues.find((c) => c.id === cueId);
            if (cue && ms >= cue.endMs) {
              vid.currentTime = cue.startMs / 1000;
            }
          } else if (!isTextEditingTarget(document.activeElement)) {
            const matchedCue = findActiveCueAtTimeMs(proj.subtitleCues, ms);
            if (
              matchedCue &&
              selectedCueIdByProjectRef.current[activePlaybackProjectId] !==
                matchedCue.id
            ) {
              setSelectedCueIdByProject((prev) =>
                prev[activePlaybackProjectId] === matchedCue.id
                  ? prev
                  : { ...prev, [activePlaybackProjectId]: matchedCue.id },
              );
            }
          }
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlaying, activePlaybackProjectId]);

  const handleTogglePlay = useCallback(
    (projectId: string) => {
      playbackFocusRef.current = 'timeline';
      const vid = videoElMapRef.current.get(projectId);
      if (!vid) return;

      segmentControlsRef.current?.pause();
      ttsStopRef.current?.();
      for (const [pid, other] of videoElMapRef.current.entries()) {
        if (pid !== projectId && !other.paused) {
          other.pause();
        }
      }

      if (!vid.paused && !vid.ended) {
        vid.pause();
        return;
      }

      if (loopCue) {
        const proj = store.projects.find((p) => p.id === projectId);
        const cueId =
          selectedCueIdByProject[projectId] ?? proj?.subtitleCues[0]?.id ?? null;
        const cue = proj?.subtitleCues.find((c) => c.id === cueId);
        const curMs = Math.round(vid.currentTime * 1000);
        if (cue && (curMs < cue.startMs || curMs >= cue.endMs)) {
          vid.currentTime = cue.startMs / 1000;
        }
      }

      setActivePlaybackProjectId(projectId);
      if (store.selectedProject?.id !== projectId) {
        store.setSelectedProjectId(projectId);
      }
      void vid.play().catch(() => undefined);
    },
    [loopCue, selectedCueIdByProject, store],
  );

  const handleSeekMs = useCallback((projectId: string, ms: number) => {
    playbackFocusRef.current = 'timeline';
    const clamped = Math.max(0, Math.round(ms));
    for (const [pid, other] of videoElMapRef.current.entries()) {
      if (pid !== projectId && !other.paused) {
        other.pause();
      }
    }
    const vid = videoElMapRef.current.get(projectId);
    if (vid) {
      vid.currentTime = clamped / 1000;
    }
    setActivePlaybackProjectId(projectId);
    setPlayheadMsByProject((prev) => ({ ...prev, [projectId]: clamped }));
    if (!loopCueRef.current && !isTextEditingTarget(document.activeElement)) {
      const proj = projectsRef.current.find((p) => p.id === projectId);
      if (proj && proj.subtitleCues.length > 0) {
        const matchedCue = findActiveCueAtTimeMs(proj.subtitleCues, clamped);
        if (
          matchedCue &&
          selectedCueIdByProjectRef.current[projectId] !== matchedCue.id
        ) {
          setSelectedCueIdByProject((prev) =>
            prev[projectId] === matchedCue.id
              ? prev
              : { ...prev, [projectId]: matchedCue.id },
          );
        }
      }
    }
  }, []);

  const handlePlayCue = useCallback((projectId: string, cue: SubtitleCue) => {
    playbackFocusRef.current = 'timeline';
    segmentControlsRef.current?.pause();
    ttsStopRef.current?.();
    store.setSelectedProjectId(projectId);
    setSelectedCueIdByProject((prev) => ({ ...prev, [projectId]: cue.id }));
    for (const [pid, other] of videoElMapRef.current.entries()) {
      if (pid !== projectId && !other.paused) {
        other.pause();
      }
    }
    const vid = videoElMapRef.current.get(projectId);
    if (vid) {
      vid.currentTime = Math.max(0, cue.startMs) / 1000;
      setActivePlaybackProjectId(projectId);
      setPlayheadMsByProject((prev) => ({
        ...prev,
        [projectId]: Math.max(0, cue.startMs),
      }));
      void vid.play().catch(() => undefined);
    }
  }, [store]);

  const handleSelectSegment = useCallback(
    (projectId: string, segmentId: string) => {
      playbackFocusRef.current = 'segment';
      store.setSelectedProjectId(projectId);
      store.setSelectedSegmentId(segmentId);
      setDockMode('segment');
    },
    [store],
  );

  const handleSelectCue = useCallback(
    (projectId: string, cueId: string) => {
      playbackFocusRef.current = 'timeline';
      store.setSelectedProjectId(projectId);
      setSelectedCueIdByProject((prev) => ({ ...prev, [projectId]: cueId }));
      setDockMode('subtitle_cue');
      const proj = store.projects.find((p) => p.id === projectId);
      const cue = proj?.subtitleCues.find((c) => c.id === cueId);
      if (cue) {
        handleSeekMs(projectId, cue.startMs);
      }
    },
    [handleSeekMs, store],
  );

  const pauseAllTimelineVideos = useCallback(() => {
    for (const vid of videoElMapRef.current.values()) {
      if (!vid.paused) vid.pause();
    }
  }, []);

  // Spacebar play/pause shortcut on Video Pipeline page (routes cleanly between Segment Preview & Timeline)
  useEffect(() => {
    const onSpaceKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space' && e.key !== ' ') return;
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      if (
        clipboardModalOpen ||
        googleImageTargetProjectId !== null ||
        previewFinalProjectId !== null ||
        hasOpenModalDialog()
      ) {
        return;
      }
      if (isTextEditingTarget(e.target)) return;

      const timelineTargetId =
        activePlaybackProjectId && videoElMapRef.current.has(activePlaybackProjectId)
          ? activePlaybackProjectId
          : selectedProject?.finalVideoPath && videoElMapRef.current.has(selectedProject.id)
            ? selectedProject.id
            : null;
      const segControls = segmentControlsRef.current;

      if (playbackFocusRef.current === 'segment' && segControls?.hasVideo) {
        e.preventDefault();
        segControls.togglePlay();
        return;
      }
      if (playbackFocusRef.current === 'timeline' && timelineTargetId) {
        e.preventDefault();
        handleTogglePlay(timelineTargetId);
        return;
      }
      if (segControls?.hasVideo) {
        e.preventDefault();
        segControls.togglePlay();
        return;
      }
      if (timelineTargetId) {
        e.preventDefault();
        handleTogglePlay(timelineTargetId);
      }
    };
    window.addEventListener('keydown', onSpaceKeyDown);
    return () => window.removeEventListener('keydown', onSpaceKeyDown);
  }, [
    clipboardModalOpen,
    googleImageTargetProjectId,
    previewFinalProjectId,
    activePlaybackProjectId,
    selectedProject,
    handleTogglePlay,
  ]);

  const handleToggleSubtitleLock = useCallback(
    (projectId: string) => {
      const proj = store.projects.find((p) => p.id === projectId);
      if (!proj) return;
      void store.updateProjectSubtitles(projectId, proj.subtitleCues, {
        locked: !proj.subtitleLocked,
      });
    },
    [store],
  );

  const handleStartDockResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = dockWidth;

    const onMove = (ev: globalThis.MouseEvent) => {
      const delta = startX - ev.clientX;
      setDockWidth(Math.max(320, Math.min(560, startW + delta)));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const googleImageTargetProject = useMemo(() => {
    if (!googleImageTargetProjectId || googleImageTargetProjectId === '__new__') {
      return null;
    }
    return (
      store.projects.find((p) => p.id === googleImageTargetProjectId) ?? null
    );
  }, [googleImageTargetProjectId, store.projects]);

  const footerBudget = useMemo(() => {
    const selectedProjects = store.projects.filter((p) => p.selected);
    const totalSegments = selectedProjects.reduce(
      (sum, p) => sum + p.segments.length,
      0,
    );
    const totalDurationSec = selectedProjects.reduce(
      (sum, p) => sum + p.estimatedTotalDurationSec,
      0,
    );
    const totalCredits = selectedProjects.reduce(
      (sum, p) => sum + p.estimatedTotalCredits,
      0,
    );
    return {
      selectedCount: selectedProjects.length,
      totalSegments,
      totalDurationSec,
      totalCredits,
    };
  }, [store.projects]);

  const handleSubmitGoogleUrls = async (urls: string[]) => {
    if (googleImageTargetProjectId === '__new__') {
      await store.createProject({
        sourceType: 'manual',
        imageSources: urls,
      });
      return;
    }
    if (googleImageTargetProjectId) {
      await store.addUrlAssets(googleImageTargetProjectId, urls);
    }
  };

  const handleDropNewProjectFiles = async (paths: string[]) => {
    await store.createProject({
      sourceType: 'local_images',
      imageSources: paths,
    });
  };

  const handleDropBatchProjectFiles = async (paths: string[]) => {
    for (const filePath of paths) {
      await store.createProject({
        sourceType: 'local_images',
        imageSources: [filePath],
      });
    }
  };

  const handleDropStripDrop = (
    e: DragEvent<HTMLDivElement>,
    mode: 'single' | 'batch',
  ) => {
    e.preventDefault();
    e.stopPropagation();
    setDropStripMode(null);
    const paths = extractDroppedPaths(e);
    if (paths.length === 0) return;
    if (mode === 'batch') {
      void handleDropBatchProjectFiles(paths);
    } else {
      void handleDropNewProjectFiles(paths);
    }
  };

  const previewFinalProject = useMemo(
    () =>
      previewFinalProjectId
        ? (store.projects.find((p) => p.id === previewFinalProjectId) ?? null)
        : null,
    [previewFinalProjectId, store.projects],
  );

  const flowPrimaryModelLabel = useMemo(
    () =>
      store.settings.modelSpecs.find(
        (m) => m.id === store.settings.flowPrimaryModelId,
      )?.displayName ?? store.settings.flowPrimaryModelId,
    [store.settings.modelSpecs, store.settings.flowPrimaryModelId],
  );

  const topCalibration = store.calibrationSuggestions[0] ?? null;
  const queuedSegmentIds = useMemo(
    () =>
      new Set(
        store.pipeline.running && !store.pipeline.stopping
          ? (store.pipeline.queuedSegmentIds ?? [])
          : [],
      ),
    [store.pipeline.running, store.pipeline.stopping, store.pipeline.queuedSegmentIds],
  );
  const inFlightSegmentIds = useMemo(
    () =>
      new Set(
        store.pipeline.running && !store.pipeline.stopping
          ? (store.pipeline.inFlightSegmentIds ?? [])
          : [],
      ),
    [store.pipeline.running, store.pipeline.stopping, store.pipeline.inFlightSegmentIds],
  );
  const batch = store.batch;
  const showBatchBanner = Boolean(
    batch && (batch.active || (batch.phase !== 'idle' && !store.batchBannerDismissed)),
  );

  const batchSummary = useMemo(() => {
    if (!batch) {
      return {
        totalQaRetries: 0,
        totalQaFails: 0,
        outputTarget: null as { path: string; isDir: boolean } | null,
        firstWarningTarget: null as { projectId: string; segmentId: string | null } | null,
      };
    }

    let totalQaRetries = 0;
    let totalQaFails = 0;
    let outputFile: string | null = null;
    let firstWarningProjectId: string | null = null;
    let firstWarningSegmentId: string | null = null;

    for (const outcome of batch.outcomes) {
      totalQaRetries += outcome.qaRetriedSegments;
      totalQaFails += outcome.qaFailedSegments;
      if (!outputFile) {
        outputFile = outcome.srtPath || outcome.finalVideoPath;
      }
      if (
        !firstWarningProjectId &&
        (outcome.status === 'needs_check' ||
          outcome.status === 'failed' ||
          outcome.qaFailedSegments > 0)
      ) {
        firstWarningProjectId = outcome.projectId;
      }
    }

    const targetIdSet = new Set(batch.targetProjectIds);
    const candidateProjects =
      targetIdSet.size > 0
        ? store.projects.filter((p) => targetIdSet.has(p.id))
        : store.projects;

    let outputDirFallback: string | null = null;
    for (const proj of candidateProjects) {
      if (!outputFile) {
        outputFile = proj.finalSrtPath || proj.finalVideoPath || null;
      }
      if (!outputDirFallback && proj.outputDir) {
        outputDirFallback = proj.outputDir;
      }
      const badSeg = proj.segments.find(
        (s) =>
          s.status === 'needs_check' ||
          s.status === 'failed' ||
          s.speechQaStatus === 'failed',
      );
      if (badSeg && !firstWarningSegmentId) {
        firstWarningProjectId = proj.id;
        firstWarningSegmentId = badSeg.id;
      }
    }

    if (firstWarningProjectId && !firstWarningSegmentId) {
      const warnProj = store.projects.find((p) => p.id === firstWarningProjectId);
      const badSeg = warnProj?.segments.find(
        (s) =>
          s.status === 'needs_check' ||
          s.status === 'failed' ||
          s.speechQaStatus === 'failed',
      );
      firstWarningSegmentId = badSeg?.id ?? warnProj?.segments[0]?.id ?? null;
    }

    const outputTarget = outputFile
      ? { path: outputFile, isDir: false }
      : outputDirFallback
        ? { path: outputDirFallback, isDir: true }
        : null;

    return {
      totalQaRetries,
      totalQaFails,
      outputTarget,
      firstWarningTarget: firstWarningProjectId
        ? { projectId: firstWarningProjectId, segmentId: firstWarningSegmentId }
        : null,
    };
  }, [batch, store.projects]);

  return (
    <main className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#F8FAFC]">
      <BrowserClusterStrip
        browsers={store.browsers}
        pendingServiceKeys={store.pendingServiceKeys}
        totalAvailableCredits={store.totalAvailableCredits}
        flowPrimaryModelId={store.settings.flowPrimaryModelId}
        flowPrimaryModelLabel={flowPrimaryModelLabel}
        ultraLockUnlimitedFlowModel={Boolean(store.settings.ultraLockUnlimitedFlowModel)}
        onToggleService={store.toggleBrowserService}
        onRecheckService={store.recheckBrowserService}
        onFocusTab={store.focusBrowserTab}
        onReloadTab={store.reloadBrowserTab}
        onEnableAllFlow={store.enableAllFlowServices}
        onReloadExtensions={store.reloadBrowserExtensions}
        onRefreshAllCredits={store.refreshAllBrowserCredits}
        onOpenPoolDrawer={onOpenBrowserPool}
      />

      {showBatchBanner && batch && (
        <div
          data-testid="batch-progress-strip"
          className={`shrink-0 border-b px-3.5 py-2 text-xs ${getBatchTerminalMeta(batch.phase).containerClass}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            {/* Phase Progress Stepper + Current Step Label */}
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] font-semibold ${getBatchTerminalMeta(batch.phase).badgeClass}`}
              >
                {batch.active ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : batch.phase === 'completed' ? (
                  <CheckCircle2 className="h-3 w-3" />
                ) : batch.phase === 'failed' ? (
                  <XCircle className="h-3 w-3" />
                ) : (
                  <AlertTriangle className="h-3 w-3" />
                )}
                <span>{getBatchTerminalMeta(batch.phase).label}</span>
              </span>

              <div className="hidden min-[1180px]:flex items-center gap-1 text-[11px]">
                {BATCH_STAGE_STEPS.map((step, idx) => {
                  const stageIdx = getBatchStageIndex(batch.phase);
                  const isDone = stageIdx > idx;
                  const isCurrent = batch.active && stageIdx === idx;
                  return (
                    <div key={step.key} className="flex items-center gap-1">
                      {idx > 0 && <span className="text-slate-300">→</span>}
                      <span
                        className={`rounded px-1.5 py-0.5 ${
                          isCurrent
                            ? 'bg-blue-600 font-semibold text-white'
                            : isDone
                              ? 'bg-emerald-100/90 font-medium text-emerald-800'
                              : 'bg-white/70 text-slate-500'
                        }`}
                      >
                        {step.label}
                      </span>
                    </div>
                  );
                })}
              </div>

              <span className="truncate text-[11.5px] font-medium">
                {batch.currentStepLabel || '准备全流程任务...'}
              </span>
            </div>

            {/* Counters & Quick Actions */}
            <div className="flex shrink-0 items-center gap-1.5">
              <span className="font-mono-tabular rounded border border-slate-200/80 bg-white/85 px-1.5 py-0.5 text-[11px] text-slate-700">
                项目 {batch.completedProjects}/{batch.totalProjects}
                {batch.warningProjects > 0 ? ` · ${batch.warningProjects} 警告` : ''}
                {batch.failedProjects > 0 ? ` · ${batch.failedProjects} 失败` : ''}
              </span>

              {(batchSummary.totalQaRetries > 0 || batchSummary.totalQaFails > 0) && (
                <span className="font-mono-tabular rounded border border-amber-200 bg-white/85 px-1.5 py-0.5 text-[11px] text-amber-800">
                  质检重跑 {batchSummary.totalQaRetries}
                  {batchSummary.totalQaFails > 0
                    ? ` · 待核查 ${batchSummary.totalQaFails}`
                    : ''}
                </span>
              )}

              {batchSummary.firstWarningTarget && (
                <button
                  type="button"
                  data-testid="batch-view-warning-btn"
                  onClick={() => {
                    const target = batchSummary.firstWarningTarget!;
                    store.setSelectedProjectId(target.projectId);
                    if (target.segmentId) {
                      store.setSelectedSegmentId(target.segmentId);
                    }
                    setDockMode('segment');
                  }}
                  className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded border border-amber-300 bg-amber-100 px-2 text-[11px] font-medium text-amber-900 hover:bg-amber-200 cursor-pointer"
                >
                  <AlertTriangle className="h-3 w-3" />
                  <span>查看异常片段</span>
                </button>
              )}

              {batchSummary.outputTarget && (
                <button
                  type="button"
                  data-testid="batch-open-output-btn"
                  onClick={() => {
                    const target = batchSummary.outputTarget!;
                    if (target.isDir) {
                      void store.openPath(target.path);
                    } else {
                      void store.revealInFolder(target.path);
                    }
                  }}
                  className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded border border-slate-300 bg-white px-2 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  <FolderOpen className="h-3 w-3 text-blue-600" />
                  <span>打开输出目录</span>
                </button>
              )}

              {batch.active ? (
                <button
                  type="button"
                  onClick={() => void store.stopBatchRun()}
                  className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded bg-red-600 px-2 text-[11px] font-medium text-white hover:bg-red-700 cursor-pointer"
                >
                  <Square className="h-2.5 w-2.5 fill-current" />
                  <span>停止</span>
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="batch-dismiss-btn"
                  onClick={store.dismissBatchBanner}
                  title="关闭批次进度条"
                  aria-label="关闭批次进度条"
                  className="flex h-6 w-6 items-center justify-center rounded border border-slate-200 bg-white/80 text-slate-500 hover:bg-white hover:text-slate-900 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          {batch.lastError && (
            <div className="mt-1 rounded border border-red-200 bg-red-50 px-2 py-1 text-[11px] text-red-700">
              {batch.lastError}
            </div>
          )}

          {batch.outcomes.length > 0 && (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              {batch.outcomes.map((outcome) => {
                const chipClass =
                  outcome.status === 'completed'
                    ? 'border-emerald-200 bg-white text-emerald-800'
                    : outcome.status === 'needs_check'
                      ? 'border-amber-300 bg-white text-amber-900'
                      : outcome.status === 'failed'
                        ? 'border-red-300 bg-white text-red-800'
                        : outcome.status === 'running'
                          ? 'border-blue-300 bg-white text-blue-800'
                          : 'border-slate-200 bg-white/80 text-slate-600';
                return (
                  <button
                    key={outcome.projectId}
                    type="button"
                    onClick={() => store.setSelectedProjectId(outcome.projectId)}
                    title={outcome.message ?? undefined}
                    className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-[11px] transition-colors hover:border-blue-400 cursor-pointer ${chipClass}`}
                  >
                    <span className="max-w-[140px] truncate font-semibold">
                      {outcome.projectName}
                    </span>
                    <span className="font-mono-tabular text-[10.5px] opacity-85">
                      {outcome.readySegments}/{outcome.totalSegments}
                    </span>
                    {outcome.qaRetriedSegments > 0 && (
                      <span className="inline-flex items-center gap-0.5 rounded bg-amber-50 px-1 text-[10px] text-amber-700">
                        <RotateCcw className="h-2.5 w-2.5" />
                        {outcome.qaRetriedSegments}
                      </span>
                    )}
                    {outcome.qaFailedSegments > 0 && (
                      <span className="rounded bg-red-50 px-1 text-[10px] font-medium text-red-700">
                        核查 {outcome.qaFailedSegments}
                      </span>
                    )}
                    {outcome.finalVideoPath && (
                      <span className="rounded bg-blue-50 px-1 text-[10px] text-blue-700">
                        成片
                      </span>
                    )}
                    {outcome.srtPath && (
                      <span className="rounded bg-emerald-50 px-1 text-[10px] text-emerald-700">
                        SRT
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {store.projects.length === 0 ? (
        <VideoPipelineEmptyState
          onlineBrowserCount={store.onlineBrowsers.length}
          bridgeWsUrl={
            store.connectionInfo?.bridgeWsUrl ?? 'ws://127.0.0.1:18788/bridge'
          }
          onOpenClipboardImport={onOpenClipboardModal}
          onSelectLocalImages={() => void store.pickAndAddLocalImages()}
          onSelectImageFolder={() => void store.pickAndAddImageFolder()}
          onOpenGoogleImageForNew={() => setGoogleImageTargetProjectId('__new__')}
          onCreateManualProject={() => void store.createProject()}
          onDropLocalFiles={(paths) => void handleDropNewProjectFiles(paths)}
          onOpenExtensionDir={() => void store.openExtensionDir()}
        />
      ) : (
        <>
          {/* Optional Compact Credit Calibration Banner */}
          {topCalibration && (
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-amber-200 bg-amber-50 px-3.5 py-1.5 text-xs text-amber-900">
              <div className="flex min-w-0 items-center gap-2">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                <span className="truncate">
                  实测扣分校准提醒：
                  <span className="font-mono-tabular font-semibold">
                    {topCalibration.modelId} ({topCalibration.resolution} ·{' '}
                    {topCalibration.durationSec}s)
                  </span>{' '}
                  当前单价配置为{' '}
                  <span className="font-mono-tabular">
                    {topCalibration.configuredCost}
                  </span>{' '}
                  分，近 {topCalibration.sampleCount} 次真实扣分为{' '}
                  <span className="font-mono-tabular font-semibold">
                    {topCalibration.observedCost}
                  </span>{' '}
                  分
                </span>
              </div>
              <button
                type="button"
                onClick={() => void store.applyCalibration(topCalibration)}
                className="flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded bg-blue-600 px-2.5 text-[11px] font-medium text-white hover:bg-blue-700"
              >
                <Check className="h-3 w-3" />
                <span>同步为新单价</span>
              </button>
            </div>
          )}

          {/* Full-Height Horizontal Workspace: Left 6-Col Scrollable Table + Right Unified Inspector Dock */}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {/* Left Area */}
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
              <ProjectPipelineTable
                projects={store.projects}
                selectedProjectId={store.selectedProject?.id ?? null}
                selectedSegmentId={store.selectedSegment?.id ?? null}
                selectedCueId={selectedCueId}
                queuedSegmentIds={queuedSegmentIds}
                inFlightSegmentIds={inFlightSegmentIds}
                busyProjectIds={store.busyProjectIds}
                settings={store.settings}
                modelSpecs={store.settings.modelSpecs}
                templates={store.settings.templates}
                browsers={store.browsers}
                projectWaveforms={store.projectWaveforms}
                activePlaybackProjectId={activePlaybackProjectId}
                isPlaying={isPlaying}
                playheadMsByProject={playheadMsByProject}
                loopCue={loopCue}
                playbackRate={playbackRate}
                canUndoCues={store.canUndoProjectCues}
                canRedoCues={store.canRedoProjectCues}
                getAssetThumbUrl={store.getAssetThumbUrl}
                getFinalVideoUrl={store.getFinalVideoUrl}
                registerVideoElement={registerVideoElement}
                onSelectProject={store.setSelectedProjectId}
                onSelectSegment={handleSelectSegment}
                onSelectCue={handleSelectCue}
                onPatchProject={store.patchProject}
                onDeleteProject={store.deleteProject}
                onDeleteSelectedProjects={onRequestDeleteSelectedProjects}
                pipelineRunning={store.pipeline.running || Boolean(store.batch?.active)}
                onPickLocalImages={(pid) => store.pickAndAddLocalImages(pid)}
                onDropLocalImages={(pid, paths) =>
                  store.addLocalAssets(pid, paths)
                }
                onOpenGoogleImagePopover={(pid) =>
                  setGoogleImageTargetProjectId(pid)
                }
                onRemoveAsset={store.removeAsset}
                onRunSingleProject={(pid) => store.startPipeline([pid])}
                onRetryFailedSegments={store.retryFailedSegments}
                onClaimProjectClips={store.claimProjectClips}
                onRerunSegment={(pid, segId) =>
                  store.rerunSegment(pid, segId, { startImmediately: true })
                }
                onApproveSegment={store.approveSegment}
                onConcatProject={store.concatProject}
                onPreviewFinalVideo={(pid) => setPreviewFinalProjectId(pid)}
                onAlignProjectSubtitles={store.alignProjectSubtitles}
                onUpdateProjectCues={store.updateProjectSubtitles}
                onUndoProjectCues={store.undoProjectCues}
                onRedoProjectCues={store.redoProjectCues}
                onToggleProjectSubtitleLock={handleToggleSubtitleLock}
                onExportProjectSrt={store.exportProjectSrt}
                onHandoffToSubtitle={onHandoffToSubtitlePage}
                onOpenPresetsSettings={() => onOpenSettings?.('presets')}
                onTogglePlay={handleTogglePlay}
                onSeekMs={handleSeekMs}
                onToggleLoopCue={() => setLoopCue((v) => !v)}
                onChangePlaybackRate={setPlaybackRate}
                onRevealInFolder={store.revealInFolder}
                onFocusBrowserTab={store.focusBrowserTab}
              />

              {/* Compact h-9 Bottom Drag-Drop Project Creation & Batch Summary Strip */}
              <div
                data-testid="workbench-image-dropzone"
                className="flex h-9 shrink-0 items-center justify-between gap-2 border-t border-slate-200 bg-slate-50 px-3 text-[11px]"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <div
                    data-testid="dropzone-new-single-project"
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      if (dropStripMode !== 'single') setDropStripMode('single');
                    }}
                    onDragLeave={() => setDropStripMode(null)}
                    onDrop={(e) => handleDropStripDrop(e, 'single')}
                    className={`flex h-6 items-center gap-1 whitespace-nowrap rounded border border-dashed px-2.5 transition-colors ${
                      dropStripMode === 'single'
                        ? 'border-blue-500 bg-blue-50 text-blue-700'
                        : 'border-slate-300 bg-white text-slate-600'
                    }`}
                  >
                    <ImagePlus className="h-3 w-3 text-blue-600" />
                    <span>拖入图片 → 合并新建 1 项目</span>
                  </div>
                  <div
                    data-testid="dropzone-new-batch-projects"
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      if (dropStripMode !== 'batch') setDropStripMode('batch');
                    }}
                    onDragLeave={() => setDropStripMode(null)}
                    onDrop={(e) => handleDropStripDrop(e, 'batch')}
                    className={`flex h-6 items-center gap-1 whitespace-nowrap rounded border border-dashed px-2.5 transition-colors ${
                      dropStripMode === 'batch'
                        ? 'border-blue-500 bg-blue-50 text-blue-700'
                        : 'border-slate-300 bg-white text-slate-600'
                    }`}
                  >
                    <Layers className="h-3 w-3 text-blue-600" />
                    <span>拖多图 → 按每图分别新建项目</span>
                  </div>
                </div>

                <span className="font-mono-tabular shrink-0 whitespace-nowrap text-slate-600">
                  已选 {footerBudget.selectedCount} 项 ·{' '}
                  {footerBudget.totalSegments} 段 · ~
                  {formatApproxSec(footerBudget.totalDurationSec)} · 预计{' '}
                  <strong className="font-semibold text-slate-900">
                    {formatCredits(footerBudget.totalCredits)} 分
                  </strong>
                </span>
              </div>
            </div>

            {/* Draggable Left-Edge Width Splitter (320px..560px) */}
            <div
              data-testid="inspector-dock-resizer"
              onMouseDown={handleStartDockResize}
              title="左右拖拽调整右侧停靠栏宽度"
              className="w-[5px] shrink-0 cursor-ew-resize bg-slate-200/70 transition-colors hover:bg-blue-500/45"
            />

            {/* Rightmost Unified Full-Height Inspector Dock */}
            <div
              style={{ width: `${dockWidth}px` }}
              className="h-full shrink-0 overflow-hidden"
            >
              <UnifiedInspectorDock
                project={store.selectedProject}
                dockMode={dockMode}
                onChangeDockMode={(nextMode) => {
                  playbackFocusRef.current = nextMode === 'segment' ? 'segment' : 'timeline';
                  setDockMode(nextMode);
                }}
                selectedSegmentId={store.selectedSegment?.id ?? null}
                selectedCueId={selectedCueId}
                playingCueId={
                  isPlaying &&
                  store.selectedProject &&
                  activePlaybackProjectId === store.selectedProject.id
                    ? (findActiveCueAtTimeMs(
                        store.selectedProject.subtitleCues,
                        playheadMsByProject[store.selectedProject.id] ?? 0,
                      )?.id ?? null)
                    : null
                }
                isTimelinePlaying={
                  Boolean(
                    isPlaying &&
                      store.selectedProject &&
                      activePlaybackProjectId === store.selectedProject.id,
                  )
                }
                queuedSegmentIds={queuedSegmentIds}
                inFlightSegmentIds={inFlightSegmentIds}
                isProjectBusy={
                  store.selectedProject
                    ? Boolean(store.busyProjectIds[store.selectedProject.id])
                    : false
                }
                settings={store.settings}
                modelSpecs={store.settings.modelSpecs}
                browsers={store.browsers}
                loopCue={loopCue}
                canUndoCues={
                  store.selectedProject
                    ? store.canUndoProjectCues(store.selectedProject.id)
                    : false
                }
                canRedoCues={
                  store.selectedProject
                    ? store.canRedoProjectCues(store.selectedProject.id)
                    : false
                }
                getAssetThumbUrl={store.getAssetThumbUrl}
                getSegmentVideoUrl={store.getSegmentVideoUrl}
                onFetchSegmentAudioAnalysis={store.getSegmentAudioAnalysis}
                onSelectSegment={(segId) => {
                  playbackFocusRef.current = 'segment';
                  store.setSelectedSegmentId(segId);
                  setDockMode('segment');
                }}
                onPatchSegment={store.patchSegment}
                onApplySegmentPrompt={store.applySegmentPrompt}
                onRerunSegment={store.rerunSegment}
                onApproveSegment={store.approveSegment}
                onAutoTrimSilence={(pid) =>
                  store.autoTrimProjectSilence(pid, { overwriteManual: false })
                }
                onOpenPath={store.openPath}
                onSelectCue={handleSelectCue}
                onUpdateCues={store.updateProjectSubtitles}
                onUndoCues={store.undoProjectCues}
                onRedoCues={store.redoProjectCues}
                onPlayCue={handlePlayCue}
                onToggleLoopCue={() => setLoopCue((v) => !v)}
                onExportProjectSrt={store.exportProjectSrt}
                onFocusBrowserTab={store.focusBrowserTab}
                onSynthesizeTts={store.synthesizeTts}
                onTtsError={(msg) => store.pushToast('error', msg)}
                onBeforePlayTts={() => {
                  segmentControlsRef.current?.pause();
                  pauseAllTimelineVideos();
                }}
                onRegisterTtsStop={(stop) => {
                  ttsStopRef.current = stop;
                }}
                onRegisterSegmentControls={(controls) => {
                  segmentControlsRef.current = controls;
                }}
                onSegmentPlaybackInteract={() => {
                  playbackFocusRef.current = 'segment';
                }}
                onSegmentPlayStarted={() => {
                  playbackFocusRef.current = 'segment';
                  ttsStopRef.current?.();
                  pauseAllTimelineVideos();
                }}
              />
            </div>
          </div>
        </>
      )}

      {/* Modals */}
      <ClipboardImportModal
        open={clipboardModalOpen}
        onClose={onCloseClipboardModal}
        settings={store.settings}
        onImport={async (req) => {
          await store.importClipboardProjects(req);
        }}
      />

      <GoogleImagePopover
        open={googleImageTargetProjectId !== null}
        projectName={googleImageTargetProject?.name}
        onClose={() => setGoogleImageTargetProjectId(null)}
        onSubmit={handleSubmitGoogleUrls}
      />

      <FinalVideoPreviewModal
        project={previewFinalProject}
        videoUrl={
          previewFinalProject?.finalVideoPath
            ? store.getFinalVideoUrl(
                previewFinalProject.id,
                previewFinalProject.updatedAt,
              )
            : ''
        }
        onClose={() => setPreviewFinalProjectId(null)}
        onOpenPath={store.openPath}
        onRevealInFolder={store.revealInFolder}
      />
    </main>
  );
}
