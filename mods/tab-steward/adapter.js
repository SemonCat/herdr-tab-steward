// Tab Steward adapter: reads Herdr and herdr-core through an injected `api`
// object (the real `herdr` module in main.js, fakes in tests) and turns them
// into the normalized snapshot policy.js works on. The only commands it ever
// runs are `tab.settle` and (armed auto-close only) `tab.close`, each on one
// exact tab id, from pass(). An armed pass may settle instead of closing when
// the only thing missing is proof of the shell's input state; that settle is
// re-proved fresh like a close, minus the prompt proof and the reservation.
import {
  MAX_GAP_MS, MAX_PASS_MS, opaque, freshState, parseState, serializeState,
  leaseHeldByOther, observe, settleBlocker, closeBlockers, promptMatches, idleThreshold,
  countdownExempt, byCountdown, SHELLS, SETTLE_INSTEAD, COUNTDOWN_TAG, SCAN_MS, programName,
  opted, designated, promptEvidence,
} from "./policy.js";

export const STATE_FILE = "mods/tab-steward/.state.json";
// Canary installs keep separate files so a dry run never primes a live close.
export const CANARY_STATE_FILE = "mods/tab-steward/.canary-state.json";
export const CANARY_PROOF_FILE = "mods/tab-steward/.canary.json";
// An active install with props.monitor === true keeps the same proof, separate file.
export const MONITOR_PROOF_FILE = "mods/tab-steward/.monitor.json";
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
// the full tab roster, every pin, focus, and the chosen tab's panes, agents and
// terminals (with each one's App-side opt-out as a boolean, never the label).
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
      .map((t) => [t.address, t.state ?? null, t.parent ?? null, t.labels?.["herdr.tab"] ?? null, opted(t.labels)]).sort(),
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

// probeShells: also pgrep every local plain-shell pane root (an "unpinned"
// arm needs it). Those results gate a close but are not fingerprinted, so
// arming or disarming never restarts an idle clock; unarmed and legacy
// installs probe only designated roots, exactly as before.
export async function collect(api, salt, { probeShells = false } = {}) {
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
      proc: d ? {
        pid: d.pid, fgPid: Number.isInteger(fg?.pid) ? fg.pid : null, fgName: typeof fg?.name === "string" ? fg.name : null,
        argv0: Array.isArray(d.argv) && typeof d.argv[0] === "string" ? d.argv[0] : null,
      } : null,
      // Legacy designation and input evidence, from Core only; an opt-out
      // counts from either side, since it can only hold a close back.
      // Kept in memory, never saved.
      disposable: !prefix && detail === "ok" && designated(d?.labels),
      optOut: opted(d?.labels) || opted(app?.labels),
      promptLabel: !prefix && detail === "ok" ? promptEvidence(d?.labels) : null,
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
  const prompts = new Map();
  const children = new Map();
  const targets = [];
  for (const s of spaces) for (const t of s.tabs) for (const p of t.panes) if (p.terminal) targets.push(p.terminal);
  await pool(targets.slice(0, SCREEN_CAP), CONCURRENCY, async (a) => {
    const term = terminals.get(a);
    const sc = await readScreen(api, a, salt, term?.promptLabel ?? null);
    if (!sc) return;
    screens.set(a, sc.hash);
    if (term?.disposable || term?.promptLabel != null) prompts.set(a, sc.prompt);
  });
  // Designated roots: are there processes under them? (Fingerprinted.)
  const marked = [...terminals.values()].filter((t) => t.disposable && t.state === "live" && Number.isInteger(t.proc?.pid));
  await pool(marked, CONCURRENCY, async (t) => { children.set(t.address, await hasChildren(api, t.proc.pid)); });
  // Armed "unpinned" only: every other local plain-shell pane root too.
  const probed = new Map();
  const shells = !probeShells ? [] : [...new Set(targets)].slice(0, SCREEN_CAP).map((a) => terminals.get(a))
    .filter((t) => t && !children.has(t.address) && !machinePrefix(t.address) && t.detail === "ok" && t.state === "live" &&
      Number.isInteger(t.proc?.pid) && t.proc.fgPid === t.proc.pid && SHELLS.has(t.proc.fgName));
  await pool(shells, CONCURRENCY, async (t) => { probed.set(t.address, await hasChildren(api, t.proc.pid)); });

  const core = { keys: list ? [...list.keys()].sort() : null, details: new Map() };
  order.forEach((a, i) => { if (!machinePrefix(a)) core.details.set(a, details[i]); });
  return { spaces, terminals, agents, focusedTab: str(raw.focused?.tab), screens, prompts, children, probed, inventoryGaps, raw, core, salt };
}

