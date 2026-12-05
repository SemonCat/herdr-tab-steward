# Tab Steward

A small Herdr Desktop mod that watches your tabs and lists the ones that
have sat untouched for at least **72 hours of continuous observation**. It
is report-only by default. From its panel you can opt in to **settling**
idle tabs, either one at a time or automatically, at most one per pass.
Settling hides a tab on this screen and keeps its programs running. Tab
Steward never closes tabs, never ends sessions and never sends input.

![Tab Steward](preview.png)

*The picture is a schematic mockup drawn from synthetic data. It is not a screenshot.*

Targets Herdr Desktop 0.1.20 with herdr-core 0.1.23. No dependencies.

## Install

Copy `mods/tab-steward/` to `~/.config/herdr-app/mods/tab-steward/`, then run:

```sh
herdr-app check ~/.config/herdr-app/mods/tab-steward
```

The panel docks on the right (300 px). This mod **runs `hc`**, read-only:

- `hc ls --json` and `hc get <address> --json` for every terminal (4 at a time)
- `hc read <address> --lines 40` for every pane terminal (at most 96 per pass)

It writes only its own state file, `mods/tab-steward/.state.json`. It makes
no network calls.

## Modes

The button in the header cycles through three modes, and the choice is kept
in `localStorage`:

| Mode | What it does |
|---|---|
| **Report-only** (default) | Lists candidates. No buttons, no commands. |
| **Manual settle** | Adds **Show** (`tab.select`) and **Settle** (`tab.settle {id}`) to each row. Settle appears only on actionable rows. |
| **Auto-settle** | Same as Manual. In addition, each pass may settle **at most one** tab: the actionable one that has been idle longest. |

Every settle, manual or automatic, runs only at the end of a fresh pass, and
only when all of these hold:

- the pass's own observation was saved with compare-and-swap (a lost CAS means no action)
- the tab is still an actionable candidate in that pass
- the mode still allows it (switching to Report-only mid-pass stops the action)
- a fresh local `hc ls` plus `hc get` for every row matches what the pass read:
  - the exact same set of rows
  - each row's detail status, pin label, parent, `herdr.tab` label and state
  - the target's own terminals' pid, foreground, creation time, status and turn

  A Core-only pin, a new descendant, a late tab label, or any missing or inconsistent record refuses the action.
- the state file still holds exactly what this pass saved, so no concurrent invalidation happened
- the pass, including these checks, is still within 30 s of its start
- last, with no await in between, the App's full tab roster, every pin, focus and the chosen tab's panes, agents and terminals still match what the pass read

The command targets the exact tab id.

## What counts as idle

The mod takes a sample about every 60 s. Each sample is credited to the
moment the pass *started*. A tab's clock starts at the first successful
sample. Old Herdr timestamps (`changed_at`, `since`, `status_ms`,
`created_ms`) only tell it whether something changed. They never count
toward the 72 hours.

The clock restarts when any of these happens:

- the tab is focused, or shown in the active space
- an agent or terminal is `working`, `blocked`, `done` or reports an unknown status
- something the platform can observe changes:
  - an agent's `seq`/`since`, or a terminal's `status_ms`/`turn`
  - pane layout, terminals, creation times, pid or foreground process
  - the pin set or descendant set
  - the opaque fingerprint of the screen plus its last 40 lines of history, for every pane terminal, agents included
- a screen can't be read, or the details for a terminal contradict each other (a different address, or App and core disagreeing about its tab)
- the gap between saved samples exceeds **150 s** (about 2.5 scans), or the state file is malformed or unreadable
- a pass **fails**: Herdr data is unavailable, the clock runs backwards, or the pass takes over 30 s. The next good pass restarts every clock, even if it comes within 150 s. The copy that owns the lease clears continuity on disk (CAS on the text it read). It also remembers the failure in memory, in case that write fails.
- the machine layout is not `ready`, or the pane count disagrees with the roster

**Storage errors and crashes.** Continuity lives in the last state the mod
saved successfully. A pass that observes fine but can't save leaves the
earlier saved sample in place. The next pass is still measured against it,
so a 150 s gap rule applies across the unsaved pass. If the app crashes or
restarts, the in-memory failure flag is lost. A new copy that starts within
150 s of the last *saved* sample continues that tab's clock. So does one
that starts after a failed pass whose clearing write also failed. Later than
150 s, every clock restarts. Up to 150 s between samples is accepted as
observed time, by design.

The 72-hour minimum is fixed. The `idleHours` prop can raise it but never
lower it.

> **Sampled is not proven.** Herdr has no trusted input telemetry. A draft
> typed into a prompt with no visible change, or reading without scrolling,
> is invisible to it. Treat a candidate as "nothing observable happened",
> not "nobody touched it". This is why the mod only settles, and settling
> keeps everything running.

## Protections (never a candidate)

- **Pinned.** The core label `herdr.pinned` protects a tab when it is present, even with an empty value. The mod reads it from `hc get` and from the App. `agents().pinned` is a second, independent source.
- **Last tab, last visible tab.** A space with one tab is protected, and so is the only unsettled tab when every other tab is settled. The count is the full roster from `spaces()`, settled tabs included.
- **Descendants.** A tab is skipped when any of its terminals has sub-agents (from `parent` in `hc get`, or extra terminals labelled for the tab), or when a parent can't be found.

## Review-only (listed, never acted on)

- **Remote tabs.** `hc ls` is local, so the mod can't verify a remote machine's inventory.
- **Missing details.** `hc get` failed, or its details lack `pid`, `labels`, `parent`, `created_ms`, `state` or a live `foreground`. Then the mod can't know pins or descendants. If even one local terminal is like this, *every* local tab is review-only.

## What Herdr can and can't establish

Herdr and core **can** report:

- the roster, panes, terminal ids and labels
- parentage, agent status and sequence numbers
- the root process and the foreground process group
- the screen and its history

They **can't** tell the mod:

- about unsent drafts or reading
- whether you read the tab on another client
- whether a remote machine's inventory is complete

## Privacy

The state file holds tab ids, terminal addresses, timestamps and salted,
non-cryptographic opaque hashes. It holds no names, folders, commands,
screen text or status messages. Screen text is hashed as soon as it arrives
and then dropped. Log lines contain only a tab id and a reason code.

## Tests

```sh
node --test tests/
```

The tests run against a synthetic Herdr that matches the real split between
a bare `hc ls` and a rich `hc get`. They use a fake clock and cover:

- 72 h − 1 ms against exactly 72 h, and a full 4320-scan run at a 60 s cadence
- stale timestamps, gaps, missed and slow passes, and a clock going backwards
- missing, partial and inconsistent `hc get` details
- pins and descendants visible only via `hc get`
- input/output fingerprint changes, last and last-visible tab, and remote tabs
- manual and automatic settle (at most one per pass)
- refusal on drift during awaited queries, on a lost CAS and on a stale observation
- refusal when a Core-only pin, descendant, late label or process change happens while the App view stays the same, with an unrelated-churn positive control
- a failed intervening pass restarting clocks, and a mode switch during an in-flight pass
- a source check that no destructive command exists
- a smoke test of `main.js` with stubbed `gpui-kit`/`herdr` modules
