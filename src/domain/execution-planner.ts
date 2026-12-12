import {
  estimateGenerationCredits,
  findModelSpec,
  isRetiredFlowModelId,
  isUnlimitedFlowModelId,
  resolveEffectiveFlowModelPolicy,
  resolveSupportedDuration,
  type FlowModelId,
  type PlatformId,
  type PlatformModelSpec,
  type VideoResolution,
} from '../shared/platform-models.js';
import type { BrowserWorkerState, VideoSegment } from '../shared/types.js';

export interface FlowPolicyContextInput {
  flowPrimaryModelId: FlowModelId;
  flowFallbackModelId: FlowModelId | null;
  ultraLockUnlimitedFlowModel?: boolean;
  modelSpecs?: ReadonlyArray<PlatformModelSpec>;
}

export interface ExecutionPlanTaskInput {
  segment: Pick<VideoSegment, 'targetDurationSec'>;
  platform: PlatformId;
  modelSpec: PlatformModelSpec;
  resolution?: VideoResolution;
  outputsPerPrompt?: number;
}

export type FlowPlanRejectionReason =
  | 'project_model_unavailable'
  | 'locked_model_unavailable'
  | 'worker_locked_to_other_model';

export interface FlowExecutionPlan {
  compatible: boolean;
  rejectionReason: FlowPlanRejectionReason | null;
  modelId: FlowModelId;
  fallbackModelId: FlowModelId | null;
  lockedModel: boolean;
  requireZeroCredits: boolean;
  effectiveCost: number;
}

/**
 * Determine whether `modelId` is genuinely available on `worker` given its probed Flow menu
 * and account plan tier. Fails closed for unlimited/Ultra models when not yet probed.
 */
export function isFlowModelAvailableOnWorker(
  worker: Pick<BrowserWorkerState, 'services' | 'supportsTabWorkers'>,
  modelId: FlowModelId,
  modelSpecs?: ReadonlyArray<PlatformModelSpec>,
): boolean {
  const flowSvc = worker.services?.flow;
  const probed = flowSvc?.probedModels ?? [];
  if (probed.length > 0) {
    return probed.some((m) => m.available && m.id === modelId);
  }
  if (isUnlimitedFlowModelId(modelId, modelSpecs)) {
    const planTier = flowSvc?.planTier ?? 'unknown';
    if (planTier === 'ultra' || flowSvc?.activeModelId === modelId) {
      return true;
    }
    // Fail-closed for any real tab-worker browser or known non-Ultra plan tier.
    if (
      worker.supportsTabWorkers ||
      flowSvc?.status === 'ready' ||
      planTier === 'free' ||
      planTier === 'pro' ||
      planTier === 'plus'
    ) {
      return false;
    }
    return true;
  }
  return true;
}

/**
 * Resolve the exact positive credit cost (or 0 for unlimited models) required when `worker`
 * executes `modelId`. Never falls back to `task.estimatedCredits` on paid models so a
 * credit-billed browser with a different live duration/model never silently evaluates to 0.
 */
export function computeExactFlowExecutionCost(params: {
  worker: Pick<BrowserWorkerState, 'services'>;
  modelId: FlowModelId;
  taskModelId?: FlowModelId;
  taskEstimatedCredits?: number;
  resolution?: VideoResolution;
  durationSec: number;
  outputsPerPrompt?: number;
  modelSpecs?: ReadonlyArray<PlatformModelSpec>;
}): number {
  const { worker, modelId, modelSpecs } = params;
  if (isUnlimitedFlowModelId(modelId, modelSpecs)) {
    return 0;
  }

  const targetSpec = findModelSpec(modelId, modelSpecs);
  if (targetSpec.isUnlimited || targetSpec.quotaType !== 'credits') {
    return 0;
  }

  const flowSvc = worker.services?.flow;
  const targetResolution: VideoResolution = params.resolution ?? '720p';
  const targetOutputs = Math.max(1, Math.floor(params.outputsPerPrompt ?? 1));
  const snappedTargetDur = resolveSupportedDuration(params.durationSec, targetSpec);

  if (
    flowSvc?.status === 'ready' &&
    flowSvc.activeModelCost !== null &&
    flowSvc.activeModelCost !== undefined &&
    flowSvc.activeModelCost > 0
  ) {
    const modelMatches = flowSvc.activeModelId === targetSpec.id;
    const resMatches =
      flowSvc.activeResolution == null || flowSvc.activeResolution === targetResolution;
    const durMatches =
      flowSvc.activeDurationSec == null || flowSvc.activeDurationSec === snappedTargetDur;
    if (modelMatches && resMatches && durMatches) {
      return Math.max(1, Math.round(flowSvc.activeModelCost * targetOutputs));
    }
  }

  // Only allow task.estimatedCredits when worker hasn't probed Flow yet AND is running the exact same paid model.
  if (
    flowSvc?.status !== 'ready' &&
    params.taskModelId === targetSpec.id &&
    params.taskEstimatedCredits !== undefined &&
    params.taskEstimatedCredits > 0
  ) {
    return Math.max(1, Math.round(params.taskEstimatedCredits));
  }

  return Math.max(
    0,
    estimateGenerationCredits({
      modelId: targetSpec.id,
      resolution: targetResolution,
      durationSec: params.durationSec,
      outputsPerPrompt: targetOutputs,
      customSpecs: modelSpecs ?? [targetSpec],
      planTier: flowSvc?.planTier,
    }),
  );
}

