/**
 * Pure domain matcher for auto-claiming orphaned/recovered Google Flow tiles
 * back to unfinished video segments without guessing ambiguous dialogues.
 */

export interface ClaimableFlowTile {
  index: number;
  tileId: string | null;
  mediaId: string | null;
  asbToken?: string | null;
  imgSrc: string | null;
  videoSrc: string | null;
  durationSec: number | null;
  promptAria: string;
  /** Optional exact original prompt read back via Flow's Reuse Prompt control when promptAria is AI-summarized. */
  originalPrompt?: string | null;
  hasProgress: boolean;
  hasError: boolean;
  isErrorTile?: boolean;
  clientId?: string;
  tabId?: number;
  observedAt?: number;
  completedAt?: number | null;
  assetSignature?: string | null;
}

export interface ClaimableSegmentTarget {
  projectId: string;
  segmentId: string;
  segmentIndex: number;
  segmentText: string;
  renderedPrompt: string;
  targetDurationSec: number;
  mediaId: string | null;
  status: string;
  assignedClientId?: string | null;
  assignedTabId?: number | null;
  submittedAt?: number | null;
  tabInFlightCount?: number;
  assetSignature?: string | null;
}

export type ClaimCandidateSegment = ClaimableSegmentTarget;

export interface AutoClaimMatchItem {
  tile: ClaimableFlowTile;
  segment: ClaimableSegmentTarget;
  layer:
    | 'exact_media_id'
    | 'prompt_unique'
    | 'submission_baseline_correlation'
    | 'single_submitted_orphan';
  inProgress: boolean;
  needsHoverVerify: boolean;
  claimTokens: string[];
}

export interface AutoClaimAmbiguousItem {
  tile: ClaimableFlowTile;
  candidateSegmentIds: string[];
  reason: string;
}

export interface AutoClaimMatchPlan {
  matches: AutoClaimMatchItem[];
  ambiguous: AutoClaimAmbiguousItem[];
  skippedBaselineCount: number;
  skippedErrorCount: number;
}

const DEFAULT_DURATION_TOLERANCE_SEC = 1.8;
const MIN_PROMPT_MATCH_LENGTH = 4;

function isFlowAsbHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'flow.google.com' ||
    host.endsWith('.flow.google.com') ||
    host === 'labs.google' ||
    host.endsWith('.labs.google') ||
    host === 'googleusercontent.com' ||
    host.endsWith('.googleusercontent.com')
  );
}

/**
 * Normalize a Flow project or workspace URL into a stable cross-domain page key.
 * Both `flow.google.com/project/<id>` and `labs.google/fx/tools/flow/project/<id>`
 * normalize to `project:<id>` (preserving project ID case).
 */
