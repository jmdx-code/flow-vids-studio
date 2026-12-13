import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AccountCreditLedger } from '../../src/domain/credit-ledger.js';
import { MediaBatchCoordinator } from '../../src/application/orchestrator/media-batch-coordinator.js';
import {
  formatWorkerBrowserLabel,
  mapDriverStageToSegmentStatus,
  normalizeRealMediaId,
  sanitizeDirSegment,
} from '../../src/application/orchestrator/orchestrator-types.js';
import { SchedulerCoordinator } from '../../src/application/orchestrator/scheduler-coordinator.js';
import { SegmentExecutionCoordinator } from '../../src/application/orchestrator/segment-execution-coordinator.js';
import { WorkerPoolCoordinator } from '../../src/application/orchestrator/worker-pool-coordinator.js';
import { PipelineOrchestrator } from '../../src/application/pipeline-orchestrator.js';
import type { ProjectService } from '../../src/application/project-service.js';
import type { SubtitleStudioService } from '../../src/application/subtitle-studio-service.js';
import type { StudioEventHub } from '../../src/application/event-hub.js';
import type { BrowserServiceRegistry } from '../../src/infrastructure/bridge/browser-service-registry.js';
import type { ExtensionUpdates } from '../../src/infrastructure/bridge/extension-updates.js';
import type { LocalBrowserLabels } from '../../src/infrastructure/bridge/local-browser-labels.js';
import type { TabWorkerCluster } from '../../src/infrastructure/bridge/tab-worker-cluster.js';
import type { ConnectedBridgeClient, WsGateway } from '../../src/infrastructure/bridge/ws-gateway.js';
import type { ComponentManager } from '../../src/infrastructure/media/component-manager.js';
import type { PersistenceClient } from '../../src/infrastructure/persistence/persistence-client.js';
import {
  createDefaultBrowserServices,
  createIdleBatchWorkflowStatus,
  DEFAULT_STUDIO_SETTINGS,
  type BrowserWorkerState,
  type StudioSettings,
  type VideoProject,
  type VideoSegment,
} from '../../src/shared/types.js';

function makeSegment(overrides: Partial<VideoSegment> = {}): VideoSegment {
  return {
    id: 'seg-1',
    projectId: 'proj-1',
    segmentIndex: 0,
    segmentText: 'hello world',
    syllableCount: 4,
    targetDurationSec: 5,
    estimatedCredits: 2,
    actualCreditsDelta: null,
    renderedPrompt: 'say hello world',
    customPromptOverride: null,
    startAssetId: null,
    endAssetId: null,
    status: 'pending',
    progress: 0,
    assignedClientId: null,
    assignedEmail: null,
    assignedPlatform: null,
    assignedBrowserLabel: null,
    mediaId: null,
    sourceUrlKey: null,
    videoPath: null,
    actualDurationMs: null,
    failoverNote: null,
    error: null,
    retryCount: 0,
    updatedAt: 1_000,
    ...overrides,
  };
}

