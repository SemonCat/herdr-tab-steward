// Durable files: crash-safe JSON writes (temp file, fsync, rename, fsync dir),
// safe directories, and a kernel lock so only one observer per host acts.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";

export function stateDir(env = process.env) {
  if (env.TAB_STEWARD_STATE_DIR) return env.TAB_STEWARD_STATE_DIR;
  return path.join(env.HOME || os.homedir(), ".local", "state", "tab-steward");
}

export class UnsafeDir extends Error {}

// Creates `dir` 0700 if missing, then insists it is a real directory (not a
// symlink) owned by this user. Group/other access on an owned directory is
// removed; anything else throws UnsafeDir and nothing is written.
export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new UnsafeDir(`${dir}: not a real directory`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new UnsafeDir(`${dir}: owned by another user`);
  if (st.mode & 0o077) {
    fs.chmodSync(dir, 0o700);
    st = fs.lstatSync(dir);
    if (st.mode & 0o077) throw new UnsafeDir(`${dir}: permissions can't be tightened`);
  }
}

// Read-only form for `check`: true only for a real directory owned by this
// user that nobody else can write.
export function safeDir(dir) {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory() || (st.mode & 0o022)) return false;
    return typeof process.getuid !== "function" || st.uid === process.getuid();
  } catch { return false; }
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

// One observer per host, by a kernel advisory lock (flock) on
// `observer.lock`. Node has no flock, so a tiny Python 3 helper (stdlib
// fcntl, on Linux and macOS) takes it and holds it until its stdin closes:
// when this process releases, exits or crashes, the kernel drops the lock.
// The file is never deleted and its content is never read, so a stale or
// malformed file can't block anyone and there is no unlink race.
const LOCK_PY = `
import fcntl, os, signal, stat, sys
for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(s, signal.SIG_IGN)
try:
    fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid():
        raise OSError("unsafe lock file")
except OSError:
    print("unsafe", flush=True)
    sys.exit(2)
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    print("busy", flush=True)
    sys.exit(3)
print("locked", flush=True)
try:
    while sys.stdin.buffer.read(4096):
        pass
except Exception:
    pass
`;

export class Lock {
  constructor(dir, { python = process.env.TAB_STEWARD_PYTHON || "python3", timeoutMs = 5000 } = {}) {
    this.file = path.join(dir, "observer.lock");
    this.python = python;
    this.timeoutMs = timeoutMs;
    this.child = null;
    this.locked = false;
  }

  // Resolves "locked", "busy", or "error:<why>". Never waits longer than timeoutMs.
  acquire() {
    if (this.child) return Promise.resolve(this.locked ? "locked" : "error:in-progress");
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
      const child = spawn(this.python, ["-I", "-c", LOCK_PY, this.file], { stdio: ["pipe", "pipe", "ignore"] });
      this.child = child;
      const timer = setTimeout(() => { child.kill("SIGKILL"); finish("error:timeout"); }, this.timeoutMs);
      let buf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d) => {
        buf += d;
        if (buf.length > 64) { child.kill("SIGKILL"); return finish("error:protocol"); }
        const line = buf.split("\n")[0];
        if (!buf.includes("\n")) return;
        if (line === "locked") { this.locked = true; finish("locked"); }
        else finish(line === "busy" ? "busy" : `error:${line || "helper"}`);
      });
      child.stdin.on("error", () => {});
      child.on("error", () => finish("error:no-python"));
      child.on("exit", () => {
        this.locked = false; // the kernel released it with the helper
        this.child = null;
        finish("error:helper-exited");
      });
    });
  }

  held() {
    return this.locked && !!this.child && this.child.exitCode === null && this.child.signalCode === null;
  }

  // Closes the helper's stdin; resolves once it has exited (lock released).
  release() {
    const c = this.child;
    if (!c) return Promise.resolve();
    this.locked = false;
    return new Promise((resolve) => {
      c.once("exit", () => resolve());
      try { c.stdin.end(); } catch { c.kill("SIGKILL"); }
    });
  }
}
