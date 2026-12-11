---
name: yuxivo-video-production
description: Production playbook for discovering, ingesting, transcribing, translating, voicing, editing, quality-checking, and submitting Chinese-language short-form videos through the existing Yuxivo Fanpage Bot. Activate for requests to find source footage, make Chinese Reels, create story/listening/vocabulary videos, use TTS, fix subtitles, render MP4s, or debug any video pipeline.
---

# Yuxivo Video Production Skill

## Mission

Produce finished, reviewable video drafts with the repository's existing TypeScript pipeline. Do not invent a second media stack or reimplement modules that already exist. Read `AGENTS.md` and this skill before changing video code.

The production chain is:

1. Discover a suitable source or accept a user-provided public URL/local MP4.
2. Validate source, metadata, duration, completeness, speech, and reuse history.
3. Download safely and probe the actual media streams.
4. Transcribe Chinese speech and inspect burned-in subtitles with timestamped frames.
5. Produce aligned Hanzi, Pinyin, and natural Vietnamese segments.
6. Synthesize narration only for formats that call for narration; never replace authentic source audio in a source-video translation Reel by default.
7. Render the vertical composition, subtitles, audio, and brand frame.
8. Run technical and editorial quality gates.
9. Save a pending-approval draft and deliver its preview through the configured approval channel.
10. Publish only after an explicit authorized approval.

## Existing implementation map — reuse these modules

| Responsibility | Existing implementation |
|---|---|
| Source discovery | `src/media/video-downloader.ts`: `searchBilibiliPopularChineseVideos`, `searchViralChineseVideos`, channel/watchlist helpers |
| Safe ingestion | `downloadChineseVideo`, `downloadBilibiliPublicHtml5Mp4`, `probeVideo` |
| Source filters | `isLikelyMultiPartClip`, static-video detection in the media/orchestrator flow |
| Speech/OCR/subtitle analysis | `src/media/video-transcriber.ts`: contact sheets, Whisper.cpp/Silero VAD, Gemini/Antigravity analysis |
| Subtitle normalization | `normalizeSegments`, `splitOverlongSegment`, `src/media/subtitle-ass.ts` |
| Chinese Neural TTS | `src/media/chinese-tts.ts`: Edge TTS, Xiaoxiao/Yunxi voices, duration probing and silence normalization |
| Reels composition | `src/media/reels-studio.ts`, `src/media/reel-frame-renderer.ts` |
| Story / listening / meme formats | `story-podcast-reel-studio.ts`, `listening-reel-studio.ts`, `vocab-meme-reel-studio.ts` |
| Draft lifecycle | `src/workflows/orchestrator.ts` |
| Approval and commands | `src/zalo/zalo-bot.ts`, `src/agent/antigravity-bridge.ts` |
| Publishing | `src/facebook/graph-client.ts` and `FanpageOrchestrator.publishDraft()` |

Before implementation, inspect the current source and tests. Names above are navigation hints, not permission to assume behavior has not changed.

## Choose the correct production path

### A. Real Chinese source video → bilingual Reel

Use this for street singing, food, travel, campus, comedy, daily-life footage, and other real spoken-Mandarin clips.

- For automated viral discovery, use the existing `createViralChineseReelDraft()` flow. Its current automatic discovery path is Bilibili public popular feeds; do not claim that it automatically searches every platform.
- For a supplied URL or MP4, use `createChineseVideoReelDraft()` / the existing CLI `reel <url-or-mp4>` flow.
- Download through `downloadChineseVideo()`. It already validates public URLs and uses safe child-process invocation. Never bypass login walls, CAPTCHAs, geo restrictions, or private content.
- Probe every downloaded/local source with FFprobe. Reject corrupt, silent-when-speech-is-required, static slideshow, duplicate, and incomplete multi-part sources.
- Run the existing three-tier subtitle process: timestamped on-screen subtitle/contact-sheet inspection first, local Whisper.cpp + Silero VAD for speech timing, and the configured AI fallback when needed.
- Preserve original Chinese speech/audio. Translate into natural Vietnamese; keep Chinese characters and Pinyin faithful to the spoken line.
- Render through `ReelsStudio.editChineseVideoToReel()`, not an ad-hoc FFmpeg command.

### B. Narrated Chinese story / podcast Reel

Use `createStoryPodcastReelDraft()` and `StoryPodcastReelStudio`.

- Generate a coherent short script, select/rotate the configured narrator and background category, and synthesize each Chinese line with Microsoft Edge Neural TTS.
- Default female voice: `zh-CN-XiaoxiaoNeural`; default male voice: `zh-CN-YunxiNeural`.
- Measure actual generated audio with FFprobe. Never estimate speech duration from character count for final timing.
- Trim leading/trailing silence, normalize levels, align subtitle cues to measured audio, and mix background audio below narration.
- Use only background footage/assets that the operator is allowed to use.

### C. Listening / vocabulary / meme Reel

Use the existing dedicated studios and orchestrator methods. Preserve their timing, HSK curriculum, dual-voice behavior, waveform, and subtitle contracts. Do not collapse these formats into the source-video path.

## Editorial rules

