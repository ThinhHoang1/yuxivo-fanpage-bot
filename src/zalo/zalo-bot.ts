import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  AntigravityHarnessBridge,
  type BridgeDirective,
} from '../agent/antigravity-bridge.js';

const execFileAsync = promisify(execFile);
import type { YuxivoSocialAgent } from '../agent/social-agent.js';
import type { ApprovalChannel, MediaPreviewServer } from '../channels/approval-channel.js';
import type { BotConfig } from '../config/env.js';
import {
  assertSafePublicUrl,
  extractFirstUrl,
  isAuthorizedTelegramChat,
  sanitizeSlug,
} from '../core/security.js';
import type { PostDraft } from '../core/types.js';
import type { FanpageOrchestrator } from '../workflows/orchestrator.js';
import { computeNextGoldenSlotIso } from '../workflows/scheduler.js';
import {
  addScheduleSlot,
  clearScheduleSlots,
  describeScheduleVi,
  reloadScheduleFromEnv,
  removeScheduleSlot,
  setAutoPublishMode,
  setScheduleSlots,
} from '../workflows/cron-manager.js';
import { PublicMediaHost } from '../media/public-media-host.js';

export interface ZaloUpdatePayload {
  event_name?: string;
  message?: {
    message_id?: string;
    msg_id?: string;
    date?: number;
    message_type?: string;
    text?: string;
    caption?: string;
    photo?: string | { url?: string; photo_url?: string; caption?: string };
    photo_url?: string;
    image?: string | { url?: string; photo_url?: string; file_id?: string; caption?: string };
    video?: string;
    url?: string;
    attachments?: Array<{
      type?: string;
      url?: string;
      payload?: { url?: string; photo_url?: string; thumbnail?: string };
    }>;
    chat?: { id?: string; chat_id?: string; type?: string; chat_type?: string };
    sender?: { id?: string; display_name?: string; is_bot?: boolean };
    from?: { id?: string; display_name?: string; is_bot?: boolean };
  };
  sender?: { id?: string; display_name?: string; is_bot?: boolean };
  chat?: { id?: string; chat_id?: string; type?: string; chat_type?: string };
}

export interface NormalizedZaloMessage {
  messageId: string;
  chatId: string;
  senderId: string;
  senderName: string;
  eventName: string;
  text: string;
  attachmentUrl?: string;
  isVideoAttachment: boolean;
  isImageAttachment: boolean;
}

function findFirstHttpUrl(node: unknown, depth = 0): string | undefined {
  if (depth > 4 || node == null) return undefined;
  if (typeof node === 'string') {
    return /^https?:\/\/\S+/i.test(node.trim()) ? node.trim() : undefined;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findFirstHttpUrl(item, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  if (typeof node === 'object') {
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      if (/avatar|icon|thumb/i.test(key)) continue;
      const found = findFirstHttpUrl(val, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Normalizes incoming Zalo Bot Platform `getUpdates` / Webhook payloads across
 * both documented variants (`result` as single object or array; `chat.id` / `chat.chat_id` at root or under `message`).
 */
export function normalizeZaloUpdates(rawResult: unknown): NormalizedZaloMessage[] {
  if (!rawResult) return [];
  const list: ZaloUpdatePayload[] = Array.isArray(rawResult)
    ? (rawResult as ZaloUpdatePayload[])
    : [rawResult as ZaloUpdatePayload];

  const normalized: NormalizedZaloMessage[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const msg = item.message;
    if (!msg) continue;

    // Ignore bot's own echo messages
    if (item.sender?.is_bot || msg.sender?.is_bot || msg.from?.is_bot) continue;

    const chatId = String(
      item.chat?.id ??
        item.chat?.chat_id ??
        msg.chat?.id ??
        msg.chat?.chat_id ??
        item.sender?.id ??
        msg.sender?.id ??
        msg.from?.id ??
        '',
    ).trim();
    if (!chatId) continue;

    const senderId = String(item.sender?.id ?? msg.sender?.id ?? msg.from?.id ?? chatId).trim();
    const senderName = String(
      item.sender?.display_name ?? msg.sender?.display_name ?? msg.from?.display_name ?? 'Admin',
    );
    const messageId = String(
      msg.message_id ?? msg.msg_id ?? `${chatId}_${msg.date ?? Date.now()}`,
    );
    const eventName = String(item.event_name ?? 'message.text.received');
    const nestedCaption =
      (typeof msg.image === 'object' && msg.image?.caption) ||
      (typeof msg.photo === 'object' && msg.photo?.caption) ||
      '';
    const text = String(msg.text ?? msg.caption ?? nestedCaption ?? '').trim();
    const photoUrl =
      typeof msg.photo === 'string'
        ? msg.photo
        : msg.photo?.photo_url ||
          msg.photo?.url ||
          msg.photo_url ||
          (typeof msg.image === 'string'
            ? msg.image
            : msg.image?.photo_url || msg.image?.url);
    const firstAttachment = Array.isArray(msg.attachments) ? msg.attachments[0] : undefined;
    const attachmentFieldUrl =
      firstAttachment?.payload?.photo_url || firstAttachment?.payload?.url || firstAttachment?.url;
    const attachmentType = String(firstAttachment?.type ?? '').toLowerCase();
    const isMediaEvent = /photo|image|video/i.test(eventName) || /photo|image|video/i.test(String(msg.message_type ?? ''));
    const attachmentUrl =
      msg.video ||
      photoUrl ||
      attachmentFieldUrl ||
      msg.url ||
      (isMediaEvent ? findFirstHttpUrl(msg) : undefined) ||
      undefined;
    const isVideoAttachment = Boolean(
      msg.video ||
        eventName.includes('video') ||
        attachmentType.includes('video') ||
        (attachmentUrl && /\.(mp4|mov|m4v)(\?|$)/i.test(attachmentUrl)),
    );
    const isImageAttachment = Boolean(
      !isVideoAttachment &&
        attachmentUrl &&
        (photoUrl ||
          /photo|image/i.test(eventName) ||
          /photo|image/i.test(String(msg.message_type ?? '')) ||
          /photo|image/i.test(attachmentType) ||
          /\.(jpe?g|png|webp|gif)(\?|$)/i.test(attachmentUrl) ||
          (!msg.text && Boolean(msg.url))),
    );

    normalized.push({
      messageId,
      chatId,
      senderId,
      senderName,
      eventName,
      text,
      attachmentUrl,
      isVideoAttachment,
      isImageAttachment,
    });
  }
  return normalized;
}

function truncateZalo(text: string, maxLen = 1950): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 3)}...`;
}

/**
 * Strips Vietnamese diacritics & trailing punctuation for reliable natural-language
 * intent matching (e.g. "Đăng đi!", "Ok đăng luôn", "Hẹn giờ vàng", "Hôm nay mấy giờ đăng?").
 */
export function normalizeVietnameseIntent(input: string): string {
  return input
    .trim()
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[!.,?…~]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Strips raw Markdown formatting (**, *, ###, `, [label](url), ---) before sending to Zalo
 * because Zalo plain chat displays Markdown symbols literally.
 */
export function stripMarkdownForZalo(input: string): string {
  return input
    // Remove fenced code blocks' triple backticks while preserving inner text
    .replace(/```[a-zA-Z0-9_-]*\r?\n?/g, '')
    .replace(/```/g, '')
    // Convert markdown links [label](file:///...) -> label; [label](https://...) -> label (url)
    .replace(/\[([^\]]+)\]\((file:\/\/\/[^)]+)\)/gi, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/gi, '$1 ($2)')
    // Strip markdown headings (#, ##, ###)
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    // Strip horizontal rules (---, ***, ___)
    .replace(/^\s*([-*_])\1{2,}\s*$/gm, '')
    // Strip bold/italic/strikethrough markers
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1$2')
    // Strip inline code backticks
    .replace(/`([^`\n]+)`/g, '$1')
    // Clean unordered list markers at line start to neat bullet dots
    .replace(/^\s*[-*]\s+/gm, '• ')
    // Collapse excess blank lines
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function formatBadge(format: PostDraft['format']): string {
  const map: Record<PostDraft['format'], string> = {
    manga: '🎨 Truyện Tranh 3 Khung Gấu & Vịt',
    vocab: '📘 Card Từ Vựng HSK',
    grammar: '📐 Infographic Ngữ Pháp',
    quiz: '🧠 Mini Quiz Tương Tác',
    'slang-trap': '😂 Cú Lừa Thanh Điệu & Tiếng Lóng Douyin',
    'hanzi-story': '✍️ Chiết Tự Nhớ Chữ Hán Siêu Tốc',
    'chinese-reel': '🎬 Reels Video Trung Quốc (Sub 3 dòng)',
    'vocab-reel': '🎞️ Reels Slide Từ Vựng 9:16',
    'vocab-meme-reel': '📘 Reels 8 Từ Vựng Trực Quan (AI Vision + 2 Giọng)',
    'listening-reel': '🎧 Reels Luyện Nghe 30s HSK (Giấy Nhăn + Sóng Âm)',
    'story-reel': '🎙️ Podcast Gấu & Vịt Hài Hước (2 Giọng + Tiếng Cười + SFX)',
    'native-reel': '🔥 Reels Sách Giáo Khoa vs. Bản Xứ (2 Giọng + SFX)',
    'reflex-reel': '⚡ Reels Thử Thách Phản Xạ 3 Giây (Tick + DING)',
  };
  return map[format] ?? format;
}

interface ActiveJobProgress {
  label: string;
  stage: string;
  startedAt: number;
}

/**
 * Zalo Bot Platform client & interactive Fanpage Approval Bot.
 * Connects to `https://bot-api.zaloplatforms.com/bot{ZALO_BOT_TOKEN}/{method}`
 * using standard JSON POST requests and long-polling (`getUpdates`).
 */
export class ZaloApprovalBot implements ApprovalChannel {
  readonly channelName = 'zalo';
  private readonly apiBase: string;
  private readonly publicMedia: PublicMediaHost;
  private readonly agyBridge: AntigravityHarnessBridge;
  private running = false;
  private readonly seenMessageIds = new Set<string>();
  private readonly activeHeavyJobs = new Map<string, string>();
  private readonly activeJobStates = new Map<string, ActiveJobProgress>();
  private agyBridgeQuotaUntilMs = 0;

  private setJobProgress(chatId: string, label: string, stage: string): void {
    const existing = this.activeJobStates.get(chatId);
    this.activeJobStates.set(chatId, {
      label,
      stage,
      startedAt: existing?.label === label ? existing.startedAt : Date.now(),
    });
    this.activeHeavyJobs.set(chatId, `${label} — ${stage}`);
  }

  private clearJobProgress(chatId: string): void {
    this.activeJobStates.delete(chatId);
    this.activeHeavyJobs.delete(chatId);
  }

  private restartNotifyFilePath(): string {
    return path.join(this.config.paths.dataDir, 'restart-notify.json');
  }

