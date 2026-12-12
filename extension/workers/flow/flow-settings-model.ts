/**
 * Google Flow settings overlay, model probe/selection, duration slider & pre-submit cost/model verification.
 * CRITICAL: Zero `document`/`window`/`MutationObserver`/`setInterval` at top-level evaluation.
 */
import {
  clickElementWithPointer,
  dispatchEscapeKey,
  fastYield,
  isVisibleElement,
  queryFirstSafe,
  readCleanElementText,
  waitForCondition,
} from '../shared/dom-runtime.js';
import {
  detectFlowPlanTier,
  dismissFlowBenignPopups,
  type FlowModelPolicyParams,
  type FlowModelProbeSummary,
  type ProbedFlowModelRecord,
} from './flow-gate-account.js';

export function isUnlimitedOrLowerPriorityText(rawText: string): boolean {
  const normText = String(rawText || '').toLowerCase();
  return (
    normText.includes('lower priority') ||
    normText.includes('low_priority') ||
    normText.includes('lowpriority') ||
    normText.includes('relaxed') ||
    normText.includes('unlimited') ||
    normText.includes('无限') ||
    normText.includes('無限') ||
    normText.includes('低优先级') ||
    normText.includes('低優先')
  );
}

export function slugifyDynamicFlowModelId(labelText: string): string {
  const stripped = String(labelText || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, (m) => (/low|priority|relaxed|unlimited/i.test(m) ? ` ${m} ` : ' '))
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const base = stripped || 'custom_model';
  return `flow_${base}`.slice(0, 72);
}

export function identifyFlowModelId(labelText: string): string | null {
  const norm = String(labelText || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!norm) return null;
  const isLowPrio = isUnlimitedOrLowerPriorityText(norm);

  if (norm.includes('omni')) {
    if (/(?:^|[^\d])1\.2(?:[^\d]|$)|1_2/.test(norm)) return 'omni_1_2_flash';
    if (/(?:^|[^\d])1\.1(?:[^\d]|$)|1_1/.test(norm)) return 'omni_1_1_flash';
    if (/\d+\.\d+/.test(norm)) return slugifyDynamicFlowModelId(norm);
    return 'omni_1_2_flash';
  }
  if (norm.includes('flash') && !norm.includes('veo')) {
    if (/(?:^|[^\d])1\.2(?:[^\d]|$)/.test(norm)) return 'omni_1_2_flash';
    if (/(?:^|[^\d])1\.1(?:[^\d]|$)/.test(norm)) return 'omni_1_1_flash';
    return slugifyDynamicFlowModelId(norm);
  }
  if (norm.includes('lite')) {
    return isLowPrio ? 'veo_3_1_lite_low_priority' : 'veo_3_1_lite';
  }
  if (norm.includes('fast') && norm.includes('veo')) {
    return isLowPrio ? 'veo_3_1_fast_low_priority' : 'veo_3_1_fast';
  }
  if (norm.includes('quality') && norm.includes('veo')) {
    return 'veo_3_1_quality';
  }
  if (/\bveo\s*2\b/.test(norm) || norm.includes('veo_2') || norm.includes('veo2')) {
    return 'veo_2';
  }
  return slugifyDynamicFlowModelId(norm);
}

export function parseCreditCostFromText(rawText: string): { cost: number | null; text: string | null } {
  const norm = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!norm) return { cost: null, text: null };
  if (
    /(?:^|[^\d])0\s*(?:(?:个|個)\s*)?(?:credits?|pts?|points?|点数|點數|积分|積分|點|크레딧)(?=$|[^a-zA-Z0-9])/i.test(
      norm,
    ) ||
    /(?:^|[\s(（【\[])(?:free|免费|免費|무료)(?=$|[\s)）】\],，.。·•!！])/i.test(norm)
  ) {
    return { cost: 0, text: '0' };
  }
  const unitMatch = norm.match(
    /(\d+)\s*(?:(?:个|個)\s*)?(credits?|pts?|points?|点数|點數|积分|積分|點|크레딧)/i,
  );
  if (unitMatch && unitMatch[1]) {
    const n = Number.parseInt(unitMatch[1], 10);
    if (Number.isFinite(n) && n >= 0 && n <= 500) {
      return { cost: n, text: unitMatch[0] };
    }
  }
  const prefixMatch = norm.match(/(?:cost[s]?|消耗|费用|費用|크레딧)\s*[:：]?\s*(\d+)/i);
  if (prefixMatch && prefixMatch[1]) {
    const n = Number.parseInt(prefixMatch[1], 10);
    if (Number.isFinite(n) && n >= 0 && n <= 500) {
      return { cost: n, text: prefixMatch[0] };
    }
  }
  return { cost: null, text: null };
}

