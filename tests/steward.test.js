import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DEFAULT_IDLE_MS, MAX_GAP_MS, MAX_PASS_MS, SCAN_MS, HOUR, idleThreshold, idleHoursToMs, parseState, serializeState,
  freshState, observe,
} from "../mods/tab-steward/policy.js";
import { pass as realPass, STATE_FILE } from "../mods/tab-steward/adapter.js";
import { T0, world, fakeApi, rich } from "./fake-herdr.js";

const PATH = `/synthetic-home/${STATE_FILE}`;
// Most tests use a 1h threshold to stay fast; the default (168h) is tested on its own.
const TH = HOUR;
const pass = (api, o) => realPass(api, { thresholdMs: TH, ...o });
const OWNER = "copy-test";

async function scanAt(api, now, extra = {}) {
  return pass(api, { owner: OWNER, path: PATH, clock: () => now, ...extra });
}
// Scan every `step` ms from `from` through `to` inclusive; returns the last result.
async function scanRange(api, from, to, step = SCAN_MS) {
  let r;
  for (let now = from; now <= to; now += step) r = await scanAt(api, now);
  return r;
}
const row = (r, id) => r.rows.find((x) => x.id === id);
async function aged(mutateWorld) {
  const w = world();
  if (mutateWorld) mutateWorld(w);
  const api = fakeApi(w);
  await scanRange(api, T0, T0 + TH, MAX_GAP_MS);
  return { w, api, now: T0 + TH + SCAN_MS };
}

// ---------- threshold ----------

test("idle threshold: default 168h, configurable within 1h..720h, invalid values rejected", () => {
  assert.equal(DEFAULT_IDLE_MS, 168 * HOUR);
  assert.equal(idleHoursToMs(undefined), 168 * HOUR);
  assert.equal(idleHoursToMs(null), 168 * HOUR);
  assert.equal(idleHoursToMs("nonsense"), 168 * HOUR);
  assert.equal(idleHoursToMs(NaN), 168 * HOUR);
  assert.equal(idleHoursToMs(Infinity), 168 * HOUR);
  assert.equal(idleHoursToMs(1), HOUR);
  assert.equal(idleHoursToMs(0.01), HOUR);
  assert.equal(idleHoursToMs(-5), HOUR);
  assert.equal(idleHoursToMs(24), 24 * HOUR);
  assert.equal(idleHoursToMs("72"), 72 * HOUR);
  assert.equal(idleHoursToMs(10000), 720 * HOUR);
  assert.equal(idleThreshold(undefined), 168 * HOUR);
  assert.equal(idleThreshold(1), HOUR);
});

test("default threshold boundary: 168h minus 1ms is not a candidate, exactly 168h is", async () => {
  const api = fakeApi(world());
  const P = (now) => realPass(api, { owner: OWNER, path: PATH, clock: () => now });
  let last;
  for (let now = T0; now <= T0 + DEFAULT_IDLE_MS - MAX_GAP_MS; now += MAX_GAP_MS) last = await P(now);
  last = await P(T0 + DEFAULT_IDLE_MS - 1);
  assert.equal(row(last, "tA").candidate, false);
  last = await P(T0 + DEFAULT_IDLE_MS);
  assert.equal(row(last, "tA").candidate, true);
});

test("fake clock (1h threshold): 1h minus 1ms is not a candidate, exactly 1h is", async () => {
  const api = fakeApi(world());
  let last = await scanRange(api, T0, T0 + TH - MAX_GAP_MS, MAX_GAP_MS);
  assert.equal(row(last, "tA").candidate, false);
  last = await scanAt(api, T0 + TH - 1);
  assert.equal(row(last, "tA").idleMs, TH - 1);
  assert.equal(row(last, "tA").candidate, false);
  last = await scanAt(api, T0 + TH);
  assert.equal(row(last, "tA").idleMs, TH);
  assert.equal(row(last, "tA").actionable, true);
  assert.equal(row(last, "tB").kind, "agent");
  assert.equal(row(last, "tB").actionable, true, "idle agents are settle candidates too");
  assert.equal(row(last, "tX").idleMs, 0, "the shown/focused tab never ages");
});

