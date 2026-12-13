import type {
  AccountProbeResult,
  AutomationDriver,
  GenerationDriverInput,
  GenerationDriverResult,
} from '../../infrastructure/automation/flow-driver.js';
import type { BrowserServiceRegistry } from '../../infrastructure/bridge/browser-service-registry.js';
import type { CdpBridgeTransport } from '../../infrastructure/bridge/cdp-session-relay.js';
import type { ExtensionUpdates } from '../../infrastructure/bridge/extension-updates.js';
import type { LocalBrowserLabels } from '../../infrastructure/bridge/local-browser-labels.js';
import type { TabWorkerCluster } from '../../infrastructure/bridge/tab-worker-cluster.js';
import type { WsGateway } from '../../infrastructure/bridge/ws-gateway.js';
import type { ComponentManager } from '../../infrastructure/media/component-manager.js';
import type { PersistenceClient } from '../../infrastructure/persistence/persistence-client.js';
import type { FlowModelId, ModelId, PlatformId } from '../../shared/platform-models.js';
import type { BrowserWorkerState, VideoProject, VideoSegment } from '../../shared/types.js';
import type { StudioEventHub } from '../event-hub.js';
import type { ProjectService } from '../project-service.js';
import type { SubtitleStudioService } from '../subtitle-studio-service.js';

export interface OrchestratorDriverInput extends GenerationDriverInput {
  startAssetSha256: string | null;
  endAssetSha256: string | null;
  workerUploadedAssetHashes: string[];
  concurrentSiblingsActive?: boolean;
  isConcurrentActive?: () => boolean;
  allowUnboundFallback?: boolean;
}

export interface OrchestratorDriverResult extends GenerationDriverResult {
  uploadedAssetHashes?: string[];
}

export interface OrchestratorAutomationDriver extends AutomationDriver {
  generate(input: OrchestratorDriverInput): Promise<OrchestratorDriverResult>;
  probeAccount(clientId: string, tabId: number): Promise<AccountProbeResult>;
}

export type AutomationDriverFactory = (
  platform: PlatformId,
  transport: CdpBridgeTransport,
) => OrchestratorAutomationDriver;

export interface PipelineOrchestratorOptions {
  projectService: ProjectService;
  subtitleStudioService: SubtitleStudioService;
  wsGateway: WsGateway;
  tabWorkerCluster?: TabWorkerCluster;
  serviceRegistry?: BrowserServiceRegistry;
  localBrowserLabels?: LocalBrowserLabels;
  extensionUpdates?: ExtensionUpdates;
  componentManager: ComponentManager;
  persistence: PersistenceClient;
  eventHub: StudioEventHub;
  defaultOutputRootDir: string;
  tempDir?: string;
  driverFactory?: AutomationDriverFactory;
  watchdogIntervalMs?: number;
  maxTransientRetries?: number;
  flowLaunchStaggerMs?: number;
  canaryProveDelayMs?: number;
}

export interface InFlightTaskHandle {
  projectId: string;
  segmentId: string;
  clientId: string;
  email: string;
  effectivePlatform?: PlatformId;
  abortController: AbortController;
  promise: Promise<void>;
}

export interface ClaimedClipFingerprint {
  segmentIndex: number;
  mediaId: string | null;
  urlKey: string | null;
  sha256: string;
}

export interface LaunchSegmentTaskParams {
  project: VideoProject;
  segment: VideoSegment;
  worker: BrowserWorkerState;
  effectivePlatform: PlatformId;
  effectiveModelId: ModelId;
  effectiveFallbackModelId: FlowModelId | null;
  lockedModel: boolean;
  requireZeroCredits: boolean;
  effectiveCost: number;
  startAssetSha256: string | null;
  endAssetSha256: string | null;
}

export interface SubmittedOrphanRecord {
  email: string;
  pageKey: string;
  submittedAt: number;
}

export interface SubmissionTelemetryRecord {
  email: string;
  pageKey: string;
  assignedClientId: string;
  assignedTabId: number;
  submittedAt: number;
  assetSignature: string | null;
}

export const DEFAULT_WATCHDOG_INTERVAL_MS = 1_000;
export const DEFAULT_MAX_TRANSIENT_RETRIES = 2;
export const PROBE_THROTTLE_MS = 8_000;

export function normalizeRealMediaId(mediaId: string | null | undefined): string | null {
  if (typeof mediaId !== 'string') return null;
  const trimmed = mediaId.trim();
  if (!trimmed || /^flow_/i.test(trimmed)) return null;
  return trimmed;
}

export function formatWorkerBrowserLabel(
  worker:
    | {
        alias?: string | null;
        browserProfileName?: string | null;
        displayName?: string | null;
      }
    | undefined,
  email?: string | null,
): string | null {
  if (worker) {
    const alias = typeof worker.alias === 'string' ? worker.alias.trim() : '';
    if (alias.length > 0) return alias;
    const profile =
      typeof worker.browserProfileName === 'string'
        ? worker.browserProfileName.trim()
        : '';
    if (profile.length > 0) {
      return /^\d+$/.test(profile) ? `浏览器 ${profile}` : profile;
    }
    const displayName =
      typeof worker.displayName === 'string' ? worker.displayName.trim() : '';
    if (displayName.length > 0) return displayName;
  }
  const normalized = typeof email === 'string' ? email.trim() : '';
  if (normalized.length > 0) {
    const at = normalized.indexOf('@');
    return at > 0 ? normalized.slice(0, at) : normalized.slice(0, 18);
  }
  return null;
}

export function sanitizeDirSegment(raw: string, fallback: string): string {
  const cleaned = String(raw ?? '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
  return cleaned.length > 0 && cleaned !== '.' && cleaned !== '..'
    ? cleaned.slice(0, 80)
    : fallback;
}

export function mapDriverStageToSegmentStatus(stage: string): VideoSegment['status'] {
  switch (stage) {
    case 'probing':
    case 'configuring':
    case 'clearing_frames':
      return 'claimed';
    case 'uploading':
      return 'uploading';
    case 'submitting':
      return 'submitting';
    case 'polling':
      return 'polling';
    case 'downloading':
      return 'downloading';
    case 'qc_checking':
      return 'qc_checking';
    case 'ready':
      return 'ready';
    default:
      return 'polling';
  }
}
