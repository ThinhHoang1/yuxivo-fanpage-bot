import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BotConfig } from '../config/env.js';
import { upsertEnvKeys } from '../facebook/token-helper.js';

export type TikTokPrivacyLevel =
  | 'SELF_ONLY'
  | 'PUBLIC_TO_EVERYONE'
  | 'MUTUAL_FOLLOW_FRIENDS'
  | 'FOLLOWER_OF_CREATOR';

export type TikTokPostMode = 'draft' | 'direct';

export interface TikTokTokenResponse {
  accessToken: string;
  refreshToken: string;
  expiresInSec: number;
  expiresAtMs: number;
  openId: string;
  scope: string;
}

export interface TikTokUserProfile {
  openId: string;
  displayName: string;
  avatarUrl: string;
  username?: string;
}

export interface TikTokCreatorInfo {
  creatorNickname: string;
  creatorUsername: string;
  creatorAvatarUrl: string;
  privacyLevelOptions: TikTokPrivacyLevel[];
  commentDisabled: boolean;
  duetDisabled: boolean;
  stitchDisabled: boolean;
  maxVideoPostDurationSec: number;
}

export interface TikTokUploadResult {
  publishId: string;
  mode: TikTokPostMode;
  status: string;
  privacyLevel?: TikTokPrivacyLevel;
  failReason?: string;
}

export interface TikTokAccountRecord {
  openId: string;
  displayName: string;
  username?: string;
  avatarUrl?: string;
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
  enabled: boolean;
  postMode?: TikTokPostMode;
  privacyLevel?: TikTokPrivacyLevel;
  addedAt: string;
  updatedAt: string;
}

export interface PublicTikTokAccount {
  openId: string;
  displayName: string;
  username?: string;
  avatarUrl?: string;
  enabled: boolean;
  postMode?: TikTokPostMode;
  privacyLevel?: TikTokPrivacyLevel;
  addedAt: string;
  updatedAt: string;
}

export interface MultiChannelUploadItemResult {
  openId: string;
  displayName: string;
  username?: string;
  ok: boolean;
  result?: TikTokUploadResult;
  error?: string;
}

const TIKTOK_AUTH_BASE = 'https://www.tiktok.com/v2/auth/authorize/';
const TIKTOK_API_BASE = 'https://open.tiktokapis.com/v2';
const DEFAULT_SCOPES = 'user.info.basic,video.upload,video.publish';
const SINGLE_CHUNK_MAX_BYTES = 64 * 1024 * 1024;
const MULTI_CHUNK_BYTES = 10 * 1024 * 1024;

export function computeTikTokChunkPlan(videoSizeBytes: number): {
  chunkSize: number;
  totalChunkCount: number;
} {
  if (!Number.isFinite(videoSizeBytes) || videoSizeBytes <= 0) {
    throw new Error('File video MP4 rỗng hoặc không hợp lệ để tải lên TikTok.');
  }
  if (videoSizeBytes <= SINGLE_CHUNK_MAX_BYTES) {
    return { chunkSize: videoSizeBytes, totalChunkCount: 1 };
  }
  const chunkSize = MULTI_CHUNK_BYTES;
  const totalChunkCount = Math.max(1, Math.floor(videoSizeBytes / chunkSize));
  return { chunkSize, totalChunkCount };
}

