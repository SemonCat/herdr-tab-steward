// Pure lifecycle policy: normalizes Core facts, keeps observed idle clocks,
// and decides which terminals are candidates. Nothing here does I/O.
//
// herdr-core 0.1.23 exposes no trusted last-input, draft or conditional-close
// fact, so "idle" means only that no observable fact changed while we were
// watching. Live terminals are therefore never acted on here: they become
// *candidates*, which an App may settle (hide, still running). Finished
// terminals are only archived locally; nothing here removes a record.
import { createHash } from "node:crypto";

export const HOUR = 3600_000;
export const DEFAULT_IDLE_HOURS = 168;
export const SCHEMA = 2; // state.json
export const STATUS_SCHEMA = 2; // status.json
export const SHELLS = new Set(["bash", "zsh", "sh", "dash", "fish", "ksh", "tcsh", "csh", "nu", "-bash", "-zsh", "-sh", "-fish"]);
// App labels on a terminal placed in a tab. Any of them protects a finished
// terminal from removal, whichever host's App wrote it.
export const APP_LABELS = ["herdr.tab", "herdr.space"];
const PIN = "herdr.pinned";
// Legacy per-terminal marker: present with any value but "1" is an explicit opt-out.
const DISPOSABLE = "herdr.disposable";
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

export function idleHoursToMs(h) {
  const n = typeof h === "string" && h.trim() !== "" ? Number(h) : h;
  if (!Number.isFinite(n)) return DEFAULT_IDLE_HOURS * HOUR;
  return Math.min(720, Math.max(1, n)) * HOUR;
}

// The longest pause between two successful passes that still counts as
// continuous observation.
export const maxGapMs = (intervalMs) => Math.max(150_000, 3 * intervalMs);

const count = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
const stamp = (v) => (Number.isFinite(v) ? v : null);

// Durable observation proof, carried from the previous status.json. Only
// counters and timestamps of passes this service actually ran.
export function nextProof(prior, ok, now, intervalMs) {
  const p = prior && typeof prior === "object" ? prior : {};
  const out = {
    first_ok_ms: stamp(p.first_ok_ms), last_ok_ms: stamp(p.last_ok_ms),
    ok_passes: count(p.ok_passes), failed_passes: count(p.failed_passes),
    gaps: count(p.gaps), max_ok_gap_ms: stamp(p.max_ok_gap_ms),
  };
  if (!ok) { out.failed_passes++; return out; }
  if (out.last_ok_ms !== null) {
    const gap = now - out.last_ok_ms;
    if (gap < 0 || gap > maxGapMs(intervalMs)) out.gaps++;
    if (gap >= 0) out.max_ok_gap_ms = Math.max(out.max_ok_gap_ms ?? 0, gap);
  }
  out.first_ok_ms ??= now;
  out.last_ok_ms = now;
  out.ok_passes++;
  return out;
}

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const isStr = (v) => typeof v === "string";
const intOrNull = (v) => v === null || v === undefined || Number.isInteger(v);
export const isLocal = (address) => !address.includes("/");
const base = (p) => (isStr(p) ? p.slice(p.lastIndexOf("/") + 1) : "");

