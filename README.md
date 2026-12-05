# Tab Steward

A small Herdr Desktop mod that watches your tabs and lists the ones nothing
observable has happened in for a while. The default is **one week (168 h) of
continuous observation**, configurable from 1 hour to 30 days. It is
report-only by default.

You can opt in to two kinds of action:

- **Settle** idle tabs, by hand or automatically. Settling hides a tab and keeps it running.
- **Auto-close** a narrow class of local shells that *you* have explicitly marked as disposable. This is a separate, two-step opt-in, never part of the mode cycle.

![Tab Steward](preview.png)

*The picture is a schematic mockup drawn from synthetic data. It is not a screenshot.*

Targets Herdr Desktop 0.1.20 with herdr-core 0.1.23. No dependencies.

## Install

Copy `mods/tab-steward/` to `~/.config/herdr-app/mods/tab-steward/`, then run:

```sh
herdr-app check ~/.config/herdr-app/mods/tab-steward
```

The panel docks on the right (300 px). The mod **runs programs**, all read-only:

- `hc ls --json` and `hc get <address> --json` for every terminal (4 at a time)
- `hc read <address> --lines 40` for every pane terminal (at most 96 per pass)
- `pgrep -P <pid>`, only for terminals you designated as disposable, with its output discarded

It writes only its own state files under `mods/tab-steward/`. It makes no
network calls.

## Configuration (props)

Set these as the mod's `props` where your layout places it. Every prop is
optional.

| Prop | Default | Meaning |
|---|---|---|
| `idleHours` | `168` | The observed-idle threshold. Clamped to 1–720. Anything that isn't a finite number means 168. |
| `allowClose` | `false` | Must be exactly `true` before auto-close can be armed at all. |
| `autoClose` | `false` | Exactly `true` **and** `allowClose: true`: arms auto-close from the layout, with no clicking. Either one alone does nothing. |
| `armId` | *(none)* | Names this arm. Changing it starts the close clocks over, so a new rollout never inherits an older arm's observed time. |
| `monitor` | `false` | Exactly `true`: an active install also keeps a health proof file (see below). |
| `canary` | `false` | Exactly `true`: a forced report-only install (see below). Overrides everything else. |
| `canaryIdleHours` | `1` | The threshold used only in canary mode, so candidates show up quickly during a short rollout. Clamped to 1–720. |

