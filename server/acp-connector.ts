/**
 * The JSON-RPC 2.0 layer over a Grok child's stdio.
 *
 * Framing is newline-delimited JSON — no Content-Length headers — read via
 * `node:readline`, which already buffers partial lines across chunk
 * boundaries and splits multiple frames delivered in one chunk. A line that
 * fails to parse is recorded and skipped; it never crashes the session.
 *
 * Dispatch, per frame shape:
 *  - `id` present, no `method`      -> response to one of OUR outbound requests.
 *  - `id` present AND `method`      -> REVERSE REQUEST from Grok; must be answered.
 *  - `method` present, no `id`      -> notification.
 *
 * Every inbound method is normalised with `normalizeMethod()` before it
 * reaches a handler, but replies always go out on the frame's ORIGINAL id.
 * Reverse requests are never auto-answered: an unknown method still reaches
 * `onReverseRequest` handlers instead of being ACKed with `{}`.
 */
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { normalizeMethod } from "../shared/contracts";
import { OutboundRequestRegistry, ReverseRequestRegistry } from "./pending-requests";

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface ReverseRequestEvent {
  /** The id exactly as it arrived; always used to reply. */
  id: number | string;
  /** Method after `normalizeMethod()`. */
  method: string;
  /** Method exactly as Grok sent it, before normalisation. */
  rawMethod: string;
  params: unknown;
}

export interface NotificationEvent {
  method: string;
  rawMethod: string;
  params: unknown;
}

export interface UnparsableLineEvent {
  line: string;
  error: Error;
}

type ReverseRequestHandler = (event: ReverseRequestEvent) => void;
type NotificationHandler = (event: NotificationEvent) => void;
type UnparsableLineHandler = (event: UnparsableLineEvent) => void;
type Unsubscribe = () => void;

/** Minimal shape a connector needs from a child process. `GrokProcess.child` satisfies it. */
export interface AcpProcessLike {
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  once(event: "exit" | "close", listener: () => void): unknown;
}

export class AcpRemoteError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    // Expose known service failures without dumping raw response data (which
    // may contain prompts, URLs or credentials) into timelines and logs.
    const status = data && typeof data === "object" ? (data as { http_status?: unknown }).http_status : undefined;
    const detail = data && typeof data === "object" ? (data as { message?: unknown }).message : undefined;
    super(status === 402
      ? (typeof detail === "string" && detail.includes("usage balance exhausted")
        ? "Grok Build usage balance exhausted (HTTP 402). Restore account usage balance before retrying."
        : "Grok API payment required (HTTP 402). Check account usage and billing.")
      : status === 401 ? "Grok authentication failed (HTTP 401). Sign in again."
      : status === 429 ? "Grok API rate limit reached (HTTP 429). Retry later."
      : message);
    this.name = "AcpRemoteError";
  }
}

/** Thrown by `respond`/`respondError` instead of writing a frame twice or to a dead id. */
export class ReverseRequestLateAnswerError extends Error {
  constructor(readonly id: number | string, readonly reason: "expired" | "already-answered" | "unknown") {
    super(`Cannot answer reverse request ${String(id)}: ${reason}`);
    this.name = "ReverseRequestLateAnswerError";
  }
}

export interface AcpConnectorOptions {
  /** Optional default deadline (ms) applied to every inbound reverse request. */
  reverseRequestDeadlineMs?: number;
}

/* -------------------------------------------------------------------------- */
/* Connector                                                                   */
/* -------------------------------------------------------------------------- */

export class AcpConnector {
  #stdin: NodeJS.WritableStream;
  #rl: ReadlineInterface;
  #outbound = new OutboundRequestRegistry();
  #reverse = new ReverseRequestRegistry();
  #reverseHandlers: ReverseRequestHandler[] = [];
  #notificationHandlers: NotificationHandler[] = [];
  #unparsableHandlers: UnparsableLineHandler[] = [];
  #reverseDeadlineMs: number | undefined;
  #nextId = 1;
  #closed = false;

