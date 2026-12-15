import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { buildGrokArgs, isPlanMode, normalizeMethod, PLAN_ACTION, PLAN_DECISIONS, PLUGIN_VERSION } from "../../shared/contracts";
import { collectDiagnosticsSync, describeDiagnostics } from "../diagnostics";
import { resolveGrokBinary, GrokProcess, buildChildEnv } from "../grok-process";
import { parseGrokVersion } from "../diagnostics";

test("--no-leader is present and precedes the stdio subcommand", () => {
  const args = buildGrokArgs({});
  const noLeader = args.indexOf("--no-leader");
  const stdio = args.indexOf("stdio");

  assert.notEqual(noLeader, -1, "--no-leader must always be passed");
  assert.notEqual(stdio, -1);
  // Order is the whole point: `grok agent stdio --no-leader` fails to parse,
  // because --no-leader belongs to `grok agent`, not to `stdio`.
  assert.ok(noLeader < stdio, `--no-leader (${noLeader}) must come before stdio (${stdio})`);
  assert.equal(args[0], "agent");
  assert.equal(args[args.length - 1], "stdio");
});

test("every optional flag still lands before stdio", () => {
  const args = buildGrokArgs({ model: "grok-4.5", effort: "low", alwaysApprove: true });
  const stdio = args.indexOf("stdio");
  for (const flag of ["--no-leader", "--model", "--reasoning-effort", "--always-approve"]) {
    const at = args.indexOf(flag);
    assert.notEqual(at, -1, `${flag} missing`);
    assert.ok(at < stdio, `${flag} must precede stdio`);
  }
  assert.equal(args[args.indexOf("--model") + 1], "grok-4.5");
  assert.equal(args[args.indexOf("--reasoning-effort") + 1], "low");
});

test("alwaysApprove is opt-in, never implicit", () => {
  assert.ok(!buildGrokArgs({}).includes("--always-approve"));
  assert.ok(!buildGrokArgs({ model: "grok-4.6" }).includes("--always-approve"));
});

test("binary resolution order is override then PATH then home fallback", () => {
  const overridden = resolveGrokBinary({ override: "/custom/grok", env: { PATH: "/usr/bin" } });
  assert.deepEqual(overridden, { path: "/custom/grok", source: "override" });

  const noPath = resolveGrokBinary({ env: {} });
  assert.equal(noPath.source, "fallback");
  assert.equal(noPath.path, path.join(os.homedir(), ".local", "bin", "grok"));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grok-bin-"));
  const fake = path.join(dir, "grok");
  fs.writeFileSync(fake, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const fromPath = resolveGrokBinary({ env: { PATH: dir } });
  assert.deepEqual(fromPath, { path: fake, source: "path" });
});

test("spawning never mutates process.env and injects the question timeout for the child only", async () => {
  const before = JSON.stringify(process.env);
  assert.equal(process.env.GROK_ASK_USER_QUESTION_TIMEOUT_ENABLED, undefined);

  // /bin/echo just prints the args and exits; nothing Grok-related is started.
  const proc = new GrokProcess({
    cwd: os.tmpdir(),
    env: { PATH: "/usr/bin:/bin" },
    binaryOverride: "/bin/echo",
  });
  proc.child.on("error", () => {});
  await new Promise<void>((resolve) => proc.child.once("exit", () => resolve()));

  assert.equal(JSON.stringify(process.env), before, "process.env must not be mutated");
  assert.equal(process.env.GROK_ASK_USER_QUESTION_TIMEOUT_ENABLED, undefined);
});

test("a cwd containing spaces survives, and args are never shell-split", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grok probe "));
  assert.ok(dir.includes(" "), "the temp dir under test must actually contain a space");

  const proc = new GrokProcess({
    cwd: dir,
    env: { PATH: "/usr/bin:/bin" },
    binaryOverride: "/bin/echo",
    model: "grok 4.6 spaced",
  });

  // spawnargs proves the exact vector handed to execve: one element per
  // argument, nothing re-parsed by a shell.
  assert.deepEqual(proc.child.spawnargs, ["/bin/echo", ...proc.args]);
  assert.ok(proc.args.includes("grok 4.6 spaced"), "a value with spaces stays one argv element");

  let out = "";
  proc.child.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString();
  });
  const failed: Error[] = [];
  proc.child.on("error", (e: Error) => failed.push(e));

  const code = await new Promise<number | null>((resolve) =>
    proc.child.once("exit", (c: number | null) => resolve(c)),
  );

  // A cwd that did not survive would surface as a spawn error (ENOENT).
  assert.deepEqual(failed, [], "spawning into a path with spaces must not error");
  assert.equal(code, 0);
  assert.equal(out.trim(), proc.args.join(" "));
});

test("no source file hard-codes a developer home directory", () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  for (const rel of ["server/grok-process.ts", "server/diagnostics.ts", "shared/contracts.ts"]) {
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    assert.ok(!/\/Users\/[a-z]/i.test(text), `${rel} must not hard-code an absolute home path`);
  }
});

