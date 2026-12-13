import { AccountCreditLedger, normalizeEmail } from '../../domain/credit-ledger.js';
import {
  computeWorkerVisualState,
  type FlowClusterPolicyContext,
} from '../../domain/scheduler-rules.js';
import {
  BrowserServiceRegistry,
  type FlowModelPolicy,
} from '../../infrastructure/bridge/browser-service-registry.js';
import { CdpSessionRelay } from '../../infrastructure/bridge/cdp-session-relay.js';
import { ExtensionUpdates } from '../../infrastructure/bridge/extension-updates.js';
import { LocalBrowserLabels } from '../../infrastructure/bridge/local-browser-labels.js';
import {
  TAB_WORKER_CAP,
  TabWorkerCluster,
  TabWorkerError,
} from '../../infrastructure/bridge/tab-worker-cluster.js';
import type {
  BridgeCleanupResult,
  BridgeClientDisconnectedEvent,
  BridgeClientHeartbeatEvent,
  ConnectedBridgeClient,
  WsGateway,
} from '../../infrastructure/bridge/ws-gateway.js';
import type { PersistenceClient } from '../../infrastructure/persistence/persistence-client.js';
import type {
  ApplyCalibrationRequest,
  ApplyClusterFlowModelRequest,
  ApplyClusterFlowModelResponse,
  BrowserServicesSnapshotResponse,
  ClaimBrowserClipsResponse,
  PipelineRuntimeStatus,
  ReloadBrowserTabRequest,
  ReloadBrowserTabResponse,
  ReloadExtensionsResponse,
} from '../../shared/api-contract.js';
import { SSE_EVENTS, WORKER_LEASE_TIMEOUT_MS } from '../../shared/ipc-channels.js';
import {
  estimateGenerationCredits,
  findModelSpec,
  FlowModelIdSchema,
  isRetiredFlowModelId,
  resolveEffectiveFlowModelPolicy,
  type FlowModelId,
  type FlowPlanTier,
  type PlatformId,
} from '../../shared/platform-models.js';
import {
  createDefaultBrowserServices,
  type BatchWorkflowStatus,
  type BrowserServiceState,
  type BrowserWorkerState,
  type CreditCalibrationSuggestion,
  type FlowProbedModelInfo,
  type StudioSettings,
  type VideoProject,
} from '../../shared/types.js';
import type { StudioEventHub } from '../event-hub.js';
import { ServiceHttpError, type ProjectService } from '../project-service.js';
import {
  PROBE_THROTTLE_MS,
  type OrchestratorAutomationDriver,
} from './orchestrator-types.js';

export interface WorkerPoolCoordinatorDeps {
  projectService: ProjectService;
  wsGateway: WsGateway;
  tabWorkerCluster?: TabWorkerCluster;
  serviceRegistry?: BrowserServiceRegistry;
  localBrowserLabels?: LocalBrowserLabels;
  extensionUpdates?: ExtensionUpdates;
  persistence: PersistenceClient;
  eventHub: StudioEventHub;
  getInFlightCount: (clientId: string) => number;
  abortInFlightForClient: (clientId: string) => void;
  isPipelineRunning: () => boolean;
  isPipelineStopping: () => boolean;
  getActiveProjectIds: () => ReadonlyArray<string>;
  getPipelineStatus: () => PipelineRuntimeStatus;
  getBatchStatus: () => BatchWorkflowStatus;
  isShutdown: () => boolean;
  triggerScheduleTick: () => void;
  maybeAutoClaimForReconnectedClient: (clientId: string) => Promise<void>;
  claimBrowserClipsForProject: (
    projectId: string,
    options?: { clientIds?: string[]; silent?: boolean },
  ) => Promise<ClaimBrowserClipsResponse>;
  getPostProcessingCount: () => number;
  getDriver: (platform: PlatformId) => OrchestratorAutomationDriver;
}

export class WorkerPoolCoordinator {
  private readonly projectService: ProjectService;
  private readonly wsGateway: WsGateway;
  private readonly persistence: PersistenceClient;
  private readonly eventHub: StudioEventHub;
  private readonly deps: WorkerPoolCoordinatorDeps;

  public readonly tabWorkerCluster: TabWorkerCluster;
  public readonly serviceRegistry: BrowserServiceRegistry;
  public readonly localBrowserLabels: LocalBrowserLabels;
  public readonly extensionUpdates: ExtensionUpdates;
  public readonly ledger = new AccountCreditLedger();

  private readonly workers = new Map<string, BrowserWorkerState>();
  private readonly probingClients = new Set<string>();
  private readonly lastProbeAttemptAt = new Map<string, number>();

  public constructor(deps: WorkerPoolCoordinatorDeps) {
    this.deps = deps;
    this.projectService = deps.projectService;
    this.wsGateway = deps.wsGateway;
    this.persistence = deps.persistence;
    this.eventHub = deps.eventHub;

    this.tabWorkerCluster =
      deps.tabWorkerCluster ?? new TabWorkerCluster(this.wsGateway);
    this.localBrowserLabels =
      deps.localBrowserLabels ??
      new LocalBrowserLabels({
        roots: process.env['VITEST'] ? [] : undefined,
      });
    this.extensionUpdates =
      deps.extensionUpdates ??
      new ExtensionUpdates({
        wsGateway: this.wsGateway,
        expectedVersion: '1.2.4',
        expectedBuildHash: '',
        extensionDir: '',
        isBusy: (clientId) => this.deps.getInFlightCount(clientId) > 0,
      });
    this.serviceRegistry =
      deps.serviceRegistry ??
      new BrowserServiceRegistry({
        persistence: this.persistence,
        tabWorkerCluster: this.tabWorkerCluster,
        getFlowModelPolicy: (clientId, ctx) => {
          if (clientId) {
            return this.resolveBrowserFlowModelPolicy(clientId, ctx);
          }
          const s = this.projectService.getSettings();
          return {
            primaryModelId: s.flowPrimaryModelId,
            fallbackModelId: s.flowFallbackModelId,
            locked: false,
            ultraLockUnlimited: Boolean(s.ultraLockUnlimitedFlowModel),
            requireZeroCredits: false,
          };
        },
        onFlowModelsProbed: (probe) => {
          void this.projectService
            .syncProbedFlowModelSpecs(probe)
            .then((changed) => {
              if (changed && !this.deps.isShutdown()) {
                this.syncAllWorkersAndBroadcast();
              }
            })
            .catch(() => undefined);
        },
        onAccountCreditsUpdated: ({ clientId, email, creditsBalance }) => {
          const worker = this.workers.get(clientId);
          if (email && worker) {
            worker.email = normalizeEmail(email);
          }
          if (creditsBalance !== null) {
            const targetEmail = normalizeEmail(email ?? worker?.email ?? '');
            if (targetEmail) {
              this.ledger.updateBalance(targetEmail, creditsBalance, Date.now());
            }
          }
          if (worker) {
            this.syncWorkerState(worker);
          }
          if (this.deps.isPipelineRunning() && !this.deps.isPipelineStopping()) {
            this.deps.triggerScheduleTick();
          }
        },
        onChange: () => {
          this.syncAllWorkersAndBroadcast();
          for (const worker of this.workers.values()) {
            if (worker.online && worker.supportsTabWorkers && worker.services.flow.status === 'ready') {
              void this.deps
                .maybeAutoClaimForReconnectedClient(worker.clientId)
                .catch(() => undefined);
            }
          }
          if (this.deps.isPipelineRunning() && !this.deps.isPipelineStopping()) {
            this.deps.triggerScheduleTick();
          }
        },
      });
  }

  public initialize(): void {
    void this.serviceRegistry.initialize().catch(() => undefined);
  }

  public getWorker(clientId: string): BrowserWorkerState | undefined {
    return this.workers.get(clientId);
  }

  public getWorkersSnapshot(): BrowserWorkerState[] {
    return Array.from(this.workers.values());
  }

  public isClientProbing(clientId: string): boolean {
    return this.probingClients.has(clientId);
  }

  public getProbingCount(): number {
    return this.probingClients.size;
  }

  public maybeAutoReloadExtension(clientId: string): Promise<unknown> {
    return this.extensionUpdates.maybeAutoReload(clientId);
  }

