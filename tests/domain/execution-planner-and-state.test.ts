import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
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
import { AccountCreditLedger } from '../../src/domain/credit-ledger.js';
import {
  computeExactFlowExecutionCost,
  isFlowModelAvailableOnWorker,
  planFlowTaskExecution,
} from '../../src/domain/execution-planner.js';
import {
  computeQueuedSegmentIds,
  reconcileProjectStatus,
} from '../../src/domain/pipeline-state-machine.js';
import {
  canWorkerClaimTask,
  resolveWorkerEffectiveCredits,
  selectBestSegmentForWorker,
  type FlowClusterPolicyContext,
  type SchedulableTask,
} from '../../src/domain/scheduler-rules.js';
import { WsGateway } from '../../src/infrastructure/bridge/ws-gateway.js';
import { AudioStreamServer } from '../../src/infrastructure/media/audio-stream-server.js';
import { ComponentManager } from '../../src/infrastructure/media/component-manager.js';
import { PersistenceClient } from '../../src/infrastructure/persistence/persistence-client.js';
import { resolveFfmpegPath } from '../../src/infrastructure/subtitle/ffmpeg-audio.js';
import { getSegmentStatusMeta } from '../../src/renderer/lib/format.js';
import { StudioHttpApiServer } from '../../src/server/http-api.js';
import type { NoticeEventPayload } from '../../src/shared/api-contract.js';
import { BRIDGE_WS_PATH, SSE_EVENTS } from '../../src/shared/ipc-channels.js';
import {
  DEFAULT_PLATFORM_MODEL_SPECS,
  findModelSpec,
  type FlowModelId,
} from '../../src/shared/platform-models.js';
import {
  createDefaultBrowserServices,
  type BrowserWorkerState,
  type VideoProject,
  type VideoSegment,
} from '../../src/shared/types.js';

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

function makeProWorker(params: {
  clientId: string;
  email: string;
  creditsBalance: number;
  activeDurationSec?: number;
  activeModelCost?: number;
  flowModelLock?: FlowModelId | null;
}): BrowserWorkerState {
  const now = Date.now();
  return {
    clientId: params.clientId,
    displayName: params.clientId,
    browserProfileName: params.clientId,
    alias: '',
    email: params.email,
    pageMode: 'flow',
    pageUrl: `https://flow.google.com/project/${params.clientId}`,
    tabId: 100,
    online: true,
    supportsTabWorkers: true,
    supportsAutoReload: true,
    extensionId: 'ext',
    extensionVersion: '1.2.7',
    extensionBuildHash: 'hash',
    extensionOutdated: false,
    connectedAt: now,
    lastHeartbeatAt: now,
    visualState: 'idle',
    creditsBalance: params.creditsBalance,
    creditsReserved: 0,
    activeSegmentId: null,
    activeProjectName: null,
    activeSegmentLabel: null,
    activeProgress: 0,
    cooldownUntil: null,
    cooldownReason: null,
    recentFailures: 0,
    uploadedAssetHashes: [],
    flowModelLock: params.flowModelLock ?? null,
    services: {
      ...createDefaultBrowserServices(),
      flow: {
        ...createDefaultBrowserServices().flow,
        enabled: true,
        status: 'ready',
        tabId: 100,
        url: `https://flow.google.com/project/${params.clientId}`,
        email: params.email,
        creditsBalance: params.creditsBalance,
        planTier: 'free',
        activeModelId: 'omni_1_2_flash',
        activeModelLabel: 'Omni 1.2 Flash',
        activeModelCost: params.activeModelCost ?? 24,
        hasDurationControl: true,
        activeDurationSec: params.activeDurationSec ?? 8,
        activeResolution: '720p',
        probedModels: [
          {
            id: 'omni_1_2_flash',
            label: 'Omni 1.2 Flash',
            available: true,
            creditCost: params.activeModelCost ?? 24,
            supportedDurations: [3, 4, 5, 6, 7, 8, 9, 10],
            hasDurationControl: true,
            isSelected: true,
          },
          {
            id: 'veo_3_1_lite',
            label: 'Veo 3.1 - Lite',
            available: true,
            creditCost: 10,
            supportedDurations: [8],
            hasDurationControl: false,
            isSelected: false,
          },
        ],
        updatedAt: now,
      },
    },
  };
}

