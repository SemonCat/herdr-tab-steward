// `tab-steward check`: a read-only, same-host recheck of one candidate, run by
// the App panel through `hc exec [--on m]` right before it settles a tab. It
// proves fresh, on the host, that the exact terminal incarnation is still the
// one the observer attested: same Core, identity, observation token, full
// fingerprint (screen hash computed here, never returned), no children, no
// blockers, and the same App tab. It writes nothing and prints only ids,
// numbers and reason codes.
import path from "node:path";
import { CoreClient } from "./rpc.js";
import { normTerminal, topology, liveBlockers, placeBlockers, fingerprint } from "./policy.js";
import { readText } from "./store.js";
import { loadState } from "./observer.js";

const SLACK_MS = 60_000;

// want: {terminal, created, token}. Returns {ok, reasons, ...}.
export async function check(cfg, want) {
  const reasons = [];
  const out = (extra = {}) => ({ ok: reasons.length === 0, reasons, terminal: want.terminal, created_ms: want.created, ...extra });

  let status;
  try { status = JSON.parse(readText(path.join(cfg.dir, "status.json")) ?? "null"); } catch { status = null; }
  if (!status || status.kind !== "tab-steward-status" || status.ok !== true || !Array.isArray(status.candidates)) {
    reasons.push("status-invalid");
    return out();
  }
  const age = cfg.clock() - status.observed_ms;
  if (!(age >= -SLACK_MS && age <= 2 * status.interval_ms + SLACK_MS)) { reasons.push("status-stale"); return out(); }
  const cand = status.candidates.find((c) => c?.terminal === want.terminal);
  if (!cand || cand.created_ms !== want.created || cand.token !== want.token) { reasons.push("not-attested"); return out(); }
  if (cand.settle !== true) reasons.push("not-settleable");

  const state = loadState(path.join(cfg.dir, "state.json"), () => {}, { moveAside: false });
  const entry = state?.terms?.[want.terminal];
  if (!state || state.coreId !== status.core || !entry || entry.c !== want.created || !entry.fp.startsWith(want.token)) {
    reasons.push("state-mismatch");
    return out();
  }

  const client = new CoreClient(cfg.command, { timeoutMs: cfg.rpcTimeoutMs ?? 10000, env: cfg.env ?? process.env });
  try {
    const hello = await client.hello();
    if (hello.coreId !== state.coreId || hello.generation !== state.generation) { reasons.push("core-changed"); return out(); }
    const t = normTerminal(await client.call("terminal.get", { terminal: want.terminal }));
    if (!t) { reasons.push("unknown-schema"); return out(); }
    if (t.state !== "live" || t.createdMs !== want.created) { reasons.push("identity-changed"); return out(); }
    const list = await client.call("terminal.list", { all: true });
    if (!Array.isArray(list?.terminals)) { reasons.push("list-unknown"); return out(); }
    let descendants = false;
    for (const r of list.terminals) {
      const x = normTerminal(r);
      if (!x) { reasons.push("unknown-schema"); return out(); }
      if (x.parent === t.address && x.state === "live") descendants = true;
    }
    let screen = null;
    try {
      const r = await client.call("terminal.read", { terminal: t.address, lines: 0 });
      screen = typeof r?.text === "string" ? cfg.hashScreen(r.text) : null;
    } catch { screen = null; }
    const kids = Number.isInteger(t.pid) ? await cfg.hasChildren(t.pid) : null;
    reasons.push(...liveBlockers(t, { screen, kids, descendants }));
    let doc = null;
    try { doc = await client.call("doc.get", { name: "herdr-app" }); } catch { doc = null; }
    const place = placeBlockers(topology(doc), t.address);
    const { tab, blockers } = place;
    reasons.push(...blockers);
    if (!tab || tab.tab !== cand.tab || tab.space !== cand.space) reasons.push("tab-changed");
    if (fingerprint(t, screen, kids, place) !== entry.fp) reasons.push("activity");
    return out({ tab: tab?.tab ?? null, space: tab?.space ?? null });
  } catch (e) {
    reasons.push(`core:${e.kind ?? "error"}`);
    return out();
  } finally {
    client.close();
  }
}
