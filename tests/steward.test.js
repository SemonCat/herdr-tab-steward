import test from "node:test";
import assert from "node:assert/strict";
import {
  MIN_IDLE_MS, MAX_GAP_MS, SCAN_MS, HOUR, idleThreshold, parseState, serializeState,
  freshState, observe, promptLooksClean,
} from "../mods/tab-steward/policy.js";
import { scan, act, STATE_FILE } from "../mods/tab-steward/adapter.js";
import { T0, world, fakeApi } from "./fake-herdr.js";

const PATH = `/synthetic-home/${STATE_FILE}`;
const OWNER = "copy-test";

async function scanAt(api, now, extra = {}) {
  return scan(api, { owner: OWNER, path: PATH, now, ...extra });
}
// Scan every `step` ms from `from` through `to` inclusive; returns the last result.
async function scanRange(api, from, to, step = SCAN_MS, each) {
  let r;
  for (let now = from; now <= to; now += step) {
    if (each) each(now);
    r = await scanAt(api, now);
  }
  return r;
}
const row = (r, id) => r.rows.find((x) => x.id === id);

// ---------- threshold ----------

test("72h minimum cannot be lowered, only raised", () => {
  assert.equal(MIN_IDLE_MS, 72 * HOUR);
  assert.equal(idleThreshold(1 * HOUR), MIN_IDLE_MS);
  assert.equal(idleThreshold(0), MIN_IDLE_MS);
  assert.equal(idleThreshold(-5), MIN_IDLE_MS);
  assert.equal(idleThreshold("nonsense"), MIN_IDLE_MS);
  assert.equal(idleThreshold(96 * HOUR), 96 * HOUR);
});

test("fake clock: 72h minus 1ms is not a candidate, exactly 72h is", async () => {
  const w = world();
  const api = fakeApi(w);
  // Scan at the maximum tolerated gap to keep the run short, then land on the edges.
  let last = await scanRange(api, T0, T0 + MIN_IDLE_MS - MAX_GAP_MS, MAX_GAP_MS);
  assert.equal(row(last, "tA").candidate, false);
  last = await scanAt(api, T0 + MIN_IDLE_MS - 1);
  assert.equal(row(last, "tA").idleMs, MIN_IDLE_MS - 1);
  assert.equal(row(last, "tA").candidate, false);
  last = await scanAt(api, T0 + MIN_IDLE_MS);
  assert.equal(row(last, "tA").idleMs, MIN_IDLE_MS);
  assert.equal(row(last, "tA").candidate, true);
  assert.deepEqual(row(last, "tA").closeBlockers, []);
  // The agent tab is a review-only candidate.
  assert.equal(row(last, "tB").candidate, true);
  assert.ok(row(last, "tB").closeBlockers.includes("agent"));
  // The focused/shown tab never ages.
  assert.equal(row(last, "tX").candidate, false);
  assert.equal(row(last, "tX").idleMs, 0);
});

test("real 60s cadence over 72h reaches the threshold exactly at 4320 scans", async () => {
  const api = fakeApi(world());
  const r = await scanRange(api, T0, T0 + MIN_IDLE_MS, SCAN_MS);
  assert.equal(row(r, "tA").idleMs, MIN_IDLE_MS);
  assert.equal(row(r, "tA").candidate, true);
});

// ---------- no credit for old timestamps ----------

test("old status timestamps are not credited toward 72h", async () => {
  const w = world();
  w.spaces[0].tabs[0].changed_at = T0 - 30 * 24 * HOUR;
  w.agents[0].since = T0 - 30 * 24 * HOUR;
  w.core[1].status_ms = T0 - 30 * 24 * HOUR;
  w.core[0].created_ms = T0 - 30 * 24 * HOUR;
  const api = fakeApi(w);
  const r = await scanAt(api, T0);
  assert.equal(row(r, "tA").idleMs, 0);
  assert.equal(row(r, "tB").idleMs, 0);
  assert.equal(row(r, "tA").reset, "first-seen");
});

test("a pre-existing state with an old first-seen and no recent scan is reset", async () => {
  const w = world();
  const api = fakeApi(w);
  const s = freshState(T0, "salt");
  s.lastScan = T0 - 10 * HOUR;
  s.tabs.tA = { first: T0 - 100 * HOUR, last: T0 - 10 * HOUR, sig: "x" };
  api.files.set(PATH, serializeState(s));
  const r = await scanAt(api, T0);
  assert.equal(r.globalReset, "observation-gap");
  assert.equal(row(r, "tA").idleMs, 0);
});

