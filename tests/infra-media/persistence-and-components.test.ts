import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { AudioStreamServer } from '../../src/infrastructure/media/audio-stream-server.js';
import {
  ComponentManager,
  MediaRuntimeDescriptorSchema,
  OFFICIAL_MODEL_MANIFEST,
  assertOfficialDownloadUrl,
  extractZipSafely,
  getOfficialDownloadUrls,
  loadMediaRuntimeDescriptor,
  type OfficialModelSpec,
} from '../../src/infrastructure/media/component-manager.js';
import {
  classifyImageSource,
  detectImageMagic,
  extractGoogleDriveFileId,
  extractGoogleDriveFolderId,
  ingestImageSource,
  isPrivateIp,
} from '../../src/infrastructure/media/image-fetcher.js';
import { PersistenceClient } from '../../src/infrastructure/persistence/persistence-client.js';
import {
  DEFAULT_STUDIO_SETTINGS,
  type SubtitleBatchRow,
  type VideoProject,
} from '../../src/shared/types.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

/**
 * Minimal valid 1x1 PNG image (67 bytes) for magic-byte & dimension tests.
 */
function createMinimalPngBuffer(): Buffer {
  return Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
}

/**
 * Builds a minimal uncompressed (store method 0) ZIP archive from raw entry names and payloads.
 * Allows crafting synthetic Zip-Slip archives for security regression testing without extra deps.
 */
