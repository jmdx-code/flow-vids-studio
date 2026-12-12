import { open, readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MAX_PASS_BYTES = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const LOOKUP_BACKOFF_MS = 60_000;
const EXT_ID_RE = /^[a-p]{32}$/;

interface ProfileFolderEntry {
  key: string;
  root: string;
  folder: string;
  name: string;
}

export interface LocalBrowserLabelsOptions {
  readonly roots?: readonly string[];
  readonly extensionIds?: readonly string[];
  readonly now?: () => number;
  readonly readFileSlice?: (location: string, size: number) => Promise<Buffer>;
}

export function defaultBrowserUserDataRoots(platform = process.platform): string[] {
  const envOverride = process.env['STUDIO_BROWSER_USER_DATA_DIRS']?.trim();
  if (envOverride) {
    return envOverride
      .split(/[;\n]/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }

  if (platform === 'win32') {
    const localAppData =
      process.env['LOCALAPPDATA']?.trim() || path.join(os.homedir(), 'AppData', 'Local');
    return [
      path.join(localAppData, 'Google', 'Chrome', 'User Data'),
      path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data'),
      path.join(localAppData, 'Microsoft', 'Edge', 'User Data'),
      path.join(localAppData, 'Chromium', 'User Data'),
    ];
  }

  if (platform === 'darwin') {
    const appSupport = path.join(os.homedir(), 'Library', 'Application Support');
    return [
      path.join(appSupport, 'Google', 'Chrome'),
      path.join(appSupport, 'BraveSoftware', 'Brave-Browser'),
      path.join(appSupport, 'Microsoft Edge'),
      path.join(appSupport, 'Chromium'),
    ];
  }

  const xdgConfig = process.env['XDG_CONFIG_HOME']?.trim() || path.join(os.homedir(), '.config');
  return [
    path.join(xdgConfig, 'google-chrome'),
    path.join(xdgConfig, 'BraveSoftware', 'Brave-Browser'),
    path.join(xdgConfig, 'microsoft-edge'),
    path.join(xdgConfig, 'chromium'),
  ];
}

async function defaultReadFileSlice(location: string, size: number): Promise<Buffer> {
  const handle = await open(location, 'r');
  try {
    const buf = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const res = await handle.read(buf, offset, size - offset, offset);
      if (!res.bytesRead) break;
      offset += res.bytesRead;
    }
    return buf.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

function isCandidateProfileFolder(folder: string): boolean {
  if (/^(Default|Profile \d+)$/.test(folder)) return true;
  if (!folder || /^(System Profile|Guest Profile)$/i.test(folder)) return false;
  return !folder.startsWith('.');
}

/**
 * Strictly read-only resolver that correlates connected MV3 `clientId` UUIDs
 * back to human-recognizable Chromium profile names (e.g. "004", "1号主力")
 * by scanning `<User Data>/Local State` and `<Profile>/Local Extension Settings/<extId>/*.ldb|*.log`.
 * Never spawns or terminates any browser process.
 */
export class LocalBrowserLabels {
  private readonly roots: readonly string[];
  private readonly now: () => number;
  private readonly readFileSlice: (location: string, size: number) => Promise<Buffer>;
  private readonly extensionIds = new Set<string>();
  private readonly labels = new Map<string, string>();
  private readonly lastFailedAt = new Map<string, number>();
  private activeScan: Promise<boolean> | null = null;

  constructor(options: LocalBrowserLabelsOptions = {}) {
    this.roots = options.roots ?? defaultBrowserUserDataRoots();
    this.now = options.now ?? Date.now;
    this.readFileSlice = options.readFileSlice ?? defaultReadFileSlice;
    for (const id of options.extensionIds ?? []) {
      this.registerExtensionId(id);
    }
  }

  public registerExtensionId(extensionId: string | null | undefined): void {
    if (!extensionId) return;
    const clean = extensionId.trim();
    if (EXT_ID_RE.test(clean)) {
      this.extensionIds.add(clean);
    }
  }

  public getLabel(clientId: string): string | undefined {
    return this.labels.get(clientId);
  }

  public setCachedLabel(clientId: string, label: string): void {
    const clean = label.trim();
    if (clean) {
      this.labels.set(clientId, clean);
    }
  }

  public forget(clientId: string): void {
    this.labels.delete(clientId);
    this.lastFailedAt.delete(clientId);
  }

  public async refresh(
    clientIds: readonly string[],
    options: { force?: boolean } = {},
  ): Promise<boolean> {
    if (this.roots.length === 0) return false;
    if (this.activeScan) {
      await this.activeScan.catch(() => false);
    }

    const nowMs = this.now();
    const targets = [...new Set(clientIds)]
      .map((id) => id.trim())
      .filter((id) => {
        if (!id) return false;
        if (options.force) return true;
        if (this.labels.has(id)) return false;
        const lastFail = this.lastFailedAt.get(id) ?? -Infinity;
        return nowMs - lastFail >= LOOKUP_BACKOFF_MS;
      });

    if (targets.length === 0) return false;

    const scanPromise = this.performScan(targets, nowMs);
    this.activeScan = scanPromise;
    try {
      return await scanPromise;
    } finally {
      if (this.activeScan === scanPromise) {
        this.activeScan = null;
      }
    }
  }

  private async collectProfileFolders(): Promise<ProfileFolderEntry[]> {
    const entries: ProfileFolderEntry[] = [];
    for (const root of this.roots) {
      try {
        const raw = await readFile(path.join(root, 'Local State'), 'utf8');
        const parsed = JSON.parse(raw) as {
          profile?: { info_cache?: Record<string, unknown> };
        };
        const cache = parsed.profile?.info_cache;
        if (!cache || typeof cache !== 'object') continue;
        for (const [folder, meta] of Object.entries(cache)) {
          if (!isCandidateProfileFolder(folder)) continue;
          const name = (meta as { name?: unknown } | null)?.name;
          if (typeof name === 'string' && name.trim().length > 0) {
            entries.push({
              key: `${root}::${folder}`,
              root,
              folder,
              name: name.trim().slice(0, 120),
            });
          }
        }
      } catch {
        // Root does not exist or browser Local State unreadable
      }
    }
    return entries;
  }

  private async listExtensionSettingsDirs(profilePath: string): Promise<string[]> {
    const baseDir = path.join(profilePath, 'Local Extension Settings');
    if (this.extensionIds.size > 0) {
      return Array.from(this.extensionIds).map((extId) => path.join(baseDir, extId));
    }
    try {
      const subdirs = await readdir(baseDir, { withFileTypes: true });
      return subdirs
        .filter((d) => d.isDirectory() && EXT_ID_RE.test(d.name))
        .map((d) => path.join(baseDir, d.name));
    } catch {
      return [];
    }
  }

  private async performScan(targets: string[], nowMs: number): Promise<boolean> {
    const folders = await this.collectProfileFolders();
    if (folders.length === 0) {
      for (const id of targets) this.lastFailedAt.set(id, nowMs);
      return false;
    }

    const needles = targets.map((id) => ({ id, buf: Buffer.from(id, 'utf8') }));
    const matchesByClient = new Map<string, ProfileFolderEntry[]>();
    for (const id of targets) matchesByClient.set(id, []);

    let totalBytesRead = 0;
    let hadReadFailure = false;
    let budgetExhausted = false;

    for (const folder of folders) {
      if (budgetExhausted) break;
      const profilePath = path.join(folder.root, folder.folder);
      const extDirs = await this.listExtensionSettingsDirs(profilePath);
      const matchedInFolder = new Set<string>();

      for (const extDir of extDirs) {
        if (budgetExhausted) break;
        let files: string[];
        try {
          files = await readdir(extDir);
        } catch {
          continue;
        }

        for (const fileName of files) {
          if (!/\.(ldb|log)$/i.test(fileName)) continue;
          const filePath = path.join(extDir, fileName);
          try {
            const st = await stat(filePath);
            if (!st.isFile() || st.size <= 0 || st.size > MAX_FILE_BYTES) continue;
            if (totalBytesRead + st.size > MAX_PASS_BYTES) {
              budgetExhausted = true;
              break;
            }
            const bytes = await this.readFileSlice(filePath, st.size);
            totalBytesRead += bytes.length;
            for (const needle of needles) {
              if (!matchedInFolder.has(needle.id) && bytes.includes(needle.buf)) {
                matchedInFolder.add(needle.id);
              }
            }
          } catch {
            hadReadFailure = true;
          }
        }
      }

      for (const clientId of matchedInFolder) {
        matchesByClient.get(clientId)?.push(folder);
      }
    }

    let changed = false;
    for (const clientId of targets) {
      const matched = matchesByClient.get(clientId) ?? [];
      if (matched.length === 1 && matched[0]) {
        const nextLabel = matched[0].name;
        if (this.labels.get(clientId) !== nextLabel) {
          this.labels.set(clientId, nextLabel);
          changed = true;
        }
        this.lastFailedAt.delete(clientId);
      } else if (matched.length > 1) {
        if (this.labels.delete(clientId)) changed = true;
        this.lastFailedAt.set(clientId, nowMs);
      } else if (!hadReadFailure) {
        this.lastFailedAt.set(clientId, nowMs);
      }
    }

    return changed;
  }
}
