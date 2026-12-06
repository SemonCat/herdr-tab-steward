#!/usr/bin/env node
// An isolated `hc connect` analogue: line-delimited JSON-RPC on stdin/stdout,
// answering from a world file (FAKE_HC_WORLD) and appending every call to
// FAKE_HC_LOG. It never touches a real herdr-core. All data is synthetic.
// The world may set "mode" to misbehave: "garbage", "hang", "bad-hello", "exit";
// "delayMs" slows every answer.
import fs from "node:fs";
import readline from "node:readline";

const worldFile = process.env.FAKE_HC_WORLD;
const logFile = process.env.FAKE_HC_LOG;
const load = () => JSON.parse(fs.readFileSync(worldFile, "utf8"));
const save = (w) => fs.writeFileSync(worldFile, JSON.stringify(w));
const log = (m) => logFile && fs.appendFileSync(logFile, JSON.stringify(m) + "\n");
const out = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const err = (id, kind) => out({ jsonrpc: "2.0", id, error: { code: -32000, message: kind, data: { kind } } });

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const w0 = load();
  if (w0.delayMs) setTimeout(() => handle(line), w0.delayMs);
  else handle(line);
});

function handle(line) {
  const m = JSON.parse(line);
  const w = load();
  log({ method: m.method, params: m.params });
  if (w.mode === "exit") process.exit(1);
  if (w.mode === "hang") return;
  if (w.mode === "garbage") return void process.stdout.write("{not json\n");
  const p = m.params ?? {};
  const find = (a) => w.terminals.find((t) => t.address === a);
  const ok = (result) => out({ jsonrpc: "2.0", id: m.id, result });
  switch (m.method) {
    case "hello":
      if (w.mode === "bad-hello") return ok({ generation: 2 });
      return ok({
        generation: 1, version: "0.1.23", core: { id: w.coreId ?? "core-synthetic", name: "synthetic" }, framed: false, features: [],
        methods: ["hello", "terminal.list", "terminal.get", "terminal.read", "terminal.kill", "terminal.rm", "doc.get", "doc.set"],
      });
    case "terminal.list":
      return ok({ terminals: w.terminals.filter((t) => p.all || t.state === "live"), hidden_finished: 0, machines: [] });
    case "terminal.get": {
      const t = find(p.terminal);
      const o = (w.getOverride ?? {})[p.terminal]; // a change seen only by a later exact get
      return t ? ok(o ? { ...t, ...o } : t) : err(m.id, "not_found");
    }
    case "terminal.read": {
      const t = find(p.terminal);
      if (!t) return err(m.id, "not_found");
      if ((w.unreadable ?? []).includes(t.address)) return err(m.id, "unavailable");
      return ok({ text: (w.screens ?? {})[t.address] ?? "$ ", complete: true, how: "screen" });
    }
    case "doc.get":
      if (w.docError) return err(m.id, "unavailable");
      return ok(w.docs?.[p.name] ?? { value: null, version: 0 });
    case "terminal.rm": {
      const t = find(p.terminal);
      if (!t) return err(m.id, "not_found");
      if (t.state === "live") return err(m.id, "live");
      w.terminals = w.terminals.filter((x) => x !== t);
      save(w);
      return ok({ removed: t.address });
    }
    case "terminal.kill":
      return err(m.id, "unavailable"); // recorded; tests assert it is never reached
    default:
      return out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } });
  }
}
