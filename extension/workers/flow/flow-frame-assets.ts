/**
 * Google Flow frame-slot reuse, asset picker mounting, crop/consent dismissal & upload finalization.
 * CRITICAL: Zero `document`/`window`/`MutationObserver`/`setInterval` at top-level evaluation.
 */
import {
  dispatchEscapeKey,
  fastYield,
  isVisibleElement,
  queryAllSafe,
  readCleanElementText,
  sleep,
  waitForCondition,
} from '../shared/dom-runtime.js';
import { dismissFlowBenignPopups } from './flow-gate-account.js';

export function extractAsbToken(rawUrl: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const isAllowedHost =
      host === 'flow.google.com' ||
      host.endsWith('.flow.google.com') ||
      host === 'labs.google' ||
      host.endsWith('.labs.google') ||
      host === 'googleusercontent.com' ||
      host.endsWith('.googleusercontent.com');
    if (!isAllowedHost || !parsed.pathname.includes('/asb/')) return null;
    const m = /(?:^|\/)asb\/([^=/]+)/.exec(parsed.pathname);
    return m && m[1] ? `asb:${m[1]}` : null;
  } catch {
    return null;
  }
}

export function resolveUrl(raw: unknown): string {
  try {
    if (!raw || typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return '';
    const baseOrigin =
      typeof location !== 'undefined' && location && location.origin && location.origin !== 'null'
        ? location.origin
        : 'https://flow.google.com';
    const parsed = new URL(trimmed, baseOrigin);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    return parsed.href;
  } catch {
    return '';
  }
}

export function normalizeAssetUrlForCompare(raw: unknown): string {
  const resolved = resolveUrl(raw);
  if (!resolved) return '';
  try {
    const u = new URL(resolved);
    if (/googleusercontent\.com$/i.test(u.hostname)) {
      return `${u.origin}${u.pathname.replace(/=(?:w|s)\d+.*$/i, '')}`;
    }
    return u.href;
  } catch {
    return resolved;
  }
}

export function normalizeFileStem(raw: unknown): string {
  return String(raw || '')
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\.(?:png|jpe?g|webp|gif|bmp)$/i, '');
}

export function matchesAssetFileName(
  rawLabel: unknown,
  targetName: string,
  targetStem: string,
): boolean {
  const norm = String(rawLabel || '').normalize('NFKC').trim().toLowerCase();
  if (!norm) return false;
  if (targetName && norm === targetName) return true;
  if (targetStem && normalizeFileStem(norm) === targetStem) return true;
  if (targetName && targetName.length >= 8 && norm.includes(targetName)) return true;
  if (targetStem && targetStem.length >= 6 && norm.includes(targetStem)) return true;
  return false;
}

export function isAssetAlreadyInGrid(targetName: string, targetStem: string): boolean {
  if (!targetName && !targetStem) return false;
  const containers = Array.from(document.querySelectorAll('flow-grid-tile-container'));
  for (const container of containers) {
    if (container.querySelector('flow-video-tile')) continue;
    const labels = [
      container.getAttribute('aria-label') || '',
      container.getAttribute('title') || '',
      container.querySelector('.asset-title')?.textContent || '',
      readCleanElementText(container),
    ];
    if (labels.some((lbl) => matchesAssetFileName(lbl, targetName, targetStem))) {
      return true;
    }
  }
  return false;
}

const PICKER_OPTION_SELECTOR =
  'flow-add-menu-asset-list button.asset-item, button.asset-item, flow-add-menu-asset-list [role="option"], [role="option"]';

