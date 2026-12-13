import type { FlowModelId } from '../../../shared/platform-models.js';
import { CdpSessionRelay, type CdpBridgeTransport } from '../../bridge/cdp-session-relay.js';
import type { TabWorkerHandle } from '../../bridge/tab-worker-cluster.js';
import type { GenerationDriverInput, GenerationDriverResult } from '../driver-contract.js';
import { buildFlowErrorDiagnostic, normalizeFlowMediaUrlKey } from './flow-parsers.js';

export interface FlowSubmitResult {
  ok: boolean;
  url?: string;
  baselineTokens?: string[];
  baselineVideoTileCount?: number;
  baselineContainerCount?: number;
  baselineErrorTileCount?: number;
  baselineErrorSignatures?: string[];
  baselineErrorTexts?: string[];
  baselineAlertTexts?: string[];
  insufficientCredits?: boolean;
  guardBlocked?: boolean;
  guardCode?: string;
  deferClickReady?: boolean;
  verificationRequired?: boolean;
  submitRect?: { cx: number; cy: number; width: number; height: number } | null;
  viewportHeight?: number | null;
  submitConfirmed?: boolean;
  submitNotAccepted?: boolean;
  submitUncertain?: boolean;
  activeModelId?: string | null;
  activeModelLabel?: string | null;
  activeModelCost?: number | null;
  errorCode?: string;
  failoverCode?: 'unusual_activity' | 'policy_violation' | 'credits_exhausted' | 'rate_limited' | 'auth_expired' | 'access_denied';
  error?: string;
}

export type FlowSubmissionOutcome =
  | {
      ok: true;
      submittedAt: number;
      currentPageUrl: string;
      baselineIds: Set<string>;
      baselineVideoTileCount: number | undefined;
      baselineContainerCount: number | undefined;
      baselineErrorTileCount: number;
      baselineErrorSignatures: string[] | undefined;
      baselineErrorTexts: string[] | undefined;
      baselineAlertTexts: string[] | undefined;
    }
  | {
      ok: false;
      failureResult: GenerationDriverResult;
    };

