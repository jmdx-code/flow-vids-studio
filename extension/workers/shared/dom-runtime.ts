/**
 * Shared DOM & async runtime primitives for MV3 ISOLATED-world page workers.
 * CRITICAL: Never evaluate `document`, `window`, `MutationObserver`, or `setInterval` at module top-level.
 */

export const EMAIL_RE = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/;

export interface StudioWorkerError extends Error {
  code?: string;
}

export function makeCodedError(code: string, message: string): StudioWorkerError {
  const err = new Error(message) as StudioWorkerError;
  err.code = code;
  return err;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function fastYield(): Promise<void> {
  if (typeof MessageChannel !== 'undefined') {
    return new Promise((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => resolve();
      ch.port2.postMessage(0);
    });
  }
  return Promise.resolve();
}

export function waitForCondition<T>(
  predicate: () => T | null | false | undefined,
  maxMs: number,
  options?: { intervalMs?: number },
): Promise<T | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let obs: MutationObserver | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let pollInterval: ReturnType<typeof setInterval> | null = null;

    const finish = (val: T | null, err?: unknown) => {
      if (settled) return;
      settled = true;
      if (obs) {
        try {
          obs.disconnect();
        } catch {
          // ignore
        }
        obs = null;
      }
      if (pollInterval !== null) {
        if (typeof clearInterval === 'function') {
          clearInterval(pollInterval);
        }
        pollInterval = null;
      }
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (err !== undefined) reject(err);
      else resolve(val);
    };

    const check = () => {
      try {
        const hit = predicate();
        if (hit) {
          finish(hit);
        }
      } catch (err) {
        finish(null, err);
      }
    };

    check();
    if (settled) return;

    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.documentElement) {
      obs = new MutationObserver(() => {
        check();
      });
      obs.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
    }

    const intervalMs = options?.intervalMs ?? 120;
    if (intervalMs > 0 && typeof setInterval === 'function') {
      pollInterval = setInterval(check, intervalMs);
    }

    timer = setTimeout(() => {
      try {
        const hit = predicate();
        finish(hit ? hit : null);
      } catch (err) {
        finish(null, err);
      }
    }, maxMs);
  });
}

export function isVisibleElement(el: Element): boolean {
  const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
  if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) {
    return false;
  }
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  if (!rect) return true;
  return rect.width > 4 && rect.height > 4;
}

export function hasClassSafe(el: Element | null | undefined, cls: string): boolean {
  if (!el) return false;
  if (el.classList && typeof el.classList.contains === 'function') {
    return el.classList.contains(cls);
  }
  const clsStr = typeof el.className === 'string' ? el.className : '';
  return clsStr.split(/\s+/).includes(cls);
}

export function matchesSelSafe(el: Element | null | undefined, sel: string): boolean {
  if (!el || typeof el.matches !== 'function') return false;
  try {
    return el.matches(sel);
  } catch {
    return false;
  }
}

export function closestSelSafe(el: Element | null | undefined, sel: string): Element | null {
  if (!el || typeof el.closest !== 'function') return null;
  try {
    return el.closest(sel);
  } catch {
    return null;
  }
}

export function queryFirstSafe(rootEl: ParentNode | null | undefined, sel: string): Element | null {
  if (!rootEl || typeof (rootEl as Element).querySelector !== 'function') return null;
  try {
    return (rootEl as Element).querySelector(sel);
  } catch {
    return null;
  }
}

export function queryAllSafe(rootEl: ParentNode | null | undefined, sel: string): Element[] {
  if (!rootEl || typeof (rootEl as Element).querySelectorAll !== 'function') return [];
  try {
    return Array.from((rootEl as Element).querySelectorAll(sel));
  } catch {
    return [];
  }
}

export function isDisabledButton(btn: Element): boolean {
  return Boolean(
    (btn as HTMLButtonElement).disabled || btn.getAttribute?.('aria-disabled') === 'true',
  );
}

