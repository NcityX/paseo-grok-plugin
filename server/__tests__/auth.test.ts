import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createAuthHandlers, parseDeviceLogin, readCredentialSummary, stripAnsi, tailLines } from "../auth";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_LOGIN = path.join(here, "fake-grok-login.mjs");
fs.chmodSync(FAKE_LOGIN, 0o755);

const nodeDir = path.dirname(process.execPath);

interface Harness {
  home: string;
  handlers: ReturnType<typeof createAuthHandlers>;
}

function setup(mode: "approve" | "fail" | "hang", extra: { urlTimeoutMs?: number; binary?: string } = {}): Harness {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "grok-auth-home-"));
  const handlers = createAuthHandlers({
    binaryOverride: extra.binary ?? FAKE_LOGIN,
    env: { PATH: `${nodeDir}:/usr/bin:/bin`, HOME: home, FAKE_LOGIN_MODE: mode },
    homeDir: home,
    urlTimeoutMs: extra.urlTimeoutMs,
  });
  return { home, handlers };
}

test("device login output parses into url and code, ANSI stripped, code from the query param", () => {
  const raw = "  \u001b[36mhttps://accounts.x.ai/oauth2/device?user_code=YJSH-CDR3\u001b[0m\n\nConfirm:\n\n  ABCD-EFGH\n";
  assert.deepEqual(parseDeviceLogin(raw), {
    url: "https://accounts.x.ai/oauth2/device?user_code=YJSH-CDR3",
    code: "YJSH-CDR3",
  });
  assert.equal(parseDeviceLogin("Waiting for authorization..."), undefined);
  assert.equal(stripAnsi("\u001b[1mbold\u001b[0m"), "bold");
  assert.equal(tailLines("a\n\nb\n\u001b[31mc\u001b[0m\n", 2), "b\nc");
});

test("credential summary exposes only email and expiry, never the secrets", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "grok-auth-cred-"));
  assert.equal(readCredentialSummary(home), undefined, "missing file means not logged in");

  fs.mkdirSync(path.join(home, ".grok"));
  fs.writeFileSync(
    path.join(home, ".grok", "auth.json"),
    JSON.stringify({
      "https://auth.x.ai::client": {
        email: "user@example.com",
        expires_at: "2000-01-01T00:00:00Z",
        key: "SECRET",
        refresh_token: "SECRET",
      },
    }),
  );
  const summary = readCredentialSummary(home);
  assert.deepEqual(summary, { email: "user@example.com", expiresAt: "2000-01-01T00:00:00Z" });
  assert.ok(!JSON.stringify(summary).includes("SECRET"));
});

test("status reports binary, not logged in, and no login in progress before anything happens", async () => {
  const { handlers } = setup("approve");
  const status = await handlers.status({});
  assert.equal(status.binaryFound, true);
  assert.equal(status.loggedIn, false);
  assert.equal(status.email, undefined);
  assert.equal(status.loginInProgress, false);

  const missing = setup("approve", { binary: path.join(os.tmpdir(), "definitely-not-grok") });
  assert.equal((await missing.handlers.status({})).binaryFound, false);
});

test("login start parses url and code, wait resolves ok, and status then shows the account", async () => {
  const { home, handlers } = setup("approve");
  const started = await handlers.loginStart({});
  assert.match(started.loginId, /^[0-9a-f-]{36}$/);
  assert.equal(started.url, "https://accounts.x.ai/oauth2/device?user_code=YJSH-CDR3");
  assert.equal(started.code, "YJSH-CDR3");

  const during = await handlers.status({});
  assert.equal(during.loginInProgress, true);

  const waited = await handlers.loginWait({ loginId: started.loginId });
  assert.deepEqual(waited, { outcome: "ok" });
  assert.ok(fs.existsSync(path.join(home, ".grok", "auth.json")), "the fake wrote the credential file");

  const after = await handlers.status({});
  assert.equal(after.loggedIn, true);
  assert.equal(after.email, "user@example.com");
  assert.equal(after.expiresAt, "2099-01-01T00:00:00Z");
  assert.equal(after.expired, false);
  assert.equal(after.loginInProgress, false);
  assert.ok(!JSON.stringify(after).includes("SECRET"), "status must never carry token material");

  const logout = await handlers.logout({});
  assert.deepEqual(logout, { ok: true });
  assert.equal((await handlers.status({})).loggedIn, false);
});

