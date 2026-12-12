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
  ArrowRight,
  CheckCircle2,
  Download,
  FolderOpen,
  Globe,
  ImagePlus,
  Layers,
  Link2,
  Loader2,
  Lock,
  LockOpen,
  Maximize2,
  Minus,
  Pause,
  Play,
  Plus,
  Redo2,
  RefreshCw,
  RotateCcw,
  Scissors,
  Settings2,
  Trash2,
  Undo2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { resolveSubtitlePreset } from '../../../domain/subtitle-presets';
import { isSegmentActiveStatus } from '../../../domain/pipeline-state-machine';
import type { ConcatProjectRequest } from '../../../shared/api-contract';
import {
  findModelSpec,
  type AspectRatio,
  type ModelId,
  type PlatformId,
  type PlatformModelSpec,
  type VideoResolution,
} from '../../../shared/platform-models';
import type {
  BrowserWorkerState,
  PromptTemplate,
  StudioSettings,
  SubtitleCue,
  VideoProject,
  VideoProjectPatch,
  VideoSegment,
  WaveformPeaksPayload,
} from '../../../shared/types';
import { WaveformLane } from '../../components/WaveformLane';
import {
  formatApproxSec,
  formatCredits,
  formatDurationMs,
  getProjectStatusMeta,
  getSegmentStatusMeta,
  resolveSegmentBrowserBadge,
} from '../../lib/format';

export interface ProjectPipelineTableProps {
  projects: VideoProject[];
  selectedProjectId: string | null;
  selectedSegmentId: string | null;
  selectedCueId: string | null;
  queuedSegmentIds?: ReadonlySet<string>;
  inFlightSegmentIds?: ReadonlySet<string>;
  busyProjectIds: Record<string, boolean>;
  settings: StudioSettings;
  modelSpecs: ReadonlyArray<PlatformModelSpec>;
  templates: ReadonlyArray<PromptTemplate>;
  browsers?: ReadonlyArray<BrowserWorkerState>;
  projectWaveforms: Record<string, WaveformPeaksPayload>;
  activePlaybackProjectId: string | null;
  isPlaying: boolean;
  playheadMsByProject: Record<string, number>;
  loopCue: boolean;
  playbackRate: 0.75 | 1.0 | 1.25;
  canUndoCues: (projectId: string) => boolean;
  canRedoCues: (projectId: string) => boolean;
  getAssetThumbUrl: (projectId: string, assetId: string) => string;
  getFinalVideoUrl: (projectId: string, cacheBuster?: number | string) => string;
  registerVideoElement: (projectId: string, el: HTMLVideoElement | null) => void;
  onSelectProject: (projectId: string) => void;
  onSelectSegment: (projectId: string, segmentId: string) => void;
  onSelectCue: (projectId: string, cueId: string) => void;
  onPatchProject: (projectId: string, patch: VideoProjectPatch) => Promise<unknown>;
  onDeleteProject: (projectId: string) => Promise<void>;
  onDeleteSelectedProjects?: () => void;
  pipelineRunning?: boolean;
  onPickLocalImages: (projectId: string) => Promise<void>;
  onDropLocalImages: (projectId: string, paths: string[]) => Promise<void>;
  onOpenGoogleImagePopover: (projectId: string) => void;
  onRemoveAsset: (projectId: string, assetId: string) => Promise<void>;
  onRunSingleProject: (projectId: string) => Promise<void>;
  onRetryFailedSegments: (projectId: string) => Promise<void>;
  onClaimProjectClips?: (projectId: string) => Promise<void>;
  onRerunSegment: (projectId: string, segmentId: string) => Promise<void>;
  onApproveSegment?: (projectId: string, segmentId: string) => Promise<void>;
  onConcatProject: (projectId: string, options?: ConcatProjectRequest) => Promise<void>;
  onPreviewFinalVideo: (projectId: string) => void;
  onAlignProjectSubtitles: (projectId: string, presetId?: string) => Promise<void>;
  onUpdateProjectCues: (
    projectId: string,
    cues: SubtitleCue[],
    options?: { recordUndo?: boolean; prevSnapshot?: SubtitleCue[] },
  ) => void;
  onUndoProjectCues: (projectId: string) => void;
  onRedoProjectCues: (projectId: string) => void;
  onToggleProjectSubtitleLock: (projectId: string) => void;
  onExportProjectSrt: (projectId: string) => Promise<unknown>;
  onHandoffToSubtitle: (projectId: string) => Promise<void>;
  onOpenPresetsSettings: () => void;
  onTogglePlay: (projectId: string) => void;
  onSeekMs: (projectId: string, ms: number) => void;
  onToggleLoopCue: () => void;
  onChangePlaybackRate: (rate: 0.75 | 1.0 | 1.25) => void;
  onRevealInFolder: (targetPath: string) => Promise<void>;
  onFocusBrowserTab?: (clientId: string, tabId: number) => Promise<void>;
}

const DEFAULT_ROW_HEIGHT_PX = 180;
const MIN_ROW_HEIGHT_PX = 140;
const MAX_ROW_HEIGHT_PX = 600;

function getSegmentSpeechQaMeta(seg: VideoSegment): {
  label: string;
  badgeClass: string;
  title?: string;
} | null {
  const report = seg.speechQaReport;
  if (seg.speechQaStatus === 'retrying') {
    const count = Math.max(1, seg.qaRetryCount ?? 1);
    return {
      label: `语音质检重跑 x${count}`,
      badgeClass: 'border-amber-200 bg-amber-50 text-amber-800',
      title: report?.summary || '检测到截断或少读，正在自动重跑',
    };
  }
  if (
    seg.speechQaStatus === 'failed' ||
    report?.status === 'truncated' ||
    report?.status === 'missing_speech'
  ) {
    return {
      label: '语音待核查',
      badgeClass: 'border-red-200 bg-red-50 text-red-700',
      title: report?.summary || seg.error || '语音不完整或存在截断',
    };
  }
  if (report?.severity === 'warn' || report?.status === 'warn' || seg.speechQaStatus === 'warn') {
    const isAccentWarn =
      report?.reasonCodes?.includes('moderate_alignment_confidence') ||
      report?.reasonCodes?.includes('trailing_speech_unaligned');
    return {
      label: isAccentWarn ? '疑似走音待复听' : '轻度预警',
      badgeClass: 'border-amber-200 bg-amber-50 text-amber-700',
      title: report?.summary || '语音指标存在预警，建议复听核对',
    };
  }
  if (seg.speechQaStatus === 'passed' || report?.passed) {
    return {
      label: '语音完整',
      badgeClass: 'border-emerald-200 bg-emerald-50 text-emerald-700',
      title: report?.summary || '语音完整性自动质检通过',
    };
  }
  return null;
}

function extractDroppedFilePaths(e: DragEvent<HTMLElement>): string[] {
  const bridge = window.studioBridge;
  if (!bridge?.getPathForFile) return [];
  return Array.from(e.dataTransfer.files)
    .map((f) => bridge.getPathForFile(f))
    .filter((p): p is string => Boolean(p && p.trim().length > 0));
}

