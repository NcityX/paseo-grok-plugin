/**
 * Translates Grok's compaction lifecycle into a Paseo timeline item.
 *
 * Grok reports compaction as `session/update` notifications carrying a
 * `sessionUpdate` discriminant — never as its own RPC method. Paseo's
 * built-in `compaction` timeline item only models `status: "loading" |
 * "completed"`, which cannot represent `failed`/`cancelled`, so every state
 * is instead carried as a generic `plugin` timeline item. All four states of
 * one compaction share `compactionTimelineId(turnId)`, so the row updates in
 * place instead of Paseo appending a new one per state.
 */
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import {
  COMPACTION_TIMELINE_KIND,
  COMPACTION_UPDATES,
  compactionTimelineId,
  type CompactionState,
} from "../../shared/contracts";

/**
 * Context the dialect layer needs but that never rides on the wire frame
 * itself: Grok's `session/update` carries no turn id, so whatever tracks the
 * active turn (the connector/session layer) must supply it.
 */
export interface CompactionTimelineContext {
  pluginId: string;
  turnId: string;
}

/**
 * Only the fields actually observed for each state are read here; anything
 * else present on the frame is ignored rather than guessed at.
 */
interface GrokCompactionFields {
  sessionUpdate?: unknown;
  tokens_used?: unknown;
  context_window?: unknown;
  percentage?: unknown;
  tokens_before?: unknown;
  tokens_after?: unknown;
  summary_preview?: unknown;
}

const isCompactionState = (
  sessionUpdate: string,
): sessionUpdate is keyof typeof COMPACTION_UPDATES =>
  Object.prototype.hasOwnProperty.call(COMPACTION_UPDATES, sessionUpdate);

/**
 * `update` is whatever arrived on the wire, untyped — an unfamiliar event
 * (including Grok's own `auto_continue_completed`, and `compaction_checkpoint`,
 * which is an on-disk record that should never reach the wire at all) is a
 * diagnostic, not a broken session, so this returns `undefined` rather than
 * throwing for anything it does not recognise.
 */
export function toTimelineItem(
  update: unknown,
  ctx: CompactionTimelineContext,
): ProviderTimelineItem | undefined {
  try {
    if (update === null || typeof update !== "object") return undefined;
    const fields = update as GrokCompactionFields;
    if (typeof fields.sessionUpdate !== "string") return undefined;
    if (!isCompactionState(fields.sessionUpdate)) return undefined;

    const state: CompactionState = COMPACTION_UPDATES[fields.sessionUpdate];

    const data: Record<string, JsonValue> = { state };
    if (typeof fields.tokens_used === "number") data.tokensUsed = fields.tokens_used;
    if (typeof fields.context_window === "number") data.contextWindow = fields.context_window;
    if (typeof fields.percentage === "number") data.percentage = fields.percentage;
    if (typeof fields.tokens_before === "number") data.tokensBefore = fields.tokens_before;
    if (typeof fields.tokens_after === "number") data.tokensAfter = fields.tokens_after;
    if (typeof fields.summary_preview === "string") data.summaryPreview = fields.summary_preview;

    return {
      type: "plugin",
      id: compactionTimelineId(ctx.turnId),
      pluginId: ctx.pluginId,
      kind: COMPACTION_TIMELINE_KIND,
      version: 1,
      data,
    };
  } catch {
    return undefined;
  }
}

/**
 * Context size at which a finished turn suggests `/compact` (2026-10-08 audit,
 * docs/limitations.md). Grok's cache does not get more expensive with idle
 * time, so the hint is size-based only; whether the next request starts a new
 * task is the user's call, so the plugin never sends `/compact` itself. Above
 * the user's `auto_compact_threshold_percent` Grok compacts on its own.
 */
export const COMPACT_HINT_TOKENS = 100_000;

export function compactHintNotice(usedTokens: number): {
  id: string; severity: "info"; title: string; description: string;
} {
  const k = Math.round(usedTokens / 1000);
  return {
    id: "grok-plugin.compact-hint",
    severity: "info",
    title: `Context ${k}k tokens`,
    description:
      "Every model call re-reads this context. If the next request starts a new task, send " +
      "`/compact keep: goal, decisions, files, next step` first.",
  };
}
