import { VIDS_DAILY_LIMIT_RE } from '../shared/browser-prompts.js';
import {
  planFlowTaskExecution,
  type FlowExecutionPlan,
  type FlowPolicyContextInput,
} from './execution-planner.js';
import {
  estimateGenerationCredits,
  findModelSpec,
  isUnlimitedFlowModelId,
  resolveEffectiveFlowModelPolicy,
  type FlowModelId,
  type PlatformId,
  type PlatformModelSpec,
  type VideoResolution,
} from '../shared/platform-models.js';
import type {
  BrowserWorkerState,
  VideoSegment,
  WorkerVisualState,
} from '../shared/types.js';
import type { AccountCreditLedger } from './credit-ledger.js';

export interface FlowClusterPolicyContext {
  flowPrimaryModelId: FlowModelId;
  flowFallbackModelId: FlowModelId | null;
  ultraLockUnlimitedFlowModel?: boolean;
  modelSpecs?: ReadonlyArray<PlatformModelSpec>;
}

export interface SchedulableTask {
  segment: VideoSegment;
  projectId: string;
  projectOrderIndex?: number;
  platform: PlatformId;
  modelSpec: PlatformModelSpec;
  resolution?: VideoResolution;
  outputsPerPrompt?: number;
  estimatedCredits: number;
  startAssetSha256: string | null;
  endAssetSha256: string | null;
}

/**
 * Resolve the maximum clip duration (in seconds) that a Flow worker can generate
 * under its effective model policy (accounting for per-browser lock, Ultra unlimited hard-lock,
 * and live probed duration controls).
 */
export function getWorkerMaxFlowDurationSec(
  worker: Pick<BrowserWorkerState, 'services' | 'flowModelLock'>,
  flowPolicy?: FlowClusterPolicyContext,
  targetModelId?: FlowModelId,
): number {
  const flowSvc = worker.services?.flow;
  const specs = flowPolicy?.modelSpecs;
  const probed = flowSvc?.probedModels ?? [];

  const maxForModel = (modelId: FlowModelId): number => {
    if (flowSvc?.activeModelId === modelId && flowSvc.hasDurationControl === false) {
      return flowSvc.activeDurationSec ?? 8;
    }
    const probedItem = probed.find((m) => m.id === modelId);
    if (probedItem?.hasDurationControl === false) {
      return probedItem.supportedDurations?.[0] ?? 8;
    }
    if (probedItem?.supportedDurations && probedItem.supportedDurations.length > 0) {
      return Math.max(...probedItem.supportedDurations);
    }
    const spec = findModelSpec(modelId, specs);
    return spec.supportedDurations.length > 0
      ? Math.max(...spec.supportedDurations)
      : spec.defaultDurationSec;
  };

  if (targetModelId && isUnlimitedFlowModelId(targetModelId, specs)) {
    return maxForModel(targetModelId);
  }

  if (flowPolicy) {
    const eff = resolveEffectiveFlowModelPolicy({
      flowPrimaryModelId: flowPolicy.flowPrimaryModelId,
      flowFallbackModelId: flowPolicy.flowFallbackModelId,
      ultraLockUnlimitedFlowModel: flowPolicy.ultraLockUnlimitedFlowModel,
      modelSpecs: specs,
      flowModelLock: worker.flowModelLock ?? null,
      planTier: flowSvc?.planTier ?? 'unknown',
      probedModels: probed,
    });
    if (eff.locked) {
      return maxForModel(eff.primaryModelId);
    }
    if (targetModelId) {
      return maxForModel(targetModelId);
    }
    const candidateModels: FlowModelId[] = [eff.primaryModelId];
    if (eff.fallbackModelId && eff.fallbackModelId !== eff.primaryModelId) {
      candidateModels.push(eff.fallbackModelId);
    }
    if (probed.length > 0) {
      const avail = candidateModels.filter((id) =>
        probed.some((m) => m.available && m.id === id),
      );
      if (avail.length > 0) {
        return Math.max(...avail.map(maxForModel));
      }
    }
    if (flowSvc?.activeModelId && candidateModels.includes(flowSvc.activeModelId)) {
      return maxForModel(flowSvc.activeModelId);
    }
    return maxForModel(eff.primaryModelId);
  }

  if (worker.flowModelLock) {
    return maxForModel(worker.flowModelLock);
  }
  if (flowSvc?.hasDurationControl === false) {
    return flowSvc.activeDurationSec ?? 8;
  }
  if (flowSvc?.activeModelId) {
    return maxForModel(flowSvc.activeModelId);
  }
  return 10;
}

/**
 * Resolve the actual credit cost required when `worker` runs `task` by delegating to
 * the single authoritative `planFlowTaskExecution` planner.
 */
export function resolveWorkerEffectiveCredits(
  worker: Pick<BrowserWorkerState, 'services' | 'flowModelLock' | 'supportsTabWorkers'>,
  task: Pick<
    SchedulableTask,
    'platform' | 'modelSpec' | 'resolution' | 'outputsPerPrompt' | 'estimatedCredits' | 'segment'
  >,
  opts: {
    isVidsOverflow?: boolean;
    overflowCreditsCost?: number;
    flowPolicy?: FlowClusterPolicyContext;
    overflowModelId?: FlowModelId;
  } = {},
): number {
  const isVidsOverflow = Boolean(opts.isVidsOverflow);
  if (task.platform !== 'flow' && !isVidsOverflow) {
    return 0;
  }
  const plan = planFlowTaskExecution({
    worker,
    task,
    flowPolicy: opts.flowPolicy as FlowPolicyContextInput | undefined,
    isVidsOverflow,
    overflowModelId: opts.overflowModelId,
    overflowCreditsCost: opts.overflowCreditsCost,
  });
  return plan.effectiveCost;
}

