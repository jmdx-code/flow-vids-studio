import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite';
import { serialize } from 'node:v8';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import {
  DEFAULT_PLATFORM_MODEL_SPECS,
  FlowModelIdSchema,
  ModelIdSchema,
  PlatformModelSpecSchema,
  VideoResolutionSchema,
  isRetiredFlowModelId,
  normalizeModelSpecPricing,
  type FlowModelId,
} from '../../shared/platform-models.js';
import {
  DEFAULT_ALIGNMENT_SETTINGS,
  DEFAULT_EXPORT_SETTINGS,
  DEFAULT_PROMPT_TEMPLATES,
  DEFAULT_SILENCE_TRIM_SETTINGS,
  DEFAULT_SPEECH_QA_SETTINGS,
  DEFAULT_STUDIO_SETTINGS,
  StudioSettingsSchema,
  SubtitleBatchRowSchema,
  VideoProjectSchema,
  type PromptTemplate,
  type StudioSettings,
  type SubtitleBatchRow,
  type VideoProject,
} from '../../shared/types.js';
import {
  SCHEMA_SQL,
  SCHEMA_VERSION,
  type BrowserAliasRecord,
  type BrowserMediaClaimRecord,
  type BrowserModelLockRecord,
  type BrowserServicePreferenceRecord,
  type BrowserUploadedAssetRecord,
  type CreditObservationFilter,
  type CreditObservationInput,
  type CreditObservationRecord,
  type EventLogRecord,
  type LogLevel,
} from './schema.js';

export const PERSISTENCE_WORKER_SENTINEL = '__flowVidsStudioPersistenceWorker' as const;

export interface PersistenceWorkerData {
  readonly [PERSISTENCE_WORKER_SENTINEL]: true;
  readonly dbPath: string;
}

export type PersistenceMethod =
  | 'getSettings'
  | 'saveSettings'
  | 'listProjects'
  | 'getProject'
  | 'upsertProject'
  | 'deleteProject'
  | 'listSubtitleRows'
  | 'replaceSubtitleRows'
  | 'upsertSubtitleRow'
  | 'deleteSubtitleRow'
  | 'recordCreditObservation'
  | 'listCreditObservations'
  | 'appendLog'
  | 'listRecentLogs'
  | 'listBrowserServicePrefs'
  | 'setBrowserServicePref'
  | 'listBrowserAliases'
  | 'setBrowserAlias'
  | 'listBrowserModelLocks'
  | 'setBrowserModelLock'
  | 'listUploadedAssets'
  | 'upsertUploadedAsset'
  | 'listMediaClaims'
  | 'upsertMediaClaims'
  | 'close';

export interface PersistenceRequestMessage {
  readonly id: number;
  readonly method: PersistenceMethod;
  readonly args: ReadonlyArray<unknown>;
}

export interface SerializedPersistenceError {
  readonly message: string;
  readonly name: string;
  readonly method: string;
  readonly code?: string;
  readonly sqliteCode?: number;
  readonly sqliteMessage?: string;
}

export type PersistenceReplyMessage =
  | { readonly kind: 'ready' }
  | { readonly kind: 'result'; readonly id: number; readonly value: unknown }
  | {
      readonly kind: 'error';
      readonly id?: number;
      readonly error: SerializedPersistenceError;
    };

const VALID_LOG_LEVELS = new Set<LogLevel>(['debug', 'info', 'warn', 'error']);
const MAX_PENDING_JOBS = 256;
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_RESULT_BYTES = 32 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: SQLOutputValue | undefined): string {
  return typeof value === 'string' ? value : '';
}

function asNullableString(value: SQLOutputValue | undefined): string | null {
  return typeof value === 'string' ? value : null;
}

function asNumber(value: SQLOutputValue | undefined): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  return 0;
}

function normalizePersistenceEmail(email: unknown): string {
  const clean = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!clean) {
    throw new Error('INVALID_PERSISTENCE_EMAIL');
  }
  return clean;
}

function requireNonEmptyText(value: unknown, errorCode: string): string {
  const clean = typeof value === 'string' ? value.trim() : '';
  if (!clean) {
    throw new Error(errorCode);
  }
  return clean;
}

function normalizeNullableText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim();
  return clean.length > 0 ? clean : null;
}

function normalizeEpochMs(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : Date.now();
}

function cloneDefaultSettings(): StudioSettings {
  return structuredClone(DEFAULT_STUDIO_SETTINGS);
}

function hasDirtyFixedLiteSpec(raw: Record<string, unknown>): boolean {
  const id = typeof raw['id'] === 'string' ? raw['id'] : '';
  if (id !== 'veo_3_1_lite' && id !== 'veo_3_1_lite_low_priority') {
    return false;
  }
  const durs = raw['supportedDurations'];
  if (!Array.isArray(durs) || durs.length !== 1 || durs[0] !== 8) {
    return true;
  }
  const table = isRecord(raw['creditCostByResolution']) ? raw['creditCostByResolution'] : null;
  const t720 = table && isRecord(table['720p']) ? table['720p'] : null;
  const t1080 = table && isRecord(table['1080p']) ? table['1080p'] : null;
  if (!t720 || !t1080) return true;
  const keys720 = Object.keys(t720);
  const keys1080 = Object.keys(t1080);
  if (keys720.some((k) => k !== '8') || keys1080.some((k) => k !== '8')) {
    return true;
  }
  if (id === 'veo_3_1_lite') {
    const c720 = t720['8'];
    const c1080 = t1080['8'];
    if (typeof c720 !== 'number' || c720 <= 0 || typeof c1080 !== 'number' || c1080 <= 0) {
      return true;
    }
  }
  return false;
}

