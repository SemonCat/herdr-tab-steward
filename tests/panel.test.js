// The App panel's settle gate, against a synthetic App and host status.
import { test } from "node:test";
import assert from "node:assert/strict";
import { scan, staleness } from "../mods/tab-steward/panel.js";

const NOW = Date.UTC(2030, 0, 2);

function cand(terminal, extra = {}) {
  return { terminal, created_ms: 1101, pid: 101, fg_pid: 101, turn: 0, status_ms: null, idle_ms: 200 * 3600_000, token: "abcdef0123456789",
    space: "s1", tab: "a", input: "unknown", blockers: [], terminal_ok: true, settle: true, ...extra };
}

function world(over = {}) {
  const w = {
    status: { local: { schema: 2, kind: "tab-steward-status", ok: true, observed_ms: NOW - 30_000, interval_ms: 60_000, threshold_ms: 168 * 3600_000,
      counts: { live: 2, candidates: 1 }, archive: { total: 0, incomplete: 0 }, candidates: [cand("t1")] } },
    hostNow: NOW,
    spaces: [{ id: "s1", tabs: [{ id: "a", panes: 1, settled: false, active: false }, { id: "b", panes: 1, settled: false, active: true }] }],
    panes: [{ pane: "p1", tab: "a", terminal: "t1" }, { pane: "p2", tab: "b", terminal: "t2" }],
    agents: [], terminals: [{ address: "t1", labels: {}, state: "live" }, { address: "t2", labels: {}, state: "live" }],
    focused: { tab: "b", terminal: "t2" }, machines: [],
    core: { t1: { address: "t1", state: "live", created_ms: 1101, pid: 101, foreground: { pid: 101 }, turn: 0, status_ms: null, status: null, labels: {} } },
    // The host-side `check` answer per host; a function of the request.
    check: (machine, cand) => ({ ok: true, reasons: [], terminal: cand.terminal, created_ms: cand.created_ms, tab: cand.tab, space: cand.space }),
    ...over,
  };
  const calls = [];
  const api = {
    spaces: () => w.spaces, panes: () => w.panes, agents: () => w.agents, terminals: () => w.terminals,
    focused: () => w.focused, machines: () => w.machines,
    hc: async (args) => {
      calls.push(["hc", ...args]);
      if (args[0] === "exec") {
        const m = args[1] === "--on" ? args[2] : "local";
        const i = args.indexOf("--terminal");
        if (i >= 0) {
          const s = w.status[m];
          const cand = s.candidates.find((c) => c.terminal === args[i + 1]);
          const v = w.check(m, cand);
          return { code: v.ok ? 0 : 1, stdout: JSON.stringify(v) + "\n" };
        }
        const s = w.status[m];
        return s ? { code: 0, stdout: `${JSON.stringify(s)}\n${Math.floor(w.hostNow / 1000)}\n` } : { code: 1, stdout: "" };
      }
      if (args[0] === "get") { const d = w.core[args[1]]; return d ? { code: 0, stdout: JSON.stringify(d) } : { code: 1, stdout: "" }; }
      return { code: 1, stdout: "" };
    },
    run: async (cmd, p) => { calls.push(["run", cmd, p]); return {}; },
  };
  return { w, api, calls };
}

const runs = (calls) => calls.filter((c) => c[0] === "run");

test("settles only a current, host-attested, App-verified plain shell, once", async () => {
  const { api, calls } = world();
  const memory = { backoff: new Map() };
  const r = await scan(api, { memory });
  assert.deepEqual(r.action, { kind: "settle", address: "t1", tab: "a", ok: true });
  assert.deepEqual(runs(calls), [["run", "tab.settle", { id: "a" }]]);
  const check = calls.find((c) => c[0] === "hc" && c.includes("--terminal"));
  assert.deepEqual(check.slice(check.indexOf("--terminal")), ["--terminal", "t1", "--created", "1101", "--token", "abcdef0123456789"]);
  // Backoff: the next pass doesn't repeat it.
  await scan(api, { memory });
  assert.equal(runs(calls).length, 1);
  assert.ok(!calls.some((c) => c.includes("tab.close") || c.includes("kill")));
});

