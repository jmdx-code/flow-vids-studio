import { quotaReview } from '../../shared/browser-prompts.js';
import {
  FlowModelIdSchema,
  FlowPlanTierSchema,
  VideoResolutionSchema,
  isRetiredFlowModelId,
  type FlowModelId,
  type FlowPlanTier,
  type PlatformId,
  type VideoResolution,
} from '../../shared/platform-models.js';
import {
  createDefaultBrowserServices,
  createIdleBrowserServiceState,
  FlowProbedModelInfoSchema,
  type BrowserServiceErrorCode,
  type BrowserServicesMap,
  type BrowserServiceState,
  type FlowProbedModelInfo,
} from '../../shared/types.js';
import type { PersistenceClient } from '../persistence/persistence-client.js';
import { TabWorkerError, type TabWorkerCluster } from './tab-worker-cluster.js';
import { WAIT_FOR_ONLINE_GRACE_MS, type ExtensionTabSummary } from './ws-gateway.js';

export const SERVICE_MATCH_PREFIXES: Readonly<Record<PlatformId, readonly string[]>> = {
  flow: [
    'https://flow.google.com/project/',
    'https://labs.google/fx/tools/flow/project/',
    'https://flow.google.com/',
    'https://labs.google/fx/tools/flow',
    'https://labs.google/fx/',
    'https://labs.google/flow',
  ],
  vids: [
    'https://docs.google.com/videos/d/',
    'https://docs.google.com/videos',
  ],
};

export const SERVICE_ENTRY_URL: Readonly<Record<PlatformId, string>> = {
  flow: 'https://labs.google/fx/tools/flow',
  vids: 'https://docs.google.com/videos/create',
};

export const SERVICE_WORKER_KEY: Readonly<Record<PlatformId, string>> = {
  flow: 'studio--flow',
  vids: 'studio--vids',
};

const ERROR_MESSAGES: Partial<Record<BrowserServiceErrorCode, string>> = {
  BROWSER_OFFLINE: '浏览器已离线，请确认浏览器与扩展保持开启',
  CAPABILITY_MISSING: '扩展未升级到集群工作器版本，请在浏览器扩展管理页刷新扩展',
  LOGIN_REQUIRED: 'Google 账号未登录，请在浏览器窗口完成登录后点“重试”',
  VERIFICATION_REQUIRED: '触发安全验证，请先在浏览器中处理，再复检服务状态',
  QUOTA_FULL: '当前服务配额受限，请查看页面提示或稍后复检',
  TAB_CLOSED: '平台标签页已被关闭，请勾选或点击“重试”重新打开',
  WORKER_TIMEOUT: '页面加载或检测超时，请点击“重试”',
  TRANSPORT_ERROR: '浏览器通信中断，请点击“重试”',
  UNVERIFIED: '服务状态尚未验证，请点击“重试”',
};

interface InternalServiceEntry {
  clientId: string;
  serviceId: PlatformId;
  enabled: boolean;
  status: BrowserServiceState['status'];
  tabId: number | null;
  ownedTab: boolean;
  url: string;
  email: string | null;
  creditsBalance: number | null;
  errorCode: BrowserServiceErrorCode | null;
  message: string | null;
  planTier: FlowPlanTier;
  activeModelId: FlowModelId | null;
  activeModelLabel: string | null;
  activeModelCost: number | null;
  hasDurationControl: boolean | null;
  activeDurationSec: number | null;
  activeResolution: VideoResolution | null;
  probedModels: FlowProbedModelInfo[];
  cooldownUntil: number | null;
  cooldownReason: string | null;
  updatedAt: number;
}

export interface FlowModelPolicy {
  primaryModelId: FlowModelId;
  fallbackModelId: FlowModelId | null;
  locked?: boolean;
  ultraLockUnlimited?: boolean;
  requireZeroCredits?: boolean;
}

export interface FlowModelsProbedEvent {
  clientId: string;
  planTier: FlowPlanTier;
  activeModelId: FlowModelId | null;
  activeModelLabel: string | null;
  activeModelCost: number | null;
  activeDurations: number[];
  hasDurationControl?: boolean | null;
  activeDurationSec?: number | null;
  activeResolution?: VideoResolution | null;
  probedModels: FlowProbedModelInfo[];
}

export interface ServiceProbeOutcome {
  state: BrowserServiceState;
  email: string | null;
  creditsBalance: number | null;
}

export interface BrowserServiceRegistryDeps {
  readonly persistence: PersistenceClient;
  readonly tabWorkerCluster: TabWorkerCluster;
  readonly reconnectGraceMs?: number;
  readonly getFlowModelPolicy?: (
    clientId?: string,
    ctx?: {
      flowModelLock: FlowModelId | null;
      planTier: FlowPlanTier;
      probedModels: ReadonlyArray<FlowProbedModelInfo>;
    },
  ) => FlowModelPolicy;
  readonly onFlowModelsProbed?: (params: FlowModelsProbedEvent) => void;
  readonly onAccountCreditsUpdated?: (params: {
    clientId: string;
    serviceId: PlatformId;
    email: string | null;
    creditsBalance: number | null;
  }) => void;
  readonly onChange?: (reason?: string) => void;
}

const keyOf = (clientId: string, serviceId: PlatformId): string => `${clientId}::${serviceId}`;

function parseFlowModelIdSafe(raw: unknown): FlowModelId | null {
  const parsed = FlowModelIdSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function parseFlowPlanTierSafe(raw: unknown): FlowPlanTier {
  const parsed = FlowPlanTierSchema.safeParse(raw);
  return parsed.success ? parsed.data : 'unknown';
}

function parseVideoResolutionSafe(raw: unknown): VideoResolution | null {
  const parsed = VideoResolutionSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function parseDurationSecSafe(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 3 && raw <= 15 ? raw : null;
}

function parseProbedModelsSafe(raw: unknown): FlowProbedModelInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: FlowProbedModelInfo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const parsed = FlowProbedModelInfoSchema.safeParse({
      id: parseFlowModelIdSafe(rec['id']),
      label: typeof rec['label'] === 'string' && rec['label'].trim() ? rec['label'].trim() : 'Unknown',
      available: rec['available'] !== false,
      creditCost:
        typeof rec['creditCost'] === 'number' && Number.isFinite(rec['creditCost']) && rec['creditCost'] >= 0
          ? rec['creditCost']
          : null,
      creditCostText: typeof rec['creditCostText'] === 'string' ? rec['creditCostText'] : null,
      supportedDurations: Array.isArray(rec['supportedDurations'])
        ? rec['supportedDurations'].filter((d): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 3 && d <= 15)
        : undefined,
      hasDurationControl:
        typeof rec['hasDurationControl'] === 'boolean' ? rec['hasDurationControl'] : undefined,
      isSelected: typeof rec['isSelected'] === 'boolean' ? rec['isSelected'] : undefined,
      isUnlimited: typeof rec['isUnlimited'] === 'boolean' ? rec['isUnlimited'] : undefined,
    });
    if (parsed.success) {
      out.push(parsed.data);
    }
  }
  return out;
}

