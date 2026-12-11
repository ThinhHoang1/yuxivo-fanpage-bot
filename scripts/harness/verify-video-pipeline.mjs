#!/usr/bin/env node
/**
 * Yuxivo Video Production — architecture, safety, and runtime readiness harness.
 *
 * Usage:
 *   pnpm video:harness
 *   pnpm video:harness -- --static
 *
 * Default mode checks both source contracts and local runtime dependencies.
 * --static skips binary/model checks (useful in CI or source-only environments).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const STATIC_ONLY = process.argv.includes('--static');
const results = [];

function read(rel) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) throw new Error(`Missing required file: ${rel}`);
  return fs.readFileSync(full, 'utf8');
}
function has(source, token, label) {
  if (!source.includes(token)) throw new Error(`${label} must contain: ${token}`);
}
function hasRegex(source, regex, label) {
  if (!regex.test(source)) throw new Error(`${label} does not satisfy: ${regex}`);
}
function run(command, args, timeout = 12_000) {
  return spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout,
    shell: process.platform === 'win32',
    windowsHide: true,
  });
}
async function check(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true });
    console.log(`✅ [${String(results.length).padStart(2, '0')}/10] ${name} — ${detail || 'OK'} (${Date.now() - started}ms)`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ name, ok: false, detail });
    console.error(`❌ [${String(results.length).padStart(2, '0')}/10] ${name} — ${detail}`);
  }
}

console.log('\n🎬 YUXIVO VIDEO PRODUCTION HARNESS');
console.log(`Root: ${ROOT}`);
console.log(`Mode: ${STATIC_ONLY ? 'static contracts' : 'static + runtime readiness'}\n`);

await check('01 Discovery, safe download, and source filters', () => {
  const src = read('src/media/video-downloader.ts');
  for (const token of [
    'searchBilibiliPopularChineseVideos',
    'searchViralChineseVideos',
    'downloadChineseVideo',
    'downloadBilibiliPublicHtml5Mp4',
    'probeVideo',
    'isLikelyMultiPartClip',
    'assertSafePublicUrl',
    "shell: false",
  ]) has(src, token, 'video-downloader.ts');
  return 'Bilibili/YouTube discovery, safe ingestion, FFprobe, multipart filter';
});

await check('02 Speech transcription, OCR, and timestamp normalization', () => {
  const src = read('src/media/video-transcriber.ts');
  for (const token of [
    'extractSubtitleContactSheets',
    'resolveWhisperModels',
    'ggml-silero-v5.1.2.bin',
    'normalizeSegments',
    'splitOverlongSegment',
    'runAntigravityJsonPrompt',
    'getOrderedGeminiModels',
  ]) has(src, token, 'video-transcriber.ts');
  return 'Contact sheets + Whisper/Silero + AI fallback + bounded subtitle cues';
});

await check('03 Three-tier ASS subtitle and 9:16 renderer', () => {
  const ass = read('src/media/subtitle-ass.ts');
  const studio = read('src/media/reels-studio.ts');
  const frame = read('src/media/reel-frame-renderer.ts');
  has(ass, 'Hanzi', 'subtitle-ass.ts');
  has(studio, 'editChineseVideoToReel', 'reels-studio.ts');
  has(studio, 'libx264', 'reels-studio.ts');
  has(studio, '1080', 'reels-studio.ts');
  has(studio, '1920', 'reels-studio.ts');
  has(studio, 'yuv420p', 'reels-studio.ts');
  has(studio, 'writeAssFile', 'reels-studio.ts');
  has(frame, 'renderYuxivoReelFramePng', 'reel-frame-renderer.ts');
  return 'ASS + branded 1080×1920 / 30fps H.264 composition';
});

await check('04 Neural TTS is real by default; sine placeholder is test-only', () => {
  const src = read('src/media/chinese-tts.ts');
  has(src, 'zh-CN-XiaoxiaoNeural', 'chinese-tts.ts');
  has(src, 'zh-CN-YunxiNeural', 'chinese-tts.ts');
  has(src, 'runEdgeTtsRaw', 'chinese-tts.ts');
  has(src, 'probeAudioDurationSec', 'chinese-tts.ts');
  has(src, 'trimAndNormalizeSpeechWav', 'chinese-tts.ts');
  has(src, "process.env.FANPAGE_OFFLINE_TTS === 'true'", 'chinese-tts.ts');
  has(src, 'sine=frequency=440', 'chinese-tts.ts');
  const start = src.indexOf('export async function synthesizeChineseUtterance');
  const end = src.indexOf('\n}', start);
  const productionFunction = src.slice(start, end);
  hasRegex(productionFunction, /runEdgeTtsRaw\(/, 'synthesizeChineseUtterance');
  hasRegex(productionFunction, /FANPAGE_OFFLINE_TTS/, 'synthesizeChineseUtterance');
  if (productionFunction.indexOf('runEdgeTtsRaw(') < productionFunction.indexOf('generateOfflinePlaceholderWav(')) {
    throw new Error('Offline tone must not be the default TTS path');
  }
  return 'Xiaoxiao/Yunxi Neural TTS + measured duration; 440 Hz only behind explicit offline flag';
});

await check('05 Orchestrator connects discovery to real video drafts', () => {
  const src = read('src/workflows/orchestrator.ts');
  for (const token of [
    'createViralChineseReelDraft',
    'searchBilibiliPopularChineseVideos',
    'createChineseVideoReelDraft',
    'createListeningReelDraft',
    'createStoryPodcastReelDraft',
    'pending_approval',
    'mediaPaths',
  ]) has(src, token, 'orchestrator.ts');
  return 'Viral source-video, listening, and narrated story pipelines create drafts';
});

await check('06 Approval and publish safety remain in the pipeline', () => {
  const zalo = read('src/zalo/zalo-bot.ts');
  const bridge = read('src/agent/antigravity-bridge.ts');
  const orch = read('src/workflows/orchestrator.ts');
  const graph = read('src/facebook/graph-client.ts');
  for (const token of ['sendDraftForApproval', 'run_viral_reel', 'run_story_reel']) has(zalo, token, 'zalo-bot.ts');
  for (const token of ['[[RUN_VIRAL_REEL', '[[RUN_STORY_REEL']) has(bridge, token, 'antigravity-bridge.ts');
  has(orch, 'publishingLocks', 'orchestrator.ts');
  has(graph, 'verifyVideoPublished', 'graph-client.ts');
  return 'Zalo preview/approval + idempotent publishing + Meta ready-state check';
});

await check('07 Skill and contract are discoverable and actionable', () => {
  const skill = read('.agents/skills/yuxivo-video-production/SKILL.md');
  const contract = read('.agents/skills/yuxivo-video-production/references/PIPELINE_CONTRACT.md');
  const agents = read('AGENTS.md');
  for (const token of ['name: yuxivo-video-production', 'TTS production contract', 'Mandatory quality gates', 'FANPAGE_OFFLINE_TTS=true']) {
    has(skill, token, 'yuxivo-video-production/SKILL.md');
  }
  for (const token of ['Required invariants', 'Runtime readiness', 'Rights and safety']) has(contract, token, 'PIPELINE_CONTRACT.md');
  has(agents, 'yuxivo-video-production', 'AGENTS.md');
  return 'Dedicated video production skill + executable contract + workspace discovery';
});

await check('08 Runtime configuration does not ship offline TTS', () => {
  const envExample = read('.env.example');
  const skill = read('.agents/skills/yuxivo-video-production/SKILL.md');
  if (/^FANPAGE_OFFLINE_TTS\s*=\s*true/im.test(envExample)) {
    throw new Error('.env.example must not enable placeholder TTS');
  }
  has(skill, 'must never be enabled for a deliverable', 'video skill');
  return '.env.example has no production placeholder-TTS opt-in';
});

await check('09 Required local media and voice dependencies', () => {
  if (STATIC_ONLY) return 'Skipped by --static';
  const missing = [];
  for (const bin of ['ffmpeg', 'ffprobe', 'yt-dlp']) {
    const arg = bin === 'ffmpeg' || bin === 'ffprobe' ? '-version' : '--version';
    const result = run(bin, [arg]);
    if (result.error || result.status !== 0) missing.push(bin);
  }
  const edgeBin = run('edge-tts', ['--version']);
  const pythonCandidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
  let pythonTts = false;
  for (const py of pythonCandidates) {
    const args = py === 'py' ? ['-3', '-m', 'edge_tts', '--version'] : ['-m', 'edge_tts', '--version'];
    const result = run(py, args);
    if (!result.error && result.status === 0) { pythonTts = true; break; }
  }
  if ((edgeBin.error || edgeBin.status !== 0) && !pythonTts) missing.push('edge-tts (binary or Python module)');
  if (missing.length) throw new Error(`Missing runtime dependencies: ${missing.join(', ')}. See video-production skill.`);
  return 'FFmpeg + FFprobe + yt-dlp + Edge TTS available';
});

await check('10 Whisper/Silero model assets and output contract', () => {
  if (STATIC_ONLY) return 'Skipped by --static';
  const modelDir = path.join(ROOT, 'data', 'models');
  const whisperCandidates = ['ggml-small-q5_1.bin', 'ggml-small.bin', 'ggml-medium-q5_0.bin', 'ggml-base.bin'];
  const whisper = whisperCandidates.find((name) => {
    const full = path.join(modelDir, name);
    return fs.existsSync(full) && fs.statSync(full).size > 10_000_000;
  });
  if (!whisper) throw new Error('No usable Whisper model in data/models/.');
  const vad = path.join(modelDir, 'ggml-silero-v5.1.2.bin');
  if (!fs.existsSync(vad)) throw new Error('Missing data/models/ggml-silero-v5.1.2.bin');
  const cfg = read('src/config/env.ts');
  has(cfg, 'outputDir', 'config/env.ts');
  return `Whisper=${whisper} + Silero VAD + output directory configured`;
});

const passed = results.filter((item) => item.ok).length;
console.log(`\n${'='.repeat(64)}`);
console.log(`🎬 VIDEO HARNESS: ${passed}/${results.length} CHECKS PASSED`);
console.log(`${'='.repeat(64)}\n`);
if (passed !== results.length) process.exit(1);
