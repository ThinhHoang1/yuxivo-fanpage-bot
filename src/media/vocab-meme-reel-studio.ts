import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium, type Browser } from 'playwright-core';
import type { BotConfig } from '../config/env.js';
import { escapeHtml } from '../core/security.js';
import { detectChromiumExecutable } from './card-renderer.js';
import {
  mixNarrationWithBgm,
  probeAudioDurationSec,
  synthesizeDualVoiceWord,
} from './chinese-tts.js';
import { MemeSource, type ResolvedMemeAsset } from './meme-source.js';

const execFileAsync = promisify(execFile);

export interface VocabMemeWordItem {
  zh: string;
  pinyin: string;
  meaningVi: string;
  memeQueryEn: string;
  exampleZh?: string;
  examplePinyin?: string;
  exampleVi?: string;
  fallbackEmoji?: string;
}

export interface VocabMemeReelScript {
  rootChar: string;
  rootPinyin: string;
  rootMeaningVi: string;
  hskLevel: number;
  hskLabelVi?: string;
  titleVi: string;
  headerLabelVi: string;
  paletteId?: VocabMemePaletteId;
  items: VocabMemeWordItem[];
  caption: string;
  firstComment: string;
}

export type VocabMemePaletteId = 'tangerine' | 'jade' | 'sky' | 'honey' | 'coral';

interface PaletteColors {
  bandBg: string;
  bandAccent: string;
  wordColor: string;
  meaningColor: string;
  pillText: string;
  dotActive: string;
}

const PALETTES: Record<VocabMemePaletteId, PaletteColors> = {
  tangerine: {
    bandBg: '#F2963C',
    bandAccent: '#E07B20',
    wordColor: '#D62828',
    meaningColor: '#C92A2A',
    pillText: '#1F2937',
    dotActive: '#E07B20',
  },
  jade: {
    bandBg: '#198754',
    bandAccent: '#126A41',
    wordColor: '#0F6A44',
    meaningColor: '#0B5335',
    pillText: '#0F291E',
    dotActive: '#198754',
  },
  sky: {
    bandBg: '#2B7FD9',
    bandAccent: '#1D62AE',
    wordColor: '#1D4ED8',
    meaningColor: '#1E40AF',
    pillText: '#172554',
    dotActive: '#2B7FD9',
  },
  honey: {
    bandBg: '#D98A1B',
    bandAccent: '#B76E0B',
    wordColor: '#B91C1C',
    meaningColor: '#991B1B',
    pillText: '#292524',
    dotActive: '#D98A1B',
  },
  coral: {
    bandBg: '#E45B5B',
    bandAccent: '#C94141',
    wordColor: '#B91C1C',
    meaningColor: '#991B1B',
    pillText: '#1F2937',
    dotActive: '#E45B5B',
  },
};

const PALETTE_KEYS = Object.keys(PALETTES) as VocabMemePaletteId[];

// Exact window geometry on the 1080x1920 vertical canvas where the meme/GIF plays behind the overlay
const MEME_BOX = {
  x: 310,
  y: 730,
  size: 460,
  radius: 26,
};

function fileToDataUri(filePath: string, mime: string): string {
  if (!fs.existsSync(filePath)) return '';
  return `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`;
}

/**
 * Generates an inline SVG crumpled-paper background data URI (zero external requests, 100% vector).
 */
