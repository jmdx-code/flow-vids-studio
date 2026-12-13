import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { StudioEventHub } from '../../src/application/event-hub.js';
import {
  PipelineOrchestrator,
  type OrchestratorAutomationDriver,
  type OrchestratorDriverInput,
  type OrchestratorDriverResult,
} from '../../src/application/pipeline-orchestrator.js';
import { ProjectService } from '../../src/application/project-service.js';
import { SubtitleStudioService } from '../../src/application/subtitle-studio-service.js';
import { planFlowTaskExecution } from '../../src/domain/execution-planner.js';
import { classifyAutomationFailure } from '../../src/domain/scheduler-rules.js';
import {
  classifyVidsHttpError,
  parseVidsQuotaMessage,
} from '../../src/infrastructure/automation/vids/vids-parsers.js';
import { TAB_WORKER_CAP } from '../../src/infrastructure/bridge/tab-worker-cluster.js';
import { WsGateway, type ExtensionTabSummary } from '../../src/infrastructure/bridge/ws-gateway.js';
import { AudioStreamServer } from '../../src/infrastructure/media/audio-stream-server.js';
import { ComponentManager } from '../../src/infrastructure/media/component-manager.js';
import { PersistenceClient } from '../../src/infrastructure/persistence/persistence-client.js';
import { resolveFfmpegPath } from '../../src/infrastructure/subtitle/ffmpeg-audio.js';
import { StudioHttpApiServer } from '../../src/server/http-api.js';
import type {
  BrowserServicesSnapshotResponse,
  NoticeEventPayload,
  ReloadBrowserTabResponse,
  StudioSnapshot,
} from '../../src/shared/api-contract.js';
import { BRIDGE_WS_PATH, SSE_EVENTS } from '../../src/shared/ipc-channels.js';
import { findModelSpec, type FlowModelId, type FlowPlanTier, type PlatformId } from '../../src/shared/platform-models.js';
import type { BrowserWorkerState, VideoProject } from '../../src/shared/types.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 30,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function generateSyntheticMp4(
  outputPath: string,
  durationSec: number,
  color: string,
  freqHz: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const ffmpegBin = resolveFfmpegPath();
    const args = [
      '-nostdin',
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=c=${color}:s=320x240:r=24:d=${durationSec}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=${freqHz}:sample_rate=48000:duration=${durationSec}`,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ac',
      '2',
      '-ar',
      '48000',
      '-shortest',
      '-movflags',
      '+faststart',
      outputPath,
    ];
    const child = spawn(ffmpegBin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Failed to synthesize MP4 (code ${String(code)}): ${stderr}`));
    });
  });
}

interface MockVidsCard {
  generationId: string | null;
  mediaId: string | null;
  videoSrc: string | null;
  prompt: string | null;
  inProgress: boolean;
  failed: boolean;
}

interface DualExtHandle {
  ws: WebSocket;
  clientId: string;
  email: string;
  flowTabId: number;
  vidsTabId: number;
  reloadedTabIds: number[];
  scannedVidsCards: MockVidsCard[];
  close(): Promise<void>;
}

