// Every unpinned tab is disposable by default: once the mod is mounted its
// close countdown runs, with no labels, props or arming at all. What can still
// stop the final close is a specific, visible exception, re-proved fresh at
// action time.
import test from "node:test";
import assert from "node:assert/strict";
import { MAX_GAP_MS, SCAN_MS, HOUR, parseState, serializeState } from "../mods/tab-steward/policy.js";
import { pass, parseProof, STATE_FILE, MONITOR_PROOF_FILE } from "../mods/tab-steward/adapter.js";
import { T0, world, fakeApi, rich } from "./fake-herdr.js";

const PATH = `/synthetic-home/${STATE_FILE}`;
const MON = `/synthetic-home/${MONITOR_PROOF_FILE}`;
const OWNER = "copy-test";
const TH = HOUR;
const PROMPT = "user@box:~$";

const at = (api, now, o = {}) => pass(api, { owner: OWNER, path: PATH, clock: () => now, thresholdMs: TH, ...o });
async function run(api, from, to, o = {}, step = MAX_GAP_MS) {
  let r;
  for (let now = from; now <= to; now += step) r = await at(api, now, o);
  return r;
}
const row = (r, id) => r.rows.find((x) => x.id === id);
const closes = (api) => api.calls.run.filter((c) => c[0] === "tab.close");
const settles = (api) => api.calls.run.filter((c) => c[0] === "tab.settle");

// Herdr marks a settled tab settled; the shared fake only models closes.
function settling(w, api) {
  const real = api.run;
  api.run = async (name, args) => {
    const r = await real(name, args);
    if (name === "tab.settle") for (const s of w.spaces) for (const t of s.tabs) if (t.id === args.id) t.settled = true;
    return r;
  };
  return api;
}

// A second ordinary local shell tab, tC on t3, with nothing on it but a prompt.
function addShell(w, { id = "tC", term = "t3", pid = 103, labels = {} } = {}) {
  w.spaces[0].tabs.push({ id, name: `shell-${id}`, active: false, named: true, panes: 1, settled: false, status: "idle", changed_at: 1000 });
  w.panes.push({ pane: `p${id}`, tab: id, terminal: term, status: null, app: null, focused: false });
  w.terminals.push({ address: term, labels: { "herdr.space": "s1", "herdr.tab": id }, state: "live" });
  w.core.push(rich(term, pid, "bash", { "herdr.space": "s1", "herdr.tab": id, ...labels }));
  w.screens[term] = "user@box:~$ ";
  w.children[pid] = false;
  return w;
}

// ---------- unlabeled tabs count down ----------

test("an ordinary unlabeled shell tab starts its countdown on the first pass and it progresses", async () => {
  const w = world();
  assert.ok(!w.core.some((c) => Object.keys(c.labels).some((k) => k.startsWith("herdr.disposable"))), "no labels at all");
  const api = fakeApi(w);
  let r = await at(api, T0);
  assert.equal(row(r, "tA").countdown, true);
  assert.equal(row(r, "tA").closeExempt, null);
  assert.equal(row(r, "tA").closeIdleMs, 0);
  r = await run(api, T0 + MAX_GAP_MS, T0 + 10 * MAX_GAP_MS);
  assert.equal(row(r, "tA").closeIdleMs, 10 * MAX_GAP_MS);
  // The agent tab counts down too; its exception is shown, not hidden.
  assert.equal(row(r, "tB").countdown, true);
  assert.ok(row(r, "tB").closeBlockers.includes("agent"));
  // The focused tab restarts on every pass, like its idle clock.
  assert.equal(row(r, "tX").closeIdleMs, 0);
  assert.deepEqual(api.calls.run, [], "nothing before the threshold");
});

test("pgrep runs for unlabeled local plain shells without any designation", async () => {
  const api = fakeApi(world());
  await at(api, T0);
  const pids = api.calls.exec.map((c) => c[2]).sort();
  assert.deepEqual(pids, ["101", "109"], "both bash and zsh roots, not the node agent");
});

// ---------- the threshold, and what happens at it ----------

test("unlabeled shell: no attempt of any kind one pass before the threshold", async () => {
  const w = world();
  const api = settling(w, fakeApi(w));
  const r = await run(api, T0, T0 + TH - MAX_GAP_MS);
  assert.ok(row(r, "tA").closeIdleMs < TH);
  assert.equal(row(r, "tA").settleInstead, false);
  assert.deepEqual(api.calls.run, []);
});

