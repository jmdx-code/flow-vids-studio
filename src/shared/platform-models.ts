import { z } from 'zod';

export const PlatformIdSchema = z.enum(['flow', 'vids']);
export type PlatformId = z.infer<typeof PlatformIdSchema>;

export const FlowPlanTierSchema = z.enum(['ultra', 'pro', 'plus', 'free', 'unknown']);
export type FlowPlanTier = z.infer<typeof FlowPlanTierSchema>;

export const KNOWN_FLOW_MODEL_IDS = [
  'omni_1_2_flash',
  'veo_3_1_lite',
  'veo_3_1_lite_low_priority',
] as const;

export const RETIRED_FLOW_MODEL_IDS_LIST = [
  'omni_1_1_flash',
  'veo_3_1_fast',
  'veo_3_1_fast_low_priority',
  'veo_3_1_quality',
  'veo_2',
] as const;

export const RETIRED_FLOW_MODEL_IDS: ReadonlySet<string> = new Set(RETIRED_FLOW_MODEL_IDS_LIST);

export function isRetiredFlowModelId(modelId: string | null | undefined): boolean {
  return typeof modelId === 'string' && RETIRED_FLOW_MODEL_IDS.has(modelId.trim());
}

export const FlowModelIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((v) => v !== 'vids_default', 'Flow model id cannot be vids_default');
export type FlowModelId = z.infer<typeof FlowModelIdSchema>;

export const ModelIdSchema = z.string().trim().min(1).max(80);
export type ModelId = z.infer<typeof ModelIdSchema>;

export const VideoResolutionSchema = z.enum(['720p', '1080p']);
export type VideoResolution = z.infer<typeof VideoResolutionSchema>;

export const AspectRatioSchema = z.enum(['9:16', '16:9']);
export type AspectRatio = z.infer<typeof AspectRatioSchema>;

export const DurationCostMapSchema = z.record(z.string(), z.number().nonnegative());
export type DurationCostMap = z.infer<typeof DurationCostMapSchema>;

export const ResolutionCostTableSchema = z.object({
  '720p': DurationCostMapSchema,
  '1080p': DurationCostMapSchema,
});
export type ResolutionCostTable = z.infer<typeof ResolutionCostTableSchema>;

export const PlatformModelSpecSchema = z.object({
  id: ModelIdSchema,
  platform: PlatformIdSchema,
  displayName: z.string().min(1),
  quotaType: z.enum(['credits', 'daily_quota']),
  supportedDurations: z.array(z.number().int().min(3).max(15)).min(1),
  defaultDurationSec: z.number().int().min(3).max(15),
  supportsEndFrame: z.boolean(),
  supportsResolution: z.array(VideoResolutionSchema).min(1),
  /** Cost per single generated output, indexed by resolution -> stringified durationSec */
  creditCostByResolution: ResolutionCostTableSchema,
  /** Optional Ultra-tier discounted cost matrix (e.g. Veo 3.1 Lite: Pro 10 -> Ultra 5) */
  ultraCreditCostByResolution: ResolutionCostTableSchema.optional(),
  /** True for 0-credit unlimited / relaxed / lower-priority queues */
  isUnlimited: z.boolean().optional(),
  /** Marks retired or soon-to-be-retired legacy Flow models */
  deprecated: z.boolean().optional(),
  /** True when auto-registered dynamically from live Flow page DOM probing */
  isDynamic: z.boolean().optional(),
  /** Plan gate metadata for UI hints and routing */
  planRequirement: z.enum(['any', 'ultra']).optional(),
});
export type PlatformModelSpec = z.infer<typeof PlatformModelSpecSchema>;

