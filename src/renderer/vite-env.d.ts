/// <reference types="vite/client" />
import type { StudioDesktopBridge } from '../shared/api-contract';

declare global {
  const __APP_VERSION__: string;

  interface Window {
    studioBridge?: StudioDesktopBridge;
  }
}

export {};
