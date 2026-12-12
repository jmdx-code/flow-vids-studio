import type { AspectRatio } from '../../../shared/platform-models.js';
import { buildDismissPopupsScript } from '../popup-dismiss.js';
import {
  VIDS_MIN_DURATION_SEC,
  clampVidsDurationSec,
} from './vids-parsers.js';

const VIDS_VISIBLE_FILTER_FN = `
  const isVisibleNode = (el) => {
    if (!el || !el.isConnected) return false;
    if (el.classList && el.classList.contains('templates-view-container-hidden')) return false;
    if (typeof el.closest === 'function' && el.closest('.templates-view-container-hidden')) return false;
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
    const st = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
    if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) return false;
    if (typeof el.getBoundingClientRect === 'function') {
      const r = el.getBoundingClientRect();
      return r.width > 4 && r.height > 4;
    }
    return true;
  };
`;

const VIDS_PROMO_VIDEO_RE_JS =
  `/(?:gstatic\\.com\\/.*\\/(?:likeness|promo|onboarding|template|inspiration)|inspirationgallery|flow_alert_sphere)/i`;

/**
 * Pure read-only DOM probe script for Google Vids.
 * Contains ZERO prototype mutations and ZERO network API overrides.
 */
export function buildVidsProbeScript(): string {
  return `(() => {
    const EMAIL_RE = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,})/;
    let email = null;

    const meta = document.querySelector('meta[name="og-profile-acct"]');
    if (meta && meta.getAttribute('content')) {
      const m = meta.getAttribute('content').match(EMAIL_RE);
      if (m) email = m[1];
    }
    if (!email && typeof window !== 'undefined' && window.WIZ_global_data && typeof window.WIZ_global_data.oPEP7c === 'string') {
      const m = window.WIZ_global_data.oPEP7c.match(EMAIL_RE);
      if (m) email = m[1];
    }
    if (!email) {
      const labeled = document.querySelector('[aria-label*="@"]');
      if (labeled) {
        const m = String(labeled.getAttribute('aria-label') || '').match(EMAIL_RE);
        if (m) email = m[1];
      }
    }

    ${VIDS_VISIBLE_FILTER_FN}

    const sidebar = document.querySelector(
      '.appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarSidebarContent, .appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarWideSideSheet'
    );
    const sidebarOpen = Boolean(sidebar && sidebar.getBoundingClientRect().width > 100);

    const editor = document.querySelector(
      'div.promptTextAreaPromptRichTextInputInternal[contenteditable="true"], [jsname="ZeIRi"][role="textbox"]'
    );
    const editorReady = Boolean(editor && isVisibleNode(editor));

    const activeTabEl = document.querySelector(
      'button.collapsiblePromptBoxTabButton[aria-selected="true"], button.collapsiblePromptBoxTabButton.javascriptMaterialdesignGm3WizTabsPrimary-tab--active'
    );
    const activeTab = activeTabEl ? String(activeTabEl.textContent || '').trim() : null;

    const genBtn = document.querySelector(
      'button[data-idom-class="collapsiblePromptBoxGenerateButton"], .collapsiblePromptBoxGenerateButton, button[aria-label="生成"], button[aria-label="Generate" i]'
    );
    const generateButtonDisabled = Boolean(
      !genBtn || genBtn.disabled || genBtn.getAttribute('aria-disabled') === 'true'
    );

    const settingsBtn = document.querySelector(
      'button[data-idom-class*="MenubuttonGenerationSettingsButton"], button.appsDocsAiGenerativeaiVideoUiSidebarWizVideogencreationviewMenubuttonsMenubuttonGenerationSettingsButton, button[aria-label^="生成设置"], button[aria-label^="生成設定"], button[aria-label^="Generation settings" i]'
    );
    const settingsText = settingsBtn ? String(settingsBtn.textContent || '').replace(/\\s+/g, ' ').trim() : null;

    const bannerTexts = [];
    const errorNodes = document.querySelectorAll(
      '[role="alert"], .appsDocsAiGenerativeaiVideoUiSidebarWizFailedvideogenerationthumbnailErrorMessage, .docs-gm-snackbar, .appsElementsStackingSnackbarContainer, .appsDocsAiGenerativeaiVideoUiSidebarWizQuotaBanner'
    );
    for (const node of errorNodes) {
      if (!isVisibleNode(node)) continue;
      const txt = String(node.textContent || '').replace(/\\s+/g, ' ').trim();
      if (txt) bannerTexts.push(txt);
    }

    const titleInput = document.querySelector('input.docs-title-input');
    const documentTitle = titleInput ? String(titleInput.value || '') : String(document.title || '');

    return {
      url: location.href,
      authRedirect: location.hostname === 'accounts.google.com',
      inEditor: new RegExp('/videos/d/[^/?#]+', 'i').test(String(location.pathname || '')),
      email,
      sidebarOpen,
      editorReady,
      activeTab,
      generateButtonDisabled,
      settingsText,
      quotaBannerText: bannerTexts.join(' | '),
      documentTitle,
    };
  })()`;
}

