# Chronexa handoff

Updated 2026-12-06. Live: server, desktop and Android **1.2.25** (`https://chronexa-psi.vercel.app`, release `v1.2.25`, tag at `e490ac2`); MacroBex OS `0aee239` (task delta + `Task(assigneeId, deletedAt, status)` index). Everything is on `main`; no open branches. What 1.2.25 contains and how it was validated: "Implementation status" in [optimization-plan.md](optimization-plan.md).

## State of the code

- The stuck-startup recovery below shipped in 1.2.25. `DESKTOP_UPDATE_REQUIRED=true`, so working desktops auto-install 1.2.25; stuck ones need the manual install (see "Still to do for her").
- `JsonStore.read()` now treats `.bak` as a last resort only; main and `.tmp` compete by modified time. Linux CI showed the backup (stamped "now" by the copy, or rounding within a millisecond) could look newer than the write that replaced it. Windows was not affected in practice.
- `updater-test-data/` (written by `chronexa-updater-test.cjs`) is in `.gitignore`.
- Old smoke scripts are stale and fail the same way on 1.2.24: `desktop/scripts/smoke-test.js` (idle auto-stop/auto-resume expectations predate the explicit-resume design; it also needs the update lock stubbed) and parts of `server/scripts/admin-api-smoke.js`/`api-smoke.js` (login `role`, `devices`, employee POST, OS-linked tasks).
- Optional R2 hardening: a bucket lifecycle rule expiring `<R2_PREFIX>/pending/` after 1 day, as a second net behind the purge cron for abandoned direct uploads.
- The OS schema has pre-existing drift unrelated to this work (`Priority` enum and more, shown by `prisma migrate diff`); its migration history applies cleanly.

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

## Release record: 1.2.25 (2026-12-06)

Order used, and the order to repeat for a release that spans both repos:

1. **MacroBex OS first:** push `main`; Vercel runs `prisma migrate deploy`. Verified read-only in production with `tmp/chronexa-1.2.25-os-check.cjs`: legacy feed unchanged, `protocol: 1`, fingerprint works on the Neon adapter, an unchanged sync answers in 113 bytes instead of 4,308.
2. **Chronexa server:** push `main`; `/api/agent/version` reports `serverVersion` 1.2.25, and the `DailyTotal` migration is applied (`tmp/chronexa-1.2.25-db-check.cjs`).
3. **Tag `v1.2.25`:** CI runs the PM-access and power-recovery suites on Linux, the Android build/lint/emulator tests, then the Windows installer into a draft. Two runs failed on the Linux-only JsonStore backup ordering; the tag was moved (no release existed yet) until run `47546082761` passed.
4. **Android:** `tmp/sign-chronexa-1.2.25.cjs` signs the CI APK with the existing key (signer matches 1.2.24); `tmp/chronexa-release-1.2.25.cjs draft|publish <runId>` uploads it, verifies both manifests against the downloaded binaries, and publishes only when the server is already on the release version.
5. **Check:** `/api/agent/version?platform=win32` and `/api/agent/android-version` both return 1.2.25 with SHA-256 and `required: true`.

## Diagnosing a stuck desktop next time

- **Server first:** `Device.diagnostics` / `diagnosticsAt` and `lastSeenAt` (admin employee detail, or a read-only Prisma query). A recent `lastSeenAt` with an old `diagnosticsAt` means the PC is reaching the server but bootstrap is not completing.
- **On the PC:** `%APPDATA%\Chronexa\chronexa.log`; after 1.2.25 look for `startup:` and `storage:` lines and `*.corrupt-*` files. Raw log lines never leave the PC by design.
- **Live endpoint:** `/api/agent/version` must answer within the client's 15 s timeout.

## Open items

- Optional: a dedicated diagnostics code such as `LOCAL_DATA_RECOVERED`. It needs both `desktop/electron/lib/diagnostics.js` `code()` and server `CODES` in `server/src/lib/diagnostics.js`, with the server deployed first.
- Optional: an uninstall prompt to remove `%APPDATA%\Chronexa`. Default should stay "keep", because unsynced work lives there.
- Doc drift: `DEPLOY.md` says desktop update checks run "every five minutes"; `update-policy.js` uses `INTERVAL = 60 min`.
- Remaining optimization backlog: see "Implementation status" in [optimization-plan.md](optimization-plan.md).
