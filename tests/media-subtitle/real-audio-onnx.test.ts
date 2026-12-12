import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { getLanguagePack } from '../../src/domain/language-packs/registry.js';
import {
  alignAudioAndScript,
  disposeCachedSessions,
} from '../../src/infrastructure/subtitle/align-pipeline.js';
import { DEFAULT_ALIGNMENT_SETTINGS, DEFAULT_PRONUNCIATION_DICT } from '../../src/shared/types.js';

const execFileAsync = promisify(execFile);

async function resolveVerifiedLocalModelsDir(): Promise<string | null> {
  const candidates = [
    process.env['STUDIO_MODELS_DIR']?.trim(),
    process.env['STUDIO_E2E_ROOT']
      ? path.join(process.env['STUDIO_E2E_ROOT'].trim(), 'Toolkit_Burmese_Subtitle', 'models')
      : undefined,
    path.join(
      process.env['APPDATA'] ?? path.join(os.homedir(), 'AppData', 'Roaming'),
      'BurmaSub Studio',
      'models',
    ),
    path.join(os.homedir(), 'Library', 'Application Support', 'BurmaSub Studio', 'models'),
  ].filter((x): x is string => Boolean(x));

  for (const dir of candidates) {
    try {
      await fs.access(path.join(dir, 'mms-fa', 'model_int8.onnx'));
      await fs.access(path.join(dir, 'mms-fa', 'vocab.json'));
      let hasVad = false;
      for (const vadRel of [
        path.join('silero-vad', 'model.onnx'),
        path.join('silero-vad', 'silero_vad.onnx'),
      ]) {
        try {
          await fs.access(path.join(dir, vadRel));
          hasVad = true;
          break;
        } catch {
          // try next
        }
      }
      if (hasVad) return dir;
    } catch {
      // try next
    }
  }
  return null;
}

const runRealOnnx = Boolean(
  process.env['STUDIO_E2E_ROOT']?.trim() || process.env['STUDIO_MODELS_DIR']?.trim(),
);

describe.skipIf(!runRealOnnx)('Real ONNX Forced Alignment E2E (Meta MMS-FA INT8 + Silero VAD v5)', () => {
  it('runs real Meta MMS-FA INT8 + Silero VAD v5 alignment and clip-offset anchored alignment', async () => {
    const modelsDir = await resolveVerifiedLocalModelsDir();
    if (!modelsDir) {
      throw new Error('Verified local ONNX models not found for real ONNX E2E test');
    }

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'flow-vids-onnx-e2e-'));
    try {
      const sampleWav = path.join(tempDir, 'speech_probe.wav');
      // Synthesize a 4.0s speech-band modulated audio probe via real FFmpeg
      await execFileAsync('ffmpeg', [
        '-y',
        '-loglevel',
        'error',
        '-nostats',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=220:sample_rate=16000:duration=1.6,volume=0.5',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=16000:cl=mono:d=0.6',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=310:sample_rate=16000:duration=1.8,volume=0.5',
        '-filter_complex',
        '[0:a][1:a][2:a]concat=n=3:v=0:a=1[aout]',
        '-map',
        '[aout]',
        '-ac',
        '1',
        '-ar',
        '16000',
        sampleWav,
      ]);

      const scriptLines = [
        'မင်္ဂလာပါ ခင်ဗျာ။',
        'ဒီနေ့မှာတော့ ထုတ်ကုန်အသစ်လေးကို မိတ်ဆက်ပေးချင်ပါတယ်။',
      ];
      const pack = getLanguagePack('my');

      // 1. Full-audio standalone alignment (Page 2 path)
      const reservedCores = Math.max(2, Math.min(12, Math.floor(os.cpus().length / 2)));
      const fullRes = await alignAudioAndScript({
        audioPath: sampleWav,
        scriptLines,
        languagePack: pack,
        settings: {
          ...DEFAULT_ALIGNMENT_SETTINGS,
          computeDevice: 'cpu',
          reservedCpuCores: reservedCores,
        },
        pronunciationDict: DEFAULT_PRONUNCIATION_DICT,
        modelsDir,
      });

      expect(fullRes.durationMs).toBeGreaterThan(3500);
      expect(fullRes.cues.length).toBe(2);
      expect(fullRes.executionProvider).toBe('cpu');
      for (const cue of fullRes.cues) {
        expect(cue.startMs).toBeGreaterThanOrEqual(0);
        expect(cue.endMs).toBeGreaterThan(cue.startMs);
      }
      expect(fullRes.cues[1]!.startMs).toBeGreaterThanOrEqual(fullRes.cues[0]!.endMs);

      // 2. Clip-offset anchored alignment (Page 1 concatenated multi-clip path)
      const anchoredRes = await alignAudioAndScript({
        audioPath: sampleWav,
        scriptLines,
        languagePack: pack,
        settings: {
          ...DEFAULT_ALIGNMENT_SETTINGS,
          computeDevice: 'cpu',
          reservedCpuCores: reservedCores,
        },
        pronunciationDict: DEFAULT_PRONUNCIATION_DICT,
        modelsDir,
        clipAnchors: [
          {
            startMs: 0,
            endMs: 1800,
            text: scriptLines[0]!,
            lines: [scriptLines[0]!],
            segmentIndex: 0,
          },
          {
            startMs: 1800,
            endMs: 4000,
            text: scriptLines[1]!,
            lines: [scriptLines[1]!],
            segmentIndex: 1,
          },
        ],
      });

      expect(anchoredRes.cues.length).toBe(2);
      expect(anchoredRes.cues[0]!.endMs).toBeLessThanOrEqual(2200);
      expect(anchoredRes.cues[1]!.startMs).toBeGreaterThanOrEqual(1500);

      await disposeCachedSessions();
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 120_000);
});