for (const [name, patch] of [
  ["stale status", (w) => { w.status.local.observed_ms = NOW - 10 * 60_000; }],
  ["observer failed", (w) => { w.status.local.ok = false; }],
  ["no observer", (w) => { w.status = {}; }],
  ["not terminal_ok", (w) => { w.status.local.candidates = [cand("t1", { terminal_ok: false, blockers: ["children"] })]; }],
  ["host topology blocker", (w) => { w.status.local.candidates = [cand("t1", { blockers: ["last-tab"], settle: false })]; }],
  ["App pin", (w) => { w.terminals[0].labels = { "herdr.pinned": "" }; }],
  ["App focus", (w) => { w.focused = { tab: "a", terminal: "t1" }; }],
  ["last unsettled tab", (w) => { w.spaces[0].tabs[1].settled = true; }],
  ["multi-pane", (w) => { w.panes.push({ pane: "p3", tab: "a", terminal: "t3" }); }],
  ["already settled", (w) => { w.spaces[0].tabs[0].settled = true; }],
  ["agent", (w) => { w.agents = [{ address: "t1", tab: "a" }]; }],
  ["identity changed in Core", (w) => { w.core.t1.created_ms = 9; }],
  ["activity in Core", (w) => { w.core.t1.turn = 1; }],
  ["foreground job", (w) => { w.core.t1.foreground.pid = 555; }],
  ["host and App disagree on the tab", (w) => { w.status.local.candidates = [cand("t1", { tab: "zzz" })]; }],
  ["App unreadable", (w) => { w.panes = null; }],
  ["App focus unknown", (w) => { w.focused = null; }],
  ["host check: late child", (w) => { w.check = (m, c) => ({ ok: false, reasons: ["children"], terminal: c.terminal, created_ms: c.created_ms }); }],
  ["host check: late screen change", (w) => { w.check = (m, c) => ({ ok: false, reasons: ["activity"], terminal: c.terminal, created_ms: c.created_ms }); }],
  ["host check: opt-out", (w) => { w.check = (m, c) => ({ ok: false, reasons: ["opted-out"], terminal: c.terminal, created_ms: c.created_ms }); }],
  ["host check: other incarnation", (w) => { w.check = (m, c) => ({ ok: true, reasons: [], terminal: c.terminal, created_ms: 1, tab: c.tab, space: c.space }); }],
  ["host check: unavailable", (w) => { w.check = () => "garbage"; }],
  ["host check: tab moved", (w) => { w.check = (m, c) => ({ ok: true, reasons: [], terminal: c.terminal, created_ms: c.created_ms, tab: "q", space: c.space }); }],
]) {
  test(`no settle: ${name}`, async () => {
    const { w, api, calls } = world();
    patch(w);
    const r = await scan(api, { memory: { backoff: new Map() } });
    assert.equal(r.action, null);
    assert.equal(runs(calls).length, 0);
  });
}

function remote(cand) {
  const ctx = world();
  const { w } = ctx;
  w.machines = [{ name: "box", layout: "ready" }];
  w.status.box = { ...w.status.local, candidates: [cand] };
  w.status.local = { ...w.status.local, candidates: [] };
  w.panes.push({ pane: "p7", tab: "box/c", terminal: "box/t7" });
  w.spaces[0].tabs.push({ id: "box/c", panes: 1, settled: false, active: false });
  w.core["box/t7"] = { ...w.core.t1, address: "t7" };
  return ctx;
}

test("remote host: settles when its attestation, its check and the App name the same tab", async () => {
  const { api, calls } = remote(cand("t7", { tab: "c" }));
  const r = await scan(api, { memory: { backoff: new Map() } });
  assert.deepEqual(r.action, { kind: "settle", address: "box/t7", tab: "box/c", ok: true });
  assert.ok(calls.some((c) => c[0] === "hc" && c[2] === "--on" && c[3] === "box" && c.includes("--terminal")));
});

for (const [name, c] of [
  ["remote multi-pane is never discarded", cand("t7", { tab: "c", blockers: ["multi-pane"], settle: false })],
  ["remote last-tab is never discarded", cand("t7", { tab: "c", blockers: ["last-tab"], settle: false })],
  ["remote multi-tab is never discarded", cand("t7", { tab: null, blockers: ["multi-tab"], settle: false })],
  ["remote host names another tab", cand("t7", { tab: "elsewhere" })],
]) {
  test(`no settle: ${name}`, async () => {
    const { api, calls } = remote(c);
    const r = await scan(api, { memory: { backoff: new Map() } });
    assert.equal(r.action, null);
    assert.equal(runs(calls).length, 0);
  });
}

test("no settle when the App API answers asynchronously at the final read", async () => {
  const { api, calls } = world();
  let n = 0;
  const spaces = api.spaces;
  api.spaces = () => (++n > 1 ? Promise.resolve(spaces()) : spaces());
  const r = await scan(api, { memory: { backoff: new Map() } });
  assert.equal(r.action, null);
  assert.ok(r.rows[0].blockers.includes("app-async"));
  assert.equal(runs(calls).length, 0);
});

test("staleness bounds", () => {
  const s = (age) => staleness({ status: { ok: true, observed_ms: NOW - age, interval_ms: 60_000, candidates: [] }, hostNowMs: NOW });
  assert.equal(s(0), null);
  assert.equal(s(170_000), null);
  assert.equal(s(200_000), "stale");
  assert.equal(s(-120_000), "stale");
});

test("accruing clocks under the threshold are shown, never acted on", async () => {
  const { w, api, calls } = world();
  w.status.local.candidates = [];
  w.status.local.accruing = { count: 3, max_elapsed_ms: 60 * 3600_000, nearest_ms: 108 * 3600_000 };
  const r = await scan(api, { memory: { backoff: new Map() } });
  assert.equal(r.action, null);
  assert.deepEqual(r.hosts[0].status.accruing, w.status.local.accruing);
  assert.equal(runs(calls).length, 0);
});