export interface ComputeWorkerVisualStateOptions {
  worker: Pick<
    BrowserWorkerState,
    | 'email'
    | 'pageMode'
    | 'online'
    | 'supportsTabWorkers'
    | 'services'
    | 'flowModelLock'
    | 'activeSegmentId'
    | 'lastHeartbeatAt'
    | 'visualState'
    | 'creditsBalance'
    | 'creditsReserved'
    | 'cooldownUntil'
  >;
  ledger?: AccountCreditLedger;
  /** Minimum credits required for the active paid Flow workload (default 1 when omitted). */
  minRequiredCredits?: number;
  flowPolicy?: FlowClusterPolicyContext;
  now?: number;
  workerLeaseTimeoutMs?: number;
}

export interface WorkerEligibilityContext {
  worker: BrowserWorkerState;
  task: SchedulableTask;
  ledger: AccountCreditLedger;
  now?: number;
  allowVidsOverflowToFlow?: boolean;
  hasIdleEligibleVidsWorker?: boolean;
  hasDurationCapableFlowWorker?: boolean;
  flowPolicy?: FlowClusterPolicyContext;
  /** Optional Flow model ID used when a Vids task overflows onto Flow. */
  overflowModelId?: FlowModelId;
  /** Optional credit cost override when a Vids task overflows onto a Flow worker. */
  overflowCreditsCost?: number;
  workerLeaseTimeoutMs?: number;
  /** Used by unschedulable-pool diagnostics to test compatibility ignoring transient busy/cooldown state. */
  ignoreCooldown?: boolean;
  ignoreBusy?: boolean;
}

export type WorkerClaimReason =
  | 'eligible'
  | 'eligible_vids_overflow'
  | 'segment_not_pending'
  | 'worker_offline'
  | 'worker_busy'
  | 'account_cooldown'
  | 'credits_depleted_silent'
  | 'balance_not_probed'
  | 'platform_mismatch'
  | 'service_not_ready'
  | 'vids_worker_available'
  | 'end_frame_unsupported'
  | 'project_model_unavailable'
  | 'worker_locked_to_other_model'
  | 'locked_model_unavailable'
  | 'duration_capable_worker_available';

export interface WorkerClaimEligibility {
  eligible: boolean;
  /** True ONLY when skipped silently due to known insufficient credits (zero alert / zero failure). */
  silentSkip: boolean;
  /** True when Flow balance has not been probed yet (`balance === null`). */
  needsBalanceProbe: boolean;
  isVidsOverflow: boolean;
  visualState: WorkerVisualState;
  reason: WorkerClaimReason;
  executionPlan?: FlowExecutionPlan | null;
}

export interface SelectBestSegmentOptions {
  worker: BrowserWorkerState;
  candidates: ReadonlyArray<SchedulableTask>;
  ledger: AccountCreditLedger;
  allWorkers?: ReadonlyArray<BrowserWorkerState>;
  allowVidsOverflowToFlow?: boolean;
  overflowModelId?: FlowModelId;
  overflowCreditsCost?: number;
  flowPolicy?: FlowClusterPolicyContext;
  now?: number;
  workerLeaseTimeoutMs?: number;
}

export interface SelectedSegmentResult {
  task: SchedulableTask | null;
  score: number;
  affinityHits: number;
  eligibility: WorkerClaimEligibility | null;
  workerVisualState: WorkerVisualState;
  silentSkipCount: number;
  needsBalanceProbe: boolean;
}

export type AutomationFailureCategory =
  | 'account_cooldown'
  | 'transient_retry'
  | 'terminal_segment_error';

export interface AutomationFailureClassification {
  category: AutomationFailureCategory;
  returnToPool: boolean;
  punishAccount: boolean;
  recommendedCooldownMs: number;
  markSegmentFailed: boolean;
  reasonCode: string;
  diagnosticMessage?: string;
}

const DEFAULT_COOLDOWN_MS = 15 * 60_000;

function isWorkerTimedOut(
  lastHeartbeatAt: number,
  now: number,
  leaseTimeoutMs?: number,
): boolean {
  if (leaseTimeoutMs === undefined || !Number.isFinite(leaseTimeoutMs)) {
    return false;
  }
  return now - lastHeartbeatAt > leaseTimeoutMs;
}

export function isWorkerInCooldown(
  worker: Pick<BrowserWorkerState, 'email' | 'cooldownUntil' | 'services'>,
  ledger: AccountCreditLedger | undefined,
  now: number,
  platform?: PlatformId,
): boolean {
  if (platform) {
    if (ledger?.isInCooldown(worker.email, now, platform)) {
      return true;
    }
    const svcCd = worker.services?.[platform]?.cooldownUntil;
    if (svcCd !== null && svcCd !== undefined && svcCd > now) {
      return true;
    }
    // Only fall back to legacy worker.cooldownUntil when no platform-scoped cooldowns exist
    // in either the ledger or worker.services (prevents Vids cooldown from blocking Flow).
    const hasScopedLedger = Boolean(
      ledger?.isInCooldown(worker.email, now, 'flow') ||
        ledger?.isInCooldown(worker.email, now, 'vids'),
    );
    const flowSvcCd = worker.services?.flow?.cooldownUntil;
    const vidsSvcCd = worker.services?.vids?.cooldownUntil;
    const hasScopedService = Boolean(
      (flowSvcCd !== null && flowSvcCd !== undefined && flowSvcCd > now) ||
        (vidsSvcCd !== null && vidsSvcCd !== undefined && vidsSvcCd > now),
    );
    if (!hasScopedLedger && !hasScopedService) {
      return worker.cooldownUntil !== null && worker.cooldownUntil > now;
    }
    return false;
  }
  if (ledger?.isInCooldown(worker.email, now)) {
    return true;
  }
  const flowSvcCd = worker.services?.flow?.cooldownUntil;
  const vidsSvcCd = worker.services?.vids?.cooldownUntil;
  if (
    (flowSvcCd !== null && flowSvcCd !== undefined && flowSvcCd > now) ||
    (vidsSvcCd !== null && vidsSvcCd !== undefined && vidsSvcCd > now)
  ) {
    return true;
  }
  return worker.cooldownUntil !== null && worker.cooldownUntil > now;
}

