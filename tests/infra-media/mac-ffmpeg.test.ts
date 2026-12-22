import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm, stat, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertOfficialDownloadUrl, ComponentManager, OFFICIAL_MODEL_MANIFEST } from '../../src/infrastructure/media/component-manager.js';
import * as mac from '../../src/infrastructure/media/mac-ffmpeg.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
let root: string;
let runtimeDir: string;
let modelsDir: string;
const fixture = (platform: string) => {
  const assets = mac.macFfmpegAssets(platform)!;
  const fake = assets.map(a => ({ ...a, bytes: a.name.length, sha256: hash(a.name) }));
  vi.spyOn(mac, 'macFfmpegAssets').mockImplementation(target => target === platform ? fake : null);
  const fetchFn = vi.fn(async (url: string | URL | Request) => {
    const name = fake.find(x => x.url === String(url))?.name;
    if (!name) throw new Error('Unexpected URL');
    return new Response(name);
  });
  const probeBinaryFn = vi.fn(async (file: string) => ({
    ok: true, version: path.basename(file) + ' version 6',
  }));
  return { modelsDir, runtimeDir, platformArch: platform, legacyModelsDirs: [],
    searchSystemPath: false, probeBinaryFn, fetchFn,
    mediaRuntimeConfigPath: path.join(root, 'no-windows-config.json') };
};

describe('macOS FFmpeg', () => {
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'studio Mac 测试-'));
    runtimeDir = path.join(root, 'runtime');
    modelsDir = path.join(root, 'models');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it.each(['darwin-arm64', 'darwin-x64'])('downloads both native tools and reuses them offline on %s', async platform => {
    const options = fixture(platform);
    const mgr = new ComponentManager(options);
    const result = await mgr.downloadFfmpeg();
    expect(result.ffmpeg.ready && result.ffprobe.ready).toBe(true);
    expect(options.fetchFn.mock.calls.map(([url]) => String(url).split('/').pop()))
      .toEqual(['ffmpeg-' + platform, 'ffprobe-' + platform]);
    const file = path.join(runtimeDir, 'bin', 'ffmpeg');
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o111).toBe(0o111);
    await new ComponentManager(options).downloadFfmpeg();
    expect(options.fetchFn).toHaveBeenCalledTimes(2);
    await writeFile(file, 'broken');
    const fresh = new ComponentManager(options);
    options.probeBinaryFn.mockClear();
    expect((await fresh.getStatus()).ffmpeg.ready).toBe(false);
    expect(options.probeBinaryFn).not.toHaveBeenCalled();
    expect((await fresh.downloadFfmpeg()).ffprobe.ready).toBe(true);
    expect(options.fetchFn).toHaveBeenCalledTimes(4);
  });

  it('includes the media pair in one-click setup even without the Windows descriptor', async () => {
    const options = fixture('darwin-arm64');
    const modelSpecs = OFFICIAL_MODEL_MANIFEST.map(s => ({ ...s, sizeBytes: 1, sha256: hash('x') }));
    for (const m of modelSpecs) {
      const file = path.join(modelsDir, m.relativePath);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, 'x');
    }
    const mgr = new ComponentManager({ ...options, modelSpecs });
    const progress: number[] = [];
    expect((await mgr.downloadAllMissing(s => progress.push(s.downloadProgress))).allReady).toBe(true);
    expect(progress.at(-1)).toBe(100);
    expect(options.fetchFn).toHaveBeenCalledTimes(2);
  });

  it.each(['sha', 'probe', 'interrupted'])('leaves existing files intact on %s failure', async failure => {
    const options = fixture('darwin-arm64');
    const mgr = new ComponentManager(options);
    await mkdir(runtimeDir);
    await writeFile(path.join(runtimeDir, 'sentinel'), 'old');
    if (failure === 'probe') options.probeBinaryFn.mockResolvedValue({ ok: false, version: '' });
    else options.fetchFn.mockResolvedValueOnce(new Response('ffmpeg')).mockResolvedValueOnce(
      failure === 'sha' ? new Response('badfile') : new Response('', { status: 503 }));
    await expect(mgr.downloadFfmpeg()).rejects.toThrow(/SHA256|无法运行|503/);
    expect(await readFile(path.join(runtimeDir, 'sentinel'), 'utf8')).toBe('old');
    expect(await readdir(root)).toEqual(['runtime']);
    if (failure !== 'probe') expect(options.probeBinaryFn).not.toHaveBeenCalled();
  });

  it('accepts only an exact pinned Mac URL', () => {
    const asset = mac.macFfmpegAssets('darwin-arm64')![0]!;
    expect(mac.macFfmpegAssets('linux-arm64')).toBeNull();
    for (const suffix of ['.exe', '?mirror=other', '/../other']) {
      expect(() => assertOfficialDownloadUrl(asset.url + suffix, 'mac-ffmpeg')).toThrow();
    }
  });

  it.skipIf(process.platform === 'win32')('imports Homebrew-style symlinks and restores executable bits on the copies', async () => {
    const options = fixture('darwin-arm64');
    const dir = path.join(root, 'bin');
    await mkdir(dir);
    for (const name of ['ffmpeg', 'ffprobe']) {
      const real = path.join(root, name);
      await writeFile(real, name, { mode: 0o644 });
      await symlink(real, path.join(dir, name));
    }
    const status = await new ComponentManager(options).importLocalFfmpegDir(dir);
    expect(status.ffmpeg.ready && status.ffprobe.ready).toBe(true);
    expect((await stat(status.ffprobe.path!)).mode & 0o111).toBe(0o111);
    expect((await stat(path.join(root, 'ffprobe'))).mode & 0o111).toBe(0);
  });
});
