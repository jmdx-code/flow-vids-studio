/**
 * Google Flow gate, account, credit probing, workspace navigation & benign popup helpers.
 * CRITICAL: Zero `document`/`window`/`MutationObserver`/`setInterval` at top-level evaluation.
 */
import {
  clickElementWithPointer,
  dispatchEscapeKey,
  fastYield,
  isDisabledButton,
  isVisibleElement,
  makeCodedError,
  queryAllSafe,
  queryFirstSafe,
  readEmailFromDom,
  sleep,
  waitForCondition,
} from '../shared/dom-runtime.js';
import { ACCESS_DENIED_RE, generationLimitKind } from '../../../src/shared/browser-prompts.js';
import { detectAuthOrVerificationGate } from '../shared/safety-gate.js';
import {
  dismissBenignDialogs,
  type DismissBenignDialogsResult,
} from '../shared/dialog-dismiss.js';

const MAX_CREDITS = 100_000;

export interface FlowModelPolicyParams {
  primaryModelId?: string | null;
  fallbackModelId?: string | null;
  locked?: boolean;
  ultraLockUnlimited?: boolean;
  requireZeroCredits?: boolean;
  skipModelProbeIfCached?: boolean;
}

export interface ProbedFlowModelRecord {
  id: string | null;
  label: string;
  available: boolean;
  creditCost: number | null;
  creditCostText: string | null;
  supportedDurations?: number[];
  hasDurationControl?: boolean;
  isSelected?: boolean;
  isUnlimited?: boolean;
}

export interface FlowModelProbeSummary {
  activeModelId: string | null;
  activeModelLabel: string | null;
  activeModelCost: number | null;
  activeDurations: number[];
  hasDurationControl: boolean | null;
  activeDurationSec: number | null;
  activeResolution: '720p' | '1080p' | null;
  probedModels: ProbedFlowModelRecord[];
  planTier: 'ultra' | 'pro' | 'plus' | 'free' | 'unknown';
}

export function parseCreditString(rawText: string, requireKeyword: boolean): number | null {
  if (typeof rawText !== 'string') return null;
  const norm = rawText.replace(/\s+/g, ' ').trim();
  if (!norm) return null;
  const hasKeyword = /(?:credits?|points?|(?:个|個)?(?:点数|點數|积分|積分)|\d\s*點|크레딧)/i.test(norm);
  if (requireKeyword && !hasKeyword) return null;
  if (/(?:^|[^\w])-\s*\d/.test(norm)) return null;
  const m = norm.match(/(\d{1,3}(?:,\d{3})+|\d+)/);
  if (!m || !m[1]) return null;
  const n = Number.parseInt(m[1].replace(/,/g, ''), 10);
  if (!Number.isFinite(n) || n < 0 || n >= MAX_CREDITS) return null;
  return n;
}

export function detectGateError(): void {
  detectAuthOrVerificationGate({
    useNonGridBodyText: true,
    verificationMessage: '触发安全验证或异常活动检测，请在浏览器中手动处理',
    loginMessage: 'Google 账号未登录，请先在浏览器窗口完成登录',
  });
  // Only an active modal can block the editor here. Old failed tiles belong to their own jobs.
  for (const dialog of queryAllSafe(document, '[role="dialog"], [role="alertdialog"], mat-dialog-container, dialog[open]')) {
    if (!isVisibleElement(dialog)) continue;
    const text = String((dialog as HTMLElement).innerText || dialog.textContent || '').trim();
    if (!text || text.length > 1500) continue;
    if (ACCESS_DENIED_RE.test(text)) throw makeCodedError('ACCESS_DENIED', '当前账号缺少 Flow 使用权限');
    if (generationLimitKind(text)) throw makeCodedError('RATE_LIMITED', text.slice(0, 500));
    if (/insufficient (?:AI )?credits|积分不足|積分不足/i.test(text)) {
      throw makeCodedError('QUOTA_FULL', 'Flow 提示当前操作积分不足');
    }
  }

  const pathname = String(location.pathname || '');
  if (/^\/(?:fx\/tools\/flow\/)?age-restricted(?:\/|$)/i.test(pathname)) {
    throw makeCodedError('BUSINESS_ERROR', '该 Google 账号受年龄限制，无法使用 Google Flow');
  }
  if (/^\/(?:fx\/tools\/flow\/)?unsupported-country(?:\/|$)/i.test(pathname)) {
    throw makeCodedError('BUSINESS_ERROR', '当前网络 IP 或地区暂不支持 Google Flow，请切换支持地区节点后重试');
  }
  if (/^\/(?:fx\/tools\/flow\/)?unsupported-browser(?:\/|$)/i.test(pathname)) {
    throw makeCodedError('BUSINESS_ERROR', '当前浏览器环境不受 Google Flow 支持');
  }
  if (/^\/(?:fx\/tools\/flow\/)?unavailable(?:\/|$)/i.test(pathname)) {
    throw makeCodedError('BUSINESS_ERROR', 'Google Flow 服务暂不可用，请稍后重试');
  }
}

