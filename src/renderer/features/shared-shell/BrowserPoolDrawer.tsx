import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  FolderOpen,
  Globe,
  Loader2,
  Lock,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import {
  isBrowserUltraAccount,
  resolveEffectiveFlowModelPolicy,
  type FlowModelId,
  type PlatformId,
} from '../../../shared/platform-models';
import type {
  ApplyClusterFlowModelRequest,
  ReloadBrowserTabRequest,
} from '../../../shared/api-contract';
import type {
  BrowserServiceState,
  BrowserServiceStatus,
  BrowserWorkerState,
  FlowProbedModelInfo,
  StudioSettings,
  StudioSettingsPatch,
  WorkerVisualState,
} from '../../../shared/types';
import {
  doesBrowserNeedAttention,
  formatCooldownReasonLabel,
  formatCooldownRemaining,
  formatCredits,
  getCompactServiceErrorLabel,
  getSegmentStatusMeta,
  resolveReloadTabAction,
} from '../../lib/format';

interface BrowserPoolDrawerProps {
  open: boolean;
  onClose: () => void;
  browsers: BrowserWorkerState[];
  pendingServiceKeys: Record<string, boolean>;
  totalAvailableCredits: number;
  bridgeWsUrl: string;
  extensionDir: string;
  settings: StudioSettings;
  onPatchSettings: (patch: StudioSettingsPatch) => Promise<void>;
  onRefreshServicesState: () => Promise<void>;
  onToggleService: (
    clientId: string,
    serviceId: PlatformId,
    enabled: boolean,
  ) => Promise<void>;
  onRecheckService: (clientId: string, serviceId: PlatformId) => Promise<void>;
  onFocusTab: (clientId: string, tabId: number) => Promise<void>;
  onSetAlias: (clientId: string, alias: string) => Promise<void>;
  onSetModelLock: (clientId: string, modelId: FlowModelId | null) => Promise<void>;
  onEnableAllFlow: () => Promise<void>;
  onEnableAllVids: () => Promise<void>;
  onReloadExtensions: (clientIds?: string[]) => Promise<void>;
  onRefreshCredits: (clientId: string) => Promise<void>;
  onRefreshAllCredits: () => Promise<void>;
  onClearCooldown: (clientId: string) => Promise<void>;
  onReloadTab?: (clientId: string, opts?: ReloadBrowserTabRequest) => Promise<void>;
  onCleanupTabs: (clientId: string) => Promise<void>;
  onCleanupAllTabs: () => Promise<void>;
  onApplyClusterFlowModel: (req: ApplyClusterFlowModelRequest) => Promise<void>;
  onOpenExtensionDir: () => Promise<void>;
}

type BrowserListFilter = 'all' | 'online' | 'attention';

const STATE_SORT_ORDER: Readonly<Record<WorkerVisualState, number>> = {
  busy: 0,
  idle: 1,
  cooldown: 2,
  depleted_silent: 3,
  offline: 4,
};

function getPrimaryBrowserLabel(worker: BrowserWorkerState): string {
  if (worker.alias && worker.alias.trim().length > 0) {
    return worker.alias.trim();
  }
  if (worker.browserProfileName && worker.browserProfileName.trim().length > 0) {
    return worker.browserProfileName.trim();
  }
  if (worker.displayName && worker.displayName.trim().length > 0) {
    return worker.displayName.trim();
  }
  const synthetic = `browser-${worker.clientId}@local`;
  const serviceEmail = worker.services?.flow?.email || worker.services?.vids?.email;
  if (serviceEmail && serviceEmail !== synthetic) return serviceEmail;
  if (worker.email && worker.email !== synthetic) return worker.email;
  return `浏览器 #${worker.clientId.slice(0, 6)}`;
}

function getRealEmail(worker: BrowserWorkerState): string | null {
  const synthetic = `browser-${worker.clientId}@local`;
  const candidates = [
    worker.services?.flow?.email,
    worker.services?.vids?.email,
    worker.email,
  ];
  for (const c of candidates) {
    if (c && c.trim().length > 0 && c !== synthetic) {
      return c.trim();
    }
  }
  return null;
}