  public getMinRequiredFlowCredits(): number {
    const settings = this.projectService.getSettings();
    const running = this.deps.isPipelineRunning();
    const activeSet = new Set(this.deps.getActiveProjectIds());
    const projects = this.projectService.listProjects();
    let minCost = Number.POSITIVE_INFINITY;

    for (const proj of projects) {
      if (running && activeSet.size > 0 && !activeSet.has(proj.id)) continue;
      if (proj.platform !== 'flow') continue;
      const spec = findModelSpec(proj.modelId, settings.modelSpecs);
      if (spec.quotaType !== 'credits') continue;
      for (const seg of proj.segments) {
        if (seg.status === 'pending' && seg.estimatedCredits > 0 && seg.estimatedCredits < minCost) {
          minCost = seg.estimatedCredits;
        }
      }
    }

    if (Number.isFinite(minCost)) {
      return minCost;
    }

    const defaultSpec = findModelSpec(settings.defaultModelId, settings.modelSpecs);
    if (defaultSpec.platform === 'flow' && defaultSpec.quotaType === 'credits') {
      const minDuration =
        defaultSpec.supportedDurations.length > 0
          ? Math.min(...defaultSpec.supportedDurations)
          : defaultSpec.defaultDurationSec;
      const est = estimateGenerationCredits({
        modelId: defaultSpec.id,
        resolution: settings.defaultResolution,
        durationSec: minDuration,
        outputsPerPrompt: 1,
        customSpecs: settings.modelSpecs,
      });
      return Math.max(1, est);
    }
    return 1;
  }

  private resolveWorkerDisplayName(worker: {
    clientId: string;
    browserProfileName: string;
    email: string;
    alias: string;
    services: BrowserWorkerState['services'];
  }): string {
    if (worker.alias && worker.alias.trim().length > 0) {
      return worker.alias.trim();
    }
    if (worker.browserProfileName && worker.browserProfileName.trim().length > 0) {
      return worker.browserProfileName.trim();
    }
    const synthetic = `browser-${worker.clientId}@local`;
    const serviceEmail = worker.services.flow.email || worker.services.vids.email;
    if (serviceEmail && serviceEmail.trim().length > 0 && serviceEmail !== synthetic) {
      return serviceEmail.trim();
    }
    if (worker.email && worker.email.trim().length > 0 && worker.email !== synthetic) {
      return worker.email;
    }
    return `浏览器 #${worker.clientId.slice(0, 6)}`;
  }

  private refreshBrowserLabelsAsync(clientIds: string[], extensionId?: string): void {
    this.localBrowserLabels.registerExtensionId(extensionId);
    void this.localBrowserLabels
      .refresh(clientIds)
      .then((changed) => {
        if (changed && !this.deps.isShutdown()) {
          this.syncAllWorkersAndBroadcast();
        }
      })
      .catch(() => undefined);
  }

  public getFlowClusterPolicy(
    settings: StudioSettings = this.projectService.getSettings(),
  ): FlowClusterPolicyContext {
    return {
      flowPrimaryModelId: settings.flowPrimaryModelId,
      flowFallbackModelId: settings.flowFallbackModelId,
      ultraLockUnlimitedFlowModel: Boolean(settings.ultraLockUnlimitedFlowModel),
      modelSpecs: settings.modelSpecs,
    };
  }

  public resolveBrowserFlowModelPolicy(
    clientId: string,
    ctx?: {
      flowModelLock?: FlowModelId | null;
      planTier?: FlowPlanTier;
      probedModels?: ReadonlyArray<FlowProbedModelInfo>;
    },
  ): FlowModelPolicy {
    const settings = this.projectService.getSettings();
    const worker = this.workers.get(clientId);
    const services = worker?.services ?? this.serviceRegistry.getServicesForClient(clientId);
    const flowModelLock =
      ctx?.flowModelLock !== undefined
        ? ctx.flowModelLock
        : this.serviceRegistry.getFlowModelLock(clientId);
    const planTier = ctx?.planTier ?? services.flow.planTier;
    const probedModels = ctx?.probedModels ?? services.flow.probedModels;

    const eff = resolveEffectiveFlowModelPolicy({
      flowPrimaryModelId: settings.flowPrimaryModelId,
      flowFallbackModelId: settings.flowFallbackModelId,
      ultraLockUnlimitedFlowModel: Boolean(settings.ultraLockUnlimitedFlowModel),
      modelSpecs: settings.modelSpecs,
      flowModelLock,
      planTier,
      probedModels,
    });
    return {
      primaryModelId: eff.primaryModelId,
      fallbackModelId: eff.fallbackModelId,
      locked: eff.locked,
      ultraLockUnlimited: eff.ultraLockUnlimited,
      requireZeroCredits: eff.requireZeroCredits,
    };
  }

  public syncWorkerState(worker: BrowserWorkerState, now = Date.now()): void {
    const liveClient = this.wsGateway.getClient(worker.clientId);
    const wsConnected =
      typeof this.wsGateway.isClientConnected === 'function'
        ? this.wsGateway.isClientConnected(worker.clientId)
        : Boolean(liveClient);

    if (wsConnected && liveClient) {
      worker.online = true;
      worker.lastHeartbeatAt = Math.max(worker.lastHeartbeatAt, liveClient.lastHeartbeatAt);
      worker.supportsTabWorkers = Array.isArray(liveClient.capabilities)
        ? liveClient.capabilities.includes(TAB_WORKER_CAP)
        : false;
      worker.supportsAutoReload = this.extensionUpdates.supportsAutoReload(liveClient);
      worker.extensionId = liveClient.extensionId ?? '';
      worker.extensionVersion = liveClient.extensionVersion ?? '';
      worker.extensionBuildHash = liveClient.buildHash ?? '';
      worker.extensionOutdated = this.extensionUpdates.isClientOutdated(liveClient);
      if (worker.visualState === 'offline') {
        worker.visualState = 'idle';
      }
    } else {
      worker.online = false;
      worker.visualState = 'offline';
    }

    const detectedLabel = this.localBrowserLabels.getLabel(worker.clientId);
    if (detectedLabel) {
      worker.browserProfileName = detectedLabel;
    }
    worker.alias = this.serviceRegistry.getAlias(worker.clientId);
    worker.flowModelLock = this.serviceRegistry.getFlowModelLock(worker.clientId);

    const email = normalizeEmail(worker.email);
    const preServices = this.serviceRegistry.getServicesForClient(worker.clientId);
    for (const sid of ['flow', 'vids'] as const) {
      const svc = preServices[sid];
      if (
        svc.status === 'error' &&
        svc.errorCode === 'QUOTA_FULL' &&
        svc.cooldownUntil !== null &&
        svc.cooldownUntil !== undefined &&
        svc.cooldownUntil <= now
      ) {
        this.serviceRegistry.recheckExpiredQuota?.(worker.clientId, sid);
      }
    }

    worker.services = this.serviceRegistry.getServicesForClient(worker.clientId);
    worker.displayName = this.resolveWorkerDisplayName(worker);

    const snap = email ? this.ledger.getAccountSnapshot(email, now) : null;
    const flowLedgerCd = email ? this.ledger.getCooldownForPlatform(email, 'flow', now) : null;
    const vidsLedgerCd = email ? this.ledger.getCooldownForPlatform(email, 'vids', now) : null;

    const mergeServiceCooldown = (
      svc: BrowserServiceState,
      ledgerCd: { until: number; reason: string } | null,
    ): BrowserServiceState => {
      const existingSvcUntil =
        svc.cooldownUntil !== null && svc.cooldownUntil !== undefined && svc.cooldownUntil > now
          ? svc.cooldownUntil
          : null;
      const mergedUntil =
        ledgerCd && existingSvcUntil
          ? Math.max(ledgerCd.until, existingSvcUntil)
          : (ledgerCd?.until ?? existingSvcUntil);
      const mergedReason =
        mergedUntil !== null ? (ledgerCd?.reason ?? svc.cooldownReason ?? null) : null;
      return {
        ...svc,
        cooldownUntil: mergedUntil,
        cooldownReason: mergedReason,
      };
    };

    const nextFlowSvc =
      snap &&
      worker.services.flow.status === 'ready' &&
      snap.balance !== null &&
      snap.balance !== undefined
        ? { ...worker.services.flow, creditsBalance: snap.balance }
        : worker.services.flow;

    worker.services = {
      flow: mergeServiceCooldown(nextFlowSvc, flowLedgerCd),
      vids: mergeServiceCooldown(worker.services.vids, vidsLedgerCd),
    };

    if (snap) {
      worker.creditsBalance = snap.balance;
      worker.creditsReserved = snap.reservedCredits;
      worker.recentFailures = snap.recentFailures;
    } else {
      worker.creditsReserved = 0;
    }

    if (worker.online && worker.visualState !== 'offline') {
      const minRequired = this.getMinRequiredFlowCredits();
      worker.visualState = computeWorkerVisualState({
        worker,
        ledger: this.ledger,
        minRequiredCredits: minRequired,
        flowPolicy: this.getFlowClusterPolicy(),
        now,
        workerLeaseTimeoutMs: WORKER_LEASE_TIMEOUT_MS,
      });
    }

    const activeServiceCooldowns = [worker.services.flow, worker.services.vids].filter(
      (s) => s.cooldownUntil !== null && s.cooldownUntil !== undefined && s.cooldownUntil > now,
    );
    if (worker.visualState === 'cooldown') {
      if (activeServiceCooldowns.length > 0) {
        const dominant = activeServiceCooldowns.reduce((best, cur) =>
          (cur.cooldownUntil ?? 0) > (best.cooldownUntil ?? 0) ? cur : best,
        );
        worker.cooldownUntil = dominant.cooldownUntil ?? null;
        worker.cooldownReason = dominant.cooldownReason ?? null;
      } else if (snap && snap.cooldownUntil !== null && snap.cooldownUntil > now) {
        worker.cooldownUntil = snap.cooldownUntil;
        worker.cooldownReason = snap.cooldownReason;
      } else if (worker.cooldownUntil !== null && worker.cooldownUntil <= now) {
        worker.cooldownUntil = null;
        worker.cooldownReason = null;
      }
    } else if (
      !worker.supportsTabWorkers &&
      snap &&
      snap.cooldownUntil !== null &&
      snap.cooldownUntil > now
    ) {
      worker.cooldownUntil = snap.cooldownUntil;
      worker.cooldownReason = snap.cooldownReason;
    } else {
      worker.cooldownUntil = null;
      worker.cooldownReason = null;
    }
  }