export function readCreditsRawFromDom(): { raw: string; requireKeyword: boolean } | null {
  const span = document.querySelector('span.credits-count');
  if (span?.textContent?.trim()) {
    return { raw: span.textContent.trim(), requireKeyword: false };
  }
  const link = document.querySelector('a.credits-link');
  if (link?.textContent?.trim()) {
    return { raw: link.textContent.trim(), requireKeyword: false };
  }
  const panel = document.querySelector('flow-account-panel');
  if (panel) {
    const nodes = Array.from(panel.querySelectorAll('span, div, a, p'));
    for (const el of nodes) {
      if (el.children.length > 2) continue;
      const text = String(el.textContent || '').trim();
      if (/(?:credits?|points?|(?:个|個)?(?:点数|點數|积分|積分)|\d\s*點|크레딧)/i.test(text) && /\d/.test(text)) {
        return { raw: text, requireKeyword: true };
      }
    }
  }
  return null;
}

export function hasAuthenticatedShell(): boolean {
  if (readEmailFromDom({ includeFlowAccountPanel: true })) return true;
  if (readCreditsRawFromDom()) return true;
  if (document.querySelector('flow-base-prompt-box, flow-projects-page, flow-banner')) return true;
  if (
    document.querySelector(
      'app-onboarding-dialog, flow-change-log-modal, #changelog-dialog, flow-upload-consent-dialog',
    )
  ) {
    return true;
  }
  if (
    document.querySelector(
      'div.header-user-button[role="button"], div.header-user-button, flow-header-user-icon [role="button"]',
    )
  ) {
    return true;
  }
  return false;
}

