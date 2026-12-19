import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium, type Browser } from 'playwright-core';
import type { BotConfig } from '../config/env.js';
import { escapeHtml } from '../core/security.js';
import type { NativeVsTextbookScript, ReflexChallengeScript } from '../core/types.js';
import { detectChromiumExecutable } from './card-renderer.js';
import {
  CHINESE_FEMALE_VOICE,
  CHINESE_MALE_VOICE,
  synthesizeChineseUtterance,
  type TimedSpeechSegment,
} from './chinese-tts.js';
import { getBestH264EncoderArgs } from './ffmpeg-hw.js';
import { buildDuoStageHtml } from './story-podcast-reel-studio.js';
import { buildCrumpledPaperCss } from './vocab-meme-reel-studio.js';

const execFileAsync = promisify(execFile);

export interface RenderInteractiveReelResult {
  outputVideoPath: string;
  durationSec: number;
  itemCount: number;
}

function fileToDataUri(filePath: string, mime: string): string {
  if (!fs.existsSync(filePath)) return '';
  return `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`;
}

async function probeAudioDuration(audioPath: string): Promise<number> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', audioPath],
    { shell: false, timeout: 15_000 },
  );
  const v = Number.parseFloat(stdout.trim());
  return Number.isFinite(v) && v > 0.1 ? v : 1.5;
}

async function buildSilentWav(outPath: string, durationSec: number): Promise<void> {
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-f', 'lavfi',
      '-i', 'anullsrc=r=44100:cl=mono',
      '-t', durationSec.toFixed(3),
      '-acodec', 'pcm_s16le',
      outPath,
    ],
    { shell: false, timeout: 15_000 },
  );
}

async function normalizeClipToWav(inPath: string, outWavPath: string): Promise<number> {
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-i', inPath,
      '-af', 'silenceremove=start_periods=1:start_silence=0.04:start_threshold=-45dB,areverse,silenceremove=start_periods=1:start_silence=0.05:start_threshold=-45dB,areverse,aresample=44100',
      '-ac', '1',
      '-acodec', 'pcm_s16le',
      outWavPath,
    ],
    { shell: false, timeout: 25_000 },
  );
  return probeAudioDuration(outWavPath);
}

function buildInteractiveBackdropHtml(params: {
  bandTop: string;
  bandBot: string;
  pillText: string;
  mainTitle: string;
  hookSub: string;
  footerText: string;
  mascotUri: string;
}): string {
  const paperCss = buildCrumpledPaperCss();
  const mascotHtml = params.mascotUri
    ? `<img class="brand-icon" src="${params.mascotUri}" alt="Yuxivo" />`
    : `<span class="brand-dot"></span>`;
  const wmHtml = params.mascotUri ? `<img class="wm-logo" src="${params.mascotUri}" alt="" />` : '';

  return `<!DOCTYPE html>
<html lang="vi">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1080px; height: 1920px; background: ${params.bandTop};
    overflow: hidden; position: relative;
    font-family: "Be Vietnam Pro", "Segoe UI", "Microsoft YaHei", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .top-band {
    position: absolute; top: 0; left: 0; right: 0; height: 416px;
    background: linear-gradient(180deg, ${params.bandTop} 0%, ${params.bandBot} 100%);
    border-bottom: 5px solid rgba(0,0,0,0.16);
  }
  .header-box {
    position: absolute; top: 146px; left: 60px; right: 60px;
    display: flex; flex-direction: column; align-items: center; gap: 12px; text-align: center;
  }
  .top-pill {
    display: inline-flex; align-items: center; gap: 10px; padding: 7px 22px; border-radius: 999px;
    background: rgba(255,255,255,0.14); border: 1.5px solid rgba(255,255,255,0.24);
    color: #FDE68A; font-size: 21px; font-weight: 800; letter-spacing: 0.7px;
  }
  .brand-icon { width: 28px; height: 28px; border-radius: 8px; }
  .brand-dot { width: 12px; height: 12px; border-radius: 50%; background: #34D399; }
  .main-title { color: #FFFFFF; font-size: 46px; font-weight: 900; line-height: 1.14; text-transform: uppercase; }
  .hook-sub { max-width: 920px; color: rgba(255,248,236,0.9); font-size: 26px; font-weight: 600; line-height: 1.32; }
  .paper-sheet {
    position: absolute; top: 416px; left: 0; right: 0; height: 1172px;
    ${paperCss} overflow: hidden;
  }
  .wm-logo {
    position: absolute; left: 50%; top: 380px; width: 380px; height: 380px;
    transform: translate(-50%, -50%); opacity: 0.05; filter: grayscale(100%);
  }
  .bottom-band {
    position: absolute; bottom: 0; left: 0; right: 0; height: 332px;
    background: linear-gradient(180deg, ${params.bandBot} 0%, ${params.bandTop} 100%);
    border-top: 5px solid rgba(0,0,0,0.16);
    display: flex; align-items: flex-start; justify-content: center; padding-top: 32px;
  }
  .brand-pill {
    display: inline-flex; align-items: center; gap: 12px; padding: 11px 28px; border-radius: 999px;
    background: rgba(255,255,255,0.12); border: 1.5px solid rgba(255,255,255,0.2);
    color: rgba(255,255,255,0.92); font-size: 22px; font-weight: 800;
  }
</style></head>
<body>
  <div class="top-band">
    <div class="header-box">
      <div class="top-pill">${mascotHtml}<span>${escapeHtml(params.pillText)}</span></div>
      <div class="main-title">${escapeHtml(params.mainTitle)}</div>
      <div class="hook-sub">(${escapeHtml(params.hookSub)})</div>
    </div>
  </div>
  <div class="paper-sheet">${wmHtml}</div>
  <div class="bottom-band">
    <div class="brand-pill">${mascotHtml}<span>${escapeHtml(params.footerText)}</span></div>
  </div>
</body></html>`;
}

