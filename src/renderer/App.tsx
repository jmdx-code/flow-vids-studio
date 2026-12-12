import {
  Component,
  useCallback,
  useState,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import { AlertCircle, RotateCcw } from 'lucide-react';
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
  const [focusSubtitleRowId, setFocusSubtitleRowId] = useState<string | null>(null);
  const [subtitleToolbar, setSubtitleToolbar] =
    useState<SubtitleToolbarBridge | null>(null);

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
        onOpenBrowserPool={() => setBrowserDrawerOpen(true)}
        onOpenSettings={handleOpenSettings}
        onCreateProject={() => void store.createProject()}
        onOpenClipboardImport={() => setClipboardModalOpen(true)}
        onImportImages={() => void store.pickAndAddLocalImages()}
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
