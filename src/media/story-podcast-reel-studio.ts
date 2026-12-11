import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium, type Browser } from 'playwright-core';
import type { BotConfig } from '../config/env.js';
import { escapeHtml } from '../core/security.js';
import {
  BackgroundVideoSource,
  type BgVideoCategory,
} from './background-video-source.js';
import { detectChromiumExecutable } from './card-renderer.js';
import {
  CHINESE_FEMALE_VOICE,
  CHINESE_MALE_VOICE,
  synthesizeTimedListeningTrack,
  type TimedSpeechSegment,
} from './chinese-tts.js';
import { probeVideo } from './video-downloader.js';

const execFileAsync = promisify(execFile);

export type StoryNarrator = 'female' | 'male';

export interface StoryBeatLine {
  zh: string;
  pinyin: string;
  vi: string;
  /** Highlights twist / emotional punchline lines in warm gold */
  highlight?: boolean;
}

export interface StoryPodcastScript {
  hskLevel: number;
  genreLabelVi: string;
  narrator: StoryNarrator;
  bgCategory: BgVideoCategory;
  titleVi: string;
  hookBannerVi: string;
  lines: StoryBeatLine[];
  caption: string;
  firstComment: string;
}

export interface RenderStoryPodcastResult {
  outputVideoPath: string;
  durationSec: number;
  lineCount: number;
  bgCategory: BgVideoCategory;
  bgSource: string;
  narrator: StoryNarrator;
  timings: TimedSpeechSegment[];
}

