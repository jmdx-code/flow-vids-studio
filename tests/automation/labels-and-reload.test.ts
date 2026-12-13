import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import esbuild from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { uploadViaNativeDrag } from '../../extension/upload-helper.js';
import type { CdpRelay } from '../../extension/cdp-relay.js';
import {
  CdpSessionRelay,
  type CdpBridgeTransport,
} from '../../src/infrastructure/bridge/cdp-session-relay.js';
import {
  readExtensionBuildInfo,
  syncProductExtensionDirectory,
} from '../../src/infrastructure/bridge/extension-sync.js';
import {
  compareSemver,
  ExtensionUpdates,
} from '../../src/infrastructure/bridge/extension-updates.js';
import { LocalBrowserLabels } from '../../src/infrastructure/bridge/local-browser-labels.js';
import { TabWorkerCluster } from '../../src/infrastructure/bridge/tab-worker-cluster.js';
import type {
  ConnectedBridgeClient,
  ExtensionTabSummary,
  WsGateway,
} from '../../src/infrastructure/bridge/ws-gateway.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('LocalBrowserLabels (read-only Chromium profile resolver)', () => {
  it('resolves human profile name ("004") from Local State + Local Extension Settings logs', async () => {
    const userData = await makeTempDir('fvs-chrome-data-');
    const extId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    await writeFile(
      path.join(userData, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { name: '001' },
            'Profile 2': { name: '004' },
            'Guest Profile': { name: 'Guest' },
          },
        },
      }),
      'utf8',
    );

    const p1Ext = path.join(userData, 'Default', 'Local Extension Settings', extId);
    const p2Ext = path.join(userData, 'Profile 2', 'Local Extension Settings', extId);
    await mkdir(p1Ext, { recursive: true });
    await mkdir(p2Ext, { recursive: true });
    await writeFile(path.join(p1Ext, '000003.log'), 'fvs_client_id:client-uuid-001', 'utf8');
    await writeFile(
      path.join(p2Ext, '000005.ldb'),
      Buffer.from('prefix\u0000fvs_client_id"client-uuid-004"suffix', 'utf8'),
    );

    const labels = new LocalBrowserLabels({
      roots: [userData],
      extensionIds: [extId],
    });

    const changed = await labels.refresh(['client-uuid-004', 'client-uuid-missing']);
    expect(changed).toBe(true);
    expect(labels.getLabel('client-uuid-004')).toBe('004');
    expect(labels.getLabel('client-uuid-missing')).toBeUndefined();

    // Preserves previously cached label if a later force scan encounters EBUSY
    const busyLabels = new LocalBrowserLabels({
      roots: [userData],
      extensionIds: [extId],
      readFileSlice: async () => {
        throw new Error('EBUSY');
      },
    });
    busyLabels.setCachedLabel('client-uuid-004', '004');
    await busyLabels.refresh(['client-uuid-004'], { force: true });
    expect(busyLabels.getLabel('client-uuid-004')).toBe('004');
  });
});

describe('ExtensionSync & ExtensionUpdates', () => {
  it('atomically mirrors extension files, removes stale workers, and stays idempotent', async () => {
    const src = await makeTempDir('fvs-ext-src-');
    const dst = await makeTempDir('fvs-ext-dst-');
    await mkdir(path.join(src, 'workers'), { recursive: true });
    await writeFile(
      path.join(src, 'manifest.json'),
      JSON.stringify({ manifest_version: 3, name: 'FVS', version: '1.2.0' }),
      'utf8',
    );
    await writeFile(path.join(src, 'worker.js'), 'console.log("worker v1");', 'utf8');
    await writeFile(
      path.join(src, 'build-meta.json'),
      JSON.stringify({ version: '1.2.0', buildHash: 'abc123def456' }),
      'utf8',
    );
    await writeFile(path.join(src, 'workers', 'studio--flow.js'), '/* flow */', 'utf8');
    await writeFile(path.join(src, 'workers', 'obsolete.js'), '/* old */', 'utf8');

    const first = await syncProductExtensionDirectory(src, dst);
    expect(first.version).toBe('1.2.0');
    expect(first.buildHash).toBe('abc123def456');
    expect(first.changedFiles.length).toBeGreaterThanOrEqual(4);
    expect(existsSync(path.join(dst, 'workers', 'obsolete.js'))).toBe(true);

    // Idempotent second run writes zero files
    const second = await syncProductExtensionDirectory(src, dst);
    expect(second.changedFiles).toEqual([]);

    // Removing obsolete worker in src removes it cleanly in dst
    await rm(path.join(src, 'workers', 'obsolete.js'));
    const third = await syncProductExtensionDirectory(src, dst);
    expect(third.changedFiles).toContain('workers/obsolete.js (removed)');
    expect(existsSync(path.join(dst, 'workers', 'obsolete.js'))).toBe(false);

    const readBack = await readExtensionBuildInfo(dst);
    expect(readBack.version).toBe('1.2.0');
    expect(await readFile(path.join(dst, 'worker.js'), 'utf8')).toContain('worker v1');
  });

  it('auto-reloads outdated idle capable peers, skips busy/legacy/newer peers, and guards against reload loops', async () => {
    const sentCommands: Array<{ clientId: string; command: string; payload: unknown }> = [];
    const peers = new Map<string, ConnectedBridgeClient>([
      [
        'outdated-idle',
        {
          clientId: 'outdated-idle',
          extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          extensionVersion: '1.1.0',
          buildHash: 'oldhash111',
          capabilities: ['tab-workers-v1', 'extension-reload-v1'],
          pageMode: 'flow',
          pageUrl: '',
          tabId: 1,
          email: '',
          connectedAt: 1000,
          lastHeartbeatAt: 1000,
          attachedTabIds: [],
          tempTabIds: [],
          tabs: [],
        },
      ],
      [
        'outdated-busy',
        {
          clientId: 'outdated-busy',
          extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          extensionVersion: '1.1.0',
          buildHash: 'oldhash111',
          capabilities: ['tab-workers-v1', 'extension-reload-v1'],
          pageMode: 'flow',
          pageUrl: '',
          tabId: 2,
          email: '',
          connectedAt: 1000,
          lastHeartbeatAt: 1000,
          attachedTabIds: [],
          tempTabIds: [],
          tabs: [],
        },
      ],
      [
        'legacy-unsupported',
        {
          clientId: 'legacy-unsupported',
          extensionId: '',
          extensionVersion: '1.0.0',
          buildHash: '',
          capabilities: [],
          pageMode: 'flow',
          pageUrl: '',
          tabId: 3,
          email: '',
          connectedAt: 1000,
          lastHeartbeatAt: 1000,
          attachedTabIds: [],
          tempTabIds: [],
          tabs: [],
        },
      ],
      [
        'newer-version',
        {
          clientId: 'newer-version',
          extensionId: '',
          extensionVersion: '1.3.0',
          buildHash: 'future999',
          capabilities: ['tab-workers-v1', 'extension-reload-v1'],
          pageMode: 'flow',
          pageUrl: '',
          tabId: 4,
          email: '',
          connectedAt: 1000,
          lastHeartbeatAt: 1000,
          attachedTabIds: [],
          tempTabIds: [],
          tabs: [],
        },
      ],
    ]);

    const updates = new ExtensionUpdates({
      wsGateway: {
        isClientConnected: (id) => peers.has(id),
        getClient: (id) => peers.get(id),
        listClients: () => Array.from(peers.values()),
        sendCommand: async <T = unknown>(
          clientId: string,
          command: string,
          payload?: Record<string, unknown>,
        ): Promise<T> => {
          sentCommands.push({ clientId, command, payload });
          return { reloading: true } as unknown as T;
        },
      },
      expectedVersion: '1.2.0',
      expectedBuildHash: 'newhash222',
      extensionDir: '/tmp/ext',
      isBusy: (id) => id === 'outdated-busy',
    });

    expect(compareSemver('1.2.0', '1.1.0')).toBeGreaterThan(0);
    expect(updates.isClientOutdated(peers.get('outdated-idle')!)).toBe(true);
    expect(updates.isClientOutdated(peers.get('newer-version')!)).toBe(false);

    // Auto-reload succeeds once for outdated-idle
    expect(await updates.maybeAutoReload('outdated-idle')).toBe(true);
    expect(sentCommands).toHaveLength(1);
    expect(sentCommands[0]!.clientId).toBe('outdated-idle');
    expect(sentCommands[0]!.command).toBe('extension.reload');

    // Second auto-reload attempt for same target is blocked by anti-loop guard
    expect(await updates.maybeAutoReload('outdated-idle')).toBe(false);
    expect(sentCommands).toHaveLength(1);

    // Busy, unsupported, and newer peers are not auto-reloaded
    expect(await updates.maybeAutoReload('outdated-busy')).toBe(false);
    expect(await updates.maybeAutoReload('legacy-unsupported')).toBe(false);
    expect(await updates.maybeAutoReload('newer-version')).toBe(false);
    expect(sentCommands).toHaveLength(1);

    // Manual batch reload counts reloaded vs skippedBusy vs skippedUnsupported vs skippedOffline
    const batch = await updates.reloadAll([
      'outdated-idle',
      'outdated-busy',
      'legacy-unsupported',
      'missing-offline',
    ]);
    expect(batch).toEqual({
      reloaded: 1,
      skippedBusy: 1,
      skippedUnsupported: 1,
      skippedOffline: 1,
      expectedVersion: '1.2.0',
      expectedBuildHash: 'newhash222',
      extensionDir: '/tmp/ext',
    });
  });
});

