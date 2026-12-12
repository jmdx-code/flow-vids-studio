import type { ModelId, PlatformId, VideoResolution } from '../shared/platform-models.js';
import type { CreditCalibrationSuggestion } from '../shared/types.js';

export type CooldownScope = PlatformId | 'all';

export interface PlatformCooldownInfo {
  until: number;
  reason: string;
}

export interface AccountCreditRecord {
  readonly email: string;
  balance: number | null;
  readonly reservedBySegment: Map<string, number>;
  cooldownUntil: number | null;
  cooldownReason: string | null;
  cooldownsByPlatform?: Partial<Record<PlatformId, PlatformCooldownInfo>>;
  recentFailures: number;
  lastBalanceCheckAt: number | null;
}

export interface AccountCreditSnapshot {
  email: string;
  balance: number | null;
  reservedCredits: number;
  availableCredits: number | null;
  reservedSegments: Record<string, number>;
  cooldownUntil: number | null;
  cooldownReason: string | null;
  inCooldown: boolean;
  cooldowns?: Partial<Record<PlatformId, PlatformCooldownInfo>>;
  recentFailures: number;
  lastBalanceCheckAt: number | null;
}

export interface CreditSettleMeta {
  modelId: ModelId;
  resolution: VideoResolution;
  durationSec: number;
  /** Configured credit cost per single output (or total if outputsPerPrompt === 1). */
  configuredCost: number;
  outputsPerPrompt?: number;
  now?: number;
}

export interface CreditSettleResult {
  releasedCredits: number;
  actualDelta: number | null;
  observedUnitCost: number | null;
  calibrationSuggestion: CreditCalibrationSuggestion | null;
}

const MAX_OBSERVED_SAMPLES = 10;
const MIN_SAMPLES_FOR_CALIBRATION = 2;

/**
 * Normalize a Google account email into a stable ledger key (trimmed lowercase).
 */
export function normalizeEmail(email: string): string {
  return String(email ?? '').trim().toLowerCase();
}

function computeMedian(values: ReadonlyArray<number>): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  const low = sorted[mid - 1] ?? 0;
  const high = sorted[mid] ?? 0;
  return (low + high) / 2;
}

/**
 * Email-aggregated credit ledger across multiple browser windows sharing the same Google account.
 * Prevents double-spending via per-segment reservations, tracks lightweight cooldowns,
 * and monitors real-vs-configured credit drift to emit calibration suggestions.
 */
export class AccountCreditLedger {
  private readonly accounts = new Map<string, AccountCreditRecord>();
  private readonly observedCosts = new Map<string, number[]>();
  private readonly calibrationSuggestions = new Map<
    string,
    CreditCalibrationSuggestion
  >();

  static normalizeEmail(email: string): string {
    return normalizeEmail(email);
  }

  normalizeEmail(email: string): string {
    return normalizeEmail(email);
  }

  private getOrCreate(email: string): AccountCreditRecord {
    const key = normalizeEmail(email);
    const existing = this.accounts.get(key);
    if (existing) return existing;
    const created: AccountCreditRecord = {
      email: key,
      balance: null,
      reservedBySegment: new Map<string, number>(),
      cooldownUntil: null,
      cooldownReason: null,
      cooldownsByPlatform: {},
      recentFailures: 0,
      lastBalanceCheckAt: null,
    };
    this.accounts.set(key, created);
    return created;
  }

  /**
   * Update the probed credit balance for an account email.
   */
  updateBalance(email: string, balance: number | null, now = Date.now()): void {
    const key = normalizeEmail(email);
    if (!key) return;
    const record = this.getOrCreate(key);
    if (balance === null) {
      record.balance = null;
    } else if (Number.isFinite(balance)) {
      record.balance = Math.max(0, balance);
    }
    record.lastBalanceCheckAt = Math.max(0, Math.round(now));
  }

  /**
   * Return last known balance (`null` if never probed).
   */
  getBalance(email: string): number | null {
    const key = normalizeEmail(email);
    if (!key) return null;
    return this.accounts.get(key)?.balance ?? null;
  }

  /**
   * Sum all in-flight reserved credits for this normalized account email.
   */
  getReservedCredits(email: string): number {
    const key = normalizeEmail(email);
    if (!key) return 0;
    const record = this.accounts.get(key);
    if (!record) return 0;
    let total = 0;
    for (const amount of record.reservedBySegment.values()) {
      total += amount;
    }
    return total;
  }

