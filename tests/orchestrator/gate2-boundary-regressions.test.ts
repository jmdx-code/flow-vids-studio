import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { AccountCreditLedger } from '../../src/domain/credit-ledger.js';
import { SchedulerCoordinator } from '../../src/application/orchestrator/scheduler-coordinator.js';
import { SegmentExecutionCoordinator } from '../../src/application/orchestrator/segment-execution-coordinator.js';
import { WorkerPoolCoordinator } from '../../src/application/orchestrator/worker-pool-coordinator.js';
import type { StudioEventHub } from '../../src/application/event-hub.js';
import type { ProjectService } from '../../src/application/project-service.js';
import type { SubtitleStudioService } from '../../src/application/subtitle-studio-service.js';
import { FlowClaimScopeTracker, pollAndRecoverFlowTile } from '../../src/infrastructure/automation/flow/flow-poller.js';
import { FlowTabSessionManager } from '../../src/infrastructure/automation/flow/flow-session.js';
import type { CdpBridgeTransport } from '../../src/infrastructure/bridge/cdp-session-relay.js';
import type { BrowserServiceRegistry } from '../../src/infrastructure/bridge/browser-service-registry.js';
import type { ExtensionUpdates } from '../../src/infrastructure/bridge/extension-updates.js';
import type { LocalBrowserLabels } from '../../src/infrastructure/bridge/local-browser-labels.js';
import {
  TabWorkerError,
  type TabWorkerCluster,
  type TabWorkerHandle,
} from '../../src/infrastructure/bridge/tab-worker-cluster.js';
import type { ConnectedBridgeClient, WsGateway } from '../../src/infrastructure/bridge/ws-gateway.js';
import type { ComponentManager } from '../../src/infrastructure/media/component-manager.js';
import type { PersistenceClient } from '../../src/infrastructure/persistence/persistence-client.js';
import {
  createDefaultBrowserServices,
  createIdleBatchWorkflowStatus,
  DEFAULT_STUDIO_SETTINGS,
  type VideoProject,
  type VideoSegment,
} from '../../src/shared/types.js';

function makeSeg(id: string, status: VideoSegment['status'], idx = 0, projectId = 'p'): VideoSegment {
  return {
    id,
    projectId,
    segmentIndex: idx,
    segmentText: 'hello world',
    syllableCount: 2,
    targetDurationSec: 8,
    estimatedCredits: 2,
    actualCreditsDelta: null,
    renderedPrompt: 'hello world',
    customPromptOverride: null,
    startAssetId: null,
    endAssetId: null,
    status,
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
    updatedAt: 1,
  };
}

