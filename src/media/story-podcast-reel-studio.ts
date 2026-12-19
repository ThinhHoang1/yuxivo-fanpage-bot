import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium, type Browser } from 'playwright-core';
import type { BotConfig } from '../config/env.js';
import { escapeFfmpegFilterPath, escapeHtml, sanitizeAssText } from '../core/security.js';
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
import { formatAssTime, wrapCjkLine, wrapSubtitleLine } from './subtitle-ass.js';
import { getBestH264EncoderArgs } from './ffmpeg-hw.js';
import { buildCrumpledPaperCss } from './vocab-meme-reel-studio.js';

const execFileAsync = promisify(execFile);

export type StoryNarrator = 'female' | 'male';
export type PodcastSpeaker = 'panda' | 'duck';

export interface StoryBeatLine {
  zh: string;
  pinyin: string;
  vi: string;
  /** Which co-host delivers this line: Panda (male voice) or Duck (female voice) */
  speaker?: PodcastSpeaker;
  /** Highlights funny punchline / laughing moment in warm gold */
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
  /** Unique angle identifier stored in draft metadata so consecutive episodes never repeat the same premise */
  angleId?: string;
  /** Structural format (roleplay, debate, detective, culture-shock, role-reversal, comedy-story, deep-talk) */
  storyFormat?: string;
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

// 1080x1920 vertical Reels safe-zone geometry for the Duo Panda & Duck Podcast Studio
const CARD_BASE_Y = 424;
const CARD_HEIGHT = 532;
const EQ_BOX = {
  x: 160,
  relY: 374,
  width: 760,
  height: 84,
};
const PROG_BOX = {
  x: 130,
  relY: 476,
  width: 820,
  height: 10,
};
const TEXT_CENTER_Y = CARD_BASE_Y + 228; // Center of the 3-tier karaoke zone
const CARD_HEADER_Y = CARD_BASE_Y + 58; // Top status row inside the glass card

const STAGE_BOX = { x: 0, baseY: 1004, width: 1080, height: 576 };

type CharacterPose = 'idle' | 'smile_listen' | 'talk_a' | 'talk_b' | 'laugh_a' | 'laugh_b';
type DuoStageState =
  | 'idle'
  | 'panda_a'
  | 'panda_b'
  | 'duck_a'
  | 'duck_b'
  | 'panda_laugh_a'
  | 'panda_laugh_b'
  | 'duck_laugh_a'
  | 'duck_laugh_b';

function resolveLineSpeaker(line: StoryBeatLine, idx: number, defaultNarrator: StoryNarrator): PodcastSpeaker {
  if (line.speaker === 'panda' || line.speaker === 'duck') return line.speaker;
  // Default alternation so legacy single-narrator scripts still become lively 2-host banter
  const startWithDuck = defaultNarrator === 'female';
  return (idx % 2 === 0) === startWithDuck ? 'duck' : 'panda';
}

function isFunnyLaughLine(line: StoryBeatLine): boolean {
  return /哈哈|呵呵|嘿嘿|笑死|好笑|逗/.test(line.zh);
}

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
 * Builds an ASS character-by-character `\kf` karaoke sequence for a Chinese sentence,
 * weighting natural punctuation pauses so the golden highlight sweeps smoothly in lockstep
 * with native Mandarin speech rhythm.
 */
export function buildKaraokeHanziAss(zh: string, durationSec: number): string {
  const wrapped = wrapCjkLine(zh, 13, 2);
  const lines = wrapped.split('\n');
  const sweepSec = Math.max(0.35, durationSec - 0.08);
  const totalCs = Math.max(30, Math.round(sweepSec * 100));

  const softPunct = new Set(['，', '、', ',', '·']);
  const hardPunct = new Set(['。', '！', '？', '：', '；', '.', '!', '?', ':', ';', '…']);
  const lightChars = new Set(['“', '”', '‘', '’', '「', '」', '《', '》', '"', "'", ' ', '—', '-']);

  type Token = { char: string; weight: number; lineBreakBefore: boolean };
  const tokens: Token[] = [];

  lines.forEach((line, lineIdx) => {
    const chars = Array.from(line);
    chars.forEach((ch, charIdx) => {
      const weight = lightChars.has(ch)
        ? 0.08
        : softPunct.has(ch)
          ? 0.72
          : hardPunct.has(ch)
            ? 0.92
            : 1.0;
      tokens.push({
        char: ch,
        weight,
        lineBreakBefore: lineIdx > 0 && charIdx === 0,
      });
    });
  });

  if (tokens.length === 0) return sanitizeAssText(zh);

  const totalWeight = tokens.reduce((sum, tk) => sum + tk.weight, 0) || 1;
  let allocated = 0;

  return tokens
    .map((tk, idx) => {
      const isLast = idx === tokens.length - 1;
      const rawCs = isLast
        ? Math.max(3, totalCs - allocated)
        : Math.max(2, Math.round((tk.weight / totalWeight) * totalCs));
      allocated += rawCs;
      const prefix = tk.lineBreakBefore ? '\\N' : '';
      return `${prefix}{\\kf${rawCs}}${sanitizeAssText(tk.char)}`;
    })
    .join('');
}

/**
 * Builds an FFmpeg per-frame `y` expression with crisp cubic ease-out spring-lift
 * on every new story beat transition (zero dead static snapping).
 */
export function buildBeatBounceYExpr(
  baseY: number,
  beatStarts: number[],
  liftPx = 18,
  durationSec = 0.2,
): string {
  const uniqueStarts = [...new Set(beatStarts.map((s) => Math.max(0, Number(s.toFixed(3)))))];
  if (uniqueStarts.length === 0) return String(baseY);
  const d = durationSec.toFixed(3);
  const terms = uniqueStarts.map((s) => {
    const start = s.toFixed(3);
    const end = (s + durationSec).toFixed(3);
    return `between(t,${start},${end})*pow(1-(t-${start})/${d},3)`;
  });
  return `${baseY}+${liftPx}*(${terms.join('+')})`;
}

/**
 * Generates the live 30fps ASS overlay for StoryPodcastReel:
 *   - Character-by-character Hanzi karaoke sweep (`\kf`) with highlight scale punch
 *   - Smooth slide-up + fade entrance (`\move` + `\fad`) on every sentence
 *   - Live ticking timecode (`00:12 / 00:58`) & beat counter (`05/20`)
 *   - Pulsing live ON-AIR indicator dot & animated `★ CAO TRÀO` twist tag
 */
export function buildStoryPodcastAss(params: {
  lines: StoryBeatLine[];
  timings: TimedSpeechSegment[];
  totalDurationSec: number;
  narrator: StoryNarrator;
}): string {
  const { lines, timings, totalDurationSec } = params;
  const totalClock = formatClockMmSs(totalDurationSec);
  const totalCount = String(lines.length).padStart(2, '0');

  // ASS colors are &HAABBGGRR (high-contrast warm editorial ink on cream stationery paper!)
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: KaraokeNormal,Microsoft YaHei,58,&H00065AB4,&H00A2A8B2,&H00FFFFFF,&H00000000,-1,0,0,0,100,100,1.2,0,1,1.0,0,5,110,110,0,1
Style: KaraokeHighlight,Microsoft YaHei,60,&H00065AB4,&H00A2A8B2,&H00FFFFFF,&H00000000,-1,0,0,0,100,100,1.4,0,1,1.2,0,5,110,110,0,1
Style: MetaRight,Segoe UI,24,&H004E5357,&H004E5357,&H00FFFFFF,&H00000000,-1,0,0,0,100,100,0.4,0,1,0.5,0,6,110,110,0,1
Style: TwistTag,Segoe UI,20,&H00FFFFFF,&H00FFFFFF,&H00065AB4,&H00065AB4,-1,0,0,0,100,100,0.8,0,3,8,0,5,110,110,0,1
Style: LiveDot,Segoe UI,20,&H00577804,&H00577804,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`;

  const events: string[] = [];

  // 1. Live pulsing ON-AIR emerald dot next to the narrator label inside paper header
  const pulsePeriod = 1.2;
  const dotCircle = 'm 7 0 b 11 0 14 3 14 7 b 14 11 11 14 7 14 b 3 14 0 11 0 7 b 0 3 3 0 7 0';
  for (let t = 0; t < totalDurationSec; t += pulsePeriod) {
    const segEnd = Math.min(totalDurationSec, t + pulsePeriod);
    const halfMs = Math.round(((segEnd - t) * 1000) / 2);
    events.push(
      `Dialogue: 4,${formatAssTime(t)},${formatAssTime(segEnd)},LiveDot,,0,0,0,,{\\an5\\pos(130,${CARD_HEADER_Y})\\1c&H0081B910&\\alpha&H10&\\t(0,${halfMs},\\alpha&HA8&\\fscx82\\fscy82)\\t(${halfMs},${halfMs * 2},\\alpha&H10&\\fscx108\\fscy108)\\p1}${dotCircle}`,
    );
  }

  // 2. Per-beat kinetic karaoke 3-tier block on warm cream paper
  for (let i = 0; i < timings.length && i < lines.length; i++) {
    const line = lines[i];
    const seg = timings[i];
    const nextSeg = timings[i + 1];
    const showStart = i === 0 ? 0 : Math.max(0, seg.startSec - 0.04);
    const showEnd = nextSeg ? Math.max(seg.endSec, nextSeg.startSec - 0.04) : totalDurationSec;
    const startTs = formatAssTime(showStart);
    const endTs = formatAssTime(showEnd);

    const zhChars = Array.from(line.zh).length;
    const zhFontSize = zhChars <= 9 ? 62 : zhChars <= 13 ? 56 : 50;
    const karaokeZh = buildKaraokeHanziAss(line.zh, seg.durationSec);
    const wrappedPinyin = sanitizeAssText(wrapSubtitleLine(line.pinyin, 40, 2));
    const wrappedVi = sanitizeAssText(wrapSubtitleLine(line.vi, 36, 3));

    const styleName = line.highlight ? 'KaraokeHighlight' : 'KaraokeNormal';
    const pinyinColor = '&H00487206&'; // Deep forest green (#067248) matching listening template
    const viColor = '&H0017191C&'; // Crisp charcoal ink (#1C1917)
    const highlightPunch = line.highlight
      ? '\\fscx105\\fscy105\\t(0,220,\\fscx100\\fscy100)'
      : '';

    const combinedText = [
      `{\\an5\\move(540,${TEXT_CENTER_Y + 14},540,${TEXT_CENTER_Y},0,180)\\fad(120,60)${highlightPunch}\\fs${zhFontSize}}${karaokeZh}`,
      `{\\fnSegoe UI\\fs34\\b1\\1c${pinyinColor}\\2c${pinyinColor}\\bord0.8\\3c&H00FFFFFF&}${wrappedPinyin}`,
      `{\\fnSegoe UI\\fs39\\b1\\1c${viColor}\\2c${viColor}\\bord0.8\\3c&H00FFFFFF&}${wrappedVi}`,
    ].join('\\N');

    events.push(`Dialogue: 3,${startTs},${endTs},${styleName},,0,0,0,,${combinedText}`);

    if (line.highlight) {
      events.push(
        `Dialogue: 4,${startTs},${endTs},TwistTag,,0,0,0,,{\\an5\\pos(580,${CARD_HEADER_Y})\\fscx86\\fscy86\\t(0,180,\\fscx100\\fscy100)\\fad(120,90)}★ CAO TRÀO`,
      );
    }
  }

  // 3. Live ticking timecode + beat progress counter (`00:14 / 00:58 • 05/20`)
  const totalWholeSec = Math.ceil(totalDurationSec);
  for (let s = 0; s < totalWholeSec; s++) {
    const tickEnd = Math.min(totalDurationSec, s + 1);
    let beatIdx = 0;
    for (let i = 0; i < timings.length; i++) {
      if (s + 0.15 >= timings[i].startSec) beatIdx = i;
    }
    const beatNum = String(beatIdx + 1).padStart(2, '0');
    const clockLabel = `${formatClockMmSs(s)} / ${totalClock}  •  ${beatNum}/${totalCount}`;
    events.push(
      `Dialogue: 4,${formatAssTime(s)},${formatAssTime(tickEnd)},MetaRight,,0,0,0,,{\\an6\\pos(964,${CARD_HEADER_Y})}${sanitizeAssText(clockLabel)}`,
    );
  }

  return `${header}\n${events.join('\n')}\n`;
}

function buildTopHudOverlayHtml(params: {
  genreBadge: string;
  hookBannerVi: string;
  narratorBadge: string;
  mascotUri: string;
  hskLevel?: number;
}): string {
  const mascotHtml = params.mascotUri
    ? `<img class="brand-icon" src="${params.mascotUri}" alt="Yuxivo" />`
    : `<span class="brand-dot"></span>`;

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
  .header-box {
    position: absolute;
    top: 148px;
    left: 64px;
    right: 64px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    text-align: center;
  }
  .top-pill {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 7px 20px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.14);
    border: 1.5px solid rgba(255, 255, 255, 0.22);
    color: #FFFFFF;
    font-size: 21px;
    font-weight: 800;
    letter-spacing: 0.7px;
  }
  .main-title {
    color: #FFFFFF;
    font-size: 48px;
    font-weight: 900;
    letter-spacing: 0.8px;
    line-height: 1.15;
    text-transform: uppercase;
  }
  .hook-sub {
    max-width: 900px;
    color: rgba(255, 248, 236, 0.9);
    font-size: 27px;
    font-weight: 600;
    line-height: 1.35;
  }
  .brand-footer {
    position: absolute;
    bottom: 242px;
    left: 0;
    right: 0;
    display: flex;
    justify-content: center;
  }
  .brand-pill {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 10px 24px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.14);
    border: 1.5px solid rgba(255, 255, 255, 0.2);
    color: rgba(255, 248, 236, 0.94);
    font-size: 23px;
    font-weight: 700;
  }
  .brand-icon {
    width: 28px;
    height: 28px;
    border-radius: 7px;
    object-fit: contain;
  }
  .brand-dot {
    width: 11px;
    height: 11px;
    border-radius: 999px;
    background: #34D399;
  }
</style>
</head>
<body>
  <div class="header-box">
    <div class="top-pill">${mascotHtml}<span>HỌC TIẾNG TRUNG CÙNG YUXIVO • HSK ${params.hskLevel ?? 2}</span></div>
    <div class="main-title">${escapeHtml(params.genreBadge.replace(/\s*•\s*HSK\s*\d+/i, ''))}</div>
    <div class="hook-sub">(${escapeHtml(params.hookBannerVi)})</div>
  </div>
  <div class="brand-footer">
    <div class="brand-pill">${mascotHtml}<span>${escapeHtml(params.narratorBadge)} • Luyện nghe tiếng Trung tự nhiên</span></div>
  </div>
</body>
</html>`;
}

function buildGlassCardBackdropHtml(params: {
  speaker: PodcastSpeaker;
  highlight: boolean;
  isMotivation?: boolean;
}): string {
  const { speaker, highlight, isMotivation } = params;
  const narratorText =
    speaker === 'panda'
      ? 'GẤU TRÚC ĐANG NÓI • GIỌNG NAM'
      : 'VỊT TRẮNG ĐANG NÓI • GIỌNG NỮ';
  const chipBg = speaker === 'panda' ? '#FFF7ED' : '#ECFDF5';
  const chipBorder = speaker === 'panda' ? '#F59E0B' : '#10B981';
  const chipText = speaker === 'panda' ? '#9A3412' : '#065F46';
  void highlight;
  void isMotivation;

  const idleDots = Array.from({ length: 36 }, () => `<span class="idle-bar"></span>`).join('');

  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1080px;
    height: ${CARD_HEIGHT}px;
    background: transparent;
    font-family: "Be Vietnam Pro", "Segoe UI", "Microsoft YaHei", sans-serif;
    overflow: hidden;
    -webkit-font-smoothing: antialiased;
  }
  .card {
    position: absolute;
    left: 64px;
    top: 12px;
    width: 952px;
    height: 504px;
    background: transparent;
  }
  .top-row {
    position: absolute;
    left: 36px;
    right: 36px;
    top: 24px;
    height: 44px;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .speaker-chip {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 7px 20px 7px 42px;
    border-radius: 999px;
    background: ${chipBg};
    border: 1.5px solid ${chipBorder};
    color: ${chipText};
    font-size: 20px;
    font-weight: 800;
    letter-spacing: 0.5px;
  }
  .divider {
    position: absolute;
    left: 36px;
    right: 36px;
    top: 82px;
    height: 1.5px;
    background: rgba(120, 113, 108, 0.22);
  }
  .eq-shell {
    position: absolute;
    left: ${EQ_BOX.x - 64 - 22}px;
    top: ${EQ_BOX.relY - 12 - 10}px;
    width: ${EQ_BOX.width + 44}px;
    height: ${EQ_BOX.height + 20}px;
    border-radius: 22px;
    background: rgba(255, 255, 255, 0.86);
    border: 2px solid rgba(214, 205, 193, 0.9);
    box-shadow: 0 6px 18px rgba(70, 50, 37, 0.06);
  }
  .eq-idle-rail {
    position: absolute;
    left: ${EQ_BOX.x - 64}px;
    top: ${EQ_BOX.relY - 12}px;
    width: ${EQ_BOX.width}px;
    height: ${EQ_BOX.height}px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 4px;
  }
  .idle-bar {
    width: 11px;
    height: 9px;
    border-radius: 999px;
    background: #D6D0C8;
  }
  .prog-track {
    position: absolute;
    left: ${PROG_BOX.x - 64}px;
    top: ${PROG_BOX.relY - 12}px;
    width: ${PROG_BOX.width}px;
    height: ${PROG_BOX.height}px;
    border-radius: 999px;
    background: #DFD8CE;
  }
</style>
</head>
<body>
  <div class="card">
    <div class="top-row">
      <div class="speaker-chip">${escapeHtml(narratorText)}</div>
    </div>
    <div class="divider"></div>
    <div class="eq-shell"></div>
    <div class="eq-idle-rail">${idleDots}</div>
    <div class="prog-track"></div>
  </div>
</body>
</html>`;
}

function buildEqBarMaskHtml(width: number, height: number, barCount = 36): string {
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
    padding: 4px 4px;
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

function buildGradientBarHtml(width: number, height: number, withBrightHead = false): string {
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
    background: linear-gradient(90deg, #067248 0%, #10B981 52%, #D97706 100%);
  }
  .head {
    position: absolute;
    right: 0;
    top: 0;
    width: 16px;
    height: 100%;
    border-radius: 999px;
    background: #FEF9C3;
  }
</style>
</head>
<body><div class="fill">${withBrightHead ? '<div class="head"></div>' : ''}</div></body>
</html>`;
}

function buildPodcastStudioBackdropHtml(params: {
  themeIndex: number;
  hskLevel: number;
  mascotUri?: string;
  genreBadge?: string;
  hookBannerVi?: string;
  narratorBadge?: string;
}): string {
  // Warm stationery cream-paper layout matching ListeningReelStudio (zero dark-neon "AI" vibe!)
  const themes = [
    { bandBg: '#463225', bandAccent: '#332319' }, // Warm Espresso (exact match to user's reference!)
    { bandBg: '#1F4432', bandAccent: '#163325' }, // Forest Sage
    { bandBg: '#463225', bandAccent: '#332319' }, // Warm Espresso (Motivation)
    { bandBg: '#174A3E', bandAccent: '#10362D' }, // Jade Pine
  ];
  const theme = themes[Math.abs(params.themeIndex) % themes.length];
  const paperCss = buildCrumpledPaperCss();
  const wmHtml = params.mascotUri
    ? `<img class="wm-logo" src="${params.mascotUri}" alt="" />`
    : '';
  const mascotHtml = params.mascotUri
    ? `<img class="brand-icon" src="${params.mascotUri}" alt="Yuxivo" />`
    : `<span class="brand-dot"></span>`;
  const cleanTitle = (params.genreBadge || 'PODCAST GẤU & VỊT').replace(/\s*•\s*HSK\s*\d+/i, '');

  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1080px;
    height: 1920px;
    background: ${theme.bandBg};
    overflow: hidden;
    position: relative;
    font-family: "Be Vietnam Pro", "Segoe UI", "Microsoft YaHei", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .top-band {
    position: absolute;
    top: 0; left: 0; right: 0; height: 416px;
    background: linear-gradient(180deg, ${theme.bandBg} 0%, ${theme.bandAccent} 100%);
    border-bottom: 5px solid rgba(0, 0, 0, 0.14);
  }
  .header-box {
    position: absolute;
    top: 148px;
    left: 64px;
    right: 64px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    text-align: center;
  }
  .top-pill {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 7px 20px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.14);
    border: 1.5px solid rgba(255, 255, 255, 0.22);
    color: #FFFFFF;
    font-size: 21px;
    font-weight: 800;
    letter-spacing: 0.7px;
  }
  .main-title {
    color: #FFFFFF;
    font-size: 48px;
    font-weight: 900;
    letter-spacing: 0.8px;
    line-height: 1.15;
    text-transform: uppercase;
  }
  .hook-sub {
    max-width: 900px;
    color: rgba(255, 248, 236, 0.9);
    font-size: 27px;
    font-weight: 600;
    line-height: 1.35;
  }
  .paper-sheet {
    position: absolute;
    top: 416px; left: 0; right: 0; height: 1172px;
    ${paperCss}
    overflow: hidden;
  }
  .wm-logo {
    position: absolute;
    left: 50%;
    top: 400px;
    width: 390px;
    height: 390px;
    transform: translate(-50%, -50%);
    opacity: 0.055;
    filter: grayscale(100%);
  }
  .bottom-band {
    position: absolute;
    bottom: 0; left: 0; right: 0; height: 332px;
    background: linear-gradient(180deg, ${theme.bandAccent} 0%, ${theme.bandBg} 100%);
    border-top: 5px solid rgba(0, 0, 0, 0.14);
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding-top: 28px;
  }
  .brand-pill {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 10px 24px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.14);
    border: 1.5px solid rgba(255, 255, 255, 0.2);
    color: rgba(255, 248, 236, 0.94);
    font-size: 23px;
    font-weight: 700;
  }
  .brand-icon { width: 28px; height: 28px; border-radius: 7px; object-fit: contain; }
  .brand-dot { width: 11px; height: 11px; border-radius: 999px; background: #34D399; }
</style>
</head>
<body>
  <div class="top-band">
    <div class="header-box">
      <div class="top-pill">${mascotHtml}<span>HỌC TIẾNG TRUNG CÙNG YUXIVO • HSK ${params.hskLevel}</span></div>
      <div class="main-title">${escapeHtml(cleanTitle)}</div>
      <div class="hook-sub">(${escapeHtml(params.hookBannerVi || '')})</div>
    </div>
  </div>
  <div class="paper-sheet">${wmHtml}</div>
  <div class="bottom-band">
    <div class="brand-pill">${mascotHtml}<span>${escapeHtml(params.narratorBadge || 'Gấu Trúc & Vịt Trắng')} • Luyện nghe tiếng Trung tự nhiên</span></div>
  </div>
</body>
</html>`;
}

function buildPandaSvgMarkup(pose: CharacterPose): string {
  const isLaugh = pose === 'laugh_a' || pose === 'laugh_b';
  const isLaughPeak = pose === 'laugh_b';
  const isSmileListen = pose === 'smile_listen';
  const isTalkA = pose === 'talk_a';
  const isTalkB = pose === 'talk_b';
  const headTilt = isLaughPeak
    ? 'rotate(-7 215 210)'
    : isLaugh
      ? 'rotate(-2 215 210)'
      : isTalkB
        ? 'rotate(4 215 210)'
        : isTalkA
          ? 'rotate(-1.5 215 210)'
          : 'rotate(0 215 210)';
  const eyesSvg =
    isLaugh || isSmileListen
      ? `
      <ellipse cx="164" cy="204" rx="34" ry="26" fill="#1E293B" transform="rotate(-12 164 204)"/>
      <ellipse cx="266" cy="204" rx="34" ry="26" fill="#1E293B" transform="rotate(12 266 204)"/>
      <path d="M148 206 Q164 188 180 206" fill="none" stroke="#FFFFFF" stroke-width="6.5" stroke-linecap="round"/>
      <path d="M250 206 Q266 188 282 206" fill="none" stroke="#FFFFFF" stroke-width="6.5" stroke-linecap="round"/>
    `
      : `
      <ellipse cx="164" cy="204" rx="34" ry="28" fill="#1E293B" transform="rotate(-10 164 204)"/>
      <ellipse cx="266" cy="204" rx="34" ry="28" fill="#1E293B" transform="rotate(10 266 204)"/>
      <circle cx="170" cy="199" r="10" fill="#FFFFFF"/>
      <circle cx="156" cy="212" r="4.5" fill="#FFFFFF"/>
      <circle cx="260" cy="199" r="10" fill="#FFFFFF"/>
      <circle cx="274" cy="212" r="4.5" fill="#FFFFFF"/>
    `;
  const mouthSvg = isLaughPeak
    ? `<path d="M188 244 Q215 294 242 244 Z" fill="#EF4444" stroke="#1E293B" stroke-width="5" stroke-linejoin="round"/>
       <path d="M198 265 Q215 276 232 265" fill="#FCA5A5"/>`
    : isLaugh
      ? `<path d="M194 247 Q215 280 236 247 Z" fill="#EF4444" stroke="#1E293B" stroke-width="5" stroke-linejoin="round"/>`
      : isTalkB
        ? `<ellipse cx="215" cy="257" rx="19" ry="15" fill="#F87171" stroke="#1E293B" stroke-width="5"/>`
        : isTalkA
          ? `<ellipse cx="215" cy="254" rx="13" ry="8" fill="#F87171" stroke="#1E293B" stroke-width="4.5"/>`
          : `<path d="M198 248 Q206 258 215 248 Q224 258 232 248" fill="none" stroke="#1E293B" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"/>`;
  const sparkleSvg = isLaughPeak
    ? `<g stroke="#F59E0B" stroke-width="5.5" stroke-linecap="round">
         <line x1="74" y1="122" x2="50" y2="106"/>
         <line x1="66" y1="154" x2="38" y2="154"/>
         <line x1="356" y1="122" x2="380" y2="106"/>
       </g>`
    : '';
  const pawSvg = isLaughPeak
    ? `<ellipse cx="118" cy="338" rx="34" ry="26" fill="#1E293B" transform="rotate(-34 118 338)"/>
       <ellipse cx="312" cy="338" rx="34" ry="26" fill="#1E293B" transform="rotate(34 312 338)"/>`
    : isLaugh
      ? `<ellipse cx="124" cy="350" rx="34" ry="26" fill="#1E293B" transform="rotate(-22 124 350)"/>
         <ellipse cx="306" cy="350" rx="34" ry="26" fill="#1E293B" transform="rotate(22 306 350)"/>`
      : isTalkB
        ? `<ellipse cx="128" cy="360" rx="32" ry="24" fill="#1E293B" transform="rotate(-14 128 360)"/>
           <ellipse cx="308" cy="340" rx="32" ry="24" fill="#1E293B" transform="rotate(28 308 340)"/>`
        : isTalkA
          ? `<ellipse cx="132" cy="366" rx="32" ry="24" fill="#1E293B" transform="rotate(-6 132 366)"/>
             <ellipse cx="300" cy="354" rx="32" ry="24" fill="#1E293B" transform="rotate(14 300 354)"/>`
          : `<ellipse cx="136" cy="368" rx="32" ry="24" fill="#1E293B"/>
             <ellipse cx="294" cy="368" rx="32" ry="24" fill="#1E293B"/>`;

  return `<svg width="430" height="430" viewBox="0 0 430 430" xmlns="http://www.w3.org/2000/svg">
  <path d="M115 398 C115 316 155 292 215 292 C275 292 315 316 315 398 Z" fill="#D97706" stroke="#1E293B" stroke-width="6"/>
  <path d="M180 296 Q215 322 250 296" fill="none" stroke="#FDE68A" stroke-width="6" stroke-linecap="round"/>
  ${pawSvg}
  <g transform="${headTilt}">
    <path d="M98 192 C98 78 332 78 332 192" fill="none" stroke="#D97706" stroke-width="18" stroke-linecap="round"/>
    <path d="M104 190 C104 86 326 86 326 190" fill="none" stroke="#FDE68A" stroke-width="5" stroke-linecap="round" opacity="0.8"/>
    <circle cx="128" cy="128" r="36" fill="#1E293B"/>
    <circle cx="128" cy="128" r="18" fill="#334155"/>
    <circle cx="302" cy="128" r="36" fill="#1E293B"/>
    <circle cx="302" cy="128" r="18" fill="#334155"/>
    <ellipse cx="215" cy="208" rx="112" ry="98" fill="#FFFFFF" stroke="#1E293B" stroke-width="6"/>
    <rect x="86" y="176" width="28" height="66" rx="14" fill="#F59E0B" stroke="#1E293B" stroke-width="5"/>
    <rect x="316" y="176" width="28" height="66" rx="14" fill="#F59E0B" stroke="#1E293B" stroke-width="5"/>
    <path d="M276 122 Q298 106 312 124 Q292 136 276 122 Z" fill="#FBBF24" stroke="#1E293B" stroke-width="3.5"/>
    ${eyesSvg}
    <ellipse cx="132" cy="236" rx="18" ry="10" fill="#FDA4AF" opacity="0.82"/>
    <ellipse cx="298" cy="236" rx="18" ry="10" fill="#FDA4AF" opacity="0.82"/>
    <ellipse cx="215" cy="228" rx="13" ry="9" fill="#1E293B"/>
    ${mouthSvg}
    ${sparkleSvg}
  </g>
</svg>`;
}

