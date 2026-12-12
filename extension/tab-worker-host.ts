/**
 * Stateless TabWorker Host for Flow-Vids Studio MV3 Extension.
 * Mirrors the Browser-as-a-Service Cluster architecture:
 * - Reuses existing matching tabs (scoring Flow-Vids tabGroup +2, active +1) or creates background tabs
 * - Marks long-lived service tabs `autoDiscardable: false` and groups them under `Flow-Vids`
 * - Injects compiled static MAIN-world workers (`workers/<workerKey>.js`) via chrome.scripting.executeScript
 * - Supports lazy self-healing reinjection on SPA reloads
 * - Provides tab listing and window/tab focusing for user-in-the-loop gate resolution
 */

export type ServicePageMode = 'flow' | 'vids';

export interface HostTabSummary {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  pageMode: ServicePageMode | null;
}

interface PageWorkerHandle {
  version?: unknown;
  call?: (method: string, params?: unknown) => Promise<unknown> | unknown;
}

type MainWorldWindow = Window & {
  __FVS_WORKERS__?: Record<string, PageWorkerHandle | undefined>;
  __FVS_WORKER_EPOCHS__?: Record<string, string | undefined>;
};

type CallOutcome =
  | { workerMissing: true }
  | { workerMissing: false; ok: true; result: unknown }
  | { workerMissing: false; ok: false; error: string; code?: string };

const SYSTEM_PROBE_KEY = '__system--probe';
const WORKER_KEY_RE = /^[a-z0-9-]+--[a-z0-9-]+$/;
const EPOCH_STORAGE_KEY = 'fvsTabWorkerHostEpoch';
const DEFAULT_GROUP_TITLE = 'Flow-Vids';

let cachedHostEpoch: string | null = null;

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function posInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function boundMs(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(value, 300_000)
    : fallback;
}

function validateWorkerKey(raw: unknown): string {
  if (typeof raw === 'string' && (raw === SYSTEM_PROBE_KEY || WORKER_KEY_RE.test(raw))) {
    return raw;
  }
  throw new Error('TAB_WORKER_KEY_INVALID');
}

function isWebUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function detectServicePageModeFromUrl(rawUrl: string | undefined): ServicePageMode | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();

    if (host === 'docs.google.com' && pathname.startsWith('/videos')) {
      return 'vids';
    }
    if (
      host === 'flow.google.com' ||
      host.endsWith('.flow.google.com') ||
      ((host === 'labs.google' || host.endsWith('.labs.google')) &&
        (pathname.includes('/fx/tools/flow') || pathname.includes('/flow')))
    ) {
      return 'flow';
    }
    return null;
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withBoundedWait<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ completed: true; value: T } | { completed: false }> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const raced = await Promise.race([
      promise.then((value) => ({ completed: true as const, value })),
      new Promise<{ completed: false }>((resolve) => {
        timer = setTimeout(() => resolve({ completed: false }), timeoutMs);
      }),
    ]);
    return raced;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function getHostEpoch(): Promise<string | null> {
  if (typeof chrome === 'undefined' || !chrome.storage?.session?.get) {
    return null;
  }
  if (cachedHostEpoch) return cachedHostEpoch;
  try {
    const stored = await chrome.storage.session.get(EPOCH_STORAGE_KEY);
    const existing = stored[EPOCH_STORAGE_KEY];
    if (typeof existing === 'string' && existing.trim().length > 0) {
      cachedHostEpoch = existing.trim();
      return cachedHostEpoch;
    }
    const next = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    cachedHostEpoch = next;
    await chrome.storage.session.set({ [EPOCH_STORAGE_KEY]: next }).catch(() => undefined);
    return next;
  } catch {
    return null;
  }
}

async function queryTabGroupsSafe(): Promise<chrome.tabGroups.TabGroup[]> {
  if (typeof chrome === 'undefined' || typeof chrome.tabGroups?.query !== 'function') {
    return [];
  }
  return chrome.tabGroups.query({}).catch(() => []);
}

