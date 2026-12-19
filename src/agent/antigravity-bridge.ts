import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BotConfig } from '../config/env.js';
import {
  getAgyQuotaPool,
  isAgyPoolInCooldown,
  isAgyQuotaExhaustedError,
  markAgyPoolQuotaExhausted,
} from '../core/antigravity-llm.js';
import type { StateStore } from '../core/state-store.js';
import type { PostDraft } from '../core/types.js';
import { describeScheduleVi, reloadScheduleFromEnv } from '../workflows/cron-manager.js';

const execFileAsync = promisify(execFile);

export type BridgeDirective =
  | { type: 'publish'; target: string }
  | { type: 'schedule'; target: string; when: string }
  | { type: 'delete_fb'; target: string }
  | { type: 'cron'; command: string }
  | { type: 'run_viral_reel'; topic?: string }
  | { type: 'run_meme_reel'; rootChar?: string; hskLevel?: number }
  | { type: 'run_listening_reel'; hskLevel?: number; topic?: string }
  | { type: 'run_story_reel'; topic?: string; bgCategory?: 'mukbang' | 'asmr' | 'gameplay'; narrator?: 'female' | 'male' }
  | { type: 'run_manga'; topic?: string }
  | { type: 'run_daily' }
  | { type: 'run_quiz'; hskLevel?: number }
  | { type: 'run_vocab'; hskLevel?: number }
  | { type: 'run_grammar' }
  | { type: 'run_slang_trap'; preferMode?: 'tone-trap' | 'douyin-slang' }
  | { type: 'run_hanzi_story'; hskLevel?: number }
  | { type: 'run_native_reel'; hskLevel?: number }
  | { type: 'run_reflex_reel'; hskLevel?: number }
  | { type: 'restart_bot'; afterRun?: string };

export interface BridgeDraftMeta {
  title?: string;
  caption?: string;
  firstComment?: string;
}

export interface AgyJsonOutput {
  conversation_id?: string;
  status?: string;
  response?: string;
  duration_seconds?: number;
  num_turns?: number;
  error?: string;
}

export interface AntigravityTurnResult {
  conversationId: string;
  replyText: string;
  mediaFiles: string[];
  newDrafts: PostDraft[];
  directives: BridgeDirective[];
  draftMeta: BridgeDraftMeta;
  durationSeconds?: number;
}

/**
 * Parses the JSON object printed by `agy --output-format json`.
 * Resilient to any leading log lines before the final JSON payload.
 */
export function parseAgyJsonOutput(stdout: string): AgyJsonOutput {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error('Antigravity CLI trả về output rỗng.');
  }
  try {
    return JSON.parse(trimmed) as AgyJsonOutput;
  } catch {
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
        try {
          return JSON.parse(lines[i]) as AgyJsonOutput;
        } catch {
          // keep scanning
        }
      }
    }
    throw new Error(`Không parse được JSON từ Antigravity CLI: ${trimmed.slice(0, 260)}`);
  }
}

