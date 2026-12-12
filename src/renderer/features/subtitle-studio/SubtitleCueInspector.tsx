import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Download,
  Loader2,
  Lock,
  LockOpen,
  Play,
  Redo2,
  SkipForward,
  Square,
  Undo2,
  Volume2,
} from 'lucide-react';
import type { LanguagePack } from '../../../domain/language-packs/types';
import { clampCueResize } from '../../../shared/natural-sort';
import { formatSrtTime, parseSrtTime } from '../../../shared/srt';
import type {
  SubtitleBatchRow,
  SubtitleCue,
  SubtitleLanguagePreset,
} from '../../../shared/types';
import {
  countRowQaWarnings,
  formatShortSeconds,
  qaFlagLabel,
} from '../../state/useSubtitleStore';

export interface SubtitleCueInspectorProps {
  activeRow: SubtitleBatchRow | null;
  selectedCueId: string | null;
  isPlaying?: boolean;
  playingCueId?: string | null;
  languagePack: LanguagePack;
  activePreset: SubtitleLanguagePreset;
  minGapMs: number;
  canUndo: boolean;
  canRedo: boolean;
  onSelectCue: (rowId: string, cueId: string) => void;
  onUpdateCues: (
    rowId: string,
    cues: SubtitleCue[],
    options?: { recordUndo?: boolean },
  ) => void;
  onUndo: () => void;
  onRedo: () => void;
  onToggleRowLock: (rowId: string) => void;
  onExportCurrentSrt: (rowId: string) => void;
  onPlaySelectedCue: () => void;
  ttsAvailable?: boolean;
  ttsStatus?: 'idle' | 'loading' | 'playing';
  ttsSourceKey?: string | null;
  onSpeakTts?: (text: string, languageId: string, sourceKey: string) => void;
  onStopTts?: () => void;
}