test("real 60s cadence reaches a 1h threshold exactly at 60 scans", async () => {
  const api = fakeApi(world());
  const r = await scanRange(api, T0, T0 + TH, SCAN_MS);
  assert.equal(row(r, "tA").idleMs, TH);
  assert.equal(row(r, "tA").candidate, true);
});

// ---------- real hc shape: bare ls, rich get ----------

test("binds bare `hc ls` to exact `hc get <address> --json` details", async () => {
  const { api } = await aged();
  const gets = api.calls.hc.filter((a) => a[0] === "get");
  assert.ok(gets.every((a) => a.length === 3 && a[2] === "--json"));
  assert.deepEqual([...new Set(gets.map((a) => a[1]))].sort(), ["t1", "t2", "t9"]);
  const r = await scanAt(api, T0 + TH + SCAN_MS);
  assert.equal(row(r, "tA").actionable, true);
  assert.deepEqual(row(r, "tA").reviewOnly, []);
});

test("one terminal's details missing makes every local tab review-only (descendants/pins unknown)", async () => {
  const { w, api, now } = await aged();
  w.getFails.add("t9");
  const r = await scanAt(api, now);
  assert.ok(row(r, "tA").reviewOnly.includes("inventory-incomplete"));
  assert.equal(row(r, "tA").actionable, false);
});

test("a tab's own terminal without details: pin unknown, review-only, never settled", async () => {
  const w = world();
  w.getFails.add("t1");
  const api = fakeApi(w);
  await scanRange(api, T0, T0 + TH, MAX_GAP_MS);
  const r = await scanAt(api, T0 + TH + SCAN_MS, { request: { tabId: "tA" } });
  assert.ok(row(r, "tA").reviewOnly.includes("details-unavailable"));
  assert.equal(r.action.ok, false);
  assert.deepEqual(api.calls.run, []);
});

test("get detail without parent/labels/foreground counts as missing", async () => {
  const w = world();
  const { parent, ...noParent } = w.core[0];
  w.core[0] = noParent;
  const api = fakeApi(w);
  const r = await scanAt(api, T0);
  assert.ok(row(r, "tA").reviewOnly.includes("details-unavailable"));
});

test("inconsistent details reset the clock: wrong address, tab label disagreement", async () => {
  for (const mutate of [
    (w) => { w.core[0] = { ...w.core[0], address: "t77" }; },
    (w) => { w.core[0].labels["herdr.tab"] = "tB"; },
  ]) {
    const w = world();
    const api = fakeApi(w);
    await scanRange(api, T0, T0 + 5 * SCAN_MS);
    mutate(w);
    const r = await scanAt(api, T0 + 6 * SCAN_MS);
    assert.equal(row(r, "tA").reset, "details-inconsistent");
  }
});

test("pin present only in `hc get` labels (ls is bare) protects, even empty", async () => {
  const { api, now } = await aged((w) => { w.core[0].labels["herdr.pinned"] = ""; });
  const r = await scanAt(api, now, { request: { tabId: "tA" } });
  assert.ok(row(r, "tA").protections.includes("pinned"));
  assert.equal(r.action.why, "pinned");
  assert.deepEqual(api.calls.run, []);
});

test("descendant known only from `hc get` parent protects the tab", async () => {
  const { api } = await aged((w) => {
    w.core.push(rich("t7", 107, "node", {}, { parent: "t2" }));
    w.terminals.push({ address: "t7", labels: {}, state: "live" });
  });
  const r = await scanAt(api, T0 + TH + SCAN_MS);
  assert.ok(row(r, "tB").protections.includes("has-descendants"));
  assert.equal(row(r, "tB").candidate, false);
});

test("unknown parent protects", async () => {
  const { api } = await aged((w) => {
    w.core.push(rich("t8", 108, "bash", { "herdr.tab": "tA" }, { parent: "t66" }));
    w.terminals.push({ address: "t8", labels: { "herdr.tab": "tA" }, state: "live" });
  });
  const r = await scanAt(api, T0 + TH + SCAN_MS);
  assert.ok(row(r, "tA").protections.includes("parent-unknown"));
});

test("App agents().pinned protects as a second source; unpinning restarts the clock", async () => {
  const { w, api, now } = await aged((w) => { w.agents[0].pinned = true; });
  let r = await scanAt(api, now);
  assert.ok(row(r, "tB").protections.includes("pinned"));
  w.agents[0].pinned = false;
  r = await scanAt(api, now + SCAN_MS);
  assert.equal(row(r, "tB").reset, "changed");
});