// ---------- gaps, missed scans, clock ----------

test("a gap longer than ~2.5 scans resets every tab; a gap at the limit does not", async () => {
  const api = fakeApi(world());
  await scanRange(api, T0, T0 + 10 * SCAN_MS);
  let r = await scanAt(api, T0 + 10 * SCAN_MS + MAX_GAP_MS);
  assert.equal(row(r, "tA").idleMs, 10 * SCAN_MS + MAX_GAP_MS);
  r = await scanAt(api, T0 + 10 * SCAN_MS + 2 * MAX_GAP_MS + 1);
  assert.equal(r.globalReset, "observation-gap");
  assert.equal(row(r, "tA").idleMs, 0);
});

test("missing snapshots (Herdr data unavailable) are not saved and become a gap", async () => {
  const w = world();
  const api = fakeApi(w);
  await scanRange(api, T0, T0 + 5 * SCAN_MS);
  const saved = api.files.get(PATH);
  const realSpaces = api.spaces;
  api.spaces = () => { throw new Error("unavailable"); };
  for (let i = 6; i <= 9; i++) {
    const r = await scanAt(api, T0 + i * SCAN_MS);
    assert.equal(r.error, "spaces-unavailable");
  }
  assert.equal(api.files.get(PATH), saved);
  api.spaces = realSpaces;
  const r = await scanAt(api, T0 + 10 * SCAN_MS);
  assert.equal(r.globalReset, "observation-gap");
  assert.equal(row(r, "tA").idleMs, 0);
});

test("core unavailable resets local tabs (process observation missing)", async () => {
  const w = world();
  const api = fakeApi(w);
  await scanRange(api, T0, T0 + 5 * SCAN_MS);
  w.hcFails = true;
  const r = await scanAt(api, T0 + 6 * SCAN_MS);
  assert.equal(row(r, "tA").idleMs, 0);
  assert.equal(row(r, "tA").reset, "process-unavailable");
});

test("clock going backwards resets every tab", async () => {
  const api = fakeApi(world());
  await scanRange(api, T0, T0 + 20 * SCAN_MS);
  const r = await scanAt(api, T0 + 5 * SCAN_MS);
  assert.equal(r.globalReset, "clock-backwards");
  assert.equal(row(r, "tA").idleMs, 0);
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
  assert.equal(r.saved, true);
});

// ---------- activity ----------

for (const st of ["working", "blocked", "done"]) {
  test(`agent ${st} resets its tab`, async () => {
    const w = world();
    const api = fakeApi(w);
    await scanRange(api, T0, T0 + 30 * SCAN_MS);
    w.agents[0].status = st;
    const r = await scanAt(api, T0 + 31 * SCAN_MS);
    assert.equal(row(r, "tB").idleMs, 0);
    assert.equal(row(r, "tB").reset, `agent-${st}`);
    assert.equal(row(r, "tA").idleMs, 31 * SCAN_MS);
  });
}

