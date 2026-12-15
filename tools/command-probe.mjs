#!/usr/bin/env node
// Slash-command probe (dev tooling): send "/context" and "/session-info" as
// prompt text over ACP and print every frame Grok returns.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const scratch = mkdtempSync(path.join(tmpdir(), "grok-cmd-probe-"));
const child = spawn(process.env.GROK_BIN ?? "grok", ["agent", "--no-leader", "stdio"], {
  cwd: scratch, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env },
});
let stderr = ""; child.stderr.on("data", (d) => (stderr += d));
let nextId = 1; const pending = new Map();
const send = (f) => child.stdin.write(JSON.stringify(f) + "\n");
const request = (method, params) => new Promise((res, rej) => { const id = nextId++; pending.set(id, { res, rej }); send({ jsonrpc: "2.0", id, method, params }); });
createInterface({ input: child.stdout }).on("line", (line) => {
  if (!line.trim()) return; let f; try { f = JSON.parse(line); } catch { console.log("RAW", line); return; }
  if (f.id !== undefined && f.method === undefined) { const w = pending.get(f.id); pending.delete(f.id); f.error ? w.rej(new Error(JSON.stringify(f.error))) : w.res(f.result); return; }
  if (f.method !== undefined && f.id !== undefined) { console.log("REVERSE", f.method, JSON.stringify(f.params).slice(0, 300)); send({ jsonrpc: "2.0", id: f.id, result: {} }); return; }
  console.log("NOTIF", f.method, JSON.stringify(f.params).slice(0, process.env.PROBE_FULL ? 100000 : 600));
});
const main = async () => {
  await request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false } });
  const s = await request("session/new", { cwd: scratch, mcpServers: [] });
  for (const text of process.argv.slice(2)) {
    if (text.startsWith("rpc:")) {
      // "rpc:<method>" calls a vendor RPC with { sessionId } instead of prompting.
      const method = text.slice(4);
      console.log(`\n=== rpc ${method} ===`);
      try { console.log("RESULT", JSON.stringify(await request(method, { sessionId: s.sessionId })).slice(0, 800)); }
      catch (e) { console.log("ERROR", e.message); }
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }
    console.log(`\n=== prompt ${JSON.stringify(text)} ===`);
    const r = await request("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text }] });
    console.log("RESULT", JSON.stringify(r).slice(0, 800));
  }
  if (stderr.trim()) console.log("--- stderr:\n" + stderr.slice(0, 1500));
  child.kill("SIGTERM"); process.exit(0);
};
main().catch((e) => { console.error(e); child.kill("SIGTERM"); process.exit(1); });
