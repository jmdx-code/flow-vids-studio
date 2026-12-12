import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  net,
  session,
  shell,
  utilityProcess,
  type MenuItemConstructorOptions,
} from 'electron';
import { StudioEventHub } from '../application/event-hub.js';
import { PipelineOrchestrator } from '../application/pipeline-orchestrator.js';
import { ProjectService, ServiceHttpError } from '../application/project-service.js';
import {
  scanMediaFilesRecursive,
  SubtitleStudioService,
} from '../application/subtitle-studio-service.js';
import { ExtensionUpdates } from '../infrastructure/bridge/extension-updates.js';
import {
  readExtensionBuildInfo,
  resolveProductExtensionDir,
  syncProductExtensionDirectory,
  writeExtensionBridgeConfig,
} from '../infrastructure/bridge/extension-sync.js';
import { LocalBrowserLabels } from '../infrastructure/bridge/local-browser-labels.js';
import { WsGateway } from '../infrastructure/bridge/ws-gateway.js';
import { AudioStreamServer } from '../infrastructure/media/audio-stream-server.js';
import { ComponentManager } from '../infrastructure/media/component-manager.js';
import { PersistenceClient } from '../infrastructure/persistence/persistence-client.js';
import { StudioHttpApiServer } from '../server/http-api.js';
import type {
  InspectedMediaFile,
  ServerConnectionInfo,
  SubtitleAlignRowRequest,
  SubtitleAlignRowResponse,
  SubtitleExportBatchSrtRequest,
  SubtitleExportSrtRequest,
  SubtitleRunBatchRequest,
  SubtitleRunBatchResponse,
} from '../shared/api-contract.js';
import { BRIDGE_WS_PATH, IPC_CHANNELS } from '../shared/ipc-channels.js';
import { sortByNaturalFilename } from '../shared/natural-sort.js';
import {
  DEFAULT_STUDIO_SETTINGS,
  type ComponentCenterStatus,
  type SubtitleProgressEvent,
  type WaveformPeaksPayload,
} from '../shared/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const APP_DISPLAY_NAME = 'Flow-Vids Studio';
const APP_ROOT = path.resolve(__dirname, '../..');

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const SAFE_OPEN_FILE_EXTENSIONS = new Set([
  '.mp4',
  '.webm',
  '.mov',
  '.mkv',
  '.avi',
  '.m4v',
  '.ts',
  '.wav',
  '.mp3',
  '.m4a',
  '.aac',
  '.ogg',
  '.opus',
  '.flac',
  '.srt',
  '.vtt',
  '.txt',
  '.json',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
]);
const SKIPPED_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  '$recycle.bin',
  'system volume information',
]);

// Configure userData before ready (supports STUDIO_USER_DATA_DIR for isolated E2E tests).
const customUserDataEnv = process.env['STUDIO_USER_DATA_DIR']?.trim();
const isIsolatedTestRun = Boolean(customUserDataEnv && customUserDataEnv.length > 0);
if (customUserDataEnv) {
  app.setPath('userData', path.resolve(customUserDataEnv));
} else {
  app.setPath('userData', path.join(app.getPath('appData'), 'Flow-Vids Studio'));
}

const studioTempDir = path.join(os.tmpdir(), `flow-vids-studio-${process.pid}`);
const previewCacheDir = path.join(studioTempDir, 'audio-preview');

let mainWindow: BrowserWindow | null = null;
let persistenceClient: PersistenceClient | null = null;
let eventHub: StudioEventHub | null = null;
let componentManager: ComponentManager | null = null;
let audioServer: AudioStreamServer | null = null;
let projectService: ProjectService | null = null;
let subtitleStudioService: SubtitleStudioService | null = null;
let wsGateway: WsGateway | null = null;
let orchestrator: PipelineOrchestrator | null = null;
let httpApiServer: StudioHttpApiServer | null = null;
let serverConnectionInfo: ServerConnectionInfo | null = null;
let extensionSourceWatcher: fs.FSWatcher | null = null;
let extensionSyncDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let activeExtensionDir: string | null = null;
let runtimeApiFilePath: string | null = null;

let isShuttingDown = false;
let shutdownComplete = false;
let cspRegistered = false;

function resolveExtensionSourceDir(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'extension');
  }
  return path.resolve(APP_ROOT, 'extension-build');
}

function resolveExtensionDir(): string {
  return activeExtensionDir ?? resolveProductExtensionDir(app.getPath('userData'));
}

function resolveAppIconPath(): string | undefined {
  const candidates = [
    path.resolve(APP_ROOT, 'build/icon.png'),
    path.resolve(app.getAppPath(), 'build/icon.png'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

const DEV_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function resolveDevServerUrl(): { url: string; origin: string } | null {
  // Never allow overriding the renderer origin in packaged production builds.
  if (app.isPackaged) return null;
  const raw =
    process.env['STUDIO_DEV_SERVER_URL']?.trim() ||
    process.env['VITE_DEV_SERVER_URL']?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      DEV_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) &&
      !parsed.username &&
      !parsed.password
    ) {
      return { url: parsed.href, origin: parsed.origin };
    }
  } catch {
    // Ignore malformed dev server URL.
  }
  return null;
}

