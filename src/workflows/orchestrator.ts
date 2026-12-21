import fs from 'node:fs';
import path from 'node:path';
import type { BotConfig } from '../config/env.js';
import { ensureRuntimeDirs } from '../config/env.js';
import { AiContentGenerator } from '../content/ai-generator.js';
import { HskRepository } from '../content/hsk-repository.js';
import {
  generateThreePanelComicArtViaAntigravity,
  isAntigravityDirectEnabled,
} from '../core/antigravity-llm.js';
import { sanitizeSlug } from '../core/security.js';
import { StateStore } from '../core/state-store.js';
import type { PostDraft, WeeklyCalendarItem } from '../core/types.js';
import { FacebookGraphClient, type PublishResult } from '../facebook/graph-client.js';
import { TikTokClient } from '../tiktok/tiktok-client.js';
import { CardRenderer } from '../media/card-renderer.js';
import { composeThreePanelComicStrip } from '../media/comic-strip-renderer.js';
import { InteractiveReelStudio } from '../media/interactive-reel-studio.js';
import { ListeningReelStudio } from '../media/listening-reel-studio.js';
import { MangaArtist } from '../media/manga-artist.js';
import { ReelsStudio } from '../media/reels-studio.js';
import {
  StoryPodcastReelStudio,
  type StoryNarrator,
} from '../media/story-podcast-reel-studio.js';
import { ViralCardStudio } from '../media/viral-card-studio.js';
import type { BgVideoCategory } from '../media/background-video-source.js';
import {
  detectStaticSlideshowVideo,
  downloadChineseVideo,
  isLikelyStaticMusicVideo,
  isVocalSingingTitle,
  listSourceChannelVideos,
  probeVideo,
  searchBilibiliPopularChineseVideos,
  searchViralChineseVideos,
} from '../media/video-downloader.js';
import { VideoTranscriber } from '../media/video-transcriber.js';
import { buildVietnameseVoiceoverTrack } from '../media/video-dubbing.js';
import { VocabMemeReelStudio, type VocabMemeReelScript, type VocabMemeWordItem } from '../media/vocab-meme-reel-studio.js';
import type { ResolvedMemeAsset, TopicImageCandidate } from '../media/meme-source.js';

function contextualMemeQuery(zh: string, meaning: string): string {
  const curatedScenes: Record<string, string> = {
    一半: 'cutting pizza in half',
    一边: 'person working while drinking coffee',
    一点儿: 'small portion of food',
    一下: 'stopwatch one second',
    一共: 'restaurant receipt bill total',
    一会儿: 'clock waiting short time',
    一块儿: 'friends hanging out together',
    一起: 'group of friends walking together',
    学生: 'school student studying in classroom',
    学校: 'school building campus',
    上班: 'office worker commuting to work',
    手机: 'smartphone in hand',
    电影: 'cinema movie theater popcorn',
    咖啡: 'cup of hot coffee on table',
    朋友: 'happy friends laughing together',
    老师: 'teacher teaching in classroom',
    工作: 'person working at office desk',
    睡觉: 'person sleeping peacefully in bed',
    买东西: 'shopping bags at mall',
    下雨: 'rainy street with umbrella',
  };
  if (curatedScenes[zh]) return curatedScenes[zh];
  const cleanMeaning = meaning
    .replace(/\([^)]*\)/g, ' ')
    .split(/[;；,\/]/)[0]
    .replace(/^to\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleanMeaning || meaning.trim();
}

export class FanpageOrchestrator {
  readonly store: StateStore;
  readonly hsk: HskRepository;
  readonly ai: AiContentGenerator;
  readonly mangaArtist: MangaArtist;
  readonly renderer: CardRenderer;
  readonly transcriber: VideoTranscriber;
  readonly reels: ReelsStudio;
  readonly vocabMemeReels: VocabMemeReelStudio;
  readonly listeningReels: ListeningReelStudio;
  readonly storyReels: StoryPodcastReelStudio;
  readonly viralCards: ViralCardStudio;
  readonly interactiveReels: InteractiveReelStudio;
  readonly facebook: FacebookGraphClient;
  readonly tiktok: TikTokClient;
  private readonly publishingLocks = new Set<string>();

  constructor(readonly config: BotConfig) {
    ensureRuntimeDirs(config);
    this.store = new StateStore(config.paths.stateFile);
    this.hsk = new HskRepository(config.paths.contentDir);
    this.ai = new AiContentGenerator(config);
    this.mangaArtist = new MangaArtist(config);
    this.renderer = new CardRenderer(config);
    this.transcriber = new VideoTranscriber(config);
    this.reels = new ReelsStudio(config);
    this.vocabMemeReels = new VocabMemeReelStudio(config);
    this.listeningReels = new ListeningReelStudio(config);
    this.storyReels = new StoryPodcastReelStudio(config);
    this.viralCards = new ViralCardStudio(config);
    this.interactiveReels = new InteractiveReelStudio(config);
    this.facebook = new FacebookGraphClient(config);
    this.tiktok = new TikTokClient(config);
  }

  async close(): Promise<void> {
    await this.renderer.close();
    await this.vocabMemeReels.close();
    await this.listeningReels.close();
    await this.storyReels.close();
    await this.viralCards.close();
    await this.interactiveReels.close();
    await this.store.flush();
  }

  /**
   * Pipeline 1: 3-Panel Stacked Chinese Pun/Wordplay Comic Strip (1080x1440) strictly matching
   * `assets/comic-style-ref.jpg` (flat 2D pastel cartoon Panda & White Duck, crisp oval speech bubbles,
   * zero Pollinations / zero corporate hoodie / zero app-icon fallback!).
   * (Offline Vitest unit tests fall back cleanly to deterministic local rendering when `isAntigravityDirectEnabled` is false.)
   */
  async createMangaDraft(options: {
    hskLevel?: number;
    topicHint?: string;
    keyword?: string;
    agentTrace?: string[];
  } = {}): Promise<PostDraft> {
    if (isAntigravityDirectEnabled(this.config)) {
      const recentTitles = this.store
        .listDrafts()
        .filter((d) => d.format === 'manga')
        .slice(0, 15)
        .map((d) => d.title);

      const topicCombined = [options.topicHint, options.keyword].filter(Boolean).join(' — ');
      const script = await this.ai.generateThreePanelComic({
        topicHint: topicCombined || undefined,
        recentTitles,
      });

      const slug = sanitizeSlug(`comic3p-${script.titleVi}`);
      const comicDir = path.join(this.config.paths.outputDir, `${slug}-${Date.now()}`);
      const rawArtPath = path.join(comicDir, 'raw-3panel.png');
      const finalComicPath = path.join(comicDir, `${slug}.png`);
      const styleRefPath = path.join(this.config.paths.appRoot, 'assets', 'comic-style-ref.jpg');

      await generateThreePanelComicArtViaAntigravity({
        config: this.config,
        styleRefPath,
        panel1SceneEn: script.panel1SceneEn,
        panel2SceneEn: script.panel2SceneEn,
        panel3SceneEn: script.panel3SceneEn,
        outPath: rawArtPath,
      });

      await composeThreePanelComicStrip(this.config, {
        rawArtworkPath: rawArtPath,
        outputPath: finalComicPath,
        bubbles: script.bubbles,
        knowledgeFooter: script.punWord,
        showBrandStamp: false,
      });

      const review = await this.ai.reviewDraftQuality({
        format: 'manga',
        title: script.titleVi,
        caption: script.caption,
        extraContext: `Truyện 3 khung chơi chữ "${script.punWord.zh} (${script.punWord.pinyin})" = ${script.punWord.realMeaningVi} (nghĩa đen: ${script.punWord.literalVi})`,
      });

      return this.store.createDraft({
        format: 'manga',
        mediaType: 'photo',
        title: script.titleVi,
        caption: review.improvedCaption || script.caption,
        firstComment: script.firstComment,
        mediaPaths: [finalComicPath],
        status: 'pending_approval',
        sourceKey: `comic3p-${sanitizeSlug(script.punWord.pinyin || script.titleVi)}`,
        aiQualityScore: review.score,
        aiReviewNotes: `Truyện 3 khung chuẩn style pastel (${script.punWord.zh} • ${script.punWord.pinyin})`,
        agentTrace: options.agentTrace,
        metadata: {
          style: '3-panel-pastel-ref',
          punWord: script.punWord,
        },
      });
    }

    const usedVocab = this.store.getUsedVocabKeys();
    let targetVocab = options.keyword
      ? this.hsk.searchVocab(options.keyword, 3)
      : [];

    if (targetVocab.length === 0) {
      targetVocab = this.hsk.pickFreshVocab({
        hskLevel: options.hskLevel ?? (Math.random() < 0.6 ? 1 : 2),
        count: 2,
        excludeKeys: usedVocab,
        preferWithRealExamples: true,
      });
    }

    const episodeNumber = await this.store.nextMangaEpisodeNumber();
    const episode = await this.ai.generateMangaEpisode({
      episodeNumber,
      targetVocab,
      topicHint: options.topicHint,
    });

    const slug = sanitizeSlug(`manga-ep${episodeNumber}-${episode.titleVi}`);
    const episodeDir = path.join(this.config.paths.outputDir, `${slug}-${Date.now()}`);
    const artResults = await this.mangaArtist.illustrateEpisode(episode, episodeDir);

    const pagePath = path.join(episodeDir, `yuxivo-manga-ep${episodeNumber}.png`);
    await this.renderer.renderMangaPage(episode, pagePath);

    const review = await this.ai.reviewDraftQuality({
      format: 'manga',
      title: episode.titleVi,
      caption: episode.caption,
      extraContext: `4 khung thoại Manga Yuxivo: ${episode.panels
        .map((p) => `[${p.index}] ${p.dialogueZh} (${p.dialoguePinyin}) = ${p.dialogueVi}`)
        .join(' | ')}`,
    });

    const finalCaption = review.improvedCaption || episode.caption;
    await this.store.markVocabUsed(targetVocab.map((v) => v.key));

    const aiImageCount = artResults.filter((r) => r.usedAiImage).length;
    return this.store.createDraft({
      format: 'manga',
      mediaType: 'photo',
      title: `Tập #${String(episodeNumber).padStart(2, '0')}: ${episode.titleVi}`,
      caption: finalCaption,
      firstComment: episode.firstComment,
      mediaPaths: [pagePath],
      status: 'pending_approval',
      sourceKey: `manga-ep-${episodeNumber}`,
      aiQualityScore: review.score,
      aiReviewNotes:
        review.issues.length > 0
          ? review.issues.join('; ')
          : `AI Art: ${aiImageCount}/4 khung • ${review.strengths[0] || 'Đạt chuẩn Yuxivo'}`,
      agentTrace: options.agentTrace,
      metadata: {
        episodeNumber,
        themeTag: episode.themeTag,
        targetWords: episode.targetWords,
        aiImageCount,
        artProviders: artResults.map((r) => r.providerNote),
      },
    });
  }

