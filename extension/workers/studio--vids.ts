/**
 * Static ISOLATED-world Page Worker for Google Vids (`studio--vids`).
 * Loaded by `chrome.scripting.executeScript({ world: 'ISOLATED', files: ['workers/studio--vids.js'] })`.
 * CRITICAL: ZERO `window.fetch` override & ZERO page MAIN-world / Object.prototype mutation.
 */
import {
  closestSelSafe,
  hasClassSafe,
  isDisabledButton,
  isVisibleElement,
  makeCodedError,
  queryAllSafe,
  queryFirstSafe,
  readEmailFromDom,
  waitForCondition,
} from './shared/dom-runtime.js';
import {
  detectAuthOrVerificationGate,
  hasActiveCaptchaChallengeFrame,
  stripLegalFooterText,
} from './shared/safety-gate.js';
import { dismissBenignDialogs } from './shared/dialog-dismiss.js';

(() => {
  const WORKER_KEY = 'studio--vids';

  type VidsFailoverCode =
    | 'vids_quota_exceeded'
    | 'rate_limited'
    | 'auth_expired'
    | 'policy_violation'
    | 'server_error'
    | 'unusual_activity';

  type VidsWorkerErrorCode =
    | 'QUOTA_FULL'
    | 'RATE_LIMITED'
    | 'LOGIN_REQUIRED'
    | 'VERIFICATION_REQUIRED'
    | 'POLICY_VIOLATION'
    | 'SERVER_ERROR'
    | 'VIDS_GENERATION_FAILED';

  type VidsQuotaKind = 'daily' | 'hourly' | 'rate_limit';

  interface VidsErrorClassification {
    errorCode: VidsWorkerErrorCode;
    failoverCode: VidsFailoverCode | undefined;
    quotaKind?: VidsQuotaKind;
    httpStatus?: number;
    message: string;
  }

  const SIDEBAR_SELECTOR =
    '.appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarSidebarContent, .appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarWideSideSheet';
  const PROMPT_EDITOR_SELECTOR =
    'div.promptTextAreaPromptRichTextInputInternal[contenteditable="true"], [jsname="ZeIRi"][role="textbox"]';
  const TAB_BUTTONS_SELECTOR =
    'button.collapsiblePromptBoxTabButton[role="tab"], button.collapsiblePromptBoxTabButton';
  const PROMO_OR_STOCK_VIDEO_RE =
    /(?:gstatic\.com\/.*\/(?:likeness|promo|onboarding|template|inspiration)|inspirationgallery|flow_alert_sphere)/i;
  const EXPLICIT_BODY_QUOTA_RE =
    /(?:quota\s+(?:exceeded|reached|exhausted)|(?:daily|monthly|weekly)\s+(?:limit|quota)|hourly\s+limit|generation\s+limit|reached\s+(?:the|your).*(?:daily|monthly|weekly|generation|video)?\s*limit|try\s+again\s+tomorrow|已达今日上限|已達今日上限|已达本月上限|已達本月上限|已达本周上限|已達本週上限|生成次数已用完|生成次數已用完|今日生成已满|今日生成已滿|本月配额|本月配額|配额已满|配額已滿|配额已用尽|配額已用盡)/i;
  const DAILY_QUOTA_RE =
    /(?:(?:daily|monthly|weekly)\s+(?:limit|quota)|reached\s+(?:the|your).*(?:daily|monthly|weekly|generation|video)?\s*limit|try\s+again\s+tomorrow|已达今日上限|已達今日上限|今日生成已满|今日生成已滿|已达每日上限|已達每日上限|已达本月上限|已達本月上限|今日配额|今日配額|本月配额|本月配額)/i;
  const HOURLY_OR_GENERAL_QUOTA_RE =
    /(?:hourly\s+limit|(?:monthly|weekly)\s+(?:limit|quota)|quota\s+(?:exceeded|reached|exhausted|limit)|limit\s+reached|generation\s+limit|video\s+limit|try\s+again\s+in\s+\d+|resource_exhausted|达到.*上限|達到.*上限|配额.*用尽|配額.*用盡|配额已满|配額已滿|生成次数.*上限|生成次數已達上限|次數已達上限|配额|配額|限额|限額)/i;

  function isHiddenVidsContainer(node: Element | null | undefined): boolean {
    if (!node) return true;
    if (
      hasClassSafe(node, 'templates-view-container-hidden') ||
      closestSelSafe(node, '.templates-view-container-hidden') !== null
    ) {
      return true;
    }
    if (node.getAttribute?.('aria-hidden') === 'true') {
      return true;
    }
    return !isVisibleElement(node);
  }

  function isVisibleCardOrMock(el: Element | null | undefined): boolean {
    if (!el) return false;
    if (
      hasClassSafe(el, 'templates-view-container-hidden') ||
      closestSelSafe(el, '.templates-view-container-hidden') !== null
    ) {
      return false;
    }
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) {
      return false;
    }
    if (typeof el.getBoundingClientRect === 'function') {
      const rect = el.getBoundingClientRect();
      return rect.width > 4 && rect.height > 4;
    }
    return true;
  }

  function isPromoOrStockVideoSrc(src: string): boolean {
    return !src || PROMO_OR_STOCK_VIDEO_RE.test(src);
  }

  function classifyVidsUiErrorText(rawText: string): VidsErrorClassification {
    const clean =
      stripLegalFooterText(String(rawText || '')).replace(/\s+/g, ' ').trim() ||
      'Vids generation failed';
    const statusMatch = clean.match(/\b(401|403|429|50[0234]|5\d{2})\b/);
    const parsedStatus = statusMatch?.[1] ? Number.parseInt(statusMatch[1], 10) : undefined;

    if (
      /verify\s+you\s+are\s+human|confirm\s+you(?:'|’)re\s+not\s+a\s+robot|unusual\s+(?:traffic|activity)|suspicious\s+activity|异常活动|異常活動|不尋常的活動|人机验证|人機驗證|安全验证|安全驗證/i.test(
        clean,
      )
    ) {
      return {
        errorCode: 'VERIFICATION_REQUIRED',
        failoverCode: 'unusual_activity',
        ...(parsedStatus ? { httpStatus: parsedStatus } : {}),
        message: clean,
      };
    }

    if (
      /\b401\b|unauthorized|unauthenticated|sign\s+in\s+again|session\s+expired|not\s+signed\s+in|authentication\s+required|accounts\.google\.com|登录已过期|登入已過期|请重新登录|請重新登入|未登录|未登入/i.test(
        clean,
      )
    ) {
      return {
        errorCode: 'LOGIN_REQUIRED',
        failoverCode: 'auth_expired',
        httpStatus: parsedStatus ?? 401,
        message: clean,
      };
    }

    if (DAILY_QUOTA_RE.test(clean)) {
      return {
        errorCode: 'QUOTA_FULL',
        failoverCode: 'vids_quota_exceeded',
        quotaKind: 'daily',
        ...(parsedStatus ? { httpStatus: parsedStatus } : {}),
        message: clean,
      };
    }

    if (HOURLY_OR_GENERAL_QUOTA_RE.test(clean)) {
      return {
        errorCode: 'QUOTA_FULL',
        failoverCode: 'vids_quota_exceeded',
        quotaKind: 'hourly',
        ...(parsedStatus ? { httpStatus: parsedStatus } : {}),
        message: clean,
      };
    }

    if (
      /\b429\b|too\s+many\s+(?:videos|requests|generations)|rate\s*limit|請求過於頻繁|请求过于频繁/i.test(
        clean,
      )
    ) {
      return {
        errorCode: 'RATE_LIMITED',
        failoverCode: 'rate_limited',
        quotaKind: 'rate_limit',
        httpStatus: parsedStatus ?? 429,
        message: clean,
      };
    }

    if (
      /policy\s+violation|violat(?:es|ed)\s+.*polic|cannot\s+generate|unsafe\s+content|prohibited|blocked\s+by\s+safety|违反.*政策|違反.*政策|不符合.*政策|无法生成.*内容|無法生成.*內容/i.test(
        clean,
      )
    ) {
      return {
        errorCode: 'POLICY_VIOLATION',
        failoverCode: 'policy_violation',
        ...(parsedStatus ? { httpStatus: parsedStatus } : {}),
        message: clean,
      };
    }

    if (
      /\b403\b|permission\s+denied|forbidden|access\s+denied|無權限|无权限|權限不足|权限不足/i.test(
        clean,
      )
    ) {
      return {
        errorCode: 'LOGIN_REQUIRED',
        failoverCode: 'auth_expired',
        httpStatus: parsedStatus ?? 403,
        message: clean,
      };
    }

    if (
      /\b50[0234]\b|\b5\d{2}\b|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout|temporarily\s+unavailable|try\s+again\s+later|something\s+went\s+wrong|伺服器錯誤|服务器错误|暫時無法使用|暂时无法使用/i.test(
        clean,
      )
    ) {
      return {
        errorCode: 'SERVER_ERROR',
        failoverCode: 'server_error',
        httpStatus: parsedStatus ?? 500,
        message: clean,
      };
    }

    return {
      errorCode: 'VIDS_GENERATION_FAILED',
      failoverCode: undefined,
      ...(parsedStatus ? { httpStatus: parsedStatus } : {}),
      message: clean,
    };
  }

  function isActionableVidsErrorText(rawText: string): boolean {
    const clean = stripLegalFooterText(String(rawText || '')).replace(/\s+/g, ' ').trim();
    if (!clean) return false;
    if (
      /^(?:描述您的视频|添加您的图片|describe\s+your\s+video|add\s+your\s+image)/i.test(clean)
    ) {
      return false;
    }
    return /(?:\b(?:401|403|429|50[0234]|5\d{2})\b|quota|(?:daily|monthly|weekly)\s+(?:limit|quota)|hourly\s+limit|limit\s+reached|reached\s+(?:the|your).*limit|generation\s+limit|rate\s*limit|too\s+many\s+(?:videos|requests|generations)|resource_exhausted|unauthorized|unauthenticated|sign\s+in\s+again|session\s+expired|not\s+signed\s+in|permission\s+denied|forbidden|policy\s+violation|violat(?:es|ed)|unsafe\s+content|prohibited|cannot\s+generate|failed\s+to\s+generate|generation\s+failed|unable\s+to\s+generate|something\s+went\s+wrong|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|temporarily\s+unavailable|try\s+again\s+(?:tomorrow|later)|verify\s+you\s+are\s+human|unusual\s+(?:traffic|activity)|异常活动|異常活動|已达今日上限|已達今日上限|已达每日上限|已達每日上限|已达本月上限|已達本月上限|本月配额|本月配額|生成次数|生成次數|配额|配額|限额|限額|违反|違反|登录已过期|登入已過期|無權限|无权限|無法生成|无法生成|生成失敗|生成失败|伺服器錯誤|服务器错误)/i.test(
      clean,
    );
  }

  function collectVidsFailedCardTexts(): string[] {
    const failedCards = queryAllSafe(
      document,
      '.appsDocsAiGenerativeaiVideoUiSidebarWizFailedvideogenerationthumbnailContainer',
    );
    const out: string[] = [];
    for (const card of failedCards) {
      if (!isVisibleCardOrMock(card)) continue;
      const msgEl = card.querySelector?.(
        '.appsDocsAiGenerativeaiVideoUiSidebarWizFailedvideogenerationthumbnailErrorMessage',
      );
      const txt = String(msgEl?.textContent || card.textContent || 'Vids generation failed')
        .replace(/\s+/g, ' ')
        .trim();
      if (txt) out.push(txt);
    }
    return out;
  }

  function collectVidsAlertBannerTexts(): string[] {
    const nodes = queryAllSafe(
      document,
      '[role="alert"], .docs-gm-snackbar, .appsElementsStackingSnackbarContainer, .mat-mdc-snack-bar-container, mat-snack-bar-container, .appsDocsAiGenerativeaiVideoUiSidebarWizQuotaBanner, [aria-live="assertive"]',
    );
    const out: string[] = [];
    for (const node of nodes) {
      if (isHiddenVidsContainer(node)) continue;
      const txt = String(node.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt) out.push(txt);
    }
    return out;
  }

  function findVisibleQuotaMatchText(extraBodyText?: string): string | null {
    const candidates: string[] = [];
    const sidebarRoots = queryAllSafe(document, SIDEBAR_SELECTOR);
    for (const rootEl of sidebarRoots) {
      if (!isVisibleCardOrMock(rootEl)) continue;
      const sideText = stripLegalFooterText(
        String((rootEl as HTMLElement).innerText || rootEl.textContent || '').slice(0, 4000),
      );
      if (sideText) candidates.push(sideText);
    }
    const bodyText =
      extraBodyText !== undefined
        ? extraBodyText
        : stripLegalFooterText(String(document.body?.innerText || '').slice(0, 8000));
    if (bodyText) candidates.push(bodyText);

    for (const text of candidates) {
      const match = text.match(EXPLICIT_BODY_QUOTA_RE);
      if (match?.[0]) {
        return match[0].replace(/\s+/g, ' ').trim();
      }
    }
    return null;
  }

  function detectGateOrQuotaError(): string | null {
    detectAuthOrVerificationGate({
      useNonGridBodyText: false,
      verificationMessage: '触发安全验证，请在浏览器中手动处理',
      loginMessage: 'Google 账号未登录，请先在浏览器窗口完成登录',
    });

    const visibleAlerts = collectVidsAlertBannerTexts();
    for (const txt of visibleAlerts) {
      if (!isActionableVidsErrorText(txt)) continue;
      const classified = classifyVidsUiErrorText(txt);
      if (classified.errorCode === 'QUOTA_FULL') {
        return classified.message;
      }
    }

    const bodyQuotaMatch = findVisibleQuotaMatchText();
    if (bodyQuotaMatch) {
      return `检测到 Google Vids 配额提示: ${bodyQuotaMatch}`;
    }
    return null;
  }

  function findNewlyAppearedTexts(
    current: ReadonlyArray<string>,
    baseline: ReadonlyArray<string>,
  ): string[] {
    const counts = new Map<string, number>();
    for (const b of baseline) {
      const norm = String(b || '').replace(/\s+/g, ' ').trim();
      if (!norm) continue;
      counts.set(norm, (counts.get(norm) ?? 0) + 1);
    }
    const added: string[] = [];
    for (const item of current) {
      const norm = String(item || '').replace(/\s+/g, ' ').trim();
      if (!norm) continue;
      const c = counts.get(norm) ?? 0;
      if (c > 0) {
        counts.set(norm, c - 1);
      } else {
        added.push(norm);
      }
    }
    return added;
  }

  function snapshotVidsBaseline(): {
    genIds: string[];
    videoSrcs: string[];
    failedCount: number;
    failedTexts: string[];
    alertTexts: string[];
  } {
    const genIds = queryAllSafe(document, '[data-generation-id]')
      .filter((el) => isVisibleCardOrMock(el))
      .map((el) => el.getAttribute?.('data-generation-id') || '')
      .filter(Boolean);
    const videoSrcs = queryAllSafe(document, 'video')
      .map((v) => (v as HTMLVideoElement).currentSrc || v.getAttribute?.('src') || '')
      .filter((s) => s.startsWith('https://') && !isPromoOrStockVideoSrc(s));
    const failedTexts = collectVidsFailedCardTexts();
    const alertTexts = collectVidsAlertBannerTexts();
    return {
      genIds,
      videoSrcs,
      failedCount: failedTexts.length,
      failedTexts,
      alertTexts,
    };
  }

  function checkVidsErrorState(params?: {
    baselineFailedCount?: number;
    baselineFailedTexts?: string[];
    baselineAlertTexts?: string[];
  }): {
    hasError: boolean;
    errorCode?: VidsWorkerErrorCode;
    failoverCode?: VidsFailoverCode;
    quotaKind?: VidsQuotaKind;
    httpStatus?: number;
    error?: string;
    source?: 'gate' | 'failed_card' | 'quota_banner' | 'snackbar' | 'dialog';
  } {
    const href = String(location.href || '').toLowerCase();
    const title = stripLegalFooterText(String(document.title || '')).toLowerCase();
    const bodyText = stripLegalFooterText(String(document.body?.innerText || '').slice(0, 4000));

    if (
      /\/sorry\/index|\/checkpoint|\/challenge\//i.test(href) ||
      hasActiveCaptchaChallengeFrame() ||
      /verify\s+you\s+are\s+human|unusual\s+(?:traffic|activity)|suspicious\s+activity|异常活动|異常活動|人机验证|人機驗證/i.test(
        `${title}\n${bodyText}`,
      )
    ) {
      return {
        hasError: true,
        errorCode: 'VERIFICATION_REQUIRED',
        failoverCode: 'unusual_activity',
        error: '触发安全验证，请在浏览器中手动处理',
        source: 'gate',
      };
    }

    if (
      href.includes('accounts.google.com') &&
      /(?:signin|servicelogin|interactivelogin|chooser|accountchooser)/i.test(href)
    ) {
      return {
        hasError: true,
        errorCode: 'LOGIN_REQUIRED',
        failoverCode: 'auth_expired',
        httpStatus: 401,
        error: 'Google 账号未登录，请先在浏览器窗口完成登录',
        source: 'gate',
      };
    }

    const currentFailedTexts = collectVidsFailedCardTexts();
    const hasBaselineFailedTexts = Array.isArray(params?.baselineFailedTexts);
    let newFailedText: string | null = null;
    if (hasBaselineFailedTexts) {
      const added = findNewlyAppearedTexts(currentFailedTexts, params!.baselineFailedTexts!);
      if (added.length > 0) newFailedText = added[0]!;
    } else {
      const baseCount =
        typeof params?.baselineFailedCount === 'number' ? params.baselineFailedCount : 0;
      if (currentFailedTexts.length > baseCount) {
        newFailedText = currentFailedTexts[currentFailedTexts.length - 1] || 'Vids generation failed';
      }
    }
    if (newFailedText !== null) {
      const classified = classifyVidsUiErrorText(newFailedText);
      return {
        hasError: true,
        errorCode: classified.errorCode,
        failoverCode: classified.failoverCode,
        ...(classified.quotaKind ? { quotaKind: classified.quotaKind } : {}),
        ...(classified.httpStatus ? { httpStatus: classified.httpStatus } : {}),
        error: classified.message,
        source: 'failed_card',
      };
    }

    const currentAlerts = collectVidsAlertBannerTexts();
    const baselineAlerts = Array.isArray(params?.baselineAlertTexts)
      ? params!.baselineAlertTexts!
      : [];
    const newAlerts = findNewlyAppearedTexts(currentAlerts, baselineAlerts);
    for (const alertTxt of newAlerts) {
      if (isActionableVidsErrorText(alertTxt)) {
        const classified = classifyVidsUiErrorText(alertTxt);
        const quotaBannerEl = document.querySelector(
          '.appsDocsAiGenerativeaiVideoUiSidebarWizQuotaBanner',
        );
        const isQuotaBanner = Boolean(quotaBannerEl && !isHiddenVidsContainer(quotaBannerEl));
        return {
          hasError: true,
          errorCode: classified.errorCode,
          failoverCode: classified.failoverCode,
          ...(classified.quotaKind ? { quotaKind: classified.quotaKind } : {}),
          ...(classified.httpStatus ? { httpStatus: classified.httpStatus } : {}),
          error: classified.message,
          source: isQuotaBanner ? 'quota_banner' : 'snackbar',
        };
      }
    }

    const dialogs = queryAllSafe(
      document,
      '[role="alertdialog"], [role="dialog"], .docs-gm-dialog, .javascriptMaterialdesignGm3WizDialog-dialog__container',
    );
    for (const dlg of dialogs) {
      if (isHiddenVidsContainer(dlg)) continue;
      if (dlg.id === 'insertabletemplates-dialog-notforstyling') continue;
      if (
        hasClassSafe(dlg, 'javascriptMaterialdesignGm3WizMenuSurface-menu-surface--open') ||
        hasClassSafe(dlg, 'flixStashPopoverCard') ||
        hasClassSafe(dlg, 'flixStashPopoverPopover')
      ) {
        continue;
      }
      const aria = String(dlg.getAttribute?.('aria-label') || '');
      if (/^(?:开始|開始|Get started|生成设置|生成設定|Generation settings)$/i.test(aria)) {
        continue;
      }
      const dlgTxt = String(dlg.textContent || '').replace(/\s+/g, ' ').trim();
      if (!dlgTxt || dlgTxt.length > 1500) continue;
      if (isActionableVidsErrorText(dlgTxt)) {
        const classified = classifyVidsUiErrorText(dlgTxt);
        return {
          hasError: true,
          errorCode: classified.errorCode,
          failoverCode: classified.failoverCode,
          ...(classified.quotaKind ? { quotaKind: classified.quotaKind } : {}),
          ...(classified.httpStatus ? { httpStatus: classified.httpStatus } : {}),
          error: classified.message,
          source: 'dialog',
        };
      }
    }

    const quotaMatch = findVisibleQuotaMatchText(bodyText);
    if (quotaMatch) {
      const classified = classifyVidsUiErrorText(quotaMatch);
      return {
        hasError: true,
        errorCode: classified.errorCode,
        failoverCode: classified.failoverCode,
        ...(classified.quotaKind ? { quotaKind: classified.quotaKind } : {}),
        ...(classified.httpStatus ? { httpStatus: classified.httpStatus } : {}),
        error:
          classified.quotaKind === 'daily'
            ? `检测到 Google Vids 配额已满 (${quotaMatch})`
            : `检测到 Google Vids 配额提示 (${quotaMatch})`,
        source: 'quota_banner',
      };
    }

    return { hasError: false };
  }

  function extractCardPromptText(card: Element): string | null {
    const dataPrompt =
      card.getAttribute?.('data-prompt') ||
      card.getAttribute?.('aria-label') ||
      '';
    if (dataPrompt.trim()) {
      return dataPrompt.replace(/\s+/g, ' ').trim();
    }
    const promptEl = card.querySelector?.(
      '[class*="Prompt" i], [class*="prompt" i], p, span',
    );
    const txt = String(promptEl?.textContent || '').replace(/\s+/g, ' ').trim();
    return txt || null;
  }

  function pollVidsGenerationStatus(params?: {
    baselineGenIds?: string[];
    baselineVideoSrcs?: string[];
    baselineFailedCount?: number;
    baselineFailedTexts?: string[];
    baselineAlertTexts?: string[];
  }): {
    state: 'ready' | 'error' | 'in_progress' | 'waiting';
    ready: boolean;
    failed: boolean;
    errorCode?: VidsWorkerErrorCode;
    failoverCode?: VidsFailoverCode;
    quotaKind?: VidsQuotaKind;
    httpStatus?: number;
    errorText: string | null;
    error?: string;
    mediaId: string | null;
    url: string | null;
  } {
    const errState = checkVidsErrorState(params);
    if (errState.hasError) {
      return {
        state: 'error',
        ready: false,
        failed: true,
        errorCode: errState.errorCode,
        failoverCode: errState.failoverCode,
        ...(errState.quotaKind ? { quotaKind: errState.quotaKind } : {}),
        ...(errState.httpStatus ? { httpStatus: errState.httpStatus } : {}),
        errorText: errState.error ?? 'Vids generation failed',
        error: errState.error ?? 'Vids generation failed',
        mediaId: null,
        url: null,
      };
    }

    const baseGenIds = new Set(Array.isArray(params?.baselineGenIds) ? params.baselineGenIds : []);
    const baseSrcs = new Set(Array.isArray(params?.baselineVideoSrcs) ? params.baselineVideoSrcs : []);

    const successCards = queryAllSafe(
      document,
      '.appsDocsAiGenerativeaiVideoUiSidebarWizSuccessfulvideogenerationthumbnailVideoGenerationThumbnailWithPromptContainer[data-generation-id], [data-generation-id]',
    );
    let hasNewPendingCard = false;
    for (const card of successCards) {
      if (!isVisibleCardOrMock(card)) continue;
      const gid = card.getAttribute?.('data-generation-id') || '';
      const vid = card.querySelector?.('video') as HTMLVideoElement | null;
      const src = vid ? vid.currentSrc || vid.getAttribute?.('src') || '' : '';
      if (
        src.startsWith('https://') &&
        !isPromoOrStockVideoSrc(src) &&
        ((gid && !baseGenIds.has(gid)) || !baseSrcs.has(src))
      ) {
        return {
          state: 'ready',
          ready: true,
          failed: false,
          errorText: null,
          mediaId: gid || null,
          url: src,
        };
      }
      if (gid && !baseGenIds.has(gid)) {
        hasNewPendingCard = true;
      }
    }

    // Fallback for redesigned result tiles that mount a visible non-promo <video> inside the sidebar
    const sidebarRoots = queryAllSafe(document, SIDEBAR_SELECTOR);
    for (const rootEl of sidebarRoots) {
      if (!isVisibleCardOrMock(rootEl)) continue;
      const videos = queryAllSafe(rootEl, 'video');
      for (const v of videos) {
        if (!isVisibleCardOrMock(v)) continue;
        const src = (v as HTMLVideoElement).currentSrc || v.getAttribute?.('src') || '';
        if (src.startsWith('https://') && !isPromoOrStockVideoSrc(src) && !baseSrcs.has(src)) {
          const parentWithGid = closestSelSafe(v, '[data-generation-id]');
          const gid = parentWithGid?.getAttribute?.('data-generation-id') || null;
          return {
            state: 'ready',
            ready: true,
            failed: false,
            errorText: null,
            mediaId: gid,
            url: src,
          };
        }
      }
    }

    const hasProgress =
      hasNewPendingCard ||
      queryAllSafe(
        document,
        '[role="progressbar"], mat-spinner, mat-progress-bar, .appsDocsAiGenerativeaiVideoUiSidebarWizGeneratingvideogenerationthumbnailContainer',
      ).some((el) => !isHiddenVidsContainer(el));

    return {
      state: hasProgress ? 'in_progress' : 'waiting',
      ready: false,
      failed: false,
      errorText: null,
      mediaId: null,
      url: null,
    };
  }

  function scanVidsVideoCards(params?: { maxCards?: number }): {
    url: string;
    cards: Array<{
      generationId: string | null;
      mediaId: string | null;
      videoSrc: string | null;
      src: string | null;
      url: string | null;
      prompt: string | null;
      inProgress: boolean;
      hasProgress: boolean;
      failed: boolean;
      isError: boolean;
    }>;
    errorCount: number;
  } {
    const maxCards =
      typeof params?.maxCards === 'number' && params.maxCards > 0
        ? Math.min(60, Math.round(params.maxCards))
        : 24;

    const cards: Array<{
      generationId: string | null;
      mediaId: string | null;
      videoSrc: string | null;
      src: string | null;
      url: string | null;
      prompt: string | null;
      inProgress: boolean;
      hasProgress: boolean;
      failed: boolean;
      isError: boolean;
    }> = [];
    const seenSrcs = new Set<string>();
    const seenGenIds = new Set<string>();

    const pushCard = (card: (typeof cards)[number]) => {
      if (cards.length >= maxCards) return;
      cards.push(card);
    };

    const genCards = queryAllSafe(
      document,
      '.appsDocsAiGenerativeaiVideoUiSidebarWizSuccessfulvideogenerationthumbnailVideoGenerationThumbnailWithPromptContainer[data-generation-id], [data-generation-id]',
    );
    for (const card of genCards) {
      if (!isVisibleCardOrMock(card)) continue;
      const gid = (card.getAttribute?.('data-generation-id') || '').trim() || null;
      if (gid) {
        if (seenGenIds.has(gid)) continue;
        seenGenIds.add(gid);
      }
      const vid = card.querySelector?.('video') as HTMLVideoElement | null;
      const rawSrc = vid ? (vid.currentSrc || vid.getAttribute?.('src') || '').trim() : '';
      const validSrc =
        rawSrc.startsWith('https://') && !isPromoOrStockVideoSrc(rawSrc) ? rawSrc : null;
      if (validSrc) seenSrcs.add(validSrc);

      const cardHasProgress = Boolean(
        card.querySelector?.('[role="progressbar"], mat-spinner, mat-progress-bar'),
      );
      const isCardFailed = hasClassSafe(
        card,
        'appsDocsAiGenerativeaiVideoUiSidebarWizFailedvideogenerationthumbnailContainer',
      );
      pushCard({
        generationId: gid,
        mediaId: gid,
        videoSrc: validSrc,
        src: validSrc,
        url: validSrc,
        prompt: extractCardPromptText(card),
        inProgress: !isCardFailed && (cardHasProgress || (Boolean(gid) && !validSrc)),
        hasProgress: !isCardFailed && (cardHasProgress || (Boolean(gid) && !validSrc)),
        failed: isCardFailed,
        isError: isCardFailed,
      });
    }

    const sidebarRoots = queryAllSafe(document, SIDEBAR_SELECTOR);
    for (const rootEl of sidebarRoots) {
      if (!isVisibleCardOrMock(rootEl)) continue;
      const videos = queryAllSafe(rootEl, 'video');
      for (const v of videos) {
        if (!isVisibleCardOrMock(v)) continue;
        const src = ((v as HTMLVideoElement).currentSrc || v.getAttribute?.('src') || '').trim();
        if (!src.startsWith('https://') || isPromoOrStockVideoSrc(src) || seenSrcs.has(src)) {
          continue;
        }
        seenSrcs.add(src);
        const parentCard =
          closestSelSafe(
            v,
            '[data-generation-id], .appsDocsAiGenerativeaiVideoUiSidebarWizSuccessfulvideogenerationthumbnailVideoGenerationThumbnailWithPromptContainer',
          ) || v;
        pushCard({
          generationId: null,
          mediaId: null,
          videoSrc: src,
          src,
          url: src,
          prompt: extractCardPromptText(parentCard),
          inProgress: false,
          hasProgress: false,
          failed: false,
          isError: false,
        });
      }
    }

    const generatingNodes = queryAllSafe(
      document,
      '.appsDocsAiGenerativeaiVideoUiSidebarWizGeneratingvideogenerationthumbnailContainer',
    ).filter((el) => isVisibleCardOrMock(el));
    for (const genNode of generatingNodes) {
      const gid = (genNode.getAttribute?.('data-generation-id') || '').trim() || null;
      if (gid && seenGenIds.has(gid)) continue;
      pushCard({
        generationId: gid,
        mediaId: gid,
        videoSrc: null,
        src: null,
        url: null,
        prompt: extractCardPromptText(genNode),
        inProgress: true,
        hasProgress: true,
        failed: false,
        isError: false,
      });
    }

    const failedTexts = collectVidsFailedCardTexts();
    return {
      url: String(location.href || ''),
      cards,
      errorCount: failedTexts.length,
    };
  }

  function dismissObservedVidsWelcomeModal(): boolean {
    const entryButtons = queryAllSafe(
      document,
      'button.appsDocsGettingStartedEntryPointSelectionViewButton.videogen',
    );
    for (const btn of entryButtons) {
      const dlg = closestSelSafe(btn, '[role="dialog"], .docs-gm-dialog');
      if (dlg && !isVisibleCardOrMock(dlg)) continue;
      if (isVisibleCardOrMock(btn) && !isDisabledButton(btn)) {
        (btn as HTMLElement).click();
        return true;
      }
    }
    const welcomeDialogs = queryAllSafe(
      document,
      '#insertabletemplates-dialog-notforstyling[role="dialog"], [role="dialog"][aria-label="开始"], [role="dialog"][aria-label="Get started" i]',
    );
    for (const dlg of welcomeDialogs) {
      if (!isVisibleCardOrMock(dlg)) continue;
      const closeBtn = queryFirstSafe(
        dlg,
        'button[aria-label*="close" i], button[aria-label*="关闭"], button[aria-label*="關閉"]',
      ) as HTMLElement | null;
      if (closeBtn && !isDisabledButton(closeBtn)) {
        closeBtn.click();
        return true;
      }
      if (typeof KeyboardEvent === 'function') {
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }),
        );
        return true;
      }
    }
    return false;
  }

  async function dismissVidsPopups(): Promise<void> {
    dismissObservedVidsWelcomeModal();
    await dismissBenignDialogs({
      platform: 'vids',
      maxPasses: 3,
      checkGate: () => {
        const quota = detectGateOrQuotaError();
        if (quota) {
          throw makeCodedError('QUOTA_FULL', quota);
        }
      },
    });
  }

  function isVidsEditorReady(): boolean {
    return /\/videos\/d\/[^/?#]+/i.test(String(location.pathname || ''));
  }

  function readSidebarState(): {
    sidebarOpen: boolean;
    promptEditorReady: boolean;
    tabsCount: number;
  } {
    const sidebar = queryFirstSafe(document, SIDEBAR_SELECTOR);
    const sidebarOpen = Boolean(
      sidebar &&
        typeof sidebar.getBoundingClientRect === 'function' &&
        sidebar.getBoundingClientRect().width > 100,
    );
    const editor = queryFirstSafe(document, PROMPT_EDITOR_SELECTOR);
    const promptEditorReady = Boolean(editor && isVisibleCardOrMock(editor));
    const tabsCount = queryAllSafe(document, TAB_BUTTONS_SELECTOR).length;
    return { sidebarOpen, promptEditorReady, tabsCount };
  }

  async function probeGateAndAccount(): Promise<Record<string, unknown>> {
    await waitForCondition(
      () => {
        const quotaWarning = detectGateOrQuotaError();
        if (quotaWarning) {
          throw makeCodedError('QUOTA_FULL', quotaWarning);
        }
        if (
          document.readyState === 'complete' &&
          isVidsEditorReady() &&
          (readEmailFromDom() || document.querySelector('[role="main"], canvas, [contenteditable="true"]'))
        ) {
          return true;
        }
        return null;
      },
      10_000,
      { intervalMs: 0 },
    );

    const quotaWarning = detectGateOrQuotaError();
    if (quotaWarning) {
      throw makeCodedError('QUOTA_FULL', quotaWarning);
    }

    if (!isVidsEditorReady()) {
      throw makeCodedError(
        'BUSINESS_ERROR',
        '当前账号未能进入 Vids 视频编辑页（可能无 Vids 权限或停留在首页），请点「去处理」确认',
      );
    }

    await dismissVidsPopups();

    let state = readSidebarState();
    if (!state.sidebarOpen) {
      const railBtn =
        (document.getElementById('content-library-rail-video-generation-element') as HTMLElement | null) ||
        (document.querySelector(
          '[aria-label*="AI video" i], [aria-label*="AI 视频"], [aria-label*="AI 影片"], [aria-label*="生成 AI 视频片段"]',
        ) as HTMLElement | null);
      if (railBtn) {
        railBtn.click();
        await waitForCondition(
          () => {
            const next = readSidebarState();
            return next.sidebarOpen && (next.promptEditorReady || next.tabsCount > 0) ? true : null;
          },
          3_000,
          { intervalMs: 120 },
        );
      }
    }

    const container = queryFirstSafe(document, '.collapsiblePromptBoxContainerWithTabs');
    const toggleBtn = queryFirstSafe(
      document,
      'button.collapsiblePromptBoxToggleExpansionButton',
    ) as HTMLElement | null;
    if (
      container &&
      !hasClassSafe(container, 'collapsiblePromptBoxContainerWithTabsExpanded') &&
      toggleBtn &&
      !isDisabledButton(toggleBtn)
    ) {
      toggleBtn.click();
      await waitForCondition(
        () => (readSidebarState().promptEditorReady ? true : null),
        1_500,
        { intervalMs: 100 },
      );
    }

    state = readSidebarState();
    const quotaAfterSidebarOpen = detectGateOrQuotaError();
    if (quotaAfterSidebarOpen) {
      throw makeCodedError('QUOTA_FULL', quotaAfterSidebarOpen);
    }
    if (!state.sidebarOpen || (!state.promptEditorReady && state.tabsCount === 0)) {
      throw makeCodedError(
        'DOM_NOT_READY',
        'Google Vids AI 视频侧边栏或提示词控件尚未就绪，请检查编辑页加载状态',
      );
    }

    return {
      ok: true,
      url: String(location.href || ''),
      title: String(document.title || ''),
      email: readEmailFromDom(),
      quotaWarning: null,
      inEditor: isVidsEditorReady(),
      sidebarOpen: state.sidebarOpen,
      promptEditorReady: state.promptEditorReady,
      tabsCount: state.tabsCount,
    };
  }

  const root = window as unknown as {
    __FVS_WORKERS__?: Record<string, { version: string; call: (m: string, p?: unknown) => Promise<unknown> }>;
  };
  const registry = (root.__FVS_WORKERS__ = root.__FVS_WORKERS__ || {});
  registry[WORKER_KEY] = {
    version: '1.2.8',
    async call(method: string, params?: unknown) {
      const rawParams =
        params !== null && typeof params === 'object' && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : undefined;
      if (method === 'checkGateAndAccount') {
        return probeGateAndAccount();
      }
      if (method === 'snapshotVidsBaseline') {
        return snapshotVidsBaseline();
      }
      if (method === 'checkVidsErrorState') {
        return checkVidsErrorState(
          rawParams as
            | {
                baselineFailedCount?: number;
                baselineFailedTexts?: string[];
                baselineAlertTexts?: string[];
              }
            | undefined,
        );
      }
      if (method === 'pollVidsGenerationStatus') {
        return pollVidsGenerationStatus(
          rawParams as
            | {
                baselineGenIds?: string[];
                baselineVideoSrcs?: string[];
                baselineFailedCount?: number;
                baselineFailedTexts?: string[];
                baselineAlertTexts?: string[];
              }
            | undefined,
        );
      }
      if (method === 'scanVidsVideoCards') {
        return scanVidsVideoCards(rawParams as { maxCards?: number } | undefined);
      }
      if (method === '__ping__') {
        const quotaWarning = detectGateOrQuotaError();
        return {
          url: location.href,
          title: document.title,
          email: readEmailFromDom(),
          quotaWarning,
          inEditor: isVidsEditorReady(),
        };
      }
      throw new Error(`UNKNOWN_METHOD:${method}`);
    },
  };
})();
