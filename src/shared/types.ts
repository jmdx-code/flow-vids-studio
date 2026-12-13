import { z } from 'zod';
import {
  AspectRatioSchema,
  DEFAULT_PLATFORM_MODEL_SPECS,
  FlowModelIdSchema,
  FlowPlanTierSchema,
  ModelIdSchema,
  PlatformIdSchema,
  PlatformModelSpecSchema,
  VideoResolutionSchema,
} from './platform-models.js';

// ============================================================================
// 1. Subtitle Studio Types (Page 2 — Independent Batch Subtitle Alignment)
// ============================================================================

export const CueQaFlagSchema = z.enum([
  'too_fast',
  'too_slow',
  'too_short',
  'too_long',
  'overlap',
  'low_confidence',
  'empty_align',
  'unaligned',
]);
export type CueQaFlag = z.infer<typeof CueQaFlagSchema>;

export const CueQaSchema = z.object({
  syllablesPerSec: z.number().nonnegative(),
  durationMs: z.number().nonnegative(),
  charCount: z.number().int().nonnegative(),
  syllableCount: z.number().int().nonnegative(),
  confidence: z.number().min(0).max(1).optional(),
  flags: z.array(CueQaFlagSchema),
  severity: z.enum(['ok', 'warn', 'error']),
});
export type CueQa = z.infer<typeof CueQaSchema>;

export const SubtitleCueSchema = z.object({
  id: z.string().min(1),
  index: z.number().int().positive(),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  text: z.string(),
  alignText: z.string().optional(),
  confidence: z.number().min(0).max(1).optional(),
  locked: z.boolean().optional(),
  qa: CueQaSchema.optional(),
});
export type SubtitleCue = z.infer<typeof SubtitleCueSchema>;

export const SubtitleRowStatusSchema = z.enum([
  'idle',
  'ready',
  'queued',
  'processing',
  'done',
  'error',
]);
export type SubtitleRowStatus = z.infer<typeof SubtitleRowStatusSchema>;

export const SubtitleBatchRowSchema = z.object({
  id: z.string().min(1),
  order: z.number().int().nonnegative(),
  audioPath: z.string().nullable(),
  audioName: z.string(),
  sourceProjectId: z.string().nullable().optional(),
  sourceProjectLabel: z.string().nullable().optional(),
  durationMs: z.number().nonnegative().nullable(),
  scriptLines: z.array(z.string()),
  rawScript: z.string(),
  cues: z.array(SubtitleCueSchema),
  status: SubtitleRowStatusSchema,
  locked: z.boolean(),
  progress: z.number().min(0).max(100),
  stage: z.string().optional(),
  error: z.string().nullable().optional(),
  outputPath: z.string().nullable().optional(),
  subtitlePresetId: z.string().min(1).nullable().optional(),
  languageId: z.string().min(1).nullable().optional(),
  updatedAt: z.number().int().nonnegative(),
});
export type SubtitleBatchRow = z.infer<typeof SubtitleBatchRowSchema>;

export const AlignmentPresetSchema = z.enum(['smooth', 'tight', 'custom']);
export type AlignmentPreset = z.infer<typeof AlignmentPresetSchema>;

export const ComputeDevicePreferenceSchema = z.enum(['auto', 'cpu']);
export type ComputeDevicePreference = z.infer<typeof ComputeDevicePreferenceSchema>;

export const ExecutionProviderSchema = z.enum(['dml', 'coreml', 'cuda', 'cpu']);
export type ExecutionProvider = z.infer<typeof ExecutionProviderSchema>;

export const AlignmentSettingsSchema = z.object({
  preset: AlignmentPresetSchema,
  onsetBacktrackMs: z.number().int().min(0).max(500),
  tailHoldMs: z.number().int().min(0).max(2000),
  minGapMs: z.number().int().min(0).max(500),
  bridgeGapMs: z.number().int().min(0).max(3000),
  skipLockedRows: z.boolean(),
  ignoreParenthesizedNotes: z.boolean(),
  reservedCpuCores: z.number().int().min(0).max(16),
  computeDevice: ComputeDevicePreferenceSchema,
});
export type AlignmentSettings = z.infer<typeof AlignmentSettingsSchema>;

export const AlignmentSettingsPatchSchema = z.object({
  preset: AlignmentPresetSchema.optional(),
  onsetBacktrackMs: z.number().int().min(0).max(500).optional(),
  tailHoldMs: z.number().int().min(0).max(2000).optional(),
  minGapMs: z.number().int().min(0).max(500).optional(),
  bridgeGapMs: z.number().int().min(0).max(3000).optional(),
  skipLockedRows: z.boolean().optional(),
  ignoreParenthesizedNotes: z.boolean().optional(),
  reservedCpuCores: z.number().int().min(0).max(16).optional(),
  computeDevice: ComputeDevicePreferenceSchema.optional(),
});
export type AlignmentSettingsPatch = z.infer<typeof AlignmentSettingsPatchSchema>;

export const DEFAULT_ALIGNMENT_SETTINGS: AlignmentSettings = {
  preset: 'smooth',
  onsetBacktrackMs: 150,
  tailHoldMs: 400,
  minGapMs: 5,
  bridgeGapMs: 450,
  skipLockedRows: true,
  ignoreParenthesizedNotes: true,
  reservedCpuCores: 2,
  computeDevice: 'auto',
};

export const ALIGNMENT_PRESETS: Record<'smooth' | 'tight', AlignmentSettings> = {
  smooth: { ...DEFAULT_ALIGNMENT_SETTINGS },
  tight: {
    ...DEFAULT_ALIGNMENT_SETTINGS,
    preset: 'tight',
    onsetBacktrackMs: 50,
    tailHoldMs: 80,
    minGapMs: 5,
    bridgeGapMs: 180,
  },
};

export const PronunciationEntrySchema = z.object({
  id: z.string().min(1),
  pattern: z.string().min(1),
  replacement: z.string().min(1),
  enabled: z.boolean(),
  isRegex: z.boolean(),
  caseSensitive: z.boolean(),
  notes: z.string().optional(),
});
export type PronunciationEntry = z.infer<typeof PronunciationEntrySchema>;

export const ExportSettingsSchema = z.object({
  outputMode: z.enum(['same_as_audio', 'folder']),
  outputDir: z.string(),
  utf8Bom: z.boolean(),
  autoWrapLines: z.boolean(),
  maxLineSyllables: z.number().int().min(4).max(32),
  overwriteExisting: z.boolean(),
});
export type ExportSettings = z.infer<typeof ExportSettingsSchema>;

export const ExportSettingsPatchSchema = z.object({
  outputMode: z.enum(['same_as_audio', 'folder']).optional(),
  outputDir: z.string().optional(),
  utf8Bom: z.boolean().optional(),
  autoWrapLines: z.boolean().optional(),
  maxLineSyllables: z.number().int().min(4).max(32).optional(),
  overwriteExisting: z.boolean().optional(),
});
export type ExportSettingsPatch = z.infer<typeof ExportSettingsPatchSchema>;

export const DEFAULT_EXPORT_SETTINGS: ExportSettings = {
  outputMode: 'same_as_audio',
  outputDir: '',
  utf8Bom: true,
  autoWrapLines: true,
  maxLineSyllables: 8,
  overwriteExisting: true,
};

