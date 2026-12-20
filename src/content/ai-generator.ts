import { GoogleGenAI } from '@google/genai';
import type { BotConfig } from '../config/env.js';
import {
  isAntigravityDirectEnabled,
  runAntigravityJsonPrompt,
} from '../core/antigravity-llm.js';
import {
  getOrderedGeminiModels,
  isDailyQuotaExhaustedError,
  markModelQuotaExhausted,
} from '../core/gemini-models.js';
import type {
  BubblePosition,
  GrammarItem,
  HanziStoryPayload,
  MangaEpisode,
  NativeVsTextbookScript,
  PostFormat,
  QualityReviewResult,
  QuizPayload,
  ReflexChallengeScript,
  SlangTrapPayload,
  VocabItem,
  WeeklyCalendarItem,
} from '../core/types.js';
import {
  generateHanziStoryWithAi,
  generateNativeVsTextbookWithAi,
  generateReflexChallengeWithAi,
  generateSlangTrapWithAi,
} from './viral-formats-generator.js';
import type { ComicSpeechBubble } from '../media/comic-strip-renderer.js';
import type { ListeningReelScript } from '../media/listening-reel-studio.js';
import type { StoryNarrator, StoryPodcastScript } from '../media/story-podcast-reel-studio.js';
import type { BgVideoCategory } from '../media/background-video-source.js';
import type { VocabMemeReelScript } from '../media/vocab-meme-reel-studio.js';

export interface ThreePanelComicScript {
  titleVi: string;
  punWord: {
    zh: string;
    pinyin: string;
    literalVi: string;
    realMeaningVi: string;
  };
  panel1SceneEn: string;
  panel2SceneEn: string;
  panel3SceneEn: string;
  bubbles: ComicSpeechBubble[];
  caption: string;
  firstComment: string;
}

/**
 * Character Bible for the Yuxivo Mascot — used across every AI Manga script and artwork prompt
 * to guarantee strong visual continuity across episodes and panels.
 */
export const YUXIVO_MASCOT_BIBLE = `
MASCOT IDENTITY — "YUXIVO" (Linh vật Gấu Trúc Ngọc Bích):
- Species & Face: Cute chibi-anime jade-themed giant panda mascot with a round snowy-white head, rounded black panda ears, big sparkling dark oval eye patches with bright white highlights, warm rosy pink cheeks, small dark button nose, and super expressive joyful/curious/flustered anime expressions.
- Signature Accessories (MUST appear consistently):
  1. A small glowing GOLDEN BAMBOO LEAF badge pinned near the right ear or collar.
  2. A cozy JADE-EMERALD GREEN (#10B981) hoodie or scarf with golden trim accents and a subtle speech-bubble emblem.
- Personality: Friendly, witty, slightly goofy Vietnamese-Mandarin learner buddy exploring real daily life in China (ordering milk tea, bargaining at night markets, riding the subway, office banter, hilarious Chinese tone misunderstandings).
- Art Style: Clean modern Japanese/Chinese web-manga cel-shaded illustration, crisp ink outlines, vibrant warm daylight palette with jade-green and golden accents, expressive manga emotion effects (sparkles, sweat drops, blush lines), cozy background details.
- CRITICAL ARTWORK RULE: Generate PURE ILLUSTRATION ONLY. Absolutely NO text, NO letters, NO Chinese characters, NO speech bubbles, NO watermarks inside the drawn image (speech bubbles are typeset cleanly afterward).
`.trim();

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