function makeProject(overrides: Partial<VideoProject> = {}): VideoProject {
  return {
    id: 'proj-1',
    orderIndex: 0,
    name: 'Test Project',
    sourceType: 'manual',
    languageId: 'my',
    rawScript: 'hello world',
    maxSyllablesPerSegment: 38,
    syllablesPerSec: 4.5,
    templateId: 'tpl_my_general',
    platform: 'flow',
    modelId: 'omni_1_2_flash',
    resolution: '720p',
    aspectRatio: '9:16',
    outputsPerPrompt: 1,
    useEndFrames: false,
    autoGenerateSubtitles: false,
    selected: true,
    status: 'ready',
    estimatedTotalDurationSec: 5,
    estimatedTotalCredits: 2,
    outputDir: null,
    finalVideoPath: null,
    finalVideoDurationMs: null,
    concatModeUsed: null,
    finalSrtPath: null,
    finalCueCount: null,
    subtitlePresetId: null,
    subtitleCues: [],
    subtitleScriptLines: [],
    subtitleLocked: false,
    error: null,
    assets: [],
    segments: [makeSegment()],
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function createStubProjectService(initialProjects: VideoProject[] = []): {
  projectService: ProjectService;
  projects: Map<string, VideoProject>;
  settings: StudioSettings;
} {
  const projects = new Map(initialProjects.map((p) => [p.id, structuredClone(p)]));
  let settings: StudioSettings = structuredClone(DEFAULT_STUDIO_SETTINGS);

  const projectService = {
    assetCacheRootDir: path.join(os.tmpdir(), 'fvs-test-assets'),
    getSettings: () => structuredClone(settings),
    patchSettings: vi.fn(async (patch: Partial<StudioSettings>) => {
      settings = { ...settings, ...patch };
      return structuredClone(settings);
    }),
    listProjects: () => Array.from(projects.values()).map((p) => structuredClone(p)),
    getProject: (id: string) => {
      const found = projects.get(id);
      return found ? structuredClone(found) : null;
    },
    saveProject: vi.fn(async (proj: VideoProject) => {
      const cloned = structuredClone(proj);
      projects.set(cloned.id, cloned);
      return structuredClone(cloned);
    }),
    updateSegmentState: vi.fn(
      async (
        projectId: string,
        segmentId: string,
        updater: (seg: VideoSegment) => VideoSegment,
      ) => {
        const proj = projects.get(projectId);
        if (!proj) return null;
        const idx = proj.segments.findIndex((s) => s.id === segmentId);
        if (idx < 0) return null;
        const nextSeg = updater(structuredClone(proj.segments[idx]!));
        proj.segments[idx] = nextSeg;
        proj.updatedAt = Date.now();
        return { project: structuredClone(proj), segment: structuredClone(nextSeg) };
      },
    ),
    prepareSegmentRerun: vi.fn(async (projectId: string, segmentId: string) => {
      const proj = projects.get(projectId);
      if (!proj) throw new Error(`Missing project ${projectId}`);
      const seg = proj.segments.find((s) => s.id === segmentId);
      if (!seg) throw new Error(`Missing segment ${segmentId}`);
      seg.status = 'pending';
      seg.progress = 0;
      seg.error = null;
      return { project: structuredClone(proj), segment: structuredClone(seg) };
    }),
    retryFailedSegments: vi.fn(async (projectId: string) => {
      const proj = projects.get(projectId);
      if (!proj) throw new Error(`Missing project ${projectId}`);
      for (const seg of proj.segments) {
        if (seg.status === 'failed' || seg.status === 'needs_check') {
          seg.status = 'pending';
          seg.progress = 0;
          seg.error = null;
        }
      }
      return structuredClone(proj);
    }),
    syncProbedFlowModelSpecs: vi.fn(async () => false),
  } as unknown as ProjectService;

  return {
    projectService,
    projects,
    get settings() {
      return settings;
    },
  };
}

function createStubEventHub(): {
  eventHub: StudioEventHub;
  broadcasts: Array<{ event: string; data: unknown }>;
  notices: Array<{ level: string; message: string }>;
} {
  const broadcasts: Array<{ event: string; data: unknown }> = [];
  const notices: Array<{ level: string; message: string }> = [];
  const eventHub = {
    broadcast: vi.fn((event: string, data: unknown) => {
      broadcasts.push({ event, data });
    }),
    emitNotice: vi.fn((level: string, message: string) => {
      notices.push({ level, message });
    }),
  } as unknown as StudioEventHub;
  return { eventHub, broadcasts, notices };
}

function createStubPersistence(): PersistenceClient {
  return {
    appendLog: vi.fn(async () => undefined),
    listRecentLogs: vi.fn(async () => []),
    recordCreditObservation: vi.fn(async () => undefined),
    listUploadedAssets: vi.fn(async () => []),
    upsertUploadedAsset: vi.fn(async () => undefined),
    listMediaClaims: vi.fn(async () => []),
    upsertMediaClaims: vi.fn(async () => undefined),
  } as unknown as PersistenceClient;
}

function createStubWsGateway(clients: ConnectedBridgeClient[] = []): WsGateway & {
  listeners: Map<string, Set<(...args: unknown[]) => void>>;
  removeClient: (clientId: string) => void;
} {
  const clientMap = new Map(clients.map((c) => [c.clientId, c]));
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  return {
    listeners,
    removeClient: (clientId: string) => {
      clientMap.delete(clientId);
    },
    on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(cb);
      listeners.set(event, set);
    }),
    off: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(cb);
    }),
    listClients: vi.fn(() => Array.from(clientMap.values())),
    getClient: vi.fn((id: string) => clientMap.get(id)),
    isClientConnected: vi.fn((id: string) => clientMap.has(id)),
    cleanupClient: vi.fn(async () => ({ closedTabs: 0 })),
    cleanupAllClients: vi.fn(async () => ({ closedTabs: 0 })),
  } as unknown as WsGateway & {
    listeners: Map<string, Set<(...args: unknown[]) => void>>;
    removeClient: (clientId: string) => void;
  };
}

function createStubServiceRegistry(): BrowserServiceRegistry {
  const servicesByClient = new Map<string, ReturnType<typeof createDefaultBrowserServices>>();
  const aliasByClient = new Map<string, string>();
  const lockByClient = new Map<string, string | null>();
  return {
    initialize: vi.fn(async () => undefined),
    onClientConnected: vi.fn(async () => undefined),
    onTabRemoved: vi.fn(async () => undefined),
    reconcileAll: vi.fn(async () => undefined),
    refreshFlowCredits: vi.fn(async () => ({ email: null, creditsBalance: null })),
    toggle: vi.fn(async () => undefined),
    recheck: vi.fn(async () => undefined),
    applyFlowModelToAllReadyClients: vi.fn(async () => undefined),
    applyFlowModelToClient: vi.fn(async () => undefined),
    setFlowModelLock: vi.fn(async (clientId: string, modelId: string | null) => {
      lockByClient.set(clientId, modelId);
    }),
    setAlias: vi.fn(async (clientId: string, alias: string) => {
      aliasByClient.set(clientId, alias);
    }),
    getAlias: vi.fn((clientId: string) => aliasByClient.get(clientId) ?? ''),
    getFlowModelLock: vi.fn((clientId: string) => lockByClient.get(clientId) ?? null),
    getServicesForClient: vi.fn(
      (clientId: string) => servicesByClient.get(clientId) ?? createDefaultBrowserServices(),
    ),
    recordObservedEmailAndCredits: vi.fn(),
  } as unknown as BrowserServiceRegistry;
}