test("unlabeled shell at the threshold: never closed; input-unproven is shown and it is settled instead", async () => {
  const w = world();
  const api = settling(w, fakeApi(w));
  const r = await run(api, T0, T0 + TH);
  assert.deepEqual(row(r, "tA").closeBlockers, ["input-unproven"]);
  assert.equal(row(r, "tA").closeEligible, false);
  assert.equal(row(r, "tA").settleInstead, true);
  assert.deepEqual(closes(api), []);
  assert.deepEqual(settles(api), [["tab.settle", { id: "tA" }]]);
  assert.equal(r.action.kind, "settle");
  assert.equal(r.action.ok, true);
  assert.equal(r.action.instead, "input-unproven");
  // Later passes: still counting, still never closed, not settled twice.
  const r2 = await run(api, T0 + TH + MAX_GAP_MS, T0 + 3 * TH);
  assert.equal(row(r2, "tA").settled, true);
  assert.deepEqual(row(r2, "tA").closeBlockers, ["input-unproven"]);
  assert.deepEqual(closes(api), []);
  assert.equal(settles(api).length, 1);
});

test("settle-instead still needs a fresh, unchanged App view (focus moved: refused)", async () => {
  const w = world();
  const api = settling(w, fakeApi(w));
  await run(api, T0, T0 + TH - MAX_GAP_MS);
  const real = api.writeTextFile;
  api.writeTextFile = async (...a) => { await real(...a); if (a[0] === PATH) { w.focused = { ...w.focused, tab: "tA" }; api.writeTextFile = real; } };
  const r = await at(api, T0 + TH);
  assert.equal(r.action.why, "moved");
  assert.equal(r.action.instead, "input-unproven");
  assert.deepEqual(api.calls.run, []);
});

test("the optional prompt evidence turns the same unlabeled countdown into a real close", async () => {
  const w = world();
  const api = fakeApi(w);
  await run(api, T0, T0 + TH - MAX_GAP_MS);
  // Added late: a label change restarts the clock, so evidence never buys time.
  w.core[0].labels["herdr.idle.prompt"] = PROMPT;
  let r = await at(api, T0 + TH);
  assert.equal(row(r, "tA").closeIdleMs, 0);
  assert.deepEqual(api.calls.run, []);
  r = await run(api, T0 + TH + MAX_GAP_MS, T0 + 2 * TH);
  assert.deepEqual(closes(api), [["tab.close", { id: "tA" }]]);
  assert.equal(r.action.verified, true);
});

// ---------- explicit exemptions ----------

for (const [name, mutate] of [
  ["Core pin (even empty)", (w) => { w.core[0].labels["herdr.pinned"] = ""; }],
  ["App pin", (w) => { w.terminals[0].labels["herdr.pinned"] = ""; }],
]) {
  test(`exempt: a ${name} stops the countdown entirely`, async () => {
    const w = world();
    mutate(w);
    const api = settling(w, fakeApi(w));
    const r = await run(api, T0, T0 + 3 * TH);
    assert.equal(row(r, "tA").closeExempt, "pinned");
    assert.equal(row(r, "tA").countdown, false);
    assert.deepEqual(api.calls.run, []);
  });
}

test("exempt: an agent pin stops that tab's countdown", async () => {
  const w = world();
  w.agents[0].pinned = true;
  const r = await run(fakeApi(w), T0, T0 + 2 * TH);
  assert.equal(row(r, "tB").closeExempt, "pinned");
  assert.equal(row(r, "tB").countdown, false);
});

for (const [name, mutate, restore, why] of [
  ["last tab", (w) => { w.spaces[0].tabs = [w.spaces[0].tabs[0]]; w.focused.tab = null; },
    (w, keep) => { w.spaces[0].tabs.push(keep[1]); }, "last-tab"],
  ["last visible tab", (w) => { w.spaces[0].tabs[1].settled = true; w.spaces[0].tabs[2].settled = true; },
    (w) => { w.spaces[0].tabs[1].settled = false; }, "last-visible-tab"],
]) {
  test(`exempt while protected: ${name} (${why}); a sibling appearing needs a full new threshold`, async () => {
    const w = world();
    w.core[0].labels["herdr.idle.prompt"] = PROMPT; // even with evidence
    const keep = w.spaces[0].tabs.slice();
    mutate(w);
    const api = settling(w, fakeApi(w));
    let r = await run(api, T0, T0 + 2 * TH);
    assert.equal(row(r, "tA").closeExempt, why);
    assert.equal(row(r, "tA").countdown, false);
    assert.ok(row(r, "tA").closeBlockers.includes(why));
    assert.deepEqual(api.calls.run, []);
    // A sibling appears (or is unsettled): the protection lifts and the
    // countdown starts from zero — it never inherits the protected time.
    restore(w, keep);
    r = await at(api, T0 + 2 * TH + MAX_GAP_MS);
    assert.equal(row(r, "tA").closeExempt, null);
    assert.equal(row(r, "tA").closeIdleMs, 0);
    assert.equal(row(r, "tA").reset, "changed", "the protection is in the fingerprint");
    r = await run(api, T0 + 2 * TH + 2 * MAX_GAP_MS, T0 + 3 * TH);
    assert.ok(row(r, "tA").closeIdleMs < TH);
    assert.deepEqual(api.calls.run, [], "no attempt before a full threshold");
    r = await run(api, T0 + 3 * TH + MAX_GAP_MS, T0 + 3 * TH + 2 * MAX_GAP_MS);
    assert.deepEqual(closes(api), [["tab.close", { id: "tA" }]]);
  });
}

