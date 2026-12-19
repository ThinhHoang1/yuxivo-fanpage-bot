import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { DailySlotFormat } from '../core/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const APP_ROOT = path.resolve(__dirname, '../..');
export const REPO_ROOT = APP_ROOT;

export function parseEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8');
  const out: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    } else {
      const commentIdx = val.indexOf(' #');
      if (commentIdx >= 0) val = val.slice(0, commentIdx).trim();
    }
    out[key] = val;
  }
  return out;
}

export function loadWorkspaceEnv(): void {
  const candidates = [
    path.join(REPO_ROOT, '.env'),
    path.join(REPO_ROOT, '.env.local'),
    path.join(APP_ROOT, '.env'),
    path.join(APP_ROOT, '.env.local'),
  ];
  for (const filePath of candidates) {
    const parsed = parseEnvFile(filePath);
    for (const [k, v] of Object.entries(parsed)) {
      if (process.env[k] === undefined || process.env[k] === '') {
        process.env[k] = v;
      }
    }
  }
}

export interface DailySlotConfig {
  hour: number;
  minute: number;
  format: DailySlotFormat;
  raw: string;
}

const VALID_SLOT_FORMATS = new Set<DailySlotFormat>([
  'manga',
  'vocab',
  'grammar',
  'quiz',
  'slang-trap',
  'hanzi-story',
  'vocab-reel',
  'vocab-meme-reel',
  'listening-reel',
  'story-reel',
  'motivation-reel',
  'native-reel',
  'reflex-reel',
  'viral-reel',
  'agent',
]);

