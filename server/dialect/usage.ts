/**
 * Translates Grok's usage numbers into Paseo's `ProviderUsage`.
 *
 * Verified live: usage arrives on the `session/prompt` RESULT under
 * `_meta.usage`, not as a streamed `usage_update` — that discriminant exists
 * in Grok's enum but was never observed firing, so it is a secondary source
 * at most. The caller decides which frame this was read from; this module
 * only maps the numbers once they've been pulled out of one.
 *
 * Unknown must stay unknown. A field Grok did not send is omitted from the
 * result rather than defaulted to 0 — a fabricated zero reads as "used
 * nothing" and fails QA. If nothing usable came through at all, `undefined`
 * is returned instead of a zero-filled object.
 *
 * On CLI 1.0.40 a multi-call turn (plan mode) puts the summed turn total in
 * `_meta.usage.totalTokens` and the last call's context size in
 * `_meta.totalTokens`. The caller passes that outer figure as
 * `contextWindowTokens` so the window is not the sum of every model call.
 * CLI 1.0.44 documents 1e10 costUsdTicks per USD.
 *
 * Grok's `inputTokens` includes the cache buckets; Paseo's `inputTokens`
 * (as filled by its Claude provider) is the uncached remainder, so the cache
 * read/creation figures are subtracted before the number leaves this module.
 */
import type { ProviderUsage } from "@getpaseo/plugin/server/provider";
import type { GrokUsageUpdate } from "../../shared/contracts";

export function toProviderUsage(
  grokUsage: GrokUsageUpdate | undefined,
  contextWindowMaxTokens?: number,
  contextWindowTokens?: number,
): ProviderUsage | undefined {
  grokUsage ??= {};

  const usage: ProviderUsage = {};
  const valid = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
  let hasUsageData = false;

  // CLI 1.0.40 reports cache reads as `cachedReadTokens`. Older payloads only
  // had `cachedWriteTokens`. Either one maps to Paseo's cached-input field;
  // a read figure wins when both arrive.
  const cached =
    valid(grokUsage.cachedReadTokens) ? grokUsage.cachedReadTokens : grokUsage.cachedWriteTokens;
  if (valid(grokUsage.inputTokens)) {
    // Grok's ACP `inputTokens` is the FULL prompt sum, cache buckets included
    // (CLI headless doc). Paseo's Claude provider reports Anthropic's uncached
    // `input_tokens` under the same field, so the cache buckets are removed
    // here to keep Grok and Claude tabs comparable. Unknown stays unknown: with
    // no cache figure at all the number passes through unchanged.
    const creation = valid(grokUsage.cacheCreationTokens) ? grokUsage.cacheCreationTokens : 0;
    const read = valid(cached) ? cached : 0;
    usage.inputTokens = Math.max(0, grokUsage.inputTokens - read - creation);
    hasUsageData = true;
  }
  if (valid(grokUsage.outputTokens)) {
    usage.outputTokens = grokUsage.outputTokens;
    hasUsageData = true;
  }
  if (valid(cached)) {
    usage.cachedInputTokens = cached;
    hasUsageData = true;
  }
  // Context usage legitimately drops after a compaction, so this is a plain
  // passthrough — never clamped or ratcheted against a prior value. The outer
  // prompt-result total is the window; the usage object's total is the
  // fallback for payloads that only have the one number.
  const windowUsed = valid(contextWindowTokens) ? contextWindowTokens : grokUsage.totalTokens;
  if (valid(windowUsed)) {
    usage.contextWindowUsedTokens = windowUsed;
    hasUsageData = true;
  }

  if (valid(grokUsage.costUsdTicks)) {
    usage.totalCostUsd = grokUsage.costUsdTicks / 1e10;
    hasUsageData = true;
  }

  // A bare context-window ceiling with no actual usage numbers from Grok is
  // not a usable usage report, so the max is only attached once real data
  // has already justified returning an object at all.
  if (!hasUsageData) return undefined;
  if (valid(contextWindowMaxTokens)) usage.contextWindowMaxTokens = contextWindowMaxTokens;

  return usage;
}
