// Auto-close of idle shells that carry the optional exact-prompt evidence.
// Unlabeled tabs: tests/default-disposable.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import { MAX_GAP_MS, SCAN_MS, HOUR, parseState, promptMatches, programName } from "../mods/tab-steward/policy.js";
import { pass, parseProof, STATE_FILE, MONITOR_PROOF_FILE } from "../mods/tab-steward/adapter.js";
import { T0, world, fakeApi, rich } from "./fake-herdr.js";

const PATH = `/synthetic-home/${STATE_FILE}`;
const OWNER = "copy-test";
const TH = HOUR;
const PROMPT = "user@box:~$";

// tA gets the legacy pair (herdr.disposable=1 + its exact prompt), which is
// prompt evidence: its countdown ends in a real close, not a settle.
function designate(w) {
  w.core[0].labels["herdr.disposable"] = "1";
  w.core[0].labels["herdr.disposable.prompt"] = PROMPT;
  return w;
}
const at = (api, now, o = {}) => pass(api, { owner: OWNER, path: PATH, clock: () => now, thresholdMs: TH, ...o });
async function run(api, from, to, o = {}, step = MAX_GAP_MS) {
  let r;
  for (let now = from; now <= to; now += step) r = await at(api, now, o);
  return r;
}
const row = (r, id) => r.rows.find((x) => x.id === id);
const closes = (api) => api.calls.run.filter((c) => c[0] === "tab.close");

// Counting from the first pass; the last pass (at T0 + TH) is the one that may close.
async function countedUntil(mutate, end = T0 + TH) {
  const w = designate(world());
  if (mutate) mutate(w);
  const api = fakeApi(w);
  const memory = {};
  const r = await run(api, T0, end, { memory });
  return { w, api, r, memory };
}

// ---------- helpers ----------

test("prompt proof is exact, not 'ends with $'", () => {
  assert.equal(promptMatches("out\nuser@box:~$ \n\n", PROMPT), true);
  assert.equal(promptMatches("out\nuser@box:~$ ls", PROMPT), false, "a visible draft");
  assert.equal(promptMatches("other@host:/tmp$", PROMPT), false, "another prompt ending in $");
  assert.equal(promptMatches("user@box:~$", ""), false);
  assert.equal(promptMatches("user@box:~$", null), false);
  assert.equal(programName("-bash"), "bash");
  assert.equal(programName("/usr/bin/zsh"), "zsh");
});

// ---------- positive path ----------

test("an idle shell with prompt evidence is closed by exact id after the threshold, verified, never confirmed", async () => {
  const { api, r } = await countedUntil();
  assert.deepEqual(closes(api), [["tab.close", { id: "tA" }]]);
  assert.ok(!("confirmed" in closes(api)[0][1]));
  assert.equal(r.action.kind, "close");
  assert.equal(r.action.ok, true);
  assert.equal(r.action.verified, true);
  assert.ok(api.calls.exec.every((c) => c[0] === "pgrep" && c[1] === "-P"));
  assert.equal(api.calls.run.length, 1, "one action per pass, nothing else ran");
});

test("boundary: a close clock at threshold minus one pass does not close; at threshold it does", async () => {
  const { api } = await countedUntil(null, T0 + TH - MAX_GAP_MS);
  assert.deepEqual(closes(api), []);
  const r = await at(api, T0 + TH, { memory: {} });
  assert.equal(r.action?.kind, "close");
  assert.deepEqual(closes(api).length, 1);
});

test("upgrading from an unarmed build never spends its history: a full threshold of counted time is needed", async () => {
  const w = designate(world());
  const api = fakeApi(w);
  await run(api, T0, T0 + 5 * TH, { thresholdMs: 8 * TH }); // five hours of idle history, nothing due
  // What an unarmed earlier build at TH saved: idle clocks, no arm, no close clocks.
  const s = JSON.parse(api.files.get(PATH));
  s.armSig = null;
  s.thresholdMs = TH;
  for (const t of Object.values(s.tabs)) { delete t.closeFirst; delete t.closeKids; }
  api.files.set(PATH, JSON.stringify(s));
  let r = await at(api, T0 + 5 * TH + SCAN_MS);
  assert.equal(row(r, "tA").candidate, true);
  assert.equal(row(r, "tA").closeEligible, false);
  assert.deepEqual(closes(api), []);
  const start = T0 + 5 * TH + SCAN_MS;
  r = await run(api, start + MAX_GAP_MS, start + TH - 1);
  assert.deepEqual(closes(api), []);
  r = await at(api, start + TH);
  assert.equal(r.action.kind, "close");
});

