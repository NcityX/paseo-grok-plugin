#!/usr/bin/env node
/**
 * A stand-in for `grok agent --no-leader stdio`, used by the session
 * integration test. Speaks the same NDJSON JSON-RPC dialect, drives the
 * reverse requests we care about on demand, and reports what it received so
 * the test can assert on the real wire rather than on internal state.
 *
 * It also echoes back the argv it was launched with, so the test can prove
 * `--no-leader` really reached the process in the right position.
 */
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);

/** Everything the client sent us, in order. */
const received = [];
/** session/new and session/load attempts, so the test can read the wire. */
const opens = [];
const interjections = [];
let rejectedNonemptyMcp = false;
let pendingSlowPrompt = null;
let permission = { yolo_mode: false, auto_mode: false };

function noteOpen(frame) {
  if (frame.method !== "session/new" && frame.method !== "session/load") return;
  opens.push({
    method: frame.method,
    names: (frame.params?.mcpServers ?? []).map((server) => server.name),
  });
  writeFileSync("mcp-open.json", JSON.stringify(opens));
  writeFileSync("mcp-servers.json", JSON.stringify(frame.params?.mcpServers ?? []));
}

/** Client requests, in order, so a test can assert the handshake. */
const calls = [];

function advertisedAuthMethods() {
  const raw = process.env.FAKE_AUTH_METHODS;
  const ids = raw === undefined
    ? ["cached_token", "grok.com"]
    : raw === "none" || raw.trim() === ""
      ? []
      : raw.split(",").map((id) => id.trim()).filter(Boolean);
  return ids.map((id) => ({ id, name: id }));
}

function noteCall(frame) {
  if (typeof frame.method !== "string") return;
  calls.push({ method: frame.method, methodId: frame.params?.methodId ?? null });
  writeFileSync("calls.json", JSON.stringify(calls));
}

/** One -32602 for a non-empty mcpServers list, then accept the retry. */
function rejectNonemptyMcp(frame) {
  const servers = frame.params?.mcpServers ?? [];
  if (process.env.FAKE_REJECT_NONEMPTY_MCP !== "1" || rejectedNonemptyMcp || servers.length === 0) return false;
  rejectedNonemptyMcp = true;
  send({
    jsonrpc: "2.0",
    id: frame.id,
    error: { code: -32602, message: "invalid mcpServers" },
  });
  return true;
}
let nextReverseId = 1000;

/** Mirrors CLI 1.0.40: model switches do not clamp an illegal effort. */
let currentModel = "grok-4.7";
let currentEffort = "high";

const effortOption = (id, isDefault) => ({ id, value: id, label: id, default: isDefault });

const configOptions = () => [
  { id: "model", currentValue: currentModel },
  { id: "reasoning_effort", currentValue: currentEffort },
];

