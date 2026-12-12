export const SUPPORTED_PROMPT_PLACEHOLDERS = [
  'segment_text',
  'text',
  'spanish_text',
  'camera_motion',
  'segment_index',
  'segment_number',
  'segment_total',
  'duration_sec',
  'project_name',
  'language_name',
  'prev_segment_text',
  'next_segment_text',
] as const;

export const DEFAULT_CAMERA_MOTION_TEXT =
  '带镜头运动，镜头多角度多景别，但运动幅度不要太大, 真实摄影机拍摄';

export type PromptPlaceholderKey = (typeof SUPPORTED_PROMPT_PLACEHOLDERS)[number];

export interface PromptRenderContext {
  segmentText: string;
  segmentIndex: number;
  segmentTotal: number;
  durationSec: number;
  projectName?: string;
  languageName?: string;
  prevSegmentText?: string;
  nextSegmentText?: string;
  cameraMotion?: string;
}

export const IMMEDIATE_SPEECH_CUE_ZH =
  '说话人从0秒立即开口清晰朗读台词，开头不要停顿或静音前奏。';
export const IMMEDIATE_SPEECH_CUE_EN =
  'Begin speaking immediately at 0.0s with no initial pause; deliver the full line cleanly.';
export const QA_RETRY_PACING_CUE_ZH =
  '请保持平稳自然的语速，完整清晰地读完每一个音节，切勿吞字或提前截断。';
export const QA_RETRY_PACING_CUE_EN =
  'Maintain a steady natural pace and complete every syllable cleanly without cutting off early.';

const IMMEDIATE_SPEECH_CUE_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|[^\d.])0(?:\.0+)?\s*(?:s|sec|seconds|秒)/i,
  /立即开口|不要停顿|无静音前奏|无停顿|不要静音/,
  /no\s+initial\s+pause|begin\s+speaking\s+immediately|speak\s+immediately|start\s+speaking\s+immediately|without\s+(?:an?\s+)?initial\s+pause/i,
];

const QA_RETRY_PACING_PATTERNS: ReadonlyArray<RegExp> = [
  /切勿吞字|提前截断|完整清晰地读完每一个音节/,
  /complete\s+every\s+syllable\s+cleanly|without\s+cutting\s+off\s+early/i,
];

export function hasImmediateSpeechCue(text: string): boolean {
  const source = String(text ?? '');
  if (!source.trim()) return false;
  return IMMEDIATE_SPEECH_CUE_PATTERNS.some((re) => re.test(source));
}

function hasQaRetryPacingCue(text: string): boolean {
  const source = String(text ?? '');
  if (!source.trim()) return false;
  return QA_RETRY_PACING_PATTERNS.some((re) => re.test(source));
}

function isCjkTemplate(text: string): boolean {
  return /[\u4E00-\u9FFF]/.test(text);
}

export interface ResolveSegmentPromptInput {
  templateBody: string;
  customPromptOverride?: string | null;
  context: PromptRenderContext;
  /** Opt-in leading-silence mitigation cue (defaults to `false` for pure-helper backwards compatibility). */
  immediateSpeechEnabled?: boolean;
  /** Append concise pacing/completeness reinforcement during automatic speech QA retries. */
  qaRetryPacingCue?: boolean;
}

// Single-pass regex matching both `{{placeholder}}` (used in default templates) and `{placeholder}`.
// Because String.prototype.replace scans the original template once, substituted values
// containing `{...}` or `{{...}}` are NEVER re-interpolated.
const PLACEHOLDER_RE = new RegExp(
  `\\{\\{(${SUPPORTED_PROMPT_PLACEHOLDERS.join('|')})\\}\\}|\\{(${SUPPORTED_PROMPT_PLACEHOLDERS.join('|')})\\}`,
  'g',
);

function buildReplacementTable(
  context: PromptRenderContext,
): Readonly<Record<PromptPlaceholderKey, string>> {
  const safeIndex = Math.max(0, Math.floor(context.segmentIndex));
  const safeTotal = Math.max(0, Math.floor(context.segmentTotal));
  const safeDuration = Math.max(0, Math.round(context.durationSec));
  return {
    segment_text: String(context.segmentText ?? ''),
    text: String(context.segmentText ?? ''),
    spanish_text: String(context.segmentText ?? ''),
    camera_motion: String(context.cameraMotion ?? DEFAULT_CAMERA_MOTION_TEXT),
    segment_index: String(safeIndex),
    segment_number: String(safeIndex + 1),
    segment_total: String(safeTotal),
    duration_sec: String(safeDuration),
    project_name: String(context.projectName ?? ''),
    language_name: String(context.languageName ?? ''),
    prev_segment_text: String(context.prevSegmentText ?? ''),
    next_segment_text: String(context.nextSegmentText ?? ''),
  };
}