export async function submitFlowPromptAndVerify(params: {
  handle: TabWorkerHandle;
  transport: CdpBridgeTransport;
  input: GenerationDriverInput;
  flowModelId: FlowModelId;
  effectiveSelectedModelId: FlowModelId;
  appliedDurationSec: number | null;
  strictModelLock: boolean;
  requireZeroCredits: boolean;
  activeTabId: number;
  openedTempTabId: number | null;
  email: string | null;
  creditsBefore: number | null;
  creditsAfter: number | null;
  currentPageUrl: string;
  assetSignature: string | null;
  otherScopeClaims: ReadonlyArray<string>;
}): Promise<FlowSubmissionOutcome> {
  const {
    handle,
    transport,
    input,
    flowModelId,
    effectiveSelectedModelId,
    appliedDurationSec,
    strictModelLock,
    requireZeroCredits,
    activeTabId,
    openedTempTabId,
    email,
    creditsBefore,
    creditsAfter,
    assetSignature,
    otherScopeClaims,
  } = params;

  let currentPageUrl = params.currentPageUrl;

  const baselineIds = new Set<string>();
  if (Array.isArray(input.knownBaselineTokens)) {
    for (const tok of input.knownBaselineTokens) {
      if (!tok || typeof tok !== 'string') continue;
      if (tok.startsWith('__fvs_baseline_error_tiles__:')) continue;
      baselineIds.add(tok);
      const key = normalizeFlowMediaUrlKey(tok);
      if (key) baselineIds.add(key);
    }
  }
  for (const claimed of otherScopeClaims) {
    baselineIds.add(claimed);
  }

  input.onProgress?.({
    stage: 'submitting',
    progress: 0,
    message: 'Injecting prompt & submitting Flow generation',
  });

  let submitRes = await handle.call<FlowSubmitResult>(
    'fillPromptAndSubmit',
    {
      prompt: input.renderedPrompt,
      waitReadyMs: 10_000,
      expectedModelId: flowModelId,
      strictModelLock,
      requireZeroCredits,
      deferClick: true,
      ...(input.flowManualSubmit ? { manual: true } : {}),
    },
    { timeoutMs: 48_000, signal: input.signal },
  );

  let pressed = false;
  if (submitRes?.deferClickReady && input.flowManualSubmit) {
    const prepared = submitRes;
    currentPageUrl = prepared.url || currentPageUrl;
    input.signal?.throwIfAborted();
    await input.beforeSubmit?.();
    // From this point the user may have clicked even if the bridge disconnects.
    pressed = true;
    try {
      await input.onManualSubmitReady?.(activeTabId);
      input.signal?.throwIfAborted();
      const verified = await handle.call<FlowSubmitResult>('verifySubmitOutcome',
        { waitMs: 90_000, allowRetry: false, requireZeroCredits },
        { timeoutMs: 105_000, signal: input.signal });
      submitRes = { ...prepared, ...verified, ok: verified?.ok === true, submitConfirmed: verified?.submitConfirmed };
      if (verified?.submitNotAccepted && !verified.failoverCode && !verified.verificationRequired) {
        submitRes.error = '手动提交未确认。请先检查 Flow 中的任务，再决定是否重跑。';
      }
    } catch (err) {
      submitRes = { ...prepared, ok: false, submitNotAccepted: true, submitUncertain: true, error: String(err) };
    }
  } else if (submitRes?.deferClickReady) {
    const relay = new CdpSessionRelay(transport, input.clientId, activeTabId);
    const prepared = submitRes;
    currentPageUrl = prepared.url || currentPageUrl;
    const rect = prepared.submitRect;
    const expectedRootUrl = currentPageUrl.split(/[?#]/)[0] ?? '';
    const preAttachViewportHeight =
      typeof prepared.viewportHeight === 'number' && Number.isFinite(prepared.viewportHeight)
        ? Math.round(prepared.viewportHeight)
        : null;
    if (!rect || !Number.isFinite(rect.cx) || !Number.isFinite(rect.cy) || rect.cx <= 0 || rect.cy <= 0) {
      submitRes = { ...prepared, ok: false, submitNotAccepted: true, error: '生成按钮坐标不可用' };
    } else {
      try {
        let missError: string | null = null;
        await input.beforeSubmit?.();
        await relay.withAttached(async (session) => {
          if (input.signal?.aborted) {
            throw new Error('点击前生成按钮已移位或不可用');
          }
          await session.dispatchTrustedMouseClick(rect.cx, rect.cy, {
            detachAfter: false,
            resolvePoint: async (s, fallbackX, fallbackY) => {
              const res = await s.evaluate<
                boolean | { ok: boolean; cx?: number; cy?: number; reason?: string }
              >(
                `(async () => {
                  const expectedRoot = ${JSON.stringify(expectedRootUrl)};
                  const preVH = ${JSON.stringify(preAttachViewportHeight)};
                  const minWaitMs = 240;
                  const maxWaitMs = 3000;
                  const stepMs = 40;
                  const readBtn = () => {
                    if (location.pathname.includes('/edit/')) return { ok: false, reason: '页面已离开项目工作区' };
                    if (expectedRoot && location.href.split(/[?#]/)[0] !== expectedRoot) {
                      return { ok: false, reason: '页面路由已变化' };
                    }
                    const btn =
                      document.querySelector('flow-base-prompt-box button.generate-icon-button[type="submit"], button.generate-icon-button:not([type="button"])') ||
                      document.querySelector('flow-base-prompt-box button.generate-icon-button');
                    if (!btn || !btn.closest('flow-base-prompt-box')) return { ok: false, reason: '生成按钮不存在' };
                    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') {
                      return { ok: false, reason: '生成按钮不可用' };
                    }
                    const r = btn.getBoundingClientRect();
                    if (!r || r.width <= 0 || r.height <= 0) return { ok: false, reason: '生成按钮不可见' };
                    const cx = Math.max(4, Math.round(r.left + r.width / 2));
                    const cy = Math.max(4, Math.round(r.top + r.height / 2));
                    const hit = document.elementFromPoint(cx, cy)?.closest('button.generate-icon-button');
                    if (hit !== btn) return { ok: false, reason: '生成按钮被遮挡或移位', cx, cy };
                    return { ok: true, cx, cy, vh: Math.round(window.innerHeight) };
                  };
                  const start = Date.now();
                  let last = null;
                  let stableCount = 0;
                  let lastResult = readBtn();
                  while (Date.now() - start < maxWaitMs) {
                    const cur = readBtn();
                    lastResult = cur;
                    if (cur.ok) {
                      const shiftedFromPre = preVH !== null && Math.abs(cur.vh - preVH) >= 18;
                      if (last && last.vh === cur.vh && Math.abs(last.cx - cur.cx) <= 1 && Math.abs(last.cy - cur.cy) <= 1) {
                        stableCount += 1;
                      } else {
                        stableCount = 0;
                      }
                      last = cur;
                      const elapsed = Date.now() - start;
                      if ((shiftedFromPre && stableCount >= 2) || (elapsed >= minWaitMs && stableCount >= 3)) {
                        return { ok: true, cx: cur.cx, cy: cur.cy };
                      }
                    } else {
                      stableCount = 0;
                      last = null;
                    }
                    await new Promise((r) => setTimeout(r, stepMs));
                  }
                  return { ok: false, reason: lastResult.reason || '生成按钮未持续稳定，未点击' };
                })()`,
                { awaitPromise: true, timeoutMs: 4_000 },
              );
              if (typeof res === 'boolean') {
                if (!res) throw new Error('点击前生成按钮已移位或不可用');
                return { x: fallbackX, y: fallbackY };
              }
              if (!res || !res.ok || typeof res.cx !== 'number' || typeof res.cy !== 'number') {
                throw new Error(res?.reason || '点击前生成按钮已移位或不可用');
              }
              return { x: res.cx, y: res.cy };
            },
            beforePress: async (s, x, y) => {
              const hit = await s.evaluate<boolean>(
                `(() => {
                  const btn = document.elementFromPoint(${x}, ${y})?.closest('button.generate-icon-button');
                  const editor = btn?.closest('flow-base-prompt-box')?.querySelector('.ProseMirror[contenteditable="true"]');
                  const readback = String(editor?.textContent || '').normalize('NFC').replace(/\\s+/g, '');
                  const ok = Boolean(readback && readback === ${JSON.stringify(input.renderedPrompt.normalize('NFC').replace(/\s+/g, ''))} &&
                    btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true' &&
                    btn.closest('flow-base-prompt-box') && !location.pathname.includes('/edit/') &&
                    location.href.split(/[?#]/)[0] === ${JSON.stringify(expectedRootUrl)});
                  if (!ok || !btn) return false;
                  const prev = window.__fvsSubmitClickProbe;
                  if (prev && typeof prev.cleanup === 'function') {
                    try { prev.cleanup(); } catch {}
                  }
                  const state = { clicked: false, pointerDown: false, cleanup: null };
                  const onDown = (e) => { if (e.isTrusted) state.pointerDown = true; };
                  const onClick = (e) => { if (e.isTrusted) state.clicked = true; };
                  btn.addEventListener('pointerdown', onDown, { capture: true });
                  btn.addEventListener('click', onClick, { capture: true });
                  state.cleanup = () => {
                    btn.removeEventListener('pointerdown', onDown, { capture: true });
                    btn.removeEventListener('click', onClick, { capture: true });
                  };
                  window.__fvsSubmitClickProbe = state;
                  return true;
                })()`,
                { timeoutMs: 3000 },
              );
              if (!hit || input.signal?.aborted) throw new Error('点击前生成按钮已移位或不可用');
              input.signal?.throwIfAborted();
              pressed = true;
            },
            afterRelease: async (s) => {
              const probe = await s
                .evaluate<
                  boolean | {
                    probeInstalled?: boolean;
                    clicked?: boolean;
                    pointerDown?: boolean;
                    navigatedToEdit?: boolean;
                  }
                >(
                  `(() => {
                    const p = window.__fvsSubmitClickProbe;
                    if (!p) return { probeInstalled: false };
                    if (typeof p.cleanup === 'function') {
                      try { p.cleanup(); } catch {}
                    }
                    delete window.__fvsSubmitClickProbe;
                    return {
                      probeInstalled: true,
                      clicked: Boolean(p.clicked),
                      pointerDown: Boolean(p.pointerDown),
                      navigatedToEdit: location.pathname.includes('/edit/'),
                    };
                  })()`,
                  { timeoutMs: 3000 },
                )
                .catch(() => null);
              // A missing DOM event can also mean the button was replaced. Verify instead of clicking twice.
              if (
                probe &&
                typeof probe === 'object' &&
                probe.probeInstalled === true &&
                probe.navigatedToEdit &&
                !probe.clicked &&
                !probe.pointerDown
              ) {
                pressed = false;
                await session.evaluate('history.back()', { timeoutMs: 3000 }).catch(() => undefined);
                missError = '点击提交时视口发生位移并误触视频卡片，已自动返回项目页等待重试';
              }
            },
          });
        });

        if (!pressed) {
          submitRes = {
            ...prepared,
            ok: false,
            submitNotAccepted: true,
            submitUncertain: false,
            error: missError ?? '点击前生成按钮已移位或不可用',
          };
        } else {
          const verified = await handle.call<FlowSubmitResult>(
            'verifySubmitOutcome',
            {
              waitMs: 10000,
              allowRetry: false, // Older bridges must also stop after one press.
              requireZeroCredits,
            },
            { timeoutMs: 25_000, signal: input.signal },
          );
          submitRes = { ...prepared, ...verified, ok: verified?.ok === true, submitConfirmed: verified?.submitConfirmed };
        }
      } catch (err) {
        submitRes = { ...prepared, ok: false, submitNotAccepted: true, error: String(err) };
      }
    }
  }

  if (submitRes?.guardBlocked) {
    const guardCode =
      submitRes.guardCode ??
      (requireZeroCredits ? 'FLOW_ZERO_CREDIT_GUARD_BLOCKED' : 'FLOW_MODEL_LOCK_MISMATCH');
    const guardMsg =
      submitRes.error ?? '提交前 0 分硬闸门拦截：模型与积分复核未通过，已中止提交（0 扣分）';
    return {
      ok: false,
      failureResult: {
        ok: false,
        email,
        creditsBefore,
        creditsAfter: creditsBefore,
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: null,
        actualModelId: effectiveSelectedModelId,
        appliedDurationSec,
        alreadySubmitted: false,
        assignedClientId: input.clientId,
        assignedTabId: activeTabId,
        submittedAt: null,
        assetSignature: null,
        errorCode: guardCode,
        failoverCode: 'model_lock_blocked',
        diagnosticMessage: buildFlowErrorDiagnostic(guardCode, guardMsg),
        error: guardMsg,
        tempTabId: openedTempTabId,
      },
    };
  }

  if (submitRes?.submitNotAccepted || (submitRes?.ok && !submitRes.submitConfirmed) ||
      (pressed && !submitRes?.ok && !submitRes?.insufficientCredits)) {
    const uncertain = pressed || Boolean(submitRes?.submitUncertain);
    if (uncertain) {
      input.onBaselineObserved?.({ email, pageUrl: currentPageUrl, tokens: submitRes.baselineTokens ?? [] });
    }
    const notAcceptedMsg =
      submitRes.error ?? 'Flow 未返回有效的生成确认';
    const resolvedFailoverCode = submitRes.verificationRequired
      ? 'unusual_activity'
      : submitRes.failoverCode;
    const resolvedErrorCode = submitRes.verificationRequired
      ? 'VERIFICATION_REQUIRED'
      : (submitRes.errorCode ?? 'FLOW_SUBMIT_NOT_ACCEPTED');
    return {
      ok: false,
      failureResult: {
        ok: false,
        email,
        creditsBefore,
        creditsAfter: uncertain ? null : creditsBefore,
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: null,
        actualModelId: effectiveSelectedModelId,
        appliedDurationSec,
        alreadySubmitted: uncertain,
        assignedClientId: input.clientId,
        assignedTabId: activeTabId,
        submittedAt: uncertain ? Date.now() : null,
        assetSignature,
        errorCode: resolvedErrorCode,
        failoverCode: resolvedFailoverCode,
        diagnosticMessage: submitRes.verificationRequired
          ? notAcceptedMsg
          : buildFlowErrorDiagnostic(resolvedErrorCode, notAcceptedMsg),
        error: notAcceptedMsg,
        tempTabId: openedTempTabId,
      },
    };
  }

  if (submitRes?.insufficientCredits) {
    return {
      ok: false,
      failureResult: {
        ok: false,
        email,
        creditsBefore,
        creditsAfter: requireZeroCredits ? creditsBefore : (creditsAfter ?? 0),
        mediaId: null,
        downloadUrl: null,
        downloadedFilePath: null,
        actualModelId: effectiveSelectedModelId,
        failoverCode: 'credits_exhausted',
        error: submitRes.error ?? 'Google Flow 点数不足警告',
        tempTabId: openedTempTabId,
      },
    };
  }

  if (!submitRes?.ok) {
    throw new Error(submitRes?.error ?? 'Failed to submit Flow generation');
  }

  const submittedAt = Date.now();
  if (submitRes.url) currentPageUrl = submitRes.url;

  const observedTokens = [...(submitRes.baselineTokens ?? [])];
  const baselineVideoTileCount =
    typeof submitRes.baselineVideoTileCount === 'number' &&
    Number.isFinite(submitRes.baselineVideoTileCount)
      ? submitRes.baselineVideoTileCount
      : undefined;
  const baselineContainerCount =
    typeof submitRes.baselineContainerCount === 'number' &&
    Number.isFinite(submitRes.baselineContainerCount)
      ? submitRes.baselineContainerCount
      : undefined;
  for (const tok of observedTokens) {
    baselineIds.add(tok);
    const key = normalizeFlowMediaUrlKey(tok);
    if (key) baselineIds.add(key);
  }

  input.onBaselineObserved?.({
    email,
    pageUrl: currentPageUrl,
    tokens: observedTokens,
  });
  input.onSubmitted?.({
    email,
    pageUrl: currentPageUrl,
    mediaId: null,
  });
  input.onSubmissionTelemetry?.({
    email,
    pageUrl: currentPageUrl,
    assignedClientId: input.clientId,
    assignedTabId: activeTabId,
    submittedAt,
    assetSignature,
  });

  return {
    ok: true,
    submittedAt,
    currentPageUrl,
    baselineIds,
    baselineVideoTileCount,
    baselineContainerCount,
    baselineErrorTileCount: submitRes.baselineErrorTileCount ?? 0,
    baselineErrorSignatures: Array.isArray(submitRes.baselineErrorSignatures)
      ? submitRes.baselineErrorSignatures
      : undefined,
    baselineErrorTexts: Array.isArray(submitRes.baselineErrorTexts)
      ? submitRes.baselineErrorTexts
      : undefined,
    baselineAlertTexts: Array.isArray(submitRes.baselineAlertTexts)
      ? submitRes.baselineAlertTexts
      : undefined,
  };
}
