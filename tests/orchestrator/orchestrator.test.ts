import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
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
import { WsGateway } from '../../src/infrastructure/bridge/ws-gateway.js';
import { AudioStreamServer } from '../../src/infrastructure/media/audio-stream-server.js';
import { ComponentManager } from '../../src/infrastructure/media/component-manager.js';
import { PersistenceClient } from '../../src/infrastructure/persistence/persistence-client.js';
import { resolveFfmpegPath } from '../../src/infrastructure/subtitle/ffmpeg-audio.js';
import { StudioHttpApiServer } from '../../src/server/http-api.js';
import type {
  AddProjectAssetsResponse,
  ClaimBrowserClipsResponse,
  HandoffSubtitleResponse,
  ImportClipboardProjectsResponse,
  NoticeEventPayload,
  ReloadBrowserTabResponse,
  ReloadExtensionsResponse,
  StudioSnapshot,
} from '../../src/shared/api-contract.js';
import { BRIDGE_WS_PATH, SSE_EVENTS } from '../../src/shared/ipc-channels.js';
import type { PlatformId } from '../../src/shared/platform-models.js';
import type {
  BrowserWorkerState,
  CreditCalibrationSuggestion,
  StudioSettings,
  SubtitleBatchRow,
  VideoProject,
} from '../../src/shared/types.js';

// Valid 1x1 red PNG bytes (67 bytes)
const TINY_PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

// Valid 1x1 green PNG bytes (67 bytes, distinct SHA-256)
const TINY_PNG_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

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

interface MockExtensionConnection {
  ws: WebSocket;
  clientId: string;
  cleanupCalls: number;
  commands: Array<{ command: string; payload: Record<string, unknown> }>;
  close(): Promise<void>;
}

async function connectMockExtension(params: {
  port: number;
  clientId: string;
  pageMode: PlatformId;
  email: string;
  tabId: number;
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
  const conn: MockExtensionConnection = {
    ws,
    clientId: params.clientId,
    cleanupCalls: 0,
    commands: [],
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
          extensionVersion: params.capabilities ? '1.1.0' : '1.0.0',
          capabilities: params.capabilities ?? [],
          pageMode: params.pageMode,
          pageUrl:
            params.pageMode === 'vids'
              ? 'https://docs.google.com/videos/d/test/edit'
              : 'https://flow.google.com/project/test',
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
        conn.commands.push({ command, payload });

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

        if (command === 'cleanup') {
          conn.cleanupCalls += 1;
          ws.send(
            JSON.stringify({
              type: 'response',
              requestId,
              ok: true,
              data: { detachedTabIds: [], closedTabIds: [] },
            }),
          );
          return;
        }
        ws.send(
          JSON.stringify({
            type: 'response',
            requestId,
            ok: true,
            data: {},
          }),
        );
      }
    });
  });

  return conn;
}

