// Durable files: crash-safe JSON writes (temp file, fsync, rename, fsync dir)
// and a single-owner lease so only one observer per host acts.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";

export function stateDir(env = process.env) {
  if (env.TAB_STEWARD_STATE_DIR) return env.TAB_STEWARD_STATE_DIR;
  return path.join(env.HOME || os.homedir(), ".local", "state", "tab-steward");
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
  try {
    const d = fs.openSync(path.dirname(file), "r");
    try { fs.fsyncSync(d); } finally { fs.closeSync(d); }
  } catch { /* some platforms can't fsync a directory */ }
}

// Writes `file` only if it does not exist yet, atomically (link from a
// synced temp file). Returns false when it already exists: never overwrites.
export function writeOnce(file, text) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

export function readText(file) {
  try { return fs.readFileSync(file, "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

// The lease is a file {token, pid, host, expiresMs}. It can be taken when
// absent, expired, or held by a dead process on this host. A take is
// confirmed by reading the file back, so of two racing takers only one wins.
export class Lease {
  constructor(dir, { ttlMs, clock = Date.now, host = os.hostname() }) {
    this.file = path.join(dir, "lease.json");
    this.ttlMs = ttlMs;
    this.clock = clock;
    this.host = host;
    this.token = randomBytes(12).toString("hex");
  }

  current() {
    try {
      const v = JSON.parse(readText(this.file) ?? "null");
      return v && typeof v.token === "string" && Number.isFinite(v.expiresMs) ? v : null;
    } catch { return null; }
  }

  // Returns true while we hold it (acquire or renew).
  acquire() {
    const now = this.clock();
    const cur = this.current();
    const ours = cur && cur.token === this.token;
    if (cur && !ours) {
      const stale = now > cur.expiresMs || (cur.host === this.host && Number.isInteger(cur.pid) && !alive(cur.pid));
      if (!stale) return false;
    }
    const me = { token: this.token, pid: process.pid, host: this.host, expiresMs: now + this.ttlMs };
    if (!cur && !ours) {
      try {
        const fd = fs.openSync(this.file, "wx", 0o600);
        try { fs.writeSync(fd, JSON.stringify(me)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        return this.current()?.token === this.token;
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        return false; // someone else just created it; try again next pass
      }
    }
    writeAtomic(this.file, JSON.stringify(me));
    return this.current()?.token === this.token;
  }

  release() {
    if (this.current()?.token === this.token) {
      try { fs.unlinkSync(this.file); } catch { /* ignore */ }
    }
  }
}
