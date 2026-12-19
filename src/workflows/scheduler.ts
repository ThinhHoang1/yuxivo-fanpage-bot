import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { YuxivoSocialAgent } from '../agent/social-agent.js';
import type { ApprovalChannel } from '../channels/approval-channel.js';
import type { BotConfig } from '../config/env.js';
import type { PostDraft } from '../core/types.js';
import { reloadScheduleFromEnv } from './cron-manager.js';
import type { FanpageOrchestrator } from './orchestrator.js';

export function getZonedClockParts(
  date: Date,
  timeZone: string,
): { dateKey: string; hour: number; minute: number } {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  const hourNum = Number(get('hour')) % 24;
  return {
    dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    hour: hourNum,
    minute: Number(get('minute')),
  };
}

/**
 * Computes the next golden posting timestamp (at least 15 minutes from now)
 * based on configured daily slots in the target timezone (default Asia/Ho_Chi_Minh = UTC+7).
 */
export function computeNextGoldenSlotIso(
  slots: Array<{ hour: number; minute: number }>,
  now = new Date(),
  utcOffsetHours = 7,
): string {
  const sorted =
    slots.length > 0
      ? [...slots].sort((a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute))
      : [
          { hour: 8, minute: 0 },
          { hour: 12, minute: 0 },
          { hour: 19, minute: 30 },
        ];

  const offsetMs = utcOffsetHours * 60 * 60 * 1000;
  const minTargetMs = now.getTime() + 15 * 60 * 1000;
  const localNow = new Date(now.getTime() + offsetMs);

  for (let dayOffset = 0; dayOffset <= 2; dayOffset++) {
    for (const slot of sorted) {
      const candidateUtcMs =
        Date.UTC(
          localNow.getUTCFullYear(),
          localNow.getUTCMonth(),
          localNow.getUTCDate() + dayOffset,
          slot.hour,
          slot.minute,
          0,
        ) - offsetMs;
      if (candidateUtcMs >= minTargetMs) {
        return new Date(candidateUtcMs).toISOString();
      }
    }
  }

  return new Date(now.getTime() + 2 * 60 * 60 * 1000).toISOString();
}

/**
 * Lightweight Asia/Ho_Chi_Minh timezone scheduler that runs alongside the Telegram Bot:
 * - Generates daily drafts at configured golden slots (e.g. 08:00 Manga Yuxivo, 12:00 Quiz, 19:30 Vocab)
 * - Pushes every generated draft straight to Telegram for one-tap human approval
 * - Periodically scans Chinese video watchlist sources
 */
export class FanpageScheduler {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private lastWatchlistScanMs = 0;
  private readonly failedSlotKeys = new Set<string>();
  private bootDistMtimeMs = 0;
  private autoRestartTriggered = false;

  constructor(
    private readonly config: BotConfig,
    private readonly orchestrator: FanpageOrchestrator,
    private readonly agent: YuxivoSocialAgent,
    private readonly approvalChannel?: ApprovalChannel,
  ) {}

  private readLatestDistMtimeMs(): number {
    const files = [
      path.join(this.config.paths.repoRoot, 'dist', 'workflows', 'orchestrator.js'),
      path.join(this.config.paths.repoRoot, 'dist', 'zalo', 'zalo-bot.js'),
      path.join(this.config.paths.repoRoot, 'dist', 'tiktok', 'tiktok-studio-server.js'),
      path.join(this.config.paths.repoRoot, 'dist', 'cli.js'),
    ];
    let latest = 0;
    for (const f of files) {
      try {
        if (fs.existsSync(f)) {
          latest = Math.max(latest, fs.statSync(f).mtimeMs);
        }
      } catch {
        // ignore transient file locks during tsc build
      }
    }
    return latest;
  }