// ---------- no credit for old timestamps, gaps, clock ----------

test("old status timestamps are not credited toward the threshold", async () => {
  const w = world();
  const old = T0 - 30 * 24 * HOUR;
  w.spaces[0].tabs[0].changed_at = old;
  w.agents[0].since = old;
  w.core[1].status_ms = old;
  w.core[0].created_ms = old;
  const r = await scanAt(fakeApi(w), T0);
  assert.equal(row(r, "tA").idleMs, 0);
  assert.equal(row(r, "tB").idleMs, 0);
  assert.equal(row(r, "tA").reset, "first-seen");
});

test("a pre-existing state with an old first-seen and no recent scan is reset", async () => {
  const api = fakeApi(world());
  const s = freshState(T0, "salt");
  s.lastScan = T0 - 10 * HOUR;
  s.tabs.tA = { first: T0 - 100 * HOUR, last: T0 - 10 * HOUR, sig: "x" };
  api.files.set(PATH, serializeState(s));
  const r = await scanAt(api, T0);
  assert.equal(r.globalReset, "observation-gap");
  assert.equal(row(r, "tA").idleMs, 0);
});

test("a gap longer than ~2.5 scans resets every tab; a gap at the limit does not", async () => {
  const api = fakeApi(world());
  await scanRange(api, T0, T0 + 10 * SCAN_MS);
  let r = await scanAt(api, T0 + 10 * SCAN_MS + MAX_GAP_MS);
  assert.equal(row(r, "tA").idleMs, 10 * SCAN_MS + MAX_GAP_MS);
  r = await scanAt(api, T0 + 10 * SCAN_MS + 2 * MAX_GAP_MS + 1);
  assert.equal(r.globalReset, "observation-gap");
  assert.equal(row(r, "tA").idleMs, 0);
});

test("missing snapshots are never credited: continuity is cleared on disk", async () => {
  const api = fakeApi(world());
  await scanRange(api, T0, T0 + 5 * SCAN_MS);
  const real = api.spaces;
  api.spaces = () => { throw new Error("unavailable"); };
  for (let i = 6; i <= 9; i++) assert.equal((await scanAt(api, T0 + i * SCAN_MS)).error, "spaces-unavailable");
  const s = parseState(api.files.get(PATH)).state;
  assert.deepEqual(s.tabs, {});
  assert.equal(s.lastScan, null);
  api.spaces = real;
  const r = await scanAt(api, T0 + 10 * SCAN_MS);
  assert.equal(row(r, "tA").idleMs, 0);
});

test("core down: screens unread, clocks restart", async () => {
  const w = world();
  const api = fakeApi(w);
  await scanRange(api, T0, T0 + 5 * SCAN_MS);
  w.hcFails = true;
  const r = await scanAt(api, T0 + 6 * SCAN_MS);
  assert.equal(row(r, "tA").reset, "screen-unread");
  assert.equal(row(r, "tA").idleMs, 0);
});

test("clock going backwards resets every tab", async () => {
  const api = fakeApi(world());
  await scanRange(api, T0, T0 + 20 * SCAN_MS);
  const r = await scanAt(api, T0 + 5 * SCAN_MS);
  assert.equal(r.globalReset, "clock-backwards");
});

test("a multi-second pass is credited to its start; a too-slow pass is discarded", async () => {
  const w = world();
  const api = fakeApi(w);
  await scanAt(api, T0);
  let now = T0 + SCAN_MS;
  w.onHc = () => { now += 2000; };
  let r = await pass(api, { owner: OWNER, path: PATH, clock: () => now });
  assert.equal(row(r, "tA").idleMs, SCAN_MS);
  now = T0 + 2 * SCAN_MS;
  w.onHc = () => { now += MAX_PASS_MS; };
  r = await pass(api, { owner: OWNER, path: PATH, clock: () => now });
  assert.equal(r.error, "pass-too-slow");
  assert.deepEqual(parseState(api.files.get(PATH)).state.tabs, {});
});

