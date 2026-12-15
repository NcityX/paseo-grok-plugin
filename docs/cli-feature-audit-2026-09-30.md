# Grok CLI feature coverage audit — 2026-09-30

> 2026-10-27 follow-up (CLI 1.0.70, installed Paseo 0.13.0): the plugin now declares `prompt.image` and calls `authenticate` before `session/new`, `session/load`, and the management client. The matrix and sections below are unchanged and still describe the 2026-09-30 / 2026-10-07 tree.

## Verdict and scope

**The plugin does not implement the entire Grok CLI feature set.** It integrates the core ACP conversation path, with several useful adaptations. Calling it complete CLI parity would be incorrect.

**0.2.0 alignment note:** the matrix and gap sections below were written in the same docs commit as the live-permission / sessions-panel landings. Rows for live permission and session fork/export above are corrected to match the shipped code; rewind remains out of scope.

**2026-10-07 update (Grok 1.0.46, Paseo 0.11.0-beta.5):** rows and sections A, E and G now match the code. 0.2.0 already forwarded `toolPolicy` and handled the provider `sessions` input; 0.2.1 tightens preapproval to the `use_tool` target, adds a warning when leaving Auto for Ask (Auto has no readback), and removes the plugin's account billing panel in favour of Paseo's built-in Grok usage source. `initialize` on 1.0.46 matches 1.0.44 apart from the version.

Reviewed the current working tree, including pre-existing uncommitted changes. This audit changes no runtime code or configuration. Target: installed Grok 1.0.44 (`5b807183dd79`), plugin SDK 0.9.0. The comparison uses the installed CLI help, its bundled user-guide feature inventory, actual `initialize` output, plugin code, installed Paseo SDK/adapter contracts, and focused executable checks.

Three checks were performed:

1. CLI/documentation to plugin: identify supported features, inherited CLI behavior, and missing UI/protocol mappings.
2. Plugin to protocol/host: verify capability declarations and actual request/response handling, rather than trusting README claims.
3. Executable verification: query the real CLI's capabilities without inference; exercise translation gaps and unsupported session enumeration; rerun typecheck and all 208 tests.

The live MCP tool call, native steering response, and process-restart model response from the preceding implementation pass remain useful evidence. They were not repeated during this audit. They do not verify every MCP transport, permission-mode transition, phone UI, or full-daemon restart.

## Live capability snapshot

- `loadSession: true`; session capabilities advertise list, resume and close.
- Prompt capabilities: **image false, audio false, embeddedContext true**.
- MCP: HTTP and SSE advertised; plugin also maps stdio configurations.
- Vendor capabilities advertise filesystem notification and blocking hooks.
- Initialize advertises seven commands: compact, always-approve, context, session-info, deep-research, workflow, goal. The plugin removes always-approve, leaving six of these. Session updates may add skills/commands; this is not the total TUI command inventory.
- Models: grok-4.7 and grok-4.7-build-fast report **256000** context tokens; grok-4.6 and grok-4.5 report **500000**. (2026-10-07 recheck on 1.0.44 and 1.0.46: all four report 256000, with `contextWindows: [256000, 500000]`.) The first three expose xhigh/high/medium/low; 4.5 exposes high/medium/low. The plugin reads these values dynamically.

## Coverage matrix

“Mapped” describes code coverage, not universal end-to-end acceptance. “Inherited” means the real CLI can supply behavior through its own config/tools, without a dedicated Paseo control; it is not a confirmed absence of the capability.

