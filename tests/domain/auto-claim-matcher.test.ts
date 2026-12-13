import { describe, expect, it } from 'vitest';
import {
  extractClaimTokensFromTile,
  matchClaimableFlowTiles,
  normalizeClaimText,
  normalizeFlowPageKey,
  type ClaimableFlowTile,
  type ClaimableSegmentTarget,
} from '../../src/domain/auto-claim-matcher.js';

function makeTile(overrides: Partial<ClaimableFlowTile> = {}): ClaimableFlowTile {
  return {
    index: 0,
    tileId: null,
    mediaId: null,
    imgSrc: null,
    videoSrc: null,
    durationSec: null,
    promptAria: '',
    hasProgress: false,
    hasError: false,
    ...overrides,
  };
}

function makeSegment(overrides: Partial<ClaimableSegmentTarget> = {}): ClaimableSegmentTarget {
  return {
    projectId: 'proj-1',
    segmentId: 'seg-1',
    segmentIndex: 0,
    segmentText: 'မင်္ဂလာပါ ခင်ဗျာ။',
    renderedPrompt: 'Speak: "မင်္ဂလာပါ ခင်ဗျာ။" cinematic shot',
    targetDurationSec: 8,
    mediaId: null,
    status: 'pending',
    ...overrides,
  };
}