test("malformed or unreadable state starts over", async () => {
  assert.equal(parseState("{not json").problem, "malformed");
  assert.equal(parseState(JSON.stringify({ version: 99, salt: "a", tabs: {}, lastScan: null })).problem, "malformed");
  assert.equal(parseState(null).problem, "missing");
  const p = parseState(JSON.stringify({ version: 1, salt: "a", lastScan: 5, tabs: { a: { first: 9, last: 2, sig: "x" }, b: { first: 1, last: 2, sig: "y" } } }));
  assert.deepEqual(Object.keys(p.state.tabs), ["b"]);
  const api = fakeApi(world());
  api.files.set(PATH, "{garbage");
  const r = await scanAt(api, T0);
  assert.equal(r.problem, "malformed");
  assert.equal(row(r, "tA").idleMs, 0);
});

// ---------- activity ----------

for (const st of ["working", "blocked", "done"]) {
  test(`agent ${st} resets its tab`, async () => {
    const w = world();
    const api = fakeApi(w);
    await scanRange(api, T0, T0 + 30 * SCAN_MS);
    w.agents[0].status = st;
    const r = await scanAt(api, T0 + 31 * SCAN_MS);
    assert.equal(row(r, "tB").reset, `agent-${st}`);
    assert.equal(row(r, "tA").idleMs, 31 * SCAN_MS);
  });
}

test("observable input/output resets: agent seq, agent screen, shell screen, process, topology", async () => {
  const cases = [
    ["tB", (w) => { w.agents[0].seq = 5; }],
    ["tB", (w) => { w.screens.t2 = "agent text\nnew output"; }],
    ["tA", (w) => { w.screens.t1 += "typed draft"; }],
    ["tA", (w) => { w.core[0].foreground = { pid: 555, name: "vim", argv: ["vim"], cwd: "/synthetic" }; }],
    ["tA", (w) => { w.core[0].turn = 9; }],
    ["tA", (w) => { w.spaces[0].tabs[0].panes = 2; w.panes.push({ pane: "pZ", tab: "tA", terminal: null }); }],
  ];
  for (const [tab, mutate] of cases) {
    const w = world();
    const api = fakeApi(w);
    await scanRange(api, T0, T0 + 10 * SCAN_MS);
    mutate(w);
    const r = await scanAt(api, T0 + 11 * SCAN_MS);
    assert.equal(row(r, tab).idleMs, 0, `case ${mutate}`);
  }
});

test("focus or showing a tab resets it", async () => {
  const w = world();
  const api = fakeApi(w);
  await scanRange(api, T0, T0 + 30 * SCAN_MS);
  w.focused.tab = "tA";
  let r = await scanAt(api, T0 + 31 * SCAN_MS);
  assert.equal(row(r, "tA").reset, "focused");
  w.focused.tab = "tX";
  w.spaces[0].tabs[1].active = true;
  r = await scanAt(api, T0 + 32 * SCAN_MS);
  assert.equal(row(r, "tB").reset, "shown");
});

test("incomplete data: machine layout not ready, pane count mismatch", async () => {
  const w = world();
  const api = fakeApi(w);
  await scanRange(api, T0, T0 + 10 * SCAN_MS);
  w.machines[0].layout = "loading";
  let r = await scanAt(api, T0 + 11 * SCAN_MS);
  assert.equal(row(r, "tA").reset, "space-roster-incomplete");
  w.machines[0].layout = "ready";
  w.spaces[0].tabs[0].panes = 2;
  r = await scanAt(api, T0 + 12 * SCAN_MS);
  assert.equal(row(r, "tA").reset, "pane-count-mismatch");
});

// ---------- last tab / last visible tab ----------

function addSpace(w, id, tabs) {
  w.spaces.push({ id, name: id, machine: null, active: false, tabs: tabs.map(([tid, settled], i) => (
    { id: tid, name: tid, active: i === 0, named: false, panes: 1, settled, status: "idle", changed_at: 1 })) });
  tabs.forEach(([tid], i) => {
    const a = `t${id}${i}`, pid = 300 + w.core.length;
    w.panes.push({ pane: `p${tid}`, tab: tid, terminal: a, status: null });
    w.terminals.push({ address: a, labels: { "herdr.tab": tid }, state: "live" });
    w.core.push(rich(a, pid, "bash", { "herdr.tab": tid }));
    w.screens[a] = "$ ";
  });
}

