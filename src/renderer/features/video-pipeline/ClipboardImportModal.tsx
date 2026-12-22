import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ClipboardPaste,
  Image as ImageIcon,
  Loader2,
  Plus,
  RefreshCw,
  Table2,
  Trash2,
  X,
} from 'lucide-react';
import type { ImportClipboardProjectsRequest } from '../../../shared/api-contract';
import {
  parseGoogleSheetsClipboardRich,
  type ParsedClipboardCell,
} from '../../../shared/clipboard-parser';
import {
  findModelSpec,
  type AspectRatio,
  type ModelId,
  type PlatformId,
  type VideoResolution,
} from '../../../shared/platform-models';
import type { ClipboardColumnMapping, StudioSettings } from '../../../shared/types';
import { getLanguagePack } from '../../../domain/language-packs/registry';
import { splitScriptIntoSegments } from '../../../domain/script-splitter';
import { formatApproxSec, formatCredits } from '../../lib/format';

interface ClipboardImportModalProps {
  open: boolean;
  onClose: () => void;
  settings: StudioSettings;
  onImport: (req: ImportClipboardProjectsRequest) => Promise<void>;
}

interface EditableImportRow {
  id: string;
  name: string;
  rawScript: string;
  imageSourcesText: string;
}

interface PreviewRow {
  id: string;
  name: string;
  rawScript: string;
  imageSourcesText: string;
  imageSources: string[];
  segmentCount: number;
  durationSec: number;
  credits: number;
}