test("narrowing the threshold resets all clocks; widening keeps them", async () => {
  const api = fakeApi(designate(world()));
  await run(api, T0, T0 + 3 * TH, { thresholdMs: 4 * TH });
  let r = await at(api, T0 + 3 * TH + SCAN_MS, { thresholdMs: 8 * TH });
  assert.equal(row(r, "tA").idleMs, 3 * TH + SCAN_MS);
  r = await at(api, T0 + 3 * TH + 2 * SCAN_MS, { thresholdMs: TH });
  assert.equal(r.globalReset, "threshold-narrowed");
  assert.equal(row(r, "tA").idleMs, 0);
});

test("state and logs hold no prompt, screen text, labels or names", async () => {
  const lines = [];
  const { api } = await countedUntil();
  await at(api, T0 + TH + SCAN_MS, { log: (l) => lines.push(l) });
  const text = api.files.get(PATH);
  for (const s of [PROMPT, "SECRET", "herdr.disposable", "shell-a", "bash", "/synthetic"]) {
    assert.ok(!text.includes(s), `state leaks ${s}`);
    assert.ok(!lines.join("\n").includes(s), `log leaks ${s}`);
  }
});

// ---------- static gates (each must block) ----------

const gates = [
  ["a legacy prompt without its designation", (w) => { delete w.core[0].labels["herdr.disposable"]; }, "input-unproven"],
  ["designation only in App labels", (w) => { delete w.core[0].labels["herdr.disposable"]; w.terminals[0].labels["herdr.disposable"] = "1"; }, "input-unproven"],
  ["designation value is not exactly 1 (an opt-out)", (w) => { w.core[0].labels["herdr.disposable"] = "true"; }, "opted-out"],
  ["designation value with spaces (an opt-out)", (w) => { w.core[0].labels["herdr.disposable"] = " 1"; }, "opted-out"],
  ["no declared prompt (input state unknown)", (w) => { delete w.core[0].labels["herdr.disposable.prompt"]; }, "input-unproven"],
  ["the declared prompt only in App labels", (w) => { delete w.core[0].labels["herdr.disposable.prompt"]; w.terminals[0].labels["herdr.disposable.prompt"] = PROMPT; }, "input-unproven"],
  ["a visible draft", (w) => { w.screens.t1 += "rm -rf build"; }, "prompt-mismatch"],
  ["a different prompt that also ends in $", (w) => { w.screens.t1 = "other@host:/tmp$ "; }, "prompt-mismatch"],
  ["Core pin present but empty", (w) => { w.core[0].labels["herdr.pinned"] = ""; }, "pinned"],
  ["App pin label", (w) => { w.terminals[0].labels["herdr.pinned"] = ""; }, "pinned"],
  ["child processes", (w) => { w.children[101] = true; }, "child-processes"],
  ["pgrep fails", (w) => { w.children[101] = undefined; }, "children-unknown"],
  ["a foreground job", (w) => { w.core[0].foreground = { pid: 900, name: "sleep", argv: ["sleep"], cwd: "/synthetic" }; }, "foreground-job"],
  ["argv0 disagrees with the process name", (w) => { w.core[0].argv = ["/usr/bin/python3"]; }, "not-a-plain-shell"],
  ["not a shell", (w) => { w.core[0].foreground.name = "python3"; w.core[0].argv = ["python3"]; }, "not-a-plain-shell"],
  ["reports a status", (w) => { w.core[0].reported = true; }, "agent"],
  ["sub-agent descendant", (w) => { w.core.push(rich("t7", 107, "node", {}, { parent: "t1" })); w.terminals.push({ address: "t7", labels: {}, state: "live" }); }, "has-descendants"],
  ["two panes", (w) => { w.spaces[0].tabs[0].panes = 2; w.panes.push({ pane: "pA2", tab: "tA", terminal: null }); }, "not-single-pane"],
  ["last tab", (w) => { w.spaces[0].tabs = [w.spaces[0].tabs[0]]; w.focused.tab = null; }, "last-tab"],
  ["last visible tab", (w) => { w.spaces[0].tabs[1].settled = true; w.spaces[0].tabs[2].settled = true; }, "last-visible-tab"],
  ["unrelated Core record missing (parents unknown)", (w) => { w.getFails.add("t9"); }, "inventory-incomplete"],
];
for (const [name, mutate, why] of gates) {
  test(`close gate: ${name} blocks (${why})`, async () => {
    const { api, r } = await countedUntil(mutate, T0 + 2 * TH);
    assert.deepEqual(closes(api), []);
    assert.ok(row(r, "tA").closeBlockers.includes(why), `${row(r, "tA").closeBlockers}`);
  });
}