  private async triggerSelfRestart(chatId: string, afterRun?: string): Promise<void> {
    const notifyPath = this.restartNotifyFilePath();
    fs.mkdirSync(path.dirname(notifyPath), { recursive: true });
    fs.writeFileSync(
      notifyPath,
      JSON.stringify({
        chatId,
        afterRun: afterRun?.trim() || undefined,
        requestedAt: Date.now(),
      }),
      'utf8',
    );
    await this.sendText(
      chatId,
      `🔄 Đang tự khởi động lại Zalo Bot sang bản code mới nhất (mất ~4–5 giây)${
        afterRun ? ` rồi tự chạy ngay "${afterRun}"` : ''
      } — đợi xíu bot tự nhắn báo lại liền nhé!`,
    );

    const scriptPath = path.join(
      this.config.paths.repoRoot,
      'scripts',
      'restart-bot-detached.ps1',
    );
    if (fs.existsSync(scriptPath)) {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
        {
          cwd: this.config.paths.repoRoot,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        },
      );
      child.unref();
    }
  }

  private async consumePendingRestartNotification(): Promise<void> {
    const notifyPath = this.restartNotifyFilePath();
    if (!fs.existsSync(notifyPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(notifyPath, 'utf8')) as {
        chatId?: string;
        afterRun?: string;
        requestedAt?: number;
      };
      fs.unlinkSync(notifyPath);
      if (!raw.chatId) return;
      if (raw.requestedAt && Date.now() - raw.requestedAt > 5 * 60 * 1000) return;

      await this.sendText(
        raw.chatId,
        `🚀 Bot đã tự khởi động lại xong (đang chạy bản code mới nhất)!${
          raw.afterRun ? ` Đang chạy luôn "${raw.afterRun}" gửi bạn xem ngay...` : ''
        }`,
      );

      if (raw.afterRun) {
        const key = raw.afterRun.toLowerCase();
        const dirMap: Record<string, BridgeDirective> = {
          'story-reel': { type: 'run_story_reel' },
          story: { type: 'run_story_reel' },
          podcast: { type: 'run_story_reel' },
          'vocab-meme-reel': { type: 'run_meme_reel' },
          meme: { type: 'run_meme_reel' },
          'listening-reel': { type: 'run_listening_reel', hskLevel: 1 },
          'native-reel': { type: 'run_native_reel', hskLevel: 2 },
          native: { type: 'run_native_reel', hskLevel: 2 },
          'reflex-reel': { type: 'run_reflex_reel', hskLevel: 1 },
          reflex: { type: 'run_reflex_reel', hskLevel: 1 },
          'slang-trap': { type: 'run_slang_trap' },
          slang: { type: 'run_slang_trap' },
          'hanzi-story': { type: 'run_hanzi_story', hskLevel: 1 },
          hanzi: { type: 'run_hanzi_story', hskLevel: 1 },
          manga: { type: 'run_manga' },
        };
        const dir = dirMap[key];
        if (dir) {
          void this.executeBridgeDirectives(raw.chatId, [dir]).catch((err) => {
            console.warn(`[ZaloBot] afterRun ${key} lỗi: ${(err as Error).message}`);
          });
        }
      }
    } catch {
      // ignore malformed restart marker
    }
  }

  constructor(
    private readonly config: BotConfig,
    private readonly orchestrator: FanpageOrchestrator,
    private readonly agent: YuxivoSocialAgent,
    private readonly previewServer?: MediaPreviewServer,
    private readonly fetchImpl: typeof fetch = fetch,
    agyBridge?: AntigravityHarnessBridge,
  ) {
    this.apiBase = `${config.zalo.apiBase}/bot${config.zalo.botToken}`;
    this.publicMedia = new PublicMediaHost(config, previewServer, fetchImpl);
    this.agyBridge =
      agyBridge ?? new AntigravityHarnessBridge(config, orchestrator.store);
  }

  isConfigured(): boolean {
    return this.config.zalo.isConfigured;
  }

  private async callApi<T>(
    method: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const pollTimeoutSec = typeof body?.timeout === 'number' ? body.timeout : 0;
    const reqTimeoutMs = method === 'getUpdates' && pollTimeoutSec > 0
      ? (pollTimeoutSec + 15) * 1000
      : 60_000;
    const res = await this.fetchImpl(`${this.apiBase}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(reqTimeoutMs),
    });

    const text = await res.text();
    let json: { ok?: boolean; result?: T; description?: string; error_code?: number } | null = null;
    try {
      json = JSON.parse(text) as {
        ok?: boolean;
        result?: T;
        description?: string;
        error_code?: number;
      };
    } catch {
      // non-json response
    }

    if (!res.ok || json?.ok === false) {
      const desc = json?.description || text.slice(0, 240) || res.statusText;
      const err = new Error(`Zalo Bot ${method} lỗi: ${desc}`) as Error & {
        statusCode?: number;
      };
      err.statusCode = res.status;
      throw err;
    }

    return (json?.result ?? ({} as T)) as T;
  }

  async getMe(): Promise<{
    id?: string;
    account_name?: string;
    display_name?: string;
    bot_name?: string;
  }> {
    return this.callApi('getMe');
  }

  async sendChatAction(chatId: string, action: 'typing' = 'typing'): Promise<void> {
    try {
      await this.callApi('sendChatAction', { chat_id: chatId, action });
    } catch {
      // non-critical indicator
    }
  }

  async sendText(chatId: string, text: string): Promise<void> {
    const clean = stripMarkdownForZalo(text);
    // Zalo sendMessage max length is 2000 characters; split cleanly if longer
    const maxChunk = 1900;
    if (clean.length <= maxChunk) {
      await this.callApi('sendMessage', {
        chat_id: chatId,
        text: clean,
      });
      return;
    }
    let offset = 0;
    while (offset < clean.length) {
      const slice = clean.slice(offset, offset + maxChunk);
      await this.callApi('sendMessage', {
        chat_id: chatId,
        text: slice,
      });
      offset += maxChunk;
    }
  }

  async broadcastText(text: string): Promise<void> {
    const chatIds = [...this.config.zalo.adminChatIds];
    for (const chatId of chatIds) {
      try {
        await this.sendText(chatId, text);
      } catch (err) {
        console.warn(
          `[ZaloBot] Không gửi được thông báo tới chat ${chatId}: ${(err as Error).message}`,
        );
      }
    }
  }

  async sendPhotoByUrl(
    chatId: string,
    photoUrl: string,
    caption: string,
  ): Promise<void> {
    await this.callApi('sendPhoto', {
      chat_id: chatId,
      photo: photoUrl,
      caption: truncateZalo(stripMarkdownForZalo(caption), 1900),
    });
  }

  /**
   * Sends a draft preview to Zalo admin(s).
   * Automatically resolves a public HTTPS image URL (configured base OR auto-expiring 72h HTTPS host)
   * so Zalo mobile displays the actual Manga / Flashcard image inline via `sendPhoto` (no broken localhost links!).
   */
  async sendDraftForApproval(
    draft: PostDraft,
    targetChatId?: string,
  ): Promise<void> {
    const chatIds = targetChatId
      ? [targetChatId]
      : [...this.config.zalo.adminChatIds];

    if (chatIds.length === 0) {
      console.warn(
        '[ZaloBot] Chưa có ZALO_ADMIN_CHAT_IDS — hãy nhắn /start cho Zalo Bot để lấy Chat ID rồi thêm vào .env.',
      );
      return;
    }

    const primaryMedia = draft.mediaPaths[0];
    const resolvedMedia = primaryMedia
      ? await this.publicMedia.resolvePublicUrl(primaryMedia)
      : null;

    // For Reels MP4, also extract a preview thumbnail frame so Zalo shows an inline visual snapshot!
    let reelThumbUrl: string | null = null;
    if (draft.mediaType === 'reel' && primaryMedia && fs.existsSync(primaryMedia)) {
      const thumbPath = path.join(this.config.paths.tmpDir, `thumb_${Date.now()}.jpg`);
      try {
        await execFileAsync(
          'ffmpeg',
          ['-y', '-ss', '4', '-i', primaryMedia, '-frames:v', '1', '-q:v', '3', thumbPath],
          { shell: false, timeout: 15_000 },
        );
        const uploadedThumb = await this.publicMedia.resolvePublicUrl(thumbPath);
        reelThumbUrl = uploadedThumb?.url ?? null;
      } catch {
        // thumbnail optional
      } finally {
        if (fs.existsSync(thumbPath)) fs.rmSync(thumbPath, { force: true });
      }
    }

    const summaryLines = [
      `📌 ${formatBadge(draft.format)}`,
      `🆔 Mã bài: ${draft.id}`,
      `🏷️ ${draft.title}`,
      draft.aiQualityScore
        ? `⭐ Điểm kiểm duyệt: ${draft.aiQualityScore}/10${draft.aiReviewNotes ? ` (${draft.aiReviewNotes})` : ''}`
        : '',
      draft.mediaType === 'reel' && resolvedMedia
        ? `🎥 Bấm xem full video Reels 9:16 trên điện thoại:\n${resolvedMedia.url}`
        : '',
      draft.mediaType !== 'reel' && resolvedMedia
        ? `🖼️ Link ảnh gốc nét cao: ${resolvedMedia.url}`
        : '',
      '',
      '📝 CAPTION DỰ KIẾN:',
      draft.caption,
      draft.firstComment ? `\n💬 FIRST COMMENT:\n${draft.firstComment}` : '',
      '',
      '⚡ Nhắn tự nhiên (VD: "ok đăng luôn", "hẹn giờ vàng", "sửa caption hài hơn") hoặc gõ nhanh: ok | hen | doi | bo',
    ]
      .filter(Boolean)
      .join('\n');

    for (const chatId of chatIds) {
      // 1. Send inline preview image (auto-retry with alternate HTTPS host if Zalo rejects first host)
      const initialPhoto =
        draft.mediaType !== 'reel' && resolvedMedia
          ? {
              url: resolvedMedia.url,
              provider: resolvedMedia.provider,
              filePath: primaryMedia,
              caption: `${formatBadge(draft.format)} — ${draft.title}`,
            }
          : reelThumbUrl
            ? {
                url: reelThumbUrl,
                provider: undefined,
                filePath: undefined,
                caption: `🎬 Ảnh xem trước Reels — ${draft.title}`,
              }
            : null;

      if (initialPhoto) {
        try {
          await this.sendPhotoByUrl(chatId, initialPhoto.url, initialPhoto.caption);
        } catch (photoErr) {
          console.warn(
            `[ZaloBot] sendPhoto lần 1 thất bại (${(photoErr as Error).message}), thử host dự phòng...`,
          );
          if (initialPhoto.filePath && initialPhoto.provider) {
            try {
              const alt = await this.publicMedia.resolvePublicUrl(initialPhoto.filePath, {
                excludeProviders: [initialPhoto.provider],
              });
              if (alt) {
                await this.sendPhotoByUrl(chatId, alt.url, initialPhoto.caption);
              }
            } catch (retryErr) {
              console.warn(
                `[ZaloBot] Không gửi được ảnh inline tới chat ${chatId}: ${(retryErr as Error).message}`,
              );
            }
          }
        }
      }

      // 2. Always deliver approval text + caption + media link even if inline photo preview failed
      try {
        await this.sendText(chatId, summaryLines);
      } catch (err) {
        console.error(
          `[ZaloBot] Không gửi được tin nhắn duyệt tới Zalo chat ${chatId}: ${(err as Error).message}`,
        );
      }
    }
  }

  private resolveTargetDraft(explicitId?: string): PostDraft | undefined {
    this.orchestrator.store.reloadFromDisk();
    if (explicitId) {
      const exact = this.orchestrator.store.getDraft(explicitId);
      if (exact) return exact;
      // Allow matching short suffix
      return this.orchestrator.store
        .listDrafts()
        .find((d) => d.id.endsWith(explicitId));
    }
    return this.orchestrator.store.listDrafts('pending_approval')[0];
  }

  private async sendMediaFileInline(chatId: string, absPath: string, caption?: string): Promise<void> {
    const resolved = await this.publicMedia.resolvePublicUrl(absPath);
    const ext = path.extname(absPath).toLowerCase();
    if (!resolved) return;

    if (ext === '.mp4') {
      await this.sendText(
        chatId,
        `🎥 Video Reels 9:16 đã sẵn sàng (xem/tải link tạm 72h):\n${resolved.url}`,
      );
    } else {
      await this.sendPhotoByUrl(
        chatId,
        resolved.url,
        caption || `🐼 ${this.config.brand.name} Studio`,
      );
    }
  }

  private async executeCronText(chatId: string, rawArgs: string): Promise<void> {
    const trimmed = rawArgs.trim();
    const tokens = trimmed ? trimmed.split(/\s+/) : [];
    const sub = (tokens[0] || 'show').toLowerCase();
    const argRest = trimmed.replace(/^\S+\s*/, '').trim();

    try {
      if (sub === 'show' || sub === 'list' || sub === 'xem') {
        await this.sendText(
          chatId,
          `${describeScheduleVi(this.config)}\n\n💡 Lệnh nhanh:\n• /cron set 08:00:manga,12:00:viral-reel,19:30:viral-reel\n• /cron add 20:30:viral-reel\n• /cron remove 12:00\n• /cron clear (tắt hết)\n• /cron auto on | off\nHoặc cứ chat tự nhiên: "đặt cron 9h sáng đăng truyện, 8h tối tự đăng video viral"`,
        );
        return;
      }
      if (sub === 'set' || sub === 'dat') {
        const res = setScheduleSlots(this.config, argRest);
        await this.sendText(chatId, res.summaryVi);
        return;
      }
      if (sub === 'add' || sub === 'them') {
        const res = addScheduleSlot(this.config, argRest);
        await this.sendText(chatId, res.summaryVi);
        return;
      }
      if (sub === 'remove' || sub === 'rm' || sub === 'del' || sub === 'xoa') {
        const res = removeScheduleSlot(this.config, argRest);
        await this.sendText(chatId, res.summaryVi);
        return;
      }
      if (sub === 'clear' || sub === 'off' || sub === 'tat') {
        await this.sendText(chatId, clearScheduleSlots(this.config));
        return;
      }
      if (sub === 'auto') {
        const on = ['on', 'bat', 'true'].includes(argRest.toLowerCase());
        const off = ['off', 'tat', 'false'].includes(argRest.toLowerCase());
        if (!on && !off) {
          await this.sendText(chatId, describeScheduleVi(this.config));
        } else {
          await this.sendText(chatId, setAutoPublishMode(this.config, on));
        }
        return;
      }
      if (/^\d{1,2}[:h]/i.test(sub)) {
        const res = setScheduleSlots(this.config, trimmed);
        await this.sendText(chatId, res.summaryVi);
        return;
      }
      await this.sendText(
        chatId,
        `⚠️ Dùng: /cron | /cron set 08:00:manga,12:00:viral-reel,19:30:viral-reel | /cron add 12:00:quiz | /cron remove 12:00 | /cron clear | /cron auto on|off`,
      );
    } catch (err) {
      await this.sendText(chatId, `❌ ${(err as Error).message}`);
    }
  }

  private async publishTargetDraft(
    chatId: string,
    explicitId?: string,
    scheduleMode?: 'now' | 'next_golden' | '2h' | string,
  ): Promise<void> {
    const targetKey = explicitId && explicitId !== 'latest' ? explicitId : undefined;
    const draft = this.resolveTargetDraft(targetKey);
    if (!draft) {
      await this.sendText(
        chatId,
        '📭 Hiện không có bản nháp nào đang chờ duyệt. Gõ /manga, /quiz, /viral hoặc nhờ mình tạo bài mới nhé!',
      );
      return;
    }

    await this.sendChatAction(chatId, 'typing');
    const isScheduled = Boolean(scheduleMode && scheduleMode !== 'now');
    let targetIso: string | undefined;
    if (isScheduled) {
      if (scheduleMode === '2h') {
        targetIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
      } else if (scheduleMode === 'next_golden') {
        targetIso = computeNextGoldenSlotIso(this.config.scheduler.dailySlots);
      } else if (scheduleMode && !Number.isNaN(Date.parse(scheduleMode))) {
        targetIso = new Date(scheduleMode).toISOString();
      } else {
        targetIso = computeNextGoldenSlotIso(this.config.scheduler.dailySlots);
      }
      await this.sendText(chatId, `🌟 Đang hẹn giờ đăng "${draft.title}" lúc ${targetIso}...`);
    } else {
      await this.sendText(chatId, `🚀 Đang đăng "${draft.title}" lên Fanpage Facebook...`);
    }

    try {
      const { result } = await this.orchestrator.publishDraft(draft.id, targetIso);
      if (isScheduled) {
        await this.sendText(
          chatId,
          `✅ ĐÃ HẸN GIỜ ĐĂNG TRÊN FACEBOOK!\n🏷️ ${draft.title}\n⏰ Dự kiến: ${result.scheduledFor}\n🆔 Post ID: ${result.postId}`,
        );
      } else {
        const channelNote =
          result.publishChannel === 'video'
            ? '📹 Cổng: Facebook Page Video (>90s, không bị giới hạn 90s Reels)'
            : result.publishChannel === 'reel'
              ? `🎬 Cổng: Facebook Reels (<=90s • Trạng thái Meta: ${result.verifiedStatus || 'ready'})`
              : '';
        await this.sendText(
          chatId,
          [
            `🎉 ĐÃ ĐĂNG & XÁC NHẬN HIỂN THỊ TRÊN FANPAGE!`,
            `🏷️ ${draft.title}`,
            channelNote,
            `🔗 Link: ${result.permalink}`,
            `🆔 Post ID: ${result.postId}`,
          ]
            .filter(Boolean)
            .join('\n'),
        );
      }
    } catch (err) {
      await this.sendText(chatId, `❌ Đăng bài thất bại: ${(err as Error).message}`);
    }
  }

  private findPublishedDraftByQuery(queryRaw: string): {
    match?: PostDraft;
    candidates: PostDraft[];
  } {
    const published = this.orchestrator.store
      .listDrafts('published')
      .filter((d) => Boolean(d.facebookPostId));
    if (published.length === 0) return { candidates: [] };

    const normText = (s: string): string =>
      s
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/gi, 'd')
        .toLowerCase();

    const qNorm = normText(queryRaw).trim();
    if (!qNorm || /^(latest|moi nhat|vua dang|gan nhat|bai moi nhat|bai vua dang)$/.test(qNorm)) {
      return { match: published[0], candidates: published.slice(0, 5) };
    }

    // Direct match by draftId, Facebook post ID, or permalink substring
    const direct = published.find(
      (d) =>
        d.id.toLowerCase() === qNorm ||
        d.facebookPostId === queryRaw.trim() ||
        (d.facebookPermalink && d.facebookPermalink.includes(queryRaw.trim())),
    );
    if (direct) return { match: direct, candidates: [direct] };

    // Time match e.g. "10:00" or "10h" or "10h00"
    const timeMatch = /\b(\d{1,2})(?::|h)(\d{2})?\b/.exec(qNorm);
    const wantedHour = timeMatch ? Number(timeMatch[1]) : null;
    const wantedMin = timeMatch && timeMatch[2] ? Number(timeMatch[2]) : null;

    const stopWords = new Set([
      'xoa', 'go', 'bo', 'huy', 'bai', 'dang', 'tren', 'facebook', 'fb', 'page', 'fanpage',
      'di', 'giup', 'dum', 'cho', 'tao', 'toi', 'anh', 'em', 'cai', 'nay', 'kia', 'do',
      'vua', 'moi', 'hoi', 'luc', 'nay', 'sang', 'trua', 'chieu', 'toi', 'dem', 've', 'cua',
      'bang', 'chu', 'kieu', 'ma', 'nhe', 'nha', 'ngay', 'luon',
    ]);
    const tokens = qNorm
      .split(/[^a-z0-9\u4e00-\u9fff]+/)
      .filter((t) => t.length >= 2 && !stopWords.has(t));

    const wantsPhoto = /\b(anh|hinh|truyen|card|bang chu|slang|hanzi|chiet tu|quiz)\b/.test(qNorm);
    const wantsVideo = /\b(video|reel|reels|clip|podcast|luyen nghe)\b/.test(qNorm);

    const scored = published
      .map((d, idx) => {
        let score = 0;
        const titleN = normText(d.title || '');
        const capN = normText(d.caption || '');
        const fmtN = normText(d.format || '');
        const rawCombined = `${d.title || ''} ${d.caption || ''}`.toLowerCase();

        if (wantsPhoto && d.mediaType === 'photo') score += 4;
        if (wantsVideo && d.mediaType === 'reel') score += 4;

        if (wantedHour !== null && d.publishedAt) {
          try {
            const parts = new Intl.DateTimeFormat('en-GB', {
              timeZone: this.config.scheduler.timezone,
              hour: '2-digit',
              minute: '2-digit',
              hour12: false,
            }).formatToParts(new Date(d.publishedAt));
            const h = Number(parts.find((p) => p.type === 'hour')?.value ?? -1);
            const m = Number(parts.find((p) => p.type === 'minute')?.value ?? -1);
            if (h === wantedHour) {
              score += wantedMin === null || Math.abs(m - wantedMin) <= 20 ? 10 : 5;
            }
          } catch {
            // ignore date parse error
          }
        }

        for (const tk of tokens) {
          if (titleN.includes(tk) || rawCombined.includes(tk)) score += 6;
          else if (capN.includes(tk)) score += 3;
          else if (fmtN.includes(tk)) score += 4;
        }

        // Small recency tie-breaker
        if (score > 0) score += Math.max(0, 1.5 - idx * 0.1);
        return { draft: d, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);

    if (scored.length === 0) {
      return { candidates: published.slice(0, 5) };
    }
    return {
      match: scored[0].draft,
      candidates: scored.slice(0, 5).map((s) => s.draft),
    };
  }

  private async deleteFacebookPostCommand(chatId: string, rawTarget?: string): Promise<void> {
    this.orchestrator.store.reloadFromDisk();
    const target = (rawTarget || 'latest').trim();
    let fbPostId = '';
    let matchedDraft: PostDraft | undefined;

    if (!target || target === 'latest') {
      matchedDraft = this.orchestrator.store.listDrafts('published')[0];
      fbPostId = matchedDraft?.facebookPostId || '';
    } else if (/^fp_/i.test(target)) {
      matchedDraft = this.orchestrator.store.getDraft(target);
      fbPostId = matchedDraft?.facebookPostId || '';
    } else if (/^\d{8,}(?:_\d{8,})?$/.test(target)) {
      fbPostId = target;
      matchedDraft = this.orchestrator.store
        .listDrafts()
        .find((d) => d.facebookPostId === target || d.facebookPermalink?.includes(target));
    } else {
      const found = this.findPublishedDraftByQuery(target);
      matchedDraft = found.match;
      fbPostId = matchedDraft?.facebookPostId || '';
      if (!fbPostId) {
        const listText = found.candidates
          .map((d, i) => `${i + 1}. [${d.id}] ${d.title} (FB: ${d.facebookPostId})`)
          .join('\n');
        await this.sendText(
          chatId,
          `❌ Không tìm thấy bài đã đăng nào khớp với "${target}".\n\n📋 Các bài đã đăng gần đây:\n${listText || '(trống)'}\n\n👉 Nhắn "/xoa <từ khoá tiêu đề hoặc mã fp_...>" để xoá chính xác nhé!`,
        );
        return;
      }
    }

    if (!fbPostId) {
      await this.sendText(chatId, '❌ Không tìm thấy Facebook Post ID cần xoá.');
      return;
    }

    await this.sendChatAction(chatId, 'typing');
    try {
      const res = await this.orchestrator.facebook.deletePost(fbPostId);
      if (matchedDraft) {
        await this.orchestrator.store.updateDraft(matchedDraft.id, { status: 'rejected' });
      }
      await this.sendText(
        chatId,
        `🗑️ ĐÃ XOÁ BÀI TRÊN FACEBOOK THÀNH CÔNG!\n🆔 Đã xoá ID: ${res.deletedId}${matchedDraft ? `\n🏷️ ${matchedDraft.title}` : ''}`,
      );
    } catch (err) {
      await this.sendText(chatId, `❌ Không xoá được bài ${fbPostId}: ${(err as Error).message}`);
    }
  }

  private async executeBridgeDirectives(
    chatId: string,
    directives: BridgeDirective[],
  ): Promise<void> {
    for (const dir of directives) {
      try {
        if (dir.type === 'cron') {
          await this.executeCronText(chatId, dir.command);
        } else if (dir.type === 'publish') {
          await this.publishTargetDraft(chatId, dir.target, 'now');
        } else if (dir.type === 'schedule') {
          await this.publishTargetDraft(chatId, dir.target, dir.when);
        } else if (dir.type === 'delete_fb') {
          await this.deleteFacebookPostCommand(chatId, dir.target);
        } else if (dir.type === 'run_viral_reel') {
          await this.sendText(
            chatId,
            `🎬 Đang săn FULL video Bilibili triệu view${dir.topic ? ` (${dir.topic})` : ''}, bám phụ đề 3 tầng (v3 0.33s + Neon) & xuất Reels 9:16... Đợi 1–2 phút nha!`,
          );
          const draft = await this.orchestrator.createViralChineseReelDraft({
            topicHint: dir.topic,
          });
          await this.sendDraftForApproval(draft, chatId);
        } else if (dir.type === 'run_meme_reel') {
          await this.sendText(
            chatId,
            `🤣 Đang dựng Reels mở rộng từ gốc${dir.rootChar ? ` "${dir.rootChar}"` : ''} + tìm Meme/GIF hài + thu âm 2 giọng Nữ/Nam... Đợi 20–40 giây nha!`,
          );
          const draft = await this.orchestrator.createVocabMemeReelDraft({
            rootChar: dir.rootChar,
            hskLevel: dir.hskLevel,
          });
          await this.sendDraftForApproval(draft, chatId);
        } else if (dir.type === 'run_listening_reel') {
          await this.sendText(
            chatId,
            `🎧 Đang tạo Reels Luyện nghe 30s HSK ${dir.hskLevel ?? 1}${dir.topic ? ` (${dir.topic})` : ''} kèm sóng âm động & giọng bản xứ... Đợi 20–40 giây nha!`,
          );
          const draft = await this.orchestrator.createListeningReelDraft({
            hskLevel: dir.hskLevel ?? 1,
            topicHint: dir.topic,
          });
          await this.sendDraftForApproval(draft, chatId);
        } else if (dir.type === 'run_story_reel') {
          await this.sendText(
            chatId,
            `📖 Đang dựng Podcast Truyện Trung Quốc (60–80s)${dir.topic ? ` chủ đề "${dir.topic}"` : ''}${dir.bgCategory ? ` trên nền ${dir.bgCategory}` : ''} kèm giọng kể bản xứ + sub 3 tầng 0ms... Đợi 40–70 giây nha!`,
          );
          const draft = await this.orchestrator.createStoryPodcastReelDraft({
            topicHint: dir.topic,
            bgCategory: dir.bgCategory,
            narrator: dir.narrator,
          });
          await this.sendDraftForApproval(draft, chatId);
        } else if (dir.type === 'run_manga') {
          await this.sendText(
            chatId,
            `🎨 Đang vẽ truyện tranh 3 khung chơi chữ tiếng Trung đúng chuẩn style pastel${dir.topic ? ` (${dir.topic})` : ''}... Đợi 25–45 giây nha!`,
          );
          const draft = await this.orchestrator.createMangaDraft({
            topicHint: dir.topic,
          });
          await this.sendDraftForApproval(draft, chatId);
        } else if (dir.type === 'run_daily') {
          await this.sendText(chatId, '🌅 Đang tạo trọn bộ Ảnh + Quiz + FULL Video Reels cả ngày...');
          const manga = await this.orchestrator.createMangaDraft();
          await this.sendDraftForApproval(manga, chatId);
          const quiz = await this.orchestrator.createQuizDraft();
          await this.sendDraftForApproval(quiz, chatId);
          const reel = await this.orchestrator.createViralChineseReelDraft();
          await this.sendDraftForApproval(reel, chatId);
        } else if (dir.type === 'run_quiz') {
          const draft = await this.orchestrator.createQuizDraft({ hskLevel: dir.hskLevel ?? 1 });
          await this.sendDraftForApproval(draft, chatId);
        } else if (dir.type === 'run_vocab') {
          const draft = await this.orchestrator.createVocabDraft({ hskLevel: dir.hskLevel });
          await this.sendDraftForApproval(draft, chatId);
        } else if (dir.type === 'run_grammar') {
          const draft = await this.orchestrator.createGrammarDraft();
          await this.sendDraftForApproval(draft, chatId);
        } else if (dir.type === 'run_slang_trap') {
          this.setJobProgress(chatId, 'Ảnh Cú lừa thanh điệu / Tiếng lóng Douyin', 'Đang tạo kịch bản & vẽ thẻ giấy kem 0 nhãn AI...');
          try {
            const draft = await this.orchestrator.createSlangTrapDraft({ preferMode: dir.preferMode });
            await this.sendDraftForApproval(draft, chatId);
          } finally {
            this.clearJobProgress(chatId);
          }
        } else if (dir.type === 'run_hanzi_story') {
          this.setJobProgress(chatId, 'Ảnh Chiết tự nhớ Chữ Hán', 'Đang tạo bộ chiết tự 3 chữ Hán & vẽ thẻ vector...');
          try {
            const draft = await this.orchestrator.createHanziStoryDraft({ hskLevel: dir.hskLevel });
            await this.sendDraftForApproval(draft, chatId);
          } finally {
            this.clearJobProgress(chatId);
          }
        } else if (dir.type === 'run_native_reel') {
          this.setJobProgress(chatId, 'Reels Sách giáo khoa vs. Bản xứ', 'Đang thu 2 giọng Nam/Nữ + SFX & render GPU...');
          await this.sendText(chatId, '🔥 Đang dựng Reels Sách giáo khoa vs. Người Trung nói thật (2 giọng + SFX + GPU)... Đợi 25–45 giây nha!');
          try {
            const draft = await this.orchestrator.createNativeVsTextbookReelDraft({ hskLevel: dir.hskLevel });
            await this.sendDraftForApproval(draft, chatId);
          } finally {
            this.clearJobProgress(chatId);
          }
        } else if (dir.type === 'run_reflex_reel') {
          this.setJobProgress(chatId, 'Reels Thử thách Phản xạ 3 giây', 'Đang dựng đồng hồ 3-2-1 + tiếng tích tắc/DING + 2 giọng (GPU)...');
          await this.sendText(chatId, '⚡ Đang dựng Reels Thử thách Phản xạ 3 giây (tích tắc + DING + 2 giọng Nam/Nữ)... Đợi 25–45 giây nha!');
          try {
            const draft = await this.orchestrator.createReflexChallengeReelDraft({ hskLevel: dir.hskLevel });
            await this.sendDraftForApproval(draft, chatId);
          } finally {
            this.clearJobProgress(chatId);
          }
        } else if (dir.type === 'restart_bot') {
          await this.triggerSelfRestart(chatId, dir.afterRun);
          return;
        }
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi thực thi tác vụ (${dir.type}): ${(err as Error).message}`);
      }
    }
  }

  private async runAgentMessage(chatId: string, userText: string): Promise<void> {
    await this.sendChatAction(chatId, 'typing');

    if (
      this.config.antigravity.backend === 'antigravity' &&
      Date.now() >= this.agyBridgeQuotaUntilMs
    ) {
      const shortReq = userText.replace(/\s+/g, ' ').trim().slice(0, 65);
      this.setJobProgress(chatId, `Yêu cầu: "${shortReq}"`, 'Antigravity AI toàn quyền đang xử lý / sửa code / chạy lệnh...');
      try {
        const res = await this.agyBridge.sendTurn(chatId, userText, async () => {
          await this.sendChatAction(chatId, 'typing');
        });
        this.setJobProgress(chatId, `Yêu cầu: "${shortReq}"`, 'AI đã xử lý xong, đang gửi kết quả & thực thi tác vụ...');

        // Send any newly created images inline via sendPhoto AND auto-register ad-hoc
        // generated media as a real pending PostDraft so "Đăng đi" / "ok" publishes it immediately!
        for (const mediaPath of res.mediaFiles) {
          try {
            let matchedDraft = res.newDrafts.find((d) =>
              d.mediaPaths.some((p) => path.resolve(p) === path.resolve(mediaPath)),
            );

            if (!matchedDraft && fs.existsSync(mediaPath)) {
              const ext = path.extname(mediaPath).toLowerCase();
              const isVideo = ext === '.mp4';
              const persistedPath = path.join(
                this.config.paths.outputDir,
                `zalo_agent_${Date.now()}_${sanitizeSlug(path.basename(mediaPath, ext))}${ext}`,
              );
              fs.mkdirSync(path.dirname(persistedPath), { recursive: true });
              fs.copyFileSync(mediaPath, persistedPath);

              const cleanBody = stripMarkdownForZalo(res.replyText);
              const fallbackTitle =
                res.draftMeta.title ||
                (isVideo ? 'Reels Tiếng Trung cùng Yuxivo' : 'Bài đăng mới Học Tiếng Trung cùng Yuxivo');
              const fallbackCaption =
                res.draftMeta.caption ||
                cleanBody ||
                `${fallbackTitle}\n\n#HocTiengTrung #Yuxivo #TiengTrungMoiNgay`;

              matchedDraft = await this.orchestrator.store.createDraft({
                format: isVideo ? 'chinese-reel' : /quiz|đố/i.test(fallbackTitle + fallbackCaption) ? 'quiz' : 'manga',
                mediaType: isVideo ? 'reel' : 'photo',
                title: fallbackTitle,
                caption: fallbackCaption,
                firstComment: res.draftMeta.firstComment,
                mediaPaths: [persistedPath],
                status: 'pending_approval',
                aiQualityScore: 9.0,
                aiReviewNotes: 'Tạo trực tiếp qua Zalo AI Agent (sẵn sàng đăng ngay)',
              });
            }

            await this.sendMediaFileInline(
              chatId,
              matchedDraft?.mediaPaths[0] || mediaPath,
              matchedDraft
                ? `🐼 ${formatBadge(matchedDraft.format)}\n${matchedDraft.title} (${matchedDraft.id})`
                : `🐼 ${this.config.brand.name}`,
            );
          } catch (mediaErr) {
            console.warn(
              `[ZaloBot] Không gửi được media ${mediaPath}: ${(mediaErr as Error).message}`,
            );
          }
        }

        if (res.replyText) {
          await this.sendText(chatId, res.replyText);
        }

        // Execute any structured in-process directives emitted by Antigravity (publish/schedule/cron/viral-reel/restart)
        if (res.directives.length > 0) {
          this.setJobProgress(
            chatId,
            `Yêu cầu: "${shortReq}"`,
            `Đang chạy tác vụ: ${res.directives.map((d) => d.type).join(', ')}...`,
          );
          await this.executeBridgeDirectives(chatId, res.directives);
        }
        return;
      } catch (err) {
        const msg = (err as Error).message || '';
        console.warn(
          `[ZaloBot] Antigravity harness lỗi, chuyển sang fallback Gemini Agent: ${msg}`,
        );
        if (/Individual quota reached|RESOURCE_EXHAUSTED/i.test(msg)) {
          this.agyBridgeQuotaUntilMs = Date.now() + 30 * 60 * 1000;
        }
        if (/Eligibility check failed|Verify your account/i.test(msg)) {
          await this.sendText(
            chatId,
            '⚠️ Tài khoản Antigravity trên máy tính vừa yêu cầu xác minh lại Google nên tạm không chat tự do được — bạn vẫn dùng được các lệnh trực tiếp (ok, bo, doi, /story, /native, /reflex, /slang, /hanzi, /cron, /queue) nhé!',
          );
          return;
        }
      } finally {
        this.clearJobProgress(chatId);
      }
    }

    // Fallback: Built-in Gemini Tool-Calling Agent
    const res = await this.agent.chat(chatId, userText);
    for (const draft of res.createdDrafts) {
      await this.sendDraftForApproval(draft, chatId);
    }
    await this.sendText(chatId, res.summaryVi);
  }

  private helpMessage(): string {
    return [
      `🐼 TRỢ LÝ AI FANPAGE ${this.config.brand.name.toUpperCase()} TRÊN ZALO`,
      '',
      '⚡ DUYỆT BÀI 1 CHẠM (áp dụng cho bài mới nhất hoặc kèm mã bài):',
      '• ok [id] — ✅ Đăng ngay Ảnh/Video lên Facebook Page',
      '• hen [id] — 🌟 Hẹn đăng khung giờ vàng tiếp theo',
      '• hen2h [id] — 📅 Hẹn đăng sau 2 tiếng',
      '• sua <caption mới> — ✏️ Thay caption ngay',
      '• doi [id] — 🔄 Tạo bản khác',
      '• bo [id] — 🗑️ Bỏ qua bản nháp',
      '',
      '🤖 WORKFLOW & CRONJOB TỰ ĐỘNG ẢNH + VIDEO:',
      '• /cron — ⏰ Xem lịch cronjob hàng ngày đang chạy',
      '• /cron set 08:00:manga,12:00:quiz,19:30:viral-reel — Đặt lại lịch',
      '• /cron add 21:00:viral-reel — Thêm 1 khung giờ tự động',
      '• /cron remove 12:00 — Xoá 1 khung giờ | /cron clear — Tắt hết lịch',
      '• /auto on — 🚀 Bật tự đăng thẳng Facebook | /auto off — 🛡️ Duyệt qua Zalo',
      '• /daily — Tạo ngay trọn bộ Ảnh + Quiz + Video Reels cả ngày',
      '• Hoặc chat tự nhiên (VD: "đặt cronjob 9h sáng đăng truyện, 20h tối tự đăng video viral lên page")!',
      '',
      '🎨 TẠO NHANH ẢNH & VIDEO:',
      '• /meme [chữ Hán hoặc 1-3] — 🤣 Reels 20s mở rộng từ gốc + Meme hài + 2 giọng Nữ/Nam',
      '• /story [nam|nu] [chủ đề] — 🎙️ Podcast Luyện nghe Tiếng Trung 60s (Studio sóng âm sạch + sub 3 tầng)',
      '• /nghe [1-3] [chủ đề] — 🎧 Reels 30s Luyện nghe HSK nền giấy nhăn + sóng âm thật',
      '• /viral [chủ đề] — 🎬 Săn FULL video Trung Quốc viral, bám sub 3 tầng & đóng khung 9:16',
      '• /manga [chủ đề] — 🎨 Truyện tranh 3 khung chơi chữ tiếng Trung hài',
      '• /vocab [1-6] — 📘 Card từ vựng HSK',
      '• /grammar — 📐 Infographic ngữ pháp',
      '• /quiz [1-6] — 🧠 Mini Quiz kéo comment',
      '• /vreel [1-6] — 🎞️ Reels slide từ vựng 9:16',
      '',
      '🎬 EDIT VIDEO TRUNG QUỐC BẰNG 1 CÚ DÁN:',
      '• Dán thẳng link YouTube/Douyin/Bilibili hoặc gửi file MP4 vào đây!',
      '• Bot tự lấy FULL video, bám sub gốc 0.5s (Hán - Pinyin - Việt) và xuất Reels 9:16!',
      '',
      '📋 KHÁC:',
      '• /queue | /calendar | /watch add <url> | /watch scan | /token | /status | /reset',
    ].join('\n');
  }

  private async downloadVideoUrlToInbox(url: string): Promise<string> {
    const safeUrl = assertSafePublicUrl(url).toString();
    const res = await this.fetchImpl(safeUrl);
    if (!res.ok) {
      throw new Error(`Không tải được file video đính kèm (HTTP ${res.status}).`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const outPath = path.join(
      this.config.paths.inboxDir,
      `zalo_${Date.now()}_${sanitizeSlug('clip')}.mp4`,
    );
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buf);
    return outPath;
  }

  private async downloadImageUrlToInbox(url: string): Promise<string> {
    const safeUrl = assertSafePublicUrl(url).toString();
    const res = await this.fetchImpl(safeUrl);
    if (!res.ok) {
      throw new Error(`Không tải được ảnh đính kèm (HTTP ${res.status}).`);
    }
    const contentType = String(res.headers.get('content-type') ?? '').toLowerCase();
    const ext = contentType.includes('png')
      ? '.png'
      : contentType.includes('webp')
        ? '.webp'
        : contentType.includes('gif')
          ? '.gif'
          : '.jpg';
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0) {
      throw new Error('File ảnh tải về bị rỗng.');
    }
    if (buf.byteLength > 15 * 1024 * 1024) {
      throw new Error('Ảnh gửi lên quá lớn (> 15MB).');
    }
    const outPath = path.join(
      this.config.paths.inboxDir,
      `zalo_img_${Date.now()}_${sanitizeSlug('photo')}${ext}`,
    );
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buf);
    return outPath;
  }

  async handleMessage(msg: NormalizedZaloMessage): Promise<void> {
    if (this.seenMessageIds.has(msg.messageId)) return;
    this.seenMessageIds.add(msg.messageId);
    if (this.seenMessageIds.size > 500) {
      const oldest = this.seenMessageIds.values().next().value;
      if (oldest) this.seenMessageIds.delete(oldest);
    }

    const { chatId, text } = msg;

    // Fail-closed allowlist check; prints user's Zalo Chat ID so setup takes 10 seconds
    if (!isAuthorizedTelegramChat(chatId, this.config.zalo.adminChatIds)) {
      await this.sendText(
        chatId,
        `🔒 Tài khoản Zalo của bạn chưa nằm trong danh sách quản trị Fanpage.\n🆔 Zalo Chat ID của bạn là: ${chatId}\n\n👉 Hãy thêm dòng sau vào file .env rồi khởi động lại bot:\nZALO_ADMIN_CHAT_IDS="${chatId}"`,
      );
      return;
    }

    // Handle direct video attachment sent in Zalo chat
    if (msg.isVideoAttachment && msg.attachmentUrl) {
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(
        chatId,
        '🎬 Đã nhận video từ Zalo! Đang tải về, AI bóc băng sub 3 dòng (Hán–Pinyin–Việt) và dựng Reels 9:16 gắn logo Yuxivo...',
      );
      try {
        const localPath = await this.downloadVideoUrlToInbox(msg.attachmentUrl);
        const draft = await this.orchestrator.createChineseVideoReelDraft({
          localVideoPath: localPath,
          hintTitle: text || undefined,
          maxDurationSec: 360,
          agentTrace: ['Nhận video trực tiếp từ Zalo Admin'],
        });
        await this.sendDraftForApproval(draft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi xử lý video từ Zalo: ${(err as Error).message}`);
      }
      return;
    }

    // Handle direct image attachment sent in Zalo chat (download to inbox -> let Antigravity read_file inspect it)
    if (msg.isImageAttachment && msg.attachmentUrl) {
      await this.sendChatAction(chatId, 'typing');
      try {
        const localImagePath = await this.downloadImageUrlToInbox(msg.attachmentUrl);
        const userCaption = text
          ? `Kèm lời nhắn của người dùng: "${text}"`
          : 'Người dùng gửi ảnh này (không kèm chữ) — hãy xem kỹ nội dung ảnh và phản hồi/nhận xét tự nhiên, hữu ích cho người dùng!';
        const imagePrompt = [
          '[NGƯỜI DÙNG VỪA GỬI 1 ẢNH TỪ ZALO]',
          `Đường dẫn file ảnh đã tải về máy: ${localImagePath}`,
          '(BẮT BUỘC dùng công cụ read_file mở đúng đường dẫn ảnh này để xem trực tiếp nội dung ảnh trước khi trả lời! Tuyệt đối KHÔNG in đường dẫn file này ra tin nhắn Zalo.)',
          userCaption,
        ].join('\n');
        await this.runAgentMessage(chatId, imagePrompt);
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi tải ảnh từ Zalo: ${(err as Error).message}`);
      }
      return;
    }

    if (!text) return;
    const lower = text.toLowerCase();
    const norm = normalizeVietnameseIntent(text);
    const parts = text.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const normParts = norm.split(' ').filter(Boolean);

    // STRICT exact-match approval shortcuts (NEVER trigger on first word of normal sentences like "Ok lát còn lịch gì k"!)
    const explicitPublishPhrases = new Set([
      'duyet',
      'duyet di',
      'duyet luon',
      'dang',
      'dang di',
      'dang luon',
      'dang ngay',
      'dang bai',
      'dang bai di',
      'dang bai nay',
      'dang bai nay di',
      'dang len',
      'dang len page',
      'dang len fb',
      'dang len facebook',
      'ok dang',
      'ok dang di',
      'ok dang luon',
      'ok dang ngay',
      'up di',
      'up luon',
      'len bai',
      'len song',
      'publish',
    ]);
    const bareOkPhrases = new Set(['ok', 'oke', 'okie']);

    const isSlashPublish =
      cmd === '/ok' || cmd === '/dang' || cmd === '/publish';
    const isIdTargetedPublish =
      parts.length === 2 &&
      /^(ok|dang|duyet)$/.test(normParts[0] || '') &&
      /^fp_/i.test(parts[1]);
    const isExplicitPublish =
      isSlashPublish || isIdTargetedPublish || explicitPublishPhrases.has(norm);
    const isBareOk = bareOkPhrases.has(norm);

    if (isBareOk) {
      const latestPending = this.resolveTargetDraft();
      if (latestPending) {
        const ageMs = Date.now() - Date.parse(latestPending.createdAt);
        // Only auto-publish on bare 1-word "ok" if a draft was JUST created within the last 15 minutes!
        if (!Number.isNaN(ageMs) && ageMs <= 15 * 60 * 1000) {
          await this.publishTargetDraft(chatId, latestPending.id, 'now');
          return;
        }
        await this.sendText(
          chatId,
          `👍 Ok bro! (Đang có bản nháp cũ "${latestPending.title}" [${latestPending.id}] trong hàng chờ — nếu muốn đăng bài đó thì nhắn rõ "đăng đi" hoặc "/ok ${latestPending.id}", không thì cứ chat tiếp bình thường nha!)`,
        );
        return;
      }
      // No pending draft -> treat bare "ok" as normal conversation
    }

    if (isExplicitPublish) {
      const explicitDraftArg =
        parts[1] && /^fp_/i.test(parts[1]) ? parts[1] : undefined;
      await this.publishTargetDraft(chatId, explicitDraftArg, 'now');
      return;
    }

    const schedulePhrases = new Set([
      'hen',
      'hen gio',
      'hen gio vang',
      'hen dang',
      'hen bai nay',
      'len lich',
      'len lich dang',
      'hen 2h',
      'hen2h',
      'hen 2 tieng',
    ]);
    const isScheduleCmd =
      cmd === '/hen' ||
      cmd === '/hen2h' ||
      schedulePhrases.has(norm) ||
      (parts.length === 2 && /^hen(2h)?$/.test(normParts[0] || '') && /^fp_/i.test(parts[1]));
    if (isScheduleCmd) {
      const is2h = norm.includes('2h') || norm.includes('2 tieng');
      const schedArg = parts[1] && /^fp_/i.test(parts[1]) ? parts[1] : undefined;
      await this.publishTargetDraft(chatId, schedArg, is2h ? '2h' : 'next_golden');
      return;
    }

    const rejectPhrases = new Set([
      'bo',
      'bo qua',
      'bo di',
      'bo bai nay',
      'bo video nay',
      'bo clip nay',
      'dep',
      'dep di',
      'dep bai nay',
      'dep bai nay di',
      'dep video nay',
      'dep video nay di',
      'dep clip nay',
      'dep clip nay di',
      'vut di',
      'huy',
      'huy bai',
      'huy bai nay',
      'huy video nay',
      'khong dang',
      'ko dang',
    ]);
    const isNaturalReject =
      /^(dep|bo|vut|huy|xoa nhap)\s+(video|clip|bai|anh|truyen)(\s+nay)?(\s+di)?\b/.test(norm);
    const isRejectCmd =
      cmd === '/bo' ||
      cmd === '/huy' ||
      rejectPhrases.has(norm) ||
      isNaturalReject ||
      (parts.length === 2 && /^(bo|huy|dep)$/.test(normParts[0] || '') && /^fp_/i.test(parts[1]));
    if (isRejectCmd) {
      const rejArg = parts[1] && /^fp_/i.test(parts[1]) ? parts[1] : undefined;
      const draft = this.resolveTargetDraft(rejArg);
      if (!draft) {
        await this.sendText(chatId, '📭 Hiện không có bản nháp chờ duyệt nào trong hàng chờ.');
        return;
      }
      await this.orchestrator.store.updateDraft(draft.id, { status: 'rejected' });
      await this.sendText(
        chatId,
        `🗑️ Đã dẹp bỏ bản nháp "${draft.title}" (${draft.id}). Nhắn "doi" hoặc "/viral" nếu bạn muốn săn clip khác nhé!`,
      );
      return;
    }

    if (cmd === '/xoa' || cmd === '/delete') {
      const targetArg = text.replace(/^\/(?:xoa|delete)\s*/i, '').trim() || 'latest';
      await this.deleteFacebookPostCommand(chatId, targetArg);
      return;
    }

    // Natural Vietnamese Facebook published-post deletion by title/keyword/time (e.g. "xóa bài xin hỏi xin hôn đi", "gỡ bài vừa đăng trên fb")
    const isNaturalDeleteFb =
      /^(?:xoa|go)\s+(?:bai|anh|video|clip|reel|post)\b/.test(norm) &&
      !/\bnhap\b/.test(norm) &&
      !/^(?:xoa|go)\s+(?:bai|anh|video|clip)\s+nay(?:\s+di)?$/.test(norm);
    if (isNaturalDeleteFb) {
      const targetQuery = text.replace(/^(?:xo[aá]|g[oỡ])\s+/i, '').trim();
      await this.deleteFacebookPostCommand(chatId, targetQuery);
      return;
    }

    // Fast in-process resend of latest pending draft preview (e.g. after a brief network drop!)
    const isResendPreview =
      cmd === '/xem' ||
      cmd === '/preview' ||
      cmd === '/guilai' ||
      /^(gui lai|gui video|gui lai video|gui bai|gui lai bai|xem lai|xem video|cho xem lai)(\s+fp_[a-z0-9_]+)?$/.test(
        norm,
      );
    if (isResendPreview) {
      const explicitId = parts.find((p) => /^fp_/i.test(p));
      const draft = this.resolveTargetDraft(explicitId);
      if (!draft) {
        await this.sendText(chatId, '📭 Hiện không có bản nháp nào đang chờ duyệt để gửi lại.');
        return;
      }
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(chatId, `📤 Đang gửi lại preview cho bài "${draft.title}" (${draft.id})...`);
      await this.sendDraftForApproval(draft, chatId);
      return;
    }

    // Fast in-process live progress & status report (0ms latency even while AI coding/FFmpeg render is running!)
    if (
      /^(sao r|sao roi|toi dau roi|dang lam toi dau|dang lam toi dau roi|xong chua|tien do|bao cao|bao cao tien do|tinh hinh|tinh hinh sao roi|bot dau|alo|alo bot|dang lam gi|co dang chay khong|status)$/.test(
        norm,
      )
    ) {
      this.orchestrator.store.reloadFromDisk();
      const jobState = this.activeJobStates.get(chatId);
      const runningFallback = this.activeHeavyJobs.get(chatId);
      const pending = this.orchestrator.store.listDrafts('pending_approval');
      const latest = pending[0];
      const elapsedSec = jobState ? Math.max(1, Math.round((Date.now() - jobState.startedAt) / 1000)) : 0;
      const elapsedLabel =
        elapsedSec >= 60
          ? `${Math.floor(elapsedSec / 60)} phút ${elapsedSec % 60} giây`
          : `${elapsedSec} giây`;

      const lines = [
        jobState
          ? `⏳ ĐANG CHẠY TÁC VỤ (đã chạy ${elapsedLabel}):\n• Công việc: ${jobState.label}\n• Bước hiện tại: ${jobState.stage}\n👉 Xong bước này bot sẽ tự gửi kết quả ngay, bạn không cần bấm gì thêm!`
          : runningFallback
            ? `⏳ Đang chạy: ${runningFallback}`
            : '✅ Bot đang online 24/7 và rảnh tay — sẵn sàng nhận lệnh toàn quyền ngay!',
        latest
          ? `📌 Bài chờ duyệt mới nhất: "${latest.title}" (${latest.id} • ${latest.format})`
          : '📭 Hàng chờ duyệt đang trống.',
      ];
      await this.sendText(chatId, lines.join('\n\n'));
      return;
    }

    if (cmd === '/restart' || /^(restart|khoi dong lai|khoi dong lai bot|tu khoi dong lai|reset bot)$/.test(norm)) {
      const afterRun = parts[1]?.trim() || undefined;
      await this.triggerSelfRestart(chatId, afterRun);
      return;
    }

    if (cmd === '/slang' || cmd === '/trap' || cmd === '/slang-trap') {
      this.setJobProgress(chatId, 'Truyện 3 khung Cú lừa thanh điệu / Tiếng lóng', 'Đang vẽ truyện 3 khung pastel Gấu & Vịt...');
      await this.sendText(chatId, '😂 Đang vẽ truyện tranh 3 khung pastel Gấu & Vịt (Cú lừa thanh điệu / Tiếng lóng Douyin)... Đợi ~30–50 giây nha!');
      try {
        const draft = await this.orchestrator.createSlangTrapDraft();
        await this.sendDraftForApproval(draft, chatId);
      } finally {
        this.clearJobProgress(chatId);
      }
      return;
    }

    if (cmd === '/hanzi' || cmd === '/chiettu' || cmd === '/hanzi-story') {
      const lvl = Number(parts[1]) || 1;
      this.setJobProgress(chatId, `Truyện 3 khung Chiết tự Chữ Hán HSK ${lvl}`, 'Đang vẽ truyện 3 khung pastel Gấu & Vịt...');
      await this.sendText(chatId, `✍️ Đang vẽ truyện tranh 3 khung pastel Chiết tự Chữ Hán HSK ${lvl}... Đợi ~30–50 giây nha!`);
      try {
        const draft = await this.orchestrator.createHanziStoryDraft({ hskLevel: lvl });
        await this.sendDraftForApproval(draft, chatId);
      } finally {
        this.clearJobProgress(chatId);
      }
      return;
    }

    if (cmd === '/native' || cmd === '/banxu' || cmd === '/native-reel') {
      const lvl = Number(parts[1]) || 2;
      this.setJobProgress(chatId, `Reels Sách giáo khoa vs. Bản xứ HSK ${lvl}`, 'Đang thu 2 giọng + SFX & render GPU...');
      await this.sendText(chatId, `🔥 Đang dựng Reels Sách giáo khoa vs. Người Trung nói thật (HSK ${lvl})... Đợi 25–45 giây nha!`);
      try {
        const draft = await this.orchestrator.createNativeVsTextbookReelDraft({ hskLevel: lvl });
        await this.sendDraftForApproval(draft, chatId);
      } finally {
        this.clearJobProgress(chatId);
      }
      return;
    }

    if (cmd === '/reflex' || cmd === '/phanxa' || cmd === '/reflex-reel') {
      const lvl = Number(parts[1]) || 1;
      this.setJobProgress(chatId, `Reels Phản xạ 3 giây HSK ${lvl}`, 'Đang dựng đồng hồ 3-2-1 + tích tắc/DING + 2 giọng (GPU)...');
      await this.sendText(chatId, `⚡ Đang dựng Reels Thử thách Phản xạ 3 giây (HSK ${lvl})... Đợi 25–45 giây nha!`);
      try {
        const draft = await this.orchestrator.createReflexChallengeReelDraft({ hskLevel: lvl });
        await this.sendDraftForApproval(draft, chatId);
      } finally {
        this.clearJobProgress(chatId);
      }
      return;
    }

    // Fast in-process answers for schedule/cron status questions (zero latency, zero CLI block!)
    if (
      /^(xem lich|lich dang|lich dang (the nao|sao|ra sao|hom nay).*|lich hom nay|hom nay may gio dang|may gio dang|xem cron|xem cronjob|cronjob hien tai)$/.test(
        norm,
      )
    ) {
      await this.executeCronText(chatId, 'show');
      return;
    }
    if (/^(bat tu dang|bat auto|tu dong dang)$/.test(norm)) {
      await this.sendText(chatId, setAutoPublishMode(this.config, true));
      return;
    }
    if (/^(tat tu dang|tat auto)$/.test(norm)) {
      await this.sendText(chatId, setAutoPublishMode(this.config, false));
      return;
    }

    // Natural Vietnamese graphic & Reels fast-paths (100% pure HTML/CSS Canva-style cards & real edited videos -> ZERO Facebook "AI info" label!)
    if (/^(anh\s+)?(tao\s+)?(lam\s+)?(mini\s*)?quiz(\s+hsk\s*[1-6])?$/.test(norm)) {
      const lvlMatch = /([1-6])/.exec(norm);
      const level = lvlMatch ? Number(lvlMatch[1]) : 2;
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(chatId, `🧠 Đang thiết kế thẻ Mini Quiz HSK ${level} bằng đồ hoạ vector HTML/CSS (0% ảnh AI — không bị Facebook gắn nhãn AI)...`);
      try {
        const draft = await this.orchestrator.createQuizDraft({ hskLevel: level });
        await this.sendDraftForApproval(draft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi tạo Mini Quiz: ${(err as Error).message}`);
      }
      return;
    }
    if (/^(anh\s+)?(tao\s+)?(lam\s+)?(the\s+|flashcard\s+)?(tu vung|vocab)(\s+hsk\s*[1-6])?$/.test(norm)) {
      const lvlMatch = /([1-6])/.exec(norm);
      const level = lvlMatch ? Number(lvlMatch[1]) : undefined;
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(chatId, '📘 Đang thiết kế thẻ Từ vựng HSK bằng đồ hoạ vector HTML/CSS (0% nhãn AI)...');
      try {
        const draft = await this.orchestrator.createVocabDraft({ hskLevel: level });
        await this.sendDraftForApproval(draft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi tạo thẻ từ vựng: ${(err as Error).message}`);
      }
      return;
    }
    if (/^(anh\s+)?(tao\s+)?(lam\s+)?(the\s+|infographic\s+)?(ngu phap|grammar)$/.test(norm)) {
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(chatId, '📐 Đang thiết kế Infographic Ngữ pháp HSK bằng đồ hoạ vector HTML/CSS (0% nhãn AI)...');
      try {
        const draft = await this.orchestrator.createGrammarDraft();
        await this.sendDraftForApproval(draft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi tạo ngữ pháp: ${(err as Error).message}`);
      }
      return;
    }
    if (/^(ve|tao|lam)\s+(truyen(\s+tranh)?|manga|comic)(\s+.+)?$/.test(norm)) {
      const topicHint = text.replace(/^(?:vẽ|ve|tạo|tao|làm|lam)\s+(?:truyện\s*tranh|truyen\s*tranh|truyện|truyen|manga|comic)\s*/i, '').trim() || undefined;
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(
        chatId,
        `🎨 Đang sáng tác & vẽ truyện tranh 3 khung chơi chữ tiếng Trung đúng chuẩn style pastel${topicHint ? ` (${topicHint})` : ''}... Đợi 25–45 giây nhé!`,
      );
      try {
        const draft = await this.orchestrator.createMangaDraft({ topicHint });
        await this.sendDraftForApproval(draft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi vẽ truyện tranh 3 khung: ${(err as Error).message}`);
      }
      return;
    }
    if (/^(tao|lam)\s+(reel|video)\s+(meme|tu vung meme|mo rong tu)(\s+.+)?$/.test(norm)) {
      const rootMatch = /[\u4e00-\u9fff]/.exec(text);
      const lvlMatch = /\bhsk\s*([1-6])\b/i.exec(text);
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(
        chatId,
        `🤣 Đang dựng Reels 15s mở rộng từ gốc${rootMatch ? ` "${rootMatch[0]}"` : ''} + Meme hài + 2 giọng Nữ/Nam (0% nhãn AI)... Đợi 20–40 giây nhé!`,
      );
      try {
        const draft = await this.orchestrator.createVocabMemeReelDraft({
          rootChar: rootMatch ? rootMatch[0] : undefined,
          hskLevel: lvlMatch ? Number(lvlMatch[1]) : undefined,
        });
        await this.sendDraftForApproval(draft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi tạo Reels từ vựng Meme: ${(err as Error).message}`);
      }
      return;
    }
    if (/^(tao|lam)\s+(reel|video)?\s*(luyen nghe|listening)(\s+.+)?$/.test(norm)) {
      const lvlMatch = /\bhsk\s*([1-3])\b/i.exec(text);
      const topicHint = text
        .replace(/^(?:tạo|tao|làm|lam)\s+(?:reel|video)?\s*(?:luyện\s*nghe|luyen\s*nghe|listening)\s*/i, '')
        .replace(/\bhsk\s*[1-3]\b/i, '')
        .trim() || undefined;
      const level = lvlMatch ? Number(lvlMatch[1]) : 1;
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(
        chatId,
        `🎧 Đang dựng Reels Luyện nghe 30s HSK ${level}${topicHint ? ` (${topicHint})` : ''} nền giấy nhăn + sóng âm thật... Đợi 20–40 giây nhé!`,
      );
      try {
        const draft = await this.orchestrator.createListeningReelDraft({
          hskLevel: level,
          topicHint,
        });
        await this.sendDraftForApproval(draft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi tạo Reels Luyện nghe: ${(err as Error).message}`);
      }
      return;
    }
    if (/^(tao|lam)\s+(reel|video)?\s*(podcast|truyen nghe|story|tieu thuyet|ngon tinh|hoc duong)(\s+.+)?$/.test(norm)) {
      const bgMatch = /\b(mukbang|asmr|gameplay|game)\b/i.exec(norm);
      const bgCategory = bgMatch
        ? bgMatch[1] === 'game'
          ? 'gameplay'
          : (bgMatch[1] as 'mukbang' | 'asmr' | 'gameplay')
        : undefined;
      const narrator = /\b(nam chinh|giong nam)\b/i.test(norm)
        ? 'male'
        : /\b(nu chinh|giong nu)\b/i.test(norm)
          ? 'female'
          : undefined;
      const topicHint = text
        .replace(/^(?:tạo|tao|làm|lam)\s+(?:reel|video)?\s*(?:podcast|truyện\s*nghe|truyen\s*nghe|story|tiểu\s*thuyết|tieu\s*thuyet)\s*/i, '')
        .replace(/\b(mukbang|asmr|gameplay)\b/gi, '')
        .trim() || undefined;
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(
        chatId,
        `📖 Đang dựng Podcast Truyện Trung Quốc${topicHint ? ` (${topicHint})` : ''}${bgCategory ? ` nền ${bgCategory}` : ''} kèm giọng kể bản xứ + sub 3 tầng 0ms... Đợi 40–70 giây nhé!`,
      );
      try {
        const draft = await this.orchestrator.createStoryPodcastReelDraft({
          topicHint,
          bgCategory,
          narrator,
        });
        await this.sendDraftForApproval(draft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi tạo Podcast Truyện: ${(err as Error).message}`);
      }
      return;
    }
    void normParts;

    if (cmd === 'sua' || cmd === '/sua') {
      const newCaption = text.replace(/^\/?sua\s*/i, '').trim();
      const draft = this.resolveTargetDraft();
      if (!draft) {
        await this.sendText(chatId, '📭 Không có bản nháp chờ duyệt nào để sửa caption.');
        return;
      }
      if (!newCaption) {
        await this.sendText(chatId, '✏️ Hãy gõ: sua <nội dung caption mới của bạn>');
        return;
      }
      const updated = await this.orchestrator.store.updateDraft(draft.id, {
        caption: newCaption,
      });
      if (updated) {
        await this.sendText(chatId, `✅ Đã cập nhật caption cho ${updated.id}!`);
        await this.sendDraftForApproval(updated, chatId);
      }
      return;
    }

    const regenPhrases = new Set(['doi', 'doi bai', 'doi clip', 'doi video', 'doi bai khac', 'doi clip khac', 'tao lai']);
    const isRegenCmd =
      cmd === '/doi' ||
      cmd === '/regen' ||
      regenPhrases.has(norm) ||
      (parts.length === 2 && normParts[0] === 'doi' && /^fp_/i.test(parts[1]));
    if (isRegenCmd) {
      const regenArg = parts[1] && /^fp_/i.test(parts[1]) ? parts[1] : undefined;
      const draft = this.resolveTargetDraft(regenArg);
      if (!draft) {
        await this.sendText(chatId, '📭 Không có bản nháp chờ duyệt nào để đổi bài.');
        return;
      }
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(
        chatId,
        draft.format === 'chinese-reel'
          ? `🔄 Đang bỏ clip cũ và săn 1 video Trung Quốc viral MỚI HOÀN TOÀN cho bro... Đợi 1–2 phút nha!`
          : `🔄 Đang tạo lại một phiên bản mới cho định dạng "${draft.format}"...`,
      );
      try {
        // Reject old draft FIRST so its sourceUrl stays permanently excluded from new video hunts!
        await this.orchestrator.store.updateDraft(draft.id, { status: 'rejected' });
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
            agentTrace: [`Người dùng yêu cầu đổi bài (${draft.id}) -> săn video mới hoàn toàn`],
          });
        } else {
          nextDraft = await this.orchestrator.createVocabDraft();
        }
        await this.sendDraftForApproval(nextDraft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi đổi bài mới: ${(err as Error).message}`);
      }
      return;
    }

    // Standard slash commands
    if (cmd === '/start' || cmd === '/help' || lower === 'help' || lower === 'menu') {
      await this.sendText(chatId, this.helpMessage());
      return;
    }

    if (cmd === '/status') {
      reloadScheduleFromEnv(this.config);
      const stats = this.orchestrator.hsk.getStats();
      const pending = this.orchestrator.store.listDrafts('pending_approval').length;
      const published = this.orchestrator.store.listDrafts('published').length;
      await this.sendText(
        chatId,
        [
          `📊 TRẠNG THÁI ${this.config.brand.name.toUpperCase()} ZALO BOT`,
          `• Gemini AI & Subtitle Sync: ${this.config.gemini.isConfigured ? '✅ Sẵn sàng (Bám sub gốc 0.5s + Whisper VAD)' : '⚠️ Chế độ offline'}`,
          `• Facebook Page API: ${this.config.facebook.isConfigured ? `✅ Page ${this.config.facebook.pageId}` : '⚠️ Chưa cấu hình (chạy pnpm fanpage:token)'}`,
          `• Chế độ tự đăng theo lịch: ${this.config.scheduler.autoPublishScheduled ? '🚀 BẬT (tự tạo & tự đăng thẳng lên Facebook)' : '🛡️ DUYỆT QUA ZALO (nhắn ok/hen để đăng)'}`,
          `• Kho HSK thật: ${stats.totalVocab} từ HSK 1-6 + ${stats.totalGrammar} ngữ pháp`,
          `• Bản nháp chờ duyệt: ${pending} | Đã đăng: ${published}`,
          `• Lịch hàng ngày (${this.config.scheduler.timezone}): ${this.config.scheduler.dailySlots.map((s) => s.raw).join(', ') || '⏸️ Đang tắt'}`,
        ].join('\n'),
      );
      return;
    }

    if (cmd === '/cron' || cmd === '/lich') {
      const rawArgs = text.replace(/^\/(?:cron|lich)\s*/i, '').trim();
      await this.executeCronText(chatId, rawArgs || 'show');
      return;
    }

    if (cmd === '/auto') {
      const modeArg = parts[1]?.toLowerCase();
      if (modeArg === 'on' || modeArg === 'bat' || modeArg === 'true') {
        await this.sendText(chatId, setAutoPublishMode(this.config, true));
        return;
      }
      if (modeArg === 'off' || modeArg === 'tat' || modeArg === 'false') {
        await this.sendText(chatId, setAutoPublishMode(this.config, false));
        return;
      }
      reloadScheduleFromEnv(this.config);
      await this.sendText(
        chatId,
        `⚙️ Chế độ tự đăng hiện tại: ${this.config.scheduler.autoPublishScheduled ? '🚀 BẬT (/auto off để tắt)' : '🛡️ DUYỆT QUA ZALO (/auto on để bật tự đăng 100%)'}`,
      );
      return;
    }

    if (cmd === '/token') {
      const info = await this.orchestrator.facebook.inspectToken();
      await this.sendText(
        chatId,
        info.isValid
          ? `✅ Facebook Page Token hợp lệ!\n• Fanpage: ${info.pageName || this.config.facebook.pageId}\n• Thời hạn: ${info.neverExpires ? '♾️ Vĩnh viễn' : new Date(info.expiresAt * 1000).toISOString()}\n• Quyền: ${info.scopes.join(', ') || 'đã kết nối'}`
          : `⚠️ Token chưa sẵn sàng: ${info.errorMessage || 'Không hợp lệ'}\n👉 Chạy lệnh \`pnpm fanpage:token\` trên máy để đổi lấy Page Token vĩnh viễn!`,
      );
      return;
    }

    if (cmd === '/queue') {
      const pending = this.orchestrator.store.listDrafts('pending_approval').slice(0, 8);
      const scheduled = this.orchestrator.store.listDrafts('scheduled').slice(0, 5);
      if (pending.length === 0 && scheduled.length === 0) {
        await this.sendText(chatId, '📭 Hàng đợi đang trống! Gõ /manga, /daily hoặc /agent để tạo bài mới.');
        return;
      }
      const lines = ['📋 HÀNG ĐỢI FANPAGE:'];
      if (pending.length > 0) {
        lines.push('\n⏳ Chờ duyệt (nhắn `ok <id>` hoặc `ok` cho bài trên cùng):');
        for (const d of pending) lines.push(`• [${d.id}] (${d.format}) ${d.title}`);
      }
      if (scheduled.length > 0) {
        lines.push('\n📅 Đã hẹn giờ:');
        for (const d of scheduled) lines.push(`• [${d.id}] ${d.title} → ${d.scheduledFor}`);
      }
      await this.sendText(chatId, lines.join('\n'));
      return;
    }

    if (cmd === '/calendar') {
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(chatId, '🗓️ AI Agent đang lên kế hoạch 7 ngày cho Fanpage Yuxivo...');
      const plan = await this.orchestrator.generateWeeklyCalendar();
      const formatted = plan
        .map(
          (item) =>
            `• ${item.day} (${item.timeSlot}) [${item.format.toUpperCase()}]: ${item.topicVi}\n  Hook: ${item.hookIdea}`,
        )
        .join('\n');
      await this.sendText(chatId, `🗓️ LỊCH NỘI DUNG 7 NGÀY:\n\n${formatted}`);
      return;
    }

    if (cmd === '/watch') {
      const sub = parts[1]?.toLowerCase();
      if (sub === 'add' && parts[2]) {
        const url = extractFirstUrl(parts[2]);
        if (!url) {
          await this.sendText(chatId, '❌ Link không hợp lệ. VD: /watch add https://www.youtube.com/@channel/shorts');
          return;
        }
        const label = parts.slice(3).join(' ') || new URL(url).hostname;
        const added = await this.orchestrator.store.addWatchlistSource(url, label);
        await this.sendText(chatId, `✅ Đã thêm kênh nguồn: ${added.label} (${added.id})`);
        return;
      }
      if (sub === 'scan') {
        await this.sendText(chatId, '🔍 Đang quét các kênh video Trung Quốc để tạo Reels mới...');
        const drafts = await this.orchestrator.scanWatchlistAndCreateDrafts(1);
        if (drafts.length === 0) {
          await this.sendText(chatId, '👌 Không có video mới nào chưa xử lý.');
          return;
        }
        for (const d of drafts) await this.sendDraftForApproval(d, chatId);
        return;
      }
      const list = this.orchestrator.store.listWatchlist();
      await this.sendText(
        chatId,
        list.length === 0
          ? '📭 Chưa có kênh nguồn nào. Thêm bằng: /watch add <URL kênh> <Tên>'
          : `📺 KÊNH NGUỒN:\n${list.map((w) => `• [${w.id}] ${w.label}: ${w.url} (đã xử lý ${w.processedVideoIds.length})`).join('\n')}`,
      );
      return;
    }

    if (cmd === '/daily') {
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(
        chatId,
        '🌅 Đang chạy combo 0% nhãn AI trong ngày (08:00 Mini Quiz HTML/CSS + 12:00 Thẻ Từ Vựng HTML/CSS + 19:30 FULL Video Viral Reels)...',
      );
      try {
        const quizDraft = await this.orchestrator.createQuizDraft({ hskLevel: 2 });
        await this.sendDraftForApproval(quizDraft, chatId);

        const vocabDraft = await this.orchestrator.createVocabDraft({ hskLevel: 2 });
        await this.sendDraftForApproval(vocabDraft, chatId);

        const reelDraft = await this.orchestrator.createViralChineseReelDraft();
        await this.sendDraftForApproval(reelDraft, chatId);

        await this.sendText(
          chatId,
          '✅ Đã tạo xong combo 0% nhãn AI cả ngày! Nhắn "Đăng đi" (hoặc ok <id> / hen <id>) để đẩy lên Facebook nhé.',
        );
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi chạy /daily: ${(err as Error).message}`);
      }
      return;
    }

    if (cmd === '/viral') {
      const topicHint = text.replace(/^\/viral\s*/i, '').trim() || undefined;
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(
        chatId,
        `🎬 Đang săn FULL video Trung Quốc viral${topicHint ? ` (${topicHint})` : ''}, bám phụ đề 3 tầng & xuất Reels khung Học Tiếng Trung cùng Yuxivo... Đợi 1–2 phút nhé!`,
      );
      try {
        const draft = await this.orchestrator.createViralChineseReelDraft({ topicHint });
        await this.sendDraftForApproval(draft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi săn video viral: ${(err as Error).message}`);
      }
      return;
    }

    if (cmd === '/reset' || cmd === '/clear') {
      await this.orchestrator.store.clearChatHistory(chatId);
      await this.orchestrator.store.setAntigravityConversationId(chatId, null);
      await this.sendText(
        chatId,
        '🧹 Đã làm mới phiên Antigravity rồi ông nhé — cuộc trò chuyện tiếp theo sẽ bắt đầu mới tinh!',
      );
      return;
    }

    if (cmd === '/agent') {
      const prompt =
        text.replace(/^\/agent\s*/i, '').trim() ||
        'Hãy xem lịch sử bài gần đây và tự sáng tạo 1 bài đăng thật cuốn hút (ưu tiên Manga linh vật Yuxivo) cho Fanpage.';
      try {
        await this.runAgentMessage(chatId, prompt);
      } catch (err) {
        await this.sendText(chatId, `❌ Antigravity Agent gặp lỗi: ${(err as Error).message}`);
      }
      return;
    }

    if (cmd === '/manga') {
      const topicHint = text.replace(/^\/manga\s*/i, '').trim() || undefined;
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(
        chatId,
        `🎨 Đang sáng tác & vẽ truyện tranh 3 khung chơi chữ tiếng Trung đúng chuẩn style pastel${topicHint ? ` (${topicHint})` : ''}... Đợi 25–45 giây nhé!`,
      );
      try {
        const draft = await this.orchestrator.createMangaDraft({ topicHint });
        await this.sendDraftForApproval(draft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi tạo truyện tranh 3 khung: ${(err as Error).message}`);
      }
      return;
    }

    if (cmd === '/vocab') {
      const level = Number(parts[1]) || undefined;
      await this.sendText(chatId, '📘 Đang tạo Flashcard từ vựng HSK...');
      const draft = await this.orchestrator.createVocabDraft({ hskLevel: level });
      await this.sendDraftForApproval(draft, chatId);
      return;
    }

    if (cmd === '/grammar') {
      await this.sendText(chatId, '📐 Đang tạo Infographic ngữ pháp HSK...');
      const draft = await this.orchestrator.createGrammarDraft();
      await this.sendDraftForApproval(draft, chatId);
      return;
    }

    if (cmd === '/quiz') {
      const level = Number(parts[1]) || 1;
      await this.sendText(chatId, '🧠 Đang tạo Mini Quiz tương tác HSK...');
      const draft = await this.orchestrator.createQuizDraft({ hskLevel: level });
      await this.sendDraftForApproval(draft, chatId);
      return;
    }

    if (cmd === '/vreel') {
      const level = Number(parts[1]) || 1;
      await this.sendText(chatId, '🎞️ Đang dựng Vocab Motion Reel 9:16...');
      const draft = await this.orchestrator.createVocabReelDraft({ hskLevel: level });
      await this.sendDraftForApproval(draft, chatId);
      return;
    }

    if (cmd === '/meme' || cmd === '/meme-reel' || cmd === '/memereel') {
      const rest = text.replace(/^\/(?:meme-reel|memereel|meme)\s*/i, '').trim();
      const rootMatch = /[\u4e00-\u9fff]/.exec(rest);
      const lvlMatch = /\b([1-6])\b/.exec(rest);
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(
        chatId,
        `🤣 Đang tạo Reels 15s mở rộng từ gốc${rootMatch ? ` "${rootMatch[0]}"` : ''} + Meme/GIF hài + 2 giọng Nữ/Nam... Đợi 20–40 giây nhé!`,
      );
      try {
        const draft = await this.orchestrator.createVocabMemeReelDraft({
          rootChar: rootMatch ? rootMatch[0] : undefined,
          hskLevel: lvlMatch ? Number(lvlMatch[1]) : undefined,
        });
        await this.sendDraftForApproval(draft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi tạo Reels Meme: ${(err as Error).message}`);
      }
      return;
    }

    if (cmd === '/nghe' || cmd === '/listen' || cmd === '/listening' || cmd === '/listen-reel') {
      const rest = text.replace(/^\/(?:listen-reel|listening|listen|nghe)\s*/i, '').trim();
      const lvlMatch = /^(?:hsk\s*)?([1-3])\b/i.exec(rest);
      const level = lvlMatch ? Number(lvlMatch[1]) : 1;
      const topicHint = rest.replace(/^(?:hsk\s*)?[1-3]\b/i, '').trim() || undefined;
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(
        chatId,
        `🎧 Đang tạo Reels Luyện nghe 30s HSK ${level}${topicHint ? ` (${topicHint})` : ''} nền giấy nhăn + sóng âm động... Đợi 20–40 giây nhé!`,
      );
      try {
        const draft = await this.orchestrator.createListeningReelDraft({
          hskLevel: level,
          topicHint,
        });
        await this.sendDraftForApproval(draft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi tạo Reels Luyện nghe: ${(err as Error).message}`);
      }
      return;
    }

    if (cmd === '/story' || cmd === '/podcast' || cmd === '/story-reel') {
      const busyLabel = this.activeHeavyJobs.get(chatId);
      if (busyLabel) {
        await this.sendText(
          chatId,
          `⏳ Bot đang dựng "${busyLabel}" cho bạn rồi, đợi thêm khoảng 20–40 giây cho xong hẳn nha (tránh chạy 2 video đè nhau)!`,
        );
        return;
      }
      const rest = text.replace(/^\/(?:story-reel|story|podcast)\s*/i, '').trim();
      const bgMatch = /\b(mukbang|asmr|gameplay|game)\b/i.exec(rest);
      const bgCategory = bgMatch
        ? bgMatch[1].toLowerCase() === 'game'
          ? 'gameplay'
          : (bgMatch[1].toLowerCase() as 'mukbang' | 'asmr' | 'gameplay')
        : undefined;
      const narrator = /\b(nam|male)\b/i.test(rest)
        ? 'male'
        : /\b(nu|nữ|female)\b/i.test(rest)
          ? 'female'
          : undefined;
      const topicHint = rest
        .replace(/\b(mukbang|asmr|gameplay|game|male|female)\b/gi, '')
        .trim() || undefined;
      this.activeHeavyJobs.set(chatId, `Podcast Truyện (${bgCategory || 'ngẫu nhiên'})`);
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(
        chatId,
        `📖 Đang dựng Podcast Truyện Trung Quốc (60–80s)${topicHint ? ` "${topicHint}"` : ''}${bgCategory ? ` nền ${bgCategory}` : ''} kèm sub 3 tầng 0ms... Đợi khoảng 25–45 giây nhé!`,
      );
      try {
        const draft = await this.orchestrator.createStoryPodcastReelDraft({
          topicHint,
          bgCategory,
          narrator,
        });
        await this.sendDraftForApproval(draft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ Lỗi tạo Podcast Truyện: ${(err as Error).message}`);
      } finally {
        this.activeHeavyJobs.delete(chatId);
      }
      return;
    }

    // Auto-detect bare Chinese video URL / Douyin / YouTube link -> direct FULL Reels Studio
    const extractedUrl = extractFirstUrl(text);
    const looksLikeBareLinkOrShare =
      extractedUrl &&
      (text.trim() === extractedUrl ||
        /复制打开抖音|小红书|bilibili|douyin\.com|youtu\.be|youtube\.com\/(?:shorts|watch)/i.test(
          text,
        ));

    if (extractedUrl && looksLikeBareLinkOrShare) {
      await this.sendChatAction(chatId, 'typing');
      await this.sendText(
        chatId,
        `🎬 Ok ông, mình bắt được link video rồi! Đang tải về, bóc băng tạo sub 3 dòng (Hán–Pinyin–Việt) và dựng Reels 9:16 gắn logo Yuxivo — đợi xíu nha...`,
      );
      try {
        const draft = await this.orchestrator.createChineseVideoReelDraft({
          sourceUrl: extractedUrl,
          maxDurationSec: 360,
          agentTrace: [`Nhận link video từ Zalo: ${extractedUrl}`],
        });
        await this.sendDraftForApproval(draft, chatId);
      } catch (err) {
        await this.sendText(chatId, `❌ ${(err as Error).message}`);
      }
      return;
    }

    // DEFAULT: Every natural message goes straight into the Antigravity Harness (or Gemini fallback)!
    try {
      await this.runAgentMessage(chatId, text);
    } catch (err) {
      await this.sendText(
        chatId,
        `⚠️ Có trục trặc nhỏ khi xử lý yêu cầu: ${(err as Error).message}`,
      );
    }
  }

  async startPolling(): Promise<void> {
    if (!this.isConfigured()) {
      throw new Error(
        'Chưa cấu hình ZALO_BOT_TOKEN trong .env. Tạo bot miễn phí tại https://bot.zapps.me rồi điền ZALO_BOT_TOKEN vào .env!',
      );
    }
    this.running = true;
    try {
      const me = await this.getMe();
      console.log(
        `💬 Zalo Bot "${me.display_name || me.bot_name || me.account_name || me.id || 'Yuxivo'}" đã online (Long Polling)! Admin Chat IDs: ${
          [...this.config.zalo.adminChatIds].join(', ') || '(CHƯA CẤU HÌNH — nhắn /start cho bot trên Zalo để lấy Chat ID)'
        }`,
      );
      await this.consumePendingRestartNotification();
    } catch (err) {
      console.warn(`[ZaloBot] getMe cảnh báo: ${(err as Error).message}`);
    }

    while (this.running) {
      try {
        const raw = await this.callApi<unknown>('getUpdates', { timeout: 30 });
        try {
          const items = Array.isArray(raw) ? raw : raw ? [raw] : [];
          const hasNonText = items.some((it) => {
            const ev = String((it as { event_name?: string })?.event_name ?? '');
            return Boolean(ev && ev !== 'message.text.received');
          });
          if (hasNonText) {
            fs.writeFileSync(
              path.join(this.config.paths.dataDir, 'last-zalo-media-update.json'),
              JSON.stringify(raw, null, 2),
              'utf8',
            );
          }
        } catch {
          // non-critical diagnostic snapshot
        }
        const messages = normalizeZaloUpdates(raw);
        for (const m of messages) {
          // Dispatch non-blocking so long FFmpeg Reel renders or AI turns NEVER freeze getUpdates polling!
          void this.handleMessage(m).catch((err) => {
            console.error(
              `[ZaloBot] Lỗi xử lý tin nhắn ${m.messageId}: ${(err as Error).message}`,
            );
          });
        }
      } catch (err) {
        if (!this.running) break;
        const msg = (err as Error).message;
        // 408 Request Timeout is expected during long-polling when no message arrived
        if (!/408|timeout/i.test(msg)) {
          console.warn(`[ZaloBot] Polling retry in 4s: ${msg}`);
          await new Promise((r) => setTimeout(r, 4000));
        }
      }
    }
  }

  /**
   * Waits for the first incoming Zalo message to capture the admin's chat_id during 1-click pairing.
   */
  async waitForPairingMessage(timeoutSec = 60): Promise<NormalizedZaloMessage | null> {
    const deadline = Date.now() + timeoutSec * 1000;
    while (Date.now() < deadline) {
      try {
        const remaining = Math.max(5, Math.min(25, Math.ceil((deadline - Date.now()) / 1000)));
        const raw = await this.callApi<unknown>('getUpdates', { timeout: remaining });
        const messages = normalizeZaloUpdates(raw);
        if (messages.length > 0) {
          return messages[0];
        }
      } catch (err) {
        const msg = (err as Error).message;
        if (!/408|timeout/i.test(msg)) {
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    }
    return null;
  }

  stop(): void {
    this.running = false;
  }
}
