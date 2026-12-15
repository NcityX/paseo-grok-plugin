# Installing the Grok plugin

> Verified on macOS (Paseo 0.8.0–0.9.1 and 0.11.0-beta.5, Grok CLI 1.0.44 and 1.0.46) and Linux (Paseo 0.8.0, Grok CLI 1.0.34).
> On 2026-10-27 the installed app was Paseo 0.13.0 and the CLI was 1.0.70; that check covered `initialize`, `authenticate`, and the image flag only.

**The only supported install paths are the `paseo` CLI and the Paseo app.
Never hand-edit `~/.paseo/config.json`.** `pluginsEnabled` is a root key of
that file and the root schema is strict, so a single mistyped key stops the
whole config from loading. Let the CLI or the app write the entry.

Installing is non-destructive: Paseo's catalog `grok` provider is left alone,
running tabs keep running, and the plugin provider only applies to tabs you
open after the install.

Plugins are per-host. Installing on one daemon does not install on another —
repeat this on every daemon host that should offer the provider.

## 1. Requirements

See [the README](../README.md#requirements) for the full list. In short:

- Paseo `>=0.8.0` (verified on 0.8.0–0.9.1 and 0.11.0-beta.5), with `"pluginsEnabled": true`.
- Grok CLI on the **daemon's** `PATH` (`grok --version` prints 1.0.x). Your
  login shell's `PATH` is not necessarily the daemon's. Login state lives in
  the daemon host's `~/.grok/auth.json`.
- Node.js 20+.
- The `paseo` CLI needs the daemon password (see Method A), or use the app.

## 2. Method A — your terminal

Identical on macOS and Linux. Run every command yourself, on the host where
the Paseo daemon runs. Do not hand this method to an agent: the password
export stays in your shell.

Clone the repository:

```bash
git clone https://github.com/NcityX/paseo-grok-plugin.git ~/paseo-grok-plugin
```

Install dependencies. **Do not skip this** — Paseo compiles the plugin from
the directory you point it at, and the build resolves types out of
`node_modules`. Without it the install fails (see Troubleshooting):

```bash
cd ~/paseo-grok-plugin && npm ci
```

Give the CLI the daemon password. On hosts that store it locally:

```bash
export PASEO_PASSWORD="$(cat ~/.paseo/mobile-password)"
```

Install the plugin:

```bash
paseo plugin install ~/paseo-grok-plugin
```

Confirm it is loaded:

```bash
paseo plugin ls
```

Then open a **new tab** with the **Grok Plugin** provider. Existing tabs are
not migrated.

## 3. Method B — an agent prepares the clone, you install

An agent on the target host may clone the repository and install npm
dependencies. You finish the install from the Paseo app, or from your own
terminal with Method A. The agent does not read the daemon password.

```text
Goal: prepare the paseo-grok-plugin checkout on THIS host at
~/paseo-grok-plugin. Stop after npm ci. The user installs the plugin.

Check these preconditions first. If any fails, stop and report it instead of
guessing or working around it:
- the Paseo app/daemon version is 0.8.0 or later (verified on 0.8.0–0.9.1 and 0.11.0-beta.5). Note that
  `paseo --version` prints the CLI version, which can differ from the daemon
  version; if you cannot determine the daemon version, continue. The plugin
  manifest is checked when the user installs, and a version outside the range
  is refused then.
- `~/.paseo/config.json` has "pluginsEnabled": true (read it; do not write it)
- `grok --version` prints 1.0.x
- `node --version` is 20 or newer

Then run these commands in order:
1. git clone https://github.com/NcityX/paseo-grok-plugin.git ~/paseo-grok-plugin
2. cd ~/paseo-grok-plugin && npm ci

Never do any of these:
- Never read, print, export, or log the daemon password, ~/.paseo/mobile-password,
  or any token.
- Never run paseo plugin install or paseo plugin remove. The user does that
  from the Paseo app, or from their own terminal.
- Never edit ~/.paseo/config.json by hand.
- Never restart, stop, reload or kill the Paseo daemon. That would kill your
  own session.
- Never run git push.

Report at the end:
- that ~/paseo-grok-plugin exists and npm ci succeeded
- that the user installs with the Paseo app, or from their own terminal:
  paseo plugin install ~/paseo-grok-plugin
- that the user must open a NEW tab with the "Grok Plugin" provider to
  actually use it; existing tabs are unaffected.
```

## 4. Verification

`paseo plugin ls` should list the plugin as loaded and running:

```
grok-plugin  running  yes
```

The daemon log should contain, in order, a `Loaded plugin` line for
`grok-plugin`, the provider registration, and `Plugin ready`.

On the daemon host, `grok --version` must print a 1.0.x version. If it works
in your shell but the plugin reports otherwise, the daemon has a different
`PATH`.

Finally, open a new tab with the **Grok Plugin** provider and send one
message.

## 5. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Error: Build failed — Could not resolve type dependency "@getpaseo/protocol/agent-types" imported by server/dialect/compaction.ts` | `npm ci` was not run in the clone | `cd ~/paseo-grok-plugin && npm ci`, remove the leftover entry (next row), install again |
| Install reports the plugin is **already configured**, but it never worked | A failed install still leaves an entry in the config | `paseo plugin remove grok-plugin`, then install again |
| `Password required` | The `paseo` CLI has no daemon password | `export PASEO_PASSWORD=...` in the same shell, or do the install from the Paseo app |
| `grok: command not found`, or the plugin cannot find Grok although your shell can | Grok is not on the **daemon's** `PATH` | Install Grok where the daemon can see it, or give the daemon a `PATH` that includes it, and re-check `~/.grok/auth.json` on that host |
| The provider does not appear in the app | Plugins are per-host — you are looking at a different daemon host | Install on the daemon host you are actually connected to |
| Provider missing in an **existing** tab | The plugin provider applies to newly opened tabs | Open a new tab and pick **Grok Plugin** |

## 6. Uninstall

In your own terminal, with `PASEO_PASSWORD` already set the same way as Method A:

```bash
paseo plugin remove grok-plugin
```

Tabs already using the plugin provider stop working; existing `grok` provider
tabs and the catalog `grok` provider are unaffected. The clone can then be
deleted with `rm -rf ~/paseo-grok-plugin`.
