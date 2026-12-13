import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { StudioEventHub } from '../../src/application/event-hub.js';
import { SchedulerCoordinator } from '../../src/application/orchestrator/scheduler-coordinator.js';
import { SegmentExecutionCoordinator } from '../../src/application/orchestrator/segment-execution-coordinator.js';
import { WorkerPoolCoordinator } from '../../src/application/orchestrator/worker-pool-coordinator.js';
import { AccountCreditLedger } from '../../src/domain/credit-ledger.js';
import {
  canWorkerClaimTask,
  classifyAutomationFailure,
  computeWorkerVisualState,
  selectBestSegmentForWorker,
  type SchedulableTask,
} from '../../src/domain/scheduler-rules.js';
import { BrowserServiceRegistry } from '../../src/infrastructure/bridge/browser-service-registry.js';
import type { ExtensionUpdates } from '../../src/infrastructure/bridge/extension-updates.js';
import type { LocalBrowserLabels } from '../../src/infrastructure/bridge/local-browser-labels.js';
import { TAB_WORKER_CAP, TabWorkerCluster } from '../../src/infrastructure/bridge/tab-worker-cluster.js';
import type { ConnectedBridgeClient, ExtensionTabSummary, WsGateway } from '../../src/infrastructure/bridge/ws-gateway.js';
import type { ComponentManager } from '../../src/infrastructure/media/component-manager.js';
import type { PersistenceClient } from '../../src/infrastructure/persistence/persistence-client.js';
import { resolveFfmpegPath, resolveFfprobePath } from '../../src/infrastructure/subtitle/ffmpeg-audio.js';
import { SSE_EVENTS } from '../../src/shared/ipc-channels.js';
import { findModelSpec } from '../../src/shared/platform-models.js';
import {
  createDefaultBrowserServices,
  createIdleBatchWorkflowStatus,
  DEFAULT_STUDIO_SETTINGS,
  type BrowserWorkerState,
  type StudioSettings,
  type VideoProject,
  type VideoSegment,
} from '../../src/shared/types.js';
import { spawn } from 'node:child_process';
import type { ProjectService } from '../../src/application/project-service.js';
import type { SubtitleStudioService } from '../../src/application/subtitle-studio-service.js';

