import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { StudioEventHub } from '../../src/application/event-hub.js';
import { PipelineOrchestrator } from '../../src/application/pipeline-orchestrator.js';
import { ProjectService } from '../../src/application/project-service.js';
import { SubtitleStudioService } from '../../src/application/subtitle-studio-service.js';
import { reconcileProjectStatus } from '../../src/domain/pipeline-state-machine.js';
import { FlowAutomationDriver } from '../../src/infrastructure/automation/flow-driver.js';
import { BrowserServiceRegistry } from '../../src/infrastructure/bridge/browser-service-registry.js';
import { TabWorkerCluster } from '../../src/infrastructure/bridge/tab-worker-cluster.js';
import { WsGateway } from '../../src/infrastructure/bridge/ws-gateway.js';
import { AudioStreamServer } from '../../src/infrastructure/media/audio-stream-server.js';
import { ComponentManager } from '../../src/infrastructure/media/component-manager.js';
import { PersistenceClient } from '../../src/infrastructure/persistence/persistence-client.js';
import { resolveFfmpegPath } from '../../src/infrastructure/subtitle/ffmpeg-audio.js';
import { getSegmentStatusMeta } from '../../src/renderer/lib/format.js';
import { StudioHttpApiServer } from '../../src/server/http-api.js';
import type {
  NoticeEventPayload,
  PipelineRuntimeStatus,
  StudioSnapshot,
} from '../../src/shared/api-contract.js';
import { BRIDGE_WS_PATH, SSE_EVENTS } from '../../src/shared/ipc-channels.js';
import type { FlowModelId, FlowPlanTier } from '../../src/shared/platform-models.js';
import type { BrowserWorkerState, VideoProject } from '../../src/shared/types.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 25,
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
      `color=c=${color}:s=320x240:r=30:d=${durationSec}`,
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

interface ProbedModelEntry {
  id: FlowModelId;
  label: string;
  available: boolean;
  creditCost: number | null;
  supportedDurations?: number[];
  hasDurationControl?: boolean;
  isUnlimited?: boolean;
}

interface RecordedSubmitCall {
  clientId: string;
  prompt: string;
  expectedModelId: string | null;
  strictModelLock: boolean;
  requireZeroCredits: boolean;
  activeModelId: FlowModelId;
}

interface MockTabWorkerClusterHandle {
  ws: WebSocket;
  clientId: string;
  getCreditsBalance(): number;
  setCreditsBalance(next: number): void;
  submitCalls: RecordedSubmitCall[];
  workerCallMethods: string[];
  close(): Promise<void>;
}