function makeUltraWorker(params: {
  clientId: string;
  email: string;
  creditsBalance: number;
  flowModelLock?: FlowModelId | null;
}): BrowserWorkerState {
  const now = Date.now();
  return {
    clientId: params.clientId,
    displayName: 'YN借用ultra',
    browserProfileName: 'YN借用ultra',
    alias: '',
    email: params.email,
    pageMode: 'flow',
    pageUrl: `https://flow.google.com/project/${params.clientId}`,
    tabId: 200,
    online: true,
    supportsTabWorkers: true,
    supportsAutoReload: true,
    extensionId: 'ext',
    extensionVersion: '1.2.7',
    extensionBuildHash: 'hash',
    extensionOutdated: false,
    connectedAt: now,
    lastHeartbeatAt: now,
    visualState: 'idle',
    creditsBalance: params.creditsBalance,
    creditsReserved: 0,
    activeSegmentId: null,
    activeProjectName: null,
    activeSegmentLabel: null,
    activeProgress: 0,
    cooldownUntil: null,
    cooldownReason: null,
    recentFailures: 0,
    uploadedAssetHashes: [],
    flowModelLock: params.flowModelLock ?? 'veo_3_1_lite_low_priority',
    services: {
      ...createDefaultBrowserServices(),
      flow: {
        ...createDefaultBrowserServices().flow,
        enabled: true,
        status: 'ready',
        tabId: 200,
        url: `https://flow.google.com/project/${params.clientId}`,
        email: params.email,
        creditsBalance: params.creditsBalance,
        planTier: 'ultra',
        activeModelId: 'veo_3_1_lite_low_priority',
        activeModelLabel: 'Veo 3.1 - Lite [Lower Priority]',
        activeModelCost: 0,
        hasDurationControl: true,
        activeDurationSec: 8,
        activeResolution: '720p',
        probedModels: [
          {
            id: 'omni_1_2_flash',
            label: 'Omni 1.2 Flash',
            available: true,
            creditCost: 24,
            supportedDurations: [3, 4, 5, 6, 7, 8, 9, 10],
            hasDurationControl: true,
            isSelected: false,
          },
          {
            id: 'veo_3_1_lite',
            label: 'Veo 3.1 - Lite',
            available: true,
            creditCost: 5,
            supportedDurations: [8],
            hasDurationControl: false,
            isSelected: false,
          },
          {
            id: 'veo_3_1_lite_low_priority',
            label: 'Veo 3.1 - Lite [Lower Priority]',
            available: true,
            creditCost: 0,
            supportedDurations: [4, 6, 8],
            hasDurationControl: true,
            isUnlimited: true,
            isSelected: true,
          },
        ],
        updatedAt: now,
      },
    },
  };
}

function makeTask(modelId: FlowModelId, durationSec = 8, segId = 'seg-1'): SchedulableTask {
  const spec = findModelSpec(modelId, DEFAULT_PLATFORM_MODEL_SPECS);
  const est = modelId === 'veo_3_1_lite_low_priority' ? 0 : modelId === 'veo_3_1_lite' ? 10 : 24;
  const seg: VideoSegment = {
    id: segId,
    projectId: 'proj-1',
    segmentIndex: 0,
    segmentText: 'Test line',
    syllableCount: 20,
    estimatedSpeechSec: 5.5,
    targetDurationSec: durationSec,
    estimatedCredits: est,
    actualCreditsDelta: null,
    renderedPrompt: 'Test prompt',
    customPromptOverride: null,
    startAssetId: null,
    endAssetId: null,
    status: 'pending',
    progress: 0,
    assignedClientId: null,
    assignedEmail: null,
    assignedPlatform: null,
    mediaId: null,
    videoPath: null,
    actualDurationMs: null,
    failoverNote: null,
    error: null,
    retryCount: 0,
    updatedAt: Date.now(),
  };
  return {
    segment: seg,
    projectId: 'proj-1',
    projectOrderIndex: 0,
    platform: 'flow',
    modelSpec: spec,
    resolution: '720p',
    outputsPerPrompt: 1,
    estimatedCredits: est,
    startAssetSha256: null,
    endAssetSha256: null,
  };
}