function buildNativeCardHtml(params: {
  index: number;
  total: number;
  situationVi: string;
  textbookZh: string;
  textbookPinyin: string;
  textbookVi?: string;
  textbookNoteVi: string;
  nativeZh: string;
  nativePinyin: string;
  nativeVi: string;
  phase: 'textbook' | 'native';
}): string {
  const showNative = params.phase === 'native';
  return `<!DOCTYPE html>
<html lang="vi"><head><meta charset="utf-8"/><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1080px; height: 580px; background: transparent; overflow: hidden;
    font-family: "Be Vietnam Pro", "Segoe UI", "Microsoft YaHei", sans-serif;
  }
  body {
    padding: 14px 62px 0;
    display: flex; flex-direction: column; gap: 14px;
  }
  .sit-row {
    display: flex; align-items: center; justify-content: space-between;
  }
  .sit-pill {
    padding: 8px 20px; border-radius: 999px;
    background: #FEF3C7; border: 2px solid #F59E0B; color: #92400E;
    font-size: 22px; font-weight: 900;
  }
  .counter { font-size: 23px; font-weight: 900; color: #57534E; }
  .box {
    border-radius: 24px; padding: 18px 28px;
    display: flex; flex-direction: column; gap: 5px;
    box-shadow: 0 8px 22px rgba(70, 50, 37, 0.08);
  }
  .box-tb {
    background: ${showNative ? 'rgba(255,255,255,0.78)' : '#FFF1F2'};
    border: 3.5px solid ${showNative ? '#E7E5E4' : '#F43F5E'};
    opacity: ${showNative ? '0.78' : '1'};
  }
  .box-nat {
    background: ${showNative ? '#ECFDF5' : 'rgba(255,255,255,0.65)'};
    border: 4px solid ${showNative ? '#10B981' : '#D6D3D1'};
    min-height: 210px; justify-content: center;
  }
  .tag { font-size: 18px; font-weight: 900; letter-spacing: 0.6px; }
  .tag-tb { color: #E11D48; }
  .tag-nat { color: #059669; }
  .zh-tb { font-family: "Microsoft YaHei", sans-serif; font-size: 42px; font-weight: 900; color: #1C1917; line-height: 1.12; ${showNative ? 'text-decoration: line-through; color: #78716C;' : ''} }
  .py-tb { font-size: 22px; font-weight: 700; color: #78716C; }
  .vi-tb { font-size: 23px; font-weight: 800; color: #292524; }
  .note-tb { font-size: 20px; font-weight: 700; color: #9F1239; }
  .zh-nat { font-family: "Microsoft YaHei", sans-serif; font-size: 52px; font-weight: 900; color: #064E3B; line-height: 1.14; }
  .py-nat { font-size: 26px; font-weight: 800; color: #059669; }
  .vi-nat { font-size: 26px; font-weight: 800; color: #1C1917; }
  .waiting { text-align: center; font-size: 27px; font-weight: 800; color: #A8A29E; }
</style></head>
<body>
  <div class="sit-row">
    <div class="sit-pill">💬 ${escapeHtml(params.situationVi)}</div>
    <div class="counter">Câu ${params.index + 1}/${params.total}</div>
  </div>
  <div class="box box-tb">
    <div class="tag tag-tb">❌ SÁCH GIÁO KHOA (HƠI CỨNG)</div>
    <div class="zh-tb">${escapeHtml(params.textbookZh)}</div>
    <div class="py-tb">${escapeHtml(params.textbookPinyin)}</div>
    ${params.textbookVi ? `<div class="vi-tb">${escapeHtml(params.textbookVi)}</div>` : ''}
    <div class="note-tb">👉 ${escapeHtml(params.textbookNoteVi)}</div>
  </div>
  <div class="box box-nat">
    ${
      showNative
        ? `<div class="tag tag-nat">✅ NGƯỜI TRUNG NÓI THẬT NGOÀI ĐỜI</div>
           <div class="zh-nat">${escapeHtml(params.nativeZh)}</div>
           <div class="py-nat">${escapeHtml(params.nativePinyin)}</div>
           <div class="vi-nat">${escapeHtml(params.nativeVi)}</div>`
        : `<div class="waiting">👀 Người Trung ngoài đời nói thế nào?</div>`
    }
  </div>
</body></html>`;
}