export function buildCrumpledPaperCss(): string {
  const noiseSvg = encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="540" height="540" viewBox="0 0 540 540">
      <filter id="paper">
        <feTurbulence type="fractalNoise" baseFrequency="0.022" numOctaves="4" seed="7" result="noise"/>
        <feDiffuseLighting in="noise" lighting-color="#FFFDF8" surfaceScale="2.6">
          <feDistantLight azimuth="48" elevation="62"/>
        </feDiffuseLighting>
      </filter>
      <rect width="540" height="540" filter="url(#paper)" opacity="0.65"/>
    </svg>`,
  );
  return `
    background-color: #FBF9F4;
    background-image:
      url("data:image/svg+xml,${noiseSvg}"),
      linear-gradient(135deg, rgba(255,255,255,0.45) 0%, rgba(236,229,216,0.28) 50%, rgba(255,255,255,0.4) 100%);
    background-size: 540px 540px, cover;
  `;
}

function buildSlideOverlayHtml(params: {
  headerLabelVi: string;
  palette: PaletteColors;
  mascotUri: string;
  brandLabel: string;
  item?: VocabMemeWordItem;
  stepIndex?: number;
  totalSteps?: number;
  hasLiveMemeUnderlay: boolean;
  isBlankTransition?: boolean;
}): string {
  const { palette } = params;
  const headerHtml = escapeHtml(params.headerLabelVi);
  const paperCss = buildCrumpledPaperCss();

  // When a real meme/GIF plays underneath via FFmpeg, we punch a crisp transparent hole
  // inside the paper band using CSS mask-image / clipped layout so the meme shows cleanly
  // inside a rounded border frame!
  const topBandH = 440;
  const bottomBandH = 440;
  const paperH = 1920 - topBandH - bottomBandH; // 1040px (y: 440..1480)
  const localBoxTop = MEME_BOX.y - topBandH; // 290px inside paper

  const dotsHtml =
    typeof params.stepIndex === 'number' && typeof params.totalSteps === 'number'
      ? `<div class="dots">
          ${Array.from({ length: params.totalSteps }, (_, idx) => {
            const active = idx === params.stepIndex;
            const done = idx < (params.stepIndex ?? 0);
            return `<span class="dot ${active ? 'active' : done ? 'done' : ''}"></span>`;
          }).join('')}
        </div>`
      : '';

  const fallbackMemeHtml =
    !params.isBlankTransition && !params.hasLiveMemeUnderlay && params.item
      ? `<div class="fallback-meme">
           <div class="fallback-emoji">${escapeHtml(params.item.fallbackEmoji || '🐼')}</div>
           <div class="fallback-tag">${escapeHtml(params.item.zh)}</div>
         </div>`
      : '';

  // For live meme underlay, construct a TRUE alpha=0 cutout (SVG path fill-rule="evenodd")
  // because Chromium CSS mask-image defaults to alpha mode (where fill="black" is still opaque!).
  const r = MEME_BOX.radius;
  const x0 = MEME_BOX.x;
  const y0 = localBoxTop;
  const x1 = MEME_BOX.x + MEME_BOX.size;
  const y1 = localBoxTop + MEME_BOX.size;
  const cutoutPath = [
    `M0,0 H1080 V${paperH} H0 Z`,
    `M${x0 + r},${y0} H${x1 - r} A${r},${r} 0 0 1 ${x1},${y0 + r} V${y1 - r} A${r},${r} 0 0 1 ${x1 - r},${y1} H${x0 + r} A${r},${r} 0 0 1 ${x0},${y1 - r} V${y0 + r} A${r},${r} 0 0 1 ${x0 + r},${y0} Z`,
  ].join(' ');
  const maskSvg = encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="${paperH}" viewBox="0 0 1080 ${paperH}">
      <path d="${cutoutPath}" fill="white" fill-rule="evenodd"/>
    </svg>`,
  );

  const paperMaskCss =
    !params.isBlankTransition && params.hasLiveMemeUnderlay
      ? `-webkit-mask-image: url("data:image/svg+xml,${maskSvg}"); mask-image: url("data:image/svg+xml,${maskSvg}"); -webkit-mask-repeat: no-repeat; mask-repeat: no-repeat;`
      : '';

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
  .canvas {
    position: relative;
    width: 1080px;
    height: 1920px;
    background: transparent;
  }
  .top-band {
    position: absolute;
    top: 0; left: 0; right: 0;
    height: ${topBandH}px;
    background: linear-gradient(180deg, ${palette.bandBg} 0%, ${palette.bandBg} 88%, ${palette.bandAccent} 100%);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-end;
    padding-bottom: 72px;
    gap: 18px;
  }
  .brand-pill {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 8px 22px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.2);
    color: #FFFFFF;
    font-size: 26px;
    font-weight: 700;
    letter-spacing: 0.3px;
  }
  .brand-pill img {
    width: 30px;
    height: 30px;
    border-radius: 8px;
    object-fit: contain;
    background: #FFFFFF;
    padding: 2px;
  }
  .title-pill {
    max-width: 920px;
    background: #FFFFFF;
    color: ${palette.pillText};
    border-radius: 26px;
    padding: 24px 44px;
    font-size: 46px;
    font-weight: 800;
    text-align: center;
    line-height: 1.25;
    box-shadow: 0 14px 32px rgba(0, 0, 0, 0.14);
  }
  .paper-band {
    position: absolute;
    top: ${topBandH}px;
    left: 0; right: 0;
    height: ${paperH}px;
    ${paperCss}
    ${paperMaskCss}
  }
  .paper-watermark {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    opacity: 0.05;
    pointer-events: none;
  }
  .paper-watermark img {
    width: 360px;
    height: 360px;
    object-fit: contain;
    filter: grayscale(100%);
  }
  .content-layer {
    position: absolute;
    top: ${topBandH}px;
    left: 0; right: 0;
    height: ${paperH}px;
    pointer-events: none;
  }
  .hanzi-wrap {
    position: absolute;
    top: 84px;
    left: 40px;
    right: 40px;
    text-align: center;
    font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif;
    font-size: 132px;
    font-weight: 900;
    line-height: 1.1;
    color: ${palette.wordColor};
    letter-spacing: 6px;
    text-shadow: 0 4px 0 rgba(255, 255, 255, 0.85);
  }
  .meme-frame-border {
    position: absolute;
    left: ${MEME_BOX.x - 4}px;
    top: ${localBoxTop - 4}px;
    width: ${MEME_BOX.size + 8}px;
    height: ${MEME_BOX.size + 8}px;
    border-radius: ${MEME_BOX.radius + 3}px;
    border: 5px solid rgba(15, 23, 42, 0.12);
    box-shadow: 0 18px 34px rgba(15, 23, 42, 0.14);
  }
  .fallback-meme {
    position: absolute;
    left: ${MEME_BOX.x}px;
    top: ${localBoxTop}px;
    width: ${MEME_BOX.size}px;
    height: ${MEME_BOX.size}px;
    border-radius: ${MEME_BOX.radius}px;
    background: linear-gradient(135deg, #FFF7ED 0%, #FFEDD5 100%);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
  }
  .fallback-emoji {
    font-size: 185px;
    line-height: 1;
  }
  .fallback-tag {
    font-size: 34px;
    font-weight: 800;
    color: #9A3412;
    background: rgba(255, 255, 255, 0.82);
    padding: 8px 24px;
    border-radius: 999px;
  }
  .pinyin-wrap {
    position: absolute;
    top: ${localBoxTop + MEME_BOX.size + 36}px;
    left: 40px;
    right: 40px;
    text-align: center;
    font-size: 52px;
    font-weight: 600;
    color: #27272A;
    letter-spacing: 0.6px;
  }
  .meaning-wrap {
    position: absolute;
    top: ${localBoxTop + MEME_BOX.size + 112}px;
    left: 50px;
    right: 50px;
    text-align: center;
    font-size: 58px;
    font-weight: 800;
    color: ${palette.meaningColor};
    line-height: 1.2;
  }
  .dots {
    position: absolute;
    bottom: 22px;
    left: 0;
    right: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 14px;
  }
  .dot {
    width: 14px;
    height: 14px;
    border-radius: 999px;
    background: rgba(15, 23, 42, 0.16);
  }
  .dot.done {
    background: rgba(15, 23, 42, 0.36);
  }
  .dot.active {
    width: 38px;
    background: ${palette.dotActive};
  }
  .bottom-band {
    position: absolute;
    bottom: 0; left: 0; right: 0;
    height: ${bottomBandH}px;
    background: linear-gradient(0deg, ${palette.bandBg} 0%, ${palette.bandBg} 88%, ${palette.bandAccent} 100%);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    padding: 28px 52px 60px;
  }
  .example-label {
    color: rgba(255, 255, 255, 0.82);
    font-size: 22px;
    font-weight: 800;
    letter-spacing: 2px;
  }
  .example-zh {
    color: #FFFFFF;
    font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif;
    font-size: 42px;
    font-weight: 800;
    line-height: 1.2;
    text-align: center;
  }
  .example-pinyin {
    color: rgba(255, 255, 255, 0.94);
    font-size: 25px;
    font-weight: 600;
    line-height: 1.2;
    text-align: center;
  }
  .example-vi {
    color: #FFF7ED;
    font-size: 28px;
    font-weight: 700;
    line-height: 1.2;
    text-align: center;
  }
  .bottom-hint {
    position: absolute;
    bottom: 18px;
    color: rgba(255, 255, 255, 0.92);
    font-size: 20px;
    font-weight: 700;
    letter-spacing: 0.4px;
  }
</style>
</head>
<body>
  <div class="canvas">
    <div class="top-band">
      <div class="brand-pill">
        ${params.mascotUri ? `<img src="${params.mascotUri}" alt="Yuxivo" />` : '🐼'}
        <span>${escapeHtml(params.brandLabel)}</span>
      </div>
      <div class="title-pill">${headerHtml}</div>
    </div>

    <div class="paper-band">
      ${params.mascotUri ? `<div class="paper-watermark"><img src="${params.mascotUri}" alt="" /></div>` : ''}
    </div>

    <div class="content-layer">
      ${
        !params.isBlankTransition && params.item
          ? `
        <div class="hanzi-wrap">${escapeHtml(params.item.zh)}</div>
        ${fallbackMemeHtml}
        <div class="meme-frame-border"></div>
        <div class="pinyin-wrap">/${escapeHtml(params.item.pinyin.replace(/^\/+|\/+$/g, ''))}/</div>
        <div class="meaning-wrap">${escapeHtml(params.item.meaningVi)}</div>
        ${dotsHtml}
      `
          : ''
      }
    </div>

    <div class="bottom-band">
      ${!params.isBlankTransition && params.item?.exampleZh
        ? `<div class="example-label">VÍ DỤ</div>
           <div class="example-zh">${escapeHtml(params.item.exampleZh)}</div>
           ${params.item.examplePinyin ? `<div class="example-pinyin">${escapeHtml(params.item.examplePinyin)}</div>` : ''}
           ${params.item.exampleVi ? `<div class="example-vi">${escapeHtml(params.item.exampleVi)}</div>` : ''}`
        : ''}
      <div class="bottom-hint">💾 Lưu lại để ôn nhanh mỗi ngày nhé!</div>
    </div>
  </div>
</body>
</html>`;
}

export interface RenderVocabMemeReelResult {
  outputVideoPath: string;
  durationSec: number;
  wordCount: number;
  resolvedMemes: Array<{ zh: string; source: string; filePath?: string; query?: string; sourceUrl?: string }>;
}

/**
 * Renders a fast-paced 14–17s 1080x1920 30fps Facebook Reel matching the viral
 * "Root Character Expansion + Funny Reaction Meme/GIF + Dual Female/Male Native Voice" format.
 */
export class VocabMemeReelStudio {
  readonly memeSource: MemeSource;
  private browser: Browser | null = null;

  constructor(private readonly config: BotConfig, memeSource?: MemeSource) {
    this.memeSource = memeSource ?? new MemeSource(config);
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

  private async renderTransparentOverlayPng(html: string, outPath: string): Promise<void> {
    const browser = await this.getBrowser();
    const page = await browser.newPage({
      viewport: { width: 1080, height: 1920 },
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

  /**
   * Renders a crisp 2x2 contact sheet (760x810) displaying 1..4 downloaded candidate photos
   * with large numbered badges (1..4) so AI Vision QC can visually inspect and pick the best match.
   */
  async renderCandidateContactSheetPng(params: {
    zh: string;
    pinyin: string;
    meaningVi: string;
    candidatePaths: string[];
    outPath: string;
  }): Promise<string> {
    const mimeFor = (p: string): string => {
      const ext = path.extname(p).toLowerCase();
      if (ext === '.png') return 'image/png';
      if (ext === '.webp') return 'image/webp';
      return 'image/jpeg';
    };

    const cells = [0, 1, 2, 3].map((idx) => {
      const filePath = params.candidatePaths[idx];
      if (!filePath || !fs.existsSync(filePath)) {
        return `<div class="cell empty"><div class="badge">${idx + 1}</div><span>EMPTY</span></div>`;
      }
      const dataUri = fileToDataUri(filePath, mimeFor(filePath));
      return `<div class="cell"><div class="badge">${idx + 1}</div><img src="${dataUri}" alt="candidate ${idx + 1}" /></div>`;
    });

    const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { width: 760px; height: 810px; background: #111827; font-family: "Segoe UI", Arial, sans-serif; color: #FFF; padding: 14px; }
  .hdr { height: 42px; display: flex; align-items: center; justify-content: space-between; padding: 0 8px 10px; font-size: 20px; font-weight: 800; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; gap: 12px; width: 732px; height: 732px; }
  .cell { position: relative; background: #1F2937; border: 2px solid #374151; border-radius: 12px; overflow: hidden; display: flex; align-items: center; justify-content: center; }
  .cell img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .cell.empty { color: #6B7280; font-size: 20px; font-weight: 700; }
  .badge { position: absolute; top: 10px; left: 10px; width: 44px; height: 44px; border-radius: 999px; background: #EF4444; color: #FFF; border: 3px solid #FFF; font-size: 26px; font-weight: 900; display: flex; align-items: center; justify-content: center; box-shadow: 0 3px 10px rgba(0,0,0,0.5); z-index: 5; }
</style></head>
<body>
  <div class="hdr">
    <span>${escapeHtml(params.zh)} (${escapeHtml(params.pinyin)})</span>
    <span style="color:#FDE047;">${escapeHtml(params.meaningVi)}</span>
  </div>
  <div class="grid">${cells.join('')}</div>
</body></html>`;

    const browser = await this.getBrowser();
    const page = await browser.newPage({
      viewport: { width: 760, height: 810 },
      deviceScaleFactor: 1,
    });
    try {
      await page.setContent(html, { waitUntil: 'load' });
      fs.mkdirSync(path.dirname(params.outPath), { recursive: true });
      await page.screenshot({ path: params.outPath, type: 'png' });
      return params.outPath;
    } finally {
      await page.close();
    }
  }

  private resolveUpbeatBgmPath(): string | undefined {
    const candidates = [
      path.join(this.config.paths.appRoot, 'assets', 'audio', 'bgm-upbeat-piano.mp3'),
      path.join(this.config.paths.appRoot, 'assets', 'audio', 'bgm-lofi-piano.mp3'),
    ];
    return candidates.find((p) => fs.existsSync(p));
  }

  async renderReel(params: {
    script: VocabMemeReelScript;
    outputVideoPath: string;
    tmpDir: string;
    excludeMemePaths?: Set<string>;
    excludeMemeSourceUrls?: Set<string>;
    preResolvedMemes?: Map<string, ResolvedMemeAsset>;
  }): Promise<RenderVocabMemeReelResult> {
    const items = params.script.items.slice(0, 10);
    if (items.length < 3) {
      throw new Error('VocabMemeReel cần ít nhất 3 từ vựng mở rộng.');
    }

    const workDir = path.join(
      params.tmpDir,
      `vocab_meme_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    );
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(path.dirname(params.outputVideoPath), { recursive: true });

    const paletteId =
      params.script.paletteId && PALETTES[params.script.paletteId]
        ? params.script.paletteId
        : PALETTE_KEYS[Math.floor(Math.random() * PALETTE_KEYS.length)];
    const palette = PALETTES[paletteId];

    const mascotUri =
      fileToDataUri(this.config.paths.mascotSvgPath, 'image/svg+xml') ||
      fileToDataUri(this.config.paths.mascotIconPath, 'image/png');
    const brandLabel = `Học Tiếng Trung cùng ${this.config.brand.name} • ${params.script.hskLabelVi ?? `HSK ${params.script.hskLevel}`}`;

    const usedMemePaths = new Set(params.excludeMemePaths ?? []);
    const resolvedMemes: RenderVocabMemeReelResult['resolvedMemes'] = [];
    const segmentVideos: string[] = [];

    try {
      // Render crisp 0.14s blank-paper transition beat clip between cards
      const beatOverlayPng = path.join(workDir, 'beat_blank.png');
      const beatClipMkv = path.join(workDir, 'beat_blank.mkv');
      await this.renderTransparentOverlayPng(
        buildSlideOverlayHtml({
          headerLabelVi: params.script.headerLabelVi,
          palette,
          mascotUri,
          brandLabel,
          hasLiveMemeUnderlay: false,
          isBlankTransition: true,
        }),
        beatOverlayPng,
      );
      await this.renderBlankBeatClip(beatOverlayPng, beatClipMkv, 0.14);

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const wordWav = path.join(workDir, `word_${i}.wav`);
        const speech = await synthesizeDualVoiceWord({
          wordZh: item.exampleZh ? `${item.zh}。${item.exampleZh}` : item.zh,
          outWavPath: wordWav,
          tmpDir: workDir,
          rate: '-4%',
          gapSec: 0.18,
          tailPadSec: 0.36,
        });

        const preResolved = params.preResolvedMemes?.get(item.zh) ?? null;
        const meme: ResolvedMemeAsset | null =
          preResolved ??
          (await this.memeSource.resolveMeme({
            queryEn: item.memeQueryEn,
            // Keep the fallback grounded in the same hand-authored scene description.
            fallbackQueryEn: item.memeQueryEn,
            excludePaths: usedMemePaths,
            excludeSourceUrls: params.excludeMemeSourceUrls,
            // Search accurate topic photos/illustrations first (no off-topic reaction memes).
            preferStyle: 'topic',
          }));
        if (meme) {
          usedMemePaths.add(meme.filePath);
          resolvedMemes.push({
            zh: item.zh,
            source: meme.source,
            filePath: meme.filePath,
            query: meme.query,
            sourceUrl: meme.sourceUrl,
          });
        } else {
          resolvedMemes.push({ zh: item.zh, source: 'fallback-card' });
        }

        const overlayPng = path.join(workDir, `slide_${i}.png`);
        await this.renderTransparentOverlayPng(
          buildSlideOverlayHtml({
            headerLabelVi: params.script.headerLabelVi,
            palette,
            mascotUri,
            brandLabel,
            item,
            stepIndex: i,
            totalSteps: items.length,
            hasLiveMemeUnderlay: Boolean(meme),
          }),
          overlayPng,
        );

        // Lock exact frame-quantized duration (multiple of 1/30s) and pad audio to EXACT video duration -> 0ms drift!
        const rawDur = Math.max(2.1, speech.durationSec + 0.08);
        const exactDur = Math.ceil(rawDur * 30) / 30;

        const segMkv = path.join(workDir, `seg_${i}.mkv`);
        await this.composeWordSegment({
          overlayPngPath: overlayPng,
          audioWavPath: speech.audioPath,
          durationSec: exactDur,
          meme,
          outMp4Path: segMkv,
        });

        segmentVideos.push(segMkv);
        if (i < items.length - 1) {
          segmentVideos.push(beatClipMkv);
        }
      }

      // Concatenate via filter_complex (instead of `-c copy` AAC concat) to guarantee ZERO cumulative A/V drift!
      const mergedRawMkv = path.join(workDir, 'merged_raw.mkv');
      const concatArgs: string[] = ['-y'];
      for (const segPath of segmentVideos) {
        concatArgs.push('-i', segPath);
      }
      const concatStreams = segmentVideos.map((_, idx) => `[${idx}:v:0][${idx}:a:0]`).join('');
      concatArgs.push(
        '-filter_complex',
        `${concatStreams}concat=n=${segmentVideos.length}:v=1:a=1[vcat][acat]`,
        '-map',
        '[vcat]',
        '-map',
        '[acat]',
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
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'pcm_s16le',
        '-ar',
        '44100',
        '-ac',
        '2',
        mergedRawMkv,
      );
      await execFileAsync('ffmpeg', concatArgs, { shell: false, timeout: 90_000 });

      const totalDurationSec = await probeAudioDurationSec(mergedRawMkv);
      const mixedAudioPath = path.join(workDir, 'mixed_audio.m4a');
      await mixNarrationWithBgm({
        narrationPath: mergedRawMkv,
        bgmPath: this.resolveUpbeatBgmPath(),
        outAudioPath: mixedAudioPath,
        bgmVolume: 0.2,
        totalDurationSec,
      });

      // Mux final H.264 30fps Main L4.1 + AAC 44.1kHz faststart Reel
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-i',
          mergedRawMkv,
          '-i',
          mixedAudioPath,
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c:v',
          'copy',
          '-c:a',
          'copy',
          '-movflags',
          '+faststart',
          '-shortest',
          params.outputVideoPath,
        ],
        { shell: false, timeout: 45_000 },
      );

      return {
        outputVideoPath: params.outputVideoPath,
        durationSec: totalDurationSec,
        wordCount: items.length,
        resolvedMemes,
      };
    } finally {
      if (fs.existsSync(workDir)) {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  }

  private async renderBlankBeatClip(
    overlayPngPath: string,
    outMp4Path: string,
    durationSec: number,
  ): Promise<void> {
    const exactDur = (Math.max(3, Math.round(durationSec * 30)) / 30).toFixed(4);
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-loop',
        '1',
        '-framerate',
        '30',
        '-i',
        overlayPngPath,
        '-f',
        'lavfi',
        '-t',
        exactDur,
        '-i',
        'anullsrc=channel_layout=stereo:sample_rate=44100',
        '-t',
        exactDur,
        '-r',
        '30',
        '-vf',
        'scale=1080:1920,format=yuv420p',
        '-af',
        `apad=whole_dur=${exactDur},atrim=0:${exactDur},asetpts=PTS-STARTPTS`,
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
        'pcm_s16le',
        '-ar',
        '44100',
        '-ac',
        '2',
        outMp4Path,
      ],
      { shell: false, timeout: 30_000 },
    );
  }

  private async composeWordSegment(params: {
    overlayPngPath: string;
    audioWavPath: string;
    durationSec: number;
    meme: ResolvedMemeAsset | null;
    outMp4Path: string;
  }): Promise<void> {
    const dur = params.durationSec.toFixed(4);
    const args: string[] = ['-y'];

    if (params.meme && fs.existsSync(params.meme.filePath)) {
      // Base canvas (warm cream 1080x1920) -> overlay looping meme/GIF scaled into MEME_BOX -> overlay transparent slide PNG
      args.push(
        '-f',
        'lavfi',
        '-t',
        dur,
        '-i',
        `color=c=#FBF9F4:s=1080x1920:r=30`,
      );

      if (params.meme.isAnimated) {
        if (path.extname(params.meme.filePath).toLowerCase() === '.gif') {
          args.push('-ignore_loop', '0', '-i', params.meme.filePath);
        } else {
          args.push('-stream_loop', '-1', '-i', params.meme.filePath);
        }
      } else {
        args.push('-loop', '1', '-i', params.meme.filePath);
      }

      args.push('-loop', '1', '-framerate', '30', '-i', params.overlayPngPath);
      args.push('-i', params.audioWavPath);

      const filterComplex = [
        `[1:v]scale=${MEME_BOX.size}:${MEME_BOX.size}:force_original_aspect_ratio=increase,crop=${MEME_BOX.size}:${MEME_BOX.size},fps=30,setsar=1[meme]`,
        `[0:v][meme]overlay=${MEME_BOX.x}:${MEME_BOX.y}:shortest=1[withmeme]`,
        `[withmeme][2:v]overlay=0:0:shortest=1,format=yuv420p,setpts=PTS-STARTPTS[vout]`,
        // Pad audio with exact silence to match video duration to the sample -> ZERO A/V sync drift!
        `[3:a]aresample=44100,apad=whole_dur=${dur},atrim=0:${dur},asetpts=PTS-STARTPTS[aout]`,
      ].join(';');

      args.push(
        '-filter_complex',
        filterComplex,
        '-map',
        '[vout]',
        '-map',
        '[aout]',
      );
    } else {
      args.push('-loop', '1', '-framerate', '30', '-i', params.overlayPngPath);
      args.push('-i', params.audioWavPath);
      args.push(
        '-vf',
        'scale=1080:1920,format=yuv420p,setpts=PTS-STARTPTS',
        '-af',
        `aresample=44100,apad=whole_dur=${dur},atrim=0:${dur},asetpts=PTS-STARTPTS`,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
      );
    }

    args.push(
      '-t',
      dur,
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
      'pcm_s16le',
      '-ar',
      '44100',
      '-ac',
      '2',
      params.outMp4Path,
    );

    await execFileAsync('ffmpeg', args, { shell: false, timeout: 45_000 });
  }
}