export const WaveformPeaksPayloadSchema = z.object({
  rowId: z.string().min(1),
  durationMs: z.number().nonnegative(),
  peaksPerSecond: z.number().positive(),
  peaks: z.array(z.number().min(0).max(1)),
  vadIslands: z
    .array(
      z.object({
        startMs: z.number().nonnegative(),
        endMs: z.number().nonnegative(),
      }),
    )
    .optional(),
});
export type WaveformPeaksPayload = z.infer<typeof WaveformPeaksPayloadSchema>;

export const SubtitleProgressStageSchema = z.enum([
  'queued',
  'decoding',
  'vad',
  'mms',
  'postprocess',
  'exporting',
  'done',
  'error',
  'cancelled',
]);
export type SubtitleProgressStage = z.infer<typeof SubtitleProgressStageSchema>;

export const SubtitleProgressEventSchema = z.object({
  batchId: z.string().min(1),
  rowId: z.string().min(1),
  status: SubtitleRowStatusSchema,
  stage: SubtitleProgressStageSchema,
  progress: z.number().min(0).max(100),
  message: z.string().optional(),
  cues: z.array(SubtitleCueSchema).optional(),
  outputPath: z.string().nullable().optional(),
  durationMs: z.number().nonnegative().optional(),
  elapsedMs: z.number().nonnegative().optional(),
  executionProvider: ExecutionProviderSchema.optional(),
  error: z.string().optional(),
});
export type SubtitleProgressEvent = z.infer<typeof SubtitleProgressEventSchema>;

// ============================================================================
// 2. Video Pipeline Types (Page 1 — Flow / Vids Automated Production Studio)
// ============================================================================

export const MediaSourceTypeSchema = z.enum([
  'local_file',
  'google_drive',
  'google_photos',
  'https_url',
]);
export type MediaSourceType = z.infer<typeof MediaSourceTypeSchema>;

export const MediaAssetSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  orderIndex: z.number().int().nonnegative(),
  sourceType: MediaSourceTypeSchema,
  sourceUrl: z.string().nullable(),
  localPath: z.string().min(1),
  fileName: z.string().min(1),
  sha256: z.string().min(1),
  mimeType: z.string().min(1),
  width: z.number().int().positive().nullable().optional(),
  height: z.number().int().positive().nullable().optional(),
  convertedFromGif: z.boolean(),
  createdAt: z.number().int().nonnegative(),
});
export type MediaAsset = z.infer<typeof MediaAssetSchema>;

export const PromptTemplateSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  languageId: z.string().min(1),
  body: z.string().min(1),
  isDefault: z.boolean(),
  updatedAt: z.number().int().nonnegative(),
});
export type PromptTemplate = z.infer<typeof PromptTemplateSchema>;

export const DEFAULT_PROMPT_TEMPLATES: ReadonlyArray<PromptTemplate> = [
  {
    id: 'tpl_my_general',
    name: '【缅甸语】普通口播类',
    languageId: 'my',
    body: '视频不要穿帮，画面中人物面部表情自然、微笑和蔼，音频干净清晰无杂音、无电子噪音、无合成失真，采用逼真棚拍录音质感，使用标准自然的缅甸语（Burmese / Myanmar）清晰完整地朗读以下全部台词（包括所有数字和虚词，禁止漏字、加字或改词）：“{{segment_text}}” {camera_motion}。背景与人物服饰特征保持稳定，可配合轻微自然的镜身运动与真实面部微表情。现代 4K 数字电影质感，超清晰锐利对焦，无胶片颗粒，无漏光闪烁，鲜艳自然色彩。禁止添加字幕，禁止背景音乐，禁止手部穿帮或出现多余手指，禁止皱眉头。 Pure dry studio voiceover only, native Myanmar/Burmese speaker with clear natural pronunciation; strictly no background music, no soundtrack, no piano, no orchestra or singing.',
    isDefault: true,
    updatedAt: 0,
  },
  {
    id: 'tpl_my_stage',
    name: '【缅甸语】舞台演讲类',
    languageId: 'my',
    body: '视频不要穿帮，人物站在讲台上演讲，大屏幕画面人物与讲台人物嘴型同步（严禁出现双份相同人物）。人物手部自然有力配合表达，可适度走动，富有强烈情感地用标准自然的缅甸语（Burmese / Myanmar）清晰完整地说出：“{{segment_text}}”（话要说完整、吐字清晰、情感真挚饱满） {camera_motion}。镜头运动稳定不虚化，眼部细节自然（Subtle flickering of eyelashes），超真实皮肤与面部微表情，现代 4K 数字电影质感。无背景音乐，保留自然现场环境音。话筒始终稳握在手中，禁止悬空、消失或出现多余话筒与第三只手。 Native Myanmar/Burmese speaker with clear natural pronunciation; strictly no background music, no soundtrack, no piano, no orchestra or singing.',
    isDefault: false,
    updatedAt: 0,
  },
  {
    id: 'tpl_my_walking',
    name: '【缅甸语】走路口播类',
    languageId: 'my',
    body: '严格保持原图人物外貌、服饰与配饰不变，人物自然缓慢向前行走，镜头平滑向后跟拍，人物面带微笑注视镜头说话并伴随自然手势，用标准自然的缅甸语（Burmese / Myanmar）富有感情且一字不漏地朗读：“{{segment_text}}” {camera_motion}。一镜到底，不加转场，不叠化不模糊，眼部细节与微表情自然生动，现代 4K 数字电影质感，纯净无噪点，无字幕无背景音乐。 Pure dry studio voiceover only, native Myanmar/Burmese speaker with clear natural pronunciation; strictly no background music, no soundtrack, no piano, no orchestra or singing.',
    isDefault: false,
    updatedAt: 0,
  },
  {
    id: 'tpl_my_closed_eyes',
    name: '【缅甸语】闭眼祷告类',
    languageId: 'my',
    body: '人物紧闭双眼虔诚表达，严格保持原图交错双手姿势静止不变、不要放下手，用标准自然的缅甸语（Burmese / Myanmar）轻柔且深情地完整说出：“{{segment_text}}”（吐字清晰准确，不漏词不添词） {camera_motion}。稳定线性轨道侧颜推镜，不模糊不叠化，睫毛微颤与真实面部微表情，现代 4K 数字电影质感，极度纯净清晰，无字幕无背景音乐。',
    isDefault: false,
    updatedAt: 0,
  },
  {
    id: 'tpl_stage',
    name: '【西班牙语】舞台类',
    languageId: 'es',
    body: '视频不要穿帮，人物站在讲台上讲道,电子屏幕的人物和讲台的人说话嘴型保持一致（绝对不能在屏幕上出现两个同样的人物）人物手部有大浮度动作,动作铿锵有力.人物可以在讲台上来回走动.人物富有强烈感情的用西班牙语说：“{{segment_text}}”（话要说完整说准确,富有强烈感情，铿锵有力。） {camera_motion}。镜头运动时不模糊虚化. 人物眼部： "Subtle flickering of eyelashes"（睫毛微颤）。 人物超真实皮肤毛孔、强烈的面部微表情。 现代 4K 数字电影质感，超清晰锐利对焦。极度纯净的镜头，无胶片颗粒，无漏光，无闪烁。鲜艳自然的色彩，高清晰度。 没有背景音乐.有环境音效(观众的掌声、欢呼声、喊阿门的声音). 话筒一直在人物手上拿着.禁止出现两个话筒.禁止话筒悬在半空中,禁止出现第三只手.禁止话筒突然消失，禁止人物穿过讲台。',
    isDefault: false,
    updatedAt: 0,
  },
  {
    id: 'tpl_closed_eyes',
    name: '【西班牙语】闭眼祷告',
    languageId: 'es',
    body: '人物紧闭双眼，禁止改变人物的手部动作，人物说话富有感情，说：“{{segment_text}}”（话要说完整说准确，说的有感情。） {camera_motion} 侧面镜头，镜头可以稳定线性轨道相机运动特写人物侧脸，但不要模糊虚化.不叠化。 人物眼部： "Subtle flickering of eyelashes"（睫毛微颤）。 人物超真实皮肤毛孔、面部微表情。 现代 4K 数字电影质感，超清晰锐利对焦。极度纯净的镜头，无胶片颗粒，无漏光，无闪烁。鲜艳自然的色彩，高清晰度。禁止改变人物的手部动作，交错的手指保持静止且坚硬。一直保持图片中手的姿势不变动，不要放下手。',
    isDefault: false,
    updatedAt: 0,
  },
  {
    id: 'tpl_general',
    name: '【西班牙语】普通类',
    languageId: 'es',
    body: '视频不要穿帮，这个人物面部表情自然，微笑、和蔼一点声音干净自然的音频，没有电子噪音，没有机器人声音，没有合成音，没有失真，逼真的录音效果，用西班牙语说，下面所有的都要张口说包括数字：“{{segment_text}}” {camera_motion}。背景不要改变，但是还是可以有运动镜头的，面部微表情要自然。现代4K数字电影质感,超清晰锐利对焦。极度纯净的镜头,无胶片颗粒, 无漏光,无闪烁。鲜艳自然的色彩,高清晰度。 禁止添加字幕，禁止背景音乐. 禁止手上出现戒指，禁止头上出现天主教的小圆帽，禁止随意添加单词或者句子，禁止漏掉单词或句子，和给的原文保持一致。禁止出现第三只手。禁止手里的东西撒手、悬空。禁止皱眉头。',
    isDefault: false,
    updatedAt: 0,
  },
  {
    id: 'tpl_walking',
    name: '【西班牙语】走路类',
    languageId: 'es',
    body: '禁止改变图中人物的形象和装饰品，人物缓缓往前走，镜头缓缓向后移动，人物面带笑容的看着镜头说话，禁止皱眉头，有一些手部动作，有感情的说：“{{segment_text}}” （话要说完整说准确，说的有感情。） {camera_motion}。不加转场,不模糊虚化.不叠化。 人物眼部： "Subtle flickering of eyelashes"（睫毛微颤）。 人物超真实皮肤毛孔、强烈的面部微表情。 现代 4K 数字电影质感，超清晰锐利对焦。极度纯净的镜头，无胶片颗粒，无漏光，无闪烁。鲜艳自然的色彩，高清晰度。',
    isDefault: false,
    updatedAt: 0,
  },
];

