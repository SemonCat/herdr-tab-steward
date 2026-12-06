// Tab Steward policy: pure functions, no Herdr imports, no I/O.
// Every decision here is made from a normalized snapshot (see adapter.js)
// and the persisted observation state. Nothing in this file acts.

export const HOUR = 3600 * 1000;
// Observed-idle threshold: configurable from 1 hour to 30 days, default one
// week (the middle of desktop Safari's 1 day / 1 week / 1 month tab choices;
// terminal processes are more fragile than web pages).
export const DEFAULT_IDLE_HOURS = 168;
export const MIN_IDLE_HOURS = 1;
export const MAX_IDLE_HOURS = 720;
export const DEFAULT_IDLE_MS = DEFAULT_IDLE_HOURS * HOUR;
export const SCAN_MS = 60 * 1000;
// A gap longer than this between successful scans resets every tab (~2.5 scans).
export const MAX_GAP_MS = 150 * 1000;
// A single pass slower than this is discarded: its data is too old to act on.
export const MAX_PASS_MS = 30 * 1000;
export const STATE_VERSION = 1;
const IDLE_STATUSES = new Set([null, undefined, "", "idle"]);

// Hours from props -> milliseconds, clamped to [1h, 720h]; anything not a finite number -> default.
export function idleHoursToMs(hours, fallbackHours = DEFAULT_IDLE_HOURS) {
  const n = typeof hours === "number" ? hours : typeof hours === "string" && hours.trim() !== "" ? Number(hours) : NaN;
  const h = Number.isFinite(n) ? Math.min(MAX_IDLE_HOURS, Math.max(MIN_IDLE_HOURS, n)) : fallbackHours;
  return Math.round(h * HOUR);
}
// Milliseconds -> milliseconds, same bounds (for callers that already hold ms).
export function idleThreshold(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return DEFAULT_IDLE_MS;
  return Math.min(MAX_IDLE_HOURS * HOUR, Math.max(MIN_IDLE_HOURS * HOUR, n));
}

// Interactive shells a closable terminal may run as its root.
export const SHELLS = new Set(["bash", "zsh", "fish", "sh", "dash", "ksh", "mksh", "tcsh", "csh"]);
// "/bin/zsh" -> "zsh", "-bash" (login shell) -> "bash".
export function programName(argv0) {
  if (typeof argv0 !== "string" || argv0 === "") return null;
  const base = argv0.slice(argv0.lastIndexOf("/") + 1).replace(/^-/, "");
  return base || null;
}
// The legacy per-terminal markers (Core labels). `herdr.disposable=1` is what
// a legacy ("labeled") arm closes; any other present value is an explicit
// opt-out that every arm respects.
export const DISPOSABLE_LABEL = "herdr.disposable";
export const DISPOSABLE_VALUE = "1";
export const PROMPT_LABEL = "herdr.disposable.prompt";
// Optional input evidence: the exact text of the terminal's prompt line with
// nothing typed. Never needed for eligibility or the countdown; without it
// only the final close is held back with "input-unproven" (closeBlockers).
export const IDLE_PROMPT_LABEL = "herdr.idle.prompt";
// Close scopes. "labeled" is the legacy arm (`autoClose: true`, old hand
// arms): only terminals labelled herdr.disposable=1, with the old countdown
// that runs only while every gate holds. "unpinned" (`autoClose: "unpinned"`,
// new hand arms): every tab counts down unless exempt.
export const SCOPES = ["labeled", "unpinned"];
// Under "unpinned", these stop a tab's close countdown altogether while they
// hold; when they lift, the countdown starts over from zero. Everything else
// is checked only when the countdown has run out and again, fresh, at action time.
export const COUNTDOWN_EXEMPT = ["pinned", "last-tab", "last-visible-tab"];
// The only final exception an armed pass may answer with a reversible settle
// instead of a close: an otherwise closable local shell whose input state the
// platform can't show. A suspected draft or any workload gets nothing.
export const SETTLE_INSTEAD = "input-unproven";
// Saved "unpinned" close clocks carry this tag with their arm, so they never
// match a legacy arm's clocks (or the interim builds' untagged-scope ones).
// Legacy "labeled" arms keep the bare arm signature, as before.
export const COUNTDOWN_TAG = "cd2|unpinned";

