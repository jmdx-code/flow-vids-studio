import path from 'node:path';
import { CdpSessionRelay, type CdpBridgeTransport } from '../../bridge/cdp-session-relay.js';
import type { TabWorkerHandle } from '../../bridge/tab-worker-cluster.js';
import type { GenerationDriverInput } from '../driver-contract.js';
import { deriveFlowAssetSignature } from './flow-parsers.js';

export interface FlowCachedAssetRecord {
  mediaId: string | null;
  src: string | null;
  displayName: string | null;
}

export class FlowAssetManager {
  private readonly uploadedAssetsByTab = new Map<string, FlowCachedAssetRecord>();

  public hydrateKnownAssets(
    clientId: string,
    tabId: number,
    knownUploadedAssets?: GenerationDriverInput['knownUploadedAssets'],
  ): void {
    if (!Array.isArray(knownUploadedAssets)) return;
    for (const asset of knownUploadedAssets) {
      if (!asset) continue;
      const record: FlowCachedAssetRecord = {
        mediaId: asset.mediaId ?? null,
        src: asset.src ?? null,
        displayName: asset.fileName || null,
      };
      if (asset.fileName) {
        this.uploadedAssetsByTab.set(
          `${clientId}:${tabId}:${asset.fileName.toLowerCase()}`,
          record,
        );
      }
      if (asset.sha256) {
        this.uploadedAssetsByTab.set(
          `${clientId}:${tabId}:sha256:${asset.sha256}`,
          record,
        );
      }
    }
  }

  public getCachedAsset(
    clientId: string,
    tabId: number,
    fileName: string,
    sha256?: string | null,
  ): FlowCachedAssetRecord | null {
    const keys = [`${clientId}:${tabId}:${fileName.toLowerCase()}`];
    if (sha256) {
      keys.unshift(`${clientId}:${tabId}:sha256:${sha256}`);
    }
    for (const k of keys) {
      const hit = this.uploadedAssetsByTab.get(k);
      if (hit) return hit;
    }
    return null;
  }

