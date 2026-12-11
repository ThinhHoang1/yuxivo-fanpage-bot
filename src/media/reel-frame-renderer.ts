import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import type { BotConfig } from '../config/env.js';
import { escapeHtml } from '../core/security.js';
import { detectChromiumExecutable } from './card-renderer.js';

export interface ReelFrameOptions {
  layoutMode: 'landscape-framed' | 'vertical-framed';
  hookTitleVi: string;
  tagLabel?: string;
  outPath: string;
}

function fileToDataUri(filePath: string, mime: string): string {
  if (!fs.existsSync(filePath)) return '';
  return `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`;
}

/**
 * Renders a unified, zero-eye-strain 1080x1920 transparent Studio Frame PNG for Yuxivo Reels.
 *
 * Ergonomic center-cluster layout (for landscape 16:9 videos):
 *   - Compact Yuxivo Title Bar:  anchored bottom at y = 456 (hugs video top with 12px gap!)
 *   - Crisp 16:9 Video Window:   x = 30..1050, y = 470..1044 (dead-center eye level!)
 *   - Tight Attached Sub Strip:  x = 30..1050, y = 1054..1344 (only 10px below video — zero eye jumping!)
 *   - Clean Facebook Reels UI safe zone below y = 1350 (clear of caption/buttons at y = 1520+)
 */
export async function renderYuxivoReelFramePng(
  config: BotConfig,
  options: ReelFrameOptions,
): Promise<string> {
  const logoUri =
    fileToDataUri(config.paths.mascotSvgPath, 'image/svg+xml') ||
    fileToDataUri(config.paths.mascotIconPath, 'image/png');
  const brandName = escapeHtml(config.brand.name);
  const headerBrandLine = escapeHtml(
    options.tagLabel || `Học Tiếng Trung cùng ${config.brand.name}`,
  );
  const hookTitle = escapeHtml(options.hookTitleVi.trim());

  const isLandscape = options.layoutMode === 'landscape-framed';
  const subTop = isLandscape ? 1054 : 1265;
  const subHeight = isLandscape ? 256 : 256;
  const subBg = 'rgba(252, 248, 240, 0.96)';

  const html = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1080px;
    height: 1920px;
    background: ${
      isLandscape
        ? 'linear-gradient(180deg, rgba(45, 38, 32, 0.36) 0%, rgba(45, 38, 32, 0.14) 24.2%, rgba(45, 38, 32, 0) 24.5%, rgba(45, 38, 32, 0) 54.4%, rgba(45, 38, 32, 0.16) 54.8%, rgba(45, 38, 32, 0.44) 100%)'
        : 'linear-gradient(180deg, rgba(28, 25, 23, 0.34) 0%, rgba(28, 25, 23, 0.12) 13%, rgba(28, 25, 23, 0) 20%, rgba(28, 25, 23, 0) 76%, rgba(28, 25, 23, 0.24) 100%)'
    };
    overflow: hidden;
    position: relative;
    font-family: "Be Vietnam Pro", "Segoe UI", "Microsoft YaHei", sans-serif;
    -webkit-font-smoothing: antialiased;
  }

  /* Warm, friendly ivory-cream Yuxivo Header: full postcard on landscape, ultra-slim pill on vertical so it NEVER crowds faces */
  .header-card {
    position: absolute;
    ${isLandscape ? 'bottom: 1464px;' : 'top: 58px;'}
    left: ${isLandscape ? '30px' : '44px'};
    right: ${isLandscape ? '30px' : '44px'};
    background: linear-gradient(135deg, rgba(255, 253, 247, ${isLandscape ? '0.97' : '0.91'}) 0%, rgba(240, 253, 244, ${isLandscape ? '0.96' : '0.90'}) 100%);
    border: 2px solid rgba(52, 211, 153, 0.65);
    border-radius: ${isLandscape ? '24px' : '20px'};
    padding: ${isLandscape ? '15px 22px' : '10px 16px'};
    display: flex;
    align-items: center;
    gap: ${isLandscape ? '18px' : '14px'};
    box-shadow: 0 8px 22px rgba(28, 25, 23, 0.22);
  }
  .mascot-wrap {
    width: ${isLandscape ? '70px' : '52px'};
    height: ${isLandscape ? '70px' : '52px'};
    border-radius: ${isLandscape ? '18px' : '14px'};
    border: 2px solid #34D399;
    background: #ECFDF5;
    padding: 4px;
    flex-shrink: 0;
  }
  .mascot-wrap img {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  .header-text {
    flex: 1;
    min-width: 0;
  }
  .eyebrow {
    display: inline-block;
    color: #059669;
    font-size: ${isLandscape ? '20px' : '17px'};
    font-weight: 800;
    letter-spacing: 0.01em;
    margin-bottom: 2px;
  }
  .hook-title {
    font-size: ${isLandscape ? '32px' : '26px'};
    font-weight: 900;
    color: #1C1917;
    line-height: 1.16;
  }

  /* Soft warm ivory postcard frame flush around the centered 16:9 video (x=30..1050, y=470..1044) */
  .video-border {
    position: absolute;
    left: 26px;
    top: 466px;
    width: 1028px;
    height: 582px;
    border: 4px solid rgba(252, 248, 240, 0.92);
    border-radius: 8px;
    box-shadow: 0 14px 36px rgba(28, 25, 23, 0.30);
    pointer-events: none;
  }

  /* Warm oat-cream paper subtitle card attached right below the video (friendly, calm, zero eye strain!) */
  .sub-strip {
    position: absolute;
    left: 30px;
    right: 30px;
    top: ${subTop}px;
    height: ${subHeight}px;
    background: ${subBg};
    border: 2.5px solid rgba(52, 211, 153, 0.58);
    border-radius: 24px;
    box-shadow: 0 12px 32px rgba(28, 25, 23, 0.24);
  }
</style>
</head>
<body>
  <div class="header-card">
    <div class="mascot-wrap">
      ${logoUri ? `<img src="${logoUri}" alt="${brandName}" />` : '🐼'}
    </div>
    <div class="header-text">
      <div class="eyebrow">${headerBrandLine}</div>
      <div class="hook-title">${hookTitle}</div>
    </div>
  </div>

  ${isLandscape ? '<div class="video-border"></div>' : ''}

  ${isLandscape ? '<div class="sub-strip"></div>' : ''}
</body>
</html>`;

  const executablePath = detectChromiumExecutable(config.chromePath);
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 1080, height: 1920 },
      deviceScaleFactor: 1,
    });
    await page.setContent(html, { waitUntil: 'load' });
    fs.mkdirSync(path.dirname(options.outPath), { recursive: true });
    await page.screenshot({
      path: options.outPath,
      type: 'png',
      omitBackground: true,
    });
    return options.outPath;
  } finally {
    await browser.close();
  }
}