test("last tab and last visible tab are protected; settled tabs count in the roster", async () => {
  const { api } = await aged((w) => {
    addSpace(w, "s2", [["tS", false]]);
    addSpace(w, "s3", [["tP", false], ["tQ", true], ["tR", true]]);
    addSpace(w, "s4", [["tU", false], ["tV", false], ["tW", true]]);
  });
  const r = await scanAt(api, T0 + TH + SCAN_MS);
  assert.ok(row(r, "tS").protections.includes("last-tab"));
  assert.ok(row(r, "tP").protections.includes("last-visible-tab"));
  assert.equal(row(r, "tQ").candidate, true, "a settled tab beside a visible one may be listed");
  assert.equal(row(r, "tU").actionable, true);
  assert.equal(row(r, "tV").actionable, true);
});

// ---------- read-only by default ----------

test("report-only passes never run commands; hc only ls/get/read; only the state file is written", async () => {
  const { api } = await aged();
  assert.deepEqual(api.calls.run, []);
  assert.ok(api.calls.hc.every((a) => ["ls", "get", "read"].includes(a[0])));
  assert.ok(api.calls.writes.every((p) => p === PATH));
});

test("write:false writes nothing", async () => {
  const api = fakeApi(world());
  await scanAt(api, T0, { write: false });
  assert.deepEqual(api.calls.writes, []);
});

test("state never contains screen text, status messages, names, folders or programs", async () => {
  const api = fakeApi(world());
  await scanRange(api, T0, T0 + 5 * SCAN_MS);
  const text = api.files.get(PATH);
  for (const s of ["SECRET", "user@box", "shell-a", "agent-b", "demo", "/synthetic", "bash", "node", "zsh"]) {
    assert.ok(!text.includes(s), `state leaks ${s}`);
  }
});

test("only one destructive path: a single tab.close call site, never confirmed/kill/input/space.close", () => {
  for (const f of ["adapter.js", "main.js", "policy.js"]) {
    const src = readFileSync(new URL(`../mods/tab-steward/${f}`, import.meta.url), "utf8");
    for (const bad of ["space.close", "terminal.kill", "\"kill\"", "\"send\"", "\"keys\"", "confirmed", "signal"]) {
      assert.ok(!src.includes(bad), `${f} contains ${bad}`);
    }
    assert.equal(src.split('"tab.close"').length - 1, f === "adapter.js" ? 1 : 0, `${f} tab.close call sites`);
  }
});

// ---------- settle: manual and automatic ----------

test("manual settle: exact id, process preserved, one command", async () => {
  const { api, now } = await aged();
  const r = await scanAt(api, now, { request: { tabId: "tB" } });
  assert.equal(r.action.ok, true);
  assert.deepEqual(api.calls.run, [["tab.settle", { id: "tB" }]]);
});

test("auto-settle: off by default, at most one per pass, longest idle first", async () => {
  const { w, api, now } = await aged();
  await scanAt(api, now);
  assert.deepEqual(api.calls.run, []);
  await scanAt(api, now + SCAN_MS, { autoSettle: true });
  assert.equal(api.calls.run.length, 1);
  assert.equal(api.calls.run[0][0], "tab.settle");
  // The fake's run doesn't change the world; mark it settled like Herdr would.
  w.spaces[0].tabs.find((t) => t.id === api.calls.run[0][1].id).settled = true;
  await scanAt(api, now + 2 * SCAN_MS, { autoSettle: true });
  assert.equal(api.calls.run.length, 2);
  assert.notEqual(api.calls.run[1][1].id, api.calls.run[0][1].id);
});

test("auto-settle never touches review-only, protected or under-threshold tabs", async () => {
  const w = world();
  w.getFails.add("t9");
  const api = fakeApi(w);
  await scanRange(api, T0, T0 + TH, MAX_GAP_MS);
  await scanAt(api, T0 + TH + SCAN_MS, { autoSettle: true });
  const b = fakeApi(world());
  await scanRange(b, T0, T0 + 10 * SCAN_MS);
  await scanAt(b, T0 + 11 * SCAN_MS, { autoSettle: true });
  assert.deepEqual(api.calls.run, []);
  assert.deepEqual(b.calls.run, []);
});