function safeParseJson<T>(raw: string): T | null {
  try {
    return JSON.parse(stripJsonFences(raw)) as T;
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(raw.slice(start, end + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export class AiContentGenerator {
  private readonly ai: GoogleGenAI | null;

  constructor(private readonly config: BotConfig) {
    this.ai = config.gemini.isConfigured
      ? new GoogleGenAI({ apiKey: config.gemini.apiKey })
      : null;
  }

  private async askJson<T>(prompt: string, systemInstruction: string): Promise<T | null> {
    // 1. Primary engine: Antigravity CLI directly (zero GEMINI_API_KEY / 20-RPD limit!)
    if (isAntigravityDirectEnabled(this.config)) {
      try {
        const raw = await runAntigravityJsonPrompt({
          config: this.config,
          prompt,
          systemInstruction,
          timeoutSec: 45,
        });
        const parsed = safeParseJson<T>(raw);
        if (parsed) return parsed;
      } catch (err) {
        console.warn(
          `[AiContentGenerator] Antigravity CLI tạm lỗi, thử fallback Gemini SDK: ${(err as Error).message.slice(0, 140)}`,
        );
      }
    }

    // 2. Secondary fallback: Gemini API key 8-model pool (if configured)
    if (!this.ai) return null;
    const candidateModels = getOrderedGeminiModels(this.config.gemini.textModel);
    for (const model of candidateModels) {
      try {
        const response = await this.ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            systemInstruction,
            responseMimeType: 'application/json',
            temperature: 0.85,
            abortSignal: AbortSignal.timeout(25_000),
          },
        });
        const text = response.text ?? '';
        const parsed = safeParseJson<T>(text);
        if (parsed) return parsed;
      } catch (err) {
        const msg = (err as Error).message || '';
        console.warn(
          `[AiContentGenerator] Model ${model} lỗi: ${msg.slice(0, 140)}`,
        );
        if (isDailyQuotaExhaustedError(msg)) {
          markModelQuotaExhausted(model);
        } else if (/503|UNAVAILABLE|high demand|overloaded|abort|timeout/i.test(msg)) {
          // Short 3-minute cooldown for overloaded/stalled models so subsequent requests jump directly to live healthy models
          markModelQuotaExhausted(model, 3 * 60 * 1000);
        }
      }
    }
    return null;
  }

  /**
   * Generates a hilarious 3-panel vertical Chinese wordplay/pun/idiom comic script
   * starring the cute chibi Panda & White Duck buddies (matching `assets/comic-style-ref.jpg`).
   * Zero corporate mascot hoodie/logo spam, real educational punchline with Chinese + Pinyin!
   */
  async generateThreePanelComic(params: {
    topicHint?: string;
    recentTitles?: string[];
  }): Promise<ThreePanelComicScript> {
    const recentBlock =
      params.recentTitles && params.recentTitles.length > 0
        ? `\nCÁC CHỦ ĐỀ ĐÃ VẼ GẦN ĐÂY (TUYỆT ĐỐI KHÔNG TRÙNG LẠI!):\n${params.recentTitles
            .slice(0, 12)
            .map((t) => `- ${t}`)
            .join('\n')}\n`
        : '';

    const systemInstruction = `Bạn là biên kịch truyện tranh 3 khung siêu mặn, hài duyên kiểu truyện tranh Cáo/Vịt Trắng triệu like trên Facebook Việt Nam cho Fanpage "Học Tiếng Trung cùng Yuxivo".
PHONG CÁCH CỐT LÕI (BẮT BUỘC):
- Hài ĐỜI THẬT, PHŨ, CÀ KHỊA, BẤT NGỜ như truyện *Sủi cảo (shuǐjiǎo) vs Đi ngủ (shuìjiào)*!
- TUYỆT ĐỐI CẤM kiểu mở bài giáo án ("Chỉ tao mẹo nhớ...", "Hôm nay học từ...", "Đố mày...").
- TUYỆT ĐỐI CẤM tự giải thích miếng hài kiểu sượng trân ở khung 3 ("Là X ba ơi, không phải Y!!"). Thay vào đó, khung 3 là cú CÀ KHỊA PHŨ PHÀNG mặt tỉnh bơ của đứa bạn thân (vừa phũ vừa tự nhiên chêm đúng chữ Hán + Pinyin chuẩn).
- BẮT BUỘC có BỐI CẢNH ĐỜI THẬT cụ thể (quán dimsum/lẩu, quán trà sữa, văn phòng với sếp, quán cà phê hẹn hò crush, siêu thị, tiệm cắt tóc, xe taxi...) và NHÂN VẬT PHỤ (cô chủ quán hiền hậu, anh sếp nghiêm khắc, crush xinh đẹp, chú tài xế...) — TUYỆT ĐỐI KHÔNG vẽ 2 con đứng giữa nền xanh trống trơn!
Nhân vật cố định:
- Vịt Trắng (chú vịt trắng chibi mỏ vàng, tự tin thái quá, hay sĩ diện nói tiếng Trung rồi gây hoạ cười xỉu).
- Gấu Trúc (chú gấu trúc chibi tròn vo đeo khăn cổ xanh lá, mặt tỉnh bơ cực phũ, thích đứng nhìn bạn gặp nạn rồi cà khịa).
TUYỆT ĐỐI KHÔNG quảng cáo app, KHÔNG gắn link web/app!`;

    const prompt = `Hãy sáng tác 1 tập truyện tranh ĐÚNG 3 KHUNG DỌC theo công thức hài bùng nổ (GIỐNG MẪU SỦI CẢO VS ĐI NGỦ):
- KHUNG 1 (1 bóng thoại — Tình huống đời thật + nói nhầm cực tự nhiên): Diễn ra tại 1 địa điểm thật (quán ăn, công sở, hẹn hò crush, siêu thị, tiệm trà sữa, taxi...) có nhân vật phụ. Vịt Trắng (hoặc Gấu Trúc) tự tin nói 1 câu tiếng Trung giao tiếp thật nhưng lỡ đọc nhầm 1 thanh điệu hoặc hiểu sai nghĩa từ lóng/thành ngữ. Đứa bạn đứng cạnh tái mặt đổ mồ hôi.
- KHUNG 2 (0 BÓNG THOẠI — CÂM HOÀN TOÀN ĐỂ HÌNH ẢNH TẠO CÚ TWIST CƯỜI SẶC!): Nhân vật phụ tin sái cổ và thực hiện ngay hành động hiểu nhầm cực phi lý/sốc (VD: cô chủ quán đặt Vịt lên giường đắp chăn cho đi ngủ ngay giữa quán; crush đỏ mặt tát 1 phát bay mũ; anh bảo vệ bế ra cửa; sếp xách nguyên chảo mực hoặc thùng đồ đuổi ra đường...). Vịt Trắng trợn mắt kinh hoàng, đổ mồ hôi — KHÔNG CÓ BONG BÓNG THOẠI Ở KHUNG 2!
- KHUNG 3 (1 bóng thoại — Cú chốt CÀ KHỊA PHŨ PHÀNG): Đứa bạn còn lại mặt tỉnh bơ/đểu cáng vừa tận hưởng (ăn phần ngon, uống trà sữa, chụp ảnh dìm...) vừa thả đúng 1 câu cà khịa cực ngắn (<= 11 từ) lồng tự nhiên chữ Hán + Pinyin ĐÚNG (VD: "Ngủ ngon nha! Sủi cảo là 水饺 (shuǐjiǎo)!", "Tát êm không? Xin hỏi là 请问 (qǐngwèn) mà!"), trong khi nạn nhân nằm bẹp/mếu máo ở phía sau!

${params.topicHint ? `Yêu cầu chủ đề: "${params.topicHint}"` : 'Tự chọn 1 pha nhầm thanh điệu hoặc tiếng lóng/thành ngữ tiếng Trung ĐỜI THƯỜNG CỰC MẶN (VD: 请问 xin hỏi vs 请吻 xin hôn, 买 mua vs 卖 bán, 汤 canh vs 糖 đường, 熊猫 gấu trúc vs 胸毛 lông ngực, 眼镜 kính mắt vs 眼睛 mắt, 炒鱿鱼 bị đuổi việc vs xào mực, 吃醋 ghen vs uống giấm, 绿帽子 cắm sừng vs mũ xanh, 放鸽子 leo cây vs thả bồ câu, 拍马屁 nịnh sếp vs vỗ mông ngựa, 摸鱼 trốn việc vs bắt cá... — CHỌN TỪ CHƯA CÓ TRONG DANH SÁCH ĐÃ VẼ!).'}${recentBlock}

QUY TẮC KỸ THUẬT BẮT BUỘC:
1. "panel1SceneEn", "panel2SceneEn", "panel3SceneEn" viết bằng tiếng Anh chi tiết: mô tả rõ BỐI CẢNH ĐỜI THẬT (wooden restaurant counter with steamer baskets, cozy cafe table, office desk with laptop, street milk tea shop...), NHÂN VẬT PHỤ (kindly Chinese auntie shopkeeper, stern boss, blushing girl crush...), biểu cảm cực lố, giữ nét hoạt hình phẳng pastel viền nâu đậm đồng bộ style mẫu, chừa góc trên thoáng cho bong bóng thoại, KHÔNG có chữ hay bong bóng thoại trong tranh!
2. Mảng "bubbles" gồm ĐÚNG 2 BONG BÓNG THOẠI (chỉ ở panel 1 và panel 3 — TUYỆT ĐỐI KHÔNG đặt bong bóng thoại ở panel 2 để khung 2 im lặng tạo hiệu ứng hài thị giác tối đa!):
   - Panel 1: 1 bóng thoại ngắn <= 11 từ (side: "left", tailDirection: "down-right").
   - Panel 3: 1 bóng thoại cà khịa chốt hạ <= 11 từ (side: "left" hoặc "right").
3. "caption": Caption Facebook 100% tiếng Việt tự nhiên, mặn mòi (70–130 từ): 1 câu mở đầu cười xỉu theo tình huống, giải thích gọn cặp từ/nghĩa đen vs nghĩa thật (chữ Hán + Pinyin + ví dụ ngắn), 1 câu hỏi kéo comment + 4–5 hashtag (#HocTiengTrung #TiengTrungHaiHuoc #Yuxivo ...), KHÔNG link app/web!
4. "firstComment": 1 comment hài hước mở tương tác (KHÔNG link app/web).

Trả về JSON duy nhất:
{
  "titleVi": "Tiêu đề ngắn mặn mòi <= 52 ký tự",
  "punWord": {
    "zh": "请问 / 请吻",
    "pinyin": "qǐngwèn / qǐngwěn",
    "literalVi": "xin hãy hôn (thanh 3)",
    "realMeaningVi": "xin hỏi (thanh 4)"
  },
  "panel1SceneEn": "Flat 2D pastel cartoon scene at a cozy street cafe corner with tables and potted plants: enthusiastic chibi white duck waving politely at a cute young woman holding a coffee cup, while chibi panda wearing a green neckerchief sweats nervously in the background, warm pastel tones with soft mint-green sky, open space in top-left corner, NO text, NO speech bubbles",
  "panel2SceneEn": "Flat 2D pastel cartoon scene at the same street cafe: the young woman blushes bright red and swings her handbag dramatically bonking the shocked white duck who has dizzy stars and sweat drops flying around its head with a tiny ?! reaction vibe, while panda hides behind a menu sweating, NO text, NO speech bubbles",
  "panel3SceneEn": "Flat 2D pastel cartoon scene: smug chibi panda casually sipping iced bubble tea in the foreground waving cheerfully, while in the background the white duck lies flat on a cafe bench holding an ice pack on its bump crying dramatically, open space in top-left corner, NO text, NO speech bubbles",
  "bubbles": [
    { "panel": 1, "text": "Chị ơi, cho em 请吻 (qǐngwěn) đường chút!", "side": "left", "tailDirection": "down-right", "maxWidthPercent": 42, "fontSizePx": 23 },
    { "panel": 3, "text": "Êm không? Xin hỏi là 请问 (qǐngwèn) nha!", "side": "left", "tailDirection": "down-right", "maxWidthPercent": 42, "fontSizePx": 23 }
  ],
  "caption": "...",
  "firstComment": "..."
}`;

    const aiRes = await this.askJson<ThreePanelComicScript>(prompt, systemInstruction);
    if (
      aiRes &&
      aiRes.titleVi &&
      aiRes.panel1SceneEn &&
      aiRes.panel2SceneEn &&
      aiRes.panel3SceneEn &&
      Array.isArray(aiRes.bubbles) &&
      aiRes.bubbles.length >= 2
    ) {
      return {
        titleVi: aiRes.titleVi.trim(),
        punWord: aiRes.punWord ?? {
          zh: '吃醋',
          pinyin: 'chī cù',
          literalVi: 'uống giấm',
          realMeaningVi: 'ghen tuông',
        },
        panel1SceneEn: aiRes.panel1SceneEn.trim(),
        panel2SceneEn: aiRes.panel2SceneEn.trim(),
        panel3SceneEn: aiRes.panel3SceneEn.trim(),
        bubbles: aiRes.bubbles.map((b) => ({
          panel: (b.panel === 1 || b.panel === 2 || b.panel === 3 ? b.panel : 1) as 1 | 2 | 3,
          text: String(b.text || '').trim(),
          side: b.side === 'right' || b.side === 'center' ? b.side : 'left',
          vertical: b.vertical === 'bottom' ? 'bottom' : 'top',
          tailDirection:
            b.tailDirection === 'down-left' || b.tailDirection === 'none'
              ? b.tailDirection
              : 'down-right',
          maxWidthPercent: Math.max(30, Math.min(46, Number(b.maxWidthPercent ?? 40))),
          fontSizePx: Math.max(20, Math.min(27, Number(b.fontSizePx ?? 23))),
        })),
        caption: aiRes.caption?.trim() || aiRes.titleVi,
        firstComment:
          aiRes.firstComment?.trim() ||
          '👇 Bạn còn biết cụm từ tiếng Trung nào dịch nghĩa đen nghe hài xỉu không? Comment để Gấu Trúc & Vịt Trắng lên sóng tập sau nha!',
      };
    }

    // Deterministic funny fallback (only if both Antigravity & Gemini are completely unavailable)
    return {
      titleVi: 'Gấu Trúc bảo 吃醋 và pha xử lý đi vào lòng đất của Vịt Trắng',
      punWord: {
        zh: '吃醋',
        pinyin: 'chī cù',
        literalVi: 'uống giấm',
        realMeaningVi: 'ghen tuông',
      },
      panel1SceneEn:
        'Chubby cute chibi giant panda on the left pouting jealously with crossed arms while cheeky chibi white duck on the right tilts its head listening, soft pastel mint-sage green sky backdrop with flat clouds, open space in top-left corner, NO text, NO speech bubbles',
      panel2SceneEn:
        'Cheeky chibi white duck enthusiastically pouring a giant bottle of vinegar into a cup and shoving it toward the horrified chibi panda who sweats profusely with wide shocked eyes, soft pastel mint-sage green backdrop, open space in top-right corner, NO text, NO speech bubbles',
      panel3SceneEn:
        'Chibi panda collapsing dramatically holding its sour puckered face while chibi white duck stands smugly squinting its eyes holding the empty vinegar bottle, soft pastel mint-sage green backdrop, open space in top-left corner, NO text, NO speech bubbles',
      bubbles: [
        {
          panel: 1,
          text: 'Thấy crush đi với đứa khác tao 吃醋 (chī cù) quá mày!',
          side: 'left',
          tailDirection: 'down-right',
          maxWidthPercent: 42,
          fontSizePx: 23,
        },
        {
          panel: 2,
          text: 'Thèm uống giấm hả? Nè tao rót đầy ly cho uống đã luôn!',
          side: 'right',
          tailDirection: 'down-left',
          maxWidthPercent: 42,
          fontSizePx: 23,
        },
        {
          panel: 3,
          text: 'Giấm cái đầu mày! 吃醋 là ĐANG GHEN đó!!',
          side: 'left',
          tailDirection: 'down-right',
          maxWidthPercent: 42,
          fontSizePx: 23,
        },
      ],
      caption: [
        'Tâm sự chuyện tình cảm với đứa bạn mới học tiếng Trung và cái kết chua loét 😂',
        '',
        '📌 Cụm từ hôm nay: 吃醋 (chī cù)',
        '• Nghĩa đen: ăn / uống giấm',
        '• Nghĩa thực tế: ghen tuông, ghen tỵ trong tình yêu',
        '• Ví dụ: 别吃醋了！(Bié chī cù le! = Đừng ghen nữa mà!)',
        '',
        '👇 Tag ngay đứa bạn hay "uống giấm" hoặc hay hiểu nhầm nghĩa đen như Vịt Trắng vào đây nha!',
        '',
        '#HocTiengTrung #TiengTrungHaiHuoc #TiengTrungMoiNgay #Yuxivo #TruyenTranhTiengTrung',
      ].join('\n'),
      firstComment:
        '👇 Tập sau bạn muốn Gấu Trúc & Vịt Trắng xử lý cụm từ tiếng Trung lầy lội nào? Comment bên dưới nha!',
    };
  }

  /**
   * Generates a 4-panel (4-koma) Manga Episode starring the Yuxivo Jade Panda mascot.
   */
  async generateMangaEpisode(params: {
    episodeNumber: number;
    targetVocab: VocabItem[];
    topicHint?: string;
  }): Promise<MangaEpisode> {
    const { episodeNumber, targetVocab, topicHint } = params;
    const primary = targetVocab[0];
    const vocabSummary = targetVocab
      .map((v) => `${v.simplified} (${v.pinyin}) = ${v.meaningVi} [HSK ${v.hskLevel}]`)
      .join('; ');

    const systemInstruction = `Bạn là biên kịch Manga 4 khung (4-koma) kiêm giảng viên tiếng Trung HSK cho Fanpage "${this.config.brand.name}" (${this.config.brand.handle}).
Phong cách: hài hước, đời thường, cực kỳ gần gũi với bạn trẻ Việt Nam học tiếng Trung.
Nhân vật chính BẮT BUỘC là linh vật Yuxivo — chú Gấu Trúc Ngọc Bích mặc hoodie xanh ngọc bích cài lá trúc vàng.
Mọi chữ Hán và Pinyin (có đủ dấu thanh điệu ā á ǎ à) PHẢI chuẩn xác 100%, không bao giờ bịa Pinyin sai.`;

    const prompt = `Hãy viết kịch bản tập Manga #${episodeNumber} gồm ĐÚNG 4 khung (Khởi - Thừa - Chuyển - Hợp) xoay quanh linh vật Yuxivo!
Từ vựng HSK mục tiêu phải lồng ghép tự nhiên vào lời thoại: ${vocabSummary}
${topicHint ? `Chủ đề/tình huống người dùng yêu cầu: ${topicHint}` : 'Tự chọn một tình huống đời thường hài hước/đáng yêu ở Trung Quốc hoặc khi học tiếng Trung (quán trà sữa, chợ đêm, tàu điện ngầm, phỏng vấn, nhầm thanh điệu, tán gẫu cùng bạn Trung Quốc...).'}

Quy tắc cho scenePromptEn (tiếng Anh) của từng khung:
- Phải bám sát character bible sau:
${YUXIVO_MASCOT_BIBLE}
- Mô tả rõ biểu cảm, góc máy, hành động của gấu trúc Yuxivo (mặc hoodie xanh ngọc bích + lá trúc vàng), nhân vật phụ (nếu có), bối cảnh ấm áp sống động.
- BẮT BUỘC kết thúc mỗi scenePromptEn bằng: "clean anime manga cel-shaded art, vibrant warm lighting, NO text, NO speech bubbles, NO letters, NO watermark".

Trả về JSON theo đúng cấu trúc:
{
  "titleVi": "Tiêu đề tập truyện hấp dẫn (<= 55 ký tự)",
  "titleZh": "Tiêu đề ngắn tiếng Trung",
  "hookVi": "Câu mở đầu gây tò mò 1 dòng",
  "themeTag": "Ví dụ: Đời sống • HSK ${primary.hskLevel}",
  "mood": "funny | wholesome | relatable | clever",
  "targetWords": [
    { "zh": "${primary.simplified}", "pinyin": "${primary.pinyin}", "vi": "${primary.meaningVi}" }
  ],
  "panels": [
    {
      "index": 1,
      "scenePromptEn": "Detailed English visual prompt starring Yuxivo panda mascot...",
      "speaker": "Yuxivo (hoặc tên nhân vật phụ)",
      "dialogueZh": "Câu thoại tiếng Trung tự nhiên, ngắn gọn <= 18 chữ Hán",
      "dialoguePinyin": "Pinyin có dấu thanh điệu chuẩn 100%",
      "dialogueVi": "Dịch tiếng Việt tự nhiên, hài hước <= 65 ký tự",
      "sfx": "Hiệu ứng ngắn ví dụ: 哇! hoặc 咦?!",
      "bubblePosition": "top-left | top-right | bottom-left | bottom-right"
    }
  ],
  "caption": "Caption Facebook tiếng Việt cuốn hút (120-200 từ): hook vui về tập truyện tiếng Trung, giải thích nhanh cụm từ tiếng Trung trong truyện + mẹo dùng thực tế, câu hỏi CTA kéo comment + 5-7 hashtag tiếng Việt & tiếng Trung.",
  "firstComment": "${this.config.brand.includeAppLink && this.config.brand.ctaUrl ? `Comment đầu tiên thân thiện gắn link học miễn phí tại ${this.config.brand.ctaUrl} và gợi ý comment chủ đề tập tiếp theo.` : 'Comment đầu tiên thân thiện hỏi người xem tình huống/cụm từ tiếng Trung muốn xem ở tập tiếp theo (TUYỆT ĐỐI KHÔNG gắn link web/app).'}"
}`;

    const aiResult = await this.askJson<{
      titleVi: string;
      titleZh: string;
      hookVi: string;
      themeTag: string;
      mood?: MangaEpisode['mood'];
      targetWords?: Array<{ zh: string; pinyin: string; vi: string }>;
      panels?: Array<{
        index?: number;
        scenePromptEn: string;
        speaker: string;
        dialogueZh: string;
        dialoguePinyin: string;
        dialogueVi: string;
        sfx?: string;
        bubblePosition?: BubblePosition;
      }>;
      caption: string;
      firstComment: string;
    }>(prompt, systemInstruction);

    const defaultPositions: BubblePosition[] = [
      'top-right',
      'top-left',
      'top-right',
      'bottom-left',
    ];

    if (aiResult && Array.isArray(aiResult.panels) && aiResult.panels.length === 4) {
      return {
        episodeNumber,
        titleVi: aiResult.titleVi || `Yuxivo và bí kíp dùng "${primary.simplified}"`,
        titleZh: aiResult.titleZh || `玉西沃学“${primary.simplified}”`,
        hookVi: aiResult.hookVi || `Một pha ứng xử cực đáng yêu của gấu trúc Yuxivo!`,
        themeTag: aiResult.themeTag || `Yuxivo Manga • HSK ${primary.hskLevel}`,
        mood: aiResult.mood || 'funny',
        targetWords:
          aiResult.targetWords && aiResult.targetWords.length > 0
            ? aiResult.targetWords.slice(0, 3)
            : targetVocab.slice(0, 3).map((v) => ({
                zh: v.simplified,
                pinyin: v.pinyin,
                vi: v.meaningVi,
              })),
        panels: aiResult.panels.map((p, idx) => ({
          index: idx + 1,
          scenePromptEn: p.scenePromptEn,
          speaker: p.speaker || 'Yuxivo',
          dialogueZh: p.dialogueZh,
          dialoguePinyin: p.dialoguePinyin,
          dialogueVi: p.dialogueVi,
          sfx: p.sfx,
          bubblePosition: p.bubblePosition || defaultPositions[idx],
        })),
        caption: aiResult.caption,
        firstComment:
          aiResult.firstComment ||
          (this.config.brand.includeAppLink && this.config.brand.ctaUrl
            ? `🐼 Muốn luyện phát âm & giao tiếp cùng gấu trúc ${this.config.brand.name}? Vào học miễn phí tại ${this.config.brand.ctaUrl} nhé! Tập sau bạn muốn Yuxivo đi đâu nào? 👇`
            : `👇 Bạn từng gặp pha hiểu nhầm tiếng Trung nào tương tự chưa? Comment tình huống bạn muốn tụi mình vẽ tập sau nha! 🐼`),
      };
    }

    // High-quality deterministic offline Manga Episode fallback
    const word = primary;
    const topicSuffix = topicHint ? ` (${topicHint})` : '';
    return {
      episodeNumber,
      titleVi: `Yuxivo thực chiến "${word.simplified}"${topicSuffix}`,
      titleZh: `小熊猫学“${word.simplified}”`,
      hookVi: `Khi gấu trúc Yuxivo tự tin ra đường nói tiếng Trung và cái kết...`,
      themeTag: `Yuxivo Manga • HSK ${word.hskLevel}`,
      mood: 'funny',
      targetWords: targetVocab.slice(0, 3).map((v) => ({
        zh: v.simplified,
        pinyin: v.pinyin,
        vi: v.meaningVi,
      })),
      panels: [
        {
          index: 1,
          scenePromptEn: `Cute chibi panda mascot Yuxivo wearing a jade-green hoodie with a golden bamboo leaf pin, holding a notebook excitedly in a sunny Chinese café street, sparkling eyes, clean anime manga cel-shaded art, vibrant warm lighting, NO text, NO speech bubbles, NO letters, NO watermark`,
          speaker: 'Yuxivo',
          dialogueZh: `今天我要用“${word.simplified}”！`,
          dialoguePinyin: `Jīntiān wǒ yào yòng "${word.pinyin}"!`,
          dialogueVi: `Hôm nay nhất định phải dùng từ "${word.meaningVi}" cho chuẩn!`,
          sfx: '✨',
          bubblePosition: 'top-right',
        },
        {
          index: 2,
          scenePromptEn: `Cute chibi panda mascot Yuxivo wearing a jade-green hoodie with golden bamboo leaf pin, walking up to a friendly Chinese shopkeeper at a cozy tea counter, looking confident with paws on hips, clean anime manga cel-shaded art, vibrant warm lighting, NO text, NO speech bubbles, NO letters, NO watermark`,
          speaker: 'Yuxivo',
          dialogueZh: word.exampleZh,
          dialoguePinyin: word.examplePinyin,
          dialogueVi: word.exampleVi,
          sfx: '💬',
          bubblePosition: 'top-left',
        },
        {
          index: 3,
          scenePromptEn: `Friendly Chinese shopkeeper smiling warmly with starry impressed expression while cute chibi panda Yuxivo in jade-green hoodie with golden bamboo leaf pin blushes happily with shy sparkling eyes, clean anime manga cel-shaded art, vibrant warm lighting, NO text, NO speech bubbles, NO letters, NO watermark`,
          speaker: 'Chủ quán',
          dialogueZh: '哇，你的中文真标准！',
          dialoguePinyin: 'Wā, nǐ de Zhōngwén zhēn biāozhǔn!',
          dialogueVi: 'Oa, tiếng Trung của bé Gấu chuẩn quá luôn á!',
          sfx: '哇!!',
          bubblePosition: 'top-right',
        },
        {
          index: 4,
          scenePromptEn: `Cute chibi panda mascot Yuxivo in jade-green hoodie with golden bamboo leaf pin celebrating with a cup of boba milk tea and golden stars floating around, triumphant happy smile, clean anime manga cel-shaded art, vibrant warm lighting, NO text, NO speech bubbles, NO letters, NO watermark`,
          speaker: 'Yuxivo',
          dialogueZh: '每天学一点，其实不难！',
          dialoguePinyin: 'Měitiān xué yìdiǎn, qíshí bù nán!',
          dialogueVi: 'Mỗi ngày học một xíu, hóa ra dễ ợt à!',
          sfx: '🎉',
          bubblePosition: 'bottom-left',
        },
      ],
      caption: [
        `🐼 [YUXIVO MANGA — TẬP #${String(episodeNumber).padStart(2, '0')}] Khi bé gấu trúc ${this.config.brand.name} đem "${word.simplified}" ra thực chiến!`,
        '',
        `📌 Từ vựng điểm nhấn hôm nay (HSK ${word.hskLevel}):`,
        `👉 ${word.simplified} (${word.pinyin}) — ${word.meaningVi}`,
        `💬 Câu mẫu: ${word.exampleZh}`,
        `🔊 Pinyin: ${word.examplePinyin}`,
        `🇻🇳 Nghĩa: ${word.exampleVi}`,
        '',
        `✨ Thử đặt 1 câu với "${word.simplified}" bên dưới bình luận để gấu trúc ${this.config.brand.name} chấm điểm cho bạn nhé!`,
        '',
        `#Yuxivo #HocTiengTrung #TruyenTranhTiengTrung #HSK${word.hskLevel} #TiengTrungGiaoTiep #MangaTiengTrung`,
      ].join('\n'),
      firstComment:
        this.config.brand.includeAppLink && this.config.brand.ctaUrl
          ? `🐼 Luyện nghe nói & ôn từ vựng HSK 1-6 miễn phí cùng linh vật ${this.config.brand.name} tại đây nhé: ${this.config.brand.ctaUrl}\n👇 Bạn muốn tập Manga tiếp theo Yuxivo gặp tình huống gì? Comment để mình vẽ ngay!`
          : `👇 Bạn muốn tập truyện tiếp theo gặp tình huống dở khóc dở cười tiếng Trung nào? Comment để tụi mình vẽ ngay nha! 🐼`,
    };
  }

  async generateVocabPost(word: VocabItem): Promise<{
    title: string;
    caption: string;
    firstComment: string;
    memoryTipVi: string;
    extraExampleZh: string;
    extraExamplePinyin: string;
    extraExampleVi: string;
  }> {
    const systemInstruction = `Bạn là chuyên gia nội dung Fanpage dạy tiếng Trung "${this.config.brand.name}" (linh vật gấu trúc ngọc bích Yuxivo). Viết tiếng Việt tự nhiên, gần gũi, dễ nhớ, có câu hook đầu bài mạnh mẽ.`;
    const prompt = `Tạo bài đăng Facebook cho từ vựng HSK ${word.hskLevel}:
- Chữ Hán: ${word.simplified} (Phồn thể: ${word.traditional})
- Pinyin: ${word.pinyin}
- Loại từ: ${word.partOfSpeech}
- Nghĩa tiếng Việt: ${word.meaningVi}
- Ví dụ gốc: ${word.exampleZh} (${word.examplePinyin}) — ${word.exampleVi}

Trả về JSON:
{
  "title": "Tiêu đề ngắn <= 60 ký tự",
  "memoryTipVi": "Mẹo nhớ chữ Hán hoặc cách dùng tinh tế (1-2 câu ngắn <= 140 ký tự để in lên ảnh card)",
  "extraExampleZh": "1 câu giao tiếp đời thường cực hay chứa từ ${word.simplified}",
  "extraExamplePinyin": "Pinyin có dấu thanh điệu chuẩn của câu trên",
  "extraExampleVi": "Dịch tiếng Việt tự nhiên của câu trên",
  "caption": "Caption Facebook đầy đủ (hook, giải thích, 2 ví dụ, lưu ý dùng thực tế, CTA kéo comment, 5-6 hashtag)",
  "firstComment": "${this.config.brand.includeAppLink && this.config.brand.ctaUrl ? `Comment đầu tiên mời học miễn phí trên ${this.config.brand.ctaUrl}` : 'Comment đầu tiên gợi ý người xem thử đặt 1 câu thực tế với từ này (KHÔNG gắn link web/app)'}"
}`;

    const aiResult = await this.askJson<{
      title: string;
      memoryTipVi: string;
      extraExampleZh: string;
      extraExamplePinyin: string;
      extraExampleVi: string;
      caption: string;
      firstComment: string;
    }>(prompt, systemInstruction);

    if (aiResult?.caption && aiResult.memoryTipVi) {
      return aiResult;
    }

    return {
      title: `Từ vựng HSK ${word.hskLevel}: ${word.simplified} (${word.pinyin})`,
      memoryTipVi: `Đọc to 3 lần cùng thanh điệu chuẩn "${word.pinyin}", gắn ngay vào tình huống thực tế để nhớ lâu gấp đôi!`,
      extraExampleZh: word.exampleZh,
      extraExamplePinyin: word.examplePinyin,
      extraExampleVi: word.exampleVi,
      caption: [
        `🐼 MỖI NGÀY 1 TỪ ĐẮT GIÁ CÙNG ${this.config.brand.name.toUpperCase()} (HSK ${word.hskLevel})`,
        '',
        `✨ ${word.simplified} / ${word.pinyin} / (${word.partOfSpeech})`,
        `🇻🇳 Nghĩa: ${word.meaningVi}`,
        '',
        `💬 Câu giao tiếp áp dụng ngay:`,
        `• ${word.exampleZh}`,
        `• ${word.examplePinyin}`,
        `• "${word.exampleVi}"`,
        '',
        `👉 Lưu bài ngay kẻo trôi, và thử đặt 1 câu với "${word.simplified}" ở phần bình luận nhé!`,
        '',
        `#Yuxivo #TuVungTiengTrung #HSK${word.hskLevel} #TuHocTiengTrung #TiengTrungMoiNgay`,
      ].join('\n'),
      firstComment:
        this.config.brand.includeAppLink && this.config.brand.ctaUrl
          ? `🎯 Ôn từ "${word.simplified}" bằng Flashcard FSRS thông minh hoàn toàn miễn phí tại ${this.config.brand.ctaUrl} nhé cả nhà!`
          : `🎯 Thử đặt 1 câu giao tiếp có từ "${word.simplified}" (${word.pinyin}) bên dưới — tụi mình sẽ chấm & sửa tự nhiên như người bản xứ cho bạn nha! 🐼`,
    };
  }

  async generateGrammarPost(grammar: GrammarItem): Promise<{
    title: string;
    caption: string;
    firstComment: string;
    commonMistakeVi: string;
  }> {
    const systemInstruction = `Bạn là giáo viên tiếng Trung của Fanpage "${this.config.brand.name}". Giải thích ngữ pháp siêu dễ hiểu, chỉ ra lỗi sai người Việt hay mắc phải.`;
    const prompt = `Tạo bài đăng Facebook giải thích cấu trúc ngữ pháp HSK ${grammar.hskLevel}:
- Cấu trúc: ${grammar.pattern} (${grammar.patternPinyin})
- Tiêu đề: ${grammar.titleVi}
- Giải thích: ${grammar.explanationVi}
- Ví dụ: ${grammar.examples.map((e) => `${e.zh} (${e.pinyin}) = ${e.vi}`).join(' | ')}

Trả về JSON:
{
  "title": "Tiêu đề cuốn hút <= 65 ký tự",
  "commonMistakeVi": "1 lỗi sai kinh điển người Việt hay dính (<= 130 ký tự để in lên ảnh card)",
  "caption": "Caption Facebook rõ ràng, trình bày thoáng mắt bằng emoji, có ví dụ + bài tập dịch 1 câu cho người đọc comment đáp án + hashtag",
  "firstComment": "${this.config.brand.includeAppLink && this.config.brand.ctaUrl ? `Comment đầu tiên gợi ý đáp án & gắn link học miễn phí tại ${this.config.brand.ctaUrl}` : 'Comment đầu tiên gợi ý mẹo nhớ cấu trúc & mời người xem comment câu tự đặt (KHÔNG gắn link web/app)'}"
}`;

    const aiResult = await this.askJson<{
      title: string;
      commonMistakeVi: string;
      caption: string;
      firstComment: string;
    }>(prompt, systemInstruction);

    if (aiResult?.caption) return aiResult;

    const exLines = grammar.examples
      .map((e) => `• ${e.zh}\n  ${e.pinyin}\n  → ${e.vi}`)
      .join('\n');

    return {
      title: `Ngữ pháp HSK ${grammar.hskLevel}: ${grammar.pattern}`,
      commonMistakeVi: `Đừng dịch từng chữ từ tiếng Việt sang tiếng Trung — hãy giữ đúng trật tự khung "${grammar.pattern}"!`,
      caption: [
        `📘 GÓC NGỮ PHÁP 30 GIÂY CÙNG GẤU TRÚC ${this.config.brand.name.toUpperCase()}`,
        '',
        `🔑 Cấu trúc: ${grammar.pattern}`,
        `📌 ${grammar.titleVi}`,
        '',
        `💡 Cách dùng nhanh:`,
        grammar.explanationVi,
        '',
        `🗣️ Ví dụ thực tế:`,
        exLines,
        '',
        `✍️ Thực hành ngay: Thử đặt 1 câu với mẫu "${grammar.pattern}" dưới comment để ${this.config.brand.name} sửa giúp bạn nha!`,
        '',
        `#Yuxivo #NguPhapTiengTrung #HSK${grammar.hskLevel} #HocTiengTrungOnline`,
      ].join('\n'),
      firstComment:
        this.config.brand.includeAppLink && this.config.brand.ctaUrl
          ? `🐼 Luyện thêm hàng trăm mẫu câu giao tiếp HSK có chấm phát âm AI miễn phí tại ${this.config.brand.ctaUrl}!`
          : `🐼 Bạn còn hay nhầm cấu trúc ngữ pháp HSK nào nữa không? Comment để tụi mình lên bài giải thích siêu dễ hiểu cho nhé!`,
    };
  }

  async generateMiniQuiz(words: VocabItem[]): Promise<{
    quiz: QuizPayload;
    title: string;
    caption: string;
    firstComment: string;
  }> {
    const target = words[0];
    const distractors = words.slice(1, 4);

    const systemInstruction = `Bạn là người thiết kế Mini Quiz tiếng Trung tương tác cực vui cho Fanpage "${this.config.brand.name}". Đảm bảo câu hỏi rõ ràng, chỉ có ĐÚNG 1 đáp án chính xác.`;
    const prompt = `Dựa trên từ HSK ${target.hskLevel} "${target.simplified}" (${target.pinyin} = ${target.meaningVi}), hãy tạo 1 câu đố trắc nghiệm 4 lựa chọn A/B/C/D thú vị (có thể là chọn nghĩa đúng, điền từ vào câu giao tiếp, hoặc bắt lỗi Pinyin/thanh điệu).
Các từ gợi ý làm nhiễu nếu cần: ${distractors.map((d) => `${d.simplified} (${d.meaningVi})`).join(', ')}.

Trả về JSON:
{
  "title": "Tiêu đề ngắn <= 55 ký tự",
  "quiz": {
    "questionVi": "Câu hỏi tiếng Việt rõ ràng, ngắn gọn <= 95 ký tự",
    "promptZh": "Chữ Hán hoặc câu có chỗ trống ___ nổi bật trên ảnh",
    "promptPinyinHint": "Gợi ý nhỏ hoặc để trống nếu câu hỏi kiểm tra Pinyin",
    "options": [
      { "label": "A", "text": "..." },
      { "label": "B", "text": "..." },
      { "label": "C", "text": "..." },
      { "label": "D", "text": "..." }
    ],
    "correctLabel": "A | B | C | D",
    "explanationVi": "Giải thích đáp án siêu ngắn gọn, dễ hiểu",
    "hskLevel": ${target.hskLevel},
    "topicTag": "MINI QUIZ • HSK ${target.hskLevel}"
  },
  "caption": "Caption Facebook kích thích comment đáp án A/B/C/D (KHÔNG tiết lộ đáp án trong caption!), kèm hashtag",
  "firstComment": "${this.config.brand.includeAppLink && this.config.brand.ctaUrl ? `Comment đáp án chi tiết (có thể đăng sau hoặc giữ sẵn để chốt đáp án) + link ${this.config.brand.ctaUrl}` : 'Comment đáp án chi tiết (giữ sẵn để chốt đáp án sau khi người xem comment, KHÔNG gắn link web/app)'}"
}`;

    const aiResult = await this.askJson<{
      title: string;
      quiz: QuizPayload;
      caption: string;
      firstComment: string;
    }>(prompt, systemInstruction);

    if (
      aiResult?.quiz &&
      Array.isArray(aiResult.quiz.options) &&
      aiResult.quiz.options.length === 4 &&
      aiResult.caption
    ) {
      return aiResult;
    }

    // Deterministic offline quiz fallback using real repo distractors
    const labels: Array<'A' | 'B' | 'C' | 'D'> = ['A', 'B', 'C', 'D'];
    const answerPool = [
      { text: target.meaningVi, isCorrect: true },
      ...distractors.slice(0, 3).map((d) => ({ text: d.meaningVi, isCorrect: false })),
    ];
    while (answerPool.length < 4) {
      answerPool.push({ text: 'chưa rõ nghĩa', isCorrect: false });
    }
    // Shuffle options
    for (let i = answerPool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [answerPool[i], answerPool[j]] = [answerPool[j], answerPool[i]];
    }
    const correctIdx = answerPool.findIndex((a) => a.isCorrect);
    const correctLabel = labels[Math.max(0, correctIdx)];

    const quiz: QuizPayload = {
      questionVi: `Từ "${target.simplified}" trong tiếng Trung có nghĩa là gì?`,
      promptZh: target.simplified,
      promptPinyinHint: target.pinyin,
      options: answerPool.map((item, idx) => ({
        label: labels[idx],
        text: item.text,
      })),
      correctLabel,
      explanationVi: `Đáp án đúng là ${correctLabel}: ${target.simplified} (${target.pinyin}) nghĩa là "${target.meaningVi}". Ví dụ: ${target.exampleZh} — ${target.exampleVi}`,
      hskLevel: target.hskLevel,
      topicTag: `MINI QUIZ • HSK ${target.hskLevel}`,
    };

    return {
      title: `Đố vui HSK ${target.hskLevel}: "${target.simplified}" nghĩa là gì?`,
      quiz,
      caption: [
        `🧠 ĐỐ NHANH 5 GIÂY CÙNG GẤU TRÚC ${this.config.brand.name.toUpperCase()}! (HSK ${target.hskLevel})`,
        '',
        `Nhìn từ "${target.simplified}" (${target.pinyin}) — bạn chọn đáp án nào? 👇`,
        ...quiz.options.map((o) => `${o.label}. ${o.text}`),
        '',
        `💬 Comment chữ cái bạn chọn bên dưới nhé — 90% người mới học hay nhầm câu này lắm đó! 🐼`,
        '',
        `#Yuxivo #MiniQuizTiengTrung #HSK${target.hskLevel} #HocTiengTrungVui`,
      ].join('\n'),
      firstComment:
        this.config.brand.includeAppLink && this.config.brand.ctaUrl
          ? `✅ ĐÁP ÁN CHÍNH XÁC: ${quiz.correctLabel}!\n💡 ${quiz.explanationVi}\n🐼 Luyện thêm bài tập HSK 1-6 miễn phí tại ${this.config.brand.ctaUrl}`
          : `✅ ĐÁP ÁN CHÍNH XÁC: ${quiz.correctLabel}!\n💡 ${quiz.explanationVi}\n🐼 Bạn chọn đúng ngay từ lần đầu chứ?`,
    };
  }

  /**
   * AI Critic / Quality Gate: inspects every generated post before sending to Telegram.
   */
  async reviewDraftQuality(params: {
    format: PostFormat;
    title: string;
    caption: string;
    extraContext?: string;
  }): Promise<QualityReviewResult> {
    if (!this.ai) {
      return {
        score: 8.5,
        passed: true,
        strengths: ['Dữ liệu HSK thật từ kho từ vựng chuẩn', 'Bố cục rõ ràng, có CTA tương tác'],
        issues: [],
      };
    }

    const prompt = `Hãy đóng vai Tổng biên tập Fanpage tiếng Trung "${this.config.brand.name}" kiểm duyệt bài đăng nháp sau:
- Định dạng: ${params.format}
- Tiêu đề: ${params.title}
- Caption:
${params.caption}
${params.extraContext ? `- Chi tiết nội dung: ${params.extraContext}` : ''}

Kiểm tra nghiêm ngặt:
1. Chữ Hán & Pinyin (dấu thanh điệu) có chuẩn không?
2. Tiếng Việt có tự nhiên, cuốn hút, đúng giọng trẻ trung của thương hiệu Yuxivo không?
3. Nếu là format "manga", có xoay quanh linh vật gấu trúc Yuxivo rõ ràng không?
4. Có câu hook đầu bài & CTA kéo comment không?

Trả về JSON:
{
  "score": 1-10,
  "passed": true/false (true nếu score >= 8),
  "strengths": ["điểm mạnh 1", "điểm mạnh 2"],
  "issues": ["vấn đề cần sửa nếu có"],
  "improvedCaption": "Nếu score < 8.5 hoặc có thể viết cuốn hơn, cung cấp bản caption đã chỉnh sửa hoàn chỉnh; nếu đã quá ổn thì để chuỗi rỗng"
}`;

    const res = await this.askJson<QualityReviewResult>(
      prompt,
      'Bạn là biên tập viên kiểm duyệt chất lượng tiếng Trung cực kỳ kỹ tính.',
    );

    if (res && typeof res.score === 'number') {
      return {
        score: Math.max(1, Math.min(10, Number(res.score))),
        passed: res.score >= 7.5,
        strengths: Array.isArray(res.strengths) ? res.strengths : [],
        issues: Array.isArray(res.issues) ? res.issues : [],
        improvedCaption:
          res.improvedCaption && res.improvedCaption.trim().length > 40
            ? res.improvedCaption.trim()
            : undefined,
      };
    }

    return {
      score: 8,
      passed: true,
      strengths: ['Nội dung đầy đủ cấu trúc và CTA'],
      issues: [],
    };
  }

  async generateWeeklyCalendar(recentTitles: string[]): Promise<WeeklyCalendarItem[]> {
    const prompt = `Lập lịch nội dung 7 ngày (Thứ 2 -> Chủ Nhật) cho Fanpage dạy tiếng Trung "${this.config.brand.name}" (linh vật gấu trúc ngọc bích Yuxivo).
Các định dạng hiện có: "manga" (truyện tranh AI 4 khung linh vật Yuxivo), "chinese-reel" (Reels video Trung Quốc sub 3 dòng), "vocab" (card từ vựng HSK), "quiz" (mini quiz tương tác), "grammar" (mẹo ngữ pháp), "vocab-reel" (Reels slide từ vựng).
Các bài đã đăng gần đây cần tránh trùng lặp: ${recentTitles.slice(0, 10).join(' | ') || 'Chưa có'}.

Trả về JSON:
{
  "items": [
    {
      "day": "Thứ 2",
      "timeSlot": "08:00",
      "format": "manga",
      "topicVi": "Chủ đề cụ thể hấp dẫn",
      "targetHsk": "HSK 1-2",
      "hookIdea": "Ý tưởng câu mở đầu"
    }
  ]
}
Tạo đúng 7 ngày (mỗi ngày 1-2 bài nổi bật, tổng 10 mục, đảm bảo có ít nhất 3 tập Manga Yuxivo & 2 Reels).`;

    const res = await this.askJson<{ items: WeeklyCalendarItem[] }>(
      prompt,
      'Bạn là Social Media Strategist chuyên tăng trưởng Fanpage học ngoại ngữ tại Việt Nam.',
    );

    if (res?.items && res.items.length >= 5) {
      return res.items;
    }

    return [
      { day: 'Thứ 2', timeSlot: '08:00', format: 'manga', topicVi: 'Yuxivo đi gọi trà sữa 少糖去冰 lần đầu ở Thượng Hải', targetHsk: 'HSK 1-2', hookIdea: 'Gọi nhầm đường đá và cái kết cười xỉu của gấu trúc Yuxivo!' },
      { day: 'Thứ 2', timeSlot: '19:30', format: 'chinese-reel', topicVi: 'Reels trích đoạn đời sống Trung Quốc sub 3 dòng Hán–Pinyin–Việt', targetHsk: 'Giao tiếp', hookIdea: 'Người Trung nói câu này cực nhanh — bạn nghe được mấy chữ?' },
      { day: 'Thứ 3', timeSlot: '12:00', format: 'vocab-meme-reel', topicVi: 'Mở rộng 6 từ ghép với chữ 好 /hǎo/ + meme hài 2 giọng', targetHsk: 'HSK 1', hookIdea: 'Chỉ 1 chữ 好 mà ghép được 6 từ dùng cả đời!' },
      { day: 'Thứ 4', timeSlot: '08:00', format: 'listening-reel', topicVi: 'Chỉ 30s luyện nghe HSK 1: Vì sao nghe mãi vẫn chưa quen tai?', targetHsk: 'HSK 1', hookIdea: 'Mỗi ngày nghe 30 giây cùng Yuxivo là tự tin giao tiếp!' },
      { day: 'Thứ 5', timeSlot: '19:30', format: 'grammar', topicVi: 'Phân biệt nhanh 不 (bù) và 没 (méi) trong 30 giây', targetHsk: 'HSK 1-2', hookIdea: 'Nhớ 1 mẹo này là hết bao giờ dùng nhầm 不 và 没!' },
      { day: 'Thứ 6', timeSlot: '12:00', format: 'quiz', topicVi: 'Mini Quiz bắt lỗi thanh điệu dễ nhầm (mā / má / mǎ / mà)', targetHsk: 'HSK 1', hookIdea: '90% người mới học đọc sai thanh 3 — thử sức ngay!' },
      { day: 'Thứ 7', timeSlot: '09:00', format: 'manga', topicVi: 'Yuxivo hiểu nhầm 意思 (yìsi) có 5 nghĩa khác nhau', targetHsk: 'HSK 3', hookIdea: 'Một chữ 意思 mà khiến gấu trúc Yuxivo xoay mòng mòng!' },
      { day: 'Chủ Nhật', timeSlot: '20:00', format: 'chinese-reel', topicVi: 'Reels luyện nghe tiếng Trung qua clip ngắn hot Douyin/Bilibili', targetHsk: 'Giao tiếp', hookIdea: 'Cuối tuần thư giãn luyện tai cùng Yuxivo 45 giây!' },
    ];
  }

  async generateVocabMemeReelScript(options: {
    rootChar?: string;
    hskLevel?: number;
    excludeRoots?: string[];
  } = {}): Promise<VocabMemeReelScript> {
    const level = options.hskLevel ?? 1;
    const excluded = new Set(options.excludeRoots ?? []);

    const CURATED_ROOT_PACKS: VocabMemeReelScript[] = [
      {
        rootChar: '好',
        rootPinyin: 'hǎo',
        rootMeaningVi: 'Tốt / Hay / Ngon',
        hskLevel: 1,
        titleVi: 'Mở rộng từ vựng tiếng Trung với chữ 好 /hǎo/',
        headerLabelVi: 'Học tiếng Trung với từ 好 /hǎo/',
        paletteId: 'tangerine',
        items: [
          { zh: '好吃', pinyin: 'hǎochī', meaningVi: 'Ngon', memeQueryEn: 'anime eating delicious food happy', fallbackEmoji: '🍜' },
          { zh: '好听', pinyin: 'hǎotīng', meaningVi: 'Hay, dễ nghe', memeQueryEn: 'cat wearing headphones listening music', fallbackEmoji: '🎧' },
          { zh: '好看', pinyin: 'hǎokàn', meaningVi: 'Đẹp, đẹp mắt', memeQueryEn: 'cute cartoon admiring sparkle eyes', fallbackEmoji: '😍' },
          { zh: '好笑', pinyin: 'hǎoxiào', meaningVi: 'Vui nhộn, buồn cười', memeQueryEn: 'panda laughing hard meme', fallbackEmoji: '😂' },
          { zh: '好玩', pinyin: 'hǎowán', meaningVi: 'Thú vị, vui chơi', memeQueryEn: 'happy cartoon dancing fun', fallbackEmoji: '🎡' },
          { zh: '好受', pinyin: 'hǎoshòu', meaningVi: 'Dễ chịu, thoải mái', memeQueryEn: 'winnie the pooh relaxing peaceful', fallbackEmoji: '😌' },
        ],
        caption: [
          `🔥 CHỈ 1 CHỮ 好 /hǎo/ — GHÉP NGAY 6 TỪ DÙNG CẢ ĐỜI!`,
          '',
          `🍜 好吃 (hǎochī) — Ngon`,
          `🎧 好听 (hǎotīng) — Hay, dễ nghe`,
          `😍 好看 (hǎokàn) — Đẹp, đẹp mắt`,
          `😂 好笑 (hǎoxiào) — Vui nhộn`,
          `🎡 好玩 (hǎowán) — Thú vị`,
          `😌 好受 (hǎoshòu) — Dễ chịu`,
          '',
          `💾 Lưu ngay video 15 giây này để nghe nhẩm theo giọng Nữ → Nam cho nhớ luôn tại chỗ nha!`,
          `👇 Bạn biết thêm từ nào ghép với chữ 好 nữa? Comment khoe liền!`,
          '',
          `#Yuxivo #HocTiengTrung #TuVungTiengTrung #HSK1 #TiengTrungGiaoTiep`,
        ].join('\n'),
        firstComment: `🐼 Gợi ý thêm: 好喝 (hǎohē = ngon [đồ uống]), 好像 (hǎoxiàng = hình như). Bạn đặt thử 1 câu với từ 好 nhé!`,
      },
      {
        rootChar: '心',
        rootPinyin: 'xīn',
        rootMeaningVi: 'Tim / Tâm trạng',
        hskLevel: 2,
        titleVi: 'Mở rộng 6 từ vựng cảm xúc với chữ 心 /xīn/',
        headerLabelVi: 'Học tiếng Trung với từ 心 /xīn/',
        paletteId: 'coral',
        items: [
          { zh: '开心', pinyin: 'kāixīn', meaningVi: 'Vui vẻ', memeQueryEn: 'happy excited cartoon jumping', fallbackEmoji: '🥳' },
          { zh: '伤心', pinyin: 'shāngxīn', meaningVi: 'Đau lòng, buồn', memeQueryEn: 'sad crying cat meme', fallbackEmoji: '😢' },
          { zh: '担心', pinyin: 'dānxīn', meaningVi: 'Lo lắng', memeQueryEn: 'nervous sweating cartoon worried', fallbackEmoji: '😰' },
          { zh: '小心', pinyin: 'xiǎoxīn', meaningVi: 'Cẩn thận', memeQueryEn: 'sneaky peeking cat suspicious', fallbackEmoji: '👀' },
          { zh: '放心', pinyin: 'fàngxīn', meaningVi: 'Yên tâm', memeQueryEn: 'thumbs up chill relieved meme', fallbackEmoji: '😌' },
          { zh: '专心', pinyin: 'zhuānxīn', meaningVi: 'Chuyên tâm, tập trung', memeQueryEn: 'focused studying cartoon glasses', fallbackEmoji: '🤓' },
        ],
        caption: [
          `❤️ 6 CUNG BẬC CẢM XÚC CHỈ VỚI 1 CHỮ 心 /xīn/!`,
          '',
          `🥳 开心 (kāixīn) — Vui vẻ`,
          `😢 伤心 (shāngxīn) — Đau lòng`,
          `😰 担心 (dānxīn) — Lo lắng`,
          `👀 小心 (xiǎoxīn) — Cẩn thận`,
          `😌 放心 (fàngxīn) — Yên tâm`,
          `🤓 专心 (zhuānxīn) — Chuyên tâm`,
          '',
          `🎧 Nghe rõ 2 giọng Nữ → Nam đọc chậm từng từ rồi lưu lại ôn ngay kẻo quên nhé!`,
          `👇 Hôm nay tâm trạng của bạn là từ nào trong 6 từ trên?`,
          '',
          `#Yuxivo #TuVungHSK #HocTiengTrungVui #TiengTrungMoiNgay #HSK2`,
        ].join('\n'),
        firstComment: `🐼 Bonus cực hay: 细心 (xìxīn = tỉ mỉ) và 粗心 (cūxīn = bất cẩn) cũng đi cùng chữ 心 đó nha!`,
      },
      {
        rootChar: '水',
        rootPinyin: 'shuǐ',
        rootMeaningVi: 'Nước',
        hskLevel: 1,
        titleVi: 'Mở rộng từ vựng cực dễ nhớ với chữ 水 /shuǐ/',
        headerLabelVi: 'Học tiếng Trung với từ 水 /shuǐ/',
        paletteId: 'sky',
        items: [
          { zh: '喝水', pinyin: 'hē shuǐ', meaningVi: 'Uống nước', memeQueryEn: 'cute animal drinking water meme', fallbackEmoji: '🥤' },
          { zh: '水果', pinyin: 'shuǐguǒ', meaningVi: 'Trái cây', memeQueryEn: 'eating fresh fruit happy cartoon', fallbackEmoji: '🍓' },
          { zh: '开水', pinyin: 'kāishuǐ', meaningVi: 'Nước sôi', memeQueryEn: 'hot tea steam shocked meme', fallbackEmoji: '♨️' },
          { zh: '冷水', pinyin: 'lěngshuǐ', meaningVi: 'Nước lạnh', memeQueryEn: 'freezing cold shivering cartoon', fallbackEmoji: '🧊' },
          { zh: '口水', pinyin: 'kǒushuǐ', meaningVi: 'Nước miếng (thèm)', memeQueryEn: 'drooling hungry anime meme', fallbackEmoji: '🤤' },
          { zh: '香水', pinyin: 'xiāngshuǐ', meaningVi: 'Nước hoa', memeQueryEn: 'fancy sparkle perfume cat meme', fallbackEmoji: '✨' },
        ],
        caption: [
          `💧 UỐNG NƯỚC CŨNG HỌC ĐƯỢC 6 TỪ VỰNG CHỮ 水 /shuǐ/!`,
          '',
          `🥤 喝水 (hē shuǐ) — Uống nước`,
          `🍓 水果 (shuǐguǒ) — Trái cây`,
          `♨️ 开水 (kāishuǐ) — Nước sôi`,
          `🧊 冷水 (lěngshuǐ) — Nước lạnh`,
          `🤤 口水 (kǒushuǐ) — Nước miếng`,
          `✨ 香水 (xiāngshuǐ) — Nước hoa`,
          '',
          `💾 Lưu lại 15 giây nhẩm theo giọng chuẩn bản xứ mỗi ngày nhé!`,
          `👇 Đố bạn biết "nước ép trái cây" tiếng Trung ghép thế nào?`,
          '',
          `#Yuxivo #HocTiengTrung #HSK1 #TuVungTiengTrung #TiengTrungDoiSong`,
        ].join('\n'),
        firstComment: `🐼 Đáp án gợi ý: 果汁 (guǒzhī = nước ép trái cây)! Còn 水饺 (shuǐjiǎo) là sủi cảo luộc nha!`,
      },
      {
        rootChar: '打',
        rootPinyin: 'dǎ',
        rootMeaningVi: 'Đánh / Gọi / Bắt',
        hskLevel: 2,
        titleVi: 'Chữ 打 /dǎ/ ghép siêu đa năng trong giao tiếp',
        headerLabelVi: 'Học tiếng Trung với từ 打 /dǎ/',
        paletteId: 'jade',
        items: [
          { zh: '打电话', pinyin: 'dǎ diànhuà', meaningVi: 'Gọi điện thoại', memeQueryEn: 'talking on phone busy cartoon meme', fallbackEmoji: '📞' },
          { zh: '打车', pinyin: 'dǎchē', meaningVi: 'Bắt xe taxi', memeQueryEn: 'hailing taxi rush cartoon', fallbackEmoji: '🚕' },
          { zh: '打折', pinyin: 'dǎzhé', meaningVi: 'Giảm giá, sale', memeQueryEn: 'excited shopping sale meme', fallbackEmoji: '🛍️' },
          { zh: '打开', pinyin: 'dǎkāi', meaningVi: 'Mở ra', memeQueryEn: 'opening gift box surprised meme', fallbackEmoji: '📦' },
          { zh: '打工', pinyin: 'dǎgōng', meaningVi: 'Đi làm thuê', memeQueryEn: 'tired office worker typing meme', fallbackEmoji: '💼' },
          { zh: '打架', pinyin: 'dǎjià', meaningVi: 'Đánh nhau', memeQueryEn: 'two cats fighting funny meme', fallbackEmoji: '🥊' },
        ],
        caption: [
          `⚡ 1 CHỮ 打 /dǎ/ MÀ LÀM ĐỦ MỌI VIỆC TỪ GỌI ĐIỆN TỚI SĂN SALE!`,
          '',
          `📞 打电话 (dǎ diànhuà) — Gọi điện thoại`,
          `🚕 打车 (dǎchē) — Bắt xe`,
          `🛍️ 打折 (dǎzhé) — Giảm giá`,
          `📦 打开 (dǎkāi) — Mở ra`,
          `💼 打工 (dǎgōng) — Đi làm`,
          `🥊 打架 (dǎjià) — Đánh nhau`,
          '',
          `💾 Lưu ngay video 15s nghe Nữ → Nam lặp lại để phản xạ miệng cực nhanh!`,
          `👇 Khi đi Trung Quốc mua đồ, cụm nào bạn sẽ dùng đầu tiên?`,
          '',
          `#Yuxivo #TuVungHSK #HSK2 #TiengTrungGiaoTiep #HocTiengTrung`,
        ].join('\n'),
        firstComment: `🐼 Mẹo nhỏ: Đi mua đồ nhớ hỏi "能打折吗？" (Néng dǎzhé ma? = Có giảm giá được không?) cực tự nhiên nha!`,
      },
      {
        rootChar: '电',
        rootPinyin: 'diàn',
        rootMeaningVi: 'Điện / Thiết bị điện',
        hskLevel: 1,
        titleVi: 'Mở rộng 6 từ vựng công nghệ từ chữ 电 /diàn/',
        headerLabelVi: 'Học tiếng Trung với từ 电 /diàn/',
        paletteId: 'honey',
        items: [
          { zh: '手机没电', pinyin: 'shǒujī méi diàn', meaningVi: 'Điện thoại hết pin', memeQueryEn: 'panicking low battery phone meme', fallbackEmoji: '🪫' },
          { zh: '电脑', pinyin: 'diànnǎo', meaningVi: 'Máy tính', memeQueryEn: 'cat staring at computer screen', fallbackEmoji: '💻' },
          { zh: '电影', pinyin: 'diànyǐng', meaningVi: 'Phim ảnh', memeQueryEn: 'eating popcorn watching movie', fallbackEmoji: '🎬' },
          { zh: '电视', pinyin: 'diànshì', meaningVi: 'Ti vi', memeQueryEn: 'couch potato watching tv cartoon', fallbackEmoji: '📺' },
          { zh: '电梯', pinyin: 'diàntī', meaningVi: 'Thang máy', memeQueryEn: 'awkward elevator waiting meme', fallbackEmoji: '🛗' },
          { zh: '充电', pinyin: 'chōngdiàn', meaningVi: 'Sạc pin', memeQueryEn: 'recharging energy sleepy cartoon', fallbackEmoji: '🔌' },
        ],
        caption: [
          `⚡ CHỮ 电 /diàn/ (ĐIỆN) — 6 TỪ QUEN THUỘC NHẤT ĐỜI SỐNG!`,
          '',
          `🪫 手机没电 — Điện thoại hết pin`,
          `💻 电脑 (diànnǎo) — Máy tính`,
          `🎬 电影 (diànyǐng) — Phim ảnh`,
          `📺 电视 (diànshì) — Ti vi`,
          `🛗 电梯 (diàntī) — Thang máy`,
          `🔌 充电 (chōngdiàn) — Sạc pin`,
          '',
          `💾 Lưu về nghe 2 giọng Nữ → Nam 15 giây mỗi ngày nhé!`,
          `👇 Bạn từng dùng từ nào nhiều nhất hôm nay?`,
          '',
          `#Yuxivo #TuVungTiengTrung #HSK1 #TiengTrungMoiNgay #HocTiengTrung`,
        ].join('\n'),
        firstComment: `🐼 Gợi ý thêm: 电话 (diànhuà = điện thoại), 电子邮件 (diànzǐ yóujiàn = email)!`,
      },
    ];

    const prompt = `Bạn là chuyên gia sáng tạo video ngắn Reels mở rộng từ vựng tiếng Trung kiểu viral (giống series "Mở rộng từ vựng với từ 好 /hǎo/" kèm ảnh meme hoạt hình hài và đọc 2 giọng Nữ/Nam).
Hãy tạo 1 kịch bản cho trình độ HSK ${level}${options.rootChar ? `, BẮT BUỘC dùng chữ gốc "${options.rootChar}"` : ''}.
${excluded.size > 0 ? `TUYỆT ĐỐI TRÁNH các chữ gốc đã làm gần đây: ${[...excluded].join(', ')}.` : ''}

Yêu cầu BẮT BUỘC:
1. Chọn ĐÚNG 1 chữ Hán gốc đơn giản, cực thông dụng (ví dụ: 大, 小, 天, 人, 学, 车, 吃, 看, 买, 开, 高, 老, 门, 花, 手...) và 8 từ/cụm từ ghép phổ biến chứa chữ đó (2–3 chữ Hán, dễ đọc, có nghĩa rõ ràng, đủ dài ~20–24 giây để người xem nghe đã tai).
2. Pinyin PHẢI có dấu thanh điệu chuẩn xác 100% (ví dụ: "hǎochī", "kāixīn" — kiểm tra thật kỹ thanh điệu!).
3. Nghĩa tiếng Việt cực ngắn gọn (1–4 chữ) để đọc lướt trong 2 giây.
4. "memeQueryEn": từ khoá tiếng Anh ngắn (3–5 chữ) để tìm GIF/Meme hoạt hình/mèo/gấu trúc hài hước minh hoạ ĐÚNG tình huống từ đó (VD: "cat wearing headphones", "anime eating happy", "tired worker typing meme").
5. KHÔNG gắn bất kỳ link web/app nào vào caption hay firstComment.

Trả về JSON:
{
  "rootChar": "1 chữ Hán gốc",
  "rootPinyin": "pinyin có dấu",
  "rootMeaningVi": "nghĩa ngắn",
  "hskLevel": ${level},
  "titleVi": "Tiêu đề ngắn hấp dẫn <= 65 ký tự",
  "headerLabelVi": "Học tiếng Trung với từ <chữ> /<pinyin>/",
  "paletteId": "tangerine | jade | sky | honey | coral",
  "items": [
    {
      "zh": "từ 2-3 chữ",
      "pinyin": "pinyin chuẩn",
      "meaningVi": "Nghĩa Việt 1-4 chữ",
      "memeQueryEn": "3-5 english words for funny reaction gif",
      "fallbackEmoji": "1 emoji hợp nghĩa"
    }
  ],
  "caption": "Caption Facebook liệt kê 6 từ + CTA lưu bài & comment (KHÔNG link app)",
  "firstComment": "Comment đầu tiên mở rộng thêm 1-2 từ hay liên quan (KHÔNG link app)"
}
Tạo đúng 8 phần tử trong "items".`;

    const aiResult = await this.askJson<VocabMemeReelScript>(
      prompt,
      'Bạn là giáo viên tiếng Trung sáng tạo nội dung viral cho giới trẻ Việt Nam.',
    );

    if (
      aiResult?.rootChar &&
      Array.isArray(aiResult.items) &&
      aiResult.items.length >= 6 &&
      aiResult.items.every((it) => it.zh && it.pinyin && it.meaningVi && it.memeQueryEn)
    ) {
      return {
        ...aiResult,
        hskLevel: Number(aiResult.hskLevel) || level,
        items: aiResult.items.slice(0, 8),
      };
    }

    const picked =
      (options.rootChar
        ? CURATED_ROOT_PACKS.find((p) => p.rootChar === options.rootChar)
        : undefined) ??
      CURATED_ROOT_PACKS.find((p) => !excluded.has(p.rootChar)) ??
      CURATED_ROOT_PACKS[Math.floor(Math.random() * CURATED_ROOT_PACKS.length)];
    return picked;
  }

  async generateListeningReelScript(options: {
    hskLevel?: number;
    topicHint?: string;
    recentTitles?: string[];
  } = {}): Promise<ListeningReelScript> {
    const level = Math.max(1, Math.min(3, options.hskLevel ?? 1));

    const CURATED_LISTENING_SCRIPTS: ListeningReelScript[] = [
      {
        hskLevel: 1,
        titleVi: 'Chỉ 30s luyện nghe HSK 1: Bí quyết không bỏ cuộc',
        headerTitleVi: 'LUYỆN NGHE TIẾNG TRUNG',
        headerSubtitleVi: '(dành cho người mới bắt đầu)',
        themeTag: 'Động lực học tiếng Trung',
        paletteId: 'forest-sage',
        phrases: [
          { zh: '很多人觉得', pinyin: 'Hěnduō rén juéde', vi: 'Nhiều người nghĩ rằng' },
          { zh: '汉语很难', pinyin: 'Hànyǔ hěn nán', vi: 'Tiếng Trung rất khó' },
          { zh: '其实学习汉语', pinyin: 'Qíshí xuéxí Hànyǔ', vi: 'Thật ra học tiếng Trung' },
          { zh: '有很多方法', pinyin: 'yǒu hěnduō fāngfǎ', vi: 'Có rất nhiều phương pháp' },
          { zh: '每天听一点儿', pinyin: 'Měitiān tīng yìdiǎnr', vi: 'Mỗi ngày nghe một chút' },
          { zh: '读一点儿，说一点儿', pinyin: 'dú yìdiǎnr, shuō yìdiǎnr', vi: 'Đọc một chút, nói một chút' },
          { zh: '慢慢就会进步', pinyin: 'Mànman jiù huì jìnbù', vi: 'Bạn sẽ tiến bộ dần dần' },
          { zh: '如果遇到问题', pinyin: 'Rúguǒ yùdào wèntí', vi: 'Nếu gặp vấn đề' },
          { zh: '可以问老师', pinyin: 'kěyǐ wèn lǎoshī', vi: 'Có thể hỏi giáo viên' },
          { zh: '或者问朋友', pinyin: 'huòzhě wèn péngyou', vi: 'Hoặc hỏi bạn bè' },
          { zh: '最重要的是不要放弃', pinyin: 'Zuì zhòngyào de shì búyào fàngqì', vi: 'Quan trọng nhất là đừng bỏ cuộc' },
          { zh: '坚持下去一定会提高', pinyin: 'Jiānchí xiàqù yídìng huì tígāo', vi: 'Kiên trì chắc chắn sẽ giỏi lên' },
        ],
        caption: [
          `🎧 CHỈ 30 GIÂY LUYỆN NGHE TIẾNG TRUNG CÙNG YUXIVO (HSK 1)`,
          '',
          `Nhắm mắt nghe thử lượt đầu xem bạn bắt được bao nhiêu phần trăm trước khi nhìn chữ nhé!`,
          `✨ Chủ đề hôm nay: Vì sao chỉ cần mỗi ngày nghe một chút là đủ tiến bộ?`,
          '',
          `💾 Lưu bài lại để nghe lặp lại 3 lần trước khi ngủ cho tai quen phản xạ bản xứ nha!`,
          `👇 Bạn nghe hiểu được mấy câu ở lần đầu? Comment con số (1–12) bên dưới nhé!`,
          '',
          `#Yuxivo #LuyenNgheTiengTrung #HSK1 #TiengTrungChoNguoiMoi #HocTiengTrung`,
        ].join('\n'),
        firstComment: `🐼 Từ vựng đắt giá trong bài:\n• 觉得 (juéde): cảm thấy, nghĩ rằng\n• 方法 (fāngfǎ): phương pháp\n• 坚持 (jiānchí): kiên trì\nBạn muốn bài luyện nghe 30s tiếp theo về chủ đề gì? Comment để Yuxivo làm ngay nhé!`,
      },
      {
        hskLevel: 1,
        titleVi: 'Luyện nghe 30s HSK 1: Một buổi sáng bình yên của mình',
        headerTitleVi: 'LUYỆN NGHE TIẾNG TRUNG',
        headerSubtitleVi: '(chủ đề buổi sáng HSK 1)',
        themeTag: 'Đời sống hàng ngày',
        paletteId: 'jade-pine',
        phrases: [
          { zh: '每天早上七点', pinyin: 'Měitiān zǎoshang qī diǎn', vi: 'Mỗi sáng bảy giờ' },
          { zh: '我起床以后', pinyin: 'wǒ qǐchuáng yǐhòu', vi: 'Sau khi thức dậy' },
          { zh: '先喝一杯温水', pinyin: 'xiān hē yì bēi wēnshuǐ', vi: 'Mình uống một ly nước ấm trước' },
          { zh: '然后吃早饭', pinyin: 'ránhòu chī zǎofàn', vi: 'Rồi ăn bữa sáng' },
          { zh: '我喜欢喝热茶', pinyin: 'Wǒ xǐhuan hē rèchá', vi: 'Mình thích uống trà nóng' },
          { zh: '或者一杯咖啡', pinyin: 'huòzhě yì bēi kāfēi', vi: 'Hoặc một ly cà phê' },
          { zh: '八点我坐车去上班', pinyin: 'Bā diǎn wǒ zuòchē qù shàngbān', vi: 'Tám giờ mình đi xe đi làm' },
          { zh: '虽然工作很忙', pinyin: 'Suīrán gōngzuò hěn máng', vi: 'Tuy công việc khá bận' },
          { zh: '但是我很开心', pinyin: 'dànshì wǒ hěn kāixīn', vi: 'Nhưng mình rất vui' },
          { zh: '希望你今天也顺利', pinyin: 'Xīwàng nǐ jīntiān yě shùnlì', vi: 'Chúc bạn hôm nay cũng suôn sẻ' },
        ],
        caption: [
          `☀️ CHỈ 30 GIÂY LUYỆN NGHE BUỔI SÁNG (TRÌNH ĐỘ HSK 1–2)`,
          '',
          `Nghe chậm – rõ – đúng ngữ điệu đời thường để tai quen nhịp nói tự nhiên của người Trung Quốc!`,
          '',
          `💾 Lưu video lại để nhại theo từng câu (Shadowing) 2 phút mỗi sáng nhé!`,
          `👇 Sáng nay bạn uống trà (茶) hay cà phê (咖啡)? Comment tiếng Trung thử xem!`,
          '',
          `#Yuxivo #LuyenNgheTiengTrung #HSK1 #TiengTrungGiaoTiep #ShadowingTiengTrung`,
        ].join('\n'),
        firstComment: `🐼 Cụm hay dễ dùng ngay:\n• 起床 (qǐchuáng): thức dậy\n• 坐车去上班 (zuòchē qù shàngbān): đi xe đi làm\n• 顺利 (shùnlì): suôn sẻ, thuận lợi!`,
      },
      {
        hskLevel: 2,
        titleVi: 'Luyện nghe 30s HSK 2: Đi quán quen gọi món cực tự nhiên',
        headerTitleVi: 'LUYỆN NGHE TIẾNG TRUNG',
        headerSubtitleVi: '(giao tiếp đời sống HSK 2)',
        themeTag: 'Đi ăn uống & gọi món',
        paletteId: 'deep-teal',
        phrases: [
          { zh: '周末的时候', pinyin: 'Zhōumò de shíhou', vi: 'Vào dịp cuối tuần' },
          { zh: '我常和朋友去吃饭', pinyin: 'wǒ cháng hé péngyou qù chīfàn', vi: 'Mình hay đi ăn cùng bạn' },
          { zh: '学校附近有一家小店', pinyin: 'Xuéxiào fùjìn yǒu yì jiā xiǎodiàn', vi: 'Gần trường có một quán nhỏ' },
          { zh: '那里的菜很好吃', pinyin: 'Nàli de cài hěn hǎochī', vi: 'Món ở đó rất ngon' },
          { zh: '而且价格也不贵', pinyin: 'érqiě jiàgé yě bú guì', vi: 'Hơn nữa giá cũng không đắt' },
          { zh: '我最喜欢点炒面', pinyin: 'Wǒ zuì xǐhuan diǎn chǎomiàn', vi: 'Mình thích gọi mì xào nhất' },
          { zh: '再来一杯冰奶茶', pinyin: 'zài lái yì bēi bīng nǎichá', vi: 'Thêm một ly trà sữa đá' },
          { zh: '一边聊天一边吃', pinyin: 'Yìbiān liáotiān yìbiān chī', vi: 'Vừa trò chuyện vừa ăn' },
          { zh: '心情一下子就变好了', pinyin: 'xīnqíng yíxiàzi jiù biàn hǎo le', vi: 'Tâm trạng tốt lên ngay tức thì' },
        ],
        caption: [
          `🍜 30 GIÂY LUYỆN NGHE HSK 2: CUỐI TUẦN ĐI ĂN QUÁN NHỎ`,
          '',
          `Tốc độ vừa phải, câu ngắn 5–8 chữ, cực hợp để luyện nghe hiểu không cần nhìn phụ đề!`,
          '',
          `💾 Lưu về luyện nghe thụ động ngay nhé!`,
          `👇 Bạn thích 炒面 (mì xào) hay 奶茶 (trà sữa) hơn? Comment cho Yuxivo biết nha!`,
          '',
          `#Yuxivo #LuyenNgheHSK #HSK2 #TiengTrungGiaoTiep #HocTiengTrungOnline`,
        ].join('\n'),
        firstComment: `🐼 Cấu trúc ăn tiền trong đoạn nghe:\n• 一边 A 一边 B: Vừa làm A vừa làm B\n• 而且... 也...: Hơn nữa... cũng...`,
      },
    ];

    const prompt = `Bạn là giáo viên luyện nghe tiếng Trung của Fanpage "${this.config.brand.name}".
Hãy viết 1 bài luyện nghe ngắn 25–35 giây cho trình độ HSK ${level} (kiểu video "Chỉ 30s luyện nghe tiếng Trung" trên nền giấy tối giản có sóng âm).
${options.topicHint ? `Chủ đề gợi ý: ${options.topicHint}.` : 'Chọn 1 chủ đề gần gũi đời sống/tâm sự học ngoại ngữ/du lịch/quán ăn/buổi sáng.'}
${options.recentTitles?.length ? `Tránh trùng các bài gần đây: ${options.recentTitles.slice(0, 8).join(' | ')}.` : ''}

Yêu cầu BẮT BUỘC:
1. Chia đoạn văn thành 9–12 cụm/câu ngắn liên kết thành 1 câu chuyện hoặc lời khuyên mượt mà (MỖI cụm chỉ 4–9 chữ Hán để hiển thị to rõ trên màn hình dọc).
2. Từ vựng phù hợp trình độ HSK ${level}, đọc tự nhiên như người bản xứ tâm sự.
3. Pinyin chuẩn xác 100% thanh điệu và biến âm (一 / 不), tiếng Việt dịch tự nhiên, ngắn gọn.
4. KHÔNG chèn link web/app vào caption hay firstComment.

Trả về JSON:
{
  "hskLevel": ${level},
  "titleVi": "Tiêu đề ngắn <= 65 ký tự",
  "headerTitleVi": "LUYỆN NGHE TIẾNG TRUNG",
  "headerSubtitleVi": "(dành cho người mới bắt đầu)",
  "themeTag": "Tên chủ đề ngắn",
  "paletteId": "forest-sage | jade-pine | deep-teal | warm-espresso",
  "phrases": [
    {
      "zh": "4-9 chữ Hán",
      "pinyin": "pinyin chuẩn",
      "vi": "Nghĩa tiếng Việt ngắn"
    }
  ],
  "caption": "Caption Facebook cuốn hút có thử thách nghe + CTA lưu bài (KHÔNG link app)",
  "firstComment": "Comment đầu tiên giải thích 2-3 từ vựng đắt giá trong bài (KHÔNG link app)"
}`;

    const aiResult = await this.askJson<ListeningReelScript>(
      prompt,
      'Bạn là chuyên gia biên soạn bài luyện nghe HSK tự nhiên và truyền cảm hứng.',
    );

    if (
      aiResult &&
      Array.isArray(aiResult.phrases) &&
      aiResult.phrases.length >= 6 &&
      aiResult.phrases.every((p) => p.zh && p.pinyin && p.vi)
    ) {
      return {
        ...aiResult,
        hskLevel: Number(aiResult.hskLevel) || level,
        phrases: aiResult.phrases.slice(0, 12),
      };
    }

    const recent = new Set((options.recentTitles ?? []).map((t) => t.toLowerCase()));
    return (
      CURATED_LISTENING_SCRIPTS.find(
        (s) => s.hskLevel === level && !recent.has(s.titleVi.toLowerCase()),
      ) ??
      CURATED_LISTENING_SCRIPTS.find((s) => !recent.has(s.titleVi.toLowerCase())) ??
      CURATED_LISTENING_SCRIPTS[0]
    );
  }

  async generateStoryPodcastScript(options: {
    hskLevel?: number;
    topicHint?: string;
    narrator?: StoryNarrator;
    bgCategory?: BgVideoCategory;
    recentTitles?: string[];
    usedAngleIds?: string[];
    recentFormats?: string[];
  } = {}): Promise<StoryPodcastScript> {
    const level = Math.max(1, Math.min(4, options.hskLevel ?? 2));
    const preferredNarrator: StoryNarrator =
      options.narrator ?? (Math.random() < 0.55 ? 'female' : 'male');
    const bgCategories: BgVideoCategory[] = ['mukbang', 'asmr', 'gameplay'];
    const preferredBg: BgVideoCategory =
      options.bgCategory ?? bgCategories[Math.floor(Math.random() * bgCategories.length)];

    type StoryFormatKind =
      | 'roleplay'
      | 'debate'
      | 'detective'
      | 'culture-shock'
      | 'role-reversal'
      | 'comedy-story'
      | 'deep-talk';

    interface StoryAngleSpec {
      id: string;
      format: StoryFormatKind;
      keywords: string[];
      brief: string;
    }

    const FORMAT_DIRECTOR_NOTES: Record<StoryFormatKind, string> = {
      roleplay:
        'CẤU TRÚC ĐÓNG VAI (ROLEPLAY): Hai nhân vật nhập vai trực tiếp vào tình huống thật (ví dụ một người đóng chủ quán/sếp/bác bảo vệ, người kia đóng khách/ứng viên) rồi cuối tập mới thoát vai nhận xét cực duyên — KHÔNG kể lại theo kiểu "hôm nay tớ vừa đi...".',
      debate:
        'CẤU TRÚC TRANH LUẬN 2 PHE (DEBATE): Gấu Trúc và Vịt Trắng đứng ở 2 chiến tuyến hoàn toàn trái ngược, tung lý lẽ cà khịa qua lại siêu nhanh, câu sau bẻ câu trước và chốt bằng 1 màn thỏa hiệp bất ngờ.',
      detective:
        'CẤU TRÚC PHÁ ÁN / HỎI XOÁY ĐÁP XOAY (DETECTIVE): Một người đóng vai thám tử đặt câu hỏi gài bẫy từng bước để tìm ra sự thật, người kia chối quanh co rồi tự lộ sơ hở gây cười ở cuối tập.',
      'culture-shock':
        'CẤU TRÚC GIẢI MÃ CÚ SỐC VĂN HOÁ (CULTURE SHOCK): Bắt đầu bằng 1 điều cực kỳ khó hiểu về đời sống/khẩu ngữ Trung Quốc, 2 nhân vật tung hứng giải mã bất ngờ khiến người nghe "ồ à" ngay.',
      'role-reversal':
        'CẤU TRÚC ĐỔI VAI (ROLE REVERSAL): Lần này GẤU TRÚC mới là người gặp tình huống éo le / mất mặt / lỡ miệng, còn VỊT TRẮNG là người tỉnh táo bắt bài và gỡ rối — tuyệt đối đảo ngược mô-típ cũ!',
      'comedy-story':
        'CẤU TRÚC TÌNH HUỐNG ĐỜI THỰC BẤT NGỜ: Mở thẳng vào cao trào ngay câu đầu tiên (in medias res), nhịp đối đáp nhanh, có ít nhất 2 cú bẻ lái nhỏ chứ không kể đều đều.',
      'deep-talk':
        'CẤU TRÚC TALKSHOW TÂM LÝ SÂU SẮC: Mở bằng 1 câu hỏi chạm đúng tâm trạng người nghe, phân tích góc nhìn mới mẻ kèm 1 ví dụ đời thực cụ thể, chốt bằng 1 câu tiếng Trung đắt giá dễ nhớ.',
    };

    const COMEDY_STORY_ANGLES: StoryAngleSpec[] = [
      {
        id: 'haircut-little-bit',
        format: 'comedy-story',
        keywords: ['cắt tóc', 'tiệm tóc', 'tóc'],
        brief: 'Đi cắt tóc ở tiệm Trung Quốc: Vịt Trắng chỉ dặn thợ "cắt ngắn một chút thôi" (剪一点点) và cái kết dở khóc dở cười khi soi gương',
      },
      {
        id: 'fridge-detective',
        format: 'detective',
        keywords: ['tủ lạnh', 'ăn vụng', 'thám tử', 'bánh'],
        brief: 'Thám tử phá án trong nhà: Miếng bánh ngọt cuối cùng trong tủ lạnh bốc hơi không dấu vết, Gấu Trúc tra hỏi Vịt Trắng bằng loạt câu hỏi gài bẫy và lộ dấu vết siêu hài',
      },
      {
        id: 'night-market-bargain',
        format: 'roleplay',
        keywords: ['mặc cả', 'chợ đêm', 'trả giá'],
        brief: 'Đóng vai đi chợ đêm Trung Quốc mặc cả: Gấu Trúc vào vai cô bán hàng cực khéo, Vịt Trắng học thuộc câu trả giá 50% nhưng bị chốt đơn ngược mua luôn 2 món',
      },
      {
        id: 'five-min-cooking-fail',
        format: 'role-reversal',
        keywords: ['nấu ăn', 'bếp', 'douyin', 'công thức'],
        brief: 'Đổi vai: Gấu Trúc tự tin làm theo video dạy nấu ăn "dễ ợt 5 phút xong" trên mạng, tạo ra hiện trường căn bếp đầy khói khiến Vịt Trắng phải ra tay gọi đồ ăn ngoài gấp',
      },
      {
        id: 'karaoke-neighbor',
        format: 'roleplay',
        keywords: ['hàng xóm', 'karaoke', 'ồn'],
        brief: 'Hàng xóm hát karaoke lúc 11 giờ đêm, Gấu & Vịt đóng vai tập dượt trước cách gõ cửa nhắc khéo bằng tiếng Trung sao cho lịch sự mà vẫn hiệu quả',
      },
      {
        id: 'hot-water-culture',
        format: 'culture-shock',
        keywords: ['nước nóng', 'văn hoá', 'đồng hồ', 'số 8'],
        brief: 'Giải mã cú sốc văn hoá hài hước ở Trung Quốc: Vì sao bị cảm cũng bảo 多喝热水 (uống nước nóng), đau bụng cũng uống nước nóng, thất tình cũng uống nước nóng?',
      },
      {
        id: 'ac-temperature-war',
        format: 'debate',
        keywords: ['điều hoà', 'máy lạnh', 'nóng', 'lạnh', '20 độ', '27 độ'],
        brief: 'Cuộc chiến điều hoà trong phòng: Vịt Trắng phe bật 20 độ đắp chăn bông, Gấu Trúc phe 27 độ bảo vệ hóa đơn điện — màn tranh luận cực mặn',
      },
      {
        id: 'cat-is-the-boss',
        format: 'role-reversal',
        keywords: ['mèo', 'chó', 'thú cưng', 'boss'],
        brief: 'Đổi vai: Gấu Trúc khoe nuôi mèo để xả stress, ai ngờ bị Vịt Trắng vạch trần cảnh mới đi làm về đã phải dọn cát và nịnh nọt con mèo như sếp tổng',
      },
      {
        id: 'subway-lost-shanghai',
        format: 'roleplay',
        keywords: ['lạc đường', 'du lịch', 'tàu điện', 'thượng hải', 'bắc kinh'],
        brief: 'Đóng vai lần đầu tự đi tàu điện ngầm ở Bắc Kinh/Thượng Hải: Vịt Trắng nghe nhầm tên trạm nên đi quá 5 bến, Gấu Trúc đóng vai bác bảo vệ chỉ đường cực dễ thương',
      },
      {
        id: 'blindbox-gamble',
        format: 'detective',
        keywords: ['blindbox', 'hộp mù', 'bốc thăm', 'nhân phẩm'],
        brief: 'Phá án hóa đơn ví tiền: Gấu Trúc phát hiện 5 con búp bê giống hệt nhau trên bàn và tra hỏi Vịt Trắng về vụ thử nhân phẩm mở hộp mù (盲盒) tìm mẫu hiếm (隐藏款)',
      },
      {
        id: 'no-phone-bet',
        format: 'debate',
        keywords: ['không dùng điện thoại', 'cai điện thoại', 'lướt mạng'],
        brief: 'Cá cược thử thách 3 tiếng không đụng điện thoại: Ai cầm máy trước phải bao bữa lẩu, và 1001 lý do ngụy biện cãi chày cãi cối của Vịt Trắng sau đúng 15 phút',
      },
      {
        id: 'tone-flirt-accident',
        format: 'role-reversal',
        keywords: ['thả thính', 'nhầm từ', 'thanh điệu', 'người yêu'],
        brief: 'Đổi vai: Gấu Trúc muốn nói câu khen lịch sự bằng tiếng Trung nhưng đọc nhầm thanh điệu thành câu thả thính khiến người đối diện đỏ mặt, phải nhờ Vịt Trắng cứu bồ',
      },
      {
        id: 'polite-debt-reminder',
        format: 'roleplay',
        keywords: ['đòi nợ', 'mượn tiền', 'quên trả'],
        brief: 'Đóng vai tập nghệ thuật nhắc khéo bạn thân trả tiền bằng tiếng Trung sao cho không sứt mẻ tình bạn mà tiền vẫn ting ting ngay trong ngày',
      },
      {
        id: 'weather-forecast-betrayal',
        format: 'role-reversal',
        keywords: ['quên ô', 'mưa', 'thang máy', 'kẹt'],
        brief: 'Đổi vai: Gấu Trúc tự tin xem dự báo thời tiết bảo trời nắng đẹp nên nhất quyết không mang ô, vừa bước ra khỏi quán thì mưa như trút nước và bị Vịt Trắng trêu tới bến',
      },
      {
        id: 'mock-job-interview',
        format: 'roleplay',
        keywords: ['phỏng vấn', 'xin việc', 'sếp', 'công ty'],
        brief: 'Đóng vai phỏng vấn xin việc tiếng Trung tại nhà: Gấu Trúc đóng vai giám đốc khó tính hỏi câu xoáy về mức lương/điểm yếu, Vịt Trắng trả lời thật thà quá mức',
      },
      {
        id: 'morning-jog-checkin',
        format: 'detective',
        keywords: ['gym', 'chạy bộ', 'thể thao', 'dậy sớm'],
        brief: 'Phá án ảnh chạy bộ 6 giờ sáng: Vịt Trắng khoe ảnh check-in công viên siêu năng lượng nhưng Gấu Trúc soi ra chi tiết chứng minh chỉ chụp đúng 1 tấm rồi đi ăn phở',
      },
      {
        id: 'sweet-vs-salty-tofu',
        format: 'debate',
        keywords: ['đậu phụ', 'ngọt', 'mặn', 'bắc nam', 'ẩm thực'],
        brief: 'Tranh luận kinh điển Nam - Bắc Trung Quốc: Tào phớ ăn ngọt hay ăn mặn? Cà chua xào trứng có cho đường không? Hai phe bảo vệ khẩu vị siêu căng nhưng cực vui',
      },
      {
        id: 'lucky-numbers-china',
        format: 'culture-shock',
        keywords: ['số 8', 'số 4', 'số 6', '520', 'số đẹp'],
        brief: 'Giải mã mật mã con số của người Trung Quốc: Vì sao 666 là khen đỉnh, 520 là tỏ tình, 88 là tạm biệt, còn tặng đồng hồ lại là điều tối kỵ?',
      },
      {
        id: 'coffee-vs-milk-tea-office',
        format: 'debate',
        keywords: ['cà phê', 'trà sữa', 'văn phòng', 'buồn ngủ'],
        brief: 'Tranh luận cứu tỉnh buổi chiều công sở: Phe Gấu Trúc tôn thờ cà phê đen không đường vs phe Vịt Trắng bảo trà sữa ít đá mới có sức làm việc',
      },
      {
        id: 'group-photo-posed',
        format: 'comedy-story',
        keywords: ['chụp ảnh', 'tạo dáng', 'nhắm mắt', 'bạn thân'],
        brief: 'Nhờ bạn thân chụp giúp 100 tấm ảnh sống ảo ở điểm du lịch Trung Quốc, mở máy ra xem thì 99 tấm nhắm mắt hoặc bị chụp lệch khung hình',
      },
    ];

    const MOTIVATION_STORY_ANGLES: StoryAngleSpec[] = [
      {
        id: 'mot-social-comparison',
        format: 'deep-talk',
        keywords: ['so sánh', 'mạng xã hội', 'giỏi'],
        brief: 'Bệnh so sánh bản thân khi lướt mạng xã hội buổi tối: Thấy ai cũng giỏi, giàu, nói ngoại ngữ như gió — cách thoát khỏi áp lực đồng trang lứa',
      },
      {
        id: 'mot-fear-of-wrong-tones',
        format: 'deep-talk',
        keywords: ['nói sai', 'xấu hổ', 'mở miệng', 'sợ sai'],
        brief: 'Nỗi sợ bị cười khi mở miệng nói tiếng Trung sai thanh điệu: Tại sao người bản xứ thật sự lại rất quý người dám nói dù còn ngọng?',
      },
      {
        id: 'mot-late-night-procrastination',
        format: 'role-reversal',
        keywords: ['trì hoãn', '2 giờ sáng', 'lướt điện thoại', 'thức khuya'],
        brief: 'Đổi vai: Gấu Trúc thừa nhận hội chứng trì hoãn buổi tối định học 15 phút rồi ngủ sớm nhưng cứ lướt điện thoại tới 1h sáng — Vịt Trắng chia sẻ mẹo nhỏ phá vỡ vòng lặp này',
      },
      {
        id: 'mot-saying-no-politely',
        format: 'roleplay',
        keywords: ['từ chối', 'làm hài lòng', 'cả nể'],
        brief: 'Tập nói lời từ chối nhẹ nhàng bằng tiếng Trung để không tự làm mình kiệt sức vì lúc nào cũng sợ mất lòng đồng nghiệp và bạn bè',
      },
      {
        id: 'mot-ten-minute-rule',
        format: 'debate',
        keywords: ['10 phút', 'thói quen', 'im lặng', 'tích lũy'],
        brief: 'Tranh luận nhẹ buổi tối: Học dồn 3 tiếng cuối tuần hay chỉ 10 phút mỗi ngày hiệu quả hơn? Bí mật của sự tích lũy âm thầm sau 3 tháng',
      },
      {
        id: 'mot-close-a-bad-day',
        format: 'deep-talk',
        keywords: ['buông bỏ', 'ngày tệ', 'ngủ ngon', 'lo âu'],
        brief: 'Nghệ thuật khép lại một ngày không như ý: Khi công việc/học hành hôm nay rối tung, làm sao để tắt suy nghĩ tiêu cực và ngủ một giấc thật sâu',
      },
      {
        id: 'mot-first-no-sub-moment',
        format: 'comedy-story',
        keywords: ['nghe hiểu', 'lần đầu', 'kỷ niệm', 'không cần sub'],
        brief: 'Kỷ niệm cực đã của người học ngoại ngữ: Khoảnh khắc bất ngờ nghe hiểu trọn vẹn 1 câu trong phim Trung Quốc mà không cần nhìn phụ đề',
      },
      {
        id: 'mot-solitude-in-big-city',
        format: 'deep-talk',
        keywords: ['cô đơn', 'một mình', 'trưởng thành'],
        brief: 'Tâm sự về những tối ở một mình nơi thành phố lớn: Học cách biến thời gian một mình thành khoảng lặng nạp năng lượng và yêu bản thân hơn',
      },
      {
        id: 'mot-imperfect-start',
        format: 'culture-shock',
        keywords: ['hoàn hảo', 'bắt đầu', 'chậm mà chắc', 'thành ngữ'],
        brief: 'Giải mã 1 câu tục ngữ Trung Quốc cực thấm về việc bắt đầu từ những bước nhỏ (千里之行，始于足下) — vì sao đợi hoàn hảo mới làm sẽ chẳng bao giờ bắt đầu',
      },
      {
        id: 'mot-energy-vampires',
        format: 'role-reversal',
        keywords: ['năng lượng', 'bạn bè', 'tích cực', 'mệt mỏi'],
        brief: 'Đổi vai: Gấu Trúc tâm sự về cảm giác cạn pin sau khi ở cạnh người hay than vãn, hai bạn bàn cách bảo vệ năng lượng tích cực mỗi ngày',
      },
    ];

    const CURATED_STORIES: StoryPodcastScript[] = [
      {
        hskLevel: 2,
        genreLabelVi: 'Podcast Gấu & Vịt',
        narrator: 'female',
        bgCategory: preferredBg,
        angleId: 'haircut-little-bit',
        storyFormat: 'comedy-story',
        titleVi: 'Vịt Trắng đi cắt tóc dặn "tỉa chút thôi" và cái kết không dám soi gương!',
        hookBannerVi: 'Dặn thợ cắt tóc Trung Quốc "tỉa một chút thôi" — ai ngờ ra khỏi tiệm thành người khác!',
        lines: [
          { speaker: 'duck', zh: '熊猫，千万别看我的头发！', pinyin: 'Xióngmāo, qiānwàn bié kàn wǒ de tóufa!', vi: 'Gấu Trúc ơi, tuyệt đối đừng nhìn tóc của tớ nhé!', highlight: true },
          { speaker: 'panda', zh: '哇，你剪短发啦？挺精神的呀！', pinyin: 'Wā, nǐ jiǎn duǎnfà la? Tǐng jīngshén de ya!', vi: 'Oa, cậu cắt tóc ngắn rồi à? Trông cũng gọn gàng tươi tỉnh đấy chứ!' },
          { speaker: 'duck', zh: '我跟理发师说只剪一点点！', pinyin: 'Wǒ gēn lǐfàshī shuō zhǐ jiǎn yìdiǎndiǎn!', vi: 'Tớ đã dặn anh thợ cắt tóc là chỉ tỉa một chút xíu thôi mà!' },
          { speaker: 'panda', zh: '哈哈，理发师的“一点点”不能信！', pinyin: 'Hāhā, lǐfàshī de "yìdiǎndiǎn" bù néng xìn!', vi: 'Haha, chữ "một chút xíu" của thợ cắt tóc không tin được đâu!', highlight: true },
          { speaker: 'duck', zh: '剪的时候我没戴眼镜，什么都没看见。', pinyin: 'Jiǎn de shíhou wǒ méi dài yǎnjìng, shénme dōu méi kànjiàn.', vi: 'Lúc cắt tớ không đeo kính, chẳng nhìn thấy gì hết trơn.' },
          { speaker: 'panda', zh: '等你戴上眼镜，是不是吓一跳？', pinyin: 'Děng nǐ dài shàng yǎnjìng, shì bú shì xià yí tiào?', vi: 'Lúc cậu đeo kính vào có phải giật bắn mình luôn không?' },
          { speaker: 'duck', zh: '对！我差点问他镜子里是谁！', pinyin: 'Duì! Wǒ chàdiǎn wèn tā jìngzi lǐ shì shéi!', vi: 'Đúng luôn! Tớ suýt nữa hỏi ảnh người trong gương là ai đấy!', highlight: true },
          { speaker: 'panda', zh: '那你最后怎么跟理发师说的？', pinyin: 'Nà nǐ zuìhòu zěnme gēn lǐfàshī shuō de?', vi: 'Thế cuối cùng cậu nói gì với anh thợ cắt tóc?' },
          { speaker: 'duck', zh: '我笑着说“很好看”，然后付钱跑了！', pinyin: 'Wǒ xiàozhe shuō "hěn hǎokàn", ránhòu fùqián pǎo le!', vi: 'Tớ cười tươi bảo "đẹp lắm ạ", xong trả tiền chạy mất dép!', highlight: true },
          { speaker: 'panda', zh: '哈哈，你也太社恐了吧！', pinyin: 'Hāhā, nǐ yě tài shèkǒng le ba!', vi: 'Haha, cậu đúng là hướng nội hết thuốc chữa luôn rồi!' },
          { speaker: 'duck', zh: '这周我打算天天戴帽子出门。', pinyin: 'Zhè zhōu wǒ dǎsuàn tiāntiān dài màozi chūmén.', vi: 'Tuần này tớ tính ngày nào ra đường cũng đội mũ thôi.' },
          { speaker: 'panda', zh: '别怕，其实看起来年轻了五岁！', pinyin: 'Bié pà, qíshí kàn qǐlái niánqīng le wǔ suì!', vi: 'Đừng lo, thật ra trông cậu trẻ ra hẳn năm tuổi đấy!' },
          { speaker: 'duck', zh: '真的吗？你不是在安慰我吧？', pinyin: 'Zhēn de ma? Nǐ bú shì zài ānwèi wǒ ba?', vi: 'Thật không đấy? Không phải cậu đang an ủi tớ chứ?' },
          { speaker: 'panda', zh: '真的，而且洗头吹干只要两分钟！', pinyin: 'Zhēn de, érqiě xǐtóu chuīgān zhǐ yào liǎng fēnzhōng!', vi: 'Thật mà, với lại gội đầu sấy khô giờ chỉ tốn đúng hai phút thôi!', highlight: true },
        ],
        caption: [
          `🎙️ PODCAST LUYỆN NGHE GẤU TRÚC & VỊT TRẮNG (HSK 2) — CẮT TÓC "TỈA CHÚT THÔI"!`,
          '',
          `🎧 Nghe thử 1 lượt xem bạn bắt được bao nhiêu % câu chuyện đi tiệm tóc dở khóc dở cười này nha!`,
          `📖 Có phụ đề 3 tầng Hán – Pinyin – Việt khớp từng chữ để luyện tai siêu tự nhiên.`,
          '',
          `👇 Ai từng cười gượng bảo "đẹp lắm ạ" với thợ cắt tóc rồi về nhà ôm gối giống Vịt Trắng? Comment điểm danh nha! 😂`,
          '',
          `#Yuxivo #PodcastTiengTrung #LuyenNgheTiengTrung #HocTiengTrung #HSK2`,
        ].join('\n'),
        firstComment: `🐼 3 cụm từ siêu thực tế trong tập Podcast hôm nay:\n• 理发师 (lǐfàshī): thợ cắt tóc\n• 吓一跳 (xià yí tiào): giật mình, hết hồn\n• 社恐 (shèkǒng): hướng nội / ngại giao tiếp xã hội (tiếng lóng cực phổ biến!)\nBạn nghe hiểu được bao nhiêu % tập này? Bình luận nha!`,
      },
      {
        hskLevel: 2,
        genreLabelVi: 'Podcast Gấu & Vịt',
        narrator: 'male',
        bgCategory: preferredBg,
        angleId: 'fridge-detective',
        storyFormat: 'detective',
        titleVi: 'Thám tử Gấu Trúc phá án miếng bánh ngọt bốc hơi trong tủ lạnh!',
        hookBannerVi: 'Miếng bánh cuối cùng trong tủ lạnh biến mất — màn hỏi cung của Gấu Trúc khiến Vịt lộ tẩy!',
        lines: [
          { speaker: 'panda', zh: '小鸭，冰箱里的蛋糕不见了！', pinyin: 'Xiǎoyā, bīngxiāng lǐ de dàngāo bújiàn le!', vi: 'Vịt ơi, miếng bánh kem trong tủ lạnh biến mất rồi!', highlight: true },
          { speaker: 'duck', zh: '啊？我一直都在客厅看书呀！', pinyin: 'A? Wǒ yìzhí dōu zài kètīng kànshū ya!', vi: 'Hả? Tớ ngồi đọc sách ở phòng khách nãy giờ mà!' },
          { speaker: 'panda', zh: '那你刚才去厨房干嘛了？', pinyin: 'Nà nǐ gāngcái qù chúfáng gànmá le?', vi: 'Thế vừa nãy cậu vào bếp làm gì?' },
          { speaker: 'duck', zh: '我只是口渴，进去倒杯水。', pinyin: 'Wǒ zhǐshì kǒukě, jìnqù dào bēi shuǐ.', vi: 'Tớ chỉ khát nước nên vào rót cốc nước thôi.' },
          { speaker: 'panda', zh: '奇怪，垃圾桶里有蛋糕盒子。', pinyin: 'Qíguài, lājītǒng lǐ yǒu dàngāo hézi.', vi: 'Lạ ghê, trong thùng rác có vỏ hộp bánh kem kìa.', highlight: true },
          { speaker: 'duck', zh: '说不定是小猫偷吃的呢！', pinyin: 'Shuōbudìng shì xiǎomāo tōuchī de ne!', vi: 'Biết đâu là con mèo ăn vụng thì sao!' },
          { speaker: 'panda', zh: '哈哈，我们家根本没养猫！', pinyin: 'Hāhā, wǒmen jiā gēnběn méi yǎng māo!', vi: 'Haha, nhà mình làm gì có nuôi con mèo nào!', highlight: true },
          { speaker: 'duck', zh: '呃……可能是邻居家跑进来的！', pinyin: 'È…… kěnéng shì línjū jiā pǎo jìnlái de!', vi: 'Ờ... chắc là mèo nhà hàng xóm chạy sang đấy!' },
          { speaker: 'panda', zh: '那你嘴角上的奶油怎么解释？', pinyin: 'Nà nǐ zuǐjiǎo shàng de nǎiyóu zěnme jiěshì?', vi: 'Thế vết kem dính ở khóe miệng cậu giải thích sao đây?', highlight: true },
          { speaker: 'duck', zh: '哎呀！我忘了擦嘴巴了！', pinyin: 'Āiyā! Wǒ wàng le cā zuǐba le!', vi: 'Ái chà! Tớ quên mất chưa lau miệng!' },
          { speaker: 'panda', zh: '老实交代，是不是全吃光了？', pinyin: 'Lǎoshí jiāodài, shì bú shì quán chīguāng le?', vi: 'Khai thật mau, có phải ăn sạch không còn một mẩu rồi không?' },
          { speaker: 'duck', zh: '本来只想尝一口，结果太好吃了！', pinyin: 'Běnlái zhǐ xiǎng cháng yì kǒu, jiéguǒ tài hǎochī le!', vi: 'Ban đầu chỉ định nếm một miếng thôi, ai ngờ ngon quá trời!' },
          { speaker: 'panda', zh: '行吧，明天你请我吃两块！', pinyin: 'Xíng ba, míngtiān nǐ qǐng wǒ chī liǎng kuài!', vi: 'Được rồi, ngày mai cậu mời lại tớ hai miếng đấy nhé!' },
          { speaker: 'duck', zh: '成交！不过这次我自己藏好！', pinyin: 'Chéngjiāo! Búguò zhè cì wǒ zìjǐ cáng hǎo!', vi: 'Chốt kèo! Nhưng lần này tớ sẽ tự giấu kỹ phần của tớ!', highlight: true },
        ],
        caption: [
          `🕵️ PODCAST PHÁ ÁN GẤU & VỊT (HSK 2) — AI ĂN VỤNG MIẾNG BÁNH TRONG TỦ LẠNH?`,
          '',
          `🎧 Tập hôm nay đổi gió sang kịch bản hỏi cung siêu hài! Nghe thử xem Gấu Trúc bắt bài Vịt Trắng bằng câu tiếng Trung nào nha!`,
          `📖 Phụ đề 3 tầng Hán – Pinyin – Việt khớp từng nhịp cho bạn luyện nghe cực đã.`,
          '',
          `👇 Ở nhà bạn ai là "thủ phạm" chuyên làm đồ ăn trong tủ lạnh bốc hơi? Tag ngay vào đây! 😂`,
          '',
          `#Yuxivo #PodcastTiengTrung #LuyenNgheTiengTrung #HocTiengTrung #HSK2`,
        ].join('\n'),
        firstComment: `🐼 3 cụm từ cực hay trong tập phá án hôm nay:\n• 不见了 (bújiàn le): biến mất rồi\n• 偷吃 (tōuchī): ăn vụng\n• 吃光 (chīguāng): ăn sạch không còn gì\nBạn nghe hiểu được bao nhiêu % tập này? Comment cho Yuxivo biết nhé!`,
      },
      {
        hskLevel: 2,
        genreLabelVi: 'Podcast Gấu & Vịt',
        narrator: 'female',
        bgCategory: preferredBg,
        angleId: 'ac-temperature-war',
        storyFormat: 'debate',
        titleVi: 'Cuộc chiến điều hoà 20°C vs 27°C: Màn tranh luận cực mặn của Gấu & Vịt!',
        hookBannerVi: 'Bật điều hoà 20 độ đắp chăn hay 27 độ tiết kiệm điện? Gấu & Vịt cãi nhau tung nóc!',
        lines: [
          { speaker: 'panda', zh: '阿嚏！谁把空调调到二十度了？', pinyin: 'Ātì! Shéi bǎ kōngtiáo tiáo dào èrshí dù le?', vi: 'Hắt xì! Ai chỉnh điều hoà xuống 20 độ thế này?!', highlight: true },
          { speaker: 'duck', zh: '是我呀，盖着厚被子吹冷气最爽了！', pinyin: 'Shì wǒ ya, gàizhe hòu bèizi chuī lěngqì zuì shuǎng le!', vi: 'Tớ chứ ai, bật lạnh rồi đắp chăn dày mới là chân ái!' },
          { speaker: 'panda', zh: '我都快变成冰冻熊猫了！', pinyin: 'Wǒ dōu kuài biànchéng bīngdòng xióngmāo le!', vi: 'Tớ sắp biến thành gấu trúc đông lạnh luôn rồi đây này!', highlight: true },
          { speaker: 'duck', zh: '你毛那么厚，怎么还会怕冷？', pinyin: 'Nǐ máo nàme hòu, zěnme hái huì pàlěng?', vi: 'Lông cậu dày thế kia sao vẫn sợ lạnh được hay vậy?' },
          { speaker: 'panda', zh: '二十七度又舒服又省电，多好啊！', pinyin: 'Èrshíqī dù yòu shūfu yòu shěngdiàn, duō hǎo a!', vi: '27 độ vừa mát dễ chịu vừa tiết kiệm điện, quá đẹp còn gì!' },
          { speaker: 'duck', zh: '二十七度跟没开有什么区别？', pinyin: 'Èrshíqī dù gēn méi kāi yǒu shénme qūbié?', vi: '27 độ thì khác gì không bật đâu trời?' },
          { speaker: 'panda', zh: '你看看上个月的电费账单！', pinyin: 'Nǐ kànkan shàng ge yuè de diànfèi zhàngdān!', vi: 'Cậu nhìn lại hóa đơn tiền điện tháng trước đi!', highlight: true },
          { speaker: 'duck', zh: '咳咳，那个……夏天嘛，正常正常！', pinyin: 'Kéké, nàge…… xiàtiān ma, zhèngcháng zhèngcháng!', vi: 'Khụ khụ, cái đó... mùa hè mà, bình thường thôi!' },
          { speaker: 'panda', zh: '把遥控器交出来，我要调高！', pinyin: 'Bǎ yáokòngqì jiāo chūlái, wǒ yào tiáogāo!', vi: 'Nộp cái điều khiển ra đây, tớ phải tăng nhiệt độ lên!' },
          { speaker: 'duck', zh: '不行，遥控器已经被我藏起来了！', pinyin: 'Bùxíng, yáokòngqì yǐjīng bèi wǒ cáng qǐlái le!', vi: 'Không đời nào, tớ giấu tiệt cái điều khiển rồi!' },
          { speaker: 'panda', zh: '哈哈，我可以拿手机直接控制！', pinyin: 'Hāhā, wǒ kěyǐ ná shǒujī zhíjiē kòngzhì!', vi: 'Haha, tớ dùng điện thoại điều khiển thẳng luôn được mà!', highlight: true },
          { speaker: 'duck', zh: '哇，这也太犯规了吧！', pinyin: 'Wā, zhè yě tài fànguī le ba!', vi: 'Trời ơi, chơi thế là ăn gian quá đáng rồi nha!' },
          { speaker: 'panda', zh: '折中一下，二十五度怎么样？', pinyin: 'Zhézhōng yíxià, èrshíwǔ dù zěnmeyàng?', vi: 'Thỏa hiệp nhé, để đúng 25 độ thấy sao?' },
          { speaker: 'duck', zh: '好吧，二十五度加一杯冰西瓜汁！', pinyin: 'Hǎo ba, èrshíwǔ dù jiā yì bēi bīng xīguāzhī!', vi: 'Chốt luôn, 25 độ kèm thêm một ly nước ép dưa hấu đá!', highlight: true },
        ],
        caption: [
          `❄️ PODCAST TRANH LUẬN GẤU & VỊT (HSK 2) — PHE 20 ĐỘ ĐẮP CHĂN VS PHE 27 ĐỘ TIẾT KIỆM ĐIỆN!`,
          '',
          `🎧 Màn đấu khẩu quen thuộc ở mọi căn phòng! Nghe xem Gấu Trúc chốt hạ Vịt Trắng bằng chiêu gì nhé!`,
          `📖 Có phụ đề 3 tầng Hán – Pinyin – Việt khớp từng chữ để luyện nghe phản xạ tự nhiên.`,
          '',
          `👇 Bạn thuộc team Vịt Trắng (20°C đắp chăn) hay team Gấu Trúc (27°C tiết kiệm điện)? Comment chọn phe nha! 😂`,
          '',
          `#Yuxivo #PodcastTiengTrung #LuyenNgheTiengTrung #HocTiengTrung #HSK2`,
        ].join('\n'),
        firstComment: `🦆 3 cụm từ dùng mỗi ngày trong tập hôm nay:\n• 空调 (kōngtiáo): máy điều hoà\n• 省电 (shěngdiàn): tiết kiệm điện\n• 遥控器 (yáokòngqì): điều khiển từ xa\nBạn thuộc phe nhiệt độ bao nhiêu độ? Bình luận nhé!`,
      },
      {
        hskLevel: 2,
        genreLabelVi: 'Talkshow Motivation',
        narrator: 'male',
        bgCategory: preferredBg,
        angleId: 'mot-fear-of-wrong-tones',
        storyFormat: 'deep-talk',
        titleVi: 'Sợ nói tiếng Trung sai thanh điệu bị cười? Nghe Gấu Trúc nói 1 câu là hết ngại!',
        hookBannerVi: 'Sợ nói tiếng Trung sai thanh điệu bị người ta cười? Nghe Gấu & Vịt nói 1 phút là hết ngại!',
        lines: [
          { speaker: 'duck', zh: '熊猫，今天我又不敢开口说中文了。', pinyin: 'Xióngmāo, jīntiān wǒ yòu bù gǎn kāikǒu shuō Zhōngwén le.', vi: 'Gấu Trúc ơi, hôm nay tớ lại không dám mở miệng nói tiếng Trung nữa rồi.', highlight: true },
          { speaker: 'panda', zh: '怎么啦？你平时背句子很厉害呀。', pinyin: 'Zěnme la? Nǐ píngshí bèi jùzi hěn lìhai ya.', vi: 'Sao thế? Bình thường cậu học thuộc câu giỏi lắm mà.' },
          { speaker: 'duck', zh: '我总怕声调说错，别人会笑我。', pinyin: 'Wǒ zǒng pà shēngdiào shuō cuò, biérén huì xiào wǒ.', vi: 'Tớ cứ sợ đọc sai thanh điệu rồi người ta cười mình.' },
          { speaker: 'panda', zh: '哈哈，你想想外国人说越南语的时候！', pinyin: 'Hāhā, nǐ xiǎngxiang wàiguórén shuō Yuènányǔ de shíhou!', vi: 'Haha, cậu thử nghĩ lúc người nước ngoài nói tiếng Việt xem!', highlight: true },
          { speaker: 'duck', zh: '哦，他们说得不标准，但我觉得很可爱！', pinyin: 'Ó, tāmen shuō de bù biāozhǔn, dàn wǒ juéde hěn kě’ài!', vi: 'Ờ ha, họ nói chưa chuẩn nhưng tớ lại thấy cực kỳ dễ thương!' },
          { speaker: 'panda', zh: '对呀，中国人听你说中文也是这样！', pinyin: 'Duì ya, Zhōngguórén tīng nǐ shuō Zhōngwén yě shì zhèyàng!', vi: 'Đúng rồi đấy, người Trung nghe cậu nói tiếng Trung cũng nghĩ y chang vậy!', highlight: true },
          { speaker: 'duck', zh: '真的吗？他们不会觉得我很笨吗？', pinyin: 'Zhēn de ma? Tāmen bú huì juéde wǒ hěn bèn ma?', vi: 'Thật không? Họ không thấy tớ ngố à?' },
          { speaker: 'panda', zh: '完全不会，反而会觉得你很用心！', pinyin: 'Wánquán bú huì, fǎn’ér huì juéde nǐ hěn yòngxīn!', vi: 'Hoàn toàn không, ngược lại còn thấy cậu rất có tâm đấy!' },
          { speaker: 'duck', zh: '可是把“水饺”说成“睡觉”好尴尬呀。', pinyin: 'Kěshì bǎ "shuǐjiǎo" shuō chéng "shuìjiào" hǎo gāngà ya.', vi: 'Nhưng lỡ nói "sủi cảo" thành "đi ngủ" thì ngại chết đi được.' },
          { speaker: 'panda', zh: '哈哈，说错一次，你一辈子都不会忘！', pinyin: 'Hāhā, shuō cuò yí cì, nǐ yíbèizi dōu bú huì wàng!', vi: 'Haha, nói nhầm một lần là cả đời cậu không bao giờ quên từ đó luôn!', highlight: true },
          { speaker: 'duck', zh: '好像很有道理，越怕错越不敢说。', pinyin: 'Hǎoxiàng hěn yǒu dàolǐ, yuè pà cuò yuè bù gǎn shuō.', vi: 'Nghe có lý phết, càng sợ sai lại càng không dám mở miệng.' },
          { speaker: 'panda', zh: '语言是用来交流的，不是用来考试的。', pinyin: 'Yǔyán shì yòng lái jiāoliú de, bú shì yòng lái kǎoshì de.', vi: 'Ngôn ngữ sinh ra là để giao tiếp, không phải chỉ để đi thi đâu.', highlight: true },
          { speaker: 'duck', zh: '好，明天我就大声练习开口说！', pinyin: 'Hǎo, míngtiān wǒ jiù dàshēng liànxí kāikǒu shuō!', vi: 'Chốt luôn, từ mai tớ sẽ mạnh dạn mở miệng luyện nói to!' },
          { speaker: 'panda', zh: '加油，大胆说出来你就赢了一半！', pinyin: 'Jiāyóu, dàdǎn shuō chūlái nǐ jiù yíng le yíbàn!', vi: 'Cố lên, dám mở miệng nói ra là cậu đã thắng một nửa rồi!', highlight: true },
        ],
        caption: [
          `✨ TALKSHOW BUỔI TỐI — GẤU TRÚC & VỊT TRẮNG (HSK 2)`,
          '',
          `🎧 "语言是用来交流的，不是用来考试的" — Ngôn ngữ dùng để giao tiếp, không phải để sợ sai.`,
          `Đeo tai nghe 1 phút nghe Gấu & Vịt gỡ rối nỗi sợ nói nhầm thanh điệu khi giao tiếp tiếng Trung nhé!`,
          '',
          `👇 Bạn từng nói nhầm từ tiếng Trung nào siêu hài chưa? Kể bên dưới cho mọi người cười chung với nha! 😄`,
          '',
          `#Yuxivo #TalkshowTiengTrung #PodcastChuaLanh #LuyenNgheTiengTrung #HSK2`,
        ].join('\n'),
        firstComment: `🐼 3 cụm từ cực hay trong tập tối nay:\n• 开口 (kāikǒu): mở miệng (nói chuyện)\n• 声调 (shēngdiào): thanh điệu\n• 交流 (jiāoliú): giao lưu, giao tiếp\nChúc bạn ngủ ngon và ngày mai tự tin mở miệng nói tiếng Trung nha!`,
      },
    ];

    const recentText = (options.recentTitles ?? []).join(' ').toLowerCase();
    const usedAngleSet = new Set((options.usedAngleIds ?? []).map((id) => id.toLowerCase()));
    const lastFormat = (options.recentFormats?.[0] ?? '').toLowerCase();
    const wantsMotivation = /motivation|động lực|chữa lành|truyền cảm hứng|talkshow buổi tối/i.test(
      options.topicHint ?? '',
    );
    const hasCustomTopic =
      Boolean(options.topicHint?.trim()) &&
      !/^motivation$/i.test(options.topicHint!.trim()) &&
      !wantsMotivation;

    const anglePool = wantsMotivation ? MOTIVATION_STORY_ANGLES : COMEDY_STORY_ANGLES;
    const unusedAngles = anglePool.filter(
      (a) =>
        !usedAngleSet.has(a.id.toLowerCase()) &&
        !a.keywords.some((kw) => recentText.includes(kw.toLowerCase())),
    );
    const freshFormatAngles = unusedAngles.filter((a) => a.format !== lastFormat);
    const candidateAngles =
      freshFormatAngles.length > 0
        ? freshFormatAngles
        : unusedAngles.length > 0
          ? unusedAngles
          : anglePool.filter((a) => a.format !== lastFormat).length > 0
            ? anglePool.filter((a) => a.format !== lastFormat)
            : anglePool;
    const chosenAngle =
      candidateAngles[Math.floor(Math.random() * candidateAngles.length)];

    const topicInstruction = hasCustomTopic
      ? `Chủ đề yêu cầu CỤ THỂ: ${options.topicHint}.`
      : `BẮT BUỘC viết kịch bản xoay quanh ĐÚNG tình huống hoàn toàn mới này (KHÔNG đổi sang chủ đề khác): ${chosenAngle.brief}.\n${FORMAT_DIRECTOR_NOTES[chosenAngle.format]}`;

    const forbiddenMotifs = wantsMotivation
      ? 'TUYỆT ĐỐI CẤM lặp lại kịch bản "hôm nay mệt quá muốn bỏ cuộc -> uống trà nóng -> ngày mai cố gắng" hay chủ đề giảm cân/săn sale.'
      : 'TUYỆT ĐỐI CẤM lặp lại các chủ đề đã quá cũ như: thề giảm cân/uống trà sữa, săn sale mua áo online khác ảnh mẫu, hay mệt mỏi muốn bỏ cuộc!';

    const buildPrompt = (extraStrict?: string) => `Bạn là biên kịch talkshow & giáo viên tiếng Trung cực có duyên cho chuỗi **Podcast Luyện Nghe Gấu Trúc 🐼 & Vịt Trắng 🦆** (2 người bạn thân ngồi phòng thu nói chuyện tung hứng tự nhiên — 100% nguyên bản, KHÔNG dùng nền mukbang/ASMR/gameplay hay lồng tiếng clip ngoài).

HAI NHÂN VẬT CỐ ĐỊNH:
- "panda" (Gấu Trúc — giọng Nam bản xứ): bình tĩnh, thông minh, hay quăng mảng miếng bất ngờ hoặc chốt câu cực duyên (có tập Gấu cũng có thể là người gặp rắc rối để Vịt gỡ rối).
- "duck" (Vịt Trắng — giọng Nữ bản xứ): lanh lợi, biểu cảm sinh động, hay kể chuyện dở khóc dở cười, bắt bài nhanh hoặc đặt câu hỏi gần gũi.

${topicInstruction}
${forbiddenMotifs}
${options.recentTitles?.length ? `CÁC TẬP GẦN ĐÂY ĐÃ ĐĂNG (TUYỆT ĐỐI KHÔNG TRÙNG Ý TƯỞNG HAY TIÊU ĐỀ): ${options.recentTitles.slice(0, 12).join(' | ')}.` : ''}
${extraStrict ? `\nLƯU Ý ĐẶC BIỆT: ${extraStrict}` : ''}

Yêu cầu BẮT BUỘC:
1. Trình độ HSK ${level}–${Math.min(3, level + 1)} dễ nghe, tự nhiên như hội thoại thật ngoài đời.
2. Mở đầu bằng 2 câu HOOK gây tò mò / bật cười hoặc chạm đúng tâm lý ngay trong 3 giây đầu!
3. Chia thành ĐÚNG 14–16 lượt thoại ngắn xen kẽ "panda" và "duck" (mỗi câu 5–13 chữ Hán để tổng thời lượng khoảng 45–65 giây — nhịp nhanh cuốn hút, có tình tiết rõ ràng và cái kết bất ngờ/đọng lại).
4. Phải có 3–4 lượt thoại "highlight": true ở những pha trêu nhau / cú twist / câu chốt đắt giá.
5. Pinyin có dấu thanh điệu chuẩn xác 100%, dịch tiếng Việt tự nhiên, dí dỏm, có duyên.
6. TUYỆT ĐỐI KHÔNG nhắc "mukbang", "ASMR", "gameplay", "lồng tiếng", và KHÔNG gắn link web/app vào caption hay firstComment.

Trả về JSON hợp lệ duy nhất (không kèm markdown thừa):
{
  "hskLevel": ${level},
  "genreLabelVi": "${wantsMotivation ? 'Talkshow Motivation' : 'Podcast Gấu & Vịt'}",
  "narrator": "${preferredNarrator}",
  "bgCategory": "${preferredBg}",
  "titleVi": "Tiêu đề ngắn mới lạ, hấp dẫn <= 75 ký tự",
  "hookBannerVi": "Câu hook ngắn 1-2 dòng in trên đỉnh Podcast <= 86 ký tự",
  "lines": [
    {
      "speaker": "duck",
      "zh": "5-13 chữ Hán hội thoại tự nhiên",
      "pinyin": "Pinyin chuẩn có dấu thanh",
      "vi": "Lời dịch tiếng Việt tự nhiên, có duyên",
      "highlight": false
    }
  ],
  "caption": "Caption Facebook giới thiệu tập Podcast Gấu Trúc & Vịt Trắng + câu hỏi tương tác bình luận + hashtag #Yuxivo #PodcastTiengTrung #LuyenNgheTiengTrung (KHÔNG link app)",
  "firstComment": "Comment đầu tiên giải thích 3 từ/cụm tiếng Trung đắt giá nhất trong tập hôm nay (KHÔNG link app)"
}`;

    const isTooSimilarToRecent = (titleVi: string): boolean => {
      const lower = titleVi.toLowerCase();
      if (/giảm cân|săn sale|muốn bỏ cuộc/i.test(lower) && /giảm cân|săn sale|muốn bỏ cuộc/i.test(recentText)) {
        return true;
      }
      return (options.recentTitles ?? []).some((rt) => rt.toLowerCase().trim() === lower.trim());
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      const aiResult = await this.askJson<StoryPodcastScript>(
        buildPrompt(
          attempt === 1
            ? 'Lần trước bị thiếu câu hoặc trùng ý tưởng cũ. Bắt buộc trả về đúng JSON với ít nhất 14 phần tử trong mảng lines, mỗi phần tử có đủ speaker, zh, pinyin, vi.'
            : undefined,
        ),
        'Bạn là biên kịch hài tình huống & giáo viên tiếng Trung HSK cực kỳ sáng tạo, mỗi tập viết 1 kịch bản hoàn toàn mới mẻ, đổi cả cấu trúc kể chuyện và vai trò nhân vật, không bao giờ lặp mô-típ cũ.',
      );

      if (
        aiResult &&
        Array.isArray(aiResult.lines) &&
        aiResult.lines.length >= 12 &&
        aiResult.lines.every((l) => l.zh && l.pinyin && l.vi) &&
        (!isTooSimilarToRecent(aiResult.titleVi || '') || attempt === 1)
      ) {
        return {
          ...aiResult,
          hskLevel: Number(aiResult.hskLevel) || level,
          narrator:
            options.narrator ??
            (aiResult.narrator === 'male'
              ? 'male'
              : aiResult.narrator === 'female'
                ? 'female'
                : preferredNarrator),
          bgCategory:
            options.bgCategory ??
            (aiResult.bgCategory === 'mukbang' ||
            aiResult.bgCategory === 'asmr' ||
            aiResult.bgCategory === 'gameplay'
              ? aiResult.bgCategory
              : preferredBg),
          lines: aiResult.lines.slice(0, 26),
          angleId: hasCustomTopic ? `custom-${Date.now()}` : chosenAngle.id,
          storyFormat: hasCustomTopic ? 'comedy-story' : chosenAngle.format,
        };
      }
    }

    const recent = new Set((options.recentTitles ?? []).map((t) => t.toLowerCase()));
    const picked =
      (wantsMotivation
        ? CURATED_STORIES.find((s) => /motivation/i.test(s.genreLabelVi))
        : undefined) ??
      CURATED_STORIES.find(
        (s) =>
          !wantsMotivation &&
          !/motivation/i.test(s.genreLabelVi) &&
          (!s.angleId || !usedAngleSet.has(s.angleId.toLowerCase())) &&
          !recent.has(s.titleVi.toLowerCase()),
      ) ??
      CURATED_STORIES.find(
        (s) =>
          (!options.narrator || s.narrator === options.narrator) &&
          !recent.has(s.titleVi.toLowerCase()),
      ) ??
      CURATED_STORIES.find((s) => !recent.has(s.titleVi.toLowerCase())) ??
      CURATED_STORIES[0];
    return {
      ...picked,
      bgCategory: options.bgCategory ?? picked.bgCategory,
    };
  }

  /**
   * Generates an 8-word concrete, highly visual Chinese vocabulary reel script
   * where EVERY word depicts a tangible object, food, animal, place, or clear daily action
   * that can be unambiguously photographed (never abstract words like 大部分/大大/大量).
   */
  async generateVisualVocabReelScript(options: {
    rootChar?: string;
    hskLevel?: number;
    excludeRoots?: string[];
    excludeWords?: string[];
    recentTitles?: string[];
  } = {}): Promise<VocabMemeReelScript | null> {
    if (!isAntigravityDirectEnabled(this.config) && !this.ai) return null;

    const level = options.hskLevel ?? 2;
    const excludedRoots = (options.excludeRoots ?? []).slice(0, 30);
    const excludedWords = (options.excludeWords ?? []).slice(0, 80);
    const recentTitles = (options.recentTitles ?? []).slice(0, 20);
    const rootInstruction = options.rootChar
      ? `Chủ đề bắt buộc: 8 từ ghép CỤ THỂ, DỄ CHỤP ẢNH có chứa chữ "${options.rootChar}".`
      : `Chọn 1 chủ đề đời sống CỤ THỂ, RẤT DỄ CHỤP ẢNH THẬT (ví dụ: Trái cây 水果, Động vật 动物, Đồ uống 饮料, Phương tiện giao thông 交通, Thể thao 运动, Đồ dùng nhà bếp 厨房, Du lịch 旅行, Quần áo 服装, Trường học 校园, Thiên nhiên 自然, Nhạc cụ 乐器, Hoa cỏ 花草, Đồ nội thất 家具, Nghề nghiệp 职业...) — TUYỆT ĐỐI không trùng với các chủ đề đã đăng.`;

    const prompt = `Tạo kịch bản Reels 18s dạy ĐÚNG 8 từ vựng tiếng Trung HSK ${Math.max(1, level - 1)}–${Math.min(3, level + 1)} siêu trực quan cho Fanpage "Học Tiếng Trung cùng Yuxivo".

${rootInstruction}

TRÁNH TRÙNG:
- Chủ đề / chữ gốc đã dùng: ${excludedRoots.join(', ') || 'chưa có'}
- Tiêu đề đã đăng gần đây: ${recentTitles.join(' | ') || 'chưa có'}
- Từ vựng đã dùng (tuyệt đối không lặp): ${excludedWords.join(', ') || 'chưa có'}

QUY TẮC BẮT BUỘC VỀ ĐỘ TRỰC QUAN & TỪ KHOÁ TÌM ẢNH:
1. Cả 8 từ PHẢI là danh từ/động từ CỤ THỂ nhìn vào ảnh chụp thật là nhận ra ngay lập tức (CẤM tuyệt đối từ trừu tượng như 大部分, 大多数, 大量, 大大, 情况, 一定, 应该...).
2. Mỗi từ có "memeQueryEn" dài 3–6 từ tiếng Anh mô tả ĐÚNG VẬT THỂ / CẢNH CHỤP THẬT (ví dụ: "fresh sliced red watermelon fruit", "steaming hot noodle soup bowl", "giant panda eating bamboo leaves", "high speed passenger train station", "wooden traditional entrance gate").
3. CẤM tuyệt đối các từ "meme", "reaction", "funny", "gif", "text", "flashcard", "diagram", "logo" trong "memeQueryEn".
4. KHÔNG gắn link app/website trong caption hay firstComment.
5. Pinyin có dấu thanh điệu chuẩn xác 100%, nghĩa tiếng Việt ngắn gọn tự nhiên (2–5 từ).

Trả về JSON duy nhất:
{
  "rootChar": "Tên chủ đề ngắn tiếng Trung (2-4 chữ, vd: 水果) hoặc 1 chữ gốc",
  "rootPinyin": "Pinyin của rootChar",
  "rootMeaningVi": "Nghĩa chủ đề tiếng Việt ngắn",
  "hskLevel": ${level},
  "hskLabelVi": "Từ vựng <chủ đề> • HSK ${level}",
  "titleVi": "8 từ tiếng Trung về <chủ đề> cực quen thuộc",
  "headerLabelVi": "Tiêu đề ngắn <= 32 ký tự in trên đầu video",
  "paletteId": "tangerine",
  "items": [
    {
      "zh": "西瓜",
      "pinyin": "xīguā",
      "meaningVi": "dưa hấu",
      "memeQueryEn": "fresh sliced red watermelon fruit",
      "fallbackEmoji": "🍉"
    }
  ],
  "caption": "Caption Facebook liệt kê đủ 8 từ (chữ Hán + pinyin + nghĩa Việt) + 1 câu hỏi CTA kéo bình luận + hashtag #Yuxivo #HocTiengTrung #TuVungTiengTrung (KHÔNG link app)",
  "firstComment": "Comment đầu tiên gợi ý đặt 1 câu ngắn với từ trong bài (KHÔNG link app)"
}`;

    const aiResult = await this.askJson<VocabMemeReelScript>(
      prompt,
      'Bạn là giáo viên tiếng Trung HSK giỏi sư phạm và biên tập viên hình ảnh cực kỳ tỉ mỉ, chỉ chọn từ vựng trực quan dễ minh hoạ bằng ảnh chụp thật.',
    );

    if (
      !aiResult ||
      !Array.isArray(aiResult.items) ||
      aiResult.items.length < 8
    ) {
      return null;
    }

    const cleanItems = aiResult.items
      .slice(0, 8)
      .filter((it) => it && it.zh && it.pinyin && it.meaningVi && it.memeQueryEn)
      .map((it) => ({
        zh: String(it.zh).trim(),
        pinyin: String(it.pinyin).trim(),
        meaningVi: String(it.meaningVi).trim(),
        memeQueryEn: String(it.memeQueryEn)
          .replace(/\b(meme|memes|reaction|funny|gif|flashcard|diagram)\b/gi, ' ')
          .replace(/\s+/g, ' ')
          .trim(),
        fallbackEmoji: String(it.fallbackEmoji || '✨').trim(),
      }));

    if (cleanItems.length !== 8 || new Set(cleanItems.map((i) => i.zh)).size !== 8) {
      return null;
    }

    return {
      rootChar: String(aiResult.rootChar || '词汇').trim(),
      rootPinyin: String(aiResult.rootPinyin || 'cíhuì').trim(),
      rootMeaningVi: String(aiResult.rootMeaningVi || 'từ vựng').trim(),
      hskLevel: Number(aiResult.hskLevel) || level,
      hskLabelVi: String(aiResult.hskLabelVi || `Từ vựng HSK ${level}`).trim(),
      titleVi: String(aiResult.titleVi || '8 từ tiếng Trung thông dụng').trim(),
      headerLabelVi: String(aiResult.headerLabelVi || 'Học nhanh 8 từ tiếng Trung').trim(),
      paletteId: aiResult.paletteId || 'tangerine',
      items: cleanItems,
      caption: String(aiResult.caption || '').trim(),
      firstComment: String(aiResult.firstComment || '').trim(),
    };
  }

  /**
   * Batch Vision QC: inspects 2x2 candidate contact sheets (labeled 1..4) for multiple vocabulary words
   * in a single multimodal Antigravity Vision call, picking the single cleanest, most accurate photo
   * per word or returning `bestIndex: 0` + a better `retryQueryEn` if all candidates are off-topic/noisy.
   */
  async reviewVocabImageSheetsWithVision(
    items: Array<{
      zh: string;
      pinyin: string;
      meaningVi: string;
      queryEn: string;
      sheetPath: string;
      candidateCount: number;
    }>,
  ): Promise<
    Array<{ zh: string; bestIndex: number; reason: string; retryQueryEn?: string }> | null
  > {
    if (items.length === 0 || !isAntigravityDirectEnabled(this.config)) return null;

    const sheetList = items
      .map(
        (it, idx) =>
          `${idx + 1}. File #${idx + 1} -> Word: ${it.zh} (${it.pinyin}) = "${it.meaningVi}" | Search query: "${it.queryEn}" | Valid cell numbers: 1..${it.candidateCount}`,
      )
      .join('\n');

    const prompt = `You are a STRICT visual quality-control editor for a Mandarin Chinese vocabulary video.
Each attached image is a 2x2 contact sheet for one vocabulary word, containing 1 to 4 candidate photos labeled with bold badges 1, 2, 3, 4 in the top-left corner of each cell.

Inspect EVERY attached contact sheet carefully in exact order:
${sheetList}

STRICT ACCEPTANCE RULES for picking a cell (1..4):
- The photo MUST unmistakably and literally depict the exact meaning of the Chinese word (for example: 大门 must show a real entrance gate/doorway, NOT a rock band; 西瓜 must show a real watermelon; 火车 must show a real train).
- REJECT any cell that is:
  * Off-topic, ambiguous, or unrelated to the meaning
  * A language-learning slide, English grammar chart, infographic, poster with big overlaid text, or screenshot with text blocks
  * A reaction meme or cartoon with caption text
  * Covered by visible stock watermarks (Shutterstock/Getty/iStock/Freepik grids)
  * Blurry, broken, or mostly blank/black
- If one or more cells pass ALL rules, pick the single cleanest, sharpest, most visually appealing photo as "bestIndex" (1..candidateCount).
- If ALL cells in a sheet fail the rules, set "bestIndex": 0 and provide a clearer, unambiguous 3-6 word English photography query in "retryQueryEn" (no "meme"/"text"/"diagram").

Return ONLY this raw JSON object:
{
  "decisions": [
    {
      "zh": "exact Chinese word",
      "bestIndex": 1,
      "reason": "short Vietnamese or English reason",
      "retryQueryEn": "only needed if bestIndex is 0"
    }
  ]
}`;

    try {
      const raw = await runAntigravityJsonPrompt({
        config: this.config,
        prompt,
        systemInstruction:
          'You are a strict multimodal image quality-control judge. Reject off-topic photos, text slides, and memes ruthlessly.',
        mediaFiles: items.map((i) => i.sheetPath),
        timeoutSec: 120,
      });
      const parsed = safeParseJson<{
        decisions?: Array<{
          zh?: string;
          bestIndex?: number;
          reason?: string;
          retryQueryEn?: string;
        }>;
      }>(raw);
      if (!parsed || !Array.isArray(parsed.decisions)) return null;
      return parsed.decisions
        .filter((d) => d && typeof d.zh === 'string')
        .map((d) => ({
          zh: String(d.zh).trim(),
          bestIndex: Number.isFinite(Number(d.bestIndex)) ? Math.floor(Number(d.bestIndex)) : 0,
          reason: String(d.reason || '').trim(),
          retryQueryEn: d.retryQueryEn ? String(d.retryQueryEn).trim() : undefined,
        }));
    } catch (err) {
      console.warn(
        `[AiContentGenerator] Vision QC duyệt ảnh thất bại: ${(err as Error).message.slice(0, 160)}`,
      );
      return null;
    }
  }

  async generateSlangTrapPost(options: {
    recentTitles?: string[];
    preferMode?: 'tone-trap' | 'douyin-slang';
  } = {}): Promise<SlangTrapPayload> {
    return generateSlangTrapWithAi(
      (p, sys) => this.askJson(p, sys),
      options,
    );
  }

  async generateHanziStoryPost(options: {
    recentTitles?: string[];
    hskLevel?: number;
  } = {}): Promise<HanziStoryPayload> {
    return generateHanziStoryWithAi(
      (p, sys) => this.askJson(p, sys),
      options,
    );
  }

  async generateNativeVsTextbookScript(options: {
    recentTitles?: string[];
    hskLevel?: number;
  } = {}): Promise<NativeVsTextbookScript> {
    return generateNativeVsTextbookWithAi(
      (p, sys) => this.askJson(p, sys),
      options,
    );
  }

  async generateReflexChallengeScript(options: {
    recentTitles?: string[];
    hskLevel?: number;
  } = {}): Promise<ReflexChallengeScript> {
    return generateReflexChallengeWithAi(
      (p, sys) => this.askJson(p, sys),
      options,
    );
  }
}
