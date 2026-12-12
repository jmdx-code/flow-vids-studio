export const IPC_CHANNELS = {
  // Desktop shell & dialogs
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

  // Subtitle studio direct bridge (Page 2 independent workbench)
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

export const SSE_EVENTS = {
  snapshot: 'snapshot',
  projectUpdated: 'project.updated',
  projectDeleted: 'project.deleted',
  segmentUpdated: 'segment.updated',
  browserPoolUpdated: 'browserPool.updated',
  creditCalibrationSuggested: 'credit.calibration',
  componentProgress: 'component.progress',
  pipelineStatus: 'pipeline.status',
  batchStatus: 'batch.status',
  notice: 'notice',
} as const;

export const DEFAULT_BRIDGE_PORT = 18788;
export const BRIDGE_WS_PATH = '/bridge';
export const HEARTBEAT_INTERVAL_MS = 1500;
export const WORKER_LEASE_TIMEOUT_MS = 12_000;