test("agent output turn (seq) change resets, even when status is idle again", async () => {
  const w = world();
  const api = fakeApi(w);
  await scanRange(api, T0, T0 + 30 * SCAN_MS);
  w.agents[0].seq = 5;
  const r = await scanAt(api, T0 + 31 * SCAN_MS);
  assert.equal(row(r, "tB").reset, "changed");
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

test("screen, process and topology changes reset", async () => {
  const w = world();
  const api = fakeApi(w);
  await scanRange(api, T0, T0 + 10 * SCAN_MS);
  w.screens.t1 = "SECRET-OUTPUT line\nnew output\nuser@box:~$ ";
  let r = await scanAt(api, T0 + 11 * SCAN_MS);
  assert.equal(row(r, "tA").reset, "changed");
  await scanAt(api, T0 + 12 * SCAN_MS);
  w.core[0].foreground = { pid: 555, name: "vim", argv: ["vim"], cwd: "/synthetic" };
  r = await scanAt(api, T0 + 13 * SCAN_MS);
  assert.equal(row(r, "tA").reset, "changed");
  w.core[0].foreground = { pid: 101, name: "bash", argv: ["bash"], cwd: "/synthetic" };
  await scanAt(api, T0 + 14 * SCAN_MS);
  w.spaces[0].tabs[0].panes = 2;
  w.panes.push({ pane: "pA2", tab: "tA", terminal: "t5", status: null, app: null, focused: false });
  w.terminals.push({ address: "t5", labels: { "herdr.tab": "tA" }, state: "live" });
  w.core.push({ address: "t5", pid: 105, created_ms: 15, state: "live", foreground: { pid: 105, name: "bash" } });
  r = await scanAt(api, T0 + 15 * SCAN_MS);
  assert.equal(row(r, "tA").reset, "changed");
});

test("incomplete data: machine layout not ready, pane count mismatch", async () => {
  const w = world();
  const api = fakeApi(w);
  await scanRange(api, T0, T0 + 10 * SCAN_MS);
  w.machines[0].layout = "loading";
  let r = await scanAt(api, T0 + 11 * SCAN_MS);
  assert.equal(row(r, "tA").reset, "space-roster-incomplete");
  w.machines[0].layout = "ready";
  w.spaces[0].tabs[0].panes = 2; // roster says 2, only 1 pane listed
  r = await scanAt(api, T0 + 12 * SCAN_MS);
  assert.equal(row(r, "tA").reset, "pane-count-mismatch");
});

// ---------- protections ----------

test("Core herdr.pinned label protects by presence, even empty", async () => {
  const w = world();
  w.core[0].labels["herdr.pinned"] = "";
  const api = fakeApi(w);
  const r = await scanRange(api, T0, T0 + MIN_IDLE_MS, MAX_GAP_MS);
  assert.ok(row(r, "tA").protections.includes("pinned"));
  assert.equal(row(r, "tA").candidate, false);
});

test("App agents().pinned protects as a second source; unpinning restarts the clock", async () => {
  const w = world();
  w.agents[0].pinned = true;
  const api = fakeApi(w);
  let r = await scanRange(api, T0, T0 + MIN_IDLE_MS, MAX_GAP_MS);
  assert.ok(row(r, "tB").protections.includes("pinned"));
  assert.equal(row(r, "tB").candidate, false);
  w.agents[0].pinned = false;
  r = await scanAt(api, T0 + MIN_IDLE_MS + SCAN_MS);
  assert.equal(row(r, "tB").reset, "changed");
  assert.equal(row(r, "tB").candidate, false);
});

test("descendants and unknown parents protect the tab", async () => {
  const w = world();
  w.terminals.push({ address: "t7", parent: "t2", labels: {}, state: "live" });
  w.core.push({ address: "t7", parent: "t2", pid: 107, created_ms: 17, state: "live", foreground: { pid: 107, name: "node" } });
  w.terminals.push({ address: "t8", parent: "t66", labels: { "herdr.tab": "tA" }, state: "live" });
  w.core.push({ address: "t8", parent: "t66", pid: 108, created_ms: 18, state: "live", foreground: { pid: 108, name: "bash" } });
  const api = fakeApi(w);
  const r = await scanRange(api, T0, T0 + MIN_IDLE_MS, MAX_GAP_MS);
  assert.ok(row(r, "tB").protections.includes("has-descendants"));
  assert.ok(row(r, "tA").protections.includes("has-descendants"));
  assert.ok(row(r, "tA").protections.includes("parent-unknown"));
  assert.equal(row(r, "tA").candidate, false);
  assert.equal(row(r, "tB").candidate, false);
});

test("the last tab in a space is always protected; settled tabs count in the roster", async () => {
  const w = world();
  w.spaces.push({ id: "s2", name: "solo", machine: null, active: false, tabs: [
    { id: "tS", name: "only", active: true, named: false, panes: 1, settled: false, status: "idle", changed_at: 1 },
  ] });
  w.spaces.push({ id: "s3", name: "pair", machine: null, active: false, tabs: [
    { id: "tP", name: "p", active: true, named: false, panes: 1, settled: false, status: "idle", changed_at: 1 },
    { id: "tQ", name: "q", active: false, named: false, panes: 1, settled: true, status: "idle", changed_at: 1 },
  ] });
  for (const [p, t, a, pid] of [["pS", "tS", "t3", 103], ["pP", "tP", "t4", 104], ["pQ", "tQ", "t6", 106]]) {
    w.panes.push({ pane: p, tab: t, terminal: a, status: null, app: null, focused: false });
    w.terminals.push({ address: a, labels: { "herdr.tab": t }, state: "live" });
    w.core.push({ address: a, pid, created_ms: pid, state: "live", foreground: { pid, name: "bash" } });
    w.screens[a] = "$ ";
    w.children[pid] = false;
  }
  const api = fakeApi(w);
  const r = await scanRange(api, T0, T0 + MIN_IDLE_MS, MAX_GAP_MS);
  assert.ok(row(r, "tS").protections.includes("last-tab"));
  assert.equal(row(r, "tS").candidate, false);
  // tP (active in an inactive space) and the settled tQ both count; neither is "last".
  assert.equal(row(r, "tQ").candidate, true);
  assert.equal(row(r, "tQ").settled, true);
});

// ---------- report-only adapter is read-only ----------

test("scanning never runs commands, sends input or kills; it only writes its own state file", async () => {
  const w = world();
  const api = fakeApi(w);
  await scanRange(api, T0, T0 + MIN_IDLE_MS, MAX_GAP_MS);
  assert.deepEqual(api.calls.run, []);
  assert.ok(api.calls.hc.every((a) => (a[0] === "ls" && a[1] === "--json") || a[0] === "read"), "hc: only ls/read");
  assert.ok(api.calls.exec.every((a) => a[0] === "pgrep" && a[1] === "-P"), "exec: only pgrep -P");
  assert.ok(api.calls.writes.every((p) => p === PATH));
});

test("write:false (check-style) writes nothing", async () => {
  const api = fakeApi(world());
  await scan(api, { owner: OWNER, path: PATH, now: T0, write: false });
  assert.deepEqual(api.calls.writes, []);
  assert.deepEqual(api.calls.run, []);
});

test("state never contains screen text, status messages, names or folders", async () => {
  const api = fakeApi(world());
  await scanRange(api, T0, T0 + 5 * SCAN_MS);
  const text = api.files.get(PATH);
  for (const s of ["SECRET-OUTPUT", "SECRET-STATUS", "user@box", "shell-a", "agent-b", "demo", "/synthetic", "bash", "node"]) {
    assert.ok(!text.includes(s), `state leaks ${s}`);
  }
});

test("CAS: a concurrent writer makes this scan unsaved; a live foreign lease makes it passive", async () => {
  const api = fakeApi(world());
  await scanAt(api, T0);
  const realRead = api.readTextFile;
  api.readTextFile = async (p) => { const t = await realRead(p); api.files.set(p, t + " "); return t; };
  let r = await scanAt(api, T0 + SCAN_MS);
  assert.equal(r.saved, false);
  api.readTextFile = realRead;
  const s = parseState(api.files.get(PATH)).state;
  s.lease = { owner: "copy-other", until: T0 + 10 * SCAN_MS };
  api.files.set(PATH, serializeState(s));
  r = await scanAt(api, T0 + 2 * SCAN_MS);
  assert.equal(r.passive, true);
  assert.deepEqual(api.calls.run, []);
});

// ---------- explicit actions with fresh recheck ----------

async function agedApi(mutateWorld) {
  const w = world();
  if (mutateWorld) mutateWorld(w);
  const api = fakeApi(w);
  await scanRange(api, T0, T0 + MIN_IDLE_MS, MAX_GAP_MS);
  return { w, api, now: T0 + MIN_IDLE_MS + 1000 };
}
const doAct = (api, now, tabId, action) => act(api, { owner: OWNER, path: PATH, now, tabId, action });

test("close: an aged plain shell is closed by exact id, without confirmed", async () => {
  const { api, now } = await agedApi();
  const r = await doAct(api, now, "tA", "close");
  assert.deepEqual(r, { ok: true, why: null });
  assert.deepEqual(api.calls.run, [["tab.close", { id: "tA" }]]);
  assert.ok(!("confirmed" in api.calls.run[0][1]));
});

test("close is refused for agents; settle is allowed and keeps the process", async () => {
  const { api, now } = await agedApi();
  assert.equal((await doAct(api, now, "tB", "close")).why, "agent");
  const r = await doAct(api, now, "tB", "settle");
  assert.equal(r.ok, true);
  assert.deepEqual(api.calls.run, [["tab.settle", { id: "tB" }]]);
});

const refusals = [
  ["tab got focus since the last scan", (w) => { w.focused.tab = "tA"; }, "focused"],
  ["a draft was typed", (w) => { w.screens.t1 += "rm -rf build"; }, "changed"],
  ["a background child appeared", (w) => { w.children[101] = true; }, "changed"],
  ["a foreground job started", (w) => { w.core[0].foreground = { pid: 900, name: "sleep" }; }, "changed"],
  ["a pane was added", (w) => { w.spaces[0].tabs[0].panes = 2; w.panes.push({ pane: "pZ", tab: "tA", terminal: null }); }, "changed"],
  ["the tab became pinned", (w) => { w.terminals[0].labels["herdr.pinned"] = ""; }, "pinned"],
  ["the space is now down to one tab", (w) => { w.spaces[0].tabs = [w.spaces[0].tabs[0]]; }, "last-tab"],
  ["the tab is gone", (w) => { w.spaces[0].tabs.shift(); }, "tab-gone"],
  ["the machine layout is unavailable", (w) => { w.machines[0].layout = "unavailable"; }, "space-roster-incomplete"],
  ["core is unreachable", (w) => { w.hcFails = true; }, "process-unavailable"],
];
for (const [name, mutate, why] of refusals) {
  test(`close recheck refuses when ${name}`, async () => {
    const { w, api, now } = await agedApi();
    mutate(w);
    const r = await doAct(api, now, "tA", "close");
    assert.equal(r.ok, false);
    assert.equal(r.why, why);
    assert.deepEqual(api.calls.run, []);
  });
}

test("close recheck refuses on stale observation, unknown action, bad id, and non-clean prompt", async () => {
  const { api, now } = await agedApi();
  assert.equal((await doAct(api, now + 10 * MAX_GAP_MS, "tA", "close")).why, "observation-stale");
  assert.equal((await doAct(api, now, "tA", "kill")).why, "unknown-action");
  assert.equal((await doAct(api, now, "", "close")).why, "bad-id");
  const b = await agedApi((w) => { w.screens.t1 = "output\nhalf-typed command"; });
  assert.equal((await doAct(b.api, b.now, "tA", "close")).why, "prompt-not-clean");
  assert.deepEqual(api.calls.run, []);
  assert.deepEqual(b.api.calls.run, []);
});

test("actions are refused under threshold and when another copy holds the lease", async () => {
  const w = world();
  const api = fakeApi(w);
  await scanRange(api, T0, T0 + 10 * SCAN_MS);
  assert.equal((await doAct(api, T0 + 10 * SCAN_MS + 1, "tA", "settle")).why, "under-threshold");
  const s = parseState(api.files.get(PATH)).state;
  s.lease = { owner: "copy-other", until: T0 + 100 * SCAN_MS };
  api.files.set(PATH, serializeState(s));
  assert.equal((await doAct(api, T0 + 11 * SCAN_MS, "tA", "settle")).why, "another-observer");
  assert.deepEqual(api.calls.run, []);
});

test("remote tabs are review-only", async () => {
  const { api, now } = await agedApi((w) => {
    w.machines.push({ name: "box", layout: "ready" });
    w.spaces.push({ id: "box/s1", name: "r", machine: "box", active: false, tabs: [
      { id: "box/tR", name: "r1", active: true, named: false, panes: 1, settled: false, status: "idle", changed_at: 1 },
      { id: "box/tR2", name: "r2", active: false, named: false, panes: 1, settled: false, status: "idle", changed_at: 1 },
    ] });
    w.panes.push({ pane: "box/p1", tab: "box/tR", terminal: "box/t1", status: null });
    w.panes.push({ pane: "box/p2", tab: "box/tR2", terminal: "box/t2", status: null });
    w.terminals.push({ address: "box/t1", labels: { "herdr.tab": "tR" }, state: "live" });
    w.terminals.push({ address: "box/t2", labels: { "herdr.tab": "tR2" }, state: "live" });
  });
  const r = await scanAt(api, now);
  assert.equal(row(r, "box/tR").candidate, true);
  assert.ok(row(r, "box/tR").closeBlockers.includes("remote"));
  assert.equal((await doAct(api, now, "box/tR", "close")).why, "remote");
});

test("promptLooksClean is conservative", () => {
  assert.equal(promptLooksClean("a\nuser@host:~$ "), true);
  assert.equal(promptLooksClean("❯"), true);
  assert.equal(promptLooksClean("user@host:~$ git sta"), false);
  assert.equal(promptLooksClean(""), false);
  assert.equal(promptLooksClean(null), false);
  assert.equal(promptLooksClean("x".repeat(300) + "$"), false);
});

test("observe is pure: prior state is not mutated", () => {
  const prev = freshState(T0, "s");
  const before = JSON.stringify(prev);
  observe(prev, { spaces: [], terminals: new Map(), agents: [], screens: new Map(), children: new Map(), focusedTab: null }, T0);
  assert.equal(JSON.stringify(prev), before);
});
