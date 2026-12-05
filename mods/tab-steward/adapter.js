// Tab Steward adapter: reads Herdr and herdr-core through an injected `api`
// object (the real `herdr` module in main.js, fakes in tests) and turns them
// into the normalized snapshot policy.js works on. The only command it ever
// runs is `tab.settle` on one exact tab id, from pass(), when asked.
import {
  MAX_GAP_MS, MAX_PASS_MS, opaque, freshState, parseState, serializeState,
  leaseHeldByOther, observe, settleBlocker,
} from "./policy.js";

export const STATE_FILE = "mods/tab-steward/.state.json";
const CONCURRENCY = 4;
const SCREEN_CAP = 96;
const SCREEN_LINES = "40";

const str = (v) => (typeof v === "string" && v !== "" ? v : null);
const num = (v) => (Number.isFinite(v) ? v : null);
const word = (s) => (typeof s === "string" ? s : s && typeof s === "object" && typeof s.state === "string" ? s.state : null);
const hasPin = (labels) => !!labels && typeof labels === "object" && Object.prototype.hasOwnProperty.call(labels, "herdr.pinned");
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

function machinePrefix(address) {
  const i = typeof address === "string" ? address.lastIndexOf("/") : -1;
  return i > 0 ? address.slice(0, i) : null;
}
const qualify = (prefix, id) => (id && prefix && !id.includes("/") ? `${prefix}/${id}` : id);

function parseJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

