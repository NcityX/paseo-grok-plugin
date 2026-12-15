/** Opt-in real CLI management and plan-feedback smoke, isolated scratch cwd. */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GrokSession } from "../server/session";
import { listNativeSessions } from "../server/session-catalog";
import { inspectSession, exportSession, forkSession } from "../server/session-management";

async function waitForNativeSession(ref: { sessionId: string; cwd: string }, timeoutMs = 5000): Promise<void> {
  // Host session/list indexes asynchronously (~0.7–1.0s after session/new on
  // grok 1.0.46); a one-shot assert races the search index.
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await listNativeSessions({ cwd: ref.cwd })).some(s => s.sessionId === ref.sessionId)) return;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`listNativeSessions({ cwd }) did not contain the just-started session within ${timeoutMs}ms`);
}

async function main() {
  const cwd = mkdtempSync(join(tmpdir(), "grok-management-"));
  const live = process.env.GROK_LIVE_MODEL_SMOKE === "1";
  let review: Promise<boolean> | undefined;
  const session = new GrokSession({ sessionId: "management-smoke", cwd, env: {}, permissionMode: "ask", planMode: true, model: "grok-4.7", effort: "low", openRequestId: "management-open", emit(event) {
    if (event.type === "session.permission") {
      if (event.request.kind === "plan") {
        review = session.reviewPlan("implement", "Reply PLAN_NOTES_OK and do not create or modify any files.");
        review.catch(e => console.error("Review failed:", e.message));
      } else void session.respondToPermission(event.request.id, { behavior: "deny" });
    }
  } });
  const timer = setTimeout(() => { void session.close(); process.exitCode = 1; console.error("Management smoke timeout"); }, 180000);
  try {
    await session.start();
    const ref = { sessionId: session.snapshot()!.grokSessionId, cwd };
    if (live) {
      await session.prompt("Plan a brief greeting. Do not use shell or filesystem tools. Write a one-line plan inline and call exit_plan_mode to request approval. After approval follow the review notes.");
      assert.ok(review, "real CLI must request plan approval");
      assert.equal(await review, true);
      console.log("live Plan approval with queued notes: PASS");
    }
    await waitForNativeSession(ref);
    const context = await session.inspectContext();
    assert.ok(context && context.total > 0);
    if (live) {
      const details = await inspectSession(ref);
      assert.ok(details.context && details.context.total > 0);
      console.log("native catalog, context and recorded usage: PASS", JSON.stringify(details.usage));
      const exported = await exportSession(ref);
      assert.ok(typeof exported.markdown === "string");
      assert.match(exported.markdown, /PLAN_NOTES_OK/);
    } else {
      // Without a model turn, grok 1.0.46 `usage`/`export` exit non-zero ("No usage
      // recorded" / "no conversation content"). Catalog + live context + fork still gate.
      console.log("native catalog and live context: PASS", JSON.stringify({ used: context!.used, total: context!.total }));
    }
    const child = await forkSession(ref);
    assert.notEqual(child.sessionId, ref.sessionId);
    console.log(live ? "native export and fork: PASS" : "native fork: PASS");
  } finally { clearTimeout(timer); await session.close(); }
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