export function parseDailySlots(raw: string): DailySlotConfig[] {
  const slots: DailySlotConfig[] = [];
  for (const token of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const match = /^(\d{1,2}):(\d{2})(?::([a-z-]+))?$/i.exec(token);
    if (!match) continue;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    const fmt = (match[3]?.toLowerCase() ?? 'agent') as DailySlotFormat;
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) continue;
    if (!VALID_SLOT_FORMATS.has(fmt)) continue;
    slots.push({
      hour,
      minute,
      format: fmt,
      raw: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${fmt}`,
    });
  }
  return slots;
}

const EnvSchema = z.object({
  GEMINI_API_KEY: z.string().default(''),
  GEMINI_TEXT_MODEL: z.string().default('gemini-3.8-flash'),
  GEMINI_IMAGE_MODEL: z.string().default('gemini-2.5-flash-image'),

  FB_GRAPH_API_VERSION: z.string().default('v22.0'),
  FB_APP_ID: z.string().default(''),
  FB_APP_SECRET: z.string().default(''),
  FB_PAGE_ID: z.string().default(''),
  FB_PAGE_ACCESS_TOKEN: z.string().default(''),

  TIKTOK_CLIENT_KEY: z.string().default(''),
  TIKTOK_CLIENT_SECRET: z.string().default(''),
  TIKTOK_REDIRECT_URI: z
    .string()
    .default('https://thinhhoang1.github.io/yuxivo-studio/callback.html'),
  TIKTOK_ACCESS_TOKEN: z.string().default(''),
  TIKTOK_REFRESH_TOKEN: z.string().default(''),
  TIKTOK_TOKEN_EXPIRES_AT: z.string().default(''),
  TIKTOK_OPEN_ID: z.string().default(''),
  TIKTOK_AUTO_CROSSPOST: z.string().default('false'),
  TIKTOK_POST_MODE: z.enum(['draft', 'direct']).default('draft'),
  TIKTOK_PRIVACY_LEVEL: z
    .enum([
      'SELF_ONLY',
      'PUBLIC_TO_EVERYONE',
      'MUTUAL_FOLLOW_FRIENDS',
      'FOLLOWER_OF_CREATOR',
    ])
    .default('SELF_ONLY'),

  ZALO_BOT_TOKEN: z.string().default(''),
  ZALO_BOT_API_BASE: z.string().default('https://bot-api.zaloplatforms.com'),
  ZALO_ADMIN_CHAT_IDS: z.string().default(''),
  FANPAGE_MEDIA_PUBLIC_BASE_URL: z.string().default(''),
  FANPAGE_PREVIEW_PORT: z.string().default('4321'),
  FANPAGE_APPROVAL_CHANNEL: z.enum(['auto', 'zalo', 'telegram', 'both']).default('auto'),

  FANPAGE_AGENT_BACKEND: z.enum(['antigravity', 'gemini']).default('antigravity'),
  ANTIGRAVITY_CLI_PATH: z.string().default('agy'),
  ANTIGRAVITY_MODE: z.enum(['auto', 'accept-edits', 'plan']).default('auto'),
  ANTIGRAVITY_MODEL: z.string().default(''),
  ANTIGRAVITY_EFFORT: z.string().default(''),
  ANTIGRAVITY_TIMEOUT_SECONDS: z.string().default('300'),

  TELEGRAM_BOT_TOKEN: z.string().default(''),
  TELEGRAM_ADMIN_CHAT_IDS: z.string().default(''),

  FANPAGE_BRAND_NAME: z.string().default('Yuxivo'),
  FANPAGE_BRAND_HANDLE: z.string().default('@YuxivoMandarin'),
  FANPAGE_CTA_URL: z.string().default(''),
  FANPAGE_SHOW_BRAND_STAMP: z.string().default('false'),
  FANPAGE_INCLUDE_APP_LINK: z.string().default('false'),
  FANPAGE_TIMEZONE: z.string().default('Asia/Ho_Chi_Minh'),
  FANPAGE_DAILY_SLOTS: z.string().default('08:00:manga,12:00:quiz,19:30:viral-reel'),
  FANPAGE_AUTO_PUBLISH_SCHEDULED: z.string().default('false'),
  FANPAGE_CHROME_PATH: z.string().default(''),
  FANPAGE_DATA_DIR: z.string().default(''),
});

export interface BotConfig {
  paths: {
    repoRoot: string;
    appRoot: string;
    contentDir: string;
    brandDir: string;
    mascotIconPath: string;
    mascotSvgPath: string;
    dataDir: string;
    outputDir: string;
    inboxDir: string;
    tmpDir: string;
    stateFile: string;
  };
  gemini: {
    apiKey: string;
    textModel: string;
    imageModel: string;
    isConfigured: boolean;
  };
  facebook: {
    apiVersion: string;
    appId: string;
    appSecret: string;
    pageId: string;
    pageAccessToken: string;
    isConfigured: boolean;
  };
  tiktok: {
    clientKey: string;
    clientSecret: string;
    redirectUri: string;
    accessToken: string;
    refreshToken: string;
    tokenExpiresAt: number;
    openId: string;
    autoCrosspost: boolean;
    postMode: 'draft' | 'direct';
    privacyLevel:
      | 'SELF_ONLY'
      | 'PUBLIC_TO_EVERYONE'
      | 'MUTUAL_FOLLOW_FRIENDS'
      | 'FOLLOWER_OF_CREATOR';
    hasAppCredentials: boolean;
    isConfigured: boolean;
  };
  zalo: {
    botToken: string;
    apiBase: string;
    adminChatIds: Set<string>;
    isConfigured: boolean;
  };
  telegram: {
    botToken: string;
    adminChatIds: Set<string>;
    isConfigured: boolean;
  };
  approval: {
    channel: 'auto' | 'zalo' | 'telegram' | 'both';
    mediaPublicBaseUrl: string;
    previewPort: number;
  };
  antigravity: {
    backend: 'antigravity' | 'gemini';
    cliPath: string;
    mode: 'auto' | 'accept-edits' | 'plan';
    model: string;
    effort: string;
    timeoutSeconds: number;
  };
  brand: {
    name: string;
    handle: string;
    ctaUrl: string;
    showBrandStamp: boolean;
    includeAppLink: boolean;
  };
  scheduler: {
    timezone: string;
    dailySlots: DailySlotConfig[];
    autoPublishScheduled: boolean;
  };
  chromePath: string;
}

export function loadConfig(overrides?: Partial<Record<string, string>>): BotConfig {
  loadWorkspaceEnv();
  const merged = { ...process.env, ...overrides };
  const parsed = EnvSchema.parse(merged);

  const dataDir = parsed.FANPAGE_DATA_DIR
    ? path.resolve(parsed.FANPAGE_DATA_DIR)
    : path.join(APP_ROOT, 'data');

  const adminChatIds = new Set(
    parsed.TELEGRAM_ADMIN_CHAT_IDS.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const zaloAdminChatIds = new Set(
    parsed.ZALO_ADMIN_CHAT_IDS.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const previewPort = Math.max(1024, Math.min(65535, Number(parsed.FANPAGE_PREVIEW_PORT) || 4321));

  const brandDir = path.join(APP_ROOT, 'assets', 'brand');

  return {
    paths: {
      repoRoot: APP_ROOT,
      appRoot: APP_ROOT,
      contentDir: path.join(APP_ROOT, 'content'),
      brandDir,
      mascotIconPath: path.join(brandDir, 'yuxivo-app-icon.png'),
      mascotSvgPath: path.join(brandDir, 'yuxivo-mark.svg'),
      dataDir,
      outputDir: path.join(dataDir, 'output'),
      inboxDir: path.join(dataDir, 'inbox'),
      tmpDir: path.join(dataDir, 'tmp'),
      stateFile: path.join(dataDir, 'state.json'),
    },
    gemini: {
      apiKey: parsed.GEMINI_API_KEY.trim(),
      textModel: parsed.GEMINI_TEXT_MODEL.trim() || 'gemini-3.8-flash',
      imageModel: parsed.GEMINI_IMAGE_MODEL.trim() || 'gemini-2.5-flash-image',
      isConfigured: parsed.GEMINI_API_KEY.trim().length > 10,
    },
    facebook: {
      apiVersion: parsed.FB_GRAPH_API_VERSION.trim() || 'v22.0',
      appId: parsed.FB_APP_ID.trim(),
      appSecret: parsed.FB_APP_SECRET.trim(),
      pageId: parsed.FB_PAGE_ID.trim(),
      pageAccessToken: parsed.FB_PAGE_ACCESS_TOKEN.trim(),
      isConfigured:
        parsed.FB_PAGE_ID.trim().length > 0 &&
        parsed.FB_PAGE_ACCESS_TOKEN.trim().length > 20,
    },
    tiktok: {
      clientKey: parsed.TIKTOK_CLIENT_KEY.trim(),
      clientSecret: parsed.TIKTOK_CLIENT_SECRET.trim(),
      redirectUri:
        parsed.TIKTOK_REDIRECT_URI.trim() ||
        'https://thinhhoang1.github.io/yuxivo-studio/callback.html',
      accessToken: parsed.TIKTOK_ACCESS_TOKEN.trim(),
      refreshToken: parsed.TIKTOK_REFRESH_TOKEN.trim(),
      tokenExpiresAt: Number(parsed.TIKTOK_TOKEN_EXPIRES_AT) || 0,
      openId: parsed.TIKTOK_OPEN_ID.trim(),
      autoCrosspost: parsed.TIKTOK_AUTO_CROSSPOST.toLowerCase() === 'true',
      postMode: parsed.TIKTOK_POST_MODE,
      privacyLevel: parsed.TIKTOK_PRIVACY_LEVEL,
      hasAppCredentials:
        parsed.TIKTOK_CLIENT_KEY.trim().length > 5 &&
        parsed.TIKTOK_CLIENT_SECRET.trim().length > 5,
      isConfigured:
        parsed.TIKTOK_CLIENT_KEY.trim().length > 5 &&
        parsed.TIKTOK_CLIENT_SECRET.trim().length > 5 &&
        (parsed.TIKTOK_ACCESS_TOKEN.trim().length > 10 ||
          parsed.TIKTOK_REFRESH_TOKEN.trim().length > 10),
    },
    zalo: {
      botToken: parsed.ZALO_BOT_TOKEN.trim(),
      apiBase: parsed.ZALO_BOT_API_BASE.trim().replace(/\/+$/, '') || 'https://bot-api.zaloplatforms.com',
      adminChatIds: zaloAdminChatIds,
      isConfigured: parsed.ZALO_BOT_TOKEN.trim().length > 12,
    },
    telegram: {
      botToken: parsed.TELEGRAM_BOT_TOKEN.trim(),
      adminChatIds,
      isConfigured: parsed.TELEGRAM_BOT_TOKEN.trim().length > 15,
    },
    approval: {
      channel: parsed.FANPAGE_APPROVAL_CHANNEL,
      mediaPublicBaseUrl: parsed.FANPAGE_MEDIA_PUBLIC_BASE_URL.trim().replace(/\/+$/, ''),
      previewPort,
    },
    antigravity: {
      backend: parsed.FANPAGE_AGENT_BACKEND,
      cliPath: parsed.ANTIGRAVITY_CLI_PATH.trim() || 'agy',
      mode: parsed.ANTIGRAVITY_MODE,
      model: parsed.ANTIGRAVITY_MODEL.trim(),
      effort: parsed.ANTIGRAVITY_EFFORT.trim(),
      timeoutSeconds: Math.max(30, Math.min(900, Number(parsed.ANTIGRAVITY_TIMEOUT_SECONDS) || 300)),
    },
    brand: {
      name: parsed.FANPAGE_BRAND_NAME.trim() || 'Yuxivo',
      handle: parsed.FANPAGE_BRAND_HANDLE.trim() || '@YuxivoMandarin',
      ctaUrl: parsed.FANPAGE_CTA_URL.trim(),
      showBrandStamp: parsed.FANPAGE_SHOW_BRAND_STAMP.toLowerCase() === 'true',
      includeAppLink: parsed.FANPAGE_INCLUDE_APP_LINK.toLowerCase() === 'true',
    },
    scheduler: {
      timezone: parsed.FANPAGE_TIMEZONE.trim() || 'Asia/Ho_Chi_Minh',
      dailySlots: parseDailySlots(parsed.FANPAGE_DAILY_SLOTS),
      autoPublishScheduled:
        parsed.FANPAGE_AUTO_PUBLISH_SCHEDULED.toLowerCase() === 'true',
    },
    chromePath: parsed.FANPAGE_CHROME_PATH.trim(),
  };
}

export function ensureRuntimeDirs(config: BotConfig): void {
  for (const dir of [
    config.paths.dataDir,
    config.paths.outputDir,
    config.paths.inboxDir,
    config.paths.tmpDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
