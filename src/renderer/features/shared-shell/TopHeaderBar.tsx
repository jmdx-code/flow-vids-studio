import {
  Download,
  FileAudio,
  Film,
  FolderOpen,
  ImagePlus,
  Loader2,
  Play,
  Plus,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Square,
  Subtitles,
  Trash2,
  ClipboardPaste,
  Zap,
} from 'lucide-react';
import type {
  ActiveWorkspacePage,
  BatchWorkflowStatus,
  PipelineRuntimeStatus,
  SubtitleToolbarBridge,
} from '../../../shared/api-contract';
import type { ComponentCenterStatus } from '../../../shared/types';
import { APP_DISPLAY_NAME, APP_VERSION } from '../../lib/app-meta';
import { formatCredits } from '../../lib/format';

interface TopHeaderBarProps {
  activePage: ActiveWorkspacePage;
  onSelectPage: (page: ActiveWorkspacePage) => void;
  onlineBrowserCount: number;
  totalAvailableCredits: number;
  pipeline: PipelineRuntimeStatus;
  batch?: BatchWorkflowStatus;
  components: ComponentCenterStatus;
  hasProjects: boolean;
  selectedProjectCount?: number;
  onOpenBrowserPool: () => void;
  onOpenSettings: (
    tab?: 'templates' | 'presets' | 'automation' | 'components',
  ) => void;
  // Page 1 actions
  onCreateProject: () => void;
  onOpenClipboardImport: () => void;
  onImportImages: () => void;
  onDeleteSelectedProjects?: () => void;
  onStartPipeline: () => void;
  onStopPipeline: () => void;
  onStartBatch?: () => void;
  onStopBatch?: () => void;
  // Page 2 delegated actions
  subtitleToolbar: SubtitleToolbarBridge | null;
}

