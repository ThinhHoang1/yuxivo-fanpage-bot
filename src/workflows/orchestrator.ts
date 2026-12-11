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
import { CardRenderer } from '../media/card-renderer.js';
import { composeThreePanelComicStrip } from '../media/comic-strip-renderer.js';
import { ListeningReelStudio } from '../media/listening-reel-studio.js';
import { MangaArtist } from '../media/manga-artist.js';
import { ReelsStudio } from '../media/reels-studio.js';
import {
  StoryPodcastReelStudio,
  type StoryNarrator,
} from '../media/story-podcast-reel-studio.js';
import type { BgVideoCategory } from '../media/background-video-source.js';
import {
  detectStaticSlideshowVideo,
  downloadChineseVideo,
  isLikelyStaticMusicVideo,
  listSourceChannelVideos,
  probeVideo,
  searchBilibiliPopularChineseVideos,
} from '../media/video-downloader.js';
import { VideoTranscriber } from '../media/video-transcriber.js';
import { VocabMemeReelStudio } from '../media/vocab-meme-reel-studio.js';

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
  readonly facebook: FacebookGraphClient;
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
    this.facebook = new FacebookGraphClient(config);
  }

  async close(): Promise<void> {
    await this.renderer.close();
    await this.vocabMemeReels.close();
    await this.listeningReels.close();
    await this.storyReels.close();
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
    const recentRoots = this.store
      .listDrafts()
      .filter((d) => d.format === 'vocab-meme-reel')
      .slice(0, 20)
      .map((d) => String(d.metadata?.rootChar ?? ''))
      .filter(Boolean);

    const script = await this.ai.generateVocabMemeReelScript({
      rootChar: options.rootChar,
      hskLevel: options.hskLevel,
      excludeRoots: recentRoots,
    });

    const outPath = path.join(
      this.config.paths.outputDir,
      `vocab-meme-reel-${sanitizeSlug(script.rootPinyin || 'root')}-${Date.now()}.mp4`,
    );

    const rendered = await this.vocabMemeReels.renderReel({
      script,
      outputVideoPath: outPath,
      tmpDir: this.config.paths.tmpDir,
    });

    const review = await this.ai.reviewDraftQuality({
      format: 'vocab-meme-reel',
      title: script.titleVi,
      caption: script.caption,
      extraContext: `Reels mở rộng chữ "${script.rootChar} (${script.rootPinyin})": ${script.items
        .map((i) => `${i.zh} (${i.pinyin}) = ${i.meaningVi}`)
        .join(' | ')}`,
    });

    const memeCount = rendered.resolvedMemes.filter((m) => m.source !== 'fallback-card').length;
    return this.store.createDraft({
      format: 'vocab-meme-reel',
      mediaType: 'reel',
      title: script.titleVi,
      caption: review.improvedCaption || script.caption,
      firstComment: script.firstComment,
      mediaPaths: [rendered.outputVideoPath],
      status: 'pending_approval',
      sourceKey: `vocab-meme:${script.rootChar}`,
      aiQualityScore: review.score,
      aiReviewNotes: `Reels Từ vựng + Meme (${rendered.durationSec.toFixed(1)}s • ${rendered.wordCount} từ gốc "${script.rootChar}" • ${memeCount}/${rendered.wordCount} meme thật • Nữ/Nam)`,
      agentTrace: options.agentTrace,
      metadata: {
        durationSec: rendered.durationSec,
        hskLevel: script.hskLevel,
        rootChar: script.rootChar,
        rootPinyin: script.rootPinyin,
        memeSources: rendered.resolvedMemes.map((m) => `${m.zh}:${m.source}`),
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
      .slice(0, 15);
    const recentTitles = recentStories.map((d) => d.title);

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
      extraContext: `Podcast ${script.genreLabelVi} (${script.narrator === 'male' ? 'Nam chính' : 'Nữ chính'} kể, nền ${rendered.bgCategory}, ${rendered.lineCount} câu)`,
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
      aiReviewNotes: `Podcast Truyện TQ (${rendered.durationSec.toFixed(1)}s • ${rendered.lineCount} câu • nền ${rendered.bgCategory} • ${rendered.narrator === 'male' ? 'Nam' : 'Nữ'} kể)`,
      agentTrace: options.agentTrace,
      metadata: {
        durationSec: rendered.durationSec,
        hskLevel: script.hskLevel,
        genre: script.genreLabelVi,
        narrator: rendered.narrator,
        bgCategory: rendered.bgCategory,
        bgSource: rendered.bgSource,
        lineCount: rendered.lineCount,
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

      const edited = await this.reels.editChineseVideoToReel({
        inputVideoPath: rawVideoPath,
        outputVideoPath: outVideoPath,
        segments: transcript.segments,
        hookTitleVi: transcript.hookTitleVi,
        startSec,
        maxDurationSec: targetDuration,
        tmpDir: workDir,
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
        aiReviewNotes: `Sub 3 dòng (${transcript.segments.length} câu) • ${edited.durationSec}s • ${edited.layoutMode}`,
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
   * Scans configured Chinese video watchlist channels/playlists and prepares Reel drafts for unseen clips.
   */
  async scanWatchlistAndCreateDrafts(maxNewPerSource = 1): Promise<PostDraft[]> {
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
   * Pipeline 6B: Auto-hunts a fresh, high-view, standalone spoken-Mandarin viral Chinese video
   * (skipping multi-part clips & previously used URLs) and renders a full 9:16 bilingual Reel.
   */
  async createViralChineseReelDraft(options?: {
    topicHint?: string;
    maxDurationSec?: number;
    excludeUrls?: string[];
    agentTrace?: string[];
  }): Promise<PostDraft> {
    const rotatingTopics = [
      '街头唱歌 路人 惊艳 合唱 现场',
      '校园 唱歌 教室 操场 开口跪 现场',
      '街头演唱 隐藏高手 路人合唱 live',
      '重庆 8D 魔幻城市 旅游 实拍 vlog',
      '中国 街头美食 夜市 探店 vlog',
      '中国人在越南 旅游 美食 实拍',
      '大学 宿舍 唱歌 合唱 惊艳 现场',
      '街头 弹唱 吉他 合唱 路人 惊艳',
    ];
    const dayIdx = Math.floor(Date.now() / (24 * 60 * 60 * 1000));
    const todayPrefix = new Date().toISOString().slice(0, 10);
    const todayReelCount = this.store
      .listDrafts()
      .filter((d) => d.format === 'chinese-reel' && d.createdAt.startsWith(todayPrefix)).length;
    const topicIdx = (dayIdx * 4 + todayReelCount) % rotatingTopics.length;
    const topic = options?.topicHint?.trim() || rotatingTopics[topicIdx];
    const maxDurationSec = options?.maxDurationSec ?? 260;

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

    // Source 100% from native China mega-viral Bilibili feeds (Popular + Weekly Must-Watch + Top 100 +
    // Hall of Fame 10M-50M views, cross-posted by top China/Douyin creators) — ZERO YouTube dependency!
    // (User-sent Douyin links & MP4 files continue to be handled directly via createChineseVideoReelDraft.)
    const bilibiliHits = await searchBilibiliPopularChineseVideos({
      topicKeywords: topicTokens,
      minDurationSec: 35,
      maxDurationSec,
      maxPages: 6,
      minViewCount: 300_000,
    }).catch(() => []);

    const seen = new Set<string>();
    const candidates = bilibiliHits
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

      const updated = await this.store.updateDraft(draft.id, {
        status: scheduledForIso ? 'scheduled' : 'published',
        scheduledFor: result.scheduledFor ?? scheduledForIso,
        publishedAt: scheduledForIso ? undefined : new Date().toISOString(),
        facebookPostId: result.postId,
        facebookPermalink: result.permalink,
        lastError: undefined,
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