const refusals = [
  ["under threshold", null, "tA", (api) => scanRange(api, T0, T0 + 10 * SCAN_MS), "under-threshold"],
  ["the tab is gone", (w) => { w.spaces[0].tabs.shift(); }, "tA", null, "tab-gone"],
  ["already settled", (w) => { w.spaces[0].tabs[0].settled = true; }, "tA", null, "already-settled"],
  ["the tab is focused", (w) => { w.focused.tab = "tA"; }, "tA", null, "focused"],
  ["remote", null, "box/tR", null, "remote"],
];
for (const [name, mutate, id, setup, why] of refusals) {
  test(`settle refused: ${name}`, async () => {
    let api, w, now;
    if (setup) { w = world(); api = fakeApi(w); await setup(api); now = T0 + 11 * SCAN_MS; }
    else ({ w, api, now } = await aged((w) => { if (id.startsWith("box/")) addRemote(w); }));
    if (mutate) mutate(w);
    const r = await scanAt(api, now, { request: { tabId: id } });
    assert.equal(r.action.ok, false);
    assert.equal(r.action.why, why);
    assert.deepEqual(api.calls.run, []);
  });
}

function addRemote(w) {
  w.machines.push({ name: "box", layout: "ready" });
  w.remoteGet = true;
  w.spaces.push({ id: "box/s1", name: "r", machine: "box", active: false, tabs: [
    { id: "box/tR", name: "r1", active: true, named: false, panes: 1, settled: false, status: "idle", changed_at: 1 },
    { id: "box/tR2", name: "r2", active: false, named: false, panes: 1, settled: false, status: "idle", changed_at: 1 },
  ] });
  w.panes.push({ pane: "box/p1", tab: "box/tR", terminal: "box/t1" }, { pane: "box/p2", tab: "box/tR2", terminal: "box/t2" });
  w.terminals.push({ address: "box/t1", labels: { "herdr.tab": "tR" }, state: "live" }, { address: "box/t2", labels: { "herdr.tab": "tR2" }, state: "live" });
  w.core.push(rich("box/t1", 501, "bash", { "herdr.tab": "tR" }), rich("box/t2", 502, "bash", { "herdr.tab": "tR2" }));
  w.screens["box/t1"] = "$ ";
  w.screens["box/t2"] = "$ ";
}

test("remote tabs: listed review-only; unsupported remote details too", async () => {
  const { w, api, now } = await aged(addRemote);
  let r = await scanAt(api, now);
  assert.equal(row(r, "box/tR").candidate, true);
  assert.equal(row(r, "box/tR").actionable, false);
  w.remoteGet = false;
  r = await scanAt(api, now + SCAN_MS);
  assert.ok(row(r, "box/tR2").reviewOnly.includes("inventory-incomplete"));
  assert.equal(row(r, "tA").actionable, true, "remote gaps don't block local tabs");
});

for (const [name, mutate] of [
  ["focus moves to the tab", (w) => { w.focused = { ...w.focused, tab: "tA" }; }],
  ["the tab gets pinned", (w) => { w.terminals[0].labels["herdr.pinned"] = ""; }],
  ["another agent gets pinned", (w) => { w.agents[0].pinned = true; }],
  ["a tab is added to the roster", (w) => { w.spaces[0].tabs.push({ id: "tN", name: "n", active: false, panes: 1, settled: false, status: "idle" }); }],
  ["a terminal moves into the tab", (w) => { w.panes.find((p) => p.terminal === "t2").tab = "tA"; }],
  ["the other tab is settled (last visible)", (w) => { w.spaces[0].tabs[1].settled = true; w.spaces[0].tabs[2].settled = true; }],
]) {
  test(`settle refused when, during the pass's awaited queries, ${name}`, async () => {
    const { w, api, now } = await aged();
    w.onHc = (args) => { if (args[0] === "read" && args[1] === "t9") { mutate(w); w.onHc = null; } };
    const r = await scanAt(api, now, { request: { tabId: "tA" } });
    assert.equal(r.action.ok, false);
    assert.equal(r.action.why, "moved");
    assert.deepEqual(api.calls.run, []);
  });
}

test("settle refused when compare-and-swap is lost", async () => {
  const { api, now } = await aged();
  const realRead = api.readTextFile;
  api.readTextFile = async (p) => { const t = await realRead(p); api.files.set(p, t + " "); return t; };
  const r = await scanAt(api, now, { request: { tabId: "tA" } });
  assert.equal(r.saved, false);
  assert.equal(r.action.why, "state-not-saved");
  assert.deepEqual(api.calls.run, []);
});

