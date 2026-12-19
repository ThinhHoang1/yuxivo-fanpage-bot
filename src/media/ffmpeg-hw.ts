import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type H264EncoderBackend = 'h264_nvenc' | 'h264_mf' | 'libx264';

let cachedBackend: H264EncoderBackend | null = null;
let probePromise: Promise<H264EncoderBackend> | null = null;

async function testEncoder(codecArgs: string[]): Promise<boolean> {
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=256x256:r=30:d=0.1',
        ...codecArgs,
        '-f',
        'null',
        '-',
      ],
      { shell: false, timeout: 8_000 },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Probes available hardware H.264 GPU encoders once per process:
 *   1. `h264_nvenc` (NVIDIA RTX/GTX NVENC)
 *   2. `h264_mf` (Windows Media Foundation hardware GPU encoder — works on RTX 3060 / Intel Iris Xe)
 *   3. `libx264` (portable CPU fallback)
 */
export async function detectBestH264Backend(): Promise<H264EncoderBackend> {
  if (process.env.FANPAGE_FORCE_CPU_ENCODE === 'true') return 'libx264';
  if (cachedBackend) return cachedBackend;
  if (probePromise) return probePromise;

  probePromise = (async (): Promise<H264EncoderBackend> => {
    if (
      await testEncoder([
        '-c:v',
        'h264_nvenc',
        '-preset',
        'p4',
        '-rc',
        'vbr',
        '-cq',
        '21',
        '-b:v',
        '0',
        '-pix_fmt',
        'yuv420p',
      ])
    ) {
      cachedBackend = 'h264_nvenc';
      return cachedBackend;
    }

    if (
      await testEncoder([
        '-c:v',
        'h264_mf',
        '-rate_control',
        'quality',
        '-quality',
        '82',
        '-b:v',
        '4500k',
        '-pix_fmt',
        'yuv420p',
      ])
    ) {
      cachedBackend = 'h264_mf';
      return cachedBackend;
    }

    cachedBackend = 'libx264';
    return cachedBackend;
  })();

  return probePromise;
}

/**
 * Returns Facebook/TikTok-compatible H.264 encoding flags
 * automatically accelerated by the host GPU when available.
 */
export async function getBestH264EncoderArgs(options: { crf?: number; bitrateK?: number } = {}): Promise<{
  backend: H264EncoderBackend;
  args: string[];
}> {
  const backend = await detectBestH264Backend();
  const crf = options.crf ?? 21;
  const bitrateK = options.bitrateK ?? 4500;

  if (backend === 'h264_nvenc') {
    return {
      backend,
      args: [
        '-c:v',
        'h264_nvenc',
        '-preset',
        'p4',
        '-rc',
        'vbr',
        '-cq',
        String(crf),
        '-b:v',
        '0',
        '-profile:v',
        'main',
        '-pix_fmt',
        'yuv420p',
      ],
    };
  }

  if (backend === 'h264_mf') {
    return {
      backend,
      args: [
        '-c:v',
        'h264_mf',
        '-rate_control',
        'quality',
        '-quality',
        '82',
        '-b:v',
        `${bitrateK}k`,
        '-pix_fmt',
        'yuv420p',
      ],
    };
  }

  return {
    backend: 'libx264',
    args: [
      '-c:v',
      'libx264',
      '-profile:v',
      'main',
      '-level:v',
      '4.1',
      '-preset',
      'veryfast',
      '-crf',
      String(crf),
      '-pix_fmt',
      'yuv420p',
    ],
  };
}
