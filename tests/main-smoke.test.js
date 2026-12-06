// Loads mods/tab-steward/main.js against stub "gpui-kit", "gpui-base" and "herdr"
// modules to check the view wiring without a Herdr window.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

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
    export const checking = () => h().checking;
    export const props = () => h().props ?? null;
    export const appHome = () => "/synthetic-home";
    export const readTextFile = async () => { throw new Error("none"); };
    export const writeTextFile = async (...a) => { h().writes.push(a[0]); };
    export const hc = async () => ({ code: 1, stdout: "", stderr: "" });
    export const exec = async () => ({ code: 3, stdout: "", stderr: "" });
        export const run = async (...a) => { h().runs.push(a); };
    export const spaces = () => []; export const panes = () => []; export const agents = () => [];
    export const terminals = () => []; export const focused = () => null; export const machines = () => [];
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
  assert.match(all, /Report-only/);
  assert.match(all, /Not proof/);
  assert.deepEqual(globalThis.__herdr.writes, []);
  assert.deepEqual(globalThis.__herdr.runs, []);
});

test("live mode: ~60s timer, report-only shows candidates without action controls", async () => {
  globalThis.__herdr = { checking: false, writes: [], runs: [] };
  const { default: TabSteward } = await import("../mods/tab-steward/main.js?live");
  const v = new TabSteward();
  const log = [];
  v.init({ idleHours: 1 }, fakeCx(log));
  assert.deepEqual(log.find((e) => e[0] === "timer"), ["timer", 60000]);
  assert.equal(v.threshold, 3600 * 1000, "idleHours: 1 is allowed");
  assert.equal(v.allowClose, false);
  assert.equal(v.closeArmed, false);
  await new Promise((r) => setImmediate(r));
  v.result = { rows: [
    { id: "tA", name: "n", spaceName: "s", candidate: true, actionable: true, idleMs: 73 * 3600e3, protections: [], reviewOnly: [], kind: "shell", settled: false },
    { id: "tR", name: "r", spaceName: "s", candidate: true, actionable: false, idleMs: 74 * 3600e3, protections: [], reviewOnly: ["remote"], kind: "agent", settled: false },
  ], saved: true };
  v.busy = false;
  assert.equal(v.mode, "report");
  let tree = v.render(fakeCx(log));
  assert.ok(!ids(tree).some((i) => /^(show|settle)-/.test(i)));
  assert.match(texts(tree).join("|"), /shell · may settle/);
  assert.match(texts(tree).join("|"), /review only · remote/);
  v.mode = "manual";
  tree = v.render(fakeCx(log));
  const all = ids(tree);
  assert.ok(all.includes("settle-tA") && !all.includes("settle-tR") && all.includes("show-tR"));
  assert.ok(!all.some((i) => /close|confirm/.test(i)));
  assert.deepEqual(globalThis.__herdr.runs, []);
});

function fresh(props, herdr = {}) {
  globalThis.__herdr = { checking: false, writes: [], runs: [], ...herdr };
  return import(`../mods/tab-steward/main.js?${Math.random()}`).then(({ default: C }) => {
    const v = new C();
    v.init(props, fakeCx([]));
    return v;
  });
}

test("defaults: 168h threshold, report-only, no auto-close control", async () => {
  localStorage.m.clear();
  const v = await fresh({});
  assert.equal(v.threshold, 168 * 3600 * 1000);
  assert.equal(v.mode, "report");
  assert.ok(!ids(v.render(fakeCx([]))).some((i) => i.startsWith("close-")));
});

test("auto-close is a separate two-step arm, only with props.allowClose, never in the mode cycle", async () => {
  localStorage.m.clear();
  const v = await fresh({ allowClose: true });
  assert.equal(v.closeArmed, false);
  const tree = v.render(fakeCx([]));
  assert.ok(ids(tree).includes("close-arm"));
  // Cycling the mode button through every mode never arms close.
  for (let i = 0; i < 6; i++) { v.mode = ["report", "manual", "auto"][i % 3]; }
  assert.equal(v.closeArmed, false);
  v.arming = Date.now() + 10000;
  assert.ok(ids(v.render(fakeCx([]))).includes("close-arm-confirm"));
  // A stored "armed" value is ignored without allowClose.
  localStorage.setItem("tab-steward.autoclose", "armed");
  const w = await fresh({});
  assert.equal(w.closeArmed, false);
  const x = await fresh({ allowClose: true });
  assert.equal(x.closeArmed, true);
});

