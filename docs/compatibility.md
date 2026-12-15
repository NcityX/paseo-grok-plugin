# Compatibility

> Verified on macOS (Paseo 0.8.0–0.9.1 and 0.11.0-beta.5, Grok CLI 1.0.44 and 1.0.46) and Linux (Paseo 0.8.0–0.9.1, Grok CLI 1.0.34).
> Model, plan-mode, and effort behavior below was first probed against CLI 1.0.40 on 2026-09-22;
> live permission, steer, MCP compat, sessions/usage panels were verified against CLI 1.0.44 on 2026-09-30.
> On 2026-10-07 (Paseo 0.11.0-beta.5, CLI 1.0.46): typecheck and tests against the daemon's own plugin SDK,
> live plugin load, `tools/compat-smoke.ts` with a real MCP `tools/call` and resume, a captured MCP permission
> request, the provider `sessions` input, and an `initialize` reply identical to 1.0.44 apart from the version.
> On 2026-10-27 (installed Paseo 0.13.0, CLI 1.0.70): `initialize` advertises `promptCapabilities.image: true`
> and auth methods `cached_token` and `grok.com`; `authenticate` with `cached_token` and `_meta.headless: true`
> succeeded. That probe did not open a session and did not re-run QA 17–20.
> The plugin reads the live catalog, so a newer CLI's models appear without a code change.

## Verified Environment

- **Paseo**: verified on 0.8.0 through 0.9.1 and on 0.11.0-beta.5. Paseo compiles the plugin against its own bundled SDK, so a host is verified only by running against that host's SDK. The 2026-10-27 CLI handshake ran while Paseo 0.13.0 was installed; that check did not recompile against the 0.13 SDK. 0.10.x is allowed but not verified.
- **Grok CLI**: 1.0.34 or later (1.0.70 checked 2026-10-27 for initialize, authenticate, and the image flag; 1.0.46 verified 2026-10-07; 1.0.44 verified for steer / live permission / MCP compat; 1.0.40 probed for grok-4.7 catalog)
- **Platform**: macOS (aarch64), Linux (x86_64)

## Manifest Version Range

`requirements.paseo` uses npm semver ranges. If omitted, it is treated as `<0.8.0`, so it must be specified explicitly.

```json
{
  "id": "grok-plugin",
  "requirements": {
    "paseo": ">=0.8.0"
  }
}
```

Exact pinning (`"0.8.0"`) causes installation failures on 0.8.1 and later.
The range has no upper bound on purpose, so a new Paseo release does not block the plugin.
When a new version is checked, update the verified range above.

## Reasoning Effort Support per Model

Installed models and supported effort values:

CLI 1.0.40 catalog probe (still matches the 1.0.44, 1.0.46, and 1.0.70 advertise sets), read from `initialize` `modelState`:

| Model | Supported Values |
|---|---|
| `grok-4.7` (default) | `xhigh` `high` `medium` `low` |
| `grok-4.7-build-fast` | `xhigh` `high` `medium` `low` |
| `grok-4.6` | `xhigh` `high` `medium` `low` |
| `grok-4.5` | `high` `medium` `low` |

`xhigh` is not supported on `grok-4.5`. Switching to 4.5 while `xhigh` is selected leaves Grok's `currentValue` at `xhigh`; the plugin then sets the new model's default (`high`). There is no `minimal` on this CLI.

On CLI 1.0.70 (probed 2026-10-27) `promptCapabilities.image` is `true`, and the plugin advertises `prompt.image`. An image is forwarded only when that process's initialize says so. Otherwise the turn fails instead of dropping the attachment. Mid-turn steering stays text-only. Earlier probes (1.0.40 through 1.0.46) reported image false.

## Grok Agent Argument Order

Options in the `grok agent` command must come **before** the `stdio` subcommand:

```
Correct: grok agent --no-leader [--reasoning-effort X] [-m MODEL] stdio
Wrong:   grok agent stdio --no-leader
```

All flags such as `--no-leader`, `--always-approve`, `--reasoning-effort`, `-m` must be placed before `stdio`.

## Method Namespace Normalization

Method names appear in two formats in the wire protocol:

- **Wire arrival**: `_x.ai/exit_plan_mode`, `_x.ai/ask_user_question` (leading underscore)
- **Inside binary**: `x.ai/...` (no underscore)

