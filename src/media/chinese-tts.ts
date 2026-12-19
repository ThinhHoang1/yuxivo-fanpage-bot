import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const CHINESE_FEMALE_VOICE = 'zh-CN-XiaoxiaoNeural';
export const CHINESE_MALE_VOICE = 'zh-CN-YunxiNeural';
export const VIETNAMESE_FEMALE_VOICE = 'vi-VN-HoaiMyNeural';

export interface SynthesizedClip {
  audioPath: string;
  durationSec: number;
}

export interface TimedSpeechSegment {
  index: number;
  text: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  audioPath: string;
}

export async function probeAudioDurationSec(audioPath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        audioPath,
      ],
      { shell: false, timeout: 15_000 },
    );
    const val = Number.parseFloat(stdout.trim());
    return Number.isFinite(val) && val > 0 ? val : 1.0;
  } catch {
    return 1.0;
  }
}

async function runEdgeTtsRaw(params: {
  text: string;
  voice: string;
  rate: string;
  pitch?: string;
  outPath: string;
}): Promise<void> {
  const args = [
    '--voice',
    params.voice,
    `--rate=${params.rate}`,
    ...(params.pitch ? [`--pitch=${params.pitch}`] : []),
    '--text',
    params.text,
    '--write-media',
    params.outPath,
  ];

  // Try `edge-tts` binary directly first, fall back to `python -m edge_tts`
  try {
    await execFileAsync('edge-tts', args, { shell: false, timeout: 30_000 });
    if (fs.existsSync(params.outPath) && fs.statSync(params.outPath).size > 200) {
      return;
    }
  } catch {
    // fall through to python -m edge_tts
  }

  await execFileAsync('python', ['-m', 'edge_tts', ...args], {
    shell: false,
    timeout: 30_000,
  });

  if (!fs.existsSync(params.outPath) || fs.statSync(params.outPath).size < 200) {
    throw new Error(`Edge TTS không xuất được file âm thanh hợp lệ cho: "${params.text}"`);
  }
}

async function trimAndNormalizeSpeechWav(
  rawAudioPath: string,
  outWavPath: string,
  trimSilence = true,
): Promise<number> {
  const filters = trimSilence
    ? [
        // Trim leading and trailing near-silence cleanly while preserving natural consonant tails
        'silenceremove=start_periods=1:start_duration=0.02:start_threshold=-42dB:detection=peak',
        'areverse',
        'silenceremove=start_periods=1:start_duration=0.03:start_threshold=-42dB:detection=peak',
        'areverse',
        'apad=pad_dur=0.05',
        'highpass=f=70',
        'dynaudnorm=f=120:g=7:p=0.92',
      ].join(',')
    : 'highpass=f=70,dynaudnorm=f=120:g=7:p=0.92';

  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-i',
      rawAudioPath,
      '-af',
      filters,
      '-ar',
      '44100',
      '-ac',
      '2',
      '-c:a',
      'pcm_s16le',
      outWavPath,
    ],
    { shell: false, timeout: 25_000 },
  );

  return probeAudioDurationSec(outWavPath);
}

