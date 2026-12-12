import type { ReloadExtensionsResponse } from '../../shared/api-contract.js';
import type { ConnectedBridgeClient, WsGateway } from './ws-gateway.js';

const REQUIRED_EXTENSION_CAPABILITIES = [
  'tab-workers-v1',
  'extension-reload-v1',
] as const;

export function compareSemver(a: string, b: string): number {
  const partsA = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const partsB = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(partsA.length, partsB.length, 3);
  for (let i = 0; i < len; i++) {
    const va = partsA[i] ?? 0;
    const vb = partsB[i] ?? 0;
    if (va !== vb) return va > vb ? 1 : -1;
  }
  return 0;
}

export interface ExtensionUpdatesOptions {
  readonly wsGateway: Pick<
    WsGateway,
    'isClientConnected' | 'getClient' | 'listClients' | 'sendCommand'
  >;
  readonly expectedVersion: string;
  readonly expectedBuildHash: string;
  readonly extensionDir: string;
  readonly isBusy: (clientId: string) => boolean | Promise<boolean>;
}

/**
 * Coordinates automatic & manual idle-time hot-reloads (`chrome.runtime.reload()`)
 * across connected MV3 extensions using semver + buildHash comparison and an
 * anti-loop guard (`autoReloadAttempted`).
 */
export class ExtensionUpdates {
  private readonly wsGateway: ExtensionUpdatesOptions['wsGateway'];
  private readonly isBusy: ExtensionUpdatesOptions['isBusy'];
  private expectedVersion: string;
  private expectedBuildHash: string;
  private extensionDir: string;

  public readonly autoReloadAttempted = new Map<string, string>();
  private readonly reloadingClients = new Set<string>();

  constructor(options: ExtensionUpdatesOptions) {
    this.wsGateway = options.wsGateway;
    this.expectedVersion = options.expectedVersion;
    this.expectedBuildHash = options.expectedBuildHash;
    this.extensionDir = options.extensionDir;
    this.isBusy = options.isBusy;
  }

  public getTargetInfo(): {
    expectedVersion: string;
    expectedBuildHash: string;
    extensionDir: string;
  } {
    return {
      expectedVersion: this.expectedVersion,
      expectedBuildHash: this.expectedBuildHash,
      extensionDir: this.extensionDir,
    };
  }

  public setTarget(target: {
    version: string;
    buildHash: string;
    extensionDir?: string;
  }): void {
    const prevKey = this.targetKey();
    this.expectedVersion = target.version;
    this.expectedBuildHash = target.buildHash;
    if (target.extensionDir) {
      this.extensionDir = target.extensionDir;
    }
    if (this.targetKey() !== prevKey) {
      this.autoReloadAttempted.clear();
    }
  }

  private targetKey(): string {
    return `${this.expectedVersion}::${this.expectedBuildHash}`;
  }

  public supportsAutoReload(client: Pick<ConnectedBridgeClient, 'capabilities'>): boolean {
    return Array.isArray(client.capabilities) && client.capabilities.includes('extension-reload-v1');
  }

  public isClientOutdated(
    client: Pick<ConnectedBridgeClient, 'extensionVersion' | 'buildHash' | 'capabilities'>,
  ): boolean {
    const version = (client.extensionVersion || '').trim();
    if (!version) return true;

    const cmp = compareSemver(version, this.expectedVersion);
    // Never downgrade an extension strictly newer than this desktop build.
    if (cmp > 0) return false;
    if (cmp < 0) return true;

    const caps = Array.isArray(client.capabilities) ? client.capabilities : [];
    for (const reqCap of REQUIRED_EXTENSION_CAPABILITIES) {
      if (!caps.includes(reqCap)) return true;
    }

    if (
      this.expectedBuildHash &&
      client.buildHash &&
      client.buildHash !== this.expectedBuildHash
    ) {
      return true;
    }

    return false;
  }

  public async maybeAutoReload(clientId: string): Promise<boolean> {
    if (!this.wsGateway.isClientConnected(clientId)) return false;
    const client = this.wsGateway.getClient(clientId);
    if (!client) return false;

    if (!this.isClientOutdated(client)) {
      this.autoReloadAttempted.delete(clientId);
      return false;
    }

    if (!this.supportsAutoReload(client)) {
      return false;
    }

    const key = this.targetKey();
    if (
      this.autoReloadAttempted.get(clientId) === key ||
      this.reloadingClients.has(clientId)
    ) {
      return false;
    }

    this.reloadingClients.add(clientId);
    try {
      if (await this.isBusy(clientId)) return false;
      // Record attempt before dispatching so an extension loaded from a manually
      // copied stale folder cannot trigger an infinite reload loop.
      this.autoReloadAttempted.set(clientId, key);
      await this.dispatchReload(clientId, 'auto_update');
      return true;
    } catch {
      return false;
    } finally {
      this.reloadingClients.delete(clientId);
    }
  }

  public async reloadAll(clientIds?: readonly string[]): Promise<ReloadExtensionsResponse> {
    const targetIds = clientIds
      ? [...new Set(clientIds)]
      : this.wsGateway.listClients().map((c) => c.clientId);

    let reloaded = 0;
    let skippedBusy = 0;
    let skippedUnsupported = 0;
    let skippedOffline = 0;

    for (const id of targetIds) {
      this.autoReloadAttempted.delete(id);
      if (!this.wsGateway.isClientConnected(id)) {
        skippedOffline += 1;
        continue;
      }
      const client = this.wsGateway.getClient(id);
      if (!client) {
        skippedOffline += 1;
        continue;
      }
      if (!this.supportsAutoReload(client)) {
        skippedUnsupported += 1;
        continue;
      }
      if (await this.isBusy(id)) {
        skippedBusy += 1;
        continue;
      }

      this.reloadingClients.add(id);
      try {
        this.autoReloadAttempted.set(id, this.targetKey());
        await this.dispatchReload(id, 'manual_batch_reload');
        reloaded += 1;
      } catch {
        skippedBusy += 1;
      } finally {
        this.reloadingClients.delete(id);
      }
    }

    return {
      reloaded,
      skippedBusy,
      skippedUnsupported,
      skippedOffline,
      expectedVersion: this.expectedVersion,
      expectedBuildHash: this.expectedBuildHash,
      extensionDir: this.extensionDir,
    };
  }

  private async dispatchReload(clientId: string, reason: string): Promise<void> {
    try {
      await this.wsGateway.sendCommand(
        clientId,
        'extension.reload',
        {
          reason,
          targetVersion: this.expectedVersion,
          targetBuildHash: this.expectedBuildHash,
        },
        4_000,
      );
    } catch (err: unknown) {
      // If the socket closed immediately because chrome.runtime.reload() took effect
      // before the response frame flushed, count it as a clean reload dispatch.
      const msg = err instanceof Error ? err.message : String(err);
      if (!/disconnected|closed|shutting down/i.test(msg)) {
        throw err;
      }
    }
  }
}