function readEffectiveCreditView(
  worker: Pick<
    BrowserWorkerState,
    'email' | 'creditsBalance' | 'creditsReserved'
  >,
  ledger: AccountCreditLedger | undefined,
): { balance: number | null; available: number | null } {
  if (ledger) {
    const ledgerBalance = ledger.getBalance(worker.email);
    if (ledgerBalance !== null) {
      return {
        balance: ledgerBalance,
        available: ledger.getAvailableCredits(worker.email),
      };
    }
  }
  if (worker.creditsBalance === null) {
    return { balance: null, available: null };
  }
  const reserved = ledger
    ? Math.max(worker.creditsReserved, ledger.getReservedCredits(worker.email))
    : worker.creditsReserved;
  return {
    balance: worker.creditsBalance,
    available: Math.max(0, worker.creditsBalance - reserved),
  };
}

function resolveWorkerPlatformCapabilities(
  worker: Pick<BrowserWorkerState, 'pageMode' | 'supportsTabWorkers' | 'services'>,
  ignoreQuotaCooldown = false,
): { hasFlow: boolean; hasVids: boolean } {
  if (worker.supportsTabWorkers) {
    const isFlowQuotaPaused =
      ignoreQuotaCooldown &&
      worker.services.flow.status === 'error' &&
      worker.services.flow.errorCode === 'QUOTA_FULL';
    const isVidsQuotaPaused =
      ignoreQuotaCooldown &&
      worker.services.vids.status === 'error' &&
      worker.services.vids.errorCode === 'QUOTA_FULL';
    return {
      hasFlow:
        worker.services.flow.enabled &&
        (worker.services.flow.status === 'ready' || isFlowQuotaPaused) &&
        worker.services.flow.tabId !== null,
      hasVids:
        worker.services.vids.enabled &&
        (worker.services.vids.status === 'ready' || isVidsQuotaPaused) &&
        worker.services.vids.tabId !== null,
    };
  }
  return {
    hasFlow: worker.pageMode === 'flow',
    hasVids: worker.pageMode === 'vids',
  };
}

/**
 * Determine whether any connected Vids worker is currently idle, online, and not in cooldown.
 */
export function hasIdleEligibleVidsWorker(
  workers: ReadonlyArray<BrowserWorkerState>,
  ledger: AccountCreditLedger,
  now = Date.now(),
  workerLeaseTimeoutMs?: number,
): boolean {
  for (const w of workers) {
    const caps = resolveWorkerPlatformCapabilities(w);
    if (!caps.hasVids) continue;
    if (w.visualState === 'offline' || !w.online) continue;
    if (isWorkerTimedOut(w.lastHeartbeatAt, now, workerLeaseTimeoutMs)) {
      continue;
    }
    if (w.activeSegmentId !== null) continue;
    if (isWorkerInCooldown(w, ledger, now, 'vids')) continue;
    return true;
  }
  return false;
}

/**
 * Determine whether any connected healthy Flow worker in the cluster (idle OR busy)
 * can run `task` at its full `targetDurationSec` without truncating down to fixed 8s.
 */
export function hasAvailableDurationCapableFlowWorker(
  workers: ReadonlyArray<BrowserWorkerState>,
  task: SchedulableTask,
  ledger: AccountCreditLedger,
  opts: {
    excludeClientId?: string;
    flowPolicy?: FlowClusterPolicyContext;
    overflowCreditsCost?: number;
    now?: number;
    workerLeaseTimeoutMs?: number;
  } = {},
): boolean {
  const now = opts.now ?? Date.now();
  const targetDur = task.segment.targetDurationSec;
  for (const w of workers) {
    if (opts.excludeClientId && w.clientId === opts.excludeClientId) continue;
    const caps = resolveWorkerPlatformCapabilities(w);
    if (!caps.hasFlow) continue;
    if (w.visualState === 'offline' || !w.online) continue;
    if (isWorkerTimedOut(w.lastHeartbeatAt, now, opts.workerLeaseTimeoutMs)) continue;
    if (isWorkerInCooldown(w, ledger, now, 'flow')) continue;

    const isVidsOverflow = task.platform === 'vids';
    const plan = planFlowTaskExecution({
      worker: w,
      task,
      flowPolicy: opts.flowPolicy as FlowPolicyContextInput | undefined,
      isVidsOverflow,
      overflowCreditsCost: opts.overflowCreditsCost,
    });
    if (!plan.compatible) {
      continue;
    }

    const maxDur = getWorkerMaxFlowDurationSec(w, opts.flowPolicy, plan.modelId);
    if (maxDur < targetDur) continue;

    if (plan.effectiveCost > 0) {
      const { balance, available } = readEffectiveCreditView(w, ledger);
      if (balance !== null && balance < plan.effectiveCost) continue;
      if (w.activeSegmentId === null && available !== null && available < plan.effectiveCost) continue;
    }
    return true;
  }
  return false;
}

/**
 * Pure computation of a browser worker's visual badge state (`offline` | `busy` | `cooldown` | `depleted_silent` | `idle`).
 * Depleted Flow credits silently map to `'depleted_silent'` with zero error/alert state.
 */
