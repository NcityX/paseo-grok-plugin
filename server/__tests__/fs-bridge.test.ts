import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FsBridge, FsBridgeError, defaultReadOnlyRoots, grokSessionsRoot } from "../fs-bridge";

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "fsbridge-"));

test("a written plan is cached and readable back", async () => {
  const cwd = scratch();
  const bridge = new FsBridge({ cwd });
  const target = path.join(cwd, "plan.md");

  await bridge.writeTextFile({ path: target, content: "step one\nstep two\n" });
  assert.equal(bridge.planText, "step one\nstep two\n");

  const read = await bridge.readTextFile({ path: target });
  assert.equal(read.content, "step one\nstep two\n");
});

test("writing creates missing parent directories", async () => {
  const cwd = scratch();
  const bridge = new FsBridge({ cwd });
  const target = path.join(cwd, "deep", "nested", "plan.md");

  await bridge.writeTextFile({ path: target, content: "plan" });
  assert.equal(fs.readFileSync(target, "utf8"), "plan");
});

test("a missing file raises an error rather than a fake empty success", async () => {
  const cwd = scratch();
  const bridge = new FsBridge({ cwd });

  await assert.rejects(
    () => bridge.readTextFile({ path: path.join(cwd, "nope.md") }),
    (err: unknown) => {
      // Answering `{}` or `{content:""}` here is what makes Grok report
      // "No plan content was found" for a plan that really exists.
      assert.ok(err instanceof FsBridgeError);
      assert.equal(err.code, -32000);
      return true;
    },
  );
});

test("reads are confined to the session roots", async () => {
  const cwd = scratch();
  const outside = scratch();
  const secret = path.join(outside, "auth.json");
  fs.writeFileSync(secret, '{"token":"sk-live-xxxx"}');

  const bridge = new FsBridge({ cwd });
  await assert.rejects(() => bridge.readTextFile({ path: secret }), FsBridgeError);
});

test("a symlink cannot be used to escape the roots", async () => {
  const cwd = scratch();
  const outside = scratch();
  fs.writeFileSync(path.join(outside, "auth.json"), "secret");
  fs.symlinkSync(outside, path.join(cwd, "escape"));

  const bridge = new FsBridge({ cwd });
  await assert.rejects(
    () => bridge.readTextFile({ path: path.join(cwd, "escape", "auth.json") }),
    FsBridgeError,
  );
});

test("the Grok session directory is reachable, since that is where plan.md lives", async () => {
  const home = scratch();
  const sessionDir = path.join(grokSessionsRoot(home), "proj", "sess");
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, "plan.md"), "the plan");

  const bridge = new FsBridge({ cwd: scratch(), extraRoots: [grokSessionsRoot(home)] });
  const read = await bridge.readTextFile({ path: path.join(sessionDir, "plan.md") });
  assert.equal(read.content, "the plan");
  assert.equal(bridge.planText, "the plan");
});

test("relative paths and null bytes are refused", async () => {
  const bridge = new FsBridge({ cwd: scratch() });
  await assert.rejects(() => bridge.readTextFile({ path: "plan.md" }), FsBridgeError);
  await assert.rejects(() => bridge.readTextFile({ path: "" }), FsBridgeError);
  await assert.rejects(() => bridge.readTextFile({ path: "/tmp/a\0b" }), FsBridgeError);
});

test("dot-dot traversal does not escape the roots", async () => {
  const cwd = scratch();
  const bridge = new FsBridge({ cwd });
  await assert.rejects(
    () => bridge.readTextFile({ path: path.join(cwd, "..", "..", "etc", "passwd") }),
    FsBridgeError,
  );
});

test("line and limit slice the result", async () => {
  const cwd = scratch();
  const bridge = new FsBridge({ cwd });
  const target = path.join(cwd, "notes.md");
  await bridge.writeTextFile({ path: target, content: "a\nb\nc\nd\n" });

  assert.equal((await bridge.readTextFile({ path: target, line: 2, limit: 2 })).content, "b\nc");
  assert.equal((await bridge.readTextFile({ path: target })).content, "a\nb\nc\nd\n");
});

test("an unrelated file does not overwrite the cached plan", async () => {
  const cwd = scratch();
  const bridge = new FsBridge({ cwd });
  await bridge.writeTextFile({ path: path.join(cwd, "plan.md"), content: "real plan" });
  await bridge.writeTextFile({ path: path.join(cwd, "other.md"), content: "not the plan" });
  assert.equal(bridge.planText, "real plan");
});

