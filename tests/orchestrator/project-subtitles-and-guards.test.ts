import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
import { SubtitleStudioService } from '../../src/application/subtitle-studio-service.js';
import { BrowserServiceRegistry } from '../../src/infrastructure/bridge/browser-service-registry.js';
import { TabWorkerCluster } from '../../src/infrastructure/bridge/tab-worker-cluster.js';
import { WsGateway } from '../../src/infrastructure/bridge/ws-gateway.js';
import { AudioStreamServer } from '../../src/infrastructure/media/audio-stream-server.js';
import { ComponentManager } from '../../src/infrastructure/media/component-manager.js';
import { concatVideoClips } from '../../src/infrastructure/media/video-qc-concat.js';
import { PersistenceClient } from '../../src/infrastructure/persistence/persistence-client.js';
import { resolveFfmpegPath } from '../../src/infrastructure/subtitle/ffmpeg-audio.js';
import { StudioHttpApiServer } from '../../src/server/http-api.js';
import type { ExportProjectSrtResponse } from '../../src/shared/api-contract.js';
import { BRIDGE_WS_PATH } from '../../src/shared/ipc-channels.js';
import type { PlatformId } from '../../src/shared/platform-models.js';
import {
  DEFAULT_ALIGNMENT_SETTINGS,
  DEFAULT_STUDIO_SETTINGS,
  type VideoProject,
  type WaveformPeaksPayload,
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
  durationSec: number,
  color: string,
  freqHz: number,
): Promise<void> {
  return runFfmpegArgs([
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
  ]);
}

function generateEdgeSilenceMp4(outputPath: string): Promise<void> {
  // 1.2s silence + 1.5s loud tone + 1.2s silence = 3.9s total
  return runFfmpegArgs([
    '-nostdin',
    '-y',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=navy:s=320x240:r=30:d=3.9',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=48000:cl=stereo:d=1.2',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=520:sample_rate=48000:duration=1.5',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=48000:cl=stereo:d=1.2',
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

async function connectMockExtension(params: {
  port: number;
  clientId: string;
  pageMode: PlatformId;
  email: string;
  tabId: number;
}): Promise<{ ws: WebSocket; close(): Promise<void> }> {
  const ws = new WebSocket(`ws://127.0.0.1:${params.port}${BRIDGE_WS_PATH}`);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  const sendHello = () => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: 'hello',
          clientId: params.clientId,
          displayName: params.clientId,
          pageMode: params.pageMode,
          pageUrl: 'https://labs.google/fx/tools/flow',
          tabId: params.tabId,
          email: params.email,
          supportsTabWorkers: true,
        }),
      );
    }
  };
  sendHello();

  const hbTimer = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: 'heartbeat',
          clientId: params.clientId,
          pageMode: params.pageMode,
          pageUrl: 'https://labs.google/fx/tools/flow',
          tabId: params.tabId,
          email: params.email,
        }),
      );
    }
  }, 1_500);
  hbTimer.unref?.();

  return {
    ws,
    async close() {
      clearInterval(hbTimer);
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_000);
          ws.once('close', () => {
            clearTimeout(timer);
            resolve();
          });
          ws.close();
        });
      }
    },
  };
}

