const NON_TEXT_INPUT_TYPES = new Set([
  'range',
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
  'color',
  'file',
  'image',
  'hidden',
]);

/**
 * Return true only when focus is inside a text-entry control where Space should type a character
 * instead of toggling media playback. Range sliders, checkboxes, and buttons are NOT text inputs.
 */
export function isTextEditingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const inputType = ((target as HTMLInputElement).type || 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }
  return false;
}

/**
 * Return true if any blocking modal dialog overlay is currently mounted and visible.
 */
export function hasOpenModalDialog(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(
    document.querySelector(
      '[role="dialog"][aria-modal="true"], [data-testid="final-video-preview-modal"], [data-testid="settings-modal"], [data-testid="clipboard-import-modal"], [data-testid="script-cleaner-modal"], [data-testid="google-image-popover"]',
    ),
  );
}
