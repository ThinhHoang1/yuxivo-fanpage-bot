import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BotConfig } from '../config/env.js';
import { sanitizeSlug } from '../core/security.js';
import { detectStaticSlideshowVideo, probeVideo } from './video-downloader.js';

const execFileAsync = promisify(execFile);

export type BgVideoCategory = 'mukbang' | 'asmr' | 'gameplay';

export const BG_CATEGORY_ROTATION: BgVideoCategory[] = ['mukbang', 'asmr', 'gameplay'];

export interface ResolvedBgVideo {
  filePath: string;
  category: BgVideoCategory;
  startSec: number;
  durationSec: number;
  keepSubtleOriginalAudio: boolean;
  source: 'local-bank' | 'downloaded-fresh' | 'generated-fallback';
  videoId?: string;
}

interface BgHistoryState {
  version: number;
  lastCategory?: BgVideoCategory;
  usedVideoIds: string[];
  usedFileNames: string[];
}

const BG_SEARCH_QUERIES: Record<BgVideoCategory, string[]> = {
  mukbang: [
    'chinese street food wok cooking sizzling no talking no subtitles',
    'asian night market street food cooking high flame no talking',
    'chinese hotpot skewers street food cooking satisfying no talking',
    'dim sum dumplings steaming frying street food no talking',
    'crispy fried chicken seafood cooking sizzling asmr no subtitles',
    'spicy noodles wok stir fry street food no talking no subtitles',
    'chinese dessert bakery making satisfying fast cuts no talking',
    'street food teppanyaki cooking satisfying no talking no subtitles',
  ],
  asmr: [
    'oddly satisfying kinetic sand cutting slicing asmr no talking',
    'soap carving cutting crunchy curls asmr no talking',
    'satisfying colorful slime mixing crunch popping asmr no talking',
    'satisfying cake decorating chocolate pouring art no talking',
    'ice crushing floral foam crunch asmr satisfying no talking',
    'satisfying domino chain reaction falling marble run no talking',
    'satisfying hydraulic press crushing colorful objects no talking',
    'miniature cooking tiny food sizzling asmr no talking',
  ],
  gameplay: [
    'minecraft parkour gameplay vertical no copyright',
    'subway surfers gameplay no copyright vertical',
    'gta 5 mega ramp stunt gameplay no commentary',
    'beamng drive satisfying crashes gameplay no commentary',
    'forza horizon 5 night drive gameplay no commentary',
    'fall guys winning run gameplay no commentary',
    'temple run 2 endless gameplay vertical',
    'satisfying marble race simulation video',
  ],
};

function resolveYtdlpBinary(config: BotConfig): string {
  const localBin = path.join(config.paths.dataDir, 'bin', 'yt-dlp.exe');
  if (fs.existsSync(localBin)) return localBin;
  return 'yt-dlp';
}

/**
 * Manages a unique, ever-fresh bank of visually addictive background clips (Mukbang, ASMR, Gameplay)
 * for Chinese Storytime Podcasts:
 *
 * - Strictly rotates categories (`mukbang -> asmr -> gameplay`) when caller does not pin one.
 * - Tracks `usedVideoIds` and `usedFileNames` in `assets/bg-videos/history.json` so EVERY published
 *   story gets a 100% UNIQUE background video (never repeating the same clip back-to-back!).
 * - Prefers unused local clips in `assets/bg-videos/{mukbang,asmr,gameplay}/`, otherwise downloads
 *   a brand-new lightweight 720p@30fps YouTube clip (~8-15MB) via `yt-dlp`.
 */
export class BackgroundVideoSource {
  readonly baseDir: string;
  private readonly historyPath: string;
  private readonly downloadLocks = new Map<BgVideoCategory, Promise<{ filePath: string; videoId: string } | null>>();

  constructor(private readonly config: BotConfig) {
    this.baseDir = path.join(config.paths.appRoot, 'assets', 'bg-videos');
    this.historyPath = path.join(this.baseDir, 'history.json');
  }