export const ClipAnchorSchema = z.object({
  segmentIndex: z.number().int().nonnegative(),
  segmentId: z.string().min(1),
  text: z.string(),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
});
export type PersistedClipAnchor = z.infer<typeof ClipAnchorSchema>;

export const SegmentStatusSchema = z.enum([
  'pending',
  'claimed',
  'uploading',
  'submitting',
  'polling',
  'downloading',
  'qc_checking',
  'ready',
  'needs_check',
  'failed',
]);
export type SegmentStatus = z.infer<typeof SegmentStatusSchema>;

export const SpeechQaStatusSchema = z.enum([
  'pending',
  'passed',
  'warn',
  'retrying',
  'failed',
]);
export type SpeechQaStatus = z.infer<typeof SpeechQaStatusSchema>;

export const SegmentSpeechQaReportSchema = z.object({
  status: z.enum(['passed', 'truncated', 'missing_speech', 'warn']),
  passed: z.boolean(),
  severity: z.enum(['ok', 'warn', 'fail']),
  reasonCodes: z.array(z.string()),
  summary: z.string(),
  clipDurationMs: z.number().nonnegative(),
  activeSpeechMs: z.number().nonnegative(),
  expectedSpeechMs: z.number().nonnegative(),
  speechCoverageRatio: z.number().nonnegative(),
  speechOnsetMs: z.number().nonnegative().nullable(),
  speechOffsetMs: z.number().nonnegative().nullable(),
  trailingSilenceMs: z.number().nonnegative(),
  trailingVadGapMs: z.number().nonnegative().nullable(),
  hasVad: z.boolean(),
  alignmentConfidence: z.number().min(0).max(1).nullable(),
  unalignedTrailingRatio: z.number().min(0).max(1).nullable(),
  syllableCount: z.number().int().nonnegative(),
  evaluatedAt: z.number().int().nonnegative(),
});
export type SegmentSpeechQaReport = z.infer<typeof SegmentSpeechQaReportSchema>;

export const VideoSegmentSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  segmentIndex: z.number().int().nonnegative(),
  segmentText: z.string(),
  syllableCount: z.number().int().nonnegative(),
  estimatedSpeechSec: z.number().nonnegative().optional(),
  targetDurationSec: z.number().int().min(3).max(15),
  estimatedCredits: z.number().nonnegative(),
  actualCreditsDelta: z.number().nullable().optional(),
  renderedPrompt: z.string(),
  customPromptOverride: z.string().nullable(),
  startAssetId: z.string().nullable(),
  endAssetId: z.string().nullable(),
  status: SegmentStatusSchema,
  progress: z.number().min(0).max(100),
  assignedClientId: z.string().nullable(),
  assignedEmail: z.string().nullable(),
  assignedPlatform: PlatformIdSchema.nullable(),
  assignedBrowserLabel: z.string().nullable().optional(),
  mediaId: z.string().nullable(),
  sourceUrlKey: z.string().nullable().optional(),
  videoPath: z.string().nullable(),
  actualDurationMs: z.number().nonnegative().nullable(),
  trimStartMs: z.number().nonnegative().nullable().optional(),
  trimEndMs: z.number().nonnegative().nullable().optional(),
  autoTrimSilence: z.boolean().optional(),
  detectedTrimStartMs: z.number().nonnegative().nullable().optional(),
  detectedTrimEndMs: z.number().nonnegative().nullable().optional(),
  effectiveTrimStartMs: z.number().nonnegative().nullable().optional(),
  effectiveTrimEndMs: z.number().nonnegative().nullable().optional(),
  // A prior submission may still finish remotely. Never auto-resubmit until recovered or explicitly rerun.
  awaitingClaim: z.boolean().optional(),
  qaFallback: z.object({
    videoPath: z.string().min(1),
    actualDurationMs: z.number().nonnegative(),
    targetDurationSec: z.number().int().positive(),
    estimatedCredits: z.number().nonnegative(),
    assignedClientId: z.string().nullable(),
    assignedEmail: z.string().nullable(),
    assignedPlatform: PlatformIdSchema.nullable(),
    assignedBrowserLabel: z.string().nullable().optional(),
    mediaId: z.string().nullable(),
    sourceUrlKey: z.string().nullable().optional(),
    detectedTrimStartMs: z.number().nullable().optional(),
    detectedTrimEndMs: z.number().nullable().optional(),
    trimStartMs: z.number().nullable().optional(),
    trimEndMs: z.number().nullable().optional(),
  }).nullable().optional(),
  qaRetryCount: z.number().int().nonnegative().default(0).optional(),
  speechQaStatus: SpeechQaStatusSchema.optional(),
  speechQaReport: SegmentSpeechQaReportSchema.nullable().optional(),
  failoverNote: z.string().nullable(),
  error: z.string().nullable(),
  pageRetryCount: z.number().int().nonnegative().optional(),
  audioRetryCount: z.number().int().nonnegative().optional(),
  retryCount: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type VideoSegment = z.infer<typeof VideoSegmentSchema>;

