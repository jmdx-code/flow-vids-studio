import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { classifyAutomationFailure } from '../../src/domain/scheduler-rules.js';
import {
  deriveFlowAssetSignature,
  FlowAutomationDriver,
} from '../../src/infrastructure/automation/flow-driver.js';
import { VidsAutomationDriver } from '../../src/infrastructure/automation/vids-driver.js';
import { BrowserServiceRegistry } from '../../src/infrastructure/bridge/browser-service-registry.js';
import {
  CdpSessionRelay,
  type CdpBridgeTransport,
} from '../../src/infrastructure/bridge/cdp-session-relay.js';
import {
  TabWorkerCluster,
  TabWorkerError,
} from '../../src/infrastructure/bridge/tab-worker-cluster.js';
import {
  WAIT_FOR_ONLINE_GRACE_MS,
  WsGateway,
  type ConnectedBridgeClient,
  type ExtensionTabSummary,
} from '../../src/infrastructure/bridge/ws-gateway.js';
import { getSegmentStatusMeta } from '../../src/renderer/lib/format.js';
import type { PersistenceClient } from '../../src/infrastructure/persistence/persistence-client.js';
import type { PlatformId } from '../../src/shared/platform-models.js';

class MockClusterTransport extends EventEmitter implements CdpBridgeTransport {
  public readonly commands: Array<{ clientId: string; command: string; payload: Record<string, unknown> }> = [];
  public readonly attachedTabs = new Set<number>();
  public readonly attachedHistoryDuringVidsPoll: number[] = [];
  public readonly tabs: ExtensionTabSummary[] = [];
  public online = true;
  public clientId = 'ext-rec-1';
  public capabilities = ['tab-workers-v1', 'cdp-relay-v1', 'tab-reload-v1'];

  private workerCallHandler: (payload: Record<string, unknown>) => unknown | Promise<unknown>;
  private cdpEvaluateHandler: (expression: string, tabId: number) => unknown | Promise<unknown>;
  private nextDownloadId = 700;

  constructor(opts: {
    initialTabs?: ExtensionTabSummary[];
    workerCallHandler: (payload: Record<string, unknown>) => unknown | Promise<unknown>;
    cdpEvaluateHandler?: (expression: string, tabId: number) => unknown | Promise<unknown>;
  }) {
    super();
    this.tabs.push(...(opts.initialTabs ?? []));
    this.workerCallHandler = opts.workerCallHandler;
    this.cdpEvaluateHandler = opts.cdpEvaluateHandler ?? (() => ({ ok: true }));
  }

  public isClientConnected(id: string): boolean {
    return this.online && id === this.clientId;
  }

  public getClient(id: string): ConnectedBridgeClient | undefined {
    if (!this.isClientConnected(id)) return undefined;
    return {
      clientId: this.clientId,
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      extensionVersion: '1.3.4',
      buildHash: 'm4hash',
      capabilities: [...this.capabilities],
      pageMode: 'flow',
      pageUrl: this.tabs[0]?.url ?? 'https://flow.google.com/project/p1',
      tabId: this.tabs[0]?.tabId ?? 101,
      email: 'recovery@gmail.com',
      connectedAt: Date.now() - 10_000,
      lastHeartbeatAt: Date.now(),
      attachedTabIds: Array.from(this.attachedTabs),
      tempTabIds: [],
      tabs: [...this.tabs],
    };
  }

