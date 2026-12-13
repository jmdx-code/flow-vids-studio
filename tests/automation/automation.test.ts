import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  CdpSessionRelay,
  type CdpBridgeTransport,
} from '../../src/infrastructure/bridge/cdp-session-relay.js';
import { compareSemver } from '../../src/infrastructure/bridge/extension-updates.js';
import {
  WsGateway,
  type BridgeCdpDetachedEvent,
  type BridgeCdpEvent,
  type BridgeDownloadEvent,
} from '../../src/infrastructure/bridge/ws-gateway.js';
import {
  FlowAutomationDriver,
  classifyFlowHttpError,
  matchFlowModelOption,
  normalizeFlowMediaUrlKey,
  parseFlowCreditText,
  validateFlowLocalAssetPath,
} from '../../src/infrastructure/automation/flow-driver.js';
import {
  VidsAutomationDriver,
  buildVidsDismissPopupsScript,
  buildVidsCheckImagePreviewScript,
  buildVidsInjectPromptScript,
  buildVidsPrepareSidebarScript,
  buildVidsProbeScript,
  buildVidsSettingsScript,
  clampVidsDurationSec,
  classifyVidsHttpError,
  parseVidsQuotaMessage,
} from '../../src/infrastructure/automation/vids-driver.js';
import type { FlowModelId } from '../../src/shared/platform-models.js';
import type { TabWorkerCluster, TabWorkerHandle } from '../../src/infrastructure/bridge/tab-worker-cluster.js';

// ============================================================================
// Helper: Mock CdpBridgeTransport for deterministic Flow & Vids driver tests
// ============================================================================

interface RecordedCommand {
  clientId: string;
  command: string;
  payload: Record<string, unknown>;
}

class MockBridgeTransport extends EventEmitter implements CdpBridgeTransport {
  public readonly commands: RecordedCommand[] = [];
  public readonly evaluatedExpressions: string[] = [];
  public readonly uploadedFiles: string[][] = [];
  public readonly getResponseBodyCalls: Array<{ requestId: string; afterLoadingFinished: boolean }> =
    [];
  public attachedTabs = new Set<number>();
  public openTempTabs = new Set<number>();
  private nextTempTabId = 900;
  private nextDownloadId = 500;
  private evaluateHandler: (
    expression: string,
    tabId: number,
  ) => unknown | Promise<unknown>;
  private responseBodies = new Map<string, { body: string; base64Encoded?: boolean }>();
  private finishedRequests = new Set<string>();

  constructor(
    evaluateHandler: (expression: string, tabId: number) => unknown | Promise<unknown>,
  ) {
    super();
    this.evaluateHandler = evaluateHandler;
  }

  public setResponseBody(requestId: string, body: string, base64Encoded = false): void {
    this.responseBodies.set(requestId, { body, base64Encoded });
  }

  public emitCdpEvent(clientId: string, tabId: number, method: string, params: Record<string, unknown>): void {
    if (method === 'Network.loadingFinished' && typeof params['requestId'] === 'string') {
      this.finishedRequests.add(params['requestId']);
    }
    const ev: BridgeCdpEvent = { clientId, tabId, method, params };
    this.emit('cdpEvent', ev);
  }

  public emitCdpDetached(clientId: string, tabId: number, reason: string): void {
    const ev: BridgeCdpDetachedEvent = { clientId, tabId, reason };
    this.emit('cdpDetached', ev);
  }

  public emitDownloadEvent(ev: BridgeDownloadEvent): void {
    this.emit('downloadEvent', ev);
  }

  public async sendCommand<T = unknown>(
    clientId: string,
    command: string,
    payload: Record<string, unknown> = {},
  ): Promise<T> {
    this.commands.push({ clientId, command, payload });

    switch (command) {
      case 'tabs.openTemp': {
        const tabId = this.nextTempTabId++;
        this.openTempTabs.add(tabId);
        return { tabId, url: String(payload['url'] ?? 'about:blank') } as T;
      }
      case 'tabs.closeTemp': {
        const tabId = Number(payload['tabId']);
        this.openTempTabs.delete(tabId);
        return { closed: true, tabId } as T;
      }
      case 'cdp.attach': {
        const tabId = Number(payload['tabId']);
        this.attachedTabs.add(tabId);
        return { attached: true, tabId } as T;
      }
      case 'cdp.detach': {
        const tabId = Number(payload['tabId']);
        this.attachedTabs.delete(tabId);
        return { detached: true, tabId } as T;
      }
      case 'cdp.send': {
        const tabId = Number(payload['tabId']);
        const method = String(payload['method']);
        const params = (payload['params'] ?? {}) as Record<string, unknown>;

        if (method === 'Network.enable' || method === 'Runtime.enable') {
          return { result: {} } as T;
        }
        if (method === 'Network.getResponseBody') {
          const reqId = String(params['requestId'] ?? '');
          const afterLoadingFinished = this.finishedRequests.has(reqId);
          this.getResponseBodyCalls.push({ requestId: reqId, afterLoadingFinished });
          if (!afterLoadingFinished) {
            throw new Error('No data found for resource with given identifier');
          }
          const saved = this.responseBodies.get(reqId);
          return {
            result: {
              body: saved?.body ?? '',
              base64Encoded: Boolean(saved?.base64Encoded),
            },
          } as T;
        }
        if (method === 'Runtime.evaluate') {
          const expression = String(params['expression'] ?? '');
          this.evaluatedExpressions.push(expression);
          const value = await this.evaluateHandler(expression, tabId);
          return { result: { result: { type: typeof value, value } } } as T;
        }
        return { result: {} } as T;
      }
      case 'upload.fileChooser':
      case 'upload.dragDrop': {
        const files = Array.isArray(payload['files'])
          ? (payload['files'] as string[])
          : [];
        this.uploadedFiles.push(files);
        return {
          ok: true,
          method: command === 'upload.fileChooser' ? 'file_chooser' : 'native_drag',
          filesCount: files.length,
        } as T;
      }
      case 'download.start': {
        const downloadId = this.nextDownloadId++;
        const filename = String(payload['filename'] ?? 'clip.mp4');
        const correlationId =
          typeof payload['correlationId'] === 'string' ? payload['correlationId'] : undefined;
        const mediaId = typeof payload['mediaId'] === 'string' ? payload['mediaId'] : undefined;
        const resolvedPath = path.join('D:\\Downloads', filename.replace(/\//g, path.sep));
        queueMicrotask(() => {
          this.emitDownloadEvent({
            clientId,
            downloadId,
            correlationId,
            mediaId,
            filename: resolvedPath,
            state: 'complete',
            bytesReceived: 1_048_576,
            totalBytes: 1_048_576,
          });
        });
        return { downloadId, filename } as T;
      }
      case 'download.status': {
        return {
          downloadId: Number(payload['downloadId']),
          state: 'in_progress',
        } as T;
      }
      default:
        throw new Error(`Unhandled mock command: ${command}`);
    }
  }
}

function waitForWsOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (err) => reject(err));
  });
}

function waitForNextMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    ws.once('message', (data) => {
      try {
        resolve(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    ws.once('error', reject);
  });
}

// ============================================================================
// 1. WsGateway + CdpSessionRelay End-to-End Integration Tests
// ============================================================================

describe('WsGateway & CdpSessionRelay end-to-end', () => {
  const gatewaysToClose: WsGateway[] = [];
  const socketsToClose: WebSocket[] = [];

  afterEach(async () => {
    for (const ws of socketsToClose.splice(0)) {
      try {
        ws.terminate();
      } catch {
        // Ignore.
      }
    }
    for (const gw of gatewaysToClose.splice(0)) {
      await gw.close();
    }
  });

  it('connects mock extension -> hello/welcome -> heartbeat -> RPC -> CDP events -> cleanup -> disconnect', async () => {
    const gateway = new WsGateway({
      port: 0,
      host: '127.0.0.1',
      sessionToken: 'secret-test-token-123',
      leaseTimeoutMs: 5_000,
      heartbeatIntervalMs: 1_500,
    });
    gatewaysToClose.push(gateway);
    const addr = await gateway.start();
    const wsUrl = `ws://${addr.host}:${addr.port}${addr.path}`;

    const connectedEvents: string[] = [];
    const updatedEvents: string[] = [];
    const disconnectedEvents: Array<{ clientId: string; reason: string }> = [];

    gateway.on('clientConnected', (client) => connectedEvents.push(client.clientId));
    gateway.on('clientUpdated', (client) => updatedEvents.push(`${client.clientId}:${client.pageMode}:${client.tabId}`));
    gateway.on('clientDisconnected', (ev) => disconnectedEvents.push(ev));

    const ws = new WebSocket(wsUrl, {
      headers: {
        Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
      },
    });
    socketsToClose.push(ws);
    await waitForWsOpen(ws);

    // Handle incoming commands from desktop like the real MV3 worker
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      if (msg['type'] !== 'command') return;
      const requestId = String(msg['requestId']);
      const command = String(msg['command']);
      const payload = (msg['payload'] ?? {}) as Record<string, unknown>;

      if (command === 'cdp.attach') {
        ws.send(JSON.stringify({ type: 'response', requestId, ok: true, data: { attached: true, tabId: payload['tabId'] } }));
      } else if (command === 'cdp.detach') {
        ws.send(JSON.stringify({ type: 'response', requestId, ok: true, data: { detached: true, tabId: payload['tabId'] } }));
      } else if (command === 'cdp.send') {
        const method = String(payload['method']);
        if (method === 'Runtime.evaluate') {
          ws.send(JSON.stringify({ type: 'response', requestId, ok: true, data: { result: { result: { type: 'number', value: 42 } } } }));
        } else {
          ws.send(JSON.stringify({ type: 'response', requestId, ok: true, data: { result: { ok: true } } }));
        }
      } else if (command === 'cleanup') {
        ws.send(JSON.stringify({ type: 'response', requestId, ok: true, data: { detachedTabIds: [101], closedTabIds: [202] } }));
      } else if (command === 'fail.test') {
        ws.send(JSON.stringify({ type: 'response', requestId, ok: false, error: 'Simulated RPC failure' }));
      }
    });

    const welcomePromise = waitForNextMessage(ws);
    ws.send(
      JSON.stringify({
        type: 'hello',
        protocolVersion: 1,
        clientId: 'ext-client-1',
        extensionVersion: '1.0.0',
        pageMode: 'flow',
        pageUrl: 'https://flow.google.com/project/proj-1',
        tabId: 101,
        token: 'secret-test-token-123',
      }),
    );

    const welcome = await welcomePromise;
    expect(welcome['type']).toBe('welcome');
    expect(welcome['clientId']).toBe('ext-client-1');
    expect(connectedEvents).toEqual(['ext-client-1']);
    expect(gateway.listClients()).toHaveLength(1);
    expect(gateway.getClient('ext-client-1')?.pageMode).toBe('flow');

    // Heartbeat updates mode & email
    ws.send(
      JSON.stringify({
        type: 'heartbeat',
        clientId: 'ext-client-1',
        timestamp: Date.now(),
        pageMode: 'vids',
        pageUrl: 'https://docs.google.com/videos/d/vid-1/edit',
        tabId: 102,
        email: 'creator@example.com',
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(updatedEvents).toContain('ext-client-1:vids:102');
    expect(gateway.getClient('ext-client-1')?.email).toBe('creator@example.com');

    // Verify RPC error propagation
    await expect(gateway.sendCommand('ext-client-1', 'fail.test', {})).rejects.toThrow(
      'Simulated RPC failure',
    );

    // Verify CdpSessionRelay attach, evaluate, filtered event routing, and guaranteed detach
    const cdp = new CdpSessionRelay(gateway, 'ext-client-1', 102);
    const receivedNetworkUrls: string[] = [];

    const evalAnswer = await cdp.withAttached(async (session) => {
      session.on('Network.responseReceived', (params) => {
        const res = params['response'] as { url?: string } | undefined;
        if (res?.url) receivedNetworkUrls.push(res.url);
      });

      // Emit matching tab event + non-matching tab event
      ws.send(
        JSON.stringify({
          type: 'cdp_event',
          clientId: 'ext-client-1',
          tabId: 999,
          method: 'Network.responseReceived',
          params: { response: { url: 'https://ignored.example/other-tab' } },
        }),
      );
      ws.send(
        JSON.stringify({
          type: 'cdp_event',
          clientId: 'ext-client-1',
          tabId: 102,
          method: 'Network.responseReceived',
          params: { response: { url: 'https://flow.google.com/_/LabsFlowUi/data/batchexecute' } },
        }),
      );

      await new Promise((r) => setTimeout(r, 40));
      return session.evaluate<number>('21 * 2');
    });

    expect(evalAnswer).toBe(42);
    expect(cdp.isAttached()).toBe(false);
    expect(receivedNetworkUrls).toEqual(['https://flow.google.com/_/LabsFlowUi/data/batchexecute']);

    // Verify cleanupClient command
    const cleaned = await gateway.cleanupClient('ext-client-1', true);
    expect(cleaned).toEqual({ detachedTabIds: [101], closedTabIds: [202] });

    // Clean disconnect
    ws.close(1000, 'client_done');
    await new Promise((r) => setTimeout(r, 60));
    expect(gateway.listClients()).toHaveLength(0);
    expect(disconnectedEvents).toHaveLength(1);
    expect(disconnectedEvents[0]?.clientId).toBe('ext-client-1');
  });

  it('rejects disallowed web origins and invalid tokens, and expires silent leases', async () => {
    const gateway = new WsGateway({
      port: 0,
      host: '127.0.0.1',
      sessionToken: 'expected-token',
      leaseTimeoutMs: 220,
      leaseSweepIntervalMs: 60,
    });
    gatewaysToClose.push(gateway);
    const addr = await gateway.start();
    const wsUrl = `ws://${addr.host}:${addr.port}${addr.path}`;

    // 1. Disallowed cross-site web origin must be rejected on HTTP upgrade (403)
    const evilWs = new WebSocket(wsUrl, {
      headers: { Origin: 'https://evil.example.com' },
    });
    socketsToClose.push(evilWs);
    await expect(waitForWsOpen(evilWs)).rejects.toThrow(/403|unexpected server response/i);

    // 2. Wrong token closes with 4001 UNAUTHORIZED
    const badTokenWs = new WebSocket(wsUrl);
    socketsToClose.push(badTokenWs);
    await waitForWsOpen(badTokenWs);
    const badCloseCode = await new Promise<number>((resolve) => {
      badTokenWs.once('close', (code) => resolve(code));
      badTokenWs.send(
        JSON.stringify({
          type: 'hello',
          clientId: 'bad-token-client',
          token: 'wrong-token',
        }),
      );
    });
    expect(badCloseCode).toBe(4001);

    // 3. Silent client lease expires cleanly & rejects pending RPC
    const disconnected: Array<{ clientId: string; reason: string }> = [];
    gateway.on('clientDisconnected', (ev) => disconnected.push(ev));

    const silentWs = new WebSocket(wsUrl);
    socketsToClose.push(silentWs);
    await waitForWsOpen(silentWs);
    const welcomeP = waitForNextMessage(silentWs);
    silentWs.send(
      JSON.stringify({
        type: 'hello',
        clientId: 'silent-client',
        pageMode: 'flow',
        pageUrl: 'https://flow.google.com/',
        tabId: 11,
        token: 'expected-token',
      }),
    );
    await welcomeP;

    const pendingRpc = gateway.sendCommand('silent-client', 'tabs.list', {}, 5_000);
    await expect(pendingRpc).rejects.toThrow(/lease_timeout|aborted/i);
    expect(disconnected.some((d) => d.clientId === 'silent-client' && d.reason === 'lease_timeout')).toBe(true);
    expect(gateway.listClients()).toHaveLength(0);

    // 4. Active client sending heartbeats faster than heartbeatIntervalMs avoids ping spam and stays connected
    const activeWs = new WebSocket(wsUrl);
    socketsToClose.push(activeWs);
    await waitForWsOpen(activeWs);
    const activeWelcomeP = waitForNextMessage(activeWs);
    activeWs.send(
      JSON.stringify({
        type: 'hello',
        clientId: 'active-hb-client',
        pageMode: 'flow',
        pageUrl: 'https://flow.google.com/',
        tabId: 12,
        token: 'expected-token',
      }),
    );
    await activeWelcomeP;

    let pingCount = 0;
    activeWs.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8')) as { type?: string };
        if (msg.type === 'ping') pingCount += 1;
      } catch {
        // Ignore
      }
    });
    const hbInterval = setInterval(() => {
      if (activeWs.readyState === WebSocket.OPEN) {
        activeWs.send(
          JSON.stringify({
            type: 'heartbeat',
            clientId: 'active-hb-client',
            timestamp: Date.now(),
            pageMode: 'flow',
            tabId: 12,
          }),
        );
      }
    }, 100);
    try {
      await new Promise((r) => setTimeout(r, 750));
    } finally {
      clearInterval(hbInterval);
    }
    expect(pingCount).toBe(0);
    expect(gateway.isClientConnected('active-hb-client')).toBe(true);
  });
});

