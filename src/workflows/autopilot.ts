import fs from 'node:fs';
import type { BotConfig } from '../config/env.js';
import type { DailySlotFormat, PostDraft } from '../core/types.js';
import type { PublishResult } from '../facebook/graph-client.js';
import { probeVideo } from '../media/video-downloader.js';
import type { FanpageOrchestrator } from './orchestrator.js';
import { getZonedClockParts } from './scheduler.js';

export type AutopilotSlotName = 'morning' | 'noon' | 'evening';
export type AutopilotBatchName = 'am' | 'pm' | 'all';
export type AutopilotPublishMode = 'schedule' | 'publish-now' | 'dry-run';

export interface ScheduledSlotItem {
  timeHHMM: string;
  format: DailySlotFormat;
}

/**
 * Full 11-slot daily schedule matching FANPAGE_DAILY_SLOTS, grouped into 2 batches
 * so GitHub Actions only installs FFmpeg/Chrome/Node twice per day (~400 free min/month)
 * while natively scheduling every post on Meta at the exact Vietnam golden minute.
 */
export const AUTOPILOT_DAILY_BATCHES: Record<'am' | 'pm', readonly ScheduledSlotItem[]> = {
  am: [
    { timeHHMM: '00:30', format: 'listening-reel' },
    { timeHHMM: '03:00', format: 'hanzi-story' },
    { timeHHMM: '06:30', format: 'listening-reel' },
    { timeHHMM: '09:00', format: 'vocab-meme-reel' },
    { timeHHMM: '11:30', format: 'story-reel' },
  ],
  pm: [
    { timeHHMM: '13:45', format: 'slang-trap' },
    { timeHHMM: '16:00', format: 'native-reel' },
    { timeHHMM: '19:45', format: 'viral-reel' },
    { timeHHMM: '21:30', format: 'reflex-reel' },
    { timeHHMM: '23:00', format: 'motivation-reel' },
  ],
};

export function getBatchSlots(batch: AutopilotBatchName): ScheduledSlotItem[] {
  if (batch === 'am') return [...AUTOPILOT_DAILY_BATCHES.am];
  if (batch === 'pm') return [...AUTOPILOT_DAILY_BATCHES.pm];
  return [...AUTOPILOT_DAILY_BATCHES.am, ...AUTOPILOT_DAILY_BATCHES.pm];
}

/**
 * 10K/Month Growth Rotation (3 Golden Hours VN: 07:30, 12:00, 19:30):
 * - Morning (07:30): Shareable zero-AI cards (slang-trap, hanzi-story) -> FB Feed + Story
 * - Noon (12:00): Short high-rewatch Reels (15-25s) -> FB Reels + Story + TikTok Public
 * - Evening (19:30): Viral real Chinese clip / short listening / reflex -> FB Reels + Story + TikTok Public
 */
export const AUTOPILOT_SLOT_ROTATION: Record<AutopilotSlotName, readonly DailySlotFormat[]> = {
  morning: ['slang-trap', 'hanzi-story'],
  noon: ['vocab-meme-reel', 'native-reel', 'reflex-reel'],
  evening: ['viral-reel', 'listening-reel', 'reflex-reel'],
};

export const AUTOPILOT_DEFAULT_SCHEDULE_VN: Record<AutopilotSlotName, string> = {
  morning: '07:30',
  noon: '12:00',
  evening: '19:30',
};

/**
 * Deterministic day-of-year rotation so each slot cycles cleanly across formats
 * without repeating the same format two days in a row.
 */
export function pickAutopilotFormat(
  slot: AutopilotSlotName,
  now = new Date(),
  timeZone = 'Asia/Ho_Chi_Minh',
): DailySlotFormat {
  const { dateKey } = getZonedClockParts(now, timeZone);
  const [y, m, d] = dateKey.split('-').map(Number);
  const dayNumber = Math.floor(Date.UTC(y, (m || 1) - 1, d || 1) / 86_400_000);
  const pool = AUTOPILOT_SLOT_ROTATION[slot];
  const idx = ((dayNumber % pool.length) + pool.length) % pool.length;
  return pool[idx];
}

export interface ComputedScheduleDecision {
  mode: 'scheduled' | 'immediate';
  scheduleIso?: string;
  reason: string;
}

/**
 * Converts a target HH:MM wall-clock time in Vietnam (UTC+7) on the current VN date
 * into a Meta-compliant ISO timestamp.
 *
 * Meta Graph API requires `scheduled_publish_time` to be >= 10 minutes in the future.
 * We enforce a 15-minute safety buffer: if GitHub Actions cron ran late and the target
 * golden hour is < 15 minutes away (or already passed), we publish immediately instead
 * of failing Meta's validation.
 */
