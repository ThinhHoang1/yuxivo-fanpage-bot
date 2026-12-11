import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium, type Browser } from 'playwright-core';
import type { BotConfig } from '../config/env.js';
import { escapeHtml } from '../core/security.js';
import { detectChromiumExecutable } from './card-renderer.js';
import {
  CHINESE_FEMALE_VOICE,
  mixNarrationWithBgm,
  synthesizeTimedListeningTrack,
  type TimedSpeechSegment,
} from './chinese-tts.js';
import { buildCrumpledPaperCss } from './vocab-meme-reel-studio.js';

const execFileAsync = promisify(execFile);

export type ListeningPaletteId = 'forest-sage' | 'jade-pine' | 'deep-teal' | 'warm-espresso';

export interface ListeningPhraseItem {
  zh: string;
  pinyin: string;
  vi: string;
}

export interface ListeningReelScript {
  hskLevel: number;
  titleVi: string;
  headerTitleVi: string;
  headerSubtitleVi: string;
  themeTag: string;
  paletteId?: ListeningPaletteId;
  phrases: ListeningPhraseItem[];
  caption: string;
  firstComment: string;
}

interface ListeningPalette {
  bandBg: string;
  bandAccent: string;
  hanziFill: string;
  hanziStroke: string;
  pinyinColor: string;
  viColor: string;
  waveHex: string;
}

const LISTENING_PALETTES: Record<ListeningPaletteId, ListeningPalette> = {
  'forest-sage': {
    bandBg: '#324B34',
    bandAccent: '#253927',
    hanziFill: '#F5C43D',
    hanziStroke: '#523B07',
    pinyinColor: '#292524',
    viColor: '#1C1917',
    waveHex: '0x1C1917',
  },
  'jade-pine': {
    bandBg: '#1B4D3E',
    bandAccent: '#13382D',
    hanziFill: '#F6C945',
    hanziStroke: '#3F2D06',
    pinyinColor: '#1F2937',
    viColor: '#111827',
    waveHex: '0x1B4D3E',
  },
  'deep-teal': {
    bandBg: '#1B4958',
    bandAccent: '#123642',
    hanziFill: '#F7C948',
    hanziStroke: '#422E05',
    pinyinColor: '#1F2937',
    viColor: '#0F172A',
    waveHex: '0x1B4958',
  },
  'warm-espresso': {
    bandBg: '#4A3628',
    bandAccent: '#36261B',
    hanziFill: '#F5BE37',
    hanziStroke: '#452A04',
    pinyinColor: '#292524',
    viColor: '#1C1917',
    waveHex: '0x36261B',
  },
};

const PALETTE_KEYS = Object.keys(LISTENING_PALETTES) as ListeningPaletteId[];

// Waveform geometry inside the paper band (right of the peeking Yuxivo mascot)
const WAVE_BOX = {
  x: 500,
  y: 1185,
  width: 470,
  height: 120,
};

function fileToDataUri(filePath: string, mime: string): string {
  if (!fs.existsSync(filePath)) return '';
  return `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`;
}