// From one terminal's labels: an explicit opt-out (a disposable label present
// with any value but "1"), the legacy designation, and the prompt evidence.
// A legacy prompt counts only beside its designation, so removing
// herdr.disposable never promotes a terminal to a close.
export function opted(labels) {
  return !!labels && typeof labels === "object" && Object.prototype.hasOwnProperty.call(labels, DISPOSABLE_LABEL) &&
    labels[DISPOSABLE_LABEL] !== DISPOSABLE_VALUE;
}
export function designated(labels) {
  return !!labels && typeof labels === "object" && labels[DISPOSABLE_LABEL] === DISPOSABLE_VALUE;
}
export function promptEvidence(labels) {
  if (!labels || typeof labels !== "object") return null;
  if (typeof labels[IDLE_PROMPT_LABEL] === "string") return labels[IDLE_PROMPT_LABEL];
  return designated(labels) && typeof labels[PROMPT_LABEL] === "string" ? labels[PROMPT_LABEL] : null;
}

// True only when the last non-blank line of `text`, with trailing spaces
// removed, equals `prompt` (trailing spaces removed) exactly.
export function promptMatches(text, prompt) {
  if (typeof text !== "string" || typeof prompt !== "string") return false;
  const want = prompt.replace(/\s+$/, "");
  if (!want) return false;
  const lines = text.replace(/\r/g, "").split("\n").map((l) => l.replace(/\s+$/, ""));
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.length > 0 && lines[lines.length - 1] === want;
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

export function freshState(_now, salt) {
  return { version: STATE_VERSION, salt, lastScan: null, lease: null, thresholdMs: null, armSig: null, closeTried: {}, tabs: {} };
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
        r.first > r.last || typeof r.sig !== "string") { delete v.tabs[id]; continue; }
    if (r.closeFirst != null && !(Number.isFinite(r.closeFirst) && r.closeFirst >= r.first && r.closeFirst <= r.last)) delete r.closeFirst;
  }
  if (!Number.isFinite(v.thresholdMs)) v.thresholdMs = null;
  // Which arm the saved close clocks belong to; anything else means "not this one".
  if (typeof v.armSig !== "string") v.armSig = null;
  // Close attempts already reserved for a tab id: { <tab id>: <epoch ms> }.
  // Outlives clock resets and arm changes on purpose; a lost or unreadable
  // entry must suppress a close, never permit one.
  const tried = v.closeTried;
  v.closeTried = {};
  if (tried && typeof tried === "object" && !Array.isArray(tried)) {
    for (const [id, ms] of Object.entries(tried)) if (Number.isFinite(ms)) v.closeTried[id] = ms;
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
//   protections: never a candidate
//   incomplete:  this sample can't be trusted for this tab; the clock restarts
//   activity:    something is happening; the clock restarts
//   reviewOnly:  may be listed, never acted on (details the platform can't give)
export function describeTab(snap, space, tab) {
  const protections = [];
  const activity = [];
  const incomplete = [];
  const reviewOnly = [];
  const terms = [];
  const local = !space.machine;
  let optOut = false;

  if (!space.complete) incomplete.push("space-roster-incomplete");
  if (space.tabs.length <= 1) protections.push("last-tab");
  if (!space.tabs.some((t) => t.id !== tab.id && !t.settled)) protections.push("last-visible-tab");
  if (!local) reviewOnly.push("remote");
  if (snap.inventoryGaps.has(space.machine ?? "")) reviewOnly.push("inventory-incomplete");

  const paneTerms = tab.panes.map((p) => p.terminal).filter((t) => typeof t === "string");
  const modPanes = tab.panes.filter((p) => p.terminal == null).length;
  if (tab.panes.length !== tab.paneCount) incomplete.push("pane-count-mismatch");

  // Terminals that belong here, by exact mapping only: the panes' own, plus
  // anything whose herdr.tab label names this exact tab id.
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
    if (t.detail === "inconsistent") incomplete.push("details-inconsistent");
    if (t.detail === "missing") reviewOnly.push("details-unavailable");
    if (t.parent && !snap.terminals.has(t.parent)) protections.push("parent-unknown");
    if (t.pinned) protections.push("pinned");
    if (t.optOut) optOut = true;
    if (t.state !== "live") incomplete.push("terminal-not-live");
    if (!IDLE_STATUSES.has(t.status)) activity.push(`terminal-${t.status}`);
    terms.push(t);
  }
  for (const a of paneTerms) if (!snap.screens.has(a)) incomplete.push("screen-unread");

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
  const parts = [
    `s:${space.id}`, `m:${space.machine ?? ""}`, `p:${tab.paneCount}`,
    `panes:${tab.panes.map((p) => `${p.pane}=${p.terminal ?? "mod"}`).join(",")}`,
    `chg:${tab.changedAt ?? ""}`, `prot:${[...new Set(protections)].sort().join(",")}`,
    `ro:${[...new Set(reviewOnly)].sort().join(",")}`,
  ];
  for (const t of terms) {
    parts.push(`t:${t.address}|${t.createdMs ?? ""}|${t.parent ?? ""}|${t.statusMs ?? ""}|${t.turn ?? ""}|${t.reported ? 1 : 0}|${t.detail}`);
    if (t.proc) parts.push(`proc:${t.address}|${t.proc.pid}|${t.proc.fgPid ?? ""}|${t.proc.fgName ?? ""}`);
    const scr = snap.screens.get(t.address);
    if (scr) parts.push(`scr:${t.address}|${scr}`);
    if (snap.children?.has(t.address)) parts.push(`kids:${t.address}|${snap.children.get(t.address)}`);
    if (snap.prompts?.has(t.address)) parts.push(`prompt:${t.address}|${snap.prompts.get(t.address)}`);
  }
  for (const g of agents.slice().sort((a, b) => (a.address < b.address ? -1 : 1))) {
    parts.push(`a:${g.address}|${g.seq ?? ""}|${g.since ?? ""}`);
  }

  return {
    id: tab.id, spaceId: space.id, name: tab.name, spaceName: space.name, settled: !!tab.settled,
    // optOut is not a protection: settling by hand or in Auto-settle mode is
    // unaffected. It only keeps auto-close (and its settle-instead) away.
    local, kind, optOut, protections: [...new Set(protections)], activity: [...new Set(activity)],
    incomplete: [...new Set(incomplete)], reviewOnly: [...new Set(reviewOnly)],
    members: [...members], descendants: [...descendants],
    paneTerms, modPanes, sig: opaque(snap.salt, parts.join("\n")),
  };
}

