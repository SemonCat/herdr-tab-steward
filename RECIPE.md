# Tab Steward

A narrow panel on the right of the window lists tabs that have been idle for
at least 72 hours of continuous, sampled observation. Each row shows the
space and tab name, how long the mod has watched the tab sit idle, and
whether it may be settled or is review-only (with the reason). The panel is
report-only until you change modes. In Manual settle you can settle a
candidate by hand. In Auto-settle the mod settles at most one tab per pass.
Settling hides a tab and keeps it running. Nothing is ever closed.

![Tab Steward](preview.png)

*preview.png is a schematic mockup drawn from synthetic data. It is not a screenshot.*

## What you see

- **Header (top):** "Tab Steward" in semibold `foreground`. On the right is a mode button that cycles through "Report-only", "Manual settle" and "Auto-settle". The last two use `accent` for the border and text.
- **Status line** in `muted`: `N tabs watched · P protected · K idle ≥ 72h`. Other messages replace it: "First scan…", "Check mode: not observing.", "Another Tab Steward copy is observing; this one only waits.", or "Scan missed (<code>)…".
- **Caveat** in `dim`, 11 px: "Sampled about once a minute. Not proof that nobody typed or read anything. Settle hides a tab; it keeps running."
- **Optional lines:** "State not saved this scan; clocks may restart." in `blocked`, and the last settle result in `accent` ("Settled one tab (still running)." or "Not settled: <code>.").
- **Candidate list,** scrollable and sorted by idle time with the longest first. Each row is a bordered card (`border`, radius 4):
  - line 1: the space and tab name, with the idle time (`73h 05m`) in `idle` on the right
  - line 2: "<kind> · may settle" in `done`, or "review only · <reason>" in `muted`, plus "· settled" if the tab is settled
  - line 3 (not in Report-only): Show, plus Settle on actionable, unsettled rows

## How it behaves

- It scans about every 60 s (`cx.timer.every(60000)`), and each sample is credited to the start of its pass. Agent statuses `working`, `blocked` and `done` (and any unknown word) restart the clock. Focus and being the shown tab restart it too.
- So does any fingerprint change: topology, pid or foreground, labels and parents, status time or turn, agent seq, or the hash of each pane terminal's screen plus its last 40 lines.
- A screen that can't be read, inconsistent details, a gap over 150 s between saved samples, or a malformed state file all restart it as well.
- A failed pass (data unavailable, a pass over 30 s, or the clock running backwards) restarts every clock at the next good pass, even within 150 s. The lease owner clears continuity on disk with CAS, and the copy also remembers the failure in memory.
- Protected tabs never become candidates:
  - pinned (`herdr.pinned` present, even empty, from `hc get` or the App, or `agents().pinned`)
  - the last tab, or the last unsettled tab, of a space
  - sub-agent descendants, or unknown parents
- Some tabs are review-only: remote tabs, and tabs whose machine has any terminal without complete `hc get` details.
- A settle happens only when all of these hold:
  - the pass saved its observation with compare-and-swap
  - the target is still actionable, and the mode still allows it
  - a fresh local `hc ls` plus `hc get` matches the pass's own Core read: same rows, each row's detail status, pin, parent, tab label and state, plus the target's own processes and statuses
  - the state file is unchanged since the save
  - the pass is still within 30 s
  - a synchronous re-read of the App roster, pins, focus and the target tab's panes, agents and terminals matches the pass's own read
- If any check fails, it refuses with a reason code.

## Built from

- `mods/tab-steward/mod.json`: `{"title":"Tab Steward","place":"right","size":300}`.
- `main.js`:
  - a `View` built with `v_flex`/`h_flex`/`div` and `theme()` colors
  - `init` returns early when `checking()` is true, so it starts no timer and writes nothing
  - each copy has a random owner id for the state lease
  - the mode is kept in `localStorage` (`tab-steward.mode`)
- `policy.js` (pure functions, no I/O):
  - `describeTab` sorts each tab's findings into protections, incomplete, activity and review-only, and builds a salted opaque signature
  - `observe` advances per-tab `{first, last, sig, reset}`
  - `settleBlocker` says why a row can't be settled
  - `MIN_IDLE_MS = 72h` is a floor
- `adapter.js`:
  - `collect` reads the App, `hc ls --json` (bare: address, agent, cwd, name, state, turn) and `hc get <address> --json` for every terminal (rich: pid, foreground, labels, parent, created_ms, reported, status, status_ms, turn), four at a time
  - it hashes `hc read <address> --lines 40` immediately
  - `pass` loads the state, observes, saves with CAS, and may settle one tab after `appCheck`
- No art beyond `preview.png`. No dependencies.

## Watch out

- In hc 0.1.23, `hc ls --json` has **no** pid, foreground, labels, parent or created time. Only `hc get` has them. Never infer pins or descendants from `ls`.
- Map terminals to tabs only by an exact pane `terminal` or an exact `herdr.tab` label. Remote ids carry a `machine/` prefix; their labels don't.
- `writeTextFile(path, text, expected)` throws on a CAS mismatch. Treat it as "not saved" and never act in that pass.
- Read the clock at the start and end of the pass. Credit the start. A slow, backward or fatal pass must break continuity, not simply be skipped: otherwise a good pass 60 s later would bridge it.
- The App view can stay identical while Core changes (a pin label, a new sub-agent). Re-read Core (`ls` + `get`) before the final App check.
- After a crash, only the last saved sample and the 150 s rule apply. The in-memory failure flag is gone.
- A stock prompt can look identical with a typed draft. That is why there is no close and no "empty prompt" test.
- Several copies of the mod share one file. A lease of 150 s keeps a single observer.

## Done when

- `herdr-app check mods/tab-steward` passes. In check mode the panel says "Check mode: not observing." and no state file appears.
- `node --test tests/` passes, including:
  - 72 h − 1 ms (not listed) against exactly 72 h (listed)
  - bare `ls` with rich `get`
  - a missing `get` making local tabs review-only
  - refusal on drift during awaited queries, on a lost CAS and on a stale clock
  - auto-settle settling at most one tab per pass
- In Report-only, no app command ever runs.
- The state file holds no names, folders, programs or screen text.