describe('auto-claim-matcher', () => {
  it('binds the exact ASB identity of an interrupted download among generic cards', () => {
    const tiles = ['other', 'target'].map((token, index) => makeTile({
      index, videoSrc: 'https://flow.google.com/asb/' + token + '=v', durationSec: 8, promptAria: 'Talking',
    }));
    const segments = [makeSegment({ status: 'needs_check', mediaId: 'asb:target' })];
    expect(matchClaimableFlowTiles({ tiles, segments, excludedTokens: new Set() }).matches)
      .toMatchObject([{ tile: { index: 1 }, layer: 'exact_media_id' }]);
    expect(matchClaimableFlowTiles({ tiles, segments, excludedTokens: new Set(['asb:target']) }).matches).toHaveLength(0);
  });

  it('normalizes Flow project URLs consistently across flow.google.com and labs.google', () => {
    expect(normalizeFlowPageKey('https://flow.google.com/project/AbC-123?tab=videos')).toBe(
      'project:AbC-123',
    );
    expect(normalizeFlowPageKey('https://labs.google/fx/tools/flow/project/AbC-123/')).toBe(
      'project:AbC-123',
    );
    expect(normalizeFlowPageKey('https://FLOW.GOOGLE.COM/fx/tools/flow/')).toBe(
      'https://flow.google.com/fx/tools/flow',
    );
    expect(normalizeFlowPageKey('https://flow.google.com/')).toBe('https://flow.google.com');
    expect(normalizeFlowPageKey('')).toBe('flow:default');
    expect(normalizeFlowPageKey('about:blank')).toBe('flow:default');
    expect(normalizeFlowPageKey('not-a-url')).toBe('flow:default');
  });

  it('normalizes Burmese & Latin claim text while preserving Myanmar combining marks', () => {
    const raw = '\uFEFF"မင်္ဂလာပါ\u200B ခင်ဗျာ။" [Scene 01] — Hello, WORLD!';
    expect(normalizeClaimText(raw)).toBe('မင်္ဂလာပါ ခင်ဗျာ scene 01 hello world');

    // Preserves canonical Myanmar codas/conjuncts and strips Myanmar section punctuation
    expect(normalizeClaimText('မန္တလေးမြို့ နှင့် ကျောင်း။')).toBe('မန္တလေးမြို့ နှင့် ကျောင်း');
  });

  it('extracts deduplicated claim tokens matching flow-driver URL conventions', () => {
    const tokens = extractClaimTokensFromTile({
      tileId: 'tile-1',
      mediaId: 'media-1',
      asbToken: 'asb:tokXYZ_99',
      imgSrc: 'https://labs.google/fx/api/trpc/asb/tokXYZ_99=s512',
      videoSrc: 'https://lh3.googleusercontent.com/asb/tokXYZ_99=mm,22,15',
    });
    expect(tokens).toEqual(['tile-1', 'media-1', 'asb:tokXYZ_99']);

    const asbOnlyTokens = extractClaimTokensFromTile({
      tileId: null,
      mediaId: null,
      asbToken: 'asb:onlyToken_88',
      imgSrc: null,
      videoSrc: null,
    });
    expect(asbOnlyTokens).toEqual(['asb:onlyToken_88']);

    const videoTokens = extractClaimTokensFromTile({
      tileId: null,
      mediaId: '  ',
      imgSrc: 'data:image/png;base64,AAAA',
      videoSrc: 'https://flow-content.google/video/vid_42?token=secret',
    });
    expect(videoTokens).toEqual(['video:vid_42']);

    const genericTokens = extractClaimTokensFromTile({
      tileId: null,
      mediaId: null,
      imgSrc: 'https://storage.googleapis.com/bucket/video/clip_77/out.mp4',
      videoSrc: 'https://CDN.Example.com/media/clip.mp4?auth=1#t=2',
    });
    expect(genericTokens).toEqual([
      'video:clip_77',
      'url:https://cdn.example.com/media/clip.mp4',
    ]);
  });

  it('skips error and baseline tiles in Layer 1 and prioritizes exact_media_id in Layer 2', () => {
    const errorTile = makeTile({
      index: 0,
      tileId: 'err-1',
      hasError: true,
      promptAria: 'မင်္ဂလာပါ ခင်ဗျာ',
    });
    const legacyErrorTile = makeTile({
      index: 1,
      tileId: 'err-2',
      isErrorTile: true,
      promptAria: 'မင်္ဂလာပါ ခင်ဗျာ',
    });
    const baselineTile = makeTile({
      index: 2,
      tileId: 'base-tile',
      imgSrc: 'https://flow.google.com/asb/baseToken=s512',
      promptAria: 'မင်္ဂလာပါ ခင်ဗျာ',
    });
    const exactProgressTile = makeTile({
      index: 3,
      tileId: 'tile-exact',
      mediaId: 'media-exact-1',
      hasProgress: true,
      promptAria: 'unrelated prompt',
    });
    const exactLazyTile = makeTile({
      index: 4,
      mediaId: 'media-exact-2',
      imgSrc: 'https://flow.google.com/asb/newAsb2=s512',
      videoSrc: null,
      durationSec: null,
      hasProgress: false,
    });

    const seg1 = makeSegment({
      segmentId: 'seg-1',
      mediaId: 'media-exact-1',
      status: 'generating',
    });
    const seg2 = makeSegment({
      segmentId: 'seg-2',
      segmentIndex: 1,
      mediaId: 'media-exact-2',
      status: 'pending',
    });
    const readySeg = makeSegment({
      segmentId: 'seg-ready',
      segmentIndex: 2,
      mediaId: 'base-tile',
      status: 'ready',
    });

    const plan = matchClaimableFlowTiles({
      tiles: [exactLazyTile, baselineTile, errorTile, exactProgressTile, legacyErrorTile],
      segments: [seg1, seg2, readySeg],
      excludedTokens: new Set(['asb:baseToken']),
    });

    expect(plan.skippedErrorCount).toBe(2);
    expect(plan.skippedBaselineCount).toBe(1);
    expect(plan.ambiguous).toHaveLength(0);
    expect(plan.matches).toHaveLength(2);

    expect(plan.matches[0]?.segment.segmentId).toBe('seg-1');
    expect(plan.matches[0]?.layer).toBe('exact_media_id');
    expect(plan.matches[0]?.inProgress).toBe(true);
    expect(plan.matches[0]?.needsHoverVerify).toBe(false);

    expect(plan.matches[1]?.segment.segmentId).toBe('seg-2');
    expect(plan.matches[1]?.layer).toBe('exact_media_id');
    expect(plan.matches[1]?.inProgress).toBe(false);
    expect(plan.matches[1]?.needsHoverVerify).toBe(true);
    expect(plan.matches[1]?.claimTokens).toContain('asb:newAsb2');
  });

  it('matches unique prompts in Layer 3, supports lazy hover verify, and rejects duration mismatches', () => {
    const segBurmese = makeSegment({
      segmentId: 'seg-my',
      segmentIndex: 0,
      segmentText: 'ဒီနေ့တော့ အထူးထုတ်ကုန်တစ်ခုကို မိတ်ဆက်ပေးချင်ပါတယ်။',
      renderedPrompt: 'Burmese presenter speaking',
      targetDurationSec: 8,
    });
    const segFallback = makeSegment({
      segmentId: 'seg-fb',
      segmentIndex: 1,
      segmentText: 'OK',
      renderedPrompt: 'Close-up neon studio shot with smooth dolly in',
      targetDurationSec: 6,
    });

    // Wrong duration on index 0 should be skipped, allowing index 1 (lazy hover) to claim seg-my
    const wrongDurationTile = makeTile({
      index: 0,
      tileId: 'wrong-dur',
      videoSrc: 'https://flow.google.com/asb/wrongDur=mm,22,15',
      durationSec: 4,
      promptAria: 'Speak: "ဒီနေ့တော့ အထူးထုတ်ကုန်တစ်ခုကို မိတ်ဆက်ပေးချင်ပါတယ်။"',
    });
    const lazyMatchTile = makeTile({
      index: 1,
      tileId: 'lazy-match',
      imgSrc: 'https://flow.google.com/asb/lazyMatch=s512',
      videoSrc: null,
      durationSec: null,
      promptAria: 'Speak: "ဒီနေ့တော့ အထူးထုတ်ကုန်တစ်ခုကို မိတ်ဆက်ပေးချင်ပါတယ်။"',
    });
    const fallbackMatchTile = makeTile({
      index: 2,
      tileId: 'fb-match',
      videoSrc: 'https://flow.google.com/asb/fbMatch=mm,22,15',
      durationSec: 6.5,
      promptAria: 'Close-up neon studio shot with smooth dolly in!',
    });

    const plan = matchClaimableFlowTiles({
      tiles: [wrongDurationTile, lazyMatchTile, fallbackMatchTile],
      segments: [segBurmese, segFallback],
      excludedTokens: new Set(),
      durationToleranceSec: 1.8,
    });

    expect(plan.ambiguous).toHaveLength(0);
    expect(plan.matches).toHaveLength(2);
    expect(plan.matches[0]?.tile.tileId).toBe('lazy-match');
    expect(plan.matches[0]?.segment.segmentId).toBe('seg-my');
    expect(plan.matches[0]?.layer).toBe('prompt_unique');
    expect(plan.matches[0]?.needsHoverVerify).toBe(true);

    expect(plan.matches[1]?.tile.tileId).toBe('fb-match');
    expect(plan.matches[1]?.segment.segmentId).toBe('seg-fb');
    expect(plan.matches[1]?.needsHoverVerify).toBe(false);
  });

  it('flags duplicate unfinished dialogues and multi-segment matches as ambiguous instead of guessing', () => {
    const dupA = makeSegment({
      segmentId: 'seg-dup-a',
      segmentIndex: 0,
      segmentText: 'ကျေးဇူးတင်ပါတယ် ခင်ဗျာ။',
      status: 'pending',
    });
    const dupB = makeSegment({
      segmentId: 'seg-dup-b',
      segmentIndex: 1,
      segmentText: 'ကျေးဇူးတင်ပါတယ် ခင်ဗျာ',
      status: 'failed',
    });
    const segMulti1 = makeSegment({
      segmentId: 'seg-m1',
      segmentIndex: 2,
      segmentText: 'Alpha scene',
      status: 'pending',
    });
    const segMulti2 = makeSegment({
      segmentId: 'seg-m2',
      segmentIndex: 3,
      segmentText: 'Beta scene',
      status: 'pending',
    });

    const dupTile = makeTile({
      index: 0,
      tileId: 'dup-tile',
      promptAria: 'Speak: ကျေးဇူးတင်ပါတယ် ခင်ဗျာ။',
      durationSec: 8,
      videoSrc: 'https://flow.google.com/asb/dupTile=mm,22,15',
    });
    const multiTile = makeTile({
      index: 1,
      tileId: 'multi-tile',
      promptAria: 'Alpha scene transitioning to Beta scene',
      durationSec: 8,
      videoSrc: 'https://flow.google.com/asb/multiTile=mm,22,15',
    });

    const plan = matchClaimableFlowTiles({
      tiles: [dupTile, multiTile],
      segments: [dupA, dupB, segMulti1, segMulti2],
      excludedTokens: new Set(),
    });

    expect(plan.matches).toHaveLength(0);
    expect(plan.ambiguous).toHaveLength(2);
    expect(plan.ambiguous[0]?.candidateSegmentIds).toEqual(['seg-dup-a', 'seg-dup-b']);
    expect(plan.ambiguous[0]?.reason).toBe('duplicate_segment_text');
    expect(plan.ambiguous[1]?.candidateSegmentIds).toEqual(['seg-m1', 'seg-m2']);
    expect(plan.ambiguous[1]?.reason).toBe('multiple_matching_segments');
  });

  it('enforces strict 1-to-1 assignment preferring topmost tile index when two tiles match one unique segment', () => {
    const uniqueSeg = makeSegment({
      segmentId: 'seg-uniq',
      segmentText: 'Unique dialogue line for testing',
      targetDurationSec: 8,
    });
    const olderTile = makeTile({
      index: 3,
      tileId: 'older',
      videoSrc: 'https://flow.google.com/asb/older=mm,22,15',
      durationSec: 8,
      promptAria: 'Unique dialogue line for testing',
    });
    const newerTopTile = makeTile({
      index: 0,
      tileId: 'newer-top',
      videoSrc: 'https://flow.google.com/asb/newer=mm,22,15',
      durationSec: 8,
      promptAria: 'Unique dialogue line for testing',
    });

    const plan = matchClaimableFlowTiles({
      tiles: [olderTile, newerTopTile],
      segments: [uniqueSeg],
      excludedTokens: new Set(),
    });

    expect(plan.matches).toHaveLength(1);
    expect(plan.matches[0]?.tile.tileId).toBe('newer-top');
    expect(plan.ambiguous).toHaveLength(0);
  });

  it('Layer 4 (single_submitted_orphan) claims 1 new AI-summarized tile when baseline is recorded and guards mismatches/ambiguity', () => {
    const orphanSeg = makeSegment({
      segmentId: 'seg-orphan-1',
      segmentText: 'မင်္ဂလာပါ ခင်ဗျာ။ ဒီနေ့တော့ အထူးသတင်းတင်ဆက်ပေးပါမယ်။',
      renderedPrompt: 'Burmese host speaking warmly in modern studio',
      targetDurationSec: 8,
      status: 'needs_check',
    });
    const aiSummarizedTile = makeTile({
      index: 0,
      tileId: null,
      mediaId: null,
      asbToken: 'asb:aiSummaryTok1',
      imgSrc: 'https://lh3.googleusercontent.com/asb/aiSummaryTok1=s512',
      videoSrc: null,
      durationSec: null,
      promptAria: 'Person speaking Burmese in studio',
      hasProgress: false,
      hasError: false,
    });

    // 1. Claims cleanly when hasBaselineForPage === true and 1 tile + 1 submitted orphan
    const claimedPlan = matchClaimableFlowTiles({
      tiles: [aiSummarizedTile],
      segments: [orphanSeg],
      excludedTokens: new Set(),
      submittedOrphanSegmentIds: new Set(['seg-orphan-1']),
      hasBaselineForPage: true,
    });
    expect(claimedPlan.matches).toHaveLength(1);
    expect(claimedPlan.matches[0]?.layer).toBe('single_submitted_orphan');
    expect(claimedPlan.matches[0]?.segment.segmentId).toBe('seg-orphan-1');
    expect(claimedPlan.matches[0]?.needsHoverVerify).toBe(true);
    expect(claimedPlan.matches[0]?.claimTokens).toContain('asb:aiSummaryTok1');
    expect(claimedPlan.ambiguous).toHaveLength(0);

    // 2. Refuses Layer 4 when hasBaselineForPage is false (could be old unknown tiles on page)
    const noBaselinePlan = matchClaimableFlowTiles({
      tiles: [aiSummarizedTile],
      segments: [orphanSeg],
      excludedTokens: new Set(),
      submittedOrphanSegmentIds: new Set(['seg-orphan-1']),
      hasBaselineForPage: false,
    });
    expect(noBaselinePlan.matches).toHaveLength(0);
    expect(noBaselinePlan.ambiguous).toHaveLength(0);

    // 3. Rejects duration mismatch in Layer 4
    const wrongDurTile = makeTile({
      index: 0,
      tileId: null,
      mediaId: null,
      asbToken: 'asb:wrongDurOrphan',
      videoSrc: 'https://lh3.googleusercontent.com/asb/wrongDurOrphan=mm,22,15',
      durationSec: 4,
      promptAria: 'Person speaking Burmese in studio',
    });
    const mismatchPlan = matchClaimableFlowTiles({
      tiles: [wrongDurTile],
      segments: [orphanSeg],
      excludedTokens: new Set(),
      submittedOrphanSegmentIds: new Set(['seg-orphan-1']),
      hasBaselineForPage: true,
    });
    expect(mismatchPlan.matches).toHaveLength(0);
    expect(mismatchPlan.ambiguous).toHaveLength(0);

    // 4. Reports multiple_unmatched_orphans ambiguous when 2 new tiles or 2 submitted orphans exist
    const secondTile = makeTile({
      index: 1,
      tileId: null,
      mediaId: null,
      asbToken: 'asb:aiSummaryTok2',
      promptAria: 'Another person talking',
    });
    const twoTilesPlan = matchClaimableFlowTiles({
      tiles: [aiSummarizedTile, secondTile],
      segments: [orphanSeg],
      excludedTokens: new Set(),
      submittedOrphanSegmentIds: new Set(['seg-orphan-1']),
      hasBaselineForPage: true,
    });
    expect(twoTilesPlan.matches).toHaveLength(0);
    expect(twoTilesPlan.ambiguous).toHaveLength(2);
    expect(twoTilesPlan.ambiguous.every((a) => a.reason === 'multiple_unmatched_orphans')).toBe(true);

    const orphanSeg2 = makeSegment({
      segmentId: 'seg-orphan-2',
      segmentIndex: 1,
      segmentText: 'Second unrelated sentence',
      status: 'needs_check',
    });
    const twoOrphansPlan = matchClaimableFlowTiles({
      tiles: [aiSummarizedTile],
      segments: [orphanSeg, orphanSeg2],
      excludedTokens: new Set(),
      submittedOrphanSegmentIds: new Set(['seg-orphan-1', 'seg-orphan-2']),
      hasBaselineForPage: true,
    });
    expect(twoOrphansPlan.matches).toHaveLength(0);
    expect(twoOrphansPlan.ambiguous).toHaveLength(1);
    expect(twoOrphansPlan.ambiguous[0]?.reason).toBe('multiple_unmatched_orphans');
    expect(twoOrphansPlan.ambiguous[0]?.candidateSegmentIds).toEqual(['seg-orphan-1', 'seg-orphan-2']);
  });

  it('Layer 3.5 (submission_baseline_correlation) correlates AI-rewritten tiles per (clientId, tabId) within submission window and blocks ambiguity', () => {
    const segA = makeSegment({
      segmentId: 'seg-tab-a',
      segmentIndex: 0,
      segmentText: 'ခရစ်တော်ဟာ မကြာခင် ကြွလာတော်မူမှာပါ။',
      renderedPrompt: 'Burmese presenter speaking calmly',
      targetDurationSec: 8,
      status: 'polling',
      assignedClientId: 'client-A',
      assignedTabId: 101,
      submittedAt: 100_000,
      tabInFlightCount: 1,
      assetSignature: 'asset-sha-1',
    });
    const segB = makeSegment({
      segmentId: 'seg-tab-b',
      segmentIndex: 1,
      segmentText: 'ဒီနေ့တော့ အထူးသတင်းတစ်ခု မျှဝေပေးပါမယ်။',
      renderedPrompt: 'Burmese presenter smiling in studio',
      targetDurationSec: 8,
      status: 'polling',
      assignedClientId: 'client-B',
      assignedTabId: 202,
      submittedAt: 102_000,
      tabInFlightCount: 1,
      assetSignature: 'asset-sha-2',
    });

    const tileA = makeTile({
      index: 0,
      tileId: null,
      mediaId: null,
      asbToken: 'asb:tabATok',
      imgSrc: 'https://lh3.googleusercontent.com/asb/tabATok=s512',
      videoSrc: 'https://lh3.googleusercontent.com/asb/tabATok=mm,22,15',
      durationSec: 8,
      promptAria: 'Person walking and speaking Burmese',
      hasProgress: false,
      clientId: 'client-A',
      tabId: 101,
      observedAt: 120_000,
      completedAt: 120_000,
      assetSignature: 'asset-sha-1',
    });
    const tileB = makeTile({
      index: 1,
      tileId: null,
      mediaId: null,
      asbToken: 'asb:tabBTok',
      imgSrc: 'https://lh3.googleusercontent.com/asb/tabBTok=s512',
      videoSrc: null,
      durationSec: null,
      promptAria: 'Speaker talking indoors',
      hasProgress: false,
      clientId: 'client-B',
      tabId: 202,
      observedAt: 125_000,
      completedAt: 125_000,
      assetSignature: 'asset-sha-2',
    });

    // 1. Concurrent 2-browser match: both correlate unambiguously on their respective (clientId, tabId)
    const concurrentPlan = matchClaimableFlowTiles({
      tiles: [tileA, tileB],
      segments: [segA, segB],
      excludedTokens: new Set(),
      hasBaselineForPage: true,
    });
    expect(concurrentPlan.ambiguous).toHaveLength(0);
    expect(concurrentPlan.matches).toHaveLength(2);
    expect(concurrentPlan.matches[0]?.layer).toBe('submission_baseline_correlation');
    expect(concurrentPlan.matches[0]?.segment.segmentId).toBe('seg-tab-a');
    expect(concurrentPlan.matches[0]?.needsHoverVerify).toBe(false);
    expect(concurrentPlan.matches[1]?.layer).toBe('submission_baseline_correlation');
    expect(concurrentPlan.matches[1]?.segment.segmentId).toBe('seg-tab-b');
    expect(concurrentPlan.matches[1]?.needsHoverVerify).toBe(true);

    // 2. Allows 5s clock jitter before submittedAt, rejects > 5s earlier or assetSignature mismatch
    const jitterTile = makeTile({
      ...tileA,
      completedAt: 96_000, // 4s before submittedAt (100_000) -> within [submittedAt - 5000, completedAt]
    });
    const jitterPlan = matchClaimableFlowTiles({
      tiles: [jitterTile],
      segments: [segA],
      excludedTokens: new Set(),
      hasBaselineForPage: true,
    });
    expect(jitterPlan.matches).toHaveLength(1);
    expect(jitterPlan.matches[0]?.layer).toBe('submission_baseline_correlation');

    const staleTile = makeTile({
      ...tileA,
      completedAt: 90_000, // 10s before submittedAt -> too old
    });
    const stalePlan = matchClaimableFlowTiles({
      tiles: [staleTile],
      segments: [segA],
      excludedTokens: new Set(),
      hasBaselineForPage: true,
    });
    expect(stalePlan.matches).toHaveLength(0);

    const wrongAssetTile = makeTile({
      ...tileA,
      assetSignature: 'asset-sha-OTHER',
    });
    const wrongAssetPlan = matchClaimableFlowTiles({
      tiles: [wrongAssetTile],
      segments: [segA],
      excludedTokens: new Set(),
      hasBaselineForPage: true,
    });
    expect(wrongAssetPlan.matches).toHaveLength(0);

    // 3. Refuses when hasBaselineForPage is false
    const noBaselinePlan = matchClaimableFlowTiles({
      tiles: [tileA],
      segments: [segA],
      excludedTokens: new Set(),
      hasBaselineForPage: false,
    });
    expect(noBaselinePlan.matches).toHaveLength(0);

    // 4. Never guesses when >= 2 unattributed tiles share the same (clientId, tabId)
    const tileA2 = makeTile({
      ...tileA,
      index: 2,
      asbToken: 'asb:tabATok2',
    });
    const twoTabTilesPlan = matchClaimableFlowTiles({
      tiles: [tileA, tileA2],
      segments: [segA],
      excludedTokens: new Set(),
      submittedOrphanSegmentIds: new Set(['seg-tab-a']),
      hasBaselineForPage: true,
    });
    expect(twoTabTilesPlan.matches).toHaveLength(0);
    expect(twoTabTilesPlan.ambiguous).toHaveLength(2);
    expect(twoTabTilesPlan.ambiguous.every((a) => a.reason === 'multiple_unattributed_tab_tiles')).toBe(true);

    // 5. Never guesses when tabInFlightCount >= 2 or >= 2 candidates share the tab (even with Layer 4 orphan IDs)
    const segAInFlight2 = makeSegment({
      ...segA,
      tabInFlightCount: 2,
    });
    const multiInFlightPlan = matchClaimableFlowTiles({
      tiles: [tileA],
      segments: [segAInFlight2],
      excludedTokens: new Set(),
      submittedOrphanSegmentIds: new Set(['seg-tab-a']),
      hasBaselineForPage: true,
    });
    expect(multiInFlightPlan.matches).toHaveLength(0);
    expect(multiInFlightPlan.ambiguous).toHaveLength(1);
    expect(multiInFlightPlan.ambiguous[0]?.reason).toBe('multiple_unattributed_tab_candidates');

    // 6. Layer 3.5 blocks Layer 4 orphan fallback when rejected by window, assetSignature, duration, or different tabId
    const staleWithOrphan = matchClaimableFlowTiles({
      tiles: [staleTile],
      segments: [segA],
      excludedTokens: new Set(),
      submittedOrphanSegmentIds: new Set(['seg-tab-a']),
      hasBaselineForPage: true,
    });
    expect(staleWithOrphan.matches).toHaveLength(0);

    const wrongAssetWithOrphan = matchClaimableFlowTiles({
      tiles: [wrongAssetTile],
      segments: [segA],
      excludedTokens: new Set(),
      submittedOrphanSegmentIds: new Set(['seg-tab-a']),
      hasBaselineForPage: true,
    });
    expect(wrongAssetWithOrphan.matches).toHaveLength(0);

    const wrongDurationWithOrphan = matchClaimableFlowTiles({
      tiles: [makeTile({ ...tileA, durationSec: 4 })],
      segments: [segA],
      excludedTokens: new Set(),
      submittedOrphanSegmentIds: new Set(['seg-tab-a']),
      hasBaselineForPage: true,
    });
    expect(wrongDurationWithOrphan.matches).toHaveLength(0);

    const wrongTabWithOrphan = matchClaimableFlowTiles({
      tiles: [makeTile({ ...tileA, tabId: 999 })],
      segments: [segA],
      excludedTokens: new Set(),
      submittedOrphanSegmentIds: new Set(['seg-tab-a']),
      hasBaselineForPage: true,
    });
    expect(wrongTabWithOrphan.matches).toHaveLength(0);

    // 7. Mixed unmatched pair on same (clientId, tabId): one with unmatched mediaId + one with mediaId: null -> refuses guessing
    const unmatchedMediaIdTile = makeTile({
      index: 0,
      tileId: 'unmatched-tile-id',
      mediaId: 'unmatched-media-id-999',
      asbToken: 'asb:unmatchedMediaTok',
      promptAria: 'Some completely different video',
      hasProgress: false,
      clientId: 'client-A',
      tabId: 101,
      observedAt: 121_000,
      completedAt: 121_000,
    });
    const mixedPairPlan = matchClaimableFlowTiles({
      tiles: [unmatchedMediaIdTile, tileA],
      segments: [segA],
      excludedTokens: new Set(),
      submittedOrphanSegmentIds: new Set(['seg-tab-a']),
      hasBaselineForPage: true,
    });
    expect(mixedPairPlan.matches).toHaveLength(0);
    expect(mixedPairPlan.ambiguous).toHaveLength(2);
    expect(mixedPairPlan.ambiguous.every((a) => a.reason === 'multiple_unattributed_tab_tiles')).toBe(true);
  });

  it('disambiguates multiple AI-summarized tiles on the same tab via originalPrompt and blocks non-matching ready siblings from orphan ambiguity', () => {
    const seg2 = makeSegment({
      segmentId: 'seg-2',
      segmentIndex: 1,
      segmentText: 'အို သခင်ဘုရား၊ အရာအားလုံးကို တစ်ယောက်တည်း ကြိတ်မှိတ်ခံစားနေရတာမျိုး ထပ်မဖြစ်စေပါနဲ့။',
      renderedPrompt: '视频不要穿帮：“အို သခင်ဘုရား၊ အရာအားလုံးကို တစ်ယောက်တည်း ကြိတ်မှိတ်ခံစားနေရတာမျိုး ထပ်မဖြစ်စေပါနဲ့။”',
      targetDurationSec: 8,
      status: 'needs_check',
      assignedClientId: 'cli-ultra',
      assignedTabId: 274992517,
      submittedAt: 100_000,
    });
    const seg3 = makeSegment({
      segmentId: 'seg-3',
      segmentIndex: 2,
      segmentText: 'မွေးရပ်မြေနဲ့ ဝေးကွာနေရသူ တစ်ဦးချင်းစီကို ပွေ့ဖက်ပေးတော်မူပါ၊',
      renderedPrompt: '视频不要穿帮：“မွေးရပ်မြေနဲ့ ဝေးကွာနေရသူ တစ်ဦးချင်းစီကို ပွေ့ဖက်ပေးတော်မူပါ၊”',
      targetDurationSec: 8,
      status: 'needs_check',
      assignedClientId: 'cli-ultra',
      assignedTabId: 274992517,
      submittedAt: 112_000,
    });

    // Tile 0 = seg-3 (newest), Tile 1 = seg-2, Tile 2 = seg-1 (already ready, rotated token!), Tile 3 = older attempt of seg-2
    const tile0 = makeTile({
      index: 0,
      tileId: null,
      mediaId: null,
      asbToken: 'asb:ANqvLO_seg3_new',
      videoSrc: 'https://flow.google.com/asb/ANqvLO_seg3_new=mm,22,15',
      durationSec: 8.01,
      promptAria: 'Person speaking Burmese in studio',
      originalPrompt: seg3.renderedPrompt,
      clientId: 'cli-ultra',
      tabId: 274992517,
    });
    const tile1 = makeTile({
      index: 1,
      tileId: null,
      mediaId: null,
      asbToken: 'asb:ANqvLO_seg2_new',
      videoSrc: 'https://flow.google.com/asb/ANqvLO_seg2_new=mm,22,15',
      durationSec: 8.01,
      promptAria: 'Person reciting Burmese dialogue',
      originalPrompt: seg2.renderedPrompt,
      clientId: 'cli-ultra',
      tabId: 274992517,
    });
    const tile2AlreadyReadySibling = makeTile({
      index: 2,
      tileId: null,
      mediaId: null,
      asbToken: 'asb:ANqvLO_seg1_rotated',
      videoSrc: 'https://flow.google.com/asb/ANqvLO_seg1_rotated=mm,22,15',
      durationSec: 8.01,
      promptAria: 'Burmese speaker reading script',
      originalPrompt: '视频不要穿帮：“အို သခင်ဘုရား၊ တိုင်းတစ်ပါးမှာ ရှိနေချိန်မှာလည်း ကူညီမစတော်မူပါ၊”',
      clientId: 'cli-ultra',
      tabId: 274992517,
    });
    const tile3OlderSeg2Attempt = makeTile({
      index: 3,
      tileId: null,
      mediaId: null,
      asbToken: 'asb:ANqvLO_seg2_old',
      videoSrc: 'https://flow.google.com/asb/ANqvLO_seg2_old=mm,22,15',
      durationSec: 8.01,
      promptAria: 'Person reading Burmese script',
      originalPrompt: seg2.renderedPrompt,
      clientId: 'cli-ultra',
      tabId: 274992517,
    });

    const plan = matchClaimableFlowTiles({
      tiles: [tile0, tile1, tile2AlreadyReadySibling, tile3OlderSeg2Attempt],
      segments: [seg2, seg3],
      excludedTokens: new Set(),
      submittedOrphanSegmentIds: new Set(['seg-2', 'seg-3']),
      hasBaselineForPage: true,
    });

    expect(plan.matches).toHaveLength(2);
    expect(plan.ambiguous).toHaveLength(0);
    expect(plan.matches[0]?.layer).toBe('prompt_unique');
    expect(plan.matches[0]?.segment.segmentId).toBe('seg-3');
    expect(plan.matches[0]?.tile.asbToken).toBe('asb:ANqvLO_seg3_new');
    expect(plan.matches[1]?.layer).toBe('prompt_unique');
    expect(plan.matches[1]?.segment.segmentId).toBe('seg-2');
    expect(plan.matches[1]?.tile.asbToken).toBe('asb:ANqvLO_seg2_new');
  });
});
