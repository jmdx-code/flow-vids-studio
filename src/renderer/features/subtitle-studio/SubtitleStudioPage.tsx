import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FolderOpen,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { cleanAndSplitTextWithPreset } from '../../../domain/subtitle-presets';
import type { SubtitleStudioPageProps } from '../../../shared/api-contract';
import { DEFAULT_SUBTITLE_PRESETS } from '../../../shared/types';
import { useTtsPlayer } from '../../hooks/useTtsPlayer';
import {
  extractBaseFilename,
  findActiveCueAtTimeMs,
  getStudioBridge,
  useSubtitleStore,
} from '../../state/useSubtitleStore';
import { hasOpenModalDialog, isTextEditingTarget } from '../../lib/keyboard';
import { SubtitleBatchTable } from './SubtitleBatchTable';
import { SubtitleCueInspector } from './SubtitleCueInspector';
import { SubtitleEmptyState } from './SubtitleEmptyState';
import { SubtitleScriptCleanerModal } from './SubtitleScriptCleanerModal';

function formatExecutionProvider(provider?: string): string {
  switch (provider) {
    case 'dml':
      return 'DirectML GPU';
    case 'coreml':
      return 'CoreML GPU';
    case 'cuda':
      return 'CUDA GPU';
    case 'cpu':
      return 'CPU 离线';
    default:
      return '离线';
  }
}