  public async sendCommand<T = unknown>(
    clientId: string,
    command: string,
    payload: Record<string, unknown> = {},
  ): Promise<T> {
    this.commands.push({ clientId, command, payload });
    if (!this.online) throw new Error('PEER_OFFLINE');

    switch (command) {
      case 'tabs.listAll':
        return { tabs: [...this.tabs] } as T;
      case 'tab.reload': {
        const tabId = Number(payload['tabId']);
        const tab = this.tabs.find((t) => t.tabId === tabId);
        return {
          reloaded: true,
          tabId,
          url: tab?.url ?? 'https://flow.google.com/project/p1',
          title: tab?.title ?? 'Reloaded',
        } as T;
      }
      case 'tabWorker.ensure': {
        const workerKey = String(payload['workerKey'] ?? 'studio--flow');
        const requestedTabId = typeof payload['tabId'] === 'number' ? payload['tabId'] : undefined;
        let found =
          (requestedTabId !== undefined ? this.tabs.find((t) => t.tabId === requestedTabId) : undefined) ??
          this.tabs.find((t) =>
            workerKey === 'studio--vids'
              ? t.url.includes('docs.google.com/videos')
              : t.url.includes('flow.google.com') || t.url.includes('labs.google'),
          );
        if (!found && payload['openIfMissing'] !== false) {
          found = {
            tabId: 888,
            windowId: 1,
            url: String(payload['url'] ?? 'https://flow.google.com/project/p1'),
            title: 'Opened Tab',
            active: false,
            pageMode: workerKey === 'studio--vids' ? 'vids' : 'flow',
          };
          this.tabs.push(found);
        }
        if (!found) {
          throw Object.assign(new Error('TAB_CLOSED'), { code: 'TAB_CLOSED' });
        }
        return {
          tabId: found.tabId,
          url: found.url,
          title: found.title,
          workerKey,
          workerVersion: '1.3.4',
          reused: true,
          created: false,
          loginRequired: false,
        } as T;
      }
      case 'tabWorker.call': {
        if (payload['workerKey'] === 'studio--vids' && payload['method'] === 'pollVidsGenerationStatus') {
          this.attachedHistoryDuringVidsPoll.push(this.attachedTabs.size);
        }
        return (await this.workerCallHandler(payload)) as T;
      }
      case 'cdp.attach': {
        this.attachedTabs.add(Number(payload['tabId']));
        return { attached: true } as T;
      }
      case 'cdp.detach': {
        this.attachedTabs.delete(Number(payload['tabId']));
        return { detached: true } as T;
      }
      case 'cdp.send': {
        const tabId = Number(payload['tabId']);
        const method = String(payload['method']);
        const params = (payload['params'] ?? {}) as Record<string, unknown>;
        if (method === 'Runtime.evaluate') {
          const val = await this.cdpEvaluateHandler(String(params['expression'] ?? ''), tabId);
          return { result: { result: { type: typeof val, value: val } } } as T;
        }
        return { result: {} } as T;
      }
      case 'upload.dragDrop':
      case 'upload.fileChooser': {
        if (payload['detachAfter']) {
          this.attachedTabs.delete(Number(payload['tabId']));
        }
        return { ok: true, method: command, filesCount: 1 } as T;
      }
      case 'download.start': {
        const downloadId = this.nextDownloadId++;
        const filename = String(payload['filename'] ?? 'clip.mp4');
        const correlationId =
          typeof payload['correlationId'] === 'string' ? payload['correlationId'] : undefined;
        const mediaId = typeof payload['mediaId'] === 'string' ? payload['mediaId'] : undefined;
        const resolved = path.join('D:\\Downloads', filename.replace(/\//g, path.sep));
        queueMicrotask(() => {
          this.emit('downloadEvent', {
            clientId,
            downloadId,
            correlationId,
            mediaId,
            filename: resolved,
            state: 'complete',
            bytesReceived: 2_048_000,
            totalBytes: 2_048_000,
          });
        });
        return { downloadId, filename } as T;
      }
      case 'download.status':
        return { downloadId: Number(payload['downloadId']), state: 'in_progress' } as T;
      default:
        return {} as T;
    }
  }
}

describe('M4: Automation Drivers & Bridge Recovery', () => {
  let tmpDir = '';
  let startImgPath = '';

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fvs-m4-rec-'));
    startImgPath = path.join(tmpDir, 'ref_start_01.png');
    await fs.writeFile(startImgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  afterEach(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts Flow pre-submit with FLOW_DURATION_CLAMPED (0 Submit clicks) when duration stays clamped < 7s, and succeeds when retry fixes duration', async () => {
    let submitClicks = 0;
    let configCalls = 0;
    let probeCalls = 0;
    const clampedTransport = new MockClusterTransport({
      initialTabs: [
        {
          tabId: 101,
          windowId: 1,
          url: 'https://flow.google.com/project/p-clamp',
          title: 'Flow',
          active: true,
          pageMode: 'flow',
        },
      ],
      workerCallHandler: async (payload) => {
        const method = String(payload['method']);
        if (method === 'checkGateAndCredits') {
          return {
            ok: true,
            result: {
              url: 'https://flow.google.com/project/p-clamp',
              email: 'clamp@gmail.com',
              creditsBalance: 60,
              activeModelId: 'omni_1_2_flash',
            },
          };
        }
        if (method === 'probeAndApplyModel') {
          probeCalls += 1;
          return {
            ok: true,
            result: { activeModelId: 'omni_1_2_flash', activeModelLabel: 'Veo 3.1 - Fast' },
          };
        }
        if (method === 'configureGenerationSettings') {
          configCalls += 1;
          return {
            ok: true,
            result: {
              ok: true,
              appliedDurationSec: 6,
              summaryText: '影片 · 720p · 6 秒 crop_9_16 x1',
            },
          };
        }
        if (method === 'fillPromptAndSubmit') {
          submitClicks += 1;
          return { ok: true, result: { ok: true } };
        }
        return { ok: true, result: {} };
      },
    });

    const cluster = new TabWorkerCluster(clampedTransport as unknown as WsGateway);
    const driver = new FlowAutomationDriver(clampedTransport, { tabWorkerCluster: cluster });
    const clampedRes = await driver.generate({
      clientId: 'ext-rec-1',
      tabId: 101,
      projectId: 'proj-1',
      segmentId: 'seg-1',
      segmentIndex: 0,
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      resolution: '720p',
      aspectRatio: '9:16',
      durationSec: 8,
      outputsPerPrompt: 1,
      renderedPrompt: 'Burmese speech line',
      segmentText: 'မင်္ဂလာပါ',
      startAssetPath: startImgPath,
      endAssetPath: null,
      allowedAssetRoots: [tmpDir],
      downloadFilename: 'Flow/proj-1/seg_001.mp4',
      maxWaitMs: 1_000,
      pollIntervalMs: 20,
    });

    expect(clampedRes.ok).toBe(false);
    expect(clampedRes.errorCode).toBe('FLOW_DURATION_CLAMPED');
    expect(clampedRes.failoverCode).toBe('duration_clamped');
    expect(clampedRes.appliedDurationSec).toBe(6);
    expect(clampedRes.alreadySubmitted).toBe(false);
    expect(clampedRes.diagnosticMessage).toContain('6s');
    expect(probeCalls).toBeGreaterThanOrEqual(1);
    expect(configCalls).toBe(2); // Initial attempt + 1 bounded re-verification
    expect(submitClicks).toBe(0); // Zero wasted submits / zero credits burned!
    expect(
      clampedTransport.commands.some((c) => c.command === 'upload.dragDrop'),
    ).toBe(false);
    expect(classifyAutomationFailure(clampedRes.error ?? '').category).toBe('transient_retry');

    // Also verify fallbackModelId recovery when primary model remains clamped at 6s
    let fbActiveModel = 'omni_1_2_flash';
    let fbSubmitClicks = 0;
    const fallbackRecoveredTransport = new MockClusterTransport({
      initialTabs: [
        {
          tabId: 103,
          windowId: 1,
          url: 'https://flow.google.com/project/p-fb',
          title: 'Flow',
          active: true,
          pageMode: 'flow',
        },
      ],
      workerCallHandler: async (payload) => {
        const method = String(payload['method']);
        const args = (payload['params'] ?? {}) as Record<string, unknown>;
        if (method === 'checkGateAndCredits') {
          return {
            ok: true,
            result: {
              url: 'https://flow.google.com/project/p-fb',
              email: 'fb@gmail.com',
              creditsBalance: 70,
              activeModelId: fbActiveModel,
            },
          };
        }
        if (method === 'probeAndApplyModel') {
          fbActiveModel = String(args['primaryModelId'] ?? fbActiveModel);
          return {
            ok: true,
            result: { activeModelId: fbActiveModel, activeModelLabel: fbActiveModel },
          };
        }
        if (method === 'configureGenerationSettings') {
          return {
            ok: true,
            result: {
              ok: true,
              appliedDurationSec: fbActiveModel === 'veo_3_1_lite' ? 8 : 6,
              summaryText: fbActiveModel === 'veo_3_1_lite' ? '8 秒' : '6 秒',
            },
          };
        }
        if (method === 'fillPromptAndSubmit') {
          fbSubmitClicks += 1;
          return { ok: true, result: { ok: true, submitConfirmed: true, baselineTokens: [], baselineErrorTileCount: 0 } };
        }
        if (method === 'pollGenerationStatus') {
          return {
            ok: true,
            result: {
              state: 'ready',
              tile: {
                index: 0,
                tileId: 'tile-fb-1',
                asbToken: 'asb:CLIP_FB_1',
                mediaId: 'mid-fb-1',
                imgSrc: null,
                videoSrc: 'https://flow.google.com/asb/CLIP_FB_1=mm',
                durationSec: 8,
              },
            },
          };
        }
        return { ok: true, result: {} };
      },
    });
    const fbDriver = new FlowAutomationDriver(fallbackRecoveredTransport, {
      tabWorkerCluster: new TabWorkerCluster(fallbackRecoveredTransport as unknown as WsGateway),
    });
    const fbRes = await fbDriver.generate({
      clientId: 'ext-rec-1',
      tabId: 103,
      projectId: 'proj-fb',
      segmentId: 'seg-fb',
      segmentIndex: 0,
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      fallbackModelId: 'veo_3_1_lite',
      resolution: '720p',
      aspectRatio: '9:16',
      durationSec: 8,
      outputsPerPrompt: 1,
      renderedPrompt: 'Fallback recovery line',
      segmentText: 'Fallback',
      startAssetPath: null,
      endAssetPath: null,
      downloadFilename: 'Flow/proj-fb/seg_001.mp4',
      maxWaitMs: 1_000,
      pollIntervalMs: 20,
    });
    expect(fbRes.ok).toBe(true);
    expect(fbRes.appliedDurationSec).toBe(8);
    expect(fbSubmitClicks).toBe(1);

    // Now test case where 2nd configureGenerationSettings retry fixes duration to 8s -> proceeds & succeeds
    let retryConfigCount = 0;
    const recoveredTransport = new MockClusterTransport({
      initialTabs: [
        {
          tabId: 102,
          windowId: 1,
          url: 'https://flow.google.com/project/p-ok',
          title: 'Flow',
          active: true,
          pageMode: 'flow',
        },
      ],
      workerCallHandler: async (payload) => {
        const method = String(payload['method']);
        if (method === 'checkGateAndCredits') {
          return {
            ok: true,
            result: {
              url: 'https://flow.google.com/project/p-ok',
              email: 'ok@gmail.com',
              creditsBalance: 80,
              activeModelId: 'omni_1_2_flash',
            },
          };
        }
        if (method === 'configureGenerationSettings') {
          retryConfigCount += 1;
          return {
            ok: true,
            result: {
              ok: true,
              appliedDurationSec: retryConfigCount === 1 ? 6 : 8,
              summaryText: retryConfigCount === 1 ? '6 秒' : '8 秒',
            },
          };
        }
        if (method === 'prepareFrameSlot') {
          return {
            ok: true,
            result: {
              mounted: true,
              reused: true,
              mediaId: 'img-mid-1',
              src: 'https://flow.google.com/asb/REF_START_TOK=s512',
            },
          };
        }
        if (method === 'fillPromptAndSubmit') {
          return { ok: true, result: { ok: true, submitConfirmed: true, baselineTokens: [], baselineErrorTileCount: 0 } };
        }
        if (method === 'pollGenerationStatus') {
          return {
            ok: true,
            result: {
              state: 'ready',
              tile: {
                index: 0,
                tileId: 'tile-ok-1',
                asbToken: 'asb:CLIP_OK_1',
                mediaId: 'mid-ok-1',
                imgSrc: null,
                videoSrc: 'https://flow.google.com/asb/CLIP_OK_1=mm',
                durationSec: 8,
              },
            },
          };
        }
        return { ok: true, result: {} };
      },
    });

    const okDriver = new FlowAutomationDriver(recoveredTransport, {
      tabWorkerCluster: new TabWorkerCluster(recoveredTransport as unknown as WsGateway),
    });
    const okRes = await okDriver.generate({
      clientId: 'ext-rec-1',
      tabId: 102,
      projectId: 'proj-1',
      segmentId: 'seg-2',
      segmentIndex: 1,
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      resolution: '720p',
      aspectRatio: '9:16',
      durationSec: 8,
      outputsPerPrompt: 1,
      renderedPrompt: 'Burmese speech line 2',
      segmentText: 'မင်္ဂလာပါ ၂',
      startAssetPath: startImgPath,
      endAssetPath: null,
      allowedAssetRoots: [tmpDir],
      downloadFilename: 'Flow/proj-1/seg_002.mp4',
      maxWaitMs: 1_000,
      pollIntervalMs: 20,
    });

    expect(okRes.ok).toBe(true);
    expect(okRes.appliedDurationSec).toBe(8);
    expect(okRes.assignedClientId).toBe('ext-rec-1');
    expect(okRes.assignedTabId).toBe(102);
    expect(okRes.submittedAt).toBeGreaterThan(0);
    expect(okRes.assetSignature).toBe('asset:img-mid-1');
    expect(deriveFlowAssetSignature({})).toBeNull();
    expect(deriveFlowAssetSignature({ frameHint: 'frame_001.png' })).toBe('frame:frame_001');
    expect(retryConfigCount).toBe(2);
  });

  it('recovers post-submit WORKER_TIMEOUT & FLOW_TILE_LOAD_FAILED via pre-retry scanVideoTiles + bounded reload without duplicate Submit clicks', async () => {
    let submitCount = 0;
    let hovered = false;
    let submittedCallbackInfo: Record<string, unknown> | null = null;
    let capturedPollArgs: Record<string, unknown> | null = null;

    // Case A: WORKER_TIMEOUT after submit -> pre-retry scanVideoTiles correlates Layer 3.5 AI-summary tile -> hover -> ok: true
    const timeoutRecoverTransport = new MockClusterTransport({
      initialTabs: [
        {
          tabId: 201,
          windowId: 1,
          url: 'https://flow.google.com/project/p-rec',
          title: 'Flow',
          active: true,
          pageMode: 'flow',
        },
      ],
      workerCallHandler: async (payload) => {
        const method = String(payload['method']);
        if (method === 'checkGateAndCredits') {
          return {
            ok: true,
            result: {
              url: 'https://flow.google.com/project/p-rec',
              email: 'rec@gmail.com',
              creditsBalance: 100,
              activeModelId: 'omni_1_2_flash',
            },
          };
        }
        if (method === 'configureGenerationSettings') {
          return { ok: true, result: { ok: true, appliedDurationSec: 8 } };
        }
        if (method === 'prepareFrameSlot') {
          return { ok: true, result: { mounted: true, reused: true } };
        }
        if (method === 'fillPromptAndSubmit') {
          submitCount += 1;
          return {
            ok: true,
            result: {
              ok: true,
              submitConfirmed: true,
              baselineTokens: ['asb:OLD_HIST_1'],
              baselineErrorTileCount: 0,
              baselineErrorSignatures: ['sig-hist-err-1'],
              baselineErrorTexts: ['Old transient error'],
              baselineAlertTexts: ['Old alert banner'],
            },
          };
        }
        if (method === 'pollGenerationStatus') {
          capturedPollArgs = (payload['params'] ?? null) as Record<string, unknown> | null;
          return { ok: false, error: 'TAB_WORKER_TIMEOUT', code: 'WORKER_TIMEOUT' };
        }
        if (method === 'scanVideoTiles') {
          return {
            ok: true,
            result: {
              url: 'https://flow.google.com/project/p-rec',
              errorTileCount: 0,
              gateError: false,
              tiles: [
                {
                  index: 0,
                  tileId: null,
                  asbToken: 'asb:NEW_RECOVERED_99',
                  mediaId: null,
                  imgSrc: 'https://flow.google.com/asb/NEW_RECOVERED_99=s512',
                  videoSrc: null,
                  durationSec: 8,
                  promptAria: 'Person walking and speaking Burmese',
                  hasProgress: false,
                  hasError: false,
                  isErrorTile: false,
                  observedAt: Date.now(),
                  completedAt: Date.now(),
                  assetSignature: null,
                },
                {
                  index: 1,
                  tileId: null,
                  asbToken: 'asb:OLD_HIST_1',
                  mediaId: null,
                  imgSrc: 'https://flow.google.com/asb/OLD_HIST_1=s512',
                  videoSrc: null,
                  durationSec: 8,
                  promptAria: 'Old clip',
                  hasProgress: false,
                  hasError: false,
                  isErrorTile: false,
                },
              ],
            },
          };
        }
        if (method === 'hoverTileAndRead') {
          hovered = true;
          return {
            ok: true,
            result: {
              found: true,
              tileId: null,
              asbToken: 'asb:NEW_RECOVERED_99',
              mediaId: null,
              videoSrc: 'https://flow.google.com/asb/NEW_RECOVERED_99=mm',
              durationSec: 8,
            },
          };
        }
        return { ok: true, result: {} };
      },
    });

    const clusterA = new TabWorkerCluster(timeoutRecoverTransport as unknown as WsGateway);
    const driverA = new FlowAutomationDriver(timeoutRecoverTransport, { tabWorkerCluster: clusterA });
    const resA = await driverA.generate({
      clientId: 'ext-rec-1',
      tabId: 201,
      projectId: 'proj-rec',
      segmentId: 'seg-rec-1',
      segmentIndex: 0,
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      resolution: '720p',
      aspectRatio: '9:16',
      durationSec: 8,
      outputsPerPrompt: 1,
      renderedPrompt: 'Burmese narration',
      segmentText: 'မင်္ဂလာပါ',
      startAssetPath: null,
      endAssetPath: null,
      downloadFilename: 'Flow/proj-rec/01.mp4',
      maxWaitMs: 2_000,
      pollIntervalMs: 20,
      onSubmissionTelemetry: (info) => {
        submittedCallbackInfo = info as unknown as Record<string, unknown>;
      },
    });

    expect(resA.ok).toBe(true);
    expect(submitCount).toBe(1);
    expect(hovered).toBe(true);
    expect(capturedPollArgs).toMatchObject({
      baselineErrorSignatures: ['sig-hist-err-1'],
      baselineErrorTexts: ['Old transient error'],
      baselineAlertTexts: ['Old alert banner'],
    });
    expect(resA.downloadUrl).toBe('https://flow.google.com/asb/NEW_RECOVERED_99=mm');
    expect(submittedCallbackInfo).toMatchObject({
      assignedClientId: 'ext-rec-1',
      assignedTabId: 201,
    });
    expect(typeof submittedCallbackInfo?.['submittedAt']).toBe('number');

    // Case B: FLOW_TILE_LOAD_FAILED triggers bounded tab.reload + re-scan and recovers tile!
    let requiredReloads = 2;
    let audioMode: 'visible' | 'blank' | null = null;
    let gateOnFirstReload: string | null = null;
    let refreshes = 0;
    let submissions = 0;
    const tileLoadRecoverTransport: MockClusterTransport = new MockClusterTransport({
      initialTabs: [
        {
          tabId: 202,
          windowId: 1,
          url: 'https://flow.google.com/project/p-tile-err',
          title: 'Flow',
          active: true,
          pageMode: 'flow',
        },
      ],
      workerCallHandler: async (payload): Promise<unknown> => {
        const method = String(payload['method']);
        if (method === 'checkGateAndCredits') {
          return {
            ok: true,
            result: {
              url: 'https://flow.google.com/project/p-tile-err',
              email: 'tile@gmail.com',
              creditsBalance: 90,
              activeModelId: 'omni_1_2_flash',
            },
          };
        }
        if (method === 'configureGenerationSettings') {
          return { ok: true, result: { ok: true, appliedDurationSec: 8 } };
        }
        if (method === 'prepareFrameSlot') {
          return { ok: true, result: { mounted: true, reused: true } };
        }
        if (method === 'fillPromptAndSubmit') {
          submissions++;
          return { ok: true, result: { ok: true, submitConfirmed: true, baselineTokens: [], baselineErrorTileCount: 0 } };
        }
        if (method === 'pollGenerationStatus') {
          return {
            ok: true,
            result: {
              state: 'error',
              errorCode: audioMode ? 'FLOW_AUDIO_GENERATION_FAILED' : 'FLOW_TILE_LOAD_FAILED',
              error: audioMode ? '音频生成失败，请尝试使用其他提示或发送反馈。' : '失敗 無法載入影片。',
            },
          };
        }
        if (method === 'scanVideoTiles') {
          refreshes = tileLoadRecoverTransport.commands.filter(c => c.command === 'tab.reload').length;
          if (audioMode === 'blank') return { ok: true, result: { tiles: [] } };
          if (audioMode) return { ok: true, result: { tiles: [{ index: 0, hasError: true, isErrorTile: true, hasProgress: false }] } };
          if (gateOnFirstReload !== null && refreshes > 0) return {
            ok: true, result: { gateError: true, gateCode: gateOnFirstReload || undefined, tiles: [] },
          };
          const sawReload = refreshes >= requiredReloads;
          return {
            ok: true,
            result: {
              tiles: sawReload
                ? [
                    {
                      index: 0,
                      tileId: 'tile-healed-1',
                      asbToken: 'asb:HEALED_VIDEO_1',
                      mediaId: 'mid-healed-1',
                      imgSrc: 'https://flow.google.com/asb/HEALED_VIDEO_1=s512',
                      videoSrc: 'https://flow.google.com/asb/HEALED_VIDEO_1=mm',
                      durationSec: 8,
                      promptAria: 'Burmese narration',
                      hasProgress: false,
                      hasError: false,
                      isErrorTile: false,
                      observedAt: Date.now(),
                      completedAt: Date.now(),
                    },
                  ]
                : [],
            },
          };
        }
        return { ok: true, result: {} };
      },
    });

    const clusterB = new TabWorkerCluster(tileLoadRecoverTransport as unknown as WsGateway);
    const driverB = new FlowAutomationDriver(tileLoadRecoverTransport, { tabWorkerCluster: clusterB });
    const runTileRecovery = () => driverB.generate({
      clientId: 'ext-rec-1',
      tabId: 202,
      projectId: 'proj-tile',
      segmentId: 'seg-tile-1',
      segmentIndex: 0,
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      resolution: '720p',
      aspectRatio: '9:16',
      durationSec: 8,
      outputsPerPrompt: 1,
      renderedPrompt: 'Burmese narration',
      segmentText: 'မင်္ဂလာပါ',
      startAssetPath: null,
      endAssetPath: null,
      downloadFilename: 'Flow/proj-tile/01.mp4',
      maxWaitMs: 2_000,
      pollIntervalMs: 20,
    });

    const resB = await runTileRecovery();
    expect(refreshes).toBe(2);
    expect(submissions).toBe(1);
    expect(resB.ok).toBe(true);
    expect(resB.mediaId).toBe('mid-healed-1');

    requiredReloads = 3;
    tileLoadRecoverTransport.commands.length = 0;
    expect(await runTileRecovery()).toMatchObject({
      ok: false, alreadySubmitted: true, errorCode: 'FLOW_TILE_LOAD_FAILED',
    });
    expect(refreshes).toBe(2);
    expect(submissions).toBe(2);

    for (const [code, expected] of [
      ['VERIFICATION_REQUIRED', 'unusual_activity'], ['LOGIN_REQUIRED', 'auth_expired'],
      ['RATE_LIMITED', 'rate_limited'], ['ACCESS_DENIED', 'access_denied'],
      ['QUOTA_FULL', 'credits_exhausted'], ['BUSINESS_ERROR', undefined], ['', undefined],
    ] as const) {
      gateOnFirstReload = code;
      const prior = submissions;
      tileLoadRecoverTransport.commands.length = 0;
      const blocked = await runTileRecovery();
      expect(blocked).toMatchObject({ ok: false, alreadySubmitted: true, errorCode: code || 'BUSINESS_ERROR' });
      expect(blocked.failoverCode).toBe(expected);
      expect(refreshes).toBe(1);
      expect(submissions).toBe(prior + 1);
    }

    audioMode = 'visible';
    tileLoadRecoverTransport.commands.length = 0;
    expect(await runTileRecovery()).toMatchObject({
      ok: false, errorCode: 'FLOW_AUDIO_GENERATION_FAILED', alreadySubmitted: false,
    });
    expect(refreshes).toBe(0);
    audioMode = 'blank';
    expect(await runTileRecovery()).toMatchObject({
      ok: false, errorCode: 'FLOW_AUDIO_GENERATION_FAILED', alreadySubmitted: true,
    });
    expect(refreshes).toBe(0);

    // Case C: WORKER_TIMEOUT + scanVideoTiles finds in_progress tile -> returns alreadySubmitted: true to prevent duplicate burn
    const inProgressTransport = new MockClusterTransport({
      initialTabs: [
        {
          tabId: 203,
          windowId: 1,
          url: 'https://flow.google.com/project/p-inprog',
          title: 'Flow',
          active: true,
          pageMode: 'flow',
        },
      ],
      workerCallHandler: async (payload) => {
        const method = String(payload['method']);
        if (method === 'checkGateAndCredits') {
          return {
            ok: true,
            result: {
              url: 'https://flow.google.com/project/p-inprog',
              email: 'inprog@gmail.com',
              creditsBalance: 90,
              activeModelId: 'omni_1_2_flash',
            },
          };
        }
        if (method === 'configureGenerationSettings') {
          return { ok: true, result: { ok: true, appliedDurationSec: 8 } };
        }
        if (method === 'prepareFrameSlot') {
          return { ok: true, result: { mounted: true, reused: true } };
        }
        if (method === 'fillPromptAndSubmit') {
          return { ok: true, result: { ok: true, submitConfirmed: true, baselineTokens: [], baselineErrorTileCount: 0 } };
        }
        if (method === 'pollGenerationStatus') {
          return { ok: false, error: 'TAB_WORKER_TIMEOUT', code: 'WORKER_TIMEOUT' };
        }
        if (method === 'scanVideoTiles') {
          return {
            ok: true,
            result: {
              tiles: [
                {
                  index: 0,
                  tileId: 'tile-rendering-1',
                  asbToken: null,
                  mediaId: null,
                  imgSrc: null,
                  videoSrc: null,
                  durationSec: null,
                  promptAria: 'Burmese narration',
                  hasProgress: true,
                  hasError: false,
                  isErrorTile: false,
                },
              ],
            },
          };
        }
        return { ok: true, result: {} };
      },
    });

    const clusterC = new TabWorkerCluster(inProgressTransport as unknown as WsGateway);
    const driverC = new FlowAutomationDriver(inProgressTransport, { tabWorkerCluster: clusterC });
    const resC = await driverC.generate({
      clientId: 'ext-rec-1',
      tabId: 203,
      projectId: 'proj-inprog',
      segmentId: 'seg-inprog-1',
      segmentIndex: 0,
      platform: 'flow',
      modelId: 'omni_1_2_flash',
      resolution: '720p',
      aspectRatio: '9:16',
      durationSec: 8,
      outputsPerPrompt: 1,
      renderedPrompt: 'Burmese narration',
      segmentText: 'မင်္ဂလာပါ',
      startAssetPath: null,
      endAssetPath: null,
      downloadFilename: 'Flow/proj-inprog/01.mp4',
      maxWaitMs: 30,
      pollIntervalMs: 20,
    });

    expect(resC.ok).toBe(false);
    expect(resC.alreadySubmitted).toBe(true);
    expect(resC.errorCode).toBe('WORKER_TIMEOUT');
    expect(resC.diagnosticMessage).toBeTruthy();
    expect(resC.error).not.toBe('unknown_error');
  });

  it('detaches Vids CDP immediately before ISOLATED-world polling and maps 429/403/quota errors cleanly', async () => {
    let pollStep = 0;
    const vidsSuccessTransport = new MockClusterTransport({
      initialTabs: [
        {
          tabId: 301,
          windowId: 1,
          url: 'https://docs.google.com/videos/d/v-doc-1/edit',
          title: 'Google Vids',
          active: true,
          pageMode: 'vids',
        },
      ],
      workerCallHandler: async (payload) => {
        const method = String(payload['method']);
        if (method === 'checkGateAndAccount') {
          return { ok: true, result: { email: 'vids.iso@gmail.com', url: 'https://docs.google.com/videos/d/v-doc-1/edit' } };
        }
        if (method === 'checkVidsErrorState') {
          return { ok: true, result: { hasError: false } };
        }
        if (method === 'snapshotVidsBaseline') {
          return { ok: true, result: { genIds: [], videoSrcs: [], failedCount: 0, failedTexts: [], alertTexts: [] } };
        }
        if (method === 'pollVidsGenerationStatus') {
          pollStep += 1;
          if (pollStep === 1) {
            return { ok: true, result: { state: 'in_progress', ready: false, failed: false, errorText: null, mediaId: null, url: null } };
          }
          return {
            ok: true,
            result: {
              state: 'ready',
              ready: true,
              failed: false,
              errorText: null,
              mediaId: 'vids-iso-99',
              url: 'https://lh3.googleusercontent.com/vids/iso-99.mp4',
            },
          };
        }
        return { ok: true, result: {} };
      },
      cdpEvaluateHandler: (expr) => {
        if (expr === 'document.visibilityState') return 'hidden';
        if (expr.includes('Google Vids generate button not found')) return { ready: true, visible: true, disabled: false, cx: 1210, cy: 640 };
      if (expr.includes('new_generation_card')) return { accepted: true, reason: 'generation_started' };
      if (expr.includes('previewReady: images.length')) return { previewReady: true };
      if (expr.includes('matched: Boolean')) return { matched: true };
        if (expr.includes('collapsiblePromptBoxContainerWithTabsExpanded')) return { ok: true, sidebarOpen: true };
        if (expr.includes('javascriptMaterialdesignGm3WizSlider-slider__track')) return { ok: true, appliedDurationSec: 8 };
        if (expr.includes('promptTextAreaPromptRichTextInputInternal')) return { focused: true, hasText: true };
        return { ok: true };
      },
    });

    const vidsDriver = new VidsAutomationDriver(vidsSuccessTransport, { submitCaptureWindowMs: 5 });
    const vidsOk = await vidsDriver.generate({
      clientId: 'ext-rec-1',
      tabId: 301,
      projectId: 'proj-vids-iso',
      segmentId: 'seg-vids-1',
      segmentIndex: 0,
      platform: 'vids',
      modelId: 'vids_default',
      resolution: '720p',
      aspectRatio: '9:16',
      durationSec: 8,
      outputsPerPrompt: 1,
      renderedPrompt: 'Burmese Vids scene',
      segmentText: 'မင်္ဂလာပါ',
      startAssetPath: null,
      endAssetPath: null,
      downloadFilename: 'Vids/proj-vids-iso/01.mp4',
      maxWaitMs: 2_000,
      pollIntervalMs: 15,
    });

    expect(vidsOk.ok).toBe(true);
    expect(vidsOk.mediaId).toBe('vids-iso-99');
    expect(vidsOk.appliedDurationSec).toBe(8);
    // CRITICAL: CDP must be completely detached during EVERY pollVidsGenerationStatus call!
    expect(vidsSuccessTransport.attachedHistoryDuringVidsPoll).toEqual([0, 0]);
    expect(vidsSuccessTransport.attachedTabs.size).toBe(0);
    // Focus emulation must have been turned off before polling started
    const focusCmds = vidsSuccessTransport.commands.filter(
      (c) => c.command === 'cdp.send' && c.payload['method'] === 'Emulation.setFocusEmulationEnabled',
    );
    expect(focusCmds.map((c) => (c.payload['params'] as { enabled?: boolean }).enabled)).toEqual([true, false]);

    // Test ISOLATED-world 429 / 403 / quota error mapping through classifyVidsHttpError
    const errorCases: Array<{
      workerResult: Record<string, unknown>;
      expectedFailover: string;
      expectedStatus?: number;
    }> = [
      {
        workerResult: {
          state: 'error',
          ready: false,
          failed: true,
          errorCode: 'RATE_LIMITED',
          httpStatus: 429,
          errorText: 'Too many requests (429)',
        },
        expectedFailover: 'vids_quota_exceeded',
        expectedStatus: 429,
      },
      {
        workerResult: {
          state: 'error',
          ready: false,
          failed: true,
          errorCode: 'QUOTA_FULL',
          httpStatus: 403,
          errorText: 'Hourly limit reached',
        },
        expectedFailover: 'vids_quota_exceeded',
        expectedStatus: 403,
      },
      {
        workerResult: {
          state: 'error',
          ready: false,
          failed: true,
          errorCode: 'LOGIN_REQUIRED',
          httpStatus: 403,
          errorText: 'Forbidden',
        },
        expectedFailover: 'auth_expired',
        expectedStatus: 403,
      },
    ];

    for (const tc of errorCases) {
      const errTransport = new MockClusterTransport({
        initialTabs: [
          {
            tabId: 302,
            windowId: 1,
            url: 'https://docs.google.com/videos/d/v-doc-err/edit',
            title: 'Google Vids',
            active: true,
            pageMode: 'vids',
          },
        ],
        workerCallHandler: async (payload) => {
          const method = String(payload['method']);
          if (method === 'checkGateAndAccount') return { ok: true, result: { email: 'vids.err@gmail.com' } };
          if (method === 'checkVidsErrorState') return { ok: true, result: { hasError: false } };
          if (method === 'snapshotVidsBaseline') return { ok: true, result: { genIds: [], videoSrcs: [], failedCount: 0 } };
          if (method === 'pollVidsGenerationStatus') return { ok: true, result: tc.workerResult };
          return { ok: true, result: {} };
        },
        cdpEvaluateHandler: (expr) => {
          if (expr === 'document.visibilityState') return 'visible';
          if (expr.includes('Google Vids generate button not found')) return { ready: true, visible: true, disabled: false, cx: 1210, cy: 640 };
      if (expr.includes('new_generation_card')) return { accepted: true, reason: 'generation_started' };
      if (expr.includes('previewReady: images.length')) return { previewReady: true };
      if (expr.includes('matched: Boolean')) return { matched: true };
        if (expr.includes('collapsiblePromptBoxContainerWithTabsExpanded')) return { ok: true, sidebarOpen: true };
          if (expr.includes('javascriptMaterialdesignGm3WizSlider-slider__track')) return { ok: true, appliedDurationSec: 8 };
          if (expr.includes('promptTextAreaPromptRichTextInputInternal')) return { focused: true, hasText: true };
          return { ok: true };
        },
      });

      const res = await new VidsAutomationDriver(errTransport, { submitCaptureWindowMs: 5 }).generate({
        clientId: 'ext-rec-1',
        tabId: 302,
        projectId: 'proj-vids-err',
        segmentId: 'seg-vids-err',
        segmentIndex: 0,
        platform: 'vids',
        modelId: 'vids_default',
        resolution: '720p',
        aspectRatio: '9:16',
        durationSec: 8,
        outputsPerPrompt: 1,
        renderedPrompt: 'Test error mapping',
        segmentText: 'Test',
        startAssetPath: null,
        endAssetPath: null,
        downloadFilename: 'Vids/proj-vids-err/01.mp4',
        maxWaitMs: 1_000,
        pollIntervalMs: 15,
      });

      expect(res.ok).toBe(false);
      expect(res.failoverCode).toBe(tc.expectedFailover);
      expect(res.httpStatus).toBe(tc.expectedStatus);
      expect(errTransport.attachedHistoryDuringVidsPoll).toEqual([0]);
      expect(errTransport.attachedTabs.size).toBe(0);
    }

    // Mid-submit CDP detach ('session is not attached') maps to failoverCode: 'browser_disconnected'
    const detachTransport = new MockClusterTransport({
      initialTabs: [
        {
          tabId: 303,
          windowId: 1,
          url: 'https://docs.google.com/videos/d/v-doc-detach/edit',
          title: 'Google Vids',
          active: true,
          pageMode: 'vids',
        },
      ],
      workerCallHandler: async (payload) => {
        const method = String(payload['method']);
        if (method === 'checkGateAndAccount') return { ok: true, result: { email: 'vids.detach@gmail.com' } };
        if (method === 'checkVidsErrorState') return { ok: true, result: { hasError: false } };
        if (method === 'snapshotVidsBaseline') return { ok: true, result: { genIds: [], videoSrcs: [], failedCount: 0 } };
        return { ok: true, result: {} };
      },
      cdpEvaluateHandler: (expr) => {
        if (expr === 'document.visibilityState') return 'visible';
        if (expr.includes('Google Vids generate button not found')) {
          throw new Error('Cannot send CDP method "Runtime.evaluate": session is not attached');
        }
        if (expr.includes('Google Vids generate button not found')) return { ready: true, visible: true, disabled: false, cx: 1210, cy: 640 };
      if (expr.includes('new_generation_card')) return { accepted: true, reason: 'generation_started' };
      if (expr.includes('previewReady: images.length')) return { previewReady: true };
      if (expr.includes('matched: Boolean')) return { matched: true };
        if (expr.includes('collapsiblePromptBoxContainerWithTabsExpanded')) return { ok: true, sidebarOpen: true };
        if (expr.includes('javascriptMaterialdesignGm3WizSlider-slider__track')) return { ok: true, appliedDurationSec: 8 };
        if (expr.includes('promptTextAreaPromptRichTextInputInternal')) return { focused: true, hasText: true };
        return { ok: true };
      },
    });
    const detachRes = await new VidsAutomationDriver(detachTransport, { submitCaptureWindowMs: 5 }).generate({
      clientId: 'ext-rec-1',
      tabId: 303,
      projectId: 'proj-vids-detach',
      segmentId: 'seg-vids-detach',
      segmentIndex: 0,
      platform: 'vids',
      modelId: 'vids_default',
      resolution: '720p',
      aspectRatio: '9:16',
      durationSec: 8,
      outputsPerPrompt: 1,
      renderedPrompt: 'Test detach error',
      segmentText: 'Test',
      startAssetPath: null,
      endAssetPath: null,
      downloadFilename: 'Vids/proj-vids-detach/01.mp4',
      maxWaitMs: 1_000,
      pollIntervalMs: 15,
    });
    expect(detachRes.ok).toBe(false);
    expect(detachRes.failoverCode).toBe('browser_disconnected');
  });

  it('honors WsGateway reconnect grace (WAIT_FOR_ONLINE_GRACE_MS), BrowserServiceRegistry TAB_CLOSED recovery, and CdpSessionRelay Runtime.enable block', async () => {
    expect(WAIT_FOR_ONLINE_GRACE_MS).toBeGreaterThanOrEqual(12_000);

    // 1. WsGateway reconnect grace during MV3 SW cold-wake
    const gw = new WsGateway({ port: 0, host: '127.0.0.1', leaseTimeoutMs: 5_000 });
    const addr = await gw.start();
    const wsUrl = `ws://${addr.host}:${addr.port}${addr.path}`;
    const ws1 = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => ws1.once('open', () => resolve()));
    const welcome1 = new Promise<void>((resolve) => ws1.once('message', () => resolve()));
    ws1.send(JSON.stringify({ type: 'hello', clientId: 'sw-wake-1', pageMode: 'flow', pageUrl: 'https://flow.google.com/', tabId: 1 }));
    await welcome1;

    // Simulate abrupt SW sleep socket drop (non-client_done)
    ws1.terminate();
    await new Promise((r) => setTimeout(r, 40));
    expect(gw.isClientConnected('sw-wake-1')).toBe(false);
    expect(gw.isClientOnlineOrReconnecting('sw-wake-1', 5_000)).toBe(true);

    // Start sendCommand with waitForOnlineGraceMs while client reconnects 80ms later
    const cmdPromise = gw.sendCommand<{ pong: boolean }>('sw-wake-1', 'health.ping', {}, 2_000, {
      waitForOnlineGraceMs: 2_000,
    });
    const ws2 = new WebSocket(wsUrl);
    ws2.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      if (msg['type'] === 'command' && msg['command'] === 'health.ping') {
        ws2.send(JSON.stringify({ type: 'response', requestId: msg['requestId'], ok: true, data: { pong: true } }));
      }
    });
    setTimeout(() => {
      if (ws2.readyState === WebSocket.OPEN) {
        ws2.send(JSON.stringify({ type: 'hello', clientId: 'sw-wake-1', pageMode: 'flow', pageUrl: 'https://flow.google.com/', tabId: 1 }));
      } else {
        ws2.once('open', () => {
          ws2.send(JSON.stringify({ type: 'hello', clientId: 'sw-wake-1', pageMode: 'flow', pageUrl: 'https://flow.google.com/', tabId: 1 }));
        });
      }
    }, 80);

    await expect(cmdPromise).resolves.toEqual({ pong: true });
    ws2.terminate();
    await gw.close();

    // 2. BrowserServiceRegistry reconnect grace + TAB_CLOSED / stale frame recovery
    let callAttempt = 0;
    const regTransport = new MockClusterTransport({
      initialTabs: [
        {
          tabId: 501,
          windowId: 1,
          url: 'https://flow.google.com/project/p-reg',
          title: 'Flow',
          active: true,
          pageMode: 'flow',
        },
      ],
      workerCallHandler: async (payload) => {
        if (payload['method'] === 'checkGateAndCredits') {
          callAttempt += 1;
          if (callAttempt === 1) {
            return { ok: false, error: 'TAB_CLOSED', code: 'TAB_CLOSED' };
          }
          return {
            ok: true,
            result: {
              email: 'reg@gmail.com',
              creditsBalance: 75,
              url: 'https://flow.google.com/project/p-reg',
            },
          };
        }
        return { ok: true, result: {} };
      },
    });
    const fakePersistence = {
      listBrowserServicePrefs: async () => [],
      setBrowserServicePref: async (_c: string, _s: PlatformId, _e: boolean) => undefined,
      listBrowserAliases: async () => [],
      setBrowserAlias: async () => undefined,
    } as unknown as PersistenceClient;
    const regCluster = new TabWorkerCluster(regTransport as unknown as WsGateway);
    const registry = new BrowserServiceRegistry({
      persistence: fakePersistence,
      tabWorkerCluster: regCluster,
      reconnectGraceMs: 120,
    });
    await registry.initialize();

    // First toggle hits TAB_CLOSED on call #1 -> automatically re-acquires & retries call #2 -> ready!
    const recoveredSvc = await registry.toggle('ext-rec-1', 'flow', true);
    expect(recoveredSvc.status).toBe('ready');
    expect(recoveredSvc.creditsBalance).toBe(75);
    expect(callAttempt).toBe(2);

    // Brief offline during reconnect grace keeps status 'ready' instead of prematurely flipping to BROWSER_OFFLINE
    regTransport.online = false;
    await registry.reconcileAll([]);
    expect(registry.getServicesForClient('ext-rec-1').flow.status).toBe('ready');

    // After grace window expires without reconnect, transitions cleanly to BROWSER_OFFLINE
    await new Promise((r) => setTimeout(r, 180));
    expect(registry.getServicesForClient('ext-rec-1').flow.status).toBe('error');
    expect(registry.getServicesForClient('ext-rec-1').flow.errorCode).toBe('BROWSER_OFFLINE');
    registry.dispose();

    // 3. CdpSessionRelay refuses Runtime.enable and cleans up attached state on detachAfter: true
    const relay = new CdpSessionRelay(regTransport, 'ext-rec-1', 501);
    regTransport.online = true;
    await relay.attach();
    await expect(relay.send('Runtime.enable')).rejects.toThrow(/forbidden/i);
    await relay.dispatchNativeFileDrag([startImgPath], 100, 100, { detachAfter: true });
    expect(relay.isAttached()).toBe(false);
    expect(regTransport.attachedTabs.size).toBe(0);
  });