test("the active, focused tab never reaches the threshold", async () => {
  const w = world();
  w.core[2].labels["herdr.idle.prompt"] = "x$";
  const api = settling(w, fakeApi(w));
  const r = await run(api, T0, T0 + 3 * TH);
  assert.equal(row(r, "tX").closeIdleMs, 0);
  assert.ok(api.calls.run.every((c) => c[1].id !== "tX"));
});

// ---------- known draft, workload, missing evidence: no close, no settle ----------

const hazards = [
  ["a draft on a tab with a declared prompt", (w) => { w.core[0].labels["herdr.idle.prompt"] = PROMPT; w.screens.t1 += "rm -rf build"; }, "prompt-mismatch"],
  ["a foreground job", (w) => { w.core[0].foreground = { pid: 900, name: "vim", argv: ["vim"], cwd: "/synthetic" }; }, "foreground-job"],
  ["child processes", (w) => { w.children[101] = true; }, "child-processes"],
  ["pgrep unavailable", (w) => { w.children[101] = undefined; }, "children-unknown"],
  ["a sub-agent descendant", (w) => { w.core.push(rich("t7", 107, "node", {}, { parent: "t1" })); w.terminals.push({ address: "t7", labels: {}, state: "live" }); }, "has-descendants"],
  ["a root that is not a shell", (w) => { w.core[0].foreground.name = "python3"; w.core[0].argv = ["python3"]; }, "not-a-plain-shell"],
  ["an unrelated terminal without details (topology unknown)", (w) => { w.getFails.add("t9"); }, "inventory-incomplete"],
];
for (const [name, mutate, why] of hazards) {
  test(`hazard: ${name} is shown (${why}) and gets neither close nor settle`, async () => {
    const w = world();
    mutate(w);
    const api = settling(w, fakeApi(w));
    const r = await run(api, T0, T0 + 2 * TH);
    assert.ok(row(r, "tA").closeBlockers.includes(why), `${row(r, "tA").closeBlockers}`);
    assert.equal(row(r, "tA").settleInstead, false);
    assert.deepEqual(api.calls.run, []);
  });
}

test("hazard: a busy agent restarts its countdown on every pass", async () => {
  const w = world();
  w.agents[0].status = "working";
  const r = await run(fakeApi(w), T0, T0 + 2 * TH);
  assert.equal(row(r, "tB").closeIdleMs, 0);
  assert.equal(row(r, "tB").reset, "agent-working");
});

test("remote tabs count down for review but are never closed or settled", async () => {
  const w = world();
  w.machines.push({ name: "box", layout: "ready" });
  w.remoteGet = true;
  w.spaces.push({ id: "box/s1", name: "r", machine: "box", active: false, tabs: [
    { id: "box/tR", name: "r1", active: true, panes: 1, settled: false, status: "idle", changed_at: 1 },
    { id: "box/tR2", name: "r2", active: false, panes: 1, settled: false, status: "idle", changed_at: 1 },
  ] });
  w.panes.push({ pane: "box/p2", tab: "box/tR2", terminal: "box/t2" }, { pane: "box/p1", tab: "box/tR", terminal: "box/t1" });
  w.terminals.push({ address: "box/t2", labels: { "herdr.tab": "tR2" }, state: "live" }, { address: "box/t1", labels: { "herdr.tab": "tR" }, state: "live" });
  w.core.push(rich("box/t2", 502, "bash", { "herdr.tab": "tR2" }), rich("box/t1", 501, "bash", { "herdr.tab": "tR" }));
  w.screens["box/t2"] = "$";
  w.screens["box/t1"] = "$";
  w.applyClose = false;
  const api = settling(w, fakeApi(w));
  const r = await run(api, T0, T0 + 2 * TH);
  assert.equal(row(r, "box/tR2").countdown, true);
  assert.ok(row(r, "box/tR2").closeIdleMs >= TH);
  assert.ok(row(r, "box/tR2").closeBlockers.includes("remote"));
  assert.ok(api.calls.run.every((c) => !c[1].id.startsWith("box/")));
  assert.ok(api.calls.exec.every((c) => !["501", "502"].includes(c[2])), "no local pgrep of a remote pid");
});

// ---------- errors, gaps and old state never grant time ----------