function findMatchingPickerOption(
  picker: Element,
  hints: {
    hintMediaId: string | null;
    hintAsb: string | null;
    hintNormSrc: string;
    targetName: string;
    targetStem: string;
  },
): { option?: Element; count: number } {
  const options = Array.from(picker.querySelectorAll(PICKER_OPTION_SELECTOR));
  let matchedOption: Element | undefined;
  if (hints.hintMediaId) {
    matchedOption = options.find((opt) => {
      const img = opt.querySelector('img.asset-thumbnail-image, img');
      const mid = img?.getAttribute('data-media-id') || opt.getAttribute('data-media-id') || '';
      return mid === hints.hintMediaId;
    });
  }
  if (!matchedOption && (hints.hintAsb || hints.hintNormSrc)) {
    matchedOption = options.find((opt) => {
      const img = opt.querySelector('img.asset-thumbnail-image, img');
      const raw = readImgElementSrc(img);
      const optAsb = extractAsbToken(raw);
      if (hints.hintAsb && optAsb && optAsb === hints.hintAsb) return true;
      const optNorm = normalizeAssetUrlForCompare(raw);
      return Boolean(hints.hintNormSrc && optNorm && optNorm === hints.hintNormSrc);
    });
  }
  if (!matchedOption && (hints.targetName || hints.targetStem)) {
    matchedOption = options.find((opt) => {
      const img = opt.querySelector('img.asset-thumbnail-image, img');
      const labels = [
        opt.querySelector('.asset-title')?.textContent || '',
        opt.getAttribute('aria-label') || '',
        opt.getAttribute('title') || '',
        img?.getAttribute('alt') || '',
        readCleanElementText(opt),
      ];
      return labels.some((lbl) => matchesAssetFileName(lbl, hints.targetName, hints.targetStem));
    });
  }
  return { option: matchedOption, count: options.length };
}

export function readImgElementSrc(img: Element | null): string {
  if (!img) return '';
  const htmlImg = img as HTMLImageElement;
  return String(htmlImg.currentSrc || img.getAttribute('src') || htmlImg.src || '');
}

export function isFrameRemoveButton(btn: Element): boolean {
  const label = [
    btn.textContent || '',
    btn.getAttribute('aria-label') || '',
    btn.getAttribute('title') || '',
  ].join(' ');
  return (
    /移除|删除|刪除|清除|清空|remove|delete|clear|close|\bcancel\b|关闭|關閉/i.test(label) ||
    Boolean(btn.closest('flow-image-ingredient-chip'))
  );
}

export function findFrameSlotElement(frameRole: 'first' | 'last'): Element | null {
  const slotIndex = frameRole === 'first' ? 0 : 1;
  const direct = document.querySelectorAll(
    'flow-base-prompt-box flow-ingredient-bar.prompt-ingredient-bar .ingredient-bar-container > .frame-trigger',
  );
  if (direct.length > slotIndex) return direct[slotIndex] || null;
  const fallback = document.querySelectorAll('flow-base-prompt-box flow-ingredient-bar .frame-trigger');
  return fallback[slotIndex] || null;
}

export function readSlotMountedMedia(slot: Element): {
  hasChip: boolean;
  mediaId: string | null;
  src: string | null;
  labels: string[];
} {
  if (slot.querySelector('button.empty-chip')) {
    return { hasChip: false, mediaId: null, src: null, labels: [] };
  }
  const img = slot.querySelector('img');
  const hasChip = Boolean(img || slot.querySelector('flow-image-ingredient-chip'));
  if (!hasChip) {
    return { hasChip: false, mediaId: null, src: null, labels: [] };
  }
  const mediaId =
    img?.getAttribute('data-media-id') || slot.getAttribute('data-media-id') || null;
  const srcRaw = img?.currentSrc || img?.getAttribute('src') || img?.src || '';
  const src = resolveUrl(srcRaw) || null;
  const labels = [
    img?.getAttribute('alt') || '',
    slot.getAttribute('aria-label') || '',
    slot.getAttribute('title') || '',
    readCleanElementText(slot),
  ]
    .map((s) => s.normalize('NFKC').trim().toLowerCase())
    .filter(Boolean);
  return { hasChip: true, mediaId, src, labels };
}