export const DEFAULT_PLATFORM_MODEL_SPECS: ReadonlyArray<PlatformModelSpec> = [
  {
    id: 'omni_1_2_flash',
    platform: 'flow',
    displayName: 'Omni 1.2 Flash',
    quotaType: 'credits',
    supportedDurations: [3, 4, 5, 6, 7, 8, 9, 10],
    defaultDurationSec: 8,
    supportsEndFrame: true,
    supportsResolution: ['720p', '1080p'],
    creditCostByResolution: {
      '720p': { '3': 9, '4': 12, '5': 15, '6': 18, '7': 21, '8': 24, '9': 27, '10': 30 },
      '1080p': { '3': 18, '4': 24, '5': 30, '6': 36, '7': 42, '8': 48, '9': 54, '10': 60 },
    },
    planRequirement: 'any',
  },
  {
    id: 'veo_3_1_lite',
    platform: 'flow',
    displayName: 'Veo 3.1 - Lite',
    quotaType: 'credits',
    supportedDurations: [8],
    defaultDurationSec: 8,
    supportsEndFrame: true,
    supportsResolution: ['720p', '1080p'],
    creditCostByResolution: {
      '720p': { '8': 10 },
      '1080p': { '8': 20 },
    },
    ultraCreditCostByResolution: {
      '720p': { '8': 5 },
      '1080p': { '8': 10 },
    },
    planRequirement: 'any',
  },
  {
    id: 'veo_3_1_lite_low_priority',
    platform: 'flow',
    displayName: 'Veo 3.1 - Lite [Lower Priority · Ultra无限刷]',
    quotaType: 'credits',
    supportedDurations: [8],
    defaultDurationSec: 8,
    supportsEndFrame: true,
    supportsResolution: ['720p', '1080p'],
    creditCostByResolution: {
      '720p': { '8': 0 },
      '1080p': { '8': 0 },
    },
    isUnlimited: true,
    planRequirement: 'ultra',
  },
  {
    id: 'vids_default',
    platform: 'vids',
    displayName: 'Google Vids (Veo)',
    quotaType: 'daily_quota',
    supportedDurations: [3, 4, 5, 6, 7, 8, 9, 10],
    defaultDurationSec: 8,
    supportsEndFrame: false,
    supportsResolution: ['720p'],
    creditCostByResolution: {
      '720p': { '3': 0, '4': 0, '5': 0, '6': 0, '7': 0, '8': 0, '9': 0, '10': 0 },
      '1080p': { '3': 0, '4': 0, '5': 0, '6': 0, '7': 0, '8': 0, '9': 0, '10': 0 },
    },
  },
];

/**
 * Fallback specs strictly for read-only rendering/accounting of completed historical projects
 * created before these Flow models were retired. Never exposed in `DEFAULT_PLATFORM_MODEL_SPECS`
 * or active settings dropdowns.
 */
const RETIRED_FLOW_MODEL_FALLBACK_SPECS: ReadonlyArray<PlatformModelSpec> = [
  {
    id: 'omni_1_1_flash',
    platform: 'flow',
    displayName: 'Omni 1.1 Flash (已下架)',
    quotaType: 'credits',
    supportedDurations: [4, 6, 8, 10],
    defaultDurationSec: 8,
    supportsEndFrame: true,
    supportsResolution: ['720p', '1080p'],
    creditCostByResolution: {
      '720p': { '4': 7, '6': 10, '8': 12, '10': 15 },
      '1080p': { '4': 14, '6': 20, '8': 24, '10': 30 },
    },
    deprecated: true,
    planRequirement: 'any',
  },
  {
    id: 'veo_3_1_fast',
    platform: 'flow',
    displayName: 'Veo 3.1 - Fast (已下架)',
    quotaType: 'credits',
    supportedDurations: [8],
    defaultDurationSec: 8,
    supportsEndFrame: true,
    supportsResolution: ['720p', '1080p'],
    creditCostByResolution: {
      '720p': { '8': 12 },
      '1080p': { '8': 24 },
    },
    deprecated: true,
  },
  {
    id: 'veo_3_1_fast_low_priority',
    platform: 'flow',
    displayName: 'Veo 3.1 - Fast [Lower Priority] (已下架)',
    quotaType: 'credits',
    supportedDurations: [8],
    defaultDurationSec: 8,
    supportsEndFrame: true,
    supportsResolution: ['720p', '1080p'],
    creditCostByResolution: {
      '720p': { '8': 0 },
      '1080p': { '8': 0 },
    },
    isUnlimited: true,
    deprecated: true,
    planRequirement: 'ultra',
  },
  {
    id: 'veo_3_1_quality',
    platform: 'flow',
    displayName: 'Veo 3.1 - Quality (已下架)',
    quotaType: 'credits',
    supportedDurations: [8],
    defaultDurationSec: 8,
    supportsEndFrame: true,
    supportsResolution: ['720p', '1080p'],
    creditCostByResolution: {
      '720p': { '8': 50 },
      '1080p': { '8': 100 },
    },
    deprecated: true,
  },
  {
    id: 'veo_2',
    platform: 'flow',
    displayName: 'Veo 2 (已下架)',
    quotaType: 'credits',
    supportedDurations: [8],
    defaultDurationSec: 8,
    supportsEndFrame: true,
    supportsResolution: ['720p', '1080p'],
    creditCostByResolution: {
      '720p': { '8': 20 },
      '1080p': { '8': 40 },
    },
    deprecated: true,
  },
];

