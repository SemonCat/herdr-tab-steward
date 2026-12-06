// One observer pass: read Core, step the policy, persist state and a
// sanitized status, then archive at most a few finished terminals locally.
// It never kills or removes a terminal, never writes Core documents and
// never changes App topology. Every write is preceded by an observer-lock check, so a
// pass that lost the lock writes nothing more.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { CoreClient } from "./rpc.js";
import { step, parseState, topology, normTerminal, incarnation, nextProof, STATUS_SCHEMA } from "./policy.js";
import { writeAtomic, writeOnce, readText, ensureDir, UnsafeDir } from "./store.js";

export const MAX_SCREENS = 128;
export const MAX_ARCHIVES_PER_PASS = 3;
export const ARCHIVE_LINES = 5000;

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

export function loadState(file, log, { moveAside = true } = {}) {
  const text = readText(file);
  if (text === null) return null;
  const s = parseState(text);
  if (!s && moveAside) {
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
  // A never-written document (version 0) is a host without an App: valid.
  const topo = topology(doc);
  const appIssue = topo.ok ? null : doc === null ? "unreadable" : "schema";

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
  return { ok: true, coreId: hello.coreId, generation: hello.generation, version: hello.version, terminals: list.terminals, topo, appIssue, screens, kids };
}

// Re-prove one finished incarnation fresh, then capture it into a private,
// write-once archive file. The Core record is left in place.
function existing(file) {
  const text = readText(file);
  if (text === null) return null;
  let complete = false;
  try { complete = JSON.parse(text)?.capture?.complete === true; } catch { /* unreadable: not complete */ }
  return complete ? "exists-complete" : "exists-incomplete";
}

async function archive(client, cand, cfg, archiveDir) {
  const file = path.join(archiveDir, `${incarnation(cand.terminal, cand.created_ms)}.json`);
  const before = existing(file);
  if (before) return before; // captured once per incarnation; never again
  const t = await client.call("terminal.get", { terminal: cand.terminal });
  const n = normTerminal(t);
  if (!n || n.state !== "finished" || n.createdMs !== cand.created_ms || n.finishedMs !== cand.finished_ms) return "changed";
  if (n.pinned || n.optedOut || n.keep || n.autoRm || n.appLabeled) return "protected";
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
  const complete = read.complete === true && n.screen === "exact";
  const record = {
    archived_ms: cfg.clock(), incarnation: incarnation(n.address, n.createdMs), terminal: t, history: read,
    capture: {
      complete, requested_lines: ARCHIVE_LINES, how: read.how ?? null, screen: n.screen,
      // What this is not: a full recovery copy.
      scope: "terminal.read output only: at most the requested lines of history plus the screen; files put beside the terminal are not captured",
    },
  };
  if (!cfg.stillOwner()) return "lease-lost";
  if (!writeOnce(file, JSON.stringify(record) + "\n")) return existing(file) ?? "exists-incomplete"; // the first capture stays
  return complete ? "archived" : "archived-incomplete";
}

// cfg: {dir, command, thresholdMs, intervalMs, clock, log, stillOwner, hasChildren, hashScreen}
// Returns the status written, or {ok: false, reason: "lease-lost", written: false}.
export async function pass(cfg) {
  const dir = cfg.dir;
  try { ensureDir(dir); } catch (e) {
    if (e instanceof UnsafeDir) return { ok: false, reason: "state-dir-unsafe", written: false, actions: [] };
    throw e;
  }
  const stateFile = path.join(dir, "state.json");
  const prev = loadState(stateFile, cfg.log);
  const client = new CoreClient(cfg.command, { timeoutMs: cfg.rpcTimeoutMs ?? 15000, env: cfg.env ?? process.env });
  const lost = { ok: false, reason: "lease-lost", written: false, actions: [] };
  let report;
  let state;
  let appIssue = null;
  const actions = [];
  try {
    const obs = await observe(client, cfg);
    appIssue = obs.appIssue ?? null;
    const now = cfg.clock();
    ({ state, report } = step(prev, obs, now, cfg));
    if (!cfg.stillOwner()) return lost;
    if (state) writeAtomic(stateFile, JSON.stringify(state) + "\n");

    if (report.ok && report.archivable.length) {
      const archiveDir = path.join(dir, "archive", state.coreId.replace(/[^A-Za-z0-9_-]/g, "_"));
      try { ensureDir(path.join(dir, "archive")); ensureDir(archiveDir); } catch (e) {
        if (e instanceof UnsafeDir) return { ok: false, reason: "state-dir-unsafe", written: false, actions: [] };
        throw e;
      }
      for (const c of report.archivable.slice(0, MAX_ARCHIVES_PER_PASS)) {
        let outcome;
        try { outcome = await archive(client, c, cfg, archiveDir); } catch (e) { outcome = `error:${e.kind ?? e.code ?? "io"}`; }
        actions.push({ kind: "archive", terminal: c.terminal, outcome });
        if (outcome === "lease-lost") return lost;
        const key = incarnation(c.terminal, c.created_ms);
        if (outcome === "archived" || outcome === "exists-complete") state.archived[key] = "complete";
        else if (outcome === "archived-incomplete" || outcome === "exists-incomplete") state.archived[key] = "incomplete";
      }
      if (actions.length) {
        if (!cfg.stillOwner()) return lost;
        writeAtomic(stateFile, JSON.stringify(state) + "\n");
      }
    }
  } finally {
    client.close();
  }

  const archived = Object.values(state?.archived ?? {});
  // The prior proof, read while this pass still holds the lock.
  let prior = null;
  try { prior = JSON.parse(readText(path.join(dir, "status.json")) ?? "null")?.proof ?? null; } catch { prior = null; }
  const status = {
    schema: STATUS_SCHEMA, kind: "tab-steward-status", observed_ms: report.observedMs, interval_ms: cfg.intervalMs,
    threshold_ms: cfg.thresholdMs, ok: report.ok, reason: report.ok ? null : report.reason, resets: report.resets,
    core: state ? state.coreId : null, app: report.app ?? "unknown", app_issue: report.ok ? appIssue : null, counts: report.counts ?? null,
    archive: { total: archived.length, incomplete: archived.filter((v) => v === "incomplete").length }, actions,
    capabilities: { live_close: false, finished_removal: false, input_state: "unknown", settle: "app-panel-with-host-check", finished: "archive-only" },
    proof: nextProof(prior, report.ok, report.observedMs, cfg.intervalMs),
    accruing: report.ok ? report.accruing : null,
    candidates: report.ok ? report.candidates : [],
  };
  if (!cfg.stillOwner()) return lost;
  writeAtomic(path.join(dir, "status.json"), JSON.stringify(status) + "\n");
  return status;
}