  /**
   * Return available credits (`balance - reserved`, clamped >= 0), or `null` if balance is unknown.
   */
  getAvailableCredits(email: string): number | null {
    const key = normalizeEmail(email);
    if (!key) return null;
    const record = this.accounts.get(key);
    if (!record || record.balance === null) return null;
    return Math.max(0, record.balance - this.getReservedCredits(key));
  }

  /**
   * Check whether the account can cover `cost`.
   * Zero-cost tasks always return true; unknown balance returns false for positive cost.
   */
  hasEnoughCredits(email: string, cost: number): boolean {
    const safeCost = Math.max(0, Number.isFinite(cost) ? cost : 0);
    if (safeCost === 0) return true;
    const available = this.getAvailableCredits(email);
    if (available === null) return false;
    return available >= safeCost;
  }

  /**
   * Atomically reserve credits for `segmentId` under `email`.
   * Returns `false` without mutating state if balance is unknown (for positive cost) or insufficient.
   */
  reserve(email: string, segmentId: string, cost: number): boolean {
    const key = normalizeEmail(email);
    if (!key || !segmentId) return false;
    const safeCost = Math.max(0, Number.isFinite(cost) ? cost : 0);
    const record = this.getOrCreate(key);

    if (safeCost === 0) {
      record.reservedBySegment.set(segmentId, 0);
      return true;
    }

    if (record.balance === null) {
      return false;
    }

    const existingForSeg = record.reservedBySegment.get(segmentId) ?? 0;
    const reservedOthers = this.getReservedCredits(key) - existingForSeg;
    const availableForSeg = record.balance - reservedOthers;

    if (availableForSeg < safeCost) {
      return false;
    }

    record.reservedBySegment.set(segmentId, safeCost);
    return true;
  }

  /**
   * Release reserved credits for a single segment on the given account.
   */
  release(email: string, segmentId: string): number {
    const key = normalizeEmail(email);
    if (!key) return 0;
    const record = this.accounts.get(key);
    if (!record) return 0;
    const existing = record.reservedBySegment.get(segmentId) ?? 0;
    record.reservedBySegment.delete(segmentId);
    return existing;
  }

  /**
   * Safety helper: release `segmentId` from whichever account currently holds its reservation.
   */
  releaseSegmentAcrossAll(segmentId: string): number {
    let released = 0;
    for (const record of this.accounts.values()) {
      const amount = record.reservedBySegment.get(segmentId);
      if (amount !== undefined) {
        released += amount;
        record.reservedBySegment.delete(segmentId);
      }
    }
    return released;
  }

  /**
   * Settle a completed segment: release its reservation, update balance to `afterBalance`,
   * compute real credit delta, and emit a `CreditCalibrationSuggestion` if >= 2 rolling samples
   * consistently diverge from the configured cost.
   */
  settle(
    email: string,
    segmentId: string,
    beforeBalance: number | null,
    afterBalance: number | null,
    meta: CreditSettleMeta,
  ): CreditSettleResult {
    const key = normalizeEmail(email);
    const now = meta.now ?? Date.now();
    const releasedCredits = this.release(key, segmentId);

    if (key) {
      const record = this.getOrCreate(key);
      record.recentFailures = 0;
      if (afterBalance !== null && Number.isFinite(afterBalance)) {
        this.updateBalance(key, afterBalance, now);
      }
    }

    let actualDelta: number | null = null;
    let observedUnitCost: number | null = null;
    let calibrationSuggestion: CreditCalibrationSuggestion | null = null;

    if (
      beforeBalance !== null &&
      afterBalance !== null &&
      Number.isFinite(beforeBalance) &&
      Number.isFinite(afterBalance)
    ) {
      actualDelta = beforeBalance - afterBalance;
      // Only treat non-negative deltas as real generation spend (ignore external credit top-ups)
      if (actualDelta >= 0) {
        const outputs = Math.max(1, Math.floor(meta.outputsPerPrompt ?? 1));
        observedUnitCost =
          outputs > 1
            ? Math.round((actualDelta / outputs) * 100) / 100
            : actualDelta;

        const durationSec = Math.max(1, Math.round(meta.durationSec));
        const configuredCost = Math.max(0, meta.configuredCost);
        const obsKey = `${meta.modelId}|${meta.resolution}|${durationSec}`;

        const samples = this.observedCosts.get(obsKey) ?? [];
        samples.push(observedUnitCost);
        if (samples.length > MAX_OBSERVED_SAMPLES) {
          samples.shift();
        }
        this.observedCosts.set(obsKey, samples);

        if (samples.length >= MIN_SAMPLES_FOR_CALIBRATION) {
          const divergingSamples = samples.filter(
            (s) => Math.abs(s - configuredCost) >= 0.5,
          );
          const medianObserved =
            Math.round(computeMedian(samples) * 100) / 100;

          if (
            divergingSamples.length >= MIN_SAMPLES_FOR_CALIBRATION &&
            Math.abs(medianObserved - configuredCost) >= 0.5
          ) {
            calibrationSuggestion = {
              modelId: meta.modelId,
              resolution: meta.resolution,
              durationSec,
              configuredCost,
              observedCost: Math.max(0, medianObserved),
              sampleCount: samples.length,
            };
            this.calibrationSuggestions.set(obsKey, calibrationSuggestion);
          } else if (Math.abs(medianObserved - configuredCost) < 0.5) {
            this.calibrationSuggestions.delete(obsKey);
          }
        }
      }
    }

    return {
      releasedCredits,
      actualDelta,
      observedUnitCost,
      calibrationSuggestion,
    };
  }

