// One observer pass: read Core, step the policy, persist state and a
// sanitized status, then expire at most a few finished terminals after
// archiving them. Never kills, never writes Core documents, never changes
// App topology.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { CoreClient } from "./rpc.js";
import { step, parseState, topology, normTerminal, SCHEMA } from "./policy.js";
import { writeAtomic, readText, ensureDir } from "./store.js";

export const MAX_SCREENS = 128;
export const MAX_RM_PER_PASS = 3;
const ARCHIVE_LINES = 2000;

// Does this local pid have child processes? true / false / null (unknown).
export async function hasChildren(pid, platform = process.platform) {
  if (platform === "linux") {
    try {
      return fs.readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim() !== "";
    } catch { /* no such file: fall back to pgrep */ }
  }
  return pgrep(pid);
}

function pgrep(pid) {
  return new Promise((resolve) => {
    execFile("pgrep", ["-P", String(pid)], { timeout: 5000 }, (err) => {
      if (!err) resolve(true);
      else resolve(err.code === 1 ? false : null);
    });
  });
}

function loadState(file, log) {
  const text = readText(file);
  if (text === null) return null;
  const s = parseState(text);
  if (!s) {
    // Keep the unreadable file for inspection and start every clock over.
    const bad = `${file}.bad-${Date.now()}`;
    try { fs.renameSync(file, bad); } catch { /* ignore */ }
    log(`state unreadable; moved aside to ${path.basename(bad)}; clocks restart`);
  }
  return s;
}

async function observe(client, cfg) {
  let hello;
  try { hello = await client.hello(); } catch (e) { return { ok: false, reason: `hello:${e.kind ?? "error"}` }; }
  let list;
  try { list = await client.call("terminal.list", { all: true }); } catch (e) { return { ok: false, reason: `list:${e.kind ?? "error"}` }; }
  if (!list || !Array.isArray(list.terminals)) return { ok: false, reason: "list:unknown-schema" };
  let doc = null;
  try { doc = await client.call("doc.get", { name: "herdr-app" }); } catch { doc = null; }
  const topo = topology(doc);

  const screens = new Map();
  const kids = new Map();
  const live = list.terminals.filter((t) => t && t.state === "live" && typeof t.address === "string" && !t.address.includes("/"));
  for (const t of live.slice(0, MAX_SCREENS)) {
    try {
      const r = await client.call("terminal.read", { terminal: t.address, lines: 0 });
      // Hashed together with the other facts in policy.step; the text is dropped here.
      screens.set(t.address, typeof r?.text === "string" ? cfg.hashScreen(r.text) : null);
    } catch { screens.set(t.address, null); }
    kids.set(t.address, Number.isInteger(t.pid) ? await cfg.hasChildren(t.pid) : null);
  }
  return { ok: true, coreId: hello.coreId, generation: hello.generation, version: hello.version, terminals: list.terminals, topo, screens, kids };
}

// Re-prove one expiry candidate fresh, archive it, then `terminal.rm` it.
async function expire(client, cand, cfg, archiveDir) {
  const t = await client.call("terminal.get", { terminal: cand.terminal });
  const n = normTerminal(t);
  if (!n || n.state !== "finished" || n.createdMs !== cand.created_ms || n.finishedMs !== cand.finished_ms) return "changed";
  if (n.pinned || n.keep || n.appLabeled) return "protected";
  const list = await client.call("terminal.list", { all: true });
  if (!Array.isArray(list?.terminals)) return "unverified";
  for (const r of list.terminals) {
    const x = normTerminal(r);
    if (!x) return "unverified";
    if (x.parent === n.address) return "parent";
  }
  const topo = topology(await client.call("doc.get", { name: "herdr-app" }));
  if (!topo.ok) return "app-unknown";
  if (topo.refs.has(n.address)) return "app-tab";
  const read = await client.call("terminal.read", { terminal: n.address, lines: ARCHIVE_LINES });
  if (typeof read?.text !== "string") return "unreadable";
  // Local recovery record (0600, never published): the full Core facts and history.
  const file = path.join(archiveDir, `${n.address}-${n.createdMs}.json`);
  writeAtomic(file, JSON.stringify({ archivedMs: cfg.clock(), terminal: t, history: read }) + "\n");
  if (!cfg.stillOwner()) return "lease-lost";
  const r = await client.call("terminal.rm", { terminal: n.address });
  return r && r.removed ? "removed" : "unconfirmed";
}

// cfg: {dir, command, thresholdMs, intervalMs, clock, log, stillOwner, hasChildren, hashScreen}
export async function pass(cfg) {
  const dir = cfg.dir;
  ensureDir(dir);
  const stateFile = path.join(dir, "state.json");
  const prev = loadState(stateFile, cfg.log);
  const client = new CoreClient(cfg.command, { timeoutMs: cfg.rpcTimeoutMs ?? 15000, env: cfg.env ?? process.env });
  let report;
  let state;
  const actions = [];
  try {
    const obs = await observe(client, cfg);
    const now = cfg.clock();
    ({ state, report } = step(prev, obs, now, cfg));
    if (state) writeAtomic(stateFile, JSON.stringify(state) + "\n");

    if (report.ok && report.expiring.length) {
      const archiveDir = path.join(dir, "archive", state.coreId.replace(/[^A-Za-z0-9_-]/g, "_"));
      ensureDir(archiveDir);
      for (const c of report.expiring.slice(0, MAX_RM_PER_PASS)) {
        let outcome;
        try { outcome = await expire(client, c, cfg, archiveDir); } catch (e) { outcome = `error:${e.kind ?? "io"}`; }
        actions.push({ kind: "expire", terminal: c.terminal, outcome });
        if (outcome === "removed") {
          state.removed++;
          delete state.terms[c.terminal];
        }
        if (outcome === "lease-lost") break;
      }
      if (actions.length) writeAtomic(stateFile, JSON.stringify(state) + "\n");
    }
  } finally {
    client.close();
  }

  const status = {
    schema: SCHEMA, kind: "tab-steward-status", observed_ms: report.observedMs, interval_ms: cfg.intervalMs,
    threshold_ms: cfg.thresholdMs, ok: report.ok, reason: report.ok ? null : report.reason, resets: report.resets,
    core: state ? state.coreId : null, app: report.app ?? "unknown", counts: report.counts ?? null,
    removed_total: state ? state.removed : 0, actions,
    capabilities: { live_close: false, input_state: "unknown", settle: "app-panel", finished_expiry: "archive-then-rm" },
    candidates: report.ok ? report.candidates : [],
  };
  writeAtomic(path.join(dir, "status.json"), JSON.stringify(status) + "\n");
  return status;
}