export const ProjectStatusSchema = z.enum([
  'draft',
  'ready',
  'running',
  'concatenating',
  'aligning_subtitles',
  'done',
  'partial_failed',
  'failed',
]);
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;

export const ConcatModeUsedSchema = z.enum(['copy', 'reencode']);
export type ConcatModeUsed = z.infer<typeof ConcatModeUsedSchema>;

export const VideoProjectSchema = z.object({
  id: z.string().min(1),
  orderIndex: z.number().int().nonnegative(),
  name: z.string().min(1),
  sourceType: z.enum(['manual', 'clipboard_sheets', 'local_images']),
  languageId: z.string().min(1),
  rawScript: z.string(),
  maxSyllablesPerSegment: z.number().int().min(6).max(80),
  syllablesPerSec: z.number().min(1).max(10),
  templateId: z.string().min(1),
  platform: PlatformIdSchema,
  modelId: ModelIdSchema,
  resolution: VideoResolutionSchema,
  aspectRatio: AspectRatioSchema,
  outputsPerPrompt: z.number().int().min(1).max(4),
  useEndFrames: z.boolean(),
  autoGenerateSubtitles: z.boolean(),
  autoTrimSilence: z.boolean().optional(),
  selected: z.boolean(),
  status: ProjectStatusSchema,
  estimatedTotalDurationSec: z.number().nonnegative(),
  estimatedTotalCredits: z.number().nonnegative(),
  outputDir: z.string().nullable(),
  finalVideoPath: z.string().nullable(),
  finalVideoDurationMs: z.number().nonnegative().nullable(),
  concatModeUsed: ConcatModeUsedSchema.nullable(),
  concatAnchors: z.array(ClipAnchorSchema).optional(),
  finalSrtPath: z.string().nullable(),
  finalCueCount: z.number().int().nonnegative().nullable(),
  subtitlePresetId: z.string().min(1).nullable().optional(),
  subtitleCues: z.array(SubtitleCueSchema).default([]),
  subtitleScriptLines: z.array(z.string()).default([]),
  subtitleLocked: z.boolean().default(false),
  rowHeightPx: z.number().int().min(140).max(600).optional(),
  error: z.string().nullable(),
  assets: z.array(MediaAssetSchema),
  segments: z.array(VideoSegmentSchema),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type VideoProject = z.infer<typeof VideoProjectSchema>;

export const VideoProjectPatchSchema = z.object({
  name: z.string().min(1).optional(),
  languageId: z.string().min(1).optional(),
  rawScript: z.string().optional(),
  maxSyllablesPerSegment: z.number().int().min(6).max(80).optional(),
  syllablesPerSec: z.number().min(1).max(10).optional(),
  templateId: z.string().min(1).optional(),
  platform: PlatformIdSchema.optional(),
  modelId: ModelIdSchema.optional(),
  resolution: VideoResolutionSchema.optional(),
  aspectRatio: AspectRatioSchema.optional(),
  outputsPerPrompt: z.number().int().min(1).max(4).optional(),
  useEndFrames: z.boolean().optional(),
  autoGenerateSubtitles: z.boolean().optional(),
  autoTrimSilence: z.boolean().optional(),
  selected: z.boolean().optional(),
  outputDir: z.string().nullable().optional(),
  subtitlePresetId: z.string().min(1).nullable().optional(),
  subtitleCues: z.array(SubtitleCueSchema).optional(),
  subtitleScriptLines: z.array(z.string()).optional(),
  subtitleLocked: z.boolean().optional(),
  rowHeightPx: z.number().int().min(140).max(600).optional(),
});
export type VideoProjectPatch = z.infer<typeof VideoProjectPatchSchema>;

export const VideoSegmentPatchSchema = z.object({
  segmentText: z.string().optional(),
  customPromptOverride: z.string().nullable().optional(),
  startAssetId: z.string().nullable().optional(),
  endAssetId: z.string().nullable().optional(),
  targetDurationSec: z.number().int().min(3).max(15).optional(),
  trimStartMs: z.number().nonnegative().nullable().optional(),
  trimEndMs: z.number().nonnegative().nullable().optional(),
  autoTrimSilence: z.boolean().optional(),
});
export type VideoSegmentPatch = z.infer<typeof VideoSegmentPatchSchema>;

// ============================================================================
// 3. Multi-Browser Worker Pool & Credit Ledger Types
// ============================================================================

export const WorkerVisualStateSchema = z.enum([
  'idle',
  'busy',
  'depleted_silent',
  'cooldown',
  'offline',
]);
export type WorkerVisualState = z.infer<typeof WorkerVisualStateSchema>;

export const BrowserServiceStatusSchema = z.enum([
  'idle',
  'starting',
  'ready',
  'error',
]);
export type BrowserServiceStatus = z.infer<typeof BrowserServiceStatusSchema>;

export const BrowserServiceErrorCodeSchema = z.enum([
  'BROWSER_OFFLINE',
  'CAPABILITY_MISSING',
  'LOGIN_REQUIRED',
  'VERIFICATION_REQUIRED',
  'QUOTA_FULL',
  'ACCESS_DENIED',
  'RATE_LIMITED',
  'TAB_CLOSED',
  'WORKER_TIMEOUT',
  'TRANSPORT_ERROR',
  'BUSINESS_ERROR',
  'UNVERIFIED',
]);
export type BrowserServiceErrorCode = z.infer<typeof BrowserServiceErrorCodeSchema>;

export const FlowProbedModelInfoSchema = z.object({
  id: FlowModelIdSchema.nullable(),
  label: z.string().min(1),
  available: z.boolean(),
  creditCost: z.number().nonnegative().nullable(),
  creditCostText: z.string().nullable().optional(),
  supportedDurations: z.array(z.number().int().min(3).max(15)).optional(),
  hasDurationControl: z.boolean().optional(),
  isSelected: z.boolean().optional(),
  isUnlimited: z.boolean().optional(),
});
export type FlowProbedModelInfo = z.infer<typeof FlowProbedModelInfoSchema>;

export const BrowserServiceStateSchema = z.object({
  serviceId: PlatformIdSchema,
  enabled: z.boolean(),
  status: BrowserServiceStatusSchema,
  tabId: z.number().int().nullable(),
  ownedTab: z.boolean(),
  url: z.string(),
  email: z.string().nullable(),
  creditsBalance: z.number().nonnegative().nullable(),
  errorCode: BrowserServiceErrorCodeSchema.nullable(),
  message: z.string().nullable(),
  planTier: FlowPlanTierSchema.default('unknown'),
  activeModelId: FlowModelIdSchema.nullable().default(null),
  activeModelLabel: z.string().nullable().default(null),
  activeModelCost: z.number().nonnegative().nullable().default(null),
  hasDurationControl: z.boolean().nullable().optional(),
  activeDurationSec: z.number().int().min(3).max(15).nullable().optional(),
  activeResolution: VideoResolutionSchema.nullable().optional(),
  probedModels: z.array(FlowProbedModelInfoSchema).default([]),
  cooldownUntil: z.number().int().nonnegative().nullable().optional(),
  cooldownReason: z.string().nullable().optional(),
  updatedAt: z.number().int().nonnegative(),
});
export type BrowserServiceState = z.infer<typeof BrowserServiceStateSchema>;

export const BrowserServicesMapSchema = z.object({
  flow: BrowserServiceStateSchema,
  vids: BrowserServiceStateSchema,
});
export type BrowserServicesMap = z.infer<typeof BrowserServicesMapSchema>;

export function createIdleBrowserServiceState(
  serviceId: z.infer<typeof PlatformIdSchema>,
  enabled = false,
): BrowserServiceState {
  return {
    serviceId,
    enabled,
    status: 'idle',
    tabId: null,
    ownedTab: false,
    url: '',
    email: null,
    creditsBalance: null,
    errorCode: null,
    message: null,
    planTier: 'unknown',
    activeModelId: null,
    activeModelLabel: null,
    activeModelCost: null,
    hasDurationControl: null,
    activeDurationSec: null,
    activeResolution: null,
    probedModels: [],
    cooldownUntil: null,
    cooldownReason: null,
    updatedAt: 0,
  };
}

export function createDefaultBrowserServices(): BrowserServicesMap {
  return {
    flow: createIdleBrowserServiceState('flow', false),
    vids: createIdleBrowserServiceState('vids', false),
  };
}

export const BrowserWorkerStateSchema = z.object({
  clientId: z.string().min(1),
  displayName: z.string(),
  browserProfileName: z.string().default(''),
  alias: z.string(),
  email: z.string().min(1),
  pageMode: PlatformIdSchema,
  pageUrl: z.string(),
  tabId: z.number().int().nullable(),
  online: z.boolean(),
  supportsTabWorkers: z.boolean(),
  supportsAutoReload: z.boolean().default(false),
  extensionId: z.string().default(''),
  extensionVersion: z.string().default(''),
  extensionBuildHash: z.string().default(''),
  extensionOutdated: z.boolean().default(false),
  connectedAt: z.number().int().nonnegative(),
  lastHeartbeatAt: z.number().int().nonnegative(),
  visualState: WorkerVisualStateSchema,
  creditsBalance: z.number().nonnegative().nullable(),
  creditsReserved: z.number().nonnegative(),
  activeSegmentId: z.string().nullable(),
  activeProjectName: z.string().nullable(),
  activeSegmentLabel: z.string().nullable(),
  activeStage: SegmentStatusSchema.nullable().optional(),
  activeProgress: z.number().min(0).max(100),
  cooldownUntil: z.number().int().nonnegative().nullable(),
  cooldownReason: z.string().nullable(),
  recentFailures: z.number().int().nonnegative(),
  uploadedAssetHashes: z.array(z.string()),
  flowModelLock: FlowModelIdSchema.nullable().optional(),
  services: BrowserServicesMapSchema,
});
export type BrowserWorkerState = z.infer<typeof BrowserWorkerStateSchema>;

export const CreditCalibrationSuggestionSchema = z.object({
  modelId: ModelIdSchema,
  resolution: VideoResolutionSchema,
  durationSec: z.number().int().positive(),
  configuredCost: z.number().nonnegative(),
  observedCost: z.number().nonnegative(),
  sampleCount: z.number().int().positive(),
});
export type CreditCalibrationSuggestion = z.infer<typeof CreditCalibrationSuggestionSchema>;

// ============================================================================
// 4. Unified Component Center & Studio Settings (Official Sources ONLY)
// ============================================================================

export const ComponentItemStatusSchema = z.object({
  ready: z.boolean(),
  exists: z.boolean(),
  verified: z.boolean(),
  reusedLocal: z.boolean(),
  path: z.string().nullable(),
  sizeBytes: z.number().nonnegative(),
  version: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
});
export type ComponentItemStatus = z.infer<typeof ComponentItemStatusSchema>;

export const ComponentCenterStatusSchema = z.object({
  allReady: z.boolean(),
  modelsDir: z.string(),
  runtimeDir: z.string(),
  ffmpeg: ComponentItemStatusSchema,
  ffprobe: ComponentItemStatusSchema,
  mmsFa: ComponentItemStatusSchema.extend({
    vocabExists: z.boolean(),
    vocabPath: z.string().nullable(),
  }),
  sileroVad: ComponentItemStatusSchema,
  downloading: z.boolean(),
  downloadingLabel: z.string().nullable(),
  downloadProgress: z.number().min(0).max(100),
  activeExecutionProvider: ExecutionProviderSchema.optional(),
  executionFallbackReason: z.string().nullable().optional(),
  error: z.string().nullable(),
});
export type ComponentCenterStatus = z.infer<typeof ComponentCenterStatusSchema>;

export const ClipboardColumnMappingSchema = z.object({
  nameCol: z.number().int().min(-1).max(30),
  scriptCol: z.number().int().min(0).max(30),
  imageCol: z.number().int().min(-1).max(30),
  hasHeaderRow: z.boolean(),
});
export type ClipboardColumnMapping = z.infer<typeof ClipboardColumnMappingSchema>;

export const ConcatStrategySchema = z.enum(['smart_dual', 'always_reencode']);
export type ConcatStrategy = z.infer<typeof ConcatStrategySchema>;

export const SilenceTrimSettingsSchema = z.object({
  enabledOnConcat: z.boolean().default(true),
  thresholdDb: z.number().min(-60).max(-10).default(-34),
  headPadMs: z.number().int().min(0).max(1000).default(120),
  tailPadMs: z.number().int().min(0).max(1000).default(150),
  minTrimSilenceMs: z.number().int().min(50).max(3000).default(250),
});
export type SilenceTrimSettings = z.infer<typeof SilenceTrimSettingsSchema>;

export const SilenceTrimSettingsPatchSchema = z.object({
  enabledOnConcat: z.boolean().optional(),
  thresholdDb: z.number().min(-60).max(-10).optional(),
  headPadMs: z.number().int().min(0).max(1000).optional(),
  tailPadMs: z.number().int().min(0).max(1000).optional(),
  minTrimSilenceMs: z.number().int().min(50).max(3000).optional(),
});
export type SilenceTrimSettingsPatch = z.infer<typeof SilenceTrimSettingsPatchSchema>;

export const DEFAULT_SILENCE_TRIM_SETTINGS: SilenceTrimSettings = {
  enabledOnConcat: true,
  thresholdDb: -34,
  headPadMs: 120,
  tailPadMs: 150,
  minTrimSilenceMs: 250,
};

export const SpeechQaSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  maxQaRetries: z.number().int().min(0).max(3).transform(n => Math.min(1, n)).default(1),
  minSpeechCoverageRatio: z.number().min(0.1).max(1.5).default(0.58),
  eofCutoffGapMs: z.number().int().min(0).max(2000).default(120),
  minMmsConfidence: z.number().min(0).max(1).default(0.55),
  autoUseMmsVerify: z.boolean().default(true),
});
export type SpeechQaSettings = z.infer<typeof SpeechQaSettingsSchema>;

