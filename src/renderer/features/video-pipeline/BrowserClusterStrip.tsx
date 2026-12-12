import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Loader2,
  Lock,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Zap,
} from 'lucide-react';
import type { ReloadBrowserTabRequest } from '../../../shared/api-contract';
import {
  resolveEffectiveFlowModelPolicy,
  type FlowModelId,
  type PlatformId,
} from '../../../shared/platform-models';
import type {
  BrowserServiceState,
  BrowserWorkerState,
} from '../../../shared/types';
import {
  doesBrowserNeedAttention,
  formatCooldownReasonLabel,
  formatCooldownRemaining,
  formatCredits,
  getCompactServiceErrorLabel,
  resolveReloadTabAction,
} from '../../lib/format';

interface BrowserClusterStripProps {
  browsers: BrowserWorkerState[];
  pendingServiceKeys: Record<string, boolean>;
  totalAvailableCredits: number;
  flowPrimaryModelId?: FlowModelId;
  flowPrimaryModelLabel?: string;
  ultraLockUnlimitedFlowModel?: boolean;
  onToggleService: (
    clientId: string,
    serviceId: PlatformId,
    enabled: boolean,
  ) => Promise<void>;
  onRecheckService: (clientId: string, serviceId: PlatformId) => Promise<void>;
  onFocusTab: (clientId: string, tabId: number) => Promise<void>;
  onReloadTab?: (clientId: string, opts?: ReloadBrowserTabRequest) => Promise<void>;
  onEnableAllFlow: () => Promise<void>;
  onReloadExtensions: (clientIds?: string[]) => Promise<void>;
  onRefreshAllCredits: () => Promise<void>;
  onOpenPoolDrawer: () => void;
}

function resolveStripLabel(worker: BrowserWorkerState): string {
  if (worker.alias && worker.alias.trim()) return worker.alias.trim();
  if (worker.browserProfileName && worker.browserProfileName.trim()) {
    return worker.browserProfileName.trim();
  }
  if (worker.displayName && worker.displayName.trim()) return worker.displayName.trim();
  return `浏览器 #${worker.clientId.slice(0, 6)}`;
}

function resolveWorkerRowDotClass(worker: BrowserWorkerState, nowMs: number): string {
  if (worker.visualState === 'busy') return 'bg-blue-600 animate-pulse';
  if (worker.visualState === 'cooldown') return 'bg-amber-500';
  if (
    worker.services?.flow?.status === 'error' ||
    worker.services?.vids?.status === 'error'
  ) {
    return 'bg-rose-500';
  }
  if (
    (worker.cooldownUntil ?? 0) > nowMs ||
    (worker.services?.flow?.cooldownUntil ?? 0) > nowMs ||
    (worker.services?.vids?.cooldownUntil ?? 0) > nowMs
  ) {
    return 'bg-amber-500';
  }
  if (worker.visualState === 'depleted_silent') return 'bg-slate-400';
  return 'bg-emerald-500';
}