test("close gate: an agent tab, even if labelled disposable, is never closed", async () => {
  const { api, r } = await countedUntil((w) => { w.core[1].labels["herdr.disposable"] = "1"; w.core[1].labels["herdr.disposable.prompt"] = "x"; w.screens.t2 = "x"; });
  assert.ok(row(r, "tB").closeBlockers.includes("agent"));
  assert.ok(closes(api).every((c) => c[1].id !== "tB"));
});

test("close gate: remote tabs are listed, never acted on", async () => {
  const { api, r } = await countedUntil((w) => {
    w.machines.push({ name: "box", layout: "ready" });
    w.remoteGet = true;
    w.spaces.push({ id: "box/s1", name: "r", machine: "box", active: false, tabs: [
      { id: "box/tR", name: "r1", active: true, panes: 1, settled: false, status: "idle", changed_at: 1 },
      { id: "box/tR2", name: "r2", active: false, panes: 1, settled: false, status: "idle", changed_at: 1 },
    ] });
    w.panes.push({ pane: "box/p2", tab: "box/tR2", terminal: "box/t2" }, { pane: "box/p1", tab: "box/tR", terminal: "box/t1" });
    w.terminals.push({ address: "box/t2", labels: { "herdr.tab": "tR2" }, state: "live" }, { address: "box/t1", labels: { "herdr.tab": "tR" }, state: "live" });
    w.core.push(rich("box/t2", 502, "bash", { "herdr.tab": "tR2", "herdr.disposable": "1", "herdr.disposable.prompt": "$" }));
    w.core.push(rich("box/t1", 501, "bash", { "herdr.tab": "tR" }));
    w.screens["box/t2"] = "$";
    w.screens["box/t1"] = "$";
  });
  assert.ok(row(r, "box/tR2").closeBlockers.includes("remote"));
  assert.ok(closes(api).every((c) => !c[1].id.startsWith("box/")));
});

test("close gate: a root started by another terminal (has a parent) fails the fresh root gate", async () => {
  const { api, r } = await countedUntil((w) => { w.core[0].parent = "t9"; });
  assert.deepEqual(closes(api), []);
  assert.equal(r.action.why, "root-gate");
});

// ---------- fresh proof at action time (snapshot was fine) ----------

