import { CdpRelay } from './cdp-relay.js';
import { DownloadController, type DownloadStartRequest } from './download-controller.js';
import {
  callTabWorker,
  detectServicePageModeFromUrl,
  ensureTabWorker,
  focusTab,
  listAllTabs,
  reloadTab,
} from './tab-worker-host.js';
import { uploadViaFileChooser, uploadViaNativeDrag } from './upload-helper.js';

/**
 * Stateless MV3 Service Worker for Flow-Vids Studio Bridge.
 * - Connects to local desktop WebSocket bridge (`ws://127.0.0.1:18788/bridge`)
 * - Maintains exponential backoff reconnect (1s..8s) + chrome.alarms keepalive watchdog
 * - Advertises capabilities (`tab-workers-v1`, `cdp-relay-v1`)
 * - Hosts no-CDP static MAIN-world TabWorkers (`tabWorker.ensure` / `tabWorker.call`)
 * - Tracks separate long-lived `ownedServiceTabIds` vs transient `createdTabIds` in
 *   chrome.storage.session, respecting tab ownership etiquette on close & disconnect.
 * - Host permission `https://accounts.google.com/*` in manifest.json is intentionally
 *   retained for Google login-gate detection and future assisted-login workflows;
 *   content/worker script injection is explicitly bypassed on sign-in pages.
 */

declare const __FVS_EXT_BUILD_HASH__: string | undefined;

const DEFAULT_BRIDGE_PORT = 18788;
const BRIDGE_WS_PATH = '/bridge';
const HEARTBEAT_INTERVAL_MS = 1500;
const RECONNECT_MIN_MS = 800;
const RECONNECT_MAX_MS = 8000;
const CONNECT_TIMEOUT_MS = 10_000;
const KEEPALIVE_ALARM_NAME = 'flow-vids-studio-keepalive';
const CLIENT_ID_STORAGE_KEY = 'fvs_client_id';
const BRIDGE_PORT_STORAGE_KEY = 'fvs_bridge_port';
const BRIDGE_TOKEN_STORAGE_KEY = 'fvs_bridge_token';
const TEMP_TABS_SESSION_KEY = 'fvs_created_temp_tabs';
const OWNED_SERVICE_TABS_SESSION_KEY = 'fvs_owned_service_tabs';
const EXTENSION_BUILD_HASH =
  typeof __FVS_EXT_BUILD_HASH__ === 'string' ? __FVS_EXT_BUILD_HASH__ : '';
const EXTENSION_CAPABILITIES = [
  'tab-workers-v1',
  'cdp-relay-v1',
  'extension-reload-v1',
  'tab-reload-v1',
] as const;

type PageMode = 'flow' | 'vids';

interface ExtensionTabSummary {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  pageMode: PageMode | null;
}

interface DetectedPageState {
  pageMode: PageMode;
  pageUrl: string;
  tabId: number | null;
  tabs: ExtensionTabSummary[];
}

interface IncomingCommandMessage {
  type: 'command';
  requestId: string;
  command: string;
  payload?: Record<string, unknown>;
}

interface IncomingPingMessage {
  type: 'ping';
  timestamp?: number;
}

interface IncomingWelcomeMessage {
  type: 'welcome';
  protocolVersion?: number;
  clientId?: string;
  heartbeatIntervalMs?: number;
}

type IncomingMessage = IncomingCommandMessage | IncomingPingMessage | IncomingWelcomeMessage;

let clientId = '';
let bridgePort = DEFAULT_BRIDGE_PORT;
let bridgeToken = '';
let socket: WebSocket | null = null;
let reconnectDelayMs = RECONNECT_MIN_MS;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let connectTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let connecting = false;
let connectStartedAt = 0;
let initialized = false;
let lastManagedTabsState: DetectedPageState = {
  pageMode: 'flow',
  pageUrl: '',
  tabId: null,
  tabs: [],
};
let lastManagedTabsAt = 0;
let tabsRefreshInFlight: Promise<DetectedPageState> | null = null;
const TAB_CACHE_TTL_MS = 3_000;
const TAB_QUERY_TIMEOUT_MS = 2_000;

