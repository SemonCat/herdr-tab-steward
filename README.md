# Tab Steward

A headless lifecycle observer for herdr-core, one per host (Linux or macOS),
plus a small Herdr Desktop status panel. It observes, archives finished
terminals locally, and lets the panel settle (hide) idle shells. It never
closes, kills or removes anything. Earlier versions were an App mod that
closed tabs on its own. That code is gone; it remains in the Git history.

Targets herdr-core 0.1.23 (protocol generation 1). Node 22 or later and
Python 3 (standard library only, for the observer lock; see Service). No
packages to install.

## What it does today

The observer runs `hc connect` and speaks Core's JSON-RPC directly. It uses only
the read methods `hello`, `terminal.list`, `terminal.get`, `terminal.read` and
`doc.get`. The client refuses every other method, so it cannot call
`terminal.kill`, `terminal.rm`, `doc.set` or any input method.

- **Nothing is closed, killed or removed.** Live terminals can only become idle
  **candidates**, and their `input` is always reported as `unknown`. Finished
  terminals are only archived locally (see below).
- **Idle** means no observable fact changed while the observer was watching:
  state, pid, foreground process, status and `status_ms`, `turn`, title, labels,
  size, a hash of the screen, and whether the root shell has child processes.
  - **One row's clock restarts** on any such change, on a new identity (same
    address, different `created_ms`), on an unreadable screen, or when its App
    placement changes: it moves to another tab or space, or a layout blocker
    (`last-tab`, `multi-pane`, `multi-tab`, `no-app-tab`, `app-unknown`)
    appears or lifts. So no clock carries time from before it was eligible.
  - **Every clock restarts** on a new Core id or protocol generation, on a
    failed or malformed read, on a gap of more than max(150 s, 3 intervals)
    between passes, when the wall clock goes backwards, and when the threshold
    is lowered.
  - **Sleep counts as a gap.** While the host sleeps nothing is observed, and
    Core has no trusted history of what happened meanwhile, so the next pass
    restarts every clock. A Mac that sleeps every night may never reach 168 h
    of continuous observation. That is intended: unobserved time is never
    counted as idle.
- **A just-started or recovering terminal** is a live row that has no pid or
  foreground yet. It is tracked as `pending`: it is blocked, and its own clock
  restarts on every pass until it is complete. Other rows are unaffected. A row
  that lacks a required field (address, state, `created_ms`, labels, argv), or
  has a wrongly typed one, still fails the whole pass closed.
- **The threshold** defaults to 168 h (one week) and can be set from 1 to 720 h.
  It is always active while the service runs. There is no opt-in and no disable
  switch.
- **Protection:** a terminal is protected by any of:
  - the Core pin `herdr.pinned` (any value, even empty);
  - the legacy opt-out `herdr.disposable` with any value other than `1`;
  - on the App side, `agents().pinned` and App pin labels. These are checked by
    the panel, because Core doesn't carry them.
- **Candidate blockers** (each is listed with its candidate):
  - terminal blockers: `pending`, `pinned`, `opted-out`, `agent` (any status
    report or template), `process` (a foreground job), `not-shell`,
    `children` / `children-unknown`, `descendants` (a live terminal whose parent
    is this one), `screen-unread`;
  - topology blockers, from the App's saved layout (the Core document
    `herdr-app`): `no-app-tab`, `multi-tab`, `multi-pane`, `last-tab`,
    `app-unknown`.

  A candidate is `terminal_ok` when it has no terminal blockers. It is
  `settle: true` when it has no topology blockers either. Each candidate
  carries an observation `token`, the prefix of its fingerprint.
- **Finished terminals are archived, never removed.** The observer captures a
  finished terminal once its record has stayed unchanged for the whole
  threshold, at most 3 per pass. It is skipped if it is pinned, opted out,
  `keep` or auto-`rm`; if it has App labels (`herdr.tab`, `herdr.space`) from
  any host's App; if a saved App tab references it; if another terminal names
  it as parent; or if the App document can't be read.
  - Just before capturing, it re-reads the terminal, the full list and the App
    document.
  - It writes the Core facts plus `terminal.read` output (up to 5000 lines of
    history) to `archive/<core-id>/<address>-<created_ms>.json`. The file is
    mode 0600 and is created exactly once per incarnation: an existing file is
    never overwritten or re-captured, and it is never published.
  - `capture.complete` is true only when Core reported the read as complete and
    the screen as `exact`. Even then the archive is not a full recovery copy:
    it has no files put beside the terminal and no history beyond the
    requested lines. The status reports `archive.total` and
    `archive.incomplete`.
  - The Core record stays in place.