export function buildTikTokCaption(caption: string, maxLen = 2200): string {
  const cleaned = caption.replace(/\r\n/g, '\n').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trim()}…`;
}

/**
 * Official TikTok v2 OAuth 2.0 + Content Posting API Client:
 *   - Supports both Inbox/Draft uploads (`video.upload`) and Direct Post (`video.publish`)
 *   - Chunked binary `FILE_UPLOAD` directly from local MP4 files (no public URL required)
 *   - Automatic 24/7 refresh-token rotation persisted safely to `.env`
 */
export class TikTokClient {
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly config: BotConfig,
    fetchImpl?: typeof fetch,
  ) {
    this.fetchImpl = fetchImpl ?? fetch;
  }

  get hasAppCredentials(): boolean {
    return this.config.tiktok.hasAppCredentials;
  }

  get isConfigured(): boolean {
    if (this.config.tiktok.isConfigured) return true;
    return this.config.tiktok.hasAppCredentials && this.loadAccountRecords().some((a) => a.enabled);
  }

  private accountsFilePath(): string {
    return path.join(this.config.paths.dataDir, 'tiktok-accounts.json');
  }

  private loadAccountRecords(): TikTokAccountRecord[] {
    const file = this.accountsFilePath();
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
        if (Array.isArray(parsed)) {
          return parsed.filter(
            (a): a is TikTokAccountRecord =>
              Boolean(a && typeof a === 'object' && typeof (a as TikTokAccountRecord).openId === 'string'),
          );
        }
      } catch {
        return [];
      }
      return [];
    }

    // Legacy bootstrap: only seed from .env when data/tiktok-accounts.json has not been created yet
    if (this.config.tiktok.accessToken.length > 10 && this.config.tiktok.openId) {
      const nowIso = new Date().toISOString();
      return [
        {
          openId: this.config.tiktok.openId,
          displayName: 'TikTok Primary Channel',
          accessToken: this.config.tiktok.accessToken,
          refreshToken: this.config.tiktok.refreshToken,
          expiresAtMs: this.config.tiktok.tokenExpiresAt || 0,
          enabled: true,
          addedAt: nowIso,
          updatedAt: nowIso,
        },
      ];
    }
    return [];
  }

  private saveAccountRecords(records: TikTokAccountRecord[]): void {
    const file = this.accountsFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(records, null, 2), 'utf8');
  }

  listAccounts(): PublicTikTokAccount[] {
    return this.loadAccountRecords().map((a) => ({
      openId: a.openId,
      displayName: a.displayName,
      username: a.username,
      avatarUrl: a.avatarUrl,
      enabled: a.enabled,
      postMode: a.postMode,
      privacyLevel: a.privacyLevel,
      addedAt: a.addedAt,
      updatedAt: a.updatedAt,
    }));
  }

  upsertAccountProfile(
    openId: string,
    profile: Partial<Pick<TikTokAccountRecord, 'displayName' | 'username' | 'avatarUrl'>>,
  ): PublicTikTokAccount | null {
    if (!openId) return null;
    const records = this.loadAccountRecords();
    const found = records.find((a) => a.openId === openId);
    if (!found) return null;
    if (profile.displayName) found.displayName = profile.displayName;
    if (profile.username !== undefined) found.username = profile.username;
    if (profile.avatarUrl !== undefined) found.avatarUrl = profile.avatarUrl;
    found.updatedAt = new Date().toISOString();
    this.saveAccountRecords(records);
    return this.listAccounts().find((a) => a.openId === openId) ?? null;
  }

  toggleAccount(openId: string, enabled: boolean): PublicTikTokAccount | null {
    const records = this.loadAccountRecords();
    const found = records.find((a) => a.openId === openId);
    if (!found) return null;
    found.enabled = enabled;
    found.updatedAt = new Date().toISOString();
    this.saveAccountRecords(records);
    return this.listAccounts().find((a) => a.openId === openId) ?? null;
  }

  removeAccount(openId: string): boolean {
    const records = this.loadAccountRecords();
    const next = records.filter((a) => a.openId !== openId);
    if (next.length === records.length) return false;
    this.saveAccountRecords(next);
    return true;
  }

  private upsertAccountTokens(tokens: TikTokTokenResponse): void {
    const openId = tokens.openId || this.config.tiktok.openId || `tt_${Date.now()}`;
    const records = this.loadAccountRecords();
    const nowIso = new Date().toISOString();
    const existing = records.find((a) => a.openId === openId);
    if (existing) {
      existing.accessToken = tokens.accessToken;
      if (tokens.refreshToken) existing.refreshToken = tokens.refreshToken;
      existing.expiresAtMs = tokens.expiresAtMs;
      existing.updatedAt = nowIso;
    } else {
      records.push({
        openId,
        displayName: `TikTok Channel ${records.length + 1}`,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAtMs: tokens.expiresAtMs,
        enabled: tokens.openId === this.config.tiktok.openId,
        addedAt: nowIso,
        updatedAt: nowIso,
      });
    }
    this.saveAccountRecords(records);
  }

  buildAuthorizeUrl(options?: { state?: string; scopes?: string }): {
    url: string;
    state: string;
  } {
    if (!this.config.tiktok.clientKey) {
      throw new Error('Chưa cấu hình TIKTOK_CLIENT_KEY trong .env.');
    }
    const state = options?.state || crypto.randomBytes(16).toString('hex');
    const url = new URL(TIKTOK_AUTH_BASE);
    url.searchParams.set('client_key', this.config.tiktok.clientKey);
    url.searchParams.set('scope', options?.scopes || DEFAULT_SCOPES);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', this.config.tiktok.redirectUri);
    url.searchParams.set('state', state);
    return { url: url.toString(), state };
  }

  private persistTokens(tokens: TikTokTokenResponse): void {
    this.config.tiktok.accessToken = tokens.accessToken;
    if (tokens.refreshToken) {
      this.config.tiktok.refreshToken = tokens.refreshToken;
    }
    this.config.tiktok.tokenExpiresAt = tokens.expiresAtMs;
    if (tokens.openId) {
      this.config.tiktok.openId = tokens.openId;
    }
    this.config.tiktok.isConfigured =
      this.config.tiktok.hasAppCredentials && this.config.tiktok.accessToken.length > 10;

    const envPath = path.join(this.config.paths.repoRoot, '.env');
    if (fs.existsSync(envPath)) {
      upsertEnvKeys(envPath, {
        TIKTOK_ACCESS_TOKEN: tokens.accessToken,
        ...(tokens.refreshToken ? { TIKTOK_REFRESH_TOKEN: tokens.refreshToken } : {}),
        TIKTOK_TOKEN_EXPIRES_AT: String(tokens.expiresAtMs),
        ...(tokens.openId ? { TIKTOK_OPEN_ID: tokens.openId } : {}),
      });
    }
  }

  async exchangeCodeForTokens(code: string, expectedOpenId?: string): Promise<TikTokTokenResponse> {
    if (!this.config.tiktok.hasAppCredentials) {
      throw new Error('Thiếu TIKTOK_CLIENT_KEY hoặc TIKTOK_CLIENT_SECRET trong .env.');
    }
    const body = new URLSearchParams({
      client_key: this.config.tiktok.clientKey,
      client_secret: this.config.tiktok.clientSecret,
      code: code.trim(),
      grant_type: 'authorization_code',
      redirect_uri: this.config.tiktok.redirectUri,
    });

    const res = await this.fetchImpl(`${TIKTOK_API_BASE}/oauth/token/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const raw = (await res.json()) as Record<string, unknown>;
    if (!res.ok || raw.error || !raw.access_token) {
      const desc = String(raw.error_description || raw.error || res.statusText);
      throw new Error(`TikTok OAuth đổi token thất bại: ${desc}`);
    }

    const expiresInSec = Number(raw.expires_in) || 86_400;
    const tokens: TikTokTokenResponse = {
      accessToken: String(raw.access_token),
      refreshToken: String(raw.refresh_token || ''),
      expiresInSec,
      expiresAtMs: Date.now() + expiresInSec * 1000,
      openId: String(raw.open_id || ''),
      scope: String(raw.scope || ''),
    };
    if (expectedOpenId && tokens.openId !== expectedOpenId) {
      throw new Error('TikTok account does not match selected channel');
    }
    if (!this.config.tiktok.openId || tokens.openId === this.config.tiktok.openId) {
      this.persistTokens(tokens);
    }
    this.upsertAccountTokens(tokens);
    return tokens;
  }

  async refreshTokenForAccount(openId: string): Promise<TikTokTokenResponse> {
    const records = this.loadAccountRecords();
    const acc = records.find((a) => a.openId === openId);
    const refreshToken = acc?.refreshToken || (openId === this.config.tiktok.openId ? this.config.tiktok.refreshToken : '');
    if (!this.config.tiktok.hasAppCredentials || !refreshToken) {
      throw new Error(`Thiếu refresh token cho kênh TikTok ${openId}.`);
    }
    const body = new URLSearchParams({
      client_key: this.config.tiktok.clientKey,
      client_secret: this.config.tiktok.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });

    const res = await this.fetchImpl(`${TIKTOK_API_BASE}/oauth/token/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const raw = (await res.json()) as Record<string, unknown>;
    if (!res.ok || raw.error || !raw.access_token) {
      const desc = String(raw.error_description || raw.error || res.statusText);
      throw new Error(`TikTok refresh token (${openId}) thất bại: ${desc}`);
    }

    const expiresInSec = Number(raw.expires_in) || 86_400;
    const tokens: TikTokTokenResponse = {
      accessToken: String(raw.access_token),
      refreshToken: String(raw.refresh_token || refreshToken),
      expiresInSec,
      expiresAtMs: Date.now() + expiresInSec * 1000,
      openId: String(raw.open_id || openId),
      scope: String(raw.scope || ''),
    };
    this.upsertAccountTokens(tokens);
    if (tokens.openId === this.config.tiktok.openId) {
      this.persistTokens(tokens);
    }
    return tokens;
  }

  async ensureValidAccessTokenForOpenId(openId?: string): Promise<string> {
    if (!openId) return this.ensureValidAccessToken();
    const records = this.loadAccountRecords();
    const acc = records.find((a) => a.openId === openId);
    if (!acc) {
      if (openId === this.config.tiktok.openId && this.config.tiktok.accessToken) {
        return this.ensureValidAccessToken();
      }
      throw new Error(`Không tìm thấy kênh TikTok đã kết nối với openId="${openId}".`);
    }
    const now = Date.now();
    const needsRefresh = !acc.accessToken || (acc.expiresAtMs > 0 && acc.expiresAtMs - now < 5 * 60_000);
    if (needsRefresh && acc.refreshToken) {
      const refreshed = await this.refreshTokenForAccount(acc.openId);
      return refreshed.accessToken;
    }
    return acc.accessToken;
  }

  async refreshAccessToken(): Promise<TikTokTokenResponse> {
    if (!this.config.tiktok.hasAppCredentials || !this.config.tiktok.refreshToken) {
      throw new Error('Thiếu TIKTOK_REFRESH_TOKEN để làm mới phiên TikTok.');
    }
    const body = new URLSearchParams({
      client_key: this.config.tiktok.clientKey,
      client_secret: this.config.tiktok.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: this.config.tiktok.refreshToken,
    });

    const res = await this.fetchImpl(`${TIKTOK_API_BASE}/oauth/token/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const raw = (await res.json()) as Record<string, unknown>;
    if (!res.ok || raw.error || !raw.access_token) {
      const desc = String(raw.error_description || raw.error || res.statusText);
      throw new Error(`TikTok refresh token thất bại: ${desc}`);
    }

    const expiresInSec = Number(raw.expires_in) || 86_400;
    const tokens: TikTokTokenResponse = {
      accessToken: String(raw.access_token),
      refreshToken: String(raw.refresh_token || this.config.tiktok.refreshToken),
      expiresInSec,
      expiresAtMs: Date.now() + expiresInSec * 1000,
      openId: String(raw.open_id || this.config.tiktok.openId),
      scope: String(raw.scope || ''),
    };
    this.persistTokens(tokens);
    this.upsertAccountTokens(tokens);
    return tokens;
  }

  async ensureValidAccessToken(): Promise<string> {
    const now = Date.now();
    const needsRefresh =
      !this.config.tiktok.accessToken ||
      (this.config.tiktok.tokenExpiresAt > 0 &&
        this.config.tiktok.tokenExpiresAt - now < 5 * 60_000);

    if (needsRefresh && this.config.tiktok.refreshToken) {
      const refreshed = await this.refreshAccessToken();
      return refreshed.accessToken;
    }
    if (!this.config.tiktok.accessToken) {
      throw new Error('Chưa kết nối tài khoản TikTok. Hãy chạy `tiktok-studio` hoặc `tiktok-auth` trước.');
    }
    return this.config.tiktok.accessToken;
  }

  async getUserProfile(openId?: string): Promise<TikTokUserProfile> {
    const token = await this.ensureValidAccessTokenForOpenId(openId);
    const res = await this.fetchImpl(
      `${TIKTOK_API_BASE}/user/info/?fields=open_id,display_name,avatar_url`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    const json = (await res.json()) as {
      data?: { user?: { open_id?: string; display_name?: string; avatar_url?: string } };
      error?: { code?: string; message?: string };
    };
    if (!res.ok || (json.error?.code && json.error.code !== 'ok')) {
      throw new Error(
        `TikTok user/info lỗi: ${json.error?.message || json.error?.code || res.statusText}`,
      );
    }
    const u = json.data?.user;
    const resolvedOpenId = u?.open_id || openId || this.config.tiktok.openId;
    const profile: TikTokUserProfile = {
      openId: resolvedOpenId,
      displayName: u?.display_name || 'TikTok Creator',
      avatarUrl: u?.avatar_url || '',
    };
    if (resolvedOpenId) {
      this.upsertAccountProfile(resolvedOpenId, {
        displayName: profile.displayName,
        avatarUrl: profile.avatarUrl,
      });
    }
    return profile;
  }

  async queryCreatorInfo(openId?: string): Promise<TikTokCreatorInfo> {
    const token = await this.ensureValidAccessTokenForOpenId(openId);
    const res = await this.fetchImpl(
      `${TIKTOK_API_BASE}/post/publish/creator_info/query/`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        body: '{}',
      },
    );
    const json = (await res.json()) as {
      data?: {
        creator_nickname?: string;
        creator_username?: string;
        creator_avatar_url?: string;
        privacy_level_options?: TikTokPrivacyLevel[];
        comment_disabled?: boolean;
        duet_disabled?: boolean;
        stitch_disabled?: boolean;
        max_video_post_duration_sec?: number;
      };
      error?: { code?: string; message?: string };
    };
    if (!res.ok || (json.error?.code && json.error.code !== 'ok')) {
      throw new Error(
        `TikTok creator_info lỗi: ${json.error?.message || json.error?.code || res.statusText}`,
      );
    }
    const d = json.data ?? {};
    const info: TikTokCreatorInfo = {
      creatorNickname: d.creator_nickname || 'TikTok Creator',
      creatorUsername: d.creator_username || '',
      creatorAvatarUrl: d.creator_avatar_url || '',
      privacyLevelOptions:
        Array.isArray(d.privacy_level_options) && d.privacy_level_options.length > 0
          ? d.privacy_level_options
          : ['SELF_ONLY'],
      commentDisabled: Boolean(d.comment_disabled),
      duetDisabled: Boolean(d.duet_disabled),
      stitchDisabled: Boolean(d.stitch_disabled),
      maxVideoPostDurationSec: Number(d.max_video_post_duration_sec) || 600,
    };
    const resolvedOpenId = openId || this.config.tiktok.openId;
    if (resolvedOpenId) {
      this.upsertAccountProfile(resolvedOpenId, {
        displayName: info.creatorNickname,
        username: info.creatorUsername || undefined,
        avatarUrl: info.creatorAvatarUrl || undefined,
      });
    }
    return info;
  }

  async fetchPublishStatus(publishId: string, openId?: string): Promise<{
    status: string;
    failReason?: string;
  }> {
    const token = await this.ensureValidAccessTokenForOpenId(openId);
    const res = await this.fetchImpl(`${TIKTOK_API_BASE}/post/publish/status/fetch/`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify({ publish_id: publishId }),
    });
    const json = (await res.json()) as {
      data?: { status?: string; fail_reason?: string };
      error?: { code?: string; message?: string };
    };
    if (!res.ok || (json.error?.code && json.error.code !== 'ok')) {
      throw new Error(
        `TikTok publish status lỗi: ${json.error?.message || json.error?.code || res.statusText}`,
      );
    }
    return {
      status: json.data?.status || 'PROCESSING_UPLOAD',
      failReason: json.data?.fail_reason,
    };
  }

  async uploadVideo(params: {
    videoPath: string;
    caption: string;
    openId?: string;
    mode?: TikTokPostMode;
    privacyLevel?: TikTokPrivacyLevel;
    disableComment?: boolean;
    disableDuet?: boolean;
    disableStitch?: boolean;
    brandContentToggle?: boolean;
    brandOrganicToggle?: boolean;
    fallbackToDraftOnUnaudited?: boolean;
    pollStatus?: boolean;
    maxPollMs?: number;
  }): Promise<TikTokUploadResult> {
    if (!fs.existsSync(params.videoPath)) {
      throw new Error(`Không tìm thấy file video để đăng TikTok: ${params.videoPath}`);
    }
    const token = await this.ensureValidAccessTokenForOpenId(params.openId);
    const mode: TikTokPostMode = params.mode ?? this.config.tiktok.postMode;
    const privacyLevel: TikTokPrivacyLevel =
      params.privacyLevel ?? this.config.tiktok.privacyLevel;

    const buffer = fs.readFileSync(params.videoPath);
    const videoSize = buffer.byteLength;
    const { chunkSize, totalChunkCount } = computeTikTokChunkPlan(videoSize);

    const initUrl =
      mode === 'direct'
        ? `${TIKTOK_API_BASE}/post/publish/video/init/`
        : `${TIKTOK_API_BASE}/post/publish/inbox/video/init/`;

    const initBody =
      mode === 'direct'
        ? {
            post_info: {
              title: buildTikTokCaption(params.caption),
              privacy_level: privacyLevel,
              disable_comment: Boolean(params.disableComment),
              disable_duet: Boolean(params.disableDuet),
              disable_stitch: Boolean(params.disableStitch),
              ...(params.brandContentToggle ? { brand_content_toggle: true } : {}),
              ...(params.brandOrganicToggle ? { brand_organic_toggle: true } : {}),
            },
            source_info: {
              source: 'FILE_UPLOAD',
              video_size: videoSize,
              chunk_size: chunkSize,
              total_chunk_count: totalChunkCount,
            },
          }
        : {
            source_info: {
              source: 'FILE_UPLOAD',
              video_size: videoSize,
              chunk_size: chunkSize,
              total_chunk_count: totalChunkCount,
            },
          };

    const initRes = await this.fetchImpl(initUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify(initBody),
    });
    const initJson = (await initRes.json()) as {
      data?: { publish_id?: string; upload_url?: string };
      error?: { code?: string; message?: string };
    };
    if (
      !initRes.ok ||
      (initJson.error?.code && initJson.error.code !== 'ok') ||
      !initJson.data?.publish_id ||
      !initJson.data?.upload_url
    ) {
      const errCode = (initJson.error?.code || '').trim();
      const errMsg = initJson.error?.message || errCode || initRes.statusText;
      const isUnauditedDirectBlock =
        mode === 'direct' &&
        params.fallbackToDraftOnUnaudited !== false &&
        (errCode === 'unaudited_client_can_only_post_to_private_accounts' ||
          /content-sharing-guidelines|unaudited/i.test(errMsg));
      if (isUnauditedDirectBlock) {
        console.warn(
          'ℹ️ [TikTok] App chưa qua Direct Post Audit nên không đăng PUBLIC trực tiếp được -> tự động đẩy sang TikTok Inbox/Nháp (draft)!',
        );
        return this.uploadVideo({
          ...params,
          mode: 'draft',
        });
      }
      throw new Error(
        `TikTok init upload (${mode}) lỗi${errCode ? ` [${errCode}]` : ''}: ${errMsg}`,
      );
    }

    const { publish_id: publishId, upload_url: uploadUrl } = initJson.data;

    // Upload binary chunks with exact Content-Range headers
    for (let idx = 0; idx < totalChunkCount; idx++) {
      const start = idx * chunkSize;
      const isLast = idx === totalChunkCount - 1;
      const endExclusive = isLast ? videoSize : start + chunkSize;
      const slice = buffer.subarray(start, endExclusive);

      const putRes = await this.fetchImpl(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(slice.byteLength),
          'Content-Range': `bytes ${start}-${endExclusive - 1}/${videoSize}`,
        },
        body: slice,
      });

      if (!putRes.ok && putRes.status !== 201 && putRes.status !== 206) {
        const errText = await putRes.text().catch(() => '');
        throw new Error(
          `TikTok PUT chunk ${idx + 1}/${totalChunkCount} lỗi (${putRes.status}): ${errText.slice(0, 200)}`,
        );
      }
    }

    if (params.pollStatus === false) {
      return {
        publishId,
        mode,
        status: 'PROCESSING_UPLOAD',
        privacyLevel: mode === 'direct' ? privacyLevel : undefined,
      };
    }

    const deadline = Date.now() + (params.maxPollMs ?? 45_000);
    let lastStatus = 'PROCESSING_UPLOAD';
    let failReason: string | undefined;

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2500));
      const st = await this.fetchPublishStatus(publishId, params.openId);
      lastStatus = st.status;
      failReason = st.failReason;
      if (
        lastStatus === 'PUBLISH_COMPLETE' ||
        lastStatus === 'SEND_TO_USER_INBOX' ||
        lastStatus === 'FAILED'
      ) {
        break;
      }
    }

    if (lastStatus === 'FAILED') {
      throw new Error(`TikTok xử lý video thất bại: ${failReason || 'UNKNOWN_ERROR'}`);
    }

    return {
      publishId,
      mode,
      status: lastStatus,
      privacyLevel: mode === 'direct' ? privacyLevel : undefined,
      failReason,
    };
  }

  /**
   * Publishes one 9:16 Reel sequentially across ALL enabled TikTok channels in `data/tiktok-accounts.json`
   * (falls back cleanly to legacy single-account `.env` token if no multi-account file exists yet).
   */
  async uploadVideoToAllEnabledAccounts(params: {
    videoPath: string;
    caption: string;
    mode?: TikTokPostMode;
    privacyLevel?: TikTokPrivacyLevel;
    disableComment?: boolean;
    disableDuet?: boolean;
    disableStitch?: boolean;
    pollStatus?: boolean;
  }): Promise<MultiChannelUploadItemResult[]> {
    const allRecords = this.loadAccountRecords();
    const enabled = allRecords.filter((a) => a.enabled);
    if (allRecords.length > 0 && enabled.length === 0) {
      // Every registered channel is explicitly disabled (enabled: false) — never cross-post accidentally!
      return [];
    }
    if (allRecords.length === 0) {
      const single = await this.uploadVideo(params);
      return [
        {
          openId: this.config.tiktok.openId || 'primary',
          displayName: 'TikTok Primary',
          ok: true,
          result: single,
        },
      ];
    }

    const results: MultiChannelUploadItemResult[] = [];
    for (const acc of enabled) {
      try {
        const res = await this.uploadVideo({
          ...params,
          openId: acc.openId,
          mode: acc.postMode ?? params.mode,
          privacyLevel: acc.privacyLevel ?? params.privacyLevel,
        });
        results.push({
          openId: acc.openId,
          displayName: acc.displayName,
          username: acc.username,
          ok: true,
          result: res,
        });
      } catch (err) {
        results.push({
          openId: acc.openId,
          displayName: acc.displayName,
          username: acc.username,
          ok: false,
          error: (err as Error).message,
        });
      }
    }
    return results;
  }
}