  private syncLegacyCooldownFields(record: AccountCreditRecord): void {
    const flowCd = record.cooldownsByPlatform?.flow;
    const vidsCd = record.cooldownsByPlatform?.vids;
    if (flowCd && vidsCd) {
      if (flowCd.until >= vidsCd.until) {
        record.cooldownUntil = flowCd.until;
        record.cooldownReason = flowCd.reason;
      } else {
        record.cooldownUntil = vidsCd.until;
        record.cooldownReason = vidsCd.reason;
      }
      return;
    }
    if (flowCd) {
      record.cooldownUntil = flowCd.until;
      record.cooldownReason = flowCd.reason;
      return;
    }
    if (vidsCd) {
      record.cooldownUntil = vidsCd.until;
      record.cooldownReason = vidsCd.reason;
      return;
    }
    record.cooldownUntil = null;
    record.cooldownReason = null;
  }

  /**
   * Put an account (or a specific platform on that account) into lightweight cooldown
   * (e.g. 429 / Vids daily quota / auth issue).
   */
  setCooldown(
    email: string,
    durationMs: number,
    reason: string,
    now = Date.now(),
    scope: CooldownScope = 'all',
  ): void {
    const key = normalizeEmail(email);
    if (!key) return;
    const record = this.getOrCreate(key);
    const safeNow = Math.max(0, Math.round(now));
    const safeDuration = Math.max(0, Math.round(durationMs));
    const until = safeNow + safeDuration;
    const cleanReason = String(reason ?? '').trim() || 'cooldown';
    if (!record.cooldownsByPlatform) {
      record.cooldownsByPlatform = {};
    }
    if (scope === 'all') {
      record.cooldownsByPlatform.flow = { until, reason: cleanReason };
      record.cooldownsByPlatform.vids = { until, reason: cleanReason };
      record.cooldownUntil = until;
      record.cooldownReason = cleanReason;
    } else {
      record.cooldownsByPlatform[scope] = { until, reason: cleanReason };
      this.syncLegacyCooldownFields(record);
    }
    record.recentFailures += 1;
  }

  /**
   * Clear active cooldown (for a specific platform or all platforms) and reset failure count when empty.
   */
  clearCooldown(email: string, scope: CooldownScope = 'all'): void {
    const key = normalizeEmail(email);
    if (!key) return;
    const record = this.accounts.get(key);
    if (!record) return;
    if (scope === 'all') {
      record.cooldownUntil = null;
      record.cooldownReason = null;
      record.cooldownsByPlatform = {};
      record.recentFailures = 0;
      return;
    }
    if (record.cooldownsByPlatform) {
      delete record.cooldownsByPlatform[scope];
    }
    this.syncLegacyCooldownFields(record);
    if (record.cooldownUntil === null) {
      record.recentFailures = 0;
    }
  }

