import type http from 'node:http';
import type {
  NoticeEventPayload,
  PipelineRuntimeStatus,
  StudioSnapshot,
} from '../shared/api-contract.js';
import { SSE_EVENTS } from '../shared/ipc-channels.js';
import type {
  BatchWorkflowStatus,
  BrowserWorkerState,
  ComponentCenterStatus,
  CreditCalibrationSuggestion,
  VideoProject,
  VideoSegment,
} from '../shared/types.js';

export interface StudioSseEventMap {
  [SSE_EVENTS.snapshot]: StudioSnapshot;
  [SSE_EVENTS.projectUpdated]: VideoProject;
  [SSE_EVENTS.projectDeleted]: { id: string };
  [SSE_EVENTS.segmentUpdated]: { projectId: string; segment: VideoSegment };
  [SSE_EVENTS.browserPoolUpdated]: { browsers: BrowserWorkerState[] };
  [SSE_EVENTS.creditCalibrationSuggested]: CreditCalibrationSuggestion;
  [SSE_EVENTS.componentProgress]: ComponentCenterStatus;
  [SSE_EVENTS.pipelineStatus]: PipelineRuntimeStatus;
  [SSE_EVENTS.batchStatus]: BatchWorkflowStatus;
  [SSE_EVENTS.notice]: NoticeEventPayload;
}

export type StudioSseEventName = keyof StudioSseEventMap;

export type StudioEventListener<K extends StudioSseEventName = StudioSseEventName> = (
  eventName: K,
  payload: StudioSseEventMap[K],
) => void;

const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;

function formatSseFrame(eventName: string, payload: unknown): string {
  const serialized = JSON.stringify(payload);
  return `event: ${eventName}\ndata: ${serialized}\n\n`;
}

/**
 * Typed Server-Sent Events (SSE) publish/subscribe hub for local desktop clients.
 * Handles 20-second keep-alive pings, automatic dead-stream pruning, and clean shutdown.
 */
export class StudioEventHub {
  private readonly clients = new Set<http.ServerResponse>();
  private readonly listeners = new Set<StudioEventListener>();
  private readonly heartbeatIntervalMs: number;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  public constructor(options: { heartbeatIntervalMs?: number } = {}) {
    this.heartbeatIntervalMs = Math.max(
      1_000,
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
    );
  }

  public getClientCount(): number {
    return this.clients.size;
  }

  public onEvent(listener: StudioEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public subscribe(res: http.ServerResponse, initialSnapshot?: StudioSnapshot): void {
    if (this.closed || res.destroyed || res.writableEnded) {
      if (!res.writableEnded) {
        res.end();
      }
      return;
    }

    if (!res.headersSent) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
    }

    this.clients.add(res);
    this.ensureHeartbeat();

    const onDisconnect = () => {
      this.unsubscribe(res);
    };
    res.once('close', onDisconnect);
    res.once('error', onDisconnect);

    try {
      res.write('retry: 2000\n\n');
      if (initialSnapshot) {
        res.write(formatSseFrame(SSE_EVENTS.snapshot, initialSnapshot));
      }
    } catch {
      this.unsubscribe(res);
    }
  }

  public unsubscribe(res: http.ServerResponse): void {
    if (!this.clients.delete(res)) return;
    if (this.clients.size === 0) {
      this.stopHeartbeat();
    }
  }

  public broadcast<K extends StudioSseEventName>(
    eventName: K,
    payload: StudioSseEventMap[K],
  ): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(eventName, payload);
      } catch {
        // Isolate internal listener failures from SSE delivery.
      }
    }

    if (this.closed || this.clients.size === 0) return;

    const frame = formatSseFrame(eventName, payload);
    for (const client of Array.from(this.clients)) {
      if (client.destroyed || client.writableEnded) {
        this.unsubscribe(client);
        continue;
      }
      try {
        client.write(frame);
      } catch {
        this.unsubscribe(client);
        try {
          client.destroy();
        } catch {
          // Ignore destroy errors on dead streams.
        }
      }
    }
  }

  public emitNotice(level: NoticeEventPayload['level'], message: string): void {
    const trimmed = String(message ?? '').trim();
    if (!trimmed) return;
    this.broadcast(SSE_EVENTS.notice, {
      level,
      message: trimmed,
      ts: Date.now(),
    });
  }

  public closeAll(): void {
    this.closed = true;
    this.stopHeartbeat();

    for (const client of Array.from(this.clients)) {
      this.clients.delete(client);
      try {
        if (!client.writableEnded && !client.destroyed) {
          client.end();
        }
      } catch {
        try {
          client.destroy();
        } catch {
          // Ignore teardown errors.
        }
      }
    }
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer !== null || this.closed) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.clients.size === 0) {
        this.stopHeartbeat();
        return;
      }
      for (const client of Array.from(this.clients)) {
        if (client.destroyed || client.writableEnded) {
          this.unsubscribe(client);
          continue;
        }
        try {
          client.write(': ping\n\n');
        } catch {
          this.unsubscribe(client);
          try {
            client.destroy();
          } catch {
            // Ignore.
          }
        }
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}
