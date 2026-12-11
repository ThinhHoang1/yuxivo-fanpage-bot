import fs from 'node:fs';
import http, { type Server } from 'node:http';
import path from 'node:path';
import type { BotConfig } from '../config/env.js';
import { escapeHtml } from '../core/security.js';
import type { PostDraft } from '../core/types.js';
import type { StateStore } from '../core/state-store.js';

export interface ApprovalChannel {
  readonly channelName: string;
  isConfigured(): boolean;
  sendDraftForApproval(draft: PostDraft, targetChatId?: string): Promise<void>;
  sendText(chatId: string, text: string): Promise<void>;
  broadcastText(text: string): Promise<void>;
  startPolling(): Promise<void>;
  stop(): void;
}

/**
 * Lightweight local HTTP media & preview server (127.0.0.1 by default).
 * Serves rendered Manga PNGs and Reels MP4s from `data/output/` so:
 *   1. Users can inspect high-res Manga & Reels locally in browser (`http://localhost:4321/preview/<id>`).
 *   2. When paired with a public HTTPS tunnel (Cloudflare Tunnel / reverse proxy) set in
 *      `FANPAGE_MEDIA_PUBLIC_BASE_URL`, Zalo Bot's `sendPhoto` can display Manga & Flashcard images inline!
 */
export class MediaPreviewServer {
  private server: Server | null = null;

  constructor(
    private readonly config: BotConfig,
    private readonly store: StateStore,
  ) {}

  getRelativeMediaPath(absFilePath: string): string | null {
    const resolvedOutput = path.resolve(this.config.paths.outputDir);
    const resolvedFile = path.resolve(absFilePath);
    if (!resolvedFile.startsWith(resolvedOutput + path.sep)) {
      return null;
    }
    return path.relative(resolvedOutput, resolvedFile).replace(/\\/g, '/');
  }

  getPublicMediaUrl(absFilePath: string): string | null {
    const rel = this.getRelativeMediaPath(absFilePath);
    if (!rel || !this.config.approval.mediaPublicBaseUrl) return null;
    const encoded = rel
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `${this.config.approval.mediaPublicBaseUrl}/media/${encoded}`;
  }

  getLocalPreviewUrl(draftId: string): string {
    const base =
      this.config.approval.mediaPublicBaseUrl ||
      `http://localhost:${this.config.approval.previewPort}`;
    return `${base}/preview/${encodeURIComponent(draftId)}`;
  }

  start(): Promise<void> {
    if (this.server) return Promise.resolve();
    const outputRoot = path.resolve(this.config.paths.outputDir);

    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Referrer-Policy', 'no-referrer');

        const urlPath = (req.url || '/').split('?')[0];

        if (urlPath === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, service: 'yuxivo-fanpage-preview' }));
          return;
        }

        if (urlPath.startsWith('/media/')) {
          const rawRel = decodeURIComponent(urlPath.slice('/media/'.length));
          const candidate = path.resolve(outputRoot, rawRel);
          // Strict path traversal guard: must remain inside outputRoot
          if (
            !candidate.startsWith(outputRoot + path.sep) ||
            !fs.existsSync(candidate) ||
            !fs.statSync(candidate).isFile()
          ) {
            res.writeHead(404);
            res.end('Not found');
            return;
          }
          const ext = path.extname(candidate).toLowerCase();
          const mime =
            ext === '.png'
              ? 'image/png'
              : ext === '.jpg' || ext === '.jpeg'
                ? 'image/jpeg'
                : ext === '.mp4'
                  ? 'video/mp4'
                  : 'application/octet-stream';
          res.writeHead(200, {
            'Content-Type': mime,
            'Cache-Control': 'public, max-age=3600',
          });
          fs.createReadStream(candidate).pipe(res);
          return;
        }

        if (urlPath.startsWith('/preview/')) {
          const draftId = decodeURIComponent(urlPath.slice('/preview/'.length));
          const draft = this.store.getDraft(draftId);
          if (!draft) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Không tìm thấy bản nháp.');
            return;
          }
          const mediaRel = draft.mediaPaths[0]
            ? this.getRelativeMediaPath(draft.mediaPaths[0])
            : null;
          const mediaSrc = mediaRel
            ? `/media/${mediaRel.split('/').map(encodeURIComponent).join('/')}`
            : '';

          const mediaHtml = !mediaSrc
            ? ''
            : draft.mediaType === 'reel'
              ? `<video controls playsinline style="max-width:420px; width:100%; border-radius:20px; box-shadow:0 16px 40px rgba(0,0,0,0.35);" src="${mediaSrc}"></video>`
              : `<img alt="Preview" style="max-width:540px; width:100%; border-radius:20px; box-shadow:0 16px 40px rgba(0,0,0,0.35);" src="${mediaSrc}" />`;

          const html = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Yuxivo Preview — ${escapeHtml(draft.title)}</title>
