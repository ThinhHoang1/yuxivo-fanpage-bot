import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium, type Browser } from 'playwright-core';
import type { BotConfig } from '../config/env.js';
import { escapeFfmpegFilterPath, escapeHtml, sanitizeAssText } from '../core/security.js';
import { detectChromiumExecutable } from './card-renderer.js';
import {
  CHINESE_FEMALE_VOICE,
  mixNarrationWithBgm,
  synthesizeTimedListeningTrack,
  type TimedSpeechSegment,
} from './chinese-tts.js';
import { buildKaraokeHanziAss } from './story-podcast-reel-studio.js';
import { formatAssTime, wrapSubtitleLine } from './subtitle-ass.js';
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
  /** ASS &HAABBGGRR active karaoke spoken Hanzi color (high-contrast on warm paper) */
  karaokePrimaryAss: string;
  /** ASS &HAABBGGRR unspoken preview Hanzi color */
  karaokeSecondaryAss: string;
  /** ASS &HAABBGGRR Pinyin color */
  pinyinAss: string;
  /** ASS &HAABBGGRR Vietnamese meaning color */
  viAss: string;
  /** CSS gradient for live 28-bar voice equalizer & smooth progress bar */
  accentGradCss: string;
  sweaterHex: string;
}

const LISTENING_PALETTES: Record<ListeningPaletteId, ListeningPalette> = {
  'forest-sage': {
    bandBg: '#1F4432',
    bandAccent: '#163325',
    karaokePrimaryAss: '&H00487206&', // Rich Forest Emerald (#067248)
    karaokeSecondaryAss: '&H00A2A8B2&', // Soft Warm Stone (#B2A8A2)
    pinyinAss: '&H000953B4&', // Warm Honey-Amber (#B45309)
    viAss: '&H0017191C&', // Deep Charcoal (#1C1917)
    accentGradCss: 'linear-gradient(90deg, #047857 0%, #10B981 52%, #F59E0B 100%)',
    sweaterHex: '#10B981',
  },
  'jade-pine': {
    bandBg: '#174A3E',
    bandAccent: '#10362D',
    karaokePrimaryAss: '&H00577804&', // Deep Jade (#047857)
    karaokeSecondaryAss: '&H00A3AAA4&',
    pinyinAss: '&H00065FC2&', // Warm Amber (#C25F06)
    viAss: '&H00111827&',
    accentGradCss: 'linear-gradient(90deg, #065F46 0%, #14B8A6 55%, #F59E0B 100%)',
    sweaterHex: '#0D9488',
  },
  'deep-teal': {
    bandBg: '#164556',
    bandAccent: '#0F323F',
    karaokePrimaryAss: '&H006E760F&', // Deep Teal (#0F766E)
    karaokeSecondaryAss: '&H00A4AAB0&',
    pinyinAss: '&H000953B4&',
    viAss: '&H000F172A&',
    accentGradCss: 'linear-gradient(90deg, #0E7490 0%, #06B6D4 52%, #F59E0B 100%)',
    sweaterHex: '#0284C7',
  },
  'warm-espresso': {
    bandBg: '#463225',
    bandAccent: '#332319',
    karaokePrimaryAss: '&H00065AB4&', // Rich Terracotta Amber (#B45A06)
    karaokeSecondaryAss: '&H00A3A8B0&',
    pinyinAss: '&H00487206&',
    viAss: '&H001C1917&',
    accentGradCss: 'linear-gradient(90deg, #B45309 0%, #F59E0B 55%, #10B981 100%)',
    sweaterHex: '#D97706',
  },
};

const PALETTE_KEYS = Object.keys(LISTENING_PALETTES) as ListeningPaletteId[];

// 1080x1920 responsive listening canvas geometry
const TOP_BAND_H = 440;
const BOTTOM_BAND_H = 440;
const PAPER_H = 1920 - TOP_BAND_H - BOTTOM_BAND_H; // 1040px (y: 440..1480)

const TEXT_CENTER_Y = 755; // Big editorial karaoke block centered cleanly on paper
const PROG_BOX = {
  x: 140,
  y: 988,
  width: 800,
  height: 12,
};
const MASCOT_BOX = {
  x: 42,
  baseY: 1112,
  width: 400,
  height: 380,
};
const WAVE_BOX = {
  x: 468,
  y: 1186,
  width: 540,
  height: 156,
};

type MascotPose = 'idle' | 'talk1' | 'talk2' | 'blink';

