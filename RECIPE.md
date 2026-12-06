# Tab Steward

A narrow panel on the right of the window lists tabs in which nothing
observable has happened for a configurable time (default one week). Each
row shows the space and tab name, the observed idle time, and whether the
tab may be settled or is review-only. The panel is report-only until you
change modes. In Manual settle or Auto-settle the mod can settle tabs, which
hides them and keeps them running. A separate **auto-close** arm makes every
unpinned tab disposable by default: each counts down, and when its countdown
runs out it is closed only if strict fresh gates hold. Otherwise it is
settled instead (an unlabeled shell whose input state can't be proven), or
kept, with the reason shown.
A **canary** install observes and records proof but can never act.

![Tab Steward](preview.png)

*preview.png is a schematic mockup drawn from synthetic data. It is not a screenshot.*

## What you see

- **Header (top):** "Tab Steward" in semibold `foreground`. On the right is a mode button cycling "Report-only", "Manual settle" and "Auto-settle" (`accent` when not Report-only). In a canary this button is replaced by a plain "Canary · report-only" badge.
- **Close control** (only with `allowClose: true`), 11 px: "Auto-close: off". Clicking it shows, for 20 s, "Confirm: every unpinned tab counts down, no labels needed; a shell is closed only with an exact prompt label (drafts can't be seen), otherwise settled". Confirming shows "Auto-close armed (unpinned) · disarm" in `accent`. With `autoClose: "unpinned"` it starts armed and reads "Auto-close armed (layout, unpinned) · disarm". The legacy `autoClose: true` (and hand arms stored by older versions) read "Auto-close armed (layout) · disarm" / "Auto-close armed · disarm", plus the dim line "Legacy arm: only terminals labelled herdr.disposable=1 count down…".
- **Monitor line** (`monitor: true`), `dim`: "Health proof: mods/tab-steward/.monitor.json".
- **Armed note** (armed only), `dim`: "Every unpinned tab counts down. Herdr can't show whether a shell holds a draft, so a shell without an exact prompt label is settled, not closed."
- **Canary line** (canary only), `dim`: "Canary: never acts. Proof: mods/tab-steward/.canary.json".
- **Status line** in `muted`: `N tabs watched · P protected · K idle ≥ Hh`, plus `· C counting down` when armed.
- **Caveat** in `dim`, 11 px: "Sampled about once a minute. Not proof that nobody typed or read anything. Settle hides a tab; it keeps running."
- **Candidate list,** sorted by idle time with the longest first. When armed, every tab with a running countdown is listed too, sorted by countdown. Each row is a bordered card:
  - line 1: name, plus the idle time in `idle`
  - line 2: "<kind> · may settle" (`done`) or "review only · <reason>" (`muted`). When armed it adds one of: "· countdown 3h 10m, then close", "· countdown …, then settle (input-unproven)", "· countdown …, then keep (<reason>)", "· auto-close next", "· settle next (input-unproven)", "· keep (<reason>)" or "· exempt: pinned".
  - line 3 (Manual or Auto only): Show, Settle

## How it behaves

- **Threshold:** `idleHours` prop, default 168, clamped to 1–720. Anything that isn't a finite number means 168. A smaller threshold than the one in the stored state restarts every clock.
- **Sampling:** every 60 s, credited to the start of the pass. These restart a tab's clock:
  - activity: focus, being shown, or any non-idle status (working, blocked, done, error…)
  - any fingerprint change: topology, process identity, labels and parents, turn and status time, agent seq, and the screen-plus-history hash of every pane terminal; for designated (`herdr.disposable=1`) roots also child presence, and for designated terminals and terminals with prompt evidence the prompt match. These are the same fingerprints as before this change.
  - an unreadable screen, inconsistent details, or a gap over 150 s
  - a failed pass (restarts every clock)
- **Protected:** pinned (App or Core `herdr.pinned`, even empty, or `agents().pinned`), last tab, last unsettled tab, descendants, unknown parents.
- **Review-only:** remote tabs, and tabs on a machine where any terminal lacks complete `hc get` details.
- **Settle:** manual, or automatic at most once per pass. It needs:
  - a saved compare-and-swap pass
  - a fresh Core `ls`+`get` that matches
  - an unchanged state file, still within 30 s
  - the mode still allowing it
  - a synchronous App roster/pins/focus/tab match
- **Auto-close** (only `allowClose: true` plus an arm) is default-disposable:
  - **Scopes:** `autoClose: "unpinned"` and new hand arms (`unpinned:<token>`) are default-disposable, as below. `autoClose: true` and old stored hand arms (`armed`, `armed:<token>`) are the **legacy labelled-only** scope. Only `herdr.disposable=1` roots count down, only while every gate holds (`not-designated` otherwise), with no settle-instead. Their arm is stored bare, as before, so an upgrade keeps their clocks.
  - **Countdown (unpinned):** while armed, every tab counts down with no labels, except **exempt** ones: pinned (App/Core `herdr.pinned`, `agents().pinned`), last or last unsettled tab, opted out (`herdr.disposable` present with any value but `1`, Core or App), or already attempted. Exempt means no clock; when the exemption lifts, a full new countdown starts. It is the armed part of the idle clock (`closeFirst` on the tab's record), so every idle reset restarts it, and arming never spends earlier history. A change in the root's probed children (`closeKids`) restarts it too. The saved arm is `cd2|unpinned|<armSig>`, so a switch from a legacy arm, or interim `cd2|<armSig>` state, restarts once.
  - **Final exceptions,** checked only when the countdown is due, and shown: last or last unsettled tab, focused/shown, remote or incomplete inventory, multiple panes/terminals, descendants, unknown parents, agent/reported status, a foreground job, not a plain shell, `pgrep -P` children or unknown, and input state.
  - **Input state:** Herdr exposes no draft, cursor or last-key fact, and a prompt sigil proves nothing. The only evidence accepted is an optional Core label that equals the last screen line exactly: `herdr.idle.prompt`, or the legacy pair `herdr.disposable=1` + `herdr.disposable.prompt`. A lone `herdr.disposable.prompt` is not evidence, so removing the designation never promotes a terminal to a close. Missing: `input-unproven`. Present but different: `prompt-mismatch`. Neither is needed for the countdown.
  - **Close:** at most one tab per pass, by longest countdown, then longest idle, then id, among tabs with no exception at all. Every gate is re-proved fresh before `run("tab.close", {id})`, which runs without `confirmed`. Order at the end: Core row set + root gate + `pgrep` again, then the attempt is reserved (CAS), then one last screen hash/prompt read, then no await at all — just the synchronous App compare and the command. A narrow window, not an atomic compare-and-close. The result is verified via `spaces()`/`terminals()`, and only a verified close counts as done.
  - **Settle instead:** if no tab can be closed, a due, actionable, unsettled tab whose *only* exception is `input-unproven` is settled. It is authorized by the arm (`allowed("close")`), not the mode. It passes every settle check, and it re-proves the close's fresh root gate, `pgrep`, Core-again, screen hash (first and last), and last/last-unsettled App checks. It skips the prompt proof and reserves no close attempt. The tab keeps running, and it is never closed. Known drafts, workloads and opt-outs get nothing. Per copy, a chosen tab then backs off for 2, 4 … 64 scans (`memory.backoff`), for both settle-instead and Auto-settle, so a refused one can't monopolize the passes.

  Arming is either declarative (`allowClose: true` **and** `autoClose: "unpinned"` or the legacy `true`, optionally `armId`) or the two-click control. Each arm owns its close clocks: a new `armId`, a re-arm, or a switch between the two ways starts them over, even with no pass in between.
- **One attempt per tab**: the reservation lives in `state.closeTried[<tab id>]` and survives reloads, clock resets and arm changes, so an ambiguous close is never retried. It is dropped when the tab is gone. Aborting after the reservation (a late draft) spends the attempt on purpose — it can only suppress a close.
- **Monitor** (`monitor: true`): an active install also writes `.monitor.json`, the canary's proof plus `armed`/`armedPasses` and the action counts (`actionAttempts`, `actionsCompleted`, `actionsRefused`, `closeAttempts`, `closesCompleted`). `armed` is the effective arm, so a manual settle pass still reports it. Same state file, no behaviour change.
- **Accepted is not verified**: a settle "ok" means Herdr accepted the command; a close "ok" means the tab was then observed gone. The panel wording says which.
- **Canary** (`canary: true`):
  - it ignores stored modes, `allowClose` and the arm, and refuses all actions
  - it uses `.canary-state.json`, so it never primes production
  - it writes `.canary.json` with bounded counters
  - `canaryIdleHours` (default 1) sets its threshold

## Built from

- `mods/tab-steward/mod.json`: `{"title":"Tab Steward","place":"right","size":300}`.
- `main.js`: a `View` with `v_flex`/`h_flex`/`div` and `theme()` colors.
  - `init` returns early when `checking()` is true.
  - It reads props `idleHours`, `allowClose`, `autoClose`, `armId`, `monitor`, `canary` and `canaryIdleHours`.
  - It stores `tab-steward.mode` and `tab-steward.autoclose` in `localStorage`; a hand arm saves a fresh `unpinned:<token>` so re-arming is a new arm. Old `armed`/`armed:<token>` values still load, as legacy arms.
  - It keeps a per-copy `memory`: the failure flag and the set of close attempts.
- `policy.js` (pure functions):
  - `idleHoursToMs`/`idleThreshold` bounds
  - `describeTab`, `observe` (with `threshold-narrowed`), `settleBlocker`
  - `closeBlockers` (final close exceptions), `countdownExempt` (pinned / attempted), `byCountdown` (fair order), `promptMatches` (exact last line), `programName`, `SHELLS`
- `adapter.js`:
  - `collect` reads the App, `hc ls`, `hc get` per terminal, `hc read` per pane (hashed at once), and `pgrep -P` for designated roots (fingerprinted, as before) plus, only with `probeShells` (an armed `unpinned` pass), the other local plain-shell pane roots (`probed`, not fingerprinted)
  - `runPass` observes, keeps a per-tab `closeFirst` per scope (unpinned: while not exempt, restarted when `state.armSig` is not `cd2|unpinned|<this arm>` or `closeKids` changes; legacy: only while every gate holds, under the bare arm), saves with CAS, then runs at most one action: a close after fresh Core/screen/pgrep/state/Core-again/pgrep-again/reserve/screen-again/App checks, or else a settle-instead, or an auto-settle
  - `pass` wraps it and writes the proof once, after the pass, so the action outcome is in it
  - `recordProof`/`parseProof` maintain the canary and monitor proof files

## Watch out

- `hc ls --json` is bare in hc 0.1.23. Labels, parents, pid, argv and foreground come only from `hc get`.
- Default-disposable means the *countdown* needs no label. Don't let a label creep back in as an eligibility gate. Only the final close needs input evidence, and its absence must be a visible exception (`input-unproven`), answered with a reversible settle. And don't widen an installed arm on upgrade: `autoClose: true` stays labelled-only; only `"unpinned"` widens. An explicit opt-out (`herdr.disposable` ≠ `1`) beats default-disposable.
- The prompt evidence is a **Core** label. App-only labels don't count. Never infer "no draft" from a prompt sigil or from a long-stable screen: Herdr's draft tracking (used by `hc send`) is internal and not exposed.
- Only allow close to start counting after arming (`closeFirst`). Otherwise enabling close would consume weeks of report-only history at once. The same applies to a *second* arm: without `armSig` in the state, disarming and re-arming between two samples would silently keep the first arm's clock.
- `tab.close` without `confirmed` may leave the tab in place if Herdr asks the person first. That is "unverified": the attempt is already reserved on disk, so no copy retries it.
- A pass must belong to one arm from start to finish. `main.js` captures `armSig` at tick entry and `allowed("close")` compares it again, or a disarm and re-arm mid-pass would let the new arm spend the old one's time.
- After a crash only the last saved sample and the 150 s rule apply. The in-memory failure flag and the close-attempt set are lost.
- `lastPass - firstPass` in the canary proof is wall time. Sleep and quits show up as gaps.

## Done when

- `herdr-app check mods/tab-steward` passes. The check-mode panel says "Check mode: not observing."
- `node --test tests/` passes. It covers:
  - the 168 h boundary
  - unlabeled tabs counting down, and settled (never closed) at the threshold
  - exemptions, final exceptions, known drafts, workloads and missing evidence
  - countdown resets on errors, gaps, failed passes, lease takeover and old-version clocks
  - fair choice between candidates
  - every close gate, and every fresh refusal after the save
  - armed time not spending report-only history, and a new arm not spending the old arm's
  - the declarative `allowClose`+`autoClose` conjunction, `armId`, and the legacy `true` vs `"unpinned"` scopes
  - late Core-only pins, changed prompt labels and new children during the last state read
  - a draft typed after the second `pgrep`
  - unverified closes never retried, across a reload, a clock reset and a re-arm
  - an arm change while a pass is in flight, and the monitor proof's action counts
  - canary passes never acting, using separate files, and writing integer-only proof
- With default props, no command ever runs, and no close control is shown.