function buildListeningBaseHtml(params: {
  headerTitleVi: string;
  headerSubtitleVi: string;
  levelBadge: string;
  palette: ListeningPalette;
  mascotUri: string;
}): string {
  const { palette } = params;
  const paperCss = buildCrumpledPaperCss();
  const topBandH = 510;
  const bottomBandH = 510;
  const paperH = 1920 - topBandH - bottomBandH; // 900px (y: 510..1410)

  // Subtle idle bar dots behind the live audio waveform so silence pauses stay visually balanced
  const idleDots = Array.from({ length: 26 }, () => `<span class="idle-dot"></span>`).join('');

  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1080px;
    height: 1920px;
    overflow: hidden;
    font-family: "Be Vietnam Pro", "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .canvas {
    position: relative;
    width: 1080px;
    height: 1920px;
  }
  .top-band {
    position: absolute;
    top: 0; left: 0; right: 0;
    height: ${topBandH}px;
    background: linear-gradient(180deg, ${palette.bandBg} 0%, ${palette.bandBg} 85%, ${palette.bandAccent} 100%);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-end;
    padding: 0 56px 76px;
    gap: 14px;
    text-align: center;
  }
  .level-pill {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 8px 24px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.14);
    border: 1.5px solid rgba(255, 255, 255, 0.24);
    color: rgba(255, 255, 255, 0.92);
    font-size: 25px;
    font-weight: 700;
    letter-spacing: 0.6px;
    margin-bottom: 6px;
  }
  .header-title {
    color: #FBF9F4;
    font-size: 56px;
    font-weight: 900;
    letter-spacing: 1.2px;
    line-height: 1.18;
    text-shadow: 0 4px 12px rgba(0, 0, 0, 0.28);
  }
  .header-sub {
    color: rgba(251, 249, 244, 0.88);
    font-size: 38px;
    font-weight: 600;
    line-height: 1.3;
  }
  .paper-band {
    position: absolute;
    top: ${topBandH}px;
    left: 0; right: 0;
    height: ${paperH}px;
    ${paperCss}
    overflow: hidden;
  }
  .paper-watermark {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    opacity: 0.045;
  }
  .paper-watermark img {
    width: 390px;
    height: 390px;
    object-fit: contain;
    filter: grayscale(100%);
  }
  .mascot-peek {
    position: absolute;
    left: 44px;
    bottom: -18px;
    width: 390px;
    height: 360px;
    display: flex;
    align-items: flex-end;
    justify-content: center;
  }
  .mascot-peek svg {
    width: 375px;
    height: 350px;
    filter: drop-shadow(0 10px 18px rgba(15, 23, 42, 0.14));
  }
  .wave-baseline {
    position: absolute;
    left: ${WAVE_BOX.x}px;
    top: ${WAVE_BOX.y - topBandH + Math.round(WAVE_BOX.height / 2) - 5}px;
    width: ${WAVE_BOX.width}px;
    height: 10px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 6px;
    opacity: 0.25;
  }
  .idle-dot {
    width: 8px;
    height: 10px;
    border-radius: 999px;
    background: #1C1917;
  }
  .bottom-band {
    position: absolute;
    bottom: 0; left: 0; right: 0;
    height: ${bottomBandH}px;
    background: linear-gradient(0deg, ${palette.bandBg} 0%, ${palette.bandBg} 85%, ${palette.bandAccent} 100%);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-start;
    padding-top: 54px;
    gap: 14px;
  }
  .bottom-cta {
    color: rgba(251, 249, 244, 0.92);
    font-size: 31px;
    font-weight: 700;
  }
  .bottom-sub {
    color: rgba(251, 249, 244, 0.68);
    font-size: 24px;
    font-weight: 500;
  }
</style>
</head>
<body>
  <div class="canvas">
    <div class="top-band">
      <div class="level-pill">${escapeHtml(params.levelBadge)}</div>
      <div class="header-title">${escapeHtml(params.headerTitleVi)}</div>
      <div class="header-sub">${escapeHtml(params.headerSubtitleVi)}</div>
    </div>

    <div class="paper-band">
      ${params.mascotUri ? `<div class="paper-watermark"><img src="${params.mascotUri}" alt="" /></div>` : ''}
      <div class="mascot-peek">
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 380 340" aria-label="Yuxivo Panda Listening">
          <!-- Cozy jade sweater shoulders peeking up from bottom edge -->
          <path d="M56 340 C66 266 116 244 190 244 C264 244 314 266 324 340 Z" fill="#10B981" stroke="#1C1917" stroke-width="8" stroke-linejoin="round"/>
          <path d="M150 248 Q190 278 230 248" fill="none" stroke="#ECFDF5" stroke-width="8" stroke-linecap="round"/>
          <!-- Cute waving paw on right -->
          <ellipse cx="308" cy="274" rx="34" ry="26" transform="rotate(-24 308 274)" fill="#1C1917"/>
          <ellipse cx="306" cy="272" rx="14" ry="10" transform="rotate(-24 306 272)" fill="#FDA4AF" opacity="0.7"/>
          <!-- Headphones band -->
          <path d="M74 176 C74 72 306 72 306 176" fill="none" stroke="#F59E0B" stroke-width="18" stroke-linecap="round"/>
          <path d="M74 176 C74 72 306 72 306 176" fill="none" stroke="#1C1917" stroke-width="5" stroke-linecap="round" opacity="0.25"/>
          <!-- Panda ears -->
          <circle cx="110" cy="112" r="34" fill="#1C1917"/>
          <circle cx="270" cy="112" r="34" fill="#1C1917"/>
          <circle cx="110" cy="112" r="15" fill="#44403C"/>
          <circle cx="270" cy="112" r="15" fill="#44403C"/>
          <!-- Round Panda head (hand-drawn cozy cartoon outline) -->
          <ellipse cx="190" cy="176" rx="108" ry="94" fill="#FFFFFF" stroke="#1C1917" stroke-width="8"/>
          <!-- Headphones ear cups -->
          <rect x="60" y="148" width="28" height="62" rx="14" fill="#F59E0B" stroke="#1C1917" stroke-width="7"/>
          <rect x="292" y="148" width="28" height="62" rx="14" fill="#F59E0B" stroke="#1C1917" stroke-width="7"/>
          <!-- Panda eye patches & bright expressive eyes -->
          <ellipse cx="146" cy="170" rx="28" ry="34" transform="rotate(-12 146 170)" fill="#1C1917"/>
          <ellipse cx="234" cy="170" rx="28" ry="34" transform="rotate(12 234 170)" fill="#1C1917"/>
          <circle cx="152" cy="162" r="10" fill="#FFFFFF"/>
          <circle cx="140" cy="178" r="4" fill="#FFFFFF" opacity="0.85"/>
          <circle cx="228" cy="162" r="10" fill="#FFFFFF"/>
          <circle cx="240" cy="178" r="4" fill="#FFFFFF" opacity="0.85"/>
          <!-- Blush cheeks -->
          <ellipse cx="110" cy="204" rx="16" ry="9" fill="#FDA4AF" opacity="0.8"/>
          <ellipse cx="270" cy="204" rx="16" ry="9" fill="#FDA4AF" opacity="0.8"/>
          <!-- Nose & warm smile -->
          <ellipse cx="190" cy="196" rx="13" ry="9" fill="#1C1917"/>
          <path d="M168 214 Q190 234 212 214" fill="none" stroke="#1C1917" stroke-width="7" stroke-linecap="round"/>
          <!-- Signature golden leaf on ear -->
          <path d="M276 74 C298 54 322 56 322 60 C322 66 314 90 292 100 C278 106 268 96 270 84 Z" fill="#FDE047" stroke="#1C1917" stroke-width="5"/>
        </svg>
      </div>
      <div class="wave-baseline">${idleDots}</div>
    </div>

    <div class="bottom-band">
      <div class="bottom-cta">🎧 Nghe lại 2 lần để tai quen phản xạ nhé!</div>
      <div class="bottom-sub">Lưu bài về ôn cùng Học Tiếng Trung cùng Yuxivo</div>
    </div>
  </div>
