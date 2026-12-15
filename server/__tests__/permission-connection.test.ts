import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GrokConnection } from "../connection";
import { toPersistence } from "../persistence";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";

for (const mode of ["ask", "always-approve"] as const) {
  test(`resume applies current ${mode} selection instead of saved permissions`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "grok-mode-"));
    const events: ProviderEvent[] = [];
    const connection = new GrokConnection({ version: 1, capabilities: [],
      binaryOverride: fileURLToPath(new URL("./fake-grok.mjs", import.meta.url)) });
    connection.onEvent(e => events.push(e));
    try {
      await connection.send({ type: "session.open", sessionId: "mode-session", requestId: "open", history: "skip",
        config: { cwd, env: {}, mcpServers: {}, settings: {}, persist: true, mode },
        persistence: toPersistence({ version: 1, grokSessionId: "fake-session-1", cwd,
          permissionMode: mode === "ask" ? "always-approve" : "ask", planMode: false }) });
      assert.ok(events.some(e => e.type === "session.ready"));
      assert.equal(JSON.parse(readFileSync(join(cwd, "permission.json"), "utf8")).yolo_mode, mode === "always-approve");
      const next = mode === "ask" ? "always-approve" : "ask";
      await connection.send({ type: "session.configure", sessionId: "mode-session", requestId: "change", changes: { mode: next } });
      assert.equal(JSON.parse(readFileSync(join(cwd, "permission.json"), "utf8")).yolo_mode, next === "always-approve");
      assert.ok(events.some(e => e.type === "request.completed" && e.requestId === "change"));
      assert.ok(!events.some(e => e.type === "request.failed"));
    } finally { await connection.close(); }
  });
}
