import { describe, expect, it } from 'vitest';
import {
  AccountCreditLedger,
  normalizeEmail,
} from '../../src/domain/credit-ledger.js';
import {
  assignImagesToSegments,
  buildSmoothWeightedSequence,
} from '../../src/domain/image-assigner.js';
import {
  MYANMAR_LANGUAGE_PACK,
  applyPronunciationDict,
  cleanAndSplitBurmeseScript,
  convertZawgyiToUnicode,
  countBurmeseSyllables,
  isLikelyZawgyi,
  normalizeBurmeseText,
  romanizeBurmeseForMms,
  splitBurmeseSyllables,
  wrapBurmeseLine,
} from '../../src/domain/language-packs/myanmar.js';
import {
  ENGLISH_LANGUAGE_PACK,
  GENERIC_LANGUAGE_PACK,
  getLanguagePack,
  listLanguagePacks,
  registerLanguagePack,
} from '../../src/domain/language-packs/registry.js';
import type { LanguagePack } from '../../src/domain/language-packs/types.js';
import {
  DEFAULT_CAMERA_MOTION_TEXT,
  extractPromptPlaceholders,
  extractReusablePromptTemplate,
  renderPromptTemplate,
  resolveSegmentPrompt,
} from '../../src/domain/prompt-renderer.js';
import {
  canWorkerClaimTask,
  classifyAutomationFailure,
  computeWorkerVisualState,
  selectBestSegmentForWorker,
  type SchedulableTask,
} from '../../src/domain/scheduler-rules.js';
import {
  recalculateProjectPlan,
  splitScriptIntoSegments,
} from '../../src/domain/script-splitter.js';
import {
  estimateGenerationCredits,
  findModelSpec,
  identifyCanonicalFlowModelId,
} from '../../src/shared/platform-models.js';
import {
  createDefaultBrowserServices,
  DEFAULT_PROMPT_TEMPLATES,
  DEFAULT_PRONUNCIATION_DICT,
  type BrowserWorkerState,
  type MediaAsset,
  type VideoProject,
  type VideoSegment,
} from '../../src/shared/types.js';

function makeAsset(id: string, orderIndex: number, sha256 = `sha-${id}`): MediaAsset {
  return {
    id,
    projectId: 'proj-1',
    orderIndex,
    sourceType: 'local_file',
    sourceUrl: null,
    localPath: `/tmp/${id}.png`,
    fileName: `${id}.png`,
    sha256,
    mimeType: 'image/png',
    width: 1080,
    height: 1920,
    convertedFromGif: false,
    createdAt: 1000,
  };
}