describe('Orchestrator modularization boundaries & isolated coordinators', () => {
  let tmpRoot: string;

  beforeAll(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'fvs-orch-boundaries-'));
  });

  afterAll(async () => {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  it('enforces zero cross-coordinator direct imports', () => {
    const orchestratorDir = path.resolve('src/application/orchestrator');
    const coordinatorFiles = [
      'worker-pool-coordinator.ts',
      'scheduler-coordinator.ts',
      'segment-execution-coordinator.ts',
      'media-batch-coordinator.ts',
    ];
    const forbiddenTargets = [
      'worker-pool-coordinator',
      'scheduler-coordinator',
      'segment-execution-coordinator',
      'media-batch-coordinator',
    ];

    for (const file of coordinatorFiles) {
      const content = fs.readFileSync(path.join(orchestratorDir, file), 'utf8');
      for (const target of forbiddenTargets) {
        if (`${target}.ts` === file) continue;
        expect(content).not.toContain(target);
      }
    }
  });

  it('validates pure helpers in orchestrator-types.ts', () => {
    expect(normalizeRealMediaId('flow_abc')).toBeNull();
    expect(normalizeRealMediaId('  media-123  ')).toBe('media-123');
    expect(sanitizeDirSegment('bad<>:"name', 'fallback')).toBe('bad____name');
    expect(sanitizeDirSegment('...', 'fallback')).toBe('fallback');
    expect(mapDriverStageToSegmentStatus('probing')).toBe('claimed');
    expect(mapDriverStageToSegmentStatus('uploading')).toBe('uploading');
    expect(mapDriverStageToSegmentStatus('ready')).toBe('ready');
    expect(formatWorkerBrowserLabel({ alias: 'AliasA', browserProfileName: '2' }, 'a@b.com')).toBe(
      'AliasA',
    );
    expect(formatWorkerBrowserLabel({ browserProfileName: '8' }, 'a@b.com')).toBe('浏览器 8');
  });

  it('tests WorkerPoolCoordinator in isolation (connect, disconnect abort, calibration)', async () => {
    const proj = makeProject({
      segments: [makeSegment({ id: 's1', targetDurationSec: 5, estimatedCredits: 10 })],
    });
    const { projectService } = createStubProjectService([proj]);
    const { eventHub } = createStubEventHub();
    const persistence = createStubPersistence();
    const client: ConnectedBridgeClient = {
      clientId: 'client-1',
      email: 'user@example.com',
      pageMode: 'vids',
      pageUrl: 'https://docs.google.com/videos/d/p1/edit',
      tabId: 101,
      capabilities: ['tab-workers-v1'],
      extensionId: 'ext-1',
      extensionVersion: '1.2.9',
      buildHash: 'hash1',
      connectedAt: 100,
      lastHeartbeatAt: Date.now(),
    } as ConnectedBridgeClient;
    const wsGateway = createStubWsGateway([client]);
    const serviceRegistry = createStubServiceRegistry();
    const abortInFlightForClient = vi.fn();
    const triggerScheduleTick = vi.fn();

    const pool = new WorkerPoolCoordinator({
      projectService,
      wsGateway,
      tabWorkerCluster: {
        listTabs: vi.fn(async () => []),
        focusTab: vi.fn(async () => undefined),
        reloadTab: vi.fn(async () => ({ tabId: 101 })),
      } as unknown as TabWorkerCluster,
      serviceRegistry,
      localBrowserLabels: {
        registerExtensionId: vi.fn(),
        refresh: vi.fn(async () => false),
        getLabel: vi.fn(() => '8'),
      } as unknown as LocalBrowserLabels,
      extensionUpdates: {
        supportsAutoReload: vi.fn(() => true),
        isClientOutdated: vi.fn(() => false),
        maybeAutoReload: vi.fn(async () => undefined),
        getTargetInfo: vi.fn(() => ({ expectedVersion: '1.2.9', expectedBuildHash: 'h', extensionDir: '' })),
        setTarget: vi.fn(),
        reloadAll: vi.fn(async () => ({ requested: 0, results: [] })),
      } as unknown as ExtensionUpdates,
      persistence,
      eventHub,
      getInFlightCount: () => 0,
      abortInFlightForClient,
      isPipelineRunning: () => true,
      isPipelineStopping: () => false,
      getActiveProjectIds: () => [proj.id],
      getPipelineStatus: () => ({
        running: true,
        stopping: false,
        activeProjectIds: [proj.id],
        activeSegmentIds: [],
        queuedSegmentIds: [],
        totalPendingSegments: 1,
        totalActiveSegments: 0,
        totalReadySegments: 0,
        totalFailedSegments: 0,
        totalOnlineBrowsers: 1,
        totalAvailableCredits: 0,
        startedAt: 100,
      }),
      getBatchStatus: () => createIdleBatchWorkflowStatus(),
      isShutdown: () => false,
      triggerScheduleTick,
      maybeAutoClaimForReconnectedClient: vi.fn(async () => undefined),
      claimBrowserClipsForProject: vi.fn(async () => ({
        project: proj,
        scannedBrowsers: 0,
        claimedCount: 0,
        inProgressCount: 0,
        ambiguousCount: 0,
        skippedErrorCount: 0,
      })),
      getPostProcessingCount: () => 0,
      getDriver: vi.fn(),
    });

    pool.handleClientConnected(client);
    expect(pool.getBrowsers()).toHaveLength(1);
    expect(pool.getWorker('client-1')?.browserProfileName).toBe('8');
    await pool.probeWorkerAccount('client-1', true);
    expect(serviceRegistry.refreshFlowCredits).toHaveBeenCalledWith('client-1');
    expect(pool.isClientProbing('client-1')).toBe(false);

    pool.ledger.setCooldown('user@example.com', 60_000, 'rate_limited');
    const cleared = await pool.clearBrowserCooldown('client-1');
    expect(cleared.cooldownUntil).toBeNull();
    expect(triggerScheduleTick).toHaveBeenCalled();

    const updatedSettings = await pool.applyCalibration({
      modelId: 'omni_1_2_flash',
      resolution: '720p',
      durationSec: 5,
      observedCost: 3,
    });
    expect(updatedSettings.modelSpecs.find((s) => s.id === 'omni_1_2_flash')).toBeDefined();
    expect(projectService.saveProject).toHaveBeenCalled();

    wsGateway.removeClient('client-1');
    pool.handleClientDisconnected({ clientId: 'client-1', reason: 'closed' } as never);
    expect(abortInFlightForClient).toHaveBeenCalledWith('client-1');
    expect(pool.getWorker('client-1')?.online).toBe(false);
  });

  it('tests SchedulerCoordinator in isolation (rerunSegment precision, retry transient cleanup, ultra guard auto-pause)', async () => {
    const seg1 = makeSegment({ id: 'seg-1', segmentIndex: 0, status: 'pending' });
    const seg2 = makeSegment({ id: 'seg-2', segmentIndex: 1, status: 'pending' });
    const ultraProj = makeProject({
      id: 'proj-ultra',
      modelId: 'veo_3_1_lite_low_priority',
      segments: [seg1, seg2],
    });
    const { projectService } = createStubProjectService([ultraProj]);
    const { eventHub, notices } = createStubEventHub();
    const wsGateway = createStubWsGateway([]);
    const ledger = new AccountCreditLedger();
    ledger.updateBalance('pro@example.com', 50);

    const services = createDefaultBrowserServices();
    services.flow.enabled = true;
    services.flow.status = 'ready';
    services.flow.tabId = 10;
    services.flow.planTier = 'pro';
    services.flow.email = 'pro@example.com';

    const proWorker: BrowserWorkerState = {
      clientId: 'pro-client',
      displayName: 'Pro',
      browserProfileName: '5',
      alias: '',
      email: 'pro@example.com',
      pageMode: 'flow',
      pageUrl: 'https://labs.google/fx/tools/flow',
      tabId: 10,
      online: true,
      supportsTabWorkers: true,
      supportsAutoReload: true,
      extensionId: 'ext',
      extensionVersion: '1.2.9',
      extensionBuildHash: 'h',
      extensionOutdated: false,
      connectedAt: 100,
      lastHeartbeatAt: Date.now(),
      visualState: 'idle',
      creditsBalance: 50,
      creditsReserved: 0,
      activeSegmentId: null,
      activeProjectName: null,
      activeSegmentLabel: null,
      activeStage: null,
      activeProgress: 0,
      cooldownUntil: null,
      cooldownReason: null,
      recentFailures: 0,
      uploadedAssetHashes: [],
      services,
    };

    const clearSegmentTransientState = vi.fn();
    const clearSegmentClipFingerprint = vi.fn();
    const launchSegmentTask = vi.fn();
    let shutdownFlag = false;

    const scheduler = new SchedulerCoordinator({
      projectService,
      wsGateway,
      eventHub,
      ledger,
      isShutdown: () => shutdownFlag,
      isBatchActive: () => false,
      notifyBatchWaiters: vi.fn(),
      maybeFinalizeProject: vi.fn(async () => undefined),
      getPostProcessingCount: () => 0,
      isProjectPostProcessing: () => false,
      claimBrowserClipsForProject: vi.fn(async () => ({
        project: ultraProj,
        scannedBrowsers: 0,
        claimedCount: 0,
        inProgressCount: 0,
        ambiguousCount: 0,
        skippedErrorCount: 0,
      })),
      clearSegmentClipFingerprint,
      clearSegmentTransientState,
      launchSegmentTask,
      syncWorkerState: vi.fn(),
      syncAllWorkersAndBroadcast: vi.fn(),
      getBrowsers: () => [proWorker],
      getWorkersSnapshot: () => [proWorker],
      getFlowClusterPolicy: () => ({
        flowPrimaryModelId: 'omni_1_2_flash',
        flowFallbackModelId: 'veo_3_1_lite',
        ultraLockUnlimitedFlowModel: false,
        modelSpecs: DEFAULT_STUDIO_SETTINGS.modelSpecs,
      }),
      isClientProbing: () => false,
      getProbingCount: () => 0,
      probeWorkerAccount: vi.fn(async () => null),
    });

    // Drive ticks explicitly so a queued microtask cannot race a manual tick during async cleanup.
    const heldTick = vi.spyOn(scheduler, 'triggerScheduleTick').mockImplementation(() => {});
    // 1. Single-segment rerun precision: only seg-1 enters queuedSegmentIds, not sibling seg-2
    const rerunRes = await scheduler.rerunSegment('proj-ultra', 'seg-1', {
      startImmediately: true,
    });
    expect(rerunRes.pipeline.queuedSegmentIds).toEqual(['seg-1']);

    // 2. Run schedule tick: Pro browser MUST NOT claim veo_3_1_lite_low_priority -> auto-pauses cleanly
    await scheduler.runScheduleTick();
    expect(launchSegmentTask).not.toHaveBeenCalled();
    expect(scheduler.isRunning()).toBe(false);
    expect(projectService.getProject('proj-ultra')?.status).not.toBe('running');
    expect(notices.some((n) => n.level === 'warn')).toBe(true);

    // 3. retryFailedSegments delegates transient cleanup via callback
    await scheduler.retryFailedSegments('proj-ultra', { startImmediately: false });
    expect(clearSegmentTransientState).toHaveBeenCalledWith('seg-1');
    expect(clearSegmentClipFingerprint).toHaveBeenCalledWith('proj-ultra', 'seg-1');

    // 4. Drain work already in flight without reassigning a QA retry.
    const ctrl = new AbortController();
    scheduler.registerInFlightTask({
      projectId: ultraProj.id, segmentId: seg1.id, clientId: 'in-flight', email: 'ultra@example.com',
      promise: Promise.resolve(), abortController: ctrl,
    });
    await projectService.updateSegmentState(ultraProj.id, seg2.id, seg => ({ ...seg, speechQaStatus: 'retrying' }));
    await scheduler.start([ultraProj.id]);
    const vidsProject = makeProject({
      id: 'proj-vids', platform: 'vids', modelId: 'vids_default',
      segments: [makeSegment({ id: 'vids-1', status: 'pending' })],
    });
    await projectService.saveProject(vidsProject);
    const appended = await scheduler.start([vidsProject.id]);
    expect(appended.activeProjectIds).toEqual([ultraProj.id, vidsProject.id]);
    expect(appended.queuedSegmentIds).toEqual([seg2.id, 'vids-1']);
    scheduler.pauseForVerification();
    expect(scheduler.getPipelineStatus().queuedSegmentIds).toEqual([]);
    expect(ctrl.signal.aborted).toBe(false);
    await expect(scheduler.rerunSegment(ultraProj.id, seg2.id)).rejects.toThrow('安全验证');
    scheduler.unregisterInFlightTask(seg1.id, 'in-flight');
    await scheduler.runScheduleTick();
    const paused = projectService.getProject(ultraProj.id)!;
    expect(paused.status).not.toBe('running');
    expect(paused.segments[1]?.status).toBe('needs_check');
    expect(paused.segments[1]?.error).toContain('安全验证');
    expect(paused.segments[1]?.error).not.toContain('积分');
    expect(projectService.getProject(vidsProject.id)?.status).not.toBe('running');
    expect(launchSegmentTask).not.toHaveBeenCalled();

    // An appended project cannot implicitly expand a single-segment rerun.
    await projectService.updateSegmentState(ultraProj.id, seg2.id, seg => ({ ...seg, status: 'pending' }));
    await scheduler.rerunSegment(ultraProj.id, seg1.id);
    const mixed = await scheduler.start([vidsProject.id]);
    expect(mixed.queuedSegmentIds).toEqual([seg1.id, 'vids-1']);
    expect((await scheduler.start(['not-found'])).queuedSegmentIds).toEqual(mixed.queuedSegmentIds);
    await scheduler.stop();
    // A first render can finish before reporting submission or passing QA.
    // Release its gate on unregister so the next sibling can take over.
    const cleared = vi.spyOn(scheduler, 'clearCanaryForSegment');
    scheduler.registerActiveCanary(ultraProj.id, seg1.id, ['proj:' + ultraProj.id]);
    scheduler.registerInFlightTask({
      projectId: ultraProj.id, segmentId: seg1.id, clientId: 'c1', email: 'ultra@example.com',
      promise: Promise.resolve(), abortController: new AbortController(),
    });
    scheduler.unregisterInFlightTask(seg1.id, 'c1');
    expect(cleared).toHaveBeenCalledWith(seg1.id);
    cleared.mockRestore();
    // A service that never finishes starting cannot block the queue forever.
    proWorker.services.flow.status = 'starting';
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await scheduler.start([ultraProj.id]);
      await scheduler.runScheduleTick();
      expect(scheduler.isRunning()).toBe(true);
      clock.mockReturnValue(now + 76_000);
      proWorker.lastHeartbeatAt = now + 76_000;
      await scheduler.runScheduleTick();
      expect(scheduler.isRunning()).toBe(false);
      expect(scheduler.getPipelineStatus().queuedSegmentIds).toEqual([]);
      expect(projectService.getProject(ultraProj.id)?.status).not.toBe('running');
      expect(notices.at(-1)?.message).toContain('75 秒');
    } finally {
      clock.mockRestore();
    }
    heldTick.mockRestore();
    // Failures before watchdog startup and during a later scheduler tick both drain cleanly.
    vi.mocked(projectService.saveProject).mockRejectedValueOnce(new Error('test write blocked'));
    await expect(scheduler.start([ultraProj.id])).rejects.toThrow('test write blocked');
    expect(scheduler.isRunning()).toBe(false);
    expect(scheduler.getPipelineStatus().queuedSegmentIds).toEqual([]);
    vi.spyOn(scheduler, 'runScheduleTick').mockRejectedValueOnce(new Error('test scheduler failure'));
    await scheduler.start([ultraProj.id]);
    await vi.waitFor(() => expect(scheduler.isRunning()).toBe(false));
    expect(scheduler.getPipelineStatus().queuedSegmentIds).toEqual([]);
    expect(projectService.getProject(ultraProj.id)?.status).not.toBe('running');
    expect(notices.some(n => n.message.includes('test scheduler failure'))).toBe(true);


    // 5. Shutdown cleans up
    shutdownFlag = true;
    await scheduler.shutdown();
    expect(scheduler.isRunning()).toBe(false);
  });

  it('tests SegmentExecutionCoordinator in isolation (tabReloadSelfHealCounts ownership + failure modes)', async () => {
    const seg = makeSegment({ id: 'seg-heal', status: 'claimed', retryCount: 0 });
    const proj = makeProject({ id: 'proj-heal', segments: [seg] });
    const { projectService } = createStubProjectService([proj]);
    const { eventHub, notices } = createStubEventHub();
    const persistence = createStubPersistence();
    const ledger = new AccountCreditLedger();
    ledger.updateBalance('a@example.com', 20);
    const serviceRegistry = createStubServiceRegistry();
    const services = createDefaultBrowserServices();
    services.flow.enabled = true;
    services.flow.status = 'ready';
    services.flow.tabId = 77;
    const worker: BrowserWorkerState = {
      clientId: 'c1',
      displayName: 'B1',
      browserProfileName: '1',
      alias: '',
      email: 'a@example.com',
      pageMode: 'flow',
      pageUrl: 'https://labs.google/fx/tools/flow',
      tabId: 77,
      online: true,
      supportsTabWorkers: true,
      supportsAutoReload: true,
      extensionId: 'e',
      extensionVersion: '1.2.9',
      extensionBuildHash: 'h',
      extensionOutdated: false,
      connectedAt: 10,
      lastHeartbeatAt: Date.now(),
      visualState: 'idle',
      creditsBalance: 20,
      creditsReserved: 0,
      activeSegmentId: null,
      activeProjectName: null,
      activeSegmentLabel: null,
      activeStage: null,
      activeProgress: 0,
      cooldownUntil: null,
      cooldownReason: null,
      recentFailures: 0,
      uploadedAssetHashes: [],
      services,
    };

    const reloadTab = vi.fn(async () => ({ tabId: 77 }));
    const wsGateway = createStubWsGateway([
      { clientId: 'c1', email: 'a@example.com' } as ConnectedBridgeClient,
    ]);

    const stuckDriver = vi.fn(async (input: { onProgress?: (event: { stage: 'ready'; progress: number }) => void }) => {
      input.onProgress?.({ stage: 'ready', progress: 100 });
      return new Promise<never>(() => {});
    });
    const segExec = new SegmentExecutionCoordinator({
      pauseForVerification: () => undefined,
      projectService,
      subtitleStudioService: {} as SubtitleStudioService,
      wsGateway,
      tabWorkerCluster: {
        reloadTab,
        call: vi.fn(async () => ({ tiles: [] })),
      } as unknown as TabWorkerCluster,
      serviceRegistry,
      componentManager: { resolvePaths: vi.fn(async () => ({})) } as unknown as ComponentManager,
      persistence,
      eventHub,
      ledger,
      defaultOutputRootDir: tmpRoot,
      maxTransientRetries: 2,
      getDriver: platform => ({ platform, probeAccount: vi.fn(), generate: stuckDriver }),
      getWorker: () => worker,
      getAllWorkers: () => [worker],
      getBrowsers: () => [worker],
      syncWorkerState: vi.fn(),
      getPipelineStatus: () => ({
        running: true,
        stopping: false,
        activeProjectIds: ['proj-heal'],
        activeSegmentIds: [],
        queuedSegmentIds: [],
        totalPendingSegments: 0,
        totalActiveSegments: 1,
        totalReadySegments: 0,
        totalFailedSegments: 0,
        totalOnlineBrowsers: 1,
        totalAvailableCredits: 20,
        startedAt: 1,
      }),
      isPipelineRunning: () => true,
      isPipelineStopping: () => false,
      isShutdown: () => false,
      triggerScheduleTick: vi.fn(),
      registerInFlightTask: vi.fn(),
      unregisterInFlightTask: vi.fn(() => true),
      hasInFlightSegment: () => false,
      getInFlightClientCount: () => 0,
      hasConcurrentFlowActive: () => false,
      maybeAutoReloadExtension: vi.fn(async () => undefined),
      markCanarySegmentSubmitted: vi.fn(),
      promoteCanaryForSegment: vi.fn(),
      clearCanaryForSegment: vi.fn(),
      maybeFinalizeProject: vi.fn(async () => undefined),
      isBatchActive: () => false,
      refreshBatchOnQaReject: vi.fn(),
      notifyBatchWaiters: vi.fn(),
    });

    const transientFailure = () => segExec.handleSegmentFailure({
      projectId: 'proj-heal',
      segmentId: 'seg-heal',
      email: 'a@example.com',
      clientId: 'c1',
      result: {
        ok: false,
        email: 'a@example.com',
        creditsBefore: 20,
        creditsAfter: 20,
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: null,
        error: 'ECONNRESET transient socket failure',
      },
      abortedByStop: false,
      cooldownMs: 60_000,
    });
    await transientFailure();
    expect(reloadTab).toHaveBeenCalledWith('c1', 77);
    expect(segExec.getTabReloadSelfHealCount('seg-heal')).toBe(1);
    await transientFailure();
    await transientFailure();
    expect(reloadTab).toHaveBeenCalledTimes(2);
    expect(serviceRegistry.recheck).toHaveBeenLastCalledWith('c1', 'flow', { allowProbeReload: false });
    expect(projectService.getProject('proj-heal')?.segments[0]?.status).toBe('failed');

    // clearSegmentTransientState resets owned tabReloadSelfHealCounts
    segExec.clearSegmentTransientState('seg-heal');
    expect(segExec.getTabReloadSelfHealCount('seg-heal')).toBe(0);

    // Silent credit exhaustion emits zero notices
    await segExec.handleSegmentFailure({
      projectId: 'proj-heal',
      segmentId: 'seg-heal',
      email: 'a@example.com',
      clientId: 'c1',
      result: {
        ok: false,
        email: 'a@example.com',
        creditsBefore: 0,
        creditsAfter: 0,
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: null,
        failoverCode: 'credits_exhausted',
        error: 'Insufficient credits',
      },
      abortedByStop: false,
      cooldownMs: 60_000,
    });
    expect(notices).toHaveLength(0);
    expect(ledger.getBalance('a@example.com')).toBe(0);

    for (const alreadySubmitted of [false, true]) {
      await segExec.handleSegmentFailure({
        projectId: proj.id, segmentId: seg.id, email: worker.email!, clientId: worker.clientId,
        result: { ok: false, email: worker.email!, creditsBefore: null, creditsAfter: null,
          mediaId: alreadySubmitted ? 'existing-render' : null,
          downloadUrl: null, downloadedFilePath: null, alreadySubmitted },
        abortedByStop: true, cooldownMs: 60_000,
      });
      const stopped = projectService.getProject(proj.id)!.segments[0]!;
      expect(stopped.status).toBe(alreadySubmitted ? 'needs_check' : 'pending');
      expect(Boolean(stopped.awaitingClaim)).toBe(alreadySubmitted);
      if (alreadySubmitted) expect(stopped.mediaId).toBe('existing-render');
    }

    // A stuck download must release the worker, with no false ready state or resubmission.
    await projectService.saveProject({ ...proj, segments: [{ ...seg, status: 'pending' }] });
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const request = segExec.executeSegmentTask({
        projectId: proj.id, segmentId: seg.id, clientId: worker.clientId, workerEmail: worker.email!,
        tabId: 77, effectivePlatform: 'flow', effectiveModelId: 'omni_1_2_flash',
        effectiveFallbackModelId: null, lockedModel: false, requireZeroCredits: false,
        effectiveCost: 2, startAssetSha256: null, endAssetSha256: null, abortController: controller,
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(stuckDriver).toHaveBeenCalledTimes(1);
      expect(projectService.getProject(proj.id)?.segments[0]?.status).toBe('qc_checking');
      await vi.advanceTimersByTimeAsync(12 * 60_000 + 3000);
      await request;
      expect(controller.signal.reason).toBe('generation_timeout');
      expect(stuckDriver).toHaveBeenCalledTimes(1);
      expect(projectService.getProject(proj.id)?.segments[0]).toMatchObject({
        status: 'needs_check', awaitingClaim: true, videoPath: null,
      });
    } finally {
      vi.useRealTimers();
    }
    expect(segExec.resolveProjectOutputDir(proj)).toBe(path.join(tmpRoot, 'Test Project'));
    const other = makeProject({ id: 'proj-other', name: proj.name });
    await projectService.saveProject(other);
    expect(segExec.resolveProjectOutputDir(proj)).not.toEqual(segExec.resolveProjectOutputDir(other));
    expect(segExec.resolveProjectOutputDir({ ...proj, outputDir: tmpRoot })).toBe(tmpRoot);
  });

  it('tests MediaBatchCoordinator in isolation (batch validation, finalize, SRT export, shutdown)', async () => {
    const outDir = path.join(tmpRoot, 'media-batch');
    fs.mkdirSync(outDir, { recursive: true });
    const proj = makeProject({
      id: 'proj-batch',
      status: 'running',
      outputDir: outDir,
      segments: [makeSegment({ id: 's1', status: 'failed' })],
      subtitleCues: [
        { id: 'cue-1', index: 1, startMs: 0, endMs: 1200, text: 'hello' },
      ],
    });
    const { projectService } = createStubProjectService([proj]);
    const { eventHub } = createStubEventHub();
    const persistence = createStubPersistence();

    const mediaBatch = new MediaBatchCoordinator({
      projectService,
      subtitleStudioService: {
        listRows: vi.fn(async () => []),
      } as unknown as SubtitleStudioService,
      componentManager: {
        getStatus: vi.fn(async () => ({
          mmsFa: { ready: false },
          sileroVad: { ready: false },
        })),
        resolvePaths: vi.fn(async () => ({})),
      } as unknown as ComponentManager,
      persistence,
      eventHub,
      resolveProjectOutputDir: () => outDir,
      clearSegmentClipFingerprint: vi.fn(),
      isShutdown: () => false,
      isPipelineRunning: () => false,
      getInFlightCount: () => 0,
      startPipelineInternal: vi.fn(async () => {
        throw new Error('not expected');
      }),
      stopPipeline: vi.fn(async () => ({
        running: false,
        stopping: false,
        activeProjectIds: [],
        activeSegmentIds: [],
        queuedSegmentIds: [],
        totalPendingSegments: 0,
        totalActiveSegments: 0,
        totalReadySegments: 0,
        totalFailedSegments: 1,
        totalOnlineBrowsers: 0,
        totalAvailableCredits: 0,
        startedAt: null,
      })),
      getPipelineStatus: vi.fn(),
    });

    await mediaBatch.maybeFinalizeProject('proj-batch');
    expect(projectService.getProject('proj-batch')?.status).toBe('failed');

    const srtRes = await mediaBatch.exportProjectSrt('proj-batch');
    expect(fs.existsSync(srtRes.outputPath)).toBe(true);
    expect(mediaBatch.getBatchStatus().phase).toBe('idle');

    await expect(mediaBatch.startBatchRun({ projectIds: ['nonexistent'] })).rejects.toMatchObject({
      code: 'NO_RUNNABLE_PROJECTS',
    });

    // A persistence-visible processing stage must unwind for manual and batch callers too.
    const videoPath = path.join(outDir, 'fixture.mp4');
    fs.writeFileSync(videoPath, 'deliberately not an MP4');
    await projectService.saveProject({ ...proj, status: 'ready',
      segments: [makeSegment({ id: 's1', status: 'ready', videoPath })] });
    await expect(mediaBatch.concatProject(proj.id)).rejects.toThrow();
    expect(projectService.getProject(proj.id)?.status).toBe('failed');
    expect(mediaBatch.getPostProcessingCount()).toBe(0);
    const beforeFailure = projectService.getProject(proj.id)?.updatedAt;
    await mediaBatch.maybeFinalizeProject(proj.id);
    expect(projectService.getProject(proj.id)?.updatedAt).toBe(beforeFailure);

    await mediaBatch.shutdown();
    expect(mediaBatch.isBatchActive()).toBe(false);
  });

  it('preserves 100% of PipelineOrchestrator public API surface and clean shutdown', async () => {
    const { projectService } = createStubProjectService([]);
    const { eventHub } = createStubEventHub();
    const persistence = createStubPersistence();
    const wsGateway = createStubWsGateway([]);

    const orchestrator = new PipelineOrchestrator({
      projectService,
      subtitleStudioService: { listRows: vi.fn(async () => []) } as unknown as SubtitleStudioService,
      wsGateway,
      componentManager: { resolvePaths: vi.fn(async () => ({})) } as unknown as ComponentManager,
      persistence,
      eventHub,
      defaultOutputRootDir: tmpRoot,
    });

    expect(orchestrator.tabWorkerCluster).toBeDefined();
    expect(orchestrator.serviceRegistry).toBeDefined();
    expect(orchestrator.ledger).toBeInstanceOf(AccountCreditLedger);

    const expectedMethods: Array<keyof PipelineOrchestrator> = [
      'clearProjectClipFingerprints',
      'clearSegmentClipFingerprint',
      'refreshBrowserCredits',
      'getBrowserServicesSnapshot',
      'toggleBrowserService',
      'recheckBrowserService',
      'focusBrowserTab',
      'applyClusterFlowModel',
      'setBrowserModelLock',
      'setBrowserAlias',
      'reloadBrowserExtensions',
      'getExtensionTargetInfo',
      'getOutdatedClientIds',
      'notifyExtensionUpdated',
      'clearBrowserCooldown',
      'reloadBrowserTab',
      'cleanupBrowserTabs',
      'applyCalibration',
      'getCalibrationSuggestions',
      'getBrowsers',
      'getDebugState',
      'inspectBrowserTab',
      'getPipelineStatus',
      'start',
      'stop',
      'getBatchStatus',
      'startBatchRun',
      'stopBatchRun',
      'rerunSegment',
      'retryFailedSegments',
      'claimBrowserClipsForProject',
      'concatProject',
      'getSegmentAudioAnalysis',
      'autoTrimProjectSilence',
      'alignProjectSubtitles',
      'getProjectFinalWaveform',
      'updateProjectSubtitles',
      'exportProjectSrt',
      'shutdown',
    ];
    expect(expectedMethods).toHaveLength(39);
    for (const method of expectedMethods) {
      expect(typeof orchestrator[method]).toBe('function');
    }

    await orchestrator.shutdown();
    expect(wsGateway.off).toHaveBeenCalledTimes(5);
    expect(wsGateway.cleanupAllClients).toHaveBeenCalledWith(true);
    await expect(orchestrator.start()).rejects.toMatchObject({ code: 'ORCHESTRATOR_SHUTDOWN' });
  });

  it('schedules follow-up auto-claim polling when reconnected Flow clip is still in progress and cleans up timers', async () => {
    const segOrphan = makeSegment({
      id: 'seg-orphan-progress',
      segmentIndex: 0,
      status: 'needs_check',
      assignedEmail: 'a@example.com',
      assignedPlatform: 'flow',
    });
    const proj = makeProject({
      id: 'proj-orphan-progress',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      segments: [segOrphan],
    });
    const { projectService } = createStubProjectService([proj]);
    const { eventHub } = createStubEventHub();
    const persistence = createStubPersistence();
    const ledger = new AccountCreditLedger();
    const services = createDefaultBrowserServices();
    services.flow.enabled = true;
    services.flow.status = 'ready';
    services.flow.tabId = 77;
    services.flow.email = 'a@example.com';

    const serviceRegistry = {
      ...createStubServiceRegistry(),
      getServicesForClient: vi.fn(() => services),
    } as unknown as BrowserServiceRegistry;

    const worker: BrowserWorkerState = {
      clientId: 'c1',
      displayName: 'B1',
      browserProfileName: '1',
      alias: '',
      email: 'a@example.com',
      pageMode: 'flow',
      pageUrl: 'https://flow.google.com/project/77',
      tabId: 77,
      online: true,
      supportsTabWorkers: true,
      supportsAutoReload: true,
      extensionId: 'e',
      extensionVersion: '1.2.13',
      extensionBuildHash: 'h',
      extensionOutdated: false,
      connectedAt: 10,
      lastHeartbeatAt: Date.now(),
      visualState: 'idle',
      creditsBalance: 20,
      creditsReserved: 0,
      activeSegmentId: null,
      activeProjectName: null,
      activeSegmentLabel: null,
      activeStage: null,
      activeProgress: 0,
      cooldownUntil: null,
      cooldownReason: null,
      recentFailures: 0,
      uploadedAssetHashes: [],
      services,
    };

    const wsGateway = createStubWsGateway([
      { clientId: 'c1', email: 'a@example.com' } as ConnectedBridgeClient,
    ]);

    const segExec = new SegmentExecutionCoordinator({
      pauseForVerification: () => undefined,
      projectService,
      subtitleStudioService: {} as SubtitleStudioService,
      wsGateway,
      tabWorkerCluster: {} as TabWorkerCluster,
      serviceRegistry,
      componentManager: { resolvePaths: vi.fn(async () => ({})) } as unknown as ComponentManager,
      persistence,
      eventHub,
      ledger,
      defaultOutputRootDir: tmpRoot,
      getDriver: vi.fn(),
      getWorker: () => worker,
      getAllWorkers: () => [worker],
      getBrowsers: () => [worker],
      syncWorkerState: vi.fn(),
      getPipelineStatus: () => ({
        running: false,
        stopping: false,
        activeProjectIds: [],
        activeSegmentIds: [],
        queuedSegmentIds: [],
        totalPendingSegments: 0,
        totalActiveSegments: 0,
        totalReadySegments: 0,
        totalFailedSegments: 0,
        totalOnlineBrowsers: 1,
        totalAvailableCredits: 20,
        startedAt: null,
      }),
      isPipelineRunning: () => false,
      isPipelineStopping: () => false,
      isShutdown: () => false,
      triggerScheduleTick: vi.fn(),
      registerInFlightTask: vi.fn(),
      unregisterInFlightTask: vi.fn(() => true),
      hasInFlightSegment: () => false,
      getInFlightClientCount: () => 0,
      hasConcurrentFlowActive: () => false,
      maybeAutoReloadExtension: vi.fn(async () => undefined),
      markCanarySegmentSubmitted: vi.fn(),
      promoteCanaryForSegment: vi.fn(),
      clearCanaryForSegment: vi.fn(),
      maybeFinalizeProject: vi.fn(async () => undefined),
      isBatchActive: () => false,
      refreshBatchOnQaReject: vi.fn(),
      notifyBatchWaiters: vi.fn(),
    });

    const claimSpy = vi
      .spyOn(segExec, 'claimBrowserClipsForProject')
      .mockResolvedValueOnce({
        project: proj,
        scannedBrowsers: 1,
        claimedCount: 0,
        inProgressCount: 1,
        ambiguousCount: 0,
        skippedErrorCount: 0,
      })
      .mockResolvedValueOnce({
        project: proj,
        scannedBrowsers: 1,
        claimedCount: 1,
        inProgressCount: 0,
        ambiguousCount: 0,
        skippedErrorCount: 0,
      });

    await segExec.maybeAutoClaimForReconnectedClient('c1', 0, 30);
    expect(claimSpy).toHaveBeenCalledTimes(1);

    await new Promise((r) => setTimeout(r, 90));
    expect(claimSpy).toHaveBeenCalledTimes(2);
    segExec.clearAllAutoClaimTimers();
  });
});