function buildDuckSvgMarkup(pose: CharacterPose): string {
  const isLaugh = pose === 'laugh_a' || pose === 'laugh_b';
  const isLaughPeak = pose === 'laugh_b';
  const isSmileListen = pose === 'smile_listen';
  const isTalkA = pose === 'talk_a';
  const isTalkB = pose === 'talk_b';
  const headTilt = isLaughPeak
    ? 'rotate(7 215 210)'
    : isLaugh
      ? 'rotate(2 215 210)'
      : isTalkB
        ? 'rotate(-4 215 210)'
        : isTalkA
          ? 'rotate(1.5 215 210)'
          : 'rotate(0 215 210)';
  const eyesSvg =
    isLaugh || isSmileListen
      ? `
      <path d="M150 202 Q168 182 186 202" fill="none" stroke="#1E293B" stroke-width="7.5" stroke-linecap="round"/>
      <path d="M244 202 Q262 182 280 202" fill="none" stroke="#1E293B" stroke-width="7.5" stroke-linecap="round"/>
    `
      : `
      <circle cx="168" cy="198" r="15" fill="#1E293B"/>
      <circle cx="173" cy="193" r="5" fill="#FFFFFF"/>
      <circle cx="262" cy="198" r="15" fill="#1E293B"/>
      <circle cx="267" cy="193" r="5" fill="#FFFFFF"/>
    `;
  const beakSvg = isLaughPeak
    ? `
      <path d="M176 226 Q215 206 254 226 Q244 252 215 250 Q186 252 176 226 Z" fill="#FB923C" stroke="#1E293B" stroke-width="5" stroke-linejoin="round"/>
      <path d="M186 238 Q215 284 244 238 Z" fill="#EF4444" stroke="#1E293B" stroke-width="4.5" stroke-linejoin="round"/>
    `
    : isLaugh
      ? `
        <path d="M180 228 Q215 212 250 228 Q242 250 215 248 Q188 250 180 228 Z" fill="#FB923C" stroke="#1E293B" stroke-width="5" stroke-linejoin="round"/>
        <path d="M192 240 Q215 270 238 240 Z" fill="#EF4444" stroke="#1E293B" stroke-width="4.5" stroke-linejoin="round"/>
      `
      : isTalkB
        ? `
          <path d="M180 224 Q215 208 250 224 Q244 242 215 242 Q186 242 180 224 Z" fill="#FB923C" stroke="#1E293B" stroke-width="5" stroke-linejoin="round"/>
          <ellipse cx="215" cy="250" rx="23" ry="14" fill="#F97316" stroke="#1E293B" stroke-width="4.5"/>
          <ellipse cx="215" cy="248" rx="15" ry="8" fill="#DC2626"/>
        `
        : isTalkA
          ? `
            <path d="M180 227 Q215 212 250 227 Q244 244 215 244 Q186 244 180 227 Z" fill="#FB923C" stroke="#1E293B" stroke-width="5" stroke-linejoin="round"/>
            <ellipse cx="215" cy="246" rx="17" ry="8" fill="#F97316" stroke="#1E293B" stroke-width="4"/>
          `
          : `
            <path d="M180 228 Q215 214 250 228 Q246 254 215 254 Q184 254 180 228 Z" fill="#FB923C" stroke="#1E293B" stroke-width="5" stroke-linejoin="round"/>
            <path d="M196 237 Q215 245 234 237" fill="none" stroke="#9A3412" stroke-width="3.5" stroke-linecap="round"/>
          `;
  const wingSvg = isLaughPeak
    ? `<ellipse cx="112" cy="336" rx="34" ry="22" fill="#FFFDF7" stroke="#1E293B" stroke-width="5.5" transform="rotate(-38 112 336)"/>
       <ellipse cx="318" cy="336" rx="34" ry="22" fill="#FFFDF7" stroke="#1E293B" stroke-width="5.5" transform="rotate(38 318 336)"/>`
    : isLaugh
      ? `<ellipse cx="120" cy="348" rx="34" ry="22" fill="#FFFDF7" stroke="#1E293B" stroke-width="5.5" transform="rotate(-24 120 348)"/>
         <ellipse cx="310" cy="348" rx="34" ry="22" fill="#FFFDF7" stroke="#1E293B" stroke-width="5.5" transform="rotate(24 310 348)"/>`
      : isTalkB
        ? `<ellipse cx="116" cy="340" rx="34" ry="22" fill="#FFFDF7" stroke="#1E293B" stroke-width="5.5" transform="rotate(-28 116 340)"/>
           <ellipse cx="304" cy="360" rx="32" ry="22" fill="#FFFDF7" stroke="#1E293B" stroke-width="5.5" transform="rotate(14 304 360)"/>`
        : isTalkA
          ? `<ellipse cx="124" cy="354" rx="34" ry="22" fill="#FFFDF7" stroke="#1E293B" stroke-width="5.5" transform="rotate(-12 124 354)"/>
             <ellipse cx="300" cy="364" rx="32" ry="22" fill="#FFFDF7" stroke="#1E293B" stroke-width="5.5" transform="rotate(6 300 364)"/>`
          : `<ellipse cx="132" cy="364" rx="32" ry="22" fill="#FFFDF7" stroke="#1E293B" stroke-width="5.5"/>
             <ellipse cx="298" cy="364" rx="32" ry="22" fill="#FFFDF7" stroke="#1E293B" stroke-width="5.5"/>`;
  const sparkleSvg = isLaughPeak
    ? `<g stroke="#F59E0B" stroke-width="5.5" stroke-linecap="round">
         <line x1="74" y1="122" x2="50" y2="106"/>
         <line x1="356" y1="122" x2="380" y2="106"/>
         <line x1="364" y1="154" x2="392" y2="154"/>
       </g>`
    : '';

  return `<svg width="430" height="430" viewBox="0 0 430 430" xmlns="http://www.w3.org/2000/svg">
  <path d="M118 398 C118 314 156 290 215 290 C274 290 312 314 312 398 Z" fill="#FFFDF7" stroke="#1E293B" stroke-width="6"/>
  <path d="M158 302 Q215 334 272 302 L262 326 Q215 352 168 326 Z" fill="#10B981" stroke="#1E293B" stroke-width="5" stroke-linejoin="round"/>
  ${wingSvg}
  <g transform="${headTilt}">
    <path d="M104 194 C104 82 326 82 326 194" fill="none" stroke="#059669" stroke-width="18" stroke-linecap="round"/>
    <path d="M110 192 C110 90 320 90 320 192" fill="none" stroke="#6EE7B7" stroke-width="5" stroke-linecap="round" opacity="0.8"/>
    <path d="M206 112 Q212 80 226 98 Q238 84 234 114" fill="#FFFDF7" stroke="#1E293B" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"/>
    <ellipse cx="215" cy="208" rx="106" ry="95" fill="#FFFDF7" stroke="#1E293B" stroke-width="6"/>
    <rect x="92" y="176" width="28" height="64" rx="14" fill="#10B981" stroke="#1E293B" stroke-width="5"/>
    <rect x="310" y="176" width="28" height="64" rx="14" fill="#10B981" stroke="#1E293B" stroke-width="5"/>
    ${eyesSvg}
    <ellipse cx="136" cy="232" rx="18" ry="10" fill="#FDA4AF" opacity="0.82"/>
    <ellipse cx="294" cy="232" rx="18" ry="10" fill="#FDA4AF" opacity="0.82"/>
    ${beakSvg}
    ${sparkleSvg}
  </g>
</svg>`;
}