| Feature | Coverage | Evidence / boundary |
|---|---|---|
| Dedicated provider and process isolation | Mapped | `server/provider.ts`, `server/grok-process.ts`; one no-leader process per session |
| Text prompting, streaming text/thoughts | Mapped | `server/session.ts`, `server/dialect/stream.ts` |
| Tool call progress/results | Generic mapping | Tool input/output are generic details, not specialized UI for every Grok tool |
| Stop/cancel | Mapped | `session.interrupt` to `session/cancel` |
| Mid-turn text steering | Mapped, bounded evidence | `_x.ai/interject`; queued acknowledgement + previous live response check. No attachment steering; end-of-turn race acceptance not tested |
| Model catalog and live model switch | Mapped | `server/dialect/effort.ts`, confirmed config values |
| Per-model reasoning effort | Mapped | Catalog-driven picker and illegal-effort correction |
| Custom models | Inherited/catalog-driven | Models advertised by CLI can populate catalog; no custom backend configuration editor |
| Context usage/max | Partial | Prompt-result usage only; no full context breakdown or dedicated window-size selector |
| Streaming `usage_update` | Not mapped | Notification handler, stream mapper and compaction mapper have no usage branch |
| Context-only prompt metadata | Dropped | `toProviderUsage(undefined, 256000, 1234)` returns undefined |
| Persisted session/turn token and dollar cost reports | Not integrated | CLI `grok usage` is documented; plugin does not call it or map costUsdTicks |
| Account billing panel | Removed (0.2.1) | Paseo 0.11's built-in Grok usage source shows the same account window; the plugin panel added only zero-valued fields |
| Subscription quota | Conditional/upstream data | Only available when billing supplies limit and usage; preceding live check had billing but no quota |
| Ask / Auto / Always-approve on new sessions | Mapped | `_meta.yoloMode` / `_meta.autoMode` |
| Live permission-mode switching | Mapped (idle only) | `canChangeModeInSession()` true; `_x.ai/yolo_mode_changed` + `_x.ai/sessions/list` yolo readback. Rejected during turn/pending approval; Auto classifier still needs a real tool turn |
| MCP tool-specific preapprovals | Mapped (use_tool target only) | `toolPolicy.preapproved` is forwarded (`server/connection.ts`); only an exact `use_tool` `tool_name` selects Grok's allow-once option |
| CLI allow/deny rules | Inherited | CLI config can enforce rules; no per-session rule editor/translator |
| OS sandbox selection | Not exposed | No provider setting/profile selector; inherited environment/config is a separate matter |
| Plan toggle and three decision actions | Mapped | Plan/agent mode; implement, request changes, quit |
| Free-text revision request | Mapped | Request-changes feedback becomes a follow-up prompt |
| Approve with feedback | Mapped | Implement reads `updatedInput.feedback` as plan notes and sends them through `_x.ai/interject` (`server/dialect/plan.ts`, `server/session.ts`) |
| Plan line/range comments and saved-plan viewer | No dedicated UI | TUI features are not recreated by the provider |
| Question cards / free text | Mapped | Original question-text keyed reply translation |
| Multi-select / per-question skip | Adapter | Include/exclude rows plus optional text, not native checkbox arrays; UI acceptance still needed |
| Native session ID persistence/resume | Mapped | Reload ID, MCP reconnect, model/effort restoration, unique turn epoch |
| Pending approval after restart | Partial | Notice and fresh RPC required; no automatic restoration of an actionable pending card |
| CLI session enumeration/import picker | Mapped | Provider `sessions` input lists native sessions with resumable persistence (`server/connection.ts`, live-checked 2026-10-07); the Grok sessions panel covers the same list |
| Session fork / conversation or code rewind | Partial | Plugin RPCs map fork + markdown export + plan review (`server/session-management.ts`, sessions panel). Conversation/code rewind remains unmapped; `tools/rewind-probe.ts` stays a local, gitignored experiment |
| Session archive/unarchive / transcript export | Partial | Markdown export mapped via plugin RPC/panel. Archive/unarchive not mapped; host-retained transcripts are not Grok native lifecycle |
| stdio/HTTP/SSE MCP configuration | Mapped | `server/dialect/mcp.ts`; reconnect on load |
| Legacy MCP discovery/version compatibility | Scoped mapping | Only HTTP loopback server named paseo at `/mcp/agents`; not a universal MCP version adapter |
| MCP runtime toggle/restart/OAuth management | No dedicated controls | CLI facilities exist; plugin only supplies servers at open/load |
| Slash commands and skills | Partial forwarding | Only advertised commands; context alias and compact guard. TUI-only commands are not automatically implemented |
| Deep research / workflow / goal | Forwarded only | Commands exposed; run panes, budgets, child lifecycle and all results not verified/mapped specially |
| Subagents and personas | Inherited tools, missing native UI | No `session.subsession` mapping or dedicated child dashboard |
| Background tasks, monitors, scheduler, loop | Inherited tools, missing status UI | No dedicated task roster/counters or complete background-wakeup lifecycle coverage |
| Compaction | Mapped | Four states using a plugin timeline renderer |
| Project rules / memory / installed skills/plugins | Inherited | Real CLI sees cwd/environment/config; no full editors or management surfaces |
| Hooks | Inherited local hooks; ACP callbacks not integrated | Plugin advertises filesystem only, handles five reverse methods; no hook RPC handler |
| Login/logout/account display | Mapped | Device-code login panel and auth RPCs |
| Custom `GROK_HOME` | Mapped | `resolveGrokHome` (`server/grok-home.ts`) feeds the child env, fs bridge roots, auth and session management |
| Images/audio | Current CLI ACP boundary | Both false in actual initialize; image helper alone does not mean enabled support |
| Issue/PR/review attachments and embedded resources | Not adapted | `toAcpPromptBlocks` accepts text and gated image, rejects other content kinds |
| Structured JSON output | Not mapped | No `prompt.output_schema` capability or outputSchema forwarding; CLI headless feature availability is not proof of ACP support |
| Headless tools/max-turns/agents flags | Not exposed; transport-specific | CLI docs explicitly label several flags headless-only; cannot blindly append to agent stdio |
| Worktree/grove, dashboard, terminal controls | CLI/host facilities | No reason to equate absence of a duplicate TUI with a broken core provider; native integration still not implemented |

