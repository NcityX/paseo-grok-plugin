#!/usr/bin/env node
/**
 * Grok ACP dialect probe.
 *
 * Development tooling — not part of the shipped plugin. Spawns a private,
 * leader-free Grok agent, records every frame to a JSONL transcript, and prints
 * whatever the caller asked for. Used to freeze wire fixtures for the tests.
 *
 *   node tools/probe-acp.mjs handshake
 *   node tools/probe-acp.mjs plan "<prompt>"
 *
 * Only ever terminates the child it spawned.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, appendFileSync, writeFileSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const MODE = process.argv[2] ?? "handshake";
const PROMPT = process.argv[3];

const scratch = mkdtempSync(path.join(tmpdir(), "grok-probe-"));
const transcript = path.join(scratch, "transcript.jsonl");
writeFileSync(path.join(scratch, "README"), "grok-plugin ACP probe scratch dir\n");

const record = (dir, frame) =>
  appendFileSync(transcript, JSON.stringify({ t: Date.now(), dir, frame }) + "\n");

// --no-leader belongs to `grok agent`, not to `stdio`: it must precede the
// subcommand or clap rejects it.
const args = ["agent", "--no-leader", "stdio"];
const child = spawn(process.env.GROK_BIN ?? "grok", args, {
  cwd: scratch,
  stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, GROK_ASK_USER_QUESTION_TIMEOUT_ENABLED: "0" },
});

let stderr = "";
child.stderr.on("data", (d) => {
  stderr += d.toString();
});

let nextId = 1;
const pending = new Map();
/** Reverse requests Grok sends us, in arrival order. */
const reverse = [];

const send = (frame) => {
  record("out", frame);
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
    record("in-unparsed", line);
    return;
  }
  record("in", frame);

  if (frame.id !== undefined && frame.method === undefined) {
    const waiter = pending.get(frame.id);
    pending.delete(frame.id);
    if (!waiter) return;
    if (frame.error) waiter.reject(new Error(JSON.stringify(frame.error)));
    else waiter.resolve(frame.result);
    return;
  }

  if (frame.method !== undefined && frame.id !== undefined) {
    // Reverse request from the agent. Capture, then answer per the probe mode.
    reverse.push(frame);
    onReverse(frame).catch((err) => console.error("onReverse failed:", err));
  }
});

let planResolved = false;
let planApprovalCount = 0;
async function onReverse(frame) {
  const method = frame.method.replace(/^_/, "");
  if (method === "fs/read_text_file") {
    const { path: filePath, line, limit } = frame.params ?? {};
    try {
      let content = await readFile(filePath, "utf8");
      if (typeof line === "number" || typeof limit === "number") {
        const lines = content.split("\n");
        const start = typeof line === "number" ? Math.max(0, line - 1) : 0;
        const end = typeof limit === "number" ? start + limit : lines.length;
        content = lines.slice(start, end).join("\n");
      }
      console.log(`\n=== REVERSE fs/read_text_file (served real content) === ${filePath}`);
      respond(frame.id, { content });
    } catch (err) {
      console.log(`\n=== REVERSE fs/read_text_file MISSING === ${filePath}: ${err.message}`);
      respondError(frame.id, -32000, `File not found: ${filePath}`);
    }
    return;
  }
  if (method === "fs/write_text_file") {
    const { path: filePath, content } = frame.params ?? {};
    try {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, content ?? "", "utf8");
      console.log(`\n=== REVERSE fs/write_text_file (served) === ${filePath}`);
      respond(frame.id, {});
    } catch (err) {
      console.log(`\n=== REVERSE fs/write_text_file FAILED === ${filePath}: ${err.message}`);
      respondError(frame.id, -32000, `Write failed: ${err.message}`);
    }
    return;
  }
  if (method === "x.ai/exit_plan_mode") {
    console.log("\n=== REVERSE exit_plan_mode ===");
    console.log(JSON.stringify(frame, null, 2));
    planResolved = true;
    planApprovalCount++;
    console.log(`\n--- responding {outcome:"approved"} to id ${frame.id} (approval #${planApprovalCount}) ---`);
    respond(frame.id, { outcome: "approved" });
    // Duplicate-approval probe: answer the SAME rpc id a second time after the
    // first response has definitely been processed, and record whatever Grok
    // does about it (accept silently / JSON-RPC error / ignore).
    setTimeout(() => {
      planApprovalCount++;
      console.log(`\n--- responding {outcome:"approved"} AGAIN to id ${frame.id} (approval #${planApprovalCount}, duplicate) ---`);
      respond(frame.id, { outcome: "approved" });
    }, 1500);
    return;
  }
  if (method === "x.ai/ask_user_question") {
    console.log("\n=== REVERSE ask_user_question ===");
    console.log(JSON.stringify(frame, null, 2));
    respond(frame.id, { outcome: "cancelled" });
    return;
  }
  if (method === "session/request_permission") {
    respond(frame.id, { outcome: { outcome: "cancelled" } });
    return;
  }
  // Unknown reverse request: answer with an empty object so the agent is not
  // wedged, and record it for inspection.
  console.log(`\n=== REVERSE (unhandled) ${frame.method} ===`);
  console.log(JSON.stringify(frame.params ?? null, null, 2));
  respond(frame.id, {});
}

