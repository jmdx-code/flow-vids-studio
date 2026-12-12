import type { AspectRatio } from '../../../shared/platform-models.js';
import type { CdpSessionRelay } from '../../bridge/cdp-session-relay.js';
import type { FailoverCode, GenerationDriverInput } from '../flow-driver.js';
import type { DismissPopupsResult } from '../popup-dismiss.js';
import {
  buildVidsCheckImagePreviewScript,
  buildVidsCheckPromptTextScript,
  buildVidsClickAddImageScript,
  buildVidsDismissPopupsScript,
  buildVidsFocusAndClearPromptScript,
  buildVidsInjectPromptScript,
  buildVidsInspectSubmitButtonScript,
  buildVidsPostClickVerifyScript,
  buildVidsPrepareSidebarScript,
  buildVidsSettingsScript,
  buildVidsSnapshotScript,
  buildVidsStartFrameDropPointScript,
  buildVidsUploadTriggerScript,
  buildVidsWaitAndSubmitScript,
} from './vids-scripts.js';

export interface VidsBaselineSnapshot {
  genIds: string[];
  videoSrcs: string[];
  failedCount: number;
  failedTexts?: string[];
  alertTexts?: string[];
}

export interface VidsSubmitPhaseOptions {
  input: GenerationDriverInput;
  validatedStartPath: string | null;
  clampedDurationSec: number;
  focusEmulated: boolean;
  skipInitialDismiss?: boolean;
  takeBaseline?: () => Promise<VidsBaselineSnapshot | null>;
  onClickAttempt?: () => void;
  hasNetworkActivity?: () => boolean;
  onSubmittedClick?: (submittedAt: number) => void;
}

export type VidsSubmitPhaseOutcome =
  | {
      ok: true;
      baseline: VidsBaselineSnapshot;
      submittedAt: number;
      appliedDurationSec: number | null;
      appliedAspectRatio: AspectRatio | null;
    }
  | {
      ok: false;
      failoverCode?: FailoverCode;
      errorCode?: string;
      error: string;
    };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface SubmitButtonInspectResult {
  ready?: boolean;
  visible?: boolean;
  disabled?: boolean;
  cx?: number;
  cy?: number;
  width?: number;
  height?: number;
  error?: string;
}

interface PostClickVerifyResult {
  accepted?: boolean;
  failed?: boolean;
  errorText?: string;
  reason?: string;
}

/**
 * Shared Google Vids submit-phase sequence:
 * benign popup dismissal -> sidebar prep -> aspect/duration settings -> optional start-frame upload ->
 * prompt injection -> baseline snapshot -> trusted CDP physical click + submit acceptance verify.
 */