test("an unreadable screen restarts the countdown", async () => {
  const w = world();
  const api = settling(w, fakeApi(w));
  await run(api, T0, T0 + TH - 2 * MAX_GAP_MS);
  const s = w.screens.t1;
  delete w.screens.t1;
  let r = await at(api, T0 + TH - MAX_GAP_MS);
  assert.equal(row(r, "tA").reset, "screen-unread");
  w.screens.t1 = s;
  r = await at(api, T0 + TH);
  assert.ok(row(r, "tA").closeIdleMs < TH);
  assert.deepEqual(api.calls.run, []);
});

test("an observation gap restarts every countdown", async () => {
  const w = world();
  const api = settling(w, fakeApi(w));
  await run(api, T0, T0 + TH - MAX_GAP_MS);
  const r = await at(api, T0 + TH - MAX_GAP_MS + MAX_GAP_MS + 1);
  assert.equal(r.globalReset, "observation-gap");
  assert.equal(row(r, "tA").closeIdleMs, 0);
  assert.deepEqual(api.calls.run, []);
});

test("a failed pass restarts every countdown, even inside 150 s", async () => {
  const w = world();
  const api = settling(w, fakeApi(w));
  const memory = {};
  await run(api, T0, T0 + TH - 2 * MAX_GAP_MS, { memory });
  w.hcFails = true;
  await at(api, T0 + TH - MAX_GAP_MS, { memory });
  w.hcFails = false;
  const r = await at(api, T0 + TH, { memory });
  assert.equal(row(r, "tA").closeIdleMs, 0);
  assert.deepEqual(api.calls.run, []);
});

test("another copy's live lease keeps this one passive; an expired one grants no time", async () => {
  const w = world();
  const api = settling(w, fakeApi(w));
  await run(api, T0, T0 + TH - MAX_GAP_MS, { owner: "copy-old" });
  let r = await at(api, T0 + TH - MAX_GAP_MS + SCAN_MS);
  assert.equal(r.passive, true);
  // The old copy is gone for longer than the lease: clocks restart for us.
  r = await at(api, T0 + 2 * TH);
  assert.equal(r.globalReset, "observation-gap");
  assert.equal(row(r, "tA").closeIdleMs, 0);
  assert.deepEqual(api.calls.run, []);
});

// ---------- fair choice ----------

test("fair choice: the longest countdown closes first, the next one on a later pass", async () => {
  const w = addShell(world());
  w.core[0].labels["herdr.idle.prompt"] = PROMPT;
  const api = fakeApi(w);
  // tA counts down from T0; tC only gets its evidence (and a restart) later.
  await at(api, T0);
  w.core[3].labels["herdr.idle.prompt"] = PROMPT;
  await run(api, T0 + MAX_GAP_MS, T0 + TH);
  assert.deepEqual(closes(api), [["tab.close", { id: "tA" }]]);
  await run(api, T0 + TH + MAX_GAP_MS, T0 + TH + 2 * MAX_GAP_MS);
  assert.deepEqual(closes(api), [["tab.close", { id: "tA" }], ["tab.close", { id: "tC" }]]);
});

test("fair choice: a blocked tab with the longest countdown never stands in front of an eligible one", async () => {
  const w = addShell(world(), { labels: { "herdr.idle.prompt": PROMPT } });
  w.children[101] = true; // tA: workload, and it sorts first by id
  const api = fakeApi(w);
  const r = await run(api, T0, T0 + TH);
  assert.ok(row(r, "tA").closeBlockers.includes("child-processes"));
  assert.equal(row(r, "tA").closeIdleMs, row(r, "tC").closeIdleMs);
  assert.deepEqual(closes(api), [["tab.close", { id: "tC" }]]);
});

test("fair choice: a real close always goes before a settle-instead, one action per pass", async () => {
  const w = addShell(world(), { labels: { "herdr.idle.prompt": PROMPT } });
  const api = settling(w, fakeApi(w));
  // Both are due at T0 + TH: tA (unlabeled) may only be settled, tC closed.
  let r = await run(api, T0, T0 + TH);
  assert.equal(row(r, "tA").settleInstead, true);
  assert.equal(r.action.kind, "close");
  r = await at(api, T0 + TH + MAX_GAP_MS);
  assert.equal(r.action.instead, "input-unproven");
  assert.deepEqual(closes(api), [["tab.close", { id: "tC" }]]);
  assert.equal(api.calls.run[0][0], "tab.close");
  assert.deepEqual(settles(api), [["tab.settle", { id: "tA" }]]);
  assert.equal(api.calls.run.length, 2);
});

// ---------- the monitor proof shows countdowns ----------

test("monitor proof: counts running countdowns and settle-instead rows, unlabeled", async () => {
  const w = world();
  const api = settling(w, fakeApi(w));
  for (let now = T0; now <= T0 + TH; now += MAX_GAP_MS) {
    await pass(api, { owner: OWNER, path: PATH, proofPath: MON, clock: () => now, thresholdMs: TH });
  }
  const p = parseProof(api.files.get(MON));
  assert.equal(p.last.countdowns, 3, "every unpinned tab counts down");
  assert.ok(p.countdownObservations >= 3 * p.savedPasses);
  assert.equal(p.settleInsteadObservations, 1);
  assert.equal(p.closeAttempts, 0);
  assert.equal(p.actionsCompleted, 1);
});

