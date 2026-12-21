import path from 'node:path';
import { parseDailySlots, parseEnvFile, type BotConfig } from '../config/env.js';
import type { DailySlotFormat } from '../core/types.js';
import { upsertEnvKeys } from '../facebook/token-helper.js';

export type DailySlot = BotConfig['scheduler']['dailySlots'][number];

const FORMAT_ALIASES: Record<string, DailySlotFormat> = {
  manga: 'manga',
  truyen: 'manga',
  comic: 'manga',
  anh: 'manga',
  photo: 'manga',
  vocab: 'vocab',
  tuvung: 'vocab',
  flashcard: 'vocab',
  grammar: 'grammar',
  nguphap: 'grammar',
  quiz: 'quiz',
  do: 'quiz',
  'vocab-reel': 'vocab-reel',
  vreel: 'vocab-reel',
  'vocab-meme-reel': 'vocab-meme-reel',
  'meme-reel': 'vocab-meme-reel',
  memereel: 'vocab-meme-reel',
  meme: 'vocab-meme-reel',
  'listening-reel': 'listening-reel',
  'listen-reel': 'listening-reel',
  listening: 'listening-reel',
  luyennghe: 'listening-reel',
  nghe: 'listening-reel',
  'story-reel': 'story-reel',
  story: 'story-reel',
  podcast: 'story-reel',
  ngontinh: 'story-reel',
  hocduong: 'story-reel',
  tieuthuyet: 'story-reel',
  'motivation-reel': 'motivation-reel',
  motivation: 'motivation-reel',
  talkshow: 'motivation-reel',
  dongluc: 'motivation-reel',
  chualanh: 'motivation-reel',
  'slang-trap': 'slang-trap',
  slang: 'slang-trap',
  trap: 'slang-trap',
  culua: 'slang-trap',
  tienglong: 'slang-trap',
  'hanzi-story': 'hanzi-story',
  hanzi: 'hanzi-story',
  chiettu: 'hanzi-story',
  chuhan: 'hanzi-story',
  'native-reel': 'native-reel',
  native: 'native-reel',
  banxu: 'native-reel',
  giaotiep: 'native-reel',
  'reflex-reel': 'reflex-reel',
  reflex: 'reflex-reel',
  phanxa: 'reflex-reel',
  thuthach: 'reflex-reel',
  'viral-reel': 'viral-reel',
  viral: 'viral-reel',
  video: 'viral-reel',
  reel: 'viral-reel',
  reels: 'viral-reel',
  agent: 'agent',
  ai: 'agent',
};

const FORMAT_LABELS_VI: Record<DailySlotFormat, string> = {
  manga: '🎨 Ảnh / Truyện tranh 3 khung Gấu & Vịt',
  vocab: '📘 Ảnh Flashcard từ vựng HSK',
  grammar: '📐 Ảnh Infographic ngữ pháp HSK',
  quiz: '🧠 Ảnh Mini Quiz kéo tương tác',
  'slang-trap': '😂 Truyện 3 khung pastel Gấu & Vịt: Cú lừa thanh điệu & Tiếng lóng Douyin',
  'hanzi-story': '✍️ Truyện 3 khung pastel Gấu & Vịt: Chiết tự nhớ Chữ Hán siêu tốc',
  'vocab-reel': '🎞️ Video Reels slide từ vựng 9:16',
  'vocab-meme-reel': '📘 Video Reels 8 từ vựng trực quan (AI Vision QC + 2 giọng Nữ/Nam)',
  'listening-reel': '🎧 Video Reels Luyện nghe 30s HSK (giấy nhăn + sóng âm)',
  'story-reel': '🎙️ Podcast Gấu & Vịt hài hước (2 giọng + tiếng cười + SFX)',
  'motivation-reel': '✨ Talkshow Motivation buổi tối (Gấu & Vịt truyền động lực)',
  'native-reel': '🔥 Reels Sách giáo khoa vs. Người Trung nói thật (2 giọng + SFX)',
  'reflex-reel': '⚡ Reels Thử thách Phản xạ 3 giây (đếm ngược + đáp án bản xứ)',
  'viral-reel': '🎤 FULL Video Hát Đường Phố / Học Đường Trung Quốc Viral (sub 3 tầng 9:16)',
  'douyin-street-reel': '🎤 Reel hát đường phố Douyin (Bilibili dự phòng)',
  agent: '🤖 AI Agent tự chọn định dạng tối ưu',
};

