// End-to-end passes against the isolated fake core (tests/fake-hc.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { pass } from "../lib/observer.js";
import { FAKE_HC, shell, finished, appDoc, sandbox } from "./fixtures.js";

const T0 = Date.UTC(2030, 0, 1);
const MIN = 60_000;

function config(sb, clock, extra = {}) {
  return {
    dir: sb.stateDir, command: [process.execPath, FAKE_HC], env: { ...process.env, ...sb.env },
    thresholdMs: 10 * MIN, intervalMs: MIN, clock: () => clock.now, log: () => {}, stillOwner: () => true,
    hasChildren: async () => false, hashScreen: (t) => createHash("sha256").update(t).digest("hex"), rpcTimeoutMs: 3000, ...extra,
  };
}

// Passes every minute from clock.now for `minutes`, returning the last status.
async function runFor(cfg, clock, minutes) {
  let st;
  for (let i = 0; i <= minutes; i++) { st = await pass(cfg); clock.now += MIN; }
  clock.now -= MIN;
  return st;
}

const methods = (sb) => sb.calls().map((c) => c.method);

test("no-App Linux host: live shells are candidates only; finished terminals are archived once, never removed", async () => {
  const sb = sandbox({
    terminals: [
      shell("t1", 101),
      finished("t2", 102),
      finished("t3", 103),
      shell("t4", 104, { parent: "t3" }), // keeps its finished parent t3
      finished("t5", 105, { labels: { "herdr.tab": "x" } }), // placed by some App
      finished("t6", 106, { labels: { "herdr.disposable": "0" } }), // explicit legacy opt-out
      finished("t7", 107, { screen: "inexact" }), // history may be missing
    ],
    docs: {},
  });
  try {
    const clock = { now: T0 };
    const cfg = config(sb, clock);
    const first = await pass(cfg);
    assert.equal(first.ok, true);
    assert.equal(first.app, "absent");
    assert.equal(first.counts.candidates, 0);

    clock.now += MIN;
    let st = await runFor(cfg, clock, 11);
    const c1 = st.candidates.find((c) => c.terminal === "t1");
    assert.ok(c1, "t1 idle past the threshold is a candidate");
    assert.equal(c1.terminal_ok, true);
    assert.equal(c1.settle, false);
    assert.deepEqual(c1.blockers, ["no-app-tab"]);
    assert.equal(c1.input, "unknown");
    assert.deepEqual(st.archive, { total: 2, incomplete: 1 });
    assert.equal(st.capabilities.finished_removal, false);
    assert.equal(sb.read().terminals.length, 7, "every Core record is still there");
    const dir = path.join(sb.stateDir, "archive", "core-synthetic");
    assert.deepEqual(fs.readdirSync(dir).sort(), ["t2-1102.json", "t7-1107.json"]);
    const rec = JSON.parse(fs.readFileSync(path.join(dir, "t2-1102.json"), "utf8"));
    assert.equal(rec.terminal.address, "t2");
    assert.equal(rec.capture.complete, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "t7-1107.json"), "utf8")).capture.complete, false);
    assert.equal(fs.statSync(path.join(dir, "t2-1102.json")).mode & 0o777, 0o600);

    // Once per incarnation: the first capture is immutable, even after a state reset.
    const before = fs.readFileSync(path.join(dir, "t2-1102.json"), "utf8");
    const reads = () => sb.calls().filter((c) => c.method === "terminal.read" && c.params.terminal === "t2").length;
    const n = reads();
    fs.rmSync(path.join(sb.stateDir, "state.json"));
    st = await runFor(cfg, clock, 12);
    assert.equal(reads(), n, "never captured again");
    assert.equal(fs.readFileSync(path.join(dir, "t2-1102.json"), "utf8"), before);
    assert.deepEqual(st.archive, { total: 2, incomplete: 1 });
    assert.ok(!methods(sb).includes("terminal.rm"));
    assert.ok(!methods(sb).includes("terminal.kill"));
  } finally { sb.cleanup(); }
});

