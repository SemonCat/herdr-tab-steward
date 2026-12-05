// A synthetic Herdr + herdr-core for tests. All names, ids and screens are made up.
// Every call is recorded so tests can prove which paths mutate and which don't.

export const T0 = Date.UTC(2030, 0, 1);

export function world() {
  return {
    machines: [{ name: null, layout: "ready" }],
    focused: { space: "s1", tab: "tX", pane: "pX", terminal: "t9", shown: true, agent: null },
    spaces: [{
      id: "s1", name: "demo", machine: null, active: true,
      tabs: [
        { id: "tA", name: "shell-a", active: false, named: true, panes: 1, settled: false, status: "idle", changed_at: 1000 },
        { id: "tB", name: "agent-b", active: false, named: true, panes: 1, settled: false, status: "idle", changed_at: 1000 },
        { id: "tX", name: "current", active: true, named: true, panes: 1, settled: false, status: "idle", changed_at: 1000 },
      ],
    }],
    panes: [
      { pane: "pA", tab: "tA", terminal: "t1", status: null, app: null, focused: false },
      { pane: "pB", tab: "tB", terminal: "t2", status: "idle", app: "agent", focused: false },
      { pane: "pX", tab: "tX", terminal: "t9", status: null, app: null, focused: true },
    ],
    agents: [{ address: "t2", tab: "tB", pinned: false, focused: false, status: "idle", seq: 4, since: 5 }],
    // App rows: hc ls omits labels/parent/status when absent; the App mirrors that loosely.
    terminals: [
      { address: "t1", labels: { "herdr.space": "s1", "herdr.tab": "tA" }, state: "live" },
      { address: "t2", labels: { "herdr.space": "s1", "herdr.tab": "tB" }, state: "live", status: { state: "idle", msg: "SECRET-STATUS" }, report: true },
      { address: "t9", labels: { "herdr.space": "s1", "herdr.tab": "tX" }, state: "live" },
    ],
    core: [
      { address: "t1", pid: 101, created_ms: 11, state: "live", reported: false, foreground: { pid: 101, name: "bash", argv: ["bash"], cwd: "/synthetic" }, labels: { "herdr.tab": "tA" } },
      { address: "t2", pid: 102, created_ms: 12, state: "live", reported: true, status: { state: "idle", msg: "SECRET-STATUS" }, status_ms: 7, turn: 3, foreground: { pid: 202, name: "node", argv: ["node"], cwd: "/synthetic" }, labels: { "herdr.tab": "tB" } },
      { address: "t9", pid: 109, created_ms: 19, state: "live", reported: false, foreground: { pid: 109, name: "zsh", argv: ["zsh"], cwd: "/synthetic" }, labels: { "herdr.tab": "tX" } },
    ],
    screens: { t1: "SECRET-OUTPUT line\nuser@box:~$ ", t2: "agent text", t9: "x$ " },
    children: { 101: false, 102: true, 109: false },
    hcFails: false,
  };
}

export function fakeApi(w, { files = new Map(), clock } = {}) {
  const calls = { run: [], hc: [], exec: [], writes: [] };
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const api = {
    calls, files,
    now: () => clock?.() ?? T0,
    random: () => 0.5,
    spaces: () => clone(w.spaces),
    panes: () => clone(w.panes),
    agents: () => clone(w.agents),
    terminals: () => clone(w.terminals),
    machines: () => clone(w.machines),
    focused: () => clone(w.focused),
    hc: async (args) => {
      calls.hc.push(args.slice());
      if (w.hcFails) return { code: 1, stdout: "", stderr: "down" };
      if (args[0] === "ls") return { code: 0, stdout: JSON.stringify(w.core), stderr: "" };
      if (args[0] === "read") {
        const s = w.screens[args[1]];
        return s == null ? { code: 1, stdout: "", stderr: "gone" } : { code: 0, stdout: s, stderr: "" };
      }
      return { code: 2, stdout: "", stderr: "unexpected" };
    },
    exec: async (cmd, args) => {
      calls.exec.push([cmd, ...args]);
      if (cmd !== "pgrep") return { code: 127, stdout: "", stderr: "" };
      const k = w.children[args[1]];
      return k === true ? { code: 0, stdout: "1\n", stderr: "" } : k === false ? { code: 1, stdout: "", stderr: "" } : { code: 3, stdout: "", stderr: "" };
    },
    run: async (name, args) => { calls.run.push([name, clone(args)]); return { ok: true }; },
    readTextFile: async (path) => {
      if (!files.has(path)) throw new Error("ENOENT");
      return files.get(path);
    },
    writeTextFile: async (path, text, expected) => {
      const cur = files.has(path) ? files.get(path) : null;
      if ((expected ?? null) !== cur) throw new Error("conflict");
      calls.writes.push(path);
      files.set(path, text);
    },
  };
  return api;
}
