import { useState, type ClipboardEvent, type DragEvent } from 'react';
import {
  AlertTriangle,
  ClipboardPaste,
  FileAudio,
  FolderOpen,
  Scissors,
  Settings,
  Table2,
  Waves,
} from 'lucide-react';
import type { LanguagePack } from '../../../domain/language-packs/types';
import type { ClipboardInput } from '../../../shared/clipboard-parser';
import type {
  ComponentCenterStatus,
  SubtitleLanguagePreset,
} from '../../../shared/types';

export interface SubtitleEmptyStateProps {
  components: ComponentCenterStatus;
  languagePack: LanguagePack;
  activePreset: SubtitleLanguagePreset;
  onImportFiles: () => void;
  onImportFolder: () => void;
  onDropFiles: (files: File[]) => void;
  onPasteClipboard: (startIndex: number, input: ClipboardInput) => void;
  onPasteFromButton: () => void;
  onOpenSettings: (
    tab?: 'templates' | 'presets' | 'automation' | 'components',
  ) => void;
}

function getPreviewSamples(langId: string): {
  row1: string;
  badge1: string;
  row2: string;
  badge2: string;
  wave1: string;
  wave2: string;
} {
  if (langId === 'my') {
    return {
      row1: 'မင်္ဂလာပါရှင်၊ ဒီကနေ့မှာတော့ ကျွန်မတို့ရဲ့...',
      badge1: '12 SYLL',
      row2: 'အစီအစဉ်အသစ်ကို စတင်မိတ်ဆက်ပေးပါမယ်။',
      badge2: '15 SYLL',
      wave1: 'မင်္ဂလာပါ...',
      wave2: 'ဒီကနေ့မှာတော့...',
    };
  }
  if (langId === 'es') {
    return {
      row1: 'Hola a todos, hoy vamos a comenzar con...',
      badge1: '8 WORDS',
      row2: 'Este nuevo episodio explica cada paso.',
      badge2: '6 WORDS',
      wave1: 'Hola a todos...',
      wave2: 'Este nuevo episodio...',
    };
  }
  return {
    row1: 'Welcome everyone, today we will walk through...',
    badge1: '7 WORDS',
    row2: 'Let us inspect the subtitle timing clearly.',
    badge2: '7 WORDS',
    wave1: 'Welcome everyone...',
    wave2: 'Let us inspect...',
  };
}