test("a just-started shell without pid/foreground is pending: tracked, blocked, and only its own clock restarts", async () => {
  const sb = sandbox({
    terminals: [shell("t1", 101), shell("t2", 102), shell("t3", 103)],
    docs: { "herdr-app": appDoc([{ id: "s", tabs: [{ id: "a", terminals: ["t1"] }, { id: "b", terminals: ["t2"] }, { id: "c", terminals: ["t3"] }] }]) },
  });
  try {
    const clock = { now: T0 };
    const cfg = config(sb, clock);
    await runFor(cfg, clock, 8);
    sb.update((w) => {
      w.terminals[1].foreground = null; // holder recovering: pid known, foreground not yet
      w.terminals.push(shell("t9", 109, { pid: null, foreground: null })); // brand new
    });
    clock.now += MIN;
    let st = await pass(cfg);
    assert.equal(st.ok, true);
    assert.equal(st.counts.pending, 2);
    clock.now += MIN;
    st = await runFor(cfg, clock, 2);
    const by = Object.fromEntries(st.candidates.map((c) => [c.terminal, c]));
    assert.ok(by.t1 && by.t3, "the other clocks continued");
    assert.ok(!by.t2 && !by.t9, "pending rows never accrue idle time");
    // Malformed required fields still fail the whole pass closed.
    sb.update((w) => { w.terminals.push({ ...shell("t8", 108), created_ms: "soon" }); });
    clock.now += MIN;
    st = await pass(cfg);
    assert.equal(st.ok, false);
    assert.equal(st.reason, "unknown-schema");
  } finally { sb.cleanup(); }
});

test("a lost lease stops the pass before any write", async () => {
  const sb = sandbox({ terminals: [shell("t1", 101)], docs: {} });
  try {
    const clock = { now: T0 };
    const st = await pass(config(sb, clock, { stillOwner: () => false }));
    assert.equal(st.reason, "lease-lost");
    assert.ok(!fs.existsSync(path.join(sb.stateDir, "state.json")));
    assert.ok(!fs.existsSync(path.join(sb.stateDir, "status.json")));
  } finally { sb.cleanup(); }
});

test("App topology: pin, last tab, multi-pane and agents block; a plain shell in a 2-tab space may settle", async () => {
  const sb = sandbox({
    terminals: [
      shell("t1", 101), shell("t2", 102, { labels: { "herdr.pinned": "" } }), shell("t3", 103), shell("t4", 104),
      shell("t5", 105), shell("t6", 106, { status: { state: "idle" }, reported: true }),
      shell("t7", 107, { foreground: { pid: 999, name: "vim", argv: ["vim"], cwd: "/synthetic" } }),
      shell("t8", 108, { labels: { "herdr.disposable": "no" } }),
    ],
    docs: {
      "herdr-app": appDoc([
        { id: "s1", tabs: [{ id: "a", terminals: ["t1"] }, { id: "b", terminals: ["t2"] }, { id: "c", terminals: ["t3", "t4"] }, { id: "d", terminals: ["t6"] }, { id: "e", terminals: ["t7"] }, { id: "g", terminals: ["t8"] }] },
        { id: "s2", tabs: [{ id: "f", terminals: ["t5"] }] },
      ]),
    },
  });
  try {
    const clock = { now: T0 };
    const st = await runFor(config(sb, clock), clock, 11);
    const by = Object.fromEntries(st.candidates.map((c) => [c.terminal, c]));
    assert.equal(by.t1.settle, true);
    assert.equal(by.t1.tab, "a");
    assert.equal(by.t1.space, "s1");
    assert.ok(by.t2.blockers.includes("pinned"));
    assert.ok(by.t3.blockers.includes("multi-pane") && by.t4.blockers.includes("multi-pane"));
    assert.ok(by.t5.blockers.includes("last-tab"));
    assert.ok(by.t6.blockers.includes("agent"));
    assert.ok(by.t7.blockers.includes("process") && by.t7.blockers.includes("not-shell"));
    assert.ok(by.t8.blockers.includes("opted-out"));
    for (const k of ["t2", "t3", "t4", "t5", "t6", "t7", "t8"]) assert.equal(by[k].settle, false, k);
    assert.equal(st.counts.settleable, 1);
    assert.ok(!methods(sb).includes("terminal.kill"));
    assert.ok(!methods(sb).includes("terminal.rm"));
  } finally { sb.cleanup(); }
});