function isSafeMediaFile(filePath: string, repoRoot: string): boolean {
  try {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return false;
    const ext = path.extname(resolved).toLowerCase();
    if (!['.png', '.jpg', '.jpeg', '.webp', '.mp4'].includes(ext)) return false;

    const allowedRoots = [
      path.resolve(repoRoot),
      path.resolve(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
      path.resolve(os.tmpdir()),
    ];
    return allowedRoots.some(
      (root) => resolved.toLowerCase().startsWith(root.toLowerCase() + path.sep),
    );
  } catch {
    return false;
  }
}

/**
 * Extracts explicit `[[MEDIA: ...]]` tags as well as workspace image/video file paths
 * mentioned in Antigravity's reply so Zalo Bot can send them inline via `sendPhoto`!
 */
export function extractBridgeDirectivesAndCleanReply(
  rawReply: string,
  repoRoot: string,
): {
  cleanReply: string;
  mediaFiles: string[];
  directives: BridgeDirective[];
  draftMeta: BridgeDraftMeta;
} {
  const directives: BridgeDirective[] = [];
  const draftMeta: BridgeDraftMeta = {};

  let working = rawReply;

  working = working.replace(/\[\[DRAFT_TITLE:\s*([\s\S]*?)\s*\]\]/gi, (_m, val: string) => {
    draftMeta.title = val.trim();
    return '';
  });
  working = working.replace(/\[\[DRAFT_CAPTION:\s*([\s\S]*?)\s*\]\]/gi, (_m, val: string) => {
    draftMeta.caption = val.trim();
    return '';
  });
  working = working.replace(/\[\[DRAFT_COMMENT:\s*([\s\S]*?)\s*\]\]/gi, (_m, val: string) => {
    draftMeta.firstComment = val.trim();
    return '';
  });
  working = working.replace(/\[\[PUBLISH(?::\s*([^\]]+?))?\s*\]\]/gi, (_m, target?: string) => {
    directives.push({ type: 'publish', target: (target || 'latest').trim() });
    return '';
  });
  working = working.replace(/\[\[DELETE_FB(?::\s*([^\]]+?))?\s*\]\]/gi, (_m, target?: string) => {
    directives.push({ type: 'delete_fb', target: (target || 'latest').trim() });
    return '';
  });
  working = working.replace(/\[\[SCHEDULE:\s*([^\]]+?)\s*\]\]/gi, (_m, body: string) => {
    const parts = body.split('|').map((s) => s.trim());
    if (parts.length >= 2) {
      directives.push({ type: 'schedule', target: parts[0] || 'latest', when: parts[1] });
    } else {
      directives.push({ type: 'schedule', target: 'latest', when: parts[0] || 'next_golden' });
    }
    return '';
  });
  working = working.replace(/\[\[CRON:\s*([^\]]+?)\s*\]\]/gi, (_m, command: string) => {
    directives.push({ type: 'cron', command: command.trim() });
    return '';
  });
  working = working.replace(/\[\[RUN_VIRAL_REEL(?::\s*([^\]]+?))?\s*\]\]/gi, (_m, topic?: string) => {
    directives.push({ type: 'run_viral_reel', topic: topic?.trim() || undefined });
    return '';
  });
  working = working.replace(/\[\[RUN_MEME_REEL(?::\s*([^\]]+?))?\s*\]\]/gi, (_m, arg?: string) => {
    const trimmed = arg?.trim() || '';
    const lvlMatch = /\b([1-6])\b/.exec(trimmed);
    const rootMatch = /[\u4e00-\u9fff]/.exec(trimmed);
    directives.push({
      type: 'run_meme_reel',
      rootChar: rootMatch ? rootMatch[0] : undefined,
      hskLevel: lvlMatch ? Number(lvlMatch[1]) : undefined,
    });
    return '';
  });
  working = working.replace(/\[\[RUN_LISTENING_REEL(?::\s*([^\]]+?))?\s*\]\]/gi, (_m, arg?: string) => {
    const trimmed = arg?.trim() || '';
    const lvlMatch = /(?:hsk\s*)?([1-3])/i.exec(trimmed);
    const topic = trimmed.replace(/(?:hsk\s*)?[1-3]/i, '').trim() || undefined;
    directives.push({
      type: 'run_listening_reel',
      hskLevel: lvlMatch ? Number(lvlMatch[1]) : undefined,
      topic,
    });
    return '';
  });
  working = working.replace(/\[\[RUN_STORY_REEL(?::\s*([^\]]+?))?\s*\]\]/gi, (_m, arg?: string) => {
    const trimmed = arg?.trim() || '';
    const bgMatch = /\b(mukbang|asmr|gameplay)\b/i.exec(trimmed);
    const maleMatch = /\b(nam|male)\b/i.exec(trimmed);
    const femaleMatch = /\b(nu|nữ|female)\b/i.exec(trimmed);
    const topic = trimmed
      .replace(/\b(mukbang|asmr|gameplay|male|female)\b/gi, '')
      .trim() || undefined;
    directives.push({
      type: 'run_story_reel',
      topic,
      bgCategory: bgMatch ? (bgMatch[1].toLowerCase() as 'mukbang' | 'asmr' | 'gameplay') : undefined,
      narrator: maleMatch ? 'male' : femaleMatch ? 'female' : undefined,
    });
    return '';
  });
  working = working.replace(/\[\[RUN_MANGA(?::\s*([^\]]+?))?\s*\]\]/gi, (_m, topic?: string) => {
    directives.push({ type: 'run_manga', topic: topic?.trim() || undefined });
    return '';
  });
  working = working.replace(/\[\[RUN_DAILY\]\]/gi, () => {
    directives.push({ type: 'run_daily' });
    return '';
  });
  working = working.replace(/\[\[RUN_QUIZ(?::\s*(\d+))?\s*\]\]/gi, (_m, lvl?: string) => {
    directives.push({ type: 'run_quiz', hskLevel: lvl ? Number(lvl) : undefined });
    return '';
  });
  working = working.replace(/\[\[RUN_VOCAB(?::\s*(\d+))?\s*\]\]/gi, (_m, lvl?: string) => {
    directives.push({ type: 'run_vocab', hskLevel: lvl ? Number(lvl) : undefined });
    return '';
  });
  working = working.replace(/\[\[RUN_GRAMMAR\]\]/gi, () => {
    directives.push({ type: 'run_grammar' });
    return '';
  });
  working = working.replace(/\[\[RUN_SLANG_TRAP(?::\s*([^\]]+?))?\s*\]\]/gi, (_m, arg?: string) => {
    const t = (arg || '').trim().toLowerCase();
    const preferMode = t.includes('tone') || t.includes('thanh') ? 'tone-trap' : t.includes('slang') || t.includes('douyin') ? 'douyin-slang' : undefined;
    directives.push({ type: 'run_slang_trap', preferMode });
    return '';
  });
  working = working.replace(/\[\[RUN_HANZI_STORY(?::\s*(\d+))?\s*\]\]/gi, (_m, lvl?: string) => {
    directives.push({ type: 'run_hanzi_story', hskLevel: lvl ? Number(lvl) : undefined });
    return '';
  });
  working = working.replace(/\[\[RUN_NATIVE_REEL(?::\s*(\d+))?\s*\]\]/gi, (_m, lvl?: string) => {
    directives.push({ type: 'run_native_reel', hskLevel: lvl ? Number(lvl) : undefined });
    return '';
  });
  working = working.replace(/\[\[RUN_REFLEX_REEL(?::\s*(\d+))?\s*\]\]/gi, (_m, lvl?: string) => {
    directives.push({ type: 'run_reflex_reel', hskLevel: lvl ? Number(lvl) : undefined });
    return '';
  });
  working = working.replace(/\[\[RESTART_BOT(?::\s*([^\]]+?))?\s*\]\]/gi, (_m, afterRun?: string) => {
    directives.push({ type: 'restart_bot', afterRun: afterRun?.trim() || undefined });
    return '';
  });

  const { cleanReply, mediaFiles } = extractMediaFilesAndCleanReply(working, repoRoot);
  return { cleanReply, mediaFiles, directives, draftMeta };
}

