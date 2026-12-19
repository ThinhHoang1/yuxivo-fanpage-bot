import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { BotConfig } from '../config/env.js';

export interface AgyCliJsonResponse {
  conversation_id?: string;
  status?: string;
  response?: string;
  duration_seconds?: number;
  error?: string;
}

export interface AntigravityJsonPromptParams {
  config: BotConfig;
  prompt: string;
  systemInstruction?: string;
  mediaFiles?: string[];
  model?: string;
  timeoutSec?: number;
}

export type AgyRunnerFn = (
  cliPath: string,
  args: string[],
  stdinText: string,
  cwd: string,
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

const DEFAULT_AGY_MODELS = [
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-high',
  'claude-sonnet-5-5-medium',
  'claude-sonnet-5-5-low',
] as const;

export type AgyQuotaPool = 'gemini' | 'claude';

const agyPoolCooldownUntilMs = new Map<AgyQuotaPool, number>();

export function getAgyQuotaPool(model: string): AgyQuotaPool {
  return /^claude/i.test((model || '').trim()) ? 'claude' : 'gemini';
}

export function isAgyQuotaExhaustedError(message: string): boolean {
  return /Individual quota reached|RESOURCE_EXHAUSTED|quota.*exceeded/i.test(message || '');
}

export function isAgyPoolInCooldown(pool: AgyQuotaPool, now = Date.now()): boolean {
  return (agyPoolCooldownUntilMs.get(pool) ?? 0) > now;
}

export function markAgyPoolQuotaExhausted(
  pool: AgyQuotaPool,
  cooldownMs = 30 * 60 * 1000,
  now = Date.now(),
): void {
  agyPoolCooldownUntilMs.set(pool, now + cooldownMs);
}

export function clearAgyQuotaCooldown(): void {
  agyPoolCooldownUntilMs.clear();
}

/**
 * Returns true when Antigravity CLI (`agy`) should be used directly as the primary LLM/Vision engine
 * (uses the user's logged-in Antigravity account with ZERO Gemini API key free-tier 20 RPD limits!).
 */
export function isAntigravityDirectEnabled(config: BotConfig): boolean {
  if (config.antigravity.backend !== 'antigravity') return false;
  if (process.env.FANPAGE_DISABLE_AGY_DIRECT === 'true') return false;
  // Avoid spawning real Antigravity CLI during unit tests unless explicitly opted in
  if (process.env.VITEST && process.env.FANPAGE_ENABLE_AGY_IN_TESTS !== 'true') return false;
  return true;
}

export function parseAntigravityCliJson(stdout: string): AgyCliJsonResponse {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error('Antigravity CLI trả về output rỗng.');
  }
  try {
    return JSON.parse(trimmed) as AgyCliJsonResponse;
  } catch {
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
        try {
          return JSON.parse(lines[i]) as AgyCliJsonResponse;
        } catch {
          // continue scanning
        }
      }
    }
    throw new Error(`Không parse được JSON từ Antigravity CLI: ${trimmed.slice(0, 240)}`);
  }
}

export function buildAntigravityDirectPrompt(params: {
  prompt: string;
  systemInstruction?: string;
  mediaFiles?: string[];
}): string {
  const existingFiles = (params.mediaFiles ?? [])
    .map((f) => path.resolve(f))
    .filter((f) => fs.existsSync(f));

  const sections: string[] = [];

  if (params.systemInstruction?.trim()) {
    sections.push(`[SYSTEM ROLE]\n${params.systemInstruction.trim()}`);
  }

  if (existingFiles.length > 0) {
    sections.push(
      [
        '[MULTIMODAL INPUT FILES — MANDATORY FIRST STEP]',
        `Before producing your JSON answer, call the read_file tool IN PARALLEL on ALL ${existingFiles.length} local file(s) below in exact order:`,
        ...existingFiles.map((f, idx) => `${idx + 1}. ${f}`),
        'Inspect EVERY file thoroughly (all text/Chinese subtitles, timestamps, visuals, or speech). Do NOT run shell commands and do NOT edit any files.',
      ].join('\n'),
    );
  } else {
    sections.push(
      '[DIRECT JSON MODE]\nDo NOT run shell commands, do NOT edit files, and do NOT invoke subagents. Answer directly from the prompt below.',
    );
  }

  sections.push(params.prompt.trim());
  sections.push(
    '[STRICT OUTPUT FORMAT]\nReturn ONLY one valid raw JSON object (no markdown ```json fences, no leading/trailing commentary).',
  );

  return sections.join('\n\n');
}

