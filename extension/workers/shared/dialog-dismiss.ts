/**
 * Unified benign dialog, onboarding, consent, cookie & banner dismissal
 * for Flow and Vids MV3 ISOLATED-world workers.
 * Enforces gate-first checks and destructive-action blocklist invariants.
 * CRITICAL: Zero `document`/`window`/`MutationObserver`/`setInterval` at top-level evaluation.
 */
import { ACCESS_DENIED_RE, SENSITIVE_DIALOG_RE, generationLimitKind, DISMISS_ONLY_RE } from '../../../src/shared/browser-prompts.js';
import {
  closestSelSafe,
  fastYield,
  getControlLabel,
  hasClassSafe,
  isDisabledButton,
  isVisibleElement,
  matchesSelSafe,
  queryAllSafe,
  queryFirstSafe,
  sleep,
  waitForCondition,
} from './dom-runtime.js';
import {
  BANNER_HINT_RE,
  AUTH_ERROR_RE,
  CONSENT_CHECKBOX_RE,
  CROP_DIALOG_BUTTON_RE,
  DESTRUCTIVE_ACTION_RE,
  GATE_ERROR_RE,
  MARKETING_CHECKBOX_RE,
  SAFE_CLOSE_ARIA_RE,
  SAFE_DIALOG_BUTTON_RE,
  hasActiveCaptchaChallengeFrame,
  stripLegalFooterText,
} from './safety-gate.js';

export interface DismissBenignDialogsOptions {
  platform: 'flow' | 'vids';
  acceptCropSave?: boolean;
  closeTransientOverlays?: boolean;
  maxPasses?: number;
  checkGate: () => void;
  onCloseTransientOverlays?: (recordDismiss: (label: string) => void) => Promise<boolean>;
}

export interface DismissBenignDialogsResult {
  dismissedCount: number;
  actions: string[];
}

async function scrollDialogToBottom(dlg: Element): Promise<void> {
  const cueBtn = queryAllSafe(dlg, 'button.scroll-cue-button, [class*="scroll-cue" i]').find(
    (el) => isVisibleElement(el) && !isDisabledButton(el),
  ) as HTMLElement | undefined;
  if (cueBtn && typeof cueBtn.click === 'function') {
    cueBtn.click();
    await fastYield();
  }

  const scrollCandidates = [
    ...queryAllSafe(dlg, '.privacy-content, mat-dialog-content, .mat-mdc-dialog-content, [class*="scroll" i]'),
    dlg,
  ];
  for (const sc of scrollCandidates) {
    const htmlEl = sc as HTMLElement;
    if (typeof htmlEl.scrollHeight === 'number' && typeof htmlEl.clientHeight === 'number') {
      if (htmlEl.scrollHeight > htmlEl.clientHeight + 4) {
        try {
          htmlEl.scrollTop = htmlEl.scrollHeight;
          if (typeof Event === 'function') {
            htmlEl.dispatchEvent(new Event('scroll', { bubbles: true }));
          }
        } catch {
          // ignore
        }
      }
    }
  }

  const endTarget = queryFirstSafe(dlg, '.scroll-end-target');
  if (endTarget && typeof (endTarget as HTMLElement).scrollIntoView === 'function') {
    try {
      (endTarget as HTMLElement).scrollIntoView({ block: 'end' });
    } catch {
      // ignore
    }
  }
  await fastYield();
}

