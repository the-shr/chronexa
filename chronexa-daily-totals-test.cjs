const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm'), { createHash } = require('node:crypto');
const dutyDayFor = require('./desktop/electron/lib/check-ins-core.cjs').dutyDayFor;
const strip = file => fs.readFileSync(__dirname + '/' + file, 'utf8').replace(/^import .*;\r?\n/gm, '').replace(/export (async )?/g, '$1');
const plain = value => JSON.parse(JSON.stringify(value));
const deq = (a, b, m) => assert.deepEqual(plain(a), plain(b), m);

// ---- Clock: 2026-12-05 12:00 in Dhaka. Storable duty dates end 2026-12-03. ----
const RealDate = Date, fixed = RealDate.parse('2026-12-05T06:00:00Z');
class Clock extends RealDate { constructor(...a) { super(...(a.length ? a : [fixed])); } static now() { return fixed; } }
const NOW = new Clock();
const at = iso => new RealDate(iso);

// ---- Fake database ----
const DAY_WORK = { segments: [{ start: '09:00', end: '17:00' }], dailyTargetHours: 8, workDays: '1,2,3,4,5' };
const NIGHT_WORK = { segments: [{ start: '22:00', end: '06:00' }], dailyTargetHours: 8, workDays: '1,2,3,4,5' };
let tick = 0;
function makeDb({ storage = 'ok' } = {}) {
  const db = { sessions: [], totals: new Map(), calls: { findMany: 0, groupBy: 0, deleteMany: 0, createMany: 0, totalsFind: 0 }, afterCreate: null };
  const match = (row, where) => {
    if (!where) return true;
    if (where.OR) return where.OR.some(c => match(row, c));
    if (where.userId !== undefined) { if (where.userId?.in ? !where.userId.in.includes(row.userId) : where.userId !== row.userId) return false; }
    if (where.id !== undefined && where.id !== row.id) return false;
    const t = where.startedAt;
    if (t && ((t.gte && row.startedAt < t.gte) || (t.lt && row.startedAt >= t.lt) || (t.lte && row.startedAt > t.lte))) return false;
    if (where.endedAt === null && row.endedAt !== null) return false;
    return true;
  };
  const pick = (row, select) => select ? Object.fromEntries(Object.keys(select).map(k => [k, row[k]])) : { ...row };
  db.workSession = {
    findMany: async ({ where, select, orderBy }) => { db.calls.findMany++; return db.sessions.filter(r => match(r, where)).sort((x, y) => orderBy ? y.startedAt - x.startedAt : 0).map(r => pick(r, select)); },
    findUnique: async ({ where }) => { const r = db.sessions.find(x => x.id === where.id); return r ? { ...r } : null; },
    groupBy: async ({ where }) => {
      db.calls.groupBy++;
      const out = new Map();
      for (const r of db.sessions.filter(x => match(x, where))) {
        const g = out.get(r.userId) || { userId: r.userId, _count: { _all: 0 }, _max: { updatedAt: null }, _sum: { activeSeconds: 0, idleSeconds: 0 } };
        g._count._all++; g._sum.activeSeconds += r.activeSeconds; g._sum.idleSeconds += r.idleSeconds;
        if (!g._max.updatedAt || r.updatedAt > g._max.updatedAt) g._max.updatedAt = r.updatedAt;
        out.set(r.userId, g);
      }
      return [...out.values()];
    },
    aggregate: async ({ where }) => { const list = db.sessions.filter(r => match(r, where)); return { _count: { _all: list.length }, _max: { updatedAt: list.reduce((m, r) => !m || r.updatedAt > m ? r.updatedAt : m, null) }, _sum: { activeSeconds: list.reduce((s, r) => s + r.activeSeconds, 0), idleSeconds: list.reduce((s, r) => s + r.idleSeconds, 0) } }; },
    upsert: async ({ where, create, update }) => {
      let row = db.sessions.find(r => r.id === where.id);
      if (row) Object.assign(row, update, { updatedAt: new RealDate(fixed + (++tick)) });
      else { row = { id: where.id, mirrorHash: null, ...create, updatedAt: new RealDate(fixed + (++tick)) }; db.sessions.push(row); }
      return { ...row };
    },
    update: async ({ where, data }) => { const row = db.sessions.find(r => r.id === where.id); Object.assign(row, data); return { ...row }; },
  };
  const broken = () => { if (storage === 'missing') throw Object.assign(new Error('The table does not exist'), { code: 'P2021' }); if (storage === 'down') throw Object.assign(new Error('Connection lost'), { code: 'P1001' }); };
  if (storage !== 'absent') db.dailyTotal = {
    findMany: async ({ where }) => { db.calls.totalsFind++; broken(); return [...db.totals.values()].filter(r => where.userId.in.includes(r.userId) && r.dutyDate >= where.dutyDate.gte && r.dutyDate <= where.dutyDate.lte).map(r => ({ ...r })); },
    deleteMany: async ({ where }) => {
      db.calls.deleteMany++; broken();
      const clauses = where.OR || [where];
      for (const [key, r] of db.totals) if (clauses.some(c => c.userId === r.userId && c.dutyDate.in.includes(r.dutyDate))) db.totals.delete(key);
    },
    createMany: async ({ data, skipDuplicates }) => {
      db.calls.createMany++; broken();
      for (const r of data) { const key = r.userId + '|' + r.dutyDate; if (db.totals.has(key)) { assert.ok(skipDuplicates); continue; } db.totals.set(key, { ...r, computedAt: NOW }); }
      if (db.afterCreate) { const hook = db.afterCreate; db.afterCreate = null; hook(); }
    },
  };
  return db;
}
const session = (id, userId, start, end, active, idle = 0) => ({ id, userId, deviceId: null, taskId: null, externalTaskId: null, startedAt: at(start), endedAt: end ? at(end) : null, activeSeconds: active, idleSeconds: idle, taskNote: '', stopReason: null, screenshotCount: 0, mirrorHash: null, updatedAt: new RealDate(fixed - 1e9 + (++tick)) });
function seed(db) {
  tick = 0;
  db.sessions.push(
    // u1 day shift
    session('s1', 'u1', '2026-11-25T04:00:00Z', '2026-11-25T08:00:00Z', 14000, 400),
    session('s2', 'u1', '2026-11-26T04:00:00Z', '2026-11-26T05:00:00Z', 3500, 100),
    session('s3', 'u1', '2026-11-26T09:00:00Z', '2026-11-26T10:00:00Z', 3000, 600),   // idle-heavy
    session('s4', 'u1', '2026-11-30T04:00:00Z', '2026-11-30T09:00:00Z', 17000, 0),
    session('s5', 'u1', '2026-12-01T04:00:00Z', null, 900, 0),                           // still open on a closed date
    session('s6', 'u1', '2026-12-02T04:00:00Z', '2026-12-02T06:00:00Z', 7000, 50),
    session('s7', 'u1', '2026-12-05T03:00:00Z', null, 1200, 30),                         // today, open
    session('s8', 'u1', '2026-12-04T04:00:00Z', '2026-12-04T05:00:00Z', 3000, 0),       // yesterday: inside the live horizon
    // u2 overnight 22:00-06:00 (Dhaka)
    session('n1', 'u2', '2026-11-29T16:00:00Z', '2026-11-29T20:00:00Z', 14000, 200),    // 22:00 Nov 29 .. 02:00 Nov 30 -> duty Nov 29
    session('n2', 'u2', '2026-11-29T21:00:00Z', '2026-11-30T00:00:00Z', 10000, 100),    // 03:00..06:00 Nov 30 -> duty Nov 29 (after midnight)
    session('n3', 'u2', '2026-12-02T16:30:00Z', '2026-12-02T22:00:00Z', 19000, 300),    // 22:30 Dec 2 .. 04:00 Dec 3 -> duty Dec 2
    session('n4', 'u2', '2026-12-04T17:00:00Z', null, 600, 0),                           // tonight, open
  );
}
const users = [{ id: 'u1', work: DAY_WORK }, { id: 'u2', work: NIGHT_WORK }];