export async function executeVidsSubmitPhase(
  cdp: CdpSessionRelay,
  options: VidsSubmitPhaseOptions,
): Promise<VidsSubmitPhaseOutcome> {
  const { input, validatedStartPath, clampedDurationSec, focusEmulated } = options;

  if (!options.skipInitialDismiss) {
    const preDismiss = await cdp
      .evaluate<DismissPopupsResult>(buildVidsDismissPopupsScript())
      .catch(() => null);
    if (preDismiss?.gateDetected === 'verification') {
      return {
        ok: false,
        failoverCode: 'unusual_activity',
        error: 'Google Vids reported verification check',
      };
    }
    if (preDismiss?.gateDetected === 'auth') {
      return {
        ok: false,
        failoverCode: 'auth_expired',
        error: 'Google Vids login session expired',
      };
    }
  }

  // 1. Open AI video sidebar, choose Animate vs Create tab, clear previous prompt/image
  input.onProgress?.({
    stage: 'configuring',
    progress: 0,
    message: 'Preparing Google Vids prompt box',
  });
  const prep = await cdp.evaluate<{ ok: boolean; sidebarOpen: boolean }>(
    buildVidsPrepareSidebarScript(validatedStartPath !== null),
  );
  if (!prep?.ok) {
    throw new Error('Google Vids prompt editor is not ready');
  }

  // 2. Configure aspect ratio & clamped 3..10s duration slider and verify readback
  const settingsRes = await cdp
    .evaluate<{
      ok?: boolean;
      applied?: boolean;
      skipped?: boolean;
      appliedDurationSec?: number | null;
      appliedAspectRatio?: AspectRatio | null;
      error?: string;
    } | null>(
      buildVidsSettingsScript({
        aspectRatio: input.aspectRatio,
        durationSec: clampedDurationSec,
      }),
    );

  if (
    settingsRes &&
    (settingsRes.skipped === true || settingsRes.ok === false || settingsRes.applied === false)
  ) {
    throw new Error(settingsRes.error ?? 'Failed to configure Google Vids generation settings');
  }

  const appliedDurationSec =
    typeof settingsRes?.appliedDurationSec === 'number' &&
    Number.isFinite(settingsRes.appliedDurationSec)
      ? settingsRes.appliedDurationSec
      : clampedDurationSec;
  const appliedAspectRatio: AspectRatio | null =
    settingsRes?.appliedAspectRatio === '9:16' || settingsRes?.appliedAspectRatio === '16:9'
      ? settingsRes.appliedAspectRatio
      : null;

  // 3. Upload optional start frame ONLY (endAssetPath is never uploaded for Vids)
  if (validatedStartPath !== null) {
    input.onProgress?.({
      stage: 'uploading',
      progress: 0,
      message: 'Uploading start frame to Google Vids',
    });
    const dropPoint = await cdp.evaluate<{ x: number; y: number }>(
      buildVidsStartFrameDropPointScript(),
    );

    const addImgClicked = await cdp
      .evaluate<{ clicked?: boolean } | null>(buildVidsClickAddImageScript())
      .catch(() => null);
    if (addImgClicked?.clicked) {
      const popoverDeadline = Date.now() + 1_500;
      while (Date.now() <= popoverDeadline) {
        const popoverReady = await cdp
          .evaluate<boolean>(
            `Boolean(document.querySelector('.flixStashPopoverCard, .flixStashPopoverPopover'))`,
          )
          .catch(() => false);
        if (popoverReady) break;
        await sleep(100);
      }
    }

    const uploadTriggerExpr = buildVidsUploadTriggerScript();
    let uploadTriggered = false;
    try {
      await cdp.interceptFileChooserAndSetFiles([validatedStartPath], {
        triggerExpression: uploadTriggerExpr,
        timeoutMs: 8_000,
      });
      uploadTriggered = true;
    } catch {
      uploadTriggered = false;
    }

    if (!uploadTriggered) {
      try {
        await cdp.interceptFileChooserAndSetFiles([validatedStartPath], {
          selector:
            '.flixStashPopoverCard input[type="file"][accept*="image"]:last-of-type, .flixStashPopoverCard input[type="file"][accept*="image"], input[type="file"][accept*="image"], input[type="file"]',
          timeoutMs: 6_000,
        });
        uploadTriggered = true;
      } catch {
        await cdp.dispatchNativeFileDrag(
          [validatedStartPath],
          dropPoint?.x ?? 1120,
          dropPoint?.y ?? 360,
          { preserveFocusEmulation: focusEmulated },
        );
      }
    }

    let previewReady = false;
    const firstDeadline = Date.now() + 7_000;
    while (Date.now() <= firstDeadline) {
      await cdp.evaluate(buildVidsDismissPopupsScript()).catch(() => null);
      const previewState = await cdp
        .evaluate<{ previewReady?: boolean } | null>(buildVidsCheckImagePreviewScript())
        .catch(() => null);
      if (!previewState || typeof previewState.previewReady !== 'boolean' || previewState.previewReady) {
        previewReady = true;
        break;
      }
      await sleep(500);
    }

    if (!previewReady) {
      await cdp.dispatchNativeFileDrag(
        [validatedStartPath],
        dropPoint?.x ?? 1120,
        dropPoint?.y ?? 360,
        { preserveFocusEmulation: focusEmulated },
      );
      const retryDeadline = Date.now() + 8_000;
      while (Date.now() <= retryDeadline) {
        await cdp.evaluate(buildVidsDismissPopupsScript()).catch(() => null);
        const previewState = await cdp
          .evaluate<{ previewReady?: boolean } | null>(buildVidsCheckImagePreviewScript())
          .catch(() => null);
        if (!previewState || typeof previewState.previewReady !== 'boolean' || previewState.previewReady) {
          previewReady = true;
          break;
        }
        await sleep(500);
      }
    }

    if (!previewReady) {
      throw new Error('Google Vids start frame image failed to attach');
    }
  }

  // 4. Inject prompt text via CDP Input.insertText, falling back to DOM injection if editor remains empty
  input.onProgress?.({
    stage: 'submitting',
    progress: 0,
    message: 'Injecting prompt into Google Vids',
  });
  const focusAndClear = await cdp
    .evaluate<{ focused?: boolean } | null>(buildVidsFocusAndClearPromptScript())
    .catch(() => null);

  if (focusAndClear?.focused) {
    await cdp.send('Input.insertText', { text: input.renderedPrompt }).catch(() => null);
    await sleep(120);
  }

  const promptCheck = await cdp
    .evaluate<{ hasText?: boolean } | null>(buildVidsCheckPromptTextScript())
    .catch(() => null);

  if (!promptCheck?.hasText) {
    const promptRes = await cdp.evaluate<{ ok: boolean; error?: string }>(
      buildVidsInjectPromptScript(input.renderedPrompt),
    );
    if (!promptRes?.ok) {
      throw new Error(promptRes?.error ?? 'Failed to inject prompt into Google Vids');
    }
  }

  await cdp.evaluate(buildVidsDismissPopupsScript()).catch(() => null);

  // 5. Snapshot baseline generations right before submit
  let baseline: VidsBaselineSnapshot = {
    genIds: [],
    videoSrcs: [],
    failedCount: 0,
    failedTexts: [],
    alertTexts: [],
  };
  if (options.takeBaseline) {
    const customBase = await options.takeBaseline();
    if (customBase) {
      baseline = customBase;
    }
  } else {
    const domBase = await cdp
      .evaluate<{ genIds: string[]; videoSrcs: string[]; failedCount: number }>(
        buildVidsSnapshotScript(),
      )
      .catch(() => null);
    if (domBase) {
      baseline = domBase;
    }
  }

  // 6. Trigger generation via trusted CDP physical mouse click & verify acceptance (mark submitted ONLY after confirmed)
  const inspectExpr = buildVidsInspectSubmitButtonScript();
  const initialInspect = await cdp.evaluate<SubmitButtonInspectResult | null>(inspectExpr);

  if (
    initialInspect &&
    typeof initialInspect.ready === 'boolean' &&
    typeof initialInspect.visible === 'boolean' &&
    typeof initialInspect.disabled === 'boolean'
  ) {
    let readyInspect: SubmitButtonInspectResult | null = initialInspect;
    if (!readyInspect.ready) {
      const btnDeadline = Date.now() + 8_000;
      while (Date.now() <= btnDeadline) {
        await sleep(400);
        await cdp.evaluate(buildVidsDismissPopupsScript()).catch(() => null);
        readyInspect = await cdp.evaluate<SubmitButtonInspectResult | null>(inspectExpr);
        if (readyInspect?.ready) break;
      }
    }

    if (!readyInspect?.ready || !readyInspect.cx || !readyInspect.cy) {
      throw new Error(readyInspect?.error ?? 'Google Vids generate button is disabled or missing');
    }

    const verifyAfterClick = async (): Promise<{ accepted: boolean; failed: boolean }> => {
      const verifyExpr = buildVidsPostClickVerifyScript(baseline);
      const deadline = Date.now() + 2_500;
      while (Date.now() <= deadline) {
        if (options.hasNetworkActivity?.()) {
          return { accepted: true, failed: false };
        }
        const v = await cdp.evaluate<PostClickVerifyResult | null>(verifyExpr).catch(() => null);
        if (v?.failed) {
          return { accepted: true, failed: true };
        }
        if (v?.accepted) {
          return { accepted: true, failed: false };
        }
        await sleep(150);
      }
      return {
        accepted: Boolean(options.hasNetworkActivity?.()),
        failed: false,
      };
    };

    const performTrustedClick = async (cx: number, cy: number): Promise<void> => {
      options.onClickAttempt?.();
      await cdp.dispatchTrustedMouseClick(cx, cy);
      if (focusEmulated) {
        await cdp
          .send('Emulation.setFocusEmulationEnabled', { enabled: true })
          .catch(() => undefined);
      }
    };

    await performTrustedClick(readyInspect.cx, readyInspect.cy);
    let verified = await verifyAfterClick();

    if (!verified.accepted) {
      await cdp.evaluate(buildVidsDismissPopupsScript()).catch(() => null);
      const retryInspect = await cdp
        .evaluate<SubmitButtonInspectResult | null>(inspectExpr)
        .catch(() => null);
      if (retryInspect?.ready && retryInspect.cx && retryInspect.cy) {
        await performTrustedClick(retryInspect.cx, retryInspect.cy);
        verified = await verifyAfterClick();
      }
    }

    if (!verified.accepted) {
      return {
        ok: false,
        errorCode: 'VIDS_SUBMIT_NOT_ACCEPTED',
        error:
          'Google Vids generate button click was not accepted (button remained idle with no generation or network activity)',
      };
    }
  } else {
    options.onClickAttempt?.();
    const clicked = await cdp.evaluate<{ ok: boolean; error?: string }>(
      buildVidsWaitAndSubmitScript(),
    );
    if (!clicked?.ok) {
      throw new Error(clicked?.error ?? 'Failed to click Google Vids generate button');
    }
  }

  const submittedAt = Date.now();
  options.onSubmittedClick?.(submittedAt);
  return {
    ok: true,
    baseline,
    submittedAt,
    appliedDurationSec,
    appliedAspectRatio,
  };
}
