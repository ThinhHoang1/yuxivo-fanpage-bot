---
name: yuxivo-fanpage-growth
description: Specialized playbook, technical standards, and anti-slop content rules for operating the Facebook Fanpage "Học Tiếng Trung cùng Yuxivo" (Page ID 1580204405168393), its 24/7 Zalo Bot ("Bot thunh hoang"), Zero-AI-Label HTML/CSS card studio, 3-tier precision synced Reels pipeline, and Meta Graph API v22.0 publisher. Activate whenever creating content, tuning subtitle sync, editing Reels/Quiz/Vocab/Grammar/Comic pipelines, managing cronjobs, debugging Facebook publishing, or planning viral growth.
---

# Yuxivo Fanpage Growth & Automation Skill (`D:\Yuxivo-Fanpage-Bot`)

## 1. Brand Identity & Strict Anti-Slop Rules
- **Official Page Name:** `Học Tiếng Trung cùng Yuxivo` (always `Yuxivo` with **`v`**, NEVER `Yuxino` or `Yoxivo`).
- **Graph API Page ID:** `1580204405168393` | **Profile URL:** `https://www.facebook.com/profile.php?id=61597433848614` (`@hoctiengtrungcungyuxivo`).
- **Zero Premature App Promo:** Keep `FANPAGE_SHOW_BRAND_STAMP="false"` and `FANPAGE_INCLUDE_APP_LINK="false"` until Yuxivo launches on App Store / CH Play. NEVER drop external links into captions (Facebook throttles reach 50–70% on external links).
- **100% Natural Vietnamese Language:** All captions, hooks, first comments, and Zalo replies MUST be natural, warm, colloquial Vietnamese (zero stiff Google Translate, zero raw Chinese captions, zero raw Markdown symbols `**`, `*`, `###`, `` ` `` in Zalo messages).

## 2. Zero "Thông tin về AI" (AI Info) Label Discipline
Facebook automatically flags AI-generated raster art (Google SynthID / C2PA / IPTC `trainedAlgorithmicMedia`) with the *"AI info"* label.
- **NEVER invoke `image-generator` for Mini Quiz, Vocab Flashcards, Grammar Infographics, or Quote Cards.**
- **ALWAYS render graphic cards via `CardRenderer` (`src/media/card-renderer.ts`) using 100% pure HTML/CSS + Chromium vector layout** (Canva/Figma-grade typography, warm mint-jade `#ECFDF5 → #CCF5E4` palette, crisp charcoal Hanzi `#1C1917`, emerald Pinyin `#059669`, peeking SVG mascot from `assets/brand/`).
- **Video Reels** use real camera footage + FFmpeg/ASS typography + Chromium transparent frame (`src/media/reel-frame-renderer.ts`) → 0% AI video generation, never flagged as AI.

## 3. Viral Chinese Reels Studio Standards (`1080×1920`, 30fps, H.264 Main L4.1)
- **Ergonomic Warm Oat-Cream & Friendly Jade Frame (`reel-frame-renderer.ts`, `subtitle-ass.ts`, `reels-studio.ts`):**
  - Compact center eye cluster: `Học Tiếng Trung cùng Yuxivo` header tightly hugging video top → clean watermark-cropped video (`crop=iw*0.93:ih*0.93:iw*0.035:ih*0.07` for 16:9, anchoring 100% to bottom subtitles; `crop=iw*0.94:ih*0.93:iw*0.03:ih*0.05` for vertical 9:16) → warm oat-cream (`#FCF8F0`) subtitle card right below (`10px` gap).
  - Zero-outline editorial typography: Deep Charcoal Hanzi (`#1C1917`), Warm Honey-Amber Pinyin (`#B45309`), Friendly Jade Vietnamese (`#047857`).
  - **1 Short Phrase Per Frame** (max ~14 Hanzi, zero wall-of-text overflow; enforced deterministically by `splitOverlongSegment()`).
- **3-Tier Precision Subtitle Sync (`video-transcriber.ts`):**
  1. **Tier 1 (On-Screen Sub Lock):** `0.5s` timestamped JPEG contact sheets (`30%` bottom band on 16:9, `42%` mid-lower band on 9:16 Douyin) read by Gemini Vision (`gemini-3.8-flash`) for 100% exact character & timing lock on burnt-in Chinese subs/lyrics.
  2. **Tier 2 (Local FFmpeg Whisper + Silero VAD):** `data/models/ggml-small-q5_1.bin` + `ggml-silero-v5.1.2.bin` for `0ms`-drift acoustic timestamps on un-subtitled videos.
  3. **Tier 3:** Chunked multimodal fallback.
- **Full Complete Context & Quality Filters:**
  - Preserve full standalone videos (up to 6 min — never arbitrarily chop mid-sentence at 30s/60s!).
  - Skip multi-part clips (`pt1`, `上集`, `EP1`) via `isLikelyMultiPartClip()`.
  - Reject static album-cover / still-image uploads via `isLikelyStaticMusicVideo()` + FFmpeg `detectStaticSlideshowVideo()`.
  - Rotate across 8 viral Chinese themes (`街头唱歌`, `校园唱歌`, `重庆8D`, `夜市美食`, `中国人在越南`, etc.) searching BOTH fresh recent clips and all-time million-view classics in parallel.

## 4. Meta Graph API v22.0 Publishing & 3-Layer Anti-Duplicate Lock
- **Hard 90-Second Reels Limit (`graph-client.ts`, `orchestrator.ts`):**
  - `durationSec <= 90` → publish via `POST /{pageId}/video_reels` + poll `verifyVideoPublished()` (`GET /{videoId}?fields=status,permalink_url`) to confirm `ready`.
  - `durationSec > 90` → automatically publish via `POST https://graph-video.facebook.com/{version}/{pageId}/videos` (supports up to 240 min; Facebook automatically presents 9:16 videos cleanly!) + poll `verifyVideoPublished()`.
- **3-Layer Anti-Duplicate Lock (`orchestrator.ts`):**
  1. Reload `state.json` from disk + acquire in-memory `publishingLocks` + persist `status: 'publishing'` BEFORE uploading bytes.
  2. Reject any draft already `published` or `scheduled`.
  3. Reject any draft matching an already-published `sourceUrl`, `mediaPaths[0]`, or normalized `title`.
- **Direct Deletion (`graph-client.ts`):** `deletePost(postId)` deletes story/video nodes and automatically resolves `attachments{target{id}}` fallback for photo posts.

## 5. Zalo Bot & Live Bridge Rules (`zalo-bot.ts`, `antigravity-bridge.ts`, `cron-manager.ts`)
- **Non-Blocking Polling:** Never `await` heavy FFmpeg/AI turns inside `startPolling()` loop — dispatch async so fast commands always reply in `< 1s`.
- **Zero Prefix Footguns:** Approval shortcuts (`ok`, `đăng đi`, `hẹn`, `bỏ`, `đổi`) MUST use strict full-message exact match (or `/slash` + `fp_...` ID). NEVER match `parts[0] === 'ok'` on casual sentences like `"Ok lát còn lịch đăng gì nữa k"`. Bare 1-word `"ok"` only auto-publishes if the latest pending draft is `< 15 min` old.
- **In-Process Bridge Directives (Zero Headless CLI Sandbox Blocks):**
  - Antigravity runs under `agy --print` without interactive approval, so NEVER call `run_command` to publish/delete/edit cron. Emit structured directives instead:
    - `[[PUBLISH: latest]]` / `[[SCHEDULE: latest | next_golden]]`
    - `[[DELETE_FB: <postId | latest>]]`
    - `[[CRON: show | set ... | add ... | remove ... | clear | auto on | auto off]]`
    - `[[RUN_QUIZ: 2]]` / `[[RUN_VOCAB: 1]]` / `[[RUN_GRAMMAR]]` / `[[RUN_VIRAL_REEL: <topic>]]` / `[[RUN_DAILY]]`
- **Live Gemini Models Verified `200 OK`:** Primary `gemini-3.8-flash` → fallbacks `gemini-4-hydrogen`, `gemini-3.7-flash` (never downgrade to 404 `2.0-flash` / `2.5-flash-lite` or 429 quota models).
- **24/7 Service:** Windows Scheduled Task `Yuxivo-Fanpage-Zalo-Bot-24x7` runs `D:\Yuxivo-Fanpage-Bot\scripts\run-bot-hidden.ps1` (hidden window, single-instance guard, logs to `data/bot-24x7.log`).

## 6. Viral Growth Playbook (0 → 10K Followers)
1. **3-Second Hold + Rewatch + Messenger Shares** drive 80% of non-follower Facebook reach.
2. **Winning Mix:** Street/campus singing with frame-locked 3-tier lyrics + China/VN real-life travel & food clips + Canva-grade zero-AI-label Mini Quiz / Vocab trap cards (`马上`, `水饺 vs 睡觉`).
3. **2-Second Comment Bait:** End captions with effortless prompts (*"Khúc 0:35 bạn nghe ra từ nào?"*, *"Chọn A/B/C/D không tra từ điển!"*) and drop engaging First Comments.
4. **Double Down Weekly:** Identify top 20% reach videos in Insights and immediately run 5 consecutive clips in the winning theme via `/cron` or `/viral`.
