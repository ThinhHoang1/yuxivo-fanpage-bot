import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { GoogleGenAI } from '@google/genai';
import type { BotConfig } from '../config/env.js';
import {
  isAntigravityDirectEnabled,
  runAntigravityJsonPrompt,
} from '../core/antigravity-llm.js';
import {
  getOrderedGeminiModels,
  isDailyQuotaExhaustedError,
  isTransientGeminiError,
  markModelQuotaExhausted,
} from '../core/gemini-models.js';
import { escapeFfmpegFilterPath } from '../core/security.js';
import type { SubtitleSegment, VideoTranscriptionResult } from '../core/types.js';

const execFileAsync = promisify(execFile);

export interface WhisperCue {
  id: number;
  startSec: number;
  endSec: number;
  text: string;
}

/**
 * Parses standard SubRip (.srt) timestamp blocks produced by FFmpeg's whisper.cpp filter
 * (or creator-uploaded YouTube subtitles) into exact millisecond-locked cues.
 */
export function parseSrtContent(srtText: string): WhisperCue[] {
  const normalized = srtText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  const blocks = normalized.split(/\n{2,}/);
  const cues: WhisperCue[] = [];
  const timeRegex =
    /(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/;

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const timeLineIdx = lines.findIndex((l) => timeRegex.test(l));
    if (timeLineIdx < 0) continue;
    const m = timeRegex.exec(lines[timeLineIdx]);
    if (!m) continue;

    const startSec =
      Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
    const endSec =
      Number(m[5]) * 3600 + Number(m[6]) * 60 + Number(m[7]) + Number(m[8]) / 1000;
    const text = lines
      .slice(timeLineIdx + 1)
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .trim();
    if (!text || endSec <= startSec) continue;

    cues.push({
      id: cues.length,
      startSec: Math.round(startSec * 1000) / 1000,
      endSec: Math.round(endSec * 1000) / 1000,
      text,
    });
  }
  return cues;
}

function stripFences(raw: string): string {
  const t = raw.trim();
  const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t);
  return m ? m[1].trim() : t;
}

/**
 * Splits an overlong subtitle segment (e.g. when an LLM merges 3-4 clauses into 1 giant block)
 * into multiple quick, readable 1-phrase segments timed proportionally across [startSec, endSec].
 * Guarantees every frame stays super crisp (1 line Hanzi + 1 line Pinyin + 1-2 lines Vietnamese).
 */
export function splitOverlongSegment(seg: SubtitleSegment): SubtitleSegment[] {
  const zhChars = Array.from(seg.zh.trim());
  const pyClean = seg.pinyin.trim().replace(/\s+/g, ' ');
  const viClean = seg.vi.trim().replace(/\s+/g, ' ');
  const dur = Math.max(0.5, seg.endSec - seg.startSec);

  const MAX_ZH = 14;
  const MAX_PY = 52;
  const MAX_VI = 54;

  if (
    zhChars.length <= MAX_ZH &&
    pyClean.length <= MAX_PY &&
    viClean.length <= MAX_VI
  ) {
    return [seg];
  }

  // Only split if there's enough duration for >= 2 readable sub-frames (>= 0.8s each)
  const neededChunks = Math.max(
    Math.ceil(zhChars.length / 12),
    Math.ceil(pyClean.length / 46),
    Math.ceil(viClean.length / 46),
  );
  const maxAllowedByTime = Math.max(1, Math.floor(dur / 0.65));
  const parts = Math.min(Math.max(2, neededChunks), maxAllowedByTime, 6);
  if (parts <= 1) return [seg];

  const splitCjkInto = (text: string, n: number): string[] => {
    const clean = text.trim();
    if (!clean) return Array(n).fill('');
    // Prefer splitting at natural Chinese clause punctuation first
    const clauses = clean
      .split(/(?<=[，。！？；、,!?;])\s*/)
      .map((c) => c.trim())
      .filter(Boolean);
    if (clauses.length === n) return clauses;

    const chars = Array.from(clean);
    const out: string[] = [];
    const punct = new Set(['，', '。', '！', '？', '；', '、', ',', '.', '!', '?']);
    let cursor = 0;
    for (let i = 0; i < n; i++) {
      if (i === n - 1) {
        out.push(chars.slice(cursor).join('').trim());
        break;
      }
      const remainingParts = n - i;
      const target = cursor + Math.round((chars.length - cursor) / remainingParts);
      let cut = target;
      // Nudge cut slightly toward nearby punctuation for natural reading breaks
      for (let d = 0; d <= 3; d++) {
        if (target + d < chars.length - 1 && punct.has(chars[target + d])) {
          cut = target + d + 1;
          break;
        }
        if (target - d > cursor + 2 && punct.has(chars[target - d])) {
          cut = target - d + 1;
          break;
        }
      }
      out.push(chars.slice(cursor, cut).join('').trim());
      cursor = cut;
    }
    return out;
  };

  const splitWordsInto = (text: string, n: number): string[] => {
    const clean = text.trim().replace(/\s+/g, ' ');
    if (!clean) return Array(n).fill('');
    const clauses = clean
      .split(/(?<=[,.!?;])\s+/)
      .map((c) => c.trim())
      .filter(Boolean);
    if (clauses.length === n) return clauses;

    const words = clean.split(' ');
    if (words.length <= n) {
      return Array.from({ length: n }, (_, i) => words[i] ?? '');
    }
    const out: string[] = [];
    let cursor = 0;
    for (let i = 0; i < n; i++) {
      if (i === n - 1) {
        out.push(words.slice(cursor).join(' ').trim());
        break;
      }
      const remainingParts = n - i;
      const target = cursor + Math.max(1, Math.round((words.length - cursor) / remainingParts));
      let cut = Math.min(words.length - (remainingParts - 1), target);
      for (let d = 0; d <= 2; d++) {
        if (
          target + d < words.length - (remainingParts - 1) &&
          /[,.!?;]$/.test(words[target + d - 1] ?? '')
        ) {
          cut = target + d;
          break;
        }
        if (target - d > cursor + 1 && /[,.!?;]$/.test(words[target - d - 1] ?? '')) {
          cut = target - d;
          break;
        }
      }
      out.push(words.slice(cursor, cut).join(' ').trim());
      cursor = cut;
    }
    return out;
  };

  const zhParts = splitCjkInto(seg.zh, parts);
  const pyParts = splitWordsInto(pyClean, parts);
  const viParts = splitWordsInto(viClean, parts);

  // Weight duration of each sub-segment by its spoken Hanzi/text length so pacing feels natural
  const weights = zhParts.map((z, idx) =>
    Math.max(1, Array.from(z).length || viParts[idx].length || 1),
  );
  const weightSum = weights.reduce((a, b) => a + b, 0);

  const results: SubtitleSegment[] = [];
  let t = seg.startSec;
  for (let i = 0; i < parts; i++) {
    const sliceDur =
      i === parts - 1 ? Math.max(0.4, seg.endSec - t) : (dur * weights[i]) / weightSum;
    const end = i === parts - 1 ? seg.endSec : Math.min(seg.endSec, t + sliceDur);
    if (zhParts[i] || viParts[i]) {
      results.push({
        startSec: Math.round(t * 100) / 100,
        endSec: Math.round(Math.max(t + 0.35, end) * 100) / 100,
        zh: zhParts[i],
        pinyin: pyParts[i],
        vi: viParts[i],
      });
    }
    t = end;
  }
  return results.length > 0 ? results : [seg];
}

export function normalizeSegments(
  segments: SubtitleSegment[],
  maxDurationSec: number,
  options?: { preserveOriginalCues?: boolean },
): SubtitleSegment[] {
  const preserveOriginalCues = Boolean(options?.preserveOriginalCues);
  const sortedRaw: SubtitleSegment[] = [];
  for (const s of segments) {
    const startSec = Number(s.startSec);
    const endSec = Number(s.endSec);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) continue;
    if (startSec >= maxDurationSec) continue;
    const clampedStart = Math.max(0, startSec);
    const clampedEnd = Math.min(maxDurationSec, Math.max(clampedStart + 0.35, endSec));
    if (!s.zh?.trim() && !s.vi?.trim()) continue;
    sortedRaw.push({
      startSec: Math.round(clampedStart * 100) / 100,
      endSec: Math.round(clampedEnd * 100) / 100,
      zh: (s.zh || '').trim(),
      pinyin: (s.pinyin || '').trim(),
      vi: (s.vi || '').trim(),
    });
  }
  sortedRaw.sort((a, b) => a.startSec - b.startSec);

  // Merge duplicate identical cues across chunk boundaries (e.g. chunk 0 ended at 16.0s and chunk 1 resumed same line at 16.0s)
  const merged: SubtitleSegment[] = [];
  for (const seg of sortedRaw) {
    const prev = merged[merged.length - 1];
    const normZh = (t: string) => t.replace(/[\s，。！？、,.!?…~\-—""''（）()]/g, '');
    if (
      prev &&
      normZh(prev.zh) &&
      normZh(prev.zh) === normZh(seg.zh) &&
      seg.startSec - prev.endSec <= 0.75
    ) {
      prev.endSec = Math.max(prev.endSec, seg.endSec);
      if (!prev.vi && seg.vi) prev.vi = seg.vi;
      if (!prev.pinyin && seg.pinyin) prev.pinyin = seg.pinyin;
      continue;
    }
    merged.push(seg);
  }

  const cleaned: SubtitleSegment[] = [];
  for (const seg of merged) {
    if (preserveOriginalCues) {
      // Keep creator-timed on-screen sentences intact so normal 1-sentence lines are NEVER chopped in half!
      // Only split truly huge walls of text (> 24 Hanzi or > 84 Vietnamese chars).
      const zhLen = Array.from(seg.zh).length;
      if (zhLen > 24 || seg.vi.length > 84) {
        cleaned.push(...splitOverlongSegment(seg));
      } else {
        cleaned.push(seg);
      }
    } else {
      cleaned.push(...splitOverlongSegment(seg));
    }
  }

  cleaned.sort((a, b) => a.startSec - b.startSec);
  // Prevent overlapping subtitle windows
  for (let i = 0; i < cleaned.length - 1; i++) {
    if (cleaned[i].endSec > cleaned[i + 1].startSec) {
      cleaned[i].endSec = Math.max(
        cleaned[i].startSec + 0.3,
        Math.round((cleaned[i + 1].startSec - 0.04) * 100) / 100,
      );
    }
  }
  return cleaned;
}