export function computeVietnamScheduleIso(
  targetHHMM: string,
  now = new Date(),
  utcOffsetHours = 7,
): ComputedScheduleDecision {
  const match = /^(\d{1,2}):(\d{2})$/.exec(targetHHMM.trim());
  if (!match) {
    return {
      mode: 'immediate',
      reason: `Giờ hẹn "${targetHHMM}" không hợp lệ -> đăng ngay.`,
    };
  }

  const targetHour = Number(match[1]);
  const targetMinute = Number(match[2]);
  if (targetHour < 0 || targetHour > 23 || targetMinute < 0 || targetMinute > 59) {
    return {
      mode: 'immediate',
      reason: `Giờ hẹn "${targetHHMM}" ngoài phạm vi 00:00-23:59 -> đăng ngay.`,
    };
  }

  const offsetMs = utcOffsetHours * 60 * 60 * 1000;
  const localNow = new Date(now.getTime() + offsetMs);
  const targetUtcMs =
    Date.UTC(
      localNow.getUTCFullYear(),
      localNow.getUTCMonth(),
      localNow.getUTCDate(),
      targetHour,
      targetMinute,
      0,
    ) - offsetMs;

  const diffMs = targetUtcMs - now.getTime();
  const minScheduleBufferMs = 15 * 60 * 1000;

  if (diffMs >= minScheduleBufferMs) {
    const scheduleIso = new Date(targetUtcMs).toISOString();
    return {
      mode: 'scheduled',
      scheduleIso,
      reason: `Hẹn giờ Meta chính xác lúc ${String(targetHour).padStart(2, '0')}:${String(targetMinute).padStart(2, '0')} (UTC+${utcOffsetHours}).`,
    };
  }

  return {
    mode: 'immediate',
    reason: `Còn dưới 15 phút tới (hoặc đã qua) ${String(targetHour).padStart(2, '0')}:${String(targetMinute).padStart(2, '0')} VN -> đăng ngay để không bị Meta từ chối hẹn giờ.`,
  };
}

export interface RunAutopilotSlotOptions {
  slot: AutopilotSlotName;
  slotId?: string;
  format?: DailySlotFormat | 'auto';
  mode: AutopilotPublishMode;
  scheduleAtHHMM?: string;
  force?: boolean;
  now?: Date;
}

export interface RunAutopilotSlotResult {
  skipped: boolean;
  skipReason?: string;
  slotKey: string;
  format: DailySlotFormat;
  draft?: PostDraft;
  publishResult?: PublishResult;
  scheduleDecision?: ComputedScheduleDecision;
}

async function generateDraftForFormat(
  orchestrator: FanpageOrchestrator,
  format: DailySlotFormat,
): Promise<PostDraft> {
  switch (format) {
    case 'vocab':
      return orchestrator.createVocabDraft();
    case 'grammar':
      return orchestrator.createGrammarDraft();
    case 'quiz':
      return orchestrator.createQuizDraft();
    case 'slang-trap':
      return orchestrator.createSlangTrapDraft();
    case 'hanzi-story':
      return orchestrator.createHanziStoryDraft();
    case 'vocab-reel':
      return orchestrator.createVocabReelDraft();
    case 'vocab-meme-reel':
      return orchestrator.createVocabMemeReelDraft();
    case 'listening-reel':
      return orchestrator.createListeningReelDraft();
    case 'story-reel':
      return orchestrator.createStoryPodcastReelDraft();
    case 'motivation-reel':
      return orchestrator.createStoryPodcastReelDraft({ topicHint: 'motivation' });
    case 'native-reel':
      return orchestrator.createNativeVsTextbookReelDraft();
    case 'reflex-reel':
      return orchestrator.createReflexChallengeReelDraft();
    case 'manga':
      return orchestrator.createMangaDraft();
    case 'viral-reel':
      return orchestrator.createViralChineseReelDraft();
    case 'douyin-street-reel':
      return orchestrator.createDouyinStreetSingingReelDraft();
    default:
      return orchestrator.createVocabDraft();
  }
}

