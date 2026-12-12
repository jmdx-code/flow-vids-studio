import type { FailoverCode } from '../flow-driver.js';

export const VIDS_MIN_DURATION_SEC = 3;
export const VIDS_MAX_DURATION_SEC = 10;
export const VIDS_DEFAULT_DURATION_SEC = 8;

export type VidsQuotaKind = 'daily' | 'hourly' | 'rate_limit';

export interface VidsQuotaParseResult {
  isQuotaExceeded: boolean;
  isPolicyViolation: boolean;
  isAuthExpired: boolean;
  isDailyLimit?: boolean;
  quotaKind?: VidsQuotaKind;
  failoverCode?: FailoverCode;
  reason?: string;
}

export interface VidsHttpErrorClassification {
  failoverCode: FailoverCode;
  retryable: boolean;
  reason: string;
}

const VIDS_DAILY_LIMIT_RE =
  /(?:vids[_\s-]?daily[_\s-]?limit|(?:daily|monthly|weekly)[_\s-]?(?:limit|quota)|reached\s+(?:the|your).*(?:daily|monthly|weekly|generation|video)?\s*limit|try\s+again\s+tomorrow|已达今日上限|已達今日上限|今日生成已满|今日生成已滿|已达每日上限|已達每日上限|已达本月上限|已達本月上限|今日配额|今日配額|本月配额|本月配額)/i;

const VIDS_HOURLY_OR_GENERAL_QUOTA_RE =
  /(?:hourly\s+limit|quota\s+(?:exceeded|reached|limit|exhausted)|limit\s+reached|generation\s+limit|video\s+limit|try\s+again\s+in\s+\d+|resource_exhausted|达到.*上限|達到.*上限|配额.*用尽|配額.*用盡|配额已满|配額已滿|生成次数.*上限|生成次數已達上限|次數已達上限)/i;

const VIDS_RATE_LIMIT_RE =
  /(?:\b429\b|too\s+many\s+(?:videos|requests|generations)|rate[_\s-]?limit|請求過於頻繁|请求过于频繁)/i;

/**
 * Clamp any requested clip duration into Google Vids' supported 3..10 second slider range.
 */
export function clampVidsDurationSec(requestedSec: number): number {
  if (typeof requestedSec !== 'number' || !Number.isFinite(requestedSec)) {
    return VIDS_DEFAULT_DURATION_SEC;
  }
  return Math.min(VIDS_MAX_DURATION_SEC, Math.max(VIDS_MIN_DURATION_SEC, Math.round(requestedSec)));
}

/**
 * Parse Google Vids banner, toast, or failed-thumbnail error text to classify
 * daily/hourly quota exhaustion, transient rate limits, policy violations, and expired auth sessions.
 */
export function parseVidsQuotaMessage(rawText: string): VidsQuotaParseResult {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return {
      isQuotaExceeded: false,
      isPolicyViolation: false,
      isAuthExpired: false,
    };
  }

  const trimmed = rawText.replace(/\s+/g, ' ').trim();
  const isDailyLimit = VIDS_DAILY_LIMIT_RE.test(trimmed);
  const isGeneralQuota = VIDS_HOURLY_OR_GENERAL_QUOTA_RE.test(trimmed);
  const isRateLimit = VIDS_RATE_LIMIT_RE.test(trimmed);

  if (isDailyLimit || isGeneralQuota || isRateLimit) {
    const quotaKind: VidsQuotaKind = isDailyLimit
      ? 'daily'
      : isGeneralQuota
        ? 'hourly'
        : 'rate_limit';
    return {
      isQuotaExceeded: true,
      isPolicyViolation: false,
      isAuthExpired: false,
      isDailyLimit,
      quotaKind,
      failoverCode: 'vids_quota_exceeded',
      reason: trimmed,
    };
  }

  const isPolicyViolation =
    /(?:policy\s+violation|violat(?:es|ed)\s+.*polic|cannot\s+generate|unsafe\s+content|prohibited|blocked\s+by\s+safety|违反.*政策|違反.*政策|不符合.*政策|无法生成.*内容)/i.test(
      trimmed,
    );
  if (isPolicyViolation) {
    return {
      isQuotaExceeded: false,
      isPolicyViolation: true,
      isAuthExpired: false,
      failoverCode: 'policy_violation',
      reason: trimmed,
    };
  }

  const isAuthExpired =
    /(?:sign\s+in\s+again|session\s+expired|not\s+signed\s+in|authentication\s+required|登录已过期|登入已過期|请重新登录)/i.test(
      trimmed,
    );
  if (isAuthExpired) {
    return {
      isQuotaExceeded: false,
      isPolicyViolation: false,
      isAuthExpired: true,
      failoverCode: 'auth_expired',
      reason: trimmed,
    };
  }

  return {
    isQuotaExceeded: false,
    isPolicyViolation: false,
    isAuthExpired: false,
  };
}