export function cleanModelLabel(rawText: string): string {
  return String(rawText || '')
    .replace(/arrow_drop_down|check_circle|check/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function readSettingsTriggerSummaryText(): string {
  const btn = document.querySelector(
    'button.settings-trigger-button, [data-testid="settings-trigger"]',
  ) as HTMLElement | null;
  return btn ? readCleanElementText(btn) : '';
}

export function parseDurationFromSummaryText(summaryText: string): number | null {
  if (!summaryText) return null;
  const m = summaryText.match(/(?:^|[^\d])(\d{1,2})\s*(?:秒|초|s|sec|seconds)(?:$|[^a-z0-9])/i);
  if (!m || !m[1]) return null;
  const sec = Number.parseInt(m[1], 10);
  return Number.isFinite(sec) && sec >= 3 && sec <= 15 ? sec : null;
}

export function isToggleOptionChecked(toggleEl: Element): boolean {
  if (toggleEl.classList?.contains('mat-button-toggle-checked')) return true;
  if (toggleEl.getAttribute('aria-checked') === 'true') return true;
  if (toggleEl.getAttribute('aria-pressed') === 'true') return true;
  const innerBtn = toggleEl.querySelector('button');
  if (
    innerBtn?.getAttribute('aria-checked') === 'true' ||
    innerBtn?.getAttribute('aria-pressed') === 'true'
  ) {
    return true;
  }
  return false;
}

export function readFlowSliderDurationSec(overlay: Element | null): number | null {
  if (!overlay) return null;
  const valueEl =
    overlay.querySelector('flow-duration-slider .duration-slider-value') ||
    overlay.querySelector('.duration-slider-section .duration-slider-value');
  const txt = String(valueEl?.textContent || '').trim();
  const m = txt.match(/(\d+)/);
  if (m && m[1]) {
    const sec = Number.parseInt(m[1], 10);
    if (Number.isFinite(sec) && sec >= 3 && sec <= 15) {
      return sec;
    }
  }
  return null;
}

export function readFlowSliderRangeMeta(overlay: Element | null): {
  sliderHost: Element;
  rangeInput: HTMLInputElement;
  min: number;
  max: number;
  step: number;
  currentIdx: number | null;
  offset: number;
} | null {
  if (!overlay) return null;
  const sliderHost =
    overlay.querySelector('flow-duration-slider') ||
    overlay.querySelector('.duration-slider-section');
  const rangeInput = (
    sliderHost?.querySelector('input[type="range"], input.mdc-slider__input') ||
    overlay.querySelector('mat-slider.duration-slider input[type="range"]')
  ) as HTMLInputElement | null;
  if (!rangeInput) return null;

  const minRaw = Number.parseFloat(rangeInput.getAttribute('min') || '0');
  const maxRaw = Number.parseFloat(rangeInput.getAttribute('max') || '7');
  const stepRaw = Number.parseFloat(rangeInput.getAttribute('step') || '1');
  const min = Number.isFinite(minRaw) ? minRaw : 0;
  const max = Number.isFinite(maxRaw) && maxRaw >= min ? maxRaw : min;
  const step = Number.isFinite(stepRaw) && stepRaw > 0 ? stepRaw : 1;

  const rawCur =
    rangeInput.value !== ''
      ? rangeInput.value
      : rangeInput.getAttribute('aria-valuenow') ||
        rangeInput.getAttribute('aria-valuetext') ||
        '';
  const parsedCur = Number.parseFloat(rawCur);
  const currentIdx = Number.isFinite(parsedCur) ? parsedCur : null;
  const currentSec = readFlowSliderDurationSec(overlay);
  const offset =
    currentSec !== null && currentIdx !== null
      ? Math.round(currentSec - currentIdx)
      : min >= 3
        ? 0
        : 3;

  return {
    sliderHost: sliderHost || rangeInput.closest('mat-slider') || rangeInput,
    rangeInput,
    min,
    max,
    step,
    currentIdx,
    offset,
  };
}

export function readOverlayResolution(overlay: Element | null): '720p' | '1080p' | null {
  if (overlay) {
    const groups = Array.from(
      overlay.querySelectorAll('flow-toggles, [role="radiogroup"], mat-button-toggle-group'),
    );
    for (const grp of groups) {
      const items = Array.from(grp.querySelectorAll('mat-button-toggle, button'));
      for (const item of items) {
        if (!isToggleOptionChecked(item)) continue;
        const combined = `${readCleanElementText(item)} ${item.getAttribute('aria-label') || ''}`.toLowerCase();
        if (combined.includes('1080p')) return '1080p';
        if (combined.includes('720p')) return '720p';
      }
    }
  }
  const summary = readSettingsTriggerSummaryText().toLowerCase();
  if (/\b1080p\b/.test(summary)) return '1080p';
  if (/\b720p\b/.test(summary)) return '720p';
  return null;
}

export function readOverlayDurationControlInfo(overlay: Element | null): {
  hasDurationControl: boolean;
  supportedDurations: number[];
  activeDurationSec: number | null;
} {
  if (!overlay) {
    return {
      hasDurationControl: false,
      supportedDurations: [],
      activeDurationSec: null,
    };
  }

  const durations = new Set<number>();
  let hasSliderControl = false;
  let activeDurationSec: number | null = null;

  const sliderMeta = readFlowSliderRangeMeta(overlay);
  if (sliderMeta && sliderMeta.max > sliderMeta.min && sliderMeta.max - sliderMeta.min <= 30) {
    hasSliderControl = true;
    for (let idx = sliderMeta.min; idx <= sliderMeta.max; idx += sliderMeta.step) {
      const sec = Math.round(idx + sliderMeta.offset);
      if (Number.isFinite(sec) && sec >= 3 && sec <= 15) {
        durations.add(sec);
      }
    }
    const sliderSec = readFlowSliderDurationSec(overlay);
    if (sliderSec !== null) {
      activeDurationSec = sliderSec;
    } else if (sliderMeta.currentIdx !== null) {
      const inferred = Math.round(sliderMeta.currentIdx + sliderMeta.offset);
      if (Number.isFinite(inferred) && inferred >= 3 && inferred <= 15) {
        activeDurationSec = inferred;
      }
    }
  }

  let hasToggleControl = false;
  const groups = Array.from(
    overlay.querySelectorAll('flow-toggles, [role="radiogroup"], mat-button-toggle-group'),
  );
  for (const grp of groups) {
    const aria = String(grp.getAttribute('aria-label') || '');
    const items = Array.from(grp.querySelectorAll('mat-button-toggle, button'));
    const parsedItems = items
      .map((el) => {
        const txt = String(el.textContent || '').trim();
        const isSecLabel = /^\s*\d+\s*(?:秒|초|s|sec|seconds)\s*$/i.test(txt);
        const m = txt.match(/(\d+)/);
        const sec = m && m[1] ? Number.parseInt(m[1], 10) : NaN;
        return { el, sec, isSecLabel };
      })
      .filter((item) => Number.isFinite(item.sec) && item.sec >= 3 && item.sec <= 15);
    const numericMatches = parsedItems.filter((i) => i.isSecLabel).length;
    if (
      (/时长|時長|秒数|秒數|长度|長度|길이|시간|duration|length/i.test(aria) && parsedItems.length >= 2) ||
      numericMatches >= 2
    ) {
      hasToggleControl = true;
      for (const item of parsedItems) {
        durations.add(item.sec);
        if (activeDurationSec === null && isToggleOptionChecked(item.el)) {
          activeDurationSec = item.sec;
        }
      }
    }
  }

  const sorted = Array.from(durations).sort((a, b) => a - b);
  const hasDurationControl = (hasSliderControl || hasToggleControl) && sorted.length >= 2;
  const summaryDur = parseDurationFromSummaryText(readSettingsTriggerSummaryText());

  if (!hasDurationControl) {
    const fixedDur = summaryDur ?? 8;
    return {
      hasDurationControl: false,
      supportedDurations: [fixedDur],
      activeDurationSec: fixedDur,
    };
  }

  return {
    hasDurationControl: true,
    supportedDurations: sorted,
    activeDurationSec: activeDurationSec ?? summaryDur ?? sorted[0] ?? null,
  };
}

export function readActiveCostFromOverlayOrPromptBox(
  overlay: Element | null,
): { cost: number | null; text: string | null } {
  if (overlay) {
    const nodes = Array.from(overlay.querySelectorAll('span, div, p, button'));
    for (const pass of ['leaf', 'all'] as const) {
      for (const el of nodes) {
        if (typeof el.closest === 'function' && el.closest('flow-account-panel')) continue;
        if (pass === 'leaf' && (el.children ? el.children.length : 0) > 2) continue;
        const txt = readCleanElementText(el);
        if (txt.length > 0 && txt.length <= 80) {
          const parsed = parseCreditCostFromText(txt);
          if (parsed.cost !== null) return parsed;
        }
      }
    }
  }
  const promptBox = document.querySelector('flow-base-prompt-box');
  if (promptBox) {
    const candidates = Array.from(
      promptBox.querySelectorAll(
        'button.generate-icon-button, flow-generate-icon-button, .submit-controls span, .submit-controls div, .submit-controls button',
      ),
    );
    for (const el of candidates) {
      if (el.classList.contains('credits-count') || el.closest('.credits-link')) continue;
      const raw = [
        el.textContent || '',
        el.getAttribute('aria-label') || '',
        el.getAttribute('mattooltip') || '',
      ].join(' ');
      const parsed = parseCreditCostFromText(raw);
      if (parsed.cost !== null) return parsed;
    }
  }
  return { cost: null, text: null };
}

export function findSettingsOverlay(): HTMLElement | null {
  return document.querySelector(
    '.cdk-overlay-pane flow-prompt-box-settings, flow-prompt-box-settings, .settings-content-overlay',
  ) as HTMLElement | null;
}

export function findSettingsTriggerButton(): HTMLElement | null {
  return document.querySelector(
    'flow-base-prompt-box .submit-controls button.settings-trigger-button',
  ) as HTMLElement | null;
}

export function isSettingsOverlayOrBackdropOpen(): boolean {
  return Boolean(
    findSettingsOverlay() ||
      queryFirstSafe(document, '.cdk-overlay-backdrop.cdk-overlay-backdrop-showing'),
  );
}

export async function ensureSettingsOverlayOpen(): Promise<HTMLElement | null> {
  let overlay = findSettingsOverlay();
  if (overlay) return overlay;
  if (queryFirstSafe(document, '.cdk-overlay-backdrop.cdk-overlay-backdrop-showing')) {
    await dismissFlowBenignPopups({ closeTransientOverlays: false, maxPasses: 4 });
  }
  const trigger = findSettingsTriggerButton();
  if (!trigger) return null;
  trigger.click();
  overlay = await waitForCondition(() => findSettingsOverlay(), 2000);
  return overlay;
}

export async function closeSettingsOverlayAndWait(timeoutMs = 2200): Promise<boolean> {
  if (!isSettingsOverlayOrBackdropOpen()) return true;

  dispatchEscapeKey(findSettingsOverlay() ?? document.activeElement ?? document.body ?? document);
  const closedByEsc = await waitForCondition(
    () => (!isSettingsOverlayOrBackdropOpen() ? true : null),
    Math.min(450, timeoutMs),
  );
  if (closedByEsc) {
    await fastYield();
    return true;
  }

  if (findSettingsOverlay()) {
    const trigger = findSettingsTriggerButton();
    if (trigger) {
      clickElementWithPointer(trigger);
      const closedByTrigger = await waitForCondition(
        () => (!isSettingsOverlayOrBackdropOpen() ? true : null),
        Math.min(550, timeoutMs),
      );
      if (closedByTrigger) {
        await fastYield();
        return true;
      }
    }
  }

  if (isSettingsOverlayOrBackdropOpen()) {
    const backdrop = queryFirstSafe(
      document,
      '.cdk-overlay-backdrop.cdk-overlay-backdrop-showing',
    ) as HTMLElement | null;
    if (backdrop) {
      clickElementWithPointer(backdrop);
      const closedByBackdrop = await waitForCondition(
        () => (!isSettingsOverlayOrBackdropOpen() ? true : null),
        Math.min(450, timeoutMs),
      );
      if (closedByBackdrop) {
        await fastYield();
        return true;
      }
    }

    if (isSettingsOverlayOrBackdropOpen() && typeof document.elementFromPoint === 'function') {
      try {
        const hit = document.elementFromPoint(8, 8) as HTMLElement | null;
        const isSafeNeutralTarget = Boolean(
          hit &&
            !(
              typeof hit.closest === 'function' &&
              hit.closest(
                'flow-prompt-box-settings, .settings-content-overlay, flow-base-prompt-box, button, a, input, textarea, [role="button"]',
              )
            ),
        );
        if (isSafeNeutralTarget && hit) {
          clickElementWithPointer(hit);
          const closedByNeutral = await waitForCondition(
            () => (!isSettingsOverlayOrBackdropOpen() ? true : null),
            Math.min(400, timeoutMs),
          );
          if (closedByNeutral) {
            await fastYield();
            return true;
          }
        }
      } catch {
        // Ignore synthetic DOM elementFromPoint errors
      }
    }
  }

  await dismissFlowBenignPopups({ closeTransientOverlays: true, maxPasses: 2 });
  const closedByPopupDismiss = await waitForCondition(
    () => (!isSettingsOverlayOrBackdropOpen() ? true : null),
    350,
  );
  return Boolean(closedByPopupDismiss || !isSettingsOverlayOrBackdropOpen());
}

export function ensureVideoModeSelected(overlay: Element): void {
  const groups = Array.from(
    overlay.querySelectorAll('flow-toggles, mat-button-toggle-group, [role="radiogroup"]'),
  );
  const modeGroup =
    groups.find((g) => /(模式|모드|mode)/i.test(String(g.getAttribute('aria-label') || ''))) ||
    groups[0];
  if (!modeGroup) return;
  const toggles = Array.from(modeGroup.querySelectorAll('mat-button-toggle, button'));
  for (const t of toggles) {
    const txt = String(t.textContent || '').trim();
    const aria = String(
      t.getAttribute('aria-label') || t.querySelector('button')?.getAttribute('aria-label') || '',
    ).trim();
    const icon = String(t.querySelector('mat-icon')?.textContent || '').trim();
    if (/(视频|影片|동영상|video)/i.test(txt) || /(视频|影片|동영상|video)/i.test(aria) || icon === 'videocam') {
      const checked =
        t.classList?.contains('mat-button-toggle-checked') ||
        t.getAttribute('aria-checked') === 'true' ||
        t.querySelector('button')?.getAttribute('aria-checked') === 'true';
      if (!checked) {
        const btn =
          (t.querySelector('button.mat-button-toggle-button') as HTMLElement | null) ||
          (t.querySelector('button') as HTMLElement | null) ||
          (t as HTMLElement);
        btn.click();
      }
      break;
    }
  }
}

export function findModelSelectorTrigger(overlay: Element): HTMLElement | null {
  return (
    (overlay.querySelector(
      'button[aria-label="选择模型系列"], button[aria-label="選取模型系列"], button[aria-label*="模型"], button[aria-label*="model" i]',
    ) as HTMLElement | null) ||
    (overlay.querySelector('.model-select-trigger-content')?.closest('button') as HTMLElement | null)
  );
}

export async function probeAndApplyModel(
  params?: FlowModelPolicyParams,
): Promise<FlowModelProbeSummary> {
  let overlay = await ensureSettingsOverlayOpen();
  if (!overlay) {
    return {
      activeModelId: null,
      activeModelLabel: null,
      activeModelCost: null,
      activeDurations: [],
      hasDurationControl: null,
      activeDurationSec: null,
      activeResolution: readOverlayResolution(null),
      probedModels: [],
      planTier: detectFlowPlanTier([], null),
    };
  }

  ensureVideoModeSelected(overlay);
  await fastYield();

  const modelBtn = findModelSelectorTrigger(overlay);
  const initialLabel = modelBtn
    ? cleanModelLabel(
        String(
          modelBtn.querySelector('.model-select-trigger-content')?.textContent ||
            modelBtn.textContent ||
            '',
        ),
      )
    : '';

  const probedModels: ProbedFlowModelRecord[] = [];
  let selectedByPolicy = false;

  if (modelBtn) {
    const overlayEl = overlay;
    const oldPanes = new Set(Array.from(document.querySelectorAll('.cdk-overlay-pane')));
    modelBtn.click();

    const menuRoot = await waitForCondition<Element>(() => {
      const controlled = modelBtn.getAttribute('aria-controls');
      const byId = controlled ? document.getElementById(controlled) : null;
      if (byId && !overlayEl.contains(byId)) {
        return byId;
      }
      return (
        Array.from(document.querySelectorAll('.cdk-overlay-pane')).find(
          (pane) => !oldPanes.has(pane) && pane.querySelector('[role="menu"], [role="menuitem"], flow-menu-item'),
        ) || null
      );
    }, 2500);

    if (menuRoot) {
      const rawItems = Array.from(
        menuRoot.querySelectorAll('flow-menu-item button, button[role="menuitem"], [role="menuitem"]'),
      );
      const itemEntries: Array<{ record: ProbedFlowModelRecord; el: HTMLElement }> = [];
      const seenLabels = new Set<string>();

      for (const el of rawItems) {
        const btnEl = (el.closest('button') || el) as HTMLElement;
        if (!isVisibleElement(btnEl)) continue;

        const labelEl =
          btnEl.querySelector('span.label, .item-text .label') ||
          btnEl.querySelector('span');
        const primaryText = cleanModelLabel(
          String(labelEl?.textContent || btnEl.textContent || ''),
        );
        if (!primaryText || seenLabels.has(primaryText)) continue;
        seenLabels.add(primaryText);

        const fullText = cleanModelLabel(String(btnEl.textContent || ''));
        const id = identifyFlowModelId(primaryText) ?? identifyFlowModelId(fullText);
        const available = !(
          (btnEl as HTMLButtonElement).disabled ||
          btnEl.getAttribute('aria-disabled') === 'true' ||
          btnEl.classList.contains('disabled')
        );
        const costInfo = parseCreditCostFromText(fullText);
        const isUnlimited =
          costInfo.cost === 0 || isUnlimitedOrLowerPriorityText(fullText);
        const isSelected =
          btnEl.getAttribute('aria-checked') === 'true' ||
          btnEl.classList.contains('selected') ||
          (id !== null && id === identifyFlowModelId(initialLabel));

        const record: ProbedFlowModelRecord = {
          id,
          label: primaryText,
          available,
          creditCost: isUnlimited && costInfo.cost === null ? 0 : costInfo.cost,
          creditCostText: costInfo.text,
          isSelected,
          isUnlimited,
        };
        probedModels.push(record);
        itemEntries.push({ record, el: btnEl });
      }

      const primaryId = params?.primaryModelId || null;
      const isLocked = Boolean(params?.locked);
      const fallbackId = isLocked ? null : (params?.fallbackModelId || null);
      const ultraLockUnlimited = Boolean(params?.ultraLockUnlimited);

      let chosen: { record: ProbedFlowModelRecord; el: HTMLElement } | undefined;
      if (isLocked) {
        chosen = primaryId
          ? itemEntries.find((entry) => entry.record.available && entry.record.id === primaryId)
          : undefined;
      } else {
        const liveTier = detectFlowPlanTier(probedModels, null);
        const unlimitedEntry =
          itemEntries.find(
            (entry) => entry.record.available && entry.record.id === 'veo_3_1_lite_low_priority',
          ) ||
          itemEntries.find(
            (entry) =>
              entry.record.available &&
              (entry.record.isUnlimited ||
                entry.record.creditCost === 0 ||
                isUnlimitedOrLowerPriorityText(entry.record.label)),
          );
        if (ultraLockUnlimited && (liveTier === 'ultra' || Boolean(unlimitedEntry))) {
          chosen = unlimitedEntry;
        } else {
          chosen =
            (primaryId
              ? itemEntries.find((entry) => entry.record.available && entry.record.id === primaryId)
              : undefined) ||
            (fallbackId
              ? itemEntries.find((entry) => entry.record.available && entry.record.id === fallbackId)
              : undefined);
        }
      }

      if (chosen && !chosen.record.isSelected) {
        chosen.el.click();
        selectedByPolicy = true;
        await waitForCondition(() => {
          if (!document.body.contains(menuRoot!) || !isVisibleElement(menuRoot!)) {
            return true;
          }
          const curOverlay = findSettingsOverlay() || overlay;
          const curBtn = curOverlay ? findModelSelectorTrigger(curOverlay) : null;
          const curLbl = curBtn ? cleanModelLabel(String(curBtn.textContent || '')) : '';
          return Boolean(curLbl && curLbl !== initialLabel) ? true : null;
        }, 2500);
        await fastYield();
      } else {
        dispatchEscapeKey();
        await fastYield();
      }
    }
  }

  if (selectedByPolicy) {
    overlay = (await ensureSettingsOverlayOpen()) ?? overlay;
  }

  const freshBtn = overlay ? findModelSelectorTrigger(overlay) : null;
  const activeLabelRaw = freshBtn
    ? cleanModelLabel(
        String(
          freshBtn.querySelector('.model-select-trigger-content')?.textContent ||
            freshBtn.textContent ||
            '',
        ),
      )
    : initialLabel;
  const activeModelLabel = activeLabelRaw || null;
  const activeModelId = activeModelLabel ? identifyFlowModelId(activeModelLabel) : null;
  const durInfo = readOverlayDurationControlInfo(overlay);
  const activeDurations = durInfo.supportedDurations;
  const hasDurationControl = overlay ? durInfo.hasDurationControl : null;
  const activeDurationSec = overlay ? durInfo.activeDurationSec : null;
  const activeResolution = readOverlayResolution(overlay);
  const overlayCost = readActiveCostFromOverlayOrPromptBox(overlay);

  const matchedProbed = probedModels.find(
    (m) =>
      (activeModelId && m.id === activeModelId) ||
      (activeModelLabel && m.label === activeModelLabel),
  );
  const activeModelCost =
    overlayCost.cost !== null && overlayCost.cost !== undefined
      ? overlayCost.cost
      : (matchedProbed?.creditCost ?? null);

  if (matchedProbed) {
    matchedProbed.isSelected = true;
    if (activeModelCost !== null) {
      matchedProbed.creditCost = activeModelCost;
      matchedProbed.creditCostText = overlayCost.text ?? matchedProbed.creditCostText ?? String(activeModelCost);
    }
    if (hasDurationControl !== null) {
      matchedProbed.hasDurationControl = hasDurationControl;
    }
    if (activeDurations.length > 0) {
      matchedProbed.supportedDurations = [...activeDurations];
    }
  }

  for (const item of probedModels) {
    if (item !== matchedProbed) {
      item.isSelected = false;
    }
  }

  await closeSettingsOverlayAndWait();

  return {
    activeModelId,
    activeModelLabel,
    activeModelCost,
    activeDurations,
    hasDurationControl,
    activeDurationSec,
    activeResolution,
    probedModels,
    planTier: detectFlowPlanTier(probedModels, null),
  };
}

export async function selectOverlayToggleOption(
  overlay: Element,
  ariaLabels: ReadonlyArray<string>,
  matcher: (pureText: string, icon: string, aria: string) => boolean,
): Promise<boolean> {
  let matchedGroup: Element | null = null;
  for (const lbl of ariaLabels) {
    matchedGroup =
      overlay.querySelector(`flow-toggles[aria-label="${lbl}"]`) ||
      overlay.querySelector(`flow-toggles[aria-label*="${lbl}" i]`) ||
      overlay.querySelector(`[role="radiogroup"][aria-label*="${lbl}" i]`);
    if (matchedGroup) break;
  }
  const groups = matchedGroup
    ? [matchedGroup]
    : Array.from(overlay.querySelectorAll('flow-toggles, mat-button-toggle-group, [role="radiogroup"]'));
  for (const grp of groups) {
    const toggles = Array.from(grp.querySelectorAll('mat-button-toggle'));
    const items = toggles.length > 0 ? toggles : Array.from(grp.querySelectorAll('button'));
    for (const item of items) {
      const pureText = readCleanElementText(item);
      const icon = String(item.querySelector('mat-icon')?.textContent || '').trim();
      const aria = String(
        item.getAttribute('aria-label') || item.querySelector('button')?.getAttribute('aria-label') || '',
      ).trim();
      if (matcher(pureText, icon, aria)) {
        if (!isToggleOptionChecked(item)) {
          const btn =
            (item.querySelector('button.mat-button-toggle-button') as HTMLElement | null) ||
            (item.querySelector('button') as HTMLElement | null) ||
            (item as HTMLElement);
          clickElementWithPointer(btn);
          await fastYield();
        }
        return true;
      }
    }
  }
  return false;
}

function dispatchRangeInputEvents(rangeInput: HTMLInputElement, targetIdx: number): void {
  rangeInput.value = String(targetIdx);
  rangeInput.setAttribute('value', String(targetIdx));
  rangeInput.setAttribute('aria-valuenow', String(targetIdx));
  rangeInput.setAttribute('aria-valuetext', String(targetIdx));
  if (typeof Event === 'function') {
    rangeInput.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    rangeInput.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
  }
}

function clickSliderTrackAtIndex(
  meta: NonNullable<ReturnType<typeof readFlowSliderRangeMeta>>,
  targetIdx: number,
): void {
  const trackEl =
    (meta.sliderHost.querySelector('.mdc-slider__track') as HTMLElement | null) ||
    (meta.sliderHost.querySelector('mat-slider') as HTMLElement | null) ||
    (meta.rangeInput.closest('mat-slider') as HTMLElement | null) ||
    (meta.rangeInput as HTMLElement);
  const rect =
    typeof trackEl.getBoundingClientRect === 'function'
      ? trackEl.getBoundingClientRect()
      : null;
  if (!rect || rect.width <= 4) return;
  const span = Math.max(1, meta.max - meta.min);
  const ratio = Math.max(0, Math.min(1, (targetIdx - meta.min) / span));
  const cx = Math.round(rect.left + rect.width * ratio);
  const cy = Math.round(rect.top + rect.height / 2);
  const winRef = typeof window !== 'undefined' ? window : undefined;
  const evInit = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, view: winRef };
  for (const target of [trackEl, meta.rangeInput]) {
    try {
      if (typeof PointerEvent === 'function') {
        target.dispatchEvent(new PointerEvent('pointerdown', evInit));
      }
      if (typeof MouseEvent === 'function') {
        target.dispatchEvent(new MouseEvent('mousedown', evInit));
      }
      if (typeof PointerEvent === 'function') {
        target.dispatchEvent(new PointerEvent('pointerup', evInit));
      }
      if (typeof MouseEvent === 'function') {
        target.dispatchEvent(new MouseEvent('mouseup', evInit));
        target.dispatchEvent(new MouseEvent('click', evInit));
      }
    } catch {
      // Ignore synthetic event errors in mocked hosts
    }
  }
}

export async function setDurationSliderValue(
  overlay: Element,
  targetDur: number,
): Promise<number | null> {
  const meta = readFlowSliderRangeMeta(overlay);
  if (!meta) return null;

  const rawDesiredIdx = targetDur - meta.offset;
  const clampedIdx = Math.max(meta.min, Math.min(meta.max, rawDesiredIdx));
  const desiredIdx =
    meta.min + Math.round((clampedIdx - meta.min) / meta.step) * meta.step;
  const expectedSec = Math.round(desiredIdx + meta.offset);

  const initialSec = readFlowSliderDurationSec(overlay);
  if (initialSec !== null && initialSec === expectedSec) {
    return initialSec;
  }

  dispatchRangeInputEvents(meta.rangeInput, desiredIdx);
  await waitForCondition(
    () => (readFlowSliderDurationSec(overlay) === expectedSec ? true : null),
    350,
  );
  let observedSec = readFlowSliderDurationSec(overlay);
  if (observedSec === expectedSec) {
    return observedSec;
  }

  clickSliderTrackAtIndex(meta, desiredIdx);
  dispatchRangeInputEvents(meta.rangeInput, desiredIdx);
  await waitForCondition(
    () => (readFlowSliderDurationSec(overlay) === expectedSec ? true : null),
    350,
  );
  observedSec = readFlowSliderDurationSec(overlay);
  if (observedSec === expectedSec) {
    return observedSec;
  }

  try {
    meta.rangeInput.focus?.();
  } catch {
    // ignore focus errors
  }
  for (let stepIter = 0; stepIter < 10; stepIter += 1) {
    const curSec = readFlowSliderDurationSec(overlay) ?? expectedSec;
    const diff = expectedSec - curSec;
    if (diff === 0) {
      return curSec;
    }
    const dir = diff > 0 ? 1 : -1;
    const keyName = dir > 0 ? 'ArrowRight' : 'ArrowLeft';
    const curIdxRaw = Number.parseFloat(meta.rangeInput.value || String(meta.currentIdx ?? desiredIdx));
    const curIdx = Number.isFinite(curIdxRaw) ? curIdxRaw : desiredIdx;
    const nextIdx = Math.max(meta.min, Math.min(meta.max, curIdx + dir * meta.step));
    if (typeof KeyboardEvent === 'function') {
      meta.rangeInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: keyName, code: keyName, bubbles: true, cancelable: true }),
      );
    }
    dispatchRangeInputEvents(meta.rangeInput, nextIdx);
    if (typeof KeyboardEvent === 'function') {
      meta.rangeInput.dispatchEvent(
        new KeyboardEvent('keyup', { key: keyName, code: keyName, bubbles: true, cancelable: true }),
      );
    }
    await fastYield();
    observedSec = readFlowSliderDurationSec(overlay);
    if (observedSec === expectedSec) {
      return observedSec;
    }
  }

  return readFlowSliderDurationSec(overlay) ?? expectedSec;
}

