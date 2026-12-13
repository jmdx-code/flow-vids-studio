import fs from 'node:fs';
import path from 'node:path';
import type {
  AspectRatio,
  FlowModelId,
  ModelId,
  PlatformId,
  VideoResolution,
} from '../../shared/platform-models.js';

// ============================================================================
// Shared Automation Driver Contract (used by both Flow and Vids drivers)
// ============================================================================

export type FailoverCode =
  | 'credits_exhausted'
  | 'rate_limited'
  | 'auth_expired'
  | 'access_denied'
  | 'policy_violation'
  | 'unusual_activity'
  | 'vids_quota_exceeded'
  | 'server_error'
  | 'browser_disconnected'
  | 'duration_clamped'
  | 'model_lock_blocked';

export interface GenerationDriverProgress {
  stage: string;
  progress: number;
  message?: string;
}

export const MAX_PAGE_RELOADS = 2;

export interface GenerationDriverInput {
  clientId: string;
  tabId: number;
  projectId: string;
  segmentId: string;
  segmentIndex: number;
  platform: PlatformId;
  modelId: ModelId;
  fallbackModelId?: FlowModelId | null;
  lockedModel?: boolean;
  requireZeroCredits?: boolean;
  resolution: VideoResolution;
  aspectRatio: AspectRatio;
  durationSec: number;
  outputsPerPrompt: number;
  renderedPrompt: string;
  segmentText: string;
  startAssetPath: string | null;
  endAssetPath: string | null;
  startAssetSha256?: string | null;
  endAssetSha256?: string | null;
  workerUploadedAssetHashes?: ReadonlyArray<string>;
  allowedAssetRoots?: ReadonlyArray<string>;
  downloadFilename: string;
  maxWaitMs?: number;
  pollIntervalMs?: number;
  useTempTab?: boolean;
  tempTabUrl?: string;
  allowUnboundFallback?: boolean;
  concurrentSiblingsActive?: boolean;
  isConcurrentActive?: () => boolean;
  /** Reserve one page refresh across retries of this segment. Zero means stop. */
  reservePageReload?: () => number;
  knownEmail?: string | null;
  knownCredits?: number | null;
  knownActiveModelId?: ModelId | null;
  knownPageUrl?: string | null;
  knownProbedAt?: number | null;
  knownBaselineTokens?: ReadonlyArray<string>;
  knownUploadedAssets?: ReadonlyArray<{
    sha256: string;
    fileName: string;
    mediaId?: string | null;
    src?: string | null;
  }>;
  onAssetUploaded?: (asset: {
    sha256: string;
    fileName: string;
    pageUrl: string;
    email: string | null;
    mediaId: string | null;
    src: string | null;
  }) => void;
  /** Last durable ownership check before a potentially billable button press. */
  beforeSubmit?: () => Promise<void>;
  /** In manual mode no submit input is dispatched. Wait for a real Flow receipt. */
  flowManualSubmit?: boolean;
  onManualSubmitReady?: (tabId: number) => Promise<void>;
  onBaselineObserved?: (info: {
    email: string | null;
    pageUrl: string;
    tokens: string[];
  }) => void;
  onSubmitted?: (info: {
    email: string | null;
    pageUrl: string;
    mediaId: string | null;
  }) => void;
  onSubmissionTelemetry?: (info: {
    email: string | null;
    pageUrl: string;
    assignedClientId: string;
    assignedTabId: number;
    submittedAt: number;
    assetSignature: string | null;
  }) => void;
  onProgress?: (event: GenerationDriverProgress) => void;
  signal?: AbortSignal;
}

export interface GenerationDriverResult {
  ok: boolean;
  email: string | null;
  creditsBefore: number | null;
  creditsAfter: number | null;
  mediaId: string | null;
  downloadUrl: string | null;
  downloadedFilePath: string | null;
  actualModelId?: ModelId | null;
  appliedDurationSec?: number | null;
  uploadedAssetHashes?: string[];
  alreadySubmitted?: boolean;
  assignedClientId?: string;
  assignedTabId?: number;
  submittedAt?: number | null;
  assetSignature?: string | null;
  errorCode?: string;
  diagnosticMessage?: string;
  failoverCode?: FailoverCode;
  error?: string;
  httpStatus?: number;
  tempTabId?: number | null;
}

export type FlowGenerationResult = GenerationDriverResult;

export interface AccountProbeResult {
  email: string | null;
  creditsBalance: number | null;
}

export interface AutomationDriver {
  readonly platform: PlatformId;
  generate(input: GenerationDriverInput): Promise<GenerationDriverResult>;
  probeAccount(clientId: string, tabId: number): Promise<AccountProbeResult>;
}

const ALLOWED_LOCAL_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp']);

/**
 * Strictly validate a local image asset path before passing it to file upload.
 */
export function validateLocalImageAssetPath(
  filePath: string,
  allowedAssetRoots?: ReadonlyArray<string>,
): string {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('Asset path must be a non-empty string');
  }
  const trimmed = filePath.trim();
  if (/[\x00-\x1f]/.test(trimmed) || trimmed.startsWith('\\\\')) {
    throw new Error(`Rejected unsafe asset path: ${trimmed}`);
  }
  if (!path.isAbsolute(trimmed)) {
    throw new Error(`Asset path must be absolute: ${trimmed}`);
  }
  const rest = /^[A-Za-z]:/.test(trimmed) ? trimmed.slice(2) : trimmed;
  if (rest.includes(':')) {
    throw new Error(`Rejected alternate data stream path: ${trimmed}`);
  }
  if (rest.split(/[\\/]/).includes('..')) {
    throw new Error(`Rejected path traversal in asset path: ${trimmed}`);
  }
  const ext = path.extname(trimmed).toLowerCase();
  if (!ALLOWED_LOCAL_IMAGE_EXTS.has(ext)) {
    throw new Error(`Unsupported image extension "${ext}" for Flow upload`);
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(trimmed);
  } catch {
    throw new Error(`Asset file does not exist: ${trimmed}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Asset path is not a regular file: ${trimmed}`);
  }

  const realFile = fs.realpathSync(trimmed);
  if (allowedAssetRoots && allowedAssetRoots.length > 0) {
    const normalizedFile =
      process.platform === 'win32' ? realFile.toLowerCase() : realFile;
    const withinRoot = allowedAssetRoots.some((root) => {
      try {
        const realRoot = fs.realpathSync(root);
        const normRoot =
          process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
        const rootWithSep = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
        return normalizedFile === normRoot || normalizedFile.startsWith(rootWithSep);
      } catch {
        return false;
      }
    });
    if (!withinRoot) {
      throw new Error(`Asset path is outside allowed asset roots: ${realFile}`);
    }
  }

  return realFile;
}
