import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { APP_ROOT } from '../config/env.js';
import { assertSafePublicUrl, sanitizeSlug } from '../core/security.js';

const execFileAsync = promisify(execFile);

export function resolveYtDlpBinary(): string {
  const localBin = path.join(
    APP_ROOT,
    'data',
    'bin',
    process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp',
  );
  if (fs.existsSync(localBin)) return localBin;
  return 'yt-dlp';
}

export interface VideoProbeInfo {
  filePath: string;
  width: number;
  height: number;
  durationSec: number;
  hasAudio: boolean;
  fps: number;
}

export interface DownloadedVideoResult {
  filePath: string;
  sourceUrl: string;
  title: string;
  videoId: string;
  extractor: string;
  probe: VideoProbeInfo;
}

export interface WatchlistVideoCandidate {
  id: string;
  cid?: number;
  title: string;
  url: string;
  durationSec?: number;
  viewCount?: number;
  publishedAt?: string;
  category?: string;
  platform?: 'bilibili' | 'youtube';
}

/**
 * Filters out multi-part split episodes ("pt1", "part 2", "上集", "EP1", "(1)")
 * so the bot only picks standalone COMPLETE videos with full beginning-to-end context.
 */
export function isLikelyMultiPartClip(title: string): boolean {
  const t = title.trim();
  return (
    /\b(?:pt\.?\s*\d+|part\s*\d+|ep\.?\s*\d+|p\d+)\b/i.test(t) ||
    /(?:上集|下集|中集|第[一二三四五六七八九十\d]+[集期篇话]|[\(（][上下\d]+[\)）])/.test(t)
  );
}

export async function checkBinaryAvailable(binary: string): Promise<boolean> {
  try {
    const resolved = binary === 'yt-dlp' ? resolveYtDlpBinary() : binary;
    const arg = binary === 'yt-dlp' ? '--version' : '-version';
    await execFileAsync(resolved, [arg], { shell: false, timeout: 8000 });
    return true;
  } catch {
    return false;
  }
}

export async function probeVideo(filePath: string): Promise<VideoProbeInfo> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      filePath,
    ],
    { shell: false, timeout: 30_000 },
  );

  const parsed = JSON.parse(stdout) as {
    streams?: Array<{
      codec_type?: string;
      width?: number;
      height?: number;
      r_frame_rate?: string;
    }>;
    format?: { duration?: string };
  };

  const streams = parsed.streams ?? [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  let fps = 30;
  if (videoStream?.r_frame_rate) {
    const [num, den] = videoStream.r_frame_rate.split('/').map(Number);
    if (num > 0 && den > 0) fps = Math.round((num / den) * 100) / 100;
  }

  return {
    filePath,
    width: videoStream?.width ?? 1080,
    height: videoStream?.height ?? 1920,
    durationSec: Math.max(1, Number(parsed.format?.duration ?? 10)),
    hasAudio: Boolean(audioStream),
    fps,
  };
}

/**
 * Downloads a public Bilibili video (`bilibili.com/video/BV...`) via Bilibili's official
 * public HTML5 player endpoint (`platform=html5&high_quality=1`, muxed 720p MP4 on Akamai CDN)
 * — zero login, zero cookies, zero DASH 403!
 */
