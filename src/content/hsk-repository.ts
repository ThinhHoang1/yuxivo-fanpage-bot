import fs from 'node:fs';
import path from 'node:path';
import type { GrammarItem, VocabItem } from '../core/types.js';

interface RawHsk1Vocab {
  simplified: string;
  traditional?: string;
  pinyin: string;
  partOfSpeech?: string;
  hskLevel?: number;
  exampleSentenceZh?: string;
  examplePinyin?: string;
  translations?: {
    en?: { meaning?: string; exampleTranslation?: string };
    vi?: { meaning?: string; exampleTranslation?: string };
  };
}

interface RawCompleteHskForm {
  t?: string;
  i?: { y?: string };
  m?: string[];
}

interface RawCompleteHskEntry {
  s: string;
  l?: string[];
  p?: string[];
  f?: RawCompleteHskForm[];
}

interface RawGrammarEntry {
  slug: string;
  pattern: string;
  patternPinyin?: string;
  titleEn: string;
  titleVi: string;
  explanationVi: string;
  hskLevel?: number;
  examples?: Array<{
    zh: string;
    pinyin: string;
    vi: string;
  }>;
}

function parseHskLevelTag(tags?: string[]): number {
  if (!Array.isArray(tags)) return 1;
  for (const tag of tags) {
    const m = /^[no](\d)$/.exec(tag);
    if (m) {
      const n = Number(m[1]);
      if (n >= 1 && n <= 6) return n;
    }
  }
  return 0;
}

function normalizePos(pos?: string): string {
  const map: Record<string, string> = {
    n: 'danh từ',
    v: 'động từ',
    a: 'tính từ',
    d: 'phó từ',
    p: 'giới từ',
    c: 'liên từ',
    r: 'đại từ',
    q: 'lượng từ',
    m: 'số từ',
    e: 'thán từ',
    y: 'trợ từ',
    greeting: 'chào hỏi',
    verb: 'động từ',
    noun: 'danh từ',
    adjective: 'tính từ',
    adverb: 'phó từ',
    phrase: 'cụm từ',
  };
  if (!pos) return 'từ vựng';
  return map[pos.toLowerCase()] ?? pos;
}

export class HskRepository {
  private vocabCache: VocabItem[] | null = null;
  private grammarCache: GrammarItem[] | null = null;

  constructor(private readonly contentDir: string) {}

  loadVocabulary(): VocabItem[] {
    if (this.vocabCache) return this.vocabCache;

    const byKey = new Map<string, VocabItem>();

    // 1. Curated HSK 1 dataset (has rich Vietnamese example sentences)
    const hsk1Path = path.join(this.contentDir, 'vocabulary', 'hsk1-vocabulary.json');
    if (fs.existsSync(hsk1Path)) {
      const hsk1Raw = JSON.parse(fs.readFileSync(hsk1Path, 'utf8')) as RawHsk1Vocab[];
      for (const row of hsk1Raw) {
        const meaningVi = row.translations?.vi?.meaning?.trim();
        if (!row.simplified || !row.pinyin || !meaningVi) continue;
        const key = `${row.simplified}|${row.pinyin}`;
        byKey.set(key, {
          key,
          simplified: row.simplified,
          traditional: row.traditional || row.simplified,
          pinyin: row.pinyin,
          partOfSpeech: normalizePos(row.partOfSpeech),
          hskLevel: row.hskLevel ?? 1,
          meaningVi,
          meaningEn: row.translations?.en?.meaning?.trim() || '',
          exampleZh: row.exampleSentenceZh || `${row.simplified}。`,
          examplePinyin: row.examplePinyin || row.pinyin,
          exampleVi: row.translations?.vi?.exampleTranslation || meaningVi,
        });
      }
    }

    // 2. Complete HSK 1-6 dataset paired with Vietnamese translations
    const completePath = path.join(
      this.contentDir,
      'vocabulary',
      'complete-hsk-vocabulary.min.json',
    );
    const viMapPath = path.join(
      this.contentDir,
      'vocabulary',
      'hsk-vi-translations.json',
    );
    if (fs.existsSync(completePath) && fs.existsSync(viMapPath)) {
      const viMap = JSON.parse(fs.readFileSync(viMapPath, 'utf8')) as Record<
        string,
        string
      >;
      const entries = JSON.parse(
        fs.readFileSync(completePath, 'utf8'),
      ) as RawCompleteHskEntry[];

      for (const entry of entries) {
        const form = entry.f?.[0];
        const pinyin = form?.i?.y?.trim();
        if (!entry.s || !pinyin) continue;
        const level = parseHskLevelTag(entry.l);
        if (level < 1 || level > 6) continue;

        const key = `${entry.s}|${pinyin}`;
        if (byKey.has(key)) continue;

        const meaningVi = viMap[key]?.trim();
        if (!meaningVi) continue;

        const meaningEn = form?.m?.[0]?.trim() || '';
        byKey.set(key, {
          key,
          simplified: entry.s,
          traditional: form?.t || entry.s,
          pinyin,
          partOfSpeech: normalizePos(entry.p?.[0]),
          hskLevel: level,
          meaningVi,
          meaningEn,
          exampleZh: `我今天学会了“${entry.s}”。`,
          examplePinyin: `Wǒ jīntiān xuéhuì le "${pinyin}".`,
          exampleVi: `Hôm nay mình đã học được từ "${entry.s}" (${meaningVi}).`,
        });
      }
    }

    this.vocabCache = [...byKey.values()];
    return this.vocabCache;
  }

