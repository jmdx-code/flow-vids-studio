// Run on each native macOS runner, with its own temporary Studio profile.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron } from 'playwright-core';
import { ComponentManager } from '../dist/infrastructure/media/component-manager.js';

assert.equal(process.platform, 'darwin');
assert.equal(process.arch, process.argv[2]);
const release = path.resolve('release');
const dir = (await readdir(release)).find(name => name === 'mac' || name === 'mac-' + process.arch);
assert.ok(dir, 'Expected a packaged Mac app in release/');
const contents = path.join(release, dir, 'Flow-Vids Studio.app', 'Contents');
const unpacked = path.join(contents, 'Resources', 'app.asar.unpacked');
const require = createRequire(path.join(unpacked, 'package.json'));
const ort = require(path.join(unpacked, 'node_modules', 'onnxruntime-node'));
assert.equal(new ort.Tensor('float32', Float32Array.of(1), [1]).size, 1);
console.log('Loaded packaged ONNX binding on', process.arch, ort.env.versions.node);

const profile = await mkdtemp(path.join(os.tmpdir(), 'Studio Mac 验证-'));
try {
  const manager = new ComponentManager({
    modelsDir: path.join(profile, 'models'),
    runtimeDir: path.join(profile, 'runtime', 'ffmpeg'),
    legacyModelsDirs: [],
    searchSystemPath: false,
  });
  const status = await manager.downloadFfmpeg();
  assert.ok(status.ffmpeg.ready && status.ffprobe.ready);
  for (const tool of [status.ffmpeg, status.ffprobe]) {
    console.log(tool.version, tool.sizeBytes);
    assert.equal(tool.reusedLocal, false);
  }
  const video = path.join(profile, '音视频 sample.mp4');
  execFileSync(status.ffmpeg.path, [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=size=320x240:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', video,
  ], { timeout: 30000 });
  const result = JSON.parse(execFileSync(status.ffprobe.path, [
    '-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'json', video,
  ], { encoding: 'utf8', timeout: 15000 }));
  assert.deepEqual(result.streams.map(s => s.codec_name).sort(), ['aac', 'h264']);
  console.log('Native download, encode and probe passed');

  const app = await electron.launch({
    executablePath: path.join(contents, 'MacOS', 'Flow-Vids Studio'),
    args: [], timeout: 60000,
    env: { ...process.env, STUDIO_USER_DATA_DIR: profile },
  });
  try {
    const page = await app.firstWindow({ timeout: 60000 });
    await page.waitForSelector('header', { timeout: 30000 });
    const info = await page.evaluate(() => window.studioBridge.getServerConnectionInfo());
    assert.equal(info.platform, 'darwin');
    const response = await fetch(info.baseUrl + '/api/snapshot', {
      headers: { authorization: 'Bearer ' + info.authToken },
    });
    assert.ok(response.ok);
    const { components } = await response.json();
    for (const name of ['ffmpeg', 'ffprobe']) {
      assert.ok(components[name].ready);
      assert.equal(components[name].path, status[name].path);
    }
    console.log('Packaged Studio recognized both verified components on startup');
  } finally {
    await app.close();
  }
} finally {
  await rm(profile, { recursive: true, force: true });
}