export function slotMatchesFrameHint(
  mounted: ReturnType<typeof readSlotMountedMedia>,
  hints: {
    hintMediaId: string | null;
    hintAsb: string | null;
    hintNormSrc: string;
    targetName: string;
    targetStem: string;
  },
): boolean {
  if (!mounted.hasChip) return false;
  if (hints.hintMediaId && mounted.mediaId && mounted.mediaId === hints.hintMediaId) return true;
  const mountedAsb = extractAsbToken(mounted.src);
  if (hints.hintAsb && mountedAsb && mountedAsb === hints.hintAsb) return true;
  const mountedNormSrc = normalizeAssetUrlForCompare(mounted.src);
  if (hints.hintNormSrc && mountedNormSrc && mountedNormSrc === hints.hintNormSrc) return true;
  for (const lbl of mounted.labels) {
    if (hints.targetName && lbl.includes(hints.targetName)) return true;
    if (hints.targetStem && lbl.includes(hints.targetStem)) return true;
  }
  return false;
}

export function findOpenAssetPicker(): Element | null {
  const panes = Array.from(document.querySelectorAll('.cdk-overlay-pane'));
  for (const pane of panes) {
    const popover = pane.querySelector('flow-add-menu-popover-content');
    if (popover && isVisibleElement(popover)) return popover;
    if (
      isVisibleElement(pane) &&
      (pane.querySelector('flow-add-menu-asset-list') ||
        pane.querySelector('button.asset-item') ||
        pane.querySelector('[role="option"]'))
    ) {
      return pane;
    }
  }
  return null;
}

export function closeAssetPickerOverlay(): void {
  const picker = findOpenAssetPicker();
  if (!picker) return;
  const closeBtn = picker.querySelector('button.header-close-btn') as HTMLElement | null;
  if (closeBtn) {
    closeBtn.click();
  } else {
    dispatchEscapeKey();
  }
}

export function collectPreviousAssetUrls(picker: Element | null): string[] {
  const urls = new Set<string>();
  const roots: Element[] = [];
  if (picker) roots.push(picker);
  const ingredientBar = document.querySelector('flow-base-prompt-box flow-ingredient-bar');
  if (ingredientBar) roots.push(ingredientBar);
  if (document.body) roots.push(document.body);
  for (const rootEl of roots) {
    if (!rootEl) continue;
    for (const img of Array.from(rootEl.querySelectorAll('img'))) {
      const raw = img.currentSrc || img.getAttribute('src') || img.src || '';
      const resolved = resolveUrl(raw);
      if (!resolved) continue;
      if (resolved.includes('lh3.googleusercontent.com') || resolved.includes('/asb/')) {
        urls.add(resolved);
      }
    }
  }
  return Array.from(urls);
}

export function computePromptDropPoint(slot: Element | null): { x: number; y: number } {
  const targetEl = document.querySelector('flow-base-prompt-box') || slot;
  const winW = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280;
  const winH = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800;
  if (targetEl && typeof targetEl.getBoundingClientRect === 'function') {
    const r = targetEl.getBoundingClientRect();
    if (r.width > 10 && r.height > 10) {
      return {
        x: Math.max(10, Math.min(winW - 10, Math.round(r.left + r.width / 2))),
        y: Math.max(10, Math.min(winH - 10, Math.round(r.top + r.height / 2))),
      };
    }
  }
  return { x: Math.round(winW * 0.5), y: Math.round(winH * 0.5) };
}

export async function dismissUploadCropAndConsentModals(): Promise<boolean> {
  const res = await dismissFlowBenignPopups({
    acceptCropSave: true,
    closeTransientOverlays: false,
    maxPasses: 4,
  });
  return res.dismissedCount > 0;
}

