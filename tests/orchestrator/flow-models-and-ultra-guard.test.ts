import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
  canWorkerClaimTask,
  classifyAutomationFailure,
  getWorkerMaxFlowDurationSec,
  hasAvailableDurationCapableFlowWorker,
  selectBestSegmentForWorker,
  type FlowClusterPolicyContext,
  type SchedulableTask,
} from '../../src/domain/scheduler-rules.js';
import { FlowAutomationDriver, parseFlowCreditText } from '../../src/infrastructure/automation/flow-driver.js';
import { BrowserServiceRegistry } from '../../src/infrastructure/bridge/browser-service-registry.js';
import { TabWorkerCluster } from '../../src/infrastructure/bridge/tab-worker-cluster.js';
import { WsGateway } from '../../src/infrastructure/bridge/ws-gateway.js';
import { AudioStreamServer } from '../../src/infrastructure/media/audio-stream-server.js';
import { ComponentManager } from '../../src/infrastructure/media/component-manager.js';
import { PersistenceClient } from '../../src/infrastructure/persistence/persistence-client.js';
import { resolveFfmpegPath } from '../../src/infrastructure/subtitle/ffmpeg-audio.js';
import { StudioHttpApiServer } from '../../src/server/http-api.js';
import type { NoticeEventPayload } from '../../src/shared/api-contract.js';
import { BRIDGE_WS_PATH, SSE_EVENTS } from '../../src/shared/ipc-channels.js';
import {
  DEFAULT_PLATFORM_MODEL_SPECS,
  findModelSpec,
  resolveEffectiveFlowModelPolicy,
  type FlowModelId,
  type PlatformId,
} from '../../src/shared/platform-models.js';
import {
  createDefaultBrowserServices,
  type BrowserWorkerState,
  type StudioSettings,
  type VideoProject,
  type VideoSegment,
} from '../../src/shared/types.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 40,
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

