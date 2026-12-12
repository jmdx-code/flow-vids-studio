import type { FlowModelId, ModelId, VideoResolution } from '../../shared/platform-models.js';

export const SCHEMA_VERSION = 1;

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface CreditObservationInput {
  modelId: ModelId;
  resolution: VideoResolution;
  durationSec: number;
  observedCost: number;
  email: string;
  createdAt?: number;
}

export interface CreditObservationRecord {
  id: number;
  modelId: ModelId;
  resolution: VideoResolution;
  durationSec: number;
  observedCost: number;
  email: string;
  createdAt: number;
}

export interface CreditObservationFilter {
  modelId?: ModelId;
  resolution?: VideoResolution;
  durationSec?: number;
  limit?: number;
}

export interface EventLogRecord {
  id: number;
  ts: number;
  level: LogLevel;
  category: string;
  message: string;
  meta: Record<string, unknown> | null;
}

export interface BrowserServicePreferenceRecord {
  clientId: string;
  serviceId: 'flow' | 'vids';
  enabled: boolean;
  updatedAt: number;
}

export interface BrowserAliasRecord {
  clientId: string;
  alias: string;
  updatedAt: number;
}

export interface BrowserModelLockRecord {
  clientId: string;
  modelId: FlowModelId;
  updatedAt: number;
}

export interface BrowserUploadedAssetRecord {
  email: string;
  pageKey: string;
  sha256: string;
  fileName: string;
  mediaId: string | null;
  src: string | null;
  updatedAt: number;
}

export interface BrowserMediaClaimRecord {
  email: string;
  pageKey: string;
  mediaToken: string;
  segmentId: string | null;
  projectId: string | null;
  kind: 'baseline' | 'claimed' | 'rejected';
  createdAt: number;
}

/**
 * Embedded SQLite schema DDL (bundled directly in TypeScript so it is always
 * available in compiled dist/ and Electron ASAR packages).
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS app_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS video_projects (
  id TEXT PRIMARY KEY,
  order_index INTEGER NOT NULL,
  json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_video_projects_order
  ON video_projects (order_index ASC, created_at ASC);

CREATE TABLE IF NOT EXISTS subtitle_rows (
  id TEXT PRIMARY KEY,
  order_index INTEGER NOT NULL,
  json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_subtitle_rows_order
  ON subtitle_rows (order_index ASC, id ASC);

CREATE TABLE IF NOT EXISTS credit_observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  model_id TEXT NOT NULL,
  resolution TEXT NOT NULL,
  duration_sec INTEGER NOT NULL,
  observed_cost REAL NOT NULL,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_credit_observations_key
  ON credit_observations (model_id, resolution, duration_sec, created_at DESC);

CREATE TABLE IF NOT EXISTS event_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  level TEXT NOT NULL,
  category TEXT NOT NULL,
  message TEXT NOT NULL,
  meta_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_event_log_ts
  ON event_log (ts DESC, id DESC);

CREATE TABLE IF NOT EXISTS browser_services (
  client_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (client_id, service_id)
);

CREATE TABLE IF NOT EXISTS browser_aliases (
  client_id TEXT PRIMARY KEY,
  alias TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS browser_model_locks (
  client_id TEXT PRIMARY KEY,
  model_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS browser_uploaded_assets (
  email TEXT NOT NULL,
  page_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  file_name TEXT NOT NULL,
  media_id TEXT,
  src TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (email, page_key, sha256)
);

CREATE INDEX IF NOT EXISTS idx_browser_uploaded_assets_email_sha
  ON browser_uploaded_assets (email, sha256);

CREATE TABLE IF NOT EXISTS browser_media_claims (
  email TEXT NOT NULL,
  page_key TEXT NOT NULL,
  media_token TEXT NOT NULL,
  segment_id TEXT,
  project_id TEXT,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (email, page_key, media_token)
);

CREATE INDEX IF NOT EXISTS idx_browser_media_claims_page
  ON browser_media_claims (email, page_key, created_at DESC);
`;
