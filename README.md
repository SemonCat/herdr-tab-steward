# Tab Steward

A small Herdr Desktop mod that watches your tabs and lists the ones nothing
observable has happened in for a while. The default is **one week (168 h) of
continuous observation**, configurable from 1 hour to 30 days. It is
report-only by default.

You can opt in to two kinds of action:

- **Settle** idle tabs, by hand or automatically. Settling hides a tab and keeps it running.
- **Auto-close** idle tabs. With the `unpinned` arm, **every unpinned tab is disposable by default** and counts down; no per-terminal label is needed. When the countdown runs out, a tab is closed only if fresh rechecks prove it safe. Otherwise it is settled instead, or kept, and the panel shows why. Arming is a separate opt-in for the whole app, never part of the mode cycle. The older `autoClose: true` arm keeps its labelled-only behaviour (see below).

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
- `pgrep -P <pid>`, with its output discarded: for terminals labelled `herdr.disposable=1` on every pass, as before; and, only while an `unpinned` arm is active, also for each local pane whose root is a plain shell in its own foreground (at most 96 per pass)

It writes only its own state files under `mods/tab-steward/`. It makes no
network calls.

## Configuration (props)

Set these as the mod's `props` where your layout places it. Every prop is
optional.

| Prop | Default | Meaning |
|---|---|---|
| `idleHours` | `168` | The observed-idle threshold. Clamped to 1–720. Anything that isn't a finite number means 168. |
| `allowClose` | `false` | Must be exactly `true` before auto-close can be armed at all. |
| `autoClose` | `false` | With `allowClose: true`, arms auto-close from the layout, with no clicking. Exactly `"unpinned"`: every unpinned tab counts down, no labels (the current default-disposable behaviour). Exactly `true`: the **legacy** arm, unchanged by upgrades: only terminals labelled `herdr.disposable=1` count down. Anything else, or either prop alone, does nothing. |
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

- **From the layout:** `allowClose: true, autoClose: "unpinned"`. The panel starts armed and shows "Auto-close armed (layout, unpinned) · disarm".
- **By hand:** click "Auto-close: off", then confirm within 20 s. The confirm button spells out what you get: "every unpinned tab counts down, no labels needed; a shell is closed only with an exact prompt label (drafts can't be seen), otherwise settled". A new hand arm is always `unpinned`.
- **Legacy:** `allowClose: true, autoClose: true` (exactly `true`), and hand arms stored by earlier versions, keep the old **labelled-only** behaviour. Only terminals with Core `herdr.disposable=1` count down, the countdown runs only while every close gate holds, a matching declared prompt is required to close, and there is no settle-instead. The panel says "Legacy arm: only terminals labelled herdr.disposable=1 count down". An installed layout is never widened by an upgrade; switch to `"unpinned"` to widen it.

One click disarms either; a layout arm comes back when the panel reloads.
Each pass takes at most one action in total. The order is: a close (the
longest countdown first, then the longest idle, then the tab id), then an
armed settle-instead for an unlabeled shell (same order), then an
auto-settle. A tab that is blocked never stands in front of one that isn't.
A settle-instead is authorized by the arm, not by the mode, so it also
happens in Report-only.

**Settle-instead backs off.** Each copy remembers, in memory only, every
settle-instead it chose. That tab is then skipped for 2, 4, 8 … up to 64
scan intervals after successive attempts, by both settle-instead and
Auto-settle. So a tab whose settle keeps being refused can't take every pass
from the other tabs. The memory is dropped once the tab stops being a
settle-instead (settled, reset or gone) and on reload. Closes don't use this
backoff: they keep their durable one-attempt reservation.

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

## Auto-close: every unpinned tab counts down

The rest of this section describes the `unpinned` arm. Under it, auto-close
is **default-disposable**: every tab's close countdown runs, with no labels
and no setup, unless the tab is **exempt**. While a tab is exempt it has no
countdown at all. When the exemption lifts, a full new countdown starts from
zero:

- **pinned:** a `herdr.pinned` label (even empty) in the App or in Core, or `agents().pinned`
- **the space's last tab, or its last unsettled tab:** a sibling appearing or being unsettled lifts this, and the tab then needs a full threshold. The protection is also part of the idle fingerprint, so the idle clock restarts too.
- **opted out:** a `herdr.disposable` label present, in Core or the App, with any value other than `1` (`0`, `no`, empty…). This keeps auto-close *and* its settle-instead away from the tab. It is not a protection, so settling the tab by hand, and Auto-settle mode, work as before.
- **already attempted:** this tab id has had its one close attempt (see below)