function needsSettingsV4Migration(parsed: Record<string, unknown>, rawVersion: number): boolean {
  if (rawVersion < 4) return true;
  if (typeof parsed['flowPrimaryModelId'] !== 'string') return true;
  if (isRetiredFlowModelId(parsed['flowPrimaryModelId'])) return true;
  if (
    typeof parsed['flowFallbackModelId'] === 'string' &&
    isRetiredFlowModelId(parsed['flowFallbackModelId'])
  ) {
    return true;
  }
  if (
    typeof parsed['defaultModelId'] === 'string' &&
    isRetiredFlowModelId(parsed['defaultModelId'])
  ) {
    return true;
  }
  const specs = parsed['modelSpecs'];
  if (!Array.isArray(specs)) return true;
  const seenIds = new Set<string>();
  for (const raw of specs) {
    if (!isRecord(raw) || typeof raw['id'] !== 'string') continue;
    seenIds.add(raw['id']);
    if (isRetiredFlowModelId(raw['id'])) return true;
    if (hasDirtyFixedLiteSpec(raw)) return true;
    if (raw['id'] === 'omni_1_2_flash') {
      const durs = raw['supportedDurations'];
      if (
        !Array.isArray(durs) ||
        durs.length !== 8 ||
        durs.some((d) => typeof d !== 'number' || d < 3 || d > 10)
      ) {
        return true;
      }
      const table = isRecord(raw['creditCostByResolution']) ? raw['creditCostByResolution'] : null;
      const t720 = table && isRecord(table['720p']) ? table['720p'] : null;
      const t1080 = table && isRecord(table['1080p']) ? table['1080p'] : null;
      if (!t720 || !t1080) return true;
      const validKeys = new Set(['3', '4', '5', '6', '7', '8', '9', '10']);
      if (
        Object.keys(t720).some((k) => !validKeys.has(k)) ||
        Object.keys(t1080).some((k) => !validKeys.has(k)) ||
        (t720['8'] === 30 && t720['10'] === 30) ||
        (t1080['8'] === 60 && t1080['10'] === 60)
      ) {
        return true;
      }
    }
  }
  for (const defSpec of DEFAULT_PLATFORM_MODEL_SPECS) {
    if (!seenIds.has(defSpec.id)) return true;
  }
  return false;
}

function reconcileModelSpecsWithDefaults(
  parsedSpecs: unknown,
  defaultSpecs: StudioSettings['modelSpecs'],
  isV4Upgrade: boolean,
): StudioSettings['modelSpecs'] {
  if (!Array.isArray(parsedSpecs)) {
    return defaultSpecs;
  }
  const byId = new Map<string, Record<string, unknown>>();
  for (const raw of parsedSpecs) {
    if (isRecord(raw) && typeof raw['id'] === 'string') {
      if (isRetiredFlowModelId(raw['id'])) {
        continue;
      }
      byId.set(raw['id'], raw);
    }
  }

  const out: StudioSettings['modelSpecs'] = [];
  for (const defSpec of defaultSpecs) {
    const existing = byId.get(defSpec.id);
    if (!existing) {
      out.push(defSpec);
      continue;
    }
    byId.delete(defSpec.id);

    if (
      (defSpec.id === 'veo_3_1_lite' || defSpec.id === 'veo_3_1_lite_low_priority') &&
      (isV4Upgrade || hasDirtyFixedLiteSpec(existing))
    ) {
      // Repair legacy `[4,6,8]` / stale-key pricing cleanly back to fixed 8s canonical table.
      out.push(defSpec);
      continue;
    }

    const existingDurs = Array.isArray(existing['supportedDurations'])
      ? (existing['supportedDurations'] as number[])
      : [];
    const keepDurations =
      defSpec.id === 'omni_1_2_flash' &&
      (isV4Upgrade ||
        existingDurs.length !== defSpec.supportedDurations.length ||
        existingDurs.some((d) => typeof d !== 'number' || d < 3 || d > 10))
        ? [...defSpec.supportedDurations]
        : existingDurs.length > 0 &&
            (defSpec.supportedDurations.length <= 1 || existingDurs.length >= 2)
          ? existingDurs
          : [...defSpec.supportedDurations];

    const candidate: Record<string, unknown> = {
      ...defSpec,
      ...existing,
      displayName: defSpec.displayName,
      deprecated: defSpec.deprecated,
      isUnlimited: defSpec.isUnlimited ?? existing['isUnlimited'],
      planRequirement: defSpec.planRequirement ?? existing['planRequirement'],
      supportedDurations: keepDurations,
      defaultDurationSec: defSpec.defaultDurationSec,
      ultraCreditCostByResolution:
        existing['ultraCreditCostByResolution'] ?? defSpec.ultraCreditCostByResolution,
    };
    const parsed = PlatformModelSpecSchema.safeParse(candidate);
    out.push(parsed.success ? normalizeModelSpecPricing(parsed.data) : defSpec);
  }

  // Keep any non-retired dynamically discovered runtime models (`isDynamic: true`).
  for (const extra of byId.values()) {
    const parsed = PlatformModelSpecSchema.safeParse(extra);
    if (parsed.success && !isRetiredFlowModelId(parsed.data.id)) {
      out.push(normalizeModelSpecPricing(parsed.data));
    }
  }
  return out;
}