test("settle refused when the observation is stale by the time of the command", async () => {
  const { api, now } = await aged();
  const seq = [now, now + 1000];
  let i = 0;
  const clock = () => (i < seq.length ? seq[i++] : now + MAX_PASS_MS + 1);
  const r = await pass(api, { owner: OWNER, path: PATH, clock, request: { tabId: "tA" } });
  assert.equal(r.action.why, "observation-stale");
  assert.deepEqual(api.calls.run, []);
});

test("a live foreign lease makes the pass passive and refuses actions", async () => {
  const { api, now } = await aged();
  const s = parseState(api.files.get(PATH)).state;
  s.lease = { owner: "copy-other", until: now + 10 * SCAN_MS };
  api.files.set(PATH, serializeState(s));
  const r = await scanAt(api, now, { request: { tabId: "tA" } });
  assert.equal(r.passive, true);
  assert.equal(r.action.why, "another-observer");
  assert.deepEqual(api.calls.run, []);
});

test("observe is pure: prior state is not mutated", () => {
  const prev = freshState(T0, "s");
  const before = JSON.stringify(prev);
  observe(prev, { spaces: [], terminals: new Map(), agents: [], screens: new Map(), inventoryGaps: new Set(), focusedTab: null }, T0);
  assert.equal(JSON.stringify(prev), before);
});

// ---------- Core last look (App view unchanged) ----------

async function settleWithHook(hook) {
  const { w, api, now } = await aged();
  hook(w, api);
  const r = await scanAt(api, now, { request: { tabId: "tA" } });
  return { r, api, w };
}
const duringRead = (mutate) => (w) => {
  w.onHc = (args) => { if (args[0] === "read" && args[1] === "t9") { mutate(w); w.onHc = null; } };
};
const duringSave = (mutate) => (w, api) => {
  const real = api.writeTextFile;
  api.writeTextFile = async (...a) => { await real(...a); mutate(w); api.writeTextFile = real; };
};

for (const [name, hook] of [
  ["Core-only pin on the root appears during screen reads", duringRead((w) => { w.core[0].labels["herdr.pinned"] = ""; })],
  ["a Core-only descendant goes live during the save", duringSave((w) => { w.core.push(rich("t50", 150, "node", {}, { parent: "t1" })); })],
  ["a Core-only terminal gets a late tab label", duringRead((w) => { w.core.push(rich("t51", 151, "bash", { "herdr.tab": "tA" })); })],
  ["the root's foreground process changes in Core only", duringRead((w) => { w.core[0].foreground = { pid: 900, name: "vim" }; })],
  ["an unrelated terminal's parent changes in Core only", duringRead((w) => { w.core[2].parent = "t1"; })],
]) {
  test(`settle refused (core-moved) when ${name}`, async () => {
    const { r, api } = await settleWithHook(hook);
    assert.equal(r.action.why, "core-moved");
    assert.deepEqual(api.calls.run, []);
  });
}

test("settle refused when fresh Core details are unavailable or inconsistent", async () => {
  const { r, api } = await settleWithHook(duringSave((w) => { w.getFails.add("t9"); }));
  assert.equal(r.action.why, "core-inventory-incomplete");
  assert.deepEqual(api.calls.run, []);
});

test("settle refused when the observation is invalidated after it was saved", async () => {
  const { api, now } = await aged();
  const real = api.writeTextFile;
  api.writeTextFile = async (p, t, e) => {
    await real(p, t, e);
    const s = parseState(t).state;
    api.files.set(p, serializeState({ ...s, tabs: {}, lastScan: null })); // a concurrent invalidation
    api.writeTextFile = real;
  };
  const r = await scanAt(api, now, { request: { tabId: "tA" } });
  assert.equal(r.action.why, "state-changed");
  assert.deepEqual(api.calls.run, []);
});

test("positive control: unrelated Core churn (another terminal's turn) does not block a settle", async () => {
  const { r, api } = await settleWithHook(duringRead((w) => { w.core[2].turn = 42; }));
  assert.equal(r.action.ok, true);
  assert.deepEqual(api.calls.run, [["tab.settle", { id: "tA" }]]);
  const i = api.calls.hc.findLastIndex((a) => a[0] === "read");
  const tail = api.calls.hc.slice(i + 1).map((a) => a[0]);
  assert.deepEqual(tail, ["ls", "get", "get", "get"], "fresh ls + get after the screen reads");
});

