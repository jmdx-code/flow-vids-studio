import { existsSync } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { FlowModelId } from '../../shared/platform-models.js';
import type {
  StudioSettings,
  SubtitleBatchRow,
  VideoProject,
} from '../../shared/types.js';
import {
  PERSISTENCE_WORKER_SENTINEL,
  SqliteStore,
  dispatchStoreMethod,
  type PersistenceMethod,
  type PersistenceReplyMessage,
  type PersistenceRequestMessage,
  type PersistenceWorkerData,
  type SerializedPersistenceError,
} from './persistence-worker.js';
import type {
  BrowserAliasRecord,
  BrowserMediaClaimRecord,
  BrowserModelLockRecord,
  BrowserServicePreferenceRecord,
  BrowserUploadedAssetRecord,
  CreditObservationFilter,
  CreditObservationInput,
  CreditObservationRecord,
  EventLogRecord,
  LogLevel,
} from './schema.js';

export type {
  BrowserAliasRecord,
  BrowserMediaClaimRecord,
  BrowserModelLockRecord,
  BrowserServicePreferenceRecord,
  BrowserUploadedAssetRecord,
  CreditObservationFilter,
  CreditObservationInput,
  CreditObservationRecord,
  EventLogRecord,
  LogLevel,
} from './schema.js';

export interface PersistenceClientOptions {
  /** Direct SQLite file path (or `:memory:`). Takes precedence over `directory`. */
  dbPath?: string;
  /** Data directory where `studio.sqlite` will be opened. */
  directory?: string;
  /**
   * When `true`, runs `SqliteStore` directly in-process (intended for fast unit tests).
   * When `false`, requires and launches the dedicated `worker_threads` worker.
   * When omitted, launches the worker whenever compiled `persistence-worker.js` is present,
   * and falls back to in-process only when executing uncompiled `.ts` source (e.g. Vitest).
   */
  inProcess?: boolean;
  /** Optional explicit worker module URL (for custom bundling or worker integration tests). */
  workerScriptUrl?: URL;
  /** Timeout in ms to wait for graceful WAL checkpoint before terminating worker (default 5000). */
  closeTimeoutMs?: number;
}

interface PendingRpc {
  readonly method: PersistenceMethod;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

const MAX_PENDING_RPCS = 256;
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;

function resolveDbPath(input: string | PersistenceClientOptions): string {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) {
      throw new Error('PERSISTENCE_PATH_REQUIRED');
    }
    if (trimmed === ':memory:') return trimmed;
    const ext = path.extname(trimmed).toLowerCase();
    if (ext === '.sqlite' || ext === '.sqlite3' || ext === '.db') {
      return path.resolve(trimmed);
    }
    return path.join(path.resolve(trimmed), 'studio.sqlite');
  }

  if (input.dbPath && input.dbPath.trim().length > 0) {
    const trimmed = input.dbPath.trim();
    return trimmed === ':memory:' ? trimmed : path.resolve(trimmed);
  }
  if (input.directory && input.directory.trim().length > 0) {
    return path.join(path.resolve(input.directory.trim()), 'studio.sqlite');
  }
  throw new Error('PERSISTENCE_PATH_REQUIRED');
}

function resolveWorkerScriptUrl(
  override?: URL,
  allowCompiledDistFallback = false,
): URL | null {
  if (override) {
    return existsSync(override) ? override : null;
  }

  const sibling = new URL('./persistence-worker.js', import.meta.url);
  if (sibling.pathname.includes('/app.asar/')) {
    const unpacked = new URL(sibling.href);
    unpacked.pathname = unpacked.pathname.replace('/app.asar/', '/app.asar.unpacked/');
    if (existsSync(unpacked)) {
      return unpacked;
    }
  }
  if (existsSync(sibling)) {
    return sibling;
  }
  if (allowCompiledDistFallback && import.meta.url.endsWith('.ts')) {
    const compiledDist = new URL(
      '../../../dist/infrastructure/persistence/persistence-worker.js',
      import.meta.url,
    );
    if (existsSync(compiledDist)) {
      return compiledDist;
    }
  }
  return null;
}

function decodeWorkerError(serialized: SerializedPersistenceError): Error {
  const err = new Error(serialized.message);
  err.name = serialized.name || 'Error';
  const extras: Record<string, unknown> = {
    persistenceMethod: serialized.method,
  };
  if (serialized.code !== undefined) extras['code'] = serialized.code;
  if (serialized.sqliteCode !== undefined) extras['sqliteCode'] = serialized.sqliteCode;
  if (serialized.sqliteMessage !== undefined) extras['sqliteMessage'] = serialized.sqliteMessage;
  return Object.assign(err, extras);
}

/**
 * Strongly-typed RPC client for the single-writer SQLite persistence layer.
 * Uses explicit typed methods (zero Proxy usage) and supports both dedicated
 * `worker_threads` isolation (production default) and in-process mode (unit tests).
 */
export class PersistenceClient {
  public readonly mode: 'worker' | 'in-process';
  public readonly dbPath: string;