export function computeReconnectDelayWithJitter(
  baseDelayMs: number,
  randomValue = Math.random(),
): number {
  const clampedBase = Math.max(RECONNECT_MIN_MS, Math.min(RECONNECT_MAX_MS, baseDelayMs));
  const clampedRand = Number.isFinite(randomValue) ? Math.max(0, Math.min(1, randomValue)) : 0.5;
  const jitterFactor = 0.75 + clampedRand * 0.5; // 0.75x .. 1.25x spread
  return Math.max(250, Math.min(RECONNECT_MAX_MS, Math.round(clampedBase * jitterFactor)));
}

const createdTabIds = new Set<number>();
const ownedServiceTabIds = new Set<number>();
const closingByCommandTabIds = new Set<number>();

export function detectPageModeFromUrl(rawUrl: string | undefined): PageMode | null {
  return detectServicePageModeFromUrl(rawUrl);
}

function sendWsMessage(msg: Record<string, unknown>): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    return false;
  }
  try {
    socket.send(JSON.stringify(msg));
    return true;
  } catch {
    return false;
  }
}

const cdpRelay = new CdpRelay({
  onEvent: (event) => {
    sendWsMessage({
      type: 'cdp_event',
      clientId,
      tabId: event.tabId,
      method: event.method,
      params: event.params,
    });
  },
  onDetached: (tabId, reason) => {
    sendWsMessage({
      type: 'cdp_detached',
      clientId,
      tabId,
      reason,
    });
  },
});

const downloadController = new DownloadController((event) => {
  sendWsMessage({
    type: 'download_event',
    clientId,
    ...event,
  });
});

async function persistCreatedTempTabs(): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.session) return;
  try {
    await chrome.storage.session.set({
      [TEMP_TABS_SESSION_KEY]: Array.from(createdTabIds),
      [OWNED_SERVICE_TABS_SESSION_KEY]: Array.from(ownedServiceTabIds),
    });
  } catch {
    // Ignore session storage errors during browser teardown.
  }
}

async function restoreCreatedTempTabs(): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.session) return;
  try {
    const saved = await chrome.storage.session.get([
      TEMP_TABS_SESSION_KEY,
      OWNED_SERVICE_TABS_SESSION_KEY,
    ]);
    const list = saved[TEMP_TABS_SESSION_KEY];
    if (Array.isArray(list)) {
      createdTabIds.clear();
      for (const id of list) {
        if (typeof id === 'number' && Number.isInteger(id) && id >= 0) {
          createdTabIds.add(id);
        }
      }
    }
    const ownedList = saved[OWNED_SERVICE_TABS_SESSION_KEY];
    if (Array.isArray(ownedList)) {
      ownedServiceTabIds.clear();
      for (const id of ownedList) {
        if (typeof id === 'number' && Number.isInteger(id) && id >= 0) {
          ownedServiceTabIds.add(id);
        }
      }
    }
    // Prune any tab IDs that no longer exist.
    const existingTabs = await chrome.tabs.query({});
    const existingIds = new Set(
      existingTabs.map((t) => t.id).filter((id): id is number => typeof id === 'number'),
    );
    let mutated = false;
    for (const id of Array.from(createdTabIds)) {
      if (!existingIds.has(id)) {
        createdTabIds.delete(id);
        mutated = true;
      }
    }
    for (const id of Array.from(ownedServiceTabIds)) {
      if (!existingIds.has(id)) {
        ownedServiceTabIds.delete(id);
        mutated = true;
      }
    }
    if (mutated) {
      await persistCreatedTempTabs();
    }
  } catch {
    // Ignore session restore errors.
  }
}

function isAllowedTempTabHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'flow.google.com' ||
    host.endsWith('.flow.google.com') ||
    host === 'labs.google' ||
    host.endsWith('.labs.google') ||
    host === 'docs.google.com' ||
    host === 'accounts.google.com'
  );
}

function validateTempTabUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed === 'about:blank') return trimmed;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid temporary tab URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Unsupported temporary tab protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Credentials in temporary tab URL are forbidden');
  }
  if (!isAllowedTempTabHost(parsed.hostname)) {
    throw new Error(`Untrusted temporary tab host: ${parsed.hostname}`);
  }
  return parsed.href;
}

async function openTempTab(
  rawUrl: string,
  active = false,
): Promise<{ tabId: number; url: string }> {
  const safeUrl = validateTempTabUrl(rawUrl);
  const created = await chrome.tabs.create({ url: safeUrl, active });
  const tabId = created.id;
  if (typeof tabId !== 'number') {
    throw new Error('chrome.tabs.create did not return a tab ID');
  }
  createdTabIds.add(tabId);
  await persistCreatedTempTabs();
  return { tabId, url: safeUrl };
}

async function closeOwnedTab(tabId: number): Promise<{ closed: boolean; tabId: number }> {
  const isOwned = ownedServiceTabIds.has(tabId) || createdTabIds.has(tabId);
  if (!isOwned) {
    // Ownership etiquette: never close tabs the user opened manually.
    return { closed: false, tabId };
  }
  await cdpRelay.detach(tabId).catch(() => undefined);
  ownedServiceTabIds.delete(tabId);
  createdTabIds.delete(tabId);
  await persistCreatedTempTabs();
  closingByCommandTabIds.add(tabId);
  setTimeout(() => {
    closingByCommandTabIds.delete(tabId);
  }, 1500);
  try {
    await chrome.tabs.remove(tabId);
    return { closed: true, tabId };
  } catch {
    return { closed: false, tabId };
  }
}

async function cleanupAllTempTabs(): Promise<{ closedTabIds: number[] }> {
  await restoreCreatedTempTabs();
  const ids = Array.from(createdTabIds);
  const closedTabIds: number[] = [];
  for (const tabId of ids) {
    await cdpRelay.detach(tabId).catch(() => undefined);
    createdTabIds.delete(tabId);
    closingByCommandTabIds.add(tabId);
    setTimeout(() => {
      closingByCommandTabIds.delete(tabId);
    }, 1500);
    try {
      await chrome.tabs.remove(tabId);
      closedTabIds.push(tabId);
    } catch {
      // Tab may already have been closed by the user.
    }
  }
  await persistCreatedTempTabs();
  return { closedTabIds };
}

async function inspectManagedTabs(): Promise<DetectedPageState> {
  const allTabs = await chrome.tabs.query({});
  const summaries: ExtensionTabSummary[] = [];

  for (const tab of allTabs) {
    if (typeof tab.id !== 'number') continue;
    const url = typeof tab.url === 'string' ? tab.url : '';
    const mode = detectPageModeFromUrl(url);
    if (mode !== null) {
      summaries.push({
        tabId: tab.id,
        windowId: typeof tab.windowId === 'number' ? tab.windowId : 0,
        url,
        title: typeof tab.title === 'string' ? tab.title : '',
        active: Boolean(tab.active),
        pageMode: mode,
      });
    }
  }

  // Prefer active Flow/Vids tab, otherwise first matching Flow/Vids tab.
  const activeMatch = summaries.find((t) => t.active) ?? summaries[0] ?? null;
  const resolved: DetectedPageState =
    activeMatch && activeMatch.pageMode
      ? {
          pageMode: activeMatch.pageMode,
          pageUrl: activeMatch.url,
          tabId: activeMatch.tabId,
          tabs: summaries,
        }
      : {
          pageMode: 'flow',
          pageUrl: '',
          tabId: null,
          tabs: summaries,
        };
  lastManagedTabsState = resolved;
  lastManagedTabsAt = Date.now();
  return resolved;
}

