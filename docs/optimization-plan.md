# Chronexa optimization plan

Updated 2026-12-05. Priority: reduce server resource usage first, then improve employee and administrator device performance. Preserve tracking accuracy, offline work, access controls and configured monitoring coverage.

## Implementation status: 1.2.25

1.2.24 implemented: coordinated tasks/policy/today sync; task summaries with on-demand details; response revision suppression; session batches and identical-write/mirror deduplication; Android release failure cooldown; policy/token/folder request coalescing; early manager query scoping; bounded retention sweeps that retain failed-deletion references; streamed media reads; streamed Drive multipart uploads; thumbnail gallery reads; byte-bounded desktop media caches; local journal checkpoints and cached totals; Android isolated encrypted timer checkpoints; bounded logs; visible-only history polling; lazy admin screens; refresh shortcuts that refresh data; monotonic desktop timing; durable retries, upload timeouts and fair media scheduling.

1.2.25 completes the remaining implementation backlog:

- **Task delta sync (OS + server + clients).** Opt-in `delta=1`: the OS answers an unchanged check with one aggregate query whose revision hashes the summary fields (including parent/project/client names), so it does not rely on `updatedAt`. Changed answers carry only changed tasks plus the ordered id list and per-row hashes; clients verify cached rows against the hashes and refetch in full on any mismatch. The OS gained an additive `Task(assigneeId, deletedAt, status)` index. An older OS falls back to the full path; 1.2.24 clients get the unchanged response.
- **Completed-task paging.** Routine sync carries open plus 14-day-recent completed tasks; older completed work loads on demand, 25 per page.
- **Diagnostics separation and day-history paging.** Device diagnostics load only in the Devices view; the month view reads a summary and the selected day loads on demand. Clients below 1.2.25 keep the previous payload. Diagnostics code `LOCAL_DATA_RECOVERED` added.
- **Correction-aware daily totals.** `DailyTotal` stores closed past duty days, filled lazily from the same bucketing code as the live path, invalidated by every session write for both possible duty dates and by a schedule fingerprint. Today, recent days and days with open sessions stay live; a missing table falls back to live computation.
- **Direct screenshot uploads.** Presigned R2 PUT grant with server-chosen key, HEAD/size/JPEG finalize, staging under `pending/` swept by the purge cron. Any storage failure falls back to the unchanged multipart endpoint. Presigned downloads and Drive resumable uploads were evaluated and declined (authorization on every image read; Drive orphans cannot be swept).
- **Renderer view-state restore** after a genuine reload, and a banner when local data cannot be opened.
- **Legacy helper removal** on the server.

Validation (December 5-6): 25 root suites; desktop, android-web and server production builds; OS typecheck/lint. On a local PostgreSQL 18 cluster: all Chronexa and OS migrations applied with no Chronexa schema drift; the OS fingerprint SQL detected nine change kinds with set parity; a production `next start` Chronexa server talking to a local OS passed 26 end-to-end task-sync checks (client cache equal to a fresh full list after every change) and 26 employee-view/daily-total checks (stored totals equal live totals, correction invalidation, authorization).

Still unmeasured: representative 10/20-device load, whole packaged-app CPU/RAM, and Android physical-device battery/UI. Production savings are not yet quantified.

Validation on December 4: all 19 root `chronexa-*-test.cjs` suites passed; PM access checks passed; desktop and server production builds passed; OS TypeScript checking passed; Android Java compilation passed. Added compaction/recovery, concurrent session ownership and account-change capture cases also passed. Electron OS encryption checks require Electron rather than plain Node; packaged-app and network fault checks remain separate release gates.

The synthetic local storage experiment in `storage-benchmark.json` reduced checkpoint write/backup volume from 96,896,312 to 3,660 bytes for 10,000 historical rows and 20 updates. The journal's measured elapsed time was higher (578.59 versus 238.65 ms); it fsyncs each checkpoint, unlike the legacy writer. This supports a disk-write reduction, not a latency or production CPU claim.

Migration: the new `MacroBex1/chronexa` project is deployed with root `server`, commit `a57361c`, server version 1.2.24. All 21 curated variables were saved as Secret values in Production only and verified in the settings UI. The existing `chronexa-psi.vercel.app` hostname now belongs to the new project; its version endpoint returns 200/1.2.24 and protected task/batch routes reject unauthenticated requests with 401 when the client version is supplied. The optional `mirrorHash` schema migration was included in the successful production build. The shared database/storage are retained. The old project retains its other hostname for rollback.

