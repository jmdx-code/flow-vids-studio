import path from 'node:path';
import vm from 'node:vm';
import esbuild from 'esbuild';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeReconnectDelayWithJitter } from '../../extension/worker.js';
import { callTabWorker, reloadTab } from '../../extension/tab-worker-host.js';
import { FlowAutomationDriver } from '../../src/infrastructure/automation/flow-driver.js';
import type { TabWorkerCluster } from '../../src/infrastructure/bridge/tab-worker-cluster.js';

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
    Map,
    Array,
    String,
    Number,
    Boolean,
    Error,
    RegExp,
    Math,
    Promise,
    Date,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
  vm.runInContext(code, context);
  const workers = (win['__FVS_WORKERS__'] ?? {}) as Record<
    string,
    { version: string; call: (m: string, p?: unknown) => Promise<unknown> }
  >;
  const key = path.basename(workerFile, '.ts');
  return workers[key]!;
}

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
  onClick?: () => void;
  onEvent?: (evType: string) => void;
  querySelector?: (sel: string) => unknown;
  querySelectorAll?: (sel: string) => unknown[];
  closest?: (sel: string) => unknown;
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
    childNodes: [] as unknown[],
    getBoundingClientRect: () => ({
      left: opts.rect?.left ?? 0,
      top: opts.rect?.top ?? 0,
      width: opts.rect?.width ?? 240,
      height: opts.rect?.height ?? 60,
    }),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    setAttribute: (k: string, v: string) => {
      attrs.set(k, String(v));
    },
    hasAttribute: (k: string) => attrs.has(k),
    classList: {
      contains: (cls: string) => String(node['className'] || '').split(/\s+/).includes(cls),
    },
    contains: () => false,
    matches: (sel: string) =>
      sel
        .split(',')
        .map((s) => s.trim())
        .some((part) => {
          if (part === '[role="dialog"]') return attrs.get('role') === 'dialog';
          if (part.startsWith('.')) return String(node['className'] || '').split(/\s+/).includes(part.slice(1));
          return part.toUpperCase() === String(node['tagName'] || '').toUpperCase();
        }),
    closest: opts.closest ?? ((sel: string) => ((node['matches'] as (s: string) => boolean)(sel) ? node : null)),
    querySelectorAll: opts.querySelectorAll ?? (() => []),
    querySelector: opts.querySelector ?? (() => null),
    dispatchEvent: (ev: { type?: string }) => {
      if (ev?.type) opts.onEvent?.(ev.type);
      return true;
    },
    focus: () => undefined,
    scrollIntoView: () => undefined,
    click: () => {
      opts.onClick?.();
    },
  };
  return node;
}

