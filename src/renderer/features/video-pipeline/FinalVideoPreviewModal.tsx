import { useEffect, useRef } from 'react';
import { ExternalLink, Film, FolderOpen, X } from 'lucide-react';
import type { VideoProject } from '../../../shared/types';
import { formatDurationMs } from '../../lib/format';
import { isTextEditingTarget } from '../../lib/keyboard';

interface FinalVideoPreviewModalProps {
  project: VideoProject | null;
  videoUrl: string;
  onClose: () => void;
  onOpenPath: (targetPath: string) => Promise<void>;
  onRevealInFolder: (targetPath: string) => Promise<void>;
}

export function FinalVideoPreviewModal({
  project,
  videoUrl,
  onClose,
  onOpenPath,
  onRevealInFolder,
}: FinalVideoPreviewModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    if (!project) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      if ((e.code === 'Space' || e.key === ' ') && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (isTextEditingTarget(e.target)) return;
        const vid = videoRef.current;
        if (!vid) return;
        e.preventDefault();
        if (vid.paused || vid.ended) {
          void vid.play().catch(() => undefined);
        } else {
          vid.pause();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [project, onClose]);

  if (!project || !project.finalVideoPath) return null;

  const anchors = project.concatAnchors ?? [];

  const jumpToAnchor = (startMs: number) => {
    const vid = videoRef.current;
    if (!vid) return;
    vid.currentTime = Math.max(0, startMs / 1000);
    void vid.play().catch(() => undefined);
  };

  return (
    <div
      data-testid="final-video-preview-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/65 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-lg border border-slate-700 bg-[#0F172A] text-slate-100 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-800 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <Film className="h-4 w-4 shrink-0 text-blue-400" />
            <h2 className="truncate text-sm font-semibold text-white">
              成片预览 · {project.name}
            </h2>
            <span className="font-mono-tabular rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300">
              {formatDurationMs(project.finalVideoDurationMs)}
            </span>
            <span className="rounded bg-blue-500/20 px-2 py-0.5 text-[11px] text-blue-300">
              {project.concatModeUsed === 'copy' ? '无损拼接' : '标准重编(含裁剪去静音)'}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭成片预览"
            className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
          <div className="flex items-center justify-center overflow-hidden rounded-md bg-black">
            <video
              ref={videoRef}
              data-testid="final-preview-video"
              src={videoUrl}
              controls
              playsInline
              preload="metadata"
              className="max-h-[54vh] w-full object-contain"
            />
          </div>

          {anchors.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-slate-400">
                拼接切点时间轴（点击跳转查验片段衔接平滑度）：
              </div>
              <div className="flex flex-wrap gap-1.5">
                {anchors.map((a) => (
                  <button
                    key={a.segmentId}
                    type="button"
                    data-testid={`final-anchor-chip-${a.segmentIndex}`}
                    onClick={() => jumpToAnchor(a.startMs)}
                    title={a.text}
                    className="font-mono-tabular inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800/90 px-2 py-1 text-[11px] text-slate-200 hover:border-blue-500 hover:bg-slate-800"
                  >
                    <span className="font-semibold text-blue-400">#{a.segmentIndex + 1}</span>
                    <span>
                      {(a.startMs / 1000).toFixed(2)}s ~ {(a.endMs / 1000).toFixed(2)}s
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-slate-800 bg-slate-900/80 px-4 py-2.5 text-xs">
          <span className="font-mono-tabular truncate text-[11px] text-slate-400">
            {project.finalVideoPath}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => void onOpenPath(project.finalVideoPath!)}
              className="inline-flex h-7 items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 text-slate-200 hover:bg-slate-700"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              <span>外部播放器</span>
            </button>
            <button
              type="button"
              onClick={() => void onRevealInFolder(project.finalVideoPath!)}
              className="inline-flex h-7 items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 text-slate-200 hover:bg-slate-700"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              <span>打开目录</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="h-7 rounded bg-blue-600 px-3 font-medium text-white hover:bg-blue-700"
            >
              关闭
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
