import type { BotConfig } from '../config/env.js';
import type { DailySlotFormat, PostDraft } from '../core/types.js';
import type { PublishResult } from '../facebook/graph-client.js';
import type { FanpageOrchestrator } from './orchestrator.js';
import { getZonedClockParts } from './scheduler.js';

export type AutopilotSlotName = 'morning' | 'noon' | 'evening';
export type AutopilotPublishMode = 'schedule' | 'publish-now' | 'dry-run';

/**
 * CI-safe, 100% Zero-AI-Label, zero-yt-dlp-block daily content rotation.
 * Every format here renders natively via HTML/CSS + Chromium + edge-tts + FFmpeg
 * without relying on AI raster image generators or datacenter-blocked video scrapers.
 */
export const AUTOPILOT_SLOT_ROTATION: Record<AutopilotSlotName, readonly DailySlotFormat[]> = {
  morning: ['vocab', 'slang-trap', 'hanzi-story', 'grammar'],
  noon: ['quiz', 'vocab-meme-reel', 'native-reel', 'quiz'],
  evening: ['listening-reel', 'story-reel', 'reflex-reel', 'vocab-reel'],
};

export const AUTOPILOT_DEFAULT_SCHEDULE_VN: Record<AutopilotSlotName, string> = {
  morning: '08:00',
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
  const slotKey = `${dateKey}#autopilot:${opts.slot}`;

  if (!opts.force && orchestrator.store.hasSlotRun(slotKey)) {
    return {
      skipped: true,
      skipReason: `Khung giờ ${slotKey} đã chạy hôm nay (bỏ qua để chống đăng trùng). Dùng --force nếu muốn chạy lại.`,
      slotKey,
      format: resolvedFormat,
    };
  }

  const draft = await generateDraftForFormat(orchestrator, resolvedFormat);
  await orchestrator.store.markSlotRun(slotKey, draft.id);

  if (opts.mode === 'dry-run') {
    return {
      skipped: false,
      slotKey,
      format: resolvedFormat,
      draft,
    };
  }

  if (!config.facebook.isConfigured) {
    throw new Error(
      'Chưa cấu hình FB_PAGE_ID / FB_PAGE_ACCESS_TOKEN nên không thể đăng/hẹn giờ lên Facebook.',
    );
  }

  if (opts.mode === 'schedule') {
    const targetHHMM = opts.scheduleAtHHMM || AUTOPILOT_DEFAULT_SCHEDULE_VN[opts.slot];
    const scheduleDecision = computeVietnamScheduleIso(targetHHMM, now);
    const published = await orchestrator.publishDraft(
      draft.id,
      scheduleDecision.scheduleIso,
    );
    return {
      skipped: false,
      slotKey,
      format: resolvedFormat,
      draft: published.draft,
      publishResult: published.result,
      scheduleDecision,
    };
  }

  const published = await orchestrator.publishDraft(draft.id);
  return {
    skipped: false,
    slotKey,
    format: resolvedFormat,
    draft: published.draft,
    publishResult: published.result,
  };
}