const afterSave = (mutate) => (w, api) => {
  const real = api.writeTextFile;
  api.writeTextFile = async (...a) => { await real(...a); if (a[0] === PATH) { mutate(w); api.writeTextFile = real; } };
};
const fresh = [
  ["a draft is typed", (w) => { w.screens.t1 += "git push"; }, "screen-changed"],
  ["new output appears", (w) => { w.screens.t1 = "more\n" + w.screens.t1; }, "screen-changed"],
  ["a child process starts", (w) => { w.children[101] = true; }, "child-processes"],
  ["pgrep stops working", (w) => { w.children[101] = undefined; }, "children-unknown"],
  ["a Core-only pin appears", (w) => { w.core[0].labels["herdr.pinned"] = ""; }, "core-moved"],
  ["the declared prompt is removed", (w) => { delete w.core[0].labels["herdr.disposable.prompt"]; }, "core-moved"],
  ["a foreground job starts", (w) => { w.core[0].foreground = { pid: 900, name: "vim", argv: ["vim"], cwd: "/synthetic" }; }, "core-moved"],
  ["a descendant goes live in Core only", (w) => { w.core.push(rich("t50", 150, "node", {}, { parent: "t1" })); }, "core-moved"],
  ["focus moves to the tab", (w) => { w.focused = { ...w.focused, tab: "tA" }; }, "moved"],
  ["the other visible tabs get settled", (w) => { w.spaces[0].tabs[1].settled = true; w.spaces[0].tabs[2].settled = true; }, "moved"],
];
for (const [name, mutate, why] of fresh) {
  test(`close refused when, after the save, ${name} (${why})`, async () => {
    const w = designate(world());
    const api = fakeApi(w);
    await run(api, T0, T0 + TH - MAX_GAP_MS);
    afterSave(mutate)(w, api);
    const r = await at(api, T0 + TH);
    assert.equal(r.action.kind, "close");
    assert.equal(r.action.why, why);
    assert.deepEqual(api.calls.run, []);
  });
}

test("an ambiguous close (tab still there) is reported unverified and never retried", async () => {
  const w = designate(world());
  w.applyClose = false;
  const api = fakeApi(w);
  const memory = {};
  const r = await run(api, T0, T0 + TH, { memory });
  assert.equal(r.action.why, "unverified");
  assert.equal(r.action.attempted, true);
  await run(api, T0 + TH + SCAN_MS, T0 + 2 * TH, { memory }, SCAN_MS);
  assert.equal(closes(api).length, 1);
});

test("a failed pass in between restarts the close clock too", async () => {
  const w = designate(world());
  const api = fakeApi(w);
  const memory = {};
  await run(api, T0, T0 + TH - 2 * MAX_GAP_MS, { memory });
  const real = api.spaces;
  api.spaces = () => { throw new Error("x"); };
  await at(api, T0 + TH - MAX_GAP_MS, { memory });
  api.spaces = real;
  const r = await at(api, T0 + TH, { memory });
  assert.equal(row(r, "tA").closeIdleMs, 0);
  assert.deepEqual(closes(api), []);
});

// ---------- continuity ----------

test("the close clock carries across passes and reaches the threshold", async () => {
  const api = fakeApi(designate(world()));
  const r = await run(api, T0, T0 + TH);
  assert.equal(row(r, "tA").closeIdleMs, TH);
  assert.equal(r.action.kind, "close");
  assert.equal(r.action.ok, true);
});

// ---------- the Core/children check comes after the slow preflights ----------

// Mutate while the pass is reading the state file back, i.e. after the fresh
// Core read, the screen read and pgrep have all already passed.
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
for (const [name, mutate, why] of [
  ["a Core-only pin arrives", (w) => { w.core[0].labels["herdr.pinned"] = ""; }, "core-moved"],
  ["the declared prompt is removed", (w) => { delete w.core[0].labels["herdr.disposable.prompt"]; }, "core-moved"],
  ["a Core-only descendant goes live", (w) => { w.core.push(rich("t50", 150, "node", {}, { parent: "t1" })); }, "core-moved"],
  ["the root gains a foreground job", (w) => { w.core[0].foreground = { pid: 900, name: "vim", argv: ["vim"], cwd: "/synthetic" }; }, "core-moved"],
  ["a child process starts", (w) => { w.children[101] = true; }, "child-processes"],
  ["pgrep stops working", (w) => { w.children[101] = undefined; }, "children-unknown"],
]) {
  test(`close refused when, during the last state read, ${name} (${why})`, async () => {
    const w = designate(world());
    const api = fakeApi(w);
    await run(api, T0, T0 + TH - MAX_GAP_MS);
    duringFinalStateRead(mutate)(w, api);
    const r = await at(api, T0 + TH);
    assert.equal(r.action.kind, "close");
    assert.equal(r.action.why, why);
    assert.deepEqual(api.calls.run, []);
  });
}

