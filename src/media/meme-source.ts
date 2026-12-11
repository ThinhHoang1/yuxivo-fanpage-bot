import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BotConfig } from '../config/env.js';
import { assertSafePublicUrl, sanitizeSlug } from '../core/security.js';

export interface ResolvedMemeAsset {
  filePath: string;
  isAnimated: boolean;
  source: 'local-bank' | 'local-cache' | 'giphy' | 'bing-meme' | 'tenor' | 'imgflip' | 'fallback-card';
  query: string;
  sourceUrl?: string;
}

interface MemeCacheEntry {
  key: string;
  query: string;
  tags: string[];
  fileName: string;
  isAnimated: boolean;
  source: ResolvedMemeAsset['source'];
  sourceUrl?: string;
  createdAt: string;
}

interface MemeCacheIndex {
  version: number;
  entries: MemeCacheEntry[];
}

const ANIMATED_EXTS = new Set(['.gif', '.mp4', '.webm']);
const STATIC_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

function tokenize(input: string): string[] {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

function detectExtensionFromBuffer(buf: Buffer, fallbackExt = '.gif'): string | null {
  if (buf.length < 16) return null;
  // GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return '.gif';
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  // WEBP (RIFF....WEBP)
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return '.webp';
  }
  // MP4 / ISO BMFF (....ftyp)
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') return '.mp4';

  return fallbackExt === '.gif' || fallbackExt === '.mp4' ? null : null;
}

/**
 * Multi-source Meme & Reaction GIF bank for visual vocabulary reels:
 *  1. Curated local bank (`assets/memes/`) — user can drop custom meme GIFs/PNGs/MP4s anytime.
 *  2. Local disk cache (`assets/memes/cache/`) — remembers verified reaction GIFs/memes across runs.
 *  3. Live Tenor reaction search (animated MP4/GIF reaction clips: anime, cat, panda, cartoon memes).
 *  4. Live GIPHY search (when `GIPHY_API_KEY` is configured).
 *  5. Live Imgflip meme templates fallback (zero-key public JSON API).
 */
export class MemeSource {
  readonly bankDir: string;
  readonly cacheDir: string;
  private readonly indexPath: string;

  constructor(
    private readonly config: BotConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.bankDir = path.join(config.paths.appRoot, 'assets', 'memes');
    this.cacheDir = path.join(this.bankDir, 'cache');
    this.indexPath = path.join(this.cacheDir, 'index.json');
  }

  private ensureDirs(): void {
    fs.mkdirSync(this.bankDir, { recursive: true });
    fs.mkdirSync(this.cacheDir, { recursive: true });
  }

  private loadIndex(): MemeCacheIndex {
    try {
      if (!fs.existsSync(this.indexPath)) return { version: 1, entries: [] };
      const parsed = JSON.parse(fs.readFileSync(this.indexPath, 'utf8')) as Partial<MemeCacheIndex>;
      return {
        version: 1,
        entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      };
    } catch {
      return { version: 1, entries: [] };
    }
  }