async function getCachedOrRefreshManagedTabs(force = false): Promise<DetectedPageState> {
  const now = Date.now();
  if (!force && lastManagedTabsAt > 0 && now - lastManagedTabsAt < TAB_CACHE_TTL_MS) {
    return lastManagedTabsState;
  }
  if (tabsRefreshInFlight) {
    return tabsRefreshInFlight;
  }
  const promise = new Promise<DetectedPageState>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(lastManagedTabsState);
    }, TAB_QUERY_TIMEOUT_MS);
    inspectManagedTabs()
      .then((fresh) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fresh);
      })
      .catch(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(lastManagedTabsState);
      });
  }).finally(() => {
    if (tabsRefreshInFlight === promise) {
      tabsRefreshInFlight = null;
    }
  });
  tabsRefreshInFlight = promise;
  return promise;
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function toFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function requireTabId(payload: Record<string, unknown>): number {
  const tabId = payload['tabId'];
  if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) {
    throw new Error('Missing or invalid tabId');
  }
  return tabId;
}

async function executeCommand(
  command: string,
  payload: Record<string, unknown>,
): Promise<unknown> {
  switch (command) {
    case 'cdp.attach': {
      const tabId = requireTabId(payload);
      return cdpRelay.attach(tabId);
    }
    case 'cdp.detach': {
      const tabId = requireTabId(payload);
      return cdpRelay.detach(tabId);
    }
    case 'cdp.detachAll': {
      const detachedTabIds = await cdpRelay.detachAll();
      return { detachedTabIds };
    }
    case 'cdp.send': {
      const tabId = requireTabId(payload);
      const method = payload['method'];
      if (typeof method !== 'string' || !method.trim()) {
        throw new Error('Missing CDP method name');
      }
      const rawParams = payload['params'];
      const params =
        rawParams !== null && typeof rawParams === 'object' && !Array.isArray(rawParams)
          ? (rawParams as Record<string, unknown>)
          : undefined;
      const result = await cdpRelay.sendCommand(tabId, method, params);
      return { result };
    }
    case 'upload.fileChooser': {
      const tabId = requireTabId(payload);
      const files = toStringArray(payload['files']);
      const selector = typeof payload['selector'] === 'string' ? payload['selector'] : undefined;
      const triggerExpression =
        typeof payload['triggerExpression'] === 'string'
          ? payload['triggerExpression']
          : undefined;
      const timeoutMs = toFiniteNumber(payload['timeoutMs']);
      const detachAfter = Boolean(payload['detachAfter']);
      return uploadViaFileChooser(cdpRelay, {
        tabId,
        files,
        selector,
        triggerExpression,
        timeoutMs,
        detachAfter,
      });
    }
    case 'upload.dragDrop': {
      const tabId = requireTabId(payload);
      const files = toStringArray(payload['files']);
      const x = toFiniteNumber(payload['x']);
      const y = toFiniteNumber(payload['y']);
      const detachAfter = Boolean(payload['detachAfter']);
      const preserveFocusEmulation = Boolean(payload['preserveFocusEmulation']);
      return uploadViaNativeDrag(cdpRelay, {
        tabId,
        files,
        x,
        y,
        detachAfter,
        preserveFocusEmulation,
      });
    }
    case 'download.start': {
      const url = typeof payload['url'] === 'string' ? payload['url'] : '';
      const filename = typeof payload['filename'] === 'string' ? payload['filename'] : '';
      const correlationId =
        typeof payload['correlationId'] === 'string' ? payload['correlationId'] : undefined;
      const mediaId = typeof payload['mediaId'] === 'string' ? payload['mediaId'] : undefined;
      const conflictActionRaw = payload['conflictAction'];
      const conflictAction =
        conflictActionRaw === 'uniquify' ||
        conflictActionRaw === 'overwrite' ||
        conflictActionRaw === 'prompt'
          ? conflictActionRaw
          : 'uniquify';
      const req: DownloadStartRequest = {
        url,
        filename,
        correlationId,
        mediaId,
        conflictAction,
      };
      return downloadController.startDownload(req);
    }
    case 'download.status': {
      const downloadId = payload['downloadId'];
      if (typeof downloadId !== 'number' || !Number.isSafeInteger(downloadId)) {
        throw new Error('Missing or invalid downloadId');
      }
      return downloadController.getDownloadStatus(downloadId);
    }
    case 'tabs.list': {
      const state = await inspectManagedTabs();
      return { tabs: state.tabs };
    }
    case 'tabs.listAll': {
      const tabs = await listAllTabs();
      return { tabs };
    }
    case 'tab.focus': {
      const tabId = requireTabId(payload);
      return focusTab(tabId);
    }
    case 'tab.reload': {
      const tabId = requireTabId(payload);
      const bypassCache = Boolean(payload['bypassCache']);
      const timeoutMs = toFiniteNumber(payload['timeoutMs']);
      return reloadTab(tabId, { bypassCache, timeoutMs });
    }
    case 'tabWorker.ensure': {
      const res = await ensureTabWorker(payload);
      if (res['created'] === true && typeof res['tabId'] === 'number') {
        ownedServiceTabIds.add(res['tabId']);
        await persistCreatedTempTabs();
      }
      return res;
    }
    case 'tabWorker.call': {
      return callTabWorker(payload);
    }
    case 'tabWorker.closeTab': {
      const tabId = requireTabId(payload);
      return closeOwnedTab(tabId);
    }
    case 'tabs.openTemp':
    case 'openTempTab': {
      const url = typeof payload['url'] === 'string' ? payload['url'] : 'about:blank';
      const active = Boolean(payload['active']);
      return openTempTab(url, active);
    }
    case 'tabs.closeTemp':
    case 'closeTempTab': {
      const tabId = requireTabId(payload);
      return closeOwnedTab(tabId);
    }
    case 'tabs.cleanupAllTemp':
    case 'cleanupAllTempTabs': {
      return cleanupAllTempTabs();
    }
    case 'cleanup': {
      const detachDebuggers = payload['detachDebuggers'] !== false;
      const closeTempTabs = payload['closeTempTabs'] !== false;
      const detachedTabIds = detachDebuggers ? await cdpRelay.detachAll() : [];
      const { closedTabIds } = closeTempTabs ? await cleanupAllTempTabs() : { closedTabIds: [] };
      return { detachedTabIds, closedTabIds };
    }
    case 'extension.reload': {
      stopHeartbeatLoop();
      // Detach debuggers safely, but preserve owned service tabs across hot-reload
      await cdpRelay.detachAll().catch(() => undefined);
      const manifestVersion =
        typeof chrome !== 'undefined' && chrome.runtime?.getManifest
          ? chrome.runtime.getManifest().version
          : '1.2.2';
      if (typeof chrome !== 'undefined' && typeof chrome.runtime?.reload === 'function') {
        setTimeout(() => {
          try {
            chrome.runtime.reload();
          } catch {
            // Extension unloading
          }
        }, 80);
      }
      return {
        reloading: true,
        extensionVersion: manifestVersion,
        buildHash: EXTENSION_BUILD_HASH,
      };
    }
    case 'client.refreshState': {
      const state = await inspectManagedTabs();
      return {
        pageMode: state.pageMode,
        pageUrl: state.pageUrl,
        tabId: state.tabId,
        tabs: state.tabs,
        tempTabIds: Array.from(createdTabIds),
        attachedTabIds: cdpRelay.getAttachedTabIds(),
      };
    }
    default:
      throw new Error(`Unsupported bridge command: ${command}`);
  }
}

