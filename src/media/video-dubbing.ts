import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { SubtitleSegment } from '../core/types.js';
import { synthesizeChineseUtterance, VIETNAMESE_FEMALE_VOICE } from './chinese-tts.js';

const execFileAsync = promisify(execFile);

/** Builds a Vietnamese narration track, timed to the translated subtitle cues. */
export async function buildVietnameseVoiceoverTrack(options: {
  segments: SubtitleSegment[];
  durationSec: number;
  outPath: string;
  tmpDir: string;
}): Promise<string | undefined> {
  const cues = options.segments
    .map((segment) => ({
      text: segment.vi.trim(),
      startSec: Math.max(0, segment.startSec),
      endSec: Math.min(options.durationSec, segment.endSec),
    }))
    .filter((cue) => cue.text && cue.endSec - cue.startSec >= 0.35);

  if (cues.length === 0) return undefined;
  fs.mkdirSync(options.tmpDir, { recursive: true });
  fs.mkdirSync(path.dirname(options.outPath), { recursive: true });

  const clips = cues.map((_, index) => path.join(options.tmpDir, `vi-voice-${index}.wav`));
  try {
    const synthesized = new Array<{ durationSec: number }>(cues.length);
    const concurrency = 5;
    for (let start = 0; start < cues.length; start += concurrency) {
      const batch = cues.slice(start, start + concurrency);
      const results = await Promise.all(
        batch.map((cue, offset) => {
          const index = start + offset;
          return synthesizeChineseUtterance({
            text: cue.text,
            voice: VIETNAMESE_FEMALE_VOICE,
            rate: '+0%',
            outWavPath: clips[index],
            tmpDir: options.tmpDir,
          });
        }),
      );
      results.forEach((result, offset) => {
        synthesized[start + offset] = result;
      });
    }

    const ffmpegArgs = ['-y'];
    for (const clip of clips) ffmpegArgs.push('-i', clip);
    const filters = cues.map((cue, index) => {
      const slotSec = Math.max(0.35, cue.endSec - cue.startSec);
      const tempo = Math.max(1, Math.min(2, synthesized[index].durationSec / slotSec));
      const delayMs = Math.max(0, Math.round(cue.startSec * 1000));
      return `[${index}:a]atempo=${tempo.toFixed(3)},atrim=duration=${slotSec.toFixed(3)},adelay=${delayMs}|${delayMs},volume=1.25[vox${index}]`;
    });
    const voiceRefs = cues.map((_, index) => `[vox${index}]`).join('');
    filters.push(
      `${voiceRefs}amix=inputs=${cues.length}:duration=longest:normalize=0,apad,atrim=duration=${options.durationSec.toFixed(3)},alimiter=limit=0.95[aout]`,
    );
    ffmpegArgs.push(
      '-filter_complex',
      filters.join(';'),
      '-map',
      '[aout]',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-c:a',
      'pcm_s16le',
      options.outPath,
    );
    await execFileAsync('ffmpeg', ffmpegArgs, {
      shell: false,
      timeout: 180_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return options.outPath;
  } finally {
    for (const clip of clips) {
      if (fs.existsSync(clip)) fs.rmSync(clip, { force: true });
    }
  }
}
