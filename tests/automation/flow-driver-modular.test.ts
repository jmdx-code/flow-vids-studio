import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CdpSessionRelay, type CdpBridgeTransport } from '../../src/infrastructure/bridge/cdp-session-relay.js';
import {
  TabWorkerCluster,
  TabWorkerError,
  type TabWorkerHandle,
} from '../../src/infrastructure/bridge/tab-worker-cluster.js';
import type { ConnectedBridgeClient } from '../../src/infrastructure/bridge/ws-gateway.js';
import type { GenerationDriverInput } from '../../src/infrastructure/automation/driver-contract.js';
import { FlowAutomationDriver } from '../../src/infrastructure/automation/flow-driver.js';
import { FlowAssetManager } from '../../src/infrastructure/automation/flow/flow-assets.js';
import {
  buildFlowErrorDiagnostic,
  classifyFlowHttpError,
  deriveFlowAssetSignature,
  extractAppliedDurationFromSettings,
  extractUrlMediaId,
  isFlowModelId,
  matchFlowModelOption,
  normalizeFlowMediaUrlKey,
  parseFlowCreditText,
} from '../../src/infrastructure/automation/flow/flow-parsers.js';
import {
  FlowClaimScopeTracker,
  pollAndRecoverFlowTile,
  tryRecoverPostSubmitTile,
} from '../../src/infrastructure/automation/flow/flow-poller.js';
import { FlowTabSessionManager } from '../../src/infrastructure/automation/flow/flow-session.js';
import { submitFlowPromptAndVerify } from '../../src/infrastructure/automation/flow/flow-submission.js';

class StubTransport extends EventEmitter implements CdpBridgeTransport {
  hitTarget = true;
  public readonly commands: Array<{
    clientId: string;
    command: string;
    payload: Record<string, unknown>;
  }> = [];

  public async sendCommand<T = unknown>(
    clientId: string,
    command: string,
    payload: Record<string, unknown> = {},
  ): Promise<T> {
    this.commands.push({ clientId, command, payload });
    if (command === 'cdp.attach') return { attached: true } as T;
    if (command === 'cdp.detach') return { detached: true } as T;
    if (command === 'cdp.send') return { result: { result: { value: this.hitTarget } } } as T;
    if (command === 'upload.dragDrop') return { ok: true, method: 'native_drag', filesCount: 1 } as T;
    if (command === 'tabs.openTemp') return { tabId: 901, url: 'https://flow.google.com/' } as T;
    if (command === 'tabs.closeTemp') return { closed: true } as T;
    return {} as T;
  }
}

function makeBaseInput(overrides: Partial<GenerationDriverInput> = {}): GenerationDriverInput {
  return {
    clientId: 'cli-mod-1',
    tabId: 101,
    projectId: 'proj-mod',
    segmentId: 'seg-mod-1',
    segmentIndex: 0,
    platform: 'flow',
    modelId: 'omni_1_2_flash',
    resolution: '720p',
    aspectRatio: '9:16',
    durationSec: 8,
    outputsPerPrompt: 1,
    renderedPrompt: 'Warm golden light over temple',
    segmentText: 'မင်္ဂလာပါ',
    startAssetPath: null,
    endAssetPath: null,
    downloadFilename: 'Flow/proj-mod/01.mp4',
    ...overrides,
  };
}