Matching only one format results in `-32601 Method not found` error. **Both formats must be normalized.**

## Session Persistence

The plugin must declare the `session.persistence` capability in `PROVIDER_CAPABILITIES`. `session.open` passes `history: "replay" | "skip"` along with `persistence`.

## Verified Wire Facts

1. The `value` in `session/set_config_option` is an **unwrapped string**: `{ sessionId, configId: "reasoning_effort", value: "low" }`. The form `{ value: { value: "low" } }` shown in vendor documentation is actually rejected by the 1.0.34 binary with `-32602 "data did not match any variant of untagged enum SessionConfigOptionValue"`. The same rule applies to `configId: "model"`.

2. A successful response is the complete updated `configOptions` list, and the `config_option_update` notification mirrors that. Therefore, the confirmed effort is read from the value returned by Grok, not from the value we sent.

3. `session/set_mode` returns **an empty success without error** for unrecognized `modeId` and does nothing. RPC success proves nothing; actual changes are confirmed only by the `current_mode_update` notification.

4. After plan approval, the mode reported by Grok is `"default"`. `session/set_mode` `agent` reports `"agent"` (CLI 1.0.40). Plan status is `modeId === "plan"`, not a match against either off-state id. Agent-initiated plan mode is the `enter_plan_mode` tool plus `current_mode_update`; it is not a reverse RPC. `_x.ai/exit_plan_mode` still carries the plan, and on 1.0.40 `planContent` may be the plan text itself as well as null.

5. The `planContent` in `_x.ai/exit_plan_mode` can be `null`. The plan body is written by Grok to `plan.md` using ACP filesystem capabilities and read back, so the client must return actual `{ content }` to `fs/read_text_file`. If an empty object `{}` is returned, Grok treats the plan as empty even if the file exists.

6. `x.ai/toggle_plan_mode` does not exist. Both prefix forms respond with `-32601 Method not found`. Plan mode is controlled via `session/set_mode`.

7. `HOME` must be passed to child Grok processes. The `env` from Paseo's `session.open` contains only session-specific values, so passing only that leaves `HOME` missing, and Grok stops at the authentication stage **without error or exit** when it cannot find `~/.grok/auth.json`. The daemon environment must be the base, with session env overlaid on top.

8. When creating a Paseo agent, `modeId` must be specified. Omission results in creation rejection.

9. MCP tools are called through Grok's `use_tool` tool. In Ask mode the `session/request_permission` for one carries `toolCall.kind: "other"`, `toolCall.title: "<server>__<tool>"` and `toolCall.rawInput: { variant: "UseTool", tool_name: "<server>__<tool>", tool_input: {...} }`, with options `always-allow`, `allow-once` (kind `allow_once`) and `reject-once` (CLI 1.0.46, captured with `tools/compat-smoke.ts`).

10. Grok does not report Auto mode back. On CLI 1.0.46 `_x.ai/sessions/list` entries carry `yolo` but no auto flag, `_x.ai/yolo_mode_changed` produces no notification, and `/session-info` omits the permission mode.

11. On 2026-10-07 CLI 1.0.44 and 1.0.46 both reported `totalContextTokens: 256000` for all four models, with `contextWindows: [256000, 500000]` in each model's `_meta` (the 2026-09-30 audit saw 500000 for grok-4.6 and grok-4.5).

## Paseo app client-side plugin rules (moved from agent memory, 2026-11-04)

12. The Paseo app validates timeline renderer kinds with `/^[a-z][a-z0-9-]*$/` (seen on 0.8.0). A dot (`grok.compaction`) makes the whole client entry fail: Settings -> Plugins shows a localized failure label and every plugin row renders "Plugin timeline item unavailable". Keep every client-side id/kind lowercase with dashes only (renamed to `grok-compaction`, f68504f).
13. Client-side evaluation errors appear only in the app (Settings -> Plugins), never in `~/.paseo/daemon.log`, which carries only the plugin subprocess output. When a plugin row shows "unavailable", check the app first.
14. Grok CLI 1.0.34 over ACP: `/context` answers nothing (TUI-only overlay; the plugin sends `/session-info`); `/compact` hangs until the model has replied once in the session (host turns do not count; the plugin guards this); the `_x.ai/compact_conversation` RPC needs the underscore prefix. `tools/command-probe.mjs` reproduces all of this.
