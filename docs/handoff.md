# Chronexa handoff

Updated 2026-12-05. Live: server and desktop 1.2.24 (`https://chronexa-psi.vercel.app`, release `v1.2.24`). Longer-term optimization backlog: [optimization-plan.md](optimization-plan.md).

## State of the code

Committed on local branch `fix/stuck-startup-recovery` (from `main` at `5d528dc`). Not pushed, not released. The owner plans more optimization work first, then one combined release: merge this branch into `main` before tagging.

| File | Change |
|---|---|
| `desktop/electron/lib/jsonstore.js` | Unparseable local data is set aside, not fatal (see incident) |
| `desktop/electron/lib/row-journal.js` | A damaged journal line is skipped; the other records are kept |
| `desktop/electron/main.js` | Each startup step is isolated; the update check always runs |
| `desktop/electron/lib/update-policy.js` | A throw during a check ends in "Could not check" + Retry, never endless "Checking" |
| `chronexa-power-recovery-test.cjs` | Covers set-aside files, journal repair, and refusal on unreadable files |
| `chronexa-optimization-test.cjs` | Date-dependency fix (see below) |

`updater-test-data/` is an untracked test output folder; do not commit it.

## Incident: desktop stuck on "Checking for updates…"

**Who:** Jannatul, device `DESKTOP-FEB1819` (Windows 10 19045, was on 1.2.23). No sessions or diagnostics reached the server from 2026-11-10 to 2026-12-05. The device kept authenticating (`lastSeenAt` 2026-12-05 14:04 UTC). Reinstalling did not help.

**Cause:** commit `2de3b03` (2 Nov) made `JsonStore.read()` throw when the main file, `.tmp` and `.bak` were all unparseable. That is the expected state after a power cut mid-write. `db.init()` threw inside `app.whenReady()`, so `updatePolicy.start()` never ran. `update-policy.js` starts with `checking = true`, so the renderer showed "Checking for updates…" forever. Nothing was logged; it surfaced only as an unhandled rejection. Her last session (2026-11-10 04:08 UTC) was never closed, which fits a power cut. `%APPDATA%\Chronexa` survives uninstall, so every reinstall hit the same files. The window she saw came from the `second-instance` handler, not bootstrap.

**Reproduced:** Electron with zero-filled `sessions.json`, `.tmp` and `.bak` in a temp `userData`.
- 1.2.24: `checking: true` after 20 s, no log lines, files untouched.
- This branch: files renamed to `*.corrupt-<ISO time>`, update check finished (`latestVersion 1.2.24`), app reached "ready".

**Fix, and what it keeps from power-cut protection:**
- Recovery order is unchanged: newest parseable of main, `.tmp`, `.bak`. Only when every copy fails to parse are the copies renamed to `*.corrupt-<time>` and defaults used.
- If any copy cannot be renamed or copied, it still throws. Defaults are never written over unpreserved data.
- A read error (locked file, permissions) throws `Could not read local data`. It is not treated as corruption.
- Checkpoint recovery of open sessions in `db.init()` is untouched.
- Unsynced sessions in an intact `sessions.json` are re-queued by every `sync.run()` (`sync.js:61-66`), so losing `outbox.json` loses no hours.
- Unsynced hours that were only in a damaged file are as unreadable as before, but the bytes are now kept for manual recovery.
- Recoveries and failed startup steps are logged (`storage:` / `startup:`). They are reported as diagnostics component `app`, code `FAILED`.

**Performance:** the normal path is unchanged apart from one `try/catch` per startup step. No new timers, polling, network calls or disk writes.

**Still to do for her:**
1. The stuck build cannot update itself. After 1.2.25 is published she must run the installer by hand. Until then, renaming `%APPDATA%\Chronexa` to `Chronexa.old` also unblocks her.
2. Confirm with the manager whether she worked between 10 Nov and 5 Dec. If so, inspect the `*.corrupt-*` files (or `Chronexa.old`) for the 10 Nov session. Zero-filled files are not recoverable.

## Test fix: optimization suite failed after 4 Dec

`chronexa-optimization-test.cjs` loaded `tracker.js` with a fake clock fixed at 2026-12-04. `workday.js` was loaded with the real `Date`. On any later real date, `dayKey()` disagreed, the first tick split the session at a "day boundary", and the screenshot-count assertion failed. Tracker code is unaffected: in the app both clocks are real. `workday.js` is now loaded with the fake clock.

## Validation (2026-12-05)

All 20 root suites pass (`chronexa-*-test.cjs` plus `chronexa-pm-access-test.mjs`). The Electron reproduction above was run against both 1.2.24 and this branch. A packaged installer has not been built or tested.

## Releasing 1.2.25 (needs owner approval)

1. Merge `fix/stuck-startup-recovery` (and the optimization work) into `main`; re-run all root suites.
2. Bump `desktop/package.json` and `desktop/package-lock.json` to 1.2.25. Edit `desktop/update-notes.txt`, e.g. "Chronexa no longer stops at 'Checking for updates' when local data was damaged by a power cut; damaged files are kept aside and tracking continues."
3. Push, then push tag `v1.2.25`. The workflow builds the installer, `update.json` and `SHA256SUMS.txt`, then publishes. No Vercel variable edits are needed.
4. Check that `GET /api/agent/version?platform=win32&current=1.2.24` returns `latestVersion` 1.2.25 with a SHA-256.
5. `DESKTOP_UPDATE_REQUIRED=true`, so every desktop is locked until it installs 1.2.25. Working PCs auto-install (Auto update on). Stuck PCs like Jannatul's need the manual install.
6. Android is unaffected; no Android release is needed.

## Diagnosing a stuck desktop next time

- **Server first:** `Device.diagnostics` / `diagnosticsAt` and `lastSeenAt` (admin employee detail, or a read-only Prisma query). A recent `lastSeenAt` with an old `diagnosticsAt` means the PC is reaching the server but bootstrap is not completing.
- **On the PC:** `%APPDATA%\Chronexa\chronexa.log`; after 1.2.25 look for `startup:` and `storage:` lines and `*.corrupt-*` files. Raw log lines never leave the PC by design.
- **Live endpoint:** `/api/agent/version` must answer within the client's 15 s timeout.

## Open items

- Optional: a dedicated diagnostics code such as `LOCAL_DATA_RECOVERED`. It needs both `desktop/electron/lib/diagnostics.js` `code()` and server `CODES` in `server/src/lib/diagnostics.js`, with the server deployed first.
- Optional: an uninstall prompt to remove `%APPDATA%\Chronexa`. Default should stay "keep", because unsynced work lives there.
- Doc drift: `DEPLOY.md` says desktop update checks run "every five minutes"; `update-policy.js` uses `INTERVAL = 60 min`.
- Remaining optimization backlog: see "Implementation status" in [optimization-plan.md](optimization-plan.md).
