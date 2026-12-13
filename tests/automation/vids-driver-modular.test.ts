import { runInNewContext } from 'node:vm';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CdpSessionRelay, type CdpBridgeTransport } from '../../src/infrastructure/bridge/cdp-session-relay.js';
import { TabWorkerCluster } from '../../src/infrastructure/bridge/tab-worker-cluster.js';
import type { ConnectedBridgeClient, ExtensionTabSummary, WsGateway } from '../../src/infrastructure/bridge/ws-gateway.js';
import { attachCdpSubmissionSessionCapture } from '../../src/infrastructure/automation/shared/cdp-network-capture.js';
import {
  VIDS_DEFAULT_DURATION_SEC,
  VIDS_MAX_DURATION_SEC,
  VIDS_MIN_DURATION_SEC,
  clampVidsDurationSec,
  classifyVidsHttpError,
  isVidsNetworkUrl,
  mapVidsWorkerPollFailure,
  parseVidsQuotaMessage,
} from '../../src/infrastructure/automation/vids/vids-parsers.js';
import {
  buildVidsCheckImagePreviewScript,
  buildVidsCheckPromptTextScript,
  buildVidsClickAddImageScript,
  buildVidsDismissPopupsScript,
  buildVidsFocusAndClearPromptScript,
  buildVidsInjectPromptScript,
  buildVidsInspectSubmitButtonScript,
  buildVidsPollScript,
  buildVidsPostClickVerifyScript,
  buildVidsPrepareSidebarScript,
  buildVidsProbeScript,
  buildVidsScanCardsScript,
  buildVidsSettingsScript,
  buildVidsSnapshotScript,
  buildVidsStartFrameDropPointScript,
  buildVidsUploadTriggerScript,
} from '../../src/infrastructure/automation/vids/vids-scripts.js';
import { executeVidsSubmitPhase } from '../../src/infrastructure/automation/vids/vids-submit-session.js';
import * as VidsDriverBarrel from '../../src/infrastructure/automation/vids-driver.js';
import type { GenerationDriverInput } from '../../src/infrastructure/automation/flow-driver.js';

class MockCdpTransport extends EventEmitter implements CdpBridgeTransport {
  public readonly commands: Array<{ clientId: string; command: string; payload: Record<string, unknown> }> = [];
  public readonly cdpMethods: Array<{ method: string; params?: Record<string, unknown> }> = [];
  public readonly responseBodies = new Map<string, { body: string; base64Encoded?: boolean }>();
  public readonly attachedTabs = new Set<number>();
  public readonly tabs: ExtensionTabSummary[] = [];
  public readonly workerCalls: Array<{ workerKey: string; method: string; params?: unknown }> = [];
  private evaluateHandler: (expr: string) => unknown | Promise<unknown>;
  private workerCallHandler?: (payload: Record<string, unknown>) => unknown | Promise<unknown>;

  constructor(
    evaluateHandler: (expr: string) => unknown | Promise<unknown>,
    opts?: {
      tabs?: ExtensionTabSummary[];
      workerCallHandler?: (payload: Record<string, unknown>) => unknown | Promise<unknown>;
    },
  ) {
    super();
    this.evaluateHandler = evaluateHandler;
    if (opts?.tabs) this.tabs.push(...opts.tabs);
    this.workerCallHandler = opts?.workerCallHandler;
  }

  public isClientConnected(id: string): boolean {
    return id === 'cli-vids-mod';
  }