function parsePortOverride(raw: string | undefined): number | undefined {
  if (!raw || raw.trim().length === 0) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
    return parsed;
  }
  return undefined;
}

function parseAllowedExtensionIdsOverride(raw: string | undefined): string[] | undefined {
  if (!raw || raw.trim().length === 0) return undefined;
  const ids = raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => /^[a-p]{32}$/.test(item));
  return ids.length > 0 ? Array.from(new Set(ids)) : undefined;
}

async function loadOrCreateBridgeToken(userDataDir: string): Promise<string> {
  const envToken = process.env['STUDIO_BRIDGE_TOKEN']?.trim();
  if (envToken) {
    return envToken;
  }
  const secretFile = path.join(userDataDir, 'bridge-secret.json');
  try {
    const raw = await fsp.readFile(secretFile, 'utf8');
    const parsed = JSON.parse(raw) as { bridgeToken?: unknown };
    if (typeof parsed?.bridgeToken === 'string' && parsed.bridgeToken.trim().length >= 32) {
      return parsed.bridgeToken.trim();
    }
  } catch {
    // First-run pairing: generate a new local shared secret below.
  }

  const token = crypto.randomBytes(32).toString('hex');
  const tmpFile = `${secretFile}.${process.pid}.tmp`;
  await fsp.mkdir(userDataDir, { recursive: true });
  await fsp.writeFile(
    tmpFile,
    `${JSON.stringify({ bridgeToken: token, createdAt: Date.now() }, null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );
  await fsp.rename(tmpFile, secretFile);
  return token;
}

async function scanImageFilesRecursive(rootDir: string): Promise<string[]> {
  const found: string[] = [];
  const stack: string[] = [path.resolve(rootDir)];

  while (stack.length > 0) {
    const currentDir = stack.pop();
    if (!currentDir) continue;

    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_SCAN_DIRS.has(entry.name.toLowerCase())) {
          stack.push(fullPath);
        }
      } else if (entry.isFile() && IMAGE_EXTENSIONS.has(path.extname(fullPath).toLowerCase())) {
        found.push(fullPath);
      }
    }
  }

  return sortByNaturalFilename(found, (filePath) => path.relative(rootDir, filePath));
}

function setupApplicationMenu(): void {
  if (process.platform === 'darwin') {
    const template: MenuItemConstructorOptions[] = [
      {
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
        ],
      },
      {
        label: 'View',
        submenu: [
          { role: 'reload' },
          { role: 'forceReload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
      {
        label: 'Window',
        submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'front' }],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    return;
  }

  Menu.setApplicationMenu(null);
}

function registerCspHeaders(allowedDevOrigin: string | null): void {
  if (cspRegistered) return;
  cspRegistered = true;

  const cspHeader = allowedDevOrigin
    ? `default-src 'self' ${allowedDevOrigin}; script-src 'self' 'unsafe-inline' ${allowedDevOrigin}; style-src 'self' 'unsafe-inline' ${allowedDevOrigin}; img-src 'self' data: blob: http://127.0.0.1:* ${allowedDevOrigin}; font-src 'self' data: ${allowedDevOrigin}; media-src 'self' http://127.0.0.1:* blob:; connect-src 'self' http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:* ${allowedDevOrigin}; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`
    : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://127.0.0.1:*; font-src 'self' data:; media-src 'self' http://127.0.0.1:* blob:; connect-src 'self' http://127.0.0.1:*; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders: Record<string, string[]> = {};
    for (const [key, val] of Object.entries(details.responseHeaders ?? {})) {
      if (key.toLowerCase() === 'content-security-policy') continue;
      responseHeaders[key] = val;
    }
    responseHeaders['Content-Security-Policy'] = [cspHeader];
    callback({ responseHeaders });
  });
}