/**
 * Unified Panda & Duck Podcast Studio stage (1080x576 transparent PNG).
 * Nameplates stay 100% steady (ZERO flickering!) while Panda & Duck animate smoothly
 * across 2-frame speech and 2-frame laughing loops so they NEVER freeze mid-sentence!
 */
export function buildDuoStageHtml(state: DuoStageState): string {
  const pandaPose: CharacterPose =
    state === 'panda_laugh_a'
      ? 'laugh_a'
      : state === 'panda_laugh_b'
        ? 'laugh_b'
        : state === 'panda_a'
          ? 'talk_a'
          : state === 'panda_b'
            ? 'talk_b'
            : state === 'duck_laugh_a' || state === 'duck_laugh_b'
              ? 'smile_listen'
              : 'idle';
  const duckPose: CharacterPose =
    state === 'duck_laugh_a'
      ? 'laugh_a'
      : state === 'duck_laugh_b'
        ? 'laugh_b'
        : state === 'duck_a'
          ? 'talk_a'
          : state === 'duck_b'
            ? 'talk_b'
            : state === 'panda_laugh_a' || state === 'panda_laugh_b'
              ? 'smile_listen'
              : 'idle';
  const pandaLift =
    state === 'panda_b' ? -9 : state === 'panda_laugh_b' ? -13 : state === 'panda_laugh_a' ? -4 : 0;
  const duckLift =
    state === 'duck_b' ? -9 : state === 'duck_laugh_b' ? -13 : state === 'duck_laugh_a' ? -4 : 0;

  return `<!DOCTYPE html>
<html lang="vi"><head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${STAGE_BOX.width}px; height: ${STAGE_BOX.height}px;
    background: transparent; overflow: hidden; position: relative;
    font-family: "Be Vietnam Pro", "Segoe UI", sans-serif;
  }
  .host { position: absolute; top: 14px; width: 430px; height: 430px; }
  .host-panda { left: 84px; transform: translateY(${pandaLift}px); }
  .host-duck { left: 566px; transform: translateY(${duckLift}px); }
  .desk-wrap { position: absolute; left: 60px; right: 60px; top: 384px; height: 186px; }
  .desk-top {
    position: absolute; left: 0; right: 0; top: 44px; height: 24px; border-radius: 14px;
    background: linear-gradient(180deg, #E2C49A 0%, #C9A374 100%);
    border: 3px solid #5C4033;
    box-shadow: 0 8px 18px rgba(70, 50, 37, 0.14);
  }
  .desk-front {
    position: absolute; left: 18px; right: 18px; top: 66px; height: 92px;
    border-radius: 0 0 24px 24px;
    background: linear-gradient(180deg, #F5EBDD 0%, #EADBC7 100%);
    border: 3px solid #5C4033; border-top: 0;
    display: flex; align-items: center; justify-content: space-between; padding: 0 48px;
  }
  .nameplate {
    display: inline-flex; align-items: center; gap: 10px; padding: 9px 22px; border-radius: 999px;
    font-size: 21px; font-weight: 800; letter-spacing: 0.4px;
  }
  .np-panda {
    background: #D97706; border: 2px solid #92400E; color: #FFFFFF;
  }
  .np-duck {
    background: #059669; border: 2px solid #065F46; color: #FFFFFF;
  }
  .center-badge {
    font-size: 17px; font-weight: 800; letter-spacing: 2px; color: #78716C;
  }
  .mic-svg { position: absolute; top: -48px; }
  .mic-left { left: 266px; }
  .mic-right { right: 266px; transform: scaleX(-1); }
  .cup-svg { position: absolute; left: 50%; top: -20px; transform: translateX(-50%); }
</style></head>
<body>
  <div class="host host-panda">${buildPandaSvgMarkup(pandaPose)}</div>
  <div class="host host-duck">${buildDuckSvgMarkup(duckPose)}</div>
  <div class="desk-wrap">
    <svg class="mic-svg mic-left" width="110" height="106" viewBox="0 0 110 106">
      <path d="M58 96 L58 64 L36 42" fill="none" stroke="#94A3B8" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>
      <ellipse cx="58" cy="96" rx="26" ry="7" fill="#334155" stroke="#CBD5E1" stroke-width="2.5"/>
      <rect x="20" y="16" width="28" height="42" rx="14" fill="#1E293B" stroke="#F59E0B" stroke-width="3.5" transform="rotate(-32 34 37)"/>
      <circle cx="28" cy="28" r="4.5" fill="#FBBF24"/>
    </svg>
    <svg class="mic-svg mic-right" width="110" height="106" viewBox="0 0 110 106">
      <path d="M58 96 L58 64 L36 42" fill="none" stroke="#94A3B8" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>
      <ellipse cx="58" cy="96" rx="26" ry="7" fill="#334155" stroke="#CBD5E1" stroke-width="2.5"/>
      <rect x="20" y="16" width="28" height="42" rx="14" fill="#1E293B" stroke="#10B981" stroke-width="3.5" transform="rotate(-32 34 37)"/>
      <circle cx="28" cy="28" r="4.5" fill="#34D399"/>
    </svg>
    <svg class="cup-svg" width="68" height="72" viewBox="0 0 68 72">
      <path d="M16 24 L21 66 L47 66 L52 24 Z" fill="#FDE68A" stroke="#1E293B" stroke-width="4" stroke-linejoin="round"/>
      <rect x="13" y="18" width="42" height="10" rx="5" fill="#FFFFFF" stroke="#1E293B" stroke-width="3.5"/>
      <line x1="38" y1="4" x2="34" y2="24" stroke="#10B981" stroke-width="5.5" stroke-linecap="round"/>
      <circle cx="27" cy="56" r="4" fill="#1E293B"/><circle cx="37" cy="58" r="4" fill="#1E293B"/><circle cx="42" cy="49" r="3.5" fill="#1E293B"/>
    </svg>
    <div class="desk-top"></div>
    <div class="desk-front">
      <div class="nameplate np-panda">GẤU TRÚC • 熊猫</div>
      <div class="center-badge">LIVE STUDIO</div>
      <div class="nameplate np-duck">VỊT TRẮNG • 小鸭</div>
    </div>
  </div>
</body></html>`;
}