export function BrowserPoolDrawer({
  open,
  onClose,
  browsers,
  pendingServiceKeys,
  totalAvailableCredits,
  bridgeWsUrl,
  extensionDir,
  settings,
  onPatchSettings,
  onRefreshServicesState,
  onToggleService,
  onRecheckService,
  onFocusTab,
  onSetAlias,
  onSetModelLock,
  onEnableAllFlow,
  onEnableAllVids,
  onReloadExtensions,
  onRefreshCredits,
  onRefreshAllCredits,
  onClearCooldown,
  onReloadTab,
  onCleanupTabs,
  onCleanupAllTabs,
  onApplyClusterFlowModel,
  onOpenExtensionDir,
}: BrowserPoolDrawerProps) {
  const [copiedWs, setCopiedWs] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyClientId, setBusyClientId] = useState<string | null>(null);
  const [refreshingCluster, setRefreshingCluster] = useState(false);
  const [applyingFlowModel, setApplyingFlowModel] = useState(false);
  const [reloadingAll, setReloadingAll] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<BrowserListFilter>('all');
  const [editingAliasId, setEditingAliasId] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState('');

  useEffect(() => {
    if (!open) return;
    void onRefreshServicesState();
  }, [open, onRefreshServicesState]);

  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && editingAliasId === null) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose, editingAliasId]);

  const sortedBrowsers = useMemo(() => {
    return [...browsers].sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      const rankDiff =
        STATE_SORT_ORDER[a.visualState] - STATE_SORT_ORDER[b.visualState];
      if (rankDiff !== 0) return rankDiff;
      return getPrimaryBrowserLabel(a).localeCompare(getPrimaryBrowserLabel(b), 'zh-CN', {
        numeric: true,
      });
    });
  }, [browsers]);

  const summary = useMemo(() => {
    const online = browsers.filter((b) => b.online && b.visualState !== 'offline');
    let flowReady = 0;
    let vidsReady = 0;
    let attentionCount = 0;
    let outdatedAutoCount = 0;
    let outdatedLegacyCount = 0;

    for (const b of browsers) {
      if (!b.online) continue;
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
      if (b.extensionOutdated) {
        if (b.supportsAutoReload) outdatedAutoCount += 1;
        else outdatedLegacyCount += 1;
      }
    }

    return {
      onlineCount: online.length,
      flowReady,
      vidsReady,
      attentionCount,
      outdatedAutoCount,
      outdatedLegacyCount,
    };
  }, [browsers, nowMs]);

  const flowModelOptions = useMemo(() => {
    const flowSpecs = settings.modelSpecs.filter((m) => m.platform === 'flow');
    const probedStats = new Map<
      string,
      {
        label: string;
        cost: number | null;
        costDurationSec: number | null;
        availableCount: number;
        seenCount: number;
      }
    >();
    for (const b of browsers) {
      if (!b.online) continue;
      const flowSvc = b.services?.flow;
      const probedList: FlowProbedModelInfo[] = flowSvc?.probedModels ?? [];
      for (const item of probedList) {
        const key = String(item.id ?? item.label);
        const itemDurSec =
          flowSvc?.activeModelId && item.id === flowSvc.activeModelId
            ? (flowSvc.activeDurationSec ?? null)
            : null;
        const existing = probedStats.get(key) ?? {
          label: item.label,
          cost: null,
          costDurationSec: null,
          availableCount: 0,
          seenCount: 0,
        };
        existing.seenCount += 1;
        if (item.available) existing.availableCount += 1;
        if (item.creditCost !== null) {
          // Prefer a canonical 8s coordinate when available; otherwise record first observed coordinate.
          if (
            existing.cost === null ||
            (existing.costDurationSec !== 8 && itemDurSec === 8)
          ) {
            existing.cost = item.creditCost;
            existing.costDurationSec = itemDurSec;
          }
        }
        probedStats.set(key, existing);
      }
    }
    return flowSpecs.map((spec) => {
      const probed = probedStats.get(spec.id);
      const durSuffix =
        probed?.costDurationSec && spec.supportedDurations.length > 1
          ? `/${probed.costDurationSec}s`
          : '';
      const priceText =
        probed && probed.cost !== null
          ? probed.cost === 0
            ? ' · 0分无限'
            : ` · 实测 ${probed.cost}分${durSuffix}`
          : spec.ultraCreditCostByResolution
            ? ` · Pro ${spec.creditCostByResolution['720p'][String(spec.defaultDurationSec)] ?? 10}分 / Ultra ${spec.ultraCreditCostByResolution['720p'][String(spec.defaultDurationSec)] ?? 5}分`
            : spec.isUnlimited
              ? ' · 0分无限'
              : '';
      const tagText = spec.isDynamic
        ? ' [实测新增]'
        : spec.isUnlimited && !spec.displayName.includes('无限刷')
          ? ' [Ultra 无限刷]'
          : '';
      const availText =
        probed && probed.seenCount > 0
          ? ` (${probed.availableCount}/${probed.seenCount} 可用)`
          : '';
      return {
        id: spec.id,
        label: `${spec.displayName}${tagText}${priceText}${availText}`,
      };
    });
  }, [browsers, settings.modelSpecs]);

  const handleApplyFlowModelPolicy = async (
    primaryId: FlowModelId = settings.flowPrimaryModelId,
    fallbackId: FlowModelId | null = settings.flowFallbackModelId,
    ultraLock: boolean = Boolean(settings.ultraLockUnlimitedFlowModel),
  ) => {
    setApplyingFlowModel(true);
    try {
      await onApplyClusterFlowModel({
        flowPrimaryModelId: primaryId,
        flowFallbackModelId: fallbackId,
        ultraLockUnlimitedFlowModel: ultraLock,
        reprobeOnlineBrowsers: true,
      });
    } finally {
      setApplyingFlowModel(false);
    }
  };

  const perBrowserLockOptions = useMemo(() => {
    return settings.modelSpecs
      .filter((m) => m.platform === 'flow')
      .map((spec) => {
        const durBadge =
          spec.supportedDurations.length <= 1
            ? `固定${spec.supportedDurations[0] ?? 8}s`
            : `${spec.supportedDurations[0]}–${spec.supportedDurations[spec.supportedDurations.length - 1]}s`;
        const tag = spec.isUnlimited ? '0分无限' : durBadge;
        return {
          id: spec.id,
          label: `${spec.displayName} (${tag})`,
        };
      });
  }, [settings.modelSpecs]);

  const filteredBrowsers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sortedBrowsers.filter((b) => {
      if (filterMode === 'online' && !b.online) return false;
      if (filterMode === 'attention') {
        const needsAttention = !b.online || doesBrowserNeedAttention(b, nowMs);
        if (!needsAttention) return false;
      }
      if (!q) return true;
      const haystack = [
        b.alias,
        b.browserProfileName,
        b.displayName,
        b.email,
        b.services?.flow?.email ?? '',
        b.services?.vids?.email ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [sortedBrowsers, searchQuery, filterMode, nowMs]);

  if (!open) return null;

  const handleCopyWs = async () => {
    try {
      await navigator.clipboard.writeText(bridgeWsUrl);
      setCopiedWs(true);
      window.setTimeout(() => setCopiedWs(false), 1800);
    } catch {
      // Clipboard denied in headless environment
    }
  };

  const withClientBusy = async (clientId: string, fn: () => Promise<void>) => {
    setBusyClientId(clientId);
    try {
      await fn();
    } finally {
      setBusyClientId(null);
    }
  };

  const handleRefreshClusterAndCredits = async () => {
    setRefreshingCluster(true);
    try {
      await onRefreshServicesState();
      await onRefreshAllCredits();
    } finally {
      setRefreshingCluster(false);
    }
  };

  const handleBatchHotReload = async () => {
    setReloadingAll(true);
    try {
      await onReloadExtensions();
    } finally {
      setReloadingAll(false);
    }
  };

  const startAliasEdit = (worker: BrowserWorkerState) => {
    setEditingAliasId(worker.clientId);
    setAliasDraft(worker.alias || worker.browserProfileName || '');
  };

  const commitAliasEdit = async (clientId: string) => {
    const trimmed = aliasDraft.trim();
    setEditingAliasId(null);
    await onSetAlias(clientId, trimmed);
  };

  const renderServiceCell = (
    worker: BrowserWorkerState,
    serviceId: PlatformId,
    service: BrowserServiceState,
  ) => {
    const pendingKey = `${worker.clientId}:${serviceId}`;
    const isPending = Boolean(pendingServiceKeys[pendingKey]);
    const effectiveStatus: BrowserServiceStatus = isPending ? 'starting' : service.status;
    const isFlow = serviceId === 'flow';
    const serviceLabel = isFlow ? 'Flow' : 'Vids';
    const isServiceCooldown = (service.cooldownUntil ?? 0) > nowMs;
    const effectiveCooldownReason =
      service.cooldownReason ?? (isServiceCooldown ? worker.cooldownReason : null);
    const reasonLabel = formatCooldownReasonLabel(effectiveCooldownReason);
    const serviceCooldownText = isServiceCooldown
      ? formatCooldownRemaining(service.cooldownUntil ?? null, nowMs)
      : '';

    const dotClass =
      isPending || effectiveStatus === 'starting'
        ? 'bg-blue-500 animate-pulse'
        : effectiveStatus === 'error'
          ? service.errorCode === 'LOGIN_REQUIRED' ||
            service.errorCode === 'VERIFICATION_REQUIRED'
            ? 'bg-amber-500'
            : 'bg-rose-500'
          : isServiceCooldown
            ? 'bg-amber-500'
            : effectiveStatus === 'ready'
              ? 'bg-emerald-500'
              : 'bg-slate-300';

    const pillStyle =
      effectiveStatus === 'error'
        ? 'border-rose-200 bg-rose-50/75 text-rose-800'
        : isServiceCooldown
          ? 'border-amber-200 bg-amber-50/75 text-amber-900'
          : effectiveStatus === 'ready' && service.enabled
            ? 'border-emerald-200 bg-emerald-50/75 text-emerald-900'
            : effectiveStatus === 'starting'
              ? 'border-blue-200 bg-blue-50/75 text-blue-800'
              : 'border-slate-200 bg-slate-50 text-slate-600';

    const planBadgeLabel =
      isFlow && effectiveStatus === 'ready' && service.planTier && service.planTier !== 'unknown'
        ? service.planTier === 'ultra'
          ? 'Ultra'
          : service.planTier === 'pro'
            ? 'Pro'
            : service.planTier === 'plus'
              ? 'Plus'
              : 'Free'
        : null;

    const effectivePolicy = isFlow
      ? resolveEffectiveFlowModelPolicy({
          flowPrimaryModelId: settings.flowPrimaryModelId,
          flowFallbackModelId: settings.flowFallbackModelId,
          ultraLockUnlimitedFlowModel: Boolean(settings.ultraLockUnlimitedFlowModel),
          modelSpecs: settings.modelSpecs,
          flowModelLock: worker.flowModelLock ?? null,
          planTier: service.planTier,
          probedModels: service.probedModels,
        })
      : null;

    const isUnlimitedActive =
      isFlow &&
      effectiveStatus === 'ready' &&
      (service.activeModelCost === 0 ||
        Boolean(service.activeModelId && String(service.activeModelId).includes('low_priority')));

    const isLockMatched =
      isFlow &&
      effectiveStatus === 'ready' &&
      Boolean(effectivePolicy?.locked && service.activeModelId === effectivePolicy.primaryModelId);

    const isLockMismatch =
      isFlow &&
      effectiveStatus === 'ready' &&
      Boolean(
        effectivePolicy?.locked &&
          service.activeModelId &&
          service.activeModelId !== effectivePolicy.primaryModelId,
      );

    const isFallbackActive =
      isFlow &&
      effectiveStatus === 'ready' &&
      !effectivePolicy?.locked &&
      Boolean(service.activeModelId && service.activeModelId !== settings.flowPrimaryModelId);

    const activeModelName =
      isFlow && effectiveStatus === 'ready' && service.activeModelLabel
        ? service.activeModelLabel
        : '';

    const activeCreditsText =
      isFlow && effectiveStatus === 'ready'
        ? isUnlimitedActive
          ? '0分无限'
          : service.creditsBalance !== null
            ? `${formatCredits(service.creditsBalance)} 分`
            : service.activeModelCost !== null
              ? `${service.activeModelCost}分`
              : ''
        : '';

    const errorCompactLabel =
      effectiveStatus === 'error'
        ? getCompactServiceErrorLabel(
            service.errorCode,
            service.message,
            effectiveCooldownReason,
          )
        : '';

    const statusDetail =
      isPending || effectiveStatus === 'starting'
        ? '启动中'
        : effectiveStatus === 'error'
          ? isServiceCooldown
            ? `${errorCompactLabel} · ${serviceCooldownText}`
            : errorCompactLabel
          : isServiceCooldown
            ? `冷却 ${serviceCooldownText}${reasonLabel ? ` · ${reasonLabel}` : ''}`
            : effectiveStatus === 'ready'
              ? isFallbackActive
                ? isFlow && service.creditsBalance !== null
                  ? `${formatCredits(service.creditsBalance)} 分`
                  : '就绪'
                : activeCreditsText || '就绪'
              : '';

    const probedModelsTooltip =
      isFlow && service.probedModels && service.probedModels.length > 0
        ? `已探测模型: ${service.probedModels
            .map(
              (m) =>
                `${m.label}${m.creditCost !== null ? `(${m.creditCost}分)` : ''}${m.available ? '' : '[不可用]'}`,
            )
            .join(', ')}`
        : '';

    const durationControlHint =
      isFlow && effectiveStatus === 'ready' && service.hasDurationControl === false
        ? `固定 ${service.activeDurationSec ?? 8}s`
        : isFlow && effectiveStatus === 'ready' && service.activeDurationSec != null
          ? `当前 ${service.activeDurationSec}s${service.activeResolution ? `/${service.activeResolution}` : ''}`
          : '';

    const tooltip = [
      `${serviceLabel} 服务`,
      effectiveStatus === 'error'
        ? errorCompactLabel
        : isServiceCooldown
          ? '冷却中'
          : effectiveStatus === 'ready'
            ? '已就绪'
            : effectiveStatus === 'starting'
              ? '启动中'
              : '未启用',
      isServiceCooldown ? `冷却剩余: ${serviceCooldownText}` : '',
      reasonLabel ? `冷却原因: ${reasonLabel}` : '',
      planBadgeLabel ? `套餐: ${planBadgeLabel}` : '',
      effectivePolicy?.locked
        ? effectivePolicy.lockSource === 'ultra_unlimited'
          ? '策略: Ultra 无限刷硬锁（禁回退扣分）'
          : `策略: 单号锁定 ${effectivePolicy.primaryModelId}`
        : '',
      service.email ? `账号: ${service.email}` : '',
      isFlow && service.activeModelLabel ? `当前模型: ${service.activeModelLabel}` : '',
      durationControlHint,
      isFlow && service.creditsBalance !== null
        ? `积分: ${formatCredits(service.creditsBalance)}`
        : '',
      probedModelsTooltip,
      service.message ?? '',
    ]
      .filter(Boolean)
      .join(' · ');

    const isUltraBrowser =
      isFlow &&
      isBrowserUltraAccount({
        planTier: service.planTier,
        probedModels: service.probedModels,
      });

    return (
      <div
        data-testid={`service-row-${worker.clientId}-${serviceId}`}
        className={isFlow ? 'flex min-w-0 flex-col gap-1' : 'flex min-w-0 flex-col items-start gap-1'}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <div
            title={tooltip}
            className={`inline-flex h-6 min-w-0 items-center gap-1.5 rounded border px-1.5 text-[11px] transition-colors ${pillStyle}`}
          >
            <input
              type="checkbox"
              aria-label={`${getPrimaryBrowserLabel(worker)} 启用 ${serviceLabel} 服务`}
              checked={service.enabled}
              disabled={!worker.online || isPending}
              onChange={(e) =>
                void onToggleService(worker.clientId, serviceId, e.target.checked)
              }
              className="h-3 w-3 shrink-0 cursor-pointer rounded border-slate-300 accent-blue-600 disabled:cursor-not-allowed disabled:opacity-50"
            />
            {isPending || effectiveStatus === 'starting' ? (
              <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin text-blue-600" />
            ) : (
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
            )}
            <span className="shrink-0 font-medium">{serviceLabel}</span>
            {planBadgeLabel && (
              <span
                className={`shrink-0 rounded px-1 py-0.2 text-[9.5px] font-semibold ${
                  planBadgeLabel === 'Ultra'
                    ? 'bg-purple-100 text-purple-800'
                    : planBadgeLabel === 'Pro'
                      ? 'bg-blue-100 text-blue-800'
                      : 'bg-slate-200 text-slate-700'
                }`}
              >
                {planBadgeLabel}
              </span>
            )}
            {isLockMatched && (
              <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-purple-100 px-1 py-0.2 text-[9.5px] font-semibold text-purple-800">
                <Lock className="h-2.5 w-2.5" />
                <span>{effectivePolicy?.lockSource === 'ultra_unlimited' ? 'Ultra锁' : '锁定'}</span>
              </span>
            )}
            {isLockMismatch && (
              <span
                title={`锁定目标 ${effectivePolicy?.primaryModelId}，当前页面为 ${service.activeModelLabel ?? service.activeModelId}；提交前硬闸门将自动拦截防扣分`}
                className="inline-flex max-w-[130px] shrink-0 items-center gap-0.5 truncate rounded bg-rose-100 px-1 py-0.2 text-[9.5px] font-semibold text-rose-800"
              >
                <Lock className="h-2.5 w-2.5 shrink-0" />
                <span className="truncate">未锁住 · {service.activeModelLabel ?? service.activeModelId}</span>
              </span>
            )}
            {isUnlimitedActive && (
              <span className="shrink-0 rounded bg-emerald-100 px-1 py-0.2 text-[9.5px] font-semibold text-emerald-800">
                无限刷
              </span>
            )}
            {isFallbackActive && (
              <span className="max-w-[136px] shrink-0 truncate rounded bg-amber-100 px-1 py-0.2 text-[9.5px] font-semibold text-amber-800">
                回落 · {service.activeModelLabel ?? service.activeModelId}
                {isUnlimitedActive
                  ? '(0分)'
                  : service.activeModelCost !== null
                    ? `(${service.activeModelCost}分)`
                    : ''}
              </span>
            )}
            {!isFallbackActive && !isLockMismatch && !isUnlimitedActive && !isPending && effectiveStatus !== 'starting' && activeModelName && (
              <span className="max-w-[105px] min-w-0 truncate text-[10.5px] text-slate-600">
                {activeModelName}
              </span>
            )}
            {statusDetail && (
              <span
                className={`shrink-0 font-mono-tabular text-[10.5px] ${
                  effectiveStatus === 'error'
                    ? 'font-medium text-rose-700'
                    : isServiceCooldown
                      ? 'font-medium text-amber-800'
                      : effectiveStatus === 'ready'
                        ? 'font-semibold text-emerald-700'
                        : 'text-slate-600'
                }`}
              >
                {statusDetail}
              </span>
            )}
            {effectiveStatus === 'ready' && service.tabId !== null && worker.online && (
              <button
                type="button"
                onClick={() => void onFocusTab(worker.clientId, service.tabId!)}
                title={`在浏览器中切换到 ${serviceLabel} 标签页`}
                className={`ml-0.5 rounded p-0.5 ${
                  isServiceCooldown
                    ? 'text-amber-700/70 hover:bg-amber-100 hover:text-amber-900'
                    : 'text-emerald-700/70 hover:bg-emerald-100 hover:text-emerald-900'
                }`}
              >
                <ExternalLink className="h-2.5 w-2.5" />
              </button>
            )}
          </div>

          {effectiveStatus === 'error' && worker.online && (
            <div className="flex shrink-0 items-center gap-0.5">
              {service.tabId !== null && (
                <button
                  type="button"
                  onClick={() => void onFocusTab(worker.clientId, service.tabId!)}
                  title="切换到浏览器处理登录或验证"
                  className="h-5 rounded border border-amber-200 bg-amber-50 px-1 text-[10px] font-medium text-amber-800 hover:bg-amber-100"
                >
                  去处理
                </button>
              )}
              <button
                type="button"
                disabled={isPending}
                onClick={() => void onRecheckService(worker.clientId, serviceId)}
                title={`重试检测 ${serviceLabel}`}
                className="h-5 rounded border border-rose-200 bg-white px-1 text-[10px] font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50"
              >
                {isFlow && service.errorCode === 'VERIFICATION_REQUIRED' && service.tabId !== null ? '刷新复检' : '重试'}
              </button>
            </div>
          )}
        </div>

        {isFlow && (
          <div className="flex min-w-0 items-center gap-1 pl-0.5">
            <Lock
              className={`h-2.5 w-2.5 shrink-0 ${
                effectivePolicy?.locked ? 'text-purple-600' : 'text-slate-400'
              }`}
            />
            <select
              data-testid={`browser-model-lock-${worker.clientId}`}
              aria-label={`${getPrimaryBrowserLabel(worker)} Flow 模型锁定`}
              value={worker.flowModelLock ?? ''}
              disabled={busyClientId === worker.clientId}
              onChange={(e) => {
                const nextVal = e.target.value ? (e.target.value as FlowModelId) : null;
                void withClientBusy(worker.clientId, () =>
                  onSetModelLock(worker.clientId, nextVal),
                );
              }}
              className={`h-5 min-w-0 flex-1 rounded border px-1 text-[10.5px] focus:border-blue-400 focus:outline-none disabled:opacity-50 ${
                worker.flowModelLock
                  ? 'border-purple-300 bg-purple-50/70 font-medium text-purple-900'
                  : effectivePolicy?.lockSource === 'ultra_unlimited'
                    ? 'border-purple-200 bg-purple-50/40 text-purple-800'
                    : 'border-slate-200 bg-white text-slate-600'
              }`}
            >
              <option value="">
                {isUltraBrowser && settings.ultraLockUnlimitedFlowModel
                  ? '跟随集群（Ultra 硬锁无限刷）'
                  : '跟随集群'}
              </option>
              {perBrowserLockOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  锁定 · {opt.label}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <div
        className="fixed inset-0 bg-slate-900/20 backdrop-blur-[1px]"
        onClick={onClose}
      />

      <div
        role="dialog"
        aria-label="浏览器微服务集群"
        className="relative z-10 flex h-full w-[780px] max-w-[96vw] flex-col border-l border-slate-200 bg-white shadow-2xl"
      >
        {/* Compact Header */}
        <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-900">
              浏览器微服务集群
            </h2>
            <span className="rounded bg-blue-50 px-1.5 py-0.5 font-mono-tabular text-[11px] font-medium text-blue-700">
              {summary.onlineCount}/{browsers.length} 在线
            </span>
            <span className="hidden truncate text-[11px] text-slate-400 sm:inline">
              · 自动识别窗口名与扩展热更新
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleBatchHotReload()}
              disabled={reloadingAll || summary.onlineCount === 0}
              title="向所有支持热重载的空闲浏览器推送扩展更新"
              className="flex h-7 items-center gap-1 whitespace-nowrap rounded-md border border-slate-200 bg-white px-2 text-[11.5px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <Zap
                className={`h-3 w-3 ${
                  summary.outdatedAutoCount > 0 ? 'text-amber-500' : 'text-slate-500'
                } ${reloadingAll ? 'animate-pulse' : ''}`}
              />
              <span>
                {summary.outdatedAutoCount > 0
                  ? `热更新 (${summary.outdatedAutoCount})`
                  : '热重载'}
              </span>
            </button>
            <button
              type="button"
              onClick={() => void handleRefreshClusterAndCredits()}
              disabled={refreshingCluster}
              className="flex h-7 items-center gap-1 whitespace-nowrap rounded-md border border-slate-200 bg-white px-2 text-[11.5px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
            >
              <RefreshCw
                className={`h-3 w-3 text-slate-500 ${
                  refreshingCluster ? 'animate-spin' : ''
                }`}
              />
              <span>刷新状态</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭抽屉"
              className="flex h-7 w-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-900"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Summary + Bridge Path + High-Density Filter/Batch Toolbar */}
        <div className="space-y-2 border-b border-slate-200 bg-slate-50 px-4 py-2">
          <div className="flex items-center justify-between gap-2 text-[11.5px]">
            <div className="flex items-center gap-3 font-mono-tabular">
              <span>
                <span className="text-slate-500">Flow </span>
                <strong className="font-semibold text-emerald-700">
                  {summary.flowReady}/{summary.onlineCount}
                </strong>
              </span>
              <span>
                <span className="text-slate-500">Vids </span>
                <strong className="font-semibold text-blue-700">
                  {summary.vidsReady}/{summary.onlineCount}
                </strong>
              </span>
              <span>
                <span className="text-slate-500">可用余额 </span>
                <strong className="font-semibold text-slate-900">
                  {formatCredits(totalAvailableCredits)} 分
                </strong>
              </span>
            </div>

            <div className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleCopyWs()}
                title={`复制桥接地址 ${bridgeWsUrl}`}
                className="inline-flex h-6 max-w-[190px] items-center gap-1 rounded border border-slate-200 bg-white px-2 text-[10.5px] text-slate-600 hover:border-slate-300"
              >
                <span className="font-mono-tabular truncate">{bridgeWsUrl}</span>
                {copiedWs ? (
                  <Check className="h-3 w-3 shrink-0 text-emerald-600" />
                ) : (
                  <Copy className="h-3 w-3 shrink-0 text-slate-400" />
                )}
              </button>
              <button
                type="button"
                onClick={() => void onOpenExtensionDir()}
                title={extensionDir}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
              >
                <FolderOpen className="h-3 w-3 text-blue-600" />
                <span>插件目录</span>
              </button>
            </div>
          </div>

          {/* Flow Cluster-Wide Primary & Fallback Model Policy + Ultra Unlimited Hard-Lock */}
          <div
            data-testid="cluster-flow-model-policy"
            className="space-y-1.5 rounded border border-slate-200 bg-white px-2.5 py-1.5 text-[11px]"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="shrink-0 font-semibold text-slate-700">Flow 模型策略</span>
              <label className="flex min-w-[165px] flex-1 items-center gap-1.5">
                <span className="shrink-0 text-slate-500">首选</span>
                <select
                  aria-label="Flow 首选模型"
                  value={settings.flowPrimaryModelId}
                  disabled={applyingFlowModel}
                  onChange={(e) =>
                    void handleApplyFlowModelPolicy(
                      e.target.value as StudioSettings['flowPrimaryModelId'],
                      settings.flowFallbackModelId,
                      Boolean(settings.ultraLockUnlimitedFlowModel),
                    )
                  }
                  className="h-6 min-w-0 flex-1 rounded border border-slate-200 bg-slate-50 px-1.5 text-[11px] font-medium text-slate-800 focus:border-blue-400 focus:bg-white focus:outline-none"
                >
                  {flowModelOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex min-w-[155px] flex-1 items-center gap-1.5">
                <span className="shrink-0 text-slate-500">次选</span>
                <select
                  aria-label="Flow 次选模型"
                  value={settings.flowFallbackModelId ?? ''}
                  disabled={applyingFlowModel}
                  onChange={(e) =>
                    void handleApplyFlowModelPolicy(
                      settings.flowPrimaryModelId,
                      e.target.value ? (e.target.value as FlowModelId) : null,
                      Boolean(settings.ultraLockUnlimitedFlowModel),
                    )
                  }
                  className="h-6 min-w-0 flex-1 rounded border border-slate-200 bg-slate-50 px-1.5 text-[11px] font-medium text-slate-800 focus:border-blue-400 focus:bg-white focus:outline-none"
                >
                  <option value="">不设置次选模型</option>
                  {flowModelOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                disabled={applyingFlowModel || summary.flowReady === 0}
                onClick={() => void handleApplyFlowModelPolicy()}
                title="按 Flow 模型与锁定策略探测所有已就绪浏览器的真实模型与扣分单价并自动应用"
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded border border-blue-200 bg-blue-50 px-2 text-[11px] font-medium text-blue-700 hover:bg-blue-100 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {applyingFlowModel ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Sparkles className="h-3 w-3" />
                )}
                <span>探测并应用</span>
              </button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-1.5">
              <label
                data-testid="ultra-lock-unlimited-toggle"
                className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-purple-200 bg-purple-50/75 px-2 py-0.5 text-[11px] font-medium text-purple-900 hover:bg-purple-100/70"
                title="开启后，所有 Ultra 套餐浏览器将硬锁 0 分无限刷模型（强制禁止回退到扣分模型，提交前二次硬复核消耗，发现 >0 分直接中止并退回队列）"
              >
                <input
                  type="checkbox"
                  aria-label="Ultra 号锁定无限刷（禁止回退扣分）"
                  checked={Boolean(settings.ultraLockUnlimitedFlowModel)}
                  disabled={applyingFlowModel}
                  onChange={(e) =>
                    void handleApplyFlowModelPolicy(
                      settings.flowPrimaryModelId,
                      settings.flowFallbackModelId,
                      e.target.checked,
                    )
                  }
                  className="h-3.5 w-3.5 rounded border-purple-300 accent-purple-600"
                />
                <Lock className="h-3 w-3 shrink-0 text-purple-700" />
                <span>Ultra 号锁定无限刷（禁止回退扣分）</span>
              </label>
              <span className="text-[10.5px] text-slate-500">
                单号锁定优先于集群策略；&gt;8s 长句将优先派给支持 9–10s 的浏览器
              </span>
            </div>
          </div>

          {/* Search & Batch Action Row for 20-30 browsers */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <div className="relative min-w-[140px] flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="筛选浏览器名 / 邮箱..."
                  className="h-7 w-full rounded border border-slate-200 bg-white pr-2 pl-6 text-[11.5px] text-slate-800 placeholder:text-slate-400 focus:border-blue-400 focus:outline-none"
                />
              </div>
              <div className="inline-flex rounded border border-slate-200 bg-white p-0.5 text-[11px]">
                {(
                  [
                    ['all', `全部 ${browsers.length}`],
                    ['online', `在线 ${summary.onlineCount}`],
                    ['attention', `待处理 ${summary.attentionCount}`],
                  ] as const
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setFilterMode(mode)}
                    className={`rounded px-2 py-0.5 font-medium transition-colors ${
                      filterMode === mode
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => void onEnableAllFlow()}
                disabled={summary.onlineCount === 0}
                className="inline-flex h-7 items-center gap-1 rounded border border-blue-200 bg-blue-50 px-2 text-[11px] font-medium text-blue-700 hover:bg-blue-100 disabled:opacity-50"
              >
                <Sparkles className="h-3 w-3" />
                <span>全选 Flow</span>
              </button>
              <button
                type="button"
                onClick={() => void onEnableAllVids()}
                disabled={summary.onlineCount === 0}
                className="inline-flex h-7 items-center gap-1 rounded border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
              >
                <span>全选 Vids</span>
              </button>
              <button
                type="button"
                onClick={() => void onRefreshAllCredits()}
                disabled={summary.onlineCount === 0}
                className="inline-flex h-7 items-center gap-1 rounded border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
              >
                <RefreshCw className="h-3 w-3 text-slate-500" />
                <span>刷新积分</span>
              </button>
            </div>
          </div>
        </div>

        {/* Outdated Extension Banner (compact 1-line) */}
        {(summary.outdatedAutoCount > 0 || summary.outdatedLegacyCount > 0) && (
          <div className="flex items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-4 py-1.5 text-[11px] text-amber-900">
            <span className="truncate">
              {summary.outdatedAutoCount > 0 &&
                `${summary.outdatedAutoCount} 个浏览器扩展待更新（支持一键热重载）`}
              {summary.outdatedAutoCount > 0 && summary.outdatedLegacyCount > 0 && ' · '}
              {summary.outdatedLegacyCount > 0 &&
                `${summary.outdatedLegacyCount} 个旧版本扩展请先从「插件目录」手动刷新一次以开启自动热更新`}
            </span>
            {summary.outdatedAutoCount > 0 && (
              <button
                type="button"
                disabled={reloadingAll}
                onClick={() => void handleBatchHotReload()}
                className="shrink-0 rounded bg-amber-600 px-2 py-0.5 text-[10.5px] font-medium text-white hover:bg-amber-700 disabled:opacity-60"
              >
                立即热更新
              </button>
            )}
          </div>
        )}

        {/* Dense Aligned Matrix Table */}
        <div className="flex-1 overflow-y-auto">
          {browsers.length === 0 ? (
            <div className="m-4 rounded-md border border-dashed border-slate-300 bg-slate-50/70 p-6 text-center">
              <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-500">
                <Globe className="h-4 w-4" />
              </div>
              <p className="mt-2.5 text-xs font-semibold text-slate-800">
                暂无已连接的浏览器窗口
              </p>
              <p className="mt-1 text-[11.5px] leading-relaxed text-slate-500">
                在各浏览器扩展管理页加载固定插件目录（
                <span className="font-mono-tabular text-slate-700">
                  {extensionDir}
                </span>
                ）后，窗口将自动识别名称并接入集群，后续更新可自动热重载。
              </p>
              <button
                type="button"
                onClick={() => void onOpenExtensionDir()}
                className="mt-3 inline-flex h-8 items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <FolderOpen className="h-3.5 w-3.5 text-blue-600" />
                <span>打开插件目录</span>
              </button>
            </div>
          ) : filteredBrowsers.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-500">
              当前筛选条件下暂无匹配的浏览器
            </div>
          ) : (
            <table className="w-full table-fixed border-collapse text-left">
              <thead className="sticky top-0 z-10 border-b border-slate-200 bg-slate-50/95 text-[11px] font-medium text-slate-500 backdrop-blur-xs">
                <tr>
                  <th className="w-[165px] py-1.5 pr-2 pl-4">浏览器</th>
                  <th className="w-[255px] py-1.5 px-1.5">Flow 服务</th>
                  <th className="w-[160px] py-1.5 px-1.5">Vids 服务</th>
                  <th className="w-[200px] py-1.5 pr-4 pl-1.5 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {filteredBrowsers.map((worker) => {
                  const primaryLabel = getPrimaryBrowserLabel(worker);
                  const realEmail = getRealEmail(worker);
                  const isBusyAction = busyClientId === worker.clientId;
                  const isEditingAlias = editingAliasId === worker.clientId;
                  const cooldownText = formatCooldownRemaining(
                    worker.cooldownUntil,
                    nowMs,
                  );
                  const services = worker.services;
                  const reloadAction = resolveReloadTabAction(worker, nowMs);
                  const vidsCooldownActive = (services.vids.cooldownUntil ?? 0) > nowMs;
                  const flowCooldownActive = (services.flow.cooldownUntil ?? 0) > nowMs;

                  let rowCooldownTag = '';
                  let rowCooldownTooltip = '';
                  if (worker.visualState === 'cooldown') {
                    const reasonLabel = formatCooldownReasonLabel(
                      worker.cooldownReason ??
                        services.vids.cooldownReason ??
                        services.flow.cooldownReason,
                    );
                    rowCooldownTag = `冷却 ${cooldownText}${reasonLabel ? ` · ${reasonLabel}` : ''}`;
                    rowCooldownTooltip = rowCooldownTag;
                  } else if (vidsCooldownActive) {
                    const reasonLabel = formatCooldownReasonLabel(services.vids.cooldownReason);
                    const vidsRem = formatCooldownRemaining(services.vids.cooldownUntil ?? null, nowMs);
                    rowCooldownTag = `Vids冷却 ${vidsRem}${reasonLabel ? ` · ${reasonLabel}` : ''}`;
                    rowCooldownTooltip = `${rowCooldownTag}${services.vids.message ? `\n${services.vids.message}` : ''}`;
                  } else if (flowCooldownActive) {
                    const reasonLabel = formatCooldownReasonLabel(services.flow.cooldownReason);
                    const flowRem = formatCooldownRemaining(services.flow.cooldownUntil ?? null, nowMs);
                    rowCooldownTag = `Flow冷却 ${flowRem}${reasonLabel ? ` · ${reasonLabel}` : ''}`;
                    rowCooldownTooltip = `${rowCooldownTag}${services.flow.message ? `\n${services.flow.message}` : ''}`;
                  }

                  const rowDotClass = !worker.online
                    ? 'bg-slate-300'
                    : worker.visualState === 'busy'
                      ? 'bg-blue-600 animate-pulse'
                      : worker.visualState === 'cooldown'
                        ? 'bg-amber-500'
                        : services.flow.status === 'error' || services.vids.status === 'error'
                          ? 'bg-rose-500'
                          : flowCooldownActive || vidsCooldownActive || (worker.cooldownUntil ?? 0) > nowMs
                            ? 'bg-amber-500'
                            : worker.visualState === 'depleted_silent'
                              ? 'bg-slate-400'
                              : 'bg-emerald-500';

                  const tooltipLines = [
                    `显示名: ${primaryLabel}`,
                    worker.browserProfileName
                      ? `Chrome 配置名: ${worker.browserProfileName}`
                      : '',
                    realEmail ? `账号: ${realEmail}` : '',
                    rowCooldownTag ? `限制状态: ${rowCooldownTag}` : '',
                    worker.extensionVersion
                      ? `扩展版本: v${worker.extensionVersion}${
                          worker.extensionBuildHash ? ` (${worker.extensionBuildHash})` : ''
                        }`
                      : '',
                    `连接 ID: ${worker.clientId}`,
                  ]
                    .filter(Boolean)
                    .join('\n');

                  const hasRowBadges =
                    worker.visualState === 'busy' ||
                    worker.visualState === 'depleted_silent' ||
                    Boolean(rowCooldownTag) ||
                    (worker.extensionOutdated && worker.online);

                  return (
                    <tr
                      key={worker.clientId}
                      data-testid={`browser-card-${worker.clientId}`}
                      className={`group transition-colors hover:bg-slate-50/80 ${
                        !worker.online ? 'opacity-55' : ''
                      }`}
                    >
                      {/* Col 1: Human-recognizable name + optional state tag */}
                      <td className="py-1.5 pr-2 pl-4 align-middle" title={tooltipLines}>
                        {isEditingAlias ? (
                          <div className="flex items-center gap-1">
                            <input
                              type="text"
                              autoFocus
                              value={aliasDraft}
                              onChange={(e) => setAliasDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  void commitAliasEdit(worker.clientId);
                                } else if (e.key === 'Escape') {
                                  setEditingAliasId(null);
                                }
                              }}
                              onBlur={() => setEditingAliasId(null)}
                              placeholder="备注名"
                              className="h-6 min-w-0 flex-1 rounded border border-blue-400 px-1.5 text-[11.5px] text-slate-900 focus:outline-none"
                            />
                          </div>
                        ) : (
                          <div className="flex min-w-0 flex-col gap-0.5">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span
                                className={`h-2 w-2 shrink-0 rounded-full ${rowDotClass}`}
                              />
                              <span className="min-w-0 truncate text-[12px] font-medium text-slate-900">
                                {primaryLabel}
                              </span>
                              <button
                                type="button"
                                onClick={() => startAliasEdit(worker)}
                                title="编辑备注名称"
                                className="shrink-0 rounded p-0.5 text-slate-300 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-slate-200/70 hover:text-slate-700 focus:opacity-100"
                              >
                                <Pencil className="h-2.5 w-2.5" />
                              </button>
                            </div>
                            {hasRowBadges && (
                              <div className="flex flex-wrap items-center gap-1 pl-3.5">
                                {worker.visualState === 'busy' && (
                                  <span className="shrink-0 rounded bg-blue-50 px-1 py-0.5 font-mono-tabular text-[10px] font-medium text-blue-700">
                                    {[
                                      worker.activeSegmentLabel,
                                      worker.activeStage
                                        ? getSegmentStatusMeta(worker.activeStage, { isQueued: false }).label
                                        : '跑图中',
                                      (worker.activeStage === 'polling' || worker.activeStage === 'downloading') &&
                                      worker.activeProgress > 0 &&
                                      worker.activeProgress < 100
                                        ? `${Math.round(worker.activeProgress)}%`
                                        : '',
                                    ]
                                      .filter(Boolean)
                                      .join(' ')}
                                  </span>
                                )}
                                {worker.visualState === 'depleted_silent' && (
                                  <span className="shrink-0 whitespace-nowrap rounded bg-slate-100 px-1 py-0.5 text-[10px] font-medium text-slate-600">
                                    积分不足 · 静默
                                  </span>
                                )}
                                {rowCooldownTag && (
                                  <span
                                    title={rowCooldownTooltip}
                                    className="max-w-full truncate rounded bg-amber-50 px-1 py-0.5 text-[10px] font-medium text-amber-800"
                                  >
                                    {rowCooldownTag}
                                  </span>
                                )}
                                {worker.extensionOutdated && worker.online && (
                                  <span
                                    className="shrink-0 whitespace-nowrap rounded bg-rose-50 px-1 py-0.5 text-[10px] font-medium text-rose-700"
                                    title={
                                      worker.supportsAutoReload
                                        ? '可点击右侧或顶部按钮热更新'
                                        : '请在浏览器扩展页刷新一次'
                                    }
                                  >
                                    旧扩展
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </td>

                      {/* Col 2: Flow Service Cell */}
                      <td className="py-1.5 px-1.5 align-middle">
                        {renderServiceCell(worker, 'flow', services.flow)}
                      </td>

                      {/* Col 3: Vids Service Cell */}
                      <td className="py-1.5 px-1.5 align-middle">
                        {renderServiceCell(worker, 'vids', services.vids)}
                      </td>

                      {/* Col 4: Compact Row Actions */}
                      <td className="py-1.5 pr-4 pl-1.5 text-right align-middle">
                        <div className="inline-flex items-center justify-end gap-1">
                          {worker.online && worker.extensionOutdated && worker.supportsAutoReload && (
                            <button
                              type="button"
                              disabled={isBusyAction}
                              onClick={() =>
                                void withClientBusy(worker.clientId, () =>
                                  onReloadExtensions([worker.clientId]),
                                )
                              }
                              title="热重载此浏览器扩展"
                              className="inline-flex h-6 w-6 items-center justify-center rounded border border-amber-200 bg-amber-50 text-amber-700 hover:bg-amber-100 disabled:opacity-50"
                            >
                              <Zap className="h-3 w-3" />
                            </button>
                          )}
                          {worker.online && onReloadTab && (
                            <button
                              type="button"
                              disabled={isBusyAction}
                              onClick={() =>
                                void withClientBusy(worker.clientId, () =>
                                  onReloadTab(worker.clientId, reloadAction.request),
                                )
                              }
                              title={reloadAction.title}
                              className={`inline-flex h-6 shrink-0 items-center gap-0.5 whitespace-nowrap rounded border px-1.5 text-[10.5px] font-medium disabled:opacity-50 ${
                                reloadAction.isCooldown
                                  ? 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100'
                                  : 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100'
                              }`}
                            >
                              <RotateCcw className="h-2.5 w-2.5" />
                              <span>{reloadAction.buttonLabel}</span>
                            </button>
                          )}
                          {worker.online && (
                            <button
                              type="button"
                              disabled={isBusyAction}
                              onClick={() =>
                                void withClientBusy(worker.clientId, () =>
                                  onRefreshCredits(worker.clientId),
                                )
                              }
                              title="刷新当前浏览器积分"
                              className="inline-flex h-6 shrink-0 items-center gap-0.5 whitespace-nowrap rounded border border-slate-200 bg-white px-1.5 text-[10.5px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                            >
                              <RefreshCw
                                className={`h-2.5 w-2.5 ${isBusyAction ? 'animate-spin' : ''}`}
                              />
                              <span>刷新积分</span>
                            </button>
                          )}
                          {reloadAction.isCooldown && (!worker.online || !onReloadTab) && (
                            <button
                              type="button"
                              disabled={isBusyAction}
                              onClick={() =>
                                void withClientBusy(worker.clientId, () =>
                                  onClearCooldown(worker.clientId),
                                )
                              }
                              title="手动解除冷却"
                              className="inline-flex h-6 w-6 items-center justify-center rounded border border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                            >
                              <RotateCcw className="h-3 w-3" />
                            </button>
                          )}
                          {worker.online && (
                            <button
                              type="button"
                              disabled={isBusyAction}
                              onClick={() =>
                                void withClientBusy(worker.clientId, () =>
                                  onCleanupTabs(worker.clientId),
                                )
                              }
                              title="清理临时标签页"
                              className="inline-flex h-6 w-6 items-center justify-center rounded border border-slate-200 bg-white text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Compact Footer Policy & Batch Bar */}
        <div className="space-y-1.5 border-t border-slate-200 bg-slate-50 px-4 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[11.5px] text-slate-700">
            <label className="inline-flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={settings.closeTempTabsOnFinish}
                onChange={(e) =>
                  void onPatchSettings({
                    closeTempTabsOnFinish: e.target.checked,
                  })
                }
                className="h-3.5 w-3.5 rounded border-slate-300 accent-blue-600"
              />
              <span>取消服务或结束时关闭插件新建标签页</span>
            </label>

            <label className="inline-flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={settings.allowVidsOverflowToFlow}
                onChange={(e) =>
                  void onPatchSettings({
                    allowVidsOverflowToFlow: e.target.checked,
                  })
                }
                className="h-3.5 w-3.5 rounded border-slate-300 accent-blue-600"
              />
              <span>Vids 限额时自动切 Flow 接力</span>
            </label>
          </div>

          <div className="flex items-center justify-between gap-2 pt-0.5">
            <button
              type="button"
              onClick={() => void onCleanupAllTabs()}
              className="flex h-7 flex-1 items-center justify-center gap-1 rounded border border-slate-200 bg-white px-2 text-[11.5px] font-medium text-slate-700 hover:bg-slate-100"
            >
              <Trash2 className="h-3 w-3 text-slate-500" />
              <span>清理临时页</span>
            </button>
            <button
              type="button"
              disabled={reloadingAll || summary.onlineCount === 0}
              onClick={() => void handleBatchHotReload()}
              className="flex h-7 flex-1 items-center justify-center gap-1 rounded border border-slate-200 bg-white px-2 text-[11.5px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
            >
              <Zap className="h-3 w-3 text-amber-500" />
              <span>一键热更新扩展</span>
            </button>
            <button
              type="button"
              onClick={() => void onRefreshAllCredits()}
              className="flex h-7 flex-1 items-center justify-center gap-1 rounded border border-slate-200 bg-white px-2 text-[11.5px] font-medium text-slate-700 hover:bg-slate-100"
            >
              <RefreshCw className="h-3 w-3 text-slate-500" />
              <span>刷新全部积分</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
