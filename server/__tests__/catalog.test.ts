import test from "node:test";
import assert from "node:assert/strict";
import type { ProviderCatalog, ProviderEvent } from "@getpaseo/plugin/server/provider";
import { GrokConnection, SUPPORTED_CAPABILITIES } from "../connection";

const GOOD_CATALOG: ProviderCatalog = {
  models: [{ id: "grok-4.7", label: "Grok 4.7", isDefault: true }],
  modes: [{ id: "auto", label: "Auto" }],
  defaultModel: "grok-4.7",
};

const EMPTY_CATALOG: ProviderCatalog = {
  models: [],
  modes: [{ id: "auto", label: "Auto" }],
  defaultModel: undefined,
};

async function requestCatalog(conn: GrokConnection, requestId: string): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  const off = conn.onEvent((ev) => events.push(ev));
  try {
    await conn.send({ type: "catalog", requestId });
  } finally {
    off();
  }
  return events;
}

test("catalog retries once on transient empty model list and caches the non-empty result", async () => {
  let calls = 0;
  const conn = new GrokConnection({
    version: 1,
    capabilities: SUPPORTED_CAPABILITIES,
    catalogReader: async () => (++calls === 1 ? EMPTY_CATALOG : GOOD_CATALOG),
  });
  const events = await requestCatalog(conn, "req-1");
  assert.equal(calls, 2);
  const cat = events.find((e) => e.type === "catalog");
  assert.ok(cat && cat.type === "catalog");
  assert.deepEqual(cat.catalog.models.map((m) => m.id), ["grok-4.7"]);
});

test("catalog keeps serving the last good models when a later refresh returns empty or throws", async () => {
  const responses: Array<ProviderCatalog | Error> = [
    GOOD_CATALOG,
    EMPTY_CATALOG,
    EMPTY_CATALOG,
    new Error("transient quota error"),
  ];
  const conn = new GrokConnection({
    version: 1,
    capabilities: SUPPORTED_CAPABILITIES,
    catalogReader: async () => {
      const next = responses.shift()!;
      if (next instanceof Error) throw next;
      return next;
    },
  });

  const first = await requestCatalog(conn, "req-1");
  assert.ok(first.some((e) => e.type === "catalog" && e.catalog.models.length === 1));

  const onEmpty = await requestCatalog(conn, "req-2");
  const emptyCat = onEmpty.find((e) => e.type === "catalog");
  assert.ok(emptyCat && emptyCat.type === "catalog");
  assert.deepEqual(emptyCat.catalog.models.map((m) => m.id), ["grok-4.7"]);
  assert.ok(onEmpty.some((e) => e.type === "request.completed"));

  const onError = await requestCatalog(conn, "req-3");
  const errCat = onError.find((e) => e.type === "catalog");
  assert.ok(errCat && errCat.type === "catalog");
  assert.deepEqual(errCat.catalog.models.map((m) => m.id), ["grok-4.7"]);
  assert.ok(onError.some((e) => e.type === "request.completed"));
});

test("catalog fails cleanly instead of publishing an empty list when no cached catalog exists", async () => {
  const conn = new GrokConnection({
    version: 1,
    capabilities: SUPPORTED_CAPABILITIES,
    catalogReader: async () => EMPTY_CATALOG,
  });
  const events = await requestCatalog(conn, "req-empty");
  assert.ok(!events.some((e) => e.type === "catalog"));
  const failed = events.find((e) => e.type === "request.failed");
  assert.ok(failed && failed.type === "request.failed");
  assert.match(failed.error.message, /empty model catalog/i);
});
