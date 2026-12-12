export interface DismissPopupsOptions {
  platform: 'flow' | 'vids';
  closeTransientOverlays?: boolean;
  acceptCropSave?: boolean;
}

export interface DismissPopupsResult {
  ok: boolean;
  dismissedCount: number;
  actions: string[];
  gateDetected: 'verification' | 'auth' | null;
}

/**
 * Self-contained browser script snippet defining `readNonGridBodyText()`, which walks
 * `document.body` without `cloneNode(true)` and excludes script/style/template/Flow-grid-tile
 * subtrees so historical `flow-error-tile` items cannot trigger false verification gates.
 */
export const FLOW_NON_GRID_BODY_TEXT_JS = `const readNonGridBodyText = () => {
      const body = document.body;
      if (!body) return '';
      const SKIP_TAGS = new Set([
        'SCRIPT',
        'STYLE',
        'NOSCRIPT',
        'TEMPLATE',
        'FLOW-ERROR-TILE',
        'FLOW-VIDEO-TILE',
        'FLOW-GRID-TILE-CONTAINER',
      ]);
      const parts = [];
      let totalLen = 0;
      if (typeof document.createTreeWalker === 'function') {
        const walker = document.createTreeWalker(
          body,
          5 /* NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT */,
          {
            acceptNode(node) {
              if (node.nodeType === 1) {
                const tag = String(node.tagName || '').toUpperCase();
                return SKIP_TAGS.has(tag) ? 2 /* FILTER_REJECT */ : 3 /* FILTER_SKIP */;
              }
              return node.nodeType === 3 ? 1 /* FILTER_ACCEPT */ : 3 /* FILTER_SKIP */;
            },
          },
        );
        let cur;
        while ((cur = walker.nextNode()) && totalLen < 4000) {
          const t = String(cur.nodeValue ?? cur.textContent ?? '').replace(/\\s+/g, ' ').trim();
          if (t) {
            parts.push(t);
            totalLen += t.length + 1;
          }
        }
        return parts.join('\\n').slice(0, 4000);
      }
      if (body.childNodes && typeof body.childNodes.length === 'number' && body.childNodes.length > 0) {
        const visit = (node) => {
          if (!node || totalLen >= 4000) return;
          if (node.nodeType === 3) {
            const t = String(node.nodeValue ?? node.textContent ?? '').replace(/\\s+/g, ' ').trim();
            if (t) {
              parts.push(t);
              totalLen += t.length + 1;
            }
            return;
          }
          if (node.nodeType === 1 || typeof node.tagName === 'string') {
            const tag = String(node.tagName || '').toUpperCase();
            if (SKIP_TAGS.has(tag)) return;
          }
          const children = node.childNodes;
          if (children && typeof children.length === 'number') {
            for (let i = 0; i < children.length && totalLen < 4000; i++) {
              visit(children[i]);
            }
            return;
          }
          if (typeof node.innerText === 'string' || typeof node.textContent === 'string') {
            const t = String(node.innerText ?? node.textContent ?? '').replace(/\\s+/g, ' ').trim();
            if (t) {
              parts.push(t);
              totalLen += t.length + 1;
            }
          }
        };
        visit(body);
        return parts.join('\\n').slice(0, 4000);
      }
      return String(body.innerText || body.textContent || '').slice(0, 4000);
    };`;

/**
 * Generates a self-contained browser script that safely dismisses benign onboarding,
 * consent, What's New, cookie, crop-save, and stale overlay popups on Google Flow / Vids.
 *
 * CRITICAL INVARIANTS:
 * - Zero `window.fetch`, `XMLHttpRequest`, `Object.prototype`, or `HTMLInputElement.prototype` usage.
 * - Gate-first check: never clicks anything if a verification/CAPTCHA/unusual-activity or login wall is present.
 * - Destructive blocklist: never clicks delete/remove/sign-out/upgrade/billing actions.
 */
