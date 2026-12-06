import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { checking, hc, run, spaces, panes, agents, terminals, focused, machines, theme } from "herdr";
import { SCAN_MS, HOUR, scan } from "./panel.js";

const api = { spaces, panes, agents, terminals, focused, machines, hc, run };

function hours(ms) {
  const h = Math.floor(ms / HOUR);
  return h >= 48 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${h}h ${String(Math.floor((ms % HOUR) / 60000)).padStart(2, "0")}m`;
}

// A status panel for the headless observer. It holds no clocks and no
// state files; it reads each host's status and may settle one tab per pass.
export default class TabSteward extends View {
  init(_props, cx) {
    this.result = null;
    this.note = "";
    this.memory = { backoff: new Map() };
    this.busy = false;
    this.checkMode = checking();
    if (this.checkMode) return; // herdr-app check: no reads, no commands
    cx.timer.every(SCAN_MS, (cx) => this.tick(cx));
    this.tick(cx);
  }

  tick(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try { this.result = await scan(api, { memory: this.memory }); } catch { this.result = { error: true, hosts: [], rows: [] }; }
      const a = this.result.action;
      if (a) this.note = a.ok ? `Asked Herdr to settle the tab holding ${a.address} (accepted, not verified); it keeps running.`
        : `Settle of ${a.address} is unverified: Herdr gave no clear acceptance.`;
      this.busy = false;
      cx.notify();
    });
  }

  hostLine(h, t) {
    const name = h.machine ?? "this machine";
    const s = h.status;
    const c = s?.counts;
    const a = s?.accruing;
    const due = a && a.count ? ` · ${a.count} clock${a.count === 1 ? "" : "s"} accruing, nearest due in ${hours(a.nearest_ms)}` : "";
    const text = !s ? `${name}: no observer (${h.stale})`
      : h.stale ? `${name}: ${h.stale} · read-only`
      : `${name}: ${c.live} live · ${c.candidates} idle ≥ ${Math.round(s.threshold_ms / HOUR)}h · ${s.archive.total} finished archived (${s.archive.incomplete} partial)${due}`;
    return div().text_color(h.stale ? t.blocked : t.muted).text_size(11).child(text);
  }

  row(r, t) {
    const show = r.tab ? div().id(`show-${r.address}`).px(6).rounded(4).border(1).border_color(t.border).text_color(t.foreground)
      .hover((s) => s.bg(t.hover)).child("Show").on_click(() => run("tab.select", { id: r.tab })) : null;
    const why = r.ready ? "settle next (input unknown)" : `kept · ${r.blockers[0] ?? "unknown"}`;
    return v_flex().id(`row-${r.address}`).gap(2).p(4).rounded(4).border(1).border_color(t.border)
      .child(h_flex().justify_between().gap(6)
        .child(div().truncate().text_color(t.foreground).child(r.address))
        .child(div().text_color(t.idle).child(hours(r.idleMs))))
      .child(h_flex().justify_between().gap(6)
        .child(div().text_color(r.ready ? t.done : t.muted).text_size(11).child(why))
        .when(!!show, (el) => el.child(show)));
  }

  render(_cx) {
    const t = theme();
    const res = this.result;
    const status = this.checkMode ? "Check mode: not observing." : !res ? "Reading observers…" : res.error ? "Panel scan failed." : null;
    return v_flex().id("root").size_full().bg(t.surface).p(8).gap(6).text_size(12)
      .child(div().font_semibold().text_color(t.foreground).child("Tab Steward"))
      .child(div().text_color(t.dim).text_size(11)
        .child("A headless observer on each host keeps the idle clocks. Nothing is closed or removed: herdr-core can't show input state, close conditionally or remove safely. Idle plain shells may be settled (hidden, still running) after a fresh host check."))
      .when(!!status, (el) => el.child(div().text_color(t.muted).child(status)))
      .children((res?.hosts ?? []).map((h) => this.hostLine(h, t)))
      .when(!!this.note, (el) => el.child(div().text_color(t.accent).text_size(11).child(this.note)))
      .child(v_flex().id("list").flex_1().gap(4).overflow_y_scrollbar()
        .when(!!res && !res.error && res.rows.length === 0, (el) => el.child(div().text_color(t.dim).child("No idle candidates.")))
        .children((res?.rows ?? []).map((r) => this.row(r, t))));
  }
}