  public syncAllWorkersAndBroadcast(): void {
    const now = Date.now();
    for (const worker of this.workers.values()) {
      this.syncWorkerState(worker, now);
    }
    this.eventHub.broadcast(SSE_EVENTS.browserPoolUpdated, {
      browsers: this.getBrowsers(),
    });
  }

  public handleClientConnected(client: ConnectedBridgeClient): void {
    const fallbackEmail = `browser-${client.clientId}@local`;
    const email = client.email ? normalizeEmail(client.email) : fallbackEmail;
    const supportsTabWorkers = Array.isArray(client.capabilities)
      ? client.capabilities.includes(TAB_WORKER_CAP)
      : false;

    const existing = this.workers.get(client.clientId);
    const worker: BrowserWorkerState = {
      clientId: client.clientId,
      displayName: '',
      browserProfileName:
        this.localBrowserLabels.getLabel(client.clientId) ?? existing?.browserProfileName ?? '',
      alias: this.serviceRegistry.getAlias(client.clientId),
      email: existing && existing.email !== fallbackEmail && !client.email ? existing.email : email,
      pageMode: client.pageMode,
      pageUrl: client.pageUrl,
      tabId: client.tabId,
      online: true,
      supportsTabWorkers,
      supportsAutoReload: this.extensionUpdates.supportsAutoReload(client),
      extensionId: client.extensionId ?? '',
      extensionVersion: client.extensionVersion ?? '',
      extensionBuildHash: client.buildHash ?? '',
      extensionOutdated: this.extensionUpdates.isClientOutdated(client),
      connectedAt: client.connectedAt,
      lastHeartbeatAt: client.lastHeartbeatAt,
      visualState: 'idle',
      creditsBalance: this.ledger.getBalance(email),
      creditsReserved: this.ledger.getReservedCredits(email),
      activeSegmentId: null,
      activeProjectName: null,
      activeSegmentLabel: null,
      activeStage: null,
      activeProgress: 0,
      cooldownUntil: null,
      cooldownReason: null,
      recentFailures: 0,
      uploadedAssetHashes: existing ? [...existing.uploadedAssetHashes] : [],
      services: createDefaultBrowserServices(),
    };

    this.workers.set(client.clientId, worker);
    this.syncWorkerState(worker);
    this.eventHub.broadcast(SSE_EVENTS.browserPoolUpdated, {
      browsers: this.getBrowsers(),
    });
    this.eventHub.broadcast(SSE_EVENTS.pipelineStatus, this.deps.getPipelineStatus());

    void this.persistence
      .appendLog('info', 'bridge', `浏览器已连接 (${client.clientId}, ${client.pageMode})`, {
        clientId: client.clientId,
        pageMode: client.pageMode,
        email: worker.email,
        supportsTabWorkers,
      })
      .catch(() => undefined);

    this.refreshBrowserLabelsAsync([client.clientId], client.extensionId);
    void this.extensionUpdates.maybeAutoReload(client.clientId).catch(() => undefined);

    if (supportsTabWorkers) {
      void this.serviceRegistry
        .onClientConnected(client.clientId)
        .then(() => this.deps.maybeAutoClaimForReconnectedClient(client.clientId))
        .catch(() => undefined);
    } else if (worker.tabId !== null && (worker.pageMode === 'flow' || !client.email)) {
      void this.probeWorkerAccount(client.clientId, false);
    } else if (this.deps.isPipelineRunning()) {
      this.deps.triggerScheduleTick();
    }
  }

  public handleClientHeartbeat(ev: BridgeClientHeartbeatEvent): void {
    const worker = this.workers.get(ev.clientId);
    if (!worker) return;
    worker.lastHeartbeatAt = Math.max(worker.lastHeartbeatAt, ev.lastHeartbeatAt);
    worker.online = true;
    if (worker.visualState === 'offline') {
      worker.visualState = 'idle';
      this.syncWorkerState(worker);
    }
  }

  public handleClientUpdated(client: ConnectedBridgeClient): void {
    const worker = this.workers.get(client.clientId);
    if (!worker) {
      this.handleClientConnected(client);
      return;
    }

    worker.pageMode = client.pageMode;
    worker.pageUrl = client.pageUrl;
    worker.tabId = client.tabId;
    worker.online = true;
    worker.supportsTabWorkers = Array.isArray(client.capabilities)
      ? client.capabilities.includes(TAB_WORKER_CAP)
      : false;
    worker.lastHeartbeatAt = Math.max(worker.lastHeartbeatAt, client.lastHeartbeatAt);
    if (client.email && client.email.trim().length > 0) {
      worker.email = normalizeEmail(client.email);
    }
    if (worker.visualState === 'offline') {
      worker.visualState = 'idle';
    }

    this.syncWorkerState(worker);
    this.eventHub.broadcast(SSE_EVENTS.browserPoolUpdated, {
      browsers: this.getBrowsers(),
    });
    this.refreshBrowserLabelsAsync([client.clientId], client.extensionId);

    if (this.deps.isPipelineRunning()) {
      this.deps.triggerScheduleTick();
    }
  }

  public handleClientDisconnected(ev: BridgeClientDisconnectedEvent): void {
    const worker = this.workers.get(ev.clientId);
    if (worker) {
      worker.online = false;
      worker.visualState = 'offline';
      worker.activeSegmentId = null;
      worker.activeProjectName = null;
      worker.activeSegmentLabel = null;
      worker.activeStage = null;
      worker.activeProgress = 0;
    }

    this.deps.abortInFlightForClient(ev.clientId);

    void this.serviceRegistry.reconcileAll(this.wsGateway.listClients().map((c) => c.clientId));
    this.syncAllWorkersAndBroadcast();
    this.eventHub.broadcast(SSE_EVENTS.pipelineStatus, this.deps.getPipelineStatus());

    void this.persistence
      .appendLog('info', 'bridge', `浏览器已断开 (${ev.clientId}: ${ev.reason})`, {
        clientId: ev.clientId,
        reason: ev.reason,
      })
      .catch(() => undefined);
  }