test("diagnostics parse the real grok version string, not the plugin's", () => {
  const parsed = parseGrokVersion("grok 1.0.34 (3736acbc8658) [stable]");
  assert.equal(parsed.version, "1.0.34");
  assert.equal(parsed.raw, "grok 1.0.34 (3736acbc8658) [stable]");
});

test("method normalisation accepts both the underscored wire form and the bare form", () => {
  assert.equal(normalizeMethod("_x.ai/exit_plan_mode"), "x.ai/exit_plan_mode");
  assert.equal(normalizeMethod("x.ai/exit_plan_mode"), "x.ai/exit_plan_mode");
  assert.equal(normalizeMethod("session/update"), "session/update");
});

test("plan actions map to distinct outcomes and only request-changes keeps plan mode on", () => {
  assert.equal(PLAN_DECISIONS[PLAN_ACTION.implement].outcome, "approved");
  assert.equal(PLAN_DECISIONS[PLAN_ACTION.requestChanges].outcome, "cancelled");
  // Live QA: the wire has only approved/cancelled; quit is cancelled + stopTurn.
  assert.equal(PLAN_DECISIONS[PLAN_ACTION.abandon].outcome, "cancelled");

  assert.equal(PLAN_DECISIONS[PLAN_ACTION.implement].keepPlanMode, false);
  assert.equal(PLAN_DECISIONS[PLAN_ACTION.requestChanges].keepPlanMode, true);
  assert.equal(PLAN_DECISIONS[PLAN_ACTION.abandon].keepPlanMode, false);

  // Dismiss and quit share the wire outcome but must differ in behaviour.
  assert.equal(PLAN_DECISIONS[PLAN_ACTION.requestChanges].stopTurn ?? false, false);
  assert.equal(PLAN_DECISIONS[PLAN_ACTION.abandon].stopTurn, true, "quit must stop the turn and exit plan mode");
});

test("plan state is derived from the plan id, not from matching the off-state id", () => {
  assert.equal(isPlanMode("plan"), true);
  // Grok reports "default" after an approved plan, and "agent" when we set it.
  assert.equal(isPlanMode("default"), false);
  assert.equal(isPlanMode("agent"), false);
  assert.equal(isPlanMode(undefined), false);
});


test("the child inherits HOME, so Grok can find its credentials", () => {
  // Regression: forwarding only Paseo's session env left the child with no
  // HOME, so Grok could not read ~/.grok/auth.json and failed to authenticate
  // with no visible error.
  const env = buildChildEnv({}, { HOME: "/Users/someone", PATH: "/usr/bin", USER: "someone" });
  assert.equal(env.HOME, "/Users/someone");
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.USER, "someone");
});

test("the session env overrides the inherited base, and our overrides win last", () => {
  const env = buildChildEnv(
    { HOME: "/session/home", EXTRA: "from-session", GROK_ASK_USER_QUESTION_TIMEOUT_ENABLED: "1" },
    { HOME: "/base/home", PATH: "/usr/bin" },
  );
  assert.equal(env.HOME, "/session/home", "the session wins over the inherited value");
  assert.equal(env.PATH, "/usr/bin", "inherited values the session did not set survive");
  assert.equal(env.EXTRA, "from-session");
  // The question timeout is ours to decide; a stale session value must not
  // reintroduce the 30-minute expiry we deliberately disable.
  assert.equal(env.GROK_ASK_USER_QUESTION_TIMEOUT_ENABLED, "0");
});

test("building the child env never writes to process.env", () => {
  const before = JSON.stringify(process.env);
  buildChildEnv({ SOMETHING_NEW: "x" });
  assert.equal(JSON.stringify(process.env), before);
  assert.equal(process.env.SOMETHING_NEW, undefined);
});

test("registration diagnostics report the real grok --version, or a clear unavailable message", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grok-diag-"));
  const fake = path.join(dir, "grok");
  fs.writeFileSync(fake, "#!/bin/sh\necho 'grok 1.0.34 (abc123) [stable]'\n", { mode: 0o755 });
  const ok = collectDiagnosticsSync({ binaryOverride: fake });
  assert.equal(ok.grok.available, true);
  assert.equal(ok.grok.version?.version, "1.0.34");
  assert.equal(describeDiagnostics(ok), `Grok CLI 1.0.34 (${fake})`);

  const missing = collectDiagnosticsSync({ binaryOverride: path.join(dir, "nope") });
  assert.equal(missing.grok.available, false);
  assert.match(describeDiagnostics(missing), /unavailable/);
});

test("PLUGIN_VERSION mirrors package.json", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const pkg = JSON.parse(fs.readFileSync(path.join(here, "..", "..", "package.json"), "utf8")) as { version: string };
  assert.equal(PLUGIN_VERSION, pkg.version);
});

test("bundled server/shared code never references import.meta (undefined inside the Paseo plugin host)", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const roots = [path.join(here, ".."), path.join(here, "..", "..", "shared")];
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "__tests__") walk(full); continue; }
      if (!/\.(ts|tsx)$/.test(entry.name)) continue;
      if (fs.readFileSync(full, "utf8").includes("import" + ".meta")) offenders.push(full);
    }
  };
  roots.forEach(walk);
  assert.deepEqual(offenders, []);
});