function buildTopHookOverlayHtml(params: {
  genreBadge: string;
  hookBannerVi: string;
  narratorBadge: string;
}): string {
  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1080px;
    height: 1920px;
    background: transparent;
    font-family: "Be Vietnam Pro", "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
    overflow: hidden;
    -webkit-font-smoothing: antialiased;
  }
  .top-grad {
    position: absolute;
    top: 0; left: 0; right: 0;
    height: 460px;
    background: linear-gradient(180deg, rgba(8, 12, 22, 0.82) 0%, rgba(8, 12, 22, 0.45) 62%, rgba(8, 12, 22, 0) 100%);
  }
  .bottom-grad {
    position: absolute;
    bottom: 0; left: 0; right: 0;
    height: 360px;
    background: linear-gradient(0deg, rgba(8, 12, 22, 0.72) 0%, rgba(8, 12, 22, 0) 100%);
  }
  .header-box {
    position: absolute;
    top: 128px;
    left: 52px;
    right: 52px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 14px;
    text-align: center;
  }
  .badge-row {
    display: inline-flex;
    align-items: center;
    gap: 12px;
  }
  .genre-pill {
    padding: 9px 22px;
    border-radius: 999px;
    background: linear-gradient(135deg, #10B981 0%, #059669 100%);
    color: #FFFFFF;
    font-size: 25px;
    font-weight: 800;
    letter-spacing: 0.4px;
    box-shadow: 0 8px 20px rgba(0, 0, 0, 0.32);
  }
  .narrator-pill {
    padding: 9px 20px;
    border-radius: 999px;
    background: rgba(15, 23, 42, 0.78);
    border: 1.5px solid rgba(255, 255, 255, 0.28);
    color: #FDE68A;
    font-size: 24px;
    font-weight: 700;
  }
  .hook-title {
    max-width: 940px;
    padding: 16px 28px;
    border-radius: 22px;
    background: rgba(15, 23, 42, 0.74);
    border: 2px solid rgba(253, 224, 71, 0.45);
    color: #FFFFFF;
    font-size: 38px;
    font-weight: 800;
    line-height: 1.3;
    text-shadow: 0 3px 10px rgba(0, 0, 0, 0.45);
    box-shadow: 0 12px 28px rgba(0, 0, 0, 0.32);
  }
  .brand-footer {
    position: absolute;
    bottom: 248px;
    left: 0;
    right: 0;
    text-align: center;
    color: rgba(255, 255, 255, 0.85);
    font-size: 25px;
    font-weight: 700;
    text-shadow: 0 2px 8px rgba(0, 0, 0, 0.7);
  }
</style>
</head>
<body>
  <div class="top-grad"></div>
  <div class="bottom-grad"></div>
  <div class="header-box">
    <div class="badge-row">
      <div class="genre-pill">${escapeHtml(params.genreBadge)}</div>
      <div class="narrator-pill">${escapeHtml(params.narratorBadge)}</div>
    </div>
    <div class="hook-title">${escapeHtml(params.hookBannerVi)}</div>
  </div>
  <div class="brand-footer">🐼 Học Tiếng Trung cùng Yuxivo • Nghe truyện luyện phản xạ</div>
</body>
</html>`;
}

function buildStorySubtitleCardHtml(params: {
  line: StoryBeatLine;
  index: number;
  total: number;
  narrator: StoryNarrator;
}): string {
  const { line } = params;
  const zhLen = [...line.zh].length;
  const zhFont = zhLen <= 8 ? 64 : zhLen <= 13 ? 54 : 46;
  const pct = Math.round(((params.index + 1) / Math.max(1, params.total)) * 100);
  const zhColor = line.highlight ? '#FDE047' : '#FFFFFF';
  const accentBorder = line.highlight
    ? 'rgba(253, 224, 71, 0.65)'
    : 'rgba(255, 255, 255, 0.24)';

  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1080px;
    height: 490px;
    background: transparent;
    font-family: "Be Vietnam Pro", "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
    overflow: hidden;
    -webkit-font-smoothing: antialiased;
  }
  .stage {
    width: 1080px;
    height: 490px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px 64px;
  }
  .card {
    width: 100%;
    max-width: 920px;
    background: rgba(12, 18, 30, 0.80);
    border: 2.5px solid ${accentBorder};
    border-radius: 32px;
    padding: 32px 42px 26px;
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 14px;
    box-shadow: 0 20px 44px rgba(0, 0, 0, 0.42);
  }
  .zh-line {
    font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif;
    font-size: ${zhFont}px;
    font-weight: 900;
    color: ${zhColor};
    line-height: 1.24;
    letter-spacing: 1.5px;
    text-shadow: 0 4px 12px rgba(0, 0, 0, 0.55);
  }
  .pinyin-line {
    font-size: 33px;
    font-weight: 600;
    color: #6EE7B7;
    line-height: 1.3;
    letter-spacing: 0.3px;
  }
  .vi-line {
    font-size: 39px;
    font-weight: 700;
    color: #F8FAFC;
    line-height: 1.32;
    max-width: 840px;
  }
  .meta-bar {
    margin-top: 8px;
    width: 100%;
    display: flex;
    align-items: center;
    gap: 16px;
  }
  .track {
    flex: 1;
    height: 7px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.16);
    overflow: hidden;
  }
  .fill {
    width: ${pct}%;
    height: 100%;
    border-radius: 999px;
    background: linear-gradient(90deg, #34D399 0%, #FDE047 100%);
  }
  .counter {
    font-size: 22px;
    font-weight: 700;
    color: rgba(255, 255, 255, 0.72);
    font-variant-numeric: tabular-nums;
  }
</style>
</head>
<body>
  <div class="stage">
    <div class="card">
      <div class="zh-line">${escapeHtml(line.zh)}</div>
      <div class="pinyin-line">${escapeHtml(line.pinyin)}</div>
      <div class="vi-line">${escapeHtml(line.vi)}</div>
      <div class="meta-bar">
        <div class="track"><div class="fill"></div></div>
        <div class="counter">${params.narrator === 'male' ? '🎙️ Nam' : '🎙️ Nữ'} ${String(params.index + 1).padStart(2, '0')}/${String(params.total).padStart(2, '0')}</div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

/**
 * Renders a 55–85s viral "Chinese Storytime Podcast + Satisfying Mukbang/ASMR/Gameplay Background"
 * Facebook Reel (1080x1920, 30fps, H.264/AAC) with 0ms-drift 3-tier Hanzi/Pinyin/Vietnamese glass cards
 * and expressive male/female native Mandarin storytelling voice.
 */
export class StoryPodcastReelStudio {
  private readonly bgSource: BackgroundVideoSource;
  private browser: Browser | null = null;

  constructor(private readonly config: BotConfig, bgSource?: BackgroundVideoSource) {
    this.bgSource = bgSource ?? new BackgroundVideoSource(config);
  }

  private async getBrowser(): Promise<Browser> {
    if (this.browser && this.browser.isConnected()) return this.browser;
    const executablePath = detectChromiumExecutable(this.config.chromePath);
    this.browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
    });
    return this.browser;
  }

  async close(): Promise<void> {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
    }
  }

  private async renderPng(
    html: string,
    outPath: string,
    width: number,
    height: number,
  ): Promise<void> {
    const browser = await this.getBrowser();
    const page = await browser.newPage({
      viewport: { width, height },
      deviceScaleFactor: 1,
    });
    try {
      await page.setContent(html, { waitUntil: 'load' });
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      await page.screenshot({ path: outPath, type: 'png', omitBackground: true });
    } finally {
      await page.close();
    }
  }

  private resolveStoryBgmPath(): string | undefined {
    const p = path.join(this.config.paths.appRoot, 'assets', 'audio', 'bgm-lofi-piano.mp3');
    return fs.existsSync(p) ? p : undefined;
  }

  async renderReel(params: {
    script: StoryPodcastScript;
    outputVideoPath: string;
    tmpDir: string;
  }): Promise<RenderStoryPodcastResult> {
    const lines = params.script.lines.slice(0, 32);
    if (lines.length < 4) {
      throw new Error('StoryPodcastReel cần ít nhất 4 câu truyện.');
    }

    const workDir = path.join(
      params.tmpDir,
      `story_podcast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    );
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(path.dirname(params.outputVideoPath), { recursive: true });

    const voice =
      params.script.narrator === 'male' ? CHINESE_MALE_VOICE : CHINESE_FEMALE_VOICE;
    const rate = params.script.hskLevel <= 1 ? '-7%' : '-3%';

    try {
      // 1. Synthesize full Chinese story sentence-by-sentence -> exact 0ms drift timestamps
      const narrationWav = path.join(workDir, 'story_narration.wav');
      const speech = await synthesizeTimedListeningTrack({
        phrasesZh: lines.map((l) => l.zh),
        outWavPath: narrationWav,
        tmpDir: workDir,
        voice,
        rate,
        leadInSec: 0.25,
        pauseBetweenSec: 0.22,
        tailOutSec: 0.75,
      });

      // 2. Resolve visually captivating Mukbang / ASMR / Gameplay background video
      const bg = await this.bgSource.resolveBackground({
        category: params.script.bgCategory,
        neededDurationSec: speech.totalDurationSec,
        tmpDir: workDir,
      });
      const bgProbe = await probeVideo(bg.filePath);

      // 3. Mix audio: clear native storyteller + soft emotional piano BGM + subtle ASMR/Mukbang crunch (if applicable)
      const mixedAudioPath = path.join(workDir, 'story_mixed_audio.m4a');
      const bgmPath = this.resolveStoryBgmPath();
      const durStr = speech.totalDurationSec.toFixed(3);
      const fadeOutStart = Math.max(0.5, speech.totalDurationSec - 1.2).toFixed(3);

      const mixArgs: string[] = ['-y', '-i', narrationWav];
      const mixFilters: string[] = [`[0:a]aresample=44100,volume=1.12[vox]`];
      const mixInputs: string[] = ['[vox]'];
      let nextIdx = 1;

      if (bgmPath) {
        mixArgs.push('-stream_loop', '-1', '-i', bgmPath);
        mixFilters.push(
          `[${nextIdx}:a]aresample=44100,atrim=0:${durStr},afade=t=in:st=0:d=0.6,afade=t=out:st=${fadeOutStart}:d=1.1,volume=0.13[bgm]`,
        );
        mixInputs.push('[bgm]');
        nextIdx += 1;
      }

      if (bg.keepSubtleOriginalAudio && bgProbe.hasAudio) {
        mixArgs.push('-stream_loop', '-1', '-ss', String(bg.startSec), '-i', bg.filePath);
        mixFilters.push(
          `[${nextIdx}:a]aresample=44100,atrim=0:${durStr},volume=0.06[asmr]`,
        );
        mixInputs.push('[asmr]');
        nextIdx += 1;
      }

      if (mixInputs.length > 1) {
        mixFilters.push(
          `${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95[aout]`,
        );
      } else {
        mixFilters.push(`[vox]alimiter=limit=0.95[aout]`);
      }

      mixArgs.push(
        '-filter_complex',
        mixFilters.join(';'),
        '-map',
        '[aout]',
        '-c:a',
        'aac',
        '-b:a',
        '160k',
        '-ar',
        '44100',
        '-ac',
        '2',
        mixedAudioPath,
      );
      await execFileAsync('ffmpeg', mixArgs, { shell: false, timeout: 45_000 });

      // 4. Render top hook overlay + transparent 3-line subtitle cards for every story beat
      const topOverlayPng = path.join(workDir, 'top_hook.png');
      const genreBadge = `📖 ${params.script.genreLabelVi.toUpperCase()} • HSK ${params.script.hskLevel}`;
      const narratorBadge =
        params.script.narrator === 'male' ? '🎙️ Nam chính kể' : '🎙️ Nữ chính kể';
      await this.renderPng(
        buildTopHookOverlayHtml({
          genreBadge,
          hookBannerVi: params.script.hookBannerVi,
          narratorBadge,
        }),
        topOverlayPng,
        1080,
        1920,
      );

      const cardPngs: string[] = [];
      for (let i = 0; i < lines.length; i++) {
        const cardPath = path.join(workDir, `beat_${i}.png`);
        await this.renderPng(
          buildStorySubtitleCardHtml({
            line: lines[i],
            index: i,
            total: lines.length,
            narrator: params.script.narrator,
          }),
          cardPath,
          1080,
          490,
        );
        cardPngs.push(cardPath);
      }

      // 5. Single-pass FFmpeg composition over full-bleed looping Mukbang/ASMR/Gameplay background
      const ffmpegArgs: string[] = [
        '-y',
        '-stream_loop',
        '-1',
        '-ss',
        String(bg.startSec),
        '-i',
        bg.filePath,
        '-i',
        topOverlayPng,
        '-i',
        mixedAudioPath,
      ];
      for (const cPng of cardPngs) {
        ffmpegArgs.push('-i', cPng);
      }

      const filters: string[] = [
        // Scale background cleanly to full 9:16 1080x1920 @ 30fps with slight cinema contrast polish
        `[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30,setsar=1,eq=brightness=-0.04:saturation=1.08[bgscaled]`,
        `[bgscaled][1:v]overlay=0:0[v0]`,
      ];

      let prev = 'v0';
      for (let i = 0; i < speech.timings.length; i++) {
        const seg = speech.timings[i];
        const nextTiming = speech.timings[i + 1];
        const showStart = i === 0 ? 0 : Math.max(0, seg.startSec - 0.05);
        const showEnd = nextTiming
          ? Math.max(seg.endSec, nextTiming.startSec - 0.05)
          : speech.totalDurationSec;
        const inIdx = 3 + i;
        const nextLabel = i === speech.timings.length - 1 ? 'vfinal' : `v${i + 1}`;
        // Positioned in eye-level center safe zone (y=690..1180) clear of right-side Reels icons & bottom caption!
        filters.push(
          `[${prev}][${inIdx}:v]overlay=0:690:enable='between(t,${showStart.toFixed(3)},${showEnd.toFixed(3)})'[${nextLabel}]`,
        );
        prev = nextLabel;
      }

      filters.push(`[${prev}]format=yuv420p[vout]`);

      ffmpegArgs.push(
        '-filter_complex',
        filters.join(';'),
        '-map',
        '[vout]',
        '-map',
        '2:a:0',
        '-t',
        durStr,
        '-r',
        '30',
        '-c:v',
        'libx264',
        '-profile:v',
        'main',
        '-level:v',
        '4.1',
        '-preset',
        'veryfast',
        '-crf',
        '21',
        '-c:a',
        'copy',
        '-movflags',
        '+faststart',
        params.outputVideoPath,
      );

      await execFileAsync('ffmpeg', ffmpegArgs, { shell: false, timeout: 180_000 });

      return {
        outputVideoPath: params.outputVideoPath,
        durationSec: speech.totalDurationSec,
        lineCount: lines.length,
        bgCategory: bg.category,
        bgSource: bg.source,
        narrator: params.script.narrator,
        timings: speech.timings,
      };
    } finally {
      if (fs.existsSync(workDir)) {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  }
}
