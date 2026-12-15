import { randomUUID } from "node:crypto";
import { createServer, request, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { AcpMcpServer } from "./dialect/mcp";

const GROK_PROBE_VERSION = "2026-07-28";
const PASEO_PROTOCOL_VERSION = "2025-11-25";
const MAX_BODY_BYTES = 16 * 1024 * 1024;

/** Session-owned bridge for Grok 1.0.44's rmcp discovery probe. */
export class PaseoMcpCompat {
  readonly #sockets = new Set<Socket>();
  readonly #path = `/mcp/${randomUUID()}`;
  readonly #server = createServer((req, res) => {
    void this.#handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else { res.writeHead(502); res.end("MCP upstream unavailable"); }
    });
  });
  #target: URL | undefined;
  #closed = false;
  #listen: Promise<void> | undefined;

  constructor() {
    this.#server.on("connection", (socket) => {
      this.#sockets.add(socket);
      socket.once("close", () => this.#sockets.delete(socket));
    });
  }

  async prepare(servers: AcpMcpServer[]): Promise<AcpMcpServer[]> {
    const index = servers.findIndex((server) => {
      if (!("type" in server) || server.type !== "http" || server.name !== "paseo") return false;
      const url = new URL(server.url);
      return url.protocol === "http:" && url.pathname === "/mcp/agents"
        && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    });
    if (index < 0) return servers;
    if (this.#closed) throw new Error("MCP compatibility bridge is closed");
    const server = servers[index];
    if (!("url" in server)) return servers;
    if (this.#target && this.#target.href !== new URL(server.url).href) {
      throw new Error("Cannot retarget a live MCP compatibility bridge");
    }
    this.#target = new URL(server.url);
    this.#listen ??= new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(0, "127.0.0.1", () => {
        this.#server.off("error", reject);
        resolve();
      });
    });
    await this.#listen;
    if (this.#closed) {
      this.close();
      throw new Error("MCP compatibility bridge is closed");
    }
    this.#server.unref();
    const address = this.#server.address();
    if (!address || typeof address === "string") throw new Error("MCP bridge has no TCP address");
    return servers.map((entry, i) => i === index
      ? { ...server, url: `http://127.0.0.1:${address.port}${this.#path}` }
      : entry);
  }

  close(): void {
    this.#closed = true;
    this.#server.close();
    for (const socket of this.#sockets) socket.destroy();
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.url !== this.#path || req.headers.origin || !this.#target) {
      res.writeHead(404); res.end(); return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { res.writeHead(413); res.end(); return; }
      chunks.push(Buffer.from(chunk));
    }
    const body = Buffer.concat(chunks);
    // Do not pretend to implement the new discovery protocol. rmcp falls
    // back to initialize on -32601, which negotiates the actual MCP version.
    if (req.method === "POST") {
      let frame;
      try { frame = JSON.parse(body.toString("utf8")); } catch { /* Upstream validates JSON. */ }
      if (frame?.method === "server/discover") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: frame.id ?? null,
          error: { code: -32601, message: "Method not found" } }));
        return;
      }
    }
    const headers: OutgoingHttpHeaders = { ...req.headers, host: this.#target.host };
    if (headers["mcp-protocol-version"] === GROK_PROBE_VERSION) {
      headers["mcp-protocol-version"] = PASEO_PROTOCOL_VERSION;
    }
    // Let Node frame the buffered request. Preserve auth, session IDs and
    // Last-Event-ID; stream upstream responses without buffering SSE.
    delete headers["transfer-encoding"];
    for (const name of String(req.headers.connection ?? "").split(",")) {
      const key = name.trim().toLowerCase();
      if (key && !["authorization", "mcp-session-id", "mcp-protocol-version", "last-event-id"].includes(key)) delete headers[key];
    }
    delete headers.connection;
    delete headers["keep-alive"];
    delete headers["proxy-authorization"];
    delete headers.upgrade;
    headers["content-length"] = String(body.length);
    await new Promise<void>((resolve) => {
      const upstream = request(this.#target!, { method: req.method, headers }, (response) => {
        clearTimeout(deadline);
        res.writeHead(response.statusCode ?? 502, response.headers);
        response.on("error", () => res.destroy());
        response.pipe(res);
      });
      // Only bound the wait for response headers: a healthy SSE stream can
      // remain idle for longer than a normal HTTP request.
      const deadline = setTimeout(() => upstream.destroy(new Error("MCP upstream response timed out")), 30_000);
      deadline.unref();
      res.once("close", () => { clearTimeout(deadline); upstream.destroy(); resolve(); });
      upstream.once("error", () => {
        clearTimeout(deadline);
        if (res.headersSent) res.destroy();
        else { res.writeHead(502); res.end("MCP upstream unavailable"); }
        resolve();
      });
      upstream.end(body);
    });
  }
}
