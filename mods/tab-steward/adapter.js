// Tab Steward adapter: reads Herdr and herdr-core through an injected `api`
// object (the real `herdr` module in main.js, fakes in tests) and turns them
// into the normalized snapshot policy.js works on. The only calls that change
// anything are in act(), and only when the person clicks.
import {
  SHELLS, MAX_GAP_MS, opaque, freshState, parseState, serializeState,
  leaseHeldByOther, observe, closeBlockers, recheck, promptLooksClean,
} from "./policy.js";

export const STATE_FILE = "mods/tab-steward/.state.json";
const SCREEN_CAP = 24;

const str = (v) => (typeof v === "string" && v !== "" ? v : null);
const num = (v) => (Number.isFinite(v) ? v : null);
const word = (s) => (typeof s === "string" ? s : s && typeof s === "object" && typeof s.state === "string" ? s.state : null);
const hasPin = (labels) => !!labels && typeof labels === "object" && Object.prototype.hasOwnProperty.call(labels, "herdr.pinned");

function machinePrefix(address) {
  const i = typeof address === "string" ? address.lastIndexOf("/") : -1;
  return i > 0 ? address.slice(0, i) : null;
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

async function safe(fn, fallback) {
  try { const v = await fn(); return v === undefined ? fallback : v; } catch { return fallback; }
}

// Local core rows from `hc ls --json`. null means "could not observe".
async function coreRows(api) {
  const r = await safe(() => api.hc(["ls", "--json"]), null);
  if (!r || r.code !== 0) return null;
  const v = parseJson(r.stdout);
  const list = Array.isArray(v) ? v : Array.isArray(v?.terminals) ? v.terminals : null;
  if (!list) return null;
  const out = new Map();
  for (const t of list) if (str(t?.address)) out.set(t.address, t);
  return out;
}

export async function collect(api, { screensFor = null } = {}) {
  const errors = [];
  const spacesRaw = await safe(() => api.spaces(), null);
  if (!Array.isArray(spacesRaw)) return { fatal: "spaces-unavailable" };
  const panesRaw = await safe(() => api.panes(), null);
  const agentsRaw = await safe(() => api.agents(), null);
  const termsRaw = await safe(() => api.terminals(), null);
  const machinesRaw = await safe(() => api.machines(), null);
  const focused = await safe(() => api.focused(), null);
  if (!Array.isArray(panesRaw)) return { fatal: "panes-unavailable" };
  if (!Array.isArray(agentsRaw)) return { fatal: "agents-unavailable" };
  if (!Array.isArray(termsRaw)) return { fatal: "terminals-unavailable" };
  const core = await coreRows(api);
  if (!core) errors.push("core-unavailable");

  const ready = new Map();
  if (Array.isArray(machinesRaw)) for (const m of machinesRaw) ready.set(m?.name ?? null, m?.layout === "ready");

  const panesByTab = new Map();
  for (const p of panesRaw) {
    if (!str(p?.tab)) continue;
    if (!panesByTab.has(p.tab)) panesByTab.set(p.tab, []);
    panesByTab.get(p.tab).push({ pane: String(p.pane), terminal: str(p.terminal), status: word(p.status) });
  }

  const spaces = [];
  for (const s of spacesRaw) {
    if (!str(s?.id) || !Array.isArray(s.tabs)) { errors.push("space-malformed"); continue; }
    const machine = str(s.machine);
    const tabs = [];
    let complete = ready.get(machine) === true;
    for (const t of s.tabs) {
      if (!str(t?.id) || !Number.isInteger(t.panes)) { complete = false; continue; }
      tabs.push({
        id: t.id, name: typeof t.name === "string" ? t.name : "", active: !!t.active, settled: !!t.settled,
        status: word(t.status), changedAt: num(t.changed_at), paneCount: t.panes,
        panes: (panesByTab.get(t.id) ?? []).slice().sort((a, b) => (a.pane < b.pane ? -1 : 1)),
      });
    }
    if (tabs.length !== s.tabs.length) complete = false;
    spaces.push({ id: s.id, name: typeof s.name === "string" ? s.name : "", machine, active: !!s.active, complete, tabs });
  }

  const terminals = new Map();
  for (const t of termsRaw) {
    const address = str(t?.address);
    if (!address) continue;
    const prefix = machinePrefix(address);
    const c = prefix ? null : core?.get(address) ?? null;
    const labels = { ...(c?.labels ?? {}), ...(t.labels && typeof t.labels === "object" ? t.labels : {}) };
    const tabLabel = str(labels["herdr.tab"]);
    const parentRaw = str(t.parent) ?? str(c?.parent);
    const parent = parentRaw && prefix && !parentRaw.includes("/") ? `${prefix}/${parentRaw}` : parentRaw;
    const fg = c?.foreground;
    terminals.set(address, {
      address, parent,
      tab: tabLabel ? (prefix ? `${prefix}/${tabLabel}` : tabLabel) : null,
      pinned: hasPin(t.labels) || hasPin(c?.labels),
      state: str(t.state) ?? str(c?.state) ?? "live",
      status: word(t.status) ?? word(c?.status),
      statusMs: num(c?.status_ms), turn: num(c?.turn), createdMs: num(c?.created_ms),
      reported: !!(c?.reported || t.report),
      proc: c && Number.isInteger(c.pid) ? {
        pid: c.pid,
        fgPid: Number.isInteger(fg?.pid) ? fg.pid : null,
        fgName: typeof fg?.name === "string" ? fg.name : null,
      } : null,
    });
  }

  const agents = [];
  for (const g of agentsRaw) {
    if (!str(g?.address)) continue;
    agents.push({ address: g.address, tab: str(g.tab), pinned: !!g.pinned, focused: !!g.focused,
      status: word(g.status), seq: num(g.seq), since: num(g.since) });
  }

  const snap = {
    spaces, terminals, agents, focusedTab: str(focused?.tab), errors,
    screens: new Map(), children: new Map(), salt: "",
  };

  // Shell-shaped single-pane local tabs get two extra read-only probes:
  // their screen (hashed in memory, never kept) and whether the shell has children.
  const targets = [];
  for (const s of spaces) {
    if (s.machine) continue;
    for (const t of s.tabs) {
      if (t.panes.length !== 1 || !t.panes[0].terminal) continue;
      const a = t.panes[0].terminal;
      const term = terminals.get(a);
      if (!term?.proc || term.reported || a.includes("/")) continue;
      if (term.proc.fgPid !== term.proc.pid || !SHELLS.has(term.proc.fgName)) continue;
      if (screensFor && !screensFor.has(a)) continue;
      targets.push(term);
    }
  }
  for (const term of targets.slice(0, SCREEN_CAP)) {
    const r = await safe(() => api.hc(["read", term.address]), null);
    if (r && r.code === 0 && typeof r.stdout === "string") {
      // Keep only a salted hash and a yes/no; the text goes out of scope here.
      snap.screens.set(term.address, { text: r.stdout });
    }
    const k = await safe(() => api.exec("pgrep", ["-P", String(term.proc.pid)], { timeout: 5000 }), null);
    snap.children.set(term.address, k?.code === 1 ? false : k?.code === 0 ? true : null);
  }
  return snap;
}

// Replace screen text with {hash, clean} under the state's salt.
function sealScreens(snap, salt) {
  for (const [a, v] of snap.screens) {
    if (typeof v.text === "string") snap.screens.set(a, { hash: opaque(salt, v.text), clean: promptLooksClean(v.text) });
  }
  snap.salt = salt;
  return snap;
}

export async function loadState(api, path) {
  let text = null;
  try { text = await api.readTextFile(path); } catch { text = null; }
  const { state, problem } = parseState(text);
  return { text, state, problem };
}

async function save(api, path, state, expected) {
  try { await api.writeTextFile(path, serializeState(state), expected); return true; } catch { return false; }
}

const newSalt = (api) => opaque(String(api.random?.() ?? Math.random()), String(api.now?.() ?? Date.now()));

// One observation pass. Writes only the state file (CAS on the text it read).
export async function scan(api, { owner, path, now, thresholdMs, write = true }) {
  const loaded = await loadState(api, path);
  let prev = loaded.state;
  if (!prev) prev = freshState(now, newSalt(api));
  if (leaseHeldByOther(prev, owner, now)) return { passive: true, rows: [], problem: loaded.problem };
  const snap = await collect(api);
  if (snap.fatal) return { error: snap.fatal, rows: [], problem: loaded.problem };
  sealScreens(snap, prev.salt);
  const { state, rows, globalReset } = observe(prev, snap, now, { thresholdMs });
  for (const r of rows) r.closeBlockers = r.candidate ? closeBlockers(snap, r) : null;
  state.lease = { owner, until: now + MAX_GAP_MS };
  const saved = write ? await save(api, path, state, loaded.text) : false;
  return { rows, state, saved, globalReset, problem: loaded.problem, errors: snap.errors };
}

// The only mutating path: one explicit action on one exact tab id, after a
// fresh recheck of topology, protections and the stored observation.
export async function act(api, { owner, path, now, thresholdMs, tabId, action, log = () => {} }) {
  if (action !== "settle" && action !== "close") return { ok: false, why: "unknown-action" };
  if (typeof tabId !== "string" || !tabId) return { ok: false, why: "bad-id" };
  const loaded = await loadState(api, path);
  if (!loaded.state) return done(log, action, tabId, { ok: false, why: `state-${loaded.problem}` });
  if (leaseHeldByOther(loaded.state, owner, now)) return done(log, action, tabId, { ok: false, why: "another-observer" });
  const snap = await collect(api);
  if (snap.fatal) return done(log, action, tabId, { ok: false, why: snap.fatal });
  sealScreens(snap, loaded.state.salt);
  const v = recheck(loaded.state, snap, tabId, action, now, { thresholdMs });
  if (!v.ok) return done(log, action, tabId, v);
  // No `confirmed`: Herdr keeps its own confirmation behaviour.
  let r;
  try { r = await api.run(action === "close" ? "tab.close" : "tab.settle", { id: tabId }); } catch { r = { error: "run-failed" }; }
  const failed = !!(r && typeof r === "object" && (r.error || r.ok === false));
  return done(log, action, tabId, failed ? { ok: false, why: "command-failed" } : { ok: true, why: null });
}

function done(log, action, tabId, result) {
  // Sanitized: an opaque tab id and a reason code, never names or text.
  log(`tab-steward: ${action} ${tabId} ${result.ok ? "ok" : `refused:${result.why}`}`);
  return result;
}
