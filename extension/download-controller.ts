/**
 * Controlled video download manager for Flow-Vids Studio MV3 extension.
 * Uses chrome.downloads.download + onDeterminingFilename + onChanged, and persists
 * pending download intents in chrome.storage.session so MV3 worker restarts never lose state.
 */

export interface DownloadStartRequest {
  url: string;
  filename: string;
  correlationId?: string;
  mediaId?: string;
  conflictAction?: 'uniquify' | 'overwrite' | 'prompt';
}

export interface DownloadStartResult {
  downloadId: number;
  filename: string;
}

export interface DownloadEventPayload {
  downloadId: number;
  correlationId?: string;
  mediaId?: string;
  filename?: string;
  state: 'in_progress' | 'complete' | 'interrupted';
  bytesReceived?: number;
  totalBytes?: number;
  error?: string;
}

interface StoredDownloadIntent {
  url: string;
  filename: string;
  correlationId?: string;
  mediaId?: string;
  conflictAction: 'uniquify' | 'overwrite' | 'prompt';
  createdAt: number;
}

const URL_INTENT_PREFIX = 'fvs_dl_url_';
const ID_INTENT_PREFIX = 'fvs_dl_id_';
const ALLOWED_VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov']);

export function isTrustedMediaDownloadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== '443') return false;

    const host = parsed.hostname.toLowerCase();
    return (
      host === 'flow-content.google' ||
      host === 'flow.google.com' ||
      host.endsWith('.flow.google.com') ||
      host === 'labs.google' ||
      host.endsWith('.labs.google') ||
      host === 'docs.google.com' ||
      host === 'storage.googleapis.com' ||
      host.endsWith('.googleusercontent.com') ||
      host.endsWith('.usercontent.google.com') ||
      host.endsWith('.googleapis.com') ||
      host.endsWith('.googlevideo.com')
    );
  } catch {
    return false;
  }
}

export function sanitizeDownloadFilename(rawFilename: string): string {
  const normalized = rawFilename.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!normalized) {
    throw new Error('Download filename must not be empty');
  }
  const parts = normalized.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]/.test(part)) {
      throw new Error(`Invalid segment in download filename: ${rawFilename}`);
    }
  }
  const dotIdx = normalized.lastIndexOf('.');
  const ext = dotIdx >= 0 ? normalized.slice(dotIdx).toLowerCase() : '';
  if (!ALLOWED_VIDEO_EXTS.has(ext)) {
    throw new Error(`Unsupported download file extension "${ext}"; expected .mp4/.webm/.mov`);
  }
  return normalized;
}

function urlIntentKey(url: string): string {
  return `${URL_INTENT_PREFIX}${url}`;
}

function idIntentKey(downloadId: number): string {
  return `${ID_INTENT_PREFIX}${downloadId}`;
}

export class DownloadController {
  private readonly onDownloadEvent: (event: DownloadEventPayload) => void;
  private readonly boundOnDeterminingFilename: (
    item: chrome.downloads.DownloadItem,
    suggest: (suggestion?: chrome.downloads.FilenameSuggestion) => void,
  ) => boolean | void;
  private readonly boundOnChanged: (delta: chrome.downloads.DownloadDelta) => void;

  constructor(onDownloadEvent: (event: DownloadEventPayload) => void) {
    this.onDownloadEvent = onDownloadEvent;

    this.boundOnDeterminingFilename = (item, suggest) => {
      if (item.byExtensionId !== chrome.runtime.id) {
        suggest();
        return;
      }

      const keys = [idIntentKey(item.id), urlIntentKey(item.url)];
      if (item.finalUrl && item.finalUrl !== item.url) {
        keys.push(urlIntentKey(item.finalUrl));
      }

      void chrome.storage.session
        .get(keys)
        .then((saved) => {
          const fromId = saved[idIntentKey(item.id)] as StoredDownloadIntent | undefined;
          const fromUrl = saved[urlIntentKey(item.url)] as StoredDownloadIntent | undefined;
          const fromFinal = item.finalUrl
            ? (saved[urlIntentKey(item.finalUrl)] as StoredDownloadIntent | undefined)
            : undefined;
          const intent = fromId ?? fromUrl ?? fromFinal;
          if (intent?.filename) {
            suggest({
              filename: intent.filename,
              conflictAction: intent.conflictAction ?? 'uniquify',
            });
          } else {
            suggest();
          }
        })
        .catch(() => {
          suggest();
        });

      return true;
    };

    this.boundOnChanged = (delta) => {
      void this.handleDownloadDelta(delta);
    };

    if (typeof chrome !== 'undefined' && chrome.downloads) {
      chrome.downloads.onDeterminingFilename.addListener(this.boundOnDeterminingFilename);
      chrome.downloads.onChanged.addListener(this.boundOnChanged);
    }
  }