function parseImageSourcesText(raw: string): string[] {
  return raw
    .split(/[\n,;，；\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function ClipboardImportModal({
  open,
  onClose,
  settings,
  onImport,
}: ClipboardImportModalProps) {
  const [rawHtml, setRawHtml] = useState('');
  const [rawPlain, setRawPlain] = useState('');
  const [mapping, setMapping] = useState<ClipboardColumnMapping>(
    settings.clipboardMapping,
  );
  const [platform, setPlatform] = useState<PlatformId>(settings.defaultPlatform);
  const [resolution, setResolution] = useState<VideoResolution>(
    settings.defaultResolution,
  );
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>(
    settings.defaultAspectRatio || '9:16',
  );
  const [templateId, setTemplateId] = useState<string>(
    settings.templates.find((t) => t.isDefault)?.id ??
      settings.templates[0]?.id ??
      'tpl_my_general',
  );
  const [editableRows, setEditableRows] = useState<EditableImportRow[]>([]);
  const [importing, setImporting] = useState(false);

  const effectiveModelId: ModelId =
    platform === 'vids' ? 'vids_default' : settings.flowPrimaryModelId;

  const flowPrimaryModelLabel = useMemo(
    () =>
      settings.modelSpecs.find((m) => m.id === settings.flowPrimaryModelId)
        ?.displayName ?? settings.flowPrimaryModelId,
    [settings.modelSpecs, settings.flowPrimaryModelId],
  );

  const readSystemClipboard = useCallback(async () => {
    try {
      if (window.studioBridge?.readClipboard) {
        const clip = await window.studioBridge.readClipboard();
        setRawHtml(clip.html ?? '');
        setRawPlain(clip.plain ?? '');
        return;
      }
      if (navigator.clipboard?.readText) {
        const txt = await navigator.clipboard.readText();
        setRawHtml('');
        setRawPlain(txt);
      }
    } catch {
      // Allow manual Ctrl+V paste into textarea
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setPlatform(settings.defaultPlatform);
    setResolution(settings.defaultResolution);
    setAspectRatio(settings.defaultAspectRatio || '9:16');
    setTemplateId(
      settings.templates.find((t) => t.isDefault)?.id ??
        settings.templates[0]?.id ??
        'tpl_my_general',
    );
    setMapping({ ...settings.clipboardMapping });
    void readSystemClipboard();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, settings, readSystemClipboard, onClose]);

  const parsedMatrix = useMemo<ParsedClipboardCell[][]>(() => {
    return parseGoogleSheetsClipboardRich({ html: rawHtml, plain: rawPlain });
  }, [rawHtml, rawPlain]);

  const maxColumns = useMemo(() => {
    let cols = 0;
    for (const row of parsedMatrix) {
      if (row.length > cols) cols = row.length;
    }
    return cols;
  }, [parsedMatrix]);

  // Populate editable 3-column rows whenever clipboard content or column mapping changes
  useEffect(() => {
    const startIdx = mapping.hasHeaderRow ? 1 : 0;
    const nextRows: EditableImportRow[] = [];
    for (let i = startIdx; i < parsedMatrix.length; i++) {
      const row = parsedMatrix[i];
      if (!row) continue;

      const effNameCol = maxColumns === 1 ? -1 : mapping.nameCol;
      const effScriptCol = maxColumns === 1 ? 0 : mapping.scriptCol;
      const effImageCol = maxColumns === 1 ? -1 : mapping.imageCol;

      const scriptCell = effScriptCol >= 0 ? row[effScriptCol] : undefined;
      const rawScript = (scriptCell?.text ?? '').trim();
      const nameCell = effNameCol >= 0 ? row[effNameCol] : undefined;
      const imgCell = effImageCol >= 0 ? row[effImageCol] : undefined;

      const imageSources = imgCell ? [...imgCell.links] : [];
      if (!rawScript && imageSources.length === 0 && !(nameCell?.text ?? '').trim()) {
        continue;
      }

      nextRows.push({
        id: `clip-${i}`,
        name: (nameCell?.text ?? '').trim() || `表格项目 #${nextRows.length + 1}`,
        rawScript,
        imageSourcesText: imageSources.join('\n'),
      });
    }
    setEditableRows(nextRows);
  }, [parsedMatrix, mapping, maxColumns]);

  const activeModelSpec = useMemo(
    () => findModelSpec(effectiveModelId, settings.modelSpecs),
    [effectiveModelId, settings.modelSpecs],
  );

  const langPack = useMemo(
    () => getLanguagePack(settings.defaultLanguageId),
    [settings.defaultLanguageId],
  );

  const previewRows = useMemo<PreviewRow[]>(() => {
    return editableRows.map((row, idx) => {
      const imageSources = parseImageSourcesText(row.imageSourcesText);
      const split = splitScriptIntoSegments({
        rawScript: row.rawScript,
        languageId: settings.defaultLanguageId,
        maxSyllablesPerSegment: langPack.defaultMaxSyllablesPerSegment,
        syllablesPerSec: langPack.defaultSyllablesPerSec,
        modelSpec: activeModelSpec,
        resolution,
        outputsPerPrompt: 1,
        customSpecs: settings.modelSpecs,
      });

      return {
        id: row.id,
        name: row.name.trim() || `表格项目 #${idx + 1}`,
        rawScript: row.rawScript,
        imageSourcesText: row.imageSourcesText,
        imageSources,
        segmentCount: split.segments.length,
        durationSec: split.estimatedTotalDurationSec,
        credits: split.estimatedTotalCredits,
      };
    });
  }, [
    editableRows,
    settings.defaultLanguageId,
    settings.modelSpecs,
    langPack,
    activeModelSpec,
    resolution,
  ]);

  const totals = useMemo(() => {
    return previewRows.reduce(
      (acc, r) => ({
        segments: acc.segments + r.segmentCount,
        durationSec: acc.durationSec + r.durationSec,
        credits: acc.credits + r.credits,
        images: acc.images + r.imageSources.length,
      }),
      { segments: 0, durationSec: 0, credits: 0, images: 0 },
    );
  }, [previewRows]);

  if (!open) return null;

  const handlePlatformChange = (nextPlatform: PlatformId) => {
    setPlatform(nextPlatform);
    if (nextPlatform === 'vids') {
      setResolution('720p');
    }
  };

  const handleUpdateEditableRow = (
    id: string,
    patch: Partial<EditableImportRow>,
  ) => {
    setEditableRows((prev) =>
      prev.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    );
  };

  const handleAddBlankRow = () => {
    setEditableRows((prev) => [
      ...prev,
      {
        id: `manual-${Date.now()}-${prev.length}`,
        name: `表格项目 #${prev.length + 1}`,
        rawScript: '',
        imageSourcesText: '',
      },
    ]);
  };

  const handleRemoveEditableRow = (id: string) => {
    setEditableRows((prev) => prev.filter((row) => row.id !== id));
  };

  const handleManualPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const html = e.clipboardData.getData('text/html');
    const plain = e.clipboardData.getData('text/plain');
    if (html || plain) {
      e.preventDefault();
      setRawHtml(html);
      setRawPlain(plain);
    }
  };

  const handleConfirmImport = async () => {
    const validRows = previewRows.filter(
      (r) => r.rawScript.trim().length > 0 || r.imageSources.length > 0,
    );
    if (validRows.length === 0) return;
    setImporting(true);
    try {
      await onImport({
        rows: validRows.map((r) => ({
          name: r.name,
          rawScript: r.rawScript,
          imageSources: r.imageSources.length > 0 ? r.imageSources : undefined,
        })),
        mapping,
        platform,
        modelId: effectiveModelId,
        resolution,
        aspectRatio,
        templateId,
        languageId: settings.defaultLanguageId,
        maxSyllablesPerSegment: langPack.defaultMaxSyllablesPerSegment,
        syllablesPerSec: langPack.defaultSyllablesPerSec,
      });
      onClose();
    } finally {
      setImporting(false);
    }
  };

  const colOptions = Array.from({ length: Math.max(1, maxColumns) }, (_, idx) => {
    const headerSample = parsedMatrix[0]?.[idx]?.text?.slice(0, 14) ?? '';
    return {
      idx,
      label: `第 ${idx + 1} 列${headerSample ? ` (${headerSample})` : ''}`,
    };
  });

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-900/35 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="从 Google 表格 / Excel 剪贴板批量导入"
        className="flex h-[82vh] w-full max-w-4xl flex-col overflow-hidden rounded-lg border border-slate-200 bg-white shadow-2xl"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-md border border-blue-200 bg-blue-50 text-blue-600">
              <Table2 className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                粘贴批量导入（Google 表格 / Excel）
              </h2>
              <p className="text-[11.5px] text-slate-500">
                自动解析 HTML 单元格超链接与 RFC-4180 多行引号文案，确认列映射后一键批量建项
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void readSystemClipboard()}
              className="flex h-8 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <RefreshCw className="h-3.5 w-3.5 text-slate-500" />
              <span>重新读取剪贴板</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭"
              className="flex h-8 w-8 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-900"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-hidden p-5">
          {/* Paste input area */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-700">
                剪贴板原始数据（可直接在此处按 Ctrl+V 或 ⌘V 重新粘贴）
              </span>
              <span className="font-mono-tabular text-[11px] text-slate-500">
                检测到 {parsedMatrix.length} 行 × {maxColumns} 列
                {rawHtml ? ' · 已含富文本超链接' : ''}
              </span>
            </div>
            <textarea
              rows={3}
              value={rawPlain}
              onPaste={handleManualPaste}
              onChange={(e) => {
                setRawHtml('');
                setRawPlain(e.target.value);
              }}
              placeholder="从 Google 表格或 Excel 复制后，点击此处按 Ctrl+V 或 ⌘V 粘贴（支持项目名列、文案列、谷歌图片链接列）"
              className="font-myanmar w-full rounded-md border border-slate-300 bg-slate-50/50 p-2 text-xs text-slate-800 focus:border-blue-600 focus:bg-white focus:outline-none"
            />
          </div>

          {/* Column Mapping & Batch Model Config */}
          <div className="grid grid-cols-4 gap-2.5 rounded-md border border-slate-200 bg-slate-50 p-3">
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600">项目名列</span>
              <select
                value={mapping.nameCol}
                onChange={(e) =>
                  setMapping((prev) => ({ ...prev, nameCol: Number(e.target.value) }))
                }
                className="h-8 w-full rounded border border-slate-300 bg-white px-2 text-xs text-slate-800"
              >
                <option value={-1}>自动编号命名</option>
                {colOptions.map((c) => (
                  <option key={c.idx} value={c.idx}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600">文案列</span>
              <select
                value={mapping.scriptCol}
                onChange={(e) =>
                  setMapping((prev) => ({ ...prev, scriptCol: Number(e.target.value) }))
                }
                className="h-8 w-full rounded border border-slate-300 bg-white px-2 text-xs text-slate-800"
              >
                {colOptions.map((c) => (
                  <option key={c.idx} value={c.idx}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600">
                图片链接列（谷歌图/直链）
              </span>
              <select
                value={mapping.imageCol}
                onChange={(e) =>
                  setMapping((prev) => ({ ...prev, imageCol: Number(e.target.value) }))
                }
                className="h-8 w-full rounded border border-slate-300 bg-white px-2 text-xs text-slate-800"
              >
                <option value={-1}>不导入图片链接</option>
                {colOptions.map((c) => (
                  <option key={c.idx} value={c.idx}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>

            <div className="flex flex-col justify-end">
              <label className="flex h-8 cursor-pointer items-center gap-2 rounded border border-slate-200 bg-white px-2.5 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={mapping.hasHeaderRow}
                  onChange={(e) =>
                    setMapping((prev) => ({ ...prev, hasHeaderRow: e.target.checked }))
                  }
                  className="h-3.5 w-3.5 accent-blue-600"
                />
                <span>首行为表头（跳过）</span>
              </label>
            </div>

            {/* Second row: Batch generation defaults */}
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600">生成平台</span>
              <select
                value={platform}
                onChange={(e) => handlePlatformChange(e.target.value as PlatformId)}
                className="h-8 w-full rounded border border-slate-300 bg-white px-2 text-xs text-slate-800"
              >
                <option value="flow">Google Flow</option>
                <option value="vids">Google Vids</option>
              </select>
            </label>

            <div className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600">默认模型</span>
              {platform === 'flow' ? (
                <div
                  title="Flow 模型由浏览器微服务集群统一控制"
                  className="flex h-8 items-center truncate rounded border border-blue-200 bg-blue-50/70 px-2 text-xs font-medium text-blue-800"
                >
                  集群控制 · {flowPrimaryModelLabel}
                </div>
              ) : (
                <div className="flex h-8 items-center rounded border border-slate-200 bg-slate-100 px-2 text-xs text-slate-600">
                  Google Vids (Veo)
                </div>
              )}
            </div>

            <label className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600">提示词模板</span>
              <select
                value={templateId}
                onChange={(e) => setTemplateId(e.target.value)}
                className="h-8 w-full rounded border border-slate-300 bg-white px-2 text-xs text-slate-800"
              >
                {settings.templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>

            <div className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600">画幅 / 分辨率</span>
              <div className="flex gap-1.5">
                <select
                  value={aspectRatio}
                  onChange={(e) => setAspectRatio(e.target.value as AspectRatio)}
                  className="font-mono-tabular h-8 flex-1 rounded border border-slate-300 bg-white px-2 text-xs"
                >
                  <option value="9:16">9:16</option>
                  <option value="16:9">16:9</option>
                </select>
                <select
                  value={resolution}
                  disabled={platform === 'vids'}
                  onChange={(e) => setResolution(e.target.value as VideoResolution)}
                  className="font-mono-tabular h-8 flex-1 rounded border border-slate-300 bg-white px-2 text-xs disabled:bg-slate-100"
                >
                  <option value="720p">720p</option>
                  <option value="1080p">1080p</option>
                </select>
              </div>
            </div>
          </div>

          {/* Editable 3-Column Rows Preview Table (名称 / 文案 / 图片链接) */}
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border border-slate-200">
            <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-3 py-1.5 text-[11px] text-slate-600">
              <span>3 列标准预览（支持直接修改名称、文案、图片链接）</span>
              <button
                type="button"
                onClick={handleAddBlankRow}
                className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
              >
                <Plus className="h-3 w-3" />
                <span>新增一行</span>
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              {previewRows.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center p-6 text-center text-slate-400">
                  <ClipboardPaste className="h-6 w-6" />
                  <p className="mt-2 text-xs">
                    未检测到可导入的项目行，请先粘贴 Google 表格 / Excel 数据，或点击右上角「新增一行」
                  </p>
                </div>
              ) : (
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="sticky top-0 z-10 border-b border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-500">
                    <tr>
                      <th className="w-9 px-2 py-2">#</th>
                      <th className="w-36 px-2 py-2">名称</th>
                      <th className="px-2 py-2">文案</th>
                      <th className="w-52 px-2 py-2">图片链接（逗号/换行分隔）</th>
                      <th className="w-40 px-2 py-2 text-right">分句与积分预算</th>
                      <th className="w-10 px-2 py-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 bg-white">
                    {previewRows.map((row, idx) => (
                      <tr key={row.id} className="align-top hover:bg-slate-50/70">
                        <td className="font-mono-tabular px-2 py-2 text-slate-400">
                          {idx + 1}
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="text"
                            aria-label={`第 ${idx + 1} 行名称`}
                            value={row.name}
                            onChange={(e) =>
                              handleUpdateEditableRow(row.id, { name: e.target.value })
                            }
                            className="h-7 w-full rounded border border-slate-200 bg-white px-2 text-xs font-medium text-slate-900 focus:border-blue-500 focus:outline-none"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <textarea
                            rows={2}
                            aria-label={`第 ${idx + 1} 行文案`}
                            value={row.rawScript}
                            onChange={(e) =>
                              handleUpdateEditableRow(row.id, {
                                rawScript: e.target.value,
                              })
                            }
                            placeholder="粘贴或输入口播文案"
                            className="font-myanmar w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs text-slate-800 focus:border-blue-500 focus:outline-none"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <textarea
                            rows={2}
                            aria-label={`第 ${idx + 1} 行图片链接`}
                            value={row.imageSourcesText}
                            onChange={(e) =>
                              handleUpdateEditableRow(row.id, {
                                imageSourcesText: e.target.value,
                              })
                            }
                            placeholder="可选图片 URL"
                            className="font-mono-tabular w-full rounded border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-700 focus:border-blue-500 focus:outline-none"
                          />
                          {row.imageSources.length > 0 && (
                            <span className="mt-0.5 inline-flex items-center gap-1 text-[10.5px] text-blue-700">
                              <ImageIcon className="h-2.5 w-2.5" />
                              {row.imageSources.length} 条链接
                            </span>
                          )}
                        </td>
                        <td className="font-mono-tabular px-2 py-2 text-right text-[11.5px] text-slate-700">
                          {row.segmentCount} 段 · ~{formatApproxSec(row.durationSec)} ·{' '}
                          <span className="font-semibold text-blue-700">
                            {formatCredits(row.credits)} 分
                          </span>
                        </td>
                        <td className="px-2 py-2 text-right">
                          <button
                            type="button"
                            onClick={() => handleRemoveEditableRow(row.id)}
                            title="移除此行"
                            className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between border-t border-slate-200 bg-slate-50 px-5 py-3">
          <div className="font-mono-tabular text-xs text-slate-600">
            总计 <span className="font-semibold text-slate-900">{previewRows.length}</span> 个项目 ·{' '}
            <span className="font-semibold text-slate-900">{totals.segments}</span> 个片段 ·{' '}
            <span className="font-semibold text-slate-900">{totals.images}</span> 张图链 · 预计{' '}
            <span className="font-semibold text-blue-700">
              {formatCredits(totals.credits)} 分
            </span>
          </div>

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
              disabled={previewRows.length === 0 || importing}
              onClick={() => void handleConfirmImport()}
              className="flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-4 text-xs font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
            >
              {importing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>确认批量导入 ({previewRows.length})</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
