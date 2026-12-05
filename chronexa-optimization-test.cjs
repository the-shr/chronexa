const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8');
const plain = file => read(file).replace(/^import .*;\r?$/gm, '').replace(/export /g, '');
function load(file, mocks, globals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(read(file), { module, exports: module.exports, console, Date, structuredClone,
    require: name => name in mocks ? mocks[name] : require(name.startsWith('.') ? path.resolve(__dirname, path.dirname(file), name) : name), ...globals });
  return module.exports;
}
let now = Date.parse('2026-12-04T06:00:00Z');
class Clock extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } }
async function trackerTests() {
  let mono = 0, finishCapture;
  const rows = new Map(), queue = [], removed = [];
  const cfg = { work: { officeStart: '09:00', officeEnd: '17:00' }, idle: { enabled: false, countIdleAsWork: false }, screenshots: { enabled: false, intervalMinutes: 10 } };
  const tracker = load('desktop/electron/lib/tracker.js', {
    electron: { powerMonitor: { getSystemIdleTime: () => 0 } }, 'node:perf_hooks': { performance: { now: () => mono } },
    './settings': { get: () => cfg }, './update-policy': { assertAllowed() {} }, './log': { info() {}, warn() {} },
    // The day-boundary check must read the same fake clock, or the test fails on any other real date.
    './workday': load('desktop/electron/lib/workday.js', {}, { Date: Clock }),
    './db': { upsertSession: row => rows.set(row.id, { ...row }), getSession: id => rows.get(id), enqueue: item => queue.push(item), flushTracking() {}, addScreenshots() {}, totalsOnDay: () => ({ activeSeconds: 0, idleSeconds: 0 }) },
    './screenshots': { capture: () => new Promise(resolve => { finishCapture = resolve; }), remove: row => removed.push(row.id) },
  }, { Date: Clock, setInterval: () => 1, clearInterval() {} });
  tracker.start(); const first = tracker.session.id;
  mono += 5000; now += 5000; tracker.tick();
  assert.equal(tracker.session.activeSeconds, 5, 'Delayed active callbacks preserve elapsed seconds');
  mono += 200; tracker.tick(); assert.equal(tracker.session.activeSeconds, 5, 'Subsecond callbacks cannot double-credit');
  const shot = tracker.captureNow(); tracker.pause(); tracker.start(); const second = tracker.session.id;
  finishCapture([{ id: 'shot', sessionId: first }]); await shot;
  assert.equal(rows.get(first).screenshotCount, 1);
  assert.equal(tracker.session.screenshotCount, 0, 'A prior capture cannot modify the new session');
  assert.ok(queue.some(item => item.type === 'screenshot' && item.payload.id === 'shot'));
  const another = tracker.captureNow(); tracker.pause(); finishCapture([{ id: 'shot-2', sessionId: second }]); await another;
  assert.equal(rows.get(second).screenshotCount, 1, 'Pause during capture still saves and queues it');
  assert.equal(tracker.activitySamples.total, 0, 'Activity counters have constant space');
  tracker.start(); const stale = tracker.captureNow(); tracker.captureEpoch++;
  finishCapture([{ id: 'stale-account' }]); await stale;
  assert.deepEqual(removed, ['stale-account']);
  assert.equal(queue.some(item => item.payload.id === 'stale-account'), false, 'Account changes discard an in-flight capture');
  console.log('PASS: monotonic elapsed time, subsecond ticks, paused/new-session capture completion and bounded activity state');
}
async function queueTests() {
  let rows = [{ id: 'task:one', type: 'task', payload: { id: 'one' }, attempts: 8 }], tries = 0;
  const sync = load('desktop/electron/lib/sync.js', {
    './settings': { get: () => ({ sync: { enabled: true, serverUrl: 'https://test.invalid' } }) },
    './auth': { get: () => ({ token: 'one' }), isSignedIn: () => true }, './update-policy': { snapshot: () => ({ blocked: false }) },
    './recorder': {}, './log': { warn() {}, error() {} },
    './db': { peekOutbox: () => rows, listSessions: () => [], dropOutbox: items => { const ids = new Set(items.map(item => typeof item === 'string' ? item : item.id)); rows = rows.filter(row => !ids.has(row.id)); }, bumpAttempts: ids => { for (const row of rows) if (ids.includes(row.id)) row.attempts++; } },
  }, { Date: Clock });
  sync.pushTask = async () => { tries++; throw new Error('fetch failed'); };
  await sync.run(); assert.equal(rows.length, 1, 'Retry exhaustion never deletes a task completion');
  await sync.run(); assert.equal(tries, 1, 'Outage backoff stops the next request');
  now += 100000; sync.pushTask = async () => { tries++; }; await sync.run(); assert.equal(rows.length, 0);
  rows = [...Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, type: 'session', payload: {}, attempts: 0 })), { id: 'image', type: 'screenshot', payload: { id: 'image' }, attempts: 0 }];
  sync.pushSessions = async () => null;
  let media = 0; sync.pushSession = async () => {}; sync.pushScreenshot = async () => { media++; }; await sync.run(); assert.equal(media, 1, 'Sessions cannot starve ready media');
  console.log('PASS: durable task retries, outage backoff, recovery and fair media scheduling');
}
async function releaseTests() {
  let calls = 0;
  const get = vm.runInNewContext(plain('server/src/lib/android-release.js') + '\ngetAndroidRelease', { Date: Clock, AbortSignal, validVersion: () => true, isOlderVersion: () => false, fetch: async () => { calls++; return { ok: false, status: 503 }; } });
  await Promise.all(Array.from({ length: 20 }, get));
  for (let i = 0; i < 20; i++) await get();
  assert.equal(calls, 1); now += 16000; await get(); assert.equal(calls, 2);
  console.log('PASS: concurrent Android release reads and initial upstream failures share one fetch per cooldown');
}
async function retentionTests() {
  for (const kind of ['screenshot', 'recording']) {
    const rows = [{ id: 'a', storagePath: 'a', driveFileId: 'a' }, { id: 'b', storagePath: 'b', driveFileId: 'b' }];
    const deleted = [];
    const prisma = { [kind]: { findMany: async ({ where }) => rows.filter(row => !deleted.includes(row.id) && (!where.id || row.id > where.id.gt)), delete: async ({ where }) => deleted.push(where.id) } };
    const api = vm.runInNewContext(plain('server/src/lib/retention.js') + '\n({purgeOldScreenshots,purgeOldRecordings})', { prisma, Date: Clock, process: { env: {} }, removeScreenshot() {}, deleteDriveFile() {} });
    const remove = async id => { if (id === 'a') throw new Error('temporary storage failure'); };
    const result = await api[kind === 'screenshot' ? 'purgeOldScreenshots' : 'purgeOldRecordings']({ days: 15, remove, batch: 2 });
    assert.equal(result.failed, 1); assert.equal(result.deleted, 1); assert.deepEqual(deleted, ['b']);
  }
  console.log('PASS: screenshot and video deletion failures retain references without looping on the failed row');
}
async function sessionTests() {
  const invalidations = []; let row = null, writes = 0, mirrors = 0, failMirror = false, race = false;
  const api = vm.runInNewContext(plain('server/src/lib/session-ingest.js') + '\ningestSession', {
    Date: Clock, Response, createHash: require('node:crypto').createHash, invalidateDailyTotals: async (...args) => { invalidations.push(args); },
    prisma: { workSession: { findUnique: async () => row, upsert: async ({ where, create, update }) => {
      assert.equal(where.userId, create.userId, 'The write must enforce ownership');
      if (race) { row = { ...create, userId: 'other' }; throw Object.assign(new Error('Unique id conflict'), { code: 'P2002' }); }
      writes++; row = row ? { ...row, ...update } : create; return row;
    }, update: async ({ data }) => { row = { ...row, ...data }; return row; } } },
    syncTaskSession: async () => { mirrors++; return failMirror ? { error: 'OS offline' } : { ok: true }; },
  });
  const device = { id: 'd', userId: 'u', user: { email: 'u@example.test' } };
  const payload = { id: 'one', startedAt: new Clock().toISOString(), activeSeconds: 60 };
  assert.equal((await api(device, payload)).status, 200);
  await api(device, payload); assert.equal(writes, 1, 'Identical live session retries do not write again');
  const finished = { ...payload, taskId: 'task', endedAt: new Clock().toISOString() };
  failMirror = true; assert.equal((await api(device, finished)).status, 502);
  failMirror = false; await api(device, finished); assert.equal(writes, 2, 'Retry after OS outage reuses the saved session');
  await api(device, finished); assert.equal(mirrors, 2, 'Successful mirrors are not repeated');
  assert.equal((await api({ ...device, userId: 'other' }, finished)).status, 403);
  await api(device, payload); assert.ok(row.endedAt, 'A stale live upload cannot reopen a finished session');
  row = null; race = true;
  assert.equal((await api(device, payload)).status, 403, 'A concurrent owner cannot be overwritten');
  assert.equal(row.userId, 'other');
  console.log('PASS: session write deduplication, durable OS mirror acknowledgement, outage recovery, ownership and finalization');
}
function cacheTests() {
  const { ByteCache } = require('./desktop/electron/lib/byte-cache');
  const cache = new ByteCache(10, 3); cache.set('one', '123456'); cache.set('two', '123456');
  assert.equal(cache.has('one'), false); assert.equal(cache.bytes, 6);
  cache.set('huge', '123456789012345'); assert.equal(cache.has('huge'), false);
  cache.clear(); assert.equal(cache.bytes, 0);
  console.log('PASS: media cache byte budget, eviction, oversized entries and account clear');
}
function journalTests() {
  const { RowJournal } = require('./desktop/electron/lib/row-journal');
  const folder = fs.mkdtempSync(path.join(path.resolve(__dirname, '../tmp'), 'chronexa-journal-'));
  const file = path.join(folder, 'sessions.json');
  fs.writeFileSync(file, JSON.stringify({ rows: [{ id: 'old', activeSeconds: 10 }] }));
  const journal = new RowJournal(file, { rows: [] });
  journal.putRow({ id: 'old', activeSeconds: 11 }); journal.putRow({ id: 'new', activeSeconds: 20 }); journal.flush();
  assert.equal(JSON.parse(fs.readFileSync(file)).rows[0].activeSeconds, 10, 'Frequent checkpoints do not rewrite the entire history snapshot');
  const recovered = new RowJournal(file, { rows: [] }); assert.equal(recovered.getRow('old').activeSeconds, 11);
  recovered.removeRows(['old']); recovered.flush();
  fs.appendFileSync(`${file}.journal`, '{"put":');
  const interrupted = new RowJournal(file, { rows: [] }); assert.equal(interrupted.getRow('old'), null); assert.equal(interrupted.getRow('new').activeSeconds, 20);
  interrupted.putRow({ id: 'new', activeSeconds: 21 }); interrupted.flush();
  assert.equal(new RowJournal(file, { rows: [] }).getRow('new').activeSeconds, 21);
  interrupted.putRow({ id: 'large', note: 'x'.repeat(512 * 1024) }); interrupted.flush();
  assert.equal(fs.statSync(`${file}.journal`).size, 0, 'Compaction bounds journal size');
  const compacted = new RowJournal(file, { rows: [] });
  assert.equal(compacted.getRow('new').activeSeconds, 21);
  assert.equal(compacted.getRow('large').note.length, 512 * 1024);
  compacted.removeRows(['large']); compacted.flush();
  assert.equal(new RowJournal(file, { rows: [] }).getRow('large'), null);
  console.log('PASS: legacy history migration, small journal checkpoints, deletion replay, partial-record recovery and resumed writes');
}
(async () => { await trackerTests(); await queueTests(); await releaseTests(); await retentionTests(); await sessionTests(); cacheTests(); journalTests(); })().catch(error => { console.error(error); process.exitCode = 1; });