function makeHandle(
  callImpl: <T = unknown>(
    method: string,
    params?: unknown,
    callOpts?: { timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<T>,
  overrides: Partial<TabWorkerHandle> = {},
): TabWorkerHandle {
  return {
    clientId: 'cli-mod-1',
    tabId: 101,
    url: 'https://flow.google.com/project/p-mod',
    title: 'Flow',
    workerKey: 'studio--flow',
    workerVersion: '1.3.9',
    reused: true,
    created: false,
    loginRequired: false,
    call: callImpl,
    close: async () => true,
    ...overrides,
  };
}

describe('flow-driver modular units', () => {
  let tmpDir = '';

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fvs-flow-mod-'));
  });

  afterEach(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('flow-parsers: parses credits, normalizes URLs, extracts durations, classifies errors, and builds diagnostics', () => {
    expect(isFlowModelId('omni_1_2_flash')).toBe(true);
    expect(isFlowModelId('vids_default')).toBe(false);
    expect(matchFlowModelOption('veo_3_1_lite_low_priority', 'Veo 3.1 - Lite [Lower Priority]')).toBe(true);
    expect(matchFlowModelOption('veo_3_1_lite', 'Veo 3.1 - Lite [Lower Priority]')).toBe(false);
    expect(parseFlowCreditText('1,420 credits', true)).toBe(1420);
    expect(parseFlowCreditText('생성 시 30 크레딧이 사용됩니다', true)).toBe(30);
    expect(normalizeFlowMediaUrlKey('https://lh3.googleusercontent.com/asb/TOK_XYZ=s512')).toBe('asb:TOK_XYZ');
    expect(extractUrlMediaId('https://flow.google.com/asb/TOK_XYZ=mm,22,15', 'fallback')).toBe('TOK_XYZ');
    expect(classifyFlowHttpError(429, 'Insufficient credits')?.failoverCode).toBe('credits_exhausted');
    expect(extractAppliedDurationFromSettings({ summaryText: '视频 · 720p · 6 秒 · x1' })).toBe(6);
    expect(deriveFlowAssetSignature({ mediaId: 'mid-123' })).toBe('asset:mid-123');
    expect(deriveFlowAssetSignature({ frameHint: 'scene 01.png' })).toBe('frame:scene_01');
    expect(buildFlowErrorDiagnostic('FLOW_SUBMIT_NOT_ACCEPTED', '')).toContain('生成确认');
  });

  it('flow-session: enforces FLOW_MODEL_LOCK_MISMATCH and retries FLOW_DURATION_CLAMPED via fallback', async () => {
    const sessionMgr = new FlowTabSessionManager();
    const fakeCluster = {
      isSupported: () => true,
      ensure: async () => lockHandle,
    } as unknown as TabWorkerCluster;

    // 1. Locked model mismatch fails closed before settings/submit
    const lockHandle = makeHandle(async <T>(method: string): Promise<T> => {
      if (method === 'checkGateAndCredits') {
        return {
          url: 'https://flow.google.com/project/p-lock',
          email: 'lock@gmail.com',
          creditsBalance: 100,
          activeModelId: 'omni_1_2_flash',
        } as T;
      }
      if (method === 'probeAndApplyModel') {
        return {
          activeModelId: 'omni_1_2_flash',
          activeModelLabel: 'Omni 1.2 Flash',
          activeModelCost: 24,
        } as T;
      }
      throw new Error(`Unexpected method: ${method}`);
    });

    const lockRes = await sessionMgr.prepareSession({
      cluster: fakeCluster,
      input: makeBaseInput({
        modelId: 'veo_3_1_lite',
        lockedModel: true,
        requireZeroCredits: false,
      }),
      flowModelId: 'veo_3_1_lite',
      activeTabId: 101,
      openedTempTabId: null,
    });
    expect(lockRes.ok).toBe(false);
    if (!lockRes.ok) {
      expect(lockRes.failureResult.errorCode).toBe('FLOW_MODEL_LOCK_MISMATCH');
      expect(lockRes.failureResult.failoverCode).toBe('model_lock_blocked');
    }

    // 2. Duration clamped at 6s -> re-probes & switches to fallback model that achieves 8s
    let activeModel = 'omni_1_2_flash';
    const fbHandle = makeHandle(async <T>(method: string, params?: unknown): Promise<T> => {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === 'checkGateAndCredits') {
        return {
          url: 'https://flow.google.com/project/p-fb',
          email: 'fb@gmail.com',
          creditsBalance: 50,
          activeModelId: activeModel,
        } as T;
      }
      if (method === 'probeAndApplyModel') {
        activeModel = String(p['primaryModelId'] ?? activeModel);
        return { activeModelId: activeModel, activeModelLabel: activeModel } as T;
      }
      if (method === 'configureGenerationSettings') {
        const dur = activeModel === 'veo_3_1_lite' ? 8 : 6;
        return { ok: true, appliedDurationSec: dur, summaryText: `${dur} 秒` } as T;
      }
      throw new Error(`Unexpected method: ${method}`);
    });
    const fbCluster = {
      isSupported: () => true,
      ensure: async () => fbHandle,
    } as unknown as TabWorkerCluster;

    const fbRes = await sessionMgr.prepareSession({
      cluster: fbCluster,
      input: makeBaseInput({
        modelId: 'omni_1_2_flash',
        fallbackModelId: 'veo_3_1_lite',
        durationSec: 8,
      }),
      flowModelId: 'omni_1_2_flash',
      activeTabId: 102,
      openedTempTabId: null,
    });
    expect(fbRes.ok).toBe(true);
    if (fbRes.ok) {
      expect(fbRes.effectiveSelectedModelId).toBe('veo_3_1_lite');
      expect(fbRes.appliedDurationSec).toBe(8);
    }
  });

  it('flow-assets: reuses mounted frame with 0 CDP commands and uploads new frame via dragDrop detachAfter=true', async () => {
    const imgPath = path.join(tmpDir, 'frame_mod.png');
    await fs.writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const assetsMgr = new FlowAssetManager();
    const transportReuse = new StubTransport();
    const uploadedEvents: Array<{ sha256: string; mediaId: string | null }> = [];

    const reuseHandle = makeHandle(async <T>(method: string): Promise<T> => {
      if (method === 'prepareFrameSlot') {
        return {
          mounted: true,
          reused: true,
          mediaId: 'media-reuse-99',
          src: 'https://lh3.googleusercontent.com/reuse99',
        } as T;
      }
      throw new Error(`Unexpected method: ${method}`);
    });

    const reuseOut = await assetsMgr.prepareFrameSlot({
      handle: reuseHandle,
      transport: transportReuse,
      clientId: 'cli-mod-1',
      tabId: 101,
      frameRole: 'first',
      assetPath: imgPath,
      sha256: 'sha-reuse',
      currentPageUrl: 'https://flow.google.com/project/p1',
      email: 'a@gmail.com',
      onAssetUploaded: (ev) => uploadedEvents.push({ sha256: ev.sha256, mediaId: ev.mediaId }),
    });
    expect(reuseOut.assetSignature).toBe('asset:media-reuse-99');
    expect(transportReuse.commands).toHaveLength(0);
    expect(uploadedEvents).toEqual([{ sha256: 'sha-reuse', mediaId: 'media-reuse-99' }]);

    // Brand-new upload uses CdpSessionRelay.dispatchNativeFileDrag with detachAfter: true
    const transportUpload = new StubTransport();
    const uploadHandle = makeHandle(async <T>(method: string): Promise<T> => {
      if (method === 'prepareFrameSlot') {
        return {
          mounted: false,
          reused: false,
          dropPoint: { x: 480, y: 360 },
          previousAssetUrls: [],
        } as T;
      }
      if (method === 'finalizeFrameUpload') {
        return {
          mounted: true,
          mediaId: 'media-up-100',
          src: 'https://lh3.googleusercontent.com/up100',
        } as T;
      }
      throw new Error(`Unexpected method: ${method}`);
    });

    const uploadOut = await assetsMgr.prepareFrameSlot({
      handle: uploadHandle,
      transport: transportUpload,
      clientId: 'cli-mod-2',
      tabId: 102,
      frameRole: 'first',
      assetPath: imgPath,
      sha256: 'sha-up',
      currentPageUrl: 'https://flow.google.com/project/p2',
      email: 'b@gmail.com',
    });
    expect(uploadOut.assetSignature).toBe('asset:media-up-100');
    const dragCmd = transportUpload.commands.find((c) => c.command === 'upload.dragDrop');
    expect(dragCmd?.payload).toMatchObject({ x: 480, y: 360, detachAfter: true });

    // Timeout budget mismatch guard: finalizeFrameUpload must pass timeoutMs (80s) > waitMs (65s)
    // AND adopt an already-uploaded/mounted frame on post-timeout recovery probe without re-uploading.
    const transportRecovery = new StubTransport();
    const callRecords: Array<{ method: string; params: Record<string, unknown>; timeoutMs?: number }> = [];
    const recoveryHandle = makeHandle(async <T>(method: string, params?: unknown, callOpts?: { timeoutMs?: number }): Promise<T> => {
      const p = (params ?? {}) as Record<string, unknown>;
      callRecords.push({ method, params: p, timeoutMs: callOpts?.timeoutMs });
      if (method === 'prepareFrameSlot' && !p['probeOnly']) {
        return {
          mounted: false,
          reused: false,
          dropPoint: { x: 500, y: 380 },
          previousAssetUrls: [],
        } as T;
      }
      if (method === 'finalizeFrameUpload') {
        throw new Error('TAB_WORKER_TIMEOUT (finalizeFrameUpload, 80000ms)');
      }
      if (method === 'prepareFrameSlot' && p['probeOnly']) {
        return {
          mounted: true,
          reused: true,
          mediaId: 'media-late-mount-77',
          src: 'https://flow.google.com/asb/LATE77',
        } as T;
      }
      throw new Error(`Unexpected method: ${method}`);
    });

    const recoveredOut = await assetsMgr.prepareFrameSlot({
      handle: recoveryHandle,
      transport: transportRecovery,
      clientId: 'cli-mod-3',
      tabId: 103,
      frameRole: 'first',
      assetPath: imgPath,
      sha256: 'sha-recover',
      currentPageUrl: 'https://flow.google.com/project/p3',
      email: 'c@gmail.com',
    });
    expect(recoveredOut.assetSignature).toBe('asset:media-late-mount-77');
    const finCall = callRecords.find((c) => c.method === 'finalizeFrameUpload');
    expect(finCall?.params['waitMs']).toBe(65_000);
    expect(finCall?.timeoutMs).toBeGreaterThanOrEqual(80_000);
    expect(callRecords.some((c) => c.method === 'prepareFrameSlot' && c.params['probeOnly'] === true)).toBe(true);
    expect(transportRecovery.commands.filter((c) => c.command === 'upload.dragDrop')).toHaveLength(1);
  });

  it('manual Flow submission waits for a receipt without dispatching a click or retrying on timeout', async () => {
    for (const accepted of [false, true]) {
      const transport = new StubTransport();
      const calls: string[] = [];
      const handle = makeHandle(async <T>(method: string, params?: unknown): Promise<T> => {
        calls.push(method);
        if (method === 'fillPromptAndSubmit') {
          expect(params).toMatchObject({ manual: true, deferClick: true, requireZeroCredits: true });
          return { ok: true, deferClickReady: true } as T;
        }
        expect(params).toMatchObject({ waitMs: 90_000, allowRetry: false });
        return { ok: accepted, submitConfirmed: accepted, submitNotAccepted: !accepted } as T;
      });
      const result = await submitFlowPromptAndVerify({
        handle, transport, input: makeBaseInput({
          flowManualSubmit: true,
          beforeSubmit: async () => { calls.push('persist'); },
          onManualSubmitReady: async tab => { calls.push('notify-' + tab); },
          onSubmitted: () => { calls.push('confirmed'); },
        }),
        flowModelId: 'veo_3_1_lite_low_priority', effectiveSelectedModelId: 'veo_3_1_lite_low_priority',
        appliedDurationSec: 8, strictModelLock: true, requireZeroCredits: true, activeTabId: 101,
        openedTempTabId: null, email: null, creditsBefore: 0, creditsAfter: null,
        currentPageUrl: 'https://flow.google.com/project/manual', assetSignature: null, otherScopeClaims: [],
      });
      expect(result.ok).toBe(accepted);
      if (!result.ok) expect(result.failureResult.alreadySubmitted).toBe(true);
      expect(transport.commands).toHaveLength(0);
      expect(calls).toEqual(['fillPromptAndSubmit', 'persist', 'notify-101', 'verifySubmitOutcome',
        ...(accepted ? ['confirmed'] : [])]);
    }
  });

  it('flow-submission: handles deferClick + one trusted mouse click and fails closed on FLOW_SUBMIT_NOT_ACCEPTED', async () => {
    const transport = new StubTransport();
    let verifyCalls = 0;
    let confirm = true;
    const submitHandle = makeHandle(async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === 'fillPromptAndSubmit') {
        expect((params as { deferClick?: boolean }).deferClick).toBe(true);
        return {
          ok: true,
          deferClickReady: true,
          submitRect: { cx: 600, cy: 700, width: 40, height: 40 },
          baselineTokens: ['asb:BASE_1'],
          baselineErrorTileCount: 0,
        } as T;
      }
      if (method === 'verifySubmitOutcome') {
        verifyCalls += 1;
        if (!confirm) return { ok: false, submitNotAccepted: true, submitUncertain: true } as T;
        return { ok: true, submitConfirmed: true, url: 'https://flow.google.com/project/p-ok' } as T;
      }
      throw new Error(`Unexpected method: ${method}`);
    });

    let telemetryCount = 0;
    const okRes = await submitFlowPromptAndVerify({
      handle: submitHandle,
      transport,
      input: makeBaseInput({
        onSubmissionTelemetry: () => {
          telemetryCount += 1;
        },
      }),
      flowModelId: 'omni_1_2_flash',
      effectiveSelectedModelId: 'omni_1_2_flash',
      appliedDurationSec: 8,
      strictModelLock: false,
      requireZeroCredits: true,
      activeTabId: 101,
      openedTempTabId: null,
      email: 'sub@gmail.com',
      creditsBefore: 40,
      creditsAfter: null,
      currentPageUrl: 'https://flow.google.com/project/p-ok',
      assetSignature: null,
      otherScopeClaims: ['asb:OTHER_SCOPE'],
    });
    expect(okRes.ok).toBe(true);
    expect(verifyCalls).toBe(1);
    expect(telemetryCount).toBe(1);
    if (okRes.ok) {
      expect(okRes.baselineIds.has('asb:BASE_1')).toBe(true);
      expect(okRes.baselineIds.has('asb:OTHER_SCOPE')).toBe(true);
    }

    confirm = false;
    for (const hitTarget of [false, true]) {
      const paid = new StubTransport();
      paid.hitTarget = hitTarget;
      verifyCalls = 0;
      const denied = await submitFlowPromptAndVerify({
        handle: submitHandle, transport: paid, input: makeBaseInput(),
        flowModelId: 'omni_1_2_flash', effectiveSelectedModelId: 'omni_1_2_flash',
        appliedDurationSec: 8, strictModelLock: false, requireZeroCredits: false,
        activeTabId: 101, openedTempTabId: null, email: null, creditsBefore: 40, creditsAfter: null,
        currentPageUrl: 'https://flow.google.com/project/p-ok', assetSignature: null, otherScopeClaims: [],
      });
      expect(denied).toMatchObject({ ok: false, failureResult: { alreadySubmitted: hitTarget } });
      expect(verifyCalls).toBe(hitTarget ? 1 : 0);
      expect(paid.commands.filter(c => (c.payload['params'] as {type?: string})?.type === 'mousePressed'))
        .toHaveLength(hitTarget ? 1 : 0);
    }

    // FLOW_SUBMIT_NOT_ACCEPTED returns alreadySubmitted: false with zero telemetry
    const rejectedHandle = makeHandle(async <T>(method: string): Promise<T> => {
      if (method === 'fillPromptAndSubmit') {
        return {
          ok: false,
          submitNotAccepted: true,
          error: 'Prompt stayed in box',
        } as T;
      }
      throw new Error(`Unexpected method: ${method}`);
    });
    let rejectedTelemetry = 0;
    const rejRes = await submitFlowPromptAndVerify({
      handle: rejectedHandle,
      transport: new StubTransport(),
      input: makeBaseInput({
        onSubmissionTelemetry: () => {
          rejectedTelemetry += 1;
        },
      }),
      flowModelId: 'omni_1_2_flash',
      effectiveSelectedModelId: 'omni_1_2_flash',
      appliedDurationSec: 8,
      strictModelLock: false,
      requireZeroCredits: false,
      activeTabId: 101,
      openedTempTabId: null,
      email: 'sub@gmail.com',
      creditsBefore: 40,
      creditsAfter: null,
      currentPageUrl: 'https://flow.google.com/project/p-ok',
      assetSignature: null,
      otherScopeClaims: [],
    });
    expect(rejRes.ok).toBe(false);
    expect(rejectedTelemetry).toBe(0);
    if (!rejRes.ok) {
      expect(rejRes.failureResult.errorCode).toBe('FLOW_SUBMIT_NOT_ACCEPTED');
      expect(rejRes.failureResult.alreadySubmitted).toBe(false);
    }
  });
  it.each(['recovered', 'cancelled', 'exhausted', 'aborted', 'timeout'])(
    'retries only a confirmed transient interruption of the same file (%s)',
    async scenario => {
      let attempts = 0;
      const abort = new AbortController();
      const progress: number[] = [];
      const transport = new (class extends StubTransport {
        override async sendCommand<T>(clientId: string, command: string, payload: Record<string, unknown> = {}) {
          this.commands.push({ clientId, command, payload });
          const downloadId = ++attempts;
          const event = { clientId, downloadId, correlationId: payload['correlationId'] };
          if (scenario !== 'timeout') queueMicrotask(() => {
            this.emit('downloadEvent', { ...event, state: 'in_progress', bytesReceived: 30, totalBytes: 100 });
            if (scenario === 'aborted') abort.abort();
            if (scenario === 'recovered' && attempts === 2) this.emit('downloadEvent', { ...event, state: 'complete' });
            else this.emit('downloadEvent', { ...event, state: 'interrupted', error: scenario === 'cancelled' ? 'USER_CANCELED' : 'SERVER_FAILED' });
          });
          return { downloadId } as T;
        }
      })();
      const url = 'https://flow.google.com/asb/test-file';
      const done = new CdpSessionRelay(transport, 'test', 101).startDownloadAndWait({
        url, filename: '09.mp4', mediaId: 'asb:test-file', retryTransient: true, signal: abort.signal,
        timeoutMs: scenario === 'timeout' ? 50 : 12000, onProgress: n => progress.push(n),
      });
      if (scenario === 'recovered') {
        await expect(done).resolves.toMatchObject({ downloadId: 2 });
        expect(progress).toEqual([30, 0, 30]);
      } else await expect(done).rejects.toThrow();
      expect(attempts).toBe(scenario === 'exhausted' ? 3 : scenario === 'recovered' ? 2 : 1);
      expect(transport.commands.every(c => c.command === 'download.start' && c.payload['url'] === url && c.payload['mediaId'] === 'asb:test-file')).toBe(true);
      expect(new Set(transport.commands.map(c => c.payload['correlationId'])).size).toBe(attempts);
      expect(transport.listenerCount('downloadEvent')).toBe(0);
    }, 12000,
  );


  it.each(['covered', 'moving', 'promptChanged', 'settled'])(
    'flow-submission: executes both browser checks after refresh (%s)',
    async scenario => {
      const input = makeBaseInput({ renderedPrompt: '台词 “မင်္ဂလာပါ”\n第二行' });
      const href = 'https://flow.google.com/project/p-reload';
      let ms = 0;
      const box = { querySelector: () => ({ textContent: scenario === 'promptChanged' ? '旧文案' : input.renderedPrompt }) };
      const button = {
        closest: (selector: string): unknown => selector === 'flow-base-prompt-box' ? box : button,
        getAttribute: () => null,
        getBoundingClientRect: () => ({
          left: 480, top: scenario === 'moving' ? 300 + ms / 10 : 300, width: 40, height: 40,
        }),
        addEventListener() {}, removeEventListener() {},
      };
      const context = createContext({
        location: { href, pathname: '/project/p-reload' }, window: { innerHeight: 720 },
        Date: { now: () => ms }, setTimeout: (cb: () => void, delay: number) => { ms += delay; cb(); },
        document: {
          querySelector: () => button,
          elementFromPoint: () => scenario === 'covered' || ms < 600 ? null : button,
        },
      });
      const transport = new (class extends StubTransport {
        override async sendCommand<T>(clientId: string, command: string, payload: Record<string, unknown> = {}) {
          if (command === 'cdp.send' && payload['method'] === 'Runtime.evaluate') {
            const value = await runInContext((payload['params'] as { expression: string }).expression, context);
            return { result: { result: { value } } } as T;
          }
          return super.sendCommand<T>(clientId, command, payload);
        }
      })();
      let verified = 0;
      const handle = makeHandle(async <T>(method: string): Promise<T> => {
        if (method === 'fillPromptAndSubmit') return {
          ok: true, deferClickReady: true, submitRect: { cx: 500, cy: 380 }, viewportHeight: 780,
        } as T;
        expect(method).toBe('verifySubmitOutcome');
        verified++;
        return { ok: true, submitConfirmed: true } as T;
      });
      const result = await submitFlowPromptAndVerify({
        input, handle, transport, currentPageUrl: href, activeTabId: 101, openedTempTabId: null,
        flowModelId: 'veo_3_1_lite_low_priority', effectiveSelectedModelId: 'veo_3_1_lite_low_priority',
        appliedDurationSec: 8, strictModelLock: true, requireZeroCredits: true,
        email: null, creditsBefore: 20, creditsAfter: null, assetSignature: null, otherScopeClaims: [],
      });
      const presses = transport.commands.filter(c => (c.payload['params'] as { type?: string })?.type === 'mousePressed');
      const accepted = scenario === 'settled';
      expect(verified).toBe(accepted ? 1 : 0);
      expect(presses).toHaveLength(verified);
      if (accepted) {
        expect(result.ok).toBe(true);
        expect(presses[0]?.payload['params']).toMatchObject({ x: 500, y: 320 });
      } else {
        expect(result).toMatchObject({ ok: false, failureResult: { alreadySubmitted: false, errorCode: 'FLOW_SUBMIT_NOT_ACCEPTED' } });
      }
    },
  );

  it('flow-submission: re-measures shifted button coords after CDP infobar shrink and detects missed click / edit navigation safely', async () => {
    // If the button remounts and the listener misses both events, still verify the single press.
    // 1. After cdp.attach() pops the 56px debugger infobar, button moves from cy=799 to cy=743.
    //    submitFlowPromptAndVerify must click at settled (882, 743), NOT stale (882, 799).
    const shiftedTransport = new (class extends StubTransport {
      public override async sendCommand<T = unknown>(
        clientId: string,
        command: string,
        payload: Record<string, unknown> = {},
      ): Promise<T> {
        this.commands.push({ clientId, command, payload });
        if (command === 'cdp.attach') return { attached: true } as T;
        if (command === 'cdp.detach') return { detached: true } as T;
        if (command === 'cdp.send' && payload['method'] === 'Runtime.evaluate') {
          const expr = String((payload['params'] as { expression?: string })?.expression ?? '');
          if (expr.includes('preVH')) {
            return { result: { result: { value: { ok: true, cx: 882, cy: 743 } } } } as T;
          }
          if (expr.includes('__fvsSubmitClickProbe') && expr.includes('probeInstalled')) {
            return {
              result: { result: { value: { probeInstalled: true, clicked: false, pointerDown: false, navigatedToEdit: false } } },
            } as T;
          }
          return { result: { result: { value: true } } } as T;
        }
        return {} as T;
      }
    })();

    const shiftHandle = makeHandle(async <T>(method: string): Promise<T> => {
      if (method === 'fillPromptAndSubmit') {
        return {
          ok: true,
          deferClickReady: true,
          submitRect: { cx: 882, cy: 799, width: 32, height: 32 },
          viewportHeight: 866,
          baselineTokens: ['asb:BASE_SHIFT'],
          baselineErrorTileCount: 0,
        } as T;
      }
      if (method === 'verifySubmitOutcome') {
        return { ok: true, submitConfirmed: true, url: 'https://flow.google.com/project/p-shift' } as T;
      }
      throw new Error(`Unexpected method: ${method}`);
    });

    const shiftRes = await submitFlowPromptAndVerify({
      handle: shiftHandle,
      transport: shiftedTransport,
      input: makeBaseInput(),
      flowModelId: 'veo_3_1_lite_low_priority',
      effectiveSelectedModelId: 'veo_3_1_lite_low_priority',
      appliedDurationSec: 8,
      strictModelLock: true,
      requireZeroCredits: true,
      activeTabId: 101,
      openedTempTabId: null,
      email: 'ultra@gmail.com',
      creditsBefore: 51,
      creditsAfter: null,
      currentPageUrl: 'https://flow.google.com/project/p-shift',
      assetSignature: null,
      otherScopeClaims: [],
    });
    expect(shiftRes.ok).toBe(true);
    const pressedCmds = shiftedTransport.commands.filter(
      (c) => (c.payload['params'] as { type?: string })?.type === 'mousePressed',
    );
    expect(pressedCmds).toHaveLength(1);
    expect((pressedCmds[0]!.payload['params'] as { x: number; y: number }).x).toBe(882);
    expect((pressedCmds[0]!.payload['params'] as { x: number; y: number }).y).toBe(743);

    // 2. If click misses button and accidentally navigates to /edit/, navigate back & return alreadySubmitted: false
    let historyBackCalled = false;
    let verifyCalledOnMiss = 0;
    const missedEditTransport = new (class extends StubTransport {
      public override async sendCommand<T = unknown>(
        clientId: string,
        command: string,
        payload: Record<string, unknown> = {},
      ): Promise<T> {
        this.commands.push({ clientId, command, payload });
        if (command === 'cdp.attach') return { attached: true } as T;
        if (command === 'cdp.detach') return { detached: true } as T;
        if (command === 'cdp.send' && payload['method'] === 'Runtime.evaluate') {
          const expr = String((payload['params'] as { expression?: string })?.expression ?? '');
          if (expr === 'history.back()') {
            historyBackCalled = true;
            return { result: { result: { value: undefined } } } as T;
          }
          if (expr.includes('preVH')) {
            return { result: { result: { value: { ok: true, cx: 882, cy: 799 } } } } as T;
          }
          if (expr.includes('__fvsSubmitClickProbe') && expr.includes('probeInstalled')) {
            return {
              result: { result: { value: { probeInstalled: true, clicked: false, pointerDown: false, navigatedToEdit: true } } },
            } as T;
          }
          return { result: { result: { value: true } } } as T;
        }
        return {} as T;
      }
    })();
    const missHandle = makeHandle(async <T>(method: string): Promise<T> => {
      if (method === 'fillPromptAndSubmit') {
        return {
          ok: true,
          deferClickReady: true,
          submitRect: { cx: 882, cy: 799, width: 32, height: 32 },
          viewportHeight: 866,
          baselineTokens: [],
          baselineErrorTileCount: 0,
        } as T;
      }
      if (method === 'verifySubmitOutcome') {
        verifyCalledOnMiss += 1;
        return { ok: false, submitNotAccepted: true } as T;
      }
      throw new Error(`Unexpected method: ${method}`);
    });
    const missRes = await submitFlowPromptAndVerify({
      handle: missHandle,
      transport: missedEditTransport,
      input: makeBaseInput(),
      flowModelId: 'veo_3_1_lite_low_priority',
      effectiveSelectedModelId: 'veo_3_1_lite_low_priority',
      appliedDurationSec: 8,
      strictModelLock: true,
      requireZeroCredits: true,
      activeTabId: 101,
      openedTempTabId: null,
      email: 'ultra@gmail.com',
      creditsBefore: 51,
      creditsAfter: null,
      currentPageUrl: 'https://flow.google.com/project/p-shift',
      assetSignature: null,
      otherScopeClaims: [],
    });
    expect(missRes.ok).toBe(false);
    expect(historyBackCalled).toBe(true);
    expect(verifyCalledOnMiss).toBe(0);
    if (!missRes.ok) {
      expect(missRes.failureResult.alreadySubmitted).toBe(false);
      expect(missRes.failureResult.errorCode).toBe('FLOW_SUBMIT_NOT_ACCEPTED');
    }
  });

  it('returns from the same project editor once, bounds empty waits and never resubmits', async () => {
    const root = 'https://flow.google.com/project/p-mod';
    const calls: string[] = [];
    const handle = makeHandle(async <T>(method: string): Promise<T> => {
      calls.push(method);
      if (method === 'ensureProjectWorkspace') return { entered: true, url: root } as T;
      if (method === 'scanVideoTiles') return { tiles: [] } as T;
      return (calls.length === 1 ? { state: 'workspace_lost', url: root + '/edit/old' }
        : { state: 'waiting' }) as T;
    });
    const result = await pollAndRecoverFlowTile({
      cluster: {} as TabWorkerCluster, transport: new StubTransport(), handle, input: makeBaseInput(),
      activeTabId: 101, openedTempTabId: null, currentPageUrl: root, email: null,
      creditsBefore: 1, effectiveSelectedModelId: 'veo_3_1_lite_low_priority', snappedDurationSec: 8,
      appliedDurationSec: 8, submittedAt: Date.now() - 46_000, assetSignature: null,
      uploadedHashes: new Set(), baselineIds: new Set(), baselineVideoTileCount: 26,
      baselineContainerCount: 26, baselineErrorTileCount: 0, baselineErrorSignatures: [],
      baselineErrorTexts: [], baselineAlertTexts: [], recordRunClaim: () => {}, collectOtherScopeClaims: () => [],
    });
    expect(calls).toEqual(['pollGenerationStatus', 'ensureProjectWorkspace', 'pollGenerationStatus', 'scanVideoTiles']);
    expect(result).toMatchObject({ ok: false, alreadySubmitted: true, errorCode: 'WORKER_TIMEOUT' });
    expect(result.error).toContain('45 秒');
  });

  it('flow-poller: isolates activeClaimsByScope across runs and recovers post-submit tiles via tryRecoverPostSubmitTile', async () => {
    const tracker = new FlowClaimScopeTracker();
    let email1: string | null = 'user@gmail.com';
    const scope1 = tracker.createRunScope('cli-1', () => 101, () => email1);
    scope1.recordRunClaim('asb:RUN1_TOK');

    const scope2 = tracker.createRunScope('cli-1', () => 101, () => 'user@gmail.com');
    expect(scope2.collectOtherScopeClaims()).toContain('asb:RUN1_TOK');

    // Exiting scope1 with hasReadyVideo=true keeps tab claim but clears in-flight email claim
    scope1.cleanupOnExit(true, true);
    expect(tracker.getScopeTokens('tab:cli-1:101')?.has('asb:RUN1_TOK')).toBe(true);
    expect(tracker.getScopeTokens('email:user@gmail.com')?.has('asb:RUN1_TOK')).toBe(false);

    // tryRecoverPostSubmitTile scans tiles and hovers lazy <video> to extract videoSrc
    let hoveredCalled = false;
    const recoverHandle = makeHandle(async <T>(method: string): Promise<T> => {
      if (method === 'scanVideoTiles') {
        return {
          tiles: [
            {
              index: 0,
              tileId: 'tile-rec-1',
              asbToken: 'asb:REC_VID_1',
              mediaId: 'mid-rec-1',
              imgSrc: 'https://flow.google.com/asb/REC_VID_1=s512',
              videoSrc: null,
              durationSec: 8,
              promptAria: 'Warm golden light over temple',
              hasProgress: false,
              hasError: false,
              isErrorTile: false,
            },
          ],
        } as T;
      }
      if (method === 'hoverTileAndRead') {
        hoveredCalled = true;
        return {
          found: true,
          tileId: 'tile-rec-1',
          asbToken: 'asb:REC_VID_1',
          mediaId: 'mid-rec-1',
          videoSrc: 'https://flow.google.com/asb/REC_VID_1=mm,22,15',
        } as T;
      }
      throw new Error(`Unexpected method: ${method}`);
    });

    const cluster = {
      isSupported: () => true,
      ensure: async () => recoverHandle,
      invalidateTabsCache: () => undefined,
      reloadTab: async () => undefined,
    } as unknown as TabWorkerCluster;

    const recovered = await tryRecoverPostSubmitTile({
      cluster,
      handle: recoverHandle,
      input: makeBaseInput(),
      activeTabId: 101,
      currentPageUrl: 'https://flow.google.com/project/p-mod',
      snappedDurationSec: 8,
      boundMediaId: null,
      submittedAt: Date.now() - 5_000,
      assetSignature: null,
      baselineIds: new Set<string>(),
      allowReload: true,
      reasonCode: 'WORKER_TIMEOUT',
      recordRunClaim: scope2.recordRunClaim,
    });

    expect(hoveredCalled).toBe(true);
    expect(recovered.status).toBe('ready');
    if (recovered.status === 'ready') {
      expect(recovered.video.mediaId).toBe('mid-rec-1');
      expect(recovered.video.url).toBe('https://flow.google.com/asb/REC_VID_1=mm,22,15');
    }
  });

  it.each(['concurrent', 'workspace', 'cancelled', 'budget'] as const)(
    'skips recovery reloads on %s',
    async condition => {
      const ctrl = new AbortController();
      if (condition === 'cancelled') ctrl.abort();
      const handle = makeHandle(async <T>() => ({
        url: condition === 'workspace' ? 'https://flow.google.com/project/other' : undefined,
        tiles: [],
      }) as T);
      let reloads = 0;
      const result = await tryRecoverPostSubmitTile({
        cluster: { reloadTab: async () => { reloads++; } } as unknown as TabWorkerCluster,
        handle, activeTabId: 101, currentPageUrl: handle.url,
        input: makeBaseInput({
          concurrentSiblingsActive: condition === 'concurrent',
          reservePageReload: condition === 'budget' ? () => 0 : undefined,
          signal: ctrl.signal,
        }),
        snappedDurationSec: 8, boundMediaId: null, submittedAt: Date.now(),
        assetSignature: null, baselineIds: new Set(), allowReload: true,
        recordRunClaim: () => undefined,
      });
      expect(result.status).toBe('none');
      expect(reloads).toBe(0);
    },
  );

  it('FlowAutomationDriver auto-constructs TabWorkerCluster via isWsGatewayLike fallback and fails closed on missing capability', async () => {
    const gatewayLike = Object.assign(new StubTransport(), {
      isClientConnected: (id: string) => id === 'ws-cli-1',
      getClient: (id: string): ConnectedBridgeClient | undefined =>
        id === 'ws-cli-1'
          ? {
              clientId: 'ws-cli-1',
              extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              extensionVersion: '1.2.9',
              buildHash: 'abcdef123456',
              email: 'gateway.like@gmail.com',
              capabilities: ['tab-workers-v1'],
              pageMode: 'flow',
              pageUrl: 'https://flow.google.com/project/p1',
              tabId: 55,
              connectedAt: Date.now(),
              lastHeartbeatAt: Date.now(),
              attachedTabIds: [],
              tempTabIds: [],
              tabs: [],
            }
          : undefined,
    });

    gatewayLike.sendCommand = async <T = unknown>(
      clientId: string,
      command: string,
      payload: Record<string, unknown> = {},
    ): Promise<T> => {
      gatewayLike.commands.push({ clientId, command, payload });
      if (command === 'tabWorker.call' && payload['method'] === 'checkGateAndCredits') {
        return {
          ok: true,
          result: { email: 'gateway.like@gmail.com', creditsBalance: 42 },
        } as T;
      }
      return {} as T;
    };

    // Omitting options.tabWorkerCluster still uses TabWorkerCluster via isWsGatewayLike
    const driver = new FlowAutomationDriver(gatewayLike);
    const probed = await driver.probeAccount('ws-cli-1', 55);
    expect(probed).toEqual({ email: 'gateway.like@gmail.com', creditsBalance: 42 });

    // Unknown/unsupported client fails closed with TabWorkerError('CAPABILITY_MISSING')
    const p = driver.probeAccount('unknown-cli', 55);
    await expect(p).rejects.toBeInstanceOf(TabWorkerError);
    await expect(p).rejects.toMatchObject({ code: 'CAPABILITY_MISSING' });
  });

  it('flow-session: newly opened temp tab ignores main-tab knownPageUrl and invalidates pre-project knownActiveModelId after entering /project/', async () => {
    const sessionMgr = new FlowTabSessionManager();
    const calls: string[] = [];
    const tempHandle = makeHandle(
      async <T>(method: string): Promise<T> => {
        calls.push(method);
        if (method === 'dismissPopups') return { dismissedCount: 0 } as T;
        if (method === 'ensureProjectWorkspace') {
          return { entered: true, url: 'https://flow.google.com/project/new-temp' } as T;
        }
        if (method === 'probeAndApplyModel') {
          return { activeModelId: 'omni_1_2_flash', activeModelLabel: 'Omni 1.2 Flash' } as T;
        }
        if (method === 'configureGenerationSettings') {
          return { ok: true, appliedDurationSec: 8 } as T;
        }
        throw new Error(`Unexpected method: ${method}`);
      },
      { tabId: 901, url: 'https://flow.google.com/' },
    );
    const cluster = {
      isSupported: () => true,
      ensure: async () => tempHandle,
    } as unknown as TabWorkerCluster;

    const outcome = await sessionMgr.prepareSession({
      cluster,
      input: makeBaseInput({
        useTempTab: true,
        knownEmail: 'u@gmail.com',
        knownCredits: 50,
        knownActiveModelId: 'omni_1_2_flash',
        knownPageUrl: 'https://flow.google.com/project/main-tab',
        knownProbedAt: Date.now(),
      }),
      flowModelId: 'omni_1_2_flash',
      activeTabId: 901,
      openedTempTabId: 901,
    });
    expect(outcome.ok).toBe(true);
    expect(calls).toContain('ensureProjectWorkspace');
    expect(calls).toContain('probeAndApplyModel');

    // Malformed `{}` from probeAndApplyModel fails closed in non-locked mode and never caches
    const emptyProbeHandle = makeHandle(
      async <T>(method: string): Promise<T> => {
        if (method === 'checkGateAndCredits') {
          return { url: 'https://flow.google.com/project/bad', email: 'u@gmail.com', creditsBalance: 50 } as T;
        }
        if (method === 'probeAndApplyModel') return {} as T;
        throw new Error(`Unexpected method: ${method}`);
      },
      { tabId: 902, url: 'https://flow.google.com/project/bad' },
    );
    const badCluster = {
      isSupported: () => true,
      ensure: async () => emptyProbeHandle,
    } as unknown as TabWorkerCluster;
    await expect(
      sessionMgr.prepareSession({
        cluster: badCluster,
        input: makeBaseInput({ tabId: 902 }),
        flowModelId: 'omni_1_2_flash',
        activeTabId: 902,
        openedTempTabId: null,
      }),
    ).rejects.toThrow('Failed to select Flow model omni_1_2_flash');
    expect(sessionMgr.getVerifiedModel('cli-mod-1', 902)).toBeUndefined();
  });
});