test("canary overrides stored modes and allowClose, shows the proof path, and clicks never act", async () => {
  localStorage.m.clear();
  localStorage.setItem("tab-steward.mode", "auto");
  localStorage.setItem("tab-steward.autoclose", "armed");
  const v = await fresh({ canary: true, allowClose: true, idleHours: 500 });
  assert.equal(v.mode, "report");
  assert.equal(v.allowClose, false);
  assert.equal(v.closeArmed, false);
  assert.equal(v.threshold, 3600 * 1000, "canary baseline defaults to 1h (canaryIdleHours)");
  assert.match(v.path, /\.canary-state\.json$/);
  assert.match(v.proofPath, /\.canary\.json$/);
  v.busy = false;
  v.tick(fakeCx([]), { tabId: "tA" });
  assert.equal(v.busy, false, "a click in a canary starts nothing");
  v.result = { rows: [{ id: "tA", name: "n", spaceName: "s", candidate: true, actionable: true, idleMs: 9e6, protections: [], reviewOnly: [], kind: "shell", settled: false, closeBlockers: [] }], saved: true };
  const tree = v.render(fakeCx([]));
  assert.ok(!ids(tree).some((i) => /^(show|settle|close|mode)/.test(i)));
  assert.match(texts(tree).join("|"), /Canary · report-only/);
  assert.match(texts(tree).join("|"), /mods\/tab-steward\/\.canary\.json/);
  assert.deepEqual(globalThis.__herdr.runs, []);
});

// ---------- declarative activation (layout props) and the monitor proof ----------

function click(el, id) {
  if (el.clicks[id]) return el.clicks[id];
  for (const k of el.kids) { const f = click(k, id); if (f) return f; }
  return null;
}

test("declarative auto-close needs allowClose AND autoClose exactly true", async () => {
  localStorage.m.clear();
  assert.equal((await fresh({ autoClose: true })).closeArmed, false, "autoClose alone arms nothing");
  assert.equal((await fresh({ allowClose: true, autoClose: "true" })).closeArmed, false, "a string is not true");
  assert.equal((await fresh({ allowClose: true, autoClose: 1 })).closeArmed, false, "1 is not true");
  assert.equal((await fresh({ allowClose: true })).closeArmed, false, "allowClose alone only offers the control");
  const v = await fresh({ allowClose: true, autoClose: true });
  assert.equal(v.closeArmed, true);
  assert.equal(v.armSig, "props:default");
  assert.ok(ids(v.render(fakeCx([]))).includes("close-disarm"));
  assert.match(texts(v.render(fakeCx([]))).join("|"), /Auto-close armed \(layout\)/);
});

test("props.armId names the arm, so a new one inherits no earlier armed time", async () => {
  localStorage.m.clear();
  const a = await fresh({ allowClose: true, autoClose: true, armId: "rollout-1" });
  const b = await fresh({ allowClose: true, autoClose: true, armId: "rollout-2" });
  assert.equal(a.armSig, "props:rollout-1");
  assert.equal(b.armSig, "props:rollout-2");
  assert.notEqual(a.armSig, b.armSig);
  const c = await fresh({ allowClose: true, autoClose: true, armId: "" });
  assert.equal(c.armSig, "props:default", "an empty armId is no armId");
});

test("canary forces the declarative arm and the monitor proof off", async () => {
  localStorage.m.clear();
  const v = await fresh({ canary: true, allowClose: true, autoClose: true, armId: "x", monitor: true });
  assert.equal(v.allowClose, false);
  assert.equal(v.closeArmed, false);
  assert.equal(v.armSig, null);
  assert.equal(v.monitor, false);
  assert.match(v.proofPath, /\.canary\.json$/);
  assert.ok(!ids(v.render(fakeCx([]))).some((i) => i.startsWith("close-")));
});