/**
 * Single source of truth for Flow task execution planning across eligibility checks,
 * unschedulable diagnostics, credit reservation, and driver dispatch.
 */
export function planFlowTaskExecution(params: {
  worker: Pick<BrowserWorkerState, 'services' | 'flowModelLock' | 'supportsTabWorkers'>;
  task: ExecutionPlanTaskInput & { estimatedCredits?: number };
  flowPolicy?: FlowPolicyContextInput;
  isVidsOverflow?: boolean;
  overflowModelId?: FlowModelId;
  overflowCreditsCost?: number;
}): FlowExecutionPlan {
  const { worker, task, flowPolicy } = params;
  const isVidsOverflow = Boolean(params.isVidsOverflow);
  const specs = flowPolicy?.modelSpecs;
  const flowSvc = worker.services?.flow;
  const probed = flowSvc?.probedModels ?? [];

  const workerPolicy = flowPolicy
    ? resolveEffectiveFlowModelPolicy({
        flowPrimaryModelId: flowPolicy.flowPrimaryModelId,
        flowFallbackModelId: flowPolicy.flowFallbackModelId,
        ultraLockUnlimitedFlowModel: flowPolicy.ultraLockUnlimitedFlowModel,
        modelSpecs: specs,
        flowModelLock: worker.flowModelLock ?? null,
        planTier: flowSvc?.planTier ?? 'unknown',
        probedModels: probed,
      })
    : null;

  const requestedProjectModelId: FlowModelId = isVidsOverflow
    ? (params.overflowModelId ?? flowPolicy?.flowPrimaryModelId ?? 'omni_1_2_flash')
    : task.modelSpec.platform === 'flow'
      ? task.modelSpec.id
      : (flowPolicy?.flowPrimaryModelId ?? 'omni_1_2_flash');

  const projectRequiresUnlimited =
    !isVidsOverflow && isUnlimitedFlowModelId(requestedProjectModelId, specs);

  const rawExplicitLock =
    typeof worker.flowModelLock === 'string' &&
    worker.flowModelLock.trim().length > 0 &&
    !isRetiredFlowModelId(worker.flowModelLock)
      ? worker.flowModelLock.trim()
      : null;

  // Branch A: Project explicitly targets an unlimited/0-credit model -> NEVER spend paid credits on non-Ultra browsers.
  if (projectRequiresUnlimited) {
    if (rawExplicitLock && rawExplicitLock !== requestedProjectModelId) {
      return {
        compatible: false,
        rejectionReason: 'worker_locked_to_other_model',
        modelId: requestedProjectModelId,
        fallbackModelId: null,
        lockedModel: true,
        requireZeroCredits: true,
        effectiveCost: 0,
      };
    }
    if (!isFlowModelAvailableOnWorker(worker, requestedProjectModelId, specs)) {
      return {
        compatible: false,
        rejectionReason: 'project_model_unavailable',
        modelId: requestedProjectModelId,
        fallbackModelId: null,
        lockedModel: true,
        requireZeroCredits: true,
        effectiveCost: 0,
      };
    }
    return {
      compatible: true,
      rejectionReason: null,
      modelId: requestedProjectModelId,
      fallbackModelId: null,
      lockedModel: true,
      requireZeroCredits: true,
      effectiveCost: 0,
    };
  }

  // Branch B: Worker is strictly locked (explicit per-browser lock or Ultra hard-lock).
  if (workerPolicy?.locked || rawExplicitLock !== null) {
    const lockedId = workerPolicy?.locked ? workerPolicy.primaryModelId : rawExplicitLock!;
    const lockIsZero =
      workerPolicy?.requireZeroCredits ?? isUnlimitedFlowModelId(lockedId, specs);

    if (!isFlowModelAvailableOnWorker(worker, lockedId, specs)) {
      return {
        compatible: false,
        rejectionReason: 'locked_model_unavailable',
        modelId: lockedId,
        fallbackModelId: null,
        lockedModel: true,
        requireZeroCredits: lockIsZero,
        effectiveCost: 0,
      };
    }

    if (!lockIsZero && !isVidsOverflow && lockedId !== requestedProjectModelId) {
      return {
        compatible: false,
        rejectionReason: 'worker_locked_to_other_model',
        modelId: lockedId,
        fallbackModelId: null,
        lockedModel: true,
        requireZeroCredits: false,
        effectiveCost: 0,
      };
    }

    const effectiveCost = lockIsZero
      ? 0
      : computeExactFlowExecutionCost({
          worker,
          modelId: lockedId,
          taskModelId: task.modelSpec.id,
          taskEstimatedCredits: task.estimatedCredits,
          resolution: task.resolution,
          durationSec: task.segment.targetDurationSec,
          outputsPerPrompt: task.outputsPerPrompt,
          modelSpecs: specs,
        });

    return {
      compatible: true,
      rejectionReason: null,
      modelId: lockedId,
      fallbackModelId: null,
      lockedModel: true,
      requireZeroCredits: lockIsZero,
      effectiveCost,
    };
  }

  // Branch C: Unlocked worker executing a paid Flow project or Vids overflow.
  if (isFlowModelAvailableOnWorker(worker, requestedProjectModelId, specs)) {
    const matchesClusterPrimary = Boolean(
      flowPolicy && requestedProjectModelId === flowPolicy.flowPrimaryModelId,
    );
    const fallbackModelId = matchesClusterPrimary ? (flowPolicy?.flowFallbackModelId ?? null) : null;
    const lockedModel = !isVidsOverflow && !matchesClusterPrimary;
    const effectiveCost =
      isVidsOverflow && params.overflowCreditsCost !== undefined && !flowPolicy
        ? Math.max(0, params.overflowCreditsCost)
        : computeExactFlowExecutionCost({
            worker,
            modelId: requestedProjectModelId,
            taskModelId: task.modelSpec.id,
            taskEstimatedCredits: task.estimatedCredits,
            resolution: task.resolution,
            durationSec: task.segment.targetDurationSec,
            outputsPerPrompt: task.outputsPerPrompt,
            modelSpecs: specs,
          });

    return {
      compatible: true,
      rejectionReason: null,
      modelId: requestedProjectModelId,
      fallbackModelId,
      lockedModel,
      requireZeroCredits: false,
      effectiveCost,
    };
  }

  if (
    flowPolicy &&
    requestedProjectModelId === flowPolicy.flowPrimaryModelId &&
    flowPolicy.flowFallbackModelId &&
    isFlowModelAvailableOnWorker(worker, flowPolicy.flowFallbackModelId, specs)
  ) {
    const fbId = flowPolicy.flowFallbackModelId;
    const fbIsZero = isUnlimitedFlowModelId(fbId, specs);
    return {
      compatible: true,
      rejectionReason: null,
      modelId: fbId,
      fallbackModelId: null,
      lockedModel: false,
      requireZeroCredits: fbIsZero,
      effectiveCost: fbIsZero
        ? 0
        : computeExactFlowExecutionCost({
            worker,
            modelId: fbId,
            resolution: task.resolution,
            durationSec: task.segment.targetDurationSec,
            outputsPerPrompt: task.outputsPerPrompt,
            modelSpecs: specs,
          }),
    };
  }

  return {
    compatible: false,
    rejectionReason: 'project_model_unavailable',
    modelId: requestedProjectModelId,
    fallbackModelId: null,
    lockedModel: true,
    requireZeroCredits: false,
    effectiveCost: 0,
  };
}
