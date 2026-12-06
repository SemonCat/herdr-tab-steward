// Tab Steward panel logic, free of UI so it can be tested. The headless
// observer (bin/tab-steward.js) does all observing and keeps the clocks; this
// panel only reads its sanitized status and, at most once a minute, settles
// one tab (hides it; it keeps running) when the host's fresh `check` and the
// App both agree with the attestation. It never closes a tab and never kills
// a terminal.

export const SCAN_MS = 60_000;
export const HOUR = 3600_000;
const STATUS_SH = 'cat "${TAB_STEWARD_STATE_DIR:-$HOME/.local/state/tab-steward}/status.json" && date +%s';
const SLACK_MS = 60_000;
// The host-side recheck, through the standard launcher the install provides.
const CHECK_SH = 'exec "${TAB_STEWARD_BIN:-$HOME/.local/bin/tab-steward}" check "$@"';

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const hasPin = (labels) => isObj(labels) && Object.prototype.hasOwnProperty.call(labels, "herdr.pinned");
const word = (s) => (typeof s === "string" ? s : isObj(s) && typeof s.state === "string" ? s.state : null);
const parse = (t) => { try { return JSON.parse(t); } catch { return undefined; } };
const b64 = (b) => (typeof Buffer !== "undefined" ? Buffer.from(b, "base64").toString("utf8")
  : new TextDecoder().decode(Uint8Array.from(atob(b), (ch) => ch.charCodeAt(0))));
const safe = async (fn) => { try { return await fn(); } catch { return null; } };

// Reads one host's status through `hc exec` (here, or `--on <machine>`).
// Returns {status, hostNowMs} or {error}.
export async function readStatus(api, machine) {
  const args = ["exec", ...(machine ? ["--on", machine] : []), "--timeout", "10", "--", "sh", "-c", STATUS_SH];
  const r = await safe(() => api.hc(args));
  if (!r || r.code !== 0 || typeof r.stdout !== "string") return { error: "no-observer" };
  let out = r.stdout;
  const wrapped = parse(out.trim());
  if (isObj(wrapped) && typeof wrapped.stdout === "string") {
    if (wrapped.code !== 0) return { error: "no-observer" };
    out = b64(wrapped.stdout);
  }
  const lines = out.trim().split("\n");
  const secs = Number(lines.pop());
  const status = parse(lines.join("\n"));
  if (!Number.isFinite(secs) || !isObj(status) || status.kind !== "tab-steward-status" || status.schema !== 2) return { error: "unknown-status" };
  return { status, hostNowMs: secs * 1000 };
}

// Why a host's status can't be acted on, or null when it is current.
export function staleness(read) {
  if (read.error) return read.error;
  const s = read.status;
  if (s.ok !== true) return `observer-failed:${s.reason ?? "unknown"}`;
  if (!Number.isFinite(s.observed_ms) || !Number.isFinite(s.interval_ms)) return "unknown-status";
  const age = read.hostNowMs - s.observed_ms;
  if (age < -SLACK_MS || age > 2 * s.interval_ms + SLACK_MS) return "stale";
  if (!Array.isArray(s.candidates)) return "unknown-status";
  return null;
}

// The final App read: synchronous when the host API answers synchronously,
// so nothing can run between it and the command.
export function readAppNow(api) {
  const out = {};
  for (const k of ["spaces", "panes", "agents", "terminals", "focused"]) {
    try { out[k] = api[k](); } catch { out[k] = null; }
    if (out[k] && typeof out[k].then === "function") return null; // async API: refuse rather than act after an await
  }
  return out;
}

export async function readApp(api) {
  return {
    spaces: await safe(() => api.spaces()),
    panes: await safe(() => api.panes()),
    agents: await safe(() => api.agents()),
    terminals: await safe(() => api.terminals()),
    focused: await safe(() => api.focused()),
    machines: await safe(() => api.machines()),
  };
}

