import test from "node:test";
import assert from "node:assert/strict";

import { toProviderUsage } from "../dialect/usage";

test("a full payload maps every field, including the injected context window max", () => {
  const result = toProviderUsage(
    {
      totalTokens: 150000,
      inputTokens: 100000,
      outputTokens: 40000,
      thoughtTokens: 8000,
      cachedWriteTokens: 12000,
    },
    500000,
  );
  assert.deepEqual(result, {
    inputTokens: 88000,
    outputTokens: 40000,
    cachedInputTokens: 12000,
    contextWindowUsedTokens: 150000,
    contextWindowMaxTokens: 500000,
  });
});

test("a prompt-result total wins over the summed usage total, and cache reads map through", () => {
  const result = toProviderUsage(
    { totalTokens: 61107, inputTokens: 60516, outputTokens: 591, cachedReadTokens: 22016, cachedWriteTokens: 1 },
    500000,
    20801,
  );
  assert.equal(result?.contextWindowUsedTokens, 20801);
  // Grok's inputTokens is the full prompt; Paseo's is the uncached remainder.
  assert.equal(result?.inputTokens, 60516 - 22016);
  assert.equal(result?.outputTokens, 591);
  assert.equal(result?.cachedInputTokens, 22016);
  assert.ok(!("totalCostUsd" in (result as object)));
});

test("cache creation tokens are also removed from the reported input, and the result never goes negative", () => {
  const result = toProviderUsage({
    inputTokens: 912328, outputTokens: 30561, cachedReadTokens: 662784, cacheCreationTokens: 1000, costUsdTicks: 3447076400,
  });
  assert.equal(result?.inputTokens, 912328 - 662784 - 1000);
  assert.equal(result?.cachedInputTokens, 662784);
  assert.equal(result?.totalCostUsd, 0.34470764);

  const clamped = toProviderUsage({ inputTokens: 100, cachedReadTokens: 150 });
  assert.equal(clamped?.inputTokens, 0);
  assert.equal(clamped?.cachedInputTokens, 150);
});

test("without any cache figure the input count passes through unchanged", () => {
  const result = toProviderUsage({ inputTokens: 4321, outputTokens: 10 });
  assert.equal(result?.inputTokens, 4321);
  assert.ok(!("cachedInputTokens" in (result as object)));
});

test("cachedWriteTokens is used when no cache-read figure was sent", () => {
  const result = toProviderUsage({ totalTokens: 100, cachedWriteTokens: 12 });
  assert.equal(result?.cachedInputTokens, 12);
  assert.equal(result?.contextWindowUsedTokens, 100);
});

test("a partial payload omits absent fields rather than defaulting them to 0", () => {
  const result = toProviderUsage({ totalTokens: 90000, inputTokens: 70000 }, 500000);
  assert.ok(result);
  assert.equal(result?.inputTokens, 70000);
  assert.equal(result?.contextWindowUsedTokens, 90000);
  assert.equal(result?.contextWindowMaxTokens, 500000);
  // outputTokens and cachedInputTokens were never sent by Grok, so they must
  // be genuinely absent from the result, not present-and-zero.
  assert.ok(!("outputTokens" in (result as object)), "outputTokens must be absent, not 0");
  assert.ok(!("cachedInputTokens" in (result as object)), "cachedInputTokens must be absent, not 0");
});

test("an empty usage payload returns undefined rather than a zero-filled object", () => {
  assert.equal(toProviderUsage({}, 500000), undefined);
  assert.equal(toProviderUsage({}, undefined), undefined);
});

test("no usage object at all returns undefined", () => {
  assert.equal(toProviderUsage(undefined, 500000), undefined);
});

test("a decreasing context value passes through unchanged, never clamped or ratcheted", () => {
  const before = toProviderUsage({ totalTokens: 480000 }, 500000);
  const after = toProviderUsage({ totalTokens: 60000 }, 500000);
  assert.equal(before?.contextWindowUsedTokens, 480000);
  assert.equal(after?.contextWindowUsedTokens, 60000);
  assert.ok((after?.contextWindowUsedTokens ?? 0) < (before?.contextWindowUsedTokens ?? 0));
});

test("contextWindowMaxTokens is omitted when the caller never passed one", () => {
  const result = toProviderUsage({ totalTokens: 1000 });
  assert.ok(result);
  assert.ok(!("contextWindowMaxTokens" in (result as object)));
});
