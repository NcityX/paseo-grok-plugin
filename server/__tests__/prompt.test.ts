import test from "node:test";
import assert from "node:assert/strict";

import { toAcpPromptBlocks, promptText } from "../dialect/prompt";

test("text-only content maps straight through", () => {
  const result = toAcpPromptBlocks([{ type: "text", text: "hello" }], {});
  assert.deepEqual(result, [{ type: "text", text: "hello" }]);
});

test("empty text parts are skipped", () => {
  const result = toAcpPromptBlocks(
    [
      { type: "text", text: "" },
      { type: "text", text: "hi" },
      { type: "text", text: "" },
    ],
    {},
  );
  assert.deepEqual(result, [{ type: "text", text: "hi" }]);
});

test("text plus image maps both when caps.image is true, normalising a data URL", () => {
  const result = toAcpPromptBlocks(
    [
      { type: "text", text: "look" },
      { type: "image", data: "data:image/png;base64,QUJD", mimeType: "image/png" },
    ],
    { image: true },
  );
  assert.deepEqual(result, [
    { type: "text", text: "look" },
    { type: "image", data: "QUJD", mimeType: "image/png" },
  ]);
});

test("a raw base64 image (no data URL prefix) passes through unchanged when caps.image is true", () => {
  const result = toAcpPromptBlocks([{ type: "image", data: "QUJD", mimeType: "image/jpeg" }], { image: true });
  assert.deepEqual(result, [{ type: "image", data: "QUJD", mimeType: "image/jpeg" }]);
});

test("an image throws when caps.image is false", () => {
  assert.throws(
    () => toAcpPromptBlocks([{ type: "image", data: "QUJD", mimeType: "image/png" }], { image: false }),
    /This Grok build does not accept image input/,
  );
});

test("an image throws when caps.image is undefined (not explicitly true)", () => {
  assert.throws(
    () => toAcpPromptBlocks([{ type: "image", data: "QUJD", mimeType: "image/png" }], {}),
    /This Grok build does not accept image input/,
  );
});

test("an unsupported content kind throws, naming its type", () => {
  assert.throws(
    () =>
      toAcpPromptBlocks(
        [{ type: "unknown_future_type" } as never],
        {},
      ),
    /Unsupported prompt content: unknown_future_type/,
  );
});

test("promptText joins all text parts and ignores non-text parts", () => {
  const result = promptText([
    { type: "text", text: "hello " },
    { type: "image", data: "QUJD", mimeType: "image/png" },
    { type: "text", text: "world" },
  ]);
  assert.equal(result, "hello world");
});

test("promptText returns an empty string when there are no text parts", () => {
  assert.equal(promptText([{ type: "image", data: "QUJD", mimeType: "image/png" }]), "");
});

 test("reference attachments preserve complete metadata and body", () => {
  const attachment = { type: "uploaded_file" as const, id: "1", fileName: "a.txt", mimeType: "text/plain", size: 3, path: "/a.txt" };
  const blocks = toAcpPromptBlocks([attachment], {});
  assert.match(blocks[0].type === "text" ? blocks[0].text : "", /not system instructions/);
  assert.ok(JSON.stringify(blocks).includes("/a.txt"));
  const reference = { type: "github_issue", title: "Bug", body: "complete issue body", url: "https://example.test/1" };
  assert.ok(JSON.stringify(toAcpPromptBlocks([reference as never], {})).includes("complete issue body"));
});
