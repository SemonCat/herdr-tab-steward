# Tab Steward

A narrow panel on the right of the window lists tabs that have been idle for
at least 72 hours of continuous, sampled observation. Each row shows the
space and tab name, how long the mod has watched the tab sit idle, and
whether the tab is a plain shell that may be closed or is review-only (with
the reason). The panel is report-only until you turn actions on. Then you
can settle any candidate, or close an idle plain shell after a fresh recheck
and a second click.

![Tab Steward](preview.png)

*preview.png is a schematic mockup drawn from synthetic data. It is not a screenshot.*

## What you see

- **Header (top):** "Tab Steward" in semibold `foreground`. On the right is a mode button: "Report-only" (border `border`) or "Actions on" (border and text `blocked`).
- **Status line** in `muted`: `N tabs watched · P protected · K idle ≥ 72h`. Other messages replace it: "First scan…", "Check mode: not observing.", "Another Tab Steward copy is observing; this one only waits.", or "Scan missed (<code>)…".
- **Caveat** in `dim`, 11 px: "Sampled about once a minute. Not proof that nobody typed or read anything."
- **Optional lines:** "State not saved this scan; clocks may restart." in `blocked`, and the result of the last action in `accent`.
- **Candidate list,** scrollable and sorted by idle time with the longest first. Each row is a bordered card (`border`, radius 4):
  - line 1: the space and tab name (truncated), with the idle time (`73h 05m`) in `idle` on the right
  - line 2, 11 px: "plain shell · may close" in `done`, or "review only · <reason>" in `muted`, plus "· settled" if the tab is settled
  - line 3 (only with actions on): Show, Settle (hidden if the tab is already settled), Close… (only for closable shells). After Close… the row shows Confirm close (in `blocked`) and Cancel. The confirmation expires after 20 s.
- When there are no candidates: "No idle candidates." in `dim`.

## How it behaves

- It scans about every 60 s (`cx.timer.every(60000)`). Agent statuses
  `working`, `blocked` and `done` (and any unknown word) restart a tab's
  clock. Only `idle` or no status lets it age. Focus, being the shown tab of
  the active space, or any change in the tab's fingerprint also restarts it.
  So does a scan gap over 150 s, a clock running backwards, or a malformed or
  unreadable state file.
- Protected tabs are never listed: pinned (core label `herdr.pinned` present,
  even empty, or `agents().pinned`), the last tab of a space (counting every
  tab in `spaces()`, settled ones included), tabs with sub-agent descendants
  or unknown parents.
- Show runs `tab.select {id}`. Settle runs `tab.settle {id}`. Confirm close
  runs `tab.close {id}` without `confirmed`. Each one re-reads everything
  and refuses on any drift, giving a reason code such as `Not done: changed.`
- The mode toggle persists in `localStorage` (`tab-steward.actions`).

## Built from

- `mods/tab-steward/mod.json`: `{"title":"Tab Steward","place":"right","size":300}`.
- `main.js`: a `View` built with `v_flex`/`h_flex`/`div` and `theme()` colors. `init` returns early when `checking()` is true, so it starts no timer and writes nothing. It owns a random per-copy id used as the state lease owner.
- `policy.js` (pure functions, no I/O):
  - `observe(state, snapshot, now)` advances per-tab `{first, last, sig, reset}`
  - `describeTab` builds a salted opaque signature from the topology, processes, statuses, sequences, screen hash, child presence and protections
  - `closeBlockers` lists everything that stops a close
  - `recheck` gates actions
  - `MIN_IDLE_MS = 72h` is a floor; `idleThreshold()` can only raise it
- `adapter.js`:
  - `collect(api)` reads `spaces()`, `panes()`, `agents()`, `terminals()`, `machines()`, `focused()`, and `hc ls --json` for `pid`, `foreground {pid,name}`, `created_ms`, `status_ms`, `turn`, `reported`, `parent` and `labels`
  - for local single-pane shell-shaped tabs only (capped at 24 per scan) it also runs `hc read <addr>`, hashed in memory, and `exec("pgrep", ["-P", pid])`
  - `scan()` loads `<appHome>/mods/tab-steward/.state.json` with `readTextFile` and saves with `writeTextFile(path, text, expected)`, a compare-and-swap on the exact text it read
  - `act()` is the only path that calls `run`
- No art beyond `preview.png`. No dependencies.

## Watch out

- `hc ls --json` omits `labels`, `parent` and `status` when they are absent. Treat a missing key as "none". Status is an object: keep only `.state`, never `.msg`.
- Remote addresses and tab ids carry a `machine/` prefix, but labels on that machine don't. Prefix `herdr.tab` and `parent` values for remote terminals. `hc ls` is local only, so remote tabs never get process data and stay review-only.
- `writeTextFile` throws on a CAS mismatch. Treat that as "not saved", never as a reason to overwrite. A dot-file in the mod folder does not trigger a hot reload.
- Never use `changed_at`, `since` or `status_ms` as the start of an idle period. They are change detectors only.
- Several copies of the mod (several layouts or windows) share one file. A lease of 150 s keeps a single observer, and the others show as passive.
- `promptLooksClean` is a heuristic: the last non-blank line must end in `$ % # > ❯ » λ` and be at most 200 chars. Right prompts and multi-line prompts make a tab review-only. That is intended.

## Done when

- `herdr-app check mods/tab-steward` passes, and in check mode the panel says "Check mode: not observing." and no state file appears.
- `node --test tests/` passes, including 72 h − 1 ms (not listed) against exactly 72 h (listed), and the close recheck refusing on focus, a draft, a child process, a foreground job, a new pane, a pin, the last tab, a missing tab, a not-ready machine and core being down.
- With actions off, the panel shows no buttons besides the mode toggle, and no app command runs.
- The state file holds no names, folders, commands or screen text.