export function isProjectEditSubpage(pathname = String(location.pathname || '')): boolean {
  return /\/project\/[^/?#]+\/edit\b/i.test(pathname);
}

export function isProjectSubpage(pathname = String(location.pathname || '')): boolean {
  return /\/project\/[^/?#]+\/(?:edit|trash|tools|character|scene|collection)(?:\/|$)/i.test(pathname);
}

export function isAboutPage(pathname = String(location.pathname || '')): boolean {
  return /^\/about(?:\/)?$/i.test(pathname) || /\/tools\/flow\/about(?:\/)?$/i.test(pathname);
}

export function isAuxiliaryFlowRoute(pathname = String(location.pathname || '')): boolean {
  return (
    isAboutPage(pathname) ||
    /^\/(?:fx\/tools\/flow\/)?(?:flow\/about|changelogs|academy|lessons(?:\/|$)|workflows(?:\/|$)|privacy|credits-terms|settings|404)(?:\/|$)/i.test(
      pathname,
    )
  );
}

export function isProjectWorkspaceReady(): boolean {
  const pathname = String(location.pathname || '');
  if (isAuxiliaryFlowRoute(pathname) || isProjectSubpage(pathname)) return false;
  if (/\/project\/[^/?#]+(?:\/)?$/i.test(pathname)) return true;
  return Boolean(
    document.querySelector(
      'flow-base-prompt-box flow-ingredient-bar, flow-base-prompt-box flow-rich-text-editor .ProseMirror[contenteditable="true"]',
    ),
  );
}

export async function dismissFlowBenignPopups(options?: {
  acceptCropSave?: boolean;
  closeTransientOverlays?: boolean;
  maxPasses?: number;
}): Promise<DismissBenignDialogsResult> {
  return dismissBenignDialogs({
    platform: 'flow',
    acceptCropSave: options?.acceptCropSave,
    closeTransientOverlays: options?.closeTransientOverlays,
    maxPasses: options?.maxPasses,
    checkGate: detectGateError,
    onCloseTransientOverlays: async (recordDismiss) => {
      const staleAccount = queryFirstSafe(document, 'flow-account-panel');
      if (staleAccount && isVisibleElement(staleAccount)) {
        const closeBtn = queryFirstSafe(
          staleAccount,
          'button.close-btn, button.close-button',
        ) as HTMLElement | null;
        if (closeBtn && isVisibleElement(closeBtn) && !isDisabledButton(closeBtn)) {
          closeBtn.click();
          recordDismiss('flow:close-stale-account');
        } else {
          dispatchEscapeKey();
          recordDismiss('flow:esc-stale-account');
        }
        await fastYield();
        return true;
      }

      const stalePicker = queryFirstSafe(document, '.cdk-overlay-pane flow-add-menu-popover-content');
      if (stalePicker && isVisibleElement(stalePicker)) {
        const closeBtn = queryFirstSafe(stalePicker, 'button.header-close-btn') as HTMLElement | null;
        if (closeBtn && isVisibleElement(closeBtn) && !isDisabledButton(closeBtn)) {
          closeBtn.click();
          recordDismiss('flow:close-stale-picker');
        } else {
          dispatchEscapeKey();
          recordDismiss('flow:esc-stale-picker');
        }
        await fastYield();
        return true;
      }

      const staleSettings = queryFirstSafe(document, 'flow-prompt-box-settings, .settings-content-overlay');
      if (staleSettings && isVisibleElement(staleSettings)) {
        dispatchEscapeKey(staleSettings);
        recordDismiss('flow:esc-stale-settings');
        await fastYield();
        const stillOpen = Boolean(
          queryFirstSafe(
            document,
            '.cdk-overlay-pane flow-prompt-box-settings, flow-prompt-box-settings, .settings-content-overlay, .cdk-overlay-backdrop.cdk-overlay-backdrop-showing',
          ),
        );
        if (stillOpen) {
          const trigger = queryFirstSafe(
            document,
            'flow-base-prompt-box .submit-controls button.settings-trigger-button',
          ) as HTMLElement | null;
          if (trigger) {
            clickElementWithPointer(trigger);
            recordDismiss('flow:toggle-stale-settings');
            await fastYield();
          }
        }
        return true;
      }

      const orphanBackdrop = queryFirstSafe(
        document,
        '.cdk-overlay-backdrop.cdk-overlay-backdrop-showing',
      ) as HTMLElement | null;
      const hasAllowedPane = Boolean(
        queryFirstSafe(
          document,
          '.cdk-overlay-pane flow-add-menu-popover-content, .cdk-overlay-pane flow-prompt-box-settings, .cdk-overlay-pane flow-account-panel, .cdk-overlay-pane [role="menu"]',
        ),
      );
      if (orphanBackdrop && !hasAllowedPane) {
        dispatchEscapeKey();
        if (typeof orphanBackdrop.click === 'function') orphanBackdrop.click();
        recordDismiss('flow:clear-orphan-backdrop');
        await fastYield();
        return true;
      }

      return false;
    },
  });
}

export function findNewProjectTrigger(): HTMLElement | null {
  const labelRe =
    /^(?:\+\s*)?(?:new\s*project|create\s*(?:a\s*)?(?:new\s*)?project|start\s*(?:a\s*)?(?:new\s*)?project|新建项目|新建專案|新项目|新專案|新增项目|新增專案|创建项目|创建新项目|建立專案|建立新專案|プロジェクトを新規作成|새\s*프로젝트)$/i;
  const partialRe =
    /(?:new\s*project|create\s*(?:a\s*)?(?:new\s*)?project|start\s*(?:a\s*)?(?:new\s*)?project|新建项目|新建專案|新项目|新專案|新增项目|新增專案|创建项目|创建新项目|建立專案|建立新專案)/i;

  const candidates = Array.from(
    document.querySelectorAll('button, a, [role="button"]'),
  ) as HTMLElement[];

  for (const el of candidates) {
    if (!isVisibleElement(el)) continue;
    if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') {
      continue;
    }
    const txt = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    const aria = String(el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    if (labelRe.test(txt) || labelRe.test(aria) || partialRe.test(txt) || partialRe.test(aria)) {
      return el;
    }
    if (
      /(?:^|\s)add(?:_circle)?(?:\s|$)/i.test(txt) &&
      /(?:project|项目|專案)/i.test(txt)
    ) {
      return el;
    }
  }

  const existingLink = Array.from(
    document.querySelectorAll('a[href*="/project/"]'),
  ).find((a) => isVisibleElement(a) && !isProjectSubpage(a.getAttribute('href') || '')) as
    | HTMLElement
    | undefined;
  if (existingLink) return existingLink;

  return null;
}

export function findLandingEntryCta(): HTMLElement | null {
  const ctaRe =
    /(?:create\s*with\s*(?:google\s*)?flow|get\s*started|try\s*flow|start\s*creating|使用\s*google\s*flow\s*创建|使用\s*google\s*flow\s*建立|开始使用|開始使用|开始创作|開始創作|立即体验|立即體驗)/i;
  const candidates = Array.from(
    document.querySelectorAll('button, a, [role="button"]'),
  ) as HTMLElement[];
  for (const el of candidates) {
    if (!isVisibleElement(el)) continue;
    const href = String(el.getAttribute('href') || '').toLowerCase();
    if (href.includes('accounts.google.com')) continue;
    const txt = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    const aria = String(el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    if (ctaRe.test(txt) || ctaRe.test(aria)) {
      return el;
    }
  }
  return null;
}

export async function leaveEditSubpageIfNeeded(): Promise<void> {
  if (!isProjectSubpage()) return;
  const m = /\/project\/([^/?#]+)\b/i.exec(String(location.pathname || ''));
  const projectId = m?.[1] || '';

  if (isProjectEditSubpage()) {
    const buttons = Array.from(document.querySelectorAll('button, a, [role="button"]')) as HTMLElement[];
    const backOrDone = buttons.find((el) => {
      if (!isVisibleElement(el)) return false;
      const txt = String(el.textContent || '').replace(/\s+/g, ' ').trim();
      const aria = String(el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      return (
        /arrow_back/i.test(txt) ||
        /^(?:完成|done|back)$/i.test(txt) ||
        /返回|完成场景编辑|back\s+to\s+project|done\s+editing/i.test(aria)
      );
    });
    if (backOrDone) {
      backOrDone.click();
      const left = await waitForCondition(() => isProjectWorkspaceReady(), 4000);
      if (left) return;
    }
  } else if (projectId) {
    const libNav = queryAllSafe(document, 'a.library-nav-item[href*="/project/"]').find(
      (el) => isVisibleElement(el) && !isProjectSubpage(el.getAttribute('href') || ''),
    ) as HTMLElement | undefined;
    if (libNav) {
      libNav.click();
      const left = await waitForCondition(() => isProjectWorkspaceReady(), 4000);
      if (left) return;
    }
  }

  if (projectId && isProjectSubpage()) {
    location.assign(`${location.origin}/project/${projectId}`);
    await waitForCondition(() => isProjectWorkspaceReady(), 5000);
  }
}

export async function waitForFlowSpaReady(): Promise<void> {
  await waitForCondition(() => {
    detectGateError();
    if (hasAuthenticatedShell()) return true;
    const signInBtn = document.querySelector(
      'a[href*="accounts.google.com"], button[data-action*="sign" i]',
    );
    if (
      signInBtn &&
      /sign\s*in|登录|登入/i.test(String(signInBtn.textContent || '')) &&
      !document.querySelector('flow-base-prompt-box')
    ) {
      throw makeCodedError('LOGIN_REQUIRED', 'Flow 页面显示未登录状态，请先登录 Google 账号');
    }
    return null;
  }, 4500);
}

export async function waitForProjectHydratedAndClearPopups(): Promise<void> {
  const isLiveAngularApp = Boolean(
    queryFirstSafe(document, 'aisandbox-root, flow-loading-page, flow-project-page, flow-projects-page'),
  );
  if (!isLiveAngularApp) {
    await dismissFlowBenignPopups({ closeTransientOverlays: false });
    return;
  }

  for (let round = 0; round < 3; round++) {
    const outcome = await waitForCondition<'modal' | 'ready'>(() => {
      detectGateError();
      const modal = queryFirstSafe(
        document,
        'app-onboarding-dialog, flow-change-log-modal, #changelog-dialog, flow-g1-promo-dialog, flow-g1-upsell-dialog, flow-upload-consent-dialog, .flow-model-tos-dialog-panel',
      );
      if (modal && isVisibleElement(modal)) {
        return 'modal';
      }
      const loading = queryFirstSafe(document, 'flow-loading-page');
      const promptReady = Boolean(
        queryFirstSafe(document, 'flow-base-prompt-box, button.settings-trigger-button'),
      );
      if (!loading && promptReady) {
        return 'ready';
      }
      return null;
    }, 4000);

    if (outcome === 'modal') {
      await dismissFlowBenignPopups({ closeTransientOverlays: false });
      continue;
    }
    if (outcome === 'ready') {
      await sleep(350);
      await dismissFlowBenignPopups({ closeTransientOverlays: false });
      break;
    }
    break;
  }
}

export async function ensureProjectWorkspace(): Promise<{ entered: boolean; url: string }> {
  detectGateError();
  await dismissFlowBenignPopups({ closeTransientOverlays: false });

  if (isProjectSubpage()) {
    await leaveEditSubpageIfNeeded();
    await dismissFlowBenignPopups({ closeTransientOverlays: false });
  }
  if (isProjectWorkspaceReady()) {
    await waitForProjectHydratedAndClearPopups();
    return { entered: isProjectWorkspaceReady(), url: String(location.href || '') };
  }

  if (isAuxiliaryFlowRoute()) {
    if (isAboutPage()) {
      const landingCta = findLandingEntryCta();
      if (landingCta) {
        landingCta.click();
        await waitForCondition(() => {
          detectGateError();
          return !isAboutPage() && (isProjectWorkspaceReady() || findNewProjectTrigger()) ? true : null;
        }, 3000);
        await dismissFlowBenignPopups({ closeTransientOverlays: false });
      }
    }
    if (isAuxiliaryFlowRoute()) {
      location.assign('https://flow.google.com/');
      await waitForCondition(() => {
        detectGateError();
        return !isAuxiliaryFlowRoute() && (isProjectWorkspaceReady() || findNewProjectTrigger() || hasAuthenticatedShell())
          ? true
          : null;
      }, 5000);
      await dismissFlowBenignPopups({ closeTransientOverlays: false });
    }
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    await waitForCondition(() => {
      detectGateError();
      return (
        isProjectWorkspaceReady() ||
        findNewProjectTrigger() ||
        queryFirstSafe(document, 'app-onboarding-dialog, #changelog-dialog, flow-change-log-modal')
      )
        ? true
        : null;
    }, 2500);
    const pop = await dismissFlowBenignPopups({ closeTransientOverlays: false });
    if (isProjectWorkspaceReady() || findNewProjectTrigger()) break;
    if (pop.dismissedCount === 0 && attempt === 0) {
      await sleep(350);
    }
  }

  if (!isProjectWorkspaceReady() && !findNewProjectTrigger()) {
    const landingCta = findLandingEntryCta();
    if (landingCta) {
      landingCta.click();
      await waitForCondition(() => {
        detectGateError();
        return isProjectWorkspaceReady() || findNewProjectTrigger() ? true : null;
      }, 4000);
      await dismissFlowBenignPopups({ closeTransientOverlays: false });
    }
  }

  if (!isProjectWorkspaceReady()) {
    const trigger = findNewProjectTrigger();
    if (trigger) {
      trigger.click();
      const entered = await waitForCondition(() => {
        detectGateError();
        return isProjectWorkspaceReady() ? true : null;
      }, 10_000);
      if (entered) {
        await sleep(300);
        await dismissFlowBenignPopups({ closeTransientOverlays: false });
      }
    }
  }

  if (isProjectWorkspaceReady()) {
    await waitForProjectHydratedAndClearPopups();
  } else {
    await dismissFlowBenignPopups({ closeTransientOverlays: false });
  }
  return {
    entered: isProjectWorkspaceReady(),
    url: String(location.href || ''),
  };
}

export function detectFlowPlanTier(
  probedModels: ProbedFlowModelRecord[],
  creditsBalance: number | null,
  extraPlanText = '',
): 'ultra' | 'pro' | 'plus' | 'free' | 'unknown' {
  const badgeEls = Array.from(
    document.querySelectorAll(
      'flow-account-panel, div.header-user-button, flow-header-user-icon, header, nav, [class*="plan" i], [class*="tier" i], [class*="badge" i]',
    ),
  );
  const badgeText = [
    ...badgeEls.map((el) => String(el.textContent || '')),
    String(extraPlanText || ''),
  ]
    .join(' ')
    .replace(/\s+/g, ' ')
    .toLowerCase();

  if (/\b(?:google\s+ai\s+ultra|ai\s+ultra|ultra)\b/i.test(badgeText)) {
    return 'ultra';
  }
  const hasUnlimitedModel = probedModels.some(
    (m) =>
      m.available &&
      (m.isUnlimited ||
        m.creditCost === 0 ||
        String(m.id || '').includes('low_priority')),
  );
  const liteModel = probedModels.find((m) => m.id === 'veo_3_1_lite');
  if (
    hasUnlimitedModel ||
    (liteModel && liteModel.creditCost !== null && liteModel.creditCost <= 6)
  ) {
    return 'ultra';
  }
  if (/\b(?:google\s+ai\s+pro|ai\s+pro|pro)\b/i.test(badgeText)) {
    return 'pro';
  }
  if (liteModel && liteModel.creditCost !== null && liteModel.creditCost >= 8) {
    return 'pro';
  }
  if (/\b(?:google\s+ai\s+plus|ai\s+plus|plus)\b/i.test(badgeText)) {
    return 'plus';
  }
  if (
    /\bfree\b|credits\s+refresh\s+daily|每日刷新|每天刷新|매일\s*새로고침/i.test(badgeText)
  ) {
    return 'free';
  }
  if (probedModels.length > 0 && creditsBalance !== null && creditsBalance <= 100) {
    return 'free';
  }
  return 'unknown';
}

export async function probeGateAndCredits(
  params?: FlowModelPolicyParams,
  probeModelFn?: (p?: FlowModelPolicyParams) => Promise<FlowModelProbeSummary>,
): Promise<Record<string, unknown>> {
  await waitForFlowSpaReady();
  detectGateError();
  await dismissFlowBenignPopups();

  let email = readEmailFromDom({ includeFlowAccountPanel: true });
  let rawCredits = readCreditsRawFromDom();
  let panelPlanText = '';

  if (!rawCredits) {
    const avatarBtn =
      (document.querySelector('div.header-user-button[role="button"]') as HTMLElement | null) ||
      (document.querySelector('div.header-user-button') as HTMLElement | null) ||
      (document.querySelector('flow-header-user-icon [role="button"]') as HTMLElement | null) ||
      (document.querySelector(
        '[aria-label="账号详情"], [aria-label="帳戶詳細資料"], [aria-label="帳號詳細資料"], [aria-label*="账号"], [aria-label*="帳戶"], [aria-label*="Account" i]',
      ) as HTMLElement | null);

    if (avatarBtn) {
      avatarBtn.click();
      await waitForCondition(() => {
        detectGateError();
        rawCredits = readCreditsRawFromDom();
        if (!email) email = readEmailFromDom({ includeFlowAccountPanel: true });
        return rawCredits ? true : null;
      }, 3000);
      panelPlanText = String(
        document.querySelector('flow-account-panel')?.textContent || '',
      ).toLowerCase();
    }
  }

  if (document.querySelector('flow-account-panel')) {
    if (!panelPlanText) {
      panelPlanText = String(
        document.querySelector('flow-account-panel')?.textContent || '',
      ).toLowerCase();
    }
    await fastYield();
    const closer =
      (document.querySelector(
        'flow-account-panel button.close-btn, flow-account-panel button.close-button',
      ) as HTMLElement | null) ||
      (document.querySelector('.cdk-overlay-backdrop') as HTMLElement | null);
    if (closer) {
      closer.click();
    } else {
      dispatchEscapeKey();
    }
    await waitForCondition(() => (!document.querySelector('flow-account-panel') ? true : null), 1200);
  }

  detectGateError();
  await dismissFlowBenignPopups({ closeTransientOverlays: true });

  if (!email && !hasAuthenticatedShell()) {
    throw makeCodedError('LOGIN_REQUIRED', '未能识别 Flow 登录账号，请在浏览器中确认已登录');
  }

  const enteredRes = await ensureProjectWorkspace();
  if (!enteredRes.entered) {
    throw makeCodedError(
      'BUSINESS_ERROR',
      '未能自动进入 Flow 项目页（可能需同意条款或受地区限制），请点「去处理」进入项目页后点重试',
    );
  }

  await dismissFlowBenignPopups({ closeTransientOverlays: true });

  if (!email) email = readEmailFromDom({ includeFlowAccountPanel: true });
  if (!rawCredits) rawCredits = readCreditsRawFromDom();

  const creditsBalance = rawCredits
    ? parseCreditString(rawCredits.raw, rawCredits.requireKeyword)
    : null;

  const modelProbe: FlowModelProbeSummary =
    params?.skipModelProbeIfCached || !probeModelFn
      ? {
          activeModelId: null,
          activeModelLabel: null,
          activeModelCost: null,
          activeDurations: [],
          hasDurationControl: null,
          activeDurationSec: null,
          activeResolution: null,
          probedModels: [],
          planTier: detectFlowPlanTier([], creditsBalance),
        }
      : await probeModelFn(params);
  const planTier = detectFlowPlanTier(modelProbe.probedModels, creditsBalance, panelPlanText);

  if (!email) email = readEmailFromDom({ includeFlowAccountPanel: true });
  if (!rawCredits) rawCredits = readCreditsRawFromDom();

  return {
    ok: true,
    url: String(location.href || ''),
    title: String(document.title || ''),
    email,
    creditsBalance,
    creditsRaw: rawCredits?.raw ?? null,
    hasProjectPage: enteredRes.entered,
    planTier,
    activeModelId: modelProbe.activeModelId,
    activeModelLabel: modelProbe.activeModelLabel,
    activeModelCost: modelProbe.activeModelCost,
    activeDurations: modelProbe.activeDurations,
    hasDurationControl: modelProbe.hasDurationControl,
    activeDurationSec: modelProbe.activeDurationSec,
    activeResolution: modelProbe.activeResolution,
    probedModels: modelProbe.probedModels,
  };
}