function fileToDataUri(filePath: string, mime: string): string {
  if (!fs.existsSync(filePath)) return '';
  return `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`;
}

function formatClockMmSs(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Computes mutually-exclusive FFmpeg `enable` expressions for the 4 Yuxivo Panda poses
 * (idle, talk1, talk2, blink) plus a rhythmic voice-synced head-bobbing `y` expression
 * so the mascot visibly talks, blinks, and bounces in lockstep with speech!
 */
export function buildMascotAnimationExprs(
  timings: TimedSpeechSegment[],
  baseY = MASCOT_BOX.baseY,
): {
  speakExpr: string;
  enIdle: string;
  enTalk1: string;
  enTalk2: string;
  enBlink: string;
  mascotYExpr: string;
} {
  const speakIntervals = timings.map(
    (seg) => `between(t,${Math.max(0, seg.startSec).toFixed(3)},${seg.endSec.toFixed(3)})`,
  );
  const speakExpr = speakIntervals.length > 0 ? `(${speakIntervals.join('+')})` : '0';
  const blinkCond = `lt(mod(t,2.9),0.14)`;
  const notBlink = `not(${blinkCond})`;
  const phase = `floor(mod(t*6.8,4))`;

  const enBlink = blinkCond;
  const enTalk1 = `${notBlink}*gt(${speakExpr},0)*(eq(${phase},0)+eq(${phase},2))`;
  const enTalk2 = `${notBlink}*gt(${speakExpr},0)*eq(${phase},1)`;
  const enIdle = `${notBlink}*(eq(${speakExpr},0)+gt(${speakExpr},0)*eq(${phase},3))`;

  // Lively bounce when speaking, calm soft breath when listening/paused
  const mascotYExpr = `${baseY}+if(gt(${speakExpr},0),-10*abs(sin(t*7.4)),-3*sin(t*2.4))`;

  return { speakExpr, enIdle, enTalk1, enTalk2, enBlink, mascotYExpr };
}

/**
 * Generates live 30fps ASS overlays for ListeningReel:
 *   - Character-by-character Hanzi karaoke sweep (`\kf`) + smooth cubic slide-up entrance
 *   - Crisp Honey-Amber Pinyin & Charcoal Vietnamese auto-flowed with zero collision
 *   - Pulsing live ON-AIR emerald dot + ticking timecode & phrase counter (`00:05 / 00:18 • Câu 03/08`)
 */
export function buildListeningReelAss(params: {
  phrases: ListeningPhraseItem[];
  timings: TimedSpeechSegment[];
  totalDurationSec: number;
  palette: ListeningPalette;
  hskLevel: number;
}): string {
  const { phrases, timings, totalDurationSec, palette, hskLevel } = params;
  const totalClock = formatClockMmSs(totalDurationSec);
  const totalCount = String(phrases.length).padStart(2, '0');
  const metaY = TOP_BAND_H + 54;

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: ListenHanzi,Microsoft YaHei,78,${palette.karaokePrimaryAss},${palette.karaokeSecondaryAss},&H00F8F4EC,&H281C1917,-1,0,0,0,100,100,2.2,0,1,2.2,1.2,5,80,80,0,1
Style: MetaLeft,Segoe UI,25,&H00374151,&H00374151,&H00F8F4EC,&H00000000,-1,0,0,0,100,100,0.6,0,1,0,0,4,80,80,0,1
Style: MetaRight,Segoe UI,25,&H004B5563,&H004B5563,&H00F8F4EC,&H00000000,-1,0,0,0,100,100,0.4,0,1,0,0,6,80,80,0,1
Style: LiveDot,Segoe UI,20,&H0081B910,&H0081B910,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`;

  const events: string[] = [];

  // 1. Live pulsing ON-AIR dot + status label on paper top-left
  const dotCircle = 'm 7 0 b 11 0 14 3 14 7 b 14 11 11 14 7 14 b 3 14 0 11 0 7 b 0 3 3 0 7 0';
  const pulsePeriod = 1.2;
  for (let t = 0; t < totalDurationSec; t += pulsePeriod) {
    const segEnd = Math.min(totalDurationSec, t + pulsePeriod);
    const halfMs = Math.round(((segEnd - t) * 1000) / 2);
    events.push(
      `Dialogue: 4,${formatAssTime(t)},${formatAssTime(segEnd)},LiveDot,,0,0,0,,{\\an5\\pos(96,${metaY})\\1c&H0081B910&\\alpha&H08&\\t(0,${halfMs},\\alpha&HA5&\\fscx80\\fscy80)\\t(${halfMs},${halfMs * 2},\\alpha&H08&\\fscx110\\fscy110)\\p1}${dotCircle}`,
    );
  }
  events.push(
    `Dialogue: 4,0:00:00.00,${formatAssTime(totalDurationSec)},MetaLeft,,0,0,0,,{\\an4\\pos(118,${metaY})}${sanitizeAssText(`ĐANG PHÁT • HSK ${hskLevel}`)}`,
  );

  // 2. Per-phrase karaoke Hanzi + Pinyin + Vietnamese with smooth kinetic slide-up & pop
  for (let i = 0; i < timings.length && i < phrases.length; i++) {
    const phrase = phrases[i];
    const seg = timings[i];
    const nextSeg = timings[i + 1];
    const showStart = i === 0 ? 0 : Math.max(0, seg.startSec - 0.06);
    const showEnd = nextSeg
      ? Math.max(seg.endSec, nextSeg.startSec - 0.08)
      : totalDurationSec;

    const zhChars = Array.from(phrase.zh).length;
    const zhFontSize = zhChars <= 6 ? 88 : zhChars <= 10 ? 74 : 62;
    const karaokeZh = buildKaraokeHanziAss(phrase.zh, seg.durationSec);
    const wrappedPinyin = sanitizeAssText(wrapSubtitleLine(phrase.pinyin, 36, 2));
    const wrappedVi = sanitizeAssText(wrapSubtitleLine(phrase.vi, 32, 2));

    const combinedText = [
      `{\\an5\\move(540,${TEXT_CENTER_Y + 24},540,${TEXT_CENTER_Y},0,210)\\fscx105\\fscy105\\t(0,210,\\fscx100\\fscy100)\\fad(130,80)\\fs${zhFontSize}}${karaokeZh}`,
      `{\\fnSegoe UI\\fs41\\b1\\1c${palette.pinyinAss}\\2c${palette.pinyinAss}\\bord0\\shad0}${wrappedPinyin}`,
      `{\\fnSegoe UI\\fs47\\b1\\1c${palette.viAss}\\2c${palette.viAss}\\bord0\\shad0}${wrappedVi}`,
    ].join('\\N');

    events.push(
      `Dialogue: 3,${formatAssTime(showStart)},${formatAssTime(showEnd)},ListenHanzi,,0,0,0,,${combinedText}`,
    );
  }

  // 3. Live ticking timecode + phrase counter (`00:04 / 00:16 • Câu 03/08`)
  const totalWholeSec = Math.ceil(totalDurationSec);
  for (let s = 0; s < totalWholeSec; s++) {
    const tickEnd = Math.min(totalDurationSec, s + 1);
    let phraseIdx = 0;
    for (let i = 0; i < timings.length; i++) {
      if (s + 0.15 >= timings[i].startSec) phraseIdx = i;
    }
    const label = `${formatClockMmSs(s)} / ${totalClock}  •  Câu ${String(phraseIdx + 1).padStart(2, '0')}/${totalCount}`;
    events.push(
      `Dialogue: 4,${formatAssTime(s)},${formatAssTime(tickEnd)},MetaRight,,0,0,0,,{\\an6\\pos(1000,${metaY})}${sanitizeAssText(label)}`,
    );
  }

  return `${header}\n${events.join('\n')}\n`;
}

function buildListeningBaseHtml(params: {
  palette: ListeningPalette;
  mascotUri: string;
}): string {
  const { palette } = params;
  const paperCss = buildCrumpledPaperCss();
  const idleDots = Array.from({ length: 28 }, () => `<span class="idle-dot"></span>`).join('');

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
    height: ${TOP_BAND_H}px;
    background:
      radial-gradient(circle at 20% 20%, rgba(255, 255, 255, 0.10) 0%, rgba(255, 255, 255, 0) 52%),
      linear-gradient(180deg, ${palette.bandBg} 0%, ${palette.bandAccent} 100%);
  }
  .paper-band {
    position: absolute;
    top: ${TOP_BAND_H}px;
    left: 0; right: 0;
    height: ${PAPER_H}px;
    ${paperCss}
    overflow: hidden;
    box-shadow: inset 0 10px 24px rgba(15, 23, 42, 0.08), inset 0 -10px 24px rgba(15, 23, 42, 0.08);
  }
  .paper-watermark {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    opacity: 0.04;
  }
  .paper-watermark img {
    width: 420px;
    height: 420px;
    object-fit: contain;
    filter: grayscale(100%);
  }
  .meta-divider {
    position: absolute;
    left: 76px;
    right: 76px;
    top: 96px;
    height: 2px;
    background: linear-gradient(90deg, rgba(28,25,23,0) 0%, rgba(28,25,23,0.10) 15%, rgba(28,25,23,0.10) 85%, rgba(28,25,23,0) 100%);
  }
  .prog-track {
    position: absolute;
    left: ${PROG_BOX.x}px;
    top: ${PROG_BOX.y - TOP_BAND_H}px;
    width: ${PROG_BOX.width}px;
    height: ${PROG_BOX.height}px;
    border-radius: 999px;
    background: rgba(28, 25, 23, 0.11);
  }
  .wave-card {
    position: absolute;
    left: ${WAVE_BOX.x - 16}px;
    top: ${WAVE_BOX.y - TOP_BAND_H - 12}px;
    width: ${WAVE_BOX.width + 32}px;
    height: ${WAVE_BOX.height + 24}px;
    border-radius: 28px;
    background: rgba(255, 255, 255, 0.56);
    border: 2px solid rgba(28, 25, 23, 0.08);
    box-shadow: 0 12px 26px rgba(28, 25, 23, 0.06);
  }
  .wave-baseline {
    position: absolute;
    left: ${WAVE_BOX.x}px;
    top: ${WAVE_BOX.y - TOP_BAND_H + Math.round(WAVE_BOX.height / 2) - 5}px;
    width: ${WAVE_BOX.width}px;
    height: 10px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 8px;
    opacity: 0.24;
  }
  .idle-dot {
    width: 10px;
    height: 10px;
    border-radius: 999px;
    background: #1C1917;
  }
  .bottom-band {
    position: absolute;
    bottom: 0; left: 0; right: 0;
    height: ${BOTTOM_BAND_H}px;
    background:
      radial-gradient(circle at 80% 80%, rgba(255, 255, 255, 0.08) 0%, rgba(255, 255, 255, 0) 55%),
      linear-gradient(0deg, ${palette.bandBg} 0%, ${palette.bandAccent} 100%);
  }
</style>
</head>
<body>
  <div class="canvas">
    <div class="top-band"></div>
    <div class="paper-band">
      ${params.mascotUri ? `<div class="paper-watermark"><img src="${params.mascotUri}" alt="" /></div>` : ''}
      <div class="meta-divider"></div>
      <div class="prog-track"></div>
      <div class="wave-card"></div>
      <div class="wave-baseline">${idleDots}</div>
    </div>
    <div class="bottom-band"></div>
  </div>
</body>
</html>`;
}

function buildHeaderFooterOverlayHtml(params: {
  headerTitleVi: string;
  headerSubtitleVi: string;
  levelBadge: string;
  palette: ListeningPalette;
  mascotUri: string;
}): string {
  const headphonesSvg = `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3z"/><path d="M3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/></svg>`;
  const mascotHtml = params.mascotUri
    ? `<img class="pill-icon" src="${params.mascotUri}" alt="Yuxivo" />`
    : `<span class="pill-dot"></span>`;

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
    overflow: hidden;
    font-family: "Be Vietnam Pro", "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .top-content {
    position: absolute;
    top: 0; left: 0; right: 0;
    height: ${TOP_BAND_H}px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-end;
    padding: 0 56px 52px;
    gap: 14px;
    text-align: center;
  }
  .level-pill {
    display: inline-flex;
    align-items: center;
    gap: 11px;
    padding: 9px 24px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.14);
    border: 1.5px solid rgba(255, 255, 255, 0.26);
    color: rgba(255, 255, 255, 0.95);
    font-size: 24px;
    font-weight: 800;
    letter-spacing: 0.6px;
  }
  .pill-icon {
    width: 28px;
    height: 28px;
    border-radius: 7px;
    object-fit: contain;
  }
  .pill-dot {
    width: 12px;
    height: 12px;
    border-radius: 999px;
    background: #34D399;
  }
  .header-title {
    color: #FBF9F4;
    font-size: 56px;
    font-weight: 900;
    letter-spacing: 1.1px;
    line-height: 1.16;
    text-shadow: 0 4px 14px rgba(0, 0, 0, 0.28);
  }
  .header-sub {
    color: rgba(251, 249, 244, 0.88);
    font-size: 36px;
    font-weight: 600;
    line-height: 1.3;
  }
  .bottom-content {
    position: absolute;
    bottom: 0; left: 0; right: 0;
    height: ${BOTTOM_BAND_H}px;
    background:
      radial-gradient(circle at 80% 80%, rgba(255, 255, 255, 0.08) 0%, rgba(255, 255, 255, 0) 55%),
      linear-gradient(0deg, ${params.palette.bandBg} 0%, ${params.palette.bandAccent} 100%);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-start;
    padding-top: 52px;
    gap: 14px;
    text-align: center;
  }
  .cta-pill {
    display: inline-flex;
    align-items: center;
    gap: 12px;
    padding: 12px 28px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.13);
    border: 1.5px solid rgba(255, 255, 255, 0.22);
    color: #FBF9F4;
    font-size: 30px;
    font-weight: 800;
  }
  .bottom-sub {
    color: rgba(251, 249, 244, 0.76);
    font-size: 24px;
    font-weight: 600;
  }
