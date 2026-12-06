import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  checking, appHome, readTextFile, writeTextFile, hc, exec, run,
  spaces, panes, agents, terminals, focused, machines, theme,
  props as layoutProps,
} from "herdr";
import { SCAN_MS, HOUR, idleHoursToMs } from "./policy.js";
import { STATE_FILE, MONITOR_PROOF_FILE, pass } from "./adapter.js";

const api = { spaces, panes, agents, terminals, focused, machines, hc, exec, run, readTextFile, writeTextFile };

const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);

// Herdr 0.1.20 hands a layout's `content.props` to the mod through the
// module's own props(), not through the init argument, which arrives empty.
// Take both and let the host's answer win; a runtime that gives us neither
// leaves every prop at its default (168h, no monitor).
function hostProps(fromInit) {
  let live = null;
  try { live = typeof layoutProps === "function" ? layoutProps() : null; } catch { live = null; }
  return { ...(obj(fromInit) ?? {}), ...(obj(live) ?? {}) };
}

function hours(ms) {
  const h = Math.floor(ms / HOUR);
  const m = Math.floor((ms % HOUR) / 60000);
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

export default class TabSteward extends View {
  init(initProps, cx) {
    const props = hostProps(initProps);
    // Cleanup always runs once mounted; there is nothing to arm. Only these
    // props are read. Earlier switches (allowClose, autoClose, armId, canary,
    // canaryIdleHours) and the stored mode/arm keys are ignored.
    this.threshold = idleHoursToMs(props.idleHours);
    // props.monitor === true: keep the health proof file.
    this.monitor = props.monitor === true;
    this.owner = `copy-${Math.random().toString(36).slice(2)}`;
    this.result = null;
    this.memory = {}; // survives failed state writes; remembers close attempts (never retried)
    this.busy = false;
    this.note = "";
    this.checkMode = checking();
    if (this.checkMode) return; // herdr-app check: no scans, no file writes, no commands.
    this.path = `${appHome()}/${STATE_FILE}`;
    this.proofPath = this.monitor ? `${appHome()}/${MONITOR_PROOF_FILE}` : null;
    cx.timer.every(SCAN_MS, (cx) => this.tick(cx));
    this.tick(cx);
  }

  tick(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        this.result = await pass(api, {
          owner: this.owner, path: this.path, clock: () => Date.now(), thresholdMs: this.threshold,
          proofPath: this.proofPath, memory: this.memory, log: (line) => console.log(line),
        });
      } catch {
        this.result = { error: "scan-failed", rows: [] };
      }
      const a = this.result.action;
      // A close says "ok" only after the tab is verified gone; a settle says
      // "ok" when Herdr accepted the command, which is not the same thing.
      if (a && a.kind === "close") this.note = a.ok ? "Closed one idle shell tab (verified)." : `Close not done: ${a.why}.`;
      else if (a) this.note = a.ok
        ? `Settled one tab instead of closing it (${a.instead}); it keeps running.` : `Not settled instead of closing: ${a.why}.`;
      this.busy = false;
      cx.notify();
    });
  }

  button(id, label, t, onClick) {
    return div().id(id).px(6).rounded(4).border(1).border_color(t.border).text_color(t.foreground)
      .hover((s) => s.bg(t.hover)).child(label).on_click(onClick);
  }

  row(r, t) {
    const label = `${r.spaceName || "space"} › ${r.name || "tab"}`;
    // Counting tabs that aren't candidates are listed too: say which kind of
    // "not actionable" each one is, not "review only" for all of them.
    const why = r.actionable ? `${r.kind} · idle`
      : r.protections.length ? `protected · ${r.protections[0]}`
      : r.reviewOnly.length ? `review only · ${r.reviewOnly[0]}`
      : !r.candidate ? `${r.kind} · under ${Math.round(this.threshold / HOUR)}h idle`
      : `review only · ${r.kind}`;
    let close = "";
    if (r.closeBlockers) {
      // What the countdown will meet when it runs out, said up front.
      const unproven = r.closeBlockers.length === 1 && r.closeBlockers[0] === "input-unproven";
      const then = !r.closeBlockers.length ? "close"
        : unproven && !r.settled ? "settle (input-unproven)" : `keep (${r.closeBlockers[0]})`;
      if (r.closeExempt) close = ` · exempt: ${r.closeExempt}`;
      else if (!r.countdown) close = "";
      else if (r.closeIdleMs < this.threshold) close = ` · countdown ${hours(this.threshold - r.closeIdleMs)}, then ${then}`;
      else close = r.closeEligible ? " · close next" : r.settleInstead ? " · settle next (input-unproven)" : ` · ${then}`;
    }
    // Navigation only: every action is the pass's own.
    const show = this.button(`show-${r.id}`, "Show", t, () => run("tab.select", { id: r.id }));
    return v_flex().id(`row-${r.id}`).gap(2).p(4).rounded(4).border(1).border_color(t.border)
      .child(h_flex().justify_between().gap(6)
        .child(div().truncate().text_color(t.foreground).child(label))
        .child(div().text_color(t.idle).child(hours(r.idleMs))))
      .child(div().text_color(r.actionable ? t.done : t.muted).text_size(11).child(`${why}${r.settled ? " · settled" : ""}${close}`))
      .child(h_flex().gap(4).text_size(11).child(show));
  }

  render(_cx) {
    const t = theme();
    const res = this.result;
    const rows = res?.rows ?? [];
    const cands = rows.filter((r) => r.candidate).sort((a, b) => b.idleMs - a.idleMs);
    // Every counting tab is listed too, so no countdown runs unseen.
    const counting = rows.filter((r) => r.countdown);
    const listed = [...new Set([...counting, ...cands])].sort((a, b) => (b.closeIdleMs ?? 0) - (a.closeIdleMs ?? 0) || b.idleMs - a.idleMs);
    const protectedCount = rows.filter((r) => r.protections.length).length;
    let status;
    if (this.checkMode) status = "Check mode: not observing.";
    else if (!res) status = "First scan…";
    else if (res.passive) status = "Another Tab Steward copy is observing; this one only waits.";
    else if (res.error) status = `Scan missed (${res.error}); idle clocks restart.`;
    else status = `${rows.length} tabs watched · ${protectedCount} protected · ${cands.length} idle ≥ ${Math.round(this.threshold / HOUR)}h` +
      ` · ${counting.length} counting down`;

    return v_flex().id("root").size_full().bg(t.surface).p(8).gap(6).text_size(12)
      .child(h_flex().justify_between().items_center()
        .child(div().font_semibold().text_color(t.foreground).child("Tab Steward"))
        .child(div().text_color(t.muted).text_size(11).child(`closes after ${Math.round(this.threshold / HOUR)}h idle`)))
      .child(div().text_color(t.dim).text_size(11)
        .child("Every unpinned tab counts down. Pin a tab, or label its terminal herdr.disposable=0, to keep it. Herdr can't show whether a shell holds a draft, so a shell without an exact prompt label is settled, not closed."))
      .when(this.monitor, (el) => el.child(div().text_color(t.dim).text_size(11)
        .child(`Health proof: ${MONITOR_PROOF_FILE}`)))
      .child(div().text_color(t.muted).child(status))
      .child(div().text_color(t.dim).text_size(11)
        .child("Sampled about once a minute. Not proof that nobody typed or read anything. Settle hides a tab; it keeps running."))
      .when(res?.saved === false && !res?.passive && !res?.error, (el) =>
        el.child(div().text_color(t.blocked).text_size(11).child("State not saved this scan; clocks may restart.")))
      .when(!!this.note, (el) => el.child(div().text_color(t.accent).text_size(11).child(this.note)))
      .child(v_flex().id("list").flex_1().overflow_y_scrollbar()
        .when(listed.length === 0, (el) => el.child(div().text_color(t.dim).child("No idle candidates.")))
        .children(listed.map((r) => this.row(r, t))));
  }
}
