import test from "node:test";
import assert from "node:assert/strict";

import {
  OutboundRequestRegistry,
  ReverseRequestRegistry,
  DuplicateOutboundRequestError,
} from "../pending-requests";

test("an outbound request resolves exactly once", async () => {
  const reg = new OutboundRequestRegistry();
  const promise = reg.register<string>(1);
  assert.equal(reg.resolve(1, "ok"), true);
  assert.equal(await promise, "ok");
  // The id is gone, so a duplicate response has nothing to land on.
  assert.equal(reg.resolve(1, "again"), false);
  assert.equal(reg.has(1), false);
});

test("registering the same outbound id twice is refused without disturbing the first", async () => {
  const reg = new OutboundRequestRegistry();
  const first = reg.register<string>(7);

  // The duplicate rejects; the original stays live and still resolves normally.
  await assert.rejects(reg.register(7), DuplicateOutboundRequestError);
  assert.equal(reg.resolve(7, "first wins"), true);
  assert.equal(await first, "first wins");
});

test("a dead process rejects every in-flight request", async () => {
  const reg = new OutboundRequestRegistry();
  const a = reg.register(1);
  const b = reg.register(2);
  reg.rejectAll(new Error("grok exited"));

  await assert.rejects(a, /grok exited/);
  await assert.rejects(b, /grok exited/);
  assert.equal(reg.has(1), false);
  assert.equal(reg.has(2), false);
});

test("a reverse request can be answered once and only once", () => {
  const reg = new ReverseRequestRegistry();
  reg.register(10);
  assert.equal(reg.isPending(10), true);

  assert.deepEqual(reg.answer(10), { status: "answered" });
  // A second click on the same card must not send a second reply to Grok.
  assert.deepEqual(reg.answer(10), { status: "late", reason: "already-answered" });
  assert.equal(reg.isPending(10), false);
});

test("an expired reverse request reports late instead of accepting the answer", async () => {
  const reg = new ReverseRequestRegistry();
  reg.register(11, 5);
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(reg.isPending(11), false);
  assert.deepEqual(reg.answer(11), { status: "late", reason: "expired" });
});

test("explicit expiry beats a later answer", () => {
  const reg = new ReverseRequestRegistry();
  reg.register(12);
  reg.expire(12);
  assert.deepEqual(reg.answer(12), { status: "late", reason: "expired" });
});

test("an answer to an id we never saw is reported, never attached to another rpc", () => {
  const reg = new ReverseRequestRegistry();
  reg.register(20);
  // A stale submission carrying a dead id must not be absorbed by the live one.
  assert.deepEqual(reg.answer(19), { status: "late", reason: "unknown" });
  assert.equal(reg.isPending(20), true, "the live request must stay pending");
});

test("clear() drops every entry and its timer", () => {
  const reg = new ReverseRequestRegistry();
  reg.register(1, 1000);
  reg.register(2, 1000);
  reg.clear();
  assert.equal(reg.isPending(1), false);
  assert.equal(reg.isPending(2), false);
});