export async function downloadBilibiliPublicHtml5Mp4(
  safeUrl: string,
  workDir: string,
): Promise<DownloadedVideoResult | null> {
  const bvidMatch = /\/video\/(BV[0-9A-Za-z]+)/i.exec(safeUrl);
  if (!bvidMatch) return null;
  const bvid = bvidMatch[1];

  const headers = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Referer: `https://www.bilibili.com/video/${bvid}`,
    Accept: 'application/json, text/plain, */*',
  };

  let cid = Number(new URL(safeUrl).searchParams.get('cid') || 0);
  let videoTitle = bvid;

  if (!cid) {
    try {
      const pageRes = await fetch(
        `https://api.bilibili.com/x/player/pagelist?bvid=${encodeURIComponent(bvid)}`,
        { headers, signal: AbortSignal.timeout(15_000) },
      );
      if (pageRes.ok && (pageRes.headers.get('content-type') || '').includes('json')) {
        const pageJson = (await pageRes.json()) as {
          code?: number;
          data?: Array<{ cid?: number; part?: string }>;
        };
        if (pageJson.code === 0 && pageJson.data?.[0]?.cid) {
          cid = pageJson.data[0].cid;
          videoTitle = pageJson.data[0].part || bvid;
        }
      }
    } catch {
      // fall through to /view fallback
    }
  }

  if (!cid) {
    try {
      const viewRes = await fetch(
        `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
        { headers, signal: AbortSignal.timeout(15_000) },
      );
      if (viewRes.ok && (viewRes.headers.get('content-type') || '').includes('json')) {
        const viewJson = (await viewRes.json()) as {
          code?: number;
          data?: { cid?: number; title?: string; bvid?: string };
        };
        if (viewJson.code === 0 && viewJson.data?.cid) {
          cid = viewJson.data.cid;
          videoTitle = viewJson.data.title || bvid;
        }
      }
    } catch {
      return null;
    }
  }
  if (!cid) return null;

  type BilibiliPlayUrlResponse = {
    code?: number;
    data?: { durl?: Array<{ url?: string; backup_url?: string[]; size?: number }> };
  };
  let playJson: BilibiliPlayUrlResponse | null = null;
  try {
    const playRes = await fetch(
      `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&qn=64&fnval=1&platform=html5&high_quality=1`,
      { headers, signal: AbortSignal.timeout(15_000) },
    );
    if (!playRes.ok || !(playRes.headers.get('content-type') || '').includes('json')) return null;
    playJson = (await playRes.json()) as BilibiliPlayUrlResponse;
  } catch {
    return null;
  }
  const durl = playJson?.data?.durl?.[0];
  if (playJson?.code !== 0 || !durl?.url) return null;
  if (typeof durl.size === 'number' && durl.size > 150 * 1024 * 1024) {
    throw new Error(`Video Bilibili ${bvid} vượt quá 150MB (${Math.round(durl.size / 1024 / 1024)}MB).`);
  }

  const candidateUrls = [durl.url, ...(durl.backup_url ?? [])].filter(Boolean);
  const outPath = path.join(workDir, `dl_${Date.now()}_${bvid}.mp4`);

  for (const mediaUrl of candidateUrls) {
    try {
      const checkedMediaUrl = assertSafePublicUrl(mediaUrl).toString();
      const res = await fetch(checkedMediaUrl, {
        headers,
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength < 50_000 || buf.byteLength > 155 * 1024 * 1024) continue;
      fs.mkdirSync(workDir, { recursive: true });
      fs.writeFileSync(outPath, buf);
      const probe = await probeVideo(outPath);
      return {
        filePath: outPath,
        sourceUrl: safeUrl,
        title: videoTitle,
        videoId: bvid,
        extractor: 'bilibili-html5',
        probe,
      };
    } catch {
      if (fs.existsSync(outPath)) fs.rmSync(outPath, { force: true });
    }
  }
  return null;
}

/** Douyin public share links often need fresh cookies in yt-dlp. */
export async function downloadDouyinPublicMp4(
  safeUrl: string,
  workDir: string,
): Promise<DownloadedVideoResult | null> {
  const sourceHost = new URL(safeUrl).hostname.toLowerCase();
  if (sourceHost !== 'douyin.com' && !sourceHost.endsWith('.douyin.com')) return null;

  try {
    const parsed = await fetch('https://douyinsaver.com/api/parse', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Origin: 'https://douyinsaver.com',
        Referer: 'https://douyinsaver.com/',
      },
      body: JSON.stringify({ url: safeUrl }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!parsed.ok || !(parsed.headers.get('content-type') || '').includes('json')) return null;
    const payload = (await parsed.json()) as {
      title?: string;
      qualities?: Array<{ url?: string; height?: number; bitrate?: number; size?: number }>;
    };
    const qualities = (payload.qualities || [])
      .filter((q) => q.url && (!q.size || q.size <= 150 * 1024 * 1024))
      .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0));
    const videoId = /(?:\/video\/|\/note\/|modal_id=)(\d+)/.exec(safeUrl)?.[1] || `douyin_${Date.now()}`;
    const outPath = path.join(workDir, `dl_${Date.now()}_${videoId}.mp4`);

    for (const quality of qualities) {
      try {
        const mediaUrl = assertSafePublicUrl(quality.url!);
        if (!mediaUrl.hostname.toLowerCase().endsWith('.zjcdn.com')) continue;
        const response = await fetch(mediaUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.douyin.com/' },
          redirect: 'manual',
          signal: AbortSignal.timeout(120_000),
        });
        if (!response.ok || response.redirected || !response.body) continue;
        const contentLength = Number(response.headers.get('content-length') || 0);
        if (contentLength > 150 * 1024 * 1024) continue;
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of response.body) {
          const buffer = Buffer.from(chunk);
          bytes += buffer.length;
          if (bytes > 150 * 1024 * 1024) throw new Error('Video Douyin vượt quá 150 MB.');
          chunks.push(buffer);
        }
        if (bytes < 50_000) continue;
        fs.writeFileSync(outPath, Buffer.concat(chunks));
        const probe = await probeVideo(outPath);
        return { filePath: outPath, sourceUrl: safeUrl, title: payload.title || videoId,
          videoId, extractor: 'douyinsaver', probe };
      } catch {
        if (fs.existsSync(outPath)) fs.rmSync(outPath, { force: true });
      }
    }
  } catch {
    // The existing yt-dlp path remains available if the public parser is down.
  }
  return null;
}

/**
 * Downloads a public Chinese video URL safely via Bilibili's public HTML5 MP4 endpoint (for Bilibili)
 * or yt-dlp (shell: false, SSRF-checked). Never attempts to bypass CAPTCHAs or login walls.
 */
export async function downloadChineseVideo(
  rawUrl: string,
  workDir: string,
): Promise<DownloadedVideoResult> {
  const safeUrl = assertSafePublicUrl(rawUrl).toString();
  fs.mkdirSync(workDir, { recursive: true });

  if (/bilibili\.com\/video\/BV/i.test(safeUrl)) {
    const biliResult = await downloadBilibiliPublicHtml5Mp4(safeUrl, workDir);
    if (biliResult) {
      return biliResult;
    }
  }

  const douyinResult = await downloadDouyinPublicMp4(safeUrl, workDir);
  if (douyinResult) return douyinResult;

  const jobPrefix = `dl_${Date.now()}`;
  const outTemplate = path.join(workDir, `${jobPrefix}_%(id)s.%(ext)s`);

  let stdout = '';
  try {
    const result = await execFileAsync(
      resolveYtDlpBinary(),
      [
        '--no-playlist',
        '--no-warnings',
        '--restrict-filenames',
        '--max-filesize',
        '150M',
        '-f',
        'bv*[height<=1080][ext=mp4]+ba[ext=m4a]/b[height<=1080][ext=mp4]/b[ext=mp4]/best',
        '--merge-output-format',
        'mp4',
        '--print-json',
        '-o',
        outTemplate,
        '--',
        safeUrl,
      ],
      {
        shell: false,
        timeout: 180_000,
        maxBuffer: 10 * 1024 * 1024,
      },
    );
    stdout = result.stdout;
  } catch (err) {
    const msg = (err as { stderr?: string; message?: string }).stderr || (err as Error).message;
    if (/cookie|login|fresh cookies|403|captcha|verify/i.test(msg)) {
      throw new Error(
        `Nền tảng nguồn yêu cầu đăng nhập hoặc xác minh thủ công nên bot không tải tự động được. Mẹo nhanh: bro lưu video MP4 về máy rồi gửi vào bot hoặc dùng link YouTube/nguồn công khai, bot sẽ edit sub 3 dòng & xuất Reels 9:16 ngay!`,
      );
    }
    throw new Error(`Không thể tải video từ link này: ${msg.slice(0, 260)}`);
  }

  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let meta: {
    id?: string;
    title?: string;
    extractor?: string;
    _filename?: string;
    filepath?: string;
  } = {};

  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      meta = JSON.parse(lines[i]);
      break;
    } catch {
      // ignore non-json line
    }
  }

  let filePath = meta.filepath || meta._filename || '';
  if (!filePath || !fs.existsSync(filePath)) {
    const files = fs
      .readdirSync(workDir)
      .filter((f) => f.startsWith(jobPrefix) && f.endsWith('.mp4'));
    if (files.length === 0) {
      throw new Error('yt-dlp chạy xong nhưng không tìm thấy file MP4 đầu ra.');
    }
    filePath = path.join(workDir, files[0]);
  }

  const probe = await probeVideo(filePath);
  return {
    filePath,
    sourceUrl: safeUrl,
    title: meta.title || sanitizeSlug(path.basename(filePath, '.mp4')),
    videoId: meta.id || jobPrefix,
    extractor: meta.extractor || 'generic',
    probe,
  };
}

/**
 * Lists the newest video candidates from a public channel/playlist URL for the watchlist scanner.
 */
export async function listSourceChannelVideos(
  channelUrl: string,
  limit = 5,
): Promise<WatchlistVideoCandidate[]> {
  const safeUrl = assertSafePublicUrl(channelUrl).toString();
  const { stdout } = await execFileAsync(
    resolveYtDlpBinary(),
    [
      '--flat-playlist',
      '--dump-json',
      '--no-warnings',
      '--playlist-end',
      String(Math.max(1, Math.min(20, limit))),
      '--',
      safeUrl,
    ],
    {
      shell: false,
      timeout: 60_000,
      maxBuffer: 10 * 1024 * 1024,
    },
  );

  const items: WatchlistVideoCandidate[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed) as {
        id?: string;
        title?: string;
        url?: string;
        webpage_url?: string;
        duration?: number;
      };
      const id = row.id;
      const url =
        row.webpage_url ||
        (row.url?.startsWith('http')
          ? row.url
          : id && safeUrl.includes('youtube.com')
            ? `https://www.youtube.com/watch?v=${id}`
            : '');
      if (!id || !url) continue;
      items.push({
        id,
        title: row.title || id,
        url,
        durationSec: typeof row.duration === 'number' ? row.duration : undefined,
      });
    } catch {
      // skip malformed line
    }
  }
  return items;
}