</style>
</head>
<body>
  <div class="top-content">
    <div class="level-pill">${mascotHtml}<span>${escapeHtml(params.levelBadge)}</span></div>
    <div class="header-title">${escapeHtml(params.headerTitleVi)}</div>
    <div class="header-sub">${escapeHtml(params.headerSubtitleVi)}</div>
  </div>
  <div class="bottom-content">
    <div class="cta-pill">${headphonesSvg}<span>Nghe lại 2 lần để tai quen phản xạ nhé!</span></div>
    <div class="bottom-sub">Lưu bài về ôn cùng Học Tiếng Trung cùng Yuxivo</div>
  </div>
</body>
</html>`;
}

function buildMascotSpriteHtml(pose: MascotPose, sweaterHex: string): string {
  const headTransform =
    pose === 'talk1'
      ? 'rotate(2.4 190 190) translate(0 -3)'
      : pose === 'talk2'
        ? 'rotate(-2.2 190 190) translate(0 -5)'
        : '';

  const pawTransform =
    pose === 'talk2'
      ? 'translate(4 -16) rotate(-36 312 272)'
      : pose === 'talk1'
        ? 'translate(2 -8) rotate(-29 312 272)'
        : 'rotate(-22 312 272)';

  const eyesSvg =
    pose === 'blink'
      ? `
        <path d="M128 172 Q146 154 164 172" fill="none" stroke="#FFFFFF" stroke-width="8" stroke-linecap="round"/>
        <path d="M216 172 Q234 154 252 172" fill="none" stroke="#FFFFFF" stroke-width="8" stroke-linecap="round"/>
      `
      : `
        <circle cx="152" cy="162" r="10.5" fill="#FFFFFF"/>
        <circle cx="139" cy="179" r="4.5" fill="#FFFFFF" opacity="0.88"/>
        <circle cx="228" cy="162" r="10.5" fill="#FFFFFF"/>
        <circle cx="241" cy="179" r="4.5" fill="#FFFFFF" opacity="0.88"/>
      `;

  const mouthSvg =
    pose === 'talk1'
      ? `
        <ellipse cx="190" cy="222" rx="16" ry="13" fill="#991B1B" stroke="#1C1917" stroke-width="6"/>
        <ellipse cx="190" cy="228" rx="9" ry="5" fill="#FB7185"/>
      `
      : pose === 'talk2'
        ? `
          <path d="M166 212 Q190 210 214 212 Q212 242 190 242 Q168 242 166 212 Z" fill="#991B1B" stroke="#1C1917" stroke-width="6" stroke-linejoin="round"/>
          <path d="M175 231 Q190 223 205 231 Q198 240 190 240 Q182 240 175 231 Z" fill="#FB7185"/>
        `
        : `<path d="M168 214 Q190 234 212 214" fill="none" stroke="#1C1917" stroke-width="7" stroke-linecap="round"/>`;

  const soundWavesSvg =
    pose === 'talk1'
      ? `
        <path d="M336 146 Q356 174 336 202" fill="none" stroke="#10B981" stroke-width="7" stroke-linecap="round" opacity="0.85"/>
      `
      : pose === 'talk2'
        ? `
          <path d="M336 146 Q356 174 336 202" fill="none" stroke="#10B981" stroke-width="7" stroke-linecap="round" opacity="0.9"/>
          <path d="M356 130 Q384 174 356 218" fill="none" stroke="#F59E0B" stroke-width="7" stroke-linecap="round" opacity="0.88"/>
          <circle cx="352" cy="96" r="7" fill="#F59E0B"/>
          <path d="M358 96 L358 66 L378 60 L378 86" fill="none" stroke="#F59E0B" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"/>
          <circle cx="372" cy="88" r="7" fill="#F59E0B"/>
        `
        : '';

  const earCupGlow =
    pose === 'talk1' || pose === 'talk2' ? '#FBBF24' : '#F59E0B';

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${MASCOT_BOX.width}px;
    height: ${MASCOT_BOX.height}px;
    background: transparent;
    overflow: hidden;
  }
  svg {
    width: 100%;
    height: 100%;
    filter: drop-shadow(0 12px 20px rgba(15, 23, 42, 0.16));
  }
</style>
</head>
<body>
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 380">
    <!-- Cozy sweater shoulders -->
    <path d="M52 378 C64 294 116 268 190 268 C264 268 316 294 328 378 Z" fill="${sweaterHex}" stroke="#1C1917" stroke-width="8" stroke-linejoin="round"/>
    <path d="M148 272 Q190 304 232 272" fill="none" stroke="#ECFDF5" stroke-width="8" stroke-linecap="round"/>

    <!-- Expressive waving paw -->
    <g transform="${pawTransform}">
      <ellipse cx="312" cy="296" rx="34" ry="26" fill="#1C1917"/>
      <ellipse cx="310" cy="294" rx="14" ry="10" fill="#FDA4AF" opacity="0.75"/>
    </g>

    <!-- Animated head group -->
    <g transform="translate(0 24) ${headTransform}">
      <!-- Headphones band -->
      <path d="M74 176 C74 72 306 72 306 176" fill="none" stroke="${earCupGlow}" stroke-width="18" stroke-linecap="round"/>
      <path d="M74 176 C74 72 306 72 306 176" fill="none" stroke="#1C1917" stroke-width="5" stroke-linecap="round" opacity="0.22"/>
      <!-- Panda ears -->
      <circle cx="110" cy="112" r="34" fill="#1C1917"/>
      <circle cx="270" cy="112" r="34" fill="#1C1917"/>
      <circle cx="110" cy="112" r="15" fill="#44403C"/>
      <circle cx="270" cy="112" r="15" fill="#44403C"/>
      <!-- Round Panda head -->
      <ellipse cx="190" cy="176" rx="108" ry="94" fill="#FFFFFF" stroke="#1C1917" stroke-width="8"/>
      <!-- Headphones ear cups -->
      <rect x="58" y="146" width="30" height="66" rx="15" fill="${earCupGlow}" stroke="#1C1917" stroke-width="7"/>
      <rect x="292" y="146" width="30" height="66" rx="15" fill="${earCupGlow}" stroke="#1C1917" stroke-width="7"/>
      <!-- Eye patches & animated eyes -->
      <ellipse cx="146" cy="170" rx="28" ry="34" transform="rotate(-12 146 170)" fill="#1C1917"/>
      <ellipse cx="234" cy="170" rx="28" ry="34" transform="rotate(12 234 170)" fill="#1C1917"/>
      ${eyesSvg}
      <!-- Rosy blush cheeks -->
      <ellipse cx="108" cy="206" rx="17" ry="10" fill="#FDA4AF" opacity="0.86"/>
      <ellipse cx="272" cy="206" rx="17" ry="10" fill="#FDA4AF" opacity="0.86"/>
      <!-- Nose & animated mouth -->
      <ellipse cx="190" cy="196" rx="13" ry="9" fill="#1C1917"/>
      ${mouthSvg}
      <!-- Signature golden leaf on ear -->
      <path d="M276 74 C298 54 322 56 322 60 C322 66 314 90 292 100 C278 106 268 96 270 84 Z" fill="#FDE047" stroke="#1C1917" stroke-width="5"/>
      <!-- Live talking sound arcs & musical notes -->
      ${soundWavesSvg}
    </g>
  </svg>
</body>
</html>`;
}

