// Loads mods/tab-steward/main.js with adapter.js stubbed, to inspect the
// options one pass is given: the same for every install, whatever earlier
// builds' props or stored keys say. There is no arm, mode or canary to pass.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const REAL_ADAPTER = new URL("../mods/tab-steward/adapter.js", import.meta.url).href;

const STUBS = {
  "gpui-kit": `
    const mk = () => { const el = { texts: [], ids: [], kids: [], clicks: {} };
      const p = new Proxy(el, { get(t, k) {
        if (k in t) return t[k];
        if (k === "child") return (c) => { if (typeof c === "string") t.texts.push(c); else t.kids.push(c); return p; };
        if (k === "children") return (cs) => { for (const c of cs) t.kids.push(c); return p; };
        if (k === "id") return (i) => { t.ids.push(i); t.lastId = i; return p; };
        if (k === "on_click") return (f) => { t.clicks[t.lastId] = f; return p; };
        if (k === "when") return (c, f) => (c ? f(p) : p);
        return () => p; } });
      return p; };
    export const div = () => mk();
    export class View {}
    globalThis.__mk = mk;`,
  "gpui-base": `export const v_flex = () => globalThis.__mk(); export const h_flex = () => globalThis.__mk();`,
  "herdr": `
    export const checking = () => false;
    export const props = () => globalThis.__layoutProps ?? null;
    export const appHome = () => "/synthetic-home";
    export const readTextFile = async () => { throw new Error("none"); };
    export const writeTextFile = async () => {};
    export const hc = async () => ({ code: 1, stdout: "", stderr: "" });
    export const exec = async () => ({ code: 3, stdout: "", stderr: "" });
    export const run = async () => {};
    export const spaces = () => []; export const panes = () => []; export const agents = () => [];
    export const terminals = () => []; export const focused = () => null; export const machines = () => [];
    export const theme = () => new Proxy({}, { get: (_t, k) => "#" + String(k) });`,
  // The real file names, but a pass() that only records what it was asked to do.
  "./adapter.js": `
    export { STATE_FILE, MONITOR_PROOF_FILE } from ${JSON.stringify(REAL_ADAPTER)};
    export const pass = async (_api, opts) => { globalThis.__pass = opts; return { rows: [], saved: true, action: null }; };`,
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

const fakeCx = () => ({ timer: { every: () => {} }, spawn: (f) => f(fakeCx()), notify: () => {} });
const settle = () => new Promise((r) => setImmediate(r));

async function view(props) {
  const { default: TabSteward } = await import(`../mods/tab-steward/main.js?${Math.random()}`);
  const v = new TabSteward();
  v.init(props, fakeCx());
  await settle();
  return v;
}

const KEYS = ["clock", "log", "memory", "owner", "path", "proofPath", "thresholdMs"];

test("every pass gets the same options, with no arm, mode, scope, request or canary", async () => {
  for (const props of [
    undefined, {}, { allowClose: false }, { allowClose: true, autoClose: true }, { autoClose: false },
    { allowClose: true, autoClose: "unpinned", armId: "unpinned-20261206T052040Z" },
    { canary: true, canaryIdleHours: 1 }, { mode: "report" },
  ]) {
    for (const stored of [null, ["report", "off"], ["manual", "armed"], ["auto", "unpinned:tok"]]) {
      localStorage.m.clear();
      if (stored) { localStorage.setItem("tab-steward.mode", stored[0]); localStorage.setItem("tab-steward.autoclose", stored[1]); }
      globalThis.__pass = null;
      await view(props);
      const o = globalThis.__pass;
      const what = `${JSON.stringify(props)} ${stored}`;
      assert.ok(o, `${what}: the first pass ran at mount`);
      assert.deepEqual(Object.keys(o).sort(), KEYS, what);
      assert.equal(o.path, "/synthetic-home/mods/tab-steward/.state.json", what);
      assert.equal(o.proofPath, null, what);
      assert.equal(o.thresholdMs, 168 * 3600 * 1000, what);
    }
  }
  localStorage.m.clear();
});

test("idleHours and monitor are the only props a pass reads", async () => {
  globalThis.__layoutProps = { idleHours: 24, monitor: true, allowClose: false, canary: true };
  await view({});
  globalThis.__layoutProps = null;
  const o = globalThis.__pass;
  assert.equal(o.thresholdMs, 24 * 3600 * 1000);
  assert.equal(o.proofPath, "/synthetic-home/mods/tab-steward/.monitor.json");
  assert.equal(o.path, "/synthetic-home/mods/tab-steward/.state.json");
});