test("positive control: unrelated Core churn during the last state read still closes", async () => {
  const w = designate(world());
  const api = fakeApi(w);
  await run(api, T0, T0 + TH - MAX_GAP_MS);
  duringFinalStateRead((x) => { x.core[2].turn = 42; })(w, api);
  const r = await at(api, T0 + TH);
  assert.equal(r.action.ok, true);
  assert.deepEqual(closes(api), [["tab.close", { id: "tA" }]]);
});

// ---------- the monitor proof (active installs) ----------

const MON = `/synthetic-home/${MONITOR_PROOF_FILE}`;

test("monitor proof: counts passes, always active, and records the close that happened", async () => {
  const w = designate(world());
  const api = fakeApi(w);
  const memory = {};
  let r;
  for (let now = T0; now <= T0 + TH; now += MAX_GAP_MS) {
    r = await pass(api, { owner: OWNER, path: PATH, proofPath: MON, clock: () => now,
      thresholdMs: TH, memory });
  }
  assert.equal(r.action.ok, true);
  const text = api.files.get(MON);
  const p = parseProof(text);
  assert.equal(p.mode, "active");
  assert.equal(p.armed, true);
  assert.equal(p.armedPasses, p.passes);
  assert.equal(p.firstPass, T0);
  assert.equal(p.lastPass, T0 + TH);
  assert.equal(p.actionAttempts, 1);
  assert.equal(p.closeAttempts, 1);
  assert.equal(p.closesCompleted, 1);
  assert.equal(p.actionsCompleted, 1);
  assert.equal(p.actionsRefused, 0);
  assert.equal(p.gapsOverLimit, 0);
  for (const s of ["tA", "tB", "t1", "shell", "demo", "SECRET", "herdr", "/synthetic", PROMPT]) {
    assert.ok(!text.includes(s), `proof leaks ${s}`);
  }
  for (const [k, v] of Object.entries(p)) if (typeof v === "number") assert.ok(Number.isSafeInteger(v) && v >= 0, k);
});

test("monitor proof: an attempt that could not be verified counts as attempted, not completed", async () => {
  const w = designate(world());
  w.applyClose = false; // the tab is still there afterwards
  const api = fakeApi(w);
  const memory = {};
  for (let now = T0; now <= T0 + TH; now += MAX_GAP_MS) {
    await pass(api, { owner: OWNER, path: PATH, proofPath: MON, clock: () => now,
      thresholdMs: TH, memory });
  }
  const p = parseProof(api.files.get(MON));
  assert.equal(p.closeAttempts, 1);
  assert.equal(p.closesCompleted, 0);
  assert.equal(p.actionsCompleted, 0);
});

test("monitor proof: a refused action is counted separately, and failures are visible", async () => {
  const w = designate(world());
  const api = fakeApi(w);
  const opts = (now) => ({ owner: OWNER, path: PATH, proofPath: MON, clock: () => now, thresholdMs: TH });
  await run(api, T0, T0 + TH - MAX_GAP_MS); // no proof file yet
  afterSave((x) => { x.screens.t1 += "git push"; })(w, api);
  await pass(api, opts(T0 + TH)); // due, then refused: screen-changed
  const real = api.spaces;
  api.spaces = () => { throw new Error("x"); };
  await pass(api, opts(T0 + TH + SCAN_MS));
  api.spaces = real;
  const p = parseProof(api.files.get(MON));
  assert.equal(p.actionsRefused, 1);
  assert.equal(p.actionAttempts, 0);
  assert.equal(p.failedPasses, 1);
  assert.equal(p.armed, true);
  assert.equal(p.armedPasses, 2);
  assert.equal(p.passes, 2);
});

// ---------- the screen is proved once more, after the second pgrep ----------