// One screen + history read, reduced at once to a salted hash and (for a
// terminal with a declared prompt) whether its last line is exactly that prompt.
async function readScreen(api, address, salt, promptLabel) {
  const r = await safe(() => api.hc(["read", address, "--lines", SCREEN_LINES]), null);
  if (!r || r.code !== 0 || typeof r.stdout !== "string") return null;
  return { hash: opaque(salt, r.stdout), prompt: promptMatches(r.stdout, promptLabel) };
}

// `pgrep -P <pid>`: exit 1 means no children; exit 0 means children; anything
// else (missing pgrep, timeout, error) is unknown. Its output is discarded.
async function hasChildren(api, pid) {
  if (typeof api.exec !== "function") return null;
  const r = await safe(() => api.exec("pgrep", ["-P", String(pid)], { timeout: 5000 }), null);
  return r?.code === 1 ? false : r?.code === 0 ? true : null;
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
        word(d?.status), d?.status_ms ?? null, d?.turn ?? null, d?.reported ?? null,
        JSON.stringify(d?.argv ?? null), JSON.stringify(Object.entries(d?.labels ?? {}).sort()));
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

// One observation pass, optionally followed by at most one action:
//   request: { tabId }  — the person clicked Settle on this exact tab
//   closeArmed: true    — run close countdowns, then close the eligible tab
//                         with the longest countdown, if any; under "unpinned"
//                         otherwise settle one whose only exception is
//                         input-unproven (reversible; authorized by the arm)
//   scope: "labeled"    — the legacy arm: only herdr.disposable=1 terminals,
//                         countdown only while every gate holds (the default)
//          "unpinned"   — every tab counts down unless exempt
//   autoSettle: true    — otherwise settle the longest-idle actionable tab, if any
//   canary: true        — forced report-only: no action at all, plus a proof file
//   armSig: string      — which arm the close clocks belong to; a different one
//                         (re-arm, a new armId, a layout change) restarts them,
//                         even if no pass was observed while disarmed
//   memory: {}          — kept by the caller across passes (failure flag, close
//                         attempts, settle-instead backoff)
//   allowed: (kind) => bool — read right before a command (mode still permits it)
// A failed pass (Herdr data unavailable, clock backwards, too slow) breaks
// continuity: the next good pass restarts every clock, even within 150 s.
// Any action needs this pass's observation saved (CAS) and a fresh Core and
// App read that match it; a close, and a settle-instead, also re-prove the
// shell gates fresh (only a close needs the prompt proof and a reservation).
// The proof file (canary or monitor) is written once per pass, after the pass
// has finished, so it can record what the action actually did.
export async function pass(api, options) {
  const r = await runPass(api, options);
  const { write = true, proofPath = null, canary = false, closeArmed = false } = options;
  if (write && proofPath && !r.passive) {
    // `armed` is the effective arm, which stays true on a manual settle pass
    // (where closeArmed is false only because this pass is doing something else).
    const armed = !canary && (options.armed ?? closeArmed) === true;
    r.proof = await recordProof(api, proofPath, {
      t0: r.t0, rows: r.rows, saved: r.saved, error: r.error ?? null, threshold: r.threshold,
      canary, armed, action: r.action,
    });
  }
  return r;
}