</body>
</html>`;
}

function buildPhraseCardHtml(params: {
  phrase: ListeningPhraseItem;
  palette: ListeningPalette;
  index: number;
  total: number;
}): string {
  const { phrase, palette } = params;
  const zhLen = [...phrase.zh].length;
  const zhFontSize = zhLen <= 6 ? 88 : zhLen <= 10 ? 74 : 62;
  const progressPct = Math.round(((params.index + 1) / Math.max(1, params.total)) * 100);

  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1080px;
    height: 460px;
    background: transparent;
    font-family: "Be Vietnam Pro", "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
    overflow: hidden;
    -webkit-font-smoothing: antialiased;
  }
  .wrap {
    width: 1080px;
    height: 460px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 18px 68px;
    text-align: center;
    gap: 18px;
  }
  .zh-line {
    font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif;
    font-size: ${zhFontSize}px;
    font-weight: 900;
    line-height: 1.18;
    color: ${palette.hanziFill};
    -webkit-text-stroke: 2.5px ${palette.hanziStroke};
    paint-order: stroke fill;
    text-shadow: 0 5px 14px rgba(82, 59, 7, 0.22);
    letter-spacing: 3px;
  }
  .pinyin-line {
    font-size: 42px;
    font-weight: 600;
    color: ${palette.pinyinColor};
    line-height: 1.25;
  }
  .vi-line {
    font-size: 46px;
    font-weight: 700;
    color: ${palette.viColor};
    line-height: 1.28;
    max-width: 920px;
  }
  .progress-track {
    margin-top: 12px;
    width: 320px;
    height: 7px;
    border-radius: 999px;
    background: rgba(28, 25, 23, 0.1);
    overflow: hidden;
  }
  .progress-fill {
    width: ${progressPct}%;
    height: 100%;
    border-radius: 999px;
    background: ${palette.bandBg};
  }
</style>
</head>
<body>
  <div class="wrap">
    <div class="zh-line">${escapeHtml(phrase.zh)}</div>
    <div class="pinyin-line">${escapeHtml(phrase.pinyin)}</div>
    <div class="vi-line">${escapeHtml(phrase.vi)}</div>
    <div class="progress-track"><div class="progress-fill"></div></div>
  </div>
</body>
</html>`;
}

