import fs from 'node:fs';
import path from 'node:path';
import type { YuxivoSocialAgent } from '../agent/social-agent.js';
import type { ApprovalChannel } from '../channels/approval-channel.js';
import type { BotConfig } from '../config/env.js';
import {
  extractFirstUrl,
  isAuthorizedTelegramChat,
  sanitizeSlug,
} from '../core/security.js';
import type { PostDraft } from '../core/types.js';
import type { FanpageOrchestrator } from '../workflows/orchestrator.js';
import { computeNextGoldenSlotIso } from '../workflows/scheduler.js';

interface TelegramUser {
  id: number;
  first_name?: string;
  username?: string;
}

interface TelegramVideo {
  file_id: string;
  file_name?: string;
  duration?: number;
  file_size?: number;
}

interface TelegramMessage {
  message_id: number;
  chat: { id: number; type: string };
  from?: TelegramUser;
  text?: string;
  caption?: string;
  video?: TelegramVideo;
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
}

interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 3)}...`;
}

function formatFormatBadge(format: PostDraft['format']): string {
  const map: Record<PostDraft['format'], string> = {
    manga: '🎨 Yuxivo Manga AI 4 khung',
    vocab: '📘 Card Từ Vựng HSK',
    grammar: '📐 Infographic Ngữ Pháp',
    quiz: '🧠 Mini Quiz Tương Tác',
    'chinese-reel': '🎬 Reels Video Trung Quốc (Sub 3 dòng)',
    'vocab-reel': '🎞️ Reels Slide Từ Vựng 9:16',
    'vocab-meme-reel': '🤣 Reels Mở Rộng Từ Vựng + Meme (2 Giọng Nữ/Nam)',
    'listening-reel': '🎧 Reels Luyện Nghe 30s HSK (Giấy Nhăn + Sóng Âm)',
    'story-reel': '🎙️ Podcast Gấu & Vịt hài hước (2 giọng + tiếng cười + SFX)',
    'slang-trap': '😂 Ảnh Cú lừa thanh điệu & Tiếng lóng Douyin',
    'hanzi-story': '✍️ Ảnh Chiết tự nhớ Chữ Hán siêu tốc',
    'native-reel': '🔥 Reels Sách giáo khoa vs. Bản xứ',
    'reflex-reel': '⚡ Reels Thử thách Phản xạ 3 giây',
  };
  return map[format] ?? format;
}

export class TelegramApprovalBot implements ApprovalChannel {
  readonly channelName = 'telegram';
  private readonly apiBase: string;
  private running = false;

  constructor(
    private readonly config: BotConfig,
    private readonly orchestrator: FanpageOrchestrator,
    private readonly agent: YuxivoSocialAgent,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.apiBase = `https://api.telegram.org/bot${config.telegram.botToken}`;
  }

  isConfigured(): boolean {
    return this.config.telegram.isConfigured;
  }

  private async callApi<T>(
    method: string,
    body?: Record<string, unknown> | FormData,
  ): Promise<T> {
    const isForm = body instanceof FormData;
    const res = await this.fetchImpl(`${this.apiBase}/${method}`, {
      method: 'POST',
      ...(isForm
        ? { body }
        : body
          ? {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            }
          : {}),
    });
    const json = (await res.json()) as {
      ok: boolean;
      result?: T;
      description?: string;
    };
    if (!res.ok || !json.ok) {
      throw new Error(`Telegram ${method} lỗi: ${json.description || res.statusText}`);
    }
    return json.result as T;
  }

  async sendMessageReturnId(
    chatId: string | number,
    text: string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<number> {
    const msg = await this.callApi<TelegramMessage>('sendMessage', {
      chat_id: chatId,
      text: truncateText(text, 4000),
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
    return msg.message_id;
  }

  async sendText(
    chatId: string | number,
    text: string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<void> {
    await this.sendMessageReturnId(chatId, text, replyMarkup);
  }

  async broadcastText(text: string): Promise<void> {
    for (const chatId of this.config.telegram.adminChatIds) {
      try {
        await this.sendText(chatId, text);
      } catch (err) {
        console.warn(
          `[TelegramBot] Không gửi được thông báo tới chat ${chatId}: ${(err as Error).message}`,
        );
      }
    }
  }

  private buildApprovalKeyboard(draftId: string): Record<string, unknown> {
    return {
      inline_keyboard: [
        [
          { text: '✅ Đăng ngay lên Page', callback_data: `pub:${draftId}` },
          { text: '🌟 Hẹn giờ vàng tiếp', callback_data: `schgold:${draftId}` },
        ],
        [
          { text: '📅 Hẹn +2 tiếng', callback_data: `sch2h:${draftId}` },
          { text: '✏️ Sửa caption', callback_data: `edit:${draftId}` },
        ],
        [
          { text: '🔄 Tạo bản khác', callback_data: `regen:${draftId}` },
          { text: '🗑️ Bỏ qua', callback_data: `rej:${draftId}` },
        ],
      ],
    };
  }

  /**
   * Sends a rich photo/video preview of a draft + full caption + one-tap approval buttons.
   */
  async sendDraftForApproval(
    draft: PostDraft,
    targetChatId?: string | number,
  ): Promise<void> {
    const chatIds = targetChatId
      ? [String(targetChatId)]
      : [...this.config.telegram.adminChatIds];

    if (chatIds.length === 0) {
      console.warn(
        '[TelegramBot] Chưa có TELEGRAM_ADMIN_CHAT_IDS — không thể gửi preview duyệt bài.',
      );
      return;
    }

    const headerLines = [
      `📌 ${formatFormatBadge(draft.format)}`,
      `🆔 ID: ${draft.id}`,
      `🏷️ ${draft.title}`,
      draft.aiQualityScore
        ? `⭐ AI Critic: ${draft.aiQualityScore}/10${draft.aiReviewNotes ? ` — ${draft.aiReviewNotes}` : ''}`
        : '',
    ].filter(Boolean);

    const mediaCaption = truncateText(
      `${headerLines.join('\n')}\n\n${draft.caption}`,
      1000,
    );
    const keyboard = this.buildApprovalKeyboard(draft.id);
    const primaryMedia = draft.mediaPaths[0];

    for (const chatId of chatIds) {
      try {
        let messageId: number;
        if (primaryMedia && fs.existsSync(primaryMedia)) {
          const bytes = fs.readFileSync(primaryMedia);
          const form = new FormData();
          form.append('chat_id', chatId);
          form.append('caption', mediaCaption);
          form.append('reply_markup', JSON.stringify(keyboard));

          if (draft.mediaType === 'reel') {
            form.append(
              'video',
              new Blob([bytes], { type: 'video/mp4' }),
              path.basename(primaryMedia),
            );
            form.append('supports_streaming', 'true');
            const sent = await this.callApi<TelegramMessage>('sendVideo', form);
            messageId = sent.message_id;
          } else {
            form.append(
              'photo',
              new Blob([bytes], { type: 'image/png' }),
              path.basename(primaryMedia),
            );
            const sent = await this.callApi<TelegramMessage>('sendPhoto', form);
            messageId = sent.message_id;
          }
        } else {
          messageId = await this.sendMessageReturnId(chatId, mediaCaption, keyboard);
        }

        // If full caption exceeded Telegram's 1024-char media caption cap, send full caption right below
        if (draft.caption.length > 700 || draft.firstComment) {
          const extra = [
            `📝 FULL CAPTION (${draft.id}):`,
            draft.caption,
            draft.firstComment ? `\n💬 FIRST COMMENT TỰ ĐỘNG:\n${draft.firstComment}` : '',
          ]
            .filter(Boolean)
            .join('\n');
          await this.sendText(chatId, extra);
        }

        await this.orchestrator.store.updateDraft(draft.id, {
          telegramChatId: chatId,
          telegramMessageId: messageId,
        });
      } catch (err) {
        console.error(
          `[TelegramBot] Không gửi được preview tới chat ${chatId}: ${(err as Error).message}`,
        );
      }
    }
  }

  private async downloadTelegramFile(fileId: string, outPath: string): Promise<string> {
    const fileInfo = await this.callApi<{ file_path?: string }>('getFile', {
      file_id: fileId,
    });
    if (!fileInfo.file_path) {
      throw new Error('Telegram không trả về đường dẫn tải file (file có thể > 20MB).');
    }
    const url = `https://api.telegram.org/file/bot${this.config.telegram.botToken}/${fileInfo.file_path}`;
    const res = await this.fetchImpl(url);
    if (!res.ok) {
      throw new Error(`Không tải được video từ Telegram (HTTP ${res.status}).`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buf);
    return outPath;
  }

  private helpMessage(): string {
    return [
      `🐼 TRỢ LÝ AI QUẢN LÝ FANPAGE ${this.config.brand.name.toUpperCase()}`,
      '',
      '🤖 Ra lệnh tự do cho AI Agent:',
      '• /agent <yêu cầu> — VD: /agent vẽ tập manga Yuxivo đi gọi trà sữa dạy từ 少糖去冰',
      '• /agent tự lên 1 bài đăng cuốn hút cho tối nay',
      '',
      '🎨 Tạo nhanh từng định dạng:',
      '• /daily — Tạo trọn bộ 3 bài cả ngày (Sáng Manga Yuxivo + Trưa Quiz + Tối AI Agent)',
      '• /manga [chủ đề] — Truyện tranh AI 4 khung linh vật Yuxivo',
      '• /vocab [1-6] — Card ảnh từ vựng HSK',
      '• /grammar — Infographic ngữ pháp',
      '• /quiz [1-6] — Mini Quiz kéo comment',
      '• /vreel [1-6] — Reels slide từ vựng 9:16',
      '',
      '🎬 Edit Video Trung Quốc thành Facebook Reels:',
      '• Chỉ cần DÁN LINK video Trung Quốc (Douyin/Bilibili/YouTube/TikTok) vào chat này!',
      '• HOẶC gửi trực tiếp file video MP4 vào chat này — bot tự nghe, tạo sub 3 dòng Hán–Pinyin–Việt, đóng khung 9:16 + logo Yuxivo!',
      '',
      '📋 Quản lý hàng đợi & kênh nguồn:',
      '• /queue — Xem các bài đang chờ duyệt / hẹn giờ',
      '• /calendar — AI lập lịch đăng 7 ngày',
      '• /watch add <link kênh> | /watch list | /watch scan',
      '• /token — Kiểm tra sức khỏe Facebook Page Token',
      '• /status — Kiểm tra toàn bộ hệ thống',
    ].join('\n');
  }

  async handleMessage(msg: TelegramMessage): Promise<void> {
    const chatId = String(msg.chat.id);
    if (!isAuthorizedTelegramChat(chatId, this.config.telegram.adminChatIds)) {
      await this.sendText(
        chatId,
        `🔒 Tài khoản chưa nằm trong danh sách quản trị Fanpage.\nChat ID của ông là: ${chatId}\nHãy thêm TELEGRAM_ADMIN_CHAT_IDS="${chatId}" vào file .env rồi khởi động lại bot nhé!`,
      );
      return;
    }

    // Check if user is replying with a new caption for an existing draft
    const editingDraftId = this.orchestrator.store.getPendingCaptionEdit(chatId);
    if (editingDraftId && msg.text && !msg.text.startsWith('/')) {
      const updated = await this.orchestrator.store.updateDraft(editingDraftId, {
        caption: msg.text.trim(),
      });
      await this.orchestrator.store.setPendingCaptionEdit(chatId, null);
      if (updated) {
        await this.sendText(chatId, `✅ Đã cập nhật caption cho ${updated.id}! Gửi lại bản preview mới...`);
        await this.sendDraftForApproval(updated, chatId);
      } else {
        await this.sendText(chatId, '❌ Không tìm thấy bản nháp cần sửa.');
      }
      return;
    }

    // Handle direct MP4 video upload/forward -> Chinese Video Reels Studio!
    const incomingVideo =
      msg.video ??
      (msg.document?.mime_type?.startsWith('video/') ? msg.document : undefined);
    if (incomingVideo) {
      await this.sendText(
        chatId,
        '🎬 Đã nhận video! Đang tải về, cho AI nghe bóc băng sub 3 dòng (Hán–Pinyin–Việt) và dựng Reels 9:16 gắn logo Yuxivo... Đợi khoảng 20–60 giây nhé!',
      );
      const localPath = path.join(
        this.config.paths.inboxDir,
        `tg_${Date.now()}_${sanitizeSlug(incomingVideo.file_name || 'clip')}.mp4`,
      );
      try {
        await this.downloadTelegramFile(incomingVideo.file_id, localPath);
        const draft = await this.orchestrator.createChineseVideoReelDraft({
          localVideoPath: localPath,
          hintTitle: msg.caption?.trim() || undefined,
          maxDurationSec: 60,
          agentTrace: ['Nhận video MP4 trực tiếp từ Telegram Admin'],
        });
        await this.sendDraftForApproval(draft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi xử lý video: ${(err as Error).message}`);
      }
      return;
    }

    const text = (msg.text || msg.caption || '').trim();
    if (!text) return;

    if (text === '/start' || text === '/help') {
      await this.sendText(chatId, this.helpMessage());
      return;
    }

    if (text === '/status') {
      const stats = this.orchestrator.hsk.getStats();
      const pending = this.orchestrator.store.listDrafts('pending_approval').length;
      const published = this.orchestrator.store.listDrafts('published').length;
      await this.sendText(
        chatId,
        [
          `📊 TRẠNG THÁI HỆ THỐNG ${this.config.brand.name.toUpperCase()} BOT`,
          `• Gemini AI & Manga Art: ${this.config.gemini.isConfigured ? '✅ Sẵn sàng' : '⚠️ Chưa có GEMINI_API_KEY (chạy chế độ offline)'}`,
          `• Facebook Page API: ${this.config.facebook.isConfigured ? `✅ Page ${this.config.facebook.pageId}` : '⚠️ Chưa cấu hình (chạy pnpm fanpage:token)'}`,
          `• Kho dữ liệu thật: ${stats.totalVocab} từ HSK + ${stats.totalGrammar} mẫu ngữ pháp`,
          `• Bản nháp chờ duyệt: ${pending} | Đã đăng: ${published}`,
          `• Lịch tự động (${this.config.scheduler.timezone}): ${this.config.scheduler.dailySlots.map((s) => s.raw).join(', ') || 'Tắt'}`,
        ].join('\n'),
      );
      return;
    }

    if (text === '/token') {
      const info = await this.orchestrator.facebook.inspectToken();
      await this.sendText(
        chatId,
        info.isValid
          ? `✅ Facebook Page Token hợp lệ!\n• Fanpage: ${info.pageName || this.config.facebook.pageId}\n• Thời hạn: ${info.neverExpires ? '♾️ Vĩnh viễn (không hết hạn)' : new Date(info.expiresAt * 1000).toISOString()}\n• Quyền: ${info.scopes.join(', ') || 'đã kết nối'}`
          : `⚠️ Token chưa sẵn sàng: ${info.errorMessage || 'Không hợp lệ'}\n👉 Chạy lệnh \`pnpm fanpage:token\` trên máy để đổi lấy Page Token vĩnh viễn!`,
      );
      return;
    }

    if (text === '/queue') {
      const pending = this.orchestrator.store.listDrafts('pending_approval').slice(0, 8);
      const scheduled = this.orchestrator.store.listDrafts('scheduled').slice(0, 5);
      if (pending.length === 0 && scheduled.length === 0) {
        await this.sendText(chatId, '📭 Hàng đợi đang trống! Gõ /manga hoặc /agent để tạo bài mới nhé.');
        return;
      }
      const lines = ['📋 HÀNG ĐỢI FANPAGE:'];
      if (pending.length > 0) {
        lines.push('\n⏳ Chờ duyệt:');
        for (const d of pending) {
          lines.push(`• [${d.id}] (${d.format}) ${d.title}`);
        }
      }
      if (scheduled.length > 0) {
        lines.push('\n📅 Đã hẹn giờ:');
        for (const d of scheduled) {
          lines.push(`• [${d.id}] ${d.title} → ${d.scheduledFor}`);
        }
      }
      await this.sendText(chatId, lines.join('\n'));
      return;
    }

    if (text === '/calendar') {
      await this.sendText(chatId, '🗓️ AI Agent đang lên kế hoạch nội dung 7 ngày cho Fanpage Yuxivo...');
      const plan = await this.orchestrator.generateWeeklyCalendar();
      const formatted = plan
        .map(
          (item) =>
            `• ${item.day} (${item.timeSlot}) [${item.format.toUpperCase()}]: ${item.topicVi}\n   Hook: ${item.hookIdea}`,
        )
        .join('\n');
      await this.sendText(chatId, `🗓️ LỊCH NỘI DUNG 7 NGÀY ĐỀ XUẤT:\n\n${formatted}`);
      return;
    }

    if (text.startsWith('/watch')) {
      const parts = text.split(/\s+/);
      const sub = parts[1]?.toLowerCase();
      if (sub === 'add' && parts[2]) {
        const url = extractFirstUrl(parts[2]);
        if (!url) {
          await this.sendText(chatId, '❌ Link không hợp lệ. VD: /watch add https://www.youtube.com/@channel/shorts');
          return;
        }
        const label = parts.slice(3).join(' ') || new URL(url).hostname;
        const added = await this.orchestrator.store.addWatchlistSource(url, label);
        await this.sendText(chatId, `✅ Đã thêm kênh nguồn theo dõi: ${added.label} (${added.id})`);
        return;
      }
      if (sub === 'scan') {
        await this.sendText(chatId, '🔍 Đang quét các kênh nguồn video Trung Quốc để tạo Reels mới...');
        const drafts = await this.orchestrator.scanWatchlistAndCreateDrafts(1);
        if (drafts.length === 0) {
          await this.sendText(chatId, '👌 Không có video mới nào chưa xử lý trong watchlist.');
          return;
        }
        for (const d of drafts) await this.sendDraftForApproval(d, chatId);
        return;
      }
      const list = this.orchestrator.store.listWatchlist();
      await this.sendText(
        chatId,
        list.length === 0
          ? '📭 Chưa có kênh nguồn nào. Thêm bằng: /watch add <URL kênh YouTube/Bilibili> <Tên>'
          : `📺 DANH SÁCH KÊNH NGUỒN:\n${list.map((w) => `• [${w.id}] ${w.label}: ${w.url} (đã xử lý ${w.processedVideoIds.length})`).join('\n')}`,
      );
      return;
    }

    if (text.startsWith('/daily')) {
      await this.sendText(
        chatId,
        '🌅 Đang chạy combo tạo bài trọn ngày (08:00 Manga Yuxivo + 12:00 Mini Quiz + 19:30 AI Agent)... Sẽ gửi từng preview sang cho ông bấm duyệt/hẹn giờ vàng!',
      );
      try {
        const mangaDraft = await this.orchestrator.createMangaDraft();
        await this.sendDraftForApproval(mangaDraft, chatId);

        const quizDraft = await this.orchestrator.createQuizDraft();
        await this.sendDraftForApproval(quizDraft, chatId);

        const agentRes = await this.agent.run(
          'Tạo 1 bài đăng thật cuốn hút cho khung giờ tối 19:30 (ưu tiên đổi gió giữa Từ vựng HSK, Ngữ pháp, Vocab Reel hoặc Manga Yuxivo).',
        );
        for (const d of agentRes.createdDrafts) {
          await this.sendDraftForApproval(d, chatId);
        }
        await this.sendText(chatId, '✅ Đã gửi đủ combo bài cả ngày! Ông chỉ cần bấm "🌟 Hẹn giờ vàng tiếp" trên từng bài là xong lịch hôm nay.');
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi chạy /daily: ${(err as Error).message}`);
      }
      return;
    }

    if (text.startsWith('/agent')) {
      const prompt =
        text.replace(/^\/agent\s*/i, '').trim() ||
        'Hãy xem lịch sử bài đăng gần đây và tự sáng tạo 1 bài đăng thật hấp dẫn (ưu tiên Manga linh vật Yuxivo hoặc nội dung chưa đăng gần đây) cho Fanpage.';
      await this.sendText(chatId, `🤖 Yuxivo AI Agent đang suy nghĩ & thực thi:\n"${prompt}"\n⏳ Vui lòng đợi...`);
      try {
        const res = await this.agent.run(prompt);
        await this.sendText(
          chatId,
          `🤖 BÁO CÁO AI AGENT:\n${res.summaryVi}\n\n🔎 Các bước đã chạy:\n${res.trace.join('\n')}`,
        );
        for (const draft of res.createdDrafts) {
          await this.sendDraftForApproval(draft, chatId);
        }
      } catch (err) {
        await this.sendText(chatId, `❌ AI Agent gặp lỗi: ${(err as Error).message}`);
      }
      return;
    }

    if (text.startsWith('/manga')) {
      const topicHint = text.replace(/^\/manga\s*/i, '').trim() || undefined;
      await this.sendText(
        chatId,
        `🎨 Đang viết kịch bản Manga 4 khung linh vật Yuxivo${topicHint ? ` (${topicHint})` : ''} và vẽ 4 khung tranh AI... Đợi 15–45 giây nhé!`,
      );
      try {
        const draft = await this.orchestrator.createMangaDraft({ topicHint });
        await this.sendDraftForApproval(draft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi tạo Manga: ${(err as Error).message}`);
      }
      return;
    }

    if (text.startsWith('/vocab')) {
      const level = Number(text.split(/\s+/)[1]) || undefined;
      await this.sendText(chatId, '📘 Đang tạo Flashcard từ vựng HSK mang thương hiệu Yuxivo...');
      const draft = await this.orchestrator.createVocabDraft({ hskLevel: level });
      await this.sendDraftForApproval(draft, chatId);
      return;
    }

    if (text.startsWith('/grammar')) {
      await this.sendText(chatId, '📐 Đang tạo Infographic ngữ pháp HSK...');
      const draft = await this.orchestrator.createGrammarDraft();
      await this.sendDraftForApproval(draft, chatId);
      return;
    }

    if (text.startsWith('/quiz')) {
      const level = Number(text.split(/\s+/)[1]) || 1;
      await this.sendText(chatId, '🧠 Đang tạo Mini Quiz tương tác HSK...');
      const draft = await this.orchestrator.createQuizDraft({ hskLevel: level });
      await this.sendDraftForApproval(draft, chatId);
      return;
    }

    if (text.startsWith('/vreel')) {
      const level = Number(text.split(/\s+/)[1]) || 1;
      await this.sendText(chatId, '🎞️ Đang dựng Vocab Motion Reel 9:16 bằng FFmpeg...');
      const draft = await this.orchestrator.createVocabReelDraft({ hskLevel: level });
      await this.sendDraftForApproval(draft, chatId);
      return;
    }

    // Auto-detect any pasted Chinese video URL (even embedded inside Douyin/Xiaohongshu share text!)
    const extractedUrl = extractFirstUrl(text);
    if (extractedUrl) {
      await this.sendText(
        chatId,
        `🎬 Đã bắt được link video:\n${extractedUrl}\n⏳ Đang tải về, AI bóc băng tạo sub 3 dòng (Hán–Pinyin–Việt) và dựng Facebook Reels 9:16...`,
      );
      try {
        const draft = await this.orchestrator.createChineseVideoReelDraft({
          sourceUrl: extractedUrl,
          maxDurationSec: 60,
          agentTrace: [`Nhận link video từ Telegram: ${extractedUrl}`],
        });
        await this.sendDraftForApproval(draft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ ${String((err as Error).message)}`);
      }
      return;
    }

    await this.sendText(
      chatId,
      '💡 Ông có thể dán trực tiếp link video Trung Quốc, gửi file MP4, gõ /manga, hoặc chat trực tiếp với AI Agent bằng `/agent <yêu cầu>` nhé! Gõ /help để xem tất cả lệnh.',
    );
  }

  async handleCallback(cb: TelegramCallbackQuery): Promise<void> {
    const chatId = cb.message ? String(cb.message.chat.id) : String(cb.from.id);
    if (!isAuthorizedTelegramChat(chatId, this.config.telegram.adminChatIds)) {
      await this.callApi('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: 'Không có quyền quản trị.',
        show_alert: true,
      });
      return;
    }

    const data = cb.data || '';
    const [action, draftId] = data.split(':');
    if (!action || !draftId) return;

    await this.callApi('answerCallbackQuery', {
      callback_query_id: cb.id,
      text: 'Đang xử lý...',
    });

    const draft = this.orchestrator.store.getDraft(draftId);
    if (!draft) {
      await this.sendText(chatId, `❌ Không tìm thấy bản nháp ${draftId}.`);
      return;
    }

    try {
      if (action === 'pub') {
        await this.sendText(chatId, `🚀 Đang đăng "${draft.title}" lên Facebook Page...`);
        const { result } = await this.orchestrator.publishDraft(draftId);
        await this.sendText(
          chatId,
          `🎉 ĐÃ ĐĂNG THÀNH CÔNG LÊN FANPAGE!\n🔗 Link: ${result.permalink}\n🆔 Post ID: ${result.postId}`,
        );
      } else if (action === 'schgold') {
        const nextGoldenIso = computeNextGoldenSlotIso(this.config.scheduler.dailySlots);
        await this.sendText(
          chatId,
          `🌟 Đang hẹn giờ đăng "${draft.title}" vào khung giờ vàng tiếp theo (${nextGoldenIso})...`,
        );
        const { result } = await this.orchestrator.publishDraft(draftId, nextGoldenIso);
        await this.sendText(
          chatId,
          `✅ ĐÃ HẸN GIỜ VÀNG TRÊN FACEBOOK!\n⏰ Dự kiến: ${result.scheduledFor}\n🆔 Post ID: ${result.postId}`,
        );
      } else if (action === 'sch2h') {
        const twoHoursLater = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
        await this.sendText(chatId, `📅 Đang hẹn giờ đăng "${draft.title}" sau 2 tiếng trên Facebook...`);
        const { result } = await this.orchestrator.publishDraft(draftId, twoHoursLater);
        await this.sendText(
          chatId,
          `✅ ĐÃ HẸN GIỜ ĐĂNG TRÊN FACEBOOK!\n⏰ Dự kiến: ${result.scheduledFor}\n🆔 Post ID: ${result.postId}`,
        );
      } else if (action === 'edit') {
        await this.orchestrator.store.setPendingCaptionEdit(chatId, draftId);
        await this.sendText(
          chatId,
          `✏️ Hãy nhắn gửi nội dung CAPTION MỚI cho bản nháp ${draftId} ngay bây giờ (tin nhắn tiếp theo của ông sẽ thay thế caption cũ):`,
        );
      } else if (action === 'regen') {
        await this.sendText(chatId, `🔄 Đang tạo lại một phiên bản mới cho định dạng "${draft.format}"...`);
        await this.orchestrator.store.updateDraft(draftId, { status: 'rejected' });
        let nextDraft: PostDraft;
        if (draft.format === 'manga') nextDraft = await this.orchestrator.createMangaDraft();
        else if (draft.format === 'grammar') nextDraft = await this.orchestrator.createGrammarDraft();
        else if (draft.format === 'quiz') nextDraft = await this.orchestrator.createQuizDraft();
        else if (draft.format === 'vocab-reel') nextDraft = await this.orchestrator.createVocabReelDraft();
        else if (draft.format === 'vocab-meme-reel') nextDraft = await this.orchestrator.createVocabMemeReelDraft();
        else if (draft.format === 'listening-reel') nextDraft = await this.orchestrator.createListeningReelDraft();
        else if (draft.format === 'story-reel') nextDraft = await this.orchestrator.createStoryPodcastReelDraft();
        else if (draft.format === 'chinese-reel') {
          nextDraft = await this.orchestrator.createViralChineseReelDraft({
            excludeUrls: draft.sourceUrl ? [draft.sourceUrl] : undefined,
          });
        } else {
          nextDraft = await this.orchestrator.createVocabDraft();
        }
        await this.sendDraftForApproval(nextDraft, chatId);
      } else if (action === 'rej') {
        await this.orchestrator.store.updateDraft(draftId, { status: 'rejected' });
        await this.sendText(chatId, `🗑️ Đã bỏ qua bản nháp "${draft.title}" (${draftId}).`);
      }
    } catch (err) {
      await this.sendText(chatId, `❌ Thao tác thất bại: ${(err as Error).message}`);
    }
  }

  async startPolling(): Promise<void> {
    if (!this.config.telegram.isConfigured) {
      throw new Error(
        'Chưa cấu hình TELEGRAM_BOT_TOKEN trong .env. Tạo bot qua @BotFather rồi điền token vào .env nhé!',
      );
    }
    this.running = true;
    const me = await this.callApi<{ username?: string; first_name?: string }>('getMe');
    console.log(
      `🤖 Telegram Bot @${me.username || me.first_name} đã online! Admin Chat IDs: ${
        [...this.config.telegram.adminChatIds].join(', ') || '(CHƯA CẤU HÌNH — hãy nhắn /start cho bot để lấy Chat ID)'
      }`,
    );

    let offset = this.orchestrator.store.getTelegramOffset();

    while (this.running) {
      try {
        const updates = await this.callApi<TelegramUpdate[]>('getUpdates', {
          offset,
          timeout: 25,
          allowed_updates: ['message', 'callback_query'],
        });
        for (const upd of updates) {
          offset = upd.update_id + 1;
          await this.orchestrator.store.setTelegramOffset(offset);
          if (upd.message) {
            await this.handleMessage(upd.message);
          } else if (upd.callback_query) {
            await this.handleCallback(upd.callback_query);
          }
        }
      } catch (err) {
        if (!this.running) break;
        console.warn(`[TelegramBot] Polling retry in 4s: ${(err as Error).message}`);
        await new Promise((r) => setTimeout(r, 4000));
      }
    }
  }

  stop(): void {
    this.running = false;
  }
}
