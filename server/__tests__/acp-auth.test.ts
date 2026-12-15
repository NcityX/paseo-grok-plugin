import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chooseAuthMethod } from "../acp-auth";
import { withNativeClient } from "../native-client";

const methods = (...ids: string[]) => ids.map((id) => ({ id, name: id }));

test("chooseAuthMethod prefers a non-empty XAI_API_KEY when that method is advertised", () => {
  assert.equal(
    chooseAuthMethod(methods("xai.api_key", "cached_token", "grok.com"), { XAI_API_KEY: "present" }),
    "xai.api_key",
  );
});

test("chooseAuthMethod uses cached_token when the api key is missing, blank, or not advertised", () => {
  assert.equal(chooseAuthMethod(methods("xai.api_key", "cached_token"), {}), "cached_token");
  assert.equal(chooseAuthMethod(methods("xai.api_key", "cached_token"), { XAI_API_KEY: "   " }), "cached_token");
  assert.equal(chooseAuthMethod(methods("cached_token", "grok.com"), { XAI_API_KEY: "present" }), "cached_token");
  assert.equal(chooseAuthMethod(["cached_token"], {}), "cached_token");
});

test("chooseAuthMethod skips authenticate when neither headless method is usable", () => {
  assert.equal(chooseAuthMethod(methods("grok.com"), { XAI_API_KEY: "present" }), undefined);
  assert.equal(chooseAuthMethod(methods("xai.api_key"), {}), undefined);
  assert.equal(chooseAuthMethod([], { XAI_API_KEY: "present" }), undefined);
  assert.equal(chooseAuthMethod(undefined, { XAI_API_KEY: "present" }), undefined);
});

test("withNativeClient authenticates before the management request", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "grok native "));
  const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-grok.mjs");
  fs.chmodSync(fake, 0o755);
  try {
    await withNativeClient(async (client) => {
      await client.request("session/list", {});
    }, {
      cwd,
      binaryOverride: fake,
      env: { PATH: process.env.PATH ?? "", FAKE_AUTH_METHODS: "cached_token,grok.com" },
    });
    const calls = JSON.parse(fs.readFileSync(path.join(cwd, "calls.json"), "utf8")) as Array<{ method: string; methodId: string | null }>;
    const init = calls.findIndex((c) => c.method === "initialize");
    const auth = calls.findIndex((c) => c.method === "authenticate");
    const list = calls.findIndex((c) => c.method === "session/list");
    assert.ok(init >= 0 && auth > init && list > auth);
    assert.equal(calls[auth]?.methodId, "cached_token");
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
