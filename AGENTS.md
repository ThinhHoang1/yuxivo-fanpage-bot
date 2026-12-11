# Workspace Engineering, Content Taste, Security & Verification Rules (`AGENTS.md`)

This standalone repository (`D:\Yuxivo-Fanpage-Bot`) runs the 24/7 AI-powered Facebook Fanpage Automation system for **"Học Tiếng Trung cùng Yuxivo"** (`Page ID: 1580204405168393`), controlled via Zalo Bot (`Bot thunh hoang`) backed by Antigravity CLI (`agy`) and Meta Graph API v22.0.

It integrates **18 curated local Agent Skills** in `.agents/skills/` together with an automated **12-check Verification Harness (`pnpm harness`)**.

## 1. Installed Agent Skills (`.agents/skills/`)
- **Domain Flagship**: `yuxivo-fanpage-growth`
- **UI, Typography & Motion**: `oil-ui`, `oil-motion-effect`, `web-design-guidelines`, `webapp-testing`
- **Engineering & Verification**: `systematic-debugging`, `test-driven-development`, `verification-before-completion`, `doubt-driven-development`, `code-review-and-quality`, `api-and-interface-design`
- **Security & Auditing**: `sharp-edges`, `audit-context-building`, `security-and-hardening`, `security-audit`, `supply-chain-risk-auditor`, `harness-writing`
- **Browser Automation**: `browser-testing-with-devtools`

## 2. Communication & Language Discipline
- Always communicate with the user in natural, friendly, concise **Vietnamese**.
- In Zalo Bot replies (`src/zalo/zalo-bot.ts`, `src/agent/antigravity-bridge.ts`), **NEVER emit raw Markdown** (`**`, `*`, `###`, `` ` ``, `[text](url)`, `---`) and **NEVER send `http://localhost` or raw local disk paths** (`D:\...`).

## 3. Anti-Slop & Zero-AI-Label Guarantees (Non-Negotiable)
1. **Zero Facebook "Thông tin về AI" Labels on Cards/Quizzes**: NEVER call AI raster image generators (`image-generator` / Imagen) for Mini Quiz, Vocab Flashcards, or Grammar Cards. Render all graphic cards via `CardRenderer` (`src/media/card-renderer.ts`) using 100% pure HTML/CSS + Chromium vector layout + real SVG/PNG brand assets (`assets/brand/`).
2. **Real Curriculum & Real Viral Videos Only**: Back cards with real MIT-licensed HSK 1–6 data (`content/vocabulary/`, `content/grammar/`) and real camera-shot Chinese videos (reject static-cover uploads via `detectStaticSlideshowVideo()` and multi-part `pt1`/`上集` clips via `isLikelyMultiPartClip()`).
3. **No Premature App Promotion**: Respect `FANPAGE_INCLUDE_APP_LINK="false"` and `FANPAGE_SHOW_BRAND_STAMP="false"` — zero external links in captions or comments until App Store / CH Play launch.
4. **Live Gemini 3.8+ Models**: Default to `gemini-3.8-flash` with verified fallbacks `gemini-4-hydrogen` and `gemini-3.7-flash`. Never regress to deprecated 404 models (`gemini-2.0-flash`, `gemini-2.5-flash-lite`).

## 4. Zero-Footgun Publishing & Zalo Bot Safety (`sharp-edges`)
1. **Meta >90s Video Routing & Verification**: Route `<= 90s` videos to `/video_reels` and `> 90s` videos to `graph-video.facebook.com/{version}/{pageId}/videos`. Always poll `verifyVideoPublished()` to confirm Meta `ready` status.
2. **3-Layer Anti-Duplicate Lock**: Never bypass `orchestrator.publishDraft()`'s disk `publishing` lock, `published`/`scheduled` check, or duplicate `sourceUrl`/`mediaPath`/`title` guard.
3. **Zero Prefix-Match Footguns**: Never trigger publish/schedule/reject/regen on first-word prefix checks (`cmd === 'ok'`). Only accept strict exact-match phrases, explicit `/slash` commands, or `<cmd> fp_<id>`. Bare 1-word `ok` only auto-publishes drafts `< 15 min` old.
4. **Non-Blocking Zalo Polling**: Never `await` long FFmpeg/AI jobs inside `startPolling()`.
5. **In-Process Bridge Directives**: Headless `agy --print` MUST use `[[PUBLISH]]`, `[[SCHEDULE]]`, `[[DELETE_FB]]`, `[[CRON]]`, `[[RUN_*]]` directives instead of calling `run_command` for Facebook/cron actions.

## 5. Defense-in-Depth Security Rules
1. **Secrets Hygiene**: NEVER echo `FB_APP_SECRET`, `FB_PAGE_ACCESS_TOKEN`, `ZALO_BOT_TOKEN`, or `GEMINI_API_KEY` in chat replies, logs, or commits. Keep `.env` and `data/*` strictly gitignored.
2. **Fail-Closed Allowlist & SSRF Protection**: Enforce `ZALO_ADMIN_CHAT_IDS` fail-closed allowlist, `assertSafePublicUrl()` on all external media downloads, and strict path-traversal confinement + OWASP headers (`nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`) on `MediaPreviewServer`.

## 6. Mandatory Verification Before Completion (`verification-before-completion`)
Never claim completion or restart the 24/7 bot without fresh command evidence:
1. `pnpm typecheck`
2. `pnpm build`
3. `pnpm test` (**17/17 Vitest tests MUST PASS**)
4. `pnpm harness` (**12/12 Architecture, Security, Anti-Slop & Live Checks MUST PASS**)