const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
const ok = (id, result) => send({ jsonrpc: "2.0", id, result });

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  if (!line.trim()) return;
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }
  received.push(frame);
  noteCall(frame);

  // A response to one of OUR reverse requests. Mirror Grok: a reply to an id
  // we already settled is discarded, not applied twice.
  if (frame.id !== undefined && frame.method === undefined) {
    send({
      jsonrpc: "2.0",
      method: "x.ai/test/observed_response",
      params: { id: frame.id, result: frame.result ?? null, error: frame.error ?? null },
    });
    return;
  }

  switch (frame.method) {
    case "_x.ai/yolo_mode_changed":
      if (process.env.FAKE_IGNORE_PERMISSION !== "1") permission = frame.params;
      writeFileSync("permission.json", JSON.stringify(permission));
      return;
    case "_x.ai/sessions/list":
      return ok(frame.id, { result: { sessions: [{ sessionId: "fake-session-1", yolo: permission.yolo_mode }] } });

    case "initialize":
      return ok(frame.id, {
        protocolVersion: 1,
        agentCapabilities: {
          promptCapabilities: { image: process.env.FAKE_IMAGE === "1", audio: false, embeddedContext: true },
        },
        authMethods: advertisedAuthMethods(),
        _meta: {
          agentVersion: "1.0.40-fake",
          argv,
          modelState: {
            currentModelId: "grok-4.7",
            availableModels: [
              {
                modelId: "grok-4.7",
                name: "Grok 4.7",
                _meta: {
                  totalContextTokens: 500000,
                  reasoningEfforts: [effortOption("xhigh", false), effortOption("high", true), effortOption("medium", false), effortOption("low", false)],
                },
              },
              {
                modelId: "grok-4.5",
                name: "Grok 4.5",
                _meta: {
                  totalContextTokens: 500000,
                  reasoningEfforts: [effortOption("high", true), effortOption("medium", false), effortOption("low", false)],
                },
              },
            ],
          },
          // Same place and shape as 1.0.34 (fixtures/initialize.response.json), trimmed.
          availableCommands: [
            { name: "compact", description: "Compress conversation history", input: { hint: "optional context" } },
            { name: "context", description: "Show context window usage", input: null },
            { name: "always-approve", description: "Toggle always-approve mode", input: { hint: "on|off" } },
          ],
        },
      });

    case "authenticate":
      if (process.env.FAKE_AUTH_ERROR === "1") {
        return send({
          jsonrpc: "2.0",
          id: frame.id,
          error: { code: -32000, message: "authenticate failed" },
        });
      }
      return ok(frame.id, {});

    case "session/new":
      noteOpen(frame);
      if (rejectNonemptyMcp(frame)) return;
      return ok(frame.id, {
        sessionId: "fake-session-1",
        configOptions: configOptions(),
        _meta: { launchedWith: argv, sessionMeta: frame.params?._meta ?? null },
      });

    case "session/load":
      noteOpen(frame);
      if (rejectNonemptyMcp(frame)) return;
      ok(frame.id, {
        sessionId: frame.params?.sessionId ?? "fake-session-1",
        configOptions: configOptions(),
      });
      // A resumed session gets its command list refreshed by notification.
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: frame.params?.sessionId ?? "fake-session-1",
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "session-info", description: "Show session details", input: null }],
          },
        },
      });
      return;

    case "session/set_mode":
      ok(frame.id, {});
      // Only a real mode produces a confirmation, exactly like 1.0.34: an
      // unrecognised modeId is accepted and then silently does nothing.
      if (frame.params?.modeId === "plan" || frame.params?.modeId === "agent") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: frame.params.sessionId,
            update: { sessionUpdate: "current_mode_update", currentModeId: frame.params.modeId },
          },
        });
      }
      return;

    case "session/set_config_option": {
      // CLI 1.0.40 rejects a wrapped value. A bare string is the only shape.
      if (typeof frame.params?.value !== "string") {
        return send({
          jsonrpc: "2.0",
          id: frame.id,
          error: { code: -32602, message: "value must be a bare string" },
        });
      }
      if (frame.params.configId === "model") {
        currentModel = frame.params.value;
        ok(frame.id, { configOptions: configOptions() });
        send({
          jsonrpc: "2.0",
          method: "_x.ai/session_notification",
          params: {
            sessionId: frame.params.sessionId,
            update: { sessionUpdate: "model_changed", model_id: currentModel, reasoning_effort: currentEffort },
          },
        });
        return;
      }
      if (frame.params.configId === "reasoning_effort") currentEffort = frame.params.value;
      return ok(frame.id, { configOptions: configOptions() });
    }

    case "_x.ai/interject":
      if (process.env.FAKE_NO_INTERJECT === "1") return send({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "Method not found" } });
      interjections.push(frame.params.text);
      writeFileSync("interjections.json", JSON.stringify(interjections));
      return ok(frame.id, { result: { status: "queued" } });

    case "session/cancel": {
      // Notification: settle the slow prompt the way Grok does.
      if (pendingSlowPrompt !== null) {
        ok(pendingSlowPrompt, { stopReason: "cancelled" });
        pendingSlowPrompt = null;
      }
      return;
    }

    case "session/prompt": {
      writeFileSync("last-prompt.json", JSON.stringify(frame.params?.prompt ?? []));
      const text = frame.params?.prompt?.[0]?.text ?? "";
      if (text.includes("SLOW")) {
        // Real Grok delivers a plan/question/permission card as a reverse
        // request WHILE session/prompt is still open. Reproduce that: emit a
        // tool permission request, then hold the turn open until cancel.
        send({
          jsonrpc: "2.0",
          id: nextReverseId++,
          method: "session/request_permission",
          params: {
            sessionId: "fake-session-1",
            toolCall: { toolCallId: "slow-tool", title: "Run `ls`", kind: "execute", rawInput: { command: "ls" } },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
        });
        pendingSlowPrompt = frame.id;
        return;
      }
      // Stream the answer the way Grok does: several chunks, one message.
      for (const part of ["Hel", "lo ", "there"]) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "fake-session-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } } },
        });
      }
      if (text.includes("TRIGGER_PLAN")) {
        send({
          jsonrpc: "2.0",
          id: nextReverseId++,
          method: "_x.ai/exit_plan_mode",
          params: { sessionId: "fake-session-1", toolCallId: "call-fake-1", planContent: null },
        });
      }
      if (text.includes("TRIGGER_TOOL")) {
        send({
          jsonrpc: "2.0",
          id: nextReverseId++,
          method: "session/request_permission",
          params: {
            sessionId: "fake-session-1",
            toolCall: { toolCallId: "call-fake-3", title: "Run `ls`", kind: "execute", rawInput: { command: "ls" } },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "allow_always_bash", name: "Always allow bash", kind: "allow_always" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
        });
      }
      if (text.includes("TRIGGER_COMPACT")) {
        // Captured from Grok 1.0.34 (tools/captures/qa12-13): compaction arrives on
        // the vendor channel `_x.ai/session_notification`, not `session/update`.
        send({
          jsonrpc: "2.0",
          method: "_x.ai/session_notification",
          params: {
            sessionId: "fake-session-1",
            update: { sessionUpdate: "auto_compact_completed", tokens_before: 19355, tokens_after: 19355, summary_preview: null },
            _meta: { eventId: "fake-session-1-47" },
          },
        });
      }
      if (text.includes("TRIGGER_QUESTION")) {
        send({
          jsonrpc: "2.0",
          id: nextReverseId++,
          method: "_x.ai/ask_user_question",
          params: {
            sessionId: "fake-session-1",
            toolCallId: "call-fake-2",
            questions: [
              { question: "Which database?", header: "DB", options: [{ label: "sqlite" }, { label: "postgres" }], multiSelect: null },
            ],
          },
        });
      }
      if (text.startsWith("/session-info")) {
        // Host turn, as 1.0.34 answers it: text chunk flagged hostTurn, no usage.
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "fake-session-1",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "**Model:** fake" }, _meta: { hostTurn: true } },
          },
        });
        return ok(frame.id, { stopReason: "end_turn", _meta: { totalTokens: 0, modelId: "fake" } });
      }
      const ctx = /CONTEXT=(\d+)/.exec(text);
      if (ctx) {
        // Prompt result with an explicit last-call context size (CLI 1.0.40+ `_meta.totalTokens`).
        return ok(frame.id, { stopReason: "end_turn", _meta: { totalTokens: Number(ctx[1]), usage: { totalTokens: Number(ctx[1]), inputTokens: Number(ctx[1]), outputTokens: 1 } } });
      }
      return ok(frame.id, { stopReason: "end_turn", _meta: { usage: { totalTokens: 1234, inputTokens: 1000, outputTokens: 234 } } });
    }

    default:
      return ok(frame.id, {});
  }
});