export function TopHeaderBar({
  activePage,
  onSelectPage,
  onlineBrowserCount,
  totalAvailableCredits,
  pipeline,
  batch,
  components,
  hasProjects,
  selectedProjectCount = 0,
  onOpenBrowserPool,
  onOpenSettings,
  onCreateProject,
  onOpenClipboardImport,
  onImportImages,
  onDeleteSelectedProjects,
  onStartPipeline,
  onStopPipeline,
  onStartBatch,
  onStopBatch,
  subtitleToolbar,
}: TopHeaderBarProps) {
  const batchActive = Boolean(batch?.active);
  const browserDotClass = pipeline.running || batchActive
    ? 'bg-blue-600 animate-studio-pulse'
    : onlineBrowserCount > 0
      ? 'bg-emerald-500'
      : 'bg-slate-300';

  const selectedCount = subtitleToolbar?.selectedCount ?? 0;
  const runnableCount = subtitleToolbar?.runnableCount ?? 0;
  const runnableNewCount = subtitleToolbar?.runnableNewCount ?? 0;
  const subtitleRunning = Boolean(subtitleToolbar?.running);
  const exportableCount = subtitleToolbar?.doneCount ?? 0;

  return (
    <header className="flex h-14 shrink-0 items-center justify-between gap-1.5 overflow-hidden border-b border-slate-200 bg-white px-2.5 xl:px-3 select-none">
      {/* Left group: brand + version + segmented workspace switcher */}
      <div className="flex min-w-0 shrink-0 items-center gap-1.5 xl:gap-2">
        <div className="flex shrink-0 items-center gap-1.5">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-blue-600 text-white">
            <Film className="h-4 w-4" />
          </div>
          <span className="shrink-0 whitespace-nowrap text-[13px] xl:text-[13.5px] font-semibold tracking-tight text-slate-900">
            {APP_DISPLAY_NAME}
          </span>
          <span className="font-mono-tabular hidden min-[1540px]:inline-flex shrink-0 whitespace-nowrap rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
            v{APP_VERSION}
          </span>
        </div>

        <div className="mx-0.5 h-5 w-px shrink-0 bg-slate-200" />

        <nav
          aria-label="主工作区切换"
          className="inline-flex shrink-0 items-center rounded-md border border-slate-200 bg-slate-100 p-0.5"
        >
          <button
            type="button"
            onClick={() => onSelectPage('video_pipeline')}
            className={`flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded px-2 xl:px-2.5 text-[11.5px] xl:text-xs transition-colors cursor-pointer ${
              activePage === 'video_pipeline'
                ? 'bg-white font-semibold text-blue-600 shadow-xs'
                : 'font-medium text-slate-600 hover:text-slate-900'
            }`}
          >
            <Film className="h-3.5 w-3.5 shrink-0" />
            <span>视频制片</span>
          </button>
          <button
            type="button"
            onClick={() => onSelectPage('subtitle_studio')}
            className={`flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded px-2 xl:px-2.5 text-[11.5px] xl:text-xs transition-colors cursor-pointer ${
              activePage === 'subtitle_studio'
                ? 'bg-white font-semibold text-blue-600 shadow-xs'
                : 'font-medium text-slate-600 hover:text-slate-900'
            }`}
          >
            <Subtitles className="h-3.5 w-3.5 shrink-0" />
            <span>批量对字幕</span>
          </button>
        </nav>
      </div>

      {/* Center group: compact live status pills */}
      <div className="flex shrink-0 items-center gap-1 xl:gap-1.5">
        <button
          type="button"
          onClick={onOpenBrowserPool}
          title="查看已连接的多浏览器负载池与积分余额"
          className="flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-slate-200 bg-slate-50 px-2 xl:px-2.5 text-[11px] xl:text-xs text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-100 cursor-pointer"
        >
          <span className={`h-2 w-2 shrink-0 rounded-full ${browserDotClass}`} />
          <span className="font-mono-tabular font-medium text-slate-800">
            {onlineBrowserCount} 在线
          </span>
          <span className="text-slate-300">·</span>
          <span className="font-mono-tabular text-slate-600">
            {formatCredits(totalAvailableCredits)} 分
          </span>
        </button>

        <button
          type="button"
          onClick={() => onOpenSettings('components')}
          title="查看离线 FFmpeg 与字幕模型组件状态"
          className={`flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2 xl:px-2.5 text-[11px] xl:text-xs font-medium transition-colors cursor-pointer ${
            components.downloading
              ? 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100'
              : components.allReady
                ? 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                : 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100'
          }`}
        >
          {components.downloading ? (
            <>
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
              <span className="font-mono-tabular">
                下载中 {Math.round(components.downloadProgress)}%
              </span>
            </>
          ) : components.allReady ? (
            <>
              <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-600" />
              <span>组件就绪</span>
            </>
          ) : (
            <>
              <span className="h-2 w-2 shrink-0 rounded-full border border-amber-600 bg-transparent" />
              <span>待下载组件</span>
            </>
          )}
        </button>
      </div>

      {/* Right group: contextual primary & secondary actions */}
      {activePage === 'video_pipeline' ? (
        <div className="flex shrink-0 items-center gap-1 xl:gap-1.5">
          <button
            type="button"
            onClick={onCreateProject}
            className="flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-slate-200 bg-white px-2 xl:px-2.5 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-50 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5 shrink-0 text-slate-500" />
            <span>新建</span>
          </button>

          <button
            type="button"
            onClick={onOpenClipboardImport}
            className="flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-slate-200 bg-white px-2 xl:px-2.5 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-50 cursor-pointer"
          >
            <ClipboardPaste className="h-3.5 w-3.5 shrink-0 text-slate-500" />
            <span>粘贴导入</span>
          </button>

          <button
            type="button"
            onClick={onImportImages}
            className="flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-slate-200 bg-white px-2 xl:px-2.5 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-50 cursor-pointer"
          >
            <ImagePlus className="h-3.5 w-3.5 shrink-0 text-slate-500" />
            <span>导入图</span>
          </button>

          <button
            type="button"
            onClick={() => onOpenSettings('templates')}
            className="flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-slate-200 bg-white px-2 xl:px-2.5 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-50 cursor-pointer"
          >
            <Settings className="h-3.5 w-3.5 shrink-0 text-slate-500" />
            <span>设置</span>
          </button>

          <button
            type="button"
            data-testid="pipeline-toolbar-delete-selected"
            disabled={
              selectedProjectCount === 0 ||
              pipeline.running ||
              batchActive ||
              !onDeleteSelectedProjects
            }
            onClick={() => onDeleteSelectedProjects?.()}
            title={
              pipeline.running || batchActive
                ? '任务运行中，请先停止后再批量删除'
                : selectedProjectCount > 0
                  ? `批量删除已勾选的 ${selectedProjectCount} 个项目`
                  : '请先勾选要删除的项目'
            }
            aria-label="批量删除所选项目"
            className="flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-slate-200 bg-white px-2 text-xs font-medium text-slate-600 transition-colors hover:border-red-300 hover:bg-red-50 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:border-slate-200 disabled:hover:bg-white disabled:hover:text-slate-600 cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5 shrink-0" />
            {selectedProjectCount > 0 && (
              <span className="font-mono-tabular text-[11px] font-semibold">
                {selectedProjectCount}
              </span>
            )}
          </button>

          {pipeline.running && !batchActive ? (
            <button
              type="button"
              onClick={onStopPipeline}
              disabled={pipeline.stopping}
              className="flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-red-600 px-2.5 xl:px-3 text-xs font-medium text-white transition-colors hover:bg-red-700 disabled:opacity-60 cursor-pointer"
            >
              <Square className="h-3 w-3 shrink-0 fill-current" />
              <span>{pipeline.stopping ? '停止中' : '停止制片'}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={onStartPipeline}
              disabled={!hasProjects || batchActive}
              title="仅运行生成各片段（不自动拼接与导出字幕）"
              className="flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-blue-200 bg-blue-50 px-2 xl:px-2.5 text-xs font-medium text-blue-700 transition-colors hover:bg-blue-100 disabled:cursor-not-allowed disabled:border-slate-200 disabled:bg-slate-100 disabled:text-slate-400 cursor-pointer"
            >
              <Play className="h-3 w-3 shrink-0 fill-current" />
              <span>开始制片</span>
            </button>
          )}

          {batchActive ? (
            <button
              type="button"
              data-testid="toolbar-stop-batch"
              onClick={() => onStopBatch?.()}
              className="flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md bg-red-600 px-2.5 xl:px-3 text-xs font-semibold text-white transition-colors hover:bg-red-700 cursor-pointer"
            >
              <Square className="h-3 w-3 shrink-0 fill-current" />
              <span>停止全流程</span>
            </button>
          ) : (
            <button
              type="button"
              data-testid="toolbar-start-batch-workflow"
              onClick={() => onStartBatch?.()}
              disabled={!hasProjects || pipeline.running || !onStartBatch}
              title="一键全流程：生成→语音质检/重跑→去静音拼接→字幕对齐并导出 SRT"
              className="flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md bg-blue-600 px-2.5 xl:px-3 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300 disabled:text-slate-500 cursor-pointer"
            >
              <Zap className="h-3.5 w-3.5 shrink-0" />
              <span>一键全流程</span>
            </button>
          )}
        </div>
      ) : (
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="toolbar-import-files"
            disabled={!subtitleToolbar}
            onClick={() => void subtitleToolbar?.importMediaFiles()}
            title="导入音视频文件"
            className="h-8 px-1.5 min-[1420px]:px-2 min-[1560px]:px-2.5 rounded-[6px] bg-white border border-[#DDE2EA] hover:bg-[#EEF1F5] disabled:opacity-50 text-[#1C2026] text-[11px] min-[1420px]:text-[11.5px] min-[1560px]:text-[12px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
          >
            <FileAudio className="w-3.5 h-3.5 text-[#2563EB] shrink-0" />
            <span>
              +<span className="hidden min-[1420px]:inline"> 导入</span>音视频
            </span>
          </button>

          <button
            type="button"
            disabled={!subtitleToolbar}
            onClick={() => void subtitleToolbar?.importMediaFolder()}
            title="导入文件夹"
            className="h-8 px-1.5 min-[1420px]:px-2 min-[1560px]:px-2.5 rounded-[6px] bg-white border border-[#DDE2EA] hover:bg-[#EEF1F5] disabled:opacity-50 text-[#1C2026] text-[11px] min-[1420px]:text-[11.5px] min-[1560px]:text-[12px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
          >
            <FolderOpen className="w-3.5 h-3.5 text-[#5E6877] shrink-0" />
            <span>
              +<span className="hidden min-[1420px]:inline"> 导入</span>文件夹
            </span>
          </button>

          <button
            type="button"
            data-testid="toolbar-clean-script"
            disabled={!subtitleToolbar}
            onClick={() => subtitleToolbar?.openCleaner?.()}
            title="文案清洗/分行"
            className="h-8 px-1.5 min-[1420px]:px-2 min-[1560px]:px-2.5 rounded-[6px] bg-white border border-[#DDE2EA] hover:bg-[#EEF1F5] disabled:opacity-50 text-[#1C2026] text-[11px] min-[1420px]:text-[11.5px] min-[1560px]:text-[12px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
          >
            <Sparkles className="w-3.5 h-3.5 text-[#5E6877] shrink-0" />
            <span>
              文案清洗<span className="hidden min-[1420px]:inline">/分行</span>
            </span>
          </button>

          <button
            type="button"
            data-testid="toolbar-settings"
            onClick={() => {
              if (subtitleToolbar?.openAlignmentSettings) {
                subtitleToolbar.openAlignmentSettings();
              } else {
                onOpenSettings('templates');
              }
            }}
            title="对齐设置"
            className="h-8 px-1.5 min-[1420px]:px-2 min-[1560px]:px-2.5 rounded-[6px] bg-white border border-[#DDE2EA] hover:bg-[#EEF1F5] text-[#1C2026] text-[11px] min-[1420px]:text-[11.5px] min-[1560px]:text-[12px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
          >
            <SlidersHorizontal className="w-3.5 h-3.5 text-[#5E6877] shrink-0" />
            <span>
              <span className="hidden min-[1360px]:inline">对齐</span>设置
            </span>
          </button>

          <button
            type="button"
            data-testid="toolbar-delete-selected"
            disabled={!subtitleToolbar || subtitleRunning || selectedCount === 0}
            onClick={() => void subtitleToolbar?.deleteSelected?.()}
            title={
              selectedCount > 0
                ? `批量删除已勾选的 ${selectedCount} 行素材`
                : '请先勾选要删除的素材行'
            }
            aria-label="删除所选"
            className="h-8 px-1.5 min-[1420px]:px-2 rounded-[6px] bg-white border border-[#DDE2EA] hover:bg-[#FEE2E2] hover:border-[#FCA5A5] hover:text-[#DC2626] disabled:opacity-45 disabled:hover:bg-white disabled:hover:border-[#DDE2EA] disabled:hover:text-[#5E6877] disabled:cursor-not-allowed text-[#5E6877] text-[11px] min-[1420px]:text-[11.5px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5 shrink-0" />
            {selectedCount > 0 && (
              <span className="font-mono-tabular text-[11px] font-semibold">
                {selectedCount}
              </span>
            )}
          </button>

          {subtitleRunning ? (
            <button
              type="button"
              data-testid="toolbar-start-batch"
              onClick={() => void subtitleToolbar?.cancelBatchAlign()}
              className="h-8 px-2 min-[1560px]:px-3 rounded-[6px] bg-[#EF4444] hover:bg-[#DC2626] text-white text-[11px] min-[1420px]:text-[11.5px] min-[1560px]:text-[12px] font-semibold inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
            >
              <Square className="w-3 h-3 fill-current shrink-0" />
              <span>停止批量</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                data-testid="toolbar-start-new-batch"
                disabled={!subtitleToolbar || runnableNewCount === 0}
                onClick={() => void subtitleToolbar?.runNewBatchAlign?.()}
                title="仅对齐尚未完成且含有效文案的新任务行"
                className="h-8 px-1.5 min-[1420px]:px-2 min-[1560px]:px-2.5 rounded-[6px] bg-[#EFF6FF] border border-[#BFDBFE] hover:bg-[#DBEAFE] disabled:opacity-45 disabled:cursor-not-allowed text-[#1D4ED8] text-[11px] min-[1420px]:text-[11.5px] min-[1560px]:text-[12px] font-semibold inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
              >
                <Play className="w-3 h-3 fill-current shrink-0" />
                <span className="font-mono-tabular">
                  {runnableNewCount > 0
                    ? `对齐新任务 (${runnableNewCount})`
                    : '对齐新任务'}
                </span>
              </button>

              <button
                type="button"
                data-testid="toolbar-start-batch"
                disabled={!subtitleToolbar || runnableCount === 0}
                onClick={() => void subtitleToolbar?.runBatchAlign()}
                title={
                  selectedCount > 0
                    ? '仅批量对齐当前勾选的行'
                    : '批量对齐列表中全部包含有效文案的行'
                }
                className="h-8 px-2 min-[1560px]:px-3 rounded-[6px] bg-[#2563EB] hover:bg-[#1D4ED8] disabled:bg-[#93C5FD] disabled:cursor-not-allowed text-white text-[11px] min-[1420px]:text-[11.5px] min-[1560px]:text-[12px] font-semibold inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
              >
                <Play className="w-3 h-3 fill-current shrink-0" />
                <span className="font-mono-tabular">
                  {selectedCount > 0 ? (
                    `对齐所选 (${runnableCount})`
                  ) : (
                    <>
                      <span className="hidden min-[1420px]:inline">批量</span>对齐全部
                    </>
                  )}
                </span>
              </button>
            </>
          )}

          <button
            type="button"
            data-testid="toolbar-export-batch"
            disabled={!subtitleToolbar || exportableCount === 0}
            onClick={() => void subtitleToolbar?.exportAllSrt()}
            title="批量导出 SRT"
            className="h-8 px-1.5 min-[1420px]:px-2 min-[1560px]:px-2.5 rounded-[6px] bg-white border border-[#DDE2EA] hover:bg-[#EEF1F5] disabled:opacity-50 disabled:cursor-not-allowed text-[#1C2026] text-[11px] min-[1420px]:text-[11.5px] min-[1560px]:text-[12px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
          >
            <Download className="w-3.5 h-3.5 text-[#5E6877] shrink-0" />
            <span>
              <span className="hidden min-[1420px]:inline">批量</span>导出 SRT
            </span>
          </button>
        </div>
      )}
    </header>
  );
}
