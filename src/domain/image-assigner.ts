import type { PlatformModelSpec } from '../shared/platform-models.js';
import type { MediaAsset } from '../shared/types.js';

export interface WeightedItem<T> {
  item: T;
  /** Positive integer weight (>= 1). Higher weight yields proportionally more interleaved slots. */
  weight: number;
}

export interface AssetAssignmentResult {
  segmentIndex: number;
  startAssetId: string | null;
  endAssetId: string | null;
}

export interface SegmentAssetOverride {
  startAssetId?: string | null;
  endAssetId?: string | null;
}

export interface AssignImagesOptions {
  segmentCount: number;
  assets: ReadonlyArray<Pick<MediaAsset, 'id' | 'orderIndex'>>;
  useEndFrames: boolean;
  modelSpec: Pick<PlatformModelSpec, 'supportsEndFrame'>;
  /**
   * Optional per-asset positive integer weights (assetId -> weight >= 1) for Smooth Weighted Round-Robin.
   * When omitted or all weights are equal, produces exact deterministic ordered cycling.
   */
  assetWeights?: Readonly<Record<string, number>>;
  /** Optional per-segment explicit overrides to preserve manual pins. */
  manualOverrides?: Readonly<Record<number, SegmentAssetOverride>>;
}

/**
 * Sort assets deterministically by `orderIndex` ascending (stable tie-break by original position).
 */
export function sortAssetsByOrder<T extends Pick<MediaAsset, 'id' | 'orderIndex'>>(
  assets: ReadonlyArray<T>,
): T[] {
  return assets
    .map((asset, originalIndex) => ({ asset, originalIndex }))
    .sort((a, b) =>
      a.asset.orderIndex !== b.asset.orderIndex
        ? a.asset.orderIndex - b.asset.orderIndex
        : a.originalIndex - b.originalIndex,
    )
    .map((entry) => entry.asset);
}

/**
 * Smooth Weighted Round-Robin (Nginx-style SWRR) sequence builder.
 * - Equal weights produce exact input order `[A, B, C]`.
 * - Higher weights get proportionally more slots smoothly interleaved across one full cycle.
 */
export function buildSmoothWeightedSequence<T>(
  weightedItems: ReadonlyArray<WeightedItem<T>>,
): T[] {
  if (weightedItems.length === 0) return [];

  const sanitized = weightedItems.map((entry) => ({
    item: entry.item,
    weight: Math.max(1, Math.floor(Number.isFinite(entry.weight) ? entry.weight : 1)),
  }));

  let totalWeight = 0;
  for (const entry of sanitized) {
    totalWeight += entry.weight;
  }
  if (totalWeight <= 0) return [];

  const currentWeights = new Array<number>(sanitized.length).fill(0);
  const sequence: T[] = [];

  for (let step = 0; step < totalWeight; step++) {
    let bestIdx = 0;
    let bestWeight = Number.NEGATIVE_INFINITY;

    for (let i = 0; i < sanitized.length; i++) {
      const entry = sanitized[i];
      if (!entry) continue;
      const nextCurrent = (currentWeights[i] ?? 0) + entry.weight;
      currentWeights[i] = nextCurrent;
      if (nextCurrent > bestWeight) {
        bestWeight = nextCurrent;
        bestIdx = i;
      }
    }

    currentWeights[bestIdx] = (currentWeights[bestIdx] ?? 0) - totalWeight;
    const chosen = sanitized[bestIdx];
    if (chosen) {
      sequence.push(chosen.item);
    }
  }

  return sequence;
}

/**
 * Deterministic static start/end-frame assignment across segments supporting both ordered cycling
 * and Smooth Weighted Round-Robin (SWRR).
 *
 * Rules:
 * - 0 assets -> `{ startAssetId: null, endAssetId: null }` (text-to-video).
 * - `useEndFrames === false` OR `!modelSpec.supportsEndFrame` -> evenly assigned `startAssetId`, `endAssetId: null`.
 * - `useEndFrames === true` AND `modelSpec.supportsEndFrame`:
 *   - 1 asset -> `startAssetId = assets[0].id`, `endAssetId = null`.
 *   - >= 2 assets -> continuous pairs `(start, end)` guaranteeing `startAssetId !== endAssetId`.
 */
