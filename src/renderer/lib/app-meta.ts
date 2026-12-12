export const APP_DISPLAY_NAME = '制片工作台';
export const APP_FULL_NAME = 'Flow·Vids 制片与字幕工作台';
export const APP_VERSION: string =
  typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim().length > 0
    ? __APP_VERSION__
    : '1.0.0';

export const PROMPT_PLACEHOLDER_CHIPS: ReadonlyArray<{
  token: string;
  label: string;
}> = [
  { token: '{{segment_text}}', label: '分句台词' },
  { token: '{camera_motion}', label: '默认运镜' },
  { token: '{{duration_sec}}', label: '目标秒数' },
  { token: '{{project_name}}', label: '项目名称' },
  { token: '{{segment_number}}', label: '片段序号' },
  { token: '{{segment_total}}', label: '片段总数' },
  { token: '{{language_name}}', label: '语种名称' },
  { token: '{{prev_segment_text}}', label: '上段台词' },
  { token: '{{next_segment_text}}', label: '下段台词' },
];
