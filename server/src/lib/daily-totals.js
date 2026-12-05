/**
 * Stored per-employee duty-day totals.
 *
 * A duty day is decided by the employee's schedule (an overnight shift credits
 * its after-midnight part to the day it started), so totals are bucketed with
 * the same `dutyDayFor` the live views use -- never by SQL calendar date.
 *
 * Only CLOSED days are stored: a duty date at least two calendar days old whose
 * sessions are all finished. Anything newer (today, yesterday, the overnight
 * grace window) and any day with an open session is computed live every time.
 * Rows are filled lazily on read from the very same bucketing function the live
 * path uses, and removed by every session write (see invalidateDailyTotals).
 * A row is trusted only when its `scheduleKey` matches the key of the schedule
 * currently in force, so schedule changes need no explicit invalidation.
 * Any failure of the table (missing, unreachable) falls back to live totals.
 */
import { createHash } from 'node:crypto';
import { prisma } from './db.js';
import { dutyDayFor } from './duty-day.js';

const TOTALS_DAY_MS = 86400000;
const TOTALS_OFFSET_MS = 21600000;
const TOTALS_KEY_VERSION = 'duty-v1';

const totalsDayKey = (value) => new Date(new Date(value).getTime() + TOTALS_OFFSET_MS).toISOString().slice(0, 10);
const totalsDayStart = (key) => Date.parse(`${key}T00:00:00+06:00`);
const totalsAddDays = (key, days) => totalsDayKey(totalsDayStart(key) + days * TOTALS_DAY_MS);

/** The newest duty date that may be stored: two full Dhaka days before `now`. */
export function storableThrough(now = new Date()) {
  return totalsAddDays(totalsDayKey(now), -2);
}

/**
 * Fingerprint of everything that decides which duty date a session belongs to.
 * Idle crediting is applied at read time to the stored raw seconds, so it is
 * deliberately not part of the key (and callers with different idle policies
 * share rows instead of overwriting each other).
 */
export function scheduleKey(work) {
  const segments = Array.isArray(work?.segments) && work.segments.length ? work.segments : [{ start: work?.officeStart || '09:00', end: work?.officeEnd || '17:00' }];
  return createHash('sha256').update(TOTALS_KEY_VERSION + JSON.stringify(segments.map((s) => [String(s.start), String(s.end)]))).digest('hex').slice(0, 24);
}

function emptyRow() {
  return { activeSeconds: 0, idleSeconds: 0, sessionCount: 0, completedActive: 0, open: false };
}

/**
 * The single bucketing path shared by live reads and stored fills. `completed`
 * means finished and not ending in the future; open days are never stored.
 */
export function bucketSessions(sessions, work, now = new Date()) {
  const nowMs = new Date(now).getTime();
  const days = new Map();
  for (const session of sessions) {
    const date = dutyDayFor(session.startedAt, work);
    if (!days.has(date)) days.set(date, emptyRow());
    const row = days.get(date);
    row.activeSeconds += session.activeSeconds;
    row.idleSeconds += session.idleSeconds;
    row.sessionCount += 1;
    if (session.endedAt && new Date(session.endedAt).getTime() <= nowMs) row.completedActive += session.activeSeconds;
    else row.open = true;
  }
  return days;
}

const same = (a, b) => (a ? new Date(a).getTime() : null) === (b ? new Date(b).getTime() : null);

/**
 * Per-user duty-date totals for duty dates in [from, to] (YYYY-MM-DD).
 *
 * users: [{ id, work }]. Returns Map(userId -> Map(dutyDate -> row)) where row is
 * { activeSeconds, idleSeconds, sessionCount, completedActive }. Dates without
 * sessions may be absent. `liveUntil` bounds the start time of live sessions
 * (the team list ignores sessions starting in the future); `fill: false` reads
 * without writing.
 */
