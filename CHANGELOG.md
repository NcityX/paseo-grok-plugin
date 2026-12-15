# Changelog

## 0.2.2 — 2026-10-27

- **Compact hint** — when a turn ends with the context at or above 100k tokens, the tab shows one info notice suggesting `/compact keep: goal, decisions, files, next step` before a new task. It fires once per crossing and re-arms after the context drops below 100k. The plugin never sends `/compact` itself and has no idle timer: Grok's cache showed no idle-time decay, and whether more work follows is the user's call.
- **Usage** — `inputTokens` now reports the uncached remainder (`inputTokens − cachedReadTokens − cacheCreationTokens`, clamped at 0). Grok's ACP `_meta.usage.inputTokens` is the full prompt sum including cache reads (CLI headless doc), while Paseo's Claude provider fills the same field with uncached `input_tokens`, so a Grok tab's input figure was roughly ten times what a comparable Claude tab would show. `cachedInputTokens` is unchanged. `cacheCreationTokens` is now typed on `GrokUsageUpdate`.
- **Docs** — documented prompt caching and context-window cost behavior in `docs/limitations.md` (no plugin-side cache break, `grok-4.7` 256k / 80% auto-compact default, and `~/.grok/config.toml` tuning levers). `costUsdTicks` unit note corrected (1e10 per USD, already mapped).
- **Images** — the plugin advertises `prompt.image`. A prompt image is forwarded only when that Grok process's `initialize` sets `promptCapabilities.image`; otherwise the turn fails before it starts. Steering stays text-only. CLI 1.0.70 reports image true (checked 2026-10-27).
- **Authenticate** — after `initialize` and before `session/new`, `session/load`, or a management client (`session/list`, fork), the plugin calls ACP `authenticate` with `{ methodId, _meta: { headless: true } }`. It picks `xai.api_key` only when `XAI_API_KEY` is set and that method is advertised, otherwise `cached_token` when advertised, and otherwise skips the call. It never selects `grok.com`. An authenticate error fails the session start. Checked on CLI 1.0.70 with Paseo 0.13.0 installed, on 2026-10-27 (`initialize`, `authenticate`, and the image flag only).
- **Listing** — `paseo-plugin.json` has a display name and description, and `OVERVIEW.md` is the registry page.

### Verification scope

- `npm run typecheck` and `npm test` (226 tests) passed on 2026-10-27.
- The live check that day was CLI 1.0.70 `initialize`, `authenticate`, and the image flag, with Paseo 0.13.0 installed. No `session/new`.
- Not exercised: QA 1–20 in `docs/qa.md`, and a reload of this tree into the running daemon.

## 0.2.1 — 2026-10-08

- **Usage** — removed the plugin's `Grok: usage` panel and its `usage.account` RPC. Paseo 0.11's built-in Grok usage source shows the same account figures: on 2026-10-07 both reported the same weekly credit window and reset time, and the panel's extra on-demand and prepaid fields were all zero.
- **Deprecated Paseo APIs** — removed the `addSurface` / `addSidebarItem` entries (deprecated in Paseo 0.11). The sessions panel opens from the Command Center (`Grok: sessions / plans`).
- **MCP preapproval** — a host grant now matches only the `use_tool` target (`rawInput.tool_name`, with `variant: "UseTool"` and a declared kind). Titles and tool arguments no longer match, so one call can no longer borrow another tool's grant.
- **Auto → Ask** — Grok never reports Auto back, so leaving Auto for Ask now shows a warning notice instead of implying the change was confirmed.
- **Docs** — verified on Paseo 0.11.0-beta.5 and Grok CLI 1.0.46; the 2026-09-30 audit rows for tool policy, the `sessions` input, plan notes and `GROK_HOME` now match the code.

### Verification scope

- Typecheck and all tests pass against both the repo's `@getpaseo/plugin` 0.9.0 and the SDK bundled with the Paseo **0.11.0-beta.5** daemon.
- Live probes on Grok CLI **1.0.46** / Paseo **0.11.0-beta.5** (MCP permission capture, the `sessions` input, the `initialize` comparison, the usage comparison) ran on 0.2.0 code.
- The macOS daemon later loaded the 0.2.1 code (before the version bump, so labelled `Plugin 0.2.0`) on Paseo 0.11.0-beta.5 and then on 0.11.0. It registered without the `usage.account` RPC, and a Grok Plugin tab was created on 0.11.0. Typecheck against the 0.11.0 SDK was not run.
- Not yet exercised: the app checks QA 18–20 in `docs/qa.md`, and a Linux host still on Paseo 0.10.2.

## 0.2.0 — 2026-10-06

User-visible feature bundle since 0.1.0:

- **Sessions panel** — native session catalog with inspect, export, fork, and plan-review actions (`Grok sessions` workspace panel / sidebar).
- **Usage panel** — account billing / credits panel (`Grok: usage`), separate from Paseo's host tooltip.
- **MCP compat** — session-owned loopback bridge so Grok 1.0.44's newer discovery probe works with legacy Paseo MCP servers.
- **Live permission** — idle-session Ask / Auto / Always-approve changes via `_x.ai/yolo_mode_changed` with native yolo readback (Auto classifier still needs a real tool turn to validate).
- **Steer** — mid-turn text steering through Grok's `_x.ai/interject` API (`prompt.steer`); text-only, queued acknowledgement.

### Verification scope

- Grok CLI **1.0.44** (macOS live probes: MCP compat bridge, interject steer, session resume).
- Paseo **0.9.x** (SDK `@getpaseo/plugin` 0.9.0; verified host range remains 0.8.0–0.9.1).
- Measured host: smoke suites were run against the locally installed Grok CLI **1.0.46**; the verification claim remains **1.0.44**.
- The native session index may need a brief settle (~1s) before a freshly created session appears in `listNativeSessions`.
- Usage / export on an empty session (no turns yet) may need at least one model turn before data is available.

`tools/rewind-probe.ts` is intentionally excluded from this release.

## 0.1.0

Initial release: native Grok ACP provider for Paseo (plan/question cards, permission modes, per-model effort, session resume, login panel, slash-command forwarding).
