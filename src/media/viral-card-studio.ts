import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser } from 'playwright-core';
import type { BotConfig } from '../config/env.js';
import { escapeHtml } from '../core/security.js';
import type { HanziStoryPayload, SlangTrapPayload } from '../core/types.js';
import { detectChromiumExecutable } from './card-renderer.js';
import { buildCrumpledPaperCss } from './vocab-meme-reel-studio.js';

function fileToDataUri(filePath: string, mime: string): string {
  if (!fs.existsSync(filePath)) return '';
  return `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`;
}

function buildMiniPandaAvatarSvg(): string {
  return `<svg width="74" height="74" viewBox="0 0 120 120" xmlns="http://www.w3.org/2000/svg">
    <circle cx="60" cy="60" r="56" fill="#FEF3C7" stroke="#D97706" stroke-width="4"/>
    <circle cx="34" cy="36" r="14" fill="#1E293B"/>
    <circle cx="86" cy="36" r="14" fill="#1E293B"/>
    <ellipse cx="60" cy="64" rx="34" ry="30" fill="#FFFFFF" stroke="#1E293B" stroke-width="3.5"/>
    <ellipse cx="45" cy="61" rx="10" ry="8" fill="#1E293B" transform="rotate(-10 45 61)"/>
    <ellipse cx="75" cy="61" rx="10" ry="8" fill="#1E293B" transform="rotate(10 75 61)"/>
    <circle cx="47" cy="59" r="3" fill="#FFFFFF"/>
    <circle cx="73" cy="59" r="3" fill="#FFFFFF"/>
    <ellipse cx="35" cy="72" rx="6" ry="3.5" fill="#FDA4AF"/>
    <ellipse cx="85" cy="72" rx="6" ry="3.5" fill="#FDA4AF"/>
    <ellipse cx="60" cy="70" rx="4.5" ry="3" fill="#1E293B"/>
    <path d="M52 77 Q60 85 68 77" fill="none" stroke="#1E293B" stroke-width="3" stroke-linecap="round"/>
  </svg>`;
}

function buildMiniDuckAvatarSvg(): string {
  return `<svg width="74" height="74" viewBox="0 0 120 120" xmlns="http://www.w3.org/2000/svg">
    <circle cx="60" cy="60" r="56" fill="#D1FAE5" stroke="#059669" stroke-width="4"/>
    <path d="M56 30 Q60 18 66 26 Q71 20 68 32" fill="#FFFDF7" stroke="#1E293B" stroke-width="3" stroke-linejoin="round"/>
    <ellipse cx="60" cy="65" rx="33" ry="30" fill="#FFFDF7" stroke="#1E293B" stroke-width="3.5"/>
    <circle cx="46" cy="60" r="5.5" fill="#1E293B"/>
    <circle cx="48" cy="58" r="2" fill="#FFFFFF"/>
    <circle cx="74" cy="60" r="5.5" fill="#1E293B"/>
    <circle cx="76" cy="58" r="2" fill="#FFFFFF"/>
    <ellipse cx="36" cy="71" rx="6" ry="3.5" fill="#FDA4AF"/>
    <ellipse cx="84" cy="71" rx="6" ry="3.5" fill="#FDA4AF"/>
    <path d="M47 72 Q60 64 73 72 Q69 83 60 82 Q51 83 47 72 Z" fill="#FB923C" stroke="#1E293B" stroke-width="3"/>
  </svg>`;
}