export function computeWorkerVisualState(
  options: ComputeWorkerVisualStateOptions,
): WorkerVisualState {
  const { worker, ledger, workerLeaseTimeoutMs } = options;
  const now = options.now ?? Date.now();

  if (
    !worker.online ||
    worker.visualState === 'offline' ||
    isWorkerTimedOut(worker.lastHeartbeatAt, now, workerLeaseTimeoutMs)
  ) {
    return 'offline';
  }

  if (worker.activeSegmentId !== null) {
    return 'busy';
  }

  if (worker.supportsTabWorkers) {
    const flowEnabled = Boolean(worker.services?.flow?.enabled);
    const vidsEnabled = Boolean(worker.services?.vids?.enabled);
    if (!flowEnabled && !vidsEnabled) {
      if (isWorkerInCooldown(worker, ledger, now)) {
        return 'cooldown';
      }
    } else {
      const flowInCd = flowEnabled && isWorkerInCooldown(worker, ledger, now, 'flow');
      const vidsInCd = vidsEnabled && isWorkerInCooldown(worker, ledger, now, 'vids');
      const anyEnabledInCd = flowInCd || vidsInCd;
      const allEnabledInCd =
        (!flowEnabled || flowInCd) && (!vidsEnabled || vidsInCd) && anyEnabledInCd;
      const flowReady =
        flowEnabled &&
        worker.services.flow.status === 'ready' &&
        worker.services.flow.tabId !== null &&
        !flowInCd;
      const vidsReady =
        vidsEnabled &&
        worker.services.vids.status === 'ready' &&
        worker.services.vids.tabId !== null &&
        !vidsInCd;
      const hasOtherReadyPlatform = flowReady || vidsReady;
      if (allEnabledInCd || (anyEnabledInCd && !hasOtherReadyPlatform)) {
        return 'cooldown';
      }
    }
  } else if (isWorkerInCooldown(worker, ledger, now, worker.pageMode)) {
    return 'cooldown';
  }

  const caps = resolveWorkerPlatformCapabilities(worker);
  if (caps.hasFlow) {
    const flowSvc = worker.services?.flow;
    const effPolicy = options.flowPolicy
      ? resolveEffectiveFlowModelPolicy({
          flowPrimaryModelId: options.flowPolicy.flowPrimaryModelId,
          flowFallbackModelId: options.flowPolicy.flowFallbackModelId,
          ultraLockUnlimitedFlowModel: options.flowPolicy.ultraLockUnlimitedFlowModel,
          modelSpecs: options.flowPolicy.modelSpecs,
          flowModelLock: worker.flowModelLock ?? null,
          planTier: flowSvc?.planTier ?? 'unknown',
          probedModels: flowSvc?.probedModels,
        })
      : null;

    const isUnlimitedActive = effPolicy
      ? effPolicy.requireZeroCredits ||
        (!effPolicy.locked &&
          (flowSvc?.activeModelCost === 0 ||
            isUnlimitedFlowModelId(flowSvc?.activeModelId, options.flowPolicy?.modelSpecs)))
      : flowSvc?.activeModelCost === 0 ||
        isUnlimitedFlowModelId(flowSvc?.activeModelId) ||
        isUnlimitedFlowModelId(worker.flowModelLock);
    const minRequired = isUnlimitedActive
      ? 0
      : options.minRequiredCredits !== undefined
        ? Math.max(0, options.minRequiredCredits)
        : 1;
    if (minRequired > 0) {
      const { balance, available } = readEffectiveCreditView(worker, ledger);
      if (balance !== null && available !== null && available < minRequired) {
        return 'depleted_silent';
      }
    }
  }

  return 'idle';
}

/**
 * Evaluate whether `worker` is eligible to claim `task` in the pull-based scheduler.
 *
 * Critical guarantees:
 * - Known insufficient credits on credit-billed models produce `{ eligible: false, silentSkip: true, visualState: 'depleted_silent' }`
 *   with ZERO error state, ZERO alert, and ZERO failure increment.
 * - Unprobed balance (`balance === null`) yields `{ eligible: false, silentSkip: false, needsBalanceProbe: true, visualState: 'idle' }`.
 * - Active cooldown yields `{ eligible: false, visualState: 'cooldown' }`.
 * - Vids workers never claim Flow tasks or tasks with `endAssetId !== null`.
 * - Flow workers claim Flow tasks, and only accept Vids overflow when `allowVidsOverflowToFlow === true`
 *   AND no idle eligible Vids worker is available.
 */