export function findModelSpec(
  modelId: ModelId,
  customSpecs?: ReadonlyArray<PlatformModelSpec>,
): PlatformModelSpec {
  const list = customSpecs && customSpecs.length > 0 ? customSpecs : DEFAULT_PLATFORM_MODEL_SPECS;
  return (
    list.find((m) => m.id === modelId) ??
    DEFAULT_PLATFORM_MODEL_SPECS.find((m) => m.id === modelId) ??
    RETIRED_FLOW_MODEL_FALLBACK_SPECS.find((m) => m.id === modelId) ??
    DEFAULT_PLATFORM_MODEL_SPECS[0]!
  );
}

export function isUnlimitedFlowModelId(
  modelId: ModelId | null | undefined,
  customSpecs?: ReadonlyArray<PlatformModelSpec>,
): boolean {
  if (!modelId || modelId === 'vids_default') return false;
  const norm = String(modelId).toLowerCase();
  if (
    norm.includes('low_priority') ||
    norm.includes('lower_priority') ||
    norm.includes('unlimited') ||
    norm.includes('relaxed')
  ) {
    return true;
  }
  const spec =
    customSpecs?.find((m) => m.id === modelId) ??
    DEFAULT_PLATFORM_MODEL_SPECS.find((m) => m.id === modelId) ??
    RETIRED_FLOW_MODEL_FALLBACK_SPECS.find((m) => m.id === modelId);
  return Boolean(spec?.isUnlimited);
}

export interface ProbedModelHint {
  id: FlowModelId | null;
  available: boolean;
  creditCost: number | null;
  isUnlimited?: boolean;
}

export interface EffectiveFlowModelPolicy {
  primaryModelId: FlowModelId;
  fallbackModelId: FlowModelId | null;
  locked: boolean;
  lockSource: 'none' | 'browser' | 'ultra_unlimited';
  requireZeroCredits: boolean;
  ultraLockUnlimited: boolean;
}

export function isBrowserUltraAccount(params: {
  planTier?: FlowPlanTier | null;
  probedModels?: ReadonlyArray<ProbedModelHint>;
}): boolean {
  if (params.planTier === 'ultra') return true;
  return Boolean(
    params.probedModels?.some(
      (m) =>
        m.available &&
        (m.isUnlimited === true ||
          m.creditCost === 0 ||
          (m.id !== null && isUnlimitedFlowModelId(m.id))),
    ),
  );
}

export function resolvePreferredUnlimitedModelId(
  probedModels?: ReadonlyArray<ProbedModelHint>,
  customSpecs?: ReadonlyArray<PlatformModelSpec>,
): FlowModelId {
  if (probedModels && probedModels.length > 0) {
    const liteLow = probedModels.find(
      (m) => m.available && m.id === 'veo_3_1_lite_low_priority',
    );
    if (liteLow?.id) return liteLow.id;
    const anyUnlimited = probedModels.find(
      (m) =>
        m.available &&
        m.id !== null &&
        (m.isUnlimited === true || m.creditCost === 0 || isUnlimitedFlowModelId(m.id, customSpecs)),
    );
    if (anyUnlimited?.id) return anyUnlimited.id;
  }
  return 'veo_3_1_lite_low_priority';
}