// The App facts a settle depends on, as one comparable string.
export function appView(app, tabId, address) {
  const space = (app.spaces ?? []).find((s) => (s?.tabs ?? []).some((t) => t?.id === tabId));
  return JSON.stringify({
    tabs: space ? space.tabs.map((t) => [t?.id, !!t?.settled, !!t?.active, t?.panes ?? null]) : null,
    panes: (app.panes ?? []).filter((p) => p?.tab === tabId || p?.terminal === address).map((p) => [p.pane, p.tab, p.terminal]).sort(),
    agents: (app.agents ?? []).filter((g) => g?.tab === tabId || g?.address === address).map((g) => [g.address, !!g.pinned, word(g.status), g.seq ?? null]),
    term: (app.terminals ?? []).filter((t) => t?.address === address).map((t) => [t.state ?? null, hasPin(t.labels), t.parent ?? null]),
    focus: app.focused ? [app.focused.tab ?? null, app.focused.terminal ?? null] : null,
  });
}

// App-side blockers for settling the tab that holds `address`. Returns
// {tab, blockers}; an empty list means the App agrees.
export function appBlockers(app, address) {
  const b = [];
  for (const k of ["spaces", "panes", "agents", "terminals"]) if (!Array.isArray(app[k])) return { tab: null, blockers: [`app-${k}-unknown`] };
  if (!isObj(app.focused)) return { tab: null, blockers: ["focus-unknown"] };
  const mine = app.panes.filter((p) => p?.terminal === address);
  if (mine.length !== 1) return { tab: null, blockers: [mine.length ? "multi-tab" : "no-app-tab"] };
  const tabId = mine[0].tab;
  const space = app.spaces.find((s) => Array.isArray(s?.tabs) && s.tabs.some((t) => t?.id === tabId));
  const tab = space?.tabs.find((t) => t?.id === tabId);
  if (!tab) return { tab: null, blockers: ["no-app-tab"] };
  if (app.panes.filter((p) => p?.tab === tabId).length !== 1 || (Number.isInteger(tab.panes) && tab.panes !== 1)) b.push("multi-pane");
  if (tab.settled) b.push("settled");
  if (tab.active) b.push("active");
  if (app.focused.tab === tabId || app.focused.terminal === address) b.push("focused");
  if (!space.tabs.some((t) => t?.id !== tabId && !t?.settled)) b.push("last-tab");
  if (app.agents.some((g) => g?.address === address || g?.tab === tabId)) b.push("agent");
  if (app.agents.some((g) => g?.pinned && (g.address === address || g.tab === tabId))) b.push("pinned");
  const row = app.terminals.find((t) => t?.address === address);
  if (hasPin(row?.labels)) b.push("pinned");
  if (app.terminals.some((t) => t?.parent === address && t?.state !== "finished")) b.push("descendants");
  return { tab: tabId, blockers: [...new Set(b)] };
}

// The terminal, re-read from Core now, must be the one the host attested.
export async function coreMatches(api, address, cand) {
  const r = await safe(() => api.hc(["get", address, "--json"]));
  if (!r || r.code !== 0) return "core-unread";
  const v = parse(r.stdout);
  const d = isObj(v?.terminal) ? v.terminal : v;
  if (!isObj(d)) return "core-unread";
  if (d.state !== "live" || d.created_ms !== cand.created_ms || d.pid !== cand.pid) return "identity-changed";
  if (d.foreground?.pid !== cand.fg_pid || d.foreground?.pid !== d.pid) return "process";
  if ((d.turn ?? 0) !== cand.turn || (d.status_ms ?? null) !== cand.status_ms || d.status != null) return "activity";
  if (hasPin(d.labels)) return "pinned";
  return null;
}

// Runs `tab-steward check` on the candidate's own host. null means it agrees.
export async function hostCheck(api, machine, cand) {
  const args = ["exec", ...(machine ? ["--on", machine] : []), "--timeout", "30", "--", "sh", "-c", CHECK_SH, "sh",
    "--terminal", cand.terminal, "--created", String(cand.created_ms), "--token", String(cand.token)];
  const r = await safe(() => api.hc(args));
  if (!r || typeof r.stdout !== "string") return "check-unavailable";
  let text = r.stdout;
  const wrapped = parse(text.trim());
  if (isObj(wrapped) && typeof wrapped.stdout === "string" && !("reasons" in wrapped)) text = b64(wrapped.stdout);
  const v = parse(text.trim());
  if (!isObj(v) || !Array.isArray(v.reasons)) return "check-unavailable";
  if (v.terminal !== cand.terminal || v.created_ms !== cand.created_ms) return "check-mismatch";
  if (v.ok !== true || v.reasons.length || r.code !== 0) return `host:${v.reasons[0] ?? "refused"}`;
  if (v.tab !== cand.tab || v.space !== cand.space) return "host:tab-changed";
  return null;
}