export async function runAutopilotSlot(
  orchestrator: FanpageOrchestrator,
  config: BotConfig,
  opts: RunAutopilotSlotOptions,
): Promise<RunAutopilotSlotResult> {
  const now = opts.now ?? new Date();
  const tz = config.scheduler.timezone || 'Asia/Ho_Chi_Minh';
  const { dateKey } = getZonedClockParts(now, tz);
  const resolvedFormat: DailySlotFormat =
    !opts.format || opts.format === 'auto'
      ? pickAutopilotFormat(opts.slot, now, tz)
      : opts.format;
  const slotKey = `${dateKey}#autopilot:${opts.slotId || opts.slot}`;

  if (!opts.force && orchestrator.store.hasSlotRun(slotKey)) {
    return {
      skipped: true,
      skipReason: `Khung giờ ${slotKey} đã chạy hôm nay (bỏ qua để chống đăng trùng). Dùng --force nếu muốn chạy lại.`,
      slotKey,
      format: resolvedFormat,
    };
  }

  let draft: PostDraft;
  let actualFormat: DailySlotFormat = resolvedFormat;
  const fallbackChain: DailySlotFormat[] =
    resolvedFormat === 'viral-reel' || resolvedFormat === 'vocab-meme-reel'
      ? [resolvedFormat, 'native-reel', 'reflex-reel']
      : [resolvedFormat];

  let lastErr: unknown;
  let generated: PostDraft | undefined;
  for (const candidate of fallbackChain) {
    try {
      actualFormat = candidate;
      generated = await generateDraftForFormat(orchestrator, candidate);
      break;
    } catch (err) {
      lastErr = err;
      if (candidate !== fallbackChain[fallbackChain.length - 1]) {
        console.warn(
          `⚠️ [Autopilot] Format "${candidate}" lỗi trên CI (${(err as Error).message.slice(0, 140)}) -> tự động chuyển sang định dạng dự phòng để không lỡ giờ vàng!`,
        );
      }
    }
  }
  if (!generated) {
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
  draft = generated;

  if (opts.mode === 'dry-run') {
    return {
      skipped: false,
      slotKey,
      format: actualFormat,
      draft,
    };
  }

  if (!config.facebook.isConfigured) {
    throw new Error(
      'Chưa cấu hình FB_PAGE_ID / FB_PAGE_ACCESS_TOKEN nên không thể đăng/hẹn giờ lên Facebook.',
    );
  }

  await orchestrator.store.markSlotRun(slotKey, draft.id);

  const autoStory = process.env.FANPAGE_AUTO_STORY?.toLowerCase() === 'true';
  const seedCommentCount = Math.max(
    0,
    Number.parseInt(process.env.FANPAGE_AUTO_SEED_COMMENTS || '0', 10) || 0,
  );

  if (opts.mode === 'schedule') {
    const targetHHMM = opts.scheduleAtHHMM || AUTOPILOT_DEFAULT_SCHEDULE_VN[opts.slot];
    const scheduleDecision = computeVietnamScheduleIso(targetHHMM, now);
    const published = await orchestrator.publishDraft(
      draft.id,
      scheduleDecision.scheduleIso,
    );
    if (autoStory) {
      await tryPublishStoryForDraft(orchestrator, published.draft);
    }
    return {
      skipped: false,
      slotKey,
      format: actualFormat,
      draft: published.draft,
      publishResult: published.result,
      scheduleDecision,
    };
  }

  const published = await orchestrator.publishDraft(draft.id);
  if (autoStory) {
    await tryPublishStoryForDraft(orchestrator, published.draft);
  }
  if (seedCommentCount > 0) {
    const existing = await orchestrator.facebook.countPageCommentsOnPost(
      published.result.postId,
    );
    const needed = seedCommentCount - existing;
    if (needed > 0) {
      const comments = buildFiveMissionComments({
        title: published.draft.title,
        format: published.draft.format,
        firstComment: published.draft.firstComment,
        seedKey: published.result.postId,
        count: seedCommentCount,
      }).slice(existing, existing + needed);
      await orchestrator.facebook.postSeedComments(published.result.postId, comments);
    }
  }
  return {
    skipped: false,
    slotKey,
    format: actualFormat,
    draft: published.draft,
    publishResult: published.result,
  };
}

export interface BatchSlotOutcome {
  timeHHMM: string;
  format: DailySlotFormat;
  slotKey: string;
  status: 'ok' | 'skipped' | 'failed';
  draftId?: string;
  title?: string;
  scheduledIso?: string;
  permalink?: string;
  storyPostId?: string;
  seededComments?: number;
  error?: string;
}

export interface RunAutopilotBatchResult {
  batch: AutopilotBatchName;
  dateKey: string;
  outcomes: BatchSlotOutcome[];
  okCount: number;
  skippedCount: number;
  failedCount: number;
  storyCount: number;
  catchUpCommentsPosted: number;
}

/**
 * Generates `count` (default 5) natural, distinct, non-spammy Vietnamese Chinese-learning
 * comments for a post so the Page completes Facebook Creator/Level comment missions safely
 * without triggering Meta duplicate-text spam filters or leaking any external app links.
 */
export function buildFiveMissionComments(params: {
  title?: string;
  format?: string;
  firstComment?: string;
  seedKey?: string;
  count?: number;
}): string[] {
  const target = Math.max(1, Math.min(10, params.count ?? 5));
  const seedStr = `${params.seedKey || ''}|${params.title || ''}|${params.format || ''}`;
  let hash = 0;
  for (let i = 0; i < seedStr.length; i++) {
    hash = (hash * 31 + seedStr.charCodeAt(i)) >>> 0;
  }

  const pick = (pool: string[], salt: number): string =>
    pool[(hash + salt) % pool.length];

  const cleanTitle = (params.title || '').replace(/\s+/g, ' ').trim();
  const hasUsableTitle = cleanTitle.length >= 8 && cleanTitle.length <= 90;

  const pool1 = [
    hasUsableTitle
      ? `📌 Điểm cần nhớ nhất hôm nay: ${cleanTitle} — lưu lại tối mở xem lại 1 lượt là nhớ lâu lắm nha!`
      : '📌 Tip nhớ siêu lâu: đọc to thành tiếng 3 lần kèm đúng thanh điệu là hôm sau bật ra tự nhiên luôn nha!',
    '📌 Mẹo học nhanh: nghe lại 2 lần không nhìn phụ đề, rồi mới đối chiếu Pinyin để luyện phản xạ tai cực đỉnh!',
    '📌 Ai mới học HSK 1–3 nhớ để ý thanh điệu nha, lệch 1 thanh là đổi nghĩa ngay đó!',
  ];
  const pool2 = [
    '👇 Bạn nghe/hiểu được bao nhiêu % bài này rồi? Comment bên dưới cho Yuxivo biết với nha!',
    '👇 Câu nào trong bài bạn thấy khó đọc nhất? Bình luận bên dưới để mình gỡ từng thanh điệu cho nhé!',
    '👇 Ai từng gặp tình huống giao tiếp giống hệt trong bài giơ tay điểm danh coi nào!',
  ];
  const pool3 = [
    '✍️ Thử gõ lại 1 câu tiếng Trung (hoặc Pinyin) từ bài này xuống bình luận để não ghi nhớ sâu gấp đôi nhé!',
    '✍️ Thực hành ngay: đặt thử 1 câu ngắn dùng từ mới hôm nay ở dưới comment, mình vào sửa giúp cho!',
    '✍️ Học ngoại ngữ quan trọng nhất là lặp lại mỗi ngày 1 phút — lưu bài này lại ôn cuối tuần nha!',
  ];
  const pool4 = [
    '🐼 Mỗi ngày tích 1 chút, 30 ngày sau nhìn lại bạn sẽ bất ngờ vì vốn tiếng Trung của mình đó. Cố lên nhé!',
    '🐼 Đừng ngại nói sai thanh điệu nha, người bản xứ nghe ngữ cảnh vẫn hiểu và khen mình dễ thương lắm!',
    '🐼 Học tiếng Trung vui nhất là học đúng những câu đời sống người Trung hay dùng thật hàng ngày!',
  ];
  const pool5 = [
    '💬 Bạn muốn bài tiếp theo làm về chủ đề gì? (Đi ăn uống, mua sắm, công sở hay du lịch Trung Quốc) — nhắn bên dưới nhé!',
    '💬 Cần mình làm thêm clip luyện nghe chậm hay phản xạ giao tiếp 3 giây thì để lại 1 comment nha!',
    '💬 Tag ngay đứa bạn đang rủ nhau học tiếng Trung vào luyện chung cho có động lực nè!',
  ];

  const out: string[] = [];
  const first = (params.firstComment || '').trim();
  // Only reuse firstComment if it contains no external URLs (respects no-premature-app-link rule)
  if (first && !/https?:\/\//i.test(first)) {
    out.push(first);
  }
  const pools = [pool1, pool2, pool3, pool4, pool5];
  for (let i = 0; i < pools.length && out.length < target; i++) {
    const candidate = pick(pools[i], i * 7);
    if (!out.includes(candidate)) {
      out.push(candidate);
    }
  }
  return out.slice(0, target);
}

/**
 * Best-effort Story cross-post for a draft (Photo Story or <=60s Video Story).
 * Never throws so a Story API hiccup never breaks the main Feed/Reel publish.
 */
export async function tryPublishStoryForDraft(
  orchestrator: FanpageOrchestrator,
  draft: PostDraft,
): Promise<string | undefined> {
  const mediaPath = draft.mediaPaths[0];
  if (!mediaPath || !fs.existsSync(mediaPath)) return undefined;
  try {
    if (draft.mediaType === 'reel') {
      let durationSec = Number(draft.metadata?.durationSec ?? 0);
      if (!Number.isFinite(durationSec) || durationSec <= 0) {
        const probed = await probeVideo(mediaPath).catch(() => ({ durationSec: 0 }));
        durationSec = probed.durationSec;
      }
      // Meta Page Video Stories API supports 3s - 60s vertical videos
      if (durationSec > 60) {
        console.log(
          `⏭️ [Story] Bỏ qua Video Story cho "${draft.title}" (${durationSec.toFixed(1)}s > 60s giới hạn Story).`,
        );
        return undefined;
      }
      const res = await orchestrator.facebook.publishVideoStory(mediaPath);
      console.log(`📱 [Story] Đã đăng Video Story thành công: ${res.postId}`);
      return res.postId;
    }

    if (draft.mediaType === 'photo' || draft.mediaType === 'carousel') {
      const res = await orchestrator.facebook.publishPhotoStory(mediaPath);
      console.log(`📱 [Story] Đã đăng Photo Story thành công: ${res.postId}`);
      return res.postId;
    }
  } catch (err) {
    console.warn(
      `⚠️ [Story] Không đăng được Story cho "${draft.title}": ${(err as Error).message.slice(0, 180)}`,
    );
  }
  return undefined;
}

/**
 * Scans the latest published posts on the Facebook Page and tops up any post that has
 * fewer than `targetCount` (default 5) Page comments — guarantees even scheduled posts
 * receive all 5 mission comments once they go live!
 */
export async function catchUpMissionComments(
  orchestrator: FanpageOrchestrator,
  options: { targetCount?: number; maxPosts?: number; delayMs?: number } = {},
): Promise<number> {
  const targetCount = options.targetCount ?? 5;
  const maxPosts = options.maxPosts ?? 10;
  const delayMs = options.delayMs ?? 2_000;
  if (targetCount <= 0) return 0;

  let totalPosted = 0;
  try {
    const posts = await orchestrator.facebook.listRecentPublishedPosts(maxPosts);
    for (const post of posts) {
      const existing = await orchestrator.facebook.countPageCommentsOnPost(post.id);
      const needed = targetCount - existing;
      if (needed <= 0) continue;

      const titleLine = (post.message || '').split('\n')[0]?.slice(0, 80) || '';
      const allComments = buildFiveMissionComments({
        title: titleLine,
        seedKey: post.id,
        count: targetCount,
      });
      const toPost = allComments.slice(existing, existing + needed);
      const postedIds = await orchestrator.facebook.postSeedComments(post.id, toPost, delayMs);
      totalPosted += postedIds.length;
      if (postedIds.length > 0) {
        console.log(
          `💬 [Mission 5-Comment] Đã bổ sung ${postedIds.length}/${needed} bình luận cho bài ${post.id} (tổng ${existing + postedIds.length}/${targetCount}).`,
        );
      }
    }
  } catch (err) {
    console.warn(
      `⚠️ [Mission 5-Comment] Tạm bỏ qua catch-up bình luận: ${(err as Error).message.slice(0, 180)}`,
    );
  }
  return totalPosted;
}

/**
 * Runs an entire AM (5 slots) or PM (5 slots) batch sequentially in a single CI job.
 * Fault-isolated per slot: if one slot fails (e.g. datacenter yt-dlp block on viral-reel),
 * all remaining slots still generate and schedule cleanly on Meta.
 */
export async function runAutopilotBatch(
  orchestrator: FanpageOrchestrator,
  config: BotConfig,
  opts: {
    batch: AutopilotBatchName;
    mode: AutopilotPublishMode;
    force?: boolean;
    publishStory?: boolean;
    seedCommentCount?: number;
    now?: Date;
  },
): Promise<RunAutopilotBatchResult> {
  const baseNow = opts.now ?? new Date();
  const tz = config.scheduler.timezone || 'Asia/Ho_Chi_Minh';
  const { dateKey } = getZonedClockParts(baseNow, tz);
  const items = getBatchSlots(opts.batch);
  const outcomes: BatchSlotOutcome[] = [];

  const autoStory =
    opts.publishStory ?? process.env.FANPAGE_AUTO_STORY?.toLowerCase() === 'true';
  const seedCommentCount =
    opts.seedCommentCount ??
    Math.max(0, Number.parseInt(process.env.FANPAGE_AUTO_SEED_COMMENTS || '0', 10) || 0);

  let storyCount = 0;
  let catchUpCommentsPosted = 0;

  // Catch up 5 mission comments on recently published scheduled posts before generating new slots
  if (opts.mode !== 'dry-run' && config.facebook.isConfigured && seedCommentCount > 0) {
    catchUpCommentsPosted = await catchUpMissionComments(orchestrator, {
      targetCount: seedCommentCount,
      maxPosts: 10,
    });
  }

  for (const item of items) {
    const slotKey = `${dateKey}#batch:${item.timeHHMM}:${item.format}`;
    if (!opts.force && orchestrator.store.hasSlotRun(slotKey)) {
      outcomes.push({
        timeHHMM: item.timeHHMM,
        format: item.format,
        slotKey,
        status: 'skipped',
      });
      continue;
    }

    try {
      console.log(
        `\n🎬 [Batch ${opts.batch.toUpperCase()}] Đang tạo ${item.timeHHMM} VN (${item.format})...`,
      );
      const draft = await generateDraftForFormat(orchestrator, item.format);
      await orchestrator.store.markSlotRun(slotKey, draft.id);

      if (opts.mode === 'dry-run') {
        outcomes.push({
          timeHHMM: item.timeHHMM,
          format: item.format,
          slotKey,
          status: 'ok',
          draftId: draft.id,
          title: draft.title,
        });
        continue;
      }

      if (!config.facebook.isConfigured) {
        throw new Error('Chưa cấu hình FB_PAGE_ID / FB_PAGE_ACCESS_TOKEN.');
      }

      const currentNow = new Date();
      const decision =
        opts.mode === 'schedule'
          ? computeVietnamScheduleIso(item.timeHHMM, currentNow)
          : undefined;
      const published = await orchestrator.publishDraft(
        draft.id,
        decision?.scheduleIso,
      );

      // Cross-post to Facebook Page Story (Photo Story or <=60s Video Story)
      let storyPostId: string | undefined;
      if (autoStory) {
        storyPostId = await tryPublishStoryForDraft(orchestrator, published.draft);
        if (storyPostId) storyCount += 1;
      }

      // Immediately seed 5 mission comments if post went live right now
      let seededComments = 0;
      if (!decision?.scheduleIso && seedCommentCount > 0) {
        const existing = await orchestrator.facebook.countPageCommentsOnPost(
          published.result.postId,
        );
        const needed = seedCommentCount - existing;
        if (needed > 0) {
          const comments = buildFiveMissionComments({
            title: published.draft.title,
            format: published.draft.format,
            firstComment: published.draft.firstComment,
            seedKey: published.result.postId,
            count: seedCommentCount,
          }).slice(existing, existing + needed);
          const ids = await orchestrator.facebook.postSeedComments(
            published.result.postId,
            comments,
          );
          seededComments = ids.length;
        }
      }

      outcomes.push({
        timeHHMM: item.timeHHMM,
        format: item.format,
        slotKey,
        status: 'ok',
        draftId: published.draft.id,
        title: published.draft.title,
        scheduledIso: decision?.scheduleIso,
        permalink: published.result.permalink || published.result.postId,
        storyPostId,
        seededComments,
      });
    } catch (err) {
      const errMsg = (err as Error).message || 'Lỗi không xác định';
      console.error(
        `❌ [Batch ${opts.batch.toUpperCase()}] Lỗi slot ${item.timeHHMM} (${item.format}): ${errMsg}`,
      );
      outcomes.push({
        timeHHMM: item.timeHHMM,
        format: item.format,
        slotKey,
        status: 'failed',
        error: errMsg.slice(0, 240),
      });
    }
  }

  return {
    batch: opts.batch,
    dateKey,
    outcomes,
    okCount: outcomes.filter((o) => o.status === 'ok').length,
    skippedCount: outcomes.filter((o) => o.status === 'skipped').length,
    failedCount: outcomes.filter((o) => o.status === 'failed').length,
    storyCount,
    catchUpCommentsPosted,
  };
}
