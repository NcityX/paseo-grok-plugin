import type { ProviderCommand } from "@getpaseo/plugin/server/provider";

/**
 * ACP `availableCommands` entry as Grok 1.0.34 sends it, both in the
 * `initialize` reply and in `available_commands_update` notifications
 * (fixtures/initialize.response.json).
 */
export interface GrokAvailableCommand {
  name: string;
  description?: string;
  input?: { hint?: string } | null;
}

/**
 * Commands Grok advertises but the plugin keeps out of the composer.
 *
 * Permission commands use the composer mode selector instead, so changes
 * are session-scoped and read back before Paseo publishes the new state.
 */
const HIDDEN_COMMANDS: ReadonlySet<string> = new Set(["always-approve", "yolo", "auto"]);

/** Map Grok's command list to Paseo's composer shape, dropping hidden ones. */
export function toProviderCommands(raw: unknown): ProviderCommand[] {
  if (!Array.isArray(raw)) return [];
  const commands: ProviderCommand[] = [];
  for (const entry of raw as GrokAvailableCommand[]) {
    if (!entry || typeof entry.name !== "string" || entry.name.length === 0) continue;
    if (HIDDEN_COMMANDS.has(entry.name)) continue;
    const hint = entry.input?.hint;
    commands.push({
      name: entry.name,
      description: typeof entry.description === "string" ? entry.description : "",
      ...(typeof hint === "string" && hint.length > 0 ? { argumentHint: hint } : {}),
    });
  }
  return commands;
}

/**
 * Commands rewritten before they reach Grok.
 *
 * Over ACP `/context` completes the turn with no output at all: the TUI draws
 * its context overlay client-side (probe 2026-09-19, Grok 1.0.34). `/session-info`
 * answers as a host turn with model, turn count and context used/max, which is
 * what the composer entry promises.
 */
const COMMAND_ALIASES: Readonly<Record<string, string>> = { context: "session-info" };

/** The prompt text Grok receives for a composer command. */
export function commandPromptText(name: string, args: string): string {
  const target = COMMAND_ALIASES[name] ?? name;
  return `/${target} ${args}`.trim();
}

/**
 * `/compact` on a session with no completed turn never returns over ACP
 * (probe 2026-09-19: no notification, no result, killed after 30 s); after one
 * real turn it completes with an `auto_compact_completed` notification.
 */
export function isCompactCommand(text: string): boolean {
  return /^\/compact(\s|$)/.test(text);
}

/**
 * Whether a prompt result came from the model rather than a host turn.
 *
 * Host turns (`/session-info`, `/hooks-list`, ...) return `_meta.totalTokens: 0`
 * and no usage; a model turn reports tokens. Only model turns give `/compact`
 * something to work on (live 2026-09-19: `/session-info` then `/compact` hung
 * exactly like an empty session).
 */
export function isModelTurn(meta: unknown): boolean {
  if (!meta || typeof meta !== "object") return false;
  const m = meta as { totalTokens?: unknown; inputTokens?: unknown; usage?: { totalTokens?: unknown; inputTokens?: unknown } };
  const candidates = [m.totalTokens, m.inputTokens, m.usage?.totalTokens, m.usage?.inputTokens];
  return candidates.some((v) => typeof v === "number" && v > 0);
}