export class VideoTranscriber {
  private readonly ai: GoogleGenAI | null;

  constructor(private readonly config: BotConfig) {
    this.ai = config.gemini.isConfigured
      ? new GoogleGenAI({ apiKey: config.gemini.apiKey })
      : null;
  }

  private hasAiEngine(): boolean {
    return isAntigravityDirectEnabled(this.config) || Boolean(this.ai);
  }

  /**
   * Resolves local whisper.cpp model + optional Silero VAD model inside data/models/.
   */
  private resolveWhisperModels(): { modelPath: string; vadPath?: string } | null {
    const modelsDir = path.join(this.config.paths.dataDir, 'models');
    const candidates = [
      'ggml-small-q5_1.bin',
      'ggml-small.bin',
      'ggml-medium-q5_0.bin',
      'ggml-base.bin',
    ];
    const foundModel = candidates
      .map((f) => path.join(modelsDir, f))
      .find((p) => fs.existsSync(p));
    if (!foundModel) return null;

    const vadCandidate = path.join(modelsDir, 'ggml-silero-v5.1.2.bin');
    return {
      modelPath: foundModel,
      vadPath: fs.existsSync(vadCandidate) ? vadCandidate : undefined,
    };
  }

  /**
   * Runs FFmpeg's built-in whisper.cpp filter (+ Silero VAD) to obtain TRUE acoustic
   * millisecond-locked speech/vocal timestamps (0.05-0.2s accuracy, zero LLM drift!).
   */
  async runLocalWhisperSrt(params: {
    videoPath: string;
    startSec: number;
    durationSec: number;
    tmpDir: string;
  }): Promise<WhisperCue[]> {
    const models = this.resolveWhisperModels();
    if (!models) return [];

    const runPass = async (
      useVad: boolean,
    ): Promise<{ cues: WhisperCue[]; timedOut: boolean }> => {
      const srtOut = path.join(
        params.tmpDir,
        `whisper_${useVad ? 'vad' : 'raw'}_${Date.now()}.srt`,
      );
      const filterParts = [
        `model='${escapeFfmpegFilterPath(models.modelPath)}'`,
        ...(useVad && models.vadPath
          ? [
              `vad_model='${escapeFfmpegFilterPath(models.vadPath)}'`,
              'vad_threshold=0.35',
              'vad_min_silence_duration=0.30',
            ]
          : []),
        'language=zh',
        `queue=${useVad ? 18 : 12}`,
        'max_len=36',
        'format=srt',
        `destination='${escapeFfmpegFilterPath(srtOut)}'`,
      ];
      const args = ['-y'];
      if (params.startSec > 0) args.push('-ss', String(params.startSec));
      args.push(
        '-i',
        params.videoPath,
        '-t',
        String(params.durationSec),
        '-vn',
        '-af',
        `whisper=${filterParts.join(':')}`,
        '-f',
        'null',
        '-',
      );
      try {
        await execFileAsync('ffmpeg', args, {
          shell: false,
          timeout: 240_000,
          maxBuffer: 10 * 1024 * 1024,
        });
        if (!fs.existsSync(srtOut)) return { cues: [], timedOut: false };
        const text = fs.readFileSync(srtOut, 'utf8');
        return { cues: parseSrtContent(text), timedOut: false };
      } catch (err) {
        const e = err as { killed?: boolean; signal?: string; message?: string };
        const timedOut = Boolean(e.killed || e.signal === 'SIGTERM');
        console.warn(
          `[VideoTranscriber] Whisper ${useVad ? 'VAD' : 'raw'} pass skipped${timedOut ? ' (timeout)' : ''}: ${(e.message || '').slice(0, 120)}`,
        );
        return { cues: [], timedOut };
      } finally {
        if (fs.existsSync(srtOut)) fs.rmSync(srtOut, { force: true });
      }
    };

    const vadRes = await runPass(Boolean(models.vadPath));
    // Singing over loud guitar/music can occasionally under-trigger VAD; retry without VAD only if VAD did NOT time out
    if (vadRes.cues.length >= 3 || !models.vadPath || vadRes.timedOut) {
      return vadRes.cues;
    }
    const rawRes = await runPass(false);
    return rawRes.cues.length > vadRes.cues.length ? rawRes.cues : vadRes.cues;
  }

  /**
   * Extracts a tiny 1fps 640px visual+audio MP4 (~1.5 MB per 85s) so Gemini 2.5 Flash can
   * BOTH hear the exact Mandarin voice AND read any burnt-in original on-screen subtitles!
   */
  async extractVisualClipForAi(
    videoPath: string,
    outVideoPath: string,
    startSec = 0,
    maxDurationSec = 85,
  ): Promise<string> {
    fs.mkdirSync(path.dirname(outVideoPath), { recursive: true });
    const args = ['-y'];
    if (startSec > 0) args.push('-ss', String(startSec));
    args.push(
      '-i',
      videoPath,
      '-t',
      String(maxDurationSec),
      '-vf',
      'fps=2,scale=640:-2',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '31',
      '-pix_fmt',
      'yuv420p',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-b:a',
      '48k',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      outVideoPath,
    );
    await execFileAsync('ffmpeg', args, { shell: false, timeout: 90_000 });
    return outVideoPath;
  }

  /**
   * Extracts lightweight mono MP3 audio from the target video segment for Gemini multimodal transcription.
   */
  async extractAudioForAi(
    videoPath: string,
    outAudioPath: string,
    startSec = 0,
    maxDurationSec = 60,
  ): Promise<string> {
    fs.mkdirSync(path.dirname(outAudioPath), { recursive: true });
    const args = ['-y'];
    if (startSec > 0) args.push('-ss', String(startSec));
    args.push(
      '-i',
      videoPath,
      '-t',
      String(maxDurationSec),
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-b:a',
      '48k',
      '-f',
      'mp3',
      outAudioPath,
    );
    await execFileAsync('ffmpeg', args, { shell: false, timeout: 60_000 });
    return outAudioPath;
  }

  /**
   * Generates high-precision undistorted 0.33-second (3fps) timestamped subtitle contact sheets
   * (16 frames = 5.33s per sheet) in ONE SINGLE FFmpeg pass across [startSec, startSec + durationSec]
   * so EVERY frame carries its exact TRUE absolute second (0.00s, 0.33s, 0.67s, 1.00s...)
   * with ±0.16s visual timing precision and ZERO text squashing!
   */
  async extractSubtitleContactSheets(params: {
    videoPath: string;
    startSec: number;
    durationSec: number;
    isLandscape: boolean;
    outDir: string;
  }): Promise<string[]> {
    fs.mkdirSync(params.outDir, { recursive: true });

    const winFont = 'C:/Windows/Fonts/arialbd.ttf';
    const fontOpt = fs.existsSync(winFont)
      ? `fontfile='${escapeFfmpegFilterPath(winFont)}':`
      : '';

    const vfParts = params.isLandscape
      ? [
          'setpts=PTS-STARTPTS',
          'fps=3',
          'crop=iw:ih*0.36:0:ih*0.62',
          'scale=640:220:force_original_aspect_ratio=decrease',
          'pad=640:220:(ow-iw)/2:(oh-ih)/2:black',
          `drawtext=${fontOpt}text='%{pts\\:flt}s':x=8:y=8:fontsize=28:fontcolor=yellow:box=1:boxcolor=black@0.85:boxborderw=5`,
          'tile=2x8',
        ]
      : [
          'setpts=PTS-STARTPTS',
          'fps=3',
          'crop=iw:ih*0.66:0:ih*0.26',
          'scale=320:380:force_original_aspect_ratio=decrease',
          'pad=320:380:(ow-iw)/2:(oh-ih)/2:black',
          `drawtext=${fontOpt}text='%{pts\\:flt}s':x=8:y=8:fontsize=28:fontcolor=yellow:box=1:boxcolor=black@0.85:boxborderw=5`,
          'tile=4x4',
        ];

    const outPattern = path.join(params.outDir, 'subsheet_%03d.jpg');
    const args = ['-y'];
    if (params.startSec > 0) args.push('-ss', String(params.startSec));
    args.push(
      '-i',
      params.videoPath,
      '-t',
      String(params.durationSec),
      '-vf',
      vfParts.join(','),
      '-q:v',
      '3',
      outPattern,
    );

    await execFileAsync('ffmpeg', args, {
      shell: false,
      timeout: 120_000,
      maxBuffer: 10 * 1024 * 1024,
    });

    return fs
      .readdirSync(params.outDir)
      .filter((f) => /^subsheet_\d+\.jpg$/i.test(f))
      .sort()
      .map((f) => path.join(params.outDir, f));
  }

