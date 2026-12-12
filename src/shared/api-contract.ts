import type {
  AlignmentSettings,
  BatchStartRequest,
  BatchWorkflowPhase,
  BatchWorkflowProjectOutcome,
  BatchWorkflowStatus,
  BrowserWorkerState,
  ClipboardColumnMapping,
  ComponentCenterStatus,
  CreditCalibrationSuggestion,
  ExportSettings,
  PronunciationEntry,
  ResolvedBatchStartRequest,
  StudioSettings,
  StudioSettingsPatch,
  SubtitleBatchRow,
  SubtitleCue,
  SubtitleProgressEvent,
  VideoProject,
  VideoProjectPatch,
  VideoSegment,
  VideoSegmentPatch,
  WaveformPeaksPayload,
} from './types.js';
import type {
  AspectRatio,
  FlowModelId,
  ModelId,
  PlatformId,
  VideoResolution,
} from './platform-models.js';

// ============================================================================
// 1. Server Connection & Snapshot Contracts (REST + SSE over 127.0.0.1)
// ============================================================================

export interface ServerConnectionInfo {
  baseUrl: string;
  bridgeWsUrl: string;
  bridgePort: number;
  authToken: string;
  extensionDir: string;
  version: string;
  platform: string;
}

export interface PipelineRuntimeStatus {
  running: boolean;
  stopping: boolean;
  activeProjectIds: string[];
  activeSegmentIds?: string[];
  queuedSegmentIds?: string[];
  inFlightSegmentIds?: string[];
  totalPendingSegments: number;
  totalActiveSegments: number;
  totalReadySegments: number;
  totalFailedSegments: number;
  totalOnlineBrowsers: number;
  totalAvailableCredits: number;
  startedAt: number | null;
}

export interface StudioLogEntry {
  id: number;
  ts: number;
  level: 'info' | 'warn' | 'error';
  category: string;
  message: string;
  metaJson?: string | null;
}

export interface StudioSnapshot {
  version: string;
  settings: StudioSettings;
  projects: VideoProject[];
  subtitleRows: SubtitleBatchRow[];
  browsers: BrowserWorkerState[];
  pipeline: PipelineRuntimeStatus;
  batch?: BatchWorkflowStatus;
  components: ComponentCenterStatus;
  calibrationSuggestions: CreditCalibrationSuggestion[];
  recentLogs: StudioLogEntry[];
}

// ============================================================================
// 2. REST API Request / Response Payloads
// ============================================================================

export interface CreateProjectRequest {
  name?: string;
  sourceType?: 'manual' | 'clipboard_sheets' | 'local_images';
  languageId?: string;
  subtitlePresetId?: string;
  rawScript?: string;
  maxSyllablesPerSegment?: number;
  syllablesPerSec?: number;
  templateId?: string;
  platform?: PlatformId;
  modelId?: ModelId;
  resolution?: VideoResolution;
  aspectRatio?: AspectRatio;
  outputsPerPrompt?: number;
  useEndFrames?: boolean;
  autoGenerateSubtitles?: boolean;
  outputDir?: string | null;
  imageSources?: string[];
}

export interface ImportClipboardProjectsRequest {
  rows: Array<{
    name?: string;
    rawScript: string;
    imageSources?: string[];
  }>;
  mapping?: ClipboardColumnMapping;
  platform?: PlatformId;
  modelId?: ModelId;
  resolution?: VideoResolution;
  aspectRatio?: AspectRatio;
  templateId?: string;
  languageId?: string;
  maxSyllablesPerSegment?: number;
  syllablesPerSec?: number;
}

export interface ImportClipboardProjectsResponse {
  projects: VideoProject[];
  warnings: string[];
}

export interface AddProjectAssetsRequest {
  sources: string[];
}

export interface AddProjectAssetsResponse {
  project: VideoProject;
  addedCount: number;
  deduplicatedCount: number;
  warnings: string[];
}

export interface StartPipelineRequest {
  projectIds?: string[];
}

export interface BatchStartResponse {
  pipeline: PipelineRuntimeStatus;
  batch: BatchWorkflowStatus;
}

export type BatchStopResponse = BatchWorkflowStatus;
export type BatchStatusResponse = BatchWorkflowStatus;

export interface ApplyCalibrationRequest {
  modelId: ModelId;
  resolution: VideoResolution;
  durationSec: number;
  observedCost: number;
}

export interface DownloadComponentsRequest {
  target: 'all' | 'models' | 'ffmpeg';
}

export interface BrowserServiceToggleRequest {
  clientId: string;
  serviceId: PlatformId;
  enabled: boolean;
}

export interface BrowserServiceRecheckRequest {
  clientId: string;
  serviceId: PlatformId;
}

export interface BrowserFocusTabRequest {
  clientId: string;
  tabId: number;
}

export interface BrowserAliasPatchRequest {
  alias: string;
}