async function connectDualTabWorkerExt(params: {
  port: number;
  clientId: string;
  email: string;
  flowTabId: number;
  vidsTabId: number;
  creditsBalance: number;
  planTier?: FlowPlanTier;
  activeModelId?: FlowModelId;
  downloadSamplePath: string;
  hasFlowTab?: boolean;
  hasVidsTab?: boolean;
}): Promise<DualExtHandle> {
  const url = `ws://127.0.0.1:${params.port}${BRIDGE_WS_PATH}`;
  const ws = new WebSocket(url);
  const tabs: ExtensionTabSummary[] = [];
  if (params.hasFlowTab !== false) {
    tabs.push({
      tabId: params.flowTabId,
      windowId: 1,
      url: `https://flow.google.com/project/p-${params.clientId}`,
      title: 'Flow',
      active: false,
      pageMode: 'flow',
    });
  }
  if (params.hasVidsTab !== false) {
    tabs.push({
      tabId: params.vidsTabId,
      windowId: 1,
      url: `https://docs.google.com/videos/d/v-${params.clientId}/edit`,
      title: 'Google Vids',
      active: true,
      pageMode: 'vids',
    });
  }

  let hbTimer: ReturnType<typeof setInterval> | null = null;
  const handle: DualExtHandle = {
    ws,
    clientId: params.clientId,
    email: params.email,
    flowTabId: params.flowTabId,
    vidsTabId: params.vidsTabId,
    reloadedTabIds: [],
    scannedVidsCards: [],
    close: async () => {
      if (hbTimer) {
        clearInterval(hbTimer);
        hbTimer = null;
      }
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
      });
    },
  };

  ws.once('close', () => {
    if (hbTimer) {
      clearInterval(hbTimer);
      hbTimer = null;
    }
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`WS hello timeout for ${params.clientId}`)), 5_000);
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.once('open', () => {
      ws.send(
        JSON.stringify({
          type: 'hello',
          protocolVersion: 1,
          clientId: params.clientId,
          extensionVersion: '1.2.10',
          buildHash: 'test-hash',
          capabilities: [TAB_WORKER_CAP, 'cdp-relay-v1', 'tab-reload-v1', 'extension-reload-v1'],
          pageMode: params.hasVidsTab !== false ? 'vids' : 'flow',
          pageUrl: tabs[0]?.url ?? 'https://flow.google.com/',
          tabId: tabs[0]?.tabId ?? 1,
          email: params.email,
          attachedTabIds: [],
          tempTabIds: [],
          tabs,
        }),
      );
    });
    ws.on('message', async (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      if (msg['type'] === 'welcome') {
        clearTimeout(timer);
        hbTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'heartbeat',
                clientId: params.clientId,
                timestamp: Date.now(),
                pageMode: params.hasVidsTab !== false ? 'vids' : 'flow',
                tabId: tabs[0]?.tabId ?? 1,
                email: params.email,
              }),
            );
          }
        }, 1_500);
        hbTimer.unref();
        resolve();
        return;
      }
      if (msg['type'] === 'ping') {
        ws.send(
          JSON.stringify({
            type: 'heartbeat',
            clientId: params.clientId,
            timestamp: Date.now(),
            pageMode: params.hasVidsTab !== false ? 'vids' : 'flow',
            tabId: tabs[0]?.tabId ?? 1,
            email: params.email,
          }),
        );
        return;
      }
      if (msg['type'] === 'command') {
        const requestId = String(msg['requestId'] ?? '');
        const command = String(msg['command'] ?? '');
        const payload = (msg['payload'] ?? {}) as Record<string, unknown>;

        if (command === 'tabs.listAll') {
          ws.send(JSON.stringify({ type: 'response', requestId, ok: true, data: { tabs } }));
          return;
        }
        if (command === 'tab.reload' || command === 'tabs.reload') {
          const tabId = Number(payload['tabId']);
          handle.reloadedTabIds.push(tabId);
          ws.send(
            JSON.stringify({
              type: 'response',
              requestId,
              ok: true,
              data: { reloaded: true, tabId },
            }),
          );
          return;
        }
        if (command === 'tabWorker.ensure') {
          const wk = String(payload['workerKey'] ?? 'studio--flow');
          const targetTab =
            wk === 'studio--vids'
              ? tabs.find((t) => t.url.includes('docs.google.com/videos'))
              : tabs.find((t) => t.url.includes('flow.google.com'));
          if (!targetTab) {
            ws.send(
              JSON.stringify({
                type: 'response',
                requestId,
                ok: false,
                error: 'TAB_CLOSED',
                code: 'TAB_CLOSED',
              }),
            );
            return;
          }
          ws.send(
            JSON.stringify({
              type: 'response',
              requestId,
              ok: true,
              data: {
                tabId: targetTab.tabId,
                url: targetTab.url,
                title: targetTab.title,
                workerKey: wk,
                workerVersion: '1.2.10',
                reused: true,
                created: false,
                loginRequired: false,
              },
            }),
          );
          return;
        }
        if (command === 'tabWorker.call') {
          const wk = String(payload['workerKey'] ?? '');
          const method = String(payload['method'] ?? '');
          if (method === 'scanVidsVideoCards') {
            ws.send(
              JSON.stringify({
                type: 'response',
                requestId,
                ok: true,
                data: {
                  ok: true,
                  result: {
                    url: tabs.find((t) => t.pageMode === 'vids')?.url ?? '',
                    cards: handle.scannedVidsCards,
                    errorCount: 0,
                  },
                },
              }),
            );
            return;
          }
          if (method === 'snapshotVidsBaseline') {
            ws.send(
              JSON.stringify({
                type: 'response',
                requestId,
                ok: true,
                data: { ok: true, result: { genIds: [], videoSrcs: [], failedCount: 0 } },
              }),
            );
            return;
          }
          if (wk === 'studio--vids') {
            ws.send(
              JSON.stringify({
                type: 'response',
                requestId,
                ok: true,
                data: {
                  ok: true,
                  result: {
                    email: params.email,
                    url: tabs.find((t) => t.pageMode === 'vids')?.url ?? '',
                  },
                },
              }),
            );
            return;
          }
          const planTier = params.planTier ?? 'pro';
          const activeModelId = params.activeModelId ?? 'omni_1_2_flash';
          const isUltra = planTier === 'ultra';
          ws.send(
            JSON.stringify({
              type: 'response',
              requestId,
              ok: true,
              data: {
                ok: true,
                result: {
                  email: params.email,
                  creditsBalance: params.creditsBalance,
                  url: tabs.find((t) => t.pageMode === 'flow')?.url ?? '',
                  planTier,
                  activeModelId,
                  activeModelLabel: activeModelId,
                  activeModelCost: isUltra && activeModelId === 'veo_3_1_lite_low_priority' ? 0 : 12,
                  hasDurationControl: activeModelId !== 'veo_3_1_lite_low_priority',
                  activeDurationSec: 8,
                  activeResolution: '720p',
                  probedModels: isUltra
                    ? [
                        {
                          id: 'veo_3_1_lite_low_priority',
                          label: 'Veo 3.1 - Lite [Lower Priority]',
                          available: true,
                          creditCost: 0,
                          supportedDurations: [8],
                          hasDurationControl: false,
                          isUnlimited: true,
                        },
                        {
                          id: 'omni_1_2_flash',
                          label: 'Omni 1.2 Flash',
                          available: true,
                          creditCost: 12,
                          supportedDurations: [3, 4, 5, 6, 7, 8, 9, 10],
                          hasDurationControl: true,
                        },
                      ]
                    : [
                        {
                          id: 'omni_1_2_flash',
                          label: 'Omni 1.2 Flash',
                          available: true,
                          creditCost: 12,
                          supportedDurations: [3, 4, 5, 6, 7, 8, 9, 10],
                          hasDurationControl: true,
                        },
                      ],
                },
              },
            }),
          );
          return;
        }
        if (command === 'download.start') {
          const dlPath = `${params.downloadSamplePath}.${Date.now()}.mp4`;
          await copyFile(params.downloadSamplePath, dlPath);
          const corrId = String(payload['correlationId'] ?? '');
          setTimeout(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'download_event',
                  downloadId: 9901,
                  correlationId: corrId,
                  state: 'complete',
                  filename: dlPath,
                }),
              );
            }
          }, 15);
          ws.send(
            JSON.stringify({
              type: 'response',
              requestId,
              ok: true,
              data: { downloadId: 9901, filename: dlPath },
            }),
          );
          return;
        }
        ws.send(JSON.stringify({ type: 'response', requestId, ok: true, data: {} }));
      }
    });
  });

  return handle;
}

