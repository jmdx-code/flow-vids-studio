import { createHash } from 'node:crypto';
import { classifyAutomationFailure } from '../../../domain/scheduler-rules.js';
import {
  isFlowModelLabelMatch,
  type FlowModelId,
  type ModelId,
} from '../../../shared/platform-models.js';
import type { FailoverCode } from '../driver-contract.js';

export interface FlowReadyVideo {
  mediaId: string;
  urlMediaId: string;
  url: string;
  promptMatched?: boolean;
}

export interface FlowHttpErrorClassification {
  failoverCode: FailoverCode;
  retryable: boolean;
  reason: string;
}

const MAX_REASONABLE_CREDITS = 10_000_000;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isFlowModelId(modelId: ModelId): modelId is FlowModelId {
  return modelId !== 'vids_default';
}

export function matchFlowModelOption(
  modelId: FlowModelId,
  candidateLabel: string,
  displayName?: string,
): boolean {
  return isFlowModelLabelMatch(modelId, candidateLabel, displayName);
}

/**
 * Parse Flow credit balance text from `span.credits-count`, `a.credits-link`, or `flow-account-panel`.
 * Supports comma-formatted numbers and multilingual labels ("1,250 credits", "剩余点数: 120", "50 點", "0").
 */
export function parseFlowCreditText(rawText: string, requireKeyword = false): number | null {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.replace(/\s+/g, ' ').trim();
  if (!trimmed) return null;

  const hasKeyword =
    /(?:credits?|points?|(?:个|個)?(?:点数|點數|积分|積分)|\d\s*點|크레딧)/i.test(trimmed);
  if (requireKeyword && !hasKeyword) {
    return null;
  }

  // Reject negative numbers explicitly.
  if (/(?:^|[^\w])-\s*\d/.test(trimmed)) {
    return null;
  }

  const match = trimmed.match(/(\d{1,3}(?:,\d{3})+|\d+)/);
  if (!match || !match[1]) return null;
  const parsed = Number.parseInt(match[1].replace(/,/g, ''), 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed >= MAX_REASONABLE_CREDITS) {
    return null;
  }
  return parsed;
}

/**
 * Normalize a Flow media or thumbnail URL into a stable cross-variant key so
 * thumbnail `<img>` (`=s512`) and hover-mounted `<video>` (`=mm,22,15`) map to the same key.
 */