function buildReflexCardHtml(params: {
  index: number;
  total: number;
  promptVi: string;
  hintVi: string;
  answerZh: string;
  answerPinyin: string;
  answerVi: string;
  state: '3' | '2' | '1' | 'reveal';
}): string {
  const isReveal = params.state === 'reveal';
  const countColor = params.state === '3' ? '#059669' : params.state === '2' ? '#D97706' : '#DC2626';
  return `<!DOCTYPE html>
<html lang="vi"><head><meta charset="utf-8"/><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1080px; height: 580px; background: transparent; overflow: hidden;
    font-family: "Be Vietnam Pro", "Segoe UI", "Microsoft YaHei", sans-serif;
  }
  body {
    padding: 20px 62px 0;
    display: flex; flex-direction: column; gap: 22px;
  }
  .top-row { display: flex; align-items: center; justify-content: space-between; }
  .badge {
    padding: 9px 22px; border-radius: 999px;
    background: ${isReveal ? '#D1FAE5' : '#FEF3C7'};
    border: 2px solid ${isReveal ? '#10B981' : '#F59E0B'};
    color: ${isReveal ? '#065F46' : '#92400E'};
    font-size: 22px; font-weight: 900;
  }
  .counter { font-size: 24px; font-weight: 900; color: #57534E; }
  .prompt-card {
    background: rgba(255,255,255,0.94); border: 3px solid #E5DDD0; border-radius: 26px;
    padding: 26px 32px; text-align: center; box-shadow: 0 8px 22px rgba(70,50,37,0.08);
  }
  .prompt-vi { font-size: 40px; font-weight: 900; color: #1C1917; line-height: 1.25; }
  .hint-vi { margin-top: 10px; font-size: 23px; font-weight: 700; color: #B45309; }
  .bottom-zone {
    flex: 1; display: flex; align-items: center; justify-content: center;
  }
  .ring {
    width: 210px; height: 210px; border-radius: 999px;
    background: #FFFFFF; border: 14px solid ${countColor};
    box-shadow: 0 12px 30px rgba(0,0,0,0.12);
    display: flex; flex-direction: column; align-items: center; justify-content: center;
  }
  .ring-num { font-size: 112px; font-weight: 900; color: ${countColor}; line-height: 1; }
  .ring-lbl { font-size: 18px; font-weight: 800; color: #78716C; margin-top: 2px; }
  .ans-card {
    width: 100%; background: #ECFDF5; border: 4px solid #10B981; border-radius: 28px;
    padding: 26px 32px; text-align: center;
    box-shadow: 0 10px 26px rgba(5, 150, 105, 0.14);
    display: flex; flex-direction: column; gap: 8px;
  }
  .ans-zh { font-family: "Microsoft YaHei", sans-serif; font-size: 62px; font-weight: 900; color: #064E3B; line-height: 1.15; }
  .ans-py { font-size: 30px; font-weight: 800; color: #059669; }
  .ans-vi { font-size: 26px; font-weight: 800; color: #1C1917; }
</style></head>
<body>
  <div class="top-row">
    <div class="badge">${isReveal ? '✅ ĐÁP ÁN CHUẨN BẢN XỨ' : '⏱️ NÓI TO TRONG 3 GIÂY!'}</div>
    <div class="counter">Thử thách ${params.index + 1}/${params.total}</div>
  </div>
  <div class="prompt-card">
    <div class="prompt-vi">“${escapeHtml(params.promptVi)}”</div>
    <div class="hint-vi">💡 ${escapeHtml(params.hintVi)}</div>
  </div>
  <div class="bottom-zone">
    ${
      isReveal
        ? `<div class="ans-card">
             <div class="ans-zh">${escapeHtml(params.answerZh)}</div>
             <div class="ans-py">${escapeHtml(params.answerPinyin)}</div>
             <div class="ans-vi">${escapeHtml(params.answerVi)}</div>
           </div>`
        : `<div class="ring">
             <div class="ring-num">${params.state}</div>
             <div class="ring-lbl">GIÂY</div>
           </div>`
    }
  </div>
</body></html>`;
}

