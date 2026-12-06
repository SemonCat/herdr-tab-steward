// The RPC client's bounds, the single-owner lease, and the CLI.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { CoreClient, ALLOWED } from "../lib/rpc.js";
import { Lease } from "../lib/store.js";
import { FAKE_HC, shell, sandbox } from "./fixtures.js";

const BIN = new URL("../bin/tab-steward.js", import.meta.url).pathname;

test("the client can't call terminal.kill, terminal.rm or any other mutation", async () => {
  assert.ok(!ALLOWED.has("terminal.kill") && !ALLOWED.has("terminal.rm"));
  const sb = sandbox({ terminals: [shell("t1", 101)] });
  const c = new CoreClient([process.execPath, FAKE_HC], { env: { ...process.env, ...sb.env } });
  try {
    await c.hello();
    for (const m of ["terminal.kill", "terminal.rm", "terminal.send", "terminal.keys", "doc.set", "terminal.label", "machine.exec"])
      await assert.rejects(c.call(m, { terminal: "t1" }), (e) => e.kind === "forbidden");
    assert.ok(!sb.calls().some((x) => x.method === "terminal.kill" || x.method === "terminal.rm"));
  } finally { c.close(); sb.cleanup(); }
});

test("the client bounds line length and time", async () => {
  const sb = sandbox({ terminals: [shell("t1", 101)], screens: { t1: "x".repeat(5000) } });
  const c = new CoreClient([process.execPath, FAKE_HC], { env: { ...process.env, ...sb.env }, maxLine: 1000 });
  try {
    await c.hello();
    await assert.rejects(c.call("terminal.read", { terminal: "t1" }), (e) => e.kind === "protocol");
  } finally { c.close(); }
  sb.update((w) => { w.mode = "hang"; });
  const h = new CoreClient([process.execPath, FAKE_HC], { env: { ...process.env, ...sb.env }, timeoutMs: 300 });
  try { await assert.rejects(h.hello(), (e) => e.kind === "timeout"); } finally { h.close(); sb.cleanup(); }
});

test("lease: one owner; expired or dead-owner leases can be taken over", () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "tab-steward-lease-"));
  try {
    let now = 1000;
    const a = new Lease(dir, { ttlMs: 100, clock: () => now });
    const b = new Lease(dir, { ttlMs: 100, clock: () => now });
    assert.equal(a.acquire(), true);
    assert.equal(b.acquire(), false);
    now += 50;
    assert.equal(a.acquire(), true, "renew");
    now += 120;
    assert.equal(b.acquire(), true, "expired: taken over");
    assert.equal(a.acquire(), false, "the old owner lost it");
    b.release();
    assert.equal(fs.existsSync(path.join(dir, "lease.json")), false);
    // A live-looking lease whose pid is gone on this host.
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]).stdout.toString();
    fs.writeFileSync(path.join(dir, "lease.json"), JSON.stringify({ token: "x", pid: Number(dead), host: "h", expiresMs: now + 1e9 }));
    const c = new Lease(dir, { ttlMs: 100, clock: () => now, host: "h" });
    assert.equal(c.acquire(), true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("CLI once: one pass, status written, second observer refused while the lease is held", () => {
  const sb = sandbox({ terminals: [shell("t1", 101)], docs: {} });
  try {
    const env = { ...process.env, ...sb.env };
    const args = [BIN, "once", "--state-dir", sb.stateDir, "--hc", FAKE_HC];
    const r = spawnSync(process.execPath, args, { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const st = JSON.parse(fs.readFileSync(path.join(sb.stateDir, "status.json"), "utf8"));
    assert.equal(st.ok, true);
    assert.equal(st.threshold_ms, 168 * 3600_000);
    assert.equal(st.capabilities.live_close, false);
    assert.equal(st.capabilities.finished_removal, false);
    const s = spawnSync(process.execPath, [BIN, "status", "--state-dir", sb.stateDir], { encoding: "utf8" });
    assert.equal(JSON.parse(s.stdout).ok, true);
    fs.writeFileSync(path.join(sb.stateDir, "lease.json"), JSON.stringify({ token: "other", pid: process.pid, host: "elsewhere", expiresMs: Date.now() + 60_000 }));
    const blocked = spawnSync(process.execPath, args, { env, encoding: "utf8" });
    assert.equal(blocked.status, 3);
    assert.equal(spawnSync(process.execPath, [BIN, "bogus"]).status, 2);
  } finally { sb.cleanup(); }
});

test("CLI run: a foreground daemon that observes and stops cleanly on SIGTERM", async () => {
  const sb = sandbox({ terminals: [shell("t1", 101)], docs: {} });
  try {
    const p = spawn(process.execPath, [BIN, "run", "--state-dir", sb.stateDir, "--hc", FAKE_HC, "--interval", "5"], { env: { ...process.env, ...sb.env }, stdio: "ignore" });
    const status = path.join(sb.stateDir, "status.json");
    for (let i = 0; i < 100 && !fs.existsSync(status); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(fs.existsSync(status));
    assert.ok(fs.existsSync(path.join(sb.stateDir, "lease.json")));
    const code = await new Promise((r) => { p.on("exit", (c) => r(c)); p.kill("SIGTERM"); });
    assert.equal(code, 0);
    assert.equal(fs.existsSync(path.join(sb.stateDir, "lease.json")), false, "lease released");
  } finally { sb.cleanup(); }
});

test("CLI run: SIGTERM during a pass waits for it to finish before releasing the lease", async () => {
  const sb = sandbox({ terminals: [shell("t1", 101)], docs: {}, delayMs: 150 });
  try {
    const p = spawn(process.execPath, [BIN, "run", "--state-dir", sb.stateDir, "--hc", FAKE_HC], { env: { ...process.env, ...sb.env }, stdio: "ignore" });
    const lease = path.join(sb.stateDir, "lease.json");
    for (let i = 0; i < 100 && !fs.existsSync(lease); i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 100)); // mid-pass: hello is still being answered
    assert.ok(!fs.existsSync(path.join(sb.stateDir, "status.json")));
    const code = await new Promise((r) => { p.on("exit", (c) => r(c)); p.kill("SIGTERM"); });
    assert.equal(code, 0);
    assert.ok(fs.existsSync(path.join(sb.stateDir, "status.json")), "the pass in flight completed");
    assert.equal(fs.existsSync(lease), false);
  } finally { sb.cleanup(); }
});
