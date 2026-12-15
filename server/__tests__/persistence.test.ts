import test from "node:test";
import assert from "node:assert/strict";

import {
  toPersistence,
  fromPersistence,
  PersistenceVersionError,
  FORBIDDEN_PERSISTENCE_KEYS,
} from "../persistence";
import { PERSISTENCE_VERSION, type GrokPersistedSession } from "../../shared/contracts";

const base: GrokPersistedSession = {
  version: PERSISTENCE_VERSION,
  grokSessionId: "01a0b257-f6f9-7442-a561-82d8d04ba139",
  cwd: "/tmp/work space",
  permissionMode: "ask",
  planMode: false,
};

test("a full session round-trips unchanged", () => {
  const session: GrokPersistedSession = {
    ...base,
    model: "grok-4.6",
    confirmedEffort: "high",
    permissionMode: "always-approve",
    planMode: true,
  };
  assert.deepEqual(fromPersistence(toPersistence(session)), session);
});

test("optional fields are omitted rather than stored as undefined", () => {
  const stored = toPersistence(base).data as Record<string, unknown>;
  assert.ok(!("model" in stored));
  assert.ok(!("confirmedEffort" in stored));
  assert.ok(!("awaitingPlanApproval" in stored));
});

test("credentials, environment and rpc ids are never persisted", () => {
  const session = {
    ...base,
    model: "grok-4.6",
    confirmedEffort: "high",
    awaitingPlanApproval: true,
    // Fields a careless caller might hand us. None may survive.
    env: { GROK_TOKEN: "secret" },
    apiKey: "sk-live-xxxx",
    toolCallId: "call-45123ac2",
    rpcId: 3,
  } as unknown as GrokPersistedSession;

  const stored = toPersistence(session).data as Record<string, unknown>;
  for (const key of FORBIDDEN_PERSISTENCE_KEYS) {
    assert.ok(!(key in stored), `${key} must never be persisted`);
  }
  assert.ok(!JSON.stringify(stored).includes("secret"));
  assert.ok(!JSON.stringify(stored).includes("sk-live-xxxx"));
});

test("awaiting plan approval survives, but carries no rpc identity", () => {
  const stored = toPersistence({ ...base, awaitingPlanApproval: true }).data as Record<string, unknown>;
  assert.equal(stored.awaitingPlanApproval, true);
  // Resume may only re-enter the review; it must never claim to hold a live
  // approval channel, so nothing identifying the dead RPC is kept.
  assert.ok(!("toolCallId" in stored));
  assert.ok(!("rpcId" in stored));
});

test("an unknown persistence version is reported rather than silently accepted", () => {
  assert.throws(() => fromPersistence({ version: 99, data: {} }), PersistenceVersionError);
});

test("a corrupt or foreign payload degrades to a fresh session", () => {
  assert.equal(fromPersistence(undefined), undefined);
  assert.equal(fromPersistence({ version: PERSISTENCE_VERSION, data: null }), undefined);
  assert.equal(fromPersistence({ version: PERSISTENCE_VERSION, data: [1, 2] }), undefined);
  // No grok session id means there is nothing to resume onto.
  assert.equal(fromPersistence({ version: PERSISTENCE_VERSION, data: { cwd: "/tmp" } }), undefined);
  assert.equal(
    fromPersistence({ version: PERSISTENCE_VERSION, data: { grokSessionId: "s1" } }),
    undefined,
  );
});

test("an unrecognised permission mode falls back to ask, never to always-approve", () => {
  const restored = fromPersistence({
    version: PERSISTENCE_VERSION,
    data: { grokSessionId: "s1", cwd: "/tmp", permissionMode: "yolo-supreme", planMode: false },
  });
  assert.equal(restored?.permissionMode, "ask");
});

test("planMode only restores on an exact true, not on a truthy value", () => {
  const restored = fromPersistence({
    version: PERSISTENCE_VERSION,
    data: { grokSessionId: "s1", cwd: "/tmp", permissionMode: "ask", planMode: "yes" },
  });
  assert.equal(restored?.planMode, false);
});

test("unknown stored keys are dropped instead of being carried through", () => {
  const restored = fromPersistence({
    version: PERSISTENCE_VERSION,
    data: {
      grokSessionId: "s1",
      cwd: "/tmp",
      permissionMode: "ask",
      planMode: false,
      somethingNew: "from a future version",
    },
  });
  assert.ok(restored);
  assert.ok(!("somethingNew" in restored));
});
