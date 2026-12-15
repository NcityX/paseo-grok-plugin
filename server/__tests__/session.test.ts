import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { GrokSession } from "../session";
import { PLAN_ACTION, PERSISTENCE_VERSION } from "../../shared/contracts";
import type {
  ProviderEvent,
  ProviderPermissionRequest,
  ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import type { GrokSessionOptions } from "../session";


function timeoutSignal(ms: number): AbortSignal {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms).unref();
  return controller.signal;
}

const FAKE_GROK = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-grok.mjs");
fs.chmodSync(FAKE_GROK, 0o755);

const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));

interface Harness {
  session: GrokSession;
  cwd: string;
  events: ProviderEvent[];
  permissions: () => ProviderPermissionRequest[];
  dispose: () => Promise<void>;
}

async function open(overrides: Partial<GrokSessionOptions> = {}): Promise<Harness> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "grok session "));
  const events: ProviderEvent[] = [];

  const session = new GrokSession({
    sessionId: "paseo-1",
    cwd,
    env: { PATH: process.env.PATH ?? "" },
    permissionMode: "ask",
    binaryOverride: FAKE_GROK,
    openRequestId: "open-req-1",
    emit: (event) => events.push(event),
    ...overrides,
  });

  try {
    await session.start();
  } catch (err) {
    await session.close();
    throw err;
  }
  await settle();

  return {
    session,
    cwd,
    events,
    permissions: () =>
      events.filter((e) => e.type === "session.permission").map((e) => (e as { request: ProviderPermissionRequest }).request),
    dispose: () => session.close(),
  };
}

test("a session starts, becomes ready, and persists what it learned", async () => {
  const h = await open();
  try {
    // Paseo finishes createAgent only on a session.ready that echoes the open
    // requestId; without it the agent never appears (observed live: open logged
    // "ready", list_agents stayed empty).
    const ready = h.events.find((e) => e.type === "session.ready");
    assert.ok(ready);
    assert.equal((ready as { requestId?: string }).requestId, "open-req-1");
    const persisted = h.session.snapshot();
    assert.equal(persisted?.grokSessionId, "fake-session-1");
    // The effort Grok confirmed, not one we assumed.
    assert.equal(persisted?.confirmedEffort, "high");
  } finally {
    await h.dispose();
  }
});

test("a plan decision reaches the live RPC exactly once", async () => {
  const h = await open();
  try {
    await h.session.prompt("TRIGGER_PLAN");
    await settle();

    const cards = h.permissions();
    assert.equal(cards.length, 1);
    assert.equal(cards[0].kind, "plan");

    const first = await h.session.respondToPermission(cards[0].id, {
      behavior: "allow",
      selectedActionId: PLAN_ACTION.implement,
    });
    assert.equal(first, true, "the first decision must be delivered");

    // A second click, a relayed duplicate, a retry — none of them may send a
    // second approval to Grok.
    const second = await h.session.respondToPermission(cards[0].id, {
      behavior: "allow",
      selectedActionId: PLAN_ACTION.implement,
    });
    assert.equal(second, false, "a repeat decision must not be delivered again");

    assert.ok(h.events.some((e) => e.type === "session.permission_resolved"));
  } finally {
    await h.dispose();
  }
});

test("approving a plan turns plan mode off; requesting changes keeps it on", async () => {
  const h = await open({ planMode: true });
  try {
    assert.equal(h.session.planMode, true);

    await h.session.prompt("TRIGGER_PLAN");
    await settle();
    const card = h.permissions()[0];

    await h.session.respondToPermission(card.id, {
      behavior: "deny",
      selectedActionId: PLAN_ACTION.requestChanges,
      message: "narrow the scope",
    });
    await settle();
    assert.equal(h.session.planMode, true, "requesting changes must keep planning alive");
  } finally {
    await h.dispose();
  }
});

test("an unknown permission id is reported rather than guessed at", async () => {
  const h = await open();
  try {
    assert.equal(await h.session.respondToPermission("no-such-permission", { behavior: "allow" }), false);
  } finally {
    await h.dispose();
  }
});