function cloneEntry(entry: InternalServiceEntry): BrowserServiceState {
  return {
    serviceId: entry.serviceId,
    enabled: entry.enabled,
    status: entry.status,
    tabId: entry.tabId,
    ownedTab: entry.ownedTab,
    url: entry.url,
    email: entry.email,
    creditsBalance: entry.creditsBalance,
    errorCode: entry.errorCode,
    message: entry.message,
    planTier: entry.planTier,
    activeModelId: entry.activeModelId,
    activeModelLabel: entry.activeModelLabel,
    activeModelCost: entry.activeModelCost,
    hasDurationControl: entry.hasDurationControl,
    activeDurationSec: entry.activeDurationSec,
    activeResolution: entry.activeResolution,
    probedModels: entry.probedModels.map((m) => ({
      ...m,
      ...(m.supportedDurations ? { supportedDurations: [...m.supportedDurations] } : {}),
    })),
    cooldownUntil: entry.cooldownUntil,
    cooldownReason: entry.cooldownReason,
    updatedAt: entry.updatedAt,
  };
}

function makeErrorEntry(
  clientId: string,
  serviceId: PlatformId,
  code: BrowserServiceErrorCode,
  message?: string,
  prev?: Partial<InternalServiceEntry>,
): InternalServiceEntry {
  return {
    clientId,
    serviceId,
    enabled: true,
    status: 'error',
    tabId: prev?.tabId ?? null,
    ownedTab: prev?.ownedTab ?? false,
    url: prev?.url ?? '',
    email: prev?.email ?? null,
    creditsBalance: prev?.creditsBalance ?? null,
    errorCode: code,
    message: message ?? ERROR_MESSAGES[code] ?? '服务校验失败',
    planTier: prev?.planTier ?? 'unknown',
    activeModelId: prev?.activeModelId ?? null,
    activeModelLabel: prev?.activeModelLabel ?? null,
    activeModelCost: prev?.activeModelCost ?? null,
    hasDurationControl: prev?.hasDurationControl ?? null,
    activeDurationSec: prev?.activeDurationSec ?? null,
    activeResolution: prev?.activeResolution ?? null,
    probedModels: prev?.probedModels ? prev.probedModels.map((m) => ({ ...m })) : [],
    cooldownUntil: prev?.cooldownUntil ?? null,
    cooldownReason: prev?.cooldownReason ?? null,
    updatedAt: Date.now(),
  };
}

function evaluateObservedTab(
  clientId: string,
  serviceId: PlatformId,
  tab: ExtensionTabSummary,
  prev: InternalServiceEntry,
): InternalServiceEntry {
  const u = tab.url.toLowerCase();
  const t = tab.title.toLowerCase();
  if (
    /\/sorry\/index|recaptcha|\/checkpoint|\/challenge\//i.test(u) ||
    /verify you are human|unusual activity|unusual traffic|异常活动/i.test(t)
  ) {
    return makeErrorEntry(clientId, serviceId, 'VERIFICATION_REQUIRED', undefined, {
      tabId: tab.tabId,
      ownedTab: prev.ownedTab,
      url: tab.url,
      email: prev.email,
      creditsBalance: prev.creditsBalance,
      activeModelId: prev.activeModelId,
      activeModelLabel: prev.activeModelLabel,
      activeModelCost: prev.activeModelCost,
      probedModels: prev.probedModels,
    });
  }
  if (/accounts\.google\.com\/(?:v3\/)?(?:signin|servicelogin|interactivelogin|chooser)/i.test(u)) {
    return makeErrorEntry(clientId, serviceId, 'LOGIN_REQUIRED', undefined, {
      tabId: tab.tabId,
      ownedTab: prev.ownedTab,
      url: tab.url,
      email: prev.email,
      creditsBalance: prev.creditsBalance,
      activeModelId: prev.activeModelId,
      activeModelLabel: prev.activeModelLabel,
      activeModelCost: prev.activeModelCost,
      probedModels: prev.probedModels,
    });
  }
  return {
    clientId,
    serviceId,
    enabled: true,
    status: 'ready',
    tabId: tab.tabId,
    ownedTab: prev.ownedTab,
    url: tab.url,
    email: prev.email,
    creditsBalance: prev.creditsBalance,
    errorCode: null,
    message: null,
    planTier: prev.planTier,
    activeModelId: prev.activeModelId,
    activeModelLabel: prev.activeModelLabel,
    activeModelCost: prev.activeModelCost,
    hasDurationControl: prev.hasDurationControl,
    activeDurationSec: prev.activeDurationSec,
    activeResolution: prev.activeResolution,
    probedModels: prev.probedModels,
    cooldownUntil: null,
    cooldownReason: null,
    updatedAt: Date.now(),
  };
}

/**
 * Kubernetes-style declarative service registry + reconciliation loop:
 * - Persists user desired `enabled` flags & browser aliases in SQLite
 * - Never persists `ready` across restarts (Carrier Honesty)
 * - Uses Monotonic Sequence Guard + AbortController superseding on toggle/recheck
 * - Enforces Ownership Etiquette: closes a tab on uncheck ONLY if `ownedTab === true`
 * - Runs lightweight passive reconciliation against live `tabs`
 */
export class BrowserServiceRegistry {
  private readonly persistence: PersistenceClient;
  private readonly cluster: TabWorkerCluster;
  private readonly reconnectGraceMs: number;
  private readonly getFlowModelPolicy?: BrowserServiceRegistryDeps['getFlowModelPolicy'];
  private readonly onFlowModelsProbed?: BrowserServiceRegistryDeps['onFlowModelsProbed'];
  private readonly onAccountCreditsUpdated?: BrowserServiceRegistryDeps['onAccountCreditsUpdated'];
  private readonly onChange?: BrowserServiceRegistryDeps['onChange'];

  private readonly entries = new Map<string, InternalServiceEntry>();
  private readonly aliases = new Map<string, string>();
  private readonly modelLocks = new Map<string, FlowModelId>();
  private readonly ops = new Map<
    string,
    { seq: number; ctrl: AbortController; promise?: Promise<BrowserServiceState> }
  >();
  private readonly lastOnlineAtByClient = new Map<string, number>();
  private readonly offlineGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly quotaTimer: ReturnType<typeof setInterval>;
  private readonly creditReads = new WeakMap<InternalServiceEntry, Promise<ServiceProbeOutcome>>();
  private opSeq = 0;
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  constructor(deps: BrowserServiceRegistryDeps) {
    this.persistence = deps.persistence;
    this.cluster = deps.tabWorkerCluster;
    this.reconnectGraceMs = Math.max(0, deps.reconnectGraceMs ?? WAIT_FOR_ONLINE_GRACE_MS);
    this.getFlowModelPolicy = deps.getFlowModelPolicy;
    this.onFlowModelsProbed = deps.onFlowModelsProbed;
    this.onAccountCreditsUpdated = deps.onAccountCreditsUpdated;
    this.onChange = deps.onChange;
    this.quotaTimer = setInterval(() => {
      for (const entry of this.entries.values()) {
        if (entry.errorCode === 'QUOTA_FULL') this.recheckExpiredQuota(entry.clientId, entry.serviceId);
      }
    }, 20_000);
    this.quotaTimer.unref?.();
  }

