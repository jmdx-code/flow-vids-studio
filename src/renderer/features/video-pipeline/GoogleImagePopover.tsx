import { useEffect, useMemo, useState } from 'react';
import { Link2, Loader2, X } from 'lucide-react';

interface GoogleImagePopoverProps {
  open: boolean;
  projectName?: string;
  onClose: () => void;
  onSubmit: (urls: string[]) => Promise<void>;
}

const URL_EXTRACT_RE = /https?:\/\/[^\s"'<>)\]]+/gi;

export function GoogleImagePopover({
  open,
  projectName,
  onClose,
  onSubmit,
}: GoogleImagePopoverProps) {
  const [rawText, setRawText] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setRawText('');
    setSubmitting(false);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const detectedUrls = useMemo(() => {
    const matches = rawText.match(URL_EXTRACT_RE) ?? [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of matches) {
      const cleaned = raw.replace(/[.,;!?]+$/, '');
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        out.push(cleaned);
      }
    }
    return out;
  }, [rawText]);

  if (!open) return null;

  const handleSubmit = async () => {
    if (detectedUrls.length === 0) return;
    setSubmitting(true);
    try {
      await onSubmit(detectedUrls);
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-900/30 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="粘贴谷歌图片或直链"
        className="w-full max-w-lg rounded-lg border border-slate-200 bg-white shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
          <div className="flex items-center gap-2">
            <Link2 className="h-4 w-4 text-blue-600" />
            <h3 className="text-xs font-semibold text-slate-900">
              粘贴谷歌图片链接{projectName ? ` · ${projectName}` : ''}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-2.5 p-4">
          <p className="text-[11.5px] leading-relaxed text-slate-500">
            支持一行或多行粘贴 Google Drive 文件/共享链接、Google Photos 分享链接或 HTTPS 图片直链。后端自动校验文件头魔数并拦截内网 SSRF，GIF 自动取首帧转 PNG。
          </p>

          <textarea
            rows={5}
            autoFocus
            value={rawText}
            onChange={(e) => setRawText(e.target.value)}
            placeholder={
              'https://drive.google.com/file/d/...\nhttps://photos.app.goo.gl/...\nhttps://example.com/photo.jpg'
            }
            className="font-mono-tabular w-full rounded-md border border-slate-300 bg-white p-2.5 text-xs leading-relaxed text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
          />

          <div className="flex items-center justify-between text-xs">
            <span className="font-mono-tabular text-slate-500">
              已识别有效链接：{detectedUrls.length} 条
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="h-8 rounded-md border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                取消
              </button>
              <button
                type="button"
                disabled={detectedUrls.length === 0 || submitting}
                onClick={() => void handleSubmit()}
                className="flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-3.5 text-xs font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
              >
                {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>拉取并加入素材</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
