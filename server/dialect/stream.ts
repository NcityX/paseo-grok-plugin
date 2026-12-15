/**
 * Grok's streaming `session/update` frames -> Paseo timeline items.
 *
 * Grok streams an answer as a run of `agent_message_chunk` frames, each
 * carrying a fragment. Paseo's timeline is item-based, not chunk-based, and
 * re-sending an item with the same `id` REPLACES the earlier row. So chunks are
 * accumulated per turn and re-emitted as one growing item — emitting each chunk
 * under a fresh id would stack a separate row per fragment instead of showing
 * one message that fills in.
 */
import type { ProviderTimelineItem, ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";

export type StreamKind = "assistant" | "reasoning";

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (content && typeof content === "object") {
    const record = content as { text?: unknown; type?: unknown };
    if (typeof record.text === "string") return record.text;
  }
  return "";
};

/**
 * Accumulates streamed text per timeline item id.
 *
 * Kept outside the session object so it can be reset per turn without
 * disturbing anything else, and unit-tested on its own.
 */
export class StreamAccumulator {
  #buffers = new Map<string, string>();

  /** Append a chunk and return the full text so far for that item. */
  append(id: string, chunk: string): string {
    const next = (this.#buffers.get(id) ?? "") + chunk;
    this.#buffers.set(id, next);
    return next;
  }

  reset(): void {
    this.#buffers.clear();
  }
}

export interface StreamContext {
  /** Stable per-turn identity; all chunks of one turn share it. */
  turnId: string;
  accumulator: StreamAccumulator;
}

/**
 * Convert one `session/update` payload into a timeline item, or `undefined`
 * when the update is not a streaming one. Unknown discriminants are ignored
 * rather than thrown on — an unfamiliar frame must not break the session.
 */
export function toTimelineItem(
  update: Record<string, unknown>,
  ctx: StreamContext,
): ProviderTimelineItem | undefined {
  const kind = update.sessionUpdate;

  if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
    const chunk = textOf(update.content);
    if (!chunk) return undefined;

    const isThought = kind === "agent_thought_chunk";
    const id = `grok.${isThought ? "reasoning" : "message"}:${ctx.turnId}`;
    const text = ctx.accumulator.append(id, chunk);

    return isThought ? { id, type: "reasoning", text } : { id, type: "assistant_message", text };
  }

  if (kind === "tool_call" || kind === "tool_call_update") {
    return toToolCallItem(update);
  }

  return undefined;
}

const TERMINAL_STATUS: Record<string, "completed" | "failed" | "canceled"> = {
  completed: "completed",
  failed: "failed",
  error: "failed",
  cancelled: "canceled",
  canceled: "canceled",
};

function toToolCallItem(update: Record<string, unknown>): ProviderTimelineItem | undefined {
  const callId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
  if (!callId) return undefined;

  const name = typeof update.title === "string" ? update.title : (update.kind as string) ?? "tool";
  const rawStatus = typeof update.status === "string" ? update.status : "";
  const settled = TERMINAL_STATUS[rawStatus];

  // Grok's per-tool payloads vary; rather than guess a typed variant and get it
  // wrong, hand Paseo the generic detail and let it render the raw input/output.
  const detail: ProviderToolCallDetail = {
    type: "unknown",
    input: (update.rawInput as JsonValue) ?? null,
    output: (update.rawOutput as JsonValue) ?? null,
  };

  const base = { id: `grok.tool:${callId}`, callId, name, detail };

  if (settled === "failed") {
    return { ...base, type: "tool_call", status: "failed", error: (update.rawOutput as JsonValue) ?? null };
  }
  return {
    ...base,
    type: "tool_call",
    status: settled ?? "running",
    error: null,
  };
}