/**
 * Pure DOM script to ensure the Vids AI Video sidebar is open, select the appropriate tab
 * (`添加动画 / Animate` when a start frame is supplied, `创建 / Create` for text-to-video),
 * and clear stale prompt/image state.
 */
export function buildVidsPrepareSidebarScript(hasStartImage: boolean): string {
  return `(async () => {
    const hasStartImage = ${JSON.stringify(hasStartImage)};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    ${VIDS_VISIBLE_FILTER_FN}

    const entryBtns = Array.from(
      document.querySelectorAll('button.appsDocsGettingStartedEntryPointSelectionViewButton.videogen')
    );
    for (const btn of entryBtns) {
      if (isVisibleNode(btn)) {
        btn.click();
        await sleep(500);
        break;
      }
    }

    const welcomeDialogs = Array.from(
      document.querySelectorAll(
        '#insertabletemplates-dialog-notforstyling[role="dialog"], [role="dialog"][aria-label="开始"], [role="dialog"][aria-label="Get started" i]'
      )
    );
    for (const welcomeDialog of welcomeDialogs) {
      if (!isVisibleNode(welcomeDialog)) continue;
      const entryBtn = welcomeDialog.querySelector('button.appsDocsGettingStartedEntryPointSelectionViewButton.videogen');
      if (entryBtn) entryBtn.click();
      else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      await sleep(450);
    }

    const isSidebarOpen = () => {
      const sb = document.querySelector(
        '.appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarSidebarContent, .appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarWideSideSheet'
      );
      return Boolean(sb && sb.getBoundingClientRect().width > 100);
    };

    if (!isSidebarOpen()) {
      const railBtn =
        document.getElementById('content-library-rail-video-generation-element') ||
        document.querySelector('[aria-label*="AI video" i], [aria-label*="AI 视频"], [aria-label*="AI 影片"], [aria-label*="生成 AI 视频片段"]');
      if (railBtn) {
        railBtn.click();
        for (let i = 0; i < 10 && !isSidebarOpen(); i++) {
          await sleep(400);
        }
      }
    }

    const toggleBtn = document.querySelector('button.collapsiblePromptBoxToggleExpansionButton');
    const container = document.querySelector('.collapsiblePromptBoxContainerWithTabs');
    if (container && !container.classList.contains('collapsiblePromptBoxContainerWithTabsExpanded') && toggleBtn) {
      toggleBtn.click();
      await sleep(350);
    }

    const tabs = Array.from(
      document.querySelectorAll('button.collapsiblePromptBoxTabButton[role="tab"], button.collapsiblePromptBoxTabButton')
    ).filter((b) => isVisibleNode(b));
    let activeTabLabel = null;
    if (tabs.length > 0) {
      const animateRe = /(添加动画|加入動畫|新增動畫|動畫|动画|Animate|Add animation)/i;
      const createRe = /(建立|创建|創建|Create|Generate)/i;
      const isEnabledTab = (b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true';
      const targetTab = hasStartImage
        ? tabs.find((b) => isEnabledTab(b) && (animateRe.test(String(b.textContent || '')) || animateRe.test(String(b.getAttribute('aria-label') || '')))) ||
          tabs.find((b, idx) => idx >= 2 && isEnabledTab(b)) ||
          tabs.find((b) => isEnabledTab(b)) ||
          tabs[0]
        : tabs.find((b) => isEnabledTab(b) && (createRe.test(String(b.textContent || '')) || createRe.test(String(b.getAttribute('aria-label') || '')))) ||
          tabs.find((b) => isEnabledTab(b)) ||
          tabs[0];
      if (targetTab) {
        const isSelected =
          targetTab.getAttribute('aria-selected') === 'true' ||
          targetTab.classList.contains('javascriptMaterialdesignGm3WizTabsPrimary-tab--active');
        if (!isSelected) {
          targetTab.click();
          for (let i = 0; i < 8; i++) {
            await sleep(200);
            if (
              targetTab.getAttribute('aria-selected') === 'true' ||
              targetTab.classList.contains('javascriptMaterialdesignGm3WizTabsPrimary-tab--active')
            ) {
              break;
            }
          }
        }
        activeTabLabel = String(targetTab.textContent || '').replace(/\\s+/g, ' ').trim() || null;
      }
    }

    const clearBtn = document.querySelector('button.promptTextAreaMenuBarClearLabel');
    if (clearBtn && !clearBtn.disabled && clearBtn.getAttribute('aria-disabled') !== 'true' && isVisibleNode(clearBtn)) {
      clearBtn.click();
      await sleep(250);
    }

    const removeImgBtn = document.querySelector(
      'button.removeInputButtonButton, .removeInputButtonContainer button, button[aria-label*="Remove" i], button[aria-label="移除图片"], button[aria-label="移除圖片"]'
    );
    if (removeImgBtn && isVisibleNode(removeImgBtn)) {
      removeImgBtn.click();
      await sleep(250);
    }

    const editor = document.querySelector(
      'div.promptTextAreaPromptRichTextInputInternal[contenteditable="true"], [jsname="ZeIRi"][role="textbox"]'
    );
    return {
      ok: Boolean(editor),
      sidebarOpen: isSidebarOpen(),
      activeTab: activeTabLabel,
    };
  })()`;
}