  /**
   * Pipeline 2: Daily HSK Vocabulary Flashcard (1080x1350).
   */
  async createVocabDraft(options: {
    hskLevel?: number;
    keyword?: string;
    agentTrace?: string[];
  } = {}): Promise<PostDraft> {
    const usedVocab = this.store.getUsedVocabKeys();
    const candidates = options.keyword
      ? this.hsk.searchVocab(options.keyword, 1)
      : this.hsk.pickFreshVocab({
          hskLevel: options.hskLevel,
          count: 1,
          excludeKeys: usedVocab,
          preferWithRealExamples: true,
        });
    const word = candidates[0] ?? this.hsk.pickFreshVocab({ count: 1 })[0];

    const copy = await this.ai.generateVocabPost(word);
    const outPath = path.join(
      this.config.paths.outputDir,
      `vocab-hsk${word.hskLevel}-${sanitizeSlug(word.pinyin)}-${Date.now()}.png`,
    );
    await this.renderer.renderVocabCard(word, copy, outPath);

    const review = await this.ai.reviewDraftQuality({
      format: 'vocab',
      title: copy.title,
      caption: copy.caption,
      extraContext: `${word.simplified} (${word.pinyin}) = ${word.meaningVi}`,
    });

    await this.store.markVocabUsed([word.key]);
    return this.store.createDraft({
      format: 'vocab',
      mediaType: 'photo',
      title: copy.title,
      caption: review.improvedCaption || copy.caption,
      firstComment: copy.firstComment,
      mediaPaths: [outPath],
      status: 'pending_approval',
      sourceKey: word.key,
      aiQualityScore: review.score,
      aiReviewNotes: review.strengths[0] || 'Đạt chuẩn HSK',
      agentTrace: options.agentTrace,
      metadata: { hskLevel: word.hskLevel, word: word.simplified, pinyin: word.pinyin },
    });
  }

  /**
   * Pipeline 3: Grammar Pattern Infographic (1080x1350).
   */
  async createGrammarDraft(options: { agentTrace?: string[] } = {}): Promise<PostDraft> {
    const grammar = this.hsk.pickFreshGrammar(this.store.getUsedGrammarSlugs());
    const copy = await this.ai.generateGrammarPost(grammar);
    const outPath = path.join(
      this.config.paths.outputDir,
      `grammar-${sanitizeSlug(grammar.slug)}-${Date.now()}.png`,
    );
    await this.renderer.renderGrammarCard(grammar, copy.commonMistakeVi, outPath);

    const review = await this.ai.reviewDraftQuality({
      format: 'grammar',
      title: copy.title,
      caption: copy.caption,
      extraContext: `${grammar.pattern} — ${grammar.titleVi}`,
    });

    await this.store.markGrammarUsed(grammar.slug);
    return this.store.createDraft({
      format: 'grammar',
      mediaType: 'photo',
      title: copy.title,
      caption: review.improvedCaption || copy.caption,
      firstComment: copy.firstComment,
      mediaPaths: [outPath],
      status: 'pending_approval',
      sourceKey: grammar.slug,
      aiQualityScore: review.score,
      aiReviewNotes: review.strengths[0] || 'Ngữ pháp rõ ràng',
      agentTrace: options.agentTrace,
      metadata: { grammarSlug: grammar.slug, pattern: grammar.pattern },
    });
  }

  /**
   * Pipeline 4: Interactive Mini Quiz Card (1080x1350).
   */
  async createQuizDraft(options: {
    hskLevel?: number;
    agentTrace?: string[];
  } = {}): Promise<PostDraft> {
    const words = this.hsk.pickFreshVocab({
      hskLevel: options.hskLevel ?? 1,
      count: 4,
      excludeKeys: this.store.getUsedVocabKeys(),
    });
    const generated = await this.ai.generateMiniQuiz(words);
    const outPath = path.join(
      this.config.paths.outputDir,
      `quiz-hsk${generated.quiz.hskLevel}-${Date.now()}.png`,
    );
    await this.renderer.renderQuizCard(generated.quiz, outPath);

    const review = await this.ai.reviewDraftQuality({
      format: 'quiz',
      title: generated.title,
      caption: generated.caption,
      extraContext: `Đáp án đúng: ${generated.quiz.correctLabel} (${generated.quiz.explanationVi})`,
    });

    await this.store.markVocabUsed([words[0].key]);
    return this.store.createDraft({
      format: 'quiz',
      mediaType: 'photo',
      title: generated.title,
      caption: review.improvedCaption || generated.caption,
      firstComment: generated.firstComment,
      mediaPaths: [outPath],
      status: 'pending_approval',
      sourceKey: `quiz:${words[0].key}`,
      aiQualityScore: review.score,
      aiReviewNotes: `Đáp án đúng: ${generated.quiz.correctLabel}`,
      agentTrace: options.agentTrace,
      metadata: { correctLabel: generated.quiz.correctLabel, hskLevel: generated.quiz.hskLevel },
    });
  }

  /**
   * Pipeline 5: Vocab Motion Reel (9:16 vertical MP4 generated from HSK vocab slides).
   */
  async createVocabReelDraft(options: {
    hskLevel?: number;
    wordCount?: number;
    agentTrace?: string[];
  } = {}): Promise<PostDraft> {
    const level = options.hskLevel ?? 1;
    const count = Math.max(2, Math.min(5, options.wordCount ?? 3));
    const words = this.hsk.pickFreshVocab({
      hskLevel: level,
      count,
      excludeKeys: this.store.getUsedVocabKeys(),
      preferWithRealExamples: true,
    });

    const jobDir = path.join(this.config.paths.tmpDir, `vocab_reel_${Date.now()}`);
    fs.mkdirSync(jobDir, { recursive: true });

    const hookTitleVi = `${count} từ HSK ${level} dùng mỗi ngày 🐼`;
    const slidePaths: string[] = [];
    for (let i = 0; i < words.length; i++) {
      const slidePath = path.join(jobDir, `slide-${i + 1}.png`);
      await this.renderer.renderVocabReelSlide({
        word: words[i],
        index: i + 1,
        total: words.length,
        hookTitleVi,
        outPath: slidePath,
      });
      slidePaths.push(slidePath);
    }

    const reelOutPath = path.join(
      this.config.paths.outputDir,
      `vocab-reel-hsk${level}-${Date.now()}.mp4`,
    );
    const built = await this.reels.buildVocabMotionReel({
      slidePaths,
      outputVideoPath: reelOutPath,
      secondsPerSlide: 4.5,
    });

    const summaryLines = words
      .map((w, idx) => `${idx + 1}. ${w.simplified} (${w.pinyin}) — ${w.meaningVi}`)
      .join('\n');
    const caption = [
      `🎬 ${hookTitleVi.toUpperCase()}`,
      '',
      `Lưu ngay ${count} từ vựng siêu thực tế cùng gấu trúc ${this.config.brand.name}:`,
      summaryLines,
      '',
      '💬 Bạn nhớ hết mấy từ trong clip này? Comment số điểm (1–' + count + ') nhé! 👇',
      '',
      `#Yuxivo #ReelsTiengTrung #HSK${level} #TuVungTiengTrung #HocTiengTrungMoiNgay`,
    ].join('\n');

    await this.store.markVocabUsed(words.map((w) => w.key));
    fs.rmSync(jobDir, { recursive: true, force: true });

    return this.store.createDraft({
      format: 'vocab-reel',
      mediaType: 'reel',
      title: hookTitleVi,
      caption,
      firstComment:
        this.config.brand.includeAppLink && this.config.brand.ctaUrl
          ? `🐼 Ôn bộ từ vựng HSK 1–6 có phát âm chuẩn & AI luyện nói miễn phí tại ${this.config.brand.ctaUrl}!`
          : `🐼 Bạn nhớ được mấy từ trong clip này rồi? Comment bên dưới để tụi mình chấm điểm nha!`,
      mediaPaths: [built.outputVideoPath],
      status: 'pending_approval',
      aiQualityScore: 8.8,
      aiReviewNotes: `Reels 9:16 (${built.durationSec}s, ${count} slide HSK ${level})`,
      agentTrace: options.agentTrace,
      metadata: { durationSec: built.durationSec, hskLevel: level },
    });
  }