export function SubtitleEmptyState({
  components,
  languagePack,
  activePreset,
  onImportFiles,
  onImportFolder,
  onDropFiles,
  onPasteClipboard,
  onPasteFromButton,
  onOpenSettings,
}: SubtitleEmptyStateProps) {
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [pasteFocused, setPasteFocused] = useState(false);

  const missingComponents: string[] = [];
  if (!components.ffmpeg.ready) missingComponents.push('FFmpeg');
  if (!components.ffprobe.ready) missingComponents.push('ffprobe');
  if (!components.mmsFa.ready) missingComponents.push('MMS-FA 声学模型');
  if (!components.sileroVad.ready) missingComponents.push('Silero VAD');

  const samples = getPreviewSamples(languagePack.id);
  const isBurmese = languagePack.id === 'my';

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isDraggingOver) setIsDraggingOver(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.currentTarget === e.target) {
      setIsDraggingOver(false);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length > 0) {
      onDropFiles(files);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLDivElement>) => {
    const html = e.clipboardData.getData('text/html');
    const plain = e.clipboardData.getData('text/plain');
    if (html || plain) {
      e.preventDefault();
      onPasteClipboard(0, { html, plain });
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#F5F7FA] overflow-hidden">
      {/* Offline Component Readiness Hint Banner (only shown when models or FFmpeg are missing) */}
      {!components.allReady && (
        <div className="shrink-0 bg-[#FEF3C7] border-b border-[#FDE68A] px-4 py-1.5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0 text-[12px] text-[#92400E]">
            <AlertTriangle className="w-4 h-4 text-[#B45309] shrink-0" />
            <span className="font-medium truncate">
              {components.downloading
                ? `正在下载离线组件: ${components.downloadingLabel ?? '准备中'} (${Math.round(components.downloadProgress)}%)`
                : `离线字幕引擎尚未就绪，缺少组件：${missingComponents.join(' / ') || '离线依赖'}`}
            </span>
          </div>
          <button
            type="button"
            onClick={() => onOpenSettings('components')}
            className="h-6 px-2.5 rounded-[5px] bg-[#FFFFFF] border border-[#F59E0B]/50 hover:bg-[#FFFBEB] text-[#92400E] text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0"
          >
            <Settings className="w-3 h-3" />
            <span>打开组件中心</span>
          </button>
        </div>
      )}

      {/* Sticky 3-column Header */}
      <div className="h-9 shrink-0 bg-[#EEF1F5] border-b border-[#DDE2EA] flex items-center text-[11px] font-semibold tracking-wide text-[#5E6877] select-none">
        <div className="w-[27%] min-w-[250px] h-full px-3 border-r border-[#DDE2EA] flex items-center justify-between">
          <span className="text-[#1C2026]">音视频队列 (0)</span>
          <span className="font-mono-tabular text-[10px] text-[#5E6877]">
            A/V SOURCE
          </span>
        </div>
        <div className="w-[34%] min-w-[290px] h-full px-3 border-r border-[#DDE2EA] flex items-center justify-between">
          <span className="text-[#1C2026]">
            原文案 (支持 Google 表格批量粘贴)
          </span>
          <span className="font-mono-tabular text-[10px] text-[#5E6877]">
            TSV / CSV
          </span>
        </div>
        <div className="flex-1 min-w-[360px] h-full px-3 flex items-center justify-between">
          <span className="text-[#1C2026]">可视化波形时间轴</span>
          <div className="flex items-center gap-3 font-mono-tabular text-[10px]">
            <span className="inline-flex items-center gap-1">
              <span className="w-1.5 h-1.5 rounded-full bg-[#84CC16]" />
              SPEECH CUES
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-1.5 h-1.5 rounded-full bg-[#22C55E]" />
              START SYNC
            </span>
          </div>
        </div>
      </div>

      {/* 3-Column Full-Width Body */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Column 1: Audio/Video Dropzone */}
        <div
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`w-[27%] min-w-[250px] h-full border-r border-[#DDE2EA] p-4 flex flex-col justify-between transition-colors ${
            isDraggingOver ? 'bg-[#EFF6FF]' : 'bg-[#FFFFFF]'
          }`}
        >
          <div
            className={`flex-1 rounded-[8px] border border-dashed flex flex-col items-center justify-center p-5 text-center transition-colors ${
              isDraggingOver
                ? 'border-[#2563EB] bg-[#DCEEFF]/40'
                : 'border-[#CBD5E1] bg-[#F5F7FA]/60'
            }`}
          >
            <div className="w-11 h-11 rounded-[8px] bg-[#DCEEFF] text-[#2563EB] flex items-center justify-center mb-3">
              <FileAudio className="w-5 h-5" />
            </div>
            <p className="text-[14px] font-semibold text-[#1C2026] mb-1">
              拖入本地音视频或文件夹
            </p>
            <p className="text-[12px] text-[#5E6877] mb-0.5">
              支持 MP4 / MOV / WAV / MP3 / M4A
            </p>
            <p className="text-[11px] text-[#5E6877] mb-4">
              按文件名自然排序自动建立队列
            </p>

            <div className="flex items-center gap-2">
              <button
                type="button"
                data-testid="empty-import-files"
                onClick={onImportFiles}
                className="h-8 px-3 rounded-[6px] bg-[#FFFFFF] border border-[#DDE2EA] hover:bg-[#EEF1F5] text-[#1C2026] text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
              >
                <FileAudio className="w-3.5 h-3.5 text-[#2563EB]" />
                <span>选择文件</span>
              </button>
              <button
                type="button"
                data-testid="empty-import-folder"
                onClick={onImportFolder}
                className="h-8 px-3 rounded-[6px] bg-[#FFFFFF] border border-[#DDE2EA] hover:bg-[#EEF1F5] text-[#1C2026] text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
              >
                <FolderOpen className="w-3.5 h-3.5 text-[#5E6877]" />
                <span>选择文件夹</span>
              </button>
            </div>
            <p className="text-[11px] text-[#5E6877] mt-3">
              或直接将素材拖放到此区域
            </p>
          </div>
        </div>

        {/* Column 2: Google Sheets Paste Zone */}
        <div
          data-testid="empty-paste-zone"
          tabIndex={0}
          onPaste={handlePaste}
          onFocus={() => setPasteFocused(true)}
          onBlur={() => setPasteFocused(false)}
          className={`w-[34%] min-w-[290px] h-full border-r border-[#DDE2EA] bg-[#FFFFFF] p-4 flex flex-col justify-between outline-none transition-shadow ${
            pasteFocused ? 'ring-2 ring-inset ring-[#2563EB]' : ''
          }`}
        >
          <div className="space-y-3">
            <div className="rounded-[8px] border border-[#DDE2EA] bg-[#F5F7FA] p-3.5">
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[#1C2026]">
                  <Table2 className="w-4 h-4 text-[#22C55E]" />
                  <span>直接从 Google 表格整列粘贴</span>
                </div>
                <span className="px-2 py-0.5 rounded-[4px] bg-[#DCFCE7] border border-[#BBF7D0] text-[#15803D] text-[10px] font-medium whitespace-nowrap">
                  Google Sheets 兼容
                </span>
              </div>
              <p className="text-[12px] text-[#5E6877] leading-relaxed">
                在 Google Sheets 复制整列或多行文案后，点击此处按{' '}
                <kbd className="px-1.5 py-0.5 rounded bg-[#FFFFFF] border border-[#DDE2EA] font-mono-tabular text-[11px] text-[#1C2026]">
                  Ctrl/Cmd+V
                </kbd>{' '}
                自动映射；原生解析引号内换行，零串行风险。
              </p>
            </div>

            {/* Subtle Spreadsheet Sample Preview */}
            <div className="rounded-[6px] border border-[#DDE2EA] overflow-hidden bg-[#FFFFFF]">
              <div className="h-7 px-3 bg-[#EEF1F5] border-b border-[#DDE2EA] flex items-center justify-between text-[10px] font-mono-tabular text-[#5E6877]">
                <span>ROW PREVIEW SAMPLE</span>
                <span className="truncate max-w-[180px]">
                  {activePreset.name}
                </span>
              </div>
              <div className="divide-y divide-[#DDE2EA]">
                <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-mono-tabular text-[11px] text-[#5E6877]">
                      01
                    </span>
                    <span className="font-myanmar text-[13px] text-[#1C2026] truncate">
                      {samples.row1}
                    </span>
                  </div>
                  <span className="shrink-0 px-1.5 py-0.5 rounded bg-[#DCEEFF] text-[#2563EB] font-mono-tabular text-[10px] font-medium">
                    {samples.badge1}
                  </span>
                </div>
                <div className="px-3 py-2.5 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-mono-tabular text-[11px] text-[#5E6877]">
                      02
                    </span>
                    <span className="font-myanmar text-[13px] text-[#1C2026] truncate">
                      {samples.row2}
                    </span>
                  </div>
                  <span className="shrink-0 px-1.5 py-0.5 rounded bg-[#DCEEFF] text-[#2563EB] font-mono-tabular text-[10px] font-medium">
                    {samples.badge2}
                  </span>
                </div>
                <div className="px-3 py-2.5 flex items-center justify-between gap-2 bg-[#F5F7FA]/70">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-mono-tabular text-[11px] text-[#94A3B8]">
                      03
                    </span>
                    <span className="text-[12px] text-[#94A3B8]">
                      等待剪贴板批量输入...
                    </span>
                  </div>
                  <span className="shrink-0 font-mono-tabular text-[10px] text-[#94A3B8]">
                    EMPTY
                  </span>
                </div>
              </div>
            </div>
          </div>

          <button
            type="button"
            data-testid="empty-paste-button"
            onClick={onPasteFromButton}
            className="w-full h-9 rounded-[6px] bg-[#FFFFFF] border border-[#DDE2EA] hover:bg-[#EEF1F5] text-[#1C2026] text-[12px] font-medium inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
          >
            <ClipboardPaste className="w-4 h-4 text-[#2563EB]" />
            <span>从剪贴板粘贴 (Ctrl/Cmd + V)</span>
          </button>
        </div>

        {/* Column 3: Dark Acoustic Well Onboarding */}
        <div className="flex-1 min-w-[360px] h-full bg-[#14181F] flex flex-col justify-between overflow-hidden select-none">
          {/* Sub-second Ruler */}
          <div className="h-7 shrink-0 border-b border-[#232936] px-3 flex items-center justify-between font-mono-tabular text-[10px] text-[#64748B]">
            <span>00:00:00.000</span>
            <span>00:00:05.000</span>
            <span>00:00:10.000</span>
            <span>00:00:15.000</span>
            <span>00:00:20.000</span>
          </div>

          {/* 3-Phase Workflow Cards */}
          <div className="p-4 grid grid-cols-3 gap-3">
            <div className="rounded-[6px] border border-[#232936] bg-[#1A1F29] p-3">
              <div className="flex items-center justify-between mb-1.5">
                <span className="font-mono-tabular text-[10px] font-semibold text-[#2563EB]">
                  PHASE 01
                </span>
                <FileAudio className="w-3.5 h-3.5 text-[#64748B]" />
              </div>
              <p className="text-[12px] font-semibold text-[#F8FAFC] mb-1">
                1. 拖入音视频
              </p>
              <p className="text-[11px] text-[#94A3B8] leading-relaxed">
                自动音轨分离，转码 16kHz WAV 单声道
              </p>
            </div>

            <div className="rounded-[6px] border border-[#232936] bg-[#1A1F29] p-3">
              <div className="flex items-center justify-between mb-1.5">
                <span className="font-mono-tabular text-[10px] font-semibold text-[#84CC16]">
                  PHASE 02
                </span>
                <Scissors className="w-3.5 h-3.5 text-[#64748B]" />
              </div>
              <p className="text-[12px] font-semibold text-[#F8FAFC] mb-1">
                2. 粘贴断行文案
              </p>
              <p className="text-[11px] text-[#94A3B8] leading-relaxed">
                {isBurmese
                  ? '自动缅文音节分词，保护辅音堆叠与字尾'
                  : `按「${languagePack.nativeName}」预设智能分句与边界保护`}
              </p>
            </div>

            <div className="rounded-[6px] border border-[#232936] bg-[#1A1F29] p-3">
              <div className="flex items-center justify-between mb-1.5">
                <span className="font-mono-tabular text-[10px] font-semibold text-[#22C55E]">
                  PHASE 03
                </span>
                <Waves className="w-3.5 h-3.5 text-[#64748B]" />
              </div>
              <p className="text-[12px] font-semibold text-[#F8FAFC] mb-1">
                3. 离线波形时间轴
              </p>
              <p className="text-[11px] text-[#94A3B8] leading-relaxed">
                毫秒级拖拽微调与试听，导出标准 SRT
              </p>
            </div>
          </div>

          {/* Illustrative Subtitle-Edit Waveform Preview */}
          <div className="flex-1 min-h-[120px] relative mx-4 mb-3 rounded-[6px] border border-[#232936] bg-[#10141B] overflow-hidden flex items-center justify-center">
            <svg
              viewBox="0 0 640 120"
              className="w-full h-full"
              preserveAspectRatio="none"
            >
              {/* Grid lines */}
              <line x1="128" y1="0" x2="128" y2="120" stroke="#232936" strokeWidth="1" />
              <line x1="256" y1="0" x2="256" y2="120" stroke="#232936" strokeWidth="1" />
              <line x1="384" y1="0" x2="384" y2="120" stroke="#232936" strokeWidth="1" />
              <line x1="512" y1="0" x2="512" y2="120" stroke="#232936" strokeWidth="1" />
              <line x1="0" y1="60" x2="640" y2="60" stroke="#1E2532" strokeWidth="1" />

              {/* Sample Cue 1 */}
              <rect x="82" y="14" width="166" height="92" fill="rgba(37, 99, 235, 0.14)" />
              <line x1="82" y1="14" x2="82" y2="106" stroke="#22C55E" strokeWidth="2.5" />
              <line x1="248" y1="14" x2="248" y2="106" stroke="#EF4444" strokeWidth="2" strokeDasharray="4 3" />

              {/* Sample Cue 2 (Active Crimson) */}
              <rect x="272" y="14" width="208" height="92" fill="rgba(239, 68, 68, 0.18)" />
              <line x1="272" y1="14" x2="272" y2="106" stroke="#22C55E" strokeWidth="2.5" />
              <line x1="480" y1="14" x2="480" y2="106" stroke="#EF4444" strokeWidth="2" strokeDasharray="4 3" />

              {/* Waveform Peaks */}
              {Array.from({ length: 76 }).map((_, idx) => {
                const x = 14 + idx * 8;
                const active =
                  (x > 86 && x < 244) ||
                  (x > 276 && x < 474) ||
                  (x > 505 && x < 588);
                const h = active
                  ? 14 + ((idx * 17) % 34)
                  : 3 + ((idx * 7) % 6);
                const color = x > 272 && x < 480 ? '#EF4444' : '#84CC16';
                return (
                  <rect
                    key={idx}
                    x={x}
                    y={60 - h}
                    width="3.5"
                    height={h * 2}
                    rx="1"
                    fill={color}
                    opacity={active ? 0.9 : 0.35}
                  />
                );
              })}

              {/* Playhead */}
              <line x1="330" y1="0" x2="330" y2="120" stroke="#FACC15" strokeWidth="1.5" />
              <polygon points="325,0 335,0 330,7" fill="#FACC15" />
            </svg>

            <div className="absolute left-[14%] bottom-3 px-2 py-0.5 rounded bg-[#14181F]/80 text-[11px] font-myanmar text-[#E2E8F0]">
              {samples.wave1}
            </div>
            <div className="absolute left-[44%] bottom-3 px-2 py-0.5 rounded bg-[#14181F]/80 text-[11px] font-myanmar text-[#FECACA]">
              {samples.wave2}
            </div>
          </div>

          {/* Bottom Keyboard Shortcut Legend */}
          <div className="min-h-9 shrink-0 bg-[#0F131A] border-t border-[#232936] px-3 py-1.5 flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1 text-[11px] text-[#94A3B8]">
            <span className="inline-flex items-center gap-1 whitespace-nowrap">
              <kbd className="px-1.5 py-0.5 rounded bg-[#1A1F29] border border-[#2D3646] font-mono-tabular text-[10px] text-[#E2E8F0]">
                Space
              </kbd>
              播停试听
            </span>
            <span className="inline-flex items-center gap-1 whitespace-nowrap">
              <kbd className="px-1.5 py-0.5 rounded bg-[#1A1F29] border border-[#2D3646] font-mono-tabular text-[10px] text-[#E2E8F0]">
                拖拽边界
              </kbd>
              拉伸字幕起止
            </span>
            <span className="inline-flex items-center gap-1 whitespace-nowrap">
              <kbd className="px-1.5 py-0.5 rounded bg-[#1A1F29] border border-[#2D3646] font-mono-tabular text-[10px] text-[#E2E8F0]">
                Shift+拖拽
              </kbd>
              联动相邻边界
            </span>
            <span className="inline-flex items-center gap-1 whitespace-nowrap">
              <kbd className="px-1.5 py-0.5 rounded bg-[#1A1F29] border border-[#2D3646] font-mono-tabular text-[10px] text-[#E2E8F0]">
                滚轮
              </kbd>
              缩放时间轴
            </span>
            <span className="inline-flex items-center gap-1 whitespace-nowrap">
              <kbd className="px-1.5 py-0.5 rounded bg-[#1A1F29] border border-[#2D3646] font-mono-tabular text-[10px] text-[#E2E8F0]">
                Tab
              </kbd>
              跳转下一句
            </span>
          </div>
        </div>
      </div>

      {/* Bottom Docked Hint Bar */}
      <div className="h-9 shrink-0 bg-[#FFFFFF] border-t border-[#DDE2EA] px-4 flex items-center justify-between text-[12px] text-[#5E6877]">
        <span>选中任意已完成对齐的视频行，在此查看逐句字幕表与精确时间微调</span>
        <span className="px-2 py-0.5 rounded bg-[#EEF1F5] border border-[#DDE2EA] text-[11px] font-mono-tabular">
          未选择素材
        </span>
      </div>
    </div>
  );
}
