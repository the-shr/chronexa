# Chronexa cache and performance review

Reviewed 2026-11-21. Changes are local; no production deployment or client release has been made.

December 5 rollout update: the optimized Chronexa server 1.2.24 is deployed in `MacroBex1/chronexa` and serves the existing `chronexa-psi.vercel.app` hostname. OS compatibility changes are live at `os.macrobex.com`, and client 1.2.24 is published after successful build/lint/emulator checks; see `optimization-plan.md` for verification and remaining optimization work. The no-migration statement below applies to the attendance cache only; 1.2.24 adds the optional session mirror acknowledgement column.

## Attendance cache behavior

Successful check-ins are scoped to account, duty schedule and shift start. Ordinary focus/resume uses the local confirmation. Single daytime shifts cover breaks/overtime until the day changes; multiple shifts require confirmation at the next shift start. Overnight shifts retain their own duty period across midnight.

The existing task sync now carries an authoritative attendance snapshot from MacroBex OS. It uses two indexed, short-range reads, with no extra attendance HTTP poll. Deleted punches, timestamp edits and manually marked ABSENT/LEAVE statuses update eligibility. Historical punches are kept for the calendar. A current confirmation is renewed locally when the snapshot still covers its shift. Invalidated confirmation does not trigger an automatic replacement check-in.

Online corrections normally reach foreground clients on their existing two-minute task refresh. This is eventual synchronization, not instantaneous push. Android background tracking has no new attendance timer. Without a fresh signal the confirmation expires after 15 minutes and verification is required on the next start/resume. Existing recorded time is preserved. Network loss cannot deliver a remote correction immediately.

A lease expiry alone does not stop an already-running session; the verification gate applies to subsequent start/resume actions. Explicit account inactivity received from the server stops active tracking. This attendance cache is not a substitute for the separate account/device authorization system.

Explicit Refresh bypasses the cache. A schedule/account change, corrupt record, old schema, authorization denial or clock discontinuity invalidates it. Out-of-order snapshots cannot restore a revoked confirmation, including after restart. Desktop persistence uses Electron OS encryption; without a secure backend it stays in memory. Android uses its existing authenticated encrypted Store. Neither cache replaces server-side device authentication.

Deploy the MacroBex OS attendance/task changes before the Chronexa server and new desktop/Android clients. Missing metadata from an older server cannot renew the 15-minute lease. No database migration is needed. The existing admin attendance POST policy is retained: employees must explicitly check in; the tracker no longer silently creates a check-in when confirmation is missing.

Validation includes canonical snapshot/correction tests, client transport and account-race tests, invalidation/order/lease/encryption tests, shift/overnight tests, and the real Windows Electron encryption round-trip with ciphertext modification rejection. Desktop/Android web builds and Android Java compilation passed; MacroBex OS TypeScript checks passed. No live CPU, RAM or battery benchmark has been collected. Android checks do not replace physical-device testing.

## Next optimizations, ordered by expected value

These are code observations and proposed work, not measured CPU/battery savings or changes already applied.

| Priority | Code observation and proposal | Expected benefit | Trade-off / required validation |
|---|---|---|---|
| 1 | Android `checkpoint()` encrypts and commits timer data every second. `status()` and floating time repeatedly read/decrypt session history. Keep live state in memory, send small state events, and journal checkpoints. | Fewer disk writes, decryptions and bridge messages; lower battery/CPU pressure. | Persist immediately on pause/lock/stop. A longer checkpoint interval alone increases crash-loss exposure; use a recovery journal and interruption tests. |
| 2 | Desktop `Tracker.snapshot()` calls `totalsOnDay()` every second, scanning sessions and parsing dates. Maintain day aggregates and update only changed UI fields. | Work scales with changes rather than full history each tick. | Invalidate aggregates on sync, edits, account/schedule changes and midnight. Keep totals parity tests. |
| 3 | The task API repeatedly loads up to 300 tasks plus comments/resources. Add revision/delta synchronization, pagination and deletion markers. | Less database work, JSON serialization and client parsing. | Every relevant task/comment/assignment mutation must advance the revision. Missed invalidation must not hide updates. |
| 4 | JSON stores rewrite whole collections, while sync scans all sessions/outbox. Use indexed pending queues and transactional local storage with bounded history. | Less disk I/O and memory growth for long-lived installations. | Migration, crash recovery and upload acknowledgement races require testing. Do not prune unsynced work. |
| 5 | Screenshots request the largest native display size before downscaling to the configured maximum. Request the needed capture dimensions and avoid repeated image transforms. | Lower peak image memory and encoding CPU. | Verify multi-monitor/DPI quality. Screenshot frequency and monitoring coverage remain organization decisions. |
| 6 | Screenshots/video pass through application routes. Consider authorized, short-lived direct storage transfers; profile recording encoding separately. | Less server bandwidth/memory; potential device encoding savings. | A signed URL remains usable until expiry. Keep private buckets, short expiry and fresh access checks at issuance. Lower FPS/resolution changes evidence quality and requires a policy decision. |

Measure an idle tray session, active tracking, screenshot capture, recording, long local history and poor-network recovery separately. Record CPU time, private memory, disk bytes/writes, battery impact, HTTP counts, server active CPU and query counts. Set targets from those baselines; do not promise a fixed percentage saving before measurement. Replacing Electron is a larger compatibility/release project and should follow these targeted optimizations rather than precede them.