  loadGrammar(): GrammarItem[] {
    if (this.grammarCache) return this.grammarCache;
    const grammarPath = path.join(this.contentDir, 'grammar', 'hsk1-grammar.json');
    if (!fs.existsSync(grammarPath)) {
      this.grammarCache = [];
      return this.grammarCache;
    }
    const raw = JSON.parse(fs.readFileSync(grammarPath, 'utf8')) as RawGrammarEntry[];
    this.grammarCache = raw
      .filter((g) => Boolean(g.slug && g.pattern && g.titleVi && g.explanationVi))
      .map((g) => ({
        slug: g.slug,
        pattern: g.pattern,
        patternPinyin: g.patternPinyin || g.pattern,
        titleVi: g.titleVi,
        titleEn: g.titleEn,
        explanationVi: g.explanationVi,
        hskLevel: g.hskLevel ?? 1,
        examples: (g.examples ?? []).slice(0, 3),
      }));
    return this.grammarCache;
  }

  pickFreshVocab(options: {
    hskLevel?: number;
    count?: number;
    excludeKeys?: Set<string>;
    preferWithRealExamples?: boolean;
  } = {}): VocabItem[] {
    const {
      hskLevel,
      count = 1,
      excludeKeys = new Set<string>(),
      preferWithRealExamples = false,
    } = options;

    const all = this.loadVocabulary();
    let pool = hskLevel ? all.filter((v) => v.hskLevel === hskLevel) : all;
    if (pool.length === 0) pool = all;

    let fresh = pool.filter((v) => !excludeKeys.has(v.key));
    if (fresh.length < count) {
      fresh = pool;
    }

    if (preferWithRealExamples) {
      const rich = fresh.filter((v) => !v.exampleZh.startsWith('我今天学会了'));
      if (rich.length >= count) fresh = rich;
    }

    // Fisher-Yates partial shuffle
    const copy = [...fresh];
    const selected: VocabItem[] = [];
    const target = Math.min(count, copy.length);
    for (let i = 0; i < target; i++) {
      const randIdx = i + Math.floor(Math.random() * (copy.length - i));
      [copy[i], copy[randIdx]] = [copy[randIdx], copy[i]];
      selected.push(copy[i]);
    }
    return selected;
  }

  searchVocab(query: string, limit = 10): VocabItem[] {
    const q = query.trim().toLowerCase();
    if (!q) return this.pickFreshVocab({ count: limit });
    return this.loadVocabulary()
      .filter(
        (v) =>
          v.simplified.includes(query.trim()) ||
          v.pinyin.toLowerCase().includes(q) ||
          v.meaningVi.toLowerCase().includes(q) ||
          v.meaningEn.toLowerCase().includes(q),
      )
      .slice(0, limit);
  }

  pickFreshGrammar(excludeSlugs = new Set<string>()): GrammarItem {
    const all = this.loadGrammar();
    if (all.length === 0) {
      throw new Error('Không tìm thấy dữ liệu ngữ pháp trong content/grammar/hsk1-grammar.json.');
    }
    const fresh = all.filter((g) => !excludeSlugs.has(g.slug));
    const pool = fresh.length > 0 ? fresh : all;
    const idx = Math.floor(Math.random() * pool.length);
    return pool[idx];
  }

  getStats(): {
    totalVocab: number;
    vocabByLevel: Record<number, number>;
    totalGrammar: number;
  } {
    const vocab = this.loadVocabulary();
    const vocabByLevel: Record<number, number> = {};
    for (const v of vocab) {
      vocabByLevel[v.hskLevel] = (vocabByLevel[v.hskLevel] ?? 0) + 1;
    }
    return {
      totalVocab: vocab.length,
      vocabByLevel,
      totalGrammar: this.loadGrammar().length,
    };
  }
}