async function connectMockFlowTabWorker(params: {
  port: number;
  clientId: string;
  email: string;
  tabId: number;
  planTier: FlowPlanTier;
  initialModelId: FlowModelId;
  initialCredits: number;
  probedModels: ProbedModelEntry[];
  downloadsDir: string;
  nextSampleClip: () => string;
  beforePollReady?: (ctx: { clientId: string; prompt: string }) => Promise<void> | void;
}): Promise<MockTabWorkerClusterHandle> {
  const ws = new WebSocket(`ws://127.0.0.1:${params.port}${BRIDGE_WS_PATH}`);
  let hbTimer: ReturnType<typeof setInterval> | null = null;

  let creditsBalance = params.initialCredits;
  let activeModelId: FlowModelId = params.initialModelId;
  let seq = 0;
  let nextDownloadId = 1000;
  const submittedTokens: string[] = [];
  const submitCalls: RecordedSubmitCall[] = [];
  const workerCallMethods: string[] = [];

  let activeGen: {
    prompt: string;
    mediaId: string;
    tileId: string;
    asbToken: string;
    videoSrc: string;
  } | null = null;

  const findEntry = (modelId: string | null | undefined): ProbedModelEntry | undefined =>
    params.probedModels.find((m) => m.id === modelId && m.available);

  const buildProbePayload = () => {
    const entry = findEntry(activeModelId) ?? params.probedModels[0]!;
    const durations = entry.supportedDurations ?? [8];
    const hasDurationControl = entry.hasDurationControl ?? durations.length > 1;
    const activeCost = entry.creditCost ?? 0;
    return {
      email: params.email,
      creditsBalance,
      url: `https://flow.google.com/project/${params.clientId}`,
      planTier: params.planTier,
      activeModelId: entry.id,
      activeModelLabel: entry.label,
      activeModelCost: activeCost,
      hasDurationControl,
      activeDurationSec: durations.includes(8) ? 8 : (durations[0] ?? 8),
      activeResolution: '720p',
      activeDurations: durations,
      probedModels: params.probedModels.map((m) => ({
        ...m,
        isSelected: m.id === entry.id,
      })),
    };
  };

  const tabSummary = {
    tabId: params.tabId,
    url: `https://flow.google.com/project/${params.clientId}`,
    title: 'Google Flow',
    active: true,
    discarded: false,
  };

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`hello timeout ${params.clientId}`)), 5_000);
    ws.once('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    ws.once('open', () => {
      ws.send(
        JSON.stringify({
          type: 'hello',
          protocolVersion: 1,
          clientId: params.clientId,
          extensionVersion: '1.2.8',
          extensionBuildHash: '21b998f68c6a',
          capabilities: ['tab-workers-v1', 'cdp-relay-v1', 'extension-reload-v1'],
          pageMode: 'flow',
          pageUrl: tabSummary.url,
          tabId: params.tabId,
          email: params.email,
          attachedTabIds: [],
          tempTabIds: [],
          tabs: [tabSummary],
        }),
      );
    });

    ws.on('message', (raw) => {
      void (async () => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg['type'] === 'welcome') {
          clearTimeout(timeout);
          hbTimer = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'heartbeat',
                  clientId: params.clientId,
                  timestamp: Date.now(),
                  pageMode: 'flow',
                  tabId: params.tabId,
                  email: params.email,
                  tabs: [tabSummary],
                }),
              );
            }
          }, 1_000);
          hbTimer.unref?.();
          resolve();
          return;
        }

        if (msg['type'] !== 'command') return;
        const requestId = String(msg['requestId'] ?? '');
        const command = String(msg['command'] ?? '');
        const payload = (msg['payload'] ?? {}) as Record<string, unknown>;
        let data: Record<string, unknown> = {};

        if (command === 'tabs.listAll' || command === 'tabs.list') {
          data = { tabs: [tabSummary] };
        } else if (command === 'tabWorker.ensure' || command === 'tab.ensure') {
          data = { ...tabSummary, created: false, loginRequired: false };
        } else if (command === 'cdp.attach') {
          data = { attached: true, tabId: Number(payload['tabId'] ?? params.tabId) };
        } else if (command === 'cdp.detach') {
          data = { detached: true, tabId: Number(payload['tabId'] ?? params.tabId) };
        } else if (command === 'cdp.send') {
          data = payload['method'] === 'Runtime.evaluate'
            ? { result: { result: { value: true } } }
            : { result: { ok: true } };
        } else if (command === 'download.start') {
          const downloadId = nextDownloadId++;
          const correlationId =
            typeof payload['correlationId'] === 'string' ? payload['correlationId'] : undefined;
          const mediaId = typeof payload['mediaId'] === 'string' ? payload['mediaId'] : undefined;
          const srcClip = params.nextSampleClip();
          const destPath = path.join(
            params.downloadsDir,
            `${params.clientId}_${downloadId}.mp4`,
          );
          await copyFile(srcClip, destPath);
          const fileStat = await stat(destPath);
          data = { downloadId, filename: destPath };
          ws.send(JSON.stringify({ type: 'response', requestId, ok: true, data }));
          setTimeout(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'download_event',
                  downloadId,
                  correlationId,
                  mediaId,
                  filename: destPath,
                  state: 'complete',
                  bytesReceived: fileStat.size,
                  totalBytes: fileStat.size,
                }),
              );
            }
          }, 15);
          return;
        } else if (command === 'tabWorker.call' || command === 'worker.call') {
          const method = String(payload['method'] ?? '');
          const callParams = (payload['params'] ?? {}) as Record<string, unknown>;
          workerCallMethods.push(method);

          if (method === 'dismissPopups') {
            data = { ok: true, result: { ok: true } };
          } else if (method === 'ensureProjectWorkspace') {
            data = { ok: true, result: { entered: true, url: tabSummary.url } };
          } else if (method === 'checkGateAndCredits') {
            data = { ok: true, result: buildProbePayload() };
          } else if (method === 'probeAndApplyModel') {
            const primary =
              typeof callParams['primaryModelId'] === 'string'
                ? callParams['primaryModelId']
                : null;
            const fallback =
              typeof callParams['fallbackModelId'] === 'string'
                ? callParams['fallbackModelId']
                : null;
            const locked = Boolean(callParams['locked']);
            const reqZero = Boolean(callParams['requireZeroCredits']);

            const primaryMatch = findEntry(primary);
            if (primaryMatch && (!reqZero || (primaryMatch.creditCost ?? 0) === 0)) {
              activeModelId = primaryMatch.id;
            } else if (!locked && !reqZero) {
              const fallbackMatch = findEntry(fallback);
              if (fallbackMatch) {
                activeModelId = fallbackMatch.id;
              }
            }
            data = { ok: true, result: buildProbePayload() };
          } else if (method === 'configureGenerationSettings') {
            const entry = findEntry(activeModelId) ?? params.probedModels[0]!;
            const durations = entry.supportedDurations ?? [8];
            const reqDur = Number(callParams['durationSec'] ?? 8);
            const appliedDur = durations.includes(reqDur) ? reqDur : (durations[0] ?? 8);
            data = {
              ok: true,
              result: {
                ok: true,
                appliedDurationSec: appliedDur,
                summaryText: `${appliedDur}s`,
              },
            };
          } else if (method === 'prepareFrameSlot') {
            data = { ok: true, result: { mounted: false, reused: false } };
          } else if (method === 'fillPromptAndSubmit') {
            const prompt = String(callParams['prompt'] ?? '');
            const expectedModelId =
              typeof callParams['expectedModelId'] === 'string'
                ? callParams['expectedModelId']
                : null;
            const strictModelLock = Boolean(callParams['strictModelLock']);
            const requireZeroCredits = Boolean(callParams['requireZeroCredits']);
            submitCalls.push({
              clientId: params.clientId,
              prompt,
              expectedModelId,
              strictModelLock,
              requireZeroCredits,
              activeModelId,
            });
            const entry = findEntry(activeModelId) ?? params.probedModels[0]!;
            const cost = entry.creditCost ?? 0;
            if (requireZeroCredits && (cost > 0 || !entry.isUnlimited)) {
              data = {
                ok: true,
                result: {
                  ok: false,
                  guardBlocked: true,
                  guardCode: 'FLOW_ZERO_CREDIT_GUARD_BLOCKED',
                  error: '0-credit guard blocked non-unlimited model',
                },
              };
            } else if (cost > 0 && creditsBalance < cost) {
              data = {
                ok: true,
                result: {
                  ok: false,
                  insufficientCredits: true,
                  error: 'Insufficient credits',
                },
              };
            } else {
              activeGen = {
                prompt,
                mediaId: `mid_${params.clientId}_${++seq}`,
                tileId: `tile_${params.clientId}_${seq}`,
                asbToken: `asb_${params.clientId}_${seq}`,
                videoSrc: `https://lh3.googleusercontent.com/asb/clip_${params.clientId}_${seq}=m22`,
              };
              data = {
                ok: true,
                result: {
                  ok: true,
                  deferClickReady: true,
                  submitRect: { cx: 480, cy: 520, width: 44, height: 44 },
                  url: tabSummary.url,
                  baselineTokens: [...submittedTokens],
                  baselineVideoTileCount: submittedTokens.length,
                  baselineContainerCount: submittedTokens.length,
                  baselineErrorTileCount: 0,
                },
              };
            }
          } else if (method === 'verifySubmitOutcome') {
            const entry = findEntry(activeModelId) ?? params.probedModels[0]!;
            const cost = entry.isUnlimited ? 0 : (entry.creditCost ?? 0);
            creditsBalance = Math.max(0, creditsBalance - cost);
            data = {
              ok: true,
              result: {
                ok: true,
                submitConfirmed: true,
                url: tabSummary.url,
                activeModelId: entry.id,
                activeModelCost: cost,
              },
            };
          } else if (method === 'pollGenerationStatus') {
            if (activeGen && params.beforePollReady) {
              await params.beforePollReady({
                clientId: params.clientId,
                prompt: activeGen.prompt,
              });
            }
            const gen = activeGen;
            if (!gen) {
              data = { ok: true, result: { state: 'waiting' } };
            } else {
              submittedTokens.push(gen.mediaId, gen.tileId, gen.asbToken, gen.videoSrc);
              const entry = findEntry(activeModelId) ?? params.probedModels[0]!;
              const dur = (entry.supportedDurations ?? [8])[0] ?? 8;
              data = {
                ok: true,
                result: {
                  state: 'ready',
                  tile: {
                    index: 0,
                    tileId: gen.tileId,
                    asbToken: gen.asbToken,
                    mediaId: gen.mediaId,
                    imgSrc: null,
                    videoSrc: gen.videoSrc,
                    durationSec: dur,
                    progressPercent: 100,
                  },
                },
              };
              activeGen = null;
            }
          } else if (method === 'scanVideoTiles') {
            data = { ok: true, result: { tiles: [] } };
          } else {
            data = { ok: true, result: { ok: true } };
          }
        }

        ws.send(JSON.stringify({ type: 'response', requestId, ok: true, data }));
      })();
    });
  });

  return {
    ws,
    clientId: params.clientId,
    getCreditsBalance: () => creditsBalance,
    setCreditsBalance: (next: number) => {
      creditsBalance = next;
    },
    submitCalls,
    workerCallMethods,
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
}

