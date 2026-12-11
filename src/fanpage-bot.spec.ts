import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AntigravityHarnessBridge,
  extractBridgeDirectivesAndCleanReply,
  extractMediaFilesAndCleanReply,
  parseAgyJsonOutput,
} from './agent/antigravity-bridge.js';
import { YuxivoSocialAgent } from './agent/social-agent.js';
import { loadConfig, parseDailySlots, type BotConfig } from './config/env.js';
import { HskRepository } from './content/hsk-repository.js';
import {
  buildAntigravityDirectPrompt,
  runAntigravityJsonPrompt,
} from './core/antigravity-llm.js';
import {
  clearGeminiQuotaCooldowns,
  GEMINI_ACTIVE_FALLBACK_MODELS,
  getOrderedGeminiModels,
  isDailyQuotaExhaustedError,
  isTransientGeminiError,
  markModelQuotaExhausted,
} from './core/gemini-models.js';
import {
  assertSafePublicUrl,
  escapeFfmpegFilterPath,
  escapeHtml,
  extractFirstUrl,
  isAuthorizedTelegramChat,
  sanitizeAssText,
} from './core/security.js';
import { StateStore } from './core/state-store.js';
import { FacebookGraphClient } from './facebook/graph-client.js';
import { buildReelFilterComplex, ReelsStudio } from './media/reels-studio.js';
import { MemeSource } from './media/meme-source.js';
import { VocabMemeReelStudio } from './media/vocab-meme-reel-studio.js';
import { ListeningReelStudio } from './media/listening-reel-studio.js';
import { BackgroundVideoSource } from './media/background-video-source.js';
import { StoryPodcastReelStudio } from './media/story-podcast-reel-studio.js';
import { buildBilingualReelsAss, formatAssTime, wrapSubtitleLine } from './media/subtitle-ass.js';
import {
  checkBinaryAvailable,
  detectStaticSlideshowVideo,
  isBilibiliNonLiveActionNoise,
  isLikelyMultiPartClip,
  isLikelyStaticMusicVideo,
  probeVideo,
} from './media/video-downloader.js';
import {
  normalizeSegments,
  parseSrtContent,
  splitOverlongSegment,
} from './media/video-transcriber.js';
import { FanpageOrchestrator } from './workflows/orchestrator.js';
import {
  addScheduleSlot,
  clearScheduleSlots,
  reloadScheduleFromEnv,
  removeScheduleSlot,
  setAutoPublishMode,
  setScheduleSlots,
} from './workflows/cron-manager.js';
import { computeNextGoldenSlotIso } from './workflows/scheduler.js';
import { MediaPreviewServer } from './channels/approval-channel.js';
import {
  normalizeVietnameseIntent,
  normalizeZaloUpdates,
  stripMarkdownForZalo,
  ZaloApprovalBot,
} from './zalo/zalo-bot.js';

const execFileAsync = promisify(execFile);

describe('Security & Sanitization', () => {
  it('blocks private, loopback, metadata, and non-HTTP URLs (SSRF defense)', () => {
    expect(() => assertSafePublicUrl('http://localhost:4000/api')).toThrow();
    expect(() => assertSafePublicUrl('http://127.0.0.1/admin')).toThrow();
    expect(() => assertSafePublicUrl('http://169.254.169.254/latest/meta-data')).toThrow();
    expect(() => assertSafePublicUrl('http://192.168.1.10/video.mp4')).toThrow();
    expect(() => assertSafePublicUrl('file:///etc/passwd')).toThrow();
    expect(() => assertSafePublicUrl('https://user:pass@example.com/v.mp4')).toThrow();

    const ok = assertSafePublicUrl('https://www.bilibili.com/video/BV1xx411c7mD');
    expect(ok.hostname).toBe('www.bilibili.com');
  });

  it('extracts public URLs embedded inside Douyin/Chinese share text', () => {
    const shareMsg = '7.15 复制打开抖音，看看【学中文】的作品 https://v.douyin.com/iRNBxyz1/ 太好笑了！';
    expect(extractFirstUrl(shareMsg)).toBe('https://v.douyin.com/iRNBxyz1/');
    expect(extractFirstUrl('không có link ở đây')).toBeNull();
  });

  it('sanitizes HTML, ASS override tags, and Windows FFmpeg filter paths', () => {
    expect(escapeHtml('<script>alert("x")</script>')).toBe(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;',
    );
    expect(sanitizeAssText('{\\an8}你好\n世界')).toBe('\\an8你好\\N世界'.replace('\\an8', 'an8'));
    expect(escapeFfmpegFilterPath('D:\\Tieng Trung\\data\\sub.ass')).toBe(
      'D\\:/Tieng Trung/data/sub.ass',
    );
  });

  it('enforces fail-closed Telegram admin allowlist', () => {
    expect(isAuthorizedTelegramChat('12345', new Set())).toBe(false);
    expect(isAuthorizedTelegramChat('12345', new Set(['99999']))).toBe(false);
    expect(isAuthorizedTelegramChat('12345', new Set(['12345']))).toBe(true);
  });
});

describe('Config & HSK Repository', () => {
  it('parses daily golden slot expressions cleanly', () => {
    const slots = parseDailySlots('08:00:manga, 12:30:quiz, 19:30:viral-reel, 20:00:agent, invalid');
    expect(slots).toHaveLength(4);
    expect(slots[0]).toMatchObject({ hour: 8, minute: 0, format: 'manga' });
    expect(slots[2]).toMatchObject({ hour: 19, minute: 30, format: 'viral-reel' });
    expect(slots[3]).toMatchObject({ hour: 20, minute: 0, format: 'agent' });
  });

  it('loads real HSK 1-6 Vietnamese vocabulary and grammar from repo content/', () => {
    const cfg = loadConfig({ GEMINI_API_KEY: '' });
    const repo = new HskRepository(cfg.paths.contentDir);
    const stats = repo.getStats();
    expect(stats.totalVocab).toBeGreaterThanOrEqual(1500);
    expect(stats.totalGrammar).toBeGreaterThanOrEqual(10);

    const first = repo.pickFreshVocab({ hskLevel: 1, count: 2 });
    expect(first).toHaveLength(2);
    const second = repo.pickFreshVocab({
      hskLevel: 1,
      count: 2,
      excludeKeys: new Set(first.map((w) => w.key)),
    });
    expect(second.every((w) => !first.some((f) => f.key === w.key))).toBe(true);
  });
});

