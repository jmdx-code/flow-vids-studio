import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Cpu,
  Download,
  FolderOpen,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type { VideoResolution } from '../../../shared/platform-models';
import {
  ALIGNMENT_PRESETS,
  DEFAULT_PRONUNCIATION_DICT,
  DEFAULT_PROMPT_TEMPLATES,
  DEFAULT_STUDIO_SETTINGS,
  DEFAULT_SUBTITLE_PRESETS,
  type ComponentCenterStatus,
  type ComponentItemStatus,
  type PromptTemplate,
  type PronunciationEntry,
  type StudioSettings,
  type StudioSettingsPatch,
  type SubtitleLanguagePreset,
} from '../../../shared/types';
import { listLanguagePacks } from '../../../domain/language-packs/registry';
import { APP_VERSION, PROMPT_PLACEHOLDER_CHIPS } from '../../lib/app-meta';
import { formatBytes } from '../../lib/format';
import {
  clonePreset,
  cloneSettings,
  formatShortVersion,
  getLanguagePresetDefaults,
  isBurmeseDefaultDictEntry,
  TABS,
  type SettingsTabId,
} from './settings-helpers';

export type { SettingsTabId } from './settings-helpers';

interface SettingsModalProps {
  open: boolean;
  initialTab: SettingsTabId;
  onClose: () => void;
  settings: StudioSettings;
  components: ComponentCenterStatus;
  onPatchSettings: (patch: StudioSettingsPatch) => Promise<void>;
  onDownloadComponents: (target: 'all' | 'models' | 'ffmpeg') => Promise<void>;
  onCancelComponentsDownload: () => Promise<void>;
  onImportLocalModels: () => Promise<void>;
  onImportLocalFfmpeg: () => Promise<void>;
  onRefreshComponents: () => Promise<void>;
}

function ComponentCard({
  title,
  subtitle,
  item,
  extraBadge,
}: {
  title: string;
  subtitle: string;
  item: ComponentItemStatus;
  extraBadge?: string | null;
}) {
  const shortVersion = formatShortVersion(item.version);
  return (
    <div className="flex flex-col gap-2 rounded-md border border-slate-200 bg-white p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-xs font-semibold text-slate-900">{title}</span>
          {item.sizeBytes > 0 && (
            <span className="font-mono-tabular shrink-0 text-[11px] text-slate-500">
              {formatBytes(item.sizeBytes)}
            </span>
          )}
        </div>
        <span
          className={`shrink-0 whitespace-nowrap rounded border px-1.5 py-0.5 text-[10.5px] font-medium ${
            item.ready
              ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
              : 'border-amber-200 bg-amber-50 text-amber-800'
          }`}
        >
          {item.ready ? '已就绪' : '未就绪'}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-1">
        {item.reusedLocal && (
          <span className="whitespace-nowrap rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[10.5px] font-medium text-blue-700">
            已自动复用本机组件
          </span>
        )}
        {item.verified && (
          <span className="inline-flex items-center gap-0.5 whitespace-nowrap rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-700">
            <ShieldCheck className="h-3 w-3" />
            <span>SHA-256 校验</span>
          </span>
        )}
        {extraBadge && (
          <span className="whitespace-nowrap rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 text-[10.5px] font-medium text-slate-600">
            {extraBadge}
          </span>
        )}
        {shortVersion && (
          <span
            title={item.version ?? undefined}
            className="font-mono-tabular max-w-full truncate rounded bg-slate-100 px-1.5 py-0.5 text-[10.5px] text-slate-600"
          >
            {shortVersion}
          </span>
        )}
      </div>

      <p className="text-[11px] leading-snug text-slate-500">{subtitle}</p>

      <div className="mt-2 truncate rounded bg-slate-50 px-2 py-1 font-mono-tabular text-[11px] text-slate-600">
        {item.path || '尚未下载或导入'}
      </div>
      {item.error && (
        <p className="mt-1 text-[11px] text-red-600">{item.error}</p>
      )}
    </div>
  );
}

