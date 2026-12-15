import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { PaseoMcpCompat } from "../mcp-compat";
import type { AcpMcpServer } from "../dialect/mcp";


function timeoutSignal(ms: number): AbortSignal {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms).unref();
  return controller.signal;
}

test("discovery stays local; legacy initialize, tools and SSE reach Paseo with supported headers", async () => {
  const seen: Array<{ method?: string; version?: string; url?: string; body: any }> = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? JSON.parse(raw) : undefined;
    const version = req.headers["mcp-protocol-version"] as string | undefined;
    seen.push({ method: req.method, version, url: req.url, body });
    assert.equal(req.headers.authorization, "Bearer test-token");
    assert.equal(req.headers.host, new URL(target).host);
    if (version === "2026-07-28") { res.writeHead(400); res.end("Unsupported protocol version"); return; }
    if (req.method === "DELETE") { res.writeHead(204); res.end(); return; }
    if (req.method === "GET") {
      assert.equal(req.headers["mcp-session-id"], "test-session");
      assert.equal(req.headers["last-event-id"], "previous-event");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('id: next-event\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
      return; // Deliberately open stream: the bridge must not wait for EOF.
    }
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "test-session" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: body.method === "initialize"
      ? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : body.method === "tools/call" ? { content: [{ type: "text", text: "tool succeeded" }] }
      : { tools: [{ name: "list_agents" }] } }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const target = `http://127.0.0.1:${address.port}/mcp/agents?callerAgentId=test-agent`;
  const bridge = new PaseoMcpCompat();
  try {
    const input: AcpMcpServer[] = [{ name: "paseo", type: "http", url: target,
      headers: [{ name: "Authorization", value: "Bearer test-token" }] }];
    const snapshot = structuredClone(input);
    const [mapped] = await bridge.prepare(input);
    assert.ok("url" in mapped);
    assert.deepEqual(input, snapshot);
    assert.notEqual(mapped.url, target);
    assert.deepEqual(await bridge.prepare(input), [mapped], "repeated prepare must reuse its listener");
    assert.deepEqual(mapped.headers, [{ name: "Authorization", value: "Bearer test-token" }]);
    const headers = { Authorization: "Bearer test-token", "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28" };
    const post = (body: unknown, version = "2026-07-28") => fetch(mapped.url, {
      method: "POST", headers: { ...headers, "mcp-protocol-version": version }, body: JSON.stringify(body),
      signal: timeoutSignal(3000),
    });
    const probe = await post({ jsonrpc: "2.0", id: 1, method: "server/discover" });
    assert.equal((await probe.json()).error.code, -32601);
    assert.equal(seen.length, 0);
    const initialize = { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2026-07-28" } };
    const initialized = await post(initialize);
    assert.equal(initialized.headers.get("mcp-session-id"), "test-session");
    assert.equal((await initialized.json()).result.protocolVersion, "2025-11-25");
    assert.deepEqual(seen[0].body, initialize); // JSON-RPC negotiation remains upstream-owned.
    assert.equal(seen[0].version, "2025-11-25");
    assert.equal(seen[0].url, "/mcp/agents?callerAgentId=test-agent");
    const listed = await post({ jsonrpc: "2.0", id: 3, method: "tools/list" }, "2025-06-18");
    assert.equal((await listed.json()).result.tools[0].name, "list_agents");
    assert.equal(seen[1].version, "2025-06-18");
    const called = await post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_agents", arguments: {} } }, "2025-11-25");
    assert.equal((await called.json()).result.content[0].text, "tool succeeded");
    const stream = await fetch(mapped.url, { headers: { ...headers, "mcp-session-id": "test-session",
      "last-event-id": "previous-event" }, signal: timeoutSignal(3000) });
    assert.equal(stream.headers.get("content-type"), "text/event-stream");
    const reader = stream.body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /next-event/);
    await reader.cancel();
    const deleted = await fetch(mapped.url, { method: "DELETE", headers, signal: timeoutSignal(3000) });
    assert.equal(deleted.status, 204);
    assert.equal(seen.at(-1)?.version, "2025-11-25");
    const blocked = await fetch(mapped.url, { headers: { Origin: "https://example.com" } });
    assert.equal(blocked.status, 404);
    bridge.close();
    bridge.close();
    await assert.rejects(fetch(mapped.url, { signal: timeoutSignal(1000) }));
  } finally {
    bridge.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("unrelated HTTP, SSE and stdio configs are untouched", async () => {
  const bridge = new PaseoMcpCompat();
  const servers: AcpMcpServer[] = [
    { name: "other", type: "http", url: "http://localhost/mcp/agents", headers: [] },
    { name: "paseo", type: "http", url: "https://example.com/mcp/agents", headers: [] },
    { name: "paseo", type: "http", url: "http://localhost/custom", headers: [] },
    { name: "events", type: "sse", url: "http://localhost/events", headers: [] },
    { name: "stdio", command: "mcp", args: [], env: [] },
  ];
  try { assert.strictEqual(await bridge.prepare(servers), servers); }
  finally { bridge.close(); }
});
