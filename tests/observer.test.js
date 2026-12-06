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

test("no-App Linux host: live shells are candidates only; finished terminals expire after archive", async () => {
  const sb = sandbox({
    terminals: [
      shell("t1", 101),
      finished("t2", 102),
      finished("t3", 103),
      shell("t4", 104, { parent: "t3" }), // keeps its finished parent t3
      finished("t5", 105, { labels: { "herdr.tab": "x" } }), // placed by some App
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
    const st = await runFor(cfg, clock, 11);
    const c1 = st.candidates.find((c) => c.terminal === "t1");
    assert.ok(c1, "t1 idle past the threshold is a candidate");
    assert.equal(c1.terminal_ok, true);
    assert.equal(c1.settle, false);
    assert.deepEqual(c1.blockers, ["no-app-tab"]);
    assert.equal(c1.input, "unknown");
    const removed = st.actions.filter((a) => a.outcome === "removed").map((a) => a.terminal);
    const w = sb.read();
    assert.ok(!w.terminals.some((t) => t.address === "t2"), "t2 removed");
    assert.ok(w.terminals.some((t) => t.address === "t3"), "parent t3 kept");
    assert.ok(w.terminals.some((t) => t.address === "t5"), "App-labeled t5 kept");
    assert.ok(w.terminals.some((t) => t.address === "t1"), "live t1 untouched");
    assert.ok(removed.length <= 1);
    const archive = path.join(sb.stateDir, "archive", "core-synthetic", "t2-1102.json");
    const rec = JSON.parse(fs.readFileSync(archive, "utf8"));
    assert.equal(rec.terminal.address, "t2");
    assert.equal(typeof rec.history.text, "string");
    assert.equal(fs.statSync(archive).mode & 0o777, 0o600);
    const rms = sb.calls().filter((c) => c.method === "terminal.rm").map((c) => c.params.terminal);
    assert.deepEqual(rms, ["t2"]);
    assert.ok(!methods(sb).includes("terminal.kill"));
  } finally { sb.cleanup(); }
});

test("App topology: pin, last tab, multi-pane and agents block; a plain shell in a 2-tab space may settle", async () => {
  const sb = sandbox({
    terminals: [
      shell("t1", 101), shell("t2", 102, { labels: { "herdr.pinned": "" } }), shell("t3", 103), shell("t4", 104),
      shell("t5", 105), shell("t6", 106, { status: { state: "idle" }, reported: true }),
      shell("t7", 107, { foreground: { pid: 999, name: "vim", argv: ["vim"], cwd: "/synthetic" } }),
    ],
    docs: {
      "herdr-app": appDoc([
        { id: "s1", tabs: [{ id: "a", terminals: ["t1"] }, { id: "b", terminals: ["t2"] }, { id: "c", terminals: ["t3", "t4"] }, { id: "d", terminals: ["t6"] }, { id: "e", terminals: ["t7"] }] },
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
    for (const k of ["t2", "t3", "t4", "t5", "t6", "t7"]) assert.equal(by[k].settle, false, k);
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
      sb.update((w) => { delete w.mode; w.terminals = w.terminals.filter((t) => t.state !== "mystery"); });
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

test("a finished terminal referenced by a saved App tab is never removed", async () => {
  const sb = sandbox({
    terminals: [finished("t2", 102)],
    docs: { "herdr-app": appDoc([{ id: "s", tabs: [{ id: "a", terminals: ["t2"] }] }]) },
  });
  try {
    const clock = { now: T0 };
    const st = await runFor(config(sb, clock), clock, 12);
    assert.equal(st.counts.expiring, 0);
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