interface ProjectRowProps {
  project: VideoProject;
  rowIndex: number;
  isSelected: boolean;
  selectedSegmentId: string | null;
  selectedCueId: string | null;
  queuedSegmentIds?: ReadonlySet<string>;
  inFlightSegmentIds?: ReadonlySet<string>;
  isBusy: boolean;
  settings: StudioSettings;
  flowModels: ReadonlyArray<PlatformModelSpec>;
  templates: ReadonlyArray<PromptTemplate>;
  browsers: ReadonlyArray<BrowserWorkerState>;
  waveform?: WaveformPeaksPayload;
  isPlaybackOwner: boolean;
  isPlaying: boolean;
  playheadMs: number;
  loopCue: boolean;
  playbackRate: 0.75 | 1.0 | 1.25;
  canUndo: boolean;
  canRedo: boolean;
  getAssetThumbUrl: (projectId: string, assetId: string) => string;
  getFinalVideoUrl: (projectId: string, cacheBuster?: number | string) => string;
  registerVideoElement: (projectId: string, el: HTMLVideoElement | null) => void;
  onSelect: () => void;
  onSelectSegment: (segmentId: string) => void;
  onSelectCue: (cueId: string) => void;
  onPatch: (patch: VideoProjectPatch) => Promise<unknown>;
  onDelete: () => Promise<void>;
  onPickLocalImages: () => Promise<void>;
  onDropLocalImages: (paths: string[]) => Promise<void>;
  onOpenGoogleImagePopover: () => void;
  onRemoveAsset: (assetId: string) => Promise<void>;
  onRunSingle: () => Promise<void>;
  onRetryFailed: () => Promise<void>;
  onClaimClips?: () => Promise<void>;
  onRerunSegment: (segmentId: string) => Promise<void>;
  onApproveSegment?: (segmentId: string) => Promise<void>;
  onConcat: (options?: ConcatProjectRequest) => Promise<void>;
  onPreviewFinalVideo: () => void;
  onAlignSubtitles: (presetId?: string) => Promise<void>;
  onUpdateCues: (
    cues: SubtitleCue[],
    options?: { recordUndo?: boolean; prevSnapshot?: SubtitleCue[] },
  ) => void;
  onUndoCues: () => void;
  onRedoCues: () => void;
  onToggleSubtitleLock: () => void;
  onExportSrt: () => Promise<unknown>;
  onHandoffToSubtitle: () => Promise<void>;
  onOpenPresetsSettings: () => void;
  onTogglePlay: () => void;
  onSeekMs: (ms: number) => void;
  onToggleLoopCue: () => void;
  onChangePlaybackRate: (rate: 0.75 | 1.0 | 1.25) => void;
  onRevealInFolder: (targetPath: string) => Promise<void>;
  onFocusBrowserTab?: (clientId: string, tabId: number) => Promise<void>;
}