  public dispose(): void {
    if (typeof chrome !== 'undefined' && chrome.downloads) {
      chrome.downloads.onDeterminingFilename.removeListener(this.boundOnDeterminingFilename);
      chrome.downloads.onChanged.removeListener(this.boundOnChanged);
    }
  }

  public async startDownload(request: DownloadStartRequest): Promise<DownloadStartResult> {
    if (!isTrustedMediaDownloadUrl(request.url)) {
      throw new Error(`Untrusted media download URL rejected: ${request.url}`);
    }
    const safeFilename = sanitizeDownloadFilename(request.filename);
    const conflictAction = request.conflictAction ?? 'uniquify';

    const intent: StoredDownloadIntent = {
      url: request.url,
      filename: safeFilename,
      correlationId: request.correlationId,
      mediaId: request.mediaId,
      conflictAction,
      createdAt: Date.now(),
    };

    // Persist URL intent BEFORE calling chrome.downloads.download so onDeterminingFilename sees it.
    await chrome.storage.session.set({
      [urlIntentKey(request.url)]: intent,
    });

    const downloadId = await chrome.downloads.download({
      url: request.url,
      filename: safeFilename,
      conflictAction,
      saveAs: false,
    });

    if (typeof downloadId !== 'number') {
      await chrome.storage.session.remove(urlIntentKey(request.url)).catch(() => undefined);
      throw new Error('chrome.downloads.download did not return a valid downloadId');
    }

    await chrome.storage.session.set({
      [idIntentKey(downloadId)]: intent,
    });

    // Guard against downloads that complete before onChanged attaches or intent persists.
    const items = await chrome.downloads.search({ id: downloadId });
    const current = items[0];
    if (current && (current.state === 'complete' || current.state === 'interrupted')) {
      await this.emitAndCleanupIfTerminal(downloadId, intent, current);
    }

    return {
      downloadId,
      filename: current?.filename || safeFilename,
    };
  }

  public async getDownloadStatus(downloadId: number): Promise<DownloadEventPayload> {
    if (!Number.isSafeInteger(downloadId) || downloadId < 0) {
      throw new Error('Invalid downloadId');
    }
    const items = await chrome.downloads.search({ id: downloadId });
    const item = items[0];
    if (!item) {
      throw new Error(`Download record not found for id=${downloadId}`);
    }
    const saved = await chrome.storage.session.get(idIntentKey(downloadId));
    const intent = saved[idIntentKey(downloadId)] as StoredDownloadIntent | undefined;

    return {
      downloadId,
      correlationId: intent?.correlationId,
      mediaId: intent?.mediaId,
      filename: item.filename || intent?.filename,
      state: item.state as 'in_progress' | 'complete' | 'interrupted',
      bytesReceived: item.bytesReceived,
      totalBytes: item.totalBytes,
      error: item.error,
    };
  }

  private async handleDownloadDelta(delta: chrome.downloads.DownloadDelta): Promise<void> {
    const stateChange = delta.state?.current;
    const isProgressUpdate =
      stateChange === 'complete' ||
      stateChange === 'interrupted' ||
      delta.filename?.current !== undefined;
    if (!isProgressUpdate) return;

    const key = idIntentKey(delta.id);
    const saved = await chrome.storage.session.get(key);
    const intent = saved[key] as StoredDownloadIntent | undefined;
    if (!intent) return;

    const items = await chrome.downloads.search({ id: delta.id });
    const item = items[0];
    if (!item) return;

    await this.emitAndCleanupIfTerminal(delta.id, intent, item);
  }

  private async emitAndCleanupIfTerminal(
    downloadId: number,
    intent: StoredDownloadIntent,
    item: chrome.downloads.DownloadItem,
  ): Promise<void> {
    const state = item.state as 'in_progress' | 'complete' | 'interrupted';
    this.onDownloadEvent({
      downloadId,
      correlationId: intent.correlationId,
      mediaId: intent.mediaId,
      filename: item.filename || intent.filename,
      state,
      bytesReceived: item.bytesReceived,
      totalBytes: item.totalBytes,
      error: item.error,
    });

    if (state === 'complete' || state === 'interrupted') {
      await chrome.storage.session
        .remove([idIntentKey(downloadId), urlIntentKey(intent.url)])
        .catch(() => undefined);
    }
  }
}