export async function selectPickerOptionAndMount(
  picker: Element,
  option: Element,
  frameRole: 'first' | 'last',
  waitMs = 4000,
): Promise<{ mounted: boolean; mediaId: string | null; src: string | null }> {
  const optImg = option.querySelector('img.asset-thumbnail-image, img');
  const optMediaId =
    optImg?.getAttribute('data-media-id') || option.getAttribute('data-media-id') || null;
  const optSrc = resolveUrl(readImgElementSrc(optImg)) || null;

  (option as HTMLElement).click();
  await fastYield();

  const deadline = Date.now() + waitMs;
  let clickedAddBtn = false;
  while (Date.now() <= deadline) {
    await dismissUploadCropAndConsentModals();
    const slot = findFrameSlotElement(frameRole);
    if (slot) {
      const mounted = readSlotMountedMedia(slot);
      if (mounted.hasChip && slot.querySelector('img')) {
        closeAssetPickerOverlay();
        return {
          mounted: true,
          mediaId: mounted.mediaId ?? optMediaId,
          src: mounted.src ?? optSrc,
        };
      }
    }
    if (!clickedAddBtn && picker.isConnected) {
      const detailBtn = picker.querySelector(
        'button.detail-add-to-prompt-btn, flow-add-menu-detail-pane button.detail-add-to-prompt-btn',
      ) as HTMLElement | null;
      const fallbackBtn =
        detailBtn ||
        (Array.from(picker.querySelectorAll('button')).find((b) => {
          if ((b as HTMLButtonElement).disabled || b.getAttribute('aria-disabled') === 'true') {
            return false;
          }
          if (isFrameRemoveButton(b)) return false;
          const txt = readCleanElementText(b) || String(b.getAttribute('aria-label') || '').trim();
          return /^(?:add\s+to\s+prompt|添加到提示|新增至提示|确认|确定|確認|確定|confirm|select|add|apply|insert|done)$/i.test(
            txt,
          );
        }) as HTMLElement | undefined) ||
        null;
      if (
        fallbackBtn &&
        !(fallbackBtn as HTMLButtonElement).disabled &&
        fallbackBtn.getAttribute('aria-disabled') !== 'true'
      ) {
        fallbackBtn.click();
        clickedAddBtn = true;
      }
    }
    await sleep(120);
  }

  closeAssetPickerOverlay();
  const finalSlot = findFrameSlotElement(frameRole);
  const finalMounted = finalSlot ? readSlotMountedMedia(finalSlot) : null;
  if (finalMounted?.hasChip && finalSlot?.querySelector('img')) {
    return {
      mounted: true,
      mediaId: finalMounted.mediaId ?? optMediaId,
      src: finalMounted.src ?? optSrc,
    };
  }
  return { mounted: false, mediaId: null, src: null };
}

function hasExplicitRemoveLabel(btn: Element): boolean {
  const label = [
    btn.textContent || '',
    btn.getAttribute('aria-label') || '',
    btn.getAttribute('title') || '',
  ].join(' ');
  return /移除|删除|刪除|清除|清空|remove|delete|clear|close|\bcancel\b|关闭|關閉/i.test(label);
}

function dispatchHoverForSlot(slot: Element): void {
  const targets: Element[] = [slot];
  const chip = slot.querySelector('flow-image-ingredient-chip');
  if (chip) targets.push(chip);
  for (const el of targets) {
    try {
      if (typeof MouseEvent === 'function') {
        el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, cancelable: true }));
        el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
      }
    } catch {
      // Ignore synthetic MouseEvent restrictions in minimal VM tests
    }
  }
}

async function clearOrOpenFrameSlot(
  frameRole: 'first' | 'last',
): Promise<{ cleared: boolean; openedPicker: Element | null }> {
  const slot = findFrameSlotElement(frameRole);
  if (!slot || slot.querySelector('button.empty-chip')) {
    return { cleared: true, openedPicker: null };
  }
  dispatchHoverForSlot(slot);
  await fastYield();

  const freshSlot = findFrameSlotElement(frameRole) ?? slot;
  const buttons = Array.from(freshSlot.querySelectorAll('button'));
  const explicitRemoveBtn = buttons.find((b) => hasExplicitRemoveLabel(b)) as HTMLElement | undefined;
  const fallbackRemoveBtn = buttons.find((b) => isFrameRemoveButton(b)) as HTMLElement | undefined;
  const removeBtn = explicitRemoveBtn ?? fallbackRemoveBtn;
  if (!removeBtn) {
    return { cleared: false, openedPicker: null };
  }
  removeBtn.click();
  const outcome = await waitForCondition(() => {
    const curSlot = findFrameSlotElement(frameRole);
    if (curSlot?.querySelector('button.empty-chip')) {
      return { cleared: true, openedPicker: null };
    }
    const picker = findOpenAssetPicker();
    if (picker) {
      return { cleared: false, openedPicker: picker };
    }
    return null;
  }, 2500);
  return outcome ?? { cleared: false, openedPicker: null };
}

