// Task delta sync, completed-history paging and offline cache, exercised end to end with the production
// server route (server/src/app/api/agent/tasks/route.js) and desktop task cache (desktop/electron/lib/tasks.js)
// against an in-memory model of the OS feed (new, and old-without-delta).
// The OS side itself is covered by scripts/chronexa-task-delta-test.cjs in the MacroBex OS repository.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const crypto = require('node:crypto');
const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8');
const plain = file => read(file).replace(/^import .*;\r?$/gm, '').replace(/export /g, '');
const NOW = Date.parse('2026-12-05T10:00:00Z'), DAY = 86400000, CUTOFF = Date.UTC(2026, 11, 5) - 14 * DAY;
class Clock extends Date { constructor(...a) { super(...(a.length ? a : [NOW])); } static now() { return NOW; } }

// ---- model of the OS --------------------------------------------------------------------------
function makeOs({ legacy = false } = {}) {
  const os = { legacy, calls: [], listQueries: 0, tasks: new Map(), projects: new Map([['p1', { id: 'p1', name: 'Site' }]]), attendance: { cache: { revision: 'a1' } } };
  let clock = Date.parse('2026-12-01T00:00:00Z');
  os.add = (id, o = {}) => { os.tasks.set(id, { id, title: id, status: 'TODO', priority: 'MEDIUM', sortOrder: os.tasks.size, deadline: null, assignee: 'u1', deleted: false, projectId: 'p1', updatedAt: ++clock, ...o }); };
  os.touch = (id, patch = {}) => Object.assign(os.tasks.get(id), patch, { updatedAt: ++clock });
  const rowOf = t => ({ id: t.id, title: t.title, status: t.status, priority: t.priority, sortOrder: t.sortOrder, deadline: t.deadline, projectName: os.projects.get(t.projectId)?.name ?? null, updatedAt: new Date(t.updatedAt).toISOString(), summary: true });
  const done = s => s === 'APPROVED' || s === 'PENDING_APPROVAL';
  const mine = () => [...os.tasks.values()].filter(t => t.assignee === 'u1' && !t.deleted);
  const routine = () => mine().filter(t => !done(t.status) || t.updatedAt >= CUTOFF).sort((a, b) => a.sortOrder - b.sortOrder);
  const rv = t => crypto.createHash('md5').update(JSON.stringify(rowOf(t))).digest('hex').slice(0, 12);
  os.fetchTaskFeed = async (email, q) => {
    os.calls.push(q);
    if (legacy) { os.listQueries++; return { ok: true, status: 200, data: { tasks: mine().map(rowOf), attendance: os.attendance } }; }
    if (q.history) {
      const older = mine().filter(t => done(t.status) && t.updatedAt < CUTOFF).sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : -1));
      const at = q.cursor ? older.findIndex(t => `${t.updatedAt}:${t.id}` === q.cursor) + 1 : 0; const page = older.slice(at, at + q.limit);
      return { ok: true, status: 200, data: { protocol: 1, history: true, tasks: page.map(rowOf), nextCursor: at + q.limit < older.length ? `${page.at(-1).updatedAt}:${page.at(-1).id}` : null } };
    }
    const set = routine(), rows = Object.fromEntries(set.map(t => [t.id, rv(t)]));
    const revision = crypto.createHash('md5').update(set.map(t => t.id + rows[t.id]).sort().join(',')).digest('hex'), watermark = Math.max(0, ...set.map(t => t.updatedAt));
    const meta = { protocol: 1, revision, watermark, attendance: os.attendance };
    if (q.since && q.since.startsWith(revision + ':')) return { ok: true, status: 200, data: { ...meta, unchanged: true } };
    os.listQueries++;
    if (q.since) {
      const since = Number(q.since.split(':')[1]) - 120000, changed = set.filter(t => t.updatedAt > since);
      if (changed.length) return { ok: true, status: 200, data: { ...meta, delta: true, tasks: changed.map(rowOf), ids: set.map(t => t.id), rv: rows } };
    }
    return { ok: true, status: 200, data: { ...meta, tasks: set.map(rowOf), ids: set.map(t => t.id), rv: rows } };
  };
  os.fetchTasks = async (e, o = {}) => { os.listQueries++; return { tasks: mine().filter(t => !o.taskId || t.id === o.taskId).map(rowOf), attendance: os.attendance }; };
  return os;
}
const seed = os => {
  os.add('open1', { sortOrder: 1 }); os.add('open2', { sortOrder: 2 }); os.add('pending', { status: 'PENDING_APPROVAL', sortOrder: 3 });
  os.add('recent-done', { status: 'APPROVED', sortOrder: 4 }); os.tasks.get('recent-done').updatedAt = CUTOFF + 3 * DAY;
  for (let i = 0; i < 7; i++) os.add('old' + i, { status: 'APPROVED', sortOrder: 10 + i }), os.tasks.get('old' + i).updatedAt = CUTOFF - (30 + i) * DAY;
  os.add('other', { assignee: 'u2', sortOrder: 99 });
};

