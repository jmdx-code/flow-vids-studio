import { useMemo, useState } from 'react';
import { Check, Info, RotateCcw, Sparkles, X } from 'lucide-react';
import { isLikelyZawgyi } from '../../../domain/language-packs/myanmar';
import { getLanguagePack } from '../../../domain/language-packs/registry';
import { cleanAndSplitTextWithPreset } from '../../../domain/subtitle-presets';
import type {
  SubtitleBatchRow,
  SubtitleCleanerPreset,
  SubtitleLanguagePreset,
} from '../../../shared/types';

export interface SubtitleScriptCleanerModalProps {
  rows: SubtitleBatchRow[];
  selectedRowIds: Set<string>;
  initialRowId: string | null;
  presets: ReadonlyArray<SubtitleLanguagePreset>;
  activePreset: SubtitleLanguagePreset;
  onClose: () => void;
  onApplyToSingleRow: (
    rowId: string,
    cleanedText: string,
    lines: string[],
    appliedPreset: SubtitleLanguagePreset,
  ) => void;
  onApplyToBatchRows: (
    rowIds: string[],
    appliedPreset: SubtitleLanguagePreset,
  ) => void;
}

const SAMPLE_BY_LANGUAGE: Record<string, string> = {
  my: `🌟 နှစ်သစ်မှာ သခင်ဘုရားရဲ့ ကျေးဇူးတော်အားဖြင့် ခွန်အားသစ်များ ရရှိပါစေ။ အသက်တာသစ်တွင် အောင်မြင်မှုအပေါင်း ခံစားရပါစေသော်။

00:00:15,000 --> 00:00:18,500

👇 ဒီဟာ ဒီနှစ်သစ်မှာ ကျွန်တော်တို့ ဆွဲကိုင်ရယူရမယ့် ဝိညာဉ်ရေးရာ အခွင့်အာဏာ ဖြစ်ပါတယ်။`,
  en: `✨ Welcome to this brand new tutorial! Today we are going to walk through every step clearly so you can master the full workflow quickly.

00:00:15,000 --> 00:00:18,500

Let us jump straight into the first demonstration and inspect the timing details.`,
  es: `✨ ¡Bienvenidos a este nuevo episodio! Hoy vamos a repasar paso a paso cómo mantener el ritmo y la claridad en cada subtítulo.

00:00:15,000 --> 00:00:18,500

Empecemos con el primer ejemplo práctico para revisar la sincronización completa.`,
};

function getSampleRawForLanguage(languageId: string): string {
  return (
    SAMPLE_BY_LANGUAGE[languageId] ??
    SAMPLE_BY_LANGUAGE['en'] ??
    ''
  );
}