test("children and descendants block; unknown children block", async () => {
  const sb = sandbox({
    terminals: [shell("t1", 101), shell("t2", 102), shell("t3", 103), shell("t9", 109, { parent: "t3" })],
    docs: { "herdr-app": appDoc([{ id: "s", tabs: [{ id: "a", terminals: ["t1"] }, { id: "b", terminals: ["t2"] }, { id: "c", terminals: ["t3"] }, { id: "z", terminals: ["t9"] }] }]) },
  });
  try {
    const clock = { now: T0 };
    const cfg = config(sb, clock, { hasChildren: async (pid) => (pid === 101 ? true : pid === 102 ? null : false) });
    const st = await runFor(cfg, clock, 11);
    const by = Object.fromEntries(st.candidates.map((c) => [c.terminal, c]));
    assert.ok(by.t1.blockers.includes("children"));
    assert.ok(by.t2.blockers.includes("children-unknown"));
    assert.ok(by.t3.blockers.includes("descendants"));
    assert.equal(by.t9.settle, true);
  } finally { sb.cleanup(); }
});

test("activity, identity change and unreadable screens restart a clock", async () => {
  const sb = sandbox({
    terminals: [shell("t1", 101), shell("t2", 102), shell("t3", 103)],
    docs: { "herdr-app": appDoc([{ id: "s", tabs: [{ id: "a", terminals: ["t1"] }, { id: "b", terminals: ["t2"] }, { id: "c", terminals: ["t3"] }] }]) },
  });
  try {
    const clock = { now: T0 };
    const cfg = config(sb, clock);
    await runFor(cfg, clock, 8);
    sb.update((w) => {
      w.screens = { t1: "$ ls\n" }; // visible change
      w.terminals[1].created_ms += 1; // same address, new terminal
      w.unreadable = ["t3"];
    });
    clock.now += MIN;
    await pass(cfg);
    sb.update((w) => { w.unreadable = []; });
    clock.now += MIN;
    const st = await runFor(cfg, clock, 5);
    assert.equal(st.counts.candidates, 0, "every clock restarted at the change");
  } finally { sb.cleanup(); }
});

test("restart keeps clocks across processes; a gap or a backwards clock restarts them", async () => {
  const sb = sandbox({
    terminals: [shell("t1", 101), shell("t2", 102)],
    docs: { "herdr-app": appDoc([{ id: "s", tabs: [{ id: "a", terminals: ["t1"] }, { id: "b", terminals: ["t2"] }] }]) },
  });
  try {
    const clock = { now: T0 };
    await runFor(config(sb, clock), clock, 6);
    // "Restart": a fresh config object, same state dir, 2 minutes later.
    clock.now += 2 * MIN;
    const cfg2 = config(sb, clock);
    let st = await runFor(cfg2, clock, 5);
    assert.equal(st.counts.candidates, 2, "idle time carried across the restart");
    assert.deepEqual(st.resets, []);

    clock.now += 10 * MIN; // longer than the 150 s gap allowance
    st = await pass(cfg2);
    assert.deepEqual(st.resets, ["gap"]);
    assert.equal(st.counts.candidates, 0);

    clock.now -= 5 * MIN;
    st = await pass(cfg2);
    assert.deepEqual(st.resets, ["clock-backwards"]);
  } finally { sb.cleanup(); }
});

