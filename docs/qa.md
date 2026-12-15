# QA Checklist

> Target for verification: Grok plugin **0.2.1** on Paseo
> 0.8.0–0.9.1 and 0.11.0-beta.5, Grok CLI **1.0.44** / **1.0.46** (grok-4.7).
> Plugin **0.2.2** did not re-run this list.
> The numbered checks below were exercised on macOS against that earlier pair.
> On 2026-10-27 the installed app was Paseo **0.13.0** and the CLI was **1.0.70**;
> that check was `initialize`, `authenticate`, and the image flag only, not QA 17–20.
> Linux coverage so far is install, build and tests only - see "Linux verification" at the end.

---

## Installation and Basic Operation

- [ ] QA 1: After plugin installation, is a new Grok session created through the plugin provider?
- [ ] QA 2: Does a multi-select question show independent Include / Do not include choices and combine the selected labels?
- [ ] QA 3: Does the Question card offer Skip for individual questions and omit those answers from the Grok reply?

## Session State and Response Handling

- [ ] QA 4: When user selects total Cancel, is `{outcome:"cancelled"}` returned?
- [ ] QA 5: Is the reverse mapping from header→question text accurate? Are answers lost or attributed to the wrong question?

## Plan Mode and Permission

- [ ] QA 6: Is the plan approval screen displayed even in auto or always-approve mode? (Plan mode edit gate operates independently from permission mode)

## Permission Mode Switching and Isolation

- [ ] QA 7: Does changing permission mode (Ask ↔ Auto ↔ Always-approve) in one Grok tab affect other tabs? (should not affect by design)

## Hard-Wait Behavior Confirmation

- [ ] QA 8: First identify what items Grok actually hard-waits on, then verify each case is handled correctly:
  - [ ] QA 8-1: Are operations with deny rules applied blocked?
  - [ ] QA 8-2: Do operations with hooks set wait for user response?
  - [ ] QA 8-3: Are operations rejected by safety check in auto mode blocked or escalated?

## Effort Settings per Model

- [ ] QA 9: Does a new session default to `grok-4.7`, and do `grok-4.7` / `grok-4.7-build-fast` / `grok-4.6` expose `xhigh/high/medium/low`?
- [ ] QA 10: Is `xhigh` not exposed on `grok-4.5`? Switching from `grok-4.7` at `xhigh` to `grok-4.5` lands on `high`.
- [ ] QA 10b: Mid-session model switch to `grok-4.7-build-fast` sticks, and the effort picker follows that model.

## Usage Tracking

- [ ] QA 11: Is context window usage the last call's size, not the sum of every model call in a plan turn? (weekly usage and `costUsdTicks` not shown)

## Plan Card and Approval Flow

- [ ] QA 12: Is the approval screen displayed even for an empty plan?
- [ ] QA 13: Are the three Plan actions (Approve, Request Changes, Quit) each handled correctly?
  - [ ] QA 13-1: Approve → Plan mode OFF, start implementation
  - [ ] QA 13-2: Request Changes → deliver feedback, keep plan mode on, prompt re-planning
  - [ ] QA 13-3: Quit → discard plan, Plan mode OFF

## Timeline and Status Display

- [x] QA 14 (renderer kind renamed to `grok-compaction` 2026-09-19; app 0.8.0 rejected dots and the whole client entry failed): Are compaction events (`auto_compact_started`, `auto_compact_completed`, `auto_compact_failed`, `auto_compact_cancelled`) rendered normally as generic plugin timeline items?
- [ ] QA 15: After plugin reload, is the existing active session forcefully closed, and a new session started normally?
- [x] QA 16a: Grok slash commands appear when typing `/` in a Grok Plugin tab; no `always-approve` (live 2026-09-19).
- [x] QA 16b (live 2026-09-19 after reload): `/context` answers in the timeline (sent as `/session-info`); `/compact` on a fresh tab shows the "Nothing to compact yet" notice; `/compact` after one turn produces a compaction row.
- [ ] QA 17: Grok login panel. Command Center "Grok: sign in / account" opens the panel; it shows the signed-in e-mail; "Sign in with device code" shows a URL and code, the link opens the browser, and after approval the panel reports "Signed in" and the e-mail refreshes. Cancel stops a pending login. Verify on the macOS daemon and once on a remote daemon from the phone app.

## 0.2.1 changes (Paseo 0.11)

