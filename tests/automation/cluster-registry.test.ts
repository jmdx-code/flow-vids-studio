import { describe, expect, it } from 'vitest';
import {
  BrowserServiceRegistry,
  SERVICE_ENTRY_URL,
} from '../../src/infrastructure/bridge/browser-service-registry.js';
import { TabWorkerCluster } from '../../src/infrastructure/bridge/tab-worker-cluster.js';
import type {
  ConnectedBridgeClient,
  ExtensionTabSummary,
  WsGateway,
} from '../../src/infrastructure/bridge/ws-gateway.js';
import type { PersistenceClient } from '../../src/infrastructure/persistence/persistence-client.js';
import type { PlatformId } from '../../src/shared/platform-models.js';

interface RecordedRpc {
  clientId: string;
  command: string;
  payload: Record<string, unknown>;
}

function createClusterHarness(opts: {
  initialTabs?: ExtensionTabSummary[];
  capabilities?: string[];
} = {}) {
  const tabs: ExtensionTabSummary[] = [...(opts.initialTabs ?? [])];
  const rpcs: RecordedRpc[] = [];
  const servicePrefs = new Map<string, boolean>();
  let nextTabId = 900;
  let online = true;
  let capabilities = opts.capabilities ?? ['tab-workers-v1', 'cdp-relay-v1'];

  let ensureBehavior: (payload: Record<string, unknown>) => Promise<unknown> = async (
    payload,
  ) => {
    const reqUrl = String(payload['url'] ?? '');
    const openIfMissing = Boolean(payload['openIfMissing']);
    const reuseExisting = payload['reuseExisting'] !== false;
    const prefixes = Array.isArray(payload['matchUrlPrefixes'])
      ? (payload['matchUrlPrefixes'] as string[])
      : [];
    const existing = reuseExisting
      ? tabs.find((t) => prefixes.some((p) => t.url.startsWith(p)))
      : undefined;
    if (existing) {
      return {
        tabId: existing.tabId,
        url: existing.url,
        title: existing.title,
        workerKey: payload['workerKey'],
        workerVersion: '1.1.0',
        reused: true,
        created: false,
        loginRequired: false,
      };
    }
    if (!openIfMissing) {
      throw Object.assign(new Error('TAB_NOT_FOUND'), { code: 'TAB_CLOSED' });
    }
    const createdTab: ExtensionTabSummary = {
      tabId: nextTabId++,
      windowId: 1,
      url: reqUrl,
      title: 'Auto Opened Service',
      active: false,
      pageMode: String(payload['workerKey'] ?? '').includes('vids') ? 'vids' : 'flow',
    };
    tabs.push(createdTab);
    return {
      tabId: createdTab.tabId,
      url: createdTab.url,
      title: createdTab.title,
      workerKey: payload['workerKey'],
      workerVersion: '1.1.0',
      reused: false,
      created: true,
      loginRequired: false,
    };
  };

  let callBehavior: (payload: Record<string, unknown>) => Promise<unknown> = async (
    payload,
  ) => {
    const workerKey = String(payload['workerKey'] ?? '');
    const method = String(payload['method'] ?? '');
    if (workerKey === 'studio--flow' && method === 'checkGateAndCredits') {
      return {
        ok: true,
        result: {
          email: 'flow.user@gmail.com',
          creditsBalance: 1480,
          url: 'https://labs.google/fx/tools/flow',
        },
      };
    }
    if (workerKey === 'studio--vids' && method === 'checkGateAndAccount') {
      return {
        ok: true,
        result: {
          email: 'vids.user@gmail.com',
          creditsBalance: null,
          url: 'https://docs.google.com/videos/',
        },
      };
    }
    return { ok: true, result: {} };
  };

  const clientState: ConnectedBridgeClient = {
    clientId: 'ext-1',
    extensionId: '',
    extensionVersion: '1.2.0',
    buildHash: '',
    capabilities,
    pageMode: 'flow',
    pageUrl: '',
    tabId: null,
    email: '',
    connectedAt: Date.now(),
    lastHeartbeatAt: Date.now(),
    attachedTabIds: [],
    tempTabIds: [],
    tabs,
  };

  const fakeGateway = {
    isClientConnected: (clientId: string) => online && clientId === 'ext-1',
    getClient: (clientId: string) =>
      online && clientId === 'ext-1'
        ? { ...clientState, capabilities, tabs: [...tabs] }
        : undefined,
    sendCommand: async (
      clientId: string,
      command: string,
      payload: Record<string, unknown> = {},
    ): Promise<unknown> => {
      rpcs.push({ clientId, command, payload });
      if (!online) throw new Error('PEER_OFFLINE');
      if (command === 'tabs.listAll') {
        return { tabs: [...tabs] };
      }
      if (command === 'tabWorker.ensure') {
        return ensureBehavior(payload);
      }
      if (command === 'tabWorker.call') {
        return callBehavior(payload);
      }
      if (command === 'tabWorker.closeTab') {
        const tabId = Number(payload['tabId']);
        const idx = tabs.findIndex((t) => t.tabId === tabId);
        if (idx !== -1) tabs.splice(idx, 1);
        return { closed: idx !== -1, tabId };
      }
      if (command === 'tab.focus') {
        return { focused: true, tabId: Number(payload['tabId']) };
      }
      return {};
    },
  } as unknown as WsGateway;

  const fakePersistence = {
    listBrowserServicePrefs: async () =>
      Array.from(servicePrefs.entries()).map(([k, enabled]) => {
        const [clientId = 'ext-1', serviceId = 'flow'] = k.split('::');
        return {
          clientId,
          serviceId: serviceId as PlatformId,
          enabled,
          updatedAt: Date.now(),
        };
      }),
    setBrowserServicePref: async (
      clientId: string,
      serviceId: PlatformId,
      enabled: boolean,
    ) => {
      servicePrefs.set(`${clientId}::${serviceId}`, enabled);
    },
    listBrowserAliases: async () => [],
    setBrowserAlias: async () => undefined,
  } as unknown as PersistenceClient;

  const cluster = new TabWorkerCluster(fakeGateway, { tabsCacheTtlMs: 1500 });
  const creditUpdates: Array<{
    clientId: string;
    serviceId: PlatformId;
    email: string | null;
    creditsBalance: number | null;
  }> = [];

  const probedUpdates: Array<{
    clientId: string;
    activeModelId: string | null;
    probedCount: number;
  }> = [];

  const registry = new BrowserServiceRegistry({
    persistence: fakePersistence,
    tabWorkerCluster: cluster,
    onAccountCreditsUpdated: (u) => creditUpdates.push(u),
    onFlowModelsProbed: (info) =>
      probedUpdates.push({
        clientId: info.clientId,
        activeModelId: info.activeModelId,
        probedCount: info.probedModels.length,
      }),
    getFlowModelPolicy: () => ({
      primaryModelId: 'omni_1_1_flash',
      fallbackModelId: 'veo_3_1_lite',
    }),
  });

  return {
    tabs,
    rpcs,
    servicePrefs,
    creditUpdates,
    probedUpdates,
    cluster,
    registry,
    setOnline: (v: boolean) => {
      online = v;
    },
    setEnsureBehavior: (fn: (payload: Record<string, unknown>) => Promise<unknown>) => {
      ensureBehavior = fn;
    },
    setCallBehavior: (fn: (payload: Record<string, unknown>) => Promise<unknown>) => {
      callBehavior = fn;
    },
  };
}