export async function clearFrameSlot(frameRole: 'first' | 'last'): Promise<boolean> {
  const outcome = await clearOrOpenFrameSlot(frameRole);
  return outcome.cleared;
}

export function mountedSrcMatchesNamedGridAsset(
  mountedSrc: string | null,
  targetName: string,
  targetStem: string,
): boolean {
  if (!mountedSrc || (!targetName && !targetStem)) return false;
  const mountedAsb = extractAsbToken(mountedSrc);
  const mountedNorm = normalizeAssetUrlForCompare(mountedSrc);
  const containers = Array.from(document.querySelectorAll('flow-grid-tile-container'));
  for (const container of containers) {
    if (container.querySelector('flow-video-tile')) continue;
    const labels = [
      container.getAttribute('aria-label') || '',
      container.getAttribute('title') || '',
      container.querySelector('.asset-title')?.textContent || '',
      readCleanElementText(container),
    ];
    const nameMatched = labels.some((lbl) => matchesAssetFileName(lbl, targetName, targetStem));
    if (!nameMatched) continue;
    const imgs = Array.from(container.querySelectorAll('img'));
    for (const img of imgs) {
      const resolved = resolveUrl(readImgElementSrc(img));
      if (!resolved) continue;
      const imgAsb = extractAsbToken(resolved);
      if (mountedAsb && imgAsb && imgAsb === mountedAsb) return true;
      const imgNorm = normalizeAssetUrlForCompare(resolved);
      if (mountedNorm && imgNorm && imgNorm === mountedNorm) return true;
    }
  }
  return false;
}