function renderCompactPill(params: {
  worker: BrowserWorkerState;
  labelName: string;
  serviceId: PlatformId;
  service: BrowserServiceState;
  nowMs: number;
  flowPrimaryModelId?: FlowModelId;
  ultraLockUnlimitedFlowModel?: boolean;
  isPending: boolean;
  onToggle: (clientId: string, serviceId: PlatformId, enabled: boolean) => Promise<void>;
  onRecheck: (clientId: string, serviceId: PlatformId) => Promise<void>;
  onFocus: (clientId: string, tabId: number) => Promise<void>;
}) {
  const {
    worker,
    labelName,
    serviceId,
    service,
    nowMs,
    flowPrimaryModelId,
    ultraLockUnlimitedFlowModel,
    isPending,
    onToggle,
    onRecheck,
    onFocus,
  } = params;
  const serviceName = serviceId === 'flow' ? 'Flow' : 'Vids';
  const effectiveStatus = isPending ? 'starting' : service.status;
  const isCooldownActive = (service.cooldownUntil ?? 0) > nowMs;
  const effectiveCooldownReason =
    service.cooldownReason ?? (isCooldownActive ? worker.cooldownReason : null);
  const reasonLabel = formatCooldownReasonLabel(effectiveCooldownReason);
  const cooldownText = isCooldownActive
    ? formatCooldownRemaining(service.cooldownUntil ?? null, nowMs)
    : '';
  const errorLabel =
    effectiveStatus === 'error'
      ? getCompactServiceErrorLabel(
          service.errorCode,
          service.message,
          effectiveCooldownReason,
        )
      : '';

  const dotClass =
    isPending || effectiveStatus === 'starting'
      ? 'bg-blue-500 animate-pulse'
      : effectiveStatus === 'error'
        ? service.errorCode === 'LOGIN_REQUIRED' ||
          service.errorCode === 'VERIFICATION_REQUIRED'
          ? 'bg-amber-500'
          : 'bg-rose-500'
        : isCooldownActive
          ? 'bg-amber-500'
          : effectiveStatus === 'ready'
            ? 'bg-emerald-500'
            : 'bg-slate-300';

  const pillClass =
    effectiveStatus === 'error'
      ? 'border-rose-200 bg-rose-50/75 text-rose-800'
      : isCooldownActive
        ? 'border-amber-200 bg-amber-50/75 text-amber-900'
        : effectiveStatus === 'ready' && service.enabled
          ? 'border-emerald-200 bg-emerald-50/75 text-emerald-900'
          : effectiveStatus === 'starting'
            ? 'border-blue-200 bg-blue-50/75 text-blue-800'
            : 'border-slate-200 bg-white text-slate-700';

  const effPolicy =
    serviceId === 'flow' && flowPrimaryModelId
      ? resolveEffectiveFlowModelPolicy({
          flowPrimaryModelId,
          flowFallbackModelId: null,
          ultraLockUnlimitedFlowModel: Boolean(ultraLockUnlimitedFlowModel),
          flowModelLock: worker.flowModelLock ?? null,
          planTier: service.planTier,
          probedModels: service.probedModels,
        })
      : null;

  const isLocked = Boolean(effPolicy?.locked);
  const isFallback =
    effectiveStatus === 'ready' &&
    !isCooldownActive &&
    serviceId === 'flow' &&
    !isLocked &&
    Boolean(service.activeModelId && flowPrimaryModelId && service.activeModelId !== flowPrimaryModelId);

  const pillTitle = [
    `${serviceName} 服务`,
    effectiveStatus === 'error'
      ? errorLabel
      : isCooldownActive
        ? '冷却中'
        : effectiveStatus === 'ready'
          ? '已就绪'
          : effectiveStatus === 'starting'
            ? '启动中'
            : '未启用',
    isCooldownActive ? `冷却剩余 ${cooldownText}` : '',
    reasonLabel ? `原因: ${reasonLabel}` : '',
    service.message ?? '',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="inline-flex items-center gap-1">
      <label
        title={pillTitle}
        className={`inline-flex h-6 cursor-pointer items-center gap-1.5 rounded border px-2 text-[11px] ${pillClass}`}
      >
        <input
          type="checkbox"
          aria-label={`${labelName} 启用 ${serviceName}`}
          checked={service.enabled}
          disabled={isPending}
          onChange={(e) => void onToggle(worker.clientId, serviceId, e.target.checked)}
          className="h-3 w-3 rounded border-slate-300 accent-blue-600"
        />
        {isPending || effectiveStatus === 'starting' ? (
          <Loader2 className="h-2.5 w-2.5 animate-spin text-blue-600" />
        ) : (
          <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
        )}
        <span className="font-medium">{serviceName}</span>
        {effectiveStatus === 'error' && (
          <span className="rounded bg-rose-100 px-1 text-[9.5px] font-semibold text-rose-800">
            {errorLabel}
          </span>
        )}
        {isCooldownActive && (
          <span className="font-mono-tabular rounded bg-amber-100 px-1 text-[9.5px] font-medium text-amber-800">
            {effectiveStatus === 'error'
              ? cooldownText
              : `冷却 ${cooldownText}${reasonLabel ? ` · ${reasonLabel}` : ''}`}
          </span>
        )}
        {effectiveStatus === 'ready' && serviceId === 'flow' && service.planTier && service.planTier !== 'unknown' && (
          <span
            className={`rounded px-1 text-[9.5px] font-semibold ${
              service.planTier === 'ultra'
                ? 'bg-purple-100 text-purple-800'
                : service.planTier === 'pro'
                  ? 'bg-blue-100 text-blue-800'
                  : 'bg-slate-200 text-slate-700'
            }`}
          >
            {service.planTier === 'ultra'
              ? 'Ultra'
              : service.planTier === 'pro'
                ? 'Pro'
                : service.planTier === 'plus'
                  ? 'Plus'
                  : 'Free'}
          </span>
        )}
        {isLocked && effectiveStatus === 'ready' && (
          <span className="inline-flex items-center gap-0.5 rounded bg-purple-100 px-1 text-[9.5px] font-semibold text-purple-800">
            <Lock className="h-2.5 w-2.5" />
            <span>{effPolicy?.lockSource === 'ultra_unlimited' ? 'Ultra锁' : '锁定'}</span>
          </span>
        )}
        {isFallback ? (
          <span className="rounded bg-amber-100 px-1 text-[9.5px] font-semibold text-amber-800">
            回落 · {service.activeModelLabel ?? service.activeModelId}
            {service.activeModelCost === 0 ? '(无限刷)' : ''}
          </span>
        ) : (
          effectiveStatus === 'ready' &&
          serviceId === 'flow' &&
          service.activeModelLabel && (
            <span className="font-mono-tabular text-[10px] text-slate-600">
              {service.activeModelLabel}
              {service.activeModelCost === 0 ? '(无限刷)' : ''}
            </span>
          )
        )}
        {effectiveStatus === 'ready' && serviceId === 'flow' && service.creditsBalance !== null && (
          <span
            className={`font-mono-tabular text-[10.5px] font-semibold ${
              isCooldownActive ? 'text-amber-800' : 'text-emerald-700'
            }`}
          >
            {formatCredits(service.creditsBalance)} 分
          </span>
        )}
      </label>

      {effectiveStatus === 'error' && (
        <>
          {service.tabId !== null && (
            <button
              type="button"
              onClick={() => void onFocus(worker.clientId, service.tabId!)}
              className="inline-flex h-5 items-center gap-0.5 rounded bg-amber-50 px-1.5 text-[10.5px] font-medium text-amber-800 hover:bg-amber-100"
            >
              <ExternalLink className="h-2.5 w-2.5" />
              <span>去处理</span>
            </button>
          )}
          <button
            type="button"
            disabled={isPending}
            onClick={() => void onRecheck(worker.clientId, serviceId)}
            className="text-[10.5px] font-medium text-rose-600 hover:underline disabled:opacity-50"
          >
            {serviceId === 'flow' && service.errorCode === 'VERIFICATION_REQUIRED' && service.tabId !== null ? '刷新复检' : '重试'}
          </button>
        </>
      )}
    </div>
  );
}