test("malformed persisted state is moved aside and clocks restart", async () => {
  const sb = sandbox({ terminals: [shell("t1", 101)], docs: {} });
  try {
    const clock = { now: T0 };
    const cfg = config(sb, clock);
    await pass(cfg);
    fs.writeFileSync(path.join(sb.stateDir, "state.json"), "{\"schema\":1,");
    clock.now += MIN;
    const st = await pass(cfg);
    assert.equal(st.ok, true);
    assert.deepEqual(st.resets, ["fresh"]);
    assert.ok(fs.readdirSync(sb.stateDir).some((f) => f.startsWith("state.json.bad-")));
  } finally { sb.cleanup(); }
});

test("read failures and unknown schema: no candidates, no removal, every clock restarts", async () => {
  for (const [name, patch] of [
    ["garbage", (w) => { w.mode = "garbage"; }],
    ["exit", (w) => { w.mode = "exit"; }],
    ["bad-hello", (w) => { w.mode = "bad-hello"; }],
    ["hang", (w) => { w.mode = "hang"; }],
    ["unknown-row", (w) => { w.terminals.push({ address: "t8", state: "mystery" }); }],
    ["missing-created", (w) => { w.terminals.push({ ...w.terminals[0], address: "t8", created_ms: undefined }); }],
  ]) {
    const sb = sandbox({ terminals: [shell("t1", 101), finished("t2", 102)], docs: {} });
    try {
      const clock = { now: T0 };
      const cfg = config(sb, clock, { rpcTimeoutMs: 500 });
      await runFor(cfg, clock, 9);
      sb.update(patch);
      clock.now += MIN;
      const st = await pass(cfg);
      assert.equal(st.ok, false, name);
      assert.deepEqual(st.candidates, [], name);
      sb.update((w) => { delete w.mode; w.terminals = w.terminals.filter((t) => t.address !== "t8"); });
      clock.now += MIN;
      const after = await pass(cfg);
      assert.equal(after.ok, true, name);
      assert.equal(after.counts.candidates, 0, `${name}: clocks restarted`);
      assert.ok(!methods(sb).includes("terminal.rm"), name);
      assert.ok(!methods(sb).includes("terminal.kill"), name);
    } finally { sb.cleanup(); }
  }
});

test("an unreadable App document blocks settle and removal", async () => {
  const sb = sandbox({ terminals: [shell("t1", 101), finished("t2", 102)], docs: {}, docError: true });
  try {
    const clock = { now: T0 };
    const st = await runFor(config(sb, clock), clock, 11);
    assert.equal(st.app, "unknown");
    assert.equal(st.candidates[0].settle, false);
    assert.ok(st.candidates[0].blockers.includes("app-unknown"));
    assert.ok(!methods(sb).includes("terminal.rm"));
  } finally { sb.cleanup(); }
});

test("a finished terminal referenced by a saved App tab is never archived or removed", async () => {
  const sb = sandbox({
    terminals: [finished("t2", 102)],
    docs: { "herdr-app": appDoc([{ id: "s", tabs: [{ id: "a", terminals: ["t2"] }] }]) },
  });
  try {
    const clock = { now: T0 };
    const st = await runFor(config(sb, clock), clock, 12);
    assert.equal(st.counts.archivable, 0);
    assert.equal(st.archive.total, 0);
    assert.ok(!methods(sb).includes("terminal.rm"));
  } finally { sb.cleanup(); }
});

test("the status file carries ids and numbers, never names, paths or text", async () => {
  const secret = "SECRET-TEXT";
  const sb = sandbox({
    terminals: [shell("t1", 101, { name: secret, title: secret, cwd: `/${secret}`, labels: { project: secret } }), shell("t2", 102)],
    screens: { t1: secret },
    docs: { "herdr-app": appDoc([{ id: "s", tabs: [{ id: "a", terminals: ["t1"] }, { id: "b", terminals: ["t2"] }] }]) },
  });
  try {
    const clock = { now: T0 };
    await runFor(config(sb, clock), clock, 11);
    for (const f of ["status.json", "state.json"]) {
      const text = fs.readFileSync(path.join(sb.stateDir, f), "utf8");
      assert.ok(!text.includes(secret) && !text.includes("/synthetic"), f);
    }
  } finally { sb.cleanup(); }
});

