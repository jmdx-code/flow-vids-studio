import { ACCESS_DENIED_RE, AUTH_ERROR_RE, GATE_ERROR_RE, VIDS_DAILY_LIMIT_RE, generationLimitKind } from '../../../shared/browser-prompts.js';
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
  if (GATE_ERROR_RE.test(trimmed) || AUTH_ERROR_RE.test(trimmed) || ACCESS_DENIED_RE.test(trimmed)) {
    const verification = GATE_ERROR_RE.test(trimmed);
    const denied = !verification && ACCESS_DENIED_RE.test(trimmed);
    return { isQuotaExceeded: false, isPolicyViolation: false, isAuthExpired: !verification && !denied,
      failoverCode: verification ? 'unusual_activity' : denied ? 'access_denied' : 'auth_expired', reason: trimmed };
  }
  const quotaKind = generationLimitKind(trimmed);
  if (quotaKind) {
    const isDailyLimit = quotaKind === 'daily';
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
    if (parsed?.failoverCode === 'unusual_activity' || parsed?.failoverCode === 'access_denied' || parsed?.failoverCode === 'auth_expired') {
      return { failoverCode: parsed.failoverCode, retryable: false, reason: parsed.reason ?? parsed.failoverCode };
    }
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
  try {
    const target = new URL(url);
    return target.protocol === 'https:' &&
      /^(?:docs\.google\.com|(?:[a-z0-9-]+\.)*googleapis\.com)$/i.test(target.hostname) &&
      /videogen|generatevideo|generate[_-]video|video:generate|predictlongrunning/i.test(target.pathname);
  } catch {
    return false;
  }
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

  // A verification wall or expired login takes precedence over secondary HTTP/quota text.
  if (input.errorCode === 'VERIFICATION_REQUIRED' || input.failoverCode === 'unusual_activity' ||
      GATE_ERROR_RE.test(errText)) {
    return { errorCode: 'VERIFICATION_REQUIRED', failoverCode: 'unusual_activity', reason: errText, httpStatus };
  }
  // A legacy worker can send LOGIN_REQUIRED with the generic HTTP label "Forbidden".
  const explicitLogin = input.errorCode === 'LOGIN_REQUIRED' || input.failoverCode === 'auth_expired';
  if (input.errorCode === 'ACCESS_DENIED' || input.failoverCode === 'access_denied' ||
      (!explicitLogin && ACCESS_DENIED_RE.test(errText))) {
    return { errorCode: 'ACCESS_DENIED', failoverCode: 'access_denied', reason: errText, httpStatus: httpStatus ?? 403 };
  }
  if (explicitLogin || AUTH_ERROR_RE.test(errText)) {
    return { errorCode: 'LOGIN_REQUIRED', failoverCode: 'auth_expired', reason: errText, httpStatus: httpStatus ?? 401 };
  }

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
        failoverCode: 'vids_quota_exceeded', quotaKind: 'rate_limit',
        httpStatus: httpStatus ?? 429, errorCode: input.errorCode, reason: errText,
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