  private saveIndex(index: MemeCacheIndex): void {
    this.ensureDirs();
    const tmp = `${this.indexPath}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(index, null, 2), 'utf8');
    fs.renameSync(tmp, this.indexPath);
  }

  private findInLocalBank(
    query: string,
    excludePaths: Set<string>,
  ): ResolvedMemeAsset | null {
    if (!fs.existsSync(this.bankDir)) return null;
    const queryTokens = new Set(tokenize(query));
    if (queryTokens.size === 0) return null;

    const files = fs
      .readdirSync(this.bankDir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => path.join(this.bankDir, e.name))
      .filter((p) => {
        const ext = path.extname(p).toLowerCase();
        return (ANIMATED_EXTS.has(ext) || STATIC_EXTS.has(ext)) && !excludePaths.has(p);
      });

    let best: { filePath: string; score: number } | null = null;
    for (const filePath of files) {
      const nameTokens = tokenize(path.basename(filePath, path.extname(filePath)));
      let score = 0;
      for (const t of nameTokens) {
        if (queryTokens.has(t)) score += 2;
      }
      if (score > 0 && (!best || score > best.score)) {
        best = { filePath, score };
      }
    }

    if (!best) return null;
    const ext = path.extname(best.filePath).toLowerCase();
    return {
      filePath: best.filePath,
      isAnimated: ANIMATED_EXTS.has(ext),
      source: 'local-bank',
      query,
    };
  }

  private findInLocalCache(
    query: string,
    excludePaths: Set<string>,
  ): ResolvedMemeAsset | null {
    const index = this.loadIndex();
    const qTokens = new Set(tokenize(query));
    if (qTokens.size === 0) return null;

    let best: { entry: MemeCacheEntry; absPath: string; score: number } | null = null;
    for (const entry of index.entries) {
      const absPath = path.join(this.cacheDir, entry.fileName);
      if (excludePaths.has(absPath) || !fs.existsSync(absPath)) continue;

      let score = 0;
      if (entry.query.toLowerCase() === query.toLowerCase()) score += 10;
      for (const tag of entry.tags) {
        if (qTokens.has(tag)) score += 3;
      }
      if (score >= 4 && (!best || score > best.score)) {
        best = { entry, absPath, score };
      }
    }

    if (!best) return null;
    return {
      filePath: best.absPath,
      isAnimated: best.entry.isAnimated,
      source: 'local-cache',
      query,
      sourceUrl: best.entry.sourceUrl,
    };
  }

  private async fetchWithTimeout(
    rawUrl: string,
    init: RequestInit = {},
    timeoutMs = 12_000,
  ): Promise<Response> {
    const safeUrl = assertSafePublicUrl(rawUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await this.fetchImpl(safeUrl.toString(), {
        ...init,
        signal: controller.signal,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: '*/*',
          ...(init.headers ?? {}),
        },
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async searchTenorMediaUrls(query: string, limit = 8): Promise<string[]> {
    const tenorKey = (process.env.TENOR_API_KEY || '').trim();
    if (!tenorKey) return [];
    const apiUrl = `https://tenor.googleapis.com/v2/search?q=${encodeURIComponent(query)}&key=${encodeURIComponent(tenorKey)}&limit=${limit}&media_filter=mp4,gif&contentfilter=medium`;
    const res = await this.fetchWithTimeout(apiUrl, {}, 8_000);
    if (!res.ok) return [];
    const json = (await res.json()) as {
      results?: Array<{
        media_formats?: {
          mp4?: { url?: string };
          tinymp4?: { url?: string };
          gif?: { url?: string };
        };
      }>;
    };
    return (json.results ?? [])
      .map(
        (r) =>
          r.media_formats?.mp4?.url ||
          r.media_formats?.tinymp4?.url ||
          r.media_formats?.gif?.url ||
          '',
      )
      .filter(Boolean);
  }