/**
 * Pure DOM script to configure Vids aspect ratio (`9:16` / `16:9`) and duration slider
 * (dynamically reading slider min/max such as `3..15` and clamping requested duration `3..10s`).
 * Zero prototype mutations.
 */
export function buildVidsSettingsScript(params: {
  aspectRatio: AspectRatio;
  durationSec: number;
}): string {
  const clampedDuration = clampVidsDurationSec(params.durationSec);
  const wantPortrait = params.aspectRatio === '9:16';
  return `(async () => {
    const targetDuration = ${clampedDuration};
    const wantPortrait = ${JSON.stringify(wantPortrait)};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    ${VIDS_VISIBLE_FILTER_FN}

    const findSettingsBtn = () =>
      document.querySelector(
        'button[data-idom-class*="MenubuttonGenerationSettingsButton"], ' +
        'button.appsDocsAiGenerativeaiVideoUiSidebarWizVideogencreationviewMenubuttonsMenubuttonGenerationSettingsButton, ' +
        'button[aria-label^="生成设置"], button[aria-label^="生成設定"], button[aria-label^="Generation settings" i]'
      );

    const settingsBtn = findSettingsBtn();
    if (!settingsBtn) {
      return {
        ok: false,
        applied: false,
        changed: false,
        skipped: true,
        appliedDurationSec: null,
        appliedAspectRatio: null,
        error: 'Google Vids settings pill button not found',
      };
    }

    const pillTextBefore = String(settingsBtn.textContent || '').replace(/\\s+/g, ' ').trim();
    const parseDurationFromPill = (txt) => {
      const m = String(txt || '').match(/(\\d+)\\s*(?:秒|s|sec)/i);
      return m ? Number.parseInt(m[1], 10) : null;
    };

    const findOpenPopover = () => {
      const candidates = Array.from(
        document.querySelectorAll(
          '.javascriptMaterialdesignGm3WizMenuSurface-menu-surface--open[role="dialog"] .appsDocsAiGenerativeaiVideoUiSidebarWizVideogencreationviewMenubuttonsMenubuttonPopoverContainer, ' +
          '.appsDocsAiGenerativeaiVideoUiSidebarWizVideogencreationviewMenubuttonsMenubuttonPopoverContainer, ' +
          '.javascriptMaterialdesignGm3WizMenuSurface-menu-surface--open[role="dialog"]'
        )
      );
      return candidates.find((el) => isVisibleNode(el)) || null;
    };

    settingsBtn.click();
    let popover = null;
    for (let i = 0; i < 8; i++) {
      await sleep(180);
      popover = findOpenPopover();
      if (popover) break;
    }
    if (!popover) {
      settingsBtn.click();
      for (let i = 0; i < 6; i++) {
        await sleep(180);
        popover = findOpenPopover();
        if (popover) break;
      }
    }

    if (!popover) {
      return {
        ok: false,
        applied: false,
        changed: false,
        skipped: true,
        appliedDurationSec: parseDurationFromPill(pillTextBefore),
        appliedAspectRatio: null,
        pillTextBefore,
        error: 'Google Vids settings popover failed to open',
      };
    }

    let changed = false;
    let appliedAspectRatio = null;
    let appliedDurationSec = null;

    const portraitRe = /(竖屏|豎屏|直向|直式|9:16|Portrait)/i;
    const landscapeRe = /(横屏|橫屏|横向|橫向|橫式|16:9|Landscape)/i;
    const targetAspectRe = wantPortrait ? portraitRe : landscapeRe;

    const radioGroup = popover.querySelector(
      'div[role="radiogroup"][aria-label="宽高比"], ' +
      'div[role="radiogroup"][aria-label="寬高比"], ' +
      'div[role="radiogroup"][aria-label*="Aspect ratio" i], ' +
      '.appsDocsAiGenerativeaiVideoUiSidebarWizVideogencreationviewMenubuttonsMenubuttonSelectionButtonGroup[role="radiogroup"], ' +
      '.appsDocsAiGenerativeaiVideoUiSidebarWizVideogencreationviewMenubuttonsMenubuttonAspectRatioButtonGroup'
    );
    const aspectBtns = Array.from(
      (radioGroup || popover).querySelectorAll('button[role="radio"]')
    );
    const labelOfBtn = (b) =>
      String(b.textContent || '') + ' ' + String(b.getAttribute('aria-label') || '');
    const targetAspectBtn = aspectBtns.find((b) => targetAspectRe.test(labelOfBtn(b)));
    if (targetAspectBtn) {
      if (targetAspectBtn.getAttribute('aria-checked') !== 'true') {
        targetAspectBtn.click();
        changed = true;
        await sleep(220);
      }
    }
    const checkedAspectBtn = aspectBtns.find((b) => b.getAttribute('aria-checked') === 'true');
    if (checkedAspectBtn) {
      const lbl = labelOfBtn(checkedAspectBtn);
      if (portraitRe.test(lbl)) appliedAspectRatio = '9:16';
      else if (landscapeRe.test(lbl)) appliedAspectRatio = '16:9';
    }

    const sliderInput = popover.querySelector(
      'input.javascriptMaterialdesignGm3WizSlider-slider__input[type="range"], input[type="range"][role="slider"], input[type="range"]'
    );
    if (sliderInput) {
      const rawMin = Number(sliderInput.getAttribute('min') ?? sliderInput.min ?? ${VIDS_MIN_DURATION_SEC});
      const rawMax = Number(sliderInput.getAttribute('max') ?? sliderInput.max ?? 15);
      const sliderMin = Number.isFinite(rawMin) ? rawMin : ${VIDS_MIN_DURATION_SEC};
      const sliderMax = Number.isFinite(rawMax) && rawMax > sliderMin ? rawMax : 15;
      const desiredDuration = Math.min(sliderMax, Math.max(sliderMin, targetDuration));
      const beforeVal = Number(sliderInput.value || sliderInput.getAttribute('aria-valuenow') || NaN);
      const sliderDisabled = Boolean(
        sliderInput.disabled || sliderInput.getAttribute('aria-disabled') === 'true'
      );

      if (!sliderDisabled) {
        const track = popover.querySelector('.javascriptMaterialdesignGm3WizSlider-slider__track');
        if (track) {
          const rect = track.getBoundingClientRect();
          if (rect.width > 20) {
            const ratio = (desiredDuration - sliderMin) / (sliderMax - sliderMin);
            const clientX = Math.round(rect.left + Math.max(0, Math.min(1, ratio)) * rect.width);
            const clientY = Math.round(rect.top + rect.height / 2);
            const pInit = { bubbles: true, cancelable: true, view: window, clientX, clientY, pointerId: 1, isPrimary: true };
            track.dispatchEvent(new PointerEvent('pointerdown', pInit));
            track.dispatchEvent(new PointerEvent('pointermove', pInit));
            track.dispatchEvent(new PointerEvent('pointerup', pInit));
            track.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window, clientX, clientY }));
            await sleep(150);
          }
        }

        if (Number(sliderInput.value) !== desiredDuration) {
          sliderInput.value = String(desiredDuration);
          sliderInput.setAttribute('value', String(desiredDuration));
          sliderInput.dispatchEvent(new Event('input', { bubbles: true }));
          sliderInput.dispatchEvent(new Event('change', { bubbles: true }));
          await sleep(120);
        }

        const currentVal = Number(sliderInput.value || sliderInput.getAttribute('aria-valuenow') || NaN);
        if (Number.isFinite(currentVal) && currentVal !== desiredDuration && typeof sliderInput.focus === 'function') {
          sliderInput.focus();
          const steps = Math.min(16, Math.abs(Math.round(desiredDuration - currentVal)));
          const key = desiredDuration > currentVal ? 'ArrowRight' : 'ArrowLeft';
          for (let s = 0; s < steps; s++) {
            sliderInput.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }));
            sliderInput.dispatchEvent(new KeyboardEvent('keyup', { key, code: key, bubbles: true, cancelable: true }));
          }
          await sleep(150);
        }
      }

      const afterVal = Number(sliderInput.value || sliderInput.getAttribute('aria-valuenow') || NaN);
      appliedDurationSec = Number.isFinite(afterVal) ? afterVal : desiredDuration;
      if (Number.isFinite(beforeVal) && appliedDurationSec !== beforeVal) {
        changed = true;
      }
    }

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    await sleep(160);
    if (findOpenPopover()) {
      settingsBtn.click();
      await sleep(150);
    }

    const pillTextAfter = String(settingsBtn.textContent || '').replace(/\\s+/g, ' ').trim();
    if (pillTextAfter && pillTextAfter !== pillTextBefore) {
      changed = true;
    }
    if (appliedDurationSec === null) {
      appliedDurationSec = parseDurationFromPill(pillTextAfter) ?? parseDurationFromPill(pillTextBefore) ?? targetDuration;
    }
    if (!appliedAspectRatio) {
      if (portraitRe.test(pillTextAfter)) appliedAspectRatio = '9:16';
      else if (landscapeRe.test(pillTextAfter)) appliedAspectRatio = '16:9';
    }

    return {
      ok: true,
      applied: true,
      changed,
      skipped: false,
      appliedDurationSec,
      appliedAspectRatio,
      pillTextBefore,
      pillTextAfter,
    };
  })()`;
}