export function BrowserClusterStrip({
  browsers,
  pendingServiceKeys,
  totalAvailableCredits,
  flowPrimaryModelId,
  flowPrimaryModelLabel,
  ultraLockUnlimitedFlowModel,
  onToggleService,
  onRecheckService,
  onFocusTab,
  onReloadTab,
  onEnableAllFlow,
  onReloadExtensions,
  onRefreshAllCredits,
  onOpenPoolDrawer,
}: BrowserClusterStripProps) {
  const [expanded, setExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasUnexpiredCooldown = browsers.some(
    (b) =>
      (b.cooldownUntil ?? 0) > nowMs ||
      (b.services?.flow?.cooldownUntil ?? 0) > nowMs ||
      (b.services?.vids?.cooldownUntil ?? 0) > nowMs,
  );

  useEffect(() => {
    if (!expanded && !hasUnexpiredCooldown) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [expanded, hasUnexpiredCooldown]);

  const stats = useMemo(() => {
    const online = browsers
      .filter((b) => b.online && b.visualState !== 'offline')
      .sort((a, b) =>
        resolveStripLabel(a).localeCompare(resolveStripLabel(b), 'zh-CN', { numeric: true }),
      );
    let flowReady = 0;
    let vidsReady = 0;
    let attentionCount = 0;
    let autoOutdatedCount = 0;
    for (const b of online) {
      if (
        b.services?.flow?.status === 'ready' &&
        (b.services?.flow?.cooldownUntil ?? 0) <= nowMs
      ) {
        flowReady += 1;
      }
      if (
        b.services?.vids?.status === 'ready' &&
        (b.services?.vids?.cooldownUntil ?? 0) <= nowMs
      ) {
        vidsReady += 1;
      }
      if (doesBrowserNeedAttention(b, nowMs)) {
        attentionCount += 1;
      }
      if (b.extensionOutdated && b.supportsAutoReload) autoOutdatedCount += 1;
    }
    return {
      onlineCount: online.length,
      flowReady,
      vidsReady,
      attentionCount,
      autoOutdatedCount,
      online,
    };
  }, [browsers, nowMs]);

  return (
    <section
      data-testid="browser-cluster-strip"
      className="shrink-0 border-b border-slate-200 bg-white"
    >
      {/* 36px Compact Bar */}
      <div className="flex h-9 items-center justify-between gap-2 px-3.5 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left hover:bg-slate-100"
          >
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500" />
            )}
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                stats.onlineCount > 0 ? 'bg-emerald-500' : 'bg-slate-300'
              }`}
            />
            <span className="font-medium text-slate-800">浏览器集群</span>
          </button>

          <span className="truncate font-mono-tabular text-[11.5px] text-slate-600">
            {stats.onlineCount} 在线 · Flow {stats.flowReady} 就绪 (
            {formatCredits(totalAvailableCredits)} 分
            {flowPrimaryModelLabel ? ` · 首选 ${flowPrimaryModelLabel}` : ''}) · Vids{' '}
            {stats.vidsReady} 就绪
          </span>

          {ultraLockUnlimitedFlowModel && (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded border border-purple-200 bg-purple-50 px-1.5 py-0.5 text-[10.5px] font-semibold text-purple-800">
              <Lock className="h-2.5 w-2.5" />
              <span>Ultra锁无限</span>
            </span>
          )}

          {stats.attentionCount > 0 && (
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 hover:bg-amber-100"
            >
              <AlertCircle className="h-3 w-3" />
              <span>{stats.attentionCount} 项待处理</span>
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {stats.autoOutdatedCount > 0 && (
            <button
              type="button"
              onClick={() => void onReloadExtensions()}
              className="inline-flex h-6 items-center gap-1 rounded border border-amber-200 bg-amber-50 px-2 text-[11px] font-medium text-amber-800 hover:bg-amber-100"
            >
              <Zap className="h-3 w-3" />
              <span>一键热更新 ({stats.autoOutdatedCount})</span>
            </button>
          )}
          {stats.onlineCount > 0 && (
            <button
              type="button"
              onClick={() => void onEnableAllFlow()}
              className="inline-flex h-6 items-center gap-1 rounded border border-blue-200 bg-blue-50 px-2 text-[11px] font-medium text-blue-700 hover:bg-blue-100"
            >
              <Sparkles className="h-3 w-3" />
              <span>全部开启 Flow</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void onRefreshAllCredits()}
            className="inline-flex h-6 items-center gap-1 rounded border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className="h-3 w-3 text-slate-500" />
            <span>刷新积分</span>
          </button>
          <button
            type="button"
            onClick={onOpenPoolDrawer}
            className="inline-flex h-6 items-center gap-1 rounded border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
          >
            <SlidersHorizontal className="h-3 w-3 text-slate-500" />
            <span>集群详情</span>
          </button>
        </div>
      </div>

      {/* Dense Expandable Single-Row Service Matrix (<= 180px scrollable for 20-30 browsers) */}
      {expanded && (
        <div
          data-testid="browser-cluster-matrix"
          className="max-h-[180px] overflow-y-auto border-t border-slate-200 bg-slate-50/80 px-3.5 py-1.5"
        >
          {stats.online.length === 0 ? (
            <div className="flex items-center justify-between py-1 text-[11.5px] text-slate-500">
              <span>暂无在线浏览器，请在已安装扩展的 Chrome / Edge 窗口中打开。</span>
              <button
                type="button"
                onClick={onOpenPoolDrawer}
                className="shrink-0 font-medium text-blue-600 hover:underline"
              >
                打开集群抽屉
              </button>
            </div>
          ) : (
            <div className="divide-y divide-slate-200/60">
              {stats.online.map((worker) => {
                const labelName = resolveStripLabel(worker);
                const flowPending = Boolean(pendingServiceKeys[`${worker.clientId}:flow`]);
                const vidsPending = Boolean(pendingServiceKeys[`${worker.clientId}:vids`]);
                const rowDotClass = resolveWorkerRowDotClass(worker, nowMs);
                const reloadAction = resolveReloadTabAction(worker, nowMs);

                const vidsCooldownActive = (worker.services?.vids?.cooldownUntil ?? 0) > nowMs;
                const flowCooldownActive = (worker.services?.flow?.cooldownUntil ?? 0) > nowMs;
                let rowCooldownText = '';
                if (worker.visualState === 'cooldown') {
                  const reason = formatCooldownReasonLabel(
                    worker.cooldownReason ??
                      worker.services?.vids?.cooldownReason ??
                      worker.services?.flow?.cooldownReason,
                  );
                  rowCooldownText = `冷却 ${formatCooldownRemaining(worker.cooldownUntil, nowMs)}${
                    reason ? ` · ${reason}` : ''
                  }`;
                } else if (vidsCooldownActive) {
                  const reason = formatCooldownReasonLabel(worker.services.vids.cooldownReason);
                  rowCooldownText = `Vids冷却 ${formatCooldownRemaining(
                    worker.services.vids.cooldownUntil ?? null,
                    nowMs,
                  )}${reason ? ` · ${reason}` : ''}`;
                } else if (flowCooldownActive) {
                  const reason = formatCooldownReasonLabel(worker.services.flow.cooldownReason);
                  rowCooldownText = `Flow冷却 ${formatCooldownRemaining(
                    worker.services.flow.cooldownUntil ?? null,
                    nowMs,
                  )}${reason ? ` · ${reason}` : ''}`;
                }

                return (
                  <div
                    key={worker.clientId}
                    className="flex flex-wrap items-center gap-3 py-1 text-xs"
                  >
                    <div
                      className="flex w-36 shrink-0 items-center gap-1.5"
                      title={
                        worker.browserProfileName
                          ? `${labelName} (${worker.email || worker.clientId})`
                          : labelName
                      }
                    >
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${rowDotClass}`} />
                      <span className="truncate font-semibold text-slate-800">
                        {labelName}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {renderCompactPill({
                        worker,
                        labelName,
                        serviceId: 'flow',
                        service: worker.services.flow,
                        nowMs,
                        flowPrimaryModelId,
                        ultraLockUnlimitedFlowModel,
                        isPending: flowPending,
                        onToggle: onToggleService,
                        onRecheck: onRecheckService,
                        onFocus: onFocusTab,
                      })}
                      {renderCompactPill({
                        worker,
                        labelName,
                        serviceId: 'vids',
                        service: worker.services.vids,
                        nowMs,
                        flowPrimaryModelId,
                        isPending: vidsPending,
                        onToggle: onToggleService,
                        onRecheck: onRecheckService,
                        onFocus: onFocusTab,
                      })}
                      {rowCooldownText && (
                        <span className="font-mono-tabular inline-flex h-5 items-center rounded border border-amber-200 bg-amber-50 px-1.5 text-[10.5px] font-medium text-amber-800">
                          {rowCooldownText}
                        </span>
                      )}
                      {onReloadTab && (
                        <button
                          type="button"
                          onClick={() => void onReloadTab(worker.clientId, reloadAction.request)}
                          title={reloadAction.title}
                          className={`inline-flex h-5 items-center gap-0.5 rounded border px-1.5 text-[10.5px] font-medium ${
                            reloadAction.isCooldown
                              ? 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100'
                              : 'border-slate-200 bg-white text-slate-600 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700'
                          }`}
                        >
                          <RefreshCw className="h-2.5 w-2.5" />
                          <span>{reloadAction.buttonLabel}</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