test("close aborts when a draft is typed after the second pgrep, and is never retried", async () => {
  const w = designate(world());
  const api = fakeApi(w);
  await run(api, T0, T0 + TH - MAX_GAP_MS);
  // Three pgreps of tA's root in an acting pass: the snapshot, the first
  // recheck, the second recheck. Type a draft right after the last one.
  let n = 0;
  const realExec = api.exec;
  api.exec = async (...a) => { const r = await realExec(...a); if (a[1][1] === "101" && ++n === 3) w.screens.t1 += "rm -rf build"; return r; };
  const r = await at(api, T0 + TH);
  assert.equal(n, 3, "the close path runs pgrep twice after the snapshot");
  assert.equal(r.action.kind, "close");
  assert.equal(r.action.why, "screen-changed");
  assert.deepEqual(api.calls.run, []);
  // The attempt was already reserved, so this tab is done: aborting early can
  // only suppress a close.
  api.exec = realExec;
  w.screens.t1 = w.screens.t1.replace("rm -rf build", "");
  const r2 = await run(api, T0 + TH + MAX_GAP_MS, T0 + 3 * TH);
  assert.deepEqual(api.calls.run, []);
  assert.ok(row(r2, "tA").closeBlockers.includes("close-attempted"));
});

// ---------- the reservation is durable ----------

test("an ambiguous close is not retried after a reload or a clock reset", async () => {
  const w = designate(world());
  w.applyClose = false; // the tab is still there afterwards
  const api = fakeApi(w);
  const r = await run(api, T0, T0 + TH, { memory: {} });
  assert.equal(r.action.why, "unverified");
  assert.equal(closes(api).length, 1);
  assert.ok(Number.isFinite(parseState(api.files.get(PATH)).state.closeTried.tA), "reserved on disk");

  // A failed pass resets every clock; the reservation must survive it.
  const real = api.spaces;
  api.spaces = () => { throw new Error("x"); };
  await at(api, T0 + TH + MAX_GAP_MS, { memory: {} });
  api.spaces = real;
  assert.ok(Number.isFinite(parseState(api.files.get(PATH)).state.closeTried.tA), "survives a reset");

  // A fresh copy: no in-memory record of the attempt at all.
  const r2 = await run(api, T0 + TH + 2 * MAX_GAP_MS, T0 + 4 * TH, { memory: {} });
  assert.equal(closes(api).length, 1, "never retried");
  assert.ok(row(r2, "tA").closeBlockers.includes("close-attempted"));
  assert.equal(row(r2, "tA").closeIdleMs, 0, "and its close clock does not run");
});

test("a reservation is dropped once the tab itself is gone, so a reused id starts clean", async () => {
  const w = designate(world());
  const api = fakeApi(w);
  const r = await run(api, T0, T0 + TH);
  assert.equal(r.action.verified, true);
  const after = await at(api, T0 + TH + MAX_GAP_MS);
  assert.equal(parseState(api.files.get(PATH)).state.closeTried.tA, undefined);
  assert.ok(!after.rows.some((x) => x.id === "tA"));
});

// ---------- action bookkeeping on a settle-instead ----------

test("monitor proof: a settle-instead counts as an accepted action, never a close", async () => {
  const api = fakeApi(world()); // no prompt evidence: input-unproven
  await run(api, T0, T0 + TH - MAX_GAP_MS); // no proof file yet
  const r = await pass(api, { owner: OWNER, path: PATH, proofPath: MON, clock: () => T0 + TH, thresholdMs: TH });
  assert.equal(r.action.kind, "settle");
  assert.equal(r.action.instead, "input-unproven");
  assert.equal(r.action.ok, true);
  const p = parseProof(api.files.get(MON));
  assert.equal(p.armed, true);
  assert.equal(p.armedPasses, 1);
  assert.equal(p.actionAttempts, 1);
  assert.equal(p.actionsCompleted, 1, "accepted, which for a settle is not a verified outcome");
  assert.equal(p.closeAttempts, 0);
  assert.equal(p.closesCompleted, 0);
});
