import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BotState, ChatTurn, PostDraft, WatchlistSource } from './types.js';

const DEFAULT_STATE: BotState = {
  version: 1,
  mangaEpisodeCounter: 0,
  drafts: [],
  usedVocabKeys: [],
  usedGrammarSlugs: [],
  watchlist: [],
  slotRunLog: {},
  telegramOffset: 0,
  pendingCaptionEdits: {},
  chatSessions: {},
  antigravityConversations: {},
};

export class StateStore {
  private state: BotState;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {
    this.state = this.loadFromDisk();
  }

  private loadFromDisk(): BotState {
    try {
      if (!fs.existsSync(this.filePath)) {
        return structuredClone(DEFAULT_STATE);
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<BotState>;
      return {
        ...structuredClone(DEFAULT_STATE),
        ...parsed,
        drafts: Array.isArray(parsed.drafts) ? parsed.drafts : [],
        usedVocabKeys: Array.isArray(parsed.usedVocabKeys) ? parsed.usedVocabKeys : [],
        usedGrammarSlugs: Array.isArray(parsed.usedGrammarSlugs) ? parsed.usedGrammarSlugs : [],
        watchlist: Array.isArray(parsed.watchlist) ? parsed.watchlist : [],
        slotRunLog: parsed.slotRunLog && typeof parsed.slotRunLog === 'object' ? parsed.slotRunLog : {},
        pendingCaptionEdits:
          parsed.pendingCaptionEdits && typeof parsed.pendingCaptionEdits === 'object'
            ? parsed.pendingCaptionEdits
            : {},
        chatSessions:
          parsed.chatSessions && typeof parsed.chatSessions === 'object'
            ? parsed.chatSessions
            : {},
        antigravityConversations:
          parsed.antigravityConversations &&
          typeof parsed.antigravityConversations === 'object'
            ? parsed.antigravityConversations
            : {},
      };
    } catch {
      return structuredClone(DEFAULT_STATE);
    }
  }

  private persist(): Promise<void> {
    const snapshot = JSON.stringify(this.state, null, 2);
    this.writeChain = this.writeChain.then(async () => {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, snapshot, 'utf8');
      fs.renameSync(tmpPath, this.filePath);
    });
    return this.writeChain;
  }

  getSnapshot(): BotState {
    return structuredClone(this.state);
  }

  async nextMangaEpisodeNumber(): Promise<number> {
    this.state.mangaEpisodeCounter += 1;
    await this.persist();
    return this.state.mangaEpisodeCounter;
  }

