import { AlertCircle, AlertTriangle, CheckCircle2, X } from 'lucide-react';
import type { ToastMessage } from '../../state/usePipelineStore';

interface ToastStackProps {
  toasts: ToastMessage[];
  onDismiss: (id: string) => void;
}

export function ToastStack({ toasts, onDismiss }: ToastStackProps) {
  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed bottom-12 left-4 z-50 flex w-[360px] max-w-[90vw] flex-col gap-2"
    >
      {toasts.map((toast) => {
        const style =
          toast.level === 'error'
            ? {
                box: 'bg-white border-red-200 text-red-900',
                icon: <AlertCircle className="h-4 w-4 shrink-0 text-red-600" />,
              }
            : toast.level === 'warn'
              ? {
                  box: 'bg-white border-amber-200 text-amber-900',
                  icon: <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />,
                }
              : {
                  box: 'bg-white border-slate-200 text-slate-800',
                  icon: <CheckCircle2 className="h-4 w-4 shrink-0 text-blue-600" />,
                };

        return (
          <div
            key={toast.id}
            role="status"
            className={`pointer-events-auto flex items-start gap-2.5 rounded-md border px-3 py-2.5 shadow-lg transition-all ${style.box}`}
          >
            <div className="mt-0.5">{style.icon}</div>
            <p className="min-w-0 flex-1 text-xs leading-relaxed break-words">
              {toast.message}
            </p>
            <button
              type="button"
              onClick={() => onDismiss(toast.id)}
              aria-label="关闭通知"
              className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