/**
 * Filters out pure gaming/anime/AMV/trailer uploads on Bilibili so the bot prioritizes
 * real spoken-Mandarin live-action vlogs, food, travel, singing, campus, and comedy clips.
 */
export function isBilibiliNonLiveActionNoise(title: string, category = ''): boolean {
  const haystack = `${category} ${title}`.trim();
  return /我的世界|Minecraft|原神|崩坏|星穹铁道|绝区零|王者荣耀|英雄联盟|LOL|CSGO|CS2|无畏契约|三角洲|黑神话|剑灵|无限大|游戏实况|单机游戏|网络游戏|手游|鬼畜|MAD|AMV|MMD|手书|番剧|动漫|动画短片|预告片|先导PV|官方PV|实机演示|VOCALOID|UTAU|AI蚊子|纯音乐|演奏|唢呐/i.test(
    haystack,
  );
}

interface BilibiliFeedItem {
  bvid?: string;
  cid?: number;
  title?: string;
  desc?: string;
  tname?: string;
  duration?: number;
  pubdate?: number;
  stat?: { view?: number };
  rcmd_reason?: { content?: string };
}

export function isInstrumentalOrNonVocalTitle(title: string, category = ''): boolean {
  const haystack = `${category} ${title}`.trim();
  return /纯音乐|无歌词|无人声|钢琴曲|纯演奏|演奏|器乐|独奏|合奏|古筝|二胡|笛子|小提琴|大提琴|萨克斯|纯伴奏|伴奏|bgm|踩点|混剪|催泪短片|情感短片|微电影|短剧|故事|漫画|小说|书评|解说|盘点/i.test(
    haystack,
  );
}