export const SpeechQaSettingsPatchSchema = z.object({
  enabled: z.boolean().optional(),
  maxQaRetries: z.number().int().min(0).max(3).transform(n => Math.min(1, n)).optional(),
  minSpeechCoverageRatio: z.number().min(0.1).max(1.5).optional(),
  eofCutoffGapMs: z.number().int().min(0).max(2000).optional(),
  minMmsConfidence: z.number().min(0).max(1).optional(),
  autoUseMmsVerify: z.boolean().optional(),
});
export type SpeechQaSettingsPatch = z.infer<typeof SpeechQaSettingsPatchSchema>;

export const DEFAULT_SPEECH_QA_SETTINGS: SpeechQaSettings = {
  enabled: true,
  maxQaRetries: 1,
  minSpeechCoverageRatio: 0.58,
  eofCutoffGapMs: 120,
  minMmsConfidence: 0.55,
  autoUseMmsVerify: true,
};

export const SubtitleCleanerPresetSchema = z.object({
  cleanBlankAndTimestamps: z.boolean(),
  fixLegacyEncoding: z.boolean(),
  emojiMode: z.enum(['keep', 'strip']),
  autoSplit: z.boolean(),
  maxUnitsPerLine: z.number().int().min(4).max(40),
  preferPunctuationBreaks: z.boolean(),
});
export type SubtitleCleanerPreset = z.infer<typeof SubtitleCleanerPresetSchema>;

