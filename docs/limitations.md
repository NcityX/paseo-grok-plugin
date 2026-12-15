# Limitations

## Question Card: Multi-Select Adapter and Per-Question Skip

Paseo's native card accepts one string per question. For Grok multi-select questions the plugin renders one Include / Do not include row per option, plus an optional free-text row. Selected labels are combined into the original question's string answer. Each normal question also has a collision-safe Skip option; skipped answers are omitted from the reply. If every question is skipped, the whole request is cancelled. This works with the existing native card on desktop and mobile without pretending that the host supports checkbox arrays.

## Usage: Session Window; Account Usage Comes From Paseo

Session context is still only `contextWindowUsedTokens` / `contextWindowMaxTokens` from `ProviderUsage`. Account usage is Paseo's built-in Grok usage source (Paseo 0.11+). It reads the same `~/.grok/auth.json` login and the same billing endpoint, and reports the credit window (for example weekly percent used and reset time). The plugin's own usage panel was removed: on 2026-10-07 both showed the same weekly credit window and reset time, and the extra on-demand and prepaid fields the panel added were all zero.

The built-in source answers only the account-wide scope, so Grok usage is not linked to individual `grok-plugin` tabs. Hosts older than Paseo 0.11 were not checked for an equivalent view.

On CLI 1.0.40 the context window is the prompt result's `_meta.totalTokens` (the last model call). `_meta.usage.totalTokens` is the sum across every call in the turn, so a plan turn must not use it as the window. `cachedReadTokens` maps to cached input. `costUsdTicks` maps to `totalCostUsd` at 1e10 ticks per USD (CLI 1.0.44 headless doc).

Grok's ACP `_meta.usage.inputTokens` is the full prompt sum including cache reads (CLI headless doc, 1.0.46). Paseo's Claude provider fills `inputTokens` with Anthropic's uncached `input_tokens`, so the plugin now reports `inputTokens − cachedReadTokens − cacheCreationTokens` (clamped at 0) and keeps the cache reads in `cachedInputTokens`. `grok usage <id>` returns the same full-sum shape (checked 2026-10-08 against the session ledger), so the sessions panel applies the same subtraction. Paseo's own ACP provider still passes the full figure through.

Prompt caching stays intact across turns in plugin sessions: `_meta.rules`, `mcpServers`, and permission metadata are sent once on `session/new`, and earlier messages are never rewritten. In long tool-heavy turns, spend is typically driven by repeated cached reads of large contexts rather than cache misses. `grok-4.7` defaults to a 256k context window with auto-compaction at 80% (~205k), and requests at or above 200k are billed at a higher tier, so lowering `[session] auto_compact_threshold_percent` (for example to 60) and avoiding the 500k window option in `~/.grok/config.toml` are the main cost-control levers (configured in Grok CLI, not in this plugin). Below that ceiling, the plugin shows a one-time notice when a turn ends at 100k tokens or more (`grok-plugin.compact-hint`) so you can decide whether to run `/compact` before continuing. Idle time is not used as a compaction trigger, as Grok does not charge for cache writes or drop cache hits after long idle gaps.

## Images

The plugin advertises `prompt.image`. CLI 1.0.70 sets `promptCapabilities.image` to true (checked 2026-10-27); earlier builds such as 1.0.40 reported false. An image is sent only when that process's initialize says so. Otherwise the turn fails before it starts, and the image is not rewritten as text. Other non-text attachments that have no prompt block still fail the turn. Mid-turn steering (`prompt.steer`) stays text-only even when a normal prompt accepts images.

## Compaction: Use Generic Plugin Timeline Item

Native `compaction` timeline item supports only 2 states: `status: "loading" | "completed"`. Since `failed` and `cancelled` states cannot be expressed in type, the plugin implements 4 states using the `{type:"plugin", id, pluginId, kind, version, data}` generic item.

## Permission Mode

Permission mode is independent per session. Each session owns a separate Grok process with `--no-leader`; live changes are addressed to its native session ID. See the verified behavior and readback limitations below.

## Slash Commands: `/context` Aliased, `/compact` Guarded, `/always-approve` Hidden

Grok advertises its slash commands over ACP (`initialize` `_meta.availableCommands`, then `available_commands_update`; the live list also includes every installed skill). The plugin forwards them as Paseo provider commands and sends a chosen command to Grok as `/name args` text. Probed on Grok 1.0.34 (2026-09-19, `tools/command-probe.mjs`):

