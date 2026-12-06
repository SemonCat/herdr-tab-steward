// Loads mods/tab-steward/main.js against stub "gpui-kit", "gpui-base" and "herdr"
// modules to check the view wiring without a Herdr window. With
// globalThis.__herdr.api set (a tests/fake-herdr.js world), the stub "herdr"
// forwards every read and command to it, so the real adapter runs end to end.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { HOUR, MAX_GAP_MS } from "../mods/tab-steward/policy.js";
import { pass, STATE_FILE } from "../mods/tab-steward/adapter.js";
import { T0, world, fakeApi } from "./fake-herdr.js";

const STUBS = {
  "gpui-kit": `
    const mk = (kind) => { const el = { kind, texts: [], ids: [], kids: [], clicks: {} };
      const p = new Proxy(el, { get(t, k) {
        if (k in t) return t[k];
        if (k === "child") return (c) => { if (typeof c === "string") t.texts.push(c); else t.kids.push(c); return p; };
        if (k === "children") return (cs) => { for (const c of cs) t.kids.push(c); return p; };
        if (k === "id") return (i) => { t.ids.push(i); t.lastId = i; return p; };
        if (k === "on_click") return (f) => { t.clicks[t.lastId] = f; return p; };
        if (k === "when") return (c, f) => (c ? f(p) : p);
        if (k === "hover") return () => p;
        return () => p; } });
      return p; };
    export const div = () => mk("div");
    export class View {}
    globalThis.__mk = mk;`,
  "gpui-base": `export const v_flex = () => globalThis.__mk("v"); export const h_flex = () => globalThis.__mk("h");`,
  "herdr": `
    const h = () => globalThis.__herdr;
    const fwd = (k, d) => (...a) => (h().api ? h().api[k](...a) : d(...a));
    export const checking = () => h().checking;
    export const props = () => h().props ?? null;
    export const appHome = () => "/synthetic-home";
    export const readTextFile = fwd("readTextFile", async () => { throw new Error("none"); });
    export const writeTextFile = fwd("writeTextFile", async (...a) => { h().writes.push(a[0]); });
    export const hc = fwd("hc", async () => ({ code: 1, stdout: "", stderr: "" }));
    export const exec = fwd("exec", async () => ({ code: 3, stdout: "", stderr: "" }));
    export const run = fwd("run", async (...a) => { h().runs.push(a); });
    export const spaces = fwd("spaces", () => []); export const panes = fwd("panes", () => []);
    export const agents = fwd("agents", () => []); export const terminals = fwd("terminals", () => []);
    export const focused = fwd("focused", () => null); export const machines = fwd("machines", () => []);
    export const theme = () => new Proxy({}, { get: (_t, k) => "#" + String(k) });`,
};

registerHooks({
  resolve(spec, ctx, next) {
    if (spec in STUBS) return { url: `stub:${spec}`, shortCircuit: true };
    return next(spec, ctx);
  },
  load(url, ctx, next) {
    if (url.startsWith("stub:")) return { format: "module", source: STUBS[url.slice(5)], shortCircuit: true };
    return next(url, ctx);
  },
});

globalThis.localStorage = { m: new Map(), getItem(k) { return this.m.get(k) ?? null; }, setItem(k, v) { this.m.set(k, v); } };

function texts(el, out = []) {
  out.push(...el.texts);
  for (const k of el.kids) texts(k, out);
  return out;
}
function ids(el, out = []) {
  out.push(...el.ids);
  for (const k of el.kids) ids(k, out);
  return out;
}
function fakeCx(log) {
  return {
    timer: { every: (ms) => log.push(["timer", ms]) },
    spawn: (f) => { log.push(["spawn"]); return f(fakeCx(log)); },
    notify: () => log.push(["notify"]),
  };
}