export function SubtitleScriptCleanerModal({
  rows,
  selectedRowIds,
  initialRowId,
  presets,
  activePreset,
  onClose,
  onApplyToSingleRow,
  onApplyToBatchRows,
}: SubtitleScriptCleanerModalProps) {
  const activeRow =
    rows.find((r) => r.id === initialRowId) ?? rows[0] ?? null;

  const [selectedPresetId, setSelectedPresetId] = useState<string>(
    activePreset.id,
  );
  const [languageFilter, setLanguageFilter] = useState<string>('all');

  const selectedPreset = useMemo(
    () =>
      presets.find((p) => p.id === selectedPresetId) ??
      presets.find((p) => p.id === activePreset.id) ??
      activePreset,
    [presets, selectedPresetId, activePreset],
  );

  const [cleanerDraft, setCleanerDraft] = useState<SubtitleCleanerPreset>(() => ({
    ...selectedPreset.cleaner,
  }));

  const [rawDraft, setRawDraft] = useState<string>(
    activeRow?.rawScript.trim()
      ? activeRow.rawScript
      : getSampleRawForLanguage(selectedPreset.languageId),
  );

  const languagePack = useMemo(
    () => getLanguagePack(selectedPreset.languageId),
    [selectedPreset.languageId],
  );
  const isBurmese = languagePack.id === 'my';
  const unitLabel = isBurmese ? '音节' : '词';

  const availableLanguages = useMemo(() => {
    const seen = new Map<string, string>();
    for (const p of presets) {
      if (!seen.has(p.languageId)) {
        seen.set(p.languageId, getLanguagePack(p.languageId).nativeName);
      }
    }
    return Array.from(seen.entries()).map(([id, label]) => ({ id, label }));
  }, [presets]);

  const filteredPresets = useMemo(() => {
    if (languageFilter === 'all') return presets;
    return presets.filter((p) => p.languageId === languageFilter);
  }, [presets, languageFilter]);

  const handleSelectPreset = (preset: SubtitleLanguagePreset) => {
    setSelectedPresetId(preset.id);
    setCleanerDraft({ ...preset.cleaner });
    // If preview is still showing a sample (no row script), swap to the target language sample
    if (!activeRow?.rawScript.trim()) {
      const isCurrentlySample = Object.values(SAMPLE_BY_LANGUAGE).some(
        (s) => s.trim() === rawDraft.trim(),
      );
      if (isCurrentlySample || !rawDraft.trim()) {
        setRawDraft(getSampleRawForLanguage(preset.languageId));
      }
    }
  };

  const effectivePreset = useMemo<SubtitleLanguagePreset>(
    () => ({
      ...selectedPreset,
      cleaner: cleanerDraft,
    }),
    [selectedPreset, cleanerDraft],
  );

  const batchTargetRows = useMemo(() => {
    const checked = rows.filter((r) => selectedRowIds.has(r.id));
    return checked.length > 0 ? checked : rows;
  }, [rows, selectedRowIds]);

  const rawHasZawgyi = useMemo(
    () => (isBurmese ? isLikelyZawgyi(rawDraft) : false),
    [isBurmese, rawDraft],
  );

  const preview = useMemo(
    () => cleanAndSplitTextWithPreset(rawDraft, effectivePreset),
    [rawDraft, effectivePreset],
  );

  const avgUnits = useMemo(() => {
    if (preview.lineUnits.length === 0) return 0;
    const sum = preview.lineUnits.reduce((a, b) => a + b, 0);
    return Number((sum / preview.lineUnits.length).toFixed(1));
  }, [preview.lineUnits]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="原始文案清洗与智能分行"
      className="fixed inset-0 z-50 bg-[#1C2026]/40 flex items-center justify-center p-4"
    >
      <div className="w-full max-w-[1080px] h-[86vh] max-h-[780px] rounded-[8px] bg-[#FFFFFF] border border-[#DDE2EA] shadow-xl flex flex-col overflow-hidden">
        {/* Modal Header */}
        <div className="h-14 shrink-0 bg-[#FFFFFF] border-b border-[#DDE2EA] px-5 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-8 h-8 rounded-[6px] bg-[#DCEEFF] text-[#2563EB] flex items-center justify-center shrink-0">
              <Sparkles className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="text-[14px] font-semibold text-[#1C2026]">
                  原始文案清洗与智能分行
                </h2>
                <span className="px-2 py-0.5 rounded-[4px] bg-[#EEF1F5] border border-[#DDE2EA] font-mono-tabular text-[11px] text-[#5E6877]">
                  {languagePack.displayName}
                </span>
              </div>
              <p className="text-[11px] text-[#5E6877] truncate">
                当前预览对象：
                <strong className="text-[#1C2026] font-medium">
                  {activeRow ? activeRow.audioName : '示例文案（尚未导入行）'}
                </strong>
                {batchTargetRows.length > 0 &&
                  ` · 可批量应用到 ${batchTargetRows.length} 个项目`}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="关闭弹窗"
            className="w-8 h-8 rounded-[6px] hover:bg-[#EEF1F5] text-[#5E6877] inline-flex items-center justify-center cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Language Preset Pills Bar (from settings.subtitlePresets) */}
        <div className="shrink-0 bg-[#FFFFFF] border-b border-[#DDE2EA] px-5 py-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-medium text-[#5E6877] mr-1">
              语种预设:
            </span>
            {availableLanguages.length > 1 && (
              <div className="inline-flex rounded-[5px] bg-[#F5F7FA] border border-[#DDE2EA] p-0.5 mr-1">
                <button
                  type="button"
                  onClick={() => setLanguageFilter('all')}
                  className={`px-2 py-0.5 rounded-[4px] text-[10.5px] font-medium cursor-pointer ${
                    languageFilter === 'all'
                      ? 'bg-[#FFFFFF] text-[#1C2026] shadow-xs'
                      : 'text-[#5E6877] hover:text-[#1C2026]'
                  }`}
                >
                  全部语种
                </button>
                {availableLanguages.map((lang) => (
                  <button
                    key={lang.id}
                    type="button"
                    onClick={() => setLanguageFilter(lang.id)}
                    className={`px-2 py-0.5 rounded-[4px] text-[10.5px] font-medium cursor-pointer ${
                      languageFilter === lang.id
                        ? 'bg-[#FFFFFF] text-[#2563EB] shadow-xs'
                        : 'text-[#5E6877] hover:text-[#1C2026]'
                    }`}
                  >
                    {lang.label}
                  </button>
                ))}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-1.5">
              {filteredPresets.map((preset) => {
                const isSelected = preset.id === selectedPreset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => handleSelectPreset(preset)}
                    className={`px-2.5 py-1 rounded-[5px] border text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      isSelected
                        ? 'bg-[#2563EB] border-[#2563EB] text-white'
                        : 'bg-[#F5F7FA] border-[#DDE2EA] text-[#1C2026] hover:bg-[#EEF1F5]'
                    }`}
                  >
                    {preset.name}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Rule Controls Bar */}
        <div className="shrink-0 bg-[#F5F7FA] border-b border-[#DDE2EA] px-5 py-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            {/* Zawgyi / Legacy Encoding Fix (shown cleanly for Burmese preset) */}
            {isBurmese && (
              <label className="inline-flex items-center gap-2 text-[12px] text-[#1C2026] cursor-pointer">
                <input
                  type="checkbox"
                  checked={cleanerDraft.fixLegacyEncoding}
                  onChange={(e) =>
                    setCleanerDraft((o) => ({
                      ...o,
                      fixLegacyEncoding: e.target.checked,
                    }))
                  }
                  className="w-4 h-4 accent-[#2563EB] rounded cursor-pointer"
                />
                <span className="font-medium">
                  自动检测并修复 Zawgyi → Unicode
                </span>
                <span
                  className={`px-2 py-0.5 rounded-[4px] text-[10px] font-medium border ${
                    preview.zawgyiConverted
                      ? 'bg-[#FEF3C7] border-[#FDE68A] text-[#B45309]'
                      : rawHasZawgyi
                        ? 'bg-[#FEE2E2] border-[#FECACA] text-[#B91C1C]'
                        : 'bg-[#DCFCE7] border-[#BBF7D0] text-[#15803D]'
                  }`}
                >
                  {preview.zawgyiConverted
                    ? '已检测到 Zawgyi 并自动转换'
                    : rawHasZawgyi
                      ? '检测到 Zawgyi（建议勾选修复）'
                      : '原生 Unicode · 未检测到 Zawgyi 乱码'}
                </span>
              </label>
            )}

            {/* Blank & Timestamp Strip */}
            <label className="inline-flex items-center gap-2 text-[12px] text-[#1C2026] cursor-pointer">
              <input
                type="checkbox"
                checked={cleanerDraft.cleanBlankAndTimestamps}
                onChange={(e) =>
                  setCleanerDraft((o) => ({
                    ...o,
                    cleanBlankAndTimestamps: e.target.checked,
                  }))
                }
                className="w-4 h-4 accent-[#2563EB] rounded cursor-pointer"
              />
              <span className="font-medium">
                清理多余空行与误粘贴时间轴/序号
              </span>
              <span className="font-mono-tabular text-[11px] text-[#5E6877]">
                (已过滤 {preview.strippedArtifactsCount} 处噪点)
              </span>
            </label>

            {/* Emoji Mode */}
            <div className="inline-flex items-center gap-2">
              <span className="text-[12px] text-[#5E6877]">Emoji 处理:</span>
              <div className="inline-flex rounded-[6px] bg-[#FFFFFF] border border-[#DDE2EA] p-0.5">
                <button
                  type="button"
                  onClick={() =>
                    setCleanerDraft((o) => ({ ...o, emojiMode: 'keep' }))
                  }
                  className={`px-2.5 py-0.5 rounded-[4px] text-[11px] font-medium cursor-pointer ${
                    cleanerDraft.emojiMode === 'keep'
                      ? 'bg-[#DCEEFF] text-[#2563EB]'
                      : 'text-[#5E6877]'
                  }`}
                >
                  保留 Emoji
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setCleanerDraft((o) => ({ ...o, emojiMode: 'strip' }))
                  }
                  className={`px-2.5 py-0.5 rounded-[4px] text-[11px] font-medium cursor-pointer ${
                    cleanerDraft.emojiMode === 'strip'
                      ? 'bg-[#DCEEFF] text-[#2563EB]'
                      : 'text-[#5E6877]'
                  }`}
                >
                  剥离全部表情符
                </button>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-[#DDE2EA]">
            <div className="flex flex-wrap items-center gap-4">
              <label className="inline-flex items-center gap-2 text-[12px] text-[#1C2026] cursor-pointer">
                <input
                  type="checkbox"
                  checked={cleanerDraft.autoSplit}
                  onChange={(e) =>
                    setCleanerDraft((o) => ({
                      ...o,
                      autoSplit: e.target.checked,
                    }))
                  }
                  className="w-4 h-4 accent-[#2563EB] rounded cursor-pointer"
                />
                <span className="font-medium">
                  {isBurmese
                    ? '启用缅文音节安全自动断行'
                    : `启用 ${languagePack.nativeName} 智能平衡断行`}
                </span>
                {isBurmese && (
                  <span className="px-1.5 py-0.5 rounded bg-[#EEF1F5] border border-[#DDE2EA] text-[10px] text-[#5E6877]">
                    Virama/Asat 辅音堆叠零破坏
                  </span>
                )}
              </label>

              <div className="inline-flex items-center gap-2.5">
                <span className="text-[12px] text-[#5E6877]">
                  每行目标{unitLabel}上限:
                </span>
                <span className="px-2 py-0.5 rounded bg-[#DCEEFF] text-[#2563EB] font-mono-tabular text-[11px] font-semibold">
                  {cleanerDraft.maxUnitsPerLine} {unitLabel}
                </span>
                <input
                  type="range"
                  min={4}
                  max={32}
                  step={1}
                  disabled={!cleanerDraft.autoSplit}
                  value={cleanerDraft.maxUnitsPerLine}
                  onChange={(e) =>
                    setCleanerDraft((o) => ({
                      ...o,
                      maxUnitsPerLine: Number(e.target.value),
                    }))
                  }
                  className="w-28 accent-[#2563EB] cursor-pointer disabled:opacity-40"
                />
                <span className="font-mono-tabular text-[10px] text-[#5E6877]">
                  范围 4–32
                </span>
              </div>

              <label className="inline-flex items-center gap-1.5 text-[12px] text-[#1C2026] cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!cleanerDraft.autoSplit}
                  checked={cleanerDraft.preferPunctuationBreaks}
                  onChange={(e) =>
                    setCleanerDraft((o) => ({
                      ...o,
                      preferPunctuationBreaks: e.target.checked,
                    }))
                  }
                  className="w-4 h-4 accent-[#2563EB] rounded cursor-pointer disabled:opacity-40"
                />
                <span>
                  {isBurmese
                    ? '优先按标点+空格、标点、空格、语义边界断句'
                    : '优先按标点+空格、标点、空格断行'}
                </span>
              </label>
            </div>

            <button
              type="button"
              onClick={() => setCleanerDraft({ ...selectedPreset.cleaner })}
              className="text-[11px] font-medium text-[#2563EB] hover:underline inline-flex items-center gap-1 cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              <span>重置为预设默认</span>
            </button>
          </div>
        </div>

        {/* Side-by-Side Raw vs Cleaned Preview */}
        <div className="flex-1 min-h-0 grid grid-cols-2 divide-x divide-[#DDE2EA]">
          {/* Left: Raw Text */}
          <div className="min-h-0 flex flex-col bg-[#FFFFFF]">
            <div className="h-9 shrink-0 bg-[#EEF1F5] border-b border-[#DDE2EA] px-4 flex items-center justify-between text-[11px]">
              <span className="font-semibold text-[#1C2026] flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-[#F59E0B]" />
                处理前 · 原始粘贴文案
              </span>
              <span className="font-mono-tabular text-[#5E6877]">
                可直接在此编辑原文
              </span>
            </div>
            <div className="flex-1 min-h-0 p-4">
              <textarea
                value={rawDraft}
                onChange={(e) => setRawDraft(e.target.value)}
                spellCheck={false}
                placeholder="在此粘贴原始字幕段落..."
                className="w-full h-full resize-none rounded-[6px] border border-[#DDE2EA] focus:border-[#2563EB] focus:ring-1 focus:ring-[#2563EB] bg-[#F5F7FA]/50 p-3 font-myanmar text-[13.5px] text-[#1C2026] outline-none"
              />
            </div>
          </div>

          {/* Right: Cleaned Line-by-Line Preview */}
          <div className="min-h-0 flex flex-col bg-[#FFFFFF]">
            <div className="h-9 shrink-0 bg-[#EEF1F5] border-b border-[#DDE2EA] px-4 flex items-center justify-between text-[11px]">
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-semibold text-[#1C2026] flex items-center gap-1.5 shrink-0">
                  <span className="w-2 h-2 rounded-full bg-[#22C55E]" />
                  处理后 · 断行字幕预览
                </span>
                <span className="px-2 py-0.5 rounded bg-[#DCEEFF] text-[#2563EB] font-mono-tabular text-[10px] font-semibold truncate">
                  共 {preview.lines.length} 行 · 平均 {avgUnits} {unitLabel}/行
                </span>
              </div>
              <div className="flex items-center gap-2 text-[10px] font-mono-tabular shrink-0">
                <span className="text-[#15803D]">
                  ● 合规 (≤{cleanerDraft.maxUnitsPerLine})
                </span>
                <span className="text-[#B45309]">
                  ● 超限 (&gt;{cleanerDraft.maxUnitsPerLine})
                </span>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2 bg-[#F5F7FA]/40">
              {preview.lines.length === 0 ? (
                <div className="h-full flex items-center justify-center text-[12px] text-[#5E6877]">
                  清洗结果为空，请在左侧输入字幕文案。
                </div>
              ) : (
                preview.lines.map((line, idx) => {
                  const units = preview.lineUnits[idx] ?? 0;
                  const overLimit = units > cleanerDraft.maxUnitsPerLine;
                  return (
                    <div
                      key={`${idx}-${line.slice(0, 12)}`}
                      className="rounded-[6px] border border-[#DDE2EA] bg-[#FFFFFF] px-3 py-2 flex items-start justify-between gap-3"
                    >
                      <div className="flex items-start gap-2.5 min-w-0">
                        <span className="font-mono-tabular text-[11px] font-semibold text-[#5E6877] pt-0.5 shrink-0">
                          {String(idx + 1).padStart(2, '0')}
                        </span>
                        <p className="font-myanmar text-[13.5px] text-[#1C2026] break-words">
                          {line}
                        </p>
                      </div>
                      <span
                        className={`shrink-0 px-2 py-0.5 rounded-[4px] border font-mono-tabular text-[10px] font-semibold whitespace-nowrap ${
                          overLimit
                            ? 'bg-[#FEF3C7] border-[#FDE68A] text-[#B45309]'
                            : 'bg-[#DCFCE7] border-[#BBF7D0] text-[#15803D]'
                        }`}
                      >
                        {units} {unitLabel}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {/* Footer Actions */}
        <div className="h-14 shrink-0 bg-[#F5F7FA] border-t border-[#DDE2EA] px-5 flex items-center justify-between gap-4">
          <div className="flex items-center gap-1.5 text-[11px] text-[#5E6877] min-w-0">
            <Info className="w-3.5 h-3.5 text-[#2563EB] shrink-0" />
            <span className="truncate">
              展示文本原样导出 SRT；强对齐引擎运行时会自动剥离标点与 Emoji 进行声学对齐。
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="h-8 px-3.5 rounded-[6px] bg-[#FFFFFF] border border-[#DDE2EA] hover:bg-[#EEF1F5] text-[#1C2026] text-[12px] font-medium cursor-pointer"
            >
              取消
            </button>

            <button
              type="button"
              disabled={!activeRow || preview.lines.length === 0}
              onClick={() => {
                if (!activeRow) return;
                onApplyToSingleRow(
                  activeRow.id,
                  preview.cleanedText,
                  preview.lines,
                  effectivePreset,
                );
              }}
              className="h-8 px-3.5 rounded-[6px] bg-[#FFFFFF] border border-[#DDE2EA] hover:bg-[#EEF1F5] disabled:opacity-45 text-[#1C2026] text-[12px] font-medium cursor-pointer"
            >
              仅应用到当前行
            </button>

            <button
              type="button"
              disabled={batchTargetRows.length === 0}
              onClick={() =>
                onApplyToBatchRows(
                  batchTargetRows.map((r) => r.id),
                  effectivePreset,
                )
              }
              className="h-8 px-4 rounded-[6px] bg-[#2563EB] hover:bg-[#1D4ED8] disabled:bg-[#93C5FD] text-white text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Check className="w-3.5 h-3.5" />
              <span>
                批量应用到{selectedRowIds.size > 0 ? '已勾选' : '全部'}行 (
                {batchTargetRows.length})
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
