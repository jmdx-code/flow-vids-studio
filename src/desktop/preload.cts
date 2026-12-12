import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  InspectedMediaFile,
  ServerConnectionInfo,
  StudioDesktopBridge,
  SubtitleAlignRowRequest,
  SubtitleAlignRowResponse,
  SubtitleExportBatchSrtRequest,
  SubtitleExportSrtRequest,
  SubtitleRunBatchRequest,
  SubtitleRunBatchResponse,
} from '../shared/api-contract.js';
import type { IPC_CHANNELS } from '../shared/ipc-channels.js';
import type {
  SubtitleProgressEvent,
  WaveformPeaksPayload,
} from '../shared/types.js';

// Statically mirror IPC_CHANNELS so preload.cjs performs zero runtime require()
// into ESM shared modules and works cleanly under Electron sandbox=true.
const CHANNELS: {
  [K in keyof typeof IPC_CHANNELS]: (typeof IPC_CHANNELS)[K];
} = {
  getServerConnectionInfo: 'studio:get-server-connection-info',
  selectLocalImages: 'studio:select-local-images',
  selectImageFolder: 'studio:select-image-folder',
  selectMediaFiles: 'studio:select-media-files',
  selectMediaFolder: 'studio:select-media-folder',
  selectDirectory: 'studio:select-directory',
  readClipboard: 'studio:read-clipboard',
  openPath: 'studio:open-path',
  revealInFolder: 'studio:reveal-in-folder',
  openExtensionDir: 'studio:open-extension-dir',

  subtitleInspectMedia: 'subtitle:inspect-media',
  subtitleExtractPeaks: 'subtitle:extract-peaks',
  subtitleAlignRow: 'subtitle:align-row',
  subtitleRunBatch: 'subtitle:run-batch',
  subtitleCancelBatch: 'subtitle:cancel-batch',
  subtitleExportSrt: 'subtitle:export-srt',
  subtitleExportBatchSrt: 'subtitle:export-batch-srt',
  subtitleGetAudioUrl: 'subtitle:get-audio-url',
  subtitleProgress: 'subtitle:progress',
} as const;

const studioBridge: StudioDesktopBridge = {
  getServerConnectionInfo: (): Promise<ServerConnectionInfo> =>
    ipcRenderer.invoke(CHANNELS.getServerConnectionInfo),

  selectLocalImages: (): Promise<string[]> =>
    ipcRenderer.invoke(CHANNELS.selectLocalImages),

  selectImageFolder: (): Promise<{ folderPath: string; files: string[] } | null> =>
    ipcRenderer.invoke(CHANNELS.selectImageFolder),

  selectMediaFiles: (): Promise<string[]> =>
    ipcRenderer.invoke(CHANNELS.selectMediaFiles),

  selectMediaFolder: (): Promise<{ folderPath: string; files: string[] } | null> =>
    ipcRenderer.invoke(CHANNELS.selectMediaFolder),

  selectDirectory: (title?: string): Promise<string | null> =>
    ipcRenderer.invoke(CHANNELS.selectDirectory, title),

  readClipboard: (): Promise<{ html?: string; plain?: string }> =>
    ipcRenderer.invoke(CHANNELS.readClipboard),

  openPath: (targetPath: string): Promise<void> =>
    ipcRenderer.invoke(CHANNELS.openPath, targetPath),

  revealInFolder: (targetPath: string): Promise<void> =>
    ipcRenderer.invoke(CHANNELS.revealInFolder, targetPath),

  openExtensionDir: (): Promise<string> =>
    ipcRenderer.invoke(CHANNELS.openExtensionDir),

  getPathForFile: (file: File): string => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },

  subtitleInspectMedia: (paths: string[]): Promise<InspectedMediaFile[]> =>
    ipcRenderer.invoke(CHANNELS.subtitleInspectMedia, paths),

  subtitleExtractPeaks: (payload: {
    rowId: string;
    audioPath: string;
    peaksPerSecond?: number;
  }): Promise<WaveformPeaksPayload> =>
    ipcRenderer.invoke(CHANNELS.subtitleExtractPeaks, payload),

  subtitleAlignRow: (payload: SubtitleAlignRowRequest): Promise<SubtitleAlignRowResponse> =>
    ipcRenderer.invoke(CHANNELS.subtitleAlignRow, payload),

  subtitleRunBatch: (payload: SubtitleRunBatchRequest): Promise<SubtitleRunBatchResponse> =>
    ipcRenderer.invoke(CHANNELS.subtitleRunBatch, payload),

  subtitleCancelBatch: (batchId?: string): Promise<void> =>
    ipcRenderer.invoke(CHANNELS.subtitleCancelBatch, batchId),

  subtitleExportSrt: (payload: SubtitleExportSrtRequest): Promise<{ outputPath: string }> =>
    ipcRenderer.invoke(CHANNELS.subtitleExportSrt, payload),

  subtitleExportBatchSrt: (
    payload: SubtitleExportBatchSrtRequest,
  ): Promise<{ exported: Array<{ rowId: string; outputPath: string }> }> =>
    ipcRenderer.invoke(CHANNELS.subtitleExportBatchSrt, payload),

  subtitleGetAudioUrl: (audioPath: string): Promise<string> =>
    ipcRenderer.invoke(CHANNELS.subtitleGetAudioUrl, audioPath),

  onSubtitleProgress: (listener: (event: SubtitleProgressEvent) => void): (() => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: SubtitleProgressEvent) => {
      listener(payload);
    };
    ipcRenderer.on(CHANNELS.subtitleProgress, wrapped);
    return () => {
      ipcRenderer.removeListener(CHANNELS.subtitleProgress, wrapped);
    };
  },
};

contextBridge.exposeInMainWorld('studioBridge', studioBridge);