export function normalizeFlowPageKey(rawUrl: string): string {
  if (typeof rawUrl !== 'string') return 'flow:default';
  const trimmed = rawUrl.trim();
  if (!trimmed) return 'flow:default';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return 'flow:default';
    }
    const projectMatch = /(?:^|\/)project\/([^/?#]+)/.exec(parsed.pathname);
    if (projectMatch?.[1]) {
      return `project:${projectMatch[1]}`;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return 'flow:default';
  }
}

/**
 * Normalize dialogue / prompt text for robust cross-UI matching:
 * NFC normalization, strip zero-width chars, strip punctuation/brackets/quotes
 * while preserving Unicode letters (`\p{L}`), combining/Myanmar marks (`\p{M}`),
 * and digits (`\p{N}`), collapse spaces, and lowercase Latin letters.
 */
export function normalizeClaimText(raw: string): string {
  if (typeof raw !== 'string') return '';
  return raw
    .normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function extractUrlClaimToken(rawUrl: string | null): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (isFlowAsbHost(host) && /(?:^|\/)asb\//.test(parsed.pathname)) {
      const m = /(?:^|\/)asb\/([^=/]+)/.exec(parsed.pathname);
      if (m?.[1]) return `asb:${m[1]}`;
    }
    if (host === 'flow-content.google') {
      const m = /^\/video\/([a-zA-Z0-9_-]+)/i.exec(parsed.pathname);
      if (m?.[1]) return `video:${m[1]}`;
    }
    if (host === 'storage.googleapis.com') {
      const m = /\/video\/([a-zA-Z0-9_-]+)/i.exec(parsed.pathname);
      if (m?.[1]) return `video:${m[1]}`;
    }
    return `url:${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

/**
 * Extract all stable deduplicated identity/URL tokens from a Flow tile for
 * baseline exclusion and persistent claim tracking.
 */
export function extractClaimTokensFromTile(
  tile: Pick<ClaimableFlowTile, 'tileId' | 'mediaId' | 'asbToken' | 'imgSrc' | 'videoSrc'>,
): string[] {
  const tokens = new Set<string>();
  const tileId = typeof tile.tileId === 'string' ? tile.tileId.trim() : '';
  if (tileId) tokens.add(tileId);
  const mediaId = typeof tile.mediaId === 'string' ? tile.mediaId.trim() : '';
  if (mediaId) tokens.add(mediaId);
  const asbToken = typeof tile.asbToken === 'string' ? tile.asbToken.trim() : '';
  if (asbToken) tokens.add(asbToken);
  const imgToken = extractUrlClaimToken(tile.imgSrc);
  if (imgToken) tokens.add(imgToken);
  const videoToken = extractUrlClaimToken(tile.videoSrc);
  if (videoToken) tokens.add(videoToken);
  return [...tokens];
}

function buildPreparedSegments(
  segments: ReadonlyArray<ClaimableSegmentTarget>,
): {
  unfinished: Array<{
    segment: ClaimableSegmentTarget;
    normText: string;
    normPrompt: string;
    mediaId: string | null;
  }>;
  normTextCounts: Map<string, number>;
  segmentsByNormText: Map<string, ClaimableSegmentTarget[]>;
} {
  const unfinished: Array<{
    segment: ClaimableSegmentTarget;
    normText: string;
    normPrompt: string;
    mediaId: string | null;
  }> = [];
  const normTextCounts = new Map<string, number>();
  const segmentsByNormText = new Map<string, ClaimableSegmentTarget[]>();

  for (const segment of segments) {
    if (segment.status === 'ready') continue;
    const normText = normalizeClaimText(segment.segmentText);
    const normPrompt = normalizeClaimText(segment.renderedPrompt);
    const mediaId = typeof segment.mediaId === 'string' && segment.mediaId.trim()
      ? segment.mediaId.trim()
      : null;

    unfinished.push({ segment, normText, normPrompt, mediaId });

    if (normText.length > 0) {
      normTextCounts.set(normText, (normTextCounts.get(normText) ?? 0) + 1);
      const bucket = segmentsByNormText.get(normText);
      if (bucket) {
        bucket.push(segment);
      } else {
        segmentsByNormText.set(normText, [segment]);
      }
    }
  }

  return { unfinished, normTextCounts, segmentsByNormText };
}

function doesPromptMatchSegmentText(normAria: string, normSegText: string): boolean {
  if (normSegText.length < MIN_PROMPT_MATCH_LENGTH) return false;
  if (normAria.includes(normSegText)) return true;
  return normAria.length >= MIN_PROMPT_MATCH_LENGTH && normSegText.includes(normAria);
}

/**
 * Compute a deterministic 4-layer auto-claim plan matching visible Flow tiles
 * against unfinished segments (`status !== 'ready'`) while strictly respecting
 * baseline/error exclusions, duplicate-dialogue ambiguity guards, and 1-to-1 binding.
 */
export function matchClaimableFlowTiles(input: {
  tiles: ReadonlyArray<ClaimableFlowTile>;
  segments: ReadonlyArray<ClaimableSegmentTarget>;
  excludedTokens: ReadonlySet<string>;
  durationToleranceSec?: number;
  submittedOrphanSegmentIds?: ReadonlySet<string>;
  hasBaselineForPage?: boolean;
}): AutoClaimMatchPlan {
  const toleranceSec =
    typeof input.durationToleranceSec === 'number' &&
    Number.isFinite(input.durationToleranceSec) &&
    input.durationToleranceSec >= 0
      ? input.durationToleranceSec
      : DEFAULT_DURATION_TOLERANCE_SEC;

  const sortedTiles = [...input.tiles].sort((a, b) => a.index - b.index);
  const eligibleTiles: Array<{ tile: ClaimableFlowTile; claimTokens: string[] }> = [];
  let skippedBaselineCount = 0;
  let skippedErrorCount = 0;

  // Layer 1: Skip error tiles and baseline / already-claimed tiles.
  for (const tile of sortedTiles) {
    if (tile.hasError || tile.isErrorTile) {
      skippedErrorCount++;
      continue;
    }
    const claimTokens = extractClaimTokensFromTile(tile);
    if (claimTokens.some((token) => input.excludedTokens.has(token))) {
      skippedBaselineCount++;
      continue;
    }
    eligibleTiles.push({ tile, claimTokens });
  }

  const { unfinished, normTextCounts, segmentsByNormText } = buildPreparedSegments(input.segments);
  const assignedTiles = new Set<ClaimableFlowTile>();
  const assignedSegmentIds = new Set<string>();
  const matches: AutoClaimMatchItem[] = [];
  const ambiguous: AutoClaimAmbiguousItem[] = [];

  // Layer 2: Exact mediaId / tileId binding (highest priority).
  for (const entry of eligibleTiles) {
    const { tile, claimTokens } = entry;
    const tileMediaIds = new Set<string>();
    const cleanTileId = typeof tile.tileId === 'string' ? tile.tileId.trim() : '';
    const cleanMediaId = typeof tile.mediaId === 'string' ? tile.mediaId.trim() : '';
    if (cleanTileId) tileMediaIds.add(cleanTileId);
    if (cleanMediaId) tileMediaIds.add(cleanMediaId);
    if (tile.asbToken) tileMediaIds.add(tile.asbToken);
    for (const key of claimTokens) if (key.startsWith('asb:')) tileMediaIds.add(key);
    if (tileMediaIds.size === 0) continue;

    const hit = unfinished.find(
      (item) =>
        !assignedSegmentIds.has(item.segment.segmentId) &&
        item.mediaId !== null &&
        tileMediaIds.has(item.mediaId),
    );
    if (!hit) continue;

    assignedTiles.add(tile);
    assignedSegmentIds.add(hit.segment.segmentId);
    const inProgress = tile.hasProgress;
    const needsHoverVerify = !inProgress && (!tile.videoSrc || tile.durationSec === null);
    matches.push({
      tile,
      segment: hit.segment,
      layer: 'exact_media_id',
      inProgress,
      needsHoverVerify,
      claimTokens,
    });
  }

  // Tiles with a verified originalPrompt belonging to another segment (e.g. an already-ready sibling)
  // or a superseded older attempt are excluded from Layer 3.5/4 heuristic correlation.
  const blockedFromOrphanFallbackTiles = new Set<ClaimableFlowTile>();

  // Layer 3: Unique prompt matching with duplicate-dialogue guard & duration check.
  for (const entry of eligibleTiles) {
    const { tile, claimTokens } = entry;
    if (assignedTiles.has(tile)) continue;

    const normOriginal =
      typeof tile.originalPrompt === 'string' && tile.originalPrompt.trim()
        ? normalizeClaimText(tile.originalPrompt)
        : '';
    const normPromptSource = normOriginal || normalizeClaimText(tile.promptAria);
    if (!normPromptSource) continue;

    let candidates = unfinished.filter((item) =>
      doesPromptMatchSegmentText(normPromptSource, item.normText),
    );
    if (candidates.length === 0) {
      candidates = unfinished.filter(
        (item) =>
          item.normPrompt.length >= MIN_PROMPT_MATCH_LENGTH &&
          normPromptSource === item.normPrompt,
      );
    }
    if (candidates.length === 0) {
      if (normOriginal.length >= MIN_PROMPT_MATCH_LENGTH) {
        // Exact original prompt was read and definitively does not match any unfinished segment.
        blockedFromOrphanFallbackTiles.add(tile);
      }
      continue;
    }

    if (candidates.length > 1) {
      const firstNorm = candidates[0]?.normText ?? '';
      const allSameText =
        firstNorm.length > 0 && candidates.every((c) => c.normText === firstNorm);
      ambiguous.push({
        tile,
        candidateSegmentIds: candidates.map((c) => c.segment.segmentId),
        reason: allSameText ? 'duplicate_segment_text' : 'multiple_matching_segments',
      });
      if (normOriginal.length >= MIN_PROMPT_MATCH_LENGTH) {
        blockedFromOrphanFallbackTiles.add(tile);
      }
      continue;
    }

    const candidate = candidates[0];
    if (!candidate) continue;

    const duplicateCount = candidate.normText.length > 0
      ? (normTextCounts.get(candidate.normText) ?? 0)
      : 0;
    if (duplicateCount > 1) {
      const dupSegments = segmentsByNormText.get(candidate.normText) ?? [candidate.segment];
      ambiguous.push({
        tile,
        candidateSegmentIds: dupSegments.map((s) => s.segmentId),
        reason: 'duplicate_segment_text',
      });
      if (normOriginal.length >= MIN_PROMPT_MATCH_LENGTH) {
        blockedFromOrphanFallbackTiles.add(tile);
      }
      continue;
    }

    if (assignedSegmentIds.has(candidate.segment.segmentId)) {
      if (normOriginal.length >= MIN_PROMPT_MATCH_LENGTH) {
        // A newer tile (smaller index) already claimed this exact segment.
        blockedFromOrphanFallbackTiles.add(tile);
      }
      continue;
    }

    if (
      tile.durationSec !== null &&
      Number.isFinite(tile.durationSec) &&
      Math.abs(tile.durationSec - candidate.segment.targetDurationSec) > toleranceSec
    ) {
      continue;
    }

    assignedTiles.add(tile);
    assignedSegmentIds.add(candidate.segment.segmentId);
    const inProgress = tile.hasProgress;
    const needsHoverVerify = !inProgress && (!tile.videoSrc || tile.durationSec === null);
    matches.push({
      tile,
      segment: candidate.segment,
      layer: 'prompt_unique',
      inProgress,
      needsHoverVerify,
      claimTokens,
    });
  }

  // Layer 3.5: Submission-Baseline New-Tile Correlation per (clientId, tabId)
  // When mediaId is missing and Flow rewrote promptAria, safely correlate a newly appeared
  // non-baseline completed tile on that exact tab within [submittedAt - 5000, completedAt]
  // ONLY when tabInFlightCount <= 1 and strictly 1 unattributed tile + 1 candidate share the tab.
  if (input.hasBaselineForPage === true) {
    const tilesByTab = new Map<
      string,
      Array<{ tile: ClaimableFlowTile; claimTokens: string[]; tileTs: number | null }>
    >();

    for (const entry of eligibleTiles) {
      const { tile, claimTokens } = entry;
      if (assignedTiles.has(tile) || blockedFromOrphanFallbackTiles.has(tile)) continue;
      const clientId = typeof tile.clientId === 'string' ? tile.clientId.trim() : '';
      const tabId = tile.tabId;
      if (!clientId || typeof tabId !== 'number' || !Number.isFinite(tabId)) continue;
      const tileTs =
        typeof tile.completedAt === 'number' && Number.isFinite(tile.completedAt)
          ? tile.completedAt
          : typeof tile.observedAt === 'number' && Number.isFinite(tile.observedAt)
            ? tile.observedAt
            : null;
      const tabKey = `${clientId}::${tabId}`;
      const bucket = tilesByTab.get(tabKey);
      if (bucket) {
        bucket.push({ tile, claimTokens, tileTs });
      } else {
        tilesByTab.set(tabKey, [{ tile, claimTokens, tileTs }]);
      }
    }

    const hasAnyTabScopedCandidates = unfinished.some(
      (u) =>
        !assignedSegmentIds.has(u.segment.segmentId) &&
        typeof u.segment.assignedClientId === 'string' &&
        u.segment.assignedClientId.trim().length > 0 &&
        typeof u.segment.assignedTabId === 'number' &&
        Number.isFinite(u.segment.assignedTabId),
    );

    for (const [tabKey, tabTiles] of tilesByTab.entries()) {
      const sepIdx = tabKey.lastIndexOf('::');
      const clientId = tabKey.slice(0, sepIdx);
      const tabId = Number(tabKey.slice(sepIdx + 2));

      const tabCandidates = unfinished.filter(
        (u) =>
          !assignedSegmentIds.has(u.segment.segmentId) &&
          u.segment.assignedClientId === clientId &&
          u.segment.assignedTabId === tabId &&
          typeof u.segment.submittedAt === 'number' &&
          Number.isFinite(u.segment.submittedAt),
      );
      if (tabCandidates.length === 0) {
        // Tile belongs to a different (clientId, tabId) than any tab-scoped candidate:
        // block it from Layer 4 orphan fallback so cross-tab misattribution cannot occur.
        if (hasAnyTabScopedCandidates) {
          for (const t of tabTiles) {
            blockedFromOrphanFallbackTiles.add(t.tile);
          }
        }
        continue;
      }

      if (tabTiles.length >= 2) {
        for (const t of tabTiles) {
          blockedFromOrphanFallbackTiles.add(t.tile);
          ambiguous.push({
            tile: t.tile,
            candidateSegmentIds: tabCandidates.map((c) => c.segment.segmentId),
            reason: 'multiple_unattributed_tab_tiles',
          });
        }
        continue;
      }

      const tabTileEntry = tabTiles[0];
      if (!tabTileEntry) continue;

      // Single unmatched tile on this tab, but if it already has an unmatched mediaId,
      // is still in progress, or lacks a timestamp, Layer 3.5 must not guess.
      if (
        (typeof tabTileEntry.tile.mediaId === 'string' &&
          tabTileEntry.tile.mediaId.trim().length > 0) ||
        tabTileEntry.tile.hasProgress ||
        tabTileEntry.tileTs === null
      ) {
        blockedFromOrphanFallbackTiles.add(tabTileEntry.tile);
        continue;
      }

      const hasMultiInFlight = tabCandidates.some(
        (c) => (c.segment.tabInFlightCount ?? 0) > 1,
      );
      if (hasMultiInFlight || tabCandidates.length >= 2) {
        blockedFromOrphanFallbackTiles.add(tabTileEntry.tile);
        ambiguous.push({
          tile: tabTileEntry.tile,
          candidateSegmentIds: tabCandidates.map((c) => c.segment.segmentId),
          reason: 'multiple_unattributed_tab_candidates',
        });
        continue;
      }

      const candidate = tabCandidates[0];
      if (!candidate) continue;

      const submittedAt = candidate.segment.submittedAt!;
      const completedBound =
        typeof tabTileEntry.tile.completedAt === 'number' &&
        Number.isFinite(tabTileEntry.tile.completedAt)
          ? tabTileEntry.tile.completedAt
          : tabTileEntry.tileTs;
      const inWindow =
        tabTileEntry.tileTs >= submittedAt - 5_000 &&
        tabTileEntry.tileTs <= completedBound;
      if (!inWindow) {
        blockedFromOrphanFallbackTiles.add(tabTileEntry.tile);
        continue;
      }

      const tileAssetSig =
        typeof tabTileEntry.tile.assetSignature === 'string'
          ? tabTileEntry.tile.assetSignature.trim()
          : '';
      const segAssetSig =
        typeof candidate.segment.assetSignature === 'string'
          ? candidate.segment.assetSignature.trim()
          : '';
      if (tileAssetSig && segAssetSig && tileAssetSig !== segAssetSig) {
        blockedFromOrphanFallbackTiles.add(tabTileEntry.tile);
        continue;
      }

      if (
        tabTileEntry.tile.durationSec !== null &&
        Number.isFinite(tabTileEntry.tile.durationSec) &&
        Math.abs(tabTileEntry.tile.durationSec - candidate.segment.targetDurationSec) >
          toleranceSec
      ) {
        blockedFromOrphanFallbackTiles.add(tabTileEntry.tile);
        continue;
      }

      assignedTiles.add(tabTileEntry.tile);
      assignedSegmentIds.add(candidate.segment.segmentId);
      const needsHoverVerify =
        !tabTileEntry.tile.videoSrc || tabTileEntry.tile.durationSec === null;
      matches.push({
        tile: tabTileEntry.tile,
        segment: candidate.segment,
        layer: 'submission_baseline_correlation',
        inProgress: false,
        needsHoverVerify,
        claimTokens: tabTileEntry.claimTokens,
      });
    }
  }

  // Layer 4: Unique post-submit orphan recovery on baseline-recorded pages when Flow replaced prompt with AI summary.
  if (
    input.hasBaselineForPage === true &&
    input.submittedOrphanSegmentIds &&
    input.submittedOrphanSegmentIds.size > 0
  ) {
    const orphanIds = input.submittedOrphanSegmentIds;
    const remainingEligible = eligibleTiles.filter(
      (e) => !assignedTiles.has(e.tile) && !blockedFromOrphanFallbackTiles.has(e.tile),
    );
    const orphanCandidates = unfinished.filter(
      (u) => !assignedSegmentIds.has(u.segment.segmentId) && orphanIds.has(u.segment.segmentId),
    );

    if (remainingEligible.length === 1 && orphanCandidates.length === 1) {
      const entry = remainingEligible[0];
      const candidate = orphanCandidates[0];
      if (entry && candidate) {
        const durationMismatch =
          !entry.tile.hasProgress &&
          entry.tile.durationSec !== null &&
          Number.isFinite(entry.tile.durationSec) &&
          Math.abs(entry.tile.durationSec - candidate.segment.targetDurationSec) > toleranceSec;

        if (!durationMismatch) {
          assignedTiles.add(entry.tile);
          assignedSegmentIds.add(candidate.segment.segmentId);
          const inProgress = entry.tile.hasProgress;
          const needsHoverVerify =
            !inProgress && (!entry.tile.videoSrc || entry.tile.durationSec === null);
          matches.push({
            tile: entry.tile,
            segment: candidate.segment,
            layer: 'single_submitted_orphan',
            inProgress,
            needsHoverVerify,
            claimTokens: entry.claimTokens,
          });
        }
      }
    } else if (remainingEligible.length > 0 && orphanCandidates.length > 0) {
      for (const entry of remainingEligible) {
        ambiguous.push({
          tile: entry.tile,
          candidateSegmentIds: orphanCandidates.map((c) => c.segment.segmentId),
          reason: 'multiple_unmatched_orphans',
        });
      }
    }
  }

  matches.sort((a, b) => a.tile.index - b.tile.index);

  return {
    matches,
    ambiguous,
    skippedBaselineCount,
    skippedErrorCount,
  };
}
