import fs from 'node:fs';
import path from 'node:path';
import { sanitizeAssText } from '../core/security.js';
import type { SubtitleSegment } from '../core/types.js';
import { REEL_FRAME_LAYOUT, REEL_SUBTITLE_HEIGHT } from './reel-frame-layout.js';

/**
 * Formats seconds to ASS timestamp `H:MM:SS.cc` (centiseconds).
 */
export function formatAssTime(totalSeconds: number): string {
  const safe = Math.max(0, totalSeconds);
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const cs = Math.floor((safe - Math.floor(safe)) * 100);
  return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

/**
 * Word-wraps Vietnamese / Pinyin lines cleanly so they stay inside Reels safe margins.
 */
export function wrapSubtitleLine(
  text: string,
  maxCharsPerLine: number,
  maxLines = 2,
): string {
  const clean = text.trim().replace(/\s+/g, ' ');
  if (clean.length <= maxCharsPerLine) return clean;
  const words = clean.split(' ');
  const lines: string[] = [];
  let current = '';
  for (const w of words) {
    if (!current) {
      current = w;
    } else if ((current + ' ' + w).length <= maxCharsPerLine) {
      current += ' ' + w;
    } else {
      lines.push(current);
      current = w;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, maxLines).join('\n');
}

/**
 * Wraps Chinese (spaceless CJK) text cleanly at natural punctuation or balanced midpoint
 * so Hanzi never clips past the subtitle card edges.
 */
export function wrapCjkLine(
  text: string,
  maxCharsPerLine = 17,
  maxLines = 2,
): string {
  const clean = text.trim().replace(/\s+/g, ' ');
  const chars = Array.from(clean);
  if (chars.length <= maxCharsPerLine) return clean;
  if (maxLines <= 1) return chars.slice(0, maxCharsPerLine).join('');

  const idealSplit = Math.ceil(chars.length / 2);
  let splitIdx = -1;
  const breakChars = new Set(['，', '。', '！', '？', '、', ',', '!', '?', ' ']);
  for (let offset = 0; offset <= 4; offset++) {
    const right = idealSplit + offset;
    const left = idealSplit - offset;
    if (right < chars.length - 2 && breakChars.has(chars[right])) {
      splitIdx = right + 1;
      break;
    }
    if (left > 3 && breakChars.has(chars[left])) {
      splitIdx = left + 1;
      break;
    }
  }
  if (splitIdx === -1) {
    splitIdx = Math.min(maxCharsPerLine, idealSplit);
  }
  const first = chars.slice(0, splitIdx).join('').trim();
  const second = chars.slice(splitIdx, splitIdx + maxCharsPerLine).join('').trim();
  return second ? `${first}\n${second}` : first;
}

export interface AssBuildOptions {
  segments: SubtitleSegment[];
  durationSec: number;
  hookTitleVi?: string;
  brandLabel?: string;
  /** Layout placement matching Yuxivo's transparent Studio Frame PNG */
  frameLayout?: 'landscape-framed' | 'vertical-framed';
}

/** Creates three subtitle tiers centered in the Yuxivo ivory card. */
export function buildBilingualReelsAss(options: AssBuildOptions): string {
  const {
    segments,
    durationSec,
    hookTitleVi,
    brandLabel = '',
    frameLayout = 'landscape-framed',
  } = options;
  const endTime = formatAssTime(Math.max(1, durationSec));

  const isLandscape = frameLayout === 'landscape-framed';
  const blockCenterY = REEL_FRAME_LAYOUT[frameLayout].subtitleTop + REEL_SUBTITLE_HEIGHT / 2;

  // ASS colors are &HAABBGGRR
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: BrandTag,Segoe UI,30,&H00A7F3D0,&H00FFFFFF,&H000F172A,&H700F172A,-1,0,0,0,100,100,1,0,3,10,0,8,90,90,105,1
Style: HookBanner,Segoe UI,50,&H0047E0FD,&H00FFFFFF,&H000B1120,&HD80B1120,-1,0,0,0,100,100,0,0,3,16,0,8,55,55,155,1
Style: SubBlock,Microsoft YaHei,48,&H0017191C,&H0017191C,&H00F0F8FC,&H00000000,-1,0,0,0,100,100,0.4,0,1,0,0,5,64,64,0,1
Style: SubZh,Microsoft YaHei,48,&H0017191C,&H0017191C,&H00F0F8FC,&H00000000,-1,0,0,0,100,100,0.6,0,1,0,0,5,64,64,0,1
Style: SubPinyin,Segoe UI,29,&H000953B4,&H000953B4,&H00F0F8FC,&H00000000,-1,0,0,0,100,100,0.3,0,1,0,0,5,64,64,0,1
Style: SubVi,Segoe UI,38,&H00577804,&H00577804,&H00F0F8FC,&H00000000,-1,0,0,0,100,100,0.2,0,1,0,0,5,64,64,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`;

  const events: string[] = [];

  if (brandLabel.trim()) {
    events.push(
      `Dialogue: 2,0:00:00.00,${endTime},BrandTag,,0,0,0,,${sanitizeAssText(brandLabel)}`,
    );
  }

  if (hookTitleVi?.trim()) {
    const wrappedHook = wrapSubtitleLine(hookTitleVi, 30, 3);
    events.push(
      `Dialogue: 2,0:00:00.00,${endTime},HookBanner,,0,0,0,,${sanitizeAssText(wrappedHook)}`,
    );
  }

  // On landscape (static attached postcard strip), fill short musical intros (2.2s..8.0s) with a warm listening cue
  const firstSeg = segments[0];
  if (isLandscape && firstSeg && firstSeg.startSec >= 2.2 && firstSeg.startSec <= 8.0) {
    const introEnd = formatAssTime(Math.max(0.8, firstSeg.startSec - 0.12));
    const introText =
      `{\\fnSegoe UI\\fs34\\b1\\c&H00577804&\\bord0\\shad0}🎧 Lắng nghe & cảm nhận cùng Yuxivo` +
      `\\N{\\fs10} \\N` +
      `{\\fnSegoe UI\\fs27\\b0\\c&H000953B4&\\bord0\\shad0}Chuẩn bị nghe từng câu tiếng Trung nhé...`;
    events.push(
      `Dialogue: 1,0:00:00.20,${introEnd},SubBlock,,0,0,0,,{\\an5\\pos(540,${blockCenterY})}${introText}`,
    );
  }

  for (const seg of segments) {
    const start = Math.max(0, seg.startSec);
    const end = Math.max(start + 0.35, Math.min(durationSec, seg.endSec));
    if (start >= durationSec) continue;

    const startStr = formatAssTime(start);
    const endStr = formatAssTime(end);
    const tiers: string[] = [];

    if (seg.zh.trim()) {
      const wrappedZh = wrapCjkLine(seg.zh, 16, 2);
      tiers.push(
        `{\\fnMicrosoft YaHei\\fs48\\b1\\c&H0017191C&\\bord0\\shad0}${sanitizeAssText(wrappedZh)}`,
      );
    }
    if (seg.pinyin.trim()) {
      const wrappedPy = wrapSubtitleLine(seg.pinyin, 48, 2);
      tiers.push(
        `{\\fnSegoe UI\\fs29\\b1\\c&H000953B4&\\bord0\\shad0}${sanitizeAssText(wrappedPy)}`,
      );
    }
    if (seg.vi.trim()) {
      const wrappedVi = wrapSubtitleLine(seg.vi, 38, 2);
      tiers.push(
        `{\\fnSegoe UI\\fs38\\b1\\c&H00577804&\\bord0\\shad0}${sanitizeAssText(wrappedVi)}`,
      );
    }

    if (tiers.length > 0) {
      const gapTag = '\\N{\\fs8} \\N';
      const joined = tiers.join(gapTag);
      events.push(
        `Dialogue: 1,${startStr},${endStr},SubBlock,,0,0,0,,{\\an5\\pos(540,${blockCenterY})}${joined}`,
      );
    }
  }

  return `${header}\n${events.join('\n')}\n`;
}

export function writeAssFile(outPath: string, options: AssBuildOptions): string {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const content = buildBilingualReelsAss(options);
  // UTF-8 with BOM ensures libass on Windows renders Vietnamese diacritics + Hanzi reliably
  fs.writeFileSync(outPath, `\uFEFF${content}`, 'utf8');
  return outPath;
}
