// The upstream tag is shared. The payloads have different versions on each CPU.
// Verify the raw Mach-O bytes against these pins before making them executable.
const release = 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1';
const pins = {
  'darwin-arm64': {
    ffmpeg: [45568216, 'a90e3db6a3fd35f6074b013f948b1aa45b31c6375489d39e572bea3f18336584'],
    ffprobe: [45528808, 'bb2db6f5d8cef919da12fbf592119a987202a8c060a886f3cab091f9cab90b64'],
  },
  'darwin-x64': {
    ffmpeg: [78862176, 'ebdddc936f61e14049a2d4b549a412b8a40deeff6540e58a9f2a2da9e6b18894'],
    ffprobe: [78780408, 'fa3add0ce901f7241abe0dfc0155d958fc834aca3f8ce61f87cc712ae669c1e0'],
  },
} as const;

export function macFfmpegAssets(platform: string) {
  if (platform !== 'darwin-arm64' && platform !== 'darwin-x64') return null;
  return (['ffmpeg', 'ffprobe'] as const).map(name => {
    const [bytes, sha256] = pins[platform][name];
    return { name, bytes: Number(bytes), sha256: String(sha256), url: `${release}/${name}-${platform}` };
  });
}

export const macDownloadUrls = Object.keys(pins).flatMap(platform =>
  macFfmpegAssets(platform)!.map(asset => asset.url),
);
