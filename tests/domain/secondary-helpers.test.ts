import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_DROP_IMAGE_EXTS,
  cloneProject,
  cloneSettings as cloneServiceSettings,
  defaultEmptyComponentsStatus,
  defaultIdlePipelineStatus,
  isStrictSubpath,
  resolveDefaultTemplateId,
  resolveInitialModelAndPlatform,
  resolveTemplateBodyForProject,
  toStudioLogEntry,
  TRANSIENT_SEGMENT_STATUSES,
} from '../../src/application/project-service-helpers.js';
import { getLanguagePack } from '../../src/domain/language-packs/registry.js';
import {
  clonePreset,
  cloneSettings as cloneModalSettings,
  DEFAULT_BURMESE_DICT_IDS,
  formatShortVersion,
  getLanguagePresetDefaults,
  isBurmeseDefaultDictEntry,
  TABS,
} from '../../src/renderer/features/shared-shell/settings-helpers.js';
import {
  EMPTY_COMPONENT_ITEM,
  INITIAL_COMPONENTS,
  INITIAL_PIPELINE,
  makePreviewId,
  sortProjects,
  upsertProject,
} from '../../src/renderer/state/pipeline-store-helpers.js';
import {
  chooseScriptColumnIndex,
  computePersistFingerprint,
  countRowQaWarnings,
  createId,
  DEFAULT_ROW_HEIGHT,
  deriveRowStatus,
  deriveSrtFilename,
  extractBaseFilename,
  extractScriptsFromClipboard,
  findActiveCueAtTimeMs,
  formatDurationClock,
  formatShortSeconds,
  isRowAlignable,
  isSupportedMediaFilename,
  MAX_ROW_HEIGHT,
  MIN_ROW_HEIGHT,
  qaFlagLabel,
  splitScriptToLines,
  stageLabel,
} from '../../src/renderer/state/subtitle-store-helpers.js';
import {
  DEFAULT_PRONUNCIATION_DICT,
  DEFAULT_STUDIO_SETTINGS,
  DEFAULT_SUBTITLE_PRESETS,
  type SubtitleBatchRow,
  type SubtitleCue,
  type VideoProject,
} from '../../src/shared/types.js';

function makeDummyProject(overrides: Partial<VideoProject> = {}): VideoProject {
  const now = 1_700_000_000_000;
  return {
    id: overrides.id ?? 'proj_1',
    orderIndex: overrides.orderIndex ?? 0,
    name: overrides.name ?? 'Project 1',
    sourceType: 'manual',
    languageId: 'my',
    rawScript: 'hello',
    maxSyllablesPerSegment: 38,
    syllablesPerSec: 4.5,
    templateId: 'tpl_my_general',
    platform: 'flow',
    modelId: 'omni_1_2_flash',
    resolution: '720p',
    aspectRatio: '16:9',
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
    subtitlePresetId: 'preset_my_speech',
    subtitleCues: [],
    subtitleScriptLines: [],
    subtitleLocked: false,
    error: null,
    assets: [],
    segments: [],
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    ...overrides,
  };
}