export function isVocalSingingTitle(title: string, category = '', desc = ''): boolean {
  const haystack = `${category} ${title} ${desc}`.trim();
  if (isInstrumentalOrNonVocalTitle(title, category)) return false;
  return /唱歌|合唱|弹唱|翻唱|清唱|演唱|开口跪|街头歌手|路人合唱|校园歌手|宿舍唱歌|教室唱歌|操场唱歌|音乐现场|现场版|声乐|主唱|飙高音|情歌对唱|路人.*唱|街头.*唱|校园.*唱|现场.*唱|歌手.*现场|\blive\b/i.test(
    haystack,
  );
}

/**
 * Fetches LIVE mega-viral Chinese videos (300K to 50M+ views, cross-posted by top China/Douyin/Bilibili
 * creators) across Bilibili's public viral feeds in parallel (Popular + Weekly Must-Watch + Top 100 Ranking +
 * Hall of Fame Precious + Music/Vocal/Live Singing rankings when `singingOnly` is enabled).
 */
export async function searchBilibiliPopularChineseVideos(options?: {
  topicKeywords?: string[];
  minDurationSec?: number;
  maxDurationSec?: number;
  maxPages?: number;
  minViewCount?: number;
  singingOnly?: boolean;
  strictTopicMatch?: boolean;
}): Promise<WatchlistVideoCandidate[]> {
  const minDurationSec = options?.minDurationSec ?? 35;
  const maxDurationSec = options?.maxDurationSec ?? 260;
  const maxPages = Math.max(1, Math.min(8, options?.maxPages ?? 6));
  const singingOnly = Boolean(options?.singingOnly);
  const strictTopicMatch = Boolean(options?.strictTopicMatch) || singingOnly;
  const minViewCount = options?.minViewCount ?? (singingOnly ? 80_000 : 300_000);
  const rawKeywords = (options?.topicKeywords ?? []).map((k) => k.trim()).filter(Boolean);
  const realLifeDefaultRegex =
    /出行|旅游|旅行|越南|中国|重庆|北京|上海|成都|哈尔滨|云南|新疆|西藏|广州|衡阳|美食|探店|街头|夜市|小吃|老外|外国人|乡村|高铁|景区|古镇|火锅|打卡|唱歌|合唱|弹唱|校园|教室|宿舍|吉他|现场|翻唱|路人|音乐现场|搞笑|反转|日常|生活|吃播|美食制作|美食测评|人间|温暖|感动|记录|vlog|实拍/i;

  const headers = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  };

  const fetchFeedList = async (url: string): Promise<BilibiliFeedItem[]> => {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(12_000) });
      if (!res.ok) return [];
      const json = (await res.json()) as { code?: number; data?: { list?: BilibiliFeedItem[] } };
      if (json.code !== 0 || !Array.isArray(json.data?.list)) return [];
      return json.data.list;
    } catch {
      return [];
    }
  };

  // Query Music/Cover/Live Singing rankings FIRST when singingOnly is set, plus Popular/Precious feeds
  const feedUrls: string[] = [
    ...(singingOnly
      ? [
          'https://api.bilibili.com/x/web-interface/ranking/v2?rid=31&type=all', // 翻唱 (Cover singing)
          'https://api.bilibili.com/x/web-interface/ranking/v2?rid=29&type=all', // 音乐现场 (Live singing)
          'https://api.bilibili.com/x/web-interface/ranking/v2?rid=3&type=all',  // 音乐 (Music Top 100)
        ]
      : []),
    ...Array.from(
      { length: maxPages },
      (_, idx) => `https://api.bilibili.com/x/web-interface/popular?ps=50&pn=${idx + 1}`,
    ),
    'https://api.bilibili.com/x/web-interface/ranking/v2?rid=0&type=all',
    'https://api.bilibili.com/x/web-interface/popular/precious?page_size=100&page=1',
  ];

  // Fetch latest weekly series numbers dynamically so weekly must-watch stays fresh forever
  const weeklyNums = await (async (): Promise<number[]> => {
    try {
      const res = await fetch('https://api.bilibili.com/x/web-interface/popular/series/list', {
        headers,
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) return [];
      const json = (await res.json()) as {
        code?: number;
        data?: { list?: Array<{ number?: number }> };
      };
      return (json.data?.list ?? [])
        .map((x) => Number(x.number ?? 0))
        .filter((n) => n > 0)
        .slice(0, 2);
    } catch {
      return [];
    }
  })();

  for (const num of weeklyNums) {
    feedUrls.push(`https://api.bilibili.com/x/web-interface/popular/series/one?number=${num}`);
  }

  const allLists = await Promise.all(feedUrls.map((u) => fetchFeedList(u)));
  const seen = new Set<string>();
  const scoredHits: Array<{ candidate: WatchlistVideoCandidate; keywordMatches: number }> = [];

  for (const list of allLists) {
    for (const v of list) {
      if (!v.bvid || !v.title || seen.has(v.bvid)) continue;
      seen.add(v.bvid);
      const dur = Number(v.duration ?? 0);
      if (dur < minDurationSec || dur > maxDurationSec) continue;
      const views = Number(v.stat?.view ?? 0);
      if (views < minViewCount) continue;
      if (isLikelyMultiPartClip(v.title)) continue;
      if (isLikelyStaticMusicVideo(v.title)) continue;
      if (isBilibiliNonLiveActionNoise(v.title, v.tname ?? '')) continue;
      if (singingOnly && !isVocalSingingTitle(v.title, v.tname ?? '', v.desc ?? '')) continue;

      const haystack = [v.tname, v.title, v.desc, v.rcmd_reason?.content]
        .filter(Boolean)
        .join(' ');

      const keywordMatches = rawKeywords.filter((kw) =>
        haystack.toLowerCase().includes(kw.toLowerCase()),
      ).length;
      const matchesTopic = strictTopicMatch
        ? singingOnly
          ? true // Already strictly verified by isVocalSingingTitle above
          : keywordMatches > 0
        : keywordMatches > 0 || realLifeDefaultRegex.test(haystack);

      if (!matchesTopic) continue;

      scoredHits.push({
        keywordMatches,
        candidate: {
          id: v.bvid,
          cid: typeof v.cid === 'number' ? v.cid : undefined,
          title: v.title,
          url:
            typeof v.cid === 'number' && v.cid > 0
              ? `https://www.bilibili.com/video/${v.bvid}?cid=${v.cid}`
              : `https://www.bilibili.com/video/${v.bvid}`,
          durationSec: dur,
          viewCount: views,
          publishedAt: v.pubdate ? new Date(v.pubdate * 1000).toISOString().slice(0, 10) : undefined,
          category: v.tname,
          platform: 'bilibili',
        },
      });
    }
  }

  return scoredHits
    .sort((a, b) => {
      if (b.keywordMatches !== a.keywordMatches) return b.keywordMatches - a.keywordMatches;
      return (b.candidate.viewCount ?? 0) - (a.candidate.viewCount ?? 0);
    })
    .map((h) => h.candidate);
}