test("a question card maps answers back to the original question text", async () => {
  const h = await open();
  try {
    await h.session.prompt("TRIGGER_QUESTION");
    await settle();

    const card = h.permissions().find((c) => c.kind === "question");
    assert.ok(card, "a question card must open");

    const questions = (card.input as { questions: Array<{ header: string }> }).questions;
    assert.equal(questions.length, 1);

    const delivered = await h.session.respondToPermission(card.id, {
      behavior: "allow",
      updatedInput: { answers: { [questions[0].header]: "postgres" } },
    });
    assert.equal(delivered, true);
  } finally {
    await h.dispose();
  }
});

test("usage is reported from the prompt result", async () => {
  const h = await open();
  try {
    await h.session.prompt("hello");
    await settle();

    const usage = h.events.find((e) => e.type === "session.usage");
    assert.ok(usage, "usage must be emitted");
    const value = (usage as { usage: ProviderUsage }).usage;
    assert.equal(value.contextWindowUsedTokens, 1234);
    assert.equal(value.inputTokens, 1000);
  } finally {
    await h.dispose();
  }
});

test("an image is refused before a turn starts when the CLI does not accept images", async () => {
  const h = await open();
  try {
    const turnsBefore = h.events.filter((e) => e.type === "session.turn").length;
    assert.throws(
      () => h.session.startTurn([{ type: "image", data: "QUJD", mimeType: "image/png" }]),
      /does not accept image input/,
    );
    assert.equal(h.events.filter((e) => e.type === "session.turn").length, turnsBefore);
  } finally {
    await h.dispose();
  }
});

function readCalls(cwd: string): Array<{ method: string; methodId: string | null }> {
  return JSON.parse(fs.readFileSync(path.join(cwd, "calls.json"), "utf8")) as Array<{ method: string; methodId: string | null }>;
}

test("authenticate with cached_token sits between initialize and session/new", async () => {
  const h = await open({ env: { PATH: process.env.PATH ?? "", FAKE_AUTH_METHODS: "cached_token,grok.com" } });
  try {
    const calls = readCalls(h.cwd);
    const init = calls.findIndex((c) => c.method === "initialize");
    const auth = calls.findIndex((c) => c.method === "authenticate");
    const opened = calls.findIndex((c) => c.method === "session/new");
    assert.ok(init >= 0 && auth > init && opened > auth);
    assert.equal(calls[auth]?.methodId, "cached_token");
    assert.equal(calls.filter((c) => c.method === "authenticate").length, 1);
  } finally {
    await h.dispose();
  }
});

test("authenticate with cached_token sits between initialize and session/load", async () => {
  const h = await open({
    env: { PATH: process.env.PATH ?? "", FAKE_AUTH_METHODS: "cached_token,grok.com" },
    resume: { version: PERSISTENCE_VERSION, grokSessionId: "fake-session-1", cwd: "/tmp", permissionMode: "ask", planMode: false },
  });
  try {
    const calls = readCalls(h.cwd);
    const init = calls.findIndex((c) => c.method === "initialize");
    const auth = calls.findIndex((c) => c.method === "authenticate");
    const opened = calls.findIndex((c) => c.method === "session/load");
    assert.ok(init >= 0 && auth > init && opened > auth);
    assert.equal(calls[auth]?.methodId, "cached_token");
  } finally {
    await h.dispose();
  }
});

test("a grok.com-only auth list does not send authenticate", async () => {
  const h = await open({ env: { PATH: process.env.PATH ?? "", FAKE_AUTH_METHODS: "grok.com" } });
  try {
    assert.ok(h.events.some((e) => e.type === "session.ready"));
    const calls = readCalls(h.cwd);
    assert.equal(calls.some((c) => c.method === "authenticate"), false);
    assert.ok(calls.some((c) => c.method === "session/new"));
  } finally {
    await h.dispose();
  }
});