  it('FlowAutomationDriver refuses to emit polling/40% when fillPromptAndSubmit returns submitNotAccepted', async () => {
    let submittedCallbacks = 0;
    const progressEvents: Array<{ stage: string; progress: number }> = [];
    const calledMethods: string[] = [];
    const noSubmitTransport = new MockClusterTransport({
      initialTabs: [
        {
          tabId: 101,
          windowId: 1,
          url: 'https://flow.google.com/project/p-unaccepted',
          title: 'Flow',
          active: true,
          pageMode: 'flow',
        },
      ],
      workerCallHandler: async (payload) => {
        const method = String(payload['method'] ?? '');
        calledMethods.push(method);
        if (method === 'checkGateAndCredits') {
          return {
            ok: true,
            result: {
              url: 'https://flow.google.com/project/p-unaccepted',
              email: 'ultra@gmail.com',
              creditsBalance: 54,
              activeModelId: 'veo_3_1_lite_low_priority',
              activeModelCost: 0,
              planTier: 'ultra',
            },
          };
        }
        if (method === 'probeAndApplyModel') {
          return {
            ok: true,
            result: {
              activeModelId: 'veo_3_1_lite_low_priority',
              activeModelLabel: 'Veo 3.1 - Lite [Lower Priority]',
              activeModelCost: 0,
              hasDurationControl: false,
              activeDurationSec: 8,
            },
          };
        }
        if (method === 'configureGenerationSettings') {
          return {
            ok: true,
            result: {
              ok: true,
              appliedDurationSec: 8,
              hasDurationControl: true,
              activeResolution: '720p',
              summaryText: '동영상 · 720p · 8초 · x1',
            },
          };
        }
        if (method === 'fillPromptAndSubmit') {
          return {
            ok: true,
            result: {
              ok: false,
              submitNotAccepted: true,
              error: '点击生成按钮后 Flow 页面未响应提交（提示词仍在输入框中，未开始生成且未扣分）',
            },
          };
        }
        return { ok: true, result: { mounted: true, reused: true } };
      },
    });

    const cluster = new TabWorkerCluster(noSubmitTransport as unknown as WsGateway);
    const driver = new FlowAutomationDriver(noSubmitTransport, { tabWorkerCluster: cluster });
    const res = await driver.generate({
      clientId: 'ext-rec-1',
      tabId: 101,
      projectId: 'proj-unaccepted',
      segmentId: 'seg-2',
      segmentIndex: 1,
      platform: 'flow',
      modelId: 'veo_3_1_lite_low_priority',
      fallbackModelId: null,
      lockedModel: true,
      requireZeroCredits: true,
      resolution: '720p',
      aspectRatio: '9:16',
      durationSec: 8,
      outputsPerPrompt: 1,
      renderedPrompt: 'Test unaccepted prompt',
      segmentText: 'Test unaccepted',
      startAssetPath: null,
      endAssetPath: null,
      allowedAssetRoots: [tmpDir],
      downloadFilename: 'Flow/proj-1/seg_002.mp4',
      maxWaitMs: 1_000,
      pollIntervalMs: 50,
      onSubmitted: () => {
        submittedCallbacks += 1;
      },
      onProgress: (ev) => {
        progressEvents.push({ stage: ev.stage, progress: ev.progress });
      },
    });

    expect(res.ok).toBe(false);
    expect(res.alreadySubmitted).toBe(false);
    expect(res.errorCode).toBe('FLOW_SUBMIT_NOT_ACCEPTED');
    expect(submittedCallbacks).toBe(0);
    expect(progressEvents.some((p) => p.stage === 'polling' || p.progress === 40)).toBe(false);
    expect(calledMethods).not.toContain('pollGenerationStatus');
  });