// ---- production server route -------------------------------------------------------------------
function makeRoute(os) {
  const ctx = { deviceFromRequest: async () => ({ userId: 'u1', user: { externalId: 'x', email: 'a@b.c', overrides: {} } }), bmos: { fetchTaskFeed: (e, q) => os.fetchTaskFeed(e, q), fetchTasks: (e, o) => os.fetchTasks(e, o) },
    effectivePolicy: async () => ({ p: 1 }), todayForDevice: async () => ({ t: 1 }), createHash: crypto.createHash, Response, URL, Date: Clock, Math, Number, Set, Array, JSON, Promise, String, RegExp, Object, console };
  const route = vm.runInNewContext(plain('server/src/app/api/agent/tasks/route.js') + '\n({GET})', ctx);
  return async (query, headers = {}) => { const res = await route.GET({ url: 'https://c.test/api/agent/tasks?' + query, headers: { get: n => headers[n.toLowerCase()] } }); return { status: res.status, ok: res.status < 400, data: await res.json() }; };
}

// ---- production desktop task cache -------------------------------------------------------------
function makeDesktop(get, files = { disk: null }) {
  class JsonStore { constructor(file, init) { this.v = files.disk || init; } read() { return this.v; } write(v) { this.v = v; files.disk = v; } update(fn) { this.write(fn(this.v)); } flush() {} }
  let online = true; const net = { requests: [] };
  const module = { exports: {} };
  const mocks = { './paths': { tasksFile: () => 'tasks.json' }, './jsonstore': { JsonStore }, './settings': { get: () => ({ sync: { serverUrl: 'https://c.test' } }) },
    './auth': { get: () => ({ token: 't' }), isSignedIn: () => true, authHeaders: () => ({}), markExpired() {} }, './db': { peekOutbox: () => [], enqueue() {} }, './log': { info() {}, warn() {} } };
  const fetch = async (url, init = {}) => { net.requests.push(url); if (!online) throw new Error('offline'); const r = await get(url.split('/api/agent/tasks?')[1], Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]))); return { status: r.status, ok: r.ok, json: async () => r.data }; };
  vm.runInNewContext(read('desktop/electron/lib/tasks.js'), { module, exports: module.exports, console, Date: Clock, Promise, Set, Map, Array, JSON, Object, Error, String, Number, AbortSignal, fetch, encodeURIComponent, setInterval, clearInterval,
    require: name => name in mocks ? mocks[name] : name === './task-delta' ? require('./desktop/electron/lib/task-delta') : require(name) });
  const Tasks = module.exports.constructor, t = new Tasks(); t.init(); t.lastRefreshAttempt = 0;
  t.sync = async () => { t.lastRefreshAttempt = 0; return t.fetchTasks(); };
  return { tasks: t, net, offline: v => { online = !v; } };
}
const ids = list => [...list.open, ...list.pending, ...list.done].map(x => x.id).sort();
const strip = list => JSON.stringify([...list.open, ...list.pending, ...list.done].map(({ id, title, status, hubStatus, position, projectName }) => ({ id, title, status, hubStatus, position, projectName })).sort((a, b) => a.id < b.id ? -1 : 1));