test("a denied login reports failed with the tail of Grok's output", async () => {
  const { handlers } = setup("fail");
  const started = await handlers.loginStart({});
  const waited = await handlers.loginWait({ loginId: started.loginId });
  assert.equal(waited.outcome, "failed");
  assert.match(waited.message ?? "", /Authorization denied/);
  assert.ok(!(waited.message ?? "").includes("\u001b["), "message must be ANSI-free");
  assert.equal((await handlers.status({})).loginInProgress, false);
});

test("cancel terminates a hanging login and wait reports cancelled", async () => {
  const { handlers } = setup("hang");
  const started = await handlers.loginStart({});
  const waiting = handlers.loginWait({ loginId: started.loginId });

  assert.deepEqual(await handlers.loginCancel({ loginId: started.loginId }), { cancelled: true });
  assert.deepEqual(await waiting, { outcome: "cancelled" });
  assert.deepEqual(await handlers.loginCancel({ loginId: started.loginId }), { cancelled: false });
  assert.equal((await handlers.status({})).loginInProgress, false);
});

test("waiting on an unknown login id is reported, not thrown", async () => {
  const { handlers } = setup("approve");
  assert.deepEqual(await handlers.loginWait({ loginId: "nope" }), { outcome: "unknown" });
  assert.deepEqual(await handlers.loginCancel({ loginId: "nope" }), { cancelled: false });
});

test("a second login start is rejected while one is in progress", async () => {
  const { handlers } = setup("hang");
  const started = await handlers.loginStart({});
  await assert.rejects(handlers.loginStart({}), /already in progress/);
  await handlers.loginCancel({ loginId: started.loginId });
  await handlers.loginWait({ loginId: started.loginId });
  // Once it has settled a new login may begin.
  const again = await handlers.loginStart({});
  assert.notEqual(again.loginId, started.loginId);
  handlers.dispose();
  await handlers.loginWait({ loginId: again.loginId });
});

test("dispose kills a hanging login", async () => {
  const { handlers } = setup("hang");
  const started = await handlers.loginStart({});
  const waiting = handlers.loginWait({ loginId: started.loginId });
  handlers.dispose();
  assert.deepEqual(await waiting, { outcome: "cancelled" });
  assert.equal((await handlers.status({})).loginInProgress, false);
  handlers.dispose(); // idempotent
});

test("login start rejects when the binary exits without printing a URL", async () => {
  const { handlers } = setup("approve", { binary: "/bin/echo" });
  await assert.rejects(handlers.loginStart({}), /before printing a login URL/);
  assert.equal((await handlers.status({})).loginInProgress, false);
});

test("login start rejects when the binary cannot be spawned", async () => {
  const { handlers } = setup("approve", { binary: path.join(os.tmpdir(), "definitely-not-grok") });
  await assert.rejects(handlers.loginStart({}), /Could not run/);
  const logout = await handlers.logout({});
  assert.equal(logout.ok, false);
  assert.match(logout.message ?? "", /Could not run/);
});

test("failure diagnostics and debug logs omit both copies of the device code", async (t) => {
  const logs: string[] = [];
  t.mock.method(console, "log", (message: string) => logs.push(message));
  const { handlers } = setup("fail");
  const { loginId, code } = await handlers.loginStart({});
  const result = await handlers.loginWait({ loginId });
  assert.ok(logs.length);
  assert.ok(!logs.join("\n").includes(code));
  assert.ok(!result.message?.includes(code));
});

test("diagnostics mask bearer, API, authorization and environment secrets", async () => {
  const auth = await import("../auth");
  const text = auth.redactDiagnostic(
    'denied Bearer fakeBearer== xai-fakeXai sk-proj-fakeKey device_code=opaqueDevice "auth_code":"opaqueCode" opaqueEnv',
    { SERVICE_SECRET: "opaqueEnv" },
  );
  assert.match(text, /denied/);
  assert.doesNotMatch(text, /fake|opaque/);
});

test("a short environment secret cannot interfere with credential recognition", async () => {
  const { redactDiagnostic } = await import("../auth");
  assert.doesNotMatch(redactDiagnostic("Bearer opaque xai-hidden", { SERVICE_KEY: "a" }), /que|hidden/);
});
