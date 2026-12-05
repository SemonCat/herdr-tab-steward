// A synthetic Herdr + herdr-core for tests. All names, ids and screens are made up.
// Every call is recorded so tests can prove which paths mutate and which don't.
//
// Shape matches hc 0.1.23: `hc ls --json` rows are bare (address, agent, cwd,
// name, state, turn); `hc get <address> --json` carries pid, foreground,
// labels, parent, created_ms, reported, status, status_ms, turn.

export const T0 = Date.UTC(2030, 0, 1);

const rich = (address, pid, fg, labels, extra = {}) => ({
  address, argv: [fg], created_ms: pid, foreground: { pid, name: fg, argv: [fg], cwd: "/synthetic" },
  labels, parent: null, pid, reported: false, state: "live", status: null, status_ms: null, turn: 0, ...extra,
});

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
    terminals: [
      { address: "t1", labels: { "herdr.space": "s1", "herdr.tab": "tA" }, state: "live" },
      { address: "t2", labels: { "herdr.space": "s1", "herdr.tab": "tB" }, state: "live", status: { state: "idle", msg: "SECRET-STATUS" }, report: true },
      { address: "t9", labels: { "herdr.space": "s1", "herdr.tab": "tX" }, state: "live" },
    ],
    core: [
      rich("t1", 101, "bash", { "herdr.space": "s1", "herdr.tab": "tA" }),
      rich("t2", 102, "node", { "herdr.space": "s1", "herdr.tab": "tB" },
        { reported: true, status: { state: "idle", msg: "SECRET-STATUS" }, status_ms: 7, turn: 3 }),
      rich("t9", 109, "zsh", { "herdr.space": "s1", "herdr.tab": "tX" }),
    ],
    screens: { t1: "SECRET-OUTPUT line\nuser@box:~$ ", t2: "agent text", t9: "x$ " },
    children: { 101: false, 102: false, 109: false }, // pgrep -P: false -> exit 1, true -> exit 0, else exit 3
    applyClose: true, // whether a tab.close actually removes the tab (false: an ambiguous outcome)
    getFails: new Set(),
    remoteGet: false,
    hcFails: false,
    onHc: null,
  };
}

export { rich };

export function fakeApi(w, { files = new Map() } = {}) {
  const calls = { run: [], hc: [], exec: [], writes: [] };
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const api = {
    calls, files,
    spaces: () => clone(w.spaces),
    panes: () => clone(w.panes),
    agents: () => clone(w.agents),
    terminals: () => clone(w.terminals),
    machines: () => clone(w.machines),
    focused: () => clone(w.focused),
    hc: async (args) => {
      calls.hc.push(args.slice());
      if (w.onHc) w.onHc(args);
      if (w.hcFails) return { code: 1, stdout: "", stderr: "down" };
      if (args[0] === "ls") {
        const bare = w.core.filter((c) => c.state === "live")
          .map((c) => ({ address: c.address, agent: c.reported ? "agent" : null, cwd: "/synthetic", name: null, state: c.state, turn: c.turn }));
        return { code: 0, stdout: JSON.stringify(bare), stderr: "" };
      }
      if (args[0] === "get") {
        const a = args[1];
        if (w.getFails.has(a)) return { code: 1, stdout: "", stderr: "no" };
        if (a.includes("/") && !w.remoteGet) return { code: 1, stdout: "", stderr: "unsupported" };
        const row = w.core.find((c) => c.address === a);
        return row ? { code: 0, stdout: JSON.stringify(row), stderr: "" } : { code: 1, stdout: "", stderr: "unknown" };
      }
      if (args[0] === "read") {
        const s = w.screens[args[1]];
        return s == null ? { code: 1, stdout: "", stderr: "gone" } : { code: 0, stdout: s, stderr: "" };
      }
      return { code: 2, stdout: "", stderr: "unexpected" };
    },
    exec: async (cmd, args) => {
      calls.exec.push([cmd, ...args]);
      if (cmd !== "pgrep" || args[0] !== "-P") return { code: 127, stdout: "", stderr: "" };
      const k = w.children[args[1]];
      return k === true ? { code: 0, stdout: "4242\n", stderr: "" } : k === false ? { code: 1, stdout: "", stderr: "" } : { code: 3, stdout: "", stderr: "" };
    },
    run: async (name, args) => {
      calls.run.push([name, clone(args)]);
      if (name === "tab.close" && w.applyClose) {
        const gone = w.panes.filter((p) => p.tab === args.id).map((p) => p.terminal);
        for (const s of w.spaces) s.tabs = s.tabs.filter((t) => t.id !== args.id);
        w.panes = w.panes.filter((p) => p.tab !== args.id);
        w.terminals = w.terminals.filter((t) => !gone.includes(t.address));
        w.core = w.core.filter((t) => !gone.includes(t.address));
      }
      return { ok: true };
    },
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