export function buildVidsDismissPopupsScript(): string {
  return buildDismissPopupsScript({
    platform: 'vids',
    closeTransientOverlays: false,
    acceptCropSave: false,
  });
}

export function buildVidsCheckImagePreviewScript(): string {
  return `(() => {
    ${VIDS_VISIBLE_FILTER_FN}
    const img = document.querySelector('img.inputPreviewItemPreview, .inputPreviewItemPreviewContainer img');
    if (img && isVisibleNode(img)) {
      const rect = img.getBoundingClientRect();
      const src = img.currentSrc || img.getAttribute('src') || img.src || '';
      if (rect.width > 8 && rect.height > 8 && src.length > 10) {
        return { previewReady: true };
      }
    }
    const containers = Array.from(
      document.querySelectorAll(
        '.collapsiblePromptBoxContainerWithTabs, .videoGenCreationViewFileInputsContainer, .appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarSidebarContent, .appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarWideSideSheet',
      ),
    );
    for (const root of containers) {
      if (!isVisibleNode(root)) continue;
      const imgs = Array.from(root.querySelectorAll('img'));
      for (const candidate of imgs) {
        if (!isVisibleNode(candidate)) continue;
        const r = candidate.getBoundingClientRect();
        if (r.width < 20 || r.height < 20) continue;
        const src = (candidate.currentSrc || candidate.getAttribute('src') || candidate.src || '').toLowerCase();
        if (
          src.length > 10 &&
          !src.includes('inspirationgallery') &&
          !src.includes('flow_alert_sphere') &&
          !src.includes('googleusercontent.com/a/') &&
          !src.includes('likeness') &&
          !src.includes('gstatic.com/s/i/')
        ) {
          return { previewReady: true };
        }
      }
      const removeBtn = root.querySelector(
        'button.removeInputButtonButton, .removeInputButtonContainer button, button[aria-label*="移除图片"], button[aria-label*="移除圖片"], button[aria-label*="Remove" i]',
      );
      if (removeBtn && isVisibleNode(removeBtn)) {
        const br = removeBtn.getBoundingClientRect();
        if (br.width > 0 && br.height > 0) {
          return { previewReady: true };
        }
      }
    }
    return { previewReady: false };
  })()`;
}

