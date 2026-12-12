import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getLanguagePack } from '../../domain/language-packs/registry';
import type { LanguagePack } from '../../domain/language-packs/types';
import {
  buildAlignmentSettingsFromPreset,
  recomputeCueQaWithPreset,
  resolveSubtitlePreset,
} from '../../domain/subtitle-presets';
import type {
  StudioDesktopBridge,
  SubtitleToolbarBridge,
} from '../../shared/api-contract';
import type { ClipboardInput } from '../../shared/clipboard-parser';
import { sortByNaturalFilename } from '../../shared/natural-sort';
import { serializeSrt } from '../../shared/srt';
import type {
  ExecutionProvider,
  ExportSettings,
  StudioSettings,
  SubtitleBatchRow,
  SubtitleCue,
  SubtitleLanguagePreset,
  SubtitleProgressEvent,
  WaveformPeaksPayload,
} from '../../shared/types';
import { buildHttpSubtitleRowAudioUrl } from '../lib/api';
import { isTextEditingTarget } from '../lib/keyboard';
import {
  computePersistFingerprint,
  countRowQaWarnings,
  createId,
  DEFAULT_ROW_HEIGHT,
  deriveRowStatus,
  deriveSrtFilename,
  extractBaseFilename,
  extractScriptsFromClipboard,
  findActiveCueAtTimeMs,
  formatDurationClock,
  formatShortSeconds,
  isRowAlignable,
  isSupportedMediaFilename,
  MAX_ROW_HEIGHT,
  MIN_ROW_HEIGHT,
  qaFlagLabel,
  splitScriptToLines,
  stageLabel,
} from './subtitle-store-helpers';

export {
  countRowQaWarnings,
  DEFAULT_ROW_HEIGHT,
  deriveSrtFilename,
  extractBaseFilename,
  extractScriptsFromClipboard,
  findActiveCueAtTimeMs,
  formatDurationClock,
  formatShortSeconds,
  isRowAlignable,
  isSupportedMediaFilename,
  MAX_ROW_HEIGHT,
  MIN_ROW_HEIGHT,
  qaFlagLabel,
  splitScriptToLines,
  stageLabel,
};

export interface SubtitleNotice {
  id: number;
  kind: 'info' | 'success' | 'warn' | 'error';
  text: string;
}

interface CueHistoryStack {
  past: SubtitleCue[][];
  future: SubtitleCue[][];
}

const MAX_UNDO_STEPS = 50;
const PERSIST_DEBOUNCE_MS = 420;

export function getStudioBridge(): StudioDesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  const win = window as unknown as { studioBridge?: StudioDesktopBridge };
  return win.studioBridge;
}

function triggerBrowserSrtDownload(
  audioName: string,
  cues: ReadonlyArray<SubtitleCue>,
  exportSettings: ExportSettings,
  languagePack: LanguagePack,
): string {
  const content = serializeSrt(cues, {
    utf8Bom: exportSettings.utf8Bom,
    autoWrapLines: exportSettings.autoWrapLines,
    maxLineSyllables: exportSettings.maxLineSyllables,
    wrapLine: (text, maxUnits) => languagePack.wrapLineForSrt(text, maxUnits),
  });
  const fileName = deriveSrtFilename(audioName);
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return fileName;
}

export interface UseSubtitleStoreParams {
  settings: StudioSettings;
  initialRows: SubtitleBatchRow[];
  focusRowId: string | null;
  onPersistRows: (rows: SubtitleBatchRow[]) => Promise<void>;
  onRegisterToolbarActions?: (actions: SubtitleToolbarBridge | null) => void;
  onOpenAlignmentSettings?: () => void;
  onBeforePlayAudio?: () => void;
}

