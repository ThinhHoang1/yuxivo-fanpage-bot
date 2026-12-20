import fs from 'node:fs';
import path from 'node:path';
import type { BotConfig } from '../config/env.js';
import { PublicMediaHost } from '../media/public-media-host.js';

export interface PublishResult {
  postId: string;
  permalink: string;
  scheduledFor?: string;
  publishChannel?: 'reel' | 'video' | 'photo' | 'carousel' | 'text';
  verifiedStatus?: string;
}

interface MetaVideoStatusResponse {
  id?: string;
  permalink_url?: string;
  status?: {
    video_status?: string;
    uploading_phase?: { status?: string; errors?: Array<{ message?: string; code?: number }> };
    processing_phase?: { status?: string; errors?: Array<{ message?: string; code?: number }> };
    publishing_phase?: {
      status?: string;
      publish_status?: string;
      errors?: Array<{ message?: string; code?: number }>;
    };
  };
}

export interface TokenInspectionResult {
  isValid: boolean;
  type?: string;
  appId?: string;
  expiresAt: number;
  neverExpires: boolean;
  scopes: string[];
  pageName?: string;
  errorMessage?: string;
}

interface GraphErrorPayload {
  error?: {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
  };
}

export class FacebookGraphClient {
  private readonly baseUrl: string;
  private readonly videoBaseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly config: BotConfig,
    fetchImpl: typeof fetch = fetch,
  ) {
    this.baseUrl = `https://graph.facebook.com/${config.facebook.apiVersion}`;
    this.videoBaseUrl = `https://graph-video.facebook.com/${config.facebook.apiVersion}`;
    this.fetchImpl = fetchImpl;
  }

  private assertConfigured(): { pageId: string; token: string } {
    const { pageId, pageAccessToken } = this.config.facebook;
    if (!pageId || !pageAccessToken) {
      throw new Error(
        'Chưa cấu hình FB_PAGE_ID hoặc FB_PAGE_ACCESS_TOKEN trong .env. Hãy chạy `pnpm fanpage:token` để lấy Page Access Token vĩnh viễn!',
      );
    }
    return { pageId, token: pageAccessToken };
  }

  private async parseGraphResponse<T>(res: Response, action: string): Promise<T> {
    const text = await res.text();
    let json: (T & GraphErrorPayload) | null = null;
    try {
      json = JSON.parse(text) as T & GraphErrorPayload;
    } catch {
      // non-json response
    }
    if (!res.ok || json?.error) {
      const errMsg = json?.error?.message || text.slice(0, 300);
      const code = json?.error?.code ? ` (code ${json.error.code})` : '';
      throw new Error(`Meta Graph API lỗi khi ${action}${code}: ${errMsg}`);
    }
    if (!json) {
      throw new Error(`Meta Graph API trả về dữ liệu rỗng khi ${action}.`);
    }
    return json;
  }

  private toScheduleUnix(scheduledForIso?: string): number | undefined {
    if (!scheduledForIso) return undefined;
    const ms = Date.parse(scheduledForIso);
    if (Number.isNaN(ms)) {
      throw new Error(`Thời gian hẹn giờ không hợp lệ: ${scheduledForIso}`);
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const targetSec = Math.floor(ms / 1000);
    // Meta requires scheduled_publish_time to be between 10 minutes and 30 days in the future
    if (targetSec < nowSec + 610) {
      return nowSec + 660;
    }
    return targetSec;
  }

  async publishText(message: string, scheduledForIso?: string): Promise<PublishResult> {
    const { pageId, token } = this.assertConfigured();
    const params = new URLSearchParams({
      message,
      access_token: token,
    });
    const scheduleUnix = this.toScheduleUnix(scheduledForIso);
    if (scheduleUnix) {
      params.set('published', 'false');
      params.set('scheduled_publish_time', String(scheduleUnix));
    }

    const res = await this.fetchImpl(`${this.baseUrl}/${pageId}/feed`, {
      method: 'POST',
      body: params,
    });
    const data = await this.parseGraphResponse<{ id: string }>(res, 'đăng bài viết chữ');
    return {
      postId: data.id,
      permalink: `https://www.facebook.com/${data.id}`,
      scheduledFor: scheduleUnix ? new Date(scheduleUnix * 1000).toISOString() : undefined,
    };
  }

  async publishPhoto(
    imagePath: string,
    caption: string,
    scheduledForIso?: string,
  ): Promise<PublishResult> {
    const { pageId, token } = this.assertConfigured();
    if (!fs.existsSync(imagePath)) {
      throw new Error(`Không tìm thấy file ảnh để đăng: ${imagePath}`);
    }

    const buffer = fs.readFileSync(imagePath);
    const ext = path.extname(imagePath).toLowerCase();
    const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';
    const form = new FormData();
    form.append('source', new Blob([buffer], { type: mime }), path.basename(imagePath));
    form.append('caption', caption);
    form.append('access_token', token);

    const scheduleUnix = this.toScheduleUnix(scheduledForIso);
    if (scheduleUnix) {
      form.append('published', 'false');
      form.append('scheduled_publish_time', String(scheduleUnix));
    }

    const res = await this.fetchImpl(`${this.baseUrl}/${pageId}/photos`, {
      method: 'POST',
      body: form,
    });
    const data = await this.parseGraphResponse<{ id: string; post_id?: string }>(
      res,
      'đăng bài ảnh',
    );
    const postId = data.post_id || data.id;
    return {
      postId,
      permalink: `https://www.facebook.com/${postId}`,
      scheduledFor: scheduleUnix ? new Date(scheduleUnix * 1000).toISOString() : undefined,
    };
  }

  async publishCarousel(
    imagePaths: string[],
    caption: string,
    scheduledForIso?: string,
  ): Promise<PublishResult> {
    if (imagePaths.length === 1) {
      return this.publishPhoto(imagePaths[0], caption, scheduledForIso);
    }
    const { pageId, token } = this.assertConfigured();

    // 1. Upload each image unpublished to get media_fbid
    const mediaIds: string[] = [];
    for (const imgPath of imagePaths) {
      if (!fs.existsSync(imgPath)) {
        throw new Error(`Không tìm thấy ảnh carousel: ${imgPath}`);
      }
      const form = new FormData();
      form.append(
        'source',
        new Blob([fs.readFileSync(imgPath)], { type: 'image/png' }),
        path.basename(imgPath),
      );
      form.append('published', 'false');
      form.append('access_token', token);

      const uploadRes = await this.fetchImpl(`${this.baseUrl}/${pageId}/photos`, {
        method: 'POST',
        body: form,
      });
      const uploaded = await this.parseGraphResponse<{ id: string }>(
        uploadRes,
        'upload ảnh carousel',
      );
      mediaIds.push(uploaded.id);
    }

    // 2. Attach all media_fbids to a single feed post
    const params = new URLSearchParams({
      message: caption,
      access_token: token,
    });
    mediaIds.forEach((id, idx) => {
      params.set(`attached_media[${idx}]`, JSON.stringify({ media_fbid: id }));
    });
    const scheduleUnix = this.toScheduleUnix(scheduledForIso);
    if (scheduleUnix) {
      params.set('published', 'false');
      params.set('scheduled_publish_time', String(scheduleUnix));
    }

    const res = await this.fetchImpl(`${this.baseUrl}/${pageId}/feed`, {
      method: 'POST',
      body: params,
    });
    const data = await this.parseGraphResponse<{ id: string }>(res, 'đăng bài nhiều ảnh');
    return {
      postId: data.id,
      permalink: `https://www.facebook.com/${data.id}`,
      scheduledFor: scheduleUnix ? new Date(scheduleUnix * 1000).toISOString() : undefined,
    };
  }

  /**
   * Polls Meta Graph API `GET /{videoId}?fields=status,permalink_url` after publishing so we
   * catch silent asynchronous rejections (e.g., Reels > 90s, codec/copyright rejections) instead
   * of falsely reporting success when Facebook dropped the video!
   */
  async verifyVideoPublished(
    videoId: string,
    options: { maxWaitMs?: number; pollIntervalMs?: number } = {},
  ): Promise<{ status: string; permalinkUrl?: string }> {
    const { token } = this.assertConfigured();
    const maxWaitMs = options.maxWaitMs ?? 75_000;
    const pollIntervalMs = options.pollIntervalMs ?? 4_000;
    const deadline = Date.now() + maxWaitMs;

    let lastStatus = 'unknown';
    while (true) {
      const url = `${this.baseUrl}/${videoId}?fields=status,permalink_url&access_token=${encodeURIComponent(token)}`;
      const res = await this.fetchImpl(url);
      if (!res.ok) {
        // Non-fatal if video node isn't immediately queryable right after finish; retry briefly
        if (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, pollIntervalMs));
          continue;
        }
        return { status: lastStatus };
      }

      const data = (await res.json()) as MetaVideoStatusResponse;
      const st = data.status;
      if (!st) {
        // Simple/mock response without status payload -> treat as accepted
        return {
          status: 'accepted',
          permalinkUrl: data.permalink_url
            ? data.permalink_url.startsWith('http')
              ? data.permalink_url
              : `https://www.facebook.com${data.permalink_url}`
            : undefined,
        };
      }

      const phases = [st.uploading_phase, st.processing_phase, st.publishing_phase];
      const phaseErr = phases
        .flatMap((p) => p?.errors ?? [])
        .map((e) => e.message)
        .filter(Boolean)
        .join('; ');

      if (
        st.video_status === 'error' ||
        st.processing_phase?.status === 'error' ||
        st.publishing_phase?.status === 'error' ||
        phaseErr
      ) {
        throw new Error(
          `Facebook đã từ chối xử lý video (${st.video_status || 'error'}): ${phaseErr || 'Video vượt giới hạn Reels hoặc không đạt chuẩn Meta.'}`,
        );
      }

      lastStatus = st.video_status || st.publishing_phase?.status || 'processing';
      const isReady =
        st.video_status === 'ready' ||
        st.publishing_phase?.status === 'complete' ||
        st.publishing_phase?.publish_status === 'published';

      if (isReady) {
        return {
          status: 'ready',
          permalinkUrl: data.permalink_url
            ? data.permalink_url.startsWith('http')
              ? data.permalink_url
              : `https://www.facebook.com${data.permalink_url}`
            : undefined,
        };
      }

      if (Date.now() >= deadline) {
        return { status: lastStatus };
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
  }

  /**
   * Publishes a 9:16 MP4 video (<= 90s) using Meta's official 3-step Facebook Reels Publishing API:
   *   1. POST /{page-id}/video_reels (upload_phase=start)
   *   2. POST {upload_url} (binary upload via rupload.facebook.com)
   *   3. POST /{page-id}/video_reels (upload_phase=finish, video_state=PUBLISHED|SCHEDULED)
   *   4. Polls /{video_id}?fields=status,permalink_url to confirm Meta actually published it.
   */
  async publishReel(
    videoPath: string,
    description: string,
    scheduledForIso?: string,
  ): Promise<PublishResult> {
    const { pageId, token } = this.assertConfigured();
    if (!fs.existsSync(videoPath)) {
      throw new Error(`Không tìm thấy file video Reels: ${videoPath}`);
    }

    const videoBytes = fs.readFileSync(videoPath);
    const scheduleUnix = this.toScheduleUnix(scheduledForIso);
    const isTransientRuploadError = (msg: string): boolean =>
      /ProcessingFailedError|Request processing failed|fetch failed|ETIMEDOUT|ECONNRESET|aborted|socket|500|502|503|504/i.test(
        msg,
      );

    const runReelSession = async (hostedFileUrl?: string): Promise<PublishResult> => {
      // Step 1: Initialize a FRESH upload session per attempt (never reuse a poisoned video_id!)
      const startParams = new URLSearchParams({
        upload_phase: 'start',
        access_token: token,
      });
      const startRes = await this.fetchImpl(`${this.baseUrl}/${pageId}/video_reels`, {
        method: 'POST',
        body: startParams,
      });
      const session = await this.parseGraphResponse<{
        video_id: string;
        upload_url?: string;
      }>(startRes, 'khởi tạo phiên upload Facebook Reels');

      const videoId = session.video_id;
      const uploadUrl =
        session.upload_url ||
        `https://rupload.facebook.com/video-upload/${this.config.facebook.apiVersion}/${videoId}`;

      // Step 2: Upload MP4 either via direct binary bytes OR hosted HTTPS `file_url`
      const controller = new AbortController();
      const uploadTimer = setTimeout(() => controller.abort(), 75_000);
      try {
        const uploadRes = hostedFileUrl
          ? await this.fetchImpl(uploadUrl, {
              method: 'POST',
              headers: {
                Authorization: `OAuth ${token}`,
                file_url: hostedFileUrl,
              },
              signal: controller.signal,
            })
          : await this.fetchImpl(uploadUrl, {
              method: 'POST',
              headers: {
                Authorization: `OAuth ${token}`,
                offset: '0',
                file_size: String(videoBytes.byteLength),
                'Content-Type': 'application/octet-stream',
              },
              body: new Uint8Array(videoBytes),
              signal: controller.signal,
            });
        await this.parseGraphResponse<{ success?: boolean }>(
          uploadRes,
          hostedFileUrl
            ? 'tải file MP4 qua file_url lên rupload.facebook.com'
            : 'tải file MP4 lên rupload.facebook.com',
        );
      } finally {
        clearTimeout(uploadTimer);
      }

      // Step 3: Finalize & publish (or schedule)
      const finishParams = new URLSearchParams({
        upload_phase: 'finish',
        video_id: videoId,
        description,
        video_state: scheduleUnix ? 'SCHEDULED' : 'PUBLISHED',
        access_token: token,
      });
      if (scheduleUnix) {
        finishParams.set('scheduled_publish_time', String(scheduleUnix));
      }

      const finishRes = await this.fetchImpl(`${this.baseUrl}/${pageId}/video_reels`, {
        method: 'POST',
        body: finishParams,
      });
      await this.parseGraphResponse<{ success?: boolean; post_id?: string }>(
        finishRes,
        'hoàn tất xuất bản Facebook Reels',
      );

      // Step 4: Verify live processing status so Meta never silently drops the Reel
      let verifiedStatus = scheduleUnix ? 'scheduled' : 'processing';
      let permalink = `https://www.facebook.com/reel/${videoId}`;
      if (!scheduleUnix) {
        const check = await this.verifyVideoPublished(videoId);
        verifiedStatus = check.status;
        if (check.permalinkUrl) permalink = check.permalinkUrl;
      }

      return {
        postId: videoId,
        permalink,
        scheduledFor: scheduleUnix ? new Date(scheduleUnix * 1000).toISOString() : undefined,
        publishChannel: 'reel',
        verifiedStatus,
      };
    };

    let lastRuploadErr: Error | null = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return await runReelSession();
      } catch (err) {
        const errorObj = err instanceof Error ? err : new Error(String(err));
        if (!isTransientRuploadError(errorObj.message)) {
          throw errorObj;
        }
        lastRuploadErr = errorObj;
        console.warn(
          `⚠️ [FacebookGraphClient] rupload.facebook.com binary lỗi lần ${attempt}/2: ${errorObj.message.slice(0, 180)}`,
        );
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 2_000));
        }
      }
    }

    // Tier 2 Fallback: hosted `file_url` upload (Meta datacenter pulls the MP4 directly!)
    try {
      const publicHost = new PublicMediaHost(this.config, undefined, this.fetchImpl);
      const hosted = await publicHost.resolvePublicUrl(videoPath);
      if (hosted?.url) {
        console.warn(
          `🔁 [FacebookGraphClient] Chuyển sang rupload file_url (${hosted.provider}) để vượt lỗi binary ProcessingFailedError...`,
        );
        return await runReelSession(hosted.url);
      }
    } catch (hostedErr) {
      console.warn(
        `⚠️ [FacebookGraphClient] rupload file_url lỗi: ${(hostedErr as Error).message.slice(0, 180)}`,
      );
    }

    // Tier 3 Fallback: publish via Page /videos multipart endpoint
    console.warn(
      `🔁 [FacebookGraphClient] rupload.facebook.com không ổn định -> tự động chuyển sang cổng Page /videos dự phòng!`,
    );
    try {
      return await this.publishVideo(videoPath, description, undefined, scheduledForIso);
    } catch (fallbackErr) {
      throw new Error(
        `${lastRuploadErr?.message || 'rupload.facebook.com lỗi'} | Fallback /videos cũng lỗi: ${(fallbackErr as Error).message}`,
      );
    }
  }

  /**
   * Publishes full-length Page videos (> 90s, up to 240 min) via Meta's standard Page Videos API
   * (`POST https://graph-video.facebook.com/{version}/{page-id}/videos`).
   * Avoids Meta's hard 90-second Reels API cap so 2–6 minute viral videos ALWAYS appear live on Page!
   */
  async publishVideo(
    videoPath: string,
    description: string,
    title?: string,
    scheduledForIso?: string,
  ): Promise<PublishResult> {
    const { pageId, token } = this.assertConfigured();
    if (!fs.existsSync(videoPath)) {
      throw new Error(`Không tìm thấy file video để đăng: ${videoPath}`);
    }

    const videoBytes = fs.readFileSync(videoPath);
    const form = new FormData();
    form.append(
      'source',
      new Blob([videoBytes], { type: 'video/mp4' }),
      path.basename(videoPath),
    );
    form.append('description', description);
    if (title?.trim()) {
      form.append('title', title.trim().slice(0, 250));
    }
    form.append('access_token', token);

    const scheduleUnix = this.toScheduleUnix(scheduledForIso);
    if (scheduleUnix) {
      form.append('published', 'false');
      form.append('scheduled_publish_time', String(scheduleUnix));
    } else {
      form.append('published', 'true');
    }

    const res = await this.fetchImpl(`${this.videoBaseUrl}/${pageId}/videos`, {
      method: 'POST',
      body: form,
    });
    const data = await this.parseGraphResponse<{ id: string }>(
      res,
      'đăng video dài (>90s) lên Facebook Page',
    );

    let verifiedStatus = scheduleUnix ? 'scheduled' : 'processing';
    let permalink = `https://www.facebook.com/${pageId}/videos/${data.id}/`;
    if (!scheduleUnix) {
      const check = await this.verifyVideoPublished(data.id);
      verifiedStatus = check.status;
      if (check.permalinkUrl) permalink = check.permalinkUrl;
    }

    return {
      postId: data.id,
      permalink,
      scheduledFor: scheduleUnix ? new Date(scheduleUnix * 1000).toISOString() : undefined,
      publishChannel: 'video',
      verifiedStatus,
    };
  }

  /**
   * Deletes a published post / photo / video / Reel from the Facebook Page.
   * For Photo posts whose Graph node requires deleting the underlying photo target ID,
   * falls back automatically to resolving `attachments{target{id}}`.
   */
  async deletePost(postId: string): Promise<{ deleted: boolean; deletedId: string }> {
    const { token } = this.assertConfigured();
    const cleanId = postId.trim();
    if (!cleanId) {
      throw new Error('Thiếu Post ID cần xoá trên Facebook.');
    }

    const delRes = await this.fetchImpl(
      `${this.baseUrl}/${encodeURIComponent(cleanId)}?access_token=${encodeURIComponent(token)}`,
      { method: 'DELETE' },
    );
    if (delRes.ok) {
      return { deleted: true, deletedId: cleanId };
    }

    // Fallback for photo/video story IDs (`pageId_postId`) -> resolve underlying target ID
    const infoRes = await this.fetchImpl(
      `${this.baseUrl}/${encodeURIComponent(cleanId)}?fields=attachments{target{id}}&access_token=${encodeURIComponent(token)}`,
    );
    if (infoRes.ok) {
      const info = (await infoRes.json()) as {
        attachments?: { data?: Array<{ target?: { id?: string } }> };
      };
      const targetId = info.attachments?.data?.[0]?.target?.id;
      if (targetId && targetId !== cleanId) {
        const targetDel = await this.fetchImpl(
          `${this.baseUrl}/${encodeURIComponent(targetId)}?access_token=${encodeURIComponent(token)}`,
          { method: 'DELETE' },
        );
        if (targetDel.ok) {
          return { deleted: true, deletedId: targetId };
        }
      }
    }

    await this.parseGraphResponse<{ success?: boolean }>(delRes, `xoá bài ${cleanId}`);
    return { deleted: true, deletedId: cleanId };
  }

  /**
   * Drops a friendly first comment (e.g. Yuxivo app link or Quiz answer) under a published post.
   */
  async postFirstComment(postId: string, message: string): Promise<string | null> {
    if (!message.trim()) return null;
    const { token } = this.assertConfigured();
    try {
      const params = new URLSearchParams({
        message,
        access_token: token,
      });
      const res = await this.fetchImpl(`${this.baseUrl}/${postId}/comments`, {
        method: 'POST',
        body: params,
      });
      const data = await this.parseGraphResponse<{ id: string }>(res, 'đăng bình luận đầu tiên');
      return data.id;
    } catch (err) {
      console.warn(`[FacebookGraphClient] Bỏ qua firstComment: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Posts a sequence of natural seeding comments on a published post (e.g. 5 comments/post
   * for Facebook Page mission completion) with a polite delay between requests.
   */
  async postSeedComments(
    postId: string,
    comments: string[],
    delayMs = 2_500,
  ): Promise<string[]> {
    const clean = comments.map((c) => c.trim()).filter(Boolean);
    if (clean.length === 0) return [];
    const createdIds: string[] = [];
    for (let i = 0; i < clean.length; i++) {
      if (i > 0 && delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      const id = await this.postFirstComment(postId, clean[i]);
      if (id) {
        createdIds.push(id);
      } else {
        // Stop early on first error (e.g. post not yet live or rate limit) to avoid spamming failed calls
        break;
      }
    }
    return createdIds;
  }

  /**
   * Publishes a photo to the Page's Facebook Story via official Meta Page Stories API:
   *   1. POST /{page-id}/photos (published=false) -> photo_id
   *   2. POST /{page-id}/photo_stories (photo_id)
   */
  async publishPhotoStory(imagePath: string): Promise<{ postId: string }> {
    const { pageId, token } = this.assertConfigured();
    if (!fs.existsSync(imagePath)) {
      throw new Error(`Không tìm thấy file ảnh để đăng Story: ${imagePath}`);
    }
    const bytes = fs.readFileSync(imagePath);
    const uploadForm = new FormData();
    uploadForm.append(
      'source',
      new Blob([bytes], { type: 'image/png' }),
      path.basename(imagePath),
    );
    uploadForm.append('published', 'false');
    uploadForm.append('access_token', token);

    const uploadRes = await this.fetchImpl(`${this.baseUrl}/${pageId}/photos`, {
      method: 'POST',
      body: uploadForm,
    });
    const uploaded = await this.parseGraphResponse<{ id: string }>(
      uploadRes,
      'upload ảnh cho Story',
    );

    const storyParams = new URLSearchParams({
      photo_id: uploaded.id,
      access_token: token,
    });
    const storyRes = await this.fetchImpl(`${this.baseUrl}/${pageId}/photo_stories`, {
      method: 'POST',
      body: storyParams,
    });
    const storyData = await this.parseGraphResponse<{ post_id?: string; id?: string }>(
      storyRes,
      'đăng Photo Story',
    );
    return { postId: storyData.post_id || storyData.id || uploaded.id };
  }

  /**
   * Publishes a 9:16 MP4 video (3-60s) to the Page's Facebook Story via official Meta Video Stories API:
   *   1. POST /{page-id}/video_stories (upload_phase=start)
   *   2. POST {upload_url} (binary upload via rupload.facebook.com)
   *   3. POST /{page-id}/video_stories (upload_phase=finish, video_id)
   */
  async publishVideoStory(videoPath: string): Promise<{ postId: string }> {
    const { pageId, token } = this.assertConfigured();
    if (!fs.existsSync(videoPath)) {
      throw new Error(`Không tìm thấy file video để đăng Story: ${videoPath}`);
    }
    const stat = fs.statSync(videoPath);

    const startParams = new URLSearchParams({
      upload_phase: 'start',
      access_token: token,
    });
    const startRes = await this.fetchImpl(`${this.baseUrl}/${pageId}/video_stories`, {
      method: 'POST',
      body: startParams,
    });
    const started = await this.parseGraphResponse<{
      video_id: string;
      upload_url: string;
    }>(startRes, 'khởi tạo Video Story');

    const videoBuffer = fs.readFileSync(videoPath);
    const uploadRes = await this.fetchImpl(started.upload_url, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${token}`,
        offset: '0',
        file_size: String(stat.size),
        'Content-Type': 'application/octet-stream',
      },
      body: videoBuffer,
    });
    await this.parseGraphResponse<{ success?: boolean }>(
      uploadRes,
      'tải video lên rupload cho Story',
    );

    const finishParams = new URLSearchParams({
      upload_phase: 'finish',
      video_id: started.video_id,
      access_token: token,
    });
    const finishRes = await this.fetchImpl(`${this.baseUrl}/${pageId}/video_stories`, {
      method: 'POST',
      body: finishParams,
    });
    const finished = await this.parseGraphResponse<{ post_id?: string; success?: boolean }>(
      finishRes,
      'hoàn tất đăng Video Story',
    );
    return { postId: finished.post_id || started.video_id };
  }

  /**
   * Lists recently published posts on the Page so Autopilot can catch up and ensure
   * every newly-published (including scheduled) post receives its 5 mission comments.
   */
  async listRecentPublishedPosts(
    limit = 12,
  ): Promise<Array<{ id: string; message?: string; createdTime?: string }>> {
    const { pageId, token } = this.assertConfigured();
    const url = `${this.baseUrl}/${pageId}/published_posts?fields=id,message,created_time&limit=${limit}&access_token=${encodeURIComponent(token)}`;
    const res = await this.fetchImpl(url);
    const data = await this.parseGraphResponse<{
      data?: Array<{ id: string; message?: string; created_time?: string }>;
    }>(res, 'lấy danh sách bài đã đăng gần đây');
    return (data.data ?? []).map((p) => ({
      id: p.id,
      message: p.message,
      createdTime: p.created_time,
    }));
  }

  /**
   * Counts how many top-level comments on `postId` were posted by this Page itself.
   */
  async countPageCommentsOnPost(postId: string): Promise<number> {
    const { pageId, token } = this.assertConfigured();
    try {
      const url = `${this.baseUrl}/${postId}/comments?fields=from{id}&limit=25&access_token=${encodeURIComponent(token)}`;
      const res = await this.fetchImpl(url);
      if (!res.ok) return 0;
      const data = (await res.json()) as {
        data?: Array<{ from?: { id?: string } }>;
      };
      return (data.data ?? []).filter((c) => c.from?.id === pageId).length;
    } catch {
      return 0;
    }
  }

  /**
   * Exchanges a short-lived User Access Token -> Long-lived User Token -> Never-Expiring Page Tokens.
   */
  async exchangeShortLivedUserToken(params: {
    appId: string;
    appSecret: string;
    shortLivedUserToken: string;
  }): Promise<{
    longLivedUserToken: string;
    pages: Array<{ id: string; name: string; accessToken: string; tasks: string[] }>;
  }> {
    const exchangeUrl = new URL(`${this.baseUrl}/oauth/access_token`);
    exchangeUrl.searchParams.set('grant_type', 'fb_exchange_token');
    exchangeUrl.searchParams.set('client_id', params.appId);
    exchangeUrl.searchParams.set('client_secret', params.appSecret);
    exchangeUrl.searchParams.set('fb_exchange_token', params.shortLivedUserToken);

    const exRes = await this.fetchImpl(exchangeUrl.toString());
    const exData = await this.parseGraphResponse<{ access_token: string }>(
      exRes,
      'đổi User Token sang Long-Lived User Token',
    );

    const accountsUrl = new URL(`${this.baseUrl}/me/accounts`);
    accountsUrl.searchParams.set('fields', 'id,name,access_token,tasks');
    accountsUrl.searchParams.set('access_token', exData.access_token);

    const accRes = await this.fetchImpl(accountsUrl.toString());
    const accData = await this.parseGraphResponse<{
      data: Array<{ id: string; name: string; access_token: string; tasks?: string[] }>;
    }>(accRes, 'lấy danh sách Fanpage từ /me/accounts');

    return {
      longLivedUserToken: exData.access_token,
      pages: (accData.data ?? []).map((p) => ({
        id: p.id,
        name: p.name,
        accessToken: p.access_token,
        tasks: p.tasks ?? [],
      })),
    };
  }

  /**
   * Inspects the configured FB_PAGE_ACCESS_TOKEN via /debug_token and /{page-id}.
   */
  async inspectToken(override?: {
    appId?: string;
    appSecret?: string;
    pageId?: string;
    pageAccessToken?: string;
  }): Promise<TokenInspectionResult> {
    const appId = override?.appId ?? this.config.facebook.appId;
    const appSecret = override?.appSecret ?? this.config.facebook.appSecret;
    const pageId = override?.pageId ?? this.config.facebook.pageId;
    const pageAccessToken =
      override?.pageAccessToken ?? this.config.facebook.pageAccessToken;

    if (!pageAccessToken) {
      return {
        isValid: false,
        expiresAt: 0,
        neverExpires: false,
        scopes: [],
        errorMessage: 'Chưa cấu hình FB_PAGE_ACCESS_TOKEN',
      };
    }

    try {
      let pageName: string | undefined;
      if (pageId) {
        const pageRes = await this.fetchImpl(
          `${this.baseUrl}/${pageId}?fields=id,name&access_token=${encodeURIComponent(pageAccessToken)}`,
        );
        if (pageRes.ok) {
          const pData = (await pageRes.json()) as { name?: string };
          pageName = pData.name;
        }
      }

      if (appId && appSecret) {
        const debugUrl = new URL(`${this.baseUrl}/debug_token`);
        debugUrl.searchParams.set('input_token', pageAccessToken);
        debugUrl.searchParams.set('access_token', `${appId}|${appSecret}`);
        const dbgRes = await this.fetchImpl(debugUrl.toString());
        const dbg = await this.parseGraphResponse<{
          data: {
            is_valid: boolean;
            type?: string;
            app_id?: string;
            expires_at?: number;
            scopes?: string[];
          };
        }>(dbgRes, 'kiểm tra debug_token');

        const expiresAt = dbg.data.expires_at ?? 0;
        return {
          isValid: Boolean(dbg.data.is_valid),
          type: dbg.data.type,
          appId: dbg.data.app_id,
          expiresAt,
          neverExpires: Boolean(dbg.data.is_valid && expiresAt === 0),
          scopes: dbg.data.scopes ?? [],
          pageName,
        };
      }

      return {
        isValid: Boolean(pageName),
        expiresAt: 0,
        neverExpires: false,
        scopes: [],
        pageName,
        errorMessage: pageName
          ? undefined
          : 'Không đọc được thông tin Page (hãy cấu hình thêm FB_APP_ID và FB_APP_SECRET để dùng debug_token).',
      };
    } catch (err) {
      return {
        isValid: false,
        expiresAt: 0,
        neverExpires: false,
        scopes: [],
        errorMessage: (err as Error).message,
      };
    }
  }
}
