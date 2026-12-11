import fs from 'node:fs';
import path from 'node:path';
import type { MediaPreviewServer } from '../channels/approval-channel.js';
import type { BotConfig } from '../config/env.js';

export interface PublishedPreviewMedia {
  url: string;
  provider: 'configured-public-base' | 'litterbox-72h' | 'tmpfiles' | 'uguu';
}

/**
 * Ensures any local PNG (Comic / Flashcard / Quiz) or MP4 (Reels) gets a reachable HTTPS URL
 * so Zalo Bot Platform's `sendPhoto` renders images INLINE inside mobile Zalo chat (no localhost links!).
 *
 * Resilient multi-host chain:
 *  1. `FANPAGE_MEDIA_PUBLIC_BASE_URL` (user's own domain / Cloudflare Tunnel)
 *  2. Litterbox (auto-expiring 72h HTTPS)
 *  3. tmpfiles.org (auto-expiring HTTPS direct `/dl/` URL)
 *  4. uguu.se (auto-expiring 3h HTTPS)
 */
export class PublicMediaHost {
  private readonly urlCache = new Map<string, PublishedPreviewMedia>();

  constructor(
    private readonly config: BotConfig,
    private readonly previewServer?: MediaPreviewServer,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private getMime(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.png') return 'image/png';
    if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
    if (ext === '.webp') return 'image/webp';
    if (ext === '.mp4') return 'video/mp4';
    return 'application/octet-stream';
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs = 15_000,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private async tryLitterbox(
    bytes: Buffer,
    fileName: string,
    mime: string,
  ): Promise<PublishedPreviewMedia | null> {
    const form = new FormData();
    form.append('reqtype', 'fileupload');
    form.append('time', '72h');
    form.append('fileToUpload', new Blob([bytes], { type: mime }), fileName);

    // Scale timeout for full-length MP4 uploads so multi-minute Reels finish uploading cleanly
    const timeoutMs = bytes.length > 10 * 1024 * 1024 ? 180_000 : 45_000;
    const res = await this.fetchWithTimeout(
      'https://litterbox.catbox.moe/resources/internals/api.php',
      { method: 'POST', body: form },
      timeoutMs,
    );
    if (!res.ok) return null;
    const url = (await res.text()).trim();
    if (!/^https:\/\/[a-z0-9.-]+\//i.test(url)) return null;
    return { url, provider: 'litterbox-72h' };
  }

  private async tryTmpFiles(
    bytes: Buffer,
    fileName: string,
    mime: string,
  ): Promise<PublishedPreviewMedia | null> {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: mime }), fileName);

    const timeoutMs = bytes.length > 10 * 1024 * 1024 ? 180_000 : 45_000;
    const res = await this.fetchWithTimeout(
      'https://tmpfiles.org/api/v1/upload',
      { method: 'POST', body: form },
      timeoutMs,
    );
    if (!res.ok) return null;
    const json = (await res.json()) as { status?: string; data?: { url?: string } };
    const rawUrl = json?.data?.url?.trim();
    if (!rawUrl) return null;
    // tmpfiles.org requires `/dl/` path for direct raw image/video serving (needed by Zalo sendPhoto)
    const directUrl = rawUrl
      .replace(/^http:\/\//i, 'https://')
      .replace('https://tmpfiles.org/', 'https://tmpfiles.org/dl/');
    return { url: directUrl, provider: 'tmpfiles' };
  }

  private async tryUguu(
    bytes: Buffer,
    fileName: string,
    mime: string,
  ): Promise<PublishedPreviewMedia | null> {
    const form = new FormData();
    form.append('files[]', new Blob([bytes], { type: mime }), fileName);

    const res = await this.fetchWithTimeout(
      'https://uguu.se/upload',
      { method: 'POST', body: form },
      18_000,
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      success?: boolean;
      files?: Array<{ url?: string }>;
    };
    const url = json?.files?.[0]?.url?.trim();
    if (!url || !/^https:\/\//i.test(url)) return null;
    return { url, provider: 'uguu' };
  }

  async resolvePublicUrl(
    absFilePath: string,
    options: { excludeProviders?: Array<PublishedPreviewMedia['provider']> } = {},
  ): Promise<PublishedPreviewMedia | null> {
    if (!absFilePath || !fs.existsSync(absFilePath)) return null;

    const excluded = new Set(options.excludeProviders ?? []);
    const cached = this.urlCache.get(absFilePath);
    if (cached && !excluded.has(cached.provider)) return cached;

    if (this.previewServer && !excluded.has('configured-public-base')) {
      const configuredUrl = this.previewServer.getPublicMediaUrl(absFilePath);
      if (configuredUrl) {
        const res: PublishedPreviewMedia = {
          url: configuredUrl,
          provider: 'configured-public-base',
        };
        this.urlCache.set(absFilePath, res);
        return res;
      }
    }

    if (process.env.FANPAGE_DISABLE_PUBLIC_UPLOAD === 'true') {
      return null;
    }

    const bytes = fs.readFileSync(absFilePath);
    const ext = path.extname(absFilePath).toLowerCase() || '.png';
    const safeName = `yuxivo_media_${Date.now()}${ext}`;
    const mime = this.getMime(absFilePath);

    const providers: Array<{
      name: PublishedPreviewMedia['provider'];
      run: () => Promise<PublishedPreviewMedia | null>;
    }> = [
      { name: 'litterbox-72h', run: () => this.tryLitterbox(bytes, safeName, mime) },
      { name: 'tmpfiles', run: () => this.tryTmpFiles(bytes, safeName, mime) },
      { name: 'uguu', run: () => this.tryUguu(bytes, safeName, mime) },
    ];

    for (const provider of providers) {
      if (excluded.has(provider.name)) continue;
      try {
        const uploaded = await provider.run();
        if (uploaded) {
          this.urlCache.set(absFilePath, uploaded);
          return uploaded;
        }
      } catch {
        // try next fallback provider
      }
    }

    console.warn('[PublicMediaHost] Tất cả host ảnh preview đều tạm không phản hồi.');
    return null;
  }
}