test("an authenticate error rejects open before a session exists", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "grok session "));
  const events: ProviderEvent[] = [];
  const session = new GrokSession({
    sessionId: "paseo-auth-fail",
    cwd,
    env: { PATH: process.env.PATH ?? "", FAKE_AUTH_ERROR: "1" },
    permissionMode: "ask",
    binaryOverride: FAKE_GROK,
    openRequestId: "open-auth-fail",
    emit: (event) => events.push(event),
  });
  try {
    await assert.rejects(session.start(), /authenticate failed/);
    assert.equal(events.some((e) => e.type === "session.ready"), false);
    const calls = readCalls(cwd);
    assert.ok(calls.some((c) => c.method === "authenticate"));
    assert.equal(calls.some((c) => c.method === "session/new" || c.method === "session/load"), false);
  } finally {
    try { await session.close(); } catch { /* start() already closed the connector */ }
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("an image prompt is forwarded when initialize advertises images", async () => {
  const h = await open({ env: { PATH: process.env.PATH ?? "", FAKE_IMAGE: "1" } });
  try {
    h.session.startTurn([{ type: "image", data: "data:image/png;base64,QUJD", mimeType: "image/png" }]);
    let prompt: unknown;
    for (let i = 0; i < 20 && prompt === undefined; i++) {
      try {
        prompt = JSON.parse(fs.readFileSync(path.join(h.cwd, "last-prompt.json"), "utf8"));
      } catch {
        await settle(25);
      }
    }
    assert.deepEqual(prompt, [{ type: "image", data: "QUJD", mimeType: "image/png" }]);
  } finally {
    await h.dispose();
  }
});

test("setModel sends the model Grok confirms and rewrites xhigh on grok-4.5 to high", async () => {
  const h = await open();
  try {
    assert.equal(await h.session.setEffort("xhigh"), "xhigh");
    assert.equal(await h.session.setModel("grok-4.5"), "grok-4.5");
    // model_changed can arrive after the RPC and repeat the illegal effort.
    await settle(80);
    assert.equal(h.session.model, "grok-4.5");
    assert.equal(h.session.confirmedEffort, "high");
    assert.equal(h.session.snapshot()?.model, "grok-4.5");
  } finally {
    await h.dispose();
  }
});

test("effort adopts what Grok confirms, not what was requested", async () => {
  const h = await open();
  try {
    const confirmed = await h.session.setEffort("low");
    assert.equal(confirmed, "low");
    assert.equal(h.session.snapshot()?.confirmedEffort, "low");
  } finally {
    await h.dispose();
  }
});

test("two sessions are separate processes with separate permission state", async () => {
  const a = await open({ sessionId: "tab-a", permissionMode: "always-approve" });
  const b = await open({ sessionId: "tab-b", permissionMode: "ask" });
  try {
    // Distinct Grok session objects, each with its own child.
    assert.notEqual(a.session, b.session);
    assert.equal(a.session.snapshot()?.permissionMode, "always-approve");
    assert.equal(b.session.snapshot()?.permissionMode, "ask");

    // Changing A must leave B alone.
    await a.session.setEffort("low");
    assert.equal(b.session.snapshot()?.confirmedEffort, "high");
    assert.equal(b.session.snapshot()?.permissionMode, "ask");
  } finally {
    await a.dispose();
    await b.dispose();
  }
});

test("closing a session expires anything still waiting on a human", async () => {
  const h = await open();
  try {
    await h.session.prompt("TRIGGER_PLAN");
    await settle();
    const card = h.permissions()[0];

    await h.session.close();

    // The card outlived its RPC. A late click must be refused, not delivered
    // to a dead process or re-aimed at some newer request.
    assert.equal(
      await h.session.respondToPermission(card.id, {
        behavior: "allow",
        selectedActionId: PLAN_ACTION.implement,
      }),
      false,
    );
  } finally {
    await h.dispose();
  }
});


test("streamed chunks become one assistant message, not one row per chunk", async () => {
  const h = await open();
  try {
    await h.session.prompt("say hello");
    await settle();

    const items = h.events.filter((e) => e.type === "timeline.item");
    const messages = items
      .map((e) => (e as { item: { type: string; id: string; text?: string } }).item)
      .filter((i) => i.type === "assistant_message");

    assert.ok(messages.length > 0, "the answer must reach the timeline at all");
    // Same id throughout, so Paseo replaces the row instead of stacking one
    // row per fragment.
    assert.equal(new Set(messages.map((m) => m.id)).size, 1);
    assert.equal(messages.at(-1)?.text, "Hello there", "chunks must accumulate, not overwrite");
  } finally {
    await h.dispose();
  }
});

test("compaction on the vendor channel `_x.ai/session_notification` reaches the timeline (QA-12)", async () => {
  const h = await open();
  try {
    await h.session.prompt("TRIGGER_COMPACT");
    await settle();
    const items = h.events
      .filter((e) => e.type === "timeline.item")
      .map((e) => (e as { item: { type: string } }).item);
    const compaction = items.filter((i: { type: string }) => i.type === "plugin");
    assert.ok(compaction.length > 0, "auto_compact_completed must not be dropped by the session/update-only filter");
  } finally {
    await h.dispose();
  }
});

test("a turn reports started and completed", async () => {
  const h = await open();
  try {
    await h.session.prompt("hi");
    await settle();
    const turns = h.events.filter((e) => e.type === "session.turn") as Array<{ state: string }>;
    assert.deepEqual(turns.map((t) => t.state), ["started", "completed"]);
  } finally {
    await h.dispose();
  }
});

test("interrupt cancels the running turn instead of completing it", async () => {
  const h = await open();
  const running = h.session.prompt("SLOW please");
  await settle();
  assert.ok(h.events.some((e) => e.type === "session.turn" && e.state === "started"));
  h.session.interrupt();
  await running;
  const turns = h.events.filter((e) => e.type === "session.turn").map((e) => (e as { state: string }).state);
  assert.deepEqual(turns, ["started", "canceled"]);
  await h.session.close();
});

test("config change hook fires when Grok confirms a plan-mode change", async () => {
  let changes = 0;
  const h = await open({ onConfigChanged: () => { changes += 1; } });
  const before = changes;
  await h.session.setPlanMode(true);
  await settle();
  assert.ok(changes > before, "onConfigChanged should fire after a confirmed plan-mode change");
  assert.equal(h.session.planMode, true);
  await h.session.close();
});


test("a Grok tool permission request becomes a tool card and the choice reaches the RPC once", async () => {
  const h = await open();
  const turn = h.session.prompt("TRIGGER_TOOL");
  await settle();
  const card = h.permissions().find((p) => p.kind === "tool");
  assert.ok(card, "tool card should be emitted");
  assert.ok(card.actions?.some((a) => a.id === "allow_once"));
  assert.equal(await h.session.respondToPermission(card.id, { behavior: "allow", selectedActionId: "allow_once" }), true);
  assert.equal(await h.session.respondToPermission(card.id, { behavior: "allow", selectedActionId: "allow_once" }), false);
  await turn;
  await h.session.close();
});

test("startTurn returns immediately and a card mid-prompt is delivered before the turn ends", async () => {
  const h = await open();
  const turnId = h.session.startTurn("SLOW please");
  assert.ok(turnId, "startTurn returns a turn id synchronously");
  await settle();
  // The turn is reported STARTED but not yet completed while the prompt is open.
  const turnStates = h.events
    .filter((e) => e.type === "session.turn" && (e as { turnId?: string }).turnId === turnId)
    .map((e) => (e as { state: string }).state);
  assert.deepEqual(turnStates, ["started"], "turn is open, not completed, while the prompt is in flight");
  // The permission card raised mid-prompt is delivered during the open turn.
  const card = h.permissions().find((p) => p.kind === "tool");
  assert.ok(card, "a card raised while the prompt is open is delivered, not withheld until the turn ends");
  // Resolving the card and cancelling settles the turn.
  await h.session.respondToPermission(card.id, { behavior: "deny", selectedActionId: "reject_once" });
  h.session.interrupt();
  await settle();
  const finalStates = h.events
    .filter((e) => e.type === "session.turn" && (e as { turnId?: string }).turnId === turnId)
    .map((e) => (e as { state: string }).state);
  assert.ok(finalStates.includes("canceled") || finalStates.includes("completed"), "the turn settles after cancel");
  await h.session.close();
});

test("quit plan leaves plan mode, keeps the session alive, and never re-presents the plan", async () => {
  const h = await open();
  await h.session.setPlanMode(true);
  const turn = h.session.prompt("TRIGGER_PLAN");
  await settle();
  const card = h.permissions().find((p) => p.kind === "plan");
  assert.ok(card);
  await h.session.respondToPermission(card.id, { behavior: "deny", selectedActionId: "grok.plan.abandon" });
  await turn;
  await settle();
  assert.equal(h.session.planMode, false, "quit must leave plan mode");
  const resolved = h.events.some((e) => e.type === "session.permission_resolved");
  assert.ok(resolved, "the card is resolved promptly");
  // Session still answers afterwards.
  await h.session.prompt("hello again");
  assert.ok(h.events.some((e) => e.type === "session.turn" && (e as { state: string }).state === "completed"));
  await h.session.close();
});

test("request changes resolves the card immediately instead of waiting for the revision turn", async () => {
  const h = await open();
  await h.session.setPlanMode(true);
  const turn = h.session.prompt("TRIGGER_PLAN");
  await settle();
  const card = h.permissions().find((p) => p.kind === "plan")!;
  const started = Date.now();
  await h.session.respondToPermission(card.id, { behavior: "deny", selectedActionId: "grok.plan.request_changes", message: "add v2" });
  assert.ok(Date.now() - started < 1000, "respondToPermission must not block on the follow-up turn");
  await turn;
  await settle();
  assert.equal(h.session.planMode, true, "plan mode stays on for request changes");
  await h.session.close();
});

test("slash commands from initialize reach the composer after session.ready", async () => {
  const h = await open();
  try {
    const types = h.events.map((e) => e.type);
    const ready = types.indexOf("session.ready");
    const commands = types.indexOf("session.commands");
    assert.ok(commands > ready, "commands must follow ready so the host has a session to attach them to");

    const list = (h.events[commands] as { commands: Array<{ name: string; argumentHint?: string }> }).commands;
    assert.deepEqual(
      list.map((c) => c.name),
      ["compact", "context"],
      "always-approve stays hidden",
    );
    assert.equal(list[0]?.argumentHint, "optional context");
    assert.deepEqual(h.session.commands.map((c) => c.name), ["compact", "context"]);
  } finally {
    await h.dispose();
  }
});

const paseoMcp = {
  paseo: { type: "http" as const, url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=test", headers: { Authorization: "Bearer secret" } },
};

function readOpens(cwd: string): Array<{ method: string; names: string[] }> {
  return JSON.parse(fs.readFileSync(path.join(cwd, "mcp-open.json"), "utf8")) as Array<{ method: string; names: string[] }>;
}

async function assertCompatProbe(cwd: string): Promise<string> {
  const [server] = JSON.parse(fs.readFileSync(path.join(cwd, "mcp-servers.json"), "utf8"));
  assert.notEqual(server.url, paseoMcp.paseo.url);
  assert.deepEqual(server.headers, [{ name: "Authorization", value: "Bearer secret" }]);
  const response = await fetch(server.url, {
    method: "POST", headers: { "mcp-protocol-version": "2026-07-28" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
    signal: timeoutSignal(3000),
  });
  assert.equal((await response.json()).error.code, -32601);
  return server.url;
}

test("a resumed session reloads the same MCP servers", async () => {
  const h = await open({
    resume: { version: PERSISTENCE_VERSION, grokSessionId: "fake-session-1", cwd: "/tmp", permissionMode: "ask", planMode: false },
    mcpServers: paseoMcp,
  });
  try {
    assert.deepEqual(readOpens(h.cwd), [{ method: "session/load", names: ["paseo"] }]);
    await assertCompatProbe(h.cwd);
  } finally {
    await h.dispose();
  }
});

test("a new session forwards MCP servers", async () => {
  const h = await open({ mcpServers: paseoMcp });
  let url = "";
  try {
    assert.deepEqual(readOpens(h.cwd), [{ method: "session/new", names: ["paseo"] }]);
    url = await assertCompatProbe(h.cwd);
  } finally {
    await h.dispose();
  }
  await assert.rejects(fetch(url, { signal: timeoutSignal(1000) }));
});

test("a rejected MCP configuration fails visibly instead of dropping all tools", async () => {
  await assert.rejects(open({
    resume: { version: PERSISTENCE_VERSION, grokSessionId: "fake-session-1", cwd: "/tmp", permissionMode: "ask", planMode: false },
    mcpServers: paseoMcp,
    env: { PATH: process.env.PATH ?? "", FAKE_REJECT_NONEMPTY_MCP: "1" },
  }), /invalid mcpServers/);
});

test("available_commands_update replaces the command list on a resumed session", async () => {
  const h = await open({
    resume: { version: PERSISTENCE_VERSION, grokSessionId: "fake-session-1", cwd: "/tmp", permissionMode: "ask", planMode: false },
  });
  try {
    const updates = h.events.filter((e) => e.type === "session.commands") as Array<{ commands: Array<{ name: string }> }>;
    assert.ok(updates.length >= 2, "initialize list, then the notification");
    assert.deepEqual(updates.at(-1)?.commands.map((c) => c.name), ["session-info"]);
    assert.deepEqual(h.session.commands.map((c) => c.name), ["session-info"]);
  } finally {
    await h.dispose();
  }
});

test("/compact before any completed turn is answered by the plugin, not sent to Grok", async () => {
  const h = await open();
  try {
    await h.session.prompt("/compact");
    await settle();
    const notice = h.events.find((e) => e.type === "session.notice") as { notice: { id: string } } | undefined;
    assert.equal(notice?.notice.id, "grok-plugin.compact-empty");
    assert.equal(h.events.some((e) => e.type === "timeline.item"), false, "Grok never saw the prompt");
    const turns = h.events.filter((e) => e.type === "session.turn").map((e) => (e as { state: string }).state);
    assert.deepEqual(turns, ["started", "completed"]);

    // After one real turn the command goes through to Grok as usual.
    await h.session.prompt("hello");
    await settle();
    const before = h.events.length;
    await h.session.prompt("/compact");
    await settle();
    const later = h.events.slice(before);
    assert.equal(later.some((e) => e.type === "session.notice"), false);
    assert.ok(later.some((e) => e.type === "timeline.item"), "fake Grok echoed the prompt");
  } finally {
    await h.dispose();
  }
});

test("a host turn such as /session-info does not unlock /compact", async () => {
  const h = await open();
  try {
    await h.session.prompt("/session-info");
    await settle();
    await h.session.prompt("/compact");
    await settle();
    const notice = h.events.find((e) => e.type === "session.notice") as { notice: { id: string } } | undefined;
    assert.equal(notice?.notice.id, "grok-plugin.compact-empty");
  } finally {
    await h.dispose();
  }
});

test("a resumed session may compact right away", async () => {
  const h = await open({
    resume: { version: PERSISTENCE_VERSION, grokSessionId: "fake-session-1", cwd: "/tmp", permissionMode: "ask", planMode: false },
  });
  try {
    await h.session.prompt("/compact");
    await settle();
    assert.equal(h.events.some((e) => e.type === "session.notice"), false);
  } finally {
    await h.dispose();
  }
});


test("steering reaches the active Grok turn exactly once without starting another turn", async () => {
  const h = await open();
  try {
    await assert.rejects(h.session.steer([{ type: "text", text: "idle" }]), /No active/);
    const turnId = h.session.startTurn("SLOW");
    const steered = await h.session.steer([{ type: "text", text: "change direction" }]);
    assert.equal(steered, turnId);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.cwd, "interjections.json"), "utf8")), ["change direction"]);
    assert.equal(h.events.filter(e => e.type === "session.turn" && e.state === "started").length, 1);
    h.session.interrupt();
    await settle();
    await assert.rejects(h.session.steer([{ type: "text", text: "late" }]), /No active/);
  } finally { await h.dispose(); }
});