export function buildVidsInspectSubmitButtonScript(): string {
  return `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    ${VIDS_VISIBLE_FILTER_FN}

    const container = document.querySelector('.collapsiblePromptBoxContainerWithTabs');
    const toggleBtn = document.querySelector('button.collapsiblePromptBoxToggleExpansionButton');
    if (container && !container.classList.contains('collapsiblePromptBoxContainerWithTabsExpanded') && toggleBtn) {
      toggleBtn.click();
      await sleep(300);
    }

    const findBtn = () => {
      const candidates = Array.from(
        document.querySelectorAll(
          'button[data-idom-class="collapsiblePromptBoxGenerateButton"], .collapsiblePromptBoxGenerateButton, button[aria-label="生成"], button[aria-label="Generate" i]'
        )
      );
      return candidates.find((b) => isVisibleNode(b)) || candidates[0] || null;
    };

    const btn = findBtn();
    if (!btn) {
      return {
        ready: false,
        visible: false,
        disabled: true,
        error: 'Google Vids generate button not found',
      };
    }

    const visible = isVisibleNode(btn);
    const disabled = Boolean(btn.disabled || btn.getAttribute('aria-disabled') === 'true');
    if (!visible || disabled) {
      return {
        ready: false,
        visible,
        disabled,
        error: !visible ? 'Google Vids generate button is hidden' : 'Google Vids generate button is disabled',
      };
    }

    if (typeof btn.scrollIntoView === 'function') {
      btn.scrollIntoView({ block: 'center', inline: 'center' });
    }
    const rect = btn.getBoundingClientRect();
    return {
      ready: rect.width > 4 && rect.height > 4,
      visible: true,
      disabled: false,
      cx: Math.round(rect.left + rect.width / 2),
      cy: Math.round(rect.top + rect.height / 2),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  })()`;
}