function makeProject(overrides: Partial<VideoProject> = {}): VideoProject {
  return {
    id: 'proj-1',
    orderIndex: 0,
    name: 'Demo Myanmar Ad',
    sourceType: 'manual',
    languageId: 'my',
    rawScript:
      'မင်္ဂလာပါ ခင်ဗျာ။ ဒီနေ့တော့ အထူးထုတ်ကုန်တစ်ခုကို မိတ်ဆက်ပေးချင်ပါတယ်။',
    maxSyllablesPerSegment: 28,
    syllablesPerSec: 3.8,
    templateId: 'tpl-my-default',
    platform: 'flow',
    modelId: 'veo_3_1_fast',
    resolution: '720p',
    aspectRatio: '9:16',
    outputsPerPrompt: 1,
    useEndFrames: false,
    autoGenerateSubtitles: true,
    selected: true,
    status: 'draft',
    estimatedTotalDurationSec: 0,
    estimatedTotalCredits: 0,
    outputDir: null,
    finalVideoPath: null,
    finalVideoDurationMs: null,
    concatModeUsed: null,
    finalSrtPath: null,
    finalCueCount: null,
    subtitleCues: [],
    subtitleScriptLines: [],
    subtitleLocked: false,
    error: null,
    assets: [],
    segments: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeWorker(overrides: Partial<BrowserWorkerState> = {}): BrowserWorkerState {
  return {
    clientId: 'W#1',
    displayName: 'W#1',
    browserProfileName: '',
    alias: '',
    email: 'worker1@example.com',
    pageMode: 'flow',
    pageUrl: 'https://labs.google/fx/tools/flow',
    tabId: 101,
    online: true,
    supportsTabWorkers: false,
    supportsAutoReload: false,
    extensionId: '',
    extensionVersion: '1.2.0',
    extensionBuildHash: '',
    extensionOutdated: false,
    connectedAt: 1000,
    lastHeartbeatAt: 5000,
    visualState: 'idle',
    creditsBalance: 100,
    creditsReserved: 0,
    activeSegmentId: null,
    activeProjectName: null,
    activeSegmentLabel: null,
    activeProgress: 0,
    cooldownUntil: null,
    cooldownReason: null,
    recentFailures: 0,
    uploadedAssetHashes: [],
    services: createDefaultBrowserServices(),
    ...overrides,
  };
}

function makeTask(overrides: Partial<SchedulableTask> & { segmentOverrides?: Partial<VideoSegment> } = {}): SchedulableTask {
  const modelSpec = overrides.modelSpec ?? findModelSpec('veo_3_1_fast');
  const segment: VideoSegment = {
    id: 'seg-1',
    projectId: 'proj-1',
    segmentIndex: 0,
    segmentText: 'မင်္ဂလာပါ',
    syllableCount: 4,
    targetDurationSec: 8,
    estimatedCredits: 12,
    actualCreditsDelta: null,
    renderedPrompt: 'prompt',
    customPromptOverride: null,
    startAssetId: 'a1',
    endAssetId: null,
    status: 'pending',
    progress: 0,
    assignedClientId: null,
    assignedEmail: null,
    assignedPlatform: null,
    mediaId: null,
    videoPath: null,
    actualDurationMs: null,
    failoverNote: null,
    error: null,
    retryCount: 0,
    updatedAt: 1000,
    ...(overrides.segmentOverrides ?? {}),
  };

  return {
    segment,
    projectId: overrides.projectId ?? 'proj-1',
    projectOrderIndex: overrides.projectOrderIndex ?? 0,
    platform: overrides.platform ?? modelSpec.platform,
    modelSpec,
    estimatedCredits: overrides.estimatedCredits ?? 12,
    startAssetSha256: overrides.startAssetSha256 ?? null,
    endAssetSha256: overrides.endAssetSha256 ?? null,
  };
}

// ============================================================================
// 1. Myanmar LanguagePack & Registry
// ============================================================================

describe('Myanmar LanguagePack & Registry', () => {
  it('detects legacy Zawgyi without false positives on standard Unicode conjuncts', () => {
    // Standard Unicode conjuncts & ligatures must NOT trigger Zawgyi detection
    expect(isLikelyZawgyi('မင်္ဂလာပါ')).toBe(false);
    expect(isLikelyZawgyi('မန္တလေးမြို့')).toBe(false);
    expect(isLikelyZawgyi('၎င်းအချက်')).toBe(false);

    // Leading e-vowel U+1031 before consonant, Zawgyi U+1033, or trailing U+1039 must be detected
    const zawgyiLeadingE = '\u1031\u1014\u1031\u1000\u102C\u1004\u1039\u1038\u101C\u102C\u1038';
    expect(isLikelyZawgyi(zawgyiLeadingE)).toBe(true);
    expect(isLikelyZawgyi('\u1010\u1005\u1039\u1001\u1033')).toBe(true);
  });

  it('converts Zawgyi codepoints & visual vowel ordering to clean Unicode NFC', () => {
    // Zawgyi "ေနေကာင္းလား" (chained leading U+1031 + Zawgyi U+1039 coda) -> Unicode "နေကောင်းလား"
    const zg = '\u1031\u1014\u1031\u1000\u102C\u1004\u1039\u1038\u101C\u102C\u1038';
    const converted = convertZawgyiToUnicode(zg);
    expect(converted).toBe('နေကောင်းလား');
    expect(isLikelyZawgyi(converted)).toBe(false);

    const normalized = normalizeBurmeseText(`\uFEFF${zg}\r\n`);
    expect(normalized).toBe('နေကောင်းလား\n');
  });

  it('counts Burmese syllables accurately across conjuncts, canonical U+1037+U+103A codas, and mixed tokens', () => {
    expect(countBurmeseSyllables('မင်္ဂလာပါ')).toBe(4);
    expect(countBurmeseSyllables('မန္တလေး')).toBe(3); // Man-da-lay (not 4)
    expect(countBurmeseSyllables('နှင့်')).toBe(1); // U+1037 + U+103A canonical creaky coda
    expect(countBurmeseSyllables('ကျောင်း')).toBe(1);
    expect(countBurmeseSyllables('Facebook Live 100%')).toBe(3);
  });

  it('splits into atomic syllable units without breaking conjuncts, codas, or citations', () => {
    const units = splitBurmeseSyllables('မန္တလေးမြို့ (ရှင်ယောဟန် ၁၄:၁၄) နှင့် ကျောင်း။');
    expect(units.every((u) => u.trim().length > 0)).toBe(true);
    expect(units).toContain('မန္တ');
    expect(units).toContain('(ရှင်ယောဟန် ၁၄:၁၄)');
    expect(units).toContain('နှင့်');
    expect(units).toContain('ကျောင်း။');
  });

  it('cleans SRT artifacts, converts Zawgyi, and splits long Burmese text evenly', () => {
    const raw = [
      '1',
      '00:00:00,000 --> 00:00:02,000',
      'မင်္ဂလာပါ ခင်ဗျာ။ နေကောင်းကြရဲ့လား။',
      '',
      '2',
      '00:00:02,100 --> 00:00:05,000',
      'ဒီနေ့တော့ ကျွန်တော်တို့အားလုံးအတွက် အလွန်အရေးကြီးတဲ့ အကြောင်းအရာတစ်ခုကို သေချာစွာ မျှဝေပေးချင်ပါတယ် ခင်ဗျာ။',
    ].join('\n');

    const cleaned = cleanAndSplitBurmeseScript(raw, 14);
    expect(cleaned.outputLineCount).toBeGreaterThanOrEqual(3);
    for (const line of cleaned.lines) {
      expect(countBurmeseSyllables(line)).toBeLessThanOrEqual(14);
    }
    expect(cleaned.cleanedText).not.toContain('-->');
  });

  it('wraps SRT cue text onto at most 2 balanced lines without breaking syllables', () => {
    expect(wrapBurmeseLine('မင်္ဂလာပါ ခင်ဗျာ။', 8)).toBe('မင်္ဂလာပါ ခင်ဗျာ။');

    const medium = 'ဒီနေ့တော့ ကျွန်တော်တို့ အထူးသတင်းတစ်ခု မျှဝေပေးချင်ပါတယ်။';
    const wrappedMedium = wrapBurmeseLine(medium, 8);
    const mediumLines = wrappedMedium.split('\n');
    expect(mediumLines.length).toBeLessThanOrEqual(2);
    expect(mediumLines.length).toBe(2);

    // Even a very long cue (> 2x threshold) must remain <= 2 balanced lines for SRT display
    const veryLong =
      'ကျွန်တော်တို့အားလုံး နေ့စဉ်ဘဝမှာ အခက်အခဲတွေ ကြုံတွေ့ရတဲ့အခါ စိတ်ဓာတ်မကျဘဲ ကြိုးစားအားထုတ်သွားဖို့ အလွန်အရေးကြီးပါတယ်။';
    const wrappedLong = wrapBurmeseLine(veryLong, 8);
    const longLines = wrappedLong.split('\n');
    expect(longLines.length).toBeLessThanOrEqual(2);
    expect(longLines.length).toBe(2);
    const leftSyls = countBurmeseSyllables(longLines[0] ?? '');
    const rightSyls = countBurmeseSyllables(longLines[1] ?? '');
    expect(Math.abs(leftSyls - rightSyls)).toBeLessThanOrEqual(8);
  });

  it('applies pronunciation dict, strips parenthesized notes, expands numbers, and romanizes cleanly for Meta MMS-FA', () => {
    const dictReplaced = applyPronunciationDict(
      'Facebook Live မှာ OK ပါ',
      DEFAULT_PRONUNCIATION_DICT,
    );
    expect(dictReplaced).toContain('ဖေ့စ်ဘွတ်ခ်');
    expect(dictReplaced).toContain('လိုက်ဖ်');
    expect(dictReplaced).toContain('အိုကေ');

    const prepared = MYANMAR_LANGUAGE_PACK.prepareForAlignment(
      'မင်္ဂလာပါ (စင်ပေါ်တက်) Facebook 25% ပါ။',
      DEFAULT_PRONUNCIATION_DICT,
      true,
    );
    expect(prepared).not.toContain('စင်ပေါ်တက်');
    expect(prepared).toContain('ဖေ့စ်ဘွတ်ခ်');
    expect(prepared).toContain('ရာခိုင်နှုန်း');

    const keptNotes = MYANMAR_LANGUAGE_PACK.prepareForAlignment(
      'မင်္ဂလာပါ (စင်ပေါ်တက်)',
      [],
      false,
    );
    expect(keptNotes).toContain('စင်ပေါ်တက်');

    const tokens = romanizeBurmeseForMms(prepared);
    expect(tokens.length).toBeGreaterThan(0);
    for (const token of tokens) {
      expect(token).toMatch(/^[a-z']+$/);
    }
  });

  it('registers, lists, and resolves pluggable LanguagePacks with generic fallback', () => {
    expect(getLanguagePack('my').id).toBe('my');
    expect(getLanguagePack('my-MM').id).toBe('my');
    expect(getLanguagePack(undefined).id).toBe('my');
    expect(getLanguagePack('en').id).toBe(ENGLISH_LANGUAGE_PACK.id);
    expect(getLanguagePack('en-US').id).toBe('en');
    expect(getLanguagePack('es').id).toBe('es');
    expect(getLanguagePack('es-ES').id).toBe('es');
    expect(getLanguagePack('fr').id).toBe(GENERIC_LANGUAGE_PACK.id);

    const packs = listLanguagePacks();
    expect(packs.some((p) => p.id === 'my')).toBe(true);
    expect(packs.some((p) => p.id === 'es')).toBe(true);
    expect(packs.some((p) => p.id === 'en')).toBe(true);
    expect(MYANMAR_LANGUAGE_PACK.defaultSyllablesPerSec).toBe(4.8);
    expect(MYANMAR_LANGUAGE_PACK.defaultMaxSyllablesPerSegment).toBe(40);

    // Verify generic pack methods work cleanly
    const enPack = getLanguagePack('en');
    expect(enPack.countUnits('Hello world from Flow Vids!')).toBe(5);
    expect(enPack.romanizeForMms("Café résumé it's 2026!")).toEqual([
      'cafe',
      'resume',
      "it's",
    ]);

    const customPack: LanguagePack = {
      ...GENERIC_LANGUAGE_PACK,
      id: 'th-test',
      displayName: 'Thai Test',
      nativeName: 'ไทย',
    };
    registerLanguagePack(customPack);
    expect(getLanguagePack('th-test').displayName).toBe('Thai Test');
  });

  it('prioritizes punctuation boundaries when splitting Burmese clauses', () => {
    const line =
      'မင်္ဂလာပါ ခင်ဗျာ။ ဒီနေ့တော့ ကျွန်တော်တို့ရဲ့ ထုတ်ကုန်အသစ်လေးကို မိတ်ဆက်ပေးပါမယ်၊ အရမ်းကောင်းပါတယ်။';
    const cleaned = cleanAndSplitBurmeseScript(line, 18);
    expect(cleaned.lines.length).toBeGreaterThanOrEqual(2);
    expect(cleaned.lines.every((l) => /[။၊]$/.test(l))).toBe(true);
    expect(cleaned.lines[0]?.endsWith('။')).toBe(true);
  });

  it('enforces 4-tier priority: punct+space -> punct -> space -> semantic morpheme at 8 syllables', () => {
    // Tier 1 (punct+space) & hyphenated quote from user screenshot at maxSyllables=8
    const screenshotLike = 'နေနိုင်မှာ မဟုတ်ပါဘူး- "ဟေ့ ဘာလို့လဲ"';
    const splitHyphen = cleanAndSplitBurmeseScript(screenshotLike, 8);
    expect(splitHyphen.lines).toEqual([
      'နေနိုင်မှာ မဟုတ်ပါဘူး-',
      '"ဟေ့ ဘာလို့လဲ"',
    ]);

    // Tier 1/2 even when total length <= maxSyllables: punctuation never stays mid-line
    const midPeriodShort = cleanAndSplitBurmeseScript('ဟုတ်ကဲ့။ သွားမယ်။', 8);
    expect(midPeriodShort.lines).toEqual(['ဟုတ်ကဲ့။', 'သွားမယ်။']);

    // Doubled Burmese comma `၊၊` acts as sentence/clause boundary
    const doubledComma = cleanAndSplitBurmeseScript('မင်္ဂလာပါ၊၊ နေကောင်းလား။', 14);
    expect(doubledComma.lines).toEqual(['မင်္ဂလာပါ၊၊', 'နေကောင်းလား။']);

    // Tier 2 without space, while preserving decimal numbers like 3.5
    const unspacedAndDecimal = cleanAndSplitBurmeseScript('စျေးနှုန်း ၃.၅ ကျပ်ပါ။ကောင်းပါတယ်', 14);
    expect(unspacedAndDecimal.lines).toEqual(['စျေးနှုန်း ၃.၅ ကျပ်ပါ။', 'ကောင်းပါတယ်']);

    // Tier 3 (space over non-space): never chop `ဘဝအတွက်` or separate `၉ ယောက်က` at 8 syllables
    const noPunctSpaceFirst = cleanAndSplitBurmeseScript(
      'ဒီဇင်ဘာလမှာ ဘဝအတွက် အခက်အခဲတွေ',
      8,
    );
    expect(noPunctSpaceFirst.lines.every((l) => !l.endsWith('ဘဝ'))).toBe(true);
    expect(noPunctSpaceFirst.lines.some((l) => l.includes('ဘဝအတွက်'))).toBe(true);

    const classifierGlue = cleanAndSplitBurmeseScript(
      'လူတွေ ၉ ယောက်က ကျော်သွားတယ်',
      8,
    );
    expect(classifierGlue.lines.some((l) => l.includes('၉ ယောက်က'))).toBe(true);

    // Tier 4: unspaced compound > maxSyllables breaks at meaning-preserving morpheme boundary (not stranding `အ`)
    const longUnspaced = cleanAndSplitBurmeseScript(
      'ဘဝအတွက်ကြောင့်အဆင်ပြေသွားပါတယ်',
      8,
    );
    expect(longUnspaced.lines.length).toBeGreaterThanOrEqual(2);
    expect(longUnspaced.lines.every((l) => countBurmeseSyllables(l) <= 8)).toBe(true);
    expect(longUnspaced.lines.every((l) => !l.endsWith('အ'))).toBe(true);
  });
});

// ============================================================================
// 2. Script Splitter & Project Plan Recalculation
// ============================================================================

describe('Script Splitter & Project Plan Recalculation', () => {
  it('buckets durations strictly to each model supportedDurations (Veo 3.1 Fast vs Omni 1.1 Flash vs Vids)', () => {
    const shortAndLongScript = [
      'မင်္ဂလာပါ ခင်ဗျာ။', // 6 syllables -> ~2s speech
      'ဒီနေ့တော့ ကျွန်တော်တို့ရဲ့ ထုတ်ကုန်အသစ်လေးကို အားလုံးသိအောင် မိတ်ဆက်ပေးပါမယ်။', // ~23 syllables -> ~7s speech
      'အရည်အသွေးမြင့်မားပြီး စျေးနှုန်းသက်သာတဲ့အတွက် လူကြီးမင်းတို့အနေနဲ့ ယုံကြည်စိတ်ချစွာ ဝယ်ယူအသုံးပြုနိုင်ပါတယ် ခင်ဗျာ။', // ~36 syllables -> ~10s speech
    ].join('\n');

    // Veo 3.1 Fast: fixed [8]s only -> intelligently merges short line #1 (6 syl) + line #2 (23 syl)
    // into 1 clip (29 syl) plus line #3 (36 syl) = 2 x 8s clips (saving 12 credits)
    const veoFast = splitScriptIntoSegments({
      rawScript: shortAndLongScript,
      languageId: 'my',
      maxSyllablesPerSegment: 40,
      syllablesPerSec: 3.8,
      modelSpec: findModelSpec('veo_3_1_fast'),
      resolution: '720p',
      outputsPerPrompt: 1,
    });
    expect(veoFast.segments.length).toBe(2);
    expect(veoFast.segments.every((s) => s.targetDurationSec === 8)).toBe(true);
    expect(veoFast.estimatedTotalDurationSec).toBe(16);
    expect(veoFast.estimatedTotalCredits).toBe(24);

    // Omni 1.1 Flash: [4, 6, 8, 10]s -> snaps dynamically to 4s / 8s / 10s
    const omni = splitScriptIntoSegments({
      rawScript: shortAndLongScript,
      languageId: 'my',
      maxSyllablesPerSegment: 40,
      syllablesPerSec: 3.8,
      modelSpec: findModelSpec('omni_1_1_flash'),
      resolution: '720p',
      outputsPerPrompt: 1,
    });
    expect(omni.segments.length).toBe(3);
    expect(omni.segments[0]?.targetDurationSec).toBe(4);
    expect(omni.segments[0]?.estimatedCredits).toBe(7);
    expect([6, 8]).toContain(omni.segments[1]?.targetDurationSec);
    expect(omni.segments[2]?.targetDurationSec).toBe(10);
    expect(omni.segments[2]?.estimatedCredits).toBe(15);

    // Google Vids: [3..10]s continuous integer durations & 0 credits
    const vids = splitScriptIntoSegments({
      rawScript: shortAndLongScript,
      languageId: 'my',
      maxSyllablesPerSegment: 40,
      syllablesPerSec: 3.8,
      modelSpec: findModelSpec('vids_default'),
      resolution: '720p',
      outputsPerPrompt: 1,
    });
    expect(vids.segments.length).toBe(3);
    expect(vids.segments[0]?.targetDurationSec).toBe(3);
    expect(vids.estimatedTotalCredits).toBe(0);
  });

  it('splits long sentences cleanly when threshold is lowered without breaking syllables', () => {
    const longSinglePara =
      'ကျွန်တော်တို့အားလုံး နေ့စဉ်ဘဝမှာ အခက်အခဲတွေ ကြုံတွေ့ရတဲ့အခါ စိတ်ဓာတ်မကျဘဲ ကြိုးစားအားထုတ်သွားဖို့ အလွန်အရေးကြီးပါတယ်။';

    const loose = splitScriptIntoSegments({
      rawScript: longSinglePara,
      languageId: 'my',
      maxSyllablesPerSegment: 45,
      syllablesPerSec: 3.8,
      modelSpec: findModelSpec('veo_3_1_fast'),
      resolution: '720p',
      outputsPerPrompt: 1,
    });
    expect(loose.segments.length).toBe(1);

    const tight = splitScriptIntoSegments({
      rawScript: longSinglePara,
      languageId: 'my',
      maxSyllablesPerSegment: 14,
      syllablesPerSec: 3.8,
      modelSpec: findModelSpec('veo_3_1_fast'),
      resolution: '720p',
      outputsPerPrompt: 1,
    });
    expect(tight.segments.length).toBeGreaterThanOrEqual(3);
    for (const seg of tight.segments) {
      expect(seg.syllableCount).toBeLessThanOrEqual(14);
    }
  });

  it('recalculateProjectPlan preserves customPromptOverride and completed artifacts while updating credits & Vids restrictions', () => {
    const assets = [makeAsset('a1', 0), makeAsset('a2', 1)];
    const baseProject = makeProject({
      rawScript: 'မင်္ဂလာပါ ခင်ဗျာ။\n\nဒီနေ့အထူးအစီအစဉ်ရှိပါတယ်။',
      assets,
      useEndFrames: true,
    });

    const initialPlan = recalculateProjectPlan({
      project: baseProject,
      templates: DEFAULT_PROMPT_TEMPLATES,
      now: 2000,
    });
    expect(initialPlan.segments.length).toBe(2);
    expect(initialPlan.segments[0]?.startAssetId).toBe('a1');
    expect(initialPlan.segments[0]?.endAssetId).toBe('a2');
    expect(initialPlan.segments[0]?.renderedPrompt).toContain('မင်္ဂလာပါ ခင်ဗျာ။');

    // Mark segment 0 as completed with a custom prompt override
    const seg0 = initialPlan.segments[0]!;
    const withProgress: VideoProject = {
      ...initialPlan,
      segments: [
        {
          ...seg0,
          customPromptOverride: 'Custom director prompt override',
          status: 'ready',
          progress: 100,
          videoPath: '/outputs/seg-1.mp4',
          mediaId: 'media-xyz',
          actualDurationMs: 8020,
        },
        initialPlan.segments[1]!,
      ],
    };

    const inserted = recalculateProjectPlan({
      project: withProgress,
      patch: { rawScript: 'အာမင်။\n\n' + withProgress.rawScript },
      templates: DEFAULT_PROMPT_TEMPLATES,
    });
    expect(new Set(inserted.segments.map(s => s.id)).size).toBe(3);
    expect(inserted.segments[1]).toMatchObject({ id: seg0.id, status: 'ready', videoPath: '/outputs/seg-1.mp4' });
    // Switch to 1080p x2 outputs on Veo 3.1 Fast
    const upgraded = recalculateProjectPlan({
      project: withProgress,
      patch: { resolution: '1080p', outputsPerPrompt: 2 },
      templates: DEFAULT_PROMPT_TEMPLATES,
      now: 3000,
    });
    expect(upgraded.estimatedTotalCredits).toBe(96); // 2 segments * 24 credits * 2 outputs
    expect(upgraded.segments[0]?.status).toBe('ready');
    expect(upgraded.segments[0]?.videoPath).toBe('/outputs/seg-1.mp4');
    expect(upgraded.segments[0]?.mediaId).toBe('media-xyz');
    expect(upgraded.segments[0]?.customPromptOverride).toBe(
      'Custom director prompt override',
    );
    expect(upgraded.segments[0]?.renderedPrompt).toBe(
      'Custom director prompt override',
    );

    // Switch to Google Vids -> strips endAssetId, clamps resolution to 720p, sets credits to 0
    const vidsPlan = recalculateProjectPlan({
      project: upgraded,
      patch: { modelId: 'vids_default' },
      templates: DEFAULT_PROMPT_TEMPLATES,
      now: 4000,
    });
    expect(vidsPlan.platform).toBe('vids');
    expect(vidsPlan.resolution).toBe('720p');
    expect(vidsPlan.estimatedTotalCredits).toBe(0);
    expect(vidsPlan.segments.every((s) => s.endAssetId === null)).toBe(true);
    expect(vidsPlan.segments[0]?.videoPath).toBe('/outputs/seg-1.mp4');
  });

  it('keeps complete Burmese sentences intact and prioritizes punctuation breaks for real-world scripts', () => {
    // Real Project #1 script: 3 paragraphs wrapped in spreadsheet cell quotes with `၊` and `။`
    const realScript1 =
      '"' +
      [
        'ဒီဗီဒီယိုကို ကျော်သွားမယ်ဆိုရင် သင့်အတွက် စိတ်မကောင်းဖြစ်မိမှာပါ၊ ဘာလို့လဲဆိုတော့ ၂၀၂၇ ခုနှစ်ရဲ့ အကြီးမားဆုံး ကောင်းချီးမင်္ဂလာကို သင် လက်လွတ်သွားနိုင်လို့ပါပဲ။',
        'ခရစ်တော်ဟာ မကြာခင် ကြွလာတော်မူပြီး ကိုယ်တော်ကို ကြိုဆိုတဲ့သူအားလုံးကို ဆင်းရဲဒုက္ခတွေထဲကနေ ကယ်တင်တော်မူမှာပါ။',
        "သခင်ဘုရားကို ကြိုဆိုပြီး ဘေးဒုက္ခနဲ့ ဆင်းရဲခြင်းတွေကနေ လွတ်မြောက်ဖို့ မျှော်လင့်နေတယ်ဆိုရင် 'အာမင်' လို့ တုံ့ပြန်ခဲ့ပါ၊ ပြီးတော့ သင် အလေးထားရဆုံးသူတွေလည်း ကယ်တင်ခြင်းရရှိဖို့ မျှဝေပေးလိုက်ပါ။",
      ].join('\n') +
      '"';

    const res1 = splitScriptIntoSegments({
      rawScript: realScript1,
      languageId: 'my',
      maxSyllablesPerSegment: MYANMAR_LANGUAGE_PACK.defaultMaxSyllablesPerSegment,
      syllablesPerSec: MYANMAR_LANGUAGE_PACK.defaultSyllablesPerSec,
      modelSpec: findModelSpec('veo_3_1_lite_low_priority'),
      resolution: '720p',
      outputsPerPrompt: 1,
    });

    // Must produce 5 clean segments, NEVER cutting mid-sentence in Para 2 or after `ဘာလို့လဲဆိုတော့`
    expect(res1.segments).toHaveLength(5);
    expect(res1.segments.every((s) => /[။၊]$/.test(s.segmentText))).toBe(true);
    expect(res1.segments[0]?.segmentText.endsWith('၊')).toBe(true);
    expect(res1.segments[1]?.segmentText.startsWith('ဘာလို့လဲဆိုတော့')).toBe(true);
    expect(res1.segments[2]?.segmentText).toBe(
      'ခရစ်တော်ဟာ မကြာခင် ကြွလာတော်မူပြီး ကိုယ်တော်ကို ကြိုဆိုတဲ့သူအားလုံးကို ဆင်းရဲဒုက္ခတွေထဲကနေ ကယ်တင်တော်မူမှာပါ။',
    );
    expect(res1.segments[3]?.segmentText.endsWith('၊')).toBe(true);
    expect(res1.segments[4]?.segmentText.startsWith('ပြီးတော့')).toBe(true);

    // Real Project #2 script: Para 3 is a 46-syllable single sentence with no comma
    const realScript2 = [
      'လူ ၁၀ ယောက်မှာ ၉ ယောက်က ကျော်သွားကြပေမဲ့ သင်ကတော့ မကျော်သွားခဲ့ပါဘူး။',
      'ဘာဖြစ်လို့လဲဆိုတော့ သင့်ဘဝမှာ ယေရှုက အရမ်းအရေးကြီးနေလို့ပါ။',
      "'အာမင်' လို့ ရေးသားခဲ့တဲ့သူတွေအားလုံး ၂၀၂၇ ခုနှစ်မှာ သခင်ဘုရားနဲ့ ပြန်လည်ဆုံတွေ့ပြီး ဆင်းရဲဒုက္ခဘဝကနေ လွတ်မြောက်နိုင်ဖို့ ဘုရားသခင် ကောင်းချီးပေးပါစေ။",
    ].join('\n');

    // On 10s-capable Omni 1.2 Flash: Para 3 fits in 1 complete sentence (~10s clip)!
    const res2Omni = splitScriptIntoSegments({
      rawScript: realScript2,
      languageId: 'my',
      maxSyllablesPerSegment: MYANMAR_LANGUAGE_PACK.defaultMaxSyllablesPerSegment,
      syllablesPerSec: MYANMAR_LANGUAGE_PACK.defaultSyllablesPerSec,
      modelSpec: findModelSpec('omni_1_2_flash'),
      resolution: '720p',
      outputsPerPrompt: 1,
    });
    expect(res2Omni.segments).toHaveLength(3);
    expect(res2Omni.segments[2]?.targetDurationSec).toBe(10);

    // On 8s-max Veo 3.1 Lite: Para 3 splits right after Burmese verb-chainer `ပြန်လည်ဆုံတွေ့ပြီး`!
    const res2Lite = splitScriptIntoSegments({
      rawScript: realScript2,
      languageId: 'my',
      maxSyllablesPerSegment: MYANMAR_LANGUAGE_PACK.defaultMaxSyllablesPerSegment,
      syllablesPerSec: MYANMAR_LANGUAGE_PACK.defaultSyllablesPerSec,
      modelSpec: findModelSpec('veo_3_1_lite_low_priority'),
      resolution: '720p',
      outputsPerPrompt: 1,
    });
    expect(res2Lite.segments).toHaveLength(4);
    expect(res2Lite.segments[2]?.segmentText.endsWith('ပြန်လည်ဆုံတွေ့ပြီး')).toBe(true);

    // Fixed-8s model merges adjacent short lines across single newline, while preserving `///` and `\n\n`,
    // and variable-duration Omni keeps separate lines independent.
    const angelScript3 = [
      'ကျေးဇူးပြုပြီး ဒီဗီဒီယိုကို မပိတ်လိုက်ပါနဲ့။',
      'မိတ်ဆွေအတွက် ကောင်းချီးမင်္ဂလာတစ်ခု စောင့်ကြိုနေပါတယ်။',
      'ဒီနေ့ကစပြီး မိတ်ဆွေနဲ့ မိသားစုဝင်အားလုံး စိုးရိမ်ပူပန်မှုတွေ၊',
      'ပင်ပန်းနွမ်းနယ်မှုတွေနဲ့ ဝမ်းနည်းခြင်းတွေကနေ ကင်းဝေးကြပါစေ။',
      'ဖြစ်နိုင်မယ်ဆိုရင် ဒီသတင်းစကားကို အနည်းဆုံး လူတစ်ယောက်ဆီ မျှဝေပေးပါ။',
      '"အာမင်" လို့ ရေးခဲ့သူတိုင်း ဘုရားသခင်ရဲ့ ကျေးဇူးတော်ကို နှစ်ဆတိုးပြီး ခံစားရပါစေ။',
      'မိတ်ဆွေရဲ့ မိသားစုထဲကိုလည်း ဘုရားသခင်ရဲ့ အံ့ဖွယ်နိမိတ်လက္ခဏာတွေနဲ့ သတင်းကောင်းတွေ တစ်ပြိုင်နက် ရောက်ရှိလာပါစေ။',
    ].join('\n');
    const angelMerged = splitScriptIntoSegments({
      rawScript: angelScript3,
      languageId: 'my',
      maxSyllablesPerSegment: MYANMAR_LANGUAGE_PACK.defaultMaxSyllablesPerSegment,
      syllablesPerSec: MYANMAR_LANGUAGE_PACK.defaultSyllablesPerSec,
      modelSpec: findModelSpec('veo_3_1_lite_low_priority'),
      resolution: '720p',
      outputsPerPrompt: 1,
    });
    expect(angelMerged.segments).toHaveLength(5);
    expect(angelMerged.segments.slice(0, 2).map(s => s.syllableCount)).toEqual([30, 38]);
    expect(angelMerged.segments.every(s => s.syllableCount <= 40)).toBe(true);
    expect(angelMerged.segments.map(s => s.segmentText).join('').replace(/\s/g, ''))
      .toBe(angelScript3.replace(/\s/g, ''));

    const splitSizes = (parts: number[], separator = '\n', cap = 40) => splitScriptIntoSegments({
      rawScript: parts.map(n => 'က'.repeat(n) + '။').join(separator),
      languageId: 'my', maxSyllablesPerSegment: cap, syllablesPerSec: 4.8,
      modelSpec: findModelSpec('veo_3_1_lite_low_priority'), resolution: '720p', outputsPerPrompt: 1,
    }).segments.map(s => s.syllableCount);
    expect(splitSizes([20, 20])).toEqual([40]);
    expect(splitSizes([39])).toEqual([39]);
    expect(splitSizes([22, 13, 2])).toEqual([37]);
    expect(splitSizes([20, 20, 18, 10])).toEqual([40, 28]);
    expect(splitSizes([18, 18, 4, 34])).toEqual([36, 38]);
    expect(splitSizes([20, 20], '\n///\n')).toEqual([20, 20]);
    expect(splitSizes([20, 20], '\n', 35)).toEqual([20, 20]);
    expect(splitSizes([41]).every(n => n <= 40)).toBe(true);

    const angelOmni = splitScriptIntoSegments({
      rawScript: angelScript3,
      languageId: 'my',
      maxSyllablesPerSegment: MYANMAR_LANGUAGE_PACK.defaultMaxSyllablesPerSegment,
      syllablesPerSec: MYANMAR_LANGUAGE_PACK.defaultSyllablesPerSec,
      modelSpec: findModelSpec('omni_1_2_flash'),
      resolution: '720p',
      outputsPerPrompt: 1,
    });
    expect(angelOmni.segments).toHaveLength(7);

    // Lookahead guard & explicit `///` and `\n\n` forced split boundaries
    const angelScript4 = [
      '🙏 ချစ်လှစွာသော ကောင်းကင်ခမည်းတော်၊',
      'မွေးရပ်မြေနဲ့ ဝေးကွာနေရသူ တစ်ဦးချင်းစီကို ပွေ့ဖက်ပေးတော်မူပါ၊',
      'တစ်မိသားစုလုံး ငြိမ်သက်အေးချမ်းစွာ ပြန်လည်ဆုံဆည်းနိုင်တဲ့ အချိန်အထိ ကြည့်ရှုစောင့်ရှောက်တော်မူပါ။',
      'အို သခင်ဘုရား၊',
      'ဒီတစ်နှစ်တာလုံးမှာ သူတို့ စားဝတ်နေရေးအတွက် ရုန်းကန်လှုပ်ရှားနေရလို့၊',
      'အရာအားလုံးကို တစ်ယောက်တည်း ကြိတ်မှိတ်ခံစားနေရတာမျိုး ထပ်မဖြစ်စေပါနဲ့။',
      'သခင်ယေရှု၏ နာမတော်၌ ဆုတောင်းပါ၏၊',
      'အာမင်။',
    ].join('\n');
    const angel4Merged = splitScriptIntoSegments({
      rawScript: angelScript4,
      languageId: 'my',
      maxSyllablesPerSegment: MYANMAR_LANGUAGE_PACK.defaultMaxSyllablesPerSegment,
      syllablesPerSec: MYANMAR_LANGUAGE_PACK.defaultSyllablesPerSec,
      modelSpec: findModelSpec('veo_3_1_lite_low_priority'),
      resolution: '720p',
      outputsPerPrompt: 1,
    });
    expect(angel4Merged.segments.every((s) => s.syllableCount >= 12)).toBe(true);
    expect(angel4Merged.segments.some((s) => s.segmentText.startsWith('အို သခင်ဘုရား၊'))).toBe(true);

    const forcedRes = splitScriptIntoSegments({
      rawScript: 'မင်္ဂလာပါ။\n\nကောင်းချီးမင်္ဂလာပါ။ /// အာမင်။',
      languageId: 'my',
      maxSyllablesPerSegment: MYANMAR_LANGUAGE_PACK.defaultMaxSyllablesPerSegment,
      syllablesPerSec: MYANMAR_LANGUAGE_PACK.defaultSyllablesPerSec,
      modelSpec: findModelSpec('veo_3_1_lite_low_priority'),
      resolution: '720p',
      outputsPerPrompt: 1,
    });
    expect(forcedRes.segments).toHaveLength(3);
  });

  it('uses Burmese linguistic phrase boundaries when forced to split unpunctuated long sentences', () => {
    const noCommaSentence =
      'ခရစ်တော်ဟာ မကြာခင် ကြွလာတော်မူပြီး ကိုယ်တော်ကို ကြိုဆိုတဲ့သူအားလုံးကို ဆင်းရဲဒုက္ခတွေထဲကနေ ကယ်တင်တော်မူမှာပါ။';
    const split = cleanAndSplitBurmeseScript(noCommaSentence, 24);
    expect(split.lines).toHaveLength(2);
    expect(split.lines[0]?.endsWith('ကြွလာတော်မူပြီး')).toBe(true);
    expect(split.lines[1]?.startsWith('ကိုယ်တော်ကို')).toBe(true);

    // Must never strand clause-starter `ဘာလို့လဲဆိုတော့` at the end of a segment
    const starterSentence =
      'သင့်အတွက် စိတ်မကောင်းဖြစ်မိမှာပါ ဘာလို့လဲဆိုတော့ ကောင်းချီးမင်္ဂလာကို လက်လွတ်သွားနိုင်လို့ပါပဲ။';
    const splitStarter = cleanAndSplitBurmeseScript(starterSentence, 20);
    expect(splitStarter.lines.length).toBeGreaterThanOrEqual(2);
    expect(splitStarter.lines[0]?.endsWith('ဘာလို့လဲဆိုတော့')).toBe(false);
    expect(splitStarter.lines[1]?.startsWith('ဘာလို့လဲဆိုတော့')).toBe(true);
  });
});

// ============================================================================
// 3. Prompt Renderer
// ============================================================================

describe('Prompt Renderer', () => {
  it('renders single-brace and double-brace placeholders safely without re-interpolating script text', () => {
    const template =
      '[{project_name}] ({segment_number}/{segment_total}, idx={segment_index}, {duration_sec}s, {language_name}) prev="{prev_segment_text}" curr="{{segment_text}}" next="{next_segment_text}"';

    const rendered = renderPromptTemplate(template, {
      segmentText: 'Literal {project_name} and {{duration_sec}} stays intact',
      segmentIndex: 1,
      segmentTotal: 3,
      durationSec: 8,
      projectName: 'SummerCampaign',
      languageName: '缅甸语 (Burmese)',
      prevSegmentText: 'Opening line',
      nextSegmentText: 'Closing line',
    });

    expect(rendered).toBe(
      '[SummerCampaign] (2/3, idx=1, 8s, 缅甸语 (Burmese)) prev="Opening line" curr="Literal {project_name} and {{duration_sec}} stays intact" next="Closing line"',
    );
    expect(extractPromptPlaceholders(template)).toEqual([
      'project_name',
      'segment_number',
      'segment_total',
      'segment_index',
      'duration_sec',
      'language_name',
      'prev_segment_text',
      'segment_text',
      'next_segment_text',
    ]);
  });

  it('preserves non-empty customPromptOverride and ignores null/whitespace overrides', () => {
    const context = {
      segmentText: 'မင်္ဂလာပါ',
      segmentIndex: 0,
      segmentTotal: 1,
      durationSec: 8,
    };

    expect(
      resolveSegmentPrompt({
        templateBody: 'Template: {segment_text}',
        customPromptOverride: 'Manual override prompt',
        context,
      }),
    ).toBe('Manual override prompt');

    expect(
      resolveSegmentPrompt({
        templateBody: 'Template: {segment_text}',
        customPromptOverride: '   ',
        context,
      }),
    ).toBe('Template: မင်္ဂလာပါ');

    // Check natural 4.5 syl/s snapping on Omni 1.1 Flash produces 4s / 6s / 8s accurately instead of always 8s
    const shortSplit = splitScriptIntoSegments({
      rawScript: 'မင်္ဂလာပါ ခင်ဗျာ။', // ~6 syllables -> ~1.3s speech -> 4s
      languageId: 'my',
      maxSyllablesPerSegment: MYANMAR_LANGUAGE_PACK.defaultMaxSyllablesPerSegment,
      syllablesPerSec: MYANMAR_LANGUAGE_PACK.defaultSyllablesPerSec,
      modelSpec: findModelSpec('omni_1_1_flash'),
      resolution: '720p',
      outputsPerPrompt: 1,
    });
    expect(shortSplit.segments[0]?.targetDurationSec).toBe(4);
    expect(shortSplit.segments[0]?.estimatedSpeechSec).toBeLessThan(3);

    expect(
      resolveSegmentPrompt({
        templateBody: 'Template: {segment_text}',
        customPromptOverride: null,
        context,
      }),
    ).toBe('Template: မင်္ဂလာပါ');
  });

  it('ships the 8 copied prompt templates from flow批量刷 and supports {camera_motion} + reusable prompt extraction', () => {
    expect(DEFAULT_PROMPT_TEMPLATES.length).toBe(8);
    expect(DEFAULT_PROMPT_TEMPLATES.find((t) => t.isDefault)?.id).toBe('tpl_my_general');
    expect(DEFAULT_PROMPT_TEMPLATES.some((t) => t.id === 'tpl_stage')).toBe(true);

    const rendered = renderPromptTemplate('说：“{{segment_text}}” {camera_motion}', {
      segmentText: 'မင်္ဂလာပါ',
      segmentIndex: 0,
      segmentTotal: 1,
      durationSec: 4,
    });
    expect(rendered).toBe(`说：“မင်္ဂလာပါ” ${DEFAULT_CAMERA_MOTION_TEXT}`);

    const reusable = extractReusablePromptTemplate(rendered, 'မင်္ဂလာပါ');
    expect(reusable.detectedTextPlaceholder).toBe(true);
    expect(reusable.template).toContain('{{segment_text}}');
    const reapplied = renderPromptTemplate(reusable.template, {
      segmentText: 'ကျေးဇူးတင်ပါတယ်',
      segmentIndex: 1,
      segmentTotal: 2,
      durationSec: 6,
    });
    expect(reapplied).toBe(`说：“ကျေးဇူးတင်ပါတယ်” ${DEFAULT_CAMERA_MOTION_TEXT}`);
  });
});

// ============================================================================
// 4. Image Assigner
// ============================================================================

describe('Image Assigner', () => {
  const flowSpec = findModelSpec('veo_3_1_fast');
  const vidsSpec = findModelSpec('vids_default');

  it('handles 0 assets (text-to-video), 1 asset, and Vids end-frame restriction', () => {
    const t2v = assignImagesToSegments({
      segmentCount: 3,
      assets: [],
      useEndFrames: true,
      modelSpec: flowSpec,
    });
    expect(t2v).toEqual([
      { segmentIndex: 0, startAssetId: null, endAssetId: null },
      { segmentIndex: 1, startAssetId: null, endAssetId: null },
      { segmentIndex: 2, startAssetId: null, endAssetId: null },
    ]);

    const single = assignImagesToSegments({
      segmentCount: 2,
      assets: [makeAsset('a1', 0)],
      useEndFrames: true,
      modelSpec: flowSpec,
    });
    expect(single).toEqual([
      { segmentIndex: 0, startAssetId: 'a1', endAssetId: null },
      { segmentIndex: 1, startAssetId: 'a1', endAssetId: null },
    ]);

    const vids = assignImagesToSegments({
      segmentCount: 3,
      assets: [makeAsset('a1', 0), makeAsset('a2', 1)],
      useEndFrames: true,
      modelSpec: vidsSpec,
    });
    expect(vids).toEqual([
      { segmentIndex: 0, startAssetId: 'a1', endAssetId: null },
      { segmentIndex: 1, startAssetId: 'a2', endAssetId: null },
      { segmentIndex: 2, startAssetId: 'a1', endAssetId: null },
    ]);
  });

  it('pairs distinct start/end frames continuously for Flow when useEndFrames is enabled', () => {
    const paired = assignImagesToSegments({
      segmentCount: 4,
      assets: [makeAsset('a3', 2), makeAsset('a1', 0), makeAsset('a2', 1)],
      useEndFrames: true,
      modelSpec: flowSpec,
    });
    expect(paired).toEqual([
      { segmentIndex: 0, startAssetId: 'a1', endAssetId: 'a2' },
      { segmentIndex: 1, startAssetId: 'a2', endAssetId: 'a3' },
      { segmentIndex: 2, startAssetId: 'a3', endAssetId: 'a1' },
      { segmentIndex: 3, startAssetId: 'a1', endAssetId: 'a2' },
    ]);
    for (const item of paired) {
      expect(item.startAssetId).not.toBe(item.endAssetId);
    }
  });

  it('supports Smooth Weighted Round-Robin (SWRR) without clumping and avoids identical start/end', () => {
    const seq = buildSmoothWeightedSequence([
      { item: 'A', weight: 3 },
      { item: 'B', weight: 1 },
    ]);
    expect(seq.length).toBe(4);
    expect(seq.filter((x) => x === 'A').length).toBe(3);
    expect(seq.filter((x) => x === 'B').length).toBe(1);

    const weightedEndFrames = assignImagesToSegments({
      segmentCount: 6,
      assets: [makeAsset('a1', 0), makeAsset('a2', 1), makeAsset('a3', 2)],
      useEndFrames: true,
      modelSpec: flowSpec,
      assetWeights: { a1: 4, a2: 1, a3: 1 },
    });
    expect(weightedEndFrames.length).toBe(6);
    for (const item of weightedEndFrames) {
      expect(item.startAssetId).not.toBeNull();
      expect(item.endAssetId).not.toBeNull();
      expect(item.startAssetId).not.toBe(item.endAssetId);
    }
  });
});

// ============================================================================
// 5. Account Credit Ledger
// ============================================================================

describe('AccountCreditLedger', () => {
  it('aggregates credits by normalized email across windows and prevents double-spend reservations', () => {
    const ledger = new AccountCreditLedger();
    expect(normalizeEmail('  User@Example.COM  ')).toBe('user@example.com');

    ledger.updateBalance('User@Example.COM', 20, 1000);
    expect(ledger.getAvailableCredits('user@example.com')).toBe(20);
    expect(ledger.hasEnoughCredits('user@example.com', 12)).toBe(true);

    // Window 1 reserves 12 credits for seg-1 -> 8 remaining
    expect(ledger.reserve('USER@example.com', 'seg-1', 12)).toBe(true);
    expect(ledger.getReservedCredits('user@example.com')).toBe(12);
    expect(ledger.getAvailableCredits('user@example.com')).toBe(8);

    // Window 2 with same email cannot reserve another 12 credits (would overdraft)
    expect(ledger.reserve('user@example.com', 'seg-2', 12)).toBe(false);
    expect(ledger.getReservedCredits('user@example.com')).toBe(12);

    // Releasing seg-1 restores full 20 available credits
    expect(ledger.release('user@example.com', 'seg-1')).toBe(12);
    expect(ledger.getAvailableCredits('user@example.com')).toBe(20);
  });

  it('tracks real vs configured credit drift and emits CreditCalibrationSuggestion after >= 2 diverging samples', () => {
    const ledger = new AccountCreditLedger();
    ledger.updateBalance('a@example.com', 100, 1000);
    ledger.reserve('a@example.com', 'seg-1', 12);

    // Sample 1 diverges (configured 12, actual delta 16) -> no suggestion yet (< 2 samples)
    const first = ledger.settle('a@example.com', 'seg-1', 100, 84, {
      modelId: 'veo_3_1_fast',
      resolution: '720p',
      durationSec: 8,
      configuredCost: 12,
      now: 2000,
    });
    expect(first.actualDelta).toBe(16);
    expect(first.calibrationSuggestion).toBeNull();
    expect(ledger.getBalance('a@example.com')).toBe(84);

    // Sample 2 also diverges (actual delta 16) -> emits calibration suggestion!
    ledger.reserve('a@example.com', 'seg-2', 12);
    const second = ledger.settle('a@example.com', 'seg-2', 84, 68, {
      modelId: 'veo_3_1_fast',
      resolution: '720p',
      durationSec: 8,
      configuredCost: 12,
      now: 3000,
    });
    expect(second.actualDelta).toBe(16);
    expect(second.calibrationSuggestion).toEqual({
      modelId: 'veo_3_1_fast',
      resolution: '720p',
      durationSec: 8,
      configuredCost: 12,
      observedCost: 16,
      sampleCount: 2,
    });
    expect(ledger.getCalibrationSuggestions().length).toBe(1);
  });

  it('manages cooldown lifecycle and serializable snapshots cleanly', () => {
    const ledger = new AccountCreditLedger();
    ledger.updateBalance('cool@example.com', 50, 1000);
    ledger.setCooldown('cool@example.com', 60_000, 'vids_daily_limit', 5000);

    expect(ledger.isInCooldown('cool@example.com', 10_000)).toBe(true);
    expect(ledger.isInCooldown('cool@example.com', 70_000)).toBe(false);

    const snap = ledger.getSnapshot(10_000);
    expect(snap[0]?.inCooldown).toBe(true);
    expect(snap[0]?.cooldownReason).toBe('vids_daily_limit');
    expect(snap[0]?.recentFailures).toBe(1);

    ledger.clearCooldown('cool@example.com');
    expect(ledger.isInCooldown('cool@example.com', 10_000)).toBe(false);
  });
});

// ============================================================================
// 6. Scheduler Pull Rules & Failure Classification
// ============================================================================

describe('Scheduler Pull Rules & Failure Classification', () => {
  it('silently skips credit-depleted Flow accounts with ZERO error/alert/failure increment', () => {
    const ledger = new AccountCreditLedger();
    ledger.updateBalance('zero@example.com', 0, 1000);

    const worker = makeWorker({
      email: 'zero@example.com',
      creditsBalance: 0,
      recentFailures: 0,
    });
    const paidTask = makeTask({
      modelSpec: findModelSpec('veo_3_1_fast'),
      estimatedCredits: 12,
    });

    const result = canWorkerClaimTask({
      worker,
      task: paidTask,
      ledger,
      now: 5000,
    });

    expect(result.eligible).toBe(false);
    expect(result.silentSkip).toBe(true);
    expect(result.visualState).toBe('depleted_silent');
    expect(result.reason).toBe('credits_depleted_silent');
    // Verify ledger did NOT punish or mark failures/cooldown
    expect(ledger.isInCooldown('zero@example.com', 5000)).toBe(false);
    expect(ledger.getAccountSnapshot('zero@example.com', 5000)?.recentFailures).toBe(0);

    // Visual state helper agrees
    expect(
      computeWorkerVisualState({
        worker,
        ledger,
        minRequiredCredits: 12,
        now: 5000,
      }),
    ).toBe('depleted_silent');

    // Zero-credit model (Veo 3.1 Lite Lower Priority) IS still claimable at 0 balance!
    const freeFlowTask = makeTask({
      modelSpec: findModelSpec('veo_3_1_lite_low_priority'),
      estimatedCredits: 0,
    });
    const freeResult = canWorkerClaimTask({
      worker,
      task: freeFlowTask,
      ledger,
      now: 5000,
    });
    expect(freeResult.eligible).toBe(true);
    expect(freeResult.silentSkip).toBe(false);
  });

  it('distinguishes unprobed balance (null) from known depletion and enforces active cooldown', () => {
    const ledger = new AccountCreditLedger();
    const unprobedWorker = makeWorker({
      email: 'new@example.com',
      creditsBalance: null,
    });
    const paidTask = makeTask({ estimatedCredits: 12 });

    const unprobedResult = canWorkerClaimTask({
      worker: unprobedWorker,
      task: paidTask,
      ledger,
      now: 5000,
    });
    expect(unprobedResult.eligible).toBe(false);
    expect(unprobedResult.silentSkip).toBe(false);
    expect(unprobedResult.needsBalanceProbe).toBe(true);
    expect(unprobedResult.visualState).toBe('idle');

    // Active cooldown blocks claiming and shows cooldown state
    ledger.updateBalance('cool@example.com', 200, 1000);
    ledger.setCooldown('cool@example.com', 300_000, 'rate_limit_429', 4000);
    const coolWorker = makeWorker({ email: 'cool@example.com', creditsBalance: 200 });
    const coolResult = canWorkerClaimTask({
      worker: coolWorker,
      task: paidTask,
      ledger,
      now: 5000,
    });
    expect(coolResult.eligible).toBe(false);
    expect(coolResult.silentSkip).toBe(false);
    expect(coolResult.visualState).toBe('cooldown');
  });

  it('enforces platform matching, Vids end-frame ban, and non-stealing Vids->Flow overflow', () => {
    const ledger = new AccountCreditLedger();
    ledger.updateBalance('flow@example.com', 100, 1000);

    const flowWorker = makeWorker({
      clientId: 'W#flow',
      email: 'flow@example.com',
      pageMode: 'flow',
      creditsBalance: 100,
    });
    const vidsWorker = makeWorker({
      clientId: 'W#vids',
      email: 'vids@example.com',
      pageMode: 'vids',
      creditsBalance: null,
    });

    const vidsTask = makeTask({
      platform: 'vids',
      modelSpec: findModelSpec('vids_default'),
      estimatedCredits: 0,
    });
    const flowTask = makeTask({
      platform: 'flow',
      modelSpec: findModelSpec('veo_3_1_fast'),
      estimatedCredits: 12,
    });

    // Vids worker claims Vids task, rejects Flow task and rejects end-frame tasks
    expect(
      canWorkerClaimTask({ worker: vidsWorker, task: vidsTask, ledger, now: 5000 })
        .eligible,
    ).toBe(true);
    expect(
      canWorkerClaimTask({ worker: vidsWorker, task: flowTask, ledger, now: 5000 })
        .eligible,
    ).toBe(false);
    const vidsTaskWithEndFrame = makeTask({
      platform: 'vids',
      modelSpec: findModelSpec('vids_default'),
      estimatedCredits: 0,
      segmentOverrides: { endAssetId: 'a2' },
    });
    expect(
      canWorkerClaimTask({
        worker: vidsWorker,
        task: vidsTaskWithEndFrame,
        ledger,
        now: 5000,
      }).reason,
    ).toBe('end_frame_unsupported');

    // Flow worker MUST NOT steal Vids task when an idle eligible Vids worker exists
    const noSteal = selectBestSegmentForWorker({
      worker: flowWorker,
      candidates: [vidsTask],
      ledger,
      allWorkers: [flowWorker, vidsWorker],
      allowVidsOverflowToFlow: true,
      now: 5000,
    });
    expect(noSteal.task).toBeNull();

    // Once the Vids worker enters cooldown, Flow worker CAN overflow-claim the Vids task
    ledger.setCooldown('vids@example.com', 600_000, 'vids_daily_limit', 4000);
    const overflow = selectBestSegmentForWorker({
      worker: flowWorker,
      candidates: [vidsTask],
      ledger,
      allWorkers: [flowWorker, vidsWorker],
      allowVidsOverflowToFlow: true,
      now: 5000,
    });
    expect(overflow.task?.segment.id).toBe(vidsTask.segment.id);
    expect(overflow.eligibility?.isVidsOverflow).toBe(true);
  });

  it('prefers segments whose asset SHA-256 hashes are already uploaded on the worker', () => {
    const ledger = new AccountCreditLedger();
    ledger.updateBalance('flow@example.com', 100, 1000);

    const worker = makeWorker({
      email: 'flow@example.com',
      uploadedAssetHashes: ['hash-B', 'hash-C'],
    });

    const seg0Uncached = makeTask({
      startAssetSha256: 'hash-A',
      endAssetSha256: null,
      segmentOverrides: { id: 'seg-0', segmentIndex: 0 },
    });
    const seg1Partial = makeTask({
      startAssetSha256: 'hash-B',
      endAssetSha256: 'hash-Z',
      segmentOverrides: { id: 'seg-1', segmentIndex: 1 },
    });
    const seg2BothCached = makeTask({
      startAssetSha256: 'hash-B',
      endAssetSha256: 'hash-C',
      segmentOverrides: { id: 'seg-2', segmentIndex: 2 },
    });

    const chosen = selectBestSegmentForWorker({
      worker,
      candidates: [seg0Uncached, seg1Partial, seg2BothCached],
      ledger,
      now: 5000,
    });

    expect(chosen.task?.segment.id).toBe('seg-2');
    expect(chosen.affinityHits).toBe(2);
  });

  it('classifies automation failures into account_cooldown, transient_retry, and terminal_segment_error', () => {
    // Account cooldown cases (return to pool + cooldown)
    const rate429 = classifyAutomationFailure('Too many requests', 429);
    for (const error of ['is disabled', 'is disabled or missing', 'is hidden', 'not found']) {
      expect(classifyAutomationFailure('Google Vids generate button ' + error)).toMatchObject({
        category: 'transient_retry', punishAccount: false, reasonCode: 'vids_submit_not_ready',
      });
    }
    for (const error of ['account_disabled', 'Your account has been disabled', 'user disabled',
      'Google Vids generate button is disabled: unusual activity', 'VERIFICATION_REQUIRED']) {
      expect(classifyAutomationFailure(error).reasonCode).toBe('account_restricted');
    }
    expect(rate429.category).toBe('account_cooldown');
    expect(rate429.returnToPool).toBe(true);
    expect(rate429.punishAccount).toBe(true);
    expect(rate429.recommendedCooldownMs).toBeGreaterThan(0);

    const vidsDaily = classifyAutomationFailure('vids_daily_limit: reached your limit');
    expect(vidsDaily.category).toBe('account_cooldown');
    expect(vidsDaily.returnToPool).toBe(true);
    expect(vidsDaily.reasonCode).toBe('vids_daily_limit');

    const forbidden = classifyAutomationFailure('Forbidden', 403);
    expect(forbidden.category).toBe('account_cooldown');
    expect(forbidden.returnToPool).toBe(true);

    const authExpired = classifyAutomationFailure('auth_expired: redirected to ServiceLogin');
    expect(authExpired.category).toBe('account_cooldown');
    expect(authExpired.reasonCode).toBe('auth_expired');

    // Transient retry cases (return to pool, do NOT punish account)
    const timeout = classifyAutomationFailure('Request timed out waiting for poll');
    expect(timeout.category).toBe('transient_retry');
    expect(timeout.returnToPool).toBe(true);
    expect(timeout.punishAccount).toBe(false);

    const server503 = classifyAutomationFailure('Service Unavailable', 503);
    expect(server503.category).toBe('transient_retry');
    expect(server503.returnToPool).toBe(true);
    expect(server503.punishAccount).toBe(false);

    // Terminal segment error (fail segment only, do NOT punish account)
    const policy = classifyAutomationFailure(
      'Prompt rejected due to content safety policy violation',
      400,
    );
    expect(policy.category).toBe('terminal_segment_error');
    expect(policy.markSegmentFailed).toBe(true);
    expect(policy.returnToPool).toBe(false);
    expect(policy.punishAccount).toBe(false);
  });

  it('supports Pro vs Ultra tiered pricing, dynamic model IDs, and 0-credit Ultra unlimited scheduling', () => {
    // Dynamic identification distinguishes Omni 1.2 vs 1.1 and slugifies unseen models cleanly
    expect(identifyCanonicalFlowModelId('Omni 1.2 Flash')).toBe('omni_1_2_flash');
    expect(identifyCanonicalFlowModelId('Omni 1.1 Flash')).toBe('omni_1_1_flash');
    expect(identifyCanonicalFlowModelId('Omni 1.3 Pro')).toBe('flow_omni_1_3_pro');
    expect(identifyCanonicalFlowModelId('Veo 3.1 - Fast [Lower Priority]')).toBe(
      'veo_3_1_fast_low_priority',
    );

    // Veo 3.1 - Lite has split Pro (10) vs Ultra (5) cost
    expect(
      estimateGenerationCredits({
        modelId: 'veo_3_1_lite',
        resolution: '720p',
        durationSec: 8,
        planTier: 'pro',
      }),
    ).toBe(10);
    expect(
      estimateGenerationCredits({
        modelId: 'veo_3_1_lite',
        resolution: '720p',
        durationSec: 8,
        planTier: 'ultra',
      }),
    ).toBe(5);
    expect(
      estimateGenerationCredits({
        modelId: 'veo_3_1_lite_low_priority',
        resolution: '720p',
        durationSec: 8,
        planTier: 'ultra',
      }),
    ).toBe(0);

    // Ultra account on 0-credit unlimited model is eligible even with creditsBalance === 0
    const ledger = new AccountCreditLedger();
    ledger.updateBalance('ultra-unlimited@example.com', 0, 1000);
    const services = createDefaultBrowserServices();
    services.flow = {
      ...services.flow,
      enabled: true,
      status: 'ready',
      tabId: 101,
      planTier: 'ultra',
      activeModelId: 'veo_3_1_lite_low_priority',
      activeModelLabel: 'Veo 3.1 - Lite [Lower Priority]',
      activeModelCost: 0,
      creditsBalance: 0,
    };
    const ultraWorker = makeWorker({
      email: 'ultra-unlimited@example.com',
      creditsBalance: 0,
      supportsTabWorkers: true,
      services,
    });
    const unlimitedTask = makeTask({
      projectId: 'proj-ultra',
      platform: 'flow',
      modelSpec: findModelSpec('veo_3_1_lite_low_priority'),
      estimatedCredits: 0,
      startAssetSha256: null,
      endAssetSha256: null,
    });

    const claim = canWorkerClaimTask({
      worker: ultraWorker,
      task: unlimitedTask,
      ledger,
      now: 5000,
    });
    expect(claim.eligible).toBe(true);
    expect(claim.silentSkip).toBe(false);
    expect(
      computeWorkerVisualState({ worker: ultraWorker, ledger, now: 5000 }),
    ).toBe('idle');
  });

  it('uses tail-credit best-fit tie-breaker on small balances without overriding asset affinity', () => {
    const ledger = new AccountCreditLedger();
    ledger.updateBalance('tail@example.com', 20, 1000);

    const worker = makeWorker({
      email: 'tail@example.com',
      creditsBalance: 20,
      uploadedAssetHashes: ['cached-sha'],
    });

    const seg12 = makeTask({
      estimatedCredits: 12,
      startAssetSha256: 'uncached-1',
      segmentOverrides: { id: 'seg-12', segmentIndex: 0, estimatedCredits: 12 },
    });
    const seg20 = makeTask({
      estimatedCredits: 20,
      startAssetSha256: 'uncached-2',
      segmentOverrides: { id: 'seg-20', segmentIndex: 1, estimatedCredits: 20 },
    });

    // Equal affinity: prefers 20-credit exact tail fit over 12-credit segment
    const chosenTail = selectBestSegmentForWorker({
      worker,
      candidates: [seg12, seg20],
      ledger,
      now: 5000,
    });
    expect(chosenTail.task?.segment.id).toBe('seg-20');

    // Higher asset affinity on seg12-cached still beats seg20's tail-fit bonus
    const seg12Cached = makeTask({
      estimatedCredits: 12,
      startAssetSha256: 'cached-sha',
      segmentOverrides: { id: 'seg-12-cached', segmentIndex: 2, estimatedCredits: 12 },
    });
    const chosenAffinity = selectBestSegmentForWorker({
      worker,
      candidates: [seg20, seg12Cached],
      ledger,
      now: 5000,
    });
    expect(chosenAffinity.task?.segment.id).toBe('seg-12-cached');
  });
});