describe('ASS Bilingual Reels Subtitles', () => {
  it('formats ASS timestamps and generates 3-tier Hanzi + Pinyin + Vietnamese events', () => {
    expect(formatAssTime(65.5)).toBe('0:01:05.50');
    expect(wrapSubtitleLine('Câu tiếng Việt hơi dài một chút để kiểm tra ngắt dòng đẹp', 24)).toContain('\n');

    const ass = buildBilingualReelsAss({
      durationSec: 12,
      hookTitleVi: 'Nghe người Trung nói câu này!',
      brandLabel: 'Yuxivo • @YuxivoMandarin',
      segments: [
        {
          startSec: 0.5,
          endSec: 4.2,
          zh: '这杯奶茶少糖去冰。',
          pinyin: 'Zhè bēi nǎichá shǎo táng qù bīng.',
          vi: 'Ly trà sữa này ít đường không đá nhé.',
        },
      ],
    });
    expect(ass).toContain('Style: SubZh,');
    expect(ass).toContain('Style: SubPinyin,');
    expect(ass).toContain('Style: SubVi,');
    expect(ass).toContain('这杯奶茶少糖去冰。');
    expect(ass).toContain('Ly trà sữa này ít đường không đá nhé.');
  });

  it('auto-splits overlong multi-clause LLM subtitle blocks into quick 1-phrase readable frames', () => {
    const wallOfText = {
      startSec: 20.0,
      endSec: 26.4,
      zh: '斑驳的玻璃柜台高大的老式货架富有年代感的招牌画，一下子仿佛回到了上个世纪的七八十年代。',
      pinyin:
        'bānbó de bōli guìtái gāodà de lǎoshì huòjià fùyǒu niándàigǎn de zhāopái huà, yíxiàzi fǎngfú huídào le shàng ge shìjì de qī bā shí niándài.',
      vi: 'Tủ kính loang lổ, kệ hàng cao vút cùng biển hiệu nhuốm màu thời gian, bỗng chốc đưa ta quay ngược về thập niên 70, 80 của thế kỷ trước.',
    };
    const split = splitOverlongSegment(wallOfText);
    expect(split.length).toBeGreaterThanOrEqual(3);
    for (const s of split) {
      expect(Array.from(s.zh).length).toBeLessThanOrEqual(16);
      expect(s.vi.length).toBeLessThanOrEqual(62);
      expect(s.endSec).toBeGreaterThan(s.startSec);
    }
    const normalized = normalizeSegments([wallOfText], 30);
    expect(normalized[0].startSec).toBe(20);
    expect(normalized[normalized.length - 1].endSec).toBe(26.4);

    // preserveOriginalCues MUST keep normal 1-sentence on-screen cues intact & merge chunk-boundary duplicates!
    const preserved = normalizeSegments(
      [
        {
          startSec: 23.4,
          endSec: 25.8,
          zh: '可此子竟强行压制突破之机',
          pinyin: 'kě cǐ zǐ jìng qiáng xíng yā zhì tū pò zhī jī',
          vi: 'Nào ngờ tiểu tử này lại cưỡng ép áp chế thời cơ đột phá!',
        },
        {
          startSec: 25.8,
          endSec: 26.6,
          zh: '可此子竟强行压制突破之机',
          pinyin: 'kě cǐ zǐ jìng qiáng xíng yā zhì tū pò zhī jī',
          vi: 'Nào ngờ tiểu tử này lại cưỡng ép áp chế thời cơ đột phá!',
        },
      ],
      30,
      { preserveOriginalCues: true },
    );
    expect(preserved).toHaveLength(1);
    expect(preserved[0]).toMatchObject({
      startSec: 23.4,
      endSec: 26.6,
      zh: '可此子竟强行压制突破之机',
    });

    expect(isLikelyMultiPartClip('Du lịch Trùng Khánh pt1')).toBe(true);
    expect(isLikelyMultiPartClip('探店北京老字号（上集）')).toBe(true);
    expect(isLikelyMultiPartClip('Khám phá cửa hàng mậu dịch 68 năm tuổi')).toBe(false);

    const parsedCues = parseSrtContent(`0
00:00:21,660 --> 00:00:23,300
高大的老式货架

1
00:00:23,300 --> 00:00:25,660
富有年代感的招牌画`);
    expect(parsedCues).toHaveLength(2);
    expect(parsedCues[0]).toMatchObject({
      id: 0,
      startSec: 21.66,
      endSec: 23.3,
      text: '高大的老式货架',
    });
  });

  it('computes the next golden posting slot in Vietnam timezone (UTC+7)', () => {
    // 07:00 VN = 00:00 UTC -> next golden slot should be 08:00 VN = 01:00 UTC
    const morningUtc = new Date('2026-12-10T00:00:00.000Z');
    const nextIso = computeNextGoldenSlotIso(
      [
        { hour: 8, minute: 0 },
        { hour: 12, minute: 0 },
        { hour: 19, minute: 30 },
      ],
      morningUtc,
      7,
    );
    expect(nextIso).toBe('2026-12-10T01:00:00.000Z');
  });

  it('manages live cronjob slots & auto-publish mode in .env with Vietnamese shorthand', () => {
    const cronTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yuxivo-cron-test-'));
    try {
      const cfg = loadConfig({ GEMINI_API_KEY: '', FANPAGE_DATA_DIR: cronTmp });
      cfg.paths.repoRoot = cronTmp;

      const setRes = setScheduleSlots(cfg, '08:00:manga, 20h30 video');
      expect(setRes.slots.map((s) => s.raw)).toEqual(['08:00:manga', '20:30:viral-reel']);

      const addRes = addScheduleSlot(cfg, '12:15:quiz');
      expect(addRes.slots.map((s) => s.raw)).toEqual([
        '08:00:manga',
        '12:15:quiz',
        '20:30:viral-reel',
      ]);

      const rmRes = removeScheduleSlot(cfg, '12:15');
      expect(rmRes.removed).toBe(1);
      expect(rmRes.slots.map((s) => s.raw)).toEqual(['08:00:manga', '20:30:viral-reel']);

      setAutoPublishMode(cfg, true);

      // Verify a fresh config hot-reloads exact slots & auto-publish flag from .env
      const reloadedCfg = loadConfig({ GEMINI_API_KEY: '', FANPAGE_DATA_DIR: cronTmp });
      reloadedCfg.paths.repoRoot = cronTmp;
      reloadScheduleFromEnv(reloadedCfg);
      expect(reloadedCfg.scheduler.dailySlots.map((s) => s.raw)).toEqual([
        '08:00:manga',
        '20:30:viral-reel',
      ]);
      expect(reloadedCfg.scheduler.autoPublishScheduled).toBe(true);

      clearScheduleSlots(cfg);
      expect(cfg.scheduler.dailySlots).toHaveLength(0);
    } finally {
      fs.rmSync(cronTmp, { recursive: true, force: true });
    }
  });
});