Release verification, December 5: OS compatibility commit `c362856` is Ready in production (`HfktmXV1ghk7F3jtbz5rJbAyGomh`) at `os.macrobex.com`. Restoring the project owner's GitHub login connection resolved the private-repository deployment attribution block. An authenticated read using the existing app credentials verified lean task summaries and current attendance revision metadata; the production database has the `mirrorHash` column. No employee data or credentials were included in the verification output.

Chronexa 1.2.24 is published at https://github.com/the-shr/chronexa/releases/tag/v1.2.24 with Windows/Android binaries, update manifests and SHA-256 lists. CI run `47375190344` tested commit `297bd20`: Android build, lint and all four emulator tests passed. Updated fixtures exercise the batch endpoint and authenticated attendance policy while retaining capture, lock, offline retry and crash-recovery assertions; timer encryption is now checked against the actual checkpoint file after clearing the in-memory cache. Windows packaging and real OS encryption checks passed. The APK signature matches 1.2.23. Uploaded Windows/APK files were downloaded and their hashes verified before publication. Release discovery uses a short cache; server endpoint checks follow publication.

## Scope and evidence

The November local optimizations remain separate from this backlog. Their operation-count tests passed: 60 empty syncs caused no extra task fetches; 100 same-minute authenticated requests caused one heartbeat write while retaining 100 authorization reads; unchanged attendance avoided repeated monthly history requests. These are specific operation reductions, not measurements of total production savings.

The sections below preserve the original audit and acceptance criteria; use the status above to distinguish implemented changes from remaining work. Production CPU, memory, traffic and device benchmarks are still required. Existing attendance behavior and deployment ordering are described in [performance review](performance-review.md).

## Server work in implementation order

### Failure handling and repeated work

- Fix Android release discovery cooldown when no release has been cached, and coalesce concurrent discovery calls. A module-level failure experiment produced 20 upstream fetch calls for 20 sequential Android reads versus one for desktop within the cooldown period. This experiment did not simulate Next.js fetch caching. Source: `server/src/lib/android-release.js`.
- Add shared client request scheduling with exponential backoff, jitter and Retry-After support. Stop unnecessary requests while offline and refresh when connectivity returns. Preserve pending work. Android WorkManager already has exponential backoff; the foreground service and desktop loops need coordination with it rather than a second competing retry policy.
- Coalesce duplicate policy requests caused by sign-in, startup, focus and periodic triggers. Scope requests to account and server; discard obsolete responses.
- Reuse effective policy inside employee details instead of calling it in both `employeeDetail()` and its route. Reuse freshly authenticated overrides where appropriate.
- Avoid rewriting identical session payloads and repeating an already completed OS mirror operation. Persist mirror state or use a durable retry mechanism so an OS failure does not force the client to repeat successful local writes indefinitely. Preserve ownership checks, historical task association, finalization and legitimate corrections.
- Coordinate session uploads into bounded batches with per-item acknowledgements and idempotency. The desktop BATCH constant currently limits a loop, not the number of HTTP requests: each item still makes its own request.

### Task and account synchronization

- Replace independent tasks, policy, version, attendance and today-state requests with a small coordinated sync where their freshness requirements allow. Coalescing endpoints must also remove duplicate authentication and queries, not merely move them into a larger handler.
- Add a cheap task revision check and delta synchronization, including deletion markers. Do not fetch the entire task graph before deciding that nothing changed.
- Send task summaries during routine sync; load descriptions, comments, links and resources when needed. The OS task route currently selects up to 300 tasks and up to 30 comments per task.
- Separate recent/open tasks from paginated completed history. Keep the current offline task cache usable.
- Reduce identity loading to the fields required for the operation without weakening account inactivity or permission checks.
- Move privileged pending-task reconciliation out of routine task GET requests into the mutation path, with a bounded repair mechanism for existing data.
- Unify Android foreground workspace polling and service policy refresh so they share fetched results.
- Make desktop update discovery less frequent and serve shared release metadata through a suitable cache. Keep mandatory update enforcement and installed-version checks.

### Employee views and historical totals