  private readonly worker: Worker | null;
  private readonly store: SqliteStore | null;
  private readonly closeTimeoutMs: number;
  private readonly pending = new Map<number, PendingRpc>();
  private sequence = 0;
  private failure: Error | null = null;
  private closing = false;
  private closedPromise: Promise<void> | null = null;
  private inProcessChain: Promise<unknown> = Promise.resolve();
  private onFailure?: (error: Error) => void;

  private constructor(params: {
    mode: 'worker' | 'in-process';
    dbPath: string;
    worker: Worker | null;
    store: SqliteStore | null;
    closeTimeoutMs: number;
  }) {
    this.mode = params.mode;
    this.dbPath = params.dbPath;
    this.worker = params.worker;
    this.store = params.store;
    this.closeTimeoutMs = params.closeTimeoutMs;
  }

  public static async open(
    target: string | PersistenceClientOptions,
  ): Promise<PersistenceClient> {
    const opts: PersistenceClientOptions =
      typeof target === 'string' ? {} : target;
    const dbPath = resolveDbPath(target);
    const closeTimeoutMs = Math.max(250, opts.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS);

    const runningTsSource = import.meta.url.endsWith('.ts');
    const workerUrl =
      opts.inProcess === true
        ? null
        : resolveWorkerScriptUrl(opts.workerScriptUrl, opts.inProcess === false);

    if (opts.inProcess === true || (opts.inProcess === undefined && !workerUrl && runningTsSource)) {
      const store = new SqliteStore(dbPath);
      return new PersistenceClient({
        mode: 'in-process',
        dbPath,
        worker: null,
        store,
        closeTimeoutMs,
      });
    }

    if (!workerUrl) {
      throw new Error(
        'PERSISTENCE_WORKER_NOT_FOUND: compiled persistence-worker.js is missing. Run build:main first.',
      );
    }

    const workerData: PersistenceWorkerData = {
      [PERSISTENCE_WORKER_SENTINEL]: true,
      dbPath,
    };

    const worker = new Worker(workerUrl, {
      workerData,
      name: 'flow-vids-persistence',
      execArgv: [],
    });

    const client = new PersistenceClient({
      mode: 'worker',
      dbPath,
      worker,
      store: null,
      closeTimeoutMs,
    });

    await client.attachAndWaitReady(worker);
    return client;
  }

  public setFailureHandler(handler: (error: Error) => void): void {
    this.onFailure = handler;
    if (this.failure) {
      handler(this.failure);
    }
  }

  private attachAndWaitReady(worker: Worker): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const resolveReady = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const rejectReady = (error: Error) => {
        if (settled) return;
        settled = true;
        this.closing = true;
        void worker.terminate().finally(() => reject(error));
      };

