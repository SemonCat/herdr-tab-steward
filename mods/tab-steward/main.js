import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  checking, appHome, readTextFile, writeTextFile, hc, exec, run,
  spaces, panes, agents, terminals, focused, machines, theme,
  props as layoutProps,
} from "herdr";
import { SCAN_MS, HOUR, idleHoursToMs } from "./policy.js";
import { STATE_FILE, CANARY_STATE_FILE, CANARY_PROOF_FILE, MONITOR_PROOF_FILE, pass } from "./adapter.js";

const api = { spaces, panes, agents, terminals, focused, machines, hc, exec, run, readTextFile, writeTextFile };
const MODE_KEY = "tab-steward.mode";
const CLOSE_KEY = "tab-steward.autoclose";
const ARM_MS = 20 * 1000;
// report: list only. manual: Show/Settle buttons. auto: manual + at most one settle per pass.
// Auto-close is separate: never part of this cycle (see closeArmed).
const MODES = ["report", "manual", "auto"];
const MODE_LABEL = { report: "Report-only", manual: "Manual settle", auto: "Auto-settle" };

const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);

// Herdr 0.1.20 hands a layout's `content.props` to the mod through the
// module's own props(), not through the init argument, which arrives empty.
// Take both and let the host's answer win; a runtime that gives us neither
// leaves every prop at its default, which is report-only.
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
    // props.canary === true: forced report-only, separate state, proof file. Overrides everything.
    this.canary = props.canary === true;
    this.threshold = this.canary ? idleHoursToMs(props.canaryIdleHours, 1) : idleHoursToMs(props.idleHours);
    // props.allowClose === true is required before auto-close can even be armed.
    this.allowClose = !this.canary && props.allowClose === true;
    // props.monitor === true: an active install keeps the same health proof.
    this.monitor = !this.canary && props.monitor === true;
    // Declarative opt-in: allowClose exactly true AND autoClose exactly true
    // (the legacy arm: only terminals labelled herdr.disposable=1, unchanged by
    // an upgrade) or exactly "unpinned" (every unpinned tab counts down, no
    // labels). props.armId names this arm, so a new one never inherits an
    // older arm's observed time.
    const declared = props.autoClose === true ? "labeled" : props.autoClose === "unpinned" ? "unpinned" : null;
    this.declaredClose = this.allowClose && declared !== null;
    this.armId = typeof props.armId === "string" && props.armId !== "" ? props.armId : null;
    this.owner = `copy-${Math.random().toString(36).slice(2)}`;
    this.result = null;
    this.memory = {}; // survives failed state writes; remembers close attempts (never retried)
    this.busy = false;
    this.note = "";
    this.arming = 0;
    const saved = localStorage.getItem(MODE_KEY);
    this.mode = this.canary ? "report" : MODES.includes(saved) ? saved : "report";
    // The layout's declarative arm wins at init; the two-click control still
    // arms (and disarms, until this panel reloads) an install without it.
    // Hand arms stored by older versions ("armed", "armed:<token>") stay
    // legacy labeled-only; only a new confirm ("unpinned:<token>") widens.
    const stored = localStorage.getItem(CLOSE_KEY);
    const storedLegacy = stored === "armed" || (typeof stored === "string" && stored.startsWith("armed:"));
    const storedWide = typeof stored === "string" && stored.startsWith("unpinned:");
    this.closeArmed = this.declaredClose || (this.allowClose && (storedLegacy || storedWide));
    this.armSig = !this.closeArmed ? null : this.declaredClose ? `props:${this.armId ?? "default"}` : stored;
    this.closeScope = this.declaredClose ? declared : storedWide ? "unpinned" : "labeled";
    this.checkMode = checking();
    if (this.checkMode) return; // herdr-app check: no scans, no file writes.
    this.path = `${appHome()}/${this.canary ? CANARY_STATE_FILE : STATE_FILE}`;
    const proof = this.canary ? CANARY_PROOF_FILE : this.monitor ? MONITOR_PROOF_FILE : null;
    this.proofPath = proof ? `${appHome()}/${proof}` : null;
    this.proofFile = proof;
    cx.timer.every(SCAN_MS, (cx) => this.tick(cx, null));
    this.tick(cx, null);
  }

  tick(cx, request) {
    if (this.busy) return;
    if (this.canary && request) return; // clicks never act in a canary
    this.busy = true;
    // The arm this pass belongs to. A disarm and re-arm while it is in flight
    // makes a new arm, which must not spend the old arm's observed time.
    const armSig = this.armSig;
    const armed = this.closeArmed;
    const scope = this.closeScope;
    if (request) { this.note = "Settling: rechecking…"; cx.notify(); }
    cx.spawn(async (cx) => {
      try {
        this.result = await pass(api, {
          owner: this.owner, path: this.path, clock: () => Date.now(), thresholdMs: this.threshold,
          canary: this.canary, proofPath: this.proofPath,
          request, autoSettle: !request && this.mode === "auto", closeArmed: !request && armed,
          armSig, scope, armed, memory: this.memory,
          // Read again right before the command: switching modes mid-pass stops
          // it, and so does any change of arm since this pass started.
          allowed: (kind) => !this.canary && (kind === "close"
            ? this.allowClose && this.closeArmed && this.armSig === armSig
            : request ? this.mode !== "report" : this.mode === "auto"),
          log: (line) => console.log(line),
        });
      } catch {
        this.result = { error: "scan-failed", rows: [] };
      }
      const a = this.result.action;
      // A close says "ok" only after the tab is verified gone; a settle says
      // "ok" when Herdr accepted the command, which is not the same thing.
      if (a && a.kind === "close") this.note = a.ok ? "Closed one idle shell tab (verified)." : `Close not done: ${a.why}.`;
      else if (a && a.instead) this.note = a.ok
        ? `Settled one tab instead of closing it (${a.instead}); it keeps running.` : `Not settled instead of closing: ${a.why}.`;
      else if (a) this.note = a.ok ? "Settle accepted for one tab (still running)." : `Not settled: ${a.why}.`;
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
    // Armed lists counting tabs that aren't candidates too: say which kind of
    // "not actionable" each one is, not "review only" for all of them.
    const why = r.actionable ? `${r.kind} · may settle`
      : r.protections.length ? `protected · ${r.protections[0]}`
      : r.reviewOnly.length ? `review only · ${r.reviewOnly[0]}`
      : !r.candidate ? `${r.kind} · under ${Math.round(this.threshold / HOUR)}h idle`
      : `review only · ${r.kind}`;
    let close = "";
    if (this.closeArmed && r.closeBlockers) {
      // What the countdown will meet when it runs out, said up front.
      const unproven = r.closeBlockers.length === 1 && r.closeBlockers[0] === "input-unproven";
      const then = !r.closeBlockers.length ? "close"
        : unproven && !r.settled ? "settle (input-unproven)" : `keep (${r.closeBlockers[0]})`;
      if (r.closeExempt === "not-designated") close = ""; // legacy arm: not in scope at all
      else if (r.closeExempt) close = ` · exempt: ${r.closeExempt}`;
      else if (!r.countdown) close = "";
      else if (r.closeIdleMs < this.threshold) close = ` · countdown ${hours(this.threshold - r.closeIdleMs)}, then ${then}`;
      else close = r.closeEligible ? " · auto-close next" : r.settleInstead ? " · settle next (input-unproven)" : ` · ${then}`;
    }
    const controls = [];
    if (!this.canary && this.mode !== "report" && !this.busy) {
      controls.push(this.button(`show-${r.id}`, "Show", t, () => run("tab.select", { id: r.id })));
      if (r.actionable && !r.settled) controls.push(this.button(`settle-${r.id}`, "Settle", t, (_e, cx) => this.tick(cx, { tabId: r.id })));
    }
    return v_flex().id(`row-${r.id}`).gap(2).p(4).rounded(4).border(1).border_color(t.border)
      .child(h_flex().justify_between().gap(6)
        .child(div().truncate().text_color(t.foreground).child(label))
        .child(div().text_color(t.idle).child(hours(r.idleMs))))
      .child(div().text_color(r.actionable ? t.done : t.muted).text_size(11).child(`${why}${r.settled ? " · settled" : ""}${close}`))
      .when(controls.length > 0, (el) => el.child(h_flex().gap(4).text_size(11).children(controls)));
  }

  closeControl(t) {
    if (!this.allowClose) return null;
    if (this.closeArmed) {
      const wide = this.closeScope === "unpinned" ? ", unpinned" : "";
      const label = this.declaredClose ? `Auto-close armed (layout${wide}) · disarm` : `Auto-close armed${wide ? " (unpinned)" : ""} · disarm`;
      return this.button("close-disarm", label, t, (_e, cx) => {
        // Takes effect before the next command: allowed() is read right before it.
        this.closeArmed = false;
        this.armSig = null;
        localStorage.setItem(CLOSE_KEY, "off");
        cx.notify();
      }, true);
    }
    if (this.arming > Date.now()) {
      const say = "Confirm: every unpinned tab counts down, no labels needed; a shell is closed only with an exact prompt label (drafts can't be seen), otherwise settled";
      return this.button("close-arm-confirm", say, t, (_e, cx) => {
        this.arming = 0;
        this.closeArmed = true;
        this.closeScope = "unpinned";
        // A fresh token: re-arming starts the close clocks over, even if no
        // pass was observed while it was off.
        this.armSig = `unpinned:${Math.random().toString(36).slice(2)}`;
        localStorage.setItem(CLOSE_KEY, this.armSig);
        cx.notify();
      }, true);
    }
    return this.button("close-arm", "Auto-close: off", t, (_e, cx) => { this.arming = Date.now() + ARM_MS; cx.notify(); });
  }

  render(_cx) {
    const t = theme();
    const res = this.result;
    const rows = res?.rows ?? [];
    const cands = rows.filter((r) => r.candidate).sort((a, b) => b.idleMs - a.idleMs);
    // Armed: every counting tab is listed too, so no countdown runs unseen.
    const counting = this.closeArmed ? rows.filter((r) => r.countdown) : [];
    const listed = this.closeArmed
      ? [...new Set([...counting, ...cands])].sort((a, b) => (b.closeIdleMs ?? 0) - (a.closeIdleMs ?? 0) || b.idleMs - a.idleMs)
      : cands;
    const protectedCount = rows.filter((r) => r.protections.length).length;
    let status;
    if (this.checkMode) status = "Check mode: not observing.";
    else if (!res) status = "First scan…";
    else if (res.passive) status = "Another Tab Steward copy is observing; this one only waits.";
    else if (res.error) status = `Scan missed (${res.error}); idle clocks restart.`;
    else status = `${rows.length} tabs watched · ${protectedCount} protected · ${cands.length} idle ≥ ${Math.round(this.threshold / HOUR)}h` +
      (this.closeArmed ? ` · ${counting.length} counting down` : "");
    const closeCtl = this.closeControl(t);

    return v_flex().id("root").size_full().bg(t.surface).p(8).gap(6).text_size(12)
      .child(h_flex().justify_between().items_center()
        .child(div().font_semibold().text_color(t.foreground).child("Tab Steward"))
        .child(this.canary
          ? div().px(6).rounded(4).border(1).border_color(t.border).text_color(t.muted).child("Canary · report-only")
          : this.button("mode", MODE_LABEL[this.mode], t, (_e, cx) => {
            this.mode = MODES[(MODES.indexOf(this.mode) + 1) % MODES.length];
            localStorage.setItem(MODE_KEY, this.mode);
            cx.notify();
          }, this.mode !== "report")))
      .when(!!closeCtl, (el) => el.child(h_flex().text_size(11).child(closeCtl)))
      // Auto-close is not a mode: Report-only does not hold it back.
      .when(this.closeArmed && this.mode === "report", (el) => el.child(div().text_color(t.blocked).text_size(11)
        .child("Auto-close is armed and stays armed in Report-only: it is a separate switch, not a mode.")))
      .when(this.closeArmed, (el) => el.child(div().text_color(t.dim).text_size(11)
        .child(this.closeScope === "unpinned"
          ? "Every unpinned tab counts down. Herdr can't show whether a shell holds a draft, so a shell without an exact prompt label is settled, not closed."
          : "Legacy arm: only terminals labelled herdr.disposable=1 count down. Set autoClose: \"unpinned\" to include every unpinned tab.")))
      .when(this.canary, (el) => el.child(div().text_color(t.dim).text_size(11)
        .child(`Canary: never acts. Proof: ${CANARY_PROOF_FILE}`)))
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
