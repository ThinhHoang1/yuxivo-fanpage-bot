import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BotConfig } from '../config/env.js';
import { escapeFfmpegFilterPath } from '../core/security.js';
import type { SubtitleSegment } from '../core/types.js';
import { renderYuxivoReelFramePng } from './reel-frame-renderer.js';
import { REEL_FRAME_LAYOUT, REEL_VIDEO_WIDTH } from './reel-frame-layout.js';
import { writeAssFile } from './subtitle-ass.js';
import { probeVideo, type VideoProbeInfo } from './video-downloader.js';

const execFileAsync = promisify(execFile);

export interface EditReelOptions {
  inputVideoPath: string;
  outputVideoPath: string;
  segments: SubtitleSegment[];
  hookTitleVi: string;
  startSec?: number;
  maxDurationSec?: number;
  normalizeAudio?: boolean;
  voiceoverPath?: string;
  tmpDir: string;
}

export interface EditReelResult {
  outputVideoPath: string;
  assPath: string;
  durationSec: number;
  layoutMode: 'vertical-fit' | 'landscape-blur-bg';
}

/**
 * Builds the FFmpeg filter_complex graph for converting any Chinese source video
 * into a 1080x1920 (9:16) Facebook Reel with Yuxivo's transparent Studio Frame PNG
 * and burned-in 3-line bilingual ASS subtitles aligned cleanly inside the subtitle card.
 */
export function buildReelFilterComplex(params: {
  isLandscape: boolean;
  assPath: string;
  framePngPath?: string;
}): { filterComplex: string; hasFrameInput: boolean } {
  const escapedAss = escapeFfmpegFilterPath(params.assPath);
  const hasFrame = Boolean(params.framePngPath && fs.existsSync(params.framePngPath));
  const { videoTop, videoHeight } = REEL_FRAME_LAYOUT['vertical-framed'];

  // Cleanly trim outer channel-watermark margins (top 7% + left/right 3.5%) while anchoring 100%
  // to the bottom edge so burnt-in Chinese subtitles remain completely intact and aspect ratio stays exact!
  const baseChain = params.isLandscape
    ? [
        '[0:v]split=2[bg][fg]',
        '[bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=36:4,eq=brightness=-0.14:saturation=0.78[bgblur]',
        '[fg]crop=iw*0.93:ih*0.93:iw*0.035:ih*0.07,scale=1020:574:force_original_aspect_ratio=increase,crop=1020:574,unsharp=5:5:0.45:5:5:0.0[fgscaled]',
        '[bgblur][fgscaled]overlay=30:470[composed]',
      ].join(';')
    : [
        '[0:v]split=2[bg][fg]',
        '[bg]scale=540:960:force_original_aspect_ratio=increase,crop=540:960,boxblur=20:3,eq=brightness=-0.12:saturation=0.74,scale=1080:1920,setsar=1[bgblur]',
        `[fg]scale=${REEL_VIDEO_WIDTH}:${videoHeight}:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1[fgscaled]`,
        `[bgblur][fgscaled]overlay=x=(main_w-overlay_w)/2:y=${videoTop}+(${videoHeight}-overlay_h)/2[composed]`,
      ].join(';');

  if (hasFrame) {
    return {
      filterComplex: `${baseChain};[composed][1:v]overlay=0:0[framed];[framed]ass='${escapedAss}'[vout]`,
      hasFrameInput: true,
    };
  }

  return {
    filterComplex: `${baseChain};[composed]ass='${escapedAss}'[vout]`,
    hasFrameInput: false,
  };
}

export class ReelsStudio {
  constructor(private readonly config: BotConfig) {}