function makeSegment(overrides: Partial<VideoSegment> = {}): VideoSegment {
  return {
    id: 'seg-1',
    projectId: 'proj-1',
    segmentIndex: 0,
    segmentText: 'test narration segment',
    syllableCount: 6,
    targetDurationSec: 5,
    estimatedCredits: 0,
    actualCreditsDelta: null,
    renderedPrompt: 'say test narration segment',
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
    name: 'Vids Test Project',
    sourceType: 'manual',
    languageId: 'en',
    rawScript: 'test narration segment',
    maxSyllablesPerSegment: 18,
    syllablesPerSec: 2.6,
    templateId: 'tpl_general',
    platform: 'vids',
    modelId: 'vids_default',
    resolution: '720p',
    aspectRatio: '9:16',
    outputsPerPrompt: 1,
    useEndFrames: false,
    autoGenerateSubtitles: false,
    selected: true,
    status: 'ready',
    estimatedTotalDurationSec: 5,
    estimatedTotalCredits: 0,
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

function makeDualWorker(overrides: Partial<BrowserWorkerState> = {}): BrowserWorkerState {
  const services = createDefaultBrowserServices();
  services.flow.enabled = true;
  services.flow.status = 'ready';
  services.flow.tabId = 101;
  services.flow.url = 'https://flow.google.com/project/p1';
  services.flow.email = 'dual@example.com';
  services.flow.creditsBalance = 50;
  services.vids.enabled = true;
  services.vids.status = 'ready';
  services.vids.tabId = 202;
  services.vids.url = 'https://docs.google.com/videos/d/doc-1/edit';
  services.vids.email = 'dual@example.com';
  return {
    clientId: 'client-dual',
    displayName: 'Dual Browser',
    browserProfileName: '7',
    alias: '',
    email: 'dual@example.com',
    pageMode: 'flow',
    pageUrl: 'https://flow.google.com/project/p1',
    tabId: 101,
    online: true,
    supportsTabWorkers: true,
    supportsAutoReload: true,
    extensionId: '',
    extensionVersion: '1.2.10',
    extensionBuildHash: 'abc',
    extensionOutdated: false,
    connectedAt: 1_000,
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
    flowModelLock: null,
    services,
    ...overrides,
  };
}

function synthesizeMp4(outputPath: string, durationSec = 5): Promise<void> {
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
      `color=c=blue:s=320x240:r=24:d=${durationSec}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:sample_rate=44100:duration=${durationSec}`,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      outputPath,
    ];
    const child = spawn(ffmpegBin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (c: Buffer) => {
      err += c.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg failed (${code}): ${err}`));
    });
  });
}

function createInMemoryPersistence(
  tabsByServicePref = new Map<string, boolean>(),
): PersistenceClient {
  const mediaClaims: Array<{
    email: string;
    pageKey: string;
    mediaToken: string;
    segmentId: string | null;
    projectId: string | null;
    kind: 'baseline' | 'claimed' | 'rejected';
    createdAt: number;
  }> = [];

  return {
    appendLog: vi.fn(async () => undefined),
    listRecentLogs: vi.fn(async () => []),
    recordCreditObservation: vi.fn(async () => undefined),
    listUploadedAssets: vi.fn(async () => []),
    upsertUploadedAsset: vi.fn(async () => undefined),
    listMediaClaims: vi.fn(async (email: string, pageKey: string) =>
      mediaClaims.filter((r) => r.email === email && r.pageKey === pageKey),
    ),
    upsertMediaClaims: vi.fn(async (records: typeof mediaClaims) => {
      for (const r of records) {
        if (
          !mediaClaims.some(
            (e) => e.email === r.email && e.pageKey === r.pageKey && e.mediaToken === r.mediaToken,
          )
        ) {
          mediaClaims.push(r);
        }
      }
    }),
    listBrowserServicePrefs: vi.fn(async () =>
      Array.from(tabsByServicePref.entries()).map(([k, enabled]) => {
        const [clientId, serviceId] = k.split('::');
        return {
          clientId: clientId!,
          serviceId: serviceId as 'flow' | 'vids',
          enabled,
          updatedAt: Date.now(),
        };
      }),
    ),
    setBrowserServicePref: vi.fn(async (clientId: string, serviceId: string, enabled: boolean) => {
      tabsByServicePref.set(`${clientId}::${serviceId}`, enabled);
    }),
    listBrowserAliases: vi.fn(async () => []),
    setBrowserAlias: vi.fn(async () => undefined),
    listBrowserModelLocks: vi.fn(async () => []),
    setBrowserModelLock: vi.fn(async () => undefined),
  } as unknown as PersistenceClient;
}

describe('Vids S3-S6: Cooldown Grading, Platform Isolation, Registry Sync & Auto-Claim', () => {
  let tmpRoot = '';
  let sampleClip = '';

  beforeAll(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'fvs-vids-s3s6-'));
    sampleClip = path.join(tmpRoot, 'sample_5s.mp4');
    await synthesizeMp4(sampleClip, 5);
  });

  afterAll(async () => {
    if (tmpRoot) {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('S3: grades vids_daily_limit >= 4x (>=60m) while keeping transient rate_limit_429 at 1x', () => {
    const base15m = 15 * 60_000;
    const daily = classifyAutomationFailure('vids_daily_limit: Daily limit reached', undefined, base15m);
    expect(daily.category).toBe('account_cooldown');
    expect(daily.reasonCode).toBe('vids_daily_limit');
    expect(daily.recommendedCooldownMs).toBeGreaterThanOrEqual(60 * 60_000);

    const rate429 = classifyAutomationFailure('Too many requests', 429, base15m);
    expect(rate429.category).toBe('account_cooldown');
    expect(rate429.reasonCode).toBe('rate_limit_429');
    expect(rate429.recommendedCooldownMs).toBe(base15m);
  });

  it('S4: isolates Vids cooldown from Flow on the same account and supports same-account Flow overflow', () => {
    const now = 10_000;
    const ledger = new AccountCreditLedger();
    ledger.updateBalance('dual@example.com', 50, now);
    ledger.setCooldown('dual@example.com', 60 * 60_000, 'vids_quota_exceeded', now, 'vids');

    expect(ledger.isInCooldown('dual@example.com', now + 1000, 'vids')).toBe(true);
    expect(ledger.isInCooldown('dual@example.com', now + 1000, 'flow')).toBe(false);
    expect(ledger.getCooldownForPlatform('dual@example.com', 'flow', now + 1000)).toBeNull();
    expect(ledger.getCooldownForPlatform('dual@example.com', 'vids', now + 1000)?.reason).toBe(
      'vids_quota_exceeded',
    );

    const worker = makeDualWorker();
    worker.services.vids.status = 'error';
    worker.services.vids.errorCode = 'QUOTA_FULL';
    worker.services.vids.cooldownUntil = now + 60 * 60_000;
    worker.services.vids.cooldownReason = 'vids_quota_exceeded';

    // Dual browser still has healthy Flow -> visualState stays 'idle', NOT globally dead 'cooldown'
    expect(computeWorkerVisualState({ worker, ledger, minRequiredCredits: 2, now: now + 1000 })).toBe(
      'idle',
    );

    const flowTask: SchedulableTask = {
      segment: makeSegment({ id: 'seg-flow', targetDurationSec: 5, estimatedCredits: 2 }),
      projectId: 'proj-flow',
      platform: 'flow',
      modelSpec: findModelSpec('omni_1_2_flash'),
      estimatedCredits: 2,
      startAssetSha256: null,
      endAssetSha256: null,
    };
    const vidsTask: SchedulableTask = {
      segment: makeSegment({ id: 'seg-vids', targetDurationSec: 5, estimatedCredits: 0 }),
      projectId: 'proj-vids',
      platform: 'vids',
      modelSpec: findModelSpec('vids_default'),
      estimatedCredits: 0,
      startAssetSha256: null,
      endAssetSha256: null,
    };

    // Flow tasks run normally on the same account!
    expect(canWorkerClaimTask({ worker, task: flowTask, ledger, now: now + 1000 }).eligible).toBe(true);

    // Same-account Flow overflow works when enabled and no other Vids worker is idle
    const overflowRes = canWorkerClaimTask({
      worker,
      task: vidsTask,
      ledger,
      now: now + 1000,
      allowVidsOverflowToFlow: true,
      hasIdleEligibleVidsWorker: false,
    });
    expect(overflowRes.eligible).toBe(true);
    expect(overflowRes.isVidsOverflow).toBe(true);

    // When overflow is disabled, Vids is blocked by cooldown (and ignoreCooldown sees it as recoverable wait)
    const noOverflowRes = canWorkerClaimTask({
      worker,
      task: vidsTask,
      ledger,
      now: now + 1000,
      allowVidsOverflowToFlow: false,
    });
    expect(noOverflowRes.eligible).toBe(false);
    expect(noOverflowRes.reason).toBe('account_cooldown');

    const ignoreCdRes = canWorkerClaimTask({
      worker,
      task: vidsTask,
      ledger,
      now: now + 1000,
      allowVidsOverflowToFlow: false,
      ignoreCooldown: true,
    });
    expect(ignoreCdRes.eligible).toBe(true);

    // Vids-only browser in cooldown computes visualState = 'cooldown'
    const vidsOnlyWorker = makeDualWorker();
    vidsOnlyWorker.services.flow.enabled = false;
    vidsOnlyWorker.services.flow.status = 'idle';
    vidsOnlyWorker.services.flow.tabId = null;
    vidsOnlyWorker.services.vids.status = 'error';
    vidsOnlyWorker.services.vids.errorCode = 'QUOTA_FULL';
    vidsOnlyWorker.services.vids.cooldownUntil = now + 60 * 60_000;
    expect(computeWorkerVisualState({ worker: vidsOnlyWorker, ledger, now: now + 1000 })).toBe(
      'cooldown',
    );

    // Selecting across Flow + Vids tasks picks Flow cleanly
    const pick = selectBestSegmentForWorker({
      worker,
      candidates: [vidsTask, flowTask],
      ledger,
      allowVidsOverflowToFlow: false,
      now: now + 1000,
    });
    expect(pick.task?.segment.id).toBe('seg-flow');

    // Scope 'all' vs 'vids' clear
    ledger.setCooldown('dual@example.com', 60_000, 'auth_expired', now, 'all');
    expect(ledger.isInCooldown('dual@example.com', now + 1000, 'flow')).toBe(true);
    ledger.clearCooldown('dual@example.com', 'vids');
    expect(ledger.isInCooldown('dual@example.com', now + 1000, 'vids')).toBe(false);
    expect(ledger.isInCooldown('dual@example.com', now + 1000, 'flow')).toBe(true);
  });

  it('S5: BrowserServiceRegistry preserves runtime errors on reconcileAll until cooldown expires, and reloadBrowserTab targets degraded Vids tab', async () => {
    let quotaAtStartup = false;
    const tabs: ExtensionTabSummary[] = [
      {
        tabId: 101,
        windowId: 1,
        url: 'https://flow.google.com/project/p1',
        title: 'Flow',
        active: false,
        pageMode: 'flow',
      },
      {
        tabId: 202,
        windowId: 1,
        url: 'https://docs.google.com/videos/d/doc-1/edit',
        title: 'Google Vids',
        active: true,
        pageMode: 'vids',
      },
    ];
    const rpcs: Array<{ command: string; payload: Record<string, unknown> }> = [];
    const client: ConnectedBridgeClient = {
      clientId: 'ext-s5',
      extensionId: '',
      extensionVersion: '1.2.10',
      buildHash: '',
      capabilities: [TAB_WORKER_CAP, 'cdp-relay-v1'],
      pageMode: 'flow',
      pageUrl: 'https://flow.google.com/project/p1',
      tabId: 101,
      email: 's5@example.com',
      connectedAt: 1_000,
      lastHeartbeatAt: Date.now(),
      attachedTabIds: [],
      tempTabIds: [],
      tabs,
    };

    const wsGateway = {
      listClients: () => [client],
      getClient: (id: string) => (id === 'ext-s5' ? client : undefined),
      isClientConnected: (id: string) => id === 'ext-s5',
      sendCommand: vi.fn(async (_cid: string, command: string, payload: Record<string, unknown>) => {
        rpcs.push({ command, payload });
        if (command === 'tabs.listAll') return { tabs };
        if (command === 'tab.reload') return { tabId: payload['tabId'], reloaded: true };
        if (command === 'tabWorker.ensure') {
          const wk = String(payload['workerKey'] ?? '');
          const t = wk === 'studio--vids' ? tabs[1]! : tabs[0]!;
          return {
            tabId: t.tabId,
            url: t.url,
            title: t.title,
            workerKey: wk,
            workerVersion: '1.2.10',
            reused: true,
            created: false,
            loginRequired: false,
          };
        }
        if (command === 'tabWorker.call') {
          const wk = String(payload['workerKey'] ?? '');
          if (quotaAtStartup && wk === 'studio--vids') {
            return { ok: false, code: 'QUOTA_FULL', error: "You've reached your monthly limit. Wait until Jan 1 at 9 PM for limits to reset" };
          }
          return {
            ok: true,
            result:
              wk === 'studio--vids'
                ? { email: 's5@example.com', url: tabs[1]!.url }
                : { email: 's5@example.com', creditsBalance: 20, url: tabs[0]!.url },
          };
        }
        return {};
      }),
    } as unknown as WsGateway;

    const cluster = new TabWorkerCluster(wsGateway);
    const persistence = createInMemoryPersistence();
    const registry = new BrowserServiceRegistry({
      persistence,
      tabWorkerCluster: cluster,
      reconnectGraceMs: 0,
    });

    await registry.toggle('ext-s5', 'flow', true);
    await registry.toggle('ext-s5', 'vids', true);

    quotaAtStartup = true;
    const limited = await registry.recheck('ext-s5', 'vids');
    expect(limited.errorCode).toBe('QUOTA_FULL');
    expect(limited.message).toContain('本月配额已满');
    expect(limited.message).toContain('Jan 1 at 9 PM');
    expect(limited.cooldownUntil).toBeGreaterThan(Date.now() + 55 * 60_000);
    expect(registry.getServicesForClient('ext-s5').flow.status).toBe('ready');
    quotaAtStartup = false;
    await registry.recheck('ext-s5', 'vids');

    // Report runtime QUOTA_FULL on Vids with future cooldownUntil
    const futureCooldown = Date.now() + 60 * 60_000;
    registry.reportRuntimeServiceError({
      clientId: 'ext-s5',
      serviceId: 'vids',
      errorCode: 'QUOTA_FULL',
      message: 'Vids 今日配额已满，已进入 60 分钟冷却',
      cooldownUntil: futureCooldown,
      cooldownReason: 'vids_quota_exceeded',
    });

    // Passive reconcileAll MUST NOT whitewash unexpired QUOTA_FULL back to ready
    await registry.reconcileAll(['ext-s5']);
    const afterPassive = registry.getServicesForClient('ext-s5');
    expect(afterPassive.flow.status).toBe('ready');
    expect(afterPassive.vids.status).toBe('error');
    expect(afterPassive.vids.errorCode).toBe('QUOTA_FULL');
    expect(afterPassive.vids.cooldownUntil).toBe(futureCooldown);

    // Also test LOGIN_REQUIRED persistence on reconcileAll
    registry.reportRuntimeServiceError({
      clientId: 'ext-s5',
      serviceId: 'vids',
      errorCode: 'LOGIN_REQUIRED',
      message: 'Vids 登录已失效',
    });
    await registry.reconcileAll(['ext-s5']);
    expect(registry.getServicesForClient('ext-s5').vids.status).toBe('error');
    expect(registry.getServicesForClient('ext-s5').vids.errorCode).toBe('LOGIN_REQUIRED');

    // Now test WorkerPoolCoordinator.reloadBrowserTab targeting degraded Vids tab without explicit serviceId
    const proj = makeProject();
    const projectService = {
      assetCacheRootDir: tmpRoot,
      getSettings: () => structuredClone(DEFAULT_STUDIO_SETTINGS),
      listProjects: () => [proj],
      getProject: () => proj,
      syncProbedFlowModelSpecs: vi.fn(async () => false),
    } as unknown as ProjectService;
    const eventHub = new StudioEventHub();
    const pool = new WorkerPoolCoordinator({
      projectService,
      wsGateway,
      tabWorkerCluster: cluster,
      serviceRegistry: registry,
      localBrowserLabels: {
        registerExtensionId: () => undefined,
        refresh: async () => false,
        getLabel: () => '7',
      } as unknown as LocalBrowserLabels,
      extensionUpdates: {
        supportsAutoReload: () => true,
        isClientOutdated: () => false,
        maybeAutoReload: async () => undefined,
        setTarget: () => undefined,
        getTargetInfo: () => ({ expectedVersion: '1.2.10', expectedBuildHash: '', extensionDir: '' }),
        reloadAll: async () => ({ requested: 0, results: [] }),
      } as unknown as ExtensionUpdates,
      persistence,
      eventHub,
      getInFlightCount: () => 0,
      abortInFlightForClient: () => undefined,
      isPipelineRunning: () => false,
      isPipelineStopping: () => false,
      getActiveProjectIds: () => [],
      getPipelineStatus: () => ({
        running: false,
        stopping: false,
        activeProjectIds: [],
        activeSegmentIds: [],
        queuedSegmentIds: [],
        totalPendingSegments: 1,
        totalActiveSegments: 0,
        totalReadySegments: 0,
        totalFailedSegments: 0,
        totalOnlineBrowsers: 1,
        totalAvailableCredits: 20,
        startedAt: null,
      }),
      getBatchStatus: () => createIdleBatchWorkflowStatus(),
      isShutdown: () => false,
      triggerScheduleTick: () => undefined,
      maybeAutoClaimForReconnectedClient: async () => undefined,
      claimBrowserClipsForProject: async () => ({
        project: proj,
        scannedBrowsers: 0,
        claimedCount: 0,
        inProgressCount: 0,
        ambiguousCount: 0,
        skippedErrorCount: 0,
      }),
      getPostProcessingCount: () => 0,
      getDriver: vi.fn(),
    });
    pool.handleClientConnected(client);

    // Put Vids into QUOTA_FULL again (with ledger cooldown too)
    registry.reportRuntimeServiceError({
      clientId: 'ext-s5',
      serviceId: 'vids',
      errorCode: 'QUOTA_FULL',
      message: 'Vids 今日配额已满',
      cooldownUntil: Date.now() + 60 * 60_000,
      cooldownReason: 'vids_quota_exceeded',
    });
    pool.ledger.setCooldown('s5@example.com', 60 * 60_000, 'vids_quota_exceeded', Date.now(), 'vids');

    rpcs.length = 0;
    const reloadRes = await pool.reloadBrowserTab('ext-s5', {
      clearCooldown: true,
      claimProjects: false,
    });
    expect(reloadRes.reloadedTabId).toBe(202);
    expect(reloadRes.browser.services.vids.status).toBe('ready');
    expect(reloadRes.browser.services.vids.errorCode).toBeNull();
    expect(reloadRes.browser.services.vids.cooldownUntil).toBeNull();
    expect(pool.ledger.isInCooldown('s5@example.com', Date.now(), 'vids')).toBe(false);

    // Expired QUOTA_FULL recovers automatically during reconcileAll
    registry.reportRuntimeServiceError({
      clientId: 'ext-s5',
      serviceId: 'vids',
      errorCode: 'QUOTA_FULL',
      message: 'expired',
      cooldownUntil: Date.now() - 1000,
      cooldownReason: 'vids_quota_exceeded',
    });
    await registry.reconcileAll(['ext-s5']);
    await new Promise((r) => setTimeout(r, 30));
    expect(registry.getServicesForClient('ext-s5').vids.status).toBe('ready');
    expect(registry.getServicesForClient('ext-s5').vids.cooldownUntil).toBeNull();

    registry.reportRuntimeServiceError({
      clientId: 'ext-s5', serviceId: 'flow', errorCode: 'VERIFICATION_REQUIRED', message: '安全验证',
    });
    pool.ledger.setCooldown('s5@example.com', 60_000, 'unusual_activity', Date.now(), 'all');
    rpcs.length = 0;
    await pool.recheckBrowserService('ext-s5', 'flow');
    const refreshes = rpcs.filter(x => x.command === 'tab.reload');
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]?.payload.tabId).toBe(101);
    expect(pool.ledger.isInCooldown('s5@example.com', Date.now(), 'flow')).toBe(true);
    expect(rpcs.some(x => x.payload.method === 'fillPromptAndSubmit')).toBe(false);
  });

  it('S5+S6: SegmentExecutionCoordinator syncs Vids daily limit to registry (>=60m, keeps Flow ready), handles Vids-cooldown wait analysis, and auto-claims Vids alreadySubmitted timeout', async () => {
    const project = makeProject({
      id: 'proj-s6',
      segments: [makeSegment({ id: 'seg-s6-1', projectId: 'proj-s6', status: 'submitting' })],
    });
    const projects = new Map([[project.id, structuredClone(project)]]);
    let settings: StudioSettings = structuredClone(DEFAULT_STUDIO_SETTINGS);
    settings.allowVidsOverflowToFlow = false;

    const projectService = {
      assetCacheRootDir: tmpRoot,
      getSettings: () => structuredClone(settings),
      listProjects: () => Array.from(projects.values()).map((p) => structuredClone(p)),
      getProject: (id: string) => {
        const p = projects.get(id);
        return p ? structuredClone(p) : null;
      },
      saveProject: vi.fn(async (p: VideoProject) => {
        projects.set(p.id, structuredClone(p));
        return structuredClone(p);
      }),
      updateSegmentState: vi.fn(
        async (pid: string, sid: string, updater: (s: VideoSegment) => VideoSegment) => {
          const p = projects.get(pid);
          if (!p) return null;
          const idx = p.segments.findIndex((s) => s.id === sid);
          if (idx < 0) return null;
          p.segments[idx] = updater(structuredClone(p.segments[idx]!));
          return { project: structuredClone(p), segment: structuredClone(p.segments[idx]!) };
        },
      ),
    } as unknown as ProjectService;

    const persistence = createInMemoryPersistence();
    const notices: Array<{ level: string; message: string }> = [];
    const broadcasts: Array<{ event: string; data: unknown }> = [];
    const eventHub = {
      broadcast: vi.fn((event: string, data: unknown) => {
        broadcasts.push({ event, data });
      }),
      emitNotice: vi.fn((level: string, message: string) => {
        notices.push({ level, message });
      }),
    } as unknown as StudioEventHub;

    const tabs: ExtensionTabSummary[] = [
      {
        tabId: 101,
        windowId: 1,
        url: 'https://flow.google.com/project/p1',
        title: 'Flow',
        active: false,
        pageMode: 'flow',
      },
      {
        tabId: 202,
        windowId: 1,
        url: 'https://docs.google.com/videos/d/doc-s6/edit',
        title: 'Google Vids',
        active: true,
        pageMode: 'vids',
      },
    ];
    const client: ConnectedBridgeClient = {
      clientId: 'client-dual',
      extensionId: '',
      extensionVersion: '1.2.10',
      buildHash: '',
      capabilities: [TAB_WORKER_CAP, 'cdp-relay-v1'],
      pageMode: 'flow',
      pageUrl: 'https://flow.google.com/project/p1',
      tabId: 101,
      email: 'dual@example.com',
      connectedAt: 1_000,
      lastHeartbeatAt: Date.now(),
      attachedTabIds: [],
      tempTabIds: [],
      tabs,
    };

    const dlTarget = path.join(tmpRoot, 'vids_claimed_timeout.mp4');
    await copyFile(sampleClip, dlTarget);

    let scanCallCount = 0;
    const downloadListeners = new Set<(ev: unknown) => void>();
    const wsGateway = {
      listClients: () => [client],
      getClient: (id: string) => (id === 'client-dual' ? client : undefined),
      isClientConnected: (id: string) => id === 'client-dual',
      on: vi.fn((event: string, cb: (ev: unknown) => void) => {
        if (event === 'downloadEvent') downloadListeners.add(cb);
      }),
      off: vi.fn((event: string, cb: (ev: unknown) => void) => {
        if (event === 'downloadEvent') downloadListeners.delete(cb);
      }),
      sendCommand: vi.fn(async (_cid: string, command: string, payload: Record<string, unknown>) => {
        if (command === 'tabs.listAll') return { tabs };
        if (command === 'tabWorker.ensure') {
          const wk = String(payload['workerKey'] ?? '');
          const t = wk === 'studio--vids' ? tabs[1]! : tabs[0]!;
          return {
            tabId: t.tabId,
            url: t.url,
            title: t.title,
            workerKey: wk,
            workerVersion: '1.2.10',
            reused: true,
            created: false,
            loginRequired: false,
          };
        }
        if (command === 'tabWorker.call') {
          const method = String(payload['method'] ?? '');
          if (method === 'checkGateAndCredits') {
            return { ok: true, result: { email: 'dual@example.com', creditsBalance: 50, url: tabs[0]!.url } };
          }
          if (method === 'checkGateAndAccount') {
            return { ok: true, result: { email: 'dual@example.com', url: tabs[1]!.url } };
          }
          if (method === 'scanVidsVideoCards') {
            scanCallCount += 1;
            return {
              ok: true,
              result: {
                url: tabs[1]!.url,
                cards: [
                  {
                    generationId: 'vids-gen-timeout-99',
                    videoSrc: 'https://docs.google.com/videos/generated/vids-gen-timeout-99.mp4',
                    prompt: 'test narration segment',
                    inProgress: false,
                  },
                ],
              },
            };
          }
        }
        if (command === 'download.start') {
          const correlationId = String(payload['correlationId'] ?? '');
          setTimeout(() => {
            for (const cb of downloadListeners) {
              cb({
                clientId: 'client-dual',
                downloadId: 777,
                correlationId,
                state: 'complete',
                filename: dlTarget,
              });
            }
          }, 5);
          return { downloadId: 777, filename: dlTarget };
        }
        if (command === 'download.status') {
          return { state: 'complete', filename: dlTarget };
        }
        return {};
      }),
    } as unknown as WsGateway;

    const cluster = new TabWorkerCluster(wsGateway);
    const registry = new BrowserServiceRegistry({
      persistence,
      tabWorkerCluster: cluster,
      reconnectGraceMs: 0,
    });
    await registry.toggle('client-dual', 'flow', true);
    await registry.toggle('client-dual', 'vids', true);

    const ledger = new AccountCreditLedger();
    ledger.updateBalance('dual@example.com', 50);

    const worker = makeDualWorker();
    const workers = new Map<string, BrowserWorkerState>([['client-dual', worker]]);

    const syncWorker = (w: BrowserWorkerState, now = Date.now()) => {
      w.services = registry.getServicesForClient(w.clientId);
      const vidsCd = ledger.getCooldownForPlatform(w.email, 'vids', now);
      if (vidsCd) {
        w.services.vids.cooldownUntil = vidsCd.until;
        w.services.vids.cooldownReason = vidsCd.reason;
      }
      w.visualState = computeWorkerVisualState({ worker: w, ledger, now });
    };

    const segmentExec = new SegmentExecutionCoordinator({
      pauseForVerification: () => undefined,
      projectService,
      subtitleStudioService: {
        inspectSpeechSignals: vi.fn(async () => ({
          hasVad: false,
          vadSpeechMs: null,
          lastVadSpeechEndMs: null,
          alignmentConfidence: null,
          unalignedTrailingRatio: null,
        })),
      } as unknown as SubtitleStudioService,
      wsGateway,
      tabWorkerCluster: cluster,
      serviceRegistry: registry,
      componentManager: {
        resolvePaths: async () => ({
          ffmpegPath: resolveFfmpegPath(),
          ffprobePath: resolveFfprobePath(),
        }),
      } as unknown as ComponentManager,
      persistence,
      eventHub,
      ledger,
      defaultOutputRootDir: tmpRoot,
      getDriver: vi.fn(),
      getWorker: (id) => workers.get(id),
      getAllWorkers: () => Array.from(workers.values()),
      getBrowsers: () => Array.from(workers.values()),
      syncWorkerState: syncWorker,
      getPipelineStatus: () => ({
        running: true,
        stopping: false,
        activeProjectIds: ['proj-s6'],
        activeSegmentIds: [],
        queuedSegmentIds: [],
        totalPendingSegments: 0,
        totalActiveSegments: 0,
        totalReadySegments: 0,
        totalFailedSegments: 0,
        totalOnlineBrowsers: 1,
        totalAvailableCredits: 50,
        startedAt: 1000,
      }),
      isPipelineRunning: () => true,
      isPipelineStopping: () => false,
      isShutdown: () => false,
      triggerScheduleTick: vi.fn(),
      registerInFlightTask: vi.fn(),
      unregisterInFlightTask: vi.fn(() => true),
      hasInFlightSegment: (sid) => sid === 'seg-s6-1',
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

    // 1. Vids alreadySubmitted timeout -> auto-claims via scanVidsVideoCards and finalizes as ready!
    await segmentExec.handleSegmentFailure({
      projectId: 'proj-s6',
      segmentId: 'seg-s6-1',
      email: 'dual@example.com',
      clientId: 'client-dual',
      result: {
        ok: false,
        email: 'dual@example.com',
        creditsBefore: null,
        creditsAfter: null,
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: null,
        alreadySubmitted: true,
        errorCode: 'WORKER_TIMEOUT',
        error: 'Google Vids generation timed out after 360000ms',
      },
      abortedByStop: false,
      cooldownMs: 15 * 60_000,
    });
    expect(scanCallCount).toBe(1);
    expect(projects.get('proj-s6')!.segments[0]!.status).toBe('ready');
    expect(projects.get('proj-s6')!.segments[0]!.mediaId).toBe('vids-gen-timeout-99');

    // 2. Vids daily limit -> >=60m Vids-only cooldown + serviceRegistry QUOTA_FULL + warn notice + Flow stays ready!
    await segmentExec.handleSegmentFailure({
      projectId: 'proj-s6',
      segmentId: 'seg-s6-1',
      email: 'dual@example.com',
      clientId: 'client-dual',
      result: {
        ok: false,
        email: 'dual@example.com',
        creditsBefore: null,
        creditsAfter: null,
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: null,
        failoverCode: 'vids_quota_exceeded',
        errorCode: 'DAILY_LIMIT',
        error: 'Daily limit reached on Google Vids',
      },
      abortedByStop: false,
      cooldownMs: 15 * 60_000,
    });

    const nowAfter = Date.now();
    const vidsCd = ledger.getCooldownForPlatform('dual@example.com', 'vids', nowAfter);
    expect(vidsCd).not.toBeNull();
    expect(vidsCd!.until - nowAfter).toBeGreaterThanOrEqual(59 * 60_000);
    expect(ledger.isInCooldown('dual@example.com', nowAfter, 'flow')).toBe(false);

    const svcAfter = registry.getServicesForClient('client-dual');
    expect(svcAfter.vids.status).toBe('error');
    expect(svcAfter.vids.errorCode).toBe('QUOTA_FULL');
    expect(svcAfter.vids.cooldownUntil).toBeGreaterThan(nowAfter);
    expect(svcAfter.flow.status).toBe('ready');

    expect(notices.some((n) => n.level === 'warn' && n.message.includes('触发日配额上限'))).toBe(true);
    expect(broadcasts.some((b) => b.event === SSE_EVENTS.browserPoolUpdated)).toBe(true);

    // 3. SchedulerCoordinator analyzeUnschedulableCandidates treats QUOTA_FULL with allowVidsOverflowToFlow=false as cooldown wait (NOT false unschedulable pause!)
    const scheduler = new SchedulerCoordinator({
      projectService,
      wsGateway,
      eventHub,
      ledger,
      isShutdown: () => false,
      isBatchActive: () => false,
      notifyBatchWaiters: vi.fn(),
      maybeFinalizeProject: vi.fn(async () => undefined),
      getPostProcessingCount: () => 0,
      isProjectPostProcessing: () => false,
      claimBrowserClipsForProject: vi.fn(),
      clearSegmentClipFingerprint: vi.fn(),
      clearSegmentTransientState: vi.fn(),
      launchSegmentTask: vi.fn(),
      syncWorkerState: syncWorker,
      syncAllWorkersAndBroadcast: vi.fn(),
      getBrowsers: () => Array.from(workers.values()),
      getWorkersSnapshot: () => Array.from(workers.values()),
      getFlowClusterPolicy: () => ({
        flowPrimaryModelId: 'omni_1_2_flash',
        flowFallbackModelId: 'veo_3_1_lite',
        ultraLockUnlimitedFlowModel: false,
      }),
      isClientProbing: () => false,
      getProbingCount: () => 0,
      probeWorkerAccount: vi.fn(async () => null),
    });

    syncWorker(worker, nowAfter);
    const unblock = scheduler.analyzeUnschedulableCandidates({
      candidates: [
        {
          segment: projects.get('proj-s6')!.segments[0]!,
          projectId: 'proj-s6',
          platform: 'vids',
          modelSpec: findModelSpec('vids_default'),
          estimatedCredits: 0,
          startAssetSha256: null,
          endAssetSha256: null,
        },
      ],
      workers: [worker],
      allowVidsOverflowToFlow: false,
      overflowModelId: 'omni_1_2_flash',
      overflowCost: 2,
      flowPolicy: {
        flowPrimaryModelId: 'omni_1_2_flash',
        flowFallbackModelId: 'veo_3_1_lite',
        ultraLockUnlimitedFlowModel: false,
      },
      now: nowAfter,
    });
    expect(unblock.anyRunnableIgnoringCooldown).toBe(true);
    expect(unblock.shortestCooldownMs).not.toBeNull();
    expect(unblock.shortestCooldownMs!).toBeGreaterThan(50 * 60_000);

    // Missing Vids permission is scoped to this service. A valid Flow session must stay usable.
    ledger.clearCooldown('dual@example.com', 'vids');
    await segmentExec.handleSegmentFailure({
      projectId: 'proj-s6', segmentId: 'seg-s6-1', email: 'dual@example.com', clientId: 'client-dual',
      result: {
        ok: false, email: 'dual@example.com', creditsBefore: null, creditsAfter: null, mediaId: null,
        downloadUrl: null, downloadedFilePath: null, failoverCode: 'access_denied',
        errorCode: 'ACCESS_DENIED', error: 'You do not have permission to use this feature',
      },
      abortedByStop: false, cooldownMs: 15 * 60_000,
    });
    const denied = registry.getServicesForClient('client-dual');
    expect(denied.vids.errorCode).toBe('ACCESS_DENIED');
    expect(denied.vids.message).toContain('使用权限');
    expect(ledger.isInCooldown('dual@example.com', Date.now(), 'vids')).toBe(true);
    expect(ledger.isInCooldown('dual@example.com', Date.now(), 'flow')).toBe(false);
    expect(denied.flow.status).toBe('ready');

    // Even a new account error cannot authorize a second click after a receipt.
    await segmentExec.handleSegmentFailure({
      projectId: 'proj-s6', segmentId: 'seg-s6-1', email: 'dual@example.com', clientId: 'client-dual',
      result: {
        ok: false, email: 'dual@example.com', creditsBefore: null, creditsAfter: null, mediaId: 'job-123',
        downloadUrl: null, downloadedFilePath: null, failoverCode: 'rate_limited',
        errorCode: 'RATE_LIMITED', error: 'Too many requests', alreadySubmitted: true,
      },
      abortedByStop: false, cooldownMs: 15 * 60_000,
    });
    expect(projects.get('proj-s6')!.segments[0]).toMatchObject({
      status: 'needs_check', awaitingClaim: true, assignedClientId: 'client-dual', mediaId: 'job-123',
    });
  });
});
