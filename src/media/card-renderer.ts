import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser } from 'playwright-core';
import type { BotConfig } from '../config/env.js';
import { escapeHtml } from '../core/security.js';
import type {
  GrammarItem,
  MangaEpisode,
  MangaPanel,
  QuizPayload,
  VocabItem,
} from '../core/types.js';

const BROWSER_CANDIDATES = [
  process.env.FANPAGE_CHROME_PATH || '',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

export function detectChromiumExecutable(preferredPath?: string): string | undefined {
  const candidates = [preferredPath || '', ...BROWSER_CANDIDATES].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function fileToDataUri(filePath: string, mime: string): string {
  if (!fs.existsSync(filePath)) return '';
  const b64 = fs.readFileSync(filePath).toString('base64');
  return `data:${mime};base64,${b64}`;
}

function buildFallbackMangaPanelSvg(panelIndex: number, mascotDataUri: string): string {
  const palettes = [
    { bg1: '#ECFDF5', bg2: '#D1FAE5', accent: '#10B981', badge: '#FEF3C7' },
    { bg1: '#FEF9C3', bg2: '#FDE68A', accent: '#F59E0B', badge: '#ECFDF5' },
    { bg1: '#E0F2FE', bg2: '#BAE6FD', accent: '#0284C7', badge: '#FEF3C7' },
    { bg1: '#FCE7F3', bg2: '#FBCFE8', accent: '#EC4899', badge: '#D1FAE5' },
  ];
  const p = palettes[(panelIndex - 1) % palettes.length];
  const poses = [
    'translate(0,0) rotate(-4deg)',
    'translate(10px,4px) rotate(5deg)',
    'translate(-8px,0) scale(1.06)',
    'translate(0,-6px) rotate(-2deg) scale(1.08)',
  ];
  const pose = poses[(panelIndex - 1) % poses.length];

  return `
    <div style="
      position:absolute; inset:0;
      background: radial-gradient(circle at 50% 42%, ${p.bg1} 0%, ${p.bg2} 100%);
      overflow:hidden;
    ">
      <div style="
        position:absolute; inset:-40%;
        background: repeating-conic-gradient(from 0deg, rgba(255,255,255,0.28) 0deg 8deg, transparent 8deg 18deg);
        opacity: 0.7;
      "></div>
      <div style="
        position:absolute; left:50%; bottom:18px; transform:translateX(-50%);
        width:210px; height:32px; border-radius:50%;
        background: rgba(15,23,42,0.12);
        filter: blur(4px);
      "></div>
      <div style="
        position:absolute; inset:0;
        display:flex; align-items:flex-end; justify-content:center;
        padding-bottom: 24px;
      ">
        ${
          mascotDataUri
            ? `<img src="${mascotDataUri}" alt="Yuxivo" style="width:205px; height:205px; object-fit:contain; transform:${pose}; filter:drop-shadow(0 12px 18px rgba(15,23,42,0.18));" />`
            : `<div style="font-size:130px; transform:${pose};">🐼</div>`
        }
      </div>
      <div style="
        position:absolute; bottom:10px; right:12px;
        background:${p.badge}; border:2px solid #0F172A; border-radius:999px;
        padding:3px 10px; font-size:11px; font-weight:800; color:#0F172A;
      ">YUXIVO STUDIO</div>
    </div>
  `;
}

export class CardRenderer {
  private browser: Browser | null = null;
  private readonly mascotSvgUri: string;
  private readonly mascotPngUri: string;

  constructor(private readonly config: BotConfig) {
    this.mascotSvgUri = fileToDataUri(config.paths.mascotSvgPath, 'image/svg+xml');
    this.mascotPngUri = fileToDataUri(config.paths.mascotIconPath, 'image/png');
  }

  private async getBrowser(): Promise<Browser> {
    if (this.browser && this.browser.isConnected()) return this.browser;
    const executablePath = detectChromiumExecutable(this.config.chromePath);
    this.browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
    return this.browser;
  }

  async close(): Promise<void> {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
    }
  }

  private async renderHtmlToPng(
    html: string,
    outPath: string,
    width: number,
    height: number,
  ): Promise<string> {
    const browser = await this.getBrowser();
    const page = await browser.newPage({
      viewport: { width, height },
      deviceScaleFactor: 1,
    });
    try {
      await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      await page.screenshot({ path: outPath, type: 'png', timeout: 25_000 });
      return outPath;
    } finally {
      await page.close();
    }
  }

  private baseFontCss(): string {
    return `
      * { box-sizing: border-box; margin: 0; padding: 0; }
      body {
        font-family: "Be Vietnam Pro", "Segoe UI", "Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif;
        color: #0F172A;
        -webkit-font-smoothing: antialiased;
        overflow: hidden;
      }
      .zh {
        font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans SC", "SimHei", sans-serif;
      }
    `;
  }

  /**
   * Composes a 4-panel (2x2) Manga comic page (1080x1350) starring the Yuxivo mascot
   * with crisp typeset Hanzi + Pinyin + Vietnamese speech bubbles and a vocab footer.
   */
  async renderMangaPage(episode: MangaEpisode, outPath: string): Promise<string> {
    const brandName = escapeHtml(this.config.brand.name);
    const brandHandle = escapeHtml(this.config.brand.handle);
    const logoUri = this.mascotSvgUri || this.mascotPngUri;

    const renderPanelHtml = (panel: MangaPanel): string => {
      const hasAiArt = Boolean(panel.imagePath && fs.existsSync(panel.imagePath));
      const artUri = hasAiArt ? fileToDataUri(panel.imagePath!, 'image/png') : '';
      const bgLayer = hasAiArt
        ? `<img src="${artUri}" alt="Panel ${panel.index}" style="position:absolute; inset:0; width:100%; height:100%; object-fit:cover;" />`
        : buildFallbackMangaPanelSvg(panel.index, logoUri);

      const isTop = panel.bubblePosition.startsWith('top');
      const isLeft = panel.bubblePosition.endsWith('left');
      const bubbleAnchor = `${isTop ? 'top:14px;' : 'bottom:14px;'} ${isLeft ? 'left:14px;' : 'right:14px;'}`;
      const numAnchor = isTop && isLeft ? 'top:12px; right:12px;' : 'top:12px; left:12px;';

      return `
        <div class="manga-panel">
          ${bgLayer}
          <div class="panel-gradient ${isTop ? 'grad-top' : 'grad-bottom'}"></div>
          <div class="panel-number" style="${numAnchor}">0${panel.index}</div>
          ${
            panel.sfx
              ? `<div class="panel-sfx" style="${isTop ? 'bottom:14px; right:14px;' : 'top:14px; right:14px;'}">${escapeHtml(panel.sfx)}</div>`
              : ''
          }
          <div class="speech-bubble" style="${bubbleAnchor}">
            <div class="speaker-tag">${escapeHtml(panel.speaker)}</div>
            <div class="bubble-zh zh">${escapeHtml(panel.dialogueZh)}</div>
            <div class="bubble-pinyin">${escapeHtml(panel.dialoguePinyin)}</div>
            <div class="bubble-vi">${escapeHtml(panel.dialogueVi)}</div>
          </div>
        </div>
      `;
    };

    const vocabPills = episode.targetWords
      .slice(0, 3)
      .map(
        (w) => `
        <div class="vocab-chip">
          <span class="chip-zh zh">${escapeHtml(w.zh)}</span>
          <span class="chip-py">${escapeHtml(w.pinyin)}</span>
          <span class="chip-vi">${escapeHtml(w.vi)}</span>
        </div>
      `,
      )
      .join('');

    const html = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<style>
  ${this.baseFontCss()}
  body {
    width: 1080px;
    height: 1350px;
    background: #FFFDF7;
    background-image: radial-gradient(rgba(16, 185, 129, 0.14) 1.5px, transparent 1.5px);
    background-size: 22px 22px;
    padding: 28px;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .header {
    background: linear-gradient(135deg, #064E3B 0%, #059669 65%, #10B981 100%);
    border: 4px solid #0F172A;
    border-radius: 24px;
    box-shadow: 6px 6px 0 #0F172A;
    padding: 18px 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    color: #FFFFFF;
  }
  .header-left {
    display: flex;
    align-items: center;
    gap: 16px;
    max-width: 790px;
  }
  .mascot-badge {
    width: 74px;
    height: 74px;
    border-radius: 18px;
    border: 3px solid #FDE047;
    background: #FFFFFF;
    padding: 4px;
    flex-shrink: 0;
  }
  .mascot-badge img { width: 100%; height: 100%; object-fit: contain; }
  .ep-tag {
    display: inline-block;
    background: #FDE047;
    color: #0F172A;
    font-weight: 900;
    font-size: 15px;
    letter-spacing: 0.05em;
    padding: 4px 12px;
    border-radius: 999px;
    border: 2px solid #0F172A;
    margin-bottom: 6px;
  }
  .ep-title {
    font-size: 29px;
    font-weight: 900;
    line-height: 1.18;
    text-shadow: 0 2px 0 rgba(15,23,42,0.3);
  }
  .ep-zh {
    font-size: 19px;
    color: #D1FAE5;
    font-weight: 700;
    margin-top: 3px;
  }
  .theme-pill {
    background: rgba(255,255,255,0.16);
    border: 2px solid rgba(255,255,255,0.45);
    border-radius: 16px;
    padding: 10px 14px;
    text-align: right;
    font-size: 14px;
    font-weight: 800;
    color: #FEF08A;
  }
  .grid {
    flex: 1;
    display: grid;
    grid-template-columns: 1fr 1fr;
    grid-template-rows: 1fr 1fr;
    gap: 18px;
  }
  .manga-panel {
    position: relative;
    border: 4px solid #0F172A;
    border-radius: 20px;
    overflow: hidden;
    background: #F8FAFC;
    box-shadow: 5px 5px 0 #0F172A;
  }
  .panel-gradient {
    position: absolute;
    left: 0; right: 0;
    height: 48%;
    pointer-events: none;
  }
  .grad-top {
    top: 0;
    background: linear-gradient(180deg, rgba(15,23,42,0.28) 0%, transparent 100%);
  }
  .grad-bottom {
    bottom: 0;
    background: linear-gradient(0deg, rgba(15,23,42,0.34) 0%, transparent 100%);
  }
  .panel-number {
    position: absolute;
    z-index: 4;
    background: #0F172A;
    color: #FDE047;
    font-weight: 900;
    font-size: 16px;
    padding: 4px 10px;
    border-radius: 10px;
    border: 2px solid #FFFFFF;
  }
  .panel-sfx {
    position: absolute;
    z-index: 4;
    background: #FEF08A;
    color: #B91C1C;
    font-weight: 900;
    font-size: 20px;
    padding: 3px 10px;
    border: 3px solid #0F172A;
    border-radius: 12px;
    transform: rotate(-6deg);
    box-shadow: 3px 3px 0 #0F172A;
  }
  .speech-bubble {
    position: absolute;
    z-index: 5;
    max-width: 88%;
    background: rgba(255, 255, 255, 0.96);
    border: 3px solid #0F172A;
    border-radius: 18px;
    padding: 10px 14px;
    box-shadow: 4px 4px 0 rgba(15, 23, 42, 0.9);
  }
  .speaker-tag {
    display: inline-block;
    font-size: 12px;
    font-weight: 900;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #047857;
    background: #D1FAE5;
    padding: 2px 8px;
    border-radius: 6px;
    margin-bottom: 4px;
  }
  .bubble-zh {
    font-size: 21px;
    font-weight: 900;
    color: #0F172A;
    line-height: 1.25;
  }
  .bubble-pinyin {
    font-size: 14px;
    font-weight: 700;
    color: #D97706;
    margin-top: 2px;
  }
  .bubble-vi {
    font-size: 14px;
    font-weight: 600;
    color: #334155;
    margin-top: 3px;
    line-height: 1.3;
  }
  .footer {
    background: #0F172A;
    color: #FFFFFF;
    border: 4px solid #0F172A;
    border-radius: 22px;
    padding: 16px 22px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
  }
  .vocab-list {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
  }
  .vocab-label {
    font-size: 13px;
    font-weight: 800;
    color: #FDE047;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    margin-right: 4px;
  }
  .vocab-chip {
    background: rgba(16, 185, 129, 0.18);
    border: 2px solid #10B981;
    border-radius: 12px;
    padding: 6px 12px;
    display: flex;
    align-items: baseline;
    gap: 8px;
  }
  .chip-zh { font-size: 20px; font-weight: 900; color: #FFFFFF; }
  .chip-py { font-size: 14px; font-weight: 700; color: #FDE047; }
  .chip-vi { font-size: 14px; font-weight: 600; color: #E2E8F0; }
  .brand-foot {
    text-align: right;
    flex-shrink: 0;
  }
  .brand-foot .bname { font-size: 18px; font-weight: 900; color: #34D399; }
  .brand-foot .bhandle { font-size: 13px; color: #94A3B8; font-weight: 600; }
</style>
</head>
<body>
  <div class="header">
    <div class="header-left">
      <div class="mascot-badge">${logoUri ? `<img src="${logoUri}" alt="${brandName}" />` : '🐼'}</div>
      <div>
        <div class="ep-tag">🐼 ${brandName.toUpperCase()} MANGA • TẬP #${String(episode.episodeNumber).padStart(2, '0')}</div>
        <div class="ep-title">${escapeHtml(episode.titleVi)}</div>
        <div class="ep-zh zh">${escapeHtml(episode.titleZh)}</div>
      </div>
    </div>
    <div class="theme-pill">${escapeHtml(episode.themeTag)}</div>
  </div>

  <div class="grid">
    ${episode.panels.slice(0, 4).map(renderPanelHtml).join('\n')}
  </div>

  <div class="footer">
    <div class="vocab-list">
      <span class="vocab-label">📝 Từ vựng tập này:</span>
      ${vocabPills}
    </div>
    <div class="brand-foot">
      <div class="bname">${brandName}</div>
      <div class="bhandle">${brandHandle}</div>
    </div>
  </div>
</body>
</html>`;

    return this.renderHtmlToPng(html, outPath, 1080, 1350);
  }

  /**
   * Renders a 1080x1350 HSK Vocabulary Flashcard in Yuxivo's Jade & Gold visual identity.
   */
  async renderVocabCard(
    word: VocabItem,
    extra: {
      memoryTipVi: string;
      extraExampleZh: string;
      extraExamplePinyin: string;
      extraExampleVi: string;
    },
    outPath: string,
  ): Promise<string> {
    const logoUri = this.mascotSvgUri || this.mascotPngUri;
    const brandName = escapeHtml(this.config.brand.name);
    const brandHandle = escapeHtml(this.config.brand.handle);

    const html = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<style>
  ${this.baseFontCss()}
  body {
    width: 1080px;
    height: 1350px;
    background: linear-gradient(155deg, #064E3B 0%, #065F46 42%, #0F172A 100%);
    padding: 46px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    color: #FFFFFF;
  }
  .top-bar {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .brand-pill {
    display: flex;
    align-items: center;
    gap: 14px;
    background: rgba(255,255,255,0.12);
    border: 2px solid rgba(255,255,255,0.22);
    border-radius: 999px;
    padding: 10px 22px 10px 12px;
  }
  .brand-pill img { width: 48px; height: 48px; border-radius: 12px; }
  .brand-pill span { font-size: 22px; font-weight: 800; letter-spacing: 0.02em; }
  .hsk-badge {
    background: linear-gradient(135deg, #FDE047, #F59E0B);
    color: #0F172A;
    font-size: 22px;
    font-weight: 900;
    padding: 12px 26px;
    border-radius: 999px;
    box-shadow: 0 8px 24px rgba(245, 158, 11, 0.35);
  }
  .hero-card {
    background: #FFFDF9;
    color: #0F172A;
    border-radius: 40px;
    padding: 56px 48px;
    text-align: center;
    box-shadow: 0 28px 60px rgba(0, 0, 0, 0.35);
    position: relative;
  }
  .pos-tag {
    display: inline-block;
    background: #D1FAE5;
    color: #047857;
    font-size: 20px;
    font-weight: 800;
    padding: 8px 20px;
    border-radius: 999px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
  }
  .hanzi {
    font-size: ${word.simplified.length <= 2 ? 176 : word.simplified.length === 3 ? 136 : 108}px;
    font-weight: 900;
    color: #0F172A;
    line-height: 1.15;
    margin-top: 22px;
  }
  .pinyin {
    font-size: 46px;
    font-weight: 800;
    color: #059669;
    margin-top: 8px;
  }
  .meaning {
    font-size: 40px;
    font-weight: 800;
    color: #1E293B;
    margin-top: 18px;
    padding-top: 20px;
    border-top: 3px dashed #E2E8F0;
  }
  .example-box {
    margin-top: 28px;
    background: #F0FDF4;
    border: 2px solid #A7F3D0;
    border-radius: 26px;
    padding: 26px 30px;
    text-align: left;
  }
  .ex-label {
    font-size: 16px;
    font-weight: 900;
    color: #059669;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    margin-bottom: 10px;
  }
  .ex-zh { font-size: 32px; font-weight: 900; color: #0F172A; line-height: 1.35; }
  .ex-py { font-size: 21px; font-weight: 700; color: #D97706; margin-top: 6px; }
  .ex-vi { font-size: 23px; font-weight: 600; color: #334155; margin-top: 8px; }
  .tip-box {
    background: rgba(254, 240, 138, 0.14);
    border: 2px solid rgba(253, 224, 71, 0.45);
    border-radius: 26px;
    padding: 24px 30px;
    display: flex;
    align-items: center;
    gap: 20px;
  }
  .tip-icon { font-size: 44px; flex-shrink: 0; }
  .tip-title { font-size: 18px; font-weight: 900; color: #FDE047; text-transform: uppercase; margin-bottom: 4px; }
  .tip-text { font-size: 23px; font-weight: 600; color: #F8FAFC; line-height: 1.4; }
  .bottom {
    display: flex;
    justify-content: space-between;
    align-items: center;
    color: #A7F3D0;
    font-size: 20px;
    font-weight: 700;
  }
</style>
</head>
<body>
  <div class="top-bar">
    <div class="brand-pill">
      ${logoUri ? `<img src="${logoUri}" alt="${brandName}" />` : ''}
      <span>${brandName} • Từ Vựng Mỗi Ngày</span>
    </div>
    <div class="hsk-badge">HSK ${word.hskLevel}</div>
  </div>

  <div class="hero-card">
    <div class="pos-tag">${escapeHtml(word.partOfSpeech)}</div>
    <div class="hanzi zh">${escapeHtml(word.simplified)}</div>
    <div class="pinyin">${escapeHtml(word.pinyin)}</div>
    <div class="meaning">${escapeHtml(word.meaningVi)}</div>

    <div class="example-box">
      <div class="ex-label">💬 Câu giao tiếp mẫu</div>
      <div class="ex-zh zh">${escapeHtml(extra.extraExampleZh)}</div>
      <div class="ex-py">${escapeHtml(extra.extraExamplePinyin)}</div>
      <div class="ex-vi">“${escapeHtml(extra.extraExampleVi)}”</div>
    </div>
  </div>

  <div class="tip-box">
    <div class="tip-icon">🐼</div>
    <div>
      <div class="tip-title">Mẹo nhớ nhanh từ gấu trúc ${brandName}</div>
      <div class="tip-text">${escapeHtml(extra.memoryTipVi)}</div>
    </div>
  </div>

  <div class="bottom">
    <span>💾 Lưu bài lại để ôn mỗi tối nhé!</span>
    <span>${brandHandle}</span>
  </div>
</body>
</html>`;

    return this.renderHtmlToPng(html, outPath, 1080, 1350);
  }

  /**
   * Renders a 1080x1350 Grammar Infographic card.
   */
  async renderGrammarCard(
    grammar: GrammarItem,
    commonMistakeVi: string,
    outPath: string,
  ): Promise<string> {
    const logoUri = this.mascotSvgUri || this.mascotPngUri;
    const brandName = escapeHtml(this.config.brand.name);
    const brandHandle = escapeHtml(this.config.brand.handle);

    const exampleCards = grammar.examples
      .slice(0, 2)
      .map(
        (ex, i) => `
        <div class="ex-item">
          <div class="ex-num">0${i + 1}</div>
          <div>
            <div class="ex-zh zh">${escapeHtml(ex.zh)}</div>
            <div class="ex-py">${escapeHtml(ex.pinyin)}</div>
            <div class="ex-vi">${escapeHtml(ex.vi)}</div>
          </div>
        </div>
      `,
      )
      .join('');

    const html = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<style>
  ${this.baseFontCss()}
  body {
    width: 1080px;
    height: 1350px;
    background: #F8FAFC;
    padding: 44px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .top {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 14px;
    font-size: 24px;
    font-weight: 900;
    color: #065F46;
  }
  .brand img { width: 52px; height: 52px; border-radius: 14px; }
  .pill {
    background: #0F172A;
    color: #FDE047;
    font-size: 20px;
    font-weight: 900;
    padding: 10px 24px;
    border-radius: 999px;
  }
  .pattern-banner {
    background: linear-gradient(135deg, #10B981, #047857);
    color: #FFFFFF;
    border-radius: 34px;
    padding: 42px 40px;
    box-shadow: 0 20px 44px rgba(5, 150, 105, 0.28);
  }
  .sub-title {
    font-size: 22px;
    font-weight: 700;
    color: #FEF08A;
    margin-bottom: 12px;
  }
  .pattern-text {
    font-size: 56px;
    font-weight: 900;
    line-height: 1.2;
  }
  .pattern-py {
    font-size: 26px;
    font-weight: 700;
    color: #D1FAE5;
    margin-top: 10px;
  }
  .explain-card {
    background: #FFFFFF;
    border: 3px solid #E2E8F0;
    border-radius: 28px;
    padding: 30px 34px;
  }
  .section-h {
    font-size: 18px;
    font-weight: 900;
    color: #059669;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    margin-bottom: 12px;
  }
  .explain-body {
    font-size: 26px;
    font-weight: 600;
    color: #1E293B;
    line-height: 1.48;
  }
  .examples {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .ex-item {
    background: #FFFFFF;
    border-left: 8px solid #10B981;
    border-radius: 22px;
    padding: 22px 26px;
    box-shadow: 0 8px 20px rgba(15, 23, 42, 0.06);
    display: flex;
    gap: 20px;
    align-items: flex-start;
  }
  .ex-num {
    background: #D1FAE5;
    color: #047857;
    font-size: 20px;
    font-weight: 900;
    width: 46px;
    height: 46px;
    border-radius: 14px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .ex-zh { font-size: 33px; font-weight: 900; color: #0F172A; }
  .ex-py { font-size: 20px; font-weight: 700; color: #D97706; margin-top: 4px; }
  .ex-vi { font-size: 22px; font-weight: 600; color: #475569; margin-top: 4px; }
  .warn-box {
    background: #FEF3C7;
    border: 3px solid #F59E0B;
    border-radius: 24px;
    padding: 22px 28px;
    font-size: 22px;
    font-weight: 700;
    color: #78350F;
    line-height: 1.4;
  }
  .foot {
    display: flex;
    justify-content: space-between;
    font-size: 20px;
    font-weight: 800;
    color: #64748B;
  }
</style>
</head>
<body>
  <div class="top">
    <div class="brand">
      ${logoUri ? `<img src="${logoUri}" alt="${brandName}" />` : ''}
      <span>${brandName} • Ngữ Pháp Thực Chiến</span>
    </div>
    <div class="pill">HSK ${grammar.hskLevel}</div>
  </div>

  <div class="pattern-banner">
    <div class="sub-title">📘 ${escapeHtml(grammar.titleVi)}</div>
    <div class="pattern-text zh">${escapeHtml(grammar.pattern)}</div>
    <div class="pattern-py">${escapeHtml(grammar.patternPinyin)}</div>
  </div>

  <div class="explain-card">
    <div class="section-h">💡 Hiểu nhanh trong 15 giây</div>
    <div class="explain-body">${escapeHtml(grammar.explanationVi)}</div>
  </div>

  <div class="examples">${exampleCards}</div>

  <div class="warn-box">⚠️ Lưu ý từ Yuxivo: ${escapeHtml(commonMistakeVi)}</div>

  <div class="foot">
    <span>✍️ Comment đặt 1 câu mẫu bên dưới nhé!</span>
    <span>${brandHandle}</span>
  </div>
</body>
</html>`;

    return this.renderHtmlToPng(html, outPath, 1080, 1350);
  }

  /**
   * Renders a 1080x1350 high-engagement Mini Quiz card using 100% pure HTML/CSS vector layout
   * (Canva/Figma-grade crisp typography, zero AI image generation -> never flagged as AI media).
   */
  async renderQuizCard(quiz: QuizPayload, outPath: string): Promise<string> {
    const logoUri = this.mascotSvgUri || this.mascotPngUri;

    const optionsHtml = quiz.options
      .map(
        (opt) => `
        <div class="opt-row">
          <div class="opt-key">${escapeHtml(opt.label)}</div>
          <div class="opt-val">${escapeHtml(opt.text)}</div>
        </div>
      `,
      )
      .join('');

    const html = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<style>
  ${this.baseFontCss()}
  body {
    width: 1080px;
    height: 1350px;
    background: linear-gradient(160deg, #ECFDF5 0%, #D9F9EC 52%, #CCF5E4 100%);
    background-image:
      radial-gradient(circle at 12% 10%, rgba(16, 185, 129, 0.14) 0%, transparent 32%),
      radial-gradient(circle at 90% 88%, rgba(5, 150, 105, 0.14) 0%, transparent 34%),
      linear-gradient(160deg, #ECFDF5 0%, #D9F9EC 52%, #CCF5E4 100%);
    padding: 54px 58px 46px 58px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    color: #1C1917;
  }
  .top {
    display: flex;
    justify-content: center;
    align-items: center;
    gap: 14px;
  }
  .tag {
    background: linear-gradient(135deg, #059669 0%, #047857 100%);
    color: #FFFFFF;
    font-size: 27px;
    font-weight: 900;
    letter-spacing: 0.04em;
    padding: 15px 38px;
    border-radius: 999px;
    box-shadow: 0 10px 24px rgba(5, 150, 105, 0.24);
  }
  .sparkle {
    font-size: 32px;
    color: #F59E0B;
  }
  .q-wrap {
    position: relative;
    margin-top: 10px;
  }
  .mascot-peek {
    position: absolute;
    top: -42px;
    right: 26px;
    width: 122px;
    height: 122px;
    border-radius: 28px;
    background: #FFFFFF;
    border: 4px solid #A7F3D0;
    padding: 8px;
    box-shadow: 0 12px 26px rgba(15, 23, 42, 0.12);
    z-index: 2;
  }
  .mascot-peek img {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  .q-card {
    background: #FFFFFF;
    color: #1C1917;
    border-radius: 38px;
    border: 3px solid #A7F3D0;
    padding: 50px 44px 44px 44px;
    text-align: center;
    box-shadow: 0 18px 40px rgba(6, 78, 59, 0.10);
  }
  .q-zh {
    font-size: ${quiz.promptZh.length <= 4 ? 132 : 70}px;
    font-weight: 900;
    color: #1C1917;
    line-height: 1.15;
    letter-spacing: 0.02em;
  }
  .q-hint {
    font-size: 40px;
    font-weight: 800;
    color: #059669;
    margin-top: 10px;
  }
  .q-divider {
    height: 2px;
    width: 78%;
    margin: 26px auto 24px auto;
    background: linear-gradient(90deg, transparent, #D1FAE5, transparent);
  }
  .q-vi {
    font-size: 36px;
    font-weight: 800;
    color: #292524;
    line-height: 1.32;
  }
  .options {
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .opt-row {
    background: #FFFFFF;
    color: #1C1917;
    border-radius: 28px;
    padding: 22px 30px;
    display: flex;
    align-items: center;
    gap: 24px;
    border: 3px solid #A7F3D0;
    box-shadow: 0 8px 20px rgba(6, 78, 59, 0.07);
  }
  .opt-key {
    width: 62px;
    height: 62px;
    border-radius: 999px;
    background: linear-gradient(135deg, #10B981, #059669);
    color: #FFFFFF;
    font-size: 31px;
    font-weight: 900;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .opt-val {
    font-size: 32px;
    font-weight: 700;
    color: #1C1917;
    line-height: 1.25;
  }
  .bottom {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 16px;
  }
  .cta-pill {
    background: #FEF3C7;
    border: 3px solid #F59E0B;
    color: #92400E;
    font-size: 27px;
    font-weight: 800;
    padding: 15px 40px;
    border-radius: 999px;
    box-shadow: 0 8px 20px rgba(245, 158, 11, 0.16);
  }
  .foot-brand {
    font-size: 22px;
    font-weight: 700;
    color: #047857;
    letter-spacing: 0.01em;
  }
</style>
</head>
<body>
  <div class="top">
    <div class="tag">${escapeHtml(quiz.topicTag)}</div>
    <span class="sparkle">✦</span>
  </div>

  <div class="q-wrap">
    ${logoUri ? `<div class="mascot-peek"><img src="${logoUri}" alt="Yuxivo" /></div>` : ''}
    <div class="q-card">
      <div class="q-zh zh">${escapeHtml(quiz.promptZh)}</div>
      ${quiz.promptPinyinHint ? `<div class="q-hint">${escapeHtml(quiz.promptPinyinHint)}</div>` : ''}
      <div class="q-divider"></div>
      <div class="q-vi">${escapeHtml(quiz.questionVi)}</div>
    </div>
  </div>

  <div class="options">${optionsHtml}</div>

  <div class="bottom">
    <div class="cta-pill">👇 Comment đáp án của bạn bên dưới!</div>
    <div class="foot-brand">Học Tiếng Trung cùng Yuxivo • Tiếng Trung mỗi ngày</div>
  </div>
</body>
</html>`;

    return this.renderHtmlToPng(html, outPath, 1080, 1350);
  }

  /**
   * Renders a 1080x1920 (9:16) vertical slide frame for Vocab Motion Reels.
   */
  async renderVocabReelSlide(params: {
    word: VocabItem;
    index: number;
    total: number;
    hookTitleVi: string;
    outPath: string;
  }): Promise<string> {
    const { word, index, total, hookTitleVi, outPath } = params;
    const logoUri = this.mascotSvgUri || this.mascotPngUri;
    const brandName = escapeHtml(this.config.brand.name);
    const brandHandle = escapeHtml(this.config.brand.handle);

    const html = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<style>
  ${this.baseFontCss()}
  body {
    width: 1080px;
    height: 1920px;
    background: linear-gradient(180deg, #064E3B 0%, #0F172A 55%, #065F46 100%);
    padding: 150px 64px 230px 64px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    color: #FFFFFF;
  }
  .top {
    text-align: center;
  }
  .brand-row {
    display: inline-flex;
    align-items: center;
    gap: 14px;
    background: rgba(255,255,255,0.14);
    border: 2px solid rgba(255,255,255,0.28);
    border-radius: 999px;
    padding: 12px 26px;
    font-size: 26px;
    font-weight: 800;
  }
  .brand-row img { width: 46px; height: 46px; border-radius: 12px; }
  .hook {
    margin-top: 28px;
    font-size: 46px;
    font-weight: 900;
    color: #FDE047;
    line-height: 1.25;
  }
  .step-bar {
    margin-top: 18px;
    display: inline-block;
    background: #10B981;
    color: #0F172A;
    font-size: 24px;
    font-weight: 900;
    padding: 8px 24px;
    border-radius: 999px;
  }
  .card {
    background: #FFFFFF;
    color: #0F172A;
    border-radius: 46px;
    padding: 68px 54px;
    text-align: center;
    box-shadow: 0 32px 80px rgba(0,0,0,0.45);
  }
  .hanzi {
    font-size: ${word.simplified.length <= 2 ? 190 : 138}px;
    font-weight: 900;
    color: #0F172A;
    line-height: 1.15;
  }
  .pinyin {
    font-size: 56px;
    font-weight: 800;
    color: #059669;
    margin-top: 16px;
  }
  .meaning {
    font-size: 46px;
    font-weight: 800;
    color: #1E293B;
    margin-top: 24px;
    padding-top: 24px;
    border-top: 3px dashed #CBD5E1;
  }
  .ex {
    margin-top: 36px;
    background: #ECFDF5;
    border-radius: 28px;
    padding: 30px;
    text-align: left;
  }
  .ex-zh { font-size: 38px; font-weight: 900; color: #0F172A; }
  .ex-py { font-size: 26px; font-weight: 700; color: #D97706; margin-top: 8px; }
  .ex-vi { font-size: 28px; font-weight: 600; color: #334155; margin-top: 10px; }
  .foot {
    text-align: center;
    font-size: 28px;
    font-weight: 800;
    color: #A7F3D0;
  }
</style>
</head>
<body>
  <div class="top">
    <div class="brand-row">
      ${logoUri ? `<img src="${logoUri}" alt="${brandName}" />` : ''}
      <span>${brandName} • HSK ${word.hskLevel}</span>
    </div>
    <div class="hook">${escapeHtml(hookTitleVi)}</div>
    <div class="step-bar">TỪ ${index} / ${total}</div>
  </div>

  <div class="card">
    <div class="hanzi zh">${escapeHtml(word.simplified)}</div>
    <div class="pinyin">${escapeHtml(word.pinyin)}</div>
    <div class="meaning">${escapeHtml(word.meaningVi)}</div>
    <div class="ex">
      <div class="ex-zh zh">${escapeHtml(word.exampleZh)}</div>
      <div class="ex-py">${escapeHtml(word.examplePinyin)}</div>
      <div class="ex-vi">→ ${escapeHtml(word.exampleVi)}</div>
    </div>
  </div>

  <div class="foot">🐼 Theo dõi ${brandHandle} để học tiếng Trung mỗi ngày!</div>
</body>
</html>`;

    return this.renderHtmlToPng(html, outPath, 1080, 1920);
  }
}
