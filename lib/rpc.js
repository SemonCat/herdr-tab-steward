// A bounded JSON-RPC client for herdr-core over `hc connect` (one JSON
// message per line on stdin/stdout). It speaks only the methods in ALLOWED:
// reads, plus `terminal.rm`, which Core refuses for a live terminal. There is
// deliberately no way to call `terminal.kill` or any other mutation through it.
import { spawn } from "node:child_process";

export const GENERATION = 1;
export const ALLOWED = new Set(["hello", "terminal.list", "terminal.get", "terminal.read", "doc.get", "terminal.rm"]);
export const REQUIRED = ["terminal.list", "terminal.get", "terminal.read", "doc.get", "terminal.rm"];
const MAX_LINE = 16 * 1024 * 1024;

export class RpcError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}

export class CoreClient {
  // command: [program, ...args], e.g. ["hc", "connect"].
  constructor(command, { timeoutMs = 15000, maxLine = MAX_LINE, env = process.env } = {}) {
    this.timeoutMs = timeoutMs;
    this.maxLine = maxLine;
    this.pending = new Map();
    this.next = 0;
    this.dead = null;
    this.buf = "";
    this.child = spawn(command[0], command.slice(1), { stdio: ["pipe", "pipe", "ignore"], env });
    this.child.on("error", (e) => this.fail(new RpcError(`spawn: ${e.code ?? e.message}`, "unavailable")));
    this.child.on("exit", () => this.fail(new RpcError("connection closed", "unavailable")));
    this.child.stdin.on("error", () => this.fail(new RpcError("write failed", "unavailable")));
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (d) => this.data(d));
  }

  data(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      this.message(line);
    }
    if (this.buf.length > this.maxLine) this.fail(new RpcError("line too long", "protocol"));
  }

  message(line) {
    if (this.dead) return;
    if (line.length > this.maxLine) return this.fail(new RpcError("line too long", "protocol"));
    if (!line.trim()) return;
    let m;
    try { m = JSON.parse(line); } catch { return this.fail(new RpcError("malformed message", "protocol")); }
    if (!m || typeof m !== "object" || m.id == null) return; // notifications are not used
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.error) p.reject(new RpcError(String(m.error.message ?? "error"), m.error.data?.kind ?? "error"));
    else if (!("result" in m)) p.reject(new RpcError("response without result", "protocol"));
    else p.resolve(m.result);
  }

  fail(err) {
    if (this.dead) return;
    this.dead = err;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
    try { this.child.kill(); } catch { /* already gone */ }
  }

  call(method, params = {}) {
    if (!ALLOWED.has(method)) return Promise.reject(new RpcError(`method not allowed: ${method}`, "forbidden"));
    if (this.dead) return Promise.reject(this.dead);
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError(`${method} timed out`, "timeout"));
        this.fail(new RpcError("timed out", "timeout")); // a late answer must not be matched to anything
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  // Handshake. Returns {coreId, generation, version}; throws on anything unexpected.
  async hello() {
    const r = await this.call("hello", { generation: GENERATION });
    if (!r || r.generation !== GENERATION || typeof r.core?.id !== "string" || !r.core.id || !Array.isArray(r.methods))
      throw new RpcError("unexpected hello", "protocol");
    const missing = REQUIRED.filter((m) => !r.methods.includes(m));
    if (missing.length) throw new RpcError(`core lacks ${missing.join(",")}`, "unsupported");
    return { coreId: r.core.id, generation: r.generation, version: typeof r.version === "string" ? r.version : "" };
  }

  close() {
    if (this.dead) return;
    this.dead = new RpcError("closed", "closed");
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(this.dead); }
    this.pending.clear();
    try { this.child.stdin.end(); } catch { /* ignore */ }
    const c = this.child;
    setTimeout(() => { try { c.kill(); } catch { /* ignore */ } }, 500).unref();
  }
}