## Confirmed gaps and corrections

### A. Preapproval (updated 2026-10-07)

0.2.0 forwards `toolPolicy.preapproved` into each session (`server/connection.ts`). Its first matcher also accepted a granted name found in the tool title or in `rawInput.name`, and accepted a request with no `kind`, so one call could borrow another tool's grant. The matcher now requires `kind` `other` or `mcp`, `rawInput.variant: "UseTool"` and an exact `tool_name`, the shape captured from CLI 1.0.46 (`docs/compatibility.md`, wire fact 9). On Paseo 0.11 only Hub executions set grants.

### B. Permission mode live sync (updated for 0.2.0 code)

Idle-session Ask / Auto / Always-approve changes are applied through `_x.ai/yolo_mode_changed` with `_x.ai/sessions/list` yolo readback (`canChangeModeInSession()` returns true). Changes during a turn or pending approval are rejected. Auto classifier behavior still requires a real tool turn to validate; the list endpoint does not expose the auto flag. Direct permission slash commands remain blocked / filtered so the composer selector stays authoritative. Manually typed `/always-approve` text is still not blocked by the command filter alone.

### C. Plan approval comments (resolved in 0.2.0)

Implement now carries plan notes: `toPlanResolution` reads `updatedInput.feedback` and the session sends it through `_x.ai/interject` before it delivers the approval. A `message` on Implement is still not read. Line comments remain a separate missing UI.

### D. Cost-report limitation is stale

`server/dialect/usage.ts:19` says costUsdTicks units are unverified. Installed vendor documentation `17-sessions.md:276-289` now documents `grok usage <session-id> [turn]` and **10^10 ticks per USD**. This makes a source-grounded cost report feasible, subject to validating the actual result shape. It does not make dollars equivalent to subscription credits or quota.

### E. Session inventory: plugin panel vs ACP `sessions` input

0.2.0 handles the provider `sessions` input; on 2026-10-07 `GrokConnection.send({type:"sessions", ...})` returned native sessions with resumable persistence through a real Grok 1.0.46 process. Native inventory is also exposed through plugin RPCs and the **Grok sessions** panel (list/inspect/fork/export/plan-review). Conversation/code rewind and archive/unarchive remain unmapped; `tools/rewind-probe.ts` is a local, gitignored experiment. Successful resume alone is still not evidence for rewind.

### F. Attachments and usage-event coverage are narrower than CLI capability

The real CLI advertises embedded context, while the converter has no adapter for Paseo issue/PR/review attachments or ACP resources. This audit's direct resource-input probe confirms rejection at the converter; resource itself is not asserted to be a valid Paseo ProviderContent variant. `usage_update` has no handler; context-only metadata is discarded without the nested usage object. Whether a current real prompt emits those omitted usage forms was not established here.

### G. Custom home support (resolved in 0.2.0)

CLI docs explicitly support `GROK_HOME`. `resolveGrokHome` (`server/grok-home.ts`) now feeds the child env, the fs bridge write and read roots, auth and session management, so panels and filesystem bridging use the same home as the Grok process.

### H. Remaining verification gaps must stay visible

- Full-daemon restart + pending plan/question recovery, phone reconnect and native-card interaction.
- Steering during a pending approval, exactly at turn completion, after transport loss, and during background waits. Current code acknowledges queued; it has no delivery ID/reconciliation protocol. Duplicate/stranded input is a risk to test, **not a reproduced production failure** here.
- Background/subagent event routing and automatic wakeups, specialized tool cards, hooks and MCP OAuth/SSE against real services.
- Selected context-window sizes; no guessed notifications should be reported as confirmed settings. Live permission mode changes are implemented for idle sessions (see §B).

## Suggested implementation order

1. Remaining capability/behavior mismatches: supported attachment adaptation. (MCP preapproval, approval-time feedback on Implement and custom `GROK_HOME` are done.)
2. Add source-grounded session usage/cost and complete context reporting; keep missing subscription quota explicitly unknown.
3. Independently verify rewind/archive contracts (the `sessions` input and panel fork/export already shipped in 0.2.0).
4. Integrate subagent/background task status, then workflow/goal/deep-research controls and advanced runtime settings.
5. Run desktop/phone UI acceptance and restart/race scenarios. Keep transport-specific TUI/headless features separate from ACP parity claims.

## Verification result

This audit: `npm run typecheck` passed; **208/208 tests passed** with local-loopback permission. The focused checks above also confirmed unsupported session enumeration, dropped approval-time feedback, context-only usage omission and command-filter asymmetry. No runtime changes, plugin reload, daemon restart, commit or push were performed in this audit.
