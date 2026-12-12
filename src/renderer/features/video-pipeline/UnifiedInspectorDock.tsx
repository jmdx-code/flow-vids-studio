import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  CopyCheck,
  Download,
  Globe,
  Image as ImageIcon,
  Loader2,
  Merge,
  Play,
  Redo2,
  Repeat,
  RotateCcw,
  Scissors,
  ShieldCheck,
  SkipForward,
  Sparkles,
  Square,
  Subtitles,
  Trash2,
  Undo2,
  Video,
  Volume2,
} from 'lucide-react';
import { getLanguagePack } from '../../../domain/language-packs/registry';
import { isSegmentActiveStatus } from '../../../domain/pipeline-state-machine';
import {
  recomputeCueQaWithPreset,
  resolveSubtitlePreset,
} from '../../../domain/subtitle-presets';
import type {
  ApplySegmentPromptRequest,
  RerunSegmentRequest,
  SegmentAudioAnalysisResponse,
  SynthesizeTtsRequest,
} from '../../../shared/api-contract';
import { clampCueResize, enforceNonOverlap } from '../../../shared/natural-sort';
import {
  findModelSpec,
  type PlatformModelSpec,
} from '../../../shared/platform-models';
import { formatSrtTime, parseSrtTime } from '../../../shared/srt';
import type {
  BrowserWorkerState,
  CueQaFlag,
  StudioSettings,
  SubtitleCue,
  VideoProject,
  VideoSegment,
  VideoSegmentPatch,
} from '../../../shared/types';
import {
  formatCredits,
  getSegmentStatusMeta,
  resolveSegmentBrowserBadge,
} from '../../lib/format';
import { useTtsPlayer } from '../../hooks/useTtsPlayer';
import {
  SegmentMediaPreview,
  type SegmentMediaPlaybackControls,
} from './SegmentMediaPreview';

export type InspectorDockMode = 'segment' | 'subtitle_cue';

export interface UnifiedInspectorDockProps {
  project: VideoProject | null;
  dockMode: InspectorDockMode;
  onChangeDockMode: (mode: InspectorDockMode) => void;
  selectedSegmentId: string | null;
  selectedCueId: string | null;
  playingCueId?: string | null;
  isTimelinePlaying?: boolean;
  queuedSegmentIds?: ReadonlySet<string>;
  inFlightSegmentIds?: ReadonlySet<string>;
  isProjectBusy: boolean;
  settings: StudioSettings;
  modelSpecs: ReadonlyArray<PlatformModelSpec>;
  browsers?: ReadonlyArray<BrowserWorkerState>;
  loopCue: boolean;
  canUndoCues: boolean;
  canRedoCues: boolean;
  getAssetThumbUrl: (projectId: string, assetId: string) => string;
  getSegmentVideoUrl: (
    projectId: string,
    segmentId: string,
    cacheBuster?: number | string,
  ) => string;
  onFetchSegmentAudioAnalysis: (
    projectId: string,
    segmentId: string,
  ) => Promise<SegmentAudioAnalysisResponse | null>;
  onSelectSegment: (segmentId: string) => void;
  onPatchSegment: (
    projectId: string,
    segmentId: string,
    patch: VideoSegmentPatch,
  ) => Promise<void>;
  onApplySegmentPrompt: (
    projectId: string,
    segmentId: string,
    req: ApplySegmentPromptRequest,
  ) => Promise<number>;
  onRerunSegment: (
    projectId: string,
    segmentId: string,
    req?: RerunSegmentRequest,
  ) => Promise<void>;
  onApproveSegment?: (projectId: string, segmentId: string) => Promise<void>;
  onAutoTrimSilence: (projectId: string) => Promise<void>;
  onOpenPath: (targetPath: string) => Promise<void>;
  // Mode B (Subtitle Cue) callbacks — drive single master clock in Col 5
  onSelectCue: (projectId: string, cueId: string) => void;
  onUpdateCues: (
    projectId: string,
    cues: SubtitleCue[],
    options?: { recordUndo?: boolean; prevSnapshot?: SubtitleCue[] },
  ) => void;
  onUndoCues: (projectId: string) => void;
  onRedoCues: (projectId: string) => void;
  onPlayCue: (projectId: string, cue: SubtitleCue) => void;
  onToggleLoopCue: () => void;
  onExportProjectSrt: (projectId: string) => Promise<unknown>;
  onFocusBrowserTab?: (clientId: string, tabId: number) => Promise<void>;
  onSynthesizeTts?: (req: SynthesizeTtsRequest, signal?: AbortSignal) => Promise<Blob>;
  onTtsError?: (message: string) => void;
  onBeforePlayTts?: () => void;
  onRegisterTtsStop?: (stop: (() => void) | null) => void;
  onRegisterSegmentControls?: (controls: SegmentMediaPlaybackControls | null) => void;
  onSegmentPlaybackInteract?: () => void;
  onSegmentPlayStarted?: () => void;
}

function qaFlagLabel(flag: CueQaFlag): string {
  switch (flag) {
    case 'too_fast':
      return '语速过快';
    case 'too_slow':
      return '语速偏慢';
    case 'too_short':
      return '时长过短';
    case 'too_long':
      return '时长过长';
    case 'overlap':
      return '时间轴重叠';
    case 'low_confidence':
      return '低置信度';
    case 'empty_align':
      return '对齐词为空';
    case 'unaligned':
      return '未匹配到音素';
    default:
      return flag;
  }
}

function formatShortSec(ms: number): string {
  if (!Number.isFinite(ms)) return '0.000s';
  return `${(Math.max(0, ms) / 1000).toFixed(3)}s`;
}

function getSegmentSpeechQaBadgeMeta(seg: VideoSegment): {
  label: string;
  badgeClass: string;
} | null {
  const report = seg.speechQaReport;
  if (seg.speechQaStatus === 'retrying') {
    const count = Math.max(1, seg.qaRetryCount ?? 1);
    return {
      label: `语音质检重跑 x${count}`,
      badgeClass: 'border-amber-200 bg-amber-50 text-amber-800',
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
    };
  }
  if (report?.severity === 'warn' || report?.status === 'warn' || seg.speechQaStatus === 'warn') {
    const isAccentWarn =
      report?.reasonCodes?.includes('moderate_alignment_confidence') ||
      report?.reasonCodes?.includes('trailing_speech_unaligned');
    return {
      label: isAccentWarn ? '疑似走音待复听' : '轻度预警',
      badgeClass: 'border-amber-200 bg-amber-50 text-amber-700',
    };
  }
  if (seg.speechQaStatus === 'passed' || report?.passed) {
    return {
      label: '语音完整',
      badgeClass: 'border-emerald-200 bg-emerald-50 text-emerald-700',
    };
  }
  return null;
}

function formatSpeechQaReasonCode(code: string): string {
  switch (code) {
    case 'no_speech_detected':
      return '未检测到有效人声';
    case 'speech_cutoff_at_eof':
      return '句尾贴边截断';
    case 'low_speech_coverage':
      return '语音覆盖率过低';
    case 'low_alignment_confidence':
      return 'MMS对齐置信度低';
    case 'moderate_alignment_confidence':
      return 'MMS置信度偏弱';
    case 'trailing_speech_unaligned':
      return '尾句未对齐/疑似错读';
    case 'duration_shortfall_cutoff':
      return '实际时长不足致截断';
    case 'fast_speaker_marginal_coverage':
    case 'fast_speaker_high_confidence':
      return '高置信快语速放行';
    case 'borderline_speech_coverage':
      return '覆盖率偏临界';
    case 'applied_duration_clamped':
      return '模型时长受限';
    default:
      return code;
  }
}