function defaultSpawnAgy(
  cliPath: string,
  args: string[],
  stdinText: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cliPath, args, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      reject(new Error(`Antigravity CLI timeout sau ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0 && !stdout.trim()) {
        reject(new Error(`Antigravity CLI thoát mã ${code}: ${stderr.slice(0, 260)}`));
        return;
      }
      resolve({ stdout, stderr });
    });

    child.stdin.write(stdinText, 'utf8');
    child.stdin.end();
  });
}

/**
 * Executes a structured JSON prompt (text-only OR multimodal via `read_file` on local images/video/audio)
 * directly through the user's logged-in Antigravity CLI (`agy`) via stdin — zero GEMINI_API_KEY needed!
 */
export async function runAntigravityJsonPrompt(
  params: AntigravityJsonPromptParams,
  runner: AgyRunnerFn = defaultSpawnAgy,
): Promise<string> {
  const timeoutSec = Math.max(30, Math.min(300, params.timeoutSec ?? 120));
  const fullPrompt = buildAntigravityDirectPrompt({
    prompt: params.prompt,
    systemInstruction: params.systemInstruction,
    mediaFiles: params.mediaFiles,
  });

  const candidateModels = [
    ...new Set([
      ...(params.model?.trim() ? [params.model.trim()] : []),
      ...(params.config.antigravity.model?.trim() ? [params.config.antigravity.model.trim()] : []),
      ...DEFAULT_AGY_MODELS,
    ]),
  ];

  const availableModels = candidateModels.filter(
    (m) => !isAgyPoolInCooldown(getAgyQuotaPool(m)),
  );
  if (availableModels.length === 0) {
    throw new Error('Tất cả pool model Antigravity CLI đang tạm nghỉ do hết quota 429 — chuyển nhanh sang fallback.');
  }

  let lastErr: unknown = null;
  for (const model of availableModels) {
    const pool = getAgyQuotaPool(model);
    if (isAgyPoolInCooldown(pool)) continue;

    const args = [
      '--disable-slash-commands',
      '--model',
      model,
      '--output-format',
      'json',
      '--print-timeout',
      `${timeoutSec}s`,
    ];
    try {
      const { stdout } = await runner(
        params.config.antigravity.cliPath || 'agy',
        args,
        fullPrompt,
        params.config.paths.repoRoot,
        (timeoutSec + 8) * 1000,
      );
      const parsed = parseAntigravityCliJson(stdout);
      if (parsed.status && parsed.status.toUpperCase() !== 'SUCCESS') {
        throw new Error(parsed.error || `Antigravity CLI status=${parsed.status}`);
      }
      const reply = (parsed.response || '').trim();
      if (!reply) {
        throw new Error('Antigravity CLI trả về response rỗng.');
      }
      return reply;
    } catch (err) {
      lastErr = err;
      const errMsg = (err as Error).message || '';
      console.warn(
        `[AntigravityLLM] Model ${model} lỗi: ${errMsg.slice(0, 160)}`,
      );
      if (isAgyQuotaExhaustedError(errMsg)) {
        // Pool-level quota exhausted (e.g. Gemini 0% while Claude still has 100%):
        // cool down ONLY this pool for 30 min and seamlessly fail over to the other pool!
        markAgyPoolQuotaExhausted(pool, 30 * 60 * 1000);
        continue;
      }
      if (/timeout|timed out/i.test(errMsg)) {
        // If a pool is hanging/stalling, briefly cool down that pool for 3 min and jump straight to the other pool
        markAgyPoolQuotaExhausted(pool, 3 * 60 * 1000);
        continue;
      }
    }
  }

  throw lastErr ?? new Error('Antigravity CLI không phản hồi được JSON.');
}

/**
 * Generates a cohesive 3:4 vertical 3-panel stacked comic strip artwork strictly matching
 * `assets/comic-style-ref.jpg` by delegating directly to Antigravity CLI's built-in `image-generator`
 * subagent (ZERO Pollinations, ZERO 3D furry slop, ZERO app-icon fallback!).
 */
export async function generateThreePanelComicArtViaAntigravity(
  params: {
    config: BotConfig;
    styleRefPath: string;
    panel1SceneEn: string;
    panel2SceneEn: string;
    panel3SceneEn: string;
    outPath: string;
    timeoutSec?: number;
  },
  runner: AgyRunnerFn = defaultSpawnAgy,
): Promise<string> {
  const timeoutSec = Math.max(90, Math.min(300, params.timeoutSec ?? 210));
  const resolvedRef = path.resolve(params.styleRefPath);
  const refNote = fs.existsSync(resolvedRef)
    ? `FIRST call read_file on "${resolvedRef}" to inspect the EXACT visual art style, pastel mint-sage background (#DCECE2), chunky uniform dark-brown ink outlines (#36241B), flat 2D cel coloring, simple cute round chibi animal proportions, and 3-panel stacked vertical layout.`
    : 'Match a flat 2D pastel Vietnamese Facebook 3-panel vertical web-comic style with soft mint-sage background (#DCECE2), chunky uniform dark-brown outlines (#36241B), and simple cute chibi animal characters.';

  const prompt = `[TASK: GENERATE 3-PANEL COMIC STRIP ARTWORK STRICTLY MATCHING STYLE REFERENCE]
${refNote}

NEXT, invoke the "image-generator" subagent ONCE to create ONE single 3:4 vertical comic strip image (aspect ratio 3:4) divided into EXACTLY THREE EQUAL HORIZONTAL STACKED PANELS (Panel 1 top, Panel 2 middle, Panel 3 bottom) separated by crisp white horizontal gutters and thick dark-brown (#36241B) panel borders.

MANDATORY ART STYLE RULES (100% LOCKED TO REFERENCE IMAGE):
- Flat 2D cute pastel vector-cartoon illustration (identical aesthetic to the reference comic: clean soft pastel mint-sage green #DCECE2 backdrop with subtle flat pale clouds, thick uniform dark-brown #36241B ink outlines, pure flat cel colors, ZERO 3D rendering, ZERO realistic fur, ZERO heavy anime lighting/gradients).
- Characters:
  * Chubby Cute Chibi Giant Panda (simple round snowy-white body/head, small round black ears, cute oval dark eye patches with expressive big round cartoon eyes, rosy cheeks — NO hoodie, NO clothes, NO corporate logo!).
  * Cheeky Cute Chibi White Duck (simple round snowy-white body/head, tiny golden-yellow beak, expressive big round cartoon eyes, tiny orange webbed feet, occasional smug half-closed eyes — NO clothes!).
- Leave generous clean empty sky/background space in the TOP-LEFT or TOP-RIGHT corner of each panel so Vietnamese speech bubbles can be overlaid cleanly afterward.
- STRICT NEGATIVE RULE: ABSOLUTELY ZERO text, ZERO speech bubbles, ZERO letters, ZERO Chinese characters, ZERO Vietnamese words, ZERO watermarks, ZERO logos anywhere inside the generated artwork!

EXACT 3-PANEL STORY SCENES:
- PANEL 1 (Top): ${params.panel1SceneEn}
- PANEL 2 (Middle): ${params.panel2SceneEn}
- PANEL 3 (Bottom): ${params.panel3SceneEn}

AFTER image-generator replies with the saved image path, return ONLY one raw JSON object (no markdown fences):
{"imagePath": "<exact absolute path returned by image-generator>"}`;

  const args = [
    '--disable-slash-commands',
    '--model',
    params.config.antigravity.model || DEFAULT_AGY_MODELS[0],
    '--output-format',
    'json',
    '--print-timeout',
    `${timeoutSec}s`,
  ];

  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { stdout } = await runner(
        params.config.antigravity.cliPath || 'agy',
        args,
        prompt,
        params.config.paths.repoRoot,
        (timeoutSec + 25) * 1000,
      );

      const parsed = parseAntigravityCliJson(stdout);
      if (parsed.status && parsed.status.toUpperCase() !== 'SUCCESS') {
        throw new Error(parsed.error || `Antigravity image-generator lỗi (${parsed.status})`);
      }
      let reply = (parsed.response || '').trim();
      const convId = parsed.conversation_id;

      const extractPath = (text: string): string => {
        try {
          const clean = text.replace(/^```(?:json)?\s*|\s*```$/gi, '').trim();
          const start = clean.indexOf('{');
          const end = clean.lastIndexOf('}');
          if (start >= 0 && end > start) {
            const obj = JSON.parse(clean.slice(start, end + 1)) as { imagePath?: string };
            if (obj.imagePath && obj.imagePath.trim()) return obj.imagePath.trim();
          }
        } catch {
          // fall through
        }
        const m = /([A-Za-z]:[\\/][^\r\n"'`<>|*?]+?\.(?:png|jpe?g|webp))/i.exec(text);
        return m ? m[1].trim() : '';
      };

      let rawImgPath = extractPath(reply).replace(/^file:\/\/\//i, '');

      // Because `image-generator` runs as an async subagent inside `agy`, if turn 1 returned
      // while waiting for the subagent, resume the SAME conversation_id after a short pause to collect the saved path!
      if ((!rawImgPath || !fs.existsSync(rawImgPath)) && convId && !/503|UNAVAILABLE|capacity/i.test(reply)) {
        for (let poll = 1; poll <= 3; poll++) {
          await new Promise((r) => setTimeout(r, 14_000));
          const followArgs = [
            '--disable-slash-commands',
            '--conversation',
            convId,
            '--model',
            params.config.antigravity.model || DEFAULT_AGY_MODELS[0],
            '--output-format',
            'json',
            '--print-timeout',
            '60s',
          ];
          const follow = await runner(
            params.config.antigravity.cliPath || 'agy',
            followArgs,
            'Has the image-generator subagent finished saving the 3-panel comic image? Return ONLY raw JSON: {"imagePath": "<exact saved file path>"}',
            params.config.paths.repoRoot,
            75_000,
          );
          const followParsed = parseAntigravityCliJson(follow.stdout);
          reply = (followParsed.response || '').trim();
          rawImgPath = extractPath(reply).replace(/^file:\/\/\//i, '');
          if (rawImgPath && fs.existsSync(rawImgPath) && fs.statSync(rawImgPath).size >= 20_000) {
            break;
          }
          if (/503|UNAVAILABLE|capacity/i.test(reply)) {
            throw new Error(`image-generator 503 UNAVAILABLE: ${reply.slice(0, 140)}`);
          }
        }
      }

      if (!rawImgPath || !fs.existsSync(rawImgPath) || fs.statSync(rawImgPath).size < 20_000) {
        throw new Error(
          `Antigravity image-generator không trả về file ảnh truyện tranh hợp lệ (${reply.slice(0, 180)}).`,
        );
      }

      fs.mkdirSync(path.dirname(params.outPath), { recursive: true });
      fs.copyFileSync(rawImgPath, params.outPath);
      return params.outPath;
    } catch (err) {
      lastErr = err;
      const msg = (err as Error).message || '';
      if (/503|UNAVAILABLE|capacity/i.test(msg) && attempt < 2) {
        console.warn(`[AntigravityComic] image-generator quá tải 503 lần ${attempt}, thử lại sau 8s...`);
        await new Promise((r) => setTimeout(r, 8000));
        continue;
      }
      throw err;
    }
  }
  throw lastErr ?? new Error('Không tạo được ảnh truyện tranh 3 khung.');
}