  public async prepareFrameSlot(params: {
    handle: TabWorkerHandle;
    transport: CdpBridgeTransport;
    clientId: string;
    tabId: number;
    frameRole: 'first' | 'last';
    assetPath: string | null;
    sha256: string | null;
    currentPageUrl: string;
    email: string | null;
    onAssetUploaded?: GenerationDriverInput['onAssetUploaded'];
    signal?: AbortSignal;
  }): Promise<{ assetSignature: string | null }> {
    const {
      handle,
      transport,
      clientId,
      tabId,
      frameRole,
      assetPath,
      sha256,
      currentPageUrl,
      email,
      onAssetUploaded,
      signal,
    } = params;

    if (assetPath === null) {
      await handle.call(
        'prepareFrameSlot',
        { frameRole, clearOnly: true },
        { timeoutMs: 25_000, signal },
      );
      return { assetSignature: null };
    }

    const fileName = path.basename(assetPath);
    const cacheKeys = [`${clientId}:${tabId}:${fileName.toLowerCase()}`];
    if (sha256) {
      cacheKeys.unshift(`${clientId}:${tabId}:sha256:${sha256}`);
    }
    let hint: FlowCachedAssetRecord | null = null;
    for (const k of cacheKeys) {
      const hit = this.uploadedAssetsByTab.get(k);
      if (hit) {
        hint = hit;
        break;
      }
    }

    const prep = await handle.call<{
      mounted: boolean;
      reused: boolean;
      mediaId?: string | null;
      src?: string | null;
      dropPoint?: { x: number; y: number };
      previousAssetUrls?: string[];
    }>(
      'prepareFrameSlot',
      {
        frameRole,
        fileName,
        hintMediaId: hint?.mediaId ?? null,
        hintSrc: hint?.src ?? null,
      },
      { timeoutMs: 35_000, signal },
    );

    let assetSignature: string | null = null;
    const recordAsset = (mediaId: string | null, src: string | null): void => {
      const record: FlowCachedAssetRecord = { mediaId, src, displayName: fileName };
      for (const k of cacheKeys) {
        this.uploadedAssetsByTab.set(k, record);
      }
      if (frameRole === 'first') {
        assetSignature = deriveFlowAssetSignature({ mediaId });
      }
      if (sha256) {
        onAssetUploaded?.({
          sha256,
          fileName,
          pageUrl: currentPageUrl,
          email,
          mediaId,
          src,
        });
      }
    };

    if (prep?.mounted) {
      recordAsset(prep.mediaId ?? hint?.mediaId ?? null, prep.src ?? hint?.src ?? null);
      return { assetSignature };
    }

    const dropPoint = prep?.dropPoint ?? { x: 640, y: 420 };
    const relay = new CdpSessionRelay(transport, clientId, tabId);
    await relay.dispatchNativeFileDrag([assetPath], dropPoint.x, dropPoint.y, {
      detachAfter: true,
    });

    let fin: { mounted: boolean; mediaId: string | null; src: string | null } | null = null;
    let finErr: unknown = null;
    try {
      fin = await handle.call<{
        mounted: boolean;
        mediaId: string | null;
        src: string | null;
      }>(
        'finalizeFrameUpload',
        {
          frameRole,
          fileName,
          previousAssetUrls: prep?.previousAssetUrls ?? [],
          waitMs: 65_000,
        },
        { timeoutMs: 80_000, signal },
      );
    } catch (err: unknown) {
      finErr = err;
    }

    if (fin?.mounted) {
      recordAsset(fin.mediaId ?? null, fin.src ?? null);
      return { assetSignature };
    }

    // Non-destructive post-timeout recovery probe: if upload completed in Flow right at the deadline,
    // adopt the existing uploaded/mounted asset instead of failing or re-uploading a duplicate.
    if (!signal?.aborted) {
      const recovery = await handle
        .call<{
          mounted: boolean;
          reused?: boolean;
          mediaId?: string | null;
          src?: string | null;
        }>(
          'prepareFrameSlot',
          {
            frameRole,
            fileName,
            hintMediaId: hint?.mediaId ?? null,
            hintSrc: hint?.src ?? null,
            probeOnly: true,
          },
          { timeoutMs: 20_000, signal },
        )
        .catch(() => null);
      if (recovery?.mounted) {
        recordAsset(recovery.mediaId ?? null, recovery.src ?? null);
        return { assetSignature };
      }
    }

    if (finErr) {
      throw finErr;
    }
    throw new Error(`Failed to upload/mount ${frameRole} frame "${fileName}"`);
  }

  public async prepareStartAndEndFrames(params: {
    handle: TabWorkerHandle;
    transport: CdpBridgeTransport;
    input: GenerationDriverInput;
    activeTabId: number;
    currentPageUrl: string;
    email: string | null;
    validatedStartPath: string | null;
    validatedEndPath: string | null;
  }): Promise<{ assetSignature: string | null }> {
    const {
      handle,
      transport,
      input,
      activeTabId,
      currentPageUrl,
      email,
      validatedStartPath,
      validatedEndPath,
    } = params;

    this.hydrateKnownAssets(input.clientId, activeTabId, input.knownUploadedAssets);

    if (validatedStartPath === null) {
      input.onProgress?.({
        stage: 'clearing_frames',
        progress: 0,
        message: 'Clearing residual start/end frames for text-to-video',
      });
    } else {
      input.onProgress?.({ stage: 'uploading', progress: 0, message: 'Preparing start frame image' });
    }
    const startOutcome = await this.prepareFrameSlot({
      handle,
      transport,
      clientId: input.clientId,
      tabId: activeTabId,
      frameRole: 'first',
      assetPath: validatedStartPath,
      sha256: input.startAssetSha256 ?? null,
      currentPageUrl,
      email,
      onAssetUploaded: input.onAssetUploaded,
      signal: input.signal,
    });

    if (validatedEndPath !== null) {
      input.onProgress?.({ stage: 'uploading', progress: 0, message: 'Preparing end frame image' });
    }
    await this.prepareFrameSlot({
      handle,
      transport,
      clientId: input.clientId,
      tabId: activeTabId,
      frameRole: 'last',
      assetPath: validatedEndPath,
      sha256: input.endAssetSha256 ?? null,
      currentPageUrl,
      email,
      onAssetUploaded: input.onAssetUploaded,
      signal: input.signal,
    });

    return { assetSignature: startOutcome.assetSignature };
  }
}