export const SubtitleAlignmentPresetSchema = z.object({
  onsetBacktrackMs: z.number().int().min(0).max(500),
  tailHoldMs: z.number().int().min(0).max(2000),
  minGapMs: z.number().int().min(0).max(500),
  bridgeGapMs: z.number().int().min(0).max(3000),
  ignoreParenthesizedNotes: z.boolean(),
  maxUnitsPerSecQa: z.number().min(2).max(30),
});
export type SubtitleAlignmentPreset = z.infer<typeof SubtitleAlignmentPresetSchema>;

export const SubtitleSegmentSplitDefaultsSchema = z.object({
  maxUnitsPerSegment: z.number().int().min(6).max(80),
  unitsPerSec: z.number().min(1).max(12),
});
export type SubtitleSegmentSplitDefaults = z.infer<
  typeof SubtitleSegmentSplitDefaultsSchema
>;

export const SubtitleLanguagePresetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  languageId: z.string().min(1),
  isDefault: z.boolean(),
  updatedAt: z.number().int().nonnegative(),
  cleaner: SubtitleCleanerPresetSchema,
  alignment: SubtitleAlignmentPresetSchema,
  pronunciationDict: z.array(PronunciationEntrySchema),
  segmentSplitDefaults: SubtitleSegmentSplitDefaultsSchema,
});
export type SubtitleLanguagePreset = z.infer<typeof SubtitleLanguagePresetSchema>;

export const DEFAULT_PRONUNCIATION_DICT: PronunciationEntry[] = [
  { id: 'dict-facebook', pattern: 'Facebook', replacement: 'ဖေ့စ်ဘွတ်ခ်', enabled: true, isRegex: false, caseSensitive: false, notes: 'Social platform' },
  { id: 'dict-live', pattern: 'Live', replacement: 'လိုက်ဖ်', enabled: true, isRegex: false, caseSensitive: false, notes: 'Livestream' },
  { id: 'dict-youtube', pattern: 'YouTube', replacement: 'ယူကျု့', enabled: true, isRegex: false, caseSensitive: false, notes: 'Video platform' },
  { id: 'dict-vip', pattern: 'VIP', replacement: 'ဗွီအိုင်ပီ', enabled: true, isRegex: false, caseSensitive: false, notes: 'Abbreviation' },
  { id: 'dict-ok', pattern: 'OK', replacement: 'အိုကေ', enabled: true, isRegex: false, caseSensitive: false, notes: 'Loanword' },
  { id: 'dict-online', pattern: 'Online', replacement: 'အွန်လိုင်း', enabled: true, isRegex: false, caseSensitive: false, notes: 'Loanword' },
  { id: 'dict-admin', pattern: 'Admin', replacement: 'အက်ဒ်မင်', enabled: true, isRegex: false, caseSensitive: false, notes: 'Role' },
];