/**
 * Single source of truth resolving a browser's effective Flow model policy:
 * 1. Explicit per-browser lock (`flowModelLock`) overrides cluster policy and forces `fallbackModelId = null`.
 * 2. When `flowModelLock` is null ("跟随集群") and `ultraLockUnlimitedFlowModel === true` on an Ultra browser,
 *    hard-locks onto the 0-credit unlimited model with `fallbackModelId = null` and `requireZeroCredits = true`.
 * 3. Otherwise follows cluster `flowPrimaryModelId` / `flowFallbackModelId`.
 */
export function resolveEffectiveFlowModelPolicy(params: {
  flowPrimaryModelId: FlowModelId;
  flowFallbackModelId: FlowModelId | null;
  ultraLockUnlimitedFlowModel?: boolean;
  modelSpecs?: ReadonlyArray<PlatformModelSpec>;
  flowModelLock?: FlowModelId | null;
  planTier?: FlowPlanTier | null;
  probedModels?: ReadonlyArray<ProbedModelHint>;
}): EffectiveFlowModelPolicy {
  const ultraLockEnabled = Boolean(params.ultraLockUnlimitedFlowModel);
  const explicitLock =
    typeof params.flowModelLock === 'string' &&
    params.flowModelLock.trim().length > 0 &&
    !isRetiredFlowModelId(params.flowModelLock)
      ? params.flowModelLock.trim()
      : null;

  if (explicitLock) {
    return {
      primaryModelId: explicitLock,
      fallbackModelId: null,
      locked: true,
      lockSource: 'browser',
      requireZeroCredits: isUnlimitedFlowModelId(explicitLock, params.modelSpecs),
      ultraLockUnlimited: false,
    };
  }

  const isUltra = isBrowserUltraAccount({
    planTier: params.planTier,
    probedModels: params.probedModels,
  });
  if (ultraLockEnabled && isUltra) {
    const unlimitedId = resolvePreferredUnlimitedModelId(
      params.probedModels,
      params.modelSpecs,
    );
    return {
      primaryModelId: unlimitedId,
      fallbackModelId: null,
      locked: true,
      lockSource: 'ultra_unlimited',
      requireZeroCredits: true,
      ultraLockUnlimited: true,
    };
  }

  const primary = params.flowPrimaryModelId;
  const fallback =
    params.flowFallbackModelId && params.flowFallbackModelId !== primary
      ? params.flowFallbackModelId
      : null;
  const requireZeroCredits =
    fallback === null && isUnlimitedFlowModelId(primary, params.modelSpecs);

  return {
    primaryModelId: primary,
    fallbackModelId: fallback,
    locked: false,
    lockSource: 'none',
    requireZeroCredits,
    ultraLockUnlimited: ultraLockEnabled,
  };
}

/**
 * Snap requested duration seconds to the closest duration actually supported by the target model.
 */
export function resolveSupportedDuration(
  requestedSec: number,
  spec: PlatformModelSpec,
): number {
  const supported = spec.supportedDurations;
  if (supported.length === 0) return spec.defaultDurationSec;
  let best = supported[0]!;
  let bestDiff = Math.abs(best - requestedSec);
  for (const d of supported) {
    const diff = Math.abs(d - requestedSec);
    if (diff < bestDiff || (diff === bestDiff && d > best)) {
      best = d;
      bestDiff = diff;
    }
  }
  return best;
}

/**
 * Pick the smallest supported duration that still covers `rawSpeechSec` (with 250ms slight tolerance),
 * or fall back to the maximum supported duration when speech is longer.
 */
export function resolveDurationForSpeechSec(
  rawSpeechSec: number,
  spec: PlatformModelSpec,
): number {
  const supported = [...spec.supportedDurations].sort((a, b) => a - b);
  if (supported.length === 0) return spec.defaultDurationSec;
  for (const d of supported) {
    if (d >= rawSpeechSec - 0.25) {
      return d;
    }
  }
  return supported[supported.length - 1]!;
}

/**
 * Estimate credit cost for a single clip generation given model, resolution, duration, and outputs count.
 */
