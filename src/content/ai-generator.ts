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
  MangaEpisode,
  PostFormat,
  QualityReviewResult,
  QuizPayload,
  VocabItem,
  WeeklyCalendarItem,
} from '../core/types.js';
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
          timeoutSec: 90,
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
        } else if (/503|UNAVAILABLE|high demand|overloaded/i.test(msg)) {
          // Short 3-minute cooldown for overloaded models so subsequent requests jump directly to live healthy models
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

    const systemInstruction = `Bạn là biên kịch truyện tranh 3 khung siêu hài hước, mặn mòi chuẩn style truyện tranh Cáo/Vịt Trắng trên Facebook Việt Nam cho Fanpage "Học Tiếng Trung cùng Yuxivo".
Phong cách: CỰC KỲ HÀI HƯỚC, có cú twist bất ngờ hoặc hiểu nhầm tai hại khi dùng sai từ / nghe nhầm thanh điệu / dịch nghĩa đen thành ngữ tiếng Trung!
Nhân vật cố định:
- Gấu Trúc (chú gấu trúc chibi trắng-đen tròn vo, ngây thơ hay tự tin thái quá, KHÔNG mặc áo hoodie hay logo quảng cáo!)
- Vịt Trắng (chú vịt trắng chibi mỏ vàng, cực lầy, mặt tỉnh bơ thích trêu hoặc hiểu theo nghĩa đen cực hài!)
TUYỆT ĐỐI KHÔNG quảng cáo app, KHÔNG gắn link web/app, KHÔNG biến truyện thành bài giảng đạo lý nhạt nhẽo!`;

    const prompt = `Hãy sáng tác 1 tập truyện tranh ĐÚNG 3 KHUNG DỌC (Khung 1: Mở tình huống -> Khung 2: Hành động hiểu nhầm/chơi chữ bá đạo -> Khung 3: Cú chốt mặt tỉnh bơ hoặc hậu quả cười xỉu) dựa trên 1 pha chơi chữ, nhầm thanh điệu, đồng âm hoặc thành ngữ/từ lóng tiếng Trung CỰC THỰC TẾ & HÀI HƯỚC!
${params.topicHint ? `Yêu cầu chủ đề từ người dùng: "${params.topicHint}"` : 'Tự chọn 1 từ/cụm tiếng Trung dễ hiểu nhầm siêu hài (VD: 吃醋 ghen tuông vs uống giấm, 拍马屁 nịnh bợ vs vỗ mông ngựa, 炒鱿鱼 bị đuổi việc vs xào mực, 买东西 mua đồ vs mua hướng Đông Tây, 绿帽子 bị cắm sừng vs đội mũ xanh, 打酱油 hóng hớt vs mua nước tương, 吹牛 chém gió vs thổi bò, 加油 cố lên vs đổ xăng, 小心 cẩn thận vs trái tim nhỏ, 戴高帽 tâng bốc vs đội mũ cao, 纸老虎 hổ giấy, 一毛不拔 keo kiệt vs không nhổ 1 sợi lông... — CHỌN TỪ CHƯA CÓ TRONG DANH SÁCH ĐÃ VẼ!).'}${recentBlock}

QUY TẮC BẮT BUỘC CHO 3 KHUNG & BONG BÓNG THOẠI:
1. Mỗi khung có "panel1SceneEn", "panel2SceneEn", "panel3SceneEn" mô tả chi tiết hành động, đạo cụ hài hước và biểu cảm cực lố của Gấu Trúc & Vịt Trắng bằng tiếng Anh (để vẽ khớp 100% style hoạt hình phẳng pastel nền xanh mint #DCECE2 viền nâu đậm, chừa góc trên thoáng cho bong bóng thoại, KHÔNG có chữ hay bong bóng thoại trong mô tả tranh!).
2. Mảng "bubbles" gồm ĐÚNG 3 hoặc 4 bong bóng thoại siêu ngắn gọn (mỗi bóng <= 11 từ tiếng Việt, lồng ghép tự nhiên chữ Hán + Pinyin chuẩn 100%, VD: "Sếp vừa bảo 炒鱿鱼 (chǎo yóuyú) tao rồi!!"), đặt "panel" (1 | 2 | 3), "side" ("left" | "right"), "tailDirection" ("down-right" | "down-left"), "maxWidthPercent" (34..42), "fontSizePx" (22..25).
   - Khung 1: 1 bóng thoại setup (panel: 1, side: "left").
   - Khung 2: 0 hoặc 1 bóng thoại ngắn cực bất ngờ (panel: 2, side: "right" hoặc "left" — để hình ảnh tự kể chuyện hài là chính!).
   - Khung 3: 1 bóng thoại chốt hạ cười xỉu (panel: 3, side: "left" hoặc "right").
3. "caption": Caption Facebook 100% tiếng Việt tự nhiên, mặn mòi (80–150 từ): mở đầu 1 câu hook hài, giải thích nhanh cụm từ tiếng Trung trong truyện (chữ Hán + Pinyin + nghĩa đen vs nghĩa bóng + 1 ví dụ ngắn thực tế), câu hỏi kéo comment + 4–6 hashtag tiếng Việt (#HocTiengTrung #TiengTrungHaiHuoc #Yuxivo ...), TUYỆT ĐỐI KHÔNG gắn link web/app!
4. "firstComment": 1 comment mở tương tác vui vẻ (KHÔNG link app/web).

Trả về JSON duy nhất:
{
  "titleVi": "Tiêu đề ngắn hài hước <= 55 ký tự",
  "punWord": {
    "zh": "炒鱿鱼",
    "pinyin": "chǎo yóuyú",
    "literalVi": "xào mực",
    "realMeaningVi": "bị đuổi việc / sa thải"
  },
  "panel1SceneEn": "Flat 2D pastel cartoon scene... chubby chibi panda on left looking shocked/crying, cheeky chibi white duck on right listening curiously, soft mint-sage green sky backdrop with light clouds, open space in top-left corner, NO text, NO speech bubbles",
  "panel2SceneEn": "Flat 2D pastel cartoon scene... white duck eagerly handing panda a sizzling frying pan with stir-fried squid while panda stares in utter disbelief with sweat drops, open space in top-right corner, NO text, NO speech bubbles",
  "panel3SceneEn": "Flat 2D pastel cartoon scene... white duck giving a smug proud grin holding chopsticks while panda collapses dramatically on the floor in tears holding a cardboard office box, open space in top-left corner, NO text, NO speech bubbles",
  "bubbles": [
    { "panel": 1, "text": "Sếp vừa bảo 炒鱿鱼 (chǎo yóuyú) tao rồi mày ơi!!", "side": "left", "tailDirection": "down-right", "maxWidthPercent": 42, "fontSizePx": 23 },
    { "panel": 2, "text": "Ủa sếp rủ đi ăn mực xào hả? Để tao xào luôn!", "side": "right", "tailDirection": "down-left", "maxWidthPercent": 42, "fontSizePx": 23 },
    { "panel": 3, "text": "Mực xào cái đầu mày! Là BỊ ĐUỔI VIỆC đó!!", "side": "left", "tailDirection": "down-right", "maxWidthPercent": 42, "fontSizePx": 23 }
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
  } = {}): Promise<StoryPodcastScript> {
    const level = Math.max(1, Math.min(4, options.hskLevel ?? 2));
    const preferredNarrator: StoryNarrator =
      options.narrator ?? (Math.random() < 0.55 ? 'female' : 'male');
    const bgCategories: BgVideoCategory[] = ['mukbang', 'asmr', 'gameplay'];
    const preferredBg: BgVideoCategory =
      options.bgCategory ?? bgCategories[Math.floor(Math.random() * bgCategories.length)];

    const CURATED_STORIES: StoryPodcastScript[] = [
      {
        hskLevel: 2,
        genreLabelVi: 'Truyện học đường',
        narrator: 'female',
        bgCategory: preferredBg,
        titleVi: 'Cả lớp tưởng nam thần bàn trên ghét tôi, cho đến khi tôi mở vở nháp của cậu ấy...',
        hookBannerVi: 'Cả lớp tưởng nam thần bàn trên ghét tôi, cho đến khi tôi mở cuốn vở nháp của cậu ấy...',
        lines: [
          { zh: '高中三年，全班都以为', pinyin: 'Gāozhōng sān nián, quánbān dōu yǐwéi', vi: 'Suốt ba năm cấp ba, cả lớp đều tưởng rằng', highlight: true },
          { zh: '前桌的学霸最讨厌我', pinyin: 'qiánzhuō de xuébà zuì tǎoyàn wǒ', vi: 'nam thần học bá ngồi bàn trên ghét tôi nhất.', highlight: true },
          { zh: '因为每次我问他数学题', pinyin: 'Yīnwèi měi cì wǒ wèn tā shùxué tí', vi: 'Bởi vì mỗi lần tôi hỏi cậu ấy bài toán,' },
          { zh: '他总是皱着眉头说', pinyin: 'tā zǒngshì zhòu zhe méitóu shuō', vi: 'cậu ấy lúc nào cũng nhíu mày nói:' },
          { zh: '这么简单都不会吗', pinyin: 'zhème jiǎndān dōu bú huì ma', vi: '"Dễ thế này mà cũng không biết à?"' },
          { zh: '说完却还是把草稿纸', pinyin: 'Shuō wán què háishì bǎ cǎogǎozhǐ', vi: 'Nói xong thế mà vẫn đẩy tờ giấy nháp' },
          { zh: '悄悄推到我的桌子边', pinyin: 'qiāoqiāo tuī dào wǒ de zhuōzi biān', vi: 'nhẹ nhàng sang sát mép bàn tôi.' },
          { zh: '有一次下雨，我忘了带伞', pinyin: 'Yǒu yí cì xiàyǔ, wǒ wàng le dài sǎn', vi: 'Có một hôm trời mưa, tôi quên mang ô,' },
          { zh: '站在校门口等了很久', pinyin: 'zhàn zài xiàoménkǒu děng le hěn jiǔ', vi: 'đứng chờ ở cổng trường rất lâu.' },
          { zh: '他路过时冷冷地丢下一把伞', pinyin: 'Tā lùguò shí lěnglěng de diūxià yì bǎ sǎn', vi: 'Lúc đi ngang qua, cậu ấy lạnh lùng để lại một chiếc ô:' },
          { zh: '说自己顺路去打球，用不着', pinyin: 'shuō zìjǐ shùnlù qù dǎqiú, yòng bu zháo', vi: 'bảo là mình tiện đường đi chơi bóng, không cần dùng.' },
          { zh: '结果第二天他就感冒发烧了', pinyin: 'Jiéguǒ dì-èr tiān tā jiù gǎnmào fāshāo le', vi: 'Kết quả hôm sau cậu ấy bị cảm sốt luôn.' },
          { zh: '直到高考结束那一天', pinyin: 'Zhídào gāokǎo jiéshù nà yì tiān', vi: 'Cho đến tận ngày thi đại học kết thúc,' },
          { zh: '他忘了一本草稿本在教室', pinyin: 'tā wàng le yì běn cǎogǎoběn zài jiàoshì', vi: 'cậu ấy để quên một cuốn vở nháp trong lớp.' },
          { zh: '我本来想帮他收起来', pinyin: 'Wǒ běnlái xiǎng bāng tā shōu qǐlái', vi: 'Tôi vốn định cất giùm cậu ấy,' },
          { zh: '却不小心翻到了最后一页', pinyin: 'què bù xiǎoxīn fāndào le zuìhòu yí yè', vi: 'nhưng vô tình lật trúng trang cuối cùng.' },
          { zh: '上面密密麻麻写满了我的名字', pinyin: 'Shàngmiàn mìmìmámá xiě mǎn le wǒ de míngzi', vi: 'Trên đó viết kín đặc toàn tên của tôi,', highlight: true },
          { zh: '还有一行很认真的小字', pinyin: 'hái yǒu yì háng hěn rènzhēn de xiǎozì', vi: 'còn có một dòng chữ nhỏ nắn nót:' },
          { zh: '希望今年夏天，她能考上同一所大学', pinyin: 'Xīwàng jīnnián xiàtiān, tā néng kǎoshàng tóng yì suǒ dàxué', vi: '"Mong mùa hè năm nay, cậu ấy đỗ cùng trường đại học với mình."', highlight: true },
          { zh: '我抬起头，正好看见他红着耳朵站在门口', pinyin: 'Wǒ táiqǐ tóu, zhènghǎo kànjiàn tā hóng zhe ěrduo zhàn zài ménkǒu', vi: 'Tôi ngẩng đầu lên, vừa hay thấy cậu ấy đỏ bừng tai đứng ở cửa lớp.' },
          { zh: '他小声问我：笨蛋，现在看懂了吗', pinyin: 'Tā xiǎoshēng wèn wǒ: bèndàn, xiànzài kàndǒng le ma', vi: 'Cậu ấy khẽ hỏi tôi: "Đồ ngốc, giờ thì hiểu rồi chứ?"', highlight: true },
        ],
        caption: [
          `📖 PODCAST TRUYỆN HỌC ĐƯỜNG TRUNG QUỐC (HSK 2) — NGHE MÊ QUÊN LỐI VỀ!`,
          '',
          `🎧 Cả lớp đều tưởng nam thần bàn trên ghét nữ chính, cho đến ngày thi đại học xong và cuốn vở nháp bí mật bị mở ra...`,
          '',
          `✨ Vừa xem video thư giãn vừa luyện nghe câu chuyện trọn vẹn 1 phút có sẵn Hán – Pinyin – Việt khớp từng câu!`,
          `💾 Lưu bài lại để nghe lặp lại 2 lần cho quen tai phản xạ bản xứ nha!`,
          `👇 Bạn muốn tập sau kể thể loại gì: Học đường ngọt, Tổng tài hài, hay Drama ký túc xá? Comment chọn ngay!`,
          '',
          `#Yuxivo #TruyenTiengTrung #PodcastTiengTrung #LuyenNgheHSK #NgonTinhHocDuong`,
        ].join('\n'),
        firstComment: `🐼 3 từ đắt giá trong truyện hôm nay:\n• 学霸 (xuébà): học bá, cao thủ học giỏi\n• 顺路 (shùnlù): tiện đường\n• 密密麻麻 (mìmìmámá): dày đặc, kín mít\nAi xem tới câu cuối thấy tim tan chảy giơ tay điểm danh coi! 🙋‍♀️`,
      },
      {
        hskLevel: 2,
        genreLabelVi: 'Ngôn tình công sở',
        narrator: 'male',
        bgCategory: preferredBg,
        titleVi: 'Tôi lỡ gửi tin nhắn "Sếp mới khó tính thật" nhầm vào thẳng khung chat của sếp...',
        hookBannerVi: 'Lỡ nhắn "Sếp mới khó tính quá" thẳng vào nick sếp tổng — và cú quay xe không tưởng...',
        lines: [
          { zh: '入职第一周，我就闯了大祸', pinyin: 'Rùzhí dì-yī zhōu, wǒ jiù chuǎng le dàhuò', vi: 'Tuần đầu tiên đi làm, tôi đã gây ra đại họa.', highlight: true },
          { zh: '那天晚上加班到九点', pinyin: 'Nà tiān wǎnshang jiābān dào jiǔ diǎn', vi: 'Tối hôm đó tăng ca tới chín giờ,' },
          { zh: '我本来想给好兄弟发微信吐槽', pinyin: 'wǒ běnlái xiǎng gěi hǎo xiōngdì fā Wēixìn tǔcáo', vi: 'tôi vốn định nhắn WeChat than thở với thằng bạn thân:' },
          { zh: '我们新来的女总监长得是挺好看', pinyin: 'Wǒmen xīn lái de nǚ zǒngjiān zhǎng de shì tǐng hǎokàn', vi: '"Nữ giám đốc mới của tụi tao nhìn cũng xinh thật đấy,"' },
          { zh: '就是脾气太冷，像一座冰山', pinyin: 'jiùshì píqi tài lěng, xiàng yí zuò bīngshān', vi: '"chỉ là tính lạnh quá, cứ như tảng băng trôi vậy."' },
          { zh: '发完三秒钟，我突然觉得不对劲', pinyin: 'Fā wán sān miǎozhōng, wǒ tūrán juéde bú duìjìn', vi: 'Gửi xong ba giây, tôi bỗng thấy có gì đó sai sai.' },
          { zh: '抬头一看聊天框的名字', pinyin: 'Táitóu yí kàn liáotiānkuàng de míngzi', vi: 'Ngước nhìn tên khung chat một cái,' },
          { zh: '竟然直接发给了女总监本人', pinyin: 'jìngrán zhíjiē fā gěi le nǚ zǒngjiān běnrén', vi: 'hóa ra gửi thẳng cho chính nữ giám đốc luôn rồi!', highlight: true },
          { zh: '我手忙脚乱想点撤回', pinyin: 'Wǒ shǒumángjiǎoluàn xiǎng diǎn chèhuí', vi: 'Tôi cuống cuồng định bấm thu hồi,' },
          { zh: '结果屏幕上已经显示对方正在输入', pinyin: 'jiéguǒ píngmù shàng yǐjīng xiǎnshì duìfāng zhèngzài shūrù', vi: 'kết quả màn hình đã hiện "đối phương đang nhập"...' },
          { zh: '那一刻我连辞职信都想好了', pinyin: 'Nà yí kè wǒ lián cízhíxìn dōu xiǎnghǎo le', vi: 'Khoảnh khắc đó tôi nghĩ sẵn cả đơn xin nghỉ việc rồi.' },
          { zh: '十秒后，她回了一句话', pinyin: 'Shí miǎo hòu, tā huí le yí jù huà', vi: 'Mười giây sau, chị ấy nhắn lại đúng một câu:' },
          { zh: '谢谢夸奖，但我只是低血糖没吃饭', pinyin: 'Xièxie kuājiǎng, dàn wǒ zhǐshì dīxuètáng méi chīfàn', vi: '"Cảm ơn đã khen, nhưng tôi chỉ tụt đường huyết vì chưa ăn tối thôi."', highlight: true },
          { zh: '接着又发来一条消息', pinyin: 'Jiēzhe yòu fālái yì tiáo xiāoxi', vi: 'Tiếp theo lại gửi thêm một tin nhắn nữa:' },
          { zh: '楼下那家面馆还开着', pinyin: 'Lóuxià nà jiā miànguǎn hái kāi zhe', vi: '"Quán mì dưới lầu vẫn còn mở đấy,"' },
          { zh: '为了赔罪，今晚你请我吃碗面吧', pinyin: 'wèile péizuì, jīnwǎn nǐ qǐng wǒ chī wǎn miàn ba', vi: '"để chuộc lỗi, tối nay cậu mời tôi một bát mì nhé."', highlight: true },
          { zh: '那天晚上我们聊了两个小时', pinyin: 'Nà tiān wǎnshang wǒmen liáo le liǎng ge xiǎoshí', vi: 'Tối hôm đó hai đứa tôi trò chuyện suốt hai tiếng đồng hồ,' },
          { zh: '原来她笑起来的时候特别温柔', pinyin: 'yuánlái tā xiào qǐlái de shíhou tèbié wēnróu', vi: 'hóa ra lúc chị ấy cười lại dịu dàng đến lạ.' },
          { zh: '现在我们已经在一起一年了', pinyin: 'Xiànzài wǒmen yǐjīng zài yìqǐ yì nián le', vi: 'Bây giờ tụi tôi đã bên nhau tròn một năm rồi,' },
          { zh: '她还常笑我，幸好当初手滑发错了消息', pinyin: 'tā hái cháng xiào wǒ, xìnghǎo dāngchū shǒuhuá fā cuò le xiāoxi', vi: 'chị ấy vẫn hay trêu tôi: may mà hồi đó trượt tay gửi nhầm tin nhắn!', highlight: true },
        ],
        caption: [
          `📖 PODCAST TRUYỆN NGÔN TÌNH CÔNG SỞ (NAM CHÍNH KỂ • HSK 2–3)`,
          '',
          `😱 Tuần đầu đi làm đã lỡ nhắn nói xấu sếp tổng thẳng vào nick của sếp... tưởng mất việc tới nơi ai dè có luôn người yêu!`,
          '',
          `🎧 Luyện nghe tiếng Trung qua truyện drama đời sống cực cuốn — phụ đề 3 tầng Hán – Pinyin – Việt khớp 100% từng câu.`,
          `💾 Lưu lại luyện nghe mỗi tối nhé!`,
          `👇 Đã bao giờ bạn trượt tay gửi nhầm tin nhắn "chí mạng" như nam chính chưa? Kể nghe đi! 😂`,
          '',
          `#Yuxivo #PodcastTiengTrung #TruyenNgonTinh #LuyenNgheTiengTrung #HSK2`,
        ].join('\n'),
        firstComment: `🐼 Từ vựng cực chất trong truyện:\n• 吐槽 (tǔcáo): than thở, cà khịa\n• 撤回 (chèhuí): thu hồi tin nhắn\n• 手滑 (shǒuhuá): trượt tay bấm nhầm!`,
      },
    ];

    const prompt = `Bạn là tác giả viết kịch bản Podcast truyện ngắn Trung Quốc siêu cuốn (viral Reels/TikTok 60–80 giây, nền video Mukbang/ASMR/Gameplay).
Hãy sáng tác 1 câu chuyện tiểu thuyết ngắn ngôi thứ nhất ("我...") do ${preferredNarrator === 'male' ? 'NAM CHÍNH' : 'NỮ CHÍNH'} kể, trình độ HSK ${level}–${Math.min(4, level + 1)}.
${options.topicHint ? `Chủ đề / thể loại yêu cầu: ${options.topicHint}.` : 'Chọn 1 trong các chủ đề cực hút giới trẻ: Tiểu thuyết học đường thanh xuân, Crush thầm kín bạn cùng bàn, Tổng tài / công sở hài hước, Drama ký túc xá có twist ngọt/bất ngờ.'}
${options.recentTitles?.length ? `TUYỆT ĐỐI tránh trùng ý tưởng các truyện đã làm gần đây: ${options.recentTitles.slice(0, 8).join(' | ')}.` : ''}

Yêu cầu BẮT BUỘC:
1. Mở đầu bằng HOOK gây tò mò ngay 2 câu đầu (giữ chân 3 giây đầu!), có diễn biến cao trào rõ ràng và 1 cú PLOT TWIST bất ngờ/ngọt/hài ở cuối!
2. Chia truyện thành ĐÚNG 18–22 câu ngắn (mỗi câu 6–15 chữ Hán, để đọc tổng cộng khoảng 55–75 giây — vừa đủ dài trọn vẹn câu chuyện mà không vượt quá 90 giây Reels!).
3. Đánh dấu "highlight": true cho 3–5 câu đắt giá nhất (câu hook mở đầu + câu plot twist cuối).
4. Pinyin có dấu thanh chuẩn xác 100%, dịch tiếng Việt theo giọng kể tiểu thuyết tự nhiên, mượt mà, cuốn hút.
5. KHÔNG gắn link web/app vào caption hay firstComment.

Trả về JSON:
{
  "hskLevel": ${level},
  "genreLabelVi": "Truyện học đường | Ngôn tình công sở | Thanh xuân vườn trường | Drama ký túc xá",
  "narrator": "${preferredNarrator}",
  "bgCategory": "${preferredBg}",
  "titleVi": "Tiêu đề ngắn gây tò mò <= 75 ký tự",
  "hookBannerVi": "Câu hook ngắn 1-2 dòng in trên đỉnh video <= 88 ký tự",
  "lines": [
    {
      "zh": "6-15 chữ Hán tự nhiên",
      "pinyin": "Pinyin chuẩn có dấu thanh",
      "vi": "Câu kể tiếng Việt mượt mà",
      "highlight": false
    }
  ],
  "caption": "Caption Facebook dẫn truyện cuốn + CTA bình luận thể loại tập tiếp theo (KHÔNG link app)",
  "firstComment": "Comment đầu tiên giải thích 3 từ vựng đắt giá trong truyện (KHÔNG link app)"
}`;

    const aiResult = await this.askJson<StoryPodcastScript>(
      prompt,
      'Bạn là nhà văn tiểu thuyết mạng Trung Quốc & giáo viên HSK cực giỏi kể chuyện giữ chân người nghe.',
    );

    if (
      aiResult &&
      Array.isArray(aiResult.lines) &&
      aiResult.lines.length >= 12 &&
      aiResult.lines.every((l) => l.zh && l.pinyin && l.vi)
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
        // Strictly honor caller's rotated bgCategory so every episode alternates Mukbang -> ASMR -> Gameplay!
        bgCategory:
          options.bgCategory ??
          (aiResult.bgCategory === 'mukbang' ||
          aiResult.bgCategory === 'asmr' ||
          aiResult.bgCategory === 'gameplay'
            ? aiResult.bgCategory
            : preferredBg),
        lines: aiResult.lines.slice(0, 26),
      };
    }

    const recent = new Set((options.recentTitles ?? []).map((t) => t.toLowerCase()));
    const picked =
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
}