export function buildVidsPostClickVerifyScript(baseline: {
  genIds: string[];
  failedCount: number;
  alertTexts?: string[];
}): string {
  return `(() => {
    ${VIDS_VISIBLE_FILTER_FN}
    const baseGenIds = new Set(${JSON.stringify(baseline.genIds ?? [])});
    const baseFailedCount = ${baseline.failedCount ?? 0};
    const baseAlerts = new Set(${JSON.stringify(baseline.alertTexts ?? [])});

    const failedCards = Array.from(
      document.querySelectorAll('.appsDocsAiGenerativeaiVideoUiSidebarWizFailedvideogenerationthumbnailContainer')
    ).filter((c) => isVisibleNode(c));
    if (failedCards.length > baseFailedCount) {
      const latest = failedCards[failedCards.length - 1];
      const msgEl = latest?.querySelector('.appsDocsAiGenerativeaiVideoUiSidebarWizFailedvideogenerationthumbnailErrorMessage');
      const errorText = String(msgEl?.textContent || latest?.textContent || 'Vids generation failed').trim();
      return { accepted: true, failed: true, errorText, reason: 'failed_card' };
    }

    const alerts = Array.from(
      document.querySelectorAll(
        '[role="alert"], .docs-gm-snackbar, .appsElementsStackingSnackbarContainer, .appsDocsAiGenerativeaiVideoUiSidebarWizQuotaBanner'
      )
    ).filter((el) => isVisibleNode(el));
    for (const alert of alerts) {
      const txt = String(alert.textContent || '').replace(/\\s+/g, ' ').trim();
      if (txt && !baseAlerts.has(txt) && /(?:limit|quota|上限|配额|配額|policy|违反|429|401|403|50[0234])/i.test(txt)) {
        return { accepted: true, failed: true, errorText: txt, reason: 'alert_banner' };
      }
    }

    const genCards = Array.from(document.querySelectorAll('[data-generation-id]')).filter((el) => isVisibleNode(el));
    for (const card of genCards) {
      const gid = card.getAttribute('data-generation-id');
      if (gid && !baseGenIds.has(gid)) {
        return { accepted: true, failed: false, reason: 'new_generation_card' };
      }
    }

    const hasProgress = Array.from(
      document.querySelectorAll(
        '[role="progressbar"], mat-spinner, mat-progress-bar, .appsDocsAiGenerativeaiVideoUiSidebarWizGeneratingvideogenerationthumbnailContainer'
      )
    ).some((el) => isVisibleNode(el));
    if (hasProgress) {
      return { accepted: true, failed: false, reason: 'progress_indicator' };
    }

    const btn = document.querySelector(
      'button[data-idom-class="collapsiblePromptBoxGenerateButton"], .collapsiblePromptBoxGenerateButton, button[aria-label="生成"], button[aria-label="Generate" i]'
    );
    if (btn && (btn.disabled || btn.getAttribute('aria-disabled') === 'true')) {
      return { accepted: true, failed: false, reason: 'button_busy_disabled' };
    }

    const editor = document.querySelector(
      'div.promptTextAreaPromptRichTextInputInternal[contenteditable="true"], [jsname="ZeIRi"][role="textbox"]'
    );
    if (editor && String(editor.textContent || '').trim().length === 0) {
      return { accepted: true, failed: false, reason: 'prompt_cleared' };
    }

    return { accepted: false, failed: false };
  })()`;
}

export function buildVidsWaitAndSubmitScript(): string {
  return `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const container = document.querySelector('.collapsiblePromptBoxContainerWithTabs');
    const toggleBtn = document.querySelector('button.collapsiblePromptBoxToggleExpansionButton');
    if (container && !container.classList.contains('collapsiblePromptBoxContainerWithTabsExpanded') && toggleBtn) {
      toggleBtn.click();
      await sleep(350);
    }
    const findBtn = () =>
      document.querySelector(
        'button.collapsiblePromptBoxGenerateButton, button[data-idom-class="collapsiblePromptBoxGenerateButton"], button[aria-label="生成"], button[aria-label="Generate" i]'
      );
    for (let i = 0; i < 16; i++) {
      const btn = findBtn();
      if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
        btn.click();
        return { ok: true };
      }
      await sleep(500);
    }
    const btn = findBtn();
    if (!btn) return { ok: false, error: 'Google Vids generate button not found' };
    return { ok: false, error: 'Google Vids generate button is disabled' };
  })()`;
}

export function buildVidsInjectPromptScript(promptText: string): string {
  return `(() => {
    const prompt = ${JSON.stringify(promptText)};
    const editor = document.querySelector(
      'div.promptTextAreaPromptRichTextInputInternal[contenteditable="true"], [jsname="ZeIRi"][role="textbox"]'
    );
    if (!editor) return { ok: false, error: 'Google Vids prompt editor not found' };
    editor.focus();
    editor.textContent = prompt;
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: prompt, inputType: 'insertText' }));
    const actual = String(editor.textContent || '').trim();
    return { ok: actual.length > 0, length: actual.length, matched: actual === prompt.trim() };
  })()`;
}