export interface BrowserModelLockPatchRequest {
  modelId: FlowModelId | null;
  applyNow?: boolean;
}

export interface BrowserServicesSnapshotResponse {
  browsers: BrowserWorkerState[];
  updatedAtMs: number;
}

export interface ReloadExtensionsRequest {
  clientIds?: string[];
}

export interface ReloadExtensionsResponse {
  reloaded: number;
  skippedBusy: number;
  skippedUnsupported: number;
  skippedOffline: number;
  expectedVersion: string;
  expectedBuildHash: string;
  extensionDir: string;
}

export interface ApplySegmentPromptRequest {
  promptText: string;
  preserveEachSegmentText?: boolean;
  targetScope: 'project_others' | 'project_pending' | 'selected_segments' | 'all_projects';
  targetSegmentIds?: string[];
}

export interface ApplySegmentPromptResponse {
  updatedProjects: VideoProject[];
  updatedSegmentCount: number;
}

export interface RerunSegmentRequest {
  segmentText?: string;
  customPromptOverride?: string | null;
  startAssetId?: string | null;
  endAssetId?: string | null;
  targetDurationSec?: number;
  startImmediately?: boolean;
}

export interface ApplyClusterFlowModelRequest {
  flowPrimaryModelId: FlowModelId;
  flowFallbackModelId: FlowModelId | null;
  ultraLockUnlimitedFlowModel?: boolean;
  reprobeOnlineBrowsers?: boolean;
}

export interface ApplyClusterFlowModelResponse {
  settings: StudioSettings;
  browsers: BrowserWorkerState[];
}

export interface ReloadBrowserTabRequest {
  serviceId?: PlatformId;
  clearCooldown?: boolean;
  claimProjects?: boolean;
}

export interface ReloadBrowserTabResponse {
  browser: BrowserWorkerState;
  reloadedTabId: number | null;
  claimedCount: number;
}

export interface ClaimBrowserClipsResponse {
  project: VideoProject;
  scannedBrowsers: number;
  claimedCount: number;
  needsCheckClaimedCount?: number;
  inProgressCount: number;
  ambiguousCount: number;
  skippedErrorCount: number;
}

export interface HandoffSubtitleResponse {
  row: SubtitleBatchRow;
  subtitleRows: SubtitleBatchRow[];
}

export interface ConcatProjectRequest {
  allowPartial?: boolean;
}

export interface AlignProjectSubtitlesRequest {
  presetId?: string;
}

export interface UpdateProjectSubtitlesRequest {
  cues: SubtitleCue[];
  locked?: boolean;
  exportSrt?: boolean;
}

export interface ExportProjectSrtResponse {
  project: VideoProject;
  outputPath: string;
}

export interface SegmentAudioAnalysisResponse {
  projectId: string;
  segmentId: string;
  durationMs: number;
  peaksPerSecond: number;
  peaks: number[];
  silence: {
    durationMs: number;
    speechP90Db: number;
    noiseFloorP20Db: number;
    adaptiveThresholdDb: number;
    speechOnsetMs: number;
    speechOffsetMs: number;
    trimStartMs: number;
    trimEndMs: number;
    trimmedHeadMs: number;
    trimmedTailMs: number;
    hasSpeech: boolean;
  };
}

export interface AutoTrimSilenceRequest {
  segmentIds?: string[];
  overwriteManual?: boolean;
}

export interface AutoTrimSilenceResponse {
  project: VideoProject;
  analyzedCount: number;
  trimmedCount: number;
  totalSavedMs: number;
}

export interface SynthesizeTtsRequest {
  text: string;
  lang?: string;
  speed?: number;
}

export interface NoticeEventPayload {
  level: 'info' | 'warn' | 'error';
  message: string;
  ts: number;
}

// ============================================================================
// 3. Electron Preload Bridge (`window.studioBridge`)
// ============================================================================

export interface InspectedMediaFile {
  path: string;
  name: string;
  durationMs: number | null;
}

export interface SubtitleAlignRowRequest {
  row: SubtitleBatchRow;
  languageId?: string;
  settings: AlignmentSettings;
  pronunciationDict: PronunciationEntry[];
  exportSettings?: ExportSettings;
}

export interface SubtitleAlignRowResponse {
  rowId: string;
  cues: SubtitleCue[];
  outputPath?: string | null;
  durationMs: number;
  executionProvider?: 'dml' | 'coreml' | 'cuda' | 'cpu';
}

export interface SubtitleRunBatchRequest {
  rows: SubtitleBatchRow[];
  languageId?: string;
  settings: AlignmentSettings;
  pronunciationDict: PronunciationEntry[];
  exportSettings: ExportSettings;
}

export interface SubtitleRunBatchResponse {
  batchId: string;
  completed: number;
  failed: number;
  skipped: number;
}

