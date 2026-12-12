import type {
  AddProjectAssetsRequest,
  AddProjectAssetsResponse,
  AlignProjectSubtitlesRequest,
  ApplyCalibrationRequest,
  ApplyClusterFlowModelRequest,
  ApplyClusterFlowModelResponse,
  ApplySegmentPromptRequest,
  ApplySegmentPromptResponse,
  AutoTrimSilenceRequest,
  AutoTrimSilenceResponse,
  BatchStartRequest,
  BatchStartResponse,
  BatchStatusResponse,
  BatchStopResponse,
  BrowserAliasPatchRequest,
  BrowserFocusTabRequest,
  BrowserModelLockPatchRequest,
  BrowserServiceRecheckRequest,
  BrowserServicesSnapshotResponse,
  BrowserServiceToggleRequest,
  ClaimBrowserClipsResponse,
  ConcatProjectRequest,
  CreateProjectRequest,
  DownloadComponentsRequest,
  ExportProjectSrtResponse,
  HandoffSubtitleResponse,
  ImportClipboardProjectsRequest,
  ImportClipboardProjectsResponse,
  NoticeEventPayload,
  PipelineRuntimeStatus,
  ReloadBrowserTabRequest,
  ReloadBrowserTabResponse,
  ReloadExtensionsRequest,
  ReloadExtensionsResponse,
  RerunSegmentRequest,
  SegmentAudioAnalysisResponse,
  ServerConnectionInfo,
  StartPipelineRequest,
  StudioSnapshot,
  SynthesizeTtsRequest,
  UpdateProjectSubtitlesRequest,
} from '../../shared/api-contract';
import { SSE_EVENTS } from '../../shared/ipc-channels';
import type { FlowModelId, PlatformId } from '../../shared/platform-models';
import type {
  BatchWorkflowStatus,
  BrowserWorkerState,
  ComponentCenterStatus,
  CreditCalibrationSuggestion,
  StudioSettings,
  StudioSettingsPatch,
  SubtitleBatchRow,
  VideoProject,
  VideoProjectPatch,
  VideoSegment,
  VideoSegmentPatch,
  WaveformPeaksPayload,
} from '../../shared/types';
import { APP_VERSION } from './app-meta';

export interface StudioSseHandlers {
  onSnapshot?: (snapshot: StudioSnapshot) => void;
  onProjectUpdated?: (project: VideoProject) => void;
  onProjectDeleted?: (projectId: string) => void;
  onSegmentUpdated?: (payload: { projectId: string; segment: VideoSegment }) => void;
  onBrowserPoolUpdated?: (browsers: BrowserWorkerState[]) => void;
  onCreditCalibration?: (suggestions: CreditCalibrationSuggestion[]) => void;
  onComponentProgress?: (status: ComponentCenterStatus) => void;
  onPipelineStatus?: (status: PipelineRuntimeStatus) => void;
  onBatchStatus?: (status: BatchWorkflowStatus) => void;
  onNotice?: (notice: NoticeEventPayload) => void;
  onConnectionChange?: (connected: boolean) => void;
}