function hydrateSettingsWithMeta(rawJson: string): {
  settings: StudioSettings;
  migratedFromLegacy: boolean;
} {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (isRecord(parsed)) {
      const defaults = cloneDefaultSettings();
      const rawVersion =
        typeof parsed['settingsVersion'] === 'number' && Number.isFinite(parsed['settingsVersion'])
          ? parsed['settingsVersion']
          : 1;

      if (needsSettingsV4Migration(parsed, rawVersion)) {
        const existingTemplates = Array.isArray(parsed['templates'])
          ? (parsed['templates'] as PromptTemplate[])
          : [];
        const hasOnlyLegacyBuiltins =
          existingTemplates.length === 0 ||
          existingTemplates.every(
            (t) =>
              t &&
              typeof t.id === 'string' &&
              (t.id === 'tpl-my-default' || t.id === 'tpl-my-product'),
          );

        let mergedTemplates: PromptTemplate[];
        if (rawVersion < 2 && hasOnlyLegacyBuiltins) {
          mergedTemplates = DEFAULT_PROMPT_TEMPLATES.map((t) => ({ ...t }));
        } else if (rawVersion < 2) {
          const seenIds = new Set(existingTemplates.map((t) => t.id));
          const additions = DEFAULT_PROMPT_TEMPLATES.filter((t) => !seenIds.has(t.id)).map(
            (t) => ({
              ...t,
              isDefault: false,
            }),
          );
          mergedTemplates = [...existingTemplates, ...additions];
        } else {
          mergedTemplates =
            existingTemplates.length > 0
              ? existingTemplates
              : DEFAULT_PROMPT_TEMPLATES.map((t) => ({ ...t }));
        }

        const reconciledSpecs = reconcileModelSpecsWithDefaults(
          parsed['modelSpecs'],
          defaults.modelSpecs,
          rawVersion < 4,
        );

        const prevPrimary =
          typeof parsed['flowPrimaryModelId'] === 'string'
            ? parsed['flowPrimaryModelId'].trim()
            : null;
        const nextPrimary =
          !prevPrimary || isRetiredFlowModelId(prevPrimary)
            ? defaults.flowPrimaryModelId
            : prevPrimary;

        const prevFallback = parsed['flowFallbackModelId'];
        let nextFallback: string | null;
        if (prevFallback === undefined) {
          nextFallback =
            defaults.flowFallbackModelId === nextPrimary ? null : defaults.flowFallbackModelId;
        } else if (prevFallback === null) {
          nextFallback = null;
        } else if (typeof prevFallback === 'string' && !isRetiredFlowModelId(prevFallback.trim())) {
          const cleanFallback = prevFallback.trim();
          nextFallback = cleanFallback === nextPrimary ? null : cleanFallback;
        } else {
          nextFallback =
            defaults.flowFallbackModelId === nextPrimary ? null : defaults.flowFallbackModelId;
        }

        const prevDefaultModel =
          typeof parsed['defaultModelId'] === 'string' ? parsed['defaultModelId'].trim() : null;
        const nextDefaultModel =
          prevDefaultModel === 'vids_default'
            ? 'vids_default'
            : !prevDefaultModel || isRetiredFlowModelId(prevDefaultModel)
              ? nextPrimary
              : prevDefaultModel;

        const rawMapping = isRecord(parsed['clipboardMapping']) ? parsed['clipboardMapping'] : {};
        const upgraded: Record<string, unknown> = {
          ...defaults,
          ...parsed,
          settingsVersion: 4,
          flowPrimaryModelId: nextPrimary,
          flowFallbackModelId: nextFallback,
          ultraLockUnlimitedFlowModel:
            typeof parsed['ultraLockUnlimitedFlowModel'] === 'boolean'
              ? parsed['ultraLockUnlimitedFlowModel']
              : defaults.ultraLockUnlimitedFlowModel,
          defaultModelId: nextDefaultModel,
          defaultAspectRatio:
            rawVersion < 2 ? '9:16' : (parsed['defaultAspectRatio'] ?? '9:16'),
          modelSpecs: reconciledSpecs,
          clipboardMapping:
            rawVersion < 2
              ? {
                  nameCol: 0,
                  scriptCol: 1,
                  imageCol: 2,
                  hasHeaderRow: Boolean(rawMapping['hasHeaderRow']),
                }
              : { ...defaults.clipboardMapping, ...rawMapping },
          templates: mergedTemplates,
          alignment: isRecord(parsed['alignment'])
            ? { ...DEFAULT_ALIGNMENT_SETTINGS, ...parsed['alignment'] }
            : defaults.alignment,
          export: isRecord(parsed['export'])
            ? { ...DEFAULT_EXPORT_SETTINGS, ...parsed['export'] }
            : defaults.export,
          silenceTrim: isRecord(parsed['silenceTrim'])
            ? { ...DEFAULT_SILENCE_TRIM_SETTINGS, ...parsed['silenceTrim'] }
            : defaults.silenceTrim,
          speechQa: isRecord(parsed['speechQa'])
            ? { ...DEFAULT_SPEECH_QA_SETTINGS, ...parsed['speechQa'] }
            : defaults.speechQa,
        };
        const migrated = StudioSettingsSchema.safeParse(upgraded);
        if (migrated.success) {
          return { settings: migrated.data, migratedFromLegacy: true };
        }
      }

      const direct = StudioSettingsSchema.safeParse(parsed);
      if (direct.success) {
        return { settings: direct.data, migratedFromLegacy: false };
      }

      const merged: Record<string, unknown> = {
        ...defaults,
        ...parsed,
        settingsVersion: 4,
        modelSpecs: reconcileModelSpecsWithDefaults(
          parsed['modelSpecs'],
          defaults.modelSpecs,
          true,
        ),
        clipboardMapping: isRecord(parsed['clipboardMapping'])
          ? { ...defaults.clipboardMapping, ...parsed['clipboardMapping'] }
          : defaults.clipboardMapping,
        alignment: isRecord(parsed['alignment'])
          ? { ...DEFAULT_ALIGNMENT_SETTINGS, ...parsed['alignment'] }
          : defaults.alignment,
        export: isRecord(parsed['export'])
          ? { ...DEFAULT_EXPORT_SETTINGS, ...parsed['export'] }
          : defaults.export,
        silenceTrim: isRecord(parsed['silenceTrim'])
          ? { ...DEFAULT_SILENCE_TRIM_SETTINGS, ...parsed['silenceTrim'] }
          : defaults.silenceTrim,
        speechQa: isRecord(parsed['speechQa'])
          ? { ...DEFAULT_SPEECH_QA_SETTINGS, ...parsed['speechQa'] }
          : defaults.speechQa,
      };
      const recovered = StudioSettingsSchema.safeParse(merged);
      if (recovered.success) {
        return { settings: recovered.data, migratedFromLegacy: true };
      }
    }
  } catch {
    // Fall through to safe defaults on corrupted JSON.
  }
  return { settings: cloneDefaultSettings(), migratedFromLegacy: false };
}

