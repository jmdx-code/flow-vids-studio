/**
 * Static ISOLATED-world Page Worker for Google Flow (`studio--flow`).
 * Loaded by `chrome.scripting.executeScript({ world: 'ISOLATED', files: ['workers/studio--flow.js'] })`.
 * Zero `window.fetch` overrides & zero page MAIN-world mutations; purely inspects DOM/SPA state & reads Flow account/credits.
 */
import { readEmailFromDom } from './shared/dom-runtime.js';
import {
  detectGateError,
  dismissFlowBenignPopups,
  ensureProjectWorkspace,
  isProjectWorkspaceReady,
  probeGateAndCredits,
  type FlowModelPolicyParams,
} from './flow/flow-gate-account.js';
import {
  configureGenerationSettings,
  probeAndApplyModel,
} from './flow/flow-settings-model.js';
import {
  finalizeFrameUpload,
  prepareFrameSlot,
} from './flow/flow-frame-assets.js';
import {
  fillPromptAndSubmit,
  hoverTileAndRead,
  pollGenerationStatus,
  readTileOriginalPrompts,
  scanVideoTiles,
  verifySubmitOutcome,
} from './flow/flow-submit-poll.js';

(() => {
  const WORKER_KEY = 'studio--flow';
  const root = window as unknown as {
    __FVS_WORKERS__?: Record<string, { version: string; call: (m: string, p?: unknown) => Promise<unknown> }>;
  };
  const registry = (root.__FVS_WORKERS__ = root.__FVS_WORKERS__ || {});
  registry[WORKER_KEY] = {
    version: '1.3.18',
    async call(method: string, params?: unknown) {
      const rawParams =
        params !== null && typeof params === 'object' && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : undefined;
      const policyParams = rawParams as FlowModelPolicyParams | undefined;
      if (method === 'dismissPopups') {
        return dismissFlowBenignPopups(
          rawParams as
            | { acceptCropSave?: boolean; closeTransientOverlays?: boolean; maxPasses?: number }
            | undefined,
        );
      }
      if (method === 'checkGateAndCredits' || method === 'refreshCredits') {
        return probeGateAndCredits(policyParams, probeAndApplyModel);
      }
      if (method === 'probeAndApplyModel') {
        return probeAndApplyModel(policyParams);
      }
      if (method === 'ensureProjectWorkspace') {
        return ensureProjectWorkspace();
      }
      if (method === 'scanVideoTiles') {
        return scanVideoTiles(rawParams as { maxTiles?: number; scrollTop?: boolean } | undefined);
      }
      if (method === 'hoverTileAndRead') {
        return hoverTileAndRead(
          (rawParams ?? {}) as {
            tileId?: string | null;
            asbToken?: string | null;
            index?: number;
            waitMs?: number;
          },
        );
      }
      if (method === 'readTileOriginalPrompts') {
        return readTileOriginalPrompts(
          (rawParams ?? {}) as {
            indices: number[];
            waitMs?: number;
          },
        );
      }
      if (method === 'configureGenerationSettings') {
        return configureGenerationSettings(
          (rawParams ?? {}) as {
            aspectRatio: '9:16' | '16:9';
            resolution: '720p' | '1080p';
            durationSec: number;
            outputsPerPrompt: number;
          },
        );
      }
      if (method === 'prepareFrameSlot') {
        return prepareFrameSlot(
          (rawParams ?? {}) as {
            frameRole: 'first' | 'last';
            fileName?: string | null;
            hintMediaId?: string | null;
            hintSrc?: string | null;
            clearOnly?: boolean;
            probeOnly?: boolean;
          },
        );
      }
      if (method === 'finalizeFrameUpload') {
        return finalizeFrameUpload(
          (rawParams ?? {}) as {
            frameRole: 'first' | 'last';
            fileName: string;
            previousAssetUrls?: string[];
            waitMs?: number;
          },
        );
      }
      if (method === 'fillPromptAndSubmit') {
        return fillPromptAndSubmit(
          (rawParams ?? {}) as {
            prompt: string;
            waitReadyMs?: number;
            expectedModelId?: string | null;
            strictModelLock?: boolean;
            requireZeroCredits?: boolean;
            deferClick?: boolean;
            manual?: boolean;
          },
        );
      }
      if (method === 'verifySubmitOutcome') {
        return verifySubmitOutcome(
          (rawParams ?? {}) as {
            waitMs?: number;
            requireZeroCredits?: boolean;
          },
        );
      }
      if (method === 'pollGenerationStatus') {
        return pollGenerationStatus(
          (rawParams ?? {}) as {
            baselineTokens: string[];
            baselineErrorTileCount: number;
            baselineErrorSignatures?: string[];
            baselineErrorTexts?: string[];
            baselineAlertTexts?: string[];
            activeClaimTokens?: string[];
          },
        );
      }
      if (method === '__ping__') {
        detectGateError();
        return {
          url: location.href,
          title: document.title,
          email: readEmailFromDom({ includeFlowAccountPanel: true }),
          hasProjectPage: isProjectWorkspaceReady(),
        };
      }
      throw new Error(`UNKNOWN_METHOD:${method}`);
    },
  };
})();