describe('TabWorkerCluster.reloadTab & CDP Relay Options', () => {
  it('TabWorkerCluster.reloadTab sends tab.reload and invalidates cached tabs', async () => {
    const sent: Array<{ clientId: string; command: string; payload?: Record<string, unknown> }> = [];
    let listCalls = 0;
    const tabs: ExtensionTabSummary[] = [
      {
        tabId: 42,
        windowId: 1,
        url: 'https://flow.google.com/project/abc',
        title: 'Flow Project',
        active: true,
        pageMode: 'flow',
      },
    ];
    const client: ConnectedBridgeClient = {
      clientId: 'ext-reload',
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      extensionVersion: '1.2.4',
      buildHash: 'hash1',
      capabilities: ['tab-workers-v1', 'tab-reload-v1'],
      pageMode: 'flow',
      pageUrl: 'https://flow.google.com/project/abc',
      tabId: 42,
      email: '',
      connectedAt: 1000,
      lastHeartbeatAt: 1000,
      attachedTabIds: [],
      tempTabIds: [],
      tabs,
    };
    const fakeGateway = {
      isClientConnected: (id: string) => id === 'ext-reload',
      getClient: (id: string) => (id === 'ext-reload' ? client : undefined),
      sendCommand: async <T = unknown>(
        clientId: string,
        command: string,
        payload?: Record<string, unknown>,
      ): Promise<T> => {
        sent.push({ clientId, command, payload });
        if (command === 'tabs.listAll') {
          listCalls++;
          return { tabs } as unknown as T;
        }
        if (command === 'tab.reload') {
          return {
            reloaded: true,
            tabId: 42,
            url: 'https://flow.google.com/project/abc',
            title: 'Flow Reloaded',
          } as unknown as T;
        }
        return {} as T;
      },
    } as unknown as WsGateway;

    const cluster = new TabWorkerCluster(fakeGateway, { tabsCacheTtlMs: 10_000 });
    await cluster.listTabs('ext-reload');
    await cluster.listTabs('ext-reload');
    expect(listCalls).toBe(1);

    const reloadRes = await cluster.reloadTab('ext-reload', 42, {
      bypassCache: true,
      timeoutMs: 12_000,
    });
    expect(reloadRes).toEqual({
      reloaded: true,
      tabId: 42,
      url: 'https://flow.google.com/project/abc',
      title: 'Flow Reloaded',
    });
    expect(sent.find((c) => c.command === 'tab.reload')?.payload).toEqual({
      tabId: 42,
      bypassCache: true,
      timeoutMs: 12_000,
    });

    await cluster.listTabs('ext-reload');
    expect(listCalls).toBe(2);
  });

  it('CdpSessionRelay.enableNetworkCapture never sends Runtime.enable and forwards upload options', async () => {
    const commands: Array<{ command: string; payload?: Record<string, unknown> }> = [];
    const transport: CdpBridgeTransport = {
      sendCommand: async <T = unknown>(
        _clientId: string,
        command: string,
        payload?: Record<string, unknown>,
      ): Promise<T> => {
        commands.push({ command, payload });
        return { ok: true, method: 'file_chooser', filesCount: 1 } as unknown as T;
      },
      on: () => transport,
      off: () => transport,
    };

    const relay = new CdpSessionRelay(transport, 'ext-1', 99);
    await relay.attach();
    await relay.enableNetworkCapture();

    const cdpMethods = commands
      .filter((c) => c.command === 'cdp.send')
      .map((c) => c.payload?.['method']);
    expect(cdpMethods).toContain('Network.enable');
    expect(cdpMethods).not.toContain('Runtime.enable');

    await relay.interceptFileChooserAndSetFiles(['C:\\images\\a.png'], { detachAfter: true });
    await relay.interceptFileChooserAndSetFiles(['C:\\images\\b.png']);
    const chooserCalls = commands.filter((c) => c.command === 'upload.fileChooser');
    expect(chooserCalls[0]?.payload?.['detachAfter']).toBe(true);
    expect(chooserCalls[1]?.payload?.['detachAfter']).toBe(false);

    await relay.dispatchNativeFileDrag(['C:\\images\\a.png'], 120, 240, {
      detachAfter: true,
      preserveFocusEmulation: true,
    });
    await relay.dispatchNativeFileDrag(['C:\\images\\b.png'], 120, 240);
    const dragCalls = commands.filter((c) => c.command === 'upload.dragDrop');
    expect(dragCalls[0]?.payload?.['detachAfter']).toBe(true);
    expect(dragCalls[0]?.payload?.['preserveFocusEmulation']).toBe(true);
    expect(dragCalls[1]?.payload?.['detachAfter']).toBe(false);
    expect(dragCalls[1]?.payload?.['preserveFocusEmulation']).toBe(false);
  });

  it('uploadViaNativeDrag skips Emulation.setFocusEmulationEnabled when preserveFocusEmulation is true', async () => {
    const sentMethods: string[] = [];
    const mockRelay = {
      isAttached: () => true,
      attach: async () => ({ attached: true, tabId: 7 }),
      detach: async () => ({ detached: true, tabId: 7 }),
      sendCommand: async (_tabId: number, method: string) => {
        sentMethods.push(method);
        return {};
      },
    } as unknown as CdpRelay;

    await uploadViaNativeDrag(mockRelay, {
      tabId: 7,
      files: ['C:\\images\\frame.png'],
      preserveFocusEmulation: true,
    });
    expect(sentMethods).not.toContain('Emulation.setFocusEmulationEnabled');
    expect(sentMethods.filter((m) => m === 'Input.dispatchDragEvent')).toHaveLength(3);

    sentMethods.length = 0;
    await uploadViaNativeDrag(mockRelay, {
      tabId: 7,
      files: ['C:\\images\\frame.png'],
      preserveFocusEmulation: false,
    });
    expect(sentMethods.filter((m) => m === 'Emulation.setFocusEmulationEnabled')).toHaveLength(2);
  });
});