test("the two-click arm issues a fresh arm token; disarming clears it", async () => {
  localStorage.m.clear();
  const v = await fresh({ allowClose: true });
  v.arming = Date.now() + 10000;
  click(v.render(fakeCx([])), "close-arm-confirm")(null, fakeCx([]));
  assert.equal(v.closeArmed, true);
  const first = v.armSig;
  assert.match(first, /^unpinned:/, "a new hand arm is the wider, labelless scope");
  assert.equal(v.closeScope, "unpinned");
  assert.equal(localStorage.getItem("tab-steward.autoclose"), first);
  // Disarm, then arm again: a different token, so the close clocks restart.
  click(v.render(fakeCx([])), "close-disarm")(null, fakeCx([]));
  assert.equal(v.closeArmed, false);
  assert.equal(v.armSig, null);
  assert.equal(localStorage.getItem("tab-steward.autoclose"), "off");
  v.arming = Date.now() + 10000;
  click(v.render(fakeCx([])), "close-arm-confirm")(null, fakeCx([]));
  assert.notEqual(v.armSig, first, "re-arming is a new arm");
});

test("props.monitor adds the active health proof file; it is off by default", async () => {
  localStorage.m.clear();
  assert.equal((await fresh({})).proofPath, null);
  const v = await fresh({ monitor: true });
  assert.equal(v.monitor, true);
  assert.match(v.proofPath, /\.monitor\.json$/);
  assert.match(v.path, /\.state\.json$/, "monitor observes production state, unlike a canary");
  assert.match(texts(v.render(fakeCx([]))).join("|"), /mods\/tab-steward\/\.monitor\.json/);
});

test("layout props arrive through the herdr module's props(), not the init argument", async () => {
  localStorage.m.clear();
  // Exactly what the live omarchy layout stores under content.props, with an
  // empty init argument — the shape that left armSig null and no proof file.
  const v = await fresh({}, { props: { idleHours: 168, allowClose: true, autoClose: true, armId: "rollout-7", monitor: true } });
  assert.equal(v.threshold, 168 * 3600 * 1000);
  assert.equal(v.allowClose, true);
  assert.equal(v.closeArmed, true);
  assert.equal(v.armSig, "props:rollout-7");
  assert.equal(v.monitor, true);
  assert.match(v.proofPath, /\.monitor\.json$/);
  assert.match(v.path, /\.state\.json$/);
});

test("host props win over init args, and neither source still means report-only", async () => {
  localStorage.m.clear();
  const v = await fresh({ idleHours: 1, allowClose: false }, { props: { idleHours: 168, allowClose: true, autoClose: true } });
  assert.equal(v.threshold, 168 * 3600 * 1000);
  assert.equal(v.closeArmed, true);
  // Init args still work on a runtime whose props() gives nothing.
  const w = await fresh({ allowClose: true, autoClose: true, armId: "a" }, { props: null });
  assert.equal(w.armSig, "props:a");
  const x = await fresh(undefined, { props: undefined });
  assert.equal(x.allowClose, false);
  assert.equal(x.closeArmed, false);
  assert.equal(x.monitor, false);
  assert.equal(x.threshold, 168 * 3600 * 1000);
});

test("check mode is unchanged when props arrive from the host", async () => {
  localStorage.m.clear();
  globalThis.__herdr = { checking: true, writes: [], runs: [], props: { allowClose: true, autoClose: true, monitor: true } };
  const { default: C } = await import(`../mods/tab-steward/main.js?${Math.random()}`);
  const v = new C();
  const log = [];
  v.init({}, fakeCx(log));
  assert.deepEqual(log, [], "no timer, no scan");
  assert.equal(v.proofPath, undefined, "no paths resolved, so no files touched");
  assert.match(texts(v.render(fakeCx(log))).join("|"), /Check mode/);
});

