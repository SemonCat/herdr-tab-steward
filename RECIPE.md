# Tab Steward

A narrow panel on the right of the window closes tabs in which nothing
observable has happened for a configurable time (default one week). It is
always on once mounted: there is no mode, arm or opt-in. Every unpinned tab
is disposable by default and counts down; when its countdown runs out it is
closed only if strict fresh gates hold. Otherwise it is settled instead (an
unlabeled shell whose input state can't be proven; the tab keeps running),
or kept, with the reason shown.

![Tab Steward](preview.png)

*preview.png is a schematic mockup drawn from synthetic data. It is not a screenshot.*

## What you see

- **Header (top):** "Tab Steward" in semibold `foreground`; on the right, "closes after Nh idle" in `muted`. No buttons.
- **Note,** `dim`: "Every unpinned tab counts down. Pin a tab, or label its terminal herdr.disposable=0, to keep it. Herdr can't show whether a shell holds a draft, so a shell without an exact prompt label is settled, not closed."
- **Monitor line** (`monitor: true`), `dim`: "Health proof: mods/tab-steward/.monitor.json".
- **Status line** in `muted`: `N tabs watched · P protected · K idle ≥ Hh · C counting down`.
- **Caveat** in `dim`, 11 px: "Sampled about once a minute. Not proof that nobody typed or read anything. Settle hides a tab; it keeps running."
- **Outcome** in `accent`, after an action: "Closed one idle shell tab (verified).", "Settled one tab instead of closing it (input-unproven); it keeps running." or the refusal reason.
- **List:** every tab with a running countdown plus every idle candidate, sorted by countdown, then idle time. Each row is a bordered card:
  - line 1: name, plus the idle time in `idle`
  - line 2: "<kind> · idle" (`done`), "protected · <reason>", "review only · <reason>" or "<kind> · under Nh idle" (`muted`), plus one of: "· countdown 3h 10m, then close", "· countdown …, then settle (input-unproven)", "· countdown …, then keep (<reason>)", "· close next", "· settle next (input-unproven)", "· keep (<reason>)" or "· exempt: pinned"
  - line 3: **Show** (`tab.select`, navigation only)

## How it behaves

- **Threshold:** `idleHours` prop, default 168, clamped to 1–720. Anything that isn't a finite number means 168. A smaller threshold than the one in the stored state restarts every clock.
- **Ignored props and keys:** `allowClose`, `autoClose`, `armId`, `canary`, `canaryIdleHours`, `localStorage` `tab-steward.mode` / `tab-steward.autoclose`. None of them changes a pass.
- **Sampling:** every 60 s, credited to the start of the pass. These restart a tab's clock:
  - activity: focus, being shown, or any non-idle status (working, blocked, done, error…)
  - any fingerprint change: topology, process identity, labels and parents, turn and status time, agent seq, and the screen-plus-history hash of every pane terminal; for `herdr.disposable=1` roots also child presence, and for terminals with prompt evidence the prompt match. These are the same fingerprints as earlier versions.
  - an unreadable screen, inconsistent details, or a gap over 150 s
  - a failed pass (restarts every clock)
- **Protected:** pinned (App or Core `herdr.pinned`, even empty, or `agents().pinned`), last tab, last unsettled tab, descendants, unknown parents.
- **Review-only:** remote tabs, and tabs on a machine where any terminal lacks complete `hc get` details.
- **Countdown:** every tab counts down with no labels, except **exempt** ones: pinned, last or last unsettled tab, opted out (`herdr.disposable` present with any value but `1`, Core or App), or already attempted. Exempt means no clock; when the exemption lifts, a full new countdown starts. It lives on the tab's idle record (`closeFirst`), so every idle reset restarts it. A change in the root's probed children (`closeKids`) restarts it too.
- **Upgrade:** the countdown is saved under `state.armSig = "cd2|unpinned"`. Saved `cd2|unpinned|<arm>` (an earlier build's armed unpinned install, e.g. `cd2|unpinned|props:unpinned-20261206T052040Z`) carries over with its accrued time. Anything else (`null`, a bare legacy signature, `cd2|<arm>`) restarts every countdown at the first pass, so nothing observed earlier can close a tab.
- **Final exceptions,** checked only when the countdown is due, and shown: last or last unsettled tab, focused/shown, remote or incomplete inventory, multiple panes/terminals, descendants, unknown parents, agent/reported status, a foreground job, not a plain shell, `pgrep -P` children or unknown, and input state.
- **Input state:** Herdr exposes no draft, cursor or last-key fact, and a prompt sigil proves nothing. The only evidence accepted is an optional Core label that equals the last screen line exactly: `herdr.idle.prompt`, or the legacy pair `herdr.disposable=1` + `herdr.disposable.prompt`. A lone `herdr.disposable.prompt` is not evidence. Missing: `input-unproven`. Present but different: `prompt-mismatch`. Neither label is needed for the countdown, and neither enrolls a tab.
- **Close:** at most one action per pass, by longest countdown, then longest idle, then id, among tabs with no exception at all. Every gate is re-proved fresh before `run("tab.close", {id})`, which runs without `confirmed`. Order at the end: Core row set + root gate + `pgrep` again, then the attempt is reserved (CAS), then one last screen hash/prompt read, then no await at all — just the synchronous App compare and the command. A narrow window, not an atomic compare-and-close. The result is verified via `spaces()`/`terminals()`, and only a verified close counts as done.
- **Settle instead:** if no tab can be closed, a due, actionable, unsettled tab whose *only* exception is `input-unproven` is settled. It re-proves the close's fresh root gate, `pgrep`, Core-again, screen hash (first and last), and last/last-unsettled App checks; it skips the prompt proof and reserves no close attempt. The tab keeps running and is never closed. Known drafts, workloads and opt-outs get nothing. Per copy, a chosen tab then backs off for 2, 4 … 64 scans (`memory.backoff`), so a refused one can't monopolize the passes.
- **One attempt per tab**: the reservation lives in `state.closeTried[<tab id>]` and survives reloads, clock resets and upgrades, so an ambiguous close is never retried. It is dropped when the tab is gone. Aborting after the reservation (a late draft) spends the attempt on purpose — it can only suppress a close.
- **Monitor** (`monitor: true`): also writes `.monitor.json` with bounded counters and the action counts (`actionAttempts`, `actionsCompleted`, `actionsRefused`, `closeAttempts`, `closesCompleted`). `mode` is always `active` and `armed` always `true`, kept for the earlier format. No behaviour change.
- **Accepted is not verified**: a settle "ok" means Herdr accepted the command; a close "ok" means the tab was then observed gone. The panel wording says which.

## Built from

- `mods/tab-steward/mod.json`: `{"title":"Tab Steward","place":"right","size":300}`.
- `main.js`: a `View` with `v_flex`/`h_flex`/`div` and `theme()` colors.
  - `init` returns early when `checking()` is true: no timer, no scan, no file, no command.
  - It reads props `idleHours` and `monitor` only (layout `props()` over the init argument).
  - It keeps a per-copy `memory`: the failure flag, the set of close attempts and the settle-instead backoff.
- `policy.js` (pure functions):
  - `idleHoursToMs`/`idleThreshold` bounds
  - `describeTab`, `observe` (with `threshold-narrowed`)
  - `closeBlockers` (final close exceptions), `countdownExempt` (pinned / last / opted out / attempted), `countdownContinues` (upgrade), `byCountdown` (fair order), `promptMatches` (exact last line), `programName`, `SHELLS`
- `adapter.js`:
  - `collect` reads the App, `hc ls`, `hc get` per terminal, `hc read` per pane (hashed at once), and `pgrep -P` for `herdr.disposable=1` roots (fingerprinted, as before) and every other local plain-shell pane root (`probed`, not fingerprinted)
  - `runPass` observes, keeps a per-tab `closeFirst` while not exempt, saves with CAS, then runs at most one action: a close after fresh Core/screen/pgrep/state/Core-again/pgrep-again/reserve/screen-again/App checks, or else a settle-instead with the same checks minus prompt proof and reservation
  - `pass` wraps it and writes the proof once, after the pass, so the action outcome is in it
  - `recordProof`/`parseProof` maintain the monitor proof file

## Watch out

- `hc ls --json` is bare in hc 0.1.23. Labels, parents, pid, argv and foreground come only from `hc get`.
- Default-disposable means the *countdown* needs no label and no switch. Don't let a label or prop creep back in as an eligibility gate. Only the final close needs input evidence, and its absence must be a visible exception (`input-unproven`), answered with a reversible settle. An explicit opt-out (`herdr.disposable` ≠ `1`) beats default-disposable.
- The prompt evidence is a **Core** label. App-only labels don't count. Never infer "no draft" from a prompt sigil or from a long-stable screen: Herdr's draft tracking (used by `hc send`) is internal and not exposed.
- Never let saved state grant an instant close: only `cd2|unpinned…` clocks, which were counted exactly as now, carry over an upgrade.
- `tab.close` without `confirmed` may leave the tab in place if Herdr asks the person first. That is "unverified": the attempt is already reserved on disk, so no copy retries it.
- After a crash only the last saved sample and the 150 s rule apply. The in-memory failure flag, close-attempt set and backoff are lost.
- The observer lease (`LEASE_MS`) is 90 s, one scan short of `MAX_GAP_MS`. A lease as long as the gap limit made a reloaded copy (new owner) wait it out and then lose every clock to `observation-gap`. Never raise it above `MAX_GAP_MS - SCAN_MS`.
- `lastPass - firstPass` in the monitor proof is wall time. Sleep and quits show up as gaps.

## Done when

- `herdr-app check mods/tab-steward` passes. The check-mode panel says "Check mode: not observing.", and nothing is read, written or run.
- `node --test tests/` passes. It covers:
  - the 168 h boundary
  - unlabeled tabs counting down, and settled (never closed) at the threshold
  - exemptions, final exceptions, known drafts, workloads and missing evidence
  - countdown resets on errors, gaps, failed passes and late lease takeover; a reload 1–59 s after the last pass keeps the countdown
  - upgrades: wide countdowns keep their time; unarmed, legacy and interim state start a full new countdown
  - fair choice between candidates, and settle-instead backoff
  - every close gate, and every fresh refusal after the save
  - late Core-only pins, changed prompt labels and new children during the last state read
  - a draft typed after the second `pgrep`
  - unverified closes never retried, across a reload and a clock reset
  - the monitor proof's action counts
  - the mounted panel acting with no props, old disabled props, an old canary or the old legacy arm; every old prop and stored key giving the same pass