// Reference: the live computation, straight over every session, no storage involved.
function reference(db, list, from, to) {
  const out = new Map();
  for (const user of list) {
    const days = new Map();
    for (const s of db.sessions.filter(x => x.userId === user.id && x.startedAt <= NOW)) {
      const date = dutyDayFor(s.startedAt, user.work);
      if (date < from || date > to) continue;
      const d = days.get(date) || { activeSeconds: 0, idleSeconds: 0, sessionCount: 0, completedActive: 0 };
      d.activeSeconds += s.activeSeconds; d.idleSeconds += s.idleSeconds; d.sessionCount++;
      if (s.endedAt && s.endedAt <= NOW) d.completedActive += s.activeSeconds;
      days.set(date, d);
    }
    out.set(user.id, days);
  }
  return out;
}
const nonEmpty = map => Object.fromEntries([...map].map(([u, days]) => [u, Object.fromEntries([...days].filter(([, r]) => r.sessionCount > 0).sort())]));

// ---- Production code loaded through vm ----
const base = { Date: Clock, URL, Headers, Response, createHash, console, dutyDayFor };
function bind(db, extra = {}) {
  const source = strip('server/src/lib/daily-totals.js') + '\n' + strip('server/src/lib/session-ingest.js') + '\n' + strip('server/src/lib/overview.js').replace("const { fetchTasks } = await import('./bmos.js');", '');
  const sandbox = { module: { exports: {} }, ...base, prisma: db, syncTaskSession: async () => ({ ok: true }), effectivePolicy: async () => ({ version: 'v1', idle: { countIdleAsWork: true }, work: DAY_WORK }), fetchTasks: async () => [], ...extra };
  vm.runInNewContext(source + '\nmodule.exports = { dutyTotals, invalidateDailyTotals, scheduleKey, storableThrough, ingestSession, employeeDetail };', sandbox);
  return sandbox.module.exports;
}
const device = userId => ({ id: 'dev-' + userId, userId, user: { email: userId + '@example.test' } });
const stored = db => [...db.totals.values()].map(r => r.userId + '|' + r.dutyDate).sort();
const FROM = '2026-11-20', TO = '2026-12-05';