export interface SubtitleExportSrtRequest {
  rowId: string;
  audioPath: string | null;
  audioName: string;
  cues: SubtitleCue[];
  languageId?: string;
  exportSettings: ExportSettings;
}

export interface SubtitleExportBatchSrtRequest {
  rows: SubtitleBatchRow[];
  languageId?: string;
  exportSettings: ExportSettings;
}

export interface StudioDesktopBridge {
  getServerConnectionInfo(): Promise<ServerConnectionInfo>;
  selectLocalImages(): Promise<string[]>;
  selectImageFolder(): Promise<{ folderPath: string; files: string[] } | null>;
  selectMediaFiles(): Promise<string[]>;
  selectMediaFolder(): Promise<{ folderPath: string; files: string[] } | null>;
  selectDirectory(title?: string): Promise<string | null>;
  readClipboard(): Promise<{ html?: string; plain?: string }>;
  openPath(targetPath: string): Promise<void>;
  revealInFolder(targetPath: string): Promise<void>;
  openExtensionDir(): Promise<string>;
  getPathForFile(file: File): string;

  // Page 2 Independent Subtitle Studio IPC Bridge
  subtitleInspectMedia(paths: string[]): Promise<InspectedMediaFile[]>;
  subtitleExtractPeaks(payload: {
    rowId: string;
    audioPath: string;
    peaksPerSecond?: number;
  }): Promise<WaveformPeaksPayload>;
  subtitleAlignRow(payload: SubtitleAlignRowRequest): Promise<SubtitleAlignRowResponse>;
  subtitleRunBatch(payload: SubtitleRunBatchRequest): Promise<SubtitleRunBatchResponse>;
  subtitleCancelBatch(batchId?: string): Promise<void>;
  subtitleExportSrt(payload: SubtitleExportSrtRequest): Promise<{ outputPath: string }>;
  subtitleExportBatchSrt(
    payload: SubtitleExportBatchSrtRequest,
  ): Promise<{ exported: Array<{ rowId: string; outputPath: string }> }>;
  subtitleGetAudioUrl(audioPath: string): Promise<string>;
  onSubtitleProgress(listener: (event: SubtitleProgressEvent) => void): () => void;
}

// ============================================================================
// 4. Shared Page 1 <-> Page 2 UI Integration Contract
// ============================================================================

export type ActiveWorkspacePage = 'video_pipeline' | 'subtitle_studio';

export interface SubtitleStudioPageProps {
  /** Shared live settings from studio snapshot (alignment, export, pronunciationDict, defaultLanguageId). */
  settings: StudioSettings;
  /** Shared offline component status so Page 2 knows if models + FFmpeg are ready. */
  components: ComponentCenterStatus;
  /** Persisted Subtitle Studio rows (including any rows handed off from Page 1). */
  initialRows: SubtitleBatchRow[];
  /** Optional rowId to focus immediately (e.g. after clicking "送去对字幕" on Page 1). */
  focusRowId: string | null;
  /** Callback to persist updated Subtitle Studio rows to local SQLite. */
  onPersistRows: (rows: SubtitleBatchRow[]) => Promise<void>;
  /** Callback to open Settings modal directly at a specific tab. */
  onOpenSettings: (tab?: 'templates' | 'presets' | 'automation' | 'components') => void;
  /** Callback to save partial StudioSettings changes (e.g., exportDir). */
  onPatchSettings: (patch: StudioSettingsPatch) => Promise<void>;
  /** Expose live subtitle workbench actions for unified top-bar controls when Page 2 is active. */
  onRegisterToolbarActions?: (actions: SubtitleToolbarBridge | null) => void;
  /** Optional TTS synthesis callback for reading selected subtitle/script text aloud. */
  onSynthesizeTts?: (req: SynthesizeTtsRequest, signal?: AbortSignal) => Promise<Blob>;
}

export interface SubtitleToolbarBridge {
  importMediaFiles: () => Promise<void>;
  importMediaFolder: () => Promise<void>;
  pasteScripts: () => Promise<void>;
  openCleaner?: () => void;
  openAlignmentSettings?: () => void;
  deleteSelected?: () => Promise<void> | void;
  runNewBatchAlign?: () => Promise<void>;
  runBatchAlign: () => Promise<void>;
  cancelBatchAlign: () => Promise<void>;
  exportAllSrt: () => Promise<void>;
  running: boolean;
  rowCount: number;
  doneCount: number;
  selectedCount?: number;
  runnableCount?: number;
  runnableNewCount?: number;
  qaWarningCount?: number;
  activePresetId?: string;
  onChangeActivePreset?: (presetId: string) => void | Promise<void>;
}

export type {
  BatchStartRequest,
  BatchWorkflowPhase,
  BatchWorkflowProjectOutcome,
  BatchWorkflowStatus,
  ResolvedBatchStartRequest,
  VideoProject,
  VideoProjectPatch,
  VideoSegment,
  VideoSegmentPatch,
};