export function SubtitleStudioPage(props: SubtitleStudioPageProps) {
  const {
    settings,
    components,
    initialRows,
    focusRowId,
    onPersistRows,
    onOpenSettings,
    onPatchSettings,
    onRegisterToolbarActions,
    onSynthesizeTts,
  } = props;

  const openPresetsSettings = () => {
    onOpenSettings('presets');
  };

  const [ttsSourceKey, setTtsSourceKey] = useState<string | null>(null);
  const pausePlaybackRef = useRef<(() => void) | null>(null);
  const ttsStopRef = useRef<(() => void) | null>(null);
  const showNoticeRef = useRef<
    ((kind: 'info' | 'success' | 'warn' | 'error', text: string) => void) | null
  >(null);

  const ttsPlayer = useTtsPlayer({
    onSynthesizeTts,
    onBeforePlay: () => {
      pausePlaybackRef.current?.();
    },
    onError: (msg) => {
      showNoticeRef.current?.('error', msg);
    },
  });
  ttsStopRef.current = ttsPlayer.stop;

  useEffect(() => {
    if (ttsPlayer.status === 'idle') {
      setTtsSourceKey(null);
    }
  }, [ttsPlayer.status]);

  const store = useSubtitleStore({
    settings,
    initialRows,
    focusRowId,
    onPersistRows,
    onRegisterToolbarActions,
    onOpenAlignmentSettings: openPresetsSettings,
    onBeforePlayAudio: () => {
      ttsStopRef.current?.();
    },
  });

  pausePlaybackRef.current = store.pausePlayback;
  showNoticeRef.current = store.showNotice;

  const {
    activePresetId,
    setActivePresetId,
    activePreset,
    languagePack,
    rows,
    selectedRowIds,
    activeRowId,
    activeRow,
    selectedCueId,
    scrollRequest,
    waveforms,
    cleanerModalRowId,
    setCleanerModalRowId,
    notice,
    dismissNotice,
    showNotice,
    activeProvider,
    batchSummary,
    isPlaying,
    playheadMs,
    loopCue,
    setLoopCue,
    playbackRate,
    setPlaybackRate,
    canUndoActiveRow,
    canRedoActiveRow,
    getRowHeight,
    setRowHeight,
    selectRow,
    selectCue,
    seekToMs,
    togglePlay,
    playSelectedCue,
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
    updateRowCues,
    undoRowCues,
    redoRowCues,
    alignSingleRow,
    exportRowSrt,
    revealRowFolder,
  } = store;

  const presets =
    settings.subtitlePresets && settings.subtitlePresets.length > 0
      ? settings.subtitlePresets
      : DEFAULT_SUBTITLE_PRESETS;

  // Global keyboard shortcuts scoped to Page 2 (ignored while typing inside inputs/textareas/selects)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && cleanerModalRowId !== undefined) {
        e.preventDefault();
        setCleanerModalRowId(undefined);
        return;
      }

      if (cleanerModalRowId !== undefined || hasOpenModalDialog()) return;
      if (isTextEditingTarget(e.target)) return;

      const isMod = e.ctrlKey || e.metaKey;

      if (isMod && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        undoRowCues();
        return;
      }

      if (
        (isMod && e.key.toLowerCase() === 'z' && e.shiftKey) ||
        (isMod && e.key.toLowerCase() === 'y')
      ) {
        e.preventDefault();
        redoRowCues();
        return;
      }

      if ((e.code === 'Space' || e.key === ' ') && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        void togglePlay();
        return;
      }

      if (
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowRight' ||
        e.key === 'Tab'
      ) {
        if (!activeRow || activeRow.cues.length === 0) return;

        e.preventDefault();
        const cues = activeRow.cues;
        const currIdx = cues.findIndex((c) => c.id === selectedCueId);
        const goPrev = e.key === 'ArrowLeft' || (e.key === 'Tab' && e.shiftKey);
        let nextIdx: number;
        if (currIdx < 0) {
          nextIdx = 0;
        } else if (goPrev) {
          nextIdx = Math.max(0, currIdx - 1);
        } else {
          nextIdx = Math.min(cues.length - 1, currIdx + 1);
        }
        const targetCue = cues[nextIdx];
        if (targetCue) {
          selectCue(activeRow.id, targetCue.id, false);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    cleanerModalRowId,
    setCleanerModalRowId,
    undoRowCues,
    redoRowCues,
    togglePlay,
    activeRow,
    selectedCueId,
    selectCue,
  ]);

  const handleChooseExportDir = async () => {
    const bridge = getStudioBridge();
    if (!bridge) {
      showNotice('warn', '选择本地导出目录需在桌面端运行');
      return;
    }
    try {
      const selectedDir = await bridge.selectDirectory('选择 SRT 批量导出目录');
      if (selectedDir) {
        await onPatchSettings({
          export: {
            outputMode: 'folder',
            outputDir: selectedDir,
          },
        });
        showNotice('success', `已更新 SRT 导出目录: ${selectedDir}`);
      }
    } catch (err) {
      showNotice(
        'error',
        `更新导出目录失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const persistCleanerPresetIfChanged = async (
    appliedPreset: typeof activePreset,
  ) => {
    const existing = presets.find((p) => p.id === appliedPreset.id);
    if (!existing) return;
    const changed =
      JSON.stringify(existing.cleaner) !==
      JSON.stringify(appliedPreset.cleaner);
    if (!changed) return;
    const updatedPresets = presets.map((p) =>
      p.id === appliedPreset.id
        ? { ...p, cleaner: { ...appliedPreset.cleaner }, updatedAt: Date.now() }
        : p,
    );
    await onPatchSettings({ subtitlePresets: updatedPresets });
  };

  const resolvedProvider = activeProvider ?? components.activeExecutionProvider;

  const playingCueId = useMemo(() => {
    if (!isPlaying || !activeRow || activeRow.cues.length === 0) return null;
    return findActiveCueAtTimeMs(activeRow.cues, playheadMs)?.id ?? null;
  }, [isPlaying, activeRow, playheadMs]);

  const handleSpeakTts = useCallback(
    (text: string, languageId: string, sourceKey: string) => {
      if (!onSynthesizeTts) return;
      const trimmed = text.trim();
      if (!trimmed) return;
      setTtsSourceKey(sourceKey);
      void ttsPlayer.speak(trimmed, languageId || 'auto');
    },
    [onSynthesizeTts, ttsPlayer],
  );

  const handleStopTts = useCallback(() => {
    ttsPlayer.stop();
    setTtsSourceKey(null);
  }, [ttsPlayer]);

  return (
    <div
      data-testid="subtitle-studio-page"
      className="flex-1 min-h-0 w-full flex flex-col bg-[#F5F7FA] text-[#1C2026] overflow-hidden relative"
    >
      {/* Slim h-8 Secondary Status Bar */}
      <div className="h-8 shrink-0 bg-[#FFFFFF] border-b border-[#DDE2EA] px-3 flex items-center justify-between gap-3 text-[11.5px] select-none">
        <div className="flex items-center gap-2.5 min-w-0">
          {components.allReady ? (
            <button
              type="button"
              onClick={() => onOpenSettings('components')}
              title="查看离线声学模型与加速设备"
              className="h-6 px-2 rounded-full bg-[#F0FDF4] border border-[#BBF7D0] text-[#15803D] text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap"
            >
              <CheckCircle2 className="w-3 h-3" />
              <span>
                本地模型就绪 · {formatExecutionProvider(resolvedProvider)}
              </span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onOpenSettings('components')}
              className="h-6 px-2 rounded-full bg-[#FEF3C7] border border-[#FDE68A] text-[#B45309] text-[11px] font-semibold inline-flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap"
            >
              <AlertTriangle className="w-3 h-3" />
              <span>
                {components.downloading
                  ? `组件下载中 ${Math.round(components.downloadProgress)}%`
                  : '模型待配置 · 离线'}
              </span>
            </button>
          )}

          <span className="h-3.5 w-px bg-[#DDE2EA] shrink-0" />

          <div className="font-mono-tabular text-[11px] text-[#5E6877] flex items-center gap-1.5 whitespace-nowrap">
            <span>
              <strong className="text-[#1C2026] font-semibold">
                {batchSummary.totalCount}
              </strong>{' '}
              素材
            </span>
            <span className="text-[#CBD5E1]">/</span>
            <span>
              <strong className="text-[#15803D] font-semibold">
                {batchSummary.doneCount}
              </strong>{' '}
              完成
            </span>
            <span className="text-[#CBD5E1]">/</span>
            <span>
              <strong
                className={`font-semibold ${
                  batchSummary.qaWarningCount > 0
                    ? 'text-[#D97706]'
                    : 'text-[#1C2026]'
                }`}
              >
                {batchSummary.qaWarningCount}
              </strong>{' '}
              疑点
            </span>
          </div>
        </div>

        {/* Right: Language Preset Dropdown & SRT Export Mode Toggle */}
        <div className="flex items-center gap-2 shrink-0">
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] text-[#5E6877] whitespace-nowrap">
              语种预设:
            </span>
            <select
              aria-label="字幕语种预设"
              data-testid="subtitle-preset-select"
              value={activePresetId}
              onChange={(e) => setActivePresetId(e.target.value)}
              className="h-6 max-w-[220px] rounded-[5px] border border-[#DDE2EA] bg-[#FFFFFF] px-2 text-[11px] font-medium text-[#1C2026] outline-none focus:border-[#2563EB] cursor-pointer"
            >
              {presets.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={openPresetsSettings}
              title="管理字幕语种预设、词典与对齐参数"
              className="h-6 w-6 rounded-[5px] bg-[#FFFFFF] border border-[#DDE2EA] hover:bg-[#EEF1F5] text-[#5E6877] hover:text-[#1C2026] inline-flex items-center justify-center cursor-pointer shrink-0"
            >
              <SlidersHorizontal className="w-3 h-3" />
            </button>
          </div>

          <span className="h-3.5 w-px bg-[#DDE2EA] shrink-0" />

          {/* Global SRT Export Mode Toggle */}
          <div className="inline-flex items-center rounded-[5px] border border-[#DDE2EA] bg-[#F5F7FA] p-0.5 shrink-0">
            <button
              type="button"
              onClick={() =>
                void onPatchSettings({ export: { outputMode: 'same_as_audio' } })
              }
              className={`h-5 px-2 rounded-[4px] text-[10.5px] font-medium cursor-pointer transition-colors whitespace-nowrap ${
                settings.export.outputMode === 'same_as_audio'
                  ? 'bg-[#FFFFFF] text-[#2563EB] shadow-xs'
                  : 'text-[#5E6877] hover:text-[#1C2026]'
              }`}
            >
              同目录导出
            </button>
            <button
              type="button"
              onClick={() => void handleChooseExportDir()}
              title={
                settings.export.outputMode === 'folder' &&
                settings.export.outputDir
                  ? `SRT 导出目录: ${settings.export.outputDir}（点击更换）`
                  : '点击选择自定义导出目录'
              }
              className={`h-5 px-2 rounded-[4px] text-[10.5px] font-medium inline-flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap max-w-[170px] ${
                settings.export.outputMode === 'folder'
                  ? 'bg-[#FFFFFF] text-[#2563EB] shadow-xs'
                  : 'text-[#5E6877] hover:text-[#1C2026]'
              }`}
            >
              <FolderOpen className="w-3 h-3 shrink-0" />
              <span className="truncate">
                {settings.export.outputMode === 'folder' &&
                settings.export.outputDir
                  ? extractBaseFilename(settings.export.outputDir)
                  : '自定义目录'}
              </span>
            </button>
          </div>
        </div>
      </div>

      {/* Main Content: Empty Onboarding OR 2-Section Split (Top Virtualized Table w/ Inline WaveformLane + Bottom Cue Inspector) */}
      {rows.length === 0 ? (
        <SubtitleEmptyState
          components={components}
          languagePack={languagePack}
          activePreset={activePreset}
          onImportFiles={() => void importMediaFiles()}
          onImportFolder={() => void importMediaFolder()}
          onDropFiles={(files) => void handleDroppedFiles(files)}
          onPasteClipboard={(startIdx, clip) =>
            pasteClipboardAtRow(startIdx, clip)
          }
          onPasteFromButton={() => void pasteFromSystemClipboard(0)}
          onOpenSettings={onOpenSettings}
        />
      ) : (
        <main className="flex-1 min-h-0 flex flex-col overflow-hidden">
          <SubtitleBatchTable
            rows={rows}
            selectedRowIds={selectedRowIds}
            activeRowId={activeRowId}
            selectedCueId={selectedCueId}
            scrollRequest={scrollRequest}
            isPlaying={isPlaying}
            playheadMs={playheadMs}
            loopCue={loopCue}
            playbackRate={playbackRate}
            minGapMs={activePreset.alignment.minGapMs}
            waveforms={waveforms}
            languagePack={languagePack}
            getRowHeight={getRowHeight}
            onSetRowHeight={setRowHeight}
            onSelectRow={selectRow}
            onSelectCue={(rowId, cueId) => selectCue(rowId, cueId, false)}
            onToggleRowSelect={toggleRowSelect}
            onToggleAllSelected={toggleAllSelected}
            onSortNatural={sortRowsNatural}
            onMoveRow={moveRow}
            onRemoveRow={removeRow}
            onRemoveSelectedRows={removeSelectedRows}
            onToggleRowLock={toggleRowLock}
            onUpdateRowScript={(rowId, raw) => updateRowScript(rowId, raw)}
            onPasteClipboard={(startIdx, clip) =>
              pasteClipboardAtRow(startIdx, clip)
            }
            onPasteFromButton={(startIdx) =>
              void pasteFromSystemClipboard(startIdx)
            }
            onOpenRowCleaner={(rowId) => setCleanerModalRowId(rowId)}
            onAlignRow={(rowId) => void alignSingleRow(rowId)}
            onExportRowSrt={(rowId) => void exportRowSrt(rowId)}
            onRevealRowFolder={(rowId) => void revealRowFolder(rowId)}
            onDropFiles={(files) => void handleDroppedFiles(files)}
            onTogglePlay={(rowId) => void togglePlay(rowId)}
            onToggleLoopCue={() => setLoopCue((l) => !l)}
            onChangePlaybackRate={setPlaybackRate}
            onSeekMs={(rowId, ms) => void seekToMs(rowId, ms, false)}
            onUpdateCues={updateRowCues}
            ttsAvailable={Boolean(onSynthesizeTts)}
            ttsStatus={ttsPlayer.status}
            ttsSourceKey={ttsSourceKey}
            onSpeakTts={handleSpeakTts}
            onStopTts={handleStopTts}
          />

          <SubtitleCueInspector
            activeRow={activeRow}
            selectedCueId={selectedCueId}
            isPlaying={isPlaying}
            playingCueId={playingCueId}
            languagePack={languagePack}
            activePreset={activePreset}
            minGapMs={activePreset.alignment.minGapMs}
            canUndo={canUndoActiveRow}
            canRedo={canRedoActiveRow}
            onSelectCue={(rowId, cueId) => selectCue(rowId, cueId, false)}
            onUpdateCues={updateRowCues}
            onUndo={() => undoRowCues()}
            onRedo={() => redoRowCues()}
            onToggleRowLock={toggleRowLock}
            onExportCurrentSrt={(rowId) => void exportRowSrt(rowId)}
            onPlaySelectedCue={() => void playSelectedCue()}
            ttsAvailable={Boolean(onSynthesizeTts)}
            ttsStatus={ttsPlayer.status}
            ttsSourceKey={ttsSourceKey}
            onSpeakTts={handleSpeakTts}
            onStopTts={handleStopTts}
          />
        </main>
      )}

      {/* Script Cleaner Modal */}
      {cleanerModalRowId !== undefined && (
        <SubtitleScriptCleanerModal
          rows={rows}
          selectedRowIds={selectedRowIds}
          initialRowId={cleanerModalRowId}
          presets={presets}
          activePreset={activePreset}
          onClose={() => setCleanerModalRowId(undefined)}
          onApplyToSingleRow={(rowId, cleanedText, lines, appliedPreset) => {
            updateRowScript(rowId, cleanedText, lines);
            setActivePresetId(appliedPreset.id);
            void persistCleanerPresetIfChanged(appliedPreset);
            setCleanerModalRowId(undefined);
            showNotice('success', `已应用清洗断行（共 ${lines.length} 行）`);
          }}
          onApplyToBatchRows={(rowIds, appliedPreset) => {
            let updatedCount = 0;
            for (const rowId of rowIds) {
              const target = rows.find((r) => r.id === rowId);
              if (!target || !target.rawScript.trim()) continue;
              const cleaned = cleanAndSplitTextWithPreset(
                target.rawScript,
                appliedPreset,
              );
              updateRowScript(target.id, cleaned.cleanedText, cleaned.lines);
              updatedCount++;
            }
            setActivePresetId(appliedPreset.id);
            void persistCleanerPresetIfChanged(appliedPreset);
            setCleanerModalRowId(undefined);
            showNotice(
              'success',
              `已批量清洗并重分行 ${updatedCount} 个素材文案`,
            );
          }}
        />
      )}

      {/* Non-intrusive Status Toast */}
      {notice && (
        <div
          role="status"
          className={`fixed bottom-3 left-4 z-50 max-w-md px-3.5 py-2 rounded-[6px] border shadow-md flex items-center gap-2.5 text-[12px] font-medium ${
            notice.kind === 'error'
              ? 'bg-[#FEE2E2] border-[#FECACA] text-[#B91C1C]'
              : notice.kind === 'warn'
                ? 'bg-[#FEF3C7] border-[#FDE68A] text-[#B45309]'
                : notice.kind === 'success'
                  ? 'bg-[#DCFCE7] border-[#BBF7D0] text-[#15803D]'
                  : 'bg-[#FFFFFF] border-[#DDE2EA] text-[#1C2026]'
          }`}
        >
          <span className="truncate">{notice.text}</span>
          <button
            type="button"
            onClick={dismissNotice}
            aria-label="关闭提示"
            className="opacity-70 hover:opacity-100 cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
