#!/usr/bin/env node
/**
 * QA-13 resume probe. Not part of the shipped plugin.
 *
 * Process A: initialize -> session/new -> set_mode plan -> session/prompt
 * asking Grok to plan a file write and request approval. When
 * `_x.ai/exit_plan_mode` arrives, DO NOT answer it (leave pending), then
 * kill process A while the RPC is pending.
 *
 * Process B: initialize -> session/load with the same sessionId+cwd. Record
 * every notification/reverse request for 60s. If nothing arrives, send
 * session/prompt "continue" and record what happens.
 *
 * All frames recorded to JSON under CAPTURE_DIR (env var, required).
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

function makeClient(label) {
  const frames = [];
  let nextId = 1;
  const pending = new Map();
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
  const reverseHandlers = [];
  const onReverse = (fn) => reverseHandlers.push(fn);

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
      for (const h of reverseHandlers) h(frame);
    }
  });

  return {
    label,
    child,
    frames,
    request,
    respond,
    respondError,
    onReverse,
    getStderr: () => stderr,
    save() {
      writeFileSync(path.join(CAPTURE_DIR, `qa13-${label}.json`), JSON.stringify(frames, null, 2));
    },
  };
}

async function main() {
  const results = { steps: [] };

  // ---------------- Process A ----------------
  const A = makeClient("processA");
  let exitPlanFrame = null;
  A.onReverse((frame) => {
    if (frame.id === undefined) return; // pure notification, no response needed
    const method = frame.method.replace(/^_/, "");
    if (method === "fs/read_text_file") {
      const { path: filePath, line, limit } = frame.params ?? {};
      readFile(filePath, "utf8")
        .then((content) => {
          if (typeof line === "number" || typeof limit === "number") {
            const lines = content.split("\n");
            const start = typeof line === "number" ? Math.max(0, line - 1) : 0;
            const end = typeof limit === "number" ? start + limit : lines.length;
            content = lines.slice(start, end).join("\n");
          }
          A.respond(frame.id, { content });
        })
        .catch((err) => A.respondError(frame.id, -32000, `File not found: ${err.message}`));
      return;
    }
    if (method === "fs/write_text_file") {
      const { path: filePath, content } = frame.params ?? {};
      mkdir(path.dirname(filePath), { recursive: true })
        .then(() => writeFile(filePath, content ?? "", "utf8"))
        .then(() => A.respond(frame.id, {}))
        .catch((err) => A.respondError(frame.id, -32000, `Write failed: ${err.message}`));
      return;
    }
    if (method === "session/request_permission") {
      A.respond(frame.id, { outcome: { outcome: "selected", optionId: "allow-once" } });
      return;
    }
    if (method === "x.ai/exit_plan_mode") {
      console.log("Process A: exit_plan_mode arrived, id=", frame.id, "- NOT answering.");
      exitPlanFrame = frame;
      results.exitPlanFrame = frame;
      return; // deliberately leave pending
    }
    // default: answer empty so we don't wedge unrelated stuff (but exit_plan_mode above returns early)
    A.respond(frame.id, {});
  });

  const initA = await A.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
  });
  results.steps.push({ step: "A.initialize", result: initA });

  const sessionA = await A.request("session/new", { cwd: CWD, mcpServers: [] });
  results.steps.push({ step: "A.session/new", result: sessionA });
  const sessionId = sessionA.sessionId;
  results.sessionId = sessionId;

  await A.request("session/set_mode", { sessionId, modeId: "plan" });
  results.steps.push({ step: "A.set_mode plan", result: "ok" });

  // Fire session/prompt but do NOT await it fully (it will hang since we
  // don't answer exit_plan_mode) - race against a timeout instead.
  const promptPromise = A.request("session/prompt", {
    sessionId,
    prompt: [
      {
        type: "text",
        text: "Plan: create file ./resume.txt containing 'r1'. Request approval before making any changes.",
      },
    ],
  }).catch((e) => ({ __error: String(e) }));

  // Wait up to 45s for exit_plan_mode to arrive.
  const deadline = Date.now() + 45000;
  while (!exitPlanFrame && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
  }

  results.exitPlanArrived = Boolean(exitPlanFrame);
  if (exitPlanFrame) {
    results.exitPlanRpcId = exitPlanFrame.id;
    results.planContent = exitPlanFrame.params?.planContent ?? exitPlanFrame.params ?? null;
  }

  // Check for a plan.md-like file under ~/.grok/sessions/
  const { execSync } = await import("node:child_process");
  let planFiles = "";
  try {
    planFiles = execSync(
      `find "${process.env.HOME}/.grok/sessions" -iname "*plan*" -newer /tmp 2>/dev/null | head -20 || true`,
    ).toString();
  } catch {}
  try {
    planFiles +=
      "\n---find sessionId dir---\n" +
      execSync(`find "${process.env.HOME}/.grok/sessions" -iname "*${sessionId}*" 2>/dev/null | head -50`).toString();
  } catch {}
  results.planFilesFound = planFiles.trim();

  console.log("=== Process A summary ===");
  console.log(JSON.stringify({ sessionId, exitPlanArrived: results.exitPlanArrived, exitPlanRpcId: results.exitPlanRpcId }, null, 2));

  A.save();

  // Kill process A while exit_plan_mode RPC is pending (do NOT answer it).
  console.log(`Killing process A pid=${A.child.pid} (RPC ${results.exitPlanRpcId} left pending)`);
  A.child.kill("SIGKILL");
  results.processAPid = A.child.pid;
  await new Promise((r) => setTimeout(r, 1000));

  // ---------------- Process B ----------------
  const B = makeClient("processB");
  const bNotifications = [];
  const bReverse = [];
  B.onReverse((frame) => {
    bNotifications.push({ t: Date.now(), frame });
    if (frame.id === undefined) return; // pure notification already recorded
    const method = frame.method.replace(/^_/, "");
    bReverse.push({ t: Date.now(), frame });
    if (method === "fs/read_text_file") {
      const { path: filePath, line, limit } = frame.params ?? {};
      readFile(filePath, "utf8")
        .then((content) => {
          if (typeof line === "number" || typeof limit === "number") {
            const lines = content.split("\n");
            const start = typeof line === "number" ? Math.max(0, line - 1) : 0;
            const end = typeof limit === "number" ? start + limit : lines.length;
            content = lines.slice(start, end).join("\n");
          }
          B.respond(frame.id, { content });
        })
        .catch((err) => B.respondError(frame.id, -32000, `File not found: ${err.message}`));
      return;
    }
    if (method === "fs/write_text_file") {
      const { path: filePath, content } = frame.params ?? {};
      mkdir(path.dirname(filePath), { recursive: true })
        .then(() => writeFile(filePath, content ?? "", "utf8"))
        .then(() => B.respond(frame.id, {}))
        .catch((err) => B.respondError(frame.id, -32000, `Write failed: ${err.message}`));
      return;
    }
    if (method === "session/request_permission") {
      B.respond(frame.id, { outcome: { outcome: "selected", optionId: "allow-once" } });
      return;
    }
    if (method === "x.ai/exit_plan_mode") {
      console.log("Process B: NEW exit_plan_mode arrived! id=", frame.id);
      results.newExitPlanOnLoad = frame;
      // Answer it so we don't hang the probe.
      B.respond(frame.id, { outcome: "approved" });
      return;
    }
    B.respond(frame.id, {});
  });

  const initB = await B.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
  });
  results.steps.push({ step: "B.initialize", result: initB });

  let loadResult;
  try {
    loadResult = await B.request("session/load", { sessionId, cwd: CWD, mcpServers: [] });
    results.steps.push({ step: "B.session/load", result: loadResult });
  } catch (err) {
    results.steps.push({ step: "B.session/load", error: String(err) });
  }
  results.processBPid = B.child.pid;

  console.log("Recording process B notifications/reverse requests for 60s...");
  await new Promise((r) => setTimeout(r, 60000));

  results.bNotificationsDuring60s = bNotifications.length;

  if (bNotifications.length === 0) {
    console.log('Nothing arrived in 60s; sending session/prompt "continue"...');
    try {
      const contResult = await Promise.race([
        B.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "continue" }] }),
        new Promise((resolve) => setTimeout(() => resolve({ __timeout: true }), 30000)),
      ]);
      results.continuePromptResult = contResult;
    } catch (err) {
      results.continuePromptResult = { __error: String(err) };
    }
    await new Promise((r) => setTimeout(r, 5000));
  }

  results.bAllNotifications = bNotifications;
  B.save();

  writeFileSync(path.join(CAPTURE_DIR, "qa13-summary.json"), JSON.stringify(results, null, 2));
  console.log("\n=== QA-13 SUMMARY WRITTEN ===");
  console.log(`processAPid=${results.processAPid} processBPid=${results.processBPid}`);
  console.log(`exitPlanArrived(A)=${results.exitPlanArrived} newExitPlanOnLoad(B)=${Boolean(results.newExitPlanOnLoad)}`);
  console.log(`bNotificationsDuring60s=${results.bNotificationsDuring60s}`);

  try {
    B.child.kill("SIGKILL");
  } catch {}

  process.exit(0);
}

main().catch((err) => {
  console.error("QA13 PROBE FAILED:", err);
  process.exit(1);
});