  constructor(child: AcpProcessLike, options: AcpConnectorOptions = {}) {
    this.#stdin = child.stdin;
    this.#reverseDeadlineMs = options.reverseRequestDeadlineMs;
    this.#rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.#rl.on("line", (line) => this.#handleLine(line));
    child.once("exit", () => this.#handleProcessGone());
    child.once("close", () => this.#handleProcessGone());
  }

  /** Send a request to Grok; resolves/rejects when the matching response arrives. */
  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    const id = this.#nextId++;
    const promise = this.#outbound.register<T>(id);
    this.#write({ jsonrpc: "2.0", id, method, params });
    return promise;
  }

  /** Send a one-way notification to Grok. */
  notify(method: string, params?: unknown): void {
    this.#write({ jsonrpc: "2.0", method, params });
  }

  /** Answer a reverse request. Throws `ReverseRequestLateAnswerError` rather than send twice. */
  respond(id: number | string, result: unknown): void {
    this.#markAnswered(id);
    this.#write({ jsonrpc: "2.0", id, result });
  }

  /** Answer a reverse request with an error. Same late/duplicate guard as `respond`. */
  respondError(id: number | string, code: number, message: string, data?: unknown): void {
    this.#markAnswered(id);
    const error: JsonRpcErrorObject = data === undefined ? { code, message } : { code, message, data };
    this.#write({ jsonrpc: "2.0", id, error });
  }

  /** Register a handler for reverse requests. Every one must eventually get `respond`/`respondError`. */
  onReverseRequest(handler: ReverseRequestHandler): Unsubscribe {
    this.#reverseHandlers.push(handler);
    return () => {
      this.#reverseHandlers = this.#reverseHandlers.filter((h) => h !== handler);
    };
  }

  onNotification(handler: NotificationHandler): Unsubscribe {
    this.#notificationHandlers.push(handler);
    return () => {
      this.#notificationHandlers = this.#notificationHandlers.filter((h) => h !== handler);
    };
  }

  /** Malformed inbound lines are reported here rather than thrown. */
  onUnparsableLine(handler: UnparsableLineHandler): Unsubscribe {
    this.#unparsableHandlers.push(handler);
    return () => {
      this.#unparsableHandlers = this.#unparsableHandlers.filter((h) => h !== handler);
    };
  }

  /** Explicitly expire a reverse request id, e.g. on a policy-driven timeout owned by the caller. */
  expireReverseRequest(id: number | string): void {
    this.#reverse.expire(id);
  }

  /** Stop reading, reject all outstanding outbound requests. Does not touch the child process. */
  close(): void {
    this.#handleProcessGone();
    this.#rl.close();
  }

  /* ------------------------------------------------------------------------ */
  /* Internals                                                                 */
  /* ------------------------------------------------------------------------ */

  #markAnswered(id: number | string): void {
    const outcome = this.#reverse.answer(id);
    if (outcome.status !== "answered") {
      throw new ReverseRequestLateAnswerError(id, outcome.reason);
    }
  }

  #write(frame: Record<string, unknown>): void {
    if (this.#closed) {
      throw new Error("Cannot write to a closed AcpConnector");
    }
    this.#stdin.write(JSON.stringify(frame) + "\n");
  }

  #handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let frame: unknown;
    try {
      frame = JSON.parse(trimmed);
    } catch (err) {
      this.#reportUnparsable(line, err);
      return;
    }
    if (frame === null || typeof frame !== "object") {
      this.#reportUnparsable(line, new Error("Frame is not a JSON object"));
      return;
    }

    const obj = frame as Record<string, unknown>;
    const hasId = obj.id !== undefined;
    const hasMethod = typeof obj.method === "string";

    if (hasId && !hasMethod) {
      this.#handleResponse(obj.id as number | string, obj.result, obj.error as JsonRpcErrorObject | undefined);
      return;
    }
    if (hasId && hasMethod) {
      this.#handleReverseRequest(obj.id as number | string, obj.method as string, obj.params);
      return;
    }
    if (!hasId && hasMethod) {
      this.#handleNotification(obj.method as string, obj.params);
      return;
    }
    this.#reportUnparsable(line, new Error("Frame has neither id nor method"));
  }

  #handleResponse(id: number | string, result: unknown, error: JsonRpcErrorObject | undefined): void {
    if (error) {
      this.#outbound.reject(id, new AcpRemoteError(error.code, error.message, error.data));
    } else {
      this.#outbound.resolve(id, result);
    }
  }

  #handleReverseRequest(id: number | string, rawMethod: string, params: unknown): void {
    try {
      this.#reverse.register(id, this.#reverseDeadlineMs);
    } catch (err) {
      this.#reportUnparsable(JSON.stringify({ id, method: rawMethod }), err);
      return;
    }
    const method = normalizeMethod(rawMethod);
    const event: ReverseRequestEvent = { id, method, rawMethod, params };
    for (const handler of this.#reverseHandlers) {
      handler(event);
    }
  }

  #handleNotification(rawMethod: string, params: unknown): void {
    const method = normalizeMethod(rawMethod);
    const event: NotificationEvent = { method, rawMethod, params };
    for (const handler of this.#notificationHandlers) {
      handler(event);
    }
  }

  #reportUnparsable(line: string, err: unknown): void {
    const error = err instanceof Error ? err : new Error(String(err));
    for (const handler of this.#unparsableHandlers) {
      handler({ line, error });
    }
  }

  #handleProcessGone(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#outbound.rejectAll(new Error("Grok process exited before all requests completed"));
  }
}