const finish = (code) => {
  console.log(`\n--- transcript: ${transcript}`);
  if (stderr.trim()) console.log(`--- stderr:\n${stderr.trim().slice(0, 2000)}`);
  try {
    child.kill("SIGTERM");
  } catch {}
  process.exit(code);
};

const main = async () => {
  const init = await request("initialize", {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: true },
      terminal: false,
    },
  });
  console.log("=== initialize ===");
  console.log(JSON.stringify(init, null, 2));

  const session = await request("session/new", {
    cwd: scratch,
    mcpServers: [],
  });
  console.log("\n=== session/new ===");
  console.log(JSON.stringify(session, null, 2));

  if (MODE === "handshake") return finish(0);

  const sessionId = session.sessionId;

  if (MODE === "modes") {
    // Grok returns no availableModes, and surfaces reasoning effort under a
    // legacy `category: "mode"` list. Find out which channel owns plan mode and
    // which owns effort before committing to a mapping.
    const attempt = async (label, method, params) => {
      try {
        const result = await request(method, params);
        console.log(`\n[ok] ${label}\n${JSON.stringify(result, null, 2)}`);
      } catch (err) {
        console.log(`\n[ERR] ${label}\n${err.message}`);
      }
    };
    await attempt("set_mode plan", "session/set_mode", { sessionId, modeId: "plan" });
    await attempt("set_mode agent", "session/set_mode", { sessionId, modeId: "agent" });
    await attempt("set_mode low (legacy effort?)", "session/set_mode", { sessionId, modeId: "low" });
    await attempt("set_config_option reasoning_effort=low", "session/set_config_option", {
      sessionId,
      configId: "reasoning_effort",
      value: { value: "low" },
    });
    await attempt("set_config_option reasoning_effort=xhigh", "session/set_config_option", {
      sessionId,
      configId: "reasoning_effort",
      value: { value: "xhigh" },
    });
    await attempt("toggle_plan_mode on", "x.ai/toggle_plan_mode", { sessionId, enabled: true });
    await attempt("_x.ai/toggle_plan_mode on", "_x.ai/toggle_plan_mode", { sessionId, enabled: true });

    // SessionConfigOptionValue shape probe (untagged enum rejected the vendor
    // doc's own `{ value: "low" }` example). Try each candidate shape against
    // BOTH configIds — if one shape works for "model" it almost certainly
    // works for "reasoning_effort" too, so the cross-check is cheap insurance.
    const shapes = [
      ["bare string", (v) => v],
      ['{"string":v}', (v) => ({ string: v })],
      ['{"select":v}', (v) => ({ select: v })],
      ['{"stringValue":v}', (v) => ({ stringValue: v })],
      ['{"option":v}', (v) => ({ option: v })],
      ['{"type":"string","value":v}', (v) => ({ type: "string", value: v })],
    ];
    for (const [label, shape] of shapes) {
      await attempt(`set_config_option reasoning_effort ${label}`, "session/set_config_option", {
        sessionId,
        configId: "reasoning_effort",
        value: shape("low"),
      });
    }
    await attempt("set_config_option reasoning_effort optionId (no value)", "session/set_config_option", {
      sessionId,
      configId: "reasoning_effort",
      optionId: "low",
    });
    for (const [label, shape] of shapes) {
      await attempt(`set_config_option model ${label}`, "session/set_config_option", {
        sessionId,
        configId: "model",
        value: shape("grok-4.5"),
      });
    }
    await attempt("set_config_option model optionId (no value)", "session/set_config_option", {
      sessionId,
      configId: "model",
      optionId: "grok-4.5",
    });
    return finish(0);
  }

  if (MODE === "plan") {
    await request("session/set_mode", { sessionId, modeId: "plan" });
    console.log("\n=== set_mode plan ok ===");
    const res = await request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: PROMPT ?? "Write a one-sentence plan to create hello.txt, then exit plan mode." }],
    });
    console.log("\n=== prompt result ===");
    console.log(JSON.stringify(res, null, 2));
    console.log(`\nreverse requests seen: ${reverse.length}, plan RPC seen: ${planResolved}`);
    // Grace period: let the delayed duplicate-approval response (fired
    // ~1500ms after the first) and any reaction Grok has to it land in the
    // transcript before the process exits.
    await new Promise((r) => setTimeout(r, 2500));
    console.log(`\nfinal plan approval attempts sent: ${planApprovalCount}`);
    return finish(0);
  }

  finish(0);
};

main().catch((err) => {
  console.error("PROBE FAILED:", err.message);
  finish(1);
});