async function assignToTabGroup(tabId: number, groupTitle?: string): Promise<void> {
  const title = (groupTitle?.trim() || DEFAULT_GROUP_TITLE).slice(0, 80);
  if (
    typeof chrome === 'undefined' ||
    typeof chrome.tabs?.group !== 'function' ||
    typeof chrome.tabGroups?.update !== 'function'
  ) {
    return;
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return;

  const groups = await queryTabGroupsSafe();
  const existing = groups.find(
    (g) => g.windowId === tab.windowId && (g.title ?? '').trim() === title,
  );
  if (existing) {
    if (tab.groupId !== existing.id) {
      await chrome.tabs.group({ tabIds: [tabId], groupId: existing.id }).catch(() => undefined);
    }
    return;
  }
  const groupId = await chrome.tabs.group({ tabIds: [tabId] }).catch(() => undefined);
  if (typeof groupId === 'number') {
    await chrome.tabGroups.update(groupId, { title, color: 'blue' }).catch(() => undefined);
  }
}

async function execIsolated<A extends unknown[], R>(
  tabId: number,
  func: (...args: A) => R,
  args: A,
): Promise<Awaited<R> | undefined> {
  const rows = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'ISOLATED',
    func,
    args,
  });
  return rows[0]?.result as Awaited<R> | undefined;
}

async function injectWorkerScript(tabId: number, workerKey: string): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId },
    world: 'ISOLATED',
    files: [`workers/${workerKey}.js`],
  });
}

function pageReadVersion(key: string, expectedEpoch: string | null): string | null {
  const win = window as MainWorldWindow;
  if (expectedEpoch && win.__FVS_WORKER_EPOCHS__?.[key] !== expectedEpoch) {
    return null;
  }
  const w = win.__FVS_WORKERS__?.[key];
  if (!w || typeof w.call !== 'function') return null;
  return typeof w.version === 'string' || typeof w.version === 'number'
    ? String(w.version)
    : '1';
}

function pageStampAndReadVersion(key: string, epoch: string | null): string | null {
  const win = window as MainWorldWindow;
  const w = win.__FVS_WORKERS__?.[key];
  if (!w || typeof w.call !== 'function') return null;
  if (epoch) {
    win.__FVS_WORKER_EPOCHS__ = win.__FVS_WORKER_EPOCHS__ || {};
    win.__FVS_WORKER_EPOCHS__[key] = epoch;
  }
  return typeof w.version === 'string' || typeof w.version === 'number'
    ? String(w.version)
    : '1';
}

function pagePing(): { url: string; title: string; readyState: string; now: number } {
  return {
    url: window.location.href,
    title: window.document.title,
    readyState: window.document.readyState,
    now: Date.now(),
  };
}

async function pageInvoke(
  key: string,
  method: string,
  rawParams: unknown,
  hasParams: boolean,
  expectedEpoch: string | null,
): Promise<CallOutcome> {
  const win = window as MainWorldWindow;
  if (expectedEpoch && win.__FVS_WORKER_EPOCHS__?.[key] !== expectedEpoch) {
    return { workerMissing: true };
  }
  const w = win.__FVS_WORKERS__?.[key];
  if (!w || typeof w.call !== 'function') {
    return { workerMissing: true };
  }
  try {
    const result = await w.call(method, hasParams ? rawParams : undefined);
    return { workerMissing: false, ok: true, result };
  } catch (err: unknown) {
    const rec = err !== null && typeof err === 'object' ? (err as { message?: unknown; code?: unknown }) : undefined;
    const message =
      err instanceof Error
        ? err.message
        : typeof rec?.message === 'string'
          ? rec.message
          : String(err);
    const code = typeof rec?.code === 'string' ? rec.code : undefined;
    return {
      workerMissing: false,
      ok: false,
      error: message,
      ...(code ? { code } : {}),
    };
  }
}