function makeProj(
  id: string,
  segments: VideoSegment[],
  status: VideoProject['status'] = 'ready',
): VideoProject {
  return {
    id,
    orderIndex: 0,
    name: id,
    sourceType: 'manual',
    languageId: 'en',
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
    status,
    estimatedTotalDurationSec: 8,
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
    segments,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('Gate 2 empirical boundary regression probes', () => {
  it('FlowClaimScopeTracker records TAB_CLOSED-recovered tile claims under the newly acquired tabId', async () => {
    const tracker = new FlowClaimScopeTracker();
    let currentTabId = 101;
    const scope = tracker.createRunScope(
      'c1',
      () => currentTabId,
      () => 'u@gmail.com',
    );

    const oldHandle: TabWorkerHandle = {
      clientId: 'c1',
      tabId: 101,
      url: 'https://flow.google.com/project/p1',
      title: 'Flow',
      workerKey: 'studio--flow',
      workerVersion: '1.3.8',
      reused: true,
      created: false,
      loginRequired: false,
      call: async <T>(method: string): Promise<T> => {
        if (method === 'pollGenerationStatus') {
          throw new TabWorkerError('TAB_CLOSED', 'tab closed', { clientId: 'c1', tabId: 101 });
        }
        if (method === 'checkGateAndCredits') return { creditsBalance: 10 } as T;
        throw new Error(`Unexpected method: ${method}`);
      },
      close: async () => true,
    };

    const newHandle: TabWorkerHandle = {
      clientId: 'c1',
      tabId: 999,
      url: 'https://flow.google.com/project/p1',
      title: 'Flow',
      workerKey: 'studio--flow',
      workerVersion: '1.3.8',
      reused: true,
      created: false,
      loginRequired: false,
      call: async <T>(method: string): Promise<T> => {
        if (method === 'scanVideoTiles') {
          return {
            tiles: [
              {
                index: 0,
                tileId: 'tile-new',
                asbToken: 'asb:RECOVERED_999',
                mediaId: 'mid-999',
                imgSrc: 'https://flow.google.com/asb/RECOVERED_999=s512',
                videoSrc: 'https://flow.google.com/asb/RECOVERED_999=mm,22,15',
                durationSec: 8,
                promptAria: 'hello world',
                hasProgress: false,
                hasError: false,
              },
            ],
          } as T;
        }
        if (method === 'checkGateAndCredits') return { creditsBalance: 10 } as T;
        throw new Error(`Unexpected method: ${method}`);
      },
      close: async () => true,
    };

    const cluster = {
      isSupported: () => true,
      invalidateTabsCache: () => undefined,
      ensure: async () => newHandle,
    } as unknown as TabWorkerCluster;

    class DLTransport extends EventEmitter {
      public async sendCommand(_cid: string, cmd: string) {
        if (cmd === 'download.start') {
          setTimeout(() => {
            this.emit('downloadEvent', {
              clientId: 'c1',
              downloadId: 1,
              state: 'complete',
              filename: '/tmp/a.mp4',
            });
          }, 10);
          return { downloadId: 1, filename: '/tmp/a.mp4' };
        }
        return {};
      }
    }

    await pollAndRecoverFlowTile({
      cluster,
      transport: new DLTransport() as unknown as CdpBridgeTransport,
      handle: oldHandle,
      input: {
        clientId: 'c1',
        tabId: 101,
        projectId: 'p1',
        segmentId: 's1',
        segmentIndex: 0,
        platform: 'flow',
        modelId: 'omni_1_2_flash',
        resolution: '720p',
        aspectRatio: '9:16',
        durationSec: 8,
        outputsPerPrompt: 1,
        renderedPrompt: 'hello world',
        segmentText: 'hello world',
        startAssetPath: null,
        endAssetPath: null,
        downloadFilename: 'a.mp4',
      },
      activeTabId: 101,
      openedTempTabId: null,
      currentPageUrl: 'https://flow.google.com/project/p1',
      email: 'u@gmail.com',
      creditsBefore: 10,
      effectiveSelectedModelId: 'omni_1_2_flash',
      snappedDurationSec: 8,
      appliedDurationSec: 8,
      submittedAt: Date.now(),
      assetSignature: null,
      uploadedHashes: new Set(),
      baselineIds: new Set(),
      baselineVideoTileCount: 0,
      baselineContainerCount: 0,
      baselineErrorTileCount: 0,
      baselineErrorSignatures: [],
      baselineErrorTexts: [],
      baselineAlertTexts: [],
      recordRunClaim: scope.recordRunClaim,
      collectOtherScopeClaims: scope.collectOtherScopeClaims,
      onStateChange: (st) => {
        currentTabId = st.activeTabId;
      },
    });

    expect(currentTabId).toBe(999);
    expect(tracker.getScopeTokens('tab:c1:999')?.has('asb:RECOVERED_999')).toBe(true);
  });

  it('FlowTabSessionManager enters /project/ on newly opened temp tab even when knownPageUrl is from main tab', async () => {
    const mgr = new FlowTabSessionManager();
    const calledMethods: string[] = [];
    const tempHandle: TabWorkerHandle = {
      clientId: 'c1',
      tabId: 901,
      url: 'https://flow.google.com/',
      title: 'Flow',
      workerKey: 'studio--flow',
      workerVersion: '1.3.8',
      reused: false,
      created: true,
      loginRequired: false,
      call: async <T>(method: string): Promise<T> => {
        calledMethods.push(method);
        if (method === 'dismissPopups') return { dismissedCount: 0 } as T;
        if (method === 'ensureProjectWorkspace') {
          return { entered: true, url: 'https://flow.google.com/project/new-temp' } as T;
        }
        if (method === 'probeAndApplyModel') {
          return { activeModelId: 'omni_1_2_flash', activeModelLabel: 'Omni 1.2 Flash' } as T;
        }
        if (method === 'configureGenerationSettings') return { ok: true, appliedDurationSec: 8 } as T;
        throw new Error(`Unexpected method: ${method}`);
      },
      close: async () => true,
    };
    const cluster = {
      isSupported: () => true,
      ensure: async () => tempHandle,
    } as unknown as TabWorkerCluster;

    await mgr.prepareSession({
      cluster,
      input: {
        clientId: 'c1',
        tabId: 101,
        useTempTab: true,
        projectId: 'p1',
        segmentId: 's1',
        segmentIndex: 0,
        platform: 'flow',
        modelId: 'omni_1_2_flash',
        resolution: '720p',
        aspectRatio: '9:16',
        durationSec: 8,
        outputsPerPrompt: 1,
        renderedPrompt: 'hi',
        segmentText: 'hi',
        startAssetPath: null,
        endAssetPath: null,
        downloadFilename: 'a.mp4',
        knownEmail: 'u@gmail.com',
        knownCredits: 50,
        knownActiveModelId: 'omni_1_2_flash',
        knownPageUrl: 'https://flow.google.com/project/main-tab',
        knownProbedAt: Date.now(),
      },
      flowModelId: 'omni_1_2_flash',
      activeTabId: 901,
      openedTempTabId: 901,
    });

    expect(calledMethods).toContain('ensureProjectWorkspace');
  });

  it('SchedulerCoordinator does not run cleanupAllClients or emit broadcasts after mid-tick shutdown', async () => {
    const projA = makeProj('proj-a', [makeSeg('s-a', 'ready', 0, 'proj-a')], 'running');
    const map = new Map([[projA.id, structuredClone(projA)]]);
    let isShutdown = false;
    let finalizeStartedResolve!: () => void;
    const finalizeStarted = new Promise<void>((res) => {
      finalizeStartedResolve = res;
    });
    let releaseFinalize!: () => void;
    const finalizeWait = new Promise<void>((res) => {
      releaseFinalize = res;
    });
    let cleanupCalls = 0;
    let broadcastsAfterShutdown = 0;

    const scheduler = new SchedulerCoordinator({
      projectService: {
        getSettings: () =>
          structuredClone({ ...DEFAULT_STUDIO_SETTINGS, closeTempTabsOnFinish: true }),
        listProjects: () => Array.from(map.values()).map((p) => structuredClone(p)),
        getProject: (id: string) => (map.get(id) ? structuredClone(map.get(id)!) : null),
        saveProject: async (p: VideoProject) => {
          map.set(p.id, structuredClone(p));
          return p;
        },
        updateSegmentState: async () => null,
        prepareSegmentRerun: async () => {
          throw new Error('unused');
        },
        retryFailedSegments: async () => projA,
      } as unknown as ProjectService,
      wsGateway: {
        listClients: () => [],
        cleanupAllClients: async () => {
          cleanupCalls += 1;
          return { closedTabs: 0 };
        },
      } as unknown as WsGateway,
      eventHub: {
        broadcast: () => {
          if (isShutdown) broadcastsAfterShutdown += 1;
        },
        emitNotice: () => undefined,
      } as unknown as StudioEventHub,
      ledger: new AccountCreditLedger(),
      isShutdown: () => isShutdown,
      isBatchActive: () => false,
      notifyBatchWaiters: () => undefined,
      maybeFinalizeProject: async () => {
        finalizeStartedResolve();
        await finalizeWait;
      },
      getPostProcessingCount: () => 0,
      isProjectPostProcessing: () => false,
      claimBrowserClipsForProject: async () => ({
        project: projA,
        scannedBrowsers: 0,
        claimedCount: 0,
        inProgressCount: 0,
        ambiguousCount: 0,
        skippedErrorCount: 0,
      }),
      clearSegmentClipFingerprint: () => undefined,
      clearSegmentTransientState: () => undefined,
      launchSegmentTask: () => undefined,
      syncWorkerState: () => undefined,
      syncAllWorkersAndBroadcast: () => undefined,
      getBrowsers: () => [],
      getWorkersSnapshot: () => [],
      getFlowClusterPolicy: () => ({
        flowPrimaryModelId: 'omni_1_2_flash',
        flowFallbackModelId: 'veo_3_1_lite',
        ultraLockUnlimitedFlowModel: false,
        modelSpecs: DEFAULT_STUDIO_SETTINGS.modelSpecs,
      }),
      isClientProbing: () => false,
      getProbingCount: () => 0,
      probeWorkerAccount: async () => null,
    });

    await scheduler.startPipelineInternal(['proj-a']);
    const tickPromise = scheduler.runScheduleTick();
    await finalizeStarted;
    isShutdown = true;
    await scheduler.shutdown();
    const cleanupBeforeResume = cleanupCalls;
    releaseFinalize();
    await tickPromise;

    expect(cleanupCalls).toBe(cleanupBeforeResume);
    expect(broadcastsAfterShutdown).toBe(0);
  });

  it('SchedulerCoordinator rerunSegment during active full-project run does not sweep sibling pending segments into queuedSegmentIds', async () => {
    const projA = makeProj('proj-a', [makeSeg('s-a1', 'claimed', 0, 'proj-a')], 'running');
    const projB = makeProj(
      'proj-b',
      [makeSeg('s-b1', 'failed', 0, 'proj-b'), makeSeg('s-b2', 'pending', 1, 'proj-b')],
      'partial_failed',
    );
    const map = new Map([
      [projA.id, structuredClone(projA)],
      [projB.id, structuredClone(projB)],
    ]);

    const scheduler = new SchedulerCoordinator({
      projectService: {
        getSettings: () => structuredClone(DEFAULT_STUDIO_SETTINGS),
        listProjects: () => Array.from(map.values()).map((p) => structuredClone(p)),
        getProject: (id: string) => (map.get(id) ? structuredClone(map.get(id)!) : null),
        saveProject: async (p: VideoProject) => {
          map.set(p.id, structuredClone(p));
          return p;
        },
        updateSegmentState: async () => null,
        prepareSegmentRerun: async (pid: string, sid: string) => {
          const p = map.get(pid)!;
          const s = p.segments.find((x) => x.id === sid)!;
          s.status = 'pending';
          return { project: structuredClone(p), segment: structuredClone(s) };
        },
        retryFailedSegments: async () => projA,
      } as unknown as ProjectService,
      wsGateway: {
        listClients: () => [],
        cleanupAllClients: async () => ({ closedTabs: 0 }),
      } as unknown as WsGateway,
      eventHub: { broadcast: () => undefined, emitNotice: () => undefined } as unknown as StudioEventHub,
      ledger: new AccountCreditLedger(),
      isShutdown: () => false,
      isBatchActive: () => false,
      notifyBatchWaiters: () => undefined,
      maybeFinalizeProject: async () => undefined,
      getPostProcessingCount: () => 0,
      isProjectPostProcessing: () => false,
      claimBrowserClipsForProject: async () => ({
        project: projA,
        scannedBrowsers: 0,
        claimedCount: 0,
        inProgressCount: 0,
        ambiguousCount: 0,
        skippedErrorCount: 0,
      }),
      clearSegmentClipFingerprint: () => undefined,
      clearSegmentTransientState: () => undefined,
      launchSegmentTask: () => undefined,
      syncWorkerState: () => undefined,
      syncAllWorkersAndBroadcast: () => undefined,
      getBrowsers: () => [],
      getWorkersSnapshot: () => [],
      getFlowClusterPolicy: () => ({
        flowPrimaryModelId: 'omni_1_2_flash',
        flowFallbackModelId: 'veo_3_1_lite',
        ultraLockUnlimitedFlowModel: false,
        modelSpecs: DEFAULT_STUDIO_SETTINGS.modelSpecs,
      }),
      isClientProbing: () => false,
      getProbingCount: () => 0,
      probeWorkerAccount: async () => null,
    });

    await scheduler.startPipelineInternal(['proj-a']);
    const ac = new AbortController();
    scheduler.registerInFlightTask({
      projectId: 'proj-a',
      segmentId: 's-a1',
      clientId: 'cli-busy',
      email: 'busy@example.com',
      abortController: ac,
      promise: new Promise<void>((resolve) => {
        ac.signal.addEventListener('abort', () => resolve());
      }),
    });

    const res = await scheduler.rerunSegment('proj-b', 's-b1', { startImmediately: true });
    await scheduler.stop();
    expect(res.pipeline.queuedSegmentIds).toEqual(['s-b1']);
  });

  it('WorkerPoolCoordinator.syncWorkerState marks worker offline when isClientConnected is false even if getClient returns stale record', () => {
    const client: ConnectedBridgeClient = {
      clientId: 'c1',
      email: 'u@example.com',
      pageMode: 'flow',
      pageUrl: 'https://flow.google.com/',
      tabId: 1,
      capabilities: ['tab-workers-v1'],
      extensionId: 'e',
      extensionVersion: '1.2.9',
      buildHash: 'h',
      connectedAt: 1,
      lastHeartbeatAt: 1,
      attachedTabIds: [],
      tempTabIds: [],
      tabs: [],
    };
    let connected = true;
    const pool = new WorkerPoolCoordinator({
      projectService: {
        getSettings: () => structuredClone(DEFAULT_STUDIO_SETTINGS),
        listProjects: () => [],
        syncProbedFlowModelSpecs: async () => false,
      } as unknown as ProjectService,
      wsGateway: {
        getClient: () => client,
        isClientConnected: () => connected,
        listClients: () => (connected ? [client] : []),
      } as unknown as WsGateway,
      tabWorkerCluster: {} as unknown as TabWorkerCluster,
      serviceRegistry: {
        initialize: async () => undefined,
        onClientConnected: async () => undefined,
        getAlias: () => '',
        getFlowModelLock: () => null,
        getServicesForClient: () => createDefaultBrowserServices(),
      } as unknown as BrowserServiceRegistry,
      localBrowserLabels: {
        registerExtensionId: () => undefined,
        refresh: async () => false,
        getLabel: () => '1',
      } as unknown as LocalBrowserLabels,
      extensionUpdates: {
        supportsAutoReload: () => true,
        isClientOutdated: () => false,
        maybeAutoReload: async () => undefined,
      } as unknown as ExtensionUpdates,
      persistence: { appendLog: async () => undefined } as unknown as PersistenceClient,
      eventHub: { broadcast: () => undefined, emitNotice: () => undefined } as unknown as StudioEventHub,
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
        totalPendingSegments: 0,
        totalActiveSegments: 0,
        totalReadySegments: 0,
        totalFailedSegments: 0,
        totalOnlineBrowsers: 0,
        totalAvailableCredits: 0,
        startedAt: null,
      }),
      getBatchStatus: () => createIdleBatchWorkflowStatus(),
      isShutdown: () => false,
      triggerScheduleTick: () => undefined,
      maybeAutoClaimForReconnectedClient: async () => undefined,
      claimBrowserClipsForProject: async () => {
        throw new Error('unused');
      },
      getPostProcessingCount: () => 0,
      getDriver: () => {
        throw new Error('unused');
      },
    });

    pool.handleClientConnected(client);
    connected = false;
    const w = pool.getWorker('c1')!;
    pool.syncWorkerState(w);
    expect(w.online).toBe(false);
    expect(w.visualState).toBe('offline');
  });

  it('SegmentExecutionCoordinator.handleSegmentFailure isolates stop, page retries, audio failures and uncertain submissions', async () => {
    const seg = makeSeg('s-stop', 'claimed', 0, 'p-stop');
    const proj = makeProj('p-stop', [seg], 'running');
    const map = new Map([[proj.id, structuredClone(proj)]]);
    const reloadTab = vi.fn(async () => ({ tabId: 1 }));

    const segExec = new SegmentExecutionCoordinator({
      pauseForVerification: () => undefined,
      projectService: {
        getSettings: () => structuredClone(DEFAULT_STUDIO_SETTINGS),
        listProjects: () => Array.from(map.values()),
        getProject: (id: string) => map.get(id) ?? null,
        updateSegmentState: async (
          pid: string,
          sid: string,
          updater: (s: VideoSegment) => VideoSegment,
        ) => {
          const p = map.get(pid)!;
          const idx = p.segments.findIndex((s) => s.id === sid);
          p.segments[idx] = updater(p.segments[idx]!);
          return { project: p, segment: p.segments[idx]! };
        },
      } as unknown as ProjectService,
      subtitleStudioService: {} as SubtitleStudioService,
      wsGateway: { isClientConnected: () => true } as unknown as WsGateway,
      tabWorkerCluster: {
        reloadTab,
        call: async () => ({ tiles: [] }),
      } as unknown as TabWorkerCluster,
      serviceRegistry: {
        getServicesForClient: () => createDefaultBrowserServices(),
      } as unknown as BrowserServiceRegistry,
      componentManager: {} as ComponentManager,
      persistence: { appendLog: async () => undefined } as unknown as PersistenceClient,
      eventHub: { broadcast: () => undefined, emitNotice: () => undefined } as unknown as StudioEventHub,
      ledger: new AccountCreditLedger(),
      defaultOutputRootDir: '/tmp',
      maxTransientRetries: 2,
      getDriver: () => {
        throw new Error('unused');
      },
      getWorker: () => undefined,
      getAllWorkers: () => [],
      getBrowsers: () => [],
      syncWorkerState: () => undefined,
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
        totalOnlineBrowsers: 0,
        totalAvailableCredits: 0,
        startedAt: null,
      }),
      isPipelineRunning: () => false,
      isPipelineStopping: () => false,
      isShutdown: () => false,
      triggerScheduleTick: () => undefined,
      registerInFlightTask: () => undefined,
      unregisterInFlightTask: () => true,
      hasInFlightSegment: () => false,
      getInFlightClientCount: () => 0,
      hasConcurrentFlowActive: () => false,
      maybeAutoReloadExtension: async () => undefined,
      markCanarySegmentSubmitted: () => undefined,
      promoteCanaryForSegment: () => undefined,
      clearCanaryForSegment: () => undefined,
      maybeFinalizeProject: async () => undefined,
      isBatchActive: () => false,
      refreshBatchOnQaReject: () => undefined,
      notifyBatchWaiters: () => undefined,
    });

    await segExec.handleSegmentFailure({
      projectId: 'p-stop',
      segmentId: 's-stop',
      email: 'u@example.com',
      clientId: 'c1',
      result: {
        ok: false,
        email: 'u@example.com',
        creditsBefore: 10,
        creditsAfter: 10,
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: null,
        error: 'Flow generation aborted',
      },
      abortedByStop: true,
      cooldownMs: 60_000,
    });

    const afterSeg = map.get('p-stop')!.segments[0]!;
    expect(afterSeg.retryCount).toBe(0);
    expect(reloadTab).not.toHaveBeenCalled();

    const failFlow = (code: string, zero = true, submitted = false) => segExec.handleSegmentFailure({
      projectId: proj.id, segmentId: seg.id, clientId: 'c1', email: 'u@example.com',
      result: { ok: false, email: 'u@example.com', creditsBefore: 10, creditsAfter: 10,
        mediaId: null, downloadUrl: null, downloadedFilePath: null, alreadySubmitted: submitted,
        errorCode: code, error: code === 'FLOW_AUDIO_GENERATION_FAILED' ? '音频生成失败' : '按钮尚未稳定，未点击' },
      abortedByStop: false, cooldownMs: 60_000, requireZeroCredits: zero,
    });
    const current = () => map.get(proj.id)!.segments[0]!;
    await failFlow('FLOW_SUBMIT_NOT_ACCEPTED');
    await failFlow('FLOW_AUDIO_GENERATION_FAILED');
    await failFlow('FLOW_SUBMIT_NOT_ACCEPTED');
    expect(current()).toMatchObject({ status: 'pending', pageRetryCount: 2, audioRetryCount: 1, retryCount: 0 });
    await failFlow('FLOW_AUDIO_GENERATION_FAILED');
    expect(current()).toMatchObject({ status: 'failed', pageRetryCount: 2, audioRetryCount: 1, retryCount: 0 });
    map.set(proj.id, structuredClone(proj));
    await failFlow('FLOW_AUDIO_GENERATION_FAILED', false);
    expect(current()).toMatchObject({ status: 'failed', audioRetryCount: 0 });
    map.set(proj.id, structuredClone(proj));
    await failFlow('FLOW_SUBMIT_NOT_ACCEPTED', true, true);
    expect(current()).toMatchObject({ status: 'needs_check', awaitingClaim: true });
    map.set(proj.id, structuredClone(proj));
    await segExec.handleSegmentFailure({
      projectId: proj.id, segmentId: seg.id, clientId: 'c1', email: 'u@example.com',
      result: { ok: false, email: 'u@example.com', creditsBefore: 10, creditsAfter: 10,
        mediaId: 'asb:original', downloadUrl: 'https://flow.google.com/asb/original=v',
        downloadedFilePath: null, alreadySubmitted: true, error: 'Download interrupted: SERVER_FAILED' },
      abortedByStop: false, cooldownMs: 60_000, requireZeroCredits: true,
    });
    expect(current()).toMatchObject({ status: 'needs_check', awaitingClaim: true, retryCount: 0,
      mediaId: 'asb:original', sourceUrlKey: 'asb:original' });
    expect(current().failoverNote).toContain('已生成视频');
    expect(reloadTab).not.toHaveBeenCalled();
  });
});