export function buildSlangTrapCardHtml(payload: SlangTrapPayload, mascotUri: string): string {
  const isToneTrap = payload.mode === 'tone-trap';
  const bandTop = isToneTrap ? '#463225' : '#1E4031';
  const bandBot = isToneTrap ? '#312218' : '#142B21';
  const midSymbol = isToneTrap ? 'VS' : '→';
  const paperCss = buildCrumpledPaperCss();
  const mascotHtml = mascotUri
    ? `<img class="brand-icon" src="${mascotUri}" alt="Yuxivo" />`
    : `<span class="brand-dot"></span>`;

  const leftZhSize = Array.from(payload.leftItem.zh).length <= 2 ? 96 : Array.from(payload.leftItem.zh).length <= 4 ? 72 : 58;
  const rightZhSize = Array.from(payload.rightItem.zh).length <= 2 ? 96 : Array.from(payload.rightItem.zh).length <= 4 ? 72 : 58;

  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1080px; height: 1350px;
    font-family: "Be Vietnam Pro", "Segoe UI", "Microsoft YaHei", sans-serif;
    overflow: hidden; position: relative;
    background: ${bandTop};
    -webkit-font-smoothing: antialiased;
  }
  .top-band {
    height: 248px; padding: 34px 56px 26px;
    background: linear-gradient(180deg, ${bandTop} 0%, ${bandBot} 100%);
    display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; gap: 12px;
    border-bottom: 5px solid rgba(0, 0, 0, 0.16);
  }
  .top-pill {
    display: inline-flex; align-items: center; gap: 10px;
    padding: 7px 22px; border-radius: 999px;
    background: rgba(255,255,255,0.14); border: 1.5px solid rgba(255,255,255,0.25);
    color: #FEF3C7; font-size: 20px; font-weight: 800; letter-spacing: 0.7px;
  }
  .brand-icon { width: 28px; height: 28px; border-radius: 8px; }
  .brand-dot { width: 12px; height: 12px; border-radius: 50%; background: #34D399; }
  .title {
    color: #FFFFFF; font-size: 42px; font-weight: 900; line-height: 1.18; max-width: 960px;
  }
  .subtitle {
    color: rgba(255, 248, 236, 0.88); font-size: 23px; font-weight: 600; max-width: 920px;
  }
  .paper-body {
    height: 1004px; padding: 38px 54px 32px;
    ${paperCss}
    display: flex; flex-direction: column; gap: 28px;
  }
  .compare-row {
    display: grid; grid-template-columns: 1fr 74px 1fr; align-items: center; gap: 12px;
  }
  .card-box {
    background: rgba(255, 255, 255, 0.92);
    border-radius: 28px; padding: 26px 22px 28px; text-align: center;
    box-shadow: 0 10px 26px rgba(70, 50, 37, 0.08);
    display: flex; flex-direction: column; align-items: center; gap: 10px;
  }
  .card-left { border: 3.5px solid #F59E0B; }
  .card-right { border: 3.5px solid #10B981; }
  .box-tag {
    display: inline-block; padding: 6px 16px; border-radius: 999px;
    font-size: 17px; font-weight: 800; letter-spacing: 0.5px;
  }
  .tag-left { background: #FEF3C7; color: #92400E; }
  .tag-right { background: #D1FAE5; color: #065F46; }
  .hanzi {
    font-family: "Microsoft YaHei", "PingFang SC", sans-serif;
    font-weight: 900; color: #1C1917; line-height: 1.15; margin-top: 6px;
  }
  .pinyin { font-size: 32px; font-weight: 800; }
  .pin-left { color: #B45309; }
  .pin-right { color: #047857; }
  .meaning { font-size: 27px; font-weight: 800; color: #292524; margin-top: 2px; }
  .mid-badge {
    width: 72px; height: 72px; border-radius: 999px;
    background: linear-gradient(135deg, #F59E0B, #D97706);
    color: #FFFFFF; font-size: 30px; font-weight: 900;
    display: flex; align-items: center; justify-content: center;
    box-shadow: 0 8px 20px rgba(217, 119, 6, 0.35);
    border: 4px solid #FFFDF7;
  }
  .dialogue-panel {
    background: rgba(255, 255, 255, 0.88);
    border: 2.5px solid #E5DDD0; border-radius: 26px;
    padding: 24px 28px; display: flex; flex-direction: column; gap: 18px;
    box-shadow: 0 8px 20px rgba(70, 50, 37, 0.06);
  }
  .dialogue-head {
    font-size: 19px; font-weight: 900; letter-spacing: 0.8px; color: #78716C; text-transform: uppercase;
  }
  .bubble-row { display: flex; align-items: center; gap: 18px; }
  .bubble-row.reverse { flex-direction: row-reverse; }
  .bubble {
    flex: 1; padding: 16px 22px; border-radius: 22px;
    display: flex; flex-direction: column; gap: 4px;
  }
  .bubble-duck { background: #ECFDF5; border: 2px solid #A7F3D0; }
  .bubble-panda { background: #FFF7ED; border: 2px solid #FDE68A; }
  .b-zh { font-family: "Microsoft YaHei", sans-serif; font-size: 31px; font-weight: 900; color: #1C1917; }
  .b-py { font-size: 20px; font-weight: 700; color: #047857; }
  .bubble-panda .b-py { color: #B45309; }
  .b-vi { font-size: 23px; font-weight: 700; color: #292524; }
  .tip-box {
    margin-top: auto;
    background: linear-gradient(90deg, #FEF3C7 0%, #FFFBEB 100%);
    border-left: 8px solid #D97706; border-radius: 18px;
    padding: 20px 24px; font-size: 23px; font-weight: 700; color: #451A03; line-height: 1.4;
  }
  .bottom-band {
    height: 98px;
    background: linear-gradient(180deg, ${bandBot} 0%, ${bandTop} 100%);
    display: flex; align-items: center; justify-content: center;
  }
  .footer-pill {
    display: inline-flex; align-items: center; gap: 12px;
    padding: 10px 28px; border-radius: 999px;
    background: rgba(255,255,255,0.12); border: 1.5px solid rgba(255,255,255,0.2);
    color: rgba(255,255,255,0.92); font-size: 22px; font-weight: 800;
  }
</style>
</head>
<body>
  <div class="top-band">
    <div class="top-pill">${mascotHtml}<span>${escapeHtml(payload.badgeVi)}</span></div>
    <div class="title">${escapeHtml(payload.titleVi)}</div>
    <div class="subtitle">${escapeHtml(payload.subtitleVi)}</div>
  </div>
  <div class="paper-body">
    <div class="compare-row">
      <div class="card-box card-left">
        <div class="box-tag tag-left">${escapeHtml(payload.leftItem.labelVi)}</div>
        <div class="hanzi" style="font-size:${leftZhSize}px">${escapeHtml(payload.leftItem.zh)}</div>
        <div class="pinyin pin-left">${escapeHtml(payload.leftItem.pinyin)}</div>
        <div class="meaning">${escapeHtml(payload.leftItem.meaningVi)}</div>
      </div>
      <div class="mid-badge">${midSymbol}</div>
      <div class="card-box card-right">
        <div class="box-tag tag-right">${escapeHtml(payload.rightItem.labelVi)}</div>
        <div class="hanzi" style="font-size:${rightZhSize}px">${escapeHtml(payload.rightItem.zh)}</div>
        <div class="pinyin pin-right">${escapeHtml(payload.rightItem.pinyin)}</div>
        <div class="meaning">${escapeHtml(payload.rightItem.meaningVi)}</div>
      </div>
    </div>

    <div class="dialogue-panel">
      <div class="dialogue-head">💬 TÌNH HUỐNG THỰC TẾ — GẤU TRÚC &amp; VỊT TRẮNG</div>
      <div class="bubble-row">
        ${buildMiniDuckAvatarSvg()}
        <div class="bubble bubble-duck">
          <div class="b-zh">${escapeHtml(payload.dialogueDuck.zh)}</div>
          <div class="b-py">${escapeHtml(payload.dialogueDuck.pinyin)}</div>
          <div class="b-vi">${escapeHtml(payload.dialogueDuck.vi)}</div>
        </div>
      </div>
      <div class="bubble-row reverse">
        ${buildMiniPandaAvatarSvg()}
        <div class="bubble bubble-panda">
          <div class="b-zh">${escapeHtml(payload.dialoguePanda.zh)}</div>
          <div class="b-py">${escapeHtml(payload.dialoguePanda.pinyin)}</div>
          <div class="b-vi">${escapeHtml(payload.dialoguePanda.vi)}</div>
        </div>
      </div>
    </div>

    <div class="tip-box">💡 ${escapeHtml(payload.memoryTipVi)}</div>
  </div>
  <div class="bottom-band">
    <div class="footer-pill">${mascotHtml}<span>Học Tiếng Trung cùng Yuxivo • Lưu ngay kẻo quên!</span></div>
  </div>
</body>
</html>`;
}

export function buildHanziStoryCardHtml(payload: HanziStoryPayload, mascotUri: string): string {
  const paperCss = buildCrumpledPaperCss();
  const mascotHtml = mascotUri
    ? `<img class="brand-icon" src="${mascotUri}" alt="Yuxivo" />`
    : `<span class="brand-dot"></span>`;

  const rowsHtml = payload.items
    .slice(0, 3)
    .map((it, idx) => {
      const accent = idx === 0 ? '#D97706' : idx === 1 ? '#059669' : '#0284C7';
      const pillBg = idx === 0 ? '#FEF3C7' : idx === 1 ? '#D1FAE5' : '#E0F2FE';
      const pillFg = idx === 0 ? '#92400E' : idx === 1 ? '#065F46' : '#075985';
      const partsHtml = it.parts
        .slice(0, 3)
        .map(
          (p) => `
          <div class="part-chip" style="background:${pillBg};color:${pillFg};border-color:${accent}55">
            <span class="part-rad">${escapeHtml(p.radical)}</span>
            <span class="part-vi">${escapeHtml(p.meaningVi)}</span>
          </div>`,
        )
        .join('<span class="op-sym">+</span>');

      return `
      <div class="hanzi-row" style="border-left: 10px solid ${accent}">
        <div class="row-top">
          <div class="parts-wrap">${partsHtml}<span class="op-sym">=</span></div>
          <div class="result-wrap">
            <div class="big-char">${escapeHtml(it.char)}</div>
            <div class="res-meta">
              <div class="res-py" style="color:${accent}">${escapeHtml(it.pinyin)}</div>
              <div class="res-vi">${escapeHtml(it.meaningVi)}</div>
            </div>
          </div>
        </div>
        <div class="story-line">✨ ${escapeHtml(it.storyVi)}</div>
      </div>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1080px; height: 1350px;
    font-family: "Be Vietnam Pro", "Segoe UI", "Microsoft YaHei", sans-serif;
    overflow: hidden; position: relative;
    background: #1E4031;
    -webkit-font-smoothing: antialiased;
  }
  .top-band {
    height: 240px; padding: 32px 54px 24px;
    background: linear-gradient(180deg, #1E4031 0%, #142D22 100%);
    display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; gap: 11px;
    border-bottom: 5px solid rgba(0, 0, 0, 0.16);
  }
  .top-pill {
    display: inline-flex; align-items: center; gap: 10px;
    padding: 7px 22px; border-radius: 999px;
    background: rgba(255,255,255,0.14); border: 1.5px solid rgba(255,255,255,0.24);
    color: #FDE68A; font-size: 20px; font-weight: 800; letter-spacing: 0.7px;
  }
  .brand-icon { width: 28px; height: 28px; border-radius: 8px; }
  .brand-dot { width: 12px; height: 12px; border-radius: 50%; background: #34D399; }
  .title { color: #FFFFFF; font-size: 43px; font-weight: 900; line-height: 1.15; }
  .subtitle { color: rgba(255, 248, 236, 0.88); font-size: 23px; font-weight: 600; }
  .paper-body {
    height: 1012px; padding: 34px 52px;
    ${paperCss}
    display: flex; flex-direction: column; justify-content: space-between; gap: 24px;
  }
  .hanzi-row {
    flex: 1;
    background: rgba(255, 255, 255, 0.94);
    border-radius: 26px; padding: 24px 30px;
    box-shadow: 0 10px 24px rgba(70, 50, 37, 0.08);
    display: flex; flex-direction: column; justify-content: center; gap: 16px;
  }
  .row-top { display: flex; align-items: center; justify-content: space-between; gap: 20px; }
  .parts-wrap { display: flex; align-items: center; gap: 14px; flex-wrap: nowrap; }
  .part-chip {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    min-width: 126px; padding: 12px 16px; border-radius: 20px; border: 2px solid;
  }
  .part-rad { font-family: "Microsoft YaHei", sans-serif; font-size: 50px; font-weight: 900; line-height: 1.08; }
  .part-vi { font-size: 18px; font-weight: 800; margin-top: 4px; }
  .op-sym { font-size: 40px; font-weight: 900; color: #A8A29E; }
  .result-wrap { display: flex; align-items: center; gap: 18px; min-width: 310px; }
  .big-char {
    width: 112px; height: 112px; border-radius: 24px;
    background: #FAF5EC; border: 3px solid #E5DDD0;
    font-family: "Microsoft YaHei", sans-serif; font-size: 74px; font-weight: 900; color: #1C1917;
    display: flex; align-items: center; justify-content: center;
  }
  .res-meta { display: flex; flex-direction: column; gap: 4px; }
  .res-py { font-size: 30px; font-weight: 900; }
  .res-vi { font-size: 27px; font-weight: 800; color: #292524; }
  .story-line {
    background: #FAF7F2; border-radius: 16px; padding: 13px 20px;
    font-size: 23px; font-weight: 700; color: #44403C; line-height: 1.35;
  }
  .bottom-band {
    height: 98px;
    background: linear-gradient(180deg, #142D22 0%, #1E4031 100%);
    display: flex; align-items: center; justify-content: center;
  }
  .footer-pill {
    display: inline-flex; align-items: center; gap: 12px;
    padding: 10px 28px; border-radius: 999px;
    background: rgba(255,255,255,0.12); border: 1.5px solid rgba(255,255,255,0.2);
    color: rgba(255,255,255,0.92); font-size: 22px; font-weight: 800;
  }
</style>
</head>
<body>
  <div class="top-band">
    <div class="top-pill">${mascotHtml}<span>NHỚ CHỮ HÁN SIÊU TỐC • ${escapeHtml(payload.themeTag.toUpperCase())} • HSK ${payload.hskLevel}</span></div>
    <div class="title">${escapeHtml(payload.titleVi)}</div>
    <div class="subtitle">${escapeHtml(payload.subtitleVi)}</div>
  </div>
  <div class="paper-body">
    ${rowsHtml}
  </div>
  <div class="bottom-band">
    <div class="footer-pill">${mascotHtml}<span>Học Tiếng Trung cùng Yuxivo • Chiết tự 5 giây nhớ cả đời</span></div>
  </div>
</body>
</html>`;
}

/**
 * Pure HTML/CSS/SVG + Chromium Zero-AI-Label Card Studio for:
 *   1. Cú lừa thanh điệu & Tiếng lóng Douyin (`slang-trap`)
 *   2. Chiết tự nhớ Chữ Hán siêu tốc (`hanzi-story`)
 */
export class ViralCardStudio {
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

  private resolveMascotUri(): string {
    return (
      fileToDataUri(this.config.paths.mascotSvgPath, 'image/svg+xml') ||
      fileToDataUri(this.config.paths.mascotIconPath, 'image/png')
    );
  }

  private async renderCardPng(html: string, outPath: string): Promise<string> {
    const browser = await this.getBrowser();
    const page = await browser.newPage({ viewport: { width: 1080, height: 1350 }, deviceScaleFactor: 1 });
    try {
      await page.setContent(html, { waitUntil: 'load' });
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      await page.screenshot({ path: outPath, type: 'png' });
      return outPath;
    } finally {
      await page.close();
    }
  }

  async renderSlangTrapCard(payload: SlangTrapPayload, outPath: string): Promise<string> {
    const html = buildSlangTrapCardHtml(payload, this.resolveMascotUri());
    return this.renderCardPng(html, outPath);
  }

  async renderHanziStoryCard(payload: HanziStoryPayload, outPath: string): Promise<string> {
    const html = buildHanziStoryCardHtml(payload, this.resolveMascotUri());
    return this.renderCardPng(html, outPath);
  }
}