  listDrafts(status?: PostDraft['status']): PostDraft[] {
    const items = status
      ? this.state.drafts.filter((d) => d.status === status)
      : this.state.drafts;
    return [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getDraft(id: string): PostDraft | undefined {
    return this.state.drafts.find((d) => d.id === id);
  }

  async createDraft(
    input: Omit<PostDraft, 'id' | 'createdAt' | 'updatedAt'>,
  ): Promise<PostDraft> {
    const now = new Date().toISOString();
    const draft: PostDraft = {
      ...input,
      id: `fp_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      createdAt: now,
      updatedAt: now,
    };
    this.state.drafts.unshift(draft);
    if (this.state.drafts.length > 500) {
      this.state.drafts = this.state.drafts.slice(0, 500);
    }
    await this.persist();
    return structuredClone(draft);
  }

  async updateDraft(
    id: string,
    patch: Partial<Omit<PostDraft, 'id' | 'createdAt'>>,
  ): Promise<PostDraft | undefined> {
    const idx = this.state.drafts.findIndex((d) => d.id === id);
    if (idx < 0) return undefined;
    const updated: PostDraft = {
      ...this.state.drafts[idx],
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.state.drafts[idx] = updated;
    await this.persist();
    return structuredClone(updated);
  }

  getUsedVocabKeys(): Set<string> {
    return new Set(this.state.usedVocabKeys);
  }

  async markVocabUsed(keys: string[]): Promise<void> {
    const set = new Set(this.state.usedVocabKeys);
    for (const key of keys) set.add(key);
    this.state.usedVocabKeys = [...set].slice(-4000);
    await this.persist();
  }

  getUsedGrammarSlugs(): Set<string> {
    return new Set(this.state.usedGrammarSlugs);
  }

  async markGrammarUsed(slug: string): Promise<void> {
    const set = new Set(this.state.usedGrammarSlugs);
    set.add(slug);
    this.state.usedGrammarSlugs = [...set];
    await this.persist();
  }

  listWatchlist(): WatchlistSource[] {
    return structuredClone(this.state.watchlist);
  }

  async addWatchlistSource(url: string, label: string): Promise<WatchlistSource> {
    const existing = this.state.watchlist.find((w) => w.url === url);
    if (existing) return structuredClone(existing);
    const source: WatchlistSource = {
      id: `wl_${crypto.randomBytes(4).toString('hex')}`,
      url,
      label: label.trim() || url,
      addedAt: new Date().toISOString(),
      processedVideoIds: [],
    };
    this.state.watchlist.push(source);
    await this.persist();
    return structuredClone(source);
  }

  async removeWatchlistSource(idOrUrl: string): Promise<boolean> {
    const before = this.state.watchlist.length;
    this.state.watchlist = this.state.watchlist.filter(
      (w) => w.id !== idOrUrl && w.url !== idOrUrl,
    );
    if (this.state.watchlist.length !== before) {
      await this.persist();
      return true;
    }
    return false;
  }

  async markWatchlistVideoProcessed(sourceId: string, videoId: string): Promise<void> {
    const item = this.state.watchlist.find((w) => w.id === sourceId);
    if (!item) return;
    if (!item.processedVideoIds.includes(videoId)) {
      item.processedVideoIds.push(videoId);
      if (item.processedVideoIds.length > 300) {
        item.processedVideoIds = item.processedVideoIds.slice(-300);
      }
    }
    item.lastCheckedAt = new Date().toISOString();
    await this.persist();
  }

  hasSlotRun(slotKey: string): boolean {
    return Boolean(this.state.slotRunLog[slotKey]);
  }

  async markSlotRun(slotKey: string, draftId: string): Promise<void> {
    this.state.slotRunLog[slotKey] = draftId;
    const keys = Object.keys(this.state.slotRunLog).sort();
    if (keys.length > 180) {
      for (const old of keys.slice(0, keys.length - 180)) {
        delete this.state.slotRunLog[old];
      }
    }
    await this.persist();
  }

  getTelegramOffset(): number {
    return this.state.telegramOffset;
  }

  async setTelegramOffset(offset: number): Promise<void> {
    this.state.telegramOffset = offset;
    await this.persist();
  }

  getPendingCaptionEdit(chatId: string): string | undefined {
    return this.state.pendingCaptionEdits[chatId];
  }

  async setPendingCaptionEdit(chatId: string, draftId: string | null): Promise<void> {
    if (draftId === null) {
      delete this.state.pendingCaptionEdits[chatId];
    } else {
      this.state.pendingCaptionEdits[chatId] = draftId;
    }
    await this.persist();
  }

  getChatHistory(chatId: string, maxTurns = 16): ChatTurn[] {
    const history = this.state.chatSessions[chatId] ?? [];
    return structuredClone(history.slice(-maxTurns));
  }

  async appendChatTurns(chatId: string, turns: ChatTurn[]): Promise<void> {
    const current = this.state.chatSessions[chatId] ?? [];
    this.state.chatSessions[chatId] = [...current, ...turns].slice(-24);
    await this.persist();
  }

  async clearChatHistory(chatId: string): Promise<void> {
    delete this.state.chatSessions[chatId];
    await this.persist();
  }

  /**
   * Reloads latest state.json from disk (essential when external Antigravity CLI turns
   * invoke `pnpm fanpage:cli ...` in a child process and write new drafts).
   */
  reloadFromDisk(): void {
    this.state = this.loadFromDisk();
  }

  getAntigravityConversationId(chatId: string): string | undefined {
    return this.state.antigravityConversations[chatId];
  }

  async setAntigravityConversationId(
    chatId: string,
    conversationId: string | null,
  ): Promise<void> {
    if (conversationId === null) {
      delete this.state.antigravityConversations[chatId];
    } else {
      this.state.antigravityConversations[chatId] = conversationId;
    }
    await this.persist();
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }
}
