# Yuxivo Video Pipeline Contract

This document is the concise acceptance contract used by the video-production skill and `scripts/harness/verify-video-pipeline.mjs`.

## Pipeline ownership

- Discovery/download: `src/media/video-downloader.ts`
- Transcription/OCR/translation: `src/media/video-transcriber.ts`
- Voice synthesis: `src/media/chinese-tts.ts`
- ASS subtitles and video composition: `src/media/subtitle-ass.ts`, `src/media/reels-studio.ts`, `src/media/reel-frame-renderer.ts`
- Orchestration/drafts: `src/workflows/orchestrator.ts`
- Approval: `src/zalo/zalo-bot.ts`, `src/agent/antigravity-bridge.ts`
- Meta upload and processing verification: `src/facebook/graph-client.ts`

## Required invariants

1. External URLs are validated before download; child processes use argument arrays and `shell: false`.
2. Downloaded media is probed, not trusted by filename or extension.
3. Automatic viral discovery filters reused, static, multipart, out-of-range, and non-spoken candidates.
4. Subtitle generation combines visual subtitle evidence and audio transcription; AI output is normalized and bounded by media duration.
5. Hanzi, Pinyin, and Vietnamese remain aligned in a three-tier ASS subtitle.
6. Source-video translation preserves original source audio. Narrated formats use actual measured TTS output.
7. `FANPAGE_OFFLINE_TTS=true` is a test fixture mode only; its 440 Hz sine tone is never a production voice.
8. Final source-video Reels are 1080×1920, 30 fps, H.264/yuv420p, MP4, with the studio subtitle/frame composition.
9. A successful render is not editorial approval: inspect frames and audio.
10. Every generated post enters pending approval; publication uses the existing anti-duplicate lock and Meta ready-state polling.

## Runtime readiness

A machine intended to produce videos needs FFmpeg, FFprobe, yt-dlp, Python with `edge-tts` (or the `edge-tts` executable), the configured Whisper.cpp model and Silero VAD model, Chromium/Edge for frame rendering, and the configured AI engine. Credentials and local model files must remain outside Git.

## Rights and safety

Only download sources the operator is authorized to access. Public availability is not a license to republish. Do not bypass authentication, CAPTCHA, DRM, geo-restrictions, or private access controls. Preserve provenance and flag uncertain reuse rights for human review.