test("proof: counts passes and gaps durably across restart; failures don't advance the last success", async () => {
  const sb = sandbox({
    terminals: [shell("t1", 101), shell("t2", 102, { labels: { "herdr.pinned": "" } }), shell("t3", 103)],
    docs: { "herdr-app": appDoc([{ id: "s", tabs: [{ id: "a", terminals: ["t1"] }, { id: "b", terminals: ["t2"] }, { id: "c", terminals: ["t3", "t1"] }] }]) },
  });
  try {
    const clock = { now: T0 };
    let st = await runFor(config(sb, clock), clock, 3); // 4 passes, one minute apart
    assert.deepEqual(st.proof, { first_ok_ms: T0, last_ok_ms: T0 + 3 * MIN, ok_passes: 4, failed_passes: 0, gaps: 0, max_ok_gap_ms: MIN });

    // Under the threshold: accruing is reported, nothing is a candidate or actionable.
    // t1 sits in two tabs and t3 shares a tab; t2 is pinned: none of them accrues.
    assert.deepEqual(st.accruing, { count: 0, max_elapsed_ms: null, nearest_ms: null });
    sb.update((w) => { w.docs["herdr-app"] = appDoc([{ id: "s", tabs: [{ id: "a", terminals: ["t1"] }, { id: "b", terminals: ["t2"] }, { id: "c", terminals: ["t3"] }] }]); });
    clock.now += MIN;
    st = await runFor(config(sb, clock), clock, 4); // the layout change lifted their protections: their clocks restarted, then 4 minutes accrue
    assert.deepEqual(st.accruing, { count: 2, max_elapsed_ms: 4 * MIN, nearest_ms: 6 * MIN });
    assert.deepEqual(st.candidates, []);
    assert.equal(st.counts.settleable, 0);

    // "Restart": a new config, same state dir, within the allowed gap.
    clock.now += 2 * MIN;
    st = await pass(config(sb, clock));
    assert.equal(st.proof.ok_passes, 10);
    assert.equal(st.proof.first_ok_ms, T0);
    assert.equal(st.proof.gaps, 0);
    assert.equal(st.proof.max_ok_gap_ms, 2 * MIN);
    assert.equal(st.accruing.max_elapsed_ms, 6 * MIN, "accrual carried across the restart");
    assert.equal(st.accruing.nearest_ms, 4 * MIN);
    assert.equal(st.counts.settleable, 0, "not settle-eligible before the threshold");
    assert.equal(st.candidates.find((c) => c.terminal === "t2").settle, false, "the pinned one is listed, never eligible");

    // A failed pass counts as failed and leaves the last success alone.
    const lastOk = st.proof.last_ok_ms;
    sb.update((w) => { w.mode = "garbage"; });
    clock.now += MIN;
    st = await pass(config(sb, clock));
    assert.equal(st.ok, false);
    assert.equal(st.accruing, null);
    assert.equal(st.proof.failed_passes, 1);
    assert.equal(st.proof.last_ok_ms, lastOk);

    // The next success after 10 minutes is one gap, measured from the last success.
    sb.update((w) => { delete w.mode; });
    clock.now += 10 * MIN;
    st = await pass(config(sb, clock));
    assert.equal(st.proof.gaps, 1);
    assert.equal(st.proof.max_ok_gap_ms, 11 * MIN);
    assert.equal(st.proof.ok_passes, 11);
    assert.equal(st.accruing.max_elapsed_ms, 0, "the gap restarted every clock");
    assert.ok(!methods(sb).includes("terminal.rm") && !methods(sb).includes("terminal.kill"));
  } finally { sb.cleanup(); }
});