test("resume reapplies the persisted model and effort after load returns defaults", async () => {
  const h = await open({ resume: { version: PERSISTENCE_VERSION, grokSessionId: "fake-session-1", cwd: "/tmp",
    permissionMode: "ask", planMode: true, model: "grok-4.5", confirmedEffort: "low" } });
  try {
    assert.equal(h.session.model, "grok-4.5");
    assert.equal(h.session.confirmedEffort, "low");
    assert.equal(h.session.planMode, true);
    await h.session.prompt("hello after resume");
    assert.ok(h.events.some(e => e.type === "session.turn" && e.state === "completed"));
  } finally { await h.dispose(); }
});


test("restored processes cannot overwrite previous message timeline IDs", async () => {
  const first = await open();
  await first.session.prompt("first");
  const oldIds = new Set(first.events.filter(e => e.type === "timeline.item").map(e => e.type === "timeline.item" ? e.item.id : ""));
  const resume = first.session.snapshot();
  await first.dispose();
  const second = await open({ resume });
  try {
    await second.session.prompt("second");
    const newIds = second.events.filter(e => e.type === "timeline.item").map(e => e.type === "timeline.item" ? e.item.id : "");
    assert.ok(newIds.length);
    assert.ok(newIds.every(id => !oldIds.has(id)));
  } finally { await second.dispose(); }
});

