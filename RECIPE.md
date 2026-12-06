# Tab Steward panel

A narrow panel on the right of the window. It shows the status of the
headless Tab Steward observer on this machine and on each ready machine. It
holds no clocks and writes no files. See README.md for the service.

## What you see

- **Header:** "Tab Steward", semibold `foreground`.
- **Note** in `dim`, 11 px: "A headless observer on each host keeps the idle clocks. Nothing is closed or removed: herdr-core can't show input state, close conditionally or remove safely. Idle plain shells may be settled (hidden, still running) after a fresh host check."
- **One line per host** in 11 px: "<host>: N live · K idle ≥ Hh · A finished archived (P partial) · C clocks accruing, nearest due in Xh Ym" in `muted`. The accruing part appears only when C > 0. When the host's status can't be acted on, the line reads "<host>: no observer (…)" or "<host>: stale · read-only" in `blocked`.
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
  the gates listed in README.md, "Panel". Before acting it runs
  `hc exec [--on m] -- sh -c 'exec "${TAB_STEWARD_BIN:-$HOME/.local/bin/tab-steward}" check "$@"' sh --terminal T --created MS --token X`
  on the candidate's host. It then reads the App last and synchronously. After each attempt that tab backs off
  for 2, 4, … up to 64 passes.
- It never runs `tab.close` or kills anything. **Show** runs `tab.select`.
- `herdr-app check` (`checking()` true): no reads, no commands.

## Built from

- `mod.json`: `{"title":"Tab Steward","place":"right","size":300}`.
- `main.js`: a `View` built with `v_flex`/`h_flex`/`div` and `theme()` colors.
- `panel.js` (no UI imports, tested in `tests/panel.test.js`):
  - `readStatus` and `staleness`: read a host's status and decide whether it is current.
  - `appBlockers` and `appView`: the App-side gates (unknown focus refuses), and the snapshot compared before acting.
  - `hostCheck`: the same-host `tab-steward check`.
  - `readAppNow`: the final synchronous App read.
  - `coreMatches`: a fresh `hc get` against the attested identity and activity.
  - `scan`: one pass.
