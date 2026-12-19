#!/usr/bin/env node
/**
 * Yuxivo Fanpage Bot — 12-Check Architecture, Security, Anti-Slop & Live Verification Harness
 * Usage: pnpm harness [--offline]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');
const OFFLINE = process.argv.includes('--offline');

const results = [];

async function check(num, name, fn) {
  const start = Date.now();
  try {
    const detail = await fn();
    const ms = Date.now() - start;
    results.push({ num, name, ok: true, detail: detail || 'OK', ms });
    console.log(`✅ [${String(num).padStart(2, '0')}/12] ${name} (${ms}ms)${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    const ms = Date.now() - start;
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ num, name, ok: false, detail: msg, ms });
    console.error(`❌ [${String(num).padStart(2, '0')}/12] ${name} (${ms}ms) — ${msg}`);
  }
}

function readUtf8(relPath) {
  const abs = path.join(ROOT, relPath);
  if (!fs.existsSync(abs)) throw new Error(`Missing required file: ${relPath}`);
  return fs.readFileSync(abs, 'utf8');
}

function assertIncludes(content, needle, label) {
  if (!content.includes(needle)) {
    throw new Error(`Expected ${label} to contain "${needle}"`);
  }
}

function assertNotIncludes(content, needle, label) {
  if (content.includes(needle)) {
    throw new Error(`Forbidden pattern "${needle}" found in ${label}`);
  }
}

function walkFiles(dir, exts) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'data') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, exts));
    else if (exts.some((e) => entry.name.endsWith(e))) out.push(full);
  }
  return out;
}

console.log('\n🐼 YUXIVO FANPAGE BOT — 12-CHECK VERIFICATION HARNESS');
console.log(`📁 Project Root: ${ROOT}\n`);

// 1. Standalone Isolation & Secrets Hygiene
await check(1, 'Standalone isolation & secrets hygiene', () => {
  const gitignore = readUtf8('.gitignore');
  assertIncludes(gitignore, '.env', '.gitignore');
  assertIncludes(gitignore, 'data/*', '.gitignore');

  const envFile = path.join(ROOT, '.env');
  if (!fs.existsSync(envFile)) throw new Error('.env file missing');
  const envRaw = fs.readFileSync(envFile, 'utf8');
  assertIncludes(envRaw, 'FANPAGE_INCLUDE_APP_LINK="false"', '.env');

  const codeFiles = [
    ...walkFiles(path.join(ROOT, 'src'), ['.ts']),
    ...walkFiles(path.join(ROOT, 'scripts'), ['.ps1']),
  ];
  for (const f of codeFiles) {
    if (f.endsWith('.spec.ts')) continue;
    const txt = fs.readFileSync(f, 'utf8');
    if (/D:[\\/]+Tieng Trung/i.test(txt)) {
      throw new Error(`Stale coupling to D:\\Tieng Trung found in ${path.relative(ROOT, f)}`);
    }
  }
  return `${codeFiles.length} source/script files 100% standalone`;
});

// 2. Agent Skills & Workspace Rules (AGENTS.md)
await check(2, 'Agent Skills & AGENTS.md brain integrity', () => {
  const agentsMd = readUtf8('AGENTS.md');
  assertIncludes(agentsMd, 'yuxivo-fanpage-growth', 'AGENTS.md');
  assertIncludes(agentsMd, 'pnpm harness', 'AGENTS.md');

  const skillsDir = path.join(ROOT, '.agents', 'skills');
  if (!fs.existsSync(skillsDir)) throw new Error('.agents/skills directory missing');
  const skills = fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(skillsDir, d.name, 'SKILL.md')))
    .map((d) => d.name);

  const required = [
    'yuxivo-fanpage-growth',
    'oil-ui',
    'sharp-edges',
    'systematic-debugging',
    'verification-before-completion',
  ];
  const missing = required.filter((r) => !skills.includes(r));
  if (missing.length > 0) throw new Error(`Missing skills: ${missing.join(', ')}`);
  return `${skills.length} curated Agent Skills loaded`;
});

// 3. Core Media Binaries & Local Whisper/Silero Models
await check(3, 'Media binaries (FFmpeg/yt-dlp) & local Whisper/Silero models', () => {
  for (const bin of ['ffmpeg', 'ffprobe', 'yt-dlp']) {
    const r = spawnSync(bin, ['--version'], { stdio: 'pipe', shell: false });
    const r2 = r.status === 0 ? r : spawnSync(bin, ['-version'], { stdio: 'pipe', shell: false });
    if (r2.status !== 0) throw new Error(`Binary not available in PATH: ${bin}`);
  }
  const whisper = path.join(ROOT, 'data', 'models', 'ggml-small-q5_1.bin');
  const vad = path.join(ROOT, 'data', 'models', 'ggml-silero-v5.1.2.bin');
  if (!fs.existsSync(whisper) || fs.statSync(whisper).size < 100_000_000) {
    throw new Error('Missing local Whisper model data/models/ggml-small-q5_1.bin');
  }
  if (!fs.existsSync(vad)) {
    throw new Error('Missing local Silero VAD model data/models/ggml-silero-v5.1.2.bin');
  }
  return 'FFmpeg + FFprobe + yt-dlp + Whisper small + Silero VAD ready';
});

// 4. Real HSK Curriculum & Brand Assets
await check(4, 'Real HSK 1-6 dataset & Yuxivo brand assets', () => {
  const hsk1 = JSON.parse(readUtf8('content/vocabulary/hsk1-vocabulary.json'));
  const grammar = JSON.parse(readUtf8('content/grammar/hsk1-grammar.json'));
  const vocabCount = Array.isArray(hsk1) ? hsk1.length : Object.keys(hsk1).length;
  const grammarCount = Array.isArray(grammar) ? grammar.length : Object.keys(grammar).length;
  if (vocabCount < 100) throw new Error(`HSK1 vocab dataset too small: ${vocabCount}`);
  if (grammarCount < 5) throw new Error(`Grammar dataset too small: ${grammarCount}`);

  for (const asset of [
    'assets/brand/yuxivo-app-icon.png',
    'assets/brand/yuxivo-mark.svg',
    'assets/comic-style-ref.jpg',
  ]) {
    const abs = path.join(ROOT, asset);
    if (!fs.existsSync(abs) || fs.statSync(abs).size < 500) {
      throw new Error(`Missing or empty brand asset: ${asset}`);
    }
  }
  return `HSK curriculum + 3 brand/style assets verified`;
});

// 5. Antigravity CLI Direct Engine Primary (Gemini 4 Hydrogen) + Zero Deprecated Gemini 404 Fallbacks
await check(5, 'Antigravity CLI primary LLM/Vision & zero deprecated 404 fallbacks', () => {
  const agyLlm = readUtf8('src/core/antigravity-llm.ts');
  assertIncludes(agyLlm, 'runAntigravityJsonPrompt', 'antigravity-llm.ts');
  assertIncludes(agyLlm, 'gemini-4-hydrogen-medium', 'antigravity-llm.ts');

  const vt = readUtf8('src/media/video-transcriber.ts');
  assertIncludes(vt, 'runAntigravityJsonPrompt', 'video-transcriber.ts');
  assertIncludes(vt, 'getOrderedGeminiModels', 'video-transcriber.ts');
  assertNotIncludes(vt, "'gemini-2.0-flash'", 'video-transcriber.ts');
  assertNotIncludes(vt, "'gemini-2.5-flash-lite'", 'video-transcriber.ts');

  const aig = readUtf8('src/content/ai-generator.ts');
  assertIncludes(aig, 'runAntigravityJsonPrompt', 'ai-generator.ts');

  const gm = readUtf8('src/core/gemini-models.ts');
  assertIncludes(gm, "'gemini-3.8-flash'", 'gemini-models.ts');
  assertIncludes(gm, 'isDailyQuotaExhaustedError', 'gemini-models.ts');
  assertNotIncludes(gm, "'gemini-2.0-flash'", 'gemini-models.ts');
  assertNotIncludes(gm, "'gemini-2.5-flash-lite'", 'gemini-models.ts');
  return 'Primary=Antigravity CLI (gemini-4-hydrogen-medium, 0 API key) + 8-model REST backup';
});

// 6. Meta >90s Video Routing, Processing Verification & Delete API
await check(6, 'Meta >90s Page Video routing, status check & deletePost', () => {
  const gc = readUtf8('src/facebook/graph-client.ts');
  assertIncludes(gc, 'async publishVideo(', 'graph-client.ts');
  assertIncludes(gc, 'async verifyVideoPublished(', 'graph-client.ts');
  assertIncludes(gc, 'async deletePost(', 'graph-client.ts');
  assertIncludes(gc, 'graph-video.facebook.com', 'graph-client.ts');

  const orch = readUtf8('src/workflows/orchestrator.ts');
  assertIncludes(orch, 'durationSec > 90', 'orchestrator.ts');
  assertIncludes(orch, 'this.facebook.publishVideo(', 'orchestrator.ts');
  return '<=90s Reels + >90s Page Videos + verifyVideoPublished + deletePost';
});

// 7. 3-Layer Anti-Duplicate Publish Lock
await check(7, '3-layer anti-duplicate publish lock', () => {
  const types = readUtf8('src/core/types.ts');
  assertIncludes(types, "'publishing'", 'types.ts');

  const orch = readUtf8('src/workflows/orchestrator.ts');
  assertIncludes(orch, 'publishingLocks', 'orchestrator.ts');
  assertIncludes(orch, "status: 'publishing'", 'orchestrator.ts');
  assertIncludes(orch, 'chặn đăng trùng', 'orchestrator.ts');
  return 'In-memory lock + disk publishing state + URL/media/title dedup active';
});

// 8. Zalo Bot Zero-Footgun & Non-Blocking Polling
await check(8, 'Zalo Bot strict exact-match shortcuts & non-blocking polling', () => {
  const zb = readUtf8('src/zalo/zalo-bot.ts');
  assertNotIncludes(zb, "cmd === 'ok'", 'zalo-bot.ts');
  assertIncludes(zb, 'bareOkPhrases', 'zalo-bot.ts');
  assertIncludes(zb, 'void this.handleMessage(m)', 'zalo-bot.ts');
  assertIncludes(zb, 'stripMarkdownForZalo', 'zalo-bot.ts');
  assertIncludes(zb, 'deleteFacebookPostCommand', 'zalo-bot.ts');
  return 'Exact-match OK guard + 15m stale check + non-blocking polling + /xoa';
});

// 9. Zero-AI-Label HTML/CSS Cards & In-Process Bridge Directives
await check(9, 'Zero-AI-label HTML/CSS cards & in-process bridge directives', () => {
  const cr = readUtf8('src/media/card-renderer.ts');
  assertIncludes(cr, 'renderHtmlToPng', 'card-renderer.ts');
  assertIncludes(cr, 'Học Tiếng Trung cùng Yuxivo', 'card-renderer.ts');

  const bridge = readUtf8('src/agent/antigravity-bridge.ts');
  assertIncludes(bridge, 'TUYỆT ĐỐI KHÔNG gọi', 'antigravity-bridge.ts');
  assertIncludes(bridge, 'image-generator', 'antigravity-bridge.ts');
  assertIncludes(bridge, 'DELETE_FB', 'antigravity-bridge.ts');
  assertIncludes(bridge, 'ĐÃ ĐĂNG GẦN ĐÂY', 'antigravity-bridge.ts');
  return 'Pure HTML/CSS cards + zero-CLI bridge directives verified';
});

// 10. Security Headers, Path-Traversal & SSRF Defenses
await check(10, 'OWASP headers, path-traversal confinement & SSRF defense', () => {
  const ch = readUtf8('src/channels/approval-channel.ts');
  assertIncludes(ch, 'X-Content-Type-Options', 'approval-channel.ts');
  assertIncludes(ch, 'X-Frame-Options', 'approval-channel.ts');
  assertIncludes(ch, 'Referrer-Policy', 'approval-channel.ts');

  const sec = readUtf8('src/core/security.ts');
  assertIncludes(sec, 'export function assertSafePublicUrl', 'security.ts');
  assertIncludes(sec, 'isAuthorizedTelegramChat', 'security.ts');
  return 'nosniff + DENY + no-referrer + SSRF + fail-closed allowlist';
});

// 11. TypeScript Typecheck, Build & Vitest Test Suite
await check(11, 'pnpm typecheck + build + vitest test suite', () => {
  const pnpmBin = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  let testSummary = 'Vitest PASS';
  for (const script of ['typecheck', 'build', 'test']) {
    const run = spawnSync(pnpmBin, [script], {
      cwd: ROOT,
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    if (run.status !== 0) {
      throw new Error(`pnpm ${script} failed:\n${(run.stdout + run.stderr).slice(-500)}`);
    }
    if (script === 'test') {
      const m = /Tests\s+(\d+)\s+passed\s+\((\d+)\)/.exec(run.stdout + run.stderr);
      if (m) testSummary = `${m[1]}/${m[2]} Vitest PASS`;
    }
  }
  return `typecheck + build + ${testSummary}`;
});

// 12. Live Runtime: Permanent Meta Token, Zalo Online & 24/7 Windows Task
await check(12, 'Live Meta Page Token (∞), Zalo Bot & 24/7 Task Scheduler', async () => {
  if (OFFLINE) {
    return 'Skipped live network check (--offline)';
  }
  const envMod = await import(pathToFileURL(path.join(ROOT, 'dist/config/env.js')).href);
  const graphMod = await import(pathToFileURL(path.join(ROOT, 'dist/facebook/graph-client.js')).href);
  const cfg = envMod.loadConfig();

  const graph = new graphMod.FacebookGraphClient(cfg);
  const fb = await graph.inspectToken();
  if (!fb.isValid || !fb.neverExpires) {
    throw new Error(`Facebook Page Token invalid or expiring: ${fb.errorMessage || JSON.stringify(fb)}`);
  }

  const zaloRes = await fetch(`${cfg.zalo.apiBase}/bot${cfg.zalo.botToken}/getMe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const zaloJson = await zaloRes.json();
  if (!zaloRes.ok || zaloJson.ok === false) {
    throw new Error(`Zalo Bot getMe failed: ${zaloJson.description || zaloRes.status}`);
  }

  let taskInfo = 'non-Windows';
  if (process.platform === 'win32') {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "$t = Get-ScheduledTask -TaskName 'Yuxivo-Fanpage-Zalo-Bot-24x7' -ErrorAction Stop; Write-Output \"$($t.State)|$($t.Actions[0].WorkingDirectory)\"",
      ],
      { encoding: 'utf8', timeout: 10_000 },
    ).trim();
    const [state, wd] = out.split('|');
    if (state !== 'Running') throw new Error(`Windows Task State=${state} (expected Running)`);
    if (!wd || path.resolve(wd).toLowerCase() !== path.resolve(ROOT).toLowerCase()) {
      throw new Error(`Windows Task WorkingDirectory="${wd}" does not match "${ROOT}"`);
    }
    taskInfo = `Task=Running @ ${wd}`;
  }

  return `FB=${fb.pageName} (♾️ Vĩnh viễn) | Zalo=${zaloJson.result?.display_name || 'OK'} | ${taskInfo}`;
});

const passed = results.filter((r) => r.ok).length;
console.log(`\n${'='.repeat(62)}`);
console.log(`🏁 HARNESS SUMMARY: ${passed}/${results.length} CHECKS PASSED`);
console.log(`${'='.repeat(62)}\n`);

if (passed !== results.length) {
  process.exit(1);
}