// ============================================================================
// 2. Flow Driver Unit & Isolated-Worker Tests
// ============================================================================

describe('FlowAutomationDriver & parsers', () => {
  let tmpDir = '';
  let startImgPath = '';

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fvs-flow-test-'));
    startImgPath = path.join(tmpDir, 'scene_01.png');
    await fs.writeFile(startImgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  afterEach(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('matches all Flow models strictly (Omni 1.2 vs 1.1, Lite vs Lower Priority, and dynamic models)', () => {
    const cases: Array<{ modelId: FlowModelId; displayName?: string; good: string[]; bad: string[] }> = [
      {
        modelId: 'omni_1_2_flash',
        good: ['Omni 1.2 Flash', 'Omni Flash 1.2 (Beta)'],
        bad: ['Omni 1.1 Flash', 'Veo 3.1 - Fast', 'Veo 3.1 - Lite', 'Veo 2'],
      },
      {
        modelId: 'omni_1_1_flash',
        good: ['Omni 1.1 Flash', 'Omni 1.1 Flash (Beta)'],
        bad: ['Omni 1.2 Flash', 'Veo 3.1 - Fast', 'Veo 3.1 - Lite', 'Veo 2'],
      },
      {
        modelId: 'veo_3_1_lite',
        good: ['Veo 3.1 - Lite', 'Veo 3.1 Lite'],
        bad: [
          'Veo 3.1 - Lite [Lower Priority]',
          'Veo 3.1 - Lite (低优先级)',
          'Veo 3.1 - Fast',
          'Omni 1.2 Flash',
        ],
      },
      {
        modelId: 'veo_3_1_lite_low_priority',
        good: [
          'Veo 3.1 - Lite [Lower Priority]',
          'Veo 3.1 - Lite [低优先级]',
          'Veo 3.1 Lite lower priority',
        ],
        bad: ['Veo 3.1 - Lite', 'Veo 3.1 - Fast', 'Veo 3.1 - Quality'],
      },
      {
        modelId: 'veo_3_1_fast_low_priority',
        good: [
          'Veo 3.1 - Fast [Lower Priority]',
          'Veo 3.1 - Fast (Unlimited)',
        ],
        bad: ['Veo 3.1 - Fast', 'Veo 3.1 - Lite', 'Veo 3.1 - Lite [Lower Priority]'],
      },
      {
        modelId: 'veo_3_1_fast',
        good: ['Veo 3.1 - Fast', 'Veo 3.1 Fast'],
        bad: ['Veo 3.1 - Fast [Lower Priority]', 'Veo 3.1 - Lite', 'Veo 3.1 - Quality'],
      },
      {
        modelId: 'veo_3_1_quality',
        good: ['Veo 3.1 - Quality', 'Veo 3.1 Quality'],
        bad: ['Veo 3.1 - Fast', 'Veo 3.1 - Lite', 'Veo 2'],
      },
      {
        modelId: 'veo_2',
        good: ['Veo 2', 'veo_2'],
        bad: ['Veo 3.1 - Fast', 'Veo 3.1 - Lite', 'Omni 1.2 Flash'],
      },
      {
        modelId: 'flow_omni_1_3_pro',
        displayName: 'Omni 1.3 Pro',
        good: ['Omni 1.3 Pro', 'Omni 1.3 Pro (New)'],
        bad: ['Omni 1.2 Flash', 'Veo 3.1 - Lite'],
      },
    ];

    for (const testCase of cases) {
      for (const label of testCase.good) {
        expect(matchFlowModelOption(testCase.modelId, label, testCase.displayName)).toBe(true);
      }
      for (const label of testCase.bad) {
        expect(matchFlowModelOption(testCase.modelId, label, testCase.displayName)).toBe(false);
      }
    }
  });

  it('parses Flow credits across DOM formats and rejects invalid values', () => {
    expect(parseFlowCreditText('240')).toBe(240);
    expect(parseFlowCreditText('1,250 credits')).toBe(1250);
    expect(parseFlowCreditText('剩余点数: 120')).toBe(120);
    expect(parseFlowCreditText('50 點', true)).toBe(50);
    expect(parseFlowCreditText('0 credits', true)).toBe(0);
    expect(parseFlowCreditText('240', true)).toBeNull();
    expect(parseFlowCreditText('-10 credits')).toBeNull();
    expect(parseFlowCreditText('')).toBeNull();
  });

  it('normalizes Flow /asb/, /video/, labs.google, and lh3.googleusercontent.com URLs into cross-variant keys', () => {
    expect(normalizeFlowMediaUrlKey('https://flow.google.com/asb/TOKEN_ABC_123=s512?authuser=0#frag')).toBe(
      'asb:TOKEN_ABC_123',
    );
    expect(normalizeFlowMediaUrlKey('https://cdn.flow.google.com/asb/TOKEN_ABC_123=mm,22,15')).toBe(
      'asb:TOKEN_ABC_123',
    );
    expect(normalizeFlowMediaUrlKey('https://labs.google/asb/LABS_TOK_1=s512?foo=1')).toBe(
      'asb:LABS_TOK_1',
    );
    expect(normalizeFlowMediaUrlKey('https://labs.google/fx/asb/LABS_FX_TOK_2=mm,22,15')).toBe(
      'asb:LABS_FX_TOK_2',
    );
    expect(normalizeFlowMediaUrlKey('https://lh3.googleusercontent.com/asb/ANqvLO_LIVE_TOK_12345')).toBe(
      'asb:ANqvLO_LIVE_TOK_12345',
    );
    expect(normalizeFlowMediaUrlKey('https://flow-content.google/video/vid_uuid_999?sig=old')).toBe(
      'video:vid_uuid_999',
    );
    expect(
      normalizeFlowMediaUrlKey(
        'https://storage.googleapis.com/flow-bucket/proj/video/123e4567-e89b-12d3-a456-426614174000.mp4?token=abc',
      ),
    ).toBe('video:123e4567-e89b-12d3-a456-426614174000');
    expect(
      normalizeFlowMediaUrlKey('https://labs.google/fx/api/trpc/media.getMediaUrlRedirect?name=foo'),
    ).toBe('https://labs.google/fx/api/trpc/media.getMediaUrlRedirect');
    expect(normalizeFlowMediaUrlKey('not-a-url')).toBeNull();
    const shared = 'https://contribution-rt.usercontent.google.com/download';
    const clip = normalizeFlowMediaUrlKey(shared + '?id=a&signature=private');
    expect(clip).toMatch(/^vids:[a-f0-9]{64}$/);
    expect(clip).toBe(normalizeFlowMediaUrlKey(shared + '?id=a&signature=private#t=1'));
    expect(clip).not.toBe(normalizeFlowMediaUrlKey(shared + '?id=b&signature=private'));
    expect(normalizeFlowMediaUrlKey(shared)).toBeNull();
    expect(normalizeFlowMediaUrlKey('blob:https://flow.google.com/123')).toBeNull();
  });

  it('classifies Flow HTTP 429 / 403 / 401 / 500 errors accurately', () => {
    expect(classifyFlowHttpError(429)?.failoverCode).toBe('rate_limited');
    expect(classifyFlowHttpError(429, 'Insufficient credits remaining')?.failoverCode).toBe(
      'credits_exhausted',
    );
    expect(classifyFlowHttpError(403, 'Content policy violation detected')?.failoverCode).toBe(
      'policy_violation',
    );
    expect(classifyFlowHttpError(403, 'Unusual activity detected')?.failoverCode).toBe(
      'unusual_activity',
    );
    expect(classifyFlowHttpError(403)?.failoverCode).toBe('auth_expired');
    expect(classifyFlowHttpError(401)?.failoverCode).toBe('auth_expired');
    const serverErr = classifyFlowHttpError(503);
    expect(serverErr?.failoverCode).toBe('server_error');
    expect(serverErr?.retryable).toBe(true);
    expect(classifyFlowHttpError(200, '{"ok":true}')).toBeNull();
  });

  it('strictly validates local asset paths against allowed roots and image extensions', async () => {
    expect(validateFlowLocalAssetPath(startImgPath, [tmpDir])).toBe(await fs.realpath(startImgPath));

    const otherDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fvs-outside-'));
    const outsideImg = path.join(otherDir, 'outside.png');
    await fs.writeFile(outsideImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    try {
      expect(() => validateFlowLocalAssetPath(outsideImg, [tmpDir])).toThrow(/outside allowed asset roots/i);
    } finally {
      await fs.rm(otherDir, { recursive: true, force: true });
    }

    const badExt = path.join(tmpDir, 'anim.gif');
    await fs.writeFile(badExt, Buffer.from('GIF89a'));
    expect(() => validateFlowLocalAssetPath(badExt, [tmpDir])).toThrow(/Unsupported image extension/i);
    expect(() => validateFlowLocalAssetPath('relative/path.png')).toThrow(/must be absolute/i);
    expect(() => validateFlowLocalAssetPath(`${tmpDir}${path.sep}..${path.sep}escape.png`)).toThrow(/traversal/i);
    expect(() => validateFlowLocalAssetPath(path.join(tmpDir, 'missing.png'), [tmpDir])).toThrow(/does not exist/i);
  });

  it('fails closed with CAPABILITY_MISSING in probeAccount and generate when tabWorkerCluster is missing or unsupported', async () => {
    const mockTransport = new MockBridgeTransport(() => ({}));
    const driverNoCluster = new FlowAutomationDriver(mockTransport);

    await expect(driverNoCluster.probeAccount('client-missing', 10)).rejects.toMatchObject({
      name: 'TabWorkerError',
      code: 'CAPABILITY_MISSING',
    });
    expect(mockTransport.commands).toHaveLength(0);

    const genRes = await driverNoCluster.generate({
      clientId: 'client-missing',
      tabId: 10,
      projectId: 'proj-cap',
      segmentId: 'seg-cap',
      segmentIndex: 0,
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      resolution: '720p',
      aspectRatio: '9:16',
      durationSec: 6,
      outputsPerPrompt: 1,
      renderedPrompt: 'Test prompt',
      segmentText: 'Test',
      startAssetPath: null,
      endAssetPath: null,
      downloadFilename: 'Flow/proj-cap/01.mp4',
    });
    expect(genRes.ok).toBe(false);
    expect(genRes.errorCode).toBe('CAPABILITY_MISSING');
    expect(genRes.alreadySubmitted).toBe(false);
    expect(mockTransport.commands).toHaveLength(0);

    const unsupportedCluster = {
      isSupported: () => false,
    } as unknown as TabWorkerCluster;
    const driverUnsupported = new FlowAutomationDriver(mockTransport, {
      tabWorkerCluster: unsupportedCluster,
    });
    await expect(driverUnsupported.probeAccount('client-old', 11)).rejects.toMatchObject({
      name: 'TabWorkerError',
      code: 'CAPABILITY_MISSING',
    });
    const genUnsupported = await driverUnsupported.generate({
      clientId: 'client-old',
      tabId: 11,
      projectId: 'proj-cap',
      segmentId: 'seg-cap-2',
      segmentIndex: 0,
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      resolution: '720p',
      aspectRatio: '9:16',
      durationSec: 6,
      outputsPerPrompt: 1,
      renderedPrompt: 'Test prompt',
      segmentText: 'Test',
      startAssetPath: null,
      endAssetPath: null,
      downloadFilename: 'Flow/proj-cap/02.mp4',
    });
    expect(genUnsupported.ok).toBe(false);
    expect(genUnsupported.errorCode).toBe('CAPABILITY_MISSING');
    expect(mockTransport.commands).toHaveLength(0);
  });
});

// ============================================================================
// 3. Google Vids Driver Unit & Mock-CDP Lifecycle Tests
// ============================================================================

describe('VidsAutomationDriver & parsers', () => {
  let tmpDir = '';
  let startImgPath = '';
  let endImgPath = '';

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fvs-vids-test-'));
    startImgPath = path.join(tmpDir, 'vids_start.png');
    endImgPath = path.join(tmpDir, 'vids_end.png');
    await fs.writeFile(startImgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await fs.writeFile(endImgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  afterEach(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('clamps Vids duration strictly to 3..10 seconds', () => {
    expect(clampVidsDurationSec(1)).toBe(3);
    expect(clampVidsDurationSec(3)).toBe(3);
    expect(clampVidsDurationSec(5.4)).toBe(5);
    expect(clampVidsDurationSec(6.6)).toBe(7);
    expect(clampVidsDurationSec(10)).toBe(10);
    expect(clampVidsDurationSec(15)).toBe(10);
    expect(clampVidsDurationSec(Number.NaN)).toBe(8);
  });

  it('detects Vids daily/hourly quota banners, policy violations, and HTTP 429', () => {
    const q1 = parseVidsQuotaMessage('You have reached your daily limit for AI video generations.');
    expect(q1.isQuotaExceeded).toBe(true);
    expect(q1.failoverCode).toBe('vids_quota_exceeded');

    const q2 = parseVidsQuotaMessage('已达今日上限，请明天再试');
    expect(q2.isQuotaExceeded).toBe(true);
    expect(q2.failoverCode).toBe('vids_quota_exceeded');

    const p1 = parseVidsQuotaMessage('Cannot generate video due to policy violation.');
    expect(p1.isPolicyViolation).toBe(true);
    expect(p1.failoverCode).toBe('policy_violation');

    expect(classifyVidsHttpError(429)?.failoverCode).toBe('vids_quota_exceeded');
    expect(classifyVidsHttpError(401)?.failoverCode).toBe('auth_expired');
    expect(classifyVidsHttpError(403, 'Hourly limit reached')?.failoverCode).toBe(
      'vids_quota_exceeded',
    );
    expect(classifyVidsHttpError(500)?.retryable).toBe(true);
  });

  it('contains ZERO window.fetch or Object.prototype mutations across all Vids scripts', () => {
    const scripts = [
      buildVidsProbeScript(),
      buildVidsPrepareSidebarScript(true),
      buildVidsPrepareSidebarScript(false),
      buildVidsSettingsScript({ aspectRatio: '9:16', durationSec: 12 }),
      buildVidsInjectPromptScript('Gentle Burmese voiceover scene'),
      buildVidsDismissPopupsScript(),
      buildVidsCheckImagePreviewScript(),
    ];

    for (const script of scripts) {
      expect(script).not.toContain('window.fetch');
      expect(script).not.toContain('XMLHttpRequest');
      expect(script).not.toContain('Object.prototype');
      expect(script).not.toContain('HTMLInputElement.prototype');
    }
    // Verify clamped slider value inside settings script (12 -> 10)
    expect(scripts[3]).toContain('const targetDuration = 10;');
  });

  it('ignores end-frame by default (never uploads it) and rejects when rejectEndFrame=true', async () => {
    // 1. Explicit reject mode
    const rejectTransport = new MockBridgeTransport(() => ({}));
    const strictDriver = new VidsAutomationDriver(rejectTransport, { rejectEndFrame: true });
    const rejected = await strictDriver.generate({
      clientId: 'vids-client-1',
      tabId: 30,
      projectId: 'proj-v',
      segmentId: 'seg-v1',
      segmentIndex: 0,
      platform: 'vids',
      modelId: 'vids_default',
      resolution: '720p',
      aspectRatio: '9:16',
      durationSec: 12,
      outputsPerPrompt: 1,
      renderedPrompt: 'Scene 1',
      segmentText: 'Scene 1',
      startAssetPath: startImgPath,
      endAssetPath: endImgPath,
      allowedAssetRoots: [tmpDir],
      downloadFilename: 'Vids/proj-v/01.mp4',
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toMatch(/does not support end-frame/i);
    expect(rejectTransport.commands).toHaveLength(0);

    // 2. Default ignore-end-frame mode: only startAssetPath is uploaded, NEVER endAssetPath
    let pollCalls = 0;
    const okTransport = new MockBridgeTransport((expr) => {
      if (expr.includes('Google Vids generate button not found')) return { ready: true, visible: true, disabled: false, cx: 1210, cy: 640 };
      if (expr.includes('new_generation_card')) return { accepted: true, reason: 'generation_started' };
      if (expr.includes('previewReady: images.length')) return { previewReady: true };
      if (expr.includes('matched: Boolean')) return { matched: true };
      if (expr.includes('meta[name="og-profile-acct"]')) {
        return {
          url: 'https://docs.google.com/videos/d/doc-1/edit',
          authRedirect: false,
          email: 'myanmar.vids@gmail.com',
          sidebarOpen: true,
          editorReady: true,
          activeTab: '添加动画',
          generateButtonDisabled: false,
          quotaBannerText: '',
          documentTitle: 'Myanmar Oral Narration Project',
        };
      }
      if (expr.includes('collapsiblePromptBoxContainerWithTabsExpanded')) {
        return { ok: true, sidebarOpen: true };
      }
      if (expr.includes('javascriptMaterialdesignGm3WizSlider-slider__track')) {
        return { ok: true, appliedDurationSec: 10, skipped: false };
      }
      if (expr.includes('videoGenCreationViewFileInputsContainerV2')) {
        return { x: 1100, y: 340 };
      }
      if (expr.includes('Google Vids prompt editor not found')) {
        return { ok: true, length: 20 };
      }
      if (expr.includes('const genIds = Array.from')) {
        return { genIds: ['old-gen-0'], videoSrcs: [], failedCount: 0 };
      }
      if (expr.includes('baseGenIds')) {
        pollCalls++;
        if (pollCalls >= 2) {
          return {
            ready: true,
            failed: false,
            errorText: null,
            mediaId: 'vids-gen-999',
            url: 'https://lh3.googleusercontent.com/vids/clip-999.mp4',
          };
        }
        return { ready: false, failed: false, errorText: null, mediaId: null, url: null };
      }
      return {};
    });

    const driver = new VidsAutomationDriver(okTransport);
    const result = await driver.generate({
      clientId: 'vids-client-2',
      tabId: 31,
      projectId: 'proj-v',
      segmentId: 'seg-v2',
      segmentIndex: 1,
      platform: 'vids',
      modelId: 'vids_default',
      resolution: '720p',
      aspectRatio: '9:16',
      durationSec: 12,
      outputsPerPrompt: 1,
      renderedPrompt: 'Scene 2 narration',
      segmentText: 'Scene 2',
      startAssetPath: startImgPath,
      endAssetPath: endImgPath,
      allowedAssetRoots: [tmpDir],
      downloadFilename: 'Vids/proj-v/02.mp4',
      maxWaitMs: 4_000,
      pollIntervalMs: 20,
      useTempTab: true,
    });

    expect(result.ok).toBe(true);
    expect(result.email).toBe('myanmar.vids@gmail.com');
    expect(result.creditsBefore).toBeNull();
    expect(result.creditsAfter).toBeNull();
    expect(result.mediaId).toBe('vids-gen-999');
    expect(result.downloadUrl).toBe('https://lh3.googleusercontent.com/vids/clip-999.mp4');
    expect(result.downloadedFilePath).toContain('02.mp4');
    // Only the start image was uploaded — end image was NEVER touched
    expect(okTransport.uploadedFiles).toHaveLength(1);
    expect(okTransport.uploadedFiles[0]?.[0]).toContain('vids_start.png');
    expect(okTransport.openTempTabs.size).toBe(0);
    expect(okTransport.attachedTabs.size).toBe(0);
  });

  it('triggers vids_quota_exceeded failover cleanly on CDP Network HTTP 429', async () => {
    let transportRef: MockBridgeTransport | null = null;
    const transport = new MockBridgeTransport((expr, tabId) => {
      if (expr.includes('meta[name="og-profile-acct"]')) {
        return {
          url: 'https://docs.google.com/videos/d/doc-2/edit',
          authRedirect: false,
          email: 'quota.vids@gmail.com',
          sidebarOpen: true,
          editorReady: true,
          activeTab: '建立',
          generateButtonDisabled: false,
          quotaBannerText: '',
          documentTitle: 'Quota Test',
        };
      }
      if (expr.includes('Google Vids generate button not found')) return { ready: true, visible: true, disabled: false, cx: 1210, cy: 640 };
      
      if (expr.includes('previewReady: images.length')) return { previewReady: true };
      if (expr.includes('matched: Boolean')) return { matched: true };
      if (expr.includes('new_generation_card')) {
        setTimeout(() => {
          transportRef?.emitCdpEvent('vids-client-3', tabId, 'Network.responseReceived', {
            requestId: 'vids-429',
            response: {
              url: 'https://docs.google.com/videos/d/doc-2/videogen',
              status: 429,
            },
          });
        }, 10);
        return { ok: true };
      }
      if (expr.includes('const genIds = Array.from')) {
        return { genIds: [], videoSrcs: [], failedCount: 0 };
      }
      return { ok: true, sidebarOpen: true, ready: false, failed: false, errorText: null };
    });
    transportRef = transport;

    const driver = new VidsAutomationDriver(transport);
    const result = await driver.generate({
      clientId: 'vids-client-3',
      tabId: 32,
      projectId: 'proj-v',
      segmentId: 'seg-v3',
      segmentIndex: 2,
      platform: 'vids',
      modelId: 'vids_default',
      resolution: '720p',
      aspectRatio: '16:9',
      durationSec: 6,
      outputsPerPrompt: 1,
      renderedPrompt: 'Scene 3',
      segmentText: 'Scene 3',
      startAssetPath: null,
      endAssetPath: null,
      downloadFilename: 'Vids/proj-v/03.mp4',
      maxWaitMs: 3_000,
      pollIntervalMs: 20,
    });

    expect(result.ok).toBe(false);
    expect(result.failoverCode).toBe('vids_quota_exceeded');
    expect(result.httpStatus).toBe(429);
    // Status-only HTTP 429 fails over immediately on responseReceived without premature getResponseBody
    expect(transport.getResponseBodyCalls).toHaveLength(0);
    expect(transport.attachedTabs.size).toBe(0);
  });

  it('waits for Network.loadingFinished to capture Vids HTTP 403/200 error payloads and cleans up on loadingFailed', async () => {
    const runVidsWithNetworkSequence = async (
      emitEvents: (transport: MockBridgeTransport, tabId: number) => void,
    ) => {
      let transportRef: MockBridgeTransport | null = null;
      const transport = new MockBridgeTransport((expr, tabId) => {
        if (expr.includes('meta[name="og-profile-acct"]')) {
          return {
            url: 'https://docs.google.com/videos/d/doc-3/edit',
            authRedirect: false,
            email: 'cdp.vids@gmail.com',
            sidebarOpen: true,
            editorReady: true,
            activeTab: 'Create',
            generateButtonDisabled: false,
            quotaBannerText: '',
            documentTitle: 'Vids CDP Test',
          };
        }
        if (expr.includes('Google Vids generate button not found')) return { ready: true, visible: true, disabled: false, cx: 1210, cy: 640 };
      
      if (expr.includes('previewReady: images.length')) return { previewReady: true };
      if (expr.includes('matched: Boolean')) return { matched: true };
        if (expr.includes('new_generation_card')) {
          setTimeout(() => {
            if (transportRef) emitEvents(transportRef, tabId);
          }, 10);
          return { ok: true };
        }
        if (expr.includes('const genIds = Array.from')) {
          return { genIds: [], videoSrcs: [], failedCount: 0 };
        }
        return { ok: true, sidebarOpen: true, ready: false, failed: false, errorText: null };
      });
      transportRef = transport;

      const driver = new VidsAutomationDriver(transport);
      const result = await driver.generate({
        clientId: 'vids-client-cdp',
        tabId: 33,
        projectId: 'proj-v-cdp',
        segmentId: 'seg-v-cdp',
        segmentIndex: 0,
        platform: 'vids',
        modelId: 'vids_default',
        resolution: '720p',
        aspectRatio: '16:9',
        durationSec: 6,
        outputsPerPrompt: 1,
        renderedPrompt: 'Scene CDP',
        segmentText: 'Scene CDP',
        startAssetPath: null,
        endAssetPath: null,
        downloadFilename: 'Vids/proj-v-cdp/01.mp4',
        maxWaitMs: 3_000,
        pollIntervalMs: 20,
      });
      return { result, transport };
    };

    // 1. HTTP 403 quota body read strictly after Network.loadingFinished
    const case403Quota = await runVidsWithNetworkSequence((transport, tabId) => {
      transport.setResponseBody('vids-403', '{"message":"Hourly limit reached"}');
      transport.emitCdpEvent('vids-client-cdp', tabId, 'Network.responseReceived', {
        requestId: 'vids-403',
        response: {
          url: 'https://docs.google.com/videos/d/doc-3/videogen',
          status: 403,
        },
      });
      setTimeout(() => {
        transport.emitCdpEvent('vids-client-cdp', tabId, 'Network.loadingFinished', {
          requestId: 'vids-403',
        });
      }, 15);
    });
    expect(case403Quota.result.ok).toBe(false);
    expect(case403Quota.result.failoverCode).toBe('vids_quota_exceeded');
    expect(case403Quota.result.httpStatus).toBe(403);
    expect(case403Quota.transport.getResponseBodyCalls).toEqual([
      { requestId: 'vids-403', afterLoadingFinished: true },
    ]);

    // 2. HTTP 200 policy_violation body read strictly after Network.loadingFinished
    const case200Policy = await runVidsWithNetworkSequence((transport, tabId) => {
      transport.setResponseBody(
        'vids-200-policy',
        '{"status":"ERROR","detail":"Cannot generate video due to policy violation."}',
      );
      transport.emitCdpEvent('vids-client-cdp', tabId, 'Network.responseReceived', {
        requestId: 'vids-200-policy',
        response: {
          url: 'https://docs.google.com/videos/d/doc-3/videogen',
          status: 200,
        },
      });
      setTimeout(() => {
        transport.emitCdpEvent('vids-client-cdp', tabId, 'Network.loadingFinished', {
          requestId: 'vids-200-policy',
        });
      }, 15);
    });
    expect(case200Policy.result.ok).toBe(false);
    expect(case200Policy.result.failoverCode).toBe('policy_violation');
    expect(case200Policy.result.httpStatus).toBe(200);
    expect(case200Policy.transport.getResponseBodyCalls).toEqual([
      { requestId: 'vids-200-policy', afterLoadingFinished: true },
    ]);
  });

  it('returns alreadySubmitted: true when Vids disconnects after submit (and on Vids timeout)', async () => {
    const vidsDisconnectTransport = new MockBridgeTransport((expr) => {
      if (expr === 'document.visibilityState') return 'visible';
      if (expr.includes('quotaBannerText')) {
        return {
          email: 'disc.vids@gmail.com',
          authRedirect: false,
          inEditor: true,
          sidebarOpen: true,
          editorReady: true,
          quotaBannerText: '',
        };
      }
      if (expr.includes('isAnimate')) return { ok: true, sidebarOpen: true };
      if (expr.includes('VideoSlider')) return { ok: true };
      if (expr.includes('Google Vids generate button not found')) return { ready: true, visible: true, disabled: false, cx: 1210, cy: 640 };
      if (expr.includes('new_generation_card')) return { accepted: true, reason: 'generation_started' };
      if (expr.includes('previewReady: images.length')) return { previewReady: true };
      if (expr.includes('matched: Boolean')) return { matched: true };
      if (expr.includes('promptTextAreaPromptRichTextInput')) return { ok: true };
      if (expr.includes('baseGenIds')) {
        throw new Error('WebSocket disconnected after Vids submit');
      }
      if (expr.includes('genIds')) return { genIds: [], videoSrcs: [], failedCount: 0 };
      return { ok: true };
    });
    const vidsPostDisc = await new VidsAutomationDriver(vidsDisconnectTransport).generate({
      clientId: 'client-disc-vids',
      tabId: 112,
      projectId: 'proj-disc-v',
      segmentId: 'seg-disc-v1',
      segmentIndex: 0,
      platform: 'vids',
      modelId: 'google_vids_veo',
      resolution: '720p',
      aspectRatio: '9:16',
      durationSec: 8,
      outputsPerPrompt: 1,
      renderedPrompt: 'Vids disconnect after submit',
      segmentText: 'မင်္ဂလာပါ',
      startAssetPath: null,
      endAssetPath: null,
      downloadFilename: 'Vids/proj-disc/01.mp4',
      maxWaitMs: 200,
      pollIntervalMs: 20,
    });
    expect(vidsPostDisc.ok).toBe(false);
    expect(vidsPostDisc.alreadySubmitted).toBe(true);
    expect(vidsPostDisc.failoverCode).toBe('browser_disconnected');
    // Visible tab on Vids should also skip Emulation.setFocusEmulationEnabled
    expect(
      vidsDisconnectTransport.commands.filter(
        (c) => c.command === 'cdp.send' && c.payload['method'] === 'Emulation.setFocusEmulationEnabled',
      ),
    ).toHaveLength(0);

    const vidsTimeoutTransport = new MockBridgeTransport((expr) => {
      if (expr === 'document.visibilityState') return 'hidden';
      if (expr.includes('quotaBannerText')) {
        return {
          email: 'timeout.vids@gmail.com',
          authRedirect: false,
          inEditor: true,
          sidebarOpen: true,
          editorReady: true,
          quotaBannerText: '',
        };
      }
      if (expr.includes('isAnimate')) return { ok: true, sidebarOpen: true };
      if (expr.includes('VideoSlider')) return { ok: true };
      if (expr.includes('Google Vids generate button not found')) return { ready: true, visible: true, disabled: false, cx: 1210, cy: 640 };
      if (expr.includes('new_generation_card')) return { accepted: true, reason: 'generation_started' };
      if (expr.includes('previewReady: images.length')) return { previewReady: true };
      if (expr.includes('matched: Boolean')) return { matched: true };
      if (expr.includes('promptTextAreaPromptRichTextInput')) return { ok: true };
      if (expr.includes('baseGenIds')) {
        return { ready: false, failed: false, errorText: null, mediaId: null, url: null };
      }
      if (expr.includes('genIds')) return { genIds: [], videoSrcs: [], failedCount: 0 };
      return { ok: true };
    });
    const vidsTimeout = await new VidsAutomationDriver(vidsTimeoutTransport).generate({
      clientId: 'client-to-vids',
      tabId: 113,
      projectId: 'proj-to-v',
      segmentId: 'seg-to-v1',
      segmentIndex: 0,
      platform: 'vids',
      modelId: 'google_vids_veo',
      resolution: '720p',
      aspectRatio: '9:16',
      durationSec: 8,
      outputsPerPrompt: 1,
      renderedPrompt: 'Vids timeout test',
      segmentText: 'မင်္ဂလာပါ',
      startAssetPath: null,
      endAssetPath: null,
      downloadFilename: 'Vids/proj-to/01.mp4',
      maxWaitMs: 50,
      pollIntervalMs: 20,
    });
    expect(vidsTimeout.ok).toBe(false);
    expect(vidsTimeout.alreadySubmitted).toBe(true);
    // Hidden tab on Vids enables and disables focus emulation cleanly
    const vidsFocusCalls = vidsTimeoutTransport.commands.filter(
      (c) => c.command === 'cdp.send' && c.payload['method'] === 'Emulation.setFocusEmulationEnabled',
    );
    expect(vidsFocusCalls.map((c) => (c.payload['params'] as { enabled?: boolean }).enabled)).toEqual([true, false]);
  });
});

// ============================================================================
// 4. MV3 Extension Manifest & Build Artifact Verification
// ============================================================================

describe('MV3 extension manifest & extension-build output', () => {
  it('validates extension/manifest.json permissions, host_permissions, and module service worker', async () => {
    const manifestPath = path.resolve(process.cwd(), 'extension', 'manifest.json');
    const raw = await fs.readFile(manifestPath, 'utf8');
    const manifest = JSON.parse(raw) as {
      manifest_version: number;
      name: string;
      version: string;
      permissions: string[];
      host_permissions: string[];
      background: { service_worker: string; type: string };
    };

    expect(manifest.manifest_version).toBe(3);
    expect(manifest.name).toBe('Flow-Vids Studio Bridge');
    expect(compareSemver(manifest.version, '1.2.8')).toBeGreaterThanOrEqual(0);
    expect(manifest.permissions).toEqual(
      expect.arrayContaining([
        'debugger',
        'tabs',
        'tabGroups',
        'scripting',
        'downloads',
        'storage',
        'alarms',
      ]),
    );
    expect(manifest.host_permissions).toEqual(
      expect.arrayContaining([
        'https://flow.google.com/*',
        'https://labs.google/*',
        'https://docs.google.com/*',
        'https://accounts.google.com/*',
        'http://127.0.0.1/*',
      ]),
    );
    expect(manifest.background.service_worker).toBe('worker.js');
    expect(manifest.background.type).toBe('module');
  });

  it('verifies extension-build/manifest.json, build-meta.json, worker.js, and static TabWorker bundles exist after build', async () => {
    const buildDir = path.resolve(process.cwd(), 'extension-build');
    const builtManifest = await fs.readFile(path.join(buildDir, 'manifest.json'), 'utf8');
    const builtMeta = await fs.readFile(path.join(buildDir, 'build-meta.json'), 'utf8');
    const builtWorker = await fs.readFile(path.join(buildDir, 'worker.js'), 'utf8');
    const flowWorker = await fs.readFile(
      path.join(buildDir, 'workers', 'studio--flow.js'),
      'utf8',
    );
    const vidsWorker = await fs.readFile(
      path.join(buildDir, 'workers', 'studio--vids.js'),
      'utf8',
    );

    const sourceManifestRaw = await fs.readFile(
      path.resolve(process.cwd(), 'extension', 'manifest.json'),
      'utf8',
    );
    const sourceManifest = JSON.parse(sourceManifestRaw) as { version: string };
    const parsedManifest = JSON.parse(builtManifest) as { name: string; version: string };
    const parsedMeta = JSON.parse(builtMeta) as { version: string; buildHash: string };
    expect(parsedManifest.name).toBe('Flow-Vids Studio Bridge');
    expect(compareSemver(parsedManifest.version, '1.2.8')).toBeGreaterThanOrEqual(0);
    expect(parsedManifest.version).toBe(sourceManifest.version);
    expect(parsedMeta.version).toBe(parsedManifest.version);
    expect(parsedMeta.buildHash).toMatch(/^[a-f0-9]{12}$/);
    expect(builtWorker.length).toBeGreaterThan(500);
    expect(builtWorker).toContain('18788');
    expect(builtWorker).toContain('chrome.debugger');
    expect(builtWorker).toContain('tabWorker.ensure');
    expect(builtWorker).toContain('tab_removed');
    expect(builtWorker).toContain('extension.reload');
    expect(builtWorker).toContain('chrome.runtime.reload');
    expect(builtWorker).toContain('docs.google.com/videos/create');
    expect(flowWorker).toContain('__FVS_WORKERS__');
    expect(flowWorker).toContain('studio--flow');
    expect(flowWorker).toContain('ensureProjectWorkspace');
    expect(flowWorker).toContain('probeAndApplyModel');
    expect(vidsWorker).toContain('__FVS_WORKERS__');
    expect(vidsWorker).toContain('studio--vids');
    expect(vidsWorker).toContain('isVidsEditorReady');
  });

  it('builds safe Vids editor probe & popup dismiss scripts and keeps MV3 TabWorkers in ISOLATED world', async () => {
    const vidsProbe = buildVidsProbeScript();
    expect(vidsProbe).toContain('inEditor');
    expect(vidsProbe).toContain('/videos/d/');
    expect(vidsProbe).not.toMatch(/window\.fetch\s*=/);
    expect(vidsProbe).not.toMatch(/Object\.prototype/);

    const vidsDismiss = buildVidsDismissPopupsScript();
    expect(vidsDismiss).not.toContain('window.fetch');
    expect(vidsDismiss).not.toContain('XMLHttpRequest');
    expect(vidsDismiss).not.toContain('Object.prototype');
    expect(vidsDismiss).not.toContain('HTMLInputElement.prototype');

    const tabWorkerHostSrc = await fs.readFile(
      path.resolve(process.cwd(), 'extension', 'tab-worker-host.ts'),
      'utf8',
    );
    expect(tabWorkerHostSrc).toContain("world: 'ISOLATED'");
    expect(tabWorkerHostSrc).not.toMatch(/world:\s*['"]MAIN['"]/);
  });

  it('FlowAutomationDriver isolated worker mode executes 0 cdp.attach/send on reused frame and detaches after dragDrop on new upload', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fvs-flow-iso-'));
    try {
      const imgPath = path.join(tmpDir, 'iso_frame.png');
      await fs.writeFile(imgPath, 'fake-png');

      // (a) Reused frame: 0 cdp.attach, 0 cdp.send, 0 upload.dragDrop
      const reusedTransport = new MockBridgeTransport(() => ({}));
      const workerCallsA: Array<{ method: string; params: unknown }> = [];
      const fakeHandleA: TabWorkerHandle = {
        clientId: 'client-iso-a',
        tabId: 201,
        url: 'https://flow.google.com/project/p-iso-a',
        title: 'Flow',
        workerKey: 'studio--flow',
        workerVersion: '1.3.0',
        reused: true,
        created: false,
        loginRequired: false,
        call: async <T = unknown>(method: string, params?: unknown): Promise<T> => {
          workerCallsA.push({ method, params });
          if (method === 'checkGateAndCredits') {
            return {
              url: 'https://flow.google.com/project/p-iso-a',
              email: 'iso.a@gmail.com',
              creditsBalance: workerCallsA.length <= 1 ? 120 : 110,
              hasProjectPage: true,
              activeModelId: 'veo_3_1_lite_low_priority',
            } as T;
          }
          if (method === 'configureGenerationSettings') {
            return { ok: true } as T;
          }
          if (method === 'prepareFrameSlot') {
            const p = params as { clearOnly?: boolean };
            if (p.clearOnly) return { cleared: true, mounted: false, reused: false } as T;
            return {
              mounted: true,
              reused: true,
              mediaId: 'media-reused-1',
              src: 'https://lh3.googleusercontent.com/reused1',
              gridAssetCount: 3,
            } as T;
          }
          if (method === 'fillPromptAndSubmit') {
            return {
              ok: true,
              submitConfirmed: true,
              url: 'https://flow.google.com/project/p-iso-a',
              baselineTokens: ['asb:OLD_1'],
              baselineErrorTileCount: 0,
            } as T;
          }
          if (method === 'pollGenerationStatus') {
            return {
              state: 'ready',
              tile: {
                index: 0,
                tileId: null,
                asbToken: 'asb:NEW_ISO_A',
                mediaId: null,
                imgSrc: 'https://flow.google.com/asb/NEW_ISO_A=s512',
                videoSrc: 'https://flow.google.com/asb/NEW_ISO_A=mm',
                durationSec: 8,
                promptAria: 'Prompt A',
                hasProgress: false,
                hasError: false,
                isErrorTile: false,
              },
            } as T;
          }
          throw new Error(`Unexpected worker method: ${method}`);
        },
        close: async () => true,
      };
      const fakeClusterA = {
        isSupported: (cid: string) => cid === 'client-iso-a',
        ensure: async () => fakeHandleA,
      } as unknown as TabWorkerCluster;

      const driverA = new FlowAutomationDriver(reusedTransport, { tabWorkerCluster: fakeClusterA });
      const resA = await driverA.generate({
        clientId: 'client-iso-a',
        tabId: 201,
        projectId: 'proj-iso-a',
        segmentId: 'seg-iso-a',
        segmentIndex: 0,
        platform: 'flow',
        modelId: 'veo_3_1_lite_low_priority',
        resolution: '720p',
        aspectRatio: '9:16',
        durationSec: 8,
        outputsPerPrompt: 1,
        renderedPrompt: 'Isolated worker reused frame',
        segmentText: 'Isolated worker reused frame',
        startAssetPath: imgPath,
        endAssetPath: null,
        startAssetSha256: 'sha-iso-a',
        allowedAssetRoots: [tmpDir],
        downloadFilename: 'Flow/proj-iso-a/01.mp4',
        maxWaitMs: 2_000,
        pollIntervalMs: 10,
      });

      expect(resA.ok).toBe(true);
      expect(resA.email).toBe('iso.a@gmail.com');
      expect(resA.creditsBefore).toBe(120);
      expect(resA.creditsAfter).toBe(110);
      expect(resA.downloadUrl).toBe('https://flow.google.com/asb/NEW_ISO_A=mm');
      expect(resA.downloadedFilePath).toContain('01.mp4');
      expect(
        reusedTransport.commands.filter(
          (c) =>
            c.command === 'cdp.attach' ||
            c.command === 'cdp.send' ||
            c.command === 'upload.dragDrop',
        ),
      ).toHaveLength(0);
      expect(reusedTransport.commands.some((c) => c.command === 'download.start')).toBe(true);

      // (b) Brand-new upload: triggers upload.dragDrop with detachAfter: true, finalizeFrameUpload, fillPromptAndSubmit, pollGenerationStatus, download.start
      const uploadTransport = new MockBridgeTransport(() => ({}));
      const workerCallsB: string[] = [];
      const fakeHandleB: TabWorkerHandle = {
        clientId: 'client-iso-b',
        tabId: 202,
        url: 'https://flow.google.com/project/p-iso-b',
        title: 'Flow',
        workerKey: 'studio--flow',
        workerVersion: '1.3.0',
        reused: true,
        created: false,
        loginRequired: false,
        call: async <T = unknown>(method: string, params?: unknown): Promise<T> => {
          workerCallsB.push(method);
          if (method === 'checkGateAndCredits') {
            return {
              url: 'https://flow.google.com/project/p-iso-b',
              email: 'iso.b@gmail.com',
              creditsBalance: 90,
              hasProjectPage: true,
              activeModelId: 'veo_3_1_lite_low_priority',
            } as T;
          }
          if (method === 'configureGenerationSettings') return { ok: true } as T;
          if (method === 'prepareFrameSlot') {
            const p = params as { clearOnly?: boolean };
            if (p.clearOnly) return { cleared: true, mounted: false, reused: false } as T;
            return {
              mounted: false,
              reused: false,
              dropPoint: { x: 510, y: 390 },
              previousAssetUrls: ['https://lh3.googleusercontent.com/prev1'],
              gridAssetCount: 1,
            } as T;
          }
          if (method === 'finalizeFrameUpload') {
            return {
              mounted: true,
              mediaId: 'media-uploaded-b',
              src: 'https://lh3.googleusercontent.com/new-b',
            } as T;
          }
          if (method === 'fillPromptAndSubmit') {
            return {
              ok: true,
              submitConfirmed: true,
              url: 'https://flow.google.com/project/p-iso-b',
              baselineTokens: ['asb:OLD_B'],
              baselineErrorTileCount: 0,
            } as T;
          }
          if (method === 'pollGenerationStatus') {
            return {
              state: 'ready',
              tile: {
                index: 0,
                tileId: null,
                asbToken: 'asb:NEW_ISO_B',
                mediaId: null,
                imgSrc: 'https://flow.google.com/asb/NEW_ISO_B=s512',
                videoSrc: 'https://flow.google.com/asb/NEW_ISO_B=mm',
                durationSec: 8,
                promptAria: 'Prompt B',
                hasProgress: false,
                hasError: false,
                isErrorTile: false,
              },
            } as T;
          }
          throw new Error(`Unexpected worker method: ${method}`);
        },
        close: async () => true,
      };
      const fakeClusterB = {
        isSupported: (cid: string) => cid === 'client-iso-b',
        ensure: async () => fakeHandleB,
      } as unknown as TabWorkerCluster;

      const driverB = new FlowAutomationDriver(uploadTransport, { tabWorkerCluster: fakeClusterB });
      const resB = await driverB.generate({
        clientId: 'client-iso-b',
        tabId: 202,
        projectId: 'proj-iso-b',
        segmentId: 'seg-iso-b',
        segmentIndex: 0,
        platform: 'flow',
        modelId: 'veo_3_1_lite_low_priority',
        resolution: '720p',
        aspectRatio: '9:16',
        durationSec: 8,
        outputsPerPrompt: 1,
        renderedPrompt: 'Isolated worker new upload',
        segmentText: 'Isolated worker new upload',
        startAssetPath: imgPath,
        endAssetPath: null,
        startAssetSha256: 'sha-iso-b',
        allowedAssetRoots: [tmpDir],
        downloadFilename: 'Flow/proj-iso-b/02.mp4',
        maxWaitMs: 2_000,
        pollIntervalMs: 10,
      });

      expect(resB.ok).toBe(true);
      expect(resB.downloadUrl).toBe('https://flow.google.com/asb/NEW_ISO_B=mm');
      const dragCmd = uploadTransport.commands.find((c) => c.command === 'upload.dragDrop');
      expect(dragCmd?.payload).toMatchObject({
        tabId: 202,
        x: 510,
        y: 390,
        detachAfter: true,
      });
      expect(workerCallsB).toContain('finalizeFrameUpload');
      expect(workerCallsB).toContain('fillPromptAndSubmit');
      expect(workerCallsB).toContain('pollGenerationStatus');
      expect(uploadTransport.commands.some((c) => c.command === 'download.start')).toBe(true);
      expect(
        uploadTransport.commands.filter(
          (c) => c.command === 'cdp.attach' || c.command === 'cdp.send',
        ),
      ).toHaveLength(0);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
