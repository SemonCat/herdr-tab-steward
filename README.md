# Tab Steward

A small Herdr Desktop mod that watches your tabs and lists the ones that
have sat untouched for at least **72 hours of continuous observation**. It
is report-only by default. Turn actions on in its panel to **settle** any
candidate (hide it on this screen and keep it running) or to **close** a
narrow class of idle plain shells, one tab at a time, after a fresh recheck
and a second click.

![Tab Steward](preview.png)

*The picture is a schematic mockup drawn from synthetic data. It is not a screenshot.*

Targets Herdr Desktop 0.1.20 with herdr-core 0.1.23. No dependencies.

## Install

Copy `mods/tab-steward/` to `~/.config/herdr-app/mods/tab-steward/`, then run:

```sh
herdr-app check ~/.config/herdr-app/mods/tab-steward
```

The panel docks on the right (300 px). This mod **runs programs**: it calls
`hc ls --json`, `hc read <terminal>` and `pgrep -P <pid>`, all read-only. It
writes only its own state file, `mods/tab-steward/.state.json`. It makes no
network calls.

## What counts as idle

The mod takes a sample about every 60 seconds. A tab's idle clock starts at
the first successful sample this mod makes. Old timestamps reported by Herdr
(`changed_at`, `since`, `status_ms`, `created_ms`) only tell it whether
something *changed*. They never count toward the 72 hours.

The clock restarts when any of these happens:

- the tab is focused, or shown in the active space
- any of its agents or terminals is `working`, `blocked`, `done` or reports an unknown status
- an agent's `seq`/`since` or a terminal's `status_ms`/`turn` changes
- panes, terminals, creation times, the process or foreground process, child-process presence or the screen hash change
- the pin set or descendant set changes
- a sample is missing or unusable for more than **150 s** (about 2.5 scans), the clock goes backwards, or the state file is malformed or unreadable
- the space's machine layout is not `ready`, the pane count disagrees with the roster, or core data is unavailable for a local tab

The 72-hour minimum is fixed. The `idleHours` prop can raise it but never
lower it.

> **Sampled is not proven.** One sample a minute cannot prove that nobody
> typed, scrolled or read anything between samples. The panel says so.

## Protections (never offered for action)

- **Pinned.** The core label `herdr.pinned` protects a tab when it is present, even with an empty value. `agents().pinned` is a second, independent source.
- **Last tab.** A space with one tab is always protected. The count is the full roster from `spaces()`, including settled tabs. The mod never closes a space.
- **Descendants.** A tab whose terminals have sub-agents (`parent` chains, or extra terminals labelled for the tab), or whose parent can't be found, is skipped.
- **Incomplete data.** See the reset list above.

## Actions (opt-in, one tab at a time)

Both actions run only after a fresh re-read of spaces, panes, agents,
terminals, machines, focus, core process data, child processes and the
screen. That data must match the stored observation, still be 72 h or more,
still have no protections, and the latest sample must be within 150 s. The
mod targets the exact tab id.

- **Settle** runs `tab.settle {id}`. It does not close anything, and the process keeps running.
- **Close…** and then **Confirm close** (within 20 s) runs `tab.close {id}` *without* `confirmed`. It is offered only when **all** of these hold:
  - the tab is on the local machine, with a single terminal pane and no mod panes
  - the terminal never reported an agent status
  - the root process *is* the foreground process, and its name is a known interactive shell
  - `pgrep -P` finds no child processes
  - the screen hash has been unchanged for the whole window, and the last line ends in a prompt sigil with nothing typed after it

  Agents, remote tabs and anything uncertain stay review-only, and the panel says why.

The mod never sends input, `/exit`, `kill` or `terminal.kill`.

## What Herdr can and can't establish

Herdr and core **can** report the tab roster, pane and terminal ids, labels,
parentage, agent status and sequence numbers, the root process and the
foreground process group, and the screen text.

They **can't** tell the mod:

- whether the shell's line editor holds an unsubmitted draft that isn't drawn the usual way (right prompts, multi-line prompts, vi mode)
- whether you read the tab on another client
- whether a disowned or double-forked process still depends on the shell (`pgrep -P` sees only direct children)
- whether remote processes have children

The close rules are deliberately narrow because of these gaps. Settle is the
safe choice for everything else.

## Privacy

The state file holds tab ids, terminal addresses, timestamps and salted,
non-cryptographic opaque hashes. It holds no names, folders, commands,
screen text or status messages. Screen text is read into memory, hashed and
dropped. Log lines contain only an action, a tab id and a reason code.

## Tests

```sh
node --test tests/
```

The tests use a fake clock and a synthetic Herdr, with no real host data.
They cover 72 h − 1 ms against exactly 72 h, a full 4320-scan run at a 60 s
cadence, stale timestamps, gaps and missed snapshots, clock skew, malformed
state, working/blocked/done, focus, pins (label and App), descendants,
unknown parents, the last tab, settled tabs in the roster, remote tabs, the
action recheck refusing on each kind of drift, the CAS conflict and lease,
proof that scanning never calls `run`, and a smoke test of `main.js` with
stubbed `gpui-kit`/`herdr` modules.