export async function runPass(api, {
  owner, path, clock, thresholdMs, write = true, request = null, autoSettle = false, closeArmed = false,
  canary = false, proofPath = null, armSig = null, scope = "labeled", memory = {}, allowed = () => true, log = () => {},
}) {
  const threshold = idleThreshold(thresholdMs);
  if (canary) { autoSettle = false; closeArmed = false; }
  const wide = closeArmed && scope === "unpinned";
  const loaded = await loadState(api, path);
  const t0 = clock();
  const prev = loaded.state ?? freshState(t0, opaque(String(Math.random()), String(t0)));
  const base = { rows: [], problem: loaded.problem, action: null, t0, threshold };
  const refuse = (why) => (request ? done(log, "settle", request.tabId, { ok: false, why }) : null);
  if (leaseHeldByOther(prev, owner, t0)) return { ...base, passive: true, action: refuse("another-observer") };

  const fail = async (why) => {
    memory.resetPending = true;
    // Best effort: clear continuity on disk too, only from the text we read (CAS).
    if (write && loaded.state) {
      const cleared = { ...prev, tabs: {}, lastScan: null, lease: { owner, until: t0 + MAX_GAP_MS } };
      await save(api, path, cleared, loaded.text);
    }
    return { ...base, error: why, action: refuse(canary ? "canary" : why) };
  };
  const snap = await collect(api, prev.salt, { probeShells: wide });
  if (snap.fatal) return fail(snap.fatal);
  const t1 = clock();
  if (t1 < t0) return fail("clock-backwards");
  if (t1 - t0 > MAX_PASS_MS) return fail("pass-too-slow");

  // Credit the observation to the start of the pass, never later.
  const after = memory.resetPending ? { ...prev, tabs: {}, lastScan: null } : prev;
  const observed = observe(after, snap, t0, { thresholdMs: threshold });
  const { state, rows } = observed;
  const globalReset = memory.resetPending ? "previous-pass-failed" : observed.globalReset;

  // The close countdown has its own clock: it starts only while auto-close is
  // armed, so arming never spends time observed before it. It shares the idle
  // record, so anything that restarts the idle clock (activity, a change, a
  // gap, a failed pass) restarts it too.
  //   "labeled" (legacy): runs only while every close gate holds, exactly as
  //     before, under the bare arm signature, so an upgrade keeps its clocks.
  //   "unpinned": needs no label; runs unless exempt (pin, last or last
  //     unsettled tab, opt-out, attempted), and a change in the root's
  //     probed children restarts it (those probes aren't fingerprinted).
  // A different arm than the saved clocks belong to starts them over at t0,
  // exactly as a first arm would: re-arming never inherits earlier armed time,
  // even when nothing was observed in between. Scopes never share clocks.
  const armKey = !closeArmed ? null : wide ? `${COUNTDOWN_TAG}|${armSig ?? ""}` : armSig ?? null;
  const armChanged = closeArmed && (state.armSig ?? null) !== armKey;
  state.armSig = armKey;
  for (const r of rows) {
    const rec = state.tabs[r.id];
    r.closeBlockers = closeBlockers(snap, r, wide ? "unpinned" : "labeled");
    // A close already reserved for this tab is never offered again, whatever
    // the clocks say: the reservation outlives resets, re-arms and reloads.
    if (state.closeTried[r.id] != null) r.closeBlockers.push("close-attempted");
    r.closeExempt = !closeArmed ? null : wide ? countdownExempt(r, state.closeTried)
      : r.closeBlockers.includes("not-designated") ? "not-designated" : null;
    const runs = closeArmed && (wide ? !r.closeExempt : !r.closeBlockers.length);
    const root = r.paneTerms[0];
    const kids = wide ? String(snap.children.has(root) ? snap.children.get(root) : snap.probed.get(root) ?? null) : null;
    if (runs) {
      if (armChanged || (wide && rec.closeFirst != null && rec.closeKids !== kids)) rec.closeFirst = t0; else rec.closeFirst ??= t0;
      if (wide) rec.closeKids = kids; else delete rec.closeKids;
    } else { delete rec.closeFirst; delete rec.closeKids; }
    r.countdown = rec.closeFirst != null;
    r.closeIdleMs = r.countdown ? t0 - rec.closeFirst : 0;
    const due = r.countdown && r.closeIdleMs >= threshold;
    r.closeEligible = due && r.actionable && !r.closeBlockers.length;
    r.settleInstead = wide && due && r.actionable && !r.settled && r.closeBlockers.length === 1 && r.closeBlockers[0] === SETTLE_INSTEAD;
  }
  state.lease = { owner, until: t0 + MAX_GAP_MS };
  const savedText = serializeState(state);
  const saved = write ? await save(api, path, state, loaded.text) : false;
  if (saved) memory.resetPending = false;
  const result = { rows, state, saved, globalReset, problem: loaded.problem, action: null, t0, threshold };

  // `instead`: a settle the close arm authorizes, in place of a close the
  // platform can't make safe. It goes through every settle check below and
  // also re-proves the close's root, children, screen and last-tab facts.
  let target = null, kind = "settle", instead = false;
  if (request) target = rows.find((r) => r.id === request.tabId) ?? { missing: request.tabId };
  else {
    const attempted = memory.attempted ?? new Set();
    // Settle-instead backoff, per copy: after each attempt a tab waits
    // 2, 4 … 64 scan intervals before it is chosen again, so one that keeps
    // being refused can't take every pass from the other tabs or from
    // Auto-settle. Entries go when the tab stops being a settle-instead.
    const backoff = (memory.backoff ??= new Map());
    for (const id of [...backoff.keys()]) if (!rows.some((r) => r.id === id && r.settleInstead)) backoff.delete(id);
    if (closeArmed) {
      target = rows.filter((r) => r.closeEligible && !attempted.has(r.id)).sort(byCountdown)[0] ?? null;
      if (target) kind = "close";
      else if ((target = rows.filter((r) => r.settleInstead && !(backoff.get(r.id)?.until > t0)).sort(byCountdown)[0] ?? null)) {
        instead = true;
        const b = backoff.get(target.id) ?? { n: 0 };
        b.n = Math.min(b.n + 1, 6);
        b.until = t0 + SCAN_MS * 2 ** b.n;
        backoff.set(target.id, b);
      }
    }
    // Auto-settle skips a tab backed off above, or it would take the turn back.
    if (!target && autoSettle) target = rows.filter((r) => r.actionable && !r.settled && !(backoff.get(r.id)?.until > t0)).sort((a, b) => b.idleMs - a.idleMs)[0] ?? null;
  }
  const gate = instead ? "close" : kind;
  if (!target) return result;
  const tabId = target.missing ?? target.id;
  const stop = (why) => { result.action = done(log, kind, tabId, { ok: false, why, ...(instead ? { instead: SETTLE_INSTEAD } : {}) }); return result; };
  if (canary) return stop("canary");
  if (!saved) return stop("state-not-saved");
  if (kind === "settle") { const why = settleBlocker(target.missing ? null : target); if (why) return stop(why); }
  if (!allowed(gate)) return stop("mode-changed");

  // Core last look: exact local row set, pins, parents, tab labels, and the
  // target's own processes, statuses, argv and labels must match this pass.
  const focus = new Set([...target.members, ...target.descendants]);
  const fc = await freshCore(api);
  if (!fc || !snap.core.keys) return stop("core-inventory-incomplete");
  if (coreView(fc.keys, fc.details, focus) !== coreView(snap.core.keys, snap.core.details, focus)) return stop("core-moved");

  // A close, and a settle in place of one, were chosen because the shell had
  // no foreground job, no children and an unchanged screen. Both re-prove that
  // from fresh reads, not from the snapshot. Only a close also needs the
  // prompt proof: a settle-instead exists exactly because there is none.
  const proving = kind === "close" || instead;
  let root = null;
  if (proving) {
    root = target.paneTerms[0];
    const d = fc.details.get(root)?.d;
    const term = snap.terminals.get(root);
    if (!d || !rootGate(d, wide)) return stop("root-gate");
    const sc = await readScreen(api, root, prev.salt, kind === "close" ? promptEvidence(d.labels) : null);
    if (!sc || sc.hash !== snap.screens.get(root)) return stop("screen-changed");
    if (kind === "close" && !sc.prompt) return stop("prompt-mismatch");
    const kids = await hasChildren(api, d.pid);
    if (kids !== false) return stop(kids ? "child-processes" : "children-unknown");
    if (kind === "close" && (!term?.promptLabel || promptEvidence(d.labels) == null)) return stop("input-unproven");
  }
  // Nobody invalidated or advanced the observation since we saved it.
  if ((await loadState(api, path)).text !== savedText) return stop("state-changed");

  if (proving) {
    // Each slow preflight above (screen read, pgrep, state read) leaves a
    // window in which a Core-only pin, a changed label, a foreground job or a
    // new child could arrive, none of which the synchronous App check below
    // can see. Re-prove the Core facts and the children last, after the slow
    // awaits. This narrows that window; it is not an atomic compare-and-act.
    const fc2 = await freshCore(api);
    if (!fc2) return stop("core-inventory-incomplete");
    if (coreView(fc2.keys, fc2.details, focus) !== coreView(snap.core.keys, snap.core.details, focus)) return stop("core-moved");
    const d2 = fc2.details.get(root)?.d;
    if (!d2 || !rootGate(d2, wide)) return stop("root-gate");
    const kids2 = await hasChildren(api, d2.pid);
    if (kids2 !== false) return stop(kids2 ? "child-processes" : "children-unknown");

    // Close only: reserve the attempt (CAS) before anything can issue the
    // command, so an ambiguous outcome — or a crash between the command and
    // its verification — can never be retried, by this copy or by one started
    // later. Reserving this early can only suppress a close; it never relaxes
    // a protection. A settle is reversible and reserves nothing.
    if (kind === "close") {
      const reserved = { ...state, closeTried: { ...state.closeTried, [tabId]: t1 } };
      if (!(await save(api, path, reserved, savedText))) return stop("reservation-failed");
      state.closeTried[tabId] = t1;
    }

    // The last await before the command: prove the screen once more, so
    // input or output during the Core recheck, the second pgrep or the
    // reservation write still aborts.
    const sc2 = await readScreen(api, root, prev.salt, kind === "close" ? promptEvidence(d2.labels) : null);
    if (!sc2 || sc2.hash !== snap.screens.get(root)) return stop("screen-changed");
    if (kind === "close" && !sc2.prompt) return stop("prompt-mismatch");
  }

  // Final look, with no await between it and the command.
  const t2 = clock();
  if (t2 < t0 || t2 - t0 > MAX_PASS_MS) return stop("observation-stale");
  if (!allowed(gate)) return stop("mode-changed");
  let fresh;
  try {
    fresh = { spaces: api.spaces(), panes: api.panes(), agents: api.agents(), terminals: api.terminals(), focused: api.focused() };
  } catch {
    return stop("app-unavailable");
  }
  if (appCheck(fresh, tabId) !== appCheck(snap.raw, tabId)) return stop("moved");
  if (proving) {
    const space = (Array.isArray(fresh.spaces) ? fresh.spaces : []).find((s) => (s?.tabs ?? []).some((t) => t?.id === tabId));
    const others = (space?.tabs ?? []).filter((t) => t?.id !== tabId);
    if (!others.length) return stop("last-tab");
    if (!others.some((t) => !t.settled)) return stop("last-visible-tab");
    // One close attempt per tab per copy: an ambiguous outcome is never retried.
    if (kind === "close") (memory.attempted ??= new Set()).add(tabId);
  }
  let r;
  try { r = await api.run(kind === "close" ? "tab.close" : "tab.settle", { id: tabId }); } catch { r = { error: "run-failed" }; }
  const failed = !!(r && typeof r === "object" && (r.error || r.ok === false));
  if (failed) { result.action = done(log, kind, tabId, { ok: false, why: "command-failed", attempted: kind === "close", ...(instead ? { instead: SETTLE_INSTEAD } : {}) }); return result; }
  if (kind === "close") {
    // Verify through the exact App mapping: the tab id is gone and its terminal is no longer live.
    const sp = await safe(() => api.spaces(), null);
    const tm = await safe(() => api.terminals(), null);
    const tabGone = Array.isArray(sp) && !sp.some((s) => (s?.tabs ?? []).some((t) => t?.id === tabId));
    const termGone = Array.isArray(tm) && !tm.some((t) => t?.address === root && (t.state ?? "live") === "live");
    result.action = done(log, kind, tabId, tabGone && termGone
      ? { ok: true, why: null, attempted: true, verified: true }
      : { ok: false, why: "unverified", attempted: true, verified: false });
    return result;
  }
  result.action = done(log, kind, tabId, { ok: true, why: null, ...(instead ? { instead: SETTLE_INSTEAD } : {}) });
  return result;
}