export async function prepareFrameSlot(params: {
  frameRole: 'first' | 'last';
  fileName?: string | null;
  hintMediaId?: string | null;
  hintSrc?: string | null;
  clearOnly?: boolean;
  probeOnly?: boolean;
}): Promise<Record<string, unknown>> {
  const frameRole = params.frameRole === 'last' ? 'last' : 'first';
  if (params.clearOnly) {
    const cleared = await clearFrameSlot(frameRole);
    return { cleared, mounted: false, reused: false };
  }

  const slot = findFrameSlotElement(frameRole);
  const targetName = String(params.fileName || '').normalize('NFKC').trim().toLowerCase();
  const targetStem = normalizeFileStem(params.fileName || '');
  const hintMediaId = params.hintMediaId ? String(params.hintMediaId).trim() : null;
  const hintAsb = extractAsbToken(params.hintSrc ?? null);
  const hintNormSrc = normalizeAssetUrlForCompare(params.hintSrc ?? '');
  const hints = { hintMediaId, hintAsb, hintNormSrc, targetName, targetStem };
  let preOpenedPicker: Element | null = findOpenAssetPicker();

  if (slot) {
    const current = readSlotMountedMedia(slot);
    if (current.hasChip) {
      if (
        slotMatchesFrameHint(current, hints) ||
        mountedSrcMatchesNamedGridAsset(current.src, targetName, targetStem)
      ) {
        closeAssetPickerOverlay();
        return {
          mounted: true,
          reused: true,
          mediaId: current.mediaId,
          src: current.src,
          gridAssetCount: 0,
        };
      }
      if (params.probeOnly) {
        return { mounted: false, reused: false, gridAssetCount: 0 };
      }
      const clearRes = await clearOrOpenFrameSlot(frameRole);
      if (clearRes.openedPicker) {
        preOpenedPicker = clearRes.openedPicker;
      }
    }
  }

  await dismissFlowBenignPopups({ acceptCropSave: false, maxPasses: 3 });

  const freshSlot = findFrameSlotElement(frameRole);
  const emptyChipBtn =
    (freshSlot?.querySelector('button.empty-chip') as HTMLElement | null) ||
    (Array.from(freshSlot?.querySelectorAll('button') || []).find(
      (b) => !(b as HTMLButtonElement).disabled && !isFrameRemoveButton(b),
    ) as HTMLElement | undefined) ||
    null;

  let picker: Element | null = preOpenedPicker ?? findOpenAssetPicker();
  if (!picker && emptyChipBtn) {
    emptyChipBtn.click();
    picker = await waitForCondition(() => findOpenAssetPicker(), 2500);
  }

  if (picker) {
    await waitForCondition(
      () => (picker!.querySelectorAll(PICKER_OPTION_SELECTOR).length > 0 ? true : null),
      3500,
    );
  }

  let gridAssetCount = 0;
  const previousAssetUrls = collectPreviousAssetUrls(picker);

  if (picker) {
    let scan = findMatchingPickerOption(picker, hints);
    gridAssetCount = scan.count;

    // If Flow already lists this named image in the main project grid but picker options are still
    // hydrating, wait/poll before giving up so we achieve 0 duplicate uploads.
    if (!scan.option && isAssetAlreadyInGrid(targetName, targetStem)) {
      const lateMatch = await waitForCondition(() => {
        const res = findMatchingPickerOption(picker!, hints);
        return res.option ?? null;
      }, 4000);
      if (lateMatch) {
        scan = { option: lateMatch, count: picker.querySelectorAll(PICKER_OPTION_SELECTOR).length };
      }
    }

    if (scan.option) {
      const mounted = await selectPickerOptionAndMount(picker, scan.option, frameRole, 4500);
      if (mounted.mounted) {
        return {
          mounted: true,
          reused: true,
          mediaId: mounted.mediaId,
          src: mounted.src,
          gridAssetCount,
        };
      }
    } else {
      closeAssetPickerOverlay();
      await fastYield();
    }
  }

  return {
    mounted: false,
    reused: false,
    dropPoint: computePromptDropPoint(freshSlot),
    previousAssetUrls,
    gridAssetCount,
  };
}

export function hasVisibleUploadBlockingDialog(): boolean {
  const candidates = queryAllSafe(
    document,
    'mat-dialog-container, [role="dialog"], flow-ingredient-crop-dialog, flow-upload-consent-dialog, .flow-model-tos-dialog-panel',
  );
  return candidates.some((el) => {
    if (!isVisibleElement(el)) return false;
    if (
      el.querySelector('flow-add-menu-popover-content') ||
      el.closest?.('flow-add-menu-popover-content')
    ) {
      return false;
    }
    return true;
  });
}

function hasVisibleUploadProgressIndicator(): boolean {
  const indicators = queryAllSafe(
    document,
    '[role="progressbar"], mat-progress-spinner, mat-progress-bar, [aria-busy="true"]',
  );
  return indicators.some((el) => isVisibleElement(el));
}