  public async probeWorkerAccount(
    clientId: string,
    force = false,
  ): Promise<BrowserWorkerState | null> {
    if (this.deps.isShutdown()) return null;
    const worker = this.workers.get(clientId);
    if (!worker || worker.visualState === 'offline') return null;
    if (!worker.supportsTabWorkers && worker.tabId === null) {
      this.syncWorkerState(worker);
      return structuredClone(worker);
    }
    if (this.probingClients.has(clientId)) {
      return structuredClone(worker);
    }

    const now = Date.now();
    const lastAttempt = this.lastProbeAttemptAt.get(clientId) ?? 0;
    if (!force && now - lastAttempt < PROBE_THROTTLE_MS) {
      return structuredClone(worker);
    }

    this.probingClients.add(clientId);
    this.lastProbeAttemptAt.set(clientId, now);

    try {
      // A dual-service browser can report Vids as its active tab even while
      // the scheduler is waiting for the Flow account balance.
      if (worker.supportsTabWorkers) {
        return await this.refreshBrowserCredits(clientId);
      }
      if (worker.tabId === null) return null;
      const probed = await this.deps.getDriver(worker.pageMode).probeAccount(clientId, worker.tabId);
      if (this.deps.isShutdown()) return null;
      const current = this.workers.get(clientId);
      if (!current || current.visualState === 'offline') return null;

      if (probed.email && probed.email.trim().length > 0) {
        current.email = normalizeEmail(probed.email);
      }
      if (current.pageMode === 'flow' && probed.creditsBalance !== null) {
        this.ledger.updateBalance(current.email, probed.creditsBalance, Date.now());
      }

      this.syncWorkerState(current);
      this.eventHub.broadcast(SSE_EVENTS.browserPoolUpdated, {
        browsers: this.getBrowsers(),
      });
      this.eventHub.broadcast(SSE_EVENTS.pipelineStatus, this.deps.getPipelineStatus());

      if (this.deps.isPipelineRunning()) {
        this.deps.triggerScheduleTick();
      }
      return structuredClone(current);
    } catch {
      // Probing failure must never produce noisy error alerts; worker remains idle until next check.
      const current = this.workers.get(clientId);
      if (current) {
        this.syncWorkerState(current);
      }
      return current ? structuredClone(current) : null;
    } finally {
      this.probingClients.delete(clientId);
    }
  }

  public async refreshBrowserCredits(clientId: string): Promise<BrowserWorkerState> {
    await this.serviceRegistry.initialize();
    const worker = this.workers.get(clientId);
    if (!worker) {
      throw new ServiceHttpError(404, 'BROWSER_NOT_FOUND', `Browser client not found: ${clientId}`);
    }

    const liveClient = this.wsGateway.getClient(clientId);
    const wsConnected =
      typeof this.wsGateway.isClientConnected === 'function'
        ? this.wsGateway.isClientConnected(clientId)
        : Boolean(liveClient);
    if (!wsConnected || !liveClient) {
      this.syncWorkerState(worker);
      throw new ServiceHttpError(400, 'BROWSER_OFFLINE', `Browser client is offline: ${clientId}`);
    }

    worker.lastHeartbeatAt = Math.max(worker.lastHeartbeatAt, liveClient.lastHeartbeatAt);
    worker.online = true;
    worker.supportsTabWorkers = Array.isArray(liveClient.capabilities)
      ? liveClient.capabilities.includes(TAB_WORKER_CAP)
      : false;

    if (worker.supportsTabWorkers) {
      const outcome = await this.serviceRegistry.refreshFlowCredits(clientId);
      if (outcome.email) {
        worker.email = normalizeEmail(outcome.email);
      }
      if (outcome.creditsBalance !== null) {
        this.ledger.updateBalance(worker.email, outcome.creditsBalance, Date.now());
      }
      this.syncWorkerState(worker);
      this.eventHub.broadcast(SSE_EVENTS.browserPoolUpdated, {
        browsers: this.getBrowsers(),
      });
      this.eventHub.broadcast(SSE_EVENTS.pipelineStatus, this.deps.getPipelineStatus());
      if (this.deps.isPipelineRunning()) {
        this.deps.triggerScheduleTick();
      }
      return structuredClone(worker);
    }

    const updated = await this.probeWorkerAccount(clientId, true);
    return updated ?? structuredClone(worker);
  }

  public async getBrowserServicesSnapshot(): Promise<BrowserServicesSnapshotResponse> {
    await this.serviceRegistry.initialize();
    const onlineIds = this.wsGateway.listClients().map((c) => c.clientId);
    await this.serviceRegistry.reconcileAll(onlineIds);
    return {
      browsers: this.getBrowsers(),
      updatedAtMs: Date.now(),
    };
  }

  public async toggleBrowserService(
    clientId: string,
    serviceId: PlatformId,
    enabled: boolean,
  ): Promise<BrowserWorkerState> {
    await this.serviceRegistry.initialize();
    const worker = this.workers.get(clientId);
    if (!worker) {
      throw new ServiceHttpError(404, 'BROWSER_NOT_FOUND', `Browser client not found: ${clientId}`);
    }
    if (enabled && !this.wsGateway.isClientConnected(clientId)) {
      throw new ServiceHttpError(400, 'BROWSER_OFFLINE', `Browser client is offline: ${clientId}`);
    }

    await this.serviceRegistry.toggle(clientId, serviceId, enabled);
    this.syncWorkerState(worker);
    this.eventHub.broadcast(SSE_EVENTS.browserPoolUpdated, {
      browsers: this.getBrowsers(),
    });
    this.eventHub.broadcast(SSE_EVENTS.pipelineStatus, this.deps.getPipelineStatus());
    if (this.deps.isPipelineRunning()) {
      this.deps.triggerScheduleTick();
    }
    return structuredClone(worker);
  }

  public async recheckBrowserService(
    clientId: string,
    serviceId: PlatformId,
  ): Promise<BrowserWorkerState> {
    await this.serviceRegistry.initialize();
    const worker = this.workers.get(clientId);
    if (!worker) {
      throw new ServiceHttpError(404, 'BROWSER_NOT_FOUND', `Browser client not found: ${clientId}`);
    }
    if (!this.wsGateway.isClientConnected(clientId)) {
      throw new ServiceHttpError(400, 'BROWSER_OFFLINE', `Browser client is offline: ${clientId}`);
    }

    const service = this.serviceRegistry.getServicesForClient(clientId)[serviceId];
    if (serviceId === 'flow' && service.errorCode === 'VERIFICATION_REQUIRED' && service.tabId !== null) {
      // Manual recheck after the user has handled the challenge. Never start generation here.
      return (await this.reloadBrowserTab(clientId, {
        serviceId, clearCooldown: false, claimProjects: false,
      })).browser;
    }
    await this.serviceRegistry.recheck(clientId, serviceId);
    this.syncWorkerState(worker);
    this.eventHub.broadcast(SSE_EVENTS.browserPoolUpdated, {
      browsers: this.getBrowsers(),
    });
    this.eventHub.broadcast(SSE_EVENTS.pipelineStatus, this.deps.getPipelineStatus());
    if (this.deps.isPipelineRunning()) {
      this.deps.triggerScheduleTick();
    }
    return structuredClone(worker);
  }

  public async focusBrowserTab(clientId: string, tabId: number): Promise<void> {
    if (!this.wsGateway.isClientConnected(clientId)) {
      throw new ServiceHttpError(400, 'BROWSER_OFFLINE', `Browser client is offline: ${clientId}`);
    }
    try {
      await this.tabWorkerCluster.focusTab(clientId, tabId);
    } catch (err: unknown) {
      if (err instanceof TabWorkerError && err.code === 'TAB_CLOSED') {
        throw new ServiceHttpError(404, 'TAB_CLOSED', '目标标签页已关闭，请点击“重试”重新打开');
      }
      throw new ServiceHttpError(400, 'TAB_FOCUS_FAILED', err instanceof Error ? err.message : String(err));
    }
  }

  public async applyClusterFlowModel(
    req: ApplyClusterFlowModelRequest,
  ): Promise<ApplyClusterFlowModelResponse> {
    const primaryParsed = FlowModelIdSchema.safeParse(req.flowPrimaryModelId);
    if (!primaryParsed.success || isRetiredFlowModelId(primaryParsed.data)) {
      throw new ServiceHttpError(
        400,
        'INVALID_FLOW_MODEL',
        `Unsupported flowPrimaryModelId: ${String(req.flowPrimaryModelId)}`,
      );
    }
    let fallbackId: FlowModelId | null = null;
    if (req.flowFallbackModelId !== null && req.flowFallbackModelId !== undefined) {
      const fbParsed = FlowModelIdSchema.safeParse(req.flowFallbackModelId);
      if (!fbParsed.success || isRetiredFlowModelId(fbParsed.data)) {
        throw new ServiceHttpError(
          400,
          'INVALID_FLOW_MODEL',
          `Unsupported flowFallbackModelId: ${String(req.flowFallbackModelId)}`,
        );
      }
      fallbackId = fbParsed.data;
    }

    const updatedSettings = await this.projectService.patchSettings({
      flowPrimaryModelId: primaryParsed.data,
      flowFallbackModelId: fallbackId,
      defaultModelId: primaryParsed.data,
      ...(typeof req.ultraLockUnlimitedFlowModel === 'boolean'
        ? { ultraLockUnlimitedFlowModel: req.ultraLockUnlimitedFlowModel }
        : {}),
    });

    // Clear any stale `model_lock_blocked` cooldowns when cluster Flow policy changes.
    const now = Date.now();
    for (const worker of this.workers.values()) {
      const snap = this.ledger.getAccountSnapshot(worker.email, now);
      if (snap?.cooldownReason === 'model_lock_blocked') {
        this.ledger.clearCooldown(worker.email);
      }
    }

    if (req.reprobeOnlineBrowsers !== false) {
      await this.serviceRegistry.applyFlowModelToAllReadyClients((clientId) =>
        this.resolveBrowserFlowModelPolicy(clientId),
      );
    }

    this.syncAllWorkersAndBroadcast();
    this.eventHub.broadcast(SSE_EVENTS.pipelineStatus, this.deps.getPipelineStatus());
    if (this.deps.isPipelineRunning() && !this.deps.isPipelineStopping()) {
      this.deps.triggerScheduleTick();
    }
    return {
      settings: updatedSettings,
      browsers: this.getBrowsers(),
    };
  }