export function estimateGenerationCredits(params: {
  modelId: ModelId;
  resolution: VideoResolution;
  durationSec: number;
  outputsPerPrompt?: number;
  customSpecs?: ReadonlyArray<PlatformModelSpec>;
  planTier?: FlowPlanTier;
}): number {
  const spec = findModelSpec(params.modelId, params.customSpecs);
  if (spec.quotaType !== 'credits' || spec.isUnlimited) return 0;
  const snappedDuration = resolveSupportedDuration(params.durationSec, spec);
  const costSource =
    params.planTier === 'ultra' && spec.ultraCreditCostByResolution
      ? spec.ultraCreditCostByResolution
      : spec.creditCostByResolution;
  const resTable = costSource[params.resolution] ?? costSource['720p'];
  const unitCost =
    resTable[String(snappedDuration)] ??
    resTable[String(spec.defaultDurationSec)] ??
    Object.values(resTable)[0] ??
    0;
  const count = Math.max(1, Math.floor(params.outputsPerPrompt ?? 1));
  return Math.max(0, Math.round(unitCost * count));
}

export function slugifyDynamicFlowModelId(labelText: string): FlowModelId {
  const stripped = String(labelText || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, (m) => (/low|priority|relaxed|unlimited/i.test(m) ? ` ${m} ` : ' '))
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const base = stripped || 'custom_model';
  return `flow_${base}`.slice(0, 72);
}

/**
 * Identify a canonical Flow model ID from a DOM label, or return a deterministic
 * `flow_<slug>` ID for newly launched unseen models so they auto-register dynamically.
 */
export function identifyCanonicalFlowModelId(labelText: string): FlowModelId | null {
  const norm = String(labelText || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!norm) return null;

  const isLowerPriority =
    norm.includes('lower priority') ||
    norm.includes('low_priority') ||
    norm.includes('lowpriority') ||
    norm.includes('relaxed') ||
    norm.includes('unlimited') ||
    norm.includes('无限') ||
    norm.includes('無限') ||
    norm.includes('低优先级') ||
    norm.includes('低優先');

  if (norm.includes('omni')) {
    if (/(?:^|[^\d])1\.2(?:[^\d]|$)|1_2/.test(norm)) return 'omni_1_2_flash';
    if (/(?:^|[^\d])1\.1(?:[^\d]|$)|1_1/.test(norm)) return 'omni_1_1_flash';
    // Future versions like Omni 1.3 or Omni 2 get their own dynamic ID instead of colliding with 1.1/1.2
    if (/\d+\.\d+/.test(norm)) return slugifyDynamicFlowModelId(norm);
    return 'omni_1_2_flash';
  }
  if (norm.includes('flash') && !norm.includes('veo')) {
    if (/(?:^|[^\d])1\.2(?:[^\d]|$)/.test(norm)) return 'omni_1_2_flash';
    if (/(?:^|[^\d])1\.1(?:[^\d]|$)/.test(norm)) return 'omni_1_1_flash';
    return slugifyDynamicFlowModelId(norm);
  }
  if (norm.includes('lite')) {
    return isLowerPriority ? 'veo_3_1_lite_low_priority' : 'veo_3_1_lite';
  }
  if (norm.includes('fast') && norm.includes('veo')) {
    return isLowerPriority ? 'veo_3_1_fast_low_priority' : 'veo_3_1_fast';
  }
  if (norm.includes('quality') && norm.includes('veo')) {
    return 'veo_3_1_quality';
  }
  if (/\bveo\s*2\b/.test(norm) || norm.includes('veo_2') || norm.includes('veo2')) {
    return 'veo_2';
  }
  if (norm.includes('veo') || norm.includes('flash') || norm.includes('pro')) {
    return slugifyDynamicFlowModelId(norm);
  }
  return null;
}

/**
 * Strict DOM label matcher distinguishing model generations (`Omni 1.2` vs `1.1`)
 * and queue tiers (`Veo 3.1 Lite` vs `Lite [Lower Priority]`), with dynamic model fallback.
 */
