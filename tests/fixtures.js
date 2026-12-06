// Synthetic worlds for the fake core. Names, paths and screens are made up.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const FAKE_HC = new URL("./fake-hc.js", import.meta.url).pathname;
export const HOUR = 3600_000;

export function shell(address, pid, extra = {}) {
  return {
    address, argv: ["bash"], cols: 80, rows: 24, created_ms: 1_000 + pid, cwd: "/synthetic", die_with_parent: false,
    exit_code: null, finished_ms: null, foreground: { pid, name: "bash", argv: ["bash"], cwd: "/synthetic" },
    identity: "", keep: false, labels: {}, name: null, notify: false, parent: null, pid, reason: null,
    reported: false, rm: false, screen: "exact", signal: null, state: "live", status: null, status_ms: null,
    template: null, title: "", turn: 0, ...extra,
  };
}

export function finished(address, pid, extra = {}) {
  return shell(address, pid, { state: "finished", foreground: null, exit_code: 0, finished_ms: 5_000 + pid, reason: "exited", ...extra });
}

// spaces: [{id, tabs: [{id, terminals: [address...]}]}]
export function appDoc(spaces, version = 7) {
  return {
    version,
    value: {
      spaces: spaces.map((s) => ({
        id: s.id, name: "space", folder: "/synthetic",
        tabs: s.tabs.map((t) => ({
          id: t.id, name: "tab",
          root: { id: `r-${t.id}`, type: "row", children: t.terminals.map((a, i) => ({ id: `b-${t.id}-${i}`, type: "block", content: { terminal: a } })) },
        })),
      })),
    },
  };
}

export function sandbox(world) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tab-steward-test-"));
  const worldFile = path.join(dir, "world.json");
  const logFile = path.join(dir, "calls.log");
  const stateDir = path.join(dir, "state");
  const sb = {
    dir, worldFile, logFile, stateDir,
    write: (w) => fs.writeFileSync(worldFile, JSON.stringify(w)),
    read: () => JSON.parse(fs.readFileSync(worldFile, "utf8")),
    update: (fn) => { const w = sb.read(); fn(w); sb.write(w); },
    calls: () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
    env: { FAKE_HC_WORLD: worldFile, FAKE_HC_LOG: logFile },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
  sb.write(world);
  return sb;
}