function makeDummySubtitleRow(overrides: Partial<SubtitleBatchRow> = {}): SubtitleBatchRow {
  return {
    id: 'row_1',
    order: 0,
    audioPath: '/tmp/clip_01.mp4',
    audioName: 'clip_01.mp4',
    sourceProjectLabel: null,
    durationMs: 5000,
    scriptLines: ['မင်္ဂလာပါ'],
    rawScript: 'မင်္ဂလာပါ',
    cues: [],
    status: 'idle',
    locked: false,
    progress: 0,
    error: null,
    outputPath: null,
    subtitlePresetId: 'preset_my_speech',
    languageId: 'my',
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('project-service-helpers', () => {
  it('deep-clones project and settings without sharing references', () => {
    const proj = makeDummyProject({ name: 'Original' });
    const clonedProj = cloneProject(proj);
    clonedProj.name = 'Mutated';
    expect(proj.name).toBe('Original');

    const clonedSettings = cloneServiceSettings(DEFAULT_STUDIO_SETTINGS);
    clonedSettings.defaultLanguageId = 'en';
    expect(DEFAULT_STUDIO_SETTINGS.defaultLanguageId).toBe('my');
  });

  it('validates strict subpaths safely', () => {
    const parent = path.resolve('/tmp/fvs-cache');
    expect(isStrictSubpath(parent, path.join(parent, 'proj_1', 'a.png'))).toBe(true);
    expect(isStrictSubpath(parent, parent)).toBe(false);
    expect(isStrictSubpath(parent, path.join(parent, '..', 'escape.png'))).toBe(false);
  });

  it('normalizes log entries and default status payloads', () => {
    const entry = toStudioLogEntry({
      id: 1,
      ts: 123,
      level: 'warn',
      category: 'pipeline',
      message: 'warn msg',
      meta: { a: 1 },
    });
    expect(entry).toEqual({
      id: 1,
      ts: 123,
      level: 'warn',
      category: 'pipeline',
      message: 'warn msg',
      metaJson: '{"a":1}',
    });
    expect(
      toStudioLogEntry({
        id: 2,
        ts: 124,
        level: 'debug',
        category: 'sys',
        message: 'hi',
        meta: null,
      }).level,
    ).toBe('info');

    expect(defaultEmptyComponentsStatus().allReady).toBe(false);
    expect(defaultIdlePipelineStatus().running).toBe(false);
    expect(TRANSIENT_SEGMENT_STATUSES.has('polling')).toBe(true);
    expect(ALLOWED_DROP_IMAGE_EXTS.has('.png')).toBe(true);
  });

  it('resolves initial model/platform and falls back cleanly on retired flow models', () => {
    const retired = resolveInitialModelAndPlatform(
      DEFAULT_STUDIO_SETTINGS,
      'flow',
      'veo_3_1_fast_relaxed' as never,
    );
    expect(retired).toEqual({
      platform: 'flow',
      modelId: DEFAULT_STUDIO_SETTINGS.flowPrimaryModelId,
    });

    const vids = resolveInitialModelAndPlatform(DEFAULT_STUDIO_SETTINGS, 'vids');
    expect(vids).toEqual({ platform: 'vids', modelId: 'vids_default' });
  });

  it('resolves default template ID and template body for project', () => {
    const tplId = resolveDefaultTemplateId(DEFAULT_STUDIO_SETTINGS, 'my');
    expect(tplId).toBeTruthy();
    expect(resolveDefaultTemplateId(DEFAULT_STUDIO_SETTINGS, 'my', ' custom_tpl ')).toBe(
      'custom_tpl',
    );

    const proj = makeDummyProject({ templateId: DEFAULT_STUDIO_SETTINGS.templates[0]!.id });
    const body = resolveTemplateBodyForProject(DEFAULT_STUDIO_SETTINGS, proj);
    expect(body).toBe(DEFAULT_STUDIO_SETTINGS.templates[0]!.body);
  });
});

describe('settings-helpers', () => {
  it('exposes tabs and Burmese dictionary detection', () => {
    expect(TABS.map((t) => t.id)).toEqual([
      'templates',
      'presets',
      'automation',
      'components',
    ]);
    expect(DEFAULT_BURMESE_DICT_IDS.size).toBe(DEFAULT_PRONUNCIATION_DICT.length);
    const firstDict = DEFAULT_PRONUNCIATION_DICT[0]!;
    expect(isBurmeseDefaultDictEntry(firstDict)).toBe(true);
    expect(
      isBurmeseDefaultDictEntry({
        id: 'dict-custom-1',
        pattern: 'abc',
        replacement: 'ကခ',
        enabled: true,
        isRegex: false,
        caseSensitive: false,
      }),
    ).toBe(true);
    expect(
      isBurmeseDefaultDictEntry({
        id: 'custom-en',
        pattern: 'a',
        replacement: 'b',
        enabled: true,
        isRegex: false,
        caseSensitive: false,
      }),
    ).toBe(false);
  });

  it('returns language preset defaults and clones presets/settings safely', () => {
    const myDefaults = getLanguagePresetDefaults('my');
    expect(myDefaults.fixLegacyEncoding).toBe(true);
    expect(myDefaults.maxUnitsPerLine).toBe(14);

    const esDefaults = getLanguagePresetDefaults('es');
    expect(esDefaults.fixLegacyEncoding).toBe(false);
    expect(esDefaults.maxUnitsPerSecQa).toBe(7);

    const clonedPreset = clonePreset(DEFAULT_SUBTITLE_PRESETS[0]!);
    clonedPreset.cleaner.maxUnitsPerLine = 99;
    expect(DEFAULT_SUBTITLE_PRESETS[0]!.cleaner.maxUnitsPerLine).not.toBe(99);

    const clonedSettings = cloneModalSettings(DEFAULT_STUDIO_SETTINGS);
    clonedSettings.alignment.minGapMs = 999;
    expect(DEFAULT_STUDIO_SETTINGS.alignment.minGapMs).not.toBe(999);
  });

  it('formats short version strings cleanly', () => {
    expect(formatShortVersion(null)).toBeNull();
    expect(formatShortVersion('   ')).toBeNull();
    expect(formatShortVersion('ffmpeg version 7.1.1-essentials_build')).toBe(
      '7.1.1-essentials_build',
    );
    expect(formatShortVersion('a'.repeat(30))).toBe(`${'a'.repeat(26)}…`);
  });
});

describe('pipeline-store-helpers', () => {
  it('provides initial component/pipeline state and unique preview IDs', () => {
    expect(EMPTY_COMPONENT_ITEM.ready).toBe(false);
    expect(INITIAL_COMPONENTS.allReady).toBe(false);
    expect(INITIAL_PIPELINE.running).toBe(false);

    const id1 = makePreviewId('toast');
    const id2 = makePreviewId('toast');
    expect(id1.startsWith('toast-')).toBe(true);
    expect(id1).not.toBe(id2);
  });

  it('sorts and upserts projects deterministically by orderIndex and createdAt', () => {
    const p2 = makeDummyProject({ id: 'p2', orderIndex: 2, createdAt: 100 });
    const p1b = makeDummyProject({ id: 'p1b', orderIndex: 1, createdAt: 200 });
    const p1a = makeDummyProject({ id: 'p1a', orderIndex: 1, createdAt: 100 });

    const sorted = sortProjects([p2, p1b, p1a]);
    expect(sorted.map((p) => p.id)).toEqual(['p1a', 'p1b', 'p2']);

    const updatedP2 = makeDummyProject({ id: 'p2', orderIndex: 0, createdAt: 100, name: 'First' });
    const upserted = upsertProject(sorted, updatedP2);
    expect(upserted.map((p) => p.id)).toEqual(['p2', 'p1a', 'p1b']);
    expect(upserted[0]!.name).toBe('First');
  });
});

describe('subtitle-store-helpers', () => {
  it('handles media filenames, SRT filenames, and time formatting', () => {
    expect(DEFAULT_ROW_HEIGHT).toBe(156);
    expect(MIN_ROW_HEIGHT).toBe(84);
    expect(MAX_ROW_HEIGHT).toBe(280);

    expect(isSupportedMediaFilename('demo.mp4')).toBe(true);
    expect(isSupportedMediaFilename('voice.WAV')).toBe(true);
    expect(isSupportedMediaFilename('image.png')).toBe(false);

    expect(extractBaseFilename('C:\\dir\\sub\\video.mp4')).toBe('video.mp4');
    expect(extractBaseFilename('/tmp/audio.wav')).toBe('audio.wav');

    expect(deriveSrtFilename('clip_01.mp4')).toBe('clip_01.srt');
    expect(deriveSrtFilename('clip_01.mp4', '/out/custom.srt')).toBe('custom.srt');

    expect(formatDurationClock(null)).toBe('--:--.---');
    expect(formatDurationClock(65_123)).toBe('01:05.123');
    expect(formatDurationClock(3_661_005)).toBe('01:01:01.005');
    expect(formatShortSeconds(1500)).toBe('1.500s');
    expect(qaFlagLabel('overlap')).toBe('时间轴重叠');
    expect(stageLabel('mms')).toBe('MMS-FA 离线声学对齐');
  });

  it('derives row alignability, QA counts, status, and script lines', () => {
    const pack = getLanguagePack('my');
    const row = makeDummySubtitleRow();
    expect(isRowAlignable(row, pack)).toBe(true);
    expect(deriveRowStatus(row, pack)).toBe('ready');

    const emptyRow = makeDummySubtitleRow({ rawScript: '', scriptLines: [] });
    expect(isRowAlignable(emptyRow, pack)).toBe(false);
    expect(deriveRowStatus(emptyRow, pack)).toBe('idle');

    const cues: SubtitleCue[] = [
      {
        id: 'c1',
        index: 1,
        startMs: 0,
        endMs: 1000,
        text: 'a',
        qa: {
          syllablesPerSec: 1,
          durationMs: 1000,
          charCount: 1,
          syllableCount: 1,
          flags: [],
          severity: 'ok',
        },
      },
      {
        id: 'c2',
        index: 2,
        startMs: 900,
        endMs: 1500,
        text: 'b',
        qa: {
          syllablesPerSec: 1,
          durationMs: 600,
          charCount: 1,
          syllableCount: 1,
          flags: ['overlap'],
          severity: 'error',
        },
      },
    ];
    expect(countRowQaWarnings(cues)).toBe(1);
    expect(splitScriptToLines(' line1 \r\n\r\n line2 ')).toEqual(['line1', 'line2']);
    expect(createId('sub').startsWith('sub_')).toBe(true);
  });

  it('extracts script columns from TSV/HTML tables and ignores processing status in fingerprint', () => {
    expect(
      chooseScriptColumnIndex([
        ['1', 'clip_01.mp4', 'မင်္ဂလာပါ'],
        ['2', 'clip_02.mp4', 'နေကောင်းလား'],
      ]),
    ).toBe(2);

    expect(
      extractScriptsFromClipboard({
        plain: '1\tမင်္ဂလာပါ\n2\tနေကောင်းလား',
      }),
    ).toEqual(['မင်္ဂလာပါ', 'နေကောင်းလား']);

    expect(
      extractScriptsFromClipboard({
        plain: 'Paragraph one\n\nParagraph two',
      }),
    ).toEqual(['Paragraph one', 'Paragraph two']);

    const rowProcessing = makeDummySubtitleRow({ status: 'processing' });
    const rowReady = makeDummySubtitleRow({ status: 'ready' });
    expect(computePersistFingerprint([rowProcessing])).toBe(
      computePersistFingerprint([rowReady]),
    );
  });

  it('resolves the active subtitle cue at playback time cleanly across boundaries and silent gaps', () => {
    const cues: SubtitleCue[] = [
      { id: 'cue-1', index: 1, startMs: 0, endMs: 1061, text: 'first' },
      { id: 'cue-2', index: 2, startMs: 1066, endMs: 3382, text: 'second' },
      { id: 'cue-3', index: 3, startMs: 3382, endMs: 5443, text: 'third' },
    ];

    expect(findActiveCueAtTimeMs([], 500)).toBeNull();
    expect(findActiveCueAtTimeMs(cues, Number.NaN)).toBeNull();
    expect(findActiveCueAtTimeMs(cues, -10)).toBeNull();

    // Start, middle, and exact end of cue #1
    expect(findActiveCueAtTimeMs(cues, 0)?.id).toBe('cue-1');
    expect(findActiveCueAtTimeMs(cues, 500)?.id).toBe('cue-1');
    expect(findActiveCueAtTimeMs(cues, 1061)?.id).toBe('cue-1');

    // Silent gap between cue #1 (1061ms) and cue #2 (1066ms) returns null so UI holds previous highlight
    expect(findActiveCueAtTimeMs(cues, 1063)).toBeNull();

    // Inside cue #2
    expect(findActiveCueAtTimeMs(cues, 1066)?.id).toBe('cue-2');
    expect(findActiveCueAtTimeMs(cues, 2188)?.id).toBe('cue-2');

    // Exact touching boundary between cue #2 (endMs=3382) and cue #3 (startMs=3382) switches immediately to cue #3
    expect(findActiveCueAtTimeMs(cues, 3382)?.id).toBe('cue-3');
    expect(findActiveCueAtTimeMs(cues, 5443)?.id).toBe('cue-3');
    expect(findActiveCueAtTimeMs(cues, 5500)).toBeNull();
  });
});