describe('M2: Extension Chrome Workers Hardening Forensics', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as Record<string, unknown>)['chrome'];
  });

  it('studio--flow snapshots baseline error tiles & snackbars, ignores historical errors, and classifies new zh-TW/zh-CN/en errors', async () => {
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
        // Simulate Flow accepting the submission and clearing the prompt box
        editorText = '';
      },
    });

    const oldErrorTile = makeDomNode({
      tagName: 'FLOW-ERROR-TILE',
      textContent: 'warning失敗 無法載入影片。 refresh',
      rect: { left: 20, top: 100, width: 320, height: 180 },
    });
    const oldAlert = makeDomNode({
      tagName: 'MAT-SNACK-BAR-CONTAINER',
      role: 'alert',
      textContent: 'Prompt saved',
    });

    let errorTilesInDom: Array<ReturnType<typeof makeDomNode>> = [oldErrorTile];
    let alertsInDom: Array<ReturnType<typeof makeDomNode>> = [oldAlert];
    let dialogs: Array<ReturnType<typeof makeDomNode>> = [];

    const fakeDocument = {
      title: 'Google Flow',
      body: {
        innerText: 'Google Flow Workspace\nThis site is protected by reCAPTCHA.',
        childNodes: [],
        cloneNode: () => {
          throw new Error('cloneNode(true) must not be called');
        },
      },
      createElement: () => ({ textContent: '' }),
      querySelector: (sel: string) => {
        if (sel.includes('.ProseMirror')) return editorEl;
        if (sel.includes('generate-icon-button')) return submitBtnEl;
        return null;
      },
      querySelectorAll: (sel: string) => {
        if (sel.includes('[role="dialog"]')) return dialogs;
        if (sel === 'flow-error-tile') return errorTilesInDom;
        if (sel.includes('mat-snack-bar-container') || sel.includes('[role="alert"]')) {
          return alertsInDom;
        }
        return [];
      },
    };

    const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
      location: {
        href: 'https://flow.google.com/project/p-tw-1',
        origin: 'https://flow.google.com',
        pathname: '/project/p-tw-1',
      },
      document: fakeDocument,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });
    let samples = 0;
    Object.assign(fakeDocument, {
      elementFromPoint: () => {
        // Flow appears ready, becomes covered again, then settles after a refresh.
        samples++;
        return samples === 1 || samples >= 5 ? submitBtnEl : null;
      },
    });

    const submitRes = (await worker.call('fillPromptAndSubmit', {
      prompt: 'မင်္ဂလာပါ',
      deferClick: true,
      waitReadyMs: 300,
    })) as {
      ok: boolean;
      baselineErrorTileCount: number;
      baselineErrorSignatures: string[];
      baselineErrorTexts: string[];
      baselineAlertTexts: string[];
    };

    expect(submitRes.ok).toBe(true);
    expect(submitRes.baselineErrorTileCount).toBe(1);
    expect(submitRes.baselineErrorTexts).toEqual(['warning失敗 無法載入影片。 refresh']);
    expect(submitRes.baselineAlertTexts).toEqual(['Prompt saved']);
    expect(samples).toBeGreaterThanOrEqual(7);

    // Old error tile shifting position (e.g. top 100 -> 300) must NOT trigger error
    oldErrorTile.getBoundingClientRect = () => ({ left: 20, top: 300, width: 320, height: 180 });
    const shiftedRes = (await worker.call('pollGenerationStatus', {
      baselineTokens: [],
      baselineErrorTileCount: submitRes.baselineErrorTileCount,
      baselineErrorSignatures: submitRes.baselineErrorSignatures,
      baselineErrorTexts: submitRes.baselineErrorTexts,
      baselineAlertTexts: submitRes.baselineAlertTexts,
    })) as { state: string };
    expect(shiftedRes.state).toBe('waiting');

    const unusual = 'warning失败 我们发现了一些异常活动。请注意，修改页面的浏览器扩展程序可能会导致问题。';
    const refund = ' 我们将退还本次生成的费用。退款可能需要几分钟才会到账。点击 此处 可跟踪状态 refreshundodelete_forever';
    const card = (id: string, text: string) => makeDomNode({
      tagName: 'FLOW-ERROR-TILE', textContent: text, attrs: id ? { 'data-tile-id': id } : {},
    });
    const pollHistory = (ids: string[], texts: string[]) => worker.call('pollGenerationStatus', {
      baselineTokens: [], baselineErrorTileCount: texts.length,
      baselineErrorTexts: texts, baselineAlertTexts: ['Prompt saved'],
      baselineErrorSignatures: ids.map((id, i) => id + '|1:2:3:4|' + texts[i]),
    });
    errorTilesInDom = [card('jobA', unusual + refund)];
    expect(await pollHistory(['jobA'], [unusual + ' refresh'])).toMatchObject({ state: 'waiting' });
    expect(await pollHistory(['jobB'], [unusual + refund])).toMatchObject({ failoverCode: 'unusual_activity' });
    expect(await pollHistory(['jobA'], ['视频加载失败'])).toMatchObject({ failoverCode: 'unusual_activity' });
    errorTilesInDom = [card('', unusual + refund)];
    expect(await pollHistory([], [unusual])).toMatchObject({ state: 'waiting' });
    errorTilesInDom.push(card('', unusual));
    expect(await pollHistory([], [unusual])).toMatchObject({ failoverCode: 'unusual_activity' });
    errorTilesInDom = [card('a', '视频加载失败'), card('b', '请完成人机验证')];
    expect(await pollHistory([], [])).toMatchObject({ failoverCode: 'unusual_activity' });


    // New zh-CN error tile at index 1 (while old error tile remains at index 0) MUST trigger FLOW_TILE_LOAD_FAILED
    const newZhCnError = makeDomNode({
      tagName: 'FLOW-ERROR-TILE',
      textContent: 'warning失败 视频加载失败。 refresh',
      rect: { left: 20, top: 500, width: 320, height: 180 },
    });
    errorTilesInDom = [oldErrorTile, newZhCnError];
    const zhCnRes = (await worker.call('pollGenerationStatus', {
      baselineTokens: [],
      baselineErrorTileCount: submitRes.baselineErrorTileCount,
      baselineErrorSignatures: submitRes.baselineErrorSignatures,
      baselineErrorTexts: submitRes.baselineErrorTexts,
      baselineAlertTexts: submitRes.baselineAlertTexts,
    })) as { state: string; errorCode?: string; error?: string };
    expect(zhCnRes.state).toBe('error');
    expect(zhCnRes.errorCode).toBe('FLOW_TILE_LOAD_FAILED');
    expect(zhCnRes.error).toContain('视频加载失败');

    // Duplicate zh-TW error tile (count 2 > baseline 1) -> FLOW_TILE_LOAD_FAILED
    errorTilesInDom = [
      oldErrorTile,
      makeDomNode({
        tagName: 'FLOW-ERROR-TILE',
        textContent: 'warning失敗 無法載入影片。 refresh',
      }),
    ];
    const zhTwDupRes = (await worker.call('pollGenerationStatus', {
      baselineTokens: [],
      baselineErrorTileCount: submitRes.baselineErrorTileCount,
      baselineErrorSignatures: submitRes.baselineErrorSignatures,
      baselineErrorTexts: submitRes.baselineErrorTexts,
      baselineAlertTexts: submitRes.baselineAlertTexts,
    })) as { state: string; errorCode?: string };
    expect(zhTwDupRes.state).toBe('error');
    expect(zhTwDupRes.errorCode).toBe('FLOW_TILE_LOAD_FAILED');

    // New zh-TW / en generation failed tile -> FLOW_GENERATION_FAILED
    errorTilesInDom = [
      oldErrorTile,
      makeDomNode({
        tagName: 'FLOW-ERROR-TILE',
        textContent: '無法生成此影片，請稍後再試',
      }),
    ];
    const genFailRes = (await worker.call('pollGenerationStatus', {
      baselineTokens: [],
      baselineErrorTileCount: submitRes.baselineErrorTileCount,
      baselineErrorSignatures: submitRes.baselineErrorSignatures,
      baselineErrorTexts: submitRes.baselineErrorTexts,
      baselineAlertTexts: submitRes.baselineAlertTexts,
    })) as { state: string; errorCode?: string };
    expect(genFailRes.state).toBe('error');
    expect(genFailRes.errorCode).toBe('FLOW_GENERATION_FAILED');

    const audioCard = card('audio', 'warning失败 音频生成失败，请尝试使用其他提示或发送反馈。');
    errorTilesInDom = [oldErrorTile, audioCard];
    expect(await pollHistory([], [oldErrorTile.textContent as string])).toMatchObject({ errorCode: 'FLOW_AUDIO_GENERATION_FAILED' });
    errorTilesInDom.push(card('other', '失败'));
    expect(await pollHistory([], [oldErrorTile.textContent as string])).toMatchObject({ errorCode: 'FLOW_GENERATION_FAILED' });

    // New snackbar alert after submit -> detected & classified
    errorTilesInDom = [oldErrorTile];
    alertsInDom = [
      oldAlert,
      makeDomNode({
        tagName: 'DIV',
        className: 'mat-mdc-snack-bar-container',
        role: 'alert',
        textContent: 'Failed to load video (429 too many requests)',
      }),
    ];
    const snackbarRes = (await worker.call('pollGenerationStatus', {
      baselineTokens: [],
      baselineErrorTileCount: submitRes.baselineErrorTileCount,
      baselineErrorSignatures: submitRes.baselineErrorSignatures,
      baselineErrorTexts: submitRes.baselineErrorTexts,
      baselineAlertTexts: submitRes.baselineAlertTexts,
    })) as { state: string; failoverCode?: string; errorCode?: string };
    expect(snackbarRes.state).toBe('error');
    expect(snackbarRes.failoverCode).toBe('rate_limited');
    expect(snackbarRes.errorCode).toBe('RATE_LIMITED');

    for (const [text, code, failoverCode] of [
      ['请重新登录', 'LOGIN_REQUIRED', 'auth_expired'],
      ['You do not have permission to use this feature', 'ACCESS_DENIED', 'access_denied'],
      ['You have reached your daily limit', 'RATE_LIMITED', 'rate_limited'],
      ['积分不足', 'QUOTA_FULL', 'credits_exhausted'],
      ['请完成人机验证', 'VERIFICATION_REQUIRED', 'unusual_activity'],
    ] as const) {
      dialogs = [makeDomNode({ role: 'dialog', textContent: text })];
      expect(await worker.call('scanVideoTiles', {})).toMatchObject({ gateError: true, gateCode: code });
      expect(await worker.call('pollGenerationStatus', {})).toMatchObject({ state: 'error', failoverCode });
    }
    dialogs = [];
    alertsInDom = [];
    errorTilesInDom = [card('a', unusual)];
    let click: ((e: { isTrusted: boolean }) => void) | undefined;
    Object.assign(submitBtnEl, {
      addEventListener: (_: string, cb: typeof click) => { click = cb; },
    });
    const manual = { prompt: 'မင်္ဂလာပါ', deferClick: true, manual: true, waitReadyMs: 300 };
    expect(await worker.call('fillPromptAndSubmit', manual)).toMatchObject({ deferClickReady: true });
    errorTilesInDom = [card('a', unusual + refund)];
    click?.({ isTrusted: true });
    expect(await worker.call('verifySubmitOutcome', { waitMs: 50 })).toMatchObject({ submitNotAccepted: true });
    expect(await worker.call('fillPromptAndSubmit', manual)).toMatchObject({ deferClickReady: true });
    errorTilesInDom.push(card('b', unusual));
    expect(await worker.call('verifySubmitOutcome', { waitMs: 50 })).toMatchObject({ verificationRequired: true });
  });

  it('studio--flow extractVideoTileInfo extracts tileId, mediaId, assetId, assetSignature, observedAt, completedAt without poster false-positives', async () => {
    const imgEl = {
      currentSrc: 'https://lh3.googleusercontent.com/frame_ref_start_01=s512',
      getAttribute: (name: string) => {
        if (name === 'src') return 'https://lh3.googleusercontent.com/frame_ref_start_01=s512';
        if (name === 'alt') return 'scene_01.png';
        return null;
      },
    };
    const videoEl = {
      currentSrc: 'https://flow.google.com/asb/CLIP_TOKEN_99=mm?mediaId=mid-7788',
      duration: 8.0,
      getAttribute: (name: string) =>
        name === 'src' ? 'https://flow.google.com/asb/CLIP_TOKEN_99=mm?mediaId=mid-7788' : null,
      querySelectorAll: () => [],
    };
    const tileWithAssetIdEl = makeDomNode({
      tagName: 'FLOW-VIDEO-TILE',
      attrs: {
        'data-tile-id': 'tile-1234',
        'data-asset-id': 'asset-abc',
      },
      textContent: 'Completed video',
      querySelectorAll: (sel: string) => {
        if (sel === 'img') return [imgEl];
        if (sel === 'video') return [videoEl];
        return [];
      },
    });
    const tileWithStartFrameEl = makeDomNode({
      tagName: 'FLOW-VIDEO-TILE',
      attrs: {
        'data-tile-id': 'tile-frame-1',
        'data-start-frame': 'Scene_01.png',
      },
      textContent: 'Completed video with frame attr',
      querySelectorAll: (sel: string) => {
        if (sel === 'img') return [imgEl];
        if (sel === 'video') return [videoEl];
        return [];
      },
    });
    const tilePosterOnlyEl = makeDomNode({
      tagName: 'FLOW-VIDEO-TILE',
      attrs: {
        'data-tile-id': 'tile-poster-only',
        'data-asset-id': 'mid-7788', // same as video mediaId -> not a distinct reference asset
      },
      textContent: 'Completed video poster only',
      querySelectorAll: (sel: string) => {
        if (sel === 'img') return [imgEl];
        if (sel === 'video') return [videoEl];
        return [];
      },
    });
    const tilePurePosterEl = makeDomNode({
      tagName: 'FLOW-VIDEO-TILE',
      attrs: {
        'data-tile-id': 'tile-pure-poster',
      },
      textContent: 'Completed video pure poster',
      querySelectorAll: (sel: string) => {
        if (sel === 'img') return [imgEl];
        if (sel === 'video') return [videoEl];
        return [];
      },
    });

    const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
      location: {
        href: 'https://flow.google.com/project/p-meta',
        origin: 'https://flow.google.com',
        pathname: '/project/p-meta',
      },
      document: {
        title: 'Google Flow',
        body: { innerText: 'Flow', childNodes: [], querySelectorAll: () => [] },
        querySelector: () => null,
        querySelectorAll: (sel: string) =>
          sel === 'flow-video-tile'
            ? [tileWithAssetIdEl, tileWithStartFrameEl, tilePosterOnlyEl, tilePurePosterEl]
            : [],
      },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });

    const scan = (await worker.call('scanVideoTiles', { maxTiles: 10 })) as {
      tiles: Array<{
        tileId: string | null;
        mediaId: string | null;
        assetId: string | null;
        asbToken: string | null;
        assetSignature: string | null;
        observedAt: number;
        completedAt: number | null;
        durationSec: number | null;
      }>;
    };

    expect(scan.tiles).toHaveLength(4);
    const assetTile = scan.tiles[0]!;
    expect(assetTile.tileId).toBe('tile-1234');
    expect(assetTile.mediaId).toBe('mid-7788');
    expect(assetTile.assetId).toBe('asset-abc');
    expect(assetTile.asbToken).toBe('asb:CLIP_TOKEN_99');
    expect(assetTile.assetSignature).toBe('asset:asset-abc');
    expect(assetTile.observedAt).toBeGreaterThan(0);
    expect(assetTile.completedAt).toBe(assetTile.observedAt);
    expect(assetTile.durationSec).toBe(8);

    const frameTile = scan.tiles[1]!;
    expect(frameTile.assetSignature).toBe('frame:scene_01');

    const posterOnlyTile = scan.tiles[2]!;
    expect(posterOnlyTile.mediaId).toBe('mid-7788');
    expect(posterOnlyTile.assetSignature).toBeNull();

    const purePosterTile = scan.tiles[3]!;
    expect(purePosterTile.assetId).toBeNull();
    expect(purePosterTile.assetSignature).toBeNull();
  });

  it('studio--flow supports zh-TW settings labels and retries duration selection when initially clamped below targetDurationSec', async () => {
    let overlayOpen = true;
    let selectedDuration = 6;
    let durationClicks = 0;

    const makeToggle = (text: string, isCheckedFn: () => boolean, onClick?: () => void) => {
      const btn = makeDomNode({
        tagName: 'BUTTON',
        className: 'mat-button-toggle-button',
        textContent: text,
        onClick: () => {
          onClick?.();
        },
      });
      const toggle = makeDomNode({
        tagName: 'MAT-BUTTON-TOGGLE',
        textContent: text,
        querySelector: (sel: string) => (sel.includes('button') ? btn : null),
      });
      Object.defineProperty(toggle, 'classList', {
        get: () => ({
          contains: (cls: string) => cls === 'mat-button-toggle-checked' && isCheckedFn(),
        }),
      });
      return toggle;
    };

    const makeGroup = (ariaLabel: string, items: Array<ReturnType<typeof makeToggle>>) =>
      makeDomNode({
        tagName: 'FLOW-TOGGLES',
        attrs: { 'aria-label': ariaLabel },
        querySelectorAll: (sel: string) => (sel.includes('mat-button-toggle') ? items : []),
      });

    let modeVideo = false;
    let typeFrame = false;
    let ratioPortrait = false;
    const modeGroup = makeGroup('模式', [
      makeToggle('圖片', () => !modeVideo),
      makeToggle('影片', () => modeVideo, () => { modeVideo = true; }),
    ]);
    const typeGroup = makeGroup('影片類型', [
      makeToggle('文字轉影片', () => !typeFrame),
      makeToggle('影格', () => typeFrame, () => { typeFrame = true; }),
    ]);
    const ratioGroup = makeGroup('顯示比例', [
      makeToggle('16:9 橫向', () => !ratioPortrait),
      makeToggle('9:16 直向', () => ratioPortrait, () => { ratioPortrait = true; }),
    ]);
    const resGroup = makeGroup('影片解析度', [
      makeToggle('720p', () => true),
      makeToggle('1080p', () => false),
    ]);
    const dur6Toggle = makeToggle('6 秒', () => selectedDuration === 6);
    const dur8Toggle = makeToggle(
      '8 秒',
      () => selectedDuration === 8,
      () => {
        durationClicks += 1;
        // First click gets ignored / stays 6s; retry succeeds and commits 8s!
        if (durationClicks >= 2) {
          selectedDuration = 8;
        }
      },
    );
    const durGroup = makeGroup('秒數', [dur6Toggle, dur8Toggle]);
    const countGroup = makeGroup('生成數量', [
      makeToggle('x1', () => true),
      makeToggle('x2', () => false),
    ]);

    const overlay = makeDomNode({
      tagName: 'DIV',
      className: 'settings-content-overlay',
      querySelector: (sel: string) => {
        if (sel.includes('影片類型')) return typeGroup;
        if (sel.includes('顯示比例')) return ratioGroup;
        if (sel.includes('影片解析度')) return resGroup;
        if (sel.includes('生成數量')) return countGroup;
        return null;
      },
      querySelectorAll: (sel: string) => {
        if (sel.includes('flow-toggles')) {
          return [modeGroup, typeGroup, ratioGroup, resGroup, durGroup, countGroup];
        }
        return [];
      },
    });

    const triggerBtn = makeDomNode({
      tagName: 'BUTTON',
      className: 'settings-trigger-button',
      onClick: () => {
        overlayOpen = !overlayOpen;
      },
    });
    Object.defineProperty(triggerBtn, 'textContent', {
      get: () => `影片 · 720p · ${selectedDuration} 秒 x 1`,
      configurable: true,
    });

    const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
      location: {
        href: 'https://flow.google.com/project/p-tw-settings',
        origin: 'https://flow.google.com',
        pathname: '/project/p-tw-settings',
      },
      document: {
        title: 'Google Flow',
        body: { innerText: 'Flow', childNodes: [], querySelectorAll: () => [] },
        querySelector: (sel: string) => {
          if (sel.includes('settings-content-overlay')) return overlayOpen ? overlay : null;
          if (sel.includes('settings-trigger-button')) return triggerBtn;
          return null;
        },
        querySelectorAll: () => [],
        dispatchEvent: (ev: { type?: string; key?: string }) => {
          if (ev?.type === 'keydown' && ev?.key === 'Escape') {
            overlayOpen = false;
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

    const res = (await worker.call('configureGenerationSettings', {
      aspectRatio: '9:16',
      resolution: '720p',
      durationSec: 8,
      outputsPerPrompt: 1,
    })) as { ok: boolean; appliedDurationSec?: number | null; summaryText?: string };

    expect(res.ok).toBe(true);
    expect(modeVideo).toBe(true);
    expect(typeFrame).toBe(true);
    expect(ratioPortrait).toBe(true);
    expect(durationClicks).toBeGreaterThanOrEqual(2);
    expect(res.appliedDurationSec).toBe(8);
    expect(res.summaryText).toContain('8 秒');
  });

  it('studio--vids ISOLATED polling captures 401/403/429/5xx/quota banners & failed cards without prototype mutations', async () => {
    let failedCards: Array<ReturnType<typeof makeDomNode>> = [];
    let alertNodes: Array<ReturnType<typeof makeDomNode>> = [];
    let successCards: Array<ReturnType<typeof makeDomNode>> = [];
    let bodyText = 'Google Vids Editor\nThis site is protected by reCAPTCHA.';

    const fakeDocument = {
      title: 'Google Vids',
      body: {
        get innerText() {
          return bodyText;
        },
      },
      querySelector: (sel: string) => {
        if (sel.includes('QuotaBanner')) return alertNodes[0] ?? null;
        return null;
      },
      querySelectorAll: (sel: string) => {
        if (sel.includes('FailedvideogenerationthumbnailContainer')) return failedCards;
        if (sel.includes('docs-gm-snackbar') || sel.includes('[role="alert"]')) return alertNodes;
        if (sel.includes('[data-generation-id]')) return successCards;
        return [];
      },
    };

    const worker = await compileAndRunWorker('extension/workers/studio--vids.ts', {
      location: { href: 'https://docs.google.com/videos/d/v1/edit', pathname: '/videos/d/v1/edit' },
      document: fakeDocument,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });

    const baseline = (await worker.call('snapshotVidsBaseline')) as {
      genIds: string[];
      videoSrcs: string[];
      failedCount: number;
      failedTexts: string[];
      alertTexts: string[];
    };
    expect(baseline.failedCount).toBe(0);

    // 1. 429 / Quota exhausted snackbar
    alertNodes = [
      makeDomNode({
        tagName: 'DIV',
        className: 'docs-gm-snackbar',
        role: 'alert',
        textContent: 'You reached your daily limit for video generation (429)',
      }),
    ];
    const quotaPoll = (await worker.call('pollVidsGenerationStatus', {
      baselineGenIds: baseline.genIds,
      baselineVideoSrcs: baseline.videoSrcs,
      baselineFailedCount: baseline.failedCount,
      baselineFailedTexts: baseline.failedTexts,
      baselineAlertTexts: baseline.alertTexts,
    })) as { state: string; errorCode?: string; failoverCode?: string };
    expect(quotaPoll.state).toBe('error');
    expect(quotaPoll.errorCode).toBe('QUOTA_FULL');
    expect(quotaPoll.failoverCode).toBe('vids_quota_exceeded');

    // 2. 401 session expired
    alertNodes = [
      makeDomNode({
        tagName: 'DIV',
        role: 'alert',
        textContent: 'Error 401: Session expired, please sign in again',
      }),
    ];
    const authPoll = (await worker.call('checkVidsErrorState', {
      baselineAlertTexts: [],
    })) as { hasError: boolean; errorCode?: string; failoverCode?: string; httpStatus?: number };
    expect(authPoll.hasError).toBe(true);
    expect(authPoll.errorCode).toBe('LOGIN_REQUIRED');
    expect(authPoll.failoverCode).toBe('auth_expired');
    expect(authPoll.httpStatus).toBe(401);

    // 3. 503 server error on failed generation thumbnail card
    alertNodes = [];
    failedCards = [
      makeDomNode({
        tagName: 'DIV',
        className: 'appsDocsAiGenerativeaiVideoUiSidebarWizFailedvideogenerationthumbnailContainer',
        textContent: 'Service unavailable (503). Please try again later.',
      }),
    ];
    const serverPoll = (await worker.call('pollVidsGenerationStatus', {
      baselineGenIds: [],
      baselineVideoSrcs: [],
      baselineFailedCount: 0,
      baselineFailedTexts: [],
      baselineAlertTexts: [],
    })) as { state: string; errorCode?: string; failoverCode?: string; httpStatus?: number };
    expect(serverPoll.state).toBe('error');
    expect(serverPoll.errorCode).toBe('SERVER_ERROR');
    expect(serverPoll.failoverCode).toBe('server_error');
    expect(serverPoll.httpStatus).toBe(503);

    // 4. Clean ready video card when errors clear
    failedCards = [];
    const readyVideo = {
      currentSrc: 'https://docs.google.com/videos/generated/clip_99.mp4',
      getAttribute: () => 'https://docs.google.com/videos/generated/clip_99.mp4',
    };
    successCards = [
      makeDomNode({
        tagName: 'DIV',
        attrs: { 'data-generation-id': 'gen_99' },
        querySelector: (sel: string) => (sel === 'video' ? readyVideo : null),
      }),
    ];
    const readyPoll = (await worker.call('pollVidsGenerationStatus', {
      baselineGenIds: [],
      baselineVideoSrcs: [],
      baselineFailedCount: 0,
      baselineFailedTexts: [],
      baselineAlertTexts: [],
    })) as { state: string; ready: boolean; mediaId: string | null; url: string | null };
    expect(readyPoll.state).toBe('ready');
    expect(readyPoll.ready).toBe(true);
    expect(readyPoll.mediaId).toBe('gen_99');
    expect(readyPoll.url).toBe('https://docs.google.com/videos/generated/clip_99.mp4');
  });

  it('studio--vids checkGateAndAccount catches monthly limit banner after sidebar opens while allowing benign prompt copy', async () => {
    let sidebarOpen = false;
    let sidebarText = '';
    const sidebarNode = makeDomNode({
      tagName: 'DIV',
      className: 'appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarSidebarContent',
    });
    sidebarNode['getBoundingClientRect'] = () => ({
      width: sidebarOpen ? 420 : 0,
      height: sidebarOpen ? 680 : 0,
      top: 0,
      left: 0,
      right: sidebarOpen ? 420 : 0,
      bottom: sidebarOpen ? 680 : 0,
    });
    Object.defineProperty(sidebarNode, 'textContent', { get: () => sidebarText });
    Object.defineProperty(sidebarNode, 'innerText', { get: () => sidebarText });

    const promptNode = makeDomNode({
      tagName: 'DIV',
      className: 'promptTextAreaPromptRichTextInputInternal',
      attrs: { contenteditable: 'true' },
    });
    const railBtn = makeDomNode({
      tagName: 'BUTTON',
      id: 'content-library-rail-video-generation-element',
      onClick: () => {
        sidebarOpen = true;
      },
    });

    const fakeDocument = {
      readyState: 'complete',
      title: 'Untitled video - Google Vids',
      body: {
        get innerText() {
          return 'Untitled video\nThis site is protected by reCAPTCHA.';
        },
      },
      getElementById: (id: string) =>
        id === 'content-library-rail-video-generation-element' ? railBtn : null,
      querySelector: (sel: string) => {
        if (sel.includes('VideogensidebarSidebarContent')) return sidebarNode;
        if (sel.includes('promptTextAreaPromptRichTextInputInternal')) return promptNode;
        if (sel.includes('contenteditable')) return promptNode;
        return null;
      },
      querySelectorAll: (sel: string) => {
        if (sel.includes('VideogensidebarSidebarContent')) return [sidebarNode];
        return [];
      },
    };

    const worker = await compileAndRunWorker('extension/workers/studio--vids.ts', {
      location: { href: 'https://docs.google.com/videos/d/v1/edit', pathname: '/videos/d/v1/edit' },
      document: fakeDocument,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });

    // Benign UI text with legal footer must pass cleanly
    sidebarOpen = false;
    sidebarText =
      'AI video clip\nCreate\nDescribe your video. You can add ingredients such as brand images, characters, and more.';
    const okRes = (await worker.call('checkGateAndAccount')) as {
      ok: boolean;
      sidebarOpen: boolean;
    };
    expect(okRes.ok).toBe(true);
    expect(okRes.sidebarOpen).toBe(true);

    // Monthly limit banner revealed inside sidebar must throw QUOTA_FULL
    sidebarOpen = false;
    sidebarText =
      "AI video clip\nYou've reached your monthly limit. Wait until Jan 1 at 9 PM for limits to reset or upgrade now to generate more videos.";
    await expect(worker.call('checkGateAndAccount')).rejects.toMatchObject({
      code: 'QUOTA_FULL',
    });
  });

  it('worker.ts computeReconnectDelayWithJitter bounds jitter and tab-worker-host recovers from stale frame errors', async () => {
    expect(computeReconnectDelayWithJitter(1000, 0)).toBe(750);
    expect(computeReconnectDelayWithJitter(1000, 1)).toBe(1250);
    expect(computeReconnectDelayWithJitter(8000, 1)).toBe(8000);

    let executeCalls = 0;
    const onUpdatedListeners = new Set<(id: number, info: { status?: string }) => void>();
    const onRemovedListeners = new Set<(id: number) => void>();

    (globalThis as Record<string, unknown>)['chrome'] = {
      storage: {
        session: {
          get: async () => ({ fvsTabWorkerHostEpoch: 'epoch-test-1' }),
          set: async () => undefined,
        },
      },
      tabs: {
        get: async (tabId: number) =>
          tabId === 55
            ? { id: 55, url: 'https://flow.google.com/project/p1', title: 'Flow', status: 'complete', discarded: false }
            : null,
        reload: async () => undefined,
        onUpdated: {
          addListener: (fn: (id: number, info: { status?: string }) => void) => onUpdatedListeners.add(fn),
          removeListener: (fn: (id: number, info: { status?: string }) => void) => onUpdatedListeners.delete(fn),
        },
        onRemoved: {
          addListener: (fn: (id: number) => void) => onRemovedListeners.add(fn),
          removeListener: (fn: (id: number) => void) => onRemovedListeners.delete(fn),
        },
      },
      scripting: {
        executeScript: async (opts: { files?: string[] }) => {
          if (opts.files) return [{ result: undefined }];
          executeCalls += 1;
          if (executeCalls === 1) {
            throw new Error('Frame with ID 0 was removed.');
          }
          if (executeCalls === 2) {
            return [{ result: '1.3.4' }];
          }
          return [{ result: { workerMissing: false, ok: true, result: { recovered: true } } }];
        },
      },
    };

    const callRes = (await callTabWorker({
      tabId: 55,
      workerKey: 'studio--flow',
      method: '__ping__',
      timeoutMs: 3000,
    })) as { ok: boolean };
    expect(callRes).toBeDefined();

    executeCalls = 0;
    const invokeRes = (await callTabWorker({
      tabId: 55,
      workerKey: 'studio--flow',
      method: 'scanVideoTiles',
      params: {},
      timeoutMs: 3000,
    })) as { ok: boolean; reinjected?: boolean; result?: { recovered?: boolean } };
    expect(invokeRes.ok).toBe(true);
    expect(invokeRes.reinjected).toBe(true);
    expect(invokeRes.result?.recovered).toBe(true);

    // Tab removed during reloadTab -> immediately rejects with TAB_CLOSED
    const chromeObj = (globalThis as Record<string, unknown>)['chrome'] as {
      tabs: { reload: () => Promise<void> };
    };
    chromeObj.tabs.reload = async () => {
      for (const fn of onRemovedListeners) fn(55);
    };
    await expect(reloadTab(55, { timeoutMs: 2000 })).rejects.toThrow('TAB_CLOSED');
  });

  it('closeSettingsOverlayAndWait closes async Escape overlays without double-toggle reopen, never repeats a swallowed click, detects Korean progress/error, and fails closed on unaccepted submit', async () => {
    let overlayOpen = false;
    let backdropShowing = false;
    let triggerClicks = 0;
    let submitClicks = 0;
    let editorText = '';
    const gridContainers: unknown[] = [];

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

    const backdropNode = makeDomNode({
      tagName: 'DIV',
      className: 'cdk-overlay-backdrop cdk-overlay-backdrop-showing',
      onClick: () => {
        overlayOpen = false;
        backdropShowing = false;
      },
    });

    const modelBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': '모델' },
      textContent: 'Veo 3.1 - Lite [Lower Priority]',
    });
    const costSpan = makeDomNode({
      tagName: 'SPAN',
      textContent: '생성 시 0 크레딧이 사용됩니다',
    });
    const overlay = makeDomNode({ tagName: 'DIV', className: 'settings-content-overlay' });
    overlay.querySelector = (sel: string) => {
      if (sel.includes('model-select') || sel.includes('모델')) return modelBtn;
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
      textContent: '720p · 8초 · x1',
      onClick: () => {
        triggerClicks += 1;
        overlayOpen = !overlayOpen;
        backdropShowing = overlayOpen;
      },
    });

    const submitBtnEl = makeDomNode({
      tagName: 'BUTTON',
      className: 'generate-icon-button',
      attrs: { type: 'submit', 'aria-label': '생성 시작' },
      rect: { left: 900, top: 800, width: 40, height: 40 },
      onClick: () => {
        submitClicks += 1;
        if (backdropShowing) {
          // Backdrop swallows click if still open
          overlayOpen = false;
          backdropShowing = false;
          return;
        }
        editorText = '';
        gridContainers.push({});
      },
    });

    const koProgressTile = makeDomNode({
      tagName: 'FLOW-VIDEO-TILE',
      textContent: '생성 중... 40%',
    });
    const koErrorTile = makeDomNode({
      tagName: 'FLOW-VIDEO-TILE',
      textContent: '생성 실패: 잠시 후 다시 시도하세요',
    });

    const koNoPctTile = makeDomNode({
      tagName: 'FLOW-VIDEO-TILE',
      textContent: '생성 중',
    });

    let queryTilesMode = false;
    const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
      location: {
        href: 'https://flow.google.com/project/p-overlay-race',
        origin: 'https://flow.google.com',
        pathname: '/project/p-overlay-race',
      },
      document: {
        title: 'Google Flow',
        body: { innerText: 'Google Flow', childNodes: [] },
        createElement: () => ({ textContent: '' }),
        elementFromPoint: () => (backdropShowing ? backdropNode : submitBtnEl),
        querySelector: (sel: string) => {
          if (sel.includes('.ProseMirror')) return editorEl;
          if (sel.includes('generate-icon-button')) return submitBtnEl;
          if (sel.includes('cdk-overlay-backdrop-showing')) return backdropShowing ? backdropNode : null;
          if (sel.includes('settings-content-overlay')) return overlayOpen ? overlay : null;
          if (sel.includes('settings-trigger-button')) return triggerBtn;
          if (sel.includes('flow-base-prompt-box')) return triggerBtn;
          return null;
        },
        querySelectorAll: (sel: string) => {
          if (sel === 'flow-grid-tile-container') return gridContainers;
          if (sel === 'flow-video-tile') return queryTilesMode ? [koProgressTile, koErrorTile, koNoPctTile] : [];
          return [];
        },
        dispatchEvent: (ev: { type?: string; key?: string }) => {
          if (ev?.type === 'keydown' && ev?.key === 'Escape' && overlayOpen) {
            // Simulate Angular CDK closing asynchronously after 25ms!
            setTimeout(() => {
              overlayOpen = false;
              backdropShowing = false;
            }, 25);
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

    // Verify the backdrop is gone before the single click.
    const recoveredRes = (await worker.call('fillPromptAndSubmit', {
      prompt: 'Async Escape prompt',
      waitReadyMs: 300,
      expectedModelId: 'veo_3_1_lite_low_priority',
      strictModelLock: true,
      requireZeroCredits: true,
    })) as { ok: boolean; submitConfirmed?: boolean; submitNotAccepted?: boolean };
    expect(recoveredRes.ok).toBe(true);
    expect(recoveredRes.submitConfirmed).toBe(true);
    expect(recoveredRes.submitNotAccepted).toBeUndefined();
    expect(triggerClicks).toBe(1);
    expect(submitClicks).toBe(1);

    // 2. If click produces zero DOM change -> MUST fail closed with submitNotAccepted: true
    submitBtnEl.click = () => {
      submitClicks += 1;
    };
    const stagnantRes = (await worker.call('fillPromptAndSubmit', {
      prompt: 'Unaccepted prompt should never report 40%',
      waitReadyMs: 300,
    })) as { ok: boolean; submitConfirmed?: boolean; submitNotAccepted?: boolean; error?: string };
    expect(stagnantRes.ok).toBe(false);
    expect(stagnantRes.submitNotAccepted).toBe(true);
    expect(stagnantRes.submitConfirmed).toBeUndefined();
    expect(stagnantRes.error).toContain('未响应提交');
    expect(submitClicks).toBe(2);

    // 3. Korean progress (`생성 중`) & error (`생성 실패`) keywords + real progressPercent extraction
    queryTilesMode = true;
    const scanRes = (await worker.call('scanVideoTiles', { maxTiles: 10 })) as {
      tiles: Array<{ hasProgress: boolean; progressPercent?: number | null; hasError: boolean }>;
    };
    expect(scanRes.tiles[0]?.hasProgress).toBe(true);
    expect(scanRes.tiles[0]?.progressPercent).toBe(40);
    expect(scanRes.tiles[1]?.hasError).toBe(true);
    expect(scanRes.tiles[1]?.progressPercent).toBeNull();
    expect(scanRes.tiles[2]?.hasProgress).toBe(true);
    expect(scanRes.tiles[2]?.progressPercent).toBeNull();
  }, 20_000);

  it('closeSettingsOverlayAndWait falls through to trigger.click() Pass 2 when Escape fails even with .cdk-overlay-backdrop present', async () => {
    let overlayOpen = false;
    let backdropShowing = false;
    let triggerClicks = 0;

    const backdropNode = makeDomNode({
      tagName: 'DIV',
      className: 'cdk-overlay-backdrop cdk-overlay-backdrop-showing',
      // Simulate real Angular Flow quirk where backdrop click does nothing when settings overlay stays open
      onClick: () => undefined,
    });
    const modelBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': '모델' },
      textContent: 'Veo 3.1 - Lite [Lower Priority]',
    });
    const costSpan = makeDomNode({
      tagName: 'SPAN',
      textContent: '생성 시 0 크레딧이 사용됩니다',
    });
    const overlay = makeDomNode({ tagName: 'DIV', className: 'settings-content-overlay' });
    overlay.querySelector = (sel: string) => {
      if (sel.includes('model-select') || sel.includes('모델')) return modelBtn;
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
      textContent: '720p · 8초 · x1',
      onClick: () => {
        triggerClicks += 1;
        overlayOpen = !overlayOpen;
        backdropShowing = overlayOpen;
      },
    });

    const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
      location: {
        href: 'https://flow.google.com/project/p-pass2-trigger',
        origin: 'https://flow.google.com',
        pathname: '/project/p-pass2-trigger',
      },
      document: {
        title: 'Google Flow',
        body: { innerText: 'Google Flow', childNodes: [], dispatchEvent: () => true },
        createElement: () => ({ textContent: '' }),
        querySelector: (sel: string) => {
          if (sel.includes('cdk-overlay-backdrop-showing')) return backdropShowing ? backdropNode : null;
          if (sel.includes('settings-content-overlay')) return overlayOpen ? overlay : null;
          if (sel.includes('settings-trigger-button')) return triggerBtn;
          return null;
        },
        querySelectorAll: () => [],
        // Escape is ignored by page -> Pass 2 MUST click triggerBtn to close!
        dispatchEvent: () => true,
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

    // Running probeAndApplyModel opens overlay (triggerClicks=1) then MUST fall back to Pass 2 trigger.click() (triggerClicks=2) leaving overlay CLOSED!
    await worker.call('probeAndApplyModel', {
      primaryModelId: 'veo_3_1_lite_low_priority',
    });
    expect(triggerClicks).toBe(2);
    expect(overlayOpen).toBe(false);
    expect(backdropShowing).toBe(false);
  }, 15_000);

  it('studio--flow fillPromptAndSubmit({ deferClick: true }) skips synthetic click and verifySubmitOutcome requires new evidence and respects verification', async () => {
    let containerCount = 1;
    let syntheticClicks = 0;
    let verification = false;

    const editor = makeDomNode({
      tagName: 'DIV',
      className: 'ProseMirror',
      attrs: { contenteditable: 'true' },
      textContent: 'Test Burmese prompt',
    });
    const submitBtn = makeDomNode({
      tagName: 'BUTTON',
      className: 'generate-icon-button',
      onClick: () => {
        syntheticClicks += 1;
      },
    });
    submitBtn.getBoundingClientRect = () => ({ left: 924, top: 988, width: 32, height: 32, right: 956, bottom: 1020 });

    const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
      location: {
        href: 'https://flow.google.com/project/p-defer-click',
        origin: 'https://flow.google.com',
        pathname: '/project/p-defer-click',
      },
      document: {
        title: 'Google Flow',
        body: { innerText: 'Google Flow', childNodes: [], dispatchEvent: () => true },
        createElement: () => ({ textContent: '' }),
        querySelector: (sel: string) => {
          if (sel.includes('ProseMirror')) return editor;
          if (sel.includes('generate-icon-button')) return submitBtn;
          return null;
        },
        querySelectorAll: (sel: string) => {
          if (verification && sel === 'flow-error-tile') {
            return [makeDomNode({ tagName: 'FLOW-ERROR-TILE', textContent: '我们发现了一些异常活动' })];
          }
          if (sel.includes('flow-grid-tile-container')) {
            return Array.from({ length: containerCount }, () => makeDomNode({ tagName: 'DIV' }));
          }
          return [];
        },
        elementFromPoint: () => submitBtn,
        dispatchEvent: () => true,
      },
      MouseEvent: class {},
      PointerEvent: class {},
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });

    const prep = (await worker.call('fillPromptAndSubmit', {
      prompt: 'Test Burmese prompt',
      deferClick: true,
    })) as {
      ok: boolean;
      deferClickReady?: boolean;
      submitRect?: { cx: number; cy: number };
    };
    expect(prep.ok).toBe(true);
    expect(prep.deferClickReady).toBe(true);
    expect(prep.submitRect).toEqual({ cx: 940, cy: 1004, width: 32, height: 32 });
    expect(syntheticClicks).toBe(0);

    // A new container confirms a click.
    containerCount = 2;
    const confirmed = (await worker.call('verifySubmitOutcome', {
      waitMs: 100,
    })) as { ok: boolean; submitConfirmed?: boolean };
    expect(confirmed.ok).toBe(true);
    expect(confirmed.submitConfirmed).toBe(true);

    // 3. Repeat without spawning container -> fails closed with submitNotAccepted
    containerCount = 1;
    const prep2 = (await worker.call('fillPromptAndSubmit', {
      prompt: 'Test Burmese prompt',
      deferClick: true,
    })) as { deferClickReady?: boolean };
    expect(prep2.deferClickReady).toBe(true);
    const failedOutcome = (await worker.call('verifySubmitOutcome', {
      waitMs: 50,
    })) as { ok: boolean; submitNotAccepted?: boolean };
    expect(failedOutcome.ok).toBe(false);
    expect(failedOutcome.submitNotAccepted).toBe(true);
    expect(failedOutcome).toMatchObject({ submitUncertain: true });
    await worker.call('fillPromptAndSubmit', { prompt: 'Test Burmese prompt', deferClick: true });
    verification = true;
    containerCount++;
    expect(await worker.call('verifySubmitOutcome', { waitMs: 50 }))
      .toMatchObject({ ok: false, verificationRequired: true });
    verification = false;
    expect(syntheticClicks).toBe(0);

    for (const change of ['button disabled', 'editor changed']) {
      await worker.call('fillPromptAndSubmit', { prompt: 'Test Burmese prompt', deferClick: true });
      if (change === 'button disabled') submitBtn.disabled = true;
      else editor.textContent = '';
      expect(await worker.call('verifySubmitOutcome', { waitMs: 30 }))
        .toMatchObject({ ok: false, submitUncertain: true, submitNotAccepted: true });
      submitBtn.disabled = false;
      editor.textContent = 'Test Burmese prompt';
    }
    expect(await worker.call('pollGenerationStatus', {
      expectedPageUrl: 'https://flow.google.com/project/another-project',
    })).toMatchObject({ state: 'workspace_lost' });
  });

  it('FlowAutomationDriver dispatches trusted CDP mouse click (mouseMoved/mousePressed/mouseReleased) on deferClickReady and ignores retry requests from older bridges', async () => {
    const cdpCommands: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const calledMethods: string[] = [];
    let verifyCalls = 0;

    const fakeHandle = {
      clientId: 'cli-trusted',
      tabId: 88,
      url: 'https://flow.google.com/project/p-trusted',
      created: false,
      loginRequired: false,
      async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        calledMethods.push(method);
        if (method === 'checkGateAndCredits') {
          return {
            email: 'ultra@example.com',
            creditsBalance: 6,
            url: 'https://flow.google.com/project/p-trusted',
            activeModelId: 'veo_3_1_lite_low_priority',
          } as T;
        }
        if (method === 'probeAndApplyModel') {
          return {
            activeModelId: 'veo_3_1_lite_low_priority',
            activeModelLabel: 'Veo 3.1 - Lite [Lower Priority]',
            activeModelCost: 0,
          } as T;
        }
        if (method === 'configureGenerationSettings') {
          return { ok: true, appliedDurationSec: 8, hasDurationControl: true } as T;
        }
        if (method === 'prepareFrameSlot') {
          return { mounted: true, reused: false } as T;
        }
        if (method === 'fillPromptAndSubmit') {
          expect(params?.['deferClick']).toBe(true);
          return {
            ok: true,
            deferClickReady: true,
            submitRect: { cx: 940, cy: 1004, width: 32, height: 32 },
            baselineTokens: [],
            baselineVideoTileCount: 0,
            baselineContainerCount: 1,
            baselineErrorTileCount: 0,
            baselineErrorSignatures: [],
            baselineErrorTexts: [],
            baselineAlertTexts: [],
          } as T;
        }
        if (method === 'verifySubmitOutcome') {
          verifyCalls += 1;
          expect(params?.['allowRetry']).toBe(false);
          return { ok: false, needsRetryClick: true, submitRect: { cx: 942, cy: 950 } } as T;
        }
        throw new Error(`Unexpected method: ${method}`);
      },
    };

    const fakeCluster = {
      isSupported: () => true,
      ensure: async () => fakeHandle,
      invalidateTabsCache: () => undefined,
      reloadTab: async () => undefined,
    } as unknown as TabWorkerCluster;

    const fakeTransport = {
      sendCommand: async (_cid: string, command: string, payload?: Record<string, unknown>) => {
        if (command === 'cdp.send') {
          if (payload?.['method'] === 'Runtime.evaluate') return { result: { result: { value: true } } };
          cdpCommands.push({
            method: String(payload?.['method'] ?? ''),
            params: (payload?.['params'] ?? {}) as Record<string, unknown>,
          });
        }
        return {};
      },
      on: () => undefined,
      off: () => undefined,
      onCdpEvent: () => () => undefined,
      waitForDownloadComplete: async () => ({ filename: '' }),
    };

    const driver = new FlowAutomationDriver(fakeTransport as never, {
      tabWorkerCluster: fakeCluster,
    });

    const res = await driver.generate({
      clientId: 'cli-trusted',
      tabId: 88,
      projectId: 'proj-t',
      segmentId: 'seg-t',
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
      renderedPrompt: 'Test prompt',
      segmentText: 'Test',
      startAssetPath: null,
      endAssetPath: null,
      downloadFilename: 'trusted.mp4',
    });

    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('FLOW_SUBMIT_NOT_ACCEPTED');
    expect(verifyCalls).toBe(1);
    expect(res.alreadySubmitted).toBe(true);
    const mouseEvents = cdpCommands.filter((c) => c.method === 'Input.dispatchMouseEvent');
    expect(mouseEvents.map((e) => e.params?.['type'])).toEqual([
      'mouseMoved',
      'mouseMoved',
      'mousePressed',
      'mouseReleased',
    ]);
    expect(mouseEvents[2]?.params).toMatchObject({ x: 940, y: 1004, button: 'left', clickCount: 1 });
  });

  it('studio--flow prepareFrameSlot reuses icon-prefixed hash assets from picker with 0 duplicate uploads and handles chip-to-picker replacement', async () => {
    let slotCleared = false;
    let pickerOpen = false;
    let mountedSrc: string | null = null;
    const oldChipBtn = makeDomNode({
      tagName: 'BUTTON',
      className: 'chip-container',
      textContent: '',
      onClick: () => {
        // Simulates clicking an occupied chip whose remove button wasn't visible yet -> opens asset picker directly
        pickerOpen = true;
      },
    });
    const emptyChipBtn = makeDomNode({
      tagName: 'BUTTON',
      className: 'empty-chip',
      onClick: () => {
        pickerOpen = true;
      },
    });
    const pickerOption = makeDomNode({
      tagName: 'BUTTON',
      className: 'asset-item',
      role: 'option',
      textContent: 'favoritemore_vertimage7885c1e80e01d0e851906cf2.png',
      querySelector: (sel: string) =>
        sel.includes('img')
          ? {
              currentSrc: 'https://flow.google.com/asb/ANqvLOZyHashTile=s512',
              getAttribute: (name: string) =>
                name === 'src'
                  ? 'https://flow.google.com/asb/ANqvLOZyHashTile=s512'
                  : name === 'alt'
                    ? '7885c1e80e01d0e851906cf2.png'
                    : null,
            }
          : null,
      onClick: () => {
        slotCleared = false;
        mountedSrc = 'https://flow.google.com/asb/AEOJRHckMounted=s512';
      },
    });
    const pickerPane = makeDomNode({
      tagName: 'DIV',
      className: 'cdk-overlay-pane',
      querySelector: (sel: string) => {
        if (sel.includes('flow-add-menu-popover-content') || sel.includes('flow-add-menu-asset-list')) {
          return pickerPane;
        }
        return null;
      },
      querySelectorAll: (sel: string) => (sel.includes('asset-item') ? [pickerOption] : []),
    });
    const slotEl = makeDomNode({
      tagName: 'DIV',
      className: 'frame-trigger',
      querySelector: (sel: string) => {
        if (sel.includes('empty-chip')) return slotCleared ? emptyChipBtn : null;
        if (sel === 'img') {
          if (mountedSrc) {
            return { currentSrc: mountedSrc, getAttribute: () => mountedSrc };
          }
          return !slotCleared ? { currentSrc: 'https://flow.google.com/asb/OTHER', getAttribute: () => null } : null;
        }
        return null;
      },
      querySelectorAll: (sel: string) => (sel === 'button' ? [slotCleared ? emptyChipBtn : oldChipBtn] : []),
    });

    const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
      location: {
        href: 'https://flow.google.com/project/p-asset-reuse',
        origin: 'https://flow.google.com',
        pathname: '/project/p-asset-reuse',
      },
      document: {
        title: 'Google Flow',
        body: { innerText: 'Flow', childNodes: [], querySelectorAll: () => [] },
        querySelector: () => null,
        querySelectorAll: (sel: string) => {
          if (sel.includes('.frame-trigger')) return [slotEl];
          if (sel === '.cdk-overlay-pane') return pickerOpen ? [pickerPane] : [];
          return [];
        },
      },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });

    const prep = (await worker.call('prepareFrameSlot', {
      frameRole: 'first',
      fileName: '7885c1e80e01d0e851906cf2.png',
    })) as { mounted: boolean; reused: boolean; src?: string | null };

    expect(prep.mounted).toBe(true);
    expect(prep.reused).toBe(true);
    expect(prep.src).toBe('https://flow.google.com/asb/AEOJRHckMounted=s512');
  });

  it('scanVideoTiles parses compact Flow percentage prefixes like play_circle48%视频... without false-triggering completed video prompts', async () => {
    const activeTile = makeDomNode({
      tagName: 'FLOW-VIDEO-TILE',
      attrs: { 'data-tile-id': 'tile-pct-48' },
      textContent: 'play_circle48%视频不要穿帮，画面自然流畅',
      querySelectorAll: () => [],
    });
    const videoEl = {
      currentSrc: 'https://flow-content.google/video/done_100pct.mp4',
      getAttribute: (n: string) => (n === 'src' ? 'https://flow-content.google/video/done_100pct.mp4' : null),
      querySelectorAll: () => [],
    };
    const completedTileWith100PctInPrompt = makeDomNode({
      tagName: 'FLOW-VIDEO-TILE',
      attrs: { 'data-tile-id': 'tile-pct-100-done' },
      textContent: 'play_circlefavoritemore_vert视频不要穿帮，保证100%自然清晰朗读全部台词',
      querySelectorAll: (sel: string) => (sel === 'video' ? [videoEl] : []),
    });

    const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
      location: {
        href: 'https://flow.google.com/project/p-pct-parse',
        origin: 'https://flow.google.com',
        pathname: '/project/p-pct-parse',
      },
      document: {
        title: 'Google Flow',
        body: { innerText: 'Flow', childNodes: [], querySelectorAll: () => [] },
        querySelector: () => null,
        querySelectorAll: (sel: string) => {
          if (sel.includes('flow-video-tile')) return [activeTile, completedTileWith100PctInPrompt];
          return [];
        },
      },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });

    const scan = (await worker.call('scanVideoTiles', { maxTiles: 10, scrollTop: false })) as {
      tiles: Array<{ index: number; hasProgress: boolean; progressPercent: number | null; videoSrc: string | null }>;
    };
    expect(scan.tiles).toHaveLength(2);
    expect(scan.tiles[0]?.hasProgress).toBe(true);
    expect(scan.tiles[0]?.progressPercent).toBe(48);
    expect(scan.tiles[1]?.hasProgress).toBe(false);
    expect(scan.tiles[1]?.videoSrc).toBe('https://flow-content.google/video/done_100pct.mp4');
  });

  it('ignores transient flow_alert_sphere badge for requireZeroCredits (0-credit Ultra) while still blocking on explicit credit button', async () => {
    let overlayOpen = false;
    let editorText = '';
    let submitted = false;
    let showAlertSphere = true;
    let showExplicitCreditBtn = false;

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
        submitted = true;
        editorText = '';
      },
    });
    const alertSphereImg = makeDomNode({
      tagName: 'IMG',
      attrs: { src: 'https://labs.google/assets/flow_alert_sphere.png' },
    });
    const explicitCreditBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'Insufficient credits' },
    });

    const modelBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': '选择模型系列' },
      textContent: 'Veo 3.1 - Lite [Lower Priority]',
    });
    const costSpan = makeDomNode({
      tagName: 'SPAN',
      textContent: '0 credits',
    });
    const overlay = makeDomNode({ tagName: 'DIV', className: 'settings-content-overlay' });
    overlay.querySelector = (sel: string) =>
      sel.includes('选择模型系列') || sel.includes('model-select-trigger-content') ? modelBtn : null;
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
        href: 'https://flow.google.com/project/p-zero-alert',
        origin: 'https://flow.google.com',
        pathname: '/project/p-zero-alert',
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
          if (sel.includes('flow_alert_sphere')) return showAlertSphere ? [alertSphereImg] : [];
          if (sel.includes('insufficient credits')) return showExplicitCreditBtn ? [explicitCreditBtn] : [];
          if (sel.includes('flow-video-tile') && submitted) {
            return [
              makeDomNode({
                tagName: 'FLOW-VIDEO-TILE',
                attrs: { 'data-tile-id': 'tile-new-1' },
                textContent: 'play_circle1%',
                querySelectorAll: () => [],
              }),
            ];
          }
          return [];
        },
        dispatchEvent: (ev: { type?: string; key?: string }) => {
          if (ev?.type === 'keydown' && ev?.key === 'Escape') overlayOpen = false;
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

    // 1. 0-credit task succeeds even when img[src*="flow_alert_sphere"] is visible
    const zeroRes = (await worker.call('fillPromptAndSubmit', {
      prompt: 'Zero credit submit test',
      expectedModelId: 'veo_3_1_lite_low_priority',
      strictModelLock: true,
      requireZeroCredits: true,
      waitReadyMs: 1000,
    })) as { ok: boolean; submitConfirmed?: boolean; insufficientCredits?: boolean };
    expect(zeroRes.ok).toBe(true);
    expect(zeroRes.submitConfirmed).toBe(true);
    expect(zeroRes.insufficientCredits).not.toBe(true);

    // 2. When explicit insufficient-credits button is visible, even 0-credit stops safely
    submitted = false;
    showExplicitCreditBtn = true;
    const explicitRes = (await worker.call('fillPromptAndSubmit', {
      prompt: 'Zero credit blocked by explicit button',
      expectedModelId: 'veo_3_1_lite_low_priority',
      strictModelLock: true,
      requireZeroCredits: true,
      waitReadyMs: 150,
    })) as { ok: boolean; insufficientCredits?: boolean };
    expect(explicitRes.ok).toBe(false);
    expect(explicitRes.insufficientCredits).toBe(true);

    // 3. Paid task (requireZeroCredits: false) respects flow_alert_sphere as insufficient credits
    showExplicitCreditBtn = false;
    showAlertSphere = true;
    const paidRes = (await worker.call('fillPromptAndSubmit', {
      prompt: 'Paid blocked by alert sphere',
      expectedModelId: 'veo_3_1_lite_low_priority',
      strictModelLock: false,
      requireZeroCredits: false,
      waitReadyMs: 150,
    })) as { ok: boolean; insufficientCredits?: boolean };
    expect(paidRes.ok).toBe(false);
    expect(paidRes.insufficientCredits).toBe(true);
  });

  it('studio--flow detects progress/ready on recycled virtualized grid DOM nodes (35 tiles) and reads original prompts via reuse-button', async () => {
    let editorText = '';
    let removedChipClicks = 0;
    const promptsByIndex: Record<number, string> = {
      0: '视频不要穿帮：“မွေးရပ်မြေနဲ့ ဝေးကွာနေရသူ”',
      1: '视频不要穿帮：“အို သခင်ဘုရား၊ အရာအားလုံးကို”',
      2: '视频不要穿帮：“အို သခင်ဘုရား၊ တိုင်းတစ်ပါးမှာ”',
    };

    const editor = makeDomNode({
      tagName: 'DIV',
      className: 'ProseMirror',
      attrs: { contenteditable: 'true' },
      textContent: '',
    });
    Object.defineProperty(editor, 'textContent', {
      get: () => editorText,
      set: (v: string) => {
        editorText = String(v ?? '');
      },
    });
    editor.replaceChildren = (...nodes: Array<{ textContent?: string }>) => {
      editorText = nodes.map((n) => String(n?.textContent ?? '')).join('');
    };

    const submitBtn = makeDomNode({
      tagName: 'BUTTON',
      className: 'generate-icon-button',
    });
    submitBtn.getBoundingClientRect = () => ({ left: 866, top: 727, width: 32, height: 32, right: 898, bottom: 759 });

    const chipCloseBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': '移除' },
      textContent: 'close',
      onClick: () => {
        removedChipClicks += 1;
      },
    });

    // Simulate a full 35-tile virtualized grid where slot-0 DOM node is RECYCLED in-place
    let recycledState: 'baseline' | 'generating' | 'ready' = 'baseline';
    const tile0Video = makeDomNode({
      tagName: 'VIDEO',
      attrs: { src: 'https://flow.google.com/asb/OLD_BASE_0=mm,22,15' },
    });
    const tile0 = makeDomNode({
      tagName: 'FLOW-VIDEO-TILE',
      textContent: 'play_circlePerson speaking Burmese in studio',
      querySelectorAll: (sel: string) => {
        if (sel === 'video') {
          if (recycledState === 'generating') return [];
          const nextSrc =
            recycledState === 'ready'
              ? 'https://flow.google.com/asb/NEW_GEN_0=mm,22,15'
              : 'https://flow.google.com/asb/OLD_BASE_0=mm,22,15';
          (tile0Video as unknown as { currentSrc: string; src: string }).currentSrc = nextSrc;
          (tile0Video as unknown as { currentSrc: string; src: string }).src = nextSrc;
          return [tile0Video];
        }
        return [];
      },
    });
    Object.defineProperty(tile0, 'innerText', {
      get: () => (recycledState === 'generating' ? 'play_circle12%视频不要穿帮' : 'play_circlePerson speaking Burmese in studio'),
    });
    Object.defineProperty(tile0, 'textContent', {
      get: () => (recycledState === 'generating' ? 'play_circle12%视频不要穿帮' : 'play_circlePerson speaking Burmese in studio'),
    });

    const otherTiles = Array.from({ length: 34 }, (_, idx) => {
      const i = idx + 1;
      const vid = makeDomNode({
        tagName: 'VIDEO',
        attrs: { src: `https://flow.google.com/asb/OLD_BASE_${i}=mm,22,15` },
      });
      (vid as unknown as { currentSrc: string }).currentSrc = `https://flow.google.com/asb/OLD_BASE_${i}=mm,22,15`;
      return makeDomNode({
        tagName: 'FLOW-VIDEO-TILE',
        textContent: `play_circleClip ${i}`,
        querySelectorAll: (sel: string) => (sel === 'video' ? [vid] : []),
      });
    });
    const allVideoTiles = [tile0, ...otherTiles];

    // Attach reuse buttons on top 3 containers
    allVideoTiles.forEach((vt, idx) => {
      const reuseBtn = makeDomNode({
        tagName: 'BUTTON',
        className: 'reuse-button',
        attrs: { 'aria-label': '重复使用提示' },
        onClick: () => {
          editorText = promptsByIndex[idx] ?? '';
        },
      });
      const container = makeDomNode({
        tagName: 'FLOW-GRID-TILE-CONTAINER',
        attrs: { 'aria-label': 'Person speaking Burmese in studio' },
        querySelector: (sel: string) => (sel.includes('reuse-button') ? reuseBtn : null),
      });
      vt.closest = (sel: string) => (sel === 'flow-grid-tile-container' ? container : null);
    });

    const containers = Array.from({ length: 37 }, () => makeDomNode({ tagName: 'FLOW-GRID-TILE-CONTAINER' }));

    const worker = await compileAndRunWorker('extension/workers/studio--flow.ts', {
      innerHeight: 866,
      location: {
        href: 'https://flow.google.com/project/p-virtual',
        origin: 'https://flow.google.com',
        pathname: '/project/p-virtual',
      },
      document: {
        title: 'Google Flow',
        body: { innerText: 'Google Flow', childNodes: [], dispatchEvent: () => true },
        createElement: () => ({ textContent: '' }),
        execCommand: (cmd: string, _ui?: boolean, val?: string) => {
          if (cmd === 'insertText') {
            editorText = String(val ?? '');
            return true;
          }
          if (cmd === 'delete') {
            editorText = '';
            return true;
          }
          return true;
        },
        querySelector: (sel: string) => {
          if (sel.includes('ProseMirror')) return editor;
          if (sel.includes('generate-icon-button')) return submitBtn;
          return null;
        },
        querySelectorAll: (sel: string) => {
          if (sel === 'flow-video-tile') return allVideoTiles;
          if (sel === 'flow-grid-tile-container') return containers;
          if (sel.includes('flow-ingredient-bar button')) return [chipCloseBtn];
          return [];
        },
        elementFromPoint: () => submitBtn,
        dispatchEvent: () => true,
      },
      MouseEvent: class {},
      PointerEvent: class {},
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });

    // 1. Snapshot baseline at 35 video tiles / 37 containers
    const prep = (await worker.call('fillPromptAndSubmit', {
      prompt: 'Test virtualized prompt',
      deferClick: true,
    })) as { ok: boolean; viewportHeight?: number; baselineTokens?: string[] };
    expect(prep.ok).toBe(true);
    expect(prep.viewportHeight).toBe(866);

    // 2. Angular recycles tile0 DOM node in-place to show 12% progress (containerCount stays 37, videoTileCount stays 35!)
    recycledState = 'generating';
    const verified = (await worker.call('verifySubmitOutcome', { waitMs: 120 })) as {
      ok: boolean;
      submitConfirmed?: boolean;
    };
    expect(verified.ok).toBe(true);
    expect(verified.submitConfirmed).toBe(true);

    const pollProgress = (await worker.call('pollGenerationStatus', {
      baselineTokens: prep.baselineTokens ?? [],
      baselineVideoTileCount: 35,
      baselineContainerCount: 37,
      baselineErrorTileCount: 0,
    })) as { state: string; tile?: { progressPercent: number | null } };
    expect(pollProgress.state).toBe('in_progress');
    expect(pollProgress.tile?.progressPercent).toBe(12);

    // 3. Same recycled tile0 finishes with new /asb/NEW_GEN_0 URL -> pollGenerationStatus returns ready!
    recycledState = 'ready';
    const pollReady = (await worker.call('pollGenerationStatus', {
      baselineTokens: prep.baselineTokens ?? [],
      baselineVideoTileCount: 35,
      baselineContainerCount: 37,
      baselineErrorTileCount: 0,
    })) as { state: string; tile?: { asbToken: string | null } };
    expect(pollReady.state).toBe('ready');
    expect(pollReady.tile?.asbToken).toBe('asb:NEW_GEN_0');

    // 4. readTileOriginalPrompts reads exact Burmese prompts for tiles 0, 1, 2 and cleans up editor + chips
    editorText = '';
    const readback = (await worker.call('readTileOriginalPrompts', {
      indices: [0, 1, 2],
      waitMs: 500,
    })) as { ok: boolean; items: Array<{ index: number; originalPrompt: string | null }> };
    expect(readback.ok).toBe(true);
    expect(readback.items).toHaveLength(3);
    expect(readback.items[0]?.originalPrompt).toContain('မွေးရပ်မြေနဲ့');
    expect(readback.items[1]?.originalPrompt).toContain('အရာအားလုံးကို');
    expect(readback.items[2]?.originalPrompt).toContain('တိုင်းတစ်ပါးမှာ');
    expect(editorText).toBe('');
    expect(removedChipClicks).toBeGreaterThanOrEqual(1);
  });
});