      worker.on('message', (message: PersistenceReplyMessage) => {
        if (message.kind === 'ready') {
          resolveReady();
          return;
        }

        if (message.kind === 'error' && message.id === undefined) {
          const error = decodeWorkerError(message.error);
          this.fail(error);
          rejectReady(error);
          return;
        }

        const id = message.id;
        if (id === undefined) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);

        if (message.kind === 'error') {
          entry.reject(decodeWorkerError(message.error));
        } else {
          entry.resolve(message.value);
        }
      });

      worker.on('error', (error: Error) => {
        this.fail(error);
        rejectReady(error);
      });

      worker.on('exit', (code: number) => {
        if (!this.closing || this.pending.size > 0) {
          const error = new Error(`PERSISTENCE_WORKER_EXITED:${code}`);
          this.fail(error);
          rejectReady(error);
        }
      });
    });
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
    this.onFailure?.(error);
  }

  private invoke<T>(
    method: PersistenceMethod,
    args: ReadonlyArray<unknown>,
    allowDuringClose = false,
  ): Promise<T> {
    if (this.failure) {
      return Promise.reject(this.failure);
    }
    if (this.closing && !allowDuringClose) {
      return Promise.reject(new Error('PERSISTENCE_CLIENT_CLOSING'));
    }

    if (this.mode === 'in-process') {
      const store = this.store;
      if (!store) {
        return Promise.reject(new Error('PERSISTENCE_STORE_UNAVAILABLE'));
      }
      const next = this.inProcessChain.then(() => dispatchStoreMethod(store, method, args) as T);
      this.inProcessChain = next.catch(() => undefined);
      return next;
    }

    const worker = this.worker;
    if (!worker) {
      return Promise.reject(new Error('PERSISTENCE_WORKER_UNAVAILABLE'));
    }
    if (this.pending.size >= MAX_PENDING_RPCS && !allowDuringClose) {
      return Promise.reject(new Error('PERSISTENCE_QUEUE_FULL'));
    }

    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
      });
      const request: PersistenceRequestMessage = { id, method, args };
      try {
        worker.postMessage(request);
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  // ==========================================================================
  // Explicit Typed RPC Surface (No Proxy)
  // ==========================================================================

  public getSettings(): Promise<StudioSettings> {
    return this.invoke<StudioSettings>('getSettings', []);
  }

  public saveSettings(settings: StudioSettings): Promise<void> {
    return this.invoke<void>('saveSettings', [settings]);
  }

  public listProjects(): Promise<VideoProject[]> {
    return this.invoke<VideoProject[]>('listProjects', []);
  }

  public getProject(id: string): Promise<VideoProject | null> {
    return this.invoke<VideoProject | null>('getProject', [id]);
  }

  public upsertProject(project: VideoProject): Promise<void> {
    return this.invoke<void>('upsertProject', [project]);
  }

  public deleteProject(id: string): Promise<void> {
    return this.invoke<void>('deleteProject', [id]);
  }

  public listSubtitleRows(): Promise<SubtitleBatchRow[]> {
    return this.invoke<SubtitleBatchRow[]>('listSubtitleRows', []);
  }

  public replaceSubtitleRows(rows: SubtitleBatchRow[]): Promise<void> {
    return this.invoke<void>('replaceSubtitleRows', [rows]);
  }

  public upsertSubtitleRow(row: SubtitleBatchRow): Promise<void> {
    return this.invoke<void>('upsertSubtitleRow', [row]);
  }

  public deleteSubtitleRow(id: string): Promise<void> {
    return this.invoke<void>('deleteSubtitleRow', [id]);
  }

  public recordCreditObservation(obs: CreditObservationInput): Promise<void> {
    return this.invoke<void>('recordCreditObservation', [obs]);
  }

  public listCreditObservations(
    filter?: CreditObservationFilter,
  ): Promise<CreditObservationRecord[]> {
    return this.invoke<CreditObservationRecord[]>('listCreditObservations', [filter]);
  }

  public appendLog(
    level: LogLevel,
    category: string,
    message: string,
    meta?: Record<string, unknown>,
  ): Promise<void> {
    return this.invoke<void>('appendLog', [level, category, message, meta]);
  }

  public listRecentLogs(limit?: number): Promise<EventLogRecord[]> {
    return this.invoke<EventLogRecord[]>('listRecentLogs', [limit]);
  }

  public listBrowserServicePrefs(): Promise<BrowserServicePreferenceRecord[]> {
    return this.invoke<BrowserServicePreferenceRecord[]>('listBrowserServicePrefs', []);
  }

  public setBrowserServicePref(
    clientId: string,
    serviceId: 'flow' | 'vids',
    enabled: boolean,
  ): Promise<void> {
    return this.invoke<void>('setBrowserServicePref', [clientId, serviceId, enabled]);
  }

  public listBrowserAliases(): Promise<BrowserAliasRecord[]> {
    return this.invoke<BrowserAliasRecord[]>('listBrowserAliases', []);
  }

  public setBrowserAlias(clientId: string, alias: string): Promise<void> {
    return this.invoke<void>('setBrowserAlias', [clientId, alias]);
  }

  public listBrowserModelLocks(): Promise<BrowserModelLockRecord[]> {
    return this.invoke<BrowserModelLockRecord[]>('listBrowserModelLocks', []);
  }

  public setBrowserModelLock(clientId: string, modelId: FlowModelId | null): Promise<void> {
    return this.invoke<void>('setBrowserModelLock', [clientId, modelId]);
  }

  public listUploadedAssets(
    email: string,
    pageKey?: string,
  ): Promise<BrowserUploadedAssetRecord[]> {
    return this.invoke<BrowserUploadedAssetRecord[]>('listUploadedAssets', [email, pageKey]);
  }

  public upsertUploadedAsset(record: BrowserUploadedAssetRecord): Promise<void> {
    return this.invoke<void>('upsertUploadedAsset', [record]);
  }

  public listMediaClaims(
    email: string,
    pageKey: string,
  ): Promise<BrowserMediaClaimRecord[]> {
    return this.invoke<BrowserMediaClaimRecord[]>('listMediaClaims', [email, pageKey]);
  }

  public upsertMediaClaims(
    records: ReadonlyArray<BrowserMediaClaimRecord>,
  ): Promise<void> {
    return this.invoke<void>('upsertMediaClaims', [records]);
  }

  public close(): Promise<void> {
    if (this.closedPromise) {
      return this.closedPromise;
    }
    this.closing = true;

    if (this.mode === 'in-process') {
      this.closedPromise = this.inProcessChain
        .catch(() => undefined)
        .then(() => {
          this.store?.close();
        });
      return this.closedPromise;
    }

    const worker = this.worker;
    if (!worker) {
      this.closedPromise = Promise.resolve();
      return this.closedPromise;
    }

    this.closedPromise = (async () => {
      if (this.failure) {
        await worker.terminate();
        return;
      }

      let timer: NodeJS.Timeout | undefined;
      try {
        const closeRpc = this.invoke<void>('close', [], true);
        const timeout = new Promise<void>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error('PERSISTENCE_CLOSE_TIMEOUT'));
          }, this.closeTimeoutMs);
          timer.unref?.();
        });
        await Promise.race([closeRpc, timeout]).catch(() => undefined);
      } finally {
        if (timer) clearTimeout(timer);
        await worker.terminate();
      }
    })();

    return this.closedPromise;
  }
}
