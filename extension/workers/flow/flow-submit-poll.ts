/**
 * Google Flow prompt submit, trusted-click verification, video tile scanning,
 * hover lazy-mount readback & generation status polling.
 * CRITICAL: Zero `document`/`window`/`MutationObserver`/`setInterval` at top-level evaluation.
 */
import {
  clickElementWithPointer,
  closestSelSafe,
  fastYield,
  isDisabledButton,
  isVisibleElement,
  queryAllSafe,
  queryFirstSafe,
  waitForCondition,
} from '../shared/dom-runtime.js';
import { stripLegalFooterText } from '../shared/safety-gate.js';
import {
  extractAsbToken,
  normalizeFileStem,
  resolveUrl,
} from './flow-frame-assets.js';
import { detectGateError, dismissFlowBenignPopups, isProjectSubpage } from './flow-gate-account.js';
import {
  closeSettingsOverlayAndWait,
  verifyLiveModelAndCostBeforeSubmit,
} from './flow-settings-model.js';

export interface ScannedVideoTile {
  index: number;
  tileId: string | null;
  asbToken: string | null;
  mediaId: string | null;
  assetId: string | null;
  imgSrc: string | null;
  videoSrc: string | null;
  durationSec: number | null;
  promptAria: string;
  hasProgress: boolean;
  progressPercent: number | null;
  hasError: boolean;
  isErrorTile: boolean;
  observedAt: number;
  completedAt: number | null;
  assetSignature: string | null;
}

export interface ErrorTileSnapshotEntry {
  signature: string;
  text: string;
}

export interface PendingTrustedSubmitContext {
  path: string;
  videoTileCount: number;
  baselineTokenSet: Set<string>;
  baselineTopToken: string | null;
  baselinePendingContainerCount: number;
  baselineErrEntries: ErrorTileSnapshotEntry[];
  baselineAlertTexts: string[];
}

export type FlowWorkerErrorCode =
  | 'FLOW_TILE_LOAD_FAILED'
  | 'FLOW_GENERATION_FAILED'
  | 'UNUSUAL_ACTIVITY'
  | 'CAPTCHA_REQUIRED'
  | 'LOGIN_REQUIRED'
  | 'POLICY_VIOLATION'
  | 'CREDITS_EXHAUSTED'
  | 'RATE_LIMITED';

let lastSubmitBaselineDomTiles: { has: (el: Element) => boolean } | null = null;
let lastSubmitBaselineInProgressDomTiles: { has: (el: Element) => boolean } | null = null;
let lastSubmitBaselineTileCount = 0;
let lastSubmitBaselineContainerCount = 0;
let lastSubmitSawInProgress = false;
let pendingTrustedSubmitCtx: PendingTrustedSubmitContext | null = null;

function hasBaselineDomTile(el: Element): boolean {
  return Boolean(lastSubmitBaselineDomTiles && lastSubmitBaselineDomTiles.has(el));
}

function hasBaselineInProgressDomTile(el: Element | undefined): boolean {
  return Boolean(el && lastSubmitBaselineInProgressDomTiles && lastSubmitBaselineInProgressDomTiles.has(el));
}

function countPendingGridContainers(): number {
  const containers = queryAllSafe(document, 'flow-grid-tile-container');
  let count = 0;
  for (const container of containers.slice(0, 12)) {
    if (queryFirstSafe(container, 'flow-error-tile')) continue;
    const hasBar = Boolean(
      queryFirstSafe(
        container,
        '[role="progressbar"], mat-spinner, mat-progress-bar, mat-progress-spinner',
      ),
    );
    if (hasBar) {
      count += 1;
      continue;
    }
    const text = String(container.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 48);
    if (
      !queryFirstSafe(container, 'video, img') &&
      /(?:^|[^\d])\d{1,2}\s*%|generating|queued|queue|creating|生成中|排队|排隊|생성\s*중|대기\s*중/i.test(
        text,
      )
    ) {
      count += 1;
    }
  }
  return count;
}

export function resolveScrollViewport(): Element | null {
  const selectors = [
    'flow-project-page .cdk-virtual-scrollable',
    '.cdk-virtual-scrollable',
    'flow-project-page cdk-virtual-scroll-viewport',
    'cdk-virtual-scroll-viewport',
    'main',
  ];
  let fallback: Element | null = null;
  for (const sel of selectors) {
    const els = Array.from(document.querySelectorAll(sel) || []);
    if (els.length === 0) {
      const single = document.querySelector(sel);
      if (single) els.push(single);
    }
    for (const el of els) {
      if (!el) continue;
      if (!fallback) fallback = el;
      if (
        typeof el.scrollHeight === 'number' &&
        typeof el.clientHeight === 'number' &&
        el.scrollHeight > el.clientHeight
      ) {
        return el;
      }
    }
  }
  const hasOverflowScroll = (el: Element): boolean => {
    if (typeof getComputedStyle !== 'function') return true;
    try {
      return /(?:auto|scroll|overlay)/.test(getComputedStyle(el).overflowY);
    } catch {
      return true;
    }
  };
  const tile = document.querySelector('flow-grid-tile-container, flow-video-tile');
  let cur = tile?.parentElement || null;
  while (cur) {
    if (
      typeof cur.scrollHeight === 'number' &&
      typeof cur.clientHeight === 'number' &&
      cur.scrollHeight > cur.clientHeight + 20 &&
      cur.clientHeight > 100 &&
      hasOverflowScroll(cur)
    ) {
      return cur;
    }
    cur = cur.parentElement;
  }
  if (typeof document.querySelectorAll === 'function') {
    for (const el of Array.from(document.querySelectorAll('div, section, main') || [])) {
      if (
        el &&
        typeof el.scrollHeight === 'number' &&
        typeof el.clientHeight === 'number' &&
        el.scrollHeight > el.clientHeight + 20 &&
        el.clientHeight > 100 &&
        hasOverflowScroll(el)
      ) {
        return el;
      }
    }
  }
  return fallback;
}

