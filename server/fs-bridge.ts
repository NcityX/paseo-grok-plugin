/**
 * Serves the ACP filesystem capability for one session.
 *
 * This is not an optional nicety. Grok delivers the plan body by writing
 * `plan.md` through `fs/write_text_file` and reading it back through
 * `fs/read_text_file`; the `exit_plan_mode` RPC frequently carries
 * `planContent: null`. A client that declares the capability and then answers
 * a read with `{}` makes Grok report "No plan content was found" even though
 * the file exists — every plan silently comes up empty.
 *
 * Equally important, a MISSING file must be answered with a JSON-RPC error,
 * not a fake success. When a not-yet-written `plan.md` was answered with `{}`,
 * Grok treated the read as authoritative and never inlined the plan; when it
 * got a proper error it fell back to sending the text inline instead.
 *
 * Because Grok chooses the paths, this is also a trust boundary: reads are
 * confined to explicit roots so a stray path can't turn the capability into a
 * way to hand back `~/.grok/auth.json`. `defaultReadOnlyRoots` adds the skill,
 * doc, and memory directories Grok is told to read. Those are not writable,
 * and `~/.grok` itself stays closed so `auth.json` stays out.
 */
import fs from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { resolveGrokHome } from "./grok-home";

export class FsBridgeError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = "FsBridgeError";
  }
}

/** JSON-RPC application error. Grok treats this as "no such file", correctly. */
const FILE_ERROR = -32000;

export interface FsBridgeOptions {
  /** Session working directory. Always an allowed root. */
  cwd: string;
  /**
   * Extra roots. The Grok session directory belongs here — that is where
   * `plan.md` lives, and it is outside the workspace.
   */
  extraRoots?: readonly string[];
  grokHome?: string;
  /**
   * Roots that may be read and not written. Skill and doc directories live
   * outside the workspace; opening them for write would let a session edit
   * its own instructions.
   */
  readOnlyRoots?: readonly string[];
}

export interface ReadTextFileParams {
  path: string;
  /** 1-based first line to return. */
  line?: number;
  /** Maximum number of lines to return. */
  limit?: number;
}

export interface WriteTextFileParams {
  path: string;
  content: string;
}

/** Where Grok keeps per-session state, including `plan.md`. */
export const grokSessionsRoot = (home: string = os.homedir(), grokHome = path.join(home, ".grok")): string =>
  path.join(grokHome, "sessions");

/**
 * Directories Grok is instructed to read that sit outside the workspace.
 * Read-only on every session. Deliberately not `~/.grok` (holds `auth.json`)
 * and not `~/.paseo` (holds the daemon config).
 */
export const defaultReadOnlyRoots = (home: string = os.homedir(), grokHome = path.join(home, ".grok")): readonly string[] => [
  path.join(home, ".agents", "skills"),
  path.join(home, ".claude", "skills"),
  path.join(grokHome, "skills"),
  path.join(grokHome, "bundled", "skills"),
  path.join(grokHome, "docs"),
  path.join(grokHome, "memory-v2"),
];

const isPlanFile = (filePath: string): boolean => path.basename(filePath) === "plan.md";

export class FsBridge {
  readonly #writeRoots: readonly Root[];
  readonly #readRoots: readonly Root[];
  /** Last plan text we saw written, so the plan card never has to guess. */
  #planText: string | undefined;

  constructor(options: FsBridgeOptions) {
    const sessions = path.join(options.grokHome ?? resolveGrokHome(), "sessions");
    this.#writeRoots = [pinRoot(options.cwd), ...[sessions, ...(options.extraRoots ?? [])].flatMap(optionalRoot)];
    const readOnly = (options.readOnlyRoots ?? []).flatMap(optionalRoot);
    this.#readRoots = [...this.#writeRoots, ...readOnly];
  }

  get planText(): string | undefined {
    return this.#planText;
  }

  #resolve(requested: string, kind: "read" | "write") {
    if (typeof requested !== "string" || requested.length === 0) {
      throw new FsBridgeError(FILE_ERROR, "Path must be a non-empty string");
    }
    if (requested.includes("\0")) {
      throw new FsBridgeError(FILE_ERROR, "Path contains a null byte");
    }
    if (!path.isAbsolute(requested)) {
      throw new FsBridgeError(FILE_ERROR, `Path must be absolute: ${requested}`);
    }

    const parts = requested.split(process.platform === "win32" ? /[\\/]/ : "/");
    if (parts.includes("..") || (process.platform === "win32" && parts.slice(1).some(p => /[. ]$|:/.test(p)))) {
      throw new FsBridgeError(FILE_ERROR, "Invalid path component");
    }
    const target = path.resolve(requested);
    const roots = kind === "write" ? this.#writeRoots : this.#readRoots;
    for (const root of roots) {
      for (const base of [root.logical, root.real]) {
        const relative = path.relative(base, target);
        if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) continue;
        return { root, parts: relative.split(path.sep) };
      }
    }
    throw new FsBridgeError(FILE_ERROR, "Path is outside this session's allowed roots");
  }

  async readTextFile(params: ReadTextFileParams): Promise<{ content: string }> {
    const target = this.#resolve(params.path, "read");

    let raw: string;
    try {
      raw = await accessFile(target);
    } catch {
      // Deliberately an error, never `{ content: "" }`: a fake success makes
      // Grok believe the file is genuinely empty.
      throw new FsBridgeError(FILE_ERROR, `Cannot read file: ${params.path}`);
    }

    if (isPlanFile(params.path)) this.#planText = raw;

    const content = slice(raw, params.line, params.limit);
    return { content };
  }

  async writeTextFile(params: WriteTextFileParams): Promise<Record<string, never>> {
    const target = this.#resolve(params.path, "write");
    if (typeof params.content !== "string") {
      throw new FsBridgeError(FILE_ERROR, "content must be a string");
    }

    await accessFile(target, params.content);

    // Cache on the way past so the plan card works even if Grok never asks
    // us to read the file back.
    if (isPlanFile(params.path)) this.#planText = params.content;

    return {};
  }
}

