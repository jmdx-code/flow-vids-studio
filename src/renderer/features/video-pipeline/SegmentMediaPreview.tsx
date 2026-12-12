import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  ExternalLink,
  Film,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Scissors,
  Sparkles,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { SegmentAudioAnalysisResponse } from '../../../shared/api-contract';
import type { VideoSegment, VideoSegmentPatch } from '../../../shared/types';
import { isTextEditingTarget } from '../../lib/keyboard';

export interface SegmentMediaPlaybackControls {
  togglePlay: () => void;
  pause: () => void;
  hasVideo: boolean;
}

interface SegmentMediaPreviewProps {
  projectId: string;
  segment: VideoSegment;
  videoUrl: string;
  playTriggerSeq: number;
  isBusy: boolean;
  onFetchAudioAnalysis: (
    projectId: string,
    segmentId: string,
  ) => Promise<SegmentAudioAnalysisResponse | null>;
  onPatchSegment: (
    projectId: string,
    segmentId: string,
    patch: VideoSegmentPatch,
  ) => Promise<void>;
  onOpenPath: (targetPath: string) => Promise<void>;
  onRegisterSegmentControls?: (controls: SegmentMediaPlaybackControls | null) => void;
  onSegmentPlaybackInteract?: () => void;
  onPlayStarted?: () => void;
}

function fmtSec(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0.00s';
  return `${(ms / 1000).toFixed(2)}s`;
}

