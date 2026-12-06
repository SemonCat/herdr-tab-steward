// Loads mods/tab-steward/main.js with adapter.js stubbed, to inspect the
// options one pass is given — in particular the arm it belongs to, which a
// disarm or re-arm while the pass is in flight must not be able to change.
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
    export { STATE_FILE, CANARY_STATE_FILE, CANARY_PROOF_FILE, MONITOR_PROOF_FILE } from ${JSON.stringify(REAL_ADAPTER)};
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

test("a pass belongs to the arm it started under: disarming or re-arming in flight stops its close", async () => {
  localStorage.m.clear();
  const v = await view({ allowClose: true, autoClose: true, armId: "rollout-1" });
  const o = globalThis.__pass;
  assert.equal(o.armSig, "props:rollout-1");
  assert.equal(o.closeArmed, true);
  assert.equal(o.armed, true);
  assert.equal(o.allowed("close"), true);

  // Disarmed while the pass is still running.
  v.closeArmed = false;
  v.armSig = null;
  assert.equal(o.allowed("close"), false);

  // Re-armed, but as a new arm: it may not spend the old arm's observed time.
  v.closeArmed = true;
  v.armSig = "armed:later-token";
  assert.equal(o.allowed("close"), false);

  // Only the original arm still permits this pass's close.
  v.armSig = "props:rollout-1";
  assert.equal(o.allowed("close"), true);
});

test("a manual settle pass does not close, but still records the arm", async () => {
  localStorage.m.clear();
  const v = await view({ allowClose: true, autoClose: true });
  v.mode = "manual";
  v.busy = false;
  v.tick(fakeCx(), { tabId: "tA" });
  await settle();
  const o = globalThis.__pass;
  assert.equal(o.closeArmed, false, "a requested settle never also closes");
  assert.equal(o.armed, true, "but the pass is still an armed one for the record");
  assert.equal(o.request.tabId, "tA");
  assert.equal(o.allowed("settle"), true);
  assert.equal(o.allowed("close"), true, "the arm itself is unchanged");
});

test("Report-only does not hold back a separate armed auto-close, and the panel says so", async () => {
  localStorage.m.clear();
  const v = await view({ allowClose: true, autoClose: true });
  assert.equal(v.mode, "report");
  assert.equal(v.closeArmed, true);
  const o = globalThis.__pass;
  assert.equal(o.allowed("close"), true, "close is a switch, not a mode");
  assert.equal(o.allowed("settle"), false, "while Report-only still blocks settles");
  const texts = (el, out = []) => { out.push(...el.texts); for (const k of el.kids) texts(k, out); return out; };
  assert.match(texts(v.render(fakeCx())).join("|"), /armed and stays armed in Report-only/);
});

test("each pass carries its arm's close scope: legacy for autoClose true, unpinned only when asked", async () => {
  localStorage.m.clear();
  await view({ allowClose: true, autoClose: true });
  assert.equal(globalThis.__pass.scope, "labeled");
  await view({ allowClose: true, autoClose: "unpinned" });
  assert.equal(globalThis.__pass.scope, "unpinned");
  localStorage.setItem("tab-steward.autoclose", "armed:old-token");
  await view({ allowClose: true });
  assert.equal(globalThis.__pass.scope, "labeled", "an old stored hand arm is not widened by the upgrade");
});
