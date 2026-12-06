// The host-side `check` the panel runs before settling, through the CLI and
// the isolated fake core. Each late change must make it refuse.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { FAKE_HC, shell, appDoc, sandbox } from "./fixtures.js";

const BIN = new URL("../bin/tab-steward.js", import.meta.url).pathname;

function setup() {
  // t1's root is a real childless process, so the host's child probe has something true to say.
  const root = spawn("sleep", ["60"], { stdio: "ignore" });
  const sb = sandbox({
    terminals: [shell("t1", root.pid), shell("t2", 102)],
    docs: { "herdr-app": appDoc([{ id: "s", tabs: [{ id: "a", terminals: ["t1"] }, { id: "b", terminals: ["t2"] }] }]) },
  });
  const env = { ...process.env, ...sb.env };
  const once = () => spawnSync(process.execPath, [BIN, "once", "--state-dir", sb.stateDir, "--hc", FAKE_HC, "--idle-hours", "1"], { env, encoding: "utf8" });
  assert.equal(once().status, 0);
  // Make t1 a current candidate: age its clock in state by more than the threshold.
  const sf = path.join(sb.stateDir, "state.json");
  const st = JSON.parse(fs.readFileSync(sf, "utf8"));
  st.terms.t1.since -= 2 * 3600_000;
  fs.writeFileSync(sf, JSON.stringify(st));
  assert.equal(once().status, 0);
  const status = JSON.parse(fs.readFileSync(path.join(sb.stateDir, "status.json"), "utf8"));
  const cand = status.candidates.find((c) => c.terminal === "t1");
  assert.ok(cand?.settle, "t1 is settleable");
  const check = (over = {}) => {
    const c = { ...cand, ...over };
    const r = spawnSync(process.execPath, [BIN, "check", "--state-dir", sb.stateDir, "--hc", FAKE_HC,
      "--terminal", c.terminal, "--created", String(c.created_ms), "--token", c.token], { env, encoding: "utf8" });
    return { code: r.status, out: JSON.parse(r.stdout) };
  };
  const cleanup = sb.cleanup;
  sb.cleanup = () => { root.kill(); cleanup(); };
  return { sb, cand, check, root };
}

test("check agrees with an unchanged candidate and returns no content", () => {
  const { sb, check } = setup();
  try {
    const r = check();
    assert.equal(r.code, 0, JSON.stringify(r.out));
    assert.deepEqual(r.out, { ok: true, reasons: [], terminal: "t1", created_ms: r.out.created_ms, tab: "a", space: "s" });
    assert.ok(!sb.calls().some((c) => ["terminal.rm", "terminal.kill"].includes(c.method)));
  } finally { sb.cleanup(); }
});

for (const [name, patch, reason] of [
  ["late screen change", (w) => { w.screens = { t1: "$ typed\n" }; }, "activity"],
  ["late opt-out", (w) => { w.terminals[0].labels = { "herdr.disposable": "0" }; }, "opted-out"],
  ["late pin", (w) => { w.terminals[0].labels = { "herdr.pinned": "" }; }, "pinned"],
  ["new incarnation", (w) => { w.terminals[0].created_ms += 1; }, "identity-changed"],
  ["late child terminal", (w) => { w.terminals.push(shell("t5", 105, { parent: "t1" })); }, "descendants"],
  ["late foreground job", (w) => { w.terminals[0].foreground = { pid: 4242, name: "vim", argv: ["vim"], cwd: "/x" }; }, "process"],
  ["tab became multi-pane", (w) => { w.docs["herdr-app"] = appDoc([{ id: "s", tabs: [{ id: "a", terminals: ["t1", "t2"] }, { id: "b", terminals: ["t2"] }] }]); }, "multi-pane"],
  ["moved to another tab", (w) => { w.docs["herdr-app"] = appDoc([{ id: "s", tabs: [{ id: "z", terminals: ["t1"] }, { id: "b", terminals: ["t2"] }] }]); }, "tab-changed"],
  ["core replaced", (w) => { w.coreId = "other-core"; }, "core-changed"],
]) {
  test(`check refuses: ${name}`, () => {
    const { sb, check } = setup();
    try {
      sb.update(patch);
      const r = check();
      assert.equal(r.code, 1);
      assert.ok(r.out.reasons.includes(reason), JSON.stringify(r.out));
    } finally { sb.cleanup(); }
  });
}

test("check refuses: late child process of the root shell", async () => {
  const { sb, check, root } = setup();
  try {
    // Re-point t1 at a process that has a child: this test runner's own pid has spawned children.
    sb.update((w) => { w.terminals[0].pid = process.pid; w.terminals[0].foreground.pid = process.pid; });
    const r = check();
    assert.equal(r.code, 1);
    assert.ok(r.out.reasons.includes("children"), JSON.stringify(r.out));
  } finally { root.kill(); sb.cleanup(); }
});

test("check refuses a wrong token, a stale status and a missing observer", () => {
  const { sb, check } = setup();
  try {
    assert.ok(check({ token: "0000000000000000" }).out.reasons.includes("not-attested"));
    const f = path.join(sb.stateDir, "status.json");
    const st = JSON.parse(fs.readFileSync(f, "utf8"));
    st.observed_ms -= 10 * 60_000;
    fs.writeFileSync(f, JSON.stringify(st));
    assert.ok(check().out.reasons.includes("status-stale"));
    fs.rmSync(path.join(sb.stateDir, "salt"));
    assert.ok(check().out.reasons.includes("no-observer"));
  } finally { sb.cleanup(); }
});