  it('FlowAutomationDriver emits 0% during pre-poll phases & no fake 40%, forwards real tile progressPercent, and getSegmentStatusMeta uses accurate stage labels', async () => {
    expect(getSegmentStatusMeta('claimed').label).toBe('准备中');
    expect(getSegmentStatusMeta('uploading').label).toBe('传图中');
    expect(getSegmentStatusMeta('submitting').label).toBe('提交中');
    expect(getSegmentStatusMeta('polling').label).toBe('跑图中');
    expect(getSegmentStatusMeta('downloading').label).toBe('下载中');
    expect(getSegmentStatusMeta('qc_checking').label).toBe('质检中');
    expect(getSegmentStatusMeta('ready').label).toBe('已完成');

    const progressEvents: Array<{ stage: string; progress: number }> = [];
    let pollStep = 0;
    const realPctTransport = new MockClusterTransport({
      initialTabs: [
        {
          tabId: 101,
          windowId: 1,
          url: 'https://flow.google.com/project/p-real-pct',
          title: 'Flow',
          active: true,
          pageMode: 'flow',
        },
      ],
      workerCallHandler: async (payload) => {
        const method = String(payload['method'] ?? '');
        if (method === 'checkGateAndCredits') {
          return {
            ok: true,
            result: {
              url: 'https://flow.google.com/project/p-real-pct',
              email: 'ultra@gmail.com',
              creditsBalance: 6,
              activeModelId: 'veo_3_1_lite_low_priority',
              activeModelCost: 0,
              planTier: 'ultra',
            },
          };
        }
        if (method === 'probeAndApplyModel') {
          return {
            ok: true,
            result: {
              activeModelId: 'veo_3_1_lite_low_priority',
              activeModelLabel: 'Veo 3.1 - Lite [Lower Priority]',
              activeModelCost: 0,
              hasDurationControl: true,
              activeDurationSec: 8,
            },
          };
        }
        if (method === 'configureGenerationSettings') {
          return {
            ok: true,
            result: {
              ok: true,
              appliedDurationSec: 8,
              hasDurationControl: true,
              activeResolution: '720p',
              summaryText: '동영상 · 720p · 8초 · x1',
            },
          };
        }
        if (method === 'fillPromptAndSubmit') {
          return {
            ok: true,
            result: {
              ok: true,
              submitConfirmed: true,
              baselineTokens: [],
              baselineVideoTileCount: 0,
              baselineContainerCount: 0,
              baselineErrorTileCount: 0,
            },
          };
        }
        if (method === 'pollGenerationStatus') {
          pollStep += 1;
          if (pollStep === 1) {
            return {
              ok: true,
              result: {
                state: 'in_progress',
                tile: {
                  index: 0,
                  tileId: 'tile-1',
                  asbToken: null,
                  mediaId: null,
                  imgSrc: null,
                  videoSrc: null,
                  durationSec: null,
                  progressPercent: 62,
                },
              },
            };
          }
          return {
            ok: true,
            result: {
              state: 'ready',
              tile: {
                index: 0,
                tileId: 'tile-1',
                asbToken: 'asb:DONE_1',
                mediaId: 'media-1',
                imgSrc: null,
                videoSrc: 'https://flow.google.com/asb/DONE_1=mm',
                durationSec: 8,
              },
            },
          };
        }
        return { ok: true, result: { mounted: true, reused: true } };
      },
    });

    const cluster = new TabWorkerCluster(realPctTransport as unknown as WsGateway);
    const driver = new FlowAutomationDriver(realPctTransport, { tabWorkerCluster: cluster });
    const res = await driver.generate({
      clientId: 'ext-rec-1',
      tabId: 101,
      projectId: 'proj-real-pct',
      segmentId: 'seg-1',
      segmentIndex: 0,
      platform: 'flow',
      modelId: 'veo_3_1_lite_low_priority',
      fallbackModelId: null,
      lockedModel: true,
      requireZeroCredits: true,
      resolution: '720p',
      aspectRatio: '9:16',
      durationSec: 8,
      outputsPerPrompt: 1,
      renderedPrompt: 'Real progress prompt',
      segmentText: 'Real progress',
      startAssetPath: null,
      endAssetPath: null,
      allowedAssetRoots: [tmpDir],
      downloadFilename: 'Flow/proj-real-pct/seg_001.mp4',
      maxWaitMs: 3_000,
      pollIntervalMs: 20,
      onProgress: (ev) => {
        progressEvents.push({ stage: ev.stage, progress: ev.progress });
      },
    });

    expect(res.ok).toBe(true);
    const pollingEvents = progressEvents.filter((e) => e.stage === 'polling');
    expect(pollingEvents[0]?.progress).toBe(0);
    expect(pollingEvents.some((e) => e.progress === 40)).toBe(false);
    expect(pollingEvents.some((e) => e.progress === 62)).toBe(true);
    const nonPollOrReady = progressEvents.filter((e) => e.stage !== 'polling' && e.stage !== 'ready');
    expect(nonPollOrReady.every((e) => e.progress === 0)).toBe(true);
  });
});