/**
 * Searches YouTube for high-view newest viral Chinese videos (travel, street food,
 * street singing, comedy, daily life) sorted by view count, excluding multi-part split clips!
 */
export async function searchViralChineseVideos(
  query: string,
  limit = 15,
  options?: { freshness?: 'month' | 'year' | 'any'; excludeMultiPart?: boolean },
): Promise<WatchlistVideoCandidate[]> {
  const safeQuery = query.replace(/[\r\n]/g, ' ').trim();
  if (!safeQuery) return [];
  const count = Math.max(1, Math.min(25, limit));
  const freshness = options?.freshness ?? 'year';
  // Official YouTube filter sp= codes:
  //   EgQIBBgB = This Month + Short (<4min), EgQIBRgB = This Year + Short (<4min), EgQQARgB = Short (<4min)
  const spCode =
    freshness === 'month' ? 'EgQIBBgB' : freshness === 'year' ? 'EgQIBRgB' : 'EgQQARgB';
  const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(safeQuery)}&sp=${spCode}`;

  const { stdout } = await execFileAsync(
    resolveYtDlpBinary(),
    [
      '--flat-playlist',
      '--dump-json',
      '--no-warnings',
      '--playlist-end',
      String(count),
      '--',
      searchUrl,
    ],
    {
      shell: false,
      timeout: 45_000,
      maxBuffer: 10 * 1024 * 1024,
    },
  );

  const excludeMultiPart = options?.excludeMultiPart !== false;
  const items: WatchlistVideoCandidate[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed) as {
        id?: string;
        title?: string;
        webpage_url?: string;
        url?: string;
        duration?: number;
        view_count?: number;
      };
      const id = row.id;
      const title = row.title || id || '';
      const url =
        row.webpage_url ||
        (row.url?.startsWith('http')
          ? row.url
          : id
            ? `https://www.youtube.com/watch?v=${id}`
            : '');
      if (!id || !url) continue;
      if (excludeMultiPart && isLikelyMultiPartClip(title)) continue;
      items.push({
        id,
        title,
        url,
        durationSec: typeof row.duration === 'number' ? row.duration : undefined,
        viewCount: typeof row.view_count === 'number' ? row.view_count : 0,
        platform: 'youtube',
      });
    } catch {
      // skip
    }
  }

  return items.sort((a, b) => (b.viewCount ?? 0) - (a.viewCount ?? 0));
}