export function canWorkerClaimTask(
  ctx: WorkerEligibilityContext,
): WorkerClaimEligibility {
  const { worker, task, ledger } = ctx;
  const now = ctx.now ?? Date.now();

  if (
    !worker.online ||
    worker.visualState === 'offline' ||
    isWorkerTimedOut(worker.lastHeartbeatAt, now, ctx.workerLeaseTimeoutMs)
  ) {
    return {
      eligible: false,
      silentSkip: false,
      needsBalanceProbe: false,
      isVidsOverflow: false,
      visualState: 'offline',
      reason: 'worker_offline',
    };
  }

  if (!ctx.ignoreBusy && worker.activeSegmentId !== null) {
    return {
      eligible: false,
      silentSkip: false,
      needsBalanceProbe: false,
      isVidsOverflow: false,
      visualState: 'busy',
      reason: 'worker_busy',
    };
  }

  if (task.segment.status !== 'pending') {
    return {
      eligible: false,
      silentSkip: false,
      needsBalanceProbe: false,
      isVidsOverflow: false,
      visualState: computeWorkerVisualState({
        worker,
        ledger,
        minRequiredCredits:
          task.modelSpec.quotaType === 'credits' ? task.estimatedCredits : 0,
        flowPolicy: ctx.flowPolicy,
        now,
        workerLeaseTimeoutMs: ctx.workerLeaseTimeoutMs,
      }),
      reason: 'segment_not_pending',
    };
  }

  const workerVisual = computeWorkerVisualState({
    worker,
    ledger,
    minRequiredCredits:
      task.modelSpec.quotaType === 'credits' ? task.estimatedCredits : 0,
    flowPolicy: ctx.flowPolicy,
    now,
    workerLeaseTimeoutMs: ctx.workerLeaseTimeoutMs,
  });

  const caps = resolveWorkerPlatformCapabilities(worker, Boolean(ctx.ignoreCooldown));
  let isVidsOverflow = false;
  if (task.platform === 'vids') {
    if (caps.hasVids) {
      if (!ctx.ignoreCooldown && isWorkerInCooldown(worker, ledger, now, 'vids')) {
        return {
          eligible: false,
          silentSkip: false,
          needsBalanceProbe: false,
          isVidsOverflow: false,
          visualState: workerVisual,
          reason: 'account_cooldown',
        };
      }
      if (task.segment.endAssetId !== null) {
        return {
          eligible: false,
          silentSkip: false,
          needsBalanceProbe: false,
          isVidsOverflow: false,
          visualState: workerVisual,
          reason: 'end_frame_unsupported',
        };
      }
    } else if (caps.hasFlow) {
      if (!ctx.allowVidsOverflowToFlow) {
        if (!ctx.ignoreCooldown && isWorkerInCooldown(worker, ledger, now, 'vids')) {
          return {
            eligible: false,
            silentSkip: false,
            needsBalanceProbe: false,
            isVidsOverflow: false,
            visualState: workerVisual,
            reason: 'account_cooldown',
          };
        }
        return {
          eligible: false,
          silentSkip: false,
          needsBalanceProbe: false,
          isVidsOverflow: false,
          visualState: workerVisual,
          reason: 'platform_mismatch',
        };
      }
      if (ctx.hasIdleEligibleVidsWorker) {
        return {
          eligible: false,
          silentSkip: false,
          needsBalanceProbe: false,
          isVidsOverflow: false,
          visualState: workerVisual,
          reason: 'vids_worker_available',
        };
      }
      isVidsOverflow = true;
    } else {
      if (!ctx.ignoreCooldown && isWorkerInCooldown(worker, ledger, now, 'vids')) {
        return {
          eligible: false,
          silentSkip: false,
          needsBalanceProbe: false,
          isVidsOverflow: false,
          visualState: workerVisual,
          reason: 'account_cooldown',
        };
      }
      return {
        eligible: false,
        silentSkip: false,
        needsBalanceProbe: false,
        isVidsOverflow: false,
        visualState: workerVisual,
        reason: worker.supportsTabWorkers && worker.services.vids.enabled ? 'service_not_ready' : 'platform_mismatch',
      };
    }
  } else {
    // task.platform === 'flow'
    if (!caps.hasFlow) {
      if (!ctx.ignoreCooldown && isWorkerInCooldown(worker, ledger, now, 'flow')) {
        return {
          eligible: false,
          silentSkip: false,
          needsBalanceProbe: false,
          isVidsOverflow: false,
          visualState: workerVisual,
          reason: 'account_cooldown',
        };
      }
      return {
        eligible: false,
        silentSkip: false,
        needsBalanceProbe: false,
        isVidsOverflow: false,
        visualState: workerVisual,
        reason: worker.supportsTabWorkers ? 'service_not_ready' : 'platform_mismatch',
      };
    }
  }

  const targetCooldownPlatform: PlatformId = isVidsOverflow ? 'flow' : task.platform;
  if (!ctx.ignoreCooldown && isWorkerInCooldown(worker, ledger, now, targetCooldownPlatform)) {
    return {
      eligible: false,
      silentSkip: false,
      needsBalanceProbe: false,
      isVidsOverflow,
      visualState: workerVisual,
      reason: 'account_cooldown',
    };
  }

  const isFlowExecution = task.platform === 'flow' || isVidsOverflow;
  let executionPlan: FlowExecutionPlan | null = null;
  if (isFlowExecution) {
    executionPlan = planFlowTaskExecution({
      worker,
      task,
      flowPolicy: ctx.flowPolicy as FlowPolicyContextInput | undefined,
      isVidsOverflow,
      overflowModelId: ctx.overflowModelId,
      overflowCreditsCost: ctx.overflowCreditsCost,
    });

    if (!executionPlan.compatible) {
      return {
        eligible: false,
        silentSkip: false,
        needsBalanceProbe: false,
        isVidsOverflow,
        visualState: 'idle',
        reason: executionPlan.rejectionReason ?? 'locked_model_unavailable',
        executionPlan,
      };
    }

    // Mixed-run anti-truncation: never assign >8s segments to a fixed-8s browser when a 9-10s browser is available.
    if (task.segment.targetDurationSec > 8 && ctx.hasDurationCapableFlowWorker) {
      const workerMaxDur = getWorkerMaxFlowDurationSec(
        worker,
        ctx.flowPolicy,
        executionPlan.modelId,
      );
      if (workerMaxDur < task.segment.targetDurationSec) {
        return {
          eligible: false,
          silentSkip: false,
          needsBalanceProbe: false,
          isVidsOverflow,
          visualState: 'idle',
          reason: 'duration_capable_worker_available',
          executionPlan,
        };
      }
    }
  }

  const effectiveCost = executionPlan ? executionPlan.effectiveCost : 0;
  const requiresCreditsCheck =
    (task.modelSpec.quotaType === 'credits' || isVidsOverflow) &&
    effectiveCost > 0;

  if (requiresCreditsCheck) {
    const { balance, available } = readEffectiveCreditView(worker, ledger);
    if (balance === null) {
      return {
        eligible: false,
        silentSkip: false,
        needsBalanceProbe: true,
        isVidsOverflow,
        visualState: 'idle',
        reason: 'balance_not_probed',
        executionPlan,
      };
    }
    if (available === null || available < effectiveCost) {
      return {
        eligible: false,
        silentSkip: true,
        needsBalanceProbe: false,
        isVidsOverflow,
        visualState: 'depleted_silent',
        reason: 'credits_depleted_silent',
        executionPlan,
      };
    }
  }

  return {
    eligible: true,
    silentSkip: false,
    needsBalanceProbe: false,
    isVidsOverflow,
    visualState: 'idle',
    reason: isVidsOverflow ? 'eligible_vids_overflow' : 'eligible',
    executionPlan,
  };
}