export function buildVidsSnapshotScript(): string {
  return `(() => {
    ${VIDS_VISIBLE_FILTER_FN}
    const PROMO_RE = ${VIDS_PROMO_VIDEO_RE_JS};
    const genIds = Array.from(document.querySelectorAll('[data-generation-id]'))
      .filter((el) => isVisibleNode(el))
      .map((el) => el.getAttribute('data-generation-id'))
      .filter(Boolean);
    const videoSrcs = Array.from(document.querySelectorAll('video'))
      .map((v) => v.currentSrc || v.getAttribute('src') || '')
      .filter((s) => s.startsWith('https://') && !PROMO_RE.test(s));
    const failedCount = Array.from(
      document.querySelectorAll('.appsDocsAiGenerativeaiVideoUiSidebarWizFailedvideogenerationthumbnailContainer')
    ).filter((el) => isVisibleNode(el)).length;
    return { genIds, videoSrcs, failedCount };
  })()`;
}

export function buildVidsPollScript(baseline: {
  genIds: string[];
  videoSrcs: string[];
  failedCount: number;
}): string {
  return `(() => {
    ${VIDS_VISIBLE_FILTER_FN}
    const PROMO_RE = ${VIDS_PROMO_VIDEO_RE_JS};
    const baseGenIds = new Set(${JSON.stringify(baseline.genIds)});
    const baseSrcs = new Set(${JSON.stringify(baseline.videoSrcs)});
    const baseFailedCount = ${baseline.failedCount};

    const failedCards = Array.from(
      document.querySelectorAll('.appsDocsAiGenerativeaiVideoUiSidebarWizFailedvideogenerationthumbnailContainer')
    ).filter((el) => isVisibleNode(el));
    if (failedCards.length > baseFailedCount) {
      const latest = failedCards[failedCards.length - 1];
      const msgEl = latest?.querySelector('.appsDocsAiGenerativeaiVideoUiSidebarWizFailedvideogenerationthumbnailErrorMessage');
      const errorText = String(msgEl?.textContent || latest?.textContent || 'Vids generation failed').trim();
      return { ready: false, failed: true, errorText, mediaId: null, url: null };
    }

    const alerts = Array.from(
      document.querySelectorAll(
        '[role="alert"], .docs-gm-snackbar, .appsElementsStackingSnackbarContainer, .appsDocsAiGenerativeaiVideoUiSidebarWizQuotaBanner'
      )
    );
    for (const alert of alerts) {
      if (!isVisibleNode(alert)) continue;
      const txt = String(alert.textContent || '').trim();
      if (txt && /(?:limit|quota|上限|配额|配額|policy|违反)/i.test(txt)) {
        return { ready: false, failed: true, errorText: txt, mediaId: null, url: null };
      }
    }

    const successCards = Array.from(
      document.querySelectorAll(
        '.appsDocsAiGenerativeaiVideoUiSidebarWizSuccessfulvideogenerationthumbnailVideoGenerationThumbnailWithPromptContainer[data-generation-id], [data-generation-id]'
      )
    );
    for (const card of successCards) {
      if (!isVisibleNode(card)) continue;
      const gid = card.getAttribute('data-generation-id');
      const vid = card.querySelector('video');
      const src = vid ? (vid.currentSrc || vid.getAttribute('src') || '') : '';
      if (
        src.startsWith('https://') &&
        !PROMO_RE.test(src) &&
        ((gid && !baseGenIds.has(gid)) || !baseSrcs.has(src))
      ) {
        return { ready: true, failed: false, errorText: null, mediaId: gid || null, url: src };
      }
    }

    return { ready: false, failed: false, errorText: null, mediaId: null, url: null };
  })()`;
}