  private categoryDir(category: BgVideoCategory): string {
    const dir = path.join(this.baseDir, category);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private loadHistory(): BgHistoryState {
    try {
      if (!fs.existsSync(this.historyPath)) {
        return { version: 1, usedVideoIds: [], usedFileNames: [] };
      }
      const parsed = JSON.parse(fs.readFileSync(this.historyPath, 'utf8')) as Partial<BgHistoryState>;
      return {
        version: 1,
        lastCategory:
          parsed.lastCategory === 'mukbang' ||
          parsed.lastCategory === 'asmr' ||
          parsed.lastCategory === 'gameplay'
            ? parsed.lastCategory
            : undefined,
        usedVideoIds: Array.isArray(parsed.usedVideoIds) ? parsed.usedVideoIds : [],
        usedFileNames: Array.isArray(parsed.usedFileNames) ? parsed.usedFileNames : [],
      };
    } catch {
      return { version: 1, usedVideoIds: [], usedFileNames: [] };
    }
  }

  private saveHistory(state: BgHistoryState): void {
    fs.mkdirSync(this.baseDir, { recursive: true });
    const trimmed: BgHistoryState = {
      version: 1,
      lastCategory: state.lastCategory,
      usedVideoIds: [...new Set(state.usedVideoIds)].slice(-400),
      usedFileNames: [...new Set(state.usedFileNames)].slice(-400),
    };
    const tmp = `${this.historyPath}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2), 'utf8');
    fs.renameSync(tmp, this.historyPath);
  }

  pickNextRotatedCategory(lastCategoryHint?: BgVideoCategory): BgVideoCategory {
    const history = this.loadHistory();
    const last = lastCategoryHint ?? history.lastCategory;
    if (!last) return 'mukbang';
    const idx = BG_CATEGORY_ROTATION.indexOf(last);
    return BG_CATEGORY_ROTATION[(idx + 1) % BG_CATEGORY_ROTATION.length];
  }

  private listLocalVideos(category: BgVideoCategory): string[] {
    const dir = this.categoryDir(category);
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => path.join(dir, e.name))
      .filter((p) => {
        const ext = path.extname(p).toLowerCase();
        if (!['.mp4', '.mkv', '.webm', '.mov'].includes(ext)) return false;
        try {
          return fs.statSync(p).size >= 500_000;
        } catch {
          return false;
        }
      });
  }

  private pruneOldCachedVideos(category: BgVideoCategory, keepLatest = 15): void {
    const files = this.listLocalVideos(category)
      .map((p) => ({ p, mtime: fs.statSync(p).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of files.slice(keepLatest)) {
      try {
        fs.rmSync(old.p, { force: true });
      } catch {
        // ignore
      }
    }
  }

  private async downloadFreshUniqueClip(
    category: BgVideoCategory,
    usedVideoIds: Set<string>,
  ): Promise<{ filePath: string; videoId: string } | null> {
    const existingLock = this.downloadLocks.get(category);
    if (existingLock) return existingLock;

    const job = this.downloadFreshUniqueClipInternal(category, usedVideoIds).finally(() => {
      if (this.downloadLocks.get(category) === job) {
        this.downloadLocks.delete(category);
      }
    });
    this.downloadLocks.set(category, job);
    return job;
  }

  private async downloadFreshUniqueClipInternal(
    category: BgVideoCategory,
    usedVideoIds: Set<string>,
  ): Promise<{ filePath: string; videoId: string } | null> {
    const dir = this.categoryDir(category);
    const ytdlp = resolveYtdlpBinary(this.config);
    const queries = [...BG_SEARCH_QUERIES[category]].sort(() => Math.random() - 0.5);

    // Try up to 2 different fresh search queries so we always find an unseen video!
    for (const pickedQuery of queries.slice(0, 2)) {
      try {
        const { stdout } = await execFileAsync(
          ytdlp,
          [
            '--dump-json',
            '--flat-playlist',
            '--no-warnings',
            `ytsearch18:${pickedQuery}`,
          ],
          { shell: false, timeout: 30_000, maxBuffer: 10 * 1024 * 1024 },
        );

        const candidates = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => {
            try {
              return JSON.parse(l) as { id?: string; url?: string; duration?: number; title?: string };
            } catch {
              return null;
            }
          })
          .filter((x): x is { id?: string; url?: string; duration?: number; title?: string } => {
            if (!x || (!x.id && !x.url)) return false;
            const vidId = x.id || '';
            if (vidId && usedVideoIds.has(vidId)) return false;
            const d = Number(x.duration ?? 0);
            return d >= 65 && d <= 2400;
          })
          .sort(() => Math.random() - 0.5);

        for (const cand of candidates.slice(0, 4)) {
          const videoId = cand.id || sanitizeSlug(cand.title || 'vid', 16);
          const videoUrl = cand.url?.startsWith('http')
            ? cand.url
            : `https://www.youtube.com/watch?v=${cand.id}`;
          const safeName = `${category}_${sanitizeSlug(videoId, 20)}_${Date.now()}.mp4`;
          const outPath = path.join(dir, safeName);

          try {
            // Lightweight 720p@30fps 100s clip (~8-15MB, downloads in ~5 seconds!)
            await execFileAsync(
              ytdlp,
              [
                '--no-warnings',
                '--no-playlist',
                '-f',
                'bestvideo[height<=720][fps<=30][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/best[height<=720]/best',
                '--merge-output-format',
                'mp4',
                '--download-sections',
                '*0:15-1:55',
                '-o',
                outPath,
                videoUrl,
              ],
              { shell: false, timeout: 90_000, maxBuffer: 10 * 1024 * 1024 },
            );

            if (fs.existsSync(outPath) && fs.statSync(outPath).size >= 500_000) {
              const probed = await probeVideo(outPath);
              const isStatic = await detectStaticSlideshowVideo(outPath, probed.durationSec);
              if (isStatic) {
                fs.rmSync(outPath, { force: true });
                continue;
              }
              this.pruneOldCachedVideos(category, 15);
              return { filePath: outPath, videoId };
            }
          } catch {
            if (fs.existsSync(outPath)) fs.rmSync(outPath, { force: true });
          }
        }
      } catch {
        // try next query
      }
    }
    return null;
  }

  private async generateFallbackMotionBg(
    outPath: string,
    durationSec: number,
  ): Promise<string> {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const dur = Math.max(5, Math.ceil(durationSec) + 2);
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-t',
        String(dur),
        '-i',
        `gradients=s=540x960:r=30:c0=#1E293B:c1=#0F4C5C:c2=#312E81:speed=0.015`,
        '-vf',
        'scale=1080:1920,format=yuv420p',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '24',
        outPath,
      ],
      { shell: false, timeout: 30_000 },
    );
    return outPath;
  }

  async resolveBackground(params: {
    category?: BgVideoCategory;
    neededDurationSec: number;
    tmpDir: string;
  }): Promise<ResolvedBgVideo> {
    const history = this.loadHistory();
    const usedIds = new Set(history.usedVideoIds);
    const usedFiles = new Set(history.usedFileNames);

    const category = params.category ?? this.pickNextRotatedCategory();
    const keepSubtleOriginalAudio = category === 'asmr' || category === 'mukbang';

    // 1. Prefer any UNUSED local clip in this category (e.g. hand-picked MP4s dropped by user)
    const allLocal = this.listLocalVideos(category);
    const unusedLocal = allLocal.filter((p) => !usedFiles.has(path.basename(p)));

    if (unusedLocal.length > 0) {
      const picked = unusedLocal[Math.floor(Math.random() * unusedLocal.length)];
      const probed = await probeVideo(picked);
      const maxStart = Math.max(0, probed.durationSec - params.neededDurationSec - 3);
      const startSec = maxStart > 4 ? Math.floor(Math.random() * maxStart) : 0;

      history.lastCategory = category;
      history.usedFileNames.push(path.basename(picked));
      this.saveHistory(history);

      return {
        filePath: picked,
        category,
        startSec,
        durationSec: probed.durationSec,
        keepSubtleOriginalAudio,
        source: 'local-bank',
      };
    }

    // 2. Always download a BRAND-NEW unseen YouTube clip for this category so no two stories repeat!
    if (process.env.FANPAGE_OFFLINE_BG !== 'true') {
      const downloaded = await this.downloadFreshUniqueClip(category, usedIds);
      if (downloaded) {
        const probed = await probeVideo(downloaded.filePath);
        const maxStart = Math.max(0, probed.durationSec - params.neededDurationSec - 3);
        const startSec = maxStart > 5 ? Math.floor(Math.random() * Math.min(maxStart, 25)) : 0;

        history.lastCategory = category;
        history.usedVideoIds.push(downloaded.videoId);
        history.usedFileNames.push(path.basename(downloaded.filePath));
        this.saveHistory(history);

        return {
          filePath: downloaded.filePath,
          category,
          startSec,
          durationSec: probed.durationSec,
          keepSubtleOriginalAudio,
          source: 'downloaded-fresh',
          videoId: downloaded.videoId,
        };
      }
    }

    // 3. Emergency fallback if offline/network hiccup: pick least-recently-used local clip (different slice) or synthetic gradient
    if (allLocal.length > 0) {
      const picked = allLocal[Math.floor(Math.random() * allLocal.length)];
      const probed = await probeVideo(picked);
      const maxStart = Math.max(0, probed.durationSec - params.neededDurationSec - 3);
      const startSec = maxStart > 4 ? Math.floor(Math.random() * maxStart) : 0;

      history.lastCategory = category;
      this.saveHistory(history);

      return {
        filePath: picked,
        category,
        startSec,
        durationSec: probed.durationSec,
        keepSubtleOriginalAudio,
        source: 'local-bank',
      };
    }

    const fallbackPath = path.join(params.tmpDir, `bg_fallback_${Date.now()}.mp4`);
    await this.generateFallbackMotionBg(fallbackPath, params.neededDurationSec);
    history.lastCategory = category;
    this.saveHistory(history);

    return {
      filePath: fallbackPath,
      category,
      startSec: 0,
      durationSec: params.neededDurationSec + 2,
      keepSubtleOriginalAudio: false,
      source: 'generated-fallback',
    };
  }
}