function serializeWorkerError(error: unknown, method: string): SerializedPersistenceError {
  const errObj =
    error instanceof Error
      ? (error as Error & { code?: unknown; errcode?: unknown; errstr?: unknown })
      : undefined;
  return {
    message: errObj?.message ?? (typeof error === 'string' ? error : 'PERSISTENCE_REQUEST_FAILED'),
    name: errObj?.name ?? 'Error',
    method,
    ...(typeof errObj?.code === 'string' ? { code: errObj.code } : {}),
    ...(typeof errObj?.errcode === 'number' ? { sqliteCode: errObj.errcode } : {}),
    ...(typeof errObj?.errstr === 'string'
      ? { sqliteMessage: errObj.errstr.slice(0, 300) }
      : {}),
  };
}

/**
 * Single-writer synchronous SQLite repository backed by Node 24 built-in `node:sqlite`.
 * Used inside the dedicated persistence Worker thread in production, and also constructible
 * directly when `inProcess: true` is selected for fast isolated unit tests.
 */
export class SqliteStore {
  private readonly db: DatabaseSync;
  private closed = false;

  public constructor(public readonly dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.db.exec(SCHEMA_SQL);

    const versionRow = this.db.prepare('PRAGMA user_version').get();
    const currentVersion = asNumber(versionRow?.['user_version']);
    if (currentVersion < SCHEMA_VERSION) {
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('PERSISTENCE_STORE_CLOSED');
    }
  }