export function buildVidsScanCardsScript(maxCards = 24): string {
  return `(() => {
    ${VIDS_VISIBLE_FILTER_FN}
    const PROMO_RE = ${VIDS_PROMO_VIDEO_RE_JS};
    const limit = ${Math.max(1, Math.min(60, Math.round(maxCards)))};
    const cards = [];
    const seenSrcs = new Set();
    const seenIds = new Set();

    const genCards = Array.from(
      document.querySelectorAll(
        '.appsDocsAiGenerativeaiVideoUiSidebarWizSuccessfulvideogenerationthumbnailVideoGenerationThumbnailWithPromptContainer[data-generation-id], [data-generation-id]'
      )
    );
    for (const card of genCards) {
      if (cards.length >= limit) break;
      if (!isVisibleNode(card)) continue;
      const gid = String(card.getAttribute('data-generation-id') || '').trim() || null;
      if (gid) {
        if (seenIds.has(gid)) continue;
        seenIds.add(gid);
      }
      const vid = card.querySelector('video');
      const rawSrc = vid ? String(vid.currentSrc || vid.getAttribute('src') || '').trim() : '';
      const validSrc = rawSrc.startsWith('https://') && !PROMO_RE.test(rawSrc) ? rawSrc : null;
      if (validSrc) seenSrcs.add(validSrc);
      const isFailed = card.classList.contains('appsDocsAiGenerativeaiVideoUiSidebarWizFailedvideogenerationthumbnailContainer');
      const hasProg = Boolean(card.querySelector('[role="progressbar"], mat-spinner, mat-progress-bar'));
      const promptTxt = String(card.getAttribute('data-prompt') || card.getAttribute('aria-label') || '').trim() || null;
      cards.push({
        generationId: gid,
        mediaId: gid,
        videoSrc: validSrc,
        prompt: promptTxt,
        inProgress: !isFailed && (hasProg || (Boolean(gid) && !validSrc)),
        failed: isFailed,
      });
    }

    const sidebar = document.querySelector(
      '.appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarSidebarContent, .appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarWideSideSheet'
    );
    if (sidebar && isVisibleNode(sidebar)) {
      for (const v of Array.from(sidebar.querySelectorAll('video'))) {
        if (cards.length >= limit) break;
        if (!isVisibleNode(v)) continue;
        const src = String(v.currentSrc || v.getAttribute('src') || '').trim();
        if (!src.startsWith('https://') || PROMO_RE.test(src) || seenSrcs.has(src)) continue;
        seenSrcs.add(src);
        cards.push({
          generationId: null,
          mediaId: null,
          videoSrc: src,
          prompt: null,
          inProgress: false,
          failed: false,
        });
      }
    }

    const errorCount = Array.from(
      document.querySelectorAll('.appsDocsAiGenerativeaiVideoUiSidebarWizFailedvideogenerationthumbnailContainer')
    ).filter((el) => isVisibleNode(el)).length;

    return {
      url: String(location.href || ''),
      cards,
      errorCount,
    };
  })()`;
}

export function buildVidsStartFrameDropPointScript(): string {
  return `(() => {
    const target =
      document.querySelector('.promptTextAreaPromptRichTextInput') ||
      document.querySelector('.videoGenCreationViewFileInputsContainer') ||
      document.querySelector('.videoGenCreationViewFileInputsContainerV2') ||
      document.querySelector('.collapsiblePromptBoxContainerWithTabs');
    if (!target) return { x: 1120, y: 360 };
    const r = target.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(r.height / 2, 48)) };
  })()`;
}

export function buildVidsClickAddImageScript(): string {
  return `(() => {
    ${VIDS_VISIBLE_FILTER_FN}
    const candidates = Array.from(
      document.querySelectorAll(
        'button[aria-label="添加图片"], button[aria-label="加入圖片"], button[aria-label="新增圖片"], button[aria-label="Add image" i], button[data-idom-class*="videoGenCreationViewFileInputsInputSelectButton"]',
      ),
    );
    const btn = candidates.find((b) => isVisibleNode(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true') || candidates[0] || null;
    if (!btn) return { clicked: false };
    btn.click();
    return { clicked: true };
  })()`;
}

export function buildVidsUploadTriggerScript(): string {
  return `(() => {
    ${VIDS_VISIBLE_FILTER_FN}
    const popover = document.querySelector('.flixStashPopoverPopover .flixStashPopoverCard, .flixStashPopoverCard, .flixStashPopoverPopover');
    const root = popover || document;
    const candidates = Array.from(
      root.querySelectorAll(
        'button[aria-label="上传"], button[aria-label="上傳"], button[aria-label="Upload" i], button[aria-label*="Upload" i]',
      ),
    );
    const btn = candidates.find((b) => isVisibleNode(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true') || candidates[0] || null;
    if (btn) {
      btn.click();
      return true;
    }
    const inputs = Array.from(root.querySelectorAll('input[type="file"]'));
    const lastInput = inputs[inputs.length - 1];
    if (lastInput && typeof lastInput.click === 'function') {
      lastInput.click();
      return true;
    }
    return false;
  })()`;
}

export function buildVidsFocusAndClearPromptScript(): string {
  return `(() => {
    const editor = document.querySelector(
      'div.promptTextAreaPromptRichTextInputInternal[contenteditable="true"], [jsname="ZeIRi"][role="textbox"]',
    );
    if (!editor) return { focused: false };
    editor.focus();
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    try {
      document.execCommand('delete', false);
    } catch {
      editor.textContent = '';
    }
    if ((editor.textContent || '').trim().length > 0) {
      editor.textContent = '';
    }
    try {
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: '', inputType: 'deleteContentBackward' }));
    } catch {}
    return { focused: true };
  })()`;
}

export function buildVidsCheckPromptTextScript(): string {
  return `(() => {
    const editor = document.querySelector(
      'div.promptTextAreaPromptRichTextInputInternal[contenteditable="true"], [jsname="ZeIRi"][role="textbox"]',
    );
    if (!editor) return { hasText: false, length: 0 };
    const txt = String(editor.textContent || '').trim();
    return { hasText: txt.length > 0, length: txt.length };
  })()`;
}