  public recheckExpiredQuota(clientId: string, serviceId: PlatformId): void {
    const k = keyOf(clientId, serviceId);
    const entry = this.entries.get(k);
    if (!entry?.enabled || entry.status !== 'error' || entry.errorCode !== 'QUOTA_FULL' ||
        entry.cooldownUntil == null || entry.cooldownUntil > Date.now() || this.ops.has(k) ||
        !this.cluster.getConnectedClient(clientId)) return;
    // Stay unavailable until the page actually confirms that this service works.
    this.entries.set(k, { ...entry, status: 'starting', message: '正在复检配额', updatedAt: Date.now() });
    void this.toggle(clientId, serviceId, true, {
      openIfMissing: false, persistPref: false, allowProbeReload: false,
    }).catch(() => {
      const latest = this.entries.get(k);
      if (latest?.status === 'starting' && !this.ops.has(k)) {
        this.entries.set(k, { ...entry, cooldownUntil: Date.now() + 60_000, message: '配额复检失败，稍后再查' });
      }
    });
  }

  public dispose(): void {
    clearInterval(this.quotaTimer);
    for (const timer of this.offlineGraceTimers.values()) {
      clearTimeout(timer);
    }
    this.offlineGraceTimers.clear();
    for (const op of this.ops.values()) {
      op.ctrl.abort('DISPOSED');
    }
    this.ops.clear();
  }

  private markClientSeenOnline(clientId: string): void {
    this.lastOnlineAtByClient.set(clientId, Date.now());
    const pendingTimer = this.offlineGraceTimers.get(clientId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.offlineGraceTimers.delete(clientId);
    }
  }

  private async waitForClientOnlineDuringGrace(
    clientId: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (this.cluster.getConnectedClient(clientId)) {
      this.markClientSeenOnline(clientId);
      return true;
    }
    if (this.reconnectGraceMs <= 0) return false;
    const lastOnline = this.lastOnlineAtByClient.get(clientId);
    if (lastOnline === undefined) return false;
    const remainingMs = this.reconnectGraceMs - (Date.now() - lastOnline);
    if (remainingMs <= 0) return false;

    const gwMaybe = (this.cluster as unknown as {
      wsGateway?: { waitForClientOnline?: (id: string, ms: number) => Promise<boolean> };
    }).wsGateway;
    if (typeof gwMaybe?.waitForClientOnline === 'function') {
      const deadline = Date.now() + remainingMs;
      while (!signal.aborted && Date.now() < deadline) {
        const chunkMs = Math.min(250, Math.max(10, deadline - Date.now()));
        const cameOnline = await gwMaybe.waitForClientOnline(clientId, chunkMs);
        if (cameOnline && this.cluster.getConnectedClient(clientId)) {
          this.markClientSeenOnline(clientId);
          return true;
        }
      }
      return Boolean(this.cluster.getConnectedClient(clientId));
    }

    const deadline = Date.now() + remainingMs;
    while (!signal.aborted && Date.now() < deadline) {
      if (this.cluster.getConnectedClient(clientId)) {
        this.markClientSeenOnline(clientId);
        return true;
      }
      await new Promise((r) => setTimeout(r, Math.min(100, Math.max(10, deadline - Date.now()))));
    }
    if (this.cluster.getConnectedClient(clientId)) {
      this.markClientSeenOnline(clientId);
      return true;
    }
    return false;
  }

  public async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const [prefs, aliasRows, lockRows] = await Promise.all([
        this.persistence.listBrowserServicePrefs().catch(() => []),
        this.persistence.listBrowserAliases().catch(() => []),
        typeof this.persistence.listBrowserModelLocks === 'function'
          ? this.persistence.listBrowserModelLocks().catch(() => [])
          : Promise.resolve([]),
      ]);