  /**
   * Edits a source Chinese video into a ready-to-upload 1080x1920 30fps H.264/AAC Facebook Reel.
   */
  async editChineseVideoToReel(options: EditReelOptions): Promise<EditReelResult> {
    const probe: VideoProbeInfo = await probeVideo(options.inputVideoPath);
    const startSec = Math.max(0, options.startSec ?? 0);
    const remaining = Math.max(1, probe.durationSec - startSec);
    const targetDuration = Math.min(remaining, options.maxDurationSec ?? 360);
    const isLandscape = probe.width > probe.height * 1.05;
    const frameLayout = isLandscape ? 'landscape-framed' : 'vertical-framed';

    fs.mkdirSync(options.tmpDir, { recursive: true });
    fs.mkdirSync(path.dirname(options.outputVideoPath), { recursive: true });

    // Render crisp Yuxivo transparent Studio Frame PNG (Hook Banner + Mascot + Rounded Subtitle Card)
    const framePngPath = path.join(options.tmpDir, `yuxivo_frame_${Date.now()}.png`);
    await renderYuxivoReelFramePng(this.config, {
      layoutMode: frameLayout,
      hookTitleVi: options.hookTitleVi,
      outPath: framePngPath,
    });

    const assPath = path.join(options.tmpDir, `subs_${Date.now()}.ass`);
    writeAssFile(assPath, {
      segments: options.segments,
      durationSec: targetDuration,
      // Hook Banner is rendered cleanly in the transparent Studio Frame PNG (no duplicate ASS banner!)
      hookTitleVi: '',
      brandLabel: '',
      frameLayout,
    });

    const { filterComplex, hasFrameInput } = buildReelFilterComplex({
      isLandscape,
      assPath,
      framePngPath,
    });

    const args: string[] = ['-y'];
    if (startSec > 0) args.push('-ss', String(startSec));
    args.push('-i', options.inputVideoPath);
    if (hasFrameInput) {
      args.push('-i', framePngPath);
    }

    if (!probe.hasAudio) {
      args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
    }
    if (options.voiceoverPath) args.push('-i', options.voiceoverPath);

    args.push(
      '-t',
      String(targetDuration),
      '-filter_complex',
      filterComplex,
      '-map',
      '[vout]',
    );

    if (options.voiceoverPath) {
      const voiceInputIdx = 1 + (hasFrameInput ? 1 : 0) + (probe.hasAudio ? 0 : 1);
      const originalInputIdx = probe.hasAudio ? 0 : hasFrameInput ? 2 : 1;
      args.push(
        '-filter_complex',
        `[${originalInputIdx}:a:0]volume=0.22[bed];[${voiceInputIdx}:a:0]volume=1.0[vox];[bed][vox]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[aout]`,
        '-map',
        '[aout]',
      );
    } else if (probe.hasAudio) {
      args.push('-map', '0:a:0');
      if (options.normalizeAudio !== false) {
        // dynaudnorm normalizes speech cleanly across quiet/loud passages and never produces NaN on silence
        args.push('-af', 'dynaudnorm=f=150:g=15:p=0.9:m=10:s=12');
      }
    } else {
      const audioInputIdx = hasFrameInput ? '2' : '1';
      args.push('-map', `${audioInputIdx}:a:0`);
    }

    args.push(
      '-r',
      '30',
      '-c:v',
      'libx264',
      '-profile:v',
      'main',
      '-level',
      '4.1',
      '-preset',
      'medium',
      '-crf',
      '22',
      '-maxrate',
      '2400k',
      '-bufsize',
      '4800k',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-ar',
      '44100',
      '-movflags',
      '+faststart',
      '-shortest',
      options.outputVideoPath,
    );

    await execFileAsync('ffmpeg', args, {
      shell: false,
      timeout: 600_000,
      maxBuffer: 10 * 1024 * 1024,
    });

    return {
      outputVideoPath: options.outputVideoPath,
      assPath,
      durationSec: Math.round(targetDuration * 10) / 10,
      layoutMode: isLandscape ? 'landscape-blur-bg' : 'vertical-fit',
    };
  }

  /**
   * Builds a smooth 9:16 Vocab Motion Reel from Playwright-rendered PNG slide frames
   * with crossfade transitions and a valid AAC audio stream for Meta Reels compatibility.
   */
  async buildVocabMotionReel(params: {
    slidePaths: string[];
    outputVideoPath: string;
    secondsPerSlide?: number;
  }): Promise<{ outputVideoPath: string; durationSec: number }> {
    const { slidePaths, outputVideoPath, secondsPerSlide = 4.5 } = params;
    if (slidePaths.length === 0) {
      throw new Error('Cần ít nhất 1 slide để dựng Vocab Motion Reel.');
    }

    fs.mkdirSync(path.dirname(outputVideoPath), { recursive: true });
    const fadeSec = 0.5;
    const args: string[] = ['-y'];

    for (const slide of slidePaths) {
      args.push('-loop', '1', '-t', String(secondsPerSlide), '-i', slide);
    }

    // Add gentle ambient sine-free silent stereo track so Facebook Reels accepts the MP4
    const totalDuration =
      slidePaths.length === 1
        ? secondsPerSlide
        : slidePaths.length * secondsPerSlide - (slidePaths.length - 1) * fadeSec;

    args.push(
      '-f',
      'lavfi',
      '-t',
      String(totalDuration),
      '-i',
      'anullsrc=channel_layout=stereo:sample_rate=44100',
    );

    const filterParts: string[] = [];
    for (let i = 0; i < slidePaths.length; i++) {
      filterParts.push(
        `[${i}:v]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[s${i}]`,
      );
    }

    let lastLabel = 's0';
    for (let i = 1; i < slidePaths.length; i++) {
      const offset = Math.max(0.1, i * (secondsPerSlide - fadeSec));
      const nextLabel = i === slidePaths.length - 1 ? 'vout' : `xf${i}`;
      filterParts.push(
        `[${lastLabel}][s${i}]xfade=transition=slideleft:duration=${fadeSec}:offset=${offset.toFixed(2)}[${nextLabel}]`,
      );
      lastLabel = nextLabel;
    }

    if (slidePaths.length === 1) {
      filterParts.push('[s0]copy[vout]');
    }

    const audioIdx = slidePaths.length;
    args.push(
      '-filter_complex',
      filterParts.join(';'),
      '-map',
      '[vout]',
      '-map',
      `${audioIdx}:a:0`,
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '22',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      '-shortest',
      outputVideoPath,
    );

    await execFileAsync('ffmpeg', args, {
      shell: false,
      timeout: 180_000,
      maxBuffer: 10 * 1024 * 1024,
    });

    return {
      outputVideoPath,
      durationSec: Math.round(totalDuration * 10) / 10,
    };
  }
}