<style>
  body { font-family: system-ui, sans-serif; background:#0F172A; color:#F8FAFC; margin:0; padding:24px; }
  .wrap { max-width:960px; margin:0 auto; display:grid; grid-template-columns:1fr; gap:24px; }
  @media (min-width:820px) { .wrap { grid-template-columns: 1fr 1fr; align-items:start; } }
  .card { background:#1E293B; border:1px solid #334155; border-radius:20px; padding:22px; }
  .badge { display:inline-block; background:#10B981; color:#0F172A; font-weight:800; padding:4px 12px; border-radius:999px; font-size:13px; }
  pre { white-space:pre-wrap; word-break:break-word; font-family:inherit; line-height:1.55; color:#E2E8F0; }
  .hint { background:#064E3B; border:1px solid #10B981; border-radius:14px; padding:14px; font-size:14px; color:#D1FAE5; margin-top:14px; }
</style>
</head>
<body>
  <div class="wrap">
    <div style="text-align:center;">${mediaHtml}</div>
    <div class="card">
      <div class="badge">${escapeHtml(draft.format.toUpperCase())} • ${escapeHtml(draft.status)}</div>
      <h2 style="margin:12px 0 8px;">${escapeHtml(draft.title)}</h2>
      <div style="font-size:13px; color:#94A3B8; margin-bottom:14px;">ID: ${escapeHtml(draft.id)} • AI Critic: ${draft.aiQualityScore ?? '-'}/10</div>
      <pre>${escapeHtml(draft.caption)}</pre>
      ${draft.firstComment ? `<div class="hint"><strong>💬 First Comment tự động:</strong><br/>${escapeHtml(draft.firstComment)}</div>` : ''}
      <div class="hint">👉 Duyệt nhanh trên Zalo Bot: nhắn <b>ok</b> (đăng ngay), <b>hen</b> (hẹn giờ vàng), <b>sua &lt;caption&gt;</b>, <b>doi</b> hoặc <b>bo</b>.</div>
    </div>
  </div>
</body>
</html>`;
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
          return;
        }

        res.writeHead(404);
        res.end('Not found');
      });

      server.on('error', (err) => {
        console.warn(`[MediaPreviewServer] Không mở được cổng ${this.config.approval.previewPort}: ${err.message}`);
        resolve();
      });

      server.listen(this.config.approval.previewPort, '127.0.0.1', () => {
        this.server = server;
        console.log(`🖼️ Local Preview Server chạy tại http://localhost:${this.config.approval.previewPort}`);
        resolve();
      });
    });
  }

  stop(): void {
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }
}

export class MultiApprovalChannel implements ApprovalChannel {
  readonly channelName: string;

  constructor(private readonly channels: ApprovalChannel[]) {
    this.channelName = channels.map((c) => c.channelName).join('+') || 'none';
  }

  isConfigured(): boolean {
    return this.channels.some((c) => c.isConfigured());
  }

  async sendDraftForApproval(draft: PostDraft, targetChatId?: string): Promise<void> {
    await Promise.all(
      this.channels
        .filter((c) => c.isConfigured())
        .map((c) => c.sendDraftForApproval(draft, targetChatId)),
    );
  }

  async sendText(chatId: string, text: string): Promise<void> {
    await Promise.all(
      this.channels
        .filter((c) => c.isConfigured())
        .map((c) => c.sendText(chatId, text)),
    );
  }

  async broadcastText(text: string): Promise<void> {
    await Promise.all(
      this.channels
        .filter((c) => c.isConfigured())
        .map((c) => c.broadcastText(text)),
    );
  }

  async startPolling(): Promise<void> {
    const active = this.channels.filter((c) => c.isConfigured());
    if (active.length === 0) {
      throw new Error(
        'Chưa cấu hình ZALO_BOT_TOKEN (hoặc TELEGRAM_BOT_TOKEN) trong .env! Hãy tạo Zalo Bot miễn phí tại https://bot.zapps.me rồi điền ZALO_BOT_TOKEN vào .env.',
      );
    }
    await Promise.all(active.map((c) => c.startPolling()));
  }

  stop(): void {
    for (const c of this.channels) c.stop();
  }
}