test("unrelated inconsistent Core record makes local tabs review-only (parent possibly unknown)", async () => {
  const { api, now } = await aged((w) => { w.core[2].labels["herdr.tab"] = "tZ"; });
  const r = await scanAt(api, now, { request: { tabId: "tA" } });
  assert.ok(row(r, "tA").reviewOnly.includes("inventory-incomplete"));
  assert.equal(r.action.ok, false);
  assert.deepEqual(api.calls.run, []);
});

test("switching to report-only while an action pass is in flight stops the settle", async () => {
  const { api, now } = await aged();
  let n = 0;
  const r = await scanAt(api, now, { request: { tabId: "tA" }, allowed: () => n++ === 0 });
  assert.equal(r.action.why, "mode-changed");
  assert.deepEqual(api.calls.run, []);
});

// ---------- failed passes break continuity ----------

const failures = [
  ["Herdr data unavailable", (api, w, now) => {
    const real = api.spaces; api.spaces = () => { throw new Error("x"); };
    return [now, () => { api.spaces = real; }];
  }],
  ["a pass that takes too long", (api, w, now) => {
    let t = now; w.onHc = () => { t += MAX_PASS_MS; };
    return [() => t, () => { w.onHc = null; }];
  }],
  ["a clock running backwards mid-pass", (api, w, now) => {
    let t = now; w.onHc = () => { t -= 1000; };
    return [() => t, () => { w.onHc = null; }];
  }],
];
for (const [name, setup] of failures) {
  test(`a good pass soon after a failed one (${name}) restarts every clock`, async () => {
    const { w, api, now } = await aged();
    const memory = {};
    await pass(api, { owner: OWNER, path: PATH, clock: () => now, memory });
    const [clk, restore] = setup(api, w, now + SCAN_MS);
    const bad = await pass(api, { owner: OWNER, path: PATH, clock: typeof clk === "function" ? clk : () => clk, memory });
    assert.ok(bad.error);
    restore();
    const r = await pass(api, { owner: OWNER, path: PATH, clock: () => now + 2 * SCAN_MS, memory, request: { tabId: "tA" } });
    assert.equal(r.globalReset, "previous-pass-failed");
    assert.equal(row(r, "tA").idleMs, 0);
    assert.equal(r.action.ok, false);
    // A different copy (or a restart) also restarts: continuity was cleared on disk.
    const other = await pass(api, { owner: OWNER, path: PATH, clock: () => now + 3 * SCAN_MS, memory: {} });
    assert.equal(row(other, "tA").idleMs, SCAN_MS);
    assert.deepEqual(api.calls.run, []);
  });
}

test("if clearing continuity on disk fails, the same copy still restarts; a fresh copy within 150 s does not", async () => {
  const { api, now } = await aged();
  const memory = {};
  const realSpaces = api.spaces, realWrite = api.writeTextFile;
  api.spaces = () => { throw new Error("x"); };
  api.writeTextFile = async () => { throw new Error("disk"); };
  await pass(api, { owner: OWNER, path: PATH, clock: () => now, memory });
  assert.equal(memory.resetPending, true);
  api.spaces = realSpaces;
  // Documented limit: a restarted copy only sees the last saved sample and the 150 s rule.
  const crashed = await pass(api, { owner: OWNER, path: PATH, clock: () => now + SCAN_MS, memory: {}, write: false });
  assert.ok(row(crashed, "tA").idleMs > TH);
  api.writeTextFile = realWrite;
  const r = await pass(api, { owner: OWNER, path: PATH, clock: () => now + SCAN_MS, memory });
  assert.equal(row(r, "tA").idleMs, 0);
  assert.equal(memory.resetPending, false);
});

test("a failed pass under another copy's lease writes nothing", async () => {
  const { api, now } = await aged();
  const s = parseState(api.files.get(PATH)).state;
  s.lease = { owner: "copy-other", until: now + 10 * SCAN_MS };
  api.files.set(PATH, serializeState(s));
  const before = api.files.get(PATH);
  api.spaces = () => { throw new Error("x"); };
  const r = await scanAt(api, now);
  assert.equal(r.passive, true);
  assert.equal(api.files.get(PATH), before);
});