test("old Grok steering rejection leaves the active turn intact", async () => {
  const h = await open({ env: { FAKE_NO_INTERJECT: "1" } });
  try {
    h.session.startTurn("SLOW");
    await assert.rejects(h.session.steer([{ type: "text", text: "change" }]), /Method not found/);
    assert.throws(() => h.session.startTurn("duplicate"), /already has an active turn/);
    h.session.interrupt();
    await settle();
    await h.session.prompt("next queued turn");
    assert.ok(h.events.some(e => e.type === "session.turn" && e.state === "completed"));
  } finally { await h.dispose(); }
});

test("an invalid question answer does not consume the live approval", async () => {
  const h = await open();
  try {
    await h.session.prompt("TRIGGER_QUESTION");
    const card = h.permissions().find(c => c.kind === "question")!;
    const header = (card.input as { questions: { header: string }[] }).questions[0].header;
    await assert.rejects(h.session.respondToPermission(card.id, { behavior: "allow", updatedInput: { answers: { [header]: ["bad"] } } }), /not a string/);
    assert.equal(await h.session.respondToPermission(card.id, { behavior: "allow", updatedInput: { answers: { [header]: "postgres" } } }), true);
  } finally { await h.dispose(); }
});

test("plan approval notes are queued before consuming the approval", async () => {
  const h = await open();
  try {
    await h.session.prompt("TRIGGER_PLAN"); await settle();
    assert.equal(h.session.awaitingPlanApproval, true);
    assert.equal(await h.session.reviewPlan("implement", "preserve tests"), true);
    assert.equal(h.session.awaitingPlanApproval, false);
    assert.match(JSON.parse(fs.readFileSync(path.join(h.cwd, "interjections.json"), "utf8"))[0], /preserve tests/);
  } finally { await h.dispose(); }
});
test("unsupported approval feedback leaves the live plan card available", async () => {
  const h = await open({ env: { FAKE_NO_INTERJECT: "1" } });
  try {
    await h.session.prompt("TRIGGER_PLAN"); await settle();
    await assert.rejects(h.session.reviewPlan("implement", "preserve tests"), /Method not found/);
    assert.equal(h.session.awaitingPlanApproval, true);
    assert.equal(await h.session.reviewPlan("implement", ""), true);
  } finally { await h.dispose(); }
});