describe('M6 Multi-Account Regression Matrix (AGENTS.md §5)', () => {
  let rootDir: string;
  let downloadsDir: string;
  let sampleClips: string[] = [];
  let sampleIdx = 0;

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

  const recordedNotices: NoticeEventPayload[] = [];
  const recordedPipelineEvents: PipelineRuntimeStatus[] = [];

  const nextSampleClip = (): string => {
    const clip = sampleClips[sampleIdx % sampleClips.length]!;
    sampleIdx += 1;
    return clip;
  };

  const apiFetch = async <T = unknown>(route: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${authToken}`);
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const res = await fetch(`${baseUrl}${route}`, { ...init, headers });
    const text = await res.text();
    return { status: res.status, data: (text ? JSON.parse(text) : null) as T };
  };

  beforeAll(async () => {
    rootDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-m6-matrix-'));
    downloadsDir = path.join(rootDir, 'downloads');
    const dataDir = path.join(rootDir, 'data');
    await mkdir(downloadsDir, { recursive: true });

    // Generate 5 distinct 8s synthetic MP4s so every downloaded clip has a unique SHA-256
    sampleClips = [0, 1, 2, 3, 4].map((i) => path.join(rootDir, `sample_${i}.mp4`));
    const colors = ['blue', 'green', 'red', 'purple', 'orange'];
    await Promise.all(
      sampleClips.map((p, i) => generateSyntheticMp4(p, 8, colors[i]!, 420 + i * 35)),
    );

    persistence = await PersistenceClient.open({ directory: dataDir, inProcess: true });
    eventHub = new StudioEventHub({ heartbeatIntervalMs: 15_000 });
    eventHub.onEvent((name, payload) => {
      if (name === SSE_EVENTS.notice) {
        recordedNotices.push(payload as NoticeEventPayload);
      } else if (name === SSE_EVENTS.pipelineStatus) {
        recordedPipelineEvents.push(payload as PipelineRuntimeStatus);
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
      assetCacheRootDir: path.join(dataDir, 'assets'),
      getFfmpegPath: async () => (await componentManager.resolvePaths()).ffmpegPath,
    });
    await projectService.initialize();
    await projectService.patchSettings({
      flowPrimaryModelId: 'omni_1_2_flash',
      flowFallbackModelId: 'veo_3_1_lite',
      ultraLockUnlimitedFlowModel: false,
      speechQa: { enabled: false, maxQaRetries: 0, minMmsConfidence: 0.45 },
    });

    subtitleStudioService = new SubtitleStudioService({
      persistence,
      componentManager,
      audioServer,
      previewCacheDir: path.join(dataDir, 'preview'),
      utilityProcessFork: null,
      getDefaultLanguageId: () => projectService.getSettings().defaultLanguageId,
    });

    const sharedHttpServer = http.createServer();
    wsGateway = new WsGateway({ server: sharedHttpServer });

    // Instantiate real PipelineOrchestrator with NO driverFactory override -> uses real
    // BrowserServiceRegistry + TabWorkerCluster + FlowAutomationDriver over WsGateway.
    orchestrator = new PipelineOrchestrator({
      projectService,
      subtitleStudioService,
      persistence,
      eventHub,
      wsGateway,
      componentManager,
      defaultOutputRootDir: path.join(dataDir, 'outputs'),
      tempDir: path.join(dataDir, 'temp'),
      watchdogIntervalMs: 100,
      canaryProveDelayMs: 40,
    });

    projectService.setSnapshotProviders({
      getBrowsers: () => orchestrator.getBrowsers(),
      getPipelineStatus: () => orchestrator.getPipelineStatus(),
      getBatchStatus: () => orchestrator.getBatchStatus(),
      getCalibrationSuggestions: () => orchestrator.getCalibrationSuggestions(),
      listSubtitleRows: () => subtitleStudioService.listRows(),
      getComponentsStatus: () => componentManager.getStatus(),
    });

    expect(orchestrator.serviceRegistry).toBeInstanceOf(BrowserServiceRegistry);
    expect(orchestrator.tabWorkerCluster).toBeInstanceOf(TabWorkerCluster);
    // Sanity-verify default driverFactory creates a real FlowAutomationDriver instance
    const realFlowDriver = new FlowAutomationDriver(wsGateway, {
      tabWorkerCluster: orchestrator.tabWorkerCluster,
    });
    expect(realFlowDriver.platform).toBe('flow');

    httpApi = new StudioHttpApiServer({
      server: sharedHttpServer,
      port: 0,
      projectService,
      orchestrator,
      subtitleStudioService,
      componentManager,
      eventHub,
    });
    const apiInfo = await httpApi.start();
    baseUrl = apiInfo.baseUrl;
    bridgePort = apiInfo.port;
    authToken = apiInfo.authToken;
  }, 60_000);

  afterAll(async () => {
    await orchestrator?.shutdown().catch(() => undefined);
    await subtitleStudioService?.dispose().catch(() => undefined);
    await wsGateway?.close().catch(() => undefined);
    await httpApi?.close().catch(() => undefined);
    await audioServer?.close().catch(() => undefined);
    await persistence?.close().catch(() => undefined);
    await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('executes all 3 AGENTS.md §5 scenarios end-to-end with real FlowAutomationDriver + BrowserServiceRegistry + WsGateway + ProjectService + PipelineOrchestrator', async () => {
    const proProbed: ProbedModelEntry[] = [
      {
        id: 'omni_1_2_flash',
        label: 'Omni 1.2 Flash',
        available: true,
        creditCost: 24,
        supportedDurations: [3, 4, 5, 6, 7, 8, 9, 10],
        hasDurationControl: true,
      },
      {
        id: 'veo_3_1_lite',
        label: 'Veo 3.1 - Lite',
        available: true,
        creditCost: 10,
        supportedDurations: [8],
        hasDurationControl: false,
      },
    ];
    const ultraProbed: ProbedModelEntry[] = [
      {
        id: 'veo_3_1_lite_low_priority',
        label: 'Veo 3.1 - Lite [Lower Priority]',
        available: true,
        creditCost: 0,
        supportedDurations: [8],
        hasDurationControl: false,
        isUnlimited: true,
      },
      ...proProbed,
    ];

    let pollGateResolve: (() => void) | null = null;
    let pollGateTriggered = false;

    const extUltra = await connectMockFlowTabWorker({
      port: bridgePort,
      clientId: 'cli-ultra-m6',
      email: 'ultra-m6@example.com',
      tabId: 701,
      planTier: 'ultra',
      initialModelId: 'veo_3_1_lite_low_priority',
      initialCredits: 6,
      probedModels: ultraProbed,
      downloadsDir,
      nextSampleClip,
      beforePollReady: async () => {
        if (pollGateResolve) {
          pollGateTriggered = true;
          await new Promise<void>((resolve) => {
            const prev = pollGateResolve!;
            pollGateResolve = () => {
              prev();
              resolve();
            };
          });
        }
      },
    });

    const extPro = await connectMockFlowTabWorker({
      port: bridgePort,
      clientId: 'cli-pro-m6',
      email: 'pro-m6@example.com',
      tabId: 702,
      planTier: 'pro',
      initialModelId: 'omni_1_2_flash',
      initialCredits: 50,
      probedModels: proProbed,
      downloadsDir,
      nextSampleClip,
    });

    const extDepleted = await connectMockFlowTabWorker({
      port: bridgePort,
      clientId: 'cli-depleted-m6',
      email: 'depleted-m6@example.com',
      tabId: 703,
      planTier: 'free',
      initialModelId: 'omni_1_2_flash',
      initialCredits: 0,
      probedModels: proProbed,
      downloadsDir,
      nextSampleClip,
    });

    try {
      // Enable Flow on all 3 heterogeneous browsers through BrowserServiceRegistry HTTP API
      for (const cid of ['cli-ultra-m6', 'cli-pro-m6', 'cli-depleted-m6']) {
        const res = await apiFetch<BrowserWorkerState>('/api/browser-services/toggle', {
          method: 'POST',
          body: JSON.stringify({ clientId: cid, serviceId: 'flow', enabled: true }),
        });
        expect(res.status).toBe(200);
        expect(res.data.services.flow.enabled).toBe(true);
      }

      // Lock Ultra to veo_3_1_lite_low_priority
      const lockRes = await apiFetch<BrowserWorkerState>('/api/browsers/cli-ultra-m6/model-lock', {
        method: 'PATCH',
        body: JSON.stringify({ modelId: 'veo_3_1_lite_low_priority', applyNow: false }),
      });
      expect(lockRes.status).toBe(200);
      expect(lockRes.data.flowModelLock).toBe('veo_3_1_lite_low_priority');

      // =========================================================================
      // Scenario 1 (Heterogeneous Pool):
      // Ultra unlimited (veo_3_1_lite_low_priority, 6 credits)
      // + Pro paid (omni_1_2_flash, 50 credits)
      // + Depleted 0-credit account (0 credits) running concurrently
      // =========================================================================
      const unlimitedProjRes = await apiFetch<VideoProject>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: 'M6-S1-Unlimited',
          languageId: 'en',
          rawScript: 'Unlimited first scene /// Unlimited second scene',
          platform: 'flow',
          modelId: 'veo_3_1_lite_low_priority',
          autoGenerateSubtitles: false,
        }),
      });
      expect(unlimitedProjRes.status).toBe(201);
      expect(unlimitedProjRes.data.segments).toHaveLength(2);

      const paidProjRes = await apiFetch<VideoProject>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: 'M6-S1-Paid',
          languageId: 'en',
          rawScript: 'Paid omni eight second scene',
          platform: 'flow',
          modelId: 'omni_1_2_flash',
          autoGenerateSubtitles: false,
        }),
      });
      expect(paidProjRes.status).toBe(201);
      const paidSeg = paidProjRes.data.segments[0]!;
      // Set explicit 8s duration so Pro pays 24 credits (50 -> 26) and 0-credit account cannot afford it
      await apiFetch(`/api/projects/${paidProjRes.data.id}/segments/${paidSeg.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ targetDurationSec: 8 }),
      });

      recordedNotices.length = 0;
      const startS1 = await apiFetch<PipelineRuntimeStatus>('/api/pipeline/start', {
        method: 'POST',
        body: JSON.stringify({ projectIds: [unlimitedProjRes.data.id, paidProjRes.data.id] }),
      });
      expect(startS1.status).toBe(200);

      await waitForCondition(() => {
        const pUnl = projectService.getProject(unlimitedProjRes.data.id);
        const pPaid = projectService.getProject(paidProjRes.data.id);
        return (
          pUnl?.status === 'done' &&
          pPaid?.status === 'done' &&
          !orchestrator.getPipelineStatus().running
        );
      }, 25_000);

      // Verify Ultra ran BOTH unlimited segments with 0 credit deduction (still 6 credits!)
      expect(extUltra.submitCalls).toHaveLength(2);
      expect(extUltra.submitCalls.every((c) => c.requireZeroCredits && c.activeModelId === 'veo_3_1_lite_low_priority')).toBe(true);
      expect(extUltra.getCreditsBalance()).toBe(6);
      expect(orchestrator.ledger.getBalance('ultra-m6@example.com')).toBe(6);
      // Real FlowAutomationDriver RPC sequence executed end-to-end
      expect(extUltra.workerCallMethods).toEqual(
        expect.arrayContaining([
          'probeAndApplyModel',
          'configureGenerationSettings',
          'prepareFrameSlot',
          'fillPromptAndSubmit',
          'verifySubmitOutcome',
          'pollGenerationStatus',
        ]),
      );

      // Verify Pro ran ONLY the paid Omni segment (zero Pro credit leakage onto unlimited project!)
      expect(extPro.submitCalls).toHaveLength(1);
      expect(extPro.submitCalls[0]?.prompt).toContain('Paid omni eight second scene');
      expect(extPro.submitCalls[0]?.activeModelId).toBe('omni_1_2_flash');
      expect(extPro.getCreditsBalance()).toBe(26); // 50 - 24 = 26
      expect(orchestrator.ledger.getBalance('pro-m6@example.com')).toBe(26);

      // Verify depleted 0-credit account NEVER submitted and NEVER looped or emitted errors
      expect(extDepleted.submitCalls).toHaveLength(0);
      expect(extDepleted.getCreditsBalance()).toBe(0);
      const depletedWorker = orchestrator
        .getBrowsers()
        .find((b) => b.clientId === 'cli-depleted-m6');
      expect(depletedWorker?.visualState).toBe('depleted_silent');
      expect(recordedNotices.filter((n) => n.level === 'error')).toHaveLength(0);

      // =========================================================================
      // Scenario 2 (Single-Segment `rerunSegment` Queue Precision):
      // Running 1 segment in a multi-segment project alongside sibling `pending` segments
      // =========================================================================
      const queueProjRes = await apiFetch<VideoProject>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: 'M6-S2-QueuePrecision',
          languageId: 'en',
          rawScript: 'Sibling alpha /// Target beta /// Sibling gamma',
          platform: 'flow',
          modelId: 'veo_3_1_lite_low_priority',
          autoGenerateSubtitles: false,
        }),
      });
      expect(queueProjRes.status).toBe(201);
      expect(queueProjRes.data.segments).toHaveLength(3);
      const [s2Seg1, s2Seg2, s2Seg3] = queueProjRes.data.segments;
      expect(s2Seg1!.status).toBe('pending');
      expect(s2Seg2!.status).toBe('pending');
      expect(s2Seg3!.status).toBe('pending');

      // Hold pollGenerationStatus on Ultra while s2Seg2 is in-flight so we can inspect snapshot & UI meta
      pollGateTriggered = false;
      pollGateResolve = () => {};

      recordedPipelineEvents.length = 0;
      const rerunRes = await apiFetch<{ project: VideoProject; pipeline: PipelineRuntimeStatus }>(
        `/api/projects/${queueProjRes.data.id}/segments/${s2Seg2!.id}/rerun`,
        {
          method: 'POST',
          body: JSON.stringify({ startImmediately: true }),
        },
      );
      expect(rerunRes.status).toBe(200);
      // Immediately on response: queuedSegmentIds can ONLY contain s2Seg2 (NEVER sibling pending s2Seg1 or s2Seg3!)
      const rerunQueued = rerunRes.data.pipeline.queuedSegmentIds ?? [];
      expect(rerunQueued).not.toContain(s2Seg1!.id);
      expect(rerunQueued).not.toContain(s2Seg3!.id);
      if (rerunQueued.length > 0) {
        expect(rerunQueued).toEqual([s2Seg2!.id]);
      }

      // Wait until Ultra reaches pollGenerationStatus (meaning s2Seg2 is actively in-flight)
      await waitForCondition(() => pollGateTriggered, 10_000);

      const midSnapRes = await apiFetch<StudioSnapshot>('/api/snapshot');
      expect(midSnapRes.status).toBe(200);
      expect(midSnapRes.data.pipeline.running).toBe(true);
      const midQueued = midSnapRes.data.pipeline.queuedSegmentIds ?? [];
      expect(midQueued).toEqual([]);
      expect(midQueued).not.toContain(s2Seg1!.id);
      expect(midQueued).not.toContain(s2Seg3!.id);
      // Verify renderer badge helper truthfully shows 待运行 (not 排队中) for sibling pending segments
      expect(
        getSegmentStatusMeta(s2Seg1!.status, {
          isQueued: midQueued.includes(s2Seg1!.id),
        }).label,
      ).toBe('待运行');
      expect(
        getSegmentStatusMeta(s2Seg3!.status, {
          isQueued: midQueued.includes(s2Seg3!.id),
        }).label,
      ).toBe('待运行');

      // Release Ultra poll so s2Seg2 completes cleanly
      (pollGateResolve as (() => void) | null)?.();
      pollGateResolve = null;

      await waitForCondition(() => !orchestrator.getPipelineStatus().running, 15_000);

      // Across EVERY SSE pipelineStatus event emitted during the entire run, sibling pending segments NEVER appeared in queuedSegmentIds
      for (const ev of recordedPipelineEvents) {
        const evQueued = ev.queuedSegmentIds ?? [];
        expect(evQueued).not.toContain(s2Seg1!.id);
        expect(evQueued).not.toContain(s2Seg3!.id);
        for (const qid of evQueued) {
          expect(qid).toBe(s2Seg2!.id);
        }
      }

      const afterS2Proj = projectService.getProject(queueProjRes.data.id)!;
      expect(afterS2Proj.status).toBe('ready');
      expect(afterS2Proj.segments[0]?.status).toBe('pending');
      expect(afterS2Proj.segments[1]?.status).toBe('ready');
      expect(afterS2Proj.segments[2]?.status).toBe('pending');
      expect(extUltra.getCreditsBalance()).toBe(6);

      // =========================================================================
      // Scenario 3 (Unschedulable Model Auto-Pause):
      // Disable Ultra while project requires veo_3_1_lite_low_priority;
      // verify pipeline auto-pauses cleanly with 0 Pro credit spend & project reconciled out of running
      // =========================================================================
      const disableUltraRes = await apiFetch<BrowserWorkerState>('/api/browser-services/toggle', {
        method: 'POST',
        body: JSON.stringify({ clientId: 'cli-ultra-m6', serviceId: 'flow', enabled: false }),
      });
      expect(disableUltraRes.status).toBe(200);
      expect(disableUltraRes.data.services.flow.enabled).toBe(false);

      const proSubmitsBeforeS3 = extPro.submitCalls.length;
      const proCreditsBeforeS3 = extPro.getCreditsBalance();
      expect(proCreditsBeforeS3).toBe(26);
      recordedNotices.length = 0;

      // Start pipeline on queueProjRes (still has pending segments s2Seg1 & s2Seg3 on veo_3_1_lite_low_priority)
      const startS3Res = await apiFetch<PipelineRuntimeStatus>('/api/pipeline/start', {
        method: 'POST',
        body: JSON.stringify({ projectIds: [queueProjRes.data.id] }),
      });
      expect(startS3Res.status).toBe(200);

      await waitForCondition(() => !orchestrator.getPipelineStatus().running, 10_000);

      const s3Pipeline = orchestrator.getPipelineStatus();
      expect(s3Pipeline.running).toBe(false);
      expect(s3Pipeline.queuedSegmentIds).toEqual([]);

      const s3Proj = projectService.getProject(queueProjRes.data.id)!;
      expect(s3Proj.status).not.toBe('running');
      expect(s3Proj.status).toBe(
        reconcileProjectStatus(s3Proj, {
          isProjectActivelyScheduled: false,
          hasInFlightInProject: false,
          isPostProcessing: false,
        }),
      );
      expect(s3Proj.status).toBe('ready');
      expect(s3Proj.segments[0]?.status).toBe('pending');
      expect(s3Proj.segments[2]?.status).toBe('pending');

      // Zero Pro credit spend & zero Pro/Depleted submissions
      expect(extPro.submitCalls).toHaveLength(proSubmitsBeforeS3);
      expect(extPro.getCreditsBalance()).toBe(proCreditsBeforeS3);
      expect(orchestrator.ledger.getBalance('pro-m6@example.com')).toBe(proCreditsBeforeS3);
      expect(extDepleted.submitCalls).toHaveLength(0);
      expect(recordedNotices.some((n) => n.level === 'warn' && n.message.includes('流水线已自动暂停'))).toBe(true);
    } finally {
      await extUltra.close().catch(() => undefined);
      await extPro.close().catch(() => undefined);
      await extDepleted.close().catch(() => undefined);
    }
  }, 45_000);
});
