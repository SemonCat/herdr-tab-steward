# Tab Steward

A headless lifecycle observer for herdr-core, one per host (Linux or macOS),
plus a small Herdr Desktop status panel. Earlier versions were an App mod that
closed tabs on its own. That code is gone; it remains in the Git history.

Targets herdr-core 0.1.23 (protocol generation 1). Node 22 or later, no
dependencies.

## What it does today

The observer runs `hc connect` and speaks Core's JSON-RPC directly. It uses only
`hello`, `terminal.list`, `terminal.get`, `terminal.read`, `doc.get` and
`terminal.rm`. The client refuses every other method, so it cannot call
`terminal.kill`, `doc.set` or any input method.

- **Live terminals are never closed or killed.** Core 0.1.23 has no trusted
  last-input or draft fact, and no conditional close. A live terminal can only
  become an idle **candidate**. Its `input` is always reported as `unknown`.
- **Idle** means no observable fact changed while the observer was watching:
  state, pid, foreground process, status and `status_ms`, `turn`, title, labels,
  size, a hash of the screen, and whether the root shell has child processes.
  A clock restarts on any of these changes, on a new identity (same address,
  different `created_ms`), on a new Core id or protocol generation, on an
  unreadable screen, on a failed or malformed read (all clocks), on a gap of
  more than max(150 s, 3 intervals) between passes, when the wall clock goes
  backwards, and when the threshold is lowered.
- **The threshold** defaults to 168 h (one week) and can be set from 1 to 720 h.
  It is always active while the service runs. There is no opt-in, no
  per-terminal opt-out and no disable switch. Pin a terminal (`herdr.pinned`) to
  protect it.
- **Candidate blockers** (each is listed with its candidate): `pinned`, `agent`
  (any status report or template), `process` (a foreground job), `not-shell`,
  `children` / `children-unknown`, `descendants` (a live terminal whose parent
  is this one), `screen-unread`. Topology blockers come from the App's saved
  layout (the Core document `herdr-app`): `no-app-tab`, `multi-tab`,
  `multi-pane`, `last-tab`, `app-unknown`. A candidate is `terminal_ok` when it
  has no terminal blockers. It is `settle: true` when it has no topology
  blockers either.
- **Finished terminals expire.** A local finished terminal that has stayed
  unchanged for the whole threshold is removed with `terminal.rm`, at most 3 per
  pass. A terminal is kept if any of these hold: it is pinned or `keep`; it has
  App labels (`herdr.tab`, `herdr.space`) from any host's App; a saved App tab
  references it; another terminal names it as parent; or the App document can't
  be read. Just before removing, the observer re-reads the terminal, the full
  list and the App document. It then writes the full Core facts and up to 2000
  lines of history to `archive/<core-id>/<address>-<created_ms>.json` (mode
  0600), and only then calls `terminal.rm`. Core itself refuses `terminal.rm` on
  a live terminal.
- It never changes App topology, never removes a space and never writes Core
  documents.

## Service

```sh
bin/tab-steward.js run    [--idle-hours 168] [--interval 60] [--state-dir DIR] [--hc PATH]
bin/tab-steward.js once   [same options]      # one pass, for timers/cron
bin/tab-steward.js status [--state-dir DIR]   # print the last status JSON
```

`run` stays in the foreground, logs one line per pass to stderr, and exits 0 on
SIGTERM or SIGINT. Exit codes for `once`: 0 ok, 1 pass failed, 2 usage, 3 another
observer holds the lease.

The state directory is `$TAB_STEWARD_STATE_DIR`, or by default
`~/.local/state/tab-steward` (the same path on macOS, so the panel can find it
on any host). It holds:

| File | Content |
|---|---|
| `lease.json` | The single owner: token, pid, host, expiry (3 intervals, at least 150 s). It can be taken over once expired, or when its pid is dead on this host. |
| `state.json` | Idle clocks: per address `created_ms`, an opaque fingerprint and the observed start. It is written atomically (temp file, fsync, rename). A malformed file is moved aside as `state.json.bad-<ms>` and every clock restarts. |
| `status.json` | Sanitized status for the panel: counts, candidates (address, `created_ms`, pid, foreground pid, turn, `status_ms`, App space/tab ids, idle times, blocker codes), and expiry outcomes. It holds no names, paths, titles, labels or screen text. |
| `salt` | Per-host salt for screen hashes. |
| `archive/` | Recovery records of removed finished terminals. They are local only and contain history. |

Supervisor examples (the install itself is left to the operator):

```ini
# ~/.config/systemd/user/tab-steward.service
[Service]
ExecStart=/usr/bin/env node %h/path/to/herdr-tab-steward/bin/tab-steward.js run
Restart=on-failure
[Install]
WantedBy=default.target
```

```xml
<!-- ~/Library/LaunchAgents/tab-steward.plist: ProgramArguments -->
<array><string>/path/to/node</string><string>/path/to/herdr-tab-steward/bin/tab-steward.js</string><string>run</string></array>
<!-- with KeepAlive true; launchd's PATH must reach hc, or pass --hc /path/to/hc -->
```

## Panel

Copy `mods/tab-steward/` to `~/.config/herdr-app/mods/tab-steward/`. The panel
holds no clocks and writes no files. Once a minute it reads each host's
`status.json` with `hc exec` (this machine, plus `--on <machine>` for each
ready machine). For each candidate it shows the address, idle time and first
blocker.

It may run `tab.settle` (hide; the terminal keeps running) on one tab per pass,
with backoff. It does so only when **all** of these hold:

- the host status is `ok` and current (no older than 2 intervals + 60 s by the
  host's own clock);
- the host attests `terminal_ok`, and for this machine also `settle: true` on
  the same tab id the App sees;
- the App freshly shows the terminal in exactly one tab, which has one pane, is
  not active, focused, settled or pinned, has no agent or live child, and is not
  the space's last unsettled tab;
- an `hc get` made right then matches the attested `created_ms`, pid,
  foreground pid, `turn` and `status_ms`, with no status and no pin;
- the App facts are unchanged between the scan and the command.

If any of these fail, the panel is read-only for that row and shows the reason.
It never runs `tab.close` and never kills anything. **Show** runs
`tab.select` (navigation only).

## Limits and what Core would need

- A settle is checked, not atomic: the App and Core are re-read just before
  `tab.settle`, but nothing in Core holds them still.
- A cross-host App reference to a finished terminal is seen only through the
  App labels on the terminal (`herdr.tab`, `herdr.space`), not through the
  other host's saved layout.
- Lease takeover is checked by reading the lease back, and re-checked before
  each removal. It is not a kernel lock.
- Safely closing a live idle terminal needs native Core support: a trusted
  last-input/draft fact, and a conditional close ("close only if nothing
  changed since observation X"). Until Core has that, live terminals are only
  candidates.

## Tests

```sh
npm test
```

The tests run against `tests/fake-hc.js`, an isolated `hc connect` analogue
with synthetic data. They never contact a real Core.
