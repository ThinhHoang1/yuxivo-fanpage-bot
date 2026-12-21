export type PostFormat =
  | 'manga'
  | 'vocab'
  | 'grammar'
  | 'quiz'
  | 'slang-trap'
  | 'hanzi-story'
  | 'chinese-reel'
  | 'vocab-reel'
  | 'vocab-meme-reel'
  | 'listening-reel'
  | 'story-reel'
  | 'native-reel'
  | 'reflex-reel';

export type DailySlotFormat =
  | 'manga'
  | 'vocab'
  | 'grammar'
  | 'quiz'
  | 'slang-trap'
  | 'hanzi-story'
  | 'vocab-reel'
  | 'vocab-meme-reel'
  | 'listening-reel'
  | 'story-reel'
  | 'motivation-reel'
  | 'native-reel'
  | 'reflex-reel'
  | 'viral-reel'
  | 'douyin-street-reel'
  | 'agent';

export type MediaType = 'photo' | 'carousel' | 'reel' | 'text';

export type DraftStatus =
  | 'pending_approval'
  | 'publishing'
  | 'scheduled'
  | 'published'
  | 'rejected'
  | 'failed';

export interface VocabItem {
  key: string;
  simplified: string;
  traditional: string;
  pinyin: string;
  partOfSpeech: string;
  hskLevel: number;
  meaningVi: string;
  meaningEn: string;
  exampleZh: string;
  examplePinyin: string;
  exampleVi: string;
}

export interface GrammarItem {
  slug: string;
  pattern: string;
  patternPinyin: string;
  titleVi: string;
  titleEn: string;
  explanationVi: string;
  hskLevel: number;
  examples: Array<{
    zh: string;
    pinyin: string;
    vi: string;
  }>;
}

export interface QuizPayload {
  questionVi: string;
  promptZh: string;
  promptPinyinHint?: string;
  options: Array<{ label: 'A' | 'B' | 'C' | 'D'; text: string }>;
  correctLabel: 'A' | 'B' | 'C' | 'D';
  explanationVi: string;
  hskLevel: number;
  topicTag: string;
}

export interface SlangTrapPayload {
  mode: 'tone-trap' | 'douyin-slang';
  badgeVi: string;
  titleVi: string;
  subtitleVi: string;
  /** For tone-trap: 2 confusingly similar entries; for douyin-slang: [literal, actual] */
  leftItem: {
    labelVi: string;
    zh: string;
    pinyin: string;
    meaningVi: string;
  };
  rightItem: {
    labelVi: string;
    zh: string;
    pinyin: string;
    meaningVi: string;
  };
  dialoguePanda: { zh: string; pinyin: string; vi: string };
  dialogueDuck: { zh: string; pinyin: string; vi: string };
  memoryTipVi: string;
  hskLevel: number;
  caption: string;
  firstComment: string;
}

export interface HanziStoryItem {
  char: string;
  pinyin: string;
  meaningVi: string;
  parts: Array<{ radical: string; meaningVi: string }>;
  storyVi: string;
}

export interface HanziStoryPayload {
  titleVi: string;
  subtitleVi: string;
  themeTag: string;
  hskLevel: number;
  items: HanziStoryItem[];
  caption: string;
  firstComment: string;
}

export interface NativeVsTextbookItem {
  situationVi: string;
  textbookZh: string;
  textbookPinyin: string;
  textbookVi?: string;
  textbookNoteVi: string;
  nativeZh: string;
  nativePinyin: string;
  nativeVi: string;
}

export interface NativeVsTextbookScript {
  hskLevel: number;
  titleVi: string;
  hookBannerVi: string;
  items: NativeVsTextbookItem[];
  caption: string;
  firstComment: string;
}

export interface ReflexChallengeItem {
  promptVi: string;
  hintVi: string;
  answerZh: string;
  answerPinyin: string;
  answerVi: string;
}

export interface ReflexChallengeScript {
  hskLevel: number;
  titleVi: string;
  hookBannerVi: string;
  items: ReflexChallengeItem[];
  caption: string;
  firstComment: string;
}

export type BubblePosition =
  | 'top-left'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-right';

export interface MangaPanel {
  index: number;
  scenePromptEn: string;
  speaker: string;
  dialogueZh: string;
  dialoguePinyin: string;
  dialogueVi: string;
  sfx?: string;
  bubblePosition: BubblePosition;
  imagePath?: string;
  usedAiImage?: boolean;
}

export interface MangaEpisode {
  episodeNumber: number;
  titleVi: string;
  titleZh: string;
  hookVi: string;
  themeTag: string;
  mood: 'funny' | 'wholesome' | 'relatable' | 'clever';
  targetWords: Array<{
    zh: string;
    pinyin: string;
    vi: string;
  }>;
  panels: MangaPanel[];
  caption: string;
  firstComment: string;
}

export interface SubtitleSegment {
  startSec: number;
  endSec: number;
  zh: string;
  pinyin: string;
  vi: string;
}

export interface VideoTranscriptionResult {
  hasSpokenMandarin: boolean;
  speechRatioPercent: number;
  hookTitleVi: string;
  summaryVi: string;
  segments: SubtitleSegment[];
  vocabHighlights: Array<{
    zh: string;
    pinyin: string;
    vi: string;
  }>;
  caption: string;
  firstComment: string;
}

export interface QualityReviewResult {
  score: number;
  passed: boolean;
  strengths: string[];
  issues: string[];
  improvedCaption?: string;
}

export interface PostDraft {
  id: string;
  format: PostFormat;
  mediaType: MediaType;
  title: string;
  caption: string;
  firstComment?: string;
  mediaPaths: string[];
  status: DraftStatus;
  createdAt: string;
  updatedAt: string;
  scheduledFor?: string;
  publishedAt?: string;
  facebookPostId?: string;
  facebookPermalink?: string;
  telegramChatId?: string;
  telegramMessageId?: number;
  sourceKey?: string;
  sourceUrl?: string;
  aiQualityScore?: number;
  aiReviewNotes?: string;
  agentTrace?: string[];
  lastError?: string;
  metadata?: Record<string, unknown>;
}

export interface WatchlistSource {
  id: string;
  url: string;
  label: string;
  addedAt: string;
  lastCheckedAt?: string;
  processedVideoIds: string[];
}

export interface ChatTurn {
  role: 'user' | 'model';
  text: string;
  timestamp: string;
}

export interface BotState {
  version: number;
  mangaEpisodeCounter: number;
  drafts: PostDraft[];
  usedVocabKeys: string[];
  usedGrammarSlugs: string[];
  watchlist: WatchlistSource[];
  slotRunLog: Record<string, string>;
  telegramOffset: number;
  pendingCaptionEdits: Record<string, string>;
  chatSessions: Record<string, ChatTurn[]>;
  antigravityConversations: Record<string, string>;
}

export interface WeeklyCalendarItem {
  day: string;
  timeSlot: string;
  format: PostFormat;
  topicVi: string;
  targetHsk: string;
  hookIdea: string;
}