/**
 * GPU-accelerated Interactive Chinese Reels Studio (1080x1920, 30fps, 0 AI-label) for:
 *   1. Sách giáo khoa vs. Người Trung nói thật (`native-reel`)
 *   2. Thử thách Phản xạ 3 giây (`reflex-reel`)
 */
export class InteractiveReelStudio {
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

  private resolveAudioAsset(name: string): string | undefined {
    const p = path.join(this.config.paths.appRoot, 'assets', 'audio', name);
    return fs.existsSync(p) ? p : undefined;
  }

  private resolveMascotUri(): string {
    return (
      fileToDataUri(this.config.paths.mascotSvgPath, 'image/svg+xml') ||
      fileToDataUri(this.config.paths.mascotIconPath, 'image/png')
    );
  }

  private async renderPng(html: string, outPath: string, width: number, height: number, omitBackground: boolean): Promise<void> {
    const browser = await this.getBrowser();
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    try {
      await page.setContent(html, { waitUntil: 'load' });
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      await page.screenshot({ path: outPath, type: 'png', omitBackground });
    } finally {
      await page.close();
    }
  }

  private async synthesizeSafeClip(text: string, outWav: string, voice: string, pitch: string, rate: string, tmpDir: string): Promise<number> {
    try {
      const res = await synthesizeChineseUtterance({
        text,
        outWavPath: outWav,
        voice,
        pitch,
        rate,
        tmpDir,
      });
      return Math.max(0.8, res.durationSec);
    } catch {
      const est = Math.max(1.3, Math.min(3.4, Array.from(text).length * 0.24 + 0.55));
      await buildSilentWav(outWav, est);
      return est;
    }
  }

  private async mixMasterAudio(params: {
    workDir: string;
    voiceClips: Array<{ wavPath: string; startSec: number }>;
    sfxCues: Array<{ file: string; delayMs: number; volume: number }>;
    totalDurationSec: number;
    outM4aPath: string;
  }): Promise<void> {
    const durStr = params.totalDurationSec.toFixed(3);
    const fadeOut = Math.max(0.5, params.totalDurationSec - 1.1).toFixed(3);
    const bgmPath = this.resolveAudioAsset('bgm-upbeat-piano.mp3') ?? this.resolveAudioAsset('bgm-lofi-piano.mp3');

    const args: string[] = ['-y', '-f', 'lavfi', '-i', `anullsrc=r=44100:cl=stereo:d=${durStr}`];
    const filters: string[] = [];
    const mixInputs: string[] = ['[0:a]'];
    let idx = 1;

    if (bgmPath) {
      args.push('-stream_loop', '-1', '-i', bgmPath);
      filters.push(
        `[${idx}:a]aresample=44100,aformat=channel_layouts=stereo,atrim=0:${durStr},afade=t=in:st=0:d=0.4,afade=t=out:st=${fadeOut}:d=1.0,volume=0.13[bgm]`,
      );
      mixInputs.push('[bgm]');
      idx++;
    }

    for (let i = 0; i < params.voiceClips.length; i++) {
      const clip = params.voiceClips[i];
      args.push('-i', clip.wavPath);
      const delayMs = Math.max(0, Math.round(clip.startSec * 1000));
      const lbl = `v${i}`;
      filters.push(
        `[${idx}:a]aresample=44100,aformat=channel_layouts=stereo,volume=1.18,adelay=${delayMs}|${delayMs}[${lbl}]`,
      );
      mixInputs.push(`[${lbl}]`);
      idx++;
    }

    const sfxByFile = new Map<string, Array<{ delayMs: number; volume: number }>>();
    for (const c of params.sfxCues) {
      const arr = sfxByFile.get(c.file) ?? [];
      arr.push({ delayMs: c.delayMs, volume: c.volume });
      sfxByFile.set(c.file, arr);
    }

    let sfxId = 0;
    for (const [file, list] of sfxByFile.entries()) {
      args.push('-i', file);
      const inIdx = idx++;
      if (list.length === 1) {
        const lbl = `sx${sfxId++}`;
        filters.push(
          `[${inIdx}:a]aresample=44100,aformat=channel_layouts=stereo,volume=${list[0].volume.toFixed(2)},adelay=${list[0].delayMs}|${list[0].delayMs}[${lbl}]`,
        );
        mixInputs.push(`[${lbl}]`);
      } else {
        const splits = list.map((_, k) => `sp_${inIdx}_${k}`);
        filters.push(
          `[${inIdx}:a]aresample=44100,aformat=channel_layouts=stereo,asplit=${list.length}${splits.map((s) => `[${s}]`).join('')}`,
        );
        list.forEach((cue, k) => {
          const lbl = `sx${sfxId++}`;
          filters.push(
            `[${splits[k]}]volume=${cue.volume.toFixed(2)},adelay=${cue.delayMs}|${cue.delayMs}[${lbl}]`,
          );
          mixInputs.push(`[${lbl}]`);
        });
      }
    }

    filters.push(
      `${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95[aout]`,
    );

    args.push(
      '-filter_complex', filters.join(';'),
      '-map', '[aout]',
      '-t', durStr,
      '-c:a', 'aac',
      '-b:a', '160k',
      '-ar', '44100',
      '-ac', '2',
      params.outM4aPath,
    );
    await execFileAsync('ffmpeg', args, { shell: false, timeout: 60_000 });
  }