export function hash(...parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

// One Core Terminal row, validated against the fields this policy relies on.
// Returns null when the shape is not what 0.1.23 documents. A live row whose
// pid or foreground is not reported yet (a shell just starting, or a holder
// recovering) is valid but `pending`: tracked, never verified.
export function normTerminal(t) {
  if (!isObj(t) || !isStr(t.address) || !t.address) return null;
  if (t.state !== "live" && t.state !== "finished") return null;
  if (!Number.isInteger(t.created_ms) || !isObj(t.labels) || !Array.isArray(t.argv)) return null;
  if (!intOrNull(t.pid) || !intOrNull(t.turn) || !intOrNull(t.status_ms) || !intOrNull(t.finished_ms)) return null;
  if (!(t.parent == null || isStr(t.parent))) return null;
  if (!(t.status == null || (isObj(t.status) && isStr(t.status.state)))) return null;
  const fg = t.foreground;
  if (!(fg == null || (isObj(fg) && Number.isInteger(fg.pid) && isStr(fg.name)))) return null;
  const pending = t.state === "live" && (!Number.isInteger(t.pid) || fg == null);
  for (const v of Object.values(t.labels)) if (!isStr(v)) return null;
  const prefix = t.address.includes("/") ? t.address.slice(0, t.address.lastIndexOf("/") + 1) : "";
  return {
    address: t.address,
    local: isLocal(t.address),
    state: t.state,
    createdMs: t.created_ms,
    finishedMs: t.finished_ms ?? null,
    pid: t.pid ?? null,
    parent: t.parent ? (t.parent.includes("/") ? t.parent : prefix + t.parent) : null,
    pending,
    pinned: has(t.labels, PIN),
    optedOut: has(t.labels, DISPOSABLE) && t.labels[DISPOSABLE] !== "1",
    appLabeled: APP_LABELS.some((k) => has(t.labels, k)),
    status: t.status ? t.status.state : null,
    statusMs: t.status_ms ?? null,
    turn: t.turn ?? 0,
    reported: t.reported === true,
    template: isStr(t.template) ? t.template : null,
    keep: t.keep === true,
    autoRm: t.rm === true,
    screen: isStr(t.screen) ? t.screen : null,
    fgPid: fg ? fg.pid : null,
    fgShell: fg ? SHELLS.has(base(fg.name)) : false,
    argvShell: SHELLS.has(base(t.argv[0])),
    // Everything observable, folded into one opaque value. Titles, labels,
    // argv and cwd are hashed, never stored or shown.
    facts: hash(t.state, t.pid, t.status, t.status_ms, t.turn, t.title ?? "", t.labels, t.cols, t.rows,
      t.screen ?? null, fg ? [fg.pid, fg.name, fg.argv ?? null, fg.cwd ?? null] : null, t.exit_code ?? null,
      t.finished_ms ?? null, t.reason ?? null, t.keep ?? null),
  };
}

// The App's saved layout (Core document `herdr-app`): spaces -> tabs -> a
// tree of row/block nodes whose blocks name terminals. Returns
// {ok, present, byTerminal: Map<address, [{space, tab, refs, tabsInSpace}]>, refs: Set}.
export function topology(doc) {
  if (!isObj(doc) || !Number.isInteger(doc.version)) return { ok: false };
  if (doc.version === 0 || doc.value == null) return { ok: true, present: false, byTerminal: new Map(), refs: new Set() };
  const v = doc.value;
  if (!isObj(v) || !Array.isArray(v.spaces)) return { ok: false };
  const byTerminal = new Map();
  const refs = new Set();
  for (const s of v.spaces) {
    if (!isObj(s) || !isStr(s.id) || !Array.isArray(s.tabs)) return { ok: false };
    for (const tab of s.tabs) {
      if (!isObj(tab) || !isStr(tab.id) || !isObj(tab.root)) return { ok: false };
      const mine = [];
      let bad = false;
      const walk = (n, depth) => {
        if (!isObj(n) || depth > 64) { bad = true; return; }
        if (n.content !== undefined) {
          if (!isObj(n.content)) { bad = true; return; }
          if (n.content.terminal !== undefined) {
            if (!isStr(n.content.terminal) || !n.content.terminal) { bad = true; return; }
            mine.push(n.content.terminal);
          }
        }
        if (n.children !== undefined) {
          if (!Array.isArray(n.children)) { bad = true; return; }
          for (const c of n.children) walk(c, depth + 1);
        }
      };
      walk(tab.root, 0);
      if (bad) return { ok: false };
      for (const a of mine) {
        refs.add(a);
        if (!byTerminal.has(a)) byTerminal.set(a, []);
        byTerminal.get(a).push({ space: s.id, tab: tab.id, refs: mine.length, tabsInSpace: s.tabs.length });
      }
    }
  }
  return { ok: true, present: true, byTerminal, refs };
}

export function freshState(coreId, generation, thresholdMs) {
  return { schema: SCHEMA, coreId, generation, thresholdMs, lastMs: null, terms: {}, archived: {} };
}

// The archive key of one terminal incarnation.
export const incarnation = (address, createdMs) => `${address}-${createdMs}`;

// Accepts only a state this version wrote; anything else is "malformed".
export function parseState(text) {
  let s;
  try { s = JSON.parse(text); } catch { return null; }
  if (!isObj(s) || s.schema !== SCHEMA || !isStr(s.coreId) || !Number.isInteger(s.generation) ||
    !Number.isFinite(s.thresholdMs) || !(s.lastMs === null || Number.isFinite(s.lastMs)) || !isObj(s.terms) ||
    !isObj(s.archived)) return null;
  for (const v of Object.values(s.archived)) if (v !== "complete" && v !== "incomplete") return null;
  for (const e of Object.values(s.terms))
    if (!isObj(e) || !Number.isInteger(e.c) || !isStr(e.fp) || !Number.isFinite(e.since)) return null;
  return s;
}

const TERMINAL_BLOCKERS = ["pending", "pinned", "opted-out", "agent", "process", "not-shell", "children", "children-unknown", "descendants", "screen-unread"];

// The terminal-level blockers of one live terminal (shared with `check`).
export function liveBlockers(t, { screen, kids, descendants }) {
  const b = [];
  if (t.pending) b.push("pending");
  if (t.pinned) b.push("pinned");
  if (t.optedOut) b.push("opted-out");
  if (t.status !== null || t.reported || t.template !== null) b.push("agent");
  if (!t.pending && t.fgPid !== t.pid) b.push("process");
  if (!t.fgShell || !t.argvShell) b.push("not-shell");
  if (kids === true) b.push("children");
  else if (kids !== false) b.push("children-unknown");
  if (descendants) b.push("descendants");
  if (screen == null) b.push("screen-unread");
  return b;
}

// Topology blockers and the tab, for one live terminal.
export function placeBlockers(topo, address) {
  if (!topo.ok) return { tab: null, blockers: ["app-unknown"] };
  const places = topo.byTerminal.get(address) ?? [];
  if (places.length === 0) return { tab: null, blockers: ["no-app-tab"] };
  if (places.length > 1) return { tab: null, blockers: ["multi-tab"] };
  const tab = places[0];
  const b = [];
  if (tab.refs > 1) b.push("multi-pane");
  if (tab.tabsInSpace < 2) b.push("last-tab");
  return { tab, blockers: b };
}

// What a live terminal's App placement means for eligibility: its space,
// tab and layout blockers, not counts that don't change eligibility.
export const placeKey = (place) => (place ? [place.tab?.space ?? null, place.tab?.tab ?? null, place.blockers] : null);

// The fingerprint an observation is compared by (shared with `check`). For a
// live terminal it includes the placement, so a clock never banks time from
// before a layout protection lifted or the terminal moved.
export const fingerprint = (t, screen, kids, place = null) => hash(t.facts, screen ?? null, kids ?? null, placeKey(place));

// One observation step. obs:
//   {ok: false, reason}                       a failed or untrustworthy read: every clock restarts
//   {ok: true, coreId, generation, terminals: [raw], topo, screens: Map, kids: Map}
// Returns {state, report}. `report` holds ids and numbers only.
export function step(prev, obs, now, cfg) {
  const { thresholdMs, intervalMs } = cfg;
  const resets = [];
  let state = prev;
  if (!obs.ok) {
    const s = prev ? { ...prev, terms: {}, lastMs: null } : null; // archive bookkeeping survives
    return { state: s, report: { ok: false, reason: obs.reason, observedMs: now, resets: ["failed-read"] } };
  }
  if (!state) { state = freshState(obs.coreId, obs.generation, thresholdMs); resets.push("fresh"); }
  else if (state.coreId !== obs.coreId || state.generation !== obs.generation) {
    state = freshState(obs.coreId, obs.generation, thresholdMs); resets.push("core-identity");
  }
  let restartAll = false;
  if (state.lastMs === null) restartAll = true;
  else if (now < state.lastMs) { restartAll = true; resets.push("clock-backwards"); }
  else if (now - state.lastMs > maxGapMs(intervalMs)) { restartAll = true; resets.push("gap"); }
  if (thresholdMs < state.thresholdMs) { restartAll = true; resets.push("threshold-narrowed"); }

  const norm = [];
  for (const raw of obs.terminals) {
    const t = normTerminal(raw);
    if (!t) {
      // An unknown row makes the whole list untrustworthy (pins, parents).
      return step(prev, { ok: false, reason: "unknown-schema" }, now, cfg);
    }
    norm.push(t);
  }
  const seen = new Set();
  for (const t of norm) {
    if (seen.has(t.address)) return step(prev, { ok: false, reason: "duplicate-address" }, now, cfg);
    seen.add(t.address);
  }

  const childrenOf = new Map();
  for (const t of norm) if (t.parent && t.state === "live") childrenOf.set(t.parent, (childrenOf.get(t.parent) ?? 0) + 1);
  const parentsReferenced = new Set(norm.map((t) => t.parent).filter(Boolean));

  const terms = {};
  const live = [];
  const finished = [];
  let remote = 0;
  const topo = obs.topo ?? { ok: false };
  for (const t of norm) {
    if (!t.local) { remote++; continue; }
    const screen = t.state === "live" ? obs.screens?.get(t.address) : "finished";
    const kids = t.state === "live" ? obs.kids?.get(t.address) : false;
    const fp = fingerprint(t, screen, kids, t.state === "live" ? placeBlockers(topo, t.address) : null);
    const old = state.terms[t.address];
    // A pending row never continues a clock: only that row restarts.
    const unchanged = old && old.c === t.createdMs && old.fp === fp && screen != null && !t.pending && !restartAll;
    const since = unchanged ? old.since : now;
    terms[t.address] = { c: t.createdMs, fp, since };
    const idleMs = now - since;
    const row = { t, idleMs, since, fp, screen, kids };
    (t.state === "live" ? live : finished).push(row);
  }

  const candidates = [];
  let protectedCount = 0;
  // Clocks that would be settle-eligible once due: counted at any age, so a
  // week of accrual is visible before anything becomes a candidate.
  let accruing = 0;
  let maxElapsed = null;
  for (const { t, idleMs, since, fp, screen, kids } of live) {
    const b = liveBlockers(t, { screen, kids, descendants: !!childrenOf.get(t.address) });
    const { tab, blockers: tb } = placeBlockers(topo, t.address);
    if (b.some((x) => TERMINAL_BLOCKERS.includes(x))) protectedCount++;
    if (b.length === 0 && tb.length === 0) { accruing++; maxElapsed = Math.max(maxElapsed ?? 0, idleMs); }
    if (idleMs < thresholdMs) continue;
    const terminalOk = b.length === 0;
    candidates.push({
      terminal: t.address, created_ms: t.createdMs, pid: t.pid, fg_pid: t.fgPid, turn: t.turn, status_ms: t.statusMs,
      idle_since_ms: since, idle_ms: idleMs, token: fp.slice(0, 16),
      space: tab?.space ?? null, tab: tab?.tab ?? null,
      // Input state is never known on Core 0.1.23; it is listed, not hidden.
      input: "unknown",
      blockers: [...b, ...tb],
      terminal_ok: terminalOk,
      settle: terminalOk && tb.length === 0,
    });
  }
  candidates.sort((a, b) => b.idle_ms - a.idle_ms || (a.terminal < b.terminal ? -1 : 1));

  // Finished incarnations due for a local archive (never removal).
  const archivable = [];
  for (const { t, idleMs } of finished) {
    if (state.archived[incarnation(t.address, t.createdMs)]) continue;
    const b = [];
    if (t.pinned) b.push("pinned");
    if (t.optedOut) b.push("opted-out");
    if (t.keep) b.push("keep");
    if (t.autoRm) b.push("auto-rm");
    if (t.appLabeled) b.push("app-labeled");
    if (parentsReferenced.has(t.address)) b.push("parent");
    if (!topo.ok) b.push("app-unknown");
    else if (topo.refs.has(t.address)) b.push("app-tab");
    if (idleMs < thresholdMs) b.push("idle-short");
    if (b.length === 0) archivable.push({ terminal: t.address, created_ms: t.createdMs, finished_ms: t.finishedMs, idle_ms: idleMs });
  }
  archivable.sort((a, b) => b.idle_ms - a.idle_ms || (a.terminal < b.terminal ? -1 : 1));

  const next = { ...state, thresholdMs, lastMs: now, terms };
  return {
    state: next,
    report: {
      ok: true, observedMs: now, resets,
      counts: {
        terminals: norm.length, live: live.length, finished: finished.length, remote, protected: protectedCount,
        candidates: candidates.length, settleable: candidates.filter((c) => c.settle).length, archivable: archivable.length,
        pending: live.filter((r) => r.t.pending).length,
        // Live terminals whose screen wasn't read this pass (over the cap, or unreadable).
        unobserved_screens: live.filter((r) => r.screen == null).length,
      },
      app: !topo.ok ? "unknown" : topo.present ? "present" : "absent",
      accruing: { count: accruing, max_elapsed_ms: maxElapsed, nearest_ms: maxElapsed === null ? null : Math.max(0, thresholdMs - maxElapsed) },
      candidates, archivable,
    },
  };
}