(async () => {
  // 1. First sync is full and windowed; an unchanged revision never lists tasks again.
  const os = makeOs(); seed(os); const get = makeRoute(os), d = makeDesktop(get);
  let list = await d.tasks.sync();
  assert.equal(ids(list).join(), 'open1,open2,pending,recent-done', 'Routine sync carries open + recently completed tasks only');
  assert.equal(list.historyMore, true); assert.equal(list.history.length, 0);
  const baseline = os.listQueries; await d.tasks.sync(); await d.tasks.sync();
  assert.equal(os.listQueries, baseline, 'Unchanged revision: the OS is never asked to fetch the task list');
  assert.equal(d.net.requests.at(-1).includes('since='), true);

  // 2. Each kind of change is detected and the cached result equals a fresh full fetch.
  const verify = async label => { const incremental = await d.tasks.sync(); const fresh = await makeDesktop(get).tasks.sync(); assert.equal(strip(incremental), strip(fresh), label + ': delta result equals a full fetch'); return incremental; };
  os.touch('open1', { title: 'Edited' }); let before = os.listQueries; list = await verify('edit'); assert.equal(list.open.find(t => t.id === 'open1').title, 'Edited');
  os.touch('open2', { assignee: 'u2' }); list = await verify('reassigned away'); assert.ok(!ids(list).includes('open2'));
  os.tasks.get('open1').deleted = true; os.touch('open1'); list = await verify('soft delete'); assert.ok(!ids(list).includes('open1'));
  os.tasks.delete('pending'); list = await verify('hard delete'); assert.ok(!ids(list).includes('pending'));
  os.touch('other', { assignee: 'u1', sortOrder: 5 }); list = await verify('newly assigned'); assert.ok(ids(list).includes('other'));
  os.projects.set('p1', { id: 'p1', name: 'Site v2' }); list = await verify('project renamed (no task update)'); assert.equal(list.open.find(t => t.id === 'other').projectName, 'Site v2');
  // A status change made through a related table that did not bump the task row: the row hash catches it.
  os.tasks.get('other').status = 'IN_PROGRESS'; os.tasks.get('other').priority = 'HIGH'; list = await verify('status change via related table without updatedAt');
  assert.equal(list.open.find(t => t.id === 'other').hubStatus, 'IN_PROGRESS');
  // A completed task aging out of the window.
  os.tasks.get('recent-done').updatedAt = CUTOFF - DAY; list = await verify('aged out of recent window'); assert.ok(!ids(list).includes('recent-done'));
  // A delta really is a delta: a single edit transfers one task, not the whole list.
  os.touch('other', { title: 'One more' }); const raw = await get('sync=1&summary=1&delta=1&since=' + d.tasks.syncToken); assert.equal(raw.data.delta, true); assert.ok(raw.data.tasks.length <= 2);

  // 3. Old client (1.2.24) request: same shape as before, header-based unchanged suppression retained.
  const oldFull = await get('sync=1&summary=1'); assert.equal(Object.keys(oldFull.data).sort().join(), 'attendance,policy,revision,tasks,today');
  assert.ok(oldFull.data.tasks.some(t => t.id.startsWith('old')), 'Old clients still receive the unwindowed list');
  assert.equal(oldFull.data.tasks[0].hubStatus !== undefined, true); assert.equal(oldFull.data.sync, undefined); assert.equal(oldFull.data.delta, undefined);
  const oldUnchanged = await get('sync=1&summary=1', { 'x-chronexa-task-revision': oldFull.data.revision }); assert.equal(oldUnchanged.data.unchanged, true); assert.equal(oldUnchanged.data.tasks, undefined);
  const detail = await get('taskId=old3&status=all'); assert.equal(detail.data.tasks.length, 1, 'Detail requests still reach tasks outside the window');

  // 4. Old OS without delta support: full path, windowed locally, header revision still suppresses.
  const legacyOs = makeOs({ legacy: true }); seed(legacyOs); const lget = makeRoute(legacyOs), ld = makeDesktop(lget);
  list = await ld.tasks.sync(); assert.equal(ids(list).join(), 'open1,open2,pending,recent-done', 'Old OS: routine list is windowed by the server');
  assert.equal(ld.tasks.syncToken, null); const lq = legacyOs.listQueries; list = await ld.tasks.sync(); assert.equal(ids(list).join(), 'open1,open2,pending,recent-done');
  assert.ok(legacyOs.listQueries > lq, 'Old OS: no cheap check available, the full path is used');
  legacyOs.touch('open1', { title: 'Changed on old OS' }); list = await ld.tasks.sync(); assert.equal(list.open.find(t => t.id === 'open1').title, 'Changed on old OS');

  // 5. Completed history: paginated, deduplicated, never overlaps the routine list (new OS and old OS).
  for (const [name, fixture, source] of [['new OS', os, d], ['old OS', legacyOs, ld]]) {
    const t = source.tasks, start = t.history.rows.length; let pages = 0;
    while (t.list().historyMore && pages < 10) { await t.loadHistory(); pages++; }
    const h = t.list().history.map(x => x.id);
    assert.equal(new Set(h).size, h.length, name + ': no duplicates'); assert.equal(h.length, fixture === os ? 8 : 7, name + ': all older completed tasks loaded'); assert.ok(pages >= 1, name);
    assert.ok(h.every(id => id.startsWith('old') || id === 'recent-done') && !h.some(id => ids(t.list()).includes(id)), name + ': history is disjoint from the routine list');
    assert.equal(t.list().historyMore, false);
  }
  for (const [name, route, total] of [['new OS', get, 8], ['old OS', lget, 7]]) {
    const seen = []; let cursor = '', pages = 0;
    do { const page = await route('history=1&summary=1&limit=3' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')); assert.equal(page.data.history, true); assert.ok(page.data.tasks.length <= 3); seen.push(...page.data.tasks.map(t => t.id)); cursor = page.data.nextCursor; pages++; } while (cursor && pages < 10);
    assert.equal(seen.length, total, name + ': cursor chain returns every older completed task'); assert.equal(new Set(seen).size, total); assert.equal(pages, Math.ceil(total / 3));
  }

  // 6. Offline: open tasks remain visible and trackable from the disk cache, including after a restart.
  d.offline(true); list = await d.tasks.sync(); assert.ok(list.error); assert.ok(list.open.length > 0 && list.open.every(t => t.status === 'open'), 'Offline: open tasks still listed');
  const restarted = makeDesktop(get, { disk: d.tasks.store.read() }); restarted.offline(true); assert.equal(restarted.tasks.list().open.map(t => t.id).join(), list.open.map(t => t.id).join(), 'Restart offline: cached open tasks usable');
  assert.ok(restarted.tasks.get(list.open[0].id), 'A cached task can still be looked up to start tracking');
  assert.equal((await restarted.tasks.sync()).open.length, list.open.length); assert.equal(restarted.tasks.syncToken, null, 'No delta state survives a restart: the first online sync is full');
  d.offline(false); list = await d.tasks.sync(); assert.equal(list.error, null);

  // 7. A forced hourly resync repairs anything a delta could not see.
  d.tasks.fullAt = NOW - 61 * 60000; d.net.requests.length = 0; await d.tasks.sync(); assert.equal(d.net.requests[0].includes('since='), false, 'Hourly full resync');

  // 8. The two copies of the merge logic (renderer/Android ESM, desktop CJS) behave identically.
  const esm = vm.runInNewContext(plain('desktop/src/lib/task-delta.js') + '\n({applyTaskFeed,appendHistory})', {}), cjs = require('./desktop/electron/lib/task-delta');
  const cache = { rows: [{ id: 'a' }, { id: 'b' }], rv: { a: '1', b: '2' } };
  for (const data of [{ delta: true, tasks: [{ id: 'c' }], ids: ['c', 'a'], rv: { c: '3', a: '1' } }, { delta: true, tasks: [], ids: ['a', 'b'], rv: { a: '1', b: 'X' } }, { delta: true, tasks: [], ids: ['a', 'z'], rv: { a: '1', z: '9' } }, { tasks: [{ id: 'q' }], rv: { q: '1' } }, { delta: true, tasks: [], ids: ['a'] }])
    assert.deepEqual(JSON.parse(JSON.stringify(esm.applyTaskFeed(cache, data))), JSON.parse(JSON.stringify(cjs.applyTaskFeed(cache, data))));
  assert.equal(cjs.applyTaskFeed(cache, { delta: true, tasks: [], ids: ['a', 'b'], rv: { a: '1', b: 'X' } }), null, 'Unsent row with a different hash forces a full fetch');
  assert.equal(cjs.applyTaskFeed(null, { delta: true, tasks: [], ids: [], rv: {} }), null);
  console.log('PASS: task delta sync (unchanged/edit/reassign/delete/assign/related-table/aging), old-client and old-OS compatibility, completed history paging and offline cache');
})().catch(error => { console.error(error); process.exitCode = 1; });