  /**
   * Pipeline 5B: Viral Root-Char Expansion + Funny Meme/GIF + Dual Female/Male Voice Reel (14-17s).
   */
  async createVocabMemeReelDraft(options: {
    rootChar?: string;
    hskLevel?: number;
    agentTrace?: string[];
  } = {}): Promise<PostDraft> {
    const previousReels = this.store.listDrafts().filter((d) => d.format === 'vocab-meme-reel');
    const usedRoots = new Set(previousReels.map((d) => String(d.metadata?.rootChar ?? '')).filter(Boolean));
    const usedWords = new Set<string>();
    const usedMemePaths = new Set<string>();
    const usedMemeSourceUrls = new Set<string>();
    for (const draft of previousReels) {
      const stored = draft.metadata?.vocabularyItems;
      if (Array.isArray(stored)) for (const word of stored) if (typeof word === 'string') usedWords.add(word);
      const sources = draft.metadata?.memeSources;
      if (Array.isArray(sources)) {
        for (const source of sources) {
          if (typeof source === 'string') {
            const word = source.split(':')[0];
            if (word) usedWords.add(word);
          }
        }
      }
      const memeDetails = draft.metadata?.memeDetails;
      if (Array.isArray(memeDetails)) {
        for (const detail of memeDetails) {
          if (!detail || typeof detail !== 'object') continue;
          const record = detail as Record<string, unknown>;
          if (typeof record.filePath === 'string') usedMemePaths.add(path.resolve(record.filePath));
          if (typeof record.sourceUrl === 'string') usedMemeSourceUrls.add(record.sourceUrl);
        }
      }
      // Older reels predate vocabularyItems metadata; recover their Hanzi from saved copy.
      for (const text of [draft.title, draft.caption, draft.firstComment ?? '']) {
        const runs = text.match(/[\u3400-\u9fff]{2,}/gu) ?? [];
        for (const run of runs) {
          usedWords.add(run);
          for (let size = 2; size <= 3; size++) {
            for (let index = 0; index + size <= run.length; index++) {
              usedWords.add(run.slice(index, index + size));
            }
          }
        }
      }
    }

    // Curated fallback for a new topic whose eight source queries are all backed by
    // context-matched GIPHY assets in the local cache. This pack avoids all prior words.
    const curatedItems: VocabMemeWordItem[] = [
      { zh: '伤心', pinyin: 'shāngxīn', meaningVi: 'buồn, đau lòng', memeQueryEn: 'sad crying cat thumbs up', fallbackEmoji: '😢' },
      { zh: '放心', pinyin: 'fàngxīn', meaningVi: 'yên tâm', memeQueryEn: 'relieved exhale finally safe reaction meme', fallbackEmoji: '😌' },
      { zh: '心情', pinyin: 'xīnqíng', meaningVi: 'tâm trạng', memeQueryEn: 'mood swing emotional rollercoaster reaction meme', fallbackEmoji: '🎢' },
      { zh: '生气', pinyin: 'shēngqì', meaningVi: 'giận, tức giận', memeQueryEn: 'jealous cat angry glare', fallbackEmoji: '😾' },
      { zh: '困', pinyin: 'kùn', meaningVi: 'buồn ngủ', memeQueryEn: 'sleepy office meeting meme', fallbackEmoji: '😴' },
      { zh: '激动', pinyin: 'jīdòng', meaningVi: 'phấn khích', memeQueryEn: 'excited anime ready go', fallbackEmoji: '🤩' },
      { zh: '得意', pinyin: 'déyì', meaningVi: 'đắc ý', memeQueryEn: 'anime smug laughing meme', fallbackEmoji: '😏' },
      { zh: '高兴', pinyin: 'gāoxìng', meaningVi: 'vui vẻ', memeQueryEn: 'happy cartoon dancing fun', fallbackEmoji: '😄' },
    ];
    const dailyRoutineItems: VocabMemeWordItem[] = [
      { zh: '上班', pinyin: 'shàngbān', meaningVi: 'đi làm', memeQueryEn: 'sleepy office meeting meme', fallbackEmoji: '💼' },
      { zh: '休息', pinyin: 'xiūxi', meaningVi: 'nghỉ ngơi', memeQueryEn: 'cat relaxing cozy peaceful', fallbackEmoji: '😌' },
      { zh: '电影', pinyin: 'diànyǐng', meaningVi: 'phim, điện ảnh', memeQueryEn: 'cat eating popcorn watching drama', fallbackEmoji: '🎬' },
      { zh: '音乐', pinyin: 'yīnyuè', meaningVi: 'âm nhạc', memeQueryEn: 'cat headphones vibing music', fallbackEmoji: '🎧' },
      { zh: '零食', pinyin: 'língshí', meaningVi: 'đồ ăn vặt', memeQueryEn: 'cute panda eating snacks', fallbackEmoji: '🍿' },
      { zh: '聊天', pinyin: 'liáotiān', meaningVi: 'trò chuyện', memeQueryEn: 'caring friend checking on you wholesome funny meme', fallbackEmoji: '💬' },
      { zh: '钱包', pinyin: 'qiánbāo', meaningVi: 'ví tiền', memeQueryEn: 'empty wallet broke meme', fallbackEmoji: '👛' },
      { zh: '大笑', pinyin: 'dàxiào', meaningVi: 'cười lớn', memeQueryEn: 'panda laughing funny', fallbackEmoji: '😂' },
    ];
    const foodItems: VocabMemeWordItem[] = [
      { zh: '饺子', pinyin: 'jiǎozi', meaningVi: 'sủi cảo', memeQueryEn: 'dumplings eating animated meme', fallbackEmoji: '🥟' },
      { zh: '辣', pinyin: 'là', meaningVi: 'cay', memeQueryEn: 'spicy wings reaction challenge', fallbackEmoji: '🌶️' },
      { zh: '面条', pinyin: 'miàntiáo', meaningVi: 'mì', memeQueryEn: 'noodle eating reaction meme', fallbackEmoji: '🍜' },
      { zh: '饿', pinyin: 'è', meaningVi: 'đói', memeQueryEn: 'im so hungry eat table meme', fallbackEmoji: '😩' },
      { zh: '饱', pinyin: 'bǎo', meaningVi: 'no bụng', memeQueryEn: 'so full stuffed cartoon bear', fallbackEmoji: '😮‍💨' },
      { zh: '菜单', pinyin: 'càidān', meaningVi: 'thực đơn', memeQueryEn: 'confused restaurant menu reaction', fallbackEmoji: '📖' },
      { zh: '蛋糕', pinyin: 'dàngāo', meaningVi: 'bánh kem', memeQueryEn: 'yotsuba eating cake reaction', fallbackEmoji: '🍰' },
      { zh: '甜', pinyin: 'tián', meaningVi: 'ngọt', memeQueryEn: 'bobby hill sugar temptation meme', fallbackEmoji: '🍬' },
    ];
    const weatherItems: VocabMemeWordItem[] = [
      { zh: '天气', pinyin: 'tiānqì', meaningVi: 'thời tiết', memeQueryEn: 'weather forecast wrong reaction meme', fallbackEmoji: '🌦️' },
      { zh: '下雨', pinyin: 'xiàyǔ', meaningVi: 'trời mưa', memeQueryEn: 'caught in rain soaking wet reaction meme', fallbackEmoji: '🌧️' },
      { zh: '雨伞', pinyin: 'yǔsǎn', meaningVi: 'ô, dù', memeQueryEn: 'forgot umbrella in rain funny meme', fallbackEmoji: '☂️' },
      { zh: '晴天', pinyin: 'qíngtiān', meaningVi: 'trời nắng', memeQueryEn: 'sunny day celebration reaction meme', fallbackEmoji: '☀️' },
      { zh: '冷', pinyin: 'lěng', meaningVi: 'lạnh', memeQueryEn: 'freezing cold shivering reaction meme', fallbackEmoji: '🥶' },
      { zh: '热', pinyin: 'rè', meaningVi: 'nóng', memeQueryEn: 'overheated melting in hot weather meme', fallbackEmoji: '🥵' },
      { zh: '风', pinyin: 'fēng', meaningVi: 'gió', memeQueryEn: 'strong wind blowing person reaction meme', fallbackEmoji: '🌬️' },
      { zh: '太阳', pinyin: 'tàiyáng', meaningVi: 'mặt trời', memeQueryEn: 'too hot bright sun reaction meme', fallbackEmoji: '🌞' },
    ];
    const liveVisionQcEnabled =
      isAntigravityDirectEnabled(this.config) && process.env.FANPAGE_OFFLINE_MEMES !== 'true';
    const recentVocabTitles = this.store
      .listDrafts()
      .filter((d) => d.format === 'vocab-meme-reel')
      .slice(0, 20)
      .map((d) => d.title);

    let script: VocabMemeReelScript | null = null;
    if (liveVisionQcEnabled) {
      const aiScript = await this.ai.generateVisualVocabReelScript({
        rootChar: options.rootChar,
        hskLevel: options.hskLevel,
        excludeRoots: [...usedRoots],
        excludeWords: [...usedWords],
        recentTitles: recentVocabTitles,
      });
      if (
        aiScript &&
        aiScript.items.length === 8 &&
        aiScript.items.every((item) => !usedWords.has(item.zh))
      ) {
        script = aiScript;
      }
    }

    if (script) {
      // Concrete AI visual script selected above; skip static HSK root fallback.
    } else if (!usedRoots.has('情绪') && curatedItems.every((item) => !usedWords.has(item.zh))) {
      const curatedLevel = 3;
      script = {
        rootChar: '情绪',
        rootPinyin: 'qíngxù',
        rootMeaningVi: 'tâm trạng, cảm xúc',
        hskLevel: curatedLevel,
        hskLabelVi: 'Từ vựng cảm xúc',
        titleVi: '8 từ tiếng Trung diễn tả cảm xúc',
        headerLabelVi: 'Biểu đạt cảm xúc bằng tiếng Trung',
        paletteId: 'tangerine',
        items: curatedItems,
        caption: [
          'KHI TÂM TRẠNG LÊN XUỐNG, NÓI SAO BẰNG TIẾNG TRUNG?',
          '',
          ...curatedItems.map((item) => `${item.zh} (${item.pinyin}) — ${item.meaningVi}`),
          '',
          'Chọn một từ đúng với tâm trạng hôm nay của bạn rồi thử đặt câu nhé!',
          '',
          '#Yuxivo #HocTiengTrung #TuVungTiengTrung #CamXuc #HSK',
        ].join('\n'),
        firstComment: 'Bạn đang thấy 高兴 (vui vẻ), 困 (buồn ngủ) hay 心情 (tâm trạng) thế nào? Kể bằng một câu tiếng Trung nha!',
      };
    } else if (!usedRoots.has('日常生活') && dailyRoutineItems.every((item) => !usedWords.has(item.zh))) {
      script = {
        rootChar: '日常生活',
        rootPinyin: 'rìcháng shēnghuó',
        rootMeaningVi: 'sinh hoạt hằng ngày',
        hskLevel: 2,
        hskLabelVi: 'Từ vựng đời sống',
        titleVi: '8 từ tiếng Trung về nhịp sống hằng ngày',
        headerLabelVi: 'Từ vựng sinh hoạt hằng ngày',
        paletteId: 'tangerine',
        items: dailyRoutineItems,
        caption: [
          'ĐI LÀM, NGHỈ NGƠI, GIẢI TRÍ — NÓI SAO BẰNG TIẾNG TRUNG?',
          '',
          ...dailyRoutineItems.map((item) => `${item.zh} (${item.pinyin}) — ${item.meaningVi}`),
          '',
          'Trong 8 từ này, hôm nay bạn dùng từ nào nhiều nhất?',
          '',
          '#Yuxivo #HocTiengTrung #TuVungTiengTrung #TiengTrungDoiSong',
        ].join('\n'),
        firstComment: 'Gợi ý: đặt thử một câu với 上班 (đi làm) hoặc 休息 (nghỉ ngơi) nhé!',
      };
    } else if (!usedRoots.has('饮食') && foodItems.every((item) => !usedWords.has(item.zh))) {
      script = {
        rootChar: '饮食',
        rootPinyin: 'yǐnshí',
        rootMeaningVi: 'ăn uống',
        hskLevel: 2,
        hskLabelVi: 'Từ vựng ăn uống',
        titleVi: '8 từ tiếng Trung khi đi ăn',
        headerLabelVi: 'Từ vựng ăn uống tiếng Trung',
        paletteId: 'tangerine',
        items: foodItems,
        caption: [
          'ĐI ĂN Ở TRUNG QUỐC, NHỚ 8 TỪ NÀY!',
          '',
          ...foodItems.map((item) => `${item.zh} (${item.pinyin}) — ${item.meaningVi}`),
          '',
          'Bạn thích món cay (辣) hay món ngọt (甜) hơn?',
          '',
          '#Yuxivo #HocTiengTrung #TuVungTiengTrung #TiengTrungAnUong',
        ].join('\n'),
        firstComment: 'Thử gọi món với câu “我要一份饺子” (Cho tôi một phần sủi cảo) nhé!',
      };
    } else if (!usedRoots.has('天气') && weatherItems.every((item) => !usedWords.has(item.zh))) {
      script = {
        rootChar: '天气',
        rootPinyin: 'tiānqì',
        rootMeaningVi: 'thời tiết',
        hskLevel: 1,
        hskLabelVi: 'Từ vựng thời tiết • HSK 1',
        titleVi: '8 từ tiếng Trung về thời tiết',
        headerLabelVi: 'Nhìn trời, nói tiếng Trung',
        paletteId: 'tangerine',
        items: weatherItems,
        caption: [
          'TRỜI NẮNG, MƯA, NÓNG HAY LẠNH — NÓI SAO BẰNG TIẾNG TRUNG?',
          '',
          ...weatherItems.map((item) => `${item.zh} (${item.pinyin}) — ${item.meaningVi}`),
          '',
          'Bạn thích ngày nắng hay ngày mưa hơn?',
          '',
          '#Yuxivo #HocTiengTrung #TuVungHSK #ThoiTiet',
        ].join('\n'),
        firstComment: 'Nhìn ra ngoài cửa sổ rồi thử nói một câu về thời tiết hôm nay nhé!',
      };
    } else {
    // Local HSK data is the offline source, but the render gate below rejects unverified memes.
    const vocab = this.hsk.loadVocabulary();
    const candidates = new Map<string, typeof vocab>();
    const nonLexicalRoots = new Set(['一', '不', '了', '的', '是', '在', '有', '我', '你', '他', '她', '它', '们', '这', '那', '吗', '呢', '和', '与']);
    for (const item of vocab) {
      if (!item.simplified || item.simplified.length < 2 || usedWords.has(item.simplified)) continue;
      const root = [...item.simplified][0];
      if (!root || usedRoots.has(root) || nonLexicalRoots.has(root)) continue;
      if (options.rootChar && root !== options.rootChar) continue;
      const group = candidates.get(root) ?? [];
      group.push(item);
      candidates.set(root, group);
    }
    const rankedRoots = [...candidates.entries()]
      .filter(([, words]) => words.length >= 6)
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0], 'zh'));
    const selected = rankedRoots[0];
    if (!selected) {
      throw new Error('Không còn đủ từ HSK mới cho video này; đã dừng để tránh đăng lặp.');
    }
    const [rootChar, rootWords] = selected;
    const selectedWords = new Map<string, (typeof rootWords)[number]>();
    for (const word of rootWords.sort((a, b) => a.hskLevel - b.hskLevel || a.simplified.localeCompare(b.simplified, 'zh'))) {
      if (!selectedWords.has(word.simplified)) selectedWords.set(word.simplified, word);
    }
    const items: VocabMemeWordItem[] = [...selectedWords.values()]
      .slice(0, 8)
      .map((word, index) => ({
        zh: word.simplified,
        pinyin: word.pinyin,
        meaningVi: word.meaningVi.split(/[;；。]/)[0].trim(),
        memeQueryEn: contextualMemeQuery(word.simplified, word.meaningEn || word.meaningVi),
        fallbackEmoji: ['😂', '😮', '🥲', '😎', '🤯', '🐼', '🤔', '✨'][index],
      }));
    if (items.length !== 8 || new Set(items.map((item) => item.zh)).size !== items.length) {
      throw new Error(`Không đủ 8 từ HSK mới, riêng biệt cho chữ ${rootChar}; đã dừng để tránh video lỗi/lặp.`);
    }
    const rootEntry = vocab.find((word) => word.simplified === rootChar);
    const rootPinyin = rootEntry?.pinyin ?? items[0].pinyin;
    const rootMeaningVi = rootEntry?.meaningVi ?? 'Từ vựng HSK';
    const level = options.hskLevel ?? Math.min(...rootWords.map((word) => word.hskLevel));
    script = {
      rootChar,
      rootPinyin,
      rootMeaningVi,
      hskLevel: level,
      titleVi: `8 từ HSK mới với chữ ${rootChar} /${rootPinyin}/`,
      headerLabelVi: `Học tiếng Trung với chữ ${rootChar} /${rootPinyin}/`,
      paletteId: 'tangerine',
      items,
      caption: [
        `8 TỪ HSK MỚI VỚI CHỮ ${rootChar} /${rootPinyin}/`,
        '',
        ...items.map((item) => `${item.zh} (${item.pinyin}) — ${item.meaningVi}`),
        '',
        'Lưu lại nghe hai giọng đọc và ôn nhanh mỗi ngày nhé! Từ nào bạn muốn đặt câu thử?',
        '',
        `#Yuxivo #HocTiengTrung #TuVungHSK #HSK${level}`,
      ].join('\n'),
      firstComment: `Thử chọn một từ trong clip và viết một câu tiếng Trung ở bình luận nha!`,
    };
    }
    const items: VocabMemeWordItem[] = script.items.map(({ exampleZh: _ez, examplePinyin: _ep, exampleVi: _ev, ...item }) => item);
    script = {
      ...script,
      items,
    };

    const outPath = path.join(
      this.config.paths.outputDir,
      `vocab-meme-reel-${sanitizeSlug(script.rootPinyin || 'root')}-${Date.now()}.mp4`,
    );

    // Vision QC: download up to 4 clean topic photo candidates per word, composite 2x2 contact sheets,
    // and let AI Vision visually inspect and approve the most accurate, text-free photo per word.
    const preResolvedMemes = new Map<string, ResolvedMemeAsset>();
    if (liveVisionQcEnabled) {
      const qcWorkDir = path.join(
        this.config.paths.tmpDir,
        `vision_qc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      );
      fs.mkdirSync(qcWorkDir, { recursive: true });
      const triedUrls = new Set<string>(usedMemeSourceUrls);
      const pendingItems = new Map<string, { item: VocabMemeWordItem; queryEn: string }>(
        items.map((item) => [item.zh, { item, queryEn: item.memeQueryEn }]),
      );

      try {
        for (let round = 1; round <= 2 && pendingItems.size > 0; round++) {
          const batchCandidates = new Map<string, TopicImageCandidate[]>();
          const sheetInputs: Array<{
            zh: string;
            pinyin: string;
            meaningVi: string;
            queryEn: string;
            sheetPath: string;
            candidateCount: number;
          }> = [];

          for (const [zh, entry] of pendingItems.entries()) {
            const cands = await this.vocabMemeReels.memeSource.fetchTopicCandidates({
              queryEn: entry.queryEn,
              altQueryEn: round === 2 ? `${entry.queryEn} photography` : undefined,
              tmpDir: qcWorkDir,
              maxCandidates: 4,
              excludeSourceUrls: triedUrls,
            });
            for (const c of cands) triedUrls.add(c.sourceUrl);
            if (cands.length === 0) continue;

            batchCandidates.set(zh, cands);
            const sheetPath = path.join(qcWorkDir, `sheet_r${round}_${sanitizeSlug(entry.item.pinyin, 20)}.png`);
            await this.vocabMemeReels.renderCandidateContactSheetPng({
              zh: entry.item.zh,
              pinyin: entry.item.pinyin,
              meaningVi: entry.item.meaningVi,
              candidatePaths: cands.map((c) => c.filePath),
              outPath: sheetPath,
            });
            sheetInputs.push({
              zh: entry.item.zh,
              pinyin: entry.item.pinyin,
              meaningVi: entry.item.meaningVi,
              queryEn: entry.queryEn,
              sheetPath,
              candidateCount: cands.length,
            });
          }

          if (sheetInputs.length === 0) break;
          const decisions = await this.ai.reviewVocabImageSheetsWithVision(sheetInputs);
          if (!decisions) break;

          for (const dec of decisions) {
            const cands = batchCandidates.get(dec.zh);
            const pending = pendingItems.get(dec.zh);
            if (!cands || !pending) continue;

            if (dec.bestIndex >= 1 && dec.bestIndex <= cands.length) {
              const chosen = cands[dec.bestIndex - 1];
              const committed = this.vocabMemeReels.memeSource.commitVerifiedTopicCandidate(chosen);
              preResolvedMemes.set(dec.zh, committed);
              usedMemeSourceUrls.add(chosen.sourceUrl);
              usedMemePaths.add(committed.filePath);
              pendingItems.delete(dec.zh);
            } else if (dec.retryQueryEn) {
              pending.queryEn = dec.retryQueryEn;
            }
          }
        }
      } finally {
        fs.rmSync(qcWorkDir, { recursive: true, force: true });
      }

      if (preResolvedMemes.size !== items.length) {
        const missing = items
          .filter((it) => !preResolvedMemes.has(it.zh))
          .map((it) => `${it.zh} (${it.meaningVi})`)
          .join(', ');
        throw new Error(
          `AI Vision QC chỉ duyệt đạt ${preResolvedMemes.size}/${items.length} ảnh (thiếu: ${missing}); dừng tạo draft để không đăng ảnh lạc đề.`,
        );
      }
    }

    const rendered = await this.vocabMemeReels.renderReel({
      script,
      outputVideoPath: outPath,
      tmpDir: this.config.paths.tmpDir,
      excludeMemePaths: usedMemePaths,
      excludeMemeSourceUrls: usedMemeSourceUrls,
      preResolvedMemes: preResolvedMemes.size > 0 ? preResolvedMemes : undefined,
    });

    const sourcedMemeCount = rendered.resolvedMemes.filter((m) =>
      ['local-bank', 'giphy', 'tenor', 'web-meme', 'web-sticker', 'web-topic', 'web-topic-verified'].includes(
        m.source,
      ),
    ).length;
    if (sourcedMemeCount !== items.length) {
      fs.rmSync(rendered.outputVideoPath, { force: true });
      throw new Error(
        `Chỉ tìm được ${sourcedMemeCount}/${items.length} ảnh chủ đề phù hợp; không tạo draft để tránh ghép ảnh sai ngữ cảnh.`,
      );
    }

    const visionVerifiedCount = rendered.resolvedMemes.filter(
      (m) => m.source === 'web-topic-verified',
    ).length;
    const memeCount = rendered.resolvedMemes.filter((m) => m.source !== 'fallback-card').length;
    return this.store.createDraft({
      format: 'vocab-meme-reel',
      mediaType: 'reel',
      title: script.titleVi,
      // Keep the vetted local caption intact; AI rewriting previously changed facts and examples.
      caption: script.caption,
      firstComment: script.firstComment,
      mediaPaths: [rendered.outputVideoPath],
      status: 'pending_approval',
      sourceKey: `vocab-meme:${script.rootChar}`,
      aiQualityScore: visionVerifiedCount === items.length ? 9 : 8,
      aiReviewNotes:
        visionVerifiedCount === items.length
          ? `Reels Từ vựng trực quan (${rendered.durationSec.toFixed(1)}s • ${rendered.wordCount} từ "${script.rootChar}" • ${visionVerifiedCount}/${rendered.wordCount} ảnh duyệt AI Vision • Nữ/Nam)`
          : `Reels Từ vựng + Meme (${rendered.durationSec.toFixed(1)}s • ${rendered.wordCount} từ gốc "${script.rootChar}" • ${memeCount}/${rendered.wordCount} ảnh thật • Nữ/Nam)`,
      agentTrace: options.agentTrace,
      metadata: {
        durationSec: rendered.durationSec,
        hskLevel: script.hskLevel,
        rootChar: script.rootChar,
        rootPinyin: script.rootPinyin,
        vocabularyItems: script.items.map((item) => item.zh),
        memeSources: rendered.resolvedMemes.map((m) => `${m.zh}:${m.source}`),
        memeDetails: rendered.resolvedMemes.map(({ zh, source, query, sourceUrl, filePath }) => ({ zh, source, query, sourceUrl, filePath })),
      },
    });
  }

  /**
   * Pipeline 5C: 30s HSK Listening Practice Reel (Paper stationery + Peeking Mascot + Live Audio Waveform + 0ms Sync).
   */
  async createListeningReelDraft(options: {
    hskLevel?: number;
    topicHint?: string;
    agentTrace?: string[];
  } = {}): Promise<PostDraft> {
    const recentTitles = this.store
      .listDrafts()
      .filter((d) => d.format === 'listening-reel')
      .slice(0, 12)
      .map((d) => d.title);

    const script = await this.ai.generateListeningReelScript({
      hskLevel: options.hskLevel ?? 1,
      topicHint: options.topicHint,
      recentTitles,
    });

    const outPath = path.join(
      this.config.paths.outputDir,
      `listening-reel-hsk${script.hskLevel}-${sanitizeSlug(script.themeTag)}-${Date.now()}.mp4`,
    );

    const rendered = await this.listeningReels.renderReel({
      script,
      outputVideoPath: outPath,
      tmpDir: this.config.paths.tmpDir,
    });

    const review = await this.ai.reviewDraftQuality({
      format: 'listening-reel',
      title: script.titleVi,
      caption: script.caption,
      extraContext: `Reels Luyện nghe HSK ${script.hskLevel} (${rendered.phraseCount} câu): ${script.phrases
        .map((p) => `${p.zh} (${p.pinyin})`)
        .join(' / ')}`,
    });

    return this.store.createDraft({
      format: 'listening-reel',
      mediaType: 'reel',
      title: script.titleVi,
      caption: review.improvedCaption || script.caption,
      firstComment: script.firstComment,
      mediaPaths: [rendered.outputVideoPath],
      status: 'pending_approval',
      sourceKey: `listening-hsk${script.hskLevel}-${sanitizeSlug(script.themeTag)}`,
      aiQualityScore: review.score,
      aiReviewNotes: `Reels Luyện nghe 30s HSK ${script.hskLevel} (${rendered.durationSec.toFixed(1)}s • ${rendered.phraseCount} câu • 0ms sync + sóng âm thật)`,
      agentTrace: options.agentTrace,
      metadata: {
        durationSec: rendered.durationSec,
        hskLevel: script.hskLevel,
        themeTag: script.themeTag,
        phraseCount: rendered.phraseCount,
      },
    });
  }

  /**
   * Pipeline 5D: Viral Chinese Storytime Podcast Reel (60–85s first-person Chinese fiction/school romance
   * narrated by native Male/Female voice over Mukbang / ASMR / Satisfying Gameplay + 0ms 3-tier subs).
   */
  async createStoryPodcastReelDraft(options: {
    hskLevel?: number;
    topicHint?: string;
    narrator?: StoryNarrator;
    bgCategory?: BgVideoCategory;
    agentTrace?: string[];
  } = {}): Promise<PostDraft> {
    const recentStories = this.store
      .listDrafts()
      .filter((d) => d.format === 'story-reel')
      .slice(0, 30);
    const recentTitles = recentStories.map((d) => d.title);
    const usedAngleIds = recentStories
      .map((d) => String(d.metadata?.angleId ?? '').trim())
      .filter(Boolean);
    const recentFormats = recentStories
      .map((d) => String(d.metadata?.storyFormat ?? '').trim())
      .filter(Boolean);

    // Strictly alternate bgCategory (mukbang -> asmr -> gameplay) and narrator (female <-> male) across episodes!
    const lastBgRaw = String(recentStories[0]?.metadata?.bgCategory ?? '');
    const bgCycle: BgVideoCategory[] = ['mukbang', 'asmr', 'gameplay'];
    const lastBgIdx = bgCycle.indexOf(lastBgRaw as BgVideoCategory);
    const rotatedBg: BgVideoCategory =
      options.bgCategory ?? bgCycle[(lastBgIdx + 1) % bgCycle.length];

    const lastNarrator = String(recentStories[0]?.metadata?.narrator ?? '');
    const rotatedNarrator: StoryNarrator =
      options.narrator ?? (lastNarrator === 'female' ? 'male' : 'female');

    const script = await this.ai.generateStoryPodcastScript({
      hskLevel: options.hskLevel ?? 2,
      topicHint: options.topicHint,
      narrator: rotatedNarrator,
      bgCategory: rotatedBg,
      recentTitles,
      usedAngleIds,
      recentFormats,
    });

    const outPath = path.join(
      this.config.paths.outputDir,
      `story-podcast-${sanitizeSlug(script.genreLabelVi)}-${Date.now()}.mp4`,
    );

    const rendered = await this.storyReels.renderReel({
      script,
      outputVideoPath: outPath,
      tmpDir: this.config.paths.tmpDir,
    });

    const review = await this.ai.reviewDraftQuality({
      format: 'story-reel',
      title: script.titleVi,
      caption: script.caption,
      extraContext: `Podcast Luyện nghe ${script.genreLabelVi} (${script.narrator === 'male' ? 'Giọng Nam bản xứ' : 'Giọng Nữ bản xứ'}, nền studio sạch không mukbang, ${rendered.lineCount} câu)`,
    });

    return this.store.createDraft({
      format: 'story-reel',
      mediaType: 'reel',
      title: script.titleVi,
      caption: review.improvedCaption || script.caption,
      firstComment: script.firstComment,
      mediaPaths: [rendered.outputVideoPath],
      status: 'pending_approval',
      sourceKey: `story-${sanitizeSlug(script.titleVi, 32)}`,
      aiQualityScore: review.score,
      aiReviewNotes: `Podcast Gấu & Vịt (${rendered.durationSec.toFixed(1)}s • ${rendered.lineCount} lượt thoại • 2 giọng Nam/Nữ • Studio sạch)`,
      agentTrace: options.agentTrace,
      metadata: {
        durationSec: rendered.durationSec,
        hskLevel: script.hskLevel,
        genre: script.genreLabelVi,
        narrator: rendered.narrator,
        bgCategory: rendered.bgCategory,
        bgSource: rendered.bgSource,
        lineCount: rendered.lineCount,
        angleId: script.angleId,
        storyFormat: script.storyFormat,
      },
    });
  }

  /**
   * Pipeline 6: Chinese Video -> Bilingual 3-Line Subbed 9:16 Facebook Reel!
   * Accepts either a public Chinese video URL (via yt-dlp) or a local MP4 file (e.g., sent via Telegram).
   */
  async createChineseVideoReelDraft(options: {
    sourceUrl?: string;
    localVideoPath?: string;
    hintTitle?: string;
    startSec?: number;
    maxDurationSec?: number;
    requireSpokenMandarin?: boolean;
    rejectStaticVideo?: boolean;
    dubVietnamese?: boolean;
    agentTrace?: string[];
  }): Promise<PostDraft> {
    if (!options.sourceUrl && !options.localVideoPath) {
      throw new Error('Cần cung cấp sourceUrl hoặc localVideoPath để tạo Reels.');
    }

    const workDir = path.join(this.config.paths.tmpDir, `reel_job_${Date.now()}`);
    fs.mkdirSync(workDir, { recursive: true });

    let rawVideoPath = options.localVideoPath || '';
    let videoTitle = options.hintTitle || 'Video tiếng Trung thực tế';
    let sourceUrl = options.sourceUrl;

    try {
      if (options.sourceUrl) {
        const downloaded = await downloadChineseVideo(options.sourceUrl, workDir);
        rawVideoPath = downloaded.filePath;
        videoTitle = options.hintTitle || downloaded.title;
      }

      const probe = await probeVideo(rawVideoPath);
      const startSec = Math.max(0, options.startSec ?? 0);
      // Preserve FULL complete video by default (up to 6 minutes) so viewers get 100% context!
      const targetDuration = Math.min(
        Math.max(1, probe.durationSec - startSec),
        options.maxDurationSec ?? 360,
      );

      if (options.rejectStaticVideo) {
        const isStatic = await detectStaticSlideshowVideo(rawVideoPath, targetDuration);
        if (isStatic) {
          throw new Error(
            `STATIC_IMAGE_VIDEO: Video "${videoTitle}" là ảnh tĩnh/bìa nhạc đứng yên, bỏ qua để săn clip quay thực tế!`,
          );
        }
      }

      const transcript = await this.transcriber.transcribeAndTranslate({
        videoPath: rawVideoPath,
        durationSec: targetDuration,
        hasAudio: probe.hasAudio,
        isLandscape: probe.width > probe.height * 1.05,
        hintTitle: videoTitle,
        startSec,
        tmpDir: workDir,
      });

      // Enforce real Mandarin speech coverage so silent/music-montage/dance clips (e.g. 70s dead intro or <28% coverage) are rejected!
      const coveredSec = transcript.segments.reduce(
        (acc, s) => acc + Math.max(0, s.endSec - s.startSec),
        0,
      );
      const coverageRatio = targetDuration > 0 ? coveredSec / targetDuration : 0;
      const firstSegStart = transcript.segments[0]?.startSec ?? targetDuration;
      const minRequiredSegments = targetDuration >= 50 ? 8 : 4;
      const hasEnoughRealVocals =
        transcript.hasSpokenMandarin &&
        transcript.segments.length >= minRequiredSegments &&
        coverageRatio >= 0.28 &&
        firstSegStart <= 22;

      if (options.requireSpokenMandarin && !hasEnoughRealVocals) {
        throw new Error(
          `NO_SPOKEN_MANDARIN: Video "${videoTitle}" ít lời thoại/nhạc nền dài (segments=${transcript.segments.length}, coverage=${Math.round(coverageRatio * 100)}%, firstSub=${firstSegStart.toFixed(1)}s).`,
        );
      }

      const outVideoPath = path.join(
        this.config.paths.outputDir,
        `chinese-reel-${sanitizeSlug(transcript.hookTitleVi)}-${Date.now()}.mp4`,
      );

      const voiceoverPath = options.dubVietnamese
        ? await buildVietnameseVoiceoverTrack({
            segments: transcript.segments,
            durationSec: targetDuration,
            outPath: path.join(workDir, 'vietnamese-voiceover.wav'),
            tmpDir: workDir,
          })
        : undefined;

      const edited = await this.reels.editChineseVideoToReel({
        inputVideoPath: rawVideoPath,
        outputVideoPath: outVideoPath,
        segments: transcript.segments,
        hookTitleVi: transcript.hookTitleVi,
        startSec,
        maxDurationSec: targetDuration,
        tmpDir: workDir,
        voiceoverPath,
      });

      const review = await this.ai.reviewDraftQuality({
        format: 'chinese-reel',
        title: transcript.hookTitleVi,
        caption: transcript.caption,
        extraContext: `Số câu sub 3 dòng: ${transcript.segments.length}, thời lượng: ${edited.durationSec}s`,
      });

      const guaranteedViCaption = this.transcriber.ensureVietnameseCaption(
        review.improvedCaption || transcript.caption,
        transcript.hookTitleVi,
        transcript.summaryVi,
        transcript.vocabHighlights,
      );

      return this.store.createDraft({
        format: 'chinese-reel',
        mediaType: 'reel',
        title: transcript.hookTitleVi,
        caption: guaranteedViCaption,
        firstComment: transcript.firstComment,
        mediaPaths: [edited.outputVideoPath],
        status: 'pending_approval',
        sourceUrl,
        aiQualityScore: review.score,
        aiReviewNotes: `Sub 3 dòng (${transcript.segments.length} câu)${voiceoverPath ? ' • lồng tiếng Việt' : ''} • ${edited.durationSec}s • ${edited.layoutMode}`,
        agentTrace: options.agentTrace,
        metadata: {
          durationSec: edited.durationSec,
          layoutMode: edited.layoutMode,
          segmentCount: transcript.segments.length,
          vocabHighlights: transcript.vocabHighlights,
        },
      });
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  /**
   * Pipeline 7: 1001 Tone Traps & Hot Douyin Slang — rendered as a 3-panel pastel Panda & White Duck
   * comic strip matching `assets/comic-style-ref.jpg` (hilarious visual misunderstanding + punchline!).
   */
  async createSlangTrapDraft(options: {
    preferMode?: 'tone-trap' | 'douyin-slang';
    agentTrace?: string[];
  } = {}): Promise<PostDraft> {
    const recentTitles = this.store
      .listDrafts()
      .filter((d) => d.format === 'slang-trap' || d.format === 'manga')
      .slice(0, 20)
      .map((d) => d.title);

    if (isAntigravityDirectEnabled(this.config)) {
      const mode = options.preferMode ?? (Math.random() < 0.55 ? 'tone-trap' : 'douyin-slang');
      const topicHint =
        mode === 'tone-trap'
          ? 'CÚ LỪA THANH ĐIỆU / NHẦM TỪ TIẾNG TRUNG HÀI HƯỚC (Vịt Trắng đọc nhầm thanh điệu ở khung 1 -> gây hiểu lầm hình ảnh cười xỉu theo đúng nghĩa đen ở khung 2 -> Gấu Trúc chốt câu giải thích thanh điệu chuẩn ở khung 3; chọn cặp từ mới CHƯA trùng các bài cũ như: 请问/请吻, 买/卖, 汤/糖, 熊猫/胸毛, 眼睛/眼镜, 练习/联系, 八/爸, 吻/闻, 睡觉/水饺...)'
          : 'TIẾNG LÓNG DOUYIN / GEN Z TRUNG QUỐC HÀI HƯỚC (Khung 1 nhắc từ lóng hot mạng Trung Quốc -> Khung 2 Vịt Trắng hiểu theo nghĩa đen làm hành động siêu ngố cười xỉu -> Khung 3 Gấu Trúc chốt nghĩa thật Gen Z cực duyên; chọn từ mới CHƯA trùng các bài cũ như: 吃瓜, 社恐/社牛, 躺平, 摸鱼, 显眼包, 上头, 真香, 破防, 放鸽子...)';

      const script = await this.ai.generateThreePanelComic({
        topicHint,
        recentTitles,
      });

      const slug = sanitizeSlug(`slang3p-${script.titleVi}`);
      const comicDir = path.join(this.config.paths.outputDir, `${slug}-${Date.now()}`);
      const rawArtPath = path.join(comicDir, 'raw-3panel.png');
      const finalComicPath = path.join(comicDir, `${slug}.png`);
      const styleRefPath = path.join(this.config.paths.appRoot, 'assets', 'comic-style-ref.jpg');

      await generateThreePanelComicArtViaAntigravity({
        config: this.config,
        styleRefPath,
        panel1SceneEn: script.panel1SceneEn,
        panel2SceneEn: script.panel2SceneEn,
        panel3SceneEn: script.panel3SceneEn,
        outPath: rawArtPath,
      });

      await composeThreePanelComicStrip(this.config, {
        rawArtworkPath: rawArtPath,
        outputPath: finalComicPath,
        bubbles: script.bubbles,
        knowledgeFooter: script.punWord,
        showBrandStamp: false,
      });

      return this.store.createDraft({
        format: 'slang-trap',
        mediaType: 'photo',
        title: script.titleVi,
        caption: script.caption,
        firstComment: script.firstComment,
        mediaPaths: [finalComicPath],
        status: 'pending_approval',
        sourceKey: `slang3p-${sanitizeSlug(script.punWord.pinyin || script.titleVi)}`,
        aiQualityScore: 9.5,
        aiReviewNotes: `Truyện 3 khung pastel (${mode === 'tone-trap' ? 'Cú lừa thanh điệu' : 'Tiếng lóng Douyin'} • ${script.punWord.zh})`,
        agentTrace: options.agentTrace,
        metadata: { mode, style: '3-panel-pastel-ref', punWord: script.punWord },
      });
    }

    const payload = await this.ai.generateSlangTrapPost({
      recentTitles,
      preferMode: options.preferMode,
    });
    const outPath = path.join(
      this.config.paths.outputDir,
      `slang_${Date.now()}_${sanitizeSlug(payload.titleVi).slice(0, 32)}.png`,
    );
    await this.viralCards.renderSlangTrapCard(payload, outPath);

    return this.store.createDraft({
      format: 'slang-trap',
      mediaType: 'photo',
      title: payload.titleVi,
      caption: payload.caption,
      firstComment: payload.firstComment,
      mediaPaths: [outPath],
      status: 'pending_approval',
      aiQualityScore: 9.2,
      aiReviewNotes: `${payload.mode === 'tone-trap' ? 'Cú lừa thanh điệu' : 'Tiếng lóng Douyin'} • Vector HTML/CSS 0 nhãn AI`,
      agentTrace: options.agentTrace,
      metadata: { mode: payload.mode, hskLevel: payload.hskLevel },
    });
  }

  /**
   * Pipeline 8: Fast Hanzi Etymology / Mnemonic — rendered as an adorable 3-panel pastel Panda & Duck
   * visual story strip matching `assets/comic-style-ref.jpg` (each panel illustrates 1 Hanzi character visually!).
   */
  async createHanziStoryDraft(options: {
    hskLevel?: number;
    agentTrace?: string[];
  } = {}): Promise<PostDraft> {
    const recentTitles = this.store
      .listDrafts()
      .filter((d) => d.format === 'hanzi-story' || d.format === 'manga')
      .slice(0, 20)
      .map((d) => d.title);

    if (isAntigravityDirectEnabled(this.config)) {
      const level = options.hskLevel ?? 1;
      const script = await this.ai.generateThreePanelComic({
        topicHint: `TÌNH HUỐNG ĐỜI THẬT HÀI HƯỚC TỪ CHIẾT TỰ CHỮ HÁN (HSK ${level}–${Math.min(3, level + 1)}): Chọn 1 chữ Hán hội ý (chưa trùng bài cũ như 休 = 亻+木, 看 = 手+目, 歪 = 不+正, 尘 = 小+土, 泪 = 氵+目, 闪 = 门+人, 拿 = 合+手, 尖 = 小+大, 明 = 日+月). TUYỆT ĐỐI KHÔNG mở bài kiểu "Chỉ tao mẹo nhớ..."! Thay vào đó cho Vịt Trắng gặp tình huống thật ngoài đường/quán ăn/công sở rồi hiểu theo từng bộ thủ gây ra pha hành động dở khóc dở cười ở khung 2 (câm 0 thoại!), để Gấu Trúc chốt câu cà khịa cực phũ kèm nghĩa thật + Pinyin ở khung 3!`,
        recentTitles,
      });

      const slug = sanitizeSlug(`hanzi3p-${script.titleVi}`);
      const comicDir = path.join(this.config.paths.outputDir, `${slug}-${Date.now()}`);
      const rawArtPath = path.join(comicDir, 'raw-3panel.png');
      const finalComicPath = path.join(comicDir, `${slug}.png`);
      const styleRefPath = path.join(this.config.paths.appRoot, 'assets', 'comic-style-ref.jpg');

      await generateThreePanelComicArtViaAntigravity({
        config: this.config,
        styleRefPath,
        panel1SceneEn: script.panel1SceneEn,
        panel2SceneEn: script.panel2SceneEn,
        panel3SceneEn: script.panel3SceneEn,
        outPath: rawArtPath,
      });

      await composeThreePanelComicStrip(this.config, {
        rawArtworkPath: rawArtPath,
        outputPath: finalComicPath,
        bubbles: script.bubbles,
        knowledgeFooter: script.punWord,
        showBrandStamp: false,
      });

      return this.store.createDraft({
        format: 'hanzi-story',
        mediaType: 'photo',
        title: script.titleVi,
        caption: script.caption,
        firstComment: script.firstComment,
        mediaPaths: [finalComicPath],
        status: 'pending_approval',
        sourceKey: `hanzi3p-${sanitizeSlug(script.punWord.pinyin || script.titleVi)}`,
        aiQualityScore: 9.5,
        aiReviewNotes: `Truyện 3 khung pastel chiết tự chữ Hán (${script.punWord.zh} • ${script.punWord.pinyin})`,
        agentTrace: options.agentTrace,
        metadata: { style: '3-panel-pastel-ref', hskLevel: level, punWord: script.punWord },
      });
    }

    const payload = await this.ai.generateHanziStoryPost({
      recentTitles,
      hskLevel: options.hskLevel ?? 1,
    });
    const outPath = path.join(
      this.config.paths.outputDir,
      `hanzi_${Date.now()}_${sanitizeSlug(payload.titleVi).slice(0, 32)}.png`,
    );
    await this.viralCards.renderHanziStoryCard(payload, outPath);

    return this.store.createDraft({
      format: 'hanzi-story',
      mediaType: 'photo',
      title: payload.titleVi,
      caption: payload.caption,
      firstComment: payload.firstComment,
      mediaPaths: [outPath],
      status: 'pending_approval',
      aiQualityScore: 9.3,
      aiReviewNotes: `Chiết tự 3 chữ Hán (${payload.items.map((i) => i.char).join(', ')}) • Vector HTML/CSS 0 nhãn AI`,
      agentTrace: options.agentTrace,
      metadata: { chars: payload.items.map((i) => i.char), hskLevel: payload.hskLevel },
    });
  }

  /**
   * Pipeline 9: Textbook vs. Native Real-Life Spoken Chinese GPU Reel (25-32s, 2 voices + SFX!)
   */
  async createNativeVsTextbookReelDraft(options: {
    hskLevel?: number;
    agentTrace?: string[];
  } = {}): Promise<PostDraft> {
    const recentTitles = this.store
      .listDrafts()
      .filter((d) => d.format === 'native-reel')
      .slice(0, 15)
      .map((d) => d.title);

    const script = await this.ai.generateNativeVsTextbookScript({
      recentTitles,
      hskLevel: options.hskLevel ?? 2,
    });
    const outPath = path.join(
      this.config.paths.outputDir,
      `native_reel_${Date.now()}_${sanitizeSlug(script.titleVi).slice(0, 30)}.mp4`,
    );
    const rendered = await this.interactiveReels.renderNativeVsTextbookReel({
      script,
      outputVideoPath: outPath,
      tmpDir: this.config.paths.tmpDir,
    });

    return this.store.createDraft({
      format: 'native-reel',
      mediaType: 'reel',
      title: script.titleVi,
      caption: script.caption,
      firstComment: script.firstComment,
      mediaPaths: [rendered.outputVideoPath],
      status: 'pending_approval',
      aiQualityScore: 9.4,
      aiReviewNotes: `Sách giáo khoa vs Bản xứ (${rendered.itemCount} cặp câu • ${rendered.durationSec.toFixed(1)}s • 2 giọng + SFX)`,
      agentTrace: options.agentTrace,
      metadata: { durationSec: rendered.durationSec, hskLevel: script.hskLevel },
    });
  }

  /**
   * Pipeline 10: 3-Second Chinese Reflex Challenge GPU Reel (28-34s, countdown ticks + DING + 2 voices!)
   */
  async createReflexChallengeReelDraft(options: {
    hskLevel?: number;
    agentTrace?: string[];
  } = {}): Promise<PostDraft> {
    const recentTitles = this.store
      .listDrafts()
      .filter((d) => d.format === 'reflex-reel')
      .slice(0, 15)
      .map((d) => d.title);

    const script = await this.ai.generateReflexChallengeScript({
      recentTitles,
      hskLevel: options.hskLevel ?? 1,
    });
    const outPath = path.join(
      this.config.paths.outputDir,
      `reflex_reel_${Date.now()}_${sanitizeSlug(script.titleVi).slice(0, 30)}.mp4`,
    );
    const rendered = await this.interactiveReels.renderReflexChallengeReel({
      script,
      outputVideoPath: outPath,
      tmpDir: this.config.paths.tmpDir,
    });

    return this.store.createDraft({
      format: 'reflex-reel',
      mediaType: 'reel',
      title: script.titleVi,
      caption: script.caption,
      firstComment: script.firstComment,
      mediaPaths: [rendered.outputVideoPath],
      status: 'pending_approval',
      aiQualityScore: 9.4,
      aiReviewNotes: `Thử thách phản xạ 3 giây (${rendered.itemCount} tình huống • ${rendered.durationSec.toFixed(1)}s • tick + DING + 2 giọng)`,
      agentTrace: options.agentTrace,
      metadata: { durationSec: rendered.durationSec, hskLevel: script.hskLevel },
    });
  }

  /**
   * Scans configured Chinese video watchlist channels/playlists and prepares Reel drafts for unseen clips.
   */
  async scanWatchlistAndCreateDrafts(
    maxNewPerSource = 1,
    dubVietnamese = false,
  ): Promise<PostDraft[]> {
    const sources = this.store.listWatchlist();
    const created: PostDraft[] = [];

    for (const source of sources) {
      try {
        const candidates = await listSourceChannelVideos(source.url, 5);
        let picked = 0;
        for (const item of candidates) {
          if (picked >= maxNewPerSource) break;
          if (source.processedVideoIds.includes(item.id)) continue;
          if (item.durationSec && item.durationSec > 180) continue;

          const draft = await this.createChineseVideoReelDraft({
            sourceUrl: item.url,
            hintTitle: item.title,
            maxDurationSec: 360,
            dubVietnamese,
            agentTrace: [`Watchlist [${source.label}] phát hiện clip mới: ${item.title}`],
          });
          await this.store.markWatchlistVideoProcessed(source.id, item.id);
          created.push(draft);
          picked += 1;
        }
      } catch (err) {
        console.warn(
          `[Watchlist] Không thể quét nguồn "${source.label}": ${(err as Error).message}`,
        );
      }
    }

    return created;
  }

  /**
   * Prefer camera-shot street singing clips found with Chinese Douyin searches.
   * Douyin may require fresh cookies on CI, so fall back to the existing verified
   * Bilibili street-singing pipeline rather than publish an unrelated format.
   */
  async createDouyinStreetSingingReelDraft(): Promise<PostDraft> {
    const douyinCandidates = [
      { title: '街头一响《单身情歌》路人瞬间共情', url: 'https://www.douyin.com/video/7717980117007404322' },
      { title: '朝东街头偶遇汉服小姐姐唱歌', url: 'https://www.douyin.com/video/7714419268641209289' },
      { title: '街头白发老人唱歌路人红了眼眶', url: 'https://www.douyin.com/video/7720176202309551744' },
      { title: '妹子街头唱《阿刁》', url: 'https://www.douyin.com/video/7365495006414540066' },
      { title: '街头献唱中文歌曲《黄昏》', url: 'https://www.douyin.com/video/7461082561620626722' },
    ];
    const usedUrls = new Set(this.store.listDrafts().map((draft) => draft.sourceUrl));
    for (const candidate of douyinCandidates.filter((item) => !usedUrls.has(item.url)).slice(0, 2)) {
      try {
        return await this.createChineseVideoReelDraft({
          sourceUrl: candidate.url,
          hintTitle: candidate.title,
          startSec: 0,
          maxDurationSec: 180,
          requireSpokenMandarin: true,
          rejectStaticVideo: true,
          agentTrace: [`Nguồn Douyin tìm bằng tiếng Trung (街头唱歌 路人合唱): ${candidate.url}`],
        });
      } catch (err) {
        console.warn(`[DouyinStreetReel] Bỏ qua nguồn Douyin không tải/kiểm duyệt được: ${(err as Error).message.slice(0, 140)}`);
      }
    }
    return this.createViralChineseReelDraft({ topicHint: '街头唱歌 路人合唱 现场', streetOnly: true });
  }

  /**
   * Pipeline 6B: Auto-hunts a fresh, high-view, standalone spoken-Mandarin viral Chinese video
   * (skipping multi-part clips & previously used URLs) and renders a full 9:16 bilingual Reel.
   */
  async createViralChineseReelDraft(options?: {
    topicHint?: string;
    streetOnly?: boolean;
    maxDurationSec?: number;
    excludeUrls?: string[];
    agentTrace?: string[];
  }): Promise<PostDraft> {
    const rotatingTopics = [
      '街头唱歌 路人 惊艳 合唱 现场',
      '校园 唱歌 教室 操场 开口跪 现场',
      '街头演唱 隐藏高手 路人合唱 live',
      '大学 宿舍 唱歌 合唱 惊艳 现场',
      '街头 弹唱 吉他 合唱 路人 惊艳',
      '高校 操场 草坪 唱歌 合唱 现场 浪漫',
      '音乐学院 教室 唱歌 开口跪 现场',
      '路边 歌手 合唱 情歌 惊艳 路人 live',
    ];
    const dayIdx = Math.floor(Date.now() / (24 * 60 * 60 * 1000));
    const todayPrefix = new Date().toISOString().slice(0, 10);
    const todayReelCount = this.store
      .listDrafts()
      .filter((d) => d.format === 'chinese-reel' && d.createdAt.startsWith(todayPrefix)).length;
    const topicIdx = (dayIdx * 4 + todayReelCount) % rotatingTopics.length;
    const topic = options?.topicHint?.trim() || rotatingTopics[topicIdx];
    const maxDurationSec = options?.maxDurationSec ?? 180;

    const usedUrls = new Set<string>([
      ...this.store
        .listDrafts()
        .map((d) => d.sourceUrl)
        .filter((u): u is string => Boolean(u)),
      ...(options?.excludeUrls ?? []),
    ]);

    const topicTokens = topic
      .split(/[\s,，、]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2);

    // Strictly hunt REAL vocal street & campus singing clips on Bilibili (Cover/Live/Music rankings + Popular),
    // rejecting instrumental/BGM/storytelling clips via singingOnly + strictTopicMatch!
    const isCustomNonSingingTopic = Boolean(
      options?.topicHint?.trim() &&
        !/唱|歌|乐|音|live|街头|校园|弹唱|翻唱|合唱/i.test(options.topicHint),
    );
    const bilibiliHits = (await searchBilibiliPopularChineseVideos({
      topicKeywords: topicTokens,
      minDurationSec: 35,
      maxDurationSec,
      maxPages: 4,
      minViewCount: isCustomNonSingingTopic ? 200_000 : 80_000,
      singingOnly: !isCustomNonSingingTopic,
      strictTopicMatch: true,
    }).catch(() => [])).filter((hit) => !options?.streetOnly || /街头|街唱|路边|路人|街角/.test(hit.title));

    // Backup pool: YouTube Chinese street/campus live singing clips if Bilibili has fewer than 3 fresh singing hits
    let ytBackupHits: typeof bilibiliHits = [];
    if (!options?.streetOnly && !isCustomNonSingingTopic && bilibiliHits.filter((v) => !usedUrls.has(v.url)).length < 3) {
      const ytQuery = `${topic} 华语 演唱`;
      ytBackupHits = (await searchViralChineseVideos(ytQuery, 15, { freshness: 'year' }).catch(() => []))
        .filter((v) => isVocalSingingTitle(v.title));
    }

    const seen = new Set<string>();
    const candidates = [...bilibiliHits, ...ytBackupHits]
      .filter((v) => {
        if (seen.has(v.url) || usedUrls.has(v.url)) return false;
        if (isLikelyStaticMusicVideo(v.title)) return false;
        seen.add(v.url);
        return (
          typeof v.durationSec === 'number' &&
          v.durationSec >= 35 &&
          v.durationSec <= maxDurationSec
        );
      })
      .slice(0, 12);

    let quotaExhaustedMsg = '';
    let noSpeechCount = 0;
    let staticCount = 0;

    for (const picked of candidates) {
      try {
        return await this.createChineseVideoReelDraft({
          sourceUrl: picked.url,
          hintTitle: picked.title,
          startSec: 0,
          maxDurationSec: Math.min(maxDurationSec, Math.ceil(picked.durationSec ?? maxDurationSec) + 2),
          requireSpokenMandarin: true,
          rejectStaticVideo: true,
          agentTrace: [
            ...(options?.agentTrace ?? []),
            `Auto-săn FULL clip Bilibili mega-viral (${(picked.viewCount ?? 0).toLocaleString()} views, ${picked.durationSec}s): ${picked.url}`,
          ],
        });
      } catch (err) {
        const msg = (err as Error).message || '';
        if (msg.includes('GEMINI_QUOTA_EXHAUSTED')) {
          quotaExhaustedMsg = msg;
          break;
        }
        if (msg.includes('NO_SPOKEN_MANDARIN')) {
          noSpeechCount += 1;
          continue;
        }
        if (msg.includes('STATIC_IMAGE_VIDEO')) {
          staticCount += 1;
          continue;
        }
        console.warn(`[ViralReel] Bỏ qua clip Bilibili lỗi: ${msg.slice(0, 140)}`);
      }
    }

    if (quotaExhaustedMsg) {
      throw new Error(quotaExhaustedMsg);
    }

    const reasons: string[] = [];
    if (noSpeechCount > 0) {
      reasons.push(`${noSpeechCount} clip không đủ giọng nói/hát tiếng Trung rõ ràng`);
    }
    if (staticCount > 0) {
      reasons.push(`${staticCount} clip là ảnh tĩnh bị lọc bỏ`);
    }
    const reasonDetail = reasons.length > 0 ? ` (${reasons.join('; ')})` : '';
    throw new Error(
      `Không tìm thấy clip Bilibili triệu view phù hợp cho chủ đề "${topic}"${reasonDetail}. Mẹo nhanh: bạn có thể gửi thẳng file MP4 Douyin/Bilibili vào Zalo hoặc thư mục data/inbox để bot edit sub 3 dòng ngay.`,
    );
  }

  async generateWeeklyCalendar(): Promise<WeeklyCalendarItem[]> {
    const recentTitles = this.store
      .listDrafts()
      .slice(0, 12)
      .map((d) => `${d.format}: ${d.title}`);
    return this.ai.generateWeeklyCalendar(recentTitles);
  }

  /**
   * Publishes (or schedules directly on Facebook) a saved draft via Meta Graph API v22.0.
   * Enforces a 3-layer idempotency & anti-duplicate lock (in-memory lock + disk `publishing` status
   * + already-published/sourceUrl/mediaPath check) so a post can NEVER be double-published!
   */
  async publishDraft(
    draftId: string,
    scheduledForIso?: string,
    options?: { force?: boolean },
  ): Promise<{ draft: PostDraft; result: PublishResult }> {
    this.store.reloadFromDisk();
    const draft = this.store.getDraft(draftId);
    if (!draft) {
      throw new Error(`Không tìm thấy bản nháp với ID "${draftId}".`);
    }

    if (this.publishingLocks.has(draft.id) || draft.status === 'publishing') {
      throw new Error(
        `Bài "${draft.title}" (${draft.id}) đang trong quá trình đăng lên Facebook — đã tự động chặn đăng trùng!`,
      );
    }

    if (!options?.force && (draft.status === 'published' || draft.status === 'scheduled')) {
      throw new Error(
        `Bài "${draft.title}" (${draft.id}) đã được ${draft.status === 'published' ? 'đăng' : 'hẹn giờ'} trước đó (${draft.facebookPermalink || draft.facebookPostId || 'Facebook'}) — đã tự động chặn đăng trùng!`,
      );
    }

    if (!options?.force) {
      const primaryMedia = draft.mediaPaths[0] ? path.resolve(draft.mediaPaths[0]) : '';
      const normTitle = draft.title.trim().toLowerCase().replace(/\s+/g, ' ');
      const existingDup = this.store.listDrafts().find((other) => {
        if (other.id === draft.id) return false;
        if (other.status !== 'published' && other.status !== 'scheduled' && other.status !== 'publishing') {
          return false;
        }
        if (draft.sourceUrl && other.sourceUrl && other.sourceUrl === draft.sourceUrl) {
          return true;
        }
        if (
          primaryMedia &&
          other.mediaPaths[0] &&
          path.resolve(other.mediaPaths[0]) === primaryMedia
        ) {
          return true;
        }
        if (
          normTitle.length >= 12 &&
          other.title.trim().toLowerCase().replace(/\s+/g, ' ') === normTitle
        ) {
          return true;
        }
        return false;
      });
      if (existingDup) {
        throw new Error(
          `Nội dung/video này đã tồn tại trên Fanpage ở bài "${existingDup.title}" (${existingDup.facebookPermalink || existingDup.id}) — đã tự động chặn đăng trùng!`,
        );
      }
    }

    this.publishingLocks.add(draft.id);
    await this.store.updateDraft(draft.id, { status: 'publishing', lastError: undefined });

    let result: PublishResult;
    try {
      if (draft.mediaType === 'reel') {
        const videoPath = draft.mediaPaths[0];
        let durationSec = Number(draft.metadata?.durationSec ?? 0);
        if ((!Number.isFinite(durationSec) || durationSec <= 0) && videoPath && fs.existsSync(videoPath)) {
          try {
            const probed = await probeVideo(videoPath);
            durationSec = probed.durationSec;
          } catch {
            durationSec = 0;
          }
        }

        // Meta's /video_reels API enforces a hard 3–90s limit and silently drops longer videos!
        // Route videos > 90s automatically through Page's standard /videos API (supports up to 240 min).
        if (durationSec > 90) {
          console.log(
            `📹 [Publish] Video dài ${durationSec.toFixed(1)}s (>90s) -> tự động chuyển sang cổng Page /videos chuẩn để không bị Facebook nuốt bài!`,
          );
          result = await this.facebook.publishVideo(
            videoPath,
            draft.caption,
            draft.title,
            scheduledForIso,
          );
        } else {
          result = await this.facebook.publishReel(
            videoPath,
            draft.caption,
            scheduledForIso,
          );
        }
      } else if (draft.mediaType === 'carousel' && draft.mediaPaths.length > 1) {
        result = await this.facebook.publishCarousel(
          draft.mediaPaths,
          draft.caption,
          scheduledForIso,
        );
      } else if (draft.mediaPaths.length >= 1) {
        result = await this.facebook.publishPhoto(
          draft.mediaPaths[0],
          draft.caption,
          scheduledForIso,
        );
      } else {
        result = await this.facebook.publishText(draft.caption, scheduledForIso);
      }

      // Auto-drop first comment immediately when publishing live (keeps link out of main caption for higher reach!)
      if (!scheduledForIso && draft.firstComment && draft.format !== 'quiz') {
        await this.facebook.postFirstComment(result.postId, draft.firstComment);
      }

      // Optional automatic TikTok cross-post for live 9:16 Reels (best-effort — never breaks Facebook publish!)
      let tiktokMeta: Record<string, unknown> | undefined;
      if (
        !scheduledForIso &&
        draft.mediaType === 'reel' &&
        draft.mediaPaths[0] &&
        this.config.tiktok.autoCrosspost &&
        this.tiktok.isConfigured
      ) {
        try {
          const ttResults = await this.tiktok.uploadVideoToAllEnabledAccounts({
            videoPath: draft.mediaPaths[0],
            caption: draft.caption,
            mode: this.config.tiktok.postMode,
            privacyLevel: this.config.tiktok.privacyLevel,
            pollStatus: true,
          });
          const firstOk = ttResults.find((r) => r.ok)?.result;
          tiktokMeta = {
            tiktokChannels: ttResults.map((r) => ({
              openId: r.openId,
              displayName: r.displayName,
              ok: r.ok,
              publishId: r.result?.publishId,
              status: r.result?.status,
              error: r.error,
            })),
            ...(firstOk
              ? {
                  tiktokPublishId: firstOk.publishId,
                  tiktokStatus: firstOk.status,
                  tiktokMode: firstOk.mode,
                }
              : {}),
          };
          const okCount = ttResults.filter((r) => r.ok).length;
          console.log(
            `🎵 [TikTok Multi-Channel Cross-Post] Đã đẩy video sang ${okCount}/${ttResults.length} kênh TikTok!`,
          );
        } catch (ttErr) {
          console.error(
            `⚠️ [TikTok Cross-Post] Lỗi đẩy song song sang TikTok (Facebook vẫn đăng thành công): ${(ttErr as Error).message}`,
          );
          tiktokMeta = { tiktokError: (ttErr as Error).message };
        }
      }

      const updated = await this.store.updateDraft(draft.id, {
        status: scheduledForIso ? 'scheduled' : 'published',
        scheduledFor: result.scheduledFor ?? scheduledForIso,
        publishedAt: scheduledForIso ? undefined : new Date().toISOString(),
        facebookPostId: result.postId,
        facebookPermalink: result.permalink,
        lastError: undefined,
        ...(tiktokMeta
          ? { metadata: { ...(draft.metadata ?? {}), ...tiktokMeta } }
          : {}),
      });

      return { draft: updated ?? draft, result };
    } catch (err) {
      await this.store.updateDraft(draft.id, {
        status: 'failed',
        lastError: (err as Error).message,
      });
      throw err;
    } finally {
      this.publishingLocks.delete(draft.id);
    }
  }
}