export function SegmentMediaPreview({
  projectId,
  segment,
  videoUrl,
  playTriggerSeq,
  isBusy,
  onFetchAudioAnalysis,
  onPatchSegment,
  onOpenPath,
  onRegisterSegmentControls,
  onSegmentPlaybackInteract,
  onPlayStarted,
}: SegmentMediaPreviewProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastHandledPlaySeqRef = useRef<number>(playTriggerSeq);

  const [analysis, setAnalysis] = useState<SegmentAudioAnalysisResponse | null>(null);
  const [loadingAnalysis, setLoadingAnalysis] = useState(false);
  const [videoDurationMs, setVideoDurationMs] = useState<number>(
    segment.actualDurationMs ?? segment.targetDurationSec * 1000,
  );
  const [currentMs, setCurrentMs] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [playTrimmedOnly, setPlayTrimmedOnly] = useState(true);
  const [dragMode, setDragMode] = useState<'start' | 'end' | 'scrub' | null>(null);

  const totalDurationMs = useMemo(() => {
    return Math.max(
      200,
      Math.round(
        analysis?.durationMs ??
          videoDurationMs ??
          segment.actualDurationMs ??
          segment.targetDurationSec * 1000,
      ),
    );
  }, [analysis?.durationMs, videoDurationMs, segment.actualDurationMs, segment.targetDurationSec]);

  const savedStartMs = useMemo(
    () => Math.max(0, Math.min(totalDurationMs - 200, Math.round(segment.trimStartMs ?? 0))),
    [segment.trimStartMs, totalDurationMs],
  );
  const savedEndMs = useMemo(
    () =>
      Math.max(
        savedStartMs + 200,
        Math.min(totalDurationMs, Math.round(segment.trimEndMs ?? totalDurationMs)),
      ),
    [segment.trimEndMs, savedStartMs, totalDurationMs],
  );

  const [draftStartMs, setDraftStartMs] = useState(savedStartMs);
  const [draftEndMs, setDraftEndMs] = useState(savedEndMs);

  useEffect(() => {
    if (!dragMode) {
      setDraftStartMs(savedStartMs);
      setDraftEndMs(savedEndMs);
    }
  }, [savedStartMs, savedEndMs, dragMode, segment.id]);

  // Reset player state & load waveform + silence analysis when switching segment / clip
  useEffect(() => {
    setIsPlaying(false);
    setCurrentMs(savedStartMs);
    setVideoDurationMs(segment.actualDurationMs ?? segment.targetDurationSec * 1000);

    if (!segment.videoPath) {
      setAnalysis(null);
      return;
    }

    let cancelled = false;
    setLoadingAnalysis(true);
    void onFetchAudioAnalysis(projectId, segment.id)
      .then((res) => {
        if (!cancelled) {
          setAnalysis(res);
          if (res?.durationMs && res.durationMs > 0) {
            setVideoDurationMs(res.durationMs);
          }
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingAnalysis(false);
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, segment.id, segment.videoPath]);

  // Handle explicit "试看" row trigger from left table
  useEffect(() => {
    if (playTriggerSeq === lastHandledPlaySeqRef.current) return;
    lastHandledPlaySeqRef.current = playTriggerSeq;
    const vid = videoRef.current;
    if (!vid || !segment.videoPath) return;
    vid.currentTime = (playTrimmedOnly ? draftStartMs : 0) / 1000;
    setCurrentMs(playTrimmedOnly ? draftStartMs : 0);
    void vid.play().catch(() => undefined);
  }, [playTriggerSeq, segment.videoPath, playTrimmedOnly, draftStartMs]);

  const togglePlay = useCallback(() => {
    onSegmentPlaybackInteract?.();
    const vid = videoRef.current;
    if (!vid) return;
    if (!vid.paused && !vid.ended) {
      vid.pause();
      return;
    }
    const startSec = (playTrimmedOnly ? draftStartMs : 0) / 1000;
    const endSec = (playTrimmedOnly ? draftEndMs : totalDurationMs) / 1000;
    if (vid.currentTime < startSec || vid.currentTime >= endSec - 0.03) {
      vid.currentTime = startSec;
      setCurrentMs(Math.round(startSec * 1000));
    }
    void vid.play().catch(() => undefined);
  }, [onSegmentPlaybackInteract, playTrimmedOnly, draftStartMs, draftEndMs, totalDurationMs]);

  const pauseSegment = useCallback(() => {
    const vid = videoRef.current;
    if (vid && !vid.paused) {
      vid.pause();
    }
  }, []);

  useEffect(() => {
    if (!onRegisterSegmentControls) return;
    onRegisterSegmentControls({
      togglePlay,
      pause: pauseSegment,
      hasVideo: Boolean(segment.videoPath && videoUrl),
    });
    return () => {
      onRegisterSegmentControls(null);
    };
  }, [onRegisterSegmentControls, togglePlay, pauseSegment, segment.videoPath, videoUrl]);

  // Smooth RAF playhead sync + clip boundary stop when playing trimmed window
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;
    const tick = () => {
      const vid = videoRef.current;
      if (vid) {
        const ms = Math.round(vid.currentTime * 1000);
        setCurrentMs(ms);
        if (playTrimmedOnly && ms >= draftEndMs) {
          vid.pause();
          vid.currentTime = draftStartMs / 1000;
          setCurrentMs(draftStartMs);
          setIsPlaying(false);
          return;
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlaying, playTrimmedOnly, draftStartMs, draftEndMs]);

  // Paint waveform canvas + trim handles + playhead
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(200, Math.round(rect.width || 320));
    const cssH = Math.max(44, Math.round(rect.height || 52));
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssW, cssH);

    // Darkroom base
    ctx.fillStyle = '#0F172A';
    ctx.fillRect(0, 0, cssW, cssH);

    const midY = cssH / 2;
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.2)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(cssW, midY);
    ctx.stroke();

    const startX = (draftStartMs / totalDurationMs) * cssW;
    const endX = (draftEndMs / totalDurationMs) * cssW;

    // Peaks bars
    const peaks = analysis?.peaks ?? [];
    if (peaks.length > 0) {
      const barCount = Math.min(cssW, peaks.length);
      const step = peaks.length / barCount;
      for (let i = 0; i < barCount; i++) {
        const startIdx = Math.floor(i * step);
        const endIdx = Math.max(startIdx + 1, Math.floor((i + 1) * step));
        let maxP = 0;
        for (let k = startIdx; k < endIdx && k < peaks.length; k++) {
          if ((peaks[k] ?? 0) > maxP) maxP = peaks[k] ?? 0;
        }
        const x = (i / barCount) * cssW;
        const h = Math.max(2, maxP * (cssH - 10));
        const inKeptWindow = x >= startX && x <= endX;
        ctx.fillStyle = inKeptWindow ? '#60A5FA' : 'rgba(100, 116, 139, 0.45)';
        ctx.fillRect(x, midY - h / 2, Math.max(1.2, cssW / barCount - 0.5), h);
      }
    }

    // Dim trimmed-off head & tail regions
    ctx.fillStyle = 'rgba(2, 6, 23, 0.58)';
    if (startX > 0) ctx.fillRect(0, 0, startX, cssH);
    if (endX < cssW) ctx.fillRect(endX, 0, cssW - endX, cssH);

    // Subtle green markers showing auto-detected speech onset & offset
    if (analysis?.silence?.hasSpeech) {
      const onsetX = (analysis.silence.speechOnsetMs / totalDurationMs) * cssW;
      const offsetX = (analysis.silence.speechOffsetMs / totalDurationMs) * cssW;
      ctx.strokeStyle = 'rgba(52, 211, 153, 0.55)';
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(onsetX, 0);
      ctx.lineTo(onsetX, cssH);
      ctx.moveTo(offsetX, 0);
      ctx.lineTo(offsetX, cssH);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // In (Start) Handle
    ctx.fillStyle = '#22C55E';
    ctx.fillRect(startX - 1.5, 0, 3, cssH);
    ctx.fillRect(startX, 0, 8, 10);

    // Out (End) Handle
    ctx.fillStyle = '#F97316';
    ctx.fillRect(endX - 1.5, 0, 3, cssH);
    ctx.fillRect(Math.max(0, endX - 8), 0, 8, 10);

    // Yellow Playhead with top grab triangle
    const playX = Math.max(0, Math.min(cssW, (currentMs / totalDurationMs) * cssW));
    ctx.fillStyle = '#FACC15';
    ctx.fillRect(playX - 1, 0, 2, cssH);
    ctx.beginPath();
    ctx.moveTo(playX - 5, 0);
    ctx.lineTo(playX + 5, 0);
    ctx.lineTo(playX, 7);
    ctx.closePath();
    ctx.fill();

    ctx.restore();
  }, [analysis, draftStartMs, draftEndMs, currentMs, totalDurationMs]);

  const commitTrim = useCallback(
    async (
      nextStart: number | null,
      nextEnd: number | null,
      autoTrimSilence?: boolean,
    ) => {
      await onPatchSegment(projectId, segment.id, {
        trimStartMs: nextStart,
        trimEndMs: nextEnd,
        ...(autoTrimSilence !== undefined ? { autoTrimSilence } : {}),
      });
    },
    [onPatchSegment, projectId, segment.id],
  );

  const handleCanvasMouseDown = (e: ReactMouseEvent<HTMLCanvasElement>) => {
    if (
      document.activeElement instanceof HTMLElement &&
      !isTextEditingTarget(document.activeElement)
    ) {
      document.activeElement.blur();
    }
    onSegmentPlaybackInteract?.();
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const xToMs = (clientX: number) =>
      Math.max(0, Math.min(totalDurationMs, Math.round(((clientX - rect.left) / rect.width) * totalDurationMs)));

    const clickX = e.clientX - rect.left;
    const startX = (draftStartMs / totalDurationMs) * rect.width;
    const endX = (draftEndMs / totalDurationMs) * rect.width;

    let mode: 'start' | 'end' | 'scrub' = 'scrub';
    if (Math.abs(clickX - startX) <= 10) {
      mode = 'start';
    } else if (Math.abs(clickX - endX) <= 10) {
      mode = 'end';
    }
    setDragMode(mode);

    let latestStart = draftStartMs;
    let latestEnd = draftEndMs;

    const applyAtClientX = (clientX: number) => {
      const ms = xToMs(clientX);
      if (mode === 'start') {
        latestStart = Math.max(0, Math.min(latestEnd - 250, ms));
        setDraftStartMs(latestStart);
        setCurrentMs(latestStart);
        if (videoRef.current) videoRef.current.currentTime = latestStart / 1000;
      } else if (mode === 'end') {
        latestEnd = Math.min(totalDurationMs, Math.max(latestStart + 250, ms));
        setDraftEndMs(latestEnd);
        setCurrentMs(latestEnd);
        if (videoRef.current) videoRef.current.currentTime = latestEnd / 1000;
      } else {
        setCurrentMs(ms);
        if (videoRef.current) videoRef.current.currentTime = ms / 1000;
      }
    };

    applyAtClientX(e.clientX);

    const onMove = (ev: globalThis.MouseEvent) => applyAtClientX(ev.clientX);
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      setDragMode(null);
      if (mode === 'start' || mode === 'end') {
        void commitTrim(latestStart, latestEnd, false);
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  if (!segment.videoPath || !videoUrl) {
    return (
      <div
        data-testid="segment-preview-empty"
        className="flex h-24 items-center justify-center gap-2 rounded-md border border-dashed border-slate-300 bg-[#14181F]/95 px-3 text-center text-[11px] text-slate-300"
      >
        <Film className="h-4 w-4 shrink-0 text-slate-400" />
        <span>尚未生成视频片段；生成完成后可在此直接内嵌预览声画与裁剪首尾静音</span>
      </div>
    );
  }

  const keptMs = Math.max(0, draftEndMs - draftStartMs);
  const hasActiveTrim = draftStartMs > 20 || totalDurationMs - draftEndMs > 20;

  return (
    <div
      data-testid="segment-media-preview"
      className="space-y-1.5 rounded-md border border-slate-300 bg-[#0F172A] p-2 text-slate-100"
    >
      {/* Video Player Viewport (aspect-preserving vertical/horizontal container) */}
      <div className="relative flex h-[196px] items-center justify-center overflow-hidden rounded bg-black">
        <video
          ref={videoRef}
          data-testid="segment-preview-video"
          src={videoUrl}
          playsInline
          muted={muted}
          preload="metadata"
          onClick={togglePlay}
          onLoadedMetadata={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d) && d > 0) {
              setVideoDurationMs(Math.round(d * 1000));
            }
          }}
          onPlay={() => {
            setIsPlaying(true);
            onPlayStarted?.();
          }}
          onPause={() => setIsPlaying(false)}
          onEnded={() => setIsPlaying(false)}
          className="h-full w-full cursor-pointer object-contain"
        />

        {/* Compact Telemetry Badge */}
        <div className="font-mono-tabular pointer-events-none absolute bottom-1.5 left-1.5 rounded bg-black/75 px-1.5 py-0.5 text-[10px] text-slate-200 backdrop-blur-sm">
          {fmtSec(currentMs)} / {fmtSec(totalDurationMs)}
          {hasActiveTrim && (
            <span className="ml-1.5 text-emerald-400">→ 有效 {fmtSec(keptMs)}</span>
          )}
        </div>

        {/* Play/Pause Center Hint when Paused */}
        {!isPlaying && (
          <button
            type="button"
            onClick={togglePlay}
            aria-label="播放片段视频"
            className="absolute right-1.5 bottom-1.5 flex h-6 items-center gap-1 rounded bg-blue-600/90 px-2 text-[10.5px] font-medium text-white shadow hover:bg-blue-500"
          >
            <Play className="h-3 w-3 fill-current" />
            <span>试看</span>
          </button>
        )}
      </div>

      {/* Transport & Trim Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-1 text-[10.5px]">
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="segment-preview-play-btn"
            onClick={togglePlay}
            title="播放 / 暂停片段 (Space)"
            className="inline-flex h-6 items-center gap-1 rounded bg-slate-800 px-2 font-medium text-white hover:bg-slate-700"
          >
            {isPlaying ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3 fill-current" />}
            <span>{isPlaying ? '暂停' : '播放'}</span>
          </button>

          <button
            type="button"
            onClick={() => setPlayTrimmedOnly((v) => !v)}
            title="开启后试看仅播放绿色起点到橙色终点之间的有效保留区间"
            className={`inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded border px-1.5 font-medium ${
              playTrimmedOnly
                ? 'border-blue-500/70 bg-blue-500/20 text-blue-200'
                : 'border-slate-700 bg-slate-800 text-slate-300'
            }`}
          >
            <span>仅播有效段</span>
          </button>

          <button
            type="button"
            onClick={() => setMuted((m) => !m)}
            title={muted ? '取消静音' : '静音预览'}
            className="flex h-6 w-6 items-center justify-center rounded bg-slate-800 text-slate-300 hover:bg-slate-700 hover:text-white"
          >
            {muted ? <VolumeX className="h-3 w-3" /> : <Volume2 className="h-3 w-3" />}
          </button>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={isBusy || loadingAnalysis}
            onClick={() => {
              setLoadingAnalysis(true);
              void onFetchAudioAnalysis(projectId, segment.id)
                .then((res) => {
                  if (res) {
                    setAnalysis(res);
                    if (res.durationMs > 0) setVideoDurationMs(res.durationMs);
                  }
                })
                .finally(() => setLoadingAnalysis(false));
            }}
            title="重新分析人声与首尾静音区间"
            className="inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded border border-slate-700 bg-slate-800 px-1.5 font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            <Scissors className="h-3 w-3 text-emerald-400" />
            <span>检测静音</span>
          </button>
          {analysis?.silence?.hasSpeech && (
            <button
              type="button"
              data-testid="segment-apply-auto-silence-btn"
              disabled={isBusy}
              onClick={() =>
                void commitTrim(analysis.silence.trimStartMs, analysis.silence.trimEndMs, true)
              }
              title={`建议裁剪：起点 ${fmtSec(analysis.silence.trimStartMs)} · 终点 ${fmtSec(analysis.silence.trimEndMs)}（保留气口）`}
              className="inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded border border-emerald-500/50 bg-emerald-500/15 px-1.5 font-medium text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50"
            >
              <Sparkles className="h-3 w-3" />
              <span>去静音</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void onOpenPath(segment.videoPath!)}
            title="用系统默认播放器打开"
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded bg-slate-800 text-slate-300 hover:bg-slate-700 hover:text-white"
          >
            <ExternalLink className="h-3 w-3" />
          </button>
        </div>
      </div>

      {/* Interactive Audio Waveform & Trim Handles */}
      <div className="relative">
        <canvas
          ref={canvasRef}
          data-testid="segment-waveform-canvas"
          onMouseDown={handleCanvasMouseDown}
          title="拖拽绿色起点/橙色终点裁剪首尾空白，点击波纹跳转播放进度"
          className="h-12 w-full cursor-ew-resize rounded border border-slate-700"
        />
        {loadingAnalysis && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-slate-950/50 text-[10px] text-slate-300">
            <Loader2 className="mr-1 h-3 w-3 animate-spin" />
            <span>分析音频波形与静音区间...</span>
          </div>
        )}
      </div>

      {/* Manual Trim Fine-Tuning Strip */}
      <div className="font-mono-tabular flex flex-wrap items-center justify-between gap-1 text-[10.5px] text-slate-300">
        <div className="flex items-center gap-1">
          <span className="text-emerald-400">起点 {fmtSec(draftStartMs)}</span>
          <button
            type="button"
            disabled={isBusy}
            onClick={() => {
              const s = Math.max(0, Math.min(draftEndMs - 250, currentMs));
              setDraftStartMs(s);
              void commitTrim(s, draftEndMs, false);
            }}
            className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 text-[10px] hover:bg-slate-700"
          >
            设为当前
          </button>
          <button
            type="button"
            disabled={isBusy}
            onClick={() => {
              const s = Math.max(0, draftStartMs - 50);
              setDraftStartMs(s);
              void commitTrim(s, draftEndMs, false);
            }}
            className="rounded bg-slate-800 px-1 py-0.5 hover:bg-slate-700"
          >
            -50ms
          </button>
          <button
            type="button"
            disabled={isBusy}
            onClick={() => {
              const s = Math.min(draftEndMs - 250, draftStartMs + 50);
              setDraftStartMs(s);
              void commitTrim(s, draftEndMs, false);
            }}
            className="rounded bg-slate-800 px-1 py-0.5 hover:bg-slate-700"
          >
            +50ms
          </button>
        </div>

        <div className="flex items-center gap-1">
          <span className="text-orange-400">终点 {fmtSec(draftEndMs)}</span>
          <button
            type="button"
            disabled={isBusy}
            onClick={() => {
              const e = Math.min(totalDurationMs, Math.max(draftStartMs + 250, currentMs));
              setDraftEndMs(e);
              void commitTrim(draftStartMs, e, false);
            }}
            className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 text-[10px] hover:bg-slate-700"
          >
            设为当前
          </button>
          <button
            type="button"
            disabled={isBusy}
            onClick={() => {
              const e = Math.max(draftStartMs + 250, draftEndMs - 50);
              setDraftEndMs(e);
              void commitTrim(draftStartMs, e, false);
            }}
            className="rounded bg-slate-800 px-1 py-0.5 hover:bg-slate-700"
          >
            -50ms
          </button>
          <button
            type="button"
            disabled={isBusy}
            onClick={() => {
              const e = Math.min(totalDurationMs, draftEndMs + 50);
              setDraftEndMs(e);
              void commitTrim(draftStartMs, e, false);
            }}
            className="rounded bg-slate-800 px-1 py-0.5 hover:bg-slate-700"
          >
            +50ms
          </button>
          {hasActiveTrim && (
            <button
              type="button"
              data-testid="segment-reset-trim-btn"
              disabled={isBusy}
              onClick={() => {
                setDraftStartMs(0);
                setDraftEndMs(totalDurationMs);
                void commitTrim(0, totalDurationMs, false);
              }}
              title="恢复未裁剪原始片段长度"
              className="ml-0.5 inline-flex items-center gap-0.5 rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300 hover:bg-slate-700 hover:text-white"
            >
              <RotateCcw className="h-2.5 w-2.5" />
              <span>恢复完整</span>
            </button>
          )}
        </div>
      </div>

      {analysis?.silence && (
        <div className="flex items-center justify-between border-t border-slate-800 pt-1 text-[10px] text-slate-400">
          <span className="inline-flex items-center gap-1">
            <Scissors className="h-2.5 w-2.5 text-emerald-400" />
            {analysis.silence.hasSpeech
              ? `检测人声区间 ${fmtSec(analysis.silence.speechOnsetMs)} ~ ${fmtSec(analysis.silence.speechOffsetMs)}（首空 ${fmtSec(analysis.silence.trimmedHeadMs)} / 尾空 ${fmtSec(analysis.silence.trimmedTailMs)}）`
              : '未检测到明显人声起伏'}
          </span>
        </div>
      )}
    </div>
  );
}