(async () => {
  // 1. Stored == live: day shift, overnight shift, idle seconds, open session on a closed date, today.
  {
    const db = makeDb(); seed(db); const api = bind(db);
    assert.equal(api.storableThrough(NOW), '2026-12-03');
    const first = await api.dutyTotals({ users, from: FROM, to: TO, now: NOW });
    deq(nonEmpty(first), nonEmpty(reference(db, users, FROM, TO)), 'Fill path equals live computation');
    const keys = stored(db);
    assert.ok(keys.includes('u1|2026-11-25') && keys.includes('u1|2026-11-26') && keys.includes('u2|2026-11-29') && keys.includes('u2|2026-12-02'));
    assert.ok(keys.includes('u1|2026-11-27'), 'Closed days without sessions are stored as zero rows');
    assert.ok(!keys.includes('u1|2026-12-01'), 'A closed date holding an open session is never stored');
    assert.ok(keys.every(k => k.split('|')[1] <= '2026-12-03'), 'Nothing after the storable horizon (today, yesterday, overnight grace) is stored');
    assert.ok(!keys.includes('u1|2026-12-05') && !keys.includes('u2|2026-12-04') && !keys.includes('u2|2026-12-05'));
    const r1 = db.totals.get('u2|2026-11-29'); assert.equal(r1.sessionCount, 2, 'After-midnight session is credited to the shift start date'); assert.equal(r1.activeSeconds, 24000);
    assert.equal(r1.scheduleKey, api.scheduleKey(NIGHT_WORK));
    // Second read: identical numbers, and the closed days no longer scan sessions.
    const before = db.calls.findMany;
    const second = await api.dutyTotals({ users, from: FROM, to: TO, now: NOW });
    deq(nonEmpty(second), nonEmpty(reference(db, users, FROM, TO)), 'Stored read equals live computation');
    assert.ok(db.calls.findMany - before <= 2, 'Only the open day and the live horizon are scanned');
    // Narrow read of closed history only: no session query at all.
    const quiet = db.calls.findMany;
    deq(nonEmpty(await api.dutyTotals({ users: [users[0]], from: '2026-11-25', to: '2026-11-30', now: NOW })), nonEmpty(reference(db, [users[0]], '2026-11-25', '2026-11-30')));
    assert.equal(db.calls.findMany, quiet, 'A fully stored closed range reads zero sessions');

    // 2. Every write path invalidates old AND new duty dates (writes go through the real ingest, single and batch).
    const day = async (userId, d) => nonEmpty(await api.dutyTotals({ users: users.filter(u => u.id === userId), from: d, to: d, now: NOW }));
    // 2a. Negative control: a silent edit that bypasses ingest is exactly what invalidation exists to catch.
    db.sessions.find(s => s.id === 's1').activeSeconds = 1; // bypass
    assert.equal((await day('u1', '2026-11-25')).u1['2026-11-25'].activeSeconds, 14000, 'Control: without invalidation a stored row is stale');
    db.sessions.find(s => s.id === 's1').activeSeconds = 14000;
    // 2b. Counter update (same date).
    let res = await api.ingestSession(device('u1'), { id: 's1', startedAt: '2026-11-25T04:00:00Z', endedAt: '2026-11-25T08:00:00Z', activeSeconds: 15000, idleSeconds: 400 });
    assert.equal(res.status, 200); assert.ok(!stored(db).includes('u1|2026-11-25'));
    assert.equal((await day('u1', '2026-11-25')).u1['2026-11-25'].activeSeconds, 15000);
    // 2c. Moving startedAt from Nov 26 to Nov 28: old and new dates both recomputed.
    await api.dutyTotals({ users, from: FROM, to: TO, now: NOW });
    assert.ok(stored(db).includes('u1|2026-11-26') && stored(db).includes('u1|2026-11-28'));
    await api.ingestSession(device('u1'), { id: 's2', startedAt: '2026-11-28T04:00:00Z', endedAt: '2026-11-28T05:00:00Z', activeSeconds: 3500, idleSeconds: 100 });
    assert.ok(!stored(db).includes('u1|2026-11-26'), 'Old duty date dropped'); assert.ok(!stored(db).includes('u1|2026-11-28'), 'New duty date dropped');
    deq(nonEmpty(await api.dutyTotals({ users, from: FROM, to: TO, now: NOW })), nonEmpty(reference(db, users, FROM, TO)), 'After a move both dates match live');
    // 2d. New (offline-uploaded) session for an old closed day.
    await api.dutyTotals({ users, from: FROM, to: TO, now: NOW });
    await api.ingestSession(device('u1'), { id: 'late', startedAt: '2026-11-22T04:00:00Z', endedAt: '2026-11-22T05:00:00Z', activeSeconds: 777, idleSeconds: 7 });
    assert.ok(!stored(db).includes('u1|2026-11-22'));
    deq(nonEmpty(await api.dutyTotals({ users, from: FROM, to: TO, now: NOW })), nonEmpty(reference(db, users, FROM, TO)));
    // 2e. Overnight correction: an after-midnight session belongs to the previous date; the previous calendar day is invalidated too.
    await api.dutyTotals({ users, from: FROM, to: TO, now: NOW });
    assert.ok(stored(db).includes('u2|2026-11-29'));
    await api.ingestSession(device('u2'), { id: 'n2', startedAt: '2026-11-29T21:00:00Z', endedAt: '2026-11-30T00:00:00Z', activeSeconds: 9000, idleSeconds: 100 });
    assert.ok(!stored(db).includes('u2|2026-11-29'));
    deq(nonEmpty(await api.dutyTotals({ users, from: FROM, to: TO, now: NOW })), nonEmpty(reference(db, users, FROM, TO)));
    assert.equal(db.totals.get('u2|2026-11-29').activeSeconds, 23000);
    // 2f. Idle-credit correction (idleSeconds only).
    await api.ingestSession(device('u1'), { id: 's3', startedAt: '2026-11-26T09:00:00Z', endedAt: '2026-11-26T10:00:00Z', activeSeconds: 3000, idleSeconds: 60 });
    assert.ok(!stored(db).includes('u1|2026-11-26'));
    deq(nonEmpty(await api.dutyTotals({ users, from: FROM, to: TO, now: NOW })), nonEmpty(reference(db, users, FROM, TO)));
    // 2g. Batch route goes through the same ingest.
    const batch = vm.runInNewContext(strip('server/src/app/api/agent/sessions/batch/route.js') + '\nPOST', { Response, deviceFromRequest: async () => device('u1'), ingestSession: api.ingestSession });
    await api.dutyTotals({ users, from: FROM, to: TO, now: NOW });
    assert.ok(stored(db).includes('u1|2026-11-30'));
    const batchRes = await batch({ json: async () => ({ sessions: [{ id: 's4', startedAt: '2026-11-30T04:00:00Z', endedAt: '2026-11-30T09:00:00Z', activeSeconds: 100, idleSeconds: 0 }] }) });
    assert.equal(batchRes.status, 200); assert.ok(!stored(db).includes('u1|2026-11-30'), 'Batch upload invalidates');
    // 2h. An identical retry is a no-op write but still invalidates (heals a previously failed invalidation).
    await api.dutyTotals({ users, from: FROM, to: TO, now: NOW });
    assert.ok(stored(db).includes('u1|2026-11-30'));
    await api.ingestSession(device('u1'), { id: 's4', startedAt: '2026-11-30T04:00:00Z', endedAt: '2026-11-30T09:00:00Z', activeSeconds: 100, idleSeconds: 0 });
    assert.ok(!stored(db).includes('u1|2026-11-30'));
    // 2i. Ownership rejection writes nothing and invalidates nothing.
    await api.dutyTotals({ users, from: FROM, to: TO, now: NOW });
    const n = stored(db).length;
    assert.equal((await api.ingestSession(device('u2'), { id: 's4', startedAt: '2026-11-30T04:00:00Z', activeSeconds: 5 })).status, 403);
    assert.equal(stored(db).length, n);
    // 2j. Heartbeats of a session that is inside the live horizon never touch the table.
    const dm = db.calls.deleteMany;
    await api.ingestSession(device('u1'), { id: 's7', startedAt: '2026-12-05T03:00:00Z', activeSeconds: 1300, idleSeconds: 30 });
    assert.equal(db.calls.deleteMany, dm, 'Hot-path heartbeats do not issue deletes');
    deq(nonEmpty(await api.dutyTotals({ users, from: FROM, to: TO, now: NOW })), nonEmpty(reference(db, users, FROM, TO)));

    // 3. Schedule change invalidates through scheduleKey: the night-shift user moves to a day schedule.
    await api.dutyTotals({ users, from: FROM, to: TO, now: NOW });
    const changed = [users[0], { id: 'u2', work: DAY_WORK }];
    assert.notEqual(api.scheduleKey(NIGHT_WORK), api.scheduleKey(DAY_WORK));
    assert.equal(api.scheduleKey({ officeStart: '09:00', officeEnd: '17:00' }), api.scheduleKey(DAY_WORK), 'Legacy office hours and the equivalent segment share a key');
    const afterChange = await api.dutyTotals({ users: changed, from: FROM, to: TO, now: NOW });
    deq(nonEmpty(afterChange), nonEmpty(reference(db, changed, FROM, TO)), 'Old-key rows are ignored after a schedule change');
    assert.equal(db.totals.get('u2|2026-11-29').scheduleKey, api.scheduleKey(DAY_WORK), 'Rows are rewritten under the new key');
    assert.notEqual(db.totals.get('u2|2026-11-29').sessionCount, 2);
    // ...and back again.
    deq(nonEmpty(await api.dutyTotals({ users, from: FROM, to: TO, now: NOW })), nonEmpty(reference(db, users, FROM, TO)));
    assert.equal(db.totals.get('u2|2026-11-29').scheduleKey, api.scheduleKey(NIGHT_WORK));

    // 4. Concurrent write during a fill: the session changes after we read it and its invalidation ran before our rows existed.
    db.totals.clear();
    db.afterCreate = () => { const s = db.sessions.find(x => x.id === 's6'); s.activeSeconds += 5; s.updatedAt = new RealDate(fixed + (++tick)); };
    const racy = await api.dutyTotals({ users: [users[0]], from: '2026-11-25', to: '2026-12-03', now: NOW });
    assert.ok(!stored(db).includes('u1|2026-12-02'), 'Verification removes rows computed from data that changed during the fill');
    assert.ok(db.calls.groupBy > 0);
    assert.equal(racy.get('u1').get('2026-12-02').activeSeconds, 7000, 'The returned snapshot is the pre-write live value');
    deq(nonEmpty(await api.dutyTotals({ users: [users[0]], from: '2026-11-25', to: '2026-12-03', now: NOW })), nonEmpty(reference(db, [users[0]], '2026-11-25', '2026-12-03')));
  }

  // 5. Table missing / unavailable / client not regenerated: live fallback, endpoint never breaks.
  for (const storage of ['missing', 'down', 'absent']) {
    const db = makeDb({ storage }); seed(db); const api = bind(db);
    deq(nonEmpty(await api.dutyTotals({ users, from: FROM, to: TO, now: NOW })), nonEmpty(reference(db, users, FROM, TO)), `Fallback when storage is ${storage}`);
    assert.equal(db.totals.size, 0);
    if (storage !== 'down') assert.equal((await api.ingestSession(device('u1'), { id: 'x', startedAt: '2026-11-22T04:00:00Z', endedAt: '2026-11-22T05:00:00Z', activeSeconds: 5 })).status, 200, `Ingest still works when storage is ${storage}`);
    else await assert.rejects(api.ingestSession(device('u1'), { id: 'x', startedAt: '2026-11-22T04:00:00Z', endedAt: '2026-11-22T05:00:00Z', activeSeconds: 5 }), /Connection lost/, 'An unexplained invalidation failure is not swallowed (the device retries)');
  }
  // Failure while writing rows leaves nothing behind and still answers.
  {
    const db = makeDb(); seed(db); const api = bind(db);
    db.dailyTotal.createMany = async () => { throw new Error('write failed'); };
    deq(nonEmpty(await api.dutyTotals({ users, from: FROM, to: TO, now: NOW })), nonEmpty(reference(db, users, FROM, TO)));
  }

  // 6. employeeDetail month summary: same payload with and without stored rows; legacy payload unchanged.
  {
    const withDb = makeDb(); seed(withDb); const noDb = makeDb({ storage: 'absent' }); seed(noDb);
    const a = bind(withDb), b = bind(noDb);
    const user = { id: 'u1', name: 'U', email: 'u1@example.test', role: 'employee', active: true, avatarPath: null, createdAt: at('2026-01-01T00:00:00Z') };
    withDb.user = noDb.user = { findUnique: async () => user };
    const live = await b.employeeDetail('u1', { month: '2026-11', summary: true });
    const cold = await a.employeeDetail('u1', { month: '2026-11', summary: true });
    const warm = await a.employeeDetail('u1', { month: '2026-11', summary: true });
    deq(cold, live); deq(warm, live);
    assert.ok(withDb.totals.size > 0);
    const reads = withDb.calls.findMany; await a.employeeDetail('u1', { month: '2026-11', summary: true });
    assert.equal(withDb.calls.findMany, reads, 'A past month is served from stored totals without reading sessions');
    deq(Object.keys(live), ['timeZone', 'month', 'countIdleAsWork', 'dailyTargetHours', 'workDays', 'daily', 'totals', 'user', 'revision', 'sessionsPaged', 'sessions', 'tasks', 'screenshots', 'devices']);
    deq(Object.keys(live.daily[0]), ['date', 'activeSeconds', 'idleSeconds', 'workSeconds', 'sessionCount']);
    deq(Object.keys(live.totals), ['activeSeconds', 'idleSeconds', 'workSeconds', 'sessions']);
    const legacy = await a.employeeDetail('u1', { month: '2026-11' });
    deq(legacy.totals, live.totals); deq(legacy.daily.map(({ date, activeSeconds, idleSeconds, workSeconds }) => ({ date, activeSeconds, idleSeconds, workSeconds })), live.daily.map(({ date, activeSeconds, idleSeconds, workSeconds }) => ({ date, activeSeconds, idleSeconds, workSeconds })));
    assert.ok(legacy.daily.every(d => Array.isArray(d.sessionIds))); assert.equal(legacy.sessions.length, legacy.totals.sessions);
    // The current month mixes stored closed days with live recent days.
    const decLive = await b.employeeDetail('u1', { month: '2026-12', summary: true });
    deq(await a.employeeDetail('u1', { month: '2026-12', summary: true }), decLive);
    deq(await a.employeeDetail('u1', { month: '2026-12', summary: true }), decLive);
    assert.equal(decLive.daily.find(d => d.date === '2026-12-05').sessionCount, 1, 'Today is computed live');
    // A correction through ingest changes the next summary.
    await a.ingestSession(device('u1'), { id: 's4', startedAt: '2026-11-30T04:00:00Z', endedAt: '2026-11-30T09:00:00Z', activeSeconds: 123, idleSeconds: 0 });
    assert.equal((await a.employeeDetail('u1', { month: '2026-11', summary: true })).daily.find(d => d.date === '2026-11-30').activeSeconds, 123);
  }

  // 7. Team list route: identical response with stored rows, without them, and after a correction.
  {
    const routeSource = strip('server/src/app/api/agent/admin/employees/route.js') + '\n' + strip('server/src/lib/employee-ranking.js');
    const build = db => {
      const people = [{ id: 'u1', name: 'A', email: 'u1@example.test', role: 'employee', active: true, avatarPath: null, createdAt: at('2026-01-01T00:00:00Z'), overrides: null, source: 'local', externalId: null, devices: [] }, { id: 'u2', name: 'B', email: 'u2@example.test', role: 'employee', active: true, avatarPath: null, createdAt: at('2026-01-01T00:00:00Z'), overrides: { workSegments: NIGHT_WORK.segments }, source: 'local', externalId: null, devices: [] }];
      const api = bind(db);
      const sandbox = { module: { exports: {} }, ...base, prisma: Object.assign(Object.create(db), { user: { findMany: async () => people } }), trackingDeviceFromRequest: async () => ({ user: { email: 'admin@example.test' } }), trackingUserScope: async () => null,
        fetchTeamProfiles: async () => [], syncTeamProfiles: async () => {}, getPolicy: async () => ({ weeklyTargetHours: 40, dailyTargetHours: 8, workDays: '1,2,3,4,5', officeStart: '09:00', officeEnd: '17:00' }) };
      vm.runInNewContext(strip('server/src/lib/daily-totals.js') + '\n' + routeSource.replace("const { startOfDay } = {};", '') + '\nmodule.exports = { GET };', { ...sandbox, startOfDay: (offset, from) => new RealDate(RealDate.parse(new RealDate(new RealDate(from).getTime() + 21600000).toISOString().slice(0, 10) + 'T00:00:00+06:00') + offset * 86400000) });
      return { GET: sandbox.module.exports.GET, api };
    };
    const get = async (r, period) => (await r.GET(new Request('https://x.test/api/agent/admin/employees?period=' + period))).json();
    const withDb = makeDb(); seed(withDb); const noDb = makeDb({ storage: 'absent' }); seed(noDb);
    const a = build(withDb), b = build(noDb);
    for (const period of ['month', 'week']) {
      const live = await get(b, period);
      deq(await get(a, period), live); deq(await get(a, period), live, 'Second (stored) read identical');
      assert.ok(live.users.every(u => ['periodActive', 'todayActive', 'todayIdle', 'weekCompletedActive', 'currentTask', 'rank', 'weekRank', 'periodTargetHours'].every(k => k in u)));
    }
    assert.ok(withDb.totals.size > 0);
    const month = await get(a, 'month');
    // Expected values straight from the sessions: completed active time of duty dates in the month / this week (Mon Nov 30 onwards).
    const ref = reference(withDb, users, '2026-12-01', TO);
    const expectMonth = id => [...ref.get(id).values()].reduce((s, r) => s + r.completedActive, 0);
    assert.equal(month.users.find(u => u.id === 'u1').periodActive, expectMonth('u1'));
    assert.equal(month.users.find(u => u.id === 'u2').periodActive, expectMonth('u2'));
    assert.equal(month.users.find(u => u.id === 'u1').todayActive, 1200, 'Today stays live, including its open session');
    assert.equal(month.users.find(u => u.id === 'u2').todayActive, 0, 'Last nights open shift is yesterday duty date, matching the live rule');
    // Correction then re-read.
    await a.api.ingestSession(device('u1'), { id: 's6', startedAt: '2026-12-02T04:00:00Z', endedAt: '2026-12-02T06:00:00Z', activeSeconds: 1, idleSeconds: 50 });
    noDb.sessions.find(s => s.id === 's6').activeSeconds = 1; noDb.sessions.find(s => s.id === 's6').idleSeconds = 50;
    deq(await get(a, 'month'), await get(b, 'month'));
  }
  console.log('PASS: stored daily totals equal live for day, overnight, idle and corrected sessions; ingest invalidates old and new duty dates; schedule key, open/today exclusion, concurrent-write verification, table-missing fallback and unchanged response shapes');
})().catch(error => { console.error(error); process.exitCode = 1; });
