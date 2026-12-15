# paseo-grok-plugin

Native [xAI Grok CLI](https://docs.x.ai/build/overview) provider plugin for [Paseo](https://paseo.sh).

It runs the Grok CLI over ACP (`grok agent --no-leader … stdio`) and translates Grok's wire dialect into Paseo's native UI — giving you Plan/Question/Tool-approval cards, per-model reasoning effort, live permission modes, session resume, and a native sessions panel, alongside built-in Claude and Codex providers.

## Demo

![Demo](docs/demo.gif)

## Features

### Native Cards & Modes
- **Plan card**: Implement / Request changes / Quit plan, with the full plan body rendered in Paseo. Plan approval always requires a human, even in Always-approve mode.
- **Question card**: Full support for `ask_user_question`, including multi-question forms, free-text answers, per-question skip, and adapted multi-select options.
- **Tool permission card**: Native Allow once / Always / Deny prompts in Ask mode.
- **Permission modes**: Ask, Auto, and Always-approve mapped to Paseo tab modes, including live updates on idle sessions via `_x.ai/yolo_mode_changed` with native yolo readback.
- **Plan mode toggle**: Kept in sync with Grok's live session mode.

### Models, Reasoning & Context
- **Dynamic model catalog & mid-session switching**: Exposes the models advertised by the installed Grok CLI (e.g. `grok-4.7`, `grok-4.7-build-fast`, `grok-4.6`, `grok-4.5`), confirmed from Grok's reply.
- **Per-model reasoning effort**: Surfaces only the thinking levels supported by the active model (e.g. `xhigh` only where available), automatically falling back to the model's default when switching models.
- **Context usage & compaction**: Reports context window usage (used / max) from Grok, renders compaction lifecycle rows in the timeline, and displays a one-time `/compact` hint when a turn ends at 100k+ tokens.
- **Mid-turn text steering**: Queues follow-up text mid-turn through Grok's native `_x.ai/interject` API.
- **Image prompts**: Automatically enabled whenever the running Grok CLI advertises `promptCapabilities.image`.

### Sessions, Commands & Account
- **Session resume**: Restores model, effort, and plan state with fresh MCP connections; expired approval RPCs are never replayed.
- **Grok sessions panel**: List, inspect, export, fork, and review plans for native Grok sessions (Command Center → **Grok: sessions / plans**).
- **Grok login panel**: Check sign-in status on the daemon host and run `grok login --device-auth` with a clickable URL + device code (Command Center → **Grok: sign in / account**) — works on headless/remote daemons without a local browser.
- **Slash commands**: Forwards Grok commands and installed skills (`/compact`, `/context`, `/session-info`, `/deep-research`, `/workflow`, `/goal`, etc.) into Paseo's composer.
- **Built-in account usage**: Account-wide Grok credit usage is provided by Paseo's built-in Grok usage source (Paseo 0.11+), which reads the same `~/.grok/auth.json` login.

### Isolation & Compatibility
- **Per-tab process isolation**: One `grok agent --no-leader … stdio` process per tab — never a shared leader.
- **MCP compatibility bridge**: Session-owned loopback bridge so Grok CLI's newer MCP discovery probe works cleanly with older Paseo MCP servers while preserving auth headers and SSE streaming.

## Requirements

- **Paseo** `>= 0.8.0` with plugins enabled (`"pluginsEnabled": true` in `~/.paseo/config.json`).
- **Grok CLI** `1.0.x` on the daemon's `PATH` (`grok --version`), signed in via `grok login` or the plugin's **Grok login** panel.
- **Node.js** `>= 20` (required for `npm ci` before installing into Paseo).

> **Compatibility & Release Status (`0.2.2`):** Verified on macOS (Paseo `0.8.0`–`0.9.1`, `0.11.0-beta.5`, and `0.13.0` smoke checks; Grok CLI `1.0.44`–`1.0.70`) and Linux (install/build/tests on Grok CLI `1.0.34`). See [`CHANGELOG.md`](CHANGELOG.md) and [`docs/compatibility.md`](docs/compatibility.md) for the exact verification matrix.

## Quick Install

```bash
git clone https://github.com/NcityX/paseo-grok-plugin.git ~/paseo-grok-plugin
cd ~/paseo-grok-plugin && npm ci   # required: Paseo builds against local node_modules
paseo plugin install ~/paseo-grok-plugin
paseo plugin ls                    # grok-plugin  running  yes
```

Open a **new tab** and choose the **Grok Plugin** provider. Existing tabs and Paseo's catalog `grok` provider remain untouched.

Notes:
- `paseo` CLI commands require the daemon password (`PASEO_PASSWORD`), or you can install directly through the Paseo app.
- Always install via the `paseo` CLI or app — never hand-edit `~/.paseo/config.json`.
- Plugins are installed per daemon host; repeat on each host where you want the provider available.
- See [`docs/install.md`](docs/install.md) for the full setup walkthrough, verification steps, troubleshooting, and uninstall instructions.

## Configuration

| Where | Setting | Notes |
|---|---|---|
| Tab mode | Ask / Auto / Always-approve | Applied at session start and on idle live changes via `_x.ai/yolo_mode_changed` (native yolo readback; Grok does not report Auto back, so leaving Auto for Ask shows a warning). Rejected while a turn or approval is pending. |
| Tab feature | Plan mode | Maps to Grok `session/set_mode plan` / `agent`. |
| Model | Advertised CLI catalog (default `grok-4.7`) | Applied with `session/set_config_option`, including mid-session. |
| Thinking option | Reasoning effort | Only efforts supported by the selected model are shown. |
| Env (daemon) | `GROK_PLUGIN_DEBUG=1` | Verbose tracing to the daemon log. Failures are always logged. |

The plugin sets `GROK_ASK_USER_QUESTION_TIMEOUT_ENABLED=0` on its own Grok child processes so interactive question cards do not time out after 30 minutes.

## Development

```bash
npm ci
npm run typecheck
npm test          # unit + integration tests against a fake Grok CLI, no account needed
```

Repository layout:
- `server/` — provider, session lifecycle, ACP transport, fs bridge, MCP compatibility bridge
- `server/dialect/` — plan, questions, effort, permissions, usage, compaction, stream translation
- `client/` — Grok login panel, Grok sessions panel, compaction timeline renderer
- `shared/` — RPC contracts and wire constants (`shared/contracts.ts`)
- `docs/` — [`install.md`](docs/install.md), [`compatibility.md`](docs/compatibility.md), [`limitations.md`](docs/limitations.md), [`qa.md`](docs/qa.md)
- `tools/` — ACP probe and smoke scripts used to capture real Grok wire fixtures

## Security Notes

- **No outbound network calls** from plugin code. The only listener is a session-owned loopback MCP compatibility bridge on `127.0.0.1` forwarding to the local Paseo MCP endpoint.
- **No shell execution**: The only spawned processes are the `grok` binary (`agent`, `--version`, `login --device-auth`, `logout`, `export`) invoked directly with argument arrays.
- **Scoped file access**: `server/fs-bridge.ts` restricts writes to the session working directory and Grok's own session directory, and restricts reads to those paths plus `defaultReadOnlyRoots` (`~/.agents/skills`, `~/.claude/skills`, `~/.grok/skills`, `~/.grok/bundled/skills`, `~/.grok/docs`, `~/.grok/memory-v2`). `~/.grok` itself and `~/.paseo` stay closed; symlink escapes and `..` traversal are rejected.
- **No credential handling**: Persisted session state excludes environment variables, MCP headers, and tokens. The Grok CLI inherits `HOME` and manages its own `~/.grok/auth.json`.
- **Unsandboxed daemon code**: As with any Paseo plugin, server code runs directly on the daemon host — review the source before installing.

## Known Limitations

See [`docs/limitations.md`](docs/limitations.md) for full details. In brief:
- Permission-mode changes require an idle session. Native readback confirms Always-approve on/off only; leaving Auto for Ask emits a warning because Grok does not report Auto state back.
- Multi-select questions are adapted into Include / Do not include rows to match Paseo's native card model.
- Paseo's built-in Grok account usage is account-wide and not linked to individual `grok-plugin` tabs.

## Disclaimer

This is an unofficial, independent plugin and is not affiliated with, sponsored by, or endorsed by Paseo or xAI.

This software is provided **"AS IS"**, without warranty of any kind, express or implied (see [`LICENSE`](LICENSE), MIT).

**Use at your own risk:** The author and contributors are not responsible or liable for any account warnings, restrictions, suspensions, API or usage billing, unintended tool actions, data loss, or any other damages resulting from using this plugin. Users are solely responsible for complying with the Terms of Service of Paseo and xAI.

## License

[MIT](LICENSE)
