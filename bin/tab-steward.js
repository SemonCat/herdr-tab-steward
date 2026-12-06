#!/usr/bin/env node
// Tab Steward lifecycle service. One observer per host.
//
//   tab-steward run      foreground daemon (for systemd / launchd); SIGTERM stops it
//   tab-steward once     one pass, then exit (for timers / cron)
//   tab-steward status   print the last sanitized status JSON
//
// Options: --idle-hours N (default 168, 1-720), --interval S (default 60),
// --state-dir DIR, --hc PATH. Env: TAB_STEWARD_STATE_DIR, TAB_STEWARD_HC.
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { pass, hasChildren } from "../lib/observer.js";
import { Lease, stateDir, ensureDir, readText, writeAtomic } from "../lib/store.js";
import { idleHoursToMs, maxGapMs } from "../lib/policy.js";

const USAGE = "usage: tab-steward run|once|status [--idle-hours N] [--interval S] [--state-dir DIR] [--hc PATH]";

function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true,
      options: {
        "idle-hours": { type: "string" }, interval: { type: "string" },
        "state-dir": { type: "string" }, hc: { type: "string" }, help: { type: "boolean", short: "h" },
      },
    });
  } catch (e) { console.error(`${e.message}\n${USAGE}`); return Promise.resolve(2); }
  const { values: o, positionals } = parsed;
  const cmd = positionals[0];
  if (o.help || !["run", "once", "status"].includes(cmd) || positionals.length > 1) {
    console.error(USAGE);
    return Promise.resolve(o.help ? 0 : 2);
  }
  const dir = o["state-dir"] ?? stateDir();
  if (cmd === "status") {
    const s = readText(path.join(dir, "status.json"));
    if (s === null) { console.error("no status yet"); return Promise.resolve(1); }
    process.stdout.write(s);
    return Promise.resolve(0);
  }
  const intervalS = Number(o.interval ?? 60);
  if (!Number.isFinite(intervalS) || intervalS < 5 || intervalS > 3600) { console.error("--interval must be 5-3600 seconds"); return Promise.resolve(2); }
  const intervalMs = intervalS * 1000;
  // A per-host salt, kept with the state so screen hashes survive restarts
  // but can't be matched against text outside this machine.
  ensureDir(dir);
  const saltFile = path.join(dir, "salt");
  let salt = readText(saltFile)?.trim();
  if (!salt) { salt = randomBytes(16).toString("hex"); writeAtomic(saltFile, salt); }
  const cfg = {
    dir,
    command: [o.hc ?? process.env.TAB_STEWARD_HC ?? "hc", "connect"],
    thresholdMs: idleHoursToMs(o["idle-hours"] ?? 168),
    intervalMs,
    clock: Date.now,
    log: (l) => console.error(`tab-steward: ${l}`),
    hasChildren: (pid) => hasChildren(pid),
    hashScreen: (text) => createHash("sha256").update(salt).update(text).digest("hex").slice(0, 32),
  };
  const lease = new Lease(dir, { ttlMs: maxGapMs(intervalMs) });
  cfg.stillOwner = () => lease.acquire();

  const once = async () => {
    if (!lease.acquire()) { cfg.log("another observer holds the lease; not observing"); return 3; }
    const st = await pass(cfg);
    const c = st.counts;
    cfg.log(st.ok
      ? `${c.terminals} terminals (${c.live} live, ${c.finished} finished, ${c.remote} remote) · ${c.candidates} candidates · ${c.expiring} expiring · ${st.actions.filter((a) => a.outcome === "removed").length} removed`
      : `pass failed (${st.reason}); clocks restart`);
    return st.ok ? 0 : 1;
  };

  if (cmd === "once") return once().finally(() => lease.release());

  return new Promise((resolve) => {
    let stop = false;
    let timer = null;
    const finish = () => { stop = true; if (timer) clearTimeout(timer); lease.release(); resolve(0); };
    process.on("SIGTERM", finish);
    process.on("SIGINT", finish);
    const loop = async () => {
      if (stop) return;
      try { await once(); } catch (e) { cfg.log(`pass error: ${e.message}`); }
      if (!stop) timer = setTimeout(loop, intervalMs);
    };
    loop();
  });
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