// The App's tab id in the host's terms: a remote tab may carry `machine/`.
const hostTab = (machine, tab) => (machine && typeof tab === "string" && tab.startsWith(`${machine}/`) ? tab.slice(machine.length + 1) : tab);

// One panel pass. hosts: [{machine: null|name}]. memory: {backoff: Map}.
// Returns {hosts: [...], rows: [...], action}.
export async function scan(api, { memory, now = Date.now() }) {
  const app0 = await readApp(api);
  const hosts = [{ machine: null }];
  if (Array.isArray(app0.machines)) for (const m of app0.machines) if (typeof m?.name === "string" && m.name && m.layout === "ready") hosts.push({ machine: m.name });
  const rows = [];
  for (const h of hosts) {
    const read = await readStatus(api, h.machine);
    h.stale = staleness(read);
    h.status = read.status ?? null;
    if (!h.status || h.stale === "unknown-status") continue;
    for (const c of Array.isArray(h.status.candidates) ? h.status.candidates : []) {
      if (!isObj(c) || typeof c.terminal !== "string" || c.terminal.includes("/")) continue;
      const address = h.machine ? `${h.machine}/${c.terminal}` : c.terminal;
      const { tab, blockers: ab } = appBlockers(app0, address);
      // Every host blocker counts, local or remote, and both sides must name the same tab.
      const blockers = [...(Array.isArray(c.blockers) ? c.blockers : ["unknown"]), ...ab];
      if (c.settle !== true && !blockers.length) blockers.push("not-settleable");
      if (tab && hostTab(h.machine, tab) !== c.tab) blockers.push("host-tab-mismatch");
      if (h.stale) blockers.push(h.stale);
      const ready = c.terminal_ok === true && c.settle === true && blockers.length === 0;
      rows.push({ host: h, cand: c, address, tab, idleMs: Number(c.idle_ms) || 0, blockers: [...new Set(blockers)], ready });
    }
  }
  rows.sort((a, b) => b.idleMs - a.idleMs || (a.address < b.address ? -1 : 1));

  let action = null;
  const tick = (memory.tick = (memory.tick ?? 0) + 1);
  for (const r of rows) {
    if (!r.ready) continue;
    const bo = memory.backoff.get(r.address);
    if (bo && tick < bo.until) continue;
    // Fresh again, right before acting: Core identity and activity, the
    // host's own recheck (children, screen, topology), then the App, read
    // last and synchronously.
    const why = (await coreMatches(api, r.address, r.cand)) ?? (await hostCheck(api, r.host.machine, r.cand));
    if (why) { r.blockers.push(why); r.ready = false; continue; }
    const app1 = readAppNow(api);
    if (!app1) { r.blockers.push("app-async"); r.ready = false; continue; }
    const again = appBlockers(app1, r.address);
    if (again.tab !== r.tab || again.blockers.length || appView(app1, r.tab, r.address) !== appView(app0, r.tab, r.address)) {
      r.blockers.push("app-changed"); r.ready = false; continue;
    }
    const n = (bo?.n ?? 0) + 1;
    memory.backoff.set(r.address, { n, until: tick + Math.min(64, 2 ** n) });
    let res;
    try { res = await api.run("tab.settle", { id: r.tab }); } catch { res = { error: "run-failed" }; }
    // Only an explicit, error-free answer counts as accepted; nothing here verifies the effect.
    const accepted = isObj(res) && !res.error && res.ok !== false;
    action = { kind: "settle", address: r.address, tab: r.tab, ok: accepted };
    break;
  }
  for (const k of [...memory.backoff.keys()]) if (!rows.some((r) => r.address === k && r.ready)) memory.backoff.delete(k);
  return { hosts, rows, action, at: now };
}