function registerTrustedIpcHandlers(allowedAppOrigin: string): void {
  const sendToRenderer = (channel: string, payload: unknown): void => {
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;
    win.webContents.send(channel, payload);
  };

  const emitSubtitleProgress = (event: SubtitleProgressEvent): void => {
    sendToRenderer(IPC_CHANNELS.subtitleProgress, event);
  };

  const assertTrustedSender = (event: Electron.IpcMainInvokeEvent): void => {
    const win = mainWindow;
    if (!win || win.isDestroyed() || event.sender !== win.webContents) {
      throw new Error('Untrusted IPC sender');
    }
    const senderFrame = event.senderFrame;
    if (senderFrame) {
      if (senderFrame !== win.webContents.mainFrame) {
        throw new Error('IPC calls are only permitted from the main frame');
      }
      const frameUrl = senderFrame.url;
      if (frameUrl) {
        try {
          const parsed = new URL(frameUrl);
          if (parsed.origin !== allowedAppOrigin) {
            throw new Error(`Untrusted IPC sender origin: ${parsed.origin}`);
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('Untrusted IPC')) {
            throw err;
          }
          throw new Error('Invalid IPC sender frame URL');
        }
      }
    }
  };

  const handleTrusted = <TArgs extends unknown[], TResult>(
    channel: string,
    handler: (event: Electron.IpcMainInvokeEvent, ...args: TArgs) => Promise<TResult> | TResult,
  ): void => {
    ipcMain.handle(channel, (event, ...args) => {
      assertTrustedSender(event);
      return handler(event, ...(args as TArgs));
    });
  };

  const pickDirectoryDialog = async (title?: string): Promise<string | null> => {
    const opts: Electron.OpenDialogOptions = {
      title: title?.trim() || '选择目录',
      properties: ['openDirectory', 'createDirectory'],
    };
    const res = mainWindow
      ? await dialog.showOpenDialog(mainWindow, opts)
      : await dialog.showOpenDialog(opts);
    if (res.canceled) return null;
    return res.filePaths[0] ?? null;
  };

  // --- Desktop Shell & Dialogs ---

  handleTrusted(IPC_CHANNELS.getServerConnectionInfo, (): ServerConnectionInfo => {
    if (!serverConnectionInfo) {
      throw new Error('Local API server is not initialized yet');
    }
    return { ...serverConnectionInfo };
  });

  handleTrusted(IPC_CHANNELS.selectLocalImages, async (): Promise<string[]> => {
    const opts: Electron.OpenDialogOptions = {
      title: '选择参考图片',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    };
    const res = mainWindow
      ? await dialog.showOpenDialog(mainWindow, opts)
      : await dialog.showOpenDialog(opts);
    if (res.canceled || res.filePaths.length === 0) return [];
    return sortByNaturalFilename(res.filePaths, (p) => path.basename(p));
  });

  handleTrusted(
    IPC_CHANNELS.selectImageFolder,
    async (): Promise<{ folderPath: string; files: string[] } | null> => {
      const opts: Electron.OpenDialogOptions = {
        title: '选择图片文件夹',
        properties: ['openDirectory'],
      };
      const res = mainWindow
        ? await dialog.showOpenDialog(mainWindow, opts)
        : await dialog.showOpenDialog(opts);
      const folderPath = res.filePaths[0];
      if (res.canceled || !folderPath) return null;
      const files = await scanImageFilesRecursive(folderPath);
      return { folderPath, files };
    },
  );

  handleTrusted(IPC_CHANNELS.selectMediaFiles, async (): Promise<string[]> => {
    const opts: Electron.OpenDialogOptions = {
      title: '选择音视频文件',
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: '音视频文件',
          extensions: [
            'wav',
            'mp3',
            'm4a',
            'aac',
            'ogg',
            'opus',
            'flac',
            'wma',
            'mp4',
            'mov',
            'mkv',
            'webm',
            'avi',
            'ts',
            'm4v',
          ],
        },
        { name: '所有文件', extensions: ['*'] },
      ],
    };
    const res = mainWindow
      ? await dialog.showOpenDialog(mainWindow, opts)
      : await dialog.showOpenDialog(opts);
    if (res.canceled || res.filePaths.length === 0) return [];
    const sorted = sortByNaturalFilename(res.filePaths, (p) => path.basename(p));
    for (const filePath of sorted) {
      audioServer?.registerAudio(filePath);
    }
    return sorted;
  });

  handleTrusted(
    IPC_CHANNELS.selectMediaFolder,
    async (): Promise<{ folderPath: string; files: string[] } | null> => {
      const opts: Electron.OpenDialogOptions = {
        title: '选择音视频文件夹',
        properties: ['openDirectory'],
      };
      const res = mainWindow
        ? await dialog.showOpenDialog(mainWindow, opts)
        : await dialog.showOpenDialog(opts);
      const folderPath = res.filePaths[0];
      if (res.canceled || !folderPath) return null;
      const files = await scanMediaFilesRecursive(folderPath);
      for (const filePath of files) {
        audioServer?.registerAudio(filePath);
      }
      return { folderPath, files };
    },
  );

  handleTrusted(
    IPC_CHANNELS.selectDirectory,
    async (_event, title?: string): Promise<string | null> => pickDirectoryDialog(title),
  );

  handleTrusted(
    IPC_CHANNELS.readClipboard,
    async (): Promise<{ html?: string; plain?: string }> => {
      let html: string | undefined;
      let plain: string | undefined;
      try {
        const items = await clipboard.read();
        for (const item of items) {
          if (!html && item.types.includes('text/html')) {
            const blob = await item.getType('text/html');
            if (blob instanceof Blob) {
              const text = await blob.text();
              if (text.trim().length > 0) html = text;
            }
          }
          if (!plain && item.types.includes('text/plain')) {
            const blob = await item.getType('text/plain');
            if (blob instanceof Blob) {
              const text = await blob.text();
              if (text.length > 0) plain = text;
            }
          }
        }
      } catch {
        // Fall through to readText() below.
      }
      if (!plain) {
        try {
          const rawText = await clipboard.readText();
          if (rawText && rawText.length > 0) {
            plain = rawText;
          }
        } catch {
          plain = undefined;
        }
      }
      return {
        ...(html ? { html } : {}),
        ...(plain ? { plain } : {}),
      };
    },
  );

  const validateSafeLocalTargetPath = (rawPath: unknown): string => {
    if (typeof rawPath !== 'string') {
      throw new Error('Invalid target path');
    }
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes('\0') || /[\r\n]/.test(trimmed)) {
      throw new Error('Invalid target path');
    }
    if (/^(?:\\\\|\/\/)/.test(trimmed)) {
      throw new Error('Network UNC paths are not permitted');
    }
    const pathWithoutDrive = /^[a-zA-Z]:/.test(trimmed) ? trimmed.slice(2) : trimmed;
    if (pathWithoutDrive.includes(':')) {
      throw new Error('Alternate data stream paths are not permitted');
    }
    return path.resolve(trimmed);
  };

  handleTrusted(IPC_CHANNELS.openPath, async (_event, targetPath: string): Promise<void> => {
    const resolved = validateSafeLocalTargetPath(targetPath);
    let realTarget: string;
    let info: fs.Stats;
    try {
      realTarget = await fsp.realpath(resolved);
      info = await fsp.stat(realTarget);
    } catch {
      throw new Error('Target path does not exist');
    }
    if (!info.isDirectory()) {
      const ext = path.extname(resolved).toLowerCase();
      const realExt = path.extname(realTarget).toLowerCase();
      if (!SAFE_OPEN_FILE_EXTENSIONS.has(ext) || !SAFE_OPEN_FILE_EXTENSIONS.has(realExt)) {
        throw new Error(`Opening files with extension "${realExt || ext || '(none)'}" is not permitted`);
      }
    }
    const errMsg = await shell.openPath(realTarget);
    if (errMsg) {
      throw new Error(errMsg);
    }
  });

  handleTrusted(
    IPC_CHANNELS.revealInFolder,
    async (_event, targetPath: string): Promise<void> => {
      const resolved = validateSafeLocalTargetPath(targetPath);
      shell.showItemInFolder(resolved);
    },
  );

  handleTrusted(IPC_CHANNELS.openExtensionDir, async (): Promise<string> => {
    const extDir = resolveExtensionDir();
    await fsp.mkdir(extDir, { recursive: true }).catch(() => undefined);
    const errMsg = await shell.openPath(extDir);
    if (errMsg) {
      throw new Error(errMsg);
    }
    return extDir;
  });

  // --- Page 2 Independent Subtitle Studio Direct IPC ---

  handleTrusted(
    IPC_CHANNELS.subtitleInspectMedia,
    async (_event, paths: string[]): Promise<InspectedMediaFile[]> => {
      if (!subtitleStudioService) throw new Error('SubtitleStudioService not initialized');
      return subtitleStudioService.inspectMediaPaths(paths);
    },
  );

  handleTrusted(
    IPC_CHANNELS.subtitleExtractPeaks,
    async (
      _event,
      payload: { rowId: string; audioPath: string; peaksPerSecond?: number },
    ): Promise<WaveformPeaksPayload> => {
      if (!subtitleStudioService) throw new Error('SubtitleStudioService not initialized');
      return subtitleStudioService.extractWaveformPeaks(payload);
    },
  );

  handleTrusted(
    IPC_CHANNELS.subtitleAlignRow,
    async (_event, payload: SubtitleAlignRowRequest): Promise<SubtitleAlignRowResponse> => {
      if (!subtitleStudioService) throw new Error('SubtitleStudioService not initialized');
      return subtitleStudioService.alignRow(payload, emitSubtitleProgress);
    },
  );

  handleTrusted(
    IPC_CHANNELS.subtitleRunBatch,
    async (_event, payload: SubtitleRunBatchRequest): Promise<SubtitleRunBatchResponse> => {
      if (!subtitleStudioService) throw new Error('SubtitleStudioService not initialized');
      return subtitleStudioService.runBatch(payload, emitSubtitleProgress);
    },
  );

  handleTrusted(
    IPC_CHANNELS.subtitleCancelBatch,
    async (_event, batchId?: string): Promise<void> => {
      if (!subtitleStudioService) return;
      await subtitleStudioService.cancelBatch(batchId);
    },
  );

  handleTrusted(
    IPC_CHANNELS.subtitleExportSrt,
    async (_event, payload: SubtitleExportSrtRequest): Promise<{ outputPath: string }> => {
      if (!subtitleStudioService) throw new Error('SubtitleStudioService not initialized');
      return subtitleStudioService.exportSrt(payload);
    },
  );

  handleTrusted(
    IPC_CHANNELS.subtitleExportBatchSrt,
    async (
      _event,
      payload: SubtitleExportBatchSrtRequest,
    ): Promise<{ exported: Array<{ rowId: string; outputPath: string }> }> => {
      if (!subtitleStudioService) throw new Error('SubtitleStudioService not initialized');
      return subtitleStudioService.exportBatchSrt(payload);
    },
  );

  handleTrusted(
    IPC_CHANNELS.subtitleGetAudioUrl,
    async (_event, audioPath: string): Promise<string> => {
      if (!subtitleStudioService) throw new Error('SubtitleStudioService not initialized');
      return subtitleStudioService.getAudioPlayUrl(audioPath);
    },
  );
}