describe('Project subtitle presets, duplicate-clip guard, immediate silence trim, and HTTP subtitle endpoints', () => {
  let rootDir: string;
  let sampleClipA: string;
  let sampleClipB: string;
  let silenceClip: string;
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
  let authToken: string;
  let bridgePort: number;

  let flowBehavior: (input: OrchestratorDriverInput) => Promise<OrchestratorDriverResult>;
  const mockExtensions: Array<{ close(): Promise<void> }> = [];

  async function apiFetch<T>(
    pathname: string,
    init: RequestInit = {},
  ): Promise<{ status: number; data: T }> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${authToken}`);
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const resp = await fetch(`${baseUrl}${pathname}`, { ...init, headers });
    const text = await resp.text();
    const data = text ? (JSON.parse(text) as T) : (undefined as T);
    return { status: resp.status, data };
  }

  beforeAll(async () => {
    rootDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-sub-guards-'));
    const fixturesDir = path.join(rootDir, 'fixtures');
    await mkdir(fixturesDir, { recursive: true });
    sampleClipA = path.join(fixturesDir, 'clip-a.mp4');
    sampleClipB = path.join(fixturesDir, 'clip-b.mp4');
    silenceClip = path.join(fixturesDir, 'clip-silence.mp4');
    await Promise.all([
      generateSyntheticMp4(sampleClipA, 4, 'blue', 440),
      generateSyntheticMp4(sampleClipB, 4, 'green', 554),
      generateEdgeSilenceMp4(silenceClip),
    ]);

    const dbPath = path.join(rootDir, 'studio.db');
    persistence = await PersistenceClient.open({ dbPath, inProcess: true });
    // Seed a legacy settings row missing subtitlePresets/defaultSubtitlePresetId to test backfill
    const legacySettings = { ...DEFAULT_STUDIO_SETTINGS } as Record<string, unknown>;
    delete legacySettings['subtitlePresets'];
    delete legacySettings['defaultSubtitlePresetId'];
    persistence.close();
    const rawDb = new DatabaseSync(dbPath);
    rawDb
      .prepare('INSERT OR REPLACE INTO app_settings (id, json, updated_at) VALUES (1, ?, ?)')
      .run(JSON.stringify(legacySettings), 1000);
    rawDb.close();

    persistence = await PersistenceClient.open({ dbPath, inProcess: true });
    eventHub = new StudioEventHub();
    componentManager = new ComponentManager({
      modelsDir: path.join(rootDir, 'models'),
      runtimeDir: path.join(rootDir, 'runtime'),
      legacyModelsDirs: [],
      searchSystemPath: true,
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

    subtitleStudioService = new SubtitleStudioService({
      persistence,
      componentManager,
      audioServer,
      previewCacheDir: path.join(rootDir, 'preview'),
      utilityProcessFork: null,
    });

    wsGateway = new WsGateway({ port: 0, host: '127.0.0.1' });
    const wsAddr = await wsGateway.start();
    bridgePort = wsAddr.port;

    flowBehavior = async (input) => {
      const dlDir = path.join(rootDir, 'dl');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `${input.segmentId}_${Date.now()}.mp4`);
      await copyFile(input.segmentIndex === 0 ? sampleClipA : sampleClipB, dlFile);
      return {
        ok: true,
        email: 'acct@example.com',
        creditsBefore: 100,
        creditsAfter: 88,
        mediaId: `mid_${input.segmentId}`,
        downloadUrl: `https://flow-content.google/video/${input.segmentId}.mp4`,
        downloadedFilePath: dlFile,
      };
    };

    const mockDriver: OrchestratorAutomationDriver = {
      platform: 'flow',
      probeAccount: async () => ({ email: 'acct@example.com', creditsBalance: 100 }),
      generate: (input) => flowBehavior(input),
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
    });

    authToken = 'test-token-sub';
    httpApi = new StudioHttpApiServer({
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

    const ext = await connectMockExtension({
      port: bridgePort,
      clientId: 'flow-worker-1',
      pageMode: 'flow',
      email: 'acct@example.com',
      tabId: 101,
    });
    mockExtensions.push(ext);
    await waitForCondition(
      () => orchestrator.getBrowsers().some((b) => b.clientId === 'flow-worker-1' && b.online),
      5_000,
    );
  }, 30_000);

  afterAll(async () => {
    for (const ext of mockExtensions) {
      await ext.close().catch(() => undefined);
    }
    await httpApi?.close().catch(() => undefined);
    await orchestrator?.shutdown().catch(() => undefined);
    await subtitleStudioService?.dispose().catch(() => undefined);
    await wsGateway?.close().catch(() => undefined);
    await audioServer?.close().catch(() => undefined);
    persistence?.close();
    if (rootDir) {
      await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('backfills subtitlePresets on old SQLite settings and preserves clips when patching subtitlePresetId or rowHeightPx', async () => {
    const settings = projectService.getSettings();
    expect(settings.defaultSubtitlePresetId).toBe('preset_my_speech');
    expect(settings.subtitlePresets.length).toBe(5);

    const created = await projectService.createProject({
      name: '预设初始化测试',
      subtitlePresetId: 'preset_en_general',
      rawScript: 'Hello world /// Second sentence here',
      autoGenerateSubtitles: false,
    });
    expect(created.subtitlePresetId).toBe('preset_en_general');
    expect(created.languageId).toBe('en');
    expect(created.maxSyllablesPerSegment).toBe(18);
    expect(created.syllablesPerSec).toBe(2.6);
    expect(created.segments).toHaveLength(2);

    const originalSegId = created.segments[0]!.id;
    const patched = await projectService.patchProject(created.id, {
      subtitlePresetId: 'preset_my_short',
      rowHeightPx: 240,
    });
    expect(patched.subtitlePresetId).toBe('preset_my_short');
    expect(patched.rowHeightPx).toBe(240);
    expect(patched.segments[0]!.id).toBe(originalSegId);
    expect(patched.segments).toHaveLength(2);

    await projectService.deleteProject(created.id);
  });

  it('marks duplicate mediaId and duplicate clip SHA-256 across different segment texts as needs_check, and populates immediate edge-silence trim on finish', async () => {
    // Part A: Immediate silence trim + SHA-256 duplicate guard
    let callCount = 0;
    flowBehavior = async (input) => {
      callCount++;
      const dlDir = path.join(rootDir, 'dl-dup');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `dup_${input.segmentId}_${callCount}.mp4`);
      // Both segments get the EXACT same silenceClip bytes (distinct mediaIds) -> seg 2 must trip SHA-256 guard!
      await copyFile(silenceClip, dlFile);
      return {
        ok: true,
        email: 'acct@example.com',
        creditsBefore: 100,
        creditsAfter: 88,
        mediaId: `unique_mid_${callCount}`,
        downloadUrl: `https://flow-content.google/video/${callCount}.mp4`,
        downloadedFilePath: dlFile,
      };
    };

    const proj = await projectService.createProject({
      name: '防串台与即时静音检测测试',
      languageId: 'en',
      rawScript: 'First unique English sentence /// Second distinct English sentence',
      autoGenerateSubtitles: false,
    });

    await orchestrator.start([proj.id]);
    await waitForCondition(() => !orchestrator.getPipelineStatus().running, 15_000);

    const afterRun = projectService.getProject(proj.id)!;
    const seg0 = afterRun.segments[0]!;
    const seg1 = afterRun.segments[1]!;

    expect(seg0.status).toBe('ready');
    expect(seg0.detectedTrimStartMs).not.toBeNull();
    expect(seg0.detectedTrimStartMs!).toBeGreaterThan(700);
    expect(seg0.detectedTrimEndMs).not.toBeNull();
    expect(seg0.detectedTrimEndMs!).toBeLessThan(3200);
    expect(seg0.trimStartMs).toBe(seg0.detectedTrimStartMs);
    expect(seg0.trimEndMs).toBe(seg0.detectedTrimEndMs);

    expect(seg1.status).toBe('needs_check');
    expect(seg1.error).toContain('SHA-256');

    // Part B: Duplicate mediaId guard with different file bytes
    flowBehavior = async (input) => {
      const dlDir = path.join(rootDir, 'dl-mid');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `mid_${input.segmentId}_${Date.now()}.mp4`);
      await copyFile(input.segmentIndex === 0 ? sampleClipA : sampleClipB, dlFile);
      return {
        ok: true,
        email: 'acct@example.com',
        creditsBefore: 100,
        creditsAfter: 88,
        mediaId: 'shared_media_id_999',
        downloadUrl: `https://flow-content.google/video/${input.segmentIndex}.mp4`,
        downloadedFilePath: dlFile,
      };
    };

    const proj2 = await projectService.createProject({
      name: 'mediaId重复拦截测试',
      languageId: 'en',
      rawScript: 'Alpha line one /// Beta line two',
      autoGenerateSubtitles: false,
    });
    await orchestrator.start([proj2.id]);
    await waitForCondition(() => !orchestrator.getPipelineStatus().running, 15_000);

    const afterMid = projectService.getProject(proj2.id)!;
    expect(afterMid.segments[0]!.status).toBe('ready');
    expect(afterMid.segments[1]!.status).toBe('needs_check');
    expect(afterMid.segments[1]!.error).toContain('mediaId');

    await projectService.deleteProject(proj.id);
    await projectService.deleteProject(proj2.id);
  });

  it('runs preset-driven alignProjectSubtitles, respects subtitleLocked, and serves waveform/subtitles/export-srt endpoints', async () => {
    flowBehavior = async (input) => {
      const dlDir = path.join(rootDir, 'dl-align');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `align_${input.segmentId}_${Date.now()}.mp4`);
      await copyFile(input.segmentIndex === 0 ? sampleClipA : sampleClipB, dlFile);
      return {
        ok: true,
        email: 'acct@example.com',
        creditsBefore: 100,
        creditsAfter: 88,
        mediaId: `align_mid_${input.segmentIndex}_${Date.now()}`,
        downloadUrl: `https://flow-content.google/video/${input.segmentIndex}.mp4`,
        downloadedFilePath: dlFile,
      };
    };

    const proj = await projectService.createProject({
      name: '预设对齐与HTTP编辑导出测试',
      subtitlePresetId: 'preset_en_general',
      rawScript:
        'Welcome everyone to our very first English product launch demonstration /// Thank you so much for watching our video presentation today',
      autoGenerateSubtitles: false,
    });

    orchestrator.ledger.updateBalance('acct@example.com', 200);
    await orchestrator.start([proj.id]);
    await waitForCondition(() => {
      const p = projectService.getProject(proj.id);
      return (
        Boolean(p && (p.status === 'done' || p.status === 'failed' || p.status === 'partial_failed')) &&
        !orchestrator.getPipelineStatus().running
      );
    }, 20_000).catch((err) => {
      const p = projectService.getProject(proj.id);
      const st = orchestrator.getPipelineStatus();
      const bs = orchestrator.getBrowsers().map((b) => ({
        id: b.clientId,
        online: b.online,
        vis: b.visualState,
        email: b.email,
        credits: b.creditsBalance,
        activeSeg: b.activeSegmentId,
      }));
      throw new Error(
        `${err.message}; projStatus=${p?.status}; segs=${JSON.stringify(p?.segments.map((s) => ({ id: s.id, st: s.status, err: s.error, note: s.failoverNote })))}; pipe=${JSON.stringify(st)}; browsers=${JSON.stringify(bs)}`,
      );
    });
    expect(projectService.getProject(proj.id)?.status).toBe('done');

    const compSpy = vi.spyOn(componentManager, 'getStatus').mockResolvedValue({
      ... (await componentManager.getStatus()),
      allReady: true,
      mmsFa: {
        ready: true,
        exists: true,
        verified: true,
        reusedLocal: false,
        path: 'mock-mms.onnx',
        sizeBytes: 100,
        vocabExists: true,
        vocabPath: 'mock-vocab.json',
      },
      sileroVad: {
        ready: true,
        exists: true,
        verified: true,
        reusedLocal: false,
        path: 'mock-vad.onnx',
        sizeBytes: 100,
      },
    });
    const alignSpy = vi.spyOn(subtitleStudioService, 'alignWithAnchors').mockImplementation(
      async (input) => {
        const cues = input.clipAnchors.flatMap((anchor, aIdx) => {
          const lines = anchor.lines && anchor.lines.length > 0 ? anchor.lines : [anchor.text];
          const step = Math.max(200, Math.floor((anchor.endMs - anchor.startMs) / lines.length));
          return lines.map((line, lIdx) => ({
            id: `cue-${aIdx}-${lIdx}`,
            index: 1,
            startMs: Math.round(anchor.startMs + lIdx * step),
            endMs: Math.round(anchor.startMs + (lIdx + 1) * step - 20),
            text: line,
            confidence: 0.92,
          }));
        });
        return {
          cues: cues.map((c, idx) => ({ ...c, index: idx + 1 })),
          durationMs: 8000,
          executionProvider: 'cpu',
          fallbackReason: null,
        };
      },
    );

    try {
      // 1. Align via POST /api/projects/:id/align-subtitles using preset_en_general
      const alignRes = await apiFetch<VideoProject>(`/api/projects/${proj.id}/align-subtitles`, {
        method: 'POST',
        body: JSON.stringify({ presetId: 'preset_en_general' }),
      });
      expect(alignRes.status).toBe(200);
      expect(alignSpy).toHaveBeenCalledTimes(1);
      const callArg = alignSpy.mock.calls[0]![0];
      expect(callArg.languageId).toBe('en');
      expect(callArg.pronunciationDict).toEqual([]);
      expect(callArg.clipAnchors.every((a) => Array.isArray(a.lines) && a.lines.length >= 2)).toBe(true);

      const alignedProj = alignRes.data;
      expect(alignedProj.subtitlePresetId).toBe('preset_en_general');
      expect(alignedProj.subtitleCues.length).toBeGreaterThanOrEqual(4);
      expect(alignedProj.subtitleScriptLines.length).toBe(alignedProj.subtitleCues.length);
      expect(alignedProj.finalCueCount).toBe(alignedProj.subtitleCues.length);
      expect(alignedProj.finalSrtPath).toBeTruthy();
      expect(existsSync(alignedProj.finalSrtPath!)).toBe(true);

      // 2. GET /api/projects/:id/final-waveform
      const waveRes = await apiFetch<WaveformPeaksPayload>(`/api/projects/${proj.id}/final-waveform`);
      expect(waveRes.status).toBe(200);
      expect(waveRes.data.rowId).toBe(proj.id);
      expect(waveRes.data.durationMs).toBeGreaterThan(6000);
      expect(waveRes.data.peaks.length).toBeGreaterThan(100);

      // 3. PATCH /api/projects/:id/subtitles (edit cue & lock subtitles)
      const editedCues = alignedProj.subtitleCues.map((c, idx) =>
        idx === 0 ? { ...c, text: 'Edited first line' } : c,
      );
      const patchRes = await apiFetch<VideoProject>(`/api/projects/${proj.id}/subtitles`, {
        method: 'PATCH',
        body: JSON.stringify({ cues: editedCues, locked: true }),
      });
      expect(patchRes.status).toBe(200);
      expect(patchRes.data.subtitleLocked).toBe(true);
      expect(patchRes.data.subtitleCues[0]?.text).toBe('Edited first line');
      expect(patchRes.data.subtitleCues[0]?.qa).toBeDefined();

      // 4. Auto-run alignProjectSubtitles respects subtitleLocked=true and skips overwrite;
      // manual POST /api/projects/:id/align-subtitles without forceOverwrite returns 409 SUBTITLE_LOCKED
      await orchestrator.alignProjectSubtitles(proj.id, { forceOverwrite: false, auto: true });
      expect(alignSpy).toHaveBeenCalledTimes(1);
      expect(projectService.getProject(proj.id)!.subtitleCues[0]?.text).toBe('Edited first line');

      const lockedManualRes = await apiFetch<{ error: string; code: string }>(
        `/api/projects/${proj.id}/align-subtitles`,
        {
          method: 'POST',
          body: JSON.stringify({ presetId: 'preset_en_general' }),
        },
      );
      expect(lockedManualRes.status).toBe(409);
      expect(lockedManualRes.data.code).toBe('SUBTITLE_LOCKED');
      expect(alignSpy).toHaveBeenCalledTimes(1);
      expect(projectService.getProject(proj.id)!.subtitleCues[0]?.text).toBe('Edited first line');

      // 5. POST /api/projects/:id/export-srt writes updated cues cleanly
      const exportRes = await apiFetch<ExportProjectSrtResponse>(`/api/projects/${proj.id}/export-srt`, {
        method: 'POST',
      });
      expect(exportRes.status).toBe(200);
      expect(existsSync(exportRes.data.outputPath)).toBe(true);
      const srtContent = await readFile(exportRes.data.outputPath, 'utf8');
      expect(srtContent).toContain('Edited first line');

      // 6. Explicit forceOverwrite: true overrides subtitleLocked cleanly
      const forcedAlignRes = await apiFetch<VideoProject>(
        `/api/projects/${proj.id}/align-subtitles`,
        {
          method: 'POST',
          body: JSON.stringify({ presetId: 'preset_en_general', forceOverwrite: true }),
        },
      );
      expect(forcedAlignRes.status).toBe(200);
      expect(alignSpy).toHaveBeenCalledTimes(2);
      expect(forcedAlignRes.data.subtitleCues[0]?.text).not.toBe('Edited first line');
    } finally {
      compSpy.mockRestore();
      alignSpy.mockRestore();
      await projectService.deleteProject(proj.id);
    }
  });

  it('guards concurrent identical-text sibling segments and shared normalized downloadUrl keys under mutex', async () => {
    const ext2 = await connectMockExtension({
      port: bridgePort,
      clientId: 'flow-worker-2',
      pageMode: 'flow',
      email: 'acct2@example.com',
      tabId: 102,
    });
    mockExtensions.push(ext2);
    await waitForCondition(
      () => orchestrator.getBrowsers().some((b) => b.clientId === 'flow-worker-2' && b.online),
      5_000,
    );

    try {
      // Barrier so both workers enter completion nearly simultaneously
      let arrived = 0;
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });

      flowBehavior = async (input) => {
        arrived += 1;
        if (arrived >= 2) {
          releaseBarrier();
        } else {
          await Promise.race([barrier, sleep(2_000)]);
        }
        const dlDir = path.join(rootDir, 'dl-concurrent');
        await mkdir(dlDir, { recursive: true });
        const dlFile = path.join(dlDir, `conc_${input.segmentId}_${Date.now()}.mp4`);
        // Distinct files + synthetic flow_ mediaIds, but SAME normalized /asb/<TOKEN> URL key!
        await copyFile(input.segmentIndex === 0 ? sampleClipA : sampleClipB, dlFile);
        return {
          ok: true,
          email: input.clientId === 'flow-worker-1' ? 'acct@example.com' : 'acct2@example.com',
          creditsBefore: 100,
          creditsAfter: 88,
          mediaId: `flow_synth_${input.segmentIndex}`,
          downloadUrl:
            input.segmentIndex === 0
              ? 'https://flow.google.com/asb/SHARED_TOKEN_XYZ=mm,22,15'
              : 'https://flow.google.com/asb/SHARED_TOKEN_XYZ=s512',
          downloadedFilePath: dlFile,
        };
      };

      const proj = await projectService.createProject({
        name: '并发相同台词防串台测试',
        languageId: 'en',
        // Identical text on both segments! Must STILL catch duplicate clip!
        rawScript: 'Identical spoken phrase /// Identical spoken phrase',
        autoGenerateSubtitles: false,
      });
      expect(proj.segments).toHaveLength(2);

      await orchestrator.start([proj.id]);
      await waitForCondition(() => !orchestrator.getPipelineStatus().running, 15_000);

      const finalProj = projectService.getProject(proj.id)!;
      const readyCount = finalProj.segments.filter((s) => s.status === 'ready').length;
      const checkCount = finalProj.segments.filter((s) => s.status === 'needs_check').length;
      expect(readyCount).toBe(1);
      expect(checkCount).toBe(1);
      const rejected = finalProj.segments.find((s) => s.status === 'needs_check')!;
      expect(rejected.error).toContain('asb:SHARED_TOKEN_XYZ');

      await projectService.deleteProject(proj.id);
    } finally {
      await ext2.close().catch(() => undefined);
    }
  });

  it('autoTrimProjectSilence skips autoTrimSilence=false, preserves manual trims, and does not clobber concurrent project edits', async () => {
    flowBehavior = async (input) => {
      const dlDir = path.join(rootDir, 'dl-trim-safe');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `trim_${input.segmentId}_${Date.now()}.mp4`);
      // Use distinct copies/durations so SHA-256 guard does not fire
      await copyFile(input.segmentIndex === 0 ? silenceClip : sampleClipB, dlFile);
      return {
        ok: true,
        email: 'acct@example.com',
        creditsBefore: 100,
        creditsAfter: 88,
        mediaId: `trim_mid_${input.segmentIndex}_${Date.now()}`,
        downloadUrl: `https://flow-content.google/video/trim_${input.segmentIndex}.mp4`,
        downloadedFilePath: dlFile,
      };
    };

    const proj = await projectService.createProject({
      name: '自动静音保护与并发安全测试',
      languageId: 'en',
      rawScript: 'Segment one with silence /// Segment two disabled auto trim',
      autoGenerateSubtitles: false,
    });

    orchestrator.ledger.updateBalance('acct@example.com', 200);
    await orchestrator.start([proj.id]);
    await waitForCondition(() => {
      const p = projectService.getProject(proj.id);
      return (
        Boolean(p && (p.status === 'done' || p.status === 'failed' || p.status === 'partial_failed')) &&
        !orchestrator.getPipelineStatus().running
      );
    }, 20_000).catch((err) => {
      const p = projectService.getProject(proj.id);
      const st = orchestrator.getPipelineStatus();
      const bs = orchestrator.getBrowsers().map((b) => ({
        id: b.clientId,
        online: b.online,
        vis: b.visualState,
        email: b.email,
        credits: b.creditsBalance,
        activeSeg: b.activeSegmentId,
      }));
      throw new Error(
        `${err.message}; projStatus=${p?.status}; segs=${JSON.stringify(p?.segments.map((s) => ({ id: s.id, st: s.status, err: s.error, note: s.failoverNote })))}; pipe=${JSON.stringify(st)}; browsers=${JSON.stringify(bs)}`,
      );
    });
    expect(projectService.getProject(proj.id)?.status).toBe('done');

    const seg0 = projectService.getProject(proj.id)!.segments[0]!;
    const seg1 = projectService.getProject(proj.id)!.segments[1]!;

    // Set manual trim on seg0 and disable autoTrimSilence on seg1
    await projectService.patchSegment(proj.id, seg0.id, {
      trimStartMs: 250,
      trimEndMs: 3600,
    });
    await projectService.patchSegment(proj.id, seg1.id, {
      autoTrimSilence: false,
      trimStartMs: null,
      trimEndMs: null,
    });

    // Clear manual trim on seg0? No, keep manual trim on seg0, disable autoTrimSilence on seg1,
    // and verify both are skipped when overwriteManual=false without clobbering concurrent rowHeightPx edit.
    const [trimRes, patchedProj] = await Promise.all([
      orchestrator.autoTrimProjectSilence(proj.id, { overwriteManual: false }),
      projectService.patchProject(proj.id, { rowHeightPx: 320 }),
    ]);

    expect(patchedProj.rowHeightPx).toBe(320);
    // Both seg0 (manual trim) and seg1 (autoTrimSilence=false) are skipped when overwriteManual=false
    expect(trimRes.analyzedCount).toBe(0);

    // Also verify project.autoTrimSilence=false skips all segments
    await projectService.patchProject(proj.id, { autoTrimSilence: false });
    const projDisabledRes = await orchestrator.autoTrimProjectSilence(proj.id, {
      overwriteManual: true,
    });
    expect(projDisabledRes.analyzedCount).toBe(0);

    const latest = projectService.getProject(proj.id)!;
    // Concurrent rowHeightPx edit must NOT be clobbered by autoTrimProjectSilence!
    expect(latest.rowHeightPx).toBe(320);
    // Manual trim on seg0 must be preserved when overwriteManual=false
    expect(latest.segments[0]!.trimStartMs).toBe(250);
    expect(latest.segments[0]!.trimEndMs).toBe(3600);
    // Seg1 with autoTrimSilence=false stays untouched
    expect(latest.segments[1]!.autoTrimSilence).toBe(false);
    expect(latest.segments[1]!.trimStartMs).toBeNull();

    await projectService.deleteProject(proj.id);
  });

  it('serializes concurrent ProjectService.updateSegmentState mutations without clobbering sibling updates', async () => {
    const proj = await projectService.createProject({
      name: '并发状态序列化测试',
      languageId: 'en',
      rawScript: 'First segment line /// Second segment line',
      autoGenerateSubtitles: false,
    });
    const seg0 = proj.segments[0]!;
    const seg1 = proj.segments[1]!;

    await Promise.all([
      projectService.updateSegmentState(proj.id, seg0.id, (s) => ({
        ...s,
        status: 'ready',
        mediaId: 'm-0',
        videoPath: '/tmp/clip0.mp4',
      })),
      projectService.updateSegmentState(proj.id, seg1.id, (s) => ({
        ...s,
        status: 'ready',
        mediaId: 'm-1',
        videoPath: '/tmp/clip1.mp4',
      })),
      projectService.patchProject(proj.id, { rowHeightPx: 260 }),
      projectService.saveProject({ ...proj, status: 'running' }, true, 'statusOnly'),
    ]);

    const latest = projectService.getProject(proj.id)!;
    expect(latest.rowHeightPx).toBe(260);
    expect(latest.status).toBe('running');
    expect(latest.segments[0]!.status).toBe('ready');
    expect(latest.segments[0]!.mediaId).toBe('m-0');
    expect(latest.segments[1]!.status).toBe('ready');
    expect(latest.segments[1]!.mediaId).toBe('m-1');

    await projectService.deleteProject(proj.id);
  });

  it('detects duplicate persisted sourceUrlKey across segments after fingerprint cache clear (restart simulation)', async () => {
    const proj = await projectService.createProject({
      name: '持久化sourceUrlKey去重测试',
      languageId: 'en',
      rawScript: 'Segment A /// Segment B',
      autoGenerateSubtitles: false,
    });
    const seg0 = proj.segments[0]!;

    // Simulate seg0 already persisted from prior session with sourceUrlKey (e.g. timed-out or finished)
    await projectService.updateSegmentState(proj.id, seg0.id, (s) => ({
      ...s,
      status: 'needs_check',
      sourceUrlKey: 'asb:PERSISTED_KEY_777',
      mediaId: 'flow_old_0',
    }));
    orchestrator.clearProjectClipFingerprints(proj.id);

    flowBehavior = async (input) => {
      const dlDir = path.join(rootDir, 'dl-persisted-url');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `url_${input.segmentId}_${Date.now()}.mp4`);
      await copyFile(sampleClipA, dlFile);
      return {
        ok: true,
        email: 'acct@example.com',
        creditsBefore: 100,
        creditsAfter: 88,
        mediaId: 'flow_synth_seg1',
        downloadUrl: 'https://flow.google.com/asb/PERSISTED_KEY_777=mm,22,15',
        downloadedFilePath: dlFile,
      };
    };

    orchestrator.ledger.updateBalance('acct@example.com', 200);
    await orchestrator.start([proj.id]);
    await waitForCondition(() => !orchestrator.getPipelineStatus().running, 15_000);

    const after = projectService.getProject(proj.id)!;
    expect(after.segments[1]!.status).toBe('needs_check');
    expect(after.segments[1]!.error).toContain('asb:PERSISTED_KEY_777');
    expect(after.segments[1]!.sourceUrlKey).toBe('asb:PERSISTED_KEY_777');

    await projectService.deleteProject(proj.id);
  });

  it('preserves 200ms manual trim window, explicit full-range lock, and autoTrimSilence=false in concatVideoClips', async () => {
    const outPath = path.join(rootDir, 'concat-200ms-check.mp4');
    const concatRes = await concatVideoClips({
      clips: [
        {
          filePath: silenceClip,
          segmentIndex: 0,
          segmentId: 's-200ms',
          text: 'short manual 250ms clip',
          trimStartMs: 1200,
          trimEndMs: 1420, // 220ms manual window (<300ms, >=200ms) must be respected!
        },
        {
          filePath: silenceClip,
          segmentIndex: 1,
          segmentId: 's-full-lock',
          text: 'full range locked clip',
          trimStartMs: 0,
          trimEndMs: 3900, // explicit full range must NOT be trimmed
          autoTrimSilence: false,
        },
      ],
      outputPath: outPath,
      strategy: 'smart_dual',
      ffmpegPath: resolveFfmpegPath(),
      tempDir: rootDir,
      silenceTrim: { enabled: true },
    });

    expect(existsSync(concatRes.outputPath)).toBe(true);
    expect(concatRes.appliedTrims[0]!.startMs).toBe(1200);
    expect(concatRes.appliedTrims[0]!.endMs).toBe(1420);
    expect(concatRes.appliedTrims[1]!.trimmedHeadMs).toBe(0);
    expect(concatRes.appliedTrims[1]!.trimmedTailMs).toBe(0);
  });

  it('protects locked rows in SubtitleStudioService.handoffFromProject and alignRow', async () => {
    const proj = await projectService.createProject({
      name: 'Page2锁定保护测试',
      languageId: 'en',
      rawScript: 'Locked subtitle line',
      autoGenerateSubtitles: false,
    });
    const saved = await projectService.saveProject({
      ...proj,
      finalVideoPath: sampleClipA,
      finalVideoDurationMs: 4000,
      subtitleLocked: true,
      subtitleCues: [
        {
          id: 'cue-locked-1',
          index: 1,
          startMs: 100,
          endMs: 1900,
          text: 'Original locked cue',
        },
      ],
    });

    const firstHandoff = await subtitleStudioService.handoffFromProject(saved);
    expect(firstHandoff.row.locked).toBe(true);
    expect(firstHandoff.row.cues[0]?.text).toBe('Original locked cue');

    // Re-handoff with changed project cues while locked -> existing locked row cues/status/outputPath preserved
    const modifiedProj = await projectService.saveProject({
      ...saved,
      subtitleCues: [
        {
          id: 'cue-new-2',
          index: 1,
          startMs: 0,
          endMs: 3000,
          text: 'Should NOT overwrite locked row',
        },
      ],
    });
    const secondHandoff = await subtitleStudioService.handoffFromProject(modifiedProj);
    expect(secondHandoff.row.id).toBe(firstHandoff.row.id);
    expect(secondHandoff.row.cues[0]?.text).toBe('Original locked cue');

    // alignRow on locked row throws 409 SUBTITLE_ROW_LOCKED
    await expect(
      subtitleStudioService.alignRow({
        row: secondHandoff.row,
        languageId: 'en',
        settings: DEFAULT_ALIGNMENT_SETTINGS,
        pronunciationDict: [],
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'SUBTITLE_ROW_LOCKED',
    });

    await subtitleStudioService.replaceRows(
      (await subtitleStudioService.listRows()).filter((r) => r.id !== firstHandoff.row.id),
    );
    await projectService.deleteProject(proj.id);
  });

  it('prefers project.subtitleLocked cues on handoff when existing Page 2 row is unlocked, always skips locked rows in runBatch, and preserves locked cues in alignRow', async () => {
    const proj = await projectService.createProject({
      name: 'Page1锁覆盖Page2未锁测试',
      languageId: 'en',
      rawScript: 'One two three four five six seven eight nine ten',
      autoGenerateSubtitles: false,
    });
    const unlockedProj = await projectService.saveProject({
      ...proj,
      finalVideoPath: sampleClipA,
      finalVideoDurationMs: 4000,
      subtitleLocked: false,
      subtitleCues: [
        { id: 'stale-1', index: 1, startMs: 0, endMs: 1000, text: 'Stale cue' },
      ],
    });
    const first = await subtitleStudioService.handoffFromProject(unlockedProj);
    expect(first.row.locked).toBe(false);
    expect(first.row.cues[0]?.text).toBe('Stale cue');

    // Now lock on Page 1 with updated cues while Page 2 row is unlocked -> Page 1 locked cues win!
    const lockedProj = await projectService.saveProject({
      ...unlockedProj,
      subtitleLocked: true,
      subtitleScriptLines: ['Authoritative Page 1 locked line'],
      subtitleCues: [
        { id: 'auth-1', index: 1, startMs: 200, endMs: 2200, text: 'Authoritative Page 1 locked line', locked: true },
      ],
    });
    const second = await subtitleStudioService.handoffFromProject(lockedProj);
    expect(second.row.id).toBe(first.row.id);
    expect(second.row.locked).toBe(true);
    expect(second.row.cues[0]?.text).toBe('Authoritative Page 1 locked line');
    expect(second.row.scriptLines).toEqual(['Authoritative Page 1 locked line']);

    // runBatch ALWAYS skips row.locked === true even if skipLockedRows is explicitly false
    const batchRes = await subtitleStudioService.runBatch({
      rows: [second.row],
      languageId: 'en',
      settings: { ...DEFAULT_ALIGNMENT_SETTINGS, skipLockedRows: false },
      pronunciationDict: [],
      exportSettings: DEFAULT_STUDIO_SETTINGS.export,
    });
    expect(batchRes.skipped).toBe(1);
    expect(batchRes.completed).toBe(0);
    expect(batchRes.failed).toBe(0);

    // Unlocked row with an individually locked cue preserves that cue + recomputes QA with preset
    const compSpy = vi.spyOn(componentManager, 'resolvePaths').mockResolvedValue({
      ...(await componentManager.resolvePaths()),
      mmsModelPath: 'mock-mms.onnx',
      mmsVocabPath: 'mock-vocab.json',
      sileroVadPath: 'mock-vad.onnx',
    });
    const runnerSpy = vi
      .spyOn(
        (subtitleStudioService as unknown as {
          runner: { runAlign: (...args: unknown[]) => Promise<unknown> };
        }).runner,
        'runAlign',
      )
      .mockResolvedValue({
        cancelled: false,
        cues: [
          { id: 'new-1', index: 1, startMs: 0, endMs: 500, text: 'Replaced line 1', confidence: 0.9 },
          { id: 'new-2', index: 2, startMs: 1000, endMs: 2000, text: 'One two three four five six seven eight', confidence: 0.9 },
        ],
        durationMs: 4000,
        peaks: [],
        vadIslands: [],
        previewWavPath: null,
        elapsedMs: 10,
        executionProvider: 'cpu',
        fallbackReason: null,
      });

    try {
      const alignedRes = await subtitleStudioService.alignRow({
        row: {
          ...second.row,
          locked: false,
          subtitlePresetId: 'preset_en_general',
          languageId: 'en',
          scriptLines: ['Locked line 1', 'One two three four five six seven eight'],
          cues: [
            { id: 'keep-1', index: 1, startMs: 150, endMs: 900, text: 'Manual locked cue 1', locked: true },
            { id: 'old-2', index: 2, startMs: 950, endMs: 1800, text: 'Old cue 2' },
          ],
        },
        languageId: 'en',
        settings: DEFAULT_ALIGNMENT_SETTINGS,
        pronunciationDict: [],
      });
      expect(alignedRes.cues[0]?.text).toBe('Manual locked cue 1');
      expect(alignedRes.cues[0]?.startMs).toBe(150);
      expect(alignedRes.cues[0]?.endMs).toBe(900);
      expect(alignedRes.cues[0]?.locked).toBe(true);
      expect(alignedRes.cues[1]?.text).toBe('One two three four five six seven eight');
      expect(alignedRes.cues[1]?.qa?.flags).toContain('too_fast');
    } finally {
      compSpy.mockRestore();
      runnerSpy.mockRestore();
      await subtitleStudioService.replaceRows(
        (await subtitleStudioService.listRows()).filter((r) => r.id !== first.row.id),
      );
      await projectService.deleteProject(proj.id);
    }
  });

  it('passes dynamic isConcurrentActive when siblings are active and rejects cross-project same-account sourceUrlKey duplicates', async () => {
    const ext2 = await connectMockExtension({
      port: bridgePort,
      clientId: 'flow-worker-cross',
      pageMode: 'flow',
      email: 'acct2@example.com',
      tabId: 103,
    });
    mockExtensions.push(ext2);
    await waitForCondition(
      () => orchestrator.getBrowsers().some((b) => b.clientId === 'flow-worker-cross' && b.online),
      5_000,
    );

    try {
      let sawDynamicConcurrent = false;
      let arrived = 0;
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });

      flowBehavior = async (input) => {
        arrived += 1;
        if (arrived >= 2) {
          releaseBarrier();
        } else {
          await Promise.race([barrier, sleep(2_000)]);
        }
        if (input.isConcurrentActive?.()) {
          sawDynamicConcurrent = true;
        }
        const dlDir = path.join(rootDir, 'dl-cross-acct');
        await mkdir(dlDir, { recursive: true });
        const dlFile = path.join(dlDir, `xacct_${input.segmentId}_${Date.now()}.mp4`);
        await copyFile(input.projectId.endsWith('a') || arrived === 1 ? sampleClipA : sampleClipB, dlFile);
        return {
          ok: true,
          email: 'shared.acct@example.com',
          creditsBefore: 100,
          creditsAfter: 88,
          mediaId: `flow_synth_x_${input.segmentId}`,
          downloadUrl: 'https://flow.google.com/asb/CROSS_PROJ_TOKEN=mm,22,15',
          downloadedFilePath: dlFile,
        };
      };

      orchestrator.ledger.updateBalance('shared.acct@example.com', 200);
      const projA = await projectService.createProject({
        name: '同账号项目A',
        languageId: 'en',
        rawScript: 'Project A line',
        autoGenerateSubtitles: false,
      });
      const projB = await projectService.createProject({
        name: '同账号项目B',
        languageId: 'en',
        rawScript: 'Project B line',
        autoGenerateSubtitles: false,
      });

      await orchestrator.start([projA.id, projB.id]);
      await waitForCondition(() => !orchestrator.getPipelineStatus().running, 15_000);

      expect(sawDynamicConcurrent).toBe(true);
      const finalA = projectService.getProject(projA.id)!;
      const finalB = projectService.getProject(projB.id)!;
      const readyTotal =
        finalA.segments.filter((s) => s.status === 'ready').length +
        finalB.segments.filter((s) => s.status === 'ready').length;
      const checkTotal =
        finalA.segments.filter((s) => s.status === 'needs_check').length +
        finalB.segments.filter((s) => s.status === 'needs_check').length;
      expect(readyTotal).toBe(1);
      expect(checkTotal).toBe(1);
      const rejected =
        finalA.segments.find((s) => s.status === 'needs_check') ??
        finalB.segments.find((s) => s.status === 'needs_check')!;
      expect(rejected.error).toContain('asb:CROSS_PROJ_TOKEN');

      await projectService.deleteProject(projA.id);
      await projectService.deleteProject(projB.id);
    } finally {
      await ext2.close().catch(() => undefined);
    }
  });

  it('rejects cross-project same-account mediaId duplicates even with distinct file bytes and downloadUrls', async () => {
    let callIdx = 0;
    flowBehavior = async (input) => {
      callIdx += 1;
      const dlDir = path.join(rootDir, 'dl-cross-mediaid');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `xmid_${input.segmentId}_${callIdx}.mp4`);
      await copyFile(callIdx === 1 ? sampleClipA : sampleClipB, dlFile);
      return {
        ok: true,
        email: callIdx === 1 ? 'Cross.Media@example.com' : 'cross.media@example.com',
        creditsBefore: 100,
        creditsAfter: 88,
        mediaId: 'cross_real_media_id_888',
        downloadUrl: `https://flow-content.google/video/unique_${callIdx}.mp4`,
        downloadedFilePath: dlFile,
      };
    };

    orchestrator.ledger.updateBalance('cross.media@example.com', 200);
    const projA = await projectService.createProject({
      name: '跨项目mediaId甲',
      languageId: 'en',
      rawScript: 'Cross mediaId line A',
      autoGenerateSubtitles: false,
    });
    await orchestrator.start([projA.id]);
    await waitForCondition(() => !orchestrator.getPipelineStatus().running, 15_000);

    const projB = await projectService.createProject({
      name: '跨项目mediaId乙',
      languageId: 'en',
      rawScript: 'Cross mediaId line B',
      autoGenerateSubtitles: false,
    });
    await orchestrator.start([projB.id]);
    await waitForCondition(() => !orchestrator.getPipelineStatus().running, 15_000);

    const finalA = projectService.getProject(projA.id)!;
    const finalB = projectService.getProject(projB.id)!;
    expect(finalA.segments[0]!.status).toBe('ready');
    expect(finalB.segments[0]!.status).toBe('needs_check');
    expect(finalB.segments[0]!.error).toContain('cross_real_media_id_888');
    expect(finalB.segments[0]!.error).toContain('跨项目mediaId甲');

    await projectService.deleteProject(projA.id);
    await projectService.deleteProject(projB.id);
  });

  it('rejects cross-project same-account sha256 duplicates when mediaId and downloadUrl are absent', async () => {
    let callIdx = 0;
    flowBehavior = async (input) => {
      callIdx += 1;
      const dlDir = path.join(rootDir, 'dl-cross-sha');
      await mkdir(dlDir, { recursive: true });
      const dlFile = path.join(dlDir, `xsha_${input.segmentId}_${callIdx}.mp4`);
      await copyFile(sampleClipA, dlFile);
      return {
        ok: true,
        email: 'sha.only.acct@example.com',
        creditsBefore: 100,
        creditsAfter: 88,
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: dlFile,
      };
    };

    orchestrator.ledger.updateBalance('sha.only.acct@example.com', 200);
    const projA = await projectService.createProject({
      name: '跨项目SHA甲',
      languageId: 'en',
      rawScript: 'Cross SHA line A',
      autoGenerateSubtitles: false,
    });
    await orchestrator.start([projA.id]);
    await waitForCondition(() => !orchestrator.getPipelineStatus().running, 15_000);

    const projB = await projectService.createProject({
      name: '跨项目SHA乙',
      languageId: 'en',
      rawScript: 'Cross SHA line B',
      autoGenerateSubtitles: false,
    });
    await orchestrator.start([projB.id]);
    await waitForCondition(() => !orchestrator.getPipelineStatus().running, 15_000);

    const finalA = projectService.getProject(projA.id)!;
    const finalB = projectService.getProject(projB.id)!;
    expect(finalA.segments[0]!.status).toBe('ready');
    expect(finalB.segments[0]!.status).toBe('needs_check');
    expect(finalB.segments[0]!.error).toContain('SHA-256');
    expect(finalB.segments[0]!.error).toContain('跨项目SHA甲');

    await projectService.deleteProject(projA.id);
    await projectService.deleteProject(projB.id);
  });

  it('does NOT treat same-project segments on separate browsers & distinct emails as concurrent conflict, while still isolating same-email concurrency', async () => {
    const extA = await connectMockExtension({
      port: bridgePort,
      clientId: 'flow-worker-sep-a',
      pageMode: 'flow',
      email: 'sep-a@example.com',
      tabId: 201,
    });
    const extB = await connectMockExtension({
      port: bridgePort,
      clientId: 'flow-worker-sep-b',
      pageMode: 'flow',
      email: 'sep-b@example.com',
      tabId: 202,
    });
    mockExtensions.push(extA, extB);
    await waitForCondition(
      () =>
        orchestrator.getBrowsers().some((b) => b.clientId === 'flow-worker-sep-a' && b.online) &&
        orchestrator.getBrowsers().some((b) => b.clientId === 'flow-worker-sep-b' && b.online),
      5_000,
    );

    try {
      const observations: Array<{ clientId: string; isConc: boolean | undefined; allowFallback: boolean | undefined }> = [];
      let arrived = 0;
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });

      flowBehavior = async (input) => {
        arrived += 1;
        if (arrived >= 2) releaseBarrier();
        else await Promise.race([barrier, sleep(2_000)]);

        observations.push({
          clientId: input.clientId,
          isConc: input.isConcurrentActive?.(),
          allowFallback: input.allowUnboundFallback,
        });
        const dlDir = path.join(rootDir, 'dl-sep-browsers');
        await mkdir(dlDir, { recursive: true });
        const dlFile = path.join(dlDir, `sep_${input.segmentId}_${arrived}.mp4`);
        await copyFile(arrived === 1 ? sampleClipA : sampleClipB, dlFile);
        return {
          ok: true,
          email: input.clientId === 'flow-worker-sep-a' ? 'sep-a@example.com' : 'sep-b@example.com',
          creditsBefore: 100,
          creditsAfter: 88,
          mediaId: `sep_mid_${input.segmentId}_${arrived}`,
          downloadUrl: `https://flow-content.google/video/${input.segmentId}.mp4`,
          downloadedFilePath: dlFile,
        };
      };

      orchestrator.ledger.updateBalance('sep-a@example.com', 200);
      orchestrator.ledger.updateBalance('sep-b@example.com', 200);
      const proj = await projectService.createProject({
        name: '多浏览器独立并发测试',
        languageId: 'en',
        rawScript: 'Sentence one for browser A /// Sentence two for browser B',
        autoGenerateSubtitles: false,
      });

      await orchestrator.start([proj.id]);
      await waitForCondition(() => !orchestrator.getPipelineStatus().running, 15_000);

      expect(observations.length).toBeGreaterThanOrEqual(2);
      for (const obs of observations.slice(0, 2)) {
        expect(obs.isConc).toBe(false);
        expect(obs.allowFallback).not.toBe(false);
      }
      await projectService.deleteProject(proj.id);
    } finally {
      await extA.close().catch(() => undefined);
      await extB.close().catch(() => undefined);
    }
  });

  it('refreshFlowCredits awaits an in-flight starting probe without SUPERSEDED abort, and orchestrator schedules when a browser becomes ready', async () => {
    let reads = 0;
    const slowCluster = {
      isSupported: () => true,
      getConnectedClient: () => ({ clientId: 'slow-c1', capabilities: ['tab-workers-v1'] }),
      invalidateTabsCache: () => undefined,
      listTabs: async () => [{ tabId: 701, windowId: 1, url: 'https://flow.google.com/project/p1', title: 'Flow', active: false, pageMode: 'flow' as const }],
      closeTab: async () => true,
      call: async () => { reads++; await sleep(30); return { creditsBalance: 40 }; },
      ensure: async (_opts: unknown, signal?: AbortSignal) => ({
        clientId: 'slow-c1',
        tabId: 701,
        url: 'https://flow.google.com/project/p1',
        title: 'Flow',
        workerKey: 'studio--flow',
        workerVersion: '1.2.5',
        reused: true,
        created: false,
        loginRequired: false,
        call: async () => {
          await sleep(120);
          if (signal?.aborted) {
            throw new Error(String(signal.reason || 'ABORTED'));
          }
          return {
            email: 'slow-ready@example.com',
            creditsBalance: 40,
            url: 'https://flow.google.com/project/p1',
            activeModelId: 'omni_1_1_flash',
            activeModelLabel: 'Omni 1.1 Flash',
            activeModelCost: 10,
            probedModels: [],
          };
        },
        close: async () => true,
      }),
    } as unknown as TabWorkerCluster;

    let abortObserved = false;
    const creditUpdates: Array<{ email: string | null; creditsBalance: number | null }> = [];
    const registry = new BrowserServiceRegistry({
      persistence,
      tabWorkerCluster: slowCluster,
      onAccountCreditsUpdated: (ev) => {
        creditUpdates.push({ email: ev.email, creditsBalance: ev.creditsBalance });
      },
    });
    await persistence.setBrowserServicePref('slow-c1', 'flow', true);

    const startupPromise = registry.onClientConnected('slow-c1');
    await sleep(30);
    const refreshRes = await registry.refreshFlowCredits('slow-c1').catch((err) => {
      abortObserved = true;
      throw err;
    });
    await startupPromise;

    expect(abortObserved).toBe(false);
    expect(refreshRes.state.status).toBe('ready');
    expect(refreshRes.creditsBalance).toBe(40);
    expect(creditUpdates).toContainEqual({ email: 'slow-ready@example.com', creditsBalance: 40 });

    await Promise.all([registry.refreshFlowCredits('slow-c1'), registry.refreshFlowCredits('slow-c1')]);
    expect(reads).toBe(1);
    const late = registry.refreshFlowCredits('slow-c1');
    await sleep(5);
    expect(reads).toBe(2);
    registry.reportRuntimeServiceError({
      clientId: 'slow-c1', serviceId: 'flow', errorCode: 'VERIFICATION_REQUIRED', message: '安全验证',
    });
    expect((await late).state.errorCode).toBe('VERIFICATION_REQUIRED');
    const before = creditUpdates.length;
    await registry.reconcileAll([]);
    await registry.onClientConnected('slow-c1');
    await registry.reconcileAll(['slow-c1']);
    expect((await registry.refreshFlowCredits('slow-c1')).state.errorCode).toBe('VERIFICATION_REQUIRED');
    expect(creditUpdates).toHaveLength(before);
    expect((await registry.recheck('slow-c1', 'flow')).status).toBe('ready');
  });

  it('staggers concurrent Flow launches per host when flowLaunchStaggerMs is configured and applies >=15m cooldown on unusual_activity', async () => {
    const gw2 = new WsGateway({ port: 0, host: '127.0.0.1' });
    const gwAddr = await gw2.start();
    const launchTimes: Array<{ clientId: string; at: number; segmentId: string }> = [];
    let simulateUnusualForA = false;

    const orch2 = new PipelineOrchestrator({
      projectService,
      subtitleStudioService,
      wsGateway: gw2,
      componentManager,
      persistence,
      eventHub,
      defaultOutputRootDir: path.join(rootDir, 'outputs-stagger'),
      tempDir: path.join(rootDir, 'tmp-stagger'),
      flowLaunchStaggerMs: 140,
      driverFactory: () => ({
        platform: 'flow',
        probeAccount: async (clientId) => ({
          email: clientId === 'stag-a' ? 'stag-a@example.com' : 'stag-b@example.com',
          creditsBalance: 100,
        }),
        generate: async (input) => {
          launchTimes.push({ clientId: input.clientId, at: Date.now(), segmentId: input.segmentId });
          if (simulateUnusualForA && input.clientId === 'stag-a') {
            return {
              ok: false,
              email: 'stag-a@example.com',
              creditsBefore: 100,
              creditsAfter: 100,
              mediaId: null,
              downloadUrl: null,
              downloadedFilePath: null,
              failoverCode: 'unusual_activity',
              error: 'Google Flow reported unusual activity',
            };
          }
          await sleep(160);
          const dlDir = path.join(rootDir, 'dl-stagger');
          await mkdir(dlDir, { recursive: true });
          const dlFile = path.join(dlDir, `${input.segmentId}_${input.clientId}.mp4`);
          await copyFile(launchTimes.length === 1 ? sampleClipA : sampleClipB, dlFile);
          return {
            ok: true,
            email: input.clientId === 'stag-a' ? 'stag-a@example.com' : 'stag-b@example.com',
            creditsBefore: 100,
            creditsAfter: 88,
            mediaId: `stag_mid_${input.segmentId}`,
            downloadUrl: `https://flow-content.google/video/${input.segmentId}.mp4`,
            downloadedFilePath: dlFile,
          };
        },
      }),
    });

    const extA = await connectMockExtension({
      port: gwAddr.port,
      clientId: 'stag-a',
      pageMode: 'flow',
      email: 'stag-a@example.com',
      tabId: 801,
    });
    const extB = await connectMockExtension({
      port: gwAddr.port,
      clientId: 'stag-b',
      pageMode: 'flow',
      email: 'stag-b@example.com',
      tabId: 802,
    });

    try {
      await waitForCondition(
        () =>
          orch2.getBrowsers().some((b) => b.clientId === 'stag-a' && b.online) &&
          orch2.getBrowsers().some((b) => b.clientId === 'stag-b' && b.online),
        5_000,
      );
      orch2.ledger.updateBalance('stag-a@example.com', 100);
      orch2.ledger.updateBalance('stag-b@example.com', 100);

      const proj = await projectService.createProject({
        name: '交错提交测试',
        languageId: 'en',
        rawScript: 'Stagger first sentence /// Stagger second sentence',
        autoGenerateSubtitles: false,
      });

      await orch2.start([proj.id]);
      await waitForCondition(() => !orch2.getPipelineStatus().running, 15_000);

      expect(launchTimes.length).toBeGreaterThanOrEqual(2);
      const deltaMs = launchTimes[1]!.at - launchTimes[0]!.at;
      expect(deltaMs).toBeGreaterThanOrEqual(90);

      // Verify unusual_activity sets >=15 minute cooldown on flagged email
      simulateUnusualForA = true;
      const beforeFailMs = Date.now();
      const beforeLaunches = launchTimes.length;
      await orch2.rerunSegment(proj.id, proj.segments[0]!.id);
      await waitForCondition(() => !orch2.getPipelineStatus().running, 15_000);
      const snapA = orch2.ledger.getAccountSnapshot('stag-a@example.com', Date.now());
      expect(launchTimes).toHaveLength(beforeLaunches + 1);
      expect(orch2.getPipelineStatus().queuedSegmentIds).toEqual([]);
      const paused = projectService.getProject(proj.id)!;
      expect(paused.status).not.toBe('running');
      expect(paused.segments[0]).toMatchObject({ status: 'needs_check', failoverNote: null });
      expect(paused.segments[0]?.error).toContain('安全验证');
      expect(snapA?.cooldownReason).toBe('unusual_activity');
      expect(snapA?.cooldownUntil).toBeGreaterThanOrEqual(beforeFailMs + 14 * 60_000);

      await projectService.deleteProject(proj.id);
    } finally {
      await extA.close().catch(() => undefined);
      await extB.close().catch(() => undefined);
      await orch2.shutdown().catch(() => undefined);
      await gw2.close().catch(() => undefined);
    }
  });

  it('gates second Flow browser via Canary until first segment submits and proves', async () => {
    const gwCanary = new WsGateway({ port: 0, host: '127.0.0.1' });
    const gwAddr = await gwCanary.start();
    const launchEvents: Array<{ clientId: string; segmentIndex: number; at: number }> = [];

    const orchCanary = new PipelineOrchestrator({
      projectService,
      subtitleStudioService,
      wsGateway: gwCanary,
      componentManager,
      persistence,
      eventHub,
      defaultOutputRootDir: path.join(rootDir, 'outputs-canary'),
      tempDir: path.join(rootDir, 'tmp-canary'),
      canaryProveDelayMs: 220,
      driverFactory: () => ({
        platform: 'flow',
        probeAccount: async (clientId) => ({
          email: clientId === 'canary-a' ? 'canary-a@example.com' : 'canary-b@example.com',
          creditsBalance: 100,
        }),
        generate: async (input) => {
          launchEvents.push({
            clientId: input.clientId,
            segmentIndex: input.segmentIndex,
            at: Date.now(),
          });
          if (input.segmentIndex === 0) {
            await sleep(80);
            input.onSubmitted?.({
              email: 'canary-a@example.com',
              pageUrl: 'https://labs.google/fx/tools/flow/project/canary-1',
              mediaId: null,
            });
            await sleep(360);
          } else {
            await sleep(60);
          }
          const dlDir = path.join(rootDir, 'dl-canary');
          await mkdir(dlDir, { recursive: true });
          const dlFile = path.join(dlDir, `${input.segmentId}_${input.clientId}.mp4`);
          await copyFile(input.segmentIndex === 0 ? sampleClipA : sampleClipB, dlFile);
          return {
            ok: true,
            email: input.clientId === 'canary-a' ? 'canary-a@example.com' : 'canary-b@example.com',
            creditsBefore: 100,
            creditsAfter: 88,
            mediaId: `canary_mid_${input.segmentId}`,
            downloadUrl: `https://flow-content.google/video/${input.segmentId}.mp4`,
            downloadedFilePath: dlFile,
          };
        },
      }),
    });

    const extA = await connectMockExtension({
      port: gwAddr.port,
      clientId: 'canary-a',
      pageMode: 'flow',
      email: 'canary-a@example.com',
      tabId: 901,
    });
    const extB = await connectMockExtension({
      port: gwAddr.port,
      clientId: 'canary-b',
      pageMode: 'flow',
      email: 'canary-b@example.com',
      tabId: 902,
    });

    try {
      await waitForCondition(
        () =>
          orchCanary.getBrowsers().some((b) => b.clientId === 'canary-a' && b.online) &&
          orchCanary.getBrowsers().some((b) => b.clientId === 'canary-b' && b.online),
        5_000,
      );
      orchCanary.ledger.updateBalance('canary-a@example.com', 100);
      orchCanary.ledger.updateBalance('canary-b@example.com', 100);

      const proj = await projectService.createProject({
        name: 'Canary探路门控测试',
        languageId: 'en',
        rawScript: 'Canary probe sentence one /// Follower sentence two',
        autoGenerateSubtitles: false,
      });

      await orchCanary.start([proj.id]);
      await waitForCondition(() => !orchCanary.getPipelineStatus().running, 15_000);

      expect(launchEvents).toHaveLength(2);
      expect(launchEvents[0]?.segmentIndex).toBe(0);
      expect(launchEvents[1]?.segmentIndex).toBe(1);
      const delayMs = launchEvents[1]!.at - launchEvents[0]!.at;
      expect(delayMs).toBeGreaterThanOrEqual(220);

      const finished = projectService.getProject(proj.id)!;
      expect(finished.segments.every((s) => s.status === 'ready')).toBe(true);
      await projectService.deleteProject(proj.id);
    } finally {
      await extA.close().catch(() => undefined);
      await extB.close().catch(() => undefined);
      await orchCanary.shutdown().catch(() => undefined);
      await gwCanary.close().catch(() => undefined);
    }
  });

  it('updates linked unlocked Page 2 subtitle_rows duration automatically on re-concat', async () => {
    const segDir = path.join(rootDir, 'reconcat-sync');
    await mkdir(segDir, { recursive: true });
    const clip0 = path.join(segDir, 'seg0.mp4');
    const clip1 = path.join(segDir, 'seg1.mp4');
    await copyFile(sampleClipA, clip0);
    await copyFile(sampleClipB, clip1);

    const proj = await projectService.createProject({
      name: '重拼同步Page2时长测试',
      languageId: 'en',
      rawScript: 'First segment line /// Second segment line',
      autoGenerateSubtitles: false,
    });
    const savedReady = await projectService.saveProject({
      ...proj,
      status: 'ready',
      segments: proj.segments.map((seg, idx) => ({
        ...seg,
        status: 'ready' as const,
        progress: 100,
        videoPath: idx === 0 ? clip0 : clip1,
        actualDurationMs: 4000,
        autoTrimSilence: false,
      })),
    });

    const firstConcat = await orchestrator.concatProject(savedReady.id);
    const handoff = await subtitleStudioService.handoffFromProject(firstConcat);
    expect(handoff.row.locked).toBe(false);
    const initialDurationMs = handoff.row.durationMs;
    expect(initialDurationMs).toBeGreaterThan(6000);

    // Trim 1500ms from segment 0 and re-concat -> Page 2 unlocked row durationMs must shrink automatically
    await projectService.patchSegment(savedReady.id, savedReady.segments[0]!.id, {
      trimStartMs: 1500,
      trimEndMs: 4000,
    });
    const secondConcat = await orchestrator.concatProject(savedReady.id);
    expect(secondConcat.finalVideoDurationMs).toBeLessThan(initialDurationMs! - 1000);

    const rowsAfter = await subtitleStudioService.listRows();
    const syncedRow = rowsAfter.find((r) => r.sourceProjectId === savedReady.id);
    expect(syncedRow).toBeDefined();
    expect(syncedRow!.durationMs).toBe(secondConcat.finalVideoDurationMs);

    await subtitleStudioService.replaceRows(rowsAfter.filter((r) => r.sourceProjectId !== savedReady.id));
    await projectService.deleteProject(savedReady.id);
  });

  it('matches recreated same-name project Page 2 subtitle_row by finalVideoPath when old sourceProjectId was deleted', async () => {
    const segDir = path.join(rootDir, 'recreated-audioPath-sync');
    await mkdir(segDir, { recursive: true });
    const clip0 = path.join(segDir, 'seg0.mp4');
    const clip1 = path.join(segDir, 'seg1.mp4');
    await copyFile(sampleClipA, clip0);
    await copyFile(sampleClipB, clip1);

    const projectName = '同名重建同步Page2测试';
    const proj1 = await projectService.createProject({
      name: projectName,
      languageId: 'en',
      rawScript: 'Line one /// Line two',
      autoGenerateSubtitles: false,
    });
    const proj1Ready = await projectService.saveProject({
      ...proj1,
      status: 'ready',
      segments: proj1.segments.map((seg, idx) => ({
        ...seg,
        status: 'ready' as const,
        progress: 100,
        videoPath: idx === 0 ? clip0 : clip1,
        actualDurationMs: 4000,
        autoTrimSilence: false,
      })),
    });
    const firstConcat = await orchestrator.concatProject(proj1Ready.id);
    const handoff = await subtitleStudioService.handoffFromProject(firstConcat);
    const oldDurationMs = handoff.row.durationMs;

    // Delete old project (Page 2 unlocked row keeps old sourceProjectId + same audioPath)
    await projectService.deleteProject(proj1Ready.id);

    // Recreate same-name project (different id, identical <projectName>_final.mp4 path)
    const proj2 = await projectService.createProject({
      name: projectName,
      languageId: 'en',
      rawScript: 'Line one /// Line two',
      autoGenerateSubtitles: false,
    });
    const proj2Ready = await projectService.saveProject({
      ...proj2,
      status: 'ready',
      segments: proj2.segments.map((seg, idx) => ({
        ...seg,
        status: 'ready' as const,
        progress: 100,
        videoPath: idx === 0 ? clip0 : clip1,
        actualDurationMs: 4000,
        trimStartMs: idx === 0 ? 1500 : undefined,
        trimEndMs: idx === 0 ? 4000 : undefined,
        autoTrimSilence: false,
      })),
    });
    const secondConcat = await orchestrator.concatProject(proj2Ready.id);
    expect(secondConcat.finalVideoDurationMs).toBeLessThan(oldDurationMs! - 1000);

    const rowsAfter = await subtitleStudioService.listRows();
    const syncedRow = rowsAfter.find((r) => r.id === handoff.row.id);
    expect(syncedRow).toBeDefined();
    expect(syncedRow!.sourceProjectId).toBe(proj2Ready.id);
    expect(syncedRow!.durationMs).toBe(secondConcat.finalVideoDurationMs);

    await subtitleStudioService.replaceRows(rowsAfter.filter((r) => r.id !== handoff.row.id));
    await projectService.deleteProject(proj2Ready.id);
  });

  it('self-heals persisted failed project with all pending segments on initialize() while preserving real concat failures', async () => {
    const healDir = await mkdtemp(path.join(os.tmpdir(), 'fvs-heal-init-'));
    const healDbPath = path.join(healDir, 'heal.sqlite');
    const healPersistence = await PersistenceClient.open({ dbPath: healDbPath, inProcess: true });

    try {
      const seedService = new ProjectService({
        persistence: healPersistence,
        eventHub: new StudioEventHub(),
        assetCacheRootDir: path.join(healDir, 'assets'),
      });
      await seedService.initialize();

      const pendingFailedBase = await seedService.createProject({
        name: 'Stuck Failed Pending Project',
        languageId: 'en',
        rawScript: 'Line one /// Line two',
        autoGenerateSubtitles: false,
      });
      await seedService.saveProject({
        ...pendingFailedBase,
        status: 'failed',
        error: 'stale transient error from prior run',
        segments: pendingFailedBase.segments.map((seg) => ({
          ...seg,
          status: 'pending' as const,
          error: null,
        })),
      });

      const realConcatFailedBase = await seedService.createProject({
        name: 'Real Concat Failure Project',
        languageId: 'en',
        rawScript: 'Ready one /// Ready two',
        autoGenerateSubtitles: false,
      });
      await seedService.saveProject({
        ...realConcatFailedBase,
        status: 'failed',
        error: 'ffmpeg concat exited with code 1',
        segments: realConcatFailedBase.segments.map((seg, idx) => ({
          ...seg,
          status: 'ready' as const,
          progress: 100,
          videoPath: path.join(healDir, `ready-${idx}.mp4`),
          actualDurationMs: 4000,
        })),
      });

      const restartedService = new ProjectService({
        persistence: healPersistence,
        eventHub: new StudioEventHub(),
        assetCacheRootDir: path.join(healDir, 'assets'),
      });
      await restartedService.initialize();

      const healed = restartedService.getProject(pendingFailedBase.id);
      expect(healed).toBeDefined();
      expect(healed!.status).toBe('ready');
      expect(healed!.error).toBeNull();

      const preserved = restartedService.getProject(realConcatFailedBase.id);
      expect(preserved).toBeDefined();
      expect(preserved!.status).toBe('failed');
      expect(preserved!.error).toBe('ffmpeg concat exited with code 1');
    } finally {
      await healPersistence.close();
      await rm(healDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