- Resolve manager access scope before querying team-wide tracking data; apply it in database filters. Reuse scope/profile results within the request instead of loading them again. Never share results across actors without an appropriate authorization boundary.
- Separate frequently changing presence/current-task data from historical ranking and period totals. Weekly and monthly totals both support existing UI fields; preserve those fields when changing how they are computed.
- Evaluate stored daily totals with correction-aware invalidation before adding a large aggregation subsystem. Use the simpler approach that meets measured load.
- Separate monthly summaries from paginated selected-day sessions. Avoid repeatedly reloading immutable past months and full task graphs just to resolve historical task titles.
- Refresh diagnostics only when the device view needs them instead of attaching all device reports to every employee detail refresh.
- Replace repeated whole-directory profile comparisons with revision-aware reconciliation. Existing profile synchronization skips unchanged writes and deduplicates the same in-memory array; retain these protections.

### Media and storage

- Serve small screenshot thumbnails in the gallery; fetch the original only when opened. The current gallery requests the full image for every card.
- Avoid full-buffer media forwarding and duplicate multipart buffers. Evaluate authorized direct storage uploads/downloads with short expiry and finalization checks; otherwise stream with bounded memory. Never expose shared storage credentials to devices.
- Cache Drive employee/day folder IDs with recovery when a folder disappears. Coalesce token refresh and concurrent folder discovery where needed.
- Detect already acknowledged media before retransmitting full content where practical. Keep retry behavior idempotent and avoid orphaned files.
- Keep byte-bounded media caches on devices and release media when no longer needed. Base64 expands the encoded bytes by approximately one third before JavaScript string and decoded-image/video memory overhead.
- Configure explicit screenshot retention and verify that scheduled cleanup actually runs. Unset screenshot retention currently means keep everything.
- Propagate storage deletion errors and retain the database reference until deletion succeeds or the object is confirmed missing. Both the storage driver swallowing errors and the purge routine deleting rows after errors need attention.
- Bound each cleanup run by work/time and retain a resumable cursor or equivalent progress. A row batch limit alone does not bound a loop that drains the entire backlog in one invocation.
- Clean uploaded local media only after acknowledgement; protect unsynced records and files. Track backlog size and oldest pending age without repeatedly scanning all data.

## Device work after server priorities

- Android: keep live timer/status in memory, reduce repeated decrypt/history work, and use a recoverable checkpoint journal. Flush on pause, stop and other required lifecycle boundaries; validate process death and power loss.
- Desktop: keep daily aggregates and incremental totals instead of scanning history for every snapshot. Invalidate on edits, sync, account/schedule changes and day boundaries.
- Replace repeated full JSON collection serialization, backup copying and whole-outbox scans with indexed pending records and transactional local storage when benchmarks justify migration. Bound acknowledged history without removing pending work.
- Reduce unnecessary whole-application React updates. The root Application subscribes to tracker state every second, so unrelated active pages can re-render on timer ticks. Keep live timer state close to the components that need it.
- Pause local session/history polling while hidden. `useSessions()` currently polls every 15 seconds and `useDailyTotals()` every 30 seconds without visibility gating; these are local IPC calls, not server requests.
- Replace `activitySamples` with counters for active/total samples. It currently grows every tracking tick and is cleared on screenshot calculation or a new session; disabled screenshots can leave it growing throughout a long session.
- Add log size limits and rotation. The desktop logger currently appends without a size or age cap; repeated outage messages can accumulate.
- Start/restart sync only when relevant sync settings change. Currently a real theme/general preference change also reaches the broad settings-change listener that restarts sync.
- Cache the profile avatar representation until the avatar changes instead of synchronously reading and base64-encoding the file on every profile snapshot.
- Load administrator screens only when needed. Desktop and Android currently import them eagerly into the main application bundle.
- Capture at the required dimensions and avoid unnecessary image copies. Preserve multi-monitor/DPI correctness and configured evidence quality.
- Size media caches by bytes as well as item count, and guard asynchronous media responses against account changes before inserting into caches. Existing image/clip caches are bounded by 80 images and six clips, not byte usage.

## Refresh shortcut behavior

The desktop UI has React tabs inside one Electron renderer, not separate browser documents. The active tab starts as `tracker` in component state. No app-specific F5/Ctrl+R interception was found; the reported whole-UI reload is consistent with Electron's reload behavior. Hiding the menu bar does not itself replace reload shortcuts.

Tracking, capture and synchronization are owned by the Electron main process. A renderer reload does not by itself restart that process, so it should reconnect to the existing tracker. Verify this in a packaged app; do not assume continuity from the UI alone.

Planned behavior:

- F5 and Ctrl+R refresh the active tab's data without document reload. Route shortcut/menu actions through one refresh coordinator and coalesce repeated presses.
- Preserve tab, selected employee, date, filters, scroll and unsaved drafts while refreshing. Display loading/error state within the tab and keep usable existing data.
- Refresh only data that belongs to the active view. Tracker refresh must not start a session or create an attendance punch. Avoid refreshing all application endpoints together.
- Keep a deliberate recovery path for a broken renderer, separate from normal data refresh. Test Ctrl+Shift+R and menu reload as well as ordinary refresh keys.
- Rehydrate safe account-scoped view state after a genuine reload. Clear it when the account changes and do not persist credentials or sensitive drafts casually.

## Tracking and queue correctness

These findings affect correctness as well as resource use. Address them alongside the first server changes, before increasing checkpoint or synchronization intervals.

- Desktop timer counters increment once per callback instead of measuring elapsed monotonic time. An isolated execution of the production tick method credited one second after a simulated five-second active callback gap. Validate event-loop stalls separately from sleep/lock and idle transitions; do not simply count all wall-clock gaps as active work. Source: `desktop/electron/lib/tracker.js`.
- Screenshot completion reads mutable `this.session` after awaiting capture. An isolated execution reproduced a TypeError when pause cleared the session after capture started: screenshot metadata was inserted but no upload was enqueued. A session switch instead incremented the new session's screenshot count for the old session's image. Capture a stable session/account identity and finalize against that identity, with lifecycle and crash recovery coverage.
- Desktop screenshot and recording upload fetches lack the explicit abort timeout used by session uploads. A stalled upload can hold the sequential sync loop and its running flag, delaying later work. Add bounded cancellation, fair scheduling and recovery without discarding pending work.
- At eight failed attempts the desktop uploader removes non-session work from the outbox. An isolated execution of the production loop reproduced removal of a task completion without another upload. Preserve exhausted work in a durable failed-work state with classified retry/recovery; media files must not become abandoned on disk. Session-only recovery in the current sync loop does not restore those task entries.
- The batch scheduler always sorts session entries ahead of media. A large persistent session backlog can delay media indefinitely. Bound waiting time across work types while keeping tracking data prioritized; do not increase parallelism without memory and request budgets.

The reproductions use isolated production functions with mocked dependencies; packaged-app and network fault tests remain required. The subsequent implementation is summarized above.

## Legacy code review

- `server/src/lib/tasks.js` and `task-rules.js`: no current app-entrypoint consumer found; legacy task tests still use them.
- `server/src/lib/format.js`: no app or script caller found in the reference scan.
- `server/src/lib/users.js`: no current app-entrypoint consumer found, but multiple tests use it to create fixtures. Move needed helpers before removal.
- `fetchTeamTasks`, `fetchTaskOptions`, `createTask` in `bmos.js`, `fileLink` in `drive.js`, and `createAdminSession`/`destroyAdminSession` in `auth.js`: no callers found in the scanned app/scripts. Check external tooling and compatibility before removal.
- The old admin overview route is blocked with HTTP 410 in middleware, but its handler and `teamOverview()` remain. Replace unreachable implementation with a minimal compatibility response before removing helpers used by tests.
- Remove unused imports and misleading comments alongside the corresponding change. Do not remove framework entrypoints such as `instrumentation.js` merely because an ordinary import graph cannot find them.
- Unused code cleanup primarily reduces maintenance and build complexity; it does not establish a production CPU saving when that code was never executing.

## Validation and release

1. Establish an old-code baseline and local-optimized baseline using identical 10-device and 20-device workloads: active tracking, tray/background, stopped tracking, manager views, media browsing, outage and reconnect.
2. Record request counts by endpoint, CPU milliseconds per device-hour, database query/write counts, response/upload bytes, memory-time, and storage growth. Separate Chronexa and MacroBex OS work.
3. Measure employee/admin private memory, CPU, disk writes, startup time, UI latency and Android battery behavior with short and long history. Count cleanup and retry work as part of the total.
4. Test refresh while tracking and paused, with unsaved forms, repeated keys, offline data, dialogs, required updates and account changes. Assert session identity/time continuity and no duplicate punches, uploads or subscriptions.
5. Exercise correction/deletion, overnight shifts, concurrent devices, out-of-order responses, process death, denied access, slow uploads, storage deletion failures and duplicate acknowledgements.
6. Deploy compatible OS changes before dependent Chronexa server/client changes. Keep old installed clients working during rollout, use a small pilot, and compare measured usage before broader release.

Accept changes when measured resource use falls without tracking/data regressions. Define numeric targets from the baseline. Free-tier fit remains conditional on actual workload and total account usage; lower endpoint counts alone do not prove it.