export async function configureGenerationSettings(params: {
  aspectRatio: '9:16' | '16:9';
  resolution: '720p' | '1080p';
  durationSec: number;
  outputsPerPrompt: number;
}): Promise<{
  ok: boolean;
  error?: string;
  appliedDurationSec?: number | null;
  hasDurationControl?: boolean;
  activeResolution?: '720p' | '1080p' | null;
  summaryText?: string;
}> {
  let overlay = await ensureSettingsOverlayOpen();
  if (!overlay) {
    return { ok: false, error: 'Flow settings panel did not open' };
  }

  const targetDur = Number.isFinite(params.durationSec) ? params.durationSec : 8;
  const resLower = String(params.resolution || '720p').toLowerCase();
  const countNum = Math.max(1, Math.min(4, Math.round(params.outputsPerPrompt || 1)));
  const countKey = `x${countNum}`;
  let appliedDurationSec: number | null = null;
  let hasDurationControl = false;
  let activeResolution: '720p' | '1080p' | null = null;

  const selectDurationOption = async (activeOverlay: Element): Promise<number | null> => {
    const sliderVal = await setDurationSliderValue(activeOverlay, targetDur);
    if (sliderVal !== null) {
      return sliderVal;
    }
    const durationGroups = Array.from(
      activeOverlay.querySelectorAll('flow-toggles, mat-button-toggle-group, [role="radiogroup"]'),
    );
    const durationGroup = durationGroups.find((grp) => {
      const aria = String(grp.getAttribute('aria-label') || '');
      if (/时长|時長|秒数|秒數|长度|長度|길이|시간|duration|length/i.test(aria)) return true;
      const items = Array.from(grp.querySelectorAll('mat-button-toggle, button'));
      const numericCount = items.filter((b) =>
        /^\s*\d+\s*(?:秒|초|s|sec|seconds)\s*$/i.test(String(b.textContent || '')),
      ).length;
      return numericCount >= 2;
    });
    if (!durationGroup) return null;

    const candidates = Array.from(durationGroup.querySelectorAll('mat-button-toggle, button'));
    const parsedOptions = candidates
      .map((el) => {
        const m = String(el.textContent || '').match(/(\d+)/);
        return { el, sec: m && m[1] ? Number.parseInt(m[1], 10) : NaN };
      })
      .filter((opt) => Number.isFinite(opt.sec));
    if (parsedOptions.length === 0) return null;

    parsedOptions.sort(
      (a, b) => Math.abs(a.sec - targetDur) - Math.abs(b.sec - targetDur),
    );
    const chosen = parsedOptions[0];
    if (!chosen) return null;
    if (!isToggleOptionChecked(chosen.el)) {
      const btn =
        (chosen.el.querySelector('button.mat-button-toggle-button') as HTMLElement | null) ||
        (chosen.el.querySelector('button') as HTMLElement | null) ||
        (chosen.el as HTMLElement);
      clickElementWithPointer(btn);
      await fastYield();
    }
    const actuallyChecked = parsedOptions.find((opt) => isToggleOptionChecked(opt.el));
    return actuallyChecked ? actuallyChecked.sec : chosen.sec;
  };

  const applyAllSettingsPass = async (
    activeOverlay: Element,
  ): Promise<{ durationSec: number | null; hasDurationControl: boolean; resolution: '720p' | '1080p' | null }> => {
    ensureVideoModeSelected(activeOverlay);
    await fastYield();

    await selectOverlayToggleOption(
      activeOverlay,
      ['视频类型', '影片類型', '類型', '동영상 유형', 'Video type', 'Type'],
      (text, icon, aria) =>
        /(帧|影格|프레임|frame)/i.test(text) || /(帧|影格|프레임|frame)/i.test(aria) || icon === 'crop_free',
    );

    if (params.aspectRatio === '9:16') {
      await selectOverlayToggleOption(
        activeOverlay,
        ['宽高比', '顯示比例', '長寬比', '比例', '方向', '화면 비율', '비율', 'Aspect ratio', 'Orientation'],
        (text, icon, aria) =>
          /竖屏|直向|直式|세로|9\s*:\s*16/i.test(text) ||
          /竖屏|直向|直式|세로|9\s*:\s*16|portrait/i.test(aria) ||
          icon === 'crop_9_16',
      );
    } else {
      await selectOverlayToggleOption(
        activeOverlay,
        ['宽高比', '顯示比例', '長寬比', '比例', '方向', '화면 비율', '비율', 'Aspect ratio', 'Orientation'],
        (text, icon, aria) =>
          /横屏|橫向|橫式|가로|16\s*:\s*9/i.test(text) ||
          /横屏|橫向|橫式|가로|16\s*:\s*9|landscape/i.test(aria) ||
          icon === 'crop_16_9',
      );
    }

    await selectOverlayToggleOption(
      activeOverlay,
      ['视频分辨率', '影片解析度', '解析度', '分辨率', '畫質', '해상도', '화질', 'Video resolution', 'Resolution'],
      (text, _icon, aria) =>
        text.toLowerCase().includes(resLower) || aria.toLowerCase().includes(resLower),
    );

    const durInfo = readOverlayDurationControlInfo(activeOverlay);
    let effectiveDur: number | null;
    if (!durInfo.hasDurationControl) {
      effectiveDur = durInfo.activeDurationSec ?? 8;
    } else {
      const selectedDur = await selectDurationOption(activeOverlay);
      const sliderNow = readFlowSliderDurationSec(activeOverlay);
      effectiveDur = sliderNow ?? selectedDur;
    }

    await selectOverlayToggleOption(
      activeOverlay,
      ['输出数量', '生成數量', '輸出數量', '數量', '출력 수', 'Outputs', 'Count'],
      (text, _icon, aria) =>
        text.replace(/\s+/g, '').toLowerCase() === countKey ||
        aria.replace(/\s+/g, '').toLowerCase().includes(countKey),
    );

    return {
      durationSec: effectiveDur,
      hasDurationControl: durInfo.hasDurationControl,
      resolution: readOverlayResolution(activeOverlay),
    };
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) {
      overlay = (await ensureSettingsOverlayOpen()) ?? overlay;
    }
    const passRes = await applyAllSettingsPass(overlay);
    hasDurationControl = passRes.hasDurationControl;
    if (passRes.resolution) {
      activeResolution = passRes.resolution;
    }
    if (passRes.durationSec !== null) {
      appliedDurationSec = passRes.durationSec;
    }
    if (
      !passRes.hasDurationControl ||
      passRes.durationSec === null ||
      (passRes.durationSec >= targetDur && Math.abs(passRes.durationSec - targetDur) <= 1) ||
      (targetDur < 7 && Math.abs(passRes.durationSec - targetDur) <= 1)
    ) {
      break;
    }
    await fastYield();
  }

  await closeSettingsOverlayAndWait();
  let summaryText = readSettingsTriggerSummaryText();
  let summaryDur = parseDurationFromSummaryText(summaryText);

  if (
    hasDurationControl &&
    targetDur >= 7 &&
    ((appliedDurationSec !== null && appliedDurationSec < targetDur) ||
      (summaryDur !== null && summaryDur < targetDur))
  ) {
    const retryOverlay = await ensureSettingsOverlayOpen();
    if (retryOverlay) {
      const retried = await applyAllSettingsPass(retryOverlay);
      hasDurationControl = retried.hasDurationControl;
      if (retried.resolution) {
        activeResolution = retried.resolution;
      }
      if (retried.durationSec !== null) {
        appliedDurationSec = retried.durationSec;
      }
      await closeSettingsOverlayAndWait();
      summaryText = readSettingsTriggerSummaryText();
      summaryDur = parseDurationFromSummaryText(summaryText);
    }
  }

  if (!hasDurationControl) {
    appliedDurationSec = appliedDurationSec ?? summaryDur ?? 8;
  } else if (appliedDurationSec === null && summaryDur !== null) {
    appliedDurationSec = summaryDur;
  } else if (summaryDur !== null && appliedDurationSec !== null && summaryDur < appliedDurationSec) {
    appliedDurationSec = summaryDur;
  }

  return {
    ok: true,
    appliedDurationSec,
    hasDurationControl,
    activeResolution: activeResolution ?? readOverlayResolution(null),
    summaryText,
  };
}

