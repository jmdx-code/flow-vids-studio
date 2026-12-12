import type { CdpRelay } from './cdp-relay.js';

/**
 * Trusted local-file upload helper executing via chrome.debugger (CDP 1.3).
 * Uses Page.setInterceptFileChooserDialog + DOM.setFileInputFiles or
 * Input.dispatchDragEvent so Google Flow & Vids `event.isTrusted` checks succeed.
 */

const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp']);
const MAX_UPLOAD_FILES = 100;

export interface FileChooserUploadOptions {
  tabId: number;
  files: string[];
  selector?: string;
  triggerExpression?: string;
  timeoutMs?: number;
  detachAfter?: boolean;
}

export interface NativeDragUploadOptions {
  tabId: number;
  files: string[];
  x?: number;
  y?: number;
  detachAfter?: boolean;
  preserveFocusEmulation?: boolean;
}

export interface UploadResult {
  ok: boolean;
  method: 'file_chooser' | 'dom_input' | 'native_drag';
  filesCount: number;
}

export function validateLocalImagePaths(files: readonly string[]): string[] {
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_UPLOAD_FILES) {
    throw new Error(`Invalid file list: expected 1..${MAX_UPLOAD_FILES} image file paths`);
  }

  const deduped = Array.from(
    new Set(files.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)),
  );
  if (deduped.length === 0) {
    throw new Error('No valid local image paths supplied');
  }

  const valid: string[] = [];
  for (const filePath of deduped) {
    // Reject control chars, UNC network shares, NTFS alternate data streams, and parent traversal.
    if (/[\x00-\x1f]/.test(filePath) || filePath.startsWith('\\\\')) {
      throw new Error(`Rejected unsafe local file path: ${filePath}`);
    }
    const isWinAbs = /^[A-Za-z]:[\\/]/.test(filePath);
    const isPosixAbs = filePath.startsWith('/') && !filePath.startsWith('//');
    if (!isWinAbs && !isPosixAbs) {
      throw new Error(`Upload path must be an absolute local path: ${filePath}`);
    }
    const rest = isWinAbs ? filePath.slice(2) : filePath;
    if (rest.includes(':')) {
      throw new Error(`Rejected path containing alternate data stream syntax: ${filePath}`);
    }
    if (rest.split(/[\\/]/).includes('..')) {
      throw new Error(`Rejected path containing traversal segment: ${filePath}`);
    }
    const dotIndex = filePath.lastIndexOf('.');
    const ext = dotIndex >= 0 ? filePath.slice(dotIndex).toLowerCase() : '';
    if (!ALLOWED_IMAGE_EXTS.has(ext)) {
      throw new Error(
        `Unsupported image extension "${ext}". Allowed: .jpg, .jpeg, .png, .webp, .bmp`,
      );
    }
    valid.push(filePath);
  }

  return valid;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function uploadViaFileChooser(
  relay: CdpRelay,
  options: FileChooserUploadOptions,
): Promise<UploadResult> {
  const validFiles = validateLocalImagePaths(options.files);
  const { tabId, selector, triggerExpression } = options;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const wasAttached = relay.isAttached(tabId);

  await relay.attach(tabId);
  let interceptEnabled = false;
  let detachLocalListener: () => void = () => undefined;

  try {
    await relay.sendCommand(tabId, 'Page.enable');
    await relay.sendCommand(tabId, 'DOM.enable');

    // Fast path: if a CSS selector points directly to an <input type="file">, set files via DOM.setFileInputFiles.
    if (selector && !triggerExpression) {
      const doc = await relay.sendCommand<{ root?: { nodeId?: number } }>(tabId, 'DOM.getDocument', {
        depth: 1,
      });
      const rootNodeId = doc.root?.nodeId;
      if (typeof rootNodeId === 'number') {
        const queried = await relay.sendCommand<{ nodeId?: number }>(tabId, 'DOM.querySelector', {
          nodeId: rootNodeId,
          selector,
        });
        if (typeof queried.nodeId === 'number' && queried.nodeId > 0) {
          const described = await relay.sendCommand<{ node?: { nodeName?: string; attributes?: string[] } }>(
            tabId,
            'DOM.describeNode',
            { nodeId: queried.nodeId },
          );
          const nodeName = described.node?.nodeName?.toLowerCase();
          const attrs = described.node?.attributes ?? [];
          let isFileInput = false;
          if (nodeName === 'input') {
            for (let i = 0; i + 1 < attrs.length; i += 2) {
              if (attrs[i]?.toLowerCase() === 'type' && attrs[i + 1]?.toLowerCase() === 'file') {
                isFileInput = true;
                break;
              }
            }
          }
          if (isFileInput) {
            await relay.sendCommand(tabId, 'DOM.setFileInputFiles', {
              nodeId: queried.nodeId,
              files: validFiles,
            });
            return { ok: true, method: 'dom_input', filesCount: validFiles.length };
          }
        }
      }
    }

    // Intercept native OS file chooser dialog opened by clicking an upload button / trigger.
    await relay.sendCommand(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true });
    interceptEnabled = true;

    const chooserPromise = new Promise<{ backendNodeId: number }>((resolve, reject) => {
      const timer = setTimeout(() => {
        detachLocalListener();
        detachLocalListener = () => undefined;
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for Page.fileChooserOpened`));
      }, timeoutMs);

      const unsubscribe = relay.addLocalListener((evTabId, method, params) => {
        if (evTabId !== tabId || method !== 'Page.fileChooserOpened') return;
        const backendNodeId = params['backendNodeId'];
        if (typeof backendNodeId === 'number') {
          clearTimeout(timer);
          unsubscribe();
          detachLocalListener = () => undefined;
          resolve({ backendNodeId });
        }
      });
      detachLocalListener = () => {
        clearTimeout(timer);
        unsubscribe();
      };
    });

    const evalExpression =
      triggerExpression ??
      (selector
        ? `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('Upload trigger element not found'); el.click(); return true; })()`
        : null);

    if (evalExpression) {
      const evalRes = await relay.sendCommand<{
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(tabId, 'Runtime.evaluate', {
        expression: evalExpression,
        userGesture: true,
        awaitPromise: true,
        returnByValue: true,
      });
      if (evalRes.exceptionDetails) {
        const errMsg =
          evalRes.exceptionDetails.exception?.description ??
          evalRes.exceptionDetails.text ??
          'Trigger evaluation threw an exception';
        throw new Error(errMsg);
      }
    }

    const { backendNodeId } = await chooserPromise;
    await relay.sendCommand(tabId, 'DOM.setFileInputFiles', {
      backendNodeId,
      files: validFiles,
    });

    return { ok: true, method: 'file_chooser', filesCount: validFiles.length };
  } finally {
    detachLocalListener();
    if (interceptEnabled) {
      await relay
        .sendCommand(tabId, 'Page.setInterceptFileChooserDialog', { enabled: false })
        .catch(() => undefined);
    }
    if (options.detachAfter && !wasAttached) {
      await relay.detach(tabId).catch(() => undefined);
    }
  }
}

export async function uploadViaNativeDrag(
  relay: CdpRelay,
  options: NativeDragUploadOptions,
): Promise<UploadResult> {
  const validFiles = validateLocalImagePaths(options.files);
  const { tabId } = options;
  const px = typeof options.x === 'number' && Number.isFinite(options.x) ? Math.round(options.x) : 640;
  const py = typeof options.y === 'number' && Number.isFinite(options.y) ? Math.round(options.y) : 420;
  const wasAttached = relay.isAttached(tabId);
  const manageFocusEmulation = !options.preserveFocusEmulation;

  await relay.attach(tabId);
  try {
    if (manageFocusEmulation) {
      await relay
        .sendCommand(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true })
        .catch(() => undefined);
    }

    const dragData = {
      items: [{ mimeType: 'application/octet-stream', data: '', title: '', baseURL: '' }],
      files: validFiles,
      dragOperationsMask: 1,
    };

    const steps: ReadonlyArray<'dragEnter' | 'dragOver' | 'drop'> = ['dragEnter', 'dragOver', 'drop'];
    for (const type of steps) {
      await relay.sendCommand(tabId, 'Input.dispatchDragEvent', {
        type,
        x: px,
        y: py,
        data: dragData,
      });
      if (type !== 'drop') {
        await sleep(120);
      }
    }

    return { ok: true, method: 'native_drag', filesCount: validFiles.length };
  } finally {
    if (manageFocusEmulation) {
      await relay
        .sendCommand(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: false })
        .catch(() => undefined);
    }
    if (options.detachAfter && !wasAttached) {
      await relay.detach(tabId).catch(() => undefined);
    }
  }
}