- `/context` completes the turn with no output; the TUI draws that overlay itself. The plugin sends `/session-info` instead, which answers with model, turn count and context used/max.
- `/compact` on a session where the model has not replied yet never returns (no notification, no result); host turns such as `/session-info` do not count. The plugin answers such a `/compact` with an info notice and completes the turn without contacting Grok. After one model turn, or on a resumed session, `/compact` goes through (about 15 s on a short conversation, longer on a long one) and ends with an `auto_compact_completed` row.
- `/always-approve` is filtered out: it would change the permission mode mid-session while the Paseo tab keeps showing the mode chosen at start.
- Paseo gives built-in and plugin slash commands precedence over provider commands, so a Grok command whose name collides with one of those is not offered.
- `/deep-research`, `/workflow` and `/goal` run multi-agent work inside Grok; their timeline rendering has not been verified live.

## Grok Child Agent: Does Not Receive Parent's Plan Mode Edit Gate

Verified from vendor documentation: child agents do not receive the parent's plan-mode edit gate (start fresh as `Inactive`) and only inherit the parent's permission mode (including always-approve). Plan mode restrictions operate independently in the parent-child hierarchy.

## Resume and Plugin Reload

Reload closes active session sockets. On the next open the plugin reloads the native Grok session ID, reconnects MCP servers, restores model/effort and restores saved plan state and applies the current permission selection. An old pending approval RPC is never replayed: a notice asks the user to continue planning for a fresh card. Process-restart resume is covered by the opt-in real-CLI smoke test; phone reconnection and a whole-daemon restart still require UI acceptance testing.

## Steering

Grok 1.0.44 accepts text mid-turn through `_x.ai/interject`. The plugin reports acceptance only after Grok returns `result.status: queued`, allowing the current turn to consume the input at a safe point. It does not cancel and replay the original prompt. Attachments and older CLIs that reject the extension fall back to Paseo's next-turn queue. A CLI acknowledging the text does not mean it has already read it.

## Legacy Paseo MCP Compatibility

Grok 1.0.44 probes the newer `2026-07-28` discovery protocol; older Paseo MCP servers reject that version before JSON-RPC fallback can run. A session-owned loopback bridge returns method-not-found for `server/discover` and maps that probe's HTTP version header to `2025-11-25`. The initialize JSON body and response still negotiate the real version. Credentials, session IDs, caller query parameters and SSE reconnect headers are forwarded; SSE responses stream immediately. Other MCP servers are untouched. The bridge closes with its Grok session. Invalid session/MCP configuration now fails visibly instead of retrying with every MCP tool removed.

Run `node --import tsx tools/compat-smoke.ts` to test a real Grok process against a legacy MCP fixture and then reload the same native session in a fresh process. `GROK_LIVE_MODEL_SMOKE=1` also exercises an actual read-only MCP tool call and model response after resume (uses subscription inference).

## Grok TUI Line-level Plan Comments: Out of Scope

The `c` key in Grok TUI (line-level plan comments) is outside the plugin implementation scope.

## Hard-to-diagnose Failure Pattern: Authentication Halt

Grok started without `HOME` halts at the authentication stage without error messages or exit. The process stays alive but never responds, so it appears only as "tab frozen". For this reason, the plugin sets a 30-second timeout at each handshake stage and reports Grok's stderr tail on failure.

## Permission Changes and Service Errors (Grok 1.0.44)

Idle sessions apply Ask / Auto / Always-approve via the session-scoped `_x.ai/yolo_mode_changed` notification, including after resume. `_x.ai/sessions/list` must confirm the resulting `yolo` flag before the new state is published. Grok never reports the auto flag: on CLI 1.0.46 `_x.ai/sessions/list` carries `yolo` only, no notification follows a mode change, and `/session-info` omits the permission mode. Auto is sent as `auto_mode: true`, but classifier behavior requires a real tool turn to validate. A missed switch into Auto only adds approval cards. A missed switch out of Auto could keep auto-approving while the tab shows Ask, so leaving Auto for Ask emits a warning notice (`grok-plugin.auto-mode-unconfirmed`); open a new tab in Ask when that must be certain. Changes during a turn or pending approval are rejected; plan/question approval is never auto-accepted by the plugin. Use the composer selector; direct permission slash commands are blocked to prevent UI drift.

Exact MCP preapprovals from the host (`permission.tool_policy`) answer only Grok's one-call option, and only for a `use_tool` request (`kind: "other"`, `rawInput.variant: "UseTool"`) whose `tool_name` equals `<server>__<tool>`. Titles and tool arguments are never matched; any other request shape gets a normal approval card.

HTTP 402 usage-balance exhaustion, 401 authentication errors and 429 rate limits are surfaced explicitly rather than as `Internal error`, without exposing the raw error payload. On 2026-09-30 the real CLI returned usage-balance exhaustion in all three permission modes; model-driven tool verification is blocked until account usage is available.