// ---------- settle-instead re-proves the shell fresh, like a close ----------

// Mutate right after the pass saves its observation (before any fresh read).
const afterSave = (mutate) => (w, api) => {
  const real = api.writeTextFile;
  api.writeTextFile = async (...a) => { await real(...a); if (a[0] === PATH) { mutate(w); api.writeTextFile = real; } };
};
// Mutate while the pass reads the state back: after the first fresh Core
// read, screen read and pgrep, before the second ones.
const duringFinalStateRead = (mutate) => (w, api) => {
  const realW = api.writeTextFile;
  api.writeTextFile = async (...a) => {
    await realW(...a);
    if (a[0] !== PATH) return;
    api.writeTextFile = realW;
    const realR = api.readTextFile;
    api.readTextFile = async (p) => { const t = await realR(p); mutate(w); api.readTextFile = realR; return t; };
  };
};

const lateRaces = [
  ["after the save", "a child process starts", afterSave, (w) => { w.children[101] = true; }, "child-processes"],
  ["after the save", "pgrep stops working", afterSave, (w) => { w.children[101] = undefined; }, "children-unknown"],
  ["after the save", "the screen changes (input or output)", afterSave, (w) => { w.screens.t1 += "git pu"; }, "screen-changed"],
  ["after the save", "a foreground job starts", afterSave, (w) => { w.core[0].foreground = { pid: 900, name: "vim", argv: ["vim"], cwd: "/synthetic" }; }, "core-moved"],
  ["after the save", "a Core-only descendant goes live", afterSave, (w) => { w.core.push(rich("t50", 150, "node", {}, { parent: "t1" })); }, "core-moved"],
  ["after the save", "a Core-only pin appears", afterSave, (w) => { w.core[0].labels["herdr.pinned"] = ""; }, "core-moved"],
  ["during the last state read", "a child process starts", duringFinalStateRead, (w) => { w.children[101] = true; }, "child-processes"],
  ["during the last state read", "a foreground job starts", duringFinalStateRead, (w) => { w.core[0].foreground = { pid: 900, name: "vim", argv: ["vim"], cwd: "/synthetic" }; }, "core-moved"],
  ["during the last state read", "the screen changes", duringFinalStateRead, (w) => { w.screens.t1 += "x"; }, "screen-changed"],
  ["after the save", "the other visible tabs get settled", afterSave, (w) => { w.spaces[0].tabs[1].settled = true; w.spaces[0].tabs[2].settled = true; }, "moved"],
];
for (const [when, name, hook, mutate, why] of lateRaces) {
  test(`settle-instead refused when, ${when}, ${name} (${why})`, async () => {
    const w = world();
    const api = settling(w, fakeApi(w));
    await run(api, T0, T0 + TH - MAX_GAP_MS);
    hook(mutate)(w, api);
    const r = await at(api, T0 + TH);
    assert.equal(r.action.kind, "settle");
    assert.equal(r.action.instead, "input-unproven");
    assert.equal(r.action.why, why);
    assert.deepEqual(api.calls.run, []);
  });
}

test("settle-instead refused when the screen changes after its second pgrep (the last await)", async () => {
  const w = world();
  const api = settling(w, fakeApi(w));
  await run(api, T0, T0 + TH - MAX_GAP_MS);
  let n = 0;
  const realExec = api.exec;
  api.exec = async (...a) => { const r = await realExec(...a); if (a[1][1] === "101" && ++n === 3) w.screens.t1 += "rm -rf build"; return r; };
  const r = await at(api, T0 + TH);
  assert.equal(n, 3, "snapshot, first recheck, second recheck");
  assert.equal(r.action.why, "screen-changed");
  assert.deepEqual(api.calls.run, []);
});

test("settle-instead needs no prompt proof, reserves no close attempt, and never closes", async () => {
  const w = world();
  const api = settling(w, fakeApi(w));
  const memory = {};
  await run(api, T0, T0 + TH - MAX_GAP_MS, { memory });
  api.calls.exec.length = 0;
  const r = await at(api, T0 + TH, { memory });
  assert.equal(r.action.ok, true);
  assert.equal(r.action.instead, "input-unproven");
  const st = parseState(api.files.get(PATH)).state;
  assert.deepEqual(st.closeTried, {}, "a settle reserves nothing");
  assert.ok(!memory.attempted?.has("tA"));
  assert.deepEqual(closes(api), []);
  assert.equal(api.calls.exec.filter((c) => c[2] === "101").length, 3, "pgrep re-proved twice before the settle");
});