function envPathOf(config: BotConfig): string {
  return path.join(config.paths.repoRoot, '.env');
}

export function normalizeSlotExpression(rawExpr: string): string {
  const cleaned = rawExpr.trim();
  const match = /^(\d{1,2})(?::|h|H)(\d{0,2})(?:[:\s-]+([a-zA-Z_-]+))?$/.exec(cleaned);
  if (!match) return cleaned;
  const hour = Number(match[1]);
  const minute = match[2] ? Number(match[2]) : 0;
  const rawFmt = (match[3] || 'viral-reel').toLowerCase();
  const mappedFmt = FORMAT_ALIASES[rawFmt] ?? rawFmt;
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  return `${hh}:${mm}:${mappedFmt}`;
}

export function formatSlotsCsv(slots: DailySlot[]): string {
  const sorted = [...slots].sort((a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute));
  return sorted
    .map(
      (s) =>
        `${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}:${s.format}`,
    )
    .join(',');
}

/**
 * Hot-reloads FANPAGE_DAILY_SLOTS & FANPAGE_AUTO_PUBLISH_SCHEDULED from `.env`
 * so cron changes made via Zalo chat, Antigravity CLI, or `pnpm fanpage:cli cron`
 * apply immediately to the running scheduler without restarting the bot!
 */
export function reloadScheduleFromEnv(config: BotConfig): void {
  const envFile = envPathOf(config);
  try {
    const parsed = parseEnvFile(envFile);
    if (typeof parsed.FANPAGE_DAILY_SLOTS === 'string') {
      config.scheduler.dailySlots = parseDailySlots(parsed.FANPAGE_DAILY_SLOTS);
    }
    if (typeof parsed.FANPAGE_AUTO_PUBLISH_SCHEDULED === 'string') {
      config.scheduler.autoPublishScheduled =
        parsed.FANPAGE_AUTO_PUBLISH_SCHEDULED.trim().toLowerCase() === 'true';
    }
  } catch {
    // keep current in-memory schedule if .env is momentarily mid-write
  }
}

export function describeScheduleVi(config: BotConfig): string {
  reloadScheduleFromEnv(config);
  const slots = [...config.scheduler.dailySlots].sort(
    (a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute),
  );
  const lines = [
    `⏰ LỊCH CRONJOB FANPAGE (${config.scheduler.timezone})`,
    `• Chế độ khi tới giờ: ${
      config.scheduler.autoPublishScheduled
        ? '🚀 TỰ ĐĂNG THẲNG LÊN FACEBOOK (báo link về Zalo)'
        : '🛡️ GỬI DUYỆT 1 CHỮ VỀ ZALO (nhắn ok/hen để đăng)'
    }`,
  ];
  if (slots.length === 0) {
    lines.push('• Khung giờ chạy: ⏸️ Đang TẮT (chưa đặt khung giờ nào)');
  } else {
    lines.push(`• Các khung giờ hàng ngày (${slots.length} bài/ngày):`);
    for (const s of slots) {
      const hhmm = `${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`;
      lines.push(`  • ${hhmm} — ${FORMAT_LABELS_VI[s.format] ?? s.format} [${s.format}]`);
    }
  }
  return lines.join('\n');
}