export function extractVideoTileInfo(tile: Element, index: number): ScannedVideoTile {
  const observedAt = Date.now();
  const outerContainer = tile.closest('flow-grid-tile-container');
  const scopeEls = outerContainer ? [tile, outerContainer] : [tile];

  const collectAttrValues = (attrNames: readonly string[]): string[] => {
    const vals: string[] = [];
    for (const scopeEl of scopeEls) {
      for (const attr of attrNames) {
        const direct = scopeEl.getAttribute?.(attr);
        if (direct && direct.trim()) vals.push(direct.trim());
        for (const child of queryAllSafe(scopeEl, `[${attr}]`)) {
          const v = child.getAttribute?.(attr);
          if (v && v.trim()) vals.push(v.trim());
        }
      }
    }
    return vals;
  };

  const tileIds = collectAttrValues(['data-tile-id']);
  const closestTid = tile.closest?.('[data-tile-id]')?.getAttribute?.('data-tile-id') || '';
  if (closestTid.trim()) tileIds.push(closestTid.trim());
  const tileId = tileIds[0] || null;

  const mediaIds = collectAttrValues(['data-media-id']);
  const assetIds = collectAttrValues(['data-asset-id', 'data-ingredient-id']);
  const assetId = assetIds[0] || null;

  let imgSrc: string | null = null;
  for (const scopeEl of scopeEls) {
    for (const im of queryAllSafe(scopeEl, 'img') as HTMLImageElement[]) {
      const resolved = resolveUrl(im.currentSrc || im.getAttribute?.('src') || im.src || '');
      if (resolved.startsWith('https://')) {
        imgSrc = resolved;
        break;
      }
    }
    if (imgSrc) break;
  }

  const vids: HTMLVideoElement[] = [];
  for (const scopeEl of scopeEls) {
    for (const v of queryAllSafe(scopeEl, 'video') as HTMLVideoElement[]) {
      vids.push(v);
    }
  }
  const rawVideoUrls: Array<{ url: string; video: HTMLVideoElement }> = [];
  for (const v of vids) {
    const vsrc = v.currentSrc || v.getAttribute?.('src') || '';
    if (vsrc) rawVideoUrls.push({ url: vsrc, video: v });
    for (const s of queryAllSafe(v, 'source')) {
      const ssrc = s.getAttribute?.('src') || (s as HTMLSourceElement).src || '';
      if (ssrc) rawVideoUrls.push({ url: ssrc, video: v });
    }
  }
  let videoSrc: string | null = null;
  let matchedVideo: HTMLVideoElement | null = vids[0] || null;
  for (const entry of rawVideoUrls) {
    const resolved = resolveUrl(entry.url);
    if (resolved.startsWith('https://')) {
      videoSrc = resolved;
      matchedVideo = entry.video;
      break;
    }
  }

  const extractMediaIdFromUrl = (raw: string | null): string | null => {
    if (!raw) return null;
    try {
      const u = new URL(raw);
      const qp =
        u.searchParams.get('mediaId') ||
        u.searchParams.get('media_id') ||
        u.searchParams.get('id') ||
        u.searchParams.get('name');
      if (qp && qp.trim() && !qp.includes('/')) return qp.trim();
      const vm = /(?:^|\/)(?:video|media)\/([a-zA-Z0-9_-]{6,})(?:[/?#]|$)/i.exec(u.pathname);
      if (vm?.[1]) return vm[1];
    } catch {
      // ignore invalid url
    }
    return null;
  };

  const mediaId =
    mediaIds[0] ||
    extractMediaIdFromUrl(videoSrc) ||
    extractMediaIdFromUrl(imgSrc) ||
    null;

  const durationSec =
    matchedVideo && Number.isFinite(matchedVideo.duration) ? matchedVideo.duration : null;
  const asbToken = extractAsbToken(videoSrc) ?? extractAsbToken(imgSrc);

  const frameHintAttr =
    collectAttrValues(['data-start-frame', 'data-end-frame', 'data-frame-stem'])[0] || '';
  const distinctAssetId = assetId && assetId !== mediaId ? assetId : null;
  const assetSignature =
    (frameHintAttr ? `frame:${normalizeFileStem(frameHintAttr)}` : null) ||
    (distinctAssetId ? `asset:${distinctAssetId}` : null) ||
    null;

  const text = String((tile as HTMLElement).innerText || tile.textContent || '')
    .replace(/\s+/g, ' ')
    .trim();
  const headText = text.slice(0, 48);
  const hasProgressbarEl = Boolean(
    queryFirstSafe(
      tile,
      '[role="progressbar"], mat-spinner, mat-progress-bar, mat-progress-spinner',
    ),
  );
  const headPctMatch = headText.match(/(?:^|[^\d])(\d{1,2})\s*%/);
  const fullPctMatch = hasProgressbarEl ? text.match(/(?:^|[^\d])(\d{1,3})\s*%/) : null;
  const hasProgress =
    Boolean(headPctMatch && !videoSrc) ||
    /(?:generating|queued|queue|creating|生成中|排队|排隊|생성\s*중|대기\s*중|대기열|처리\s*중)/i.test(
      headText,
    ) ||
    hasProgressbarEl;
  let progressPercent: number | null = null;
  if (hasProgress) {
    const pctMatch = headPctMatch ?? fullPctMatch ?? text.match(/(?:^|[^\d])(\d{1,2})\s*%/);
    const rawAriaPct = queryFirstSafe(tile, '[role="progressbar"]')?.getAttribute?.('aria-valuenow');
    const rawPctStr = pctMatch?.[1] ?? rawAriaPct ?? '';
    if (rawPctStr) {
      const parsedPct = Number.parseInt(String(rawPctStr), 10);
      if (Number.isFinite(parsedPct) && parsedPct >= 1 && parsedPct <= 99) {
        progressPercent = parsedPct;
      }
    }
  }
  const hasError =
    /policy\s+violation|violat(?:es|ed)|unable\s+to\s+generate|unable\s+to\s+load\s+video|failed\s+to\s+load\s+video|something\s+went\s+wrong|generation\s+failed|insufficient\s+credits|not\s+enough\s+credits|failed|error|無法載入影片|无法加载视频|视频加载失败|影片載入失敗|违反.*政策|違反.*政策|無法生成|无法生成|生成失败|生成失敗|积分不足|點數不足|点数不足|失败|失敗|정책\s*위반|생성할\s*수\s*없|불러올\s*수\s*없|문제가\s*발생|생성\s*실패|크레딧이\s*부족|오류|실패/i.test(
      text,
    );
  const isErrorTile = Boolean(queryFirstSafe(tile, 'flow-error-tile'));
  const completedAt =
    !hasProgress &&
    !hasError &&
    !isErrorTile &&
    Boolean(videoSrc || imgSrc || asbToken || tileId || mediaId)
      ? observedAt
      : null;

  const genericAriaPattern =
    /^(?:favorite|reuse prompt|more options|retry|delete|play|收藏|重复使用提示|重複使用提示|更多选项|更多選項|重试|重試|删除|刪除|播放)$/i;
  const outerAria = String(outerContainer?.getAttribute?.('aria-label') || '').trim();
  let promptAria = outerAria && !genericAriaPattern.test(outerAria) ? outerAria : '';
  if (!promptAria) {
    const promptBtn = queryAllSafe(tile, 'button[aria-label], [role="button"][aria-label]').find(
      (b) => {
        const al = String(b.getAttribute?.('aria-label') || '').trim();
        return al && !genericAriaPattern.test(al);
      },
    );
    promptAria = String(promptBtn?.getAttribute?.('aria-label') || '').trim();
  }

  return {
    index,
    tileId,
    asbToken,
    mediaId,
    assetId,
    imgSrc,
    videoSrc,
    durationSec,
    promptAria,
    hasProgress,
    progressPercent,
    hasError,
    isErrorTile,
    observedAt,
    completedAt,
    assetSignature,
  };
}

export function scanVideoTiles(params?: { maxTiles?: number; scrollTop?: boolean }): {
  url: string;
  errorTileCount: number;
  gateError: boolean;
  tiles: ScannedVideoTile[];
} {
  let gateError = false;
  try {
    detectGateError();
  } catch {
    gateError = true;
  }

  if (params?.scrollTop === true) {
    const scroller = resolveScrollViewport();
    if (
      scroller &&
      'scrollTop' in scroller &&
      typeof (scroller as HTMLElement).scrollTop === 'number'
    ) {
      (scroller as HTMLElement).scrollTop = 0;
    }
  }

  const limit =
    typeof params?.maxTiles === 'number' &&
    Number.isFinite(params.maxTiles) &&
    params.maxTiles > 0
      ? Math.floor(params.maxTiles)
      : 36;
  const allTiles = Array.from(document.querySelectorAll('flow-video-tile')).slice(0, limit);
  const tiles = allTiles.map((tile, index) => extractVideoTileInfo(tile, index));
  const errorTileCount = document.querySelectorAll('flow-error-tile').length;

  return {
    url: String(location.href || ''),
    errorTileCount,
    gateError,
    tiles,
  };
}

export async function hoverTileAndRead(params: {
  tileId?: string | null;
  asbToken?: string | null;
  index?: number;
  waitMs?: number;
}): Promise<{
  found: boolean;
  tileId: string | null;
  asbToken: string | null;
  mediaId: string | null;
  assetId: string | null;
  imgSrc: string | null;
  videoSrc: string | null;
  durationSec: number | null;
  promptAria: string;
  hasProgress: boolean;
  progressPercent: number | null;
  hasError: boolean;
  observedAt: number;
  completedAt: number | null;
  assetSignature: string | null;
}> {
  const allTiles = Array.from(document.querySelectorAll('flow-video-tile'));
  const requestedTileId =
    typeof params?.tileId === 'string' && params.tileId.trim() ? params.tileId.trim() : null;
  const requestedAsbToken =
    typeof params?.asbToken === 'string' && params.asbToken.trim() ? params.asbToken.trim() : null;

  let targetIndex = -1;
  if (requestedTileId) {
    targetIndex = allTiles.findIndex((tile, idx) => {
      const info = extractVideoTileInfo(tile, idx);
      return info.tileId === requestedTileId;
    });
  }
  if (targetIndex < 0 && requestedAsbToken) {
    targetIndex = allTiles.findIndex((tile, idx) => {
      const info = extractVideoTileInfo(tile, idx);
      return info.asbToken === requestedAsbToken;
    });
  }
  if (
    targetIndex < 0 &&
    typeof params?.index === 'number' &&
    Number.isInteger(params.index) &&
    params.index >= 0 &&
    params.index < allTiles.length
  ) {
    targetIndex = params.index;
  }

  const target = targetIndex >= 0 ? allTiles[targetIndex] : undefined;
  if (!target) {
    return {
      found: false,
      tileId: requestedTileId,
      asbToken: requestedAsbToken,
      mediaId: null,
      assetId: null,
      imgSrc: null,
      videoSrc: null,
      durationSec: null,
      promptAria: '',
      hasProgress: false,
      progressPercent: null,
      hasError: false,
      observedAt: Date.now(),
      completedAt: null,
      assetSignature: null,
    };
  }

  try {
    target.scrollIntoView({ block: 'center', inline: 'center' });
  } catch {
    // Ignore if scrollIntoView is unavailable
  }

  const rect =
    typeof target.getBoundingClientRect === 'function'
      ? target.getBoundingClientRect()
      : { left: 100, top: 100, width: 200, height: 200 };
  const cx = Math.max(4, Math.round(rect.left + rect.width / 2));
  const cy = Math.max(4, Math.round(rect.top + rect.height / 2));
  const hoverTargets = Array.from(
    new Set(
      [
        target.closest('flow-grid-tile-container'),
        target.closest('flow-tile-container'),
        target.parentElement,
        target,
        target.querySelector('div.container'),
        target.querySelector('img'),
        target.querySelector('.pre-hover-overlay'),
      ].filter((el): el is Element => Boolean(el)),
    ),
  );
  const winRef = typeof window !== 'undefined' ? window : undefined;
  for (const hoverTarget of hoverTargets) {
    for (const evType of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']) {
      try {
        const Ctor =
          evType.startsWith('pointer') && typeof PointerEvent === 'function'
            ? PointerEvent
            : MouseEvent;
        hoverTarget.dispatchEvent(
          new Ctor(evType, {
            bubbles: evType !== 'pointerenter' && evType !== 'mouseenter',
            cancelable: true,
            clientX: cx,
            clientY: cy,
            view: winRef,
          }),
        );
      } catch {
        // Ignore unsupported event constructors
      }
    }
  }

  const waitMs =
    typeof params?.waitMs === 'number' && Number.isFinite(params.waitMs) && params.waitMs >= 0
      ? params.waitMs
      : 2000;

  if (waitMs > 0) {
    await waitForCondition(() => {
      const current = extractVideoTileInfo(target, targetIndex);
      return current.videoSrc ? current : null;
    }, waitMs);
  }

  let info = extractVideoTileInfo(target, targetIndex);
  if (info.videoSrc && (info.durationSec === null || info.durationSec <= 0)) {
    await waitForCondition(() => {
      const current = extractVideoTileInfo(target, targetIndex);
      return current.durationSec !== null && current.durationSec > 0 ? true : null;
    }, 1200);
    info = extractVideoTileInfo(target, targetIndex);
  }

  return {
    found: true,
    tileId: info.tileId,
    asbToken: info.asbToken,
    mediaId: info.mediaId,
    assetId: info.assetId,
    imgSrc: info.imgSrc,
    videoSrc: info.videoSrc,
    durationSec: info.durationSec,
    promptAria: info.promptAria,
    hasProgress: info.hasProgress,
    progressPercent: info.progressPercent,
    hasError: info.hasError,
    observedAt: info.observedAt,
    completedAt: info.completedAt,
    assetSignature: info.assetSignature,
  };
}

function clearPromptEditorForProbe(editor: HTMLElement): void {
  try {
    if (typeof editor.focus === 'function') editor.focus();
  } catch {
    // ignore
  }
  try {
    if (typeof document.execCommand === 'function') {
      document.execCommand('selectAll', false);
      document.execCommand('delete', false);
    }
  } catch {
    // ignore
  }
  if (String(editor.textContent || '').trim().length > 0) {
    try {
      if (typeof editor.replaceChildren === 'function') {
        editor.replaceChildren();
      } else {
        editor.textContent = '';
      }
      if (typeof InputEvent === 'function') {
        editor.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            cancelable: true,
            data: '',
            inputType: 'deleteContentBackward',
          }),
        );
      }
    } catch {
      // ignore
    }
  }
}