function makeWorker(overrides: Partial<BrowserWorkerState> = {}): BrowserWorkerState {
  const now = Date.now();
  return {
    clientId: 'cli-1',
    displayName: 'Chrome #1',
    browserProfileName: 'Profile 1',
    alias: '',
    email: 'worker1@example.com',
    pageMode: 'flow',
    pageUrl: 'https://flow.google.com/project/p1',
    tabId: 101,
    online: true,
    supportsTabWorkers: true,
    supportsAutoReload: true,
    extensionId: 'ext-1',
    extensionVersion: '1.2.4',
    extensionBuildHash: 'abc123456789',
    extensionOutdated: false,
    connectedAt: now,
    lastHeartbeatAt: now,
    visualState: 'idle',
    creditsBalance: 200,
    creditsReserved: 0,
    activeSegmentId: null,
    activeProjectName: null,
    activeSegmentLabel: null,
    activeProgress: 0,
    cooldownUntil: null,
    cooldownReason: null,
    recentFailures: 0,
    uploadedAssetHashes: [],
    flowModelLock: null,
    services: {
      ...createDefaultBrowserServices(),
      flow: {
        ...createDefaultBrowserServices().flow,
        enabled: true,
        status: 'ready',
        tabId: 101,
        url: 'https://flow.google.com/project/p1',
        email: 'worker1@example.com',
        creditsBalance: 200,
        planTier: 'pro',
        activeModelId: 'omni_1_2_flash',
        activeModelLabel: 'Omni 1.2 Flash',
        activeModelCost: 24,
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
    ...overrides,
  };
}

function makeTask(durationSec: number, id = 'seg-1'): SchedulableTask {
  const omni = findModelSpec('omni_1_2_flash');
  const seg: VideoSegment = {
    id,
    projectId: 'proj-1',
    segmentIndex: 0,
    segmentText: 'Test line for scheduling',
    syllableCount: 30,
    estimatedSpeechSec: durationSec - 0.5,
    targetDurationSec: durationSec,
    estimatedCredits: durationSec * 3,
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
    modelSpec: omni,
    resolution: '720p',
    outputsPerPrompt: 1,
    estimatedCredits: seg.estimatedCredits,
    startAssetSha256: null,
    endAssetSha256: null,
  };
}

interface MockExtHandle {
  ws: WebSocket;
  clientId: string;
  close(): Promise<void>;
}

async function connectMockClusterExt(params: {
  port: number;
  clientId: string;
  email: string;
  tabId: number;
  planTier: 'ultra' | 'pro';
  activeModelId: FlowModelId;
  activeModelLabel: string;
  activeModelCost: number;
  hasDurationControl: boolean;
  activeDurationSec: number;
  activeResolution: '720p' | '1080p';
  probedModels: Array<{
    id: FlowModelId;
    label: string;
    available: boolean;
    creditCost: number;
    supportedDurations?: number[];
    hasDurationControl?: boolean;
    isUnlimited?: boolean;
  }>;
  creditsBalance: number;
  onProbeCall?: (callParams: Record<string, unknown>) => void;
}): Promise<MockExtHandle> {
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
          extensionVersion: '1.2.4',
          extensionBuildHash: 'test-hash-01',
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
        }, 1_500);
        hbTimer.unref();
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
          const method = String(payload['method'] ?? '');
          const callParams = (payload['params'] ?? {}) as Record<string, unknown>;
          if (method === 'checkGateAndCredits' || method === 'probeAndApplyModel') {
            params.onProbeCall?.(callParams);
            data = {
              ok: true,
              result: {
                email: params.email,
                creditsBalance: params.creditsBalance,
                url: tabSummary.url,
                planTier: params.planTier,
                activeModelId: params.activeModelId,
                activeModelLabel: params.activeModelLabel,
                activeModelCost: params.activeModelCost,
                activeDurations: params.hasDurationControl ? [3, 4, 5, 6, 7, 8, 9, 10] : [params.activeDurationSec],
                hasDurationControl: params.hasDurationControl,
                activeDurationSec: params.activeDurationSec,
                activeResolution: params.activeResolution,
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
    ws,
    clientId: params.clientId,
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

describe('Flow Model Catalog v4, Coordinate Probing, Ultra Hard-Lock, Per-Browser Lock & >8s Routing', () => {
  it('migrates legacy v3 SQLite settings (removes 5 retired models, repairs dirty Lite tiers & polluted Omni 8s=30, preserves dynamic model) without touching completed historical projects', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-v4-migration-'));
    try {
      const dbPath = path.join(tmpDir, 'studio.sqlite');
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`
        CREATE TABLE IF NOT EXISTS app_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS video_projects (
          id TEXT PRIMARY KEY,
          order_index INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          json TEXT NOT NULL
        );
      `);

      const dirtyV3Settings = {
        settingsVersion: 3,
        defaultPlatform: 'flow',
        defaultModelId: 'veo_3_1_fast',
        flowPrimaryModelId: 'veo_3_1_fast',
        flowFallbackModelId: 'omni_1_1_flash',
        defaultLanguageId: 'my',
        defaultResolution: '720p',
        defaultAspectRatio: '9:16',
        modelSpecs: [
          {
            id: 'omni_1_2_flash',
            platform: 'flow',
            displayName: 'Omni 1.2 Flash',
            quotaType: 'credits',
            supportedDurations: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
            defaultDurationSec: 8,
            supportsEndFrame: true,
            supportsResolution: ['720p', '1080p'],
            creditCostByResolution: {
              '720p': { '4': 12, '6': 18, '8': 30, '10': 30, '11': 33, '15': 45 },
              '1080p': { '4': 24, '6': 36, '8': 48, '10': 60, '15': 90 },
            },
          },
          {
            id: 'veo_3_1_lite',
            platform: 'flow',
            displayName: 'Veo 3.1 - Lite',
            quotaType: 'credits',
            supportedDurations: [4, 6, 8],
            defaultDurationSec: 8,
            supportsEndFrame: true,
            supportsResolution: ['720p', '1080p'],
            creditCostByResolution: {
              '720p': { '4': 5, '6': 8, '8': 10 },
              '1080p': { '4': 10, '6': 16, '8': 20 },
            },
          },
          {
            id: 'veo_3_1_lite_low_priority',
            platform: 'flow',
            displayName: 'Veo 3.1 - Lite [Lower Priority]',
            quotaType: 'credits',
            supportedDurations: [4, 6, 8],
            defaultDurationSec: 8,
            supportsEndFrame: true,
            supportsResolution: ['720p', '1080p'],
            creditCostByResolution: {
              '720p': { '4': 0, '6': 0, '8': 0 },
              '1080p': { '4': 0, '6': 0, '8': 0 },
            },
            isUnlimited: true,
          },
          // All 5 retired models that MUST be pruned during migration
          {
            id: 'omni_1_1_flash',
            platform: 'flow',
            displayName: 'Omni 1.1 Flash',
            quotaType: 'credits',
            supportedDurations: [4, 6, 8, 10],
            defaultDurationSec: 8,
            supportsEndFrame: true,
            supportsResolution: ['720p', '1080p'],
            creditCostByResolution: { '720p': { '8': 12 }, '1080p': { '8': 24 } },
          },
          {
            id: 'veo_3_1_fast',
            platform: 'flow',
            displayName: 'Veo 3.1 - Fast',
            quotaType: 'credits',
            supportedDurations: [8],
            defaultDurationSec: 8,
            supportsEndFrame: true,
            supportsResolution: ['720p', '1080p'],
            creditCostByResolution: { '720p': { '8': 12 }, '1080p': { '8': 24 } },
          },
          {
            id: 'veo_3_1_fast_low_priority',
            platform: 'flow',
            displayName: 'Veo 3.1 - Fast [Lower Priority]',
            quotaType: 'credits',
            supportedDurations: [8],
            defaultDurationSec: 8,
            supportsEndFrame: true,
            supportsResolution: ['720p', '1080p'],
            creditCostByResolution: { '720p': { '8': 0 }, '1080p': { '8': 0 } },
            isUnlimited: true,
          },
          {
            id: 'veo_3_1_quality',
            platform: 'flow',
            displayName: 'Veo 3.1 - Quality',
            quotaType: 'credits',
            supportedDurations: [8],
            defaultDurationSec: 8,
            supportsEndFrame: true,
            supportsResolution: ['720p', '1080p'],
            creditCostByResolution: { '720p': { '8': 50 }, '1080p': { '8': 100 } },
          },
          {
            id: 'veo_2',
            platform: 'flow',
            displayName: 'Veo 2',
            quotaType: 'credits',
            supportedDurations: [8],
            defaultDurationSec: 8,
            supportsEndFrame: true,
            supportsResolution: ['720p', '1080p'],
            creditCostByResolution: { '720p': { '8': 20 }, '1080p': { '8': 40 } },
          },
          // Future dynamically discovered model MUST be preserved
          {
            id: 'flow_veo_4_future',
            platform: 'flow',
            displayName: 'Veo 4 Future',
            quotaType: 'credits',
            supportedDurations: [5, 10],
            defaultDurationSec: 5,
            supportsEndFrame: true,
            supportsResolution: ['720p', '1080p'],
            creditCostByResolution: {
              '720p': { '5': 15, '10': 30 },
              '1080p': { '5': 30, '10': 60 },
            },
            isDynamic: true,
          },
          ...DEFAULT_PLATFORM_MODEL_SPECS.filter((m) => m.id === 'vids_default'),
        ],
      };

      rawDb
        .prepare('INSERT INTO app_settings (id, json, updated_at) VALUES (1, ?, ?)')
        .run(JSON.stringify(dirtyV3Settings), 1000);

      const makeHistoricalProject = (id: string, status: 'done' | 'ready') => ({
        id,
        orderIndex: status === 'done' ? 0 : 1,
        name: status === 'done' ? '历史已完成旧模型项目' : '未运行草稿旧模型项目',
        sourceType: 'manual',
        languageId: 'en',
        rawScript: 'Historical completed clip line',
        maxSyllablesPerSegment: 38,
        syllablesPerSec: 4.5,
        templateId: 'tpl_my_general',
        platform: 'flow',
        modelId: 'veo_3_1_fast',
        resolution: '720p',
        aspectRatio: '9:16',
        outputsPerPrompt: 1,
        useEndFrames: false,
        autoGenerateSubtitles: false,
        selected: true,
        status,
        estimatedTotalDurationSec: 8,
        estimatedTotalCredits: 12,
        outputDir: null,
        finalVideoPath: status === 'done' ? 'C:/archive/done_final.mp4' : null,
        finalVideoDurationMs: status === 'done' ? 8000 : null,
        concatModeUsed: status === 'done' ? 'copy' : null,
        finalSrtPath: null,
        finalCueCount: null,
        error: null,
        assets: [],
        segments: [
          {
            id: `${id}-seg-1`,
            projectId: id,
            segmentIndex: 0,
            segmentText: 'Historical completed clip line',
            syllableCount: 4,
            estimatedSpeechSec: 2,
            targetDurationSec: 8,
            estimatedCredits: 12,
            actualCreditsDelta: status === 'done' ? 12 : null,
            renderedPrompt: 'Historical prompt',
            customPromptOverride: null,
            startAssetId: null,
            endAssetId: null,
            status: status === 'done' ? 'ready' : 'pending',
            progress: status === 'done' ? 100 : 0,
            assignedClientId: status === 'done' ? 'old-cli' : null,
            assignedEmail: status === 'done' ? 'old@example.com' : null,
            assignedPlatform: status === 'done' ? 'flow' : null,
            mediaId: status === 'done' ? 'old-media-1' : null,
            videoPath: status === 'done' ? 'C:/archive/seg1.mp4' : null,
            actualDurationMs: status === 'done' ? 8000 : null,
            failoverNote: null,
            error: null,
            retryCount: 0,
            updatedAt: 2000,
          },
        ],
        createdAt: 1000,
        updatedAt: 2000,
      });

      const insertProj = rawDb.prepare(
        'INSERT INTO video_projects (id, order_index, created_at, updated_at, json) VALUES (?, ?, ?, ?, ?)',
      );
      insertProj.run('proj-done-legacy', 0, 1000, 2000, JSON.stringify(makeHistoricalProject('proj-done-legacy', 'done')));
      insertProj.run('proj-draft-legacy', 1, 1000, 2000, JSON.stringify(makeHistoricalProject('proj-draft-legacy', 'ready')));
      rawDb.close();

      const persistence = await PersistenceClient.open({ dbPath, inProcess: true });
      try {
        const svc = new ProjectService({
          persistence,
          eventHub: new StudioEventHub(),
          assetCacheRootDir: path.join(tmpDir, 'assets'),
        });
        await svc.initialize();

        const settings = svc.getSettings();
        expect(settings.settingsVersion).toBe(4);
        expect(settings.flowPrimaryModelId).toBe('omni_1_2_flash');
        expect(settings.flowFallbackModelId).toBe('veo_3_1_lite');
        expect(settings.defaultModelId).toBe('omni_1_2_flash');
        expect(settings.ultraLockUnlimitedFlowModel).toBe(false);

        const ids = settings.modelSpecs.map((m) => m.id);
        expect(ids).toEqual([
          'omni_1_2_flash',
          'veo_3_1_lite',
          'veo_3_1_lite_low_priority',
          'vids_default',
          'flow_veo_4_future',
        ]);

        const omni = settings.modelSpecs.find((m) => m.id === 'omni_1_2_flash')!;
        expect(omni.supportedDurations).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
        expect(Object.keys(omni.creditCostByResolution['720p']).map(Number).sort((a, b) => a - b)).toEqual([
          3, 4, 5, 6, 7, 8, 9, 10,
        ]);
        expect(omni.creditCostByResolution['720p']['8']).toBe(24);
        expect(omni.creditCostByResolution['720p']['3']).toBe(9);
        expect(omni.creditCostByResolution['720p']['10']).toBe(30);
        expect(omni.creditCostByResolution['720p']['15']).toBeUndefined();

        const lite = settings.modelSpecs.find((m) => m.id === 'veo_3_1_lite')!;
        expect(lite.supportedDurations).toEqual([8]);
        expect(Object.keys(lite.creditCostByResolution['720p'])).toEqual(['8']);
        expect(lite.creditCostByResolution['720p']['8']).toBe(10);
        expect(lite.ultraCreditCostByResolution?.['720p']['8']).toBe(5);

        const liteLow = settings.modelSpecs.find((m) => m.id === 'veo_3_1_lite_low_priority')!;
        expect(liteLow.supportedDurations).toEqual([8]);
        expect(liteLow.isUnlimited).toBe(true);
        expect(Object.keys(liteLow.creditCostByResolution['720p'])).toEqual(['8']);

        // Completed historical project MUST NOT be modified by startup migration OR settings changes
        const doneProj = svc.getProject('proj-done-legacy')!;
        expect(doneProj.modelId).toBe('veo_3_1_fast');
        expect(doneProj.estimatedTotalCredits).toBe(12);
        expect(doneProj.segments[0]?.targetDurationSec).toBe(8);
        expect(doneProj.updatedAt).toBe(2000);

        // Draft unstarted project migrates cleanly onto active primary model
        const draftProj = svc.getProject('proj-draft-legacy')!;
        expect(draftProj.modelId).toBe('omni_1_2_flash');

        // Coordinate-aware syncProbedFlowModelSpecs:
        // 1. Probing Omni 1.2 Flash at (1080p, 10s, cost=62) updates ONLY 1080p['10'] without polluting 720p['8'] or 1080p['8'].
        // 2. Probing retired `veo_3_1_fast` NEVER resurrects it into modelSpecs.
        // 3. Probing brand-new unseen model with hasDurationControl: false registers it as fixed-duration dynamic spec.
        await svc.syncProbedFlowModelSpecs({
          planTier: 'pro',
          activeModelId: 'omni_1_2_flash',
          activeModelCost: 62,
          activeDurations: [3, 4, 5, 6, 7, 8, 9, 10],
          hasDurationControl: true,
          activeDurationSec: 10,
          activeResolution: '1080p',
          probedModels: [
            {
              id: 'omni_1_2_flash',
              label: 'Omni 1.2 Flash',
              available: true,
              creditCost: 62,
              hasDurationControl: true,
              supportedDurations: [3, 4, 5, 6, 7, 8, 9, 10],
              isSelected: true,
            },
            {
              id: 'veo_3_1_fast',
              label: 'Veo 3.1 - Fast',
              available: true,
              creditCost: 12,
              isSelected: false,
            },
            {
              id: 'flow_veo_4_lite_fixed',
              label: 'Veo 4 Lite',
              available: true,
              creditCost: 16,
              hasDurationControl: false,
              supportedDurations: [8],
              isSelected: false,
            },
          ],
        });

        const afterCoordSpecs = svc.getSettings().modelSpecs;
        const omniAfter = afterCoordSpecs.find((m) => m.id === 'omni_1_2_flash')!;
        expect(omniAfter.creditCostByResolution['1080p']['10']).toBe(62);
        expect(omniAfter.creditCostByResolution['1080p']['8']).toBe(48);
        expect(omniAfter.creditCostByResolution['720p']['8']).toBe(24);
        expect(afterCoordSpecs.some((m) => m.id === 'veo_3_1_fast')).toBe(false);

        const newFixedDynamic = afterCoordSpecs.find((m) => m.id === 'flow_veo_4_lite_fixed');
        expect(newFixedDynamic).toBeTruthy();
        expect(newFixedDynamic?.isDynamic).toBe(true);
        expect(newFixedDynamic?.supportedDurations).toEqual([8]);
        expect(newFixedDynamic?.creditCostByResolution['1080p']['8']).toBe(16);
        expect(newFixedDynamic?.creditCostByResolution['720p']['8']).toBe(8);

        // Even after settings patch triggered by syncProbedFlowModelSpecs, completed historical project remains untouched
        expect(svc.getProject('proj-done-legacy')?.modelId).toBe('veo_3_1_fast');
        expect(svc.getProject('proj-done-legacy')?.updatedAt).toBe(2000);
      } finally {
        await persistence.close();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces policy precedence (per-browser lock > Ultra hard-lock > cluster), persists browser_model_locks across restarts, and routes >8s segments away from fixed-8s browsers', async () => {
    // 1. Policy precedence unit verification
    const ultraProbed = [
      { id: 'omni_1_2_flash', available: true, creditCost: 24 },
      { id: 'veo_3_1_lite_low_priority', available: true, creditCost: 0, isUnlimited: true },
    ];

    const ultraLocked = resolveEffectiveFlowModelPolicy({
      flowPrimaryModelId: 'omni_1_2_flash',
      flowFallbackModelId: 'veo_3_1_lite',
      ultraLockUnlimitedFlowModel: true,
      flowModelLock: null,
      planTier: 'ultra',
      probedModels: ultraProbed,
    });
    expect(ultraLocked).toEqual({
      primaryModelId: 'veo_3_1_lite_low_priority',
      fallbackModelId: null,
      locked: true,
      lockSource: 'ultra_unlimited',
      requireZeroCredits: true,
      ultraLockUnlimited: true,
    });

    // Per-browser explicit lock overrides Ultra hard-lock AND forces fallbackModelId = null
    const explicitPaidLock = resolveEffectiveFlowModelPolicy({
      flowPrimaryModelId: 'veo_3_1_lite',
      flowFallbackModelId: 'omni_1_2_flash',
      ultraLockUnlimitedFlowModel: true,
      flowModelLock: 'omni_1_2_flash',
      planTier: 'ultra',
      probedModels: ultraProbed,
    });
    expect(explicitPaidLock).toEqual({
      primaryModelId: 'omni_1_2_flash',
      fallbackModelId: null,
      locked: true,
      lockSource: 'browser',
      requireZeroCredits: false,
      ultraLockUnlimited: false,
    });

    // Per-browser lock on unlimited model forces requireZeroCredits = true & fallbackModelId = null
    const explicitUnlimitedLock = resolveEffectiveFlowModelPolicy({
      flowPrimaryModelId: 'omni_1_2_flash',
      flowFallbackModelId: 'veo_3_1_lite',
      ultraLockUnlimitedFlowModel: false,
      flowModelLock: 'veo_3_1_lite_low_priority',
      planTier: 'ultra',
      probedModels: ultraProbed,
    });
    expect(explicitUnlimitedLock.requireZeroCredits).toBe(true);
    expect(explicitUnlimitedLock.fallbackModelId).toBeNull();
    expect(explicitUnlimitedLock.locked).toBe(true);

    // 2. Mixed-run >8s anti-truncation routing
    const ledger = new AccountCreditLedger();
    ledger.updateBalance('ultra-fixed@example.com', 500);
    ledger.updateBalance('pro-omni@example.com', 500);

    const ultraFixedWorker = makeWorker({
      clientId: 'cli-ultra-8s',
      email: 'ultra-fixed@example.com',
      flowModelLock: null,
      services: {
        ...createDefaultBrowserServices(),
        flow: {
          ...createDefaultBrowserServices().flow,
          enabled: true,
          status: 'ready',
          tabId: 101,
          email: 'ultra-fixed@example.com',
          creditsBalance: 500,
          planTier: 'ultra',
          activeModelId: 'veo_3_1_lite_low_priority',
          activeModelLabel: 'Veo 3.1 - Lite [Lower Priority]',
          activeModelCost: 0,
          hasDurationControl: false,
          activeDurationSec: 8,
          activeResolution: '720p',
          probedModels: [
            {
              id: 'veo_3_1_lite_low_priority',
              label: 'Veo 3.1 - Lite [Lower Priority]',
              available: true,
              creditCost: 0,
              hasDurationControl: false,
              supportedDurations: [8],
              isUnlimited: true,
            },
            {
              id: 'omni_1_2_flash',
              label: 'Omni 1.2 Flash',
              available: true,
              creditCost: 24,
              hasDurationControl: true,
              supportedDurations: [3, 4, 5, 6, 7, 8, 9, 10],
            },
          ],
          updatedAt: Date.now(),
        },
      },
    });

    const proOmniWorker = makeWorker({
      clientId: 'cli-pro-10s',
      email: 'pro-omni@example.com',
      flowModelLock: 'omni_1_2_flash',
    });

    const flowPolicy: FlowClusterPolicyContext = {
      flowPrimaryModelId: 'omni_1_2_flash',
      flowFallbackModelId: 'veo_3_1_lite',
      ultraLockUnlimitedFlowModel: true,
      modelSpecs: DEFAULT_PLATFORM_MODEL_SPECS,
    };

    expect(getWorkerMaxFlowDurationSec(ultraFixedWorker, flowPolicy)).toBe(8);
    expect(getWorkerMaxFlowDurationSec(proOmniWorker, flowPolicy)).toBe(10);

    const long10sTask = makeTask(10, 'seg-10s');
    const short5sTask = makeTask(5, 'seg-5s');

    expect(
      hasAvailableDurationCapableFlowWorker([ultraFixedWorker, proOmniWorker], long10sTask, ledger, {
        excludeClientId: ultraFixedWorker.clientId,
        flowPolicy,
      }),
    ).toBe(true);

    // Ultra fixed-8s browser MUST NOT claim 10s task while 10s-capable Pro browser is available
    const ultraClaim10s = canWorkerClaimTask({
      worker: ultraFixedWorker,
      task: long10sTask,
      ledger,
      hasDurationCapableFlowWorker: true,
      flowPolicy,
    });
    expect(ultraClaim10s.eligible).toBe(false);
    expect(ultraClaim10s.reason).toBe('duration_capable_worker_available');

    // Selecting from [10s, 5s]: Ultra fixed-8s picks 5s, Pro 10s picks 10s
    const ultraSel = selectBestSegmentForWorker({
      worker: ultraFixedWorker,
      candidates: [long10sTask, short5sTask],
      ledger,
      allWorkers: [ultraFixedWorker, proOmniWorker],
      flowPolicy,
    });
    expect(ultraSel.task?.segment.id).toBe('seg-5s');

    const proSel = selectBestSegmentForWorker({
      worker: proOmniWorker,
      candidates: [long10sTask, short5sTask],
      ledger,
      allWorkers: [ultraFixedWorker, proOmniWorker],
      flowPolicy,
    });
    expect(proSel.task?.segment.id).toBe('seg-10s');

    // If 10s-capable browser is offline, fixed-8s browser degrades gracefully instead of deadlocking
    const degradedSel = selectBestSegmentForWorker({
      worker: ultraFixedWorker,
      candidates: [long10sTask],
      ledger,
      allWorkers: [ultraFixedWorker, { ...proOmniWorker, online: false, visualState: 'offline' }],
      flowPolicy,
    });
    expect(degradedSel.task?.segment.id).toBe('seg-10s');

    // 3. Failure classifier returns model_lock_blocked / FLOW_ZERO_CREDIT_GUARD_BLOCKED to pool (NEVER terminal failed)
    const classifiedZero = classifyAutomationFailure('FLOW_ZERO_CREDIT_GUARD_BLOCKED: 0分硬闸门拦截');
    expect(classifiedZero.returnToPool).toBe(true);
    expect(classifiedZero.markSegmentFailed).toBe(false);
    expect(classifiedZero.reasonCode).toBe('model_lock_blocked');
    expect(classifiedZero.recommendedCooldownMs).toBeLessThanOrEqual(3 * 60_000);

    // 4. Persistence of browser_model_locks across PersistenceClient / BrowserServiceRegistry restart
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-lock-persist-'));
    try {
      const dbPath = path.join(tmpDir, 'locks.sqlite');
      const p1 = await PersistenceClient.open({ dbPath, inProcess: true });
      const stubCluster = {
        getConnectedClient: () => null,
        isSupported: () => false,
      } as unknown as TabWorkerCluster;
      const reg1 = new BrowserServiceRegistry({ persistence: p1, tabWorkerCluster: stubCluster });
      await reg1.initialize();
      await reg1.setFlowModelLock('cli-persist-a', 'veo_3_1_lite_low_priority');
      await reg1.setFlowModelLock('cli-persist-b', 'omni_1_2_flash');
      await expect(reg1.setFlowModelLock('cli-persist-a', 'veo_3_1_fast')).rejects.toThrow(
        /RETIRED_FLOW_MODEL_ID/,
      );
      await p1.close();

      const p2 = await PersistenceClient.open({ dbPath, inProcess: true });
      try {
        const reg2 = new BrowserServiceRegistry({ persistence: p2, tabWorkerCluster: stubCluster });
        await reg2.initialize();
        expect(reg2.getFlowModelLock('cli-persist-a')).toBe('veo_3_1_lite_low_priority');
        expect(reg2.getFlowModelLock('cli-persist-b')).toBe('omni_1_2_flash');
        await reg2.setFlowModelLock('cli-persist-a', null);
        expect(reg2.getFlowModelLock('cli-persist-a')).toBeNull();
      } finally {
        await p2.close();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('FlowAutomationDriver aborts immediately on pre-submit 0-credit guard block (alreadySubmitted: false, failoverCode: model_lock_blocked) without submitting', async () => {
    const calledMethods: Array<{ method: string; params: Record<string, unknown> }> = [];
    const fakeHandle = {
      clientId: 'cli-guard',
      tabId: 501,
      url: 'https://flow.google.com/project/guard-test',
      created: false,
      loginRequired: false,
      async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        calledMethods.push({ method, params: params ?? {} });
        if (method === 'checkGateAndCredits') {
          return {
            email: 'ultra@example.com',
            creditsBalance: 500,
            url: 'https://flow.google.com/project/guard-test',
            activeModelId: 'veo_3_1_lite_low_priority',
          } as T;
        }
        if (method === 'probeAndApplyModel') {
          return {
            activeModelId: 'veo_3_1_lite_low_priority',
            activeModelLabel: 'Veo 3.1 - Lite [Lower Priority]',
            activeModelCost: 0,
          } as T;
        }
        if (method === 'configureGenerationSettings') {
          return {
            ok: true,
            appliedDurationSec: 8,
            hasDurationControl: false,
            activeResolution: '720p',
          } as T;
        }
        if (method === 'prepareFrameSlot') {
          return { mounted: true, reused: false } as T;
        }
        if (method === 'fillPromptAndSubmit') {
          return {
            ok: false,
            guardBlocked: true,
            guardCode: 'FLOW_ZERO_CREDIT_GUARD_BLOCKED',
            activeModelId: 'omni_1_2_flash',
            activeModelLabel: 'Omni 1.2 Flash',
            activeModelCost: 24,
            error: '提交前 0 分硬闸门拦截：页面当前选中 Omni 1.2 Flash（预计消耗 24 积分），已中止提交（0 扣分）',
          } as T;
        }
        throw new Error(`Unexpected worker method: ${method}`);
      },
    };

    const fakeCluster = {
      isSupported: () => true,
      ensure: async () => fakeHandle,
      invalidateTabsCache: () => undefined,
      reloadTab: async () => undefined,
    } as unknown as TabWorkerCluster;

    const fakeTransport = {
      sendCommand: async () => ({}),
      onCdpEvent: () => () => undefined,
      waitForDownloadComplete: async () => ({ filename: '' }),
    };

    const driver = new FlowAutomationDriver(fakeTransport as never, {
      tabWorkerCluster: fakeCluster,
    });

    const res = await driver.generate({
      clientId: 'cli-guard',
      tabId: 501,
      projectId: 'proj-guard',
      segmentId: 'seg-guard-1',
      segmentIndex: 0,
      platform: 'flow',
      modelId: 'veo_3_1_lite_low_priority',
      fallbackModelId: 'omni_1_2_flash', // MUST be forced to null when lockedModel / requireZeroCredits
      lockedModel: true,
      requireZeroCredits: true,
      resolution: '720p',
      aspectRatio: '9:16',
      durationSec: 8,
      outputsPerPrompt: 1,
      renderedPrompt: 'Guard test prompt',
      segmentText: 'Guard test',
      startAssetPath: null,
      endAssetPath: null,
      downloadFilename: 'guard_test.mp4',
    });

    expect(res.ok).toBe(false);
    expect(res.alreadySubmitted).toBe(false);
    expect(res.failoverCode).toBe('model_lock_blocked');
    expect(res.errorCode).toBe('FLOW_ZERO_CREDIT_GUARD_BLOCKED');
    expect(res.creditsAfter).toBe(res.creditsBefore);

    const probeCall = calledMethods.find((c) => c.method === 'probeAndApplyModel');
    expect(probeCall?.params['fallbackModelId']).toBeNull();
    expect(probeCall?.params['locked']).toBe(true);
    expect(probeCall?.params['requireZeroCredits']).toBe(true);

    const submitCall = calledMethods.find((c) => c.method === 'fillPromptAndSubmit');
    expect(submitCall?.params['strictModelLock']).toBe(true);
    expect(submitCall?.params['requireZeroCredits']).toBe(true);
    expect(submitCall?.params['expectedModelId']).toBe('veo_3_1_lite_low_priority');
    // Must never enter polling after guard block
    expect(calledMethods.some((c) => c.method === 'pollGenerationStatus')).toBe(false);
  });

  it('studio--flow fillPromptAndSubmit + parseFlowCreditText blocks Korean 30 크레딧 / 10 크레딧 (never misparsed as 0) and BrowserServiceRegistry preserves Ultra on <=100-credit refresh & clears stale coords on model switch', async () => {
    expect(parseFlowCreditText('생성 시 30 크레딧이 사용됩니다', true)).toBe(30);
    expect(parseFlowCreditText('생성 시 10 크레딧이 사용됩니다', true)).toBe(10);
    expect(parseFlowCreditText('생성 시 0 크레딧이 사용됩니다', true)).toBe(0);

    const esbuild = (await import('esbuild')).default;
    const vm = await import('node:vm');
    const built = await esbuild.build({
      entryPoints: [path.resolve(process.cwd(), 'extension/workers/studio--flow.ts')],
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      target: 'chrome120',
    });
    const workerCode = built.outputFiles[0]!.text;

    const runGuardWithCost = async (modelLabel: string, costText: string) => {
      let overlayOpen = true;
      const modelBtn = {
        textContent: modelLabel,
        getAttribute: () => null,
        querySelector: () => null,
      };
      const costNode = {
        children: [],
        childNodes: [],
        textContent: costText,
        closest: () => null,
        classList: { contains: () => false },
        getAttribute: () => null,
      };
      const overlay = {
        getBoundingClientRect: () => ({ left: 10, top: 10, width: 320, height: 240 }),
        querySelector: (sel: string) =>
          sel.includes('model') || sel.includes('模型') ? modelBtn : null,
        querySelectorAll: (sel: string) => (sel.includes('span') ? [costNode] : []),
        dispatchEvent: (ev: { key?: string }) => {
          if (ev?.key === 'Escape') overlayOpen = false;
          return true;
        },
      };
      const promptEditor = {
        textContent: 'Korean cost guard prompt',
        getBoundingClientRect: () => ({ left: 20, top: 20, width: 200, height: 40 }),
      };
      const submitBtn = {
        disabled: false,
        getAttribute: () => null,
        getBoundingClientRect: () => ({ left: 260, top: 20, width: 40, height: 40 }),
        scrollIntoView: () => undefined,
        contains: () => false,
      };
      const triggerBtn = {
        click: () => {
          overlayOpen = !overlayOpen;
        },
        getBoundingClientRect: () => ({ left: 200, top: 20, width: 40, height: 40 }),
      };
      const promptBox = {
        querySelectorAll: () => [],
      };
      const body = {
        nodeType: 1,
        tagName: 'BODY',
        innerText: 'Flow',
        textContent: 'Flow',
        childNodes: [],
      };
      const win: Record<string, unknown> = {
        location: {
          href: 'https://flow.google.com/project/guard-kr',
          pathname: '/project/guard-kr',
          hostname: 'flow.google.com',
          origin: 'https://flow.google.com',
        },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
        KeyboardEvent: class {
          public key?: string;
          constructor(_type: string, init?: { key?: string }) {
            this.key = init?.key;
          }
        },
        document: {
          title: 'Google Flow',
          body,
          activeElement: null,
          querySelector: (sel: string) => {
            if (sel.includes('flow-prompt-box-settings')) return overlayOpen ? overlay : null;
            if (sel.includes('settings-trigger-button')) return triggerBtn;
            if (sel.includes('ProseMirror')) return promptEditor;
            if (sel.includes('generate-icon-button')) return submitBtn;
            if (sel === 'flow-base-prompt-box') return promptBox;
            return null;
          },
          querySelectorAll: () => [],
          elementFromPoint: () => submitBtn,
          dispatchEvent: (ev: { key?: string }) => {
            if (ev?.key === 'Escape') overlayOpen = false;
            return true;
          },
        },
      };
      win['window'] = win;
      const ctx = vm.createContext({
        ...win,
        URL,
        Set,
        Map,
        Array,
        String,
        Number,
        Boolean,
        Error,
        RegExp,
        Math,
        Promise,
        Date,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
      });
      vm.runInContext(workerCode, ctx);
      const workers = win['__FVS_WORKERS__'] as Record<
        string,
        { call: (m: string, p?: unknown) => Promise<unknown> }
      >;
      return (await workers['studio--flow']!.call('fillPromptAndSubmit', {
        prompt: 'Korean cost guard prompt',
        waitReadyMs: 1000,
        expectedModelId: 'veo_3_1_lite_low_priority',
        strictModelLock: true,
        requireZeroCredits: true,
        deferClick: true,
      })) as {
        ok: boolean;
        guardBlocked?: boolean;
        guardCode?: string;
        activeModelCost?: number | null;
        deferClickReady?: boolean;
      };
    };

    const kr30 = await runGuardWithCost('Veo 3.1 - Lite [Lower Priority]', '생성 시 30 크레딧이 사용됩니다');
    expect(kr30.ok).toBe(false);
    expect(kr30.guardBlocked).toBe(true);
    expect(kr30.guardCode).toBe('FLOW_ZERO_CREDIT_GUARD_BLOCKED');
    expect(kr30.activeModelCost).toBe(30);

    const kr10 = await runGuardWithCost('Veo 3.1 - Lite [Lower Priority]', '생성 시 10 크레딧이 사용됩니다');
    expect(kr10.ok).toBe(false);
    expect(kr10.guardBlocked).toBe(true);
    expect(kr10.guardCode).toBe('FLOW_ZERO_CREDIT_GUARD_BLOCKED');
    expect(kr10.activeModelCost).toBe(10);

    const kr0 = await runGuardWithCost('Veo 3.1 - Lite [Lower Priority]', '생성 시 0 크레딧이 사용됩니다');
    expect(kr0.ok).toBe(true);
    expect(kr0.guardBlocked).toBeUndefined();
    expect(kr0.deferClickReady).toBe(true);

    // BrowserServiceRegistry: refreshFlowCredits with skipModelProbeIfCached=true at 54 credits preserves planTier='ultra',
    // and switching activeModelId does NOT carry stale activeModelCost/activeDurationSec from the old model.
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-reg-tier-'));
    try {
      const persistence = await PersistenceClient.open({
        dbPath: path.join(tmpDir, 'studio.sqlite'),
        inProcess: true,
      });
      let phase: 'initial' | 'refresh_cached' | 'switch_model' = 'initial';
      const fakeHandle = {
        clientId: 'cli-u54',
        tabId: 77,
        url: 'https://flow.google.com/project/u54',
        created: false,
        loginRequired: false,
        async call() {
          return {
            email: 'u54@gmail.com',
            creditsBalance: 54,
            url: 'https://flow.google.com/project/u54',
            planTier: 'ultra',
            activeModelId: 'omni_1_2_flash',
            activeModelLabel: 'Omni 1.2 Flash',
            activeModelCost: 30,
            hasDurationControl: true,
            activeDurationSec: 10,
            activeResolution: '720p',
            activeDurations: [3, 4, 5, 6, 7, 8, 9, 10],
            probedModels: [
              { id: 'omni_1_2_flash', label: 'Omni 1.2 Flash', available: true, creditCost: 30 },
              {
                id: 'veo_3_1_lite_low_priority',
                label: 'Veo 3.1 - Lite [Lower Priority]',
                available: true,
                creditCost: 0,
                isUnlimited: true,
              },
            ],
          };
        },
      };
      const fakeCluster = {
        isSupported: () => true,
        getConnectedClient: () => ({ clientId: 'cli-u54' }),
        ensure: async () => fakeHandle,
        invalidateTabsCache: () => undefined,
        call: async () => {
          if (phase === 'refresh_cached') {
            return {
              email: 'u54@gmail.com',
              creditsBalance: 54,
              planTier: 'free', // simulate degraded cached response
              probedModels: [],
            };
          }
          // switch_model: activeModelId changed to veo_3_1_lite_low_priority, activeDurationSec omitted
          return {
            planTier: 'ultra',
            activeModelId: 'veo_3_1_lite_low_priority',
            activeModelLabel: 'Veo 3.1 - Lite [Lower Priority]',
            activeModelCost: 0,
            hasDurationControl: false,
            activeDurationSec: null,
            activeResolution: '720p',
            probedModels: [
              {
                id: 'veo_3_1_lite_low_priority',
                label: 'Veo 3.1 - Lite [Lower Priority]',
                available: true,
                creditCost: 0,
                isUnlimited: true,
              },
            ],
          };
        },
      } as unknown as TabWorkerCluster;

      const reg = new BrowserServiceRegistry({ persistence, tabWorkerCluster: fakeCluster });
      await reg.toggle('cli-u54', 'flow', true);
      expect(reg.getServicesForClient('cli-u54').flow.planTier).toBe('ultra');
      expect(reg.getServicesForClient('cli-u54').flow.activeDurationSec).toBe(10);

      phase = 'refresh_cached';
      const refreshed = await reg.refreshFlowCredits('cli-u54');
      expect(refreshed.state.planTier).toBe('ultra');

      phase = 'switch_model';
      const switched = await reg.applyFlowModelToClient('cli-u54', {
        primaryModelId: 'veo_3_1_lite_low_priority',
        fallbackModelId: null,
        locked: true,
        requireZeroCredits: true,
      });
      expect(switched?.activeModelId).toBe('veo_3_1_lite_low_priority');
      expect(switched?.activeModelCost).toBe(0);
      expect(switched?.activeDurationSec).toBeNull(); // MUST NOT carry stale 10s from Omni!

      await persistence.close();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  describe('Live Orchestrator & HTTP API end-to-end: Ultra lock, per-browser lock API, 0-credit guard failover, >8s routing & fixed-8s QC acceptance', () => {
    let rootDir: string;
    let clip8s: string;
    let clip10s: string;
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
      rootDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-ultra-e2e-'));
      clip8s = path.join(rootDir, 'clip8s.mp4');
      clip10s = path.join(rootDir, 'clip10s.mp4');
      await Promise.all([
        generateSyntheticMp4(clip8s, 8, 'blue', 440),
        generateSyntheticMp4(clip10s, 10, 'green', 520),
      ]);

      const dataDir = path.join(rootDir, 'data');
      persistence = await PersistenceClient.open({ directory: dataDir, inProcess: true });
      eventHub = new StudioEventHub({ heartbeatIntervalMs: 15_000 });
      eventHub.onEvent((name, payload) => {
        if (name === SSE_EVENTS.notice) {
          recordedNotices.push(payload as NoticeEventPayload);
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
        watchdogIntervalMs: 120,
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

    it('handles Ultra hard-lock + per-browser lock API, routes 10s to Omni and 3s to fixed-8s Ultra (QC passes!), and recovers from FLOW_ZERO_CREDIT_GUARD_BLOCKED with 0 credit spend', async () => {
      const ultraProbeParams: Record<string, unknown>[] = [];
      const extUltra = await connectMockClusterExt({
        port: bridgePort,
        clientId: 'cli-ultra-live',
        email: 'ultra-live@example.com',
        tabId: 801,
        planTier: 'ultra',
        activeModelId: 'veo_3_1_lite_low_priority',
        activeModelLabel: 'Veo 3.1 - Lite [Lower Priority]',
        activeModelCost: 0,
        hasDurationControl: false,
        activeDurationSec: 8,
        activeResolution: '720p',
        creditsBalance: 300,
        probedModels: [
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
            creditCost: 24,
            supportedDurations: [3, 4, 5, 6, 7, 8, 9, 10],
            hasDurationControl: true,
          },
        ],
        onProbeCall: (p) => ultraProbeParams.push(p),
      });

      const extPro = await connectMockClusterExt({
        port: bridgePort,
        clientId: 'cli-pro-live',
        email: 'pro-live@example.com',
        tabId: 802,
        planTier: 'pro',
        activeModelId: 'omni_1_2_flash',
        activeModelLabel: 'Omni 1.2 Flash',
        activeModelCost: 24,
        hasDurationControl: true,
        activeDurationSec: 8,
        activeResolution: '720p',
        creditsBalance: 300,
        probedModels: [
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
        ],
      });

      try {
        // Enable Flow on both browsers so coordinate-aware probing runs
        const t1 = await apiFetch<BrowserWorkerState>('/api/browser-services/toggle', {
          method: 'POST',
          body: JSON.stringify({ clientId: 'cli-ultra-live', serviceId: 'flow', enabled: true }),
        });
        const t2 = await apiFetch<BrowserWorkerState>('/api/browser-services/toggle', {
          method: 'POST',
          body: JSON.stringify({ clientId: 'cli-pro-live', serviceId: 'flow', enabled: true }),
        });
        expect(t1.status).toBe(200);
        expect(t2.status).toBe(200);
        expect(t1.data.services.flow.hasDurationControl).toBe(false);
        expect(t1.data.services.flow.activeDurationSec).toBe(8);
        expect(t2.data.services.flow.hasDurationControl).toBe(true);
        expect(t2.data.services.flow.activeResolution).toBe('720p');

        // Turn ON Ultra hard-lock via cluster policy API + lock Pro browser explicitly onto omni_1_2_flash
        const policyRes = await apiFetch<{ settings: StudioSettings; browsers: BrowserWorkerState[] }>(
          '/api/browser-services/apply-flow-model',
          {
            method: 'POST',
            body: JSON.stringify({
              flowPrimaryModelId: 'omni_1_2_flash',
              flowFallbackModelId: 'veo_3_1_lite',
              ultraLockUnlimitedFlowModel: true,
              reprobeOnlineBrowsers: true,
            }),
          },
        );
        expect(policyRes.status).toBe(200);
        expect(policyRes.data.settings.ultraLockUnlimitedFlowModel).toBe(true);
        expect(ultraProbeParams.at(-1)?.['locked']).toBe(true);
        expect(ultraProbeParams.at(-1)?.['requireZeroCredits']).toBe(true);
        expect(ultraProbeParams.at(-1)?.['fallbackModelId']).toBeNull();

        const lockRes = await apiFetch<BrowserWorkerState>('/api/browsers/cli-pro-live/model-lock', {
          method: 'PATCH',
          body: JSON.stringify({ modelId: 'omni_1_2_flash', applyNow: false }),
        });
        expect(lockRes.status).toBe(200);
        expect(lockRes.data.flowModelLock).toBe('omni_1_2_flash');

        // Reject retired model in per-browser lock endpoint
        const badLockRes = await apiFetch('/api/browsers/cli-pro-live/model-lock', {
          method: 'PATCH',
          body: JSON.stringify({ modelId: 'veo_3_1_fast', applyNow: false }),
        });
        expect(badLockRes.status).toBe(400);

        // Scenario A: 10s segment MUST route to cli-pro-live (10s-capable), NEVER to fixed-8s cli-ultra-live
        const longProjRes = await apiFetch<VideoProject>('/api/projects', {
          method: 'POST',
          body: JSON.stringify({
            name: '10秒长句混跑防截断测试',
            languageId: 'en',
            rawScript: 'Long ten second single segment routing check line',
            platform: 'flow',
            modelId: 'omni_1_2_flash',
            autoGenerateSubtitles: false,
          }),
        });
        expect(longProjRes.status).toBe(201);
        expect(longProjRes.data.segments).toHaveLength(1);
        const longSegId = longProjRes.data.segments[0]!.id;
        // Explicitly set targetDurationSec = 10 to test >8s routing deterministically
        await apiFetch(`/api/projects/${longProjRes.data.id}/segments/${longSegId}`, {
          method: 'PATCH',
          body: JSON.stringify({ targetDurationSec: 10 }),
        });

        driverCalls.length = 0;
        mockFlowExec = async (input) => {
          const dl = path.join(rootDir, `dl_${input.segmentId}_${Date.now()}.mp4`);
          await copyFile(input.durationSec >= 9 ? clip10s : clip8s, dl);
          return {
            ok: true,
            email: input.knownEmail ?? 'pro-live@example.com',
            creditsBefore: 300,
            creditsAfter: input.requireZeroCredits ? 300 : 270,
            mediaId: `mid_${input.segmentId}_${Date.now()}`,
            downloadUrl: `https://flow-content.google/video/${input.segmentId}_${Date.now()}.mp4`,
            downloadedFilePath: dl,
            actualModelId: input.modelId,
            appliedDurationSec: input.modelId === 'veo_3_1_lite_low_priority' ? 8 : input.durationSec,
          };
        };

        await apiFetch('/api/pipeline/start', {
          method: 'POST',
          body: JSON.stringify({ projectIds: [longProjRes.data.id] }),
        });
        await waitForCondition(() => {
          const p = projectService.getProject(longProjRes.data.id);
          return p?.status === 'done' && !orchestrator.getPipelineStatus().running;
        }, 15_000);

        expect(driverCalls).toHaveLength(1);
        expect(driverCalls[0]?.clientId).toBe('cli-pro-live');
        expect(driverCalls[0]?.modelId).toBe('omni_1_2_flash');
        expect(driverCalls[0]?.lockedModel).toBe(true);
        expect(driverCalls[0]?.fallbackModelId).toBeNull();

        // Scenario B: Short 3s segment runs on fixed-8s Ultra browser; first attempt hits FLOW_ZERO_CREDIT_GUARD_BLOCKED
        // -> 0 credit spend, segment returns to pending (NOT failed), warn notice emitted, Pro browser takes over and finishes;
        // AND then verify fixed-8s Ultra producing an 8s clip for a 3s segment passes QC as `ready`!
        const shortProjRes = await apiFetch<VideoProject>('/api/projects', {
          method: 'POST',
          body: JSON.stringify({
            name: '0分硬闸门拦截与固定8s兼容测试',
            languageId: 'en',
            rawScript: 'Hi there',
            platform: 'flow',
            modelId: 'omni_1_2_flash',
            autoGenerateSubtitles: false,
          }),
        });
        expect(shortProjRes.status).toBe(201);
        expect(shortProjRes.data.segments[0]?.targetDurationSec).toBe(3);

        // Temporarily cool cli-pro-live? No — verify Ultra receives the first attempt by making Ultra the first online worker (it connected first!)
        driverCalls.length = 0;
        recordedNotices.length = 0;
        let ultraAttempts = 0;
        mockFlowExec = async (input) => {
          if (input.clientId === 'cli-ultra-live') {
            ultraAttempts += 1;
            expect(input.lockedModel).toBe(true);
            expect(input.requireZeroCredits).toBe(true);
            expect(input.fallbackModelId).toBeNull();
            expect(input.modelId).toBe('veo_3_1_lite_low_priority');
            return {
              ok: false,
              email: 'ultra-live@example.com',
              creditsBefore: 300,
              creditsAfter: 300,
              mediaId: null,
              downloadUrl: null,
              downloadedFilePath: null,
              alreadySubmitted: false,
              errorCode: 'FLOW_ZERO_CREDIT_GUARD_BLOCKED',
              failoverCode: 'model_lock_blocked',
              diagnosticMessage: '提交前 0 分硬闸门拦截：预计消耗 24 积分，已中止提交（0 扣分）并退回队列',
              error: 'FLOW_ZERO_CREDIT_GUARD_BLOCKED',
            };
          }
          const dl = path.join(rootDir, `dl_takeover_${Date.now()}.mp4`);
          await copyFile(clip8s, dl);
          return {
            ok: true,
            email: 'pro-live@example.com',
            creditsBefore: 270,
            creditsAfter: 261,
            mediaId: `mid_takeover_${Date.now()}`,
            downloadUrl: `https://flow-content.google/video/takeover_${Date.now()}.mp4`,
            downloadedFilePath: dl,
            actualModelId: 'veo_3_1_lite_low_priority',
            appliedDurationSec: 8,
          };
        };

        await apiFetch('/api/pipeline/start', {
          method: 'POST',
          body: JSON.stringify({ projectIds: [shortProjRes.data.id] }),
        });
        await waitForCondition(() => {
          const p = projectService.getProject(shortProjRes.data.id);
          return p?.status === 'done' && !orchestrator.getPipelineStatus().running;
        }, 15_000);

        expect(ultraAttempts).toBe(1);
        expect(orchestrator.ledger.getBalance('ultra-live@example.com')).toBe(300); // 0 credits deducted!
        expect(recordedNotices.some((n) => n.level === 'warn' && n.message.includes('0 分硬闸门'))).toBe(true);
        const ultraAfter = orchestrator.getBrowsers().find((b) => b.clientId === 'cli-ultra-live');
        expect(ultraAfter?.cooldownReason).toBe('model_lock_blocked');
        // Fixed-8s clip for a 3s targetDurationSec segment passed QC cleanly!
        const finishedShort = projectService.getProject(shortProjRes.data.id)!;
        expect(finishedShort.status).toBe('done');
        expect(finishedShort.segments[0]?.status).toBe('ready');

        // Scenario C: Top banner credit calibration endpoint still updates pricing and recomputes pending projects cleanly
        const calRes = await apiFetch<StudioSettings>('/api/credits/apply-calibration', {
          method: 'POST',
          body: JSON.stringify({
            modelId: 'omni_1_2_flash',
            resolution: '720p',
            durationSec: 8,
            observedCost: 26,
          }),
        });
        expect(calRes.status).toBe(200);
    const calOmni = calRes.data.modelSpecs.find((m) => m.id === 'omni_1_2_flash');
        expect(calOmni?.creditCostByResolution['720p']['8']).toBe(26);

        // Scenario D: Probing Korean Ultra veo_3_1_lite_low_priority with [4, 6, 8] toggles NEVER pollutes canonical fixed-8s modelSpec
        await projectService.syncProbedFlowModelSpecs({
          planTier: 'ultra',
          activeModelId: 'veo_3_1_lite_low_priority',
          activeModelCost: 0,
          activeDurations: [4, 6, 8],
          hasDurationControl: true,
          activeDurationSec: 4,
          activeResolution: '720p',
          probedModels: [
            {
              id: 'veo_3_1_lite_low_priority',
              label: 'Veo 3.1 - Lite [Lower Priority]',
              available: true,
              creditCost: 0,
              isUnlimited: true,
              hasDurationControl: true,
              supportedDurations: [4, 6, 8],
              isSelected: true,
            },
          ],
        });
        const lpSpecAfter = projectService
          .getSettings()
          .modelSpecs.find((m) => m.id === 'veo_3_1_lite_low_priority');
        expect(lpSpecAfter?.supportedDurations).toEqual([8]);
        expect(lpSpecAfter?.creditCostByResolution['720p']).toEqual({ '8': 0 });

        // Scenario E: PATCH /api/projects/:id honors explicit valid Flow modelId AND protects retired modelId on done project rename
        const modelSwitchProjRes = await apiFetch<VideoProject>('/api/projects', {
          method: 'POST',
          body: JSON.stringify({
            name: '单行切换模型测试',
            languageId: 'en',
            rawScript: 'Short sentence',
            platform: 'flow',
            modelId: 'omni_1_2_flash',
            autoGenerateSubtitles: false,
          }),
        });
        expect(modelSwitchProjRes.status).toBe(201);
        const switchedRes = await apiFetch<VideoProject>(
          `/api/projects/${modelSwitchProjRes.data.id}`,
          {
            method: 'PATCH',
            body: JSON.stringify({ modelId: 'veo_3_1_lite' }),
          },
        );
        expect(switchedRes.status).toBe(200);
        expect(switchedRes.data.modelId).toBe('veo_3_1_lite');
        expect(switchedRes.data.segments[0]?.targetDurationSec).toBe(8);

        // Save a completed historical project with retired modelId `veo_3_1_fast`, rename it, verify modelId untouched
        const histDone: VideoProject = {
          ...modelSwitchProjRes.data,
          id: 'proj-hist-done-rename',
          name: '历史完成项目',
          status: 'done',
          modelId: 'veo_3_1_fast',
          finalVideoPath: clip8s,
        };
        await projectService.saveProject(histDone, false);
        const renamedHistRes = await apiFetch<VideoProject>('/api/projects/proj-hist-done-rename', {
          method: 'PATCH',
          body: JSON.stringify({ name: '历史完成项目（已改名）' }),
        });
        expect(renamedHistRes.status).toBe(200);
        expect(renamedHistRes.data.name).toBe('历史完成项目（已改名）');
        expect(renamedHistRes.data.modelId).toBe('veo_3_1_fast');

        // Scenario F: Korean Ultra `appliedDurationSec=4` on 3s segment (delivering 4s clip while modelSpec is fixed-8s) passes QC cleanly!
        const clip4s = path.join(rootDir, 'clip_4s.mp4');
        await generateSyntheticMp4(clip4s, 4.0, 'green', 480);
        const kr4ProjRes = await apiFetch<VideoProject>('/api/projects', {
          method: 'POST',
          body: JSON.stringify({
            name: '韩语Ultra4秒档位QC兼容测试',
            languageId: 'en',
            rawScript: 'Short hi',
            platform: 'flow',
            modelId: 'omni_1_2_flash',
            autoGenerateSubtitles: false,
          }),
        });
        expect(kr4ProjRes.status).toBe(201);
        expect(kr4ProjRes.data.segments[0]?.targetDurationSec).toBe(3);
        mockFlowExec = async (input) => {
          const dl = path.join(rootDir, `dl_kr4_${Date.now()}.mp4`);
          await copyFile(clip4s, dl);
          return {
            ok: true,
            email: 'pro-live@example.com',
            creditsBefore: 261,
            creditsAfter: 261,
            mediaId: `mid_kr4_${Date.now()}`,
            downloadUrl: `https://flow-content.google/video/kr4_${Date.now()}.mp4`,
            downloadedFilePath: dl,
            actualModelId: 'veo_3_1_lite_low_priority',
            appliedDurationSec: 4,
          };
        };
        await apiFetch('/api/pipeline/start', {
          method: 'POST',
          body: JSON.stringify({ projectIds: [kr4ProjRes.data.id] }),
        });
        await waitForCondition(() => {
          const p = projectService.getProject(kr4ProjRes.data.id);
          return p?.status === 'done' && !orchestrator.getPipelineStatus().running;
        }, 15_000);
        const finishedKr4 = projectService.getProject(kr4ProjRes.data.id)!;
        expect(finishedKr4.status).toBe('done');
        expect(finishedKr4.segments[0]?.status).toBe('ready');
      } finally {
        await extUltra.close().catch(() => undefined);
        await extPro.close().catch(() => undefined);
      }
    }, 45_000);
  });
});