describe('Orchestrator, HTTP/SSE API & Multi-Browser Pipeline Integration', () => {
  let rootDir: string;
  let sampleClipA: string;
  let sampleClipB: string;
  let sampleClipA8s: string;
  let sampleClipB8s: string;
  let sampleImgA: string;
  let sampleImgB: string;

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

  const mockExtensions: MockExtensionConnection[] = [];
  const recordedNotices: NoticeEventPayload[] = [];
  const recordedCalibrations: CreditCalibrationSuggestion[] = [];

  // Configurable mock driver handlers for each scenario
  let mockFlowBalances = new Map<string, { email: string; credits: number }>();
  let flowGenerateCalls: OrchestratorDriverInput[] = [];
  let vidsGenerateCalls: OrchestratorDriverInput[] = [];
  let flowGenerateBehavior: (
    input: OrchestratorDriverInput,
  ) => Promise<OrchestratorDriverResult>;
  let vidsGenerateBehavior: (
    input: OrchestratorDriverInput,
  ) => Promise<OrchestratorDriverResult>;

  const apiFetch = async <T = unknown>(
    route: string,
    init: RequestInit & { token?: string | null } = {},
  ): Promise<{ status: number; data: T; response: Response }> => {
    const headers = new Headers(init.headers);
    if (init.token !== null) {
      headers.set('Authorization', `Bearer ${init.token ?? authToken}`);
    }
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const response = await fetch(`${baseUrl}${route}`, {
      ...init,
      headers,
    });
    const text = await response.text();
    let data: unknown = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // Keep raw text when not JSON.
    }
    return { status: response.status, data: data as T, response };
  };

  beforeAll(async () => {
    rootDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-orchestrator-test-'));
    const fixturesDir = path.join(rootDir, 'fixtures');
    await mkdir(fixturesDir, { recursive: true });

    sampleImgA = path.join(fixturesDir, 'frame-a.png');
    sampleImgB = path.join(fixturesDir, 'frame-b.png');
    await writeFile(sampleImgA, TINY_PNG_A);
    await writeFile(sampleImgB, TINY_PNG_B);

    // Generate real 4-second and 8-second MP4 clips so mock Flow outputs match requested 3–6s vs 8s durations
    sampleClipA = path.join(fixturesDir, 'clip-a.mp4');
    sampleClipB = path.join(fixturesDir, 'clip-b.mp4');
    sampleClipA8s = path.join(fixturesDir, 'clip-a-8s.mp4');
    sampleClipB8s = path.join(fixturesDir, 'clip-b-8s.mp4');
    await Promise.all([
      generateSyntheticMp4(sampleClipA, 4, 'blue', 440),
      generateSyntheticMp4(sampleClipB, 4, 'green', 554),
      generateSyntheticMp4(sampleClipA8s, 8, 'blue', 440),
      generateSyntheticMp4(sampleClipB8s, 8, 'green', 554),
    ]);

    const dataDir = path.join(rootDir, 'user-data');
    const modelsDir = path.join(dataDir, 'models');
    const runtimeDir = path.join(dataDir, 'runtime');
    const assetCacheDir = path.join(dataDir, 'asset-cache');
    const outputRootDir = path.join(dataDir, 'outputs');
    const previewCacheDir = path.join(dataDir, 'audio-preview');
    const tempDir = path.join(dataDir, 'temp');

    persistence = await PersistenceClient.open({ directory: dataDir, inProcess: true });
    eventHub = new StudioEventHub({ heartbeatIntervalMs: 15_000 });
    eventHub.onEvent((name, payload) => {
      if (name === SSE_EVENTS.notice) {
        recordedNotices.push(payload as NoticeEventPayload);
      } else if (name === SSE_EVENTS.creditCalibrationSuggested) {
        recordedCalibrations.push(payload as CreditCalibrationSuggestion);
      }
    });

    componentManager = new ComponentManager({
      modelsDir,
      runtimeDir,
      legacyModelsDirs: [],
      searchSystemPath: true,
    });
    audioServer = new AudioStreamServer();
    await audioServer.ensureStarted();

    projectService = new ProjectService({
      persistence,
      eventHub,
      assetCacheRootDir: assetCacheDir,
      version: '1.0.0-test',
      getFfmpegPath: async () => (await componentManager.resolvePaths()).ffmpegPath,
    });
    await projectService.initialize();

    subtitleStudioService = new SubtitleStudioService({
      persistence,
      componentManager,
      audioServer,
      previewCacheDir,
      utilityProcessFork: null,
      getDefaultLanguageId: () => projectService.getSettings().defaultLanguageId,
    });

    flowGenerateBehavior = async (input) => {
      const downloadsDir = path.join(rootDir, 'mock-downloads');
      await mkdir(downloadsDir, { recursive: true });
      const dlFile = path.join(downloadsDir, `${input.segmentId}_${Date.now()}.mp4`);
      await copyFile(input.segmentIndex % 2 === 0 ? sampleClipA : sampleClipB, dlFile);
      const acct = mockFlowBalances.get(input.clientId);
      const before = acct?.credits ?? 100;
      const after = Math.max(0, before - 12);
      if (acct) acct.credits = after;
      return {
        ok: true,
        email: acct?.email ?? 'rich@example.com',
        creditsBefore: before,
        creditsAfter: after,
        mediaId: `media_${input.segmentId}`,
        downloadUrl: `https://flow-content.google/video/${input.segmentId}.mp4`,
        downloadedFilePath: dlFile,
      };
    };

    vidsGenerateBehavior = async (input) => {
      const downloadsDir = path.join(rootDir, 'mock-downloads');
      await mkdir(downloadsDir, { recursive: true });
      const dlFile = path.join(downloadsDir, `vids_${input.segmentId}_${Date.now()}.mp4`);
      await copyFile(sampleClipA, dlFile);
      return {
        ok: true,
        email: null,
        creditsBefore: null,
        creditsAfter: null,
        mediaId: `vids_${input.segmentId}`,
        downloadUrl: 'https://docs.google.com/videos/mock.mp4',
        downloadedFilePath: dlFile,
      };
    };

    const mockFlowDriver: OrchestratorAutomationDriver = {
      platform: 'flow',
      probeAccount: async (clientId) => {
        const acct = mockFlowBalances.get(clientId);
        return {
          email: acct?.email ?? null,
          creditsBalance: acct ? acct.credits : null,
        };
      },
      generate: async (input) => {
        flowGenerateCalls.push(input);
        return flowGenerateBehavior(input);
      },
    };

    const mockVidsDriver: OrchestratorAutomationDriver = {
      platform: 'vids',
      probeAccount: async () => ({ email: null, creditsBalance: null }),
      generate: async (input) => {
        vidsGenerateCalls.push(input);
        return vidsGenerateBehavior(input);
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
      defaultOutputRootDir: outputRootDir,
      tempDir,
      watchdogIntervalMs: 120,
      driverFactory: (platform) => (platform === 'vids' ? mockVidsDriver : mockFlowDriver),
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

  it('enforces auth token (401), handles project CRUD, clipboard import, live patch, assets add/remove & SSE', async () => {
    // 1. Unauthorized requests must be rejected with 401
    const unauthSnap = await apiFetch('/api/snapshot', { token: null });
    expect(unauthSnap.status).toBe(401);

    const wrongTokenSnap = await apiFetch('/api/snapshot', { token: 'invalid-token-xyz' });
    expect(wrongTokenSnap.status).toBe(401);

    const unauthEvents = await apiFetch('/api/events', { token: null });
    expect(unauthEvents.status).toBe(401);

    // 2. Authorized SSE connection receives initial snapshot
    const sseAbort = new AbortController();
    const sseRes = await fetch(
      `${baseUrl}/api/events?token=${encodeURIComponent(authToken)}`,
      { signal: sseAbort.signal },
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    const firstText = Buffer.from(firstChunk.value!).toString('utf8');
    expect(firstText).toContain('event: snapshot');
    sseAbort.abort();
    await reader.cancel().catch(() => undefined);

    // 3. Manual create project via POST /api/projects
    const createdRes = await apiFetch<VideoProject>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({
        name: '手动测试项目',
        languageId: 'en',
        rawScript: 'Hello world segment one /// Second segment voiceover',
        platform: 'flow',
        modelId: 'veo_3_1_fast',
        resolution: '720p',
      }),
    });
    expect(createdRes.status).toBe(201);
    const manualProj = createdRes.data;
    expect(manualProj.modelId).toBe('omni_1_2_flash');
    expect(manualProj.segments).toHaveLength(2);
    // Two short EN phrases snap to 3s on Omni 1.2 Flash [3..10] -> 9 credits each = 18 total
    expect(manualProj.estimatedTotalCredits).toBe(18);

    // 4. Patch segment customPromptOverride, then live-patch project and verify override preserved
    const firstSegId = manualProj.segments[0]!.id;
    const segPatchRes = await apiFetch<VideoProject>(
      `/api/projects/${manualProj.id}/segments/${firstSegId}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          customPromptOverride: 'Custom cinematic override prompt for seg 1',
        }),
      },
    );
    expect(segPatchRes.status).toBe(200);
    expect(segPatchRes.data.segments[0]!.customPromptOverride).toBe(
      'Custom cinematic override prompt for seg 1',
    );
    expect(segPatchRes.data.segments[0]!.renderedPrompt).toBe(
      'Custom cinematic override prompt for seg 1',
    );

    const projPatchRes = await apiFetch<VideoProject>(`/api/projects/${manualProj.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        resolution: '1080p',
      }),
    });
    expect(projPatchRes.status).toBe(200);
    expect(projPatchRes.data.resolution).toBe('1080p');
    // Two 3s segments on Omni 1.2 Flash at 1080p -> 18 credits each = 36 total
    expect(projPatchRes.data.estimatedTotalCredits).toBe(36);
    expect(projPatchRes.data.segments[0]!.customPromptOverride).toBe(
      'Custom cinematic override prompt for seg 1',
    );

    // 5. Add local assets (with SHA-256 deduplication), serve via /api/assets, and delete asset
    const addAssetsRes = await apiFetch<AddProjectAssetsResponse>(
      `/api/projects/${manualProj.id}/assets/local`,
      {
        method: 'POST',
        body: JSON.stringify({
          sources: [sampleImgA, sampleImgA, sampleImgB],
        }),
      },
    );
    expect(addAssetsRes.status).toBe(200);
    expect(addAssetsRes.data.addedCount).toBe(2);
    expect(addAssetsRes.data.deduplicatedCount).toBe(1);
    expect(addAssetsRes.data.project.assets).toHaveLength(2);

    const assetA = addAssetsRes.data.project.assets[0]!;
    const thumbRes = await fetch(
      `${baseUrl}/api/assets/${manualProj.id}/${assetA.id}?token=${encodeURIComponent(authToken)}`,
    );
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers.get('content-type')).toBe('image/png');
    const thumbBytes = Buffer.from(await thumbRes.arrayBuffer());
    expect(thumbBytes.equals(TINY_PNG_A)).toBe(true);

    const delAssetRes = await apiFetch<VideoProject>(
      `/api/projects/${manualProj.id}/assets/${assetA.id}`,
      { method: 'DELETE' },
    );
    expect(delAssetRes.status).toBe(200);
    expect(delAssetRes.data.assets).toHaveLength(1);

    // 6. Clipboard bulk import (remembers mapping + collects bad-link warnings without crashing)
    const importRes = await apiFetch<ImportClipboardProjectsResponse>(
      '/api/projects/import-clipboard',
      {
        method: 'POST',
        body: JSON.stringify({
          mapping: { nameCol: 0, scriptCol: 1, imageCol: 2, hasHeaderRow: true },
          languageId: 'en',
          rows: [
            {
              name: '表格行 A',
              rawScript: 'Row A narration script',
              imageSources: [sampleImgA, 'file:///etc/passwd'],
            },
            {
              name: '表格行 B',
              rawScript: 'Row B narration script',
            },
          ],
        }),
      },
    );
    expect(importRes.status).toBe(201);
    expect(importRes.data.projects).toHaveLength(2);
    expect(importRes.data.projects[0]!.assets).toHaveLength(1);
    expect(importRes.data.warnings.length).toBeGreaterThanOrEqual(1);

    const settingsRes = await apiFetch<StudioSettings>('/api/settings');
    expect(settingsRes.status).toBe(200);
    expect(settingsRes.data.clipboardMapping.hasHeaderRow).toBe(true);

    // 7. Clean up projects created in this test so later pipeline tests start clean
    for (const p of [manualProj, ...importRes.data.projects]) {
      const delRes = await apiFetch(`/api/projects/${p.id}`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
    }
  });

  it('silently skips zero-credit Flow accounts (depleted_silent, ZERO error notice) while funded account finishes task', async () => {
    recordedNotices.length = 0;
    flowGenerateCalls = [];
    mockFlowBalances = new Map([
      ['flow-empty', { email: 'empty@example.com', credits: 0 }],
      ['flow-rich', { email: 'rich@example.com', credits: 100 }],
    ]);

    const extEmpty = await connectMockExtension({
      port: bridgePort,
      clientId: 'flow-empty',
      pageMode: 'flow',
      email: 'empty@example.com',
      tabId: 101,
    });
    const extRich = await connectMockExtension({
      port: bridgePort,
      clientId: 'flow-rich',
      pageMode: 'flow',
      email: 'rich@example.com',
      tabId: 102,
    });
    mockExtensions.push(extEmpty, extRich);

    await waitForCondition(() => {
      const browsers = orchestrator.getBrowsers();
      const empty = browsers.find((b) => b.clientId === 'flow-empty');
      const rich = browsers.find((b) => b.clientId === 'flow-rich');
      return empty?.creditsBalance === 0 && rich?.creditsBalance === 100;
    });

    const projRes = await apiFetch<VideoProject>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({
        name: '静默积分测试',
        languageId: 'en',
        rawScript: 'Single segment funded flow narration',
        platform: 'flow',
        modelId: 'veo_3_1_fast',
        resolution: '720p',
      }),
    });
    expect(projRes.status).toBe(201);
    const projId = projRes.data.id;

    const startRes = await apiFetch('/api/pipeline/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [projId] }),
    });
    expect(startRes.status).toBe(200);

    await waitForCondition(() => {
      const p = projectService.getProject(projId);
      return p?.status === 'done' && !orchestrator.getPipelineStatus().running;
    });

    const finalProj = projectService.getProject(projId)!;
    expect(finalProj.segments[0]!.status).toBe('ready');
    expect(finalProj.segments[0]!.assignedClientId).toBe('flow-rich');
    expect(finalProj.segments[0]!.assignedEmail).toBe('rich@example.com');

    // Empty account NEVER ran generate, has ZERO failures, sits silently in depleted_silent
    expect(flowGenerateCalls.every((c) => c.clientId === 'flow-rich')).toBe(true);
    const browsersRes = await apiFetch<BrowserWorkerState[]>('/api/browsers');
    const emptyWorker = browsersRes.data.find((b) => b.clientId === 'flow-empty')!;
    expect(emptyWorker.visualState).toBe('depleted_silent');
    expect(emptyWorker.recentFailures).toBe(0);

    // ZERO error or warn notices emitted for depleted credits!
    const alertNotices = recordedNotices.filter(
      (n) => n.level === 'error' || n.level === 'warn',
    );
    expect(alertNotices).toHaveLength(0);

    await apiFetch(`/api/projects/${projId}`, { method: 'DELETE' });
  });

  it('handles Vids quota failover with lightweight cooldown and re-uploads missing image on takeover worker', async () => {
    vidsGenerateCalls = [];

    // Disable overflow to Flow so Vids task stays on Vids pool for failover verification
    await apiFetch('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ allowVidsOverflowToFlow: false }),
    });

    const extVids1 = await connectMockExtension({
      port: bridgePort,
      clientId: 'vids-worker-1',
      pageMode: 'vids',
      email: 'vids1@example.com',
      tabId: 201,
    });
    const extVids2 = await connectMockExtension({
      port: bridgePort,
      clientId: 'vids-worker-2',
      pageMode: 'vids',
      email: 'vids2@example.com',
      tabId: 202,
    });
    mockExtensions.push(extVids1, extVids2);

    const projRes = await apiFetch<VideoProject>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Vids 切换容错测试',
        languageId: 'en',
        rawScript: 'Vids failover test clip narration',
        platform: 'vids',
        modelId: 'vids_default',
        imageSources: [sampleImgA],
      }),
    });
    expect(projRes.status).toBe(201);
    const proj = projRes.data;
    const expectedAssetSha = proj.assets[0]!.sha256;
    expect(expectedAssetSha).toBeTruthy();

    let firstFailoverObserved = false;
    let takeoverMissingHashVerified = false;

    vidsGenerateBehavior = async (input) => {
      if (input.clientId === 'vids-worker-1') {
        firstFailoverObserved = true;
        return {
          ok: false,
          email: 'vids1@example.com',
          creditsBefore: null,
          creditsAfter: null,
          mediaId: null,
          downloadUrl: null,
          downloadedFilePath: null,
          failoverCode: 'vids_quota_exceeded',
          error: 'Google Vids daily limit reached',
        };
      }
      // Takeover worker must NOT claim the asset hash was already uploaded
      if (
        input.startAssetSha256 === expectedAssetSha &&
        !input.workerUploadedAssetHashes.includes(expectedAssetSha)
      ) {
        takeoverMissingHashVerified = true;
      }
      const downloadsDir = path.join(rootDir, 'mock-downloads');
      await mkdir(downloadsDir, { recursive: true });
      const dlFile = path.join(downloadsDir, `vids_takeover_${Date.now()}.mp4`);
      await copyFile(sampleClipA, dlFile);
      return {
        ok: true,
        email: 'vids2@example.com',
        creditsBefore: null,
        creditsAfter: null,
        mediaId: 'vids_ok_media',
        downloadUrl: 'https://docs.google.com/videos/ok.mp4',
        downloadedFilePath: dlFile,
      };
    };

    await apiFetch('/api/pipeline/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [proj.id] }),
    });

    await waitForCondition(() => {
      const p = projectService.getProject(proj.id);
      return p?.status === 'done' && !orchestrator.getPipelineStatus().running;
    });

    expect(firstFailoverObserved).toBe(true);
    expect(takeoverMissingHashVerified).toBe(true);

    const finished = projectService.getProject(proj.id)!;
    expect(finished.segments[0]!.status).toBe('ready');
    expect(finished.segments[0]!.assignedClientId).toBe('vids-worker-2');
    expect(finished.segments[0]!.failoverNote).toContain('vids_quota_exceeded');
    expect(finished.segments[0]!.failoverNote).toContain('已由其他浏览器接管');

    const browsers = (await apiFetch<BrowserWorkerState[]>('/api/browsers')).data;
    const worker1 = browsers.find((b) => b.clientId === 'vids-worker-1')!;
    const worker2 = browsers.find((b) => b.clientId === 'vids-worker-2')!;
    expect(worker1.visualState).toBe('cooldown');
    expect(worker1.cooldownUntil).not.toBeNull();
    expect(worker1.cooldownReason).toBe('vids_quota_exceeded');
    expect(worker2.uploadedAssetHashes).toContain(expectedAssetSha);

    // Clear cooldown via HTTP API
    const clearRes = await apiFetch<BrowserWorkerState>(
      '/api/browsers/vids-worker-1/clear-cooldown',
      { method: 'POST' },
    );
    expect(clearRes.status).toBe(200);
    expect(clearRes.data.visualState).toBe('idle');
    expect(clearRes.data.cooldownUntil).toBeNull();

    await apiFetch(`/api/projects/${proj.id}`, { method: 'DELETE' });
  });

  it('auto-concatenates multi-clip project with real FFmpeg, hands off to Page 2, and calibrates drifted credits', async () => {
    recordedCalibrations.length = 0;
    flowGenerateCalls = [];

    // Give flow-rich plenty of credits and simulate actual spend of 15 vs configured 12
    mockFlowBalances.set('flow-rich', { email: 'rich@example.com', credits: 100 });
    orchestrator.ledger.updateBalance('rich@example.com', 100);

    flowGenerateBehavior = async (input) => {
      const downloadsDir = path.join(rootDir, 'mock-downloads');
      await mkdir(downloadsDir, { recursive: true });
      const dlFile = path.join(downloadsDir, `concat_${input.segmentIndex}_${Date.now()}.mp4`);
      await copyFile(input.segmentIndex === 0 ? sampleClipA : sampleClipB, dlFile);

      const acct = mockFlowBalances.get(input.clientId)!;
      const before = acct.credits;
      const after = Math.max(0, before - 15); // Real delta = 15 (configured = 12)
      acct.credits = after;
      return {
        ok: true,
        email: acct.email,
        creditsBefore: before,
        creditsAfter: after,
        mediaId: `cal_media_${input.segmentId}`,
        downloadUrl: `https://flow-content.google/video/${input.segmentId}.mp4`,
        downloadedFilePath: dlFile,
      };
    };

    const projRes = await apiFetch<VideoProject>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({
        name: '双片段成片合并与校准测试',
        languageId: 'en',
        rawScript: 'First segment Burmese voiceover line /// Second segment voiceover closing',
        platform: 'flow',
        modelId: 'veo_3_1_fast',
        resolution: '720p',
        autoGenerateSubtitles: false,
      }),
    });
    expect(projRes.status).toBe(201);
    const proj = projRes.data;
    expect(proj.segments).toHaveLength(2);

    await apiFetch('/api/pipeline/start', {
      method: 'POST',
      body: JSON.stringify({ projectIds: [proj.id] }),
    });

    await waitForCondition(() => {
      const p = projectService.getProject(proj.id);
      return p?.status === 'done' && !orchestrator.getPipelineStatus().running;
    }, 30_000);

    // 1. Verify real FFmpeg concatenation result
    const doneProj = projectService.getProject(proj.id)!;
    expect(doneProj.status).toBe('done');
    expect(doneProj.finalVideoPath).toBeTruthy();
    expect(existsSync(doneProj.finalVideoPath!)).toBe(true);
    const finalStat = await stat(doneProj.finalVideoPath!);
    expect(finalStat.size).toBeGreaterThan(2048);
    expect(['copy', 'reencode']).toContain(doneProj.concatModeUsed);
    expect(doneProj.finalVideoDurationMs).not.toBeNull();
    expect(doneProj.finalVideoDurationMs!).toBeGreaterThan(6_000);

    // 2. Verify Page 2 subtitle handoff creates a properly labeled persisted SubtitleBatchRow
    const handoffRes = await apiFetch<HandoffSubtitleResponse>(
      `/api/projects/${proj.id}/handoff-subtitle`,
      { method: 'POST' },
    );
    expect(handoffRes.status).toBe(200);
    expect(handoffRes.data.row.audioPath).toBe(doneProj.finalVideoPath);
    expect(handoffRes.data.row.sourceProjectLabel).toBe(
      `来自视频制片 #${doneProj.orderIndex + 1}`,
    );
    expect(handoffRes.data.row.rawScript).toBe(doneProj.rawScript);
    expect(handoffRes.data.row.scriptLines).toHaveLength(2);

    const rowsRes = await apiFetch<SubtitleBatchRow[]>('/api/subtitle-rows');
    expect(rowsRes.status).toBe(200);
    expect(rowsRes.data.some((r) => r.id === handoffRes.data.row.id)).toBe(true);

    // 3. Verify credit calibration suggestion emitted after 2 consecutive 15 vs 12 deltas on omni_1_2_flash 4s
    expect(recordedCalibrations.length).toBeGreaterThanOrEqual(1);
    const suggestion = recordedCalibrations[recordedCalibrations.length - 1]!;
    expect(suggestion.modelId).toBe('omni_1_2_flash');
    expect(suggestion.resolution).toBe('720p');
    expect(suggestion.durationSec).toBe(4);
    expect(suggestion.configuredCost).toBe(12);
    expect(suggestion.observedCost).toBe(15);
    expect(suggestion.sampleCount).toBeGreaterThanOrEqual(2);

    const snapBefore = (await apiFetch<StudioSnapshot>('/api/snapshot')).data;
    expect(snapBefore.calibrationSuggestions.length).toBeGreaterThanOrEqual(1);

    // 4. Apply calibration via HTTP API and verify settings.modelSpecs updated
    const applyRes = await apiFetch<StudioSettings>('/api/credits/apply-calibration', {
      method: 'POST',
      body: JSON.stringify({
        modelId: 'omni_1_2_flash',
        resolution: '720p',
        durationSec: 4,
        observedCost: 15,
      }),
    });
    expect(applyRes.status).toBe(200);
    const updatedSpec = applyRes.data.modelSpecs.find((m) => m.id === 'omni_1_2_flash')!;
    expect(updatedSpec.creditCostByResolution['720p']['4']).toBe(15);

    const snapAfter = (await apiFetch<StudioSnapshot>('/api/snapshot')).data;
    expect(
      snapAfter.calibrationSuggestions.some(
        (s) => s.modelId === 'omni_1_2_flash' && s.resolution === '720p' && s.durationSec === 4,
      ),
    ).toBe(false);
  });

  it(
    'keeps browser online past lease timeout via heartbeats, toggles Flow+Vids services, and refreshes credits via HTTP 200',
    async () => {
      const tabs = new Map<number, { tabId: number; url: string; title: string; active: boolean; discarded: boolean }>();
      let nextTab = 510;

      const clusterExt = await connectMockExtension({
        port: bridgePort,
        clientId: 'ext-cluster-live',
        pageMode: 'flow',
        email: '',
        tabId: 1,
        capabilities: ['tab-workers-v1', 'cdp-relay-v1'],
        onCommand: (command, payload) => {
          if (command === 'tabs.listAll') {
            return { tabs: Array.from(tabs.values()) };
          }
          if (command === 'tabWorker.ensure') {
            const url = String(payload['url'] ?? '');
            const prefixes = Array.isArray(payload['matchUrlPrefixes'])
              ? (payload['matchUrlPrefixes'] as string[])
              : [];
            const found = Array.from(tabs.values()).find((t) =>
              prefixes.some((p) => t.url.startsWith(p)),
            );
            if (found) {
              return {
                tabId: found.tabId,
                url: found.url,
                title: found.title,
                workerKey: payload['workerKey'],
                workerVersion: '1.1.0',
                reused: true,
                created: false,
                loginRequired: false,
              };
            }
            const tabId = nextTab++;
            const entry = {
              tabId,
              url,
              title: String(payload['workerKey'] ?? 'Service'),
              active: false,
              discarded: false,
            };
            tabs.set(tabId, entry);
            return {
              tabId,
              url,
              title: entry.title,
              workerKey: payload['workerKey'],
              workerVersion: '1.1.0',
              reused: false,
              created: true,
              loginRequired: false,
            };
          }
          if (command === 'tabWorker.call') {
            if (payload['workerKey'] === 'studio--flow') {
              return {
                ok: true,
                result: {
                  email: 'cluster.flow@gmail.com',
                  creditsBalance: 2450,
                  url: 'https://labs.google/fx/tools/flow',
                },
              };
            }
            return {
              ok: true,
              result: {
                email: 'cluster.vids@gmail.com',
                creditsBalance: null,
                url: 'https://docs.google.com/videos/',
              },
            };
          }
          if (command === 'tab.focus') {
            return { focused: true, tabId: Number(payload['tabId']) };
          }
          if (command === 'tabWorker.closeTab') {
            tabs.delete(Number(payload['tabId']));
            return { closed: true, tabId: Number(payload['tabId']) };
          }
          return {};
        },
      });
      mockExtensions.push(clusterExt);

      // Wait longer than WORKER_LEASE_TIMEOUT_MS (12_000ms) while mock sends unchanged heartbeats every 1.5s
      await sleep(13_200);

      const listRes = await apiFetch<BrowserWorkerState[]>('/api/browsers');
      expect(listRes.status).toBe(200);
      const live = listRes.data.find((b) => b.clientId === 'ext-cluster-live');
      expect(live).toBeDefined();
      expect(live!.online).toBe(true);
      expect(live!.visualState).not.toBe('offline');

      // Enable both Flow and Vids microservices on the same browser
      const flowToggle = await apiFetch<BrowserWorkerState>('/api/browser-services/toggle', {
        method: 'POST',
        body: JSON.stringify({ clientId: 'ext-cluster-live', serviceId: 'flow', enabled: true }),
      });
      expect(flowToggle.status).toBe(200);
      expect(flowToggle.data.services.flow.status).toBe('ready');
      expect(flowToggle.data.services.flow.creditsBalance).toBe(2450);

      const vidsToggle = await apiFetch<BrowserWorkerState>('/api/browser-services/toggle', {
        method: 'POST',
        body: JSON.stringify({ clientId: 'ext-cluster-live', serviceId: 'vids', enabled: true }),
      });
      expect(vidsToggle.status).toBe(200);
      expect(vidsToggle.data.services.flow.status).toBe('ready');
      expect(vidsToggle.data.services.vids.status).toBe('ready');

      // Refresh credits returns HTTP 200 (never falsely failing with BROWSER_OFFLINE)
      const refreshRes = await apiFetch<BrowserWorkerState>(
        '/api/browsers/ext-cluster-live/refresh-credits',
        { method: 'POST' },
      );
      expect(refreshRes.status).toBe(200);
      expect(refreshRes.data.online).toBe(true);
      expect(refreshRes.data.services.flow.creditsBalance).toBe(2450);

      // Alias patch & tab focus work cleanly
      const aliasRes = await apiFetch<BrowserWorkerState>(
        '/api/browsers/ext-cluster-live/alias',
        {
          method: 'PATCH',
          body: JSON.stringify({ alias: '主号 1 号窗' }),
        },
      );
      expect(aliasRes.status).toBe(200);
      expect(aliasRes.data.alias).toBe('主号 1 号窗');

      const focusRes = await apiFetch<{ ok: boolean }>('/api/browser-services/focus-tab', {
        method: 'POST',
        body: JSON.stringify({
          clientId: 'ext-cluster-live',
          tabId: flowToggle.data.services.flow.tabId,
        }),
      });
      expect(focusRes.status).toBe(200);
      expect(clusterExt.commands.some((c) => c.command === 'tab.focus')).toBe(true);

      // Legacy extension without extension-reload-v1 is reported as skippedUnsupported;
      // reload-capable extension receives extension.reload command cleanly.
      const reloadCapExt = await connectMockExtension({
        port: bridgePort,
        clientId: 'ext-reload-capable',
        pageMode: 'flow',
        email: '',
        tabId: 12,
        capabilities: ['tab-workers-v1', 'cdp-relay-v1', 'extension-reload-v1'],
      });
      mockExtensions.push(reloadCapExt);

      const reloadRes = await apiFetch<ReloadExtensionsResponse>(
        '/api/browsers/reload-extensions',
        {
          method: 'POST',
          body: JSON.stringify({
            clientIds: ['ext-cluster-live', 'ext-reload-capable'],
          }),
        },
      );
      expect(reloadRes.status).toBe(200);
      expect(reloadRes.data.reloaded).toBe(1);
      expect(reloadRes.data.skippedUnsupported).toBe(1);
      expect(reloadCapExt.commands.some((c) => c.command === 'extension.reload')).toBe(true);

      // Simulate real-time tab_removed WS event from extension -> Flow checkbox sync-unchecks immediately
      const currentFlowTabId = flowToggle.data.services.flow.tabId;
      clusterExt.ws.send(JSON.stringify({ type: 'tab_removed', tabId: currentFlowTabId }));
      await waitForCondition(() => {
        const b = orchestrator.getBrowsers().find((w) => w.clientId === 'ext-cluster-live');
        return Boolean(b && b.services.flow.enabled === false && b.services.flow.status === 'idle');
      }, 5_000);

      await reloadCapExt.close();
      await clusterExt.close();
    },
    25_000,
  );

  it(
    'supports cluster Flow model policy, batch prompt apply preserving dialogue, and single-segment edit + rerun with auto re-concat',
    async () => {
      flowGenerateCalls = [];
      mockFlowBalances.set('flow-rich', { email: 'rich@example.com', credits: 200 });
      orchestrator.ledger.updateBalance('rich@example.com', 200);

      flowGenerateBehavior = async (input) => {
        const downloadsDir = path.join(rootDir, 'mock-downloads');
        await mkdir(downloadsDir, { recursive: true });
        const dlFile = path.join(downloadsDir, `rerun_${input.segmentIndex}_${Date.now()}.mp4`);
        const srcClip =
          input.durationSec >= 7
            ? (input.segmentIndex === 0 ? sampleClipA8s : sampleClipB8s)
            : (input.segmentIndex === 0 ? sampleClipA : sampleClipB);
        await copyFile(srcClip, dlFile);
        const acct = mockFlowBalances.get(input.clientId)!;
        const before = acct.credits;
        const after = Math.max(0, before - 10);
        acct.credits = after;
        return {
          ok: true,
          email: acct.email,
          creditsBefore: before,
          creditsAfter: after,
          mediaId: `rerun_media_${input.segmentIndex}_${Date.now()}`,
          downloadUrl: `https://flow-content.google/video/${input.segmentId}_${Date.now()}.mp4`,
          downloadedFilePath: dlFile,
        };
      };

      try {
        // 1. Retired Flow models must be rejected (400), while active Flow models apply cleanly
        const retiredPolicyRes = await apiFetch<{ code: string }>(
          '/api/browser-services/apply-flow-model',
          {
            method: 'POST',
            body: JSON.stringify({
              flowPrimaryModelId: 'veo_3_1_lite',
              flowFallbackModelId: 'omni_1_1_flash',
              reprobeOnlineBrowsers: false,
            }),
          },
        );
        expect(retiredPolicyRes.status).toBe(400);

        const policyRes = await apiFetch<{ settings: StudioSettings }>(
          '/api/browser-services/apply-flow-model',
          {
            method: 'POST',
            body: JSON.stringify({
              flowPrimaryModelId: 'veo_3_1_lite',
              flowFallbackModelId: 'omni_1_2_flash',
              reprobeOnlineBrowsers: false,
            }),
          },
        );
        expect(policyRes.status).toBe(200);
        expect(policyRes.data.settings.flowPrimaryModelId).toBe('veo_3_1_lite');

        const projRes = await apiFetch<VideoProject>('/api/projects', {
          method: 'POST',
          body: JSON.stringify({
            name: '改词重跑与批量提示词测试',
            languageId: 'en',
            rawScript: 'Line one dialogue /// Line two dialogue',
            platform: 'flow',
            resolution: '720p',
            autoGenerateSubtitles: false,
          }),
        });
        expect(projRes.status).toBe(201);
        expect(projRes.data.modelId).toBe('veo_3_1_lite');

        // 2. Batch-apply edited custom prompt from seg 0 to seg 1 while preserving seg 1 dialogue text
        const seg0 = projRes.data.segments[0]!;
        const seg1 = projRes.data.segments[1]!;
        const batchRes = await apiFetch<{ updatedSegmentCount: number }>(
          `/api/projects/${projRes.data.id}/segments/${seg0.id}/apply-prompt`,
          {
            method: 'POST',
            body: JSON.stringify({
              promptText: 'Cinema 4K shot: “Line one dialogue” slow push in',
              preserveEachSegmentText: true,
              targetScope: 'project_others',
            }),
          },
        );
        expect(batchRes.status).toBe(200);
        expect(batchRes.data.updatedSegmentCount).toBe(2);
        const afterBatchProj = projectService.getProject(projRes.data.id)!;
        expect(afterBatchProj.segments[1]!.renderedPrompt).toContain('Line two dialogue');
        expect(afterBatchProj.segments[1]!.renderedPrompt).toContain('Cinema 4K shot');

        // 3. Run initial pipeline to produce _final.mp4
        await apiFetch('/api/pipeline/start', {
          method: 'POST',
          body: JSON.stringify({ projectIds: [projRes.data.id] }),
        });
        await waitForCondition(() => {
          const p = projectService.getProject(projRes.data.id);
          return p?.status === 'done' && !orchestrator.getPipelineStatus().running;
        }, 25_000);

        const firstRunCount = flowGenerateCalls.length;
        const doneBeforeRerun = projectService.getProject(projRes.data.id)!;
        const origSeg0MediaId = doneBeforeRerun.segments[0]!.mediaId;
        expect(existsSync(doneBeforeRerun.finalVideoPath!)).toBe(true);

        // 4. Edit text (改词) on segment 1 ONLY and rerun ONLY segment 1
        const rerunRes = await apiFetch<{ project: VideoProject }>(
          `/api/projects/${projRes.data.id}/segments/${seg1.id}/rerun`,
          {
            method: 'POST',
            body: JSON.stringify({
              segmentText: 'Updated second line dialogue',
              startImmediately: true,
            }),
          },
        );
        expect(rerunRes.status).toBe(200);

        await waitForCondition(() => {
          const p = projectService.getProject(projRes.data.id);
          return p?.status === 'done' && !orchestrator.getPipelineStatus().running;
        }, 25_000);

        const doneAfterRerun = projectService.getProject(projRes.data.id)!;
        expect(flowGenerateCalls.length).toBe(firstRunCount + 1);
        expect(doneAfterRerun.segments[0]!.mediaId).toBe(origSeg0MediaId);
        expect(doneAfterRerun.segments[1]!.segmentText).toBe('Updated second line dialogue');
        expect(doneAfterRerun.segments[1]!.renderedPrompt).toContain('Updated second line dialogue');
        expect(existsSync(doneAfterRerun.finalVideoPath!)).toBe(true);
      } finally {
        // Restore default primary model so subsequent state remains clean
        await apiFetch('/api/browser-services/apply-flow-model', {
          method: 'POST',
          body: JSON.stringify({
            flowPrimaryModelId: 'omni_1_2_flash',
            flowFallbackModelId: 'veo_3_1_lite',
            reprobeOnlineBrowsers: false,
          }),
        });
      }
    },
    30_000,
  );

  it(
    'auto-claims orphaned post-submit segment on reconnect without duplicate submission',
    async () => {
      flowGenerateCalls = [];
      mockFlowBalances.set('flow-rich', { email: 'rich@example.com', credits: 0 });
      orchestrator.ledger.updateBalance('rich@example.com', 0);
      mockFlowBalances.set('ext-recover-1', { email: 'recover@example.com', credits: 100 });
      orchestrator.ledger.updateBalance('recover@example.com', 100);

      let ext1Ref: MockExtensionConnection | null = null;
      const createClusterHandler = (opts: { includeReadyTile: boolean }) => {
        const tabs = new Map<number, { tabId: number; url: string; title: string; active: boolean; discarded: boolean }>([
          [
            601,
            {
              tabId: 601,
              url: 'https://labs.google/fx/tools/flow/project/rec-proj-1',
              title: 'Flow',
              active: true,
              discarded: false,
            },
          ],
        ]);
        return async (command: string, payload: Record<string, unknown>, ws: WebSocket) => {
          if (command === 'tabs.listAll') {
            return { tabs: Array.from(tabs.values()) };
          }
          if (command === 'tabWorker.ensure') {
            const tab = tabs.get(601)!;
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
              return {
                ok: true,
                result: {
                  url: 'https://labs.google/fx/tools/flow/project/rec-proj-1',
                  errorTileCount: 0,
                  gateError: false,
                  tiles: opts.includeReadyTile
                    ? [
                        {
                          index: 0,
                          tileId: 'tile-rec-1',
                          mediaId: 'tile-rec-1',
                          imgSrc: null,
                          videoSrc: 'https://flow-content.google/video/rec_orphan_1.mp4',
                          durationSec: 4,
                          promptAria: 'Recover orphaned Flow tile cleanly',
                          hasProgress: false,
                          hasError: false,
                        },
                      ]
                    : [],
                },
              };
            }
            return {
              ok: true,
              result: {
                email: 'recover@example.com',
                creditsBalance: 88,
                url: 'https://labs.google/fx/tools/flow/project/rec-proj-1',
                activeModelId: 'omni_1_2_flash',
                activeModelLabel: 'Omni 1.2 Flash',
                activeModelCost: 12,
                probedModels: [],
              },
            };
          }
          if (command === 'download.start') {
            const dlDir = path.join(rootDir, 'mock-claim-downloads');
            await mkdir(dlDir, { recursive: true });
            const dlFile = path.join(dlDir, `recovered_${Date.now()}.mp4`);
            await copyFile(sampleClipA, dlFile);
            const corrId = String(payload['correlationId'] ?? '');
            setTimeout(() => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: 'download_event',
                    downloadId: 9101,
                    correlationId: corrId,
                    state: 'complete',
                    filename: dlFile,
                  }),
                );
              }
            }, 20);
            return { downloadId: 9101, filename: dlFile };
          }
          return {};
        };
      };

      const ext1 = await connectMockExtension({
        port: bridgePort,
        clientId: 'ext-recover-1',
        pageMode: 'flow',
        email: 'recover@example.com',
        tabId: 601,
        capabilities: ['tab-workers-v1', 'cdp-relay-v1'],
        onCommand: createClusterHandler({ includeReadyTile: false }),
      });
      ext1Ref = ext1;
      mockExtensions.push(ext1);

      const toggleRes = await apiFetch<BrowserWorkerState>('/api/browser-services/toggle', {
        method: 'POST',
        body: JSON.stringify({ clientId: 'ext-recover-1', serviceId: 'flow', enabled: true }),
      });
      expect(toggleRes.status).toBe(200);
      expect(toggleRes.data.services.flow.status).toBe('ready');

      flowGenerateBehavior = async (input) => {
        input.onSubmitted?.({
          email: 'recover@example.com',
          pageUrl: 'https://labs.google/fx/tools/flow/project/rec-proj-1',
          mediaId: 'tile-rec-1',
        });
        await ext1Ref?.close();
        return {
          ok: false,
          email: 'recover@example.com',
          creditsBefore: 100,
          creditsAfter: 100,
          mediaId: 'tile-rec-1',
          downloadUrl: null,
          downloadedFilePath: null,
          alreadySubmitted: true,
          error: 'Browser disconnected after submit',
        };
      };

      const projRes = await apiFetch<VideoProject>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: '断线重连自动认领测试',
          languageId: 'en',
          rawScript: 'Recover orphaned Flow tile cleanly',
          platform: 'flow',
          autoGenerateSubtitles: false,
        }),
      });
      expect(projRes.status).toBe(201);

      await apiFetch('/api/pipeline/start', {
        method: 'POST',
        body: JSON.stringify({ projectIds: [projRes.data.id] }),
      });

      await waitForCondition(() => {
        const p = projectService.getProject(projRes.data.id);
        return p?.segments[0]?.status === 'needs_check' && !orchestrator.getPipelineStatus().running;
      }, 15_000);
      expect(flowGenerateCalls).toHaveLength(1);

      // Reconnect same clientId -> serviceRegistry.onClientConnected -> auto-claim recovers segment to ready
      const ext2 = await connectMockExtension({
        port: bridgePort,
        clientId: 'ext-recover-1',
        pageMode: 'flow',
        email: 'recover@example.com',
        tabId: 601,
        capabilities: ['tab-workers-v1', 'cdp-relay-v1'],
        onCommand: createClusterHandler({ includeReadyTile: true }),
      });
      mockExtensions.push(ext2);

      await waitForCondition(() => {
        const p = projectService.getProject(projRes.data.id);
        return p?.segments[0]?.status === 'ready' && p?.status === 'done';
      }, 15_000);
      expect(flowGenerateCalls).toHaveLength(1);

      await ext2.close().catch(() => undefined);
      await projectService.deleteProject(projRes.data.id);
    },
    25_000,
  );

  it(
    'auto-claims AI-summarized post-submit tile (tileId: null, mediaId: null) via Layer 4 + asbToken hover on reconnect',
    async () => {
      flowGenerateCalls = [];
      mockFlowBalances.set('flow-rich', { email: 'rich@example.com', credits: 0 });
      orchestrator.ledger.updateBalance('rich@example.com', 0);
      mockFlowBalances.set('ext-ai-orphan', { email: 'ai-orphan@example.com', credits: 100 });
      orchestrator.ledger.updateBalance('ai-orphan@example.com', 100);

      let ext1Ref: MockExtensionConnection | null = null;
      let hoverAsbTokenSeen: unknown = null;
      const createAiOrphanHandler = (opts: { includeReadyTile: boolean }) => {
        const tabs = new Map<number, { tabId: number; url: string; title: string; active: boolean; discarded: boolean }>([
          [
            605,
            {
              tabId: 605,
              url: 'https://flow.google.com/project/ai-orphan-1',
              title: 'Flow',
              active: true,
              discarded: false,
            },
          ],
        ]);
        return async (command: string, payload: Record<string, unknown>, ws: WebSocket) => {
          if (command === 'tabs.listAll') {
            return { tabs: Array.from(tabs.values()) };
          }
          if (command === 'tabWorker.ensure') {
            const tab = tabs.get(605)!;
            return {
              tabId: tab.tabId,
              url: tab.url,
              title: tab.title,
              workerKey: payload['workerKey'],
              workerVersion: '1.2.8',
              reused: true,
              created: false,
              loginRequired: false,
            };
          }
          if (command === 'tabWorker.call') {
            const method = String(payload['method'] ?? '');
            const paramsObj = (payload['params'] ?? {}) as Record<string, unknown>;
            if (method === 'scanVideoTiles') {
              return {
                ok: true,
                result: {
                  url: 'https://flow.google.com/project/ai-orphan-1',
                  errorTileCount: 0,
                  gateError: false,
                  tiles: opts.includeReadyTile
                    ? [
                        {
                          index: 0,
                          tileId: null,
                          mediaId: null,
                          asbToken: 'asb:aiOrphanToken42',
                          imgSrc: 'https://lh3.googleusercontent.com/asb/aiOrphanToken42=s512',
                          videoSrc: null,
                          durationSec: null,
                          promptAria: 'Person speaking Burmese in studio',
                          hasProgress: false,
                          hasError: false,
                        },
                      ]
                    : [],
                },
              };
            }
            if (method === 'hoverTileAndRead') {
              hoverAsbTokenSeen = paramsObj['asbToken'];
              return {
                ok: true,
                result: {
                  tileId: null,
                  mediaId: null,
                  asbToken: 'asb:aiOrphanToken42',
                  videoSrc: 'https://lh3.googleusercontent.com/asb/aiOrphanToken42=mm,22,15',
                  durationSec: 4,
                },
              };
            }
            return {
              ok: true,
              result: {
                email: 'ai-orphan@example.com',
                creditsBalance: 88,
                url: 'https://flow.google.com/project/ai-orphan-1',
                activeModelId: 'omni_1_2_flash',
                activeModelLabel: 'Omni 1.2 Flash',
                activeModelCost: 12,
                probedModels: [],
              },
            };
          }
          if (command === 'download.start') {
            const dlDir = path.join(rootDir, 'mock-claim-downloads');
            await mkdir(dlDir, { recursive: true });
            const dlFile = path.join(dlDir, `ai_orphan_${Date.now()}.mp4`);
            await copyFile(sampleClipA, dlFile);
            const corrId = String(payload['correlationId'] ?? '');
            setTimeout(() => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: 'download_event',
                    downloadId: 9103,
                    correlationId: corrId,
                    state: 'complete',
                    filename: dlFile,
                  }),
                );
              }
            }, 20);
            return { downloadId: 9103, filename: dlFile };
          }
          return {};
        };
      };

      const ext1 = await connectMockExtension({
        port: bridgePort,
        clientId: 'ext-ai-orphan',
        pageMode: 'flow',
        email: 'ai-orphan@example.com',
        tabId: 605,
        capabilities: ['tab-workers-v1', 'cdp-relay-v1'],
        onCommand: createAiOrphanHandler({ includeReadyTile: false }),
      });
      ext1Ref = ext1;
      mockExtensions.push(ext1);

      const toggleRes = await apiFetch<BrowserWorkerState>('/api/browser-services/toggle', {
        method: 'POST',
        body: JSON.stringify({ clientId: 'ext-ai-orphan', serviceId: 'flow', enabled: true }),
      });
      expect(toggleRes.status).toBe(200);

      flowGenerateBehavior = async (input) => {
        // Empty initial page still records __baseline_recorded__ marker
        input.onBaselineObserved?.({
          email: 'ai-orphan@example.com',
          pageUrl: 'https://flow.google.com/project/ai-orphan-1',
          tokens: [],
        });
        input.onSubmitted?.({
          email: 'ai-orphan@example.com',
          pageUrl: 'https://flow.google.com/project/ai-orphan-1',
          mediaId: null,
        });
        await ext1Ref?.close();
        return {
          ok: false,
          email: 'ai-orphan@example.com',
          creditsBefore: 100,
          creditsAfter: 100,
          mediaId: null,
          downloadUrl: null,
          downloadedFilePath: null,
          alreadySubmitted: true,
          error: 'Browser disconnected after submit',
        };
      };

      const projRes = await apiFetch<VideoProject>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: 'AI摘要卡片Layer4认领测试',
          languageId: 'my',
          rawScript: 'မင်္ဂလာပါ ခင်ဗျာ။ ဒီနေ့တော့ အထူးအစီအစဉ်ပါ။',
          platform: 'flow',
          autoGenerateSubtitles: false,
        }),
      });
      expect(projRes.status).toBe(201);

      await apiFetch('/api/pipeline/start', {
        method: 'POST',
        body: JSON.stringify({ projectIds: [projRes.data.id] }),
      });

      await waitForCondition(() => {
        const p = projectService.getProject(projRes.data.id);
        return p?.segments[0]?.status === 'needs_check' && !orchestrator.getPipelineStatus().running;
      }, 15_000);
      expect(flowGenerateCalls).toHaveLength(1);

      // Reconnect -> Layer 4 matches AI-summarized tile with null tileId/mediaId & passes asbToken to hoverTileAndRead
      const ext2 = await connectMockExtension({
        port: bridgePort,
        clientId: 'ext-ai-orphan',
        pageMode: 'flow',
        email: 'ai-orphan@example.com',
        tabId: 605,
        capabilities: ['tab-workers-v1', 'cdp-relay-v1'],
        onCommand: createAiOrphanHandler({ includeReadyTile: true }),
      });
      mockExtensions.push(ext2);

      await waitForCondition(() => {
        const p = projectService.getProject(projRes.data.id);
        return p?.segments[0]?.status === 'ready' && p?.status === 'done';
      }, 15_000);
      expect(flowGenerateCalls).toHaveLength(1);
      expect(hoverAsbTokenSeen).toBe('asb:aiOrphanToken42');

      await ext2.close().catch(() => undefined);
      await projectService.deleteProject(projRes.data.id);
    },
    25_000,
  );

  it(
    'supports pre-submit transient tab.reload self-healing and POST /api/browsers/:clientId/reload-tab + /claim-browser-clips',
    async () => {
      flowGenerateCalls = [];
      mockFlowBalances.set('flow-rich', { email: 'rich@example.com', credits: 0 });
      orchestrator.ledger.updateBalance('rich@example.com', 0);
      mockFlowBalances.set('ext-heal-1', { email: 'heal@example.com', credits: 150 });
      orchestrator.ledger.updateBalance('heal@example.com', 150);

      let reloadCalls = 0;
      let hoverCalls = 0;
      let exposeClaimTile = false;
      const tabs = new Map<number, { tabId: number; url: string; title: string; active: boolean; discarded: boolean }>([
        [
          611,
          {
            tabId: 611,
            url: 'https://labs.google/fx/tools/flow/project/heal-proj-1',
            title: 'Flow',
            active: true,
            discarded: false,
          },
        ],
      ]);

      const healExt = await connectMockExtension({
        port: bridgePort,
        clientId: 'ext-heal-1',
        pageMode: 'flow',
        email: 'heal@example.com',
        tabId: 611,
        capabilities: ['tab-workers-v1', 'cdp-relay-v1'],
        onCommand: async (command, payload, ws) => {
          if (command === 'tabs.listAll') {
            return { tabs: Array.from(tabs.values()) };
          }
          if (command === 'tabWorker.ensure') {
            const tab = tabs.get(611)!;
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
          if (command === 'tab.reload') {
            reloadCalls += 1;
            return {
              reloaded: true,
              tabId: 611,
              url: 'https://labs.google/fx/tools/flow/project/heal-proj-1',
              title: 'Flow',
            };
          }
          if (command === 'tabWorker.call') {
            const method = String(payload['method'] ?? '');
            if (method === 'scanVideoTiles') {
              return {
                ok: true,
                result: {
                  url: 'https://labs.google/fx/tools/flow/project/heal-proj-1',
                  errorTileCount: 0,
                  gateError: false,
                  tiles: exposeClaimTile
                    ? [
                        {
                          index: 0,
                          tileId: 'tile-manual-claim-1',
                          mediaId: 'tile-manual-claim-1',
                          imgSrc: null,
                          videoSrc: null,
                          durationSec: null,
                          promptAria: 'Claim manually via HTTP route',
                          hasProgress: false,
                          hasError: false,
                        },
                      ]
                    : [],
                },
              };
            }
            if (method === 'hoverTileAndRead') {
              hoverCalls += 1;
              return {
                ok: true,
                result: {
                  tileId: 'tile-manual-claim-1',
                  mediaId: 'tile-manual-claim-1',
                  videoSrc: 'https://flow-content.google/video/manual_claim_1.mp4',
                  durationSec: 4,
                },
              };
            }
            return {
              ok: true,
              result: {
                email: 'heal@example.com',
                creditsBalance: 150,
                url: 'https://labs.google/fx/tools/flow/project/heal-proj-1',
                activeModelId: 'omni_1_2_flash',
                activeModelLabel: 'Omni 1.2 Flash',
                activeModelCost: 12,
                probedModels: [],
              },
            };
          }
          if (command === 'download.start') {
            const dlDir = path.join(rootDir, 'mock-claim-downloads');
            await mkdir(dlDir, { recursive: true });
            const dlFile = path.join(dlDir, `manual_claim_${Date.now()}.mp4`);
            await copyFile(sampleClipB, dlFile);
            const corrId = String(payload['correlationId'] ?? '');
            setTimeout(() => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: 'download_event',
                    downloadId: 9102,
                    correlationId: corrId,
                    state: 'complete',
                    filename: dlFile,
                  }),
                );
              }
            }, 20);
            return { downloadId: 9102, filename: dlFile };
          }
          return {};
        },
      });
      mockExtensions.push(healExt);

      await apiFetch<BrowserWorkerState>('/api/browser-services/toggle', {
        method: 'POST',
        body: JSON.stringify({ clientId: 'ext-heal-1', serviceId: 'flow', enabled: true }),
      });

      let attempt = 0;
      flowGenerateBehavior = async (input) => {
        attempt += 1;
        if (attempt === 1) {
          return {
            ok: false,
            email: 'heal@example.com',
            creditsBefore: 150,
            creditsAfter: 150,
            mediaId: null,
            downloadUrl: null,
            downloadedFilePath: null,
            alreadySubmitted: false,
            error: 'WebSocket connection closed temporarily',
          };
        }
        const dlDir = path.join(rootDir, 'mock-downloads');
        await mkdir(dlDir, { recursive: true });
        const dlFile = path.join(dlDir, `healed_${Date.now()}.mp4`);
        await copyFile(sampleClipA, dlFile);
        return {
          ok: true,
          email: 'heal@example.com',
          creditsBefore: 150,
          creditsAfter: 138,
          mediaId: `healed_mid_${input.segmentId}`,
          downloadUrl: `https://flow-content.google/video/${input.segmentId}.mp4`,
          downloadedFilePath: dlFile,
        };
      };

      const proj1Res = await apiFetch<VideoProject>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: '自愈重刷重试测试',
          languageId: 'en',
          rawScript: 'Self heal transient error line',
          platform: 'flow',
          autoGenerateSubtitles: false,
        }),
      });
      expect(proj1Res.status).toBe(201);

      await apiFetch('/api/pipeline/start', {
        method: 'POST',
        body: JSON.stringify({ projectIds: [proj1Res.data.id] }),
      });

      await waitForCondition(() => {
        const p = projectService.getProject(proj1Res.data.id);
        return p?.status === 'done' && !orchestrator.getPipelineStatus().running;
      }, 20_000);

      expect(reloadCalls).toBeGreaterThanOrEqual(1);
      expect(attempt).toBe(2);

      // Verify POST /api/browsers/:clientId/reload-tab and POST /api/projects/:projectId/claim-browser-clips
      orchestrator.ledger.setCooldown('heal@example.com', 60_000, 'rate_limited');
      const reloadTabRes = await apiFetch<ReloadBrowserTabResponse>(
        '/api/browsers/ext-heal-1/reload-tab',
        {
          method: 'POST',
          body: JSON.stringify({ serviceId: 'flow', clearCooldown: true, claimProjects: false }),
        },
      );
      expect(reloadTabRes.status).toBe(200);
      expect(reloadTabRes.data.reloadedTabId).toBe(611);
      expect(reloadTabRes.data.browser.cooldownUntil).toBeNull();

      const proj2Res = await apiFetch<VideoProject>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: '手工认领成片接口测试',
          languageId: 'en',
          rawScript: 'Claim manually via HTTP route',
          platform: 'flow',
          autoGenerateSubtitles: false,
        }),
      });
      expect(proj2Res.status).toBe(201);

      exposeClaimTile = true;
      const claimRes = await apiFetch<ClaimBrowserClipsResponse>(
        `/api/projects/${proj2Res.data.id}/claim-browser-clips`,
        { method: 'POST' },
      );
      expect(claimRes.status).toBe(200);
      expect(claimRes.data.scannedBrowsers).toBeGreaterThanOrEqual(1);
      expect(claimRes.data.claimedCount).toBe(1);
      expect(hoverCalls).toBeGreaterThanOrEqual(1);
      expect(claimRes.data.project.segments[0]?.status).toBe('ready');

      await healExt.close().catch(() => undefined);
      await projectService.deleteProject(proj1Res.data.id);
      await projectService.deleteProject(proj2Res.data.id);
    },
    30_000,
  );

  it(
    'does NOT mark Vids pre-submit disabled-button failure as needs_check with Flow text, and auto-stops when all Flow browsers are 0 credits',
    async () => {
      // (a) Pre-submit Vids error (alreadySubmitted: false) must NOT become needs_check or cite Flow
      const vidsExt = await connectMockExtension({
        port: bridgePort,
        clientId: 'ext-vids-presubmit-err',
        pageMode: 'vids',
        email: 'vids.presubmit@example.com',
        tabId: 701,
      });
      mockExtensions.push(vidsExt);

      const prevVidsBehavior = vidsGenerateBehavior;
      vidsGenerateBehavior = async () => ({
        ok: false,
        email: 'vids.presubmit@example.com',
        creditsBefore: null,
        creditsAfter: null,
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: null,
        alreadySubmitted: false,
        error: 'Google Vids start frame image failed to attach',
      });

      const vidsProjRes = await apiFetch<VideoProject>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Vids预提交失败不误判测试',
          languageId: 'en',
          rawScript: 'Vids pre-submit attach error check',
          platform: 'vids',
          modelId: 'vids_default',
          autoGenerateSubtitles: false,
        }),
      });
      expect(vidsProjRes.status).toBe(201);

      const startRes = await apiFetch('/api/pipeline/start', {
        method: 'POST',
        body: JSON.stringify({ projectIds: [vidsProjRes.data.id] }),
      });
      expect(startRes.status).toBe(200);

      await waitForCondition(() => {
        const p = projectService.getProject(vidsProjRes.data.id);
        return Boolean(p && p.segments[0]?.status !== 'pending' && !orchestrator.getPipelineStatus().running);
      }, 15_000);

      const vidsProjAfter = projectService.getProject(vidsProjRes.data.id)!;
      const vidsSeg = vidsProjAfter.segments[0]!;
      expect(vidsSeg.status).toBe('failed');
      expect(vidsSeg.status).not.toBe('needs_check');
      expect(vidsSeg.failoverNote ?? '').not.toContain('已提交至 Flow');

      vidsGenerateBehavior = prevVidsBehavior;
      await vidsExt.close().catch(() => undefined);
      await projectService.deleteProject(vidsProjRes.data.id);

      // (b) When all online Flow browsers have 0 credits and 0 in-flight segments, pipeline auto-stops cleanly
      recordedNotices.length = 0;
      mockFlowBalances.set('flow-rich', { email: 'rich@example.com', credits: 0 });
      orchestrator.ledger.updateBalance('rich@example.com', 0);

      const depletedProjRes = await apiFetch<VideoProject>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: '全员零积分自动停机测试',
          languageId: 'en',
          rawScript: 'All Flow browsers depleted auto stop check',
          platform: 'flow',
          autoGenerateSubtitles: false,
        }),
      });
      expect(depletedProjRes.status).toBe(201);

      await apiFetch('/api/pipeline/start', {
        method: 'POST',
        body: JSON.stringify({ projectIds: [depletedProjRes.data.id] }),
      });

      await waitForCondition(() => !orchestrator.getPipelineStatus().running, 5_000);
      expect(orchestrator.getPipelineStatus().running).toBe(false);
      expect(projectService.getProject(depletedProjRes.data.id)?.status).toBe('ready');
      expect(
        recordedNotices.some((n) => n.message.includes('流水线已自动暂停')),
      ).toBe(true);

      await projectService.deleteProject(depletedProjRes.data.id);
    },
    20_000,
  );

  it('migrates legacy v1 veo_3_1_fast settings/projects on startup, guards omni_1_2_flash supportedDurations, keeps Pro vs Ultra Lite pricing separate, and auto-registers dynamic unseen models', async () => {
    const legacyDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-legacy-migration-'));
    try {
      const legacyDbPath = path.join(legacyDir, 'legacy.sqlite');
      const { DatabaseSync } = await import('node:sqlite');
      const rawDb = new DatabaseSync(legacyDbPath);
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
      rawDb
        .prepare('INSERT INTO app_settings (id, json, updated_at) VALUES (1, ?, ?)')
        .run(
          JSON.stringify({
            settingsVersion: 1,
            defaultPlatform: 'flow',
            defaultModelId: 'veo_3_1_fast',
            defaultLanguageId: 'my',
            defaultAspectRatio: '9:16',
          }),
          1000,
        );
      rawDb
        .prepare(
          'INSERT INTO video_projects (id, order_index, created_at, updated_at, json) VALUES (?, ?, ?, ?, ?)',
        )
        .run(
          'legacy-proj-1',
          0,
          1000,
          1000,
          JSON.stringify({
            id: 'legacy-proj-1',
            orderIndex: 0,
            name: '旧版锁8秒项目',
            sourceType: 'manual',
            languageId: 'my',
            rawScript:
              'မင်္ဂလာပါ ခင်ဗျာ။\nဒီနေ့တော့ ကျွန်တော်တို့ရဲ့ ထုတ်ကုန်အသစ်လေးကို အားလုံးသိအောင် မိတ်ဆက်ပေးပါမယ်။',
            maxSyllablesPerSegment: 28,
            syllablesPerSec: 3.8,
            templateId: 'tpl-my-default',
            platform: 'flow',
            modelId: 'veo_3_1_fast',
            resolution: '720p',
            aspectRatio: '9:16',
            outputsPerPrompt: 1,
            useEndFrames: false,
            autoGenerateSubtitles: true,
            selected: true,
            status: 'ready',
            estimatedTotalDurationSec: 16,
            estimatedTotalCredits: 24,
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
                id: 'seg-legacy-0',
                projectId: 'legacy-proj-1',
                segmentIndex: 0,
                segmentText: 'မင်္ဂလာပါ ခင်ဗျာ။',
                syllableCount: 6,
                targetDurationSec: 8,
                estimatedCredits: 12,
                actualCreditsDelta: null,
                renderedPrompt: 'x',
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
                updatedAt: 1000,
              },
            ],
            createdAt: 1000,
            updatedAt: 1000,
          }),
        );
      rawDb.close();

      const legacyPersistence = await PersistenceClient.open({
        dbPath: legacyDbPath,
        inProcess: true,
      });
      try {
        const legacyHub = new StudioEventHub();
        const legacySvc = new ProjectService({
          persistence: legacyPersistence,
          eventHub: legacyHub,
          assetCacheRootDir: path.join(legacyDir, 'assets'),
        });
        await legacySvc.initialize();

        const migratedSettings = legacySvc.getSettings();
        expect(migratedSettings.settingsVersion).toBe(4);
        expect(migratedSettings.flowPrimaryModelId).toBe('omni_1_2_flash');
        expect(migratedSettings.modelSpecs.map((m) => m.id)).toEqual([
          'omni_1_2_flash',
          'veo_3_1_lite',
          'veo_3_1_lite_low_priority',
          'vids_default',
        ]);

        // Verify v4 was persisted directly into legacy.sqlite so restarts stay migrated
        const checkDb = new DatabaseSync(legacyDbPath, { readOnly: true });
        const persistedJson = JSON.parse(
          (checkDb.prepare('SELECT json FROM app_settings WHERE id = 1').get() as { json: string })
            .json,
        ) as { settingsVersion: number; flowPrimaryModelId: string };
        checkDb.close();
        expect(persistedJson.settingsVersion).toBe(4);
        expect(persistedJson.flowPrimaryModelId).toBe('omni_1_2_flash');

        const migratedProj = legacySvc.getProject('legacy-proj-1')!;
        expect(migratedProj.modelId).toBe('omni_1_2_flash');
        expect(migratedProj.syllablesPerSec).toBe(4.8);
        expect(migratedProj.maxSyllablesPerSegment).toBe(40);
        // Short 6-syllable greeting must NOT be stuck at 8s!
        expect(migratedProj.segments[0]?.targetDurationSec).toBe(3);
        expect(migratedProj.segments[1]?.targetDurationSec).toBe(5);

        // Partial 1-element DOM probe (without hasDurationControl: false) must not shrink omni_1_2_flash [3..10] down to [8],
        // AND Ultra probe updates Ultra price without clobbering Pro price, while unseen models auto-register!
        await legacySvc.syncProbedFlowModelSpecs({
          planTier: 'ultra',
          activeModelId: 'omni_1_2_flash',
          activeModelCost: 24,
          activeDurations: [8],
          probedModels: [
            {
              id: 'omni_1_2_flash',
              label: 'Omni 1.2 Flash',
              available: true,
              creditCost: 24,
              supportedDurations: [8],
              isSelected: true,
            },
            {
              id: 'veo_3_1_lite',
              label: 'Veo 3.1 - Lite',
              available: true,
              creditCost: 4,
              isSelected: false,
            },
            {
              id: 'flow_omni_1_3_ultra',
              label: 'Omni 1.3 Ultra',
              available: true,
              creditCost: 0,
              isUnlimited: true,
              supportedDurations: [4, 8, 12],
              isSelected: false,
            },
          ],
        });
        const afterProbeSpecs = legacySvc.getSettings().modelSpecs;
        const omni12 = afterProbeSpecs.find((m) => m.id === 'omni_1_2_flash')!;
        expect(omni12.supportedDurations).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);

        const liteSpec = afterProbeSpecs.find((m) => m.id === 'veo_3_1_lite')!;
        expect(liteSpec.supportedDurations).toEqual([8]);
        expect(liteSpec.creditCostByResolution['720p']['8']).toBe(10); // Pro stays 10
        expect(liteSpec.ultraCreditCostByResolution?.['720p']['8']).toBe(4); // Ultra updated to 4

        const dynamicSpec = afterProbeSpecs.find((m) => m.id === 'flow_omni_1_3_ultra');
        expect(dynamicSpec).toBeTruthy();
        expect(dynamicSpec?.isDynamic).toBe(true);
        expect(dynamicSpec?.isUnlimited).toBe(true);
        expect(dynamicSpec?.supportedDurations).toEqual([4, 8, 12]);
      } finally {
        await legacyPersistence.close();
      }
    } finally {
      await rm(legacyDir, { recursive: true, force: true });
    }
  });

  it('shuts down orchestrator and local HTTP/WS servers cleanly in under 1 second', async () => {
    // Open an active SSE stream to verify closeAllConnections + eventHub.closeAll prevents hangs
    const sseAbort = new AbortController();
    const ssePromise = fetch(
      `${baseUrl}/api/events?token=${encodeURIComponent(authToken)}`,
      { signal: sseAbort.signal },
    ).catch(() => null);
    await sleep(50);

    const t0 = performance.now();
    await orchestrator.shutdown();
    await subtitleStudioService.dispose();
    await wsGateway.close();
    await httpApi.close();
    await audioServer.close();
    await persistence.close();
    const elapsedMs = performance.now() - t0;

    sseAbort.abort();
    await ssePromise;

    expect(elapsedMs).toBeLessThan(1_000);
  });

  it('upgrades legacy Burmese maxSyllablesPerSegment (26/28) even when syllablesPerSec is already 4.5', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const legacyDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-legacy-max26-'));
    try {
      const legacyDbPath = path.join(legacyDir, 'studio.sqlite');
      const initP = await PersistenceClient.open({ dbPath: legacyDbPath, inProcess: true });
      const previous = await initP.getSettings();
      const preset = previous.subtitlePresets.find(p => p.id === 'preset_my_speech')!;
      preset.segmentSplitDefaults = { maxUnitsPerSegment: 38, unitsPerSec: 4.5 };
      await initP.saveSettings(previous);
      await initP.close();

      const rawDb = new DatabaseSync(legacyDbPath);
      rawDb
        .prepare(
          'INSERT INTO video_projects (id, order_index, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(
          'legacy-max26-proj',
          0,
          JSON.stringify({
            id: 'legacy-max26-proj',
            orderIndex: 0,
            name: '旧26音节上限项目',
            sourceType: 'manual',
            languageId: 'my',
            rawScript:
              'ခရစ်တော်ဟာ မကြာခင် ကြွလာတော်မူပြီး ကိုယ်တော်ကို ကြိုဆိုတဲ့သူအားလုံးကို ဆင်းရဲဒုက္ခတွေထဲကနေ ကယ်တင်တော်မူမှာပါ။',
            maxSyllablesPerSegment: 26,
            syllablesPerSec: 4.5,
            templateId: 'tpl_my_general',
            platform: 'flow',
            modelId: 'veo_3_1_lite_low_priority',
            resolution: '720p',
            aspectRatio: '9:16',
            outputsPerPrompt: 1,
            useEndFrames: false,
            autoGenerateSubtitles: true,
            selected: true,
            status: 'ready',
            estimatedTotalDurationSec: 12,
            estimatedTotalCredits: 0,
            outputDir: null,
            finalVideoPath: null,
            finalVideoDurationMs: null,
            concatModeUsed: null,
            finalSrtPath: null,
            finalCueCount: null,
            error: null,
            assets: [],
            segments: [],
            createdAt: 1000,
            updatedAt: 1000,
          }),
          1000,
          1000,
        );
      rawDb.close();

      const p = await PersistenceClient.open({ dbPath: legacyDbPath, inProcess: true });
      try {
        const svc = new ProjectService({
          persistence: p,
          eventHub: new StudioEventHub(),
          assetCacheRootDir: path.join(legacyDir, 'assets'),
        });
        await svc.initialize();
        expect(svc.getSettings().subtitlePresets.find(p => p.id === 'preset_my_speech')
          ?.segmentSplitDefaults).toEqual({ maxUnitsPerSegment: 40, unitsPerSec: 4.5 });
        const upgraded = svc.getProject('legacy-max26-proj')!;
        expect(upgraded.maxSyllablesPerSegment).toBe(40);
        expect(upgraded.segments).toHaveLength(1);
        expect(upgraded.segments[0]?.segmentText.endsWith('။')).toBe(true);
      } finally {
        await p.close();
      }
    } finally {
      await rm(legacyDir, { recursive: true, force: true });
    }
  });

  it('recovers orphaned polling segments on startup and routes alreadySubmitted timeouts to needs_check without 3x retries', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-recovery-timeout-'));
    try {
      const dbPath = path.join(tmpDir, 'studio.sqlite');
      const initP = await PersistenceClient.open({ dbPath, inProcess: true });
      await initP.close();

      const rawDb = new DatabaseSync(dbPath);
      rawDb
        .prepare(
          'INSERT INTO video_projects (id, order_index, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(
          'stuck-polling-proj',
          0,
          JSON.stringify({
            id: 'stuck-polling-proj',
            orderIndex: 0,
            name: '卡死恢复项目',
            sourceType: 'manual',
            languageId: 'my',
            rawScript: 'မင်္ဂလာပါ။',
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
            status: 'running',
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
                id: 'seg-stuck-0',
                projectId: 'stuck-polling-proj',
                segmentIndex: 0,
                segmentText: 'မင်္ဂလာပါ။',
                syllableCount: 4,
                targetDurationSec: 4,
                estimatedCredits: 12,
                actualCreditsDelta: null,
                renderedPrompt: 'x',
                customPromptOverride: null,
                startAssetId: null,
                endAssetId: null,
                status: 'polling',
                progress: 40,
                assignedClientId: null,
                assignedEmail: null,
                assignedPlatform: 'flow',
                mediaId: null,
                videoPath: null,
                actualDurationMs: null,
                failoverNote: null,
                error: null,
                retryCount: 0,
                updatedAt: 1000,
              },
              {
                id: 'seg-stuck-1',
                projectId: 'stuck-polling-proj',
                segmentIndex: 1,
                segmentText: 'ကျေးဇူးတင်ပါတယ်။',
                syllableCount: 6,
                targetDurationSec: 4,
                estimatedCredits: 12,
                actualCreditsDelta: null,
                renderedPrompt: 'y',
                customPromptOverride: null,
                startAssetId: null,
                endAssetId: null,
                status: 'failed',
                progress: 0,
                assignedClientId: null,
                assignedEmail: null,
                assignedPlatform: null,
                mediaId: null,
                videoPath: null,
                actualDurationMs: null,
                failoverNote: null,
                error: 'earlier err',
                retryCount: 1,
                updatedAt: 1000,
              },
            ],
            createdAt: 1000,
            updatedAt: 1000,
          }),
          1000,
          1000,
        );
      rawDb.close();

      const p = await PersistenceClient.open({ dbPath, inProcess: true });
      const hub = new StudioEventHub();
      const cm = new ComponentManager({
        modelsDir: path.join(tmpDir, 'models'),
        runtimeDir: path.join(tmpDir, 'runtime'),
        legacyModelsDirs: [],
        searchSystemPath: true,
      });
      const audioSrv = new AudioStreamServer();
      await audioSrv.ensureStarted();
      const svc = new ProjectService({
        persistence: p,
        eventHub: hub,
        assetCacheRootDir: path.join(tmpDir, 'assets'),
      });
      await svc.initialize();
      const recovered = svc.getProject('stuck-polling-proj')!;

      const subSvc = new SubtitleStudioService({
        persistence: p,
        componentManager: cm,
        audioServer: audioSrv,
        previewCacheDir: path.join(tmpDir, 'preview'),
        utilityProcessFork: null,
      });
      const gw = new WsGateway({ port: 0, host: '127.0.0.1' });
      const gwAddr = await gw.start();
      let calls = 0;
      const orch = new PipelineOrchestrator({
        projectService: svc,
        subtitleStudioService: subSvc,
        wsGateway: gw,
        componentManager: cm,
        persistence: p,
        eventHub: hub,
        defaultOutputRootDir: path.join(tmpDir, 'outputs'),
        tempDir: path.join(tmpDir, 'tmp'),
        driverFactory: () => ({
          platform: 'flow',
          probeAccount: async () => ({ email: 'timeout@example.com', creditsBalance: 100 }),
          generate: async (input) => {
            calls += 1;
            input.onProgress?.({ stage: 'polling', progress: 40 });
            return {
              ok: false,
              email: 'timeout@example.com',
              creditsBefore: 100,
              creditsAfter: 100,
              mediaId: null,
              downloadUrl: null,
              downloadedFilePath: null,
              alreadySubmitted: true,
              error: 'Flow generation timed out after 300000ms',
            };
          },
        }),
      });

      const ext = await connectMockExtension({
        port: gwAddr.port,
        clientId: 'client-timeout-guard',
        pageMode: 'flow',
        tabId: 1,
        email: 'timeout@example.com',
      });
      try {
        // Restart must not blindly submit the previous render again, even without its media ID.
        expect(recovered.status).toBe('failed');
        expect(recovered.segments[0]).toMatchObject({ status: 'needs_check', awaitingClaim: true });
        expect(recovered.segments[1]?.status).toBe('failed');
        expect(recovered.segments[1]?.error).toBe('earlier err');
        await orch.start(['stuck-polling-proj']);
        await waitForCondition(() => !orch.getPipelineStatus().running);
        expect(calls).toBe(0);
        expect(svc.getProject(recovered.id)?.segments[0]?.awaitingClaim).toBe(true);
        await orch.rerunSegment(recovered.id, recovered.segments[0]!.id, { startImmediately: true });
        for (let i = 0; i < 100; i++) {
          if (svc.getProject('stuck-polling-proj')?.segments[0]?.status === 'needs_check') {
            break;
          }
          await sleep(50);
        }
        // Must NOT blindly retry 3x!
        expect(calls).toBe(1);
        const seg0 = svc.getProject('stuck-polling-proj')!.segments[0]!;
        expect(seg0.status).toBe('needs_check');
        expect(seg0.retryCount).toBe(0);
        expect(seg0.failoverNote).toContain('已暂停自动重跑');
      } finally {
        await ext.close().catch(() => undefined);
        await orch.shutdown().catch(() => undefined);
        await subSvc.dispose().catch(() => undefined);
        await gw.close().catch(() => undefined);
        await audioSrv.close().catch(() => undefined);
        await p.close().catch(() => undefined);
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