function buildWaveformBarMaskHtml(width: number, height: number): string {
  // White vertical rounded bars on black background -> used with FFmpeg alphamerge
  // to sculpt live `showwaves` into clean podcast-style vertical equalizer bars!
  const barCount = 26;
  const bars = Array.from({ length: barCount }, () => `<span class="bar"></span>`).join('');
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${width}px;
    height: ${height}px;
    background: #000000;
    overflow: hidden;
  }
  .grid {
    width: ${width}px;
    height: ${height}px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 6px;
  }
  .bar {
    width: 9px;
    height: 100%;
    border-radius: 999px;
    background: #FFFFFF;
  }
</style>
</head>
<body><div class="grid">${bars}</div></body>
</html>`;
}

export interface RenderListeningReelResult {
  outputVideoPath: string;
  durationSec: number;
  phraseCount: number;
  timings: TimedSpeechSegment[];
}

/**
 * Renders a 25–35s 1080x1920 30fps "30-Second Chinese Listening Practice" Reel
 * with crumpled paper stationery aesthetics, peeking Yuxivo mascot, live vertical-bar
 * audio waveform driven directly by native Edge TTS speech, and 0ms-drift 3-line subtitles.
 */
export class ListeningReelStudio {
  private browser: Browser | null = null;

  constructor(private readonly config: BotConfig) {}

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

  private async screenshotHtml(
    html: string,
    outPath: string,
    width: number,
    height: number,
    omitBackground = false,
  ): Promise<void> {
    const browser = await this.getBrowser();
    const page = await browser.newPage({
      viewport: { width, height },
      deviceScaleFactor: 1,
    });
    try {
      await page.setContent(html, { waitUntil: 'load' });
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      await page.screenshot({ path: outPath, type: 'png', omitBackground });
    } finally {
      await page.close();
    }
  }

  private resolveLofiBgmPath(): string | undefined {
    const candidates = [
      path.join(this.config.paths.appRoot, 'assets', 'audio', 'bgm-lofi-piano.mp3'),
      path.join(this.config.paths.appRoot, 'assets', 'audio', 'bgm-upbeat-piano.mp3'),
    ];
    return candidates.find((p) => fs.existsSync(p));
  }

  async renderReel(params: {
    script: ListeningReelScript;
    outputVideoPath: string;
    tmpDir: string;
  }): Promise<RenderListeningReelResult> {
    const phrases = params.script.phrases.slice(0, 14);
    if (phrases.length < 3) {
      throw new Error('ListeningReel cần ít nhất 3 câu tiếng Trung.');
    }

    const workDir = path.join(
      params.tmpDir,
      `listen_reel_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    );
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(path.dirname(params.outputVideoPath), { recursive: true });

    const paletteId =
      params.script.paletteId && LISTENING_PALETTES[params.script.paletteId]
        ? params.script.paletteId
        : PALETTE_KEYS[Math.floor(Math.random() * PALETTE_KEYS.length)];
    const palette = LISTENING_PALETTES[paletteId];

    const mascotUri =
      fileToDataUri(this.config.paths.mascotSvgPath, 'image/svg+xml') ||
      fileToDataUri(this.config.paths.mascotIconPath, 'image/png');
    const levelBadge = `🐼 HỌC TIẾNG TRUNG CÙNG ${this.config.brand.name.toUpperCase()} • HSK ${params.script.hskLevel}`;

    // Adjust speaking speed gently by HSK level (HSK 1 clear & unhurried, HSK 3 near-natural)
    const rate =
      params.script.hskLevel <= 1 ? '-10%' : params.script.hskLevel === 2 ? '-5%' : '+0%';

    try {
      // 1. Synthesize native Mandarin narration phrase-by-phrase with exact 0ms-drift timestamps
      const narrationWav = path.join(workDir, 'narration.wav');
      const speech = await synthesizeTimedListeningTrack({
        phrasesZh: phrases.map((p) => p.zh),
        outWavPath: narrationWav,
        tmpDir: workDir,
        voice: CHINESE_FEMALE_VOICE,
        rate,
        leadInSec: 0.35,
        pauseBetweenSec: 0.28,
        tailOutSec: 0.75,
      });

      // 2. Mix narration with gentle lo-fi piano BGM
      const mixedAudioPath = path.join(workDir, 'mixed_audio.m4a');
      await mixNarrationWithBgm({
        narrationPath: narrationWav,
        bgmPath: this.resolveLofiBgmPath(),
        outAudioPath: mixedAudioPath,
        bgmVolume: 0.15,
        totalDurationSec: speech.totalDurationSec,
      });

      // 3. Render static base frame + waveform vertical-bar mask + transparent phrase PNG overlays
      const baseBgPath = path.join(workDir, 'base_bg.png');
      const waveMaskPath = path.join(workDir, 'wave_mask.png');
      await this.screenshotHtml(
        buildListeningBaseHtml({
          headerTitleVi: params.script.headerTitleVi,
          headerSubtitleVi: params.script.headerSubtitleVi,
          levelBadge,
          palette,
          mascotUri,
        }),
        baseBgPath,
        1080,
        1920,
        false,
      );
      await this.screenshotHtml(
        buildWaveformBarMaskHtml(WAVE_BOX.width, WAVE_BOX.height),
        waveMaskPath,
        WAVE_BOX.width,
        WAVE_BOX.height,
        false,
      );

      const phrasePngs: string[] = [];
      for (let i = 0; i < phrases.length; i++) {
        const pPath = path.join(workDir, `phrase_${i}.png`);
        await this.screenshotHtml(
          buildPhraseCardHtml({
            phrase: phrases[i],
            palette,
            index: i,
            total: phrases.length,
          }),
          pPath,
          1080,
          460,
          true,
        );
        phrasePngs.push(pPath);
      }

      // 4. Single-pass FFmpeg composition:
      //    Input 0: base_bg.png (looped 30fps)
      //    Input 1: narration.wav (drives live audio waveform bars — pure voice only, no BGM noise!)
      //    Input 2: wave_mask.png (sculpts waveform into crisp vertical rounded bars)
      //    Input 3: mixed_audio.m4a (final audio stream with voice + lo-fi piano)
      //    Input 4..N: transparent phrase PNG cards enabled at exact [startSec, endSec] intervals
      const durStr = speech.totalDurationSec.toFixed(3);
      const ffmpegArgs: string[] = [
        '-y',
        '-loop',
        '1',
        '-framerate',
        '30',
        '-t',
        durStr,
        '-i',
        baseBgPath,
        '-i',
        narrationWav,
        '-loop',
        '1',
        '-framerate',
        '30',
        '-t',
        durStr,
        '-i',
        waveMaskPath,
        '-i',
        mixedAudioPath,
      ];

      for (const pPng of phrasePngs) {
        ffmpegArgs.push('-i', pPng);
      }

      const filterSteps: string[] = [
        // Live vertical equalizer bars sculpted from voice narration amplitude (boosted gain + cbrt scale for crisp tall bars!)
        `[1:a]aformat=channel_layouts=mono,volume=2.4,showwaves=s=${WAVE_BOX.width}x${WAVE_BOX.height}:mode=cline:rate=30:scale=cbrt:colors=${palette.waveHex},format=rgba,split[wrgb][walpha_in]`,
        `[walpha_in]alphaextract[wa]`,
        `[2:v]format=gray[wmask]`,
        `[wa][wmask]blend=all_mode=multiply:shortest=1[wa_bars]`,
        `[wrgb][wa_bars]alphamerge[wbars]`,
        `[0:v]format=rgba[bg0]`,
        `[bg0][wbars]overlay=${WAVE_BOX.x}:${WAVE_BOX.y}:shortest=1[v0]`,
      ];

      let prevLabel = 'v0';
      for (let i = 0; i < speech.timings.length; i++) {
        const seg = speech.timings[i];
        const nextTiming = speech.timings[i + 1];
        // Hold phrase cleanly through half the pause before next phrase so eyes never flash empty
        const showStart = i === 0 ? 0 : Math.max(0, seg.startSec - 0.08);
        const showEnd = nextTiming
          ? Math.max(seg.endSec, nextTiming.startSec - 0.12)
          : speech.totalDurationSec;
        const inputIdx = 4 + i;
        const nextLabel = i === speech.timings.length - 1 ? 'vfinal' : `v${i + 1}`;
        filterSteps.push(
          `[${prevLabel}][${inputIdx}:v]overlay=0:630:enable='between(t,${showStart.toFixed(3)},${showEnd.toFixed(3)})'[${nextLabel}]`,
        );
        prevLabel = nextLabel;
      }

      filterSteps.push(`[${prevLabel}]format=yuv420p[vout]`);

      ffmpegArgs.push(
        '-filter_complex',
        filterSteps.join(';'),
        '-map',
        '[vout]',
        '-map',
        '3:a:0',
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
        '20',
        '-c:a',
        'copy',
        '-movflags',
        '+faststart',
        params.outputVideoPath,
      );

      await execFileAsync('ffmpeg', ffmpegArgs, { shell: false, timeout: 90_000 });

      return {
        outputVideoPath: params.outputVideoPath,
        durationSec: speech.totalDurationSec,
        phraseCount: phrases.length,
        timings: speech.timings,
      };
    } finally {
      if (fs.existsSync(workDir)) {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  }
}