function buildStoredZip(entries: ReadonlyArray<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data) >>> 0;
    const size = entry.data.byteLength;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed
    localHeader.writeUInt16LE(0, 6); // Flags
    localHeader.writeUInt16LE(0, 8); // Compression: store
    localHeader.writeUInt16LE(0, 10); // Mod time
    localHeader.writeUInt16LE(0, 12); // Mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(size, 18); // Compressed size
    localHeader.writeUInt32LE(size, 22); // Uncompressed size
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localHeader.writeUInt16LE(0, 28); // Extra length

    localParts.push(localHeader, nameBuf, entry.data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE(20, 4); // Version made by
    centralHeader.writeUInt16LE(20, 6); // Version needed
    centralHeader.writeUInt16LE(0, 8); // Flags
    centralHeader.writeUInt16LE(0, 10); // Compression: store
    centralHeader.writeUInt16LE(0, 12); // Mod time
    centralHeader.writeUInt16LE(0, 14); // Mod date
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(size, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra length
    centralHeader.writeUInt16LE(0, 32); // Comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number start
    centralHeader.writeUInt16LE(0, 36); // Internal attrs
    centralHeader.writeUInt32LE(0, 38); // External attrs
    centralHeader.writeUInt32LE(offset, 42); // Relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.byteLength + nameBuf.byteLength + entry.data.byteLength;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4); // Disk number
  eocd.writeUInt16LE(0, 6); // Disk with central dir
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // Comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function makeSampleProject(id: string, orderIndex: number): VideoProject {
  const now = Date.now();
  return {
    id,
    orderIndex,
    name: `Project ${id}`,
    sourceType: 'manual',
    languageId: 'my',
    rawScript: 'မင်္ဂလာပါ',
    maxSyllablesPerSegment: 24,
    syllablesPerSec: 4.5,
    templateId: 'tpl-my-default',
    platform: 'flow',
    modelId: 'veo_3_1_fast',
    resolution: '720p',
    aspectRatio: '9:16',
    outputsPerPrompt: 1,
    useEndFrames: false,
    autoGenerateSubtitles: true,
    selected: true,
    status: 'draft',
    estimatedTotalDurationSec: 8,
    estimatedTotalCredits: 12,
    outputDir: null,
    finalVideoPath: null,
    finalVideoDurationMs: null,
    concatModeUsed: null,
    finalSrtPath: null,
    finalCueCount: null,
    subtitleCues: [],
    subtitleScriptLines: [],
    subtitleLocked: false,
    error: null,
    assets: [],
    segments: [],
    createdAt: now,
    updatedAt: now,
  };
}

function makeSampleSubtitleRow(id: string, order: number): SubtitleBatchRow {
  return {
    id,
    order,
    audioPath: `/tmp/${id}.mp4`,
    audioName: `${id}.mp4`,
    sourceProjectLabel: 'Demo',
    durationMs: 8200,
    scriptLines: ['မင်္ဂလာပါ'],
    rawScript: 'မင်္ဂလာပါ',
    cues: [
      {
        id: `${id}-cue-1`,
        index: 1,
        startMs: 120,
        endMs: 1450,
        text: 'မင်္ဂလာပါ',
      },
    ],
    status: 'done',
    locked: false,
    progress: 100,
    stage: 'done',
    error: null,
    outputPath: `/tmp/${id}.srt`,
    updatedAt: Date.now(),
  };
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

// ============================================================================
// 1. PersistenceClient Tests (Node 24 node:sqlite + WAL)
// ============================================================================

describe('PersistenceClient (node:sqlite WAL persistence)', () => {
  it('supports full CRUD roundtrip across settings, projects, subtitle rows, credit observations, logs, and clean WAL close', async () => {
    const dir = await makeTempDir('fvs-sqlite-');
    const dbPath = path.join(dir, 'studio.sqlite');

    const client = await PersistenceClient.open({ dbPath, inProcess: true });
    try {
      // Explicit typed RPC client — no Proxy probing traps.
      expect(Reflect.get(client, 'nonExistentMethod')).toBeUndefined();

      // 1. Settings roundtrip
      const initialSettings = await client.getSettings();
      expect(initialSettings.bridgePort).toBe(DEFAULT_STUDIO_SETTINGS.bridgePort);

      const updatedSettings = {
        ...initialSettings,
        bridgePort: 19999,
        defaultResolution: '1080p' as const,
        customModelsDir: 'D:/custom-models',
      };
      await client.saveSettings(updatedSettings);
      const reloadedSettings = await client.getSettings();
      expect(reloadedSettings.bridgePort).toBe(19999);
      expect(reloadedSettings.defaultResolution).toBe('1080p');
      expect(reloadedSettings.customModelsDir).toBe('D:/custom-models');

      // 2. Projects CRUD & ordering
      const p2 = makeSampleProject('proj-b', 2);
      const p1 = makeSampleProject('proj-a', 1);
      await client.upsertProject(p2);
      await client.upsertProject(p1);

      const listed = await client.listProjects();
      expect(listed.map((p) => p.id)).toEqual(['proj-a', 'proj-b']);

      const fetched = await client.getProject('proj-a');
      expect(fetched?.name).toBe('Project proj-a');

      await client.upsertProject({ ...p1, name: 'Updated Project A' });
      expect((await client.getProject('proj-a'))?.name).toBe('Updated Project A');

      await client.deleteProject('proj-b');
      expect((await client.listProjects()).map((p) => p.id)).toEqual(['proj-a']);
      expect(await client.getProject('proj-b')).toBeNull();

      // 3. Subtitle rows replace / upsert / delete
      const row1 = makeSampleSubtitleRow('row-1', 0);
      const row2 = makeSampleSubtitleRow('row-2', 1);
      await client.replaceSubtitleRows([row2, row1]);
      expect((await client.listSubtitleRows()).map((r) => r.id)).toEqual(['row-1', 'row-2']);

      const row3 = makeSampleSubtitleRow('row-3', 2);
      await client.upsertSubtitleRow(row3);
      expect((await client.listSubtitleRows()).map((r) => r.id)).toEqual([
        'row-1',
        'row-2',
        'row-3',
      ]);

      await client.deleteSubtitleRow('row-2');
      expect((await client.listSubtitleRows()).map((r) => r.id)).toEqual(['row-1', 'row-3']);

      // 4. Credit observations
      await client.recordCreditObservation({
        modelId: 'veo_3_1_fast',
        resolution: '720p',
        durationSec: 8,
        observedCost: 12,
        email: 'worker1@example.com',
      });
      await client.recordCreditObservation({
        modelId: 'omni_1_1_flash',
        resolution: '1080p',
        durationSec: 6,
        observedCost: 20,
        email: 'worker2@example.com',
      });

      const allObs = await client.listCreditObservations();
      expect(allObs).toHaveLength(2);
      const filteredObs = await client.listCreditObservations({
        modelId: 'veo_3_1_fast',
        resolution: '720p',
      });
      expect(filteredObs).toHaveLength(1);
      expect(filteredObs[0]?.observedCost).toBe(12);

      // 5. Event logs
      await client.appendLog('info', 'pipeline', 'Started batch', { batchId: 'b1' });
      await client.appendLog('warn', 'credits', 'Low balance', { remaining: 4 });
      const logs = await client.listRecentLogs(10);
      expect(logs).toHaveLength(2);
      expect(logs[0]?.level).toBe('warn');
      expect(logs[0]?.meta).toEqual({ remaining: 4 });
      expect(logs[1]?.category).toBe('pipeline');
    } finally {
      await client.close();
    }

    // Reopen fresh instance to verify WAL checkpoint persisted everything cleanly
    const walPath = `${dbPath}-wal`;
    if (existsSync(walPath)) {
      const walStat = await stat(walPath);
      expect(walStat.size).toBe(0);
    }

    const reopened = await PersistenceClient.open({ dbPath, inProcess: true });
    try {
      expect((await reopened.getSettings()).bridgePort).toBe(19999);
      expect((await reopened.listProjects()).map((p) => p.id)).toEqual(['proj-a']);
      expect((await reopened.listSubtitleRows()).map((r) => r.id)).toEqual(['row-1', 'row-3']);
      expect(await reopened.listCreditObservations()).toHaveLength(2);
      expect(await reopened.listRecentLogs(5)).toHaveLength(2);
    } finally {
      await reopened.close();
    }
  });

  it('exercises PersistenceClient.open({ inProcess: false }) in real worker_threads mode and in an isolated app.asar.unpacked layout', async () => {
    const repoRoot = path.resolve(process.cwd());
    const compiledWorkerPath = path.join(
      repoRoot,
      'dist',
      'infrastructure',
      'persistence',
      'persistence-worker.js',
    );
    if (!existsSync(compiledWorkerPath)) {
      const tscCli = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
      execFileSync(process.execPath, [tscCli, '-p', 'tsconfig.main.json'], {
        cwd: repoRoot,
        stdio: 'pipe',
      });
    }
    expect(existsSync(compiledWorkerPath)).toBe(true);

    // 1. Direct real worker_threads integration via PersistenceClient.open({ inProcess: false })
    const dir = await makeTempDir('fvs-sqlite-worker-');
    const dbPath = path.join(dir, 'worker.sqlite');

    const client = await PersistenceClient.open({ dbPath, inProcess: false });
    try {
      expect(client.mode).toBe('worker');

      const initial = await client.getSettings();
      await client.saveSettings({ ...initial, bridgePort: 19444 });
      expect((await client.getSettings()).bridgePort).toBe(19444);

      const proj = makeSampleProject('worker-proj-1', 0);
      await client.upsertProject(proj);
      expect((await client.getProject('worker-proj-1'))?.name).toBe('Project worker-proj-1');

      const row = makeSampleSubtitleRow('worker-row-1', 0);
      await client.replaceSubtitleRows([row]);
      expect((await client.listSubtitleRows()).map((r) => r.id)).toEqual(['worker-row-1']);

      await client.recordCreditObservation({
        modelId: 'veo_3_1_fast',
        resolution: '720p',
        durationSec: 8,
        observedCost: 12,
        email: 'worker-thread@example.com',
      });
      expect(await client.listCreditObservations()).toHaveLength(1);

      // Worker-side validation errors serialize cleanly without crashing the worker thread.
      await expect(
        client.recordCreditObservation({
          modelId: 'veo_3_1_fast',
          resolution: '720p',
          durationSec: 0,
          observedCost: 12,
          email: 'worker-thread@example.com',
        }),
      ).rejects.toThrow(/INVALID_OBSERVATION_DURATION/);

      await client.appendLog('info', 'worker', 'Worker RPC still healthy after validation error');
      const logs = await client.listRecentLogs(5);
      expect(logs).toHaveLength(1);
      expect(logs[0]?.category).toBe('worker');
    } finally {
      await client.close();
    }

    const walPath = `${dbPath}-wal`;
    if (existsSync(walPath)) {
      expect((await stat(walPath)).size).toBe(0);
    }

    const reopened = await PersistenceClient.open({ dbPath, inProcess: false });
    try {
      expect(reopened.mode).toBe('worker');
      expect((await reopened.getSettings()).bridgePort).toBe(19444);
      expect((await reopened.listProjects()).map((p) => p.id)).toEqual(['worker-proj-1']);
      expect((await reopened.listSubtitleRows()).map((r) => r.id)).toEqual(['worker-row-1']);
    } finally {
      await reopened.close();
    }

    // 2. Verify electron-builder.yml unpacks every transitive runtime dependency of both workers
    const builderYml = await readFile(path.join(repoRoot, 'electron-builder.yml'), 'utf8');
    expect(builderYml).toContain('"package.json"');
    expect(builderYml).toContain('"dist/shared/**"');
    expect(builderYml).toContain('"dist/domain/**"');
    expect(builderYml).toContain('"dist/infrastructure/persistence/**"');
    expect(builderYml).toContain('"dist/infrastructure/subtitle/**"');
    expect(builderYml).toContain('"**/node_modules/zod/**"');
    expect(builderYml).toContain('"**/node_modules/onnxruntime-node/**"');
    expect(builderYml).toContain('"**/node_modules/onnxruntime-common/**"');

    // 3. Stage an isolated app.asar.unpacked tree containing ONLY the unpacked runtime subset
    //    and confirm persistence-worker.js boots in real worker_threads without ERR_MODULE_NOT_FOUND.
    const unpackedRoot = path.join(dir, 'app.asar.unpacked');
    await mkdir(path.join(unpackedRoot, 'dist', 'infrastructure'), { recursive: true });
    await mkdir(path.join(unpackedRoot, 'node_modules'), { recursive: true });
    await cp(path.join(repoRoot, 'package.json'), path.join(unpackedRoot, 'package.json'));
    await cp(path.join(repoRoot, 'dist', 'shared'), path.join(unpackedRoot, 'dist', 'shared'), {
      recursive: true,
    });
    await cp(path.join(repoRoot, 'dist', 'domain'), path.join(unpackedRoot, 'dist', 'domain'), {
      recursive: true,
    });
    await cp(
      path.join(repoRoot, 'dist', 'infrastructure', 'persistence'),
      path.join(unpackedRoot, 'dist', 'infrastructure', 'persistence'),
      { recursive: true },
    );
    await cp(
      path.join(repoRoot, 'node_modules', 'zod'),
      path.join(unpackedRoot, 'node_modules', 'zod'),
      { recursive: true },
    );

    const unpackedWorkerUrl = pathToFileURL(
      path.join(unpackedRoot, 'dist', 'infrastructure', 'persistence', 'persistence-worker.js'),
    );
    const isolatedDbPath = path.join(dir, 'isolated-unpacked.sqlite');
    const unpackedClient = await PersistenceClient.open({
      dbPath: isolatedDbPath,
      inProcess: false,
      workerScriptUrl: unpackedWorkerUrl,
    });
    try {
      expect(unpackedClient.mode).toBe('worker');
      const s = await unpackedClient.getSettings();
      await unpackedClient.saveSettings({ ...s, bridgePort: 19555 });
      expect((await unpackedClient.getSettings()).bridgePort).toBe(19555);
    } finally {
      await unpackedClient.close();
    }
  });

  it('persists browser uploaded assets and media claims with email normalization and transactional rollback', async () => {
    const dir = await makeTempDir('fvs-browser-claims-');
    const dbPath = path.join(dir, 'claims.sqlite');
    const client = await PersistenceClient.open({ dbPath, inProcess: true });

    try {
      // Uploaded assets: email normalized + upsert + optional pageKey filter
      await client.upsertUploadedAsset({
        email: '  WorkerOne@Example.COM ',
        pageKey: 'project:Proj-1',
        sha256: 'sha-aaa',
        fileName: 'hero.png',
        mediaId: 'media-1',
        src: 'https://flow.google.com/asb/tok1=s512',
        updatedAt: 1000,
      });
      await client.upsertUploadedAsset({
        email: 'workerone@example.com',
        pageKey: 'project:Proj-2',
        sha256: 'sha-bbb',
        fileName: 'alt.png',
        mediaId: null,
        src: null,
        updatedAt: 2000,
      });
      // Upsert overwrite on same (email, pageKey, sha256)
      await client.upsertUploadedAsset({
        email: 'WORKERONE@example.com',
        pageKey: 'project:Proj-1',
        sha256: 'sha-aaa',
        fileName: 'hero-renamed.png',
        mediaId: 'media-1-updated',
        src: 'https://flow.google.com/asb/tok1=s512',
        updatedAt: 3000,
      });

      const page1Assets = await client.listUploadedAssets('workerone@example.com', 'project:Proj-1');
      expect(page1Assets).toHaveLength(1);
      expect(page1Assets[0]?.email).toBe('workerone@example.com');
      expect(page1Assets[0]?.fileName).toBe('hero-renamed.png');
      expect(page1Assets[0]?.mediaId).toBe('media-1-updated');

      const allAssets = await client.listUploadedAssets('WorkerOne@Example.com');
      expect(allAssets).toHaveLength(2);
      expect(allAssets.map((a) => a.sha256)).toEqual(['sha-aaa', 'sha-bbb']);

      // Media claims: transactional batch upsert + update + rollback on error
      await client.upsertMediaClaims([
        {
          email: ' WorkerOne@Example.COM ',
          pageKey: 'project:Proj-1',
          mediaToken: 'asb:base1',
          segmentId: null,
          projectId: null,
          kind: 'baseline',
          createdAt: 1000,
        },
        {
          email: 'workerone@example.com',
          pageKey: 'project:Proj-1',
          mediaToken: 'asb:claimed1',
          segmentId: 'seg-1',
          projectId: 'proj-1',
          kind: 'claimed',
          createdAt: 2000,
        },
      ]);

      // Empty batch is a safe no-op
      await client.upsertMediaClaims([]);

      // Failing second item inside batch must roll back the first item
      await expect(
        client.upsertMediaClaims([
          {
            email: 'workerone@example.com',
            pageKey: 'project:Proj-1',
            mediaToken: 'asb:should_rollback',
            segmentId: 'seg-9',
            projectId: 'proj-1',
            kind: 'claimed',
            createdAt: 3000,
          },
          {
            email: 'workerone@example.com',
            pageKey: 'project:Proj-1',
            mediaToken: '   ',
            segmentId: null,
            projectId: null,
            kind: 'baseline',
            createdAt: 3001,
          },
        ]),
      ).rejects.toThrow(/INVALID_MEDIA_CLAIM_TOKEN/);

      const claims = await client.listMediaClaims('WORKERONE@example.com', 'project:Proj-1');
      expect(claims).toHaveLength(2);
      expect(claims.map((c) => c.mediaToken)).toEqual(['asb:claimed1', 'asb:base1']);
      expect(claims.some((c) => c.mediaToken === 'asb:should_rollback')).toBe(false);

      // Validation errors for empty required fields
      await expect(
        client.upsertUploadedAsset({
          email: '   ',
          pageKey: 'project:Proj-1',
          sha256: 'sha-x',
          fileName: 'x.png',
          mediaId: null,
          src: null,
          updatedAt: 1000,
        }),
      ).rejects.toThrow(/INVALID_PERSISTENCE_EMAIL/);

      await expect(client.listMediaClaims('workerone@example.com', '  ')).rejects.toThrow(
        /INVALID_MEDIA_CLAIM_PAGE_KEY/,
      );
    } finally {
      await client.close();
    }

    // Verify persistence across reopen
    const reopened = await PersistenceClient.open({ dbPath, inProcess: true });
    try {
      expect(await reopened.listUploadedAssets('workerone@example.com')).toHaveLength(2);
      expect(await reopened.listMediaClaims('workerone@example.com', 'project:Proj-1')).toHaveLength(2);
    } finally {
      await reopened.close();
    }
  });
});

// ============================================================================
// 2. ComponentManager Tests (Official Sources Only, Reuse, Import, Zip-Slip)
// ============================================================================

describe('ComponentManager (official sources, local reuse, Zip-Slip protection)', () => {
  it('limits model and media downloads to approved upstreams', async () => {
    const urls = await getOfficialDownloadUrls();
    expect(urls.length).toBe(OFFICIAL_MODEL_MANIFEST.length + 5);

    for (const rawUrl of urls) {
      const parsed = new URL(rawUrl);
      expect(parsed.protocol).toBe('https:');
      const isOfficialHf = rawUrl.startsWith('https://huggingface.co/');
      const isOfficialBtbn = rawUrl.startsWith(
        'https://github.com/BtbN/FFmpeg-Builds/releases/download/',
      );
      const isMacBuild = rawUrl.startsWith('https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/');
      expect(isOfficialHf || isOfficialBtbn || isMacBuild).toBe(true);
      expect(['huggingface.co', 'github.com']).toContain(parsed.hostname);
    }

    // Non-official URLs must be rejected immediately.
    expect(() =>
      assertOfficialDownloadUrl('https://unofficial-mirror.example.com/model.onnx', 'huggingface'),
    ).toThrow(/OFFICIAL_MODEL_URL_REJECTED/);
    expect(() =>
      assertOfficialDownloadUrl('https://example.com/ffmpeg.zip', 'btbn'),
    ).toThrow(/OFFICIAL_FFMPEG_URL_REJECTED/);
  });

  it('detects missing components and automatically reuses verified local models without downloading', async () => {
    const root = await makeTempDir('fvs-comp-');
    const modelsDir = path.join(root, 'studio-models');
    const runtimeDir = path.join(root, 'studio-runtime');
    const legacyDir = path.join(root, 'legacy-burmasub-models');

    const mmsModelBytes = Buffer.from('mock-mms-int8-onnx-payload');
    const mmsVocabBytes = Buffer.from('{"a":1,"b":2}');
    const vadBytes = Buffer.from('mock-silero-vad-onnx-payload');

    const fixtureSpecs: OfficialModelSpec[] = [
      {
        key: 'mmsModel',
        label: 'Meta MMS-FA ONNX INT8',
        relativePath: path.join('mms-fa', 'model_int8.onnx'),
        candidateRelativePaths: [path.join('mms-fa', 'model_int8.onnx'), 'model_int8.onnx'],
        sizeBytes: mmsModelBytes.byteLength,
        sha256: sha256Hex(mmsModelBytes),
        officialUrl:
          'https://huggingface.co/onnx-community/mms-300m-1130-forced-aligner-ONNX/resolve/main/onnx/model_int8.onnx',
      },
      {
        key: 'mmsVocab',
        label: 'Meta MMS-FA Vocab',
        relativePath: path.join('mms-fa', 'vocab.json'),
        candidateRelativePaths: [path.join('mms-fa', 'vocab.json'), 'vocab.json'],
        sizeBytes: mmsVocabBytes.byteLength,
        sha256: sha256Hex(mmsVocabBytes),
        officialUrl:
          'https://huggingface.co/onnx-community/mms-300m-1130-forced-aligner-ONNX/resolve/main/vocab.json',
      },
      {
        key: 'sileroVad',
        label: 'Silero VAD v5',
        relativePath: path.join('silero-vad', 'model.onnx'),
        candidateRelativePaths: [
          path.join('silero-vad', 'model.onnx'),
          'silero_vad.onnx',
          'model.onnx',
        ],
        sizeBytes: vadBytes.byteLength,
        sha256: sha256Hex(vadBytes),
        officialUrl:
          'https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx',
      },
    ];

    const mgr = new ComponentManager({
      modelsDir,
      runtimeDir,
      legacyModelsDirs: [legacyDir],
      searchSystemPath: false,
      modelSpecs: fixtureSpecs,
    });

    // Initially missing
    const missingStatus = await mgr.getStatus();
    expect(missingStatus.allReady).toBe(false);
    expect(missingStatus.mmsFa.ready).toBe(false);
    expect(missingStatus.sileroVad.ready).toBe(false);
    expect(missingStatus.ffmpeg.ready).toBe(false);
    expect(missingStatus.ffprobe.ready).toBe(false);

    // Populate legacy BurmaSub models directory -> automatic reuse without download
    await mkdir(path.join(legacyDir, 'mms-fa'), { recursive: true });
    await mkdir(path.join(legacyDir, 'silero-vad'), { recursive: true });
    await writeFile(path.join(legacyDir, 'mms-fa', 'model_int8.onnx'), mmsModelBytes);
    await writeFile(path.join(legacyDir, 'mms-fa', 'vocab.json'), mmsVocabBytes);
    await writeFile(path.join(legacyDir, 'silero-vad', 'model.onnx'), vadBytes);

    const reusedStatus = await mgr.getStatus();
    expect(reusedStatus.mmsFa.ready).toBe(true);
    expect(reusedStatus.mmsFa.verified).toBe(true);
    expect(reusedStatus.mmsFa.reusedLocal).toBe(true);
    expect(reusedStatus.mmsFa.vocabExists).toBe(true);
    expect(reusedStatus.sileroVad.ready).toBe(true);
    expect(reusedStatus.sileroVad.verified).toBe(true);
    expect(reusedStatus.sileroVad.reusedLocal).toBe(true);

    // Offline import into managed modelsDir -> becomes managed (reusedLocal = false)
    const imported = await mgr.importLocalModelsDir(legacyDir);
    expect(imported.mmsFa.ready).toBe(true);
    expect(imported.mmsFa.reusedLocal).toBe(false);
    expect(imported.sileroVad.ready).toBe(true);
    expect(imported.sileroVad.reusedLocal).toBe(false);
  });

  it('downloads models via custom fetchFn, verifies SHA-256, and cleans up .part files on abort', async () => {
    const root = await makeTempDir('fvs-dl-');
    const modelsDir = path.join(root, 'models');
    const runtimeDir = path.join(root, 'runtime');

    const payloadA = Buffer.from('mms-model-bytes-1234567890');
    const payloadB = Buffer.from('{"vocab":true}');
    const payloadC = Buffer.from('silero-vad-bytes-abcdef');

    const specs: OfficialModelSpec[] = [
      {
        key: 'mmsModel',
        label: 'MMS Model',
        relativePath: path.join('mms-fa', 'model_int8.onnx'),
        candidateRelativePaths: [path.join('mms-fa', 'model_int8.onnx')],
        sizeBytes: payloadA.byteLength,
        sha256: sha256Hex(payloadA),
        officialUrl:
          'https://huggingface.co/onnx-community/mms-300m-1130-forced-aligner-ONNX/resolve/main/onnx/model_int8.onnx',
      },
      {
        key: 'mmsVocab',
        label: 'MMS Vocab',
        relativePath: path.join('mms-fa', 'vocab.json'),
        candidateRelativePaths: [path.join('mms-fa', 'vocab.json')],
        sizeBytes: payloadB.byteLength,
        sha256: sha256Hex(payloadB),
        officialUrl:
          'https://huggingface.co/onnx-community/mms-300m-1130-forced-aligner-ONNX/resolve/main/vocab.json',
      },
      {
        key: 'sileroVad',
        label: 'Silero VAD',
        relativePath: path.join('silero-vad', 'model.onnx'),
        candidateRelativePaths: [path.join('silero-vad', 'model.onnx')],
        sizeBytes: payloadC.byteLength,
        sha256: sha256Hex(payloadC),
        officialUrl:
          'https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx',
      },
    ];

    const byUrl = new Map<string, Buffer>([
      [specs[0]!.officialUrl, payloadA],
      [specs[1]!.officialUrl, payloadB],
      [specs[2]!.officialUrl, payloadC],
    ]);

    const progressEvents: number[] = [];
    const mgr = new ComponentManager({
      modelsDir,
      runtimeDir,
      legacyModelsDirs: [],
      searchSystemPath: false,
      modelSpecs: specs,
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        const data = byUrl.get(url);
        if (!data) return new Response('Not Found', { status: 404 });
        return new Response(new Uint8Array(data), { status: 200 });
      },
    });

    const result = await mgr.downloadMissingModels((status) => {
      progressEvents.push(status.downloadProgress);
    });

    expect(result.mmsFa.ready).toBe(true);
    expect(result.sileroVad.ready).toBe(true);
    expect(result.downloading).toBe(false);
    expect(progressEvents.length).toBeGreaterThan(0);

    // Now test abort cleanup on a fresh manager
    const abortModelsDir = path.join(root, 'abort-models');
    const abortMgr = new ComponentManager({
      modelsDir: abortModelsDir,
      runtimeDir,
      legacyModelsDirs: [],
      searchSystemPath: false,
      modelSpecs: specs,
      fetchFn: async (_input, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3, 4]));
            init?.signal?.addEventListener('abort', () => {
              controller.error(new Error('aborted'));
            });
          },
        });
        return new Response(stream, { status: 200 });
      },
    });

    const downloadPromise = abortMgr.downloadMissingModels();
    setTimeout(() => abortMgr.cancelDownload(), 30);
    await expect(downloadPromise).rejects.toThrow();
    expect(existsSync(path.join(abortModelsDir, 'mms-fa', 'model_int8.onnx.part'))).toBe(false);
  });

  it('rejects Zip-Slip path traversal entries during archive extraction', async () => {
    const root = await makeTempDir('fvs-zipslip-');
    const destDir = path.join(root, 'extract-dest');
    const evilZipPath = path.join(root, 'evil.zip');

    const evilZip = buildStoredZip([
      { name: '../../evil-escaped.txt', data: Buffer.from('pwned') },
    ]);
    await writeFile(evilZipPath, evilZip);

    await expect(
      extractZipSafely({
        archivePath: evilZipPath,
        destinationDir: destDir,
      }),
    ).rejects.toThrow(/ZIP_SLIP_REJECTED/);

    expect(existsSync(path.join(root, 'evil-escaped.txt'))).toBe(false);
    expect(existsSync(path.join(path.dirname(root), 'evil-escaped.txt'))).toBe(false);

    // Windows backslash / drive-letter traversal must also be rejected
    const driveEvilZipPath = path.join(root, 'drive-evil.zip');
    const driveEvilZip = buildStoredZip([
      { name: 'C:\\Windows\\evil.txt', data: Buffer.from('pwned') },
    ]);
    await writeFile(driveEvilZipPath, driveEvilZip);
    await expect(
      extractZipSafely({
        archivePath: driveEvilZipPath,
        destinationDir: destDir,
      }),
    ).rejects.toThrow(/ZIP_SLIP_REJECTED/);

    // Valid zip extracts cleanly
    const goodZipPath = path.join(root, 'good.zip');
    const goodZip = buildStoredZip([
      { name: 'pkg/bin/tool.txt', data: Buffer.from('safe-content') },
    ]);
    await writeFile(goodZipPath, goodZip);

    const extracted = await extractZipSafely({
      archivePath: goodZipPath,
      destinationDir: destDir,
      allowedEntries: new Map([['pkg/bin/tool.txt', path.join('bin', 'tool.txt')]]),
    });
    expect(extracted).toHaveLength(1);
    expect(existsSync(path.join(destDir, 'bin', 'tool.txt'))).toBe(true);
  });

  it('verifies config/media-runtime.json metadata and enforces strict 64-char hex SHA-256 schema', async () => {
    const descriptor = await loadMediaRuntimeDescriptor();
    expect(descriptor.release).toBe('latest');
    expect(
      descriptor.archiveUrl.startsWith('https://github.com/BtbN/FFmpeg-Builds/releases/download/'),
    ).toBe(true);
    expect(descriptor.archiveSha256).toMatch(/^[0-9a-f]{64}$/i);

    const entries = Object.entries(descriptor.binarySha256);
    const uniqueDigests = new Set<string>();
    for (const [, digest] of entries) {
      expect(digest).toMatch(/^[0-9a-f]{64}$/i);
      uniqueDigests.add(digest.toLowerCase());
    }
    expect(uniqueDigests.size).toBe(entries.length);

    // Truncated 56-char SHA-256 must be rejected by MediaRuntimeDescriptorSchema
    const truncatedDescriptor = {
      ...descriptor,
      binarySha256: {
        ...descriptor.binarySha256,
        'swresample-7.dll': '944671b04587817ff244c12814416dfbed271e08c57e1d31fb411cb5',
      },
    };
    expect(MediaRuntimeDescriptorSchema.safeParse(truncatedDescriptor).success).toBe(false);
  });

  it('exercises ComponentManager.downloadFfmpeg() end-to-end against a mock BtbN zip archive', async () => {
    const root = await makeTempDir('fvs-ffmpeg-dl-');
    const modelsDir = path.join(root, 'models');
    const runtimeDir = path.join(root, 'runtime');
    const dirName = 'ffmpeg-n9.0.2-mock-win64-lgpl-shared-9.0';
    const archiveUrl = `https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-mock-test/${dirName}.zip`;

    const binaryPayloads: Record<string, Buffer> = {
      'ffmpeg.exe': Buffer.from('MZ-mock-ffmpeg-executable-payload'),
      'ffprobe.exe': Buffer.from('MZ-mock-ffprobe-executable-payload'),
      'avcodec-63.dll': Buffer.from('MZ-mock-avcodec-63-dll-payload'),
      'swresample-7.dll': Buffer.from('MZ-mock-swresample-7-dll-payload'),
      'swscale-10.dll': Buffer.from('MZ-mock-swscale-10-dll-payload'),
    };
    const licenseBuf = Buffer.from('GNU LESSER GENERAL PUBLIC LICENSE Version 3');

    const zipEntries = [
      ...Object.entries(binaryPayloads).map(([name, data]) => ({
        name: `${dirName}/bin/${name}`,
        data,
      })),
      { name: `${dirName}/LICENSE.txt`, data: licenseBuf },
    ];
    const zipBuffer = buildStoredZip(zipEntries);

    const binarySha256: Record<string, string> = {};
    for (const [name, data] of Object.entries(binaryPayloads)) {
      binarySha256[name] = sha256Hex(data);
    }

    const descriptorPath = path.join(root, 'media-runtime.json');
    await writeFile(
      descriptorPath,
      JSON.stringify(
        {
          version: 1,
          platform: 'win32-x64',
          provider: 'BtbN/FFmpeg-Builds',
          release: 'autobuild-mock-test',
          directory: dirName,
          archiveUrl,
          archiveBytes: zipBuffer.byteLength,
          archiveSha256: sha256Hex(zipBuffer),
          license: 'LGPL-3.0-or-later',
          encoder: 'libopenh264',
          binarySha256,
        },
        null,
        2,
      ),
      'utf8',
    );

    const progressMarks: number[] = [];
    let fetchCount = 0;
    const mgr = new ComponentManager({
      modelsDir,
      runtimeDir,
      mediaRuntimeConfigPath: descriptorPath,
      platformArch: 'win32-x64',
      legacyModelsDirs: [],
      searchSystemPath: false,
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        fetchCount++;
        if (url !== archiveUrl) return new Response('Not Found', { status: 404 });
        return new Response(new Uint8Array(zipBuffer), { status: 200 });
      },
    });

    const status = await mgr.downloadFfmpeg((s) => {
      progressMarks.push(s.downloadProgress);
    });

    expect(fetchCount).toBe(1);
    expect(progressMarks.length).toBeGreaterThan(0);
    expect(status.downloading).toBe(false);
    expect(status.ffmpeg.ready).toBe(true);
    expect(status.ffmpeg.verified).toBe(true);
    expect(status.ffmpeg.reusedLocal).toBe(false);
    expect(status.ffmpeg.version).toBe('autobuild-mock-test');
    expect(status.ffprobe.ready).toBe(true);
    expect(status.ffprobe.verified).toBe(true);
    expect(status.ffprobe.reusedLocal).toBe(false);
    expect(existsSync(path.join(runtimeDir, 'component.json'))).toBe(true);
    expect(existsSync(path.join(runtimeDir, 'LICENSE.txt'))).toBe(true);
    for (const binName of Object.keys(binaryPayloads)) {
      expect(existsSync(path.join(runtimeDir, 'bin', binName))).toBe(true);
    }

    // Fresh ComponentManager verifies managed pinned runtime cleanly via SHA-256 without downloading
    const verifier = new ComponentManager({
      modelsDir,
      runtimeDir,
      mediaRuntimeConfigPath: descriptorPath,
      platformArch: 'win32-x64',
      legacyModelsDirs: [],
      searchSystemPath: false,
    });
    const verifiedStatus = await verifier.getStatus();
    expect(verifiedStatus.ffmpeg.ready).toBe(true);
    expect(verifiedStatus.ffmpeg.verified).toBe(true);
    expect(verifiedStatus.ffprobe.ready).toBe(true);
    expect(verifiedStatus.ffprobe.verified).toBe(true);

    // Corrupted binary hash in descriptor must fail loudly with FFMPEG_BINARY_SHA256_MISMATCH
    const badDescriptorPath = path.join(root, 'bad-media-runtime.json');
    await writeFile(
      badDescriptorPath,
      JSON.stringify(
        {
          version: 1,
          platform: 'win32-x64',
          provider: 'BtbN/FFmpeg-Builds',
          release: 'autobuild-mock-test',
          directory: dirName,
          archiveUrl,
          archiveBytes: zipBuffer.byteLength,
          archiveSha256: sha256Hex(zipBuffer),
          license: 'LGPL-3.0-or-later',
          encoder: 'libopenh264',
          binarySha256: {
            ...binarySha256,
            'swresample-7.dll': '0'.repeat(64),
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    const badRuntimeDir = path.join(root, 'bad-runtime');
    const badMgr = new ComponentManager({
      modelsDir,
      runtimeDir: badRuntimeDir,
      mediaRuntimeConfigPath: badDescriptorPath,
      platformArch: 'win32-x64',
      legacyModelsDirs: [],
      searchSystemPath: false,
      fetchFn: async () => new Response(new Uint8Array(zipBuffer), { status: 200 }),
    });
    await expect(badMgr.downloadFfmpeg()).rejects.toThrow(/FFMPEG_BINARY_SHA256_MISMATCH/);
    expect(existsSync(badRuntimeDir)).toBe(false);
  });

  it('automatically falls back to official BtbN GitHub latest release API when pinned archive URL returns HTTP 404', async () => {
    const root = await makeTempDir('fvs-ffmpeg-fallback-');
    const modelsDir = path.join(root, 'models');
    const runtimeDir = path.join(root, 'runtime');

    const latestDirName = 'ffmpeg-n9.1-latest-win64-lgpl-shared-9.1';
    const latestZipName = `${latestDirName}.zip`;
    const latestZipUrl = `https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/${latestZipName}`;
    const staleArchiveUrl =
      'https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-10-13-13-05/ffmpeg-stale.zip';

    const binaryPayloads: Record<string, Buffer> = {
      'ffmpeg.exe': Buffer.from('live-latest-ffmpeg-exe'),
      'ffprobe.exe': Buffer.from('live-latest-ffprobe-exe'),
      'avcodec-62.dll': Buffer.from('live-latest-avcodec-dll'),
    };
    const zipBuffer = buildStoredZip([
      ...Object.entries(binaryPayloads).map(([name, data]) => ({
        name: `${latestDirName}/bin/${name}`,
        data,
      })),
      { name: `${latestDirName}/LICENSE.txt`, data: Buffer.from('LGPL-3.0-or-later\n') },
    ]);
    const latestSha = sha256Hex(zipBuffer);

    const descriptorPath = path.join(root, 'stale-media-runtime.json');
    await writeFile(
      descriptorPath,
      JSON.stringify(
        {
          version: 1,
          platform: 'win32-x64',
          provider: 'BtbN/FFmpeg-Builds',
          release: 'autobuild-2026-10-13-13-05',
          directory: 'ffmpeg-stale',
          archiveUrl: staleArchiveUrl,
          archiveBytes: 12345,
          archiveSha256: 'a'.repeat(64),
          license: 'LGPL-3.0-or-later',
          encoder: 'libopenh264',
          binarySha256: {},
        },
        null,
        2,
      ),
      'utf8',
    );

    const mgr = new ComponentManager({
      modelsDir,
      runtimeDir,
      mediaRuntimeConfigPath: descriptorPath,
      platformArch: 'win32-x64',
      legacyModelsDirs: [],
      searchSystemPath: false,
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === staleArchiveUrl) {
          return new Response('Not Found', { status: 404 });
        }
        if (url === 'https://api.github.com/repos/BtbN/FFmpeg-Builds/releases/tags/latest') {
          return new Response(
            JSON.stringify({
              tag_name: 'latest',
              assets: [
                {
                  name: latestZipName,
                  size: zipBuffer.byteLength,
                  digest: `sha256:${latestSha}`,
                  browser_download_url: latestZipUrl,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url === latestZipUrl) {
          return new Response(new Uint8Array(zipBuffer), { status: 200 });
        }
        return new Response('Unexpected URL', { status: 404 });
      },
    });

    const installed = await mgr.downloadFfmpeg();
    expect(installed.ffmpeg.ready).toBe(true);
    expect(installed.ffmpeg.verified).toBe(true);
    expect(installed.ffprobe.ready).toBe(true);
    expect(installed.ffprobe.verified).toBe(true);

    // A fresh ComponentManager verifies the dynamically synced build purely offline using component.json hashes
    const verifier = new ComponentManager({
      modelsDir,
      runtimeDir,
      mediaRuntimeConfigPath: descriptorPath,
      platformArch: 'win32-x64',
      legacyModelsDirs: [],
      searchSystemPath: false,
    });
    const offlineStatus = await verifier.getStatus();
    expect(offlineStatus.ffmpeg.ready).toBe(true);
    expect(offlineStatus.ffmpeg.verified).toBe(true);
    expect(offlineStatus.ffprobe.ready).toBe(true);
    expect(offlineStatus.ffprobe.verified).toBe(true);
  });
});

// ============================================================================
// 3. Image Fetcher Tests (Drive Parsing, SSRF Defense, Magic Bytes, Dedupe)
// ============================================================================

describe('image-fetcher (Drive URLs, SSRF defense, magic bytes, local ingest & dedupe)', () => {
  it('classifies sources and parses Google Drive file and folder IDs', () => {
    expect(classifyImageSource('C:\\images\\frame01.png')).toBe('local_file');
    expect(classifyImageSource('/tmp/photo.webp')).toBe('local_file');
    expect(
      classifyImageSource('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQr/view?usp=sharing'),
    ).toBe('google_drive');
    expect(classifyImageSource('https://photos.app.goo.gl/XyZ123456')).toBe('google_photos');
    expect(classifyImageSource('https://cdn.example.com/image.jpg')).toBe('https_url');

    expect(
      extractGoogleDriveFileId('https://drive.google.com/file/d/1AbC_dEf-123/view?usp=sharing'),
    ).toBe('1AbC_dEf-123');
    expect(extractGoogleDriveFileId('https://drive.google.com/open?id=1OpenId_999')).toBe(
      '1OpenId_999',
    );
    expect(
      extractGoogleDriveFileId('https://drive.google.com/uc?export=download&id=1UcId_777'),
    ).toBe('1UcId_777');
    expect(
      extractGoogleDriveFileId('https://drive.google.com/drive/folders/1FolderId_888'),
    ).toBeNull();
    expect(
      extractGoogleDriveFolderId('https://drive.google.com/drive/folders/1FolderId_888?usp=sharing'),
    ).toBe('1FolderId_888');
  });

  it('blocks private/loopback/metadata IPs, forbidden schemes, DNS rebinding, and redirects to private IPs', async () => {
    // Direct IP checks
    expect(isPrivateIp('127.0.0.1')).toBe(true);
    expect(isPrivateIp('169.254.169.254')).toBe(true);
    expect(isPrivateIp('10.0.0.5')).toBe(true);
    expect(isPrivateIp('172.16.0.1')).toBe(true);
    expect(isPrivateIp('192.168.1.10')).toBe(true);
    expect(isPrivateIp('100.64.0.1')).toBe(true);
    expect(isPrivateIp('0.0.0.0')).toBe(true);
    expect(isPrivateIp('::1')).toBe(true);
    expect(isPrivateIp('fc00::1')).toBe(true);
    expect(isPrivateIp('fd12:3456::1')).toBe(true);
    expect(isPrivateIp('fe80::1')).toBe(true);
    expect(isPrivateIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateIp('::ffff:169.254.169.254')).toBe(true);

    // Public IPs
    expect(isPrivateIp('8.8.8.8')).toBe(false);
    expect(isPrivateIp('142.250.190.46')).toBe(false);
    expect(isPrivateIp('2606:4700:4700::1111')).toBe(false);

    const cacheDir = await makeTempDir('fvs-ssrf-');
    const blockedUrls = [
      'file:///etc/passwd',
      'file:///C:/Windows/win.ini',
      'data:image/png;base64,iVBORw0KGgo=',
      'javascript:alert(1)',
      'ftp://example.com/a.png',
      'http://example.com/a.png',
      'https://127.0.0.1/a.png',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.5/secret.png',
      'https://[::1]/a.png',
    ];

    for (const url of blockedUrls) {
      await expect(
        ingestImageSource({
          input: url,
          projectId: 'proj-ssrf',
          cacheDir,
        }),
      ).rejects.toThrow(/SSRF_/);
    }

    // DNS resolving to private IP must be rejected
    await expect(
      ingestImageSource({
        input: 'https://internal.example.test/img.png',
        projectId: 'proj-ssrf',
        cacheDir,
        lookupFn: async () => [{ address: '10.0.0.5', family: 4 }],
      }),
    ).rejects.toThrow(/SSRF_PRIVATE_IP_REJECTED/);

    // Redirect from public host to cloud metadata IP must be rejected
    await expect(
      ingestImageSource({
        input: 'https://public.example.test/redirect.png',
        projectId: 'proj-ssrf',
        cacheDir,
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchFn: async () =>
          new Response(null, {
            status: 302,
            headers: { Location: 'https://169.254.169.254/latest/meta-data/' },
          }),
      }),
    ).rejects.toThrow(/SSRF_PRIVATE_IP_REJECTED/);
  });

  it('detects PNG, JPEG, WebP, GIF, BMP magic bytes and rejects HTML/invalid payloads', () => {
    expect(detectImageMagic(createMinimalPngBuffer())?.format).toBe('png');
    expect(detectImageMagic(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))?.format).toBe(
      'jpeg',
    );
    expect(
      detectImageMagic(Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1'))?.format,
    ).toBe('webp');
    expect(detectImageMagic(Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1'))?.format).toBe('gif');
    expect(detectImageMagic(Buffer.concat([Buffer.from('BM'), Buffer.alloc(30)]))?.format).toBe(
      'bmp',
    );

    expect(detectImageMagic(Buffer.from('<!DOCTYPE html><html><body>Login</body></html>'))).toBeNull();
    expect(detectImageMagic(Buffer.from('{"error":"not an image"}'))).toBeNull();
    expect(detectImageMagic(Buffer.alloc(0))).toBeNull();
  });

  it('ingests local PNG files, rejects spoofed extensions, and deduplicates by SHA-256', async () => {
    const root = await makeTempDir('fvs-img-local-');
    const cacheDir = path.join(root, 'cache');
    const pngBytes = createMinimalPngBuffer();

    const fileA = path.join(root, 'scene_01.png');
    const fileB = path.join(root, 'scene_01_copy.png');
    const spoofedPng = path.join(root, 'fake.png');

    await writeFile(fileA, pngBytes);
    await writeFile(fileB, pngBytes);
    await writeFile(spoofedPng, Buffer.from('<html><body>Not a PNG</body></html>'));

    // Spoofed extension fails magic-byte verification
    await expect(
      ingestImageSource({
        input: spoofedPng,
        projectId: 'proj-1',
        cacheDir,
      }),
    ).rejects.toThrow(/IMAGE_INVALID_MAGIC_BYTES/);

    // First valid ingest
    const first = await ingestImageSource({
      input: fileA,
      projectId: 'proj-1',
      cacheDir,
    });
    expect(first.assets).toHaveLength(1);
    expect(first.deduplicatedCount).toBe(0);
    expect(first.assets[0]?.mimeType).toBe('image/png');
    expect(first.assets[0]?.width).toBe(1);
    expect(first.assets[0]?.height).toBe(1);
    expect(first.assets[0]?.sha256).toBe(sha256Hex(pngBytes));
    expect(existsSync(first.assets[0]!.localPath)).toBe(true);

    // Second ingest of identical bytes under a different filename deduplicates cleanly
    const second = await ingestImageSource({
      input: fileB,
      projectId: 'proj-1',
      cacheDir,
      existingAssets: first.assets,
    });
    expect(second.assets).toHaveLength(0);
    expect(second.deduplicatedCount).toBe(1);
    expect(second.reusedAssets).toHaveLength(1);
    expect(second.reusedAssets[0]?.sha256).toBe(first.assets[0]?.sha256);
  });

  it('downloads via loopback test server with redirect checking when allowLoopbackForTest is enabled', async () => {
    const cacheDir = await makeTempDir('fvs-img-http-');
    const pngBytes = createMinimalPngBuffer();

    const srv = http.createServer((req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { Location: '/final.png' });
        res.end();
        return;
      }
      if (req.url === '/final.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(pngBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');

      const res = await ingestImageSource({
        input: `http://127.0.0.1:${addr.port}/start`,
        projectId: 'proj-http',
        cacheDir,
        allowLoopbackForTest: true,
      });
      expect(res.assets).toHaveLength(1);
      expect(res.assets[0]?.sha256).toBe(sha256Hex(pngBytes));
    } finally {
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
        srv.closeAllConnections?.();
      });
    }
  });

  it('handles Google Drive confirm-token interstitial and Google Photos high-res extraction safely', async () => {
    const cacheDir = await makeTempDir('fvs-img-google-');
    const pngBytes = createMinimalPngBuffer();
    const publicLookup = async () => [{ address: '142.250.190.46', family: 4 }];

    // 1. Google Drive file with HTML confirm interstitial -> PNG download
    const driveRes = await ingestImageSource({
      input: 'https://drive.google.com/file/d/1DriveConfirmTestId12345/view?usp=sharing',
      projectId: 'proj-drive',
      cacheDir,
      lookupFn: publicLookup,
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('drive.google.com/uc')) {
          return new Response(
            '<html><body><form><input name="confirm" value="t_confirm_99"><input name="uuid" value="u_42"></form></body></html>',
            { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
          );
        }
        if (url.includes('drive.usercontent.google.com/download') && url.includes('confirm=t_confirm_99')) {
          return new Response(new Uint8Array(pngBytes), {
            status: 200,
            headers: {
              'Content-Type': 'image/png',
              'Content-Disposition': 'attachment; filename="hero_frame.png"',
            },
          });
        }
        return new Response('Unexpected URL', { status: 404 });
      },
    });
    expect(driveRes.assets).toHaveLength(1);
    expect(driveRes.assets[0]?.sourceType).toBe('google_drive');
    expect(driveRes.assets[0]?.fileName).toBe('hero_frame.png');
    expect(driveRes.assets[0]?.sha256).toBe(sha256Hex(pngBytes));

    // 2. Google Photos share link -> redirect -> extract lh3.googleusercontent.com high-res image
    const photosCacheDir = await makeTempDir('fvs-img-photos-');
    const lh3Base =
      'https://lh3.googleusercontent.com/pw/AP1GczM1234567890abcdefghijklmnopqrstuvwxyzABCDEF';
    const photosRes = await ingestImageSource({
      input: 'https://photos.app.goo.gl/TestShare123',
      projectId: 'proj-photos',
      cacheDir: photosCacheDir,
      lookupFn: publicLookup,
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === 'https://photos.app.goo.gl/TestShare123') {
          return new Response(null, {
            status: 302,
            headers: { Location: 'https://photos.google.com/share/AF1QipTestAlbum' },
          });
        }
        if (url === 'https://photos.google.com/share/AF1QipTestAlbum') {
          return new Response(
            `<html><body><img src="${lh3Base}=w600-h400"></body></html>`,
            { status: 200, headers: { 'Content-Type': 'text/html' } },
          );
        }
        if (url === `${lh3Base}=w2048`) {
          return new Response(new Uint8Array(pngBytes), {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        return new Response('Unexpected URL', { status: 404 });
      },
    });
    expect(photosRes.assets).toHaveLength(1);
    expect(photosRes.assets[0]?.sourceType).toBe('google_photos');
    expect(photosRes.assets[0]?.sha256).toBe(sha256Hex(pngBytes));
  });
});

// ============================================================================
// 4. AudioStreamServer Tests (206 Range, Host Header Check, Fast Close)
// ============================================================================

describe('AudioStreamServer (HTTP 206 Range, Host validation, fast close)', () => {
  it('streams HTTP 206 partial content, enforces Host & token checks, and closes immediately with active keep-alive sockets', async () => {
    const dir = await makeTempDir('fvs-audio-');
    const wavPath = path.join(dir, 'sample.wav');
    const payload = Buffer.alloc(128);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = i;
    }
    await writeFile(wavPath, payload);

    const server = new AudioStreamServer();
    const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 2 });

    try {
      const playUrl = await server.getPlayUrl(wavPath);
      const parsed = new URL(playUrl);
      expect(parsed.hostname).toBe('127.0.0.1');

      // 1. Full GET (200)
      const fullRes = await fetch(playUrl);
      expect(fullRes.status).toBe(200);
      expect(fullRes.headers.get('accept-ranges')).toBe('bytes');
      expect(fullRes.headers.get('content-type')).toBe('audio/wav');
      const fullBytes = Buffer.from(await fullRes.arrayBuffer());
      expect(fullBytes.equals(payload)).toBe(true);

      // 2. Partial Range GET (206)
      const rangeRes = await fetch(playUrl, {
        headers: { Range: 'bytes=10-25' },
      });
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get('content-range')).toBe('bytes 10-25/128');
      expect(rangeRes.headers.get('content-length')).toBe('16');
      const sliceBytes = Buffer.from(await rangeRes.arrayBuffer());
      expect(sliceBytes.equals(payload.subarray(10, 26))).toBe(true);

      // 3. Suffix Range GET (206)
      const suffixRes = await fetch(playUrl, {
        headers: { Range: 'bytes=-8' },
      });
      expect(suffixRes.status).toBe(206);
      expect(suffixRes.headers.get('content-range')).toBe('bytes 120-127/128');
      expect(Buffer.from(await suffixRes.arrayBuffer()).equals(payload.subarray(120))).toBe(true);

      // 4. Out-of-bounds Range (416)
      const badRangeRes = await fetch(playUrl, {
        headers: { Range: 'bytes=500-600' },
      });
      expect(badRangeRes.status).toBe(416);

      // 5. Wrong token rejected (403)
      const badTokenUrl = `${parsed.origin}${parsed.pathname}?id=${parsed.searchParams.get('id')}&token=wrong`;
      const badTokenRes = await fetch(badTokenUrl);
      expect(badTokenRes.status).toBe(403);

      // 6. Spoofed Host header rejected (403) — DNS rebinding mitigation
      const hostRejectStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: Number(parsed.port),
            path: `${parsed.pathname}${parsed.search}`,
            method: 'GET',
            headers: { Host: `evil.attacker:${parsed.port}` },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
      expect(hostRejectStatus).toBe(403);

      // 7. Open a keep-alive request and verify close() resolves rapidly via closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: Number(parsed.port),
            path: `${parsed.pathname}${parsed.search}`,
            method: 'HEAD',
            agent: keepAliveAgent,
            headers: {
              Host: `127.0.0.1:${parsed.port}`,
              Connection: 'keep-alive',
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve());
          },
        );
        req.on('error', reject);
        req.end();
      });

      const closeStart = Date.now();
      await server.close();
      const closeDurationMs = Date.now() - closeStart;
      expect(closeDurationMs).toBeLessThan(500);
    } finally {
      keepAliveAgent.destroy();
      await server.close();
    }
  });
});