function buildWaveformBarMaskHtml(width: number, height: number, barCount = 28): string {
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
    padding: 8px 8px;
  }
  .bar {
    width: 11px;
    height: 100%;
    border-radius: 999px;
    background: #FFFFFF;
  }
</style>
</head>
<body><div class="grid">${bars}</div></body>
</html>`;
}

function buildGradientFillHtml(
  width: number,
  height: number,
  gradientCss: string,
  withBrightHead = false,
): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${width}px;
    height: ${height}px;
    background: transparent;
    overflow: hidden;
  }
  .fill {
    position: relative;
    width: ${width}px;
    height: ${height}px;
    border-radius: ${withBrightHead ? '999px' : '0px'};
    background: ${gradientCss};
  }
  .head {
    position: absolute;
    right: 0; top: 0;
    width: 18px;
    height: 100%;
    border-radius: 999px;
    background: #FEF3C7;
  }
</style>
</head>
<body><div class="fill">${withBrightHead ? '<div class="head"></div>' : ''}</div></body>
</html>`;
}

export interface RenderListeningReelResult {
  outputVideoPath: string;
  durationSec: number;
  phraseCount: number;
  timings: TimedSpeechSegment[];
}

/**
 * Renders a lively, responsive 1080x1920 30fps "30-Second Chinese Listening Practice" Reel:
 *   - Animated talking, blinking, head-bobbing Yuxivo Panda mascot lip-synced to Mandarin narration
 *   - 28-bar multi-tone gradient voice equalizer driven directly by speech amplitude (zero flat clipping)
 *   - Character-by-character ASS `\kf` karaoke Hanzi highlight + kinetic Pinyin & Vietnamese
 *   - Butter-smooth 30fps continuous gradient progress bar + live ticking timer & pulsing ON-AIR dot
 *   - 100% Zero-AI-Label pure HTML/SVG + FFmpeg + ASS pipeline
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
    const levelBadge = `HỌC TIẾNG TRUNG CÙNG ${this.config.brand.name.toUpperCase()} • HSK ${params.script.hskLevel}`;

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

      // 3. Render base paper backdrop + animated header/footer + 4 talking/blinking panda poses + equalizer/progress assets
      const baseBgPath = path.join(workDir, 'base_bg.png');
      const hudOverlayPath = path.join(workDir, 'hud_overlay.png');
      const mascotIdlePath = path.join(workDir, 'mascot_idle.png');
      const mascotTalk1Path = path.join(workDir, 'mascot_talk1.png');
      const mascotTalk2Path = path.join(workDir, 'mascot_talk2.png');
      const mascotBlinkPath = path.join(workDir, 'mascot_blink.png');
      const waveMaskPath = path.join(workDir, 'wave_mask.png');
      const waveGradPath = path.join(workDir, 'wave_grad.png');
      const progFillPath = path.join(workDir, 'prog_fill.png');

      await this.screenshotHtml(
        buildListeningBaseHtml({ palette, mascotUri }),
        baseBgPath,
        1080,
        1920,
        false,
      );
      await this.screenshotHtml(
        buildHeaderFooterOverlayHtml({
          headerTitleVi: params.script.headerTitleVi,
          headerSubtitleVi: params.script.headerSubtitleVi,
          levelBadge,
          palette,
          mascotUri,
        }),
        hudOverlayPath,
        1080,
        1920,
        true,
      );
      await this.screenshotHtml(
        buildMascotSpriteHtml('idle', palette.sweaterHex),
        mascotIdlePath,
        MASCOT_BOX.width,
        MASCOT_BOX.height,
        true,
      );
      await this.screenshotHtml(
        buildMascotSpriteHtml('talk1', palette.sweaterHex),
        mascotTalk1Path,
        MASCOT_BOX.width,
        MASCOT_BOX.height,
        true,
      );
      await this.screenshotHtml(
        buildMascotSpriteHtml('talk2', palette.sweaterHex),
        mascotTalk2Path,
        MASCOT_BOX.width,
        MASCOT_BOX.height,
        true,
      );
      await this.screenshotHtml(
        buildMascotSpriteHtml('blink', palette.sweaterHex),
        mascotBlinkPath,
        MASCOT_BOX.width,
        MASCOT_BOX.height,
        true,
      );
      await this.screenshotHtml(
        buildWaveformBarMaskHtml(WAVE_BOX.width, WAVE_BOX.height, 28),
        waveMaskPath,
        WAVE_BOX.width,
        WAVE_BOX.height,
        false,
      );
      await this.screenshotHtml(
        buildGradientFillHtml(WAVE_BOX.width, WAVE_BOX.height, palette.accentGradCss, false),
        waveGradPath,
        WAVE_BOX.width,
        WAVE_BOX.height,
        false,
      );
      await this.screenshotHtml(
        buildGradientFillHtml(PROG_BOX.width, PROG_BOX.height, palette.accentGradCss, true),
        progFillPath,
        PROG_BOX.width,
        PROG_BOX.height,
        true,
      );

      // 4. Write live 30fps karaoke ASS subtitles + ticking timecode + pulsing ON-AIR dot
      const assPath = path.join(workDir, 'listening_karaoke.ass');
      const assContent = buildListeningReelAss({
        phrases,
        timings: speech.timings,
        totalDurationSec: speech.totalDurationSec,
        palette,
        hskLevel: params.script.hskLevel,
      });
      fs.writeFileSync(assPath, assContent, 'utf8');
      const escapedAss = escapeFfmpegFilterPath(assPath);

      const anim = buildMascotAnimationExprs(speech.timings, MASCOT_BOX.baseY);

      // 5. Single-pass 30fps live FFmpeg composition:
      //    0: base_bg | 1: hud_overlay | 2: narrationWav (voice driver)
      //    3: wave_mask | 4: wave_grad | 5: prog_fill
      //    6: mascot_idle | 7: mascot_talk1 | 8: mascot_talk2 | 9: mascot_blink | 10: mixed_audio
      const durStr = speech.totalDurationSec.toFixed(3);
      const loopImg = (imgPath: string): string[] => [
        '-loop',
        '1',
        '-framerate',
        '30',
        '-t',
        durStr,
        '-i',
        imgPath,
      ];

      const ffmpegArgs: string[] = [
        '-y',
        ...loopImg(baseBgPath),
        ...loopImg(hudOverlayPath),
        '-i',
        narrationWav,
        ...loopImg(waveMaskPath),
        ...loopImg(waveGradPath),
        ...loopImg(progFillPath),
        ...loopImg(mascotIdlePath),
        ...loopImg(mascotTalk1Path),
        ...loopImg(mascotTalk2Path),
        ...loopImg(mascotBlinkPath),
        '-i',
        mixedAudioPath,
      ];

      const filterSteps: string[] = [
        // Base paper backdrop
        `[0:v]format=rgba[bg0]`,
        // Live 28-bar multi-tone gradient equalizer driven purely by Mandarin voice
        `[2:a]aformat=channel_layouts=mono,dynaudnorm=f=50:g=5:p=0.90,volume=1.40,showwaves=s=${WAVE_BOX.width}x${WAVE_BOX.height}:mode=cline:draw=full:rate=30:scale=sqrt:colors=0xFFFFFF,format=rgba,alphaextract[wamp]`,
        `[3:v]format=gray[wmask]`,
        `[wamp][wmask]blend=all_mode=multiply:shortest=1[walpha]`,
        `[4:v]format=rgba[wgrad]`,
        `[wgrad][walpha]alphamerge[wbars]`,
        `[bg0][wbars]overlay=${WAVE_BOX.x}:${WAVE_BOX.y}:shortest=1[v_wave]`,
        // Butter-smooth 30fps continuous gradient progress bar gliding 0% -> 100%
        `color=c=black@0.0:s=${PROG_BOX.width}x${PROG_BOX.height}:r=30:d=${durStr},format=rgba[progcanvas]`,
        `[progcanvas][5:v]overlay=x='-${PROG_BOX.width}+${PROG_BOX.width}*min(1,t/${durStr})':y=0:shortest=1[progbar]`,
        `[v_wave][progbar]overlay=${PROG_BOX.x}:${PROG_BOX.y}:shortest=1[v_prog]`,
        // Live talking, blinking, head-bobbing Yuxivo Panda mascot (mutually exclusive states!)
        `[v_prog][6:v]overlay=x=${MASCOT_BOX.x}:y='${anim.mascotYExpr}':enable='${anim.enIdle}':shortest=1[v_m1]`,
        `[v_m1][7:v]overlay=x=${MASCOT_BOX.x}:y='${anim.mascotYExpr}':enable='${anim.enTalk1}':shortest=1[v_m2]`,
        `[v_m2][8:v]overlay=x=${MASCOT_BOX.x}:y='${anim.mascotYExpr}':enable='${anim.enTalk2}':shortest=1[v_m3]`,
        `[v_m3][9:v]overlay=x=${MASCOT_BOX.x}:y='${anim.mascotYExpr}':enable='${anim.enBlink}':shortest=1[v_m4]`,
        // Overlay header & opaque bottom band on top so mascot shoulders tuck cleanly behind the bottom seam!
        `[v_m4][1:v]overlay=0:0:shortest=1[v_hud]`,
        // Burn live 30fps karaoke Hanzi + Pinyin + Vietnamese + ticking clock + pulsing ON-AIR dot
        `[v_hud]ass='${escapedAss}',format=yuv420p[vout]`,
      ];

      ffmpegArgs.push(
        '-filter_complex',
        filterSteps.join(';'),
        '-map',
        '[vout]',
        '-map',
        '10:a:0',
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