// The fresh root must still be a live, unpinned, not opted-out plain shell
// that is its own foreground process, with name and argv0 agreeing exactly;
// under the legacy scope (wide false) it must also still be designated.
function rootGate(d, wide) {
  const fg = d.foreground;
  const argv0 = Array.isArray(d.argv) && typeof d.argv[0] === "string" ? d.argv[0] : null;
  return d.state === "live" && isObj(d.labels) && !hasPin(d.labels) && !opted(d.labels) && (wide || designated(d.labels)) && !d.reported && word(d.status) == null && d.parent == null &&
    isObj(fg) && fg.pid === d.pid && SHELLS.has(fg.name) && programName(argv0) === fg.name;
}

// ---- health proof: small, standalone, integers, times and flags only ----
// Used by a canary (forced report-only) and by an active install with
// props.monitor === true, which additionally reports arm and action outcomes.

const PROOF_VERSION = 1;
const COUNTERS = ["passes", "savedPasses", "unsavedPasses", "failedPasses", "slowPasses", "clockBackwardPasses",
  "gapsOverLimit", "observations", "protectedObservations", "reviewOnlyObservations", "resetObservations",
  "candidateObservations", "settleEligibleObservations", "closeGateObservations", "actionAttempts",
  "actionsCompleted", "actionsRefused", "closeAttempts", "closesCompleted", "armedPasses",
  "countdownObservations", "settleInsteadObservations"];