  /**
   * Return the active cooldown info for a specific platform (`null` if none or expired).
   */
  getCooldownForPlatform(
    email: string,
    platform: PlatformId,
    now = Date.now(),
  ): PlatformCooldownInfo | null {
    const key = normalizeEmail(email);
    if (!key) return null;
    const record = this.accounts.get(key);
    if (!record) return null;

    const map = record.cooldownsByPlatform;
    const plat = map?.[platform];
    if (plat) {
      return plat.until > now ? { until: plat.until, reason: plat.reason } : null;
    }
    const other: PlatformId = platform === 'flow' ? 'vids' : 'flow';
    if (map?.[other]) {
      return null;
    }
    if (record.cooldownUntil !== null && record.cooldownUntil > now) {
      return {
        until: record.cooldownUntil,
        reason: record.cooldownReason ?? 'cooldown',
      };
    }
    return null;
  }

  /**
   * Return true iff the account (or the specified platform) currently has an unexpired cooldown.
   */
  isInCooldown(email: string, now = Date.now(), platform?: PlatformId): boolean {
    const key = normalizeEmail(email);
    if (!key) return false;
    const record = this.accounts.get(key);
    if (!record) return false;
    if (platform) {
      return this.getCooldownForPlatform(key, platform, now) !== null;
    }
    if (record.cooldownUntil !== null && record.cooldownUntil > now) {
      return true;
    }
    const flowCd = record.cooldownsByPlatform?.flow;
    const vidsCd = record.cooldownsByPlatform?.vids;
    return Boolean((flowCd && flowCd.until > now) || (vidsCd && vidsCd.until > now));
  }

  /**
   * Return active calibration suggestions observed across settled generations.
   */
  getCalibrationSuggestions(): CreditCalibrationSuggestion[] {
    return Array.from(this.calibrationSuggestions.values()).map((s) => ({
      ...s,
    }));
  }

  /**
   * Return serializable snapshot for a single account email.
   */
  getAccountSnapshot(
    email: string,
    now = Date.now(),
  ): AccountCreditSnapshot | null {
    const key = normalizeEmail(email);
    if (!key) return null;
    const record = this.accounts.get(key);
    if (!record) return null;
    return this.toSnapshot(record, now);
  }

  /**
   * Return serializable snapshots for all tracked accounts, sorted by email.
   */
  getSnapshot(now = Date.now()): AccountCreditSnapshot[] {
    return Array.from(this.accounts.values())
      .sort((a, b) => a.email.localeCompare(b.email))
      .map((record) => this.toSnapshot(record, now));
  }

  private toSnapshot(
    record: AccountCreditRecord,
    now: number,
  ): AccountCreditSnapshot {
    const reservedSegments: Record<string, number> = {};
    let reservedCredits = 0;
    for (const [segId, amount] of record.reservedBySegment.entries()) {
      reservedSegments[segId] = amount;
      reservedCredits += amount;
    }
    const availableCredits =
      record.balance === null
        ? null
        : Math.max(0, record.balance - reservedCredits);
    const flowActive = this.getCooldownForPlatform(record.email, 'flow', now);
    const vidsActive = this.getCooldownForPlatform(record.email, 'vids', now);
    const cooldowns: Partial<Record<PlatformId, PlatformCooldownInfo>> = {};
    if (flowActive) cooldowns.flow = flowActive;
    if (vidsActive) cooldowns.vids = vidsActive;

    const legacyActive = record.cooldownUntil !== null && record.cooldownUntil > now;
    const inCooldown = Boolean(legacyActive || flowActive || vidsActive);

    let effectiveUntil: number | null = legacyActive ? record.cooldownUntil : null;
    let effectiveReason: string | null = legacyActive ? record.cooldownReason : null;
    if (flowActive && (!effectiveUntil || flowActive.until >= effectiveUntil)) {
      effectiveUntil = flowActive.until;
      effectiveReason = flowActive.reason;
    }
    if (vidsActive && (!effectiveUntil || vidsActive.until >= effectiveUntil)) {
      effectiveUntil = vidsActive.until;
      effectiveReason = vidsActive.reason;
    }

    return {
      email: record.email,
      balance: record.balance,
      reservedCredits,
      availableCredits,
      reservedSegments,
      cooldownUntil: inCooldown ? effectiveUntil : null,
      cooldownReason: inCooldown ? effectiveReason : null,
      inCooldown,
      cooldowns,
      recentFailures: record.recentFailures,
      lastBalanceCheckAt: record.lastBalanceCheckAt,
    };
  }
}