describe('StateStore & Meta Graph API Client', () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuxivo-fp-test-'));
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists drafts and manga episode counter atomically', async () => {
    const file = path.join(tmpDir, 'state.json');
    const store = new StateStore(file);
    expect(await store.nextMangaEpisodeNumber()).toBe(1);
    expect(await store.nextMangaEpisodeNumber()).toBe(2);

    const draft = await store.createDraft({
      format: 'manga',
      mediaType: 'photo',
      title: 'Test Episode',
      caption: 'Caption test',
      mediaPaths: [],
      status: 'pending_approval',
    });

    const reloaded = new StateStore(file);
    expect(reloaded.getDraft(draft.id)?.title).toBe('Test Episode');
    expect(reloaded.getSnapshot().mangaEpisodeCounter).toBe(2);

    // Verify 3-layer anti-duplicate lock blocks re-publishing an already published draft or same sourceUrl
    const lockCfg = loadConfig({ GEMINI_API_KEY: '', FANPAGE_DATA_DIR: tmpDir });
    const lockOrch = new FanpageOrchestrator(lockCfg);
    const pubDraft = await lockOrch.store.createDraft({
      format: 'chinese-reel',
      mediaType: 'reel',
      title: 'Already Published Reel',
      caption: 'Caption',
      mediaPaths: [path.join(tmpDir, 'same-video.mp4')],
      sourceUrl: 'https://www.youtube.com/watch?v=dupTest123',
      status: 'published',
      facebookPostId: 'fb_existing_1',
      facebookPermalink: 'https://www.facebook.com/reel/fb_existing_1',
    });
    await expect(lockOrch.publishDraft(pubDraft.id)).rejects.toThrow(/chặn đăng trùng/);

    const dupUrlDraft = await lockOrch.store.createDraft({
      format: 'chinese-reel',
      mediaType: 'reel',
      title: 'Duplicate URL Draft',
      caption: 'Caption 2',
      mediaPaths: [path.join(tmpDir, 'other-file.mp4')],
      sourceUrl: 'https://www.youtube.com/watch?v=dupTest123',
      status: 'pending_approval',
    });
    await expect(lockOrch.publishDraft(dupUrlDraft.id)).rejects.toThrow(/chặn đăng trùng/);
    await lockOrch.close();
  });

  it('executes the 3-step Facebook Reels publishing protocol and photo uploads cleanly', async () => {
    const dummyMp4 = path.join(tmpDir, 'sample.mp4');
    const dummyPng = path.join(tmpDir, 'sample.png');
    fs.writeFileSync(dummyMp4, Buffer.from('000000206674797069736f6d', 'hex'));
    fs.writeFileSync(dummyPng, Buffer.from('89504e470d0a1a0a', 'hex'));

    const calls: Array<{ url: string; method?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({ url, method: init?.method });

      if (url.includes('/photos')) {
        return new Response(JSON.stringify({ id: 'photo_1', post_id: 'page_photo_1' }), { status: 200 });
      }
      if (url.includes('rupload.facebook.com')) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url.includes('/video_reels')) {
        const bodyStr = String(init?.body ?? '');
        if (bodyStr.includes('upload_phase=start')) {
          return new Response(
            JSON.stringify({
              video_id: 'reel_999',
              upload_url: 'https://rupload.facebook.com/video-upload/v22.0/reel_999',
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ success: true, post_id: 'reel_999' }), { status: 200 });
      }
      if (url.includes('/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'long_lived_user_tok' }), { status: 200 });
      }
      if (url.includes('/me/accounts')) {
        return new Response(
          JSON.stringify({
            data: [{ id: '123456', name: 'Yuxivo Official', access_token: 'never_expiring_page_tok', tasks: ['CREATE_CONTENT'] }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
    };

    const cfg = loadConfig({
      FB_PAGE_ID: '123456',
      FB_PAGE_ACCESS_TOKEN: 'EAA_test_token_12345678901234567890',
      FANPAGE_DATA_DIR: tmpDir,
    });
    const client = new FacebookGraphClient(cfg, mockFetch);

    const photoRes = await client.publishPhoto(dummyPng, 'Xin chào Yuxivo!');
    expect(photoRes.postId).toBe('page_photo_1');

    const reelRes = await client.publishReel(dummyMp4, 'Reels học tiếng Trung 🐼');
    expect(reelRes.postId).toBe('reel_999');
    expect(reelRes.publishChannel).toBe('reel');
    expect(reelRes.permalink).toBe('https://www.facebook.com/reel/reel_999');
    expect(calls.some((c) => c.url.includes('rupload.facebook.com'))).toBe(true);

    // Verify >90s Page Video publishing route (graph-video.facebook.com/{pageId}/videos)
    const videoMockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('graph-video.facebook.com') && url.includes('/videos')) {
        return new Response(JSON.stringify({ id: 'vid_154s_ok' }), { status: 200 });
      }
      if (url.includes('fields=status')) {
        return new Response(
          JSON.stringify({
            id: 'vid_154s_ok',
            permalink_url: '/123456/videos/vid_154s_ok/',
            status: { video_status: 'ready', publishing_phase: { status: 'complete' } },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
    };
    const videoClient = new FacebookGraphClient(cfg, videoMockFetch);
    const longRes = await videoClient.publishVideo(dummyMp4, 'Full 154s clip', 'Giả vờ gà mờ');
    expect(longRes.postId).toBe('vid_154s_ok');
    expect(longRes.publishChannel).toBe('video');
    expect(longRes.verifiedStatus).toBe('ready');
    expect(longRes.permalink).toBe('https://www.facebook.com/123456/videos/vid_154s_ok/');

    // Verify silent Meta processing rejection throws cleanly instead of faking success
    const failStatusClient = new FacebookGraphClient(cfg, async () =>
      new Response(
        JSON.stringify({
          id: 'bad_reel',
          status: {
            video_status: 'error',
            processing_phase: { status: 'error', errors: [{ message: 'Video exceeds 90s Reels limit' }] },
          },
        }),
        { status: 200 },
      ),
    );
    await expect(
      failStatusClient.verifyVideoPublished('bad_reel', { maxWaitMs: 1000, pollIntervalMs: 10 }),
    ).rejects.toThrow(/90s Reels limit/);

    const exchanged = await client.exchangeShortLivedUserToken({
      appId: 'app1',
      appSecret: 'sec1',
      shortLivedUserToken: 'short_tok',
    });
    expect(exchanged.pages[0].accessToken).toBe('never_expiring_page_tok');
  });
});

describe('End-to-End Local Rendering (Yuxivo Manga PNG + FFmpeg 9:16 Bilingual Reel)', () => {
  let tmpDir: string;
  let cfg: BotConfig;
  let orchestrator: FanpageOrchestrator;

  beforeAll(() => {
    process.env.FANPAGE_DISABLE_FREE_IMAGE_FALLBACK = 'true';
    process.env.FANPAGE_DISABLE_PUBLIC_UPLOAD = 'true';
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuxivo-e2e-'));
    cfg = loadConfig({
      GEMINI_API_KEY: '', // Deterministic offline test — zero external API calls
      FANPAGE_DATA_DIR: tmpDir,
    });
    orchestrator = new FanpageOrchestrator(cfg);
  });

  afterAll(async () => {
    await orchestrator.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runs Yuxivo Social AI Agent to generate a real 1080x1350 Yuxivo Manga 4-panel PNG', async () => {
    const agent = new YuxivoSocialAgent(cfg, orchestrator);
    const result = await agent.run('Hãy tạo 1 tập manga xoay quanh linh vật Yuxivo đi gọi trà sữa');

    expect(result.createdDrafts).toHaveLength(1);
    const draft = result.createdDrafts[0];
    expect(draft.format).toBe('manga');
    expect(draft.status).toBe('pending_approval');
    expect(draft.mediaPaths).toHaveLength(1);
    expect(fs.existsSync(draft.mediaPaths[0])).toBe(true);
    const stat = fs.statSync(draft.mediaPaths[0]);
    expect(stat.size).toBeGreaterThan(30_000);
  });

  it('renders a real 1080x1920 9:16 bilingual-subtitled Reel from a landscape clip via FFmpeg', async () => {
    const hasFfmpeg = await checkBinaryAvailable('ffmpeg');
    if (!hasFfmpeg) return;

    const sampleInput = path.join(tmpDir, 'landscape-src.mp4');
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=2:size=1280x720:rate=30',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=2',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        sampleInput,
      ],
      { shell: false, timeout: 30_000 },
    );

    const outReel = path.join(tmpDir, 'edited-reel.mp4');
    const studio = new ReelsStudio(cfg);
    const edited = await studio.editChineseVideoToReel({
      inputVideoPath: sampleInput,
      outputVideoPath: outReel,
      hookTitleVi: 'Luyện nghe tiếng Trung 3 giây cùng Yuxivo',
      segments: [
        {
          startSec: 0.1,
          endSec: 1.9,
          zh: '你好，很高兴认识你！',
          pinyin: 'Nǐ hǎo, hěn gāoxìng rènshi nǐ!',
          vi: 'Xin chào, rất vui được làm quen với bạn!',
        },
      ],
      tmpDir,
    });

    expect(edited.layoutMode).toBe('landscape-blur-bg');
    expect(fs.existsSync(outReel)).toBe(true);
    const probed = await probeVideo(outReel);
    expect(probed.width).toBe(1080);
    expect(probed.height).toBe(1920);
    expect(probed.hasAudio).toBe(true);

    // Verify watermark crop filter & static-slideshow detector
    const filterInfo = buildReelFilterComplex({ isLandscape: true, assPath: edited.assPath });
    expect(filterInfo.filterComplex).toContain('crop=iw*0.93:ih*0.93:iw*0.035:ih*0.07');
    expect(isLikelyStaticMusicVideo('传奇 - 王菲 动态歌词 Lyrics Video')).toBe(true);
    expect(isLikelyStaticMusicVideo('街头唱歌 路人合唱 惊艳全场')).toBe(false);

    const staticMp4 = path.join(tmpDir, 'static-cover.mp4');
    await execFileAsync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=9:r=10', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', staticMp4],
      { shell: false, timeout: 20_000 },
    );
    expect(await detectStaticSlideshowVideo(staticMp4, 9)).toBe(true);
  });
});

describe('Zalo Bot Platform Approval Channel', () => {
  let tmpDir: string;

  beforeAll(() => {
    process.env.FANPAGE_DISABLE_FREE_IMAGE_FALLBACK = 'true';
    process.env.FANPAGE_DISABLE_PUBLIC_UPLOAD = 'true';
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuxivo-zalo-test-'));
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('normalizes official Zalo Bot Platform getUpdates JSON payloads and skips bot echo', () => {
    const msgs = normalizeZaloUpdates([
      {
        event_name: 'message.text.received',
        message: {
          message_id: 'm1',
          date: 1750316131602,
          message_type: 'CHAT_TEXT',
          text: '/manga trà sữa',
        },
        sender: { id: 'user_abc', is_bot: false, display_name: 'Hoang' },
        chat: { id: 'chat_xyz', type: 'private' },
      },
      {
        event_name: 'message.text.received',
        message: { message_id: 'm2', text: 'echo' },
        sender: { id: 'bot_1', is_bot: true },
        chat: { id: 'chat_xyz', type: 'private' },
      },
    ]);

    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({
      messageId: 'm1',
      chatId: 'chat_xyz',
      senderId: 'user_abc',
      text: '/manga trà sữa',
    });

    const cleaned = stripMarkdownForZalo(
      '### Tiêu đề **đậm** và *nghiêng*\n- Chạy `pnpm fanpage:bot`\n- Xem [hướng dẫn](https://yuxivo.app)\n---',
    );
    expect(cleaned).not.toContain('**');
    expect(cleaned).not.toContain('###');
    expect(cleaned).not.toContain('`');
    expect(cleaned).toContain('• Chạy pnpm fanpage:bot');
    expect(cleaned).toContain('• Xem hướng dẫn (https://yuxivo.app)');
  });

  it('sends inline photo + caption preview, guards admin allowlist, and handles 1-word approval edits', async () => {
    const cfg = loadConfig({
      GEMINI_API_KEY: '',
      FANPAGE_AGENT_BACKEND: 'gemini',
      ZALO_BOT_TOKEN: '123456:zalo_test_token_abcdef',
      ZALO_ADMIN_CHAT_IDS: 'zalo_admin_1',
      FANPAGE_MEDIA_PUBLIC_BASE_URL: 'https://preview.yuxivo.test',
      FANPAGE_DATA_DIR: tmpDir,
    });
    const orch = new FanpageOrchestrator(cfg);
    const agent = new YuxivoSocialAgent(cfg, orch);
    const preview = new MediaPreviewServer(cfg, orch.store);

    // Path traversal guard check
    expect(preview.getRelativeMediaPath(path.join(tmpDir, 'outside.png'))).toBeNull();

    const mangaFile = path.join(cfg.paths.outputDir, 'ep1', 'manga.png');
    fs.mkdirSync(path.dirname(mangaFile), { recursive: true });
    fs.writeFileSync(mangaFile, Buffer.from('89504e470d0a1a0a', 'hex'));

    const draft = await orch.store.createDraft({
      format: 'manga',
      mediaType: 'photo',
      title: 'Tập #01: Yuxivo gọi trà sữa',
      caption: 'Caption ban đầu',
      mediaPaths: [mangaFile],
      status: 'pending_approval',
    });

    const sentCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentCalls.push({ url, body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 'zmsg_1' } }), {
        status: 200,
      });
    };

    const bot = new ZaloApprovalBot(cfg, orch, agent, preview, mockFetch);

    // 1. Unauthorized user receives Chat ID setup hint
    await bot.handleMessage({
      messageId: 'unauth_1',
      chatId: 'stranger_99',
      senderId: 'stranger_99',
      senderName: 'Stranger',
      eventName: 'message.text.received',
      text: '/start',
      isVideoAttachment: false,
    });
    expect(String(sentCalls[0].body.text)).toContain('ZALO_ADMIN_CHAT_IDS="stranger_99"');

    // 2. Sending draft preview invokes sendPhoto with public URL + sendMessage with shortcuts
    await bot.sendDraftForApproval(draft);
    const photoCall = sentCalls.find((c) => c.url.endsWith('/sendPhoto'));
    expect(photoCall?.body.photo).toBe('https://preview.yuxivo.test/media/ep1/manga.png');

    // 3. Admin edits caption with 1-word shortcut `sua ...`
    await bot.handleMessage({
      messageId: 'adm_1',
      chatId: 'zalo_admin_1',
      senderId: 'zalo_admin_1',
      senderName: 'Admin',
      eventName: 'message.text.received',
      text: 'sua Caption mới cực chất cho Yuxivo!',
      isVideoAttachment: false,
    });
    expect(orch.store.getDraft(draft.id)?.caption).toBe('Caption mới cực chất cho Yuxivo!');

    // 4. Admin skips draft with `bo`
    await bot.handleMessage({
      messageId: 'adm_2',
      chatId: 'zalo_admin_1',
      senderId: 'zalo_admin_1',
      senderName: 'Admin',
      eventName: 'message.text.received',
      text: 'bo',
      isVideoAttachment: false,
    });
    expect(orch.store.getDraft(draft.id)?.status).toBe('rejected');

    // 5. Broadcast text reaches configured admin chat(s) without raw markdown
    await bot.broadcastText('🚀 **Tự đăng thành công** trên Fanpage!');
    const broadcastCall = sentCalls[sentCalls.length - 1];
    expect(broadcastCall?.body.chat_id).toBe('zalo_admin_1');
    expect(String(broadcastCall?.body.text)).toBe('🚀 Tự đăng thành công trên Fanpage!');

    // 6. Natural message without slash routes directly into Yuxivo AI Agent
    await bot.handleMessage({
      messageId: 'adm_3',
      chatId: 'zalo_admin_1',
      senderId: 'zalo_admin_1',
      senderName: 'Admin',
      eventName: 'message.text.received',
      text: 'vẽ cho tao 1 tập manga Yuxivo đi ăn lẩu',
      isVideoAttachment: false,
    });
    expect(orch.store.listDrafts().some((d) => d.format === 'manga' && d.id !== draft.id)).toBe(true);

    await orch.close();
  });

  it('bridges Zalo messages directly into Antigravity CLI (--conversation persistence + inline sendPhoto)', async () => {
    const agyJson = parseAgyJsonOutput(
      'I1209 log line\n{"conversation_id":"conv_abc_123","status":"SUCCESS","response":"Xong rồi bro!"}',
    );
    expect(agyJson.conversation_id).toBe('conv_abc_123');

    const cfg = loadConfig({
      GEMINI_API_KEY: '',
      FANPAGE_AGENT_BACKEND: 'antigravity',
      ZALO_BOT_TOKEN: '123456:zalo_test_token_abcdef',
      ZALO_ADMIN_CHAT_IDS: 'zalo_admin_1',
      FANPAGE_MEDIA_PUBLIC_BASE_URL: 'https://preview.yuxivo.test',
      FANPAGE_DATA_DIR: tmpDir,
    });
    const orch = new FanpageOrchestrator(cfg);
    const agent = new YuxivoSocialAgent(cfg, orch);
    const preview = new MediaPreviewServer(cfg, orch.store);

    const artPath = path.join(cfg.paths.outputDir, 'agy-manga.png');
    fs.mkdirSync(path.dirname(artPath), { recursive: true });
    fs.writeFileSync(artPath, Buffer.from('89504e470d0a1a0a', 'hex'));

    const extracted = extractMediaFilesAndCleanReply(
      `Vẽ xong tập Manga Yuxivo rồi nha!\n[[MEDIA: ${artPath}]]`,
      cfg.paths.repoRoot,
    );
    expect(extracted.mediaFiles).toContain(path.resolve(artPath));
    expect(extracted.cleanReply).toBe('Vẽ xong tập Manga Yuxivo rồi nha!');

    const invokedArgs: string[][] = [];
    const bridge = new AntigravityHarnessBridge(cfg, orch.store, async (_cli, args) => {
      invokedArgs.push(args);
      return {
        stdout: JSON.stringify({
          conversation_id: 'conv_zalo_999',
          status: 'SUCCESS',
          response: `Ok bro, mình vẽ xong Manga Yuxivo rồi!\n[[MEDIA: ${artPath}]]`,
          duration_seconds: 3.1,
        }),
        stderr: '',
      };
    });

    const sentCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentCalls.push({ url, body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 'zm_agy' } }), {
        status: 200,
      });
    };

    const bot = new ZaloApprovalBot(cfg, orch, agent, preview, mockFetch, bridge);

    // Turn 1: creates persistent Antigravity conversation & sends photo inline via sendPhoto
    await bot.handleMessage({
      messageId: 'agy_1',
      chatId: 'zalo_admin_1',
      senderId: 'zalo_admin_1',
      senderName: 'Admin',
      eventName: 'message.text.received',
      text: 'ê vẽ manga Yuxivo đi ăn lẩu đi bro',
      isVideoAttachment: false,
    });
    expect(orch.store.getAntigravityConversationId('zalo_admin_1')).toBe('conv_zalo_999');
    expect(sentCalls.some((c) => c.url.endsWith('/sendPhoto'))).toBe(true);
    const msgCall = sentCalls.find((c) => c.url.endsWith('/sendMessage'));
    expect(String(msgCall?.body.text)).toContain('mình vẽ xong Manga Yuxivo rồi');
    expect(String(msgCall?.body.text)).not.toContain('[[MEDIA:');

    // Turn 2: automatically resumes the exact same Antigravity conversation_id!
    await bot.handleMessage({
      messageId: 'agy_2',
      chatId: 'zalo_admin_1',
      senderId: 'zalo_admin_1',
      senderName: 'Admin',
      eventName: 'message.text.received',
      text: 'sửa lại khung 3 hài hơn chút nhé',
      isVideoAttachment: false,
    });
    expect(invokedArgs[1]).toContain('--conversation');
    expect(invokedArgs[1]).toContain('conv_zalo_999');

    // Verify natural Vietnamese intent normalization & bridge directives extraction
    expect(normalizeVietnameseIntent('Đăng đi!')).toBe('dang di');
    expect(normalizeVietnameseIntent('Hôm nay mấy giờ đăng?')).toBe('hom nay may gio dang');
    const parsedDir = extractBridgeDirectivesAndCleanReply(
      `Đã tạo xong Mini Quiz!\n[[MEDIA: ${artPath}]]\n[[DRAFT_TITLE: Mini Quiz HSK 2]]\n[[DRAFT_CAPTION: Đố bạn 马上 nghĩa là gì?]]\n[[PUBLISH: latest]]\n[[CRON: auto on]]`,
      cfg.paths.repoRoot,
    );
    expect(parsedDir.cleanReply).toBe('Đã tạo xong Mini Quiz!');
    expect(parsedDir.draftMeta.title).toBe('Mini Quiz HSK 2');
    expect(parsedDir.draftMeta.caption).toBe('Đố bạn 马上 nghĩa là gì?');
    expect(parsedDir.directives).toEqual([
      { type: 'publish', target: 'latest' },
      { type: 'cron', command: 'auto on' },
    ]);

    // Natural "Đăng đi" executes in-process directly without hitting Antigravity CLI!
    const agyCallsBefore = invokedArgs.length;
    await bot.handleMessage({
      messageId: 'agy_3_pub',
      chatId: 'zalo_admin_1',
      senderId: 'zalo_admin_1',
      senderName: 'Admin',
      eventName: 'message.text.received',
      text: 'Đăng đi',
      isVideoAttachment: false,
    });
    expect(invokedArgs.length).toBe(agyCallsBefore);

    // Casual sentence starting with "Ok ..." MUST NEVER trigger direct publish!
    await bot.handleMessage({
      messageId: 'agy_4_casual_ok',
      chatId: 'zalo_admin_1',
      senderId: 'zalo_admin_1',
      senderName: 'Admin',
      eventName: 'message.text.received',
      text: 'Ok lát còn lịch đăng gì nữa k',
      isVideoAttachment: false,
    });
    expect(invokedArgs.length).toBe(agyCallsBefore + 1);

    const parsedDel = extractBridgeDirectivesAndCleanReply(
      'Đã xoá bài!\n[[DELETE_FB: 1580204405168393_122096480703581128]]\n[[RUN_MANGA: 吃醋 ghen tuông]]',
      cfg.paths.repoRoot,
    );
    expect(parsedDel.directives).toEqual([
      { type: 'delete_fb', target: '1580204405168393_122096480703581128' },
      { type: 'run_manga', topic: '吃醋 ghen tuông' },
    ]);

    // Natural rejection complaint MUST reject the pending draft directly & NEVER spawn a random vocab-reel!
    const badReelDraft = await orch.store.createDraft({
      format: 'chinese-reel',
      mediaType: 'reel',
      title: 'Clip test cần dẹp bỏ',
      caption: 'test',
      mediaPaths: [],
      status: 'pending_approval',
    });
    const draftsCountBefore = orch.store.listDrafts().length;
    const agyCallsBeforeReject = invokedArgs.length;
    await bot.handleMessage({
      messageId: 'agy_5_reject_complaint',
      chatId: 'zalo_admin_1',
      senderId: 'zalo_admin_1',
      senderName: 'Admin',
      eventName: 'message.text.received',
      text: 'dẹp video này đi, edit che hết video rồi',
      isVideoAttachment: false,
    });
    expect(invokedArgs.length).toBe(agyCallsBeforeReject);
    expect(orch.store.getDraft(badReelDraft.id)?.status).toBe('rejected');
    expect(orch.store.listDrafts().length).toBe(draftsCountBefore);

    // Offline fallback MUST NEVER generate junk drafts on complaints/casual chat
    const offlineComplaint = await agent.run('dẹp video này đi, edit chán quá');
    expect(offlineComplaint.createdDrafts).toHaveLength(0);

    // Vertical ASS layout uses unobstructed compact lower-third dark-glass pill (y=1574)
    const verticalAss = buildBilingualReelsAss({
      durationSec: 20,
      frameLayout: 'vertical-framed',
      segments: [{ startSec: 1, endSec: 3, zh: '吃醋', pinyin: 'chī cù', vi: 'Ghen tuông' }],
    });
    expect(verticalAss).toContain('\\pos(540,1574)');
    expect(verticalAss).toContain('SubCardBg');

    await orch.close();
  });

  it('fast-skips daily-quota-exhausted Gemini models & filters Bilibili non-live-action noise', () => {
    clearGeminiQuotaCooldowns();
    const rpdErr =
      '{"error":{"code":429,"message":"You exceeded your current quota... metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: gemini-3.8-flash, description: Generate content requests per day limit exceeded on Free Tier. Please retry in 17h45m4s."}}';
    expect(isDailyQuotaExhaustedError(rpdErr)).toBe(true);
    expect(isTransientGeminiError(rpdErr)).toBe(false);
    expect(isTransientGeminiError('503 UNAVAILABLE overloaded')).toBe(true);

    const now = 1_700_000_000_000;
    markModelQuotaExhausted('gemini-3.8-flash', 60_000, now);
    markModelQuotaExhausted('gemini-4-hydrogen', 60_000, now);
    markModelQuotaExhausted('gemini-3.7-flash', 60_000, now);

    const ordered = getOrderedGeminiModels('gemini-3.8-flash', now + 5_000);
    expect(ordered[0]).toBe('gemini-3.6-flash');
    expect(ordered).not.toContain('gemini-3.8-flash');
    expect(ordered).toContain('gemini-2.5-flash');
    expect(GEMINI_ACTIVE_FALLBACK_MODELS.length).toBeGreaterThanOrEqual(8);

    // After cooldown expires, primary model returns to position 0
    const afterReset = getOrderedGeminiModels('gemini-3.8-flash', now + 61_000);
    expect(afterReset[0]).toBe('gemini-3.8-flash');
    clearGeminiQuotaCooldowns();

    expect(isBilibiliNonLiveActionNoise('【扎啤小镇】我的世界以村民的视角看玩家', '日常')).toBe(
      true,
    );
    expect(isBilibiliNonLiveActionNoise('香菇滑鸡焖饭！巨好吃，滑嫩q弹', '美食制作')).toBe(false);
    expect(isBilibiliNonLiveActionNoise('街头合唱《传奇》路人开口跪', '音乐现场')).toBe(false);
  });

  it('runs Antigravity CLI direct JSON/multimodal prompts via stdin with model fallback (0 API key)', async () => {
    const cfg = loadConfig({ GEMINI_API_KEY: '', FANPAGE_AGENT_BACKEND: 'antigravity' });
    const sampleImg = path.join(cfg.paths.repoRoot, 'assets', 'comic-style-ref.jpg');
    const built = buildAntigravityDirectPrompt({
      prompt: 'Return JSON',
      systemInstruction: 'Strict Chinese-Vietnamese editor',
      mediaFiles: [sampleImg],
    });
    expect(built).toContain('read_file');
    expect(built).toContain(path.resolve(sampleImg));
    expect(built).toContain('Strict Chinese-Vietnamese editor');

    const triedModels: string[] = [];
    const reply = await runAntigravityJsonPrompt(
      {
        config: cfg,
        prompt: 'Return JSON',
        mediaFiles: [sampleImg],
        timeoutSec: 45,
      },
      async (_cli, args, stdinText) => {
        const mIdx = args.indexOf('--model');
        const model = mIdx >= 0 ? args[mIdx + 1] : '';
        triedModels.push(model);
        expect(stdinText).toContain('read_file');
        if (triedModels.length === 1) {
          throw new Error('simulated transient hiccup');
        }
        return {
          stdout: JSON.stringify({
            status: 'SUCCESS',
            response: '{"ok":true,"source":"antigravity-direct"}',
          }),
          stderr: '',
        };
      },
    );
    expect(triedModels).toEqual(['gemini-4-neon-medium', 'gemini-4-neon-low']);
    expect(JSON.parse(reply)).toEqual({ ok: true, source: 'antigravity-direct' });
  });

  it('parses new meme-reel & listening-reel cron aliases, directives, and delivers Zalo text fallback when sendPhoto fails', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yuxivo-newfmt-test-'));
    const prevOfflineTts = process.env.FANPAGE_OFFLINE_TTS;
    const prevOfflineMemes = process.env.FANPAGE_OFFLINE_MEMES;
    const prevOfflineBg = process.env.FANPAGE_OFFLINE_BG;
    const prevDisableUpload = process.env.FANPAGE_DISABLE_PUBLIC_UPLOAD;
    process.env.FANPAGE_OFFLINE_TTS = 'true';
    process.env.FANPAGE_OFFLINE_MEMES = 'true';
    process.env.FANPAGE_OFFLINE_BG = 'true';
    process.env.FANPAGE_DISABLE_PUBLIC_UPLOAD = 'false';

    try {
      const cfg = loadConfig({
        GEMINI_API_KEY: '',
        FANPAGE_DATA_DIR: tmp,
        ZALO_BOT_TOKEN: 'test_zalo_tok_123456',
        ZALO_ADMIN_CHAT_IDS: 'admin_1',
      });
      cfg.paths.repoRoot = tmp;

      // 1. Cron aliases for new viral formats
      const setRes = setScheduleSlots(cfg, '09:00:meme, 14:30:nghe, 20:15:story, 21:00:viral-reel');
      expect(setRes.slots.map((s) => s.raw)).toEqual([
        '09:00:vocab-meme-reel',
        '14:30:listening-reel',
        '20:15:story-reel',
        '21:00:viral-reel',
      ]);

      // 2. Antigravity Bridge directives for new formats
      const parsed = extractBridgeDirectivesAndCleanReply(
        'Đang tạo cho bạn!\n[[RUN_MEME_REEL: 好 1]]\n[[RUN_LISTENING_REEL: HSK 2 buổi sáng]]\n[[RUN_STORY_REEL: học đường mukbang female]]',
        cfg.paths.repoRoot,
      );
      expect(parsed.directives).toEqual([
        { type: 'run_meme_reel', rootChar: '好', hskLevel: 1 },
        { type: 'run_listening_reel', hskLevel: 2, topic: 'buổi sáng' },
        { type: 'run_story_reel', topic: 'học đường', bgCategory: 'mukbang', narrator: 'female' },
      ]);

      // 3. Zalo sendDraftForApproval MUST still send approval text even if sendPhoto fails on all hosts
      const dummyImg = path.join(tmp, 'quiz.png');
      fs.writeFileSync(dummyImg, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
      const zaloCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('litterbox.catbox.moe')) {
          return new Response('https://litter.catbox.moe/mock1.png', { status: 200 });
        }
        if (url.includes('tmpfiles.org/api/v1/upload')) {
          return new Response(
            JSON.stringify({ status: 'success', data: { url: 'https://tmpfiles.org/123/mock2.png' } }),
            { status: 200 },
          );
        }
        if (url.includes('bot-api.zaloplatforms.com')) {
          const method = url.split('/').pop() || '';
          const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
          zaloCalls.push({ method, body });
          if (method === 'sendPhoto') {
            return new Response(
              JSON.stringify({ ok: false, description: 'The photo URL is invalid.' }),
              { status: 400 },
            );
          }
          return new Response(JSON.stringify({ ok: true, result: { message_id: 'm1' } }), {
            status: 200,
          });
        }
        return new Response('ok', { status: 200 });
      };

      const orch = new FanpageOrchestrator(cfg);
      const agent = new YuxivoSocialAgent(cfg, orch);
      const bot = new ZaloApprovalBot(cfg, orch, agent, undefined, mockFetch);
      const draft = await orch.store.createDraft({
        format: 'quiz',
        mediaType: 'photo',
        title: 'Quiz fallback test',
        caption: 'Caption kiểm tra fallback text Zalo',
        mediaPaths: [dummyImg],
        status: 'pending_approval',
      });
      await bot.sendDraftForApproval(draft, 'admin_1');

      const photoAttempts = zaloCalls.filter((c) => c.method === 'sendPhoto');
      const textSent = zaloCalls.filter((c) => c.method === 'sendMessage');
      expect(photoAttempts.length).toBeGreaterThanOrEqual(2);
      expect(textSent).toHaveLength(1);
      expect(String(textSent[0].body.text)).toContain('Quiz fallback test');

      // 4. MemeSource respects local bank & avoids duplicates; BackgroundVideoSource rotates mukbang -> asmr -> gameplay
      const memeSrc = new MemeSource(cfg, mockFetch);
      const noMeme = await memeSrc.resolveMeme({ queryEn: 'nonexistent xyz' });
      expect(noMeme).toBeNull();

      const bgSrc = new BackgroundVideoSource({ ...cfg, paths: { ...cfg.paths, appRoot: tmp } });
      expect(bgSrc.pickNextRotatedCategory()).toBe('mukbang');
      expect(bgSrc.pickNextRotatedCategory('mukbang')).toBe('asmr');
      expect(bgSrc.pickNextRotatedCategory('asmr')).toBe('gameplay');
      expect(bgSrc.pickNextRotatedCategory('gameplay')).toBe('mukbang');

      // 5. Offline deterministic rendering of VocabMemeReel, ListeningReel & StoryPodcastReel (1080x1920 MP4 + audio)
      const hasFfmpeg = await checkBinaryAvailable('ffmpeg');
      if (hasFfmpeg) {
        const memeStudio = new VocabMemeReelStudio(cfg, memeSrc);
        const listenStudio = new ListeningReelStudio(cfg);
        const storyStudio = new StoryPodcastReelStudio(cfg);
        try {
          const memeOut = path.join(tmp, 'meme-test.mp4');
          const memeRes = await memeStudio.renderReel({
            script: {
              rootChar: '好',
              rootPinyin: 'hǎo',
              rootMeaningVi: 'Tốt',
              hskLevel: 1,
              titleVi: 'Test 好',
              headerLabelVi: 'Học tiếng Trung với từ 好 /hǎo/',
              paletteId: 'tangerine',
              items: [
                { zh: '好吃', pinyin: 'hǎochī', meaningVi: 'Ngon', memeQueryEn: 'eating food', fallbackEmoji: '🍜' },
                { zh: '好听', pinyin: 'hǎotīng', meaningVi: 'Hay', memeQueryEn: 'headphones music', fallbackEmoji: '🎧' },
                { zh: '好看', pinyin: 'hǎokàn', meaningVi: 'Đẹp', memeQueryEn: 'cute eyes', fallbackEmoji: '😍' },
              ],
              caption: 'test',
              firstComment: 'test',
            },
            outputVideoPath: memeOut,
            tmpDir: tmp,
          });
          const memeProbe = await probeVideo(memeRes.outputVideoPath);
          expect(memeProbe.width).toBe(1080);
          expect(memeProbe.height).toBe(1920);
          expect(memeProbe.hasAudio).toBe(true);
          expect(memeProbe.durationSec).toBeGreaterThan(5);

          const listenOut = path.join(tmp, 'listen-test.mp4');
          const listenRes = await listenStudio.renderReel({
            script: {
              hskLevel: 1,
              titleVi: 'Test nghe HSK 1',
              headerTitleVi: 'LUYỆN NGHE TIẾNG TRUNG',
              headerSubtitleVi: '(dành cho người mới bắt đầu)',
              themeTag: 'Test',
              paletteId: 'forest-sage',
              phrases: [
                { zh: '很多人觉得', pinyin: 'Hěnduō rén juéde', vi: 'Nhiều người nghĩ rằng' },
                { zh: '汉语很难', pinyin: 'Hànyǔ hěn nán', vi: 'Tiếng Trung rất khó' },
                { zh: '慢慢就会进步', pinyin: 'Mànman jiù huì jìnbù', vi: 'Sẽ tiến bộ dần dần' },
              ],
              caption: 'test',
              firstComment: 'test',
            },
            outputVideoPath: listenOut,
            tmpDir: tmp,
          });
          const listenProbe = await probeVideo(listenRes.outputVideoPath);
          expect(listenProbe.width).toBe(1080);
          expect(listenProbe.height).toBe(1920);
          expect(listenProbe.hasAudio).toBe(true);
          expect(listenProbe.durationSec).toBeGreaterThan(2);

          const storyOut = path.join(tmp, 'story-test.mp4');
          const storyRes = await storyStudio.renderReel({
            script: {
              hskLevel: 2,
              genreLabelVi: 'Truyện học đường',
              narrator: 'female',
              bgCategory: 'mukbang',
              titleVi: 'Test truyện học đường',
              hookBannerVi: 'Cả lớp tưởng nam thần bàn trên ghét tôi...',
              lines: [
                { zh: '高中三年全班都以为', pinyin: 'Gāozhōng sān nián quánbān dōu yǐwéi', vi: 'Suốt 3 năm cấp 3 cả lớp tưởng rằng', highlight: true },
                { zh: '前桌的学霸最讨厌我', pinyin: 'qiánzhuō de xuébà zuì tǎoyàn wǒ', vi: 'học bá bàn trên ghét tôi nhất' },
                { zh: '直到我翻开他的草稿本', pinyin: 'zhídào wǒ fānkāi tā de cǎogǎoběn', vi: 'cho tới khi tôi mở vở nháp của cậu ấy' },
                { zh: '上面写满了我的名字', pinyin: 'shàngmiàn xiě mǎn le wǒ de míngzi', vi: 'trên đó viết kín tên tôi', highlight: true },
              ],
              caption: 'test',
              firstComment: 'test',
            },
            outputVideoPath: storyOut,
            tmpDir: tmp,
          });
          const storyProbe = await probeVideo(storyRes.outputVideoPath);
          expect(storyProbe.width).toBe(1080);
          expect(storyProbe.height).toBe(1920);
          expect(storyProbe.hasAudio).toBe(true);
          expect(storyProbe.durationSec).toBeGreaterThan(3);
        } finally {
          await memeStudio.close();
          await listenStudio.close();
          await storyStudio.close();
        }
      }

      await orch.close();
    } finally {
      if (prevOfflineTts === undefined) delete process.env.FANPAGE_OFFLINE_TTS;
      else process.env.FANPAGE_OFFLINE_TTS = prevOfflineTts;
      if (prevOfflineMemes === undefined) delete process.env.FANPAGE_OFFLINE_MEMES;
      else process.env.FANPAGE_OFFLINE_MEMES = prevOfflineMemes;
      if (prevOfflineBg === undefined) delete process.env.FANPAGE_OFFLINE_BG;
      else process.env.FANPAGE_OFFLINE_BG = prevOfflineBg;
      if (prevDisableUpload === undefined) delete process.env.FANPAGE_DISABLE_PUBLIC_UPLOAD;
      else process.env.FANPAGE_DISABLE_PUBLIC_UPLOAD = prevDisableUpload;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