  public getClient(id: string): ConnectedBridgeClient | undefined {
    if (!this.isClientConnected(id)) return undefined;
    return {
      clientId: 'cli-vids-mod',
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      extensionVersion: '1.2.10',
      buildHash: 'test-hash',
      capabilities: ['tab-workers-v1', 'cdp-relay-v1', 'extension-reload-v1'],
      pageMode: 'vids',
      pageUrl: this.tabs[0]?.url ?? 'https://docs.google.com/videos/d/v-mod-1/edit',
      tabId: this.tabs[0]?.tabId ?? 55,
      email: 'vids.mod@gmail.com',
      connectedAt: Date.now() - 5_000,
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
    if (command === 'tabs.listAll') {
      return { tabs: [...this.tabs] } as T;
    }
    if (command === 'tabWorker.ensure') {
      const tab = this.tabs[0] ?? {
        tabId: 55,
        windowId: 1,
        url: 'https://docs.google.com/videos/d/v-mod-1/edit',
        title: 'Google Vids',
        active: true,
        pageMode: 'vids' as const,
      };
      return {
        tabId: tab.tabId,
        url: tab.url,
        title: tab.title,
        workerKey: String(payload['workerKey'] ?? 'studio--vids'),
        workerVersion: '1.2.10',
        reused: true,
        created: false,
        loginRequired: false,
      } as T;
    }
    if (command === 'tabWorker.call') {
      this.workerCalls.push({
        workerKey: String(payload['workerKey'] ?? ''),
        method: String(payload['method'] ?? ''),
        params: payload['params'],
      });
      if (this.workerCallHandler) {
        return (await this.workerCallHandler(payload)) as T;
      }
      return { ok: true, result: {} } as T;
    }
    if (command === 'cdp.attach') {
      this.attachedTabs.add(Number(payload['tabId']));
      return { attached: true } as T;
    }
    if (command === 'cdp.detach') {
      this.attachedTabs.delete(Number(payload['tabId']));
      return { detached: true } as T;
    }
    if (command === 'upload.fileChooser' || command === 'upload.dragDrop') {
      return { ok: true, method: command, filesCount: 1 } as T;
    }
    if (command === 'cdp.send') {
      const method = String(payload['method'] ?? '');
      const params = (payload['params'] ?? {}) as Record<string, unknown>;
      this.cdpMethods.push({ method, params });
      if (method === 'Runtime.evaluate') {
        const value = await this.evaluateHandler(String(params['expression'] ?? ''));
        return { result: { result: { type: typeof value, value } } } as T;
      }
      if (method === 'Network.getResponseBody') {
        const reqId = String(params['requestId'] ?? '');
        const entry = this.responseBodies.get(reqId);
        return {
          result: {
            body: entry?.body ?? '',
            base64Encoded: Boolean(entry?.base64Encoded),
          },
        } as T;
      }
      return { result: {} } as T;
    }
    return {} as T;
  }
}

function makeBaseInput(overrides: Partial<GenerationDriverInput> = {}): GenerationDriverInput {
  return {
    clientId: 'cli-vids-mod',
    tabId: 55,
    projectId: 'proj-vids-mod',
    segmentId: 'seg-vids-mod',
    segmentIndex: 0,
    platform: 'vids',
    modelId: 'vids_default',
    resolution: '720p',
    aspectRatio: '9:16',
    durationSec: 8,
    outputsPerPrompt: 1,
    renderedPrompt: 'Cinematic golden hour river',
    segmentText: 'Cinematic golden hour river',
    startAssetPath: null,
    endAssetPath: null,
    downloadFilename: 'Vids/proj/01.mp4',
    ...overrides,
  };
}

describe('Vids Driver Modular Units', () => {
  it('vids-driver barrel preserves all public exports', () => {
    expect(VidsDriverBarrel.VIDS_MIN_DURATION_SEC).toBe(VIDS_MIN_DURATION_SEC);
    expect(VidsDriverBarrel.VIDS_MAX_DURATION_SEC).toBe(VIDS_MAX_DURATION_SEC);
    expect(VidsDriverBarrel.VIDS_DEFAULT_DURATION_SEC).toBe(VIDS_DEFAULT_DURATION_SEC);
    expect(VidsDriverBarrel.clampVidsDurationSec).toBe(clampVidsDurationSec);
    expect(VidsDriverBarrel.parseVidsQuotaMessage).toBe(parseVidsQuotaMessage);
    expect(VidsDriverBarrel.classifyVidsHttpError).toBe(classifyVidsHttpError);
    expect(VidsDriverBarrel.buildVidsProbeScript).toBe(buildVidsProbeScript);
    expect(VidsDriverBarrel.buildVidsPrepareSidebarScript).toBe(buildVidsPrepareSidebarScript);
    expect(VidsDriverBarrel.buildVidsSettingsScript).toBe(buildVidsSettingsScript);
    expect(VidsDriverBarrel.buildVidsDismissPopupsScript).toBe(buildVidsDismissPopupsScript);
    expect(VidsDriverBarrel.buildVidsCheckImagePreviewScript).toBe(buildVidsCheckImagePreviewScript);
    expect(VidsDriverBarrel.buildVidsInjectPromptScript).toBe(buildVidsInjectPromptScript);
    expect(VidsDriverBarrel.buildVidsSnapshotScript).toBe(buildVidsSnapshotScript);
    expect(VidsDriverBarrel.buildVidsPollScript).toBe(buildVidsPollScript);
    expect(typeof VidsDriverBarrel.VidsAutomationDriver).toBe('function');
  });

  it('vids-parsers clamps duration, classifies quota/policy/auth/HTTP errors, and maps worker failures', () => {
    expect(clampVidsDurationSec(0)).toBe(3);
    expect(clampVidsDurationSec(12)).toBe(10);
    expect(clampVidsDurationSec(Number.NaN)).toBe(8);

    expect(parseVidsQuotaMessage('Generation limit reached').failoverCode).toBe('vids_quota_exceeded');
    expect(parseVidsQuotaMessage('Blocked by safety policy').failoverCode).toBe('policy_violation');
    expect(parseVidsQuotaMessage('Session expired, please sign in again').failoverCode).toBe('auth_expired');
    expect(parseVidsQuotaMessage('')).toEqual({
      isQuotaExceeded: false,
      isPolicyViolation: false,
      isAuthExpired: false,
    });

    expect(classifyVidsHttpError(429)?.failoverCode).toBe('vids_quota_exceeded');
    expect(classifyVidsHttpError(401)?.failoverCode).toBe('auth_expired');
    expect(classifyVidsHttpError(403, 'Daily limit exceeded')?.failoverCode).toBe('vids_quota_exceeded');
    expect(classifyVidsHttpError(403)?.failoverCode).toBe('auth_expired');
    expect(classifyVidsHttpError(503)?.retryable).toBe(true);
    expect(classifyVidsHttpError(200, '{"err":"unsafe content"}')?.failoverCode).toBe('policy_violation');
    expect(classifyVidsHttpError(200, '{"ok":true}')).toBeNull();

    expect(isVidsNetworkUrl('https://docs.google.com/videos/d/123/videogen')).toBe(true);
    expect(isVidsNetworkUrl('https://example.com/pixel.png')).toBe(false);

    expect(mapVidsWorkerPollFailure({ errorCode: 'RATE_LIMITED', errorText: 'too fast' })).toMatchObject({
      failoverCode: 'vids_quota_exceeded',
      errorCode: 'RATE_LIMITED',
    });
    expect(mapVidsWorkerPollFailure({ errorCode: 'VERIFICATION_REQUIRED', errorText: 'captcha' })).toMatchObject({
      failoverCode: 'unusual_activity',
      errorCode: 'VERIFICATION_REQUIRED',
    });
    expect(mapVidsWorkerPollFailure({ httpStatus: 502, errorText: 'Bad gateway' })).toMatchObject({
      failoverCode: 'server_error',
      httpStatus: 502,
    });
  });

  it('cdp-network-capture manages focus emulation, JS dialogs, immediate 429/401, and loadingFinished body capture', async () => {
    const transport = new MockCdpTransport((expr) => {
      if (expr === 'document.visibilityState') return 'hidden';
      return {};
    });
    const session = new CdpSessionRelay(transport, 'cli-vids-mod', 55);

    await session.withAttached(async (cdp) => {
      const capture = await attachCdpSubmissionSessionCapture(cdp, {
        isTargetUrl: isVidsNetworkUrl,
        classifyHttpError: classifyVidsHttpError,
        maxTrackedRequests: 32,
      });

      expect(capture.isFocusEmulated()).toBe(true);
      expect(
        transport.cdpMethods.some(
          (m) => m.method === 'Emulation.setFocusEmulationEnabled' && m.params?.['enabled'] === true,
        ),
      ).toBe(true);

      // Verify JS dialog handling accepts alert and rejects beforeunload
      transport.emit('cdpEvent', {
        clientId: 'cli-vids-mod',
        tabId: 55,
        method: 'Page.javascriptDialogOpening',
        params: { type: 'alert', message: 'Notice' },
      });
      transport.emit('cdpEvent', {
        clientId: 'cli-vids-mod',
        tabId: 55,
        method: 'Page.javascriptDialogOpening',
        params: { type: 'beforeunload', message: 'Leave?' },
      });
      for (const type of ['confirm', 'prompt']) {
        transport.emit('cdpEvent', {
          clientId: 'cli-vids-mod', tabId: 55, method: 'Page.javascriptDialogOpening',
          params: { type, message: 'Delete this project?' },
        });
      }
      await Promise.resolve();
      const dialogReplies = transport.cdpMethods.filter((m) => m.method === 'Page.handleJavaScriptDialog');
      expect(dialogReplies.map(r => r.params?.['accept'])).toEqual([true, false, false, false]);

      // Verify 200 error body is decoded from base64 strictly on loadingFinished
      const payloadB64 = Buffer.from('{"detail":"Daily limit reached"}', 'utf8').toString('base64');
      transport.responseBodies.set('req-200', { body: payloadB64, base64Encoded: true });
      transport.emit('cdpEvent', {
        clientId: 'cli-vids-mod',
        tabId: 55,
        method: 'Network.responseReceived',
        params: {
          requestId: 'req-200',
          response: { url: 'https://docs.google.com/videos/d/1/videogen', status: 200 },
        },
      });
      expect(capture.getFailover()).toBeNull();
      transport.emit('cdpEvent', {
        clientId: 'cli-vids-mod',
        tabId: 55,
        method: 'Network.loadingFinished',
        params: { requestId: 'req-200' },
      });
      await capture.flushPendingBodies();
      expect(capture.getFailover()).toMatchObject({
        code: 'vids_quota_exceeded',
        httpStatus: 200,
      });

      await capture.dispose();
      expect(
        transport.cdpMethods.some(
          (m) => m.method === 'Emulation.setFocusEmulationEnabled' && m.params?.['enabled'] === false,
        ),
      ).toBe(true);
    });
  });

  it('checks the current aspect from the accessible label even if the pill text only has duration', async () => {
    let label = 'Generation settings: Omni, 720p, Landscape, 3 seconds';
    const button = {
      isConnected: true, getAttribute: () => null,
      getBoundingClientRect: () => ({ width: 60, height: 28, left: 10, top: 10 }),
    };
    const pill = { ...button, textContent: 'Omni•720p• •3s',
      getAttribute: (key: string) => key === 'aria-label' ? label : null };
    const doc = {
      querySelector: () => null,
      querySelectorAll: (selector: string) => selector.includes('MenubuttonGenerationSettingsButton') ? [pill] : [button],
    };
    const inspect = new Function('document', 'return ' + buildVidsInspectSubmitButtonScript('9:16'));
    expect(await inspect(doc)).toMatchObject({ ready: false, aspectMismatch: true });
    label = '生成设置：Omni720p竖屏3 秒';
    expect(await inspect(doc)).toMatchObject({ ready: true });
  });

  it('compares normalized complete prompts and ignores unrelated POSTs and sidebar thumbnails', () => {
    const match = (actual: string) => runInNewContext(buildVidsCheckPromptTextScript('正确 文案🙂'), {
      document: { querySelector: () => ({ innerText: actual }) },
    }).matched;
    expect(match('正确\n文案🙂')).toBe(true);
    expect(match('上段 文案🙂')).toBe(false);
    expect(match('正确 文案')).toBe(false);
    expect(isVidsNetworkUrl('https://docs.google.com/videos/d/example/save')).toBe(false);
    expect(isVidsNetworkUrl('https://example.googleapis.com/analytics')).toBe(false);
    const image = { isConnected: true, currentSrc: 'https://example.org/preview.png',
      getBoundingClientRect: () => ({ width: 140, height: 90 }), complete: true, naturalWidth: 140, naturalHeight: 90 };
    const check = (attached: boolean) => runInNewContext(buildVidsCheckImagePreviewScript(), {
      document: { querySelectorAll: (selector: string) => attached && selector.includes('inputPreviewItemPreview') ? [image] : [] },
    }).previewReady;
    expect(check(false)).toBe(false);
    expect(check(true)).toBe(true);
    image.complete = false;
    expect(check(true)).toBe(false);
  });

  it('does not claim old IDs with refreshed URLs, multiple fresh cards or another accepted ID', () => {
    const poll = (ids: string[], expected?: string) => runInNewContext(buildVidsPollScript({
      genIds: ['old'], videoSrcs: [], failedCount: 0, acceptedGenerationId: expected,
    }), { document: { querySelectorAll: (sel: string) => !sel.includes('[data-generation-id]') ? [] :
      ids.map(id => ({ isConnected: true, getAttribute: () => id, querySelector: () => ({
        currentSrc: 'https://example.org/' + id + '.mp4?refreshed=1',
      }) })) } });
    expect(poll(['old']).ready).toBe(false);
    expect(poll(['function(){return a.Gp()}']).ready).toBe(false);
    expect(poll(['a', 'b']).ready).toBe(false);
    expect(poll(['a'], 'b').ready).toBe(false);
    expect(poll(['a', 'b'], 'b')).toMatchObject({ ready: true, mediaId: 'b' });
  });

  it.each(['prompt', 'image', 'baseline', 'stale', 'failed-alert'])('guards the final Vids click — %s', async kind => {
    let receipts = 0;
    let prompts = 0;
    let previews = 0;
    const transport = new MockCdpTransport(expr => {
      if (expr.includes('VERIFICATION_TEXT_RE')) return { gateDetected: null };
      if (expr.includes('Google Vids generate button not found')) {
        return { ready: true, visible: true, disabled: false, cx: 200, cy: 100 };
      }
      if (expr.includes('matched: Boolean')) {
        return { matched: kind !== 'prompt' && (kind !== 'stale' || ++prompts === 1) };
      }
      if (expr.includes('previewReady: images.length')) {
        if (++previews > 1) throw new Error('preview unavailable');
        return { previewReady: true };
      }
      if (expr.includes('new_generation_card')) {
        return { accepted: true, failed: true, errorText: 'Your video queue is full.' };
      }
      return { ok: true, applied: true, appliedAspectRatio: '9:16' };
    });
    const relay = new CdpSessionRelay(transport, 'cli-vids-mod', 55);
    const outcome = relay.withAttached(cdp => executeVidsSubmitPhase(cdp, {
      input: makeBaseInput(), validatedStartPath: kind === 'image' ? 'C:/test/image.png' : null,
      focusEmulated: false, clampedDurationSec: 8,
      takeBaseline: async () => kind === 'baseline' ? null : { genIds: [], videoSrcs: [], failedCount: 0 },
      onSubmittedClick: () => { receipts++; },
    }));
    if (kind === 'failed-alert') {
      await expect(outcome).resolves.toMatchObject({ ok: false, failoverCode: 'vids_quota_exceeded' });
    } else {
      await expect(outcome).rejects.toThrow(/未提交/);
    }
    expect(receipts).toBe(0);
    expect(transport.cdpMethods.filter(m => m.params?.['type'] === 'mousePressed')).toHaveLength(kind === 'failed-alert' ? 1 : 0);
  });

  it('honors a verification gate that appears while a disabled Vids button is waiting', async () => {
    let waiting = false;
    const transport = new MockCdpTransport((expr) => {
      if (expr.includes('VERIFICATION_TEXT_RE')) return { gateDetected: waiting ? 'verification' : null };
      if (expr.includes('Google Vids generate button not found')) {
        waiting = true;
        return { ready: false, visible: true, disabled: true };
      }
      return { ok: true, sidebarOpen: true, applied: true, appliedDurationSec: 8, appliedAspectRatio: '9:16', matched: true };
    });
    const relay = new CdpSessionRelay(transport, 'cli-vids-mod', 55);
    const result = await relay.withAttached((cdp) => executeVidsSubmitPhase(cdp, {
      input: makeBaseInput(), validatedStartPath: null, clampedDurationSec: 8, focusEmulated: false,
      takeBaseline: async () => ({ genIds: [], videoSrcs: [], failedCount: 0 }),
    }));
    expect(result).toMatchObject({ ok: false, failoverCode: 'unusual_activity' });
    expect(transport.cdpMethods.some(m => m.method === 'Input.dispatchMouseEvent')).toBe(false);
  });

  it('vids-submit-session aborts cleanly on gateDetected and executes start-frame + prompt + baseline + submit', async () => {
    // 1. Gate abort before touching sidebar
    const gateTransport = new MockCdpTransport((expr) => {
      if (expr.includes('VERIFICATION_TEXT_RE')) {
        return { ok: true, dismissedCount: 0, actions: [], gateDetected: 'verification' };
      }
      return {};
    });
    const gateRelay = new CdpSessionRelay(gateTransport, 'cli-vids-mod', 55);
    const gateOutcome = await gateRelay.withAttached((cdp) =>
      executeVidsSubmitPhase(cdp, {
        input: makeBaseInput(),
        validatedStartPath: null,
        clampedDurationSec: 8,
        focusEmulated: false,
      }),
    );
    expect(gateOutcome).toEqual({
      ok: false,
      failoverCode: 'unusual_activity',
      error: 'Google Vids reported verification check',
    });

    // 2. Full submit phase with start frame fallback to native drag + prompt fallback + custom baseline
    let promptChecks = 0;
    let previewChecks = 0;
    let submittedTimestamp = 0;
    const stages: string[] = [];
    const okTransport = new MockCdpTransport((expr) => {
      if (expr.includes('VERIFICATION_TEXT_RE')) {
        return { ok: true, dismissedCount: 0, actions: [], gateDetected: null };
      }
      if (expr.includes('Google Vids generate button not found')) return { ready: true, visible: true, disabled: false, cx: 1210, cy: 640 };
      if (expr.includes('collapsiblePromptBoxContainerWithTabsExpanded')) {
        return { ok: true, sidebarOpen: true };
      }
      if (expr.includes('javascriptMaterialdesignGm3WizSlider-slider__track')) {
        return { ok: true, appliedDurationSec: 8, skipped: false };
      }
      if (expr.includes('videoGenCreationViewFileInputsContainerV2')) {
        return { x: 1000, y: 350 };
      }
      if (expr.includes('Add image')) {
        return { clicked: true };
      }
      if (expr.includes('previewReady: images.length')) {
        previewChecks += 1;
        return { previewReady: previewChecks >= 2 };
      }
      if (expr.includes("document.execCommand('delete'")) {
        return { focused: true };
      }
      if (expr.includes('matched: Boolean')) {
        return { matched: ++promptChecks > 1 };
      }
      if (expr.includes('Google Vids prompt editor not found')) {
        return { ok: true, length: 27 };
      }
      if (expr.includes('new_generation_card')) return { accepted: true, reason: 'generation_started' };
      return {};
    });
    // Force fileChooser to fail so it falls back to native drag
    const origSend = okTransport.sendCommand.bind(okTransport);
    okTransport.sendCommand = async <T = unknown>(
      clientId: string,
      command: string,
      payload: Record<string, unknown> = {},
    ): Promise<T> => {
      if (command === 'upload.fileChooser') {
        throw new Error('No file chooser');
      }
      return origSend(clientId, command, payload);
    };

    const okRelay = new CdpSessionRelay(okTransport, 'cli-vids-mod', 55);
    const res = await okRelay.withAttached((cdp) =>
      executeVidsSubmitPhase(cdp, {
        input: makeBaseInput({
          onProgress: (ev) => stages.push(ev.stage),
        }),
        validatedStartPath: 'C:\\tmp\\start.png',
        clampedDurationSec: 8,
        focusEmulated: true,
        takeBaseline: async () => ({
          genIds: ['g-old'],
          videoSrcs: [],
          failedCount: 0,
        }),
        onSubmittedClick: (ts) => {
          submittedTimestamp = ts;
        },
      }),
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.baseline.genIds).toEqual(['g-old']);
      expect(res.submittedAt).toBe(submittedTimestamp);
    }
    expect(stages).toEqual(['configuring', 'uploading', 'submitting']);
    expect(okTransport.commands.some((c) => c.command === 'upload.dragDrop')).toBe(true);
    expect(okTransport.cdpMethods.some((m) => m.method === 'Input.insertText')).toBe(true);
  });

  it('vids-scripts emit syntactically valid JS, preserve /videos/d/ probe pattern, and never mutate fetch/XHR/Object.prototype', async () => {
    const probe = buildVidsProbeScript();
    expect(probe).toContain('/videos/d/');
    const scripts = [
      probe,
      buildVidsPrepareSidebarScript(true),
      buildVidsPrepareSidebarScript(false),
      buildVidsSettingsScript({ aspectRatio: '9:16', durationSec: 8 }),
      buildVidsSettingsScript({ aspectRatio: '16:9', durationSec: 5 }),
      buildVidsDismissPopupsScript(),
      buildVidsCheckImagePreviewScript(),
      buildVidsInspectSubmitButtonScript(),
      buildVidsPostClickVerifyScript({ genIds: [], failedCount: 0, alertTexts: [] }),
      buildVidsInjectPromptScript('Test prompt'),
      buildVidsSnapshotScript(),
      buildVidsPollScript({ genIds: [], videoSrcs: [], failedCount: 0 }),
      buildVidsScanCardsScript(12),
      buildVidsStartFrameDropPointScript(),
      buildVidsClickAddImageScript(),
      buildVidsUploadTriggerScript(),
      buildVidsFocusAndClearPromptScript(),
      buildVidsCheckPromptTextScript('test'),
    ];
    for (const s of scripts) {
      expect(() => new Function(`return (${s});`)).not.toThrow();
      expect(s).not.toMatch(/window\.fetch\s*=|XMLHttpRequest\.prototype|Object\.prototype/);
    }

    const studioVidsSource = await fs.readFile(
      path.resolve(process.cwd(), 'extension/workers/studio--vids.ts'),
      'utf8',
    );
    const studioVidsCodeOnly = studioVidsSource
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(studioVidsCodeOnly).not.toMatch(
      /(?:window|globalThis)\.(?:fetch|XMLHttpRequest)\s*=|XMLHttpRequest\.prototype\b|Object\.(?:defineProperty|setPrototypeOf)\(\s*Object\.prototype|\bObject\.prototype\s*\./,
    );
  });
});

describe('Vids Redesigned DOM, Trusted Click, Settings & Adaptive Capture', () => {
  let tmpDir = '';
  let startPng = '';
  let endPng = '';

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fvs-vids-mod-'));
    startPng = path.join(tmpDir, 'start_frame.png');
    endPng = path.join(tmpDir, 'end_frame.png');
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    await fs.writeFile(startPng, pngBytes);
    await fs.writeFile(endPng, pngBytes);
  });