/**
 * Renders a 50–75s broadcast-grade, LIVE AUDIO-REACTIVE Mandarin Listening Podcast
 * Facebook Reel (1080x1920, 30fps, H.264/AAC) featuring:
 *   - 100% original Yuxivo Studio acoustic backdrop (ZERO external Mukbang/ASMR/Gameplay/viral clips!)
 *   - Real-time 36-bar gradient voice equalizer driven directly by Mandarin narration audio
 *   - Character-by-character ASS `\kf` karaoke Hanzi highlight + staggered kinetic Pinyin & Vietnamese
 *   - Per-beat cubic ease-out card micro-lift + glowing golden highlight state
 *   - Butter-smooth 30fps continuous gradient progress bar + live ticking timecode & pulsing ON-AIR dot
 *   - 100% Zero-AI-Label pure HTML/SVG + FFmpeg + ASS pipeline
 */
export class StoryPodcastReelStudio {
  // Kept for constructor signature compatibility; listening podcasts render a clean studio backdrop.
  private readonly _bgSource: BackgroundVideoSource;
  private browser: Browser | null = null;

  constructor(private readonly config: BotConfig, bgSource?: BackgroundVideoSource) {
    this._bgSource = bgSource ?? new BackgroundVideoSource(config);
    void this._bgSource;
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
    omitBackground = true,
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

  private resolveAudioAsset(filename: string): string | undefined {
    const p = path.join(this.config.paths.appRoot, 'assets', 'audio', filename);
    return fs.existsSync(p) ? p : undefined;
  }

  private resolveStoryBgmPath(isMotivation: boolean): string | undefined {
    if (!isMotivation) {
      return (
        this.resolveAudioAsset('bgm-upbeat-piano.mp3') ??
        this.resolveAudioAsset('bgm-lofi-piano.mp3')
      );
    }
    return this.resolveAudioAsset('bgm-lofi-piano.mp3');
  }

  async renderReel(params: {
    script: StoryPodcastScript;
    outputVideoPath: string;
    tmpDir: string;
    precomputedSpeech?: {
      narrationWavPath: string;
      mixedAudioPath?: string;
      timings: TimedSpeechSegment[];
      totalDurationSec: number;
    };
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

    const isMotivation = /motivation|động lực|chữa lành/i.test(
      `${params.script.genreLabelVi} ${params.script.titleVi}`,
    );
    const lineSpeakers: PodcastSpeaker[] = lines.map((line, idx) =>
      resolveLineSpeaker(line, idx, params.script.narrator),
    );
    const lineVoices = lineSpeakers.map((sp) =>
      sp === 'panda' ? CHINESE_MALE_VOICE : CHINESE_FEMALE_VOICE,
    );
    const linePitches = lineSpeakers.map((sp) =>
      sp === 'duck' ? (isMotivation ? '+2Hz' : '+4Hz') : '+0Hz',
    );
    // Clear, natural listening-podcast pace (slightly calmer for evening Motivation talkshow)
    const rate = isMotivation ? '-6%' : params.script.hskLevel <= 1 ? '-7%' : '-4%';

    try {
      // 1. Synthesize full dual-host Chinese dialogue (Panda male <-> Duck female) -> exact 0ms drift timestamps
      const narrationWav = params.precomputedSpeech?.narrationWavPath ?? path.join(workDir, 'story_narration.wav');
      const speech = params.precomputedSpeech
        ? {
            wavPath: params.precomputedSpeech.narrationWavPath,
            timings: params.precomputedSpeech.timings,
            totalDurationSec: params.precomputedSpeech.totalDurationSec,
          }
        : await synthesizeTimedListeningTrack({
            phrasesZh: lines.map((l) => l.zh),
            outWavPath: narrationWav,
            tmpDir: workDir,
            voice: lineVoices[0],
            voices: lineVoices,
            pitches: linePitches,
            rate,
            leadInSec: 0.25,
            pauseBetweenSec: isMotivation ? 0.3 : 0.24,
            tailOutSec: 0.75,
          });

      // 2. Render 100% original Yuxivo warm cream-paper stationery backdrop with integrated HUD (saves 1 full-frame overlay!)
      const mascotUri =
        fileToDataUri(this.config.paths.mascotSvgPath, 'image/svg+xml') ||
        fileToDataUri(this.config.paths.mascotIconPath, 'image/png');
      const genreBadge = `${params.script.genreLabelVi.toUpperCase()} • HSK ${params.script.hskLevel}`;
      const narratorBadge = 'Gấu Trúc & Vịt Trắng';
      const studioBgPng = path.join(workDir, 'studio_bg.png');
      const themeIndex = isMotivation ? 0 : 1;
      await this.renderPng(
        buildPodcastStudioBackdropHtml({
          themeIndex,
          hskLevel: params.script.hskLevel,
          mascotUri,
          genreBadge,
          hookBannerVi: params.script.hookBannerVi,
          narratorBadge,
        }),
        studioBgPng,
        1080,
        1920,
        false,
      );

      // 3. Mix audio: crystal-clear native Panda & Duck voices + mood-matched soundtrack + comedy/talkshow SFX!
      const mixedAudioPath =
        params.precomputedSpeech?.mixedAudioPath ?? path.join(workDir, 'story_mixed_audio.m4a');
      const bgmPath = this.resolveStoryBgmPath(isMotivation);
      const introChimePath = this.resolveAudioAsset('sfx-intro-chime.wav');
      const popTurnPath = this.resolveAudioAsset('sfx-pop-turn.wav');
      const comedyPunchPath = this.resolveAudioAsset('sfx-comedy-punch.wav');
      const laughTrackPath =
        this.resolveAudioAsset('sfx-laugh-track.mp3') ??
        this.resolveAudioAsset('sfx-laugh-track.wav');
      const warmChimePath = this.resolveAudioAsset('sfx-warm-chime.wav');
      const durStr = speech.totalDurationSec.toFixed(3);
      const fadeOutStart = Math.max(0.5, speech.totalDurationSec - 1.2).toFixed(3);

      if (!params.precomputedSpeech?.mixedAudioPath) {
        const mixArgs: string[] = ['-y', '-i', narrationWav];
        const mixFilters: string[] = [`[0:a]aresample=44100,volume=1.15[vox]`];
        const mixInputs: string[] = ['[vox]'];
        let nextAudioIdx = 1;

        if (bgmPath) {
          const bgmVol = isMotivation ? '0.11' : '0.14';
          mixArgs.push('-stream_loop', '-1', '-i', bgmPath);
          mixFilters.push(
            `[${nextAudioIdx}:a]aresample=44100,atrim=0:${durStr},afade=t=in:st=0:d=0.5,afade=t=out:st=${fadeOutStart}:d=1.1,volume=${bgmVol}[bgm]`,
          );
          mixInputs.push('[bgm]');
          nextAudioIdx++;
        }

        // Collect timed talkshow SFX cues (intro chime, playful speaker pop, comedy laugh/punchline sting, warm motivation chime)
        const sfxCues: Array<{ file: string; delayMs: number; volume: number }> = [];
        if (introChimePath) {
          sfxCues.push({ file: introChimePath, delayMs: 20, volume: isMotivation ? 0.22 : 0.28 });
        }

        let punchCount = 0;
        for (let i = 0; i < speech.timings.length && i < lines.length; i++) {
          const seg = speech.timings[i];
          const isLaugh = isFunnyLaughLine(lines[i]);

          if (!isMotivation) {
            if (isLaugh) {
              // Place comedy sting / laugh right after the punchline (or softly at start of a "哈哈" line)
              const punchDelayMs = Math.max(
                120,
                Math.round(Math.min(speech.totalDurationSec - 0.85, Math.max(seg.startSec + 0.12, seg.endSec - 0.14)) * 1000),
              );
              if (laughTrackPath && (punchCount % 2 === 0 || /哈哈|笑死|好笑/.test(lines[i].zh))) {
                sfxCues.push({ file: laughTrackPath, delayMs: punchDelayMs, volume: 0.34 });
              }
              if (comedyPunchPath && (!laughTrackPath || punchCount % 2 === 1 || i === lines.length - 1)) {
                sfxCues.push({ file: comedyPunchPath, delayMs: Math.max(80, punchDelayMs - 40), volume: 0.26 });
              }
              punchCount++;
            } else if (popTurnPath && i > 0 && lineSpeakers[i] !== lineSpeakers[i - 1]) {
              const popDelayMs = Math.max(60, Math.round((seg.startSec - 0.04) * 1000));
              sfxCues.push({ file: popTurnPath, delayMs: popDelayMs, volume: 0.16 });
            }
          } else if (warmChimePath && lines[i].highlight) {
            const chimeDelayMs = Math.max(60, Math.round(seg.startSec * 1000));
            sfxCues.push({ file: warmChimePath, delayMs: chimeDelayMs, volume: 0.2 });
          }
        }

        // Deduplicate unique SFX input files and split/delay each scheduled cue cleanly
        const cuesByFile = new Map<string, Array<{ delayMs: number; volume: number }>>();
        for (const cue of sfxCues.slice(0, 22)) {
          const list = cuesByFile.get(cue.file) ?? [];
          list.push({ delayMs: cue.delayMs, volume: cue.volume });
          cuesByFile.set(cue.file, list);
        }

        let sfxLabelId = 0;
        for (const [sfxFile, cues] of cuesByFile.entries()) {
          mixArgs.push('-i', sfxFile);
          const inIdx = nextAudioIdx++;
          if (cues.length === 1) {
            const lbl = `sfx${sfxLabelId++}`;
            mixFilters.push(
              `[${inIdx}:a]aresample=44100,aformat=channel_layouts=stereo,volume=${cues[0].volume.toFixed(2)},adelay=${cues[0].delayMs}|${cues[0].delayMs}[${lbl}]`,
            );
            mixInputs.push(`[${lbl}]`);
          } else {
            const splitLabels = cues.map((_, k) => `sfxs_${inIdx}_${k}`);
            mixFilters.push(
              `[${inIdx}:a]aresample=44100,aformat=channel_layouts=stereo,asplit=${cues.length}${splitLabels.map((l) => `[${l}]`).join('')}`,
            );
            cues.forEach((cue, k) => {
              const lbl = `sfx${sfxLabelId++}`;
              mixFilters.push(
                `[${splitLabels[k]}]volume=${cue.volume.toFixed(2)},adelay=${cue.delayMs}|${cue.delayMs}[${lbl}]`,
              );
              mixInputs.push(`[${lbl}]`);
            });
          }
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
      }

      // 4. Render crisp vector paper headers, equalizer & 8 strict 1-speaker-at-a-time Panda/Duck stage states in parallel
      const cardPandaPng = path.join(workDir, 'card_panda.png');
      const cardDuckPng = path.join(workDir, 'card_duck.png');
      const eqMaskPng = path.join(workDir, 'eq_mask.png');
      const eqGradPng = path.join(workDir, 'eq_grad.png');
      const progFillPng = path.join(workDir, 'prog_fill.png');
      const stagePandaAPng = path.join(workDir, 'stage_panda_a.png');
      const stagePandaBPng = path.join(workDir, 'stage_panda_b.png');
      const stageDuckAPng = path.join(workDir, 'stage_duck_a.png');
      const stageDuckBPng = path.join(workDir, 'stage_duck_b.png');
      const stagePandaLaughAPng = path.join(workDir, 'stage_panda_laugh_a.png');
      const stagePandaLaughBPng = path.join(workDir, 'stage_panda_laugh_b.png');
      const stageDuckLaughAPng = path.join(workDir, 'stage_duck_laugh_a.png');
      const stageDuckLaughBPng = path.join(workDir, 'stage_duck_laugh_b.png');

      await Promise.all([
        this.renderPng(
          buildGlassCardBackdropHtml({ speaker: 'panda', highlight: false }),
          cardPandaPng,
          1080,
          CARD_HEIGHT,
          true,
        ),
        this.renderPng(
          buildGlassCardBackdropHtml({ speaker: 'duck', highlight: false }),
          cardDuckPng,
          1080,
          CARD_HEIGHT,
          true,
        ),
        this.renderPng(
          buildEqBarMaskHtml(EQ_BOX.width, EQ_BOX.height, 36),
          eqMaskPng,
          EQ_BOX.width,
          EQ_BOX.height,
          false,
        ),
        this.renderPng(
          buildGradientBarHtml(EQ_BOX.width, EQ_BOX.height, false),
          eqGradPng,
          EQ_BOX.width,
          EQ_BOX.height,
          false,
        ),
        this.renderPng(
          buildGradientBarHtml(PROG_BOX.width, PROG_BOX.height, true),
          progFillPng,
          PROG_BOX.width,
          PROG_BOX.height,
          true,
        ),
      ]);
      await Promise.all([
        this.renderPng(buildDuoStageHtml('panda_a'), stagePandaAPng, STAGE_BOX.width, STAGE_BOX.height, true),
        this.renderPng(buildDuoStageHtml('panda_b'), stagePandaBPng, STAGE_BOX.width, STAGE_BOX.height, true),
        this.renderPng(buildDuoStageHtml('duck_a'), stageDuckAPng, STAGE_BOX.width, STAGE_BOX.height, true),
        this.renderPng(buildDuoStageHtml('duck_b'), stageDuckBPng, STAGE_BOX.width, STAGE_BOX.height, true),
        this.renderPng(buildDuoStageHtml('panda_laugh_a'), stagePandaLaughAPng, STAGE_BOX.width, STAGE_BOX.height, true),
        this.renderPng(buildDuoStageHtml('panda_laugh_b'), stagePandaLaughBPng, STAGE_BOX.width, STAGE_BOX.height, true),
        this.renderPng(buildDuoStageHtml('duck_laugh_a'), stageDuckLaughAPng, STAGE_BOX.width, STAGE_BOX.height, true),
        this.renderPng(buildDuoStageHtml('duck_laugh_b'), stageDuckLaughBPng, STAGE_BOX.width, STAGE_BOX.height, true),
      ]);

      // 5. Write live 30fps karaoke ASS subtitles (synced character-by-character + live clock + pulsing ON-AIR dot)
      const assPath = path.join(workDir, 'story_podcast.ass');
      const assContent = buildStoryPodcastAss({
        lines,
        timings: speech.timings,
        totalDurationSec: speech.totalDurationSec,
        narrator: params.script.narrator,
      });
      fs.writeFileSync(assPath, assContent, 'utf8');
      const escapedAss = escapeFfmpegFilterPath(assPath);

      // Compute strict 1-speaker-at-a-time intervals (only the active voice opens mouth; listener stays closed-mouth!)
      const beatStarts: number[] = [];
      const pandaCardIntervals: string[] = [];
      const duckCardIntervals: string[] = [];
      const pandaStageIntervals: string[] = [];
      const duckStageIntervals: string[] = [];
      const pandaLaughIntervals: string[] = [];
      const duckLaughIntervals: string[] = [];

      for (let i = 0; i < speech.timings.length && i < lines.length; i++) {
        const seg = speech.timings[i];
        const nextSeg = speech.timings[i + 1];
        const speaker = lineSpeakers[i];
        const showStart = i === 0 ? 0 : Math.max(0, seg.startSec - 0.04);
        const showEnd = nextSeg
          ? Math.max(seg.endSec, nextSeg.startSec - 0.04)
          : speech.totalDurationSec;
        const cardSpan = `between(t,${showStart.toFixed(3)},${showEnd.toFixed(3)})`;
        beatStarts.push(showStart);

        const isLaugh = isFunnyLaughLine(lines[i]);
        if (speaker === 'panda') {
          pandaCardIntervals.push(cardSpan);
          if (isLaugh) pandaLaughIntervals.push(cardSpan);
          else pandaStageIntervals.push(cardSpan);
        } else {
          duckCardIntervals.push(cardSpan);
          if (isLaugh) duckLaughIntervals.push(cardSpan);
          else duckStageIntervals.push(cardSpan);
        }
      }

      const orExpr = (list: string[]): string => (list.length > 0 ? `(${list.join('+')})` : '0');
      const cardYExpr = buildBeatBounceYExpr(CARD_BASE_Y, beatStarts, 12, 0.18);
      const eqYExpr = `(${cardYExpr})+${EQ_BOX.relY}`;
      const progYExpr = `(${cardYExpr})+${PROG_BOX.relY}`;

      const duckCardEnable = orExpr(duckCardIntervals);
      const pandaCardEnable = `not(${duckCardEnable})`;

      // Strictly mutually-exclusive 1-speaker zones: Panda talk, Duck talk, Panda laugh (Duck smiles closed-mouth), Duck laugh (Panda smiles closed-mouth)
      const pLaughZone = orExpr(pandaLaughIntervals);
      const dLaughZone = `(${orExpr(duckLaughIntervals)}*not(${pLaughZone}))`;
      const duckZone = `(${orExpr(duckStageIntervals)}*not(${pLaughZone})*not(${dLaughZone}))`;
      const pandaZone = `(not(${pLaughZone})*not(${dLaughZone})*not(${duckZone}))`;

      const talkPulse = `lt(mod(t*4.2,1),0.52)`;
      const laughPulse = `lt(mod(t*3.6,1),0.50)`;

      const enPandaA = `(${pandaZone}*not(${talkPulse}))`;
      const enPandaB = `(${pandaZone}*${talkPulse})`;
      const enDuckA = `(${duckZone}*not(${talkPulse}))`;
      const enDuckB = `(${duckZone}*${talkPulse})`;
      const enPLaughA = `(${pLaughZone}*not(${laughPulse}))`;
      const enPLaughB = `(${pLaughZone}*${laughPulse})`;
      const enDLaughA = `(${dLaughZone}*not(${laughPulse}))`;
      const enDLaughB = `(${dLaughZone}*${laughPulse})`;

      // 6. GPU-accelerated 30fps live audio-reactive FFmpeg composition (YUV420P base + hardware H.264 GPU encoder!)
      //    0: studio_bg | 1: card_panda | 2: card_duck
      //    3: narrationWav | 4: eq_mask | 5: eq_grad | 6: prog_fill | 7: mixedAudio
      //    8: panda_a | 9: panda_b | 10: duck_a | 11: duck_b
      //    12: panda_laugh_a | 13: panda_laugh_b | 14: duck_laugh_a | 15: duck_laugh_b
      const imgIn = (imgPath: string): string[] => ['-i', imgPath];
      const ffmpegArgs: string[] = [
        '-y',
        ...imgIn(studioBgPng),
        ...imgIn(cardPandaPng),
        ...imgIn(cardDuckPng),
        '-i',
        narrationWav,
        ...imgIn(eqMaskPng),
        ...imgIn(eqGradPng),
        ...imgIn(progFillPng),
        '-i',
        mixedAudioPath,
        ...imgIn(stagePandaAPng),
        ...imgIn(stagePandaBPng),
        ...imgIn(stageDuckAPng),
        ...imgIn(stageDuckBPng),
        ...imgIn(stagePandaLaughAPng),
        ...imgIn(stagePandaLaughBPng),
        ...imgIn(stageDuckLaughAPng),
        ...imgIn(stageDuckLaughBPng),
      ];

      const loop30 = (idx: number, label: string, extra = ''): string =>
        `[${idx}:v]${extra}loop=-1:size=1:start=0,setpts=N/30/TB,trim=duration=${durStr}[${label}]`;

      const filters: string[] = [
        // Convert base backdrop to yuv420p ONCE before looping -> cuts overlay memory bandwidth ~2.5x!
        loop30(0, 'bgscaled', 'format=yuv420p,setsar=1,'),
        loop30(1, 'cpanda'),
        loop30(2, 'cduck'),
        loop30(4, 'wmask', 'format=gray,'),
        loop30(5, 'wgrad', 'format=rgba,'),
        loop30(6, 'pfill'),
        loop30(8, 'spa'),
        loop30(9, 'spb'),
        loop30(10, 'sda'),
        loop30(11, 'sdb'),
        loop30(12, 'spla'),
        loop30(13, 'splb'),
        loop30(14, 'sdla'),
        loop30(15, 'sdlb'),
        // Strict 1-speaker-at-a-time 2-frame animation with steady nameplates
        `[bgscaled][spa]overlay=x=0:y=${STAGE_BOX.baseY}:enable='${enPandaA}':shortest=1[vs1]`,
        `[vs1][spb]overlay=x=0:y=${STAGE_BOX.baseY}:enable='${enPandaB}':shortest=1[vs2]`,
        `[vs2][sda]overlay=x=0:y=${STAGE_BOX.baseY}:enable='${enDuckA}':shortest=1[vs3]`,
        `[vs3][sdb]overlay=x=0:y=${STAGE_BOX.baseY}:enable='${enDuckB}':shortest=1[vs4]`,
        `[vs4][spla]overlay=x=0:y=${STAGE_BOX.baseY}:enable='${enPLaughA}':shortest=1[vs5]`,
        `[vs5][splb]overlay=x=0:y=${STAGE_BOX.baseY}:enable='${enPLaughB}':shortest=1[vs6]`,
        `[vs6][sdla]overlay=x=0:y=${STAGE_BOX.baseY}:enable='${enDLaughA}':shortest=1[vs7]`,
        `[vs7][sdlb]overlay=x=0:y=${STAGE_BOX.baseY}:enable='${enDLaughB}':shortest=1[v_stage]`,
        // Live 36-bar symmetrical gradient voice equalizer driven purely by Panda & Duck voice amplitude
        `[3:a]aformat=channel_layouts=mono,dynaudnorm=f=50:g=5:p=0.92,volume=1.55,showwaves=s=${EQ_BOX.width}x${EQ_BOX.height}:mode=cline:draw=full:rate=30:scale=sqrt:colors=0xFFFFFF,format=rgba,alphaextract[wamp]`,
        `[wamp][wmask]blend=all_mode=multiply:shortest=1[walpha]`,
        `[wgrad][walpha]alphamerge[eqbars]`,
        // Butter-smooth 30fps continuous gradient progress bar gliding 0% -> 100%
        `color=c=black@0.0:s=${PROG_BOX.width}x${PROG_BOX.height}:r=30:d=${durStr},format=rgba[progcanvas]`,
        `[progcanvas][pfill]overlay=x='-${PROG_BOX.width}+${PROG_BOX.width}*min(1,t/${durStr})':y=0:shortest=1[progbar]`,
        // Responsive paper header accurately showing the single active speaker (Panda or Duck)
        `[v_stage][cpanda]overlay=x=0:y='${cardYExpr}':enable='${pandaCardEnable}':shortest=1[v_c1]`,
        `[v_c1][cduck]overlay=x=0:y='${cardYExpr}':enable='${duckCardEnable}':shortest=1[v_c2]`,
        // Attach live voice equalizer + smooth progress bar in exact lockstep with header motion
        `[v_c2][eqbars]overlay=x=${EQ_BOX.x}:y='${eqYExpr}':shortest=1[v_eq]`,
        `[v_eq][progbar]overlay=x=${PROG_BOX.x}:y='${progYExpr}':shortest=1[v_prog]`,
        // Burn live 30fps karaoke Hanzi + Pinyin + Vietnamese + live ticking timecode + pulsing ON-AIR dot
        `[v_prog]ass='${escapedAss}',format=yuv420p[vout]`,
      ];

      const encoder = await getBestH264EncoderArgs({ crf: 21, bitrateK: 4500 });
      ffmpegArgs.push(
        '-filter_complex',
        filters.join(';'),
        '-map',
        '[vout]',
        '-map',
        '7:a:0',
        '-t',
        durStr,
        '-r',
        '30',
        ...encoder.args,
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
        bgCategory: params.script.bgCategory,
        bgSource: 'yuxivo-panda-duck-studio',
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
