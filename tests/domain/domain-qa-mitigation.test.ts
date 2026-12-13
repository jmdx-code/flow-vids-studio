import { describe, expect, it } from 'vitest';
import {
  IMMEDIATE_SPEECH_CUE_EN,
  IMMEDIATE_SPEECH_CUE_ZH,
  QA_RETRY_PACING_CUE_EN,
  QA_RETRY_PACING_CUE_ZH,
  hasImmediateSpeechCue,
  resolveSegmentPrompt,
} from '../../src/domain/prompt-renderer.js';
import {
  classifyAutomationFailure,
  resolveNextQaRetryDurationSec,
} from '../../src/domain/scheduler-rules.js';
import {
  recalculateProjectPlan,
  splitScriptIntoSegments,
} from '../../src/domain/script-splitter.js';
import { SSE_EVENTS } from '../../src/shared/ipc-channels.js';
import { findModelSpec } from '../../src/shared/platform-models.js';
import {
  BatchStartRequestSchema,
  BatchWorkflowStatusSchema,
  DEFAULT_SPEECH_QA_SETTINGS,
  DEFAULT_STUDIO_SETTINGS,
  SegmentSpeechQaReportSchema,
  SpeechQaSettingsPatchSchema,
  SpeechQaSettingsSchema,
  StudioSettingsSchema,
  VideoProjectSchema,
  createIdleBatchWorkflowStatus,
  type VideoProject,
} from '../../src/shared/types.js';