export async function dutyTotals({ users, from, to, now = new Date(), liveUntil = null, fill = true, db = prisma }) {
  const through = storableThrough(now);
  const last = to || totalsDayKey(now);
  const result = new Map(users.map((user) => [user.id, new Map()]));
  const keys = new Map(users.map((user) => [user.id, scheduleKey(user.work)]));
  const storedLast = last < through ? last : through;
  const missing = new Map(); // userId -> [dates]
  let storageOk = false;

  if (from <= storedLast && users.length) {
    const wanted = new Map(users.map((user) => [user.id, []]));
    for (let date = from; date <= storedLast; date = totalsAddDays(date, 1)) for (const list of wanted.values()) list.push(date);
    const found = new Map(users.map((user) => [user.id, new Set()]));
    try {
      const rows = await db.dailyTotal.findMany({
        where: { userId: { in: users.map((user) => user.id) }, dutyDate: { gte: from, lte: storedLast } },
        select: { userId: true, dutyDate: true, activeSeconds: true, idleSeconds: true, sessionCount: true, scheduleKey: true },
      });
      storageOk = true;
      for (const row of rows) {
        if (row.scheduleKey !== keys.get(row.userId)) continue;
        result.get(row.userId)?.set(row.dutyDate, { activeSeconds: row.activeSeconds, idleSeconds: row.idleSeconds, sessionCount: row.sessionCount, completedActive: row.activeSeconds });
        found.get(row.userId)?.add(row.dutyDate);
      }
    } catch { storageOk = false; }
    for (const user of users) {
      const dates = wanted.get(user.id).filter((date) => !found.get(user.id).has(date));
      if (dates.length) missing.set(user.id, dates);
    }
  }

  // Compute closed-range days that are not stored (or when storage is down).
  if (missing.size) {
    const windows = [];
    const spans = new Map();
    for (const [userId, dates] of missing) {
      const startedAt = { gte: new Date(totalsDayStart(dates[0])), lt: new Date(totalsDayStart(dates[dates.length - 1]) + 2 * TOTALS_DAY_MS) };
      spans.set(userId, startedAt);
      windows.push({ userId, startedAt });
    }
    const fetched = await db.workSession.findMany({
      where: { OR: windows },
      select: { id: true, userId: true, startedAt: true, endedAt: true, activeSeconds: true, idleSeconds: true, updatedAt: true },
    });
    const byUser = new Map();
    for (const session of fetched) {
      const span = spans.get(session.userId);
      if (!span || session.startedAt < span.gte || session.startedAt >= span.lt) continue;
      if (!byUser.has(session.userId)) byUser.set(session.userId, []);
      byUser.get(session.userId).push(session);
    }
    const writes = [];
    for (const user of users) {
      const dates = missing.get(user.id);
      if (!dates) continue;
      const buckets = bucketSessions(byUser.get(user.id) || [], user.work, now);
      for (const date of dates) {
        const row = buckets.get(date) || emptyRow();
        result.get(user.id).set(date, { activeSeconds: row.activeSeconds, idleSeconds: row.idleSeconds, sessionCount: row.sessionCount, completedActive: row.completedActive });
        if (!row.open) writes.push({ userId: user.id, dutyDate: date, activeSeconds: row.activeSeconds, idleSeconds: row.idleSeconds, sessionCount: row.sessionCount, scheduleKey: keys.get(user.id) });
      }
    }
    if (fill && storageOk && writes.length) await storeRows({ db, writes, fetched, byUser, spans });
  }

  // Dates after the storable horizon are always live.
  if (last > through) {
    const liveFrom = from > totalsAddDays(through, 1) ? from : totalsAddDays(through, 1);
    const startedAt = { gte: new Date(totalsDayStart(liveFrom)), ...(liveUntil ? { lte: liveUntil } : { lt: new Date(totalsDayStart(last) + 2 * TOTALS_DAY_MS) }) };
    const sessions = users.length ? await db.workSession.findMany({
      where: { userId: { in: users.map((user) => user.id) }, startedAt },
      select: { userId: true, startedAt: true, endedAt: true, activeSeconds: true, idleSeconds: true },
    }) : [];
    const byUser = new Map();
    for (const session of sessions) {
      if (!byUser.has(session.userId)) byUser.set(session.userId, []);
      byUser.get(session.userId).push(session);
    }
    for (const user of users) {
      for (const [date, row] of bucketSessions(byUser.get(user.id) || [], user.work, now)) {
        if (date <= through || date < from || date > last) continue;
        result.get(user.id).set(date, { activeSeconds: row.activeSeconds, idleSeconds: row.idleSeconds, sessionCount: row.sessionCount, completedActive: row.completedActive });
      }
    }
  }
  return result;
}