describe('TabWorkerCluster & BrowserServiceRegistry', () => {
  it('auto-opens missing Flow/Vids tab on toggle(true), reads credits, and respects Ownership Etiquette on toggle(false)', async () => {
    const h = createClusterHarness();
    await h.registry.initialize();

    const flowState = await h.registry.toggle('ext-1', 'flow', true);
    expect(flowState.enabled).toBe(true);
    expect(flowState.status).toBe('ready');
    expect(flowState.ownedTab).toBe(true);
    expect(flowState.tabId).toBe(900);
    expect(flowState.email).toBe('flow.user@gmail.com');
    expect(flowState.creditsBalance).toBe(1480);
    expect(h.servicePrefs.get('ext-1::flow')).toBe(true);
    expect(h.creditUpdates).toHaveLength(1);

    // Toggling off an owned tab closes it cleanly
    const offState = await h.registry.toggle('ext-1', 'flow', false);
    expect(offState.enabled).toBe(false);
    expect(offState.status).toBe('idle');
    expect(h.rpcs.some((r) => r.command === 'tabWorker.closeTab' && r.payload['tabId'] === 900)).toBe(
      true,
    );
    expect(h.tabs).toHaveLength(0);

    // Reusing a user-opened tab sets ownedTab=false and MUST NOT close it on toggle(false)
    h.tabs.push({
      tabId: 777,
      windowId: 1,
      url: 'https://docs.google.com/videos/d/user-owned/edit',
      title: 'User Vids Tab',
      active: true,
      pageMode: 'vids',
    });
    const vidsOn = await h.registry.toggle('ext-1', 'vids', true);
    expect(SERVICE_ENTRY_URL.vids).toBe('https://docs.google.com/videos/create');
    expect(vidsOn.status).toBe('ready');
    expect(vidsOn.tabId).toBe(777);
    expect(vidsOn.ownedTab).toBe(false);

    const closeCallsBefore = h.rpcs.filter((r) => r.command === 'tabWorker.closeTab').length;
    const vidsOff = await h.registry.toggle('ext-1', 'vids', false);
    expect(vidsOff.status).toBe('idle');
    const closeCallsAfter = h.rpcs.filter((r) => r.command === 'tabWorker.closeTab').length;
    expect(closeCallsAfter).toBe(closeCallsBefore);
    expect(h.tabs.some((t) => t.tabId === 777)).toBe(true);
  });

  it('preserves tabId and ownedTab on LOGIN_REQUIRED and focuses that tab on demand', async () => {
    const h = createClusterHarness();
    h.setEnsureBehavior(async (payload) => {
      h.tabs.push({
        tabId: 811,
        windowId: 1,
        url: 'https://accounts.google.com/v3/signin',
        title: 'Sign in - Google Accounts',
        active: false,
        pageMode: null,
      });
      return {
        tabId: 811,
        url: 'https://accounts.google.com/v3/signin',
        title: 'Sign in',
        workerKey: payload['workerKey'],
        workerVersion: '1.1.0',
        reused: false,
        created: true,
        loginRequired: true,
      };
    });

    const res = await h.registry.toggle('ext-1', 'flow', true);
    expect(res.status).toBe('error');
    expect(res.errorCode).toBe('LOGIN_REQUIRED');
    expect(res.tabId).toBe(811);
    expect(res.ownedTab).toBe(true);

    await h.cluster.focusTab('ext-1', res.tabId!);
    expect(h.rpcs.some((r) => r.command === 'tab.focus' && r.payload['tabId'] === 811)).toBe(true);
  });

  it('supersedes slow in-flight toggle(true) when toggle(false) arrives immediately (Monotonic Seq Guard)', async () => {
    const h = createClusterHarness();
    let releaseCall!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCall = resolve;
    });
    h.setCallBehavior(async () => {
      await gate;
      return { ok: true, result: { email: 'late@gmail.com', creditsBalance: 999 } };
    });

    const onPromise = h.registry.toggle('ext-1', 'flow', true);
    await new Promise((r) => setTimeout(r, 20));
    const offRes = await h.registry.toggle('ext-1', 'flow', false);
    expect(offRes.enabled).toBe(false);
    expect(offRes.status).toBe('idle');

    releaseCall();
    await onPromise;

    // Final stored service state must remain idle, not overwritten by stale verification result
    const finalServices = h.registry.getServicesForClient('ext-1');
    expect(finalServices.flow.enabled).toBe(false);
    expect(finalServices.flow.status).toBe('idle');
  });

  it('sync-unchecks externally closed tabs during passive reconcileAll and real-time onTabRemoved', async () => {
    const h = createClusterHarness();
    const enabledFlow = await h.registry.toggle('ext-1', 'flow', true);
    expect(enabledFlow.status).toBe('ready');
    const tabId = enabledFlow.tabId!;

    // Real-time browser tab close push immediately unchecks without setting error
    await h.registry.onTabRemoved('ext-1', tabId);
    const afterRealtime = h.registry.getServicesForClient('ext-1').flow;
    expect(afterRealtime.enabled).toBe(false);
    expect(afterRealtime.status).toBe('idle');
    expect(afterRealtime.errorCode).toBeNull();
    expect(afterRealtime.tabId).toBeNull();
    expect(h.servicePrefs.get('ext-1::flow')).toBe(false);

    // Re-enable then remove tab silently in browser -> passive reconcileAll also sync-unchecks
    await h.registry.toggle('ext-1', 'flow', true);
    h.tabs.splice(0, h.tabs.length);
    h.cluster.invalidateTabsCache('ext-1');
    await h.registry.reconcileAll(['ext-1']);

    const updated = h.registry.getServicesForClient('ext-1').flow;
    expect(updated.enabled).toBe(false);
    expect(updated.status).toBe('idle');
    expect(updated.errorCode).toBeNull();
    expect(updated.tabId).toBeNull();
  });

  it('probes live Flow models & credit prices on toggle and applies cluster policy via applyFlowModelToClient', async () => {
    const h = createClusterHarness();
    h.setCallBehavior(async (payload) => {
      if (payload['workerKey'] === 'studio--flow') {
        return {
          ok: true,
          result: {
            email: 'probed@gmail.com',
            creditsBalance: 920,
            url: 'https://labs.google/fx/tools/flow/project/p1',
            activeModelId: 'omni_1_1_flash',
            activeModelLabel: 'Omni 1.1 Flash',
            activeModelCost: 12,
            activeDurations: [4, 6, 8, 10],
            probedModels: [
              {
                id: 'omni_1_1_flash',
                label: 'Omni 1.1 Flash',
                available: true,
                creditCost: 12,
                supportedDurations: [4, 6, 8, 10],
                isSelected: true,
              },
              {
                id: 'veo_3_1_lite',
                label: 'Veo 3.1 - Lite',
                available: true,
                creditCost: 10,
                supportedDurations: [8],
                isSelected: false,
              },
            ],
          },
        };
      }
      return { ok: true, result: {} };
    });

    const svc = await h.registry.toggle('ext-1', 'flow', true);
    expect(svc.activeModelId).toBe('omni_1_1_flash');
    expect(svc.activeModelLabel).toBe('Omni 1.1 Flash');
    expect(svc.activeModelCost).toBe(12);
    expect(svc.probedModels).toHaveLength(2);
    expect(h.probedUpdates.at(-1)).toEqual({
      clientId: 'ext-1',
      activeModelId: 'omni_1_1_flash',
      probedCount: 2,
    });

    const applied = await h.registry.applyFlowModelToClient('ext-1', {
      primaryModelId: 'veo_3_1_lite',
      fallbackModelId: 'omni_1_1_flash',
    });
    expect(applied?.status).toBe('ready');
    expect(
      h.rpcs.some(
        (r) =>
          r.command === 'tabWorker.call' &&
          r.payload['method'] === 'probeAndApplyModel',
      ),
    ).toBe(true);
  });

  it('caches tabs.listAll within TTL and singleflights concurrent requests', async () => {
    const h = createClusterHarness({
      initialTabs: [
        {
          tabId: 10,
          windowId: 1,
          url: 'https://labs.google/fx/tools/flow',
          title: 'Flow',
          active: true,
          pageMode: 'flow',
        },
      ],
    });

    await Promise.all([
      h.cluster.listTabs('ext-1'),
      h.cluster.listTabs('ext-1'),
      h.cluster.listTabs('ext-1'),
    ]);
    const countAfterBurst = h.rpcs.filter((r) => r.command === 'tabs.listAll').length;
    expect(countAfterBurst).toBe(1);

    await h.cluster.listTabs('ext-1');
    const countWithinTtl = h.rpcs.filter((r) => r.command === 'tabs.listAll').length;
    expect(countWithinTtl).toBe(1);

    h.cluster.invalidateTabsCache('ext-1');
    await h.cluster.listTabs('ext-1');
    const countAfterInvalidate = h.rpcs.filter((r) => r.command === 'tabs.listAll').length;
    expect(countAfterInvalidate).toBe(2);
  });
});
