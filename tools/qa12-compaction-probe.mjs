#!/usr/bin/env node
/**
 * QA-12 compaction probe. Not part of the shipped plugin.
 *
 * Process C: session/new, one short prompt, then call
 * `x.ai/compact_conversation` (and `_x.ai/...` fallback on error). Record the
 * exact response and every session/update notification that follows,
 * especially auto_compact_started/completed shapes.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { writeFileSync, mkdirSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

const CWD = process.env.QA_CWD;
const CAPTURE_DIR = process.env.CAPTURE_DIR;
if (!CWD || !CAPTURE_DIR) {
  console.error("Set QA_CWD and CAPTURE_DIR env vars");
  process.exit(1);
}
mkdirSync(CAPTURE_DIR, { recursive: true });

const frames = [];
let nextId = 1;
const pending = new Map();
const allNotifications = [];

const child = spawn(process.env.GROK_BIN ?? "grok", ["agent", "--no-leader", "stdio"], {
  cwd: CWD,
  stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, GROK_ASK_USER_QUESTION_TIMEOUT_ENABLED: "0" },
});
let stderr = "";
child.stderr.on("data", (d) => (stderr += d.toString()));

const send = (frame) => {
  frames.push({ t: Date.now(), dir: "out", frame });
  child.stdin.write(JSON.stringify(frame) + "\n");
};
const request = (method, params) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
const respond = (id, result) => send({ jsonrpc: "2.0", id, result });
const respondError = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    frames.push({ t: Date.now(), dir: "in-unparsed", frame: line });
    return;
  }
  frames.push({ t: Date.now(), dir: "in", frame });
  if (frame.id !== undefined && frame.method === undefined) {
    const waiter = pending.get(frame.id);
    pending.delete(frame.id);
    if (waiter) {
      if (frame.error) waiter.reject(new Error(JSON.stringify(frame.error)));
      else waiter.resolve(frame.result);
    }
    return;
  }
  if (frame.method !== undefined) {
    allNotifications.push({ t: Date.now(), frame });
    if (frame.id !== undefined) {
      // reverse request - answer generically
      const method = frame.method.replace(/^_/, "");
      if (method === "fs/read_text_file") {
        const { path: filePath, line: ln, limit } = frame.params ?? {};
        readFile(filePath, "utf8")
          .then((content) => {
            if (typeof ln === "number" || typeof limit === "number") {
              const lines = content.split("\n");
              const start = typeof ln === "number" ? Math.max(0, ln - 1) : 0;
              const end = typeof limit === "number" ? start + limit : lines.length;
              content = lines.slice(start, end).join("\n");
            }
            respond(frame.id, { content });
          })
          .catch((err) => respondError(frame.id, -32000, `File not found: ${err.message}`));
      } else if (method === "fs/write_text_file") {
        const { path: filePath, content } = frame.params ?? {};
        mkdir(path.dirname(filePath), { recursive: true })
          .then(() => writeFile(filePath, content ?? "", "utf8"))
          .then(() => respond(frame.id, {}))
          .catch((err) => respondError(frame.id, -32000, `Write failed: ${err.message}`));
      } else if (method === "session/request_permission") {
        respond(frame.id, { outcome: { outcome: "selected", optionId: "allow-once" } });
      } else if (method === "x.ai/exit_plan_mode") {
        respond(frame.id, { outcome: "approved" });
      } else {
        respond(frame.id, {});
      }
    }
  }
});

function save() {
  writeFileSync(path.join(CAPTURE_DIR, "qa12-processC.json"), JSON.stringify(frames, null, 2));
}

async function main() {
  const results = {};

  const init = await request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
  });
  results.init = init;

  const session = await request("session/new", { cwd: CWD, mcpServers: [] });
  results.session = session;
  const sessionId = session.sessionId;
  results.sessionId = sessionId;
  results.processCPid = child.pid;

  console.log("Sending short prompt...");
  const promptResult = await request("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Say hello in exactly three words." }],
  });
  results.promptResult = promptResult;
  console.log("Prompt done:", JSON.stringify(promptResult));

  // Snapshot notification count before compaction call.
  const beforeCount = allNotifications.length;

  console.log("Calling x.ai/compact_conversation ...");
  let compactResult, compactError;
  try {
    compactResult = await request("x.ai/compact_conversation", { sessionId });
  } catch (err) {
    compactError = String(err);
    console.log("x.ai/compact_conversation ERRORED:", compactError);
    console.log("Trying _x.ai/compact_conversation fallback ...");
    try {
      compactResult = await request("_x.ai/compact_conversation", { sessionId });
    } catch (err2) {
      results.compactErrorFallback = String(err2);
      console.log("_x.ai/compact_conversation ALSO ERRORED:", String(err2));
    }
  }
  results.compactResult = compactResult;
  results.compactError = compactError;

  console.log("Waiting 20s to collect compaction notifications...");
  await new Promise((r) => setTimeout(r, 20000));

  const compactionNotifications = allNotifications.slice(beforeCount);
  results.compactionNotifications = compactionNotifications;
  results.compactionNotificationCount = compactionNotifications.length;

  console.log(`Captured ${compactionNotifications.length} notifications after compact call.`);
  for (const n of compactionNotifications) {
    const p = n.frame.params;
    const su = p && typeof p === "object" ? p.sessionUpdate ?? p.update?.sessionUpdate : undefined;
    console.log(` - ${n.frame.method} sessionUpdate=${su ?? "(n/a)"}`);
  }

  save();
  writeFileSync(path.join(CAPTURE_DIR, "qa12-summary.json"), JSON.stringify(results, null, 2));
  console.log("\n=== QA-12 SUMMARY WRITTEN ===");
  console.log(`processCPid=${child.pid}`);

  try {
    child.kill("SIGKILL");
  } catch {}
  process.exit(0);
}

main().catch((err) => {
  console.error("QA12 PROBE FAILED:", err);
  save();
  try {
    child.kill("SIGKILL");
  } catch {}
  process.exit(1);
});