async function handleIncomingMessage(rawData: string): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    return;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return;
  }
  const msg = parsed as Partial<IncomingMessage>;

  if (msg.type === 'ping') {
    sendLightweightHeartbeat();
    if (Date.now() - lastManagedTabsAt >= TAB_CACHE_TTL_MS) {
      void getCachedOrRefreshManagedTabs(false);
    }
    return;
  }

  if (msg.type === 'welcome') {
    if (
      typeof msg.heartbeatIntervalMs === 'number' &&
      Number.isFinite(msg.heartbeatIntervalMs) &&
      msg.heartbeatIntervalMs >= 500
    ) {
      startHeartbeatLoop(msg.heartbeatIntervalMs);
    }
    return;
  }

  if (msg.type === 'command' && typeof msg.requestId === 'string' && typeof msg.command === 'string') {
    const payload =
      msg.payload !== null && typeof msg.payload === 'object' && !Array.isArray(msg.payload)
        ? msg.payload
        : {};
    try {
      const data = await executeCommand(msg.command, payload);
      sendWsMessage({
        type: 'response',
        requestId: msg.requestId,
        ok: true,
        data,
      });
    } catch (err: unknown) {
      sendWsMessage({
        type: 'response',
        requestId: msg.requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

async function sendHello(): Promise<void> {
  let state: DetectedPageState;
  try {
    state = await getCachedOrRefreshManagedTabs(true);
  } catch {
    state = lastManagedTabsState;
  }
  const manifestVersion =
    typeof chrome !== 'undefined' && chrome.runtime?.getManifest
      ? chrome.runtime.getManifest().version
      : '1.0.0';

  const extensionId =
    typeof chrome !== 'undefined' && typeof chrome.runtime?.id === 'string'
      ? chrome.runtime.id
      : '';

  sendWsMessage({
    type: 'hello',
    protocolVersion: 1,
    clientId,
    extensionId,
    extensionVersion: manifestVersion,
    buildHash: EXTENSION_BUILD_HASH,
    capabilities: [...EXTENSION_CAPABILITIES],
    pageMode: state.pageMode,
    pageUrl: state.pageUrl,
    tabId: state.tabId,
    token: bridgeToken || undefined,
    tempTabIds: Array.from(createdTabIds),
    attachedTabIds: cdpRelay.getAttachedTabIds(),
    tabs: state.tabs,
  });
}

function sendLightweightHeartbeat(state: DetectedPageState = lastManagedTabsState): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  sendWsMessage({
    type: 'heartbeat',
    clientId,
    timestamp: Date.now(),
    capabilities: [...EXTENSION_CAPABILITIES],
    pageMode: state.pageMode,
    pageUrl: state.pageUrl,
    tabId: state.tabId,
    attachedTabIds: cdpRelay.getAttachedTabIds(),
    tempTabIds: Array.from(createdTabIds),
    tabs: state.tabs,
  });
}

async function sendHeartbeat(): Promise<void> {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  const state = await getCachedOrRefreshManagedTabs(false).catch(() => lastManagedTabsState);
  sendLightweightHeartbeat(state);
}

function stopHeartbeatLoop(): void {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeatLoop(intervalMs = HEARTBEAT_INTERVAL_MS): void {
  stopHeartbeatLoop();
  heartbeatTimer = setInterval(() => {
    void sendHeartbeat();
  }, intervalMs);
}

function clearConnectTimeout(): void {
  if (connectTimeoutTimer !== null) {
    clearTimeout(connectTimeoutTimer);
    connectTimeoutTimer = null;
  }
}

function scheduleReconnect(): void {
  if (reconnectTimer !== null) return;
  const delay = computeReconnectDelayWithJitter(reconnectDelayMs);
  reconnectDelayMs = Math.min(RECONNECT_MAX_MS, reconnectDelayMs * 2);
  void ensureKeepaliveAlarm();
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectBridge();
  }, delay);
}

async function handleDisconnectCleanup(): Promise<void> {
  stopHeartbeatLoop();
  // Always detach debuggers and clean up extension-created temp tabs when desktop closes/disconnects.
  await cdpRelay.detachAll().catch(() => undefined);
  await cleanupAllTempTabs().catch(() => undefined);
}

async function readBundledBridgeConfig(): Promise<{
  bridgeToken?: string;
  bridgePort?: number;
} | null> {
  if (typeof chrome === 'undefined' || typeof chrome.runtime?.getURL !== 'function') {
    return null;
  }
  try {
    const res = await fetch(chrome.runtime.getURL('bridge-config.json'), {
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const raw = (await res.json()) as { bridgeToken?: unknown; bridgePort?: unknown };
    const token = typeof raw?.bridgeToken === 'string' ? raw.bridgeToken.trim() : '';
    const port =
      typeof raw?.bridgePort === 'number' &&
      Number.isInteger(raw.bridgePort) &&
      raw.bridgePort >= 1024 &&
      raw.bridgePort <= 65535
        ? raw.bridgePort
        : undefined;
    return {
      ...(token ? { bridgeToken: token } : {}),
      ...(port !== undefined ? { bridgePort: port } : {}),
    };
  } catch {
    return null;
  }
}

async function loadPersistentConfig(): Promise<void> {
  const bundled = await readBundledBridgeConfig();

  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    if (!clientId) clientId = crypto.randomUUID();
    if (bundled?.bridgePort !== undefined) bridgePort = bundled.bridgePort;
    if (bundled?.bridgeToken) bridgeToken = bundled.bridgeToken;
    return;
  }
  const stored = await chrome.storage.local.get([
    CLIENT_ID_STORAGE_KEY,
    BRIDGE_PORT_STORAGE_KEY,
    BRIDGE_TOKEN_STORAGE_KEY,
  ]);
  const storedId = stored[CLIENT_ID_STORAGE_KEY];
  if (typeof storedId === 'string' && storedId.trim().length > 0) {
    clientId = storedId.trim();
  } else {
    clientId = crypto.randomUUID();
    await chrome.storage.local.set({ [CLIENT_ID_STORAGE_KEY]: clientId });
  }

  const storedPort = stored[BRIDGE_PORT_STORAGE_KEY];
  if (
    typeof storedPort === 'number' &&
    Number.isInteger(storedPort) &&
    storedPort >= 1024 &&
    storedPort <= 65535
  ) {
    bridgePort = storedPort;
  } else if (bundled?.bridgePort !== undefined) {
    bridgePort = bundled.bridgePort;
  } else {
    bridgePort = DEFAULT_BRIDGE_PORT;
  }

  const storedToken = typeof stored[BRIDGE_TOKEN_STORAGE_KEY] === 'string'
    ? stored[BRIDGE_TOKEN_STORAGE_KEY].trim()
    : '';
  // Prefer the desktop-synced local pairing token (`bridge-config.json`) so first-run
  // pairing and token rotation work automatically without manual copy-paste.
  if (bundled?.bridgeToken) {
    bridgeToken = bundled.bridgeToken;
    if (storedToken !== bundled.bridgeToken) {
      await chrome.storage.local
        .set({ [BRIDGE_TOKEN_STORAGE_KEY]: bundled.bridgeToken })
        .catch(() => undefined);
    }
  } else {
    bridgeToken = storedToken;
  }
}

async function connectBridge(): Promise<void> {
  if (connecting) {
    if (connectStartedAt > 0 && Date.now() - connectStartedAt > CONNECT_TIMEOUT_MS + 2000) {
      connecting = false;
      clearConnectTimeout();
      try {
        socket?.close();
      } catch {
        // Ignore stale socket close error.
      }
      socket = null;
    } else {
      return;
    }
  }
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }

  connecting = true;
  connectStartedAt = Date.now();
  clearConnectTimeout();
  try {
    await loadPersistentConfig();
    await restoreCreatedTempTabs();

    const wsUrl = `ws://127.0.0.1:${bridgePort}${BRIDGE_WS_PATH}`;
    const ws = new WebSocket(wsUrl);
    socket = ws;

    connectTimeoutTimer = setTimeout(() => {
      connectTimeoutTimer = null;
      if (socket === ws && ws.readyState === WebSocket.CONNECTING) {
        connecting = false;
        socket = null;
        try {
          ws.close();
        } catch {
          // Ignore timeout close error.
        }
        scheduleReconnect();
      }
    }, CONNECT_TIMEOUT_MS);

    ws.addEventListener('open', () => {
      connecting = false;
      connectStartedAt = 0;
      clearConnectTimeout();
      reconnectDelayMs = RECONNECT_MIN_MS;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      void ensureKeepaliveAlarm();
      void sendHello();
      startHeartbeatLoop(HEARTBEAT_INTERVAL_MS);
    });

    ws.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        void handleIncomingMessage(event.data);
      }
    });

    ws.addEventListener('close', () => {
      connecting = false;
      connectStartedAt = 0;
      clearConnectTimeout();
      if (socket === ws) {
        socket = null;
      }
      void handleDisconnectCleanup();
      scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      connecting = false;
      connectStartedAt = 0;
      clearConnectTimeout();
      try {
        ws.close();
      } catch {
        // Ignore error closing failing socket.
      }
    });
  } catch {
    connecting = false;
    connectStartedAt = 0;
    clearConnectTimeout();
    scheduleReconnect();
  }
}