test("genuine close stays gated: a late prompt mismatch still aborts it after the reservation", async () => {
  const w = world();
  w.core[0].labels["herdr.idle.prompt"] = PROMPT;
  const api = fakeApi(w);
  await run(api, T0, T0 + TH - MAX_GAP_MS);
  let n = 0;
  const realExec = api.exec;
  api.exec = async (...a) => { const r = await realExec(...a); if (a[1][1] === "101" && ++n === 3) w.screens.t1 = "user@box:~$ ls"; return r; };
  const r = await at(api, T0 + TH);
  assert.equal(r.action.kind, "close");
  assert.equal(r.action.why, "screen-changed");
  assert.deepEqual(api.calls.run, []);
  assert.ok(Number.isFinite(parseState(api.files.get(PATH)).state.closeTried.tA), "the close attempt was spent");
});

// ---------- (1) explicit opt-out and legacy labels ----------

for (const [name, mutate] of [
  ["Core herdr.disposable=0", (w) => { w.core[0].labels["herdr.disposable"] = "0"; }],
  ["Core herdr.disposable empty", (w) => { w.core[0].labels["herdr.disposable"] = ""; }],
  ["App-only herdr.disposable=no", (w) => { w.terminals[0].labels["herdr.disposable"] = "no"; }],
]) {
  test(`opt-out (${name}): no countdown, no close, no settle-instead, even with prompt evidence`, async () => {
    const w = world();
    w.core[0].labels["herdr.idle.prompt"] = PROMPT;
    mutate(w);
    const api = settling(w, fakeApi(w));
    const r = await run(api, T0, T0 + 3 * TH);
    assert.equal(row(r, "tA").closeExempt, "opted-out");
    assert.equal(row(r, "tA").countdown, false);
    assert.ok(row(r, "tA").closeBlockers.includes("opted-out"));
    assert.equal(row(r, "tA").settleInstead, false);
    assert.deepEqual(api.calls.run, []);
  });
}

test("an opt-out is not a protection: the tab is still listed idle, only cleanup skips it", async () => {
  const w = world();
  w.core[0].labels["herdr.disposable"] = "0";
  const api = settling(w, fakeApi(w));
  const r = await run(api, T0, T0 + 2 * TH);
  assert.deepEqual(row(r, "tA").protections, []);
  assert.equal(row(r, "tA").actionable, true);
  assert.equal(row(r, "tA").closeExempt, "opted-out");
  assert.deepEqual(api.calls.run, []);
});

test("lifting an opt-out (or a pin) starts a full new countdown", async () => {
  for (const [label, value] of [["herdr.disposable", "0"], ["herdr.pinned", ""]]) {
    const w = world();
    w.core[0].labels["herdr.idle.prompt"] = PROMPT;
    w.core[0].labels[label] = value;
    const api = fakeApi(w);
    await run(api, T0, T0 + 2 * TH);
    delete w.core[0].labels[label];
    let r = await at(api, T0 + 2 * TH + MAX_GAP_MS);
    assert.equal(row(r, "tA").closeExempt, null);
    assert.equal(row(r, "tA").closeIdleMs, 0, `${label}: from zero`);
    r = await run(api, T0 + 2 * TH + 2 * MAX_GAP_MS, T0 + 3 * TH);
    assert.deepEqual(closes(api), [], `${label}: nothing before a full threshold`);
    await run(api, T0 + 3 * TH + MAX_GAP_MS, T0 + 3 * TH + 2 * MAX_GAP_MS);
    assert.deepEqual(closes(api), [["tab.close", { id: "tA" }]], `${label}: then closed`);
  }
});

test("an opt-out arriving after the save stops a settle-instead (core-moved)", async () => {
  const w = world();
  const api = settling(w, fakeApi(w));
  await run(api, T0, T0 + TH - MAX_GAP_MS);
  afterSave((x) => { x.core[0].labels["herdr.disposable"] = "0"; })(w, api);
  const r = await at(api, T0 + TH);
  assert.equal(r.action.why, "core-moved");
  assert.deepEqual(api.calls.run, []);
});

test("a leftover legacy prompt without herdr.disposable is not evidence: never closed", async () => {
  const w = world();
  w.core[0].labels["herdr.disposable.prompt"] = PROMPT; // designation was removed
  const api = settling(w, fakeApi(w));
  const r = await run(api, T0, T0 + 2 * TH);
  assert.deepEqual(row(r, "tA").closeBlockers, ["input-unproven"]);
  assert.deepEqual(closes(api), []);
  assert.deepEqual(settles(api), [["tab.settle", { id: "tA" }]], "reversible only");
});

test("the legacy pair (herdr.disposable=1 + its prompt) is still prompt evidence", async () => {
  const w = world();
  w.core[0].labels["herdr.disposable"] = "1";
  w.core[0].labels["herdr.disposable.prompt"] = PROMPT;
  const api = fakeApi(w);
  const r = await run(api, T0, T0 + TH);
  assert.equal(r.action.verified, true);
  assert.deepEqual(closes(api), [["tab.close", { id: "tA" }]]);
});

