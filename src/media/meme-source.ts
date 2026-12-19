import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BotConfig } from '../config/env.js';
import { assertSafePublicUrl, sanitizeSlug } from '../core/security.js';

export interface ResolvedMemeAsset {
  filePath: string;
  isAnimated: boolean;
  source:
    | 'local-bank'
    | 'local-cache'
    | 'giphy'
    | 'bing-meme'
    | 'tenor'
    | 'imgflip'
    | 'web-meme'
    | 'web-sticker'
    | 'web-topic'
    | 'web-topic-verified'
    | 'fallback-card';
  query: string;
  sourceUrl?: string;
}

export interface TopicImageCandidate {
  filePath: string;
  sourceUrl: string;
  query: string;
  ext: string;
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

const GENERIC_MEME_TERMS = new Set([
  'funny', 'meme', 'memes', 'reaction', 'gif', 'cartoon', 'cute', 'viral',
  'image', 'video', 'comic', 'animal', 'person', 'people', 'happy', 'sad',
  'sticker', 'stickers', 'chibi', 'emoji', 'icon', 'clipart', 'png',
  'photo', 'picture', 'illustration', 'real', 'life', 'situation', 'relatable',
]);

function semanticTokens(input: string): string[] {
  return tokenize(input).filter((token) => !GENERIC_MEME_TERMS.has(token));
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
    const queryTokens = new Set(semanticTokens(query));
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
      const nameTokens = semanticTokens(path.basename(filePath, path.extname(filePath)));
      let score = 0;
      for (const t of nameTokens) {
        if (queryTokens.has(t)) score += 2;
      }
      if (score >= 2 && (!best || score > best.score)) {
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
    excludeSourceUrls: Set<string>,
    topicOnly = false,
  ): ResolvedMemeAsset | null {
    const index = this.loadIndex();
    const qTokens = new Set(semanticTokens(query));
    if (qTokens.size === 0) return null;

    let best: { entry: MemeCacheEntry; absPath: string; score: number } | null = null;
    for (const entry of index.entries) {
      const absPath = path.join(this.cacheDir, entry.fileName);
      if (
        excludePaths.has(absPath) ||
        (entry.sourceUrl ? excludeSourceUrls.has(entry.sourceUrl) : false) ||
        !fs.existsSync(absPath)
      ) continue;
      if (topicOnly) {
        if (entry.source !== 'web-topic-verified' && entry.source !== 'web-topic') continue;
      } else if (
        entry.source !== 'giphy' &&
        entry.source !== 'tenor' &&
        entry.source !== 'web-meme' &&
        entry.source !== 'web-sticker' &&
        entry.source !== 'web-topic' &&
        entry.source !== 'web-topic-verified'
      ) {
        continue;
      }

      let score = 0;
      const entryTokens = new Set(semanticTokens(entry.query));
      for (const token of qTokens) if (entryTokens.has(token)) score += 1;
      // Exact search reuse is allowed; fuzzy reuse needs multiple meaningful overlaps.
      if (
        (entry.query.toLowerCase() === query.toLowerCase() || (qTokens.size >= 2 && score >= 2)) &&
        (!best || score > best.score)
      ) {
        best = { entry, absPath, score };
      }
    }

    if (!best) return null;
    return {
      filePath: best.absPath,
      isAnimated: best.entry.isAnimated,
      // Preserve the original provider so the quality gate can reject untrusted sources.
      source: best.entry.source,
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

    // The public search page exposes media URLs without reliable per-result
    // descriptions; those results previously produced poor semantic matches.
    // Use GIPHY only through its keyed search API, where query ranking is available.
    return [];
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
    const searchUrl = `https://www.bing.com/images/search?q=${encodeURIComponent(`${query} meme reaction`)}&qft=+filterui:imagesize-medium&first=1`;
    const res = await this.fetchWithTimeout(
      searchUrl,
      { headers: { Accept: 'text/html,application/xhtml+xml' } },
      8_000,
    );
    if (!res.ok) return [];
    const html = await res.text();

    const found = new Set<string>();
    const queryTokens = new Set(semanticTokens(query));
    const rx = /m="((?:&quot;|[^"\n])+)"/gi;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(html)) !== null && found.size < limit) {
      // Bing embeds each result as HTML-escaped JSON. Check its title and
      // description against the hand-authored scene before downloading it.
      const encoded = m[1]
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&')
        .replace(/&#39;/g, "'");
      let item: { murl?: string; t?: string; desc?: string };
      try {
        item = JSON.parse(encoded) as { murl?: string; t?: string; desc?: string };
      } catch {
        continue;
      }
      const candidate = item.murl?.replace(/\\u0026/g, '&');
      if (!candidate || !/\.(?:gif|jpe?g|png|webp)(?:[?#]|$)/i.test(candidate)) continue;
      const lower = candidate.toLowerCase();
      if (blockedStockDomains.some((d) => lower.includes(d))) continue;

      const resultTokens = new Set(semanticTokens(`${item.t ?? ''} ${item.desc ?? ''} ${candidate}`));
      let overlap = 0;
      for (const token of queryTokens) if (resultTokens.has(token)) overlap++;
      const minimumOverlap = queryTokens.size >= 3 ? 2 : 1;
      if (queryTokens.size > 0 && overlap < minimumOverlap) continue;
      found.add(candidate);
    }
    return [...found];
  }

  private async searchGiphyStickerUrls(query: string, limit = 8): Promise<string[]> {
    const apiKey = (process.env.GIPHY_API_KEY || '').trim();
    if (!apiKey) return [];
    const url = `https://api.giphy.com/v1/stickers/search?api_key=${encodeURIComponent(apiKey)}&q=${encodeURIComponent(query)}&limit=${limit}&rating=g`;
    const res = await this.fetchWithTimeout(url, {}, 8_000);
    if (!res.ok) return [];
    const json = (await res.json()) as {
      data?: Array<{
        images?: {
          fixed_width?: { mp4?: string; url?: string };
          original?: { mp4?: string; url?: string };
        };
      }>;
    };
    return (json.data ?? [])
      .map(
        (d) =>
          d.images?.fixed_width?.mp4 ||
          d.images?.original?.mp4 ||
          d.images?.fixed_width?.url ||
          '',
      )
      .filter(Boolean);
  }

  private async searchBingTopicImageUrls(query: string, limit = 8): Promise<string[]> {
    const blockedDomains = [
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
      'imgflip.com',
      'quickmeme.com',
      'memegenerator.net',
      'knowyourmeme.com',
      'kym-cdn.com',
      'chameleonmemes.com',
      'sayingimages.com',
      'meme-arsenal.com',
      'tenor.com',
      'giphy.com',
      'elsaspeak.com',
      'voca-land',
      'preply.com',
      'quizlet.com',
      'slideshare.net',
      'duolingo.com',
      'wordwall.net',
      'liveworksheets.com',
      'teacherspayteachers.com',
    ];
    const cleanQuery = query
      .replace(/\b(relatable|real life|situation|reaction|memes?|funny|gif)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const searchTerms = cleanQuery || query;
    const searchUrl = `https://www.bing.com/images/search?q=${encodeURIComponent(searchTerms)}&qft=+filterui:imagesize-medium+filterui:photo-photo&first=1`;
    const res = await this.fetchWithTimeout(
      searchUrl,
      { headers: { Accept: 'text/html,application/xhtml+xml' } },
      8_000,
    );
    if (!res.ok) return [];
    const html = await res.text();

    const found = new Set<string>();
    const queryTokens = new Set(semanticTokens(searchTerms));
    const rx = /m="((?:&quot;|[^"\n])+)"/gi;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(html)) !== null && found.size < limit) {
      const encoded = m[1]
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&')
        .replace(/&#39;/g, "'");
      let item: { murl?: string; t?: string; desc?: string };
      try {
        item = JSON.parse(encoded) as { murl?: string; t?: string; desc?: string };
      } catch {
        continue;
      }
      const candidate = item.murl?.replace(/\\u0026/g, '&');
      // Prefer crisp static topic photos/illustrations over noisy reaction GIFs.
      if (!candidate || !/\.(?:jpe?g|png|webp)(?:[?#]|$)/i.test(candidate)) continue;
      const lower = candidate.toLowerCase();
      if (blockedDomains.some((d) => lower.includes(d))) continue;
      if (/\b(meme|worksheet|flashcard|grammar|vocabulary|chatgpt)\b/i.test(`${item.t ?? ''} ${item.desc ?? ''} ${candidate}`)) continue;

      const resultTokens = new Set(semanticTokens(`${item.t ?? ''} ${item.desc ?? ''} ${candidate}`));
      let overlap = 0;
      for (const token of queryTokens) if (resultTokens.has(token)) overlap++;
      const minimumOverlap = queryTokens.size >= 4 ? 2 : 1;
      if (queryTokens.size > 0 && overlap < minimumOverlap) continue;
      found.add(candidate);
    }
    return [...found];
  }

  /**
   * Downloads up to `maxCandidates` clean topic image candidates into `tmpDir`
   * so an AI Vision QC step can visually inspect and pick the single most accurate photo.
   */
  async fetchTopicCandidates(params: {
    queryEn: string;
    altQueryEn?: string;
    tmpDir: string;
    maxCandidates?: number;
    excludeSourceUrls?: Set<string>;
  }): Promise<TopicImageCandidate[]> {
    const maxCandidates = params.maxCandidates ?? 4;
    const excludeSourceUrls = params.excludeSourceUrls ?? new Set<string>();
    fs.mkdirSync(params.tmpDir, { recursive: true });

    const queries = [...new Set([params.queryEn, params.altQueryEn].map((q) => (q || '').trim()).filter(Boolean))];
    const candidateUrls: Array<{ url: string; query: string }> = [];
    const seenUrls = new Set<string>(excludeSourceUrls);

    for (const q of queries) {
      if (candidateUrls.length >= maxCandidates * 3) break;
      try {
        const urls = await this.searchBingTopicImageUrls(q, maxCandidates * 3);
        for (const url of urls) {
          if (seenUrls.has(url)) continue;
          seenUrls.add(url);
          candidateUrls.push({ url, query: q });
        }
      } catch {
        // try next query
      }
    }

    const downloaded: TopicImageCandidate[] = [];
    for (const entry of candidateUrls) {
      if (downloaded.length >= maxCandidates) break;
      try {
        const res = await this.fetchWithTimeout(entry.url, {}, 12_000);
        if (!res.ok) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        // Reject broken icons (<10KB) or huge files (>8MB)
        if (buf.length < 10_000 || buf.length > 8 * 1024 * 1024) continue;
        const ext = detectExtensionFromBuffer(buf);
        if (!ext || ext === '.gif' || ext === '.mp4') continue;

        const hash = crypto.createHash('sha1').update(entry.url).digest('hex').slice(0, 10);
        const fileName = `cand_${sanitizeSlug(entry.query, 24)}_${hash}${ext}`;
        const filePath = path.join(params.tmpDir, fileName);
        fs.writeFileSync(filePath, buf);
        downloaded.push({
          filePath,
          sourceUrl: entry.url,
          query: entry.query,
          ext,
        });
      } catch {
        // skip unreachable image URL
      }
    }

    return downloaded;
  }

  /**
   * Commits a Vision-QC-approved candidate image into the persistent local cache.
   */
  commitVerifiedTopicCandidate(candidate: TopicImageCandidate): ResolvedMemeAsset {
    this.ensureDirs();
    const hash = crypto.createHash('sha1').update(candidate.sourceUrl).digest('hex').slice(0, 10);
    const fileName = `verified-${sanitizeSlug(candidate.query, 28)}-${hash}${candidate.ext}`;
    const absPath = path.join(this.cacheDir, fileName);
    fs.copyFileSync(candidate.filePath, absPath);

    const index = this.loadIndex();
    const filtered = index.entries.filter((e) => e.fileName !== fileName);
    filtered.unshift({
      key: hash,
      query: candidate.query,
      tags: tokenize(candidate.query),
      fileName,
      isAnimated: false,
      source: 'web-topic-verified',
      sourceUrl: candidate.sourceUrl,
      createdAt: new Date().toISOString(),
    });
    index.entries = filtered.slice(0, 400);
    this.saveIndex(index);

    return {
      filePath: absPath,
      isAnimated: false,
      source: 'web-topic-verified',
      query: candidate.query,
      sourceUrl: candidate.sourceUrl,
    };
  }

  private async searchBingStickerImageUrls(query: string, limit = 6): Promise<string[]> {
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
    const coreTerms = semanticTokens(query).slice(0, 4).join(' ') || query;
    const searchUrl = `https://www.bing.com/images/search?q=${encodeURIComponent(`${coreTerms} cute funny sticker`)}&qft=+filterui:imagesize-medium&first=1`;
    const res = await this.fetchWithTimeout(
      searchUrl,
      { headers: { Accept: 'text/html,application/xhtml+xml' } },
      8_000,
    );
    if (!res.ok) return [];
    const html = await res.text();

    const found = new Set<string>();
    const queryTokens = new Set(semanticTokens(query));
    const rx = /m="((?:&quot;|[^"\n])+)"/gi;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(html)) !== null && found.size < limit) {
      const encoded = m[1]
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&')
        .replace(/&#39;/g, "'");
      let item: { murl?: string; t?: string; desc?: string };
      try {
        item = JSON.parse(encoded) as { murl?: string; t?: string; desc?: string };
      } catch {
        continue;
      }
      const candidate = item.murl?.replace(/\\u0026/g, '&');
      if (!candidate || !/\.(?:gif|jpe?g|png|webp)(?:[?#]|$)/i.test(candidate)) continue;
      const lower = candidate.toLowerCase();
      if (blockedStockDomains.some((d) => lower.includes(d))) continue;

      const resultTokens = new Set(semanticTokens(`${item.t ?? ''} ${item.desc ?? ''} ${candidate}`));
      let overlap = 0;
      for (const token of queryTokens) if (resultTokens.has(token)) overlap++;
      if (queryTokens.size > 0 && overlap < 1) continue;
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
    const qTokens = new Set(semanticTokens(query));
    if (qTokens.size === 0) return null;
    let best: { url: string; score: number } | null = null;
    for (const item of memes) {
      if (!item.url || !item.name) continue;
      let score = 0;
      for (const tok of semanticTokens(item.name)) {
        if (qTokens.has(tok)) score += 2;
      }
      if (!best || score > best.score) {
        best = { url: item.url, score };
      }
    }
    if (best && best.score >= 2) return best.url;
    return null;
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
    excludeSourceUrls?: Set<string>;
    preferFreshOnline?: boolean;
    preferStyle?: 'topic' | 'sticker' | 'meme';
  }): Promise<ResolvedMemeAsset | null> {
    const excludePaths = params.excludePaths ?? new Set<string>();
    const excludeSourceUrls = params.excludeSourceUrls ?? new Set<string>();
    const preferStyle = params.preferStyle ?? 'topic';
    const topicOnly = preferStyle === 'topic';
    const queries = [...new Set([params.queryEn, params.fallbackQueryEn]
      .map((q) => (q || '').trim())
      .filter(Boolean))];

    // 1. Always check curated local bank first (user's hand-picked gold assets)
    for (const q of queries) {
      const banked = this.findInLocalBank(q, excludePaths);
      if (banked) return banked;
    }

    // 2. Check cached assets unless fresh online fetch is preferred
    if (!params.preferFreshOnline) {
      for (const q of queries) {
        const cached = this.findInLocalCache(q, excludePaths, excludeSourceUrls, topicOnly);
        if (cached) return cached;
      }
    }

    // Offline mode skips live network requests (used by Vitest offline tests)
    if (process.env.FANPAGE_OFFLINE_MEMES === 'true') {
      for (const q of queries) {
        const cached = this.findInLocalCache(q, excludePaths, excludeSourceUrls, topicOnly);
        if (cached) return cached;
      }
      return null;
    }

    const tryCandidateUrls = async (
      urls: string[],
      q: string,
      source: ResolvedMemeAsset['source'],
    ): Promise<ResolvedMemeAsset | null> => {
      for (const candidateUrl of urls) {
        try {
          const downloaded = await this.downloadAndCacheMeme(candidateUrl, q, source);
          if (
            downloaded &&
            !excludePaths.has(downloaded.filePath) &&
            (!downloaded.sourceUrl || !excludeSourceUrls.has(downloaded.sourceUrl))
          ) {
            return downloaded;
          }
        } catch {
          // try next candidate URL
        }
      }
      return null;
    };

    const tryTopicPhotos = async (q: string): Promise<ResolvedMemeAsset | null> => {
      try {
        const topicUrls = await this.searchBingTopicImageUrls(q, 8);
        const hit = await tryCandidateUrls(topicUrls, q, 'web-topic');
        if (hit) return hit;
      } catch {
        // fall through
      }
      return null;
    };

    const tryStickers = async (q: string): Promise<ResolvedMemeAsset | null> => {
      try {
        const giphyStickerUrls = await this.searchGiphyStickerUrls(q, 6);
        const hit = await tryCandidateUrls(giphyStickerUrls, q, 'giphy');
        if (hit) return hit;
      } catch {
        // fall through to Bing sticker search
      }
      try {
        const stickerUrls = await this.searchBingStickerImageUrls(q, 6);
        const hit = await tryCandidateUrls(stickerUrls, q, 'web-sticker');
        if (hit) return hit;
      } catch {
        // fall through
      }
      return null;
    };

    const tryMemes = async (q: string): Promise<ResolvedMemeAsset | null> => {
      try {
        const giphyUrls = await this.searchGiphyMediaUrls(q, 8);
        const hit = await tryCandidateUrls(giphyUrls, q, 'giphy');
        if (hit) return hit;
      } catch {
        // fall through
      }
      try {
        const tenorUrls = await this.searchTenorMediaUrls(q, 6);
        const hit = await tryCandidateUrls(tenorUrls, q, 'tenor');
        if (hit) return hit;
      } catch {
        // fall through
      }
      try {
        const webUrls = await this.searchBingMemeImageUrls(q, 6);
        const hit = await tryCandidateUrls(webUrls, q, 'web-meme');
        if (hit) return hit;
      } catch {
        // fall through
      }
      return null;
    };

    // 3. Search exact topic imagery first when preferStyle === 'topic' (default),
    // avoiding off-topic reaction memes.
    for (const q of queries) {
      if (preferStyle === 'topic') {
        const topicHit = await tryTopicPhotos(q);
        if (topicHit) return topicHit;
        const stickerHit = await tryStickers(q);
        if (stickerHit) return stickerHit;
        continue;
      }

      const primary = preferStyle === 'sticker' ? await tryStickers(q) : await tryMemes(q);
      if (primary) return primary;

      const secondary = preferStyle === 'sticker' ? await tryMemes(q) : await tryStickers(q);
      if (secondary) return secondary;
    }

    // 4. Fallback to local cache if fresh online failed
    for (const q of queries) {
      const cached = this.findInLocalCache(q, excludePaths, excludeSourceUrls, topicOnly);
      if (cached) return cached;
    }

    return null;
  }
}