export function SubtitleCueInspector({
  activeRow,
  selectedCueId,
  isPlaying = false,
  playingCueId = null,
  languagePack,
  activePreset,
  minGapMs,
  canUndo,
  canRedo,
  onSelectCue,
  onUpdateCues,
  onUndo,
  onRedo,
  onToggleRowLock,
  onExportCurrentSrt,
  onPlaySelectedCue,
  ttsAvailable = false,
  ttsStatus = 'idle',
  ttsSourceKey = null,
  onSpeakTts,
  onStopTts,
}: SubtitleCueInspectorProps) {
  const [panelHeight, setPanelHeight] = useState(326);
  const [collapsed, setCollapsed] = useState(false);
  const [filterMode, setFilterMode] = useState<'all' | 'qa'>('all');
  const [startDraft, setStartDraft] = useState('');
  const [endDraft, setEndDraft] = useState('');
  const [selectedCueText, setSelectedCueText] = useState('');

  const sectionRef = useRef<HTMLElement | null>(null);
  const cueTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const rowElementMapRef = useRef<Map<string, HTMLTableRowElement>>(new Map());

  const cues = activeRow?.cues ?? [];
  const qaCount = useMemo(() => countRowQaWarnings(cues), [cues]);
  const maxUnitsPerSecQa = activePreset.alignment.maxUnitsPerSecQa;
  const isBurmese = languagePack.id === 'my';
  const unitLabel = isBurmese ? '音节' : '词';

  const displayedCues = useMemo(() => {
    if (filterMode === 'qa') {
      return cues.filter((c) => c.qa && c.qa.severity !== 'ok');
    }
    return cues;
  }, [cues, filterMode]);

  const selectedCueIndex = useMemo(
    () => cues.findIndex((c) => c.id === selectedCueId),
    [cues, selectedCueId],
  );
  const selectedCue =
    selectedCueIndex >= 0 ? cues[selectedCueIndex] : undefined;

  useEffect(() => {
    setSelectedCueText('');
  }, [selectedCue?.id]);

  useEffect(() => {
    if (selectedCue) {
      setStartDraft(formatSrtTime(selectedCue.startMs));
      setEndDraft(formatSrtTime(selectedCue.endMs));
    } else {
      setStartDraft('');
      setEndDraft('');
    }
  }, [selectedCue]);

  // Auto-scroll active / currently spoken cue row into view
  useEffect(() => {
    const targetCueId = isPlaying && playingCueId ? playingCueId : selectedCueId;
    if (!targetCueId || collapsed) return;
    const el = rowElementMapRef.current.get(targetCueId);
    if (el) {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [isPlaying, playingCueId, selectedCueId, collapsed]);

  // Vertical Panel Resizer (190..520, default 304)
  const startResizePanel = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startY = e.clientY;
    const initialH = panelHeight;

    const onMove = (ev: globalThis.MouseEvent) => {
      const delta = startY - ev.clientY;
      setPanelHeight(Math.min(520, Math.max(190, initialH + delta)));
      if (collapsed) setCollapsed(false);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const nudgeEdge = (edge: 'start' | 'end', deltaMs: number) => {
    if (!activeRow || selectedCueIndex < 0 || !selectedCue) return;
    const targetMs =
      (edge === 'start' ? selectedCue.startMs : selectedCue.endMs) + deltaMs;
    const nextCues = clampCueResize(
      activeRow.cues,
      selectedCueIndex,
      edge,
      targetMs,
      {
        minDurationMs: 100,
        minGapMs,
        maxDurationMs: activeRow.durationMs ?? undefined,
      },
    );
    onUpdateCues(activeRow.id, nextCues);
  };

  const commitTimestampDraft = (edge: 'start' | 'end') => {
    if (!activeRow || selectedCueIndex < 0 || !selectedCue) return;
    const raw = edge === 'start' ? startDraft : endDraft;
    try {
      const parsedMs = parseSrtTime(raw);
      const nextCues = clampCueResize(
        activeRow.cues,
        selectedCueIndex,
        edge,
        parsedMs,
        {
          minDurationMs: 100,
          minGapMs,
          maxDurationMs: activeRow.durationMs ?? undefined,
        },
      );
      onUpdateCues(activeRow.id, nextCues);
    } catch {
      setStartDraft(formatSrtTime(selectedCue.startMs));
      setEndDraft(formatSrtTime(selectedCue.endMs));
    }
  };

  const updateCueText = (nextText: string) => {
    if (!activeRow || selectedCueIndex < 0 || !selectedCue) return;
    const nextCues = activeRow.cues.map((c, idx) =>
      idx === selectedCueIndex ? { ...c, text: nextText } : c,
    );
    onUpdateCues(activeRow.id, nextCues);
  };

  const snapToNextCue = () => {
    if (!activeRow || selectedCueIndex < 0 || !selectedCue) return;
    const nextCue = activeRow.cues[selectedCueIndex + 1];
    if (!nextCue) return;
    const targetEndMs = Math.max(
      selectedCue.startMs + 100,
      nextCue.startMs - minGapMs,
    );
    const nextCues = clampCueResize(
      activeRow.cues,
      selectedCueIndex,
      'end',
      targetEndMs,
      {
        minDurationMs: 100,
        minGapMs,
        maxDurationMs: activeRow.durationMs ?? undefined,
      },
    );
    onUpdateCues(activeRow.id, nextCues);
  };

  if (!activeRow) {
    return (
      <section className="h-9 shrink-0 bg-[#FFFFFF] border-t border-[#DDE2EA] px-4 flex items-center justify-between text-[12px] text-[#5E6877]">
        <span>选中任意已完成对齐的视频行，在此查看逐句字幕表与精确时间微调</span>
        <span className="px-2 py-0.5 rounded bg-[#EEF1F5] border border-[#DDE2EA] font-mono-tabular text-[11px]">
          未选择素材
        </span>
      </section>
    );
  }

  const nextCueExists =
    selectedCueIndex >= 0 && selectedCueIndex < cues.length - 1;
  const durationMs = selectedCue
    ? Math.max(0, selectedCue.endMs - selectedCue.startMs)
    : 0;
  const unitsCount = selectedCue
    ? selectedCue.qa?.syllableCount ?? languagePack.countUnits(selectedCue.text)
    : 0;
  const cps =
    selectedCue?.qa?.syllablesPerSec ??
    (durationMs > 0 ? (unitsCount * 1000) / durationMs : 0);

  const cueTtsSourceKey = 'cue-inspector';
  const isCueTtsActive = ttsSourceKey === cueTtsSourceKey && ttsStatus !== 'idle';
  const isSelectedCuePlaying = Boolean(
    isPlaying && selectedCue && playingCueId === selectedCue.id,
  );

  return (
    <section
      ref={sectionRef}
      style={{ height: collapsed ? '40px' : `${panelHeight}px` }}
      className="shrink-0 overflow-hidden bg-[#FFFFFF] border-t border-[#DDE2EA] flex flex-col relative select-none"
    >
      {/* Draggable Vertical Splitter Handle */}
      <div
        onMouseDown={startResizePanel}
        title="上下拖拽调整底部字幕工作区高度"
        className="h-[6px] -mt-[3px] w-full cursor-ns-resize hover:bg-[#2563EB]/25 flex items-center justify-center z-20 shrink-0"
      >
        <div className="w-12 h-[3px] rounded-full bg-[#CBD5E1]" />
      </div>

      {/* Header Bar */}
      <div className="h-9 shrink-0 bg-[#EEF1F5] border-b border-[#DDE2EA] px-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="text-[12px] font-semibold text-[#1C2026] truncate">
            {activeRow.audioName}
          </span>
          <span className="text-[11px] text-[#5E6877] font-mono-tabular whitespace-nowrap">
            共 {cues.length} 条字幕片段
          </span>

          <div className="h-4 w-px bg-[#DDE2EA]" />

          {/* Filter Tabs */}
          <div className="inline-flex rounded-[6px] bg-[#FFFFFF] border border-[#DDE2EA] p-0.5">
            <button
              type="button"
              onClick={() => setFilterMode('all')}
              className={`px-2 py-0.5 rounded-[4px] text-[11px] font-medium cursor-pointer transition-colors ${
                filterMode === 'all'
                  ? 'bg-[#DCEEFF] text-[#2563EB]'
                  : 'text-[#5E6877] hover:text-[#1C2026]'
              }`}
            >
              全部 {cues.length}
            </button>
            <button
              type="button"
              onClick={() => setFilterMode('qa')}
              className={`px-2 py-0.5 rounded-[4px] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer transition-colors ${
                filterMode === 'qa'
                  ? 'bg-[#FEF3C7] text-[#B45309]'
                  : 'text-[#5E6877] hover:text-[#1C2026]'
              }`}
            >
              <span>仅看疑点</span>
              <span
                className={`px-1 rounded font-mono-tabular text-[10px] ${
                  qaCount > 0
                    ? 'bg-[#F59E0B] text-white'
                    : 'bg-[#EEF1F5] text-[#5E6877]'
                }`}
              >
                {qaCount}
              </span>
            </button>
          </div>
        </div>

        {/* Right Header Controls */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="cue-undo-button"
            onClick={onUndo}
            disabled={!canUndo}
            title="撤销时间轴/文本修改 (Ctrl/Cmd+Z)"
            className="h-7 w-7 rounded-[6px] bg-[#FFFFFF] border border-[#DDE2EA] hover:bg-[#F5F7FA] disabled:opacity-40 text-[#1C2026] inline-flex items-center justify-center cursor-pointer"
          >
            <Undo2 className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            data-testid="cue-redo-button"
            onClick={onRedo}
            disabled={!canRedo}
            title="重做修改 (Ctrl/Cmd+Y)"
            className="h-7 w-7 rounded-[6px] bg-[#FFFFFF] border border-[#DDE2EA] hover:bg-[#F5F7FA] disabled:opacity-40 text-[#1C2026] inline-flex items-center justify-center cursor-pointer"
          >
            <Redo2 className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={() => onToggleRowLock(activeRow.id)}
            className={`h-7 px-2.5 rounded-[6px] border text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
              activeRow.locked
                ? 'bg-[#DCFCE7] border-[#BBF7D0] text-[#15803D]'
                : 'bg-[#FFFFFF] border-[#DDE2EA] hover:bg-[#F5F7FA] text-[#1C2026]'
            }`}
          >
            {activeRow.locked ? (
              <Lock className="w-3 h-3" />
            ) : (
              <LockOpen className="w-3 h-3 text-[#5E6877]" />
            )}
            <span>锁定防重跑覆盖</span>
          </button>

          <button
            type="button"
            data-testid="cue-export-current"
            onClick={() => onExportCurrentSrt(activeRow.id)}
            disabled={cues.length === 0}
            className="h-7 px-3 rounded-[6px] bg-[#2563EB] hover:bg-[#1D4ED8] disabled:bg-[#93C5FD] text-white text-[11px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>导出当前 SRT</span>
          </button>

          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            title={collapsed ? '展开逐句字幕面板' : '收起逐句字幕面板'}
            className="h-7 w-7 rounded-[6px] bg-[#FFFFFF] border border-[#DDE2EA] hover:bg-[#F5F7FA] text-[#5E6877] inline-flex items-center justify-center cursor-pointer"
          >
            {collapsed ? (
              <ChevronUp className="w-3.5 h-3.5" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" />
            )}
          </button>
        </div>
      </div>

      {/* Main Split Body (~70% Table / ~30% Inspector) */}
      {!collapsed && (
        <div className="flex-1 min-h-0 flex">
          {/* Left 70%: 6-Column Cue Table */}
          <div className="w-[70%] min-w-0 h-full overflow-y-auto bg-[#FFFFFF]">
            {displayedCues.length === 0 ? (
              <div className="h-full flex items-center justify-center text-[12px] text-[#5E6877]">
                {cues.length === 0
                  ? '该行尚未对齐生成字幕时间轴，点击顶部「批量对齐全部」或行内对齐按钮即可生成。'
                  : '当前筛选条件下没有疑点字幕。'}
              </div>
            ) : (
              <table className="w-full border-collapse text-left">
                <thead className="sticky top-0 z-10 bg-[#EEF1F5] border-b border-[#DDE2EA] text-[11px] font-semibold text-[#5E6877]">
                  <tr>
                    <th className="py-1.5 px-2.5 w-12 font-mono-tabular">#</th>
                    <th className="py-1.5 px-2.5 w-28 font-mono-tabular">
                      起始时间
                    </th>
                    <th className="py-1.5 px-2.5 w-28 font-mono-tabular">
                      结束时间
                    </th>
                    <th className="py-1.5 px-2.5 w-20 font-mono-tabular">
                      时长
                    </th>
                    <th className="py-1.5 px-2.5 w-32">状态</th>
                    <th className="py-1.5 px-2.5">
                      字幕文本 ({languagePack.nativeName.toUpperCase()})
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#DDE2EA]">
                  {displayedCues.map((cue, idx) => {
                    const isSelected = cue.id === selectedCueId;
                    const isPlayingCue = Boolean(
                      isPlaying && playingCueId === cue.id,
                    );
                    const durMs = Math.max(0, cue.endMs - cue.startMs);
                    const hasQa = Boolean(cue.qa && cue.qa.severity !== 'ok');
                    const primaryFlag = cue.qa?.flags[0];

                    return (
                      <tr
                        key={cue.id}
                        ref={(el) => {
                          if (el) {
                            rowElementMapRef.current.set(cue.id, el);
                          } else {
                            rowElementMapRef.current.delete(cue.id);
                          }
                        }}
                        data-testid={`subtitle-cue-row-${idx}`}
                        data-active={isSelected ? 'true' : 'false'}
                        data-playing={isPlayingCue ? 'true' : 'false'}
                        onClick={() => onSelectCue(activeRow.id, cue.id)}
                        onDoubleClick={() => {
                          onSelectCue(activeRow.id, cue.id);
                          onPlaySelectedCue();
                        }}
                        className={`cursor-pointer transition-colors text-[12px] ${
                          isPlayingCue
                            ? 'bg-[#CFE5FF] ring-1 ring-inset ring-[#2563EB]/45'
                            : isSelected
                              ? 'bg-[#DCEEFF]'
                              : hasQa
                                ? 'bg-[#FFFBEB]/60 hover:bg-[#FEF3C7]/60'
                                : 'hover:bg-[#F5F7FA]'
                        }`}
                      >
                        <td className="py-1.5 px-2.5 font-mono-tabular text-[11px] text-[#5E6877]">
                          {isPlayingCue ? (
                            <span className="font-bold text-[#1D4ED8] inline-flex items-center gap-0.5">
                              ▶ {cue.index}
                            </span>
                          ) : isSelected ? (
                            <span className="font-bold text-[#2563EB]">
                              ▸ {cue.index}
                            </span>
                          ) : (
                            cue.index
                          )}
                        </td>
                        <td
                          className={`py-1.5 px-2.5 font-mono-tabular text-[11px] ${
                            isPlayingCue || isSelected
                              ? 'font-semibold text-[#2563EB]'
                              : 'text-[#1C2026]'
                          }`}
                        >
                          {formatSrtTime(cue.startMs)}
                        </td>
                        <td
                          className={`py-1.5 px-2.5 font-mono-tabular text-[11px] ${
                            isPlayingCue || isSelected
                              ? 'font-semibold text-[#2563EB]'
                              : 'text-[#1C2026]'
                          }`}
                        >
                          {formatSrtTime(cue.endMs)}
                        </td>
                        <td
                          className={`py-1.5 px-2.5 font-mono-tabular text-[11px] ${
                            hasQa
                              ? 'font-semibold text-[#B45309]'
                              : 'text-[#5E6877]'
                          }`}
                        >
                          {formatShortSeconds(durMs)}
                        </td>
                        <td className="py-1.5 px-2.5">
                          <div className="flex items-center gap-1 flex-wrap">
                            {isPlayingCue && (
                              <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#2563EB] text-white text-[10px] font-medium whitespace-nowrap">
                                <Volume2 className="w-2.5 h-2.5" />
                                朗读中
                              </span>
                            )}
                            {hasQa && primaryFlag ? (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#FEF3C7] border border-[#FDE68A] text-[#B45309] text-[10px] font-semibold whitespace-nowrap">
                                <AlertTriangle className="w-2.5 h-2.5" />
                                {qaFlagLabel(primaryFlag)}
                              </span>
                            ) : !isPlayingCue && isSelected ? (
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-[#2563EB] text-white text-[10px] font-medium whitespace-nowrap">
                                选中编辑
                              </span>
                            ) : !isPlayingCue ? (
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-[#DCFCE7] border border-[#BBF7D0] text-[#15803D] text-[10px] font-medium whitespace-nowrap">
                                正常
                              </span>
                            ) : null}
                          </div>
                        </td>
                        <td
                          onMouseUp={() => {
                            if (typeof window === 'undefined') return;
                            const sel = window.getSelection()?.toString().trim() ?? '';
                            if (sel) {
                              setSelectedCueText(sel);
                            }
                          }}
                          className={`py-1.5 px-2.5 font-myanmar text-[13px] select-text ${
                            isPlayingCue || isSelected
                              ? 'font-medium text-[#1D4ED8]'
                              : 'text-[#1C2026]'
                          }`}
                        >
                          {cue.text}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          {/* Right 30%: Selected Cue Detail Card */}
          <div className="w-[30%] min-w-[270px] h-full border-l border-[#DDE2EA] bg-[#FFFFFF] p-2 flex flex-col justify-between overflow-y-auto">
            {selectedCue ? (
              <>
                <div className="space-y-1 shrink-0">
                  <div className="flex items-center justify-between gap-1.5">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          isSelectedCuePlaying
                            ? 'bg-[#22C55E] animate-pulse'
                            : 'bg-[#2563EB]'
                        }`}
                      />
                      <span
                        data-testid="cue-inspector-heading"
                        className="text-[12px] font-semibold text-[#1C2026] truncate"
                      >
                        Cue #{selectedCue.index} 详细属性调整
                      </span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {isSelectedCuePlaying && (
                        <span className="px-1.5 py-0.5 rounded bg-[#DCFCE7] border border-[#BBF7D0] text-[#15803D] text-[10px] font-medium whitespace-nowrap">
                          播放中
                        </span>
                      )}
                      <span className="px-1.5 py-0.5 rounded bg-[#DCEEFF] text-[#2563EB] font-mono-tabular text-[10px] font-semibold">
                        ID: {selectedCue.index}/{cues.length}
                      </span>
                    </div>
                  </div>

                  {/* Cue Textarea + Selected-Text Read-Aloud Button */}
                  <div>
                    <div className="flex items-center justify-between gap-1.5 mb-0.5">
                      <label className="text-[10.5px] font-medium text-[#5E6877] truncate">
                        字幕文本内容 ({languagePack.displayName})
                      </label>
                      {ttsAvailable && onSpeakTts && (
                        <button
                          type="button"
                          data-testid="cue-inspector-tts-btn"
                          disabled={
                            !isCueTtsActive &&
                            !selectedCueText.trim() &&
                            !selectedCue.text.trim()
                          }
                          onMouseDown={(e) => {
                            // Preserve textarea/table selection highlight before click fires
                            e.preventDefault();
                          }}
                          onClick={() => {
                            if (isCueTtsActive) {
                              onStopTts?.();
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
                            if (!picked) {
                              picked = selectedCueText.trim();
                            }
                            if (!picked && typeof window !== 'undefined') {
                              const domSel = window.getSelection();
                              const domText = domSel?.toString().trim() ?? '';
                              if (
                                domText &&
                                sectionRef.current &&
                                domSel?.anchorNode &&
                                sectionRef.current.contains(domSel.anchorNode)
                              ) {
                                picked = domText;
                              }
                            }
                            const textToSpeak = picked || selectedCue.text.trim();
                            if (textToSpeak) {
                              onSpeakTts(
                                textToSpeak,
                                languagePack.id || 'auto',
                                cueTtsSourceKey,
                              );
                            }
                          }}
                          title={
                            isCueTtsActive
                              ? '停止当前朗读'
                              : selectedCueText.trim()
                                ? '朗读当前选中的文案片段'
                                : '选中部分文字可局部朗读，未选中时朗读本条整句'
                          }
                          className={`inline-flex h-5 shrink-0 items-center gap-1 rounded-[5px] border px-1.5 text-[10px] font-medium whitespace-nowrap transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
                            isCueTtsActive && ttsStatus === 'playing'
                              ? 'border-[#2563EB] bg-[#2563EB] text-white hover:bg-[#1D4ED8]'
                              : isCueTtsActive && ttsStatus === 'loading'
                                ? 'border-[#93C5FD] bg-[#EFF6FF] text-[#1D4ED8]'
                                : selectedCueText.trim()
                                  ? 'border-[#86EFAC] bg-[#F0FDF4] text-[#15803D] hover:bg-[#DCFCE7]'
                                  : 'border-[#DDE2EA] bg-[#FFFFFF] text-[#1C2026] hover:border-[#93C5FD] hover:bg-[#EFF6FF] hover:text-[#1D4ED8]'
                          }`}
                        >
                          {isCueTtsActive && ttsStatus === 'loading' ? (
                            <>
                              <Loader2 className="w-2.5 h-2.5 animate-spin" />
                              <span>合成中…</span>
                            </>
                          ) : isCueTtsActive && ttsStatus === 'playing' ? (
                            <>
                              <Square className="w-2 h-2 fill-current" />
                              <span>停止朗读</span>
                            </>
                          ) : (
                            <>
                              <Volume2 className="w-2.5 h-2.5" />
                              <span>
                                {selectedCueText.trim() ? '朗读选中' : '朗读整句'}
                              </span>
                            </>
                          )}
                        </button>
                      )}
                    </div>
                    <textarea
                      ref={cueTextareaRef}
                      data-testid="cue-inspector-text"
                      value={selectedCue.text}
                      onChange={(e) => {
                        updateCueText(e.target.value);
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
                      rows={2}
                      spellCheck={false}
                      className="w-full h-10 resize-none rounded-[6px] border border-[#DDE2EA] focus:border-[#2563EB] focus:ring-1 focus:ring-[#2563EB] bg-[#F5F7FA]/50 px-2 py-1 font-myanmar text-[12.5px] leading-snug text-[#1C2026] outline-none select-text"
                    />
                  </div>

                  {/* Start Time + -50ms / +50ms */}
                  <div>
                    <label className="block text-[10px] font-semibold uppercase tracking-wide text-[#5E6877] mb-0.5">
                      起始时间 (START TIME)
                    </label>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        data-testid="cue-nudge-start-minus"
                        onClick={() => nudgeEdge('start', -50)}
                        className="h-[26px] px-2 rounded-[6px] bg-[#FFFFFF] border border-[#DDE2EA] hover:bg-[#EEF1F5] font-mono-tabular text-[11px] text-[#1C2026] cursor-pointer shrink-0"
                      >
                        -50ms
                      </button>
                      <input
                        type="text"
                        aria-label="开始时间"
                        value={startDraft}
                        onChange={(e) => setStartDraft(e.target.value)}
                        onBlur={() => commitTimestampDraft('start')}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') commitTimestampDraft('start');
                        }}
                        className="flex-1 min-w-0 h-[26px] px-2 rounded-[6px] border border-[#DDE2EA] focus:border-[#2563EB] text-center font-mono-tabular text-[11.5px] font-semibold text-[#1C2026] outline-none"
                      />
                      <button
                        type="button"
                        data-testid="cue-nudge-start-plus"
                        onClick={() => nudgeEdge('start', 50)}
                        className="h-[26px] px-2 rounded-[6px] bg-[#FFFFFF] border border-[#DDE2EA] hover:bg-[#EEF1F5] font-mono-tabular text-[11px] text-[#1C2026] cursor-pointer shrink-0"
                      >
                        +50ms
                      </button>
                    </div>
                  </div>

                  {/* End Time + -50ms / +50ms */}
                  <div>
                    <label className="block text-[10px] font-semibold uppercase tracking-wide text-[#5E6877] mb-0.5">
                      结束时间 (END TIME)
                    </label>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        data-testid="cue-nudge-end-minus"
                        onClick={() => nudgeEdge('end', -50)}
                        className="h-[26px] px-2 rounded-[6px] bg-[#FFFFFF] border border-[#DDE2EA] hover:bg-[#EEF1F5] font-mono-tabular text-[11px] text-[#1C2026] cursor-pointer shrink-0"
                      >
                        -50ms
                      </button>
                      <input
                        type="text"
                        aria-label="结束时间"
                        value={endDraft}
                        onChange={(e) => setEndDraft(e.target.value)}
                        onBlur={() => commitTimestampDraft('end')}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') commitTimestampDraft('end');
                        }}
                        className="flex-1 min-w-0 h-[26px] px-2 rounded-[6px] border border-[#DDE2EA] focus:border-[#2563EB] text-center font-mono-tabular text-[11.5px] font-semibold text-[#1C2026] outline-none"
                      />
                      <button
                        type="button"
                        data-testid="cue-nudge-end-plus"
                        onClick={() => nudgeEdge('end', 50)}
                        className="h-[26px] px-2 rounded-[6px] bg-[#FFFFFF] border border-[#DDE2EA] hover:bg-[#EEF1F5] font-mono-tabular text-[11px] text-[#1C2026] cursor-pointer shrink-0"
                      >
                        +50ms
                      </button>
                    </div>
                  </div>
                </div>

                {/* Footer Metrics & Quick Actions */}
                <div className="pt-1.5 mt-1 border-t border-[#DDE2EA] space-y-1 shrink-0">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-[#5E6877]">
                      持续时长:{' '}
                      <strong className="font-mono-tabular text-[#1C2026]">
                        {formatShortSeconds(durationMs)}
                      </strong>
                    </span>
                    <span
                      title={`当前预设语速上限: ${maxUnitsPerSecQa} ${unitLabel}/秒`}
                      className={`px-1.5 py-0.5 rounded border font-mono-tabular text-[10px] font-medium ${
                        cps > maxUnitsPerSecQa
                          ? 'bg-[#FEF3C7] border-[#FDE68A] text-[#B45309]'
                          : 'bg-[#DCFCE7] border-[#BBF7D0] text-[#15803D]'
                      }`}
                    >
                      {isBurmese ? 'CPS' : '语速'}: {cps.toFixed(1)} ·{' '}
                      {cps > maxUnitsPerSecQa ? '偏快' : '良好'}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      data-testid="cue-play-from-here"
                      onClick={onPlaySelectedCue}
                      disabled={!activeRow.audioPath}
                      className="h-7 px-2 rounded-[6px] bg-[#FFFFFF] border border-[#DDE2EA] hover:bg-[#EEF1F5] disabled:opacity-40 text-[#1C2026] text-[11px] font-medium inline-flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap"
                    >
                      <Play className="w-3 h-3 text-[#2563EB] shrink-0" />
                      <span>试听本句 (Space)</span>
                    </button>

                    <button
                      type="button"
                      onClick={snapToNextCue}
                      disabled={!nextCueExists}
                      className="h-7 px-2 rounded-[6px] bg-[#FFFFFF] border border-[#DDE2EA] hover:bg-[#EEF1F5] disabled:opacity-40 text-[#1C2026] text-[11px] font-medium inline-flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap"
                    >
                      <SkipForward className="w-3 h-3 text-[#22C55E] shrink-0" />
                      <span>紧贴下句前 {minGapMs}ms</span>
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <div className="h-full flex items-center justify-center text-center text-[12px] text-[#5E6877] px-4">
                点击左侧字幕行或上方波形块以查看和微调单句时间戳
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