test("check mode: renders, starts no timer, scans and writes nothing", async () => {
  globalThis.__herdr = { checking: true, writes: [], runs: [] };
  const { default: TabSteward } = await import("../mods/tab-steward/main.js?check");
  const v = new TabSteward();
  const log = [];
  v.init({}, fakeCx(log));
  assert.deepEqual(log, []);
  const tree = v.render(fakeCx(log));
  const all = texts(tree).join("|");
  assert.match(all, /Tab Steward/);
  assert.match(all, /Check mode/);
  assert.match(all, /Not proof/);
  assert.deepEqual(globalThis.__herdr.writes, []);
  assert.deepEqual(globalThis.__herdr.runs, []);
});

test("live mode: ~60s timer, rows show their state with Show navigation and no action controls", async () => {
  globalThis.__herdr = { checking: false, writes: [], runs: [] };
  const { default: TabSteward } = await import("../mods/tab-steward/main.js?live");
  const v = new TabSteward();
  const log = [];
  v.init({ idleHours: 1 }, fakeCx(log));
  assert.deepEqual(log.find((e) => e[0] === "timer"), ["timer", 60000]);
  assert.equal(v.threshold, 3600 * 1000, "idleHours: 1 is allowed");
  await new Promise((r) => setImmediate(r));
  v.result = { rows: [
    { id: "tA", name: "n", spaceName: "s", candidate: true, actionable: true, idleMs: 73 * 3600e3, protections: [], reviewOnly: [], kind: "shell", settled: false },
    { id: "tR", name: "r", spaceName: "s", candidate: true, actionable: false, idleMs: 74 * 3600e3, protections: [], reviewOnly: ["remote"], kind: "agent", settled: false },
  ], saved: true };
  v.busy = false;
  const tree = v.render(fakeCx(log));
  const all = ids(tree);
  assert.ok(all.includes("show-tA") && all.includes("show-tR"));
  assert.ok(!all.some((i) => /^(settle|close|mode)/.test(i)), "no manual action, no switch");
  assert.match(texts(tree).join("|"), /shell · idle/);
  assert.match(texts(tree).join("|"), /review only · remote/);
  click(tree, "show-tA")(null, fakeCx(log));
  assert.deepEqual(globalThis.__herdr.runs, [["tab.select", { id: "tA" }]], "Show only navigates");
});

function fresh(props, herdr = {}) {
  globalThis.__herdr = { checking: false, writes: [], runs: [], ...herdr };
  return import(`../mods/tab-steward/main.js?${Math.random()}`).then(({ default: C }) => {
    const v = new C();
    v.init(props, fakeCx([]));
    return v;
  });
}

function click(el, id) {
  if (el.clicks[id]) return el.clicks[id];
  for (const k of el.kids) { const f = click(k, id); if (f) return f; }
  return null;
}

test("defaults: 168h threshold, production state file, no proof, nothing to switch", async () => {
  localStorage.m.clear();
  const v = await fresh({});
  assert.equal(v.threshold, 168 * 3600 * 1000);
  assert.match(v.path, /mods\/tab-steward\/\.state\.json$/);
  assert.equal(v.proofPath, null);
  const tree = v.render(fakeCx([]));
  assert.deepEqual(ids(tree).filter((i) => !/^(root|list|row-|show-)/.test(i)), []);
  assert.match(texts(tree).join("|"), /Every unpinned tab counts down/);
  assert.match(texts(tree).join("|"), /closes after 168h idle/);
});

test("earlier switches are ignored: canary, allowClose, autoClose, armId, stored mode and arm keys", async () => {
  const want = await fresh({});
  for (const props of [
    { canary: true, canaryIdleHours: 1 },
    { allowClose: false },
    { allowClose: true, autoClose: true },
    { allowClose: true, autoClose: "unpinned", armId: "unpinned-20261206T052040Z" },
    { autoClose: false, armId: "x" },
  ]) {
    for (const [mode, arm] of [["report", "off"], ["auto", "armed:old"], [null, null]]) {
      localStorage.m.clear();
      if (mode) localStorage.setItem("tab-steward.mode", mode);
      if (arm) localStorage.setItem("tab-steward.autoclose", arm);
      const v = await fresh(props);
      const what = `${JSON.stringify(props)} ${mode}/${arm}`;
      assert.equal(v.path, want.path, `${what}: the production state file`);
      assert.equal(v.proofPath, null, `${what}: no canary proof`);
      assert.equal(v.threshold, 168 * 3600 * 1000, `${what}: idleHours only`);
      assert.deepEqual(ids(v.render(fakeCx([]))).filter((i) => !/^(root|list)/.test(i)), [], `${what}: no controls`);
    }
  }
  localStorage.m.clear();
});

