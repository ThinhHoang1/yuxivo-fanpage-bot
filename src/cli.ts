import { withAuthorizedReelInput } from './media/authorized-reel-input.js';
import fs from 'node:fs';
import path from 'node:path';
import { YuxivoSocialAgent } from './agent/social-agent.js';
import {
  MediaPreviewServer,
  MultiApprovalChannel,
  type ApprovalChannel,
} from './channels/approval-channel.js';
import { loadConfig, type BotConfig } from './config/env.js';
import { redactSecret } from './core/security.js';
import { runMetaTokenWizard, upsertEnvKeys } from './facebook/token-helper.js';
import { detectChromiumExecutable } from './media/card-renderer.js';
import {
  composeThreePanelComicStrip,
  type ComicSpeechBubble,
} from './media/comic-strip-renderer.js';
import {
  checkBinaryAvailable,
  searchBilibiliPopularChineseVideos,
  searchViralChineseVideos,
} from './media/video-downloader.js';
import { TelegramApprovalBot } from './telegram/approval-bot.js';
import { TikTokClient, type TikTokPostMode, type TikTokPrivacyLevel } from './tiktok/tiktok-client.js';
import { TikTokStudioBridgeServer } from './tiktok/tiktok-studio-server.js';
import { FanpageOrchestrator } from './workflows/orchestrator.js';
import {
  AUTOPILOT_DEFAULT_SCHEDULE_VN,
  runAutopilotBatch,
  runAutopilotSlot,
  type AutopilotBatchName,
  type AutopilotPublishMode,
  type AutopilotSlotName,
} from './workflows/autopilot.js';
import {
  addScheduleSlot,
  clearScheduleSlots,
  describeScheduleVi,
  removeScheduleSlot,
  setAutoPublishMode,
  setScheduleSlots,
} from './workflows/cron-manager.js';
import { FanpageScheduler } from './workflows/scheduler.js';
import { ZaloApprovalBot } from './zalo/zalo-bot.js';

function buildApprovalChannel(
  config: BotConfig,
  orchestrator: FanpageOrchestrator,
  agent: YuxivoSocialAgent,
  previewServer: MediaPreviewServer,
): ApprovalChannel {
  const zalo = new ZaloApprovalBot(config, orchestrator, agent, previewServer);
  const telegram = new TelegramApprovalBot(config, orchestrator, agent);
  const mode = config.approval.channel;

  if (mode === 'zalo') return zalo;
  if (mode === 'telegram') return telegram;
  if (mode === 'both') return new MultiApprovalChannel([zalo, telegram]);

  // 'auto': prioritize Zalo Bot (and run both if both tokens are configured)
  const active: ApprovalChannel[] = [];
  if (zalo.isConfigured()) active.push(zalo);
  if (telegram.isConfigured()) active.push(telegram);
  if (active.length === 0) return zalo;
  if (active.length === 1) return active[0];
  return new MultiApprovalChannel(active);
}

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(`--${name}`);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('--')) {
    return args[idx + 1];
  }
  return undefined;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