describe('Vids Failover, Cooldown Isolation, Registry Truth & Auto-Claim Integration', () => {
  let rootDir: string;
  let sampleClip: string;
  let persistence: PersistenceClient;
  let eventHub: StudioEventHub;
  let componentManager: ComponentManager;
  let audioServer: AudioStreamServer;
  let projectService: ProjectService;
  let subtitleStudioService: SubtitleStudioService;
  let wsGateway: WsGateway;
  let orchestrator: PipelineOrchestrator;
  let httpApi: StudioHttpApiServer;
  let baseUrl: string;
  let bridgePort: number;
  let authToken: string;

  const extensions: DualExtHandle[] = [];
  const notices: NoticeEventPayload[] = [];
  const flowCalls: OrchestratorDriverInput[] = [];
  const vidsCalls: OrchestratorDriverInput[] = [];

  let flowBehavior: (input: OrchestratorDriverInput) => Promise<OrchestratorDriverResult>;
  let vidsBehavior: (input: OrchestratorDriverInput) => Promise<OrchestratorDriverResult>;

  const apiFetch = async <T = unknown>(
    route: string,
    init: RequestInit = {},
  ): Promise<{ status: number; data: T }> => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${authToken}`);
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const response = await fetch(`${baseUrl}${route}`, { ...init, headers });
    const text = await response.text();
    let data: unknown = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // Keep raw text.
    }
    return { status: response.status, data: data as T };
  };

  const makeClipCopy = async (prefix: string): Promise<string> => {
    const dir = path.join(rootDir, 'mock-downloads');
    await mkdir(dir, { recursive: true });
    const out = path.join(dir, `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2)}.mp4`);
    await copyFile(sampleClip, out);
    return out;
  };

  beforeAll(async () => {
    rootDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-vids-failover-'));
    const fixturesDir = path.join(rootDir, 'fixtures');
    await mkdir(fixturesDir, { recursive: true });
    sampleClip = path.join(fixturesDir, 'sample-5s.mp4');
    await generateSyntheticMp4(sampleClip, 5, 'navy', 440);

    const dataDir = path.join(rootDir, 'user-data');
    persistence = await PersistenceClient.open({ directory: dataDir, inProcess: true });
    eventHub = new StudioEventHub({ heartbeatIntervalMs: 15_000 });
    eventHub.onEvent((name, payload) => {
      if (name === SSE_EVENTS.notice) {
        notices.push(payload as NoticeEventPayload);
      }
    });

    componentManager = new ComponentManager({
      modelsDir: path.join(dataDir, 'models'),
      runtimeDir: path.join(dataDir, 'runtime'),
      legacyModelsDirs: [],
      searchSystemPath: true,
    });
    audioServer = new AudioStreamServer();
    await audioServer.ensureStarted();

    projectService = new ProjectService({
      persistence,
      eventHub,
      assetCacheRootDir: path.join(dataDir, 'asset-cache'),
      version: '1.0.0-test',
      getFfmpegPath: async () => (await componentManager.resolvePaths()).ffmpegPath,
    });
    await projectService.initialize();

    subtitleStudioService = new SubtitleStudioService({
      persistence,
      componentManager,
      audioServer,
      previewCacheDir: path.join(dataDir, 'audio-preview'),
      utilityProcessFork: null,
      getDefaultLanguageId: () => projectService.getSettings().defaultLanguageId,
    });

    flowBehavior = async (input) => ({
      ok: true,
      email: input.knownEmail ?? null,
      creditsBefore: 100,
      creditsAfter: 88,
      mediaId: `flow_${input.segmentId}_${Date.now()}`,
      downloadUrl: `https://flow.google.com/video/${input.segmentId}_${Date.now()}.mp4`,
      downloadedFilePath: await makeClipCopy(`flow_${input.segmentId}`),
    });

    vidsBehavior = async (input) => ({
      ok: true,
      email: input.knownEmail ?? null,
      creditsBefore: null,
      creditsAfter: null,
      mediaId: `vids_${input.segmentId}_${Date.now()}`,
      downloadUrl: `https://docs.google.com/videos/${input.segmentId}_${Date.now()}.mp4`,
      downloadedFilePath: await makeClipCopy(`vids_${input.segmentId}`),
    });

    const mockFlowDriver: OrchestratorAutomationDriver = {
      platform: 'flow',
      probeAccount: async () => ({ email: null, creditsBalance: null }),
      generate: async (input) => {
        flowCalls.push(input);
        return flowBehavior(input);
      },
    };
    const mockVidsDriver: OrchestratorAutomationDriver = {
      platform: 'vids',
      probeAccount: async () => ({ email: null, creditsBalance: null }),
      generate: async (input) => {
        vidsCalls.push(input);
        return vidsBehavior(input);
      },
    };

    const sharedHttpServer = http.createServer();
    wsGateway = new WsGateway({ server: sharedHttpServer });
    orchestrator = new PipelineOrchestrator({
      projectService,
      subtitleStudioService,
      wsGateway,
      componentManager,
      persistence,
      eventHub,
      defaultOutputRootDir: path.join(dataDir, 'outputs'),
      tempDir: path.join(dataDir, 'temp'),
      watchdogIntervalMs: 80,
      driverFactory: (p) => (p === 'vids' ? mockVidsDriver : mockFlowDriver),
    });

    projectService.setSnapshotProviders({
      getBrowsers: () => orchestrator.getBrowsers(),
      getPipelineStatus: () => orchestrator.getPipelineStatus(),
      getCalibrationSuggestions: () => orchestrator.getCalibrationSuggestions(),
      listSubtitleRows: () => subtitleStudioService.listRows(),
      getComponentsStatus: () => componentManager.getStatus(),
    });

    httpApi = new StudioHttpApiServer({
      server: sharedHttpServer,
      port: 0,
      projectService,
      orchestrator,
      subtitleStudioService,
      componentManager,
      eventHub,
    });
    const bound = await httpApi.start();
    baseUrl = bound.baseUrl;
    bridgePort = bound.port;
    authToken = bound.authToken;
  });

  afterAll(async () => {
    for (const ext of extensions) {
      await ext.close().catch(() => undefined);
    }
    await orchestrator?.shutdown().catch(() => undefined);
    await subtitleStudioService?.dispose().catch(() => undefined);
    await wsGateway?.close().catch(() => undefined);
    await httpApi?.close().catch(() => undefined);
    await audioServer?.close().catch(() => undefined);
    await persistence?.close().catch(() => undefined);
    if (rootDir) {
      await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('distinguishes daily limit (>=60m / 4x) vs transient 429 (1x), isolates Vids/Flow cooldowns, and cools both on auth_expired / unusual_activity', async () => {
    // 1. Domain classification verification: 4x (>=60m) for Vids daily limit vs 1x for transient 429
    const base15m = 15 * 60_000;
    const dailyMsg = parseVidsQuotaMessage('You have reached your daily limit');
    expect(dailyMsg.isDailyLimit).toBe(true);
    expect(classifyVidsHttpError(429, 'Daily limit reached')?.reason).toContain('vids_daily_limit');
    const dailyClass = classifyAutomationFailure('vids_daily_limit: Daily limit reached', undefined, base15m);
    expect(dailyClass.recommendedCooldownMs).toBeGreaterThanOrEqual(4 * base15m);
    const transientClass = classifyAutomationFailure('Too many requests', 429, base15m);
    expect(transientClass.recommendedCooldownMs).toBe(base15m);

    await apiFetch('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ allowVidsOverflowToFlow: false, cooldownMinutesOnLimit: 15 }),
    });

    const extA = await connectDualTabWorkerExt({
      port: bridgePort,
      clientId: 'ext-iso-a',
      email: 'iso.a@example.com',
      flowTabId: 101,
      vidsTabId: 201,
      creditsBalance: 100,
      downloadSamplePath: sampleClip,
    });
    const extB = await connectDualTabWorkerExt({
      port: bridgePort,
      clientId: 'ext-iso-b',
      email: 'iso.b@example.com',
      flowTabId: 102,
      vidsTabId: 202,
      creditsBalance: 100,
      downloadSamplePath: sampleClip,
    });
    extensions.push(extA, extB);

    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'ext-iso-a', serviceId: 'flow', enabled: true }),
    });
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'ext-iso-a', serviceId: 'vids', enabled: true }),
    });
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'ext-iso-b', serviceId: 'flow', enabled: true }),
    });
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'ext-iso-b', serviceId: 'vids', enabled: true }),
    });

    // Put extB in Vids transient 429 (rate_limited) first, then extA in Vids daily limit, so we observe both durations AND verify extA still runs Flow!
    notices.length = 0;
    vidsBehavior = async (input) => {
      if (input.clientId === 'ext-iso-a') {
        return {
          ok: false,
          email: 'iso.a@example.com',
          creditsBefore: null,
          creditsAfter: null,
          mediaId: null,
          downloadUrl: null,
          downloadedFilePath: null,
          failoverCode: 'vids_quota_exceeded',
          errorCode: 'DAILY_LIMIT',
          error: 'Daily limit reached on Google Vids',
        };
      }
      return {
        ok: true,
        email: 'iso.b@example.com',
        creditsBefore: null,
        creditsAfter: null,
        mediaId: `vids_ok_${Date.now()}`,
        downloadUrl: 'https://docs.google.com/videos/ok_iso.mp4',
        downloadedFilePath: await makeClipCopy('vids_iso_b'),
      };
    };

    const vidsProj = (
      await apiFetch<VideoProject>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Vids 日限与隔离测试',
          languageId: 'en',
          rawScript: 'Isolated Vids daily limit test line',
          platform: 'vids',
          autoGenerateSubtitles: false,
        }),
      })
    ).data;

    // Make extA run first by pausing extB on Vids temporarily via ledger, or just test extA directly:
    // Temporarily put iso.b in 500ms vids cooldown? Even simpler: toggle extB vids off, let extA fail, stop pipeline, check truth!
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'ext-iso-b', serviceId: 'vids', enabled: false }),
    });

    await apiFetch('/api/pipeline/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [vidsProj.id] }),
    });

    await waitForCondition(() => {
      const b = orchestrator.getBrowsers().find((w) => w.clientId === 'ext-iso-a');
      return Boolean(b?.services.vids.errorCode === 'QUOTA_FULL');
    }, 10_000);

    await apiFetch('/api/pipeline/stop', { method: 'POST' });

    const nowAfterDaily = Date.now();
    const browserAAfterDaily = orchestrator.getBrowsers().find((w) => w.clientId === 'ext-iso-a')!;
    expect(browserAAfterDaily.services.vids.status).toBe('error');
    expect(browserAAfterDaily.services.vids.errorCode).toBe('QUOTA_FULL');
    expect(browserAAfterDaily.services.vids.cooldownUntil).toBeGreaterThan(nowAfterDaily + 55 * 60_000);
    expect(browserAAfterDaily.services.vids.cooldownReason).toBe('vids_quota_exceeded');
    // Truthful UI & notice check: warn notice emitted, Flow stays ready, visualState stays idle!
    expect(notices.some((n) => n.level === 'warn' && n.message.includes('触发日配额上限'))).toBe(true);
    expect(browserAAfterDaily.services.flow.status).toBe('ready');
    expect(browserAAfterDaily.services.flow.cooldownUntil).toBeNull();
    expect(browserAAfterDaily.visualState).toBe('idle');

    // Passive reconcileAll / GET /api/browser-services/state MUST NOT wipe active runtime QUOTA_FULL back to ready before expiry
    const snapRes = await apiFetch<BrowserServicesSnapshotResponse>('/api/browser-services/state');
    const reconciledA = snapRes.data.browsers.find((w) => w.clientId === 'ext-iso-a')!;
    expect(reconciledA.services.vids.status).toBe('error');
    expect(reconciledA.services.vids.errorCode).toBe('QUOTA_FULL');
    expect(reconciledA.services.vids.cooldownUntil).toBeGreaterThan(nowAfterDaily);

    // Browser A (with Vids in cooldown) MUST still claim & complete a Flow task!
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'ext-iso-b', serviceId: 'flow', enabled: false }),
    });
    flowCalls.length = 0;
    const flowProj = (
      await apiFetch<VideoProject>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Flow 隔离运行测试',
          languageId: 'en',
          rawScript: 'Flow still runs while Vids is cooled',
          platform: 'flow',
          autoGenerateSubtitles: false,
        }),
      })
    ).data;
    await apiFetch('/api/pipeline/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [flowProj.id] }),
    });
    await waitForCondition(() => projectService.getProject(flowProj.id)?.status === 'done', 10_000);
    expect(flowCalls.some((c) => c.clientId === 'ext-iso-a')).toBe(true);

    // reloadBrowserTab without explicit serviceId reloads 'vids' when Vids is errored/cooled & Flow is ready!
    extA.reloadedTabIds.length = 0;
    const reloadRes = await apiFetch<ReloadBrowserTabResponse>(
      '/api/browsers/ext-iso-a/reload-tab',
      {
        method: 'POST',
        body: JSON.stringify({ clearCooldown: false, claimProjects: false }),
      },
    );
    expect(reloadRes.status).toBe(200);
    expect(reloadRes.data.reloadedTabId).toBe(extA.vidsTabId);
    expect(extA.reloadedTabIds).toContain(extA.vidsTabId);
    expect(extA.reloadedTabIds).not.toContain(extA.flowTabId);

    // clearBrowserCooldown resets Vids cleanly
    const clearRes = await apiFetch<BrowserWorkerState>(
      '/api/browsers/ext-iso-a/clear-cooldown',
      { method: 'POST' },
    );
    expect(clearRes.status).toBe(200);
    expect(clearRes.data.services.vids.status).toBe('ready');
    expect(clearRes.data.services.vids.errorCode).toBeNull();
    expect(clearRes.data.services.vids.cooldownUntil).toBeNull();

    // Verify transient 429 rate_limited yields 1x cooldown (~15m) vs 4x (>=60m)
    vidsBehavior = async () => ({
      ok: false,
      email: 'iso.a@example.com',
      creditsBefore: null,
      creditsAfter: null,
      mediaId: null,
      downloadUrl: null,
      downloadedFilePath: null,
      failoverCode: 'rate_limited',
      errorCode: 'RATE_LIMITED',
      httpStatus: 429,
      error: 'Too many requests',
    });
    await apiFetch('/api/pipeline/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [vidsProj.id] }),
    });
    await waitForCondition(() => {
      const b = orchestrator.getBrowsers().find((w) => w.clientId === 'ext-iso-a');
      return Boolean(b?.services.vids.errorCode === 'QUOTA_FULL');
    }, 10_000);
    await apiFetch('/api/pipeline/stop', { method: 'POST' });

    const nowAfter429 = Date.now();
    const vidsCd429 = orchestrator.ledger.getCooldownForPlatform('iso.a@example.com', 'vids', nowAfter429);
    expect(vidsCd429).not.toBeNull();
    expect(vidsCd429!.until - nowAfter429).toBeGreaterThan(13 * 60_000);
    expect(vidsCd429!.until - nowAfter429).toBeLessThan(20 * 60_000);

    await apiFetch('/api/browsers/ext-iso-a/clear-cooldown', { method: 'POST' });

    // Conversely: Flow cooldown does NOT block Vids!
    orchestrator.ledger.setCooldown('iso.a@example.com', 15 * 60_000, 'rate_limited', Date.now(), 'flow');
    orchestrator.serviceRegistry.reportRuntimeServiceError({
      clientId: 'ext-iso-a',
      serviceId: 'flow',
      errorCode: 'QUOTA_FULL',
      message: 'Flow 限流冷却',
      cooldownUntil: Date.now() + 15 * 60_000,
      cooldownReason: 'rate_limited',
    });
    vidsCalls.length = 0;
    vidsBehavior = async (input) => ({
      ok: true,
      email: 'iso.a@example.com',
      creditsBefore: null,
      creditsAfter: null,
      mediaId: `vids_flowcd_${Date.now()}`,
      downloadUrl: 'https://docs.google.com/videos/flowcd_ok.mp4',
      downloadedFilePath: await makeClipCopy('vids_flowcd'),
    });
    await apiFetch('/api/pipeline/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [vidsProj.id] }),
    });
    await waitForCondition(() => projectService.getProject(vidsProj.id)?.status === 'done', 10_000);
    expect(vidsCalls.some((c) => c.clientId === 'ext-iso-a')).toBe(true);

    // auth_expired & unusual_activity cool BOTH platforms!
    await apiFetch('/api/browsers/ext-iso-a/clear-cooldown', { method: 'POST' });
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'ext-iso-a', serviceId: 'flow', enabled: true }),
    });
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'ext-iso-a', serviceId: 'vids', enabled: true }),
    });

    const authProj = (
      await apiFetch<VideoProject>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Auth & Unusual 双向冷却测试',
          languageId: 'en',
          rawScript: 'Auth expired test line',
          platform: 'vids',
          autoGenerateSubtitles: false,
        }),
      })
    ).data;

    vidsBehavior = async () => ({
      ok: false,
      email: 'iso.a@example.com',
      creditsBefore: null,
      creditsAfter: null,
      mediaId: null,
      downloadUrl: null,
      downloadedFilePath: null,
      failoverCode: 'auth_expired',
      errorCode: 'LOGIN_REQUIRED',
      httpStatus: 401,
      error: 'Session expired',
    });
    await apiFetch('/api/pipeline/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [authProj.id] }),
    });
    await waitForCondition(() => {
      const now = Date.now();
      return (
        orchestrator.ledger.isInCooldown('iso.a@example.com', now, 'flow') &&
        orchestrator.ledger.isInCooldown('iso.a@example.com', now, 'vids')
      );
    }, 10_000);
    await apiFetch('/api/pipeline/stop', { method: 'POST' });

    // unusual_activity on extB also cools BOTH platforms
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'ext-iso-b', serviceId: 'flow', enabled: true }),
    });
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'ext-iso-b', serviceId: 'vids', enabled: true }),
    });
    vidsBehavior = async () => ({
      ok: false,
      email: 'iso.b@example.com',
      creditsBefore: null,
      creditsAfter: null,
      mediaId: null,
      downloadUrl: null,
      downloadedFilePath: null,
      failoverCode: 'unusual_activity',
      errorCode: 'VERIFICATION_REQUIRED',
      error: 'Unusual activity detected',
    });
    await apiFetch('/api/pipeline/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [authProj.id] }),
    });
    await waitForCondition(() => {
      const now = Date.now();
      return (
        orchestrator.ledger.isInCooldown('iso.b@example.com', now, 'flow') &&
        orchestrator.ledger.isInCooldown('iso.b@example.com', now, 'vids')
      );
    }, 10_000);
    await apiFetch('/api/pipeline/stop', { method: 'POST' });

    for (const p of [vidsProj, flowProj, authProj]) {
      await apiFetch(`/api/projects/${p.id}`, { method: 'DELETE' });
    }
    await extA.close();
    await extB.close();
  }, 30_000);

  it('handles multi-browser Vids failover, overflow via planFlowTaskExecution when all Vids cooled, and truthful waiting/stop without stuck running', async () => {
    await apiFetch('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        allowVidsOverflowToFlow: false,
        flowPrimaryModelId: 'omni_1_2_flash',
        flowFallbackModelId: 'veo_3_1_lite',
        ultraLockUnlimitedFlowModel: false,
      }),
    });

    const extV1 = await connectDualTabWorkerExt({
      port: bridgePort,
      clientId: 'ext-vids-1',
      email: 'v1@example.com',
      flowTabId: 301,
      vidsTabId: 401,
      creditsBalance: 0,
      hasFlowTab: false,
      hasVidsTab: true,
      downloadSamplePath: sampleClip,
    });
    const extV2 = await connectDualTabWorkerExt({
      port: bridgePort,
      clientId: 'ext-vids-2',
      email: 'v2@example.com',
      flowTabId: 302,
      vidsTabId: 402,
      creditsBalance: 0,
      hasFlowTab: false,
      hasVidsTab: true,
      downloadSamplePath: sampleClip,
    });
    const extFlowEmpty = await connectDualTabWorkerExt({
      port: bridgePort,
      clientId: 'ext-flow-empty-ovf',
      email: 'empty.ovf@example.com',
      flowTabId: 303,
      vidsTabId: 403,
      creditsBalance: 0,
      planTier: 'pro',
      activeModelId: 'omni_1_2_flash',
      hasFlowTab: true,
      hasVidsTab: false,
      downloadSamplePath: sampleClip,
    });
    const extFlowUltra = await connectDualTabWorkerExt({
      port: bridgePort,
      clientId: 'ext-flow-ultra-ovf',
      email: 'ultra.ovf@example.com',
      flowTabId: 304,
      vidsTabId: 404,
      creditsBalance: 0,
      planTier: 'ultra',
      activeModelId: 'veo_3_1_lite_low_priority',
      hasFlowTab: true,
      hasVidsTab: false,
      downloadSamplePath: sampleClip,
    });
    extensions.push(extV1, extV2, extFlowEmpty, extFlowUltra);

    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'ext-vids-1', serviceId: 'vids', enabled: true }),
    });
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'ext-vids-2', serviceId: 'vids', enabled: true }),
    });
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'ext-flow-empty-ovf', serviceId: 'flow', enabled: true }),
    });
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'ext-flow-ultra-ovf', serviceId: 'flow', enabled: true }),
    });

    // Part 1: Browser 1 hits vids_quota_exceeded -> segment returns to pending with failoverNote -> Browser 2 claims & finishes!
    vidsCalls.length = 0;
    let sawFailoverNote = false;
    vidsBehavior = async (input) => {
      if (input.clientId === 'ext-vids-1') {
        return {
          ok: false,
          email: 'v1@example.com',
          creditsBefore: null,
          creditsAfter: null,
          mediaId: null,
          downloadUrl: null,
          downloadedFilePath: null,
          failoverCode: 'vids_quota_exceeded',
          errorCode: 'DAILY_LIMIT',
          error: 'Daily limit reached',
        };
      }
      const liveSeg = projectService.getProject(input.projectId)?.segments.find((s) => s.id === input.segmentId);
      if (liveSeg?.failoverNote?.includes('vids_quota_exceeded')) {
        sawFailoverNote = true;
      }
      return {
        ok: true,
        email: 'v2@example.com',
        creditsBefore: null,
        creditsAfter: null,
        mediaId: `vids_takeover_${Date.now()}`,
        downloadUrl: 'https://docs.google.com/videos/takeover_ok.mp4',
        downloadedFilePath: await makeClipCopy('vids_takeover'),
      };
    };

    const failoverProj = (
      await apiFetch<VideoProject>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Vids 多窗接力测试',
          languageId: 'en',
          rawScript: 'Failover from vids1 to vids2',
          platform: 'vids',
          autoGenerateSubtitles: false,
        }),
      })
    ).data;
    await apiFetch('/api/pipeline/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [failoverProj.id] }),
    });
    await waitForCondition(() => projectService.getProject(failoverProj.id)?.status === 'done', 10_000);
    expect(sawFailoverNote).toBe(true);
    expect(projectService.getProject(failoverProj.id)!.segments[0]!.assignedClientId).toBe('ext-vids-2');

    // Part 2: Both Vids browsers hit quota -> allowVidsOverflowToFlow=false keeps it waiting cleanly without Flow overflow, and stopping clears running/queuedSegmentIds!
    orchestrator.ledger.setCooldown('v2@example.com', 60 * 60_000, 'vids_quota_exceeded', Date.now(), 'vids');
    orchestrator.serviceRegistry.reportRuntimeServiceError({
      clientId: 'ext-vids-2',
      serviceId: 'vids',
      errorCode: 'QUOTA_FULL',
      message: 'Vids 今日配额已满',
      cooldownUntil: Date.now() + 60 * 60_000,
      cooldownReason: 'vids_quota_exceeded',
    });

    flowCalls.length = 0;
    const waitProj = (
      await apiFetch<VideoProject>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Vids 全冷却等待与溢出测试',
          languageId: 'en',
          rawScript: 'Wait in cooldown then overflow via planFlowTaskExecution',
          platform: 'vids',
          autoGenerateSubtitles: false,
        }),
      })
    ).data;

    await apiFetch('/api/pipeline/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [waitProj.id] }),
    });
    await sleep(300);
    expect(flowCalls).toHaveLength(0);
    expect(projectService.getProject(waitProj.id)!.segments[0]!.status).toBe('pending');
    const runningStatus = (await apiFetch<StudioSnapshot>('/api/snapshot')).data.pipeline;
    expect(runningStatus.running).toBe(true);
    expect(runningStatus.queuedSegmentIds).toEqual([waitProj.segments[0]!.id]);

    // Stopping clears project running status & queuedSegmentIds truthfully (fail-closed)
    await apiFetch('/api/pipeline/stop', { method: 'POST' });
    const stoppedProj = projectService.getProject(waitProj.id)!;
    expect(stoppedProj.status).not.toBe('running');
    const stoppedStatus = (await apiFetch<StudioSnapshot>('/api/snapshot')).data.pipeline;
    expect(stoppedStatus.running).toBe(false);
    expect(stoppedStatus.queuedSegmentIds).toEqual([]);

    // When NO Vids workers are enabled/online & allowVidsOverflowToFlow=false, pipeline auto-pauses cleanly (no stuck running / false 排队中)
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'ext-vids-1', serviceId: 'vids', enabled: false }),
    });
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'ext-vids-2', serviceId: 'vids', enabled: false }),
    });
    await apiFetch('/api/pipeline/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [waitProj.id] }),
    });
    await waitForCondition(() => !orchestrator.getPipelineStatus().running, 5_000);
    expect(projectService.getProject(waitProj.id)!.status).not.toBe('running');
    expect((await apiFetch<StudioSnapshot>('/api/snapshot')).data.pipeline.queuedSegmentIds).toEqual([]);

    // Part 3: Enable allowVidsOverflowToFlow=true -> planFlowTaskExecution rejects depleted Pro & routes to Ultra (or funded Pro) cleanly!
    // Check planFlowTaskExecution invariant directly against empty Pro vs Ultra when cluster primary is veo_3_1_lite_low_priority
    const ultraWorker = orchestrator.getBrowsers().find((w) => w.clientId === 'ext-flow-ultra-ovf')!;
    const emptyProWorker = orchestrator.getBrowsers().find((w) => w.clientId === 'ext-flow-empty-ovf')!;
    const overflowTask = {
      segment: waitProj.segments[0]!,
      platform: 'vids' as const,
      modelSpec: findModelSpec('vids_default'),
      resolution: '720p' as const,
      outputsPerPrompt: 1,
      estimatedCredits: 0,
    };
    const emptyProPlan = planFlowTaskExecution({
      worker: emptyProWorker,
      task: overflowTask,
      flowPolicy: {
        flowPrimaryModelId: 'omni_1_2_flash',
        flowFallbackModelId: 'veo_3_1_lite',
        ultraLockUnlimitedFlowModel: false,
      },
      isVidsOverflow: true,
      overflowModelId: 'omni_1_2_flash',
    });
    expect(emptyProPlan.compatible).toBe(true);
    expect(emptyProPlan.effectiveCost).toBeGreaterThan(0); // Never 0-cost fallback on depleted Pro!

    const ultraPlan = planFlowTaskExecution({
      worker: ultraWorker,
      task: overflowTask,
      flowPolicy: {
        flowPrimaryModelId: 'veo_3_1_lite_low_priority',
        flowFallbackModelId: 'omni_1_2_flash',
        ultraLockUnlimitedFlowModel: true,
      },
      isVidsOverflow: true,
      overflowModelId: 'veo_3_1_lite_low_priority',
    });
    expect(ultraPlan.compatible).toBe(true);
    expect(ultraPlan.effectiveCost).toBe(0);
    expect(ultraPlan.modelId).toBe('veo_3_1_lite_low_priority');

    await apiFetch('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        allowVidsOverflowToFlow: true,
        flowPrimaryModelId: 'veo_3_1_lite_low_priority',
        flowFallbackModelId: 'omni_1_2_flash',
        ultraLockUnlimitedFlowModel: true,
      }),
    });
    flowBehavior = async (input) => ({
      ok: true,
      email: 'ultra.ovf@example.com',
      creditsBefore: 0,
      creditsAfter: 0,
      mediaId: `flow_ovf_${Date.now()}`,
      downloadUrl: 'https://flow.google.com/video/ovf_ok.mp4',
      downloadedFilePath: await makeClipCopy('flow_ovf'),
    });
    await apiFetch('/api/pipeline/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [waitProj.id] }),
    });
    await waitForCondition(() => projectService.getProject(waitProj.id)?.status === 'done', 10_000);
    const overflowedSeg = projectService.getProject(waitProj.id)!.segments[0]!;
    expect(overflowedSeg.assignedClientId).toBe('ext-flow-ultra-ovf');
    expect(overflowedSeg.assignedPlatform).toBe('flow');
    expect(flowCalls.every((c) => c.clientId === 'ext-flow-ultra-ovf')).toBe(true);

    // Restore safe default
    await apiFetch('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        allowVidsOverflowToFlow: false,
        flowPrimaryModelId: 'omni_1_2_flash',
        flowFallbackModelId: 'veo_3_1_lite',
        ultraLockUnlimitedFlowModel: false,
      }),
    });
    for (const p of [failoverProj, waitProj]) {
      await apiFetch(`/api/projects/${p.id}`, { method: 'DELETE' });
    }
    for (const ext of [extV1, extV2, extFlowEmpty, extFlowUltra]) {
      await ext.close();
    }
  }, 30_000);

  it('auto-claims post-submit Vids timeout when rendered in background and marks needs_check cleanly when still unrendered', async () => {
    await apiFetch('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ allowVidsOverflowToFlow: false }),
    });

    const extClaim = await connectDualTabWorkerExt({
      port: bridgePort,
      clientId: 'ext-vids-claim',
      email: 'claim.vids@example.com',
      flowTabId: 501,
      vidsTabId: 601,
      creditsBalance: 0,
      hasFlowTab: false,
      hasVidsTab: true,
      downloadSamplePath: sampleClip,
    });
    extensions.push(extClaim);
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'ext-vids-claim', serviceId: 'vids', enabled: true }),
    });

    // Case A: Background render finished -> auto-claim recovers segment to ready & project to done!
    vidsCalls.length = 0;
    const finishedCards = [
      {
        generationId: 'vids-bg-done-1',
        mediaId: 'vids-bg-done-1',
        videoSrc: 'https://docs.google.com/videos/generated/bg-done-1.mp4',
        prompt: 'Background rendered Vids segment',
        inProgress: false,
        failed: false,
      },
    ];
    // The first timeout scan sees the submitted job still rendering.
    extClaim.scannedVidsCards = [{ ...finishedCards[0]!, videoSrc: null, inProgress: true }];
    vidsBehavior = async (input) => ({
      ok: false,
      email: 'claim.vids@example.com',
      creditsBefore: null,
      creditsAfter: null,
      mediaId: null,
      downloadUrl: null,
      downloadedFilePath: null,
      alreadySubmitted: true,
      assignedClientId: input.clientId,
      assignedTabId: input.tabId,
      submittedAt: Date.now(),
      errorCode: 'WORKER_TIMEOUT',
      error: 'Google Vids generation timed out after 360000ms',
    });

    const claimProj = (
      await apiFetch<VideoProject>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Vids 超时后台自动认领测试',
          languageId: 'en',
          rawScript: 'Background rendered Vids segment',
          platform: 'vids',
          autoGenerateSubtitles: false,
        }),
      })
    ).data;

    await apiFetch('/api/pipeline/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [claimProj.id] }),
    });
    await waitForCondition(() => projectService.getProject(claimProj.id)?.segments[0]?.failoverNote?.includes('等待成片复检') === true);
    expect(orchestrator.getPipelineStatus().running).toBe(true);
    expect(orchestrator.getPipelineStatus().queuedSegmentIds).toEqual([]);
    extClaim.scannedVidsCards = finishedCards;
    await waitForCondition(() => projectService.getProject(claimProj.id)?.status === 'done', 15_000);
    expect(vidsCalls).toHaveLength(1);
    expect(projectService.getProject(claimProj.id)!.segments[0]!.status).toBe('ready');
    expect(projectService.getProject(claimProj.id)!.segments[0]!.mediaId).toBe('vids-bg-done-1');

    // Case B: Still unrendered -> clean needs_check without duplicate re-submit or stuck running!
    vidsCalls.length = 0;
    extClaim.scannedVidsCards = [];
    const unrenderedProj = (
      await apiFetch<VideoProject>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Vids 超时未渲染人工核查测试',
          languageId: 'en',
          rawScript: 'Still unrendered Vids timeout segment',
          platform: 'vids',
          autoGenerateSubtitles: false,
        }),
      })
    ).data;

    await apiFetch('/api/pipeline/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [unrenderedProj.id] }),
    });
    await waitForCondition(
      () =>
        projectService.getProject(unrenderedProj.id)?.segments[0]?.status === 'needs_check' &&
        !orchestrator.getPipelineStatus().running,
      10_000,
    );
    expect(vidsCalls).toHaveLength(1);
    const finalUnrendered = projectService.getProject(unrenderedProj.id)!;
    expect(finalUnrendered.status).toBe('failed');
    expect(finalUnrendered.segments[0]!.status).toBe('needs_check');
    expect(finalUnrendered.segments[0]!.failoverNote).toContain('防重复');

    for (const p of [claimProj, unrenderedProj]) {
      await apiFetch(`/api/projects/${p.id}`, { method: 'DELETE' });
    }
    await extClaim.close();
  }, 25_000);
});