/**
 * Heuristic filter rejecting static-cover lyrics/audio uploads that perform poorly on Reels/Video feeds.
 */
export function isLikelyStaticMusicVideo(title: string): boolean {
  const t = title.trim();
  return /动态歌词|静态|歌词版|纯音频|完整版音频|audio\s*only|lyrics?\s*video|lyric\s*video|karaoke\s*beat|伴奏版/i.test(
    t,
  );
}

/**
 * Samples 4 tiny 64x36 grayscale frames across the video (15%, 35%, 60%, 80%) and computes
 * pixel-wise mean absolute difference between consecutive frames. Returns true if the video
 * is effectively a static image / album cover with near-zero visual motion.
 */
export async function detectStaticSlideshowVideo(
  videoPath: string,
  durationSec: number,
): Promise<boolean> {
  if (durationSec < 8) return false;
  const timestamps = [0.15, 0.35, 0.6, 0.8].map((r) => Math.max(0.5, durationSec * r));
  const frames: Buffer[] = [];

  for (const ts of timestamps) {
    try {
      const { stdout } = await execFileAsync(
        'ffmpeg',
        [
          '-ss',
          ts.toFixed(2),
          '-i',
          videoPath,
          '-frames:v',
          '1',
          '-vf',
          'scale=64:36,format=gray',
          '-f',
          'rawvideo',
          'pipe:1',
        ],
        {
          shell: false,
          timeout: 15_000,
          encoding: 'buffer' as BufferEncoding,
          maxBuffer: 2 * 1024 * 1024,
        },
      );
      const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
      if (buf.length >= 64 * 36) {
        frames.push(buf.subarray(0, 64 * 36));
      }
    } catch {
      return false;
    }
  }

  if (frames.length < 3) return false;

  let maxPairMad = 0;
  for (let i = 0; i < frames.length - 1; i++) {
    const a = frames[i];
    const b = frames[i + 1];
    let diffSum = 0;
    for (let px = 0; px < a.length; px++) {
      diffSum += Math.abs(a[px] - b[px]);
    }
    const mad = diffSum / a.length;
    if (mad > maxPairMad) maxPairMad = mad;
  }

  // Real camera videos easily exceed MAD 10–60; static album covers / frozen photos stay < 3.0
  return maxPairMad < 3.0;
}