async function ensureKeepaliveAlarm(): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.alarms) return;
  try {
    const existing = await chrome.alarms.get(KEEPALIVE_ALARM_NAME);
    if (!existing || existing.periodInMinutes !== 0.5) {
      await chrome.alarms.create(KEEPALIVE_ALARM_NAME, { periodInMinutes: 0.5 });
    }
  } catch {
    // Ignore alarm registration failures in unsupported contexts.
  }
}

function registerLifecycleHooks(): void {
  if (initialized || typeof chrome === 'undefined') return;
  initialized = true;

  if (chrome.alarms?.onAlarm) {
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name !== KEEPALIVE_ALARM_NAME) return;
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        void connectBridge();
      } else {
        void sendHeartbeat();
      }
    });
  }

  if (chrome.tabs?.onRemoved) {
    chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
      const removedTemp = createdTabIds.delete(tabId);
      const removedOwned = ownedServiceTabIds.delete(tabId);
      if (removedTemp || removedOwned) {
        void persistCreatedTempTabs();
      }
      if (!closingByCommandTabIds.has(tabId)) {
        sendWsMessage({
          type: 'tab_removed',
          clientId,
          tabId,
          isWindowClosing: Boolean(removeInfo?.isWindowClosing),
          timestamp: Date.now(),
        });
      }
      void getCachedOrRefreshManagedTabs(true).then(() => sendLightweightHeartbeat());
    });
  }

  if (chrome.tabs?.onActivated) {
    chrome.tabs.onActivated.addListener(() => {
      void getCachedOrRefreshManagedTabs(true).then(() => sendLightweightHeartbeat());
    });
  }

  if (chrome.tabs?.onUpdated) {
    chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
      if (changeInfo.url || changeInfo.status === 'complete') {
        void getCachedOrRefreshManagedTabs(true).then(() => sendLightweightHeartbeat());
      }
    });
  }

  if (chrome.runtime?.onInstalled) {
    chrome.runtime.onInstalled.addListener(() => {
      void ensureKeepaliveAlarm();
      void connectBridge();
    });
  }

  if (chrome.runtime?.onStartup) {
    chrome.runtime.onStartup.addListener(() => {
      void ensureKeepaliveAlarm();
      void connectBridge();
    });
  }

  void ensureKeepaliveAlarm();
  void connectBridge();
}

registerLifecycleHooks();
