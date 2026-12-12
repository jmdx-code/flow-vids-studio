import { useCallback, useEffect, useRef, useState } from 'react';
import type { SynthesizeTtsRequest } from '../../shared/api-contract';

export type TtsPlayStatus = 'idle' | 'loading' | 'playing';

export interface UseTtsPlayerOptions {
  onSynthesizeTts?: (req: SynthesizeTtsRequest, signal?: AbortSignal) => Promise<Blob>;
  onBeforePlay?: () => void;
  onError?: (message: string) => void;
}

export function useTtsPlayer({
  onSynthesizeTts,
  onBeforePlay,
  onError,
}: UseTtsPlayerOptions) {
  const [status, setStatus] = useState<TtsPlayStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const cleanupMedia = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    const audio = audioRef.current;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      audio.onpause = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      audioRef.current = null;
    }
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
  }, []);

  const stop = useCallback(() => {
    cleanupMedia();
    if (mountedRef.current) {
      setStatus('idle');
    }
  }, [cleanupMedia]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cleanupMedia();
    };
  }, [cleanupMedia]);

  const speak = useCallback(
    async (text: string, lang?: string) => {
      const trimmed = text.trim();
      if (!trimmed || !onSynthesizeTts) return;

      cleanupMedia();
      onBeforePlay?.();
      setError(null);
      setStatus('loading');

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const blob = await onSynthesizeTts(
          { text: trimmed, lang: lang || 'auto' },
          controller.signal,
        );
        if (controller.signal.aborted || !mountedRef.current) return;

        const url = URL.createObjectURL(blob);
        objectUrlRef.current = url;
        const audio = new Audio(url);
        audioRef.current = audio;

        audio.onended = () => {
          cleanupMedia();
          if (mountedRef.current) setStatus('idle');
        };
        audio.onerror = () => {
          cleanupMedia();
          if (mountedRef.current) {
            setStatus('idle');
            const msg = '朗读音频播放失败';
            setError(msg);
            onError?.(msg);
          }
        };

        await audio.play();
        if (mountedRef.current && !controller.signal.aborted) {
          setStatus('playing');
        }
      } catch (err: unknown) {
        if (controller.signal.aborted || !mountedRef.current) return;
        cleanupMedia();
        setStatus('idle');
        const msg = err instanceof Error ? err.message : '语音朗读失败';
        setError(msg);
        onError?.(msg);
      }
    },
    [cleanupMedia, onBeforePlay, onError, onSynthesizeTts],
  );

  return { status, error, speak, stop };
}
