import type { ReloadBrowserTabRequest } from '../../shared/api-contract';
import type { PlatformId } from '../../shared/platform-models';
import type {
  BrowserServiceErrorCode,
  BrowserWorkerState,
  ProjectStatus,
  SegmentStatus,
  VideoSegment,
} from '../../shared/types';

/**
 * Format duration in milliseconds to crisp studio timecode `MM:SS.d` or `HH:MM:SS.d`.
 */
export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return '--:--';
  }
  const totalSec = ms / 1000;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = Math.floor(totalSec % 60);
  const tenths = Math.floor((ms % 1000) / 100);
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}.${tenths}`;
  }
  return `${mm}:${ss}.${tenths}`;
}

/**
 * Format duration in whole seconds cleanly (`~32s` or `1m 12s`).
 */
export function formatApproxSec(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
    return '0s';
  }
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem === 0 ? `${m}m` : `${m}m ${rem}s`;
}

/**
 * Format integer numbers with thousand separators for credits / counts.
 */
export function formatCredits(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '--';
  }
  return Math.round(value).toLocaleString('en-US');
}

/**
 * Format file sizes in human-readable units.
 */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Format remaining cooldown duration cleanly (`11m 20s` or `45s`).
 */
export function formatCooldownRemaining(cooldownUntil: number | null, nowMs = Date.now()): string {
  if (!cooldownUntil || cooldownUntil <= nowMs) return '即将恢复';
  const diffSec = Math.ceil((cooldownUntil - nowMs) / 1000);
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

const COOLDOWN_REASON_LABELS: Readonly<Record<string, string>> = {
  quota_recheck: '配额待复检',
  access_denied: '缺少使用权限',
  vids_daily_limit: 'Vids今日已满',
  vids_quota_exceeded: 'Vids限流/配额满',
  rate_limit_429: '请求过频(429)',
  rate_limited: '请求过频(429)',
  quota_exceeded: '配额已满',
  auth_expired: '登录失效',
  unusual_activity: '需安全验证',
  account_restricted: '需安全验证',
  duration_clamped: '时长受限',
  model_lock_blocked: '模型锁拦截',
  transient_retry_failover: '临时重试冷却',
};

/**
 * Translate a backend cooldown reason code into a concise Chinese label.
 */
export function formatCooldownReasonLabel(reason: string | null | undefined): string {
  const trimmed = typeof reason === 'string' ? reason.trim() : '';
  if (!trimmed) return '';
  return COOLDOWN_REASON_LABELS[trimmed.toLowerCase()] ?? trimmed;
}

/**
 * Map a browser service error code (plus optional message/cooldownReason) to a crisp compact badge label.
 */
export function getCompactServiceErrorLabel(
  code: BrowserServiceErrorCode | null | undefined,
  message?: string | null,
  cooldownReason?: string | null,
): string {
  switch (code) {
    case 'LOGIN_REQUIRED':
      return '未登录';
    case 'VERIFICATION_REQUIRED':
      return '需验证';
    case 'ACCESS_DENIED':
      return '无权限';
    case 'RATE_LIMITED':
      return '限流';
    case 'QUOTA_FULL': {
      const normalizedReason = (cooldownReason ?? '').trim().toLowerCase();
      const text = `${normalizedReason} ${message ?? ''}`;
      if (/本月配额|monthly/i.test(text)) return '本月已满';
      if (/本周配额|weekly/i.test(text)) return '本周已满';
      if (/小时配额|hourly/i.test(text)) return '小时限额';
      if (
        normalizedReason === 'vids_daily_limit' ||
        /daily[_\s-]?(?:limit|quota)|try\s+again\s+tomorrow|今日配额|触发日配额上限|今日生成已满|已达今日上限|已達今日上限|已达每日上限/i.test(
          text,
        )
      ) {
        return '今日已满';
      }
      if (
        normalizedReason === 'rate_limit_429' ||
        normalizedReason === 'rate_limited' ||
        /429|过于频繁|过频|限流|rate[_\s-]?limit/i.test(text)
      ) {
        return '限流';
      }
      return '限额';
    }
    case 'TAB_CLOSED':
      return '标签已关';
    case 'BROWSER_OFFLINE':
      return '离线';
    case 'WORKER_TIMEOUT':
      return '超时';
    case 'CAPABILITY_MISSING':
      return '旧扩展';
    case 'TRANSPORT_ERROR':
      return '断开';
    case 'UNVERIFIED':
      return '待检';
    default:
      return '异常';
  }
}

/**
 * Return true when a browser has any active error, cooldown, or outdated extension needing user attention.
 */
export function doesBrowserNeedAttention(
  worker: BrowserWorkerState,
  nowMs = Date.now(),
): boolean {
  return (
    worker.services?.flow?.status === 'error' ||
    worker.services?.vids?.status === 'error' ||
    worker.visualState === 'cooldown' ||
    (worker.cooldownUntil ?? 0) > nowMs ||
    (worker.services?.flow?.cooldownUntil ?? 0) > nowMs ||
    (worker.services?.vids?.cooldownUntil ?? 0) > nowMs ||
    worker.extensionOutdated
  );
}

/**
 * Resolve the target service tab, cooldown-clear flag, and tooltip for a row's reload action.
 */
export function resolveReloadTabAction(
  worker: BrowserWorkerState,
  nowMs = Date.now(),
): {
  serviceId: PlatformId;
  request: ReloadBrowserTabRequest;
  isCooldown: boolean;
  buttonLabel: string;
  title: string;
} {
  const flowSvc = worker.services.flow;
  const vidsSvc = worker.services.vids;
  const flowInCooldown = (flowSvc.cooldownUntil ?? 0) > nowMs;
  const vidsInCooldown = (vidsSvc.cooldownUntil ?? 0) > nowMs;
  const flowDegraded = flowSvc.status === 'error' || flowInCooldown;
  const vidsDegraded = vidsSvc.status === 'error' || vidsInCooldown;
  const isCooldown =
    worker.visualState === 'cooldown' ||
    (worker.cooldownUntil ?? 0) > nowMs ||
    flowInCooldown ||
    vidsInCooldown;

  let serviceId: PlatformId;
  if (vidsDegraded && !flowDegraded) {
    serviceId = 'vids';
  } else if (flowDegraded && !vidsDegraded) {
    serviceId = 'flow';
  } else if (vidsDegraded && flowDegraded) {
    serviceId = worker.pageMode === 'vids' ? 'vids' : 'flow';
  } else if (flowSvc.tabId !== null || flowSvc.enabled) {
    serviceId = 'flow';
  } else if (vidsSvc.tabId !== null || vidsSvc.enabled) {
    serviceId = 'vids';
  } else {
    serviceId = worker.pageMode;
  }

  const targetLabel = serviceId === 'vids' ? 'Vids' : 'Flow';
  const target = worker.services[serviceId];
  if (target.errorCode === 'VERIFICATION_REQUIRED' || target.cooldownReason === 'unusual_activity' ||
      target.cooldownReason === 'account_restricted') {
    return {
      serviceId, request: { serviceId, clearCooldown: false, claimProjects: false },
      isCooldown, buttonLabel: '刷新复检',
      title: '请先在浏览器中处理验证。刷新复检保留冷却计时，不会重新提交任务',
    };
  }
  return {
    serviceId,
    request: isCooldown
      ? { serviceId, clearCooldown: true, claimProjects: true }
      : { serviceId, claimProjects: true },
    isCooldown,
    buttonLabel: isCooldown ? '刷新解冷' : '刷页',
    title: isCooldown
      ? `刷新 ${targetLabel} 标签页、自动认领成片并解除冷却`
      : `刷新 ${targetLabel} 标签页并自动认领成片`,
  };
}

/**
 * Shorten an email address for compact badges while keeping domain recognizable.
 */
export function formatShortEmail(email: string | null | undefined): string {
  if (!email) return '未分配';
  const at = email.indexOf('@');
  if (at <= 0) return email.slice(0, 18);
  const local = email.slice(0, at);
  return local.length > 14 ? `${local.slice(0, 12)}…` : local;
}

export function getProjectStatusMeta(status: ProjectStatus): {
  label: string;
  badgeClass: string;
} {
  switch (status) {
    case 'draft':
      return {
        label: '草稿',
        badgeClass: 'bg-slate-100 text-slate-600 border-slate-200',
      };
    case 'ready':
      return {
        label: '待运行',
        badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
      };
    case 'running':
      return {
        label: '跑图中',
        badgeClass: 'bg-blue-50 text-blue-700 border-blue-200',
      };
    case 'concatenating':
      return {
        label: '拼接中',
        badgeClass: 'bg-blue-50 text-blue-700 border-blue-200',
      };
    case 'aligning_subtitles':
      return {
        label: '对字幕中',
        badgeClass: 'bg-blue-50 text-blue-700 border-blue-200',
      };
    case 'done':
      return {
        label: '已完成',
        badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      };
    case 'partial_failed':
      return {
        label: '部分失败',
        badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
      };
    case 'failed':
      return {
        label: '已失败',
        badgeClass: 'bg-red-50 text-red-700 border-red-200',
      };
  }
}

export function getSegmentStatusMeta(
  status: SegmentStatus,
  options?: { isQueued?: boolean; isRetrying?: boolean; isTransitioning?: boolean },
): {
  label: string;
  badgeClass: string;
  barClass: string;
} {
  switch (status) {
    case 'pending':
      if (options?.isQueued === true) {
        if (options.isRetrying === true) {
          return {
            label: '重试等待',
            badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
            barClass: 'bg-amber-300',
          };
        }
        return {
          label: '排队中',
          badgeClass: 'bg-blue-50/70 text-blue-700 border-blue-200',
          barClass: 'bg-blue-200',
        };
      }
      if (options?.isTransitioning === true) {
        if (options.isRetrying === true) {
          return {
            label: '重试等待',
            badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
            barClass: 'bg-amber-300',
          };
        }
        return {
          label: '准备中',
          badgeClass: 'bg-blue-50 text-blue-700 border-blue-200',
          barClass: 'bg-blue-400',
        };
      }
      return {
        label: '待运行',
        badgeClass: 'bg-slate-50 text-slate-500 border-slate-200',
        barClass: 'bg-slate-200',
      };
    case 'claimed':
      return {
        label: '准备中',
        badgeClass: 'bg-blue-50 text-blue-700 border-blue-200',
        barClass: 'bg-blue-400',
      };
    case 'uploading':
      return {
        label: '传图中',
        badgeClass: 'bg-blue-50 text-blue-700 border-blue-200',
        barClass: 'bg-blue-500',
      };
    case 'submitting':
      return {
        label: '提交中',
        badgeClass: 'bg-blue-50 text-blue-700 border-blue-200',
        barClass: 'bg-blue-500',
      };
    case 'polling':
      return {
        label: '跑图中',
        badgeClass: 'bg-blue-50 text-blue-700 border-blue-200',
        barClass: 'bg-blue-600',
      };
    case 'downloading':
      return {
        label: '下载中',
        badgeClass: 'bg-blue-50 text-blue-700 border-blue-200',
        barClass: 'bg-blue-600',
      };
    case 'qc_checking':
      return {
        label: '质检中',
        badgeClass: 'bg-blue-50 text-blue-700 border-blue-200',
        barClass: 'bg-blue-600',
      };
    case 'ready':
      return {
        label: '已完成',
        badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
        barClass: 'bg-emerald-600',
      };
    case 'needs_check':
      return {
        label: '待复核',
        badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
        barClass: 'bg-amber-500',
      };
    case 'failed':
      return {
        label: '失败',
        badgeClass: 'bg-red-50 text-red-700 border-red-200',
        barClass: 'bg-red-500',
      };
  }
}

export interface SegmentBrowserBadgeInfo {
  label: string;
  title: string;
  online: boolean;
  clientId: string | null;
  focusTabId: number | null;
  badgeClass: string;
}

function formatBrowserProfileLabel(raw: string | null | undefined): string | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return null;
  return /^\d+$/.test(trimmed) ? `浏览器 ${trimmed}` : trimmed;
}

/**
 * Resolve friendly display label and optional tab-focus action for the browser
 * that is running or last ran a segment.
 */
export function resolveSegmentBrowserBadge(
  seg: Pick<
    VideoSegment,
    'assignedClientId' | 'assignedEmail' | 'assignedBrowserLabel' | 'assignedPlatform'
  >,
  browsers: ReadonlyArray<BrowserWorkerState>,
): SegmentBrowserBadgeInfo | null {
  const normalizedEmail = seg.assignedEmail?.trim().toLowerCase() ?? '';
  let matched = seg.assignedClientId
    ? browsers.find((b) => b.clientId === seg.assignedClientId)
    : undefined;
  if (!matched && normalizedEmail) {
    matched =
      browsers.find(
        (b) => b.online && b.email.trim().toLowerCase() === normalizedEmail,
      ) ??
      browsers.find((b) => b.email.trim().toLowerCase() === normalizedEmail);
  }

  const label =
    (matched?.alias && matched.alias.trim()) ||
    formatBrowserProfileLabel(matched?.browserProfileName) ||
    formatBrowserProfileLabel(seg.assignedBrowserLabel) ||
    (matched?.displayName && matched.displayName.trim()) ||
    (normalizedEmail ? formatShortEmail(matched?.email ?? seg.assignedEmail) : null) ||
    (seg.assignedClientId ? seg.assignedClientId.slice(0, 8) : null);

  if (!label) return null;

  const online = Boolean(matched && matched.online && matched.visualState !== 'offline');
  let focusTabId: number | null = null;
  if (online && matched) {
    if (seg.assignedPlatform === 'vids') {
      focusTabId = matched.services.vids.tabId ?? matched.tabId;
    } else if (seg.assignedPlatform === 'flow') {
      focusTabId = matched.services.flow.tabId ?? matched.tabId;
    } else {
      focusTabId =
        matched.tabId ??
        matched.services.flow.tabId ??
        matched.services.vids.tabId ??
        null;
    }
  }

  const emailDisplay = matched?.email || seg.assignedEmail || '';
  const clientId = matched?.clientId ?? seg.assignedClientId ?? null;
  const titleParts = [label];
  if (emailDisplay && emailDisplay !== 'unknown@local') {
    titleParts.push(emailDisplay);
  }
  if (clientId) {
    titleParts.push(`ID ${clientId.slice(0, 8)}`);
  }
  titleParts.push(
    online
      ? focusTabId !== null
        ? '在线 · 点击跳转到该浏览器标签页'
        : '在线'
      : '历史执行记录 · 该浏览器当前离线',
  );

  return {
    label,
    title: titleParts.join(' · '),
    online,
    clientId,
    focusTabId,
    badgeClass: online
      ? focusTabId !== null
        ? 'border-sky-200 bg-sky-50 text-sky-700 hover:border-sky-300 hover:bg-sky-100'
        : 'border-sky-200 bg-sky-50 text-sky-700'
      : 'border-slate-200 bg-slate-100 text-slate-600',
  };
}
