import { parseVidsQuotaMessage } from './vids-parsers.js';
import { generationLimitKind } from '../../../shared/browser-prompts.js';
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
} from './vids-scripts.js';

export interface VidsBaselineSnapshot {
  genIds: string[];
  videoSrcs: string[];
  failedCount: number;
  failedTexts?: string[];
  generatingCount?: number;
  acceptedGenerationId?: string | null;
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
  getSubmitFailure?: () => { code: FailoverCode; reason: string; httpStatus?: number } | null;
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
      httpStatus?: number;
      errorCode?: string;
      error: string;
    };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface SubmitButtonInspectResult {
  aspectMismatch?: boolean;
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
  generationId?: string;
  ambiguous?: boolean;
  reason?: string;
}

export async function inspectVidsDialogs(
  cdp: CdpSessionRelay,
): Promise<Extract<VidsSubmitPhaseOutcome, { ok: false }> | null> {
  const dialog = await cdp.evaluate<DismissPopupsResult>(buildVidsDismissPopupsScript())
    .catch(() => null);
  if (!dialog) throw new Error('Vids 无法核查页面弹窗，未确认提交状态');
  switch (dialog?.gateDetected) {
    case 'verification':
      return { ok: false, failoverCode: 'unusual_activity', error: 'Google Vids reported verification check' };
    case 'auth':
      return { ok: false, failoverCode: 'auth_expired', error: 'Google Vids login session expired' };
    case 'access':
      return { ok: false, failoverCode: 'access_denied', errorCode: 'ACCESS_DENIED', error: '当前账号缺少 Vids 使用权限' };
    case 'limit': {
      const error = dialog.detail || 'Vids 配额受限';
      const kind = generationLimitKind(error);
      return { ok: false, failoverCode: kind === 'rate_limit' ? 'rate_limited' : 'vids_quota_exceeded',
        errorCode: kind === 'daily' ? 'DAILY_LIMIT' : kind === 'rate_limit' ? 'RATE_LIMITED' : 'QUOTA_FULL',
        error };
    }
    default:
      return null;
  }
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

  const checkGate = () => inspectVidsDialogs(cdp);
  input.signal?.throwIfAborted();
  if (!options.skipInitialDismiss) {
    const gate = await checkGate();
    if (gate) return gate;
  }

  // 1. Open AI video sidebar, choose Animate vs Create tab, clear previous prompt/image
  input.onProgress?.({
    stage: 'configuring',
    progress: 0,
    message: 'Preparing Google Vids prompt box',
  });
  const prep = await cdp.evaluate<{ ok: boolean; sidebarOpen: boolean; error?: string }>(
    buildVidsPrepareSidebarScript(validatedStartPath !== null),
  );
  if (!prep?.ok) {
    throw new Error(prep?.error ?? 'Google Vids prompt editor is not ready');
  }

  // 2. Configure aspect ratio & clamped 3..10s duration slider and verify readback
  const configure = () => cdp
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

  let settingsRes = await configure();
  if (settingsRes?.appliedAspectRatio && settingsRes.appliedAspectRatio !== input.aspectRatio) {
    settingsRes = await configure();
  }
  if (!settingsRes || settingsRes.skipped === true || settingsRes.ok === false ||
      settingsRes.applied === false || (settingsRes.appliedAspectRatio && settingsRes.appliedAspectRatio !== input.aspectRatio)) {
    throw new Error(settingsRes?.error ?? 'Failed to configure Google Vids generation settings');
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
  const previewReady = async () => (await cdp.evaluate<{ previewReady: boolean }>(
    buildVidsCheckImagePreviewScript()).catch(() => null))?.previewReady === true;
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

    const deadline = Date.now() + 15_000;
    while (!await previewReady()) {
      input.signal?.throwIfAborted();
      const gate = await checkGate();
      if (gate) return gate;
      if (Date.now() >= deadline) throw new Error('Vids 首帧上传未确认，未提交');
      await sleep(400);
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

  const matchesPrompt = async () => (await cdp.evaluate<{ matched?: boolean }>(
    buildVidsCheckPromptTextScript(input.renderedPrompt)).catch(() => null))?.matched === true;
  if (!await matchesPrompt()) {
    const injected = await cdp.evaluate<{ ok: boolean }>(buildVidsInjectPromptScript(input.renderedPrompt));
    await sleep(120);
    if (!injected?.ok || !await matchesPrompt()) throw new Error('Vids 文案回读不一致，未提交');
  }

  const preSubmitGate = await checkGate();
  if (preSubmitGate) return preSubmitGate;

  // 5. Wait for the button before taking the submit baseline.
  const inspectExpr = buildVidsInspectSubmitButtonScript(input.aspectRatio);
  let initialInspect = await cdp.evaluate<SubmitButtonInspectResult | null>(inspectExpr);
  if (initialInspect?.aspectMismatch) {
    const corrected = await configure();
    if (!corrected?.ok || corrected.appliedAspectRatio !== input.aspectRatio) {
      throw new Error(corrected?.error ?? initialInspect.error);
    }
    initialInspect = await cdp.evaluate<SubmitButtonInspectResult | null>(inspectExpr);
  }

  let readyInspect = initialInspect;
  const btnDeadline = Date.now() + (validatedStartPath ? 15_000 : 8_000);
  while (!readyInspect?.ready && Date.now() < btnDeadline) {
    input.signal?.throwIfAborted();
    await sleep(400);
    const gate = await checkGate();
    if (gate) return gate;
    readyInspect = await cdp.evaluate<SubmitButtonInspectResult | null>(inspectExpr);
  }
  if (!readyInspect?.ready || !readyInspect.cx || !readyInspect.cy) {
    throw new Error(readyInspect?.error ?? 'Google Vids generate button is disabled or missing');
  }
  // 6. Snapshot baseline generations right before submit
  const observed = options.takeBaseline
    ? await options.takeBaseline()
    : await cdp.evaluate<VidsBaselineSnapshot>(buildVidsSnapshotScript());
  if (!observed || !Array.isArray(observed.genIds) || !Array.isArray(observed.videoSrcs) ||
      !Number.isInteger(observed.failedCount)) {
    throw new Error('Vids 无法读取提交前的历史记录，未提交');
  }
  const baseline = { ...observed };
  const verifyExpr = buildVidsPostClickVerifyScript(baseline);
  input.signal?.throwIfAborted();
  await input.beforeSubmit?.();
  await cdp.dispatchTrustedMouseClick(readyInspect.cx, readyInspect.cy, {
    preserveFocusEmulation: true,
    beforePress: async (session, x, y) => {
      input.signal?.throwIfAborted();
      if (!await matchesPrompt()) throw new Error('Vids 提交前文案已变化，未提交');
      if (validatedStartPath && !(await previewReady())) throw new Error('Vids 提交前首帧缺失，未提交');
      const point = await session.evaluate<SubmitButtonInspectResult>(inspectExpr);
      if (!point?.ready || !point.cx || !point.cy || Math.abs(point.cx - x) > 3 || Math.abs(point.cy - y) > 3) {
        throw new Error('Vids 生成按钮已移位或被遮挡，未提交');
      }
      input.signal?.throwIfAborted();
      options.onClickAttempt?.();
    },
  });

  // No second press. Network activity, a cleared editor and a disabled button are not receipts.
  const deadline = Date.now() + 8_000;
  let accepted = false;
  do {
    input.signal?.throwIfAborted();
    const network = options.getSubmitFailure?.();
    if (network) return { ok: false, failoverCode: network.code, error: network.reason, httpStatus: network.httpStatus };
    const v = await cdp.evaluate<PostClickVerifyResult | null>(verifyExpr).catch(() => null);
    if (v?.failed) {
      const error = v.errorText || 'Vids 生成失败';
      return { ok: false, error, failoverCode: parseVidsQuotaMessage(error).failoverCode,
        errorCode: 'VIDS_GENERATION_FAILED' };
    }
    if (v?.ambiguous) break;
    if (v?.accepted && (v.reason === 'new_generation_card' || v.reason === 'generation_started')) {
      baseline.acceptedGenerationId = v.generationId ?? null;
      accepted = true;
      break;
    }
    await sleep(200);
  } while (Date.now() < deadline);
  if (!accepted) {
    const gate = await checkGate();
    if (gate) return gate;
    return { ok: false, errorCode: 'VIDS_SUBMIT_UNCERTAIN',
      error: '已点击生成，尚未确认唯一任务，将查找原片，不重复点击' };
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