async function safe(fn, fallback) {
  try { const v = await fn(); return v === undefined ? fallback : v; } catch { return fallback; }
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const k = next++; out[k] = await fn(items[k]); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

// The bare local inventory from `hc ls --json`. null means "could not observe".
async function coreList(api) {
  const r = await safe(() => api.hc(["ls", "--json"]), null);
  if (!r || r.code !== 0) return null;
  const v = parseJson(r.stdout);
  const list = Array.isArray(v) ? v : Array.isArray(v?.terminals) ? v.terminals : null;
  if (!list) return null;
  const out = new Map();
  for (const t of list) {
    if (!str(t?.address)) return null; // a row we can't identify: the list is not trustworthy
    out.set(t.address, t);
  }
  return out;
}

// `hc get <exact address> --json`, validated. Returns {detail: "ok"|"missing"|"inconsistent", d}.
async function coreDetail(api, address, listRow) {
  const r = await safe(() => api.hc(["get", address, "--json"]), null);
  if (!r || r.code !== 0) return { detail: "missing" };
  const v = parseJson(r.stdout);
  const d = isObj(v) ? (isObj(v.terminal) ? v.terminal : v) : null;
  if (!d) return { detail: "missing" };
  const a = str(d.address);
  if (!a || !(a === address || address.endsWith(`/${a}`))) return { detail: "inconsistent" };
  const fg = d.foreground;
  const complete = Number.isInteger(d.pid) && isObj(d.labels) && Number.isFinite(d.created_ms) &&
    typeof d.state === "string" && "parent" in d && (d.parent === null || typeof d.parent === "string") &&
    (d.state !== "live" || (isObj(fg) && Number.isInteger(fg.pid) && typeof fg.name === "string"));
  if (!complete) return { detail: "missing" };
  if (listRow && typeof listRow.state === "string" && listRow.state !== d.state) return { detail: "inconsistent" };
  return { detail: "ok", d };
}

// The App-side facts that must not move between a pass's snapshot and its action:
// the full tab roster, every pin, focus, and the chosen tab's panes, agents and terminals.
export function appCheck(raw, tabId) {
  const spaces = Array.isArray(raw.spaces) ? raw.spaces : [];
  const panes = Array.isArray(raw.panes) ? raw.panes : [];
  const agents = Array.isArray(raw.agents) ? raw.agents : [];
  const terms = Array.isArray(raw.terminals) ? raw.terminals : [];
  const mine = panes.filter((p) => p?.tab === tabId).map((p) => [String(p.pane), p.terminal ?? null]).sort();
  const addrs = new Set(mine.map((p) => p[1]).filter(Boolean));
  const f = raw.focused;
  return JSON.stringify({
    roster: spaces.map((s) => [s?.id, s?.machine ?? null, (s?.tabs ?? []).map((t) => [t?.id, !!t?.settled, !!t?.active, t?.panes])]),
    pins: [...agents.filter((g) => g?.pinned).map((g) => g.address), ...terms.filter((t) => hasPin(t?.labels)).map((t) => `L:${t.address}`)].sort(),
    focus: f ? [f.space ?? null, f.tab ?? null, f.pane ?? null, f.terminal ?? null] : null,
    panes: mine,
    agents: agents.filter((g) => g?.tab === tabId || addrs.has(g?.address))
      .map((g) => [g.address, word(g.status), g.seq ?? null, g.since ?? null, !!g.focused]).sort(),
    terms: terms.filter((t) => addrs.has(t?.address) || addrs.has(t?.parent) || t?.labels?.["herdr.tab"] != null)
      .map((t) => [t.address, t.state ?? null, t.parent ?? null, t.labels?.["herdr.tab"] ?? null]).sort(),
  });
}

async function readApp(api) {
  return {
    spaces: await safe(() => api.spaces(), null),
    panes: await safe(() => api.panes(), null),
    agents: await safe(() => api.agents(), null),
    terminals: await safe(() => api.terminals(), null),
    machines: await safe(() => api.machines(), null),
    focused: await safe(() => api.focused(), null),
  };
}

export async function collect(api, salt) {
  const raw = await readApp(api);
  if (!Array.isArray(raw.spaces)) return { fatal: "spaces-unavailable" };
  if (!Array.isArray(raw.panes)) return { fatal: "panes-unavailable" };
  if (!Array.isArray(raw.agents)) return { fatal: "agents-unavailable" };
  if (!Array.isArray(raw.terminals)) return { fatal: "terminals-unavailable" };

  const inventoryGaps = new Set();
  const ready = new Map();
  if (Array.isArray(raw.machines)) for (const m of raw.machines) ready.set(m?.name ?? "", m?.layout === "ready");

  const panesByTab = new Map();
  for (const p of raw.panes) {
    if (!str(p?.tab)) continue;
    if (!panesByTab.has(p.tab)) panesByTab.set(p.tab, []);
    panesByTab.get(p.tab).push({ pane: String(p.pane), terminal: str(p.terminal) });
  }

  const spaces = [];
  for (const s of raw.spaces) {
    if (!str(s?.id) || !Array.isArray(s.tabs)) continue;
    const machine = str(s.machine);
    const tabs = [];
    let complete = ready.get(machine ?? "") === true;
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

  // Inventory: the App's terminals plus core's bare local list, each enriched by an exact `hc get`.
  const appRows = new Map();
  for (const t of raw.terminals) if (str(t?.address)) appRows.set(t.address, t);
  const list = await coreList(api);
  if (!list) inventoryGaps.add("");
  const addresses = new Set([...appRows.keys(), ...(list ? list.keys() : [])]);
  const order = [...addresses].sort();
  const details = await pool(order, CONCURRENCY, (a) => coreDetail(api, a, machinePrefix(a) ? null : list?.get(a)));

  const terminals = new Map();
  order.forEach((address, i) => {
    const prefix = machinePrefix(address);
    const app = appRows.get(address) ?? null;
    const { detail: status0, d } = details[i];
    let detail = status0;
    if (!prefix && list && !list.has(address) && (app?.state ?? "live") === "live") detail = "inconsistent";
    const appTab = str(app?.labels?.["herdr.tab"]);
    const coreTab = str(d?.labels?.["herdr.tab"]);
    if (appTab && coreTab && appTab !== coreTab) detail = "inconsistent";
    // Missing or contradictory details anywhere leave pins/parents unknown for the whole machine.
    if (detail !== "ok") inventoryGaps.add(prefix ?? "");
    const fg = d?.foreground;
    terminals.set(address, {
      address, detail,
      parent: qualify(prefix, str(d?.parent) ?? str(app?.parent)),
      tab: qualify(prefix, coreTab ?? appTab),
      pinned: hasPin(app?.labels) || hasPin(d?.labels),
      state: str(d?.state) ?? str(app?.state) ?? str(list?.get(address)?.state) ?? "live",
      status: word(d?.status) ?? word(app?.status),
      statusMs: num(d?.status_ms), turn: num(d?.turn) ?? num(list?.get(address)?.turn), createdMs: num(d?.created_ms),
      reported: !!(d?.reported || app?.report),
      proc: d ? { pid: d.pid, fgPid: Number.isInteger(fg?.pid) ? fg.pid : null, fgName: typeof fg?.name === "string" ? fg.name : null } : null,
    });
  });

  const agents = [];
  for (const g of raw.agents) {
    if (!str(g?.address)) continue;
    agents.push({ address: g.address, tab: str(g.tab), pinned: !!g.pinned, focused: !!g.focused,
      status: word(g.status), seq: num(g.seq), since: num(g.since) });
  }

  // Each pane terminal's screen plus recent history, hashed at once under the
  // state's salt. The text never leaves this function.
  const screens = new Map();
  const targets = [];
  for (const s of spaces) for (const t of s.tabs) for (const p of t.panes) if (p.terminal) targets.push(p.terminal);
  await pool(targets.slice(0, SCREEN_CAP), CONCURRENCY, async (a) => {
    const r = await safe(() => api.hc(["read", a, "--lines", SCREEN_LINES]), null);
    if (r && r.code === 0 && typeof r.stdout === "string") screens.set(a, opaque(salt, r.stdout));
  });

  const core = { keys: list ? [...list.keys()].sort() : null, details: new Map() };
  order.forEach((a, i) => { if (!machinePrefix(a)) core.details.set(a, details[i]); });
  return { spaces, terminals, agents, focusedTab: str(raw.focused?.tab), screens, inventoryGaps, raw, core, salt };
}

// Core-side facts that must not move between a pass's read and its action:
// the exact local row set, and per row its detail status, pin, parent, tab
// label and state; for the target's own terminals also process and status.
export function coreView(keys, details, focus) {
  return JSON.stringify(keys.map((a) => {
    const x = details.get(a) ?? { detail: "missing" };
    const d = x.d;
    const v = [a, x.detail, hasPin(d?.labels), d?.parent ?? null, d?.labels?.["herdr.tab"] ?? null, d?.state ?? null];
    if (focus.has(a)) {
      v.push(d?.pid ?? null, d?.foreground?.pid ?? null, d?.foreground?.name ?? null, d?.created_ms ?? null,
        word(d?.status), d?.status_ms ?? null, d?.turn ?? null);
    }
    return v;
  }));
}

// A fresh, bounded local `hc ls` + `hc get` for the last look before acting.
async function freshCore(api) {
  const list = await coreList(api);
  if (!list) return null;
  const keys = [...list.keys()].sort();
  const got = await pool(keys, CONCURRENCY, (a) => coreDetail(api, a, list.get(a)));
  const details = new Map(keys.map((a, i) => [a, got[i]]));
  if (got.some((x) => x.detail !== "ok")) return null;
  return { keys, details };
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

// One observation pass, optionally followed by one settle:
//   request: { tabId } — the person clicked Settle on this exact tab
//   autoSettle: true   — settle the longest-idle actionable tab, if any
//   memory: {}         — kept by the caller across passes (see resetPending)
//   allowed: () => bool — read right before the command (mode still permits it)
// A failed pass (Herdr data unavailable, clock backwards, too slow) breaks
// continuity: the next good pass restarts every clock, even within 150 s.
// The settle happens only if this pass's own observation was saved (CAS),
// Core and the App did not move since the pass read them, and it is quick.
export async function pass(api, {
  owner, path, clock, thresholdMs, write = true, request = null, autoSettle = false,
  memory = {}, allowed = () => true, log = () => {},
}) {
  const loaded = await loadState(api, path);
  const t0 = clock();
  const prev = loaded.state ?? freshState(t0, opaque(String(Math.random()), String(t0)));
  const base = { rows: [], problem: loaded.problem, action: null };
  const refuse = (why) => (request ? done(log, request.tabId, { ok: false, why }) : null);
  if (leaseHeldByOther(prev, owner, t0)) return { ...base, passive: true, action: refuse("another-observer") };

  const fail = async (why) => {
    memory.resetPending = true;
    // Best effort: clear continuity on disk too, only from the text we read (CAS).
    if (write && loaded.state) {
      const cleared = { ...prev, tabs: {}, lastScan: null, lease: { owner, until: t0 + MAX_GAP_MS } };
      await save(api, path, cleared, loaded.text);
    }
    return { ...base, error: why, action: refuse(why) };
  };
  const snap = await collect(api, prev.salt);
  if (snap.fatal) return fail(snap.fatal);
  const t1 = clock();
  if (t1 < t0) return fail("clock-backwards");
  if (t1 - t0 > MAX_PASS_MS) return fail("pass-too-slow");

  // Credit the observation to the start of the pass, never later.
  const after = memory.resetPending ? { ...prev, tabs: {}, lastScan: null } : prev;
  const observed = observe(after, snap, t0, { thresholdMs });
  const { state, rows } = observed;
  const globalReset = memory.resetPending ? "previous-pass-failed" : observed.globalReset;
  state.lease = { owner, until: t0 + MAX_GAP_MS };
  const savedText = serializeState(state);
  const saved = write ? await save(api, path, state, loaded.text) : false;
  if (saved) memory.resetPending = false;
  const result = { rows, state, saved, globalReset, problem: loaded.problem, action: null };

  let target = null;
  if (request) target = rows.find((r) => r.id === request.tabId) ?? { missing: request.tabId };
  else if (autoSettle) target = rows.filter((r) => r.actionable && !r.settled).sort((a, b) => b.idleMs - a.idleMs)[0] ?? null;
  if (!target) return result;
  const tabId = target.missing ?? target.id;
  const stop = (why) => { result.action = done(log, tabId, { ok: false, why }); return result; };
  if (!saved) return stop("state-not-saved");
  const why = settleBlocker(target.missing ? null : target);
  if (why) return stop(why);
  if (!allowed()) return stop("mode-changed");

  // Core last look: exact local row set, pins, parents, tab labels, and the
  // target's own processes and statuses must match what this pass read.
  const focus = new Set([...target.members, ...target.descendants]);
  const fc = await freshCore(api);
  if (!fc || !snap.core.keys) return stop("core-inventory-incomplete");
  if (coreView(fc.keys, fc.details, focus) !== coreView(snap.core.keys, snap.core.details, focus)) return stop("core-moved");
  // Nobody invalidated or advanced the observation since we saved it.
  if ((await loadState(api, path)).text !== savedText) return stop("state-changed");

  // Final look, with no await between it and the command.
  const t2 = clock();
  if (t2 < t0 || t2 - t0 > MAX_PASS_MS) return stop("observation-stale");
  if (!allowed()) return stop("mode-changed");
  let fresh;
  try {
    fresh = { spaces: api.spaces(), panes: api.panes(), agents: api.agents(), terminals: api.terminals(), focused: api.focused() };
  } catch {
    return stop("app-unavailable");
  }
  if (appCheck(fresh, tabId) !== appCheck(snap.raw, tabId)) return stop("moved");
  let r;
  try { r = await api.run("tab.settle", { id: tabId }); } catch { r = { error: "run-failed" }; }
  const failed = !!(r && typeof r === "object" && (r.error || r.ok === false));
  result.action = done(log, tabId, failed ? { ok: false, why: "command-failed" } : { ok: true, why: null });
  return result;
}

function done(log, tabId, result) {
  // Sanitized: an opaque tab id and a reason code, never names or text.
  log(`tab-steward: settle ${tabId} ${result.ok ? "ok" : `refused:${result.why}`}`);
  return { tabId, ...result };
}
