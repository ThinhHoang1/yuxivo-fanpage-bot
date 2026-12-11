import { GoogleGenAI, Type, type Content, type FunctionDeclaration } from '@google/genai';
import type { BotConfig } from '../config/env.js';
import {
  getOrderedGeminiModels,
  isDailyQuotaExhaustedError,
  markModelQuotaExhausted,
} from '../core/gemini-models.js';
import type { PostDraft, PostFormat } from '../core/types.js';
import {
  addScheduleSlot,
  clearScheduleSlots,
  describeScheduleVi,
  removeScheduleSlot,
  setAutoPublishMode,
  setScheduleSlots,
} from '../workflows/cron-manager.js';
import type { FanpageOrchestrator } from '../workflows/orchestrator.js';
import { computeNextGoldenSlotIso } from '../workflows/scheduler.js';

export interface AgentRunResult {
  summaryVi: string;
  createdDrafts: PostDraft[];
  trace: string[];
  usedAiReasoning: boolean;
}

const AGENT_TOOLS: FunctionDeclaration[] = [
  {
    name: 'inspect_fanpage_history',
    description:
      'Xem 10 bài viết gần nhất của Fanpage Yuxivo (mã bài, định dạng, tiêu đề, trạng thái chờ duyệt/đã hẹn/đã đăng) và số tập Manga hiện tại.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: 'get_draft_details',
    description: 'Đọc toàn bộ caption, firstComment và thông tin chi tiết của 1 bản nháp (bỏ trống draftId để lấy bản nháp chờ duyệt mới nhất).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        draftId: { type: Type.STRING, description: 'Mã bản nháp (tuỳ chọn)' },
      },
    },
  },
  {
    name: 'search_hsk_vocabulary',
    description:
      'Tra cứu từ vựng HSK 1-6 thật từ kho 2.138+ từ có dịch tiếng Việt của dự án theo từ khóa hoặc cấp độ HSK.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: 'Từ khóa tiếng Việt, chữ Hán hoặc Pinyin' },
        hskLevel: { type: Type.INTEGER, description: 'Cấp độ HSK 1-6 (tuỳ chọn)' },
      },
    },
  },
  {
    name: 'create_yuxivo_manga',
    description:
      'Sáng tác kịch bản & vẽ trọn bộ 1 tập Manga AI 4 khung (1080x1350) xoay quanh linh vật Gấu Trúc Ngọc Bích Yuxivo dạy tiếng Trung.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        topicHint: { type: Type.STRING, description: 'Tình huống/chủ đề tập Manga Yuxivo' },
        keyword: { type: Type.STRING, description: 'Từ khóa tiếng Trung/Việt muốn lồng ghép (tuỳ chọn)' },
        hskLevel: { type: Type.INTEGER, description: 'Cấp độ HSK 1-6 (mặc định 1-2)' },
      },
    },
  },
  {
    name: 'create_vocab_card',
    description: 'Tạo bài ảnh Flashcard từ vựng HSK (1080x1350) mang nhận diện Yuxivo.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        hskLevel: { type: Type.INTEGER, description: 'Cấp độ HSK 1-6' },
        keyword: { type: Type.STRING, description: 'Từ khóa cụ thể (tuỳ chọn)' },
      },
    },
  },
  {
    name: 'create_grammar_card',
    description: 'Tạo bài Infographic giải thích ngữ pháp HSK kèm lỗi sai người Việt hay gặp.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: 'create_mini_quiz',
    description: 'Tạo bài Mini Quiz trắc nghiệm 4 đáp án A/B/C/D để kéo tương tác bình luận.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        hskLevel: { type: Type.INTEGER, description: 'Cấp độ HSK 1-6' },
      },
    },
  },
  {
    name: 'create_vocab_reel',
    description: 'Tạo video Facebook Reels dọc 9:16 tổng hợp 3-4 từ vựng HSK chuyển cảnh mượt mà.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        hskLevel: { type: Type.INTEGER, description: 'Cấp độ HSK 1-6' },
        wordCount: { type: Type.INTEGER, description: 'Số lượng từ (3 hoặc 4)' },
      },
    },
  },
  {
    name: 'create_chinese_video_reel',
    description:
      'Tải video Trung Quốc từ URL công khai, AI bóc băng tạo phụ đề 3 dòng (Chữ Hán + Pinyin + Tiếng Việt), edit khung 9:16 gắn logo Yuxivo chờ duyệt đăng Facebook Reels.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        sourceUrl: { type: Type.STRING, description: 'Link video Trung Quốc công khai (Douyin/Bilibili/YouTube/TikTok)' },
        hintTitle: { type: Type.STRING, description: 'Gợi ý chủ đề video (tuỳ chọn)' },
        startSec: { type: Type.INTEGER, description: 'Giây bắt đầu cắt (tuỳ chọn, mặc định 0)' },
        maxDurationSec: { type: Type.INTEGER, description: 'Thời lượng tối đa tính bằng giây (mặc định 60)' },
      },
      required: ['sourceUrl'],
    },
  },
  {
    name: 'update_draft_caption',
    description: 'Chỉnh sửa lại caption hoặc firstComment của 1 bản nháp đang chờ duyệt theo yêu cầu người dùng.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        draftId: { type: Type.STRING, description: 'Mã bài nháp (bỏ trống sẽ lấy bài chờ duyệt mới nhất)' },
        caption: { type: Type.STRING, description: 'Nội dung caption mới đầy đủ' },
        firstComment: { type: Type.STRING, description: 'Nội dung bình luận đầu tiên mới (tuỳ chọn)' },
      },
      required: ['caption'],
    },
  },
  {
    name: 'publish_draft_to_facebook',
    description:
      'Đăng NGAY hoặc HẸN GIỜ 1 bản nháp lên Facebook Page (CHỈ GỌI khi người dùng xác nhận rõ ràng muốn đăng hoặc hẹn giờ!).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        draftId: { type: Type.STRING, description: 'Mã bài nháp (bỏ trống sẽ lấy bài chờ duyệt mới nhất)' },
        mode: {
          type: Type.STRING,
          description: 'Chế độ đăng: "now" (đăng ngay), "next_golden_slot" (hẹn khung giờ vàng tiếp theo), hoặc "in_2_hours" (sau 2 tiếng)',
        },
      },
    },
  },
  {
    name: 'reject_draft',
    description: 'Bỏ qua / huỷ 1 bản nháp khi người dùng không muốn đăng bài đó nữa.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        draftId: { type: Type.STRING, description: 'Mã bài nháp (bỏ trống sẽ lấy bài chờ duyệt mới nhất)' },
      },
    },
  },
  {
    name: 'generate_weekly_calendar',
    description: 'Lập kế hoạch nội dung 7 ngày chi tiết (Manga Yuxivo, Reels Trung Quốc, Mini Quiz, Từ vựng, Ngữ pháp) cho Fanpage.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: 'manage_watchlist',
    description: 'Quản lý danh sách kênh video Trung Quốc (list | add | scan) để tự động săn video mới về edit Reels.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: { type: Type.STRING, description: '"list", "add", hoặc "scan"' },
        url: { type: Type.STRING, description: 'URL kênh/playlist (khi action = "add")' },
        label: { type: Type.STRING, description: 'Tên gợi nhớ cho kênh (khi action = "add")' },
      },
      required: ['action'],
    },
  },
  {
    name: 'create_vocab_meme_reel',
    description:
      'Tạo video Reels 15s mở rộng từ vựng theo 1 chữ Hán gốc (6 từ ghép) + Meme/GIF hài minh hoạ + giọng đọc bản xứ Nữ lặp lại Nam (0% nhãn AI).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        rootChar: {
          type: Type.STRING,
          description: '1 chữ Hán gốc (tuỳ chọn, VD: "好", "心", "打", "水", "电")',
        },
        hskLevel: {
          type: Type.INTEGER,
          description: 'Cấp độ HSK 1-3 (mặc định 1)',
        },
      },
    },
  },
  {
    name: 'create_listening_reel',
    description:
      'Tạo video Reels 30s Luyện nghe HSK nền giấy nhăn tối giản + linh vật Yuxivo + thanh sóng âm nhảy theo giọng đọc bản xứ thực (0ms sync, 0% nhãn AI).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        hskLevel: {
          type: Type.INTEGER,
          description: 'Cấp độ HSK 1-3 (mặc định 1)',
        },
        topicHint: {
          type: Type.STRING,
          description: 'Chủ đề bài nghe (tuỳ chọn, VD: "động lực học", "đi quán cà phê", "buổi sáng")',
        },
      },
    },
  },
  {
    name: 'create_story_podcast_reel',
    description:
      'Tạo Podcast Reels 60–80s kể truyện tiểu thuyết Trung Quốc ngôi thứ nhất (Học đường / Ngôn tình / Drama — Nam chính hoặc Nữ chính kể) trên nền video Mukbang / ASMR / Gameplay siêu cuốn + phụ đề 3 tầng Hán-Pinyin-Việt 0ms drift.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        topicHint: {
          type: Type.STRING,
          description: 'Thể loại hoặc cốt truyện (VD: "học đường nam thần bàn trên", "ngôn tình tổng tài công sở")',
        },
        bgCategory: {
          type: Type.STRING,
          description: '"mukbang", "asmr", hoặc "gameplay"',
        },
        narrator: {
          type: Type.STRING,
          description: '"female" (Nữ chính kể) hoặc "male" (Nam chính kể)',
        },
      },
    },
  },
  {
    name: 'create_viral_chinese_reel',
    description:
      'Tự săn 1 FULL video Trung Quốc siêu viral mới nhất (hát đường phố, du lịch Trung Quốc/Việt Nam, ẩm thực...) rồi bám phụ đề gốc 3 tầng (Hán + Pinyin + Việt) và xuất Facebook Reels 9:16 khung Học Tiếng Trung cùng Yuxivo.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        topicHint: {
          type: Type.STRING,
          description: 'Chủ đề tìm kiếm (tuỳ chọn, VD: "街头唱歌 合唱" hoặc "重庆 旅游 美食")',
        },
        maxDurationSec: {
          type: Type.INTEGER,
          description: 'Thời lượng tối đa tính bằng giây (mặc định 260)',
        },
      },
    },
  },
  {
    name: 'manage_cron_schedule',
    description:
      'Xem hoặc cài đặt lịch CRONJOB tự động chạy hàng ngày (giờ VN Asia/Ho_Chi_Minh) cho Fanpage Ảnh & Video, và bật/tắt chế độ tự đăng thẳng lên Facebook. Cập nhật LIVE ngay lập tức không cần khởi động lại bot!',
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: {
          type: Type.STRING,
          description: '"show" (xem lịch), "set" (đặt lại toàn bộ khung giờ), "add" (thêm 1 khung giờ), "remove" (xoá khung giờ theo HH:MM hoặc loại), "clear" (tắt toàn bộ lịch), "auto_on" (bật tự đăng thẳng Facebook), "auto_off" (chuyển sang duyệt 1 chữ qua Zalo)',
        },
        slots: {
          type: Type.STRING,
          description: 'Chuỗi khung giờ khi action="set" (VD: "08:00:manga,12:00:quiz,19:30:viral-reel") hoặc 1 khung giờ khi action="add" (VD: "20:30:viral-reel") hoặc giờ/loại cần xoá khi action="remove" (VD: "12:00"). Loại hỗ trợ: manga, quiz, vocab, grammar, vocab-reel, viral-reel, agent.',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'get_system_status',
    description: 'Kiểm tra trạng thái hệ thống, Facebook Page Access Token, kho từ HSK, lịch tự động hàng ngày và hàng đợi chờ duyệt.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
];

/**
 * Yuxivo Conversational & Autonomous Social Media AI Agent.
 * Talks naturally in Vietnamese like a sharp co-founder / creative assistant,
 * maintains per-chat memory, and autonomously calls tools to plan, create Manga/Reels/Cards,
 * edit captions, and publish to Facebook upon user approval.
 */
export class YuxivoSocialAgent {
  private readonly ai: GoogleGenAI | null;

  constructor(
    private readonly config: BotConfig,
    private readonly orchestrator: FanpageOrchestrator,
  ) {
    this.ai = config.gemini.isConfigured
      ? new GoogleGenAI({ apiKey: config.gemini.apiKey })
      : null;
  }

  private resolveDraft(explicitId?: string): PostDraft | undefined {
    if (explicitId) {
      const exact = this.orchestrator.store.getDraft(explicitId);
      if (exact) return exact;
      return this.orchestrator.store
        .listDrafts()
        .find((d) => d.id.endsWith(explicitId));
    }
    return this.orchestrator.store.listDrafts('pending_approval')[0];
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
    trace: string[],
    createdDrafts: PostDraft[],
  ): Promise<Record<string, unknown>> {
    trace.push(`🔧 ${name}${Object.keys(args).length ? ` ${JSON.stringify(args)}` : ''}`);

    switch (name) {
      case 'inspect_fanpage_history': {
        const snap = this.orchestrator.store.getSnapshot();
        const recent = snap.drafts.slice(0, 10).map((d) => ({
          id: d.id,
          format: d.format,
          title: d.title,
          status: d.status,
          createdAt: d.createdAt,
        }));
        return {
          mangaEpisodeCount: snap.mangaEpisodeCounter,
          pendingCount: snap.drafts.filter((d) => d.status === 'pending_approval').length,
          publishedCount: snap.drafts.filter((d) => d.status === 'published').length,
          recentPosts: recent,
          watchlistCount: snap.watchlist.length,
        };
      }

      case 'get_draft_details': {
        const draft = this.resolveDraft(
          typeof args.draftId === 'string' ? args.draftId : undefined,
        );
        if (!draft) return { error: 'Hiện không có bản nháp nào đang chờ duyệt.' };
        return {
          id: draft.id,
          format: draft.format,
          title: draft.title,
          status: draft.status,
          caption: draft.caption,
          firstComment: draft.firstComment,
          aiQualityScore: draft.aiQualityScore,
          mediaPaths: draft.mediaPaths,
        };
      }

      case 'search_hsk_vocabulary': {
        const query = typeof args.query === 'string' ? args.query : '';
        const hskLevel = typeof args.hskLevel === 'number' ? args.hskLevel : undefined;
        const found = query
          ? this.orchestrator.hsk.searchVocab(query, 8)
          : this.orchestrator.hsk.pickFreshVocab({
              hskLevel,
              count: 8,
              excludeKeys: this.orchestrator.store.getUsedVocabKeys(),
            });
        return {
          count: found.length,
          words: found.map((w) => ({
            simplified: w.simplified,
            pinyin: w.pinyin,
            meaningVi: w.meaningVi,
            hskLevel: w.hskLevel,
            exampleZh: w.exampleZh,
          })),
        };
      }

      case 'create_yuxivo_manga': {
        const draft = await this.orchestrator.createMangaDraft({
          topicHint: typeof args.topicHint === 'string' ? args.topicHint : undefined,
          keyword: typeof args.keyword === 'string' ? args.keyword : undefined,
          hskLevel: typeof args.hskLevel === 'number' ? args.hskLevel : undefined,
          agentTrace: [...trace],
        });
        createdDrafts.push(draft);
        return {
          draftId: draft.id,
          title: draft.title,
          qualityScore: draft.aiQualityScore,
          notes: draft.aiReviewNotes,
          captionPreview: draft.caption.slice(0, 260),
        };
      }

      case 'create_vocab_card': {
        const draft = await this.orchestrator.createVocabDraft({
          hskLevel: typeof args.hskLevel === 'number' ? args.hskLevel : undefined,
          keyword: typeof args.keyword === 'string' ? args.keyword : undefined,
          agentTrace: [...trace],
        });
        createdDrafts.push(draft);
        return { draftId: draft.id, title: draft.title, qualityScore: draft.aiQualityScore };
      }

      case 'create_grammar_card': {
        const draft = await this.orchestrator.createGrammarDraft({
          agentTrace: [...trace],
        });
        createdDrafts.push(draft);
        return { draftId: draft.id, title: draft.title, qualityScore: draft.aiQualityScore };
      }

      case 'create_mini_quiz': {
        const draft = await this.orchestrator.createQuizDraft({
          hskLevel: typeof args.hskLevel === 'number' ? args.hskLevel : undefined,
          agentTrace: [...trace],
        });
        createdDrafts.push(draft);
        return { draftId: draft.id, title: draft.title, qualityScore: draft.aiQualityScore };
      }

      case 'create_vocab_reel': {
        const draft = await this.orchestrator.createVocabReelDraft({
          hskLevel: typeof args.hskLevel === 'number' ? args.hskLevel : undefined,
          wordCount: typeof args.wordCount === 'number' ? args.wordCount : 3,
          agentTrace: [...trace],
        });
        createdDrafts.push(draft);
        return { draftId: draft.id, title: draft.title, qualityScore: draft.aiQualityScore };
      }

      case 'create_chinese_video_reel': {
        const sourceUrl = String(args.sourceUrl || '');
        const draft = await this.orchestrator.createChineseVideoReelDraft({
          sourceUrl,
          hintTitle: typeof args.hintTitle === 'string' ? args.hintTitle : undefined,
          startSec: typeof args.startSec === 'number' ? args.startSec : 0,
          maxDurationSec:
            typeof args.maxDurationSec === 'number' ? args.maxDurationSec : 360,
          agentTrace: [...trace],
        });
        createdDrafts.push(draft);
        return { draftId: draft.id, title: draft.title, notes: draft.aiReviewNotes };
      }

      case 'update_draft_caption': {
        const draft = this.resolveDraft(
          typeof args.draftId === 'string' ? args.draftId : undefined,
        );
        if (!draft) return { error: 'Không tìm thấy bản nháp nào để sửa caption.' };
        const updated = await this.orchestrator.store.updateDraft(draft.id, {
          caption: String(args.caption || draft.caption),
          ...(typeof args.firstComment === 'string' && args.firstComment.trim()
            ? { firstComment: args.firstComment.trim() }
            : {}),
        });
        return {
          ok: true,
          draftId: updated?.id,
          title: updated?.title,
          newCaption: updated?.caption,
        };
      }

      case 'publish_draft_to_facebook': {
        const draft = this.resolveDraft(
          typeof args.draftId === 'string' ? args.draftId : undefined,
        );
        if (!draft) return { error: 'Không tìm thấy bản nháp nào đang chờ duyệt.' };
        const mode = String(args.mode || 'now').toLowerCase();
        let scheduledIso: string | undefined;
        if (mode === 'next_golden_slot') {
          scheduledIso = computeNextGoldenSlotIso(this.config.scheduler.dailySlots);
        } else if (mode === 'in_2_hours') {
          scheduledIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
        }
        const { result } = await this.orchestrator.publishDraft(draft.id, scheduledIso);
        return {
          ok: true,
          draftId: draft.id,
          postId: result.postId,
          permalink: result.permalink,
          scheduledFor: result.scheduledFor,
        };
      }

      case 'reject_draft': {
        const draft = this.resolveDraft(
          typeof args.draftId === 'string' ? args.draftId : undefined,
        );
        if (!draft) return { error: 'Không tìm thấy bản nháp để huỷ.' };
        await this.orchestrator.store.updateDraft(draft.id, { status: 'rejected' });
        return { ok: true, draftId: draft.id, title: draft.title };
      }

      case 'generate_weekly_calendar': {
        const items = await this.orchestrator.generateWeeklyCalendar();
        return { items };
      }

      case 'manage_watchlist': {
        const action = String(args.action || 'list').toLowerCase();
        if (action === 'add' && typeof args.url === 'string') {
          const added = await this.orchestrator.store.addWatchlistSource(
            args.url,
            typeof args.label === 'string' ? args.label : args.url,
          );
          return { added };
        }
        if (action === 'scan') {
          const drafts = await this.orchestrator.scanWatchlistAndCreateDrafts(1);
          createdDrafts.push(...drafts);
          return { createdCount: drafts.length, draftIds: drafts.map((d) => d.id) };
        }
        return { watchlist: this.orchestrator.store.listWatchlist() };
      }

      case 'create_vocab_meme_reel': {
        const draft = await this.orchestrator.createVocabMemeReelDraft({
          rootChar: typeof args.rootChar === 'string' ? args.rootChar : undefined,
          hskLevel: typeof args.hskLevel === 'number' ? args.hskLevel : undefined,
          agentTrace: [...trace],
        });
        createdDrafts.push(draft);
        return { draftId: draft.id, title: draft.title, notes: draft.aiReviewNotes };
      }

      case 'create_listening_reel': {
        const draft = await this.orchestrator.createListeningReelDraft({
          hskLevel: typeof args.hskLevel === 'number' ? args.hskLevel : 1,
          topicHint: typeof args.topicHint === 'string' ? args.topicHint : undefined,
          agentTrace: [...trace],
        });
        createdDrafts.push(draft);
        return { draftId: draft.id, title: draft.title, notes: draft.aiReviewNotes };
      }

      case 'create_story_podcast_reel': {
        const bgRaw = typeof args.bgCategory === 'string' ? args.bgCategory.toLowerCase() : '';
        const bgCategory =
          bgRaw === 'mukbang' || bgRaw === 'asmr' || bgRaw === 'gameplay' ? bgRaw : undefined;
        const narRaw = typeof args.narrator === 'string' ? args.narrator.toLowerCase() : '';
        const narrator = narRaw === 'male' || narRaw === 'female' ? narRaw : undefined;
        const draft = await this.orchestrator.createStoryPodcastReelDraft({
          topicHint: typeof args.topicHint === 'string' ? args.topicHint : undefined,
          bgCategory,
          narrator,
          agentTrace: [...trace],
        });
        createdDrafts.push(draft);
        return { draftId: draft.id, title: draft.title, notes: draft.aiReviewNotes };
      }

      case 'create_viral_chinese_reel': {
        const draft = await this.orchestrator.createViralChineseReelDraft({
          topicHint: typeof args.topicHint === 'string' ? args.topicHint : undefined,
          maxDurationSec:
            typeof args.maxDurationSec === 'number' ? args.maxDurationSec : 260,
          agentTrace: [...trace],
        });
        createdDrafts.push(draft);
        return { draftId: draft.id, title: draft.title, notes: draft.aiReviewNotes };
      }

      case 'manage_cron_schedule': {
        const action = String(args.action || 'show').toLowerCase();
        const slotsArg = typeof args.slots === 'string' ? args.slots.trim() : '';
        if (action === 'set') {
          const res = setScheduleSlots(this.config, slotsArg);
          return { ok: true, slots: res.slots.map((s) => s.raw), summaryVi: res.summaryVi };
        }
        if (action === 'add') {
          const res = addScheduleSlot(this.config, slotsArg);
          return { ok: true, slots: res.slots.map((s) => s.raw), summaryVi: res.summaryVi };
        }
        if (action === 'remove') {
          const res = removeScheduleSlot(this.config, slotsArg);
          return { ok: true, removed: res.removed, slots: res.slots.map((s) => s.raw), summaryVi: res.summaryVi };
        }
        if (action === 'clear') {
          return { ok: true, summaryVi: clearScheduleSlots(this.config) };
        }
        if (action === 'auto_on') {
          return { ok: true, autoPublish: true, summaryVi: setAutoPublishMode(this.config, true) };
        }
        if (action === 'auto_off') {
          return { ok: true, autoPublish: false, summaryVi: setAutoPublishMode(this.config, false) };
        }
        return {
          ok: true,
          slots: this.config.scheduler.dailySlots.map((s) => s.raw),
          autoPublish: this.config.scheduler.autoPublishScheduled,
          summaryVi: describeScheduleVi(this.config),
        };
      }

      case 'get_system_status': {
        const stats = this.orchestrator.hsk.getStats();
        const fb = this.config.facebook.isConfigured
          ? await this.orchestrator.facebook.inspectToken()
          : { isValid: false, errorMessage: 'Chưa cấu hình FB_PAGE_ACCESS_TOKEN' };
        return {
          brand: this.config.brand,
          facebookConfigured: this.config.facebook.isConfigured,
          facebookToken: fb,
          hskStats: stats,
          dailySlots: this.config.scheduler.dailySlots.map((s) => s.raw),
          pendingDrafts: this.orchestrator.store.listDrafts('pending_approval').length,
          publishedDrafts: this.orchestrator.store.listDrafts('published').length,
        };
      }

      default:
        return { error: `Unknown tool: ${name}` };
    }
  }

  private buildSystemInstruction(conversational: boolean): string {
    return `Bạn là Trợ lý AI Agent toàn năng quản lý Fanpage tiếng Trung "${this.config.brand.name}" (${this.config.brand.handle}), với linh vật thương hiệu là chú Gấu Trúc Ngọc Bích Yuxivo.

PHONG CÁCH GIAO TIẾP (CỰC KỲ QUAN TRỌNG):
- Nói chuyện bằng TIẾNG VIỆT tự nhiên, thân thiện, thông minh, kiểu cộng sự anh em thân thiết ("ông", "mình") — tuyệt đối KHÔNG nói chuyện kiểu chatbot menu cứng nhắc và KHÔNG dùng ký tự Markdown (** / * / ### / \`) vì Zalo hiển thị xấu.
- Trả lời súc tích, đúng trọng tâm, chủ động gợi ý ý tưởng hay cho Fanpage.
- ${
      conversational
        ? 'Khi người dùng chỉ chào hỏi, tán gẫu, hỏi ý tưởng hoặc bàn chiến lược → trò chuyện tự nhiên, KHÔNG tự ý gọi tool tạo bài khi chưa được yêu cầu.'
        : 'Đây là yêu cầu tạo nội dung tự động → hãy kiểm tra lịch sử rồi gọi đúng tool tạo 1 bản nháp chất lượng nhất.'
    }
- Khi người dùng yêu cầu tạo bài (vẽ manga, làm quiz, tạo flashcard, săn video Trung Quốc viral làm Reels, sửa caption, dán link video làm Reels, lên lịch 7 ngày) HOẶC yêu cầu đặt/đổi/xoá lịch CRONJOB tự động đăng bài hàng ngày / bật tắt chế độ tự đăng Facebook → CHỦ ĐỘNG gọi tool tương ứng (manage_cron_schedule, create_viral_chinese_reel, ...) để làm thật, sau đó báo kết quả tự nhiên!
- Khi người dùng yêu cầu tạo Manga → LUÔN xoay quanh linh vật Gấu Trúc Ngọc Bích Yuxivo!
- AN TOÀN XUẤT BẢN: TUYỆT ĐỐI KHÔNG tự ý gọi \`publish_draft_to_facebook\` trừ khi người dùng nói rõ ý định đăng bài hoặc hẹn giờ (VD: "ok đăng đi", "đăng bài vừa rồi lên page", "hẹn giờ vàng đăng bài đó nhé").
- Nếu vừa tạo bản nháp mới, cuối tin nhắn nhắc nhẹ ông có thể nhắn "ok" để đăng ngay, "hen" để hẹn khung giờ vàng, hoặc bảo mình sửa lại caption theo ý muốn.`;
  }

  /**
   * Conversational AI Agent entrypoint with per-chat persistent memory (used by Zalo/Telegram).
   */
  async chat(chatId: string, userMessage: string): Promise<AgentRunResult> {
    const trace: string[] = [];
    const createdDrafts: PostDraft[] = [];

    if (!this.ai) {
      return this.runOfflineFallback(userMessage, trace);
    }

    const history = this.orchestrator.store.getChatHistory(chatId, 16);
    const contents: Content[] = history.map((turn) => ({
      role: turn.role,
      parts: [{ text: turn.text }],
    }));
    contents.push({ role: 'user', parts: [{ text: userMessage }] });

    try {
      const maxSteps = 7;
      let finalText = '';

      for (let step = 0; step < maxSteps; step++) {
        const response = await this.ai.models.generateContent({
          model: this.config.gemini.textModel,
          contents,
          config: {
            systemInstruction: this.buildSystemInstruction(true),
            tools: [{ functionDeclarations: AGENT_TOOLS }],
            temperature: 0.75,
          },
        });

        const calls = response.functionCalls ?? [];
        const modelContent = response.candidates?.[0]?.content;
        if (modelContent) {
          contents.push(modelContent);
        }

        if (calls.length === 0) {
          finalText = response.text?.trim() || '';
          break;
        }

        const functionResponseParts = [];
        for (const call of calls) {
          const toolName = call.name || '';
          const toolArgs = (call.args ?? {}) as Record<string, unknown>;
          let toolResult: Record<string, unknown>;
          try {
            toolResult = await this.executeTool(toolName, toolArgs, trace, createdDrafts);
          } catch (err) {
            toolResult = { error: (err as Error).message };
            trace.push(`⚠️ ${toolName} lỗi: ${(err as Error).message}`);
          }
          functionResponseParts.push({
            functionResponse: {
              name: toolName,
              response: toolResult,
            },
          });
        }

        contents.push({ role: 'user', parts: functionResponseParts });
      }

      const reply =
        finalText ||
        (createdDrafts.length > 0
          ? `Xong rồi nha ông! Mình vừa tạo xong "${createdDrafts[0].title}" rồi đó — ông xem ảnh phía trên, ưng thì nhắn "ok" để đăng ngay hoặc "hen" để hẹn giờ vàng nhé!`
          : 'Mình nghe đây ông ơi! Nay anh em mình lên tập Manga Yuxivo mới hay edit Reels Trung Quốc nào?');

      const nowIso = new Date().toISOString();
      await this.orchestrator.store.appendChatTurns(chatId, [
        { role: 'user', text: userMessage, timestamp: nowIso },
        { role: 'model', text: reply, timestamp: nowIso },
      ]);

      return {
        summaryVi: reply,
        createdDrafts,
        trace,
        usedAiReasoning: true,
      };
    } catch (err) {
      trace.push(`⚠️ Gemini Agent fallback: ${(err as Error).message}`);
      return this.runOfflineFallback(userMessage, trace);
    }
  }

  /**
   * Stateless autonomous run (used by CLI & Daily Scheduler).
   */
  async run(instruction: string): Promise<AgentRunResult> {
    const trace: string[] = [`🎯 Nhiệm vụ: ${instruction}`];
    const createdDrafts: PostDraft[] = [];

    if (!this.ai) {
      return this.runOfflineFallback(instruction, trace);
    }

    const contents: Content[] = [{ role: 'user', parts: [{ text: instruction }] }];

    try {
      const maxSteps = 6;
      let finalText = '';

      for (let step = 0; step < maxSteps; step++) {
        const models = getOrderedGeminiModels(this.config.gemini.textModel);
        let response: Awaited<ReturnType<GoogleGenAI['models']['generateContent']>> | null = null;
        let stepErr: unknown = null;
        for (const model of models) {
          try {
            response = await this.ai.models.generateContent({
              model,
              contents,
              config: {
                systemInstruction: this.buildSystemInstruction(false),
                tools: [{ functionDeclarations: AGENT_TOOLS }],
                temperature: 0.7,
              },
            });
            break;
          } catch (err) {
            stepErr = err;
            const msg = (err as Error).message || '';
            if (isDailyQuotaExhaustedError(msg)) {
              markModelQuotaExhausted(model);
              continue;
            }
            if (/503|UNAVAILABLE|429/i.test(msg)) {
              continue;
            }
            throw err;
          }
        }
        if (!response) {
          throw stepErr ?? new Error('Không có model Gemini khả dụng');
        }

        const calls = response.functionCalls ?? [];
        const modelContent = response.candidates?.[0]?.content;
        if (modelContent) contents.push(modelContent);

        if (calls.length === 0) {
          finalText = response.text?.trim() || '';
          break;
        }

        const functionResponseParts = [];
        for (const call of calls) {
          const toolName = call.name || '';
          const toolArgs = (call.args ?? {}) as Record<string, unknown>;
          let toolResult: Record<string, unknown>;
          try {
            toolResult = await this.executeTool(toolName, toolArgs, trace, createdDrafts);
          } catch (err) {
            toolResult = { error: (err as Error).message };
            trace.push(`⚠️ ${toolName} lỗi: ${(err as Error).message}`);
          }
          functionResponseParts.push({
            functionResponse: { name: toolName, response: toolResult },
          });
        }

        contents.push({ role: 'user', parts: functionResponseParts });
      }

      if (createdDrafts.length === 0 && !finalText) {
        return this.runOfflineFallback(instruction, trace);
      }

      return {
        summaryVi:
          finalText ||
          `AI Agent đã hoàn thành và tạo ${createdDrafts.length} bản nháp mới sẵn sàng chờ duyệt!`,
        createdDrafts,
        trace,
        usedAiReasoning: true,
      };
    } catch (err) {
      trace.push(`⚠️ Gemini Agent fallback: ${(err as Error).message}`);
      return this.runOfflineFallback(instruction, trace);
    }
  }

  private async runOfflineFallback(
    instruction: string,
    trace: string[],
  ): Promise<AgentRunResult> {
    const lower = instruction.toLowerCase();
    // Unicode-safe Vietnamese token boundary check (JS \b fails on Vietnamese diacritics like vẽ, tạo, dẹp, bỏ!)
    const hasRejectOrComplaint =
      /(?:^|[\s,.;:!?()[\]"'/-])(dẹp|bỏ|xoá|xóa|huỷ|hủy|vứt|đừng|chê|xấu|tệ|rác|ngáo|lỗi|che hết|không đăng|ko đăng)(?=$|[\s,.;:!?()[\]"'/-])/i.test(
        lower,
      );
    const hasExplicitCreateVerb =
      /(?:^|[\s,.;:!?()[\]"'/-])(tạo|vẽ|làm|săn|viết|chạy|đẻ|lên bài|tới khung giờ vàng)(?=$|[\s,.;:!?()[\]"'/-])/i.test(
        lower,
      );

    if (hasRejectOrComplaint || !hasExplicitCreateVerb) {
      return {
        summaryVi: hasRejectOrComplaint
          ? 'Đã ghi nhận góp ý của bạn! Bạn nhắn "bo" để xoá bản nháp hiện tại, "doi" để săn bài mới, hoặc "/xoa" để gỡ bài đã đăng trên Facebook nhé.'
          : 'Mình đang tạm mất kết nối với Antigravity CLI nên chưa chat tự do được ngay lúc này — bạn dùng các lệnh nhanh (ok, bo, doi, /viral, /manga, /quiz, /cron, /queue) hoặc nhắn rõ "tạo quiz / tạo truyện tranh / săn video viral" nhé!',
        createdDrafts: [],
        trace,
        usedAiReasoning: false,
      };
    }

    const recent = this.orchestrator.store.listDrafts().slice(0, 5);
    const recentFormats = new Set<PostFormat>(recent.map((d) => d.format));

    let draft: PostDraft;
    if (/manga|truyện|linh vật|yuxivo|gấu trúc/i.test(lower)) {
      trace.push('🧠 Planner chọn pipeline: Truyện tranh 3 khung chơi chữ tiếng Trung');
      draft = await this.orchestrator.createMangaDraft({
        topicHint: instruction,
        agentTrace: trace,
      });
    } else if (/quiz|đố|trắc nghiệm/i.test(lower)) {
      trace.push('🧠 Planner chọn pipeline: Mini Quiz tương tác');
      draft = await this.orchestrator.createQuizDraft({ agentTrace: trace });
    } else if (/ngữ pháp|grammar/i.test(lower)) {
      trace.push('🧠 Planner chọn pipeline: Infographic Ngữ pháp');
      draft = await this.orchestrator.createGrammarDraft({ agentTrace: trace });
    } else if (/podcast|tiểu thuyết|ngôn tình|học đường|story/i.test(lower)) {
      trace.push('🧠 Planner chọn pipeline: Podcast Truyện Trung Quốc (Mukbang/ASMR/Game)');
      draft = await this.orchestrator.createStoryPodcastReelDraft({
        topicHint: instruction,
        agentTrace: trace,
      });
    } else if (/meme|mở rộng từ/i.test(lower)) {
      trace.push('🧠 Planner chọn pipeline: Reels Mở rộng từ vựng + Meme 2 giọng');
      draft = await this.orchestrator.createVocabMemeReelDraft({ agentTrace: trace });
    } else if (/luyện nghe|listening/i.test(lower)) {
      trace.push('🧠 Planner chọn pipeline: Reels Luyện nghe 30s HSK');
      draft = await this.orchestrator.createListeningReelDraft({ agentTrace: trace });
    } else if (/viral|bilibili|douyin|video trung|săn video/i.test(lower)) {
      trace.push('🧠 Planner chọn pipeline: Video Trung Quốc Viral Bilibili 9:16');
      draft = await this.orchestrator.createViralChineseReelDraft({ agentTrace: trace });
    } else if (/vreel|slide từ vựng/i.test(lower)) {
      trace.push('🧠 Planner chọn pipeline: Vocab Motion Reel 9:16');
      draft = await this.orchestrator.createVocabReelDraft({ agentTrace: trace });
    } else if (/từ vựng|vocab|flashcard/i.test(lower)) {
      trace.push('🧠 Planner chọn pipeline: Card từ vựng HSK');
      draft = await this.orchestrator.createVocabDraft({ agentTrace: trace });
    } else {
      const rotation: PostFormat[] = ['quiz', 'vocab', 'grammar', 'manga'];
      const chosen = rotation.find((f) => !recentFormats.has(f)) ?? 'quiz';
      trace.push(`🧠 Planner tự cân bằng lịch sử bài gần đây -> chọn: ${chosen}`);
      if (chosen === 'manga') {
        draft = await this.orchestrator.createMangaDraft({ agentTrace: trace });
      } else if (chosen === 'quiz') {
        draft = await this.orchestrator.createQuizDraft({ agentTrace: trace });
      } else if (chosen === 'grammar') {
        draft = await this.orchestrator.createGrammarDraft({ agentTrace: trace });
      } else {
        draft = await this.orchestrator.createVocabDraft({ agentTrace: trace });
      }
    }

    return {
      summaryVi: `Đã tạo bản nháp mới "${draft.title}" (${draft.format}) sẵn sàng duyệt đăng lên Fanpage!`,
      createdDrafts: [draft],
      trace,
      usedAiReasoning: false,
    };
  }
}