async function findMatchingTab(
  prefixes: readonly string[],
  groupTitle = DEFAULT_GROUP_TITLE,
): Promise<chrome.tabs.Tab | undefined> {
  const groups = await queryTabGroupsSafe();
  const studioGroupIds = new Set(
    groups
      .filter((g) => g.id >= 0 && (g.title ?? '').trim() === groupTitle)
      .map((g) => g.id),
  );
  const allTabs = await chrome.tabs.query({});
  const matches = allTabs.filter((t) => {
    const u = typeof t.url === 'string' ? t.url.toLowerCase() : '';
    return typeof t.id === 'number' && isWebUrl(t.url) && prefixes.some((p) => u.startsWith(p.toLowerCase()));
  });

  const score = (t: chrome.tabs.Tab): number => {
    const u = typeof t.url === 'string' ? t.url : '';
    const isAbout = /\/about(?:\/)?(?:[?#]|$)/i.test(u);
    const isEditSubpage = /\/project\/[^/?#]+\/edit\b/i.test(u);
    const inEditableProject = isAbout
      ? -6
      : isEditSubpage
        ? 2
        : /\/project\/[^/?#]+(?:\/)?(?:[?#]|$)/i.test(u) || /\/videos\/d\/[^/?#]+/i.test(u)
          ? 6
          : 0;
    const inGroup = typeof t.groupId === 'number' && studioGroupIds.has(t.groupId) ? 2 : 0;
    const isActive = t.active ? 1 : 0;
    return inEditableProject + inGroup + isActive;
  };

  matches.sort((a, b) => score(b) - score(a) || (a.id ?? 0) - (b.id ?? 0));
  return matches[0];
}

function isTabClosedError(msg: string): boolean {
  return /no tab with id|tab not found|invalid tab id|tab.*closed|^TAB_CLOSED$/i.test(msg);
}

function isRecoverableFrameError(msg: string): boolean {
  return /frame with id .* was removed|no frame with id|cannot access contents|showing error page|tab was discarded|script execution was interrupted|receiving end does not exist|back\/forward cache/i.test(
    msg,
  );
}

async function waitTabComplete(tabId: number, timeoutMs: number): Promise<chrome.tabs.Tab> {
  const deadline = Date.now() + timeoutMs;
  let wakeup: (() => void) | undefined;
  let removed = false;

  const onUpdated = (id: number, info: { status?: string }) => {
    if (id === tabId && info.status === 'complete') {
      wakeup?.();
    }
  };
  const onRemoved = (id: number) => {
    if (id === tabId) {
      removed = true;
      wakeup?.();
    }
  };
  chrome.tabs?.onUpdated?.addListener(onUpdated);
  chrome.tabs?.onRemoved?.addListener(onRemoved);
  try {
    while (true) {
      if (removed) {
        throw new Error('TAB_CLOSED');
      }
      let tab: chrome.tabs.Tab;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isTabClosedError(msg)) {
          throw new Error('TAB_CLOSED');
        }
        throw err;
      }
      const url = typeof tab.url === 'string' ? tab.url : '';
      const stillInVidsCreate = /docs\.google\.com\/videos\/create(?:[?#]|$)/i.test(url);
      if (
        tab.status === 'complete' &&
        !stillInVidsCreate &&
        (isWebUrl(url) || /accounts\.google\.com/i.test(url))
      ) {
        return tab;
      }
      const rem = deadline - Date.now();
      if (rem <= 0) {
        throw new Error('TAB_LOAD_TIMEOUT');
      }
      await Promise.race([
        sleep(Math.min(150, rem)),
        new Promise<void>((resolve) => {
          wakeup = resolve;
        }),
      ]);
      wakeup = undefined;
    }
  } finally {
    chrome.tabs?.onUpdated?.removeListener(onUpdated);
    chrome.tabs?.onRemoved?.removeListener(onRemoved);
  }
}

export async function reloadTab(
  tabId: number,
  options?: { bypassCache?: boolean; timeoutMs?: number },
): Promise<{ reloaded: boolean; tabId: number; url: string; title: string }> {
  const existing = await chrome.tabs.get(tabId).catch(() => null);
  if (!existing) {
    throw new Error('TAB_CLOSED');
  }

  const timeoutMs = boundMs(options?.timeoutMs, 25_000);
  let sawLoading = false;
  let removed = false;
  let wakeupLoading: (() => void) | undefined;
  const onLoadingUpdated = (id: number, info: { status?: string }) => {
    if (id === tabId && info.status === 'loading') {
      sawLoading = true;
      wakeupLoading?.();
    }
  };
  const onRemoved = (id: number) => {
    if (id === tabId) {
      removed = true;
      wakeupLoading?.();
    }
  };
  chrome.tabs?.onUpdated?.addListener(onLoadingUpdated);
  chrome.tabs?.onRemoved?.addListener(onRemoved);

  try {
    try {
      await chrome.tabs.reload(tabId, { bypassCache: Boolean(options?.bypassCache) });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isTabClosedError(msg)) {
        throw new Error('TAB_CLOSED');
      }
      throw err;
    }

    if (removed) {
      throw new Error('TAB_CLOSED');
    }

    if (!sawLoading) {
      const current = await chrome.tabs.get(tabId).catch(() => null);
      if (!current || removed) {
        throw new Error('TAB_CLOSED');
      }
      if (current.status !== 'loading') {
        await Promise.race([
          sleep(Math.min(200, timeoutMs)),
          new Promise<void>((resolve) => {
            wakeupLoading = resolve;
          }),
        ]);
      }
      if (removed) {
        throw new Error('TAB_CLOSED');
      }
    }
  } finally {
    wakeupLoading = undefined;
    chrome.tabs?.onUpdated?.removeListener(onLoadingUpdated);
    chrome.tabs?.onRemoved?.removeListener(onRemoved);
  }

  const reloadedTab = await waitTabComplete(tabId, timeoutMs);
  return {
    reloaded: true,
    tabId,
    url: typeof reloadedTab.url === 'string' ? reloadedTab.url : '',
    title: typeof reloadedTab.title === 'string' ? reloadedTab.title : '',
  };
}

export async function focusTab(tabId: number): Promise<{ focused: boolean; tabId: number }> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) {
    throw new Error('TAB_CLOSED');
  }
  await chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
  if (typeof tab.windowId === 'number' && tab.windowId >= 0 && chrome.windows?.get && chrome.windows?.update) {
    const win = await chrome.windows.get(tab.windowId).catch(() => null);
    if (win && (win.state === 'minimized' || !win.focused)) {
      const patch: chrome.windows.UpdateInfo =
        win.state === 'minimized' ? { focused: true, state: 'normal' } : { focused: true };
      await chrome.windows.update(tab.windowId, patch).catch(() => undefined);
    }
  }
  return { focused: true, tabId };
}

export async function listAllTabs(): Promise<HostTabSummary[]> {
  const allTabs = await chrome.tabs.query({});
  const out: HostTabSummary[] = [];
  for (const t of allTabs) {
    if (typeof t.id !== 'number') continue;
    const url = typeof t.url === 'string' ? t.url : '';
    if (!isWebUrl(url) && !/^https:\/\/accounts\.google\.com/i.test(url)) {
      continue;
    }
    out.push({
      tabId: t.id,
      windowId: typeof t.windowId === 'number' ? t.windowId : 0,
      url,
      title: typeof t.title === 'string' ? t.title : '',
      active: Boolean(t.active),
      pageMode: detectServicePageModeFromUrl(url),
    });
  }
  return out;
}

export async function ensureTabWorker(rawReq: unknown): Promise<Record<string, unknown>> {
  const req = asRecord(rawReq);
  const workerKey = validateWorkerKey(req['workerKey']);
  const loadTimeoutMs = boundMs(req['loadTimeoutMs'], 25_000);
  const groupTitle =
    typeof req['groupTitle'] === 'string' && req['groupTitle'].trim()
      ? req['groupTitle'].trim()
      : DEFAULT_GROUP_TITLE;

  const prefixSet = new Set<string>();
  const addPrefix = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) prefixSet.add(v.trim());
  };
  if (req['reuseExisting'] !== false) {
    addPrefix(req['matchUrlPrefix']);
    if (Array.isArray(req['matchUrlPrefixes'])) {
      for (const p of req['matchUrlPrefixes']) addPrefix(p);
    }
  }

  let tab: chrome.tabs.Tab | undefined;
  let reused = false;
  let created = false;

  const explicitTabId = posInt(req['tabId']);
  if (explicitTabId !== undefined) {
    const found = await chrome.tabs.get(explicitTabId).catch(() => null);
    if (found) {
      tab = found;
      reused = true;
    }
  }
  if (!tab && prefixSet.size > 0) {
    tab = await findMatchingTab([...prefixSet], groupTitle);
    if (tab) reused = true;
  }

  if (!tab) {
    if (req['openIfMissing'] === false) {
      throw new Error('TAB_NOT_FOUND');
    }
    const createUrl = typeof req['url'] === 'string' && isWebUrl(req['url']) ? req['url'] : '';
    if (!createUrl) {
      throw new Error('TAB_URL_INVALID');
    }
    tab = await chrome.tabs.create({ url: createUrl, active: Boolean(req['active']) });
    created = true;
  }

  const tabId = posInt(tab.id);
  if (tabId === undefined) {
    throw new Error('TAB_CREATE_FAILED');
  }

  if (req['active'] === true) {
    await focusTab(tabId).catch(() => undefined);
  }
  if (req['preventDiscard'] !== false && typeof chrome.tabs?.update === 'function') {
    await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => undefined);
  }
  await assignToTabGroup(tabId, groupTitle).catch(() => undefined);

  if (tab.discarded === true) {
    await reloadTab(tabId, { timeoutMs: Math.min(loadTimeoutMs, 15_000) });
  }

  tab = await waitTabComplete(tabId, loadTimeoutMs);
  let tabUrl = typeof tab.url === 'string' ? tab.url : '';

  // If Vids reused a home gallery tab (docs.google.com/videos without /d/<id>),
  // automatically navigate to docs.google.com/videos/create to enter a real video editor.
  if (
    workerKey === 'studio--vids' &&
    /^https:\/\/docs\.google\.com\/videos/i.test(tabUrl) &&
    !/\/videos\/d\/[^/?#]+/i.test(tabUrl) &&
    !/accounts\.google\.com/i.test(tabUrl)
  ) {
    await chrome.tabs
      .update(tabId, { url: 'https://docs.google.com/videos/create' })
      .catch(() => undefined);
    tab = await waitTabComplete(tabId, loadTimeoutMs);
    tabUrl = typeof tab.url === 'string' ? tab.url : '';
  }

  // Immediate check: if browser landed on Google login page before injecting script into accounts.google.com.
  // Note: `https://accounts.google.com/*` is intentionally retained in manifest.json `host_permissions`
  // for login-gate detection and future assisted-login workflows, while worker injection is bypassed here.
  if (/accounts\.google\.com\/(?:v3\/)?(?:signin|servicelogin|interactivelogin|chooser)/i.test(tabUrl)) {
    return {
      tabId,
      windowId: typeof tab.windowId === 'number' && tab.windowId >= 0 ? tab.windowId : 0,
      url: tabUrl.slice(0, 4096),
      title: String(tab.title ?? '').slice(0, 512),
      workerKey,
      workerVersion: 'login-gate',
      reused,
      created,
      loginRequired: true,
    };
  }

  const hostEpoch = await getHostEpoch();
  const ensureInjectedWorkerVersion = async (): Promise<string> => {
    let ver = (await execIsolated(tabId, pageReadVersion, [workerKey, hostEpoch])) ?? null;
    if (!ver) {
      if (workerKey === SYSTEM_PROBE_KEY) {
        ver = 'system-probe-1';
      } else {
        await injectWorkerScript(tabId, workerKey);
        ver = (await execIsolated(tabId, pageStampAndReadVersion, [workerKey, hostEpoch])) ?? null;
        if (!ver) {
          throw new Error('TAB_WORKER_NOT_REGISTERED');
        }
      }
    }
    return ver;
  };

  let workerVersion: string;
  try {
    workerVersion = await ensureInjectedWorkerVersion();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isTabClosedError(msg)) {
      throw new Error('TAB_CLOSED');
    }
    if (isRecoverableFrameError(msg) || msg === 'TAB_WORKER_NOT_REGISTERED') {
      const alive = await chrome.tabs.get(tabId).catch(() => null);
      if (!alive) {
        throw new Error('TAB_CLOSED');
      }
      const reloaded = await reloadTab(tabId, { timeoutMs: Math.min(loadTimeoutMs, 15_000) });
      tabUrl = reloaded.url || tabUrl;
      if (/accounts\.google\.com\/(?:v3\/)?(?:signin|servicelogin|interactivelogin|chooser)/i.test(tabUrl)) {
        return {
          tabId,
          windowId: typeof tab.windowId === 'number' && tab.windowId >= 0 ? tab.windowId : 0,
          url: tabUrl.slice(0, 4096),
          title: String(reloaded.title || tab.title || '').slice(0, 512),
          workerKey,
          workerVersion: 'login-gate',
          reused,
          created,
          loginRequired: true,
        };
      }
      workerVersion = await ensureInjectedWorkerVersion();
    } else {
      throw err;
    }
  }

  return {
    tabId,
    windowId: typeof tab.windowId === 'number' && tab.windowId >= 0 ? tab.windowId : 0,
    url: tabUrl.slice(0, 4096),
    title: String(tab.title ?? '').slice(0, 512),
    workerKey,
    workerVersion: workerVersion.slice(0, 64),
    reused,
    created,
  };
}