export function assignImagesToSegments(
  options: AssignImagesOptions,
): AssetAssignmentResult[] {
  const segmentCount = Math.max(0, Math.floor(options.segmentCount));
  if (segmentCount === 0) return [];

  const sortedAssets = sortAssetsByOrder(options.assets);
  const validAssetIds = new Set(sortedAssets.map((a) => a.id));
  const effectiveEndFrames =
    Boolean(options.useEndFrames) && Boolean(options.modelSpec.supportsEndFrame);

  if (sortedAssets.length === 0) {
    const emptyAssignments: AssetAssignmentResult[] = [];
    for (let i = 0; i < segmentCount; i++) {
      emptyAssignments.push({
        segmentIndex: i,
        startAssetId: null,
        endAssetId: null,
      });
    }
    return emptyAssignments;
  }

  const weights = sortedAssets.map((asset) => {
    const raw = options.assetWeights?.[asset.id];
    return raw !== undefined && Number.isFinite(raw) ? Math.max(1, Math.floor(raw)) : 1;
  });
  const hasUnequalWeights = weights.some((w) => w !== weights[0]);

  const sequence = hasUnequalWeights
    ? buildSmoothWeightedSequence(
        sortedAssets.map((asset, idx) => ({
          item: asset,
          weight: weights[idx] ?? 1,
        })),
      )
    : sortedAssets;

  const seqLen = sequence.length;
  const results: AssetAssignmentResult[] = [];

  if (!effectiveEndFrames || sortedAssets.length === 1) {
    for (let i = 0; i < segmentCount; i++) {
      const startAsset = sequence[i % seqLen] ?? sortedAssets[0];
      let startAssetId: string | null = startAsset ? startAsset.id : null;
      const override = options.manualOverrides?.[i];
      if (override && override.startAssetId !== undefined) {
        startAssetId =
          override.startAssetId === null || validAssetIds.has(override.startAssetId)
            ? override.startAssetId
            : startAssetId;
      }
      results.push({
        segmentIndex: i,
        startAssetId,
        endAssetId: null,
      });
    }
    return results;
  }

  // effectiveEndFrames === true && sortedAssets.length >= 2
  const boundaries: string[] = [];
  if (!hasUnequalWeights) {
    for (let slot = 0; slot <= segmentCount; slot++) {
      const asset = sortedAssets[slot % sortedAssets.length];
      if (asset) {
        boundaries.push(asset.id);
      }
    }
  } else {
    // Advance through SWRR sequence while guaranteeing adjacent boundary frames are never identical
    let cursor = 0;
    for (let slot = 0; slot <= segmentCount; slot++) {
      const prevId = slot > 0 ? boundaries[slot - 1] : undefined;
      let chosenId: string | undefined;
      for (let attempt = 0; attempt < seqLen; attempt++) {
        const candidate = sequence[(cursor + attempt) % seqLen];
        if (candidate && candidate.id !== prevId) {
          chosenId = candidate.id;
          cursor = cursor + attempt + 1;
          break;
        }
      }
      if (!chosenId) {
        const fallback = sortedAssets.find((a) => a.id !== prevId) ?? sortedAssets[0];
        chosenId = fallback?.id ?? '';
        cursor++;
      }
      boundaries.push(chosenId);
    }
  }

  for (let i = 0; i < segmentCount; i++) {
    let startAssetId: string | null = boundaries[i] ?? sortedAssets[0]?.id ?? null;
    let endAssetId: string | null =
      boundaries[i + 1] ?? sortedAssets[(i + 1) % sortedAssets.length]?.id ?? null;

    if (startAssetId !== null && startAssetId === endAssetId) {
      const alt = sortedAssets.find((a) => a.id !== startAssetId);
      endAssetId = alt ? alt.id : null;
    }

    const override = options.manualOverrides?.[i];
    if (override) {
      if (override.startAssetId !== undefined) {
        startAssetId =
          override.startAssetId === null || validAssetIds.has(override.startAssetId)
            ? override.startAssetId
            : startAssetId;
      }
      if (override.endAssetId !== undefined) {
        endAssetId =
          override.endAssetId === null || validAssetIds.has(override.endAssetId)
            ? override.endAssetId
            : endAssetId;
      }
    }

    results.push({
      segmentIndex: i,
      startAssetId,
      endAssetId,
    });
  }

  return results;
}