function printUsage(): void {
  console.log(`
🐼 YUXIVO FACEBOOK FANPAGE AUTOMATION CLI (@clp/fanpage-bot)

Lệnh chính:
  bot                               Chạy Zalo Bot (hoặc Telegram) duyệt bài + Auto Scheduler 24/7
  token                             Trợ lý đổi Short-Lived Token -> Page Access Token VĨNH VIỄN
  status                            Kiểm tra FFmpeg, yt-dlp, Chrome/Edge, Gemini, Zalo, Meta Token, HSK

Tạo nội dung & AI Agent:
  daily [--slot all|morning|noon|evening]
                                    Chạy workflow tạo bộ bài hàng ngày (Manga Yuxivo + Quiz + AI Agent)
  autopilot --slot morning|noon|evening [--format auto|vocab|quiz|...] [--mode schedule|publish-now|dry-run] [--schedule-at HH:MM] [--notify] [--force]
                                    Chạy 1 khung giờ tự động (tối ưu cho GitHub Actions 0đ: tự xoay format + hẹn giờ Meta)
  agent "<yêu cầu>"                 Chạy AI Agent tự chủ lên ý tưởng & tạo bài đăng
  manga [--topic "..."] [--hsk 1]   Tạo tập Manga AI 4 khung linh vật Yuxivo
  vocab [--hsk 1-6] [--word "..."]  Tạo Card từ vựng HSK (1080x1350)
  grammar                           Tạo Infographic ngữ pháp HSK
  quiz [--hsk 1-6]                  Tạo Mini Quiz 4 đáp án kéo comment
  vocab-reel [--hsk 1-6]            Tạo Vocab Motion Reel 9:16
  meme-reel [--root 好] [--hsk 1]   Tạo Reels 15s mở rộng từ gốc + Meme hài + 2 giọng Nữ/Nam
  listening-reel [--hsk 1] [--topic "..."]
                                    Tạo Reels 30s Luyện nghe HSK giấy nhăn + sóng âm thật
  story-reel [--bg mukbang|asmr|gameplay] [--narrator female|male] [--topic "..."]
                                    Tạo Podcast Truyện Trung Quốc (60-80s + nền Mukbang/ASMR/Game)
  reel <url-hoac-mp4> [--start 0] [--max 360] [--dub]
                                    Lấy video Trung Quốc -> sub 3 dòng Hán/Pinyin/Việt -> Reels 9:16
  calendar                          AI lập lịch nội dung 7 ngày

Quản lý & Xuất bản:
  queue                             Liệt kê các bản nháp hiện có
  publish <draftId> [--schedule ISO] Đăng (hoặc hẹn giờ) bản nháp lên Facebook Page
  cron [show|set|add|remove|clear|auto]
                                    Xem / đặt lịch cronjob tự động đăng Ảnh & Video hàng ngày
  watch add <url> [label]           Thêm kênh nguồn video Trung Quốc
  watch scan                        Quét video mới từ watchlist & tạo Reels chờ duyệt

Tuỳ chọn bổ sung:
  --notify                          Gửi preview sang Zalo Bot (hoặc Telegram) sau khi tạo bằng CLI
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = (args[0] || 'help').toLowerCase();
  const config = loadConfig();

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printUsage();
    return;
  }

  if (cmd === 'token') {
    await runMetaTokenWizard(config);
    return;
  }

  const orchestrator = new FanpageOrchestrator(config);
  const agent = new YuxivoSocialAgent(config, orchestrator);
  const previewServer = new MediaPreviewServer(config, orchestrator.store);
  const approvalChannel = buildApprovalChannel(config, orchestrator, agent, previewServer);
  const shouldNotify = hasFlag(args, 'notify') && approvalChannel.isConfigured();

  try {
    switch (cmd) {
      case 'status': {
        const [hasFfmpeg, hasFfprobe, hasYtdlp] = await Promise.all([
          checkBinaryAvailable('ffmpeg'),
          checkBinaryAvailable('ffprobe'),
          checkBinaryAvailable('yt-dlp'),
        ]);
        const chrome = detectChromiumExecutable(config.chromePath);
        const hskStats = orchestrator.hsk.getStats();
        const fbToken = config.facebook.isConfigured
          ? await orchestrator.facebook.inspectToken()
          : null;

        console.log('\n🐼 YUXIVO FANPAGE AUTOMATION — KIỂM TRA HỆ THỐNG\n');
        console.log(`• Thương hiệu:        ${config.brand.name} (${config.brand.handle})`);
        console.log(`• Mascot Yuxivo Ref:  ${fs.existsSync(config.paths.mascotIconPath) ? '✅ Có sẵn' : '⚠️ Không tìm thấy'}`);
        console.log(`• FFmpeg / FFprobe:   ${hasFfmpeg && hasFfprobe ? '✅ Sẵn sàng' : '❌ Thiếu'}`);
        console.log(`• yt-dlp:             ${hasYtdlp ? '✅ Sẵn sàng' : '❌ Thiếu'}`);
        console.log(`• Chrome / Edge:      ${chrome ? `✅ ${chrome}` : '❌ Chưa tìm thấy'}`);
        console.log(
          `• AI Agent Harness:   ${
            config.antigravity.backend === 'antigravity'
              ? `✅ Antigravity CLI (${config.antigravity.cliPath}, mode=${config.antigravity.mode})`
              : `✅ Built-in Gemini Agent (${config.gemini.textModel})`
          }`,
        );
        console.log(`• Gemini AI Key:      ${config.gemini.isConfigured ? `✅ ${redactSecret(config.gemini.apiKey)} (text=${config.gemini.textModel}, image=${config.gemini.imageModel})` : '⚠️ Chưa cấu hình (chạy chế độ offline fallback)'}`);
        console.log(`• Zalo Bot (Chính):   ${config.zalo.isConfigured ? `✅ ${redactSecret(config.zalo.botToken)} | Admins: ${[...config.zalo.adminChatIds].join(', ') || '(trống)'}` : '⚠️ Chưa cấu hình (tạo tại https://bot.zapps.me)'}`);
        console.log(`• Telegram Bot:       ${config.telegram.isConfigured ? `✅ ${redactSecret(config.telegram.botToken)} | Admins: ${[...config.telegram.adminChatIds].join(', ') || '(trống)'}` : '➖ Không dùng (tuỳ chọn)'}`);
        console.log(`• Kênh duyệt đang chọn: ${approvalChannel.channelName.toUpperCase()} (mode=${config.approval.channel})`);
        console.log(`• Media Preview URL:  ${config.approval.mediaPublicBaseUrl || `http://localhost:${config.approval.previewPort} (local)`}`);
        console.log(
          `• Facebook Page API:  ${
            fbToken?.isValid
              ? `✅ ${fbToken.pageName || config.facebook.pageId} (${fbToken.neverExpires ? '♾️ Vĩnh viễn' : 'Có hạn'})`
              : config.facebook.isConfigured
                ? `❌ Token lỗi: ${fbToken?.errorMessage || 'không hợp lệ'}`
                : '⚠️ Chưa cấu hình (chạy `pnpm fanpage:token`)'
          }`,
        );
        console.log(`• Kho HSK thật:       ✅ ${hskStats.totalVocab} từ vựng (HSK 1-6) + ${hskStats.totalGrammar} ngữ pháp`);
        console.log(`• Lịch tự động:       ${config.scheduler.dailySlots.map((s) => s.raw).join(', ')} (${config.scheduler.timezone})`);
        console.log(`• Bản nháp hiện có:   ${orchestrator.store.listDrafts().length} tổng | ${orchestrator.store.listDrafts('pending_approval').length} chờ duyệt\n`);
        break;
      }

      case 'zalo-check': {
        const zalo = new ZaloApprovalBot(config, orchestrator, agent, previewServer);
        if (!zalo.isConfigured()) {
          console.error('❌ Chưa cấu hình ZALO_BOT_TOKEN trong .env.');
          process.exitCode = 1;
          break;
        }
        const me = await zalo.getMe();
        console.log('✅ KẾT NỐI ZALO BOT THÀNH CÔNG!', JSON.stringify(me, null, 2));
        break;
      }

      case 'zalo-pair': {
        const zalo = new ZaloApprovalBot(config, orchestrator, agent, previewServer);
        if (!zalo.isConfigured()) {
          console.error('❌ Chưa cấu hình ZALO_BOT_TOKEN trong .env.');
          process.exitCode = 1;
          break;
        }
        const me = await zalo.getMe();
        console.log(
          `⏳ Đang chờ tin nhắn từ Zalo gửi tới "${me.display_name || me.account_name}" (tối đa 90 giây)...`,
        );
        console.log('👉 Mở Zalo ngay bây giờ và nhắn bất kỳ chữ gì (VD: /start) cho con Bot này!');
        const msg = await zalo.waitForPairingMessage(90);
        if (!msg) {
          console.error('⌛ Hết thời gian chờ (90 giây) nhưng chưa thấy tin nhắn nào.');
          process.exitCode = 1;
          break;
        }
        const existing = [...config.zalo.adminChatIds];
        if (!existing.includes(msg.chatId)) existing.push(msg.chatId);
        const envPath = path.join(config.paths.repoRoot, '.env');
        upsertEnvKeys(envPath, { ZALO_ADMIN_CHAT_IDS: existing.join(',') });
        await zalo.sendText(
          msg.chatId,
          `✅ GHÉP ĐÔI THÀNH CÔNG!\n🐼 Chào ${msg.senderName}, Zalo Chat ID của bạn (${msg.chatId}) đã được lưu làm Admin của Fanpage ${config.brand.name}!\n\n👉 Chạy \`pnpm fanpage:bot\` trên máy rồi nhắn /help hoặc /manga để bắt đầu nhé!`,
        );
        console.log(`✅ Đã lưu ZALO_ADMIN_CHAT_IDS="${existing.join(',')}" vào ${envPath} và gửi tin xác nhận trên Zalo!`);
        break;
      }

      case 'bot': {
        await previewServer.start();
        let tiktokBridge: TikTokStudioBridgeServer | null = null;
        if (config.tiktok.hasAppCredentials) {
          try {
            tiktokBridge = new TikTokStudioBridgeServer(config, orchestrator.tiktok, 4322);
            const ttUrl = await tiktokBridge.start();
            console.log(`🎵 TikTok Studio Multi-Channel Bridge đang chạy sẵn tại ${ttUrl}`);
          } catch (err) {
            console.warn(`⚠️ Không mở được TikTok Studio Bridge cổng 4322: ${(err as Error).message}`);
            tiktokBridge = null;
          }
        }
        const scheduler = new FanpageScheduler(config, orchestrator, agent, approvalChannel);
        scheduler.start();

        const shutdown = async () => {
          console.log('\n🛑 Đang dừng Yuxivo Fanpage Bot...');
          scheduler.stop();
          approvalChannel.stop();
          previewServer.stop();
          if (tiktokBridge) await tiktokBridge.close().catch(() => {});
          await orchestrator.close();
          process.exit(0);
        };
        process.once('SIGINT', () => void shutdown());
        process.once('SIGTERM', () => void shutdown());

        await approvalChannel.startPolling();
        break;
      }

      case 'autopilot': {
        const rawBatch = getFlag(args, 'batch')?.toLowerCase();
        const rawMode = (getFlag(args, 'mode') || 'schedule').toLowerCase();
        const mode: AutopilotPublishMode =
          rawMode === 'dry-run' || rawMode === 'publish-now' ? rawMode : 'schedule';
        const force = hasFlag(args, 'force');

        if (rawBatch === 'am' || rawBatch === 'pm' || rawBatch === 'all') {
          const batch: AutopilotBatchName = rawBatch;
          console.log(
            `🚀 [Autopilot Batch] Bắt đầu đợt "${batch.toUpperCase()}" (mode=${mode}, force=${force})...`,
          );
          const summary = await runAutopilotBatch(orchestrator, config, {
            batch,
            mode,
            force,
          });
          console.log(
            `\n📊 [Autopilot Batch ${batch.toUpperCase()}] Hoàn tất: ${summary.okCount} OK | ${summary.skippedCount} bỏ qua | ${summary.failedCount} lỗi | Story: ${summary.storyCount} | Catch-up cmt: ${summary.catchUpCommentsPosted}`,
          );
          const reportLines = [
            `[Yuxivo Autopilot ${batch.toUpperCase()} - ${summary.dateKey}]`,
            `Thanh cong: ${summary.okCount} | Bo qua: ${summary.skippedCount} | Loi: ${summary.failedCount} | Story: ${summary.storyCount} | Bo sung cmt: ${summary.catchUpCommentsPosted}`,
          ];
          for (const o of summary.outcomes) {
            if (o.status === 'ok') {
              const tag = o.scheduledIso ? 'Hen gio' : mode === 'dry-run' ? 'Dry-run' : 'Da dang';
              console.log(`  ✅ ${o.timeHHMM} [${o.format}] (${tag}) — ${o.title}`);
              reportLines.push(`- ${o.timeHHMM} ${o.format}: ${tag} (${o.title || o.draftId})`);
            } else if (o.status === 'skipped') {
              console.log(`  ⏭️ ${o.timeHHMM} [${o.format}] — đã chạy hôm nay`);
            } else {
              console.log(`  ❌ ${o.timeHHMM} [${o.format}] — ${o.error}`);
              reportLines.push(`- ${o.timeHHMM} ${o.format}: LOI (${(o.error || '').slice(0, 80)})`);
            }
          }
          if (shouldNotify && (summary.okCount > 0 || summary.failedCount > 0)) {
            await approvalChannel.broadcastText(reportLines.join('\n')).catch(() => {});
          }
          if (summary.okCount === 0 && summary.failedCount > 0) {
            process.exitCode = 1;
          }
          break;
        }

        const rawSlot = (getFlag(args, 'slot') || 'morning').toLowerCase();
        const slot: AutopilotSlotName =
          rawSlot === 'noon' || rawSlot === 'evening' ? rawSlot : 'morning';
        const slotId = getFlag(args, 'slot-id')?.trim() || undefined;
        const formatArg = (getFlag(args, 'format') || 'auto').toLowerCase();
        const scheduleAtHHMM =
          getFlag(args, 'schedule-at') || AUTOPILOT_DEFAULT_SCHEDULE_VN[slot];

        console.log(
          `🚀 [Autopilot] Bắt đầu khung "${slotId || slot}" (format=${formatArg}, mode=${mode}, target=${scheduleAtHHMM} VN, force=${force})...`,
        );

        const result = await runAutopilotSlot(orchestrator, config, {
          slot,
          slotId,
          format: formatArg as Parameters<typeof runAutopilotSlot>[2]['format'],
          mode,
          scheduleAtHHMM,
          force,
        });

        if (result.skipped) {
          console.log(`⏭️ ${result.skipReason}`);
          break;
        }

        const draft = result.draft!;
        console.log(
          `✅ [Autopilot] Đã tạo [${result.format}] ${draft.id} — ${draft.title} → ${draft.mediaPaths[0] || ''}`,
        );
        if (result.scheduleDecision) {
          console.log(`🕒 ${result.scheduleDecision.reason}`);
        }
        if (result.publishResult) {
          const scheduledIso = result.scheduleDecision?.scheduleIso;
          const statusLabel = scheduledIso
            ? `Đã hẹn giờ Facebook (${scheduledIso})`
            : 'Đã đăng trực tiếp lên Facebook';
          console.log(
            `📣 ${statusLabel}: ${result.publishResult.permalink || result.publishResult.postId}`,
          );
          if (shouldNotify) {
            const msgLines = [
              `[Autopilot ${slot.toUpperCase()}] ${statusLabel}`,
              `Format: ${result.format}`,
              `Tiêu đề: ${draft.title}`,
              result.publishResult.permalink
                ? `Link: ${result.publishResult.permalink}`
                : `Post ID: ${result.publishResult.postId}`,
            ];
            await Promise.race([
              approvalChannel.broadcastText(msgLines.join('\n')).catch(() => {}),
              new Promise((r) => setTimeout(r, 10_000)),
            ]);
          }
        } else if (shouldNotify) {
          await approvalChannel.sendDraftForApproval(draft);
        }
        break;
      }

      case 'daily': {
        const slotChoice = (getFlag(args, 'slot') || 'all').toLowerCase();
        console.log(`🌅 Đang chạy workflow tự động tạo nội dung hàng ngày (slot=${slotChoice})...`);
        const drafts = [];

        if (slotChoice === 'morning' || slotChoice === 'all') {
          console.log('  [1] 🎨 Khung sáng (08:00): Sáng tác & vẽ Manga AI 4 khung linh vật Yuxivo...');
          drafts.push(await orchestrator.createMangaDraft());
        }
        if (slotChoice === 'noon' || slotChoice === 'all') {
          console.log('  [2] 🧠 Khung trưa (12:00): Tạo Mini Quiz tương tác HSK...');
          drafts.push(await orchestrator.createQuizDraft());
        }
        if (slotChoice === 'evening' || slotChoice === 'all') {
          console.log('  [3] 🤖 Khung tối (19:30): AI Agent tự phân tích lịch sử & tạo bài tối...');
          const agentRes = await agent.run(
            'Hãy kiểm tra lịch sử bài gần đây và tự tạo 1 bài đăng thật cuốn hút cho khung giờ vàng buổi tối (19:30) — ưu tiên đổi gió giữa Flashcard HSK, Ngữ pháp, Vocab Reel hoặc Manga Yuxivo.',
          );
          drafts.push(...agentRes.createdDrafts);
        }

        if (orchestrator.store.listWatchlist().length > 0 && (slotChoice === 'evening' || slotChoice === 'all')) {
          console.log('  [4] 🎬 Quét Watchlist video Trung Quốc tạo Reels 9:16...');
          const reelDrafts = await orchestrator.scanWatchlistAndCreateDrafts(1);
          drafts.push(...reelDrafts);
        }

        console.log(`\n✅ Workflow hàng ngày hoàn tất: đã tạo ${drafts.length} bản nháp mới!`);
        for (const d of drafts) {
          console.log(`  • [${d.format}] ${d.id} — ${d.title} → ${d.mediaPaths[0] || ''}`);
          if (shouldNotify) await approvalChannel.sendDraftForApproval(d);
        }
        break;
      }

      case 'agent': {
        const instruction =
          args.slice(1).filter((a) => !a.startsWith('--')).join(' ').trim() ||
          'Hãy tự chọn 1 chủ đề hấp dẫn và tạo tập Manga 4 khung xoay quanh linh vật Yuxivo dạy tiếng Trung đời sống!';
        console.log(`🤖 Đang chạy Yuxivo AI Agent: "${instruction}"`);
        const res = await agent.run(instruction);
        console.log('\n🔎 Agent Trace:');
        res.trace.forEach((t) => console.log(`  ${t}`));
        console.log(`\n✅ Kết quả:\n${res.summaryVi}`);
        for (const d of res.createdDrafts) {
          console.log(`  • Draft ID: ${d.id} | File: ${d.mediaPaths.join(', ')}`);
          if (shouldNotify) await approvalChannel.sendDraftForApproval(d);
        }
        break;
      }

      case 'comic-compose': {
        const rawPath = getFlag(args, 'raw');
        if (!rawPath) {
          console.error('❌ Thiếu --raw <đường-dẫn-ảnh-truyện-3-khung>.');
          process.exitCode = 1;
          break;
        }
        const p1 = getFlag(args, 'p1') || '';
        const p2 = getFlag(args, 'p2') || '';
        const p3 = getFlag(args, 'p3') || '';
        const p1Side = (getFlag(args, 'p1-side') as 'left' | 'right' | 'center') || 'left';
        const p2Side = (getFlag(args, 'p2-side') as 'left' | 'right' | 'center') || 'left';
        const p3Side = (getFlag(args, 'p3-side') as 'left' | 'right' | 'center') || 'left';
        const p1Tail = getFlag(args, 'p1-tail') as 'down-right' | 'down-left' | 'none' | undefined;
        const p2Tail = getFlag(args, 'p2-tail') as 'down-right' | 'down-left' | 'none' | undefined;
        const p3Tail = getFlag(args, 'p3-tail') as 'down-right' | 'down-left' | 'none' | undefined;
        const title = getFlag(args, 'title') || 'Truyện tranh Yuxivo 3 khung';
        const normalizeCliNewlines = (s: string) => s.replace(/\\+n/g, '\n');
        const rawCaption = getFlag(args, 'caption');
        const caption = rawCaption
          ? normalizeCliNewlines(rawCaption)
          : `🐼 ${title}\n\n👇 Ai học tiếng Trung mà từng dính pha này rồi giơ tay điểm danh coi! 😅\n\n#Yuxivo #TruyenTranhTiengTrung #HocTiengTrungVui #TiengTrungGiaoTiep`;
        const firstComment =
          getFlag(args, 'comment') ||
          (config.brand.includeAppLink && config.brand.ctaUrl
            ? `🐼 Luyện nghe nói & 4 thanh điệu tiếng Trung miễn phí tại ${config.brand.ctaUrl}!`
            : '');

        const bubbles: ComicSpeechBubble[] = [];
        if (p1) bubbles.push({ panel: 1, text: normalizeCliNewlines(p1), side: p1Side, tailDirection: p1Tail });
        if (p2) bubbles.push({ panel: 2, text: normalizeCliNewlines(p2), side: p2Side, tailDirection: p2Tail });
        if (p3) bubbles.push({ panel: 3, text: normalizeCliNewlines(p3), side: p3Side, tailDirection: p3Tail });

        const outPath =
          getFlag(args, 'out') ||
          path.join(config.paths.outputDir, `yuxivo-comic-3panel-${Date.now()}.png`);

        await composeThreePanelComicStrip(config, {
          rawArtworkPath: path.resolve(rawPath),
          outputPath: path.resolve(outPath),
          bubbles,
        });

        const epNum = await orchestrator.store.nextMangaEpisodeNumber();
        const draft = await orchestrator.store.createDraft({
          format: 'manga',
          mediaType: 'photo',
          title: `Tập #${String(epNum).padStart(2, '0')}: ${title}`,
          caption,
          firstComment,
          mediaPaths: [path.resolve(outPath)],
          status: 'pending_approval',
          sourceKey: `comic-3panel-${epNum}`,
          aiQualityScore: 9.5,
          aiReviewNotes: '3-Panel Viral Comic Strip (Style chuẩn Cáo + Mascot Yuxivo)',
        });

        console.log(`✅ Đã ghép xong truyện tranh 3 khung Yuxivo: ${draft.id}`);
        console.log(`🖼️ File ảnh hoàn chỉnh: ${draft.mediaPaths[0]}`);
        if (shouldNotify) await approvalChannel.sendDraftForApproval(draft);
        break;
      }

      case 'manga': {
        const topicHint = getFlag(args, 'topic');
        const keyword = getFlag(args, 'word');
        const hskLevel = getFlag(args, 'hsk') ? Number(getFlag(args, 'hsk')) : undefined;
        console.log('🎨 Đang sáng tác & vẽ tập Manga AI 4 khung linh vật Yuxivo...');
        const draft = await orchestrator.createMangaDraft({ topicHint, keyword, hskLevel });
        console.log(`✅ Đã tạo Manga Draft: ${draft.id}`);
        console.log(`📌 Tiêu đề: ${draft.title}`);
        console.log(`🖼️ File ảnh: ${draft.mediaPaths[0]}`);
        console.log(`⭐ AI Critic: ${draft.aiQualityScore}/10 (${draft.aiReviewNotes})`);
        if (shouldNotify) await approvalChannel.sendDraftForApproval(draft);
        break;
      }

      case 'vocab': {
        const hskLevel = getFlag(args, 'hsk') ? Number(getFlag(args, 'hsk')) : undefined;
        const keyword = getFlag(args, 'word');
        const draft = await orchestrator.createVocabDraft({ hskLevel, keyword });
        console.log(`✅ Đã tạo Vocab Draft: ${draft.id} → ${draft.mediaPaths[0]}`);
        if (shouldNotify) await approvalChannel.sendDraftForApproval(draft);
        break;
      }

      case 'grammar': {
        const draft = await orchestrator.createGrammarDraft();
        console.log(`✅ Đã tạo Grammar Draft: ${draft.id} → ${draft.mediaPaths[0]}`);
        if (shouldNotify) await approvalChannel.sendDraftForApproval(draft);
        break;
      }

      case 'quiz': {
        const hskLevel = getFlag(args, 'hsk') ? Number(getFlag(args, 'hsk')) : 1;
        const draft = await orchestrator.createQuizDraft({ hskLevel });
        console.log(`✅ Đã tạo Quiz Draft: ${draft.id} → ${draft.mediaPaths[0]}`);
        if (shouldNotify) await approvalChannel.sendDraftForApproval(draft);
        break;
      }

      case 'vocab-reel': {
        const hskLevel = getFlag(args, 'hsk') ? Number(getFlag(args, 'hsk')) : 1;
        const wordCount = getFlag(args, 'count') ? Number(getFlag(args, 'count')) : 3;
        const draft = await orchestrator.createVocabReelDraft({ hskLevel, wordCount });
        console.log(`✅ Đã tạo Vocab Motion Reel: ${draft.id} → ${draft.mediaPaths[0]}`);
        if (shouldNotify) await approvalChannel.sendDraftForApproval(draft);
        break;
      }

      case 'meme-reel':
      case 'vocab-meme-reel': {
        const rootChar = getFlag(args, 'root');
        const hskLevel = getFlag(args, 'hsk') ? Number(getFlag(args, 'hsk')) : undefined;
        console.log(`🤣 Đang tạo Reels 15s mở rộng từ gốc${rootChar ? ` "${rootChar}"` : ''} + Meme hài + 2 giọng Nữ/Nam...`);
        const draft = await orchestrator.createVocabMemeReelDraft({ rootChar, hskLevel });
        console.log(`✅ Đã tạo Vocab Meme Reel: ${draft.id} → ${draft.mediaPaths[0]}`);
        console.log(`📌 Tiêu đề: ${draft.title}`);
        console.log(`⭐ Ghi chú: ${draft.aiReviewNotes}`);
        if (shouldNotify) await approvalChannel.sendDraftForApproval(draft);
        break;
      }

      case 'listening-reel':
      case 'listen-reel': {
        const hskLevel = getFlag(args, 'hsk') ? Number(getFlag(args, 'hsk')) : 1;
        const topicHint = getFlag(args, 'topic');
        console.log(`🎧 Đang tạo Reels Luyện nghe 30s HSK ${hskLevel}${topicHint ? ` (${topicHint})` : ''}...`);
        const draft = await orchestrator.createListeningReelDraft({ hskLevel, topicHint });
        console.log(`✅ Đã tạo Listening Reel: ${draft.id} → ${draft.mediaPaths[0]}`);
        console.log(`📌 Tiêu đề: ${draft.title}`);
        console.log(`⭐ Ghi chú: ${draft.aiReviewNotes}`);
        if (shouldNotify) await approvalChannel.sendDraftForApproval(draft);
        break;
      }

      case 'story-reel':
      case 'story':
      case 'podcast': {
        const hskLevel = getFlag(args, 'hsk') ? Number(getFlag(args, 'hsk')) : 2;
        const topicHint = getFlag(args, 'topic');
        const bgRaw = (getFlag(args, 'bg') || '').toLowerCase();
        const bgCategory =
          bgRaw === 'mukbang' || bgRaw === 'asmr' || bgRaw === 'gameplay' ? bgRaw : undefined;
        const narRaw = (getFlag(args, 'narrator') || '').toLowerCase();
        const narrator = narRaw === 'male' || narRaw === 'female' ? narRaw : undefined;
        console.log(`📖 Đang tạo Podcast Truyện Trung Quốc (60–80s)${bgCategory ? ` nền ${bgCategory}` : ''}...`);
        const draft = await orchestrator.createStoryPodcastReelDraft({
          hskLevel,
          topicHint,
          bgCategory,
          narrator,
        });
        console.log(`✅ Đã tạo Story Podcast Reel: ${draft.id} → ${draft.mediaPaths[0]}`);
        console.log(`📌 Tiêu đề: ${draft.title}`);
        console.log(`⭐ Ghi chú: ${draft.aiReviewNotes}`);
        if (shouldNotify) await approvalChannel.sendDraftForApproval(draft);
        break;
      }

      case 'viral-reel': {
        const topic =
          getFlag(args, 'topic') || '中国旅游 美食 探店 越南';
        const maxDurationSec = getFlag(args, 'max') ? Number(getFlag(args, 'max')) : 360;
        const sourcePref = (getFlag(args, 'source') || 'all').toLowerCase();
        console.log(
          `🔍 Đang săn FULL video Trung Quốc SIÊU VIRAL & MỚI NHẤT (trọn vẹn đầu→cuối, tối đa ${maxDurationSec}s) chủ đề: "${topic}"...`,
        );

        const usedUrls = new Set(
          orchestrator.store
            .listDrafts()
            .map((d) => d.sourceUrl)
            .filter((u): u is string => Boolean(u)),
        );

        // Prioritize public YouTube (1080p zero-login downloads); allow opt-in --source bilibili
        const ytRecent =
          sourcePref === 'bilibili'
            ? []
            : await searchViralChineseVideos(topic, 20, {
                freshness: 'year',
                excludeMultiPart: true,
              });
        const ytFallback =
          sourcePref !== 'bilibili' && ytRecent.length < 5
            ? await searchViralChineseVideos(topic, 20, {
                freshness: 'any',
                excludeMultiPart: true,
              })
            : [];
        const biliHits =
          sourcePref === 'bilibili'
            ? await searchBilibiliPopularChineseVideos({
                topicKeywords: topic.split(/\s+/).filter(Boolean),
                minDurationSec: 40,
                maxDurationSec,
              })
            : [];

        const seenCandidateUrls = new Set<string>();
        const combined = [...ytRecent, ...ytFallback, ...biliHits]
          .filter((v) => {
            if (seenCandidateUrls.has(v.url) || usedUrls.has(v.url)) return false;
            seenCandidateUrls.add(v.url);
            return (
              typeof v.durationSec === 'number' &&
              v.durationSec >= 35 &&
              v.durationSec <= maxDurationSec
            );
          })
          .sort((a, b) => (b.viewCount ?? 0) - (a.viewCount ?? 0));

        if (combined.length === 0) {
          console.error(
            `❌ Không tìm thấy video trọn vẹn mới (35s-${maxDurationSec}s) cho từ khóa này.`,
          );
          process.exitCode = 1;
          break;
        }

        let createdDraft = null;
        for (const picked of combined.slice(0, 8)) {
          console.log(
            `🎯 Kiểm tra FULL clip [${picked.platform ?? 'web'} • ${picked.publishedAt ?? 'mới'}] (${picked.durationSec}s, ${(picked.viewCount ?? 0).toLocaleString()} views): "${picked.title}"`,
          );
          try {
            createdDraft = await orchestrator.createChineseVideoReelDraft({
              sourceUrl: picked.url,
              hintTitle: picked.title,
              startSec: 0,
              maxDurationSec: Math.min(maxDurationSec, Math.ceil(picked.durationSec ?? maxDurationSec) + 2),
              requireSpokenMandarin: true,
              rejectStaticVideo: true,
              dubVietnamese: hasFlag(args, 'dub'),
              agentTrace: [
                `Săn FULL clip siêu viral (${(picked.viewCount ?? 0).toLocaleString()} views, ${picked.durationSec}s, ${picked.publishedAt ?? 'mới nhất'}): ${picked.url}`,
              ],
            });
            break;
          } catch (err) {
            const msg = (err as Error).message;
            if (msg.includes('NO_SPOKEN_MANDARIN')) {
              console.log(`⏭️ Bỏ qua vì không có giọng nói tiếng Trung rõ: ${msg}`);
              continue;
            }
            console.warn(`⚠️ Bỏ qua clip lỗi: ${msg.slice(0, 140)}`);
          }
        }

        if (!createdDraft) {
          console.error(
            '❌ Không tìm được video có giọng nói tiếng Trung rõ ràng trong tốp kết quả này — thử đổi từ khóa nhé!',
          );
          process.exitCode = 1;
          break;
        }

        console.log(`✅ Đã dựng FULL Viral Reels 9:16 thành công: ${createdDraft.id}`);
        console.log(`🎥 Video đầu ra: ${createdDraft.mediaPaths[0]}`);
        console.log(`📝 Chi tiết: ${createdDraft.aiReviewNotes}`);
        if (shouldNotify) await approvalChannel.sendDraftForApproval(createdDraft);
        break;
      }

      case 'reel': {
        const target = args[1];
        if (!target) {
          console.error('❌ Thiếu URL hoặc đường dẫn file MP4. VD: pnpm fanpage:cli reel https://...');
          process.exitCode = 1;
          break;
        }
        const startSec = getFlag(args, 'start') ? Number(getFlag(args, 'start')) : 0;
        const maxDurationSec = getFlag(args, 'max') ? Number(getFlag(args, 'max')) : 360;
        if (hasFlag(args, 'authorized')) {
          if (!hasFlag(args, 'allow-render-api')) {
            await withAuthorizedReelInput(target, path.resolve('data', 'inbox'), async (localVideoPath) => {
              const importsDir = path.join(config.paths.outputDir, 'authorized-imports');
              fs.mkdirSync(importsDir, { recursive: true });
              const importDir = fs.mkdtempSync(path.join(importsDir, 'clip-'));
              const saved = path.join(importDir, 'source.mp4');
              fs.copyFileSync(localVideoPath, saved, fs.constants.COPYFILE_EXCL);
              console.log('✅ Đã lưu MP4: ' + saved + '. Chưa gọi Gemini, chưa đăng.');
            });
            break;
          }
          const draft = await withAuthorizedReelInput(
            target, path.resolve('data', 'inbox'),
            (localVideoPath) => orchestrator.createChineseVideoReelDraft({
              localVideoPath, startSec, maxDurationSec, dubVietnamese: hasFlag(args, 'dub'),
            }),
          );
          console.log(`✅ Đã dựng bản nháp: ${draft.id} • ${draft.mediaPaths[0]}`);
          break;
        }
        const isUrl = /^https?:\/\//i.test(target);
        console.log(`🎬 Đang xử lý FULL Reels từ ${isUrl ? 'URL' : 'file cục bộ'}: ${target}`);
        const draft = await orchestrator.createChineseVideoReelDraft({
          ...(isUrl ? { sourceUrl: target } : { localVideoPath: path.resolve(target) }),
          startSec,
          maxDurationSec,
          dubVietnamese: hasFlag(args, 'dub'),
        });
        console.log(`✅ Đã dựng FULL Reels 9:16${hasFlag(args, 'dub') ? ' + lồng tiếng Việt' : ''} thành công: ${draft.id}`);
        console.log(`🎥 Video đầu ra: ${draft.mediaPaths[0]}`);
        console.log(`📝 Chi tiết: ${draft.aiReviewNotes}`);
        if (shouldNotify) await approvalChannel.sendDraftForApproval(draft);
        break;
      }

      case 'slang-trap': {
        const modeRaw = getFlag(args, 'mode');
        const preferMode = modeRaw === 'tone-trap' || modeRaw === 'douyin-slang' ? modeRaw : undefined;
        console.log('😂 Đang tạo ảnh Cú lừa thanh điệu / Tiếng lóng Douyin (0 nhãn AI)...');
        const draft = await orchestrator.createSlangTrapDraft({ preferMode });
        console.log(`✅ Đã tạo: ${draft.id} | ${draft.title} | ${draft.mediaPaths[0]}`);
        if (shouldNotify) await approvalChannel.sendDraftForApproval(draft);
        break;
      }

      case 'hanzi-story': {
        const hskLevel = getFlag(args, 'hsk') ? Number(getFlag(args, 'hsk')) : 1;
        console.log(`✍️ Đang tạo ảnh Chiết tự nhớ Chữ Hán HSK ${hskLevel} (0 nhãn AI)...`);
        const draft = await orchestrator.createHanziStoryDraft({ hskLevel });
        console.log(`✅ Đã tạo: ${draft.id} | ${draft.title} | ${draft.mediaPaths[0]}`);
        if (shouldNotify) await approvalChannel.sendDraftForApproval(draft);
        break;
      }

      case 'native-reel': {
        const hskLevel = getFlag(args, 'hsk') ? Number(getFlag(args, 'hsk')) : 2;
        console.log(`🔥 Đang dựng Reels Sách giáo khoa vs. Bản xứ HSK ${hskLevel} (GPU)...`);
        const draft = await orchestrator.createNativeVsTextbookReelDraft({ hskLevel });
        console.log(`✅ Đã tạo: ${draft.id} | ${draft.title} | ${draft.mediaPaths[0]}`);
        if (shouldNotify) await approvalChannel.sendDraftForApproval(draft);
        break;
      }

      case 'reflex-reel': {
        const hskLevel = getFlag(args, 'hsk') ? Number(getFlag(args, 'hsk')) : 1;
        console.log(`⚡ Đang dựng Reels Thử thách Phản xạ 3 giây HSK ${hskLevel} (GPU)...`);
        const draft = await orchestrator.createReflexChallengeReelDraft({ hskLevel });
        console.log(`✅ Đã tạo: ${draft.id} | ${draft.title} | ${draft.mediaPaths[0]}`);
        if (shouldNotify) await approvalChannel.sendDraftForApproval(draft);
        break;
      }

      case 'calendar': {
        const items = await orchestrator.generateWeeklyCalendar();
        console.log('\n🗓️ KẾ HOẠCH NỘI DUNG 7 NGÀY CHO FANPAGE YUXIVO:\n');
        for (const item of items) {
          console.log(`• ${item.day} ${item.timeSlot} [${item.format}] — ${item.topicVi}`);
          console.log(`  Hook: ${item.hookIdea}`);
        }
        break;
      }

      case 'queue': {
        const drafts = orchestrator.store.listDrafts().slice(0, 20);
        if (drafts.length === 0) {
          console.log('📭 Chưa có bản nháp nào.');
        } else {
          for (const d of drafts) {
            console.log(`[${d.status}] ${d.id} | ${d.format} | ${d.title} | ${d.mediaPaths[0] || ''}`);
          }
        }
        break;
      }

      case 'notify': {
        const draftId = args[1];
        if (!draftId) {
          console.error('❌ Thiếu draftId.');
          process.exitCode = 1;
          break;
        }
        const draft = orchestrator.store.getDraft(draftId);
        if (!draft) {
          console.error(`❌ Không tìm thấy draft ${draftId}.`);
          process.exitCode = 1;
          break;
        }
        await approvalChannel.sendDraftForApproval(draft);
        console.log(`✅ Đã gửi preview ${draft.id} (${draft.format}) sang ${approvalChannel.channelName}!`);
        break;
      }

      case 'publish': {
        const draftId = args[1];
        if (!draftId) {
          console.error('❌ Thiếu draftId. Chạy `pnpm fanpage:cli queue` để xem ID.');
          process.exitCode = 1;
          break;
        }
        const scheduleIso = getFlag(args, 'schedule');
        const { result } = await orchestrator.publishDraft(draftId, scheduleIso);
        console.log(`🎉 Đã xuất bản lên Facebook: ${result.permalink} (ID: ${result.postId})`);
        break;
      }

      case 'cron': {
        const sub = (args[1] || 'show').toLowerCase();
        const rest = args.slice(2).join(' ').trim();
        if (sub === 'show' || sub === 'list') {
          console.log(describeScheduleVi(config));
        } else if (sub === 'set') {
          if (!rest) {
            console.error('❌ Thiếu danh sách khung giờ. VD: pnpm fanpage:cli cron set "08:00:manga,12:00:quiz,19:30:viral-reel"');
            process.exitCode = 1;
            break;
          }
          const res = setScheduleSlots(config, rest);
          console.log(res.summaryVi);
        } else if (sub === 'add') {
          if (!rest) {
            console.error('❌ Thiếu khung giờ cần thêm. VD: pnpm fanpage:cli cron add "20:30:viral-reel"');
            process.exitCode = 1;
            break;
          }
          const res = addScheduleSlot(config, rest);
          console.log(res.summaryVi);
        } else if (sub === 'remove' || sub === 'rm' || sub === 'del' || sub === 'xoa') {
          if (!rest) {
            console.error('❌ Thiếu khung giờ cần xoá. VD: pnpm fanpage:cli cron remove "12:00"');
            process.exitCode = 1;
            break;
          }
          const res = removeScheduleSlot(config, rest);
          console.log(res.summaryVi);
        } else if (sub === 'clear' || sub === 'off') {
          console.log(clearScheduleSlots(config));
        } else if (sub === 'auto') {
          const on = ['on', 'bat', 'true', '1'].includes(rest.toLowerCase());
          const off = ['off', 'tat', 'false', '0'].includes(rest.toLowerCase());
          if (!on && !off) {
            console.log(describeScheduleVi(config));
          } else {
            console.log(setAutoPublishMode(config, on));
          }
        } else {
          console.error(`❌ Lệnh cron không hợp lệ: "${sub}". Dùng: show | set | add | remove | clear | auto on|off`);
          process.exitCode = 1;
        }
        break;
      }

      case 'watch': {
        const sub = args[1];
        if (sub === 'add' && args[2]) {
          const added = await orchestrator.store.addWatchlistSource(
            args[2],
            args.slice(3).join(' ') || args[2],
          );
          console.log(`✅ Đã thêm watchlist: ${added.id} (${added.label})`);
        } else if (sub === 'scan') {
          const created = await orchestrator.scanWatchlistAndCreateDrafts(1, hasFlag(args, 'dub'));
          console.log(`✅ Quét xong: tạo ${created.length} bản nháp Reels mới.`);
          for (const d of created) {
            console.log(`📝 Bản nháp: ${d.id} — ${d.title}`);
            if (shouldNotify) await approvalChannel.sendDraftForApproval(d);
          }
        } else {
          const list = orchestrator.store.listWatchlist();
          console.log(list.length ? JSON.stringify(list, null, 2) : '📭 Watchlist trống.');
        }
        break;
      }

      case 'tiktok-studio': {
        const ttClient = new TikTokClient(config);
        const port = Number(getFlag(args, 'port')) || 4322;
        const bridge = new TikTokStudioBridgeServer(config, ttClient, port);
        const localUrl = await bridge.start();
        console.log(`\n🎵 YUXIVO TIKTOK STUDIO BRIDGE ĐANG CHẠY TẠI ${localUrl}`);
        console.log(`🌐 Mở trình duyệt vào: https://thinhhoang1.github.io/yuxivo-studio/`);
        console.log(`📹 Dùng trang đó để kết nối TikTok OAuth & quay video demo 30s nộp App Review!`);
        console.log(`   (Bấm Ctrl+C để dừng khi xong.)\n`);
        await new Promise<void>((resolve) => {
          process.once('SIGINT', () => resolve());
          process.once('SIGTERM', () => resolve());
        });
        await bridge.close();
        break;
      }

      case 'tiktok-publish': {
        const videoFile = getFlag(args, 'file') || args[1];
        if (!videoFile) {
          console.error('❌ Thiếu đường dẫn video MP4. VD: pnpm exec tsx src/cli.ts tiktok-publish --file data/output/listening-reel-responsive-demo.mp4');
          process.exitCode = 1;
          break;
        }
        const ttClient = new TikTokClient(config);
        const mode = (getFlag(args, 'mode') || config.tiktok.postMode) as TikTokPostMode;
        const privacy = (getFlag(args, 'privacy') || config.tiktok.privacyLevel) as TikTokPrivacyLevel;
        const caption = getFlag(args, 'caption') || 'Học Tiếng Trung cùng Yuxivo #hoctiengtrung #HSK';
        const res = await ttClient.uploadVideo({
          videoPath: path.resolve(videoFile),
          caption,
          mode,
          privacyLevel: privacy,
          pollStatus: true,
        });
        console.log(`🎉 TikTok upload xong (${res.mode}): ${res.status} (publish_id: ${res.publishId})`);
        break;
      }

      default:
        console.error(`❌ Lệnh không hợp lệ: "${cmd}"`);
        printUsage();
        process.exitCode = 1;
    }
  } finally {
    await Promise.race([
      orchestrator.close().catch(() => {}),
      new Promise((r) => setTimeout(r, 8_000)),
    ]);
  }
}

main()
  .then(() => {
    // Ensure one-shot CLI commands (especially CI autopilot) never hang on stray HTTP/Chromium handles
    if (process.argv[2]?.toLowerCase() === 'autopilot') {
      process.exit(process.exitCode ?? 0);
    }
  })
  .catch((err) => {
    console.error(`❌ Lỗi nghiêm trọng: ${(err as Error).message}`);
    process.exit(1);
  });