describe('Worker Gate Detection & TreeWalker Safety', () => {
  async function compileAndRunWorker(
    workerFile: string,
    globals: Record<string, unknown>,
  ): Promise<{ version: string; call: (m: string, p?: unknown) => Promise<unknown> }> {
    const built = await esbuild.build({
      entryPoints: [path.resolve(process.cwd(), workerFile)],
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      target: 'chrome120',
    });
    const code = built.outputFiles[0]!.text;
    const win: Record<string, unknown> = { ...globals };
    win['window'] = win;
    const context = vm.createContext({
      ...win,
      URL,
      Set,
      Array,
      String,
      Number,
      Boolean,
      Error,
      RegExp,
      Math,
      Promise,
      setTimeout,
      clearTimeout,
    });
    vm.runInContext(code, context);
    const workers = (win['__FVS_WORKERS__'] ?? {}) as Record<
      string,
      { version: string; call: (m: string, p?: unknown) => Promise<unknown> }
    >;
    const key = path.basename(workerFile, '.ts');
    return workers[key]!;
  }

  it('studio--flow readNonGridBodyText uses TreeWalker without cloneNode(true) and skips grid tiles', async () => {
    interface FakeNode {
      nodeType: number;
      tagName?: string;
      nodeValue?: string;
      childNodes: FakeNode[];
    }
    const tree: FakeNode = {
      nodeType: 1,
      tagName: 'BODY',
      childNodes: [
        { nodeType: 1, tagName: 'DIV', childNodes: [{ nodeType: 3, nodeValue: 'Workspace ready', childNodes: [] }] },
        {
          nodeType: 1,
          tagName: 'FLOW-ERROR-TILE',
          childNodes: [{ nodeType: 3, nodeValue: 'unusual activity inside tile', childNodes: [] }],
        },
        {
          nodeType: 1,
          tagName: 'FOOTER',
          childNodes: [
            {
              nodeType: 3,
              nodeValue: 'This site is protected by reCAPTCHA and the Google Privacy Policy apply.',
              childNodes: [],
            },
          ],
        },
      ],
    };

    let treeWalkerCalls = 0;
    const fakeDocument = {
      title: 'Google Flow',
      body: {
        ...tree,
        cloneNode: () => {
          throw new Error('cloneNode(true) must not be called');
        },
      },
      querySelectorAll: () => [],
      querySelector: () => null,
      createTreeWalker: (
        root: FakeNode,
        _whatToShow: number,
        filter: { acceptNode: (n: FakeNode) => number },
      ) => {
        treeWalkerCalls++;
        const collected: FakeNode[] = [];
        const walk = (n: FakeNode) => {
          const decision = filter.acceptNode(n);
          if (decision === 2) return; // FILTER_REJECT
          if (decision === 1) collected.push(n); // FILTER_ACCEPT
          for (const child of n.childNodes) walk(child);
        };
        for (const child of root.childNodes) walk(child);
        let idx = 0;
        return {
          nextNode: () => (idx < collected.length ? collected[idx++]! : null),
        };
      },
    };

    const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
      location: { href: 'https://flow.google.com/project/1', origin: 'https://flow.google.com', pathname: '/project/1' },
      document: fakeDocument,
      NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });

    expect(worker.version).toBe('1.3.18');
    const ping = (await worker.call('__ping__')) as { url: string };
    expect(ping.url).toBe('https://flow.google.com/project/1');
    expect(treeWalkerCalls).toBeGreaterThanOrEqual(1);
  });

  it('studio--flow fillPromptAndSubmit and pollGenerationStatus submit prompt, snapshot baseline, and hover-resolve new /asb/ tile', async () => {
    let editorText = '';
    let submitClicked = 0;
    let hoveredNewTile = false;

    const makeFakeElement = (opts: {
      tagName?: string;
      textContent?: string;
      attrs?: Record<string, string>;
      onClick?: () => void;
      onEvent?: (evType: string) => void;
      querySelector?: (sel: string) => unknown;
      querySelectorAll?: (sel: string) => unknown[];
      closest?: (sel: string) => unknown;
      parentElement?: unknown;
    }) => ({
      tagName: opts.tagName ?? 'DIV',
      textContent: opts.textContent ?? '',
      innerText: opts.textContent ?? '',
      disabled: false,
      childNodes: [] as unknown[],
      getBoundingClientRect: () => ({ left: 100, top: 100, width: 120, height: 40 }),
      getAttribute: (name: string) => opts.attrs?.[name] ?? null,
      closest: opts.closest ?? (() => null),
      parentElement: opts.parentElement ?? null,
      querySelector: opts.querySelector ?? (() => null),
      querySelectorAll: opts.querySelectorAll ?? (() => []),
      scrollIntoView: () => undefined,
      focus: () => undefined,
      click: () => {
        opts.onClick?.();
      },
      dispatchEvent: (ev: { type?: string }) => {
        if (ev?.type) opts.onEvent?.(ev.type);
        return true;
      },
    });

    const editorEl = {
      tagName: 'DIV',
      get textContent() {
        return editorText;
      },
      set textContent(v: string) {
        editorText = v;
      },
      replaceChildren: (node: { textContent?: string }) => {
        editorText = String(node?.textContent ?? '');
      },
      focus: () => undefined,
      dispatchEvent: () => true,
    };

    const submitBtnEl = makeFakeElement({
      tagName: 'BUTTON',
      attrs: { type: 'submit' },
      onClick: () => {
        submitClicked += 1;
        submitBtnEl.disabled = true;
      },
    });

    const oldImgEl = {
      currentSrc: 'https://flow.google.com/asb/OLD_CLIP=s512',
      getAttribute: (name: string) =>
        name === 'src' ? 'https://flow.google.com/asb/OLD_CLIP=s512' : null,
    };
    const oldTileEl = makeFakeElement({
      tagName: 'FLOW-VIDEO-TILE',
      querySelectorAll: (sel: string) => {
        if (sel === 'img') return [oldImgEl];
        return [];
      },
    });

    const newImgEl = {
      currentSrc: 'https://flow.google.com/asb/NEW_CLIP=s512',
      getAttribute: (name: string) =>
        name === 'src' ? 'https://flow.google.com/asb/NEW_CLIP=s512' : null,
    };
    const newVideoEl = {
      get currentSrc() {
        return hoveredNewTile ? 'https://flow.google.com/asb/NEW_CLIP=mm' : '';
      },
      getAttribute: () => (hoveredNewTile ? 'https://flow.google.com/asb/NEW_CLIP=mm' : null),
      duration: 8,
      querySelectorAll: () => [],
    };
    const newTileEl = makeFakeElement({
      tagName: 'FLOW-VIDEO-TILE',
      onEvent: (evType: string) => {
        if (evType === 'pointerover' || evType === 'mouseover') {
          hoveredNewTile = true;
        }
      },
      querySelectorAll: (sel: string) => {
        if (sel === 'img') return [newImgEl];
        if (sel === 'video') return hoveredNewTile ? [newVideoEl] : [];
        return [];
      },
    });

    let tilesInDom: unknown[] = [oldTileEl];

    const fakeDocument = {
      title: 'Google Flow',
      body: { innerText: 'Flow workspace', childNodes: [] },
      createElement: () => ({ textContent: '' }),
      querySelector: (sel: string) => {
        if (sel.includes('.ProseMirror')) return editorEl;
        if (sel.includes('generate-icon-button')) return submitBtnEl;
        return null;
      },
      querySelectorAll: (sel: string) => {
        if (sel === 'flow-grid-tile-container' && submitClicked) return [{}];
        if (sel === 'flow-video-tile') return tilesInDom;
        return [];
      },
    };

    class FakeUiEvent {
      public readonly type: string;
      public readonly init: Record<string, unknown>;
      constructor(type: string, init: Record<string, unknown> = {}) {
        this.type = type;
        this.init = init;
      }
    }

    const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
      location: {
        href: 'https://flow.google.com/project/p-iso',
        origin: 'https://flow.google.com',
        pathname: '/project/p-iso',
      },
      document: fakeDocument,
      MouseEvent: FakeUiEvent,
      PointerEvent: FakeUiEvent,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });

    const submitRes = (await worker.call('fillPromptAndSubmit', {
      prompt: 'A cat flying over mountains',
      waitReadyMs: 500,
    })) as {
      ok: boolean;
      baselineTokens: string[];
      baselineErrorTileCount: number;
    };

    expect(submitRes.ok).toBe(true);
    expect(submitRes.baselineTokens).toContain('asb:OLD_CLIP');
    expect(submitRes.baselineErrorTileCount).toBe(0);
    expect(editorText).toBe('A cat flying over mountains');
    expect(submitClicked).toBe(1);

    // Simulate new completed tile mounting after submit (without <video> until hovered)
    tilesInDom = [newTileEl, oldTileEl];

    const pollRes = (await worker.call('pollGenerationStatus', {
      baselineTokens: submitRes.baselineTokens,
      baselineErrorTileCount: submitRes.baselineErrorTileCount,
    })) as {
      state: string;
      tile?: { asbToken: string | null; videoSrc: string | null; durationSec: number | null };
    };

    expect(hoveredNewTile).toBe(true);
    expect(pollRes.state).toBe('ready');
    expect(pollRes.tile?.asbToken).toBe('asb:NEW_CLIP');
    expect(pollRes.tile?.videoSrc).toBe('https://flow.google.com/asb/NEW_CLIP=mm');
    expect(pollRes.tile?.durationSec).toBe(8);

    // Pre-existing historical error tile at index 0 with baselineErrorTileCount: 1 must NOT trigger state: 'error'
    const historicalErrorTileEl = makeFakeElement({
      tagName: 'FLOW-VIDEO-TILE',
      textContent: 'Something went wrong unusual activity',
      querySelector: (sel: string) =>
        sel === 'flow-error-tile' ? { textContent: 'unusual activity' } : null,
      querySelectorAll: () => [],
    });
    tilesInDom = [historicalErrorTileEl, oldTileEl];
    const historicalPoll = (await worker.call('pollGenerationStatus', {
      baselineTokens: submitRes.baselineTokens,
      baselineErrorTileCount: 1,
    })) as { state: string };
    expect(historicalPoll.state).not.toBe('error');
  });

  it('studio--vids ignores legal reCAPTCHA footer text and flags active challenge iframes', async () => {
    let activeFrames: Array<{ getBoundingClientRect: () => { width: number; height: number } }> = [];
    const fakeDocument = {
      title: 'Google Vids',
      body: {
        innerText:
          'Google Vids Editor\nThis site is protected by reCAPTCHA and the Google Privacy Policy and Terms of Service apply.',
      },
      querySelectorAll: (sel: string) => {
        if (sel.includes('bframe')) return activeFrames;
        return [];
      },
      querySelector: () => null,
    };

    const worker = await compileAndRunWorker('extension/workers/studio--vids.ts', {
      location: { href: 'https://docs.google.com/videos/d/abc', pathname: '/videos/d/abc' },
      document: fakeDocument,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });

    const pingOk = (await worker.call('__ping__')) as { inEditor: boolean };
    expect(pingOk.inEditor).toBe(true);

    activeFrames = [{ getBoundingClientRect: () => ({ width: 320, height: 420 }) }];
    await expect(worker.call('__ping__')).rejects.toThrow(/触发安全验证/);
  });

  function makeDomNode(opts: {
    tagName?: string;
    id?: string;
    className?: string;
    role?: string;
    textContent?: string;
    disabled?: boolean;
    checked?: boolean;
    attrs?: Record<string, string>;
    rect?: { left?: number; top?: number; width: number; height: number };
    children?: unknown[];
    onClick?: () => void;
  }) {
    const attrs = new Map<string, string>(Object.entries(opts.attrs ?? {}));
    if (opts.role) attrs.set('role', opts.role);
    const node: Record<string, unknown> = {
      nodeType: 1,
      tagName: (opts.tagName ?? 'DIV').toUpperCase(),
      id: opts.id ?? '',
      className: opts.className ?? '',
      textContent: opts.textContent ?? '',
      innerText: opts.textContent ?? '',
      isConnected: true,
      disabled: Boolean(opts.disabled),
      checked: Boolean(opts.checked),
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 0,
      childNodes: [],
      getBoundingClientRect: () => ({ left: 0, top: 0, ...(opts.rect ?? { width: 400, height: 200 }) }),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => {
        attrs.set(k, String(v));
      },
      hasAttribute: (k: string) => attrs.has(k),
      classList: {
        contains: (cls: string) => String(node.className || '').split(/\s+/).includes(cls),
      },
      contains: () => false,
      matches: (sel: string) =>
        sel
          .split(',')
          .map((s) => s.trim())
          .some((part) => {
            if (part === '[role="dialog"]') return attrs.get('role') === 'dialog';
            if (part.startsWith('.')) return String(node.className || '').split(/\s+/).includes(part.slice(1));
            return part.toUpperCase() === String(node.tagName || '').toUpperCase();
          }),
      closest: (sel: string) => ((node.matches as (s: string) => boolean)(sel) ? node : null),
      querySelectorAll: () => [] as unknown[],
      querySelector: () => null as unknown,
      dispatchEvent: () => true,
      focus: () => undefined,
      scrollIntoView: () => undefined,
      click: () => {
        opts.onClick?.();
      },
    };
    return node;
  }

  it.each([
    ['請重新登入', '確認', 'LOGIN_REQUIRED', 'LOGIN_REQUIRED', 'auth'],
    ['请完成人机验证', '确定', 'VERIFICATION_REQUIRED', 'VERIFICATION_REQUIRED', 'verification'],
    ['Delete this project permanently?', 'OK', 'skip', 'skip', 'skip'],
    ['Purchase more credits?', 'Continue', 'skip', 'skip', 'skip'],
    ['Apply changes?', 'Confirm', 'skip', 'skip', 'skip'],
    ['Daily limit: 3 videos', 'Close', 'dismiss', 'skip', 'dismiss'],
    ['現在最多可在佇列中排入 3 部短片', '關閉', 'dismiss', 'skip', 'dismiss'],
    ['插入影片即可儲存，未插入的影片會遭到捨棄', '關閉', 'dismiss', 'skip', 'dismiss'],
    ['Your video queue is full.', 'OK', 'RATE_LIMITED', 'rate_limit', 'limit'],
    ['You reached your hourly limit.', 'OK', 'RATE_LIMITED', 'hourly', 'limit'],
    ['已達每日上限', '確定', 'RATE_LIMITED', 'daily', 'limit'],
    ['Too many requests. Try again in 5 minutes', 'OK', 'RATE_LIMITED', 'rate_limit', 'limit'],
    ['You do not have permission to use this feature', 'OK', 'ACCESS_DENIED', 'ACCESS_DENIED', 'access'],
  ])('handles visible dialogs consistently without unintended clicks — %s', async (msg, label, flow, vids, cdp) => {
    const { buildDismissPopupsScript } = await import('../../src/infrastructure/automation/popup-dismiss.js');
    for (const route of ['flow', 'vids', 'cdp']) {
      let clicked = false;
      const button = makeDomNode({ tagName: 'BUTTON', textContent: label, onClick: () => { clicked = true; } });
      button.cloneNode = () => makeDomNode({ tagName: 'BUTTON', textContent: label });
      const dialog = makeDomNode({ role: 'dialog', textContent: msg + ' ' + label });
      dialog.querySelectorAll = (sel: string) => sel.includes('button') ? [button] : [];
      const globals = {
        location: new URL(route === 'flow' ? 'https://labs.google/fx/tools/flow/project/test' : 'https://docs.google.com/videos/d/test/edit'),
        document: {
          title: 'Google', body: { innerText: msg, childNodes: [] },
          querySelectorAll: (sel: string) => !clicked && sel.includes('[role="dialog"]') ? [dialog] : [],
          querySelector: () => null, dispatchEvent: () => true,
        },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      };
      let status: string | undefined;
      if (route === 'cdp') {
        const context = { ...globals, setTimeout, clearTimeout, URL, window: globals };
        status = (await vm.runInNewContext(buildDismissPopupsScript({ platform: 'vids' }), context)).gateDetected;
      } else {
        const worker = await compileAndRunWorker('extension/workers/studio--' + route + '.ts', globals);
        if (route === 'flow' && flow === 'RATE_LIMITED') {
          const { mapTabWorkerError } = await import('../../src/infrastructure/bridge/tab-worker-cluster.js');
          await expect(worker.call('pollGenerationStatus', {})).resolves.toMatchObject({
            state: 'error', failoverCode: 'rate_limited', errorCode: 'RATE_LIMITED',
          });
          const err = Object.assign(new Error(msg), { code: flow });
          expect(mapTabWorkerError(err, 'BUSINESS_ERROR', { clientId: 'test' }).code).toBe(flow);
        }
        const result = await worker.call(route === 'flow' ? 'dismissPopups' : 'checkVidsErrorState')
          .catch((e) => { if (!e.code) throw e; return { errorCode: e.code }; }) as { quotaKind?: string; errorCode?: string };
        status = result.quotaKind || result.errorCode;
      }
      const expected = route === 'flow' ? flow : route === 'vids' ? vids : cdp;
      expect(clicked, route).toBe(expected === 'dismiss');
      expect(status || (clicked ? 'dismiss' : 'skip'), route).toBe(expected);
    }
  });

  it('studio--flow v1.3.3 dismisses zh-TW changelog, 2-step onboarding privacy scroll, upload consent, G1 promo/upsell, cookie/announcement banners, and guards blocked/verification gates', async () => {

    // 1. zh-TW #changelog-dialog -> clicks "開始使用", never "查看所有變更記錄"
    {
      const clicked: string[] = [];
      let open = true;
      const viewAllBtn = makeDomNode({
        tagName: 'BUTTON',
        className: 'mdc-button flow-button-transparent',
        textContent: '查看所有變更記錄',
        onClick: () => clicked.push('view_all'),
      });
      const startBtn = makeDomNode({
        tagName: 'BUTTON',
        className: 'mdc-button flow-button-primary',
        textContent: '開始使用',
        attrs: { cdkfocusinitial: '' },
        onClick: () => {
          clicked.push('get_started');
          open = false;
        },
      });
      const changelogDlg = makeDomNode({
        tagName: 'MAT-DIALOG-CONTAINER',
        id: 'changelog-dialog',
        className: 'mat-mdc-dialog-container',
        role: 'dialog',
        textContent: '查看所有變更記錄 開始使用',
      });
      changelogDlg.querySelectorAll = (sel: string) =>
        sel.includes('button') ? [viewAllBtn, startBtn] : [];
      changelogDlg.querySelector = (sel: string) =>
        sel.includes('change-log-modal') ? makeDomNode({ className: 'change-log-modal' }) : null;

      const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
        location: { href: 'https://flow.google.com/project/p-tw', origin: 'https://flow.google.com', pathname: '/project/p-tw' },
        document: {
          title: 'Google Flow',
          body: { innerText: 'Google Flow', childNodes: [] },
          querySelectorAll: (sel: string) => (open && sel.includes('dialog') ? [changelogDlg] : []),
          querySelector: () => null,
          dispatchEvent: () => true,
        },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      });

      const res = (await worker.call('dismissPopups')) as { dismissedCount: number; actions: string[] };
      expect(res.dismissedCount).toBe(1);
      expect(res.actions).toContain('flow:changelog-get-started');
      expect(clicked).toEqual(['get_started']);
    }

    // 2. 2-step app-onboarding-dialog (Step 1 Next without marketing/Sign out -> Step 2 scroll cue + Continue)
    {
      let step: 1 | 2 | 'done' = 1;
      const clicked: string[] = [];
      let marketingChecked = false;
      let continueDisabled = true;

      const marketingCb = makeDomNode({
        tagName: 'MAT-CHECKBOX',
        role: 'checkbox',
        textContent: 'Opt in to marketing emails',
        onClick: () => {
          marketingChecked = true;
        },
      });
      const signOutBtn = makeDomNode({
        tagName: 'BUTTON',
        textContent: 'Sign out',
        onClick: () => clicked.push('sign_out'),
      });
      const nextBtn = makeDomNode({
        tagName: 'BUTTON',
        className: 'flow-button-primary',
        textContent: 'Next',
        onClick: () => {
          clicked.push('next');
          step = 2;
        },
      });
      const scrollCueBtn = makeDomNode({
        tagName: 'BUTTON',
        className: 'scroll-cue-button',
        textContent: 'Scroll to bottom',
        onClick: () => {
          clicked.push('scroll_cue');
          continueDisabled = false;
        },
      });
      const prevBtn = makeDomNode({
        tagName: 'BUTTON',
        textContent: 'Previous',
        onClick: () => clicked.push('previous'),
      });
      const continueBtn = {
        ...makeDomNode({
          tagName: 'BUTTON',
          className: 'flow-button-primary',
          textContent: 'Continue',
          onClick: () => {
            if (!continueDisabled) {
              clicked.push('continue');
              step = 'done';
            }
          },
        }),
        get disabled() {
          return continueDisabled;
        },
      };

      const onboardingDlg = makeDomNode({
        tagName: 'APP-ONBOARDING-DIALOG',
        role: 'dialog',
        textContent: 'Experience and shape AI tools for creativity',
      });
      onboardingDlg.querySelector = (sel: string) => {
        if (step === 2 && (sel.includes('privacy') || sel.includes('scroll-cue-button'))) {
          return scrollCueBtn;
        }
        return null;
      };
      onboardingDlg.querySelectorAll = (sel: string) => {
        if (step === 1) {
          if (sel.includes('checkbox')) return [marketingCb];
          if (sel.includes('button')) return [signOutBtn, nextBtn];
        } else if (step === 2) {
          if (sel.includes('scroll-cue')) return [scrollCueBtn];
          if (sel.includes('button')) return [prevBtn, continueBtn];
        }
        return [];
      };

      const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
        location: { href: 'https://flow.google.com/project/p-new', origin: 'https://flow.google.com', pathname: '/project/p-new' },
        document: {
          title: 'Google Flow',
          body: { innerText: 'Google Flow', childNodes: [] },
          querySelectorAll: (sel: string) => (step !== 'done' && sel.includes('app-onboarding-dialog') ? [onboardingDlg] : []),
          querySelector: () => null,
          dispatchEvent: () => true,
        },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      });

      const res = (await worker.call('dismissPopups')) as { dismissedCount: number; actions: string[] };
      expect(step).toBe('done');
      expect(marketingChecked).toBe(false);
      expect(clicked).toEqual(['next', 'scroll_cue', 'continue']);
      expect(res.actions).toEqual(['flow:onboarding-step1-next', 'flow:onboarding-privacy-continue']);
    }

    // 3. flow-upload-consent-dialog prefers "I agree, do not show again"
    {
      const clicked: string[] = [];
      let open = true;
      const cancelBtn = makeDomNode({ tagName: 'BUTTON', textContent: 'Cancel', onClick: () => clicked.push('cancel') });
      const agreeBtn = makeDomNode({ tagName: 'BUTTON', className: 'flow-button-primary', textContent: 'I agree', onClick: () => { clicked.push('agree'); open = false; } });
      const dontShowBtn = makeDomNode({ tagName: 'BUTTON', textContent: 'I agree, do not show again', onClick: () => { clicked.push('dont_show'); open = false; } });
      const consentDlg = makeDomNode({ tagName: 'FLOW-UPLOAD-CONSENT-DIALOG', role: 'dialog', textContent: 'Rights to use this image' });
      consentDlg.querySelectorAll = (sel: string) => (sel.includes('button') ? [cancelBtn, dontShowBtn, agreeBtn] : []);

      const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
        location: { href: 'https://flow.google.com/project/p1', origin: 'https://flow.google.com', pathname: '/project/p1' },
        document: {
          title: 'Google Flow',
          body: { innerText: 'Google Flow', childNodes: [] },
          querySelectorAll: (sel: string) => (open && sel.includes('flow-upload-consent-dialog') ? [consentDlg] : []),
          querySelector: () => null,
        },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      });
      const res = (await worker.call('dismissPopups')) as { actions: string[] };
      expect(clicked).toEqual(['dont_show']);
      expect(res.actions).toEqual(['flow:upload-consent-dont-show']);
    }

    // 4. flow-g1-promo-dialog & glue-cookie-notification-bar & flow-announcement-banner
    {
      const clicked: string[] = [];
      let promoOpen = true;
      let cookieOpen = true;
      let announceOpen = true;

      const claimBtn = makeDomNode({ tagName: 'BUTTON', className: 'claim-button', textContent: 'Claim offer', onClick: () => clicked.push('claim') });
      const noThanksBtn = makeDomNode({ tagName: 'BUTTON', className: 'no-thanks-button', textContent: 'No thanks', onClick: () => { clicked.push('no_thanks'); promoOpen = false; } });
      const promoDlg = makeDomNode({ tagName: 'FLOW-G1-PROMO-DIALOG', role: 'dialog', textContent: 'Google One promo' });
      promoDlg.querySelectorAll = (sel: string) => (sel.includes('button') ? [noThanksBtn, claimBtn] : []);

      const cookieAcceptBtn = makeDomNode({ tagName: 'BUTTON', className: 'glue-cookie-notification-bar__accept', textContent: 'OK, got it', onClick: () => { clicked.push('cookie'); cookieOpen = false; } });
      const announceDismissBtn = makeDomNode({ tagName: 'BUTTON', className: 'announcement-banner-dismiss-button', attrs: { 'aria-label': 'Dismiss announcement' }, onClick: () => { clicked.push('announce'); announceOpen = false; } });

      const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
        location: { href: 'https://flow.google.com/project/p1', origin: 'https://flow.google.com', pathname: '/project/p1' },
        document: {
          title: 'Google Flow',
          body: { innerText: 'Google Flow', childNodes: [] },
          querySelectorAll: (sel: string) => {
            if (promoOpen && sel.includes('flow-g1-promo-dialog')) return [promoDlg];
            if (announceOpen && sel.includes('flow-announcement-banner')) return [announceDismissBtn];
            return [];
          },
          querySelector: (sel: string) => (cookieOpen && sel.includes('glue-cookie-notification-bar') ? cookieAcceptBtn : null),
        },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      });

      const res = (await worker.call('dismissPopups')) as { dismissedCount: number };
      expect(res.dismissedCount).toBe(3);
      expect(clicked).toEqual(['no_thanks', 'cookie', 'announce']);
    }

    // 5. Hard-blocked routes (/unsupported-country, /age-restricted), /trash recovery, and verification gate guard
    {
      const blockedWorker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
        location: { href: 'https://flow.google.com/unsupported-country', origin: 'https://flow.google.com', pathname: '/unsupported-country' },
        document: { title: 'Google Flow', body: { innerText: 'Not available in your country', childNodes: [] }, querySelectorAll: () => [], querySelector: () => null },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      });
      await expect(blockedWorker.call('dismissPopups')).rejects.toThrow(/地区暂不支持/);

      const ageWorker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
        location: { href: 'https://flow.google.com/age-restricted', origin: 'https://flow.google.com', pathname: '/age-restricted' },
        document: { title: 'Google Flow', body: { innerText: 'Age restricted', childNodes: [] }, querySelectorAll: () => [], querySelector: () => null },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      });
      await expect(ageWorker.call('dismissPopups')).rejects.toThrow(/年龄限制/);

      let curPath = '/project/proj-9/trash';
      let curHref = 'https://flow.google.com/project/proj-9/trash';
      const trashWorker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
        location: {
          get href() { return curHref; },
          origin: 'https://flow.google.com',
          get pathname() { return curPath; },
          assign: (u: string) => {
            curHref = u;
            curPath = new URL(u).pathname;
          },
        },
        document: {
          title: 'Google Flow',
          body: { innerText: 'Trash', childNodes: [] },
          querySelectorAll: () => [],
          querySelector: () => null,
        },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      });
      const enteredRes = (await trashWorker.call('ensureProjectWorkspace')) as { entered: boolean; url: string };
      expect(enteredRes.entered).toBe(true);
      expect(enteredRes.url).toBe('https://flow.google.com/project/proj-9');

      let gateClicked = 0;
      const gateWorker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
        location: { href: 'https://flow.google.com/project/p1', origin: 'https://flow.google.com', pathname: '/project/p1' },
        document: {
          title: 'Google Flow',
          body: { innerText: 'We detected unusual activity on your account', childNodes: [] },
          querySelectorAll: (sel: string) =>
            sel.includes('dialog')
              ? [makeDomNode({ tagName: 'DIV', role: 'dialog', textContent: 'We detected unusual activity', onClick: () => { gateClicked++; } })]
              : [],
          querySelector: () => null,
        },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      });
      await expect(gateWorker.call('dismissPopups')).rejects.toThrow(/触发安全验证/);
      expect(gateClicked).toBe(0);
    }

    // 6. Hydration wait: waits for flow-loading-page to clear & flow-base-prompt-box to mount while clearing delayed #changelog-dialog
    {
      let pollTick = 0;
      let changelogCleared = false;
      const aiRoot = makeDomNode({ tagName: 'AISANDBOX-ROOT' });
      const loadingEl = makeDomNode({ tagName: 'FLOW-LOADING-PAGE' });
      const promptEl = makeDomNode({ tagName: 'FLOW-BASE-PROMPT-BOX' });
      const startBtn = makeDomNode({
        tagName: 'BUTTON',
        className: 'mdc-button flow-button-primary',
        textContent: '開始使用',
        onClick: () => {
          changelogCleared = true;
        },
      });
      const delayedChangelog = makeDomNode({
        tagName: 'MAT-DIALOG-CONTAINER',
        id: 'changelog-dialog',
        role: 'dialog',
        textContent: '開始使用',
      });
      delayedChangelog.querySelectorAll = (sel: string) => (sel.includes('button') ? [startBtn] : []);
      delayedChangelog.querySelector = (sel: string) =>
        sel.includes('change-log-modal') ? makeDomNode({ className: 'change-log-modal' }) : null;

      const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
        location: {
          href: 'https://flow.google.com/project/p-new',
          origin: 'https://flow.google.com',
          pathname: '/project/p-new',
        },
        document: {
          title: 'Google Flow',
          body: { innerText: 'Google Flow', childNodes: [] },
          querySelector: (sel: string) => {
            if (sel.includes('aisandbox-root')) return aiRoot;
            if (sel.includes('flow-loading-page')) {
              pollTick += 1;
              return pollTick < 2 ? loadingEl : null;
            }
            if (sel.includes('changelog-dialog')) {
              return pollTick >= 2 && !changelogCleared ? delayedChangelog : null;
            }
            if (sel.includes('flow-base-prompt-box')) {
              return pollTick >= 2 ? promptEl : null;
            }
            return null;
          },
          querySelectorAll: (sel: string) =>
            pollTick >= 2 && !changelogCleared && sel.includes('dialog') ? [delayedChangelog] : [],
          dispatchEvent: () => true,
        },
        setInterval,
        clearInterval,
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      });

      const hydratedRes = (await worker.call('ensureProjectWorkspace')) as { entered: boolean; url: string };
      expect(hydratedRes.entered).toBe(true);
      expect(pollTick).toBeGreaterThanOrEqual(2);
      expect(changelogCleared).toBe(true);
    }
  });

  it('studio--flow reads and configures <flow-duration-slider> (3..10s) for Omni 1.2 Flash', async () => {
    const dispatchedEvents: string[] = [];
    let overlayOpen = true;
    let triggerText = '视频 x1 6 秒';

    const valueNode = makeDomNode({ tagName: 'SPAN', className: 'duration-slider-value', textContent: '6 秒' });
    const rangeAttrs: Record<string, string> = {
      type: 'range',
      min: '0',
      max: '7',
      step: '1',
      value: '3',
      'aria-valuenow': '3',
      'aria-valuetext': '3',
      'aria-label': '时长',
    };
    const rangeInput = makeDomNode({
      tagName: 'INPUT',
      className: 'mdc-slider__input',
      attrs: rangeAttrs,
    }) as Record<string, unknown>;
    let sliderValue = '3';
    Object.defineProperty(rangeInput, 'value', {
      get: () => sliderValue,
      set: (v: string) => {
        sliderValue = String(v);
      },
      configurable: true,
    });
    let keyStepsSeen = 0;
    rangeInput.focus = () => undefined;
    rangeInput.dispatchEvent = (ev: { type?: string; key?: string }) => {
      const t = String(ev?.type || '');
      dispatchedEvents.push(t + (ev?.key ? `:${ev.key}` : ''));
      if (t === 'keydown' && ev?.key === 'ArrowRight') {
        keyStepsSeen += 1;
      }
      // Require both input event or ArrowRight step so Strategy 1/3 both work cleanly
      const idx = Number.parseFloat(sliderValue);
      if (Number.isFinite(idx) && (t === 'input' || t === 'change')) {
        const sec = Math.round(idx + 3);
        valueNode.textContent = `${sec} 秒`;
        triggerText = `视频 x1 ${sec} 秒`;
      }
      return true;
    };

    const matSlider = makeDomNode({ tagName: 'MAT-SLIDER', className: 'mat-mdc-slider duration-slider' });
    matSlider.getBoundingClientRect = () => ({ left: 100, top: 200, width: 140, height: 24 });
    const sliderHost = makeDomNode({ tagName: 'FLOW-DURATION-SLIDER' });
    sliderHost.querySelector = (sel: string) => {
      if (sel.includes('.duration-slider-value')) return valueNode;
      if (sel.includes('input')) return rangeInput as unknown as ReturnType<typeof makeDomNode>;
      if (sel.includes('mat-slider')) return matSlider;
      return null;
    };

    let menuOpen = false;
    const modelMenuItem = makeDomNode({
      tagName: 'BUTTON',
      role: 'menuitem',
      textContent: 'Omni 1.2 Flash 18 Credits',
      onClick: () => {
        menuOpen = false;
      },
    });
    const modelMenuPane = makeDomNode({ tagName: 'DIV', className: 'cdk-overlay-pane' });
    modelMenuPane.querySelector = (sel: string) =>
      sel.includes('menu') ? modelMenuItem : null;
    modelMenuPane.querySelectorAll = (sel: string) =>
      sel.includes('menu') ? [modelMenuItem] : [];

    const modelBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': '选择模型系列', 'aria-haspopup': 'menu' },
      textContent: 'Omni 1.2 Flash',
      onClick: () => {
        menuOpen = true;
      },
    });
    const overlay = makeDomNode({ tagName: 'DIV', className: 'settings-content-overlay' });
    overlay.querySelector = (sel: string) => {
      if (sel.includes('flow-duration-slider')) return sliderHost;
      if (sel.includes('选择模型系列') || sel.includes('model-select-trigger-content')) return modelBtn;
      if (sel.includes('.duration-slider-value')) return valueNode;
      return null;
    };
    overlay.querySelectorAll = (sel: string) => {
      if (sel.includes('flow-toggles') || sel.includes('radiogroup')) return [];
      if (sel.includes('button')) return [modelBtn];
      return [];
    };

    const triggerBtn = makeDomNode({
      tagName: 'BUTTON',
      className: 'settings-trigger-button',
      onClick: () => {
        overlayOpen = !overlayOpen;
      },
    });
    Object.defineProperty(triggerBtn, 'textContent', {
      get: () => triggerText,
      configurable: true,
    });

    const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
      location: { href: 'https://flow.google.com/project/p-slider', origin: 'https://flow.google.com', pathname: '/project/p-slider' },
      document: {
        title: 'Google Flow',
        body: { innerText: 'Google Flow', childNodes: [] },
        getElementById: () => null,
        querySelector: (sel: string) => {
          if (sel.includes('settings-content-overlay')) return overlayOpen ? overlay : null;
          if (sel.includes('settings-trigger-button')) return triggerBtn;
          if (sel.includes('aisandbox-root')) return overlay;
          if (sel.includes('flow-base-prompt-box')) return triggerBtn;
          return null;
        },
        querySelectorAll: (sel: string) =>
          menuOpen && sel.includes('.cdk-overlay-pane') ? [modelMenuPane] : [],
        dispatchEvent: (ev: { type?: string; key?: string }) => {
          if (ev?.type === 'keydown' && ev?.key === 'Escape') {
            if (menuOpen) {
              menuOpen = false;
            } else {
              overlayOpen = false;
            }
          }
          return true;
        },
      },
      Event: class FakeEvent {
        type: string;
        constructor(type: string) {
          this.type = type;
        }
      },
      KeyboardEvent: class FakeKeyboardEvent {
        type: string;
        key: string;
        constructor(type: string, init?: { key?: string }) {
          this.type = type;
          this.key = String(init?.key || '');
        }
      },
      setInterval,
      clearInterval,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });

    const probe = (await worker.call('probeAndApplyModel')) as { activeDurations: number[]; activeModelId: string };
    expect(probe.activeModelId).toBe('omni_1_2_flash');
    expect(probe.activeDurations).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);

    overlayOpen = true;
    const cfg = (await worker.call('configureGenerationSettings', {
      aspectRatio: '16:9',
      resolution: '720p',
      durationSec: 8,
      outputsPerPrompt: 1,
    })) as { ok: boolean; appliedDurationSec?: number | null; summaryText?: string };

    expect(cfg.ok).toBe(true);
    expect(cfg.appliedDurationSec).toBe(8);
    expect(cfg.summaryText).toContain('8 秒');
    expect(sliderValue).toBe('5');
    expect(dispatchedEvents).toContain('input');
    expect(dispatchedEvents).toContain('change');
    expect(keyStepsSeen).toBe(0);
  });

  it('studio--flow v1.3.5 blocks snatching old rotated-token tiles while in_progress renders or grid count has not grown', async () => {
    let editorText = '';
    const editorEl = {
      tagName: 'DIV',
      get textContent() {
        return editorText;
      },
      set textContent(v: string) {
        editorText = v;
      },
      replaceChildren: (node: { textContent?: string }) => {
        editorText = String(node?.textContent ?? '');
      },
      focus: () => undefined,
      dispatchEvent: () => true,
    };
    const submitBtnEl = makeDomNode({
      tagName: 'BUTTON',
      attrs: { type: 'submit' },
      onClick: () => {
        submitBtnEl.disabled = true;
      },
    });

    let tile2Src = 'https://flow.google.com/asb/OLD_TILE_2_BEFORE=mm';
    const oldTile1 = makeDomNode({ tagName: 'FLOW-VIDEO-TILE' });
    oldTile1.querySelectorAll = (sel: string) =>
      sel === 'img' ? [{ currentSrc: 'https://flow.google.com/asb/OLD_TILE_1=s512', getAttribute: () => 'https://flow.google.com/asb/OLD_TILE_1=s512' }] : [];

    const oldTile2 = makeDomNode({ tagName: 'FLOW-VIDEO-TILE' });
    oldTile2.querySelectorAll = (sel: string) =>
      sel === 'video'
        ? [{ currentSrc: tile2Src, getAttribute: () => tile2Src, duration: 6.014, querySelectorAll: () => [] }]
        : [];

    let newProgress = true;
    const newProgressBar = makeDomNode({ tagName: 'DIV', role: 'progressbar' });
    const newRealTile = makeDomNode({ tagName: 'FLOW-VIDEO-TILE' });
    newRealTile.textContent = '12%';
    newRealTile.innerText = '12%';
    newRealTile.querySelector = (sel: string) => (newProgress && sel.includes('progressbar') ? newProgressBar : null);
    newRealTile.querySelectorAll = (sel: string) =>
      sel === 'video' && !newProgress
        ? [{ currentSrc: 'https://flow.google.com/asb/NEW_REAL_4S=mm', getAttribute: () => 'https://flow.google.com/asb/NEW_REAL_4S=mm', duration: 4.017, querySelectorAll: () => [] }]
        : [];

    let tilesInDom: unknown[] = [oldTile1, oldTile2];
    const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
      location: { href: 'https://flow.google.com/project/p-guard', origin: 'https://flow.google.com', pathname: '/project/p-guard' },
      document: {
        title: 'Google Flow',
        body: { innerText: 'Flow workspace', childNodes: [] },
        createElement: () => ({ textContent: '' }),
        querySelector: (sel: string) => {
          if (sel.includes('.ProseMirror')) return editorEl;
          if (sel.includes('generate-icon-button')) return submitBtnEl;
          return null;
        },
        querySelectorAll: (sel: string) => {
          if (sel === 'flow-video-tile') return tilesInDom;
          return [];
        },
      },
      MouseEvent: class {},
      PointerEvent: class {},
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });

    const subRes = (await worker.call('fillPromptAndSubmit', {
      prompt: 'Burmese speech clip',
      deferClick: true,
      waitReadyMs: 300,
    })) as { ok: boolean; baselineTokens: string[]; baselineVideoTileCount?: number; baselineErrorTileCount: number };
    expect(subRes.ok).toBe(true);
    expect(subRes.baselineVideoTileCount).toBe(2);

    // (a) Old tile 2 rotates its /asb/ token while grid has NOT grown -> must stay 'waiting'
    tile2Src = 'https://flow.google.com/asb/ROTATED_AFTER_SUBMIT=mm';
    const waitRes = (await worker.call('pollGenerationStatus', {
      baselineTokens: subRes.baselineTokens,
      baselineVideoTileCount: subRes.baselineVideoTileCount,
      baselineErrorTileCount: subRes.baselineErrorTileCount,
    })) as { state: string };
    expect(waitRes.state).toBe('waiting');

    // (b) New in-progress tile appears at idx 0 AND another unexcluded rotated old tile is at idx 3 -> must return 'in_progress'
    const lateRotatedOldTile = makeDomNode({ tagName: 'FLOW-VIDEO-TILE' });
    lateRotatedOldTile.querySelectorAll = (sel: string) =>
      sel === 'video'
        ? [{ currentSrc: 'https://flow.google.com/asb/LATE_ROTATED_OLD=mm', getAttribute: () => 'https://flow.google.com/asb/LATE_ROTATED_OLD=mm', duration: 6.014, querySelectorAll: () => [] }]
        : [];
    tilesInDom = [newRealTile, oldTile1, oldTile2, lateRotatedOldTile];

    const progRes = (await worker.call('pollGenerationStatus', {
      baselineTokens: subRes.baselineTokens,
      baselineVideoTileCount: subRes.baselineVideoTileCount,
      baselineErrorTileCount: subRes.baselineErrorTileCount,
    })) as { state: string };
    expect(progRes.state).toBe('in_progress');

    // (c) New tile at idx 0 finishes -> now must claim ONLY the new idx 0 tile
    newProgress = false;
    newRealTile.textContent = '';
    newRealTile.innerText = '';
    const readyRes = (await worker.call('pollGenerationStatus', {
      baselineTokens: subRes.baselineTokens,
      baselineVideoTileCount: subRes.baselineVideoTileCount,
      baselineErrorTileCount: subRes.baselineErrorTileCount,
    })) as { state: string; tile?: { asbToken: string | null; durationSec: number | null } };
    expect(readyRes.state).toBe('ready');
    expect(readyRes.tile?.asbToken).toBe('asb:NEW_REAL_4S');
    expect(readyRes.tile?.durationSec).toBe(4.017);
  });

  it('studio--flow v1.3.6 reuses mounted frame chip matching grid aria-label asbToken and avoids empty-chip spam while crop dialog is visible', async () => {
    const asbSrc = 'https://flow.google.com/asb/ANqvLOYzC1IHTrP3nu3F';
    let slotCleared = 0;

    // 1. prepareFrameSlot reuses chip-container + cropped img[alt=""] matching grid tile aria-label
    {
      const chipImg = makeDomNode({
        tagName: 'IMG',
        className: 'chip-image cropped',
        attrs: { alt: '', src: asbSrc },
      });
      (chipImg as Record<string, unknown>)['currentSrc'] = asbSrc;
      const chipContainerBtn = makeDomNode({
        tagName: 'BUTTON',
        className: 'chip-container',
      });
      const removeBtn = makeDomNode({
        tagName: 'BUTTON',
        attrs: { 'aria-label': '移除' },
        onClick: () => {
          slotCleared += 1;
        },
      });
      const firstSlot = makeDomNode({
        tagName: 'DIV',
        className: 'frame-trigger',
      });
      firstSlot.querySelector = (sel: string) => {
        if (sel.includes('button.empty-chip')) return null;
        if (sel === 'img') return chipImg;
        return null;
      };
      firstSlot.querySelectorAll = (sel: string) => (sel.includes('button') ? [chipContainerBtn, removeBtn] : []);

      const gridImg = makeDomNode({
        tagName: 'IMG',
        attrs: { src: `${asbSrc}=s512` },
      });
      (gridImg as Record<string, unknown>)['currentSrc'] = `${asbSrc}=s512`;
      const gridContainer = makeDomNode({
        tagName: 'FLOW-GRID-TILE-CONTAINER',
        attrs: { 'aria-label': 'bc6fd3c2738da68ad5303e3d.png' },
      });
      gridContainer.querySelectorAll = (sel: string) => (sel === 'img' ? [gridImg] : []);

      const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
        location: {
          href: 'https://flow.google.com/project/584e5848',
          origin: 'https://flow.google.com',
          pathname: '/project/584e5848',
        },
        document: {
          title: 'Google Flow',
          body: { innerText: 'Google Flow', childNodes: [] },
          querySelector: () => null,
          querySelectorAll: (sel: string) => {
            if (sel.includes('.frame-trigger')) return [firstSlot];
            if (sel === 'flow-grid-tile-container') return [gridContainer];
            return [];
          },
          dispatchEvent: () => true,
        },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      });

      const prepRes = (await worker.call('prepareFrameSlot', {
        frameRole: 'first',
        fileName: 'bc6fd3c2738da68ad5303e3d.png',
        hintMediaId: null,
        hintSrc: null,
      })) as { mounted: boolean; reused: boolean; src: string | null };
      expect(prepRes.mounted).toBe(true);
      expect(prepRes.reused).toBe(true);
      expect(prepRes.src).toBe(asbSrc);
      expect(slotCleared).toBe(0);
    }

    // 2. finalizeFrameUpload holds off empty-chip clicks while crop dialog is visible, saves crop, and mounts
    {
      let cropOpen = true;
      let emptyChipClicks = 0;
      let mountedAfterSave = false;

      const emptyChipBtn = makeDomNode({
        tagName: 'BUTTON',
        className: 'empty-chip',
        onClick: () => {
          emptyChipClicks += 1;
        },
      });
      const mountedImg = makeDomNode({
        tagName: 'IMG',
        className: 'chip-image cropped',
        attrs: { alt: '', src: asbSrc },
      });
      (mountedImg as Record<string, unknown>)['currentSrc'] = asbSrc;

      const slotEl = makeDomNode({ tagName: 'DIV', className: 'frame-trigger' });
      slotEl.querySelector = (sel: string) => {
        if (sel.includes('button.empty-chip')) return mountedAfterSave ? null : emptyChipBtn;
        if (sel === 'img') return mountedAfterSave ? mountedImg : null;
        return null;
      };
      slotEl.querySelectorAll = (sel: string) =>
        sel.includes('button') ? (mountedAfterSave ? [] : [emptyChipBtn]) : [];

      const saveCropBtn = makeDomNode({
        tagName: 'BUTTON',
        textContent: '裁剪并保存',
        onClick: () => {
          cropOpen = false;
          mountedAfterSave = true;
        },
      });
      const cropDialog = makeDomNode({
        tagName: 'FLOW-INGREDIENT-CROP-DIALOG',
        role: 'dialog',
        textContent: '裁剪并保存',
      });
      cropDialog.querySelectorAll = (sel: string) => (sel.includes('button') ? [saveCropBtn] : []);

      const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
        location: {
          href: 'https://flow.google.com/project/584e5848',
          origin: 'https://flow.google.com',
          pathname: '/project/584e5848',
        },
        document: {
          title: 'Google Flow',
          body: { innerText: 'Google Flow', childNodes: [] },
          querySelector: () => null,
          querySelectorAll: (sel: string) => {
            if (sel.includes('.frame-trigger')) return [slotEl];
            if (sel.includes('flow-ingredient-crop-dialog') || sel.includes('dialog')) {
              return cropOpen ? [cropDialog] : [];
            }
            return [];
          },
          dispatchEvent: () => true,
        },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      });

      const finRes = (await worker.call('finalizeFrameUpload', {
        frameRole: 'first',
        fileName: 'bc6fd3c2738da68ad5303e3d.png',
        previousAssetUrls: [],
        waitMs: 4000,
      })) as { mounted: boolean; src: string | null };
      expect(finRes.mounted).toBe(true);
      expect(finRes.src).toBe(asbSrc);
      expect(emptyChipClicks).toBe(0);
    }
  });

  it('studio--flow v1.3.7 probes coordinate metadata (hasDurationControl, activeDurationSec, activeResolution) and skips duration controls on fixed-8s models', async () => {
    // Part A: Fixed-duration model (Veo 3.1 - Lite, no <flow-duration-slider>, no duration toggle)
    let overlayOpen = false;
    let menuOpen = false;
    const liteMenuItem = makeDomNode({
      tagName: 'BUTTON',
      role: 'menuitem',
      textContent: 'Veo 3.1 - Lite 10 Credits',
      onClick: () => {
        menuOpen = false;
      },
    });
    const liteMenuPane = makeDomNode({ tagName: 'DIV', className: 'cdk-overlay-pane' });
    liteMenuPane.querySelector = (sel: string) => (sel.includes('menu') ? liteMenuItem : null);
    liteMenuPane.querySelectorAll = (sel: string) => (sel.includes('menu') ? [liteMenuItem] : []);

    const res720Toggle = makeDomNode({
      tagName: 'MAT-BUTTON-TOGGLE',
      className: 'mat-button-toggle-checked',
      attrs: { 'aria-checked': 'true' },
      textContent: '720p',
    });
    const res1080Toggle = makeDomNode({
      tagName: 'MAT-BUTTON-TOGGLE',
      attrs: { 'aria-checked': 'false' },
      textContent: '1080p',
    });
    const resGroup = makeDomNode({
      tagName: 'FLOW-TOGGLES',
      attrs: { 'aria-label': '视频分辨率' },
    });
    resGroup.querySelectorAll = (sel: string) =>
      sel.includes('mat-button-toggle') || sel.includes('button')
        ? [res720Toggle, res1080Toggle]
        : [];

    const modelBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': '选择模型系列' },
      textContent: 'Veo 3.1 - Lite',
      onClick: () => {
        menuOpen = true;
      },
    });
    const overlay = makeDomNode({ tagName: 'DIV', className: 'settings-content-overlay' });
    overlay.querySelector = (sel: string) => {
      if (sel.includes('选择模型系列') || sel.includes('model-select-trigger-content')) return modelBtn;
      if (sel.includes('视频分辨率') || sel.includes('resolution')) return resGroup;
      return null;
    };
    overlay.querySelectorAll = (sel: string) => {
      if (sel.includes('flow-toggles') || sel.includes('radiogroup')) return [resGroup];
      if (sel.includes('button')) return [modelBtn];
      return [];
    };

    const triggerBtn = makeDomNode({
      tagName: 'BUTTON',
      className: 'settings-trigger-button',
      textContent: 'Veo 3.1 - Lite · 720p · x1',
      onClick: () => {
        overlayOpen = !overlayOpen;
      },
    });

    const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
      location: {
        href: 'https://flow.google.com/project/p-fixed-lite',
        origin: 'https://flow.google.com',
        pathname: '/project/p-fixed-lite',
      },
      document: {
        title: 'Google Flow',
        body: { innerText: 'Google Flow', childNodes: [] },
        getElementById: () => null,
        querySelector: (sel: string) => {
          if (sel.includes('settings-content-overlay')) return overlayOpen ? overlay : null;
          if (sel.includes('settings-trigger-button')) return triggerBtn;
          if (sel.includes('aisandbox-root')) return overlay;
          if (sel.includes('flow-base-prompt-box')) return triggerBtn;
          return null;
        },
        querySelectorAll: (sel: string) =>
          menuOpen && sel.includes('.cdk-overlay-pane') ? [liteMenuPane] : [],
        dispatchEvent: (ev: { type?: string; key?: string }) => {
          if (ev?.type === 'keydown' && ev?.key === 'Escape') {
            if (menuOpen) menuOpen = false;
            else overlayOpen = false;
          }
          return true;
        },
      },
      KeyboardEvent: class FakeKeyboardEvent {
        type: string;
        key: string;
        constructor(type: string, init?: { key?: string }) {
          this.type = type;
          this.key = String(init?.key || '');
        }
      },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });

    const probe = (await worker.call('probeAndApplyModel')) as {
      activeModelId: string | null;
      activeModelCost: number | null;
      hasDurationControl: boolean | null;
      activeDurationSec: number | null;
      activeResolution: string | null;
      activeDurations: number[];
      probedModels: Array<{ id: string | null; hasDurationControl?: boolean; supportedDurations?: number[] }>;
    };
    expect(probe.activeModelId).toBe('veo_3_1_lite');
    expect(probe.activeModelCost).toBe(10);
    expect(probe.hasDurationControl).toBe(false);
    expect(probe.activeDurationSec).toBe(8);
    expect(probe.activeResolution).toBe('720p');
    expect(probe.activeDurations).toEqual([8]);
    expect(probe.probedModels[0]?.hasDurationControl).toBe(false);
    expect(probe.probedModels[0]?.supportedDurations).toEqual([8]);

    const cfg = (await worker.call('configureGenerationSettings', {
      aspectRatio: '9:16',
      resolution: '720p',
      durationSec: 10,
      outputsPerPrompt: 1,
    })) as {
      ok: boolean;
      hasDurationControl?: boolean;
      appliedDurationSec?: number | null;
      activeResolution?: string | null;
    };
    expect(cfg.ok).toBe(true);
    expect(cfg.hasDurationControl).toBe(false);
    expect(cfg.appliedDurationSec).toBe(8);
    expect(cfg.activeResolution).toBe('720p');
  });

  it('studio--flow v1.3.7 enforces strict locked model selection and pre-submit 0-credit hard gate without clicking Generate', async () => {
    let overlayOpen = false;
    let menuOpen = false;
    let currentModelLabel = 'Omni 1.2 Flash';
    let currentCostText = '24 credits';
    let submitClicks = 0;
    let paidItemClicks = 0;
    let editorText = '';

    const editorEl = {
      tagName: 'DIV',
      get textContent() {
        return editorText;
      },
      set textContent(v: string) {
        editorText = v;
      },
      replaceChildren: (node: { textContent?: string }) => {
        editorText = String(node?.textContent ?? '');
      },
      focus: () => undefined,
      dispatchEvent: () => true,
    };

    const submitBtnEl = makeDomNode({
      tagName: 'BUTTON',
      className: 'generate-icon-button',
      attrs: { type: 'submit' },
      onClick: () => {
        submitClicks += 1;
        // Simulate real Flow SPA accepting the prompt by clearing editor text on click
        editorText = '';
      },
    });

    const paidOmniMenuItem = makeDomNode({
      tagName: 'BUTTON',
      role: 'menuitem',
      textContent: 'Omni 1.2 Flash 24 Credits',
      onClick: () => {
        paidItemClicks += 1;
        currentModelLabel = 'Omni 1.2 Flash';
        currentCostText = '24 credits';
        menuOpen = false;
      },
    });
    const disabledUnlimitedMenuItem = makeDomNode({
      tagName: 'BUTTON',
      role: 'menuitem',
      attrs: { 'aria-disabled': 'true' },
      textContent: 'Veo 3.1 - Lite [Lower Priority] 0 Credits',
    });
    const menuPane = makeDomNode({ tagName: 'DIV', className: 'cdk-overlay-pane' });
    menuPane.querySelector = (sel: string) => (sel.includes('menu') ? paidOmniMenuItem : null);
    menuPane.querySelectorAll = (sel: string) =>
      sel.includes('menu') ? [paidOmniMenuItem, disabledUnlimitedMenuItem] : [];

    const modelBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': '选择模型系列' },
      onClick: () => {
        menuOpen = true;
      },
    });
    Object.defineProperty(modelBtn, 'textContent', {
      get: () => currentModelLabel,
      configurable: true,
    });
    const costSpan = makeDomNode({ tagName: 'SPAN' });
    Object.defineProperty(costSpan, 'textContent', {
      get: () => currentCostText,
      configurable: true,
    });
    const overlay = makeDomNode({ tagName: 'DIV', className: 'settings-content-overlay' });
    overlay.querySelector = (sel: string) => {
      if (sel.includes('选择模型系列') || sel.includes('model-select-trigger-content')) return modelBtn;
      return null;
    };
    overlay.querySelectorAll = (sel: string) => {
      if (sel.includes('span')) return [costSpan];
      if (sel.includes('button')) return [modelBtn];
      return [];
    };

    const triggerBtn = makeDomNode({
      tagName: 'BUTTON',
      className: 'settings-trigger-button',
      textContent: '720p · x1',
      onClick: () => {
        overlayOpen = !overlayOpen;
      },
    });

    const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
      location: {
        href: 'https://flow.google.com/project/p-zero-gate',
        origin: 'https://flow.google.com',
        pathname: '/project/p-zero-gate',
      },
      document: {
        title: 'Google Flow',
        body: { innerText: 'Google Flow', childNodes: [] },
        createElement: () => ({ textContent: '' }),
        getElementById: () => null,
        querySelector: (sel: string) => {
          if (sel.includes('.ProseMirror')) return editorEl;
          if (sel.includes('generate-icon-button')) return submitBtnEl;
          if (sel.includes('settings-content-overlay')) return overlayOpen ? overlay : null;
          if (sel.includes('settings-trigger-button')) return triggerBtn;
          if (sel.includes('flow-base-prompt-box')) return triggerBtn;
          return null;
        },
        querySelectorAll: (sel: string) => {
          if (sel === 'flow-grid-tile-container' && submitClicks) return [{}];
          if (menuOpen && sel.includes('.cdk-overlay-pane')) return [menuPane];
          return [];
        },
        dispatchEvent: (ev: { type?: string; key?: string }) => {
          if (ev?.type === 'keydown' && ev?.key === 'Escape') {
            if (menuOpen) menuOpen = false;
            else overlayOpen = false;
          }
          return true;
        },
      },
      KeyboardEvent: class FakeKeyboardEvent {
        type: string;
        key: string;
        constructor(type: string, init?: { key?: string }) {
          this.type = type;
          this.key = String(init?.key || '');
        }
      },
      MouseEvent: class {},
      PointerEvent: class {},
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });

    // 1. Strict lock must NEVER fall back to paid Omni 1.2 Flash even if fallbackModelId is passed
    const probeLocked = (await worker.call('probeAndApplyModel', {
      primaryModelId: 'veo_3_1_lite_low_priority',
      fallbackModelId: 'omni_1_2_flash',
      locked: true,
      requireZeroCredits: true,
    })) as { activeModelId: string | null };
    expect(paidItemClicks).toBe(0);
    expect(probeLocked.activeModelId).toBe('omni_1_2_flash');

    // 2. Pre-submit 0-credit hard gate MUST abort without clicking Generate when page shows paid model (24 credits)
    const blockedRes = (await worker.call('fillPromptAndSubmit', {
      prompt: 'Zero credit guard test prompt',
      waitReadyMs: 300,
      expectedModelId: 'veo_3_1_lite_low_priority',
      strictModelLock: true,
      requireZeroCredits: true,
    })) as {
      ok: boolean;
      guardBlocked?: boolean;
      guardCode?: string;
      activeModelId?: string | null;
      activeModelCost?: number | null;
      error?: string;
    };
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.guardBlocked).toBe(true);
    expect(blockedRes.guardCode).toBe('FLOW_ZERO_CREDIT_GUARD_BLOCKED');
    expect(blockedRes.activeModelId).toBe('omni_1_2_flash');
    expect(blockedRes.activeModelCost).toBe(24);
    expect(submitClicks).toBe(0);

    // 3. Even if model label says Lower Priority, a positive credit cost (> 0) MUST STILL be blocked with 0 clicks
    currentModelLabel = 'Veo 3.1 - Lite [Lower Priority]';
    currentCostText = '5 credits';
    const costBlockedRes = (await worker.call('fillPromptAndSubmit', {
      prompt: 'Positive cost guard test prompt',
      waitReadyMs: 300,
      expectedModelId: 'veo_3_1_lite_low_priority',
      strictModelLock: true,
      requireZeroCredits: true,
    })) as { ok: boolean; guardBlocked?: boolean; guardCode?: string; activeModelCost?: number | null };
    expect(costBlockedRes.ok).toBe(false);
    expect(costBlockedRes.guardBlocked).toBe(true);
    expect(costBlockedRes.guardCode).toBe('FLOW_ZERO_CREDIT_GUARD_BLOCKED');
    expect(costBlockedRes.activeModelCost).toBe(5);
    expect(submitClicks).toBe(0);

    // 3b. Korean paid costs ending in 0 (`10 크레딧`, `30 크레딧`) MUST NEVER be misparsed as `0 크레딧`!
    currentModelLabel = 'Veo 3.1 - Lite [Lower Priority]';
    currentCostText = '생성 시 30 크레딧이 사용됩니다';
    const kr30BlockedRes = (await worker.call('fillPromptAndSubmit', {
      prompt: 'Korean 30 credit guard test prompt',
      waitReadyMs: 300,
      expectedModelId: 'veo_3_1_lite_low_priority',
      strictModelLock: true,
      requireZeroCredits: true,
    })) as { ok: boolean; guardBlocked?: boolean; guardCode?: string; activeModelCost?: number | null };
    expect(kr30BlockedRes.ok).toBe(false);
    expect(kr30BlockedRes.guardBlocked).toBe(true);
    expect(kr30BlockedRes.guardCode).toBe('FLOW_ZERO_CREDIT_GUARD_BLOCKED');
    expect(kr30BlockedRes.activeModelCost).toBe(30);
    expect(submitClicks).toBe(0);

    currentCostText = '생성 시 10 크레딧이 사용됩니다';
    const kr10BlockedRes = (await worker.call('fillPromptAndSubmit', {
      prompt: 'Korean 10 credit guard test prompt',
      waitReadyMs: 300,
      expectedModelId: 'veo_3_1_lite_low_priority',
      strictModelLock: true,
      requireZeroCredits: true,
    })) as { ok: boolean; guardBlocked?: boolean; guardCode?: string; activeModelCost?: number | null };
    expect(kr10BlockedRes.ok).toBe(false);
    expect(kr10BlockedRes.guardBlocked).toBe(true);
    expect(kr10BlockedRes.guardCode).toBe('FLOW_ZERO_CREDIT_GUARD_BLOCKED');
    expect(kr10BlockedRes.activeModelCost).toBe(10);
    expect(submitClicks).toBe(0);

    // 3c. Chinese `"生成将消耗 24 个点数"` must parse cleanly as 24 and block 0-credit gate
    currentCostText = '生成将消耗 24 个点数';
    const zh24BlockedRes = (await worker.call('fillPromptAndSubmit', {
      prompt: 'Chinese 24 credit guard test prompt',
      waitReadyMs: 300,
      expectedModelId: 'veo_3_1_lite_low_priority',
      strictModelLock: true,
      requireZeroCredits: true,
    })) as { ok: boolean; guardBlocked?: boolean; guardCode?: string; activeModelCost?: number | null };
    expect(zh24BlockedRes.ok).toBe(false);
    expect(zh24BlockedRes.guardBlocked).toBe(true);
    expect(zh24BlockedRes.activeModelCost).toBe(24);
    expect(submitClicks).toBe(0);

    // 4. Once page genuinely shows Veo 3.1 - Lite [Lower Priority] at 0 credits (also works with Korean 0 크레딧), guard passes and submits
    currentCostText = '생성 시 0 크레딧이 사용됩니다';
    const allowedRes = (await worker.call('fillPromptAndSubmit', {
      prompt: 'Allowed unlimited prompt',
      waitReadyMs: 300,
      expectedModelId: 'veo_3_1_lite_low_priority',
      strictModelLock: true,
      requireZeroCredits: true,
    })) as { ok: boolean; guardBlocked?: boolean };
    expect(allowedRes.ok).toBe(true);
    expect(allowedRes.guardBlocked).toBeUndefined();
    expect(submitClicks).toBe(1);
  });

  it('studio--flow handles Korean Ultra UI (Lower Priority isUnlimited=true, 4초/6초/8초 toggles, 0 크레딧)', async () => {
    let overlayOpen = false;
    let menuOpen = false;
    let selectedSec = 4;

    const makeToggle = (sec: number) => {
      const toggle = makeDomNode({
        tagName: 'MAT-BUTTON-TOGGLE',
        textContent: `${sec}초`,
        onClick: () => {
          selectedSec = sec;
        },
      });
      Object.defineProperty(toggle, 'classList', {
        get: () => ({
          contains: (cls: string) => cls === 'mat-button-toggle-checked' && selectedSec === sec,
        }),
        configurable: true,
      });
      return toggle;
    };
    const t4 = makeToggle(4);
    const t6 = makeToggle(6);
    const t8 = makeToggle(8);
    const durGroup = makeDomNode({
      tagName: 'MAT-BUTTON-TOGGLE-GROUP',
      attrs: { 'aria-label': '길이' },
    });
    durGroup.querySelectorAll = (sel: string) => (sel.includes('mat-button-toggle') ? [t4, t6, t8] : []);

    const lpMenuItem = makeDomNode({
      tagName: 'BUTTON',
      role: 'menuitem',
      textContent: 'Veo 3.1 - Lite [Lower Priority]',
    });
    const menuPane = makeDomNode({ tagName: 'DIV', className: 'cdk-overlay-pane' });
    menuPane.querySelector = () => lpMenuItem;
    menuPane.querySelectorAll = (sel: string) => (sel.includes('menu') ? [lpMenuItem] : []);

    const modelBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'model' },
      textContent: 'Veo 3.1 - Lite [Lower Priority]',
      onClick: () => {
        menuOpen = true;
      },
    });
    const costSpan = makeDomNode({
      tagName: 'SPAN',
      textContent: '생성 시 0 크레딧이 사용됩니다',
    });
    const overlay = makeDomNode({ tagName: 'DIV', className: 'settings-content-overlay' });
    overlay.querySelector = (sel: string) => {
      if (sel.includes('model')) return modelBtn;
      return null;
    };
    overlay.querySelectorAll = (sel: string) => {
      if (sel.includes('mat-button-toggle-group')) return [durGroup];
      if (sel.includes('span')) return [costSpan];
      if (sel.includes('button')) return [modelBtn];
      return [];
    };

    const triggerBtn = makeDomNode({
      tagName: 'BUTTON',
      className: 'settings-trigger-button',
      onClick: () => {
        overlayOpen = !overlayOpen;
      },
    });
    Object.defineProperty(triggerBtn, 'textContent', {
      get: () => `동영상 · 720p · ${selectedSec}초 x1`,
      configurable: true,
    });

    const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
      location: {
        href: 'https://flow.google.com/project/p-kr-ultra',
        origin: 'https://flow.google.com',
        pathname: '/project/p-kr-ultra',
      },
      document: {
        title: 'Google Flow',
        body: { innerText: 'Google Flow', childNodes: [] },
        createElement: () => ({ textContent: '' }),
        getElementById: () => null,
        querySelector: (sel: string) => {
          if (sel.includes('settings-content-overlay')) return overlayOpen ? overlay : null;
          if (sel.includes('settings-trigger-button')) return triggerBtn;
          return null;
        },
        querySelectorAll: (sel: string) => {
          if (menuOpen && sel.includes('.cdk-overlay-pane')) return [menuPane];
          return [];
        },
        dispatchEvent: (ev: { type?: string; key?: string }) => {
          if (ev?.type === 'keydown' && ev?.key === 'Escape') {
            if (menuOpen) menuOpen = false;
            else overlayOpen = false;
          }
          return true;
        },
      },
      KeyboardEvent: class FakeKeyboardEvent {
        type: string;
        key: string;
        constructor(type: string, init?: { key?: string }) {
          this.type = type;
          this.key = String(init?.key || '');
        }
      },
      MouseEvent: class {},
      PointerEvent: class {},
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });

    const probed = (await worker.call('probeAndApplyModel', {
      primaryModelId: 'veo_3_1_lite_low_priority',
      locked: true,
    })) as {
      activeModelId: string | null;
      activeModelCost: number | null;
      hasDurationControl: boolean | null;
      activeDurationSec: number | null;
      activeDurations: number[];
      probedModels: Array<{ id: string | null; isUnlimited?: boolean }>;
    };

    expect(probed.activeModelId).toBe('veo_3_1_lite_low_priority');
    expect(probed.activeModelCost).toBe(0);
    expect(probed.hasDurationControl).toBe(true);
    expect(probed.activeDurationSec).toBe(4);
    expect(probed.activeDurations).toEqual([4, 6, 8]);
    expect(probed.probedModels[0]?.isUnlimited).toBe(true);

    const cfgRes = (await worker.call('configureGenerationSettings', {
      aspectRatio: '9:16',
      resolution: '720p',
      durationSec: 8,
      outputsPerPrompt: 1,
    })) as { ok: boolean; appliedDurationSec?: number | null; hasDurationControl?: boolean };

    expect(cfgRes.ok).toBe(true);
    expect(cfgRes.hasDurationControl).toBe(true);
    expect(cfgRes.appliedDurationSec).toBe(8);
    expect(selectedSec).toBe(8);
  });

  it('studio--flow skipModelProbeIfCached does NOT misclassify <=100-credit Ultra/Pro accounts as free, and parses Korean 30 크레딧 accurately', async () => {
    let overlayOpen = false;
    let menuOpen = false;

    const omniMenuItem = makeDomNode({
      tagName: 'BUTTON',
      role: 'menuitem',
      textContent: 'Omni 1.2 Flash 30 크레딧',
    });
    const menuPane = makeDomNode({ tagName: 'DIV', className: 'cdk-overlay-pane' });
    menuPane.querySelector = () => omniMenuItem;
    menuPane.querySelectorAll = (sel: string) => (sel.includes('menu') ? [omniMenuItem] : []);

    const modelBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'model' },
      textContent: 'Omni 1.2 Flash',
      onClick: () => {
        menuOpen = true;
      },
    });
    const iconFramesBtn = makeDomNode({
      tagName: 'BUTTON',
      textContent: 'crop_freeFrames',
    });
    const costSpan = makeDomNode({
      tagName: 'SPAN',
      textContent: '생성 시 30 크레딧이 사용됩니다',
    });
    const overlay = makeDomNode({ tagName: 'DIV', className: 'settings-content-overlay' });
    overlay.querySelector = (sel: string) => (sel.includes('model') ? modelBtn : null);
    overlay.querySelectorAll = (sel: string) => {
      if (sel.includes('span')) return [iconFramesBtn, costSpan];
      if (sel.includes('button')) return [modelBtn];
      return [];
    };
    const triggerBtn = makeDomNode({
      tagName: 'BUTTON',
      className: 'settings-trigger-button',
      textContent: '동영상 · 720p · 10초 x1',
      onClick: () => {
        overlayOpen = !overlayOpen;
      },
    });
    const creditsSpan = makeDomNode({ tagName: 'SPAN', className: 'credits-count', textContent: '54' });

    const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
      location: {
        href: 'https://flow.google.com/project/p-kr-30',
        origin: 'https://flow.google.com',
        pathname: '/project/p-kr-30',
      },
      document: {
        title: 'Google Flow',
        body: { innerText: 'Google Flow', childNodes: [] },
        createElement: () => ({ textContent: '' }),
        getElementById: () => null,
        querySelector: (sel: string) => {
          if (sel === 'span.credits-count') return creditsSpan;
          if (sel.includes('og-profile-acct')) {
            return { getAttribute: () => 'ultra54@gmail.com' };
          }
          if (sel.includes('settings-content-overlay')) return overlayOpen ? overlay : null;
          if (sel.includes('settings-trigger-button')) return triggerBtn;
          return null;
        },
        querySelectorAll: (sel: string) => {
          if (menuOpen && sel.includes('.cdk-overlay-pane')) return [menuPane];
          return [];
        },
        dispatchEvent: (ev: { type?: string; key?: string }) => {
          if (ev?.type === 'keydown' && ev?.key === 'Escape') {
            if (menuOpen) menuOpen = false;
            else overlayOpen = false;
          }
          return true;
        },
      },
      KeyboardEvent: class FakeKeyboardEvent {
        type: string;
        key: string;
        constructor(type: string, init?: { key?: string }) {
          this.type = type;
          this.key = String(init?.key || '');
        }
      },
      MouseEvent: class {},
      PointerEvent: class {},
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });

    // 1. Refresh credits with skipModelProbeIfCached=true at 54 credits must return planTier='unknown' (NOT 'free')
    const refreshed = (await worker.call('refreshCredits', {
      skipModelProbeIfCached: true,
    })) as { creditsBalance: number | null; planTier: string };
    expect(refreshed.creditsBalance).toBe(54);
    expect(refreshed.planTier).toBe('unknown');

    // 2. Full probe of Omni 1.2 Flash at 30 크레딧 must parse activeModelCost=30 and isUnlimited=false!
    const probed = (await worker.call('probeAndApplyModel', {
      primaryModelId: 'omni_1_2_flash',
    })) as {
      activeModelId: string | null;
      activeModelCost: number | null;
      probedModels: Array<{ id: string | null; creditCost: number | null; isUnlimited?: boolean }>;
    };
    expect(probed.activeModelId).toBe('omni_1_2_flash');
    expect(probed.activeModelCost).toBe(30);
    expect(probed.probedModels[0]?.creditCost).toBe(30);
    expect(probed.probedModels[0]?.isUnlimited).toBe(false);
  });
});