function scoreAssetAffinity(
  task: SchedulableTask,
  uploadedSet: ReadonlySet<string>,
): { hits: number; score: number } {
  const uniqueHashes: string[] = [];
  if (task.startAssetSha256) {
    uniqueHashes.push(task.startAssetSha256);
  }
  if (
    task.endAssetSha256 &&
    task.endAssetSha256 !== task.startAssetSha256
  ) {
    uniqueHashes.push(task.endAssetSha256);
  }

  if (uniqueHashes.length === 0) {
    return { hits: 0, score: 0 };
  }

  let hits = 0;
  for (const hash of uniqueHashes) {
    if (uploadedSet.has(hash)) {
      hits++;
    }
  }

  // Reward every already-uploaded asset hash, plus a full-cache bonus when zero uploads are needed.
  const allCachedBonus = hits === uniqueHashes.length ? 20 : 0;
  return {
    hits,
    score: hits * 100 + allCachedBonus,
  };
}

const TAIL_CREDIT_MAX_AVAILABLE = 50;

/**
 * Small tie-breaker (`+1`..`+10`) when remaining credits are finite and small,
 * preferring segments that cleanly consume tail credits without ever overriding
 * platform match (+1000) or asset affinity (+20 / +100).
 */
function scoreTailCreditBestFit(
  effectiveCost: number,
  available: number | null,
): number {
  if (
    available === null ||
    !Number.isFinite(available) ||
    available <= 0 ||
    available > TAIL_CREDIT_MAX_AVAILABLE ||
    effectiveCost <= 0 ||
    effectiveCost > available
  ) {
    return 0;
  }
  return Math.max(1, Math.min(10, Math.round((effectiveCost / available) * 10)));
}

/**
 * Pull-based selector: picks the highest-scoring eligible pending segment for `worker`,
 * preferring native platform matches and segments whose start/end asset hashes are already
 * uploaded in `worker.uploadedAssetHashes` (minimizing redundant browser uploads).
 */
export function selectBestSegmentForWorker(
  options: SelectBestSegmentOptions,
): SelectedSegmentResult {
  const { worker, candidates, ledger } = options;
  const now = options.now ?? Date.now();
  const vidsIdleAvailable = options.allWorkers
    ? hasIdleEligibleVidsWorker(
        options.allWorkers,
        ledger,
        now,
        options.workerLeaseTimeoutMs,
      )
    : false;

  const uploadedSet = new Set(worker.uploadedAssetHashes);
  const { available: availableCredits } = readEffectiveCreditView(worker, ledger);

  let bestTask: SchedulableTask | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;
  let bestAffinityHits = 0;
  let bestEligibility: WorkerClaimEligibility | null = null;

  let silentSkipCount = 0;
  let needsBalanceProbe = false;
  let observedNonIdleVisual: WorkerVisualState | null = null;

  for (const candidate of candidates) {
    const hasDurationCapable =
      candidate.segment.targetDurationSec > 8 && options.allWorkers
        ? hasAvailableDurationCapableFlowWorker(options.allWorkers, candidate, ledger, {
            excludeClientId: worker.clientId,
            flowPolicy: options.flowPolicy,
            overflowCreditsCost: options.overflowCreditsCost,
            now,
            workerLeaseTimeoutMs: options.workerLeaseTimeoutMs,
          })
        : false;
    const eligibility = canWorkerClaimTask({
      worker,
      task: candidate,
      ledger,
      now,
      allowVidsOverflowToFlow: options.allowVidsOverflowToFlow,
      hasIdleEligibleVidsWorker: vidsIdleAvailable,
      hasDurationCapableFlowWorker: hasDurationCapable,
      flowPolicy: options.flowPolicy,
      overflowModelId: options.overflowModelId,
      overflowCreditsCost: options.overflowCreditsCost,
      workerLeaseTimeoutMs: options.workerLeaseTimeoutMs,
    });

    if (!eligibility.eligible) {
      if (eligibility.silentSkip) {
        silentSkipCount++;
      }
      if (eligibility.needsBalanceProbe) {
        needsBalanceProbe = true;
      }
      if (
        eligibility.visualState === 'offline' ||
        eligibility.visualState === 'busy' ||
        eligibility.visualState === 'cooldown'
      ) {
        observedNonIdleVisual = eligibility.visualState;
      }
      continue;
    }

    const platformBonus = eligibility.isVidsOverflow ? 0 : 1000;
    const affinity = scoreAssetAffinity(candidate, uploadedSet);
    const effectiveCost = eligibility.executionPlan
      ? eligibility.executionPlan.effectiveCost
      : resolveWorkerEffectiveCredits(worker, candidate, {
          isVidsOverflow: eligibility.isVidsOverflow,
          overflowModelId: options.overflowModelId,
          overflowCreditsCost: options.overflowCreditsCost,
          flowPolicy: options.flowPolicy,
        });
    const tailFitBonus = scoreTailCreditBestFit(effectiveCost, availableCredits);
    const totalScore = platformBonus + affinity.score + tailFitBonus;

    const isBetter =
      bestTask === null ||
      totalScore > bestScore ||
      (totalScore === bestScore &&
        (candidate.projectOrderIndex ?? 0) < (bestTask.projectOrderIndex ?? 0)) ||
      (totalScore === bestScore &&
        (candidate.projectOrderIndex ?? 0) === (bestTask.projectOrderIndex ?? 0) &&
        candidate.segment.segmentIndex < bestTask.segment.segmentIndex) ||
      (totalScore === bestScore &&
        (candidate.projectOrderIndex ?? 0) === (bestTask.projectOrderIndex ?? 0) &&
        candidate.segment.segmentIndex === bestTask.segment.segmentIndex &&
        candidate.segment.id < bestTask.segment.id);

    if (isBetter) {
      bestTask = candidate;
      bestScore = totalScore;
      bestAffinityHits = affinity.hits;
      bestEligibility = eligibility;
    }
  }

  if (bestTask) {
    return {
      task: bestTask,
      score: bestScore,
      affinityHits: bestAffinityHits,
      eligibility: bestEligibility,
      workerVisualState: 'idle',
      silentSkipCount,
      needsBalanceProbe,
    };
  }

  const workerVisualState: WorkerVisualState =
    observedNonIdleVisual ??
    (silentSkipCount > 0
      ? 'depleted_silent'
      : computeWorkerVisualState({
          worker,
          ledger,
          minRequiredCredits: 0,
          flowPolicy: options.flowPolicy,
          now,
          workerLeaseTimeoutMs: options.workerLeaseTimeoutMs,
        }));

  return {
    task: null,
    score: 0,
    affinityHits: 0,
    eligibility: null,
    workerVisualState,
    silentSkipCount,
    needsBalanceProbe,
  };
}