test("labels missing from hc get are already rejected by coreDetail: details-unavailable, no action", async () => {
  const w = world();
  delete w.core[0].labels;
  const api = settling(w, fakeApi(w));
  const r = await run(api, T0, T0 + 2 * TH);
  assert.ok(row(r, "tA").reviewOnly.includes("details-unavailable"));
  assert.ok(row(r, "tA").closeBlockers.includes(row(r, "tA").reviewOnly[0]));
  assert.equal(row(r, "tA").actionable, false);
  assert.deepEqual(api.calls.run, []);
});

// ---------- (2) an inventory gap is already an idle-clock reset ----------

test("a one-pass inventory gap restarts the countdown (review-only is fingerprinted); a full threshold follows", async () => {
  const w = world();
  w.core[0].labels["herdr.idle.prompt"] = PROMPT;
  const api = fakeApi(w);
  await run(api, T0, T0 + TH - 2 * MAX_GAP_MS);
  w.getFails.add("t9");
  let r = await at(api, T0 + TH - MAX_GAP_MS);
  assert.equal(row(r, "tA").reset, "changed");
  assert.ok(row(r, "tA").closeBlockers.includes("inventory-incomplete"));
  w.getFails.delete("t9");
  r = await at(api, T0 + TH);
  assert.equal(row(r, "tA").reset, "changed", "and again when it clears");
  assert.equal(row(r, "tA").closeIdleMs, 0);
  r = await run(api, T0 + TH + MAX_GAP_MS, T0 + 2 * TH - MAX_GAP_MS);
  assert.deepEqual(closes(api), []);
  await at(api, T0 + 2 * TH);
  assert.deepEqual(closes(api), [["tab.close", { id: "tA" }]]);
});

// ---------- (4) a refused settle-instead can't monopolize the passes ----------

test("a persistently refused settle-instead backs off, so another due tab gets its turn", async () => {
  const w = addShell(world());
  const api = settling(w, fakeApi(w));
  const real = api.run;
  api.run = async (name, args) => (name === "tab.settle" && args.id === "tA" ? { ok: false, error: "nope" } : real(name, args));
  const memory = {};
  await run(api, T0, T0 + TH, { memory });
  assert.deepEqual(api.calls.run, [], "the fake refusal is not recorded as a call");
  let r = await at(api, T0 + TH + SCAN_MS, { memory });
  assert.equal(r.action.instead, "input-unproven");
  assert.equal(r.action.tabId, "tC", "tA (refused at T0 + TH) waits; tC goes");
  assert.deepEqual(settles(api), [["tab.settle", { id: "tC" }]]);
});

test("settle-instead backoff is bounded and exponential (2, 4, 8 … 64 scans)", async () => {
  const w = world();
  const api = settling(w, fakeApi(w));
  let tries = 0;
  const real = api.run;
  api.run = async (name, args) => { if (name === "tab.settle") { tries++; return { ok: false, error: "nope" }; } return real(name, args); };
  const memory = {};
  await run(api, T0, T0 + TH - MAX_GAP_MS, { memory });
  await run(api, T0 + TH, T0 + TH + 40 * SCAN_MS, { memory }, SCAN_MS);
  assert.equal(tries, 5, "at 0, 2, 6, 14 and 30 scans");
  assert.equal(memory.backoff.get("tA").n, 5);
  await run(api, T0 + TH + 41 * SCAN_MS, T0 + TH + 300 * SCAN_MS, { memory }, SCAN_MS);
  assert.ok(memory.backoff.get("tA").n <= 6, "capped");
  assert.ok(tries <= 10);
});

// ---------- (5) close clocks across the upgrade ----------

// ---------- upgrading to always-on ----------

// Rewrite the saved state as an earlier build left it: the arm signature it
// saved, and (for a build that never counted down) no close clocks at all.
function savedBy(api, armSig, { clocks = true } = {}) {
  const st = parseState(api.files.get(PATH)).state;
  st.armSig = armSig;
  if (!clocks) for (const t of Object.values(st.tabs)) { delete t.closeFirst; delete t.closeKids; }
  api.files.set(PATH, serializeState(st));
}

for (const [name, sig] of [
  ["the production layout arm", "cd2|unpinned|props:unpinned-20261206T052040Z"],
  ["a layout arm without an armId", "cd2|unpinned|props:default"],
  ["a hand-confirmed unpinned arm", "cd2|unpinned|unpinned:k3j2h1"],
]) {
  test(`upgrade: ${name}'s running countdowns keep their accrued time`, async () => {
    const w = world();
    const api = settling(w, fakeApi(w));
    await run(api, T0, T0 + TH - MAX_GAP_MS);
    savedBy(api, sig);
    const r = await at(api, T0 + TH);
    assert.equal(row(r, "tA").closeIdleMs, TH, "no restart at the upgrade");
    assert.equal(r.action.instead, "input-unproven");
    assert.equal(r.action.ok, true, "due exactly when it would have been");
    assert.equal(parseState(api.files.get(PATH)).state.armSig, "cd2|unpinned");
  });
}