describe('M1 Shared Contracts & Domain Mitigation', () => {
  it('parses legacy StudioSettings & VideoProject rows safely with speech QA and batch defaults', () => {
    // Legacy StudioSettings missing speechQa & promptImmediateSpeechEnabled
    const legacySettings = { ...DEFAULT_STUDIO_SETTINGS } as Record<string, unknown>;
    delete legacySettings['speechQa'];
    delete legacySettings['promptImmediateSpeechEnabled'];

    const parsedSettings = StudioSettingsSchema.safeParse(legacySettings);
    expect(parsedSettings.success).toBe(true);
    if (parsedSettings.success) {
      expect(parsedSettings.data.speechQa).toEqual(DEFAULT_SPEECH_QA_SETTINGS);
      expect(DEFAULT_STUDIO_SETTINGS.promptImmediateSpeechEnabled).toBe(true);
    }

    // SpeechQaSettings validation & partial patch schema
    expect(SpeechQaSettingsSchema.parse({ maxQaRetries: 3 }).maxQaRetries).toBe(1);
    expect(SpeechQaSettingsSchema.parse({ maxQaRetries: 0 }).maxQaRetries).toBe(0);
    expect(SpeechQaSettingsSchema.safeParse({ maxQaRetries: 4 }).success).toBe(false);
    expect(SpeechQaSettingsSchema.safeParse({ maxQaRetries: -1 }).success).toBe(false);
    expect(SpeechQaSettingsPatchSchema.safeParse({ enabled: false }).success).toBe(true);

    // Legacy VideoProject + VideoSegment missing qaRetryCount / speechQaStatus / speechQaReport
    const legacyProject = {
      id: 'proj_legacy_1',
      orderIndex: 0,
      name: 'Legacy Burmese Project',
      sourceType: 'manual',
      languageId: 'my',
      rawScript: 'မင်္ဂလာပါ ခင်ဗျာ။',
      maxSyllablesPerSegment: 38,
      syllablesPerSec: 4.5,
      templateId: 'tpl_my_general',
      platform: 'flow',
      modelId: 'veo_3_1_lite_low_priority',
      resolution: '720p',
      aspectRatio: '9:16',
      outputsPerPrompt: 1,
      useEndFrames: false,
      autoGenerateSubtitles: true,
      selected: true,
      status: 'ready',
      estimatedTotalDurationSec: 8,
      estimatedTotalCredits: 0,
      outputDir: null,
      finalVideoPath: null,
      finalVideoDurationMs: null,
      concatModeUsed: null,
      finalSrtPath: null,
      finalCueCount: null,
      error: null,
      assets: [],
      segments: [
        {
          id: 'seg_legacy_1',
          projectId: 'proj_legacy_1',
          segmentIndex: 0,
          segmentText: 'မင်္ဂလာပါ ခင်ဗျာ။',
          syllableCount: 6,
          targetDurationSec: 8,
          estimatedCredits: 0,
          renderedPrompt: 'prompt',
          customPromptOverride: null,
          startAssetId: null,
          endAssetId: null,
          status: 'ready',
          progress: 100,
          assignedClientId: null,
          assignedEmail: null,
          assignedPlatform: null,
          mediaId: null,
          videoPath: '/tmp/seg_001.mp4',
          actualDurationMs: 8043,
          failoverNote: null,
          error: null,
          retryCount: 0,
          updatedAt: 1000,
        },
      ],
      createdAt: 1000,
      updatedAt: 1000,
    };

    const parsedProject = VideoProjectSchema.safeParse(legacyProject);
    expect(parsedProject.success).toBe(true);

    const sampleReport = SegmentSpeechQaReportSchema.safeParse({
      status: 'truncated',
      passed: false,
      severity: 'fail',
      reasonCodes: ['speech_cutoff_at_eof', 'low_alignment_confidence'],
      summary: '语音在片尾 17ms 处被截断，疑似少读半句',
      clipDurationMs: 6037,
      activeSpeechMs: 4860,
      expectedSpeechMs: 7111,
      speechCoverageRatio: 0.68,
      speechOnsetMs: 720,
      speechOffsetMs: 6020,
      trailingSilenceMs: 17,
      trailingVadGapMs: 17,
      hasVad: true,
      alignmentConfidence: 0.3692,
      unalignedTrailingRatio: 0.4,
      syllableCount: 32,
      evaluatedAt: 2000,
    });
    expect(sampleReport.success).toBe(true);

    // Batch workflow defaults & SSE channel constant
    const parsedBatchReq = BatchStartRequestSchema.parse({});
    expect(parsedBatchReq.autoTrimSilence).toBe(true);
    expect(parsedBatchReq.autoConcat).toBe(true);
    expect(parsedBatchReq.autoAlignSubtitles).toBe(true);
    expect(parsedBatchReq.autoExportSrt).toBe(true);
    expect(BatchWorkflowStatusSchema.safeParse(createIdleBatchWorkflowStatus(1000)).success).toBe(true);
    expect(SSE_EVENTS.batchStatus).toBe('batch.status');
  });

  it('classifies localized transient Flow error-tile and alert messages without punishing healthy accounts', () => {
    const transientInputs = [
      'warning失敗 無法載入影片。 refresh',
      'warning失败 视频加载失败。 refresh',
      '影片載入失敗',
      '无法加载视频',
      '無法生成',
      '无法生成',
      '生成失败',
      '生成失敗',
      'Failed to load video',
      'Unable to load video',
      'Something went wrong',
      'Generation failed',
      'FLOW_TILE_LOAD_FAILED',
      'FLOW_GENERATION_FAILED',
      'FLOW_DURATION_CLAMPED',
      'duration_clamped',
    ];

    for (const input of transientInputs) {
      const classified = classifyAutomationFailure(input);
      expect(classified.category).toBe('transient_retry');
      expect(classified.returnToPool).toBe(true);
      expect(classified.punishAccount).toBe(false);
      expect(classified.markSegmentFailed).toBe(false);
      expect(classified.diagnosticMessage).toBeTruthy();
    }

    expect(classifyAutomationFailure('FLOW_DURATION_CLAMPED').reasonCode).toBe('duration_clamped');
    expect(classifyAutomationFailure('duration_clamped').reasonCode).toBe('duration_clamped');

    // Policy errors remain terminal even if accompanied by "generation failed"
    const policyFailure = classifyAutomationFailure('Generation failed: content policy violation');
    expect(policyFailure.category).toBe('terminal_segment_error');
    expect(policyFailure.markSegmentFailed).toBe(true);
    expect(policyFailure.returnToPool).toBe(false);
  });

  it('computes QA retry duration compensation tier cleanly within model limits', () => {
    const omni = findModelSpec('omni_1_2_flash'); // [3, 4, 5, 6, 7, 8, 9, 10]
    const veoLite = findModelSpec('veo_3_1_lite'); // [8]
    const veoLiteLow = findModelSpec('veo_3_1_lite_low_priority'); // [8]

    // Clamped 6.037s when target was 8s -> retries at 8s (with pre-submit enforcement)
    expect(resolveNextQaRetryDurationSec(6.037, 8, omni)).toBe(8);
    // Genuine 8.04s that still truncated -> steps cleanly to 9s on Omni [3..10]
    expect(resolveNextQaRetryDurationSec(8.04, 8, omni)).toBe(9);
    // Genuine 9.04s -> steps cleanly to 10s
    expect(resolveNextQaRetryDurationSec(9.04, 9, omni)).toBe(10);
    // Genuine 6.03s when target was 6s -> steps cleanly to 7s
    expect(resolveNextQaRetryDurationSec(6.03, 6, omni)).toBe(7);
    // Already at max tier -> returns null
    expect(resolveNextQaRetryDurationSec(10.0, 10, omni)).toBeNull();
    expect(resolveNextQaRetryDurationSec(8.0, 8, veoLite)).toBeNull();
    expect(resolveNextQaRetryDurationSec(8.0, 8, veoLiteLow)).toBeNull();
  });

  it('injects concise immediate-speech and QA-retry cues opt-in without mutating custom overrides or duplicating', () => {
    const context = {
      segmentText: 'မင်္ဂလာပါ ခင်ဗျာ။',
      segmentIndex: 0,
      segmentTotal: 1,
      durationSec: 6,
    };

    // Default helper preserves exact template output
    expect(
      resolveSegmentPrompt({
        templateBody: '说：“{{segment_text}}”',
        context,
      }),
    ).toBe('说：“မင်္ဂလာပါ ခင်ဗျာ။”');

    // Opt-in Chinese template appends ZH immediate-speech cue
    const zhImmediate = resolveSegmentPrompt({
      templateBody: '说：“{{segment_text}}”',
      context,
      immediateSpeechEnabled: true,
    });
    expect(zhImmediate).toBe(`说：“မင်္ဂလာပါ ခင်ဗျာ။” ${IMMEDIATE_SPEECH_CUE_ZH}`);
    expect(IMMEDIATE_SPEECH_CUE_ZH.length).toBeLessThanOrEqual(30);

    // Opt-in English template appends EN immediate-speech cue (<= 24 words)
    const enImmediate = resolveSegmentPrompt({
      templateBody: 'Speak clearly: "{{segment_text}}"',
      context,
      immediateSpeechEnabled: true,
    });
    expect(enImmediate).toBe(`Speak clearly: "မင်္ဂလာပါ ခင်ဗျာ။" ${IMMEDIATE_SPEECH_CUE_EN}`);
    expect(IMMEDIATE_SPEECH_CUE_EN.split(/\s+/).length).toBeLessThanOrEqual(24);

    // Never duplicates if user already authored onset cue
    const alreadyHasCue = resolveSegmentPrompt({
      templateBody: 'Begin speaking immediately at 0.0s: "{{segment_text}}"',
      context,
      immediateSpeechEnabled: true,
    });
    expect(hasImmediateSpeechCue(alreadyHasCue)).toBe(true);
    expect(alreadyHasCue).toBe('Begin speaking immediately at 0.0s: "မင်္ဂလာပါ ခင်ဗျာ။"');

    // Numeric durations like "10s", "20 seconds", "10秒" must NOT falsely suppress immediate-speech cue
    expect(hasImmediateSpeechCue('Deliver a 10s shot')).toBe(false);
    expect(hasImmediateSpeechCue('Speak for 20 seconds')).toBe(false);
    expect(hasImmediateSpeechCue('10秒长镜头：{{segment_text}}')).toBe(false);
    expect(
      resolveSegmentPrompt({
        templateBody: '10秒镜头内说：“{{segment_text}}”',
        context,
        immediateSpeechEnabled: true,
      }),
    ).toContain(IMMEDIATE_SPEECH_CUE_ZH);
    expect(
      resolveSegmentPrompt({
        templateBody: 'Speak for 20 seconds: "{{segment_text}}"',
        context,
        immediateSpeechEnabled: true,
      }),
    ).toContain(IMMEDIATE_SPEECH_CUE_EN);

    // Never mutates non-empty customPromptOverride
    expect(
      resolveSegmentPrompt({
        templateBody: '说：“{{segment_text}}”',
        customPromptOverride: 'My exact manual prompt',
        context,
        immediateSpeechEnabled: true,
        qaRetryPacingCue: true,
      }),
    ).toBe('My exact manual prompt');

    // QA retry pacing cue
    const zhRetry = resolveSegmentPrompt({
      templateBody: '说：“{{segment_text}}”',
      context,
      immediateSpeechEnabled: true,
      qaRetryPacingCue: true,
    });
    expect(zhRetry).toContain(IMMEDIATE_SPEECH_CUE_ZH);
    expect(zhRetry).toContain(QA_RETRY_PACING_CUE_ZH);

    const enRetry = resolveSegmentPrompt({
      templateBody: 'Speak: "{{segment_text}}"',
      context,
      qaRetryPacingCue: true,
    });
    expect(enRetry).toContain(QA_RETRY_PACING_CUE_EN);
  });

  it('protects >=26-syllable Burmese lines from 6s clamping and initializes QA fields in recalculateProjectPlan', () => {
    const omni = findModelSpec('omni_1_2_flash'); // [3, 4, 5, 6, 7, 8, 9, 10]
    // 27 Burmese syllables: at 4.5 syl/s raw speech = 6.00s -> must NOT clamp to 6s, must select >=8s
    const line27Syl =
      'ဒီနေ့တော့ ကျွန်တော်တို့အားလုံးအတွက် အလွန်အရေးကြီးတဲ့ အကြောင်းအရာတစ်ခုကို သေချာစွာ မျှဝေပေးချင်ပါတယ် ခင်ဗျာ။'.slice(0);
    const split = splitScriptIntoSegments({
      rawScript: 'မင်္ဂလာပါ ခင်ဗျာ။\n' + line27Syl,
      languageId: 'my',
      maxSyllablesPerSegment: 38,
      syllablesPerSec: 4.5,
      modelSpec: omni,
      resolution: '720p',
      outputsPerPrompt: 1,
    });
    expect(split.segments[0]?.targetDurationSec).toBe(3);
    expect(split.segments[1]?.syllableCount).toBeGreaterThanOrEqual(26);
    expect(split.segments[1]?.targetDurationSec).toBeGreaterThanOrEqual(8);

    // recalculateProjectPlan forwards immediateSpeechEnabled and sets initial QA state
    const baseProject: VideoProject = {
      id: 'proj_qa_1',
      orderIndex: 0,
      name: 'QA Test',
      sourceType: 'manual',
      languageId: 'my',
      rawScript: 'မင်္ဂလာပါ ခင်ဗျာ။',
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
      subtitleCues: [],
      subtitleScriptLines: [],
      subtitleLocked: false,
      error: null,
      assets: [],
      segments: [],
      createdAt: 1000,
      updatedAt: 1000,
    };

    const planned = recalculateProjectPlan({
      project: baseProject,
      immediateSpeechEnabled: true,
      now: 2000,
    });
    expect(planned.segments).toHaveLength(1);
    expect(planned.segments[0]?.renderedPrompt).toContain(IMMEDIATE_SPEECH_CUE_ZH);
    expect(planned.segments[0]?.qaRetryCount).toBe(0);
    expect(planned.segments[0]?.speechQaStatus).toBe('pending');
    expect(planned.segments[0]?.speechQaReport).toBeNull();

    // Preserves sourceUrlKey on completed segments across recalculateProjectPlan
    const withCompletedUrlKey: VideoProject = {
      ...planned,
      segments: [
        {
          ...planned.segments[0]!,
          status: 'ready',
          progress: 100,
          videoPath: '/tmp/seg_001.mp4',
          mediaId: 'media-1',
          sourceUrlKey: 'url:https://storage.googleapis.com/flow/seg_001.mp4',
        },
      ],
    };
    const replanned = recalculateProjectPlan({
      project: withCompletedUrlKey,
      patch: { resolution: '1080p' },
      immediateSpeechEnabled: true,
      now: 3000,
    });
    expect(replanned.segments[0]?.sourceUrlKey).toBe(
      'url:https://storage.googleapis.com/flow/seg_001.mp4',
    );
  });
});