  public async setBrowserModelLock(
    clientId: string,
    modelId: FlowModelId | null,
    opts?: { applyNow?: boolean },
  ): Promise<BrowserWorkerState> {
    await this.serviceRegistry.initialize();
    const worker = this.workers.get(clientId);
    if (!worker) {
      throw new ServiceHttpError(404, 'BROWSER_NOT_FOUND', `Browser client not found: ${clientId}`);
    }

    let nextModelId: FlowModelId | null = null;
    if (modelId !== null && modelId !== undefined && String(modelId).trim().length > 0) {
      const parsed = FlowModelIdSchema.safeParse(modelId);
      if (!parsed.success || isRetiredFlowModelId(parsed.data)) {
        throw new ServiceHttpError(
          400,
          'INVALID_FLOW_MODEL',
          `Unsupported flow model lock: ${String(modelId)}`,
        );
      }
      nextModelId = parsed.data;
    }

    await this.serviceRegistry.setFlowModelLock(clientId, nextModelId);
    const snap = this.ledger.getAccountSnapshot(worker.email, Date.now());
    if (snap?.cooldownReason === 'model_lock_blocked') {
      this.ledger.clearCooldown(worker.email);
    }

    if (
      opts?.applyNow !== false &&
      worker.online &&
      worker.services.flow.enabled &&
      worker.services.flow.status === 'ready'
    ) {
      await this.serviceRegistry.applyFlowModelToClient(
        clientId,
        this.resolveBrowserFlowModelPolicy(clientId),
      );
    }

    this.syncWorkerState(worker);
    this.eventHub.broadcast(SSE_EVENTS.browserPoolUpdated, {
      browsers: this.getBrowsers(),
    });
    if (this.deps.isPipelineRunning() && !this.deps.isPipelineStopping()) {
      this.deps.triggerScheduleTick();
    }
    return structuredClone(worker);
  }

  public async setBrowserAlias(clientId: string, alias: string): Promise<BrowserWorkerState> {
    await this.serviceRegistry.initialize();
    const worker = this.workers.get(clientId);
    if (!worker) {
      throw new ServiceHttpError(404, 'BROWSER_NOT_FOUND', `Browser client not found: ${clientId}`);
    }
    await this.serviceRegistry.setAlias(clientId, alias);
    this.syncWorkerState(worker);
    this.eventHub.broadcast(SSE_EVENTS.browserPoolUpdated, {
      browsers: this.getBrowsers(),
    });
    return structuredClone(worker);
  }

  public async reloadBrowserExtensions(clientIds?: string[]): Promise<ReloadExtensionsResponse> {
    const res = await this.extensionUpdates.reloadAll(clientIds);
    this.syncAllWorkersAndBroadcast();
    return res;
  }

  public getExtensionTargetInfo(): {
    expectedVersion: string;
    expectedBuildHash: string;
    extensionDir: string;
  } {
    return this.extensionUpdates.getTargetInfo();
  }

  public getOutdatedClientIds(): string[] {
    return this.wsGateway
      .listClients()
      .filter((client) => this.extensionUpdates.isClientOutdated(client))
      .map((client) => client.clientId);
  }

  public async notifyExtensionUpdated(
    target: {
      version: string;
      buildHash: string;
      extensionDir: string;
    },
    options: { autoReload?: boolean } = {},
  ): Promise<void> {
    this.extensionUpdates.setTarget(target);
    this.syncAllWorkersAndBroadcast();
    if (options.autoReload === false) return;
    const connected = this.wsGateway.listClients();
    await Promise.allSettled(
      connected.map((client) => this.extensionUpdates.maybeAutoReload(client.clientId)),
    );
  }

  public async clearBrowserCooldown(clientId: string): Promise<BrowserWorkerState> {
    await this.serviceRegistry.initialize();
    const worker = this.workers.get(clientId);
    if (!worker) {
      throw new ServiceHttpError(404, 'BROWSER_NOT_FOUND', `Browser client not found: ${clientId}`);
    }

    this.ledger.clearCooldown(worker.email, 'all');
    worker.cooldownUntil = null;
    worker.cooldownReason = null;
    worker.recentFailures = 0;

    for (const sid of ['flow', 'vids'] as const) {
      this.serviceRegistry.clearRuntimeServiceError?.(clientId, sid, {
        notify: false,
        onlyIfQuotaFull: true,
      });
    }

    this.syncWorkerState(worker);
    this.eventHub.broadcast(SSE_EVENTS.browserPoolUpdated, {
      browsers: this.getBrowsers(),
    });
    if (this.deps.isPipelineRunning()) {
      this.deps.triggerScheduleTick();
    }
    return structuredClone(worker);
  }

  public async reloadBrowserTab(
    clientId: string,
    options: ReloadBrowserTabRequest = {},
  ): Promise<ReloadBrowserTabResponse> {
    await this.serviceRegistry.initialize();
    const worker = this.workers.get(clientId);
    if (!worker) {
      throw new ServiceHttpError(404, 'BROWSER_NOT_FOUND', `Browser client not found: ${clientId}`);
    }
    if (!this.wsGateway.isClientConnected(clientId)) {
      throw new ServiceHttpError(400, 'BROWSER_OFFLINE', `Browser client is offline: ${clientId}`);
    }

    const now = Date.now();
    const services = this.serviceRegistry.getServicesForClient(clientId);
    const vidsInCooldown =
      this.ledger.isInCooldown(worker.email, now, 'vids') ||
      (services.vids.cooldownUntil !== null &&
        services.vids.cooldownUntil !== undefined &&
        services.vids.cooldownUntil > now);
    const flowInCooldown =
      this.ledger.isInCooldown(worker.email, now, 'flow') ||
      (services.flow.cooldownUntil !== null &&
        services.flow.cooldownUntil !== undefined &&
        services.flow.cooldownUntil > now);
    const vidsDegraded =
      (services.vids.enabled || services.vids.tabId !== null) &&
      (services.vids.status === 'error' || vidsInCooldown);
    const flowDegraded =
      (services.flow.enabled || services.flow.tabId !== null) &&
      (services.flow.status === 'error' || flowInCooldown);

    let serviceId: PlatformId;
    if (options.serviceId) {
      serviceId = options.serviceId;
    } else if (vidsDegraded && !flowDegraded) {
      serviceId = 'vids';
    } else if (flowDegraded && !vidsDegraded) {
      serviceId = 'flow';
    } else if (vidsDegraded && flowDegraded) {
      serviceId = worker.pageMode === 'vids' ? 'vids' : 'flow';
    } else if (services.flow.tabId !== null || services.flow.enabled) {
      serviceId = 'flow';
    } else if (services.vids.tabId !== null || services.vids.enabled) {
      serviceId = 'vids';
    } else {
      serviceId = worker.pageMode;
    }

    if (this.deps.getInFlightCount(clientId) > 0) {
      throw new ServiceHttpError(409, 'BROWSER_BUSY', '该浏览器有任务正在执行，请完成后再刷新');
    }
    const reason = this.ledger.getCooldownForPlatform(worker.email, serviceId, now)?.reason;
    const verification = services[serviceId].errorCode === 'VERIFICATION_REQUIRED' ||
      reason === 'unusual_activity' || reason === 'account_restricted';
    const tabId =
      services[serviceId].tabId ?? (worker.pageMode === serviceId ? worker.tabId : null);

    let reloadedTabId: number | null = null;
    if (tabId !== null && worker.supportsTabWorkers) {
      const reloaded = await this.tabWorkerCluster.reloadTab(clientId, tabId);
      reloadedTabId = reloaded.tabId;
    }

    if (options.clearCooldown && !verification) {
      const clearScope = options.serviceId ?? 'all';
      this.ledger.clearCooldown(worker.email, clearScope);
      this.serviceRegistry.clearRuntimeServiceError?.(clientId, serviceId, { notify: false });
      if (clearScope === 'all') {
        const otherSid: PlatformId = serviceId === 'flow' ? 'vids' : 'flow';
        this.serviceRegistry.clearRuntimeServiceError?.(clientId, otherSid, {
          notify: false,
          onlyIfQuotaFull: true,
        });
      }
      worker.cooldownUntil = null;
      worker.cooldownReason = null;
      worker.recentFailures = 0;
    }

    await this.serviceRegistry.recheck(clientId, serviceId);

    let claimedCount = 0;
    const refreshedServices = this.serviceRegistry.getServicesForClient(clientId);
    if (
      !verification && options.claimProjects !== false &&
      refreshedServices[serviceId].status === 'ready' &&
      refreshedServices[serviceId].tabId !== null
    ) {
      for (const proj of this.projectService.listProjects()) {
        const matchesService =
          proj.platform === serviceId || (serviceId === 'flow' && proj.platform === 'vids');
        if (!matchesService) continue;
        const hasCandidates = proj.segments.some(
          (s) =>
            s.status === 'needs_check' ||
            s.status === 'failed' ||
            s.status === 'pending',
        );
        if (!hasCandidates) continue;
        const claimRes = await this.deps
          .claimBrowserClipsForProject(proj.id, {
            clientIds: [clientId],
            silent: true,
          })
          .catch(() => null);
        if (claimRes) {
          claimedCount += claimRes.claimedCount;
        }
      }
    }

    this.syncWorkerState(worker);
    this.eventHub.broadcast(SSE_EVENTS.browserPoolUpdated, {
      browsers: this.getBrowsers(),
    });
    this.eventHub.broadcast(SSE_EVENTS.pipelineStatus, this.deps.getPipelineStatus());
    if (this.deps.isPipelineRunning() && !this.deps.isPipelineStopping()) {
      this.deps.triggerScheduleTick();
    }

    return {
      browser: structuredClone(worker),
      reloadedTabId,
      claimedCount,
    };
  }