test("permission selector applies native flags, preserves session identity, and persists the result", async () => {
  const h = await open();
  try {
    const id = h.session.snapshot()?.grokSessionId;
    for (const mode of ["always-approve", "auto", "ask"] as const) {
      await h.session.setPermissionMode(mode);
      const wire = JSON.parse(fs.readFileSync(path.join(h.cwd, "permission.json"), "utf8"));
      assert.deepEqual(wire, { sessionId: id, yolo_mode: mode === "always-approve", auto_mode: mode === "auto" });
      assert.equal(h.session.permissionMode, mode);
      assert.equal(h.session.snapshot()?.permissionMode, mode);
      assert.equal(h.session.snapshot()?.grokSessionId, id);
    }
    assert.throws(() => h.session.startTurn("/always-approve on"), /selector/);
    assert.throws(() => h.session.startTurn("/yolo"), /selector/);
  } finally { await h.dispose(); }
});

test("only leaving Auto for Ask warns that Grok cannot confirm the change", async () => {
  const h = await open();
  const notices = () => h.events.filter((e) => e.type === "session.notice") as { notice: { id: string; severity: string } }[];
  try {
    for (const mode of ["auto", "always-approve", "auto", "auto"] as const) await h.session.setPermissionMode(mode);
    assert.equal(notices().length, 0);
    await h.session.setPermissionMode("ask");
    assert.deepEqual(notices().map((n) => [n.notice.id, n.notice.severity]), [["grok-plugin.auto-mode-unconfirmed", "warning"]]);
    await h.session.setPermissionMode("ask");
    await h.session.setPermissionMode("always-approve");
    assert.equal(notices().length, 1);
  } finally { await h.dispose(); }
});

