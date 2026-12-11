import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI, Modality } from '@google/genai';
import type { BotConfig } from '../config/env.js';
import type { MangaEpisode } from '../core/types.js';
import { YUXIVO_MASCOT_BIBLE } from '../content/ai-generator.js';

export interface PanelArtworkResult {
  panelIndex: number;
  imagePath?: string;
  usedAiImage: boolean;
  providerNote: string;
}

/**
 * Generates consistent AI Manga panel illustrations featuring the Yuxivo Jade Panda mascot.
 * Uses the official brand mascot icon (yuxivo-app-icon.png) as a visual reference when using
 * Gemini native image generation, and gracefully supports Imagen models or vector fallback.
 */
export class MangaArtist {
  private readonly ai: GoogleGenAI | null;
  private mascotRefBase64: string | null = null;
  private geminiImageQuotaExhausted = false;

  constructor(
    private readonly config: BotConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.ai = config.gemini.isConfigured
      ? new GoogleGenAI({ apiKey: config.gemini.apiKey })
      : null;

    if (fs.existsSync(config.paths.mascotIconPath)) {
      this.mascotRefBase64 = fs
        .readFileSync(config.paths.mascotIconPath)
        .toString('base64');
    }
  }

  private async generateViaPollinations(
    scenePromptEn: string,
    panelIndex: number,
    seedBase: number,
    outPath: string,
  ): Promise<PanelArtworkResult | null> {
    if (process.env.FANPAGE_DISABLE_FREE_IMAGE_FALLBACK === 'true') {
      return null;
    }
    const compactPrompt = [
      'cute chibi giant panda mascot named Yuxivo with round white head, black panda ears, sparkling big dark eyes, rosy cheeks, wearing an emerald jade-green hoodie with a small golden bamboo leaf pin',
      scenePromptEn.slice(0, 360),
      'vibrant cel-shaded Japanese web-manga anime illustration, clean crisp ink lines, warm bright colors, no text, no letters, no speech bubbles, no watermark',
    ].join(', ');

    const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(compactPrompt)}?width=768&height=768&nologo=true&enhance=false&seed=${seedBase + panelIndex}`;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 35_000);
      try {
        const res = await this.fetchImpl(url, { signal: controller.signal });
        const contentType = res.headers.get('content-type') || '';
        if (!res.ok || !contentType.startsWith('image/')) {
          return null;
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength < 8_000) return null;
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, buf);
        return {
          panelIndex,
          imagePath: outPath,
          usedAiImage: true,
          providerNote: 'Pollinations AI Manga Art (Free)',
        };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      console.warn(
        `[MangaArtist] Pollinations panel ${panelIndex} skipped: ${(err as Error).message}`,
      );
      return null;
    }
  }

  private async generateSinglePanelImage(
    scenePromptEn: string,
    panelIndex: number,
    seedBase: number,
    outPath: string,
  ): Promise<PanelArtworkResult> {
    const model = this.config.gemini.imageModel;
    const fullPrompt = [
      `Create Panel ${panelIndex} of a 4-panel Japanese/Chinese modern web-manga comic strip.`,
      YUXIVO_MASCOT_BIBLE,
      `SCENE FOR PANEL ${panelIndex}: ${scenePromptEn}`,
      'Composition: Square 1:1 expressive manga frame, leave slight breathing room near the top corner for a speech bubble to be added later.',
      'STRICT REQUIREMENT: ZERO text, ZERO letters, ZERO Hanzi, ZERO speech bubbles, ZERO numbers, ZERO watermarks inside the image.',
    ].join('\n\n');

    if (this.ai && !this.geminiImageQuotaExhausted) {
      // Path A: Imagen models (`imagen-*`)
      if (model.toLowerCase().startsWith('imagen')) {
        try {
          const imgRes = await this.ai.models.generateImages({
            model,
            prompt: fullPrompt,
            config: {
              numberOfImages: 1,
              aspectRatio: '1:1',
              outputMimeType: 'image/png',
            },
          });
          const b64 = imgRes.generatedImages?.[0]?.image?.imageBytes;
          if (b64) {
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, Buffer.from(b64, 'base64'));
            return {
              panelIndex,
              imagePath: outPath,
              usedAiImage: true,
              providerNote: `Imagen (${model})`,
            };
          }
        } catch (err) {
          const msg = (err as Error).message;
          if (/429|RESOURCE_EXHAUSTED|limit:\s*0/i.test(msg)) {
            this.geminiImageQuotaExhausted = true;
          }
          console.warn(`[MangaArtist] Imagen panel ${panelIndex} failed: ${msg.slice(0, 140)}`);
        }
      } else {
        // Path B: Gemini native image generation with Yuxivo Mascot visual reference!
        try {
          const parts: Array<
            | { text: string }
            | { inlineData: { mimeType: string; data: string } }
          > = [];

          if (this.mascotRefBase64) {
            parts.push({
              inlineData: {
                mimeType: 'image/png',
                data: this.mascotRefBase64,
              },
            });
            parts.push({
              text:
                'REFERENCE IMAGE ABOVE: This is the official mascot "Yuxivo" (a cute jade-green themed panda with a golden bamboo leaf emblem). Keep the exact panda mascot face, cute eyes, rosy cheeks, jade-green color theme, and golden bamboo leaf identity in the manga panel below.\n\n' +
                fullPrompt,
            });
          } else {
            parts.push({ text: fullPrompt });
          }

          const response = await this.ai.models.generateContent({
            model,
            contents: [{ role: 'user', parts }],
            config: {
              responseModalities: [Modality.IMAGE, Modality.TEXT],
            },
          });

          const candidates = response.candidates ?? [];
          for (const candidate of candidates) {
            const resParts = candidate.content?.parts ?? [];
            for (const part of resParts) {
              const inline = part.inlineData;
              if (inline?.data && inline.mimeType?.startsWith('image/')) {
                fs.mkdirSync(path.dirname(outPath), { recursive: true });
                fs.writeFileSync(outPath, Buffer.from(inline.data, 'base64'));
                return {
                  panelIndex,
                  imagePath: outPath,
                  usedAiImage: true,
                  providerNote: `Gemini Image (${model}) + Yuxivo Ref`,
                };
              }
            }
          }
        } catch (err) {
          const msg = (err as Error).message;
          if (/429|RESOURCE_EXHAUSTED|limit:\s*0/i.test(msg)) {
            this.geminiImageQuotaExhausted = true;
          }
          console.warn(
            `[MangaArtist] Gemini Image panel ${panelIndex} unavailable (${msg.slice(0, 120)}), switching to free AI Manga renderer`,
          );
        }
      }
    }

    // Path C: Free Pollinations AI Manga Art (works even on Gemini Free Tier!)
    const freeAi = await this.generateViaPollinations(
      scenePromptEn,
      panelIndex,
      seedBase,
      outPath,
    );
    if (freeAi) return freeAi;

    return {
      panelIndex,
      usedAiImage: false,
      providerNote: 'Yuxivo Manga Vector Fallback',
    };
  }

  /**
   * Generates artwork for all 4 panels (2 concurrent requests at a time to stay friendly with RPM limits).
   */
  async illustrateEpisode(
    episode: MangaEpisode,
    episodeDir: string,
  ): Promise<PanelArtworkResult[]> {
    fs.mkdirSync(episodeDir, { recursive: true });
    const results: PanelArtworkResult[] = [];
    const concurrency = 2;
    const seedBase = 1000 + episode.episodeNumber * 37;

    for (let i = 0; i < episode.panels.length; i += concurrency) {
      const batch = episode.panels.slice(i, i + concurrency);
      const batchRes = await Promise.all(
        batch.map((panel) => {
          const outPath = path.join(episodeDir, `panel-${panel.index}.png`);
          return this.generateSinglePanelImage(
            panel.scenePromptEn,
            panel.index,
            seedBase,
            outPath,
          );
        }),
      );
      results.push(...batchRes);
    }

    for (const res of results) {
      const panel = episode.panels.find((p) => p.index === res.panelIndex);
      if (panel) {
        panel.imagePath = res.imagePath;
        panel.usedAiImage = res.usedAiImage;
      }
    }

    return results;
  }
}
