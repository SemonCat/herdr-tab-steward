// Tab Steward policy: pure functions, no Herdr imports, no I/O.
// Every decision here is made from a normalized snapshot (see adapter.js)
// and the persisted observation state. Nothing in this file acts.

export const HOUR = 3600 * 1000;
// The idle threshold. Callers may raise it, never lower it.
export const MIN_IDLE_MS = 72 * HOUR;
export const SCAN_MS = 60 * 1000;
// A gap longer than this between successful scans resets every tab (~2.5 scans).
export const MAX_GAP_MS = 150 * 1000;
export const STATE_VERSION = 1;
export const SHELLS = new Set(["bash", "zsh", "fish", "sh", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "elvish", "xonsh", "pwsh"]);
const IDLE_STATUSES = new Set([null, undefined, "", "idle"]);

export function idleThreshold(requested) {
  const n = Number(requested);
  return Number.isFinite(n) && n > MIN_IDLE_MS ? n : MIN_IDLE_MS;
}

// Small, salted, non-cryptographic 53-bit hash (two mixed 32-bit lanes).
// Used only to compare values over time without storing them.
export function opaque(salt, text) {
  const s = `${salt}\u0000${text}`;
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function freshState(now, salt) {
  return { version: STATE_VERSION, salt, lastScan: null, lease: null, tabs: {} };
}

// Accept only a state we fully understand; anything else is treated as absent.
export function parseState(text) {
  if (typeof text !== "string" || text.trim() === "") return { state: null, problem: "missing" };
  let v;
  try { v = JSON.parse(text); } catch { return { state: null, problem: "malformed" }; }
  if (!v || typeof v !== "object" || v.version !== STATE_VERSION || typeof v.salt !== "string" ||
      !v.tabs || typeof v.tabs !== "object" || Array.isArray(v.tabs) ||
      !(v.lastScan === null || Number.isFinite(v.lastScan))) {
    return { state: null, problem: "malformed" };
  }
  for (const [id, r] of Object.entries(v.tabs)) {
    if (!r || typeof r !== "object" || !Number.isFinite(r.first) || !Number.isFinite(r.last) ||
        r.first > r.last || typeof r.sig !== "string") delete v.tabs[id];
  }
  if (v.lease && (typeof v.lease.owner !== "string" || !Number.isFinite(v.lease.until))) v.lease = null;
  return { state: v, problem: null };
}

export function serializeState(state) {
  return JSON.stringify(state, null, 1) + "\n";
}

// One copy observes at a time. Another live owner makes this copy passive.
export function leaseHeldByOther(state, owner, now) {
  const l = state?.lease;
  return !!(l && l.owner !== owner && l.until > now);
}

// Per-tab facts the policy needs, derived from one snapshot.
export function describeTab(snap, space, tab) {
  const protections = [];
  const activity = [];
  const incomplete = [];
  const terms = [];
  const local = !space.machine;

  if (!space.complete) incomplete.push("space-roster-incomplete");
  if (space.tabs.length <= 1) protections.push("last-tab");

  const paneTerms = tab.panes.map((p) => p.terminal).filter((t) => typeof t === "string");
  const modPanes = tab.panes.filter((p) => p.terminal == null).length;
  if (tab.panes.length !== tab.paneCount) incomplete.push("pane-count-mismatch");

  // Terminals that belong here: the panes' own, plus anything labelled for this tab.
  const members = new Set(paneTerms);
  for (const t of snap.terminals.values()) if (t.tab === tab.id) members.add(t.address);
  // Descendants (sub-agents) of members, followed to closure.
  let grew = true;
  const descendants = new Set();
  while (grew) {
    grew = false;
    for (const t of snap.terminals.values()) {
      if (t.parent && (members.has(t.parent) || descendants.has(t.parent)) && !members.has(t.address) && !descendants.has(t.address)) {
        descendants.add(t.address); grew = true;
      }
    }
  }
  for (const a of members) if (!paneTerms.includes(a)) descendants.add(a);
  if (descendants.size) protections.push("has-descendants");

  for (const a of [...members, ...descendants].sort()) {
    const t = snap.terminals.get(a);
    if (!t) { incomplete.push("terminal-unknown"); continue; }
    if (t.parent && !snap.terminals.has(t.parent)) protections.push("parent-unknown");
    if (t.pinned) protections.push("pinned");
    if (t.state !== "live") incomplete.push("terminal-not-live");
    if (!IDLE_STATUSES.has(t.status)) activity.push(`terminal-${t.status}`);
    if (local && !t.proc) incomplete.push("process-unavailable");
    terms.push(t);
  }

  const agents = snap.agents.filter((g) => g.tab === tab.id || members.has(g.address) || descendants.has(g.address));
  for (const g of agents) {
    if (g.pinned) protections.push("pinned");
    if (g.focused) activity.push("agent-focused");
    if (!IDLE_STATUSES.has(g.status)) activity.push(`agent-${g.status}`);
  }
  if (!IDLE_STATUSES.has(tab.status)) activity.push(`tab-${tab.status}`);
  if (snap.focusedTab === tab.id) activity.push("focused");
  if (tab.active && space.active) activity.push("shown");

  const kind = agents.length || terms.some((t) => t.reported) ? "agent" : modPanes && !paneTerms.length ? "mod" : "shell";

  // Everything whose change means "something happened here". Old timestamps
  // enter only as change detectors, never as credit toward the threshold.
  const salt = snap.salt;
  const parts = [
    `s:${space.id}`, `m:${space.machine ?? ""}`, `p:${tab.paneCount}`,
    `panes:${tab.panes.map((p) => `${p.pane}=${p.terminal ?? "mod"}`).join(",")}`,
    `chg:${tab.changedAt ?? ""}`, `prot:${[...new Set(protections)].sort().join(",")}`,
  ];
  for (const t of terms) {
    parts.push(`t:${t.address}|${t.createdMs ?? ""}|${t.parent ?? ""}|${t.statusMs ?? ""}|${t.turn ?? ""}|${t.reported ? 1 : 0}`);
    if (t.proc) parts.push(`proc:${t.address}|${t.proc.pid}|${t.proc.fgPid ?? ""}|${t.proc.fgName ?? ""}`);
    const scr = snap.screens.get(t.address);
    if (scr) parts.push(`scr:${t.address}|${scr.hash}`);
    if (snap.children.has(t.address)) parts.push(`kids:${t.address}|${snap.children.get(t.address)}`);
  }
  for (const g of agents.slice().sort((a, b) => (a.address < b.address ? -1 : 1))) {
    parts.push(`a:${g.address}|${g.seq ?? ""}|${g.since ?? ""}`);
  }

  return {
    id: tab.id, spaceId: space.id, name: tab.name, spaceName: space.name, settled: !!tab.settled,
    local, kind, protections: [...new Set(protections)], activity: [...new Set(activity)],
    incomplete: [...new Set(incomplete)], members: [...members], descendants: [...descendants],
    paneTerms, modPanes, sig: opaque(salt, parts.join("\n")),
  };
}

// Advance observation state by one successful snapshot. Returns new state and rows.
export function observe(prev, snap, now, opts = {}) {
  const threshold = idleThreshold(opts.thresholdMs);
  const state = { ...prev, tabs: { ...prev.tabs } };
  let globalReset = null;
  if (state.lastScan != null && now < state.lastScan) globalReset = "clock-backwards";
  else if (state.lastScan != null && now - state.lastScan > MAX_GAP_MS) globalReset = "observation-gap";
  if (globalReset) state.tabs = {};

  const rows = [];
  const seen = new Set();
  for (const space of snap.spaces) {
    for (const tab of space.tabs) {
      const d = describeTab({ ...snap, salt: state.salt }, space, tab);
      seen.add(tab.id);
      const old = state.tabs[tab.id];
      let reason = null;
      if (d.incomplete.length) reason = d.incomplete[0];
      else if (d.activity.length) reason = d.activity[0];
      else if (!old) reason = globalReset ?? "first-seen";
      else if (now < old.last) reason = "clock-backwards";
      else if (now - old.last > MAX_GAP_MS) reason = "observation-gap";
      else if (old.sig !== d.sig) reason = "changed";
      const rec = reason ? { first: now, last: now, sig: d.sig, reset: reason } : { ...old, last: now };
      state.tabs[tab.id] = rec;
      const idleMs = rec.last - rec.first;
      rows.push({ ...d, idleMs, reset: rec.reset, candidate: idleMs >= threshold && !d.protections.length && !reason });
    }
  }
  for (const id of Object.keys(state.tabs)) if (!seen.has(id)) delete state.tabs[id];
  state.lastScan = now;
  return { state, rows, globalReset };
}

// Whether a candidate may be offered a real close, and if not, why.
// Deliberately narrow: a local, single-pane, plain interactive shell with
// nothing running under it and a clean prompt on a screen unchanged for 72h.
export function closeBlockers(snap, row) {
  const out = [];
  if (!row.candidate) out.push("not-a-candidate");
  if (!row.local) out.push("remote");
  if (row.kind !== "shell") out.push(row.kind === "agent" ? "agent" : "not-a-shell");
  if (row.paneTerms.length !== 1 || row.modPanes) out.push("not-single-pane");
  if (row.descendants.length) out.push("has-descendants");
  const addr = row.paneTerms[0];
  const t = addr && snap.terminals.get(addr);
  if (!t) { out.push("terminal-unknown"); return out; }
  if (addr.includes("/")) out.push("remote");
  if (t.reported || t.status != null) out.push("reports-status");
  if (!t.proc || !Number.isInteger(t.proc.pid)) out.push("process-unknown");
  else {
    if (t.proc.fgPid !== t.proc.pid) out.push("foreground-job");
    if (!SHELLS.has(t.proc.fgName)) out.push("not-a-plain-shell");
  }
  const kids = snap.children.get(addr);
  if (kids !== false) out.push(kids === true ? "child-processes" : "children-unknown");
  const scr = snap.screens.get(addr);
  if (!scr) out.push("screen-unread");
  else if (!scr.clean) out.push("prompt-not-clean");
  return [...new Set(out)];
}

// A conservative "empty prompt" test on the last non-blank screen line:
// it must end in a common prompt sigil with nothing typed after it.
export function promptLooksClean(text) {
  if (typeof text !== "string") return false;
  const lines = text.replace(/\r/g, "").split("\n").map((l) => l.replace(/\s+$/, ""));
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (!lines.length) return false;
  const last = lines[lines.length - 1];
  return /[$%#>❯»λ]$/.test(last) && last.length <= 200;
}

// Re-evaluate one tab against a fresh snapshot right before an action.
export function recheck(state, freshSnap, tabId, action, now, opts = {}) {
  const threshold = idleThreshold(opts.thresholdMs);
  const rec = state?.tabs?.[tabId];
  if (!rec) return { ok: false, why: "no-observation" };
  if (now < rec.last || now - rec.last > MAX_GAP_MS) return { ok: false, why: "observation-stale" };
  if (rec.last - rec.first < threshold) return { ok: false, why: "under-threshold" };
  const space = freshSnap.spaces.find((s) => s.tabs.some((t) => t.id === tabId));
  if (!space) return { ok: false, why: "tab-gone" };
  if (!space.complete) return { ok: false, why: "space-roster-incomplete" };
  const tab = space.tabs.find((t) => t.id === tabId);
  const d = describeTab({ ...freshSnap, salt: state.salt }, space, tab);
  if (d.incomplete.length) return { ok: false, why: d.incomplete[0] };
  if (d.activity.length) return { ok: false, why: d.activity[0] };
  if (d.protections.length) return { ok: false, why: d.protections[0] };
  if (d.sig !== rec.sig) return { ok: false, why: "changed" };
  if (action === "close") {
    if (space.tabs.length < 2) return { ok: false, why: "last-tab" };
    const blockers = closeBlockers(freshSnap, { ...d, candidate: true, idleMs: rec.last - rec.first });
    if (blockers.length) return { ok: false, why: blockers[0] };
  } else if (action === "settle") {
    if (tab.settled) return { ok: false, why: "already-settled" };
  } else return { ok: false, why: "unknown-action" };
  return { ok: true, why: null };
}