  async renderNativeVsTextbookReel(params: {
    script: NativeVsTextbookScript;
    outputVideoPath: string;
    tmpDir: string;
  }): Promise<RenderInteractiveReelResult> {
    const items = params.script.items.slice(0, 4);
    const workDir = path.join(params.tmpDir, `native_reel_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(path.dirname(params.outputVideoPath), { recursive: true });

    try {
      const voiceClips: Array<{ wavPath: string; startSec: number }> = [];
      const sfxCues: Array<{ file: string; delayMs: number; volume: number }> = [];
      const cardSpans: Array<{ pngPath: string; startSec: number; endSec: number }> = [];
      const pandaSpans: string[] = [];
      const duckSpans: string[] = [];

      const introSfx = this.resolveAudioAsset('sfx-intro-chime.wav');
      const popSfx = this.resolveAudioAsset('sfx-pop-turn.wav');
      const dingSfx = this.resolveAudioAsset('sfx-ding-reveal.wav');
      if (introSfx) sfxCues.push({ file: introSfx, delayMs: 20, volume: 0.28 });

      let cursor = 0.35;
      const cardRenderJobs: Promise<void>[] = [];

      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const tbWav = path.join(workDir, `tb_${i}.wav`);
        const natWav = path.join(workDir, `nat_${i}.wav`);
        const tbDur = await this.synthesizeSafeClip(it.textbookZh, tbWav, CHINESE_MALE_VOICE, '+0Hz', '-5%', workDir);
        const natDur = await this.synthesizeSafeClip(it.nativeZh, natWav, CHINESE_FEMALE_VOICE, '+3Hz', '-4%', workDir);

        // Phase A: Textbook (Panda speaks)
        const tbStart = cursor;
        const tbEnd = tbStart + tbDur + 0.45;
        voiceClips.push({ wavPath: tbWav, startSec: tbStart + 0.08 });
        if (popSfx && i > 0) sfxCues.push({ file: popSfx, delayMs: Math.round(tbStart * 1000), volume: 0.2 });
        pandaSpans.push(`between(t,${tbStart.toFixed(3)},${tbEnd.toFixed(3)})`);

        const tbPng = path.join(workDir, `card_tb_${i}.png`);
        cardSpans.push({ pngPath: tbPng, startSec: tbStart, endSec: tbEnd });
        cardRenderJobs.push(
          this.renderPng(
            buildNativeCardHtml({ index: i, total: items.length, ...it, phase: 'textbook' }),
            tbPng,
            1080,
            580,
            true,
          ),
        );

        // Phase B: Native reveal (DING! + Duck speaks)
        const natStart = tbEnd;
        const natEnd = natStart + natDur + 0.75;
        if (dingSfx) sfxCues.push({ file: dingSfx, delayMs: Math.round(natStart * 1000), volume: 0.3 });
        voiceClips.push({ wavPath: natWav, startSec: natStart + 0.14 });
        duckSpans.push(`between(t,${natStart.toFixed(3)},${natEnd.toFixed(3)})`);

        const natPng = path.join(workDir, `card_nat_${i}.png`);
        cardSpans.push({ pngPath: natPng, startSec: natStart, endSec: natEnd });
        cardRenderJobs.push(
          this.renderPng(
            buildNativeCardHtml({ index: i, total: items.length, ...it, phase: 'native' }),
            natPng,
            1080,
            580,
            true,
          ),
        );

        cursor = natEnd;
      }

      const totalDurationSec = cursor + 0.45;
      const bgPng = path.join(workDir, 'bg.png');
      const stagePandaA = path.join(workDir, 'pa.png');
      const stagePandaB = path.join(workDir, 'pb.png');
      const stageDuckA = path.join(workDir, 'da.png');
      const stageDuckB = path.join(workDir, 'db.png');

      await Promise.all([
        ...cardRenderJobs,
        this.renderPng(
          buildInteractiveBackdropHtml({
            bandTop: '#1F4432',
            bandBot: '#153124',
            pillText: `HỌC TIẾNG TRUNG CÙNG YUXIVO • HSK ${params.script.hskLevel}`,
            mainTitle: 'SÁCH GIÁO KHOA VS. BẢN XỨ',
            hookSub: params.script.hookBannerVi,
            footerText: 'Gấu Trúc & Vịt Trắng • Nói tự nhiên như người bản xứ',
            mascotUri: this.resolveMascotUri(),
          }),
          bgPng,
          1080,
          1920,
          false,
        ),
        this.renderPng(buildDuoStageHtml('panda_a'), stagePandaA, 1080, 576, true),
        this.renderPng(buildDuoStageHtml('panda_b'), stagePandaB, 1080, 576, true),
        this.renderPng(buildDuoStageHtml('duck_a'), stageDuckA, 1080, 576, true),
        this.renderPng(buildDuoStageHtml('duck_b'), stageDuckB, 1080, 576, true),
      ]);

      const masterM4a = path.join(workDir, 'master.m4a');
      await this.mixMasterAudio({
        workDir,
        voiceClips,
        sfxCues,
        totalDurationSec,
        outM4aPath: masterM4a,
      });

      const durStr = totalDurationSec.toFixed(3);
      const ffmpegArgs: string[] = [
        '-y',
        '-i', bgPng,
        '-i', masterM4a,
        '-i', stagePandaA,
        '-i', stagePandaB,
        '-i', stageDuckA,
        '-i', stageDuckB,
        ...cardSpans.flatMap((c) => ['-i', c.pngPath]),
      ];

      const loop30 = (idx: number, lbl: string, extra = ''): string =>
        `[${idx}:v]${extra}loop=-1:size=1:start=0,setpts=N/30/TB,trim=duration=${durStr}[${lbl}]`;
      const orExpr = (list: string[]): string => (list.length > 0 ? `(${list.join('+')})` : '0');
      const duckZone = orExpr(duckSpans);
      const pandaZone = `not(${duckZone})`;
      const talkPulse = `lt(mod(t*4.2,1),0.52)`;

      const filters: string[] = [
        loop30(0, 'bg', 'format=yuv420p,setsar=1,'),
        loop30(2, 'spa'),
        loop30(3, 'spb'),
        loop30(4, 'sda'),
        loop30(5, 'sdb'),
        `[bg][spa]overlay=x=0:y=1004:enable='(${pandaZone}*not(${talkPulse}))':shortest=1[vs1]`,
        `[vs1][spb]overlay=x=0:y=1004:enable='(${pandaZone}*${talkPulse})':shortest=1[vs2]`,
        `[vs2][sda]overlay=x=0:y=1004:enable='(${duckZone}*not(${talkPulse}))':shortest=1[vs3]`,
        `[vs3][sdb]overlay=x=0:y=1004:enable='(${duckZone}*${talkPulse})':shortest=1[v_stage]`,
      ];

      let prev = 'v_stage';
      cardSpans.forEach((c, idx) => {
        const inIdx = 6 + idx;
        const clbl = `c${idx}`;
        const outLbl = idx === cardSpans.length - 1 ? 'vout' : `vc${idx}`;
        const end = idx === cardSpans.length - 1 ? totalDurationSec : c.endSec;
        filters.push(loop30(inIdx, clbl));
        filters.push(
          `[${prev}][${clbl}]overlay=x=0:y=424:enable='between(t,${c.startSec.toFixed(3)},${end.toFixed(3)})':shortest=1${idx === cardSpans.length - 1 ? ',format=yuv420p' : ''}[${outLbl}]`,
        );
        prev = outLbl;
      });

      const encoder = await getBestH264EncoderArgs({ crf: 21, bitrateK: 4500 });
      ffmpegArgs.push(
        '-filter_complex', filters.join(';'),
        '-map', '[vout]',
        '-map', '1:a:0',
        '-t', durStr,
        '-r', '30',
        ...encoder.args,
        '-c:a', 'copy',
        '-movflags', '+faststart',
        params.outputVideoPath,
      );
      await execFileAsync('ffmpeg', ffmpegArgs, { shell: false, timeout: 180_000 });

      return {
        outputVideoPath: params.outputVideoPath,
        durationSec: totalDurationSec,
        itemCount: items.length,
      };
    } finally {
      if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  async renderReflexChallengeReel(params: {
    script: ReflexChallengeScript;
    outputVideoPath: string;
    tmpDir: string;
  }): Promise<RenderInteractiveReelResult> {
    const items = params.script.items.slice(0, 3);
    const workDir = path.join(params.tmpDir, `reflex_reel_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(path.dirname(params.outputVideoPath), { recursive: true });

    try {
      const voiceClips: Array<{ wavPath: string; startSec: number }> = [];
      const sfxCues: Array<{ file: string; delayMs: number; volume: number }> = [];
      const cardSpans: Array<{ pngPath: string; startSec: number; endSec: number }> = [];
      const duckSpans: string[] = [];
      const pandaSpans: string[] = [];

      const introSfx = this.resolveAudioAsset('sfx-intro-chime.wav');
      const tickSfx = this.resolveAudioAsset('sfx-tick.wav');
      const dingSfx = this.resolveAudioAsset('sfx-ding-reveal.wav');
      if (introSfx) sfxCues.push({ file: introSfx, delayMs: 20, volume: 0.28 });

      let cursor = 0.35;
      const cardRenderJobs: Promise<void>[] = [];

      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const duckWav = path.join(workDir, `ans_duck_${i}.wav`);
        const pandaWav = path.join(workDir, `ans_panda_${i}.wav`);
        const duckDur = await this.synthesizeSafeClip(it.answerZh, duckWav, CHINESE_FEMALE_VOICE, '+3Hz', '-6%', workDir);
        const pandaDur = await this.synthesizeSafeClip(it.answerZh, pandaWav, CHINESE_MALE_VOICE, '+0Hz', '-5%', workDir);

        // 3..2..1 countdown (1.0s each + crisp tick SFX!)
        for (const secLabel of ['3', '2', '1'] as const) {
          const st = cursor;
          const en = st + 1.0;
          if (tickSfx) sfxCues.push({ file: tickSfx, delayMs: Math.round(st * 1000), volume: 0.34 });
          const png = path.join(workDir, `cd_${i}_${secLabel}.png`);
          cardSpans.push({ pngPath: png, startSec: st, endSec: en });
          cardRenderJobs.push(
            this.renderPng(
              buildReflexCardHtml({ index: i, total: items.length, ...it, state: secLabel }),
              png,
              1080,
              580,
              true,
            ),
          );
          cursor = en;
        }

        // Reveal phase: DING! + Duck reads -> Panda repeats!
        const revStart = cursor;
        if (dingSfx) sfxCues.push({ file: dingSfx, delayMs: Math.round(revStart * 1000), volume: 0.34 });
        const dStart = revStart + 0.16;
        const dEnd = dStart + duckDur;
        const pStart = dEnd + 0.24;
        const pEnd = pStart + pandaDur;
        const revEnd = pEnd + 0.65;

        voiceClips.push({ wavPath: duckWav, startSec: dStart });
        voiceClips.push({ wavPath: pandaWav, startSec: pStart });
        duckSpans.push(`between(t,${dStart.toFixed(3)},${dEnd.toFixed(3)})`);
        pandaSpans.push(`between(t,${pStart.toFixed(3)},${pEnd.toFixed(3)})`);

        const revPng = path.join(workDir, `rev_${i}.png`);
        cardSpans.push({ pngPath: revPng, startSec: revStart, endSec: revEnd });
        cardRenderJobs.push(
          this.renderPng(
            buildReflexCardHtml({ index: i, total: items.length, ...it, state: 'reveal' }),
            revPng,
            1080,
            580,
            true,
          ),
        );

        cursor = revEnd;
      }

      const totalDurationSec = cursor + 0.4;
      const bgPng = path.join(workDir, 'bg.png');
      const stageIdle = path.join(workDir, 'idle.png');
      const stagePandaA = path.join(workDir, 'pa.png');
      const stagePandaB = path.join(workDir, 'pb.png');
      const stageDuckA = path.join(workDir, 'da.png');
      const stageDuckB = path.join(workDir, 'db.png');

      await Promise.all([
        ...cardRenderJobs,
        this.renderPng(
          buildInteractiveBackdropHtml({
            bandTop: '#463225',
            bandBot: '#332319',
            pillText: `THỬ THÁCH PHẢN XẠ • HSK ${params.script.hskLevel}`,
            mainTitle: 'PHẢN XẠ TIẾNG TRUNG 3 GIÂY',
            hookSub: params.script.hookBannerVi,
            footerText: 'Học Tiếng Trung cùng Yuxivo • Comment điểm 1/3 – 3/3 nhé!',
            mascotUri: this.resolveMascotUri(),
          }),
          bgPng,
          1080,
          1920,
          false,
        ),
        this.renderPng(buildDuoStageHtml('idle'), stageIdle, 1080, 576, true),
        this.renderPng(buildDuoStageHtml('panda_a'), stagePandaA, 1080, 576, true),
        this.renderPng(buildDuoStageHtml('panda_b'), stagePandaB, 1080, 576, true),
        this.renderPng(buildDuoStageHtml('duck_a'), stageDuckA, 1080, 576, true),
        this.renderPng(buildDuoStageHtml('duck_b'), stageDuckB, 1080, 576, true),
      ]);

      const masterM4a = path.join(workDir, 'master.m4a');
      await this.mixMasterAudio({
        workDir,
        voiceClips,
        sfxCues,
        totalDurationSec,
        outM4aPath: masterM4a,
      });

      const durStr = totalDurationSec.toFixed(3);
      const ffmpegArgs: string[] = [
        '-y',
        '-i', bgPng,
        '-i', masterM4a,
        '-i', stageIdle,
        '-i', stagePandaA,
        '-i', stagePandaB,
        '-i', stageDuckA,
        '-i', stageDuckB,
        ...cardSpans.flatMap((c) => ['-i', c.pngPath]),
      ];

      const loop30 = (idx: number, lbl: string, extra = ''): string =>
        `[${idx}:v]${extra}loop=-1:size=1:start=0,setpts=N/30/TB,trim=duration=${durStr}[${lbl}]`;
      const orExpr = (list: string[]): string => (list.length > 0 ? `(${list.join('+')})` : '0');
      const duckZone = orExpr(duckSpans);
      const pandaZone = orExpr(pandaSpans);
      const idleZone = `(not(${duckZone})*not(${pandaZone}))`;
      const talkPulse = `lt(mod(t*4.2,1),0.52)`;

      const filters: string[] = [
        loop30(0, 'bg', 'format=yuv420p,setsar=1,'),
        loop30(2, 'sidle'),
        loop30(3, 'spa'),
        loop30(4, 'spb'),
        loop30(5, 'sda'),
        loop30(6, 'sdb'),
        `[bg][sidle]overlay=x=0:y=1004:enable='${idleZone}':shortest=1[vs0]`,
        `[vs0][spa]overlay=x=0:y=1004:enable='(${pandaZone}*not(${talkPulse}))':shortest=1[vs1]`,
        `[vs1][spb]overlay=x=0:y=1004:enable='(${pandaZone}*${talkPulse})':shortest=1[vs2]`,
        `[vs2][sda]overlay=x=0:y=1004:enable='(${duckZone}*not(${talkPulse}))':shortest=1[vs3]`,
        `[vs3][sdb]overlay=x=0:y=1004:enable='(${duckZone}*${talkPulse})':shortest=1[v_stage]`,
      ];

      let prev = 'v_stage';
      cardSpans.forEach((c, idx) => {
        const inIdx = 7 + idx;
        const clbl = `c${idx}`;
        const outLbl = idx === cardSpans.length - 1 ? 'vout' : `vc${idx}`;
        const end = idx === cardSpans.length - 1 ? totalDurationSec : c.endSec;
        filters.push(loop30(inIdx, clbl));
        filters.push(
          `[${prev}][${clbl}]overlay=x=0:y=424:enable='between(t,${c.startSec.toFixed(3)},${end.toFixed(3)})':shortest=1${idx === cardSpans.length - 1 ? ',format=yuv420p' : ''}[${outLbl}]`,
        );
        prev = outLbl;
      });

      const encoder = await getBestH264EncoderArgs({ crf: 21, bitrateK: 4500 });
      ffmpegArgs.push(
        '-filter_complex', filters.join(';'),
        '-map', '[vout]',
        '-map', '1:a:0',
        '-t', durStr,
        '-r', '30',
        ...encoder.args,
        '-c:a', 'copy',
        '-movflags', '+faststart',
        params.outputVideoPath,
      );
      await execFileAsync('ffmpeg', ffmpegArgs, { shell: false, timeout: 180_000 });

      return {
        outputVideoPath: params.outputVideoPath,
        durationSec: totalDurationSec,
        itemCount: items.length,
      };
    } finally {
      if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
}

export type { TimedSpeechSegment };