export async function verifyLiveModelAndCostBeforeSubmit(params: {
  expectedModelId?: string | null;
  strictModelLock?: boolean;
  requireZeroCredits?: boolean;
}): Promise<
  | { ok: true; activeModelId: string | null; activeModelLabel: string | null; activeModelCost: number | null }
  | {
      ok: false;
      guardBlocked: true;
      guardCode: 'FLOW_MODEL_LOCK_MISMATCH' | 'FLOW_ZERO_CREDIT_GUARD_BLOCKED';
      activeModelId: string | null;
      activeModelLabel: string | null;
      activeModelCost: number | null;
      error: string;
    }
> {
  const strictLock = Boolean(params.strictModelLock);
  const requireZero = Boolean(params.requireZeroCredits);
  const expectedId =
    typeof params.expectedModelId === 'string' && params.expectedModelId.trim().length > 0
      ? params.expectedModelId.trim()
      : null;

  if (!strictLock && !requireZero) {
    return { ok: true, activeModelId: null, activeModelLabel: null, activeModelCost: null };
  }

  const promptCost = readActiveCostFromOverlayOrPromptBox(null);
  const overlay = await ensureSettingsOverlayOpen();
  if (!overlay) {
    return {
      ok: false,
      guardBlocked: true,
      guardCode: requireZero ? 'FLOW_ZERO_CREDIT_GUARD_BLOCKED' : 'FLOW_MODEL_LOCK_MISMATCH',
      activeModelId: null,
      activeModelLabel: null,
      activeModelCost: promptCost.cost,
      error: requireZero
        ? '提交前 0 分硬闸门拦截：无法打开 Flow 设置面板复核无限刷模型，已中止提交（0 扣分）'
        : '提交前锁定模型复核失败：无法打开 Flow 设置面板确认当前选中模型，已中止提交',
    };
  }

  const modelBtn = findModelSelectorTrigger(overlay);
  const activeModelLabel = modelBtn
    ? cleanModelLabel(
        String(
          modelBtn.querySelector('.model-select-trigger-content')?.textContent ||
            modelBtn.textContent ||
            '',
        ),
      ) || null
    : null;
  const activeModelId = activeModelLabel ? identifyFlowModelId(activeModelLabel) : null;
  const overlayCost = readActiveCostFromOverlayOrPromptBox(overlay);
  const effectiveCost = overlayCost.cost ?? promptCost.cost;

  await closeSettingsOverlayAndWait();

  const isUnlimitedModel = Boolean(
    (activeModelLabel && isUnlimitedOrLowerPriorityText(activeModelLabel.toLowerCase())) ||
      (activeModelId && isUnlimitedOrLowerPriorityText(activeModelId.toLowerCase())),
  );

  if (strictLock && expectedId && activeModelId !== expectedId) {
    const code =
      requireZero && !isUnlimitedModel
        ? 'FLOW_ZERO_CREDIT_GUARD_BLOCKED'
        : 'FLOW_MODEL_LOCK_MISMATCH';
    return {
      ok: false,
      guardBlocked: true,
      guardCode: code,
      activeModelId,
      activeModelLabel,
      activeModelCost: effectiveCost,
      error: requireZero
        ? `提交前 0 分硬闸门拦截：锁定无限刷模型 ${expectedId}，但页面当前选中「${activeModelLabel || activeModelId || '未知模型'}」${effectiveCost !== null ? `（预计消耗 ${effectiveCost} 积分）` : ''}，已中止提交（0 扣分）`
        : `提交前锁定模型复核未通过：期望锁定 ${expectedId}，但页面当前选中「${activeModelLabel || activeModelId || '未知模型'}」，已中止提交`,
    };
  }

  if (requireZero && (!isUnlimitedModel || (effectiveCost !== null && effectiveCost > 0))) {
    return {
      ok: false,
      guardBlocked: true,
      guardCode: 'FLOW_ZERO_CREDIT_GUARD_BLOCKED',
      activeModelId,
      activeModelLabel,
      activeModelCost: effectiveCost,
      error: `提交前 0 分硬闸门拦截：当前模型「${activeModelLabel || activeModelId || '未知模型'}」${effectiveCost !== null && effectiveCost > 0 ? `预计消耗 ${effectiveCost} 积分` : '非 0 分无限刷模型'}，已中止提交（0 扣分）`,
    };
  }

  return {
    ok: true,
    activeModelId,
    activeModelLabel,
    activeModelCost: effectiveCost,
  };
}