const TERMINAL_SEGMENT_PATTERNS: ReadonlyArray<RegExp> = [
  /policy/,
  /safety/,
  /prompt[_\s-]?rejected/,
  /content[_\s-]?policy/,
  /violat/,
  /unsafe/,
  /inappropriate/,
  /harmful/,
  /prohibited/,
  /nsfw/,
  /guidelines/,
  /invalid[_\s-]?prompt/,
  /prompt\s+too\s+long/,
  /image[_\s-]?rejected/,
  /unsupported[_\s-]?aspect/,
  /审核不通过/,
  /违规/,
  /敏感词/,
  /内容不符合/,
  /被拦截/,
];

const COOLDOWN_RULES: ReadonlyArray<{
  code: string;
  pattern: RegExp;
  cooldownMultiplier?: number;
}> = [
  {
    code: 'vids_daily_limit',
    pattern: VIDS_DAILY_LIMIT_RE,
    cooldownMultiplier: 4,
  },
  {
    code: 'quota_exceeded',
    pattern:
      /quota[_\s-]?exceeded|hourly[_\s-]?limit|limit\s+reached|resource[_\s-]?exhausted|配额用完|配额不足|配额已达/,
  },
  {
    code: 'rate_limit_429',
    pattern: /\b429\b|too\s+many\s+requests|rate[_\s-]?limit/,
  },
  {
    code: 'auth_expired',
    pattern:
      /\b401\b|auth[_\s-]?expired|session[_\s-]?expired|unauthorized|unauthenticated|logged[_\s-]?out|login[_\s-]?required|servicelogin|sign\s+in|登录失效|未登录/,
  },
  {
    code: 'account_restricted',
    pattern:
      /\b403\b|account[_\s-]?restricted|permission[_\s-]?denied|suspended|banned|(?:account|user|login|sign[_\s-]?in)(?:[_\s-]+(?:is|was|has|been|temporarily|permanently))*[_\s-]*disabled|disabled[_\s-]+(?:account|user)|unusual\s+activity|alarm[_\s-]?detected|captcha|checkpoint|verification[_\s-]?required|异常活动|異常活動|不尋常的活動|账号受限|账号已停用|帐号已停用|风控/,
  },
];

const TRANSIENT_PATTERNS: ReadonlyArray<{
  code: string;
  pattern: RegExp;
  diagnosticMessage?: string;
}> = [
  {
    code: 'vids_submit_not_ready',
    pattern: /vids generate button (?:is (?:disabled|hidden|missing)|not found)/,
    diagnosticMessage: 'Vids 生成按钮尚不可用，未点击提交，将按临时页面故障处理。',
  },
  {
    code: 'duration_clamped',
    pattern: /flow[_\s-]?duration[_\s-]?clamped|duration[_\s-]?clamped/,
    diagnosticMessage: 'Flow 模型限制了目标时长，已自动释放任务以切换支持目标时长的节点或模型。',
  },
  {
    code: 'flow_tile_load_failed',
    pattern:
      /flow[_\s-]?tile[_\s-]?load[_\s-]?failed|无法加载视频|無法載入影片|视频加载失败|影片載入失敗|failed\s+to\s+load\s+video|unable\s+to\s+load\s+video/,
    diagnosticMessage: 'Flow 视频卡片加载失败（临时渲染/网络异常），将核查页面状态后自动重试。',
  },
  {
    code: 'flow_generation_failed',
    pattern:
      /flow[_\s-]?generation[_\s-]?failed|無法生成|无法生成|生成失败|生成失敗|generation\s+failed|something\s+went\s+wrong/,
    diagnosticMessage: 'Flow 返回临时生成失败提示，将核查页面状态后自动重试。',
  },
  {
    code: 'timeout',
    pattern: /timeout|timed\s*out|etimedout|ack[_\s-]?timeout|stall[_\s-]?timeout/,
  },
  {
    code: 'network_error',
    pattern:
      /network|econnreset|econnrefused|enetunreach|enotfound|fetch\s+failed|socket|disconnect|ws[_\s-]?closed|aborted/,
  },
  {
    code: 'server_5xx',
    pattern:
      /\b50[0234]\b|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout|temporarily\s+unavailable/,
  },
  {
    code: 'browser_transient',
    pattern: /extension\s+context\s+invalidated|stale[_\s-]?element|dom[_\s-]?not[_\s-]?ready|download[_\s-]?failed/,
  },
];

/**
 * Classify an automation error into:
 * - `account_cooldown`: 429 / 403 / 401 / quota_exceeded / vids_daily_limit / auth_expired / account_restricted
 *   (return task to pool + apply lightweight cooldown)
 * - `transient_retry`: network / timeout / 5xx / transient DOM or WS drop
 *   (return task to pool for retry without punishing account)
 * - `terminal_segment_error`: policy / prompt safety rejection
 *   (mark segment `failed` without punishing account)
 */
