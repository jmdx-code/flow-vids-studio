import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import { AlertCircle, AlertTriangle, Loader2, RotateCcw, Trash2 } from 'lucide-react';
import type {
  ActiveWorkspacePage,
  SubtitleToolbarBridge,
} from '../shared/api-contract';
import { BrowserPoolDrawer } from './features/shared-shell/BrowserPoolDrawer';
import {
  SettingsModal,
  type SettingsTabId,
} from './features/shared-shell/SettingsModal';
import { ToastStack } from './features/shared-shell/ToastStack';
import { TopHeaderBar } from './features/shared-shell/TopHeaderBar';
import { SubtitleStudioPage } from './features/subtitle-studio/SubtitleStudioPage';
import { VideoPipelinePage } from './features/video-pipeline/VideoPipelinePage';
import { usePipelineStore } from './state/usePipelineStore';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class StudioErrorBoundary extends Component<
  { children: ReactNode },
  ErrorBoundaryState
> {
  public state: ErrorBoundaryState = { hasError: false, message: '' };

  public static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  public componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error('[StudioErrorBoundary]', error, info.componentStack);
  }

  public render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div className="flex h-screen w-screen items-center justify-center bg-[#F8FAFC] p-6">
        <div className="w-full max-w-md rounded-lg border border-red-200 bg-white p-6 shadow-sm">
          <div className="flex items-center gap-2 text-red-700">
            <AlertCircle className="h-5 w-5 shrink-0" />
            <h1 className="text-sm font-semibold">界面渲染出现异常</h1>
          </div>
          <p className="mt-2 rounded bg-red-50 p-2.5 font-mono-tabular text-xs break-words text-red-800">
            {this.state.message || '未知界面错误'}
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, message: '' })}
              className="flex h-8 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>尝试恢复</span>
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="h-8 rounded-md bg-blue-600 px-3.5 text-xs font-medium text-white hover:bg-blue-700"
            >
              刷新界面
            </button>
          </div>
        </div>
      </div>
    );
  }
}