export const DEFAULT_SUBTITLE_PRESETS: ReadonlyArray<SubtitleLanguagePreset> = [
  {
    id: 'preset_my_speech',
    name: '缅甸语 · 口语演讲 (14音节)',
    languageId: 'my',
    isDefault: true,
    updatedAt: 0,
    cleaner: {
      cleanBlankAndTimestamps: true,
      fixLegacyEncoding: true,
      emojiMode: 'keep',
      autoSplit: true,
      maxUnitsPerLine: 14,
      preferPunctuationBreaks: true,
    },
    alignment: {
      onsetBacktrackMs: DEFAULT_ALIGNMENT_SETTINGS.onsetBacktrackMs,
      tailHoldMs: DEFAULT_ALIGNMENT_SETTINGS.tailHoldMs,
      minGapMs: DEFAULT_ALIGNMENT_SETTINGS.minGapMs,
      bridgeGapMs: DEFAULT_ALIGNMENT_SETTINGS.bridgeGapMs,
      ignoreParenthesizedNotes: DEFAULT_ALIGNMENT_SETTINGS.ignoreParenthesizedNotes,
      maxUnitsPerSecQa: 13,
    },
    pronunciationDict: DEFAULT_PRONUNCIATION_DICT.map((d) => ({ ...d })),
    segmentSplitDefaults: { maxUnitsPerSegment: 40, unitsPerSec: 4.5 },
  },
  {
    id: 'preset_my_short',
    name: '缅甸语 · 快节奏短视频 (10音节)',
    languageId: 'my',
    isDefault: false,
    updatedAt: 0,
    cleaner: {
      cleanBlankAndTimestamps: true,
      fixLegacyEncoding: true,
      emojiMode: 'keep',
      autoSplit: true,
      maxUnitsPerLine: 10,
      preferPunctuationBreaks: true,
    },
    alignment: {
      onsetBacktrackMs: DEFAULT_ALIGNMENT_SETTINGS.onsetBacktrackMs,
      tailHoldMs: DEFAULT_ALIGNMENT_SETTINGS.tailHoldMs,
      minGapMs: DEFAULT_ALIGNMENT_SETTINGS.minGapMs,
      bridgeGapMs: DEFAULT_ALIGNMENT_SETTINGS.bridgeGapMs,
      ignoreParenthesizedNotes: DEFAULT_ALIGNMENT_SETTINGS.ignoreParenthesizedNotes,
      maxUnitsPerSecQa: 13,
    },
    pronunciationDict: DEFAULT_PRONUNCIATION_DICT.map((d) => ({ ...d })),
    segmentSplitDefaults: { maxUnitsPerSegment: 30, unitsPerSec: 4.5 },
  },
  {
    id: 'preset_my_literary',
    name: '缅甸语 · 文学朗读 (18音节)',
    languageId: 'my',
    isDefault: false,
    updatedAt: 0,
    cleaner: {
      cleanBlankAndTimestamps: true,
      fixLegacyEncoding: true,
      emojiMode: 'keep',
      autoSplit: true,
      maxUnitsPerLine: 18,
      preferPunctuationBreaks: true,
    },
    alignment: {
      onsetBacktrackMs: DEFAULT_ALIGNMENT_SETTINGS.onsetBacktrackMs,
      tailHoldMs: DEFAULT_ALIGNMENT_SETTINGS.tailHoldMs,
      minGapMs: DEFAULT_ALIGNMENT_SETTINGS.minGapMs,
      bridgeGapMs: DEFAULT_ALIGNMENT_SETTINGS.bridgeGapMs,
      ignoreParenthesizedNotes: DEFAULT_ALIGNMENT_SETTINGS.ignoreParenthesizedNotes,
      maxUnitsPerSecQa: 13,
    },
    pronunciationDict: DEFAULT_PRONUNCIATION_DICT.map((d) => ({ ...d })),
    segmentSplitDefaults: { maxUnitsPerSegment: 44, unitsPerSec: 4.2 },
  },
  {
    id: 'preset_en_general',
    name: '英语 · 通用字幕 (8词)',
    languageId: 'en',
    isDefault: false,
    updatedAt: 0,
    cleaner: {
      cleanBlankAndTimestamps: true,
      fixLegacyEncoding: false,
      emojiMode: 'keep',
      autoSplit: true,
      maxUnitsPerLine: 8,
      preferPunctuationBreaks: true,
    },
    alignment: {
      onsetBacktrackMs: DEFAULT_ALIGNMENT_SETTINGS.onsetBacktrackMs,
      tailHoldMs: DEFAULT_ALIGNMENT_SETTINGS.tailHoldMs,
      minGapMs: DEFAULT_ALIGNMENT_SETTINGS.minGapMs,
      bridgeGapMs: DEFAULT_ALIGNMENT_SETTINGS.bridgeGapMs,
      ignoreParenthesizedNotes: DEFAULT_ALIGNMENT_SETTINGS.ignoreParenthesizedNotes,
      maxUnitsPerSecQa: 6,
    },
    pronunciationDict: [],
    segmentSplitDefaults: { maxUnitsPerSegment: 18, unitsPerSec: 2.6 },
  },
  {
    id: 'preset_es_general',
    name: '西班牙语 · 通用字幕 (8词)',
    languageId: 'es',
    isDefault: false,
    updatedAt: 0,
    cleaner: {
      cleanBlankAndTimestamps: true,
      fixLegacyEncoding: false,
      emojiMode: 'keep',
      autoSplit: true,
      maxUnitsPerLine: 8,
      preferPunctuationBreaks: true,
    },
    alignment: {
      onsetBacktrackMs: DEFAULT_ALIGNMENT_SETTINGS.onsetBacktrackMs,
      tailHoldMs: DEFAULT_ALIGNMENT_SETTINGS.tailHoldMs,
      minGapMs: DEFAULT_ALIGNMENT_SETTINGS.minGapMs,
      bridgeGapMs: DEFAULT_ALIGNMENT_SETTINGS.bridgeGapMs,
      ignoreParenthesizedNotes: DEFAULT_ALIGNMENT_SETTINGS.ignoreParenthesizedNotes,
      maxUnitsPerSecQa: 7,
    },
    pronunciationDict: [],
    segmentSplitDefaults: { maxUnitsPerSegment: 18, unitsPerSec: 3.0 },
  },
];

function cloneSubtitleLanguagePreset(preset: SubtitleLanguagePreset): SubtitleLanguagePreset {
  return {
    ...preset,
    cleaner: { ...preset.cleaner },
    alignment: { ...preset.alignment },
    pronunciationDict: preset.pronunciationDict.map((d) => ({ ...d })),
    segmentSplitDefaults: { ...preset.segmentSplitDefaults },
  };
}

export const StudioSettingsSchema = z.object({
  settingsVersion: z.number().int().positive(),
  defaultLanguageId: z.string().min(1),
  defaultSubtitlePresetId: z.string().min(1).default('preset_my_speech'),
  subtitlePresets: z
    .array(SubtitleLanguagePresetSchema)
    .default(() => DEFAULT_SUBTITLE_PRESETS.map(cloneSubtitleLanguagePreset)),
  defaultPlatform: PlatformIdSchema,
  defaultModelId: ModelIdSchema,
  flowPrimaryModelId: FlowModelIdSchema.default('omni_1_2_flash'),
  flowFallbackModelId: FlowModelIdSchema.nullable().default('veo_3_1_lite'),
  ultraLockUnlimitedFlowModel: z.boolean().default(false),
  defaultResolution: VideoResolutionSchema,
  defaultAspectRatio: AspectRatioSchema,
  defaultOutputDir: z.string(),
  bridgePort: z.number().int().min(1024).max(65535),
  closeTempTabsOnFinish: z.boolean(),
  allowVidsOverflowToFlow: z.boolean(),
  maxConcurrentPerBrowser: z.number().int().min(1).max(4),
  flowManualSubmit: z.boolean().default(false),
  flowRestSeconds: z.number().int().min(0).max(300).default(0),
  cooldownMinutesOnLimit: z.number().int().min(1).max(180),
  concatStrategy: ConcatStrategySchema,
  silenceTrim: SilenceTrimSettingsSchema.default(DEFAULT_SILENCE_TRIM_SETTINGS),
  speechQa: SpeechQaSettingsSchema.default(DEFAULT_SPEECH_QA_SETTINGS),
  promptImmediateSpeechEnabled: z.boolean().default(true).optional(),
  cleanTempFilesOnExit: z.boolean(),
  clipboardMapping: ClipboardColumnMappingSchema,
  modelSpecs: z.array(PlatformModelSpecSchema),
  templates: z.array(PromptTemplateSchema),
  alignment: AlignmentSettingsSchema,
  export: ExportSettingsSchema,
  pronunciationDict: z.array(PronunciationEntrySchema),
  customModelsDir: z.string().nullable(),
  customFfmpegDir: z.string().nullable(),
});
export type StudioSettings = z.infer<typeof StudioSettingsSchema>;