async function connectMockClusterExt(params: {
  port: number;
  clientId: string;
  email: string;
  tabId: number;
  planTier: 'ultra' | 'free' | 'pro';
  activeModelId: FlowModelId;
  activeModelCost: number;
  activeDurationSec: number;
  creditsBalance: number;
  probedModels: Array<{
    id: FlowModelId;
    label: string;
    available: boolean;
    creditCost: number | null;
    supportedDurations?: number[];
    hasDurationControl?: boolean;
    isUnlimited?: boolean;
  }>;
}): Promise<{ close(): Promise<void> }> {
  const ws = new WebSocket(`ws://127.0.0.1:${params.port}${BRIDGE_WS_PATH}`);
  let hbTimer: ReturnType<typeof setInterval> | null = null;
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
          extensionVersion: '1.2.7',
          extensionBuildHash: 'test-hash-127',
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
      if (msg['type'] === 'command') {
        const requestId = String(msg['requestId'] ?? '');
        const command = String(msg['command'] ?? '');
        const payload = (msg['payload'] ?? {}) as Record<string, unknown>;
        let data: Record<string, unknown> = {};

        if (command === 'tabs.listAll' || command === 'tabs.list') {
          data = { tabs: [tabSummary] };
        } else if (command === 'tabWorker.ensure' || command === 'tab.ensure') {
          data = { ...tabSummary, created: false, loginRequired: false };
        } else if (command === 'tabWorker.call' || command === 'worker.call') {
          const callMethod = String(payload['method'] ?? '');
          if (callMethod === 'checkGateAndCredits' || callMethod === 'probeAndApplyModel') {
            data = {
              ok: true,
              result: {
                email: params.email,
                creditsBalance: params.creditsBalance,
                url: tabSummary.url,
                planTier: params.planTier,
                activeModelId: params.activeModelId,
                activeModelLabel: params.activeModelId,
                activeModelCost: params.activeModelCost,
                hasDurationControl: true,
                activeDurationSec: params.activeDurationSec,
                activeResolution: '720p',
                activeDurations: [3, 4, 5, 6, 7, 8, 9, 10],
                probedModels: params.probedModels,
              },
            };
          } else {
            data = { ok: true, result: { ok: true } };
          }
        }
        ws.send(JSON.stringify({ type: 'response', requestId, ok: true, data }));
      }
    });
  });

  return {
    async close() {
      if (hbTimer) clearInterval(hbTimer);
      await new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        ws.once('close', () => resolve());
        ws.close();
      });
    },
  };
}