export class StudioApiError extends Error {
  public readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'StudioApiError';
    this.status = status;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unwrapField<T>(payload: unknown, field: string): T {
  if (isRecord(payload) && field in payload && payload[field] !== undefined) {
    return payload[field] as T;
  }
  return payload as T;
}

export function buildHttpSubtitleRowAudioUrl(rowId: string): string | null {
  if (
    typeof window === 'undefined' ||
    (location.protocol !== 'http:' && location.protocol !== 'https:') ||
    (location.hostname !== '127.0.0.1' && location.hostname !== 'localhost')
  ) {
    return null;
  }
  let token = '';
  try {
    token = (sessionStorage.getItem('fvs_web_auth_token') ?? '').trim();
  } catch {
    token = '';
  }
  const tokenParam = token ? `?token=${encodeURIComponent(token)}` : '';
  return `${location.origin}/api/subtitle-rows/${encodeURIComponent(rowId)}/audio${tokenParam}`;
}

export async function resolveServerConnection(): Promise<{
  info: ServerConnectionInfo;
  standalonePreview: boolean;
}> {
  if (typeof window !== 'undefined' && window.studioBridge?.getServerConnectionInfo) {
    const info = await window.studioBridge.getServerConnectionInfo();
    return { info, standalonePreview: false };
  }
  if (
    typeof window !== 'undefined' &&
    (location.protocol === 'http:' || location.protocol === 'https:') &&
    (location.hostname === '127.0.0.1' || location.hostname === 'localhost')
  ) {
    const searchParams = new URLSearchParams(location.search);
    const hashParams = new URLSearchParams(location.hash.replace(/^#/, ''));
    const urlToken = searchParams.get('token') ?? hashParams.get('token') ?? '';
    let token = urlToken.trim();
    if (token) {
      try {
        sessionStorage.setItem('fvs_web_auth_token', token);
      } catch {
        // Ignore storage restrictions
      }
      if (searchParams.has('token') || hashParams.has('token')) {
        try {
          window.history.replaceState(null, '', location.pathname);
        } catch {
          // Ignore history restrictions
        }
      }
    } else {
      try {
        token = (sessionStorage.getItem('fvs_web_auth_token') ?? '').trim();
      } catch {
        token = '';
      }
    }
    if (token) {
      const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      return {
        info: {
          baseUrl: location.origin,
          bridgeWsUrl: `${wsProto}//${location.host}/bridge`,
          bridgePort: Number(location.port) || 18788,
          authToken: token,
          extensionDir: '',
          version: APP_VERSION,
          platform: 'web',
        },
        standalonePreview: false,
      };
    }
  }
  return {
    info: {
      baseUrl: '',
      bridgeWsUrl: 'ws://127.0.0.1:18788/bridge',
      bridgePort: 18788,
      authToken: '',
      extensionDir: 'extension-build',
      version: APP_VERSION,
      platform: 'web',
    },
    standalonePreview: true,
  };
}

export class StudioApiClient {
  private readonly baseUrl: string;
  private readonly authToken: string;

  constructor(info: ServerConnectionInfo) {
    this.baseUrl = info.baseUrl.replace(/\/+$/, '');
    this.authToken = info.authToken;
  }

  public getAssetThumbUrl(projectId: string, assetId: string): string {
    if (!this.baseUrl) return '';
    const tokenParam = this.authToken
      ? `?token=${encodeURIComponent(this.authToken)}`
      : '';
    return `${this.baseUrl}/api/assets/${encodeURIComponent(projectId)}/${encodeURIComponent(assetId)}${tokenParam}`;
  }

  public getSegmentVideoUrl(
    projectId: string,
    segmentId: string,
    cacheBuster?: number | string,
  ): string {
    if (!this.baseUrl) return '';
    const params = new URLSearchParams();
    if (this.authToken) params.set('token', this.authToken);
    if (cacheBuster !== undefined) params.set('v', String(cacheBuster));
    const qs = params.toString();
    return `${this.baseUrl}/api/projects/${encodeURIComponent(projectId)}/segments/${encodeURIComponent(segmentId)}/video${qs ? `?${qs}` : ''}`;
  }

  public getFinalVideoUrl(
    projectId: string,
    cacheBuster?: number | string,
  ): string {
    if (!this.baseUrl) return '';
    const params = new URLSearchParams();
    if (this.authToken) params.set('token', this.authToken);
    if (cacheBuster !== undefined) params.set('v', String(cacheBuster));
    const qs = params.toString();
    return `${this.baseUrl}/api/projects/${encodeURIComponent(projectId)}/final-video${qs ? `?${qs}` : ''}`;
  }

  public getSubtitleRowAudioUrl(rowId: string): string {
    if (!this.baseUrl) return '';
    const tokenParam = this.authToken
      ? `?token=${encodeURIComponent(this.authToken)}`
      : '';
    return `${this.baseUrl}/api/subtitle-rows/${encodeURIComponent(rowId)}/audio${tokenParam}`;
  }

  public async getSegmentAudioAnalysis(
    projectId: string,
    segmentId: string,
  ): Promise<SegmentAudioAnalysisResponse> {
    return this.request<SegmentAudioAnalysisResponse>(
      'GET',
      `/api/projects/${encodeURIComponent(projectId)}/segments/${encodeURIComponent(segmentId)}/audio-analysis`,
    );
  }

  public async autoTrimProjectSilence(
    projectId: string,
    req: AutoTrimSilenceRequest = {},
  ): Promise<AutoTrimSilenceResponse> {
    return this.request<AutoTrimSilenceResponse>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/auto-trim-silence`,
      req,
    );
  }

  public async synthesizeTts(
    req: SynthesizeTtsRequest,
    signal?: AbortSignal,
  ): Promise<Blob> {
    if (!this.baseUrl) {
      throw new StudioApiError('桌面本地服务未连接', 0);
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'audio/mpeg, application/json',
    };
    if (this.authToken) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }
    const response = await fetch(`${this.baseUrl}/api/tts/speak`, {
      method: 'POST',
      headers,
      body: JSON.stringify(req),
      signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      let msg = `语音朗读合成失败 (${response.status})`;
      try {
        const parsed = JSON.parse(text) as { error?: string; message?: string };
        if (typeof parsed?.error === 'string' && parsed.error.trim()) {
          msg = parsed.error;
        } else if (typeof parsed?.message === 'string' && parsed.message.trim()) {
          msg = parsed.message;
        }
      } catch {
        if (text.trim()) msg = text.trim();
      }
      throw new StudioApiError(msg, response.status);
    }
    return response.blob();
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T> {
    if (!this.baseUrl) {
      throw new StudioApiError('桌面本地服务未连接', 0);
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (this.authToken) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    const text = await response.text();
    let parsed: unknown = null;
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!response.ok) {
      let msg = `请求失败 (${response.status})`;
      if (isRecord(parsed)) {
        if (typeof parsed.error === 'string' && parsed.error.trim()) {
          msg = parsed.error;
        } else if (typeof parsed.message === 'string' && parsed.message.trim()) {
          msg = parsed.message;
        }
      } else if (typeof parsed === 'string' && parsed.trim()) {
        msg = parsed;
      }
      throw new StudioApiError(msg, response.status);
    }

    return parsed as T;
  }

  public subscribeEvents(handlers: StudioSseHandlers): () => void {
    if (!this.baseUrl || typeof EventSource === 'undefined') {
      handlers.onConnectionChange?.(false);
      return () => undefined;
    }

    const url = `${this.baseUrl}/api/events?token=${encodeURIComponent(this.authToken)}`;
    const es = new EventSource(url);

    const safeJson = <T>(raw: string): T | null => {
      try {
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    };

    es.onopen = () => {
      handlers.onConnectionChange?.(true);
    };

    es.onerror = () => {
      handlers.onConnectionChange?.(false);
    };

    es.addEventListener(SSE_EVENTS.snapshot, (ev) => {
      const data = safeJson<StudioSnapshot>((ev as MessageEvent<string>).data);
      if (data) handlers.onSnapshot?.(data);
    });

    es.addEventListener(SSE_EVENTS.projectUpdated, (ev) => {
      const raw = safeJson<unknown>((ev as MessageEvent<string>).data);
      if (!raw) return;
      const project = unwrapField<VideoProject>(raw, 'project');
      if (project && typeof project.id === 'string') {
        handlers.onProjectUpdated?.(project);
      }
    });

    es.addEventListener(SSE_EVENTS.projectDeleted, (ev) => {
      const raw = safeJson<unknown>((ev as MessageEvent<string>).data);
      if (!raw) return;
      const id = isRecord(raw)
        ? String(raw.projectId ?? raw.id ?? '')
        : typeof raw === 'string'
          ? raw
          : '';
      if (id) handlers.onProjectDeleted?.(id);
    });

    es.addEventListener(SSE_EVENTS.segmentUpdated, (ev) => {
      const raw = safeJson<unknown>((ev as MessageEvent<string>).data);
      if (!isRecord(raw)) return;
      const segment = unwrapField<VideoSegment>(raw, 'segment');
      const projectId =
        typeof raw.projectId === 'string' ? raw.projectId : segment?.projectId;
      if (projectId && segment && typeof segment.id === 'string') {
        handlers.onSegmentUpdated?.({ projectId, segment });
      }
    });

    es.addEventListener(SSE_EVENTS.browserPoolUpdated, (ev) => {
      const raw = safeJson<unknown>((ev as MessageEvent<string>).data);
      if (!raw) return;
      const browsers = Array.isArray(raw)
        ? (raw as BrowserWorkerState[])
        : unwrapField<BrowserWorkerState[]>(raw, 'browsers');
      if (Array.isArray(browsers)) {
        handlers.onBrowserPoolUpdated?.(browsers);
      }
    });

    es.addEventListener(SSE_EVENTS.creditCalibrationSuggested, (ev) => {
      const raw = safeJson<unknown>((ev as MessageEvent<string>).data);
      if (!raw) return;
      if (Array.isArray(raw)) {
        handlers.onCreditCalibration?.(raw as CreditCalibrationSuggestion[]);
      } else if (isRecord(raw) && Array.isArray(raw.suggestions)) {
        handlers.onCreditCalibration?.(raw.suggestions as CreditCalibrationSuggestion[]);
      } else if (isRecord(raw) && Array.isArray(raw.calibrationSuggestions)) {
        handlers.onCreditCalibration?.(
          raw.calibrationSuggestions as CreditCalibrationSuggestion[],
        );
      } else if (isRecord(raw) && 'modelId' in raw) {
        handlers.onCreditCalibration?.([raw as unknown as CreditCalibrationSuggestion]);
      }
    });

    es.addEventListener(SSE_EVENTS.componentProgress, (ev) => {
      const raw = safeJson<unknown>((ev as MessageEvent<string>).data);
      if (!raw) return;
      const status = unwrapField<ComponentCenterStatus>(raw, 'components');
      if (status && typeof status.allReady === 'boolean') {
        handlers.onComponentProgress?.(status);
      }
    });

    es.addEventListener(SSE_EVENTS.pipelineStatus, (ev) => {
      const raw = safeJson<unknown>((ev as MessageEvent<string>).data);
      if (!raw) return;
      const status = unwrapField<PipelineRuntimeStatus>(raw, 'pipeline');
      if (status && typeof status.running === 'boolean') {
        handlers.onPipelineStatus?.(status);
      }
    });

    es.addEventListener(SSE_EVENTS.batchStatus, (ev) => {
      const raw = safeJson<unknown>((ev as MessageEvent<string>).data);
      if (!raw) return;
      const status = unwrapField<BatchWorkflowStatus>(raw, 'batch');
      if (status && typeof status.active === 'boolean' && typeof status.phase === 'string') {
        handlers.onBatchStatus?.(status);
      }
    });

    es.addEventListener(SSE_EVENTS.notice, (ev) => {
      const raw = safeJson<NoticeEventPayload>((ev as MessageEvent<string>).data);
      if (raw && typeof raw.message === 'string') {
        handlers.onNotice?.(raw);
      }
    });

    return () => {
      es.close();
    };
  }

  public async getSnapshot(): Promise<StudioSnapshot> {
    return this.request<StudioSnapshot>('GET', '/api/snapshot');
  }

  public async createProject(req: CreateProjectRequest = {}): Promise<VideoProject> {
    const raw = await this.request<unknown>('POST', '/api/projects', req);
    return unwrapField<VideoProject>(raw, 'project');
  }

  public async importClipboardProjects(
    req: ImportClipboardProjectsRequest,
  ): Promise<ImportClipboardProjectsResponse> {
    return this.request<ImportClipboardProjectsResponse>(
      'POST',
      '/api/projects/import-clipboard',
      req,
    );
  }

  public async patchProject(
    id: string,
    patch: VideoProjectPatch,
  ): Promise<VideoProject> {
    const raw = await this.request<unknown>(
      'PATCH',
      `/api/projects/${encodeURIComponent(id)}`,
      patch,
    );
    return unwrapField<VideoProject>(raw, 'project');
  }

  public async deleteProject(id: string): Promise<void> {
    await this.request<unknown>('DELETE', `/api/projects/${encodeURIComponent(id)}`);
  }

  public async addLocalAssets(
    projectId: string,
    sources: string[],
  ): Promise<AddProjectAssetsResponse> {
    const body: AddProjectAssetsRequest = { sources };
    return this.request<AddProjectAssetsResponse>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/assets/local`,
      body,
    );
  }

  public async addUrlAssets(
    projectId: string,
    sources: string[],
  ): Promise<AddProjectAssetsResponse> {
    const body: AddProjectAssetsRequest = { sources };
    return this.request<AddProjectAssetsResponse>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/assets/url`,
      body,
    );
  }

  public async removeAsset(projectId: string, assetId: string): Promise<VideoProject> {
    const raw = await this.request<unknown>(
      'DELETE',
      `/api/projects/${encodeURIComponent(projectId)}/assets/${encodeURIComponent(assetId)}`,
    );
    return unwrapField<VideoProject>(raw, 'project');
  }

  public async patchSegment(
    projectId: string,
    segmentId: string,
    patch: VideoSegmentPatch,
  ): Promise<VideoProject> {
    const raw = await this.request<unknown>(
      'PATCH',
      `/api/projects/${encodeURIComponent(projectId)}/segments/${encodeURIComponent(segmentId)}`,
      patch,
    );
    return unwrapField<VideoProject>(raw, 'project');
  }

  public async applySegmentPrompt(
    projectId: string,
    segmentId: string,
    req: ApplySegmentPromptRequest,
  ): Promise<ApplySegmentPromptResponse> {
    return this.request<ApplySegmentPromptResponse>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/segments/${encodeURIComponent(segmentId)}/apply-prompt`,
      req,
    );
  }

  public async rerunSegment(
    projectId: string,
    segmentId: string,
    req: RerunSegmentRequest = {},
  ): Promise<{ project: VideoProject; pipeline: PipelineRuntimeStatus }> {
    return this.request<{ project: VideoProject; pipeline: PipelineRuntimeStatus }>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/segments/${encodeURIComponent(segmentId)}/rerun`,
      req,
    );
  }

  public async approveSegment(
    projectId: string,
    segmentId: string,
  ): Promise<VideoProject> {
    return this.request<VideoProject>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/segments/${encodeURIComponent(segmentId)}/approve`,
      {},
    );
  }

