/**
 * Grok's generic tool gate: ACP `session/request_permission`.
 *
 * In Ask mode Grok asks before bash, edits, MCP calls and so on. Each request
 * carries the options Grok is willing to accept (`allow_once`,
 * `allow_always`, `reject_once`, `reject_always`, plus Grok-specific ids such
 * as `allow_always_bash`). We show them verbatim as native Paseo actions so
 * the user picks exactly what Grok offered — the plugin never invents an
 * option and never answers on the user's behalf (Auto/Always-approve are
 * applied by Grok itself at session start, so those sessions simply do not
 * send this request).
 */
import type {
  ProviderPermissionAction,
  ProviderPermissionRequest,
  ProviderPermissionResponse,
} from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";

export interface GrokPermissionOption {
  optionId: string;
  name?: string;
  kind?: string; // allow_once | allow_always | reject_once | reject_always | vendor ids
}

export interface GrokRequestPermissionParams {
  sessionId?: string;
  toolCall?: {
    toolCallId?: string;
    title?: string;
    kind?: string;
    status?: string;
    rawInput?: unknown;
    content?: unknown;
    locations?: unknown;
  };
  options?: GrokPermissionOption[];
}

/** ACP response: the chosen option, or an explicit cancel. Never `{}`. */
export type GrokRequestPermissionResponse =
  | { outcome: { outcome: "selected"; optionId: string } }
  | { outcome: { outcome: "cancelled" } };

const isAllow = (option: GrokPermissionOption): boolean =>
  (option.kind ?? option.optionId).startsWith("allow");

const toJson = (value: unknown): JsonValue | undefined => {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return undefined;
  }
};

export function toPermissionRequest(
  params: GrokRequestPermissionParams,
  permissionId: string,
): { request: ProviderPermissionRequest; optionIds: ReadonlySet<string> } {
  const options = params.options ?? [];
  if (options.length === 0) {
    throw new Error("request_permission carried no options; nothing the user could choose");
  }
  const actions: ProviderPermissionAction[] = options.map((option) => ({
    id: option.optionId,
    label: option.name ?? option.optionId,
    behavior: isAllow(option) ? "allow" : "deny",
    variant:
      option.kind === "allow_once" ? "primary" : isAllow(option) ? "secondary" : "danger",
  }));
  const tool = params.toolCall ?? {};
  const input = toJson(tool.rawInput);
  const request: ProviderPermissionRequest = {
    id: permissionId,
    name: tool.kind ?? "tool",
    kind: "tool",
    title: tool.title ?? "Grok wants to run a tool",
    ...(input !== undefined && typeof input === "object" && input !== null && !Array.isArray(input)
      ? { input: input as Record<string, JsonValue> }
      : {}),
    // The unknown detail requires both halves; there is no output yet.
    detail: { type: "unknown", input: input ?? null, output: null },
    actions,
    metadata: {
      ...(tool.toolCallId ? { toolCallId: tool.toolCallId } : {}),
      ...(tool.kind ? { toolKind: tool.kind } : {}),
    },
  };
  return { request, optionIds: new Set(options.map((o) => o.optionId)) };
}

/**
 * Map the user's decision back onto one of Grok's own option ids.
 *
 * - allow/deny with a `selectedActionId` Grok offered → that option.
 * - allow without a selection → the single `allow_once`-kind option if there is
 *   exactly one; otherwise refuse to guess (throw) — "allow" must never widen
 *   into `allow_always` on its own.
 * - deny without a selection → cancelled (Grok treats it as a rejection of
 *   this call only).
 */
export function toGrokResponse(
  response: ProviderPermissionResponse,
  options: readonly GrokPermissionOption[],
): GrokRequestPermissionResponse {
  const ids = new Set(options.map((o) => o.optionId));
  const chosen = response.selectedActionId;
  if (chosen !== undefined) {
    if (!ids.has(chosen)) throw new Error(`Unknown permission option: ${chosen}`);
    const option = options.find((o) => o.optionId === chosen)!;
    if (response.behavior === "allow" && !isAllow(option)) {
      throw new Error(`Allow decision cannot select a rejecting option: ${chosen}`);
    }
    if (response.behavior === "deny" && isAllow(option)) {
      throw new Error(`Deny decision cannot select an allowing option: ${chosen}`);
    }
    return { outcome: { outcome: "selected", optionId: chosen } };
  }
  if (response.behavior === "deny") return { outcome: { outcome: "cancelled" } };
  const once = options.filter((o) => (o.kind ?? o.optionId) === "allow_once");
  if (once.length === 1) return { outcome: { outcome: "selected", optionId: once[0].optionId } };
  throw new Error("Allow without a selected option is ambiguous for this request");
}

/**
 * Apply only an exact MCP grant and only the one-call option offered by Grok.
 *
 * Grok routes MCP calls through its `use_tool` tool. On 1.0.46 the request
 * carries `kind: "other"` and `rawInput: { variant: "UseTool", tool_name,
 * tool_input }` (tools/compat-smoke.ts capture). `tool_name` is the tool Grok
 * will run, so it is the only identity checked. The title and the tool's own
 * arguments are display or model text and never match a grant; any other
 * shape falls back to a normal approval card.
 */
export function preapprovedOption(
  params: GrokRequestPermissionParams,
  grants: readonly { kind: "mcp"; server: string; tool: string }[],
): string | undefined {
  const tool = params.toolCall;
  if (!tool || (tool.kind !== "other" && tool.kind !== "mcp")) return;
  const raw = tool.rawInput;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const { variant, tool_name: name } = raw as Record<string, unknown>;
  if (variant !== "UseTool" || typeof name !== "string") return;
  if (!grants.some(g => g.kind === "mcp" && `${g.server}__${g.tool}` === name)) return;
  return params.options?.find(o => (o.kind ?? o.optionId) === "allow_once")?.optionId;
}
