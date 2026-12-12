import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { Pause, Play, Repeat, ZoomIn, ZoomOut } from 'lucide-react';
import { clampCueMove, clampCueResize } from '../../shared/natural-sort';
import type { SubtitleCue, WaveformPeaksPayload } from '../../shared/types';
import { isTextEditingTarget } from '../lib/keyboard';

export interface WaveformLaneProps {
  /** Unique timeline owner id (SubtitleBatchRow.id or VideoProject.id) */
  itemId: string;
  /** Row/project index for testids and placeholder wave seed */
  itemIndex: number;
  cues: SubtitleCue[];
  durationMs: number | null;
  hasMedia: boolean;
  isProcessing?: boolean;
  processingProgress?: number;
  processingStageLabel?: string;
  locked?: boolean;
  emptyPlaceholderText?: string;
  isActive: boolean;
  isPlaying: boolean;
  playheadMs: number;
  selectedCueId: string | null;
  loopCue: boolean;
  playbackRate: 0.75 | 1.0 | 1.25;
  minGapMs: number;
  waveform?: WaveformPeaksPayload;
  onTogglePlay: (itemId: string) => void;
  onToggleLoopCue: () => void;
  onChangePlaybackRate: (rate: 0.75 | 1.0 | 1.25) => void;
  onSelectCue: (itemId: string, cueId: string) => void;
  onSeekMs: (itemId: string, ms: number) => void;
  onUpdateCues: (
    itemId: string,
    cues: SubtitleCue[],
    options?: { recordUndo?: boolean; prevSnapshot?: SubtitleCue[] },
  ) => void;
}

type DragMode =
  | {
      kind: 'none';
    }
  | {
      kind: 'playhead';
      startClientX: number;
      initialPlayheadMs: number;
      moved: boolean;
    }
  | {
      kind: 'move' | 'start' | 'end';
      cueIndex: number;
      startClientX: number;
      initialCueStartMs: number;
      initialCueEndMs: number;
      initialCues: SubtitleCue[];
      latestCues: SubtitleCue[];
      moved: boolean;
    };

const ZOOM_PRESETS = [50, 75, 100, 150, 200, 300, 400] as const;
const BASE_VISIBLE_WINDOW_MS = 12_000;
const RULER_HEIGHT_PX = 20;

function formatDurationClock(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) {
    return '--:--.---';
  }
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3_600_000);
  const remAfterHours = safe % 3_600_000;
  const minutes = Math.floor(remAfterHours / 60_000);
  const remAfterMinutes = remAfterHours % 60_000;
  const seconds = Math.floor(remAfterMinutes / 1000);
  const millis = remAfterMinutes % 1000;

  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

function formatShortSeconds(ms: number): string {
  if (!Number.isFinite(ms)) return '0.000s';
  return `${(Math.max(0, ms) / 1000).toFixed(3)}s`;
}