  public async cleanupBrowserTabs(clientId: string): Promise<BridgeCleanupResult> {
    const client = this.wsGateway.getClient(clientId);
    if (!client) {
      throw new ServiceHttpError(404, 'BROWSER_NOT_FOUND', `Browser client not connected: ${clientId}`);
    }
    return this.wsGateway.cleanupClient(clientId, true);
  }

  public async applyCalibration(req: ApplyCalibrationRequest): Promise<StudioSettings> {
    const settings = this.projectService.getSettings();
    const durationKey = String(Math.max(1, Math.round(req.durationSec)));
    const nextCost = Math.max(0, Math.round(req.observedCost));

    let matched = false;
    const updatedSpecs = settings.modelSpecs.map((spec) => {
      if (spec.id !== req.modelId) return spec;
      matched = true;
      return {
        ...spec,
        creditCostByResolution: {
          ...spec.creditCostByResolution,
          [req.resolution]: {
            ...spec.creditCostByResolution[req.resolution],
            [durationKey]: nextCost,
          },
        },
      };
    });

    if (!matched) {
      throw new ServiceHttpError(404, 'MODEL_SPEC_NOT_FOUND', `Model spec not found: ${req.modelId}`);
    }

    const saved = await this.projectService.patchSettings({ modelSpecs: updatedSpecs });

    // Recompute pending credit estimates on projects using this model.
    for (const proj of this.projectService.listProjects()) {
      if (proj.modelId === req.modelId && proj.resolution === req.resolution) {
        let totalCredits = 0;
        const nextSegments = proj.segments.map((seg) => {
          const est = estimateGenerationCredits({
            modelId: proj.modelId,
            resolution: proj.resolution,
            durationSec: seg.targetDurationSec,
            outputsPerPrompt: proj.outputsPerPrompt,
            customSpecs: saved.modelSpecs,
          });
          totalCredits += est;
          return { ...seg, estimatedCredits: est };
        });
        await this.projectService.saveProject({
          ...proj,
          segments: nextSegments,
          estimatedTotalCredits: totalCredits,
          updatedAt: Date.now(),
        });
      }
    }

    this.syncAllWorkersAndBroadcast();
    return saved;
  }

  public getCalibrationSuggestions(): CreditCalibrationSuggestion[] {
    const settings = this.projectService.getSettings();
    return this.ledger.getCalibrationSuggestions().filter((suggestion) => {
      const currentConfigured = estimateGenerationCredits({
        modelId: suggestion.modelId,
        resolution: suggestion.resolution,
        durationSec: suggestion.durationSec,
        outputsPerPrompt: 1,
        customSpecs: settings.modelSpecs,
      });
      return Math.abs(suggestion.observedCost - currentConfigured) >= 0.5;
    });
  }

  public getBrowsers(): BrowserWorkerState[] {
    const now = Date.now();
    const list: BrowserWorkerState[] = [];
    for (const worker of this.workers.values()) {
      this.syncWorkerState(worker, now);
      list.push(structuredClone(worker));
    }
    return list.sort((a, b) => a.connectedAt - b.connectedAt);
  }

  public async getDebugState(
    options: { logLimit?: number; includeTabs?: boolean } = {},
  ): Promise<{
    timestamp: number;
    pid: number;
    extensionTarget: {
      expectedVersion: string;
      expectedBuildHash: string;
      extensionDir: string;
    };
    pipeline: PipelineRuntimeStatus;
    batchStatus: BatchWorkflowStatus;
    browsers: BrowserWorkerState[];
    tabsByClient: Record<string, unknown[]>;
    projects: VideoProject[];
    recentLogs: unknown[];
  }> {
    const rawLimit = typeof options.logLimit === 'number' && Number.isFinite(options.logLimit)
      ? Math.trunc(options.logLimit)
      : 60;
    const logLimit = Math.max(1, Math.min(200, rawLimit));
    const includeTabs = options.includeTabs !== false;
    const browsers = this.getBrowsers();
    const recentLogs = await this.persistence.listRecentLogs(logLimit).catch(() => []);
    const tabsByClient: Record<string, unknown[]> = {};

    if (includeTabs) {
      await Promise.all(
        browsers
          .filter((b) => b.online && b.supportsTabWorkers)
          .map(async (b) => {
            const tabs = await this.tabWorkerCluster.listTabs(b.clientId).catch(() => []);
            tabsByClient[b.clientId] = tabs;
          }),
      );
    }

    return {
      timestamp: Date.now(),
      pid: process.pid,
      extensionTarget: this.extensionUpdates.getTargetInfo(),
      pipeline: this.deps.getPipelineStatus(),
      batchStatus: this.deps.getBatchStatus(),
      browsers,
      tabsByClient,
      projects: this.projectService.listProjects(),
      recentLogs,
    };
  }