export function isFlowModelLabelMatch(
  modelId: FlowModelId,
  labelText: string,
  displayName?: string,
): boolean {
  const norm = String(labelText || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const isLowerPriority =
    norm.includes('lower priority') ||
    norm.includes('low_priority') ||
    norm.includes('lowpriority') ||
    norm.includes('relaxed') ||
    norm.includes('unlimited') ||
    norm.includes('无限') ||
    norm.includes('無限') ||
    norm.includes('低优先级') ||
    norm.includes('低優先');

  switch (modelId) {
    case 'omni_1_2_flash':
      return (
        norm.includes('omni') &&
        (/(?:^|[^\d])1\.2(?:[^\d]|$)|1_2/.test(norm) || !/\d+\.\d+/.test(norm))
      );
    case 'omni_1_1_flash':
      return (
        (norm.includes('omni') || (norm.includes('flash') && !norm.includes('veo'))) &&
        /(?:^|[^\d])1\.1(?:[^\d]|$)|1_1/.test(norm)
      );
    case 'veo_3_1_lite_low_priority':
      return norm.includes('lite') && isLowerPriority;
    case 'veo_3_1_lite':
      return norm.includes('lite') && !isLowerPriority;
    case 'veo_3_1_fast_low_priority':
      return norm.includes('fast') && norm.includes('veo') && isLowerPriority;
    case 'veo_3_1_fast':
      return norm.includes('fast') && norm.includes('veo') && !isLowerPriority;
    case 'veo_3_1_quality':
      return norm.includes('quality') && norm.includes('veo');
    case 'veo_2':
      return /\bveo\s*2\b/.test(norm) || norm.includes('veo_2') || norm.includes('veo2');
    default: {
      if (displayName) {
        const cleanDisplay = displayName
          .toLowerCase()
          .replace(/\([^)]*\)/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (cleanDisplay && (norm === cleanDisplay || norm.includes(cleanDisplay))) {
          return true;
        }
      }
      return slugifyDynamicFlowModelId(norm) === modelId || norm.replace(/[^a-z0-9]+/g, '_') === modelId;
    }
  }
}

function fillResolutionCostTable(
  specId: string,
  table: Record<string, number>,
  defaultTable: Record<string, number> | undefined,
  durations: ReadonlyArray<number>,
): { next: Record<string, number>; changed: boolean } {
  const next: Record<string, number> = { ...table };
  let changed = false;

  // Repair known legacy corruption where a 10s (30/60-credit) probe overwrote Omni 1.2 Flash 8s (24/48).
  if (
    specId === 'omni_1_2_flash' &&
    next['8'] === 30 &&
    next['10'] === 30 &&
    (next['6'] === 18 || defaultTable?.['8'] === 24)
  ) {
    next['8'] = 24;
    changed = true;
  } else if (
    specId === 'omni_1_2_flash' &&
    next['8'] === 60 &&
    next['10'] === 60 &&
    (next['6'] === 36 || defaultTable?.['8'] === 48)
  ) {
    next['8'] = 48;
    changed = true;
  }

  // Prune stale duration keys not belonging to `durations` (e.g. fixed-8s Lite stale 4/6s, or Omni 1.2 stale 11..15s).
  if (durations.length >= 1) {
    const allowedKeys = new Set(durations.map((d) => String(d)));
    for (const k of Object.keys(next)) {
      if (!allowedKeys.has(k)) {
        delete next[k];
        changed = true;
      }
    }
  }

  const collectPositive = (src: Record<string, number> | undefined): Array<[number, number]> => {
    if (!src) return [];
    const out: Array<[number, number]> = [];
    for (const [k, v] of Object.entries(src)) {
      const dur = Number(k);
      if (Number.isFinite(dur) && dur > 0 && typeof v === 'number' && Number.isFinite(v) && v > 0) {
        out.push([dur, v]);
      }
    }
    return out;
  };

  let entries = collectPositive(next);
  if (entries.length === 0) {
    entries = collectPositive(defaultTable);
  }
  if (entries.length === 0) {
    return { next, changed };
  }

  const uniqueDurs = new Set(entries.map(([d]) => d));
  const uniqueCosts = new Set(entries.map(([, v]) => v));
  const isLinear = uniqueDurs.size >= 2 && uniqueCosts.size > 1;
  const totalDur = entries.reduce((acc, [d]) => acc + d, 0);
  const totalCost = entries.reduce((acc, [, v]) => acc + v, 0);
  const ratePerSec = totalDur > 0 ? totalCost / totalDur : 0;
  const flatCost = entries[0]![1];
  const agreesWithDefault =
    Boolean(defaultTable) &&
    entries.every(([d, v]) => {
      const defVal = defaultTable![String(d)];
      return defVal === undefined || defVal === v;
    });

  for (const d of durations) {
    const key = String(d);
    const existing = next[key];
    if (typeof existing === 'number' && Number.isFinite(existing) && existing > 0) {
      continue;
    }
    let filled: number;
    const defVal = defaultTable?.[key];
    if (agreesWithDefault && typeof defVal === 'number' && Number.isFinite(defVal) && defVal > 0) {
      filled = defVal;
    } else if (isLinear && ratePerSec > 0) {
      filled = Math.max(1, Math.round(ratePerSec * d));
    } else {
      filled = flatCost;
    }
    if (next[key] !== filled) {
      next[key] = filled;
      changed = true;
    }
  }

  return { next, changed };
}

/**
 * Normalizes a credit-billed model's duration pricing tables:
 * - repairs known `omni_1_2_flash` 8s probe pollution (30 -> 24 when 10s=30 and 6s=18);
 * - interpolates missing duration keys (e.g. 3/5/7/9s) or flat-fills flat-rate models (e.g. Veo 3.1 Lite).
 */
export function normalizeModelSpecPricing(spec: PlatformModelSpec): PlatformModelSpec {
  if (spec.quotaType !== 'credits') {
    return spec;
  }
  if (spec.isUnlimited) {
    const cleanZeroTable = (
      src: Record<string, number> | undefined,
    ): { next: Record<string, number>; changed: boolean } => {
      const next: Record<string, number> = {};
      const srcObj = src ?? {};
      let changed = false;
      for (const d of spec.supportedDurations) {
        const key = String(d);
        next[key] = 0;
        if (srcObj[key] !== 0) changed = true;
      }
      if (Object.keys(srcObj).length !== Object.keys(next).length) {
        changed = true;
      }
      return { next, changed };
    };
    const u720 = cleanZeroTable(spec.creditCostByResolution['720p']);
    const u1080 = cleanZeroTable(spec.creditCostByResolution['1080p']);
    if (!u720.changed && !u1080.changed) {
      return spec;
    }
    return {
      ...spec,
      creditCostByResolution: {
        '720p': u720.next,
        '1080p': u1080.next,
      },
    };
  }
  const defaultSpec = DEFAULT_PLATFORM_MODEL_SPECS.find((m) => m.id === spec.id);
  const r720 = fillResolutionCostTable(
    spec.id,
    spec.creditCostByResolution['720p'] ?? {},
    defaultSpec?.creditCostByResolution['720p'],
    spec.supportedDurations,
  );
  const r1080 = fillResolutionCostTable(
    spec.id,
    spec.creditCostByResolution['1080p'] ?? {},
    defaultSpec?.creditCostByResolution['1080p'],
    spec.supportedDurations,
  );

  let changed = r720.changed || r1080.changed;
  let nextUltra = spec.ultraCreditCostByResolution;
  if (spec.ultraCreditCostByResolution) {
    const u720 = fillResolutionCostTable(
      spec.id,
      spec.ultraCreditCostByResolution['720p'] ?? {},
      defaultSpec?.ultraCreditCostByResolution?.['720p'],
      spec.supportedDurations,
    );
    const u1080 = fillResolutionCostTable(
      spec.id,
      spec.ultraCreditCostByResolution['1080p'] ?? {},
      defaultSpec?.ultraCreditCostByResolution?.['1080p'],
      spec.supportedDurations,
    );
    if (u720.changed || u1080.changed) {
      changed = true;
      nextUltra = { '720p': u720.next, '1080p': u1080.next };
    }
  }

  if (!changed) {
    return spec;
  }
  return {
    ...spec,
    creditCostByResolution: {
      '720p': r720.next,
      '1080p': r1080.next,
    },
    ...(nextUltra ? { ultraCreditCostByResolution: nextUltra } : {}),
  };
}