export async function callTabWorker(rawReq: unknown): Promise<Record<string, unknown>> {
  const req = asRecord(rawReq);
  const tabId = posInt(req['tabId']);
  if (tabId === undefined) {
    throw new Error('TAB_ID_INVALID');
  }
  const workerKey = validateWorkerKey(req['workerKey']);
  const method = typeof req['method'] === 'string' ? req['method'].trim() : '';
  if (!method) {
    throw new Error('TAB_WORKER_METHOD_INVALID');
  }
  const timeoutMs = boundMs(req['timeoutMs'], 30_000);

  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) {
    return { ok: false, error: 'TAB_CLOSED', code: 'TAB_CLOSED' };
  }
  const tabUrl = String(tab.url ?? '').slice(0, 4096);

  const fail = (error: string, code: string, reinjected?: boolean) => ({
    ok: false,
    error: error.slice(0, 2000),
    code: code.slice(0, 80),
    tabUrl,
    ...(reinjected ? { reinjected } : {}),
  });

  if (/accounts\.google\.com\/(?:v3\/)?(?:signin|servicelogin|interactivelogin|chooser)/i.test(tabUrl)) {
    return fail('Google 账号未登录，请先在浏览器窗口完成登录', 'LOGIN_REQUIRED');
  }

  let reinjected = false;
  try {
    if (tab.discarded === true || tab.status === 'loading') {
      try {
        await waitTabComplete(tabId, Math.min(6_000, timeoutMs));
      } catch (waitErr: unknown) {
        const wMsg = waitErr instanceof Error ? waitErr.message : String(waitErr);
        if (isTabClosedError(wMsg)) {
          return fail('TAB_CLOSED', 'TAB_CLOSED');
        }
      }
    }

    if (method === '__ping__') {
      const runPing = async () => {
        try {
          return await execIsolated(tabId, pagePing, []);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!isRecoverableFrameError(msg)) throw err;
          const alive = await chrome.tabs.get(tabId).catch(() => null);
          if (!alive) throw new Error('TAB_CLOSED');
          await waitTabComplete(tabId, Math.min(4_000, timeoutMs)).catch(() => undefined);
          return execIsolated(tabId, pagePing, []);
        }
      };
      const waited = await withBoundedWait(runPing(), timeoutMs);
      return waited.completed
        ? { ok: true, result: waited.value, tabUrl }
        : fail('TAB_WORKER_TIMEOUT', 'WORKER_TIMEOUT');
    }

    const hostEpoch = await getHostEpoch();
    const hasParams = req['params'] !== undefined;
    const args: [string, string, unknown, boolean, string | null] = [
      workerKey,
      method,
      hasParams ? req['params'] : null,
      hasParams,
      hostEpoch,
    ];

    const reinjectAndInvoke = async () => {
      reinjected = true;
      await injectWorkerScript(tabId, workerKey);
      if (hostEpoch) {
        await execIsolated(tabId, pageStampAndReadVersion, [workerKey, hostEpoch]);
      }
      return execIsolated(tabId, pageInvoke, args);
    };

    const runInvoke = async () => {
      let out: CallOutcome | undefined;
      try {
        out = await execIsolated(tabId, pageInvoke, args);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isTabClosedError(msg) || !isRecoverableFrameError(msg) || workerKey === SYSTEM_PROBE_KEY) {
          throw err;
        }
        const alive = await chrome.tabs.get(tabId).catch(() => null);
        if (!alive) {
          throw new Error('TAB_CLOSED');
        }
        await waitTabComplete(tabId, Math.min(5_000, timeoutMs)).catch(() => undefined);
        const stillAlive = await chrome.tabs.get(tabId).catch(() => null);
        if (!stillAlive) {
          throw new Error('TAB_CLOSED');
        }
        return reinjectAndInvoke();
      }
      if (out?.workerMissing && workerKey !== SYSTEM_PROBE_KEY) {
        out = await reinjectAndInvoke();
      }
      return out;
    };

    const waited = await withBoundedWait(runInvoke(), timeoutMs);
    if (!waited.completed) {
      return fail('TAB_WORKER_TIMEOUT', 'WORKER_TIMEOUT', reinjected);
    }
    const out = waited.value;
    if (!out || out.workerMissing) {
      return fail('TAB_WORKER_NOT_REGISTERED', 'TRANSPORT_ERROR', reinjected);
    }
    return out.ok
      ? { ok: true, result: out.result, tabUrl, ...(reinjected ? { reinjected } : {}) }
      : fail(out.error, out.code ?? 'BUSINESS_ERROR', reinjected);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const closed = isTabClosedError(msg) || /cannot be edited/i.test(msg);
    if (!closed && isRecoverableFrameError(msg)) {
      const alive = await chrome.tabs.get(tabId).catch(() => null);
      return fail(msg, alive ? 'TRANSPORT_ERROR' : 'TAB_CLOSED', reinjected);
    }
    return fail(msg, closed ? 'TAB_CLOSED' : 'TRANSPORT_ERROR', reinjected);
  }
}
