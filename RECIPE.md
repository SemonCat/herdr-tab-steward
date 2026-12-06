# Tab Steward panel

A narrow panel on the right of the window. It shows the status of the
headless Tab Steward observer on this machine and on each ready machine. It
holds no clocks and writes no files. See README.md for the service.

## What you see

- **Header:** "Tab Steward", semibold `foreground`.
- **Note** in `dim`, 11 px: "A headless observer on each host keeps the idle clocks. Live terminals are never closed: herdr-core can't show input state or close conditionally. Idle plain shells may be settled (hidden, still running)."
- **One line per host** in 11 px: "<host>: N live · K idle ≥ Hh · R finished removed" in `muted`. When the host's status can't be acted on, the line reads "<host>: no observer (…)" or "<host>: stale · read-only" in `blocked`.
- **Outcome** in `accent`, after a settle: "Settled the tab holding t7; it keeps running." or "Settle of t7 was refused."
- **List:** one bordered card per candidate, longest idle first.
  - Line 1: the terminal address, plus the idle time in `idle`.
  - Line 2: "settle next (input unknown)" in `done`, or "kept · <first blocker>" in `muted`, plus a **Show** button when the App has the terminal in a tab.
- When there are no candidates: "No idle candidates." in `dim`.

## How it behaves

- Every 60 s it reads each host's `status.json` with
  `hc exec [--on m] -- sh -c 'cat …/status.json && date +%s'`.
- A status counts as current when `ok` is true and its age, measured by the
  host's clock, is at most 2 × `interval_ms` + 60 s.
- It settles at most one tab per pass with `run("tab.settle", {id})`, under
  the gates listed in README.md, "Panel". After each attempt that tab backs off
  for 2, 4, … up to 64 passes.
- It never runs `tab.close` or kills anything. **Show** runs `tab.select`.
- `herdr-app check` (`checking()` true): no reads, no commands.

## Built from

- `mod.json`: `{"title":"Tab Steward","place":"right","size":300}`.
- `main.js`: a `View` built with `v_flex`/`h_flex`/`div` and `theme()` colors.
- `panel.js` (no UI imports, tested in `tests/panel.test.js`):
  - `readStatus` and `staleness`: read a host's status and decide whether it is current.
  - `appBlockers` and `appView`: the App-side gates, and the snapshot compared before acting.
  - `coreMatches`: a fresh `hc get` against the attested identity and activity.
  - `scan`: one pass.