export function useSubtitleStore({
  settings,
  initialRows,
  focusRowId,
  onPersistRows,
  onRegisterToolbarActions,
  onOpenAlignmentSettings,
  onBeforePlayAudio,
}: UseSubtitleStoreParams) {
  const [activePresetId, setActivePresetId] = useState<string>(
    () => resolveSubtitlePreset(settings, settings.defaultSubtitlePresetId).id,
  );

  // Keep activePresetId valid if presets list or default changes
  useEffect(() => {
    const resolved = resolveSubtitlePreset(settings, activePresetId);
    if (resolved.id !== activePresetId) {
      setActivePresetId(resolved.id);
    }
  }, [settings, activePresetId]);

  const activePreset = useMemo<SubtitleLanguagePreset>(
    () => resolveSubtitlePreset(settings, activePresetId),
    [settings, activePresetId],
  );
  const activePresetRef = useRef(activePreset);
  activePresetRef.current = activePreset;

  const languagePack = useMemo(
    () => getLanguagePack(activePreset.languageId),
    [activePreset.languageId],
  );
  const languagePackRef = useRef(languagePack);
  languagePackRef.current = languagePack;

  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const onPersistRowsRef = useRef(onPersistRows);
  onPersistRowsRef.current = onPersistRows;

  const onOpenAlignmentSettingsRef = useRef(onOpenAlignmentSettings);
  onOpenAlignmentSettingsRef.current = onOpenAlignmentSettings;

  const onBeforePlayAudioRef = useRef(onBeforePlayAudio);
  onBeforePlayAudioRef.current = onBeforePlayAudio;

  const [rows, setRows] = useState<SubtitleBatchRow[]>(() =>
    initialRows.map((row, idx) => ({ ...row, order: idx })),
  );
  const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [activeRowId, setActiveRowId] = useState<string | null>(
    () => focusRowId ?? initialRows[0]?.id ?? null,
  );
  const [selectedCueId, setSelectedCueId] = useState<string | null>(() => {
    const startId = focusRowId ?? initialRows[0]?.id ?? null;
    const startRow = initialRows.find((r) => r.id === startId);
    return startRow?.cues[0]?.id ?? null;
  });
  const [rowHeights, setRowHeights] = useState<Record<string, number>>({});
  const [scrollRequest, setScrollRequest] = useState<{
    rowId: string;
    seq: number;
  } | null>(() => (focusRowId ? { rowId: focusRowId, seq: 1 } : null));

  const [waveforms, setWaveforms] = useState<
    Record<string, WaveformPeaksPayload>
  >({});
  const [loadingWaveformRowIds, setLoadingWaveformRowIds] = useState<
    Set<string>
  >(() => new Set());
  const [historyByRow, setHistoryByRow] = useState<
    Record<string, CueHistoryStack>
  >({});

  const [cleanerModalRowId, setCleanerModalRowId] = useState<
    string | null | undefined
  >(undefined);

  const [notice, setNotice] = useState<SubtitleNotice | null>(null);
  const [batchRunning, setBatchRunning] = useState(false);
  const [activeProvider, setActiveProvider] = useState<
    ExecutionProvider | undefined
  >(undefined);

  // Playback state (single HTML5 <audio> player synced at 60fps with decoupled yellow playhead)
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlCacheRef = useRef<Map<string, string>>(new Map());
  const waveformByPathCacheRef = useRef<Map<string, WaveformPeaksPayload>>(
    new Map(),
  );
  const extractingWaveformsRef = useRef<Set<string>>(new Set());
  const loadedAudioRowIdRef = useRef<string | null>(null);
  const loadedAudioSrcRef = useRef<string | null>(null);
  const latestSeekSeqRef = useRef(0);
  const rafRef = useRef<number | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [playheadMs, setPlayheadMs] = useState(0);
  const [loopCue, setLoopCue] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<0.75 | 1.0 | 1.25>(1.0);
  const [autoFollowPlayhead, setAutoFollowPlayhead] = useState(true);

  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const selectedRowIdsRef = useRef(selectedRowIds);
  selectedRowIdsRef.current = selectedRowIds;
  const activeRowIdRef = useRef(activeRowId);
  activeRowIdRef.current = activeRowId;
  const selectedCueIdRef = useRef(selectedCueId);
  selectedCueIdRef.current = selectedCueId;
  const loopCueRef = useRef(loopCue);
  loopCueRef.current = loopCue;
  const autoFollowPlayheadRef = useRef(autoFollowPlayhead);
  autoFollowPlayheadRef.current = autoFollowPlayhead;
  const playbackRateRef = useRef(playbackRate);
  playbackRateRef.current = playbackRate;
  const waveformsRef = useRef(waveforms);
  waveformsRef.current = waveforms;
  const historyByRowRef = useRef(historyByRow);
  historyByRowRef.current = historyByRow;

  const initialFingerprint = useMemo(
    () => computePersistFingerprint(initialRows),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const lastKnownParentSigRef = useRef<string>(initialFingerprint);
  const lastPersistedSigRef = useRef<string>(initialFingerprint);
  const isDirtyRef = useRef<boolean>(false);
  const persistTimerRef = useRef<number | null>(null);
  const lastHandledFocusRef = useRef<string | null>(focusRowId);

  const showNotice = useCallback(
    (kind: SubtitleNotice['kind'], text: string) => {
      const id = Date.now() + Math.floor(Math.random() * 1000);
      setNotice({ id, kind, text });
    },
    [],
  );

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => {
      setNotice((curr) => (curr?.id === notice.id ? null : curr));
    }, 4500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Sync incoming initialRows from parent (initial hydration or Page 1 handoff)
  useEffect(() => {
    const incomingSig = computePersistFingerprint(initialRows);
    if (incomingSig === lastKnownParentSigRef.current) return;
    lastKnownParentSigRef.current = incomingSig;

    if (incomingSig === lastPersistedSigRef.current) {
      return;
    }

    setRows((prev) => {
      if (!isDirtyRef.current && prev.length === 0) {
        const hydrated = initialRows.map((row, idx) => ({ ...row, order: idx }));
        lastPersistedSigRef.current = computePersistFingerprint(hydrated);
        return hydrated;
      }

      if (!isDirtyRef.current) {
        const localById = new Map(prev.map((r) => [r.id, r]));
        const merged = initialRows.map((inc, idx) => {
          const local = localById.get(inc.id);
          if (
            local &&
            (local.status === 'processing' || local.status === 'queued')
          ) {
            return { ...local, order: idx };
          }
          return { ...inc, order: idx };
        });
        lastPersistedSigRef.current = computePersistFingerprint(merged);
        return merged;
      }

      const existingIds = new Set(prev.map((r) => r.id));
      const newRows = initialRows.filter((r) => !existingIds.has(r.id));
      if (newRows.length === 0) return prev;
      return [...prev, ...newRows].map((r, idx) => ({ ...r, order: idx }));
    });
  }, [initialRows]);

  // Debounced persistence via props.onPersistRows
  useEffect(() => {
    const sig = computePersistFingerprint(rows);
    if (sig === lastPersistedSigRef.current) {
      return;
    }

    isDirtyRef.current = true;
    if (persistTimerRef.current !== null) {
      window.clearTimeout(persistTimerRef.current);
    }

    persistTimerRef.current = window.setTimeout(() => {
      persistTimerRef.current = null;
      const snapshot = rowsRef.current;
      const latestSig = computePersistFingerprint(snapshot);
      lastPersistedSigRef.current = latestSig;
      isDirtyRef.current = false;
      void onPersistRowsRef.current(snapshot).catch(() => {
        // Persistence errors surface via parent notice if needed
      });
    }, PERSIST_DEBOUNCE_MS);
  }, [rows]);

  // Flush pending persistence on unmount so tab switches never drop edits
  useEffect(() => {
    return () => {
      if (persistTimerRef.current !== null) {
        window.clearTimeout(persistTimerRef.current);
        persistTimerRef.current = null;
      }
      if (isDirtyRef.current) {
        const snapshot = rowsRef.current;
        lastPersistedSigRef.current = computePersistFingerprint(snapshot);
        isDirtyRef.current = false;
        void onPersistRowsRef.current(snapshot).catch(() => undefined);
      }
    };
  }, []);

  // Immediately select and scroll to focusRowId (e.g. after "送去对字幕 →" on Page 1)
  useEffect(() => {
    if (!focusRowId) {
      lastHandledFocusRef.current = null;
      return;
    }
    const targetRow = rows.find((r) => r.id === focusRowId);
    if (!targetRow) return;
    if (
      lastHandledFocusRef.current === focusRowId &&
      activeRowIdRef.current === focusRowId
    ) {
      return;
    }

    lastHandledFocusRef.current = focusRowId;
    if (loadedAudioRowIdRef.current !== focusRowId) {
      audioRef.current?.pause();
      setIsPlaying(false);
      setPlayheadMs(0);
    }
    setActiveRowId(focusRowId);
    setSelectedCueId(targetRow.cues[0]?.id ?? null);
    if (targetRow.subtitlePresetId) {
      const matchedPreset = resolveSubtitlePreset(
        settingsRef.current,
        targetRow.subtitlePresetId,
      );
      setActivePresetId(matchedPreset.id);
    }
    setScrollRequest((prev) => ({
      rowId: focusRowId,
      seq: (prev?.seq ?? 0) + 1,
    }));
  }, [focusRowId, rows]);

  // Keep an active row selected when rows appear or active row is removed
  useEffect(() => {
    if (rows.length === 0) {
      if (activeRowId !== null) setActiveRowId(null);
      if (selectedCueId !== null) setSelectedCueId(null);
      return;
    }
    if (!activeRowId || !rows.some((r) => r.id === activeRowId)) {
      const first = rows[0];
      if (first) {
        setActiveRowId(first.id);
        setSelectedCueId(first.cues[0]?.id ?? null);
      }
    }
  }, [rows, activeRowId, selectedCueId]);

  // Initialize HTML5 <audio> element once
  useEffect(() => {
    const audio = new Audio();
    audio.preload = 'auto';
    audioRef.current = audio;

    const handleEnded = () => setIsPlaying(false);
    const handlePause = () => setIsPlaying(false);
    const handlePlay = () => setIsPlaying(true);

    audio.addEventListener('ended', handleEnded);
    audio.addEventListener('pause', handlePause);
    audio.addEventListener('play', handlePlay);

    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
      }
      audio.pause();
      audio.removeEventListener('ended', handleEnded);
      audio.removeEventListener('pause', handlePause);
      audio.removeEventListener('play', handlePlay);
      for (const url of audioUrlCacheRef.current.values()) {
        if (url.startsWith('blob:')) {
          URL.revokeObjectURL(url);
        }
      }
      audioUrlCacheRef.current.clear();
    };
  }, []);

  // 60fps requestAnimationFrame playhead sync + auto-switching active cue during playback
  useEffect(() => {
    if (!isPlaying) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      return;
    }

    const tick = () => {
      const audio = audioRef.current;
      if (!audio) return;

      const currentMs = Math.round(audio.currentTime * 1000);
      setPlayheadMs(currentMs);

      const currentActiveRow = rowsRef.current.find(
        (r) => r.id === activeRowIdRef.current,
      );

      if (loopCueRef.current) {
        const currentSelCue = currentActiveRow?.cues.find(
          (c) => c.id === selectedCueIdRef.current,
        );
        if (currentSelCue && currentMs >= currentSelCue.endMs) {
          audio.currentTime = currentSelCue.startMs / 1000;
          setPlayheadMs(currentSelCue.startMs);
        }
      } else if (
        autoFollowPlayheadRef.current &&
        currentActiveRow &&
        currentActiveRow.cues.length > 0 &&
        !isTextEditingTarget(document.activeElement)
      ) {
        const matchedCue = findActiveCueAtTimeMs(
          currentActiveRow.cues,
          currentMs,
        );
        if (matchedCue && matchedCue.id !== selectedCueIdRef.current) {
          selectedCueIdRef.current = matchedCue.id;
          setSelectedCueId(matchedCue.id);
        }
      }

      if (!audio.paused && !audio.ended) {
        rafRef.current = requestAnimationFrame(tick);
      }
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [isPlaying]);

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate]);

  // Subscribe to IPC subtitle batch alignment progress events
  useEffect(() => {
    const bridge = getStudioBridge();
    if (!bridge) return;

    const unsubscribe = bridge.onSubtitleProgress(
      (event: SubtitleProgressEvent) => {
        setRows((prev) =>
          prev.map((row) => {
            if (row.id !== event.rowId) return row;
            const rowPreset = resolveSubtitlePreset(
              settingsRef.current,
              row.subtitlePresetId ?? activePresetRef.current.id,
            );
            const nextCues = event.cues
              ? recomputeCueQaWithPreset(event.cues, rowPreset)
              : row.cues;
            const nextDuration =
              event.durationMs !== undefined ? event.durationMs : row.durationMs;
            return {
              ...row,
              status: event.status,
              stage: event.stage,
              progress: event.progress,
              cues: nextCues,
              outputPath:
                event.outputPath !== undefined
                  ? event.outputPath
                  : row.outputPath,
              durationMs: nextDuration,
              error:
                event.error ?? (event.status === 'error' ? row.error : null),
              updatedAt: Date.now(),
            };
          }),
        );

        if (event.executionProvider) {
          setActiveProvider(event.executionProvider);
        }

        if (event.cues && event.cues.length > 0 && event.status === 'done') {
          setActiveRowId((curr) => curr ?? event.rowId);
          if (activeRowIdRef.current === event.rowId) {
            const firstCue = event.cues[0];
            if (firstCue) {
              setSelectedCueId((curr) => curr ?? firstCue.id);
            }
          }
        }
      },
    );

    return () => {
      unsubscribe();
    };
  }, []);

  // Waveform peak extraction per row with path-based caching
  const ensureWaveformLoaded = useCallback(async (row: SubtitleBatchRow) => {
    if (!row.audioPath) return;
    if (waveformsRef.current[row.id]) return;

    const cachedByPath = waveformByPathCacheRef.current.get(row.audioPath);
    if (cachedByPath) {
      setWaveforms((prev) => ({
        ...prev,
        [row.id]: { ...cachedByPath, rowId: row.id },
      }));
      return;
    }

    if (extractingWaveformsRef.current.has(row.id)) return;
    const bridge = getStudioBridge();
    if (!bridge) return;

    extractingWaveformsRef.current.add(row.id);
    setLoadingWaveformRowIds((prev) => {
      const next = new Set(prev);
      next.add(row.id);
      return next;
    });

    try {
      const payload = await bridge.subtitleExtractPeaks({
        rowId: row.id,
        audioPath: row.audioPath,
        peaksPerSecond: 50,
      });
      waveformByPathCacheRef.current.set(row.audioPath, payload);
      setWaveforms((prev) => ({
        ...prev,
        [row.id]: payload,
      }));
      if (payload.durationMs > 0 && (!row.durationMs || row.durationMs <= 0)) {
        setRows((prev) =>
          prev.map((r) =>
            r.id === row.id ? { ...r, durationMs: payload.durationMs } : r,
          ),
        );
      }
    } catch {
      // Waveform extraction failure shouldn't crash UI
    } finally {
      extractingWaveformsRef.current.delete(row.id);
      setLoadingWaveformRowIds((prev) => {
        if (!prev.has(row.id)) return prev;
        const next = new Set(prev);
        next.delete(row.id);
        return next;
      });
    }
  }, []);

  // Automatically extract waveforms for all rows with audioPath (prioritizing activeRowId)
  useEffect(() => {
    const active = rows.find((r) => r.id === activeRowId);
    if (
      active?.audioPath &&
      !waveforms[active.id] &&
      !extractingWaveformsRef.current.has(active.id)
    ) {
      void ensureWaveformLoaded(active);
    }
    for (const row of rows) {
      if (
        row.audioPath &&
        !waveforms[row.id] &&
        !extractingWaveformsRef.current.has(row.id)
      ) {
        void ensureWaveformLoaded(row);
      }
    }
  }, [rows, activeRowId, waveforms, ensureWaveformLoaded]);

  const ensureRowAudioLoaded = useCallback(
    async (row: SubtitleBatchRow): Promise<HTMLAudioElement | null> => {
      const audio = audioRef.current;
      if (!audio || !row.audioPath) return null;

      let url = audioUrlCacheRef.current.get(row.audioPath);
      if (!url) {
        const bridge = getStudioBridge();
        if (bridge) {
          try {
            url = await bridge.subtitleGetAudioUrl(row.audioPath);
            audioUrlCacheRef.current.set(row.audioPath, url);
          } catch (err) {
            showNotice(
              'error',
              `无法加载音频播放流: ${err instanceof Error ? err.message : String(err)}`,
            );
            return null;
          }
        } else {
          const fallbackUrl = buildHttpSubtitleRowAudioUrl(row.id);
          if (fallbackUrl) {
            url = fallbackUrl;
            audioUrlCacheRef.current.set(row.audioPath, url);
          }
        }
      }

      if (!url) return null;

      if (
        loadedAudioRowIdRef.current !== row.id ||
        loadedAudioSrcRef.current !== url
      ) {
        audio.src = url;
        audio.playbackRate = playbackRateRef.current;
        loadedAudioRowIdRef.current = row.id;
        loadedAudioSrcRef.current = url;
        await new Promise<void>((resolve) => {
          if (audio.readyState >= 1) {
            resolve();
            return;
          }
          const onReady = () => {
            audio.removeEventListener('loadedmetadata', onReady);
            audio.removeEventListener('error', onReady);
            resolve();
          };
          audio.addEventListener('loadedmetadata', onReady);
          audio.addEventListener('error', onReady);
        });
      }

      return audio;
    },
    [showNotice],
  );

  const selectRow = useCallback((rowId: string) => {
    if (activeRowIdRef.current !== rowId) {
      if (loadedAudioRowIdRef.current && loadedAudioRowIdRef.current !== rowId) {
        audioRef.current?.pause();
        setIsPlaying(false);
        setPlayheadMs(0);
      }
      setActiveRowId(rowId);
    }
    const targetRow = rowsRef.current.find((r) => r.id === rowId);
    if (targetRow && targetRow.cues.length > 0) {
      setSelectedCueId((curr) => {
        if (curr && targetRow.cues.some((c) => c.id === curr)) return curr;
        return targetRow.cues[0]?.id ?? null;
      });
    } else {
      setSelectedCueId(null);
    }
  }, []);

  /**
   * CRITICAL UX INVARIANT:
   * Selecting a cue highlights/inspects it WITHOUT moving the yellow playhead unless seekToStart is explicitly true!
   */
  const selectCue = useCallback(
    (rowId: string, cueId: string, seekToStart = false) => {
      if (activeRowIdRef.current !== rowId) {
        setActiveRowId(rowId);
      }
      setSelectedCueId(cueId);
      if (seekToStart) {
        const row = rowsRef.current.find((r) => r.id === rowId);
        const cue = row?.cues.find((c) => c.id === cueId);
        if (cue) {
          const maxMs = row?.durationMs ?? waveformsRef.current[rowId]?.durationMs;
          const clampedMs = Math.max(
            0,
            maxMs && maxMs > 0
              ? Math.min(Math.round(cue.startMs), maxMs)
              : Math.round(cue.startMs),
          );
          setPlayheadMs(clampedMs);
          if (row) {
            void ensureRowAudioLoaded(row).then((audio) => {
              if (audio) audio.currentTime = clampedMs / 1000;
            });
          }
        }
      }
    },
    [ensureRowAudioLoaded],
  );

  const seekToMs = useCallback(
    async (rowId: string, ms: number, autoPlay = false) => {
      const row = rowsRef.current.find((r) => r.id === rowId);
      if (!row) return;
      if (activeRowIdRef.current !== rowId) {
        setActiveRowId(rowId);
      }
      const maxMs = row.durationMs ?? waveformsRef.current[rowId]?.durationMs;
      const clampedMs = Math.max(
        0,
        maxMs && maxMs > 0 ? Math.min(Math.round(ms), maxMs) : Math.round(ms),
      );
      setPlayheadMs(clampedMs);
      if (
        !loopCueRef.current &&
        autoFollowPlayheadRef.current &&
        row.cues.length > 0 &&
        !isTextEditingTarget(document.activeElement)
      ) {
        const matchedCue = findActiveCueAtTimeMs(row.cues, clampedMs);
        if (matchedCue && matchedCue.id !== selectedCueIdRef.current) {
          selectedCueIdRef.current = matchedCue.id;
          setSelectedCueId(matchedCue.id);
        }
      }
      const seq = ++latestSeekSeqRef.current;

      // Synchronous fast-path when row audio is already loaded (keeps continuous playhead scrubbing silky-smooth)
      const currentAudio = audioRef.current;
      if (
        currentAudio &&
        loadedAudioRowIdRef.current === row.id &&
        currentAudio.readyState >= 1
      ) {
        currentAudio.currentTime = clampedMs / 1000;
        if (autoPlay) {
          onBeforePlayAudioRef.current?.();
          try {
            await currentAudio.play();
          } catch {
            // Ignore autoplay restriction
          }
        }
        return;
      }

      const audio = await ensureRowAudioLoaded(row);
      if (!audio || latestSeekSeqRef.current !== seq) return;
      audio.currentTime = clampedMs / 1000;
      if (autoPlay) {
        onBeforePlayAudioRef.current?.();
        try {
          await audio.play();
        } catch {
          // Ignore autoplay restriction
        }
      }
    },
    [ensureRowAudioLoaded],
  );

  const togglePlay = useCallback(
    async (targetRowId?: string) => {
      const rowId =
        targetRowId ?? activeRowIdRef.current ?? rowsRef.current[0]?.id;
      if (!rowId) return;
      const row = rowsRef.current.find((r) => r.id === rowId);
      if (!row || !row.audioPath) {
        showNotice('warn', '当前行尚未关联音视频文件');
        return;
      }

      const audio = audioRef.current;
      if (!audio) return;

      if (
        loadedAudioRowIdRef.current === rowId &&
        !audio.paused &&
        !audio.ended
      ) {
        audio.pause();
        return;
      }

      const switchingRow = activeRowIdRef.current !== rowId;
      if (switchingRow) {
        setActiveRowId(rowId);
        const firstCue = row.cues[0];
        setSelectedCueId(firstCue?.id ?? null);
      }

      const loaded = await ensureRowAudioLoaded(row);
      if (!loaded) return;

      if (switchingRow) {
        loaded.currentTime = 0;
        setPlayheadMs(0);
      } else if (loopCueRef.current) {
        const selCue = row.cues.find((c) => c.id === selectedCueIdRef.current);
        if (
          selCue &&
          (loaded.currentTime * 1000 < selCue.startMs ||
            loaded.currentTime * 1000 >= selCue.endMs)
        ) {
          loaded.currentTime = selCue.startMs / 1000;
          setPlayheadMs(selCue.startMs);
        }
      } else if (loaded.ended) {
        loaded.currentTime = 0;
        setPlayheadMs(0);
      }

      const startMs = Math.round(loaded.currentTime * 1000);
      if (
        !loopCueRef.current &&
        autoFollowPlayheadRef.current &&
        row.cues.length > 0 &&
        !isTextEditingTarget(document.activeElement)
      ) {
        const matchedCue = findActiveCueAtTimeMs(row.cues, startMs);
        if (matchedCue && matchedCue.id !== selectedCueIdRef.current) {
          selectedCueIdRef.current = matchedCue.id;
          setSelectedCueId(matchedCue.id);
        }
      }

      onBeforePlayAudioRef.current?.();
      try {
        await loaded.play();
      } catch (err) {
        showNotice(
          'error',
          `音频播放失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    [ensureRowAudioLoaded, showNotice],
  );

  const pausePlayback = useCallback(() => {
    const audio = audioRef.current;
    if (audio && !audio.paused) {
      audio.pause();
    }
  }, []);

  const playSelectedCue = useCallback(async () => {
    const rowId = activeRowIdRef.current;
    const cueId = selectedCueIdRef.current;
    if (!rowId || !cueId) return;
    const row = rowsRef.current.find((r) => r.id === rowId);
    const cue = row?.cues.find((c) => c.id === cueId);
    if (!row || !cue) return;
    await seekToMs(rowId, cue.startMs, true);
  }, [seekToMs]);

  const playCueFromStart = useCallback(
    async (rowId?: string, cueId?: string) => {
      const targetRowId = rowId ?? activeRowIdRef.current;
      const targetCueId = cueId ?? selectedCueIdRef.current;
      if (!targetRowId || !targetCueId) return;
      const row = rowsRef.current.find((r) => r.id === targetRowId);
      const cue = row?.cues.find((c) => c.id === targetCueId);
      if (!row || !cue) return;
      setActiveRowId(targetRowId);
      setSelectedCueId(targetCueId);
      await seekToMs(targetRowId, cue.startMs, true);
    },
    [seekToMs],
  );

  const setRowHeight = useCallback((rowId: string, heightPx: number) => {
    const clamped = Math.min(
      MAX_ROW_HEIGHT,
      Math.max(MIN_ROW_HEIGHT, Math.round(heightPx)),
    );
    setRowHeights((prev) => {
      if (prev[rowId] === clamped) return prev;
      return { ...prev, [rowId]: clamped };
    });
  }, []);

  const getRowHeight = useCallback(
    (rowId: string) => rowHeights[rowId] ?? DEFAULT_ROW_HEIGHT,
    [rowHeights],
  );

  const appendOrPairMediaItems = useCallback(
    (
      items: Array<{ path: string; name: string; durationMs: number | null }>,
    ) => {
      if (items.length === 0) return;
      const sorted = sortByNaturalFilename(items, (item) => item.name);
      const now = Date.now();
      const prev = rowsRef.current;

      const existingPaths = new Set(
        prev.map((r) => r.audioPath).filter((p): p is string => Boolean(p)),
      );
      const freshItems = sorted.filter(
        (item) => !existingPaths.has(item.path),
      );
      if (freshItems.length === 0) {
        showNotice('info', '所选音视频已在队列中，已自动去重');
        return;
      }

      let newlySelectedId: string | null = null;
      const nextRows = [...prev];
      let freshCursor = 0;

      for (
        let i = 0;
        i < nextRows.length && freshCursor < freshItems.length;
        i++
      ) {
        const r = nextRows[i];
        if (r && r.audioPath === null) {
          const item = freshItems[freshCursor++];
          if (!item) break;
          const paired: SubtitleBatchRow = {
            ...r,
            audioPath: item.path,
            audioName: item.name,
            durationMs: item.durationMs,
            updatedAt: now,
          };
          paired.status = deriveRowStatus(paired, languagePackRef.current);
          nextRows[i] = paired;
          if (!newlySelectedId) newlySelectedId = paired.id;
        }
      }

      while (freshCursor < freshItems.length) {
        const item = freshItems[freshCursor++];
        if (!item) break;
        const id = createId('sub');
        if (!newlySelectedId) newlySelectedId = id;
        nextRows.push({
          id,
          order: nextRows.length,
          audioPath: item.path,
          audioName: item.name,
          sourceProjectLabel: null,
          durationMs: item.durationMs,
          scriptLines: [],
          rawScript: '',
          cues: [],
          status: 'idle',
          locked: false,
          progress: 0,
          error: null,
          outputPath: null,
          subtitlePresetId: activePresetRef.current.id,
          languageId: activePresetRef.current.languageId,
          updatedAt: now,
        });
      }

      const orderedRows = nextRows.map((r, idx) => ({ ...r, order: idx }));
      setRows(orderedRows);

      if (newlySelectedId && !activeRowIdRef.current) {
        setActiveRowId(newlySelectedId);
      }
      showNotice('success', `已导入 ${freshItems.length} 个音视频素材`);
    },
    [showNotice],
  );

  const importPaths = useCallback(
    async (paths: string[]) => {
      const mediaPaths = paths.filter((p) =>
        isSupportedMediaFilename(extractBaseFilename(p)),
      );
      if (mediaPaths.length === 0) {
        showNotice('warn', '未检测到受支持的音视频格式 (MP4/MOV/WAV/MP3/M4A)');
        return;
      }

      const bridge = getStudioBridge();
      if (bridge) {
        try {
          const inspected = await bridge.subtitleInspectMedia(mediaPaths);
          appendOrPairMediaItems(inspected);
          return;
        } catch (err) {
          showNotice(
            'error',
            `读取媒体元信息失败: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      appendOrPairMediaItems(
        mediaPaths.map((p) => ({
          path: p,
          name: extractBaseFilename(p),
          durationMs: null,
        })),
      );
    },
    [appendOrPairMediaItems, showNotice],
  );

  const importMediaFiles = useCallback(async () => {
    const bridge = getStudioBridge();
    if (bridge) {
      try {
        const selected = await bridge.selectMediaFiles();
        if (selected.length > 0) {
          await importPaths(selected);
        }
      } catch (err) {
        showNotice(
          'error',
          `选择文件失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept =
      'audio/*,video/*,.mp4,.mov,.mkv,.wav,.mp3,.m4a,.aac,.flac,.ogg';
    input.onchange = () => {
      const fileList = Array.from(input.files ?? []);
      const mediaFiles = fileList.filter((f) =>
        isSupportedMediaFilename(f.name),
      );
      if (mediaFiles.length === 0) return;
      const items = mediaFiles.map((file) => {
        const blobUrl = URL.createObjectURL(file);
        const pseudoPath = `browser-file://${file.name}#${createId('f')}`;
        audioUrlCacheRef.current.set(pseudoPath, blobUrl);
        return {
          path: pseudoPath,
          name: file.name,
          durationMs: null,
        };
      });
      appendOrPairMediaItems(items);
    };
    input.click();
  }, [appendOrPairMediaItems, importPaths, showNotice]);

  const importMediaFolder = useCallback(async () => {
    const bridge = getStudioBridge();
    if (!bridge) {
      showNotice('warn', '文件夹批量导入需在桌面端运行');
      return;
    }
    try {
      const result = await bridge.selectMediaFolder();
      if (result && result.files.length > 0) {
        await importPaths(result.files);
      } else if (result) {
        showNotice('warn', '所选文件夹中未找到受支持的音视频文件');
      }
    } catch (err) {
      showNotice(
        'error',
        `读取文件夹失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }, [importPaths, showNotice]);

  const handleDroppedFiles = useCallback(
    async (files: File[]) => {
      const bridge = getStudioBridge();
      const electronPaths: string[] = [];
      const browserFiles: File[] = [];

      for (const file of files) {
        let resolvedPath = '';
        if (bridge && typeof bridge.getPathForFile === 'function') {
          try {
            resolvedPath = bridge.getPathForFile(file);
          } catch {
            resolvedPath = '';
          }
        }
        if (resolvedPath) {
          electronPaths.push(resolvedPath);
        } else if (isSupportedMediaFilename(file.name)) {
          browserFiles.push(file);
        }
      }

      if (electronPaths.length > 0) {
        if (bridge) {
          try {
            const inspected = await bridge.subtitleInspectMedia(electronPaths);
            if (inspected.length > 0) {
              appendOrPairMediaItems(inspected);
              return;
            }
          } catch {
            // Fall through to importPaths
          }
        }
        await importPaths(electronPaths);
        return;
      }

      if (browserFiles.length > 0) {
        const items = browserFiles.map((file) => {
          const blobUrl = URL.createObjectURL(file);
          const pseudoPath = `browser-file://${file.name}#${createId('f')}`;
          audioUrlCacheRef.current.set(pseudoPath, blobUrl);
          return {
            path: pseudoPath,
            name: file.name,
            durationMs: null,
          };
        });
        appendOrPairMediaItems(items);
      } else {
        showNotice('warn', '拖入的文件中没有受支持的音视频格式');
      }
    },
    [appendOrPairMediaItems, importPaths, showNotice],
  );

  const sortRowsNatural = useCallback(() => {
    setRows((prev) => {
      const withAudio = prev.filter((r) => r.audioPath !== null);
      const withoutAudio = prev.filter((r) => r.audioPath === null);
      const sortedAudio = sortByNaturalFilename(withAudio, (r) => r.audioName);
      return [...sortedAudio, ...withoutAudio].map((r, idx) => ({
        ...r,
        order: idx,
      }));
    });
    showNotice('info', '已按文件名自然排序');
  }, [showNotice]);

  const moveRow = useCallback((rowId: string, direction: 'up' | 'down') => {
    setRows((prev) => {
      const idx = prev.findIndex((r) => r.id === rowId);
      if (idx < 0) return prev;
      const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
      if (targetIdx < 0 || targetIdx >= prev.length) return prev;
      const copy = [...prev];
      const current = copy[idx];
      const neighbor = copy[targetIdx];
      if (!current || !neighbor) return prev;
      copy[idx] = neighbor;
      copy[targetIdx] = current;
      return copy.map((r, i) => ({ ...r, order: i }));
    });
  }, []);

  const removeRow = useCallback((rowId: string) => {
    setRows((prev) =>
      prev.filter((r) => r.id !== rowId).map((r, i) => ({ ...r, order: i })),
    );
    setSelectedRowIds((prev) => {
      if (!prev.has(rowId)) return prev;
      const next = new Set(prev);
      next.delete(rowId);
      return next;
    });
    if (loadedAudioRowIdRef.current === rowId) {
      audioRef.current?.pause();
      setIsPlaying(false);
      setPlayheadMs(0);
      loadedAudioRowIdRef.current = null;
    }
    if (activeRowIdRef.current === rowId) {
      setActiveRowId(null);
      setSelectedCueId(null);
    }
  }, []);

  const removeSelectedRows = useCallback(() => {
    const selected = selectedRowIdsRef.current;
    if (selected.size === 0) return;

    if (
      loadedAudioRowIdRef.current &&
      selected.has(loadedAudioRowIdRef.current)
    ) {
      audioRef.current?.pause();
      setIsPlaying(false);
      setPlayheadMs(0);
      loadedAudioRowIdRef.current = null;
    }

    const remaining = rowsRef.current
      .filter((r) => !selected.has(r.id))
      .map((r, i) => ({ ...r, order: i }));
    const removedCount = rowsRef.current.length - remaining.length;

    setRows(remaining);
    setSelectedRowIds(new Set());

    if (activeRowIdRef.current && selected.has(activeRowIdRef.current)) {
      const nextActive = remaining[0] ?? null;
      setActiveRowId(nextActive ? nextActive.id : null);
      setSelectedCueId(nextActive?.cues[0]?.id ?? null);
    }

    if (removedCount > 0) {
      showNotice('info', `已批量删除 ${removedCount} 行素材`);
    }
  }, [showNotice]);

  const toggleRowSelect = useCallback((rowId: string) => {
    setSelectedRowIds((prev) => {
      const next = new Set(prev);
      if (next.has(rowId)) {
        next.delete(rowId);
      } else {
        next.add(rowId);
      }
      return next;
    });
  }, []);

  const toggleAllSelected = useCallback(() => {
    setSelectedRowIds((prev) => {
      const allIds = rowsRef.current.map((r) => r.id);
      if (allIds.length > 0 && allIds.every((id) => prev.has(id))) {
        return new Set();
      }
      return new Set(allIds);
    });
  }, []);

  const updateRowScript = useCallback(
    (rowId: string, rawScript: string, explicitLines?: string[]) => {
      const scriptLines = explicitLines ?? splitScriptToLines(rawScript);
      const now = Date.now();
      setRows((prev) =>
        prev.map((row) => {
          if (row.id !== rowId) return row;
          const updated: SubtitleBatchRow = {
            ...row,
            rawScript,
            scriptLines,
            updatedAt: now,
          };
          if (updated.status !== 'done' && updated.status !== 'processing') {
            updated.status = deriveRowStatus(updated, languagePackRef.current);
          }
          return updated;
        }),
      );
    },
    [],
  );

  const pasteClipboardAtRow = useCallback(
    (startIndex: number, clipboard: ClipboardInput): number => {
      const cellScripts = extractScriptsFromClipboard(clipboard);
      if (cellScripts.length === 0) return 0;

      const now = Date.now();
      let firstCreatedOrUpdatedId: string | null = null;
      const next = [...rowsRef.current];
      const safeStart = Math.max(0, startIndex);

      for (let i = 0; i < cellScripts.length; i++) {
        const scriptText = cellScripts[i];
        if (scriptText === undefined) continue;
        const lines = splitScriptToLines(scriptText);
        const targetIdx = safeStart + i;
        const existing = next[targetIdx];

        if (existing) {
          const updated: SubtitleBatchRow = {
            ...existing,
            rawScript: scriptText,
            scriptLines: lines,
            updatedAt: now,
          };
          if (updated.status !== 'done' && updated.status !== 'processing') {
            updated.status = deriveRowStatus(updated, languagePackRef.current);
          }
          next[targetIdx] = updated;
          if (!firstCreatedOrUpdatedId) firstCreatedOrUpdatedId = updated.id;
        } else {
          const newId = createId('sub');
          if (!firstCreatedOrUpdatedId) firstCreatedOrUpdatedId = newId;
          next.push({
            id: newId,
            order: next.length,
            audioPath: null,
            audioName: `待关联音视频 #${next.length + 1}`,
            sourceProjectLabel: null,
            durationMs: null,
            scriptLines: lines,
            rawScript: scriptText,
            cues: [],
            status: 'idle',
            locked: false,
            progress: 0,
            error: null,
            outputPath: null,
            subtitlePresetId: activePresetRef.current.id,
            languageId: activePresetRef.current.languageId,
            updatedAt: now,
          });
        }
      }

      setRows(next.map((r, idx) => ({ ...r, order: idx })));

      if (firstCreatedOrUpdatedId && !activeRowIdRef.current) {
        setActiveRowId(firstCreatedOrUpdatedId);
      }

      showNotice(
        'success',
        `已从剪贴板填充 ${cellScripts.length} 行文案（保留单元格内换行）`,
      );
      return cellScripts.length;
    },
    [showNotice],
  );

  const pasteFromSystemClipboard = useCallback(
    async (startIndex?: number) => {
      const resolvedStart =
        startIndex !== undefined
          ? startIndex
          : Math.max(
              0,
              rowsRef.current.findIndex((r) => r.id === activeRowIdRef.current),
            );
      const bridge = getStudioBridge();
      if (bridge) {
        try {
          const clip = await bridge.readClipboard();
          const applied = pasteClipboardAtRow(resolvedStart, clip);
          if (applied === 0) {
            showNotice('warn', '剪贴板中未检测到可映射的文本内容');
          }
          return;
        } catch {
          // Fall back to navigator.clipboard
        }
      }

      if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
        try {
          const plain = await navigator.clipboard.readText();
          const applied = pasteClipboardAtRow(resolvedStart, { plain });
          if (applied === 0) {
            showNotice('warn', '剪贴板中未检测到文本内容');
          }
        } catch {
          showNotice('warn', '请使用 Ctrl/Cmd+V 直接在表格文案列粘贴');
        }
      }
    },
    [pasteClipboardAtRow, showNotice],
  );

  const toggleRowLock = useCallback((rowId: string) => {
    setRows((prev) =>
      prev.map((row) =>
        row.id === rowId
          ? { ...row, locked: !row.locked, updatedAt: Date.now() }
          : row,
      ),
    );
  }, []);

  const toggleCueLock = useCallback((rowId: string, cueId: string) => {
    setRows((prev) =>
      prev.map((row) => {
        if (row.id !== rowId) return row;
        return {
          ...row,
          cues: row.cues.map((cue) =>
            cue.id === cueId ? { ...cue, locked: !cue.locked } : cue,
          ),
          updatedAt: Date.now(),
        };
      }),
    );
  }, []);

  const updateRowCues = useCallback(
    (
      rowId: string,
      nextCues: SubtitleCue[],
      options?: { recordUndo?: boolean; prevSnapshot?: SubtitleCue[] },
    ) => {
      const targetRow = rowsRef.current.find((r) => r.id === rowId);
      const rowPreset = resolveSubtitlePreset(
        settingsRef.current,
        targetRow?.subtitlePresetId ?? activePresetRef.current.id,
      );
      const normalized = recomputeCueQaWithPreset(nextCues, rowPreset);
      const recordUndo = options?.recordUndo ?? true;

      if (recordUndo) {
        const snapshot = options?.prevSnapshot ?? targetRow?.cues ?? [];
        setHistoryByRow((prevHist) => {
          const current = prevHist[rowId] ?? { past: [], future: [] };
          const nextPast = [...current.past, snapshot].slice(-MAX_UNDO_STEPS);
          return {
            ...prevHist,
            [rowId]: { past: nextPast, future: [] },
          };
        });
      }

      setRows((prev) =>
        prev.map((row) =>
          row.id === rowId
            ? {
                ...row,
                cues: normalized,
                locked: recordUndo ? true : row.locked,
                updatedAt: Date.now(),
              }
            : row,
        ),
      );
    },
    [],
  );

  const undoRowCues = useCallback((rowId?: string) => {
    const targetId = rowId ?? activeRowIdRef.current;
    if (!targetId) return;

    const stack = historyByRowRef.current[targetId];
    if (!stack || stack.past.length === 0) return;
    const previousCues = stack.past[stack.past.length - 1];
    if (!previousCues) return;

    const currentRow = rowsRef.current.find((r) => r.id === targetId);
    const currentCues = currentRow?.cues ?? [];
    const rowPreset = resolveSubtitlePreset(
      settingsRef.current,
      currentRow?.subtitlePresetId ?? activePresetRef.current.id,
    );

    setHistoryByRow((prevHist) => {
      const latest = prevHist[targetId];
      if (!latest || latest.past.length === 0) return prevHist;
      return {
        ...prevHist,
        [targetId]: {
          past: latest.past.slice(0, -1),
          future: [currentCues, ...latest.future].slice(0, MAX_UNDO_STEPS),
        },
      };
    });

    setRows((prevRows) =>
      prevRows.map((row) =>
        row.id === targetId
          ? {
              ...row,
              cues: recomputeCueQaWithPreset(previousCues, rowPreset),
              updatedAt: Date.now(),
            }
          : row,
      ),
    );
  }, []);

  const redoRowCues = useCallback((rowId?: string) => {
    const targetId = rowId ?? activeRowIdRef.current;
    if (!targetId) return;

    const stack = historyByRowRef.current[targetId];
    if (!stack || stack.future.length === 0) return;
    const nextCues = stack.future[0];
    if (!nextCues) return;

    const currentRow = rowsRef.current.find((r) => r.id === targetId);
    const currentCues = currentRow?.cues ?? [];
    const rowPreset = resolveSubtitlePreset(
      settingsRef.current,
      currentRow?.subtitlePresetId ?? activePresetRef.current.id,
    );

    setHistoryByRow((prevHist) => {
      const latest = prevHist[targetId];
      if (!latest || latest.future.length === 0) return prevHist;
      return {
        ...prevHist,
        [targetId]: {
          past: [...latest.past, currentCues].slice(-MAX_UNDO_STEPS),
          future: latest.future.slice(1),
        },
      };
    });

    setRows((prevRows) =>
      prevRows.map((row) =>
        row.id === targetId
          ? {
              ...row,
              cues: recomputeCueQaWithPreset(nextCues, rowPreset),
              updatedAt: Date.now(),
            }
          : row,
      ),
    );
  }, []);

  const alignSingleRow = useCallback(
    async (rowId: string) => {
      const row = rowsRef.current.find((r) => r.id === rowId);
      if (!row) return;
      if (!row.audioPath) {
        showNotice('warn', '该行尚未关联音视频文件');
        return;
      }
      if (row.locked) {
        showNotice('warn', '该行已锁定防覆盖，请先解锁后再对齐');
        return;
      }

      const preset = activePresetRef.current;
      const presetPack = getLanguagePack(preset.languageId);

      if (!isRowAlignable(row, presetPack)) {
        showNotice('warn', '该行尚未输入有效对齐文案，已自动跳过');
        return;
      }

      const bridge = getStudioBridge();
      if (!bridge) {
        showNotice('warn', '离线强对齐引擎需在桌面端运行');
        return;
      }

      setRows((prev) =>
        prev.map((r) =>
          r.id === rowId
            ? {
                ...r,
                status: 'processing',
                stage: 'decoding',
                progress: 5,
                error: null,
                subtitlePresetId: preset.id,
                languageId: preset.languageId,
              }
            : r,
        ),
      );

      try {
        const currentSettings = settingsRef.current;
        const mergedAlignment = buildAlignmentSettingsFromPreset(
          currentSettings.alignment,
          preset,
        );
        const res = await bridge.subtitleAlignRow({
          row,
          languageId: preset.languageId,
          settings: mergedAlignment,
          pronunciationDict: preset.pronunciationDict,
          exportSettings: currentSettings.export,
        });
        const nextCues = recomputeCueQaWithPreset(res.cues, preset);
        if (res.executionProvider) {
          setActiveProvider(res.executionProvider);
        }
        setRows((prev) =>
          prev.map((r) =>
            r.id === rowId
              ? {
                  ...r,
                  cues: nextCues,
                  status: 'done',
                  stage: 'done',
                  progress: 100,
                  durationMs: res.durationMs || r.durationMs,
                  outputPath: res.outputPath ?? r.outputPath,
                  subtitlePresetId: preset.id,
                  languageId: preset.languageId,
                  error: null,
                  updatedAt: Date.now(),
                }
              : r,
          ),
        );
        setActiveRowId(rowId);
        if (nextCues[0]) {
          setSelectedCueId(nextCues[0].id);
        }
        showNotice(
          'success',
          `${row.audioName} 对齐完成 (${nextCues.length} 条字幕)`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setRows((prev) =>
          prev.map((r) =>
            r.id === rowId
              ? { ...r, status: 'error', stage: 'error', progress: 0, error: msg }
              : r,
          ),
        );
        showNotice('error', `${row.audioName} 对齐失败: ${msg}`);
      }
    },
    [showNotice],
  );

  const startBatchAlignment = useCallback(
    async (mode: 'auto' | 'new' = 'auto') => {
      const bridge = getStudioBridge();
      if (!bridge) {
        showNotice('warn', '批量对齐引擎需在桌面端运行');
        return;
      }

      const currentSettings = settingsRef.current;
      const preset = activePresetRef.current;
      const presetPack = getLanguagePack(preset.languageId);
      const selected = selectedRowIdsRef.current;
      const candidateRows =
        mode === 'new'
          ? rowsRef.current.filter((r) => r.status !== 'done')
          : selected.size > 0
            ? rowsRef.current.filter((r) => selected.has(r.id))
            : rowsRef.current;

      const runnable = candidateRows.filter(
        (r) => isRowAlignable(r, presetPack) && !r.locked,
      );
      if (runnable.length === 0) {
        const allLocked = candidateRows.some(
          (r) => isRowAlignable(r, presetPack) && r.locked,
        );
        const emptyMsg = allLocked
          ? '所选可对齐行均已锁定防覆盖，请先解锁后再对齐'
          : mode === 'new'
            ? '没有未完成且含有效文案的新任务行'
            : selected.size > 0
              ? '所选行中没有可对齐的素材（需同时包含音视频和文案）'
              : '没有可对齐的素材（请确保已导入音视频并输入文案）';
        showNotice('warn', emptyMsg);
        return;
      }

      // Stamp active preset onto runnable unlocked rows before dispatching batch
      const candidateIdSet = new Set(runnable.map((r) => r.id));
      setRows((prev) =>
        prev.map((r) =>
          candidateIdSet.has(r.id)
            ? {
                ...r,
                subtitlePresetId: preset.id,
                languageId: preset.languageId,
              }
            : r,
        ),
      );

      setBatchRunning(true);
      try {
        const mergedAlignment = buildAlignmentSettingsFromPreset(
          currentSettings.alignment,
          preset,
        );
        const result = await bridge.subtitleRunBatch({
          rows: runnable,
          languageId: preset.languageId,
          settings: mergedAlignment,
          pronunciationDict: preset.pronunciationDict,
          exportSettings: currentSettings.export,
        });
        showNotice(
          result.failed > 0 ? 'warn' : 'success',
          `批量对齐完成：成功 ${result.completed}，跳过 ${result.skipped}，失败 ${result.failed}`,
        );
      } catch (err) {
        showNotice(
          'error',
          `批量对齐异常: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        setBatchRunning(false);
      }
    },
    [showNotice],
  );

  const cancelBatchAlign = useCallback(async () => {
    const bridge = getStudioBridge();
    if (!bridge) return;
    try {
      await bridge.subtitleCancelBatch();
      showNotice('info', '已请求停止批量对齐队列');
    } catch {
      // Ignore cancel errors
    } finally {
      setBatchRunning(false);
    }
  }, [showNotice]);

  const exportRowSrt = useCallback(
    async (rowId: string) => {
      const row = rowsRef.current.find((r) => r.id === rowId);
      if (!row || row.cues.length === 0) {
        showNotice('warn', '当前行暂无可导出的对齐字幕');
        return;
      }

      const currentSettings = settingsRef.current;
      const rowPreset = resolveSubtitlePreset(
        currentSettings,
        row.subtitlePresetId ?? activePresetRef.current.id,
      );
      const rowPack = getLanguagePack(rowPreset.languageId);
      const bridge = getStudioBridge();
      if (bridge) {
        try {
          const res = await bridge.subtitleExportSrt({
            rowId: row.id,
            audioPath: row.audioPath,
            audioName: row.audioName,
            cues: row.cues,
            languageId: rowPreset.languageId,
            exportSettings: currentSettings.export,
          });
          setRows((prev) =>
            prev.map((r) =>
              r.id === row.id
                ? { ...r, outputPath: res.outputPath, updatedAt: Date.now() }
                : r,
            ),
          );
          showNotice(
            'success',
            `已导出 SRT: ${extractBaseFilename(res.outputPath)}`,
          );
          return;
        } catch (err) {
          showNotice(
            'error',
            `导出失败: ${err instanceof Error ? err.message : String(err)}`,
          );
          return;
        }
      }

      const fileName = triggerBrowserSrtDownload(
        row.audioName,
        row.cues,
        currentSettings.export,
        rowPack,
      );
      showNotice('success', `已下载 ${fileName}`);
    },
    [showNotice],
  );

  const exportAllSrt = useCallback(async () => {
    const exportable = rowsRef.current.filter((r) => r.cues.length > 0);
    if (exportable.length === 0) {
      showNotice('warn', '当前没有已完成对齐的字幕可导出');
      return;
    }

    const currentSettings = settingsRef.current;
    const preset = activePresetRef.current;
    const bridge = getStudioBridge();
    if (bridge) {
      try {
        const res = await bridge.subtitleExportBatchSrt({
          rows: exportable,
          languageId: preset.languageId,
          exportSettings: currentSettings.export,
        });
        const map = new Map(
          res.exported.map((item) => [item.rowId, item.outputPath]),
        );
        setRows((prev) =>
          prev.map((r) => {
            const p = map.get(r.id);
            return p ? { ...r, outputPath: p, updatedAt: Date.now() } : r;
          }),
        );
        showNotice(
          'success',
          `批量导出完成，共生成 ${res.exported.length} 个 SRT 文件`,
        );
        return;
      } catch (err) {
        showNotice(
          'error',
          `批量导出失败: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }
    }

    for (const row of exportable) {
      const rowPreset = resolveSubtitlePreset(
        currentSettings,
        row.subtitlePresetId ?? preset.id,
      );
      triggerBrowserSrtDownload(
        row.audioName,
        row.cues,
        currentSettings.export,
        getLanguagePack(rowPreset.languageId),
      );
    }
    showNotice('success', `已触发下载 ${exportable.length} 个 SRT 文件`);
  }, [showNotice]);

  const revealRowFolder = useCallback(
    async (rowId: string) => {
      const row = rowsRef.current.find((r) => r.id === rowId);
      const targetPath = row?.outputPath || row?.audioPath;
      if (!targetPath) {
        showNotice('warn', '暂无可定位的本地文件路径');
        return;
      }
      const bridge = getStudioBridge();
      if (!bridge) {
        showNotice('warn', '打开文件所在目录需在桌面端运行');
        return;
      }
      try {
        await bridge.revealInFolder(targetPath);
      } catch (err) {
        showNotice(
          'error',
          `定位文件夹失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    [showNotice],
  );

  const activeRow = useMemo(
    () => rows.find((r) => r.id === activeRowId) ?? null,
    [rows, activeRowId],
  );

  const selectedCue = useMemo(
    () => activeRow?.cues.find((c) => c.id === selectedCueId) ?? null,
    [activeRow, selectedCueId],
  );

  const canUndoActiveRow = useMemo(() => {
    if (!activeRowId) return false;
    return (historyByRow[activeRowId]?.past.length ?? 0) > 0;
  }, [activeRowId, historyByRow]);

  const canRedoActiveRow = useMemo(() => {
    if (!activeRowId) return false;
    return (historyByRow[activeRowId]?.future.length ?? 0) > 0;
  }, [activeRowId, historyByRow]);

  const batchSummary = useMemo(() => {
    let doneCount = 0;
    let qaWarningCount = 0;
    let exportableCount = 0;
    let runnableAllCount = 0;
    let runnableSelectedCount = 0;
    let runnableNewCount = 0;

    for (const row of rows) {
      if (row.status === 'done') doneCount++;
      if (row.cues.length > 0) exportableCount++;
      const canRun = isRowAlignable(row, languagePack) && !row.locked;
      if (canRun) {
        runnableAllCount++;
        if (selectedRowIds.has(row.id)) runnableSelectedCount++;
        if (row.status !== 'done') runnableNewCount++;
      }
      qaWarningCount += countRowQaWarnings(row.cues);
    }

    return {
      totalCount: rows.length,
      doneCount,
      qaWarningCount,
      exportableCount,
      selectedCount: selectedRowIds.size,
      runnableCount:
        selectedRowIds.size > 0 ? runnableSelectedCount : runnableAllCount,
      runnableNewCount,
    };
  }, [rows, selectedRowIds, languagePack]);

  // Register unified top-bar controls via props.onRegisterToolbarActions
  const onRegisterRef = useRef(onRegisterToolbarActions);
  onRegisterRef.current = onRegisterToolbarActions;

  useEffect(() => {
    const register = onRegisterRef.current;
    if (!register) return;
    register({
      importMediaFiles,
      importMediaFolder,
      pasteScripts: () => pasteFromSystemClipboard(),
      openCleaner: () => setCleanerModalRowId(activeRowIdRef.current),
      openAlignmentSettings: () => onOpenAlignmentSettingsRef.current?.(),
      deleteSelected: removeSelectedRows,
      runNewBatchAlign: () => startBatchAlignment('new'),
      runBatchAlign: () => startBatchAlignment('auto'),
      cancelBatchAlign,
      exportAllSrt,
      running: batchRunning,
      rowCount: batchSummary.totalCount,
      doneCount: Math.max(batchSummary.doneCount, batchSummary.exportableCount),
      selectedCount: batchSummary.selectedCount,
      runnableCount: batchSummary.runnableCount,
      runnableNewCount: batchSummary.runnableNewCount,
      qaWarningCount: batchSummary.qaWarningCount,
      activePresetId,
      onChangeActivePreset: (presetId) => setActivePresetId(presetId),
    });
  }, [
    importMediaFiles,
    importMediaFolder,
    pasteFromSystemClipboard,
    removeSelectedRows,
    startBatchAlignment,
    cancelBatchAlign,
    exportAllSrt,
    batchRunning,
    batchSummary.totalCount,
    batchSummary.doneCount,
    batchSummary.exportableCount,
    batchSummary.selectedCount,
    batchSummary.runnableCount,
    batchSummary.runnableNewCount,
    batchSummary.qaWarningCount,
    activePresetId,
  ]);

  useEffect(() => {
    return () => {
      onRegisterRef.current?.(null);
    };
  }, []);

  return {
    activePresetId,
    setActivePresetId,
    activePreset,
    languagePack,
    rows,
    selectedRowIds,
    activeRowId,
    activeRow,
    selectedCueId,
    selectedCue,
    scrollRequest,
    waveforms,
    loadingWaveformRowIds,
    cleanerModalRowId,
    setCleanerModalRowId,
    notice,
    dismissNotice: () => setNotice(null),
    showNotice,
    batchRunning,
    activeProvider,
    batchSummary,
    isPlaying,
    playheadMs,
    loopCue,
    setLoopCue,
    playbackRate,
    setPlaybackRate,
    autoFollowPlayhead,
    setAutoFollowPlayhead,
    canUndoActiveRow,
    canRedoActiveRow,
    getRowHeight,
    setRowHeight,
    selectRow,
    selectCue,
    seekToMs,
    togglePlay,
    pausePlayback,
    playSelectedCue,
    playCueFromStart,
    importMediaFiles,
    importMediaFolder,
    handleDroppedFiles,
    sortRowsNatural,
    moveRow,
    removeRow,
    removeSelectedRows,
    toggleRowSelect,
    toggleAllSelected,
    updateRowScript,
    pasteClipboardAtRow,
    pasteFromSystemClipboard,
    toggleRowLock,
    toggleCueLock,
    updateRowCues,
    undoRowCues,
    redoRowCues,
    alignSingleRow,
    startBatchAlignment,
    runBatchAlign: startBatchAlignment,
    cancelBatchAlign,
    exportRowSrt,
    exportAllSrt,
    revealRowFolder,
  };
}
