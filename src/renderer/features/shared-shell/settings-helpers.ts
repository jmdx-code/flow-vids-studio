import { FileText, HardDrive, Languages, Sliders } from 'lucide-react';
import { getLanguagePack } from '../../../domain/language-packs/registry';
import {
  DEFAULT_PRONUNCIATION_DICT,
  DEFAULT_SILENCE_TRIM_SETTINGS,
  DEFAULT_SPEECH_QA_SETTINGS,
  DEFAULT_SUBTITLE_PRESETS,
  type PronunciationEntry,
  type StudioSettings,
  type SubtitleLanguagePreset,
} from '../../../shared/types';

export type SettingsTabId =
  | 'templates'
  | 'presets'
  | 'automation'
  | 'components';

export const TABS: ReadonlyArray<{
  id: SettingsTabId;
  label: string;
  icon: typeof FileText;
}> = [
  { id: 'templates', label: '文案、语言包与模板', icon: FileText },
  { id: 'presets', label: '字幕语种预设', icon: Languages },
  { id: 'automation', label: '多浏览器与拼接策略', icon: Sliders },
  { id: 'components', label: '离线组件中心', icon: HardDrive },
];

export const DEFAULT_BURMESE_DICT_IDS = new Set(
  DEFAULT_PRONUNCIATION_DICT.map((d) => d.id),
);

export function getLanguagePresetDefaults(languageId: string): {
  fixLegacyEncoding: boolean;
  pronunciationDict: PronunciationEntry[];
  maxUnitsPerLine: number;
  maxUnitsPerSecQa: number;
  segmentSplitDefaults: { maxUnitsPerSegment: number; unitsPerSec: number };
} {
  const pack = getLanguagePack(languageId);
  if (pack.id === 'my') {
    return {
      fixLegacyEncoding: true,
      pronunciationDict: DEFAULT_PRONUNCIATION_DICT.map((d) => ({ ...d })),
      maxUnitsPerLine: 14,
      maxUnitsPerSecQa: 13,
      segmentSplitDefaults: { maxUnitsPerSegment: 38, unitsPerSec: 4.5 },
    };
  }
  return {
    fixLegacyEncoding: false,
    pronunciationDict: [],
    maxUnitsPerLine: 8,
    maxUnitsPerSecQa: pack.id === 'es' ? 7 : 6,
    segmentSplitDefaults: {
      maxUnitsPerSegment: pack.defaultMaxSyllablesPerSegment,
      unitsPerSec: pack.defaultSyllablesPerSec,
    },
  };
}

export function isBurmeseDefaultDictEntry(entry: PronunciationEntry): boolean {
  if (DEFAULT_BURMESE_DICT_IDS.has(entry.id)) return true;
  if (entry.id.startsWith('dict-') && /[\u1000-\u109F]/.test(entry.replacement)) {
    return true;
  }
  return false;
}

export function clonePreset(preset: SubtitleLanguagePreset): SubtitleLanguagePreset {
  return {
    ...preset,
    cleaner: { ...preset.cleaner },
    alignment: { ...preset.alignment },
    pronunciationDict: preset.pronunciationDict.map((d) => ({ ...d })),
    segmentSplitDefaults: { ...preset.segmentSplitDefaults },
  };
}

export function cloneSettings(s: StudioSettings): StudioSettings {
  const presets =
    s.subtitlePresets && s.subtitlePresets.length > 0
      ? s.subtitlePresets
      : DEFAULT_SUBTITLE_PRESETS;
  return {
    ...s,
    subtitlePresets: presets.map(clonePreset),
    clipboardMapping: { ...s.clipboardMapping },
    modelSpecs: s.modelSpecs.map((m) => ({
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
    templates: s.templates.map((t) => ({ ...t })),
    alignment: { ...s.alignment },
    export: { ...s.export },
    silenceTrim: { ...DEFAULT_SILENCE_TRIM_SETTINGS, ...s.silenceTrim },
    speechQa: { ...DEFAULT_SPEECH_QA_SETTINGS, ...s.speechQa },
    promptImmediateSpeechEnabled: s.promptImmediateSpeechEnabled ?? true,
    pronunciationDict: s.pronunciationDict.map((d) => ({ ...d })),
  };
}

export function formatShortVersion(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const m = trimmed.match(/version\s+([^\s]+)/i);
  if (m && m[1]) return m[1];
  return trimmed.length > 26 ? `${trimmed.slice(0, 26)}…` : trimmed;
}