- Open with a meaningful Vietnamese hook; do not misrepresent what happens in the source.
- Keep one short spoken phrase per subtitle cue. Respect the existing Hanzi/Pinyin/Vietnamese line limits and timing logic.
- Vietnamese must sound native and concise, not literal machine translation.
- Never invent Chinese dialogue, Pinyin, speaker identity, location, view counts, or source metadata.
- Do not remove context by arbitrarily cutting a sentence or selecting only a misleading fragment.
- Reject multi-part episodes and still-image/slideshow uploads when the requested format requires complete real footage.
- Preserve source URL, title, platform/extractor, and available author/attribution metadata in the draft trace/metadata.
- Respect platform terms, copyright, creator rights, and music rights. A publicly reachable URL is not proof that a clip is licensed for reuse. If rights are unclear, flag the source for human review rather than presenting it as cleared.

## TTS production contract

- Production speech must be real Edge Neural TTS output (or another explicitly approved real voice engine already integrated by the project).
- `FANPAGE_OFFLINE_TTS=true` creates a synthetic 440 Hz placeholder tone. It is test-only and must never be enabled for a deliverable.
- If Edge TTS is unavailable, fail the narrated production job with a clear dependency error. Do not silently substitute a tone, silence, or estimated timing.
- Use the actual probed audio duration for cue timing. Keep the source-language voice natural; do not over-speed speech to force it into a fixed runtime.

## Video render contract

For source-video Reels, preserve the current studio design and verify the actual rendered file:

- Canvas: 1080×1920 (9:16), 30 fps.
- Video: H.264 / yuv420p, MP4, fast-start metadata.
- Audio: AAC when the output contract requires an audio stream.
- Subtitles: burned-in ASS, three tiers (Hanzi / Pinyin / Vietnamese), readable safe-area placement.
- Hook and Yuxivo frame must not obscure the source subject or source subtitles.
- The rendered duration must match the chosen source segment and subtitle timeline; never assume the requested duration equals the actual output duration.

The Facebook API has a separate routing constraint: the repository routes videos up to 90 seconds through the Reels endpoint and longer videos through the Page Video endpoint. Do not alter this routing in the renderer.

## Mandatory quality gates before a draft is accepted

### Source gate
- Source URL passes `assertSafePublicUrl()`; no private/local IP, localhost, file URL, or unsafe redirect target.
- Source file exists, is non-empty, and FFprobe reports a valid video stream.
- Duration, dimensions, frame rate, and audio presence are recorded.
- No duplicate source URL/media path/title; no multipart episode or disallowed static slideshow.
- Source rights/attribution uncertainty is surfaced.

### Language and timing gate
- Every subtitle cue has finite timestamps, positive duration, and lies within the output duration.
- Cues are ordered and do not create accidental overlaps.
- Hanzi matches the source speech/on-screen text; Pinyin matches Hanzi; Vietnamese preserves meaning.
- Split long cues with existing deterministic logic rather than shrinking text to unreadable sizes.
- No empty transcript or all-placeholder transcript may pass.

### Audio gate
- Narrated formats contain real speech audio, not the offline sine placeholder.
- Source-video formats retain source audio unless the format explicitly specifies voiceover/dubbing.
- Audio duration is probed; no clipped first/last syllable, extreme silence, clipping, or background music masking speech.

### Render gate
- Output MP4 exists and is non-empty.
- FFprobe confirms 1080×1920, 30 fps, H.264, yuv420p, expected audio stream/codec, and sane duration.
- ASS file exists; subtitles are inside the safe area and legible at phone size.
- Inspect representative opening, middle, and ending frames plus audio before approval. A successful FFmpeg exit code alone is not visual QA.

### Publish gate
- Create a pending-approval draft first.
- Send the preview to the configured Zalo/Telegram approval channel.
- Never publish because an AI agent inferred approval from vague wording.
- Preserve the existing exact-match approval safeguards, anti-duplicate publishing locks, and Meta processing verification.

## Agent execution protocol

1. State which path is being run: source-video, story podcast, listening, or vocabulary/meme.
2. Inspect the relevant current modules and existing tests before editing.
3. Prefer existing orchestrator methods and bridge directives. For headless Antigravity, use the structured `[[RUN_VIRAL_REEL: topic]]`, `[[RUN_STORY_REEL: topic]]`, or other already-supported directive; never invoke publish/cron through arbitrary shell commands.
4. Do not block Zalo polling with a long media job; the existing bot dispatches heavy work asynchronously.
5. After code changes run `pnpm typecheck`, `pnpm build`, `pnpm test`, `pnpm harness -- --offline`, and `pnpm video:harness`.
6. Report exact commands and results. If runtime tools/models are missing, report the missing dependency; do not claim a video is production-ready.
7. For actual production, generate the file, probe it, inspect frames/audio, create a draft, and return its preview/ID. Do not claim a file exists unless it was verified.

## Useful commands

- `pnpm cli reel <url-or-mp4>` — process a supplied source video.
- `pnpm cli watch scan` — scan configured source watchlists.
- `pnpm cli status` — inspect configured media/AI services.
- `pnpm video:harness` — run video architecture and local runtime readiness checks.
- `pnpm video:harness -- --static` — run source/skill contract checks without requiring local media binaries/models.
- `pnpm harness -- --offline` — run the existing repository harness without live Meta/Zalo checks.
