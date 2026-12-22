import { useState, type DragEvent } from 'react';
import {
  ClipboardPaste,
  FolderOpen,
  ImagePlus,
  Layers,
  Link2,
  Network,
  Plus,
  Scissors,
  Subtitles,
  Upload,
} from 'lucide-react';

interface VideoPipelineEmptyStateProps {
  onlineBrowserCount: number;
  bridgeWsUrl: string;
  onOpenClipboardImport: () => void;
  onSelectLocalImages: () => void;
  onSelectImageFolder: () => void;
  onOpenGoogleImageForNew: () => void;
  onCreateManualProject: () => void;
  onDropLocalFiles: (filePaths: string[]) => void;
  onOpenExtensionDir: () => void;
}

const PIPELINE_STEPS: ReadonlyArray<{
  code: string;
  title: string;
  desc: string;
  icon: typeof Layers;
}> = [
  {
    code: 'STEP 01',
    title: '自动分句填模板',
    desc: '按语种音节上限与模型时长档位自动分句，即时计算积分预算',
    icon: Layers,
  },
  {
    code: 'STEP 02',
    title: '多浏览器按积分领单',
    desc: '手动开窗自动接入，余额不足静默跳过、触发限额自动切号',
    icon: Network,
  },
  {
    code: 'STEP 03',
    title: '受控下载 + 智能拼接',
    desc: '片段自动质检，同规格无损直拼 / 异规格自动标准重编码',
    icon: Scissors,
  },
  {
    code: 'STEP 04',
    title: '离线生成精准 SRT',
    desc: 'Silero VAD + MMS-FA 本地对齐，一键送入「批量对字幕」精调',
    icon: Subtitles,
  },
];

