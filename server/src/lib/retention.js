/**
 * Screenshots pile up forever otherwise -- one every few minutes per employee
 * adds up fast, and old ones have little value. This deletes captures past a
 * cut-off, removing both the stored object and its database row.
 *
 * The window is SCREENSHOT_RETENTION_DAYS (0 or unset = keep everything). Run
 * purgeOldScreenshots() from a schedule (Vercel Cron in production, or the
 * bundled script by hand).
 */
import { prisma } from './db.js';
import { removeScreenshot, removeObject, listStalePending, directUploadsSupported } from './storage.js';
import { deleteFile as deleteDriveFile } from './drive.js';

export function retentionDays() {
  const raw = Number(process.env.SCREENSHOT_RETENTION_DAYS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

export function recordingRetentionDays() {
  const raw = Number(process.env.RECORDING_RETENTION_DAYS);
  return Number.isFinite(raw) && raw > 0 ? Math.min(15, Math.floor(raw)) : 15;
}

/**
 * Deletes captures older than the cut-off. Storage is emptied first, one object
 * at a time: a failed object delete must not drop the row, or the bytes would
 * be orphaned with nothing left pointing at them. The row goes only once its
 * object is gone (or was already missing).
 *
 * @param {object} [opts]
 * @param {number} [opts.days]   override the env window
 * @param {number} [opts.batch]  rows per pass, so a huge backlog cannot exhaust memory
 * @param {(msg: string) => void} [opts.log]
 */
export async function purgeOldScreenshots({ days = retentionDays(), batch = 500, maxBatches = 4, maxMs = 20000, log = () => {}, remove = removeScreenshot } = {}) {
  if (!days) {
    log('retention: SCREENSHOT_RETENTION_DAYS not set — keeping everything');
    return { deleted: 0, failed: 0, cutoff: null, skipped: true };
  }

  const cutoff = new Date(Date.now() - days * 86400000);
  log(`retention: deleting screenshots captured before ${cutoff.toISOString()} (${days}d)`);

  let deleted = 0;
  let failed = 0;

  const deadline = Date.now() + maxMs;
  let lastId = null;
  for (let pass = 0; pass < maxBatches && Date.now() < deadline; pass++) {
    const rows = await prisma.screenshot.findMany({
      where: { capturedAt: { lt: cutoff }, ...(lastId ? { id: { gt: lastId } } : {}) },
      orderBy: { id: 'asc' },
      select: { id: true, storagePath: true },
      take: batch,
    });
    if (rows.length === 0) break;

    for (const row of rows) {
      if (Date.now() >= deadline) break;
      lastId = row.id;
      try {
        await remove(row.storagePath);
        await remove(`${row.storagePath}.thumb.jpg`);
      } catch (err) {
        failed += 1;
        log(`retention: could not remove object for ${row.id}: ${err.message}`);
        continue; // Keep the reference so a future sweep can retry.
      }
      await prisma.screenshot.delete({ where: { id: row.id } });
      deleted += 1;
    }

    log(`retention: removed ${rows.length} (running total ${deleted})`);
    if (rows.length < batch) break;
  }

  log(`retention: done — ${deleted} deleted, ${failed} object(s) already missing or unreachable`);
  return { deleted, failed, cutoff: cutoff.toISOString(), skipped: false };
}

/**
 * The same sweep for screen clips, which live in Drive. Video is far bulkier
 * than screenshots -- a free Drive fills in about a fortnight -- so this
 * matters more than the screenshot purge does.
 *
 * Drive is emptied before the row goes, for the same reason: a row is the only
 * record of which Drive file belongs to whom.
 */
export async function purgeOldRecordings({
  days = recordingRetentionDays(),
  batch = 200,
  log = () => {},
  // A parameter so the sweep can be proven without Drive credentials. Without
  // this the whole path would only ever run in production.
  remove = deleteDriveFile,
  maxBatches = 4,
  maxMs = 20000,
} = {}) {
  if (!days) {
    log('retention: recording retention is disabled for this run');
    return { deleted: 0, failed: 0, cutoff: null, skipped: true };
  }

  const cutoff = new Date(Date.now() - days * 86400000);
  log(`retention: deleting clips recorded before ${cutoff.toISOString()} (${days}d)`);

  let deleted = 0;
  let failed = 0;

  const deadline = Date.now() + maxMs;
  let lastId = null;
  for (let pass = 0; pass < maxBatches && Date.now() < deadline; pass++) {
    const rows = await prisma.recording.findMany({
      where: { startedAt: { lt: cutoff }, ...(lastId ? { id: { gt: lastId } } : {}) },
      orderBy: { id: 'asc' },
      select: { id: true, driveFileId: true },
      take: batch,
    });
    if (rows.length === 0) break;

    for (const row of rows) {
      if (Date.now() >= deadline) break;
      lastId = row.id;
      if (row.driveFileId) {
        try {
          await remove(row.driveFileId);
        } catch (err) {
          failed += 1;
          log(`retention: could not remove Drive file for ${row.id}: ${err.message}`);
          continue;
        }
      }
      await prisma.recording.delete({ where: { id: row.id } });
      deleted += 1;
    }

    log(`retention: removed ${rows.length} clip(s) (running total ${deleted})`);
    if (rows.length < batch) break;
  }

  log(`retention: clips done — ${deleted} deleted, ${failed} already missing or unreachable`);
  return { deleted, failed, cutoff: cutoff.toISOString(), skipped: false };
}

/**
 * Direct uploads stage objects under `pending/` until finalize copies them to
 * their real key. A device that took a grant and never finalized leaves an
 * object behind that no row points at; this removes staged objects older than
 * `maxAgeMs` (grants expire in 5 minutes, so a day is generous). One bounded
 * listing per run -- the staging prefix only ever holds in-flight uploads.
 * An R2 lifecycle rule on `<prefix>/pending/` is a recommended second net.
 */
export async function purgeStalePendingUploads({ maxAgeMs = 24 * 3600 * 1000, limit = 500, log = () => {}, list = listStalePending, remove = removeObject, supported = directUploadsSupported() } = {}) {
  if (!supported) return { deleted: 0, failed: 0, skipped: true };
  const stale = await list(new Date(Date.now() - maxAgeMs), limit);
  let deleted = 0;
  let failed = 0;
  for (const reference of stale) {
    try { await remove(reference); deleted += 1; } catch (err) { failed += 1; log(`retention: could not remove staged upload: ${err.message}`); }
  }
  log(`retention: staged uploads — ${deleted} removed, ${failed} failed`);
  return { deleted, failed, skipped: false };
}