- It never changes App topology, never removes a space and never writes Core
  documents.

## Service

```sh
tab-steward run    [--idle-hours 168] [--interval 60] [--state-dir DIR] [--hc PATH]
tab-steward once   [same options]      # one pass, for timers/cron
tab-steward status [--state-dir DIR]   # print the last status JSON
tab-steward check  --terminal T --created MS --token X [--state-dir DIR] [--hc PATH]
```

`tab-steward` is `bin/tab-steward.js` (Node 22+). The panel reaches each host
through the standard launcher `~/.local/bin/tab-steward`, or
`$TAB_STEWARD_BIN` if it is set in that host's `hc exec` environment. The
install must provide that launcher, executable, on every host.

- **`run`** stays in the foreground and logs one line per pass to stderr. On
  SIGTERM or SIGINT it waits for the pass in flight to finish, then releases
  the lock and exits 0. If the lock is ever lost, it stops.
- **`once`** runs one pass. Exit codes: 0 ok, 1 pass failed, 2 usage, 3 another
  observer holds the lock (or it was lost mid-pass).
- **Observer lock:** `run` and `once` take an exclusive kernel advisory lock
  (`flock`) on `observer.lock` in the state directory and hold it for the
  process's lifetime. Node has no `flock`, so a small Python 3 helper (stdlib
  `fcntl`, Linux and macOS) takes the lock and holds it until its stdin closes.
  When the observer exits or dies, the kernel releases the lock. The file's
  content is never read and the file is never deleted. A second observer
  exits 3. If Python is missing or the lock file is unsafe (a symlink, not a
  regular file, another owner), the observer refuses to run (exit 1). Pass
  `--python /abs/path/python3` or set `TAB_STEWARD_PYTHON` when the supervisor's
  `PATH` doesn't reach it. Every state, archive and status write first checks
  the lock is still held.
- **State directory safety:** the state and archive directories are created
  0700. An existing one that is a symlink or owned by another user is refused
  and nothing is written. Group or other permissions on an owned one are
  removed. `check` only reads, and refuses a directory others can write.
- **`check`** is read-only and needs no lock. It re-proves one candidate on its
  own host:
  - the status is `ok` and current;
  - the candidate is attested with this terminal, `created_ms` and token, and
    is `settle: true`;
  - the state entry matches, and Core's id and generation are unchanged;
  - the terminal is live and is the same incarnation;
  - no blockers, now: pending, pin, opt-out, agent, foreground job, shell,
    child processes, live child terminals;
  - the full fingerprint, including a screen hash computed on the host, equals
    the attested one;
  - the App layout still places it alone in the same tab and space.

  It prints `{ok, reasons, terminal, created_ms, tab, space}` (no content) and
  exits 0 only when `ok`.

The state directory is `$TAB_STEWARD_STATE_DIR`, or by default
`~/.local/state/tab-steward` (the same path on macOS, so the panel can find it
on any host). It holds:

| File | Content |
|---|---|
| `observer.lock` | Target of the kernel lock. Its content means nothing. |
| `state.json` | Idle clocks (per address `created_ms`, an opaque fingerprint and the observed start), plus which incarnations are archived and whether completely. It is written atomically (temp file, fsync, rename). A malformed file is moved aside as `state.json.bad-<ms>` and every clock restarts. |
| `status.json` | Sanitized status for the panel (schema 2): counts, candidates (address, `created_ms`, pid, foreground pid, turn, `status_ms`, App space/tab ids, idle times, token, blocker codes), archive totals and outcomes. It holds no names, paths, titles, labels or screen text. It also has `accruing` and `proof` (below). |
| `salt` | Per-host salt for screen hashes. |
| `archive/` | Write-once captures of finished terminals. They are local only and contain history. |

`status.json` also carries two summaries:

- **`accruing`** (`count`, `max_elapsed_ms`, `nearest_ms`) covers the live
  clocks that would be settle-eligible when due: no terminal or topology
  blockers, at any age. `nearest_ms` is the threshold minus the longest of
  them, floored at 0. It is information only and changes no eligibility. It is
  `null` after a failed pass.
