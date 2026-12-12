import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const extSrcDir = path.join(rootDir, 'extension');
const extOutDir = path.join(rootDir, 'extension-build');

await fs.rm(extOutDir, { recursive: true, force: true });
await fs.mkdir(extOutDir, { recursive: true });

// 1. Compile static MAIN-world page workers (`extension/workers/*.ts` -> `extension-build/workers/*.js`)
const workersSrcDir = path.join(extSrcDir, 'workers');
const workersOutDir = path.join(extOutDir, 'workers');
const builtWorkerFiles = [];
let compiledWorkers = 0;
try {
  const entries = await fs.readdir(workersSrcDir, { withFileTypes: true });
  await fs.mkdir(workersOutDir, { recursive: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name.endsWith('.d.ts')) {
      continue;
    }
    const baseName = entry.name.slice(0, -'.ts'.length);
    const outFile = path.join(workersOutDir, `${baseName}.js`);
    await esbuild.build({
      entryPoints: [path.join(workersSrcDir, entry.name)],
      outfile: outFile,
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: 'chrome120',
      sourcemap: false,
    });
    builtWorkerFiles.push(outFile);
    compiledWorkers += 1;
  }
} catch (err) {
  if (!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) {
    throw err;
  }
}

// 2. Copy manifest (with optional STUDIO_EXTENSION_PUBLIC_KEY override) & optional icon
function computeExtensionIdFromManifestKey(base64Key) {
  if (typeof base64Key !== 'string' || !base64Key.trim()) return null;
  try {
    const der = Buffer.from(base64Key.trim(), 'base64');
    if (der.length < 32) return null;
    const digest = crypto.createHash('sha256').update(der).digest();
    let id = '';
    for (let i = 0; i < 16; i++) {
      const byte = digest[i];
      id += String.fromCharCode(97 + ((byte >>> 4) & 0x0f));
      id += String.fromCharCode(97 + (byte & 0x0f));
    }
    return /^[a-p]{32}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

const manifestPath = path.join(extOutDir, 'manifest.json');
const manifestJson = JSON.parse(await fs.readFile(path.join(extSrcDir, 'manifest.json'), 'utf8'));
const overridePublicKey = process.env['STUDIO_EXTENSION_PUBLIC_KEY']?.trim();
if (overridePublicKey) {
  manifestJson.key = overridePublicKey;
}
await fs.writeFile(manifestPath, `${JSON.stringify(manifestJson, null, 2)}\n`, 'utf8');
const extensionVersion = typeof manifestJson.version === 'string' ? manifestJson.version : '1.0.0';
const extensionId = computeExtensionIdFromManifestKey(manifestJson.key);

const iconSrc = path.join(rootDir, 'build', 'icon.png');
try {
  await fs.copyFile(iconSrc, path.join(extOutDir, 'icon.png'));
} catch {
  // Optional icon copy if build/icon.png is absent during bare test runs.
}

// 3. Compute deterministic 12-char SHA-256 buildHash across manifest, workers, and extension TS sources
const hasher = crypto.createHash('sha256');
hasher.update(await fs.readFile(manifestPath));
for (const workerFile of builtWorkerFiles) {
  hasher.update(path.basename(workerFile));
  hasher.update(await fs.readFile(workerFile));
}
const extEntries = (await fs.readdir(extSrcDir, { withFileTypes: true }))
  .filter((e) => e.isFile() && e.name.endsWith('.ts') && !e.name.endsWith('.d.ts'))
  .sort((a, b) => a.name.localeCompare(b.name));
for (const entry of extEntries) {
  hasher.update(entry.name);
  hasher.update(await fs.readFile(path.join(extSrcDir, entry.name)));
}
const buildHash = hasher.digest('hex').slice(0, 12);

// 4. Bundle service worker with injected __FVS_EXT_BUILD_HASH__
await esbuild.build({
  entryPoints: [path.join(extSrcDir, 'worker.ts')],
  outfile: path.join(extOutDir, 'worker.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome120',
  sourcemap: true,
  define: {
    __FVS_EXT_BUILD_HASH__: JSON.stringify(buildHash),
  },
});

// 5. Write build-meta.json for desktop extension sync & hot-reload comparator
await fs.writeFile(
  path.join(extOutDir, 'build-meta.json'),
  JSON.stringify(
    {
      version: extensionVersion,
      buildHash,
      ...(extensionId ? { extensionId } : {}),
      builtAt: new Date().toISOString(),
    },
    null,
    2,
  ),
  'utf8',
);

console.log(
  `Built MV3 extension v${extensionVersion} (${buildHash}${extensionId ? `, id=${extensionId}` : ''}) -> extension-build/ (tab workers: ${compiledWorkers})`,
);
