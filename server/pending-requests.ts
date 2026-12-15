/**
 * Correlation and expiry for in-flight JSON-RPC calls in both directions.
 * Transport-agnostic: no child process, no stdio, fully unit-testable.
 *
 *  - Outbound: requests WE send to Grok (`session/new`, `session/prompt`, ...).
 *    `OutboundRequestRegistry` maps id -> {resolve, reject} and can reject
 *    everything at once when the child exits.
 *
 *  - Inbound / reverse: requests GROK sends to US (`x.ai/exit_plan_mode`,
 *    `session/request_permission`, ...). `ReverseRequestRegistry` tracks each
 *    id's lifecycle (pending -> answered | expired) so a late or duplicate
 *    answer is a reported no-op instead of silently attaching to the wrong
 *    RPC or being sent twice.
 */

/* -------------------------------------------------------------------------- */
/* Outbound (we call Grok)                                                    */
/* -------------------------------------------------------------------------- */

type PendingId = string | number;

interface OutboundEntry {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export class DuplicateOutboundRequestError extends Error {
  constructor(readonly id: PendingId) {
    super(`Outbound request id already pending: ${String(id)}`);
    this.name = "DuplicateOutboundRequestError";
  }
}

export class OutboundRequestRegistry {
  #pending = new Map<PendingId, OutboundEntry>();

  /**
   * Register a new outbound request awaiting a response. If `id` is already
   * pending, the *existing* request is left untouched and the promise
   * returned here rejects immediately with `DuplicateOutboundRequestError` —
   * ids are never silently shared between two callers.
   */
  register<T = unknown>(id: PendingId): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.#pending.has(id)) {
        reject(new DuplicateOutboundRequestError(id));
        return;
      }
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    });
  }

  /** Resolve a pending outbound request. Returns false if `id` isn't pending. */
  resolve(id: PendingId, value: unknown): boolean {
    const entry = this.#pending.get(id);
    if (!entry) return false;
    this.#pending.delete(id);
    entry.resolve(value);
    return true;
  }

  /** Reject a pending outbound request. Returns false if `id` isn't pending. */
  reject(id: PendingId, error: Error): boolean {
    const entry = this.#pending.get(id);
    if (!entry) return false;
    this.#pending.delete(id);
    entry.reject(error);
    return true;
  }

  /** Reject every still-pending outbound request, e.g. on process exit. */
  rejectAll(error: Error): void {
    const entries = [...this.#pending.entries()];
    this.#pending.clear();
    for (const [, entry] of entries) {
      entry.reject(error);
    }
  }

  has(id: PendingId): boolean {
    return this.#pending.has(id);
  }

  get size(): number {
    return this.#pending.size;
  }
}

/* -------------------------------------------------------------------------- */
/* Inbound / reverse (Grok calls us)                                          */
/* -------------------------------------------------------------------------- */

export type ReverseRequestId = string | number;

export type ReverseRequestOutcome =
  | { status: "answered" }
  | { status: "late"; reason: "expired" | "already-answered" | "unknown" };

type ReverseRequestState = "pending" | "answered" | "expired";

interface ReverseRequestEntry {
  state: ReverseRequestState;
  deadline?: ReturnType<typeof setTimeout>;
}

export class DuplicateReverseRequestError extends Error {
  constructor(readonly id: ReverseRequestId) {
    super(`Reverse request id already registered: ${String(id)}`);
    this.name = "DuplicateReverseRequestError";
  }
}

export class ReverseRequestRegistry {
  #entries = new Map<ReverseRequestId, ReverseRequestEntry>();

  /**
   * Register a pending reverse RPC. `deadlineMs`, if given, auto-expires the
   * id when it elapses without an answer.
   *
   * Throws `DuplicateReverseRequestError` if `id` is already registered and
   * not yet resolved — reusing a live id is a protocol violation, not
   * something to paper over.
   */
  register(id: ReverseRequestId, deadlineMs?: number): void {
    const existing = this.#entries.get(id);
    if (existing && existing.state === "pending") {
      throw new DuplicateReverseRequestError(id);
    }
    const entry: ReverseRequestEntry = { state: "pending" };
    if (deadlineMs !== undefined) {
      entry.deadline = setTimeout(() => this.expire(id), deadlineMs);
      entry.deadline.unref?.();
    }
    this.#entries.set(id, entry);
  }

  /** Explicitly expire a pending id. No-op if already answered/expired/unknown. */
  expire(id: ReverseRequestId): void {
    const entry = this.#entries.get(id);
    if (!entry || entry.state !== "pending") return;
    if (entry.deadline) clearTimeout(entry.deadline);
    entry.state = "expired";
  }

  /**
   * Record an attempt to answer `id`. Returns the outcome so the caller
   * (the ACP connector) can decide what to report — a late or duplicate
   * answer is never silently turned into a successful reply, and never gets
   * attached to a different RPC.
   */
  answer(id: ReverseRequestId): ReverseRequestOutcome {
    const entry = this.#entries.get(id);
    if (!entry) {
      return { status: "late", reason: "unknown" };
    }
    if (entry.state === "expired") {
      return { status: "late", reason: "expired" };
    }
    if (entry.state === "answered") {
      return { status: "late", reason: "already-answered" };
    }
    if (entry.deadline) clearTimeout(entry.deadline);
    entry.state = "answered";
    return { status: "answered" };
  }

  isPending(id: ReverseRequestId): boolean {
    return this.#entries.get(id)?.state === "pending";
  }

  /** Clear all tracked entries and any outstanding deadline timers. */
  clear(): void {
    for (const entry of this.#entries.values()) {
      if (entry.deadline) clearTimeout(entry.deadline);
    }
    this.#entries.clear();
  }
}