export async function dismissBenignDialogs(
  options: DismissBenignDialogsOptions,
): Promise<DismissBenignDialogsResult> {
  options.checkGate();

  const isSafeClickableBtn = (btn: Element): boolean => {
    if (!isVisibleElement(btn) || isDisabledButton(btn)) return false;
    const info = getControlLabel(btn);
    return !DESTRUCTIVE_ACTION_RE.test(`${info.rawText} ${info.cleanText} ${info.aria}`);
  };

  const checkConsentBoxes = async (dlg: Element, fallbackText: string): Promise<boolean> => {
    let checkedAny = false;
    const checkboxes = queryAllSafe(dlg, 'input[type="checkbox"], [role="checkbox"], mat-checkbox');
    for (const cb of checkboxes) {
      if (!isVisibleElement(cb)) continue;
      const checked =
        (cb as HTMLInputElement).checked === true ||
        cb.getAttribute?.('aria-checked') === 'true' ||
        Boolean(queryFirstSafe(cb, 'input[type="checkbox"]:checked'));
      if (checked) continue;
      const labelTxt = String(
        closestSelSafe(cb, 'label, mat-checkbox, div')?.textContent || fallbackText,
      );
      if (MARKETING_CHECKBOX_RE.test(labelTxt)) continue;
      if (CONSENT_CHECKBOX_RE.test(labelTxt)) {
        const target = (queryFirstSafe(cb, 'input, button') as HTMLElement | null) || (cb as HTMLElement);
        target.click();
        checkedAny = true;
      }
    }
    if (checkedAny) await fastYield();
    return checkedAny;
  };

  const defaultMaxPasses = options.platform === 'vids' ? 3 : 8;
  const maxPasses =
    typeof options.maxPasses === 'number' && options.maxPasses > 0 ? options.maxPasses : defaultMaxPasses;
  const actions: string[] = [];
  let dismissedCount = 0;

  const recordDismiss = (label: string) => {
    dismissedCount++;
    actions.push(label);
  };

  const dialogSelector =
    options.platform === 'vids'
      ? [
          '[role="dialog"]',
          '[role="alertdialog"]',
          '.docs-gm-dialog',
          '.javascriptMaterialdesignGm3WizDialog-dialog__container',
          '[class*="cookie" i]',
          '[class*="consent" i]',
        ].join(', ')
      : [
          '[role="dialog"]',
          '[role="alertdialog"]',
          'mat-dialog-container',
          '.mat-mdc-dialog-container',
          'dialog[open]',
          '.modal-dialog',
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

  for (let pass = 0; pass < maxPasses; pass++) {
    options.checkGate();
    let dismissed = false;

    if (options.platform === 'vids') {
      const welcomeDialog = queryFirstSafe(
        document,
        '#insertabletemplates-dialog-notforstyling[role="dialog"]',
      );
      if (welcomeDialog && isVisibleElement(welcomeDialog)) {
        const entryBtn = queryFirstSafe(
          welcomeDialog,
          'button.appsDocsGettingStartedEntryPointSelectionViewButton.videogen',
        ) as HTMLElement | null;
        if (entryBtn && isSafeClickableBtn(entryBtn)) {
          entryBtn.click();
          recordDismiss('vids:welcome-videogen');
        } else if (typeof KeyboardEvent === 'function') {
          document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }),
          );
          recordDismiss('vids:welcome-esc');
        }
        await fastYield();
        dismissed = true;
        continue;
      }
    }

    const dialogs = queryAllSafe(document, dialogSelector);
    for (const dlg of dialogs) {
      if (!isVisibleElement(dlg)) continue;
      if (
        options.platform === 'flow' &&
        (matchesSelSafe(
          dlg,
          'flow-add-menu-popover-content, flow-prompt-box-settings, flow-account-panel, flow-media-picker-dialog, flow-video-trimmer-dialog',
        ) ||
          closestSelSafe(
            dlg,
            'flow-add-menu-popover-content, flow-prompt-box-settings, flow-account-panel, flow-media-picker-dialog, flow-video-trimmer-dialog',
          ))
      ) {
        continue;
      }

      const dlgText = stripLegalFooterText(String(dlg.textContent || ''));
      if (hasActiveCaptchaChallengeFrame() || GATE_ERROR_RE.test(dlgText) || AUTH_ERROR_RE.test(dlgText)) {
        options.checkGate();
        return { dismissedCount, actions };
      }

      if (options.platform === 'flow') {
        // (a) First-time Onboarding 2-step Dialog (`app-onboarding-dialog`)
        const isOnboarding =
          matchesSelSafe(dlg, 'app-onboarding-dialog') ||
          Boolean(queryFirstSafe(dlg, 'app-onboarding-dialog, flow-privacy-policy-v1, .privacy-content'));
        if (isOnboarding) {
          const isStep2 =
            hasClassSafe(dlg, 'privacy-policy-step') ||
            Boolean(
              queryFirstSafe(
                dlg,
                '.privacy-policy-step, flow-privacy-policy-v1, .privacy-content, button.scroll-cue-button',
              ),
            );
          if (isStep2) {
            await scrollDialogToBottom(dlg);
            const acceptBtn = await waitForCondition<HTMLElement>(() => {
              const allBtns = queryAllSafe(dlg, 'mat-dialog-actions button, button, [role="button"]');
              const match = allBtns.find((b) => {
                if (!isVisibleElement(b) || isDisabledButton(b)) return false;
                const info = getControlLabel(b);
                if (
                  DESTRUCTIVE_ACTION_RE.test(`${info.rawText} ${info.cleanText} ${info.aria}`) ||
                  /^(?:previous|上一步|返回)$/i.test(info.cleanText)
                ) {
                  return false;
                }
                return (
                  hasClassSafe(b, 'flow-button-primary') ||
                  b.getAttribute?.('variant') === 'primary' ||
                  /^(?:continue|accept|agree|done|继续|繼續|同意|接受|完成)$/i.test(info.cleanText)
                );
              });
              return (match as HTMLElement | undefined) || null;
            }, 1500);
            if (acceptBtn) {
              acceptBtn.click();
              recordDismiss('flow:onboarding-privacy-continue');
              await waitForCondition(() => {
                options.checkGate();
                return !dlg.isConnected || !isVisibleElement(dlg) ? true : null;
              }, 2500);
              await sleep(200);
              dismissed = true;
              break;
            }
          } else {
            const nextBtn = queryAllSafe(dlg, 'mat-dialog-actions button, button, [role="button"]').find((b) => {
              if (!isSafeClickableBtn(b)) return false;
              const info = getControlLabel(b);
              return (
                hasClassSafe(b, 'flow-button-primary') ||
                b.getAttribute?.('variant') === 'primary' ||
                /^(?:next|continue|下一步|继续|繼續)$/i.test(info.cleanText)
              );
            }) as HTMLElement | undefined;
            if (nextBtn) {
              nextBtn.click();
              recordDismiss('flow:onboarding-step1-next');
              await sleep(350);
              dismissed = true;
              break;
            }
          }
        }

        // (b) What's New / Changelog Modal (`#changelog-dialog` / `flow-change-log-modal`)
        const isChangelog =
          dlg.id === 'changelog-dialog' ||
          matchesSelSafe(dlg, 'flow-change-log-modal') ||
          Boolean(queryFirstSafe(dlg, 'flow-change-log-modal, .change-log-modal'));
        if (isChangelog) {
          const findPrimaryChangelogBtn = () =>
            queryAllSafe(
              dlg,
              '.change-log-modal-actions button, mat-dialog-actions button, button, [role="button"]',
            ).find((b) => {
              if (!isVisibleElement(b) || isDisabledButton(b)) return false;
              const info = getControlLabel(b);
              if (
                DESTRUCTIVE_ACTION_RE.test(`${info.rawText} ${info.cleanText} ${info.aria}`) ||
                /(?:changelog|變更記錄|变更记录)/i.test(`${info.cleanText} ${info.aria}`)
              ) {
                return false;
              }
              return (
                hasClassSafe(b, 'flow-button-primary') ||
                b.hasAttribute?.('cdkfocusinitial') ||
                /^(?:get\s*started|got\s*it|ok|close|done|continue|开始使用|開始使用|知道了|关闭|關閉|继续|繼續)$/i.test(
                  info.cleanText,
                )
              );
            }) as HTMLElement | undefined;

          let startBtn = findPrimaryChangelogBtn();
          if (!startBtn) {
            startBtn = (await waitForCondition(() => findPrimaryChangelogBtn() || null, 800)) || undefined;
          }
          if (startBtn) {
            startBtn.click();
            recordDismiss('flow:changelog-get-started');
            await sleep(250);
            dismissed = true;
            break;
          }
          if (typeof KeyboardEvent === 'function') {
            document.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }),
            );
          }
          recordDismiss('flow:changelog-esc');
          await sleep(220);
          dismissed = true;
          break;
        }

        // (c) First-time Media Upload / Rights Consent Dialog (`flow-upload-consent-dialog`)
        const isUploadConsent =
          matchesSelSafe(dlg, 'flow-upload-consent-dialog') ||
          Boolean(queryFirstSafe(dlg, 'flow-upload-consent-dialog, .agree-actions-group'));
        if (isUploadConsent) {
          const actionBtns = queryAllSafe(
            dlg,
            '.agree-actions-group button, .dialog-actions-container button, mat-dialog-actions button, button, [role="button"]',
          ).filter((b) => isSafeClickableBtn(b));
          const dontShowAgainBtn = actionBtns.find((b) => {
            const info = getControlLabel(b);
            return /(?:do\s*not\s*show\s*again|don't\s*show\s*again|不再显示|不再顯示|不要再显示|不要再顯示)/i.test(
              `${info.cleanText} ${info.aria}`,
            );
          }) as HTMLElement | undefined;
          const agreeBtn =
            dontShowAgainBtn ||
            (actionBtns.find((b) => {
              const info = getControlLabel(b);
              if (/^(?:cancel|取消)$/i.test(info.cleanText)) return false;
              return (
                b.hasAttribute?.('cdkfocusinitial') ||
                hasClassSafe(b, 'flow-button-primary') ||
                /^(?:i\s+agree|agree|accept|confirm|我同意|同意|接受|确认|確認)/i.test(info.cleanText)
              );
            }) as HTMLElement | undefined);
          if (agreeBtn) {
            agreeBtn.click();
            recordDismiss(dontShowAgainBtn ? 'flow:upload-consent-dont-show' : 'flow:upload-consent-agree');
            await sleep(250);
            dismissed = true;
            break;
          }
        }

        // (d) Model ToS Dialog (`flow-model-tos-dialog-panel`)
        const isModelTos =
          hasClassSafe(dlg, 'flow-model-tos-dialog-panel') ||
          Boolean(closestSelSafe(dlg, '.flow-model-tos-dialog-panel'));
        if (isModelTos) {
          await scrollDialogToBottom(dlg);
          await checkConsentBoxes(dlg, dlgText);
          const tosBtn = await waitForCondition<HTMLElement>(() => {
            const found = queryAllSafe(dlg, 'mat-dialog-actions button, button, [role="button"]').find((b) => {
              if (!isSafeClickableBtn(b)) return false;
              const info = getControlLabel(b);
              if (/^(?:cancel|decline|取消|拒绝|拒絕)$/i.test(info.cleanText)) return false;
              return (
                hasClassSafe(b, 'flow-button-primary') ||
                b.hasAttribute?.('cdkfocusinitial') ||
                SAFE_DIALOG_BUTTON_RE.test(info.cleanText)
              );
            });
            return (found as HTMLElement | undefined) || null;
          }, 1000);
          if (tosBtn) {
            tosBtn.click();
            recordDismiss('flow:model-tos-agree');
            await sleep(250);
            dismissed = true;
            break;
          }
        }

        // (e) Google One Promo / Upsell / Applet Upgrade Modals (strictly dismiss, NEVER claim/buy)
        const isPromoOrUpsell =
          matchesSelSafe(
            dlg,
            'flow-g1-promo-dialog, flow-g1-upsell-dialog, flow-applet-feature-upsell-modal, flow-applet-upgrade-modal',
          ) ||
          hasClassSafe(dlg, 'flow-g1-promo-dialog-panel') ||
          hasClassSafe(dlg, 'flow-g1-upsell-dialog-panel') ||
          Boolean(
            queryFirstSafe(
              dlg,
              'flow-g1-promo-dialog, flow-g1-upsell-dialog, flow-applet-feature-upsell-modal, flow-applet-upgrade-modal',
            ),
          );
        if (isPromoOrUpsell) {
          const dismissBtn = queryAllSafe(
            dlg,
            'button.no-thanks-button, button.close-button, button, [role="button"]',
          ).find((b) => {
            if (!isSafeClickableBtn(b)) return false;
            const info = getControlLabel(b);
            return (
              hasClassSafe(b, 'no-thanks-button') ||
              hasClassSafe(b, 'close-button') ||
              info.iconTxt === 'close' ||
              SAFE_CLOSE_ARIA_RE.test(info.aria) ||
              /^(?:no\s*thanks|close|dismiss|not\s*now|不用了|以后再说|以後再說|关闭|關閉)$/i.test(info.cleanText)
            );
          }) as HTMLElement | undefined;
          if (dismissBtn) {
            dismissBtn.click();
            recordDismiss('flow:promo-or-upsell-dismiss');
          } else {
            if (typeof KeyboardEvent === 'function') {
              document.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }),
              );
            }
            recordDismiss('flow:promo-or-upsell-esc');
          }
          await sleep(220);
          dismissed = true;
          break;
        }

        // (f) Image Ingredient Crop Dialog (`flow-ingredient-crop-dialog`)
        const isCropDialog =
          matchesSelSafe(dlg, 'flow-ingredient-crop-dialog') ||
          Boolean(queryFirstSafe(dlg, 'flow-ingredient-crop-dialog, flow-image-cropper'));
        if (isCropDialog) {
          if (options.acceptCropSave) {
            const saveBtn =
              (queryAllSafe(dlg, '.header-right button, mat-dialog-actions button, button').find((b) => {
                if (!isSafeClickableBtn(b)) return false;
                const info = getControlLabel(b);
                return CROP_DIALOG_BUTTON_RE.test(info.cleanText) || CROP_DIALOG_BUTTON_RE.test(info.aria);
              }) as HTMLElement | undefined) ||
              (queryAllSafe(dlg, '.header-right button').find((b) => isSafeClickableBtn(b)) as
                | HTMLElement
                | undefined);
            if (saveBtn) {
              saveBtn.click();
              recordDismiss('flow:crop-save');
              await sleep(220);
              dismissed = true;
              break;
            }
          } else {
            const backBtn = queryAllSafe(dlg, '.header-left button, button.close-button, button').find((b) => {
              if (!isSafeClickableBtn(b)) return false;
              const info = getControlLabel(b);
              return info.iconTxt === 'close' || info.iconTxt === 'arrow_back' || SAFE_CLOSE_ARIA_RE.test(info.aria);
            }) as HTMLElement | undefined;
            if (backBtn) {
              backBtn.click();
              recordDismiss('flow:crop-close');
            } else {
              if (typeof KeyboardEvent === 'function') {
                document.dispatchEvent(
                  new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }),
                );
              }
              recordDismiss('flow:crop-esc');
            }
            await sleep(220);
            dismissed = true;
            break;
          }
        }

        // (g) Unexpected secondary / destructive dialogs
        const isSecondaryCloseOnly =
          matchesSelSafe(
            dlg,
            'flow-retention-optin-dialog, flow-confirmation-dialog, flow-feedback-dialog, flow-likeness-dialog, flow-share-dialog, flow-project-share-dialog, flow-submit-to-gallery-dialog, flow-youtube-publish-dialog',
          ) ||
          Boolean(
            queryFirstSafe(
              dlg,
              'flow-retention-optin-dialog, flow-confirmation-dialog, flow-feedback-dialog, flow-likeness-dialog, flow-share-dialog, flow-project-share-dialog, flow-submit-to-gallery-dialog, flow-youtube-publish-dialog',
            ),
          );
        if (isSecondaryCloseOnly) {
          const cancelOrClose = queryAllSafe(dlg, 'button, [role="button"]').find((b) => {
            if (!isSafeClickableBtn(b)) return false;
            const info = getControlLabel(b);
            return (
              hasClassSafe(b, 'close-button') ||
              hasClassSafe(b, 'close-btn') ||
              info.iconTxt === 'close' ||
              SAFE_CLOSE_ARIA_RE.test(info.aria) ||
              /^(?:cancel|close|dismiss|关闭|關閉|取消)$/i.test(info.cleanText)
            );
          }) as HTMLElement | undefined;
          if (cancelOrClose) {
            cancelOrClose.click();
            recordDismiss('flow:secondary-dialog-close');
          } else {
            if (typeof KeyboardEvent === 'function') {
              document.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }),
              );
            }
            recordDismiss('flow:secondary-dialog-esc');
          }
          await sleep(220);
          dismissed = true;
          break;
        }
      }

      // (h) Generic benign dialog fallback (Flow & Vids)
      // Keep account, payment and destructive confirmations out of generic consent handling.
      if (ACCESS_DENIED_RE.test(dlgText) || generationLimitKind(dlgText) ||
          /(?:insufficient credits|积分不足|積分不足)/i.test(dlgText)) continue;
      const sensitive = SENSITIVE_DIALOG_RE.test(dlgText);
      const btns = queryAllSafe(dlg, 'button, [role="button"]') as HTMLElement[];
      let targetBtn: HTMLElement | undefined;
      if (!sensitive && options.platform === 'flow' && options.acceptCropSave && /(?:crop|aspect|裁剪|裁切)/i.test(dlgText)) {
        targetBtn = btns.find((btn) => {
          if (!isSafeClickableBtn(btn)) return false;
          const info = getControlLabel(btn);
          return CROP_DIALOG_BUTTON_RE.test(info.cleanText) || CROP_DIALOG_BUTTON_RE.test(info.aria);
        });
      }
      if (!targetBtn) {
        targetBtn = btns.find((btn) => {
          if (!isSafeClickableBtn(btn)) return false;
          const info = getControlLabel(btn);
          if (/^(?:previous|上一步)$/i.test(info.cleanText)) return false;
          return (
            DISMISS_ONLY_RE.test(info.cleanText || info.aria) ||
            hasClassSafe(btn, 'close-button') ||
            hasClassSafe(btn, 'close-btn') ||
            hasClassSafe(btn, 'header-close-btn') ||
            info.iconTxt === 'close' ||
            SAFE_CLOSE_ARIA_RE.test(info.aria) ||
            SAFE_CLOSE_ARIA_RE.test(info.title)
          );
        });
      }
      if (targetBtn) {
        targetBtn.click();
        recordDismiss('dialog:generic-safe-button');
        await fastYield();
        dismissed = true;
        break;
      }

      if (options.platform === 'flow') {
        const hasBackdrop = Boolean(
          queryFirstSafe(document, '.cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .modal-backdrop'),
        );
        if (hasBackdrop && BANNER_HINT_RE.test(dlgText)) {
          if (typeof KeyboardEvent === 'function') {
            document.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }),
            );
          }
          recordDismiss('dialog:generic-esc');
          await fastYield();
          dismissed = true;
          break;
        }
      }
    }
    if (dismissed) continue;

    if (options.platform === 'flow') {
      // 2. Cookie notification bar (`glue-cookie-notification-bar`), announcements, promo & walkthrough banners
      const cookieAccept = queryFirstSafe(
        document,
        'div.glue-cookie-notification-bar:not([aria-hidden="true"]) button.glue-cookie-notification-bar__accept, .glue-cookie-notification-bar button.glue-cookie-notification-bar__accept',
      ) as HTMLElement | null;
      if (cookieAccept && isSafeClickableBtn(cookieAccept)) {
        cookieAccept.click();
        recordDismiss('banner:cookie-accept');
        await fastYield();
        dismissed = true;
        continue;
      }

      const explicitBannerBtn = queryAllSafe(
        document,
        [
          'flow-announcement-banner button.announcement-banner-dismiss-button',
          'flow-banner button.banner-dismiss-button',
          'flow-g1-promotional-banner button',
          'flow-model-availability-notice-card button',
          'flow-smart-app-banner button',
          'flow-promotion-banner button',
          'flow-compact-promotion-banner-card button',
          'flow-credit-banner button',
          'flow-agent-centric-walkthrough button',
        ].join(', '),
      ).find((b) => {
        if (!isSafeClickableBtn(b)) return false;
        const info = getControlLabel(b);
        return (
          hasClassSafe(b, 'announcement-banner-dismiss-button') ||
          hasClassSafe(b, 'banner-dismiss-button') ||
          hasClassSafe(b, 'close-button') ||
          info.iconTxt === 'close' ||
          SAFE_CLOSE_ARIA_RE.test(info.aria) ||
          DISMISS_ONLY_RE.test(info.cleanText)
        );
      }) as HTMLElement | undefined;
      if (explicitBannerBtn) {
        explicitBannerBtn.click();
        recordDismiss('banner:flow-explicit-dismiss');
        await fastYield();
        dismissed = true;
        continue;
      }

      const banners = queryAllSafe(
        document,
        '[class*="cookie" i], [class*="consent" i], [class*="coachmark" i], [class*="onboarding" i], [class*="tour" i], [role="banner"], .cdk-overlay-pane',
      );
      for (const pane of banners) {
        if (!isVisibleElement(pane)) continue;
        if (
          queryFirstSafe(
            pane,
            'flow-add-menu-popover-content, flow-prompt-box-settings, flow-account-panel, [role="menu"]',
          ) ||
          matchesSelSafe(pane, 'flow-base-prompt-box, header, nav')
        ) {
          continue;
        }
        const txt = String(pane.textContent || '').replace(/\s+/g, ' ').trim();
        if (!txt || txt.length > 1200) continue;
        if (
          !BANNER_HINT_RE.test(txt) &&
          !/(?:cookie|consent|coachmark|onboarding|tour)/i.test(String(pane.className || ''))
        ) {
          continue;
        }
        const btn = queryAllSafe(pane, 'button, [role="button"]').find((b) => {
          if (!isSafeClickableBtn(b)) return false;
          const info = getControlLabel(b);
          return (
            DISMISS_ONLY_RE.test(info.cleanText || info.aria) ||
            SAFE_CLOSE_ARIA_RE.test(info.aria)
          );
        }) as HTMLElement | undefined;
        if (btn) {
          btn.click();
          recordDismiss('banner:generic-dismiss');
          await fastYield();
          dismissed = true;
          break;
        }
      }
      if (dismissed) continue;
    }

    if (options.closeTransientOverlays && options.onCloseTransientOverlays) {
      const handledTransient = await options.onCloseTransientOverlays(recordDismiss);
      if (handledTransient) continue;
    }

    break;
  }

  return { dismissedCount, actions };
}