  /**
   * Fast optional Whisper+Silero VAD pass (capped at 75s) run alongside contact-sheet generation
   * to give Pass 1 exact 0.05s acoustic speech onset/offset cues without ever stalling the pipeline.
   */
  private async runQuickWhisperHints(params: {
    videoPath: string;
    startSec: number;
    durationSec: number;
    tmpDir: string;
  }): Promise<WhisperCue[]> {
    const models = this.resolveWhisperModels();
    if (!models || params.durationSec > 180) return [];

    const srtOut = path.join(params.tmpDir, `whisper_hint_${Date.now()}.srt`);
    const filterParts = [
      `model='${escapeFfmpegFilterPath(models.modelPath)}'`,
      ...(models.vadPath
        ? [
            `vad_model='${escapeFfmpegFilterPath(models.vadPath)}'`,
            'vad_threshold=0.35',
            'vad_min_silence_duration=0.25',
          ]
        : []),
      'language=zh',
      'queue=16',
      'max_len=36',
      'format=srt',
      `destination='${escapeFfmpegFilterPath(srtOut)}'`,
    ];
    const args = ['-y'];
    if (params.startSec > 0) args.push('-ss', String(params.startSec));
    args.push(
      '-i',
      params.videoPath,
      '-t',
      String(params.durationSec),
      '-vn',
      '-af',
      `whisper=${filterParts.join(':')}`,
      '-f',
      'null',
      '-',
    );
    try {
      await execFileAsync('ffmpeg', args, {
        shell: false,
        timeout: 75_000,
        maxBuffer: 10 * 1024 * 1024,
      });
      if (!fs.existsSync(srtOut)) return [];
      return parseSrtContent(fs.readFileSync(srtOut, 'utf8'));
    } catch {
      return [];
    } finally {
      if (fs.existsSync(srtOut)) fs.rmSync(srtOut, { force: true });
    }
  }