export function UnifiedInspectorDock({
  project,
  dockMode,
  onChangeDockMode,
  selectedSegmentId,
  selectedCueId,
  playingCueId = null,
  isTimelinePlaying = false,
  queuedSegmentIds,
  inFlightSegmentIds,
  isProjectBusy,
  settings,
  modelSpecs,
  browsers = [],
  loopCue,
  canUndoCues,
  canRedoCues,
  getAssetThumbUrl,
  getSegmentVideoUrl,
  onFetchSegmentAudioAnalysis,
  onSelectSegment,
  onPatchSegment,
  onApplySegmentPrompt,
  onRerunSegment,
  onApproveSegment,
  onAutoTrimSilence,
  onOpenPath,
  onSelectCue,
  onUpdateCues,
  onUndoCues,
  onRedoCues,
  onPlayCue,
  onToggleLoopCue,
  onExportProjectSrt,
  onFocusBrowserTab,
  onSynthesizeTts,
  onTtsError,
  onBeforePlayTts,
  onRegisterTtsStop,
  onRegisterSegmentControls,
  onSegmentPlaybackInteract,
  onSegmentPlayStarted,
}: UnifiedInspectorDockProps) {
  // Mode A state
  const [segmentTextDraft, setSegmentTextDraft] = useState('');
  const [selectedDialogueText, setSelectedDialogueText] = useState('');
  const dialogueTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const ttsPlayer = useTtsPlayer({
    onSynthesizeTts,
    onBeforePlay: onBeforePlayTts,
    onError: onTtsError,
  });
  const [promptDraft, setPromptDraft] = useState('');
  const [savingPrompt, setSavingPrompt] = useState(false);
  const [rerunningSegmentId, setRerunningSegmentId] = useState<string | null>(null);
  const [approvingSegmentId, setApprovingSegmentId] = useState<string | null>(null);
  const [playTriggerSeq, setPlayTriggerSeq] = useState(0);
  const [batchPromptOpen, setBatchPromptOpen] = useState(false);
  const [batchScope, setBatchScope] = useState<
    'project_others' | 'project_pending' | 'all_projects'
  >('project_others');
  const [preserveEachSegmentText, setPreserveEachSegmentText] = useState(true);
  const [applyingBatchPrompt, setApplyingBatchPrompt] = useState(false);
  const [batchApplyNotice, setBatchApplyNotice] = useState<string | null>(null);

  // Mode B state
  const [cueFilter, setCueFilter] = useState<'all' | 'qa'>('all');
  const [startDraft, setStartDraft] = useState('');
  const [endDraft, setEndDraft] = useState('');
  const [cueTextDraft, setCueTextDraft] = useState('');
  const [selectedCueText, setSelectedCueText] = useState('');
  const cueTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const cueRowElMapRef = useRef<Map<string, HTMLButtonElement>>(new Map());

  const activeSegment = useMemo<VideoSegment | null>(() => {
    if (!project) return null;
    return (
      project.segments.find((s) => s.id === selectedSegmentId) ??
      project.segments[0] ??
      null
    );
  }, [project, selectedSegmentId]);

  const activePreset = useMemo(
    () => resolveSubtitlePreset(settings, project?.subtitlePresetId),
    [settings, project?.subtitlePresetId],
  );

  const cues = project?.subtitleCues ?? [];
  const selectedCueIndex = useMemo(() => {
    if (cues.length === 0) return -1;
    const idx = cues.findIndex((c) => c.id === selectedCueId);
    return idx >= 0 ? idx : 0;
  }, [cues, selectedCueId]);

  const selectedCue =
    selectedCueIndex >= 0 ? (cues[selectedCueIndex] ?? null) : null;

  const qaCount = useMemo(
    () => cues.filter((c) => c.qa && c.qa.severity !== 'ok').length,
    [cues],
  );

  const displayedCues = useMemo(() => {
    if (cueFilter === 'qa') {
      return cues.filter((c) => c.qa && c.qa.severity !== 'ok');
    }
    return cues;
  }, [cues, cueFilter]);

  useEffect(() => {
    ttsPlayer.stop();
    setSelectedDialogueText('');
    if (!activeSegment) {
      setSegmentTextDraft('');
      setPromptDraft('');
      return;
    }
    setSegmentTextDraft(activeSegment.segmentText);
    setPromptDraft(
      activeSegment.customPromptOverride ?? activeSegment.renderedPrompt,
    );
    setBatchApplyNotice(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSegment]);

  useEffect(() => {
    if (!onRegisterTtsStop) return;
    onRegisterTtsStop(ttsPlayer.stop);
    return () => {
      onRegisterTtsStop(null);
    };
  }, [onRegisterTtsStop, ttsPlayer.stop]);

  useEffect(() => {
    setSelectedCueText('');
  }, [selectedCue?.id]);

  useEffect(() => {
    if (selectedCue) {
      setStartDraft(formatSrtTime(selectedCue.startMs));
      setEndDraft(formatSrtTime(selectedCue.endMs));
      setCueTextDraft(selectedCue.text);
    } else {
      setStartDraft('');
      setEndDraft('');
      setCueTextDraft('');
    }
  }, [selectedCue]);

  // Auto-scroll active subtitle cue row into view in Mode B (especially during timeline playback)
  useEffect(() => {
    if (dockMode !== 'subtitle_cue') return;
    const targetId = isTimelinePlaying && playingCueId ? playingCueId : selectedCue?.id;
    if (!targetId) return;
    const el = cueRowElMapRef.current.get(targetId);
    if (el) {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [dockMode, isTimelinePlaying, playingCueId, selectedCue?.id]);

  if (!project) {
    return (
      <section
        data-testid="unified-inspector-dock"
        aria-label="统一预览与精修停靠栏"
        className="flex h-full w-full flex-col items-center justify-center border-l border-slate-200 bg-white p-6 text-center text-xs text-slate-400"
      >
        选中左侧任意制片项目，在此预览编辑单句视频、首尾帧、提示词与逐句字幕时间轴
      </section>
    );
  }

  const modelSpec = findModelSpec(project.modelId, modelSpecs);
  const isVids = project.platform === 'vids';
  const readyCount = project.segments.filter((s) => s.status === 'ready').length;
  const activeSegIdx = activeSegment
    ? project.segments.findIndex((s) => s.id === activeSegment.id)
    : -1;
  const activeSegQueued = Boolean(activeSegment && queuedSegmentIds?.has(activeSegment.id));
  const activeSegTransitioning = Boolean(
    activeSegment && inFlightSegmentIds?.has(activeSegment.id),
  );
  const activeSegRetrying = Boolean(
    activeSegment &&
      (activeSegment.retryCount > 0 ||
        activeSegment.speechQaStatus === 'retrying' ||
        (activeSegment.failoverNote && activeSegment.failoverNote.trim().length > 0)),
  );
  const activeSegWaitingOrRunning = Boolean(
    activeSegment &&
      (activeSegQueued ||
        activeSegTransitioning ||
        isSegmentActiveStatus(activeSegment.status)),
  );

  const textDirty =
    activeSegment !== null &&
    segmentTextDraft.trim() !== activeSegment.segmentText;
  const promptDirty =
    activeSegment !== null &&
    promptDraft !==
      (activeSegment.customPromptOverride ?? activeSegment.renderedPrompt);

  const handleStepSegment = (dir: -1 | 1) => {
    if (project.segments.length === 0) return;
    const nextIdx = Math.max(
      0,
      Math.min(project.segments.length - 1, activeSegIdx + dir),
    );
    const target = project.segments[nextIdx];
    if (target) onSelectSegment(target.id);
  };

  const handleSaveSegmentText = async () => {
    if (!activeSegment) return;
    setSavingPrompt(true);
    try {
      await onPatchSegment(project.id, activeSegment.id, {
        segmentText: segmentTextDraft.trim(),
      });
    } finally {
      setSavingPrompt(false);
    }
  };

  const handleSavePromptOverride = async () => {
    if (!activeSegment) return;
    setSavingPrompt(true);
    try {
      const trimmed = promptDraft.trim();
      await onPatchSegment(project.id, activeSegment.id, {
        customPromptOverride: trimmed.length > 0 ? trimmed : null,
      });
    } finally {
      setSavingPrompt(false);
    }
  };

  const handleResetPromptToTemplate = async () => {
    if (!activeSegment) return;
    setSavingPrompt(true);
    try {
      await onPatchSegment(project.id, activeSegment.id, {
        customPromptOverride: null,
      });
    } finally {
      setSavingPrompt(false);
    }
  };

  const handleRerunActiveSegment = async () => {
    if (!activeSegment) return;
    setRerunningSegmentId(activeSegment.id);
    try {
      await onRerunSegment(project.id, activeSegment.id, {
        segmentText: textDirty ? segmentTextDraft.trim() : undefined,
        customPromptOverride: promptDirty ? promptDraft.trim() || null : undefined,
        startImmediately: true,
      });
    } finally {
      setRerunningSegmentId(null);
    }
  };

  const handleApproveActiveSegment = async () => {
    if (!activeSegment || !onApproveSegment) return;
    setApprovingSegmentId(activeSegment.id);
    try {
      await onApproveSegment(project.id, activeSegment.id);
    } finally {
      setApprovingSegmentId(null);
    }
  };

  const handleBatchApplyPrompt = async () => {
    if (!activeSegment) return;
    setApplyingBatchPrompt(true);
    try {
      const updated = await onApplySegmentPrompt(project.id, activeSegment.id, {
        promptText: promptDraft,
        targetScope: batchScope,
        preserveEachSegmentText,
      });
      setBatchApplyNotice(`已同步应用到 ${updated} 个片段`);
      setBatchPromptOpen(false);
    } finally {
      setApplyingBatchPrompt(false);
    }
  };

  // Mode B handlers
  const minGapMs = activePreset.alignment.minGapMs;
  const maxVideoDurationMs = project.finalVideoDurationMs ?? undefined;

  const commitCueList = (nextCues: SubtitleCue[]) => {
    const withQa = recomputeCueQaWithPreset(
      nextCues.map((c, idx) => ({ ...c, index: idx + 1 })),
      activePreset,
    );
    onUpdateCues(project.id, withQa, {
      recordUndo: true,
      prevSnapshot: cues,
    });
  };

  const nudgeCueEdge = (edge: 'start' | 'end', deltaMs: number) => {
    if (selectedCueIndex < 0 || !selectedCue) return;
    const targetMs =
      (edge === 'start' ? selectedCue.startMs : selectedCue.endMs) + deltaMs;
    const next = clampCueResize(cues, selectedCueIndex, edge, targetMs, {
      minDurationMs: 100,
      minGapMs,
      maxDurationMs: maxVideoDurationMs,
    });
    commitCueList(next);
  };

  const commitCueTimestamp = (edge: 'start' | 'end') => {
    if (selectedCueIndex < 0 || !selectedCue) return;
    const raw = edge === 'start' ? startDraft : endDraft;
    try {
      const parsedMs = parseSrtTime(raw);
      const next = clampCueResize(cues, selectedCueIndex, edge, parsedMs, {
        minDurationMs: 100,
        minGapMs,
        maxDurationMs: maxVideoDurationMs,
      });
      commitCueList(next);
    } catch {
      setStartDraft(formatSrtTime(selectedCue.startMs));
      setEndDraft(formatSrtTime(selectedCue.endMs));
    }
  };

  const handleCueTextChange = (nextText: string) => {
    setCueTextDraft(nextText);
    if (selectedCueIndex < 0 || !selectedCue) return;
    const next = cues.map((c, i) =>
      i === selectedCueIndex ? { ...c, text: nextText } : c,
    );
    commitCueList(next);
  };

  const handleSnapCueToNext = () => {
    if (selectedCueIndex < 0 || !selectedCue) return;
    const nextCue = cues[selectedCueIndex + 1];
    if (!nextCue) return;
    const targetEnd = Math.max(
      selectedCue.startMs + 100,
      nextCue.startMs - minGapMs,
    );
    const next = clampCueResize(cues, selectedCueIndex, 'end', targetEnd, {
      minDurationMs: 100,
      minGapMs,
      maxDurationMs: maxVideoDurationMs,
    });
    commitCueList(next);
  };

  const handleSplitCue = () => {
    if (selectedCueIndex < 0 || !selectedCue) return;
    const totalDur = selectedCue.endMs - selectedCue.startMs;
    if (totalDur < 220) return;

    const pack = getLanguagePack(activePreset.languageId);
    const units = pack.splitIntoUnits(selectedCue.text.trim());
    let firstText = selectedCue.text.trim();
    let secondText = selectedCue.text.trim();
    if (units.length >= 2) {
      const midUnit = Math.ceil(units.length / 2);
      const sep = activePreset.languageId === 'my' ? '' : ' ';
      firstText = units.slice(0, midUnit).join(sep).trim();
      secondText = units.slice(midUnit).join(sep).trim();
    }

    const midMs = Math.round((selectedCue.startMs + selectedCue.endMs) / 2);
    const halfGap = Math.min(Math.floor(minGapMs / 2), 20);
    const firstEnd = Math.max(selectedCue.startMs + 100, midMs - halfGap);
    const secondStart = Math.min(selectedCue.endMs - 100, firstEnd + minGapMs);

    const firstCue: SubtitleCue = {
      ...selectedCue,
      endMs: firstEnd,
      text: firstText,
    };
    const secondCue: SubtitleCue = {
      id: `cue-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      index: selectedCue.index + 1,
      startMs: secondStart,
      endMs: selectedCue.endMs,
      text: secondText,
    };

    const spliced = [
      ...cues.slice(0, selectedCueIndex),
      firstCue,
      secondCue,
      ...cues.slice(selectedCueIndex + 1),
    ];
    const normalized = enforceNonOverlap(spliced, {
      minGapMs,
      minDurationMs: 100,
      maxDurationMs: maxVideoDurationMs,
    });
    commitCueList(normalized);
  };

  const handleMergeWithNextCue = () => {
    if (selectedCueIndex < 0 || !selectedCue) return;
    const nextCue = cues[selectedCueIndex + 1];
    if (!nextCue) return;
    const joinedText = [selectedCue.text.trim(), nextCue.text.trim()]
      .filter(Boolean)
      .join(' ');
    const merged: SubtitleCue = {
      ...selectedCue,
      endMs: Math.max(selectedCue.startMs + 100, nextCue.endMs),
      text: joinedText,
    };
    const nextList = [
      ...cues.slice(0, selectedCueIndex),
      merged,
      ...cues.slice(selectedCueIndex + 2),
    ];
    commitCueList(nextList);
  };

  const handleDeleteCue = () => {
    if (selectedCueIndex < 0 || !selectedCue) return;
    const nextList = cues.filter((_, idx) => idx !== selectedCueIndex);
    commitCueList(nextList);
    const fallback = nextList[Math.min(selectedCueIndex, nextList.length - 1)];
    if (fallback) onSelectCue(project.id, fallback.id);
  };

  const selectedCueDurMs = selectedCue
    ? Math.max(0, selectedCue.endMs - selectedCue.startMs)
    : 0;
  const selectedCueRate = selectedCue?.qa?.syllablesPerSec ?? 0;
  const maxRateThreshold = activePreset.alignment.maxUnitsPerSecQa;

  return (
    <section
      data-testid="unified-inspector-dock"
      aria-label="统一预览与精修停靠栏"
      className="flex h-full w-full flex-col overflow-hidden border-l border-slate-200 bg-white"
    >
      {/* Top Mode Switcher & Project Header */}
      <div className="shrink-0 border-b border-slate-200 bg-slate-50 px-3 py-2">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 truncate text-xs font-semibold text-slate-900">
            <span className="font-mono-tabular text-blue-700">
              #{project.orderIndex + 1}
            </span>{' '}
            {project.name}
          </div>
          <span className="font-mono-tabular shrink-0 text-[10.5px] text-slate-500">
            {project.segments.length} 分镜 · {cues.length} 字幕
          </span>
        </div>

        <div className="mt-2 grid grid-cols-2 rounded-md border border-slate-200 bg-slate-100 p-0.5 text-xs">
          <button
            type="button"
            data-testid="dock-tab-segment"
            onClick={() => onChangeDockMode('segment')}
            className={`flex h-7 items-center justify-center gap-1.5 whitespace-nowrap rounded font-medium transition-colors ${
              dockMode === 'segment'
                ? 'bg-white text-blue-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Video className="h-3.5 w-3.5 shrink-0" />
            <span>单句预览编辑</span>
          </button>
          <button
            type="button"
            data-testid="dock-tab-subtitle"
            onClick={() => onChangeDockMode('subtitle_cue')}
            className={`flex h-7 items-center justify-center gap-1.5 whitespace-nowrap rounded font-medium transition-colors ${
              dockMode === 'subtitle_cue'
                ? 'bg-white text-blue-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Subtitles className="h-3.5 w-3.5 shrink-0" />
            <span>字幕条目精修</span>
          </button>
        </div>
      </div>

      {/* MODE A: Single Segment Preview & Prompt/Trim/Frame Editor */}
      {dockMode === 'segment' ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3 space-y-3">
          {activeSegment ? (
            <>
              {/* Segment Stepper + Status + Rerun / Auto-Trim */}
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={activeSegIdx <= 0}
                    onClick={() => handleStepSegment(-1)}
                    title="上一分句"
                    className="flex h-6 w-6 items-center justify-center rounded border border-slate-200 bg-white text-slate-600 hover:bg-slate-100 disabled:opacity-40"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </button>
                  <span className="font-mono-tabular px-1 text-xs font-semibold text-slate-900">
                    #{activeSegment.segmentIndex + 1}/{project.segments.length}
                  </span>
                  <button
                    type="button"
                    disabled={activeSegIdx >= project.segments.length - 1}
                    onClick={() => handleStepSegment(1)}
                    title="下一分句"
                    className="flex h-6 w-6 items-center justify-center rounded border border-slate-200 bg-white text-slate-600 hover:bg-slate-100 disabled:opacity-40"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                  {(() => {
                    const activeSegMeta = getSegmentStatusMeta(activeSegment.status, {
                      isQueued: activeSegQueued,
                      isTransitioning: activeSegTransitioning,
                      isRetrying: activeSegRetrying,
                    });
                    return (
                      <span
                        title={activeSegment.failoverNote || activeSegment.error || activeSegMeta.label}
                        className={`rounded border px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap ${activeSegMeta.badgeClass}`}
                      >
                        {activeSegMeta.label}
                        {activeSegment.status === 'polling' &&
                          activeSegment.progress > 0 &&
                          activeSegment.progress < 100 &&
                          ` ${Math.round(activeSegment.progress)}%`}
                      </span>
                    );
                  })()}
                  {(() => {
                    const browserBadge = resolveSegmentBrowserBadge(
                      activeSegment,
                      browsers,
                    );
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
                          data-testid="inspector-segment-browser-badge"
                          title={browserBadge.title}
                          onClick={() =>
                            void onFocusBrowserTab!(
                              browserBadge.clientId!,
                              browserBadge.focusTabId!,
                            )
                          }
                          className={`inline-flex max-w-[140px] cursor-pointer items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap transition-colors ${browserBadge.badgeClass}`}
                        >
                          <Globe className="h-3 w-3 shrink-0" />
                          <span className="truncate">{browserBadge.label}</span>
                        </button>
                      );
                    }
                    return (
                      <span
                        data-testid="inspector-segment-browser-badge"
                        title={browserBadge.title}
                        className={`inline-flex max-w-[140px] items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap ${browserBadge.badgeClass}`}
                      >
                        <Globe className="h-3 w-3 shrink-0 opacity-75" />
                        <span className="truncate">{browserBadge.label}</span>
                      </span>
                    );
                  })()}
                  {(() => {
                    const qaMeta = getSegmentSpeechQaBadgeMeta(activeSegment);
                    if (!qaMeta) return null;
                    return (
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap ${qaMeta.badgeClass}`}
                      >
                        {qaMeta.label}
                      </span>
                    );
                  })()}
                </div>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    data-testid="dock-auto-trim-btn"
                    disabled={readyCount === 0 || isProjectBusy}
                    onClick={() => void onAutoTrimSilence(project.id)}
                    title="自动检测全部就绪片段首尾长静音并预设裁剪区间"
                    className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded border border-emerald-200 bg-emerald-50 px-2 text-[11px] font-medium text-emerald-700 hover:bg-emerald-100 disabled:opacity-45"
                  >
                    <Sparkles className="h-3 w-3" />
                    <span>自动去静音</span>
                  </button>
                  {activeSegment.status === 'needs_check' &&
                    Boolean(activeSegment.videoPath) &&
                    !activeSegWaitingOrRunning &&
                    onApproveSegment && (
                      <button
                        type="button"
                        data-testid="dock-approve-segment-btn"
                        disabled={isProjectBusy || approvingSegmentId === activeSegment.id}
                        onClick={() => void handleApproveActiveSegment()}
                        title="试听核查无误后，采纳此保留成片为就绪"
                        className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded border border-emerald-300 bg-emerald-50 px-2 text-[11px] font-medium text-emerald-700 hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-55"
                      >
                        {approvingSegmentId === activeSegment.id ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Check className="h-3 w-3" />
                        )}
                        <span>采纳本段</span>
                      </button>
                    )}
                  <button
                    type="button"
                    data-testid="dock-rerun-segment-btn"
                    disabled={
                      isProjectBusy ||
                      activeSegWaitingOrRunning ||
                      rerunningSegmentId === activeSegment.id
                    }
                    onClick={() => void handleRerunActiveSegment()}
                    title={
                      activeSegWaitingOrRunning
                        ? '该分句已在队列或执行中，无需重复点击重跑'
                        : undefined
                    }
                    className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded bg-blue-600 px-2 text-[11px] font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    {rerunningSegmentId === activeSegment.id || activeSegWaitingOrRunning ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <RotateCcw className="h-3 w-3" />
                    )}
                    <span>
                      {activeSegQueued || activeSegTransitioning
                        ? '等待中'
                        : isSegmentActiveStatus(activeSegment.status)
                          ? '运行中'
                          : textDirty || promptDirty
                            ? '改词重跑'
                            : '重跑本段'}
                    </span>
                  </button>
                </div>
              </div>

              {/* Segment Video + Silence-Trim Waveform Timeline */}
              <SegmentMediaPreview
                projectId={project.id}
                segment={activeSegment}
                videoUrl={
                  activeSegment.videoPath
                    ? getSegmentVideoUrl(
                        project.id,
                        activeSegment.id,
                        `${activeSegment.videoPath}:${activeSegment.actualDurationMs ?? 0}`,
                      )
                    : ''
                }
                playTriggerSeq={playTriggerSeq}
                isBusy={isProjectBusy}
                onFetchAudioAnalysis={onFetchSegmentAudioAnalysis}
                onPatchSegment={onPatchSegment}
                onOpenPath={onOpenPath}
                onRegisterSegmentControls={onRegisterSegmentControls}
                onSegmentPlaybackInteract={onSegmentPlaybackInteract}
                onPlayStarted={onSegmentPlayStarted}
              />

              {/* Editable Segment Dialogue */}
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-1.5 text-[11px]">
                  <span className="font-medium text-slate-600 truncate">
                    本句台词（支持选中部分或整句朗读）
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    {onSynthesizeTts && (
                      <button
                        type="button"
                        data-testid="segment-dialogue-tts-btn"
                        disabled={
                          ttsPlayer.status === 'idle' &&
                          !selectedDialogueText.trim() &&
                          !segmentTextDraft.trim()
                        }
                        onMouseDown={(e) => {
                          // Keep textarea selection highlight intact when clicking the button
                          e.preventDefault();
                        }}
                        onClick={() => {
                          if (ttsPlayer.status !== 'idle') {
                            ttsPlayer.stop();
                            return;
                          }
                          const el = dialogueTextareaRef.current;
                          let picked = '';
                          if (
                            el &&
                            typeof el.selectionStart === 'number' &&
                            typeof el.selectionEnd === 'number' &&
                            el.selectionEnd > el.selectionStart
                          ) {
                            picked = el.value
                              .slice(el.selectionStart, el.selectionEnd)
                              .trim();
                          }
                          const textToSpeak =
                            picked ||
                            selectedDialogueText.trim() ||
                            segmentTextDraft.trim();
                          if (textToSpeak) {
                            void ttsPlayer.speak(
                              textToSpeak,
                              project.languageId || 'auto',
                            );
                          }
                        }}
                        title={
                          ttsPlayer.status !== 'idle'
                            ? '停止当前朗读'
                            : selectedDialogueText.trim()
                              ? '朗读当前选中的台词片段'
                              : '未选中部分文字时，点击朗读整句台词'
                        }
                        className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10.5px] font-medium whitespace-nowrap transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
                          ttsPlayer.status === 'playing'
                            ? 'border-blue-500 bg-blue-600 text-white hover:bg-blue-700'
                            : ttsPlayer.status === 'loading'
                              ? 'border-blue-300 bg-blue-50 text-blue-700'
                              : selectedDialogueText.trim()
                                ? 'border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                                : 'border-slate-200 bg-white text-slate-700 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700'
                        }`}
                      >
                        {ttsPlayer.status === 'loading' ? (
                          <>
                            <Loader2 className="h-3 w-3 animate-spin" />
                            <span>合成中…</span>
                          </>
                        ) : ttsPlayer.status === 'playing' ? (
                          <>
                            <Square className="h-2.5 w-2.5 fill-current" />
                            <span>停止朗读</span>
                          </>
                        ) : (
                          <>
                            <Volume2 className="h-3 w-3" />
                            <span>
                              {selectedDialogueText.trim() ? '朗读选中' : '朗读整句'}
                            </span>
                          </>
                        )}
                      </button>
                    )}
                    {textDirty && (
                      <button
                        type="button"
                        disabled={savingPrompt}
                        onClick={() => void handleSaveSegmentText()}
                        className="inline-flex items-center gap-0.5 rounded bg-slate-900 px-2 py-0.5 text-[10.5px] font-medium text-white hover:bg-slate-800"
                      >
                        <Check className="h-3 w-3" />
                        <span>保存</span>
                      </button>
                    )}
                  </div>
                </div>
                <textarea
                  ref={dialogueTextareaRef}
                  rows={2}
                  value={segmentTextDraft}
                  onChange={(e) => {
                    setSegmentTextDraft(e.target.value);
                    setSelectedDialogueText('');
                  }}
                  onSelect={(e) => {
                    const el = e.currentTarget;
                    const sel = el.value
                      .slice(el.selectionStart ?? 0, el.selectionEnd ?? 0)
                      .trim();
                    setSelectedDialogueText(sel);
                  }}
                  onKeyUp={(e) => {
                    const el = e.currentTarget;
                    const sel = el.value
                      .slice(el.selectionStart ?? 0, el.selectionEnd ?? 0)
                      .trim();
                    setSelectedDialogueText(sel);
                  }}
                  onMouseUp={(e) => {
                    const el = e.currentTarget;
                    const sel = el.value
                      .slice(el.selectionStart ?? 0, el.selectionEnd ?? 0)
                      .trim();
                    setSelectedDialogueText(sel);
                  }}
                  className="font-myanmar w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs leading-relaxed text-slate-900 focus:border-blue-600 focus:outline-none"
                />
              </div>

              {/* Full Rendered / Custom Prompt Override + Batch Apply */}
              <div className="space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-1 text-[11px]">
                  <span className="font-medium text-slate-600">
                    {activeSegment.customPromptOverride
                      ? '套入模板后的完整提示词（已自定义）'
                      : '套入模板后的完整提示词'}
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setBatchPromptOpen((v) => !v)}
                      className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10.5px] font-medium text-slate-700 hover:bg-slate-100"
                    >
                      <CopyCheck className="h-3 w-3 text-blue-600" />
                      <span>批量应用提示词</span>
                    </button>
                    {activeSegment.customPromptOverride && (
                      <button
                        type="button"
                        disabled={savingPrompt}
                        onClick={() => void handleResetPromptToTemplate()}
                        className="text-[10.5px] font-medium text-slate-500 hover:text-slate-900 hover:underline"
                      >
                        恢复模板
                      </button>
                    )}
                    {promptDirty && (
                      <button
                        type="button"
                        disabled={savingPrompt}
                        onClick={() => void handleSavePromptOverride()}
                        className="inline-flex items-center gap-0.5 rounded bg-blue-600 px-1.5 py-0.5 text-[10.5px] font-medium text-white hover:bg-blue-700"
                      >
                        <Check className="h-3 w-3" />
                        <span>保存</span>
                      </button>
                    )}
                  </div>
                </div>
                <textarea
                  rows={4}
                  value={promptDraft}
                  onChange={(e) => setPromptDraft(e.target.value)}
                  className="font-myanmar w-full rounded-md border border-slate-300 bg-white p-2 text-xs leading-relaxed text-slate-900 focus:border-blue-600 focus:outline-none"
                />
                {batchApplyNotice && (
                  <div className="text-[11px] font-medium text-emerald-700">
                    {batchApplyNotice}
                  </div>
                )}
                {batchPromptOpen && (
                  <div
                    data-testid="batch-apply-prompt-popover"
                    className="space-y-2 rounded-md border border-blue-200 bg-blue-50/75 p-2.5 text-[11px]"
                  >
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-slate-700">应用范围：</span>
                      <select
                        value={batchScope}
                        onChange={(e) =>
                          setBatchScope(
                            e.target.value as
                              | 'project_others'
                              | 'project_pending'
                              | 'all_projects',
                          )
                        }
                        className="h-6 flex-1 rounded border border-slate-300 bg-white px-1.5 text-[11px] text-slate-800"
                      >
                        <option value="project_others">本项目其余片段</option>
                        <option value="project_pending">本项目待生成片段</option>
                        <option value="all_projects">全部项目的所有片段</option>
                      </select>
                    </div>
                    <label className="flex cursor-pointer items-center gap-1.5 text-slate-700">
                      <input
                        type="checkbox"
                        checked={preserveEachSegmentText}
                        onChange={(e) =>
                          setPreserveEachSegmentText(e.target.checked)
                        }
                        className="h-3.5 w-3.5 accent-blue-600"
                      />
                      <span>保留各段原有台词（自动替换各自台词）</span>
                    </label>
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setBatchPromptOpen(false)}
                        className="rounded border border-slate-200 bg-white px-2 py-0.5 text-slate-600 hover:bg-slate-50"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={applyingBatchPrompt}
                        onClick={() => void handleBatchApplyPrompt()}
                        className="inline-flex items-center gap-1 rounded bg-blue-600 px-2.5 py-0.5 font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                      >
                        {applyingBatchPrompt && (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        )}
                        <span>确认应用</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Duration & Start/End Frame Pickers */}
              <div className="space-y-2 rounded-md border border-slate-200 bg-slate-50/70 p-2.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-medium text-slate-700">
                    时长档位与首尾帧参考图
                  </span>
                  {modelSpec.supportedDurations.length > 1 ? (
                    <select
                      aria-label="分句时长档位"
                      value={activeSegment.targetDurationSec}
                      disabled={isProjectBusy}
                      onChange={(e) =>
                        void onPatchSegment(project.id, activeSegment.id, {
                          targetDurationSec: Number(e.target.value),
                        })
                      }
                      className="font-mono-tabular h-6 rounded border border-slate-300 bg-white px-1.5 text-[11px] font-medium text-slate-800"
                    >
                      {modelSpec.supportedDurations.map((sec) => (
                        <option key={sec} value={sec}>
                          {sec}s
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span
                      data-testid="segment-duration-fixed"
                      title="当前模型仅支持固定单时长"
                      className="font-mono-tabular rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10.5px] text-slate-600"
                    >
                      {modelSpec.supportedDurations[0] ?? activeSegment.targetDurationSec}s 固定
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-2">
                  {/* Start Frame */}
                  <div className="space-y-1 rounded border border-slate-200 bg-white p-1.5">
                    <div className="flex items-center justify-between text-[10.5px]">
                      <span className="font-medium text-slate-700">首帧图</span>
                      {activeSegment.startAssetId && (
                        <button
                          type="button"
                          onClick={() =>
                            void onPatchSegment(project.id, activeSegment.id, {
                              startAssetId: null,
                            })
                          }
                          className="text-slate-400 hover:text-red-600"
                        >
                          清除
                        </button>
                      )}
                    </div>
                    <div className="flex h-14 items-center justify-center overflow-hidden rounded bg-[#14181F]">
                      {activeSegment.startAssetId &&
                      getAssetThumbUrl(project.id, activeSegment.startAssetId) ? (
                        <img
                          src={getAssetThumbUrl(
                            project.id,
                            activeSegment.startAssetId,
                          )}
                          alt="首帧"
                          className="h-full w-full object-contain"
                        />
                      ) : (
                        <span className="flex items-center gap-1 text-[10px] text-slate-400">
                          <ImageIcon className="h-3 w-3" />
                          纯文生
                        </span>
                      )}
                    </div>
                    <select
                      value={activeSegment.startAssetId ?? ''}
                      onChange={(e) =>
                        void onPatchSegment(project.id, activeSegment.id, {
                          startAssetId: e.target.value || null,
                        })
                      }
                      aria-label="选择首帧参考图"
                      className="h-6 w-full rounded border border-slate-200 bg-slate-50 px-1 text-[10.5px] text-slate-700"
                    >
                      <option value="">无首帧</option>
                      {project.assets.map((a, idx) => (
                        <option key={a.id} value={a.id}>
                          #{idx + 1} {a.fileName}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* End Frame */}
                  <div className="space-y-1 rounded border border-slate-200 bg-white p-1.5">
                    <div className="flex items-center justify-between text-[10.5px]">
                      <span className="font-medium text-slate-700">尾帧图</span>
                      {!isVids && activeSegment.endAssetId && (
                        <button
                          type="button"
                          onClick={() =>
                            void onPatchSegment(project.id, activeSegment.id, {
                              endAssetId: null,
                            })
                          }
                          className="text-slate-400 hover:text-red-600"
                        >
                          清除
                        </button>
                      )}
                    </div>
                    <div className="flex h-14 items-center justify-center overflow-hidden rounded bg-[#14181F]">
                      {!isVids &&
                      activeSegment.endAssetId &&
                      getAssetThumbUrl(project.id, activeSegment.endAssetId) ? (
                        <img
                          src={getAssetThumbUrl(
                            project.id,
                            activeSegment.endAssetId,
                          )}
                          alt="尾帧"
                          className="h-full w-full object-contain"
                        />
                      ) : (
                        <span className="text-[10px] text-slate-400">
                          {isVids ? 'Vids 不支持' : '自动延续'}
                        </span>
                      )}
                    </div>
                    <select
                      disabled={isVids}
                      value={isVids ? '' : (activeSegment.endAssetId ?? '')}
                      onChange={(e) =>
                        void onPatchSegment(project.id, activeSegment.id, {
                          endAssetId: e.target.value || null,
                        })
                      }
                      aria-label="选择尾帧参考图"
                      className="h-6 w-full rounded border border-slate-200 bg-slate-50 px-1 text-[10.5px] text-slate-700 disabled:opacity-50"
                    >
                      <option value="">无尾帧</option>
                      {project.assets.map((a, idx) => (
                        <option key={a.id} value={a.id}>
                          #{idx + 1} {a.fileName}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>

              {/* Speech QA & Silence Trim Metrics Card */}
              {(() => {
                const qaBadge = getSegmentSpeechQaBadgeMeta(activeSegment);
                const report = activeSegment.speechQaReport;
                const rawMs = activeSegment.actualDurationMs ?? 0;
                const headCut = Math.max(0, activeSegment.trimStartMs ?? 0);
                const tailCut =
                  rawMs > 0 && activeSegment.trimEndMs != null
                    ? Math.max(0, rawMs - activeSegment.trimEndMs)
                    : 0;
                const totalCutMs = headCut + tailCut;
                const hasTrim = totalCutMs >= 20;
                if (
                  !report &&
                  !qaBadge &&
                  (activeSegment.qaRetryCount ?? 0) === 0 &&
                  !hasTrim
                ) {
                  return null;
                }
                return (
                  <div
                    data-testid="dock-segment-speech-qa-card"
                    className="space-y-1.5 rounded-md border border-slate-200 bg-white p-2.5 text-[11px]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5 font-semibold text-slate-800">
                        <ShieldCheck className="h-3.5 w-3.5 text-blue-600" />
                        <span>语音完整性与静音质检</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        {qaBadge && (
                          <span
                            className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${qaBadge.badgeClass}`}
                          >
                            {qaBadge.label}
                          </span>
                        )}
                        {(activeSegment.qaRetryCount ?? 0) > 0 &&
                          activeSegment.speechQaStatus !== 'retrying' && (
                            <span className="font-mono-tabular rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                              语音质检重跑 x{activeSegment.qaRetryCount}
                            </span>
                          )}
                        {hasTrim && (
                          <span
                            title={`首部裁剪 ${Math.round(headCut)}ms · 尾部裁剪 ${Math.round(tailCut)}ms`}
                            className="font-mono-tabular inline-flex items-center gap-0.5 rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700"
                          >
                            <Scissors className="h-2.5 w-2.5" />
                            <span>去静音 -{(totalCutMs / 1000).toFixed(2)}s</span>
                          </span>
                        )}
                      </div>
                    </div>

                    {report && (
                      <>
                        <div className="grid grid-cols-2 gap-1.5 rounded bg-slate-50 p-1.5 text-[10.5px]">
                          <div>
                            <span className="text-slate-500">有效语音 / 预期：</span>
                            <span className="font-mono-tabular font-semibold text-slate-800">
                              {Math.round(report.activeSpeechMs)} /{' '}
                              {Math.round(report.expectedSpeechMs)} ms
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-500">覆盖率：</span>
                            <span className="font-mono-tabular font-semibold text-slate-800">
                              {Math.round(report.speechCoverageRatio * 100)}%
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-500">句尾余量 (EOF)：</span>
                            <span className="font-mono-tabular font-semibold text-slate-800">
                              {Math.round(
                                report.trailingVadGapMs ?? report.trailingSilenceMs,
                              )}{' '}
                              ms
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-500">MMS 置信度：</span>
                            <span className="font-mono-tabular font-semibold text-slate-800">
                              {report.alignmentConfidence !== null
                                ? report.alignmentConfidence.toFixed(2)
                                : '未启用'}
                            </span>
                          </div>
                          {report.unalignedTrailingRatio !== null && (
                            <div>
                              <span className="text-slate-500">尾部未对齐：</span>
                              <span className="font-mono-tabular font-semibold text-slate-800">
                                {Math.round(report.unalignedTrailingRatio * 100)}%
                              </span>
                            </div>
                          )}
                        </div>

                        {report.reasonCodes.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1">
                            {report.reasonCodes.map((code) => (
                              <span
                                key={code}
                                title={code}
                                className="rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-700"
                              >
                                {formatSpeechQaReasonCode(code)}
                              </span>
                            ))}
                          </div>
                        )}

                        {report.summary && (
                          <div className="text-[10.5px] leading-snug text-slate-600">
                            {report.summary}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                );
              })()}

              {activeSegment.failoverNote && (
                <div className="flex items-start gap-1.5 rounded border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
                  <span>{activeSegment.failoverNote}</span>
                </div>
              )}
              {activeSegment.error && (
                <div className="rounded border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-700">
                  {activeSegment.error}
                </div>
              )}

              <div className="font-mono-tabular flex items-center justify-between border-t border-slate-200 pt-2 text-[10.5px] text-slate-500">
                <span>
                  预估 {formatCredits(activeSegment.estimatedCredits)} 分
                  {activeSegment.actualCreditsDelta != null
                    ? ` · 实扣 ${formatCredits(activeSegment.actualCreditsDelta)} 分`
                    : ''}
                </span>
                <span className="truncate">
                  {activeSegment.assignedEmail || `${project.platform.toUpperCase()} · ${modelSpec.displayName}`}
                </span>
              </div>
            </>
          ) : (
            <div className="flex h-full items-center justify-center text-xs text-slate-400">
              在左侧输入口播文案后将自动生成分句片段
            </div>
          )}
        </div>
      ) : (
        /* MODE B: Subtitle Cue Inspector & Jump List */
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Sub-header: Preset tag + Undo/Redo + Export SRT */}
          <div className="flex shrink-0 items-center justify-between gap-1.5 border-b border-slate-200 bg-white px-3 py-1.5">
            <span
              title={activePreset.name}
              className="truncate rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[10.5px] font-medium text-blue-700"
            >
              {activePreset.name}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                disabled={!canUndoCues}
                onClick={() => onUndoCues(project.id)}
                title="撤销字幕调整"
                className="flex h-6 w-6 items-center justify-center rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-40"
              >
                <Undo2 className="h-3 w-3" />
              </button>
              <button
                type="button"
                disabled={!canRedoCues}
                onClick={() => onRedoCues(project.id)}
                title="重做字幕调整"
                className="flex h-6 w-6 items-center justify-center rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-40"
              >
                <Redo2 className="h-3 w-3" />
              </button>
              <button
                type="button"
                disabled={cues.length === 0}
                onClick={() => void onExportProjectSrt(project.id)}
                className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded bg-blue-600 px-2 text-[11px] font-medium text-white hover:bg-blue-700 disabled:opacity-45"
              >
                <Download className="h-3 w-3" />
                <span>导出 SRT</span>
              </button>
            </div>
          </div>

          {cues.length === 0 ? (
            <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-slate-400">
              当前项目尚未生成字幕条目；完成拼接后可在时间线栏点击「按预设重洗对齐」生成字幕
            </div>
          ) : (
            <>
              {/* Active Cue Editor */}
              {selectedCue && (
                <div className="shrink-0 space-y-2 border-b border-slate-200 bg-slate-50/60 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`h-2 w-2 rounded-full ${
                          isTimelinePlaying && selectedCue.id === playingCueId
                            ? 'bg-emerald-500 animate-pulse'
                            : 'bg-blue-600'
                        }`}
                      />
                      <span className="text-xs font-semibold text-slate-900">
                        字幕 #{selectedCue.index} / {cues.length}
                      </span>
                      {isTimelinePlaying && selectedCue.id === playingCueId && (
                        <span className="inline-flex items-center gap-0.5 rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">
                          <Volume2 className="h-2.5 w-2.5" />
                          朗读中
                        </span>
                      )}
                      {selectedCue.qa && selectedCue.qa.severity !== 'ok' && (
                        <span className="inline-flex items-center gap-0.5 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                          <AlertTriangle className="h-2.5 w-2.5" />
                          {qaFlagLabel(selectedCue.qa.flags[0] ?? 'too_fast')}
                        </span>
                      )}
                    </div>
                    <div className="font-mono-tabular flex items-center gap-1.5 text-[10.5px]">
                      {onSynthesizeTts && (
                        <button
                          type="button"
                          data-testid="dock-cue-tts-btn"
                          disabled={
                            ttsPlayer.status === 'idle' &&
                            !selectedCueText.trim() &&
                            !cueTextDraft.trim()
                          }
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            if (ttsPlayer.status !== 'idle') {
                              ttsPlayer.stop();
                              return;
                            }
                            const el = cueTextareaRef.current;
                            let picked = '';
                            if (
                              el &&
                              typeof el.selectionStart === 'number' &&
                              typeof el.selectionEnd === 'number' &&
                              el.selectionEnd > el.selectionStart
                            ) {
                              picked = el.value
                                .slice(el.selectionStart, el.selectionEnd)
                                .trim();
                            }
                            const textToSpeak =
                              picked ||
                              selectedCueText.trim() ||
                              cueTextDraft.trim();
                            if (textToSpeak) {
                              void ttsPlayer.speak(
                                textToSpeak,
                                activePreset.languageId || project.languageId || 'auto',
                              );
                            }
                          }}
                          title={
                            ttsPlayer.status !== 'idle'
                              ? '停止当前朗读'
                              : selectedCueText.trim()
                                ? '朗读当前选中的字幕片段'
                                : '未选中部分文字时，点击朗读整条字幕'
                          }
                          className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
                            ttsPlayer.status === 'playing'
                              ? 'border-blue-500 bg-blue-600 text-white hover:bg-blue-700'
                              : ttsPlayer.status === 'loading'
                                ? 'border-blue-300 bg-blue-50 text-blue-700'
                                : selectedCueText.trim()
                                  ? 'border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                                  : 'border-slate-200 bg-white text-slate-700 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700'
                          }`}
                        >
                          {ttsPlayer.status === 'loading' ? (
                            <>
                              <Loader2 className="h-2.5 w-2.5 animate-spin" />
                              <span>合成中…</span>
                            </>
                          ) : ttsPlayer.status === 'playing' ? (
                            <>
                              <Square className="h-2 w-2 fill-current" />
                              <span>停止</span>
                            </>
                          ) : (
                            <>
                              <Volume2 className="h-2.5 w-2.5" />
                              <span>
                                {selectedCueText.trim() ? '朗读选中' : '朗读整句'}
                              </span>
                            </>
                          )}
                        </button>
                      )}
                      <span className="text-slate-600">
                        {formatShortSec(selectedCueDurMs)}
                      </span>
                      <span
                        className={`rounded border px-1.5 py-0.5 font-medium ${
                          selectedCueRate > maxRateThreshold
                            ? 'border-amber-200 bg-amber-50 text-amber-800'
                            : 'border-emerald-200 bg-emerald-50 text-emerald-700'
                        }`}
                      >
                        {selectedCueRate.toFixed(1)}/s
                      </span>
                    </div>
                  </div>

                  {/* Cue Text */}
                  <textarea
                    ref={cueTextareaRef}
                    rows={2}
                    value={cueTextDraft}
                    onChange={(e) => {
                      handleCueTextChange(e.target.value);
                      setSelectedCueText('');
                    }}
                    onSelect={(e) => {
                      const el = e.currentTarget;
                      setSelectedCueText(
                        el.value
                          .slice(el.selectionStart ?? 0, el.selectionEnd ?? 0)
                          .trim(),
                      );
                    }}
                    onMouseUp={(e) => {
                      const el = e.currentTarget;
                      setSelectedCueText(
                        el.value
                          .slice(el.selectionStart ?? 0, el.selectionEnd ?? 0)
                          .trim(),
                      );
                    }}
                    onKeyUp={(e) => {
                      const el = e.currentTarget;
                      setSelectedCueText(
                        el.value
                          .slice(el.selectionStart ?? 0, el.selectionEnd ?? 0)
                          .trim(),
                      );
                    }}
                    spellCheck={false}
                    className="font-myanmar w-full resize-none rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs leading-relaxed text-slate-900 focus:border-blue-600 focus:outline-none"
                  />

                  {/* Start Time + Nudge */}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[10px] font-semibold text-slate-500">
                      <span>起始时间 (START)</span>
                    </div>
                    <div className="flex items-center gap-1">
                      {([-50, -10] as const).map((delta) => (
                        <button
                          key={`s-${delta}`}
                          type="button"
                          onClick={() => nudgeCueEdge('start', delta)}
                          className="font-mono-tabular h-6 shrink-0 rounded border border-slate-200 bg-white px-1.5 text-[10.5px] text-slate-700 hover:bg-slate-100"
                        >
                          {delta}ms
                        </button>
                      ))}
                      <input
                        type="text"
                        value={startDraft}
                        onChange={(e) => setStartDraft(e.target.value)}
                        onBlur={() => commitCueTimestamp('start')}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') commitCueTimestamp('start');
                        }}
                        className="font-mono-tabular h-6 min-w-0 flex-1 rounded border border-slate-300 bg-white px-1.5 text-center text-[11px] font-semibold text-slate-900 focus:border-blue-600 focus:outline-none"
                      />
                      {([10, 50] as const).map((delta) => (
                        <button
                          key={`s-+${delta}`}
                          type="button"
                          onClick={() => nudgeCueEdge('start', delta)}
                          className="font-mono-tabular h-6 shrink-0 rounded border border-slate-200 bg-white px-1.5 text-[10.5px] text-slate-700 hover:bg-slate-100"
                        >
                          +{delta}ms
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* End Time + Nudge */}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[10px] font-semibold text-slate-500">
                      <span>结束时间 (END)</span>
                    </div>
                    <div className="flex items-center gap-1">
                      {([-50, -10] as const).map((delta) => (
                        <button
                          key={`e-${delta}`}
                          type="button"
                          onClick={() => nudgeCueEdge('end', delta)}
                          className="font-mono-tabular h-6 shrink-0 rounded border border-slate-200 bg-white px-1.5 text-[10.5px] text-slate-700 hover:bg-slate-100"
                        >
                          {delta}ms
                        </button>
                      ))}
                      <input
                        type="text"
                        value={endDraft}
                        onChange={(e) => setEndDraft(e.target.value)}
                        onBlur={() => commitCueTimestamp('end')}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') commitCueTimestamp('end');
                        }}
                        className="font-mono-tabular h-6 min-w-0 flex-1 rounded border border-slate-300 bg-white px-1.5 text-center text-[11px] font-semibold text-slate-900 focus:border-blue-600 focus:outline-none"
                      />
                      {([10, 50] as const).map((delta) => (
                        <button
                          key={`e-+${delta}`}
                          type="button"
                          onClick={() => nudgeCueEdge('end', delta)}
                          className="font-mono-tabular h-6 shrink-0 rounded border border-slate-200 bg-white px-1.5 text-[10.5px] text-slate-700 hover:bg-slate-100"
                        >
                          +{delta}ms
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Playback & Structural Cue Actions */}
                  <div className="grid grid-cols-3 gap-1 pt-0.5">
                    <button
                      type="button"
                      disabled={!project.finalVideoPath}
                      onClick={() => onPlayCue(project.id, selectedCue)}
                      className="inline-flex h-6 items-center justify-center gap-1 whitespace-nowrap rounded border border-slate-200 bg-white px-1.5 text-[10.5px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-45"
                    >
                      <Play className="h-3 w-3 text-blue-600" />
                      <span>试听本句</span>
                    </button>
                    <button
                      type="button"
                      onClick={onToggleLoopCue}
                      className={`inline-flex h-6 items-center justify-center gap-1 whitespace-nowrap rounded border px-1.5 text-[10.5px] font-medium ${
                        loopCue
                          ? 'border-blue-500 bg-blue-50 text-blue-700'
                          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100'
                      }`}
                    >
                      <Repeat className="h-3 w-3" />
                      <span>循环试听</span>
                    </button>
                    <button
                      type="button"
                      disabled={selectedCueIndex >= cues.length - 1}
                      onClick={handleSnapCueToNext}
                      className="inline-flex h-6 items-center justify-center gap-1 whitespace-nowrap rounded border border-slate-200 bg-white px-1.5 text-[10.5px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-45"
                    >
                      <SkipForward className="h-3 w-3 text-emerald-600" />
                      <span>紧贴下句</span>
                    </button>
                    <button
                      type="button"
                      disabled={selectedCueDurMs < 220}
                      onClick={handleSplitCue}
                      className="inline-flex h-6 items-center justify-center gap-1 whitespace-nowrap rounded border border-slate-200 bg-white px-1.5 text-[10.5px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-45"
                    >
                      <Scissors className="h-3 w-3 text-slate-600" />
                      <span>拆分为二</span>
                    </button>
                    <button
                      type="button"
                      disabled={selectedCueIndex >= cues.length - 1}
                      onClick={handleMergeWithNextCue}
                      className="inline-flex h-6 items-center justify-center gap-1 whitespace-nowrap rounded border border-slate-200 bg-white px-1.5 text-[10.5px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-45"
                    >
                      <Merge className="h-3 w-3 text-slate-600" />
                      <span>合并下句</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleDeleteCue}
                      className="inline-flex h-6 items-center justify-center gap-1 whitespace-nowrap rounded border border-red-200 bg-white px-1.5 text-[10.5px] font-medium text-red-600 hover:bg-red-50"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>删除本条</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Filter Tabs + Scrollable Cue Jump List */}
              <div className="flex shrink-0 items-center justify-between border-b border-slate-200 bg-white px-3 py-1.5 text-[11px]">
                <div className="inline-flex rounded border border-slate-200 bg-slate-50 p-0.5">
                  <button
                    type="button"
                    onClick={() => setCueFilter('all')}
                    className={`rounded px-2 py-0.5 font-medium ${
                      cueFilter === 'all'
                        ? 'bg-white text-blue-700 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    全部 ({cues.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setCueFilter('qa')}
                    className={`rounded px-2 py-0.5 font-medium ${
                      cueFilter === 'qa'
                        ? 'bg-amber-50 text-amber-800 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    仅疑点 ({qaCount})
                  </button>
                </div>
                <span className="text-[10.5px] text-slate-400">
                  点击条目定位视频与波形
                </span>
              </div>

              <div className="min-h-0 flex-1 divide-y divide-slate-100 overflow-y-auto bg-white">
                {displayedCues.map((cue) => {
                  const isSel = selectedCue?.id === cue.id;
                  const isCuePlaying = isTimelinePlaying && playingCueId === cue.id;
                  const hasWarn = Boolean(cue.qa && cue.qa.severity !== 'ok');
                  return (
                    <button
                      key={cue.id}
                      ref={(el) => {
                        if (el) {
                          cueRowElMapRef.current.set(cue.id, el);
                        } else {
                          cueRowElMapRef.current.delete(cue.id);
                        }
                      }}
                      type="button"
                      onClick={() => onSelectCue(project.id, cue.id)}
                      className={`w-full px-3 py-2 text-left transition-colors ${
                        isCuePlaying
                          ? 'bg-blue-100/80 ring-1 ring-inset ring-blue-300'
                          : isSel
                            ? 'bg-blue-50/90'
                            : hasWarn
                              ? 'bg-amber-50/40 hover:bg-amber-50'
                              : 'hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 text-[10.5px]">
                        <span
                          className={`font-mono-tabular font-semibold ${
                            isCuePlaying || isSel ? 'text-blue-700' : 'text-slate-500'
                          }`}
                        >
                          {isCuePlaying ? '▶ ' : isSel ? '▸ ' : ''}#{cue.index} · {formatSrtTime(cue.startMs)} →{' '}
                          {formatSrtTime(cue.endMs)}
                        </span>
                        <div className="flex items-center gap-1 shrink-0">
                          {isCuePlaying && (
                            <span className="inline-flex items-center gap-0.5 rounded bg-blue-600 px-1 py-0.2 text-[9.5px] font-medium text-white">
                              <Volume2 className="h-2.5 w-2.5" />
                              朗读中
                            </span>
                          )}
                          {hasWarn && cue.qa?.flags[0] && (
                            <span className="rounded bg-amber-100 px-1 py-0.2 text-[9.5px] font-medium text-amber-800">
                              {qaFlagLabel(cue.qa.flags[0])}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="font-myanmar mt-0.5 line-clamp-2 text-xs text-slate-900">
                        {cue.text}
                      </div>
                    </button>
                  );
                })}
                {displayedCues.length === 0 && (
                  <div className="py-8 text-center text-xs text-slate-400">
                    当前筛选下暂无疑点字幕
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