describe('Execution planner & truthful queue state machine', () => {
  it('reproduces live bug cleanly and blocks non-Ultra browsers from hijacking unlimited projects or leaking 0-cost fallbacks', () => {
    const clusterPolicy: FlowClusterPolicyContext = {
      flowPrimaryModelId: 'omni_1_2_flash',
      flowFallbackModelId: 'veo_3_1_lite',
      ultraLockUnlimitedFlowModel: false,
      modelSpecs: DEFAULT_PLATFORM_MODEL_SPECS,
    };

    const browser5 = makeProWorker({
      clientId: 'b5',
      email: 'yrdchjk611@gmail.com',
      creditsBalance: 0,
      activeDurationSec: 10,
      activeModelCost: 30,
    });
    const browser8 = makeProWorker({
      clientId: 'b8',
      email: 'yfcvhju545@gmail.com',
      creditsBalance: 50,
    });
    const ynUltra = makeUltraWorker({
      clientId: 'yn-ultra',
      email: 'zhengqinfengko@gmail.com',
      creditsBalance: 6,
      flowModelLock: 'veo_3_1_lite_low_priority',
    });

    const unlimitedTask = makeTask('veo_3_1_lite_low_priority', 8, 'seg-3');

    // Non-Ultra browsers MUST NOT report veo_3_1_lite_low_priority as available
    expect(isFlowModelAvailableOnWorker(browser5, 'veo_3_1_lite_low_priority')).toBe(false);
    expect(isFlowModelAvailableOnWorker(browser8, 'veo_3_1_lite_low_priority')).toBe(false);
    expect(isFlowModelAvailableOnWorker(ynUltra, 'veo_3_1_lite_low_priority')).toBe(true);

    // Planner rejects Browser 5 and Browser 8 cleanly; accepts YN_Ultra at 0 cost
    const planB5 = planFlowTaskExecution({ worker: browser5, task: unlimitedTask, flowPolicy: clusterPolicy });
    const planB8 = planFlowTaskExecution({ worker: browser8, task: unlimitedTask, flowPolicy: clusterPolicy });
    const planUltra = planFlowTaskExecution({ worker: ynUltra, task: unlimitedTask, flowPolicy: clusterPolicy });

    expect(planB5.compatible).toBe(false);
    expect(planB5.rejectionReason).toBe('project_model_unavailable');
    expect(planB8.compatible).toBe(false);
    expect(planB8.rejectionReason).toBe('project_model_unavailable');
    expect(planUltra).toEqual({
      compatible: true,
      rejectionReason: null,
      modelId: 'veo_3_1_lite_low_priority',
      fallbackModelId: null,
      lockedModel: true,
      requireZeroCredits: true,
      effectiveCost: 0,
    });

    // Even when live duration mismatches (Browser 5 activeDurationSec=10 vs task 8s) and task.estimatedCredits=0,
    // computeExactFlowExecutionCost MUST NEVER return 0 for paid model omni_1_2_flash!
    expect(
      computeExactFlowExecutionCost({
        worker: browser5,
        modelId: 'omni_1_2_flash',
        resolution: '720p',
        durationSec: 8,
        outputsPerPrompt: 1,
        modelSpecs: DEFAULT_PLATFORM_MODEL_SPECS,
      }),
    ).toBe(24);
    expect(
      resolveWorkerEffectiveCredits(browser5, unlimitedTask, { flowPolicy: clusterPolicy }),
    ).toBe(0);

    // Explicitly locked paid Browser 8 (omni_1_2_flash) MUST NOT hijack a veo_3_1_lite project
    const b8OmniLocked = makeProWorker({
      clientId: 'b8-locked',
      email: 'yfcvhju545@gmail.com',
      creditsBalance: 50,
      flowModelLock: 'omni_1_2_flash',
    });
    const liteTask = makeTask('veo_3_1_lite', 8, 'seg-lite');
    const lockMismatchPlan = planFlowTaskExecution({
      worker: b8OmniLocked,
      task: liteTask,
      flowPolicy: clusterPolicy,
    });
    expect(lockMismatchPlan.compatible).toBe(false);
    expect(lockMismatchPlan.rejectionReason).toBe('worker_locked_to_other_model');

    // Unlocked Browser 8 honors explicit project model veo_3_1_lite (NOT cluster omni_1_2_flash!) at 10 credits
    const litePlan = planFlowTaskExecution({
      worker: browser8,
      task: liteTask,
      flowPolicy: clusterPolicy,
    });
    expect(litePlan).toEqual({
      compatible: true,
      rejectionReason: null,
      modelId: 'veo_3_1_lite',
      fallbackModelId: null,
      lockedModel: true,
      requireZeroCredits: false,
      effectiveCost: 10,
    });

    // Scheduler rejects B5 & B8 cleanly on unlimitedTask while claiming for YN_Ultra
    const ledger = new AccountCreditLedger();
    ledger.updateBalance(browser5.email, 0);
    ledger.updateBalance(browser8.email, 50);
    ledger.updateBalance(ynUltra.email, 6);

    expect(
      canWorkerClaimTask({ worker: browser5, task: unlimitedTask, ledger, flowPolicy: clusterPolicy }).reason,
    ).toBe('project_model_unavailable');
    expect(
      canWorkerClaimTask({ worker: browser8, task: unlimitedTask, ledger, flowPolicy: clusterPolicy }).reason,
    ).toBe('project_model_unavailable');
    const selUltra = selectBestSegmentForWorker({
      worker: ynUltra,
      candidates: [unlimitedTask],
      ledger,
      allWorkers: [browser5, browser8, ynUltra],
      flowPolicy: clusterPolicy,
    });
    expect(selUltra.task?.segment.id).toBe('seg-3');
    expect(selUltra.eligibility?.executionPlan?.modelId).toBe('veo_3_1_lite_low_priority');
  });

  it('computes queuedSegmentIds and getSegmentStatusMeta fail-closed so non-queued pending segments show 待运行', () => {
    expect(getSegmentStatusMeta('pending').label).toBe('待运行');
    expect(getSegmentStatusMeta('pending', { isQueued: false }).label).toBe('待运行');
    expect(getSegmentStatusMeta('pending', { isQueued: true }).label).toBe('排队中');
    expect(getSegmentStatusMeta('pending', { isQueued: true, isRetrying: true }).label).toBe('重试等待');
    expect(getSegmentStatusMeta('pending', { isTransitioning: true }).label).toBe('准备中');
    expect(getSegmentStatusMeta('pending', { isTransitioning: true, isRetrying: true }).label).toBe('重试等待');

    const baseSeg = makeTask('omni_1_2_flash', 8, 'seg-2').segment;
    const project: VideoProject = {
      id: 'proj-1',
      name: 'Test Project',
      orderIndex: 0,
      selected: false,
      sourceType: 'manual',
      languageId: 'my',
      subtitlePresetId: 'preset_my_speech',
      rawScript: 'test',
      maxSyllablesPerSegment: 38,
      syllablesPerSec: 4.5,
      templateId: 'tpl_my_general',
      platform: 'flow',
      modelId: 'veo_3_1_lite_low_priority',
      resolution: '720p',
      aspectRatio: '9:16',
      outputsPerPrompt: 1,
      useEndFrames: false,
      autoGenerateSubtitles: false,
      outputDir: null,
      status: 'running',
      assets: [],
      segments: [
        { ...baseSeg, id: 'seg-1', segmentIndex: 0, status: 'ready', videoPath: 'a.mp4' },
        { ...baseSeg, id: 'seg-2', segmentIndex: 1, status: 'pending' },
        { ...baseSeg, id: 'seg-3', segmentIndex: 2, status: 'pending' },
      ],
      estimatedTotalDurationSec: 24,
      estimatedTotalCredits: 0,
      finalVideoPath: null,
      finalVideoDurationMs: null,
      finalSrtPath: null,
      finalCueCount: 0,
      concatModeUsed: null,
      subtitleScriptLines: [],
      subtitleCues: [],
      subtitleLocked: false,
      error: null,
      createdAt: 1,
      updatedAt: 1,
    };

    // Single-segment rerun of seg-2: ONLY seg-2 is queued, seg-3 stays NOT queued!
    expect(
      computeQueuedSegmentIds({
        projects: [project],
        running: true,
        stopping: false,
        activeProjectIds: ['proj-1'],
        activeSegmentIds: new Set(['seg-2']),
        inFlightSegmentIds: new Set(),
      }),
    ).toEqual(['seg-2']);

    // Once seg-2 becomes in-flight, queued list is empty (never shows seg-3 as queued!)
    expect(
      computeQueuedSegmentIds({
        projects: [project],
        running: true,
        stopping: false,
        activeProjectIds: ['proj-1'],
        activeSegmentIds: new Set(['seg-2']),
        inFlightSegmentIds: new Set(['seg-2']),
      }),
    ).toEqual([]);

    // When pipeline is stopped/paused, queued is ALWAYS empty and reconcileProjectStatus resets running -> ready
    expect(
      computeQueuedSegmentIds({
        projects: [project],
        running: false,
        stopping: false,
        activeProjectIds: ['proj-1'],
        activeSegmentIds: new Set(),
        inFlightSegmentIds: new Set(),
      }),
    ).toEqual([]);
    expect(
      reconcileProjectStatus(project, {
        isProjectActivelyScheduled: false,
        hasInFlightInProject: false,
        isPostProcessing: false,
      }),
    ).toBe('ready');
  });

  describe('Live Orchestrator end-to-end verification', () => {
    let rootDir: string;
    let clip8s: string;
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
    const recordedPipelineEvents: Array<{
      running: boolean;
      stopping: boolean;
      queuedSegmentIds?: string[];
      inFlightSegmentIds?: string[];
    }> = [];
    const driverCalls: OrchestratorDriverInput[] = [];
    let mockFlowExec: (input: OrchestratorDriverInput) => Promise<OrchestratorDriverResult>;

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
      rootDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-planner-e2e-'));
      clip8s = path.join(rootDir, 'clip8s.mp4');
      await generateSyntheticMp4(clip8s, 8, 'blue', 440);

      const dataDir = path.join(rootDir, 'data');
      persistence = await PersistenceClient.open({ directory: dataDir, inProcess: true });
      eventHub = new StudioEventHub({ heartbeatIntervalMs: 15_000 });
      eventHub.onEvent((name, payload) => {
        if (name === SSE_EVENTS.notice) {
          recordedNotices.push(payload as NoticeEventPayload);
        } else if (name === SSE_EVENTS.pipelineStatus) {
          recordedPipelineEvents.push(payload as {
            running: boolean;
            stopping: boolean;
            queuedSegmentIds?: string[];
            inFlightSegmentIds?: string[];
          });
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

      mockFlowExec = async () => {
        throw new Error('mockFlowExec not set');
      };

      const flowDriver: OrchestratorAutomationDriver = {
        platform: 'flow',
        generate: async (input) => {
          driverCalls.push(input);
          return mockFlowExec(input);
        },
        probeAccount: async () => ({ email: null, creditsBalance: null }),
      };

      const vidsDriver: OrchestratorAutomationDriver = {
        platform: 'vids',
        generate: async () => {
          throw new Error('vids unused');
        },
        probeAccount: async () => ({ email: null, creditsBalance: null }),
      };

      orchestrator = new PipelineOrchestrator({
        projectService,
        subtitleStudioService,
        persistence,
        eventHub,
        wsGateway,
        componentManager,
        driverFactory: (platform) => (platform === 'vids' ? vidsDriver : flowDriver),
        defaultOutputRootDir: path.join(dataDir, 'outputs'),
        tempDir: path.join(dataDir, 'temp'),
        watchdogIntervalMs: 80,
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

    it('reproduces live 5-browser setup: routes unlimited project ONLY to Ultra (0 credits), auto-pauses when no Ultra exists, and keeps queuedSegmentIds truthful', async () => {
      const proProbed = [
        {
          id: 'omni_1_2_flash' as FlowModelId,
          label: 'Omni 1.2 Flash',
          available: true,
          creditCost: 24,
          supportedDurations: [3, 4, 5, 6, 7, 8, 9, 10],
          hasDurationControl: true,
        },
        {
          id: 'veo_3_1_lite' as FlowModelId,
          label: 'Veo 3.1 - Lite',
          available: true,
          creditCost: 10,
          supportedDurations: [8],
          hasDurationControl: false,
        },
      ];
      const ultraProbed = [
        ...proProbed,
        {
          id: 'veo_3_1_lite_low_priority' as FlowModelId,
          label: 'Veo 3.1 - Lite [Lower Priority]',
          available: true,
          creditCost: 0,
          supportedDurations: [4, 6, 8],
          hasDurationControl: true,
          isUnlimited: true,
        },
      ];

      // Connect B8 (50 credits), B5 (0 credits, activeDurationSec=10), and YN_Ultra (6 credits, locked to unlimited)
      const extB8 = await connectMockClusterExt({
        port: bridgePort,
        clientId: 'cli-b8',
        email: 'yfcvhju545@gmail.com',
        tabId: 101,
        planTier: 'free',
        activeModelId: 'omni_1_2_flash',
        activeModelCost: 24,
        activeDurationSec: 8,
        creditsBalance: 50,
        probedModels: proProbed,
      });
      const extB5 = await connectMockClusterExt({
        port: bridgePort,
        clientId: 'cli-b5',
        email: 'yrdchjk611@gmail.com',
        tabId: 102,
        planTier: 'free',
        activeModelId: 'omni_1_2_flash',
        activeModelCost: 30,
        activeDurationSec: 10,
        creditsBalance: 0,
        probedModels: proProbed,
      });
      let extUltra = await connectMockClusterExt({
        port: bridgePort,
        clientId: 'cli-yn-ultra',
        email: 'zhengqinfengko@gmail.com',
        tabId: 103,
        planTier: 'ultra',
        activeModelId: 'veo_3_1_lite_low_priority',
        activeModelCost: 0,
        activeDurationSec: 8,
        creditsBalance: 6,
        probedModels: ultraProbed,
      });

      try {
        await apiFetch('/api/browser-services/toggle', {
          method: 'POST',
          body: JSON.stringify({ clientId: 'cli-b8', serviceId: 'flow', enabled: true }),
        });
        await apiFetch('/api/browser-services/toggle', {
          method: 'POST',
          body: JSON.stringify({ clientId: 'cli-b5', serviceId: 'flow', enabled: true }),
        });
        await apiFetch('/api/browser-services/toggle', {
          method: 'POST',
          body: JSON.stringify({ clientId: 'cli-yn-ultra', serviceId: 'flow', enabled: true }),
        });
        await apiFetch('/api/browsers/cli-yn-ultra/model-lock', {
          method: 'PATCH',
          body: JSON.stringify({ modelId: 'veo_3_1_lite_low_priority', applyNow: false }),
        });

        // Create project explicitly set to veo_3_1_lite_low_priority with 2 sentences
        const projRes = await apiFetch<VideoProject>('/api/projects', {
          method: 'POST',
          body: JSON.stringify({
            name: '无限刷真实路由与排队状态测试',
            languageId: 'en',
            rawScript: 'First sentence line /// Second sentence line',
            platform: 'flow',
            modelId: 'veo_3_1_lite_low_priority',
            autoGenerateSubtitles: false,
          }),
        });
        expect(projRes.status).toBe(201);
        expect(projRes.data.modelId).toBe('veo_3_1_lite_low_priority');
        const seg1 = projRes.data.segments[0]!;
        const seg2 = projRes.data.segments[1]!;

        // 1. Run ONLY seg-1 via rerunSegment; seg-2 MUST NEVER appear in pipeline.queuedSegmentIds!
        let holdResolve!: () => void;
        const holdPromise = new Promise<void>((r) => {
          holdResolve = r;
        });
        driverCalls.length = 0;
        mockFlowExec = async (input) => {
          if (input.segmentId === seg1.id) {
            await holdPromise;
          }
          const dl = path.join(rootDir, `dl_${input.segmentId}_${Date.now()}.mp4`);
          await copyFile(clip8s, dl);
          return {
            ok: true,
            email: input.knownEmail ?? 'zhengqinfengko@gmail.com',
            creditsBefore: 6,
            creditsAfter: input.requireZeroCredits ? 6 : 0,
            mediaId: `mid_${input.segmentId}_${Date.now()}`,
            downloadUrl: `https://flow-content.google/video/${input.segmentId}_${Date.now()}.mp4`,
            downloadedFilePath: dl,
            actualModelId: input.modelId,
            appliedDurationSec: 8,
          };
        };

        const rerunRes = await apiFetch<{ project: VideoProject; pipeline: { queuedSegmentIds?: string[] } }>(
          `/api/projects/${projRes.data.id}/segments/${seg1.id}/rerun`,
          { method: 'POST', body: JSON.stringify({ startImmediately: true }) },
        );
        expect(rerunRes.status).toBe(200);
        // Right after single-segment rerun call, ONLY seg-1 can be in queuedSegmentIds (NEVER seg-2!)
        expect(rerunRes.data.pipeline.queuedSegmentIds ?? []).not.toContain(seg2.id);

        await waitForCondition(() => driverCalls.length === 1, 10_000);
        expect(driverCalls[0]?.clientId).toBe('cli-yn-ultra');
        expect(driverCalls[0]?.modelId).toBe('veo_3_1_lite_low_priority');
        expect(driverCalls[0]?.requireZeroCredits).toBe(true);
        expect(driverCalls[0]?.fallbackModelId).toBeNull();
        // While seg-1 is running, seg-2 is still NOT queued
        expect(orchestrator.getPipelineStatus().queuedSegmentIds ?? []).not.toContain(seg2.id);

        holdResolve();
        await waitForCondition(() => !orchestrator.getPipelineStatus().running, 10_000);

        const afterSeg1Proj = projectService.getProject(projRes.data.id)!;
        expect(afterSeg1Proj.status).toBe('ready');
        expect(afterSeg1Proj.segments[0]?.status).toBe('ready');
        expect(afterSeg1Proj.segments[1]?.status).toBe('pending');
        // B8 and B5 were NEVER touched and still have full credits!
        expect(orchestrator.ledger.getBalance('yfcvhju545@gmail.com')).toBe(50);
        expect(orchestrator.ledger.getBalance('yrdchjk611@gmail.com')).toBe(0);

        // 2. Now disable Flow on Ultra browser so ONLY Pro browsers B8 & B5 remain online,
        // and try running seg-2 -> pipeline MUST auto-pause cleanly (NOT burn B8's 50 credits & NOT leave running!)
        await apiFetch('/api/browser-services/toggle', {
          method: 'POST',
          body: JSON.stringify({ clientId: 'cli-yn-ultra', serviceId: 'flow', enabled: false }),
        });
        await waitForCondition(() => {
          const u = orchestrator.getBrowsers().find((b) => b.clientId === 'cli-yn-ultra');
          return Boolean(u && !u.services.flow.enabled);
        }, 10_000);

        driverCalls.length = 0;
        recordedNotices.length = 0;
        await apiFetch(`/api/projects/${projRes.data.id}/segments/${seg2.id}/rerun`, {
          method: 'POST',
          body: JSON.stringify({ startImmediately: true }),
        });

        await waitForCondition(() => !orchestrator.getPipelineStatus().running, 10_000);
        expect(driverCalls).toHaveLength(0);
        expect(orchestrator.ledger.getBalance('yfcvhju545@gmail.com')).toBe(50);
        const pausedProj = projectService.getProject(projRes.data.id)!;
        expect(pausedProj.status).toBe('ready');
        expect(pausedProj.segments[1]?.status).toBe('pending');
        expect(orchestrator.getPipelineStatus().queuedSegmentIds).toEqual([]);
        expect(recordedNotices.some((n) => n.level === 'warn' && n.message.includes('流水线已自动暂停'))).toBe(true);

        // 3. Verify explicit paid model veo_3_1_lite on project runs veo_3_1_lite (NOT cluster primary omni_1_2_flash)
        const paidProjRes = await apiFetch<VideoProject>('/api/projects', {
          method: 'POST',
          body: JSON.stringify({
            name: '显式选择Lite测试',
            languageId: 'en',
            rawScript: 'Run lite model',
            platform: 'flow',
            modelId: 'veo_3_1_lite',
            autoGenerateSubtitles: false,
          }),
        });
        expect(paidProjRes.status).toBe(201);
        driverCalls.length = 0;
        await apiFetch('/api/pipeline/start', {
          method: 'POST',
          body: JSON.stringify({ projectIds: [paidProjRes.data.id] }),
        });
        await waitForCondition(() => !orchestrator.getPipelineStatus().running, 10_000);
        expect(driverCalls).toHaveLength(1);
        expect(driverCalls[0]?.clientId).toBe('cli-b8');
        expect(driverCalls[0]?.modelId).toBe('veo_3_1_lite');

        // 4. Verify transient retry into stagger/cooldown broadcasts SSE pipelineStatus with queuedSegmentIds containing seg.id!
        // Re-enable Ultra browser cleanly (using 0-credit unlimited model) and test transient failure broadcast.
        await apiFetch('/api/browser-services/toggle', {
          method: 'POST',
          body: JSON.stringify({ clientId: 'cli-yn-ultra', serviceId: 'flow', enabled: true }),
        });
        await waitForCondition(() => {
          const u = orchestrator.getBrowsers().find((b) => b.clientId === 'cli-yn-ultra');
          return Boolean(u && u.services.flow.enabled && u.services.flow.status === 'ready');
        }, 10_000);

        const retryProjRes = await apiFetch<VideoProject>('/api/projects', {
          method: 'POST',
          body: JSON.stringify({
            name: '临时重试状态广播验证',
            languageId: 'en',
            rawScript: 'Transient retry broadcast check',
            platform: 'flow',
            modelId: 'veo_3_1_lite_low_priority',
            autoGenerateSubtitles: false,
          }),
        });
        expect(retryProjRes.status).toBe(201);
        const retrySeg = retryProjRes.data.segments[0]!;
        let attemptNo = 0;
        await projectService.patchSettings({ flowRestSeconds: 1, flowManualSubmit: true });
        const attemptsAt: number[] = [];
        recordedPipelineEvents.length = 0;
        mockFlowExec = async (input) => {
          attemptNo += 1;
          attemptsAt.push(Date.now());
          expect(input.flowManualSubmit).toBe(true);
          if (attemptNo === 1) {
            recordedPipelineEvents.length = 0;
            return {
              ok: false,
              email: input.knownEmail ?? 'zhengqinfengko@gmail.com',
              creditsBefore: 6,
              creditsAfter: 6,
              mediaId: null,
              downloadUrl: null,
              downloadedFilePath: null,
              actualModelId: input.modelId,
              errorCode: 'WORKER_TIMEOUT',
              error: 'TAB_WORKER_TIMEOUT (finalizeFrameUpload, 80000ms)',
            };
          }
          const dl = path.join(rootDir, `dl_retry_${attemptNo}_${Date.now()}.mp4`);
          await copyFile(clip8s, dl);
          return {
            ok: true,
            email: input.knownEmail ?? 'zhengqinfengko@gmail.com',
            creditsBefore: 6,
            creditsAfter: 6,
            mediaId: `mid_retry_${attemptNo}`,
            downloadUrl: `https://flow-content.google/video/retry_${attemptNo}.mp4`,
            downloadedFilePath: dl,
            actualModelId: input.modelId,
            appliedDurationSec: 8,
          };
        };

        await apiFetch('/api/pipeline/start', {
          method: 'POST',
          body: JSON.stringify({ projectIds: [retryProjRes.data.id] }),
        });
        await waitForCondition(() => !orchestrator.getPipelineStatus().running, 15_000);
        expect(attemptNo).toBe(2);
        expect(attemptsAt[1]! - attemptsAt[0]!).toBeGreaterThanOrEqual(950);
        expect(projectService.getProject(retryProjRes.data.id)?.segments[0]?.status).toBe('ready');
        expect(
          recordedPipelineEvents.some(
            (ev) =>
              ev.running &&
              !ev.stopping &&
              Array.isArray(ev.queuedSegmentIds) &&
              ev.queuedSegmentIds.includes(retrySeg.id),
          ),
        ).toBe(true);
      } finally {
        await extB8.close().catch(() => undefined);
        await extB5.close().catch(() => undefined);
        await extUltra.close().catch(() => undefined);
      }
    }, 35_000);
  });
});