async function generateOfflinePlaceholderWav(
  outWavPath: string,
  durationSec: number,
): Promise<number> {
  const safeDur = Math.max(0.4, Math.min(8, durationSec));
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${safeDur.toFixed(2)}:sample_rate=44100`,
      '-af',
      'volume=0.03',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-c:a',
      'pcm_s16le',
      outWavPath,
    ],
    { shell: false, timeout: 15_000 },
  );
  return probeAudioDurationSec(outWavPath);
}

/**
 * Synthesizes a single Chinese utterance using Microsoft Edge Neural TTS
 * and trims excess leading/trailing silence for tight video sync.
 */
export async function synthesizeChineseUtterance(params: {
  text: string;
  voice?: string;
  rate?: string;
  pitch?: string;
  outWavPath: string;
  tmpDir: string;
}): Promise<SynthesizedClip> {
  fs.mkdirSync(path.dirname(params.outWavPath), { recursive: true });
  fs.mkdirSync(params.tmpDir, { recursive: true });

  if (process.env.FANPAGE_OFFLINE_TTS === 'true') {
    const est = Math.max(0.7, Math.min(3.2, params.text.length * 0.22));
    const dur = await generateOfflinePlaceholderWav(params.outWavPath, est);
    return { audioPath: params.outWavPath, durationSec: dur };
  }

  const rawMp3 = path.join(
    params.tmpDir,
    `tts_raw_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.mp3`,
  );
  try {
    await runEdgeTtsRaw({
      text: params.text,
      voice: params.voice ?? CHINESE_FEMALE_VOICE,
      rate: params.rate ?? '+0%',
      pitch: params.pitch,
      outPath: rawMp3,
    });
    const dur = await trimAndNormalizeSpeechWav(rawMp3, params.outWavPath, true);
    return { audioPath: params.outWavPath, durationSec: dur };
  } finally {
    if (fs.existsSync(rawMp3)) fs.rmSync(rawMp3, { force: true });
  }
}

/**
 * Synthesizes a dual-voice Chinese vocabulary clip (Female voice -> short pause -> Male voice),
 * matching the viral rhythmic dual-voice pronunciation pattern.
 */
export async function synthesizeDualVoiceWord(params: {
  wordZh: string;
  outWavPath: string;
  tmpDir: string;
  rate?: string;
  gapSec?: number;
  tailPadSec?: number;
}): Promise<SynthesizedClip> {
  fs.mkdirSync(path.dirname(params.outWavPath), { recursive: true });
  fs.mkdirSync(params.tmpDir, { recursive: true });

  const gapSec = params.gapSec ?? 0.14;
  const tailPadSec = params.tailPadSec ?? 0.22;
  const rate = params.rate ?? '-4%';
  const tag = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const femaleWav = path.join(params.tmpDir, `word_f_${tag}.wav`);
  const maleWav = path.join(params.tmpDir, `word_m_${tag}.wav`);

  try {
    await Promise.all([
      synthesizeChineseUtterance({
        text: params.wordZh,
        voice: CHINESE_FEMALE_VOICE,
        rate,
        outWavPath: femaleWav,
        tmpDir: params.tmpDir,
      }),
      synthesizeChineseUtterance({
        text: params.wordZh,
        voice: CHINESE_MALE_VOICE,
        rate,
        outWavPath: maleWav,
        tmpDir: params.tmpDir,
      }),
    ]);

    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        femaleWav,
        '-i',
        maleWav,
        '-f',
        'lavfi',
        '-t',
        gapSec.toFixed(3),
        '-i',
        'anullsrc=channel_layout=stereo:sample_rate=44100',
        '-f',
        'lavfi',
        '-t',
        tailPadSec.toFixed(3),
        '-i',
        'anullsrc=channel_layout=stereo:sample_rate=44100',
        '-filter_complex',
        '[0:a][2:a][1:a][3:a]concat=n=4:v=0:a=1[aout]',
        '-map',
        '[aout]',
        '-ar',
        '44100',
        '-ac',
        '2',
        '-c:a',
        'pcm_s16le',
        params.outWavPath,
      ],
      { shell: false, timeout: 25_000 },
    );

    const durationSec = await probeAudioDurationSec(params.outWavPath);
    return { audioPath: params.outWavPath, durationSec };
  } finally {
    if (fs.existsSync(femaleWav)) fs.rmSync(femaleWav, { force: true });
    if (fs.existsSync(maleWav)) fs.rmSync(maleWav, { force: true });
  }
}

/**
 * Synthesizes an array of Chinese listening phrases one by one and concatenates them
 * with exact deterministic gaps so subtitle startSec/endSec have 0ms drift.
 */
export async function synthesizeTimedListeningTrack(params: {
  phrasesZh: string[];
  outWavPath: string;
  tmpDir: string;
  voice?: string;
  voices?: string[];
  pitches?: Array<string | undefined>;
  rate?: string;
  leadInSec?: number;
  pauseBetweenSec?: number;
  tailOutSec?: number;
}): Promise<{
  audioPath: string;
  totalDurationSec: number;
  timings: TimedSpeechSegment[];
}> {
  if (params.phrasesZh.length === 0) {
    throw new Error('Cần ít nhất 1 câu tiếng Trung để tạo audio luyện nghe.');
  }

  fs.mkdirSync(path.dirname(params.outWavPath), { recursive: true });
  fs.mkdirSync(params.tmpDir, { recursive: true });

  const leadInSec = params.leadInSec ?? 0.35;
  const pauseBetweenSec = params.pauseBetweenSec ?? 0.28;
  const tailOutSec = params.tailOutSec ?? 0.65;
  const voice = params.voice ?? CHINESE_FEMALE_VOICE;
  const rate = params.rate ?? '-10%';

  const tempFiles: string[] = [];
  const timings: TimedSpeechSegment[] = [];
  const concatInputs: string[] = [];

  try {
    const leadPath = path.join(params.tmpDir, `listen_lead_${Date.now()}.wav`);
    const gapPath = path.join(params.tmpDir, `listen_gap_${Date.now()}.wav`);
    const tailPath = path.join(params.tmpDir, `listen_tail_${Date.now()}.wav`);
    tempFiles.push(leadPath, gapPath, tailPath);

    await Promise.all([
      createSilenceWav(leadPath, leadInSec),
      createSilenceWav(gapPath, pauseBetweenSec),
      createSilenceWav(tailPath, tailOutSec),
    ]);

    // Synthesize all phrases in parallel batches (concurrency=6) -> ~5-6x faster for 20+ sentence stories!
    const clipPaths = params.phrasesZh.map((_, i) =>
      path.join(params.tmpDir, `listen_seg_${Date.now()}_${i}.wav`),
    );
    tempFiles.push(...clipPaths);

    const synthesized: SynthesizedClip[] = new Array(params.phrasesZh.length);
    const concurrency = 6;
    for (let start = 0; start < params.phrasesZh.length; start += concurrency) {
      const batch = params.phrasesZh.slice(start, start + concurrency);
      const batchResults = await Promise.all(
        batch.map((phrase, offset) => {
          const idx = start + offset;
          return synthesizeChineseUtterance({
            text: phrase,
            voice: params.voices?.[idx] ?? voice,
            pitch: params.pitches?.[idx],
            rate,
            outWavPath: clipPaths[idx],
            tmpDir: params.tmpDir,
          });
        }),
      );
      batchResults.forEach((clip, offset) => {
        synthesized[start + offset] = clip;
      });
    }

    concatInputs.push(leadPath);
    let cursor = leadInSec;

    for (let i = 0; i < params.phrasesZh.length; i++) {
      const phrase = params.phrasesZh[i];
      const clip = synthesized[i];

      const startSec = Number(cursor.toFixed(3));
      const endSec = Number((cursor + clip.durationSec).toFixed(3));
      timings.push({
        index: i,
        text: phrase,
        startSec,
        endSec,
        durationSec: clip.durationSec,
        audioPath: clip.audioPath,
      });

      concatInputs.push(clip.audioPath);
      cursor += clip.durationSec;

      if (i < params.phrasesZh.length - 1) {
        concatInputs.push(gapPath);
        cursor += pauseBetweenSec;
      }
    }

    concatInputs.push(tailPath);

    // Concat using FFmpeg filter_complex so timestamps stay sample-accurate
    const ffmpegArgs = ['-y'];
    for (const file of concatInputs) {
      ffmpegArgs.push('-i', file);
    }
    const streamRefs = concatInputs.map((_, idx) => `[${idx}:a]`).join('');
    ffmpegArgs.push(
      '-filter_complex',
      `${streamRefs}concat=n=${concatInputs.length}:v=0:a=1[aout]`,
      '-map',
      '[aout]',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-c:a',
      'pcm_s16le',
      params.outWavPath,
    );

    await execFileAsync('ffmpeg', ffmpegArgs, { shell: false, timeout: 45_000 });
    const totalDurationSec = await probeAudioDurationSec(params.outWavPath);
    return {
      audioPath: params.outWavPath,
      totalDurationSec,
      timings,
    };
  } finally {
    for (const f of tempFiles) {
      if (fs.existsSync(f)) fs.rmSync(f, { force: true });
    }
  }
}

async function createSilenceWav(outPath: string, durationSec: number): Promise<void> {
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-t',
      Math.max(0.05, durationSec).toFixed(3),
      '-i',
      'anullsrc=channel_layout=stereo:sample_rate=44100',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-c:a',
      'pcm_s16le',
      outPath,
    ],
    { shell: false, timeout: 15_000 },
  );
}

/**
 * Mixes foreground narration audio with an optional looping background music track,
 * cleanly ducking the BGM volume and adding gentle fade-in / fade-out.
 */
export async function mixNarrationWithBgm(params: {
  narrationPath: string;
  bgmPath?: string;
  outAudioPath: string;
  bgmVolume?: number;
  totalDurationSec: number;
}): Promise<string> {
  fs.mkdirSync(path.dirname(params.outAudioPath), { recursive: true });
  const bgmVolume = params.bgmVolume ?? 0.16;
  const fadeOutStart = Math.max(0.5, params.totalDurationSec - 1.1);

  if (params.bgmPath && fs.existsSync(params.bgmPath)) {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        params.narrationPath,
        '-stream_loop',
        '-1',
        '-i',
        params.bgmPath,
        '-filter_complex',
        [
          `[0:a]aresample=44100,volume=1.08[vox]`,
          `[1:a]aresample=44100,atrim=0:${params.totalDurationSec.toFixed(3)},afade=t=in:st=0:d=0.6,afade=t=out:st=${fadeOutStart.toFixed(3)}:d=1.0,volume=${bgmVolume.toFixed(3)}[bgm]`,
          `[vox][bgm]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95[aout]`,
        ].join(';'),
        '-map',
        '[aout]',
        '-c:a',
        'aac',
        '-b:a',
        '160k',
        '-ar',
        '44100',
        '-ac',
        '2',
        params.outAudioPath,
      ],
      { shell: false, timeout: 30_000 },
    );
    return params.outAudioPath;
  }

  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-i',
      params.narrationPath,
      '-c:a',
      'aac',
      '-b:a',
      '160k',
      '-ar',
      '44100',
      '-ac',
      '2',
      params.outAudioPath,
    ],
    { shell: false, timeout: 20_000 },
  );
  return params.outAudioPath;
}