test("props.monitor adds the active health proof file; it is off by default", async () => {
  localStorage.m.clear();
  assert.equal((await fresh({})).proofPath, null);
  const v = await fresh({ monitor: true });
  assert.equal(v.monitor, true);
  assert.match(v.proofPath, /\.monitor\.json$/);
  assert.match(v.path, /\.state\.json$/);
  assert.match(texts(v.render(fakeCx([]))).join("|"), /mods\/tab-steward\/\.monitor\.json/);
});

test("layout props arrive through the herdr module's props(), not the init argument", async () => {
  localStorage.m.clear();
  // What the live layout stores under content.props (old keys included), with
  // an empty init argument.
  const v = await fresh({}, { props: { idleHours: 72, allowClose: true, autoClose: "unpinned", armId: "unpinned-20261206T052040Z", monitor: true } });
  assert.equal(v.threshold, 72 * 3600 * 1000);
  assert.equal(v.monitor, true);
  assert.match(v.proofPath, /\.monitor\.json$/);
  assert.match(v.path, /\.state\.json$/);
});

test("host props win over init args; neither source means the defaults", async () => {
  localStorage.m.clear();
  const v = await fresh({ idleHours: 1, monitor: false }, { props: { idleHours: 168, monitor: true } });
  assert.equal(v.threshold, 168 * 3600 * 1000);
  assert.equal(v.monitor, true);
  // Init args still work on a runtime whose props() gives nothing.
  const w = await fresh({ idleHours: 24 }, { props: null });
  assert.equal(w.threshold, 24 * 3600 * 1000);
  const x = await fresh(undefined, { props: undefined });
  assert.equal(x.monitor, false);
  assert.equal(x.threshold, 168 * 3600 * 1000);
});

test("check mode is unchanged when props arrive from the host", async () => {
  localStorage.m.clear();
  globalThis.__herdr = { checking: true, writes: [], runs: [], props: { monitor: true, idleHours: 1 } };
  const { default: C } = await import(`../mods/tab-steward/main.js?${Math.random()}`);
  const v = new C();
  const log = [];
  v.init({}, fakeCx(log));
  assert.deepEqual(log, [], "no timer, no scan");
  assert.equal(v.proofPath, undefined, "no paths resolved, so no files touched");
  assert.match(texts(v.render(fakeCx(log))).join("|"), /Check mode/);
});