The countdown is the armed part of the idle clock. It starts when you arm,
so arming never spends earlier history. It restarts whenever the tab's idle
clock restarts: focus, being shown, any status, any observable change, an
unreadable screen, a gap over 150 s, or a failed pass. It also restarts when
you disarm, re-arm, change `armId`, or narrow `idleHours`. It also restarts
when `pgrep` gives a different answer for the root (children appear, go, or
can't be checked). Those extra probes gate the close clock only and aren't
fingerprinted, so arming or disarming never restarts an idle clock.

**One-time close-clock migration.** A legacy arm (`autoClose: true` or an
old stored hand arm) saves its clocks under the same bare arm signature as
the previous release, so upgrading keeps them exactly. `unpinned` clocks are
saved as `cd2|unpinned|<arm>`, so switching an install to
`autoClose: "unpinned"` starts every close clock from zero, once. State
written by the interim unreleased builds of this change (`cd2|<arm>`)
matches neither and also restarts once. No migration ever grants time; the
idle clocks are untouched.

Armed, the panel lists every counting tab, candidate or not, with
"countdown 3h 10m, then close", "…then settle (input-unproven)" or "…then
keep (agent)". So no countdown runs unseen, and nothing that won't be closed
is presented as if it would be.

### When the countdown runs out: final exceptions

A tab whose countdown has reached the threshold is still closed only when
**every** one of these holds. Each failure is shown as the row's reason:

1. It is an idle candidate under the normal rules below.
2. **Not exempt and not protected:** not pinned, not opted out, not the space's last tab or last unsettled tab (the count uses the full roster, settled tabs included), not focused or shown.
3. **Local, verifiable topology:** a single terminal pane, no mod panes, no other terminals labelled for the tab, no sub-agent descendants, no unknown parents, and complete `hc get` details for every terminal on the machine. Remote tabs are listed with their countdown and the reason `remote`, and are never closed or settled by auto-close: `hc ls` is local, so a remote inventory can't be verified.
4. **No workload:** the root never reported an agent status (`agent`), has no parent terminal, *is* the foreground process (`foreground-job`), is a known interactive shell whose `argv[0]` agrees with it exactly (`not-a-plain-shell`), and `pgrep -P <root pid>` exits 1 (`child-processes`; a timeout or error is `children-unknown`).
5. **Proof of no draft.** See the next section. Without proof the reason is `input-unproven`. With a declared prompt that doesn't match the screen, it is `prompt-mismatch`.

### Proof of no draft, and the tradeoff

**Herdr can't show whether a shell holds a draft.** herdr-core 0.1.23
tracks a person's draft internally: `hc send` waits for it, for at most 60 s
after their last key. But nothing in `hc get`, `hc read`, `hc events` or the
App exposes a draft, the cursor, the time of the last keypress, or shell
integration marks. A screen whose last line ends in `$`, `#` or `>` proves
nothing, because a draft sits on that same line after the prompt. A screen that
has been stable for a week doesn't prove it either: a draft left a week ago
is just as stable. So the mod never guesses.

What that means for an ordinary, unlabeled local shell:

- Its countdown runs like any other tab's.
- When it runs out, and `input-unproven` is the **only** exception left (no workload, no pin, not last, local), the armed pass **settles** the tab instead of closing it. Settling hides the tab and keeps it running: nothing is lost, and a draft, if there was one, is still there when you open the tab. Before settling it re-proves, from fresh reads, everything it was chosen on, exactly as a close does except for the prompt proof. The checks: a saved pass, a fresh matching Core read, and the root gate (live, unpinned, no parent, a plain shell in its own foreground). Then the screen hash is unchanged and `pgrep` exits 1. The state file is unchanged, and the Core rows, root gate and `pgrep` are checked again after that read. A final screen hash read follows, then a check that it is still armed. Last, with no await before the command, the App roster, pins and focus are unchanged and another tab (and another unsettled tab) still exists. A child or a keystroke that arrives after the snapshot therefore stops it. It reserves no close attempt, and it happens at most once, since a settled tab isn't settled again.
- It is **never closed**. That is the tradeoff: without proof of input state, an unlabeled shell is hidden, not ended.
- A known draft (`prompt-mismatch`) or any workload gets neither a close nor a settle.

**Optional evidence makes a real close possible.** If you want a shell to be
closable, declare its exact idle prompt line as a Core label:

```sh
hc label t7 'herdr.idle.prompt=you@host:~$'
```

It is evidence, not eligibility. The tab counts down with or without it.
With it, the final gate compares the last non-blank screen line (trailing
spaces ignored) with the declared text exactly. Adding or removing the
evidence restarts the countdown, so it never buys time. App-only labels
don't count. A prompt with a clock or other changing text never matches,
which is safe. A multi-line prompt is declared by its last line.

The legacy pair `herdr.disposable=1` + `herdr.disposable.prompt=…` still
counts as evidence. A leftover `herdr.disposable.prompt` whose
`herdr.disposable` was removed does **not**: that terminal is never promoted
to a close. Under `unpinned` it is at most settled; under a legacy arm it is
out of scope, as before. If both labels are present, `herdr.idle.prompt`
wins.

### Fresh proof before acting

At the moment of acting, the mod re-proves everything from fresh reads, not
from the snapshot:

- a fresh local `hc ls`, plus `hc get` for every row, matches the pass exactly: rows, pins, parents, labels, argv and process identity
- the root gate is checked again (live, unpinned, no parent, a plain shell in its own foreground, never reported a status)
- a fresh screen read must match both the hash and the prompt
- a fresh `pgrep` must exit 1
- the state file is unchanged since this pass saved it (CAS)
- then, **after** those slow reads, the Core row set and the root gate are compared again and `pgrep` is run again, so that a Core-only pin, a changed prompt label or a new child arriving during the screen or state read is still caught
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

- Herdr exposes no input telemetry: no draft, no cursor, no last keypress. That is why an unlabeled shell is settled instead of closed (see above). Typing that leaves the screen exactly as it was (typed and then erased) can't be seen. Neither can reading without scrolling, or activity on another client between samples.
- `pgrep -P` sees direct children only. It misses processes that were disowned, double-forked or started through `setsid`.
- The prompt proof is only as good as the prompt you declare. A prompt that includes a clock or changing text never matches, and that is safe. A multi-line prompt has to be declared by its last line.
- Remote tabs are never closed or auto-settled: `hc ls` is local, so a remote inventory can't be verified. They are listed with their countdown for review.
- A tab with several panes, an agent, or a foreground program is never closed, whatever its idle time: Herdr gives no way to prove that ending it loses nothing.

## What counts as idle

The mod takes a sample about every 60 s. Each sample is credited to the
start of its pass. Old Herdr timestamps never count toward the threshold.

The clock restarts when any of these happens:

- the tab is focused, or shown in the active space
- an agent or terminal is `working`, `blocked`, `done`, `error`, or reports any other status
- something observable changes:
  - an agent's `seq`/`since`, or a terminal's `status_ms`/`turn`
  - pane layout, terminals, creation times, pid or foreground process
  - pins, descendants, children (for designated roots) or the prompt match (for designated terminals and terminals with prompt evidence)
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
- cumulative counts: `protectedObservations`, `reviewOnlyObservations` (unknown or unverifiable), `resetObservations` (skipped or restarted), `candidateObservations`, `settleEligibleObservations`, `closeGateObservations`, `countdownObservations` (armed tabs counting down), `settleInsteadObservations` (due tabs whose only exception is `input-unproven`)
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
hash, plus a yes/no prompt match for terminals with a declared prompt, and then dropped.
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
- unlabeled ordinary tabs starting and progressing their countdown, and settled (never closed) when it runs out
- exemptions (App, Core and agent pins), last and last-visible tabs (a full threshold after a sibling appears), opt-outs, the focused tab, remote tabs
- the legacy `autoClose: true` arm staying labelled-only and keeping its clocks; `"unpinned"` widening only when set
- settle-instead backoff, and Auto-settle not handing the turn back
- no child polling or fingerprint change for unarmed and legacy installs
- known drafts, foreground jobs, children, unknown topology and missing evidence: neither close nor settle
- countdown resets on an unreadable screen, a gap, a failed pass, a lease takeover, and clocks saved by the older policy
- fair choice: longest countdown first, a blocked tab never in front, a close before a settle-instead
- every close gate, and every fresh-proof refusal after the save
- ambiguous closes that are never retried
- arming that doesn't spend prior history, disarming, and threshold narrowing
- the canary never acting, its separate state, and its proof counters
- a source check that `tab.close` has exactly one call site