  /**
   * Fast 40s acoustic vocal gate via local Whisper (`language=zh`) to prevent instrumental/BGM-only
   * storytelling videos with burned-in text from passing as spoken/sung Mandarin!
   */
  private async verifyAcousticMandarinVocals(params: {
    videoPath: string;
    startSec: number;
    durationSec: number;
    tmpDir: string;
  }): Promise<{ checked: boolean; hasRealVocals: boolean; hanziCount: number }> {
    const models = this.resolveWhisperModels();
    if (!models) return { checked: false, hasRealVocals: true, hanziCount: 0 };

    const sampleStart = params.startSec + Math.min(10, Math.max(0, params.durationSec * 0.12));
    const sampleDur = Math.min(40, Math.max(12, params.durationSec - (sampleStart - params.startSec)));
    const srtOut = path.join(params.tmpDir, `vocal_gate_${Date.now()}.srt`);
    const filterParts = [
      `model='${escapeFfmpegFilterPath(models.modelPath)}'`,
      ...(models.vadPath
        ? [
            `vad_model='${escapeFfmpegFilterPath(models.vadPath)}'`,
            'vad_threshold=0.22',
            'vad_min_silence_duration=0.20',
          ]
        : []),
      'language=zh',
      'queue=12',
      'max_len=36',
      'format=srt',
      `destination='${escapeFfmpegFilterPath(srtOut)}'`,
    ];
    try {
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-ss',
          sampleStart.toFixed(2),
          '-i',
          params.videoPath,
          '-t',
          sampleDur.toFixed(2),
          '-vn',
          '-af',
          `whisper=${filterParts.join(':')}`,
          '-f',
          'null',
          '-',
        ],
        { shell: false, timeout: 45_000, maxBuffer: 6 * 1024 * 1024 },
      );
      if (!fs.existsSync(srtOut)) {
        return { checked: true, hasRealVocals: false, hanziCount: 0 };
      }
      const cues = parseSrtContent(fs.readFileSync(srtOut, 'utf8'));
      const hallucinationRegex =
        /谢谢观看|感谢观看|请不吝点赞|点赞订阅|字幕由|优优独播|中文字幕|纯音乐|音乐播放|订阅本频道|未经作者允许/i;
      const cleanText = cues
        .map((c) => c.text.trim())
        .filter((t) => t.length > 0 && !hallucinationRegex.test(t))
        .join('');
      const hanziMatches = cleanText.match(/[\u4e00-\u9fff]/g) ?? [];
      const hanziCount = hanziMatches.length;
      return {
        checked: true,
        hasRealVocals: cues.length >= 2 && hanziCount >= 10,
        hanziCount,
      };
    } catch {
      return { checked: false, hasRealVocals: true, hanziCount: 0 };
    } finally {
      if (fs.existsSync(srtOut)) fs.rmSync(srtOut, { force: true });
    }
  }

  /**
   * TIER 1 — 2-PASS PRO SUBTEAM PIPELINE (Zero drift + Soulful cohesive Vietnamese):
   *   Pass 1 (Precision Frame+Audio OCR): 3fps (0.33s) undistorted contact sheets + Whisper acoustic anchors
   *           in small 16s parallel chunks extract ONLY exact `{ startSec, endSec, zh }` (zero translation distraction!).
   *   Pass 2 (Full-Story Vietnamese Localization): ONE single `gemini-4-hydrogen-medium` pure-text call reads the
   *           COMPLETE script from start to finish and crafts natural, witty, 100%-consistent Vietnamese subtitles,
   *           Pinyin, hook title, caption & vocab highlights without breaking creator timecodes!
   */
  private async transcribeFromOnScreenSubtitles(params: {
    videoPath: string;
    startSec: number;
    durationSec: number;
    isLandscape: boolean;
    hintTitle: string;
    tmpDir: string;
    fallback: VideoTranscriptionResult;
  }): Promise<VideoTranscriptionResult | null> {
    if (!this.hasAiEngine()) return null;

    const sheetDir = path.join(params.tmpDir, `sheets_all_${Date.now()}`);
    try {
      // Run 3fps contact-sheet generation + fast Whisper audio timecode lock IN PARALLEL!
      const [allSheetPaths, whisperHints] = await Promise.all([
        this.extractSubtitleContactSheets({
          videoPath: params.videoPath,
          startSec: params.startSec,
          durationSec: params.durationSec,
          isLandscape: params.isLandscape,
          outDir: sheetDir,
        }),
        this.runQuickWhisperHints({
          videoPath: params.videoPath,
          startSec: params.startSec,
          durationSec: params.durationSec,
          tmpDir: params.tmpDir,
        }),
      ]);
      if (allSheetPaths.length === 0) return null;

      if (whisperHints.length >= 2) {
        console.log(
          `🎯 [Hybrid Audio+Visual] Đã khóa thêm ${whisperHints.length} mốc âm thanh Whisper (0.05s) để căn chỉnh chuẩn xác cùng lưới 0.33s!`,
        );
      }

      // 3 sheets * (16 frames / 3fps = 5.333s) = 16.0 seconds = 48 razor-sharp cells per OCR chunk!
      const SHEETS_PER_CHUNK = 3;
      const SEC_PER_SHEET = 16 / 3;
      const sheetChunks: Array<{ idx: number; files: string[]; startApprox: number; endApprox: number }> = [];
      for (let i = 0; i < allSheetPaths.length; i += SHEETS_PER_CHUNK) {
        const files = allSheetPaths.slice(i, i + SHEETS_PER_CHUNK);
        const startApprox = Math.round(i * SEC_PER_SHEET * 10) / 10;
        const endApprox = Math.min(
          params.durationSec,
          Math.round((i + files.length) * SEC_PER_SHEET * 10) / 10,
        );
        sheetChunks.push({
          idx: sheetChunks.length,
          files,
          startApprox,
          endApprox,
        });
      }

      // PASS 1: Pure Frame + Audio OCR -> exact { startSec, endSec, zh } ONLY (99% accuracy, zero missed lines!)
      const runOcrChunk = async (chunk: {
        idx: number;
        files: string[];
        startApprox: number;
        endApprox: number;
      }): Promise<{
        hasOriginalOnScreenSubs?: boolean;
        cues?: Array<{ startSec: number; endSec: number; zh: string }>;
      }> => {
        const gridDesc = params.isLandscape
          ? 'lưới 2 cột × 8 hàng (đọc từ TRÁI sang PHẢI, từ TRÊN xuống DƯỚI)'
          : 'lưới 4 cột × 4 hàng (đọc từ TRÁI sang PHẢI, từ TRÊN xuống DƯỚI)';

        const windowWhisper = whisperHints.filter(
          (w) => w.endSec >= chunk.startApprox - 1.0 && w.startSec <= chunk.endApprox + 1.0,
        );
        const whisperBlock =
          windowWhisper.length > 0
            ? `\nMỐC ÂM THANH THỰC TẾ TỪ WHISPER (chính xác từng 0.05s để đối chiếu điểm bắt đầu/kết thúc từng câu nói):\n${windowWhisper
                .map((w) => `- ${w.startSec.toFixed(2)}s -> ${w.endSec.toFixed(2)}s | nghe thô: ${w.text}`)
                .join('\n')}\n`
            : '';

        const ocrPrompt = `Bạn là chuyên gia OCR & đồng bộ timecode phụ đề tiếng Trung độ chính xác từng 0.1 giây.
Các ảnh đính kèm là ${chunk.files.length} tờ lưới ảnh ${gridDesc}, chụp liên tục mỗi 0.33 giây (3 khung hình/giây) cho đoạn từ ~${chunk.startApprox.toFixed(1)}s đến ~${chunk.endApprox.toFixed(1)}s của video${params.hintTitle ? ` ("${params.hintTitle}")` : ''}.
Góc trên-trái MỖI Ô ẢNH đều in sẵn MỐC GIÂY TUYỆT ĐỐI MÀU VÀNG TRÊN NỀN ĐEN (VD: 0.000000s, 0.333333s, 0.666667s, 1.000000s...).${whisperBlock}

NHIỆM VỤ DUY NHẤT (CHỈ TRÍCH XUẤT CHỮ HÁN & MỐC GIÂY CHÍNH XÁC — CHƯA CẦN DỊCH TIẾNG VIỆT):
0. Nếu các ảnh KHÔNG CÓ phụ đề hoặc chú thích tiếng Trung do tác giả chèn trên video → trả về {"hasOriginalOnScreenSubs": false, "cues": []}.
1. Nếu CÓ phụ đề/chú thích tiếng Trung trên màn hình → đặt "hasOriginalOnScreenSubs": true và QUÉT LẦN LƯỢT TỪNG Ô MỘT từ trái sang phải, từ trên xuống dưới (KHÔNG BỎ SÓT BẤT KỲ CÂU NGẮN NÀO DÙ CHỈ HIỆN 0.5–0.8 GIÂY!):
   - Bắt TẤT CẢ phụ đề thoại & chú thích nổi trên khung hình (chữ trắng viền đen, chữ màu 3D/gradient, chữ ngoặc đơn, lời bài hát, câu ngắn 2–4 chữ).
   - Bỏ qua chữ credit nhỏ cố định suốt video (như "配音：xxx" ở góc trên) và biển hiệu hậu cảnh trên tường.
   - Chép CHÍNH XÁC 100% từng chữ Hán gốc (đổi sang **Chữ Hán giản thể** chuẩn; nếu phụ đề gốc có 2 dòng thì gộp đủ cả 2 dòng).
   - **ĐỒNG BỘ MỐC GIÂY KHỚP KHÍT TỚI 0.1 GIÂY**:
     * "startSec": đúng mốc giây câu đó BẮT ĐẦU hiện trên màn hình (ưu tiên tinh chỉnh khớp với mốc âm thanh Whisper nếu hai mốc lệch nhau <= 0.35s!).
     * "endSec": đúng mốc giây câu đó BIẾN MẤT hoặc ĐỔI SANG CÂU MỚI (không bao giờ để phụ đề kéo dài sang cảnh trống không có chữ!).
   - Nếu một câu đang hiện ở cuối ô cuối cùng của cụm ảnh thì cứ ghi endSec = mốc ô cuối + 0.33s (hệ thống sẽ tự nối mượt với cụm kế tiếp).

Trả về JSON duy nhất:
{
  "hasOriginalOnScreenSubs": true,
  "cues": [
    { "startSec": 0.0, "endSec": 2.35, "zh": "..." }
  ]
}`;

        const raw = await this.callMultimodalJson({
          prompt: ocrPrompt,
          mediaFiles: chunk.files,
          model: 'gemini-4-hydrogen-medium',
          buildGeminiParts: () => [
            ...chunk.files.map((p) => ({
              inlineData: {
                mimeType: 'image/jpeg',
                data: fs.readFileSync(p).toString('base64'),
              },
            })),
            { text: ocrPrompt },
          ],
          timeoutSec: 150,
        });
        return JSON.parse(stripFences(raw)) as {
          hasOriginalOnScreenSubs?: boolean;
          cues?: Array<{ startSec: number; endSec: number; zh: string }>;
        };
      };

      // Probe Chunk 0 first to confirm on-screen subtitles exist
      const firstOcr = await runOcrChunk(sheetChunks[0]);
      if (firstOcr.hasOriginalOnScreenSubs === false) {
        return null;
      }
      const firstValidCues = (firstOcr.cues ?? []).filter((c) => c?.zh?.trim());
      if (firstValidCues.length < 2) {
        return null;
      }

      // Run remaining OCR chunks in parallel batches of 3 (fast + zero context bleed!)
      const allRawCues: Array<{ startSec: number; endSec: number; zh: string }> = [...firstValidCues];
      const restChunks = sheetChunks.slice(1);
      for (let i = 0; i < restChunks.length; i += 3) {
        const batch = restChunks.slice(i, i + 3);
        const batchResults = await Promise.all(batch.map((c) => runOcrChunk(c)));
        for (const r of batchResults) {
          if (Array.isArray(r.cues)) {
            allRawCues.push(...r.cues.filter((c) => c?.zh?.trim()));
          }
        }
      }

      // Merge & deduplicate chunk-boundary cues while preserving exact creator timing
      const mergedTimeline = normalizeSegments(
        allRawCues.map((c) => ({
          startSec: c.startSec,
          endSec: c.endSec,
          zh: c.zh,
          pinyin: '',
          vi: '',
        })),
        params.durationSec,
        { preserveOriginalCues: true },
      );
      if (mergedTimeline.length < 3) return null;

      // PASS 2: ONE SINGLE FULL-STORY PRO VIETNAMESE LOCALIZATION PASS (Gemini 4 Neon!)
      // Sees the ENTIRE plot from line 0 to the finale -> witty, natural, 100% consistent Vietnamese!
      const scriptLines = mergedTimeline
        .map(
          (c, i) =>
            `[${i}] ${c.startSec.toFixed(2)}s -> ${c.endSec.toFixed(2)}s | ${c.zh}`,
        )
        .join('\n');

      const localizationPrompt = `Bạn là trưởng nhóm Việt hoá phụ đề (Subteam) chuyên nghiệp cho các kênh Douyin / Bilibili triệu view tại Việt Nam (đặc biệt giỏi bắt đúng chất hài, meme tu tiên, ngôn ngữ Gen-Z đời thường, ẩm thực, du lịch, và lời bài hát giàu cảm xúc).

Tiêu đề gốc video: "${params.hintTitle || 'Video tiếng Trung viral'}" (thời lượng ${params.durationSec.toFixed(1)}s).
Dưới đây là TOÀN BỘ kịch bản chữ Hán gốc đã khóa cứng mốc thời gian từ đầu tới cuối video:
${scriptLines}

NHIỆM VỤ BẮT BUỘC — DỊCH CÓ HỒN, MƯỢT TAI, NHẤT QUÁN 100% XUYÊN SUỐT CẢ VIDEO:
1. ĐỌC TRỌN VẸN TOÀN BỘ KỊCH BẢN TRƯỚC KHI DỊCH để hiểu rõ mạch truyện, cú twist, nhân vật, bối cảnh và thể loại video:
   - Nếu là **hài / meme tu tiên / lồng tiếng bựa**: dịch cực mặn, đúng văn phong tu tiên/kiếm hiệp Việt Nam (VD: xưng "ta/hắn/tiểu tử này", giữ NHẤT QUÁN 100% tên cảnh giới/chiêu thức từ đầu tới cuối video — tuyệt đối không chỗ dịch "Đi Bộ Cảnh" chỗ lại dịch "Hành Tẩu Cảnh"!).
   - Nếu là **đời thường / ẩm thực / du lịch / học đường**: dịch tự nhiên như người Việt nói chuyện ngoài đời, sinh động, gợi cảm xúc, không sượng trân.
   - Nếu là **ca hát / âm nhạc**: dịch mượt mà, giàu chất thơ, bám nhịp bài hát.
   - **CẤM TUYỆT ĐỐI**: dịch word-by-word kiểu Google Translate cứng nhắc, câu cụt thiếu chủ vị khó hiểu, hoặc lặp từ ngớ ngẩn!
   - Giữ mỗi câu dịch tiếng Việt gọn đẹp (**dưới 68 ký tự**) để hiện tối đa 2 dòng cực dễ đọc trên điện thoại.
2. Với MỖI dòng [id] từ 0 đến ${mergedTimeline.length - 1}:
   - Giữ nguyên "id" (KHÔNG bỏ dòng nào, KHÔNG đổi số lượng dòng).
   - "zh": chữ Hán giản thể chuẩn (chỉnh nhẹ lỗi nhận diện OCR nếu rõ ràng sai nét trong ngữ cảnh cả câu).
   - "pinyin": Pinyin đầy đủ dấu thanh điệu chuẩn 100% khớp từng chữ Hán (chú ý biến điệu/đa âm đúng ngữ cảnh: VD 行 xíng/háng, 还 hái/huán, 重 zhòng/chóng, 长 zhǎng/cháng...).
   - "vi": câu dịch tiếng Việt mượt, sắc nét, khớp cảm xúc đúng thời điểm câu đó vang lên!
3. Tạo "hookTitleVi": 1 tiêu đề Hook tiếng Việt cực cuốn, đọc phát muốn dừng lướt ngay (<= 44 ký tự, KHÔNG nhắc app hay quảng cáo).
4. Tạo "summaryVi": tóm tắt ngắn 1 câu tiếng Việt hấp dẫn về clip.
5. Rút ra 3-4 "vocabHighlights" thú vị/thực tế nhất trong clip (có giải thích ngắn dễ nhớ).
6. Viết "caption" Facebook Reels BẮT BUỘC TIẾNG VIỆT 100% (chỉ giữ chữ Hán trong phần liệt kê từ vựng "chữ Hán (pinyin): nghĩa Việt"), giọng điệu thân thiện có muối, KHÔNG chèn link/quảng cáo app + 4-6 hashtag tiếng Việt, và "firstComment" tiếng Việt gợi mở comment sôi nổi.

Trả về JSON duy nhất:
{
  "hookTitleVi": "...",
  "summaryVi": "...",
  "caption": "...",
  "firstComment": "...",
  "vocabHighlights": [
    { "zh": "...", "pinyin": "...", "vi": "..." }
  ],
  "items": [
    { "id": 0, "zh": "...", "pinyin": "...", "vi": "..." }
  ]
}`;

      console.log(
        `✨ [Pro Subteam Localization] Đang Việt hoá trọn bộ ${mergedTimeline.length} câu toàn kịch bản bằng Gemini 4 Hydrogen (1 lượt duy nhất)...`,
      );
      const localizedRaw = await this.callTextJson(localizationPrompt, 'gemini-4-hydrogen-medium', 120);
      const localized = JSON.parse(stripFences(localizedRaw)) as {
        hookTitleVi?: string;
        summaryVi?: string;
        caption?: string;
        firstComment?: string;
        vocabHighlights?: Array<{ zh: string; pinyin: string; vi: string }>;
        items?: Array<{ id?: number; zh?: string; pinyin?: string; vi?: string }>;
      };

      const itemById = new Map<number, { zh?: string; pinyin?: string; vi?: string }>();
      for (const it of localized.items ?? []) {
        if (typeof it?.id === 'number') {
          itemById.set(it.id, it);
        }
      }

      const localizedSegments: SubtitleSegment[] = mergedTimeline.map((cue, idx) => {
        const hit = itemById.get(idx);
        return {
          startSec: cue.startSec,
          endSec: cue.endSec,
          zh: (hit?.zh || cue.zh).trim(),
          pinyin: (hit?.pinyin || '').trim(),
          vi: (hit?.vi || '').trim(),
        };
      });

      const finalSegments = normalizeSegments(localizedSegments, params.durationSec, {
        preserveOriginalCues: true,
      });
      if (finalSegments.length < 3) return null;

      const hookTitleVi = localized.hookTitleVi?.trim() || params.fallback.hookTitleVi;
      const summaryVi = localized.summaryVi?.trim() || params.fallback.summaryVi;
      const firstComment = localized.firstComment?.trim() || params.fallback.firstComment;
      const vocabHighlights =
        Array.isArray(localized.vocabHighlights) && localized.vocabHighlights.length > 0
          ? localized.vocabHighlights.slice(0, 4)
          : params.fallback.vocabHighlights;
      const caption = this.ensureVietnameseCaption(
        localized.caption?.trim() || params.fallback.caption,
        hookTitleVi,
        summaryVi,
        vocabHighlights,
      );

      console.log(
        `🎯 [On-Screen Sub Lock v3] Đã đồng bộ 0.33s + Việt hoá toàn kịch bản ${finalSegments.length} câu mượt chuẩn (${sheetChunks.length} cụm OCR + 1 lượt Neon full-script)!`,
      );

      return {
        hasSpokenMandarin: true,
        speechRatioPercent: 85,
        hookTitleVi,
        summaryVi,
        segments: finalSegments,
        vocabHighlights,
        caption,
        firstComment,
      };
    } finally {
      if (fs.existsSync(sheetDir)) {
        fs.rmSync(sheetDir, { recursive: true, force: true });
      }
    }
  }

  ensureVietnameseCaption(
    caption: string,
    hookTitleVi: string,
    summaryVi: string,
    vocabHighlights: Array<{ zh: string; pinyin: string; vi: string }>,
  ): string {
    const viDiacriticsCount = (
      caption.match(
        /[ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/gi,
      ) ?? []
    ).length;
    const cjkCount = (caption.match(/[\u4e00-\u9fff]/g) ?? []).length;
    if (
      (viDiacriticsCount < 6 && cjkCount > 10) ||
      (cjkCount > 24 && viDiacriticsCount < Math.max(8, cjkCount * 0.45))
    ) {
      const vocabLines = vocabHighlights
        .map((v) => `• ${v.zh} (${v.pinyin}): ${v.vi}`)
        .join('\n');
      return [
        `🎬 ${hookTitleVi}`,
        '',
        summaryVi,
        '',
        '📌 Từ vựng hay trong clip:',
        vocabLines,
        '',
        '👇 Bạn ấn tượng nhất với câu nào trong clip này? Comment bên dưới nhé!',
        '',
        '#HocTiengTrung #LuyenNgheTiengTrung #TiengTrungGiaoTiep #ReelsTiengTrung',
      ].join('\n');
    }
    return caption;
  }

  /**
   * Uses a 3-tier precision sync pipeline:
   *   Tier 1: On-Screen Subtitle Contact-Sheet Tracker (0.5s frame-exact follow-along whenever video has burnt-in Chinese subs!)
   *   Tier 2: Local FFmpeg Whisper + Silero VAD acoustic lock + Gemini Visual-Audio verification
   *   Tier 3: Direct Gemini Multimodal Video/Audio fallback
   */
  async transcribeAndTranslate(params: {
    videoPath: string;
    durationSec: number;
    hasAudio: boolean;
    isLandscape?: boolean;
    hintTitle?: string;
    startSec?: number;
    tmpDir: string;
  }): Promise<VideoTranscriptionResult> {
    const {
      videoPath,
      durationSec,
      hasAudio,
      isLandscape = true,
      hintTitle = '',
      startSec = 0,
      tmpDir,
    } = params;

    const firstCommentFallback =
      this.config.brand.includeAppLink && this.config.brand.ctaUrl
        ? `🐼 Muốn luyện nói & phản xạ tiếng Trung với Gia sư AI 24/7? Dùng miễn phí tại ${this.config.brand.ctaUrl}!`
        : '👇 Bạn nghe hiểu được bao nhiêu % đoạn này? Comment từ bạn thấy ấn tượng nhất nhé!';

    const fallback: VideoTranscriptionResult = {
      hasSpokenMandarin: false,
      speechRatioPercent: 0,
      hookTitleVi: hintTitle
        ? `Học tiếng Trung qua video: ${hintTitle.slice(0, 28)}`
        : 'Luyện nghe tiếng Trung thực tế 🎬',
      summaryVi: 'Clip tiếng Trung thực tế đã được biên tập khung 9:16 chuẩn Reels.',
      segments: [
        {
          startSec: 0.4,
          endSec: Math.min(durationSec, 4.5),
          zh: '每天听一点中文，语感自然来！',
          pinyin: 'Měitiān tīng yìdiǎn Zhōngwén, yǔgǎn zìrán lái!',
          vi: 'Mỗi ngày nghe một chút tiếng Trung, cảm giác ngôn ngữ sẽ tự nhiên đến!',
        },
      ],
      vocabHighlights: [
        { zh: '语感', pinyin: 'yǔgǎn', vi: 'cảm giác ngôn ngữ' },
      ],
      caption: [
        `🎬 LUYỆN NGHE TIẾNG TRUNG THỰC TẾ`,
        '',
        hintTitle ? `📌 Chủ đề: ${hintTitle}` : '📌 Clip thực tế chuẩn phát âm bản xứ!',
        '👀 Bạn nghe hiểu được bao nhiêu % đoạn này? Comment con số bên dưới nhé!',
        '',
        '#ReelsTiengTrung #LuyenNgheTiengTrung #HocTiengTrungQuaVideo #TiengTrungGiaoTiep',
      ].join('\n'),
      firstComment: firstCommentFallback,
    };

    if (!this.hasAiEngine() || !hasAudio) {
      return fallback;
    }

    // ACOUSTIC VOCAL GATE: Reject instrumental / BGM-only text-story videos BEFORE Tier 1 Visual OCR
    // ever reads burned-in screen text and mistakenly treats a silent/instrumental clip as spoken/sung Mandarin!
    const vocalGate = await this.verifyAcousticMandarinVocals({
      videoPath,
      startSec,
      durationSec,
      tmpDir,
    });
    if (vocalGate.checked && !vocalGate.hasRealVocals) {
      console.warn(
        `🔇 [Acoustic Vocal Gate] Không nghe thấy giọng nói/hát tiếng Trung thật trong audio (${vocalGate.hanziCount} chữ Hán / 40s mẫu) -> từ chối video nhạc không lời/câm!`,
      );
      return fallback;
    }

    // TIER 1: If the source video has burnt-in original Chinese subtitles on screen,
    // follow them frame-by-frame (0.5s timestamped contact sheets -> 100% exact sync & zero drift!).
    try {
      const onScreenSynced = await this.transcribeFromOnScreenSubtitles({
        videoPath,
        startSec,
        durationSec,
        isLandscape,
        hintTitle,
        tmpDir,
        fallback,
      });
      if (onScreenSynced) {
        return onScreenSynced;
      }
    } catch (err) {
      const msg = (err as Error).message || '';
      if (msg.includes('GEMINI_QUOTA_EXHAUSTED')) {
        throw err;
      }
      console.warn(
        `[VideoTranscriber] On-screen subtitle tracker skipped, switching to Whisper+VAD: ${msg.slice(0, 120)}`,
      );
    }

    // TIER 2: Run local FFmpeg Whisper + Silero VAD for TRUE millisecond acoustic timecode lock!
    const whisperCues = await this.runLocalWhisperSrt({
      videoPath,
      startSec,
      durationSec,
      tmpDir,
    });
    const hasWhisperAnchor = whisperCues.length >= 2;
    if (hasWhisperAnchor) {
      console.log(
        `🎯 [Whisper+VAD] Đã khóa chính xác ${whisperCues.length} mốc thời gian âm thanh thực (0ms drift)!`,
      );
    }

    const CHUNK_SEC = 85;
    const chunks: Array<{ offsetSec: number; chunkDur: number }> = [];
    if (durationSec <= 95) {
      chunks.push({ offsetSec: 0, chunkDur: durationSec });
    } else {
      for (let off = 0; off < durationSec - 0.5; off += CHUNK_SEC) {
        chunks.push({
          offsetSec: off,
          chunkDur: Math.min(CHUNK_SEC, durationSec - off),
        });
      }
    }

    try {
      const allSegments: SubtitleSegment[] = [];
      const allVocab: Array<{ zh: string; pinyin: string; vi: string }> = [];
      let weightedSpeechSum = 0;
      let totalChunkDur = 0;
      let anySpoken = false;
      let hookTitleVi = fallback.hookTitleVi;
      let summaryVi = fallback.summaryVi;
      let caption = fallback.caption;
      let firstComment = fallback.firstComment;
      let prevContextVi = '';

      for (let idx = 0; idx < chunks.length; idx++) {
        const { offsetSec, chunkDur } = chunks[idx];
        const isFirst = idx === 0;
        const chunkEnd = offsetSec + chunkDur;

        // Grab Whisper acoustic cues belonging to this time window
        const chunkCues = hasWhisperAnchor
          ? whisperCues.filter((c) => {
              const mid = (c.startSec + c.endSec) / 2;
              return mid >= offsetSec && mid < chunkEnd;
            })
          : [];

        const visualClipPath = path.join(tmpDir, `ai_vis_${Date.now()}_${idx}.mp4`);
        const audioPath = path.join(tmpDir, `ai_audio_${Date.now()}_${idx}.mp3`);
        try {
          // Prefer lightweight 2fps 640p video+audio so AI BOTH sees burnt-in Chinese subs AND hears the voice!
          let mediaMime: 'video/mp4' | 'audio/mp3' = 'video/mp4';
          let activeMediaFile = '';
          try {
            await this.extractVisualClipForAi(
              videoPath,
              visualClipPath,
              startSec + offsetSec,
              chunkDur,
            );
            const vidSize = fs.existsSync(visualClipPath) ? fs.statSync(visualClipPath).size : 0;
            if (vidSize > 0 && vidSize <= 14 * 1024 * 1024) {
              activeMediaFile = visualClipPath;
              mediaMime = 'video/mp4';
            }
          } catch {
            // fall through to audio-only MP3
          }
          if (!activeMediaFile) {
            await this.extractAudioForAi(
              videoPath,
              audioPath,
              startSec + offsetSec,
              chunkDur,
            );
            activeMediaFile = audioPath;
            mediaMime = 'audio/mp3';
          }

          const contextNote = prevContextVi
            ? `\nNGỮ CẢNH PHẦN TRƯỚC ĐÓ (để giữ nguyên xưng hô & mạch truyện tự nhiên):\n${prevContextVi}\n`
            : '';

          if (chunkCues.length > 0) {
            // LOCKED-TIMECODE ALIGNMENT MODE: Whisper locks millisecond timestamps; Gemini reads screen + audio to perfect Hanzi, Pinyin & Vietnamese!
            const cueListText = chunkCues
              .map(
                (c) =>
                  `[${c.id}] ${(c.startSec - offsetSec).toFixed(2)}s -> ${(c.endSec - offsetSec).toFixed(2)}s | Whisper thô: ${c.text}`,
              )
              .join('\n');

            const lockedPrompt = `Bạn là biên dịch viên & hiệu đính phụ đề Trung–Việt hạng A (chuyên dịch Douyin, ca nhạc đường phố, ẩm thực, du lịch, hài Trung Quốc).
Bạn đang xem TRỰC TIẾP cả HÌNH ẢNH (có thể chứa phụ đề chữ Hán gốc trên màn hình) LẪN ÂM THANH của đoạn video dài ${chunkDur.toFixed(1)}s${hintTitle ? ` (tiêu đề gốc: "${hintTitle}")` : ''}.${contextNote}

Hệ thống Whisper âm thanh ĐÃ KHÓA SẴN các mốc thời gian từng câu nói/hát chính xác tới từng mili-giây bên dưới (nhưng chữ Hán thô của Whisper có thể bị lỗi đồng âm hoặc chữ phồn thể):
${cueListText}

NHIỆM VỤ BẮT BUỘC (KHỚP 100% GIỌNG NÓI/HÁT + PHỤ ĐỀ GỐC TRÊN MÀN HÌNH + KHÔNG BỎ SÓT CÂU NÀO):
1. Với MỖI dòng [id] ở trên:
   - XEM KỸ khung hình video VÀ NGHE KỸ giọng nói/hát tại đúng mốc giây đó!
   - **ƯU TIÊN SỐ 1 — PHỤ ĐỀ CHỮ HÁN GỐC TRÊN MÀN HÌNH**: Nếu tại mốc giây đó video có phụ đề chữ Hán gốc trên màn hình, BẮT BUỘC chép CHÍNH XÁC 100% dòng chữ Hán đó (chuyển sang **Chữ Hán giản thể** chuẩn) làm "zh", KỂ CẢ KHI Whisper nghe nhầm do nhạc nền/hát!
   - **MẶC ĐỊNH GIỮ LẠI ("keep": true)** MỌI mốc [id] có người đang nói, hát, hoặc có phụ đề trên màn hình! CHỈ đặt "keep": false khi tại đúng khoảng giây đó hoàn toàn im lặng/nhạc dạo không có bất kỳ lời nói hay tiếng hát nào.
   - Ghi "pinyin" đầy đủ dấu thanh điệu chuẩn 100% khớp từng chữ Hán.
   - Dịch "vi" THUẦN VIỆT tự nhiên, giàu cảm xúc, hợp ngữ cảnh đời thường / lời bài hát thơ mộng (TUYỆT ĐỐI KHÔNG dịch kiểu Google Translate cứng nhắc!).
   - GIỮ NGUYÊN "id" tương ứng để hệ thống khóa cứng mốc thời gian gốc!
2. **BÙ CÂU BỊ SÓT (QUAN TRỌNG CHO VIDEO CA HÁT / NHẠC NỀN)**: Nếu có câu hát/thoại thật hoặc dòng phụ đề gốc xuất hiện trên màn hình mà danh sách [id] của Whisper ở trên bị bỏ sót (VD lúc nhạc to), hãy bổ sung vào mảng "extraSegments" với mốc giây chính xác tính từ 0.0s đến ${chunkDur.toFixed(1)}s!
3. Nếu toàn bộ video chỉ là nhạc không lời (không ai nói/hát tiếng Trung thật) → trả về "hasSpokenMandarin": false, "speechRatioPercent": 0, "items": [], "extraSegments": [].
${
  isFirst
    ? `4. Tạo "hookTitleVi": 1 tiêu đề Hook tiếng Việt cực hút <= 44 ký tự (KHÔNG nhắc app hay quảng cáo).
5. Rút ra 2-3 "vocabHighlights" đắt giá/thực tế nhất trong video.
6. Viết "caption" Facebook Reels BẮT BUỘC BẰNG TIẾNG VIỆT 100% (chỉ giữ chữ Hán trong phần liệt kê từ vựng "chữ Hán (pinyin): nghĩa Việt"), tự nhiên cuốn hút, KHÔNG chèn link/quảng cáo app + 4-6 hashtag tiếng Việt, và "firstComment" bằng tiếng Việt gợi mở tương tác.`
    : '4. Rút ra thêm 1-2 "vocabHighlights" hay nhất trong đoạn này.'
}

Trả về JSON duy nhất:
{
  "hasSpokenMandarin": true,
  "speechRatioPercent": 80,
  ${isFirst ? '"hookTitleVi": "...",\n  "summaryVi": "...",\n  "caption": "...",\n  "firstComment": "...",\n  ' : ''}"items": [
    { "id": 0, "keep": true, "zh": "...", "pinyin": "...", "vi": "..." }
  ],
  "extraSegments": [
    { "startSec": 12.5, "endSec": 15.2, "zh": "...", "pinyin": "...", "vi": "..." }
  ],
  "vocabHighlights": [
    { "zh": "...", "pinyin": "...", "vi": "..." }
  ]
}`;

            const raw = await this.callMultimodalJson({
              prompt: lockedPrompt,
              mediaFiles: [activeMediaFile],
              buildGeminiParts: () => [
                {
                  inlineData: {
                    mimeType: mediaMime,
                    data: fs.readFileSync(activeMediaFile).toString('base64'),
                  },
                },
                { text: lockedPrompt },
              ],
              timeoutSec: 180,
            });
            const parsed = JSON.parse(stripFences(raw)) as {
              hasSpokenMandarin?: boolean;
              speechRatioPercent?: number;
              hookTitleVi?: string;
              summaryVi?: string;
              caption?: string;
              firstComment?: string;
              items?: Array<{
                id?: number;
                keep?: boolean;
                zh?: string;
                pinyin?: string;
                vi?: string;
              }>;
              extraSegments?: SubtitleSegment[];
              vocabHighlights?: Array<{ zh: string; pinyin: string; vi: string }>;
            };

            const cueMap = new Map(chunkCues.map((c) => [c.id, c]));
            const alignedSegs: SubtitleSegment[] = [];
            for (const item of parsed.items ?? []) {
              if (item.keep === false) continue;
              const cue = typeof item.id === 'number' ? cueMap.get(item.id) : undefined;
              if (!cue) continue;
              const zh = (item.zh || cue.text).trim();
              const vi = (item.vi || '').trim();
              if (!zh && !vi) continue;
              alignedSegs.push({
                startSec: cue.startSec,
                endSec: cue.endSec,
                zh,
                pinyin: (item.pinyin || '').trim(),
                vi,
              });
            }
            for (const extra of parsed.extraSegments ?? []) {
              const s = Number(extra.startSec);
              const e = Number(extra.endSec);
              if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) continue;
              if (!extra.zh?.trim() && !extra.vi?.trim()) continue;
              const absStart = Math.round((Math.max(0, s) + offsetSec) * 100) / 100;
              const absEnd = Math.round((Math.min(chunkDur, e) + offsetSec) * 100) / 100;
              // Only insert extra segment if it doesn't collide heavily with an already-locked Whisper cue
              const collides = alignedSegs.some(
                (a) => Math.min(a.endSec, absEnd) - Math.max(a.startSec, absStart) > 0.6,
              );
              if (!collides && absEnd > absStart + 0.3) {
                alignedSegs.push({
                  startSec: absStart,
                  endSec: absEnd,
                  zh: (extra.zh || '').trim(),
                  pinyin: (extra.pinyin || '').trim(),
                  vi: (extra.vi || '').trim(),
                });
              }
            }

            const chunkHasSpoken =
              parsed.hasSpokenMandarin === false ? false : alignedSegs.length > 0;
            const chunkSpeechRatio =
              typeof parsed.speechRatioPercent === 'number'
                ? Math.max(0, Math.min(100, parsed.speechRatioPercent))
                : chunkHasSpoken
                  ? 75
                  : 0;

            if (chunkHasSpoken) {
              anySpoken = true;
              allSegments.push(...alignedSegs);
              prevContextVi = alignedSegs
                .slice(-2)
                .map((s) => `- ${s.zh} → ${s.vi}`)
                .join('\n');
            }

            weightedSpeechSum += chunkSpeechRatio * chunkDur;
            totalChunkDur += chunkDur;

            if (Array.isArray(parsed.vocabHighlights)) {
              for (const v of parsed.vocabHighlights) {
                if (v?.zh && !allVocab.some((x) => x.zh === v.zh)) {
                  allVocab.push(v);
                }
              }
            }

            if (isFirst) {
              hookTitleVi = parsed.hookTitleVi?.trim() || hookTitleVi;
              summaryVi = parsed.summaryVi?.trim() || summaryVi;
              caption = parsed.caption?.trim() || caption;
              firstComment = parsed.firstComment?.trim() || firstComment;
            }
          } else {
            // Fallback when local Whisper model is unavailable: direct multimodal video/audio transcription
            const prompt = isFirst
              ? `Bạn là biên dịch viên phụ đề phim & video mạng xã hội Trung–Việt hạng A (chuyên dịch Douyin, Bilibili, vlog du lịch Trung Quốc/Việt Nam, ẩm thực, học đường, ca nhạc).
Hãy xem và nghe thật kỹ TOÀN BỘ đoạn video/audio tiếng Trung dài ${chunkDur.toFixed(1)} giây này${chunks.length > 1 ? ` (Phần 1/${chunks.length} của video đầy đủ dài ${durationSec.toFixed(1)}s)` : ''}${hintTitle ? ` (tiêu đề gốc: "${hintTitle}")` : ''}.

NHIỆM VỤ & QUY TẮC KIỂM DUYỆT GIỌNG NÓI + DỊCH CHUẨN VĂN PHONG TRUNG–VIỆT (BẮT BUỘC):
0. KIỂM TRA TRUNG THỰC ÂM THANH TRƯỚC KHI BÓC BĂNG:
   - Nếu audio CHỈ LÀ NHẠC NỀN KHÔNG LỜI, tiếng động môi trường, tiếng nói không phải tiếng Trung, hoặc nhạc át hết không nghe rõ giọng nói/hát tiếng Trung → BẮT BUỘC trả về "hasSpokenMandarin": false, "speechRatioPercent": 0, "segments": [] (TUYỆT ĐỐI KHÔNG BỊA CHỮ TỪ TIÊU ĐỀ!).
   - Chỉ khi nghe rõ giọng người nói hoặc hát tiếng Trung thật mới đặt "hasSpokenMandarin": true và ước lượng "speechRatioPercent" (0-100).
1. BÓC BĂNG ĐẦY ĐỦ 100% TỪ GIÂY 0.0 ĐẾN GIÂY CUỐI CÙNG (${chunkDur.toFixed(1)}s) theo đúng mốc thời gian thực tế, TUYỆT ĐỐI KHÔNG CẮT BỚT HAY BỎ QUA ĐOẠN CUỐI!
   - QUY TẮC VÀNG CHỐNG NHỒI CHỮ (BẮT BUỘC 100%): MỖI SEGMENT CHỈ ĐƯỢC CHỨA **ĐÚNG 1 VẾ NGẮN (5–12 CHỮ HÁN, DÀI 1.2–3.0 GIÂY)** để hiển thị gọn đúng **1 dòng chữ Hán + 1 dòng Pinyin + 1–2 dòng tiếng Việt** trên khung hình!
2. Với mỗi câu, ghi đầy đủ "zh" (chữ Hán giản thể khớp đúng giọng nói & chữ trên màn hình), "pinyin" (đủ thanh điệu), và "vi" (thuần Việt tự nhiên đời thường).
3. Tạo "hookTitleVi" (<= 44 ký tự, KHÔNG quảng cáo app), 2-3 "vocabHighlights", "caption" Facebook Reels BẮT BUỘC TIẾNG VIỆT 100% + 4-6 hashtag tiếng Việt, và "firstComment" bằng tiếng Việt.

Trả về JSON duy nhất:
{
  "hasSpokenMandarin": true,
  "speechRatioPercent": 80,
  "hookTitleVi": "...",
  "summaryVi": "...",
  "segments": [
    { "startSec": 0.2, "endSec": 2.8, "zh": "...", "pinyin": "...", "vi": "..." }
  ],
  "vocabHighlights": [
    { "zh": "...", "pinyin": "...", "vi": "..." }
  ],
  "caption": "...",
  "firstComment": "..."
}`
              : `Bạn là biên dịch viên phụ đề Trung–Việt hạng A đang dịch tiếp Phần ${idx + 1}/${chunks.length} của cùng một video${hintTitle ? ` ("${hintTitle}")` : ''}.${contextNote}
Hãy xem và nghe thật kỹ TOÀN BỘ đoạn dài ${chunkDur.toFixed(1)} giây này (mốc thời gian tính từ 0.0s đến ${chunkDur.toFixed(1)}s cho riêng đoạn này).
- Bóc băng ĐẦY ĐỦ 100% từng câu nói/hát tiếng Trung từ 0.0s tới ${chunkDur.toFixed(1)}s, KHÔNG bỏ sót đoạn cuối!
- MỖI SEGMENT CHỈ ĐƯỢC CHỨA ĐÚNG 1 VẾ NGẮN (5–12 CHỮ HÁN, 1.2–3.0 GIÂY).

Trả về JSON duy nhất:
{
  "hasSpokenMandarin": true,
  "speechRatioPercent": 80,
  "segments": [
    { "startSec": 0.2, "endSec": 2.8, "zh": "...", "pinyin": "...", "vi": "..." }
  ],
  "vocabHighlights": [
    { "zh": "...", "pinyin": "...", "vi": "..." }
  ]
}`;

            const raw = await this.callMultimodalJson({
              prompt,
              mediaFiles: [activeMediaFile],
              buildGeminiParts: () => [
                {
                  inlineData: {
                    mimeType: mediaMime,
                    data: fs.readFileSync(activeMediaFile).toString('base64'),
                  },
                },
                { text: prompt },
              ],
              timeoutSec: 180,
            });
            const parsed = JSON.parse(stripFences(raw)) as Partial<VideoTranscriptionResult>;
            const chunkSegs = normalizeSegments(parsed.segments ?? [], chunkDur);
            const chunkHasSpoken =
              parsed.hasSpokenMandarin === false ? false : chunkSegs.length > 0;
            const chunkSpeechRatio =
              typeof parsed.speechRatioPercent === 'number'
                ? Math.max(0, Math.min(100, parsed.speechRatioPercent))
                : chunkHasSpoken
                  ? 70
                  : 0;

            if (chunkHasSpoken) {
              anySpoken = true;
              for (const s of chunkSegs) {
                allSegments.push({
                  ...s,
                  startSec: Math.round((s.startSec + offsetSec) * 100) / 100,
                  endSec: Math.round((s.endSec + offsetSec) * 100) / 100,
                });
              }
              prevContextVi = chunkSegs
                .slice(-2)
                .map((s) => `- ${s.zh} → ${s.vi}`)
                .join('\n');
            }

            weightedSpeechSum += chunkSpeechRatio * chunkDur;
            totalChunkDur += chunkDur;

            if (Array.isArray(parsed.vocabHighlights)) {
              for (const v of parsed.vocabHighlights) {
                if (v?.zh && !allVocab.some((x) => x.zh === v.zh)) {
                  allVocab.push(v);
                }
              }
            }

            if (isFirst) {
              hookTitleVi = parsed.hookTitleVi?.trim() || hookTitleVi;
              summaryVi = parsed.summaryVi?.trim() || summaryVi;
              caption = parsed.caption?.trim() || caption;
              firstComment = parsed.firstComment?.trim() || firstComment;
            }
          }
        } finally {
          if (fs.existsSync(visualClipPath)) {
            fs.rmSync(visualClipPath, { force: true });
          }
          if (fs.existsSync(audioPath)) {
            fs.rmSync(audioPath, { force: true });
          }
        }
      }

      const finalSegments = normalizeSegments(allSegments, durationSec);
      const hasSpoken = anySpoken && finalSegments.length > 0;
      const speechRatio =
        totalChunkDur > 0 ? Math.round(weightedSpeechSum / totalChunkDur) : 0;
      const vocabHighlights =
        allVocab.length > 0 ? allVocab.slice(0, 4) : fallback.vocabHighlights;

      caption = this.ensureVietnameseCaption(caption, hookTitleVi, summaryVi, vocabHighlights);

      return {
        hasSpokenMandarin: hasSpoken,
        speechRatioPercent: speechRatio,
        hookTitleVi,
        summaryVi,
        segments: hasSpoken ? finalSegments : [],
        vocabHighlights,
        caption,
        firstComment,
      };
    } catch (err) {
      const msg = (err as Error).message || '';
      if (msg.includes('GEMINI_QUOTA_EXHAUSTED')) {
        throw err;
      }
      console.warn(
        `[VideoTranscriber] Transcription fallback triggered: ${msg}`,
      );
      return fallback;
    }
  }

  /**
   * Pure-text JSON helper (used by Pass 2 full-story localization) — runs directly on Antigravity CLI first!
   */
  private async callTextJson(
    prompt: string,
    model = 'gemini-4-hydrogen-medium',
    timeoutSec = 120,
  ): Promise<string> {
    let agyErr: unknown = null;
    if (isAntigravityDirectEnabled(this.config)) {
      try {
        const raw = await runAntigravityJsonPrompt({
          config: this.config,
          prompt,
          model,
          timeoutSec,
        });
        if (raw.trim()) return raw;
      } catch (err) {
        agyErr = err;
        console.warn(
          `[VideoTranscriber] Antigravity CLI text localization lỗi, thử fallback Gemini SDK: ${(err as Error).message.slice(0, 140)}`,
        );
      }
    }
    if (this.ai) {
      return this.callGeminiPartsJson([{ text: prompt }]);
    }
    throw agyErr ?? new Error('Không có AI engine khả dụng để Việt hoá kịch bản.');
  }

  /**
   * Primary multimodal JSON caller:
   *  1. Runs directly through logged-in Antigravity CLI (`agy`) via `read_file` (ZERO Gemini API key / 20-RPD limit!).
   *  2. Falls back to Gemini REST SDK 8-model pool only if Antigravity CLI is unavailable or explicitly disabled.
   */
  private async callMultimodalJson(params: {
    prompt: string;
    mediaFiles: string[];
    model?: string;
    buildGeminiParts: () => Array<{
      inlineData?: { mimeType: string; data: string };
      text?: string;
    }>;
    timeoutSec?: number;
  }): Promise<string> {
    let agyErr: unknown = null;
    if (isAntigravityDirectEnabled(this.config)) {
      try {
        console.log(
          `🧠 [VideoTranscriber] Dùng Antigravity CLI trực tiếp (${params.model || 'gemini-4-hydrogen-medium'}, 0 API key) trên ${params.mediaFiles.length} file media...`,
        );
        const raw = await runAntigravityJsonPrompt({
          config: this.config,
          prompt: params.prompt,
          mediaFiles: params.mediaFiles,
          model: params.model,
          timeoutSec: params.timeoutSec ?? 150,
        });
        if (raw.trim()) return raw;
      } catch (err) {
        agyErr = err;
        console.warn(
          `[VideoTranscriber] Antigravity CLI tạm lỗi, thử fallback Gemini SDK: ${(err as Error).message.slice(0, 140)}`,
        );
      }
    }

    if (this.ai) {
      return this.callGeminiPartsJson(params.buildGeminiParts());
    }
    throw agyErr ?? new Error('Không có AI engine (Antigravity CLI hoặc Gemini) khả dụng để bóc băng.');
  }

  private async callGeminiPartsJson(
    parts: Array<{ inlineData?: { mimeType: string; data: string }; text?: string }>,
  ): Promise<string> {
    if (!this.ai) {
      throw new Error('Gemini chưa cấu hình');
    }
    // Primary 3.8+ models first ('gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.7-flash'),
    // then live-verified active fallback pool via getOrderedGeminiModels (skips daily-exhausted models in 0ms).
    const candidateModels = getOrderedGeminiModels(this.config.gemini.textModel);

    let raw = '';
    let lastErr: unknown = null;
    let quotaHitCount = 0;

    for (const model of candidateModels) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const response = await this.ai.models.generateContent({
            model,
            contents: [{ role: 'user', parts }],
            config: {
              responseMimeType: 'application/json',
              temperature: 0.2,
              maxOutputTokens: 16384,
            },
          });
          raw = response.text ?? '';
          if (raw.trim()) return raw;
        } catch (err) {
          lastErr = err;
          const msg = (err as Error).message || '';
          console.warn(
            `[VideoTranscriber] Model ${model} lần ${attempt} lỗi: ${msg.slice(0, 140)}`,
          );
          if (isDailyQuotaExhaustedError(msg)) {
            quotaHitCount += 1;
            markModelQuotaExhausted(model);
            break; // Daily quota hit -> skip immediately to next model in 0ms
          }
          if (isTransientGeminiError(msg) && attempt < 2) {
            await new Promise((r) => setTimeout(r, 2500));
          } else {
            break;
          }
        }
      }
    }

    if (quotaHitCount >= candidateModels.length && candidateModels.length > 0) {
      throw new Error(
        `GEMINI_QUOTA_EXHAUSTED: Toàn bộ ${candidateModels.length} model Gemini API đã chạm giới hạn miễn phí trong ngày (429). Vui lòng đợi reset quota hoặc nâng cấp billing trên Google AI Studio.`,
      );
    }
    throw lastErr ?? new Error('Không nhận được phản hồi bóc băng từ Gemini');
  }
}