  public async retryFailedSegments(projectId: string): Promise<VideoProject> {
    const raw = await this.request<unknown>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/retry-failed`,
    );
    return unwrapField<VideoProject>(raw, 'project');
  }

  public async concatProject(
    projectId: string,
    req: ConcatProjectRequest = {},
  ): Promise<VideoProject> {
    const raw = await this.request<unknown>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/concat`,
      req,
    );
    return unwrapField<VideoProject>(raw, 'project');
  }

  public async alignProjectSubtitles(
    projectId: string,
    req: AlignProjectSubtitlesRequest = {},
  ): Promise<VideoProject> {
    const raw = await this.request<unknown>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/align-subtitles`,
      req,
    );
    return unwrapField<VideoProject>(raw, 'project');
  }

  public async getProjectFinalWaveform(projectId: string): Promise<WaveformPeaksPayload> {
    return this.request<WaveformPeaksPayload>(
      'GET',
      `/api/projects/${encodeURIComponent(projectId)}/final-waveform`,
    );
  }

  public async updateProjectSubtitles(
    projectId: string,
    req: UpdateProjectSubtitlesRequest,
  ): Promise<VideoProject> {
    const raw = await this.request<unknown>(
      'PATCH',
      `/api/projects/${encodeURIComponent(projectId)}/subtitles`,
      req,
    );
    return unwrapField<VideoProject>(raw, 'project');
  }

  public async exportProjectSrt(projectId: string): Promise<ExportProjectSrtResponse> {
    return this.request<ExportProjectSrtResponse>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/export-srt`,
    );
  }

  public async handoffProjectToSubtitle(
    projectId: string,
  ): Promise<HandoffSubtitleResponse> {
    return this.request<HandoffSubtitleResponse>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/handoff-subtitle`,
    );
  }

  public async claimProjectBrowserClips(
    projectId: string,
  ): Promise<ClaimBrowserClipsResponse> {
    return this.request<ClaimBrowserClipsResponse>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/claim-browser-clips`,
    );
  }

  public async startPipeline(
    req: StartPipelineRequest = {},
  ): Promise<PipelineRuntimeStatus> {
    const raw = await this.request<unknown>('POST', '/api/pipeline/start', req);
    return unwrapField<PipelineRuntimeStatus>(raw, 'pipeline');
  }

  public async stopPipeline(): Promise<PipelineRuntimeStatus> {
    const raw = await this.request<unknown>('POST', '/api/pipeline/stop');
    return unwrapField<PipelineRuntimeStatus>(raw, 'pipeline');
  }

  public async startBatch(req: BatchStartRequest = {}): Promise<BatchStartResponse> {
    return this.request<BatchStartResponse>('POST', '/api/batch/start', req);
  }

  public async stopBatch(): Promise<BatchStopResponse> {
    const raw = await this.request<unknown>('POST', '/api/batch/stop');
    return unwrapField<BatchStopResponse>(raw, 'batch');
  }

  public async getBatchStatus(): Promise<BatchStatusResponse> {
    const raw = await this.request<unknown>('GET', '/api/batch/status');
    return unwrapField<BatchStatusResponse>(raw, 'batch');
  }

  public async listBrowsers(): Promise<BrowserWorkerState[]> {
    const raw = await this.request<unknown>('GET', '/api/browsers');
    return Array.isArray(raw)
      ? (raw as BrowserWorkerState[])
      : unwrapField<BrowserWorkerState[]>(raw, 'browsers');
  }

  public async getBrowserServicesState(): Promise<BrowserServicesSnapshotResponse> {
    return this.request<BrowserServicesSnapshotResponse>('GET', '/api/browser-services/state');
  }

  public async toggleBrowserService(
    clientId: string,
    serviceId: PlatformId,
    enabled: boolean,
  ): Promise<BrowserWorkerState> {
    const body: BrowserServiceToggleRequest = { clientId, serviceId, enabled };
    return this.request<BrowserWorkerState>('POST', '/api/browser-services/toggle', body);
  }

  public async recheckBrowserService(
    clientId: string,
    serviceId: PlatformId,
  ): Promise<BrowserWorkerState> {
    const body: BrowserServiceRecheckRequest = { clientId, serviceId };
    return this.request<BrowserWorkerState>('POST', '/api/browser-services/recheck', body);
  }

  public async applyClusterFlowModel(
    req: ApplyClusterFlowModelRequest,
  ): Promise<ApplyClusterFlowModelResponse> {
    return this.request<ApplyClusterFlowModelResponse>(
      'POST',
      '/api/browser-services/apply-flow-model',
      req,
    );
  }

  public async focusBrowserTab(clientId: string, tabId: number): Promise<void> {
    const body: BrowserFocusTabRequest = { clientId, tabId };
    await this.request<unknown>('POST', '/api/browser-services/focus-tab', body);
  }

  public async setBrowserAlias(clientId: string, alias: string): Promise<BrowserWorkerState> {
    const body: BrowserAliasPatchRequest = { alias };
    return this.request<BrowserWorkerState>(
      'PATCH',
      `/api/browsers/${encodeURIComponent(clientId)}/alias`,
      body,
    );
  }

  public async setBrowserModelLock(
    clientId: string,
    modelId: FlowModelId | null,
    applyNow = true,
  ): Promise<BrowserWorkerState> {
    const body: BrowserModelLockPatchRequest = { modelId, applyNow };
    return this.request<BrowserWorkerState>(
      'PATCH',
      `/api/browsers/${encodeURIComponent(clientId)}/model-lock`,
      body,
    );
  }

  public async refreshBrowserCredits(clientId: string): Promise<BrowserWorkerState> {
    return this.request<BrowserWorkerState>(
      'POST',
      `/api/browsers/${encodeURIComponent(clientId)}/refresh-credits`,
    );
  }

  public async reloadBrowserExtensions(clientIds?: string[]): Promise<ReloadExtensionsResponse> {
    const body: ReloadExtensionsRequest = clientIds ? { clientIds } : {};
    return this.request<ReloadExtensionsResponse>(
      'POST',
      '/api/browsers/reload-extensions',
      body,
    );
  }

  public async clearBrowserCooldown(clientId: string): Promise<void> {
    await this.request<unknown>(
      'POST',
      `/api/browsers/${encodeURIComponent(clientId)}/clear-cooldown`,
    );
  }

  public async cleanupBrowserTabs(clientId: string): Promise<void> {
    await this.request<unknown>(
      'POST',
      `/api/browsers/${encodeURIComponent(clientId)}/cleanup-tabs`,
    );
  }

  public async reloadBrowserTab(
    clientId: string,
    req: ReloadBrowserTabRequest = {},
  ): Promise<ReloadBrowserTabResponse> {
    return this.request<ReloadBrowserTabResponse>(
      'POST',
      `/api/browsers/${encodeURIComponent(clientId)}/reload-tab`,
      req,
    );
  }

  public async applyCreditCalibration(
    req: ApplyCalibrationRequest,
  ): Promise<{ settings?: StudioSettings; calibrationSuggestions?: CreditCalibrationSuggestion[] }> {
    const raw = await this.request<unknown>('POST', '/api/credits/apply-calibration', req);
    if (isRecord(raw)) {
      return {
        settings: isRecord(raw.settings)
          ? (raw.settings as unknown as StudioSettings)
          : 'settingsVersion' in raw
            ? (raw as unknown as StudioSettings)
            : undefined,
        calibrationSuggestions: Array.isArray(raw.calibrationSuggestions)
          ? (raw.calibrationSuggestions as CreditCalibrationSuggestion[])
          : undefined,
      };
    }
    return {};
  }

  public async getSettings(): Promise<StudioSettings> {
    const raw = await this.request<unknown>('GET', '/api/settings');
    return unwrapField<StudioSettings>(raw, 'settings');
  }

  public async patchSettings(patch: StudioSettingsPatch): Promise<StudioSettings> {
    const raw = await this.request<unknown>('PATCH', '/api/settings', patch);
    return unwrapField<StudioSettings>(raw, 'settings');
  }

  public async getComponentsStatus(): Promise<ComponentCenterStatus> {
    const raw = await this.request<unknown>('GET', '/api/components/status');
    return unwrapField<ComponentCenterStatus>(raw, 'components');
  }

  public async downloadComponents(
    target: DownloadComponentsRequest['target'],
  ): Promise<ComponentCenterStatus> {
    const body: DownloadComponentsRequest = { target };
    const raw = await this.request<unknown>('POST', '/api/components/download', body);
    return unwrapField<ComponentCenterStatus>(raw, 'components');
  }

  public async cancelComponentsDownload(): Promise<ComponentCenterStatus | null> {
    const raw = await this.request<unknown>('POST', '/api/components/cancel');
    if (isRecord(raw) && 'components' in raw) {
      return raw.components as ComponentCenterStatus;
    }
    if (isRecord(raw) && 'allReady' in raw) {
      return raw as unknown as ComponentCenterStatus;
    }
    return null;
  }

  public async importLocalModels(dirPath: string): Promise<ComponentCenterStatus> {
    const raw = await this.request<unknown>('POST', '/api/components/import-models', {
      dirPath,
    });
    return unwrapField<ComponentCenterStatus>(raw, 'components');
  }

  public async importLocalFfmpeg(dirPath: string): Promise<ComponentCenterStatus> {
    const raw = await this.request<unknown>('POST', '/api/components/import-ffmpeg', {
      dirPath,
    });
    return unwrapField<ComponentCenterStatus>(raw, 'components');
  }

  public async getSubtitleRows(): Promise<SubtitleBatchRow[]> {
    const raw = await this.request<unknown>('GET', '/api/subtitle-rows');
    return Array.isArray(raw)
      ? (raw as SubtitleBatchRow[])
      : unwrapField<SubtitleBatchRow[]>(raw, 'rows');
  }

  public async putSubtitleRows(rows: SubtitleBatchRow[]): Promise<SubtitleBatchRow[]> {
    const raw = await this.request<unknown>('PUT', '/api/subtitle-rows', { rows });
    return Array.isArray(raw)
      ? (raw as SubtitleBatchRow[])
      : unwrapField<SubtitleBatchRow[]>(raw, 'rows');
  }
}