function restorePromptEditorText(editor: HTMLElement, text: string): void {
  clearPromptEditorForProbe(editor);
  if (!text) return;
  let inserted = false;
  try {
    if (typeof document.execCommand === 'function') {
      inserted = document.execCommand('insertText', false, text);
    }
  } catch {
    inserted = false;
  }
  if (!inserted || String(editor.textContent || '').trim() !== text.trim()) {
    const p = document.createElement('p');
    p.textContent = text;
    if (typeof editor.replaceChildren === 'function') {
      editor.replaceChildren(p);
    } else {
      editor.textContent = text;
    }
    try {
      if (typeof InputEvent === 'function') {
        editor.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            cancelable: true,
            data: text,
            inputType: 'insertText',
          }),
        );
      }
    } catch {
      // ignore
    }
  }
}

export async function readTileOriginalPrompts(params: {
  indices: number[];
  waitMs?: number;
}): Promise<{
  ok: boolean;
  items: Array<{
    index: number;
    tileId: string | null;
    asbToken: string | null;
    mediaId: string | null;
    originalPrompt: string | null;
  }>;
}> {
  const editor =
    (document.querySelector('flow-base-prompt-box .ProseMirror[contenteditable="true"]') as HTMLElement | null) ||
    (document.querySelector('.ProseMirror[contenteditable="true"]') as HTMLElement | null);
  if (!editor) {
    return { ok: false, items: [] };
  }

  const scroller = resolveScrollViewport();
  if (
    scroller &&
    'scrollTop' in scroller &&
    typeof (scroller as HTMLElement).scrollTop === 'number'
  ) {
    (scroller as HTMLElement).scrollTop = 0;
    await fastYield();
  }

  const requestedIndices = Array.from(
    new Set(
      (Array.isArray(params?.indices) ? params.indices : [])
        .filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0),
    ),
  )
    .sort((a, b) => a - b)
    .slice(0, 12);
  if (requestedIndices.length === 0) {
    return { ok: true, items: [] };
  }

  const waitMs =
    typeof params?.waitMs === 'number' && Number.isFinite(params.waitMs) && params.waitMs > 0
      ? Math.min(3000, params.waitMs)
      : 1200;

  const initialEditorText = String(editor.textContent || '');
  const hadInitialChips = queryAllSafe(
    document,
    'flow-base-prompt-box flow-ingredient-bar .frame-trigger img, flow-base-prompt-box flow-ingredient-bar flow-image-ingredient-chip',
  ).length > 0;

  const items: Array<{
    index: number;
    tileId: string | null;
    asbToken: string | null;
    mediaId: string | null;
    originalPrompt: string | null;
  }> = [];

  try {
    const allTiles = Array.from(document.querySelectorAll('flow-video-tile'));
    for (const idx of requestedIndices) {
      const tile = allTiles[idx];
      if (!tile) continue;
      const info = extractVideoTileInfo(tile, idx);
      const scope = tile.closest('flow-grid-tile-container') ?? tile;
      const reuseBtn = queryFirstSafe(
        scope,
        'button.reuse-button, button[aria-label*="重复使用提示"], button[aria-label*="重複使用提示"], button[aria-label*="Reuse prompt" i], button[aria-label*="프롬프트 재사용"]',
      ) as HTMLElement | null;
      if (!reuseBtn) {
        items.push({
          index: idx,
          tileId: info.tileId,
          asbToken: info.asbToken,
          mediaId: info.mediaId,
          originalPrompt: null,
        });
        continue;
      }

      clearPromptEditorForProbe(editor);
      await fastYield();

      try {
        if (typeof reuseBtn.click === 'function') {
          reuseBtn.click();
        } else {
          clickElementWithPointer(reuseBtn);
        }
      } catch {
        // Ignore click errors on detached button
      }

      const loadedPrompt = await waitForCondition<string>(() => {
        const cur = String(editor.textContent || '').trim();
        return cur.length > 0 ? cur : null;
      }, waitMs);

      items.push({
        index: idx,
        tileId: info.tileId,
        asbToken: info.asbToken,
        mediaId: info.mediaId,
        originalPrompt: loadedPrompt ?? null,
      });
    }
  } finally {
    restorePromptEditorText(editor, initialEditorText);
    if (!hadInitialChips) {
      const removeChipBtns = queryAllSafe(
        document,
        'flow-base-prompt-box flow-ingredient-bar button',
      ).filter((b) => {
        const label = `${b.getAttribute?.('aria-label') || ''} ${b.textContent || ''}`;
        return /\b(?:close|remove|clear|delete)\b|移除|删除|清除|关闭/i.test(label);
      });
      for (const btn of removeChipBtns) {
        try {
          (btn as HTMLElement).click?.();
        } catch {
          // ignore
        }
      }
    }
  }

  return { ok: true, items };
}