  private async searchGiphyMediaUrls(query: string, limit = 8): Promise<string[]> {
    const apiKey = (process.env.GIPHY_API_KEY || '').trim();
    if (apiKey) {
      const url = `https://api.giphy.com/v1/gifs/search?api_key=${encodeURIComponent(apiKey)}&q=${encodeURIComponent(query)}&limit=${limit}&rating=g`;
      const res = await this.fetchWithTimeout(url, {}, 8_000);
      if (res.ok) {
        const json = (await res.json()) as {
          data?: Array<{
            images?: {
              fixed_width?: { mp4?: string; url?: string };
              original?: { mp4?: string; url?: string };
            };
          }>;
        };
        const urls = (json.data ?? [])
          .map(
            (d) =>
              d.images?.fixed_width?.mp4 ||
              d.images?.original?.mp4 ||
              d.images?.fixed_width?.url ||
              '',
          )
          .filter(Boolean);
        if (urls.length > 0) return urls;
      }
    }

    // Zero-key public GIPHY search page extraction (~0.8s, returns direct media.giphy.com MP4/GIF animated reaction URLs!)
    const slug = query
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-');
    if (!slug) return [];

    const searchUrl = `https://giphy.com/search/${encodeURIComponent(slug)}`;
    const res = await this.fetchWithTimeout(
      searchUrl,
      { headers: { Accept: 'text/html,application/xhtml+xml' } },
      8_000,
    );
    if (!res.ok) return [];
    const html = await res.text();

    // Deduplicate by GIPHY media ID and prefer smooth animated .mp4 over .gif (skip _s static stills)
    const byId = new Map<string, string>();
    const rx = /https:\/\/media\d*\.giphy\.com\/media\/(?:[^"'\s<>\\]+\/)?([A-Za-z0-9]+)\/giphy\.(mp4|gif)/gi;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(html)) !== null && byId.size < limit) {
      const fullUrl = m[0];
      const gifId = m[1];
      const ext = m[2].toLowerCase();
      if (!byId.has(gifId) || ext === 'mp4') {
        byId.set(gifId, fullUrl);
      }
    }
    return [...byId.values()];
  }

  private async searchBingMemeImageUrls(query: string, limit = 6): Promise<string[]> {
    const blockedStockDomains = [
      'shutterstock.com',
      'istockphoto.com',
      'gettyimages.com',
      'alamy.com',
      'depositphotos.com',
      'dreamstime.com',
      '123rf.com',
      'vecteezy.com',
      'freepik.com',
      'pngtree.com',
      'stock.adobe.com',
    ];
    const searchUrl = `https://www.bing.com/images/search?q=${encodeURIComponent(`${query} meme cartoon`)}&qft=+filterui:imagesize-medium&first=1`;
    const res = await this.fetchWithTimeout(
      searchUrl,
      { headers: { Accept: 'text/html,application/xhtml+xml' } },
      8_000,
    );
    if (!res.ok) return [];
    const html = await res.text();

    const found = new Set<string>();
    const rx = /murl&quot;:&quot;(https?:\/\/[^&"]+\.(?:gif|jpg|jpeg|png|webp))/gi;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(html)) !== null && found.size < limit) {
      const candidate = m[1].replace(/\\u0026/g, '&');
      const lower = candidate.toLowerCase();
      if (blockedStockDomains.some((d) => lower.includes(d))) continue;
      found.add(candidate);
    }
    return [...found];
  }

  private async searchImgflipFallbackUrl(query: string): Promise<string | null> {
    const res = await this.fetchWithTimeout('https://api.imgflip.com/get_memes');
    if (!res.ok) return null;
    const json = (await res.json()) as {
      success?: boolean;
      data?: { memes?: Array<{ name?: string; url?: string }> };
    };
    const memes = json.data?.memes ?? [];
    if (memes.length === 0) return null;
    const qTokens = new Set(tokenize(query));
    let best: { url: string; score: number } | null = null;
    for (const item of memes) {
      if (!item.url || !item.name) continue;
      let score = 0;
      for (const tok of tokenize(item.name)) {
        if (qTokens.has(tok)) score += 2;
      }
      if (!best || score > best.score) {
        best = { url: item.url, score };
      }
    }
    if (best && best.score > 0) return best.url;
    // Deterministic pick from top memes if no keyword match
    const hash = crypto.createHash('sha1').update(query).digest()[0] ?? 0;
    return memes[hash % Math.min(40, memes.length)]?.url ?? null;
  }

  private async downloadAndCacheMeme(
    mediaUrl: string,
    query: string,
    source: ResolvedMemeAsset['source'],
  ): Promise<ResolvedMemeAsset | null> {
    const res = await this.fetchWithTimeout(mediaUrl, {}, 15_000);
    if (!res.ok) return null;
    const arr = await res.arrayBuffer();
    const buf = Buffer.from(arr);

    // Reject tiny broken icons (<8KB) or giant files (>10MB)
    if (buf.length < 8_000 || buf.length > 10 * 1024 * 1024) return null;

    const ext = detectExtensionFromBuffer(buf);
    if (!ext) return null;

    this.ensureDirs();
    const hash = crypto.createHash('sha1').update(mediaUrl).digest('hex').slice(0, 10);
    const fileName = `${sanitizeSlug(query, 28)}-${hash}${ext}`;
    const absPath = path.join(this.cacheDir, fileName);
    fs.writeFileSync(absPath, buf);

    const isAnimated = ANIMATED_EXTS.has(ext);
    const index = this.loadIndex();
    const filtered = index.entries.filter((e) => e.fileName !== fileName);
    filtered.unshift({
      key: hash,
      query,
      tags: tokenize(query),
      fileName,
      isAnimated,
      source,
      sourceUrl: mediaUrl,
      createdAt: new Date().toISOString(),
    });
    index.entries = filtered.slice(0, 400);
    this.saveIndex(index);

    return {
      filePath: absPath,
      isAnimated,
      source,
      query,
      sourceUrl: mediaUrl,
    };
  }

  /**
   * Resolves a funny visual meme / reaction GIF matching the target vocabulary word.
   * Never repeats a file path already present in `excludePaths`.
   */
  async resolveMeme(params: {
    queryEn: string;
    fallbackQueryEn?: string;
    excludePaths?: Set<string>;
    preferFreshOnline?: boolean;
  }): Promise<ResolvedMemeAsset | null> {
    const excludePaths = params.excludePaths ?? new Set<string>();
    const queries = [params.queryEn, params.fallbackQueryEn]
      .map((q) => (q || '').trim())
      .filter(Boolean);

    // 1. Always check curated local bank first (user's hand-picked gold memes)
    for (const q of queries) {
      const banked = this.findInLocalBank(q, excludePaths);
      if (banked) return banked;
    }

    // 2. Check cached memes unless fresh online fetch is preferred
    if (!params.preferFreshOnline) {
      for (const q of queries) {
        const cached = this.findInLocalCache(q, excludePaths);
        if (cached) return cached;
      }
    }

    // Offline mode skips live network requests (used by Vitest offline tests)
    if (process.env.FANPAGE_OFFLINE_MEMES === 'true') {
      for (const q of queries) {
        const cached = this.findInLocalCache(q, excludePaths);
        if (cached) return cached;
      }
      return null;
    }

    // 3. Live GIPHY (animated MP4/GIF reaction clips) -> Bing Meme Images -> Tenor API v2
    for (const q of queries) {
      try {
        const giphyUrls = await this.searchGiphyMediaUrls(q, 8);
        for (const candidateUrl of giphyUrls) {
          try {
            const downloaded = await this.downloadAndCacheMeme(candidateUrl, q, 'giphy');
            if (downloaded && !excludePaths.has(downloaded.filePath)) {
              return downloaded;
            }
          } catch {
            // try next candidate URL
          }
        }
      } catch {
        // fall through
      }

      try {
        const bingUrls = await this.searchBingMemeImageUrls(q, 6);
        for (const candidateUrl of bingUrls) {
          try {
            const downloaded = await this.downloadAndCacheMeme(candidateUrl, q, 'bing-meme');
            if (downloaded && !excludePaths.has(downloaded.filePath)) {
              return downloaded;
            }
          } catch {
            // try next candidate URL
          }
        }
      } catch {
        // fall through
      }

      try {
        const tenorUrls = await this.searchTenorMediaUrls(q, 6);
        for (const candidateUrl of tenorUrls) {
          try {
            const downloaded = await this.downloadAndCacheMeme(candidateUrl, q, 'tenor');
            if (downloaded && !excludePaths.has(downloaded.filePath)) {
              return downloaded;
            }
          } catch {
            // try next candidate URL
          }
        }
      } catch {
        // fall through
      }
    }

    // 4. Fallback to local cache if fresh online failed
    for (const q of queries) {
      const cached = this.findInLocalCache(q, excludePaths);
      if (cached) return cached;
    }

    // 5. Public Imgflip fallback
    for (const q of queries) {
      try {
        const url = await this.searchImgflipFallbackUrl(q);
        if (url) {
          const downloaded = await this.downloadAndCacheMeme(url, q, 'imgflip');
          if (downloaded && !excludePaths.has(downloaded.filePath)) {
            return downloaded;
          }
        }
      } catch {
        // ignore
      }
    }

    return null;
  }
}
