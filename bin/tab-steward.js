#!/usr/bin/env node
// Tab Steward lifecycle service. One observer per host.
//
//   tab-steward run      foreground daemon (for systemd / launchd); SIGTERM stops it
//   tab-steward once     one pass, then exit (for timers / cron)
//   tab-steward status   print the last sanitized status JSON
//   tab-steward check --terminal T --created MS --token X
//                        read-only same-host recheck of one candidate (for the App panel)
//
// Options: --idle-hours N (default 168, 1-720), --interval S (default 60),
// --state-dir DIR, --hc PATH, --python PATH (the lock helper; default python3).
// Env: TAB_STEWARD_STATE_DIR, TAB_STEWARD_HC, TAB_STEWARD_PYTHON.
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { pass, hasChildren } from "../lib/observer.js";
import { check } from "../lib/check.js";
import { Lock, stateDir, ensureDir, safeDir, readText, writeAtomic } from "../lib/store.js";
import { idleHoursToMs } from "../lib/policy.js";

const USAGE = "usage: tab-steward run|once|status|check [--idle-hours N] [--interval S] [--state-dir DIR] [--hc PATH] [--python PATH] [--terminal T --created MS --token X]";

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true,
      options: {
        "idle-hours": { type: "string" }, interval: { type: "string" },
        "state-dir": { type: "string" }, hc: { type: "string" }, python: { type: "string" }, help: { type: "boolean", short: "h" },
        terminal: { type: "string" }, created: { type: "string" }, token: { type: "string" },
      },
    });
  } catch (e) { console.error(`${e.message}\n${USAGE}`); return 2; }
  const { values: o, positionals } = parsed;
  const cmd = positionals[0];
  if (o.help || !["run", "once", "status", "check"].includes(cmd) || positionals.length > 1) {
    console.error(USAGE);
    return o.help ? 0 : 2;
  }
  const dir = o["state-dir"] ?? stateDir();
  if (cmd === "status") {
    const s = readText(path.join(dir, "status.json"));
    if (s === null) { console.error("no status yet"); return 1; }
    process.stdout.write(s);
    return 0;
  }
  const intervalS = Number(o.interval ?? 60);
  if (!Number.isFinite(intervalS) || intervalS < 5 || intervalS > 3600) { console.error("--interval must be 5-3600 seconds"); return 2; }
  const intervalMs = intervalS * 1000;
  const cfg = {
    dir,
    command: [o.hc ?? process.env.TAB_STEWARD_HC ?? "hc", "connect"],
    thresholdMs: idleHoursToMs(o["idle-hours"] ?? 168),
    intervalMs,
    clock: Date.now,
    log: (l) => console.error(`tab-steward: ${l}`),
    hasChildren: (pid) => hasChildren(pid),
  };

  if (cmd === "check") {
    const created = Number(o.created);
    if (!o.terminal || o.terminal.includes("/") || !Number.isInteger(created) || !o.token) { console.error(USAGE); return 2; }
    let r;
    const salt = safeDir(dir) ? readText(path.join(dir, "salt"))?.trim() : undefined;
    if (salt === undefined && !safeDir(dir)) r = { ok: false, reasons: ["state-dir-unsafe"], terminal: o.terminal, created_ms: created };
    else if (!salt) r = { ok: false, reasons: ["no-observer"], terminal: o.terminal, created_ms: created };
    else {
      cfg.hashScreen = (text) => createHash("sha256").update(salt).update(text).digest("hex").slice(0, 32);
      r = await check(cfg, { terminal: o.terminal, created, token: o.token });
    }
    process.stdout.write(JSON.stringify(r) + "\n");
    return r.ok ? 0 : 1;
  }

  try { ensureDir(dir); } catch (e) { cfg.log(`state directory refused: ${e.message}; nothing done`); return 1; }
  // Held for this process's lifetime; the kernel drops it if we die.
  const lease = new Lock(dir, { python: o.python });
  const got = await lease.acquire();
  if (got === "busy") { cfg.log("another observer holds the lock; not observing"); return 3; }
  if (got !== "locked") { cfg.log(`lock unavailable (${got}); not observing`); return 1; }
  // A per-host salt, kept with the state so screen hashes survive restarts
  // but can't be matched against text outside this machine.
  const saltFile = path.join(dir, "salt");
  let salt = readText(saltFile)?.trim();
  if (!salt) { salt = randomBytes(16).toString("hex"); writeAtomic(saltFile, salt); }
  cfg.hashScreen = (text) => createHash("sha256").update(salt).update(text).digest("hex").slice(0, 32);
  cfg.stillOwner = () => lease.held();

  const once = async () => {
    if (!lease.held()) { cfg.log("lock lost; not observing"); return 3; }
    const st = await pass(cfg);
    if (st.reason === "lease-lost") { cfg.log("lock lost during the pass; nothing more written"); return 3; }
    if (st.reason === "state-dir-unsafe") { cfg.log("state directory became unsafe; nothing written"); return 1; }
    const c = st.counts;
    const archived = st.actions.filter((a) => a.outcome.startsWith("archived")).length;
    cfg.log(st.ok
      ? `${c.terminals} terminals (${c.live} live, ${c.pending} pending, ${c.finished} finished, ${c.remote} remote) · ${c.candidates} candidates · ${archived} archived`
      : `pass failed (${st.reason}); clocks restart`);
    return st.ok ? 0 : 1;
  };

  if (cmd === "once") {
    try { return await once(); } finally { await lease.release(); }
  }

  // run: a stop request waits for the pass in flight before the lease is released.
  return new Promise((resolve) => {
    let stop = false;
    let timer = null;
    let inflight = null;
    const finish = async () => {
      if (stop) return;
      stop = true;
      if (timer) clearTimeout(timer);
      try { await inflight; } catch { /* already logged */ }
      await lease.release();
      resolve(0);
    };
    process.on("SIGTERM", finish);
    process.on("SIGINT", finish);
    const loop = async () => {
      if (stop) return;
      inflight = once().catch((e) => { cfg.log(`pass error: ${e.message}`); });
      const code = await inflight;
      inflight = null;
      if (code === 3) { cfg.log("lock lost; stopping"); return finish(); }
      if (!stop) timer = setTimeout(loop, intervalMs);
    };
    loop();
  });
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
