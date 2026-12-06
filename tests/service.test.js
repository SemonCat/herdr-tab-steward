// The RPC client's bounds and the CLI.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { CoreClient, ALLOWED } from "../lib/rpc.js";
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

test("CLI once: one pass, status written, status readable, bad usage refused", () => {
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
    const code = await new Promise((r) => { p.on("exit", (c) => r(c)); p.kill("SIGTERM"); });
    assert.equal(code, 0);
  } finally { sb.cleanup(); }
});

test("CLI run: SIGTERM during a pass waits for it to finish", async () => {
  const sb = sandbox({ terminals: [shell("t1", 101)], docs: {}, delayMs: 150 });
  try {
    const p = spawn(process.execPath, [BIN, "run", "--state-dir", sb.stateDir, "--hc", FAKE_HC], { env: { ...process.env, ...sb.env }, stdio: "ignore" });
    // Mid-pass: the fake Core has received hello but the pass hasn't written status yet.
    for (let i = 0; i < 200 && !sb.calls().some((c) => c.method === "hello"); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(sb.calls().some((c) => c.method === "hello"));
    assert.ok(!fs.existsSync(path.join(sb.stateDir, "status.json")));
    const code = await new Promise((r) => { p.on("exit", (c) => r(c)); p.kill("SIGTERM"); });
    assert.equal(code, 0);
    assert.ok(fs.existsSync(path.join(sb.stateDir, "status.json")), "the pass in flight completed");
  } finally { sb.cleanup(); }
});