// Advance observation state by one successful snapshot taken at `now`.
export function observe(prev, snap, now, opts = {}) {
  const threshold = idleThreshold(opts.thresholdMs);
  // closeTried is carried over deliberately: a reset of the observation clocks
  // must not hand a tab a second close attempt.
  const state = { ...prev, tabs: { ...prev.tabs }, closeTried: { ...prev.closeTried } };
  let globalReset = null;
  if (state.lastScan != null && now < state.lastScan) globalReset = "clock-backwards";
  else if (state.lastScan != null && now - state.lastScan > MAX_GAP_MS) globalReset = "observation-gap";
  // A smaller threshold (or one we can't verify) must not inherit time observed under another policy.
  else if (Object.keys(state.tabs).length && !(Number.isFinite(state.thresholdMs) && threshold >= state.thresholdMs)) globalReset = "threshold-narrowed";
  if (globalReset) state.tabs = {};
  state.thresholdMs = threshold;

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
      const candidate = idleMs >= threshold && !d.protections.length && !reason;
      rows.push({ ...d, idleMs, reset: rec.reset, candidate, actionable: candidate && !d.reviewOnly.length });
    }
  }
  for (const id of Object.keys(state.tabs)) if (!seen.has(id)) delete state.tabs[id];
  // A reservation is scoped to a tab that still exists. Once the tab is gone
  // (the close worked, or someone closed it), the entry goes with it, so a
  // later tab that happens to reuse the id starts clean.
  for (const id of Object.keys(state.closeTried)) if (!seen.has(id)) delete state.closeTried[id];
  state.lastScan = now;
  return { state, rows, globalReset };
}