function slice(raw: string, line?: number, limit?: number): string {
  if (line === undefined && limit === undefined) return raw;

  const lines = raw.split("\n");
  const start = line === undefined ? 0 : Math.max(0, line - 1);
  const end = limit === undefined ? lines.length : start + Math.max(0, limit);
  return lines.slice(start, end).join("\n");
}

interface Root {
  logical: string;
  real: string;
  anchor: string;
  identity: string;
  missing: string[];
}

// An inaccessible or linked optional directory grants no capability.
function optionalRoot(name: string): Root[] {
  try {
    return [pinRoot(name)];
  } catch {
    return [];
  }
}

// Pin the nearest existing directory once. A missing sessions directory
// must never become a new trust anchor merely because a link appeared.
function pinRoot(name: string): Root {
  const logical = path.resolve(name);
  let current = logical;
  const missing: string[] = [];
  for (;;) {
    try {
      const stat = fs.lstatSync(current, { bigint: true });
      if (!stat.isDirectory()) throw new Error("Invalid filesystem root");
      const anchor = fs.realpathSync.native(current);
      return { logical, real: path.join(anchor, ...missing), anchor,
        identity: stat.dev + ":" + stat.ino, missing };
    } catch (err) {
      const parent = path.dirname(current);
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || parent === current) throw err;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

// Node lacks mkdirat/renameat. Use a private process so its kernel cwd
// pins each parent across operations, including on macOS without /proc.
// Never chdir the daemon. Only static code goes on argv, data goes on stdin.
const FILE_OPERATION = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { root, parts, content } = JSON.parse(fs.readFileSync(0, "utf8"));
const writing = typeof content === "string";
const stat = name => fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
const identity = s => s.dev + ":" + s.ino;
function check(ok) {
  if (!ok) throw new Error("Invalid filesystem path");
}
let expected = root.anchor;
let pinned = root.identity;
function verify() {
  check(fs.realpathSync.native(".") === expected && identity(stat(".")) === pinned);
}
process.chdir(expected);
verify();
const file = parts.pop();
for (const dir of [...root.missing, ...parts]) {
  verify();
  let entry = stat(dir);
  if (!entry && writing) {
    try { fs.mkdirSync(dir); } catch (err) { if (err.code !== "EEXIST") throw err; }
    entry = stat(dir);
  }
  check(entry?.isDirectory());
  pinned = identity(entry);
  expected = path.join(expected, dir);
  process.chdir(dir);
  verify();
}
const flags = fs.constants;
const noFollow = flags.O_NOFOLLOW || 0;
const original = stat(file);
check(!original || original.isFile());
if (!writing) {
  check(original);
  const fd = fs.openSync(file, flags.O_RDONLY | noFollow | flags.O_NONBLOCK);
  try {
    check(identity(fs.fstatSync(fd, { bigint: true })) === identity(original));
    verify();
    const data = fs.readFileSync(fd);
    verify();
    process.stdout.write(data);
  } finally {
    fs.closeSync(fd);
  }
} else {
  if (original) fs.accessSync(file, flags.W_OK);
  const tmp = ".grok-" + randomUUID();
  verify();
  const fd = fs.openSync(tmp, flags.O_WRONLY | flags.O_CREAT | flags.O_EXCL | noFollow, 0o600);
  let committed = false;
  try {
    const created = identity(fs.fstatSync(fd, { bigint: true }));
    fs.writeFileSync(fd, content);
    if (original) fs.fchmodSync(fd, Number(original.mode & 0o777n));
    verify();
    const current = stat(file);
    check(original ? current?.isFile() && identity(current) === identity(original) : !current);
    check(identity(stat(tmp)) === created);
    verify();
    fs.renameSync(tmp, file);
    committed = true;
  } finally {
    fs.closeSync(fd);
    if (!committed) fs.unlinkSync(tmp);
  }
}
`;

function accessFile(target: { root: Root; parts: string[] }, content?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=commonjs", "-e", FILE_OPERATION], {
      env: { ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const fail = () => reject(new FsBridgeError(FILE_ERROR, "Filesystem operation refused or failed"));
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stdout.on("error", fail);
    child.stdin.on("error", fail);
    child.once("error", fail);
    child.once("close", code => code === 0 ? resolve(Buffer.concat(chunks).toString("utf8")) : fail());
    child.stdin.end(JSON.stringify({ ...target, content }));
  });
}