const LAST = ["tabs", "protected", "reviewOnly", "reset", "candidates", "settleEligible", "closeGatesPassed",
  "countdowns", "settleInstead"];
const safeInt = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
const add = (a, b) => Math.min(Number.MAX_SAFE_INTEGER, safeInt(a) + safeInt(b));

export function parseProof(text) {
  const v = typeof text === "string" ? parseJson(text) : undefined;
  if (!isObj(v) || v.version !== PROOF_VERSION) return null;
  const out = { version: PROOF_VERSION, mode: v.mode === "active" ? "active" : "report-only-canary",
    armed: v.armed === true, thresholdMs: safeInt(v.thresholdMs),
    firstPass: Number.isFinite(v.firstPass) ? v.firstPass : null, lastPass: Number.isFinite(v.lastPass) ? v.lastPass : null,
    maxGapMs: safeInt(v.maxGapMs), maxCandidates: safeInt(v.maxCandidates), last: {} };
  for (const k of COUNTERS) out[k] = safeInt(v[k]);
  for (const k of LAST) out.last[k] = safeInt(v.last?.[k]);
  return out;
}

function emptyProof() {
  return parseProof(JSON.stringify({ version: PROOF_VERSION }));
}

async function recordProof(api, proofPath, { t0, rows = null, saved = false, error = null, threshold, canary = false, armed = false, action = null }) {
  let text = null;
  try { text = await api.readTextFile(proofPath); } catch { text = null; }
  const p = parseProof(text) ?? emptyProof();
  p.mode = canary ? "report-only-canary" : "active";
  p.armed = armed;
  p.thresholdMs = safeInt(threshold);
  p.passes = add(p.passes, 1);
  if (armed) p.armedPasses = add(p.armedPasses, 1);
  if (error) {
    p.failedPasses = add(p.failedPasses, 1);
    if (error === "pass-too-slow") p.slowPasses = add(p.slowPasses, 1);
    if (error === "clock-backwards") p.clockBackwardPasses = add(p.clockBackwardPasses, 1);
  } else {
    p.firstPass ??= t0;
    if (p.lastPass != null) {
      const gap = t0 - p.lastPass;
      if (gap > MAX_GAP_MS || gap < 0) p.gapsOverLimit = add(p.gapsOverLimit, 1);
      if (gap > p.maxGapMs) p.maxGapMs = safeInt(Math.round(gap));
    }
    p.lastPass = t0;
    p[saved ? "savedPasses" : "unsavedPasses"] = add(p[saved ? "savedPasses" : "unsavedPasses"], 1);
    const n = {
      tabs: rows.length,
      protected: rows.filter((r) => r.protections.length).length,
      reviewOnly: rows.filter((r) => r.reviewOnly.length).length,
      reset: rows.filter((r) => r.idleMs === 0).length,
      candidates: rows.filter((r) => r.candidate).length,
      settleEligible: rows.filter((r) => r.actionable && !r.settled).length,
      closeGatesPassed: rows.filter((r) => r.actionable && !r.closeBlockers.length).length,
      countdowns: rows.filter((r) => r.countdown).length,
      settleInstead: rows.filter((r) => r.settleInstead).length,
    };
    p.last = n;
    p.observations = add(p.observations, n.tabs);
    p.protectedObservations = add(p.protectedObservations, n.protected);
    p.reviewOnlyObservations = add(p.reviewOnlyObservations, n.reviewOnly);
    p.resetObservations = add(p.resetObservations, n.reset);
    p.candidateObservations = add(p.candidateObservations, n.candidates);
    p.settleEligibleObservations = add(p.settleEligibleObservations, n.settleEligible);
    p.closeGateObservations = add(p.closeGateObservations, n.closeGatesPassed);
    p.countdownObservations = add(p.countdownObservations, n.countdowns);
    p.settleInsteadObservations = add(p.settleInsteadObservations, n.settleInstead);
    if (n.candidates > p.maxCandidates) p.maxCandidates = n.candidates;
  }
  // Action outcomes. "attempted" means a command was actually issued.
  if (action) {
    const attempted = action.attempted === true || action.ok === true || action.why === "command-failed";
    if (attempted) {
      p.actionAttempts = add(p.actionAttempts, 1);
      if (action.kind === "close") p.closeAttempts = add(p.closeAttempts, 1);
      if (action.ok === true) {
        p.actionsCompleted = add(p.actionsCompleted, 1);
        if (action.kind === "close") p.closesCompleted = add(p.closesCompleted, 1);
      }
    } else {
      p.actionsRefused = add(p.actionsRefused, 1);
    }
  }
  if (canary) { // a canary never acts, whatever else happened
    p.actionAttempts = 0;
    p.closeAttempts = 0;
    p.closesCompleted = 0;
    p.actionsCompleted = 0;
    p.armedPasses = 0;
  }
  try { await api.writeTextFile(proofPath, JSON.stringify(p, null, 1) + "\n", text); } catch { /* CAS lost: the next pass counts again */ }
  return p;
}

function done(log, kind, tabId, result) {
  // Sanitized: an action, an opaque tab id and a reason code, never names or text.
  log(`tab-steward: ${kind} ${tabId} ${result.ok ? "ok" : `refused:${result.why}`}`);
  return { tabId, kind, ...result };
}