**Why a week by default.** Desktop Safari can close tabs after one day, one
week or one month ([Apple: Safari tabs](https://support.apple.com/guide/safari/tabs-ibrw1045/mac)).
Terminal sessions hold running processes and unsaved shell state, which are
more fragile than web pages, so the middle option is the default.

## Modes

The header button cycles **Report-only** (the default) → **Manual settle** →
**Auto-settle**. The choice is kept in `localStorage`. None of these modes
closes anything.

| Mode | What it does |
|---|---|
| Report-only | Lists candidates. No buttons, no commands. |
| Manual settle | Adds **Show** (`tab.select`) and **Settle** (`tab.settle {id}`) to actionable rows. |
| Auto-settle | Same as Manual, plus at most one settle per pass: the actionable tab that has been idle longest. |

**Auto-close** is separate, and never a step in that cycle. It can be armed
two ways, both needing `allowClose: true`:

- **From the layout:** `allowClose: true, autoClose: true`. Both must be exactly `true`. The panel then starts armed and shows "Auto-close armed (layout) · disarm".
- **By hand:** click "Auto-close: off", then "Confirm: auto-close designated idle shells" within 20 s.

One click disarms either; a layout arm comes back when the panel reloads.
Each pass takes at most one action in total, and a close comes before an
auto-settle.

**Auto-close is a switch, not a mode.** An armed auto-close keeps running
while the mode button still says Report-only — that mode governs settling.
The panel says so in as many words whenever both are true. Disarming is
what stops closing, and it takes effect immediately: a pass already in
flight checks the arm again right before its command, and a pass that
started under a different arm is stopped even if you re-arm before it gets
there.

**Each arm is its own arm.** The close clock belongs to the arm that started
it, recorded in the state file. Re-arming by hand, changing `armId`, or
switching between a layout arm and a hand arm starts every close clock over
— including when the panel was disarmed and re-armed between two samples,
with nothing observed in between. Give each rollout its own `armId` if you
want to be sure no earlier armed time carries over.

## Auto-close: what qualifies

Auto-close only ever closes a tab you marked yourself. Mark the shell's
terminal with two **Core labels**:

```sh
hc label t7 herdr.disposable=1 'herdr.disposable.prompt=you@host:~$'
```

- `herdr.disposable` must be exactly `1`. No other value counts, and App-only labels don't count.
- `herdr.disposable.prompt` is the exact text of your prompt line when nothing is typed. Trailing spaces are ignored. It is your positive proof of "no draft". A line that merely ends in `$`, `#` or `>` proves nothing, so the mod never guesses.

The tab is closed only when **every** one of these gates holds:

1. It is an idle candidate under the normal rules below, *and* auto-close has been **armed** for a full threshold while every gate held. Arming never spends idle time observed earlier. Disarming, or any gate failing, restarts this close clock. Narrowing `idleHours` restarts every clock.
2. It is local, with a single terminal pane, no mod panes, and no other terminals labelled for the tab.
3. It has no sub-agent descendants and no unknown parents.
4. It is neither the space's last tab nor its last unsettled tab. The count uses the full roster, settled tabs included.
5. It is not pinned: no `herdr.pinned` label, even empty, in the App or in Core, and no `agents().pinned`.
6. The root process is live, never reported an agent status, has no parent terminal, and *is* the foreground process.
7. The foreground process name is a known interactive shell, and `argv[0]` agrees with it exactly (`-bash` and `/bin/bash` both count as `bash`).
8. `pgrep -P <root pid>` exits 1, meaning no children. Exit 0, a timeout or any error blocks the close.
9. The last non-blank screen line equals your declared prompt, and the screen-plus-history hash is unchanged.

At the moment of acting, the mod re-proves everything from fresh reads, not
from the snapshot:

- a fresh local `hc ls`, plus `hc get` for every row, matches the pass exactly: rows, pins, parents, labels, argv and process identity
- the root gate is checked again
- a fresh screen read must match both the hash and the prompt
- a fresh `pgrep` must exit 1
- the state file is unchanged since this pass saved it (CAS)
- then, **after** those slow reads, the Core row set and the root gate are compared again and `pgrep` is run again, so that a Core-only pin, a withdrawn designation or a new child arriving during the screen or state read is still caught
- the attempt is reserved in the state file (see below)
- the screen is then read one last time and must still match the hash and the prompt, so a draft typed during any of those rechecks aborts
- the pass is still under 30 s old
- auto-close is still armed, and is still the *same* arm this pass started under
- with no await before the command, the App roster, pins, focus and the tab are unchanged, and another tab (and another unsettled tab) still exists

Herdr offers no compare-and-close, so a window remains, it is just a narrow
one. After that last screen read there is no further await: only the
synchronous App comparison and then the command. Anything that happens
inside that window — a keystroke, a Core-only pin, a new child — is not
seen. The mod does not claim otherwise.

Then it runs `run("tab.close", { id })` on the exact tab id, without
`confirmed`. Afterwards it checks that the tab id is gone from `spaces()`
and the terminal is no longer live. **Only a verified close is reported as
done.** The mod never uses `hc kill`, `space.close`, signals or input.

### One attempt per tab, durably

Before the command can be issued, the attempt is written into the state file
(compare-and-swap) as `closeTried[<tab id>]`. That record outlives everything
the clocks do not:

- an ambiguous outcome — the command returned, but the tab is still there
- a crash between the command and its verification
- a reload, a restart, or a different copy of the mod
- a reset of the idle clocks, and any change of arm

So a tab that was once attempted is never attempted again while it exists,
and the panel shows it as `close-attempted`. Because the reservation is
taken *before* the last screen check, a close that aborts at that final step
also spends the tab's one attempt. That is deliberate: this record can only
ever suppress a close, never permit one.

The entry is dropped when the tab itself is gone, so an id that Herdr later
reuses starts clean. To clear a reservation deliberately, delete the entry
from the state file (or the file, which also restarts every clock).

### What this can't establish

These limits are why closing is opt-in, per terminal.

- Herdr has no trusted input telemetry. Typing that leaves the screen exactly as it was (typed and then erased) can't be seen. Neither can reading without scrolling, or activity on another client between samples.
- `pgrep -P` sees direct children only. It misses processes that were disowned, double-forked or started through `setsid`.
- The prompt proof is only as good as the prompt you declare. A prompt that includes a clock or changing text never matches, and that is safe. A multi-line prompt has to be declared by its last line.
- Remote tabs are never closed: `hc ls` is local, so a remote inventory can't be verified.

## What counts as idle

The mod takes a sample about every 60 s. Each sample is credited to the
start of its pass. Old Herdr timestamps never count toward the threshold.

The clock restarts when any of these happens:

- the tab is focused, or shown in the active space
- an agent or terminal is `working`, `blocked`, `done`, `error`, or reports any other status
- something observable changes:
  - an agent's `seq`/`since`, or a terminal's `status_ms`/`turn`
  - pane layout, terminals, creation times, pid or foreground process
  - pins, descendants, children or the prompt match (for designated shells)
  - the opaque fingerprint of each pane terminal's screen plus its last 40 history lines, agents included
- a screen can't be read, or details are inconsistent
- the gap between saved samples exceeds **150 s**, or the state file is malformed
- a pass fails (data unavailable, clock running backwards, or a pass over 30 s). The next good pass restarts every clock, even within 150 s.

**Protected (never a candidate):** pinned tabs, the last tab or last
unsettled tab of a space, tabs with descendants or unknown parents.
**Review-only (listed, never acted on):** remote tabs, and every tab on a
machine where any terminal lacks complete, consistent `hc get` details.

**Storage errors and crashes.** Continuity lives in the last successfully
saved sample. A pass that can't save leaves the earlier sample in place.
After a crash, a new copy that starts within 150 s of the last *saved*
sample continues the clocks; later than that, every clock restarts. Up to
150 s between samples is accepted as observed time.

> **Sampled is not proven.** A candidate means "nothing observable
> happened", not "nobody touched it".

## Canary: forced report-only rollout

`props: { "canary": true }` makes an install that **cannot act**:

- stored modes, `allowClose` and the close arm are all ignored
- the panel shows no action buttons, and clicks start nothing
- `pass()` refuses every action with `canary`

It samples like a normal install, but into **separate files**, so a
discarded dry run never primes a live close:

- state: `<appHome>/mods/tab-steward/.canary-state.json`
- proof: `<appHome>/mods/tab-steward/.canary.json`

The proof is a small JSON object, saved with compare-and-swap, holding only
bounded non-negative integers and epoch-millisecond times:

- `firstPass` and `lastPass`: the first and last successful report-only pass
- `passes`, `savedPasses`, `unsavedPasses`, `failedPasses`, `slowPasses`, `clockBackwardPasses`
- `gapsOverLimit` (sampling gaps over 150 s) and `maxGapMs`
- `observations`: tab samples in total
- cumulative counts: `protectedObservations`, `reviewOnlyObservations` (unknown or unverifiable), `resetObservations` (skipped or restarted), `candidateObservations`, `settleEligibleObservations`, `closeGateObservations`
- `last`, the same counts from the latest pass
- `maxCandidates` and `thresholdMs`
- `mode` (`report-only-canary`), `armed` (always `false` here), `armedPasses`, and the action counts `actionAttempts`, `actionsCompleted`, `actionsRefused`, `closeAttempts`, `closesCompleted` — all forced to 0 in a canary

It holds no names, labels, paths, ids or screen text.

**Reading it honestly.** `lastPass - firstPass` is wall time, not observed
time. App sleep, quitting, a closed panel or a hidden layout all stop
sampling. They show up as `gapsOverLimit` and `maxGapMs`, not as an error.
A rolling multi-day validation should be monitored from outside the mod.
Passing a canary does **not** enable auto-close; that still needs
`allowClose` and the in-panel arm.

## Monitor: a health proof for an active install

`props: { "monitor": true }` keeps the same proof file for an install that
*can* act, at `<appHome>/mods/tab-steward/.monitor.json`. It observes
production state as usual — unlike a canary, it has no separate state file
and changes no behaviour.

It holds the fields above, plus what actually happened:

- `mode` is `active`, `armed` says whether auto-close was armed on the last pass, and `armedPasses` counts the armed ones
- `actionAttempts` and `actionsCompleted`: commands issued, and commands that came back accepted
- `closeAttempts` and `closesCompleted`: the same for closes only — and `closesCompleted` is the stronger claim, since a close counts only once the tab is **verified** gone. A settle counts as completed when Herdr accepted it, which is not a verification that anything was hidden. A close that could not be verified counts as an attempt and not as a completion, and is never retried.
- `actionsRefused`: actions a guard stopped before any command ran

Like the canary proof, it holds only integers, epoch-millisecond times and
two flags — no ids, names, paths, commands or screen text — and
`lastPass - firstPass` is wall time, not observed time.

## Privacy

State files hold tab ids, terminal addresses, timestamps and salted,
non-cryptographic opaque hashes. They hold no names, folders, commands,
labels, prompts, screen text or status messages. Screen text is reduced to a
hash, plus a yes/no prompt match for designated shells, and then dropped.
Logs hold an action, a tab id and a reason code.

## Tests

```sh
node --test tests/
```

The tests run against a synthetic Herdr (bare `hc ls`, rich `hc get`, fake
`pgrep`) with a fake clock. They cover:

- the 168 h default boundary and the threshold bounds
- stale timestamps, gaps and failed passes
- pins (App and Core), descendants, last and last-visible tabs
- every close gate, and every fresh-proof refusal after the save
- ambiguous closes that are never retried
- arming that doesn't spend prior history, disarming, and threshold narrowing
- the canary never acting, its separate state, and its proof counters
- a source check that `tab.close` has exactly one call site