test("a read-only root can be read and cannot be written", async () => {
  const cwd = scratch();
  const skills = scratch();
  const skill = path.join(skills, "paseo", "SKILL.md");
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, "# paseo\n");

  const bridge = new FsBridge({ cwd, readOnlyRoots: [skills] });
  assert.equal((await bridge.readTextFile({ path: skill })).content, "# paseo\n");
  await assert.rejects(
    () => bridge.writeTextFile({ path: skill, content: "rewritten\n" }),
    FsBridgeError,
  );
  assert.equal(fs.readFileSync(skill, "utf8"), "# paseo\n");
});

test("a symlink inside a read-only root cannot escape to a secret", async () => {
  const cwd = scratch();
  const skills = scratch();
  const outside = scratch();
  fs.writeFileSync(path.join(outside, "auth.json"), "secret");
  fs.symlinkSync(outside, path.join(skills, "escape"));

  const bridge = new FsBridge({ cwd, readOnlyRoots: [skills] });
  await assert.rejects(
    () => bridge.readTextFile({ path: path.join(skills, "escape", "auth.json") }),
    FsBridgeError,
  );
});

test("default read-only roots stay off auth.json and the paseo config dir", () => {
  const home = path.join("/Users", "someone");
  const roots = defaultReadOnlyRoots(home);
  const auth = path.join(home, ".grok", "auth.json");
  const outside = [path.join(home, ".paseo"), path.join(home, ".codex", "skills")];

  assert.deepEqual(roots, [
    path.join(home, ".agents", "skills"),
    path.join(home, ".claude", "skills"),
    path.join(home, ".grok", "skills"),
    path.join(home, ".grok", "bundled", "skills"),
    path.join(home, ".grok", "docs"),
    path.join(home, ".grok", "memory-v2"),
  ]);
  for (const root of roots) {
    assert.notEqual(root, path.join(home, ".grok"));
    assert.equal(auth === root || auth.startsWith(root + path.sep), false);
    for (const banned of outside) {
      assert.equal(root === banned || root.startsWith(banned + path.sep), false);
    }
  }
});

for (const kind of ["parent", "target", "traversal", "root swap"]) {
  test(`reads and writes reject ${kind} even when the file exists`, async () => {
    const cwd = scratch();
    const bridge = new FsBridge({ cwd });
    const dir = path.join(cwd, "real");
    fs.mkdirSync(dir);
    const file = path.join(dir, "note");
    fs.writeFileSync(file, "original");
    let target = path.join(cwd, "alias");
    if (kind === "parent") {
      fs.symlinkSync(dir, target);
      target = path.join(target, "note");
    } else if (kind === "target") {
      fs.symlinkSync(file, target);
    } else if (kind === "traversal") {
      target = [cwd, "real", "..", "real", "note"].join(path.sep);
    } else {
      fs.renameSync(cwd, cwd + "-moved");
      fs.symlinkSync(cwd + "-moved", cwd);
      target = file;
    }
    await assert.rejects(bridge.readTextFile({ path: target }), FsBridgeError);
    await assert.rejects(bridge.writeTextFile({ path: target, content: "changed" }), FsBridgeError);
    assert.equal(fs.readFileSync(file, "utf8"), "original");
  });
}

test("a dangling link cannot redirect a first write outside the workspace", async () => {
  const cwd = scratch();
  const outside = path.join(scratch(), "missing");
  const target = path.join(cwd, "note");
  fs.symlinkSync(outside, target);
  await assert.rejects(new FsBridge({ cwd }).writeTextFile({ path: target, content: "data" }), FsBridgeError);
  assert.equal(fs.existsSync(outside), false);
});

test("atomic replacement leaves other hard links unchanged", async () => {
  const cwd = scratch();
  const outside = path.join(scratch(), "original");
  fs.writeFileSync(outside, "original");
  const target = path.join(cwd, "note");
  fs.linkSync(outside, target);
  await new FsBridge({ cwd }).writeTextFile({ path: target, content: "new" });
  assert.equal(fs.readFileSync(outside, "utf8"), "original");
  assert.equal(fs.readFileSync(target, "utf8"), "new");
});

test("a linked optional root stays closed without disabling workspace access", async () => {
  const cwd = scratch();
  const link = path.join(scratch(), "skills");
  fs.symlinkSync(scratch(), link);
  const bridge = new FsBridge({ cwd, readOnlyRoots: [link] });
  await bridge.writeTextFile({ path: path.join(cwd, "note"), content: "ok" });
  await assert.rejects(bridge.readTextFile({ path: path.join(link, "note") }), FsBridgeError);
});