- **`proof`** (`first_ok_ms`, `last_ok_ms`, `ok_passes`, `failed_passes`,
  `gaps`, `max_ok_gap_ms`) holds counters and timestamps of the passes this
  service actually ran.
  - It is carried from the previous `status.json`, which is read under the
    lock, so it survives restarts.
  - A gap is a successful pass that came more than max(150 s, 3 intervals)
    after the previous success, or before it by the clock. `max_ok_gap_ms` is
    the longest time between consecutive successes.
  - A failed pass only increments `failed_passes`.
  - An unreadable status file starts the proof over; nothing is backfilled.

The panel's host line shows "N clocks accruing, nearest due in …".

Supervisor examples (the install itself is left to the operator):

```ini
# ~/.config/systemd/user/tab-steward.service
[Service]
ExecStart=%h/.local/bin/tab-steward run
Restart=on-failure
[Install]
WantedBy=default.target
```

```xml
<!-- ~/Library/LaunchAgents/tab-steward.plist: ProgramArguments -->
<array><string>/Users/you/.local/bin/tab-steward</string><string>run</string></array>
<!-- with KeepAlive true; launchd's PATH must reach hc, or pass --hc /path/to/hc -->
```

## Panel

Copy `mods/tab-steward/` to `~/.config/herdr-app/mods/tab-steward/`. The panel
holds no clocks and writes no files. Once a minute it reads each host's
`status.json` with `hc exec` (this machine, plus `--on <machine>` for each
ready machine). For each candidate it shows the address, idle time and first
blocker.

It may run `tab.settle` (hide; the terminal keeps running) on one tab per pass,
with backoff. It does so only when **all** of these hold, checked in this
order:

1. **Host status:** `ok`, schema 2, and current (no older than 2 intervals +
   60 s by the host's own clock).
2. **Host attestation:** the candidate is `terminal_ok` and `settle: true` with
   no blockers. This applies to local and remote hosts alike: a remote
   `multi-pane`, `multi-tab` or `last-tab` is never discarded.
3. **App topology:** the App's tab id for the terminal, with a `machine/` prefix
   removed, is the tab id the host attested. The App shows the terminal in
   exactly one tab, with one pane, not active, focused, settled or pinned, with
   no agent or live child, and not the space's last unsettled tab. An unknown
   focus refuses.
4. **Core:** an `hc get` matches the attested `created_ms`, pid, foreground pid,
   `turn` and `status_ms`, with no status and no pin.
5. **Host recheck:** `tab-steward check` agrees, run on the candidate's own host
   through `hc exec [--on m]` and the standard launcher. It covers children,
   screen, opt-out, identity and topology (see Service). It must name the same
   terminal, `created_ms`, tab and space.
6. **Final App read:** a synchronous read, after every await, matches the first
   one. If the App API answers asynchronously, the panel refuses rather than
   act after another await.

If any of these fail, the panel is read-only for that row and shows the reason.
It never runs `tab.close` and never kills anything. **Show** runs
`tab.select` (navigation only).

## Limits and what Core would need

- **Finished-terminal removal is deferred** on herdr-core 0.1.23.
  - `terminal.rm` checks only that the terminal is finished
    ([runtime.rs](https://github.com/herdrdev/herdr-core/blob/v0.1.23/crates/herdr-core/src/runtime.rs#L880-L889),
    [api.rs](https://github.com/herdrdev/herdr-core/blob/v0.1.23/crates/herdr-core/src/api.rs#L328-L354)).
    It then irreversibly deletes the screen, the history and the files put
    beside that terminal.
  - `terminal.read` can't enumerate or capture those files, and may return a
    truncated or inexact history.
  - Pins and references can change between a check and a removal, and
    references from another host's App aren't visible here.
  - So no archive can guarantee recovery, and the service doesn't remove.
- **There is no conditional stop or guard in Core.** `terminal.kill` is
  unconditional. There is no "only if unchanged since observation X" variant,
  and no trusted last-input or draft fact. Closing a live idle terminal safely
  needs both from Core natively. Until then live terminals are only candidates,
  and nothing routes through `kill`.
- **The shared topology doesn't carry focus.** The `herdr-app` document has
  spaces, tabs and the terminals in them, but no focus, active tab, settled
  state or App pins. The host can attest only layout. Focus and the rest are
  checked by the App panel itself.
- **A settle is checked, not atomic.** Core and the host are rechecked, and the
  App is read last and synchronously, but nothing in Core holds them still.
- **The lock is advisory.** It excludes other Tab Steward observers, not
  unrelated programs that write the state directory.

## Tests

```sh
npm test
```

The tests run against `tests/fake-hc.js`, an isolated `hc connect` analogue
with synthetic data. They never contact a real Core.