/**
 * Render a prompt template using safe single-pass placeholder replacement.
 * User script text containing placeholder-like tokens (e.g. `{project_name}`) is never re-interpolated.
 */
export function renderPromptTemplate(
  templateBody: string,
  context: PromptRenderContext,
): string {
  const template = String(templateBody ?? '');
  if (!template) return '';
  const values = buildReplacementTable(context);

  return template.replace(
    PLACEHOLDER_RE,
    (fullMatch: string, doubleKey: string | undefined, singleKey: string | undefined) => {
      const key = (doubleKey ?? singleKey) as PromptPlaceholderKey | undefined;
      if (!key) return fullMatch;
      return values[key];
    },
  );
}

/**
 * Resolve final prompt for a segment: preserves `customPromptOverride` verbatim when non-null
 * and non-empty; otherwise renders `templateBody` safely with `context`, optionally appending
 * concise language-matched immediate-speech or QA-retry pacing cues.
 */
export function resolveSegmentPrompt(input: ResolveSegmentPromptInput): string {
  const override = input.customPromptOverride;
  if (typeof override === 'string' && override.trim().length > 0) {
    return override;
  }
  let rendered = renderPromptTemplate(input.templateBody, input.context);
  const useCjk = isCjkTemplate(input.templateBody) || isCjkTemplate(rendered);

  if (input.immediateSpeechEnabled === true && rendered.trim().length > 0 && !hasImmediateSpeechCue(rendered)) {
    const cue = useCjk ? IMMEDIATE_SPEECH_CUE_ZH : IMMEDIATE_SPEECH_CUE_EN;
    const sep = /\s$/.test(rendered) ? '' : ' ';
    rendered = `${rendered}${sep}${cue}`;
  }

  if (input.qaRetryPacingCue === true && rendered.trim().length > 0 && !hasQaRetryPacingCue(rendered)) {
    const retryCue = useCjk ? QA_RETRY_PACING_CUE_ZH : QA_RETRY_PACING_CUE_EN;
    const sep = /\s$/.test(rendered) ? '' : ' ';
    rendered = `${rendered}${sep}${retryCue}`;
  }

  return rendered;
}

/**
 * List unique supported placeholder keys referenced in a template body.
 */
export function extractPromptPlaceholders(
  templateBody: string,
): PromptPlaceholderKey[] {
  const seen = new Set<PromptPlaceholderKey>();
  const out: PromptPlaceholderKey[] = [];
  const re = new RegExp(PLACEHOLDER_RE.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = re.exec(String(templateBody ?? ''))) !== null) {
    const key = (match[1] ?? match[2]) as PromptPlaceholderKey | undefined;
    if (key && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

const TEXT_PLACEHOLDER_TOKEN_RE = /\{\{segment_text\}\}|\{(?:segment_text|text|spanish_text)\}/;

/**
 * Extracts a reusable template from an edited segment prompt by replacing the source
 * segment's text (if present verbatim or NFC-normalized) with `{{segment_text}}`.
 */
export function extractReusablePromptTemplate(
  sourcePrompt: string,
  sourceSegmentText: string,
): { template: string; detectedTextPlaceholder: boolean } {
  const promptStr = String(sourcePrompt ?? '');
  if (TEXT_PLACEHOLDER_TOKEN_RE.test(promptStr)) {
    return { template: promptStr, detectedTextPlaceholder: true };
  }

  const trimmedSeg = String(sourceSegmentText ?? '').trim();
  if (!trimmedSeg) {
    return { template: promptStr, detectedTextPlaceholder: false };
  }

  const exactIdx = promptStr.indexOf(trimmedSeg);
  if (exactIdx !== -1) {
    const template =
      promptStr.slice(0, exactIdx) +
      '{{segment_text}}' +
      promptStr.slice(exactIdx + trimmedSeg.length);
    return { template, detectedTextPlaceholder: true };
  }

  const nfcPrompt = promptStr.normalize('NFC');
  const nfcSeg = trimmedSeg.normalize('NFC');
  const nfcIdx = nfcPrompt.indexOf(nfcSeg);
  if (nfcIdx !== -1) {
    const template =
      nfcPrompt.slice(0, nfcIdx) +
      '{{segment_text}}' +
      nfcPrompt.slice(nfcIdx + nfcSeg.length);
    return { template, detectedTextPlaceholder: true };
  }

  return { template: promptStr, detectedTextPlaceholder: false };
}