      for (const pref of prefs) {
        const k = keyOf(pref.clientId, pref.serviceId);
        if (!this.entries.has(k)) {
          this.entries.set(k, {
            ...createIdleBrowserServiceState(pref.serviceId, pref.enabled),
            hasDurationControl: null,
            activeDurationSec: null,
            activeResolution: null,
            cooldownUntil: null,
            cooldownReason: null,
            clientId: pref.clientId,
          });
        }
      }
      for (const row of aliasRows) {
        this.aliases.set(row.clientId, row.alias);
      }
      for (const row of lockRows) {
        if (row.modelId && !isRetiredFlowModelId(row.modelId)) {
          this.modelLocks.set(row.clientId, row.modelId);
        }
      }
      this.initialized = true;
    })();

    return this.initPromise;
  }

  public getAlias(clientId: string): string {
    return this.aliases.get(clientId) ?? '';
  }

  public async setAlias(clientId: string, alias: string): Promise<string> {
    await this.initialize();
    const clean = alias.trim().slice(0, 64);
    if (clean) {
      this.aliases.set(clientId, clean);
    } else {
      this.aliases.delete(clientId);
    }
    await this.persistence.setBrowserAlias(clientId, clean);
    this.onChange?.('browser-alias');
    return clean;
  }

  public getFlowModelLock(clientId: string): FlowModelId | null {
    const lock = this.modelLocks.get(clientId) ?? null;
    return lock && !isRetiredFlowModelId(lock) ? lock : null;
  }

  public async setFlowModelLock(
    clientId: string,
    modelId: FlowModelId | null,
  ): Promise<FlowModelId | null> {
    await this.initialize();
    const clean =
      typeof modelId === 'string' && modelId.trim().length > 0 ? modelId.trim() : null;
    if (clean !== null) {
      if (isRetiredFlowModelId(clean)) {
        throw new Error(`RETIRED_FLOW_MODEL_ID:${clean}`);
      }
      const parsed = FlowModelIdSchema.parse(clean);
      this.modelLocks.set(clientId, parsed);
      if (typeof this.persistence.setBrowserModelLock === 'function') {
        await this.persistence.setBrowserModelLock(clientId, parsed);
      }
      this.onChange?.('browser-model-lock');
      return parsed;
    }
    this.modelLocks.delete(clientId);
    if (typeof this.persistence.setBrowserModelLock === 'function') {
      await this.persistence.setBrowserModelLock(clientId, null);
    }
    this.onChange?.('browser-model-lock');
    return null;
  }

  private resolvePolicyForClient(clientId: string): FlowModelPolicy | undefined {
    if (!this.getFlowModelPolicy) return undefined;
    const flowEntry = this.entries.get(keyOf(clientId, 'flow'));
    return this.getFlowModelPolicy(clientId, {
      flowModelLock: this.getFlowModelLock(clientId),
      planTier: flowEntry?.planTier ?? 'unknown',
      probedModels: flowEntry?.probedModels ?? [],
    });
  }

  public getServicesForClient(clientId: string): BrowserServicesMap {
    const base = createDefaultBrowserServices();
    const flowEntry = this.entries.get(keyOf(clientId, 'flow'));
    const vidsEntry = this.entries.get(keyOf(clientId, 'vids'));
    return {
      flow: flowEntry ? cloneEntry(flowEntry) : base.flow,
      vids: vidsEntry ? cloneEntry(vidsEntry) : base.vids,
    };
  }

  public async onClientConnected(clientId: string): Promise<void> {
    await this.initialize();
    this.markClientSeenOnline(clientId);
    if (!this.cluster.isSupported(clientId)) return;

    const services: PlatformId[] = ['flow', 'vids'];
    for (const serviceId of services) {
      const entry = this.entries.get(keyOf(clientId, serviceId));
      // Reconnecting the extension is not a user request to retry verification.
      if (entry?.enabled && entry.errorCode !== 'VERIFICATION_REQUIRED') {
        void this.verifyExistingOrEnsure(clientId, serviceId, true).catch(() => undefined);
      }
    }
  }

  private async verifyExistingOrEnsure(
    clientId: string,
    serviceId: PlatformId,
    openIfMissing: boolean,
  ): Promise<void> {
    const k = keyOf(clientId, serviceId);
    if (this.ops.has(k)) return;
    await this.toggle(clientId, serviceId, true, { openIfMissing, persistPref: false });
  }

  private async verifyService(
    clientId: string,
    serviceId: PlatformId,
    signal: AbortSignal,
    opts: { openIfMissing: boolean; prevOwnedTab: boolean; prevTabId: number | null; allowProbeReload?: boolean },
  ): Promise<InternalServiceEntry> {
    if (!this.cluster.getConnectedClient(clientId)) {
      const reconnected = await this.waitForClientOnlineDuringGrace(clientId, signal);
      if (!reconnected) {
        return makeErrorEntry(clientId, serviceId, 'BROWSER_OFFLINE');
      }
    } else {
      this.markClientSeenOnline(clientId);
    }

    let ensuredTabId: number | null = opts.prevTabId;
    let ensuredOwnedTab = opts.prevOwnedTab;
    let ensuredUrl: string | undefined;

    try {
      const ensureHealthyHandle = async (openIfMissing: boolean) =>
        this.cluster.ensure(
          {
            clientId,
            workerKey: SERVICE_WORKER_KEY[serviceId],
            url: SERVICE_ENTRY_URL[serviceId],
            matchUrlPrefixes: SERVICE_MATCH_PREFIXES[serviceId],
            reuseExisting: true,
            openIfMissing,
            preventDiscard: true,
            groupTitle: 'Flow-Vids',
            loadTimeoutMs: 30_000,
          },
          signal,
        );

      let handle;
      try {
        handle = await ensureHealthyHandle(opts.openIfMissing);
      } catch (ensureErr: unknown) {
        if (
          ensureErr instanceof TabWorkerError &&
          (ensureErr.code === 'TAB_CLOSED' || ensureErr.code === 'TRANSPORT_ERROR') &&
          !signal.aborted
        ) {
          this.cluster.invalidateTabsCache(clientId);
          handle = await ensureHealthyHandle(opts.openIfMissing);
        } else {
          throw ensureErr;
        }
      }

      let ownedTab = handle.created ? true : opts.prevOwnedTab && opts.prevTabId === handle.tabId;
      ensuredTabId = handle.tabId;
      ensuredOwnedTab = ownedTab;
      ensuredUrl = handle.url;

      if (handle.loginRequired) {
        return makeErrorEntry(clientId, serviceId, 'LOGIN_REQUIRED', undefined, {
          tabId: handle.tabId,
          ownedTab,
          url: handle.url,
        });
      }

      const method = serviceId === 'flow' ? 'checkGateAndCredits' : 'checkGateAndAccount';
      const callParams = serviceId === 'flow' ? this.resolvePolicyForClient(clientId) : undefined;
      type ProbeCallRes = {
        email?: string | null;
        creditsBalance?: number | null;
        url?: string;
        planTier?: unknown;
        activeModelId?: unknown;
        activeModelLabel?: unknown;
        activeModelCost?: unknown;
        activeDurations?: unknown;
        hasDurationControl?: unknown;
        activeDurationSec?: unknown;
        activeResolution?: unknown;
        probedModels?: unknown;
      };
      let probeRes: ProbeCallRes;
      try {
        probeRes = await handle.call<ProbeCallRes>(method, callParams, { timeoutMs: 30_000, signal });
      } catch (callErr: unknown) {
        if (
          opts.allowProbeReload !== false && callErr instanceof TabWorkerError &&
          (callErr.code === 'WORKER_TIMEOUT' ||
            callErr.code === 'TAB_CLOSED' ||
            callErr.code === 'TRANSPORT_ERROR') &&
          !signal.aborted
        ) {
          if (callErr.code !== 'TAB_CLOSED' && typeof this.cluster.reloadTab === 'function') {
            await this.cluster.reloadTab(clientId, handle.tabId).catch(() => undefined);
          }
          this.cluster.invalidateTabsCache(clientId);
          const recoveredHandle = await ensureHealthyHandle(
            opts.openIfMissing || callErr.code === 'TAB_CLOSED',
          );
          handle = recoveredHandle;
          ownedTab = recoveredHandle.created
            ? true
            : opts.prevOwnedTab && opts.prevTabId === recoveredHandle.tabId;
          ensuredTabId = recoveredHandle.tabId;
          ensuredOwnedTab = ownedTab;
          ensuredUrl = recoveredHandle.url;
          if (recoveredHandle.loginRequired) {
            return makeErrorEntry(clientId, serviceId, 'LOGIN_REQUIRED', undefined, {
              tabId: recoveredHandle.tabId,
              ownedTab,
              url: recoveredHandle.url,
            });
          }
          probeRes = await recoveredHandle.call<ProbeCallRes>(method, callParams, {
            timeoutMs: 30_000,
            signal,
          });
        } else {
          throw callErr;
        }
      }

      const email =
        typeof probeRes?.email === 'string' && probeRes.email.trim().length > 0
          ? probeRes.email.trim().toLowerCase()
          : null;
      const creditsBalance =
        typeof probeRes?.creditsBalance === 'number' && Number.isFinite(probeRes.creditsBalance)
          ? Math.max(0, Math.round(probeRes.creditsBalance))
          : null;
      const resolvedUrl =
        typeof probeRes?.url === 'string' && probeRes.url ? probeRes.url : handle.url;

      const planTier = serviceId === 'flow' ? parseFlowPlanTierSafe(probeRes?.planTier) : 'unknown';
      const activeModelId = serviceId === 'flow' ? parseFlowModelIdSafe(probeRes?.activeModelId) : null;
      const activeModelLabel =
        serviceId === 'flow' && typeof probeRes?.activeModelLabel === 'string' && probeRes.activeModelLabel.trim()
          ? probeRes.activeModelLabel.trim()
          : null;
      const activeModelCost =
        serviceId === 'flow' &&
        typeof probeRes?.activeModelCost === 'number' &&
        Number.isFinite(probeRes.activeModelCost) &&
        probeRes.activeModelCost >= 0
          ? probeRes.activeModelCost
          : null;
      const activeDurations = Array.isArray(probeRes?.activeDurations)
        ? probeRes.activeDurations.filter(
            (d): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 3 && d <= 15,
          )
        : [];
      const hasDurationControl =
        serviceId === 'flow' && typeof probeRes?.hasDurationControl === 'boolean'
          ? probeRes.hasDurationControl
          : null;
      const activeDurationSec =
        serviceId === 'flow' ? parseDurationSecSafe(probeRes?.activeDurationSec) : null;
      const activeResolution =
        serviceId === 'flow' ? parseVideoResolutionSafe(probeRes?.activeResolution) : null;
      const probedModels = serviceId === 'flow' ? parseProbedModelsSafe(probeRes?.probedModels) : [];

      this.onAccountCreditsUpdated?.({
        clientId,
        serviceId,
        email,
        creditsBalance,
      });

      if (
        serviceId === 'flow' &&
        (activeModelId !== null || probedModels.length > 0 || activeModelCost !== null || planTier !== 'unknown')
      ) {
        this.onFlowModelsProbed?.({
          clientId,
          planTier,
          activeModelId,
          activeModelLabel,
          activeModelCost,
          activeDurations,
          hasDurationControl,
          activeDurationSec,
          activeResolution,
          probedModels,
        });
      }

      return {
        clientId,
        serviceId,
        enabled: true,
        status: 'ready',
        tabId: handle.tabId,
        ownedTab,
        url: resolvedUrl,
        email,
        creditsBalance,
        errorCode: null,
        message: null,
        planTier,
        activeModelId,
        activeModelLabel,
        activeModelCost,
        hasDurationControl,
        activeDurationSec,
        activeResolution,
        probedModels,
        cooldownUntil: null,
        cooldownReason: null,
        updatedAt: Date.now(),
      };
    } catch (err: unknown) {
      const mapped =
        err instanceof TabWorkerError
          ? err
          : new TabWorkerError(
              'BUSINESS_ERROR',
              err instanceof Error ? err.message : String(err),
              { clientId },
            );
      if ((mapped.code === 'QUOTA_FULL' && serviceId === 'vids') || mapped.code === 'RATE_LIMITED') {
        const { label, minutes, reset } = quotaReview(mapped.message);
        return makeErrorEntry(clientId, serviceId, 'QUOTA_FULL',
          `${label}${reset}，${minutes} 分钟后自动复检`, {
            tabId: ensuredTabId, ownedTab: ensuredOwnedTab, url: ensuredUrl,
            cooldownReason: 'quota_recheck', cooldownUntil: Date.now() + minutes * 60_000,
          });
      }
      return makeErrorEntry(
        clientId,
        serviceId,
        mapped.code,
        ERROR_MESSAGES[mapped.code] ?? mapped.message,
        {
          tabId: ensuredTabId,
          ownedTab: ensuredOwnedTab,
          url: ensuredUrl,
        },
      );
    }
  }

  public async toggle(
    clientId: string,
    serviceId: PlatformId,
    enabled: boolean,
    options: { openIfMissing?: boolean; persistPref?: boolean; allowProbeReload?: boolean } = {},
  ): Promise<BrowserServiceState> {
    await this.initialize();
    const k = keyOf(clientId, serviceId);
    this.ops.get(k)?.ctrl.abort('SUPERSEDED');
    const seq = ++this.opSeq;
    const ctrl = new AbortController();
    const prev = this.entries.get(k);

    const runOp = async (): Promise<BrowserServiceState> => {
      try {
        if (!enabled) {
          const idle: InternalServiceEntry = {
            ...createIdleBrowserServiceState(serviceId, false),
            hasDurationControl: null,
            activeDurationSec: null,
            activeResolution: null,
            cooldownUntil: null,
            cooldownReason: null,
            clientId,
            updatedAt: Date.now(),
          };
          this.entries.set(k, idle);
          if (options.persistPref !== false) {
            await this.persistence.setBrowserServicePref(clientId, serviceId, false).catch(() => undefined);
          }
          this.onChange?.('browser-services');

          // Ownership etiquette: close tab ONLY when we originally opened it (`ownedTab === true`).
          if (prev?.ownedTab && prev.tabId !== null) {
            await this.cluster.closeTab(clientId, prev.tabId).catch(() => false);
          }
          return cloneEntry(idle);
        }

        const starting: InternalServiceEntry = {
          clientId,
          serviceId,
          enabled: true,
          status: 'starting',
          tabId: prev?.tabId ?? null,
          ownedTab: prev?.ownedTab ?? false,
          url: prev?.url ?? SERVICE_ENTRY_URL[serviceId],
          email: prev?.email ?? null,
          creditsBalance: prev?.creditsBalance ?? null,
          errorCode: null,
          message: null,
          planTier: prev?.planTier ?? 'unknown',
          activeModelId: prev?.activeModelId ?? null,
          activeModelLabel: prev?.activeModelLabel ?? null,
          activeModelCost: prev?.activeModelCost ?? null,
          hasDurationControl: prev?.hasDurationControl ?? null,
          activeDurationSec: prev?.activeDurationSec ?? null,
          activeResolution: prev?.activeResolution ?? null,
          probedModels: prev?.probedModels ?? [],
          cooldownUntil: null,
          cooldownReason: null,
          updatedAt: Date.now(),
        };
        this.entries.set(k, starting);
        if (options.persistPref !== false) {
          await this.persistence.setBrowserServicePref(clientId, serviceId, true).catch(() => undefined);
        }
        this.onChange?.('browser-services');

        const next = await this.verifyService(clientId, serviceId, ctrl.signal, {
          openIfMissing: options.openIfMissing ?? true,
          allowProbeReload: options.allowProbeReload,
          prevOwnedTab: prev?.ownedTab ?? false,
          prevTabId: prev?.tabId ?? null,
        });

        if (this.ops.get(k)?.seq === seq) {
          this.entries.set(k, next);
          this.onChange?.('browser-services');
        }
        return cloneEntry(this.entries.get(k) ?? next);
      } finally {
        if (this.ops.get(k)?.seq === seq) {
          this.ops.delete(k);
        }
      }
    };

    const promise = runOp();
    this.ops.set(k, { seq, ctrl, promise });
    return await promise;
  }

  public recheck(
    clientId: string, serviceId: PlatformId, options?: { allowProbeReload?: boolean },
  ): Promise<BrowserServiceState> {
    return this.toggle(clientId, serviceId, true, {
      openIfMissing: true, persistPref: true, allowProbeReload: options?.allowProbeReload,
    });
  }

  public async refreshFlowCredits(clientId: string): Promise<ServiceProbeOutcome> {
    await this.initialize();
    const k = keyOf(clientId, 'flow');
    const current = this.entries.get(k);
    if (!current) return this.refreshFlowCreditsOnce(clientId, k, current);
    const pending = this.creditReads.get(current);
    if (pending) return pending;
    const read = this.refreshFlowCreditsOnce(clientId, k, current);
    this.creditReads.set(current, read);
    try {
      return await read;
    } finally {
      this.creditReads.delete(current);
    }
  }

  private async refreshFlowCreditsOnce(
    clientId: string, k: string, current: InternalServiceEntry | undefined,
  ): Promise<ServiceProbeOutcome> {

    if (current?.enabled && current.errorCode === 'VERIFICATION_REQUIRED') {
      return { state: cloneEntry(current), email: current.email, creditsBalance: current.creditsBalance };
    }

    // Await an active startup verification instead of aborting it (`SUPERSEDED`).
    if (current?.enabled && current.status === 'starting') {
      const inFlight = this.ops.get(k)?.promise;
      if (inFlight) {
        const awaited = await inFlight.catch(() => null);
        if (
          awaited &&
          (awaited.status === 'ready' ||
            awaited.errorCode === 'LOGIN_REQUIRED' ||
            awaited.errorCode === 'VERIFICATION_REQUIRED')
        ) {
          return {
            state: awaited,
            email: awaited.email,
            creditsBalance: awaited.creditsBalance,
          };
        }
      }
    }

    // If Flow service is already ready with a valid tabId, invoke no-CDP worker call directly.
    if (current?.enabled && current.status === 'ready' && current.tabId !== null) {
      try {
        const policy = this.resolvePolicyForClient(clientId);
        const mustEnforceLockedModel = Boolean(
          policy &&
            (policy.locked || policy.ultraLockUnlimited) &&
            current.activeModelId !== policy.primaryModelId,
        );
        const res = await this.cluster.call<{
          email?: string | null;
          creditsBalance?: number | null;
          url?: string;
          planTier?: unknown;
          activeModelId?: unknown;
          activeModelLabel?: unknown;
          activeModelCost?: unknown;
          activeDurations?: unknown;
          hasDurationControl?: unknown;
          activeDurationSec?: unknown;
          activeResolution?: unknown;
          probedModels?: unknown;
        }>({
          clientId,
          tabId: current.tabId,
          workerKey: 'studio--flow',
          method: 'refreshCredits',
          params: {
            ...(policy ?? {}),
            ...(current.probedModels.length > 0 && !mustEnforceLockedModel
              ? { skipModelProbeIfCached: true }
              : {}),
          },
          timeoutMs: 25_000,
        });

        // A response started before a challenge, tab replacement or toggle cannot clear the new state.
        const latest = this.entries.get(k);
        if (latest && latest !== current) {
          return { state: cloneEntry(latest), email: latest.email, creditsBalance: latest.creditsBalance };
        }
        const email =
          typeof res?.email === 'string' && res.email.trim()
            ? res.email.trim().toLowerCase()
            : current.email;
        const creditsBalance =
          typeof res?.creditsBalance === 'number' && Number.isFinite(res.creditsBalance)
            ? Math.max(0, Math.round(res.creditsBalance))
            : current.creditsBalance;

        const parsedTier = parseFlowPlanTierSafe(res?.planTier);
        const nextProbedModels =
          Array.isArray(res?.probedModels) && res.probedModels.length > 0
            ? parseProbedModelsSafe(res.probedModels)
            : current.probedModels;
        const hasProbedUnlimited = nextProbedModels.some(
          (m) =>
            m.available &&
            (m.isUnlimited === true ||
              m.creditCost === 0 ||
              (m.id !== null && String(m.id).includes('low_priority'))),
        );
        const skippedProbe = !Array.isArray(res?.probedModels) || res.probedModels.length === 0;
        const nextPlanTier =
          hasProbedUnlimited
            ? 'ultra'
            : parsedTier === 'unknown' ||
                (skippedProbe &&
                  parsedTier === 'free' &&
                  (current.planTier === 'ultra' || current.planTier === 'pro' || current.planTier === 'plus'))
              ? current.planTier
              : parsedTier;
        const parsedModelId = parseFlowModelIdSafe(res?.activeModelId);
        const modelChanged = parsedModelId !== null && parsedModelId !== current.activeModelId;
        const nextModelId = parsedModelId ?? current.activeModelId;
        const nextModelLabel =
          typeof res?.activeModelLabel === 'string' && res.activeModelLabel.trim()
            ? res.activeModelLabel.trim()
            : modelChanged
              ? null
              : current.activeModelLabel;
        const nextModelCost =
          typeof res?.activeModelCost === 'number' && Number.isFinite(res.activeModelCost) && res.activeModelCost >= 0
            ? res.activeModelCost
            : modelChanged
              ? null
              : current.activeModelCost;
        const activeDurations = Array.isArray(res?.activeDurations)
          ? res.activeDurations.filter(
              (d): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 3 && d <= 15,
            )
          : [];
        const nextHasDurationControl =
          typeof res?.hasDurationControl === 'boolean'
            ? res.hasDurationControl
            : modelChanged
              ? null
              : current.hasDurationControl;
        const nextActiveDurationSec =
          parseDurationSecSafe(res?.activeDurationSec) ?? (modelChanged ? null : current.activeDurationSec);
        const nextActiveResolution =
          parseVideoResolutionSafe(res?.activeResolution) ?? (modelChanged ? null : current.activeResolution);

        const updated: InternalServiceEntry = {
          ...current,
          status: 'ready',
          email,
          creditsBalance,
          url: typeof res?.url === 'string' && res.url ? res.url : current.url,
          errorCode: null,
          message: null,
          planTier: nextPlanTier,
          activeModelId: nextModelId,
          activeModelLabel: nextModelLabel,
          activeModelCost: nextModelCost,
          hasDurationControl: nextHasDurationControl,
          activeDurationSec: nextActiveDurationSec,
          activeResolution: nextActiveResolution,
          probedModels: nextProbedModels,
          cooldownUntil: null,
          cooldownReason: null,
          updatedAt: Date.now(),
        };
        this.entries.set(k, updated);
        this.onAccountCreditsUpdated?.({
          clientId,
          serviceId: 'flow',
          email,
          creditsBalance,
        });
        if (nextModelId !== null || nextProbedModels.length > 0 || nextModelCost !== null || nextPlanTier !== 'unknown') {
          this.onFlowModelsProbed?.({
            clientId,
            planTier: nextPlanTier,
            activeModelId: nextModelId,
            activeModelLabel: nextModelLabel,
            activeModelCost: nextModelCost,
            activeDurations,
            hasDurationControl: nextHasDurationControl,
            activeDurationSec: nextActiveDurationSec,
            activeResolution: nextActiveResolution,
            probedModels: nextProbedModels,
          });
        }
        this.onChange?.('browser-credits');
        return {
          state: cloneEntry(updated),
          email,
          creditsBalance,
        };
      } catch (err: unknown) {
        const latest = this.entries.get(k);
        if (latest && latest !== current) {
          return { state: cloneEntry(latest), email: latest.email, creditsBalance: latest.creditsBalance };
        }
        // If tab was closed or invalid, fall through to recheck/auto-open below.
        const mapped = err instanceof TabWorkerError ? err : null;
        if (
          mapped &&
          (mapped.code === 'LOGIN_REQUIRED' || mapped.code === 'VERIFICATION_REQUIRED' ||
           mapped.code === 'ACCESS_DENIED' || mapped.code === 'RATE_LIMITED' || mapped.code === 'QUOTA_FULL')
        ) {
          const failed = makeErrorEntry(
            clientId,
            'flow',
            mapped.code,
            ERROR_MESSAGES[mapped.code] ?? mapped.message,
            current,
          );
          this.entries.set(k, failed);
          this.onChange?.('browser-services');
          return { state: cloneEntry(failed), email: current.email, creditsBalance: current.creditsBalance };
        }
      }
    }

    // Otherwise auto-open / reuse Flow tab via toggle(true) and read gate + credits cleanly.
    const next = await this.toggle(clientId, 'flow', true, { openIfMissing: true, persistPref: true });
    return {
      state: next,
      email: next.email,
      creditsBalance: next.creditsBalance,
    };
  }

  public async recoverServiceTab(
    clientId: string,
    serviceId: PlatformId,
    opts?: { reasonCode?: BrowserServiceErrorCode; failedTabId?: number | null },
  ): Promise<BrowserServiceState> {
    await this.initialize();
    const k = keyOf(clientId, serviceId);
    const current = this.entries.get(k);
    const tabIdToReload = opts?.failedTabId ?? current?.tabId ?? null;
    if (
      tabIdToReload !== null &&
      opts?.reasonCode !== 'TAB_CLOSED' &&
      this.cluster.getConnectedClient(clientId) &&
      typeof this.cluster.reloadTab === 'function'
    ) {
      await this.cluster.reloadTab(clientId, tabIdToReload).catch(() => undefined);
    }
    this.cluster.invalidateTabsCache(clientId);
    return this.toggle(clientId, serviceId, true, { openIfMissing: true, persistPref: false });
  }

  /**
   * Passive reconciliation across all registered entries & online clients.
   * Marks offline entries as BROWSER_OFFLINE (after reconnect grace) and checks live tabs to prevent fake green lights.
   */
  public async reconcileAll(onlineClientIds: ReadonlyArray<string>): Promise<void> {
    await this.initialize();
    const onlineSet = new Set(onlineClientIds);
    const now = Date.now();

    for (const onlineId of onlineClientIds) {
      this.markClientSeenOnline(onlineId);
    }

    const offlineClientsToScheduleGrace = new Set<string>();
    for (const [k, entry] of this.entries.entries()) {
      if (!onlineSet.has(entry.clientId) && entry.enabled && entry.status !== 'starting' &&
          entry.errorCode !== 'VERIFICATION_REQUIRED') {
        const lastOnline = this.lastOnlineAtByClient.get(entry.clientId);
        const withinGrace =
          this.reconnectGraceMs > 0 &&
          lastOnline !== undefined &&
          now - lastOnline < this.reconnectGraceMs;
        if (withinGrace) {
          offlineClientsToScheduleGrace.add(entry.clientId);
        } else {
          this.entries.set(
            k,
            makeErrorEntry(entry.clientId, entry.serviceId, 'BROWSER_OFFLINE', undefined, entry),
          );
        }
      }
    }

    for (const offlineClientId of offlineClientsToScheduleGrace) {
      if (this.offlineGraceTimers.has(offlineClientId)) continue;
      const lastOnline = this.lastOnlineAtByClient.get(offlineClientId) ?? now;
      const delayMs = Math.max(20, this.reconnectGraceMs - (now - lastOnline) + 10);
      const timer = setTimeout(() => {
        this.offlineGraceTimers.delete(offlineClientId);
        if (this.cluster.getConnectedClient(offlineClientId)) {
          this.markClientSeenOnline(offlineClientId);
          return;
        }
        let changed = false;
        for (const [k, entry] of this.entries.entries()) {
          if (entry.clientId === offlineClientId && entry.enabled && entry.status !== 'starting' &&
              entry.errorCode !== 'VERIFICATION_REQUIRED') {
            this.entries.set(
              k,
              makeErrorEntry(entry.clientId, entry.serviceId, 'BROWSER_OFFLINE', undefined, entry),
            );
            changed = true;
          }
        }
        if (changed) {
          this.onChange?.('browser-services');
        }
      }, delayMs);
      timer.unref?.();
      this.offlineGraceTimers.set(offlineClientId, timer);
    }

    await Promise.all(
      onlineClientIds.map(async (clientId) => {
        if (!this.cluster.isSupported(clientId)) return;
        const clientEntries: InternalServiceEntry[] = [];
        for (const sid of ['flow', 'vids'] as const) {
          const e = this.entries.get(keyOf(clientId, sid));
          if (e?.enabled && e.status !== 'starting') {
            clientEntries.push(e);
          }
        }
        if (clientEntries.length === 0) return;

        const tabs = await this.cluster.listTabs(clientId).catch(() => null);
        if (!tabs) return;

        for (const entry of clientEntries) {
          const k = keyOf(clientId, entry.serviceId);
          const prefixes = SERVICE_MATCH_PREFIXES[entry.serviceId];
          const byId =
            entry.tabId !== null ? tabs.find((t) => t.tabId === entry.tabId) : undefined;
          const tab =
            byId ??
            tabs.find((t) =>
              prefixes.some((p) => t.url.toLowerCase().startsWith(p.toLowerCase())),
            );

          if (!tab) {
            // If user manually closed the platform tab in the browser, sync-uncheck the service cleanly.
            const idle: InternalServiceEntry = {
              ...createIdleBrowserServiceState(entry.serviceId, false),
              hasDurationControl: null,
              activeDurationSec: null,
              activeResolution: null,
              cooldownUntil: null,
              cooldownReason: null,
              clientId,
              email: entry.email,
              creditsBalance: entry.creditsBalance,
              updatedAt: Date.now(),
            };
            this.entries.set(k, idle);
            await this.persistence
              .setBrowserServicePref(clientId, entry.serviceId, false)
              .catch(() => undefined);
            this.onChange?.('browser-services');
            continue;
          }

          if (entry.errorCode === 'VERIFICATION_REQUIRED') continue;
          const evaluated = evaluateObservedTab(clientId, entry.serviceId, tab, entry);
          if (entry.status !== 'ready') {
            if (evaluated.status !== 'ready') {
              this.entries.set(k, evaluated);
            } else if (
              entry.status === 'idle' ||
              entry.errorCode === 'BROWSER_OFFLINE' ||
              entry.errorCode === 'TAB_CLOSED'
            ) {
              this.entries.set(
                k,
                makeErrorEntry(clientId, entry.serviceId, 'UNVERIFIED', undefined, {
                  tabId: tab.tabId,
                  ownedTab: entry.ownedTab,
                  url: tab.url,
                  email: entry.email,
                  creditsBalance: entry.creditsBalance,
                }),
              );
            } else if (
              entry.status === 'error' &&
              entry.errorCode === 'QUOTA_FULL' &&
              entry.cooldownUntil !== null &&
              entry.cooldownUntil !== undefined &&
              now >= entry.cooldownUntil &&
              !this.ops.has(k)
            ) {
              this.recheckExpiredQuota(clientId, entry.serviceId);
            } else if (
              entry.status === 'error' &&
              (entry.errorCode === 'WORKER_TIMEOUT' ||
                entry.errorCode === 'TRANSPORT_ERROR') &&
              !this.ops.has(k) &&
              Date.now() - entry.updatedAt >= 5_000
            ) {
              void this.verifyExistingOrEnsure(clientId, entry.serviceId, false).catch(() => undefined);
            }
          } else {
            this.entries.set(k, evaluated);
          }
        }
      }),
    );
  }

  public async applyFlowModelToClient(
    clientId: string,
    policy: FlowModelPolicy,
  ): Promise<BrowserServiceState | null> {
    await this.initialize();
    const k = keyOf(clientId, 'flow');
    const current = this.entries.get(k);
    if (!current || !current.enabled || current.status !== 'ready' || current.tabId === null) {
      return null;
    }

    try {
      const res = await this.cluster.call<{
        planTier?: unknown;
        activeModelId?: unknown;
        activeModelLabel?: unknown;
        activeModelCost?: unknown;
        activeDurations?: unknown;
        hasDurationControl?: unknown;
        activeDurationSec?: unknown;
        activeResolution?: unknown;
        probedModels?: unknown;
      }>({
        clientId,
        tabId: current.tabId,
        workerKey: 'studio--flow',
        method: 'probeAndApplyModel',
        params: policy,
        timeoutMs: 25_000,
      });

      const parsedTier = parseFlowPlanTierSafe(res?.planTier);
      const probedModels =
        Array.isArray(res?.probedModels) && res.probedModels.length > 0
          ? parseProbedModelsSafe(res.probedModels)
          : current.probedModels;
      const hasProbedUnlimited = probedModels.some(
        (m) =>
          m.available &&
          (m.isUnlimited === true ||
            m.creditCost === 0 ||
            (m.id !== null && String(m.id).includes('low_priority'))),
      );
      const planTier = hasProbedUnlimited
        ? 'ultra'
        : parsedTier !== 'unknown'
          ? parsedTier
          : current.planTier;
      const parsedModelId = parseFlowModelIdSafe(res?.activeModelId);
      const modelChanged = parsedModelId !== null && parsedModelId !== current.activeModelId;
      const activeModelId = parsedModelId ?? current.activeModelId;
      const activeModelLabel =
        typeof res?.activeModelLabel === 'string' && res.activeModelLabel.trim()
          ? res.activeModelLabel.trim()
          : modelChanged
            ? null
            : current.activeModelLabel;
      const activeModelCost =
        typeof res?.activeModelCost === 'number' && Number.isFinite(res.activeModelCost) && res.activeModelCost >= 0
          ? res.activeModelCost
          : modelChanged
            ? null
            : current.activeModelCost;
      const activeDurations = Array.isArray(res?.activeDurations)
        ? res.activeDurations.filter(
            (d): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 3 && d <= 15,
          )
        : [];
      const hasDurationControl =
        typeof res?.hasDurationControl === 'boolean'
          ? res.hasDurationControl
          : modelChanged
            ? null
            : current.hasDurationControl;
      const activeDurationSec =
        parseDurationSecSafe(res?.activeDurationSec) ?? (modelChanged ? null : current.activeDurationSec);
      const activeResolution =
        parseVideoResolutionSafe(res?.activeResolution) ?? (modelChanged ? null : current.activeResolution);

      const updated: InternalServiceEntry = {
        ...current,
        planTier,
        activeModelId,
        activeModelLabel,
        activeModelCost,
        hasDurationControl,
        activeDurationSec,
        activeResolution,
        probedModels,
        cooldownUntil: null,
        cooldownReason: null,
        updatedAt: Date.now(),
      };
      this.entries.set(k, updated);
      if (activeModelId !== null || probedModels.length > 0 || activeModelCost !== null || planTier !== 'unknown') {
        this.onFlowModelsProbed?.({
          clientId,
          planTier,
          activeModelId,
          activeModelLabel,
          activeModelCost,
          activeDurations,
          hasDurationControl,
          activeDurationSec,
          activeResolution,
          probedModels,
        });
      }
      this.onChange?.('browser-models');
      return cloneEntry(updated);
    } catch {
      return cloneEntry(current);
    }
  }

  public async applyFlowModelToAllReadyClients(
    policyOrResolver?: FlowModelPolicy | ((clientId: string) => FlowModelPolicy | undefined),
  ): Promise<void> {
    await this.initialize();
    const readyClients: string[] = [];
    for (const entry of this.entries.values()) {
      if (
        entry.serviceId === 'flow' &&
        entry.enabled &&
        entry.status === 'ready' &&
        entry.tabId !== null &&
        this.cluster.getConnectedClient(entry.clientId)
      ) {
        readyClients.push(entry.clientId);
      }
    }
    await Promise.allSettled(
      readyClients.map((clientId) => {
        const resolved =
          typeof policyOrResolver === 'function'
            ? policyOrResolver(clientId)
            : (policyOrResolver ?? this.resolvePolicyForClient(clientId));
        if (!resolved) return Promise.resolve(null);
        return this.applyFlowModelToClient(clientId, resolved);
      }),
    );
  }

  public async onTabRemoved(clientId: string, tabId: number): Promise<boolean> {
    await this.initialize();
    this.cluster.invalidateTabsCache(clientId);
    let updatedAny = false;

    for (const serviceId of ['flow', 'vids'] as const) {
      const k = keyOf(clientId, serviceId);
      const entry = this.entries.get(k);
      if (entry && entry.enabled && entry.tabId === tabId) {
        this.ops.get(k)?.ctrl.abort('TAB_REMOVED');
        this.ops.delete(k);
        this.entries.set(k, {
          ...createIdleBrowserServiceState(serviceId, false),
          hasDurationControl: null,
          activeDurationSec: null,
          activeResolution: null,
          cooldownUntil: null,
          cooldownReason: null,
          clientId,
          email: entry.email,
          creditsBalance: entry.creditsBalance,
          updatedAt: Date.now(),
        });
        await this.persistence
          .setBrowserServicePref(clientId, serviceId, false)
          .catch(() => undefined);
        updatedAny = true;
      }
    }

    if (updatedAny) {
      this.onChange?.('browser-services');
    }
    return updatedAny;
  }

  public recordObservedEmailAndCredits(params: {
    clientId: string;
    serviceId: PlatformId;
    email: string | null;
    creditsBalance: number | null;
  }): void {
    const k = keyOf(params.clientId, params.serviceId);
    const existing = this.entries.get(k);
    if (!existing) return;
    if (params.email) existing.email = params.email;
    if (params.creditsBalance !== null) existing.creditsBalance = params.creditsBalance;
  }

  /**
   * Synchronize a runtime execution failure (e.g. QUOTA_FULL, LOGIN_REQUIRED, VERIFICATION_REQUIRED)
   * directly into the service registry so UI badges and scheduling reflect truth immediately.
   */
  public reportRuntimeServiceError(params: {
    clientId: string;
    serviceId: PlatformId;
    errorCode: BrowserServiceErrorCode;
    message: string;
    cooldownUntil?: number | null;
    cooldownReason?: string | null;
    notify?: boolean;
  }): BrowserServiceState {
    const k = keyOf(params.clientId, params.serviceId);
    this.ops.get(k)?.ctrl.abort('RUNTIME_ERROR');
    this.ops.delete(k);

    const prev = this.entries.get(k);
    const next = makeErrorEntry(
      params.clientId,
      params.serviceId,
      params.errorCode,
      params.message,
      {
        ...(prev ?? {}),
        cooldownUntil:
          params.cooldownUntil !== undefined
            ? params.cooldownUntil
            : (prev?.cooldownUntil ?? null),
        cooldownReason:
          params.cooldownReason !== undefined
            ? params.cooldownReason
            : (prev?.cooldownReason ?? null),
      },
    );
    next.enabled = prev ? prev.enabled : true;
    this.entries.set(k, next);
    if (params.notify !== false) {
      this.onChange?.('browser-services');
    }
    return cloneEntry(next);
  }

  /**
   * Clear a runtime service error (by default any error, or only `QUOTA_FULL` when `onlyIfQuotaFull: true`)
   * once cooldown expires or the user manually clears cooldown / reloads.
   */
  public clearRuntimeServiceError(
    clientId: string,
    serviceId: PlatformId,
    opts?: { notify?: boolean; onlyIfQuotaFull?: boolean },
  ): boolean {
    const k = keyOf(clientId, serviceId);
    const current = this.entries.get(k);
    if (!current) return false;
    if (opts?.onlyIfQuotaFull && current.errorCode !== 'QUOTA_FULL') {
      return false;
    }
    const hadErrorOrCooldown =
      current.status === 'error' ||
      current.errorCode !== null ||
      current.cooldownUntil !== null ||
      current.cooldownReason !== null;
    if (!hadErrorOrCooldown) {
      return false;
    }

    const nextStatus: BrowserServiceState['status'] = current.enabled
      ? current.tabId !== null
        ? 'ready'
        : 'idle'
      : 'idle';
    this.entries.set(k, {
      ...current,
      status: nextStatus,
      errorCode: null,
      message: null,
      cooldownUntil: null,
      cooldownReason: null,
      updatedAt: Date.now(),
    });
    if (opts?.notify !== false) {
      this.onChange?.('browser-services');
    }
    return true;
  }
}