  public async inspectBrowserTab(params: {
    clientId: string;
    tabId?: number;
    serviceId?: 'flow' | 'vids';
    captureScreenshot?: boolean;
  }): Promise<{
    ok: true;
    clientId: string;
    tabId: number;
    capturedAt: number;
    dom: unknown;
    screenshotBase64: string | null;
  }> {
    const clientId = params.clientId.trim();
    if (!this.wsGateway.isClientConnected(clientId)) {
      throw new ServiceHttpError(404, 'BROWSER_OFFLINE', `Browser client is offline: ${clientId}`);
    }

    const worker = this.workers.get(clientId);
    let resolvedTabId: number | null =
      typeof params.tabId === 'number' && Number.isInteger(params.tabId) && params.tabId > 0
        ? params.tabId
        : params.serviceId === 'vids'
          ? (worker?.services.vids.tabId ?? null)
          : (worker?.services.flow.tabId ?? worker?.tabId ?? null);

    if (resolvedTabId === null) {
      const tabs = await this.tabWorkerCluster.listTabs(clientId).catch(() => []);
      const targetTab =
        (params.serviceId === 'vids'
          ? tabs.find((t) => /docs\.google\.com\/videos/i.test(t.url))
          : tabs.find((t) => /flow\.google\.com|labs\.google\/fx/i.test(t.url))) ??
        tabs.find((t) => t.active) ??
        tabs[0];
      resolvedTabId = targetTab?.tabId ?? null;
    }

    if (resolvedTabId === null) {
      throw new ServiceHttpError(
        404,
        'TAB_NOT_FOUND',
        `No target tab resolved for browser ${clientId}`,
      );
    }

    const READ_ONLY_FLOW_INSPECT_EXPR = `(() => {
      const isVis = (el) => {
        if (!el || !el.isConnected) return false;
        const s = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
        if (s && (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0')) return false;
        return true;
      };
      const slotNodes = Array.from(
        document.querySelectorAll('flow-base-prompt-box flow-ingredient-bar .frame-trigger'),
      );
      const ingredientBar = slotNodes.map((slot, index) => {
        const img = slot.querySelector('img');
        const btn = slot.querySelector('button');
        return {
          index,
          hasEmptyChip: Boolean(slot.querySelector('button.empty-chip')),
          hasChip: Boolean(img || slot.querySelector('flow-image-ingredient-chip')),
          buttonClass: btn ? String(btn.className || '') : null,
          ariaLabel: slot.getAttribute('aria-label') || null,
          imgSrc: img ? String(img.currentSrc || img.getAttribute('src') || '') : null,
          imgAlt: img ? img.getAttribute('alt') : null,
        };
      });
      const gridAssets = Array.from(document.querySelectorAll('flow-grid-tile-container'))
        .slice(0, 12)
        .map((tile) => {
          const img = tile.querySelector('img');
          return {
            ariaLabel: tile.getAttribute('aria-label') || null,
            hasVideo: Boolean(tile.querySelector('flow-video-tile, video')),
            imgSrc: img ? String(img.currentSrc || img.getAttribute('src') || '') : null,
            textSnippet: String(tile.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
          };
        });
      const errorTiles = Array.from(document.querySelectorAll('flow-error-tile'))
        .slice(0, 10)
        .map((el) => String(el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 200));
      const visibleDialogs = Array.from(
        document.querySelectorAll('mat-dialog-container, [role="dialog"], .cdk-overlay-pane'),
      )
        .filter((el) => isVis(el))
        .slice(0, 8)
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          className: String(el.className || '').slice(0, 140),
          textSnippet: String(el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 300),
          buttons: Array.from(el.querySelectorAll('button, [role="button"]'))
            .filter((b) => isVis(b))
            .slice(0, 12)
            .map((b) =>
              String(b.textContent || b.getAttribute('aria-label') || '')
                .replace(/\\s+/g, ' ')
                .trim()
                .slice(0, 60),
            )
            .filter(Boolean),
        }));
      const textbox = document.querySelector(
        'flow-base-prompt-box [role="textbox"], flow-base-prompt-box textarea, [role="textbox"][contenteditable="true"]',
      );
      const submitBtn = document.querySelector('flow-base-prompt-box button.generate-icon-button');
      return {
        url: location.href,
        title: document.title,
        readyState: document.readyState,
        hidden: Boolean(document.hidden),
        visibilityState: document.visibilityState,
        viewport: {
          innerWidth: typeof window !== 'undefined' ? window.innerWidth : 0,
          innerHeight: typeof window !== 'undefined' ? window.innerHeight : 0,
        },
        ingredientBar,
        gridAssets,
        videoTilesCount: document.querySelectorAll('flow-video-tile').length,
        errorTiles,
        visibleDialogs,
        promptTextSnippet: textbox
          ? String(textbox.textContent || textbox.value || '').replace(/\\s+/g, ' ').trim().slice(0, 180)
          : null,
        submitButton: submitBtn
          ? {
              exists: true,
              disabled: Boolean(submitBtn.disabled || submitBtn.getAttribute('aria-disabled') === 'true'),
              ariaLabel: submitBtn.getAttribute('aria-label') || null,
              text: String(submitBtn.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60),
            }
          : { exists: false, disabled: true, ariaLabel: null, text: null },
      };
    })()`;

    const READ_ONLY_VIDS_INSPECT_EXPR = `(() => {
      const clean = (val, max = 160) =>
        String(val || '').replace(/\\s+/g, ' ').trim().slice(0, max);
      const rectOf = (el) => {
        if (!el || typeof el.getBoundingClientRect !== 'function') return null;
        const r = el.getBoundingClientRect();
        return {
          x: Math.round(r.left),
          y: Math.round(r.top),
          width: Math.round(r.width),
          height: Math.round(r.height),
        };
      };
      const isVis = (el) => {
        if (!el || !el.isConnected) return false;
        const s = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
        if (s && (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0')) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const describeEl = (el) => {
        if (!el) return null;
        const attrs = {};
        if (el.attributes) {
          for (const attr of Array.from(el.attributes)) {
            if (
              attr.name === 'jsname' ||
              attr.name === 'jscontroller' ||
              attr.name === 'data-tooltip' ||
              attr.name.startsWith('data-') ||
              attr.name.startsWith('aria-')
            ) {
              attrs[attr.name] = String(attr.value || '').slice(0, 120);
            }
          }
        }
        return {
          tag: el.tagName.toLowerCase(),
          id: el.id || null,
          className: clean(typeof el.className === 'string' ? el.className : '', 220) || null,
          role: el.getAttribute('role') || null,
          type: el.getAttribute('type') || null,
          ariaLabel: el.getAttribute('aria-label') || null,
          disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
          visible: isVis(el),
          rect: rectOf(el),
          text: clean(el.textContent, 140) || null,
          attrs,
        };
      };

      const sidebarSelectors = [
        '.appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarSidebarContent',
        '.appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarWideSideSheet',
        '.collapsiblePromptBoxContainerWithTabs',
        '[class*="Videogensidebar" i]',
        '[class*="videogen" i]',
        '[role="complementary"]',
      ];
      const sidebarMatches = [];
      const seenSidebar = new Set();
      for (const sel of sidebarSelectors) {
        for (const el of Array.from(document.querySelectorAll(sel))) {
          if (seenSidebar.has(el)) continue;
          seenSidebar.add(el);
          sidebarMatches.push({
            matchedSelector: sel,
            ...describeEl(el),
          });
        }
      }
      const primarySidebar =
        document.querySelector(
          '.appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarSidebarContent, .appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarWideSideSheet',
        ) ||
        document.querySelector('.collapsiblePromptBoxContainerWithTabs') ||
        (() => {
          const anchor = document.querySelector(
            'button.collapsiblePromptBoxTabButton, button.collapsiblePromptBoxGenerateButton, div.promptTextAreaPromptRichTextInputInternal[contenteditable="true"]',
          );
          return anchor ? anchor.closest('[role="complementary"], aside, [class*="Sidebar" i], [class*="SideSheet" i]') || anchor.parentElement : null;
        })();
      const sidebarOpen = Boolean(
        primarySidebar && primarySidebar.getBoundingClientRect().width > 100 && isVis(primarySidebar),
      );

      const sidebarOpenTriggers = Array.from(
        document.querySelectorAll(
          '#content-library-rail-video-generation-element, [id*="video-generation" i], [aria-label*="AI video" i], [aria-label*="AI 视频"], [aria-label*="AI 影片"], [aria-label*="Veo" i], [data-tooltip*="AI video" i], [data-tooltip*="AI 视频"], [data-tooltip*="AI 影片"]',
        ),
      )
        .slice(0, 12)
        .map((el) => describeEl(el));

      const tabs = Array.from(
        document.querySelectorAll('button.collapsiblePromptBoxTabButton, [role="tab"]'),
      )
        .slice(0, 16)
        .map((el) => describeEl(el));

      const promptBoxContainer = document.querySelector('.collapsiblePromptBoxContainerWithTabs');
      const promptBoxExpansionToggle = document.querySelector('button.collapsiblePromptBoxToggleExpansionButton');

      const sidebarInteractiveElements = primarySidebar
        ? Array.from(
            primarySidebar.querySelectorAll(
              'button, [role="button"], [role="radio"], [role="combobox"], [role="listbox"], [role="option"], [role="slider"], input, select, textarea',
            ),
          )
            .filter((el) => isVis(el) || el.tagName === 'INPUT')
            .slice(0, 80)
            .map((el) => describeEl(el))
        : [];

      const promptInputs = Array.from(
        document.querySelectorAll(
          'div.promptTextAreaPromptRichTextInputInternal[contenteditable="true"], [jsname="ZeIRi"][role="textbox"], [contenteditable="true"][role="textbox"], [role="textbox"], textarea',
        ),
      )
        .slice(0, 10)
        .map((el) => ({
          ...describeEl(el),
          contentEditable: el.getAttribute('contenteditable') || null,
          ariaPlaceholder: el.getAttribute('aria-placeholder') || null,
          placeholder: el.getAttribute('placeholder') || null,
          valueSnippet: clean(el.textContent || el.value || '', 180) || null,
        }));

      const fileInputs = Array.from(document.querySelectorAll('input[type="file"]'))
        .slice(0, 12)
        .map((el) => ({
          ...describeEl(el),
          accept: el.getAttribute('accept') || null,
          multiple: Boolean(el.multiple),
          parentClass: clean(el.parentElement?.className || '', 180) || null,
          parentAriaLabel: el.parentElement?.getAttribute('aria-label') || null,
        }));

      const mediaControls = Array.from(
        document.querySelectorAll(
          '[class*="removeInputButton" i], [class*="inputPreviewItem" i], [class*="FileInputs" i], [class*="StashPopover" i], [class*="Media" i], button[aria-label*="素材"], button[aria-label*="图片"], button[aria-label*="圖片"], button[aria-label*="image" i], button[aria-label*="frame" i], button[aria-label*="Add" i], button[aria-label*="Upload" i], button[aria-label*="上传"], button[aria-label*="上傳"], button[aria-label*="Remove" i], button[aria-label*="移除"]',
        ),
      )
        .slice(0, 30)
        .map((el) => describeEl(el));

      const sidebarImages = primarySidebar
        ? Array.from(primarySidebar.querySelectorAll('img'))
            .slice(0, 20)
            .map((img) => ({
              alt: img.getAttribute('alt') || null,
              className: clean(img.className, 140) || null,
              srcSnippet: clean(img.currentSrc || img.getAttribute('src') || '', 160) || null,
              visible: isVis(img),
              rect: rectOf(img),
            }))
        : [];

      const settingsPills = Array.from(
        document.querySelectorAll(
          'button.appsDocsAiGenerativeaiVideoUiSidebarWizVideogencreationviewMenubuttonsMenubuttonGenerationSettingsButton, button[aria-label*="Generation settings" i], button[aria-label*="生成设置"], button[aria-label*="生成設定"], button[aria-label*="setting" i], button[aria-label*="设置"], button[aria-label*="設定"]',
        ),
      )
        .slice(0, 12)
        .map((el) => describeEl(el));

      const settingsPillTextMatches = primarySidebar
        ? Array.from(primarySidebar.querySelectorAll('button, [role="button"]'))
            .filter((el) => isVis(el) && /(Omni|Veo|720p|1080p|16:9|9:16|秒|sec)/i.test(String(el.textContent || '')))
            .slice(0, 12)
            .map((el) => describeEl(el))
        : [];

      const settingsPopovers = Array.from(
        document.querySelectorAll(
          '.appsDocsAiGenerativeaiVideoUiSidebarWizVideogencreationviewMenubuttonsMenubuttonPopoverContainer, [role="radiogroup"], input[type="range"], [role="slider"], .flixStashPopoverCard, .flixStashPopoverPopover',
        ),
      )
        .slice(0, 16)
        .map((el) => ({
          ...describeEl(el),
          value: el.value !== undefined ? String(el.value) : null,
          min: el.getAttribute('min') || el.getAttribute('aria-valuemin') || null,
          max: el.getAttribute('max') || el.getAttribute('aria-valuemax') || null,
          ariaValueNow: el.getAttribute('aria-valuenow') || null,
          ariaValueText: el.getAttribute('aria-valuetext') || null,
        }));

      const submitBtn = document.querySelector('button.collapsiblePromptBoxGenerateButton');
      const promptRoot = promptBoxContainer || primarySidebar || document;
      const submitCandidates = Array.from(promptRoot.querySelectorAll('button, [role="button"]'))
        .filter((el) => {
          const txt = String(el.textContent || '');
          const lbl = String(el.getAttribute('aria-label') || '');
          const cls = String(el.className || '');
          return (
            cls.includes('GenerateButton') ||
            /(arrow_upward|Generate|生成|Submit|发送|送出)/i.test(txt) ||
            /(Generate|生成|Submit|创建|建立)/i.test(lbl)
          );
        })
        .slice(0, 10)
        .map((el) => describeEl(el));

      const failedCards = Array.from(
        document.querySelectorAll(
          '.appsDocsAiGenerativeaiVideoUiSidebarWizFailedvideogenerationthumbnailContainer, [class*="Failedvideogeneration" i]',
        ),
      )
        .slice(0, 12)
        .map((el) => describeEl(el));

      const alertsAndBanners = Array.from(
        document.querySelectorAll(
          '[role="alert"], .docs-gm-snackbar, .appsDocsAiGenerativeaiVideoUiSidebarWizQuotaBanner, [class*="QuotaBanner" i], [class*="snackbar" i]',
        ),
      )
        .slice(0, 16)
        .map((el) => describeEl(el));

      const generationCards = Array.from(
        document.querySelectorAll(
          '[data-generation-id], .appsDocsAiGenerativeaiVideoUiSidebarWizSuccessfulvideogenerationthumbnailVideoGenerationThumbnailWithPromptContainer, [class*="VideoGenerationThumbnail" i]',
        ),
      )
        .slice(0, 20)
        .map((el) => {
          const vids = Array.from(el.querySelectorAll('video')).map((v) => ({
            src: v.currentSrc || v.getAttribute('src') || null,
            poster: v.getAttribute('poster') || null,
          }));
          return {
            generationId: el.getAttribute('data-generation-id') || null,
            ...describeEl(el),
            videos: vids,
          };
        });

      const videos = Array.from(document.querySelectorAll('video'))
        .slice(0, 20)
        .map((v) => ({
          ...describeEl(v),
          src: v.getAttribute('src') || null,
          currentSrc: v.currentSrc || null,
          poster: v.getAttribute('poster') || null,
          readyState: v.readyState,
          duration: Number.isFinite(v.duration) ? v.duration : null,
          generationId: v.closest('[data-generation-id]')?.getAttribute('data-generation-id') || null,
          parentClassName: clean(v.parentElement?.className || '', 160) || null,
        }));

      const visibleDialogs = Array.from(
        document.querySelectorAll(
          '[role="dialog"], mat-dialog-container, .cdk-overlay-pane, .modal-dialog, .docs-dialog, .flixStashPopoverPopover, .flixStashPopoverCard',
        ),
      )
        .filter((el) => isVis(el))
        .slice(0, 10)
        .map((el) => ({
          ...describeEl(el),
          textSnippet: clean(el.textContent, 300),
          buttons: Array.from(el.querySelectorAll('button, [role="button"]'))
            .filter((b) => isVis(b))
            .slice(0, 16)
            .map((b) => describeEl(b)),
        }));

      return {
        serviceId: 'vids',
        url: location.href,
        title: document.title,
        readyState: document.readyState,
        hidden: Boolean(document.hidden),
        visibilityState: document.visibilityState,
        inEditor: /\\/videos\\/d\\/[^/?#]+/i.test(String(location.pathname || '')),
        viewport: {
          innerWidth: typeof window !== 'undefined' ? window.innerWidth : 0,
          innerHeight: typeof window !== 'undefined' ? window.innerHeight : 0,
        },
        sidebarOpen,
        sidebarMatches: sidebarMatches.slice(0, 12),
        sidebarOpenTriggers,
        promptBoxExpanded: promptBoxContainer
          ? promptBoxContainer.classList.contains('collapsiblePromptBoxContainerWithTabsExpanded')
          : null,
        promptBoxExpansionToggle: describeEl(promptBoxExpansionToggle),
        tabs,
        sidebarInteractiveElements,
        promptInputs,
        fileInputs,
        mediaControls,
        sidebarImages,
        settingsPills,
        settingsPillTextMatches,
        settingsPopovers,
        submitButton: submitBtn ? { exists: true, ...describeEl(submitBtn) } : { exists: false },
        submitCandidates,
        failedCards,
        alertsAndBanners,
        generationCards,
        videos,
        visibleDialogs,
      };
    })()`;

    const inspectExpr =
      params.serviceId === 'vids' ? READ_ONLY_VIDS_INSPECT_EXPR : READ_ONLY_FLOW_INSPECT_EXPR;

    const relay = new CdpSessionRelay(this.wsGateway, clientId, resolvedTabId, {
      defaultTimeoutMs: 12_000,
    });
    return relay.withAttached(async (session) => {
      const dom = await session.evaluate(inspectExpr, {
        awaitPromise: false,
        returnByValue: true,
        timeoutMs: 10_000,
      });
      let screenshotBase64: string | null = null;
      if (params.captureScreenshot) {
        const shot = await session
          .send<{ data?: string }>('Page.captureScreenshot', { format: 'png' }, 8_000)
          .catch(() => null);
        if (shot && typeof shot.data === 'string' && shot.data.length > 0) {
          screenshotBase64 = shot.data;
        }
      }
      return {
        ok: true,
        clientId,
        tabId: resolvedTabId,
        capturedAt: Date.now(),
        dom,
        screenshotBase64,
      };
    });
  }
}