test("the panel lists every counting tab with its countdown and the exception it will meet", async () => {
  localStorage.m.clear();
  const v = await fresh({ idleHours: 10 });
  const H = 3600e3;
  const base = { spaceName: "s", protections: [], reviewOnly: [], kind: "shell", settled: false, closeExempt: null };
  v.result = { rows: [
    // Unlabeled, not yet idle long enough to be a candidate: still listed.
    { ...base, id: "tU", name: "plain", candidate: false, actionable: false, idleMs: 3 * H, countdown: true, closeIdleMs: 3 * H, closeBlockers: ["input-unproven"] },
    { ...base, id: "tD", name: "due", candidate: true, actionable: true, idleMs: 12 * H, countdown: true, closeIdleMs: 11 * H, closeBlockers: ["input-unproven"], settleInstead: true },
    { ...base, id: "tB", name: "agent", kind: "agent", candidate: false, actionable: false, idleMs: 2 * H, countdown: true, closeIdleMs: 2 * H, closeBlockers: ["agent"] },
    { ...base, id: "tP", name: "pin", candidate: true, actionable: false, idleMs: 20 * H, protections: ["pinned"], countdown: false, closeIdleMs: 0, closeBlockers: ["pinned"], closeExempt: "pinned" },
    { ...base, id: "tC", name: "proved", candidate: true, actionable: true, idleMs: 30 * H, countdown: true, closeIdleMs: 30 * H, closeBlockers: [], closeEligible: true },
  ], saved: true };
  v.busy = false;
  const all = texts(v.render(fakeCx([]))).join("|");
  assert.match(all, /4 counting down/);
  assert.match(all, /countdown 7h 00m, then settle \(input-unproven\)/);
  assert.match(all, /settle next \(input-unproven\)/);
  assert.match(all, /countdown 8h 00m, then keep \(agent\)/);
  assert.match(all, /exempt: pinned/);
  assert.match(all, /close next/);
  assert.match(all, /shell · under 10h idle/, "a counting non-candidate is not called review-only");
  assert.match(all, /protected · pinned/);
  assert.match(all, /shell · idle/);
  assert.ok(!/review only · shell/.test(all));
  assert.match(all, /Herdr can't show whether a shell holds a draft/);
});

// ---------- end to end: the mounted panel acts with no switch at all ----------

const STATE = `/synthetic-home/${STATE_FILE}`;
// Observe a fake world up to one scan ago, as this build leaves it on disk,
// with tA's countdown due only from `now`; then mount the panel on that world.
async function history(api, now) {
  const start = now - HOUR - 1000, last = now - 60000;
  const at = (t) => pass(api, { owner: "copy-before", path: STATE, clock: () => t, thresholdMs: HOUR });
  for (let t = start; t < last; t += MAX_GAP_MS) await at(t);
  await at(last);
  assert.deepEqual(api.calls.run, [], "nothing was due before the panel mounted");
  // That copy is gone; its lease must not hold the panel back.
  const s = JSON.parse(api.files.get(STATE));
  s.lease = null;
  api.files.set(STATE, JSON.stringify(s));
}

for (const [name, props, store] of [
  ["no props at all", undefined, null],
  ["old disabled props", { idleHours: 1, allowClose: false, autoClose: false }, ["report", "off"]],
  ["an old canary", { idleHours: 1, canary: true }, null],
  ["the old legacy arm", { idleHours: 1, allowClose: true, autoClose: true }, ["auto", "armed"]],
]) {
  test(`mounted with ${name}: the first pass settles the due shell tab`, async () => {
    localStorage.m.clear();
    if (store) { localStorage.setItem("tab-steward.mode", store[0]); localStorage.setItem("tab-steward.autoclose", store[1]); }
    const api = fakeApi(world());
    await history(api, Date.now());
    const v = await fresh(props ?? { idleHours: 1 }, { api, props: props ?? null });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(api.calls.run, [["tab.settle", { id: "tA" }]], "acted, with no arm");
    assert.equal(v.result.action.instead, "input-unproven");
    assert.match(v.note, /Settled one tab instead of closing it/);
  });
}

test("check mode on the same world: no read, no write, no command", async () => {
  localStorage.m.clear();
  const api = fakeApi(world());
  await history(api, Date.now());
  const before = { files: api.files.get(STATE), hc: api.calls.hc.length, exec: api.calls.exec.length, writes: api.calls.writes.length };
  api.calls.run.length = 0;
  globalThis.__herdr = { checking: true, writes: [], runs: [], api, props: { idleHours: 1, monitor: true } };
  const { default: C } = await import(`../mods/tab-steward/main.js?${Math.random()}`);
  const v = new C();
  v.init({}, fakeCx([]));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(api.calls.run, []);
  assert.equal(api.calls.hc.length, before.hc);
  assert.equal(api.calls.exec.length, before.exec);
  assert.equal(api.calls.writes.length, before.writes);
  assert.equal(api.files.get(STATE), before.files);
});
