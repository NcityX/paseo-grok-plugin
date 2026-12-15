import test from "node:test";
import assert from "node:assert/strict";

import { toAcpMcpServers } from "../dialect/mcp";

test("stdio server maps env record to name/value pairs and defaults args/env", () => {
  const servers = {
    fs: {
      type: "stdio" as const,
      command: "mcp-fs",
      args: ["--root", "/tmp"],
      env: { FOO: "bar", BAZ: "qux" },
      alwaysLoad: true,
    },
  };

  const result = toAcpMcpServers(servers);

  assert.deepEqual(result, [
    {
      name: "fs",
      command: "mcp-fs",
      args: ["--root", "/tmp"],
      env: [
        { name: "FOO", value: "bar" },
        { name: "BAZ", value: "qux" },
      ],
    },
  ]);
});

test("stdio server with no args/env defaults to empty arrays", () => {
  const servers = {
    bare: { type: "stdio" as const, command: "mcp-bare" },
  };

  const result = toAcpMcpServers(servers);

  assert.deepEqual(result, [{ name: "bare", command: "mcp-bare", args: [], env: [] }]);
});

test("http server maps headers record to name/value pairs", () => {
  const servers = {
    api: {
      type: "http" as const,
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer token", "X-Trace": "1" },
    },
  };

  const result = toAcpMcpServers(servers);

  assert.deepEqual(result, [
    {
      type: "http",
      name: "api",
      url: "https://example.com/mcp",
      headers: [
        { name: "Authorization", value: "Bearer token" },
        { name: "X-Trace", value: "1" },
      ],
    },
  ]);
});

test("sse server with no headers defaults to an empty array", () => {
  const servers = {
    events: { type: "sse" as const, url: "https://example.com/sse" },
  };

  const result = toAcpMcpServers(servers);

  assert.deepEqual(result, [{ type: "sse", name: "events", url: "https://example.com/sse", headers: [] }]);
});

test("an empty server map produces an empty array", () => {
  assert.deepEqual(toAcpMcpServers({}), []);
});

test("insertion order of the input record is preserved in the output array", () => {
  const servers = {
    third: { type: "stdio" as const, command: "c" },
    first: { type: "stdio" as const, command: "a" },
    second: { type: "stdio" as const, command: "b" },
  };

  const result = toAcpMcpServers(servers);

  assert.deepEqual(
    result.map((s) => s.name),
    ["third", "first", "second"],
  );
});

test("the input record and its nested config objects are never mutated", () => {
  const env = { FOO: "bar" };
  const args = ["--flag"];
  const servers = {
    fs: { type: "stdio" as const, command: "mcp-fs", args, env },
  };
  const snapshot = JSON.parse(JSON.stringify(servers));

  toAcpMcpServers(servers);

  assert.deepEqual(servers, snapshot);
  assert.strictEqual(servers.fs.args, args);
  assert.strictEqual(servers.fs.env, env);
});