export function classifyAutomationFailure(
  errorCodeOrMessage: string,
  httpStatus?: number | null,
  defaultCooldownMs = DEFAULT_COOLDOWN_MS,
): AutomationFailureClassification {
  const msg = String(errorCodeOrMessage ?? '').trim().toLowerCase();
  const baseCooldown = Math.max(60_000, Math.round(defaultCooldownMs));

  // 0. Pre-submit model lock / 0-credit hard gate aborts MUST return the segment to queue (NEVER mark terminal failed).
  if (
    /flow[_\s-]?zero[_\s-]?credit[_\s-]?guard[_\s-]?blocked|flow[_\s-]?model[_\s-]?lock[_\s-]?mismatch|model[_\s-]?lock[_\s-]?blocked|0\s*分硬闸门|锁定模型复核/.test(
      msg,
    )
  ) {
    const isZeroGate = /zero[_\s-]?credit|0\s*分硬闸门/.test(msg);
    return {
      category: 'account_cooldown',
      returnToPool: true,
      punishAccount: true,
      recommendedCooldownMs: Math.min(baseCooldown, 3 * 60_000),
      markSegmentFailed: false,
      reasonCode: 'model_lock_blocked',
      diagnosticMessage: isZeroGate
        ? '提交前 0 分硬闸门拦截：该浏览器当前未选中 0 分无限刷模型或预计消耗 > 0，已中止提交（0 扣分）并退回队列由其他浏览器处理。'
        : '锁定模型校验未通过：该浏览器无法切到指定锁定模型，已中止提交并退回队列由其他浏览器处理。',
    };
  }

  // 1. Explicit content policy / prompt rejections fail the segment only (never punish healthy accounts).
  for (const re of TERMINAL_SEGMENT_PATTERNS) {
    if (re.test(msg)) {
      return {
        category: 'terminal_segment_error',
        returnToPool: false,
        punishAccount: false,
        recommendedCooldownMs: 0,
        markSegmentFailed: true,
        reasonCode: 'policy_or_prompt_rejected',
      };
    }
  }

  // 2. HTTP status codes signaling account quota / auth / restriction
  if (httpStatus === 429) {
    return {
      category: 'account_cooldown',
      returnToPool: true,
      punishAccount: true,
      recommendedCooldownMs: baseCooldown,
      markSegmentFailed: false,
      reasonCode: 'rate_limit_429',
    };
  }
  if (httpStatus === 401) {
    return {
      category: 'account_cooldown',
      returnToPool: true,
      punishAccount: true,
      recommendedCooldownMs: baseCooldown,
      markSegmentFailed: false,
      reasonCode: 'auth_expired',
    };
  }
  if (httpStatus === 403) {
    return {
      category: 'account_cooldown',
      returnToPool: true,
      punishAccount: true,
      recommendedCooldownMs: baseCooldown,
      markSegmentFailed: false,
      reasonCode: 'account_restricted',
    };
  }

  // 3. Message-based account cooldown signals (Vids daily quota, Flow quota, auth, unusual activity)
  for (const rule of COOLDOWN_RULES) {
    if (rule.pattern.test(msg)) {
      const multiplier = rule.cooldownMultiplier ?? 1;
      return {
        category: 'account_cooldown',
        returnToPool: true,
        punishAccount: true,
        recommendedCooldownMs: Math.round(baseCooldown * multiplier),
        markSegmentFailed: false,
        reasonCode: rule.code,
      };
    }
  }

  // 4. HTTP 5xx / 408 transient server errors
  if (
    httpStatus !== null &&
    httpStatus !== undefined &&
    ((httpStatus >= 500 && httpStatus < 600) || httpStatus === 408)
  ) {
    return {
      category: 'transient_retry',
      returnToPool: true,
      punishAccount: false,
      recommendedCooldownMs: 0,
      markSegmentFailed: false,
      reasonCode: httpStatus === 408 ? 'timeout' : `http_${httpStatus}`,
    };
  }

  // 5. Message-based transient errors
  for (const rule of TRANSIENT_PATTERNS) {
    if (rule.pattern.test(msg)) {
      return {
        category: 'transient_retry',
        returnToPool: true,
        punishAccount: false,
        recommendedCooldownMs: 0,
        markSegmentFailed: false,
        reasonCode: rule.code,
        ...(rule.diagnosticMessage ? { diagnosticMessage: rule.diagnosticMessage } : {}),
      };
    }
  }

  // Conservative default: return to pool for bounded retry without punishing account
  return {
    category: 'transient_retry',
    returnToPool: true,
    punishAccount: false,
    recommendedCooldownMs: 0,
    markSegmentFailed: false,
    reasonCode: 'transient_unknown',
  };
}

/**
 * Select the next higher supported duration tier (> `actualDurationSec`) for QA retry
 * compensation when a clip was clipped short or truncated at EOF, or `null` if the model
 * does not support any longer duration tier.
 */
export function resolveNextQaRetryDurationSec(
  actualDurationSec: number,
  currentTargetDurationSec: number,
  modelSpec: Pick<PlatformModelSpec, 'supportedDurations'>,
): number | null {
  const actual = Number.isFinite(actualDurationSec) && actualDurationSec > 0 ? actualDurationSec : 0;
  const target = Number.isFinite(currentTargetDurationSec) && currentTargetDurationSec > 0
    ? currentTargetDurationSec
    : actual;
  const sorted = [...modelSpec.supportedDurations]
    .filter((d) => Number.isFinite(d) && d > 0)
    .sort((a, b) => a - b);
  if (sorted.length === 0) return null;

  // If the delivered clip fell significantly short of `currentTargetDurationSec` (e.g. 6.0s for 8s),
  // retrying with `currentTargetDurationSec` (paired with pre-submit duration enforcement) already
  // provides > actualDurationSec without jumping straight to an expensive higher tier.
  if (actual > 0 && actual < target - 0.8) {
    const targetOrHigher = sorted.find((d) => d >= target && d > actual + 0.5);
    if (targetOrHigher !== undefined) return targetOrHigher;
  }

  const baseline = Math.max(actual, target);
  const nextHigher = sorted.find((d) => d > baseline + 0.5);
  return nextHigher ?? null;
}
