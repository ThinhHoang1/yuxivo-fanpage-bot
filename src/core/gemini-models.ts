/**
 * Shared Gemini model fallback chain & in-memory daily-quota circuit breaker.
 *
 * Free-tier Gemini API enforces independent per-model daily limits (~20 RPD/model).
 * Rotating across all live-verified active models gives 8x capacity (~160 RPD) and
 * immediately skips daily-exhausted models in 0ms instead of burning retry loops.
 */

export const GEMINI_ACTIVE_FALLBACK_MODELS = [
  'gemini-3.8-flash',
  'gemini-4-hydrogen',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3-flash-preview',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-2.5-flash',
] as const;

const DEFAULT_DAILY_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes
const exhaustedUntilByModel = new Map<string, number>();

/**
 * Returns true when a Gemini API error indicates daily/free-tier quota exhaustion
 * (where retrying the same model seconds later is guaranteed to fail again).
 */
export function isDailyQuotaExhaustedError(errorMessage: string): boolean {
  const msg = errorMessage || '';
  if (!/429|RESOURCE_EXHAUSTED|quota/i.test(msg)) return false;
  return (
    /requests per day|GenerateRequestsPerDay|free_tier_requests|limit:\s*0\b|Please retry in \d+h/i.test(
      msg,
    ) || /You exceeded your current quota/i.test(msg)
  );
}

/**
 * Returns true when an error is a short transient spike (503/network/short per-minute 429)
 * worth retrying after a brief backoff.
 */
export function isTransientGeminiError(errorMessage: string): boolean {
  const msg = errorMessage || '';
  if (isDailyQuotaExhaustedError(msg)) return false;
  return /503|UNAVAILABLE|overloaded|ETIMEDOUT|ECONNRESET|429/i.test(msg);
}

export function markModelQuotaExhausted(
  model: string,
  cooldownMs = DEFAULT_DAILY_COOLDOWN_MS,
  nowMs = Date.now(),
): void {
  exhaustedUntilByModel.set(model, nowMs + Math.max(1000, cooldownMs));
}

export function isModelInQuotaCooldown(model: string, nowMs = Date.now()): boolean {
  const until = exhaustedUntilByModel.get(model);
  if (!until) return false;
  if (nowMs >= until) {
    exhaustedUntilByModel.delete(model);
    return false;
  }
  return true;
}

export function clearGeminiQuotaCooldowns(): void {
  exhaustedUntilByModel.clear();
}

/**
 * Builds the ordered deduplicated candidate model list starting from `primaryModel`,
 * placing non-cooled-down models first so exhausted models are skipped in 0ms.
 * If every model is currently cooled down, returns the full chain once as a probe.
 */
export function getOrderedGeminiModels(primaryModel?: string, nowMs = Date.now()): string[] {
  const fullChain = [
    ...new Set([
      ...(primaryModel?.trim() ? [primaryModel.trim()] : []),
      ...GEMINI_ACTIVE_FALLBACK_MODELS,
    ]),
  ];
  const ready = fullChain.filter((m) => !isModelInQuotaCooldown(m, nowMs));
  return ready.length > 0 ? ready : fullChain;
}