export function hasExplicitInsufficientCreditsButtonVisible(): boolean {
  const buttons = Array.from(
    document.querySelectorAll(
      'button[aria-label*="点数不足"], button[aria-label*="點數不足"], button[aria-label*="insufficient credits" i]',
    ),
  );
  return buttons.some((el) => isVisibleElement(el));
}

export function hasInsufficientCreditsWarningVisible(): boolean {
  if (hasExplicitInsufficientCreditsButtonVisible()) {
    return true;
  }
  const alerts = Array.from(
    document.querySelectorAll('img[src*="flow_alert_sphere"]'),
  );
  return alerts.some((el) => isVisibleElement(el));
}

export function findSubmitButtonElement(): HTMLButtonElement | null {
  return (
    (document.querySelector(
      'flow-base-prompt-box button.generate-icon-button[type="submit"], button.generate-icon-button:not([type="button"])',
    ) as HTMLButtonElement | null) ||
    (document.querySelector('flow-base-prompt-box button.generate-icon-button') as HTMLButtonElement | null)
  );
}

export function collectCurrentErrorTileEntries(): ErrorTileSnapshotEntry[] {
  const entries: ErrorTileSnapshotEntry[] = [];
  const seenEls = new Set<Element>();

  const errorTiles = queryAllSafe(document, 'flow-error-tile');
  errorTiles.forEach((el, idx) => {
    seenEls.add(el);
    const text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    const tileId =
      el.getAttribute?.('data-tile-id') ||
      el.closest?.('[data-tile-id]')?.getAttribute?.('data-tile-id') ||
      '';
    const rect =
      typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    const box = rect
      ? `${Math.round(rect.left)}:${Math.round(rect.top)}:${Math.round(rect.width)}:${Math.round(rect.height)}`
      : `idx:${idx}`;
    entries.push({
      signature: `${tileId || `idx:${idx}`}|${box}|${text}`,
      text,
    });
  });

  const videoTiles = queryAllSafe(document, 'flow-video-tile');
  videoTiles.forEach((tile, idx) => {
    const nestedErr = queryFirstSafe(tile, 'flow-error-tile');
    if (nestedErr && seenEls.has(nestedErr)) return;
    const info = extractVideoTileInfo(tile, idx);
    if (!info.isErrorTile && !info.hasError) return;
    const rawText = String(tile.textContent || '').replace(/\s+/g, ' ').trim();
    const text = `${info.promptAria ? `${info.promptAria} ` : ''}${rawText}`.trim();
    const rect =
      typeof tile.getBoundingClientRect === 'function' ? tile.getBoundingClientRect() : null;
    const box = rect
      ? `${Math.round(rect.left)}:${Math.round(rect.top)}:${Math.round(rect.width)}:${Math.round(rect.height)}`
      : `vidx:${idx}`;
    entries.push({
      signature: `${info.tileId || `vidx:${idx}`}|${box}|${text}`,
      text,
    });
  });

  return entries;
}

export function collectVisibleAlertTexts(): string[] {
  const alerts = queryAllSafe(
    document,
    'mat-snack-bar-container, .mat-mdc-snack-bar-container, [role="alert"]',
  );
  const out: string[] = [];
  for (const el of alerts) {
    if (!isVisibleElement(el)) continue;
    if (closestSelSafe(el, 'flow-video-tile, flow-error-tile')) continue;
    const txt = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    if (txt) out.push(txt);
  }
  return out;
}

export function findNewlyAppearedEntries<T extends { text: string; signature?: string }>(
  current: ReadonlyArray<T>,
  baselineTextsOrSigs: ReadonlyArray<string>,
  useSignature: boolean,
): T[] {
  const remaining = new Map<string, number>();
  for (const key of baselineTextsOrSigs) {
    const norm = String(key || '').replace(/\s+/g, ' ').trim();
    if (!norm) continue;
    remaining.set(norm, (remaining.get(norm) ?? 0) + 1);
  }
  const newly: T[] = [];
  for (const item of current) {
    const key = (useSignature ? item.signature || item.text : item.text)
      .replace(/\s+/g, ' ')
      .trim();
    const count = remaining.get(key) ?? 0;
    if (count > 0) {
      remaining.set(key, count - 1);
    } else {
      newly.push(item);
    }
  }
  return newly;
}

