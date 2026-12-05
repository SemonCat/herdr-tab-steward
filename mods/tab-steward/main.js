import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  checking, appHome, readTextFile, writeTextFile, hc, run,
  spaces, panes, agents, terminals, focused, machines, theme,
} from "herdr";
import { SCAN_MS, HOUR, idleThreshold } from "./policy.js";
import { STATE_FILE, pass } from "./adapter.js";

const api = { spaces, panes, agents, terminals, focused, machines, hc, run, readTextFile, writeTextFile };
const MODE_KEY = "tab-steward.mode";
// report: list only. manual: Show/Settle buttons. auto: manual + at most one settle per pass.
const MODES = ["report", "manual", "auto"];
const MODE_LABEL = { report: "Report-only", manual: "Manual settle", auto: "Auto-settle" };

function hours(ms) {
  const h = Math.floor(ms / HOUR);
  const m = Math.floor((ms % HOUR) / 60000);
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

export default class TabSteward extends View {
  init(props, cx) {
    this.threshold = idleThreshold(Number(props?.idleHours) * HOUR);
    this.owner = `copy-${Math.random().toString(36).slice(2)}`;
    this.result = null;
    this.memory = {}; // survives failed state writes: a failed pass still restarts clocks
    this.busy = false;
    this.note = "";
    const saved = localStorage.getItem(MODE_KEY);
    this.mode = MODES.includes(saved) ? saved : "report";
    this.checkMode = checking();
    if (this.checkMode) return; // herdr-app check: no scans, no file writes.
    this.path = `${appHome()}/${STATE_FILE}`;
    cx.timer.every(SCAN_MS, (cx) => this.tick(cx, null));
    this.tick(cx, null);
  }

  tick(cx, request) {
    if (this.busy) return;
    this.busy = true;
    if (request) { this.note = "Settling: rechecking…"; cx.notify(); }
    cx.spawn(async (cx) => {
      try {
        this.result = await pass(api, {
          owner: this.owner, path: this.path, clock: () => Date.now(), thresholdMs: this.threshold,
          request, autoSettle: !request && this.mode === "auto", memory: this.memory,
          // Read again right before the command: switching modes mid-pass stops it.
          allowed: request ? () => this.mode !== "report" : () => this.mode === "auto",
          log: (line) => console.log(line),
        });
      } catch {
        this.result = { error: "scan-failed", rows: [] };
      }
      const a = this.result.action;
      if (a) this.note = a.ok ? "Settled one tab (still running)." : `Not settled: ${a.why}.`;
      this.busy = false;
      cx.notify();
    });
  }

  button(id, label, t, onClick, strong = false) {
    return div().id(id).px(6).rounded(4).border(1)
      .border_color(strong ? t.accent : t.border).text_color(strong ? t.accent : t.foreground)
      .hover((s) => s.bg(t.hover)).child(label).on_click(onClick);
  }

  row(r, t) {
    const label = `${r.spaceName || "space"} › ${r.name || "tab"}`;
    const why = r.actionable ? `${r.kind} · may settle` : `review only · ${r.reviewOnly[0] ?? r.kind}`;
    const controls = [];
    if (this.mode !== "report" && !this.busy) {
      controls.push(this.button(`show-${r.id}`, "Show", t, () => run("tab.select", { id: r.id })));
      if (r.actionable && !r.settled) controls.push(this.button(`settle-${r.id}`, "Settle", t, (_e, cx) => this.tick(cx, { tabId: r.id })));
    }
    return v_flex().id(`row-${r.id}`).gap(2).p(4).rounded(4).border(1).border_color(t.border)
      .child(h_flex().justify_between().gap(6)
        .child(div().truncate().text_color(t.foreground).child(label))
        .child(div().text_color(t.idle).child(hours(r.idleMs))))
      .child(div().text_color(r.actionable ? t.done : t.muted).text_size(11).child(`${why}${r.settled ? " · settled" : ""}`))
      .when(controls.length > 0, (el) => el.child(h_flex().gap(4).text_size(11).children(controls)));
  }

  render(_cx) {
    const t = theme();
    const res = this.result;
    const rows = res?.rows ?? [];
    const cands = rows.filter((r) => r.candidate).sort((a, b) => b.idleMs - a.idleMs);
    const protectedCount = rows.filter((r) => r.protections.length).length;
    let status;
    if (this.checkMode) status = "Check mode: not observing.";
    else if (!res) status = "First scan…";
    else if (res.passive) status = "Another Tab Steward copy is observing; this one only waits.";
    else if (res.error) status = `Scan missed (${res.error}); idle clocks restart after a gap.`;
    else status = `${rows.length} tabs watched · ${protectedCount} protected · ${cands.length} idle ≥ ${Math.round(this.threshold / HOUR)}h`;

    return v_flex().id("root").size_full().bg(t.surface).p(8).gap(6).text_size(12)
      .child(h_flex().justify_between().items_center()
        .child(div().font_semibold().text_color(t.foreground).child("Tab Steward"))
        .child(this.button("mode", MODE_LABEL[this.mode], t, (_e, cx) => {
          this.mode = MODES[(MODES.indexOf(this.mode) + 1) % MODES.length];
          localStorage.setItem(MODE_KEY, this.mode);
          cx.notify();
        }, this.mode !== "report")))
      .child(div().text_color(t.muted).child(status))
      .child(div().text_color(t.dim).text_size(11)
        .child("Sampled about once a minute. Not proof that nobody typed or read anything. Settle hides a tab; it keeps running."))
      .when(res?.saved === false && !res?.passive && !res?.error, (el) =>
        el.child(div().text_color(t.blocked).text_size(11).child("State not saved this scan; clocks may restart.")))
      .when(!!this.note, (el) => el.child(div().text_color(t.accent).text_size(11).child(this.note)))
      .child(v_flex().id("list").flex_1().overflow_y_scrollbar()
        .when(cands.length === 0, (el) => el.child(div().text_color(t.dim).child("No idle candidates.")))
        .children(cands.map((r) => this.row(r, t))));
  }
}