function ProjectRow({
  project,
  rowIndex,
  isSelected,
  selectedSegmentId,
  selectedCueId,
  queuedSegmentIds,
  inFlightSegmentIds,
  isBusy,
  settings,
  flowModels,
  templates,
  browsers,
  waveform,
  isPlaybackOwner,
  isPlaying,
  playheadMs,
  loopCue,
  playbackRate,
  canUndo,
  canRedo,
  getAssetThumbUrl,
  getFinalVideoUrl,
  registerVideoElement,
  onSelect,
  onSelectSegment,
  onSelectCue,
  onPatch,
  onDelete,
  onPickLocalImages,
  onDropLocalImages,
  onOpenGoogleImagePopover,
  onRemoveAsset,
  onRunSingle,
  onRetryFailed,
  onClaimClips,
  onRerunSegment,
  onApproveSegment,
  onConcat,
  onPreviewFinalVideo,
  onAlignSubtitles,
  onUpdateCues,
  onUndoCues,
  onRedoCues,
  onToggleSubtitleLock,
  onExportSrt,
  onHandoffToSubtitle,
  onOpenPresetsSettings,
  onTogglePlay,
  onSeekMs,
  onToggleLoopCue,
  onChangePlaybackRate,
  onRevealInFolder,
  onFocusBrowserTab,
}: ProjectRowProps) {
  const [nameDraft, setNameDraft] = useState(project.name);
  const [scriptDraft, setScriptDraft] = useState(project.rawScript);
  const [dragOverAssets, setDragOverAssets] = useState(false);
  const [activeAssetIdx, setActiveAssetIdx] = useState(0);
  const [rerunningSegId, setRerunningSegId] = useState<string | null>(null);
  const [approvingSegId, setApprovingSegId] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [liveRowHeight, setLiveRowHeight] = useState<number | null>(null);
  const scriptTimerRef = useRef<number | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);

  const persistedHeight = Math.max(
    MIN_ROW_HEIGHT_PX,
    Math.min(MAX_ROW_HEIGHT_PX, project.rowHeightPx ?? DEFAULT_ROW_HEIGHT_PX),
  );
  const rowHeight = liveRowHeight ?? persistedHeight;
  const isCompactRow = rowHeight < 172;
  const ctrlH = isCompactRow ? 'h-[22px]' : 'h-[22px]';
  const selectCls = 'h-[22px] min-h-0 py-0 leading-none';

  useEffect(() => {
    setNameDraft(project.name);
  }, [project.name]);

  useEffect(() => {
    setScriptDraft(project.rawScript);
  }, [project.rawScript]);

  useEffect(() => {
    if (activeAssetIdx >= project.assets.length) {
      setActiveAssetIdx(Math.max(0, project.assets.length - 1));
    }
  }, [activeAssetIdx, project.assets.length]);

  useEffect(() => {
    return () => {
      if (scriptTimerRef.current !== null) {
        window.clearTimeout(scriptTimerRef.current);
      }
      registerVideoElement(project.id, null);
    };
  }, [project.id, registerVideoElement]);

  const setVideoRef = useCallback(
    (el: HTMLVideoElement | null) => {
      videoElRef.current = el;
      registerVideoElement(project.id, el);
    },
    [project.id, registerVideoElement],
  );

  const activePreset = useMemo(
    () => resolveSubtitlePreset(settings, project.subtitlePresetId),
    [settings, project.subtitlePresetId],
  );

  const presetList =
    settings.subtitlePresets && settings.subtitlePresets.length > 0
      ? settings.subtitlePresets
      : [activePreset];

  const statusMeta = getProjectStatusMeta(project.status);
  const isVids = project.platform === 'vids';

  const segmentStats = useMemo(() => {
    let ready = 0;
    let failed = 0;
    let needsCheck = 0;
    let active = 0;
    for (const seg of project.segments) {
      if (seg.status === 'ready') ready += 1;
      else if (seg.status === 'failed') failed += 1;
      else if (seg.status === 'needs_check') needsCheck += 1;
      else if (seg.status !== 'pending') active += 1;
    }
    return {
      total: project.segments.length,
      ready,
      failed,
      needsCheck,
      active,
    };
  }, [project.segments]);

  const qaCount = useMemo(
    () =>
      project.subtitleCues.filter((c) => c.qa && c.qa.severity !== 'ok').length,
    [project.subtitleCues],
  );

  const activeOverlayCue = useMemo(() => {
    if (!isPlaybackOwner && playheadMs <= 0) return null;
    return (
      project.subtitleCues.find(
        (c) => playheadMs >= c.startMs && playheadMs <= c.endMs,
      ) ?? null
    );
  }, [isPlaybackOwner, playheadMs, project.subtitleCues]);

  const commitName = () => {
    const trimmed = nameDraft.trim();
    if (!trimmed) {
      setNameDraft(project.name);
      return;
    }
    if (trimmed !== project.name) {
      void onPatch({ name: trimmed });
    }
  };

  const handleScriptChange = (val: string) => {
    setScriptDraft(val);
    if (scriptTimerRef.current !== null) {
      window.clearTimeout(scriptTimerRef.current);
    }
    scriptTimerRef.current = window.setTimeout(() => {
      if (val !== project.rawScript) {
        void onPatch({ rawScript: val });
      }
    }, 500);
  };

  const commitScriptImmediately = () => {
    if (scriptTimerRef.current !== null) {
      window.clearTimeout(scriptTimerRef.current);
      scriptTimerRef.current = null;
    }
    if (scriptDraft !== project.rawScript) {
      void onPatch({ rawScript: scriptDraft });
    }
  };

  const handleSyllableStep = (delta: number) => {
    const next = Math.max(
      6,
      Math.min(80, project.maxSyllablesPerSegment + delta),
    );
    if (next !== project.maxSyllablesPerSegment) {
      void onPatch({ maxSyllablesPerSegment: next });
    }
  };

  const handlePlatformSwitch = (nextPlatform: PlatformId) => {
    if (nextPlatform === project.platform) return;
    if (nextPlatform === 'vids') {
      void onPatch({
        platform: 'vids',
        modelId: 'vids_default',
        resolution: '720p',
        useEndFrames: false,
      });
    } else {
      void onPatch({
        platform: 'flow',
        modelId: flowModels.some((m) => m.id === project.modelId)
          ? project.modelId
          : (settings.flowPrimaryModelId as ModelId),
      });
    }
  };

  const handleAssetsDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!dragOverAssets) setDragOverAssets(true);
  };

  const handleAssetsDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOverAssets(false);
  };

  const handleAssetsDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOverAssets(false);
    const paths = extractDroppedFilePaths(e);
    if (paths.length > 0) {
      void onDropLocalImages(paths);
    }
  };

  const handleRowResizerMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const startY = e.clientY;
    const startH = rowHeight;
    let latestH = startH;

    const onMove = (ev: globalThis.MouseEvent) => {
      latestH = Math.round(
        Math.max(
          MIN_ROW_HEIGHT_PX,
          Math.min(MAX_ROW_HEIGHT_PX, startH + (ev.clientY - startY)),
        ),
      );
      setLiveRowHeight(latestH);
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      setLiveRowHeight(null);
      if (latestH !== persistedHeight) {
        void onPatch({ rowHeightPx: latestH });
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleRowResizerDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setLiveRowHeight(null);
    if (persistedHeight !== DEFAULT_ROW_HEIGHT_PX) {
      void onPatch({ rowHeightPx: DEFAULT_ROW_HEIGHT_PX });
    }
  };

  const primaryAsset = project.assets[activeAssetIdx] ?? project.assets[0] ?? null;
  const primaryThumbUrl = primaryAsset
    ? getAssetThumbUrl(project.id, primaryAsset.id)
    : '';
  const finalVideoCacheKey = project.finalVideoPath
    ? `${project.finalVideoPath}:${project.finalVideoDurationMs ?? 0}`
    : '';
  const finalVideoUrl = project.finalVideoPath
    ? getFinalVideoUrl(project.id, finalVideoCacheKey)
    : '';

  return (
    <div
      data-testid={`project-row-${rowIndex}`}
      onClick={onSelect}
      style={{ height: `${rowHeight}px` }}
      className={`relative flex w-full overflow-hidden border-b border-slate-200 transition-colors ${
        isSelected ? 'bg-[#EFF6FF]/55' : 'bg-white hover:bg-slate-50/50'
      }`}
    >
      {/* Col 1 (w-[164px]): 无裁切等比例原图缩略图 */}
      <div
        onDragOver={handleAssetsDragOver}
        onDragLeave={handleAssetsDragLeave}
        onDrop={handleAssetsDrop}
        className={`flex h-full w-[164px] shrink-0 flex-col overflow-hidden border-r border-slate-200 ${
          isSelected
            ? 'border-l-[3px] border-l-blue-600'
            : 'border-l-[3px] border-l-transparent'
        } ${dragOverAssets ? 'bg-blue-50/80 ring-1 ring-inset ring-blue-500' : ''}`}
      >
        {/* Top mini bar: checkbox + #N + editable name + delete */}
        <div
          onClick={(e) => e.stopPropagation()}
          className="flex h-7 shrink-0 items-center gap-1 border-b border-slate-200 bg-slate-50/80 px-1.5"
        >
          <input
            type="checkbox"
            checked={project.selected}
            onChange={(e) => void onPatch({ selected: e.target.checked })}
            aria-label={`勾选项目 ${project.name}`}
            className="h-3.5 w-3.5 shrink-0 accent-blue-600"
          />
          <span className="font-mono-tabular shrink-0 text-[10.5px] font-semibold text-blue-700">
            #{project.orderIndex + 1}
          </span>
          <input
            type="text"
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={commitName}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
            aria-label="项目名称"
            className="min-w-0 flex-1 truncate rounded border border-transparent bg-transparent px-1 py-0.5 text-[11px] font-semibold text-slate-900 hover:border-slate-300 focus:border-blue-600 focus:bg-white focus:outline-none"
          />
          <button
            type="button"
            data-testid={`row-delete-${project.id}`}
            onClick={() => void onDelete()}
            title="删除项目"
            aria-label={`删除项目 ${project.name}`}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-slate-400 hover:bg-red-50 hover:text-red-600"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        </div>

        {/* Full-height uncropped object-contain thumbnail matte */}
        <div
          onClick={(e) => e.stopPropagation()}
          className="group relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[#14181F] p-1"
        >
          {primaryAsset && primaryThumbUrl ? (
            <img
              src={primaryThumbUrl}
              alt={primaryAsset.fileName}
              loading="lazy"
              className="h-full w-full object-contain"
            />
          ) : (
            <div className="flex flex-col items-center justify-center gap-1 px-2 text-center text-[10.5px] text-slate-400">
              <ImagePlus className="h-4 w-4 text-slate-500" />
              <span>拖入图片或点击添加</span>
            </div>
          )}

          {/* Top-left Status Badge */}
          <span
            className={`pointer-events-none absolute top-1 left-1 rounded border px-1 py-0.2 text-[9.5px] font-medium shadow-xs ${statusMeta.badgeClass}`}
          >
            {statusMeta.label}
          </span>

          {/* Top-right Multi-image count pill / delete current asset on hover */}
          {project.assets.length > 0 && (
            <div className="absolute top-1 right-1 flex items-center gap-1">
              {project.assets.length > 1 && (
                <button
                  type="button"
                  onClick={() =>
                    setActiveAssetIdx((idx) => (idx + 1) % project.assets.length)
                  }
                  title="点击切换预览参考图"
                  className="font-mono-tabular rounded bg-black/75 px-1.5 py-0.5 text-[9.5px] font-semibold text-white hover:bg-blue-600"
                >
                  {activeAssetIdx + 1}/{project.assets.length}
                </button>
              )}
              {primaryAsset && (
                <button
                  type="button"
                  onClick={() => void onRemoveAsset(primaryAsset.id)}
                  aria-label={`移除图片 ${primaryAsset.fileName}`}
                  title="移除当前参考图"
                  className="hidden h-4 w-4 items-center justify-center rounded bg-black/80 text-white hover:bg-red-600 group-hover:flex"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              )}
            </div>
          )}

          {/* Mini multi-image strip at bottom when >1 asset */}
          {project.assets.length > 1 && (
            <div className="absolute right-1 bottom-7 left-1 flex justify-center gap-1 overflow-x-auto">
              {project.assets.slice(0, 6).map((a, idx) => (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => setActiveAssetIdx(idx)}
                  className={`h-4 w-4 shrink-0 overflow-hidden rounded border ${
                    idx === activeAssetIdx
                      ? 'border-blue-400 ring-1 ring-blue-400'
                      : 'border-white/40 opacity-80 hover:opacity-100'
                  }`}
                >
                  <img
                    src={getAssetThumbUrl(project.id, a.id)}
                    alt={a.fileName}
                    className="h-full w-full object-cover"
                  />
                </button>
              ))}
            </div>
          )}

          {/* Hover action buttons (+本地 / +谷歌) */}
          <div className="absolute right-1 bottom-1 left-1 flex items-center justify-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
            <button
              type="button"
              onClick={() => void onPickLocalImages()}
              className="inline-flex h-5 items-center gap-0.5 whitespace-nowrap rounded bg-white/92 px-1.5 text-[10px] font-medium text-slate-800 shadow hover:bg-white"
            >
              <ImagePlus className="h-2.5 w-2.5 text-blue-600" />
              <span>+本地</span>
            </button>
            <button
              type="button"
              onClick={onOpenGoogleImagePopover}
              className="inline-flex h-5 items-center gap-0.5 whitespace-nowrap rounded bg-white/92 px-1.5 text-[10px] font-medium text-slate-800 shadow hover:bg-white"
            >
              <Link2 className="h-2.5 w-2.5 text-blue-600" />
              <span>+谷歌</span>
            </button>
          </div>
        </div>
      </div>

      {/* Col 2 (w-[250px]): 上下顶栏文案单元格 */}
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-[250px] shrink-0 flex-col overflow-hidden border-r border-slate-200 bg-white"
      >
        <textarea
          value={scriptDraft}
          onChange={(e) => handleScriptChange(e.target.value)}
          onBlur={commitScriptImmediately}
          placeholder="输入或粘贴多语种长文案（支持 /// 强制分段）..."
          className={`font-myanmar min-h-0 flex-1 w-full resize-none border-0 bg-transparent text-xs leading-relaxed text-slate-900 placeholder:text-slate-400 focus:bg-blue-50/15 focus:outline-none ${
            isCompactRow ? 'px-2 py-1.5' : 'px-2.5 py-2'
          }`}
        />
        <div className="font-mono-tabular flex h-5 shrink-0 items-center justify-end border-t border-slate-100 bg-slate-50/75 px-2 text-[10.5px] text-slate-600">
          <span>
            {project.segments.length} 段 · ~{formatApproxSec(project.estimatedTotalDurationSec)} ·{' '}
            <strong className="font-semibold text-blue-700">
              {formatCredits(project.estimatedTotalCredits)}分
            </strong>
          </span>
        </div>
      </div>

      {/* Col 3 (w-[254px]): 紧凑设置选项区 */}
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex h-full w-[254px] shrink-0 flex-col justify-between overflow-x-hidden overflow-y-auto border-r border-slate-200 bg-slate-50/40 text-[11px] ${
          isCompactRow ? 'gap-[2px] p-1' : 'gap-[2px] p-1'
        }`}
      >
        {/* Row 1: Platform Toggle + Run/Retry */}
        <div className="flex h-[21px] shrink-0 items-center gap-1">
          <div className="grid h-full min-w-[70px] flex-1 grid-cols-2 rounded border border-slate-200 bg-slate-100 p-[1px]">
            <button
              type="button"
              onClick={() => handlePlatformSwitch('flow')}
              className={`h-full rounded text-[10px] font-medium ${
                project.platform === 'flow'
                  ? 'bg-white text-blue-700 shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Flow
            </button>
            <button
              type="button"
              onClick={() => handlePlatformSwitch('vids')}
              className={`h-full rounded text-[10px] font-medium ${
                project.platform === 'vids'
                  ? 'bg-white text-blue-700 shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Vids
            </button>
          </div>

          <button
            type="button"
            disabled={project.segments.length === 0}
            onClick={() =>
              void (segmentStats.failed > 0 || segmentStats.needsCheck > 0
                ? onRetryFailed()
                : onRunSingle())
            }
            className={`inline-flex h-[21px] shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 text-[10px] font-medium text-white disabled:opacity-45 ${
              segmentStats.failed > 0 || segmentStats.needsCheck > 0
                ? 'bg-amber-600 hover:bg-amber-700'
                : 'bg-blue-600 hover:bg-blue-700'
            }`}
          >
            {segmentStats.failed > 0 || segmentStats.needsCheck > 0 ? (
              <>
                <RotateCcw className="h-2.5 w-2.5" />
                <span>重跑异常</span>
              </>
            ) : (
              <>
                <Play className="h-2.5 w-2.5 fill-current" />
                <span>运行</span>
              </>
            )}
          </button>
          {project.platform === 'flow' &&
            segmentStats.total > 0 &&
            segmentStats.ready < segmentStats.total &&
            onClaimClips && (
              <button
                type="button"
                data-testid={`row-claim-clips-${project.id}`}
                disabled={isBusy}
                onClick={() => void onClaimClips()}
                title="扫描在线 Flow 浏览器并认领已生成的成片"
                className="inline-flex h-[21px] shrink-0 items-center gap-0.5 whitespace-nowrap rounded border border-emerald-200 bg-emerald-50 px-1.5 text-[10px] font-medium text-emerald-700 hover:bg-emerald-100 disabled:opacity-45"
              >
                <Download className="h-2.5 w-2.5" />
                <span>认领成片</span>
              </button>
            )}
        </div>

        {/* Row 2: Model select */}
        {isVids ? (
          <div
            className={`flex ${ctrlH} shrink-0 items-center rounded border border-slate-200 bg-slate-100 px-2 text-[10.5px] font-medium text-slate-600`}
          >
            Google Vids (Veo)
          </div>
        ) : (
          <select
            aria-label="选择生成模型"
            title="项目指定模型：设为 Ultra 无限刷时仅由支持 0 分无限刷的 Ultra 浏览器执行，绝不使用普通账号扣分代跑"
            value={project.modelId}
            onChange={(e) =>
              void onPatch({ modelId: e.target.value as ModelId })
            }
            className={`${selectCls} w-full shrink-0 rounded border border-slate-200 bg-white px-1.5 text-[10.5px] text-slate-800 focus:border-blue-600 focus:outline-none`}
          >
            {!flowModels.some((m) => m.id === project.modelId) && (
              <option key={project.modelId} value={project.modelId} disabled>
                {findModelSpec(project.modelId, flowModels).displayName}
              </option>
            )}
            {flowModels.map((m) => (
              <option key={m.id} value={m.id}>
                {m.displayName}
              </option>
            ))}
          </select>
        )}

        {/* Row 3 (+ Row 4): Aspect + Resolution + Prompt template (combined into 1 crisp row when compact) */}
        {isCompactRow ? (
          <div className="flex shrink-0 items-center gap-1">
            <select
              aria-label="画幅比例"
              value={project.aspectRatio}
              onChange={(e) =>
                void onPatch({ aspectRatio: e.target.value as AspectRatio })
              }
              className={`font-mono-tabular ${selectCls} w-[56px] shrink-0 rounded border border-slate-200 bg-white px-1 text-[10px] text-slate-700`}
            >
              <option value="9:16">9:16</option>
              <option value="16:9">16:9</option>
            </select>
            <select
              aria-label="分辨率"
              value={project.resolution}
              disabled={isVids}
              onChange={(e) =>
                void onPatch({ resolution: e.target.value as VideoResolution })
              }
              className={`font-mono-tabular ${selectCls} w-[58px] shrink-0 rounded border border-slate-200 bg-white px-1 text-[10px] text-slate-700 disabled:bg-slate-100 disabled:text-slate-400`}
            >
              <option value="720p">720p</option>
              {!isVids && <option value="1080p">1080p</option>}
            </select>
            <select
              aria-label="提示词模板"
              value={project.templateId}
              onChange={(e) => void onPatch({ templateId: e.target.value })}
              className={`${selectCls} min-w-0 flex-1 rounded border border-slate-200 bg-white px-1 text-[10px] text-slate-700 focus:border-blue-600 focus:outline-none`}
            >
              {templates.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  {tpl.name}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <>
            <div className="grid shrink-0 grid-cols-2 items-center gap-1">
              <select
                aria-label="画幅比例"
                value={project.aspectRatio}
                onChange={(e) =>
                  void onPatch({ aspectRatio: e.target.value as AspectRatio })
                }
                className={`font-mono-tabular ${selectCls} w-full rounded border border-slate-200 bg-white px-1.5 text-[10.5px] text-slate-700`}
              >
                <option value="9:16">9:16</option>
                <option value="16:9">16:9</option>
              </select>
              <select
                aria-label="分辨率"
                value={project.resolution}
                disabled={isVids}
                onChange={(e) =>
                  void onPatch({ resolution: e.target.value as VideoResolution })
                }
                className={`font-mono-tabular ${selectCls} w-full rounded border border-slate-200 bg-white px-1.5 text-[10.5px] text-slate-700 disabled:bg-slate-100 disabled:text-slate-400`}
              >
                <option value="720p">720p</option>
                {!isVids && <option value="1080p">1080p</option>}
              </select>
            </div>

            <select
              aria-label="提示词模板"
              value={project.templateId}
              onChange={(e) => void onPatch({ templateId: e.target.value })}
              className={`${selectCls} w-full shrink-0 rounded border border-slate-200 bg-white px-1.5 text-[10.5px] text-slate-700 focus:border-blue-600 focus:outline-none`}
            >
              {templates.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  {tpl.name}
                </option>
              ))}
            </select>
          </>
        )}

        {/* Row 5: Subtitle Language Preset select + gear button */}
        <div className="flex shrink-0 items-center gap-1">
          <select
            aria-label="字幕语种预设"
            data-testid={`row-preset-select-${rowIndex}`}
            value={activePreset.id}
            onChange={(e) => {
              const nextPresetId = e.target.value;
              const chosen = presetList.find((p) => p.id === nextPresetId);
              void onPatch({
                subtitlePresetId: nextPresetId,
                ...(chosen ? { languageId: chosen.languageId } : {}),
              });
            }}
            className={`${selectCls} min-w-0 flex-1 rounded border border-blue-200 bg-blue-50/50 px-1.5 text-[10.5px] font-medium text-blue-800 focus:border-blue-600 focus:outline-none`}
          >
            {presetList.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={onOpenPresetsSettings}
            title="打开字幕语种预设配置"
            aria-label="配置字幕语种预设"
            className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded border border-slate-200 bg-white text-slate-500 hover:bg-slate-100 hover:text-blue-600"
          >
            <Settings2 className="h-3 w-3" />
          </button>
        </div>

        {/* Row 6: Split limit stepper + compact checkboxes (adapts to 1 line when row is shrunk below 170px) */}
        {isCompactRow ? (
          <div className="flex h-[18px] shrink-0 items-center justify-between gap-1 text-[10px] text-slate-600">
            <div className="inline-flex shrink-0 items-center gap-0.5">
              <span className="shrink-0 whitespace-nowrap text-slate-500">
                上限
              </span>
              <button
                type="button"
                onClick={() => handleSyllableStep(-2)}
                aria-label="减少分句上限"
                className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
              >
                <Minus className="h-2.5 w-2.5" />
              </button>
              <span className="font-mono-tabular min-w-[16px] shrink-0 text-center text-[10px] font-semibold text-slate-800">
                {project.maxSyllablesPerSegment}
              </span>
              <button
                type="button"
                onClick={() => handleSyllableStep(2)}
                aria-label="增加分句上限"
                className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
              >
                <Plus className="h-2.5 w-2.5" />
              </button>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <label
                className={`inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap ${
                  isVids ? 'cursor-not-allowed opacity-45' : 'cursor-pointer'
                }`}
              >
                <input
                  type="checkbox"
                  disabled={isVids}
                  checked={!isVids && project.useEndFrames}
                  onChange={(e) =>
                    void onPatch({ useEndFrames: e.target.checked })
                  }
                  className="h-2.5 w-2.5 accent-blue-600"
                />
                <span>尾帧</span>
              </label>
              <label className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 whitespace-nowrap">
                <input
                  type="checkbox"
                  checked={project.autoTrimSilence ?? true}
                  onChange={(e) =>
                    void onPatch({ autoTrimSilence: e.target.checked })
                  }
                  className="h-2.5 w-2.5 accent-blue-600"
                />
                <span>去静音</span>
              </label>
              <label className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 whitespace-nowrap">
                <input
                  type="checkbox"
                  checked={project.autoGenerateSubtitles}
                  onChange={(e) =>
                    void onPatch({ autoGenerateSubtitles: e.target.checked })
                  }
                  className="h-2.5 w-2.5 accent-blue-600"
                />
                <span>自动字幕</span>
              </label>
            </div>
          </div>
        ) : (
          <div className="shrink-0 space-y-[3px]">
            <div className="flex h-4 items-center justify-between gap-2">
              <div className="inline-flex shrink-0 items-center gap-1">
                <span className="shrink-0 whitespace-nowrap text-[10px] text-slate-500">
                  上限
                </span>
                <button
                  type="button"
                  onClick={() => handleSyllableStep(-2)}
                  aria-label="减少分句上限"
                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded border border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
                >
                  <Minus className="h-2.5 w-2.5" />
                </button>
                <span className="font-mono-tabular min-w-[20px] shrink-0 text-center text-[10.5px] font-semibold text-slate-800">
                  {project.maxSyllablesPerSegment}
                </span>
                <button
                  type="button"
                  onClick={() => handleSyllableStep(2)}
                  aria-label="增加分句上限"
                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded border border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
                >
                  <Plus className="h-2.5 w-2.5" />
                </button>
              </div>

              <label
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[10px] text-slate-600 ${
                  isVids ? 'cursor-not-allowed opacity-45' : 'cursor-pointer'
                }`}
              >
                <input
                  type="checkbox"
                  disabled={isVids}
                  checked={!isVids && project.useEndFrames}
                  onChange={(e) =>
                    void onPatch({ useEndFrames: e.target.checked })
                  }
                  className="h-3 w-3 accent-blue-600"
                />
                <span>尾帧</span>
              </label>
            </div>

            <div className="flex h-4 items-center gap-3 text-[10px] text-slate-600">
              <label className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap">
                <input
                  type="checkbox"
                  checked={project.autoTrimSilence ?? true}
                  onChange={(e) =>
                    void onPatch({ autoTrimSilence: e.target.checked })
                  }
                  className="h-3 w-3 accent-blue-600"
                />
                <span>去静音</span>
              </label>
              <label className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap">
                <input
                  type="checkbox"
                  checked={project.autoGenerateSubtitles}
                  onChange={(e) =>
                    void onPatch({ autoGenerateSubtitles: e.target.checked })
                  }
                  className="h-3 w-3 accent-blue-600"
                />
                <span>自动字幕</span>
              </label>
            </div>
          </div>
        )}
      </div>

      {/* Col 4 (w-[310px]): 上下顶栏分句列表 */}
      <div className="flex h-full w-[310px] shrink-0 flex-col overflow-hidden border-r border-slate-200 bg-white">
        {project.segments.length === 0 ? (
          <div className="flex h-full items-center justify-center px-4 text-center text-[11px] text-slate-400">
            在左侧输入文案后自动按句切分分镜
          </div>
        ) : (
          <div className="min-h-0 flex-1 divide-y divide-slate-100 overflow-y-auto">
            {project.segments.map((seg) => {
              const segSelected = isSelected && seg.id === selectedSegmentId;
              const isQueued = Boolean(queuedSegmentIds?.has(seg.id));
              const isTransitioning = Boolean(inFlightSegmentIds?.has(seg.id));
              const isRetrying = Boolean(
                seg.retryCount > 0 ||
                  seg.speechQaStatus === 'retrying' ||
                  (seg.failoverNote && seg.failoverNote.trim().length > 0),
              );
              const isActiveOrWaiting =
                isQueued || isTransitioning || isSegmentActiveStatus(seg.status);
              const sm = getSegmentStatusMeta(seg.status, {
                isQueued,
                isTransitioning,
                isRetrying,
              });
              const statusTitle = seg.failoverNote || seg.error || sm.label;
              const qaMeta = getSegmentSpeechQaMeta(seg);
              const headTrim = Math.max(0, seg.trimStartMs ?? 0);
              const tailTrim =
                seg.actualDurationMs && seg.trimEndMs != null
                  ? Math.max(0, seg.actualDurationMs - seg.trimEndMs)
                  : 0;
              const totalTrimMs = headTrim + tailTrim;
              const isTrimmed = totalTrimMs >= 20;

              return (
                <div
                  key={seg.id}
                  data-testid={`row-${rowIndex}-seg-${seg.segmentIndex}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectSegment(seg.id);
                  }}
                  className={`flex cursor-pointer items-start gap-1.5 px-2 py-1.5 transition-colors ${
                    segSelected
                      ? 'bg-blue-50/90 ring-1 ring-inset ring-blue-300'
                      : 'hover:bg-slate-50'
                  }`}
                >
                  <div className="flex shrink-0 flex-col items-center gap-0.5 pt-0.5">
                    <span
                      className={`font-mono-tabular text-[10.5px] font-bold ${
                        segSelected ? 'text-blue-700' : 'text-slate-500'
                      }`}
                    >
                      #{seg.segmentIndex + 1}
                    </span>
                    <span className="font-mono-tabular rounded bg-slate-100 px-1 text-[9.5px] font-medium text-slate-600">
                      {seg.targetDurationSec}s
                    </span>
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="font-myanmar line-clamp-2 text-[11.5px] leading-snug text-slate-900">
                      {seg.segmentText}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      <span
                        title={statusTitle}
                        className={`inline-flex items-center gap-0.5 rounded border px-1 py-0.2 text-[9.5px] font-medium ${sm.badgeClass}`}
                      >
                        <span>{sm.label}</span>
                        {seg.status === 'polling' &&
                          seg.progress > 0 &&
                          seg.progress < 100 && (
                            <span className="font-mono-tabular">
                              {Math.round(seg.progress)}%
                            </span>
                          )}
                      </span>
                      {(() => {
                        const browserBadge = resolveSegmentBrowserBadge(seg, browsers);
                        if (!browserBadge) return null;
                        const canFocus = Boolean(
                          browserBadge.online &&
                            browserBadge.clientId &&
                            browserBadge.focusTabId !== null &&
                            onFocusBrowserTab,
                        );
                        if (canFocus) {
                          return (
                            <button
                              type="button"
                              data-testid={`seg-browser-badge-${seg.segmentIndex + 1}`}
                              title={browserBadge.title}
                              onClick={(e) => {
                                e.stopPropagation();
                                void onFocusBrowserTab!(
                                  browserBadge.clientId!,
                                  browserBadge.focusTabId!,
                                );
                              }}
                              className={`inline-flex max-w-[130px] cursor-pointer items-center gap-0.5 rounded border px-1 py-0.2 text-[9.5px] font-medium transition-colors ${browserBadge.badgeClass}`}
                            >
                              <Globe className="h-2.5 w-2.5 shrink-0" />
                              <span className="truncate">{browserBadge.label}</span>
                            </button>
                          );
                        }
                        return (
                          <span
                            data-testid={`seg-browser-badge-${seg.segmentIndex + 1}`}
                            title={browserBadge.title}
                            className={`inline-flex max-w-[130px] items-center gap-0.5 rounded border px-1 py-0.2 text-[9.5px] font-medium ${browserBadge.badgeClass}`}
                          >
                            <Globe className="h-2.5 w-2.5 shrink-0 opacity-75" />
                            <span className="truncate">{browserBadge.label}</span>
                          </span>
                        );
                      })()}
                      {qaMeta && (
                        <span
                          title={qaMeta.title}
                          className={`inline-flex items-center rounded border px-1 py-0.2 text-[9.5px] font-medium ${qaMeta.badgeClass}`}
                        >
                          {qaMeta.label}
                        </span>
                      )}
                      {(seg.qaRetryCount ?? 0) > 0 && seg.speechQaStatus !== 'retrying' && (
                        <span className="font-mono-tabular inline-flex items-center rounded border border-amber-200 bg-amber-50 px-1 py-0.2 text-[9.5px] font-medium text-amber-800">
                          语音质检重跑 x{seg.qaRetryCount}
                        </span>
                      )}
                      {isTrimmed && (
                        <span
                          title={`首部裁剪 ${Math.round(headTrim)}ms · 尾部裁剪 ${Math.round(tailTrim)}ms`}
                          className="font-mono-tabular inline-flex items-center gap-0.5 rounded bg-emerald-50 px-1 py-0.2 text-[9.5px] font-medium text-emerald-700"
                        >
                          <Scissors className="h-2.5 w-2.5" />
                          <span>去静音 -{(totalTrimMs / 1000).toFixed(2)}s</span>
                        </span>
                      )}
                    </div>
                    {(isQueued || isTransitioning || isSegmentActiveStatus(seg.status)) &&
                    seg.failoverNote ? (
                      <div
                        title={seg.failoverNote}
                        className="mt-0.5 truncate text-[10px] text-amber-700"
                      >
                        {seg.failoverNote}
                      </div>
                    ) : (seg.status === 'failed' || seg.status === 'needs_check') && seg.error ? (
                      <div
                        title={seg.error}
                        className="mt-0.5 truncate text-[10px] text-red-600"
                      >
                        {seg.error}
                      </div>
                    ) : null}
                  </div>

                  <div
                    onClick={(e) => e.stopPropagation()}
                    className="flex shrink-0 flex-col items-end gap-1 pt-0.5"
                  >
                    <button
                      type="button"
                      disabled={isBusy || isActiveOrWaiting || rerunningSegId === seg.id}
                      onClick={() => {
                        setRerunningSegId(seg.id);
                        void onRerunSegment(seg.id).finally(() =>
                          setRerunningSegId(null),
                        );
                      }}
                      title={
                        isActiveOrWaiting
                          ? '该分句已在队列或执行中，无需重复点击重跑'
                          : '重跑此分句'
                      }
                      className="inline-flex h-5 items-center gap-0.5 whitespace-nowrap rounded border border-slate-200 bg-white px-1.5 text-[10px] font-medium text-slate-600 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700 disabled:cursor-not-allowed disabled:opacity-55"
                    >
                      {rerunningSegId === seg.id ? (
                        <Loader2 className="h-2.5 w-2.5 animate-spin" />
                      ) : isQueued || isTransitioning ? (
                        <Loader2 className="h-2.5 w-2.5 animate-spin text-amber-600" />
                      ) : isSegmentActiveStatus(seg.status) ? (
                        <Loader2 className="h-2.5 w-2.5 animate-spin text-blue-600" />
                      ) : (
                        <RotateCcw className="h-2.5 w-2.5" />
                      )}
                      <span>
                        {isQueued || isTransitioning
                          ? '等待中'
                          : isSegmentActiveStatus(seg.status)
                            ? '运行中'
                            : '重跑'}
                      </span>
                    </button>
                    {seg.status === 'needs_check' &&
                      Boolean(seg.videoPath) &&
                      !isActiveOrWaiting &&
                      onApproveSegment && (
                        <button
                          type="button"
                          data-testid={`approve-segment-btn-${seg.id}`}
                          disabled={isBusy || approvingSegId === seg.id}
                          onClick={() => {
                            setApprovingSegId(seg.id);
                            void onApproveSegment(seg.id).finally(() =>
                              setApprovingSegId(null),
                            );
                          }}
                          title="已核查试听无误，采纳此保留片段为就绪"
                          className="inline-flex h-5 items-center gap-0.5 whitespace-nowrap rounded border border-emerald-300 bg-emerald-50 px-1.5 text-[10px] font-medium text-emerald-700 hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-55"
                        >
                          {approvingSegId === seg.id ? (
                            <Loader2 className="h-2.5 w-2.5 animate-spin" />
                          ) : (
                            <CheckCircle2 className="h-2.5 w-2.5" />
                          )}
                          <span>采纳</span>
                        </button>
                      )}
                    {seg.videoPath && (
                      <button
                        type="button"
                        onClick={() => onSelectSegment(seg.id)}
                        title="在右侧停靠栏预览与裁剪"
                        className="inline-flex h-5 items-center gap-0.5 whitespace-nowrap rounded border border-blue-200 bg-blue-50 px-1.5 text-[10px] font-medium text-blue-700 hover:bg-blue-100"
                      >
                        <Play className="h-2.5 w-2.5 fill-current" />
                        <span>预览</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Col 5 (w-[186px]): 最终拼接成片预览小窗（兼字幕联动预览，Single Master Clock） */}
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-[186px] shrink-0 flex-col overflow-hidden border-r border-slate-200 bg-[#0F172A] text-white"
      >
        {project.finalVideoPath && finalVideoUrl ? (
          <>
            <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black">
              <video
                ref={setVideoRef}
                data-testid={`project-final-video-${rowIndex}`}
                src={finalVideoUrl}
                muted={muted}
                playsInline
                preload="metadata"
                onClick={onTogglePlay}
                className="h-full w-full cursor-pointer object-contain"
              />
              {activeOverlayCue && (
                <div className="font-myanmar pointer-events-none absolute right-1.5 bottom-1.5 left-1.5 line-clamp-2 rounded bg-black/75 px-1.5 py-0.5 text-center text-[10.5px] leading-snug text-white shadow">
                  {activeOverlayCue.text}
                </div>
              )}
            </div>

            <div className="flex h-7 shrink-0 items-center justify-between gap-1 border-t border-slate-800 bg-[#0B1120] px-1.5 text-[10px] text-slate-300">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={onTogglePlay}
                  title="播放/暂停成片"
                  className="flex h-5 w-5 items-center justify-center rounded bg-slate-800 text-white hover:bg-blue-600"
                >
                  {isPlaybackOwner && isPlaying ? (
                    <Pause className="h-2.5 w-2.5" />
                  ) : (
                    <Play className="h-2.5 w-2.5 fill-current" />
                  )}
                </button>
                <span className="font-mono-tabular text-[10px] text-slate-300">
                  {formatDurationMs(project.finalVideoDurationMs)}
                </span>
              </div>

              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => setMuted((m) => !m)}
                  title={muted ? '取消静音' : '静音'}
                  className="flex h-5 w-5 items-center justify-center rounded hover:bg-slate-800"
                >
                  {muted ? (
                    <VolumeX className="h-2.5 w-2.5 text-slate-400" />
                  ) : (
                    <Volume2 className="h-2.5 w-2.5 text-slate-300" />
                  )}
                </button>
                <button
                  type="button"
                  data-testid={`row-reconcat-${project.id}`}
                  disabled={segmentStats.ready === 0 || isBusy}
                  onClick={() =>
                    void onConcat({
                      allowPartial: segmentStats.ready < segmentStats.total,
                    })
                  }
                  title="重新拼接"
                  className="h-5 rounded bg-slate-800 px-1 text-[9.5px] text-slate-200 hover:bg-slate-700 disabled:opacity-45"
                >
                  重拼
                </button>
                <button
                  type="button"
                  data-testid={`row-preview-final-${project.id}`}
                  onClick={onPreviewFinalVideo}
                  title="弹窗放大预览"
                  className="flex h-5 w-5 items-center justify-center rounded hover:bg-slate-800"
                >
                  <Maximize2 className="h-2.5 w-2.5" />
                </button>
                <button
                  type="button"
                  onClick={() => void onRevealInFolder(project.finalVideoPath!)}
                  title="打开所在目录"
                  className="flex h-5 w-5 items-center justify-center rounded hover:bg-slate-800"
                >
                  <FolderOpen className="h-2.5 w-2.5" />
                </button>
              </div>
            </div>
          </>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-1.5 p-2 text-center">
            <div className="font-mono-tabular text-[11px] font-semibold text-slate-300">
              {segmentStats.ready}/{segmentStats.total} 就绪
            </div>
            <div className="text-[10px] text-slate-400">
              {segmentStats.active > 0
                ? `${segmentStats.active} 段生成中...`
                : '就绪片段可手动或自动拼接成片'}
            </div>
            <button
              type="button"
              data-testid={`row-concat-${project.id}`}
              disabled={segmentStats.ready === 0 || isBusy}
              onClick={() =>
                void onConcat({
                  allowPartial: segmentStats.ready < segmentStats.total,
                })
              }
              className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded bg-blue-600 px-2.5 text-[10.5px] font-medium text-white hover:bg-blue-700 disabled:bg-slate-800 disabled:text-slate-500"
            >
              <Layers className="h-3 w-3" />
              <span>拼接成片</span>
            </button>
          </div>
        )}
      </div>

      {/* Col 6 (min-w-[560px] flex-1): 字幕时间线与快捷操作 */}
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-full min-w-[560px] flex-1 flex-col overflow-hidden bg-[#14181F]"
      >
        {/* Top h-7 compact action bar */}
        <div className="flex h-7 shrink-0 items-center justify-between gap-1 border-b border-[#232936] bg-[#1A1F29] px-2 text-[10.5px] text-slate-300">
          <div className="flex min-w-0 items-center gap-1">
            <span
              title={activePreset.name}
              className="min-w-[84px] max-w-[190px] shrink truncate rounded border border-blue-500/40 bg-blue-500/15 px-1.5 py-0.2 text-[10px] font-medium text-blue-300"
            >
              {activePreset.name}
            </span>
            <button
              type="button"
              data-testid={`row-realign-subtitles-${rowIndex}`}
              disabled={!project.finalVideoPath || isBusy}
              onClick={() => void onAlignSubtitles(activePreset.id)}
              title="按当前所选字幕语种预设重新清洗分句并对齐字幕"
              className="inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded bg-blue-600 px-1.5 text-[10px] font-medium text-white hover:bg-blue-500 disabled:bg-slate-700 disabled:text-slate-400"
            >
              <RefreshCw className="h-2.5 w-2.5 shrink-0" />
              <span>按预设重洗对齐</span>
            </button>

            <button
              type="button"
              disabled={!canUndo}
              onClick={onUndoCues}
              title="撤销字幕调整"
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-[#232936] text-slate-300 hover:bg-slate-700 disabled:opacity-35"
            >
              <Undo2 className="h-2.5 w-2.5" />
            </button>
            <button
              type="button"
              disabled={!canRedo}
              onClick={onRedoCues}
              title="重做字幕调整"
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-[#232936] text-slate-300 hover:bg-slate-700 disabled:opacity-35"
            >
              <Redo2 className="h-2.5 w-2.5" />
            </button>
            <button
              type="button"
              onClick={onToggleSubtitleLock}
              title={
                project.subtitleLocked
                  ? '已锁定：自动重跑/拼接不会覆盖精修字幕'
                  : '点击锁定防覆盖'
              }
              className={`inline-flex h-5 shrink-0 items-center gap-0.5 whitespace-nowrap rounded px-1.5 text-[10px] ${
                project.subtitleLocked
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : 'bg-[#232936] text-slate-400 hover:text-slate-200'
              }`}
            >
              {project.subtitleLocked ? (
                <Lock className="h-2.5 w-2.5 shrink-0" />
              ) : (
                <LockOpen className="h-2.5 w-2.5 shrink-0" />
              )}
              <span>{project.subtitleLocked ? '已锁' : '未锁'}</span>
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {project.subtitleCues.length > 0 && (
              <span
                className={`inline-flex h-5 shrink-0 items-center gap-0.5 whitespace-nowrap rounded px-1.5 font-mono-tabular text-[10px] font-medium ${
                  qaCount > 0
                    ? 'bg-amber-500/20 text-amber-300'
                    : 'bg-emerald-500/15 text-emerald-300'
                }`}
              >
                {qaCount > 0 ? (
                  <>
                    <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
                    <span>{qaCount} 疑点</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="h-2.5 w-2.5 shrink-0" />
                    <span>{project.subtitleCues.length} 句</span>
                  </>
                )}
              </span>
            )}
            <button
              type="button"
              disabled={project.subtitleCues.length === 0}
              onClick={() => void onExportSrt()}
              className="inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded border border-slate-600 bg-[#232936] px-1.5 text-[10px] font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
            >
              <Download className="h-2.5 w-2.5 shrink-0" />
              <span>导出SRT</span>
            </button>
            <button
              type="button"
              disabled={!project.finalVideoPath}
              onClick={() => void onHandoffToSubtitle()}
              title="送入批量对字幕工作台"
              className="inline-flex h-5 shrink-0 items-center gap-0.5 whitespace-nowrap rounded border border-blue-500/40 bg-blue-500/15 px-1.5 text-[10px] font-medium text-blue-300 hover:bg-blue-500/25 disabled:opacity-40"
            >
              <span>精校</span>
              <ArrowRight className="h-2.5 w-2.5 shrink-0" />
            </button>
            {(project.finalSrtPath || project.finalVideoPath) && (
              <button
                type="button"
                onClick={() =>
                  void onRevealInFolder(
                    project.finalSrtPath || project.finalVideoPath!,
                  )
                }
                title="打开文件所在目录"
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-[#232936] text-slate-300 hover:bg-slate-700"
              >
                <FolderOpen className="h-2.5 w-2.5" />
              </button>
            )}
          </div>
        </div>

        {/* Inline WaveformLane */}
        <div className="min-h-0 flex-1 overflow-hidden">
          <WaveformLane
            itemId={project.id}
            itemIndex={rowIndex}
            cues={project.subtitleCues}
            durationMs={project.finalVideoDurationMs}
            hasMedia={Boolean(project.finalVideoPath)}
            isProcessing={project.status === 'aligning_subtitles'}
            processingProgress={project.status === 'aligning_subtitles' ? 60 : 0}
            processingStageLabel="按预设清洗与声学对齐中..."
            locked={project.subtitleLocked}
            emptyPlaceholderText="拼接成片后自动生成字幕波形与时间线"
            isActive={isPlaybackOwner || isSelected}
            isPlaying={isPlaybackOwner && isPlaying}
            playheadMs={isPlaybackOwner ? playheadMs : 0}
            selectedCueId={isSelected ? selectedCueId : null}
            loopCue={loopCue}
            playbackRate={playbackRate}
            minGapMs={activePreset.alignment.minGapMs}
            waveform={waveform}
            onTogglePlay={() => onTogglePlay()}
            onToggleLoopCue={onToggleLoopCue}
            onChangePlaybackRate={onChangePlaybackRate}
            onSelectCue={(_id, cueId) => onSelectCue(cueId)}
            onSeekMs={(_id, ms) => onSeekMs(ms)}
            onUpdateCues={(_id, cues, opts) => onUpdateCues(cues, opts)}
          />
        </div>
      </div>

      {/* Bottom Draggable Row Height Resizer (140..600px, double-click resets to 180px) */}
      <div
        data-testid={`project-row-resizer-${rowIndex}`}
        onMouseDown={handleRowResizerMouseDown}
        onDoubleClick={handleRowResizerDoubleClick}
        title="上下拖拽调整本行高度（双击恢复 180px）"
        className="absolute right-0 bottom-0 left-0 z-20 h-[5px] cursor-ns-resize bg-transparent transition-colors hover:bg-blue-500/35"
      />
    </div>
  );
}

export function ProjectPipelineTable({
  projects,
  selectedProjectId,
  selectedSegmentId,
  selectedCueId,
  queuedSegmentIds,
  inFlightSegmentIds,
  busyProjectIds,
  settings,
  modelSpecs,
  templates,
  browsers = [],
  projectWaveforms,
  activePlaybackProjectId,
  isPlaying,
  playheadMsByProject,
  loopCue,
  playbackRate,
  canUndoCues,
  canRedoCues,
  getAssetThumbUrl,
  getFinalVideoUrl,
  registerVideoElement,
  onSelectProject,
  onSelectSegment,
  onSelectCue,
  onPatchProject,
  onDeleteProject,
  onDeleteSelectedProjects,
  pipelineRunning = false,
  onPickLocalImages,
  onDropLocalImages,
  onOpenGoogleImagePopover,
  onRemoveAsset,
  onRunSingleProject,
  onRetryFailedSegments,
  onClaimProjectClips,
  onRerunSegment,
  onApproveSegment,
  onConcatProject,
  onPreviewFinalVideo,
  onAlignProjectSubtitles,
  onUpdateProjectCues,
  onUndoProjectCues,
  onRedoProjectCues,
  onToggleProjectSubtitleLock,
  onExportProjectSrt,
  onHandoffToSubtitle,
  onOpenPresetsSettings,
  onTogglePlay,
  onSeekMs,
  onToggleLoopCue,
  onChangePlaybackRate,
  onRevealInFolder,
  onFocusBrowserTab,
}: ProjectPipelineTableProps) {
  const flowModels = useMemo(
    () => modelSpecs.filter((m) => m.platform === 'flow'),
    [modelSpecs],
  );

  const selectedCount = useMemo(
    () => projects.filter((p) => p.selected).length,
    [projects],
  );
  const allSelected =
    projects.length > 0 && selectedCount === projects.length;

  const handleToggleAll = (checked: boolean) => {
    for (const p of projects) {
      if (p.selected !== checked) {
        void onPatchProject(p.id, { selected: checked });
      }
    }
  };

  return (
    <div
      data-testid="project-pipeline-table-wrap"
      className="min-h-0 flex-1 overflow-auto bg-white"
    >
      <div className="min-w-[1750px]">
        {/* Sticky 6-Column Header */}
        <div className="sticky top-0 z-30 flex h-8 items-center border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
          <div className="flex h-full w-[164px] shrink-0 items-center justify-between gap-1 border-r border-slate-200 px-2">
            <label className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 whitespace-nowrap">
              <input
                type="checkbox"
                aria-label="全选项目"
                checked={allSelected}
                onChange={(e) => handleToggleAll(e.target.checked)}
                className="h-3.5 w-3.5 shrink-0 accent-blue-600"
              />
              <span className="truncate">素材原图与项目</span>
            </label>
            {selectedCount > 0 && onDeleteSelectedProjects && (
              <button
                type="button"
                data-testid="pipeline-table-delete-selected"
                disabled={pipelineRunning}
                onClick={() => onDeleteSelectedProjects()}
                title={
                  pipelineRunning
                    ? '任务运行中，请先停止后再批量删除'
                    : `批量删除已勾选的 ${selectedCount} 个项目`
                }
                className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded bg-red-50 px-1.5 text-[10px] font-semibold text-red-600 transition-colors hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
              >
                <Trash2 className="h-2.5 w-2.5 shrink-0" />
                <span className="font-mono-tabular">删 {selectedCount}</span>
              </button>
            )}
          </div>
          <div className="flex h-full w-[250px] shrink-0 items-center border-r border-slate-200 px-2.5">
            口播文案 (直编辑)
          </div>
          <div className="flex h-full w-[254px] shrink-0 items-center border-r border-slate-200 px-2.5">
            平台 · 模型 · 预设参数
          </div>
          <div className="flex h-full w-[310px] shrink-0 items-center border-r border-slate-200 px-2.5">
            分句列表与单段状态
          </div>
          <div className="flex h-full w-[186px] shrink-0 items-center border-r border-slate-200 px-2.5">
            拼接成片与字幕联动
          </div>
          <div className="flex h-full min-w-[560px] flex-1 items-center px-2.5">
            字幕时间线与快捷导出
          </div>
        </div>

        {/* Full-height Project Rows */}
        <div>
          {projects.map((project, idx) => (
            <ProjectRow
              key={project.id}
              project={project}
              rowIndex={idx}
              isSelected={project.id === selectedProjectId}
              selectedSegmentId={selectedSegmentId}
              selectedCueId={selectedCueId}
              queuedSegmentIds={queuedSegmentIds}
              inFlightSegmentIds={inFlightSegmentIds}
              isBusy={Boolean(busyProjectIds[project.id])}
              settings={settings}
              flowModels={flowModels}
              templates={templates}
              browsers={browsers}
              waveform={projectWaveforms[project.id]}
              isPlaybackOwner={activePlaybackProjectId === project.id}
              isPlaying={isPlaying}
              playheadMs={playheadMsByProject[project.id] ?? 0}
              loopCue={loopCue}
              playbackRate={playbackRate}
              canUndo={canUndoCues(project.id)}
              canRedo={canRedoCues(project.id)}
              getAssetThumbUrl={getAssetThumbUrl}
              getFinalVideoUrl={getFinalVideoUrl}
              registerVideoElement={registerVideoElement}
              onSelect={() => onSelectProject(project.id)}
              onSelectSegment={(segId) => onSelectSegment(project.id, segId)}
              onSelectCue={(cueId) => onSelectCue(project.id, cueId)}
              onPatch={(patch) => onPatchProject(project.id, patch)}
              onDelete={() => onDeleteProject(project.id)}
              onPickLocalImages={() => onPickLocalImages(project.id)}
              onDropLocalImages={(paths) => onDropLocalImages(project.id, paths)}
              onOpenGoogleImagePopover={() => onOpenGoogleImagePopover(project.id)}
              onRemoveAsset={(assetId) => onRemoveAsset(project.id, assetId)}
              onRunSingle={() => onRunSingleProject(project.id)}
              onRetryFailed={() => onRetryFailedSegments(project.id)}
              onClaimClips={
                onClaimProjectClips ? () => onClaimProjectClips(project.id) : undefined
              }
              onRerunSegment={(segId) => onRerunSegment(project.id, segId)}
              onApproveSegment={
                onApproveSegment
                  ? (segId) => onApproveSegment(project.id, segId)
                  : undefined
              }
              onConcat={(opts) => onConcatProject(project.id, opts)}
              onPreviewFinalVideo={() => onPreviewFinalVideo(project.id)}
              onAlignSubtitles={(presetId) =>
                onAlignProjectSubtitles(project.id, presetId)
              }
              onUpdateCues={(cues, opts) =>
                onUpdateProjectCues(project.id, cues, opts)
              }
              onUndoCues={() => onUndoProjectCues(project.id)}
              onRedoCues={() => onRedoProjectCues(project.id)}
              onToggleSubtitleLock={() => onToggleProjectSubtitleLock(project.id)}
              onExportSrt={() => onExportProjectSrt(project.id)}
              onHandoffToSubtitle={() => onHandoffToSubtitle(project.id)}
              onOpenPresetsSettings={onOpenPresetsSettings}
              onTogglePlay={() => onTogglePlay(project.id)}
              onSeekMs={(ms) => onSeekMs(project.id, ms)}
              onToggleLoopCue={onToggleLoopCue}
              onChangePlaybackRate={onChangePlaybackRate}
              onRevealInFolder={onRevealInFolder}
              onFocusBrowserTab={onFocusBrowserTab}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