export async function ensureUnobscuredSubmitButton(
  fallbackBtn: HTMLButtonElement,
): Promise<{
  btn: HTMLButtonElement;
  rect: { cx: number; cy: number; width: number; height: number } | null;
}> {
  await closeSettingsOverlayAndWait(2000);
  let candidate = findSubmitButtonElement() ?? fallbackBtn;
  try {
    if (typeof candidate.scrollIntoView === 'function') {
      candidate.scrollIntoView({ block: 'center', inline: 'center' });
    }
  } catch {
    // Ignore scrollIntoView errors in mocked hosts
  }
  const readCenterRect = (el: HTMLButtonElement) => {
    if (typeof el.getBoundingClientRect !== 'function') return null;
    const r = el.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return null;
    return {
      cx: Math.max(4, Math.round(r.left + r.width / 2)),
      cy: Math.max(4, Math.round(r.top + r.height / 2)),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  };
  let rect = readCenterRect(candidate);
  if (rect && typeof document.elementFromPoint === 'function') {
    try {
      const hit = document.elementFromPoint(rect.cx, rect.cy);
      if (
        hit &&
        hit !== candidate &&
        !(typeof candidate.contains === 'function' && candidate.contains(hit)) &&
        !(typeof hit.contains === 'function' && hit.contains(candidate))
      ) {
        const hitBlocked = Boolean(
          hit.classList?.contains('cdk-overlay-backdrop') ||
            (typeof hit.closest === 'function' &&
              hit.closest('.cdk-overlay-pane, [role="dialog"], mat-dialog-container')),
        );
        if (hitBlocked) {
          await closeSettingsOverlayAndWait(1500);
          await dismissFlowBenignPopups({ closeTransientOverlays: true, maxPasses: 2 });
          candidate = findSubmitButtonElement() ?? candidate;
          try {
            if (typeof candidate.scrollIntoView === 'function') {
              candidate.scrollIntoView({ block: 'center', inline: 'center' });
            }
          } catch {
            // ignore
          }
          rect = readCenterRect(candidate);
        }
      }
    } catch {
      // Ignore elementFromPoint errors in synthetic DOMs
    }
  }
  if (rect && typeof document.elementFromPoint === 'function') {
    const hit = document.elementFromPoint(rect.cx, rect.cy);
    if (!hit || (hit !== candidate && !candidate.contains(hit))) rect = null;
  }
  if (isDisabledButton(candidate) || !isVisibleElement(candidate)) rect = null;
  return { btn: candidate, rect };
}

type SubmitAcceptanceOutcome =
  | { kind: 'insufficient_credits' }
  | { kind: 'modal' }
  | { kind: 'accepted' }
  | { kind: 'verification'; text?: string }
  | { kind: 'error_or_alert'; text: string };

function detectSubmitAcceptanceFromContext(
  ctx: PendingTrustedSubmitContext,
  options?: { ignoreLowCreditBanner?: boolean },
): SubmitAcceptanceOutcome | null {
  if (location.pathname !== ctx.path || isProjectSubpage()) {
    return null;
  }
  const alerts = findNewlyAppearedEntries(
    collectVisibleAlertTexts().map(text => ({ text })), ctx.baselineAlertTexts, false,
  );
  const errors = findNewlyAppearedEntries(
    collectCurrentErrorTileEntries(), ctx.baselineErrEntries.map(e => e.text), false,
  );
  const verificationHit = [...alerts, ...errors].find(
    (e) => classifyFlowErrorTileText(e.text).failoverCode === 'unusual_activity',
  );
  if (verificationHit) {
    return { kind: 'verification', text: verificationHit.text };
  }
  const curContainers = queryAllSafe(document, 'flow-grid-tile-container').length;
  const curDomTiles = queryAllSafe(document, 'flow-video-tile');
  const quickScan = scanVideoTiles({ maxTiles: 16, scrollTop: false });
  const curPendingContainers = countPendingGridContainers();

  // Virtualized Flow grids (35+ rendered tiles) cap container/video-tile counts and
  // recycle row-0 DOM nodes on prepend. Accept when:
  // 1) grid count grew, OR
  // 2) a pending/generating container appeared, OR
  // 3) a non-baseline tile shows progress (even if its DOM node was recycled from a completed tile), OR
  // 4) the previous top baseline tile shifted down and index 0 now holds a new non-baseline tile.
  const hasNewInProgressTile = quickScan.tiles.some((tile) => {
    if (!tile.hasProgress || hasBaselineInProgressDomTile(curDomTiles[tile.index])) return false;
    return ![tile.asbToken, tile.tileId, tile.mediaId].some((t) => t && ctx.baselineTokenSet.has(t));
  });
  const topTile = quickScan.tiles[0];
  const topTileTok = topTile
    ? (topTile.asbToken ?? topTile.tileId ?? topTile.mediaId ?? extractAsbToken(topTile.videoSrc ?? topTile.imgSrc))
    : null;
  const prevTopShiftedDown = Boolean(
    ctx.baselineTopToken &&
      topTile &&
      !topTile.isErrorTile &&
      !topTile.hasError &&
      (!topTileTok || !ctx.baselineTokenSet.has(topTileTok)) &&
      quickScan.tiles.slice(1, 4).some((t) => {
        const tok = t.asbToken ?? t.tileId ?? t.mediaId ?? extractAsbToken(t.videoSrc ?? t.imgSrc);
        return tok === ctx.baselineTopToken;
      }),
  );

  // A transiently disabled button, editor reset or virtualized grid remount without new tile/progress
  // evidence is still insufficient. Do not click again while the outcome is uncertain.
  if (
    curContainers > lastSubmitBaselineContainerCount ||
    curDomTiles.length > ctx.videoTileCount ||
    curPendingContainers > ctx.baselinePendingContainerCount ||
    hasNewInProgressTile ||
    prevTopShiftedDown
  ) {
    if (hasNewInProgressTile || curPendingContainers > ctx.baselinePendingContainerCount) {
      lastSubmitSawInProgress = true;
    }
    return { kind: 'accepted' };
  }

  const creditBlocked = options?.ignoreLowCreditBanner
    ? hasExplicitInsufficientCreditsButtonVisible()
    : hasInsufficientCreditsWarningVisible();
  if (creditBlocked) {
    return { kind: 'insufficient_credits' };
  }
  const postModal = queryFirstSafe(
    document,
    '.flow-model-tos-dialog-panel, flow-upload-consent-dialog, app-onboarding-dialog, #changelog-dialog, flow-change-log-modal',
  );
  if (postModal && isVisibleElement(postModal)) {
    return { kind: 'modal' };
  }
  const actionableAlert = alerts.find((e) => isActionableFlowAlertText(e.text));
  if (errors.length || actionableAlert) {
    return { kind: 'error_or_alert', text: errors[0]?.text || actionableAlert?.text || 'Flow 生成提交失败' };
  }
  return null;
}

export async function fillPromptAndSubmit(params: {
  prompt: string;
  waitReadyMs?: number;
  expectedModelId?: string | null;
  strictModelLock?: boolean;
  requireZeroCredits?: boolean;
  deferClick?: boolean;
}): Promise<{
  ok: boolean;
  url?: string;
  baselineTokens?: string[];
  baselineVideoTileCount?: number;
  baselineContainerCount?: number;
  baselineErrorTileCount?: number;
  baselineErrorSignatures?: string[];
  baselineErrorTexts?: string[];
  baselineAlertTexts?: string[];
  insufficientCredits?: boolean;
  guardBlocked?: boolean;
  guardCode?: 'FLOW_MODEL_LOCK_MISMATCH' | 'FLOW_ZERO_CREDIT_GUARD_BLOCKED';
  deferClickReady?: boolean;
  submitRect?: { cx: number; cy: number; width: number; height: number } | null;
  viewportHeight?: number | null;
  submitConfirmed?: boolean;
  submitNotAccepted?: boolean;
  submitUncertain?: boolean;
  activeModelId?: string | null;
  activeModelLabel?: string | null;
  activeModelCost?: number | null;
  errorCode?: FlowWorkerErrorCode;
  failoverCode?: 'unusual_activity' | 'policy_violation' | 'credits_exhausted' | 'rate_limited' | 'auth_expired';
  error?: string;
}> {
  detectGateError();
  if (queryFirstSafe(document, '[role="dialog"], mat-dialog-container, .cdk-overlay-backdrop.cdk-overlay-backdrop-showing')) {
    await dismissFlowBenignPopups({ closeTransientOverlays: false, maxPasses: 4 });
  }
  const prompt = String(params?.prompt ?? '');
  const editor =
    (document.querySelector('flow-base-prompt-box .ProseMirror[contenteditable="true"]') as HTMLElement | null) ||
    (document.querySelector('.ProseMirror[contenteditable="true"]') as HTMLElement | null);
  if (!editor) {
    return { ok: false, error: 'Flow ProseMirror prompt editor not found' };
  }

  const targetNorm = prompt.normalize('NFC').trim();
  const existingText = String(editor.textContent || '').normalize('NFC').trim();
  if (existingText !== targetNorm) {
    try {
      if (typeof editor.focus === 'function') editor.focus();
    } catch {
      // ignore
    }
    try {
      if (typeof window !== 'undefined' && typeof window.getSelection === 'function') {
        const sel = window.getSelection();
        if (sel && typeof document.createRange === 'function') {
          const range = document.createRange();
          range.selectNodeContents(editor);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    } catch {
      // Selection API unavailable in mocked host
    }

    let inserted = false;
    try {
      if (typeof document.execCommand === 'function') {
        inserted = document.execCommand('insertText', false, prompt);
      }
    } catch {
      inserted = false;
    }

    const afterExec = String(editor.textContent || '').normalize('NFC').trim();
    if (!inserted || afterExec !== targetNorm) {
      const p = document.createElement('p');
      p.textContent = prompt;
      if (typeof editor.replaceChildren === 'function') {
        editor.replaceChildren(p);
      } else {
        editor.textContent = prompt;
      }
      try {
        if (typeof InputEvent === 'function') {
          editor.dispatchEvent(
            new InputEvent('input', {
              bubbles: true,
              cancelable: true,
              data: prompt,
              inputType: 'insertText',
            }),
          );
        }
      } catch {
        // Ignore InputEvent errors in mocked host
      }
    }
  }

  const ignoreLowCreditBanner = Boolean(params?.requireZeroCredits);
  const waitReadyMs =
    typeof params?.waitReadyMs === 'number' && params.waitReadyMs >= 0
      ? params.waitReadyMs
      : 10_000;

  const readyBtn = await waitForCondition<HTMLButtonElement>(() => {
    const blocked = ignoreLowCreditBanner
      ? hasExplicitInsufficientCreditsButtonVisible()
      : hasInsufficientCreditsWarningVisible();
    if (blocked) {
      return null;
    }
    const btn = findSubmitButtonElement();
    if (!btn || !isVisibleElement(btn)) return null;
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return null;
    return btn;
  }, waitReadyMs);

  const preSubmitCreditWarning = ignoreLowCreditBanner
    ? hasExplicitInsufficientCreditsButtonVisible()
    : hasInsufficientCreditsWarningVisible();

  if (!readyBtn && preSubmitCreditWarning) {
    return {
      ok: false,
      insufficientCredits: true,
      error: 'Google Flow 点数不足警告',
    };
  }

  if (!readyBtn) {
    return { ok: false, error: 'Flow generate submit button not ready' };
  }

  if (params?.strictModelLock || params?.requireZeroCredits) {
    const guard = await verifyLiveModelAndCostBeforeSubmit({
      expectedModelId: params.expectedModelId ?? null,
      strictModelLock: params.strictModelLock,
      requireZeroCredits: params.requireZeroCredits,
    });
    if (!guard.ok) {
      return {
        ok: false,
        guardBlocked: true,
        guardCode: guard.guardCode,
        activeModelId: guard.activeModelId,
        activeModelLabel: guard.activeModelLabel,
        activeModelCost: guard.activeModelCost,
        error: guard.error,
      };
    }
  }

  scanVideoTiles({ maxTiles: 36, scrollTop: true });
  await fastYield();
  const baselineScan = scanVideoTiles({ maxTiles: 36, scrollTop: true });
  const baselineDomSet =
    typeof WeakSet === 'function' ? new WeakSet<Element>() : new Set<Element>();
  const baselineInProgressDomSet =
    typeof WeakSet === 'function' ? new WeakSet<Element>() : new Set<Element>();
  const baselineDomTilesList = queryAllSafe(document, 'flow-video-tile');
  baselineDomTilesList.forEach((domTile, idx) => {
    baselineDomSet.add(domTile);
    if (baselineScan.tiles[idx]?.hasProgress) {
      baselineInProgressDomSet.add(domTile);
    }
  });
  lastSubmitBaselineDomTiles = baselineDomSet;
  lastSubmitBaselineInProgressDomTiles = baselineInProgressDomSet;
  lastSubmitBaselineTileCount = baselineScan.tiles.length;
  lastSubmitBaselineContainerCount = queryAllSafe(document, 'flow-grid-tile-container').length;
  lastSubmitSawInProgress = false;

  const baselineTokenSet = new Set<string>();
  for (const tile of baselineScan.tiles) {
    if (tile.asbToken) baselineTokenSet.add(tile.asbToken);
    if (tile.tileId) baselineTokenSet.add(tile.tileId);
    if (tile.mediaId) baselineTokenSet.add(tile.mediaId);
    const urlAsb = extractAsbToken(tile.videoSrc ?? tile.imgSrc);
    if (urlAsb) baselineTokenSet.add(urlAsb);
  }
  const firstBaselineTile = baselineScan.tiles[0];
  const baselineTopToken = firstBaselineTile
    ? (firstBaselineTile.asbToken ??
        firstBaselineTile.tileId ??
        firstBaselineTile.mediaId ??
        extractAsbToken(firstBaselineTile.videoSrc ?? firstBaselineTile.imgSrc))
    : null;
  const baselinePendingContainerCount = countPendingGridContainers();

  const baselineErrEntries = collectCurrentErrorTileEntries();
  const baselineAlertTexts = collectVisibleAlertTexts();
  const baselineErrorCount = Math.max(
    baselineScan.errorTileCount,
    baselineScan.tiles.filter((t) => t.isErrorTile || t.hasError).length,
    baselineErrEntries.length,
  );

  const submitCtx: PendingTrustedSubmitContext = {
    path: location.pathname,
    videoTileCount: baselineDomTilesList.length,
    baselineTokenSet,
    baselineTopToken,
    baselinePendingContainerCount,
    baselineErrEntries,
    baselineAlertTexts,
  };

  const measured = await ensureUnobscuredSubmitButton(readyBtn);

  if (!measured.rect || isProjectSubpage() || location.pathname !== submitCtx.path) {
    return { ok: false, submitNotAccepted: true, error: '生成按钮被遮挡、发生位移或已离开工作区，未点击' };
  }
  pendingTrustedSubmitCtx = submitCtx;
  const viewportHeight =
    typeof window !== 'undefined' && typeof window.innerHeight === 'number' && Number.isFinite(window.innerHeight)
      ? Math.round(window.innerHeight)
      : null;
  const baseline = {
    url: String(location.href || ''),
    baselineTokens: Array.from(baselineTokenSet),
    baselineVideoTileCount: lastSubmitBaselineTileCount,
    baselineContainerCount: lastSubmitBaselineContainerCount,
    baselineErrorTileCount: baselineErrorCount,
    baselineErrorSignatures: baselineErrEntries.map((e) => e.signature),
    baselineErrorTexts: baselineErrEntries.map((e) => e.text),
    baselineAlertTexts,
  };
  if (params?.deferClick === true) {
    return { ...baseline, ok: true, deferClickReady: true, submitRect: measured.rect, viewportHeight };
  }
  clickElementWithPointer(measured.btn);
  const verified = await verifySubmitOutcome({ requireZeroCredits: params.requireZeroCredits, waitMs: 8000 });
  return { ...baseline, ...verified };
}

export async function verifySubmitOutcome(params?: {
  waitMs?: number;
  requireZeroCredits?: boolean;
}): Promise<{
  ok: boolean;
  url?: string;
  insufficientCredits?: boolean;
  verificationRequired?: boolean;
  submitConfirmed?: boolean;
  submitNotAccepted?: boolean;
  submitUncertain?: boolean;
  errorCode?: FlowWorkerErrorCode;
  failoverCode?: 'unusual_activity' | 'policy_violation' | 'credits_exhausted' | 'rate_limited' | 'auth_expired';
  error?: string;
}> {
  const ctx = pendingTrustedSubmitCtx;
  if (!ctx) {
    return {
      ok: false,
      submitNotAccepted: true,
      submitUncertain: true,
      error: '未找到待校验的提交通道上下文',
    };
  }

  const ignoreLowCreditBanner = Boolean(params?.requireZeroCredits);
  const waitMs =
    typeof params?.waitMs === 'number' && params.waitMs > 0 ? params.waitMs : 4500;
  let outcome = await waitForCondition(
    () => detectSubmitAcceptanceFromContext(ctx, { ignoreLowCreditBanner }),
    waitMs,
  );

  const verifyCreditWarning = ignoreLowCreditBanner
    ? hasExplicitInsufficientCreditsButtonVisible()
    : hasInsufficientCreditsWarningVisible();

  if (
    outcome?.kind !== 'verification' &&
    outcome?.kind !== 'accepted' &&
    (outcome?.kind === 'insufficient_credits' || verifyCreditWarning)
  ) {
    pendingTrustedSubmitCtx = null;
    return {
      ok: false,
      insufficientCredits: true,
      error: 'Google Flow 点数不足警告',
    };
  }

  if (outcome?.kind === 'modal') {
    const dismissedAfter = await dismissFlowBenignPopups({
      acceptCropSave: true,
      closeTransientOverlays: false,
      maxPasses: 4,
    });
    if (dismissedAfter.dismissedCount > 0) {
      outcome = await waitForCondition(
        () => detectSubmitAcceptanceFromContext(ctx, { ignoreLowCreditBanner }), Math.min(2000, waitMs),
      );
    }
  }

  if (outcome?.kind !== 'accepted') {
    pendingTrustedSubmitCtx = null;
    if (outcome?.kind === 'verification') {
      return { ok: false, verificationRequired: true, error: outcome.text || 'Flow 提示异常活动或安全验证，请在浏览器中检查' };
    }
    if (outcome?.kind === 'error_or_alert') {
      const classified = classifyFlowErrorTileText(outcome.text);
      return {
        ok: false,
        submitNotAccepted: true,
        submitUncertain: false,
        errorCode: classified.errorCode,
        failoverCode: classified.failoverCode,
        error: classified.message,
      };
    }
    return {
      ok: false,
      submitNotAccepted: true,
      submitUncertain: true,
      error: 'Flow 未响应提交，未检测到新的生成任务，请核对项目中的视频卡片',
    };
  }

  pendingTrustedSubmitCtx = null;
  return {
    ok: true,
    submitConfirmed: true,
    url: String(location.href || ''),
  };
}

export function classifyFlowErrorTileText(rawText: string): {
  failoverCode: 'unusual_activity' | 'policy_violation' | 'credits_exhausted' | 'rate_limited' | 'auth_expired' | undefined;
  errorCode: FlowWorkerErrorCode;
  message: string;
} {
  const clean = stripLegalFooterText(rawText).replace(/\s+/g, ' ').trim() || 'Flow generation failed';
  if (
    /sign\s+in\s+again|session\s+expired|not\s+signed\s+in|authentication\s+required|accounts\.google\.com|登录已过期|登入已過期|请重新登录|請重新登入/i.test(
      clean,
    )
  ) {
    return { failoverCode: 'auth_expired', errorCode: 'LOGIN_REQUIRED', message: clean };
  }
  if (
    /verify\s+you\s+are\s+human|confirm\s+you(?:'|’)re\s+not\s+a\s+robot|recaptcha\s+challenge|人机验证|人機驗證|安全验证|安全驗證/i.test(
      clean,
    )
  ) {
    return { failoverCode: 'unusual_activity', errorCode: 'CAPTCHA_REQUIRED', message: clean };
  }
  if (/unusual\s+activity|unusual\s+traffic|suspicious\s+activity|异常活动|異常活動|不尋常的活動/i.test(clean)) {
    return { failoverCode: 'unusual_activity', errorCode: 'UNUSUAL_ACTIVITY', message: clean };
  }
  if (/policy\s+violation|violat(?:es|ed)|unsafe|prohibited|content\s+policy|违反.*政策|違反.*政策|不符合.*政策/i.test(clean)) {
    return { failoverCode: 'policy_violation', errorCode: 'POLICY_VIOLATION', message: clean };
  }
  if (/insufficient\s+credits|not\s+enough\s+credits|out\s+of\s+credits|积分不足|積分不足|點數不足|点数不足/i.test(clean)) {
    return { failoverCode: 'credits_exhausted', errorCode: 'CREDITS_EXHAUSTED', message: clean };
  }
  if (/rate\s*limit|too\s+many\s+requests|\b429\b|請求過於頻繁|请求过于频繁/i.test(clean)) {
    return { failoverCode: 'rate_limited', errorCode: 'RATE_LIMITED', message: clean };
  }
  if (
    /無法載入影片|无法加载视频|视频加载失败|影片載入失敗|failed\s+to\s+load\s+video|unable\s+to\s+load\s+video|could\s+not\s+load\s+video|load\s+video\s+failed/i.test(
      clean,
    )
  ) {
    return { failoverCode: undefined, errorCode: 'FLOW_TILE_LOAD_FAILED', message: clean };
  }
  return { failoverCode: undefined, errorCode: 'FLOW_GENERATION_FAILED', message: clean };
}

export function isActionableFlowAlertText(rawText: string): boolean {
  const clean = stripLegalFooterText(rawText).replace(/\s+/g, ' ').trim();
  if (!clean) return false;
  return /無法載入影片|无法加载视频|视频加载失败|影片載入失敗|無法生成|无法生成|生成失败|生成失敗|failed\s+to\s+load\s+video|unable\s+to\s+load\s+video|something\s+went\s+wrong|generation\s+failed|unable\s+to\s+generate|policy\s+violation|violat(?:es|ed)|insufficient\s+credits|not\s+enough\s+credits|rate\s*limit|too\s+many\s+requests|\b429\b|\b401\b|\b403\b|\b50\d\b|unusual\s+activity|异常活动|異常活動|人机验证|人機驗證|积分不足|點數不足|点数不足|失败|失敗|error/i.test(
    clean,
  );
}

export async function pollGenerationStatus(params: {
  expectedPageUrl?: string;
  baselineTokens: string[];
  baselineVideoTileCount?: number;
  baselineContainerCount?: number;
  baselineErrorTileCount: number;
  baselineErrorSignatures?: string[];
  baselineErrorTexts?: string[];
  baselineAlertTexts?: string[];
  activeClaimTokens?: string[];
}): Promise<
  | {
      state: 'ready';
      tile: ScannedVideoTile;
    }
  | {
      state: 'in_progress';
      tile: ScannedVideoTile;
    }
  | {
      state: 'error';
      failoverCode?: 'unusual_activity' | 'policy_violation' | 'credits_exhausted' | 'rate_limited' | 'auth_expired';
      errorCode?: FlowWorkerErrorCode;
      error: string;
    }
  | { state: 'workspace_lost'; url: string }
  | {
      state: 'waiting';
      tileCount: number;
      errorTileCount: number;
    }
> {
  try {
    detectGateError();
  } catch (err: unknown) {
    const code =
      err !== null && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code || '')
        : '';
    const message = err instanceof Error ? err.message : String(err);
    return {
      state: 'error',
      failoverCode: code === 'LOGIN_REQUIRED' ? 'auth_expired' : 'unusual_activity',
      errorCode: code === 'LOGIN_REQUIRED' ? 'LOGIN_REQUIRED' : 'UNUSUAL_ACTIVITY',
      error: message,
    };
  }

  const projectRoot = (url: string) => url.split(/[?#]/)[0]!.replace(/\/$/, '');
  if (isProjectSubpage() || (params?.expectedPageUrl?.includes('/project/') &&
      projectRoot(params.expectedPageUrl) !== projectRoot(location.href))) {
    return { state: 'workspace_lost', url: String(location.href || '') };
  }
  const blockingModal = queryFirstSafe(
    document,
    'app-onboarding-dialog, flow-change-log-modal, #changelog-dialog, .flow-model-tos-dialog-panel, flow-g1-promo-dialog, flow-g1-upsell-dialog, flow-upload-consent-dialog',
  );
  if (blockingModal && isVisibleElement(blockingModal)) {
    await dismissFlowBenignPopups({ acceptCropSave: true, closeTransientOverlays: false, maxPasses: 3 });
  }

  const scan = scanVideoTiles({ maxTiles: 36, scrollTop: false });
  if (scan.gateError) {
    return {
      state: 'error',
      failoverCode: 'unusual_activity',
      errorCode: 'UNUSUAL_ACTIVITY',
      error: '触发安全验证或异常活动检测，请在浏览器中手动处理',
    };
  }

  const currentAlerts = collectVisibleAlertTexts().map((text) => ({ text }));
  const baselineAlertTexts = Array.isArray(params?.baselineAlertTexts)
    ? params.baselineAlertTexts
    : [];
  const newAlerts = findNewlyAppearedEntries(currentAlerts, baselineAlertTexts, false);
  const actionableAlert = newAlerts.find((a) => isActionableFlowAlertText(a.text));
  if (actionableAlert) {
    const classified = classifyFlowErrorTileText(actionableAlert.text);
    return {
      state: 'error',
      failoverCode: classified.failoverCode,
      errorCode: classified.errorCode,
      error: classified.message,
    };
  }

  const currentErrEntries = collectCurrentErrorTileEntries();
  const baselineErrorCount =
    typeof params?.baselineErrorTileCount === 'number' ? params.baselineErrorTileCount : 0;
  const hasBaselineTexts = Array.isArray(params?.baselineErrorTexts);
  const hasBaselineSigs = Array.isArray(params?.baselineErrorSignatures);

  let newErrorTextSource: string | null = null;
  if (hasBaselineTexts) {
    const newByText = findNewlyAppearedEntries(
      currentErrEntries,
      params.baselineErrorTexts!,
      false,
    );
    if (newByText.length > 0) {
      newErrorTextSource = newByText[0]!.text;
    }
  } else if (hasBaselineSigs) {
    const newBySig = findNewlyAppearedEntries(
      currentErrEntries,
      params.baselineErrorSignatures!,
      true,
    );
    if (newBySig.length > 0) {
      newErrorTextSource = newBySig[0]!.text;
    }
  } else {
    const currentErrorCount = Math.max(
      scan.errorTileCount,
      scan.tiles.filter((t) => t.isErrorTile || t.hasError).length,
      currentErrEntries.length,
    );
    if (currentErrorCount > baselineErrorCount) {
      const firstNonEmpty = currentErrEntries.find((e) => e.text.length > 0);
      newErrorTextSource = firstNonEmpty?.text || 'Flow generation failed';
    }
  }

  if (newErrorTextSource !== null) {
    const classified = classifyFlowErrorTileText(newErrorTextSource);
    return {
      state: 'error',
      failoverCode: classified.failoverCode,
      errorCode: classified.errorCode,
      error: classified.message,
    };
  }

  const excluded = new Set<string>([
    ...(Array.isArray(params?.baselineTokens) ? params.baselineTokens : []),
    ...(Array.isArray(params?.activeClaimTokens) ? params.activeClaimTokens : []),
  ]);

  const allDomTiles = queryAllSafe(document, 'flow-video-tile').slice(0, 36);
  const currentContainerCount = queryAllSafe(document, 'flow-grid-tile-container').length;

  const candidateTiles = scan.tiles.filter((tile) => {
    if (tile.isErrorTile || tile.hasError) return false;
    const domEl = allDomTiles[tile.index];
    const urlAsb = extractAsbToken(tile.videoSrc ?? tile.imgSrc);
    if (tile.asbToken && excluded.has(tile.asbToken)) return false;
    if (urlAsb && excluded.has(urlAsb)) return false;
    if (tile.tileId && excluded.has(tile.tileId)) return false;
    if (tile.mediaId && excluded.has(tile.mediaId)) return false;
    if (tile.videoSrc && excluded.has(tile.videoSrc)) return false;
    if (tile.imgSrc && excluded.has(tile.imgSrc)) return false;
    const isFreshProgressOnRecycledNode = tile.hasProgress && !hasBaselineInProgressDomTile(domEl);
    const hasFreshNonBaselineIdentity = Boolean(
      excluded.size > 0 &&
        (tile.asbToken || urlAsb || tile.tileId || tile.mediaId || tile.videoSrc || tile.imgSrc) &&
        lastSubmitSawInProgress,
    );
    if (domEl && hasBaselineDomTile(domEl) && !isFreshProgressOnRecycledNode && !hasFreshNonBaselineIdentity) {
      return false;
    }
    return Boolean(
      tile.hasProgress || tile.videoSrc || tile.imgSrc || tile.asbToken || tile.tileId || tile.mediaId,
    );
  });

  const inProgressTile = candidateTiles.find((t) => t.hasProgress);
  if (inProgressTile) {
    lastSubmitSawInProgress = true;
    return { state: 'in_progress', tile: inProgressTile };
  }

  const effBaselineTileCount =
    typeof params?.baselineVideoTileCount === 'number' && Number.isFinite(params.baselineVideoTileCount)
      ? Math.max(0, Math.floor(params.baselineVideoTileCount))
      : lastSubmitBaselineTileCount;
  const effBaselineContainerCount =
    typeof params?.baselineContainerCount === 'number' && Number.isFinite(params.baselineContainerCount)
      ? Math.max(0, Math.floor(params.baselineContainerCount))
      : lastSubmitBaselineContainerCount;

  const gridDidNotGrow =
    effBaselineTileCount > 0 &&
    effBaselineTileCount < 24 &&
    scan.tiles.length <= effBaselineTileCount &&
    (effBaselineContainerCount === 0 || currentContainerCount <= effBaselineContainerCount);
  if (gridDidNotGrow && !lastSubmitSawInProgress) {
    return {
      state: 'waiting',
      tileCount: scan.tiles.length,
      errorTileCount: scan.errorTileCount,
    };
  }

  const maxNewSlots =
    effBaselineTileCount > 0
      ? Math.max(1, scan.tiles.length - effBaselineTileCount)
      : scan.tiles.length;

  const completedTile = candidateTiles.find(
    (t) => !t.hasProgress && (effBaselineTileCount === 0 || t.index < maxNewSlots),
  );
  if (completedTile) {
    let resolvedTile: ScannedVideoTile = completedTile;
    if (!completedTile.videoSrc) {
      const hovered = await hoverTileAndRead({
        asbToken: completedTile.asbToken,
        tileId: completedTile.tileId,
        index: completedTile.index,
        waitMs: 2200,
      });
      if (hovered.found) {
        resolvedTile = {
          index: completedTile.index,
          tileId: hovered.tileId,
          asbToken: hovered.asbToken ?? completedTile.asbToken,
          mediaId: hovered.mediaId,
          assetId: hovered.assetId ?? completedTile.assetId,
          imgSrc: hovered.imgSrc ?? completedTile.imgSrc,
          videoSrc: hovered.videoSrc,
          durationSec: hovered.durationSec,
          promptAria: hovered.promptAria || completedTile.promptAria,
          hasProgress: hovered.hasProgress,
          progressPercent: hovered.progressPercent,
          hasError: hovered.hasError,
          isErrorTile: false,
          observedAt: hovered.observedAt,
          completedAt: hovered.completedAt ?? completedTile.completedAt,
          assetSignature: hovered.assetSignature ?? completedTile.assetSignature,
        };
      }
    }
    return { state: 'ready', tile: resolvedTile };
  }

  return {
    state: 'waiting',
    tileCount: scan.tiles.length,
    errorTileCount: scan.errorTileCount,
  };
}