test("ignored native permission changes fail without publishing an elevated mode", async () => {
  const h = await open({ env: { FAKE_IGNORE_PERMISSION: "1" } });
  try {
    await assert.rejects(h.session.setPermissionMode("always-approve"), /did not confirm/);
    assert.equal(h.session.permissionMode, "ask");
    assert.equal(h.session.snapshot()?.permissionMode, "ask");
  } finally { await h.dispose(); }
});

test("permission changes cannot resolve a pending human plan approval", async () => {
  const h = await open();
  try {
    await h.session.prompt("TRIGGER_PLAN");
    await settle();
    await assert.rejects(h.session.setPermissionMode("always-approve"), /approvals to finish/);
    assert.equal(h.permissions().filter(p => p.kind === "plan").length, 1);
    assert.equal(h.session.permissionMode, "ask");
  } finally { await h.dispose(); }
});

test("a turn ending at or above 100k context suggests /compact once per crossing", async () => {
  const h = await open();
  const hints = () => h.events.filter((e) => e.type === "session.notice" && (e as { notice: { id: string } }).notice.id === "grok-plugin.compact-hint");
  try {
    await h.session.prompt("CONTEXT=99999");
    await settle();
    assert.equal(hints().length, 0, "below the threshold nothing is shown");

    await h.session.prompt("CONTEXT=120000");
    await settle();
    assert.equal(hints().length, 1);
    assert.match((hints()[0] as { notice: { title: string } }).notice.title, /120k/);

    await h.session.prompt("CONTEXT=140000");
    await settle();
    assert.equal(hints().length, 1, "no repeat while context stays above the threshold");

    // After a compaction the context drops, which re-arms the hint.
    await h.session.prompt("CONTEXT=25000");
    await settle();
    await h.session.prompt("CONTEXT=110000");
    await settle();
    assert.equal(hints().length, 2);
  } finally {
    await h.dispose();
  }
});