  afterEach(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('distinguishes redesigned tabs (创建 vs 添加动画), fails loudly on settings failure, and never silently lies', async () => {
    const prepareNoImage = buildVidsPrepareSidebarScript(false);
    const prepareWithImage = buildVidsPrepareSidebarScript(true);
    expect(prepareNoImage).toContain('hasStartImage = false');
    expect(prepareNoImage).toMatch(/创建/);
    expect(prepareWithImage).toContain('hasStartImage = true');
    expect(prepareWithImage).toMatch(/添加动画/);

    let clickAttempts = 0;
    const settingsFailTransport = new MockCdpTransport((expr) => {
      if (expr.includes('VERIFICATION_TEXT_RE')) {
        return { ok: true, dismissedCount: 0, actions: [], gateDetected: null };
      }
      if (expr.includes('collapsiblePromptBoxContainerWithTabsExpanded')) {
        return { ok: true, sidebarOpen: true, activeTab: '创建' };
      }
      if (expr.includes('javascriptMaterialdesignGm3WizSlider-slider__track')) {
        return {
          ok: false,
          applied: false,
          skipped: true,
          error: 'Google Vids settings popover failed to open',
        };
      }
      return {};
    });

    const relay = new CdpSessionRelay(settingsFailTransport, 'cli-vids-mod', 55);
    await expect(
      relay.withAttached((cdp) =>
        executeVidsSubmitPhase(cdp, {
          input: makeBaseInput(),
          validatedStartPath: null,
          clampedDurationSec: 8,
          focusEmulated: false,
          onClickAttempt: () => {
            clickAttempts += 1;
          },
        }),
      ),
    ).rejects.toThrow(/settings popover failed to open/i);
    expect(clickAttempts).toBe(0);
    expect(
      settingsFailTransport.cdpMethods.some((m) => m.method === 'Input.dispatchMouseEvent'),
    ).toBe(false);
  });

  it('uploads start-frame ONLY via 素材/Add image popover (never endAssetPath) and executes trusted click + single-press verification', async () => {
    let receiptChecks = 0;
    let clickAttempts = 0;
    let submittedAtSeen = 0;
    const uploadTransport = new MockCdpTransport((expr) => {
      if (expr.includes('VERIFICATION_TEXT_RE')) {
        return { ok: true, dismissedCount: 0, actions: [], gateDetected: null };
      }
      if (expr.includes('animateRe')) {
        return { ok: true, sidebarOpen: true, activeTab: '添加动画' };
      }
      if (expr.includes('javascriptMaterialdesignGm3WizSlider-slider__track')) {
        return { ok: true, applied: true, appliedDurationSec: 6, appliedAspectRatio: '9:16' };
      }
      if (expr.includes('videoGenCreationViewFileInputsContainerV2')) {
        return { x: 1120, y: 360 };
      }
      if (expr.includes('videoGenCreationViewFileInputsInputSelectButton')) {
        return { clicked: true };
      }
      if (expr.includes('flixStashPopoverCard')) {
        return true;
      }
      if (expr.includes('previewReady: images.length')) {
        return { previewReady: true };
      }
      if (expr.includes("document.execCommand('delete'")) {
        return { focused: true };
      }
      if (expr.includes('matched: Boolean')) {
        return { matched: true };
      }
      if (expr.includes('Google Vids generate button not found')) {
        return { ready: true, visible: true, disabled: false, cx: 1210, cy: 640, width: 40, height: 40 };
      }
      if (expr.includes('new_generation_card')) {
        return ++receiptChecks >= 15
          ? { accepted: true, failed: false, reason: 'new_generation_card' }
          : { accepted: false, failed: false };
      }
      return {};
    });

    const relay = new CdpSessionRelay(uploadTransport, 'cli-vids-mod', 55);
    const submitRes = await relay.withAttached((cdp) =>
      executeVidsSubmitPhase(cdp, {
        input: makeBaseInput({
          durationSec: 6,
          startAssetPath: startPng,
          endAssetPath: endPng,
          allowedAssetRoots: [tmpDir],
        }),
        validatedStartPath: startPng,
        clampedDurationSec: 6,
        focusEmulated: false,
        takeBaseline: async () => ({ genIds: [], videoSrcs: [], failedCount: 0 }),
        onClickAttempt: () => {
          clickAttempts += 1;
        },
        onSubmittedClick: (ts) => {
          submittedAtSeen = ts;
        },
      }),
    );

    expect(clickAttempts).toBe(1);

    expect(submitRes.ok).toBe(true);
    if (submitRes.ok) {
      expect(submitRes.appliedDurationSec).toBe(6);
      expect(submitRes.appliedAspectRatio).toBe('9:16');
      expect(submitRes.submittedAt).toBe(submittedAtSeen);
    }

    // Start-frame ONLY uploaded; endAssetPath must NEVER be passed to fileChooser or dragDrop
    const uploadCmds = uploadTransport.commands.filter(
      (c) => c.command === 'upload.fileChooser' || c.command === 'upload.dragDrop',
    );
    expect(uploadCmds).toHaveLength(1);
    expect(uploadCmds[0]?.payload['files']).toEqual([startPng]);
    expect(JSON.stringify(uploadCmds)).not.toContain(endPng);

    // Slow acknowledgement still produces exactly one press and release.
    const mouseEvents = uploadTransport.cdpMethods.filter(
      (m) => m.method === 'Input.dispatchMouseEvent',
    );
    expect(mouseEvents).toHaveLength(4);
    expect(mouseEvents.map((m) => m.params?.['type'])).toEqual([
      'mouseMoved',
      'mouseMoved',
      'mousePressed',
      'mouseReleased',
    ]);
    expect(mouseEvents[2]?.params).toMatchObject({ x: 1210, y: 640, button: 'left' });

    // rejectEndFrame: true rejects non-null endAssetPath without attaching CDP
    const driver = new VidsDriverBarrel.VidsAutomationDriver(uploadTransport, { rejectEndFrame: true });
    const rejected = await driver.generate(
      makeBaseInput({
        startAssetPath: startPng,
        endAssetPath: endPng,
        allowedAssetRoots: [tmpDir],
      }),
    );
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain('end-frame');

    // An unconfirmed click enters recovery without a second press.
    const unacceptedTransport = new MockCdpTransport((expr) => {
      if (expr.includes('VERIFICATION_TEXT_RE')) {
        return { ok: true, dismissedCount: 0, actions: [], gateDetected: null };
      }
      if (expr.includes('animateRe')) {
        return { ok: true, sidebarOpen: true };
      }
      if (expr.includes('javascriptMaterialdesignGm3WizSlider-slider__track')) {
        return { ok: true, applied: true, appliedDurationSec: 8, appliedAspectRatio: '9:16' };
      }
      if (expr.includes("document.execCommand('delete'")) {
        return { focused: true };
      }
      if (expr.includes('matched: Boolean')) {
        return { matched: true };
      }
      if (expr.includes('Google Vids generate button not found')) {
        return { ready: true, visible: true, disabled: false, cx: 1210, cy: 640 };
      }
      if (expr.includes('new_generation_card')) {
        return { accepted: false, failed: false };
      }
      return {};
    });
    let onSubmittedCalled = false;
    const unacceptedRelay = new CdpSessionRelay(unacceptedTransport, 'cli-vids-mod', 55);
    const unacceptedOutcome = await unacceptedRelay.withAttached((cdp) =>
      executeVidsSubmitPhase(cdp, {
        input: makeBaseInput(),
        validatedStartPath: null,
        clampedDurationSec: 8,
        focusEmulated: false,
        takeBaseline: async () => ({ genIds: [], videoSrcs: [], failedCount: 0 }),
        onSubmittedClick: () => {
          onSubmittedCalled = true;
        },
      }),
    );
    expect(unacceptedOutcome).toMatchObject({
      ok: false,
      errorCode: 'VIDS_SUBMIT_UNCERTAIN',
    });
    expect(onSubmittedCalled).toBe(false);
    expect(unacceptedTransport.cdpMethods.filter(m => m.params?.['type'] === 'mousePressed')).toHaveLength(1);
  }, 15_000);

  it('captures delayed 429 and 403 daily-limit responses inside adaptive submitCaptureWindowMs before detaching CDP', async () => {
    const runDelayedHttpCase = async (opts: {
      status: number;
      body?: string;
      expectedHttpStatus: number;
      expectedDailyReason: boolean;
    }) => {
      const transport = new MockCdpTransport(
        (expr) => {
          if (expr === 'document.visibilityState') return 'hidden';
          if (expr.includes('VERIFICATION_TEXT_RE')) {
            return { ok: true, dismissedCount: 0, actions: [], gateDetected: null };
          }
          if (expr.includes('animateRe')) {
            return { ok: true, sidebarOpen: true };
          }
          if (expr.includes('javascriptMaterialdesignGm3WizSlider-slider__track')) {
            return { ok: true, applied: true, appliedDurationSec: 8, appliedAspectRatio: '9:16' };
          }
          if (expr.includes('videoGenCreationViewFileInputsContainerV2')) {
            return { x: 1120, y: 360 };
          }
          if (expr.includes('videoGenCreationViewFileInputsInputSelectButton')) {
            return { clicked: true };
          }
          if (expr.includes('flixStashPopoverCard')) {
            return true;
          }
          if (expr.includes('previewReady: images.length')) {
            return { previewReady: true };
          }
          if (expr.includes("document.execCommand('delete'")) {
            return { focused: true };
          }
          if (expr.includes('matched: Boolean')) {
            return { matched: true };
          }
          if (expr.includes('Google Vids generate button not found')) {
            return { ready: true, visible: true, disabled: false, cx: 1210, cy: 640 };
          }
          if (expr.includes('new_generation_card')) {
            return { accepted: true, failed: false, reason: 'generation_started' };
          }
          return {};
        },
        {
          tabs: [
            {
              tabId: 55,
              windowId: 1,
              url: 'https://docs.google.com/videos/d/v-mod-1/edit',
              title: 'Google Vids',
              active: true,
              pageMode: 'vids',
            },
          ],
          workerCallHandler: async (payload) => {
            const method = String(payload['method'] ?? '');
            if (method === 'checkGateAndAccount') {
              return { ok: true, result: { email: 'vids.mod@gmail.com', url: 'https://docs.google.com/videos/d/v-mod-1/edit' } };
            }
            if (method === 'checkVidsErrorState') {
              return { ok: true, result: { hasError: false } };
            }
            if (method === 'snapshotVidsBaseline') {
              return { ok: true, result: { genIds: [], videoSrcs: [], failedCount: 0, failedTexts: [], alertTexts: [] } };
            }
            return { ok: true, result: {} };
          },
        },
      );

      // Inject delayed 429/403 after mouseReleased (simulating async backend quota rejection)
      const origSend = transport.sendCommand.bind(transport);
      transport.sendCommand = async <T = unknown>(
        clientId: string,
        command: string,
        payload: Record<string, unknown> = {},
      ): Promise<T> => {
        const res = await origSend<T>(clientId, command, payload);
        if (
          command === 'cdp.send' &&
          payload['method'] === 'Input.dispatchMouseEvent' &&
          (payload['params'] as Record<string, unknown> | undefined)?.['type'] === 'mouseReleased'
        ) {
          setTimeout(() => {
            transport.emit('cdpEvent', {
              clientId: 'cli-vids-mod',
              tabId: 55,
              method: 'Network.requestWillBeSent',
              params: {
                requestId: 'req-delayed-vids',
                request: {
                  url: 'https://docs.google.com/videos/d/v-mod-1/videogen',
                  method: 'POST',
                },
              },
            });
          }, 20);
          setTimeout(() => {
            if (opts.body) {
              transport.responseBodies.set('req-delayed-vids', {
                body: Buffer.from(opts.body, 'utf8').toString('base64'),
                base64Encoded: true,
              });
            }
            transport.emit('cdpEvent', {
              clientId: 'cli-vids-mod',
              tabId: 55,
              method: 'Network.responseReceived',
              params: {
                requestId: 'req-delayed-vids',
                response: {
                  url: 'https://docs.google.com/videos/d/v-mod-1/videogen',
                  status: opts.status,
                },
              },
            });
            if (opts.status === 403) {
              transport.emit('cdpEvent', {
                clientId: 'cli-vids-mod',
                tabId: 55,
                method: 'Network.loadingFinished',
                params: { requestId: 'req-delayed-vids' },
              });
            }
          }, 70);
        }
        return res;
      };

      const driver = new VidsDriverBarrel.VidsAutomationDriver(transport, {
        tabWorkerCluster: new TabWorkerCluster(transport as unknown as WsGateway),
        submitCaptureWindowMs: 450,
      });

      const res = await driver.generate(
        makeBaseInput({
          startAssetPath: startPng,
          endAssetPath: endPng, // Must still be ignored when rejectEndFrame is false
          allowedAssetRoots: [tmpDir],
          maxWaitMs: 1_000,
          pollIntervalMs: 25,
        }),
      );

      expect(res.ok).toBe(false);
      expect(res.failoverCode).toBe('vids_quota_exceeded');
      expect(res.httpStatus).toBe(opts.expectedHttpStatus);
      if (opts.expectedDailyReason) {
        expect(res.error).toMatch(/daily\s*limit/i);
      }
      expect(transport.attachedTabs.size).toBe(0);
      expect(transport.commands.some((c) => c.command === 'cdp.detach')).toBe(true);
      expect(
        transport.workerCalls.some((c) => c.method === 'pollVidsGenerationStatus'),
      ).toBe(false);
    };

    await runDelayedHttpCase({
      status: 429,
      expectedHttpStatus: 429,
      expectedDailyReason: false,
    });
    await runDelayedHttpCase({
      status: 403,
      body: '{"error":{"message":"Daily limit reached on Google Vids"}}',
      expectedHttpStatus: 403,
      expectedDailyReason: true,
    });
  });

  it('does not re-attribute stale alerts or quota hints to a new Vids generation', () => {
    let textContent = 'Your video queue is full.';
    const evaluate = (script: string) => runInNewContext(script, { document: {
      querySelectorAll: (sel: string) => sel.includes('[role="alert"]') ? [{ isConnected: true, textContent }] : [],
      querySelector: () => null,
    } });
    const baseline = evaluate(buildVidsSnapshotScript());
    expect(baseline.alertTexts).toEqual([textContent]);
    const poll = buildVidsPollScript(baseline);
    expect(evaluate(poll).failed).toBe(false);
    for (const text of ['每日配额剩余 3 次', 'Daily limit: 3 videos', '佇列上限為 3 部短片', 'Save 429 pixels']) {
      textContent = text;
      expect(evaluate(poll).failed, text).toBe(false);
      expect(parseVidsQuotaMessage(text).isQuotaExceeded).toBe(false);
    }
    textContent = 'Too many requests. Try again in 5 minutes.';
    expect(evaluate(poll)).toMatchObject({ failed: true, errorText: textContent });
    expect(evaluate(buildVidsPostClickVerifyScript(baseline))).toMatchObject({ failed: true, errorText: textContent });
  });

  it('keeps queue information benign and gives login or verification priority over secondary 429s', () => {
    expect(parseVidsQuotaMessage('現在最多可在佇列中排入 3 部短片').isQuotaExceeded).toBe(false);
    expect(mapVidsWorkerPollFailure({ httpStatus: 403, errorText: '没有权限' })).toMatchObject({
      failoverCode: 'access_denied', errorCode: 'ACCESS_DENIED',
    });
    expect(parseVidsQuotaMessage('佇列已滿').quotaKind).toBe('rate_limit');
    expect(parseVidsQuotaMessage('You reached your hourly limit. Try again in 15 minutes.').quotaKind).toBe('hourly');
    expect(parseVidsQuotaMessage('已達每日上限').quotaKind).toBe('daily');
    expect(mapVidsWorkerPollFailure({
      httpStatus: 429, errorCode: 'VERIFICATION_REQUIRED', errorText: 'Too many requests',
    }).failoverCode).toBe('unusual_activity');
    expect(mapVidsWorkerPollFailure({ httpStatus: 429, errorText: '請重新登入' }).failoverCode).toBe('auth_expired');
  });

  it('distinguishes Vids daily limit vs transient rate limit across parser & worker failure mapping', () => {
    const daily = parseVidsQuotaMessage('You have reached the daily limit for video generation');
    expect(daily.isQuotaExceeded).toBe(true);
    expect(daily.isDailyLimit).toBe(true);
    expect(daily.quotaKind).toBe('daily');
    expect(daily.failoverCode).toBe('vids_quota_exceeded');

    const dailyZh = parseVidsQuotaMessage('已达今日上限，请明天再试');
    expect(dailyZh.isDailyLimit).toBe(true);
    expect(dailyZh.quotaKind).toBe('daily');

    const transientRate = parseVidsQuotaMessage('Too many requests (429), please slow down');
    expect(transientRate.isQuotaExceeded).toBe(true);
    expect(transientRate.isDailyLimit).toBe(false);
    expect(transientRate.quotaKind).toBe('rate_limit');
    expect(transientRate.failoverCode).toBe('vids_quota_exceeded');

    expect(classifyVidsHttpError(429, 'Daily limit reached')?.reason).toContain('vids_daily_limit');
    expect(classifyVidsHttpError(429, '')?.reason).not.toContain('vids_daily_limit');

    const mappedDaily = mapVidsWorkerPollFailure({
      errorCode: 'DAILY_LIMIT',
      errorText: 'Daily limit reached',
    });
    expect(mappedDaily.failoverCode).toBe('vids_quota_exceeded');
    expect(mappedDaily.quotaKind).toBe('daily');
    expect(mappedDaily.reason).toMatch(/daily\s*limit/i);

    const mappedTransient = mapVidsWorkerPollFailure({
      failoverCode: 'rate_limited',
      errorCode: 'RATE_LIMITED',
      httpStatus: 429,
      errorText: 'Too many requests',
    });
    expect(mappedTransient.failoverCode).toBe('rate_limited');
    expect(mappedTransient.quotaKind).toBe('rate_limit');
    expect(mappedTransient.httpStatus).toBe(429);

    const monthly = parseVidsQuotaMessage(
      "You've reached your monthly limit. Wait until Jan 1 at 9 PM for limits to reset or upgrade now to generate more videos.",
    );
    expect(monthly.isQuotaExceeded).toBe(true);
    expect(monthly.isDailyLimit).toBe(true);
    expect(monthly.quotaKind).toBe('daily');
    expect(monthly.failoverCode).toBe('vids_quota_exceeded');
  });
});