test("armed panel lists every counting tab with its countdown and the exception it will meet", async () => {
  localStorage.m.clear();
  const v = await fresh({ allowClose: true, autoClose: "unpinned", idleHours: 10 });
  const H = 3600e3;
  const base = { spaceName: "s", protections: [], reviewOnly: [], kind: "shell", settled: false, closeExempt: null };
  v.result = { rows: [
    // Unlabeled, not yet idle long enough to be a candidate: still listed.
    { ...base, id: "tU", name: "plain", candidate: false, actionable: false, idleMs: 3 * H, countdown: true, closeIdleMs: 3 * H, closeBlockers: ["input-unproven"] },
    { ...base, id: "tD", name: "due", candidate: true, actionable: true, idleMs: 12 * H, countdown: true, closeIdleMs: 11 * H, closeBlockers: ["input-unproven"], settleInstead: true },
    { ...base, id: "tB", name: "agent", kind: "agent", candidate: false, actionable: false, idleMs: 2 * H, countdown: true, closeIdleMs: 2 * H, closeBlockers: ["agent"] },
    { ...base, id: "tP", name: "pin", candidate: true, actionable: false, idleMs: 20 * H, protections: ["pinned"], countdown: false, closeIdleMs: 0, closeBlockers: ["pinned"], closeExempt: "pinned" },
  ], saved: true };
  v.busy = false;
  const all = texts(v.render(fakeCx([]))).join("|");
  assert.match(all, /3 counting down/);
  assert.match(all, /countdown 7h 00m, then settle \(input-unproven\)/);
  assert.match(all, /settle next \(input-unproven\)/);
  assert.match(all, /countdown 8h 00m, then keep \(agent\)/);
  assert.match(all, /exempt: pinned/);
  assert.match(all, /shell · under 10h idle/, "a counting non-candidate is not called review-only");
  assert.match(all, /protected · pinned/);
  assert.match(all, /shell · may settle/);
  assert.ok(!/review only · shell/.test(all));
  assert.match(all, /Herdr can't show whether a shell holds a draft/);
});

test("layout contract: autoClose true stays the legacy labelled-only arm; only \"unpinned\" widens", async () => {
  localStorage.m.clear();
  const legacy = await fresh({ allowClose: true, autoClose: true });
  assert.equal(legacy.closeScope, "labeled");
  assert.equal(legacy.armSig, "props:default", "same arm signature as before: an upgrade keeps its clocks");
  let all = texts(legacy.render(fakeCx([]))).join("|");
  assert.match(all, /Auto-close armed \(layout\) · disarm/);
  assert.match(all, /Legacy arm: only terminals labelled herdr\.disposable=1/);
  const wide = await fresh({ allowClose: true, autoClose: "unpinned", armId: "r2" });
  assert.equal(wide.closeScope, "unpinned");
  assert.equal(wide.closeArmed, true);
  all = texts(wide.render(fakeCx([]))).join("|");
  assert.match(all, /Auto-close armed \(layout, unpinned\)/);
  assert.match(all, /Every unpinned tab counts down/);
  for (const v of ["Unpinned", "all", 1, false]) {
    assert.equal((await fresh({ allowClose: true, autoClose: v })).closeArmed, false, `autoClose ${v} arms nothing`);
  }
  assert.equal((await fresh({ autoClose: "unpinned" })).closeArmed, false, "still needs allowClose");
  // Hand arms stored by an older version stay legacy; a new confirm widens.
  localStorage.setItem("tab-steward.autoclose", "armed:old");
  assert.equal((await fresh({ allowClose: true })).closeScope, "labeled");
  localStorage.setItem("tab-steward.autoclose", "armed");
  assert.equal((await fresh({ allowClose: true })).closeScope, "labeled");
  localStorage.m.clear();
  const v = await fresh({ allowClose: true });
  v.arming = Date.now() + 10000;
  all = texts(v.render(fakeCx([]))).join("|");
  assert.match(all, /every unpinned tab counts down, no labels needed/);
  assert.match(all, /drafts can't be seen/);
  assert.match(all, /otherwise settled/);
});