export function SettingsModal({
  open,
  initialTab,
  onClose,
  settings,
  components,
  onPatchSettings,
  onDownloadComponents,
  onCancelComponentsDownload,
  onImportLocalModels,
  onImportLocalFfmpeg,
  onRefreshComponents,
}: SettingsModalProps) {
  const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab);
  const [draft, setDraft] = useState<StudioSettings>(() => cloneSettings(settings));
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(
    settings.templates[0]?.id ?? '',
  );
  const [selectedPresetId, setSelectedPresetId] = useState<string>(
    settings.defaultSubtitlePresetId ||
      settings.subtitlePresets?.[0]?.id ||
      DEFAULT_SUBTITLE_PRESETS[0]?.id ||
      '',
  );
  const [saving, setSaving] = useState(false);
  const templateBodyRef = useRef<HTMLTextAreaElement | null>(null);

  const languagePacks = useMemo(() => listLanguagePacks(), []);

  useEffect(() => {
    if (!open) return;
    setActiveTab(initialTab);
    const cloned = cloneSettings(settings);
    setDraft(cloned);
    setSelectedTemplateId((prev) => {
      if (prev && cloned.templates.some((t) => t.id === prev)) return prev;
      return cloned.templates.find((t) => t.isDefault)?.id ?? cloned.templates[0]?.id ?? '';
    });
    setSelectedPresetId((prev) => {
      if (prev && cloned.subtitlePresets.some((p) => p.id === prev)) return prev;
      return (
        cloned.subtitlePresets.find((p) => p.id === cloned.defaultSubtitlePresetId)?.id ??
        cloned.subtitlePresets.find((p) => p.isDefault)?.id ??
        cloned.subtitlePresets[0]?.id ??
        ''
      );
    });
  }, [open, initialTab, settings]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const activeTemplate = useMemo(
    () =>
      draft.templates.find((t) => t.id === selectedTemplateId) ??
      draft.templates[0] ??
      null,
    [draft.templates, selectedTemplateId],
  );

  const activeLanguagePack = useMemo(
    () =>
      languagePacks.find((p) => p.id === draft.defaultLanguageId) ?? languagePacks[0],
    [languagePacks, draft.defaultLanguageId],
  );

  const activePreset = useMemo(
    () =>
      draft.subtitlePresets.find((p) => p.id === selectedPresetId) ??
      draft.subtitlePresets[0] ??
      null,
    [draft.subtitlePresets, selectedPresetId],
  );

  if (!open) return null;

  const updateTemplate = (id: string, updater: (t: PromptTemplate) => PromptTemplate) => {
    setDraft((prev) => ({
      ...prev,
      templates: prev.templates.map((t) => (t.id === id ? updater(t) : t)),
    }));
  };

  const handleAddTemplate = () => {
    const newId = `tpl-custom-${Date.now()}`;
    const newTpl: PromptTemplate = {
      id: newId,
      name: `自定义模板 ${draft.templates.length + 1}`,
      languageId: draft.defaultLanguageId,
      body: 'Clean cinematic camera movement, stable lighting, natural narration: "{{segment_text}}"',
      isDefault: false,
      updatedAt: Date.now(),
    };
    setDraft((prev) => ({ ...prev, templates: [...prev.templates, newTpl] }));
    setSelectedTemplateId(newId);
  };

  const handleSetDefaultTemplate = (id: string) => {
    setDraft((prev) => ({
      ...prev,
      templates: prev.templates.map((t) => ({
        ...t,
        isDefault: t.id === id,
        updatedAt: Date.now(),
      })),
    }));
  };

  const handleDeleteTemplate = (id: string) => {
    if (draft.templates.length <= 1) return;
    setDraft((prev) => {
      const remaining = prev.templates.filter((t) => t.id !== id);
      if (!remaining.some((t) => t.isDefault) && remaining[0]) {
        remaining[0] = { ...remaining[0], isDefault: true };
      }
      setSelectedTemplateId(remaining[0]?.id ?? '');
      return { ...prev, templates: remaining };
    });
  };

  const handleInsertPlaceholder = (token: string) => {
    if (!activeTemplate) return;
    const el = templateBodyRef.current;
    if (!el) {
      updateTemplate(activeTemplate.id, (t) => ({
        ...t,
        body: `${t.body}${token}`,
        updatedAt: Date.now(),
      }));
      return;
    }
    const start = el.selectionStart ?? activeTemplate.body.length;
    const end = el.selectionEnd ?? start;
    const nextBody =
      activeTemplate.body.slice(0, start) + token + activeTemplate.body.slice(end);
    updateTemplate(activeTemplate.id, (t) => ({
      ...t,
      body: nextBody,
      updatedAt: Date.now(),
    }));
    window.requestAnimationFrame(() => {
      el.focus();
      const cursor = start + token.length;
      el.setSelectionRange(cursor, cursor);
    });
  };

  const updatePronunciation = (
    id: string,
    patch: Partial<PronunciationEntry>,
  ) => {
    setDraft((prev) => ({
      ...prev,
      pronunciationDict: prev.pronunciationDict.map((entry) =>
        entry.id === id ? { ...entry, ...patch } : entry,
      ),
    }));
  };

  const handleAddPronunciation = () => {
    const newEntry: PronunciationEntry = {
      id: `dict-${Date.now()}`,
      pattern: '',
      replacement: '',
      enabled: true,
      isRegex: false,
      caseSensitive: false,
      notes: '',
    };
    setDraft((prev) => ({
      ...prev,
      pronunciationDict: [...prev.pronunciationDict, newEntry],
    }));
  };

  const handleDeletePronunciation = (id: string) => {
    setDraft((prev) => ({
      ...prev,
      pronunciationDict: prev.pronunciationDict.filter((e) => e.id !== id),
    }));
  };

  const updatePreset = (
    id: string,
    updater: (p: SubtitleLanguagePreset) => SubtitleLanguagePreset,
  ) => {
    setDraft((prev) => ({
      ...prev,
      subtitlePresets: prev.subtitlePresets.map((p) =>
        p.id === id ? updater(p) : p,
      ),
    }));
  };

  const handleAddPreset = () => {
    const newId = `preset_custom_${Date.now()}`;
    const langId = draft.defaultLanguageId || 'my';
    const langDefaults = getLanguagePresetDefaults(langId);
    const newPreset: SubtitleLanguagePreset = {
      id: newId,
      name: `自定义预设 ${draft.subtitlePresets.length + 1}`,
      languageId: langId,
      isDefault: false,
      updatedAt: Date.now(),
      cleaner: {
        cleanBlankAndTimestamps: true,
        fixLegacyEncoding: langDefaults.fixLegacyEncoding,
        emojiMode: 'keep',
        autoSplit: true,
        maxUnitsPerLine: langDefaults.maxUnitsPerLine,
        preferPunctuationBreaks: true,
      },
      alignment: {
        onsetBacktrackMs: draft.alignment.onsetBacktrackMs,
        tailHoldMs: draft.alignment.tailHoldMs,
        minGapMs: draft.alignment.minGapMs,
        bridgeGapMs: draft.alignment.bridgeGapMs,
        ignoreParenthesizedNotes: draft.alignment.ignoreParenthesizedNotes,
        maxUnitsPerSecQa: langDefaults.maxUnitsPerSecQa,
      },
      pronunciationDict: langDefaults.pronunciationDict,
      segmentSplitDefaults: langDefaults.segmentSplitDefaults,
    };
    setDraft((prev) => ({
      ...prev,
      subtitlePresets: [...prev.subtitlePresets, newPreset],
    }));
    setSelectedPresetId(newId);
  };

  const handleChangePresetLanguage = (
    presetId: string,
    nextLanguageId: string,
  ) => {
    const langDefaults = getLanguagePresetDefaults(nextLanguageId);
    updatePreset(presetId, (p) => {
      const nextDict =
        nextLanguageId === 'my'
          ? p.pronunciationDict.length > 0
            ? p.pronunciationDict
            : langDefaults.pronunciationDict
          : p.pronunciationDict.filter((entry) => !isBurmeseDefaultDictEntry(entry));
      return {
        ...p,
        languageId: nextLanguageId,
        updatedAt: Date.now(),
        cleaner: {
          ...p.cleaner,
          fixLegacyEncoding: langDefaults.fixLegacyEncoding,
          maxUnitsPerLine: langDefaults.maxUnitsPerLine,
        },
        alignment: {
          ...p.alignment,
          maxUnitsPerSecQa: langDefaults.maxUnitsPerSecQa,
        },
        pronunciationDict: nextDict,
        segmentSplitDefaults: { ...langDefaults.segmentSplitDefaults },
      };
    });
  };

  const handleDuplicatePreset = (source: SubtitleLanguagePreset) => {
    const newId = `preset_copy_${Date.now()}`;
    const copy: SubtitleLanguagePreset = {
      ...clonePreset(source),
      id: newId,
      name: `${source.name} (副本)`,
      isDefault: false,
      updatedAt: Date.now(),
    };
    setDraft((prev) => ({
      ...prev,
      subtitlePresets: [...prev.subtitlePresets, copy],
    }));
    setSelectedPresetId(newId);
  };

  const handleDeletePreset = (id: string) => {
    if (draft.subtitlePresets.length <= 1) return;
    setDraft((prev) => {
      const remaining = prev.subtitlePresets.filter((p) => p.id !== id);
      let nextDefaultId = prev.defaultSubtitlePresetId;
      if (!remaining.some((p) => p.id === nextDefaultId)) {
        nextDefaultId = remaining[0]?.id ?? '';
      }
      const normalized = remaining.map((p) => ({
        ...p,
        isDefault: p.id === nextDefaultId,
      }));
      setSelectedPresetId(nextDefaultId || (normalized[0]?.id ?? ''));
      return {
        ...prev,
        defaultSubtitlePresetId: nextDefaultId,
        subtitlePresets: normalized,
      };
    });
  };

  const handleSetDefaultPreset = (id: string) => {
    setDraft((prev) => ({
      ...prev,
      defaultSubtitlePresetId: id,
      subtitlePresets: prev.subtitlePresets.map((p) => ({
        ...p,
        isDefault: p.id === id,
        updatedAt: Date.now(),
      })),
    }));
  };

  const handleResetDefaultPresets = () => {
    const defaults = DEFAULT_SUBTITLE_PRESETS.map(clonePreset);
    const defaultId =
      defaults.find((p) => p.isDefault)?.id ?? defaults[0]?.id ?? 'preset_my_speech';
    setDraft((prev) => ({
      ...prev,
      defaultSubtitlePresetId: defaultId,
      subtitlePresets: defaults,
    }));
    setSelectedPresetId(defaultId);
  };

  const handleAddPresetDictEntry = (presetId: string) => {
    const entry: PronunciationEntry = {
      id: `dict-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      pattern: '',
      replacement: '',
      enabled: true,
      isRegex: false,
      caseSensitive: false,
      notes: '',
    };
    updatePreset(presetId, (p) => ({
      ...p,
      updatedAt: Date.now(),
      pronunciationDict: [...p.pronunciationDict, entry],
    }));
  };

  const handleUpdatePresetDictEntry = (
    presetId: string,
    entryId: string,
    patch: Partial<PronunciationEntry>,
  ) => {
    updatePreset(presetId, (p) => ({
      ...p,
      updatedAt: Date.now(),
      pronunciationDict: p.pronunciationDict.map((e) =>
        e.id === entryId ? { ...e, ...patch } : e,
      ),
    }));
  };

  const handleDeletePresetDictEntry = (presetId: string, entryId: string) => {
    updatePreset(presetId, (p) => ({
      ...p,
      updatedAt: Date.now(),
      pronunciationDict: p.pronunciationDict.filter((e) => e.id !== entryId),
    }));
  };

  const handlePickOutputDir = async () => {
    const picked = await window.studioBridge?.selectDirectory('选择默认成品输出目录');
    if (picked) {
      setDraft((prev) => ({ ...prev, defaultOutputDir: picked }));
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const cleanedDict = draft.pronunciationDict.filter(
        (d) => d.pattern.trim().length > 0 && d.replacement.trim().length > 0,
      );
      const cleanedTemplates = draft.templates.filter(
        (t) => t.name.trim().length > 0 && t.body.trim().length > 0,
      );
      const rawPresets =
        draft.subtitlePresets.length > 0
          ? draft.subtitlePresets
          : DEFAULT_SUBTITLE_PRESETS.map(clonePreset);
      const cleanedPresets = rawPresets.map((p) => ({
        ...p,
        name: p.name.trim() || '未命名字幕预设',
        pronunciationDict: p.pronunciationDict.filter(
          (d) => d.pattern.trim().length > 0 && d.replacement.trim().length > 0,
        ),
      }));
      const resolvedDefaultPresetId = cleanedPresets.some(
        (p) => p.id === draft.defaultSubtitlePresetId,
      )
        ? draft.defaultSubtitlePresetId
        : (cleanedPresets.find((p) => p.isDefault)?.id ??
          cleanedPresets[0]?.id ??
          'preset_my_speech');
      const normalizedPresets = cleanedPresets.map((p) => ({
        ...p,
        isDefault: p.id === resolvedDefaultPresetId,
      }));
      const patch: StudioSettingsPatch = {
        defaultLanguageId: draft.defaultLanguageId,
        defaultSubtitlePresetId: resolvedDefaultPresetId,
        subtitlePresets: normalizedPresets,
        defaultPlatform: draft.defaultPlatform,
        defaultResolution: draft.defaultResolution,
        defaultAspectRatio: draft.defaultAspectRatio,
        defaultOutputDir: draft.defaultOutputDir,
        bridgePort: draft.bridgePort,
        closeTempTabsOnFinish: draft.closeTempTabsOnFinish,
        allowVidsOverflowToFlow: draft.allowVidsOverflowToFlow,
        maxConcurrentPerBrowser: draft.maxConcurrentPerBrowser,
        flowManualSubmit: draft.flowManualSubmit,
        flowRestSeconds: draft.flowRestSeconds,
        cooldownMinutesOnLimit: draft.cooldownMinutesOnLimit,
        concatStrategy: draft.concatStrategy,
        silenceTrim: draft.silenceTrim,
        speechQa: draft.speechQa,
        promptImmediateSpeechEnabled: draft.promptImmediateSpeechEnabled ?? true,
        cleanTempFilesOnExit: draft.cleanTempFilesOnExit,
        templates:
          cleanedTemplates.length > 0
            ? cleanedTemplates
            : DEFAULT_STUDIO_SETTINGS.templates,
        alignment: draft.alignment,
        export: draft.export,
        pronunciationDict: cleanedDict,
      };
      await onPatchSettings(patch);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-900/35 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="设置、模板与离线组件中心"
        className="flex h-[82vh] w-full max-w-5xl flex-col overflow-hidden rounded-lg border border-slate-200 bg-white shadow-2xl"
      >
        {/* Modal Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-md border border-slate-200 bg-slate-50 text-slate-700">
              <Settings className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                设置、模板与离线组件中心
              </h2>
              <p className="text-[11.5px] text-slate-500">
                统一管理提示词模板、字幕语种预设、多浏览器调度策略与离线推理组件
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭设置弹窗"
            className="flex h-8 w-8 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-900"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body: Left tab navigation rail + Right scrollable content */}
        <div className="flex min-h-0 flex-1">
          <nav
            aria-label="设置分页"
            className="flex w-52 shrink-0 flex-col justify-between border-r border-slate-200 bg-slate-50/90 p-3"
          >
            <div className="space-y-1">
              {TABS.map((tab) => {
                const Icon = tab.icon;
                const active = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveTab(tab.id)}
                    className={`flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors ${
                      active
                        ? 'bg-blue-50 font-semibold text-blue-700'
                        : 'font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{tab.label}</span>
                  </button>
                );
              })}
            </div>

            <div className="rounded-md border border-slate-200 bg-white p-2.5 text-[11px]">
              <div className="flex items-center gap-1.5 font-medium text-slate-800">
                <span
                  className={`h-2 w-2 rounded-full ${
                    components.allReady ? 'bg-emerald-500' : 'bg-amber-500'
                  }`}
                />
                <span>{components.allReady ? '离线组件就绪' : '待完善离线组件'}</span>
              </div>
              <div className="mt-1 text-slate-500">
                {components.activeExecutionProvider
                  ? `推理后端：${components.activeExecutionProvider.toUpperCase()}`
                  : 'FFmpeg + MMS-FA 离线引擎'}
              </div>
              <div className="font-mono-tabular mt-0.5 text-slate-400">
                版本 v{APP_VERSION}
              </div>
            </div>
          </nav>

          {/* Right Panel */}
          <div
            className={`min-w-0 flex-1 p-5 ${
              activeTab === 'presets'
                ? 'flex min-h-0 flex-col overflow-hidden'
                : 'overflow-y-auto'
            }`}
          >
            {/* TAB 1: Templates, Language Pack & Pronunciation Dict */}
            {activeTab === 'templates' && (
              <div className="space-y-6">
                {/* Language Pack & Defaults */}
                <section className="space-y-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-xs font-semibold text-slate-900">
                        默认语种包与新建项目偏好 (LanguagePack)
                      </h3>
                      <p className="text-[11.5px] text-slate-500">
                        可插拔语种体系自动管理音节/词数分句、Zawgyi 转 Unicode 及字幕对齐规范
                      </p>
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-3 rounded-md border border-slate-200 bg-slate-50/70 p-3">
                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-slate-600">
                        当前默认语种包
                      </span>
                      <select
                        value={draft.defaultLanguageId}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            defaultLanguageId: e.target.value,
                          }))
                        }
                        className="h-8 w-full rounded-md border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                      >
                        {languagePacks.map((pack) => (
                          <option key={pack.id} value={pack.id}>
                            {pack.displayName} ({pack.id})
                          </option>
                        ))}
                      </select>
                    </label>

                    <div className="space-y-1">
                      <span className="text-[11px] font-medium text-slate-600">
                        语种默认语速 / 单段上限
                      </span>
                      <div className="font-mono-tabular flex h-8 items-center rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-700">
                        {activeLanguagePack?.defaultSyllablesPerSec ?? 3.25} 音节/秒 · 上限{' '}
                        {activeLanguagePack?.defaultMaxSyllablesPerSegment ?? 26}
                      </div>
                    </div>

                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-slate-600">
                        默认画幅 / 分辨率
                      </span>
                      <div className="flex gap-1.5">
                        <select
                          value={draft.defaultAspectRatio}
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              defaultAspectRatio: e.target.value as '9:16' | '16:9',
                            }))
                          }
                          className="font-mono-tabular h-8 flex-1 rounded-md border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                        >
                          <option value="9:16">9:16</option>
                          <option value="16:9">16:9</option>
                        </select>
                        <select
                          value={draft.defaultResolution}
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              defaultResolution: e.target.value as VideoResolution,
                            }))
                          }
                          className="font-mono-tabular h-8 flex-1 rounded-md border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                        >
                          <option value="720p">720p</option>
                          <option value="1080p">1080p</option>
                        </select>
                      </div>
                    </label>
                  </div>
                </section>

                {/* Prompt Templates Editor */}
                <section className="space-y-3 border-t border-slate-200 pt-5">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h3 className="text-xs font-semibold text-slate-900">
                        视觉提示词模板编辑器
                      </h3>
                      <p className="text-[11.5px] text-slate-500">
                        运镜与画面风格完全通过模板变量控制，原文标点与缅文字符原样安全注入
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <select
                        value={activeTemplate?.id ?? ''}
                        onChange={(e) => setSelectedTemplateId(e.target.value)}
                        className="h-8 rounded-md border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                      >
                        {draft.templates.map((tpl) => (
                          <option key={tpl.id} value={tpl.id}>
                            {tpl.name}
                            {tpl.isDefault ? '（默认）' : ''}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={handleAddTemplate}
                        className="flex h-8 items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>新建模板</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setDraft((prev) => ({
                            ...prev,
                            templates: DEFAULT_PROMPT_TEMPLATES.map((t) => ({ ...t })),
                          }));
                          setSelectedTemplateId(
                            DEFAULT_PROMPT_TEMPLATES[0]?.id ?? 'tpl_my_general',
                          );
                        }}
                        className="flex h-8 items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        <RotateCcw className="h-3.5 w-3.5 text-slate-500" />
                        <span>恢复内置模板</span>
                      </button>
                      {activeTemplate && !activeTemplate.isDefault && (
                        <button
                          type="button"
                          onClick={() => handleSetDefaultTemplate(activeTemplate.id)}
                          className="flex h-8 items-center rounded-md border border-blue-200 bg-blue-50 px-2.5 text-xs font-medium text-blue-700 hover:bg-blue-100"
                        >
                          设为默认
                        </button>
                      )}
                      {activeTemplate && (
                        <button
                          type="button"
                          disabled={draft.templates.length <= 1}
                          onClick={() => handleDeleteTemplate(activeTemplate.id)}
                          className="flex h-8 items-center gap-1 rounded-md border border-red-200 bg-white px-2.5 text-xs font-medium text-red-600 hover:bg-red-50 disabled:opacity-40"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>删除</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {activeTemplate && (
                    <div className="space-y-2.5 rounded-md border border-slate-200 bg-white p-3">
                      <div className="grid grid-cols-3 gap-3">
                        <label className="col-span-2 space-y-1">
                          <span className="text-[11px] font-medium text-slate-600">
                            模板名称
                          </span>
                          <input
                            type="text"
                            value={activeTemplate.name}
                            onChange={(e) =>
                              updateTemplate(activeTemplate.id, (t) => ({
                                ...t,
                                name: e.target.value,
                                updatedAt: Date.now(),
                              }))
                            }
                            className="h-8 w-full rounded-md border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] font-medium text-slate-600">
                            适用语种
                          </span>
                          <select
                            value={activeTemplate.languageId}
                            onChange={(e) =>
                              updateTemplate(activeTemplate.id, (t) => ({
                                ...t,
                                languageId: e.target.value,
                                updatedAt: Date.now(),
                              }))
                            }
                            className="h-8 w-full rounded-md border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                          >
                            {languagePacks.map((pack) => (
                              <option key={pack.id} value={pack.id}>
                                {pack.displayName}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>

                      <div className="space-y-1">
                        <span className="text-[11px] font-medium text-slate-600">
                          提示词正文（点击下方变量芯片插入光标处）
                        </span>
                        <textarea
                          ref={templateBodyRef}
                          rows={4}
                          value={activeTemplate.body}
                          onChange={(e) =>
                            updateTemplate(activeTemplate.id, (t) => ({
                              ...t,
                              body: e.target.value,
                              updatedAt: Date.now(),
                            }))
                          }
                          className="font-mono-tabular w-full rounded-md border border-slate-300 bg-white p-2.5 text-xs leading-relaxed text-slate-900 focus:border-blue-600 focus:outline-none"
                        />
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] text-slate-500">点击插入变量：</span>
                        {PROMPT_PLACEHOLDER_CHIPS.map((chip) => (
                          <button
                            key={chip.token}
                            type="button"
                            onClick={() => handleInsertPlaceholder(chip.token)}
                            className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] text-slate-700 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700"
                          >
                            <span className="font-mono-tabular font-medium">
                              {chip.token}
                            </span>
                            <span className="text-slate-400">{chip.label}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </section>

                {/* Burmese Pronunciation Dictionary */}
                <section className="space-y-2.5 border-t border-slate-200 pt-5">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h3 className="text-xs font-semibold text-slate-900">
                        缅甸语外来词发音映射词典（共享于视频自动出字幕与批量对字幕）
                      </h3>
                      <p className="text-[11.5px] text-slate-500">
                        仅在声学强制对齐时替换为读音文本，导出 SRT 仍保留原始显示文案
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          setDraft((prev) => ({
                            ...prev,
                            pronunciationDict: DEFAULT_PRONUNCIATION_DICT.map((d) => ({
                              ...d,
                            })),
                          }))
                        }
                        className="flex h-7 items-center gap-1 rounded border border-slate-200 bg-white px-2 text-xs text-slate-600 hover:bg-slate-50"
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>恢复默认</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleAddPronunciation}
                        className="flex h-7 items-center gap-1 rounded border border-slate-200 bg-white px-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>添加词条</span>
                      </button>
                    </div>
                  </div>

                  <div className="overflow-hidden rounded-md border border-slate-200">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-500">
                        <tr>
                          <th className="w-10 px-2.5 py-2 text-center">启用</th>
                          <th className="px-2.5 py-2">原文词条</th>
                          <th className="px-2.5 py-2">对齐读音替换（缅文）</th>
                          <th className="w-16 px-2 py-2 text-center">正则</th>
                          <th className="w-28 px-2.5 py-2">备注</th>
                          <th className="w-10 px-2 py-2" />
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 bg-white">
                        {draft.pronunciationDict.map((entry) => (
                          <tr key={entry.id}>
                            <td className="px-2.5 py-1.5 text-center">
                              <input
                                type="checkbox"
                                checked={entry.enabled}
                                onChange={(e) =>
                                  updatePronunciation(entry.id, {
                                    enabled: e.target.checked,
                                  })
                                }
                                className="h-3.5 w-3.5 accent-blue-600"
                              />
                            </td>
                            <td className="px-2.5 py-1.5">
                              <input
                                type="text"
                                value={entry.pattern}
                                placeholder="例如 Facebook"
                                onChange={(e) =>
                                  updatePronunciation(entry.id, {
                                    pattern: e.target.value,
                                  })
                                }
                                className="h-7 w-full rounded border border-slate-200 px-2 text-xs focus:border-blue-600 focus:outline-none"
                              />
                            </td>
                            <td className="px-2.5 py-1.5">
                              <input
                                type="text"
                                value={entry.replacement}
                                placeholder="例如 ဖေ့စ်ဘွတ်ခ်"
                                onChange={(e) =>
                                  updatePronunciation(entry.id, {
                                    replacement: e.target.value,
                                  })
                                }
                                className="font-myanmar h-7 w-full rounded border border-slate-200 px-2 text-xs focus:border-blue-600 focus:outline-none"
                              />
                            </td>
                            <td className="px-2 py-1.5 text-center">
                              <input
                                type="checkbox"
                                checked={entry.isRegex}
                                onChange={(e) =>
                                  updatePronunciation(entry.id, {
                                    isRegex: e.target.checked,
                                  })
                                }
                                className="h-3.5 w-3.5 accent-blue-600"
                              />
                            </td>
                            <td className="px-2.5 py-1.5">
                              <input
                                type="text"
                                value={entry.notes ?? ''}
                                onChange={(e) =>
                                  updatePronunciation(entry.id, {
                                    notes: e.target.value,
                                  })
                                }
                                className="h-7 w-full rounded border border-slate-200 px-2 text-xs text-slate-600 focus:border-blue-600 focus:outline-none"
                              />
                            </td>
                            <td className="px-2 py-1.5 text-center">
                              <button
                                type="button"
                                onClick={() => handleDeletePronunciation(entry.id)}
                                aria-label="删除词条"
                                className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>
            )}

            {/* TAB 2: Subtitle Language Presets */}
            {activeTab === 'presets' && (
              <div
                data-testid="settings-presets-tab"
                className="flex min-h-0 flex-1 gap-4 overflow-hidden"
              >
                {/* Left Sidebar: Preset List */}
                <div className="flex w-64 shrink-0 flex-col rounded-md border border-slate-200 bg-slate-50/70">
                  <div className="flex items-center justify-between border-b border-slate-200 px-3 py-2">
                    <span className="text-xs font-semibold text-slate-800">
                      语种字幕预设 ({draft.subtitlePresets.length})
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        data-testid="preset-add-btn"
                        onClick={handleAddPreset}
                        title="新建字幕预设"
                        className="inline-flex h-6 items-center gap-0.5 rounded border border-blue-200 bg-blue-50 px-2 text-[11px] font-medium text-blue-700 hover:bg-blue-100"
                      >
                        <Plus className="h-3 w-3" />
                        <span>新建</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleResetDefaultPresets}
                        title="恢复内置预设"
                        className="inline-flex h-6 w-6 items-center justify-center rounded border border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
                      >
                        <RotateCcw className="h-3 w-3" />
                      </button>
                    </div>
                  </div>

                  <div className="flex-1 space-y-1 overflow-y-auto p-2">
                    {draft.subtitlePresets.map((preset) => {
                      const isSelected = activePreset?.id === preset.id;
                      const isDef =
                        preset.id === draft.defaultSubtitlePresetId || preset.isDefault;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          data-testid={`preset-item-${preset.id}`}
                          onClick={() => setSelectedPresetId(preset.id)}
                          className={`w-full rounded-md border px-2.5 py-2 text-left transition-colors ${
                            isSelected
                              ? 'border-blue-500 bg-blue-50/80 shadow-xs'
                              : 'border-slate-200 bg-white hover:bg-slate-50'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="truncate text-xs font-semibold text-slate-900">
                              {preset.name}
                            </span>
                            {isDef && (
                              <span className="shrink-0 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-800">
                                默认
                              </span>
                            )}
                          </div>
                          <div className="font-mono-tabular mt-1 flex items-center justify-between text-[10.5px] text-slate-500">
                            <span>
                              {preset.languageId.toUpperCase()} · {preset.cleaner.maxUnitsPerLine} 单位/行
                            </span>
                            <span>词典 {preset.pronunciationDict.length}</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  <div className="border-t border-slate-200 px-3 py-2 text-[10.5px] leading-relaxed text-slate-500">
                    注：导出目录、UTF-8 BOM 与双行平衡换行属于全局导出设置（在「离线组件中心」及导出栏独立配置），不随语种预设绑定。
                  </div>
                </div>

                {/* Right Detail Editor */}
                <div className="min-h-0 min-w-0 flex-1 overflow-y-auto pr-1">
                  {activePreset ? (
                    <div className="space-y-4">
                      {/* Header Meta & Actions */}
                      <div className="rounded-md border border-slate-200 bg-white p-3.5 space-y-3">
                        <div className="flex items-center justify-between gap-2">
                          <h3 className="text-xs font-semibold text-slate-900">
                            预设基本信息
                          </h3>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleDuplicatePreset(activePreset)}
                              className="inline-flex h-7 items-center gap-1 rounded border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                            >
                              <Copy className="h-3 w-3" />
                              <span>复制预设</span>
                            </button>
                            {activePreset.id !== draft.defaultSubtitlePresetId && (
                              <button
                                type="button"
                                onClick={() => handleSetDefaultPreset(activePreset.id)}
                                className="inline-flex h-7 items-center rounded border border-blue-200 bg-blue-50 px-2.5 text-[11px] font-medium text-blue-700 hover:bg-blue-100"
                              >
                                设为默认
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={draft.subtitlePresets.length <= 1}
                              onClick={() => handleDeletePreset(activePreset.id)}
                              className="inline-flex h-7 items-center gap-1 rounded border border-red-200 bg-white px-2 text-[11px] font-medium text-red-600 hover:bg-red-50 disabled:opacity-40"
                            >
                              <Trash2 className="h-3 w-3" />
                              <span>删除</span>
                            </button>
                          </div>
                        </div>

                        <div className="grid grid-cols-5 gap-3">
                          <label className="col-span-2 space-y-1">
                            <span className="text-[11px] font-medium text-slate-600">
                              预设名称
                            </span>
                            <input
                              type="text"
                              value={activePreset.name}
                              onChange={(e) =>
                                updatePreset(activePreset.id, (p) => ({
                                  ...p,
                                  name: e.target.value,
                                  updatedAt: Date.now(),
                                }))
                              }
                              className="h-8 w-full rounded-md border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                            />
                          </label>
                          <label className="col-span-3 space-y-1">
                            <span className="text-[11px] font-medium text-slate-600">
                              所属语种 (LanguagePack)
                            </span>
                            <select
                              value={activePreset.languageId}
                              onChange={(e) =>
                                handleChangePresetLanguage(
                                  activePreset.id,
                                  e.target.value,
                                )
                              }
                              className="h-8 w-full rounded-md border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                            >
                              {languagePacks.map((pack) => (
                                <option key={pack.id} value={pack.id}>
                                  {pack.displayName} ({pack.id})
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>
                      </div>

                      {/* Cleaner & Line Split Config */}
                      <div className="rounded-md border border-slate-200 bg-white p-3.5 space-y-3">
                        <h4 className="text-xs font-semibold text-slate-900">
                          文案清洗与字幕分行规则
                        </h4>
                        <div className="grid grid-cols-2 gap-2.5 text-xs text-slate-700">
                          <label className="flex cursor-pointer items-center gap-2 rounded border border-slate-200 bg-slate-50/70 px-2.5 py-2">
                            <input
                              type="checkbox"
                              checked={activePreset.cleaner.cleanBlankAndTimestamps}
                              onChange={(e) =>
                                updatePreset(activePreset.id, (p) => ({
                                  ...p,
                                  updatedAt: Date.now(),
                                  cleaner: {
                                    ...p.cleaner,
                                    cleanBlankAndTimestamps: e.target.checked,
                                  },
                                }))
                              }
                              className="h-3.5 w-3.5 accent-blue-600"
                            />
                            <span>清理空行、引号与 SRT 时间戳</span>
                          </label>

                          {activePreset.languageId === 'my' && (
                            <label className="flex cursor-pointer items-center gap-2 rounded border border-slate-200 bg-slate-50/70 px-2.5 py-2">
                              <input
                                type="checkbox"
                                checked={activePreset.cleaner.fixLegacyEncoding}
                                onChange={(e) =>
                                  updatePreset(activePreset.id, (p) => ({
                                    ...p,
                                    updatedAt: Date.now(),
                                    cleaner: {
                                      ...p.cleaner,
                                      fixLegacyEncoding: e.target.checked,
                                    },
                                  }))
                                }
                                className="h-3.5 w-3.5 accent-blue-600"
                              />
                              <span>修复旧编码（如 Zawgyi → Unicode）</span>
                            </label>
                          )}

                          <label className="flex cursor-pointer items-center gap-2 rounded border border-slate-200 bg-slate-50/70 px-2.5 py-2">
                            <input
                              type="checkbox"
                              checked={activePreset.cleaner.autoSplit}
                              onChange={(e) =>
                                updatePreset(activePreset.id, (p) => ({
                                  ...p,
                                  updatedAt: Date.now(),
                                  cleaner: {
                                    ...p.cleaner,
                                    autoSplit: e.target.checked,
                                  },
                                }))
                              }
                              className="h-3.5 w-3.5 accent-blue-600"
                            />
                            <span>过长句自动均匀拆分为多条字幕</span>
                          </label>

                          <label className="flex cursor-pointer items-center gap-2 rounded border border-slate-200 bg-slate-50/70 px-2.5 py-2">
                            <input
                              type="checkbox"
                              checked={activePreset.cleaner.preferPunctuationBreaks}
                              onChange={(e) =>
                                updatePreset(activePreset.id, (p) => ({
                                  ...p,
                                  updatedAt: Date.now(),
                                  cleaner: {
                                    ...p.cleaner,
                                    preferPunctuationBreaks: e.target.checked,
                                  },
                                }))
                              }
                              className="h-3.5 w-3.5 accent-blue-600"
                            />
                            <span>优先按标点+空格、标点、空格、语义边界断句</span>
                          </label>
                        </div>

                        <div className="grid grid-cols-2 gap-3 pt-1">
                          <label className="space-y-1">
                            <span className="text-[11px] font-medium text-slate-600">
                              单条字幕上限（{activePreset.languageId === 'my' ? '音节' : '词'}，4..40）
                            </span>
                            <input
                              type="number"
                              min={4}
                              max={40}
                              value={activePreset.cleaner.maxUnitsPerLine}
                              onChange={(e) =>
                                updatePreset(activePreset.id, (p) => ({
                                  ...p,
                                  updatedAt: Date.now(),
                                  cleaner: {
                                    ...p.cleaner,
                                    maxUnitsPerLine: Math.max(
                                      4,
                                      Math.min(40, Number(e.target.value) || 14),
                                    ),
                                  },
                                }))
                              }
                              className="font-mono-tabular h-8 w-full rounded border border-slate-300 px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                            />
                          </label>
                          <label className="space-y-1">
                            <span className="text-[11px] font-medium text-slate-600">
                              Emoji 处理模式
                            </span>
                            <select
                              value={activePreset.cleaner.emojiMode}
                              onChange={(e) =>
                                updatePreset(activePreset.id, (p) => ({
                                  ...p,
                                  updatedAt: Date.now(),
                                  cleaner: {
                                    ...p.cleaner,
                                    emojiMode: e.target.value as 'keep' | 'strip',
                                  },
                                }))
                              }
                              className="h-8 w-full rounded border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                            >
                              <option value="keep">保留原文 Emoji</option>
                              <option value="strip">自动剔除 Emoji</option>
                            </select>
                          </label>
                        </div>
                      </div>

                      {/* Alignment & QA & Segment Split Defaults */}
                      <div className="rounded-md border border-slate-200 bg-white p-3.5 space-y-3">
                        <h4 className="text-xs font-semibold text-slate-900">
                          声学对齐边界、QA 语速阈值与分镜默认偏好
                        </h4>
                        <div className="grid grid-cols-3 gap-3">
                          <label className="space-y-1">
                            <span className="text-[11px] font-medium text-slate-600">
                              起音回溯 (ms, 0..500)
                            </span>
                            <input
                              type="number"
                              min={0}
                              max={500}
                              step={10}
                              value={activePreset.alignment.onsetBacktrackMs}
                              onChange={(e) =>
                                updatePreset(activePreset.id, (p) => ({
                                  ...p,
                                  updatedAt: Date.now(),
                                  alignment: {
                                    ...p.alignment,
                                    onsetBacktrackMs: Math.max(
                                      0,
                                      Math.min(500, Number(e.target.value) || 0),
                                    ),
                                  },
                                }))
                              }
                              className="font-mono-tabular h-7 w-full rounded border border-slate-300 px-2 text-xs"
                            />
                          </label>
                          <label className="space-y-1">
                            <span className="text-[11px] font-medium text-slate-600">
                              句尾延长 (ms, 0..2000)
                            </span>
                            <input
                              type="number"
                              min={0}
                              max={2000}
                              step={20}
                              value={activePreset.alignment.tailHoldMs}
                              onChange={(e) =>
                                updatePreset(activePreset.id, (p) => ({
                                  ...p,
                                  updatedAt: Date.now(),
                                  alignment: {
                                    ...p.alignment,
                                    tailHoldMs: Math.max(
                                      0,
                                      Math.min(2000, Number(e.target.value) || 0),
                                    ),
                                  },
                                }))
                              }
                              className="font-mono-tabular h-7 w-full rounded border border-slate-300 px-2 text-xs"
                            />
                          </label>
                          <label className="space-y-1">
                            <span className="text-[11px] font-medium text-slate-600">
                              最小间隔 (ms, 0..500)
                            </span>
                            <input
                              type="number"
                              min={0}
                              max={500}
                              step={5}
                              value={activePreset.alignment.minGapMs}
                              onChange={(e) =>
                                updatePreset(activePreset.id, (p) => ({
                                  ...p,
                                  updatedAt: Date.now(),
                                  alignment: {
                                    ...p.alignment,
                                    minGapMs: Math.max(
                                      0,
                                      Math.min(500, Number(e.target.value) || 0),
                                    ),
                                  },
                                }))
                              }
                              className="font-mono-tabular h-7 w-full rounded border border-slate-300 px-2 text-xs"
                            />
                          </label>
                          <label className="space-y-1">
                            <span className="text-[11px] font-medium text-slate-600">
                              桥接间隙上限 (ms, 0..3000)
                            </span>
                            <input
                              type="number"
                              min={0}
                              max={3000}
                              step={50}
                              value={activePreset.alignment.bridgeGapMs}
                              onChange={(e) =>
                                updatePreset(activePreset.id, (p) => ({
                                  ...p,
                                  updatedAt: Date.now(),
                                  alignment: {
                                    ...p.alignment,
                                    bridgeGapMs: Math.max(
                                      0,
                                      Math.min(3000, Number(e.target.value) || 0),
                                    ),
                                  },
                                }))
                              }
                              className="font-mono-tabular h-7 w-full rounded border border-slate-300 px-2 text-xs"
                            />
                          </label>
                          <label className="space-y-1">
                            <span className="text-[11px] font-medium text-slate-600">
                              QA 过快阈值 (单位/秒)
                            </span>
                            <input
                              type="number"
                              min={2}
                              max={30}
                              step={0.5}
                              value={activePreset.alignment.maxUnitsPerSecQa}
                              onChange={(e) => {
                                const fallbackQa = getLanguagePresetDefaults(
                                  activePreset.languageId,
                                ).maxUnitsPerSecQa;
                                updatePreset(activePreset.id, (p) => ({
                                  ...p,
                                  updatedAt: Date.now(),
                                  alignment: {
                                    ...p.alignment,
                                    maxUnitsPerSecQa: Math.max(
                                      2,
                                      Math.min(30, Number(e.target.value) || fallbackQa),
                                    ),
                                  },
                                }));
                              }}
                              className="font-mono-tabular h-7 w-full rounded border border-slate-300 px-2 text-xs"
                            />
                          </label>
                          <label className="flex cursor-pointer items-end gap-2 pb-1.5 text-xs text-slate-700">
                            <input
                              type="checkbox"
                              checked={activePreset.alignment.ignoreParenthesizedNotes}
                              onChange={(e) =>
                                updatePreset(activePreset.id, (p) => ({
                                  ...p,
                                  updatedAt: Date.now(),
                                  alignment: {
                                    ...p.alignment,
                                    ignoreParenthesizedNotes: e.target.checked,
                                  },
                                }))
                              }
                              className="h-3.5 w-3.5 accent-blue-600"
                            />
                            <span>对齐时忽略括号注释</span>
                          </label>
                        </div>

                        <div className="grid grid-cols-2 gap-3 border-t border-slate-100 pt-2.5">
                          <label className="space-y-1">
                            <span className="text-[11px] font-medium text-slate-600">
                              分镜切分默认上限（{activePreset.languageId === 'my' ? '音节' : '词'}，6..80）
                            </span>
                            <input
                              type="number"
                              min={6}
                              max={80}
                              value={activePreset.segmentSplitDefaults.maxUnitsPerSegment}
                              onChange={(e) =>
                                updatePreset(activePreset.id, (p) => ({
                                  ...p,
                                  updatedAt: Date.now(),
                                  segmentSplitDefaults: {
                                    ...p.segmentSplitDefaults,
                                    maxUnitsPerSegment: Math.max(
                                      6,
                                      Math.min(80, Number(e.target.value) || p.segmentSplitDefaults.maxUnitsPerSegment),
                                    ),
                                  },
                                }))
                              }
                              className="font-mono-tabular h-7 w-full rounded border border-slate-300 px-2 text-xs"
                            />
                          </label>
                          <label className="space-y-1">
                            <span className="text-[11px] font-medium text-slate-600">
                              分镜预估语速（单位/秒，1..12）
                            </span>
                            <input
                              type="number"
                              min={1}
                              max={12}
                              step={0.1}
                              value={activePreset.segmentSplitDefaults.unitsPerSec}
                              onChange={(e) =>
                                updatePreset(activePreset.id, (p) => ({
                                  ...p,
                                  updatedAt: Date.now(),
                                  segmentSplitDefaults: {
                                    ...p.segmentSplitDefaults,
                                    unitsPerSec: Math.max(
                                      1,
                                      Math.min(12, Number(e.target.value) || p.segmentSplitDefaults.unitsPerSec),
                                    ),
                                  },
                                }))
                              }
                              className="font-mono-tabular h-7 w-full rounded border border-slate-300 px-2 text-xs"
                            />
                          </label>
                        </div>
                      </div>

                      {/* Per-Preset Pronunciation Dictionary CRUD */}
                      <div className="rounded-md border border-slate-200 bg-white p-3.5 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <div>
                            <h4 className="text-xs font-semibold text-slate-900">
                              预设专属发音映射词典 ({activePreset.pronunciationDict.length} 条)
                            </h4>
                            <p className="text-[11px] text-slate-500">
                              仅在当前预设（{activePreset.languageId.toUpperCase()}）执行声学对齐时生效，跨语种完全隔离
                            </p>
                          </div>
                          <div className="flex items-center gap-1.5">
                            {activePreset.languageId === 'my' && (
                              <button
                                type="button"
                                onClick={() =>
                                  updatePreset(activePreset.id, (p) => ({
                                    ...p,
                                    updatedAt: Date.now(),
                                    pronunciationDict: DEFAULT_PRONUNCIATION_DICT.map((d) => ({
                                      ...d,
                                    })),
                                  }))
                                }
                                className="inline-flex h-7 items-center gap-1 rounded border border-slate-200 bg-white px-2 text-[11px] text-slate-600 hover:bg-slate-50"
                              >
                                <RotateCcw className="h-3 w-3" />
                                <span>载入内置词条</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleAddPresetDictEntry(activePreset.id)}
                              className="inline-flex h-7 items-center gap-1 rounded border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                            >
                              <Plus className="h-3 w-3" />
                              <span>添加词条</span>
                            </button>
                          </div>
                        </div>

                        {activePreset.pronunciationDict.length === 0 ? (
                          <div className="rounded border border-dashed border-slate-200 bg-slate-50/70 py-4 text-center text-[11.5px] text-slate-400">
                            当前预设暂无词典映射（非缅语预设默认留空，可按需添加外来词或缩写映射）
                          </div>
                        ) : (
                          <div className="overflow-x-auto rounded border border-slate-200">
                            <table className="w-full min-w-[560px] border-collapse text-left text-xs">
                              <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-500">
                                <tr>
                                  <th className="w-10 whitespace-nowrap px-2 py-1.5 text-center">启用</th>
                                  <th className="whitespace-nowrap px-2 py-1.5">原文词条</th>
                                  <th className="whitespace-nowrap px-2 py-1.5">对齐读音替换</th>
                                  <th className="w-12 whitespace-nowrap px-1.5 py-1.5 text-center">正则</th>
                                  <th className="w-16 whitespace-nowrap px-1.5 py-1.5 text-center">区分大小写</th>
                                  <th className="w-24 whitespace-nowrap px-2 py-1.5">备注</th>
                                  <th className="w-9 px-1.5 py-1.5" />
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-200 bg-white">
                                {activePreset.pronunciationDict.map((entry) => (
                                  <tr key={entry.id}>
                                    <td className="px-2 py-1 text-center">
                                      <input
                                        type="checkbox"
                                        checked={entry.enabled}
                                        onChange={(e) =>
                                          handleUpdatePresetDictEntry(
                                            activePreset.id,
                                            entry.id,
                                            { enabled: e.target.checked },
                                          )
                                        }
                                        className="h-3.5 w-3.5 accent-blue-600"
                                      />
                                    </td>
                                    <td className="px-2 py-1">
                                      <input
                                        type="text"
                                        value={entry.pattern}
                                        placeholder="如 Facebook"
                                        onChange={(e) =>
                                          handleUpdatePresetDictEntry(
                                            activePreset.id,
                                            entry.id,
                                            { pattern: e.target.value },
                                          )
                                        }
                                        className="h-7 w-full rounded border border-slate-200 px-2 text-xs focus:border-blue-600 focus:outline-none"
                                      />
                                    </td>
                                    <td className="px-2 py-1">
                                      <input
                                        type="text"
                                        value={entry.replacement}
                                        placeholder="替换读音"
                                        onChange={(e) =>
                                          handleUpdatePresetDictEntry(
                                            activePreset.id,
                                            entry.id,
                                            { replacement: e.target.value },
                                          )
                                        }
                                        className="font-myanmar h-7 w-full rounded border border-slate-200 px-2 text-xs focus:border-blue-600 focus:outline-none"
                                      />
                                    </td>
                                    <td className="px-1.5 py-1 text-center">
                                      <input
                                        type="checkbox"
                                        checked={entry.isRegex}
                                        onChange={(e) =>
                                          handleUpdatePresetDictEntry(
                                            activePreset.id,
                                            entry.id,
                                            { isRegex: e.target.checked },
                                          )
                                        }
                                        className="h-3.5 w-3.5 accent-blue-600"
                                      />
                                    </td>
                                    <td className="px-1.5 py-1 text-center">
                                      <input
                                        type="checkbox"
                                        checked={entry.caseSensitive}
                                        onChange={(e) =>
                                          handleUpdatePresetDictEntry(
                                            activePreset.id,
                                            entry.id,
                                            { caseSensitive: e.target.checked },
                                          )
                                        }
                                        className="h-3.5 w-3.5 accent-blue-600"
                                      />
                                    </td>
                                    <td className="px-2 py-1">
                                      <input
                                        type="text"
                                        value={entry.notes ?? ''}
                                        onChange={(e) =>
                                          handleUpdatePresetDictEntry(
                                            activePreset.id,
                                            entry.id,
                                            { notes: e.target.value },
                                          )
                                        }
                                        className="h-7 w-full rounded border border-slate-200 px-2 text-xs text-slate-600 focus:border-blue-600 focus:outline-none"
                                      />
                                    </td>
                                    <td className="px-1.5 py-1 text-center">
                                      <button
                                        type="button"
                                        onClick={() =>
                                          handleDeletePresetDictEntry(
                                            activePreset.id,
                                            entry.id,
                                          )
                                        }
                                        aria-label="删除预设词条"
                                        className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
                                      >
                                        <Trash2 className="h-3.5 w-3.5" />
                                      </button>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="flex h-full items-center justify-center text-xs text-slate-400">
                      请选择或新建一个字幕语种预设
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* TAB 3: Multi-Browser Scheduling & Concat Strategy */}
            {activeTab === 'automation' && (
              <div className="space-y-5">
                <section className="space-y-3">
                  <h3 className="text-xs font-semibold text-slate-900">
                    多浏览器桥接与拉模型调度参数
                  </h3>
                  <div className="grid grid-cols-3 gap-3 rounded-md border border-slate-200 bg-slate-50/70 p-3.5">
                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-slate-600">
                        本地扩展桥接端口 (127.0.0.1)
                      </span>
                      <input
                        type="number"
                        min={1024}
                        max={65535}
                        value={draft.bridgePort}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            bridgePort: Math.max(
                              1024,
                              Math.min(65535, Number(e.target.value) || 18788),
                            ),
                          }))
                        }
                        className="font-mono-tabular h-8 w-full rounded-md border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                      />
                    </label>

                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-slate-600">
                        单浏览器最大并发段数
                      </span>
                      <input
                        type="number"
                        min={1}
                        max={4}
                        value={draft.maxConcurrentPerBrowser}
                        onChange={e => {
                          const count = Math.min(4, Math.max(1, Math.floor(Number(e.target.value) || 1)));
                          setDraft(prev => ({ ...prev, maxConcurrentPerBrowser: count }));
                        }}
                        className="font-mono-tabular h-8 w-full rounded-md border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                      />
                    </label>

                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-slate-600">
                        触发平台限额冷却时长（分钟）
                      </span>
                      <input
                        type="number"
                        min={1}
                        max={180}
                        value={draft.cooldownMinutesOnLimit}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            cooldownMinutesOnLimit: Math.max(
                              1,
                              Math.min(180, Number(e.target.value) || 15),
                            ),
                          }))
                        }
                        className="font-mono-tabular h-8 w-full rounded-md border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                      />
                    </label>

                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-slate-600">同一浏览器 Flow 任务结束后等待（秒）</span>
                      <input type="number" min={0} max={300} value={draft.flowRestSeconds ?? 0}
                        onChange={e => {
                          const seconds = Math.min(300, Math.max(0, Math.floor(Number(e.target.value) || 0)));
                          setDraft(prev => ({ ...prev, flowRestSeconds: seconds }));
                        }}
                        className="font-mono-tabular h-8 w-full rounded-md border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none" />
                      <span className="text-[11px] text-slate-500">0 到 300 秒。设为 0 不额外等待。</span>
                    </label>
                    <label className="space-y-1 text-xs text-slate-700">
                      <span className="flex items-center gap-2 font-medium">
                        <input type="checkbox" checked={draft.flowManualSubmit ?? false}
                          onChange={e => {
                            const checked = e.target.checked;
                            setDraft(prev => ({ ...prev, flowManualSubmit: checked }));
                          }} />
                        Flow 手动提交
                      </span>
                      <span className="block text-[11px] leading-5 text-slate-500">
                        逐段准备素材。请核对模型和积分，90 秒内在 Flow 点击一次生成。未确认时暂停该段，不会自动补点。
                      </span>
                    </label>
                  </div>
                </section>

                <section className="space-y-2.5 border-t border-slate-200 pt-4">
                  <h3 className="text-xs font-semibold text-slate-900">
                    长视频 FFmpeg 拼接策略
                  </h3>
                  <div className="grid grid-cols-2 gap-3">
                    <label
                      className={`cursor-pointer rounded-md border p-3 transition-colors ${
                        draft.concatStrategy === 'smart_dual'
                          ? 'border-blue-600 bg-blue-50/50'
                          : 'border-slate-200 bg-white hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="radio"
                          name="concatStrategy"
                          checked={draft.concatStrategy === 'smart_dual'}
                          onChange={() =>
                            setDraft((prev) => ({
                              ...prev,
                              concatStrategy: 'smart_dual',
                            }))
                          }
                          className="accent-blue-600"
                        />
                        <span className="text-xs font-semibold text-slate-900">
                          智能双模式（推荐）
                        </span>
                      </div>
                      <p className="mt-1 pl-5 text-[11.5px] leading-relaxed text-slate-500">
                        同规格片段极速无损直拼（-c copy）；跨模型/异规格或缺失音轨时自动切换标准重编码。
                      </p>
                    </label>

                    <label
                      className={`cursor-pointer rounded-md border p-3 transition-colors ${
                        draft.concatStrategy === 'always_reencode'
                          ? 'border-blue-600 bg-blue-50/50'
                          : 'border-slate-200 bg-white hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="radio"
                          name="concatStrategy"
                          checked={draft.concatStrategy === 'always_reencode'}
                          onChange={() =>
                            setDraft((prev) => ({
                              ...prev,
                              concatStrategy: 'always_reencode',
                            }))
                          }
                          className="accent-blue-600"
                        />
                        <span className="text-xs font-semibold text-slate-900">
                          始终标准重编
                        </span>
                      </div>
                      <p className="mt-1 pl-5 text-[11.5px] leading-relaxed text-slate-500">
                        全部片段统一缩放填充、统一帧率与 yuv420p 及 48kHz AAC 音轨，兼容性最强。
                      </p>
                    </label>
                  </div>
                </section>

                <section className="space-y-2.5 border-t border-slate-200 pt-4">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <h3 className="text-xs font-semibold text-slate-900">
                        拼接自动裁除首尾长静音
                      </h3>
                      <p className="text-[11px] text-slate-500">
                        生成片段开头/结尾常有约 0.5~1s 空白停顿，拼接时自动收紧并保留自然呼吸气口，使成片紧凑流畅
                      </p>
                    </div>
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-slate-800">
                      <input
                        type="checkbox"
                        checked={draft.silenceTrim.enabledOnConcat}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            silenceTrim: {
                              ...prev.silenceTrim,
                              enabledOnConcat: e.target.checked,
                            },
                          }))
                        }
                        className="h-4 w-4 accent-blue-600"
                      />
                      <span>拼接时自动裁剪首尾静音</span>
                    </label>
                  </div>
                  <div className="grid grid-cols-4 gap-3 rounded-md border border-slate-200 bg-white p-3">
                    <label className="space-y-1">
                      <span className="block text-[11px] font-medium text-slate-600">
                        人声阈值 (dBFS)
                      </span>
                      <input
                        type="number"
                        min={-60}
                        max={-10}
                        value={draft.silenceTrim.thresholdDb}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            silenceTrim: {
                              ...prev.silenceTrim,
                              thresholdDb: Number(e.target.value) || -34,
                            },
                          }))
                        }
                        className="font-mono-tabular h-7 w-full rounded border border-slate-300 px-2 text-xs text-slate-900"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="block text-[11px] font-medium text-slate-600">
                        句首保留气口 (ms)
                      </span>
                      <input
                        type="number"
                        min={0}
                        max={1000}
                        step={10}
                        value={draft.silenceTrim.headPadMs}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            silenceTrim: {
                              ...prev.silenceTrim,
                              headPadMs: Math.max(0, Number(e.target.value) || 0),
                            },
                          }))
                        }
                        className="font-mono-tabular h-7 w-full rounded border border-slate-300 px-2 text-xs text-slate-900"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="block text-[11px] font-medium text-slate-600">
                        句尾保留气口 (ms)
                      </span>
                      <input
                        type="number"
                        min={0}
                        max={1000}
                        step={10}
                        value={draft.silenceTrim.tailPadMs}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            silenceTrim: {
                              ...prev.silenceTrim,
                              tailPadMs: Math.max(0, Number(e.target.value) || 0),
                            },
                          }))
                        }
                        className="font-mono-tabular h-7 w-full rounded border border-slate-300 px-2 text-xs text-slate-900"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="block text-[11px] font-medium text-slate-600">
                        最短触发静音 (ms)
                      </span>
                      <input
                        type="number"
                        min={50}
                        max={3000}
                        step={50}
                        value={draft.silenceTrim.minTrimSilenceMs}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            silenceTrim: {
                              ...prev.silenceTrim,
                              minTrimSilenceMs: Math.max(50, Number(e.target.value) || 250),
                            },
                          }))
                        }
                        className="font-mono-tabular h-7 w-full rounded border border-slate-300 px-2 text-xs text-slate-900"
                      />
                    </label>
                  </div>
                </section>

                <section className="space-y-2.5 border-t border-slate-200 pt-4">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <h3 className="text-xs font-semibold text-slate-900">
                        文案与音频核对
                      </h3>
                      <p className="text-[11px] text-slate-500">
                        黄色提示对齐或语速异常，红色提示疑似漏读。两种提示都不影响合并，可试听后自行重跑。
                      </p>
                    </div>
                  </div>
                  <div className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
                    <label className="flex cursor-pointer items-center justify-between gap-4 px-3.5 py-2.5">
                      <div>
                        <div className="text-xs font-medium text-slate-800">
                          提示词注入立即开口指令，减少开头静音
                        </div>
                        <div className="text-[11px] text-slate-500">
                          在非自定义提示词的片段渲染时附带从 0.0 秒立即清晰开口的约束（不修改用户手动覆写提示词）
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        data-testid="setting-prompt-immediate-speech"
                        checked={draft.promptImmediateSpeechEnabled ?? true}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            promptImmediateSpeechEnabled: e.target.checked,
                          }))
                        }
                        className="h-4 w-4 shrink-0 accent-blue-600"
                      />
                    </label>

                    <label className="flex cursor-pointer items-center justify-between gap-4 px-3.5 py-2.5">
                      <div>
                        <div className="text-xs font-medium text-slate-800">
                          启用少读/截断自动检测
                        </div>
                        <div className="text-[11px] text-slate-500">
                          片段下载后结合 Silero VAD、能量包络与语速预期时长自动检测句尾截断或漏词
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        data-testid="setting-speech-qa-enabled"
                        checked={draft.speechQa.enabled}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            speechQa: {
                              ...prev.speechQa,
                              enabled: e.target.checked,
                            },
                          }))
                        }
                        className="h-4 w-4 shrink-0 accent-blue-600"
                      />
                    </label>

                    <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                      <div>
                        <div className="text-xs font-medium text-slate-800">
                          疑似漏读时补跑一次
                        </div>
                        <div className="text-[11px] text-slate-500">
                          未检测到有效人声、语音明显不足或疑似截尾时，最多补跑一次。补跑可能消耗积分，失败时保留原片。
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        aria-label="疑似漏读时补跑一次"
                        data-testid="setting-speech-qa-max-retries"
                        disabled={!draft.speechQa.enabled}
                        checked={draft.speechQa.maxQaRetries > 0}
                        onChange={(e) => {
                          const maxQaRetries = e.target.checked ? 1 : 0;
                          setDraft(prev => ({ ...prev, speechQa: { ...prev.speechQa, maxQaRetries } }));
                        }}
                        className="h-4 w-4 accent-blue-600"
                      />
                    </div>

                    <label className="flex cursor-pointer items-center justify-between gap-4 px-3.5 py-2.5">
                      <div>
                        <div className="text-xs font-medium text-slate-800">
                          缅甸语启用 MMS 强对齐复核
                        </div>
                        <div className="text-[11px] text-slate-500">
                          离线核对缅甸语文案和人声，辅助区分语速快和疑似漏读。
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        data-testid="setting-speech-qa-mms-verify"
                        disabled={!draft.speechQa.enabled}
                        checked={draft.speechQa.autoUseMmsVerify}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            speechQa: {
                              ...prev.speechQa,
                              autoUseMmsVerify: e.target.checked,
                            },
                          }))
                        }
                        className="h-4 w-4 shrink-0 accent-blue-600 disabled:opacity-50"
                      />
                    </label>

                    <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                      <div>
                        <div className="text-xs font-medium text-slate-800">
                          MMS 最低对齐置信度阈值
                        </div>
                        <div className="text-[11px] text-slate-500">
                          低于阈值时标黄并保留视频。仅对齐分低不会触发补跑（推荐 0.55）。
                        </div>
                      </div>
                      <input
                        type="number"
                        data-testid="setting-speech-qa-min-mms-confidence"
                        min={0.3}
                        max={0.85}
                        step={0.01}
                        disabled={
                          !draft.speechQa.enabled || !draft.speechQa.autoUseMmsVerify
                        }
                        value={draft.speechQa.minMmsConfidence}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const clamped = Number.isFinite(raw)
                            ? Number(Math.max(0.3, Math.min(0.85, raw)).toFixed(2))
                            : 0.55;
                          setDraft((prev) => ({
                            ...prev,
                            speechQa: {
                              ...prev.speechQa,
                              minMmsConfidence: clamped,
                            },
                          }));
                        }}
                        className="font-mono-tabular h-7 w-20 rounded border border-slate-300 px-2 text-right text-xs text-slate-900 disabled:bg-slate-100 disabled:text-slate-400"
                      />
                    </div>
                  </div>
                </section>

                <section className="space-y-2.5 border-t border-slate-200 pt-4">
                  <h3 className="text-xs font-semibold text-slate-900">
                    溢出接力与零垃圾清理规则
                  </h3>
                  <div className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
                    <label className="flex cursor-pointer items-center justify-between gap-4 px-3.5 py-2.5">
                      <div>
                        <div className="text-xs font-medium text-slate-800">
                          Vids 全池受限时允许转由 Flow 账号接力
                        </div>
                        <div className="text-[11px] text-slate-500">
                          仅在所有 Vids 浏览器处于限额冷却时启用，自动改由余额充足的 Flow 窗口补齐剩余分镜
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={draft.allowVidsOverflowToFlow}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            allowVidsOverflowToFlow: e.target.checked,
                          }))
                        }
                        className="h-4 w-4 shrink-0 accent-blue-600"
                      />
                    </label>

                    <label className="flex cursor-pointer items-center justify-between gap-4 px-3.5 py-2.5">
                      <div>
                        <div className="text-xs font-medium text-slate-800">
                          任务结束或断开时自动关闭插件新建的临时标签页
                        </div>
                        <div className="text-[11px] text-slate-500">
                          只关闭扩展创建的工作页并解绑 debugger，绝不触碰你自己的其他标签页
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={draft.closeTempTabsOnFinish}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            closeTempTabsOnFinish: e.target.checked,
                          }))
                        }
                        className="h-4 w-4 shrink-0 accent-blue-600"
                      />
                    </label>

                    <label className="flex cursor-pointer items-center justify-between gap-4 px-3.5 py-2.5">
                      <div>
                        <div className="text-xs font-medium text-slate-800">
                          应用退出时自动清理临时转码与试听缓存
                        </div>
                        <div className="text-[11px] text-slate-500">
                          自动删除临时 concat 清单、.part 文件与中间音频缓存，保持磁盘洁净
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={draft.cleanTempFilesOnExit}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            cleanTempFilesOnExit: e.target.checked,
                          }))
                        }
                        className="h-4 w-4 shrink-0 accent-blue-600"
                      />
                    </label>
                  </div>
                </section>

                <section className="space-y-2 border-t border-slate-200 pt-4">
                  <h3 className="text-xs font-semibold text-slate-900">
                    默认成品输出目录
                  </h3>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={draft.defaultOutputDir}
                      onChange={(e) =>
                        setDraft((prev) => ({
                          ...prev,
                          defaultOutputDir: e.target.value,
                        }))
                      }
                      placeholder="留空则默认保存在应用工作区输出目录"
                      className="font-mono-tabular h-8 flex-1 rounded-md border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => void handlePickOutputDir()}
                      className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <FolderOpen className="h-3.5 w-3.5 text-slate-500" />
                      <span>选择目录</span>
                    </button>
                  </div>
                </section>
              </div>
            )}

            {/* TAB 4: Offline Component Center (Official Sources ONLY!) */}
            {activeTab === 'components' && (
              <div className="space-y-5">
                {/* Official-source-only policy banner */}
                <div className="flex items-start gap-2.5 rounded-md border border-blue-200 bg-blue-50/70 p-3 text-xs text-blue-950">
                  <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-blue-600" />
                  <p className="leading-relaxed">
                    所有离线组件仅从官方源直连（HuggingFace 官方 / GitHub BtbN 官方 Release），不经过任何第三方中转，自动继承系统代理，并自动复用本机已有组件。
                  </p>
                </div>

                {/* Live download progress bar */}
                {components.downloading && (
                  <div className="space-y-2 rounded-md border border-blue-200 bg-white p-3">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2 font-medium text-blue-700">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>{components.downloadingLabel || '正在从官方源下载并校验组件...'}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono-tabular font-semibold text-blue-700">
                          {Math.round(components.downloadProgress)}%
                        </span>
                        <button
                          type="button"
                          onClick={() => void onCancelComponentsDownload()}
                          className="rounded border border-red-200 bg-red-50 px-2 py-0.5 text-[11px] font-medium text-red-700 hover:bg-red-100"
                        >
                          取消下载
                        </button>
                      </div>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
                      <div
                        className="h-full rounded-full bg-blue-600 transition-all duration-200"
                        style={{
                          width: `${Math.max(3, Math.min(100, components.downloadProgress))}%`,
                        }}
                      />
                    </div>
                  </div>
                )}

                {components.error && !components.downloading && (
                  <div className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
                    <span>{components.error}</span>
                  </div>
                )}

                {/* 4 Component Status Cards */}
                <div className="grid grid-cols-2 gap-3">
                  <ComponentCard
                    title="FFmpeg"
                    subtitle="BtbN GitHub 官方 Release · 音频解码与双模无损/标准视频拼接"
                    item={components.ffmpeg}
                  />
                  <ComponentCard
                    title="ffprobe"
                    subtitle="BtbN GitHub 官方 Release · 片段质检、流参数探测与时长校验"
                    item={components.ffprobe}
                  />
                  <ComponentCard
                    title="Meta MMS-FA INT8 (+ vocab.json)"
                    subtitle="HuggingFace 官方 · 1,130 语种离线强制对齐模型"
                    item={components.mmsFa}
                    extraBadge={components.mmsFa.vocabExists ? 'vocab 就绪' : '缺 vocab'}
                  />
                  <ComponentCard
                    title="Silero VAD v5"
                    subtitle="HuggingFace 官方 · 离线人声活动端点检测模型"
                    item={components.sileroVad}
                  />
                </div>

                {/* Download & Local Import Actions */}
                <div className="flex flex-wrap items-center gap-2 rounded-md border border-slate-200 bg-slate-50 p-3">
                  <button
                    type="button"
                    disabled={components.downloading}
                    onClick={() => void onDownloadComponents('all')}
                    className="flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>一键下载缺失组件</span>
                  </button>
                  <button
                    type="button"
                    disabled={components.downloading}
                    onClick={() => void onDownloadComponents('models')}
                    className="flex h-8 items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                  >
                    <span>仅下载模型</span>
                  </button>
                  <button
                    type="button"
                    disabled={components.downloading}
                    onClick={() => void onDownloadComponents('ffmpeg')}
                    className="flex h-8 items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                  >
                    <span>仅下载 FFmpeg</span>
                  </button>
                  {components.downloading && (
                    <button
                      type="button"
                      onClick={() => void onCancelComponentsDownload()}
                      className="flex h-8 items-center gap-1 rounded-md border border-red-200 bg-white px-2.5 text-xs font-medium text-red-600 hover:bg-red-50"
                    >
                      <span>取消下载</span>
                    </button>
                  )}
                  <div className="mx-0.5 h-5 w-px bg-slate-200" />
                  <button
                    type="button"
                    disabled={components.downloading}
                    onClick={() => void onImportLocalModels()}
                    className="flex h-8 items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                  >
                    <FolderOpen className="h-3.5 w-3.5 text-slate-500" />
                    <span>手动导入本地模型目录</span>
                  </button>
                  <button
                    type="button"
                    disabled={components.downloading}
                    onClick={() => void onImportLocalFfmpeg()}
                    className="flex h-8 items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                  >
                    <FolderOpen className="h-3.5 w-3.5 text-slate-500" />
                    <span>手动导入本地 FFmpeg 目录</span>
                  </button>
                  <button
                    type="button"
                    disabled={components.downloading}
                    onClick={() => void onRefreshComponents()}
                    className="ml-auto flex h-8 items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-50"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>重新校验</span>
                  </button>
                </div>

                {/* Compute Device, Alignment Preset & SRT Export Defaults */}
                <div className="grid grid-cols-2 gap-4 border-t border-slate-200 pt-4">
                  <div className="space-y-3 rounded-md border border-slate-200 bg-white p-3.5">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900">
                        <Cpu className="h-3.5 w-3.5 text-blue-600" />
                        <span>推理加速设备与对齐预设</span>
                      </div>
                      {components.activeExecutionProvider && (
                        <span className="font-mono-tabular inline-flex items-center gap-1 rounded bg-emerald-50 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-700">
                          <CheckCircle2 className="h-3 w-3" />
                          {components.activeExecutionProvider.toUpperCase()}
                        </span>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <span className="text-[11px] font-medium text-slate-600">
                        MMS-FA 推理设备
                      </span>
                      <div className="grid grid-cols-2 gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            setDraft((prev) => ({
                              ...prev,
                              alignment: { ...prev.alignment, computeDevice: 'auto' },
                            }))
                          }
                          className={`rounded-md border px-2 py-1.5 text-left text-[11.5px] font-medium transition-colors ${
                            draft.alignment.computeDevice === 'auto'
                              ? 'border-blue-600 bg-blue-50 text-blue-700'
                              : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                          }`}
                        >
                          自动（Win 优先 DirectML，macOS 默认 CPU）
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setDraft((prev) => ({
                              ...prev,
                              alignment: { ...prev.alignment, computeDevice: 'cpu' },
                            }))
                          }
                          className={`rounded-md border px-2 py-1.5 text-left text-[11.5px] font-medium transition-colors ${
                            draft.alignment.computeDevice === 'cpu'
                              ? 'border-blue-600 bg-blue-50 text-blue-700'
                              : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                          }`}
                        >
                          仅使用 CPU
                        </button>
                      </div>
                    </div>

                    <label className="block space-y-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="font-medium text-slate-600">
                          系统保留 CPU 核心数（避免批量对齐卡顿）
                        </span>
                        <span className="font-mono-tabular font-semibold text-slate-900">
                          {draft.alignment.reservedCpuCores} 核
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={16}
                        step={1}
                        value={draft.alignment.reservedCpuCores}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            alignment: {
                              ...prev.alignment,
                              reservedCpuCores: Number(e.target.value),
                            },
                          }))
                        }
                        className="w-full accent-blue-600"
                      />
                    </label>

                    <div className="space-y-1.5">
                      <span className="text-[11px] font-medium text-slate-600">
                        边界贴合预设
                      </span>
                      <div className="inline-flex rounded-md border border-slate-200 bg-slate-100 p-0.5">
                        <button
                          type="button"
                          onClick={() =>
                            setDraft((prev) => ({
                              ...prev,
                              alignment: {
                                ...ALIGNMENT_PRESETS.smooth,
                                computeDevice: prev.alignment.computeDevice,
                                reservedCpuCores: prev.alignment.reservedCpuCores,
                                ignoreParenthesizedNotes:
                                  prev.alignment.ignoreParenthesizedNotes,
                              },
                            }))
                          }
                          className={`rounded px-3 py-1 text-xs font-medium ${
                            draft.alignment.preset === 'smooth'
                              ? 'bg-white text-blue-700 shadow-xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          流畅模式
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setDraft((prev) => ({
                              ...prev,
                              alignment: {
                                ...ALIGNMENT_PRESETS.tight,
                                computeDevice: prev.alignment.computeDevice,
                                reservedCpuCores: prev.alignment.reservedCpuCores,
                                ignoreParenthesizedNotes:
                                  prev.alignment.ignoreParenthesizedNotes,
                              },
                            }))
                          }
                          className={`rounded px-3 py-1 text-xs font-medium ${
                            draft.alignment.preset === 'tight'
                              ? 'bg-white text-blue-700 shadow-xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          紧凑模式
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* SRT Export Defaults */}
                  <div className="space-y-3 rounded-md border border-slate-200 bg-white p-3.5">
                    <div className="text-xs font-semibold text-slate-900">
                      SRT 字幕导出默认规范
                    </div>

                    <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-slate-700">
                      <span>写入 UTF-8 BOM（兼容 Premiere / 剪映防乱码）</span>
                      <input
                        type="checkbox"
                        checked={draft.export.utf8Bom}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            export: { ...prev.export, utf8Bom: e.target.checked },
                          }))
                        }
                        className="h-4 w-4 accent-blue-600"
                      />
                    </label>

                    <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-slate-700">
                      <span>长句自动两行平衡换行</span>
                      <input
                        type="checkbox"
                        checked={draft.export.autoWrapLines}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            export: { ...prev.export, autoWrapLines: e.target.checked },
                          }))
                        }
                        className="h-4 w-4 accent-blue-600"
                      />
                    </label>

                    <label className="flex items-center justify-between gap-2 text-xs text-slate-700">
                      <span>单行自动换行阈值（音节数）</span>
                      <input
                        type="number"
                        min={4}
                        max={32}
                        value={draft.export.maxLineSyllables}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            export: {
                              ...prev.export,
                              maxLineSyllables: Math.max(
                                4,
                                Math.min(32, Number(e.target.value) || 8),
                              ),
                            },
                          }))
                        }
                        className="font-mono-tabular h-7 w-16 rounded border border-slate-300 px-2 text-right text-xs focus:border-blue-600 focus:outline-none"
                      />
                    </label>

                    <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-slate-700">
                      <span>导出时自动覆盖同名 SRT 文件</span>
                      <input
                        type="checkbox"
                        checked={draft.export.overwriteExisting}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            export: {
                              ...prev.export,
                              overwriteExisting: e.target.checked,
                            },
                          }))
                        }
                        className="h-4 w-4 accent-blue-600"
                      />
                    </label>

                    <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-slate-700">
                      <span>对齐时忽略括号内舞台注释</span>
                      <input
                        type="checkbox"
                        checked={draft.alignment.ignoreParenthesizedNotes}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            alignment: {
                              ...prev.alignment,
                              ignoreParenthesizedNotes: e.target.checked,
                            },
                          }))
                        }
                        className="h-4 w-4 accent-blue-600"
                      />
                    </label>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between border-t border-slate-200 bg-slate-50 px-5 py-3">
          <span className="text-[11.5px] text-slate-500">
            所有配置实时持久化至本地 SQLite，完全离线运行。
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="h-8 rounded-md border border-slate-200 bg-white px-3.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              取消
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-4 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-60"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>保存设置</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
