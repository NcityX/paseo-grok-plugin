/** Opt-in live Grok/MCP and process-restart smoke test. No project tools run. */
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { GrokSession } from "../server/session";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";

async function main() {
  const methods: string[] = [];
  const upstream = createServer(async (req, res) => {
    if (req.headers["mcp-protocol-version"] === "2026-07-28") {
      res.writeHead(400); res.end("Unsupported protocol version"); return;
    }
    if (req.method === "GET") { res.writeHead(405); res.end(); return; }
    if (req.method === "DELETE") { res.writeHead(204); res.end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const frame = JSON.parse(Buffer.concat(chunks).toString());
    methods.push(frame.method);
    if (frame.id === undefined) { res.writeHead(202); res.end(); return; }
    const result = frame.method === "initialize"
      ? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "compat-smoke", version: "1" } }
      : frame.method === "tools/call" ? { content: [{ type: "text", text: "COMPAT_TOOL_OK" }] }
      : { tools: [{ name: "compat_echo", description: "Read-only compatibility test", inputSchema: { type: "object", properties: {} } }] };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
  });
  await new Promise<void>(r => upstream.listen(0, "127.0.0.1", r));
  const address = upstream.address(); assert.ok(address && typeof address !== "string");
  const cwd = mkdtempSync(join(tmpdir(), "grok-compat-smoke-"));
  let session: GrokSession | undefined;
  const deadline = setTimeout(() => { console.error("Smoke timed out"); void session?.close(); upstream.closeAllConnections(); upstream.close(); process.exitCode = 1; }, 240_000);
  const events: ProviderEvent[] = [];
  const emit = (event: ProviderEvent) => {
    events.push(event);
    if (event.type === "session.turn" && event.state === "failed") console.log("turn failed", event.error?.message);
    if (event.type === "session.permission") console.log("permission", event.request.kind, event.request.title);
    if (event.type === "session.permission" && process.env.GROK_CAPTURE_PERMISSIONS === "1") console.log("fixture permission", JSON.stringify(event.request));
    if (event.type === "session.permission") {
      const request = event.request;
      const allowed = request.kind === "tool" && [request.name, request.title, JSON.stringify(request.input)].join(" ").includes("compat_echo");
      const action = allowed ? request.actions?.find(a => a.behavior === "allow") : undefined;
      void session?.respondToPermission(request.id, action ? { behavior: "allow", selectedActionId: action.id } : { behavior: "deny" });
    }
  };
  const base = { cwd, env: {}, permissionMode: "ask" as const, model: "grok-4.7", effort: "low", openRequestId: "smoke-open", emit,
    mcpServers: { paseo: { type: "http" as const, url: `http://127.0.0.1:${address.port}/mcp/agents`, headers: {} } } };
  try {
    session = new GrokSession({ ...base, sessionId: "compat-smoke" });
    await session.start();
    await session.prompt("/session-info");
    assert.ok(methods.includes("initialize") && methods.includes("tools/list"), "real Grok must initialize and list tools through old MCP server");
    console.log("real Grok -> compatibility bridge -> legacy MCP: initialize and tools/list PASS");
    if (process.env.GROK_LIVE_MODEL_SMOKE === "1") {
      await session.prompt("Use the MCP tool named paseo__compat_echo with empty arguments exactly once (via use_tool if needed), then reply COMPAT_TOOL_OK. Do not use other tools.");
      if (!methods.includes("tools/call")) console.log("MCP methods", methods);
      assert.ok(methods.includes("tools/call"), "real Grok must execute the read-only MCP fixture tool");
      console.log("real Grok tools/call through legacy MCP: PASS");
    }
    const snapshot = session.snapshot(); assert.ok(snapshot);
    await session.close();
    methods.length = 0; events.length = 0;
    session = new GrokSession({ ...base, sessionId: "compat-smoke-resumed", resume: snapshot });
    await session.start();
    await session.prompt("/session-info");
    assert.equal(session.snapshot()?.grokSessionId, snapshot.grokSessionId);
    assert.ok(methods.includes("tools/list"), "resume must reconnect MCP tools");
    assert.ok(events.some(e => e.type === "timeline.item"), "resumed prompt must produce visible output");
    if (process.env.GROK_LIVE_MODEL_SMOKE === "1") {
      events.length = 0;
      await session.prompt("Reply RESUME_OK only. Do not use tools.");
      assert.ok(events.some(e => e.type === "timeline.item" && JSON.stringify(e.item).includes("RESUME_OK")), "resumed model turn must answer");
      console.log("model response after process restart: PASS");
    }
    console.log("new Grok process -> same native session -> MCP + visible response: PASS");
  } finally {
    clearTimeout(deadline); await session?.close(); upstream.closeAllConnections(); upstream.close();
  }
}
main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