async function createMainWindow(
  rendererEntryUrl: string,
  allowedAppOrigin: string,
): Promise<BrowserWindow> {
  const iconPath = process.platform === 'darwin' ? undefined : resolveAppIconPath();
  const appVersion = app.getVersion() || '1.0.0';

  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1180,
    minHeight: 720,
    title: `${APP_DISPLAY_NAME} v${appVersion}`,
    backgroundColor: '#F8FAFC',
    show: false,
    autoHideMenuBar: process.platform !== 'darwin',
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once('ready-to-show', () => {
    win.show();
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
  win.webContents.on('will-navigate', (event, targetUrl) => {
    try {
      const parsedTarget = new URL(targetUrl);
      if (parsedTarget.origin === allowedAppOrigin) {
        return;
      }
    } catch {
      // Malformed target URL: block navigation below.
    }
    event.preventDefault();
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  mainWindow = win;
  await win.loadURL(rendererEntryUrl);
  return win;
}

async function initializeServices(): Promise<void> {
  const userDataDir = app.getPath('userData');
  const modelsDir = path.join(userDataDir, 'models');
  const runtimeDir = path.join(userDataDir, 'runtime', 'ffmpeg');
  const assetCacheRootDir = path.join(userDataDir, 'asset-cache');
  const defaultOutputRootDir = path.join(userDataDir, 'outputs');

  await Promise.all([
    fsp.mkdir(userDataDir, { recursive: true }),
    fsp.mkdir(assetCacheRootDir, { recursive: true }),
    fsp.mkdir(defaultOutputRootDir, { recursive: true }),
    fsp.mkdir(previewCacheDir, { recursive: true }),
  ]);

  // Real dedicated worker_threads SQLite persistence client (never blocks Electron main thread).
  persistenceClient = await PersistenceClient.open({
    directory: userDataDir,
    inProcess: false,
  });

  const initialSettings = await persistenceClient.getSettings();
  eventHub = new StudioEventHub();

  componentManager = new ComponentManager({
    modelsDir,
    runtimeDir,
    customModelsDir: process.env['STUDIO_MODELS_DIR']?.trim() || initialSettings.customModelsDir,
    customFfmpegDir: process.env['STUDIO_FFMPEG_DIR']?.trim() || initialSettings.customFfmpegDir,
    fetchFn: (input, init) => net.fetch(input as Parameters<typeof net.fetch>[0], init as Parameters<typeof net.fetch>[1]),
  });

  audioServer = new AudioStreamServer();
  await audioServer.ensureStarted();

  const cm = componentManager;
  projectService = new ProjectService({
    persistence: persistenceClient,
    eventHub,
    assetCacheRootDir,
    version: app.getVersion() || '1.0.0',
    getFfmpegPath: async () => (await cm.resolvePaths()).ffmpegPath,
    onSettingsUpdated: (nextSettings) => {
      cm.updateCustomDirs({
        customModelsDir:
          process.env['STUDIO_MODELS_DIR']?.trim() || nextSettings.customModelsDir,
        customFfmpegDir:
          process.env['STUDIO_FFMPEG_DIR']?.trim() || nextSettings.customFfmpegDir,
      });
      subtitleStudioService?.clearExecutionProviderCache();
    },
  });
  await projectService.initialize();

  subtitleStudioService = new SubtitleStudioService({
    persistence: persistenceClient,
    componentManager,
    audioServer,
    previewCacheDir,
    utilityProcessFork: (modulePath, args, opts) =>
      utilityProcess.fork(modulePath, args, opts),
    promptSaveSrtPath: async (defaultFileName) => {
      const saveOpts: Electron.SaveDialogOptions = {
        title: '导出 SRT 字幕',
        defaultPath: path.join(app.getPath('documents'), defaultFileName),
        filters: [{ name: 'SubRip 字幕 (*.srt)', extensions: ['srt'] }],
      };
      const res = mainWindow
        ? await dialog.showSaveDialog(mainWindow, saveOpts)
        : await dialog.showSaveDialog(saveOpts);
      if (res.canceled || !res.filePath) return null;
      return res.filePath;
    },
    getDefaultLanguageId: () => projectService?.getSettings().defaultLanguageId ?? 'my',
    getSettings: () => projectService?.getSettings() ?? DEFAULT_STUDIO_SETTINGS,
  });

  const extensionSourceDir = resolveExtensionSourceDir();
  const productExtensionDir = resolveProductExtensionDir(userDataDir);
  let syncedExtensionInfo: {
    extensionDir: string;
    version: string;
    buildHash: string;
    extensionId: string | null;
  };
  try {
    const syncRes = await syncProductExtensionDirectory(extensionSourceDir, productExtensionDir);
    syncedExtensionInfo = {
      extensionDir: syncRes.extensionDir,
      version: syncRes.version,
      buildHash: syncRes.buildHash,
      extensionId: syncRes.extensionId,
    };
  } catch {
    const fallbackInfo = await readExtensionBuildInfo(extensionSourceDir).catch(() => ({
      version: '1.2.0',
      buildHash: '',
      extensionId: null,
    }));
    syncedExtensionInfo = {
      extensionDir: extensionSourceDir,
      version: fallbackInfo.version,
      buildHash: fallbackInfo.buildHash,
      extensionId: fallbackInfo.extensionId,
    };
  }
  activeExtensionDir = syncedExtensionInfo.extensionDir;

  const bridgeSessionToken = await loadOrCreateBridgeToken(userDataDir);
  const allowedExtensionIds =
    parseAllowedExtensionIdsOverride(process.env['STUDIO_ALLOWED_EXTENSION_IDS']) ??
    (syncedExtensionInfo.extensionId ? [syncedExtensionInfo.extensionId] : undefined);

  const sharedHttpServer = http.createServer();
  wsGateway = new WsGateway({
    server: sharedHttpServer,
    sessionToken: bridgeSessionToken,
    allowedExtensionIds,
  });

  const localBrowserLabels = new LocalBrowserLabels(
    isIsolatedTestRun && !process.env['STUDIO_BROWSER_USER_DATA_DIRS']
      ? { roots: [] }
      : {},
  );
  const gw = wsGateway;
  const extensionUpdates = new ExtensionUpdates({
    wsGateway: gw,
    expectedVersion: syncedExtensionInfo.version,
    expectedBuildHash: syncedExtensionInfo.buildHash,
    extensionDir: syncedExtensionInfo.extensionDir,
    isBusy: (clientId) => {
      const w = orchestrator?.getBrowsers().find((b) => b.clientId === clientId);
      return Boolean(w?.activeSegmentId || w?.visualState === 'busy');
    },
  });

  orchestrator = new PipelineOrchestrator({
    projectService,
    subtitleStudioService,
    wsGateway,
    localBrowserLabels,
    extensionUpdates,
    componentManager,
    persistence: persistenceClient,
    eventHub,
    defaultOutputRootDir,
    tempDir: studioTempDir,
    flowLaunchStaggerMs: 6_000,
  });

  if (!app.isPackaged && fs.existsSync(extensionSourceDir)) {
    try {
      extensionSourceWatcher = fs.watch(extensionSourceDir, { recursive: true }, () => {
        if (extensionSyncDebounceTimer) {
          clearTimeout(extensionSyncDebounceTimer);
        }
        extensionSyncDebounceTimer = setTimeout(() => {
          extensionSyncDebounceTimer = null;
          void syncProductExtensionDirectory(extensionSourceDir, productExtensionDir)
            .then((next) => {
              if (next.changedFiles.length > 0 && orchestrator) {
                return orchestrator.notifyExtensionUpdated({
                  version: next.version,
                  buildHash: next.buildHash,
                  extensionDir: next.extensionDir,
                });
              }
              return undefined;
            })
            .catch(() => undefined);
        }, 500);
        extensionSyncDebounceTimer.unref?.();
      });
    } catch {
      // Optional dev-time extension watcher
    }
  }

  const subService = subtitleStudioService;
  const orch = orchestrator;
  projectService.setSnapshotProviders({
    getBrowsers: () => orch.getBrowsers(),
    getPipelineStatus: () => orch.getPipelineStatus(),
    getBatchStatus: () => orch.getBatchStatus(),
    getCalibrationSuggestions: () => orch.getCalibrationSuggestions(),
    listSubtitleRows: () => subService.listRows(),
    getComponentsStatus: async (): Promise<ComponentCenterStatus> => {
      const base = await cm.getStatus();
      const provider = subService.getLastExecutionProviderInfo();
      return {
        ...base,
        ...(provider.activeExecutionProvider
          ? {
              activeExecutionProvider: provider.activeExecutionProvider,
              executionFallbackReason: provider.executionFallbackReason,
            }
          : {}),
      };
    },
  });

  const desiredPort =
    parsePortOverride(process.env['STUDIO_BRIDGE_PORT']) ??
    projectService.getSettings().bridgePort;
  const sessionAuthToken = crypto.randomBytes(24).toString('hex');

  httpApiServer = new StudioHttpApiServer({
    server: sharedHttpServer,
    port: desiredPort,
    fallbackToEphemeralPort: true,
    authToken: sessionAuthToken,
    projectService,
    orchestrator,
    subtitleStudioService,
    componentManager,
    eventHub,
    rendererDistDir: path.resolve(__dirname, '../renderer'),
    ttsFetchFn: net.fetch.bind(net),
    syncExtensionFromDir: async (opts) => {
      const canonicalSourceDir = path.resolve(extensionSourceDir);
      let targetSourceDir = canonicalSourceDir;
      if (opts?.sourceDir) {
        const rawDir = opts.sourceDir.trim();
        if (rawDir.includes('\0') || /[\r\n]/.test(rawDir) || /^(?:\\\\|\/\/)/.test(rawDir)) {
          throw new ServiceHttpError(
            400,
            'INVALID_EXTENSION_SOURCE',
            'Invalid extension source directory path',
          );
        }
        const candidateDir = path.resolve(rawDir);
        const relToCanonical = path.relative(canonicalSourceDir, candidateDir);
        const isSameAsCanonical = relToCanonical === '';
        const relToAppRoot = path.relative(APP_ROOT, candidateDir);
        const isInsideAppRoot =
          !app.isPackaged &&
          relToAppRoot !== '' &&
          !relToAppRoot.startsWith('..') &&
          !path.isAbsolute(relToAppRoot);
        if (!isSameAsCanonical && !isInsideAppRoot) {
          throw new ServiceHttpError(
            403,
            'EXTENSION_SOURCE_FORBIDDEN',
            'Custom extension source directory outside application root is not permitted',
          );
        }
        targetSourceDir = candidateDir;
      }
      const manifestPath = path.join(targetSourceDir, 'manifest.json');
      const workerPath = path.join(targetSourceDir, 'worker.js');
      if (!fs.existsSync(manifestPath) || !fs.existsSync(workerPath)) {
        throw new ServiceHttpError(
          400,
          'INVALID_EXTENSION_SOURCE',
          `Extension source directory must contain manifest.json and worker.js: ${targetSourceDir}`,
        );
      }
      const synced = await syncProductExtensionDirectory(targetSourceDir, productExtensionDir);
      activeExtensionDir = synced.extensionDir;
      if (serverConnectionInfo) {
        serverConnectionInfo.extensionDir = synced.extensionDir;
      }
      await orch.notifyExtensionUpdated(
        {
          version: synced.version,
          buildHash: synced.buildHash,
          extensionDir: synced.extensionDir,
        },
        { autoReload: false },
      );
      const targetClientIds = opts?.forceReload ? undefined : orch.getOutdatedClientIds();
      const reload =
        opts?.forceReload || (targetClientIds && targetClientIds.length > 0)
          ? await orch.reloadBrowserExtensions(targetClientIds)
          : {
              reloaded: 0,
              skippedBusy: 0,
              skippedUnsupported: 0,
              skippedOffline: 0,
              expectedVersion: synced.version,
              expectedBuildHash: synced.buildHash,
              extensionDir: synced.extensionDir,
            };
      return {
        extensionDir: synced.extensionDir,
        sourceDir: targetSourceDir,
        version: synced.version,
        buildHash: synced.buildHash,
        changedFiles: synced.changedFiles,
        reload,
      };
    },
    pickDirectory: async (title: string) => {
      const opts: Electron.OpenDialogOptions = {
        title,
        properties: ['openDirectory'],
      };
      const res = mainWindow
        ? await dialog.showOpenDialog(mainWindow, opts)
        : await dialog.showOpenDialog(opts);
      if (res.canceled) return null;
      return res.filePaths[0] ?? null;
    },
  });

  const bound = await httpApiServer.start();
  await writeExtensionBridgeConfig(resolveExtensionDir(), {
    bridgeToken: bridgeSessionToken,
    bridgePort: bound.port,
  }).catch(() => undefined);

  serverConnectionInfo = {
    baseUrl: bound.baseUrl,
    bridgeWsUrl: `ws://127.0.0.1:${bound.port}${BRIDGE_WS_PATH}`,
    bridgePort: bound.port,
    authToken: bound.authToken,
    extensionDir: resolveExtensionDir(),
    version: app.getVersion() || '1.0.0',
    platform: process.platform,
  };

  if (!isIsolatedTestRun) {
    const runtimeFile = path.join(app.getPath('userData'), 'runtime-api.json');
    const runtimePayload = {
      pid: process.pid,
      baseUrl: bound.baseUrl,
      bridgeWsUrl: `ws://127.0.0.1:${bound.port}${BRIDGE_WS_PATH}`,
      bridgePort: bound.port,
      authToken: bound.authToken,
      extensionDir: resolveExtensionDir(),
      extensionSourceDir,
      isPackaged: app.isPackaged,
      version: app.getVersion() || '1.0.0',
      startedAt: Date.now(),
    };
    const tmpRuntimeFile = `${runtimeFile}.${process.pid}.tmp`;
    await fsp.writeFile(tmpRuntimeFile, JSON.stringify(runtimePayload, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    await fsp.rename(tmpRuntimeFile, runtimeFile);
    runtimeApiFilePath = runtimeFile;
  }
}

function cleanupRuntimeApiFileSync(): void {
  if (!runtimeApiFilePath) return;
  const targetPath = runtimeApiFilePath;
  runtimeApiFilePath = null;
  try {
    const raw = fs.readFileSync(targetPath, 'utf8');
    const parsed = JSON.parse(raw) as { pid?: unknown };
    if (!parsed || parsed.pid === process.pid) {
      fs.rmSync(targetPath, { force: true });
    }
  } catch {
    try {
      fs.rmSync(targetPath, { force: true });
    } catch {
      // Ignore teardown errors
    }
  }
}

async function cleanupResources(): Promise<void> {
  const shouldCleanTemp = projectService?.getSettings().cleanTempFilesOnExit ?? true;
  cleanupRuntimeApiFileSync();

  try {
    if (extensionSyncDebounceTimer) {
      clearTimeout(extensionSyncDebounceTimer);
      extensionSyncDebounceTimer = null;
    }
    if (extensionSourceWatcher) {
      extensionSourceWatcher.close();
      extensionSourceWatcher = null;
    }
  } catch {
    // Ignore watcher teardown errors.
  }

  try {
    componentManager?.cancelDownload();
  } catch {
    // Ignore cancel errors.
  }

  try {
    if (orchestrator) {
      const orch = orchestrator;
      orchestrator = null;
      await Promise.race([
        orch.shutdown(),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_000);
          timer.unref?.();
        }),
      ]);
    }
  } catch {
    // Best-effort orchestrator shutdown.
  }

  try {
    if (subtitleStudioService) {
      await subtitleStudioService.dispose();
      subtitleStudioService = null;
    }
  } catch {
    // Best-effort utilityProcess disposal.
  }

  try {
    if (audioServer) {
      await audioServer.close();
      audioServer = null;
    }
  } catch {
    // Best-effort audio server shutdown.
  }

  try {
    if (wsGateway) {
      await wsGateway.close();
      wsGateway = null;
    }
  } catch {
    // Best-effort bridge WS shutdown.
  }

  try {
    if (httpApiServer) {
      await httpApiServer.close();
      httpApiServer = null;
    }
  } catch {
    // Best-effort HTTP API server shutdown.
  }

  try {
    eventHub?.closeAll();
    eventHub = null;
  } catch {
    // Ignore SSE hub teardown error.
  }

  try {
    if (persistenceClient) {
      await persistenceClient.close();
      persistenceClient = null;
    }
  } catch {
    // Best-effort SQLite WAL checkpoint & worker teardown.
  }

  if (shouldCleanTemp) {
    await fsp.rm(studioTempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

const gotSingleInstanceLock = isIsolatedTestRun ? true : app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.focus();
  });

  app
    .whenReady()
    .then(async () => {
      setupApplicationMenu();
      await initializeServices();

      const devServer = resolveDevServerUrl();
      if (!serverConnectionInfo) {
        throw new Error('Local API server connection info is unavailable');
      }
      const rendererEntryUrl = devServer ? devServer.url : `${serverConnectionInfo.baseUrl}/`;
      const allowedAppOrigin = devServer
        ? devServer.origin
        : new URL(serverConnectionInfo.baseUrl).origin;

      registerCspHeaders(devServer?.origin ?? null);
      registerTrustedIpcHandlers(allowedAppOrigin);

      await createMainWindow(rendererEntryUrl, allowedAppOrigin);

      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
          void createMainWindow(rendererEntryUrl, allowedAppOrigin);
        }
      });
    })
    .catch((err: unknown) => {
      console.error(`Failed to initialize ${APP_DISPLAY_NAME}:`, err);
      app.quit();
    });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('before-quit', (event) => {
    if (shutdownComplete) return;
    event.preventDefault();
    if (isShuttingDown) return;
    isShuttingDown = true;

    let guardTimer: ReturnType<typeof setTimeout> | undefined;
    const shutdownGuard = new Promise<void>((resolve) => {
      guardTimer = setTimeout(resolve, 2500);
      guardTimer.unref?.();
    });

    void Promise.race([cleanupResources(), shutdownGuard]).finally(() => {
      if (guardTimer) clearTimeout(guardTimer);
      shutdownComplete = true;
      app.quit();
    });
  });
}