/**
 * Classify CDP Network HTTP errors on Google Vids endpoints cleanly.
 */
export function classifyVidsHttpError(
  status: number,
  bodyText = '',
): VidsHttpErrorClassification | null {
  if (status === 429) {
    const parsed = bodyText ? parseVidsQuotaMessage(bodyText) : null;
    if (parsed?.isDailyLimit) {
      return {
        failoverCode: 'vids_quota_exceeded',
        retryable: false,
        reason: `vids_daily_limit: ${parsed.reason ?? 'Google Vids daily limit exceeded (HTTP 429)'}`,
      };
    }
    return {
      failoverCode: 'vids_quota_exceeded',
      retryable: false,
      reason: 'Google Vids rate limit exceeded (HTTP 429)',
    };
  }
  if (status === 401) {
    return {
      failoverCode: 'auth_expired',
      retryable: false,
      reason: 'Google Vids session unauthorized (HTTP 401)',
    };
  }
  if (status === 403) {
    const parsed = parseVidsQuotaMessage(bodyText);
    if (parsed.failoverCode) {
      return {
        failoverCode: parsed.failoverCode,
        retryable: false,
        reason: `Google Vids HTTP 403: ${parsed.reason ?? parsed.failoverCode}`,
      };
    }
    return {
      failoverCode: 'auth_expired',
      retryable: false,
      reason: 'Google Vids permission denied (HTTP 403)',
    };
  }
  if (status >= 500 && status <= 599) {
    return {
      failoverCode: 'server_error',
      retryable: true,
      reason: `Google Vids upstream server error (HTTP ${status})`,
    };
  }
  if (status >= 200 && status < 300 && bodyText) {
    const parsed = parseVidsQuotaMessage(bodyText);
    if (parsed.failoverCode) {
      return {
        failoverCode: parsed.failoverCode,
        retryable: false,
        reason: parsed.reason ?? `Google Vids error (${parsed.failoverCode})`,
      };
    }
  }
  return null;
}

export function isVidsNetworkUrl(url: string): boolean {
  return /docs\.google\.com\/videos|videogen|batchexecute|generativelanguage|googleapis\.com/i.test(
    url,
  );
}