// Why a row can't be settled right now, or null if it can.
export function settleBlocker(row) {
  if (!row) return "tab-gone";
  if (row.settled) return "already-settled";
  if (row.actionable) return null;
  if (row.protections.length) return row.protections[0];
  if (!row.candidate) return row.idleMs === 0 && row.reset ? row.reset : "under-threshold";
  return row.reviewOnly[0] ?? "review-only";
}

// Why a counted-down tab may not be closed after all, from one snapshot. These
// are final exceptions, not eligibility: the countdown runs regardless (unless
// exempt), and the reason is shown. Empty means every gate holds; closing also
// needs a candidate whose close clock (armed time) reached the threshold, and
// the adapter re-proves each gate fresh. Under the legacy "labeled" scope the
// root must also carry herdr.disposable=1.
export function closeBlockers(snap, row, scope = "labeled") {
  const out = [];
  if (row.optOut) out.push("opted-out");
  // Not "is a candidate yet": the close clock may run alongside the idle clock.
  if (row.protections.length) out.push(row.protections[0]);
  if (row.reviewOnly.length) out.push(row.reviewOnly[0]);
  if (!row.local) out.push("remote");
  if (row.kind !== "shell") out.push(row.kind === "agent" ? "agent" : "not-a-shell");
  if (row.paneTerms.length !== 1 || row.modPanes) out.push("not-single-pane");
  if (row.members.length !== 1 || row.descendants.length) out.push("other-terminals");
  const addr = row.paneTerms[0];
  const t = addr ? snap.terminals.get(addr) : null;
  if (!t || addr.includes("/")) { out.push("terminal-unverified"); return [...new Set(out)]; }
  if (t.detail !== "ok" || t.state !== "live" || !t.proc) out.push("terminal-unverified");
  if (scope !== "unpinned" && !t.disposable) out.push("not-designated");
  if (t.pinned) out.push("pinned");
  if (t.reported || t.status != null) out.push("reports-status");
  if (t.proc) {
    if (t.proc.fgPid !== t.proc.pid) out.push("foreground-job");
    if (!SHELLS.has(t.proc.fgName) || programName(t.proc.argv0) !== t.proc.fgName) out.push("not-a-plain-shell");
  }
  // Designated roots are probed (and fingerprinted) on every pass, as
  // before; other plain shells only while an "unpinned" arm asks for it.
  const kids = snap.children?.has(addr) ? snap.children.get(addr) : snap.probed?.get(addr);
  if (kids !== false) out.push(kids === true ? "child-processes" : "children-unknown");
  // Herdr exposes no draft, cursor or last-key fact, and a bare prompt sigil
  // proves nothing. Only an exact declared prompt line counts as evidence.
  if (t.promptLabel == null) out.push("input-unproven");
  else if (snap.prompts?.get(addr) !== true) out.push("prompt-mismatch");
  return [...new Set(out)];
}

// Why a row's close countdown does not run at all under "unpinned", or null
// if it runs: a pin, the last (or last unsettled) tab, an explicit opt-out,
// or a close already attempted. Every other tab counts down, and its final
// exceptions are shown, not hidden. While exempt the clock is dropped, so
// lifting an exemption starts a full new countdown.
export function countdownExempt(row, closeTried) {
  const p = COUNTDOWN_EXEMPT.find((x) => row.protections.includes(x));
  if (p) return p;
  if (row.optOut) return "opted-out";
  if (closeTried?.[row.id] != null) return "close-attempted";
  return null;
}

// Fair, deterministic order among rows already filtered to eligible ones:
// longest countdown first, then longest idle, then tab id.
export function byCountdown(a, b) {
  return (b.closeIdleMs - a.closeIdleMs) || (b.idleMs - a.idleMs) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