export function normalizeFlowMediaUrlKey(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const host = parsed.hostname.toLowerCase();
    // Vids serves unrelated clips from one endpoint. Never persist its signed
    // query or treat a legacy bare /download key as a media identifier.
    if (host === 'contribution-rt.usercontent.google.com' && /^\/download\/?$/.test(parsed.pathname)) {
      return parsed.search
        ? 'vids:' + createHash('sha256').update(parsed.search).digest('hex')
        : null;
    }
    const isFlowOrLabsHost =
      host === 'flow.google.com' ||
      host.endsWith('.flow.google.com') ||
      host === 'labs.google' ||
      host.endsWith('.labs.google') ||
      host === 'googleusercontent.com' ||
      host.endsWith('.googleusercontent.com');
    if (isFlowOrLabsHost && /(?:^|\/)asb\//.test(parsed.pathname)) {
      const m = /(?:^|\/)asb\/([^=/]+)/.exec(parsed.pathname);
      if (m && m[1]) return `asb:${m[1]}`;
    }
    if (host === 'flow-content.google') {
      const m = /^\/video\/([a-zA-Z0-9_-]+)/i.exec(parsed.pathname);
      if (m && m[1]) return `video:${m[1]}`;
    }
    if (host === 'storage.googleapis.com') {
      const m = /\/video\/([a-zA-Z0-9_-]+)/i.exec(parsed.pathname);
      if (m && m[1]) return `video:${m[1]}`;
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

export function extractUrlMediaId(readyUrl: string, fallbackMediaId: string): string {
  try {
    const parsed = new URL(readyUrl);
    const host = parsed.hostname.toLowerCase();
    const isAsbHost =
      host === 'flow.google.com' ||
      host.endsWith('.flow.google.com') ||
      host === 'labs.google' ||
      host.endsWith('.labs.google') ||
      host === 'googleusercontent.com' ||
      host.endsWith('.googleusercontent.com');
    if (isAsbHost && /(?:^|\/)asb\//.test(parsed.pathname)) {
      const m = /(?:^|\/)asb\/([a-zA-Z0-9_-]+)/.exec(parsed.pathname);
      if (m && m[1]) return m[1];
    }
  } catch {
    // Fallback to original ID.
  }
  return fallbackMediaId;
}

/**
 * Classify Flow HTTP status codes and response bodies into actionable failover codes.
 */
export function classifyFlowHttpError(
  status: number,
  bodyText = '',
): FlowHttpErrorClassification | null {
  const lower = bodyText.toLowerCase();

  const hasCreditsExhaustedText =
    /insufficient[_\s-]*credits?|credits?[_\s-]*exhausted|out\s+of\s+credits|not\s+enough\s+credits|点数不足|點數不足|积分不足|積分不足/.test(
      lower,
    );
  const hasPolicyText =
    /policy[_\s-]*violation|safety[_\s-]*(?:filter|block|violation)|content[_\s-]*policy|violat(?:es|ed)\s+.*polic|prohibited\s+content|违反.*政策|違反.*政策/.test(
      lower,
    );
  const hasUnusualActivityText =
    /unusual\s+activity|suspicious\s+activity|异常活动|異常活動|不尋常的活動/.test(lower);

  if (status === 401) {
    return {
      failoverCode: 'auth_expired',
      retryable: false,
      reason: 'Flow session unauthorized (HTTP 401)',
    };
  }

  if (status === 429) {
    if (hasCreditsExhaustedText) {
      return {
        failoverCode: 'credits_exhausted',
        retryable: false,
        reason: 'Flow credits exhausted (HTTP 429)',
      };
    }
    return {
      failoverCode: 'rate_limited',
      retryable: true,
      reason: 'Flow rate limited (HTTP 429)',
    };
  }

  if (status === 403) {
    if (hasCreditsExhaustedText) {
      return {
        failoverCode: 'credits_exhausted',
        retryable: false,
        reason: 'Flow credits exhausted (HTTP 403)',
      };
    }
    if (hasUnusualActivityText) {
      return {
        failoverCode: 'unusual_activity',
        retryable: false,
        reason: 'Flow unusual activity detected (HTTP 403)',
      };
    }
    if (hasPolicyText) {
      return {
        failoverCode: 'policy_violation',
        retryable: false,
        reason: 'Flow content policy violation (HTTP 403)',
      };
    }
    return {
      failoverCode: 'auth_expired',
      retryable: false,
      reason: 'Flow permission denied / session expired (HTTP 403)',
    };
  }

  if (status >= 500 && status <= 599) {
    return {
      failoverCode: 'server_error',
      retryable: true,
      reason: `Flow upstream server error (HTTP ${status})`,
    };
  }

  // HTTP 200 wrapped business errors
  if (status >= 200 && status < 300 && bodyText) {
    if (hasCreditsExhaustedText) {
      return {
        failoverCode: 'credits_exhausted',
        retryable: false,
        reason: 'Flow credits exhausted in response',
      };
    }
    if (hasUnusualActivityText) {
      return {
        failoverCode: 'unusual_activity',
        retryable: false,
        reason: 'Flow unusual activity in response',
      };
    }
    if (hasPolicyText) {
      return {
        failoverCode: 'policy_violation',
        retryable: false,
        reason: 'Flow policy violation in response',
      };
    }
    if (/resource_exhausted/i.test(lower)) {
      return {
        failoverCode: 'rate_limited',
        retryable: true,
        reason: 'Flow RESOURCE_EXHAUSTED in response',
      };
    }
  }

  return null;
}

export function extractAppliedDurationFromSettings(res: {
  appliedDurationSec?: number | null;
  summaryText?: string;
} | null | undefined): number | null {
  if (!res) return null;
  if (typeof res.appliedDurationSec === 'number' && Number.isFinite(res.appliedDurationSec)) {
    return res.appliedDurationSec;
  }
  if (typeof res.summaryText === 'string' && res.summaryText.trim()) {
    const m = res.summaryText.match(/(?:^|[^\d])(\d{1,2})\s*(?:秒|s|sec|seconds)(?:$|[^a-z0-9])/i);
    if (m?.[1]) {
      const sec = Number.parseInt(m[1], 10);
      if (Number.isFinite(sec) && sec >= 3 && sec <= 15) return sec;
    }
  }
  return null;
}

export function deriveFlowAssetSignature(opts: {
  mediaId?: string | null;
  frameHint?: string | null;
}): string | null {
  if (opts.mediaId && opts.mediaId.trim()) {
    return `asset:${opts.mediaId.trim()}`;
  }
  if (opts.frameHint && opts.frameHint.trim()) {
    const stem = opts.frameHint
      .normalize('NFKC')
      .trim()
      .toLowerCase()
      .replace(/\.(?:png|jpe?g|webp|gif|bmp)$/i, '')
      .replace(/\s+/g, '_');
    if (stem) return `frame:${stem}`;
  }
  return null;
}

export function buildFlowErrorDiagnostic(errorCode: string | undefined, rawMessage: string): string {
  const cleanMsg = rawMessage && rawMessage !== 'unknown_error' ? rawMessage : '';
  if (errorCode === 'FLOW_ZERO_CREDIT_GUARD_BLOCKED' || errorCode === 'FLOW_MODEL_LOCK_MISMATCH') {
    return (
      cleanMsg ||
      (errorCode === 'FLOW_ZERO_CREDIT_GUARD_BLOCKED'
        ? '提交前 0 分硬闸门拦截：锁定无限刷模型不可用或预计扣分 > 0，已中止提交（0 扣分）并退回队列。'
        : '锁定模型校验未通过：页面当前选中模型与锁定模型不一致，已中止提交并退回队列。')
    );
  }
  if (errorCode === 'FLOW_DURATION_CLAMPED' && cleanMsg) {
    return `Flow 当前节点/模型限制了视频时长（${cleanMsg}），已自动释放任务以切换支持目标时长的节点或模型。`;
  }
  const classified = classifyAutomationFailure(errorCode || cleanMsg || 'FLOW_GENERATION_FAILED');
  if (classified.diagnosticMessage) {
    return classified.diagnosticMessage;
  }
  switch (errorCode) {
    case 'FLOW_SUBMIT_NOT_ACCEPTED':
      return 'Flow 没有返回明确的生成确认，请核查项目中的视频卡片。';
    case 'FLOW_DURATION_CLAMPED':
      return 'Flow 当前节点/模型限制了视频时长，已在提交前中止以避免截断扣分。';
    case 'FLOW_TILE_LOAD_FAILED':
      return 'Flow 视频卡片加载失败（临时渲染/网络异常），已核查页面状态并释放重试。';
    case 'FLOW_GENERATION_FAILED':
      return cleanMsg
        ? `Flow 视频生成异常：${cleanMsg}`
        : 'Flow 视频生成失败，已核查页面状态并释放重试。';
    case 'WORKER_TIMEOUT':
      return 'Flow 页面响应或生成超时，已完成页面卡片核查。';
    case 'TAB_CLOSED':
      return 'Flow 浏览器标签页意外关闭或重载中断，将重新获取健康标签页恢复。';
    case 'TRANSPORT_ERROR':
      return 'Flow 浏览器工作器通信短暂中断，已尝试恢复。';
    default:
      return cleanMsg || 'Flow 自动化执行异常（已捕获并分类，非未知错误）。';
  }
}