/**
 * Writes rows, then re-reads an aggregate of the source sessions. A session
 * write that committed between our read and our write (and whose invalidation
 * therefore ran before the rows existed) changes the count, the sums or the
 * newest updatedAt, and the freshly written rows are removed again.
 */
async function storeRows({ db, writes, fetched, byUser, spans }) {
  const users = [...new Set(writes.map((row) => row.userId))];
  const rowsFor = (userId) => writes.filter((row) => row.userId === userId).map((row) => row.dutyDate);
  const drop = (ids) => db.dailyTotal.deleteMany({ where: { OR: ids.map((userId) => ({ userId, dutyDate: { in: rowsFor(userId) } })) } });
  try {
    await db.dailyTotal.deleteMany({ where: { OR: users.map((userId) => ({ userId, dutyDate: { in: rowsFor(userId) } })) } });
    await db.dailyTotal.createMany({ data: writes, skipDuplicates: true });
  } catch {
    try { await drop(users); } catch { /* nothing more can be done */ }
    return;
  }
  try {
    const check = await db.workSession.groupBy({
      by: ['userId'],
      where: { OR: users.map((userId) => ({ userId, startedAt: spans.get(userId) })) },
      _count: { _all: true },
      _max: { updatedAt: true },
      _sum: { activeSeconds: true, idleSeconds: true },
    });
    const now = new Map(check.map((row) => [row.userId, row]));
    const stale = users.filter((userId) => {
      const list = byUser.get(userId) || [];
      const row = now.get(userId);
      const count = row?._count?._all || 0;
      const newest = list.reduce((max, s) => (!max || s.updatedAt > max ? s.updatedAt : max), null);
      return count !== list.length
        || (row?._sum?.activeSeconds || 0) !== list.reduce((n, s) => n + s.activeSeconds, 0)
        || (row?._sum?.idleSeconds || 0) !== list.reduce((n, s) => n + s.idleSeconds, 0)
        || !same(row?._max?.updatedAt, newest);
    });
    if (stale.length) await drop(stale);
  } catch {
    try { await drop(users); } catch { /* nothing more can be done */ }
  }
}

/**
 * Removes the stored rows a session write can affect. A session belongs to its
 * start date or the day before (overnight shift), whatever the schedule, so both
 * are deleted for every start time given (pass old and new when one moves).
 * Call AFTER the session write commits. Dates that are still inside the live
 * horizon cannot have a row, so frequent heartbeats of today's session cost
 * nothing.
 */
export async function invalidateDailyTotals(userId, startedAts, { now = new Date(), db = prisma } = {}) {
  if (!db.dailyTotal) return;
  // One hour of clock-skew margin around midnight.
  const horizon = storableThrough(new Date(new Date(now).getTime() + 3600000));
  const dates = new Set();
  for (const value of startedAts) {
    if (!value) continue;
    const day = totalsDayKey(value);
    const previous = totalsAddDays(day, -1);
    if (previous <= horizon) { dates.add(previous); dates.add(day); }
  }
  if (!dates.size) return;
  try {
    await db.dailyTotal.deleteMany({ where: { userId: String(userId), dutyDate: { in: [...dates] } } });
  } catch (error) {
    if (error?.code === 'P2021' || error?.code === 'P2022') return; // table not migrated: nothing is stored
    throw error;
  }
}
