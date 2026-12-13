import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { StudioEventHub } from '../../src/application/event-hub.js';
import {
  PipelineOrchestrator,
  type OrchestratorAutomationDriver,
  type OrchestratorDriverInput,
  type OrchestratorDriverResult,
} from '../../src/application/pipeline-orchestrator.js';
import { ProjectService } from '../../src/application/project-service.js';
import {
  SubtitleStudioService,
  type UtilityProcessForkFn,
  type UtilityProcessLike,
} from '../../src/application/subtitle-studio-service.js';
import {
  IMMEDIATE_SPEECH_CUE_ZH,
  QA_RETRY_PACING_CUE_ZH,
} from '../../src/domain/prompt-renderer.js';
import { WsGateway } from '../../src/infrastructure/bridge/ws-gateway.js';
import { AudioStreamServer } from '../../src/infrastructure/media/audio-stream-server.js';
import {
  ComponentManager,
  type OfficialModelSpec,
} from '../../src/infrastructure/media/component-manager.js';
import { PersistenceClient } from '../../src/infrastructure/persistence/persistence-client.js';
import { resolveFfmpegPath } from '../../src/infrastructure/subtitle/ffmpeg-audio.js';
import { StudioHttpApiServer } from '../../src/server/http-api.js';
import {
  getSegmentStatusMeta,
  resolveSegmentBrowserBadge,
} from '../../src/renderer/lib/format.js';
import type {
  BatchStartResponse,
  StudioSnapshot,
} from '../../src/shared/api-contract.js';
import { BRIDGE_WS_PATH, SSE_EVENTS } from '../../src/shared/ipc-channels.js';
import {
  DEFAULT_PLATFORM_MODEL_SPECS,
  normalizeModelSpecPricing,
  type PlatformId,
} from '../../src/shared/platform-models.js';
import {
  createDefaultBrowserServices,
  DEFAULT_STUDIO_SETTINGS,
  StudioSettingsSchema,
  VideoProjectSchema,
  type BatchWorkflowStatus,
  type BrowserWorkerState,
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

function runFfmpegArgs(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const ffmpegBin = resolveFfmpegPath();
    const child = spawn(ffmpegBin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg failed (${String(code)}): ${stderr}`));
    });
  });
}

function generateSyntheticMp4(
  outputPath: string,
  opts: { durationSec: number; color: string; freqHz?: number; silent?: boolean },
): Promise<void> {
  const audioInput = opts.silent
    ? `anullsrc=r=48000:cl=stereo:d=${opts.durationSec}`
    : `sine=frequency=${opts.freqHz ?? 440}:sample_rate=48000:duration=${opts.durationSec}`;
  return runFfmpegArgs([
    '-nostdin',
    '-y',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    `color=c=${opts.color}:s=320x240:r=30:d=${opts.durationSec}`,
    '-f',
    'lavfi',
    '-i',
    audioInput,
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
  ]);
}

function generateSpeechWindowMp4(
  outputPath: string,
  opts: {
    leadingSilenceSec: number;
    toneSec: number;
    trailingSilenceSec: number;
    color: string;
    freqHz: number;
  },
): Promise<void> {
  const totalSec = opts.leadingSilenceSec + opts.toneSec + opts.trailingSilenceSec;
  return runFfmpegArgs([
    '-nostdin',
    '-y',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    `color=c=${opts.color}:s=320x240:r=30:d=${totalSec}`,
    '-f',
    'lavfi',
    '-i',
    `anullsrc=r=48000:cl=stereo:d=${opts.leadingSilenceSec}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=${opts.freqHz}:sample_rate=48000:duration=${opts.toneSec}`,
    '-f',
    'lavfi',
    '-i',
    `anullsrc=r=48000:cl=stereo:d=${opts.trailingSilenceSec}`,
    '-filter_complex',
    '[1:a][2:a][3:a]concat=n=3:v=0:a=1[a]',
    '-map',
    '0:v',
    '-map',
    '[a]',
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
  ]);
}

interface MockExtensionConnection {
  ws: WebSocket;
  clientId: string;
  close(): Promise<void>;
}

async function connectMockExtension(params: {
  port: number;
  clientId: string;
  pageMode: PlatformId;
  email: string;
  tabId: number;
  pageUrl?: string;
  capabilities?: string[];
  onCommand?: (
    command: string,
    payload: Record<string, unknown>,
    ws: WebSocket,
  ) => unknown | Promise<unknown>;
}): Promise<MockExtensionConnection> {
  const url = `ws://127.0.0.1:${params.port}${BRIDGE_WS_PATH}`;
  const ws = new WebSocket(url);
  let hbTimer: ReturnType<typeof setInterval> | null = null;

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
          extensionVersion: params.capabilities ? '1.2.4' : '1.0.0',
          capabilities: params.capabilities ?? [],
          pageMode: params.pageMode,
          pageUrl: params.pageUrl ?? 'https://labs.google/fx/tools/flow/project/test-qa',
          tabId: params.tabId,
          email: params.email,
          attachedTabIds: [],
          tempTabIds: [],
          tabs: [],
        }),
      );
    });
    ws.on('message', (raw) => {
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
                pageMode: params.pageMode,
                tabId: params.tabId,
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
            pageMode: params.pageMode,
            tabId: params.tabId,
            email: params.email,
          }),
        );
        return;
      }
      if (msg['type'] === 'command') {
        const requestId = String(msg['requestId'] ?? '');
        const command = String(msg['command'] ?? '');
        const payload = (msg['payload'] ?? {}) as Record<string, unknown>;
        if (params.onCommand) {
          void Promise.resolve(params.onCommand(command, payload, ws))
            .then((data) => {
              ws.send(JSON.stringify({ type: 'response', requestId, ok: true, data: data ?? {} }));
            })
            .catch((err) => {
              ws.send(
                JSON.stringify({
                  type: 'response',
                  requestId,
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                }),
              );
            });
          return;
        }
        ws.send(JSON.stringify({ type: 'response', requestId, ok: true, data: {} }));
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

describe('M5: Persistence, Isolated ONNX QA, Speech QA Retry, Layer 3.5 Claim & R4 Batch Workflow', () => {
  let rootDir: string;
  let modelsDir: string;
  let silentClip: string;
  let healthyClipA: string;
  let healthyClipB: string;
  let truncatedShortClip: string;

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

  const STUB_SILERO_BUF = Buffer.from('stub-silero-vad-onnx');
  const STUB_MMS_BUF = Buffer.from('stub-mms-fa-int8-onnx');
  const STUB_VOCAB_BUF = Buffer.from('{"a":1}');
  const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

  const testModelSpecs: OfficialModelSpec[] = [
    {
      key: 'mmsModel',
      label: 'MMS-FA INT8',
      relativePath: path.join('mms-fa', 'model_int8.onnx'),
      candidateRelativePaths: [path.join('mms-fa', 'model_int8.onnx')],
      sizeBytes: STUB_MMS_BUF.byteLength,
      sha256: sha256(STUB_MMS_BUF),
      officialUrl: 'https://huggingface.co/onnx-community/mms-300m-1130-forced-aligner-ONNX/resolve/main/onnx/model_int8.onnx',
    },
    {
      key: 'mmsVocab',
      label: 'MMS-FA Vocab',
      relativePath: path.join('mms-fa', 'vocab.json'),
      candidateRelativePaths: [path.join('mms-fa', 'vocab.json')],
      sizeBytes: STUB_VOCAB_BUF.byteLength,
      sha256: sha256(STUB_VOCAB_BUF),
      officialUrl: 'https://huggingface.co/onnx-community/mms-300m-1130-forced-aligner-ONNX/resolve/main/vocab.json',
    },
    {
      key: 'sileroVad',
      label: 'Silero VAD',
      relativePath: path.join('silero-vad', 'model.onnx'),
      candidateRelativePaths: [path.join('silero-vad', 'model.onnx')],
      sizeBytes: STUB_SILERO_BUF.byteLength,
      sha256: sha256(STUB_SILERO_BUF),
      officialUrl: 'https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx',
    },
  ];

  const mockExtensions: MockExtensionConnection[] = [];
  const recordedSegmentEvents: Array<{ projectId: string; segment: VideoSegment }> = [];
  const recordedBatchEvents: BatchWorkflowStatus[] = [];
  const mockProbeByClient = new Map<
    string,
    { email: string; creditsBalance: number; flowPlanTier?: 'free' | 'pro' | 'ultra' | 'unknown' }
  >();

  let flowGenerateBehavior: (
    input: OrchestratorDriverInput,
  ) => Promise<OrchestratorDriverResult>;
  let mockAlignHandler: (msg: Record<string, unknown>) => Record<string, unknown> = (msg) => ({
    type: 'result',
    requestId: msg['requestId'],
    cues: [
      {
        id: 'cue-1',
        index: 1,
        startMs: 120,
        endMs: 2800,
        text: 'မင်္ဂလာပါ ခင်ဗျာ။',
        confidence: 0.91,
      },
    ],
    diagnostics: [],
    durationMs: 3000,
    peaks: [0.2, 0.8, 0.4],
    vadIslands: [{ startMs: 150, endMs: 2700 }],
    previewWavPath: null,
    elapsedMs: 12,
    activeExecutionProvider: 'cpu',
    executionProvider: 'cpu',
    fallbackReason: null,
  });
  let mockVadHandler: (msg: Record<string, unknown>) => Record<string, unknown> = (msg) => ({
    type: 'vadResult',
    requestId: msg['requestId'],
    vadIslands: [{ startMs: 150, endMs: 5600 }],
  });

  const apiFetch = async <T = unknown>(
    route: string,
    init: RequestInit = {},
  ): Promise<{ status: number; data: T }> => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${authToken}`);
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const resp = await fetch(`${baseUrl}${route}`, { ...init, headers });
    const text = await resp.text();
    const data = text ? (JSON.parse(text) as T) : (undefined as T);
    return { status: resp.status, data };
  };

  beforeAll(async () => {
    rootDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-qa-batch-'));
    modelsDir = path.join(rootDir, 'models');
    const fixturesDir = path.join(rootDir, 'fixtures');
    await mkdir(fixturesDir, { recursive: true });
    await mkdir(path.join(modelsDir, 'silero-vad'), { recursive: true });
    await mkdir(path.join(modelsDir, 'mms-fa'), { recursive: true });

    silentClip = path.join(fixturesDir, 'silent-6s.mp4');
    healthyClipA = path.join(fixturesDir, 'healthy-a.mp4');
    healthyClipB = path.join(fixturesDir, 'healthy-b.mp4');
    truncatedShortClip = path.join(fixturesDir, 'truncated-6s.mp4');

    await Promise.all([
      generateSyntheticMp4(silentClip, { durationSec: 6, color: 'black', silent: true }),
      generateSpeechWindowMp4(healthyClipA, {
        leadingSilenceSec: 0.4,
        toneSec: 6.2,
        trailingSilenceSec: 1.4,
        color: 'blue',
        freqHz: 440,
      }),
      generateSpeechWindowMp4(healthyClipB, {
        leadingSilenceSec: 0.5,
        toneSec: 6.0,
        trailingSilenceSec: 1.5,
        color: 'green',
        freqHz: 554,
      }),
      generateSpeechWindowMp4(truncatedShortClip, {
        leadingSilenceSec: 3.8,
        toneSec: 4.2,
        trailingSilenceSec: 0.0,
        color: 'red',
        freqHz: 660,
      }),
    ]);

    const dbPath = path.join(rootDir, 'studio.sqlite');
    persistence = await PersistenceClient.open({ dbPath, inProcess: true });
    eventHub = new StudioEventHub();
    eventHub.onEvent((eventName, payload) => {
      if (eventName === SSE_EVENTS.segmentUpdated) {
        recordedSegmentEvents.push(payload as { projectId: string; segment: VideoSegment });
      } else if (eventName === SSE_EVENTS.batchStatus) {
        recordedBatchEvents.push(payload as BatchWorkflowStatus);
      }
    });

    componentManager = new ComponentManager({
      modelsDir,
      runtimeDir: path.join(rootDir, 'runtime'),
      legacyModelsDirs: [],
      searchSystemPath: true,
      modelSpecs: testModelSpecs,
    });
    audioServer = new AudioStreamServer();
    await audioServer.ensureStarted();

    projectService = new ProjectService({
      persistence,
      eventHub,
      assetCacheRootDir: path.join(rootDir, 'assets'),
      getFfmpegPath: async () => (await componentManager.resolvePaths()).ffmpegPath,
    });
    await projectService.initialize();

    const mockUtilityFork: UtilityProcessForkFn = () => {
      const msgListeners: Array<(msg: unknown) => void> = [];
      const exitListeners: Array<(code: number) => void> = [];
      const proc: UtilityProcessLike = {
        postMessage(rawMsg: unknown) {
          const msg = rawMsg as Record<string, unknown>;
          queueMicrotask(() => {
            if (msg['type'] === 'vad') {
              const reply = mockVadHandler(msg);
              for (const fn of msgListeners) fn(reply);
            } else if (msg['type'] === 'align') {
              const reply = mockAlignHandler(msg);
              for (const fn of msgListeners) fn(reply);
            } else if (msg['type'] === 'dispose') {
              for (const fn of msgListeners) fn({ type: 'disposed' });
              for (const fn of exitListeners) fn(0);
            }
          });
        },
        kill() {
          for (const fn of exitListeners) fn(0);
          return true;
        },
        on(event, listener) {
          if (event === 'message') msgListeners.push(listener as (msg: unknown) => void);
          if (event === 'exit') exitListeners.push(listener as (code: number) => void);
          return proc;
        },
        once(event, listener) {
          if (event === 'exit') exitListeners.push(listener as (code: number) => void);
          return proc;
        },
      };
      return proc;
    };

    subtitleStudioService = new SubtitleStudioService({
      persistence,
      componentManager,
      audioServer,
      previewCacheDir: path.join(rootDir, 'preview'),
      utilityProcessFork: mockUtilityFork,
      getDefaultLanguageId: () => projectService.getSettings().defaultLanguageId,
      getSettings: () => projectService.getSettings(),
    });

    wsGateway = new WsGateway({ port: 0, host: '127.0.0.1' });
    const wsAddr = await wsGateway.start();
    bridgePort = wsAddr.port;

    flowGenerateBehavior = async (input) => {
      const dlDir = path.join(rootDir, 'dl');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `${input.segmentId}_${Date.now()}.mp4`);
      await copyFile(input.segmentIndex % 2 === 0 ? healthyClipA : healthyClipB, dlFile);
      return {
        ok: true,
        email: 'qa-worker@example.com',
        creditsBefore: 200,
        creditsAfter: 176,
        mediaId: `mid_${input.segmentId}_${Date.now()}`,
        downloadUrl: `https://flow-content.google/video/${input.segmentId}_${Date.now()}.mp4`,
        downloadedFilePath: dlFile,
      };
    };

    const mockDriver: OrchestratorAutomationDriver = {
      platform: 'flow',
      probeAccount: async (clientId) =>
        mockProbeByClient.get(clientId) ?? { email: 'qa-worker@example.com', creditsBalance: 200 },
      generate: (input) => flowGenerateBehavior(input),
    };

    orchestrator = new PipelineOrchestrator({
      projectService,
      subtitleStudioService,
      wsGateway,
      componentManager,
      persistence,
      eventHub,
      defaultOutputRootDir: path.join(rootDir, 'outputs'),
      tempDir: path.join(rootDir, 'tmp'),
      driverFactory: () => mockDriver,
      watchdogIntervalMs: 120,
    });

    projectService.setSnapshotProviders({
      getBrowsers: () => orchestrator.getBrowsers(),
      getPipelineStatus: () => orchestrator.getPipelineStatus(),
      getBatchStatus: () => orchestrator.getBatchStatus(),
      getCalibrationSuggestions: () => orchestrator.getCalibrationSuggestions(),
      listSubtitleRows: () => subtitleStudioService.listRows(),
      getComponentsStatus: () => componentManager.getStatus(),
    });

    const sharedHttpServer = http.createServer();
    authToken = 'm5-qa-batch-token';
    httpApi = new StudioHttpApiServer({
      server: sharedHttpServer,
      port: 0,
      authToken,
      projectService,
      orchestrator,
      subtitleStudioService,
      componentManager,
      eventHub,
    });
    const addr = await httpApi.start();
    baseUrl = addr.baseUrl;
  }, 60_000);

  afterAll(async () => {
    for (const ext of mockExtensions) {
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

  it('persists rejected media claims, deserializes legacy SQLite rows cleanly, and merges partial speechQa settings', async () => {
    // 1. Persistence 'rejected' claim roundtrip
    await persistence.upsertMediaClaims([
      {
        email: 'qa@example.com',
        pageKey: 'project:p1',
        mediaToken: 'tok_baseline',
        segmentId: null,
        projectId: null,
        kind: 'baseline',
        createdAt: 1000,
      },
      {
        email: 'qa@example.com',
        pageKey: 'project:p1',
        mediaToken: 'tok_rejected',
        segmentId: 'seg-1',
        projectId: 'proj-1',
        kind: 'rejected',
        createdAt: 2000,
      },
    ]);
    await persistence.upsertMediaClaims([{
      email: 'qa@example.com', pageKey: 'project:p1', mediaToken: 'tok_rejected',
      segmentId: null, projectId: null, kind: 'baseline', createdAt: 3000,
    }]);
    const claims = await persistence.listMediaClaims('qa@example.com', 'project:p1');
    expect(claims.find((c) => c.mediaToken === 'tok_rejected')?.kind).toBe('rejected');

    // 2. Legacy settings & project deserialization without M1 additive fields
    const legacySettings = { ...DEFAULT_STUDIO_SETTINGS } as Record<string, unknown>;
    delete legacySettings['speechQa'];
    delete legacySettings['promptImmediateSpeechEnabled'];
    const parsedSettings = StudioSettingsSchema.safeParse(legacySettings);
    expect(parsedSettings.success).toBe(true);

    const legacyProj = {
      id: 'legacy-m5',
      orderIndex: 0,
      name: 'Legacy Project',
      sourceType: 'manual',
      languageId: 'my',
      rawScript: 'မင်္ဂလာပါ',
      maxSyllablesPerSegment: 38,
      syllablesPerSec: 4.5,
      templateId: 'tpl_my_general',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      resolution: '720p',
      aspectRatio: '9:16',
      outputsPerPrompt: 1,
      useEndFrames: false,
      autoGenerateSubtitles: true,
      selected: true,
      status: 'ready',
      estimatedTotalDurationSec: 4,
      estimatedTotalCredits: 12,
      outputDir: null,
      finalVideoPath: null,
      finalVideoDurationMs: null,
      concatModeUsed: null,
      finalSrtPath: null,
      finalCueCount: null,
      error: null,
      assets: [],
      segments: [
        {
          id: 'legacy-seg-0',
          projectId: 'legacy-m5',
          segmentIndex: 0,
          segmentText: 'မင်္ဂလာပါ',
          syllableCount: 4,
          targetDurationSec: 4,
          estimatedCredits: 12,
          renderedPrompt: 'x',
          customPromptOverride: null,
          startAssetId: null,
          endAssetId: null,
          status: 'ready',
          progress: 100,
          assignedClientId: null,
          assignedEmail: null,
          assignedPlatform: 'flow',
          mediaId: null,
          videoPath: null,
          actualDurationMs: 4000,
          failoverNote: null,
          error: null,
          retryCount: 0,
          updatedAt: 1000,
        },
      ],
      createdAt: 1000,
      updatedAt: 1000,
    };
    const parsedProj = VideoProjectSchema.safeParse(legacyProj);
    expect(parsedProj.success).toBe(true);

    // 3. Partial speechQa patch merges without dropping sibling fields
    const patched = await projectService.patchSettings({
      speechQa: { maxQaRetries: 2 },
    });
    expect(patched.speechQa.maxQaRetries).toBe(1);
    expect(patched.speechQa.enabled).toBe(true);
    expect(patched.speechQa.minSpeechCoverageRatio).toBe(0.58);

    // Restore default maxQaRetries: 1 for following tests
    await projectService.patchSettings({ speechQa: { maxQaRetries: 1 } });

    // 4. Verify real SQLite row compatibility using a legacy DB snapshot
    const legacyDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-m5-legacydb-'));
    try {
      const legacyDbPath = path.join(legacyDir, 'studio.sqlite');
      const initP = await PersistenceClient.open({ dbPath: legacyDbPath, inProcess: true });
      await initP.close();
      const rawDb = new DatabaseSync(legacyDbPath);
      rawDb
        .prepare('INSERT INTO video_projects (id, order_index, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('legacy-m5', 0, JSON.stringify(legacyProj), 1000, 1000);
      rawDb.close();
      const reopened = await PersistenceClient.open({ dbPath: legacyDbPath, inProcess: true });
      const loaded = await reopened.listProjects();
      expect(loaded).toHaveLength(1);
      expect(loaded[0]?.id).toBe('legacy-m5');
      await reopened.close();
    } finally {
      await rm(legacyDir, { recursive: true, force: true });
    }
  });

  it('SubtitleStudioService.inspectSpeechSignals falls back cleanly without models and uses UtilityProcess VAD/MMS when models exist', async () => {
    // 1. Without ONNX model files present -> graceful fallback
    const missingRes = await subtitleStudioService.inspectSpeechSignals(
      healthyClipA,
      'မင်္ဂလာပါ ခင်ဗျာ။',
      'my',
    );
    expect(missingRes.hasVad).toBe(false);
    expect(missingRes.vadSpeechMs).toBeNull();
    expect(missingRes.alignmentConfidence).toBeNull();

    // 2. Create stub ONNX model files so ComponentManager reports them present, and verify utilityProcess routing
    await writeFile(path.join(modelsDir, 'silero-vad', 'model.onnx'), STUB_SILERO_BUF);
    await writeFile(path.join(modelsDir, 'mms-fa', 'model_int8.onnx'), STUB_MMS_BUF);
    await writeFile(path.join(modelsDir, 'mms-fa', 'vocab.json'), STUB_VOCAB_BUF);

    mockVadHandler = (msg) => ({
      type: 'vadResult',
      requestId: msg['requestId'],
      vadIslands: [
        { startMs: 400, endMs: 3200 },
        { startMs: 3400, endMs: 6500 },
      ],
    });
    mockAlignHandler = (msg) => ({
      type: 'result',
      requestId: msg['requestId'],
      cues: [
        { id: 'c1', index: 1, startMs: 400, endMs: 3200, text: 'line1', confidence: 0.9 },
        { id: 'c2', index: 2, startMs: 3400, endMs: 6500, text: 'line2', confidence: 0.86 },
      ],
      diagnostics: [],
      durationMs: 8000,
      peaks: [],
      vadIslands: [
        { startMs: 400, endMs: 3200 },
        { startMs: 3400, endMs: 6500 },
      ],
      previewWavPath: null,
      elapsedMs: 10,
      activeExecutionProvider: 'cpu',
      executionProvider: 'cpu',
      fallbackReason: null,
    });

    const withModels = await subtitleStudioService.inspectSpeechSignals(
      healthyClipA,
      'မင်္ဂလာပါ ခင်ဗျာ။ နေကောင်းပါသလား။',
      'my',
      { autoUseMmsVerify: true },
    );
    expect(withModels.hasVad).toBe(true);
    expect(withModels.vadSpeechMs).toBe(5900);
    expect(withModels.lastVadSpeechEndMs).toBe(6500);
    expect(withModels.alignmentConfidence).toBeCloseTo(0.88, 2);
    expect(withModels.unalignedTrailingRatio).toBe(0);

    // Non-Burmese or autoUseMmsVerify=false skips MMS aligner
    const vadOnly = await subtitleStudioService.inspectSpeechSignals(
      healthyClipA,
      'Hello world voiceover line',
      'en',
      { autoUseMmsVerify: true },
    );
    expect(vadOnly.hasVad).toBe(true);
    expect(vadOnly.alignmentConfidence).toBeNull();
  });

  it('times out a missing subtitle response and retains the merged project video', async () => {
    const before = mockAlignHandler;
    const project = await projectService.createProject({
      name: 'Timed subtitle fixture', languageId: 'my', rawScript: 'မင်္ဂလာပါ', platform: 'flow',
      modelId: 'omni_1_2_flash', autoGenerateSubtitles: true,
    });
    const segment = project.segments[0]!;
    await projectService.saveProject({ ...project, status: 'done', finalVideoPath: healthyClipA,
      finalVideoDurationMs: 8000, selected: false,
      segments: [{ ...segment, status: 'ready', videoPath: healthyClipA, actualDurationMs: 8000 }],
      concatAnchors: [{ startMs: 0, endMs: 8000, text: segment.segmentText,
        segmentIndex: 0, segmentId: segment.id }] });
    const controller = new AbortController();
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms =>
      ms === 120_000 ? controller.signal : originalTimeout(ms));
    try {
      mockAlignHandler = () => { controller.abort(); return { type: 'progress', requestId: 'ignored' }; };
      await expect(orchestrator.alignProjectSubtitles(project.id, { auto: true })).rejects.toThrow('字幕对齐超时');
      expect(projectService.getProject(project.id)).toMatchObject({ status: 'done', finalVideoPath: healthyClipA });
      expect(projectService.getProject(project.id)?.error).toContain('字幕未完成');
    } finally {
      spy.mockRestore();
      mockAlignHandler = before;
    }
  });

  it.each(['vad', 'align'])('releases a stuck %s analysis without a worker acknowledgement', async stage => {
    const vad = mockVadHandler;
    const align = mockAlignHandler;
    let reached = false;
    const stall = () => { reached = true; return { type: 'progress', requestId: 'unmatched' }; };
    if (stage === 'vad') mockVadHandler = stall;
    else mockAlignHandler = stall;
    const controller = new AbortController();
    try {
      const inspection = subtitleStudioService.inspectSpeechSignals(healthyClipA, 'မင်္ဂလာပါ', 'my',
        { signal: controller.signal, autoUseMmsVerify: true });
      await waitForCondition(() => reached, 2000);
      controller.abort();
      const result = await inspection;
      expect(result.alignmentConfidence).toBeNull();
      expect(result.hasVad).toBe(stage === 'align');
    } finally {
      mockVadHandler = vad;
      mockAlignHandler = align;
    }
  });

  it('triggers bounded speech QA retry with rejected claim recording, archived clips, duration compensation, and pacing cue', async () => {
    // Ensure models exist for VAD/MMS inspection
    await writeFile(path.join(modelsDir, 'silero-vad', 'model.onnx'), STUB_SILERO_BUF);
    await writeFile(path.join(modelsDir, 'mms-fa', 'model_int8.onnx'), STUB_MMS_BUF);
    await writeFile(path.join(modelsDir, 'mms-fa', 'vocab.json'), STUB_VOCAB_BUF);
    mockProbeByClient.set('cli-qa-retry', { email: 'qa-worker@example.com', creditsBalance: 200 });

    const ext = await connectMockExtension({
      port: bridgePort,
      clientId: 'cli-qa-retry',
      pageMode: 'flow',
      email: 'qa-worker@example.com',
      tabId: 101,
    });
    mockExtensions.push(ext);
    await waitForCondition(() => orchestrator.getBrowsers().length >= 1);

    // 30-syllable Burmese line -> 8s target on omni_1_2_flash
    const burmese30Syl =
      'ဒီနေ့ ကျွန်တော်တို့ အားလုံး အတူတကွ ပျော်ရွှင်စွာ တွေ့ဆုံခွင့် ရတဲ့အတွက် အထူးပဲ ဝမ်းမြောက်မိပါတယ် ခင်ဗျာ။';
    const created = await projectService.createProject({
      name: 'QA Retry Project',
      languageId: 'my',
      rawScript: burmese30Syl,
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });
    const segId = created.segments[0]!.id;
    expect(created.segments[0]!.targetDurationSec).toBe(8);
    expect(created.segments[0]!.renderedPrompt).toContain(IMMEDIATE_SPEECH_CUE_ZH);

    // Attempt 1 returns truncated 6s clip with low VAD + low MMS confidence -> QA fails & retries at 10s
    // Attempt 2 receives QA_RETRY_PACING_CUE_ZH + durationSec=10 and returns healthy 8s clip
    let attempt = 0;
    const seenPrompts: string[] = [];
    const seenDurations: number[] = [];
    flowGenerateBehavior = async (input) => {
      attempt += 1;
      seenPrompts.push(input.renderedPrompt);
      seenDurations.push(input.durationSec);
      const dlDir = path.join(rootDir, 'dl');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `qa_attempt_${attempt}_${input.segmentId}.mp4`);

      if (attempt === 1) {
        mockVadHandler = (msg) => ({
          type: 'vadResult',
          requestId: msg['requestId'],
          vadIslands: [{ startMs: 3800, endMs: 7980 }],
        });
        mockAlignHandler = (msg) => ({
          type: 'result',
          requestId: msg['requestId'],
          cues: [{ id: 'c1', index: 1, startMs: 3800, endMs: 7980, text: 't', confidence: 0.35 }],
          diagnostics: [],
          durationMs: 8000,
          peaks: [],
          vadIslands: [{ startMs: 3800, endMs: 7980 }],
          previewWavPath: null,
          elapsedMs: 5,
          activeExecutionProvider: 'cpu',
          executionProvider: 'cpu',
          fallbackReason: null,
        });
        await copyFile(truncatedShortClip, dlFile);
        return {
          ok: true,
          email: 'qa-worker@example.com',
          creditsBefore: 200,
          creditsAfter: 176,
          mediaId: 'mid_rejected_attempt_1',
          downloadUrl: 'https://flow-content.google/video/rejected_attempt_1.mp4',
          downloadedFilePath: dlFile,
        };
      }

      mockVadHandler = (msg) => ({
        type: 'vadResult',
        requestId: msg['requestId'],
        vadIslands: [{ startMs: 400, endMs: 6600 }],
      });
      mockAlignHandler = (msg) => ({
        type: 'result',
        requestId: msg['requestId'],
        cues: [{ id: 'c1', index: 1, startMs: 400, endMs: 6600, text: 't', confidence: 0.9 }],
        diagnostics: [],
        durationMs: 8000,
        peaks: [],
        vadIslands: [{ startMs: 400, endMs: 6600 }],
        previewWavPath: null,
        elapsedMs: 5,
        activeExecutionProvider: 'cpu',
        executionProvider: 'cpu',
        fallbackReason: null,
      });
      await copyFile(healthyClipA, dlFile);
      return {
        ok: true,
        email: 'qa-worker@example.com',
        creditsBefore: 176,
        creditsAfter: 146,
        mediaId: 'mid_healthy_attempt_2',
        downloadUrl: 'https://flow-content.google/video/healthy_attempt_2.mp4',
        downloadedFilePath: dlFile,
      };
    };

    recordedSegmentEvents.length = 0;
    await orchestrator.start([created.id]);

    await waitForCondition(() => {
      const p = projectService.getProject(created.id);
      return Boolean(p && p.status === 'done' && p.segments[0]?.status === 'ready');
    });

    expect(attempt).toBe(2);
    expect(seenDurations).toEqual([8, 9]);
    expect(seenPrompts[0]).toContain(IMMEDIATE_SPEECH_CUE_ZH);
    expect(seenPrompts[0]).not.toContain(QA_RETRY_PACING_CUE_ZH);
    expect(seenPrompts[1]).toContain(QA_RETRY_PACING_CUE_ZH);

    // Check segmentUpdated emitted retrying state during retry
    const retryEvt = recordedSegmentEvents.find(
      (e) => e.segment.id === segId && e.segment.speechQaStatus === 'retrying',
    );
    expect(retryEvt).toBeTruthy();
    expect(retryEvt?.segment.qaRetryCount).toBe(1);

    // Final segment passed QA
    const finalProj = projectService.getProject(created.id)!;
    expect(finalProj.segments[0]?.qaRetryCount).toBe(1);
    expect(finalProj.segments[0]?.speechQaStatus).toBe('passed');
    expect(finalProj.segments[0]?.speechQaReport?.passed).toBe(true);

    // Bug 2 fix: ledger credits settled accurately for cli-qa-retry
    const qaBrowser = orchestrator.getBrowsers().find((b) => b.clientId === 'cli-qa-retry');
    expect(qaBrowser?.creditsBalance).toBe(146);

    // Rejected media token recorded in persistence
    const claims = await persistence.listMediaClaims('qa-worker@example.com', 'project:test-qa');
    expect(claims.find((c) => c.mediaToken === 'mid_rejected_attempt_1')?.kind).toBe('rejected');

    // Reopen the persisted intermediate state as if the application stopped during a retry.
    const isolated = await PersistenceClient.open({ dbPath: path.join(rootDir, 'retry-restart.sqlite'), inProcess: true });
    try {
      const restored = new ProjectService({ persistence: isolated, eventHub: new StudioEventHub(),
        assetCacheRootDir: path.join(rootDir, 'isolated-assets') });
      const interrupted = { ...retryEvt!.segment, status: 'claimed' as const };
      expect(existsSync(interrupted.qaFallback!.videoPath)).toBe(true);
      await isolated.upsertProject({ ...created, status: 'running', segments: [interrupted] });
      await restored.initialize();
      const recovered = restored.getProject(created.id)!;
      expect(recovered.status).not.toBe('running');
      expect(recovered.segments[0]).toMatchObject({
        status: 'ready', progress: 100, speechQaStatus: 'failed', qaFallback: null,
        videoPath: interrupted.qaFallback!.videoPath, mediaId: 'mid_rejected_attempt_1',
        targetDurationSec: 8, error: null,
      });
      // A failed optional render cannot replace the first valid video with a duplicate.
      await restored.saveProject({ ...created, segments: [interrupted] });
      const failed = await restored.updateSegmentState(created.id, segId, seg =>
        ({ ...seg, status: 'needs_check', error: 'duplicate', videoPath: healthyClipA }));
      expect(failed?.segment).toMatchObject({
        status: 'ready', speechQaStatus: 'failed', videoPath: interrupted.qaFallback!.videoPath,
      });
    } finally {
      await isolated.close();
    }

    // Prepare rerun resets QA state cleanly
    const rerunPrep = await projectService.prepareSegmentRerun(created.id, segId, {
      startImmediately: false,
    });
    expect(rerunPrep.segment.qaRetryCount).toBe(0);
    expect(rerunPrep.segment.speechQaStatus).toBe('pending');
    expect(rerunPrep.segment.speechQaReport).toBeNull();

    // Deselect so subsequent batch tests don't pick it up unintentionally
    await projectService.patchProject(created.id, { selected: false });
    await ext.close();
  });

  it('keeps a usable red clip on shortfall and after one unsuccessful speech retry', async () => {
    mockProbeByClient.set('cli-qa-guard', { email: 'qa-guard@example.com', creditsBalance: 29 });
    const ext = await connectMockExtension({
      port: bridgePort,
      clientId: 'cli-qa-guard',
      pageMode: 'flow',
      email: 'qa-guard@example.com',
      tabId: 102,
    });
    mockExtensions.push(ext);
    await waitForCondition(() => {
      const b = orchestrator.getBrowsers().find((w) => w.clientId === 'cli-qa-guard');
      return Boolean(b && b.creditsBalance === 29);
    });

    const burmese30Syl =
      'ဒီနေ့ ကျွန်တော်တို့ အားလုံး အတူတကွ ပျော်ရွှင်စွာ တွေ့ဆုံခွင့် ရတဲ့အတွက် အထူးပဲ ဝမ်းမြောက်မိပါတယ် ခင်ဗျာ။';

    const creditProj = await projectService.createProject({
      name: 'QA Credit Shortfall Project',
      languageId: 'my',
      rawScript: burmese30Syl,
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });

    let creditAttempt = 0;
    flowGenerateBehavior = async (input) => {
      creditAttempt += 1;
      const dlDir = path.join(rootDir, 'dl');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `credit_shortfall_${creditAttempt}.mp4`);
      await copyFile(silentClip, dlFile);
      mockVadHandler = (msg) => ({
        type: 'vadResult',
        requestId: msg['requestId'],
        vadIslands: [],
      });
      mockAlignHandler = (msg) => ({
        type: 'result',
        requestId: msg['requestId'],
        cues: [],
        diagnostics: [],
        durationMs: 6000,
        peaks: [],
        vadIslands: [],
        previewWavPath: null,
        elapsedMs: 5,
        activeExecutionProvider: 'cpu',
        executionProvider: 'cpu',
        fallbackReason: null,
      });
      return {
        ok: true,
        email: 'qa-guard@example.com',
        creditsBefore: 29,
        creditsAfter: 5,
        mediaId: 'mid_shortfall_1',
        downloadUrl: 'https://flow-content.google/video/shortfall_1.mp4',
        downloadedFilePath: dlFile,
      };
    };

    // Seed initial balance 29 via ledger so worker claims task (cost 24)
    orchestrator.ledger.updateBalance('qa-guard@example.com', 29);
    await orchestrator.start([creditProj.id]);
    await waitForCondition(() => {
      const p = projectService.getProject(creditProj.id);
      return Boolean(p && !orchestrator.getPipelineStatus().running && p.segments[0]?.status === 'ready');
    });

    expect(creditAttempt).toBe(1);
    const afterShortfall = projectService.getProject(creditProj.id)!;
    expect(afterShortfall.segments[0]?.status).toBe('ready');
    expect(afterShortfall.segments[0]?.speechQaStatus).toBe('failed');
    expect(afterShortfall.segments[0]?.error).toBeNull();
    expect(afterShortfall.segments[0]?.failoverNote).toContain('已保留原片');
    expect(afterShortfall.segments[0]?.qaFallback).toBeNull();
    expect(afterShortfall.segments[0]?.videoPath).toBeTruthy();
    expect(existsSync(afterShortfall.segments[0]!.videoPath!)).toBe(true);

    orchestrator.ledger.updateBalance('qa-guard@example.com', 500);
    const exhaustProj = await projectService.createProject({
      name: 'QA Exhausted Project',
      languageId: 'my',
      rawScript: burmese30Syl,
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });

    let exhaustAttempt = 0;
    const generatedPaths: string[] = [];
    flowGenerateBehavior = async (input) => {
      exhaustAttempt += 1;
      const dlDir = path.join(rootDir, 'dl');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `exhaust_${exhaustAttempt}_${input.segmentId}.mp4`);
      await copyFile(silentClip, dlFile);
      generatedPaths.push(dlFile);
      return {
        ok: true,
        email: 'qa-guard@example.com',
        creditsBefore: 500 - (exhaustAttempt - 1) * 24,
        creditsAfter: 500 - exhaustAttempt * 24,
        mediaId: `mid_exhaust_${exhaustAttempt}`,
        downloadUrl: `https://flow-content.google/video/exhaust_${exhaustAttempt}.mp4`,
        downloadedFilePath: dlFile,
      };
    };

    await orchestrator.start([exhaustProj.id]);
    await waitForCondition(() => {
      const p = projectService.getProject(exhaustProj.id);
      return Boolean(p && !orchestrator.getPipelineStatus().running && p.segments[0]?.status === 'ready');
    });

    expect(exhaustAttempt).toBe(2);
    const afterExhaust = projectService.getProject(exhaustProj.id)!;
    expect(afterExhaust.segments[0]?.qaRetryCount).toBe(1);
    expect(afterExhaust.segments[0]?.speechQaStatus).toBe('failed');
    expect(afterExhaust.segments[0]?.error).toBeNull();
    expect(afterExhaust.segments[0]?.failoverNote).toBeNull();

    const segOutPath = path.join(
      rootDir,
      'outputs',
      'QA Exhausted Project',
      'clips',
      `seg_001_${afterExhaust.segments[0]!.id}.mp4`,
    );
    expect(afterExhaust.segments[0]?.videoPath).toBe(segOutPath);
    expect(existsSync(segOutPath)).toBe(true);

    const claimSkipped = await orchestrator.claimBrowserClipsForProject(exhaustProj.id, {
      clientIds: ['cli-qa-guard'],
    });
    expect(claimSkipped.claimedCount).toBe(0);

    // Keep the active file until a replacement is downloaded.
    await orchestrator.rerunSegment(exhaustProj.id, afterExhaust.segments[0]!.id, {
      startImmediately: false,
    });
    expect(existsSync(segOutPath)).toBe(true);
    const files = await readdir(path.join(path.dirname(segOutPath), 'history'));
    expect(files.some(name => name.endsWith('.qa.mp4'))).toBe(true);
    const afterRerunPrep = projectService.getProject(exhaustProj.id)!;
    expect(afterRerunPrep.segments[0]?.status).toBe('pending');
    expect(afterRerunPrep.segments[0]?.videoPath).toBeNull();
    const rerunClaims = await persistence.listMediaClaims('qa-guard@example.com', 'project:test-qa');
    expect(rerunClaims.find((c) => c.mediaToken === 'mid_exhaust_2')?.kind).toBe('claimed');

    await projectService.patchProject(creditProj.id, { selected: false });
    await projectService.patchProject(exhaustProj.id, { selected: false });
    await ext.close();
  });

  it.each([false, true])('filters rejected claims and recovers the timed-out task (immediate=%s)', async (immediate) => {
    mockVadHandler = (msg) => ({
      type: 'vadResult',
      requestId: msg['requestId'],
      vadIslands: [{ startMs: 400, endMs: 6600 }],
    });
    const submittedAt = Date.now() - 2_000;
    const obsAt = Date.now();
    let scanTilesResponse: Array<Record<string, unknown>> = [];
    let scanCalled = 0;

    const proj = await projectService.createProject({
      name: 'Layer 3.5 Plumbing Project',
      languageId: 'en',
      rawScript: 'Unique layer three five test line',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });
    const segId = proj.segments[0]!.id;

    const key = immediate ? 'layer35-immediate' : 'layer35-recovered-new';
    // Seed baseline + rejected claim on project:p-layer35
    await persistence.upsertMediaClaims([
      {
        email: 'layer35@example.com',
        pageKey: 'project:p-layer35',
        mediaToken: '__baseline_recorded__',
        segmentId: null,
        projectId: null,
        kind: 'baseline',
        createdAt: submittedAt - 10_000,
      },
      {
        email: 'layer35@example.com',
        pageKey: 'project:p-layer35',
        mediaToken: 'https://flow-content.google/video/rejected-tile.mp4',
        segmentId: segId,
        projectId: proj.id,
        kind: 'rejected',
        createdAt: submittedAt - 1_000,
      },
    ]);

    const tabsMap = new Map([
      [
        778,
        {
          tabId: 778,
          url: 'https://labs.google/fx/tools/flow/project/p-layer35',
          title: 'Flow',
          active: true,
        },
      ],
    ]);

    const ext2 = await connectMockExtension({
      port: bridgePort,
      clientId: 'cli-layer35-b',
      pageMode: 'flow',
      email: 'layer35@example.com',
      tabId: 778,
      capabilities: ['tab-workers-v1', 'cdp-relay-v1'],
      onCommand: async (command, payload, ws) => {
        if (command === 'tabs.listAll') {
          return { tabs: Array.from(tabsMap.values()) };
        }
        if (command === 'tabWorker.ensure') {
          const tab = tabsMap.get(778)!;
          return {
            tabId: tab.tabId,
            url: tab.url,
            title: tab.title,
            workerKey: payload['workerKey'],
            workerVersion: '1.2.5',
            reused: true,
            created: false,
            loginRequired: false,
          };
        }
        if (command === 'tabWorker.call') {
          const method = String(payload['method'] ?? '');
          if (method === 'scanVideoTiles') {
            scanCalled += 1;
            return {
              ok: true,
              result: {
                url: 'https://labs.google/fx/tools/flow/project/p-layer35',
                errorTileCount: 0,
                gateError: false,
                tiles: scanTilesResponse,
              },
            };
          }
          return {
            ok: true,
            result: {
              email: 'layer35@example.com',
              creditsBalance: 100,
              url: 'https://labs.google/fx/tools/flow/project/p-layer35',
              planTier: 'pro',
              activeModelId: 'omni_1_2_flash',
              activeModelLabel: 'Omni 1.2 Flash',
              activeModelCost: 12,
              activeDurations: [4, 6, 8, 10],
              probedModels: [],
            },
          };
        }
        if (command === 'download.start') {
          const dlDir = path.join(rootDir, 'dl');
          await mkdir(dlDir, { recursive: true });
          const dlFile = path.join(dlDir, `layer35_claimed_${Date.now()}.mp4`);
          await copyFile(immediate ? healthyClipB : healthyClipA, dlFile);
          const corrId = String(payload['correlationId'] ?? '');
          setTimeout(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'download_event',
                  downloadId: 9201,
                  correlationId: corrId,
                  state: 'complete',
                  filename: dlFile,
                }),
              );
            }
          }, 25);
          return { downloadId: 9201 };
        }
        return {};
      },
    });
    mockExtensions.push(ext2);
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'cli-layer35-b', serviceId: 'flow', enabled: true }),
    });
    await waitForCondition(() => {
      const b = orchestrator.getBrowsers().find((w) => w.clientId === 'cli-layer35-b');
      return Boolean(b && b.services.flow.status === 'ready');
    });

    // Tile 0 is the rejected tile (matching promptAria!) -> MUST be skipped!
    // Tile 1 has mediaId: null + AI rewritten promptAria, matching (clientId, tabId, submittedAt, assetSignature) -> claimed via Layer 3.5!
    scanTilesResponse = [
      {
        index: 0,
        tileId: null,
        mediaId: null,
        asbToken: null,
        imgSrc: null,
        videoSrc: 'https://flow-content.google/video/rejected-tile.mp4',
        durationSec: 4,
        promptAria: 'Unique layer three five test line',
        hasProgress: false,
        hasError: false,
      },
      {
        index: 1,
        tileId: null,
        mediaId: null,
        asbToken: 'asb_' + key,
        imgSrc: null,
        videoSrc: 'https://flow-content.google/video/' + key + '.mp4',
        durationSec: 4,
        promptAria: 'AI rewritten generic English summary',
        hasProgress: false,
        hasError: false,
        clientId: 'cli-layer35-b',
        tabId: 778,
        observedAt: obsAt,
        completedAt: obsAt,
        assetSignature: 'img:ref_frame_1',
      },
    ];

    // Simulate submission telemetry followed by post-submit timeout (scanTilesResponse initially empty during immediate claim check)
    const savedTiles = scanTilesResponse;
    if (!immediate) scanTilesResponse = [];
    flowGenerateBehavior = async (input) => {
      input.onSubmissionTelemetry?.({
        email: 'layer35@example.com',
        pageUrl: 'https://labs.google/fx/tools/flow/project/p-layer35',
        assignedClientId: input.clientId,
        assignedTabId: input.tabId,
        submittedAt,
        assetSignature: 'img:ref_frame_1',
      });
      return {
        ok: false,
        email: 'layer35@example.com',
        creditsBefore: 100,
        creditsAfter: 100,
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: null,
        alreadySubmitted: true,
        assignedClientId: input.clientId,
        assignedTabId: input.tabId,
        submittedAt,
        assetSignature: 'img:ref_frame_1',
        error: 'Timed out polling',
      };
    };

    await orchestrator.start([proj.id]);
    await waitForCondition(() => !orchestrator.getPipelineStatus().running);
    if (!immediate) {
      expect(projectService.getProject(proj.id)?.segments[0]?.status).toBe('needs_check');
      scanTilesResponse = savedTiles;
      const claimRes = await orchestrator.claimBrowserClipsForProject(proj.id, {
        clientIds: ['cli-layer35-b'],
      });
      expect(claimRes.claimedCount).toBe(1);
    }
    expect(scanCalled).toBeGreaterThanOrEqual(1);
    const claimedSeg = projectService.getProject(proj.id)?.segments[0];
    expect(claimedSeg?.status).toBe('ready');
    expect(claimedSeg?.sourceUrlKey).toBe('video:' + key);

    await projectService.patchProject(proj.id, { selected: false });
    await ext2.close();
  });

  it('executes full R4 Batch Workflow (start, 409 guard, QA retry, concat, align, SRT export, warning isolation, locked/missing-model resilience, stop, snapshot)', async () => {
    await writeFile(path.join(modelsDir, 'silero-vad', 'model.onnx'), STUB_SILERO_BUF);
    await writeFile(path.join(modelsDir, 'mms-fa', 'model_int8.onnx'), STUB_MMS_BUF);
    await writeFile(path.join(modelsDir, 'mms-fa', 'vocab.json'), STUB_VOCAB_BUF);
    mockProbeByClient.set('cli-batch-1', { email: 'batch@example.com', creditsBalance: 300 });

    // Initial snapshot includes idle batch status
    const initSnap = await apiFetch<StudioSnapshot>('/api/snapshot');
    expect(initSnap.status).toBe(200);
    expect(initSnap.data.batch?.phase).toBe('idle');
    expect(initSnap.data.batch?.active).toBe(false);

    const ext = await connectMockExtension({
      port: bridgePort,
      clientId: 'cli-batch-1',
      pageMode: 'flow',
      email: 'batch@example.com',
      tabId: 501,
    });
    mockExtensions.push(ext);
    await waitForCondition(() =>
      orchestrator.getBrowsers().some((b) => b.clientId === 'cli-batch-1'),
    );

    const burmeseLine =
      'ဒီနေ့ ကျွန်တော်တို့ အားလုံး အတူတကွ ပျော်ရွှင်စွာ တွေ့ဆုံခွင့် ရတဲ့အတွက် အထူးပဲ ဝမ်းမြောက်မိပါတယ် ခင်ဗျာ။';

    // P1: reset a pre-existing failure, then retain a low-confidence clip.
    const p1Created = await projectService.createProject({
      name: 'Batch Healthy Project',
      languageId: 'my',
      rawScript: burmeseLine,
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: true,
    });
    await projectService.updateSegmentState(p1Created.id, p1Created.segments[0]!.id, (s) => ({
      ...s,
      status: 'failed',
      error: 'previous transient error',
      qaRetryCount: 1,
      speechQaStatus: 'failed',
    }));

    // Project 2: already all-ready lacking finalVideoPath, with subtitleLocked = true and pre-existing cues
    const readyClipPath = path.join(rootDir, 'fixtures', 'p2-ready.mp4');
    await copyFile(healthyClipB, readyClipPath);
    const p2Created = await projectService.createProject({
      name: 'Batch Locked Ready Project',
      languageId: 'my',
      rawScript: 'မင်္ဂလာပါ ခင်ဗျာ။',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: true,
    });
    await projectService.updateSegmentState(p2Created.id, p2Created.segments[0]!.id, (s) => ({
      ...s,
      status: 'ready',
      progress: 100,
      videoPath: readyClipPath,
      actualDurationMs: 8000,
      speechQaStatus: 'passed',
    }));
    await projectService.patchProject(p2Created.id, {
      subtitleLocked: true,
      subtitleCues: [
        {
          id: 'locked-cue-1',
          index: 1,
          startMs: 200,
          endMs: 2500,
          text: 'မင်္ဂလာပါ ခင်ဗျာ။',
          locked: true,
        },
      ],
    });

    // P3 has a red speech warning.
    const p3Created = await projectService.createProject({
      name: 'Batch NeedsCheck Project',
      languageId: 'my',
      rawScript: burmeseLine,
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: true,
    });

    const p1SegId = p1Created.segments[0]!.id;
    const p3SegId = p3Created.segments[0]!.id;
    let p1Attempts = 0;

    flowGenerateBehavior = async (input) => {
      const dlDir = path.join(rootDir, 'dl');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `batch_${input.segmentId}_${Date.now()}.mp4`);

      if (input.segmentId === p1SegId) {
        p1Attempts += 1;
        if (p1Attempts === 1) {
          mockVadHandler = (msg) => ({
            type: 'vadResult',
            requestId: msg['requestId'],
            vadIslands: [{ startMs: 1000, endMs: 5990 }],
          });
          mockAlignHandler = (msg) => ({
            type: 'result',
            requestId: msg['requestId'],
            cues: [{ id: 'c1', index: 1, startMs: 1000, endMs: 5990, text: 't', confidence: 0.35 }],
            diagnostics: [],
            durationMs: 6000,
            peaks: [],
            vadIslands: [{ startMs: 1000, endMs: 5990 }],
            previewWavPath: null,
            elapsedMs: 5,
            activeExecutionProvider: 'cpu',
            executionProvider: 'cpu',
            fallbackReason: null,
          });
          await copyFile(truncatedShortClip, dlFile);
        }
        return {
          ok: true,
          email: 'batch@example.com',
          creditsBefore: 300,
          creditsAfter: 276,
          mediaId: `mid_p1_${p1Attempts}`,
          downloadUrl: `https://flow-content.google/video/p1_${p1Attempts}.mp4`,
          downloadedFilePath: dlFile,
        };
      }

      // p3 remains red after a single retry and still merges.
      mockVadHandler = (msg) => ({
        type: 'vadResult',
        requestId: msg['requestId'],
        vadIslands: [],
      });
      await copyFile(silentClip, dlFile);
      return {
        ok: true,
        email: 'batch@example.com',
        creditsBefore: 276,
        creditsAfter: 252,
        mediaId: `mid_p3_${Date.now()}`,
        downloadUrl: `https://flow-content.google/video/p3_${Date.now()}.mp4`,
        downloadedFilePath: dlFile,
      };
    };

    recordedBatchEvents.length = 0;
    const startRes = await apiFetch<BatchStartResponse>('/api/batch/start', {
      method: 'POST',
      body: JSON.stringify({
        projectIds: [p1Created.id, p2Created.id, p3Created.id],
      }),
    });
    expect(startRes.status).toBe(200);
    expect(startRes.data.batch.active).toBe(true);
    expect(startRes.data.batch.totalProjects).toBe(3);

    // Concurrency guard: calling /api/batch/start while active must return 409
    const conflictRes = await apiFetch<{ code: string }>('/api/batch/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [p1Created.id] }),
    });
    expect(conflictRes.status).toBe(409);

    await waitForCondition(() => !orchestrator.getBatchStatus().active, 25_000);

    const statusRes = await apiFetch<BatchWorkflowStatus>('/api/batch/status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.data.phase).toBe('completed_with_warnings');
    expect(statusRes.data.completedProjects).toBe(3);
    expect(statusRes.data.warningProjects).toBe(2); // locked cues and speech warning
    expect(statusRes.data.failedProjects).toBe(0);

    // P1 has weak alignment only. Complete it in one generation.
    const p1After = projectService.getProject(p1Created.id)!;
    expect(p1After.finalVideoPath).toBeTruthy();
    expect(existsSync(p1After.finalVideoPath!)).toBe(true);
    expect(p1After.finalSrtPath).toBeTruthy();
    expect(existsSync(p1After.finalSrtPath!)).toBe(true);
    expect(p1Attempts).toBe(1);
    expect(p1After.segments[0]).toMatchObject({ qaRetryCount: 0, status: 'ready', speechQaStatus: 'warn' });

    // P2: concatenated, kept locked cues, exported SRT
    const p2After = projectService.getProject(p2Created.id)!;
    expect(p2After.finalVideoPath).toBeTruthy();
    expect(existsSync(p2After.finalVideoPath!)).toBe(true);
    expect(p2After.subtitleCues[0]?.text).toBe('မင်္ဂလာပါ ခင်ဗျာ။');
    expect(p2After.finalSrtPath).toBeTruthy();
    expect(existsSync(p2After.finalSrtPath!)).toBe(true);
    const p2Srt = await readFile(p2After.finalSrtPath!, 'utf8');
    expect(p2Srt).toContain('မင်္ဂလာပါ ခင်ဗျာ။');

    const p3After = projectService.getProject(p3Created.id)!;
    expect(p3After.segments.find((s) => s.id === p3SegId)).toMatchObject({ status: 'ready', speechQaStatus: 'failed', qaRetryCount: 1 });
    expect(p3After.status).toBe('done');
    expect(existsSync(p3After.finalVideoPath!)).toBe(true);

    // Snapshot reflects latest batch status
    const afterSnap = await apiFetch<StudioSnapshot>('/api/snapshot');
    expect(afterSnap.data.batch?.phase).toBe('completed_with_warnings');
    expect(recordedBatchEvents.some((e) => e.phase === 'completed_with_warnings')).toBe(true);

    // Missing ONNX models resilience during batch post-processing
    await rm(path.join(modelsDir, 'mms-fa', 'model_int8.onnx'), { force: true });
    await projectService.saveProject({
      ...projectService.getProject(p2Created.id)!,
      subtitleLocked: false,
      subtitleCues: [],
      finalSrtPath: null,
    });
    const missingModelBatch = await apiFetch<BatchStartResponse>('/api/batch/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [p2Created.id] }),
    });
    expect(missingModelBatch.status).toBe(200);
    await waitForCondition(() => !orchestrator.getBatchStatus().active, 15_000);
    const missingModelStatus = orchestrator.getBatchStatus();
    expect(missingModelStatus.phase).toBe('completed_with_warnings');
    expect(missingModelStatus.outcomes[0]?.message).toContain('离线对齐模型未就绪');

    // Stop cancellation mid-phase
    const pStop = await projectService.createProject({
      name: 'Batch Stop Project',
      languageId: 'en',
      rawScript: 'Cancel me mid flight',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });
    flowGenerateBehavior = async (input) => {
      await new Promise<void>((resolve) => {
        if (input.signal?.aborted) {
          resolve();
          return;
        }
        input.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return {
        ok: false,
        email: 'batch@example.com',
        creditsBefore: 200,
        creditsAfter: 200,
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: null,
        error: 'aborted',
      };
    };

    const stopStartRes = await apiFetch<BatchStartResponse>('/api/batch/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [pStop.id] }),
    });
    expect(stopStartRes.status).toBe(200);
    await sleep(80);
    const stopRes = await apiFetch<BatchWorkflowStatus>('/api/batch/stop', {
      method: 'POST',
    });
    expect(stopRes.status).toBe(200);
    expect(stopRes.data.active).toBe(false);
    expect(stopRes.data.phase).toBe('stopped');

    await ext.close();
  }, 60_000);

  it('fixes live Burmese regression bugs: partial_failed batch status, flow service credits sync, done-project protection on settings change, partial-concat Page 2 handoff rawScript, and 7s->8s QA duration compensation', async () => {
    await writeFile(path.join(modelsDir, 'silero-vad', 'model.onnx'), STUB_SILERO_BUF);
    await writeFile(path.join(modelsDir, 'mms-fa', 'model_int8.onnx'), STUB_MMS_BUF);
    await writeFile(path.join(modelsDir, 'mms-fa', 'vocab.json'), STUB_VOCAB_BUF);
    mockProbeByClient.set('cli-live-fix', { email: 'livefix@example.com', creditsBalance: 154 });

    const ext = await connectMockExtension({
      port: bridgePort,
      clientId: 'cli-live-fix',
      pageMode: 'flow',
      email: 'livefix@example.com',
      tabId: 601,
      capabilities: ['tab-workers-v1', 'cdp-relay-v1'],
      onCommand: async (command, payload) => {
        if (command === 'tabs.listAll') {
          return {
            tabs: [
              {
                tabId: 601,
                url: 'https://labs.google/fx/tools/flow/project/p-live-fix',
                title: 'Flow',
                active: true,
              },
            ],
          };
        }
        if (command === 'tabWorker.ensure') {
          return {
            tabId: 601,
            url: 'https://labs.google/fx/tools/flow/project/p-live-fix',
            title: 'Flow',
            workerKey: payload['workerKey'],
            workerVersion: '1.2.5',
            reused: true,
            created: false,
            loginRequired: false,
          };
        }
        if (command === 'tabWorker.call') {
          return {
            ok: true,
            result: {
              email: 'livefix@example.com',
              creditsBalance: 154,
              url: 'https://labs.google/fx/tools/flow/project/p-live-fix',
              planTier: 'pro',
              activeModelId: 'omni_1_2_flash',
              activeModelLabel: 'Omni 1.2 Flash',
              activeModelCost: 12,
              activeDurations: [4, 6, 8, 10],
              probedModels: [],
            },
          };
        }
        return {};
      },
    });
    mockExtensions.push(ext);
    await waitForCondition(() =>
      orchestrator.getBrowsers().some((w) => w.clientId === 'cli-live-fix'),
    );
    await orchestrator.recheckBrowserService('cli-live-fix', 'flow');
    await waitForCondition(() => {
      const b = orchestrator.getBrowsers().find((w) => w.clientId === 'cli-live-fix');
      return Boolean(b && b.services.flow.status === 'ready' && b.services.flow.creditsBalance === 154);
    });

    // 1) Bug 3 fix: recalculating Flow model policy must NOT mutate already-done / finalVideoPath / ready-segment projects
    const doneVideoPath = path.join(rootDir, 'fixtures', 'already-done.mp4');
    await copyFile(healthyClipA, doneVideoPath);
    const doneProj = await projectService.createProject({
      name: 'Done Project Protected',
      languageId: 'my',
      rawScript: 'မင်္ဂလာပါ ခင်ဗျာ။',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });
    await projectService.saveProject({
      ...doneProj,
      status: 'done',
      finalVideoPath: doneVideoPath,
      segments: doneProj.segments.map((s) => ({ ...s, status: 'ready' as const, videoPath: doneVideoPath })),
      selected: false,
    });
    const draftProj = await projectService.createProject({
      name: 'Draft Project Recalculated',
      languageId: 'my',
      rawScript: 'နေကောင်းပါသလား ခင်ဗျာ။',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });
    await projectService.patchProject(draftProj.id, { selected: false });

    await projectService.patchSettings({ flowPrimaryModelId: 'veo_3_1_lite' });
    expect(projectService.getProject(doneProj.id)?.modelId).toBe('omni_1_2_flash');
    expect(projectService.getProject(doneProj.id)?.status).toBe('done');
    expect(projectService.getProject(draftProj.id)?.modelId).toBe('veo_3_1_lite');
    await projectService.patchSettings({ flowPrimaryModelId: 'omni_1_2_flash' });

    // A cut at 6s on a 7s target compensates once, then remains mergeable.
    const partialProj = await projectService.createProject({
      name: 'Partial Live Burmese Project',
      languageId: 'my',
      rawScript: 'ပထမစာကြောင်း\nဒုတိယစာကြောင်း\nတတိယစာကြောင်း',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });
    // Force 3 distinct segments cleanly and set seg-1 targetDurationSec = 7
    const seg1 = {
      ...partialProj.segments[0]!,
      id: `${partialProj.id}-s1`,
      segmentIndex: 0,
      segmentText:
        'ဒီနေ့ ကျွန်တော်တို့ အားလုံး အတူတကွ ပျော်ရွှင်စွာ တွေ့ဆုံခွင့် ရတဲ့အတွက် အထူးပဲ ဝမ်းမြောက်မိပါတယ် ခင်ဗျာ။',
      targetDurationSec: 7,
      status: 'pending' as const,
    };
    const seg2 = {
      ...partialProj.segments[0]!,
      id: `${partialProj.id}-s2`,
      segmentIndex: 1,
      segmentText: 'ဒုတိယစာကြောင်း နေကောင်းပါသလား ခင်ဗျာ။',
      targetDurationSec: 8,
      status: 'pending' as const,
    };
    const seg3 = {
      ...partialProj.segments[0]!,
      id: `${partialProj.id}-s3`,
      segmentIndex: 2,
      segmentText: 'တတိယစာကြောင်း ကျေးဇူးတင်ပါတယ် ခင်ဗျာ။',
      targetDurationSec: 8,
      status: 'pending' as const,
    };
    await projectService.saveProject({
      ...partialProj,
      segments: [seg1, seg2, seg3],
    });

    const short6sClip = path.join(rootDir, 'fixtures', 'short-6s-speech.mp4');
    await generateSpeechWindowMp4(short6sClip, {
      leadingSilenceSec: 1.0,
      toneSec: 4.99,
      trailingSilenceSec: 0.01,
      color: '#334455',
      freqHz: 440,
    });
    const seg1Durations: number[] = [];
    let remainingCredits = 154;
    flowGenerateBehavior = async (input) => {
      const dlDir = path.join(rootDir, 'dl');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `livefix_${input.segmentId}_${Date.now()}.mp4`);
      const before = remainingCredits;

      if (input.segmentId === seg1.id) {
        seg1Durations.push(input.durationSec);
        remainingCredits = Math.max(0, remainingCredits - 24);
        mockVadHandler = (msg) => ({
          type: 'vadResult',
          requestId: msg['requestId'],
          vadIslands: [{ startMs: 1000, endMs: 5990 }],
        });
        mockAlignHandler = (msg) => ({
          type: 'result',
          requestId: msg['requestId'],
          cues: [{ id: 'c1', index: 1, startMs: 1000, endMs: 5500, text: seg1.segmentText, confidence: 0.35 }],
          diagnostics: [],
          durationMs: 6000,
          peaks: [],
          vadIslands: [{ startMs: 1000, endMs: 5990 }],
          previewWavPath: null,
          elapsedMs: 5,
          activeExecutionProvider: 'cpu',
          executionProvider: 'cpu',
          fallbackReason: null,
        });
        await copyFile(short6sClip, dlFile);
      } else {
        remainingCredits = Math.max(0, remainingCredits - 21);
        mockVadHandler = (msg) => ({
          type: 'vadResult',
          requestId: msg['requestId'],
          vadIslands: [{ startMs: 400, endMs: 6600 }],
        });
        mockAlignHandler = (msg) => ({
          type: 'result',
          requestId: msg['requestId'],
          cues: [{ id: 'c2', index: 1, startMs: 400, endMs: 6600, text: input.renderedPrompt, confidence: 0.92 }],
          diagnostics: [],
          durationMs: 8000,
          peaks: [],
          vadIslands: [{ startMs: 400, endMs: 6600 }],
          previewWavPath: null,
          elapsedMs: 5,
          activeExecutionProvider: 'cpu',
          executionProvider: 'cpu',
          fallbackReason: null,
        });
        await copyFile(input.segmentId === seg2.id ? healthyClipA : healthyClipB, dlFile);
      }

      return {
        ok: true,
        email: 'livefix@example.com',
        creditsBefore: before,
        creditsAfter: remainingCredits,
        mediaId: `mid_live_${input.segmentId}_${Date.now()}`,
        downloadUrl: `https://flow-content.google/video/live_${input.segmentId}_${Date.now()}.mp4`,
        downloadedFilePath: dlFile,
      };
    };

    const batchRes = await apiFetch<BatchStartResponse>('/api/batch/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [partialProj.id] }),
    });
    expect(batchRes.status).toBe(200);
    await waitForCondition(() => !orchestrator.getBatchStatus().active, 25_000);

    // A genuine EOF cut may compensate once.
    expect(seg1Durations).toEqual([7, 8]);

    const afterBatchProj = projectService.getProject(partialProj.id)!;
    expect(afterBatchProj.status).toBe('done');
    expect(afterBatchProj.segments[0]).toMatchObject({ status: 'ready', speechQaStatus: 'failed' });
    expect(afterBatchProj.segments.find((s) => s.id === seg2.id)?.status).toBe('ready');
    expect(afterBatchProj.segments.find((s) => s.id === seg3.id)?.status).toBe('ready');

    // Bug 2: services.flow.creditsBalance matches remaining ledger credits (154 - 24 - 24 - 21 - 21 = 64)
    const liveBrowser = orchestrator.getBrowsers().find((b) => b.clientId === 'cli-live-fix');
    expect(liveBrowser?.creditsBalance).toBe(64);
    expect(liveBrowser?.services.flow.creditsBalance).toBe(64);

    // Explicitly remove one clip to exercise partial concat independently from QA.
    await projectService.prepareSegmentRerun(partialProj.id, seg1.id, { startImmediately: false });
    const partialConcat = await orchestrator.concatProject(partialProj.id, { allowPartial: true });
    expect(partialConcat.concatAnchors?.map((a) => a.segmentId)).toEqual([seg2.id, seg3.id]);
    const handoff = await subtitleStudioService.handoffFromProject(partialConcat);
    expect(handoff.row.scriptLines).toEqual([seg2.segmentText, seg3.segmentText]);
    expect(handoff.row.rawScript).toBe(`${seg2.segmentText}\n${seg3.segmentText}`);
    expect(handoff.row.rawScript).not.toContain(seg1.segmentText);

    await projectService.patchProject(partialProj.id, { selected: false });
    await ext.close();
  }, 60_000);

  it('guards Gate 2 invariants: initialize() done-project protection, retryFailedSegments full clip reset, start() 409 batch guard, stopBatchRun() >2s Stage 2 wait, post-navigation pageUrl rejected claims, and duration_clamped failover', async () => {
    // 1) initialize() must NOT mutate done / finalVideoPath / ready-segment projects via needsModelSync
    const initDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-gate2-init-'));
    let initPersistence: PersistenceClient | null = null;
    try {
      const dbPath = path.join(initDir, 'studio.sqlite');
      initPersistence = await PersistenceClient.open({ dbPath, inProcess: true });
      await initPersistence.saveSettings({
        ...DEFAULT_STUDIO_SETTINGS,
        flowPrimaryModelId: 'veo_3_1_fast',
      });
      const doneClip = path.join(initDir, 'done.mp4');
      await copyFile(healthyClipA, doneClip);
      const doneProject = {
        id: 'gate2-done-proj',
        orderIndex: 0,
        name: 'Already Done Flow Project',
        sourceType: 'manual' as const,
        languageId: 'my' as const,
        rawScript: 'မင်္ဂလာပါ ခင်ဗျာ။',
        maxSyllablesPerSegment: 38,
        syllablesPerSec: 4.5,
        templateId: 'tpl_my_general',
        platform: 'flow' as const,
        modelId: 'omni_1_2_flash' as const,
        resolution: '720p' as const,
        aspectRatio: '9:16' as const,
        outputsPerPrompt: 1,
        useEndFrames: false,
        autoGenerateSubtitles: false,
        subtitleLocked: false,
        subtitleScriptLines: [],
        subtitleCues: [],
        selected: false,
        status: 'done' as const,
        estimatedTotalDurationSec: 8,
        estimatedTotalCredits: 24,
        outputDir: initDir,
        finalVideoPath: doneClip,
        finalVideoDurationMs: 8000,
        concatModeUsed: 'reencode' as const,
        finalSrtPath: null,
        finalCueCount: null,
        error: null,
        assets: [],
        segments: [
          {
            id: 'gate2-done-seg-1',
            projectId: 'gate2-done-proj',
            segmentIndex: 0,
            segmentText: 'မင်္ဂလာပါ ခင်ဗျာ။',
            syllableCount: 7,
            targetDurationSec: 8,
            estimatedCredits: 24,
            renderedPrompt: 'original-prompt',
            customPromptOverride: null,
            startAssetId: null,
            endAssetId: null,
            status: 'ready' as const,
            progress: 100,
            assignedClientId: null,
            assignedEmail: null,
            assignedPlatform: 'flow' as const,
            mediaId: 'done-mid-1',
            sourceUrlKey: 'video:done-1',
            videoPath: doneClip,
            actualDurationMs: 8000,
            failoverNote: null,
            error: null,
            retryCount: 0,
            qaRetryCount: 0,
            speechQaStatus: 'passed' as const,
            speechQaReport: null,
            updatedAt: 1000,
          },
        ],
        createdAt: 1000,
        updatedAt: 1000,
      };
      await initPersistence.upsertProject(doneProject);

      const isolatedProjSvc = new ProjectService({
        persistence: initPersistence,
        eventHub: new StudioEventHub(),
        assetCacheRootDir: path.join(initDir, 'assets'),
      });
      await isolatedProjSvc.initialize();
      const reloaded = isolatedProjSvc.getProject('gate2-done-proj')!;
      expect(reloaded.modelId).toBe('omni_1_2_flash');
      expect(reloaded.status).toBe('done');
      expect(reloaded.segments[0]?.renderedPrompt).toBe('original-prompt');
    } finally {
      await initPersistence?.close().catch(() => undefined);
      await rm(initDir, { recursive: true, force: true }).catch(() => undefined);
    }

    // 2) retryFailedSegments() resets retryCount & stale clip fields (mediaId, sourceUrlKey, videoPath, actualDurationMs, qa state)
    const resetProj = await projectService.createProject({
      name: 'Gate 2 Reset Project',
      languageId: 'en',
      rawScript: 'Reset segment state cleanly',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });
    const resetSegId = resetProj.segments[0]!.id;
    await projectService.updateSegmentState(resetProj.id, resetSegId, (s) => ({
      ...s,
      status: 'needs_check',
      retryCount: 3,
      mediaId: 'stale-media-id',
      sourceUrlKey: 'video:stale-url-key',
      videoPath: '/tmp/stale.mp4',
      actualDurationMs: 5500,
      qaRetryCount: 2,
      speechQaStatus: 'failed',
      failoverNote: 'stale note',
      error: 'stale error',
    }));
    const afterReset = await projectService.retryFailedSegments(resetProj.id);
    const resetSeg = afterReset.segments[0]!;
    expect(resetSeg.status).toBe('pending');
    expect(resetSeg.retryCount).toBe(0);
    expect(resetSeg.mediaId).toBeNull();
    expect(resetSeg.sourceUrlKey).toBeNull();
    expect(resetSeg.videoPath).toBeNull();
    expect(resetSeg.actualDurationMs).toBeNull();
    expect(resetSeg.qaRetryCount).toBe(0);
    expect(resetSeg.speechQaStatus).toBe('pending');
    expect(resetSeg.speechQaReport).toBeNull();
    expect(resetSeg.failoverNote).toBeNull();
    expect(resetSeg.error).toBeNull();
    await projectService.patchProject(resetProj.id, { selected: false });

    // 3) & 4) start() throws 409 while batch is active + stopBatchRun() awaits >2s Stage 2 cleanly before returning { active: false, phase: 'stopped' }
    const stage2Clip = path.join(rootDir, 'fixtures', 'gate2-stage2-ready.mp4');
    await copyFile(healthyClipB, stage2Clip);
    const stage2Proj = await projectService.createProject({
      name: 'Gate 2 Stage 2 Race Project',
      languageId: 'en',
      rawScript: 'Slow stage two concat test',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });
    await projectService.saveProject({
      ...stage2Proj,
      selected: false,
      segments: stage2Proj.segments.map((s) => ({
        ...s,
        status: 'ready' as const,
        progress: 100,
        videoPath: stage2Clip,
        actualDurationMs: 8000,
        speechQaStatus: 'passed' as const,
      })),
    });
    const followUpProj = await projectService.createProject({
      name: 'Gate 2 Followup Ready Project',
      languageId: 'en',
      rawScript: 'Followup batch project',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });
    await projectService.saveProject({
      ...followUpProj,
      selected: false,
      segments: followUpProj.segments.map((s) => ({
        ...s,
        status: 'ready' as const,
        progress: 100,
        videoPath: stage2Clip,
        actualDurationMs: 8000,
        speechQaStatus: 'passed' as const,
      })),
    });

    const origConcat = orchestrator.concatProject.bind(orchestrator);
    let delayConcatOnce = true;
    orchestrator.concatProject = (async (projectId: string, opts?: { allowPartial?: boolean; autoTrimSilence?: boolean }) => {
      if (delayConcatOnce && projectId === stage2Proj.id) {
        delayConcatOnce = false;
        await sleep(2_300);
      }
      return origConcat(projectId, opts);
    }) as typeof orchestrator.concatProject;

    try {
      const slowBatchStart = await apiFetch<BatchStartResponse>('/api/batch/start', {
        method: 'POST',
        body: JSON.stringify({
          projectIds: [stage2Proj.id],
          autoAlignSubtitles: false,
          autoExportSrt: false,
        }),
      });
      expect(slowBatchStart.status).toBe(200);

      // Concurrent standalone /api/pipeline/start must be rejected with 409 BATCH_OR_PIPELINE_ACTIVE
      const pipelineDuringBatch = await apiFetch<{ code: string }>('/api/pipeline/start', {
        method: 'POST',
        body: JSON.stringify({ projectIds: [resetProj.id] }),
      });
      expect(pipelineDuringBatch.status).toBe(409);
      expect(pipelineDuringBatch.data.code).toBe('BATCH_OR_PIPELINE_ACTIVE');

      // Wait briefly so Stage 2 concatProject (>2.3s) is in flight, then call stopBatchRun()
      await sleep(100);
      const stopRes = await apiFetch<BatchWorkflowStatus>('/api/batch/stop', { method: 'POST' });
      expect(stopRes.status).toBe(200);
      expect(stopRes.data.active).toBe(false);
      expect(stopRes.data.phase).toBe('stopped');

      // Immediate subsequent /api/batch/start must succeed (no 409 or out-of-band race)
      const immediateRestart = await apiFetch<BatchStartResponse>('/api/batch/start', {
        method: 'POST',
        body: JSON.stringify({
          projectIds: [followUpProj.id],
          autoAlignSubtitles: false,
          autoExportSrt: false,
        }),
      });
      expect(immediateRestart.status).toBe(200);
      await waitForCondition(() => !orchestrator.getBatchStatus().active, 15_000);
      expect(orchestrator.getBatchStatus().phase).toBe('completed');
    } finally {
      orchestrator.concatProject = origConcat;
    }

    // 5) Post-navigation pageUrl for rejected claims + duration_clamped cooldown failover
    await writeFile(path.join(modelsDir, 'silero-vad', 'model.onnx'), STUB_SILERO_BUF);
    mockProbeByClient.set('cli-gate2-nav', { email: 'nav-qa@example.com', creditsBalance: 300 });
    mockProbeByClient.set('cli-gate2-clamped', { email: 'clamped@example.com', creditsBalance: 300 });
    mockProbeByClient.set('cli-gate2-healthy', { email: 'healthy-takeover@example.com', creditsBalance: 300 });

    const extNav = await connectMockExtension({
      port: bridgePort,
      clientId: 'cli-gate2-nav',
      pageMode: 'flow',
      email: 'nav-qa@example.com',
      tabId: 801,
      pageUrl: 'https://labs.google/fx/tools/flow', // starts at flow_root!
    });
    mockExtensions.push(extNav);
    await waitForCondition(() =>
      orchestrator.getBrowsers().some((b) => b.clientId === 'cli-gate2-nav'),
    );

    const navProj = await projectService.createProject({
      name: 'Gate 2 Post-Nav Rejected Claim Project',
      languageId: 'my',
      rawScript:
        'ဒီနေ့ ကျွန်တော်တို့ အားလုံး အတူတကွ ပျော်ရွှင်စွာ တွေ့ဆုံခွင့် ရတဲ့အတွက် အထူးပဲ ဝမ်းမြောက်မိပါတယ် ခင်ဗျာ။',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });
    const navSegId = navProj.segments[0]!.id;
    let navAttempts = 0;
    flowGenerateBehavior = async (input) => {
      navAttempts += 1;
      const postNavUrl = 'https://labs.google/fx/tools/flow/project/post-nav-999';
      input.onSubmissionTelemetry?.({
        email: 'nav-qa@example.com',
        pageUrl: postNavUrl,
        assignedClientId: input.clientId,
        assignedTabId: input.tabId,
        submittedAt: Date.now(),
        assetSignature: null,
      });
      input.onSubmitted?.({
        email: 'nav-qa@example.com',
        pageUrl: postNavUrl,
        mediaId: `mid_nav_${navAttempts}`,
      });
      const dlDir = path.join(rootDir, 'dl');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `gate2_nav_${navAttempts}.mp4`);
      if (navAttempts === 1) {
        mockVadHandler = (msg) => ({
          type: 'vadResult',
          requestId: msg['requestId'],
          vadIslands: [],
        });
        await copyFile(silentClip, dlFile);
      } else {
        mockVadHandler = (msg) => ({
          type: 'vadResult',
          requestId: msg['requestId'],
          vadIslands: [{ startMs: 400, endMs: 6600 }],
        });
        await copyFile(healthyClipA, dlFile);
      }
      return {
        ok: true,
        email: 'nav-qa@example.com',
        creditsBefore: 300 - (navAttempts - 1) * 24,
        creditsAfter: 300 - navAttempts * 24,
        mediaId: `mid_nav_${navAttempts}`,
        downloadUrl: `https://flow-content.google/video/nav_${navAttempts}.mp4`,
        downloadedFilePath: dlFile,
      };
    };

    await orchestrator.start([navProj.id]);
    await waitForCondition(
      () => projectService.getProject(navProj.id)?.segments[0]?.status === 'ready',
      15_000,
    );
    const postNavClaims = await persistence.listMediaClaims('nav-qa@example.com', 'project:post-nav-999');
    expect(postNavClaims.find((c) => c.mediaToken === 'mid_nav_1')?.kind).toBe('rejected');
    expect(postNavClaims.find((c) => c.mediaToken === 'mid_nav_2')?.kind).toBe('claimed');
    await projectService.patchProject(navProj.id, { selected: false });
    await extNav.close();

    // duration_clamped failover: clamped worker enters cooldown, retryCount remains 0, healthy worker completes
    const extClamped = await connectMockExtension({
      port: bridgePort,
      clientId: 'cli-gate2-clamped',
      pageMode: 'flow',
      email: 'clamped@example.com',
      tabId: 802,
    });
    const extHealthy = await connectMockExtension({
      port: bridgePort,
      clientId: 'cli-gate2-healthy',
      pageMode: 'flow',
      email: 'healthy-takeover@example.com',
      tabId: 803,
    });
    mockExtensions.push(extClamped, extHealthy);
    await waitForCondition(
      () =>
        orchestrator.getBrowsers().some((b) => b.clientId === 'cli-gate2-clamped') &&
        orchestrator.getBrowsers().some((b) => b.clientId === 'cli-gate2-healthy'),
    );

    const clampProj = await projectService.createProject({
      name: 'Gate 2 Duration Clamped Project',
      languageId: 'en',
      rawScript: 'Duration clamped failover check',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });
    let clampedTriedOnce = false;
    flowGenerateBehavior = async (input) => {
      if (input.clientId === 'cli-gate2-clamped' || (!clampedTriedOnce && input.knownEmail === 'clamped@example.com')) {
        clampedTriedOnce = true;
        return {
          ok: false,
          email: 'clamped@example.com',
          creditsBefore: 300,
          creditsAfter: 300,
          mediaId: null,
          downloadUrl: null,
          downloadedFilePath: null,
          errorCode: 'FLOW_DURATION_CLAMPED',
          failoverCode: 'duration_clamped',
          error: 'FLOW_DURATION_CLAMPED: Flow clamped duration to 6s (target 8s)',
        };
      }
      const dlDir = path.join(rootDir, 'dl');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `gate2_healthy_${Date.now()}.mp4`);
      mockVadHandler = (msg) => ({
        type: 'vadResult',
        requestId: msg['requestId'],
        vadIslands: [{ startMs: 400, endMs: 6600 }],
      });
      await copyFile(healthyClipB, dlFile);
      return {
        ok: true,
        email: 'healthy-takeover@example.com',
        creditsBefore: 300,
        creditsAfter: 276,
        mediaId: 'mid_healthy_takeover',
        downloadUrl: 'https://flow-content.google/video/healthy_takeover.mp4',
        downloadedFilePath: dlFile,
      };
    };

    await orchestrator.start([clampProj.id]);
    await waitForCondition(
      () => projectService.getProject(clampProj.id)?.segments[0]?.status === 'ready',
      15_000,
    );
    const clampSegAfter = projectService.getProject(clampProj.id)!.segments[0]!;
    expect(clampSegAfter.retryCount).toBe(0);
    if (clampedTriedOnce) {
      const clampedWorker = orchestrator.getBrowsers().find((b) => b.clientId === 'cli-gate2-clamped');
      expect(clampedWorker?.cooldownReason).toBe('duration_clamped');
    }

    await extClamped.close();
    await extHealthy.close();
  }, 60_000);

  it('does NOT pool credits across distinct accounts for QA retry and clears stuck pending/retrying segments cleanly on shortfall stop', async () => {
    mockProbeByClient.set('cli-pool-a', { email: 'pool-a@example.com', creditsBalance: 38 });
    mockProbeByClient.set('cli-pool-b', { email: 'pool-b@example.com', creditsBalance: 14 });
    const extA = await connectMockExtension({
      port: bridgePort,
      clientId: 'cli-pool-a',
      pageMode: 'flow',
      email: 'pool-a@example.com',
      tabId: 501,
    });
    const extB = await connectMockExtension({
      port: bridgePort,
      clientId: 'cli-pool-b',
      pageMode: 'flow',
      email: 'pool-b@example.com',
      tabId: 502,
    });
    mockExtensions.push(extA, extB);

    await waitForCondition(() => {
      const a = orchestrator.getBrowsers().find((b) => b.clientId === 'cli-pool-a');
      const b = orchestrator.getBrowsers().find((b) => b.clientId === 'cli-pool-b');
      return Boolean(a && b && a.creditsBalance === 38 && b.creditsBalance === 14);
    });

    // Give A 38 credits (after attempt 1 leaves 14) and B 14 credits -> sum=28 >= 24, maxSingle=14 < 24
    orchestrator.ledger.updateBalance('pool-a@example.com', 38);
    orchestrator.ledger.updateBalance('pool-b@example.com', 14);
    await projectService.patchSettings({
      modelSpecs: DEFAULT_STUDIO_SETTINGS.modelSpecs,
      speechQa: { enabled: true, maxQaRetries: 1, minMmsConfidence: 0.45 },
    });

    const burmese18Syl =
      'ကျေးဇူးပြုပြီး ၇ စက္ကန့်လောက် ရပ်တန့်ပြီး “အာမင်” လို့ ချန်ထားခဲ့ပါ။';
    const projRaw = await projectService.createProject({
      name: 'No Cross-Account Credit Pool QA',
      languageId: 'my',
      rawScript: burmese18Syl,
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });
    const proj = await projectService.saveProject({
      ...projRaw,
      segments: projRaw.segments.map((s) => ({
        ...s,
        targetDurationSec: 8,
        estimatedCredits: 24,
      })),
    });

    let attempts = 0;
    flowGenerateBehavior = async (input) => {
      attempts += 1;
      mockProbeByClient.set('cli-pool-a', { email: 'pool-a@example.com', creditsBalance: 14 });
      const dlDir = path.join(rootDir, 'dl');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `no_pool_${attempts}_${input.segmentId}.mp4`);
      await copyFile(silentClip, dlFile);
      mockVadHandler = (msg) => ({ type: 'vadResult', requestId: msg['requestId'], vadIslands: [] });
      mockAlignHandler = (msg) => ({
        type: 'result',
        requestId: msg['requestId'],
        cues: [],
        diagnostics: [],
        durationMs: 6000,
        peaks: [],
        vadIslands: [],
        previewWavPath: null,
        elapsedMs: 5,
        activeExecutionProvider: 'cpu',
        executionProvider: 'cpu',
        fallbackReason: null,
      });
      return {
        ok: true,
        email: 'pool-a@example.com',
        creditsBefore: 38,
        creditsAfter: 14,
        mediaId: 'mid_no_pool_1',
        downloadUrl: 'https://flow-content.google/video/no_pool_1.mp4',
        downloadedFilePath: dlFile,
      };
    };

    await orchestrator.start([proj.id]);
    await waitForCondition(() => {
      const p = projectService.getProject(proj.id);
      return Boolean(p && !orchestrator.getPipelineStatus().running && p.segments[0]?.status === 'ready');
    });

    expect(attempts).toBe(1);
    const afterProj = projectService.getProject(proj.id)!;
    expect(afterProj.segments[0]?.status).toBe('ready');
    expect(afterProj.segments[0]?.speechQaStatus).toBe('failed');
    expect(afterProj.segments[0]?.error).toBeNull();
    expect(existsSync(afterProj.segments[0]!.videoPath!)).toBe(true);

    // Subtest 2: pre-existing pending + retrying segment requiring 24 credits (> single-account 14) must transition cleanly
    const projStuck = await projectService.createProject({
      name: 'Pre-Stuck Retrying Recovery',
      languageId: 'my',
      rawScript: burmese18Syl,
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });
    const savedStuck = await projectService.saveProject({
      ...projStuck,
      status: 'ready',
      segments: projStuck.segments.map((s) => ({
        ...s,
        status: 'pending' as const,
        targetDurationSec: 8,
        estimatedCredits: 24,
        speechQaStatus: 'retrying' as const,
        qaRetryCount: 1,
        failoverNote: '正在自动重跑 (1/1)',
      })),
    });

    await orchestrator.start([savedStuck.id]);
    await waitForCondition(() => {
      const p = projectService.getProject(savedStuck.id);
      return Boolean(p && !orchestrator.getPipelineStatus().running && p.segments[0]?.status === 'needs_check');
    });

    const clearedProj = projectService.getProject(savedStuck.id)!;
    expect(clearedProj.status).toBe('failed');
    expect(clearedProj.segments[0]?.status).toBe('needs_check');
    expect(clearedProj.segments[0]?.speechQaStatus).toBe('failed');
    expect(clearedProj.segments[0]?.failoverNote).toBeNull();

    await projectService.patchProject(proj.id, { selected: false });
    await projectService.patchProject(savedStuck.id, { selected: false });
    mockProbeByClient.delete('cli-pool-a');
    mockProbeByClient.delete('cli-pool-b');
    await extA.close();
    await extB.close();
  }, 60_000);

  it('rotates transient frame upload retries onto another funded Flow browser instead of hammering the failing worker', async () => {
    mockProbeByClient.set('cli-tr-fail', { email: 'tr-fail@example.com', creditsBalance: 100 });
    mockProbeByClient.set('cli-tr-healthy', { email: 'tr-healthy@example.com', creditsBalance: 100 });
    const extFail = await connectMockExtension({
      port: bridgePort,
      clientId: 'cli-tr-fail',
      pageMode: 'flow',
      email: 'tr-fail@example.com',
      tabId: 601,
    });
    const extHealthy = await connectMockExtension({
      port: bridgePort,
      clientId: 'cli-tr-healthy',
      pageMode: 'flow',
      email: 'tr-healthy@example.com',
      tabId: 602,
    });
    mockExtensions.push(extFail, extHealthy);

    await waitForCondition(() => {
      const a = orchestrator.getBrowsers().find((b) => b.clientId === 'cli-tr-fail');
      const b = orchestrator.getBrowsers().find((b) => b.clientId === 'cli-tr-healthy');
      return Boolean(a?.online && b?.online);
    });

    orchestrator.ledger.updateBalance('tr-fail@example.com', 100);
    orchestrator.ledger.updateBalance('tr-healthy@example.com', 100);
    await projectService.patchSettings({
      modelSpecs: DEFAULT_STUDIO_SETTINGS.modelSpecs,
      speechQa: { enabled: false, maxQaRetries: 0, minMmsConfidence: 0.45 },
    });

    const proj = await projectService.createProject({
      name: 'Transient Upload Failover',
      languageId: 'my',
      rawScript: 'မင်္ဂလာပါ ခင်ဗျာ ဒီနေ့ ကျွန်တော်တို့ အထူးအစီအစဉ်ကို မိတ်ဆက်ပေးပါမယ်။',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });

    const calledClients: string[] = [];
    flowGenerateBehavior = async (input) => {
      calledClients.push(input.clientId);
      if (input.clientId === 'cli-tr-fail') {
        return {
          ok: false,
          email: 'tr-fail@example.com',
          creditsBefore: 100,
          creditsAfter: 100,
          mediaId: null,
          downloadUrl: null,
          downloadedFilePath: null,
          error: 'Failed to upload/mount first frame "bc6fd3c2.png"',
        };
      }
      const dlDir = path.join(rootDir, 'dl');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `tr_healthy_${Date.now()}.mp4`);
      await copyFile(healthyClipA, dlFile);
      return {
        ok: true,
        email: 'tr-healthy@example.com',
        creditsBefore: 100,
        creditsAfter: 82,
        mediaId: 'mid_tr_healthy',
        downloadUrl: 'https://flow-content.google/video/tr_healthy.mp4',
        downloadedFilePath: dlFile,
      };
    };

    // Cool cli-tr-healthy briefly only to verify first attempt hits cli-tr-fail OR let scheduler pick either:
    // Force first attempt to cli-tr-fail by temporarily giving tr-healthy 5s cooldown? No, wait: if healthy is cooled first, hasHealthyAlternative would be false!
    // Instead give cli-tr-fail higher priority via email/connectedAt or handle both orders:
    // Since cli-tr-fail connected earlier than cli-tr-healthy, if it runs first and fails, retry MUST go to cli-tr-healthy.
    await orchestrator.start([proj.id]);
    await waitForCondition(
      () =>
        projectService.getProject(proj.id)?.segments[0]?.status === 'ready' &&
        !orchestrator.getPipelineStatus().running,
      15_000,
    );

    const segReady = projectService.getProject(proj.id)!.segments[0]!;
    expect(segReady.status).toBe('ready');
    expect(segReady.assignedClientId).toBe('cli-tr-healthy');
    expect(calledClients.filter((id) => id === 'cli-tr-fail').length).toBeLessThanOrEqual(1);
    if (calledClients.includes('cli-tr-fail')) {
      const failWorker = orchestrator.getBrowsers().find((b) => b.clientId === 'cli-tr-fail');
      expect(failWorker?.cooldownReason).toBe('transient_retry_failover');
    }

    await projectService.patchProject(proj.id, { selected: false });
    mockProbeByClient.delete('cli-tr-fail');
    mockProbeByClient.delete('cli-tr-healthy');
    await extFail.close();
    await extHealthy.close();
  }, 60_000);

  it('enforces Bearer auth and serves /api/debug/state, /api/debug/inspect-tab, and /api/extension/sync-reload', async () => {
    // 1. Unauthenticated /api/debug/state must return 401
    const unauthRes = await fetch(`${baseUrl}/api/debug/state`);
    expect(unauthRes.status).toBe(401);

    // 2. Authenticated /api/debug/state returns state snapshot
    const stateRes = await apiFetch<{
      pid: number;
      browsers: unknown[];
      projects: unknown[];
      recentLogs: unknown[];
      extensionTarget: { expectedVersion: string };
    }>('/api/debug/state?logLimit=10&includeTabs=0');
    expect(stateRes.status).toBe(200);
    expect(stateRes.data.pid).toBe(process.pid);
    expect(Array.isArray(stateRes.data.browsers)).toBe(true);
    expect(Array.isArray(stateRes.data.projects)).toBe(true);
    expect(Array.isArray(stateRes.data.recentLogs)).toBe(true);
    expect(typeof stateRes.data.extensionTarget?.expectedVersion).toBe('string');

    // 3. /api/debug/inspect-tab auth + offline browser check
    const unauthInspect = await fetch(`${baseUrl}/api/debug/inspect-tab`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'offline-client' }),
    });
    expect(unauthInspect.status).toBe(401);

    const offlineInspect = await apiFetch<{ code: string }>('/api/debug/inspect-tab', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'offline-client' }),
    });
    expect(offlineInspect.status).toBe(404);
    expect(offlineInspect.data.code).toBe('BROWSER_OFFLINE');

    // 4. Dedicated StudioHttpApiServer with syncExtensionFromDir callback
    let syncCalledWith: { sourceDir?: string; forceReload?: boolean } | undefined;
    const dbgServer = new StudioHttpApiServer({
      port: 0,
      authToken: 'debug-sync-token',
      projectService,
      orchestrator,
      subtitleStudioService,
      componentManager,
      eventHub,
      syncExtensionFromDir: async (opts) => {
        syncCalledWith = opts;
        return {
          extensionDir: path.join(rootDir, 'ext'),
          sourceDir: opts?.sourceDir ?? path.join(rootDir, 'ext-src'),
          version: '1.3.6',
          buildHash: 'deadbeef1234',
          changedFiles: ['workers/studio--flow.js'],
          reload: { reloaded: 0, skippedBusy: 0, skippedUnsupported: 0, skippedOffline: 0 },
        };
      },
    });
    const dbgAddr = await dbgServer.start();
    try {
      const noAuthSync = await fetch(`${dbgAddr.baseUrl}/api/extension/sync-reload`, {
        method: 'POST',
      });
      expect(noAuthSync.status).toBe(401);

      const syncResp = await fetch(`${dbgAddr.baseUrl}/api/extension/sync-reload`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${dbgAddr.authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sourceDir: 'extension-build', forceReload: true }),
      });
      expect(syncResp.status).toBe(200);
      const syncJson = (await syncResp.json()) as { version: string; buildHash: string };
      expect(syncJson.version).toBe('1.3.6');
      expect(syncJson.buildHash).toBe('deadbeef1234');
      expect(syncCalledWith).toEqual({ sourceDir: 'extension-build', forceReload: true });
    } finally {
      await dbgServer.close();
    }
  }, 30_000);

  it('auto-starts pipeline on POST /api/projects/:id/retry-failed (default) while honoring startImmediately=false and distinguishes 待运行 vs 排队中', async () => {
    expect(getSegmentStatusMeta('pending', { isQueued: false }).label).toBe('待运行');
    expect(getSegmentStatusMeta('pending', { isQueued: true }).label).toBe('排队中');
    expect(getSegmentStatusMeta('pending').label).toBe('待运行');

    await waitForCondition(() => !orchestrator.getPipelineStatus().running, 5_000);

    mockProbeByClient.set('cli-retry-auto', { email: 'retry-auto@example.com', creditsBalance: 100 });
    const extRetry = await connectMockExtension({
      port: bridgePort,
      clientId: 'cli-retry-auto',
      pageMode: 'flow',
      email: 'retry-auto@example.com',
      tabId: 701,
    });
    mockExtensions.push(extRetry);

    await waitForCondition(() =>
      Boolean(orchestrator.getBrowsers().find((b) => b.clientId === 'cli-retry-auto' && b.online)),
    );
    orchestrator.ledger.updateBalance('retry-auto@example.com', 100);
    await projectService.patchSettings({
      modelSpecs: DEFAULT_STUDIO_SETTINGS.modelSpecs,
      speechQa: { enabled: false, maxQaRetries: 0, minMmsConfidence: 0.45 },
    });

    // 1. startImmediately=false resets to pending without starting pipeline
    const projPaused = await projectService.createProject({
      name: 'Retry-Failed Paused',
      languageId: 'my',
      rawScript: 'မင်္ဂလာပါ။',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });
    await projectService.saveProject({
      ...projPaused,
      status: 'failed',
      segments: projPaused.segments.map((s) => ({
        ...s,
        status: 'failed' as const,
        error: 'previous error',
      })),
    });

    const resetOnlyRes = await apiFetch<{ status: string; segments: Array<{ status: string }> }>(
      `/api/projects/${projPaused.id}/retry-failed`,
      { method: 'POST', body: JSON.stringify({ startImmediately: false }) },
    );
    expect(resetOnlyRes.status).toBe(200);
    expect(resetOnlyRes.data.segments[0]?.status).toBe('pending');
    expect(orchestrator.getPipelineStatus().running).toBe(false);
    await projectService.patchProject(projPaused.id, { selected: false });

    // 2. Default POST /api/projects/:id/retry-failed auto-starts and finishes the failed segment
    const projAuto = await projectService.createProject({
      name: 'Retry-Failed AutoStart',
      languageId: 'my',
      rawScript: 'မင်္ဂလာပါ ခင်ဗျာ ဒီနေ့ ကျွန်တော်တို့ ထုတ်ကုန်အသစ်ကို မိတ်ဆက်ပေးပါမယ်။',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      autoGenerateSubtitles: false,
    });
    await projectService.saveProject({
      ...projAuto,
      status: 'partial_failed',
      segments: projAuto.segments.map((s) => ({
        ...s,
        status: 'failed' as const,
        error: 'previous error',
      })),
    });

    flowGenerateBehavior = async (input) => {
      const dlDir = path.join(rootDir, 'dl');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `retry_auto_${input.segmentId}.mp4`);
      await copyFile(healthyClipA, dlFile);
      return {
        ok: true,
        email: 'retry-auto@example.com',
        creditsBefore: 100,
        creditsAfter: 82,
        mediaId: `mid_retry_${input.segmentId}`,
        downloadUrl: `https://flow-content.google/video/${input.segmentId}.mp4`,
        downloadedFilePath: dlFile,
      };
    };

    const autoRes = await apiFetch<{ status: string }>(
      `/api/projects/${projAuto.id}/retry-failed`,
      { method: 'POST' },
    );
    expect(autoRes.status).toBe(200);

    await waitForCondition(() => {
      const p = projectService.getProject(projAuto.id);
      return Boolean(p && p.segments[0]?.status === 'ready' && !orchestrator.getPipelineStatus().running);
    }, 15_000);

    const finished = projectService.getProject(projAuto.id)!;
    expect(finished.status).toBe('done');
    expect(finished.segments[0]?.status).toBe('ready');

    await projectService.patchProject(projAuto.id, { selected: false });
    mockProbeByClient.delete('cli-retry-auto');
    await extRetry.close();
  }, 60_000);

  it('repairs polluted model pricing, protects variable-duration 8s price during probe, keeps idle 26-credit browser idle, and returns 204 for /favicon.ico', async () => {
    // 1. normalizeModelSpecPricing repairs corrupted 8s=30 on omni_1_2_flash and interpolates 3/5/7/9s
    const baseOmni = DEFAULT_PLATFORM_MODEL_SPECS.find((m) => m.id === 'omni_1_2_flash')!;
    const pollutedOmni = {
      ...baseOmni,
      supportedDurations: [3, 4, 5, 6, 7, 8, 9, 10],
      creditCostByResolution: {
        '720p': { '4': 12, '6': 18, '8': 30, '10': 30 },
        '1080p': { '4': 24, '6': 36, '8': 48, '10': 60 },
      },
    };
    const repairedOmni = normalizeModelSpecPricing(pollutedOmni);
    expect(repairedOmni.creditCostByResolution['720p']).toEqual({
      '3': 9,
      '4': 12,
      '5': 15,
      '6': 18,
      '7': 21,
      '8': 24,
      '9': 27,
      '10': 30,
    });
    expect(repairedOmni.creditCostByResolution['1080p']).toEqual({
      '3': 18,
      '4': 24,
      '5': 30,
      '6': 36,
      '7': 42,
      '8': 48,
      '9': 54,
      '10': 60,
    });

    // Fixed-8s Veo 3.1 Lite prunes stale 4s/6s keys cleanly down to { '8': ... }
    const baseLite = DEFAULT_PLATFORM_MODEL_SPECS.find((m) => m.id === 'veo_3_1_lite')!;
    const dirtyLite = {
      ...baseLite,
      creditCostByResolution: {
        '720p': { '4': 20, '6': 20, '8': 10 },
        '1080p': { '4': 40, '6': 40, '8': 20 },
      },
    };
    const cleanedLite = normalizeModelSpecPricing(dirtyLite);
    expect(cleanedLite.creditCostByResolution['720p']).toEqual({ '8': 10 });
    expect(cleanedLite.creditCostByResolution['1080p']).toEqual({ '8': 20 });

    // Multi-duration flat-rate dynamic model with only 8s=20 fills missing 4s/6s cleanly without leaving 0
    const sparseFlatDynamic = {
      ...baseLite,
      id: 'flow_flat_multi_test',
      supportedDurations: [4, 6, 8],
      creditCostByResolution: {
        '720p': { '8': 20 },
        '1080p': { '8': 20 },
      },
    };
    const filledFlatDynamic = normalizeModelSpecPricing(sparseFlatDynamic);
    expect(filledFlatDynamic.creditCostByResolution['720p']).toEqual({ '4': 20, '6': 20, '8': 20 });
    expect(filledFlatDynamic.creditCostByResolution['1080p']).toEqual({ '4': 20, '6': 20, '8': 20 });

    // Unlimited model stays 0
    const unlimitedSpec = DEFAULT_PLATFORM_MODEL_SPECS.find(
      (m) => m.id === 'veo_3_1_lite_low_priority',
    )!;
    expect(normalizeModelSpecPricing(unlimitedSpec)).toBe(unlimitedSpec);

    // 2. syncProbedFlowModelSpecs with 10s (30) cost does NOT clobber 8s (24) on omni_1_2_flash
    await projectService.patchSettings({
      modelSpecs: DEFAULT_STUDIO_SETTINGS.modelSpecs.map((m) =>
        m.id === 'omni_1_2_flash' ? structuredClone(pollutedOmni) : m,
      ),
    });
    await projectService.syncProbedFlowModelSpecs({
      planTier: 'free',
      activeModelId: 'omni_1_2_flash',
      activeModelCost: 30,
      activeDurations: [3, 4, 5, 6, 7, 8, 9, 10],
      probedModels: [
        {
          id: 'omni_1_2_flash',
          label: 'Omni 1.2 Flash',
          available: true,
          creditCost: 30,
          supportedDurations: [3, 4, 5, 6, 7, 8, 9, 10],
          isSelected: true,
          isUnlimited: false,
        },
      ],
    });
    const syncedOmni = projectService
      .getSettings()
      .modelSpecs.find((m) => m.id === 'omni_1_2_flash')!;
    expect(syncedOmni.creditCostByResolution['720p']['8']).toBe(24);
    expect(syncedOmni.creditCostByResolution['720p']['3']).toBe(9);
    expect(syncedOmni.creditCostByResolution['720p']['7']).toBe(21);

    // 3. Idle Flow browser with 26 credits shows visualState='idle' (not depleted_silent) when idle
    mockProbeByClient.set('cli-idle-26', { email: 'idle26@example.com', creditsBalance: 26 });
    const ext26 = await connectMockExtension({
      port: bridgePort,
      clientId: 'cli-idle-26',
      pageMode: 'flow',
      email: 'idle26@example.com',
      tabId: 799,
    });
    mockExtensions.push(ext26);
    await waitForCondition(() =>
      Boolean(orchestrator.getBrowsers().find((b) => b.clientId === 'cli-idle-26' && b.online)),
    );
    orchestrator.ledger.updateBalance('idle26@example.com', 26);
    const b26 = orchestrator.getBrowsers().find((b) => b.clientId === 'cli-idle-26')!;
    expect(b26.visualState).toBe('idle');

    // 4. /favicon.ico returns 204
    const favRes = await fetch(`${baseUrl}/favicon.ico`);
    expect(favRes.status).toBe(204);

    mockProbeByClient.delete('cli-idle-26');
    await ext26.close();
  }, 30_000);

  it('resolves segment browser badges for online workers, persisted historical labels, and email fallbacks', () => {
    const makeWorker = (overrides: Partial<BrowserWorkerState>): BrowserWorkerState => ({
      clientId: 'cli-1',
      displayName: 'Chrome',
      browserProfileName: '6',
      alias: '',
      email: 'worker6@example.com',
      pageMode: 'flow',
      pageUrl: 'https://labs.google/fx/tools/flow',
      tabId: 101,
      online: true,
      supportsTabWorkers: true,
      supportsAutoReload: true,
      extensionId: 'ext-1',
      extensionVersion: '1.3.6',
      extensionBuildHash: 'hash',
      extensionOutdated: false,
      connectedAt: 1,
      lastHeartbeatAt: 1,
      visualState: 'idle',
      creditsBalance: 100,
      creditsReserved: 0,
      activeSegmentId: null,
      activeProjectName: null,
      activeSegmentLabel: null,
      activeProgress: 0,
      cooldownUntil: null,
      cooldownReason: null,
      recentFailures: 0,
      uploadedAssetHashes: [],
      services: {
        ...createDefaultBrowserServices(),
        flow: {
          ...createDefaultBrowserServices().flow,
          enabled: true,
          status: 'ready',
          tabId: 606,
        },
        vids: {
          ...createDefaultBrowserServices().vids,
          enabled: true,
          status: 'ready',
          tabId: 707,
        },
      },
      ...overrides,
    });

    const onlineNumeric = makeWorker({});
    const onlineAliased = makeWorker({
      clientId: 'cli-2',
      alias: '主力号-5',
      browserProfileName: '5',
      email: 'worker5@example.com',
      tabId: 202,
      services: {
        ...createDefaultBrowserServices(),
        flow: { ...createDefaultBrowserServices().flow, enabled: true, status: 'ready', tabId: 505 },
      },
    });
    const workers = [onlineNumeric, onlineAliased];

    // 1. Online numeric profile formats as "浏览器 6" and picks platform tabId
    const badge1 = resolveSegmentBrowserBadge(
      {
        assignedClientId: 'cli-1',
        assignedEmail: 'worker6@example.com',
        assignedBrowserLabel: null,
        assignedPlatform: 'flow',
      },
      workers,
    );
    expect(badge1?.label).toBe('浏览器 6');
    expect(badge1?.online).toBe(true);
    expect(badge1?.clientId).toBe('cli-1');
    expect(badge1?.focusTabId).toBe(606);

    // 2. Alias overrides numeric profile and picks vids tabId when assignedPlatform is vids
    const badge2 = resolveSegmentBrowserBadge(
      {
        assignedClientId: 'cli-2',
        assignedEmail: 'worker5@example.com',
        assignedBrowserLabel: '浏览器 5',
        assignedPlatform: 'vids',
      },
      workers,
    );
    expect(badge2?.label).toBe('主力号-5');
    expect(badge2?.online).toBe(true);
    expect(badge2?.focusTabId).toBe(202); // vids.tabId is null on onlineAliased -> falls back to matched.tabId

    // 3. Offline browser uses persisted assignedBrowserLabel, disables click-to-focus
    const badge3 = resolveSegmentBrowserBadge(
      {
        assignedClientId: 'cli-offline-8',
        assignedEmail: 'xuelancheng26@gmail.com',
        assignedBrowserLabel: '浏览器 8',
        assignedPlatform: 'flow',
      },
      workers,
    );
    expect(badge3?.label).toBe('浏览器 8');
    expect(badge3?.online).toBe(false);
    expect(badge3?.focusTabId).toBeNull();

    // 4. Historical segment with clientId offline & no assignedBrowserLabel falls back to short email
    const badge4 = resolveSegmentBrowserBadge(
      {
        assignedClientId: '38fce819-offline',
        assignedEmail: 'xuelancheng26@gmail.com',
        assignedBrowserLabel: null,
        assignedPlatform: 'flow',
      },
      workers,
    );
    expect(badge4?.label).toBe('xuelancheng26');
    expect(badge4?.online).toBe(false);
    expect(badge4?.focusTabId).toBeNull();

    // 5. Completely unassigned segment returns null
    expect(
      resolveSegmentBrowserBadge(
        {
          assignedClientId: null,
          assignedEmail: null,
          assignedBrowserLabel: null,
          assignedPlatform: null,
        },
        workers,
      ),
    ).toBeNull();
  });

  it('guards 0-credit Ultra against credits_exhausted infinite loop and clears stale same-account failoverNote on reclaim', async () => {
    const ultraEmail = 'ultra-loop-guard@example.com';
    mockProbeByClient.set('cli-ultra-guard', {
      email: ultraEmail,
      creditsBalance: 1,
      flowPlanTier: 'ultra',
    });
    const extUltra = await connectMockExtension({
      port: bridgePort,
      clientId: 'cli-ultra-guard',
      pageMode: 'flow',
      email: ultraEmail,
      tabId: 801,
    });
    mockExtensions.push(extUltra);
    await waitForCondition(() =>
      Boolean(
        orchestrator.getBrowsers().find((b) => b.clientId === 'cli-ultra-guard' && b.online),
      ),
    );
    await orchestrator.setBrowserModelLock('cli-ultra-guard', 'veo_3_1_lite_low_priority');

    const proj = await projectService.createProject({
      name: 'Zero Credit Loop Guard Project',
      languageId: 'my',
      rawScript: 'မင်္ဂလာပါ ခင်ဗျာ။',
      platform: 'flow',
      modelId: 'veo_3_1_lite_low_priority',
      autoGenerateSubtitles: false,
    });

    // 1. Continuous credits_exhausted on 0-credit Ultra applies cooldown on 1st failure (does NOT spin in tight loop!),
    //    and once retried past maxTransientRetries (2) with cooldowns cleared, stops safely in needs_check without zeroing balance.
    let failCount = 0;
    flowGenerateBehavior = async () => {
      failCount += 1;
      return {
        ok: false,
        email: ultraEmail,
        creditsBefore: 1,
        creditsAfter: 1,
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: null,
        failoverCode: 'credits_exhausted',
        error: 'Google Flow 点数不足警告',
      };
    };

    await orchestrator.start([proj.id]);
    await waitForCondition(() => {
      const w = orchestrator.getBrowsers().find((b) => b.clientId === 'cli-ultra-guard');
      return Boolean(w?.cooldownReason === 'zero_credit_warning_blocked' && failCount === 1);
    });
    // Ensure a second tick does NOT immediately spin into failCount === 2 while cooldown is active
    await sleep(180);
    expect(failCount).toBe(1);
    await orchestrator.stop();

    const workerAfterFirst = orchestrator.getBrowsers().find((b) => b.clientId === 'cli-ultra-guard')!;
    expect(workerAfterFirst.cooldownUntil).not.toBeNull();
    expect(workerAfterFirst.cooldownReason).toBe('zero_credit_warning_blocked');
    expect(workerAfterFirst.creditsBalance).toBe(1);
    expect(projectService.getProject(proj.id)!.segments[0]?.status).toBe('pending');
    expect(projectService.getProject(proj.id)!.segments[0]?.retryCount).toBe(1);

    // Attempt 2 waits in cooldown; stop cleanly, then attempt 3 exceeds maxTransientRetries=2 -> transitions to needs_check and stops pipeline!
    await apiFetch(`/api/browsers/cli-ultra-guard/clear-cooldown`, { method: 'POST' });
    await orchestrator.start([proj.id]);
    await waitForCondition(() => {
      const w = orchestrator.getBrowsers().find((b) => b.clientId === 'cli-ultra-guard');
      return Boolean(failCount === 2 && w?.cooldownReason === 'zero_credit_warning_blocked');
    });
    await orchestrator.stop();

    await apiFetch(`/api/browsers/cli-ultra-guard/clear-cooldown`, { method: 'POST' });
    await orchestrator.start([proj.id]);
    await waitForCondition(() => !orchestrator.getPipelineStatus().running);

    expect(failCount).toBe(3);
    const pausedProj = projectService.getProject(proj.id)!;
    expect(pausedProj.segments[0]?.status).toBe('needs_check');
    expect(pausedProj.segments[0]?.error).toContain('0 分无限刷模型');
    expect(pausedProj.segments[0]?.failoverNote).toBeNull();
    expect(orchestrator.getBrowsers().find((b) => b.clientId === 'cli-ultra-guard')!.creditsBalance).toBe(1);

    // 2. Same-account reclaim clears stale self failoverNote once claimed
    await apiFetch(`/api/browsers/cli-ultra-guard/clear-cooldown`, { method: 'POST' });
    const segId = projectService.getProject(proj.id)!.segments[0]!.id;
    await projectService.updateSegmentState(proj.id, segId, (seg) => ({
      ...seg,
      status: 'pending',
      retryCount: 0,
      failoverNote: `账号 ${ultraEmail} 积分不足，已静默切换其他可用浏览器`,
      error: null,
      updatedAt: Date.now(),
    }));

    let observedClaimNote: string | null | undefined = 'unset';
    flowGenerateBehavior = async (input) => {
      observedClaimNote = projectService
        .getProject(proj.id)
        ?.segments.find((s) => s.id === input.segmentId)?.failoverNote;
      const dlDir = path.join(rootDir, 'dl');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `ultra_recover_${input.segmentId}.mp4`);
      await copyFile(healthyClipA, dlFile);
      return {
        ok: true,
        email: ultraEmail,
        creditsBefore: 1,
        creditsAfter: 1,
        mediaId: 'mid_ultra_ok',
        downloadUrl: 'https://flow-content.google/video/ultra_ok.mp4',
        downloadedFilePath: dlFile,
      };
    };

    await projectService.patchSettings({ speechQa: { enabled: false } });
    await orchestrator.start([proj.id]);
    await waitForCondition(() => {
      const p = projectService.getProject(proj.id);
      return Boolean(p && !orchestrator.getPipelineStatus().running && p.segments[0]?.status === 'ready');
    });
    expect(observedClaimNote).toBeNull();
    expect(projectService.getProject(proj.id)!.segments[0]?.failoverNote).toBeNull();

    await projectService.patchSettings({ speechQa: { enabled: true } });
    await projectService.patchProject(proj.id, { selected: false });
    mockProbeByClient.delete('cli-ultra-guard');
    await extUltra.close();
  }, 45_000);

  it('manual claimBrowserClipsForProject reads original prompts for AI-summarized multi-segment tiles, retains QA-failed clips for user preview, and clears stale retrying status on needs_check', async () => {
    const prevVadHandler = mockVadHandler;
    const prevAlignHandler = mockAlignHandler;
    mockVadHandler = (msg) => {
      const audioPath = String(msg['audioPath'] ?? '');
      const isSeg3 = audioPath.includes('-seg-3');
      return {
        type: 'vadResult',
        requestId: msg['requestId'],
        vadIslands: isSeg3 ? [] : [{ startMs: 150, endMs: 5600 }],
      };
    };
    mockAlignHandler = (msg) => {
      const audioPath = String(msg['audioPath'] ?? '');
      const isSeg3 = audioPath.includes('-seg-3');
      return {
        type: 'result',
        requestId: msg['requestId'],
        cues: isSeg3
          ? []
          : [{ id: 'cue-1', index: 1, startMs: 150, endMs: 5500, text: 'ok', confidence: 0.92 }],
        diagnostics: [],
        durationMs: 8000,
        peaks: [0.2, 0.8, 0.4],
        vadIslands: isSeg3 ? [] : [{ startMs: 150, endMs: 5600 }],
        previewWavPath: null,
        elapsedMs: 10,
        activeExecutionProvider: 'cpu',
        executionProvider: 'cpu',
        fallbackReason: null,
      };
    };
    const email = 'claim-reuse@example.com';
    const pageUrl = 'https://flow.google.com/project/p-claim-reuse';
    mockProbeByClient.set('cli-claim-reuse', {
      email,
      creditsBalance: 51,
      flowPlanTier: 'ultra',
    });

    const seg1Text = 'အို သခင်ဘုရား၊ တိုင်းတစ်ပါးမှာ ရှိနေချိန်မှာလည်း ကူညီမစတော်မူပါ၊';
    const seg2Text = 'အို သခင်ဘုရား၊ အရာအားလုံးကို တစ်ယောက်တည်း ကြိတ်မှိတ်ခံစားနေရတာမျိုး ထပ်မဖြစ်စေပါနဲ့။';
    const seg3Text = 'မွေးရပ်မြေနဲ့ ဝေးကွာနေရသူ တစ်ဦးချင်းစီကို ပွေ့ဖက်ပေးတော်မူပါ၊';
    const proj = await projectService.createProject({
      name: 'Reuse Prompt Claim Project',
      languageId: 'my',
      rawScript: `${seg1Text}\n\n${seg2Text}\n\n${seg3Text}`,
      platform: 'flow',
      modelId: 'veo_3_1_lite_low_priority',
      autoGenerateSubtitles: false,
    });
    expect(proj.segments).toHaveLength(3);

    const readyClip1 = path.join(rootDir, 'fixtures', 'reuse-seg1-ready.mp4');
    await copyFile(healthyClipA, readyClip1);
    await projectService.updateSegmentState(proj.id, proj.segments[0]!.id, (s) => ({
      ...s,
      status: 'ready',
      progress: 100,
      assignedClientId: 'cli-claim-reuse',
      assignedEmail: email,
      videoPath: readyClip1,
      actualDurationMs: 8000,
      speechQaStatus: 'passed',
    }));
    // seg-2 and seg-3 failed Attempt 2 after QA retry -> stale retrying + videoPath null
    await projectService.updateSegmentState(proj.id, proj.segments[1]!.id, (s) => ({
      ...s,
      status: 'needs_check',
      awaitingClaim: true,
      assignedClientId: 'cli-claim-reuse',
      assignedEmail: email,
      qaRetryCount: 1,
      speechQaStatus: 'retrying',
      videoPath: null,
      error: 'Flow 未响应提交',
    }));
    await projectService.updateSegmentState(proj.id, proj.segments[2]!.id, (s) => ({
      ...s,
      status: 'needs_check',
      awaitingClaim: true,
      assignedClientId: 'cli-claim-reuse',
      assignedEmail: email,
      qaRetryCount: 0,
      speechQaStatus: 'retrying',
      videoPath: null,
      error: 'Flow 未响应提交',
    }));

    let readPromptsCalls = 0;
    let dlSeq = 0;
    // An unrelated ready account appears before the owner in the browser pool.
    let unrelatedScans = 0;
    mockProbeByClient.set('cli-unrelated', { email: 'first@example.com', flowPlanTier: 'pro', creditsBalance: 0 });
    const unrelated = await connectMockExtension({
      port: bridgePort, clientId: 'cli-unrelated', pageMode: 'flow', email: 'first@example.com',
      tabId: 880, pageUrl, capabilities: ['tab-workers-v1', 'cdp-relay-v1'],
      onCommand: async (command, payload) => {
        if (command === 'tabs.listAll') return { tabs: [{ tabId: 880, url: pageUrl, title: 'Flow', active: true }] };
        if (command === 'tabWorker.ensure') return { tabId: 880, url: pageUrl, workerKey: payload['workerKey'], reused: true };
        if (command === 'tabWorker.call' && payload['method'] === 'scanVideoTiles') {
          unrelatedScans++;
          return { ok: true, result: { url: pageUrl, tiles: [] } };
        }
        if (command === 'tabWorker.call') return {
          ok: true, result: { email: 'first@example.com', creditsBalance: 0, url: pageUrl,
            planTier: 'pro', activeModelId: 'omni_1_2_flash', activeModelCost: 15, activeDurations: [8], probedModels: [] },
        };
        return {};
      },
    });
    mockExtensions.push(unrelated);
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST', body: JSON.stringify({ clientId: 'cli-unrelated', serviceId: 'flow', enabled: true }),
    });
    await waitForCondition(() => orchestrator.getBrowsers().some(w => w.clientId === 'cli-unrelated' && w.services.flow.status === 'ready'));
    const ext = await connectMockExtension({
      port: bridgePort,
      clientId: 'cli-claim-reuse',
      pageMode: 'flow',
      email,
      tabId: 881,
      pageUrl,
      capabilities: ['tab-workers-v1', 'cdp-relay-v1'],
      onCommand: async (command, payload, ws) => {
        if (command === 'tabs.listAll') {
          return {
            tabs: [{ tabId: 881, url: pageUrl, title: 'Google Flow', active: true }],
          };
        }
        if (command === 'tabWorker.ensure') {
          return {
            tabId: 881,
            url: pageUrl,
            title: 'Google Flow',
            workerKey: payload['workerKey'],
            workerVersion: '1.3.14',
            reused: true,
            created: false,
            loginRequired: false,
          };
        }
        if (command === 'tabWorker.call') {
          const method = String(payload['method'] ?? '');
          if (method === 'scanVideoTiles') {
            return {
              ok: true,
              result: {
                url: pageUrl,
                errorTileCount: 0,
                gateError: false,
                tiles: [
                  {
                    index: 0,
                    tileId: null,
                    mediaId: null,
                    asbToken: 'asb:ANqvLO_tile0_seg3',
                    imgSrc: null,
                    videoSrc: 'https://flow.google.com/asb/ANqvLO_tile0_seg3=mm,22,15',
                    durationSec: 8.01,
                    promptAria: 'Person speaking Burmese in studio',
                    hasProgress: false,
                    hasError: false,
                  },
                  {
                    index: 1,
                    tileId: null,
                    mediaId: null,
                    asbToken: 'asb:ANqvLO_tile1_seg2',
                    imgSrc: null,
                    videoSrc: 'https://flow.google.com/asb/ANqvLO_tile1_seg2=mm,22,15',
                    durationSec: 8.01,
                    promptAria: 'Person reciting Burmese dialogue',
                    hasProgress: false,
                    hasError: false,
                  },
                  {
                    index: 2,
                    tileId: null,
                    mediaId: null,
                    asbToken: 'asb:ANqvLO_tile2_seg1_rotated',
                    imgSrc: null,
                    videoSrc: 'https://flow.google.com/asb/ANqvLO_tile2_seg1_rotated=mm,22,15',
                    durationSec: 8.01,
                    promptAria: 'Burmese speaker reading script',
                    hasProgress: false,
                    hasError: false,
                  },
                ],
              },
            };
          }
          if (method === 'readTileOriginalPrompts') {
            readPromptsCalls += 1;
            return {
              ok: true,
              result: {
                ok: true,
                items: [
                  { index: 0, tileId: null, asbToken: 'asb:ANqvLO_tile0_seg3', mediaId: null, originalPrompt: `台词：“${seg3Text}”` },
                  { index: 1, tileId: null, asbToken: 'asb:ANqvLO_tile1_seg2', mediaId: null, originalPrompt: `台词：“${seg2Text}”` },
                  { index: 2, tileId: null, asbToken: 'asb:ANqvLO_tile2_seg1_rotated', mediaId: null, originalPrompt: `台词：“${seg1Text}”` },
                ],
              },
            };
          }
          return {
            ok: true,
            result: {
              email,
              creditsBalance: 51,
              url: pageUrl,
              planTier: 'ultra',
              activeModelId: 'veo_3_1_lite_low_priority',
              activeModelLabel: 'Veo 3.1 - Lite [Lower Priority]',
              activeModelCost: 0,
              activeDurations: [8],
              probedModels: [],
            },
          };
        }
        if (command === 'download.start') {
          dlSeq += 1;
          const dlDir = path.join(rootDir, 'dl');
          await mkdir(dlDir, { recursive: true });
          const dlFile = path.join(dlDir, `reuse_claim_${dlSeq}_${Date.now()}.mp4`);
          // Tile 0 (seg-3) uses silentClip (triggers Speech QA fail even with qaRetryCount=0 -> MUST retain on manual claim!),
          // Tile 1 (seg-2) uses healthyClipB (passes -> ready!)
          const urlStr = String(payload['url'] ?? '');
          await copyFile(urlStr.includes('seg3') ? silentClip : healthyClipB, dlFile);
          const corrId = String(payload['correlationId'] ?? '');
          const dlId = 9600 + dlSeq;
          setTimeout(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'download_event',
                  downloadId: dlId,
                  correlationId: corrId,
                  state: 'complete',
                  filename: dlFile,
                }),
              );
            }
          }, 20);
          return { downloadId: dlId };
        }
        return {};
      },
    });
    mockExtensions.push(ext);
    await apiFetch('/api/browser-services/toggle', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'cli-claim-reuse', serviceId: 'flow', enabled: true }),
    });
    await waitForCondition(() => {
      const b = orchestrator.getBrowsers().find((w) => w.clientId === 'cli-claim-reuse');
      return Boolean(b && b.services.flow.status === 'ready');
    });

    // Manual claim via HTTP API (silent !== true)
    const claimHttp = await apiFetch<{
      claimedCount: number;
      needsCheckClaimedCount?: number;
      ambiguousCount: number;
    }>(`/api/projects/${proj.id}/claim-browser-clips`, { method: 'POST' });
    expect(claimHttp.status).toBe(200);
    expect(unrelatedScans).toBeGreaterThan(0);
    expect(readPromptsCalls).toBe(1);
    expect(claimHttp.data.claimedCount).toBe(2);
    expect(claimHttp.data.needsCheckClaimedCount).toBe(0);
    expect(claimHttp.data.ambiguousCount).toBe(0);

    const updatedProj = projectService.getProject(proj.id)!;
    // seg-2 passed -> ready with local clip
    expect(updatedProj.segments[1]?.status).toBe('ready');
    expect(updatedProj.segments[1]?.videoPath).toBeTruthy();
    expect(existsSync(updatedProj.segments[1]!.videoPath!)).toBe(true);
    expect(updatedProj.segments[2]?.status).toBe('ready');
    expect(updatedProj.segments[2]?.qaRetryCount).toBe(0);
    expect(updatedProj.segments[2]?.speechQaStatus).toBe('failed');
    expect(updatedProj.segments[2]?.videoPath).toBeTruthy();
    expect(existsSync(updatedProj.segments[2]!.videoPath!)).toBe(true);

    // Also verify handleSegmentFailure clears stale speechQaStatus='retrying' when moving to needs_check
    const failProj = await projectService.createProject({
      name: 'Clear Stale Retrying Project',
      languageId: 'my',
      rawScript: seg2Text,
      platform: 'flow',
      modelId: 'veo_3_1_lite_low_priority',
      autoGenerateSubtitles: false,
    });
    await projectService.updateSegmentState(failProj.id, failProj.segments[0]!.id, (s) => ({
      ...s,
      qaRetryCount: 1,
      speechQaStatus: 'retrying',
    }));
    flowGenerateBehavior = async () => ({
      ok: false,
      email,
      creditsBefore: 51,
      creditsAfter: null,
      mediaId: null,
      downloadUrl: null,
      downloadedFilePath: null,
      alreadySubmitted: true,
      errorCode: 'FLOW_SUBMIT_NOT_ACCEPTED',
      error: 'Flow 未响应提交',
    });
    await orchestrator.start([failProj.id]);
    await waitForCondition(() => !orchestrator.getPipelineStatus().running);
    const failedSeg = projectService.getProject(failProj.id)!.segments[0]!;
    expect(failedSeg.status).toBe('needs_check');
    expect(failedSeg.speechQaStatus).toBe('failed');

    await projectService.patchProject(proj.id, { selected: false });
    await projectService.patchProject(failProj.id, { selected: false });
    await unrelated.close();
    mockProbeByClient.delete('cli-unrelated');
    mockProbeByClient.delete('cli-claim-reuse');
    mockVadHandler = prevVadHandler;
    mockAlignHandler = prevAlignHandler;
    await ext.close();
  }, 45_000);
});