  private checkDistRebuildAndAutoRestart(): boolean {
    if (process.env.VITEST || this.autoRestartTriggered || this.bootDistMtimeMs <= 0) return false;
    const latest = this.readLatestDistMtimeMs();
    // Wait until build has settled (mtime newer than boot by >2s and older than 4s so tsc finished writing)
    if (latest > this.bootDistMtimeMs + 2000 && Date.now() - latest > 4000) {
      const scriptPath = path.join(
        this.config.paths.repoRoot,
        'scripts',
        'restart-bot-detached.ps1',
      );
      if (fs.existsSync(scriptPath)) {
        this.autoRestartTriggered = true;
        console.log('🔄 [Scheduler] Phát hiện bản build dist/ mới -> tự động khởi động lại bot 24/7!');
        // Launch via Win32_Process.Create so the helper escapes Task Scheduler's Job Object and survives node.exe exit
        const escapedScript = scriptPath.replace(/'/g, "''");
        const wmiCmd = `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${escapedScript}"' } | Out-Null`;
        const child = spawn(
          'powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', wmiCmd],
          {
            cwd: this.config.paths.repoRoot,
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          },
        );
        child.unref();
        return true;
      }
    }
    return false;
  }

  start(): void {
    if (this.timer) return;
    this.bootDistMtimeMs = this.readLatestDistMtimeMs();
    console.log(
      `⏰ Scheduler đang chạy (${this.config.scheduler.timezone}) — Khung giờ tạo bài tự động: ${
        this.config.scheduler.dailySlots.map((s) => s.raw).join(', ') || '(trống)'
      }`,
    );
    this.timer = setInterval(() => {
      void this.tick();
    }, 30_000);
    void this.tick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(now = new Date()): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      // Auto-restart seamlessly into fresh dist/ if code was rebuilt while bot was running!
      if (this.checkDistRebuildAndAutoRestart()) return;
      // Hot-reload cronjob slots & auto-publish flag in case user changed them via Zalo chat or CLI
      reloadScheduleFromEnv(this.config);
      const { dateKey, hour, minute } = getZonedClockParts(
        now,
        this.config.scheduler.timezone,
      );

      for (const slot of this.config.scheduler.dailySlots) {
        const slotKey = `${dateKey}#${slot.raw}`;
        if (this.orchestrator.store.hasSlotRun(slotKey)) continue;
        if (this.failedSlotKeys.has(slotKey)) continue;

        const nowMins = hour * 60 + minute;
        const slotMins = slot.hour * 60 + slot.minute;
        // Fire within a 15-minute window after scheduled minute so missed ticks aren't skipped
        if (nowMins < slotMins || nowMins > slotMins + 15) continue;

        console.log(`⏰ [Scheduler] Kích hoạt khung giờ ${slot.raw} (${dateKey})...`);
        let draft: PostDraft | undefined;

        try {
          if (slot.format === 'agent') {
            const res = await this.agent.run(
              `Tới khung giờ vàng ${slot.hour}:${String(slot.minute).padStart(2, '0')}! Hãy xem lịch sử gần đây và tự tạo 1 bài đăng cuốn hút nhất (ưu tiên Manga linh vật Yuxivo nếu gần đây chưa có) cho Fanpage.`,
            );
            draft = res.createdDrafts[0];
          } else if (slot.format === 'manga') {
            draft = await this.orchestrator.createMangaDraft();
          } else if (slot.format === 'vocab') {
            draft = await this.orchestrator.createVocabDraft();
          } else if (slot.format === 'grammar') {
            draft = await this.orchestrator.createGrammarDraft();
          } else if (slot.format === 'quiz') {
            draft = await this.orchestrator.createQuizDraft();
          } else if (slot.format === 'vocab-reel') {
            draft = await this.orchestrator.createVocabReelDraft();
          } else if (slot.format === 'vocab-meme-reel') {
            draft = await this.orchestrator.createVocabMemeReelDraft();
          } else if (slot.format === 'listening-reel') {
            draft = await this.orchestrator.createListeningReelDraft();
          } else if (slot.format === 'story-reel') {
            draft = await this.orchestrator.createStoryPodcastReelDraft();
          } else if (slot.format === 'motivation-reel') {
            draft = await this.orchestrator.createStoryPodcastReelDraft({
              topicHint: 'motivation',
            });
          } else if (slot.format === 'slang-trap') {
            draft = await this.orchestrator.createSlangTrapDraft();
          } else if (slot.format === 'hanzi-story') {
            draft = await this.orchestrator.createHanziStoryDraft();
          } else if (slot.format === 'native-reel') {
            draft = await this.orchestrator.createNativeVsTextbookReelDraft();
          } else if (slot.format === 'reflex-reel') {
            draft = await this.orchestrator.createReflexChallengeReelDraft();
          } else if (slot.format === 'viral-reel') {
            draft = await this.orchestrator.createViralChineseReelDraft();
          }
        } catch (slotErr) {
          this.failedSlotKeys.add(slotKey);
          const errMsg = (slotErr as Error).message || 'Lỗi không xác định';
          console.error(`❌ [Scheduler] Khung giờ ${slot.raw} thất bại: ${errMsg}`);
          if (this.approvalChannel && this.approvalChannel.isConfigured()) {
            await this.approvalChannel
              .broadcastText(
                [
                  `⚠️ Lịch tự động ${slot.raw} tạm lỗi nên chưa xuất bài được:`,
                  errMsg.slice(0, 350),
                  `👉 Bạn có thể nhắn "tạo video viral" (kèm chủ đề) hoặc gửi file MP4 thẳng vào đây để bot dựng bù ngay nhé!`,
                ].join('\n'),
              )
              .catch(() => {});
          }
          continue;
        }

        if (draft) {
          await this.orchestrator.store.markSlotRun(slotKey, draft.id);
          if (
            this.config.scheduler.autoPublishScheduled &&
            this.config.facebook.isConfigured
          ) {
            try {
              const { result } = await this.orchestrator.publishDraft(draft.id);
              console.log(
                `🚀 [Scheduler Auto-Publish] Đã tự đăng thẳng lên Facebook: ${draft.title} -> ${result.permalink}`,
              );
              if (this.approvalChannel && this.approvalChannel.isConfigured()) {
                await this.approvalChannel.broadcastText(
                  [
                    `🚀 TỰ ĐỘNG ĐĂNG THÀNH CÔNG (${slot.raw})`,
                    `🏷️ ${draft.title}`,
                    `🔗 Link bài trên Fanpage: ${result.permalink}`,
                    `🆔 Post ID: ${result.postId}`,
                  ].join('\n'),
                );
              }
            } catch (pubErr) {
              console.error(
                `❌ [Scheduler Auto-Publish] Lỗi tự đăng, chuyển về duyệt Zalo: ${(pubErr as Error).message}`,
              );
              if (this.approvalChannel && this.approvalChannel.isConfigured()) {
                await this.approvalChannel.sendDraftForApproval(draft);
              }
            }
          } else {
            if (this.approvalChannel && this.approvalChannel.isConfigured()) {
              await this.approvalChannel.sendDraftForApproval(draft);
            }
            console.log(`✅ [Scheduler] Đã tạo & gửi duyệt: ${draft.title} (${draft.id})`);
          }
        }
      }

      // Scan Chinese video watchlist every 6 hours if configured
      const sixHoursMs = 6 * 60 * 60 * 1000;
      if (
        this.orchestrator.store.listWatchlist().length > 0 &&
        Date.now() - this.lastWatchlistScanMs > sixHoursMs
      ) {
        this.lastWatchlistScanMs = Date.now();
        const reelDrafts = await this.orchestrator.scanWatchlistAndCreateDrafts(1);
        for (const d of reelDrafts) {
          if (this.approvalChannel && this.approvalChannel.isConfigured()) {
            await this.approvalChannel.sendDraftForApproval(d);
          }
        }
      }
    } catch (err) {
      console.error(`[Scheduler] Lỗi tick: ${(err as Error).message}`);
    } finally {
      this.busy = false;
    }
  }
}