function formatRulerTime(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const mins = Math.floor(safe / 60_000);
  const secs = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

export function WaveformLane({
  itemId,
  itemIndex,
  cues,
  durationMs,
  hasMedia,
  isProcessing = false,
  processingProgress = 0,
  processingStageLabel,
  locked = false,
  emptyPlaceholderText = '等待关联音视频文件后生成离线波形',
  isActive,
  isPlaying,
  playheadMs,
  selectedCueId,
  loopCue,
  playbackRate,
  minGapMs,
  waveform,
  onTogglePlay,
  onToggleLoopCue,
  onChangePlaybackRate,
  onSelectCue,
  onSeekMs,
  onUpdateCues,
}: WaveformLaneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [canvasSize, setCanvasSize] = useState({ width: 520, height: 112 });
  const [zoomPct, setZoomPct] = useState<number>(100);
  const [viewStartMs, setViewStartMs] = useState<number>(0);
  const [hoverCursor, setHoverCursor] = useState<
    'default' | 'ew-resize' | 'grab' | 'grabbing'
  >('default');

  const dragRef = useRef<DragMode>({ kind: 'none' });
  const [playheadHovered, setPlayheadHovered] = useState(false);
  const [playheadDragging, setPlayheadDragging] = useState(false);

  const totalDurationMs = useMemo(() => {
    const lastCueEnd =
      cues.length > 0 ? (cues[cues.length - 1]?.endMs ?? 0) : 0;
    return Math.max(
      durationMs ?? 0,
      waveform?.durationMs ?? 0,
      lastCueEnd + 1000,
      10_000,
    );
  }, [durationMs, cues, waveform?.durationMs]);

  const visibleWindowMs = useMemo(() => {
    const scaled = Math.round((BASE_VISIBLE_WINDOW_MS * 100) / zoomPct);
    return Math.min(Math.max(2000, scaled), Math.max(totalDurationMs, 2000));
  }, [zoomPct, totalDurationMs]);

  const maxViewStartMs = Math.max(0, totalDurationMs - visibleWindowMs);
  const clampedViewStartMs = Math.min(Math.max(0, viewStartMs), maxViewStartMs);

  const viewStartRef = useRef(clampedViewStartMs);
  viewStartRef.current = clampedViewStartMs;
  const visibleWindowRef = useRef(visibleWindowMs);
  visibleWindowRef.current = visibleWindowMs;
  const maxViewStartRef = useRef(maxViewStartMs);
  maxViewStartRef.current = maxViewStartMs;
  const lastFollowedCueIdRef = useRef<string | null>(null);
  const lastPlayheadRef = useRef<number>(playheadMs);

  // Follow newly selected cue only when selection changes (never fight manual Shift+Wheel panning)
  useEffect(() => {
    if (!isActive) {
      lastFollowedCueIdRef.current = null;
      return;
    }
    if (isPlaying || dragRef.current.kind !== 'none') return;
    if (!selectedCueId || selectedCueId === lastFollowedCueIdRef.current) return;

    lastFollowedCueIdRef.current = selectedCueId;
    const cue = cues.find((c) => c.id === selectedCueId);
    if (!cue) return;

    const curStart = viewStartRef.current;
    const visMs = visibleWindowRef.current;
    const maxStart = maxViewStartRef.current;

    if (cue.endMs < curStart) {
      setViewStartMs(Math.max(0, cue.startMs - visMs * 0.15));
    } else if (cue.startMs > curStart + visMs) {
      setViewStartMs(Math.min(maxStart, cue.startMs - visMs * 0.25));
    }
  }, [isActive, selectedCueId, isPlaying, cues]);

  // Auto-page timeline during playback without fighting manual horizontal scroll
  useEffect(() => {
    const prevPlayhead = lastPlayheadRef.current;
    lastPlayheadRef.current = playheadMs;

    if (!isActive || dragRef.current.kind !== 'none') return;
    if (!isPlaying) return;

    const curStart = viewStartRef.current;
    const visMs = visibleWindowRef.current;
    const maxStart = maxViewStartRef.current;
    const wasInView = prevPlayhead >= curStart && prevPlayhead <= curStart + visMs;
    const jumped = Math.abs(playheadMs - prevPlayhead) > 350;

    if (playheadMs < curStart && (jumped || !wasInView)) {
      setViewStartMs(Math.max(0, playheadMs - visMs * 0.15));
    } else if (playheadMs > curStart + visMs * 0.92 && (wasInView || jumped)) {
      setViewStartMs(Math.min(maxStart, playheadMs - visMs * 0.2));
    }
  }, [isActive, isPlaying, playheadMs]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setCanvasSize({
          width: Math.floor(rect.width),
          height: Math.floor(rect.height),
        });
      }
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const msToX = useCallback(
    (ms: number) => ((ms - clampedViewStartMs) / visibleWindowMs) * canvasSize.width,
    [clampedViewStartMs, visibleWindowMs, canvasSize.width],
  );

  const xToMs = useCallback(
    (x: number) => clampedViewStartMs + (x / canvasSize.width) * visibleWindowMs,
    [clampedViewStartMs, visibleWindowMs, canvasSize.width],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const width = canvasSize.width;
    const height = canvasSize.height;

    if (
      canvas.width !== Math.floor(width * dpr) ||
      canvas.height !== Math.floor(height * dpr)
    ) {
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
    }

    ctx.save();
    ctx.scale(dpr, dpr);

    // 1. Background (#14181F)
    ctx.fillStyle = '#14181F';
    ctx.fillRect(0, 0, width, height);

    // 2. Top Ruler & Vertical Gridlines
    ctx.fillStyle = '#1A1F29';
    ctx.fillRect(0, 0, width, RULER_HEIGHT_PX);
    ctx.strokeStyle = '#232936';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, RULER_HEIGHT_PX + 0.5);
    ctx.lineTo(width, RULER_HEIGHT_PX + 0.5);
    ctx.stroke();

    const majorStepMs =
      visibleWindowMs > 20_000 ? 5000 : visibleWindowMs > 8000 ? 2000 : 1000;
    const minorStepMs = majorStepMs / 4;
    const viewEndMs = clampedViewStartMs + visibleWindowMs;
    const firstTick = Math.floor(clampedViewStartMs / minorStepMs) * minorStepMs;

    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.textBaseline = 'middle';

    for (let t = firstTick; t <= viewEndMs; t += minorStepMs) {
      if (t < 0) continue;
      const x = Math.round(msToX(t)) + 0.5;
      const isMajor = Math.abs(t % majorStepMs) < 1;
      ctx.strokeStyle = isMajor ? '#283040' : '#1D232E';
      ctx.beginPath();
      ctx.moveTo(x, isMajor ? 0 : RULER_HEIGHT_PX - 5);
      ctx.lineTo(x, height);
      ctx.stroke();

      if (isMajor) {
        ctx.fillStyle = '#94A3B8';
        ctx.fillText(formatRulerTime(t), x + 4, RULER_HEIGHT_PX / 2);
      }
    }

    const laneTop = RULER_HEIGHT_PX + 2;
    const laneHeight = Math.max(24, height - laneTop - 4);
    const centerY = laneTop + laneHeight / 2;

    // Center baseline
    ctx.strokeStyle = '#1E2532';
    ctx.beginPath();
    ctx.moveTo(0, Math.round(centerY) + 0.5);
    ctx.lineTo(width, Math.round(centerY) + 0.5);
    ctx.stroke();

    // 3. VAD Speech Islands Strip
    if (waveform?.vadIslands && waveform.vadIslands.length > 0) {
      ctx.fillStyle = 'rgba(34, 197, 94, 0.14)';
      for (const island of waveform.vadIslands) {
        if (island.endMs < clampedViewStartMs || island.startMs > viewEndMs) {
          continue;
        }
        const x1 = Math.max(0, msToX(island.startMs));
        const x2 = Math.min(width, msToX(island.endMs));
        if (x2 > x1) {
          ctx.fillRect(x1, laneTop, x2 - x1, 5);
        }
      }
    }

    // 4. Waveform Amplitude Peaks (#84CC16 / selected #EF4444)
    if (waveform && waveform.peaks.length > 0) {
      const peaks = waveform.peaks;
      const pps = waveform.peaksPerSecond;
      const maxBarHalfH = laneHeight * 0.42;
      const stepPx = Math.max(1.5, width / 260);

      for (let px = 0; px < width; px += stepPx) {
        const tMs = xToMs(px);
        const tEndMs = xToMs(px + stepPx);
        const iStart = Math.max(0, Math.floor((tMs / 1000) * pps));
        const iEnd = Math.min(
          peaks.length - 1,
          Math.ceil((tEndMs / 1000) * pps),
        );
        let peakVal = 0;
        for (let idx = iStart; idx <= iEnd; idx++) {
          const val = peaks[idx] ?? 0;
          if (val > peakVal) peakVal = val;
        }
        const barH = Math.max(2, peakVal * maxBarHalfH);
        const insideSelectedCue = cues.some(
          (c) =>
            c.id === selectedCueId &&
            isActive &&
            tMs >= c.startMs &&
            tMs <= c.endMs,
        );
        ctx.fillStyle = insideSelectedCue
          ? 'rgba(239, 68, 68, 0.85)'
          : 'rgba(132, 204, 22, 0.85)';
        ctx.fillRect(px, centerY - barH, Math.max(1, stepPx - 0.8), barH * 2);
      }
    } else if (hasMedia) {
      ctx.fillStyle = 'rgba(132, 204, 22, 0.22)';
      for (let px = 8; px < width - 8; px += 6) {
        const wave = Math.sin(px * 0.08 + itemIndex) * 0.5 + 0.5;
        const h = 4 + wave * 12;
        ctx.fillRect(px, centerY - h, 2, h * 2);
      }
    }

    // 5. Subtitle Cue Overlay Blocks
    for (const cue of cues) {
      if (cue.endMs < clampedViewStartMs || cue.startMs > viewEndMs) {
        continue;
      }

      const x1 = msToX(cue.startMs);
      const x2 = msToX(cue.endMs);
      const blockW = Math.max(4, x2 - x1);
      const isSelected = isActive && cue.id === selectedCueId;
      const hasQaWarn = Boolean(cue.qa && cue.qa.severity !== 'ok');

      if (isSelected) {
        ctx.fillStyle = 'rgba(239, 68, 68, 0.22)';
      } else if (hasQaWarn) {
        ctx.fillStyle = 'rgba(245, 158, 11, 0.16)';
      } else {
        ctx.fillStyle = 'rgba(37, 99, 235, 0.13)';
      }
      ctx.fillRect(x1, laneTop, blockW, laneHeight);

      ctx.strokeStyle = isSelected
        ? 'rgba(239, 68, 68, 0.8)'
        : hasQaWarn
          ? 'rgba(245, 158, 11, 0.7)'
          : 'rgba(148, 163, 184, 0.28)';
      ctx.lineWidth = 1;
      ctx.strokeRect(
        x1 + 0.5,
        laneTop + 0.5,
        Math.max(1, blockW - 1),
        laneHeight - 1,
      );

      // Left Start Handle: solid emerald (#22C55E)
      ctx.strokeStyle = '#22C55E';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(x1 + 1, laneTop);
      ctx.lineTo(x1 + 1, laneTop + laneHeight);
      ctx.stroke();

      // Right End Handle: dashed crimson (#EF4444)
      ctx.save();
      ctx.strokeStyle = '#EF4444';
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(x2 - 1, laneTop);
      ctx.lineTo(x2 - 1, laneTop + laneHeight);
      ctx.stroke();
      ctx.restore();

      if (blockW >= 42) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x1 + 4, laneTop + 1, blockW - 8, Math.max(1, laneHeight - 2));
        ctx.clip();

        const durText = formatShortSeconds(cue.endMs - cue.startMs);
        const headerLabel = hasQaWarn
          ? `#${cue.index} ! ${durText}`
          : `#${cue.index} ${durText}`;

        if (laneHeight < 38) {
          // Ultra-tight lane: single centered line so header and subtitle text never collide vertically
          ctx.font = '10.5px "Noto Sans Myanmar", "Geist", sans-serif';
          ctx.fillStyle = isSelected ? '#FFFFFF' : '#E2E8F0';
          ctx.textBaseline = 'middle';
          ctx.fillText(
            `#${cue.index} ${cue.text}`,
            x1 + 6,
            laneTop + laneHeight / 2,
          );
        } else if (laneHeight < 54) {
          // Compact lane (e.g. 84px..102px row height): tighten header & text sizing to prevent Burmese diacritic overlap
          ctx.font = '600 9px "JetBrains Mono", monospace';
          ctx.fillStyle = isSelected
            ? '#FCA5A5'
            : hasQaWarn
              ? '#FCD34D'
              : '#CBD5E1';
          ctx.textBaseline = 'top';
          ctx.fillText(headerLabel, x1 + 6, laneTop + 2);

          ctx.font = '10px "Noto Sans Myanmar", "Geist", sans-serif';
          ctx.fillStyle = isSelected ? '#FFFFFF' : '#E2E8F0';
          ctx.textBaseline = 'bottom';
          ctx.fillText(cue.text, x1 + 6, laneTop + laneHeight - 2);
        } else {
          ctx.font = '600 10px "JetBrains Mono", monospace';
          ctx.fillStyle = isSelected
            ? '#FCA5A5'
            : hasQaWarn
              ? '#FCD34D'
              : '#CBD5E1';
          ctx.textBaseline = 'top';
          ctx.fillText(headerLabel, x1 + 6, laneTop + 5);

          if (locked && blockW >= 95 && isSelected && laneHeight >= 68) {
            ctx.fillStyle = '#86EFAC';
            ctx.font = '500 9px "Geist", sans-serif';
            ctx.fillText('● 锁定中', x1 + 6, laneTop + 18);
          }

          ctx.font = '12px "Noto Sans Myanmar", "Geist", sans-serif';
          ctx.fillStyle = isSelected ? '#FFFFFF' : '#E2E8F0';
          ctx.textBaseline = 'bottom';
          ctx.fillText(cue.text, x1 + 6, laneTop + laneHeight - 5);
        }

        ctx.restore();
      }
    }

    // 6. Active Playhead Needle (#FACC15) + Prominent Grab Handle in Top Ruler
    if (isActive && playheadMs >= clampedViewStartMs && playheadMs <= viewEndMs) {
      const px = msToX(playheadMs);
      const isHighlighted = playheadHovered || playheadDragging;

      if (isHighlighted) {
        ctx.strokeStyle = 'rgba(250, 204, 21, 0.35)';
        ctx.lineWidth = 6;
        ctx.beginPath();
        ctx.moveTo(px, 0);
        ctx.lineTo(px, height);
        ctx.stroke();
      }

      ctx.strokeStyle = '#FACC15';
      ctx.lineWidth = isHighlighted ? 2 : 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, height);
      ctx.stroke();

      // Top grab handle pill + downward pointer chevron inside ruler (easy to grab & drag)
      ctx.fillStyle = isHighlighted ? '#FEF08A' : '#FACC15';
      ctx.beginPath();
      ctx.moveTo(px - 7, 1);
      ctx.lineTo(px + 7, 1);
      ctx.lineTo(px + 7, 8);
      ctx.lineTo(px, 14);
      ctx.lineTo(px - 7, 8);
      ctx.closePath();
      ctx.fill();
    }

    ctx.restore();
  }, [
    canvasSize,
    clampedViewStartMs,
    visibleWindowMs,
    msToX,
    xToMs,
    waveform,
    cues,
    hasMedia,
    locked,
    itemIndex,
    selectedCueId,
    isActive,
    playheadMs,
    playheadHovered,
    playheadDragging,
  ]);

  const hitTestCueEdges = useCallback(
    (localX: number, localY: number) => {
      if (localY < RULER_HEIGHT_PX) return null;
      const EDGE_TOLERANCE_PX = 6;
      for (let i = 0; i < cues.length; i++) {
        const cue = cues[i];
        if (!cue) continue;
        const x1 = msToX(cue.startMs);
        const x2 = msToX(cue.endMs);
        if (Math.abs(localX - x1) <= EDGE_TOLERANCE_PX) {
          return { cueIndex: i, kind: 'start' as const, cue };
        }
        if (Math.abs(localX - x2) <= EDGE_TOLERANCE_PX) {
          return { cueIndex: i, kind: 'end' as const, cue };
        }
      }
      return null;
    },
    [cues, msToX],
  );

  const hitTestCueBody = useCallback(
    (localX: number, localY: number) => {
      if (localY < RULER_HEIGHT_PX) return null;
      for (let i = 0; i < cues.length; i++) {
        const cue = cues[i];
        if (!cue) continue;
        const x1 = msToX(cue.startMs);
        const x2 = msToX(cue.endMs);
        if (localX > x1 && localX < x2) {
          return { cueIndex: i, kind: 'move' as const, cue };
        }
      }
      return null;
    },
    [cues, msToX],
  );

  const isNearPlayheadHandle = useCallback(
    (localX: number, localY: number): boolean => {
      if (!isActive) return false;
      const playX = msToX(playheadMs);
      const tol = localY <= RULER_HEIGHT_PX + 8 ? 10 : 6;
      return Math.abs(localX - playX) <= tol;
    },
    [isActive, msToX, playheadMs],
  );

  const handleMouseDown = (e: ReactMouseEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    if (
      document.activeElement instanceof HTMLElement &&
      !isTextEditingTarget(document.activeElement)
    ) {
      document.activeElement.blur();
    }
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const localX = e.clientX - rect.left;
    const localY = e.clientY - rect.top;

    // 1. Clicking anywhere in the top ruler or directly on the yellow playhead handle starts playhead scrubbing
    const nearHeadTop =
      localY <= RULER_HEIGHT_PX ||
      (localY <= RULER_HEIGHT_PX + 8 && isNearPlayheadHandle(localX, localY));
    const edgeHit = nearHeadTop ? null : hitTestCueEdges(localX, localY);
    const nearNeedleBody =
      !nearHeadTop && !edgeHit && isNearPlayheadHandle(localX, localY);

    if (nearHeadTop || nearNeedleBody) {
      const targetMs = Math.max(
        0,
        Math.min(totalDurationMs, Math.round(xToMs(localX))),
      );
      dragRef.current = {
        kind: 'playhead',
        startClientX: e.clientX,
        initialPlayheadMs: targetMs,
        moved: false,
      };
      setPlayheadDragging(true);
      setHoverCursor('ew-resize');
      onSeekMs(itemId, targetMs);
      return;
    }

    const hit = edgeHit ?? hitTestCueBody(localX, localY);
    if (!hit) {
      const targetMs = Math.max(
        0,
        Math.min(totalDurationMs, Math.round(xToMs(localX))),
      );
      dragRef.current = {
        kind: 'playhead',
        startClientX: e.clientX,
        initialPlayheadMs: targetMs,
        moved: false,
      };
      setPlayheadDragging(true);
      setHoverCursor('ew-resize');
      onSeekMs(itemId, targetMs);
      return;
    }

    onSelectCue(itemId, hit.cue.id);
    dragRef.current = {
      kind: hit.kind,
      cueIndex: hit.cueIndex,
      startClientX: e.clientX,
      initialCueStartMs: hit.cue.startMs,
      initialCueEndMs: hit.cue.endMs,
      initialCues: cues,
      latestCues: cues,
      moved: false,
    };
    setHoverCursor(hit.kind === 'move' ? 'grabbing' : 'ew-resize');
  };

  useEffect(() => {
    const handleWindowMouseMove = (e: globalThis.MouseEvent) => {
      const drag = dragRef.current;
      if (drag.kind === 'none') return;

      if (drag.kind === 'playhead') {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        const rawLocalX = e.clientX - rect.left;
        const clampedLocalX = Math.max(0, Math.min(rect.width, rawLocalX));

        if (Math.abs(e.clientX - drag.startClientX) >= 2) {
          drag.moved = true;
        }

        // Edge auto-pan when scrubbing close to left/right edge of the visible window
        let currentViewStart = viewStartRef.current;
        const visMs = visibleWindowRef.current;
        const maxStart = maxViewStartRef.current;
        const panEdgePx = 22;
        if (rect.width > 80 && maxStart > 0) {
          if (rawLocalX < panEdgePx && currentViewStart > 0) {
            const panStep = Math.max(60, Math.round(visMs * 0.04));
            currentViewStart = Math.max(0, currentViewStart - panStep);
            viewStartRef.current = currentViewStart;
            setViewStartMs(currentViewStart);
          } else if (rawLocalX > rect.width - panEdgePx && currentViewStart < maxStart) {
            const panStep = Math.max(60, Math.round(visMs * 0.04));
            currentViewStart = Math.min(maxStart, currentViewStart + panStep);
            viewStartRef.current = currentViewStart;
            setViewStartMs(currentViewStart);
          }
        }

        const ratio = rect.width > 0 ? clampedLocalX / rect.width : 0;
        const nextMs = Math.max(
          0,
          Math.min(
            totalDurationMs,
            Math.round(currentViewStart + ratio * visMs),
          ),
        );
        onSeekMs(itemId, nextMs);
        return;
      }

      const deltaPx = e.clientX - drag.startClientX;
      if (Math.abs(deltaPx) >= 2) {
        drag.moved = true;
      }
      if (!drag.moved) return;

      const deltaMs = (deltaPx / Math.max(1, canvasSize.width)) * visibleWindowMs;
      let nextCues: SubtitleCue[];

      if (drag.kind === 'move') {
        nextCues = clampCueMove(
          drag.initialCues,
          drag.cueIndex,
          drag.initialCueStartMs + deltaMs,
          {
            minGapMs,
            maxDurationMs: totalDurationMs,
          },
        );
      } else if (drag.kind === 'start') {
        nextCues = clampCueResize(
          drag.initialCues,
          drag.cueIndex,
          'start',
          drag.initialCueStartMs + deltaMs,
          {
            minDurationMs: 100,
            minGapMs,
            maxDurationMs: totalDurationMs,
            shiftLinked: e.shiftKey,
          },
        );
      } else {
        nextCues = clampCueResize(
          drag.initialCues,
          drag.cueIndex,
          'end',
          drag.initialCueEndMs + deltaMs,
          {
            minDurationMs: 100,
            minGapMs,
            maxDurationMs: totalDurationMs,
            shiftLinked: e.shiftKey,
          },
        );
      }

      drag.latestCues = nextCues;
      onUpdateCues(itemId, nextCues, { recordUndo: false });
    };

    const handleWindowMouseUp = () => {
      const drag = dragRef.current;
      if (drag.kind === 'none') return;
      if (drag.kind === 'playhead') {
        dragRef.current = { kind: 'none' };
        setPlayheadDragging(false);
        setHoverCursor('default');
        return;
      }
      if (drag.moved) {
        onUpdateCues(itemId, drag.latestCues, {
          recordUndo: true,
          prevSnapshot: drag.initialCues,
        });
      }
      dragRef.current = { kind: 'none' };
      setHoverCursor('default');
    };

    window.addEventListener('mousemove', handleWindowMouseMove);
    window.addEventListener('mouseup', handleWindowMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleWindowMouseMove);
      window.removeEventListener('mouseup', handleWindowMouseUp);
    };
  }, [
    canvasSize.width,
    visibleWindowMs,
    minGapMs,
    totalDurationMs,
    onUpdateCues,
    onSeekMs,
    itemId,
  ]);

  const handleMouseMoveCanvas = (e: ReactMouseEvent<HTMLCanvasElement>) => {
    if (dragRef.current.kind !== 'none') return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const localX = e.clientX - rect.left;
    const localY = e.clientY - rect.top;

    const nearHead = isNearPlayheadHandle(localX, localY);
    if (nearHead !== playheadHovered) {
      setPlayheadHovered(nearHead);
    }
    if (localY <= RULER_HEIGHT_PX || nearHead) {
      setHoverCursor('ew-resize');
      return;
    }

    const edgeHit = hitTestCueEdges(localX, localY);
    if (edgeHit) {
      setHoverCursor('ew-resize');
      return;
    }
    const bodyHit = hitTestCueBody(localX, localY);
    if (bodyHit) {
      setHoverCursor('grab');
      return;
    }
    setHoverCursor('default');
  };

  const handleWheelNative = useCallback(
    (e: globalThis.WheelEvent) => {
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        e.preventDefault();
        const rawDelta =
          Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        const panMs =
          (rawDelta / Math.max(1, canvasSize.width)) * visibleWindowMs * 1.4;
        setViewStartMs((prev) => {
          const base = Math.min(maxViewStartRef.current, Math.max(0, prev));
          return Math.min(maxViewStartRef.current, Math.max(0, base + panMs));
        });
        return;
      }

      e.preventDefault();
      const canvas = canvasRef.current;
      const rect = canvas?.getBoundingClientRect();
      const anchorRatio =
        rect && rect.width > 0
          ? Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
          : 0.5;
      const anchorMs = clampedViewStartMs + anchorRatio * visibleWindowMs;

      const factor = e.deltaY < 0 ? 1.18 : 0.85;
      const nextZoom = Math.round(Math.min(400, Math.max(50, zoomPct * factor)));
      const nextVisible = Math.min(
        Math.max(2000, Math.round((BASE_VISIBLE_WINDOW_MS * 100) / nextZoom)),
        Math.max(totalDurationMs, 2000),
      );
      const nextMaxStart = Math.max(0, totalDurationMs - nextVisible);
      setZoomPct(nextZoom);
      setViewStartMs(
        Math.min(nextMaxStart, Math.max(0, anchorMs - anchorRatio * nextVisible)),
      );
    },
    [
      canvasSize.width,
      clampedViewStartMs,
      totalDurationMs,
      visibleWindowMs,
      zoomPct,
    ],
  );

  const handleWheelRef = useRef(handleWheelNative);
  handleWheelRef.current = handleWheelNative;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const listener = (e: globalThis.WheelEvent) => {
      handleWheelRef.current(e);
    };
    canvas.addEventListener('wheel', listener, { passive: false });
    return () => {
      canvas.removeEventListener('wheel', listener);
    };
  }, []);

  const stepZoom = (dir: 1 | -1) => {
    setZoomPct((prev) => {
      if (dir > 0) {
        return ZOOM_PRESETS.find((p) => p > prev) ?? 400;
      }
      return [...ZOOM_PRESETS].reverse().find((p) => p < prev) ?? 50;
    });
  };

  const nextRate = () => {
    const order: Array<0.75 | 1.0 | 1.25> = [0.75, 1.0, 1.25];
    const idx = order.indexOf(playbackRate);
    const next = order[(idx + 1) % order.length] ?? 1.0;
    onChangePlaybackRate(next);
  };

  return (
    <div className="h-full w-full bg-[#14181F] flex flex-col relative select-none overflow-hidden">
      {/* Main Waveform Canvas Area */}
      <div ref={containerRef} className="flex-1 min-h-0 relative">
        <canvas
          ref={canvasRef}
          data-testid={`waveform-canvas-${itemIndex}`}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMoveCanvas}
          onMouseLeave={() => {
            setPlayheadHovered(false);
            if (dragRef.current.kind === 'none') setHoverCursor('default');
          }}
          style={{ cursor: hoverCursor }}
          className="w-full h-full block"
        />

        {/* Processing Overlay */}
        {isProcessing && (
          <div className="absolute inset-0 bg-[#14181F]/85 flex flex-col items-center justify-center px-6 gap-2 pointer-events-none">
            <div className="w-full max-w-md flex items-center justify-between text-[12px] text-[#E2E8F0]">
              <span className="font-medium">
                {processingStageLabel || '离线声学对齐运行中...'}
              </span>
              <span className="font-mono-tabular text-[#60A5FA]">
                {Math.round(processingProgress)}%
              </span>
            </div>
            <div className="w-full max-w-md h-1.5 rounded-full bg-[#232936] overflow-hidden">
              <div
                className="h-full bg-[#2563EB] transition-all duration-150"
                style={{
                  width: `${Math.min(100, Math.max(4, processingProgress))}%`,
                }}
              />
            </div>
          </div>
        )}

        {/* Empty / Script-only Overlay */}
        {!hasMedia && !isProcessing && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <span className="px-3 py-1 rounded bg-[#1A1F29] border border-[#2D3646] text-[11px] text-[#94A3B8]">
              {emptyPlaceholderText}
            </span>
          </div>
        )}
      </div>

      {/* Bottom Compact Control Strip */}
      <div className="h-7 shrink-0 bg-[#0F131A] border-t border-[#232936] px-2.5 flex items-center justify-between gap-2 text-[11px] text-[#94A3B8]">
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => onTogglePlay(itemId)}
            disabled={!hasMedia}
            title="播放 / 暂停 (Space)"
            className="w-5 h-5 rounded bg-[#1E2532] hover:bg-[#2563EB] hover:text-white disabled:opacity-40 text-[#E2E8F0] inline-flex items-center justify-center transition-colors cursor-pointer"
          >
            {isActive && isPlaying ? (
              <Pause className="w-3 h-3" />
            ) : (
              <Play className="w-3 h-3 ml-0.5" />
            )}
          </button>

          <button
            type="button"
            onClick={onToggleLoopCue}
            title="循环试听当前选中句"
            className={`h-5 px-1.5 rounded inline-flex items-center gap-1 text-[10px] transition-colors cursor-pointer ${
              loopCue
                ? 'bg-[#2563EB]/25 text-[#93C5FD] border border-[#2563EB]/60'
                : 'bg-[#1A1F29] hover:bg-[#232936] text-[#94A3B8]'
            }`}
          >
            <Repeat className="w-2.5 h-2.5" />
            <span className="hidden xl:inline">循环</span>
          </button>

          <button
            type="button"
            onClick={nextRate}
            title="切换倍速"
            className="h-5 px-1.5 rounded bg-[#1A1F29] hover:bg-[#232936] text-[#CBD5E1] font-mono-tabular text-[10px] cursor-pointer"
          >
            {playbackRate.toFixed(2).replace(/\.00$/, '.0')}x
          </button>

          <span className="h-3.5 w-px bg-[#232936] mx-0.5" />

          <span
            data-testid={`waveform-playhead-${itemIndex}`}
            className="font-mono-tabular text-[10px] text-[#CBD5E1]"
          >
            光标: {formatDurationClock(isActive ? playheadMs : 0)}
          </span>
        </div>

        {/* Horizontal Timeline Scroll Track */}
        <div className="flex-1 max-w-[200px] min-w-[60px] flex items-center">
          <input
            type="range"
            aria-label="时间轴滚动条"
            min={0}
            max={Math.max(1, maxViewStartMs)}
            value={clampedViewStartMs}
            disabled={maxViewStartMs <= 0}
            onChange={(e) => setViewStartMs(Number(e.target.value))}
            className="w-full h-1 accent-[#2563EB] bg-[#232936] rounded cursor-pointer disabled:opacity-40"
          />
        </div>

        {/* Zoom Controls */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => stepZoom(-1)}
            title="缩小时间轴"
            className="w-5 h-5 rounded bg-[#1A1F29] hover:bg-[#232936] text-[#CBD5E1] inline-flex items-center justify-center cursor-pointer"
          >
            <ZoomOut className="w-3 h-3" />
          </button>

          <select
            aria-label="波形缩放比例"
            value={
              ZOOM_PRESETS.includes(zoomPct as (typeof ZOOM_PRESETS)[number])
                ? String(zoomPct)
                : 'custom'
            }
            onChange={(e) => {
              const val = Number(e.target.value);
              if (Number.isFinite(val)) setZoomPct(val);
            }}
            className="h-5 px-1 rounded bg-[#1A1F29] border border-[#232936] text-[#E2E8F0] font-mono-tabular text-[10px] outline-none cursor-pointer"
          >
            {ZOOM_PRESETS.map((p) => (
              <option key={p} value={String(p)}>
                {p}%
              </option>
            ))}
            {!ZOOM_PRESETS.includes(zoomPct as (typeof ZOOM_PRESETS)[number]) && (
              <option value="custom">{zoomPct}%</option>
            )}
          </select>

          <button
            type="button"
            onClick={() => stepZoom(1)}
            title="放大时间轴"
            className="w-5 h-5 rounded bg-[#1A1F29] hover:bg-[#232936] text-[#CBD5E1] inline-flex items-center justify-center cursor-pointer"
          >
            <ZoomIn className="w-3 h-3" />
          </button>
        </div>
      </div>
    </div>
  );
}
