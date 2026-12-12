import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface ExtensionBuildInfo {
  version: string;
  buildHash: string;
  extensionId: string | null;
}

export interface ExtensionSyncResult {
  extensionDir: string;
  version: string;
  buildHash: string;
  extensionId: string | null;
  changedFiles: string[];
}

export interface ExtensionBridgeConfig {
  bridgeToken: string;
  bridgePort: number;
}

const EXTENSION_ID_RE = /^[a-p]{32}$/;

/**
 * Derive Chromium's deterministic 32-character `[a-p]` Extension ID from a
 * base64-encoded DER SubjectPublicKeyInfo `manifest.json` `"key"` field.
 */
export function computeExtensionIdFromManifestKey(base64Key: unknown): string | null {
  if (typeof base64Key !== 'string') return null;
  const trimmed = base64Key.trim();
  if (!trimmed) return null;
  try {
    const der = Buffer.from(trimmed, 'base64');
    if (der.length < 32) return null;
    const digest = createHash('sha256').update(der).digest();
    let id = '';
    for (let i = 0; i < 16; i++) {
      const byte = digest[i] ?? 0;
      id += String.fromCharCode(97 + ((byte >>> 4) & 0x0f));
      id += String.fromCharCode(97 + (byte & 0x0f));
    }
    return EXTENSION_ID_RE.test(id) ? id : null;
  } catch {
    return null;
  }
}

export function resolveProductExtensionDir(appUserDataDir: string): string {
  return path.join(path.resolve(appUserDataDir), 'extension');
}

export async function computeExtensionBuildHash(dir: string): Promise<string> {
  const hasher = createHash('sha256');
  for (const name of ['manifest.json', 'worker.js']) {
    try {
      const bytes = await readFile(path.join(dir, name));
      hasher.update(name);
      hasher.update(bytes);
    } catch {
      // Missing optional/partial file
    }
  }
  const workersDir = path.join(dir, 'workers');
  try {
    const entries = (await readdir(workersDir, { withFileTypes: true }))
      .filter((e) => e.isFile() && e.name.endsWith('.js'))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      hasher.update(entry.name);
      hasher.update(await readFile(path.join(workersDir, entry.name)));
    }
  } catch {
    // No workers dir yet
  }
  return hasher.digest('hex').slice(0, 12);
}

export async function readExtensionBuildInfo(dir: string): Promise<ExtensionBuildInfo> {
  const manifestRaw = await readFile(path.join(dir, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(manifestRaw) as { version?: unknown; key?: unknown };
  const version = typeof manifest.version === 'string' ? manifest.version.trim() : '';
  if (!/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version)) {
    throw new Error(`EXTENSION_MANIFEST_INVALID: ${dir}`);
  }

  let extensionId = computeExtensionIdFromManifestKey(manifest.key);

  try {
    const metaRaw = await readFile(path.join(dir, 'build-meta.json'), 'utf8');
    const meta = JSON.parse(metaRaw) as { buildHash?: unknown; extensionId?: unknown };
    if (
      !extensionId &&
      typeof meta.extensionId === 'string' &&
      EXTENSION_ID_RE.test(meta.extensionId.trim())
    ) {
      extensionId = meta.extensionId.trim();
    }
    if (typeof meta.buildHash === 'string' && meta.buildHash.trim().length > 0) {
      return { version, buildHash: meta.buildHash.trim().slice(0, 64), extensionId };
    }
  } catch {
    // Fall back to deterministic digest when build-meta.json is absent
  }

  return {
    version,
    buildHash: await computeExtensionBuildHash(dir),
    extensionId,
  };
}

async function atomicWriteIfChanged(
  targetPath: string,
  bytes: Buffer,
  mode?: number,
): Promise<boolean> {
  const existing = await readFile(targetPath).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
  if (existing && existing.equals(bytes)) {
    return false;
  }
  await mkdir(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, bytes, mode !== undefined ? { mode } : undefined);
    await rename(tempPath, targetPath);
    return true;
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

/**
 * Atomically writes the local pairing config (`bridge-config.json`) into the
 * synced per-user extension directory (not exposed via `web_accessible_resources`,
 * so only the extension itself can read it via `chrome.runtime.getURL`).
 */
export async function writeExtensionBridgeConfig(
  extensionDir: string,
  config: ExtensionBridgeConfig,
): Promise<string> {
  const configPath = path.join(path.resolve(extensionDir), 'bridge-config.json');
  const payload = Buffer.from(
    `${JSON.stringify(
      {
        bridgeToken: config.bridgeToken,
        bridgePort: config.bridgePort,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  await atomicWriteIfChanged(configPath, payload, 0o600);
  return configPath;
}

/**
 * Atomically mirrors the bundled MV3 extension from `sourceDir` (`extension-build/`
 * or `resources/extension/`) into the stable per-user extension directory so all
 * user browsers can load once and auto-reload across app/extension updates.
 */
export async function syncProductExtensionDirectory(
  sourceDir: string,
  targetDir: string,
): Promise<ExtensionSyncResult> {
  const info = await readExtensionBuildInfo(sourceDir);
  await mkdir(targetDir, { recursive: true });

  const changedFiles: string[] = [];

  for (const name of ['manifest.json', 'worker.js']) {
    const bytes = await readFile(path.join(sourceDir, name));
    if (await atomicWriteIfChanged(path.join(targetDir, name), bytes)) {
      changedFiles.push(name);
    }
  }

  for (const optionalName of ['icon.png', 'build-meta.json']) {
    const bytes = await readFile(path.join(sourceDir, optionalName)).catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
        return null;
      },
    );
    if (bytes) {
      if (await atomicWriteIfChanged(path.join(targetDir, optionalName), bytes)) {
        changedFiles.push(optionalName);
      }
    }
  }

  const srcWorkersDir = path.join(sourceDir, 'workers');
  const dstWorkersDir = path.join(targetDir, 'workers');
  const expectedWorkerFiles = new Set<string>();
  try {
    const entries = await readdir(srcWorkersDir, { withFileTypes: true });
    await mkdir(dstWorkersDir, { recursive: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
      expectedWorkerFiles.add(entry.name);
      const bytes = await readFile(path.join(srcWorkersDir, entry.name));
      if (await atomicWriteIfChanged(path.join(dstWorkersDir, entry.name), bytes)) {
        changedFiles.push(`workers/${entry.name}`);
      }
    }
  } catch (err: unknown) {
    if (!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) {
      throw err;
    }
  }

  // Remove stale worker files that no longer exist in sourceDir/workers
  try {
    const existingWorkers = await readdir(dstWorkersDir, { withFileTypes: true });
    for (const entry of existingWorkers) {
      if (entry.isFile() && entry.name.endsWith('.js') && !expectedWorkerFiles.has(entry.name)) {
        await rm(path.join(dstWorkersDir, entry.name), { force: true });
        changedFiles.push(`workers/${entry.name} (removed)`);
      }
    }
  } catch {
    // Workers folder might not exist yet
  }

  return {
    extensionDir: targetDir,
    version: info.version,
    buildHash: info.buildHash,
    extensionId: info.extensionId,
    changedFiles,
  };
}