export function setScheduleSlots(
  config: BotConfig,
  rawSlotsInput: string,
): { slots: DailySlot[]; summaryVi: string } {
  const normalizedCsv = rawSlotsInput
    .split(/[,\n;]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map(normalizeSlotExpression)
    .join(',');

  const parsed = parseDailySlots(normalizedCsv);
  if (parsed.length === 0) {
    throw new Error(
      'Khung giờ không hợp lệ! Dùng dạng HH:MM:loai, ví dụ: 08:00:manga,12:00:quiz,19:30:viral-reel (loại: manga, quiz, vocab, grammar, vocab-reel, vocab-meme-reel, listening-reel, story-reel, viral-reel, agent).',
    );
  }

  const dedupByTime = new Map<string, DailySlot>();
  for (const s of parsed) {
    const key = `${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`;
    dedupByTime.set(key, s);
  }
  const finalSlots = [...dedupByTime.values()].sort(
    (a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute),
  );
  const csv = formatSlotsCsv(finalSlots);

  upsertEnvKeys(envPathOf(config), { FANPAGE_DAILY_SLOTS: csv });
  config.scheduler.dailySlots = parseDailySlots(csv);

  return {
    slots: config.scheduler.dailySlots,
    summaryVi: `✅ ĐÃ CẬP NHẬT LỊCH CRONJOB MỚI!\n\n${describeScheduleVi(config)}`,
  };
}

export function addScheduleSlot(
  config: BotConfig,
  slotExpr: string,
): { slots: DailySlot[]; summaryVi: string } {
  reloadScheduleFromEnv(config);
  const normalized = normalizeSlotExpression(slotExpr);
  const parsed = parseDailySlots(normalized);
  if (parsed.length === 0) {
    throw new Error(
      `Không hiểu khung giờ "${slotExpr}". Ví dụ hợp lệ: 09:00:manga hoặc 20:30:viral-reel (hoặc 20h30 video).`,
    );
  }
  const incoming = parsed[0];
  const merged = config.scheduler.dailySlots.filter(
    (s) => !(s.hour === incoming.hour && s.minute === incoming.minute),
  );
  merged.push(incoming);
  const csv = formatSlotsCsv(merged);

  upsertEnvKeys(envPathOf(config), { FANPAGE_DAILY_SLOTS: csv });
  config.scheduler.dailySlots = parseDailySlots(csv);

  return {
    slots: config.scheduler.dailySlots,
    summaryVi: `✅ ĐÃ THÊM CRONJOB ${incoming.raw}!\n\n${describeScheduleVi(config)}`,
  };
}

export function removeScheduleSlot(
  config: BotConfig,
  targetRaw: string,
): { removed: number; slots: DailySlot[]; summaryVi: string } {
  reloadScheduleFromEnv(config);
  const q = targetRaw.trim().toLowerCase();
  const normTimeMatch = /^(\d{1,2})(?::|h)(\d{0,2})$/.exec(q);
  const normTime = normTimeMatch
    ? `${String(Number(normTimeMatch[1])).padStart(2, '0')}:${String(Number(normTimeMatch[2] || '0')).padStart(2, '0')}`
    : null;
  const mappedFmt = FORMAT_ALIASES[q];

  const before = config.scheduler.dailySlots;
  const remaining = before.filter((s) => {
    const hhmm = `${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`;
    if (normTime && hhmm === normTime) return false;
    if (s.raw.toLowerCase() === q) return false;
    if (mappedFmt && s.format === mappedFmt) return false;
    return true;
  });

  const removed = before.length - remaining.length;
  const csv = formatSlotsCsv(remaining);
  upsertEnvKeys(envPathOf(config), { FANPAGE_DAILY_SLOTS: csv });
  config.scheduler.dailySlots = parseDailySlots(csv);

  return {
    removed,
    slots: config.scheduler.dailySlots,
    summaryVi:
      removed > 0
        ? `🗑️ ĐÃ XOÁ ${removed} KHUNG GIỜ CRONJOB (${targetRaw})!\n\n${describeScheduleVi(config)}`
        : `⚠️ Không tìm thấy khung giờ nào khớp "${targetRaw}".\n\n${describeScheduleVi(config)}`,
  };
}

export function clearScheduleSlots(config: BotConfig): string {
  upsertEnvKeys(envPathOf(config), { FANPAGE_DAILY_SLOTS: '' });
  config.scheduler.dailySlots = [];
  return `⏸️ ĐÃ TẮT TOÀN BỘ LỊCH CRONJOB HÀNG NGÀY!\nKhi nào muốn bật lại cứ nhắn: /cron set 08:00:manga,12:00:quiz,19:30:viral-reel`;
}

export function setAutoPublishMode(config: BotConfig, enabled: boolean): string {
  config.scheduler.autoPublishScheduled = enabled;
  upsertEnvKeys(envPathOf(config), {
    FANPAGE_AUTO_PUBLISH_SCHEDULED: enabled ? 'true' : 'false',
  });
  return enabled
    ? `🚀 ĐÃ BẬT TỰ ĐỘNG ĐĂNG THẲNG LÊN FACEBOOK!\n\n${describeScheduleVi(config)}`
    : `🛡️ ĐÃ CHUYỂN SANG CHẾ ĐỘ DUYỆT 1 CHỮ QUA ZALO!\n\n${describeScheduleVi(config)}`;
}