export async function finalizeFrameUpload(params: {
  frameRole: 'first' | 'last';
  fileName: string;
  previousAssetUrls?: string[];
  waitMs?: number;
}): Promise<{ mounted: boolean; mediaId: string | null; src: string | null }> {
  const frameRole = params.frameRole === 'last' ? 'last' : 'first';
  const targetName = String(params.fileName || '').normalize('NFKC').trim().toLowerCase();
  const targetStem = normalizeFileStem(params.fileName || '');
  const prevUrls = new Set(
    (params.previousAssetUrls || []).map((u) => normalizeAssetUrlForCompare(u)).filter(Boolean),
  );
  const prevAsb = new Set(
    (params.previousAssetUrls || []).map((u) => extractAsbToken(u)).filter((t): t is string => Boolean(t)),
  );
  const startedAt = Date.now();
  const deadline =
    startedAt + (typeof params.waitMs === 'number' && params.waitMs > 0 ? params.waitMs : 65_000);
  let pickerCheckedAt = startedAt;
  let checkedAfterNewImage = false;

  while (Date.now() <= deadline) {
    await dismissUploadCropAndConsentModals();
    const slot = findFrameSlotElement(frameRole);
    if (slot) {
      const current = readSlotMountedMedia(slot);
      if (current.hasChip && slot.querySelector('img')) {
        closeAssetPickerOverlay();
        return { mounted: true, mediaId: current.mediaId, src: current.src };
      }
    }

    if (hasVisibleUploadBlockingDialog() || hasVisibleUploadProgressIndicator()) {
      await sleep(250);
      continue;
    }

    const hasNewImageInDom = Array.from(document.querySelectorAll('img')).some((img) => {
      if (img.closest('flow-video-tile')) return false;
      const raw = img.currentSrc || img.getAttribute('src') || img.src || '';
      const resolved = resolveUrl(raw);
      if (!resolved) return false;
      if (!resolved.includes('lh3.googleusercontent.com') && !resolved.includes('/asb/')) {
        return false;
      }
      const norm = normalizeAssetUrlForCompare(resolved);
      const asb = extractAsbToken(resolved);
      return Boolean((norm && !prevUrls.has(norm)) || (asb && !prevAsb.has(asb)));
    });

    const now = Date.now();
    const shouldCheckPicker =
      (hasNewImageInDom && (!checkedAfterNewImage || now - pickerCheckedAt >= 2000)) ||
      (now - startedAt >= 3500 && now - pickerCheckedAt >= 4000);

    if (shouldCheckPicker) {
      pickerCheckedAt = now;
      if (hasNewImageInDom) {
        checkedAfterNewImage = true;
      }
      let picker = findOpenAssetPicker();
      if (!picker && slot) {
        const emptyBtn =
          (slot.querySelector('button.empty-chip') as HTMLElement | null) ||
          (Array.from(slot.querySelectorAll('button')).find(
            (b) => !(b as HTMLButtonElement).disabled && !isFrameRemoveButton(b),
          ) as HTMLElement | undefined) ||
          null;
        if (emptyBtn) {
          emptyBtn.click();
          picker = await waitForCondition(() => findOpenAssetPicker(), 1800);
        }
      }
      if (picker) {
        await waitForCondition(
          () => (picker!.querySelectorAll(PICKER_OPTION_SELECTOR).length > 0 ? true : null),
          2000,
        );
        const options = Array.from(picker.querySelectorAll(PICKER_OPTION_SELECTOR));
        const newestOption = options.find((opt) => {
          const img = opt.querySelector('img.asset-thumbnail-image, img');
          const raw = readImgElementSrc(img);
          const norm = normalizeAssetUrlForCompare(raw);
          const asb = extractAsbToken(raw);
          if (norm && !prevUrls.has(norm) && (!asb || !prevAsb.has(asb))) return true;
          if (!targetName && !targetStem) return false;
          const labels = [
            opt.querySelector('.asset-title')?.textContent || '',
            opt.getAttribute('aria-label') || '',
            opt.getAttribute('title') || '',
            img?.getAttribute('alt') || '',
            readCleanElementText(opt),
          ];
          return labels.some((lbl) => matchesAssetFileName(lbl, targetName, targetStem));
        });
        if (newestOption) {
          const res = await selectPickerOptionAndMount(picker, newestOption, frameRole, 4500);
          if (res.mounted) return res;
        } else {
          closeAssetPickerOverlay();
        }
      }
    }
    await sleep(250);
  }

  closeAssetPickerOverlay();
  return { mounted: false, mediaId: null, src: null };
}