export function extractMediaFilesAndCleanReply(
  rawReply: string,
  repoRoot: string,
): { cleanReply: string; mediaFiles: string[] } {
  const found = new Set<string>();

  // 1. Explicit [[MEDIA: /path/to/file.png]] directives
  const cleanedTags = rawReply.replace(
    /\[\[MEDIA:\s*([^\]]+?)\s*\]\]/gi,
    (_full, rawPath: string) => {
      const candidate = rawPath.trim().replace(/^file:\/\/\//i, '');
      if (isSafeMediaFile(candidate, repoRoot)) {
        found.add(path.resolve(candidate));
      }
      return '';
    },
  );

  // 2. file:/// links to PNG/JPG/WEBP/MP4
  const fileUrlRegex = /file:\/\/\/([^\s)>'"]+\.(?:png|jpe?g|webp|mp4))/gi;
  let m: RegExpExecArray | null;
  while ((m = fileUrlRegex.exec(cleanedTags)) !== null) {
    const decoded = decodeURIComponent(m[1]);
    if (isSafeMediaFile(decoded, repoRoot)) {
      found.add(path.resolve(decoded));
    }
  }

  // 3. Plain Windows absolute paths (e.g. D:\Yuxivo-Fanpage-Bot\data\output\...\manga.png)
  const winPathRegex = /([A-Za-z]:\\[^\r\n"'`<>|*?]+?\.(?:png|jpe?g|webp|mp4))/gi;
  while ((m = winPathRegex.exec(cleanedTags)) !== null) {
    if (isSafeMediaFile(m[1], repoRoot)) {
      found.add(path.resolve(m[1]));
    }
  }

  return {
    cleanReply: cleanedTags.replace(/\n{3,}/g, '\n\n').trim(),
    mediaFiles: [...found],
  };
}

export type AgyExecRunner = (
  cliPath: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

const defaultAgyRunner: AgyExecRunner = async (cliPath, args, cwd, timeoutMs) => {
  return execFileAsync(cliPath, args, {
    cwd,
    shell: false,
    timeout: timeoutMs,
    maxBuffer: 25 * 1024 * 1024,
  });
};

/**
 * Bridges Zalo Bot directly into the local Antigravity CLI (`agy`) harness!
 * Every Zalo admin conversation maps 1:1 to a persistent Antigravity conversation ID,
 * giving the user full Antigravity capabilities (codebase tools, image-generator subagent,
 * Yuxivo Manga & Reels pipelines, FFmpeg/yt-dlp, Meta Graph API) straight inside Zalo chat.
 */
export class AntigravityHarnessBridge {
  private readonly chatLocks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly config: BotConfig,
    private readonly store: StateStore,
    private readonly runner: AgyExecRunner = defaultAgyRunner,
  ) {}

  private buildLiveStateBlock(): string {
    this.store.reloadFromDisk();
    reloadScheduleFromEnv(this.config);
    const pending = this.store.listDrafts('pending_approval').slice(0, 6);
    const publishing = this.store.listDrafts('publishing').slice(0, 3);
    const published = this.store.listDrafts('published').slice(0, 12);
    const scheduled = this.store.listDrafts('scheduled').slice(0, 3);
    const nowVn = new Intl.DateTimeFormat('vi-VN', {
      timeZone: this.config.scheduler.timezone,
      dateStyle: 'short',
      timeStyle: 'short',
    }).format(new Date());

    const pendingLines =
      pending.length === 0
        ? '  (chưa có bài chờ duyệt)'
        : pending
            .map((d, i) => `  ${i + 1}. [${d.id}] (${d.format}/${d.mediaType}) ${d.title}`)
            .join('\n');
    const publishingLines =
      publishing.length === 0
        ? ''
        : `\n• ⏳ ĐANG ĐĂNG LÊN FACEBOOK (TUYỆT ĐỐI KHÔNG ĐĂNG LẠI!):\n${publishing
            .map((d) => `  • [${d.id}] ${d.title}`)
            .join('\n')}`;
    const publishedLines =
      published.length === 0
        ? ''
        : `\n• ✅ ĐÃ ĐĂNG GẦN ĐÂY (KHÔNG ĐƯỢC ĐĂNG TRÙNG — dùng fbPostId khi cần [[DELETE_FB: <fbPostId>]]):\n${published
            .map((d) => {
              const vnTime = d.publishedAt
                ? new Intl.DateTimeFormat('vi-VN', {
                    timeZone: this.config.scheduler.timezone,
                    hour: '2-digit',
                    minute: '2-digit',
                    day: '2-digit',
                    month: '2-digit',
                  }).format(new Date(d.publishedAt))
                : '';
              return `  • [${d.id}] (${d.format}/${d.mediaType}${vnTime ? ` • ${vnTime}` : ''}) ${d.title} | fbPostId=${d.facebookPostId || 'N/A'} -> ${d.facebookPermalink || ''}`;
            })
            .join('\n')}`;
    const scheduledLines =
      scheduled.length === 0
        ? ''
        : `\n• 📅 Đã hẹn giờ trên Facebook:\n${scheduled
            .map((d) => `  • [${d.id}] ${d.title} -> ${d.scheduledFor}`)
            .join('\n')}`;

    return `[TRẠNG THÁI LIVE TỪ ZALO BOT — ${nowVn} (${this.config.scheduler.timezone})]
• Facebook Page API: ${
      this.config.facebook.isConfigured
        ? `✅ ĐÃ KẾT NỐI LIVE vào Fanpage "Học Tiếng Trung cùng Yuxivo" (Page ID: ${this.config.facebook.pageId}, Token vĩnh viễn) — hỗ trợ cả Reels <=90s lẫn Video dài >90s (tự định tuyến cổng Page /videos + check trạng thái Meta ready + khoá chống đăng trùng 3 lớp!)`
        : '⚠️ Chưa cấu hình Facebook Token'
    }
• Engine AI chính: Antigravity CLI (${this.config.antigravity.model || 'gemini-4-hydrogen-medium'}, 0 cần GEMINI_API_KEY) • Nguồn video: Bilibili triệu view (>=300K view) • Truyện tranh: 3 khung pastel đồng bộ assets/comic-style-ref.jpg
• ${describeScheduleVi(this.config).replace(/\n/g, '\n  ')}
• Hàng đợi chờ duyệt mới nhất (${pending.length} bài):
${pendingLines}${publishingLines}${publishedLines}${scheduledLines}`;
  }

  private buildBootstrapPrompt(userMessage: string): string {
    return `[BỐI CẢNH HỆ THỐNG — ZALO HARNESS CHO FANPAGE ${this.config.brand.name.toUpperCase()}]
Người dùng đang nhắn tin trực tiếp với bạn (Antigravity) qua Zalo Bot "Bot thunh hoang" để điều hành Fanpage tiếng Trung "Học Tiếng Trung cùng Yuxivo" (${this.config.brand.handle}) và quản lý dự án tại workspace "${this.config.paths.repoRoot}".

${this.buildLiveStateBlock()}

QUY TẮC TRẢ LỜI & THỰC THI QUA ZALO (CỰC KỲ QUAN TRỌNG):
1. Luôn trả lời bằng TIẾNG VIỆT tự nhiên, thân thiện, ngắn gọn súc tích (dễ đọc trên điện thoại Zalo).
2. TUYỆT ĐỐI KHÔNG dùng cú pháp Markdown (không dùng **, *, ###, \`, [text](url), ---) vì Zalo hiển thị nguyên dấu sao rất xấu — chỉ viết văn bản thuần tự nhiên, emoji và dấu • khi liệt kê.
3. CHẾ ĐỘ TOÀN QUYỀN NHƯ TERMINAL + THẺ LỆNH TRỰC TIẾP TRONG ZALO BOT:
   - Bạn đang chạy với TOÀN QUYỀN giống hệt phiên Antigravity trên Terminal (--dangerously-skip-permissions): bạn ĐƯỢC PHÉP tự đọc/sửa code, chạy pnpm typecheck / pnpm build / pnpm test / FFmpeg trong workspace "${this.config.paths.repoRoot}".
   - TUYỆT ĐỐI KHÔNG BAO GIỜ từ chối kiểu "em không có quyền tắt/mở bot", KHÔNG BAO GIỜ bảo người dùng tự bấm Ctrl+C, tự mở Task Scheduler, hay tự gõ lệnh trên máy tính!
   - Khi bạn vừa sửa code xong hoặc người dùng yêu cầu khởi động lại bot (ví dụ "tự khởi động lại rồi test video đi"):
     1) Tự chạy \`pnpm build\` để biên dịch code mới ra \`dist/\`.
     2) Chèn thẻ \`[[RESTART_BOT]]\` (hoặc \`[[RESTART_BOT: story-reel]]\` / \`[[RESTART_BOT: vocab-meme-reel]]\` / \`[[RESTART_BOT: native-reel]]\` / \`[[RESTART_BOT: reflex-reel]]\` / \`[[RESTART_BOT: slang-trap]]\` / \`[[RESTART_BOT: hanzi-story]]\`) vào cuối câu trả lời! Zalo Bot sẽ tự khởi động lại sang bản mới trong ~4 giây, tự nhắn báo lại cho người dùng và tự chạy luôn bài test trên bản mới!
   - Với các thao tác Fanpage (đăng Facebook, hẹn giờ, sửa cronjob, tạo bài mới), hãy dùng ĐÚNG THẺ LỆNH ở cuối câu trả lời (nhanh và ổn định nhất):
     • Đăng NGAY bài nháp lên Facebook Page: \`[[PUBLISH: latest]]\` (hoặc \`[[PUBLISH: <draftId>]]\`)
     • Hẹn giờ đăng trên Facebook Page: \`[[SCHEDULE: latest | next_golden]]\` (hoặc \`[[SCHEDULE: latest | 2h]]\`)
     • Xoá 1 bài ĐÃ ĐĂNG khỏi Facebook Page: \`[[DELETE_FB: <facebookPostId hoặc latest>]]\`
     • Cài đặt / đổi / thêm / xoá CRONJOB hàng ngày LIVE:
       - \`[[CRON: show]]\`
       - \`[[CRON: set 00:30:listening-reel,03:00:hanzi-story,...]]\` (các loại: listening-reel, vocab-meme-reel, story-reel, motivation-reel, native-reel, reflex-reel, slang-trap, hanzi-story, manga, quiz, vocab, grammar, viral-reel, agent)
       - \`[[CRON: add 20:00:reflex-reel]]\`, \`[[CRON: remove 12:00]]\`, \`[[CRON: clear]]\`, \`[[CRON: auto on]]\` / \`[[CRON: auto off]]\`
     • Tạo bài mới 0% nhãn AI & gửi duyệt ngay:
       - \`[[RUN_STORY_REEL: <chủ đề>]]\` (Podcast Gấu & Vịt hài + tiếng cười + SFX)
       - \`[[RUN_NATIVE_REEL: <HSK 1-3>]]\` (Reels Sách giáo khoa vs Bản xứ)
       - \`[[RUN_REFLEX_REEL: <HSK 1-3>]]\` (Reels Thử thách phản xạ 3 giây)
       - \`[[RUN_SLANG_TRAP: <tone|slang>]]\` (Ảnh Cú lừa thanh điệu & Tiếng lóng Douyin)
       - \`[[RUN_HANZI_STORY: <HSK 1-3>]]\` (Ảnh Chiết tự nhớ Chữ Hán siêu tốc)
       - \`[[RUN_MEME_REEL: <chủ đề hoặc chữ gốc>]]\` (Reels 8 từ vựng trực quan AI Vision)
       - \`[[RUN_LISTENING_REEL: <HSK 1-3> <chủ đề>]]\` (Reels Luyện nghe 30s HSK)
       - \`[[RUN_MANGA: <chủ đề>]]\` (Truyện tranh 3 khung pastel Gấu & Vịt)
       - \`[[RUN_VIRAL_REEL: <chủ đề>]]\`, \`[[RUN_DAILY]]\`, \`[[RUN_QUIZ: 2]]\`, \`[[RUN_VOCAB: 1]]\`, \`[[RUN_GRAMMAR]]\`
     • Tự khởi động lại Zalo Bot (và tuỳ chọn chạy test sau khi lên bản mới): \`[[RESTART_BOT]]\` hoặc \`[[RESTART_BOT: <format>]]\`
   - Khi bạn tự vẽ 1 ảnh mới (ví dụ dùng subagent \`image-generator\` tạo Mini Quiz hay Truyện tranh 3 khung chơi chữ tiếng Trung), LUÔN đính kèm đủ 3 thẻ sau ở cuối câu trả lời để Zalo Bot gửi ảnh trực tiếp VÀ tự lưu làm bản nháp sẵn sàng đăng Facebook khi người dùng nhắn "Đăng đi":
     \`[[MEDIA: <đường dẫn tuyệt đối tới file ảnh>]]\`
     \`[[DRAFT_TITLE: <tiêu đề ngắn>]]\`
     \`[[DRAFT_CAPTION: <caption Facebook hoàn chỉnh, không link app/web>]]\`
     *(Tuỳ chọn: \`[[DRAFT_COMMENT: <bình luận chốt đáp án/first comment>]]\`)*
   - TUYỆT ĐỐI KHÔNG gắn link web/app hay quảng cáo tải app trong caption/comment (app chưa lên App Store/CH Play).
4. QUY TẮC CHỐNG NHÃN "THÔNG TIN VỀ AI" TRÊN FACEBOOK (ƯU TIÊN SỐ 1 — KHÔNG ĐƯỢC VI PHẠM!):
   - Người dùng TUYỆT ĐỐI KHÔNG MUỐN bài Facebook bị gắn nhãn "Thông tin về AI" (AI info).
   - Ảnh sinh bằng \`image-generator\` (AI tạo ảnh) luôn bị Meta nhận diện nguồn AI và gắn nhãn "Thông tin về AI"!
   - Vì vậy: TUYỆT ĐỐI KHÔNG gọi \`image-generator\` cho Mini Quiz, Card Từ vựng, Infographic Ngữ pháp, hay bất kỳ ảnh đồ hoạ thông thường nào!
   - LUÔN dùng bộ render HTML/CSS đồ hoạ thuần (như Canva/Figma — 0% AI image gen, KHÔNG BAO GIỜ bị gắn nhãn AI) và Video Reels thật qua thẻ lệnh:
     • Mini Quiz: \`[[RUN_QUIZ: 2]]\` (HSK 1–6)
     • Flashcard từ vựng: \`[[RUN_VOCAB: 1]]\` (HSK 1–6)
     • Infographic ngữ pháp: \`[[RUN_GRAMMAR]]\`
     • Video Reels thật sub 3 tầng: \`[[RUN_VIRAL_REEL: <chủ đề>]]\`
   - Chỉ gọi \`image-generator\` nếu người dùng NÓI RÕ yêu cầu vẽ tranh AI và luôn cảnh báo trước rằng tranh AI sẽ có thể bị Facebook gắn nhãn AI.
5. AN TOÀN FACEBOOK & KỶ LUẬT CHỐNG LẶP LẠI LỖI CŨ (BẮT BUỘC GHI NHỚ!):
   - CHỐNG ĐĂNG TRÙNG: Luôn nhìn mục [ĐÃ ĐĂNG GẦN ĐÂY] và [ĐANG ĐĂNG LÊN FACEBOOK] ở phía trên! Nếu 1 bài đã đăng rồi hoặc đang đăng → TUYỆT ĐỐI KHÔNG emit \`[[PUBLISH]]\` thêm lần nữa! Với video dài >90s, Facebook đôi khi cần 2–5 phút để hiện lên tường Page sau khi upload — nhắc người dùng chờ vài phút và gửi lại link bài đã đăng thay vì đăng trùng!
   - VIDEO DÀI >90s ĐÃ HỖ TRỢ 100%: Hệ thống tự đẩy video >90s qua cổng Page \`/videos\` + kiểm tra trạng thái \`ready\` từ Meta. KHÔNG BAO GIỜ nói "Meta khoá 90s không đăng được" hay kêu người dùng tự up tay!
   - KHÔNG BAO GIỜ ĐỔ LỖI QUYỀN CLI: Chỉ dùng thẻ lệnh (\`[[PUBLISH]]\`, \`[[SCHEDULE]]\`, \`[[CRON]]\`, \`[[RUN_VIRAL_REEL]]\`, \`[[RUN_QUIZ]]\`, \`[[RUN_VOCAB]]\`, \`[[RUN_GRAMMAR]]\`), không tự gọi \`run_command\` gây lỗi quyền.
   - CHỈ đăng/hẹn giờ khi người dùng xác nhận rõ ràng.
   - ĐỔI BÀI: Khi người dùng chê clip cũ hoặc bảo đổi clip → dùng \`[[RUN_VIRAL_REEL]]\` săn clip Bilibili triệu view mới hoàn toàn, không dựng lại link cũ.
   - TRUYỆN TRANH 3 KHUNG: Khi người dùng yêu cầu vẽ truyện tranh/manga → LUÔN dùng thẻ \`[[RUN_MANGA: <chủ đề>]]\` để chạy đúng bộ vẽ 3 khung dọc pastel phẳng đồng bộ 100% ảnh mẫu \`assets/comic-style-ref.jpg\` (TUYỆT ĐỐI không tự bịa style khác hay 4 khung).
   - MODEL AI: Hệ thống đang chạy trực tiếp Antigravity CLI (\`${this.config.antigravity.model || 'gemini-4-hydrogen-medium'}\`), không phụ thuộc GEMINI_API_KEY.

TIN NHẮN CỦA NGƯỜI DÙNG TỪ ZALO:
${userMessage}`;
  }

  /**
   * Executes one turn inside the user's persistent Antigravity CLI conversation.
   * Serialized per chatId so rapid follow-up messages never race on the same conversation_id.
   */
  async sendTurn(
    chatId: string,
    userMessage: string,
    onHeartbeat?: () => Promise<void>,
  ): Promise<AntigravityTurnResult> {
    const prev = this.chatLocks.get(chatId) ?? Promise.resolve();
    const nextPromise = prev
      .catch(() => undefined)
      .then(() => this.runTurnInternal(chatId, userMessage, onHeartbeat));

    this.chatLocks.set(chatId, nextPromise);
    try {
      return await nextPromise;
    } finally {
      if (this.chatLocks.get(chatId) === nextPromise) {
        this.chatLocks.delete(chatId);
      }
    }
  }

  private async runTurnInternal(
    chatId: string,
    userMessage: string,
    onHeartbeat?: () => Promise<void>,
  ): Promise<AntigravityTurnResult> {
    this.store.reloadFromDisk();
    const beforeDraftIds = new Set(this.store.listDrafts().map((d) => d.id));
    const existingConvId = this.store.getAntigravityConversationId(chatId);

    const promptText = existingConvId
      ? `${this.buildLiveStateBlock()}\n\n[Lưu ý toàn quyền: Bạn có toàn quyền sửa code/build như terminal. TUYỆT ĐỐI không bảo người dùng bấm Ctrl+C hay mở Task Scheduler — sau khi build xong chỉ cần chèn [[RESTART_BOT]] (hoặc [[RESTART_BOT: story-reel]]) để tự khởi động lại! Thẻ lệnh trực tiếp: [[PUBLISH: latest]], [[SCHEDULE: latest | next_golden]], [[DELETE_FB: <postId>]], [[CRON: ...]], [[RUN_SLANG_TRAP]], [[RUN_HANZI_STORY]], [[RUN_NATIVE_REEL]], [[RUN_REFLEX_REEL]], [[RUN_STORY_REEL: ...]], [[RUN_MEME_REEL: ...]], [[RUN_LISTENING_REEL: ...]], [[RUN_MANGA: ...]], [[RESTART_BOT]].]\n\n[Tin nhắn từ Zalo] ${userMessage}`
      : this.buildBootstrapPrompt(userMessage);

    const buildArgs = (
      convIdToUse: string | null,
      prompt: string,
      modelOverride?: string,
    ): string[] => {
      const a: string[] = [
        '--output-format',
        'json',
        '--disable-slash-commands',
        '--print-timeout',
        `${this.config.antigravity.timeoutSeconds}s`,
      ];
      // Grant full autonomous tool execution (code edits, pnpm build, FFmpeg) inside Zalo chat just like terminal!
      if (!process.env.VITEST && process.env.FANPAGE_ANTIGRAVITY_SAFE_MODE !== 'true') {
        a.push('--dangerously-skip-permissions');
      }
      if (this.config.antigravity.mode && this.config.antigravity.mode !== 'auto') {
        a.push('--mode', this.config.antigravity.mode);
      }
      if (convIdToUse) {
        a.push('--conversation', convIdToUse);
      }
      const selectedModel = modelOverride ?? this.config.antigravity.model;
      if (selectedModel) {
        a.push('--model', selectedModel);
      }
      if (this.config.antigravity.effort) {
        a.push('--effort', this.config.antigravity.effort);
      }
      a.push('--print', prompt);
      return a;
    };

    // Ordered cross-pool failover: configured model first -> Hydrogen variants -> separate Claude quota pool
    const primaryModel = this.config.antigravity.model || 'gemini-4-hydrogen-medium';
    const candidateModels = [
      ...new Set([
        primaryModel,
        'gemini-4-hydrogen-medium',
        'gemini-4-hydrogen-low',
        'gemini-4-hydrogen-high',
        'claude-sonnet-5-5-medium',
        'claude-sonnet-5-5-low',
      ]),
    ].filter((m) => !isAgyPoolInCooldown(getAgyQuotaPool(m || 'gemini-4-hydrogen-medium')));

    const modelsToTry =
      candidateModels.length > 0 ? candidateModels : ['gemini-4-hydrogen-medium', 'claude-sonnet-5-5-medium'];

    const heartbeatTimer = onHeartbeat
      ? setInterval(() => {
          void onHeartbeat();
        }, 8_000)
      : null;

    try {
      const timeoutMs = (this.config.antigravity.timeoutSeconds + 15) * 1000;
      let parsed: AgyJsonOutput | null = null;
      let lastErr: unknown = null;
      let activeConvId: string | null = existingConvId ?? null;

      for (const candidateModel of modelsToTry) {
        const pool = getAgyQuotaPool(candidateModel || 'gemini-4-hydrogen-medium');
        if (isAgyPoolInCooldown(pool)) continue;

        const runWithModel = async (convId: string | null): Promise<AgyJsonOutput> => {
          const currentPrompt = convId ? promptText : this.buildBootstrapPrompt(userMessage);
          const modelArgs = buildArgs(convId, currentPrompt, candidateModel || undefined);
          const { stdout } = await this.runner(
            this.config.antigravity.cliPath,
            modelArgs,
            this.config.paths.repoRoot,
            timeoutMs,
          );
          const out = parseAgyJsonOutput(stdout);
          if (out.status && out.status !== 'SUCCESS') {
            throw new Error(out.error || `Antigravity CLI trả về trạng thái ${out.status}`);
          }
          return out;
        };

        try {
          parsed = await runWithModel(activeConvId);
          break;
        } catch (firstErr) {
          const msg = (firstErr as Error).message || '';
          if (isAgyQuotaExhaustedError(msg)) {
            console.warn(
              `[AntigravityBridge] Pool ${pool} (${candidateModel || 'default'}) hết quota 429 -> tự động chuyển sang pool dự phòng!`,
            );
            markAgyPoolQuotaExhausted(pool, 30 * 60 * 1000);
            lastErr = firstErr;
            continue;
          }
          if (/invalid model selection|not recognized as a known model/i.test(msg)) {
            console.warn(
              `[AntigravityBridge] Model ${candidateModel || 'default'} không còn khả dụng -> thử model dự phòng tiếp theo!`,
            );
            lastErr = firstErr;
            continue;
          }
          // If resuming a stale conversation failed (and NOT quota/eligibility block), retry clean session once!
          if (activeConvId && !/Eligibility check failed|Verify your account/i.test(msg)) {
            await this.store.setAntigravityConversationId(chatId, null);
            activeConvId = null;
            try {
              parsed = await runWithModel(null);
              break;
            } catch (freshErr) {
              const freshMsg = (freshErr as Error).message || '';
              if (isAgyQuotaExhaustedError(freshMsg)) {
                markAgyPoolQuotaExhausted(pool, 30 * 60 * 1000);
                lastErr = freshErr;
                continue;
              }
              throw freshErr;
            }
          }
          throw firstErr;
        }
      }

      if (!parsed) {
        throw lastErr ?? new Error('Antigravity CLI không phản hồi được trên mọi pool model.');
      }

      const convId = parsed.conversation_id || activeConvId || '';
      if (convId && convId !== existingConvId) {
        await this.store.setAntigravityConversationId(chatId, convId);
      }

      // Reload state.json & live cron schedule in case Antigravity ran `pnpm fanpage:cli ...`
      this.store.reloadFromDisk();
      reloadScheduleFromEnv(this.config);
      const newDrafts = this.store
        .listDrafts()
        .filter((d) => !beforeDraftIds.has(d.id));

      const rawResponse = parsed.response?.trim() || 'Đã xử lý xong rồi nha ông!';
      const { cleanReply, mediaFiles, directives, draftMeta } =
        extractBridgeDirectivesAndCleanReply(rawResponse, this.config.paths.repoRoot);

      // Also collect media files from any newly created drafts not already extracted
      const allMedia = new Set(mediaFiles);
      for (const d of newDrafts) {
        for (const p of d.mediaPaths) {
          if (isSafeMediaFile(p, this.config.paths.repoRoot)) {
            allMedia.add(path.resolve(p));
          }
        }
      }

      return {
        conversationId: convId,
        replyText: cleanReply || 'Xong rồi nha ông — xem ảnh phía trên nhé!',
        mediaFiles: [...allMedia],
        newDrafts,
        directives,
        draftMeta,
        durationSeconds: parsed.duration_seconds,
      };
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
    }
  }
}
