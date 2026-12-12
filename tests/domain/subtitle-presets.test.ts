import { describe, expect, it } from 'vitest';
import {
  buildAlignmentSettingsFromPreset,
  cleanAndSplitTextWithPreset,
  preserveLockedCues,
  recomputeCueQaWithPreset,
  resolveSubtitlePreset,
} from '../../src/domain/subtitle-presets.js';
import {
  DEFAULT_ALIGNMENT_SETTINGS,
  DEFAULT_PRONUNCIATION_DICT,
  DEFAULT_STUDIO_SETTINGS,
  DEFAULT_SUBTITLE_PRESETS,
  StudioSettingsSchema,
  SubtitleLanguagePresetSchema,
  VideoProjectSchema,
  type SubtitleCue,
} from '../../src/shared/types.js';

describe('Subtitle language presets & isolation', () => {
  it('isolates Burmese loanword pronunciationDict and fixLegacyEncoding inside Burmese presets only', () => {
    expect(DEFAULT_SUBTITLE_PRESETS.length).toBe(5);

    const byId = new Map(DEFAULT_SUBTITLE_PRESETS.map((p) => [p.id, p]));
    const mySpeech = byId.get('preset_my_speech')!;
    const myShort = byId.get('preset_my_short')!;
    const myLit = byId.get('preset_my_literary')!;
    const enGen = byId.get('preset_en_general')!;
    const esGen = byId.get('preset_es_general')!;

    expect(mySpeech.isDefault).toBe(true);
    expect(mySpeech.cleaner.fixLegacyEncoding).toBe(true);
    expect(mySpeech.cleaner.maxUnitsPerLine).toBe(14);
    expect(mySpeech.alignment.maxUnitsPerSecQa).toBe(13);
    expect(mySpeech.pronunciationDict.length).toBe(DEFAULT_PRONUNCIATION_DICT.length);
    expect(mySpeech.segmentSplitDefaults).toEqual({ maxUnitsPerSegment: 40, unitsPerSec: 4.5 });

    expect(myShort.cleaner.fixLegacyEncoding).toBe(true);
    expect(myShort.cleaner.maxUnitsPerLine).toBe(10);
    expect(myShort.segmentSplitDefaults).toEqual({ maxUnitsPerSegment: 30, unitsPerSec: 4.5 });

    expect(myLit.cleaner.fixLegacyEncoding).toBe(true);
    expect(myLit.cleaner.maxUnitsPerLine).toBe(18);
    expect(myLit.segmentSplitDefaults).toEqual({ maxUnitsPerSegment: 44, unitsPerSec: 4.2 });

    expect(enGen.languageId).toBe('en');
    expect(enGen.cleaner.fixLegacyEncoding).toBe(false);
    expect(enGen.cleaner.maxUnitsPerLine).toBe(8);
    expect(enGen.alignment.maxUnitsPerSecQa).toBe(6);
    expect(enGen.pronunciationDict).toEqual([]);
    expect(enGen.segmentSplitDefaults).toEqual({ maxUnitsPerSegment: 18, unitsPerSec: 2.6 });

    expect(esGen.languageId).toBe('es');
    expect(esGen.cleaner.fixLegacyEncoding).toBe(false);
    expect(esGen.cleaner.maxUnitsPerLine).toBe(8);
    expect(esGen.alignment.maxUnitsPerSecQa).toBe(7);
    expect(esGen.pronunciationDict).toEqual([]);
    expect(esGen.segmentSplitDefaults).toEqual({ maxUnitsPerSegment: 18, unitsPerSec: 3.0 });

    for (const preset of DEFAULT_SUBTITLE_PRESETS) {
      expect(SubtitleLanguagePresetSchema.safeParse(preset).success).toBe(true);
      expect('export' in preset).toBe(false);
      expect('outputMode' in preset).toBe(false);
      expect('utf8Bom' in preset).toBe(false);
    }
  });

  it('migrates legacy settingsVersion: 3 rows without subtitlePresets and legacy projects without subtitleCues', () => {
    const legacyRawSettings = {
      ...DEFAULT_STUDIO_SETTINGS,
    } as Record<string, unknown>;
    delete legacyRawSettings['defaultSubtitlePresetId'];
    delete legacyRawSettings['subtitlePresets'];

    const migrated = StudioSettingsSchema.parse(legacyRawSettings);
    expect(migrated.defaultSubtitlePresetId).toBe('preset_my_speech');
    expect(migrated.subtitlePresets).toHaveLength(5);

    const legacyProject = VideoProjectSchema.parse({
      id: 'legacy-1',
      orderIndex: 0,
      name: 'Legacy Project',
      sourceType: 'manual',
      languageId: 'my',
      rawScript: 'မင်္ဂလာပါ',
      maxSyllablesPerSegment: 38,
      syllablesPerSec: 4.5,
      templateId: 'tpl_my_general',
      platform: 'flow',
      modelId: 'omni_1_2_flash',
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
      error: null,
      assets: [],
      segments: [],
      createdAt: 1000,
      updatedAt: 1000,
    });
    expect(legacyProject.subtitleCues).toEqual([]);
    expect(legacyProject.subtitleScriptLines).toEqual([]);
    expect(legacyProject.subtitleLocked).toBe(false);
  });

  it('resolves presets cleanly and cleans/splits Burmese vs English scripts per preset', () => {
    const resolvedFallback = resolveSubtitlePreset(DEFAULT_STUDIO_SETTINGS, 'missing_id');
    expect(resolvedFallback.id).toBe('preset_my_speech');

    const myShort = resolveSubtitlePreset(DEFAULT_STUDIO_SETTINGS, 'preset_my_short');
    const burmeseRaw = [
      '1',
      '00:00:00,000 --> 00:00:02,000',
      'မင်္ဂလာပါ ခင်ဗျာ။ ဒီနေ့တော့ ကျွန်တော်တို့ရဲ့ အထူးထုတ်ကုန်တစ်ခုကို မိတ်ဆက်ပေးချင်ပါတယ် 🔥',
      '',
    ].join('\n');

    const myCleanKeepEmoji = cleanAndSplitTextWithPreset(burmeseRaw, myShort);
    expect(myCleanKeepEmoji.lines.length).toBeGreaterThanOrEqual(2);
    expect(myCleanKeepEmoji.lineUnits.length).toBe(myCleanKeepEmoji.lines.length);
    for (const u of myCleanKeepEmoji.lineUnits) {
      expect(u).toBeLessThanOrEqual(10);
    }
    expect(myCleanKeepEmoji.strippedArtifactsCount).toBeGreaterThanOrEqual(2);
    expect(myCleanKeepEmoji.cleanedText).toContain('🔥');

    const myStripEmoji = cleanAndSplitTextWithPreset(burmeseRaw, {
      ...myShort,
      cleaner: { ...myShort.cleaner, emojiMode: 'strip' },
    });
    expect(myStripEmoji.cleanedText).not.toContain('🔥');

    const enPreset = resolveSubtitlePreset(DEFAULT_STUDIO_SETTINGS, 'preset_en_general');
    const enRaw =
      '1\n00:00:01,000 --> 00:00:03,000\nWelcome everyone to our brand new morning product showcase and live demo today.\n';
    const enClean = cleanAndSplitTextWithPreset(enRaw, enPreset);
    expect(enClean.zawgyiConverted).toBe(false);
    expect(enClean.lines.length).toBeGreaterThanOrEqual(2);
    for (const u of enClean.lineUnits) {
      expect(u).toBeLessThanOrEqual(8);
    }

    // Generic English preset also obeys punct+space / punct before space without splitting 3.5 or brand-new
    const enPunct = cleanAndSplitTextWithPreset(
      'Hello world, this brand-new 3.5 tool works!',
      enPreset,
    );
    expect(enPunct.lines).toEqual([
      'Hello world,',
      'this brand-new 3.5 tool works!',
    ]);
  });

  it('overlays preset alignment settings while keeping system compute preferences, and recomputes QA per preset', () => {
    const base = {
      ...DEFAULT_ALIGNMENT_SETTINGS,
      computeDevice: 'cpu' as const,
      reservedCpuCores: 4,
      skipLockedRows: true,
    };
    const enPreset = resolveSubtitlePreset(DEFAULT_STUDIO_SETTINGS, 'preset_en_general');
    const customEn = {
      ...enPreset,
      alignment: {
        ...enPreset.alignment,
        onsetBacktrackMs: 75,
        tailHoldMs: 120,
        minGapMs: 15,
        bridgeGapMs: 200,
        ignoreParenthesizedNotes: false,
      },
    };
    const merged = buildAlignmentSettingsFromPreset(base, customEn);
    expect(merged.computeDevice).toBe('cpu');
    expect(merged.reservedCpuCores).toBe(4);
    expect(merged.skipLockedRows).toBe(true);
    expect(merged.onsetBacktrackMs).toBe(75);
    expect(merged.tailHoldMs).toBe(120);
    expect(merged.minGapMs).toBe(15);
    expect(merged.bridgeGapMs).toBe(200);
    expect(merged.ignoreParenthesizedNotes).toBe(false);

    const sampleCues: SubtitleCue[] = [
      {
        id: 'c1',
        index: 1,
        startMs: 0,
        endMs: 1000,
        text: 'One two three four five six seven eight',
        confidence: 0.9,
      },
    ];
    const qaEn = recomputeCueQaWithPreset(sampleCues, enPreset);
    expect(qaEn[0]?.qa?.syllableCount).toBe(8);
    expect(qaEn[0]?.qa?.syllablesPerSec).toBe(8);
    expect(qaEn[0]?.qa?.flags).toContain('too_fast');
    expect(qaEn[0]?.qa?.severity).toBe('warn');

    const myPreset = resolveSubtitlePreset(DEFAULT_STUDIO_SETTINGS, 'preset_my_speech');
    const qaMy = recomputeCueQaWithPreset(sampleCues, myPreset);
    expect(qaMy[0]?.qa?.flags).not.toContain('too_fast');
    expect(qaMy[0]?.qa?.severity).toBe('ok');
  });

  it('defaults skipLockedRows to true, falls back by preferredLanguageId, and preserves locked cues across re-alignment', () => {
    expect(DEFAULT_ALIGNMENT_SETTINGS.skipLockedRows).toBe(true);

    // When presetId is null/deleted and preferredLanguageId is 'en' or 'es',
    // resolveSubtitlePreset picks the matching language preset instead of preset_my_speech
    const enResolved = resolveSubtitlePreset(DEFAULT_STUDIO_SETTINGS, null, 'en');
    expect(enResolved.id).toBe('preset_en_general');
    const esResolved = resolveSubtitlePreset(DEFAULT_STUDIO_SETTINGS, 'deleted_preset_id', 'es');
    expect(esResolved.id).toBe('preset_es_general');

    const previous: SubtitleCue[] = [
      { id: 'c1', index: 1, startMs: 120, endMs: 950, text: 'Locked manual text', locked: true },
      { id: 'c2', index: 2, startMs: 1000, endMs: 2000, text: 'Old unlocked line', locked: false },
    ];
    const aligned: SubtitleCue[] = [
      { id: 'new-1', index: 1, startMs: 50, endMs: 800, text: 'Auto aligned line 1' },
      { id: 'new-2', index: 2, startMs: 900, endMs: 2100, text: 'Auto aligned line 2' },
    ];
    const merged = preserveLockedCues(aligned, previous);
    expect(merged[0]?.startMs).toBe(120);
    expect(merged[0]?.endMs).toBe(950);
    expect(merged[0]?.text).toBe('Locked manual text');
    expect(merged[0]?.locked).toBe(true);
    expect(merged[1]?.startMs).toBe(900);
    expect(merged[1]?.text).toBe('Auto aligned line 2');
  });
});
