import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AcpConnector, AcpRemoteError, ReverseRequestLateAnswerError, type ReverseRequestEvent } from "../acp-connector";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", name), "utf8"),
  );

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  written: string[] = [];

  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      this.written.push(chunk.toString());
    });
  }

  /** Frames the connector sent, parsed. */
  frames(): any[] {
    return this.written
      .join("")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
  }

  emitLine(text: string) {
    this.stdout.write(text + "\n");
  }
}

const settle = () => new Promise((r) => setImmediate(r));

test("a response resolves the matching request", async () => {
  const child = new FakeChild();
  const conn = new AcpConnector(child as any);
  const pending = conn.request("session/new", { cwd: "/tmp" });

  const sent = child.frames()[0];
  assert.equal(sent.method, "session/new");
  assert.equal(sent.jsonrpc, "2.0");

  child.emitLine(JSON.stringify({ jsonrpc: "2.0", id: sent.id, result: { sessionId: "s1" } }));
  assert.deepEqual(await pending, { sessionId: "s1" });
  conn.close();
});

test("malformed JSON is surfaced and skipped without killing the session", async () => {
  const child = new FakeChild();
  const conn = new AcpConnector(child as any);
  const bad: string[] = [];
  conn.onUnparsableLine((e) => bad.push(e.line));

  const pending = conn.request("initialize", {});
  child.emitLine("{ this is not json");
  child.emitLine(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));

  assert.deepEqual(await pending, { ok: true });
  assert.equal(bad.length, 1);
  conn.close();
});

test("several frames arriving in one chunk are each dispatched", async () => {
  const child = new FakeChild();
  const conn = new AcpConnector(child as any);
  const notes: string[] = [];
  conn.onNotification((n) => notes.push(n.method));

  child.stdout.write(
    JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { a: 1 } }) +
      "\n" +
      JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { a: 2 } }) +
      "\n",
  );
  await settle();
  assert.deepEqual(notes, ["session/update", "session/update"]);
  conn.close();
});

test("a frame split across chunks is reassembled", async () => {
  const child = new FakeChild();
  const conn = new AcpConnector(child as any);
  const notes: unknown[] = [];
  conn.onNotification((n) => notes.push(n.params));

  const frame = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { half: true } });
  child.stdout.write(frame.slice(0, 12));
  await settle();
  assert.equal(notes.length, 0, "an incomplete line must not dispatch");
  child.stdout.write(frame.slice(12) + "\n");
  await settle();
  assert.deepEqual(notes, [{ half: true }]);
  conn.close();
});

test("the real exit_plan_mode frame is normalised but answered on its original id", async () => {
  const child = new FakeChild();
  const conn = new AcpConnector(child as any);
  const seen: ReverseRequestEvent[] = [];
  conn.onReverseRequest((e) => seen.push(e));

  const real = fixture("exit-plan-mode.request.json");
  child.emitLine(JSON.stringify(real));
  await settle();

  assert.equal(seen.length, 1);
  // Grok sends `_x.ai/...` on the wire; matching only the bare form is how you
  // get -32601 back from a client that actually implements the method.
  assert.equal(seen[0].rawMethod, "_x.ai/exit_plan_mode");
  assert.equal(seen[0].method, "x.ai/exit_plan_mode");
  assert.equal(seen[0].id, real.id);

  conn.respond(seen[0].id, { outcome: "approved" });
  const reply = child.frames().at(-1);
  assert.equal(reply.id, real.id, "the reply must carry the id the frame arrived with");
  assert.deepEqual(reply.result, { outcome: "approved" });
  conn.close();
});

test("an unknown reverse method reaches the handler and is never auto-acked", async () => {
  const child = new FakeChild();
  const conn = new AcpConnector(child as any);
  const seen: string[] = [];
  conn.onReverseRequest((e) => seen.push(e.method));

  child.emitLine(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "_x.ai/something_new", params: {} }));
  await settle();

  assert.deepEqual(seen, ["x.ai/something_new"]);
  assert.equal(child.frames().length, 0, "the connector must not answer on its own");
  conn.close();
});

test("answering the same reverse request twice throws instead of sending twice", async () => {
  const child = new FakeChild();
  const conn = new AcpConnector(child as any);
  conn.onReverseRequest(() => {});

  child.emitLine(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "_x.ai/ask_user_question", params: {} }));
  await settle();

  conn.respond(5, { outcome: "cancelled" });
  assert.throws(() => conn.respond(5, { outcome: "accepted" }), ReverseRequestLateAnswerError);
  assert.equal(child.frames().length, 1);
  conn.close();
});

test("a duplicate response for an already-settled request is ignored", async () => {
  const child = new FakeChild();
  const conn = new AcpConnector(child as any);
  const pending = conn.request("session/new", {});
  const id = child.frames()[0].id;

  child.emitLine(JSON.stringify({ jsonrpc: "2.0", id, result: { first: true } }));
  child.emitLine(JSON.stringify({ jsonrpc: "2.0", id, result: { second: true } }));
  assert.deepEqual(await pending, { first: true });
  conn.close();
});

test("process exit rejects everything still in flight", async () => {
  const child = new FakeChild();
  const conn = new AcpConnector(child as any);
  const pending = conn.request("session/prompt", {});
  child.emit("exit");
  await assert.rejects(pending);
  conn.close();
});

test("a JSON-RPC error response rejects rather than resolving", async () => {
  const child = new FakeChild();
  const conn = new AcpConnector(child as any);
  const pending = conn.request("session/set_config_option", {});
  const id = child.frames()[0].id;

  // The shape Grok really returned when the documented value encoding was used.
  child.emitLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32602,
        message: "Invalid params",
        data: "data did not match any variant of untagged enum SessionConfigOptionValue",
      },
    }),
  );
  await assert.rejects(pending, /Invalid params/);
  conn.close();
});


test("known API errors expose actionable causes without leaking arbitrary response data", () => {
  const error = new AcpRemoteError(-32603, "Internal error", {
    http_status: 402, message: "API error: Grok Build usage balance exhausted", token: "private-value",
  });
  assert.match(error.message, /usage balance exhausted.*402/);
  assert.doesNotMatch(error.message, /private-value/);
  assert.equal(new AcpRemoteError(-32603, "Internal error", { message: "private-value" }).message, "Internal error");
  assert.match(new AcpRemoteError(-32603, "Internal error", { http_status: 401 }).message, /authentication/);
  assert.match(new AcpRemoteError(-32603, "Internal error", { http_status: 429 }).message, /rate limit/);
});