export const StudioSettingsPatchSchema = z.object({
  defaultLanguageId: z.string().min(1).optional(),
  defaultSubtitlePresetId: z.string().min(1).optional(),
  subtitlePresets: z.array(SubtitleLanguagePresetSchema).optional(),
  defaultPlatform: PlatformIdSchema.optional(),
  defaultModelId: ModelIdSchema.optional(),
  flowPrimaryModelId: FlowModelIdSchema.optional(),
  flowFallbackModelId: FlowModelIdSchema.nullable().optional(),
  ultraLockUnlimitedFlowModel: z.boolean().optional(),
  defaultResolution: VideoResolutionSchema.optional(),
  defaultAspectRatio: AspectRatioSchema.optional(),
  defaultOutputDir: z.string().optional(),
  bridgePort: z.number().int().min(1024).max(65535).optional(),
  closeTempTabsOnFinish: z.boolean().optional(),
  allowVidsOverflowToFlow: z.boolean().optional(),
  maxConcurrentPerBrowser: z.number().int().min(1).max(4).optional(),
  flowManualSubmit: z.boolean().optional(),
  flowRestSeconds: z.number().int().min(0).max(300).optional(),
  cooldownMinutesOnLimit: z.number().int().min(1).max(180).optional(),
  concatStrategy: ConcatStrategySchema.optional(),
  silenceTrim: SilenceTrimSettingsPatchSchema.optional(),
  speechQa: SpeechQaSettingsPatchSchema.optional(),
  promptImmediateSpeechEnabled: z.boolean().optional(),
  cleanTempFilesOnExit: z.boolean().optional(),
  clipboardMapping: ClipboardColumnMappingSchema.optional(),
  modelSpecs: z.array(PlatformModelSpecSchema).optional(),
  templates: z.array(PromptTemplateSchema).optional(),
  alignment: AlignmentSettingsPatchSchema.optional(),
  export: ExportSettingsPatchSchema.optional(),
  pronunciationDict: z.array(PronunciationEntrySchema).optional(),
  customModelsDir: z.string().nullable().optional(),
  customFfmpegDir: z.string().nullable().optional(),
});
export type StudioSettingsPatch = z.infer<typeof StudioSettingsPatchSchema>;

export const DEFAULT_STUDIO_SETTINGS: StudioSettings = {
  settingsVersion: 4,
  defaultLanguageId: 'my',
  defaultSubtitlePresetId: 'preset_my_speech',
  subtitlePresets: DEFAULT_SUBTITLE_PRESETS.map(cloneSubtitleLanguagePreset),
  defaultPlatform: 'flow',
  defaultModelId: 'omni_1_2_flash',
  flowPrimaryModelId: 'omni_1_2_flash',
  flowFallbackModelId: 'veo_3_1_lite',
  ultraLockUnlimitedFlowModel: false,
  defaultResolution: '720p',
  defaultAspectRatio: '9:16',
  defaultOutputDir: '',
  bridgePort: 18788,
  closeTempTabsOnFinish: true,
  allowVidsOverflowToFlow: true,
  maxConcurrentPerBrowser: 1,
  flowManualSubmit: false,
  flowRestSeconds: 0,
  cooldownMinutesOnLimit: 15,
  concatStrategy: 'smart_dual',
  silenceTrim: { ...DEFAULT_SILENCE_TRIM_SETTINGS },
  speechQa: { ...DEFAULT_SPEECH_QA_SETTINGS },
  promptImmediateSpeechEnabled: true,
  cleanTempFilesOnExit: true,
  clipboardMapping: {
    nameCol: 0,
    scriptCol: 1,
    imageCol: 2,
    hasHeaderRow: false,
  },
  modelSpecs: DEFAULT_PLATFORM_MODEL_SPECS.map((m) => ({
    ...m,
    supportedDurations: [...m.supportedDurations],
    supportsResolution: [...m.supportsResolution],
    creditCostByResolution: {
      '720p': { ...m.creditCostByResolution['720p'] },
      '1080p': { ...m.creditCostByResolution['1080p'] },
    },
    ...(m.ultraCreditCostByResolution
      ? {
          ultraCreditCostByResolution: {
            '720p': { ...m.ultraCreditCostByResolution['720p'] },
            '1080p': { ...m.ultraCreditCostByResolution['1080p'] },
          },
        }
      : {}),
  })),
  templates: DEFAULT_PROMPT_TEMPLATES.map((t) => ({ ...t })),
  alignment: { ...DEFAULT_ALIGNMENT_SETTINGS },
  export: { ...DEFAULT_EXPORT_SETTINGS },
  pronunciationDict: DEFAULT_PRONUNCIATION_DICT.map((d) => ({ ...d })),
  customModelsDir: null,
  customFfmpegDir: null,
};

// ============================================================================
// 5. One-Click Batch Workflow Types (R4)
// ============================================================================

export const BatchWorkflowPhaseSchema = z.enum([
  'idle',
  'generating',
  'qa_retrying',
  'concatenating',
  'aligning_subtitles',
  'exporting',
  'completed',
  'completed_with_warnings',
  'failed',
  'stopped',
]);
export type BatchWorkflowPhase = z.infer<typeof BatchWorkflowPhaseSchema>;

export const BatchWorkflowProjectOutcomeSchema = z.object({
  projectId: z.string().min(1),
  projectName: z.string(),
  status: z.enum(['pending', 'running', 'completed', 'needs_check', 'failed', 'skipped']),
  readySegments: z.number().int().nonnegative(),
  totalSegments: z.number().int().nonnegative(),
  qaRetriedSegments: z.number().int().nonnegative(),
  qaFailedSegments: z.number().int().nonnegative(),
  finalVideoPath: z.string().nullable(),
  srtPath: z.string().nullable(),
  message: z.string().nullable(),
});
export type BatchWorkflowProjectOutcome = z.infer<typeof BatchWorkflowProjectOutcomeSchema>;

export const BatchWorkflowStatusSchema = z.object({
  active: z.boolean(),
  runId: z.string().nullable(),
  phase: BatchWorkflowPhaseSchema,
  startedAt: z.number().int().nonnegative().nullable(),
  updatedAt: z.number().int().nonnegative(),
  finishedAt: z.number().int().nonnegative().nullable(),
  targetProjectIds: z.array(z.string()),
  currentStepLabel: z.string(),
  totalProjects: z.number().int().nonnegative(),
  completedProjects: z.number().int().nonnegative(),
  warningProjects: z.number().int().nonnegative(),
  failedProjects: z.number().int().nonnegative(),
  outcomes: z.array(BatchWorkflowProjectOutcomeSchema),
  lastError: z.string().nullable(),
});
export type BatchWorkflowStatus = z.infer<typeof BatchWorkflowStatusSchema>;

export const BatchStartRequestSchema = z.object({
  projectIds: z.array(z.string().min(1)).optional(),
  autoTrimSilence: z.boolean().default(true),
  autoConcat: z.boolean().default(true),
  autoAlignSubtitles: z.boolean().default(true),
  autoExportSrt: z.boolean().default(true),
});
export type BatchStartRequest = z.input<typeof BatchStartRequestSchema>;
export type ResolvedBatchStartRequest = z.infer<typeof BatchStartRequestSchema>;

export function createIdleBatchWorkflowStatus(now = 0): BatchWorkflowStatus {
  return {
    active: false,
    runId: null,
    phase: 'idle',
    startedAt: null,
    updatedAt: now,
    finishedAt: null,
    targetProjectIds: [],
    currentStepLabel: '',
    totalProjects: 0,
    completedProjects: 0,
    warningProjects: 0,
    failedProjects: 0,
    outcomes: [],
    lastError: null,
  };
}
