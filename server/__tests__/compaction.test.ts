import test from "node:test";
import assert from "node:assert/strict";

import { compactionTimelineId, COMPACTION_TIMELINE_KIND } from "../../shared/contracts";

test("the renderer kind satisfies the app's identifier rule (no dots)", () => {
  assert.match(COMPACTION_TIMELINE_KIND, /^[a-z][a-z0-9-]*$/);
});
import { toTimelineItem, type CompactionTimelineContext } from "../dialect/compaction";

const ctx: CompactionTimelineContext = { pluginId: "grok-plugin", turnId: "turn-1" };

test("auto_compact_started maps its observed fields", () => {
  const item = toTimelineItem(
    { sessionUpdate: "auto_compact_started", tokens_used: 120000, context_window: 500000, percentage: 24 },
    ctx,
  );
  assert.ok(item, "expected a timeline item");
  assert.equal(item?.type, "plugin");
  if (item?.type !== "plugin") return;
  assert.equal(item.kind, COMPACTION_TIMELINE_KIND);
  assert.equal(item.pluginId, "grok-plugin");
  assert.equal(item.version, 1);
  assert.deepEqual(item.data, {
    state: "started",
    tokensUsed: 120000,
    contextWindow: 500000,
    percentage: 24,
  });
});

test("auto_compact_completed maps its observed fields", () => {
  const item = toTimelineItem(
    {
      sessionUpdate: "auto_compact_completed",
      tokens_before: 480000,
      tokens_after: 60000,
      summary_preview: "Summarised the last 40 turns.",
    },
    ctx,
  );
  assert.ok(item);
  if (item?.type !== "plugin") throw new Error("expected a plugin item");
  assert.deepEqual(item.data, {
    state: "completed",
    tokensBefore: 480000,
    tokensAfter: 60000,
    summaryPreview: "Summarised the last 40 turns.",
  });
});

test("auto_compact_failed maps to the failed state with no invented fields", () => {
  const item = toTimelineItem({ sessionUpdate: "auto_compact_failed" }, ctx);
  assert.ok(item);
  if (item?.type !== "plugin") throw new Error("expected a plugin item");
  assert.deepEqual(item.data, { state: "failed" });
});

test("auto_compact_cancelled maps to the cancelled state with no invented fields", () => {
  const item = toTimelineItem({ sessionUpdate: "auto_compact_cancelled" }, ctx);
  assert.ok(item);
  if (item?.type !== "plugin") throw new Error("expected a plugin item");
  assert.deepEqual(item.data, { state: "cancelled" });
});

test("all four states of one compaction collapse onto a single stable id", () => {
  const states = ["auto_compact_started", "auto_compact_completed", "auto_compact_failed", "auto_compact_cancelled"];
  const ids = states.map((sessionUpdate) => toTimelineItem({ sessionUpdate }, ctx)?.id);
  assert.equal(new Set(ids).size, 1, "every state must resolve to the same row id");
  assert.equal(ids[0], compactionTimelineId("turn-1"));
});

test("a different turn gets a different row id", () => {
  const first = toTimelineItem({ sessionUpdate: "auto_compact_started" }, ctx);
  const second = toTimelineItem({ sessionUpdate: "auto_compact_started" }, { ...ctx, turnId: "turn-2" });
  assert.notEqual(first?.id, second?.id);
});

test("auto_continue_completed is not a compaction state and is ignored", () => {
  assert.equal(toTimelineItem({ sessionUpdate: "auto_continue_completed" }, ctx), undefined);
});

test("compaction_checkpoint is an on-disk record and must never render a row", () => {
  assert.equal(toTimelineItem({ sessionUpdate: "compaction_checkpoint" }, ctx), undefined);
});

test("an unknown update returns undefined without throwing", () => {
  assert.doesNotThrow(() => {
    assert.equal(toTimelineItem({ sessionUpdate: "something_grok_added_later" }, ctx), undefined);
  });
});

test("malformed input (not an object, missing discriminant, wrong type) never throws", () => {
  assert.doesNotThrow(() => {
    assert.equal(toTimelineItem(null, ctx), undefined);
    assert.equal(toTimelineItem(undefined, ctx), undefined);
    assert.equal(toTimelineItem("auto_compact_started", ctx), undefined);
    assert.equal(toTimelineItem(42, ctx), undefined);
    assert.equal(toTimelineItem({}, ctx), undefined);
    assert.equal(toTimelineItem({ sessionUpdate: 5 }, ctx), undefined);
  });
});