function StudioShell() {
  const store = usePipelineStore();
  const [activePage, setActivePage] =
    useState<ActiveWorkspacePage>('video_pipeline');
  const [browserDrawerOpen, setBrowserDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>('templates');
  const [clipboardModalOpen, setClipboardModalOpen] = useState(false);
  const [confirmBatchDeleteOpen, setConfirmBatchDeleteOpen] = useState(false);
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [focusSubtitleRowId, setFocusSubtitleRowId] = useState<string | null>(null);
  const [subtitleToolbar, setSubtitleToolbar] =
    useState<SubtitleToolbarBridge | null>(null);

  const selectedProjects = useMemo(
    () => store.projects.filter((p) => p.selected),
    [store.projects],
  );

  const handleRequestBatchDeleteProjects = useCallback(() => {
    if (store.pipeline.running || store.batch?.active) {
      store.pushToast('warn', '任务运行中，请先停止后再批量删除');
      return;
    }
    if (selectedProjects.length === 0) return;
    setConfirmBatchDeleteOpen(true);
  }, [selectedProjects.length, store]);

  const handleConfirmBatchDeleteProjects = useCallback(async () => {
    if (batchDeleting || selectedProjects.length === 0) return;
    setBatchDeleting(true);
    try {
      await store.deleteProjects(selectedProjects.map((p) => p.id));
      setConfirmBatchDeleteOpen(false);
    } finally {
      setBatchDeleting(false);
    }
  }, [batchDeleting, selectedProjects, store]);

  useEffect(() => {
    if (!confirmBatchDeleteOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !batchDeleting) {
        setConfirmBatchDeleteOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [batchDeleting, confirmBatchDeleteOpen]);

  const handleOpenSettings = useCallback((tab?: SettingsTabId) => {
    setSettingsTab(tab ?? 'templates');
    setSettingsOpen(true);
  }, []);

  const handleSelectPage = useCallback(
    (page: ActiveWorkspacePage) => {
      setActivePage(page);
      if (page === 'video_pipeline') {
        setFocusSubtitleRowId(null);
      } else if (page === 'subtitle_studio') {
        void store.refreshSubtitleRows();
      }
    },
    [store.refreshSubtitleRows],
  );

  const handleHandoffToSubtitlePage = useCallback(
    async (projectId: string) => {
      const row = await store.handoffToSubtitleStudio(projectId);
      if (row) {
        setFocusSubtitleRowId(row.id);
        setActivePage('subtitle_studio');
      }
    },
    [store],
  );

  const handleRegisterSubtitleToolbar = useCallback(
    (actions: SubtitleToolbarBridge | null) => {
      setSubtitleToolbar(actions);
    },
    [],
  );

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[#F8FAFC] text-[#0F172A]">
      <TopHeaderBar
        activePage={activePage}
        onSelectPage={handleSelectPage}
        onlineBrowserCount={store.onlineBrowsers.length}
        totalAvailableCredits={store.totalAvailableCredits}
        pipeline={store.pipeline}
        batch={store.batch}
        components={store.components}
        hasProjects={store.projects.length > 0}
        selectedProjectCount={selectedProjects.length}
        onOpenBrowserPool={() => setBrowserDrawerOpen(true)}
        onOpenSettings={handleOpenSettings}
        onCreateProject={() => void store.createProject()}
        onOpenClipboardImport={() => setClipboardModalOpen(true)}
        onImportImages={() => void store.pickAndAddLocalImages()}
        onDeleteSelectedProjects={handleRequestBatchDeleteProjects}
        onStartPipeline={() => void store.startPipeline()}
        onStopPipeline={() => void store.stopPipeline()}
        onStartBatch={() => void store.startBatchRun()}
        onStopBatch={() => void store.stopBatchRun()}
        subtitleToolbar={subtitleToolbar}
      />

      {activePage === 'video_pipeline' ? (
        <VideoPipelinePage
          store={store}
          clipboardModalOpen={clipboardModalOpen}
          onOpenClipboardModal={() => setClipboardModalOpen(true)}
          onCloseClipboardModal={() => setClipboardModalOpen(false)}
          onOpenBrowserPool={() => setBrowserDrawerOpen(true)}
          onOpenSettings={handleOpenSettings}
          onHandoffToSubtitlePage={handleHandoffToSubtitlePage}
          onRequestDeleteSelectedProjects={handleRequestBatchDeleteProjects}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <SubtitleStudioPage
            settings={store.settings}
            components={store.components}
            initialRows={store.subtitleRows}
            focusRowId={focusSubtitleRowId}
            onPersistRows={store.persistSubtitleRows}
            onOpenSettings={handleOpenSettings}
            onPatchSettings={store.patchSettings}
            onRegisterToolbarActions={handleRegisterSubtitleToolbar}
            onSynthesizeTts={store.synthesizeTts}
          />
        </div>
      )}

      <BrowserPoolDrawer
        open={browserDrawerOpen}
        onClose={() => setBrowserDrawerOpen(false)}
        browsers={store.browsers}
        pendingServiceKeys={store.pendingServiceKeys}
        totalAvailableCredits={store.totalAvailableCredits}
        bridgeWsUrl={
          store.connectionInfo?.bridgeWsUrl ?? 'ws://127.0.0.1:18788/bridge'
        }
        extensionDir={store.connectionInfo?.extensionDir ?? 'extension-build'}
        settings={store.settings}
        onPatchSettings={store.patchSettings}
        onRefreshServicesState={store.refreshBrowserServicesState}
        onToggleService={store.toggleBrowserService}
        onRecheckService={store.recheckBrowserService}
        onFocusTab={store.focusBrowserTab}
        onSetAlias={store.setBrowserAlias}
        onSetModelLock={store.setBrowserModelLock}
        onEnableAllFlow={store.enableAllFlowServices}
        onEnableAllVids={store.enableAllVidsServices}
        onReloadExtensions={store.reloadBrowserExtensions}
        onRefreshCredits={store.refreshBrowserCredits}
        onRefreshAllCredits={store.refreshAllBrowserCredits}
        onClearCooldown={store.clearBrowserCooldown}
        onReloadTab={store.reloadBrowserTab}
        onCleanupTabs={store.cleanupBrowserTabs}
        onCleanupAllTabs={store.cleanupAllBrowserTabs}
        onApplyClusterFlowModel={store.applyClusterFlowModel}
        onOpenExtensionDir={store.openExtensionDir}
      />

      <SettingsModal
        open={settingsOpen}
        initialTab={settingsTab}
        onClose={() => setSettingsOpen(false)}
        settings={store.settings}
        components={store.components}
        onPatchSettings={store.patchSettings}
        onDownloadComponents={store.downloadComponents}
        onCancelComponentsDownload={store.cancelComponentsDownload}
        onImportLocalModels={store.importLocalModelsDir}
        onImportLocalFfmpeg={store.importLocalFfmpegDir}
        onRefreshComponents={store.refreshComponentsStatus}
      />

      {confirmBatchDeleteOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="confirm-batch-delete-title"
          data-testid="confirm-batch-delete-modal"
          onClick={() => {
            if (!batchDeleting) setConfirmBatchDeleteOpen(false);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-lg border border-slate-200 bg-white p-5 shadow-xl"
          >
            <div className="flex items-start gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-red-50 text-red-600">
                <AlertTriangle className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <h2
                  id="confirm-batch-delete-title"
                  className="text-sm font-semibold text-slate-900"
                >
                  确认批量删除 {selectedProjects.length} 个视频项目？
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-slate-600">
                  将永久删除所选项目记录及其本地缓存片段与参考图，此操作不可撤销。
                </p>
              </div>
            </div>

            <div className="mt-3 max-h-36 overflow-y-auto rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
              {selectedProjects.slice(0, 6).map((p) => {
                const readyCount = p.segments.filter((s) => s.status === 'ready').length;
                return (
                  <div
                    key={p.id}
                    className="flex items-center justify-between gap-2 py-0.5"
                  >
                    <span className="truncate font-medium">
                      <span className="font-mono-tabular text-blue-700">
                        #{p.orderIndex + 1}
                      </span>{' '}
                      {p.name}
                    </span>
                    <span className="font-mono-tabular shrink-0 text-[11px] text-slate-500">
                      {readyCount}/{p.segments.length} 就绪
                      {p.finalVideoPath ? ' · 已拼接' : ''}
                    </span>
                  </div>
                );
              })}
              {selectedProjects.length > 6 && (
                <div className="pt-1 text-[11px] text-slate-500">
                  … 以及其余 {selectedProjects.length - 6} 个项目
                </div>
              )}
            </div>

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                data-testid="cancel-batch-delete-btn"
                disabled={batchDeleting}
                onClick={() => setConfirmBatchDeleteOpen(false)}
                className="h-8 rounded-md border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                data-testid="confirm-batch-delete-btn"
                disabled={batchDeleting || selectedProjects.length === 0}
                onClick={() => void handleConfirmBatchDeleteProjects()}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-red-600 px-3.5 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50 cursor-pointer"
              >
                {batchDeleting ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>删除中…</span>
                  </>
                ) : (
                  <>
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>确认删除 {selectedProjects.length} 个项目</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      <ToastStack toasts={store.toasts} onDismiss={store.dismissToast} />
    </div>
  );
}

export function App() {
  return (
    <StudioErrorBoundary>
      <StudioShell />
    </StudioErrorBoundary>
  );
}