- [ ] QA 18: Command Center "Grok: sessions / plans" opens the Grok sessions panel. The plugin adds no sidebar entries and no "Grok usage" panel.
- [ ] QA 19: Switching a Grok tab from Auto to Ask shows the "Grok cannot confirm Auto is off" warning. Ask → Auto and changes to or from Always-approve show no notice.
- [ ] QA 20: Paseo's built-in usage view lists the Grok account with its credit window while a Grok Plugin tab is open.

---

## Linux verification (2026-09-19)

Host: Linux (Paseo 0.8.0 daemon, Grok CLI 1.0.34, Node 22.22.2),
installed from a fresh `git clone` of GitHub `main` per `docs/install.md`.

- [x] L1: `paseo plugin install` from a fresh clone succeeds (after `npm ci`;
      without it the install fails on the `@getpaseo/protocol/agent-types`
      type dependency).
- [x] L2: `paseo plugin ls` reports `grok-plugin  running  yes  directory`.
- [x] L3: Daemon log shows `Loaded plugin` -> provider registered
      (`Grok CLI 1.0.34`, resolved binary path) -> `Plugin ready`.
- [x] L4: `npm run typecheck` clean; `npm test` 177/177 pass, same as macOS.
- [x] L5: No macOS-only code paths in `server/` or `client/` (the only
      `/Users/...` string is a test fixture `HOME` value).
- [ ] L6: Interactive checks QA 1-17 re-run on Linux. Not done; the numbered
      list above was exercised on macOS only.


## Compatibility verification (2026-09-30, macOS, Grok 1.0.44)

- Typecheck and 208 automated tests pass (loopback networking is required for MCP tests).
- Real Grok connected through the compatibility bridge to a strict legacy MCP fixture: initialize, tools/list and an actual tools/call succeeded.
- A fresh Grok process loaded the same native session, reconnected MCP and produced both /session-info output and a real model response.
- A separate text-only live probe used `_x.ai/interject` during an active model turn; Grok acknowledged `result.status: queued` and the final answer included the requested replacement marker.
- Subscription status exposes account/tier metadata, not remaining quota. Keep the billing panel's unknown state when billing does not provide a positive limit and usage.
- Native card adapter behavior is regression-tested. Desktop/phone card interaction and full-daemon restart were not exercised in this pass.

## Compatibility verification (2026-10-07, macOS, Paseo 0.11.0-beta.5, Grok 1.0.46)

- Typecheck and all automated tests pass against both the repo's `@getpaseo/plugin` 0.9.0 and the daemon's bundled 0.11.0-beta.5 SDK (the daemon injects its own SDK at load, so the second run is the one that matches production).
- The 0.11.0-beta.5 daemon loaded plugin 0.2.0 ("Grok CLI 1.0.46. Plugin 0.2.0."); Grok Plugin tabs created afterwards connected Paseo MCP through the compatibility bridge (61 tools, 0 failed).
- `tools/compat-smoke.ts` with `GROK_LIVE_MODEL_SMOKE=1`: bridge initialize/tools/list, a real `tools/call`, and a model reply after process restart all passed. `GROK_CAPTURE_PERMISSIONS=1` captured the MCP permission shape recorded in `docs/compatibility.md` (wire fact 9).
- The provider `sessions` input returned native sessions with resumable persistence through a real Grok process.
- `initialize` from 1.0.44 and 1.0.46 differs only in `agentVersion`. No Auto-mode readback exists (wire fact 10).
- The plugin usage panel and Paseo's built-in Grok usage source returned the same weekly credit window and reset time; the panel's on-demand and prepaid fields were all zero. The panel was removed.
- Every live run above used 0.2.0 code (the daemon's bundle, or the tree before the 0.2.1 edits). Later that day the macOS daemon reloaded the tree with the 0.2.1 changes, still labelled `Plugin 0.2.0`, first on Paseo 0.11.0-beta.5 and then on the app-bundled Paseo 0.11.0. Both registered without `usage.account`, and a Grok Plugin agent was created on 0.11.0.
- Not exercised: the app UI items QA 18–20, and a Linux host still on Paseo 0.10.2.

## Handshake check (2026-10-27, macOS, installed Paseo 0.13.0, Grok CLI 1.0.70)

- `initialize` reported protocol 1, agent 1.0.70, `promptCapabilities.image: true`, and auth methods `cached_token` and `grok.com`. `xai.api_key` was not advertised without that environment variable.
- `authenticate` with `{ methodId: "cached_token", _meta: { headless: true } }` succeeded. No `session/new` was sent.
- Not exercised: QA 1–20, a daemon reload of this tree, or Linux.