export function VideoPipelineEmptyState({
  onlineBrowserCount,
  bridgeWsUrl,
  onOpenClipboardImport,
  onSelectLocalImages,
  onSelectImageFolder,
  onOpenGoogleImageForNew,
  onCreateManualProject,
  onDropLocalFiles,
  onOpenExtensionDir,
}: VideoPipelineEmptyStateProps) {
  const [draggingOver, setDraggingOver] = useState(false);

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!draggingOver) setDraggingOver(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDraggingOver(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDraggingOver(false);
    const bridge = window.studioBridge;
    if (!bridge?.getPathForFile) return;
    const files = Array.from(e.dataTransfer.files);
    const paths = files
      .map((f) => bridge.getPathForFile(f))
      .filter((p): p is string => Boolean(p && p.trim().length > 0));
    if (paths.length > 0) {
      onDropLocalFiles(paths);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[#F8FAFC]">
      {/* 3-Column Horizontal Onboarding Grid matching Stitch Screen 2 */}
      <div className="grid min-h-0 flex-1 grid-cols-3 divide-x divide-slate-200 bg-white">
        {/* Column 1: Batch Paste Google Sheets / Excel */}
        <section className="flex min-h-0 flex-col justify-between p-5">
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-xs font-semibold text-slate-900">
                1. 批量粘贴 Google 表格 / Excel
              </h2>
              <span className="rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[10.5px] font-medium text-blue-700">
                Sheets 兼容
              </span>
            </div>
            <p className="text-xs leading-relaxed text-slate-500">
              从 Google 表格或 Excel 复制多行文案与图片链接，直接按 Ctrl+V 或 ⌘V 即可识别列映射、提取超链接并批量建项。
            </p>

            {/* Sample structure table */}
            <div className="overflow-hidden rounded-md border border-slate-200 bg-slate-50/50">
              <div className="grid grid-cols-12 border-b border-slate-200 bg-slate-100/80 px-2.5 py-1.5 text-[10.5px] font-medium text-slate-500">
                <span className="col-span-2">序号</span>
                <span className="col-span-6">口播文案示例</span>
                <span className="col-span-4 text-right">自动预算</span>
              </div>
              <div className="divide-y divide-slate-200 bg-white text-[11.5px]">
                <div className="grid grid-cols-12 items-center px-2.5 py-2">
                  <span className="font-mono-tabular col-span-2 text-slate-400">01</span>
                  <span className="font-myanmar col-span-6 truncate text-slate-800">
                    မင်္ဂလာပါရှင် ဒီကနေ့မှာတော့...
                  </span>
                  <span className="font-mono-tabular col-span-4 text-right text-[11px] text-blue-600">
                    24 音节 · 8s
                  </span>
                </div>
                <div className="grid grid-cols-12 items-center px-2.5 py-2">
                  <span className="font-mono-tabular col-span-2 text-slate-400">02</span>
                  <span className="font-myanmar col-span-6 truncate text-slate-800">
                    အစီအစဉ်အသစ်ကို စတင်မိတ်ဆက်...
                  </span>
                  <span className="font-mono-tabular col-span-4 text-right text-[11px] text-blue-600">
                    26 音节 · 8s
                  </span>
                </div>
                <div className="grid grid-cols-12 items-center px-2.5 py-2 text-slate-400">
                  <span className="font-mono-tabular col-span-2">03</span>
                  <span className="col-span-10 italic">等待剪贴板批量导入...</span>
                </div>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onOpenClipboardImport}
            className="mt-4 flex h-9 w-full items-center justify-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 transition-colors hover:border-blue-400 hover:bg-blue-50/40 hover:text-blue-700"
          >
            <ClipboardPaste className="h-3.5 w-3.5 text-blue-600" />
            <span>从剪贴板批量导入 (Ctrl+V / ⌘V)</span>
          </button>
        </section>

        {/* Column 2: Drag Local Images or Paste Google Links */}
        <section className="flex min-h-0 flex-col justify-between p-5">
          <div className="flex min-h-0 flex-1 flex-col space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-xs font-semibold text-slate-900">
                2. 拖入本地图片或粘贴谷歌图链
              </h2>
              <span className="font-mono-tabular text-[10.5px] text-slate-400">
                ASSETS
              </span>
            </div>

            <div
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              className={`flex flex-1 flex-col items-center justify-center rounded-md border border-dashed p-5 text-center transition-colors ${
                draggingOver
                  ? 'border-blue-600 bg-blue-50/70'
                  : 'border-slate-300 bg-slate-50/70 hover:border-slate-400'
              }`}
            >
              <div className="flex h-10 w-10 items-center justify-center rounded-md border border-slate-200 bg-white text-blue-600">
                <Upload className="h-4 w-4" />
              </div>
              <p className="mt-3 text-xs font-semibold text-slate-800">
                拖拽本地图片到此处立即建项
              </p>
              <p className="mt-1 max-w-[260px] text-[11.5px] leading-relaxed text-slate-500">
                支持 PNG / JPG / WEBP / GIF（自动取首帧转 PNG）；亦支持 Google Drive 与 Google Photos 链接安全拉取。
              </p>
            </div>
          </div>

          <div className="mt-4 space-y-2">
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={onSelectLocalImages}
                className="flex h-8 items-center justify-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <ImagePlus className="h-3.5 w-3.5 text-slate-500" />
                <span>选择本地图片</span>
              </button>
              <button
                type="button"
                onClick={onSelectImageFolder}
                className="flex h-8 items-center justify-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <FolderOpen className="h-3.5 w-3.5 text-slate-500" />
                <span>导入图片文件夹</span>
              </button>
            </div>
            <button
              type="button"
              onClick={onOpenGoogleImageForNew}
              className="flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <Link2 className="h-3.5 w-3.5 text-slate-500" />
              <span>粘贴谷歌图片链接新建项目</span>
            </button>
          </div>
        </section>

        {/* Column 3: Manual Create + Darkroom Pipeline Architecture */}
        <section className="flex min-h-0 flex-col justify-between p-5">
          <div className="flex min-h-0 flex-1 flex-col space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-xs font-semibold text-slate-900">
                3. 手动新建单个项目
              </h2>
              <span className="font-mono-tabular text-[10.5px] text-slate-400">
                PIPELINE
              </span>
            </div>

            <div className="flex flex-1 flex-col justify-center gap-2 rounded-md bg-[#14181F] p-4 text-slate-200">
              {PIPELINE_STEPS.map((step) => {
                const Icon = step.icon;
                return (
                  <div
                    key={step.code}
                    className="flex items-start gap-2.5 rounded-md border border-slate-800 bg-slate-900/80 px-3 py-2.5"
                  >
                    <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded bg-blue-600 text-white">
                      <Icon className="h-3.5 w-3.5" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono-tabular text-[10px] font-medium text-blue-400">
                          {step.code}
                        </span>
                        <span className="text-xs font-semibold text-white">
                          {step.title}
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11px] leading-snug text-slate-400">
                        {step.desc}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <button
            type="button"
            onClick={onCreateManualProject}
            className="mt-4 flex h-9 w-full items-center justify-center gap-1.5 rounded-md border border-blue-200 bg-blue-50 px-3 text-xs font-semibold text-blue-700 transition-colors hover:bg-blue-100"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>手动新建空项目</span>
          </button>
        </section>
      </div>

      {/* Compact Extension-Connect Footer Banner */}
      <div className="flex shrink-0 items-center justify-between gap-3 border-t border-slate-200 bg-slate-50 px-4 py-2 text-xs text-slate-600">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              onlineBrowserCount > 0 ? 'bg-emerald-500' : 'bg-slate-400'
            }`}
          />
          <span className="truncate">
            {onlineBrowserCount > 0
              ? `已有 ${onlineBrowserCount} 个浏览器扩展在线就绪，导入项目后即可一键全自动生产。`
              : `就绪 · 在手动打开的 Chrome / Edge / 指纹浏览器中加载 MV3 扩展即可自动连入 ${bridgeWsUrl}`}
          </span>
        </div>

        <button
          type="button"
          onClick={onOpenExtensionDir}
          className="flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
        >
          <FolderOpen className="h-3.5 w-3.5 text-blue-600" />
          <span>打开插件目录</span>
        </button>
      </div>
    </div>
  );
}