  private runInTransaction<T>(work: () => T): T {
    this.assertOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Preserve original transaction failure.
      }
      throw error;
    }
  }

  public getSettings(): StudioSettings {
    this.assertOpen();
    const row = this.db.prepare('SELECT json FROM app_settings WHERE id = 1').get();
    if (!row) {
      return cloneDefaultSettings();
    }
    const { settings, migratedFromLegacy } = hydrateSettingsWithMeta(asString(row['json']));
    if (migratedFromLegacy) {
      this.saveSettings(settings);
    }
    return settings;
  }

  public saveSettings(settings: StudioSettings): void {
    this.assertOpen();
    const validated = StudioSettingsSchema.parse(settings);
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO app_settings (id, json, updated_at)
         VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           json = excluded.json,
           updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(validated), now);
  }

  public listProjects(): VideoProject[] {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT json FROM video_projects ORDER BY order_index ASC, created_at ASC')
      .all();
    const projects: VideoProject[] = [];
    for (const row of rows) {
      const raw = asString(row['json']);
      try {
        const parsed = VideoProjectSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          projects.push(parsed.data);
        }
      } catch {
        // Skip malformed row rather than crashing full listing.
      }
    }
    return projects;
  }

  public getProject(id: string): VideoProject | null {
    this.assertOpen();
    const row = this.db.prepare('SELECT json FROM video_projects WHERE id = ?').get(id);
    if (!row) return null;
    try {
      const parsed = VideoProjectSchema.safeParse(JSON.parse(asString(row['json'])));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  public upsertProject(project: VideoProject): void {
    this.assertOpen();
    const validated = VideoProjectSchema.parse(project);
    this.db
      .prepare(
        `INSERT INTO video_projects (id, order_index, json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           order_index = excluded.order_index,
           json = excluded.json,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        validated.id,
        validated.orderIndex,
        JSON.stringify(validated),
        validated.createdAt,
        validated.updatedAt,
      );
  }

  public deleteProject(id: string): void {
    this.assertOpen();
    this.db.prepare('DELETE FROM video_projects WHERE id = ?').run(id);
  }

  public listSubtitleRows(): SubtitleBatchRow[] {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT json FROM subtitle_rows ORDER BY order_index ASC, id ASC')
      .all();
    const result: SubtitleBatchRow[] = [];
    for (const row of rows) {
      const raw = asString(row['json']);
      try {
        const parsed = SubtitleBatchRowSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          result.push(parsed.data);
        }
      } catch {
        // Skip corrupted row.
      }
    }
    return result;
  }

  public replaceSubtitleRows(rows: SubtitleBatchRow[]): void {
    const validatedRows = rows.map((row) => SubtitleBatchRowSchema.parse(row));
    this.runInTransaction(() => {
      this.db.prepare('DELETE FROM subtitle_rows').run();
      const stmt = this.db.prepare(
        `INSERT INTO subtitle_rows (id, order_index, json, updated_at)
         VALUES (?, ?, ?, ?)`,
      );
      for (const row of validatedRows) {
        stmt.run(row.id, row.order, JSON.stringify(row), row.updatedAt);
      }
    });
  }

  public upsertSubtitleRow(row: SubtitleBatchRow): void {
    this.assertOpen();
    const validated = SubtitleBatchRowSchema.parse(row);
    this.db
      .prepare(
        `INSERT INTO subtitle_rows (id, order_index, json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           order_index = excluded.order_index,
           json = excluded.json,
           updated_at = excluded.updated_at`,
      )
      .run(validated.id, validated.order, JSON.stringify(validated), validated.updatedAt);
  }

  public deleteSubtitleRow(id: string): void {
    this.assertOpen();
    this.db.prepare('DELETE FROM subtitle_rows WHERE id = ?').run(id);
  }

  public recordCreditObservation(obs: CreditObservationInput): void {
    this.assertOpen();
    const modelId = ModelIdSchema.parse(obs.modelId);
    const resolution = VideoResolutionSchema.parse(obs.resolution);
    const durationSec = Math.round(obs.durationSec);
    if (!Number.isInteger(durationSec) || durationSec <= 0) {
      throw new Error('INVALID_OBSERVATION_DURATION');
    }
    if (!Number.isFinite(obs.observedCost) || obs.observedCost < 0) {
      throw new Error('INVALID_OBSERVATION_COST');
    }
    const email = obs.email.trim();
    if (!email) {
      throw new Error('INVALID_OBSERVATION_EMAIL');
    }
    const createdAt =
      typeof obs.createdAt === 'number' && Number.isFinite(obs.createdAt)
        ? Math.round(obs.createdAt)
        : Date.now();

    this.db
      .prepare(
        `INSERT INTO credit_observations (
           model_id, resolution, duration_sec, observed_cost, email, created_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(modelId, resolution, durationSec, obs.observedCost, email, createdAt);
  }

  public listCreditObservations(filter?: CreditObservationFilter): CreditObservationRecord[] {
    this.assertOpen();
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter?.modelId) {
      clauses.push('model_id = ?');
      params.push(ModelIdSchema.parse(filter.modelId));
    }
    if (filter?.resolution) {
      clauses.push('resolution = ?');
      params.push(VideoResolutionSchema.parse(filter.resolution));
    }
    if (typeof filter?.durationSec === 'number') {
      clauses.push('duration_sec = ?');
      params.push(Math.round(filter.durationSec));
    }

    const limit = Math.min(2000, Math.max(1, Math.floor(filter?.limit ?? 200)));
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `
      SELECT id, model_id, resolution, duration_sec, observed_cost, email, created_at
      FROM credit_observations
      ${whereSql}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `;
    const rows = this.db.prepare(sql).all(...params, limit);
    const records: CreditObservationRecord[] = [];
    for (const row of rows) {
      const parsedModel = ModelIdSchema.safeParse(asString(row['model_id']));
      const parsedRes = VideoResolutionSchema.safeParse(asString(row['resolution']));
      if (!parsedModel.success || !parsedRes.success) continue;
      records.push({
        id: asNumber(row['id']),
        modelId: parsedModel.data,
        resolution: parsedRes.data,
        durationSec: asNumber(row['duration_sec']),
        observedCost: asNumber(row['observed_cost']),
        email: asString(row['email']),
        createdAt: asNumber(row['created_at']),
      });
    }
    return records;
  }

  public appendLog(
    level: LogLevel,
    category: string,
    message: string,
    meta?: Record<string, unknown>,
  ): void {
    this.assertOpen();
    const safeLevel: LogLevel = VALID_LOG_LEVELS.has(level) ? level : 'info';
    const metaJson = meta !== undefined ? JSON.stringify(meta) : null;
    this.db
      .prepare(
        `INSERT INTO event_log (ts, level, category, message, meta_json)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(Date.now(), safeLevel, category, message, metaJson);
  }

  public listRecentLogs(limit = 200): EventLogRecord[] {
    this.assertOpen();
    const safeLimit = Math.min(2000, Math.max(1, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT id, ts, level, category, message, meta_json
         FROM event_log
         ORDER BY ts DESC, id DESC
         LIMIT ?`,
      )
      .all(safeLimit);

    return rows.map((row) => {
      const rawLevel = asString(row['level']) as LogLevel;
      const level: LogLevel = VALID_LOG_LEVELS.has(rawLevel) ? rawLevel : 'info';
      const rawMeta = asNullableString(row['meta_json']);
      let meta: Record<string, unknown> | null = null;
      if (rawMeta !== null) {
        try {
          const parsed: unknown = JSON.parse(rawMeta);
          if (isRecord(parsed)) {
            meta = parsed;
          }
        } catch {
          meta = null;
        }
      }
      return {
        id: asNumber(row['id']),
        ts: asNumber(row['ts']),
        level,
        category: asString(row['category']),
        message: asString(row['message']),
        meta,
      };
    });
  }

  public listBrowserServicePrefs(): BrowserServicePreferenceRecord[] {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT client_id, service_id, enabled, updated_at FROM browser_services ORDER BY updated_at ASC')
      .all();
    const out: BrowserServicePreferenceRecord[] = [];
    for (const row of rows) {
      const clientId = asString(row['client_id']).trim();
      const serviceId = asString(row['service_id']).trim();
      if (!clientId || (serviceId !== 'flow' && serviceId !== 'vids')) continue;
      out.push({
        clientId,
        serviceId,
        enabled: asNumber(row['enabled']) === 1,
        updatedAt: asNumber(row['updated_at']),
      });
    }
    return out;
  }

  public setBrowserServicePref(clientId: string, serviceId: 'flow' | 'vids', enabled: boolean): void {
    this.assertOpen();
    const cleanClient = clientId.trim();
    if (!cleanClient) {
      throw new Error('INVALID_BROWSER_CLIENT_ID');
    }
    if (serviceId !== 'flow' && serviceId !== 'vids') {
      throw new Error(`INVALID_SERVICE_ID:${serviceId}`);
    }
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO browser_services (client_id, service_id, enabled, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(client_id, service_id) DO UPDATE SET
           enabled = excluded.enabled,
           updated_at = excluded.updated_at`,
      )
      .run(cleanClient, serviceId, enabled ? 1 : 0, now);
  }

  public listBrowserAliases(): BrowserAliasRecord[] {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT client_id, alias, updated_at FROM browser_aliases ORDER BY updated_at ASC')
      .all();
    const out: BrowserAliasRecord[] = [];
    for (const row of rows) {
      const clientId = asString(row['client_id']).trim();
      if (!clientId) continue;
      out.push({
        clientId,
        alias: asString(row['alias']),
        updatedAt: asNumber(row['updated_at']),
      });
    }
    return out;
  }

  public setBrowserAlias(clientId: string, alias: string): void {
    this.assertOpen();
    const cleanClient = clientId.trim();
    if (!cleanClient) {
      throw new Error('INVALID_BROWSER_CLIENT_ID');
    }
    const cleanAlias = alias.trim().slice(0, 64);
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO browser_aliases (client_id, alias, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(client_id) DO UPDATE SET
           alias = excluded.alias,
           updated_at = excluded.updated_at`,
      )
      .run(cleanClient, cleanAlias, now);
  }

  public listBrowserModelLocks(): BrowserModelLockRecord[] {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT client_id, model_id, updated_at FROM browser_model_locks ORDER BY updated_at ASC')
      .all();
    const out: BrowserModelLockRecord[] = [];
    for (const row of rows) {
      const clientId = asString(row['client_id']).trim();
      const rawModelId = asString(row['model_id']).trim();
      if (!clientId || !rawModelId || isRetiredFlowModelId(rawModelId)) continue;
      const parsedModel = FlowModelIdSchema.safeParse(rawModelId);
      if (!parsedModel.success) continue;
      out.push({
        clientId,
        modelId: parsedModel.data,
        updatedAt: asNumber(row['updated_at']),
      });
    }
    return out;
  }

  public setBrowserModelLock(clientId: string, modelId: FlowModelId | null): void {
    this.assertOpen();
    const cleanClient = clientId.trim();
    if (!cleanClient) {
      throw new Error('INVALID_BROWSER_CLIENT_ID');
    }
    if (modelId === null || String(modelId).trim().length === 0) {
      this.db.prepare('DELETE FROM browser_model_locks WHERE client_id = ?').run(cleanClient);
      return;
    }
    const parsedModel = FlowModelIdSchema.parse(modelId);
    if (isRetiredFlowModelId(parsedModel)) {
      throw new Error(`RETIRED_FLOW_MODEL_ID:${parsedModel}`);
    }
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO browser_model_locks (client_id, model_id, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(client_id) DO UPDATE SET
           model_id = excluded.model_id,
           updated_at = excluded.updated_at`,
      )
      .run(cleanClient, parsedModel, now);
  }

  public listUploadedAssets(email: string, pageKey?: string): BrowserUploadedAssetRecord[] {
    this.assertOpen();
    const cleanEmail = normalizePersistenceEmail(email);
    const hasPageKey = pageKey !== undefined;
    const cleanPageKey = hasPageKey
      ? requireNonEmptyText(pageKey, 'INVALID_UPLOADED_ASSET_PAGE_KEY')
      : null;

    const rows =
      cleanPageKey !== null
        ? this.db
            .prepare(
              `SELECT email, page_key, sha256, file_name, media_id, src, updated_at
               FROM browser_uploaded_assets
               WHERE email = ? AND page_key = ?
               ORDER BY updated_at DESC, sha256 ASC`,
            )
            .all(cleanEmail, cleanPageKey)
        : this.db
            .prepare(
              `SELECT email, page_key, sha256, file_name, media_id, src, updated_at
               FROM browser_uploaded_assets
               WHERE email = ?
               ORDER BY updated_at DESC, page_key ASC, sha256 ASC`,
            )
            .all(cleanEmail);

    return rows.map((row) => ({
      email: asString(row['email']),
      pageKey: asString(row['page_key']),
      sha256: asString(row['sha256']),
      fileName: asString(row['file_name']),
      mediaId: asNullableString(row['media_id']),
      src: asNullableString(row['src']),
      updatedAt: asNumber(row['updated_at']),
    }));
  }

  public upsertUploadedAsset(record: BrowserUploadedAssetRecord): void {
    this.assertOpen();
    if (!isRecord(record)) {
      throw new Error('INVALID_UPLOADED_ASSET_RECORD');
    }
    const cleanEmail = normalizePersistenceEmail(record.email);
    const cleanPageKey = requireNonEmptyText(record.pageKey, 'INVALID_UPLOADED_ASSET_PAGE_KEY');
    const cleanSha256 = requireNonEmptyText(record.sha256, 'INVALID_UPLOADED_ASSET_SHA256');
    const fileName = typeof record.fileName === 'string' ? record.fileName.trim() : '';
    const mediaId = normalizeNullableText(record.mediaId);
    const src = normalizeNullableText(record.src);
    const updatedAt = normalizeEpochMs(record.updatedAt);

    this.db
      .prepare(
        `INSERT INTO browser_uploaded_assets (
           email, page_key, sha256, file_name, media_id, src, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(email, page_key, sha256) DO UPDATE SET
           file_name = excluded.file_name,
           media_id = excluded.media_id,
           src = excluded.src,
           updated_at = excluded.updated_at`,
      )
      .run(cleanEmail, cleanPageKey, cleanSha256, fileName, mediaId, src, updatedAt);
  }

  public listMediaClaims(email: string, pageKey: string): BrowserMediaClaimRecord[] {
    this.assertOpen();
    const cleanEmail = normalizePersistenceEmail(email);
    const cleanPageKey = requireNonEmptyText(pageKey, 'INVALID_MEDIA_CLAIM_PAGE_KEY');

    const rows = this.db
      .prepare(
        `SELECT email, page_key, media_token, segment_id, project_id, kind, created_at
         FROM browser_media_claims
         WHERE email = ? AND page_key = ?
         ORDER BY created_at DESC, media_token ASC`,
      )
      .all(cleanEmail, cleanPageKey);

    const out: BrowserMediaClaimRecord[] = [];
    for (const row of rows) {
      const rawKind = asString(row['kind']);
      if (rawKind !== 'baseline' && rawKind !== 'claimed' && rawKind !== 'rejected') continue;
      out.push({
        email: asString(row['email']),
        pageKey: asString(row['page_key']),
        mediaToken: asString(row['media_token']),
        segmentId: asNullableString(row['segment_id']),
        projectId: asNullableString(row['project_id']),
        kind: rawKind,
        createdAt: asNumber(row['created_at']),
      });
    }
    return out;
  }

  public upsertMediaClaims(records: ReadonlyArray<BrowserMediaClaimRecord>): void {
    this.assertOpen();
    if (!Array.isArray(records)) {
      throw new Error('INVALID_MEDIA_CLAIMS_LIST');
    }
    if (records.length === 0) {
      return;
    }

    this.runInTransaction(() => {
      const stmt = this.db.prepare(
        `INSERT INTO browser_media_claims (
           email, page_key, media_token, segment_id, project_id, kind, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(email, page_key, media_token) DO UPDATE SET
           segment_id = excluded.segment_id,
           project_id = excluded.project_id,
           kind = excluded.kind,
           created_at = excluded.created_at
         WHERE excluded.kind <> 'baseline' OR browser_media_claims.kind = 'baseline'`,
      );
      for (const record of records) {
        if (!isRecord(record)) {
          throw new Error('INVALID_MEDIA_CLAIM_RECORD');
        }
        const cleanEmail = normalizePersistenceEmail(record.email);
        const cleanPageKey = requireNonEmptyText(record.pageKey, 'INVALID_MEDIA_CLAIM_PAGE_KEY');
        const cleanToken = requireNonEmptyText(record.mediaToken, 'INVALID_MEDIA_CLAIM_TOKEN');
        if (
          record.kind !== 'baseline' &&
          record.kind !== 'claimed' &&
          record.kind !== 'rejected'
        ) {
          throw new Error(`INVALID_MEDIA_CLAIM_KIND:${String(record.kind)}`);
        }
        const segmentId = normalizeNullableText(record.segmentId);
        const projectId = normalizeNullableText(record.projectId);
        const createdAt = normalizeEpochMs(record.createdAt);
        stmt.run(cleanEmail, cleanPageKey, cleanToken, segmentId, projectId, record.kind, createdAt);
      }
    });
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Best-effort WAL checkpoint before closing.
    }
    this.db.close();
  }
}

export function dispatchStoreMethod(
  store: SqliteStore,
  method: PersistenceMethod,
  args: ReadonlyArray<unknown>,
): unknown {
  switch (method) {
    case 'getSettings':
      return store.getSettings();
    case 'saveSettings':
      store.saveSettings(args[0] as StudioSettings);
      return undefined;
    case 'listProjects':
      return store.listProjects();
    case 'getProject':
      return store.getProject(String(args[0] ?? ''));
    case 'upsertProject':
      store.upsertProject(args[0] as VideoProject);
      return undefined;
    case 'deleteProject':
      store.deleteProject(String(args[0] ?? ''));
      return undefined;
    case 'listSubtitleRows':
      return store.listSubtitleRows();
    case 'replaceSubtitleRows':
      store.replaceSubtitleRows(args[0] as SubtitleBatchRow[]);
      return undefined;
    case 'upsertSubtitleRow':
      store.upsertSubtitleRow(args[0] as SubtitleBatchRow);
      return undefined;
    case 'deleteSubtitleRow':
      store.deleteSubtitleRow(String(args[0] ?? ''));
      return undefined;
    case 'recordCreditObservation':
      store.recordCreditObservation(args[0] as CreditObservationInput);
      return undefined;
    case 'listCreditObservations':
      return store.listCreditObservations(args[0] as CreditObservationFilter | undefined);
    case 'appendLog':
      store.appendLog(
        args[0] as LogLevel,
        String(args[1] ?? ''),
        String(args[2] ?? ''),
        args[3] as Record<string, unknown> | undefined,
      );
      return undefined;
    case 'listRecentLogs':
      return store.listRecentLogs(typeof args[0] === 'number' ? args[0] : undefined);
    case 'listBrowserServicePrefs':
      return store.listBrowserServicePrefs();
    case 'setBrowserServicePref':
      store.setBrowserServicePref(
        String(args[0] ?? ''),
        (args[1] === 'vids' ? 'vids' : 'flow'),
        Boolean(args[2]),
      );
      return undefined;
    case 'listBrowserAliases':
      return store.listBrowserAliases();
    case 'setBrowserAlias':
      store.setBrowserAlias(String(args[0] ?? ''), String(args[1] ?? ''));
      return undefined;
    case 'listBrowserModelLocks':
      return store.listBrowserModelLocks();
    case 'setBrowserModelLock':
      store.setBrowserModelLock(
        String(args[0] ?? ''),
        args[1] === null || args[1] === undefined ? null : String(args[1]),
      );
      return undefined;
    case 'listUploadedAssets':
      return store.listUploadedAssets(
        String(args[0] ?? ''),
        typeof args[1] === 'string' ? args[1] : undefined,
      );
    case 'upsertUploadedAsset':
      store.upsertUploadedAsset(args[0] as BrowserUploadedAssetRecord);
      return undefined;
    case 'listMediaClaims':
      return store.listMediaClaims(String(args[0] ?? ''), String(args[1] ?? ''));
    case 'upsertMediaClaims':
      store.upsertMediaClaims(args[0] as ReadonlyArray<BrowserMediaClaimRecord>);
      return undefined;
    case 'close':
      store.close();
      return undefined;
  }
}

function isPersistenceWorkerData(data: unknown): data is PersistenceWorkerData {
  return (
    isRecord(data) &&
    data[PERSISTENCE_WORKER_SENTINEL] === true &&
    typeof data['dbPath'] === 'string' &&
    data['dbPath'].trim().length > 0
  );
}

function isValidRequestMessage(message: unknown): message is PersistenceRequestMessage {
  return (
    isRecord(message) &&
    typeof message['id'] === 'number' &&
    Number.isSafeInteger(message['id']) &&
    typeof message['method'] === 'string' &&
    Array.isArray(message['args'])
  );
}

function startWorkerLoop(): void {
  if (isMainThread || !parentPort || !isPersistenceWorkerData(workerData)) {
    return;
  }

  const port = parentPort;
  const dbPath = workerData.dbPath;
  let store: SqliteStore | null = null;
  let closing = false;
  let activeCount = 0;

  const postReply = (reply: PersistenceReplyMessage): void => {
    port.postMessage(reply);
  };

  try {
    store = new SqliteStore(dbPath);
    const activeStore = store;

    port.on('message', (message: unknown) => {
      if (!isValidRequestMessage(message)) {
        return;
      }

      const { id, method, args } = message;
      if (closing) {
        postReply({
          kind: 'error',
          id,
          error: serializeWorkerError(new Error('PERSISTENCE_WORKER_CLOSING'), method),
        });
        return;
      }

      if (method === 'close') {
        closing = true;
        try {
          activeStore.close();
          postReply({ kind: 'result', id, value: undefined });
        } catch (error) {
          postReply({ kind: 'error', id, error: serializeWorkerError(error, method) });
        } finally {
          port.close();
        }
        return;
      }

      if (activeCount >= MAX_PENDING_JOBS) {
        postReply({
          kind: 'error',
          id,
          error: serializeWorkerError(new Error('PERSISTENCE_QUEUE_FULL'), method),
        });
        return;
      }

      activeCount += 1;
      try {
        if (serialize(args).byteLength > MAX_REQUEST_BYTES) {
          throw new Error('PERSISTENCE_REQUEST_TOO_LARGE');
        }
        const value = dispatchStoreMethod(activeStore, method, args);
        if (serialize(value).byteLength > MAX_RESULT_BYTES) {
          throw new Error('PERSISTENCE_RESULT_TOO_LARGE');
        }
        postReply({ kind: 'result', id, value });
      } catch (error) {
        postReply({ kind: 'error', id, error: serializeWorkerError(error, method) });
      } finally {
        activeCount -= 1;
      }
    });

    postReply({ kind: 'ready' });
  } catch (error) {
    try {
      store?.close();
    } catch {
      // Preserve startup failure.
    }
    postReply({ kind: 'error', error: serializeWorkerError(error, 'startup') });
    port.close();
  }
}

startWorkerLoop();