for (const [name, sig] of [
  ["an install that was never armed", null],
  ["a legacy labelled layout arm", "props:default"],
  ["a legacy hand arm", "armed:abc"],
  ["the interim untagged build", "cd2|props:default"],
]) {
  test(`upgrade: ${name} starts a full new countdown; nothing earlier is spent`, async () => {
    const w = world();
    w.core[0].labels["herdr.idle.prompt"] = PROMPT; // closable, so an instant close would show
    const api = fakeApi(w);
    await run(api, T0, T0 + 3 * TH, { thresholdMs: 4 * TH }); // idle history, nothing due
    savedBy(api, sig, { clocks: sig !== null });
    const st = parseState(api.files.get(PATH)).state;
    st.thresholdMs = TH;
    api.files.set(PATH, serializeState(st));
    let r = await at(api, T0 + 3 * TH + SCAN_MS);
    assert.equal(row(r, "tA").candidate, true, "the idle clock is kept");
    assert.equal(row(r, "tA").closeIdleMs, 0, "the countdown starts now");
    assert.deepEqual(api.calls.run, []);
    r = await run(api, T0 + 3 * TH + SCAN_MS + MAX_GAP_MS, T0 + 4 * TH);
    assert.deepEqual(api.calls.run, [], "no attempt before a full threshold");
    r = await at(api, T0 + 4 * TH + SCAN_MS);
    assert.deepEqual(closes(api), [["tab.close", { id: "tA" }]]);
  });
}

for (const delay of [1000, 30000, 59000]) {
  test(`upgrade reload: a new copy mounted ${delay / 1000} s after the old one's last pass keeps the countdown`, async () => {
    const w = world();
    const api = fakeApi(w);
    let last = T0;
    for (let t = T0; t <= T0 + TH - 3 * SCAN_MS; t += SCAN_MS) { await at(api, t, { owner: "copy-old" }); last = t; }
    savedBy(api, "cd2|unpinned|props:unpinned-20261206T052040Z");
    // The old copy is gone; the reloaded panel ticks every 60 s under its own owner.
    const seen = [];
    let r;
    for (let k = 0; k < 4; k++) {
      r = await at(api, last + delay + k * SCAN_MS, { owner: "copy-new" });
      seen.push(r.passive ? "passive" : r.globalReset ?? "ok");
    }
    assert.ok(!seen.includes("observation-gap"), seen.join(" "));
    assert.ok(seen.includes("ok"), "it took over");
    assert.equal(row(r, "tA").closeIdleMs, last + delay + 3 * SCAN_MS - T0, "no restart");
  });
}

test("upgrade: a carried-over countdown still restarts on a gap, like any other", async () => {
  const w = world();
  const api = fakeApi(w);
  await run(api, T0, T0 + TH - MAX_GAP_MS);
  savedBy(api, "cd2|unpinned|props:unpinned-20261206T052040Z");
  const r = await at(api, T0 + TH + MAX_GAP_MS);
  assert.equal(r.globalReset, "observation-gap");
  assert.equal(row(r, "tA").closeIdleMs, 0);
  assert.deepEqual(api.calls.run, []);
});

test("a child that comes and goes during an unpinned countdown restarts it (probes gate the close clock)", async () => {
  const w = world();
  w.core[0].labels["herdr.idle.prompt"] = PROMPT;
  const api = fakeApi(w);
  await run(api, T0, T0 + TH - 2 * MAX_GAP_MS);
  w.children[101] = true;
  let r = await at(api, T0 + TH - MAX_GAP_MS);
  assert.equal(row(r, "tA").closeIdleMs, 0);
  assert.equal(row(r, "tA").idleMs, TH - MAX_GAP_MS, "the idle clock itself is untouched");
  w.children[101] = false;
  r = await at(api, T0 + TH);
  assert.equal(row(r, "tA").closeIdleMs, 0);
  assert.deepEqual(closes(api), []);
});

test("an App-only opt-out arriving mid-pass stops a settle-instead at the final App compare (moved)", async () => {
  const w = world();
  const api = settling(w, fakeApi(w));
  await run(api, T0, T0 + TH - MAX_GAP_MS);
  afterSave((x) => { x.terminals[0].labels["herdr.disposable"] = "no"; })(w, api);
  const r = await at(api, T0 + TH);
  assert.equal(r.action.instead, "input-unproven");
  assert.equal(r.action.why, "moved");
  assert.deepEqual(api.calls.run, []);
  assert.ok(!api.files.get(PATH).includes("herdr.disposable"), "no label in the state file");
});
