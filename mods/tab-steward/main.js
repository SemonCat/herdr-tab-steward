import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  checking, appHome, readTextFile, writeTextFile, hc, exec, run,
  spaces, panes, agents, terminals, focused, machines, theme,
} from "herdr";
import { SCAN_MS, HOUR, idleThreshold } from "./policy.js";
import { STATE_FILE, scan, act } from "./adapter.js";

const api = { spaces, panes, agents, terminals, focused, machines, hc, exec, run, readTextFile, writeTextFile };
const CONFIRM_MS = 20 * 1000;
const ACTIONS_KEY = "tab-steward.actions";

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
    this.busy = false;
    this.note = "";
    this.confirm = null;
    this.actions = localStorage.getItem(ACTIONS_KEY) === "on";
    this.checkMode = checking();
    if (this.checkMode) return; // herdr-app check: no scans, no file writes.
    this.path = `${appHome()}/${STATE_FILE}`;
    cx.timer.every(SCAN_MS, (cx) => this.tick(cx));
    this.tick(cx);
  }

  tick(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        this.result = await scan(api, { owner: this.owner, path: this.path, now: Date.now(), thresholdMs: this.threshold });
      } catch {
        this.result = { error: "scan-failed", rows: [] };
      }
      this.busy = false;
      if (this.confirm && this.confirm.until < Date.now()) this.confirm = null;
      cx.notify();
    });
  }

  doAction(tabId, action, cx) {
    if (this.busy) return;
    this.busy = true;
    this.confirm = null;
    this.note = `${action === "close" ? "Closing" : "Settling"}: rechecking…`;
    cx.notify();
    cx.spawn(async (cx) => {
      let r;
      try {
        r = await act(api, { owner: this.owner, path: this.path, now: Date.now(), thresholdMs: this.threshold,
          tabId, action, log: (line) => console.log(line) });
      } catch {
        r = { ok: false, why: "action-failed" };
      }
      this.note = r.ok ? `${action === "close" ? "Closed" : "Settled"} one tab.` : `Not done: ${r.why}.`;
      this.busy = false;
      cx.notify();
    });
  }

  button(id, label, t, onClick, strong = false) {
    return div().id(id).px(6).rounded(4).border(1)
      .border_color(strong ? t.blocked : t.border).text_color(strong ? t.blocked : t.foreground)
      .hover((s) => s.bg(t.hover)).child(label).on_click(onClick);
  }

  row(r, t) {
    const closable = r.closeBlockers && r.closeBlockers.length === 0;
    const label = `${r.spaceName || "space"} › ${r.name || "tab"}`;
    const why = closable ? "plain shell · may close" : `review only · ${(r.closeBlockers ?? [])[0] ?? r.kind}`;
    const confirming = this.confirm?.tabId === r.id && this.confirm.until > Date.now();
    const controls = [];
    if (this.actions && !this.busy) {
      controls.push(this.button(`show-${r.id}`, "Show", t, () => run("tab.select", { id: r.id })));
      if (!r.settled) controls.push(this.button(`settle-${r.id}`, "Settle", t, (_e, cx) => this.doAction(r.id, "settle", cx)));
      if (closable && !confirming) {
        controls.push(this.button(`close-${r.id}`, "Close…", t, (_e, cx) => {
          this.confirm = { tabId: r.id, until: Date.now() + CONFIRM_MS };
          cx.notify();
        }));
      }
      if (confirming) {
        controls.push(this.button(`confirm-${r.id}`, "Confirm close", t, (_e, cx) => this.doAction(r.id, "close", cx), true));
        controls.push(this.button(`cancel-${r.id}`, "Cancel", t, (_e, cx) => { this.confirm = null; cx.notify(); }));
      }
    }
    return v_flex().id(`row-${r.id}`).gap(2).p(4).rounded(4).border(1).border_color(t.border)
      .child(h_flex().justify_between().gap(6)
        .child(div().truncate().text_color(t.foreground).child(label))
        .child(div().text_color(t.idle).child(hours(r.idleMs))))
      .child(div().text_color(closable ? t.done : t.muted).text_size(11).child(`${why}${r.settled ? " · settled" : ""}`))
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
        .child(this.button("mode", this.actions ? "Actions on" : "Report-only", t, (_e, cx) => {
          this.actions = !this.actions;
          this.confirm = null;
          localStorage.setItem(ACTIONS_KEY, this.actions ? "on" : "off");
          cx.notify();
        }, this.actions)))
      .child(div().text_color(t.muted).child(status))
      .child(div().text_color(t.dim).text_size(11)
        .child("Sampled about once a minute. Not proof that nobody typed or read anything."))
      .when(res?.saved === false && !res?.passive && !res?.error, (el) =>
        el.child(div().text_color(t.blocked).text_size(11).child("State not saved this scan; clocks may restart.")))
      .when(!!this.note, (el) => el.child(div().text_color(t.accent).text_size(11).child(this.note)))
      .child(v_flex().id("list").flex_1().overflow_y_scrollbar()
        .when(cands.length === 0, (el) => el.child(div().text_color(t.dim).child("No idle candidates.")))
        .children(cands.map((r) => this.row(r, t))));
  }
}