export function readCleanElementText(el: Element): string {
  const children = el.childNodes;
  if (!children || children.length === 0) {
    return String(el.textContent || '').replace(/\s+/g, ' ').trim();
  }
  let out = '';
  for (const child of Array.from(children)) {
    if (child.nodeType === 3) {
      out += child.nodeValue || '';
    } else if (child.nodeType === 1) {
      const tag = String((child as Element).tagName || '').toUpperCase();
      if (tag !== 'MAT-ICON' && tag !== 'SVG') {
        out += readCleanElementText(child as Element);
      }
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

export interface ControlLabelInfo {
  rawText: string;
  cleanText: string;
  aria: string;
  title: string;
  iconTxt: string;
}

export function getControlLabel(btn: Element): ControlLabelInfo {
  const rawText = String(btn.textContent || '').replace(/\s+/g, ' ').trim();
  const cleanText = readCleanElementText(btn);
  const aria = String(btn.getAttribute?.('aria-label') || '').replace(/\s+/g, ' ').trim();
  const title = String(btn.getAttribute?.('title') || '').replace(/\s+/g, ' ').trim();
  const iconTxt = String(queryFirstSafe(btn, 'mat-icon')?.textContent || '').trim().toLowerCase();
  return { rawText, cleanText, aria, title, iconTxt };
}

export function clickElementWithPointer(el: HTMLElement): void {
  try {
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    }
  } catch {
    // Ignore scrollIntoView errors
  }
  try {
    if (typeof el.focus === 'function') el.focus();
  } catch {
    // Ignore focus errors
  }
  try {
    const rect =
      typeof el.getBoundingClientRect === 'function'
        ? el.getBoundingClientRect()
        : { left: 100, top: 100, width: 40, height: 40 };
    const cx = Math.max(4, Math.round(rect.left + rect.width / 2));
    const cy = Math.max(4, Math.round(rect.top + rect.height / 2));
    const winRef = typeof window !== 'undefined' ? window : undefined;
    const evInit = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, view: winRef };
    if (typeof PointerEvent === 'function') {
      el.dispatchEvent(new PointerEvent('pointerdown', evInit));
    }
    if (typeof MouseEvent === 'function') {
      el.dispatchEvent(new MouseEvent('mousedown', evInit));
    }
    if (typeof PointerEvent === 'function') {
      el.dispatchEvent(new PointerEvent('pointerup', evInit));
    }
    if (typeof MouseEvent === 'function') {
      el.dispatchEvent(new MouseEvent('mouseup', evInit));
    }
  } catch {
    // Ignore synthetic event errors in mocked hosts
  }
  el.click();
}

export function dispatchEscapeKey(target?: EventTarget | null): void {
  const createEscEvent = () => {
    if (typeof KeyboardEvent !== 'function') return null;
    try {
      return new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        keyCode: 27,
        which: 27,
        bubbles: true,
        cancelable: true,
      } as KeyboardEventInit);
    } catch {
      return new KeyboardEvent('keydown', { key: 'Escape' });
    }
  };
  const ev = createEscEvent();
  if (!ev) return;

  const primaryTarget = target ?? document.activeElement ?? document.body ?? document;
  if (primaryTarget && typeof primaryTarget.dispatchEvent === 'function') {
    try {
      primaryTarget.dispatchEvent(ev);
    } catch {
      // Ignore mock dispatch failures
    }
  }

  const bodyEl = document.body as unknown as (EventTarget & { contains?: (n: unknown) => boolean }) | null;
  if (
    bodyEl &&
    primaryTarget !== bodyEl &&
    typeof bodyEl.dispatchEvent === 'function' &&
    !(primaryTarget && typeof bodyEl.contains === 'function' && bodyEl.contains(primaryTarget))
  ) {
    const evBody = createEscEvent();
    if (evBody) {
      try {
        bodyEl.dispatchEvent(evBody);
      } catch {
        // Ignore mock dispatch failures
      }
    }
  }

  const docAsTarget = document as unknown as EventTarget & { contains?: (n: unknown) => boolean };
  const isRealDomAttached =
    typeof Node !== 'undefined' &&
    primaryTarget instanceof Node &&
    typeof docAsTarget.contains === 'function' &&
    docAsTarget.contains(primaryTarget);
  if (primaryTarget !== docAsTarget && !isRealDomAttached && typeof document.dispatchEvent === 'function') {
    const evDoc = createEscEvent();
    if (evDoc) {
      try {
        document.dispatchEvent(evDoc);
      } catch {
        // Ignore mock dispatch failures
      }
    }
  }
}

export function readEmailFromDom(options?: { includeFlowAccountPanel?: boolean }): string | null {
  const meta = document.querySelector('meta[name="og-profile-acct"]');
  const metaContent = meta?.getAttribute('content') || '';
  const metaMatch = metaContent.match(EMAIL_RE);
  if (metaMatch && metaMatch[1]) return metaMatch[1].toLowerCase();

  if (options?.includeFlowAccountPanel) {
    const panel = document.querySelector('flow-account-panel');
    if (panel?.textContent) {
      const m = panel.textContent.match(EMAIL_RE);
      if (m && m[1]) return m[1].toLowerCase();
    }
  }

  const labeled = Array.from(document.querySelectorAll('[aria-label*="@"]'));
  for (const el of labeled) {
    const m = String(el.getAttribute('aria-label') || '').match(EMAIL_RE);
    if (m && m[1]) return m[1].toLowerCase();
  }
  return null;
}