export function mapVidsWorkerPollFailure(input: {
  errorCode?: string;
  failoverCode?: string;
  quotaKind?: string;
  httpStatus?: number;
  errorText?: string | null;
}): {
  failoverCode?: FailoverCode;
  quotaKind?: VidsQuotaKind;
  httpStatus?: number;
  errorCode: string;
  reason: string;
} {
  const errText = (input.errorText ?? '').trim() || 'Google Vids generation failed';
  const httpStatus = typeof input.httpStatus === 'number' ? input.httpStatus : undefined;
  const parsedQuota = parseVidsQuotaMessage(errText);
  const isDailyQuota =
    input.quotaKind === 'daily' ||
    input.errorCode === 'DAILY_LIMIT' ||
    Boolean(parsedQuota.isDailyLimit);

  // Preserve explicit transient rate-limit distinction emitted by studio--vids when no daily quota text exists.
  if (
    input.failoverCode === 'rate_limited' &&
    input.errorCode === 'RATE_LIMITED' &&
    !isDailyQuota
  ) {
    return {
      failoverCode: 'rate_limited',
      quotaKind: 'rate_limit',
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      errorCode: 'RATE_LIMITED',
      reason: errText,
    };
  }

  if (httpStatus !== undefined) {
    const httpErr = classifyVidsHttpError(httpStatus, errText);
    if (httpErr) {
      const resolvedQuotaKind: VidsQuotaKind | undefined = isDailyQuota
        ? 'daily'
        : input.errorCode === 'RATE_LIMITED' || httpStatus === 429
          ? 'rate_limit'
          : parsedQuota.quotaKind;
      return {
        failoverCode: httpErr.failoverCode,
        ...(resolvedQuotaKind ? { quotaKind: resolvedQuotaKind } : {}),
        httpStatus,
        errorCode: input.errorCode || `HTTP_${httpStatus}`,
        reason:
          isDailyQuota && !VIDS_DAILY_LIMIT_RE.test(httpErr.reason)
            ? `vids_daily_limit: ${httpErr.reason || errText}`
            : httpErr.reason || errText,
      };
    }
  }

  if (parsedQuota.failoverCode) {
    return {
      failoverCode: parsedQuota.failoverCode,
      ...(parsedQuota.quotaKind ? { quotaKind: parsedQuota.quotaKind } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      errorCode: input.errorCode || parsedQuota.failoverCode.toUpperCase(),
      reason: parsedQuota.reason ?? errText,
    };
  }

  switch (input.errorCode) {
    case 'QUOTA_FULL':
    case 'DAILY_LIMIT':
      return {
        failoverCode: 'vids_quota_exceeded',
        quotaKind: isDailyQuota ? 'daily' : 'hourly',
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        errorCode: input.errorCode,
        reason:
          isDailyQuota && !VIDS_DAILY_LIMIT_RE.test(errText)
            ? `vids_daily_limit: ${errText}`
            : errText,
      };
    case 'RATE_LIMITED':
      return {
        failoverCode: 'vids_quota_exceeded',
        quotaKind: 'rate_limit',
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        errorCode: input.errorCode,
        reason: errText,
      };
    case 'LOGIN_REQUIRED':
      return {
        failoverCode: 'auth_expired',
        httpStatus: httpStatus ?? 401,
        errorCode: input.errorCode,
        reason: errText,
      };
    case 'VERIFICATION_REQUIRED':
      return {
        failoverCode: 'unusual_activity',
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        errorCode: input.errorCode,
        reason: errText,
      };
    case 'POLICY_VIOLATION':
      return {
        failoverCode: 'policy_violation',
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        errorCode: input.errorCode,
        reason: errText,
      };
    case 'SERVER_ERROR':
      return {
        failoverCode: 'server_error',
        httpStatus: httpStatus ?? 500,
        errorCode: input.errorCode,
        reason: errText,
      };
    default:
      break;
  }

  const rawFo = input.failoverCode;
  let failoverCode: FailoverCode | undefined;
  if (rawFo === 'rate_limited') {
    failoverCode = 'rate_limited';
  } else if (rawFo === 'vids_quota_exceeded') {
    failoverCode = 'vids_quota_exceeded';
  } else if (
    rawFo === 'auth_expired' ||
    rawFo === 'policy_violation' ||
    rawFo === 'unusual_activity' ||
    rawFo === 'server_error' ||
    rawFo === 'browser_disconnected'
  ) {
    failoverCode = rawFo;
  }

  return {
    ...(failoverCode ? { failoverCode } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    errorCode: input.errorCode || 'VIDS_GENERATION_FAILED',
    reason: errText,
  };
}