export function buildDismissPopupsScript(options: DismissPopupsOptions): string {
  const cfg = {
    platform: options.platform,
    closeTransientOverlays: options.closeTransientOverlays ?? false,
    acceptCropSave: options.acceptCropSave ?? false,
  };
  return `(async () => {
    const cfg = ${JSON.stringify(cfg)};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const actions = [];
    let dismissedCount = 0;

    const CHALLENGE_URL_RE = /\\/sorry\\/index|\\/checkpoint|\\/challenge\\//i;
    const STRIP_FOOTER_RE = /(?:this\\s+site\\s+is\\s+protected\\s+by\\s+recaptcha|protected\\s+by\\s+recaptcha|本网站受\\s*recaptcha\\s*保护|本網站受\\s*recaptcha\\s*保護)[^\\n。.]*/gi;
    const VERIFICATION_TEXT_RE = /verify\\s+you\\s+are\\s+human|confirm\\s+you(?:'|’)re\\s+not\\s+a\\s+robot|unusual\\s+activity|unusual\\s+traffic|suspicious\\s+activity|automated\\s+queries|异常活动|異常活動|不尋常的活動|人机验证|人機驗證|安全验证|安全驗證/i;
    const AUTH_RE = /sign\\s+in\\s+again|session\\s+expired|not\\s+signed\\s+in|authentication\\s+required|登录已过期|登入已過期|请重新登录/i;
    const DESTRUCTIVE_RE = /(?:delete|remove|discard|erase|sign\\s*out|log\\s*out|logout|upgrade|subscribe|purchase|buy\\s+credits|billing|payment|leave\\s+page|cancel\\s+plan|claim(?:\\s+offer)?|view\\s+all\\s+changelogs|查看所有變更記錄|查看所有变更记录|兑换|領取|领取|删除|刪除|移除|丢弃|捨棄|退出登录|退出登入|登出|升级|升級|购买|購買|订阅|訂閱|付款|付费)/i;
    const SAFE_BUTTON_RE = /^(?:got\\s*it|ok|okay|continue(?:\\s+to\\s+upload)?|dismiss|close|accept(?:\\s+all|\\s*(?:&|and)\\s*continue)?|i\\s+agree(?:[，,]?\\s*(?:do\\s+not|don't)\\s+show\\s+again|\\s*(?:&|and)\\s*continue)?|agree(?:\\s*(?:&|and)\\s*continue)?|allow(?:\\s+all)?|confirm(?:\\s*(?:&|and)\\s*continue)?|done|next|skip(?:\\s+tour)?|not\\s+now|maybe\\s+later|no\\s+thanks|start\\s+creating|try\\s+it(?:\\s+now)?|get\\s*started|understand|i\\s+understand|开始使用|開始使用|立即开始|立即開始|进入|進入|继续使用|繼續使用|下一步|我同意(?:[，,]\\s*(?:不再显示|不再顯示|不要再显示|不要再顯示))?|同意并继续|同意並繼續|同意并上传|同意並上傳|同意|接受(?:并继续|並繼續)?|全部接受|允许|允許|确定|確定|确认(?:并继续|確認並繼續)?|完成|关闭|關閉|跳过(?:引导|導覽)?|跳過(?:導覽|引导)?|以后再说|以後再說|暂不|暫不|不用了|开始创作|開始創作|知道了|我知道了|好的|明白|继续|繼續|立即体验|立即體驗)$/i;
    const CROP_BUTTON_RE = /^(?:crop\\s*(?:and|&)\\s*save|save|apply|confirm|done|ok|裁切并保存|裁切並儲存|裁剪并保存|裁剪並儲存|保存|儲存|应用|套用|确认|確認|完成)$/i;
    const SAFE_CLOSE_ARIA_RE = /(?:close|dismiss|关闭|關閉)/i;
    const BANNER_HINT_RE = /(?:cookie|cookies|privacy|consent|privacy\\s+policy|welcome|what's\\s+new|new\\s+feature|changelog|introduc|tutorial|walkthrough|tip|notice|disclaimer|experimental|terms|policy|agreement|promo|survey|retention|expire|隐私|隱私|条款|條款|协议|協議|新功能|欢迎|歡迎|提示|了解|同意|實驗性|更新|日志|日誌)/i;
    const CONSENT_CHECKBOX_RE = /(?:agree|terms|policy|understand|consent|accept|rights|permission|own|upload|likeness|image|media|guideline|同意|条款|條款|协议|協議|授权|授權|权限|權限|权利|權利|上传|上傳|图片|圖片|知悉|明白|规范|規範)/i;
    const MARKETING_BOX_RE = /(?:marketing|promotional|newsletter|research|survey|email\\s+updates|营销|行銷|推广|推廣|邮件|郵件|调研|調研|问卷|問卷)/i;

    const isVisible = (el) => {
      if (!el || !el.isConnected) return false;
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 4 && rect.height > 4;
    };

    const getControlLabel = (el) => {
      const clone = el.cloneNode(true);
      clone.querySelectorAll('mat-icon, svg').forEach((ic) => ic.remove());
      const cleanText = String(clone.textContent || '').replace(/\\s+/g, ' ').trim();
      const rawText = String(el.textContent || '').replace(/\\s+/g, ' ').trim();
      const aria = String(el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
      const title = String(el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim();
      return { cleanText, rawText, aria, title, combined: [cleanText, aria, title].filter(Boolean).join(' ').trim() };
    };

    const isClickableSafe = (el) => {
      if (!isVisible(el)) return false;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const info = getControlLabel(el);
      if (DESTRUCTIVE_RE.test(info.combined) || DESTRUCTIVE_RE.test(info.rawText)) return false;
      return true;
    };

    const hasActiveCaptchaChallengeFrame = () => {
      const iframes = Array.from(
        document.querySelectorAll('iframe[src*="recaptcha/api2/bframe"], iframe[src*="recaptcha/enterprise/bframe"], iframe[src*="hcaptcha.com"]'),
      );
      return iframes.some((fr) => {
        if (!isVisible(fr)) return false;
        const r = fr.getBoundingClientRect();
        return r.width > 120 && r.height > 120;
      });
    };

    const sanitizeFooter = (txt) => String(txt || '').replace(STRIP_FOOTER_RE, ' ');

    ${FLOW_NON_GRID_BODY_TEXT_JS}

    const readBodyTextForGate = () => {
      const body = document.body;
      if (!body) return '';
      if (cfg.platform === 'flow') {
        return sanitizeFooter(readNonGridBodyText());
      }
      return sanitizeFooter(String(body.innerText || '').slice(0, 4000));
    };

    const detectGate = () => {
      const href = String(location.href || '').toLowerCase();
      const title = String(document.title || '');
      const bodyText = readBodyTextForGate();
      if (
        CHALLENGE_URL_RE.test(href) ||
        hasActiveCaptchaChallengeFrame() ||
        VERIFICATION_TEXT_RE.test(title + '\\n' + bodyText)
      ) {
        return 'verification';
      }
      if (
        href.includes('accounts.google.com') &&
        /(?:signin|servicelogin|interactivelogin|chooser|accountchooser)/i.test(href)
      ) {
        return 'auth';
      }
      if (AUTH_RE.test(bodyText)) {
        return 'auth';
      }
      const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"], mat-dialog-container, .mat-mdc-dialog-container, dialog[open], .modal-dialog');
      for (const dlg of dialogs) {
        if (!isVisible(dlg)) continue;
        const txt = sanitizeFooter(String(dlg.textContent || '').slice(0, 2000));
        if (VERIFICATION_TEXT_RE.test(txt)) return 'verification';
        if (AUTH_RE.test(txt)) return 'auth';
      }
      return null;
    };

    const initialGate = detectGate();
    if (initialGate) {
      return { ok: true, dismissedCount: 0, actions: [], gateDetected: initialGate };
    }

    const clickEl = (el, label) => {
      try { if (typeof el.focus === 'function') el.focus(); } catch {}
      try {
        if (typeof PointerEvent !== 'undefined') {
          el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, view: window }));
          el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, view: window }));
        }
      } catch {}
      el.click();
      dismissedCount++;
      actions.push(label);
    };

    for (let pass = 0; pass < 8; pass++) {
      const gate = detectGate();
      if (gate) {
        return { ok: true, dismissedCount, actions, gateDetected: gate };
      }

      let didDismissThisPass = false;

      // 1. Google Vids welcome templates modal -> enter AI Video sidebar directly
      if (cfg.platform === 'vids') {
        const welcomeDlg = document.querySelector('#insertabletemplates-dialog-notforstyling[role="dialog"]');
        if (welcomeDlg && isVisible(welcomeDlg)) {
          const entryBtn = welcomeDlg.querySelector('button.appsDocsGettingStartedEntryPointSelectionViewButton.videogen');
          if (entryBtn && isClickableSafe(entryBtn)) {
            clickEl(entryBtn, 'vids:welcome-videogen');
            await sleep(300);
            didDismissThisPass = true;
            continue;
          }
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
          dismissedCount++;
          actions.push('vids:welcome-esc');
          await sleep(220);
          didDismissThisPass = true;
          continue;
        }
      }

      const scrollDialogToBottom = async (dlg) => {
        const cueBtn = Array.from(dlg.querySelectorAll('button.scroll-cue-button, [class*="scroll-cue" i]')).find(
          (b) => isVisible(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true',
        );
        if (cueBtn) {
          cueBtn.click();
          await sleep(160);
        }
        const containers = Array.from(
          dlg.querySelectorAll('.privacy-content, mat-dialog-content, .mat-mdc-dialog-content, [class*="scroll" i]'),
        );
        containers.push(dlg);
        for (const sc of containers) {
          if (sc && typeof sc.scrollHeight === 'number' && typeof sc.clientHeight === 'number' && sc.scrollHeight > sc.clientHeight + 4) {
            try {
              sc.scrollTop = sc.scrollHeight;
              sc.dispatchEvent(new Event('scroll', { bubbles: true }));
            } catch {}
          }
        }
        const endTarget = dlg.querySelector('.scroll-end-target');
        if (endTarget && typeof endTarget.scrollIntoView === 'function') {
          try { endTarget.scrollIntoView({ block: 'end' }); } catch {}
        }
        await sleep(140);
      };

      // 2. Visible modal dialogs (onboarding, changelog, upload consent, model ToS, promo/upsell, alerts, crop/save)
      const dialogSelectors = [
        '[role="dialog"]',
        '[role="alertdialog"]',
        'mat-dialog-container',
        '.mat-mdc-dialog-container',
        'dialog[open]',
        '.modal-dialog',
        '.docs-gm-dialog',
        '.javascriptMaterialdesignGm3WizDialog-dialog__container',
        'app-onboarding-dialog',
        'flow-change-log-modal',
        'flow-upload-consent-dialog',
        'flow-g1-promo-dialog',
        'flow-g1-upsell-dialog',
        'flow-retention-optin-dialog',
        'flow-confirmation-dialog',
        'flow-feedback-dialog',
        'flow-likeness-dialog',
        'flow-ingredient-crop-dialog',
      ].join(', ');
      const dialogs = Array.from(document.querySelectorAll(dialogSelectors));

      for (const dlg of dialogs) {
        if (!isVisible(dlg)) continue;
        if (
          dlg.matches('flow-add-menu-popover-content, flow-prompt-box-settings, flow-account-panel, flow-media-picker-dialog, flow-video-trimmer-dialog') ||
          dlg.closest('flow-add-menu-popover-content, flow-prompt-box-settings, flow-account-panel, flow-media-picker-dialog, flow-video-trimmer-dialog') ||
          dlg.querySelector('flow-add-menu-popover-content, flow-prompt-box-settings, flow-account-panel')
        ) {
          continue;
        }

        const dlgText = sanitizeFooter(String(dlg.textContent || '').replace(/\\s+/g, ' ').trim());
        if (VERIFICATION_TEXT_RE.test(dlgText)) {
          return { ok: true, dismissedCount, actions, gateDetected: 'verification' };
        }
        if (AUTH_RE.test(dlgText)) {
          return { ok: true, dismissedCount, actions, gateDetected: 'auth' };
        }

        if (cfg.platform === 'flow') {
          // (a) app-onboarding-dialog (2-step Next -> scroll privacy policy -> Continue)
          if (dlg.matches('app-onboarding-dialog') || dlg.querySelector('app-onboarding-dialog, flow-privacy-policy-v1, .privacy-content')) {
            const isStep2 =
              dlg.classList.contains('privacy-policy-step') ||
              Boolean(dlg.querySelector('.privacy-policy-step, flow-privacy-policy-v1, .privacy-content, button.scroll-cue-button'));
            if (isStep2) {
              await scrollDialogToBottom(dlg);
              let acceptBtn = null;
              for (let w = 0; w < 10; w++) {
                acceptBtn = Array.from(dlg.querySelectorAll('mat-dialog-actions button, button, [role="button"]')).find((b) => {
                  if (!isClickableSafe(b)) return false;
                  const lbl = getControlLabel(b);
                  if (/^(?:previous|上一步|返回)$/i.test(lbl.cleanText)) return false;
                  return (
                    b.classList.contains('flow-button-primary') ||
                    b.getAttribute('variant') === 'primary' ||
                    /^(?:continue|accept|agree|done|继续|繼續|同意|接受|完成)$/i.test(lbl.cleanText)
                  );
                }) || null;
                if (acceptBtn) break;
                await sleep(150);
              }
              if (acceptBtn) {
                clickEl(acceptBtn, 'flow:onboarding-privacy-continue');
                await sleep(320);
                didDismissThisPass = true;
                break;
              }
            } else {
              const nextBtn = Array.from(dlg.querySelectorAll('mat-dialog-actions button, button, [role="button"]')).find((b) => {
                if (!isClickableSafe(b)) return false;
                const lbl = getControlLabel(b);
                return (
                  b.classList.contains('flow-button-primary') ||
                  b.getAttribute('variant') === 'primary' ||
                  /^(?:next|continue|下一步|继续|繼續)$/i.test(lbl.cleanText)
                );
              }) || null;
              if (nextBtn) {
                clickEl(nextBtn, 'flow:onboarding-step1-next');
                await sleep(320);
                didDismissThisPass = true;
                break;
              }
            }
          }

          // (b) #changelog-dialog / flow-change-log-modal
          if (dlg.id === 'changelog-dialog' || dlg.matches('flow-change-log-modal') || dlg.querySelector('flow-change-log-modal, .change-log-modal')) {
            let startBtn = null;
            for (let w = 0; w < 5; w++) {
              startBtn = Array.from(dlg.querySelectorAll('.change-log-modal-actions button, mat-dialog-actions button, button, [role="button"]')).find((b) => {
                if (!isClickableSafe(b)) return false;
                const lbl = getControlLabel(b);
                if (/(?:changelog|變更記錄|变更记录)/i.test(lbl.combined)) return false;
                return (
                  b.classList.contains('flow-button-primary') ||
                  b.hasAttribute('cdkfocusinitial') ||
                  /^(?:get\\s*started|got\\s*it|ok|close|done|continue|开始使用|開始使用|知道了|关闭|關閉|继续|繼續)$/i.test(lbl.cleanText)
                );
              }) || null;
              if (startBtn) break;
              await sleep(150);
            }
            if (startBtn) {
              clickEl(startBtn, 'flow:changelog-get-started');
            } else {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
              dismissedCount++;
              actions.push('flow:changelog-esc');
            }
            await sleep(240);
            didDismissThisPass = true;
            break;
          }

          // (c) flow-upload-consent-dialog
          if (dlg.matches('flow-upload-consent-dialog') || dlg.querySelector('flow-upload-consent-dialog, .agree-actions-group')) {
            const actionBtns = Array.from(dlg.querySelectorAll('.agree-actions-group button, .dialog-actions-container button, mat-dialog-actions button, button, [role="button"]')).filter(isClickableSafe);
            const dontShowBtn = actionBtns.find((b) => {
              const lbl = getControlLabel(b);
              return /(?:do\\s*not\\s*show\\s*again|don't\\s*show\\s*again|不再显示|不再顯示|不要再显示|不要再顯示)/i.test(lbl.combined);
            }) || null;
            const agreeBtn = dontShowBtn || actionBtns.find((b) => {
              const lbl = getControlLabel(b);
              if (/^(?:cancel|取消)$/i.test(lbl.cleanText)) return false;
              return b.hasAttribute('cdkfocusinitial') || b.classList.contains('flow-button-primary') || /^(?:i\\s+agree|agree|accept|confirm|我同意|同意|接受|确认|確認)/i.test(lbl.cleanText);
            }) || null;
            if (agreeBtn) {
              clickEl(agreeBtn, dontShowBtn ? 'flow:upload-consent-dont-show' : 'flow:upload-consent-agree');
              await sleep(240);
              didDismissThisPass = true;
              break;
            }
          }

          // (d) .flow-model-tos-dialog-panel
          if (dlg.classList.contains('flow-model-tos-dialog-panel') || dlg.closest('.flow-model-tos-dialog-panel')) {
            await scrollDialogToBottom(dlg);
            const checkboxes = Array.from(dlg.querySelectorAll('input[type="checkbox"], [role="checkbox"], mat-checkbox'));
            for (const cb of checkboxes) {
              if (!isVisible(cb)) continue;
              const isChecked = cb.checked === true || cb.getAttribute('aria-checked') === 'true' || cb.querySelector('input[type="checkbox"]')?.checked === true;
              if (isChecked) continue;
              const labelTxt = String(cb.closest('label, mat-checkbox, div')?.textContent || dlgText);
              if (MARKETING_BOX_RE.test(labelTxt)) continue;
              if (CONSENT_CHECKBOX_RE.test(labelTxt)) {
                (cb.querySelector('input, button') || cb).click();
                actions.push('flow:model-tos-checkbox');
                await sleep(160);
              }
            }
            const tosBtn = Array.from(dlg.querySelectorAll('mat-dialog-actions button, button, [role="button"]')).find((b) => {
              if (!isClickableSafe(b)) return false;
              const lbl = getControlLabel(b);
              if (/^(?:cancel|decline|取消|拒绝|拒絕)$/i.test(lbl.cleanText)) return false;
              return b.classList.contains('flow-button-primary') || b.hasAttribute('cdkfocusinitial') || SAFE_BUTTON_RE.test(lbl.cleanText);
            }) || null;
            if (tosBtn) {
              clickEl(tosBtn, 'flow:model-tos-agree');
              await sleep(240);
              didDismissThisPass = true;
              break;
            }
          }

          // (e) flow-g1-promo-dialog / upsell modals
          if (
            dlg.matches('flow-g1-promo-dialog, flow-g1-upsell-dialog, flow-applet-feature-upsell-modal, flow-applet-upgrade-modal') ||
            dlg.classList.contains('flow-g1-promo-dialog-panel') ||
            dlg.classList.contains('flow-g1-upsell-dialog-panel') ||
            dlg.querySelector('flow-g1-promo-dialog, flow-g1-upsell-dialog, flow-applet-feature-upsell-modal, flow-applet-upgrade-modal')
          ) {
            const dismissBtn = Array.from(dlg.querySelectorAll('button.no-thanks-button, button.close-button, button, [role="button"]')).find((b) => {
              if (!isClickableSafe(b)) return false;
              const lbl = getControlLabel(b);
              const iconTxt = String(b.querySelector('mat-icon')?.textContent || '').trim().toLowerCase();
              return b.classList.contains('no-thanks-button') || b.classList.contains('close-button') || iconTxt === 'close' || SAFE_CLOSE_ARIA_RE.test(lbl.aria) || /^(?:no\\s*thanks|close|dismiss|not\\s*now|不用了|以后再说|以後再說|关闭|關閉)$/i.test(lbl.cleanText);
            }) || null;
            if (dismissBtn) {
              clickEl(dismissBtn, 'flow:promo-or-upsell-dismiss');
            } else {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
              dismissedCount++;
              actions.push('flow:promo-or-upsell-esc');
            }
            await sleep(220);
            didDismissThisPass = true;
            break;
          }

          // (f) flow-ingredient-crop-dialog
          if (dlg.matches('flow-ingredient-crop-dialog') || dlg.querySelector('flow-ingredient-crop-dialog, flow-image-cropper')) {
            if (cfg.acceptCropSave) {
              const saveBtn =
                Array.from(dlg.querySelectorAll('.header-right button, mat-dialog-actions button, button')).find((b) => {
                  if (!isClickableSafe(b)) return false;
                  const lbl = getControlLabel(b);
                  return CROP_BUTTON_RE.test(lbl.cleanText) || CROP_BUTTON_RE.test(lbl.aria);
                }) ||
                Array.from(dlg.querySelectorAll('.header-right button')).find(isClickableSafe) ||
                null;
              if (saveBtn) {
                clickEl(saveBtn, 'flow:crop-save');
                await sleep(220);
                didDismissThisPass = true;
                break;
              }
            } else {
              const backBtn = Array.from(dlg.querySelectorAll('.header-left button, button.close-button, button')).find((b) => {
                if (!isClickableSafe(b)) return false;
                const lbl = getControlLabel(b);
                const iconTxt = String(b.querySelector('mat-icon')?.textContent || '').trim().toLowerCase();
                return iconTxt === 'close' || iconTxt === 'arrow_back' || SAFE_CLOSE_ARIA_RE.test(lbl.aria);
              }) || null;
              if (backBtn) {
                clickEl(backBtn, 'flow:crop-close');
              } else {
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
                dismissedCount++;
                actions.push('flow:crop-esc');
              }
              await sleep(220);
              didDismissThisPass = true;
              break;
            }
          }

          // (g) Secondary / destructive-guard close-only modals
          if (
            dlg.matches('flow-retention-optin-dialog, flow-confirmation-dialog, flow-feedback-dialog, flow-likeness-dialog, flow-share-dialog, flow-project-share-dialog, flow-submit-to-gallery-dialog, flow-youtube-publish-dialog') ||
            dlg.querySelector('flow-retention-optin-dialog, flow-confirmation-dialog, flow-feedback-dialog, flow-likeness-dialog')
          ) {
            const closeBtn = Array.from(dlg.querySelectorAll('button, [role="button"]')).find((b) => {
              if (!isClickableSafe(b)) return false;
              const lbl = getControlLabel(b);
              const iconTxt = String(b.querySelector('mat-icon')?.textContent || '').trim().toLowerCase();
              return b.classList.contains('close-button') || b.classList.contains('close-btn') || iconTxt === 'close' || SAFE_CLOSE_ARIA_RE.test(lbl.aria) || /^(?:cancel|close|dismiss|关闭|關閉|取消)$/i.test(lbl.cleanText);
            }) || null;
            if (closeBtn) {
              clickEl(closeBtn, 'flow:secondary-dialog-close');
            } else {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
              dismissedCount++;
              actions.push('flow:secondary-dialog-esc');
            }
            await sleep(220);
            didDismissThisPass = true;
            break;
          }
        }

        const looksLikeCropModal =
          cfg.acceptCropSave &&
          (/(?:crop|aspect|裁剪|裁切)/i.test(dlgText) || Boolean(dlg.querySelector('canvas, [class*="crop" i]')));

        // Check unchecked terms/agree/authorization checkboxes (skip marketing/research) before clicking confirm
        let checkedConsentBox = false;
        const checkboxes = Array.from(dlg.querySelectorAll('input[type="checkbox"], [role="checkbox"], mat-checkbox'));
        for (const cb of checkboxes) {
          if (!isVisible(cb)) continue;
          const isChecked =
            cb.checked === true ||
            cb.getAttribute('aria-checked') === 'true' ||
            cb.querySelector('input[type="checkbox"]')?.checked === true;
          if (isChecked) continue;
          const labelTxt = String(cb.closest('label, mat-checkbox, div')?.textContent || dlgText);
          if (MARKETING_BOX_RE.test(labelTxt)) continue;
          if (CONSENT_CHECKBOX_RE.test(labelTxt)) {
            const clickTarget = cb.querySelector('input, button') || cb;
            clickTarget.click();
            actions.push('dialog:check-consent');
            checkedConsentBox = true;
          }
        }
        if (checkedConsentBox) {
          await sleep(220);
        }

        const buttons = Array.from(dlg.querySelectorAll('button, [role="button"]')).filter(isClickableSafe);
        let chosenBtn = null;
        let chosenReason = '';

        if (looksLikeCropModal) {
          chosenBtn = buttons.find((b) => {
            const lbl = getControlLabel(b);
            return CROP_BUTTON_RE.test(lbl.cleanText) || CROP_BUTTON_RE.test(lbl.aria);
          }) || null;
          if (chosenBtn) chosenReason = 'dialog:crop-save';
        }

        if (!chosenBtn) {
          chosenBtn = buttons.find((b) => {
            const lbl = getControlLabel(b);
            if (/^(?:previous|上一步)$/i.test(lbl.cleanText)) return false;
            return SAFE_BUTTON_RE.test(lbl.cleanText) || SAFE_BUTTON_RE.test(lbl.aria);
          }) || null;
          if (chosenBtn) chosenReason = 'dialog:safe-button';
        }

        if (!chosenBtn) {
          chosenBtn = buttons.find((b) => {
            const lbl = getControlLabel(b);
            const iconTxt = String(b.querySelector('mat-icon')?.textContent || '').trim().toLowerCase();
            return (
              b.classList.contains('close-button') ||
              b.classList.contains('close-btn') ||
              b.classList.contains('header-close-btn') ||
              iconTxt === 'close' ||
              SAFE_CLOSE_ARIA_RE.test(lbl.aria) ||
              SAFE_CLOSE_ARIA_RE.test(lbl.title)
            );
          }) || null;
          if (chosenBtn) chosenReason = 'dialog:close-icon';
        }

        if (chosenBtn) {
          clickEl(chosenBtn, chosenReason);
          await sleep(180);
          didDismissThisPass = true;
          break;
        }

        const hasBackdrop = Boolean(document.querySelector('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .modal-backdrop'));
        if (hasBackdrop && BANNER_HINT_RE.test(dlgText)) {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
          dismissedCount++;
          actions.push('dialog:esc');
          await sleep(180);
          didDismissThisPass = true;
          break;
        }
      }
      if (didDismissThisPass) continue;

      // 3. Explicit Flow / Glue cookie & announcement banners
      if (cfg.platform === 'flow') {
        const cookieBtn = document.querySelector('div.glue-cookie-notification-bar:not([aria-hidden="true"]) button.glue-cookie-notification-bar__accept, .glue-cookie-notification-bar button.glue-cookie-notification-bar__accept');
        if (cookieBtn && isClickableSafe(cookieBtn)) {
          clickEl(cookieBtn, 'banner:cookie-accept');
          await sleep(180);
          didDismissThisPass = true;
          continue;
        }

        const flowBannerBtn = Array.from(
          document.querySelectorAll([
            'flow-announcement-banner button.announcement-banner-dismiss-button',
            'flow-banner button.banner-dismiss-button',
            'flow-g1-promotional-banner button',
            'flow-model-availability-notice-card button',
            'flow-smart-app-banner button',
            'flow-promotion-banner button',
            'flow-compact-promotion-banner-card button',
            'flow-credit-banner button',
            'flow-agent-centric-walkthrough button',
          ].join(', ')),
        ).find((b) => {
          if (!isClickableSafe(b)) return false;
          const lbl = getControlLabel(b);
          const iconTxt = String(b.querySelector('mat-icon')?.textContent || '').trim().toLowerCase();
          return (
            b.classList.contains('announcement-banner-dismiss-button') ||
            b.classList.contains('banner-dismiss-button') ||
            b.classList.contains('close-button') ||
            iconTxt === 'close' ||
            SAFE_CLOSE_ARIA_RE.test(lbl.aria) ||
            SAFE_BUTTON_RE.test(lbl.cleanText)
          );
        });
        if (flowBannerBtn) {
          clickEl(flowBannerBtn, 'banner:flow-explicit-dismiss');
          await sleep(180);
          didDismissThisPass = true;
          continue;
        }
      }

      // 4. Cookie consent banners, onboarding coachmarks, promo banners, and feature tour tooltips
      const promoCloseBtn = Array.from(document.querySelectorAll('video.promotion-banner-background')).map((vid) => {
        const container = vid.closest('section, div, article') || vid.parentElement;
        if (!container || !isVisible(container)) return null;
        return Array.from(container.querySelectorAll('button, [role="button"]')).find((b) => {
          if (!isClickableSafe(b)) return false;
          const lbl = getControlLabel(b);
          const iconTxt = String(b.querySelector('mat-icon')?.textContent || '').trim().toLowerCase();
          return iconTxt === 'close' || SAFE_CLOSE_ARIA_RE.test(lbl.aria) || lbl.cleanText === 'close';
        }) || null;
      }).find(Boolean);
      if (promoCloseBtn) {
        clickEl(promoCloseBtn, 'banner:promo-close');
        await sleep(180);
        didDismissThisPass = true;
        continue;
      }

      const bannerContainers = Array.from(
        document.querySelectorAll(
          '[class*="cookie" i], [class*="consent" i], [class*="coachmark" i], [class*="onboarding" i], [class*="tour" i], [role="banner"], .cdk-overlay-pane',
        ),
      );
      for (const pane of bannerContainers) {
        if (!isVisible(pane)) continue;
        if (
          pane.querySelector('flow-add-menu-popover-content, flow-prompt-box-settings, flow-account-panel, [role="menu"]') ||
          pane.matches('flow-base-prompt-box, header, nav')
        ) {
          continue;
        }
        const paneText = sanitizeFooter(String(pane.textContent || '').replace(/\\s+/g, ' ').trim());
        if (!paneText || paneText.length > 1500) continue;
        if (VERIFICATION_TEXT_RE.test(paneText) || AUTH_RE.test(paneText)) continue;
        const looksDismissable =
          BANNER_HINT_RE.test(paneText) ||
          /(?:cookie|consent|coachmark|onboarding|tour)/i.test(String(pane.className || ''));
        if (!looksDismissable) continue;

        const btns = Array.from(pane.querySelectorAll('button, [role="button"]')).filter(isClickableSafe);
        const btn = btns.find((b) => {
          const lbl = getControlLabel(b);
          const iconTxt = String(b.querySelector('mat-icon')?.textContent || '').trim().toLowerCase();
          return (
            SAFE_BUTTON_RE.test(lbl.cleanText) ||
            SAFE_BUTTON_RE.test(lbl.aria) ||
            iconTxt === 'close' ||
            SAFE_CLOSE_ARIA_RE.test(lbl.aria)
          );
        });
        if (btn) {
          clickEl(btn, 'banner:dismiss');
          await sleep(180);
          didDismissThisPass = true;
          break;
        }
      }
      if (didDismissThisPass) continue;

      // 4. Stale Flow transient overlays (picker / settings / account panel / orphaned backdrop)
      if (cfg.platform === 'flow' && cfg.closeTransientOverlays) {
        const stalePicker = document.querySelector('.cdk-overlay-pane flow-add-menu-popover-content');
        if (stalePicker && isVisible(stalePicker)) {
          const closeBtn = stalePicker.querySelector('button.header-close-btn');
          if (closeBtn && isClickableSafe(closeBtn)) {
            clickEl(closeBtn, 'flow:close-stale-picker');
          } else {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
            dismissedCount++;
            actions.push('flow:esc-stale-picker');
          }
          await sleep(180);
          didDismissThisPass = true;
          continue;
        }

        const staleSettings = document.querySelector('flow-prompt-box-settings, .settings-content-overlay');
        if (staleSettings && isVisible(staleSettings)) {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
          const trigger = document.querySelector('flow-base-prompt-box .submit-controls button.settings-trigger-button');
          if (isVisible(document.querySelector('flow-prompt-box-settings, .settings-content-overlay')) && trigger) {
            trigger.click();
          }
          dismissedCount++;
          actions.push('flow:close-stale-settings');
          await sleep(180);
          didDismissThisPass = true;
          continue;
        }

        const staleAccount = document.querySelector('flow-account-panel');
        if (staleAccount && isVisible(staleAccount)) {
          const closeBtn = staleAccount.querySelector('button.close-btn, button.close-button');
          if (closeBtn && isClickableSafe(closeBtn)) {
            clickEl(closeBtn, 'flow:close-stale-account');
          } else {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
            dismissedCount++;
            actions.push('flow:esc-stale-account');
          }
          await sleep(180);
          didDismissThisPass = true;
          continue;
        }

        const orphanBackdrop = document.querySelector('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing');
        const hasAllowedPane = Boolean(
          document.querySelector(
            '.cdk-overlay-pane flow-add-menu-popover-content, .cdk-overlay-pane flow-prompt-box-settings, .cdk-overlay-pane flow-account-panel, .cdk-overlay-pane [role="menu"]',
          ),
        );
        if (orphanBackdrop && !hasAllowedPane) {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
          orphanBackdrop.click();
          dismissedCount++;
          actions.push('flow:clear-orphan-backdrop');
          await sleep(180);
          didDismissThisPass = true;
          continue;
        }
      }

      if (!didDismissThisPass) break;
    }

    return { ok: true, dismissedCount, actions, gateDetected: null };
  })()`;
}
