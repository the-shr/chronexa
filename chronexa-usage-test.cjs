const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = file => fs.readFileSync(path.join(__dirname, file), 'utf8');
const plain = file => source(file).replace(/^(?:import .*|export \{.*\} from .*);\r?$/gm, '').replace(/export /g, '');
function cjs(file, mocks, globals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(source(file), { module, exports: module.exports, require: name => name in mocks ? mocks[name] : require(name), console, Date, structuredClone, ...globals });
  return module.exports;
}
let now = Date.parse('2026-11-20T09:00:00Z');
class Clock extends Date {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return now; }
}
async function heartbeat() {
  let reads = 0, writes = 0, active = true, revoked = false, failWrite = false;
  let lastSeenAt = null;
  const prisma = { device: {
    findUnique: async () => { reads++; return revoked ? null : { id: 'device', lastSeenAt, user: { active } }; },
    updateMany: async query => {
      if (failWrite) throw new Error('database unavailable');
      assert.equal(query.where.id, 'device');
      if (!lastSeenAt || lastSeenAt <= query.where.OR[1].lastSeenAt.lte) { writes++; lastSeenAt = query.data.lastSeenAt; }
    },
  } };
  const get = vm.runInNewContext(plain('server/src/lib/auth.js') + '\ndeviceFromRequest', { prisma, Date: Clock });
  const request = { headers: new Headers({ authorization: 'Bearer token' }) };
  assert.equal(await get({ headers: new Headers() }), null);
  for (let i = 0; i < 100; i++) await get(request);
  assert.equal(reads, 100, 'Authorization is checked fresh on every request');
  assert.equal(writes, 1, '100 requests in a minute produce one heartbeat write');
  now += 60000;
  await Promise.all(Array.from({ length: 20 }, () => get(request)));
  assert.equal(writes, 2, 'Concurrent requests share the conditional heartbeat');
  active = false; assert.equal(await get(request), null);
  active = true; revoked = true; assert.equal(await get(request), null);
  revoked = false; now += 60000; failWrite = true;
  assert.ok(await get(request), 'Presence write failure must not block tracking');
  console.log('PASS: 100 heartbeat writes -> 1; concurrent requests, fresh revocation and write failures');
}
async function policy() {
  let writes = 0, userReads = 0, row = { updatedAt: new Date(now), screenshotsEnabled: true };
  const prisma = {
    policy: { findUnique: async () => row, upsert: async () => { writes++; return row = { updatedAt: new Date(now) }; } },
    user: { findUnique: async () => { userReads++; return { overrides: { screenshotsEnabled: false } }; } },
  };
  const api = vm.runInNewContext(plain('server/src/lib/policy.js') + '\n({ getPolicy, effectivePolicy })', { prisma });
  for (let i = 0; i < 100; i++) await api.getPolicy();
  assert.equal(writes, 0, 'Existing policy reads must not upsert');
  assert.equal((await api.effectivePolicy('user', { screenshotsEnabled: false })).screenshots.enabled, false);
  assert.equal(userReads, 0, 'Authenticated policy reuses freshly loaded overrides');
  assert.equal((await api.effectivePolicy('user')).screenshots.enabled, false);
  assert.equal(userReads, 1, 'Other callers still load current overrides');
  row = null; await api.getPolicy(); assert.equal(writes, 1, 'Missing policy is initialized');
  console.log('PASS: policy reads avoid upserts/duplicate user lookups; initialization and false overrides preserved');
}
async function sync() {
  let rows = [], taskReads = 0;
  const db = { peekOutbox: () => rows, listSessions: () => [], dropOutbox: done => { rows = rows.filter(row => !done.some(item => item.id === row.id)); }, bumpAttempts() {} };
  const api = cjs('desktop/electron/lib/sync.js', {
    './db': db, './settings': { get: () => ({ sync: { enabled: true } }) },
    './auth': { isSignedIn: () => true }, './update-policy': { snapshot: () => ({ blocked: false }) },
    './recorder': {}, './log': { warn() {}, error() {} },
  });
  // Wire the actual production listener, then exercise real sync status events.
  const main = source('desktop/electron/main.js');
  vm.runInNewContext(main.slice(main.indexOf('  // A task ticked offline'), main.indexOf('  // Admins are not tracked')), {
    sync: api, tasks: { refresh: () => { taskReads++; return Promise.resolve(); } },
  });
  for (let i = 0; i < 60; i++) await api.run();
  assert.equal(taskReads, 0, 'One hour of empty syncs must not trigger 60 task fetches');
  api.pushSession = async () => {};
  rows = [{ id: 'session', type: 'session', payload: {}, attempts: 0 }];
  await api.run(); assert.equal(taskReads, 0, 'Time uploads do not change task statuses');
  api.pushTask = async () => {};
  rows = [{ id: 'task', type: 'task', payload: {}, attempts: 0 }];
  await api.run(); assert.equal(taskReads, 1, 'Uploaded completion refreshes tasks immediately');
  await api.run(); assert.equal(taskReads, 1, 'The previous upload count must not leak');
  api.pushTask = async () => { throw new Error('offline'); };
  rows = [{ id: 'task', type: 'task', payload: {}, attempts: 0 }];
  await api.run(); assert.equal(taskReads, 1); assert.equal(rows.length, 1, 'Failed completion stays queued');
  console.log('PASS: 60 empty-sync task fetches -> 0; completions refresh and failed uploads stay queued');
}
function settings() {
  let saved, writes = 0, changes = 0;
  class Store {
    constructor(_file, defaults) { saved = structuredClone(defaults); }
    read() { return structuredClone(saved); }
    write(value) { writes++; saved = structuredClone(value); }
    flush() {}
  }
  const api = cjs('desktop/electron/lib/settings.js', {
    electron: { app: { isPackaged: true } }, './paths': { settingsFile: () => 'unused' }, './jsonstore': { JsonStore: Store },
  }, { process: { env: {} } });
  api.init(); writes = 0; api.onChange(() => changes++);
  for (let i = 0; i < 100; i++) api.set({ work: api.get().work });
  assert.equal(writes, 0); assert.equal(changes, 0, 'Unchanged policy must not restart sync/capture');
  api.set({ work: { dailyTargetHours: 7 } }); assert.equal(writes, 1); assert.equal(changes, 1);
  api.set({ general: { theme: 'light' } }); assert.equal(changes, 2, 'Real preference changes still broadcast');
  console.log('PASS: unchanged policy triggers zero writes/restarts; real settings still apply');
}
async function visiblePoll() {
  const listeners = new Map(); let tick, calls = 0, finish;
  const events = prefix => ({ addEventListener: (name, fn) => listeners.set(prefix + name, fn), removeEventListener: name => listeners.delete(prefix + name) });
  const document = { visibilityState: 'hidden', ...events('doc:') };
  const window = events('win:');
  const poll = vm.runInNewContext(plain('desktop/src/lib/visible-poll.js') + '\npollWhileVisible', {
    document, window, Date: Clock, setInterval: fn => { tick = fn; return 1; }, clearInterval() {},
  });
  const stop = poll(() => { calls++; return new Promise(resolve => { finish = resolve; }); }, 60000);
  for (let i = 0; i < 60; i++) { now += 60000; await tick(); }
  assert.equal(calls, 0, 'Hidden window produces no periodic remote reads');
  document.visibilityState = 'visible'; const pending = listeners.get('doc:visibilitychange')();
  await tick(); listeners.get('win:focus')(); assert.equal(calls, 1, 'Resume refresh is coalesced with concurrent focus/ticks');
  finish(); await pending; now += 60000;
  const next = tick(); assert.equal(calls, 2); finish(); await next;
  stop(); assert.equal(listeners.size, 0); now += 60000; await tick(); assert.equal(calls, 2);
  console.log('PASS: hidden-window polls 60 -> 0; resume refresh, overlap protection and cleanup');
}
async function checkInHistory() {
  for (const [file, component] of [
    ['desktop/src/pages/CheckIns.jsx', 'CheckIns'],
    ['android-web/MobileCheckIns.jsx', 'MobileCheckIns'],
  ]) {
    let previous, reads = 0;
    const raw = source(file);
    // Run the component's real history-loading hooks without its JSX view.
    const setup = raw.slice(raw.indexOf(`export default function ${component}`), raw.indexOf('  const byD')).replace('export default ', '') + `}\n${component}`;
    const render = vm.runInNewContext(setup, {
      useSettings: () => [{}], currentMonth: () => '2026-11', thisMonth: () => '2026-11',
      useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
      useEffect: (effect, deps) => {
        if (!previous || deps.some((value, i) => value !== previous[i])) effect();
        previous = deps;
      },
      window: { api: { attendance: { month: async () => { reads++; return { punches: [] }; } } } },
      request: async () => { reads++; return { punches: [] }; },
    });
    const punch = { id: 'punch-1', date: '2026-11-20', checkedInAt: '2026-11-20T03:00:00Z' };
    for (let i = 0; i < 60; i++) render({ attendance: { recentPunches: [{ ...punch }], serverTime: i } });
    assert.equal(reads, 1, `${component}: identical punches must not reload monthly history`);
    render({ attendance: { recentPunches: [punch, { ...punch, id: 'punch-2' }] } });
    assert.equal(reads, 2, `${component}: a real new check-in must reload history`);
  }
  // Let hook promises finish before exiting the harness.
  await new Promise(resolve => setImmediate(resolve));
  console.log('PASS: 60 unchanged attendance refreshes -> 1 month fetch; real check-ins refresh on desktop/Android');
}
async function roster() {
  const file = 'server/src/app/api/agent/admin/employees/route.js';
  const dutyDayFor = vm.runInNewContext(plain('server/src/lib/duty-day.js') + '\ndutyDayFor');
  const rankEmployees = vm.runInNewContext(plain('server/src/lib/employee-ranking.js') + '\nrankEmployees');
  let dutyCalls = 0;
  const users = Array.from({ length: 5 }, (_, i) => ({
    id: String(i), name: `Person ${i}`, email: `${i}@example.test`, active: true, role: 'employee',
    createdAt: new Date(now - 86400000), devices: [], overrides: i % 2 ? { officeStart: '20:00', officeEnd: '04:00' } : {},
  }));
  const sessions = Array.from({ length: 500 }, (_, i) => ({ userId: String(i % 5), startedAt: new Date(now - i * 120000), endedAt: new Date(now - i * 120000), activeSeconds: 60, idleSeconds: 5 }));
  const context = {
    Date: Clock, Response, URL, rankEmployees,
    dutyDayFor: (...args) => { dutyCalls++; return dutyDayFor(...args); },
    startOfDay: (offset, date) => new Date(Date.parse(new Date(+date + 21600000).toISOString().slice(0, 10) + 'T00:00:00+06:00') + offset * 86400000),
    trackingDeviceFromRequest: async () => ({ user: { email: 'admin@example.test' } }),
    trackingUserScope: async () => null, fetchTeamProfiles: async () => [], syncTeamProfiles: async () => {},
    getPolicy: async () => ({ dailyTargetHours: 8, weeklyTargetHours: 40, workDays: '1,2,3,4,5', officeStart: '09:00', officeEnd: '17:00' }),
    createHash: require('node:crypto').createHash,
    prisma: { user: { findMany: async () => users }, workSession: {
      findMany: async ({ where }) => {
        const clauses = where.OR || [where];
        return sessions.filter(row => where.endedAt === null ? false : clauses.some(c => (!c.userId?.in || c.userId.in.includes(row.userId)) && (!c.userId || c.userId.in || c.userId === row.userId) && (!c.startedAt.gte || row.startedAt >= c.startedAt.gte) && (!c.startedAt.lt || row.startedAt < c.startedAt.lt) && (!c.startedAt.lte || row.startedAt <= c.startedAt.lte)));
      },
    } },
  };
  async function run(code) {
    const get = vm.runInNewContext((code + '\n' + plain('server/src/lib/daily-totals.js')).replace(/^import .*;\r?$/gm, '').replace(/export /g, '') + '\nGET', { ...context });
    return (await get(new Request('https://example.test/api/agent/admin/employees?period=month'))).json();
  }
  const actual = await run(source(file));
  for (const person of actual.users) {
    // Overnight shifts credit the early morning (through the 2h grace) to yesterday.
    const cutoff = Date.parse(`2026-11-20T${Number(person.id) % 2 ? '06' : '00'}:00:00+06:00`);
    const todayCount = sessions.filter(row => row.userId === person.id && (Number(person.id) % 2 ? row.startedAt > cutoff : row.startedAt >= cutoff)).length;
    assert.equal(person.todayActive, todayCount * 60);
    assert.equal(person.todayIdle, todayCount * 5);
    assert.equal(person.periodActive, 6000);
    assert.equal(person.weekCompletedActive, 6000);
    assert.equal(person.rank, 1, 'Tied completed totals retain equal rankings');
  }
  assert.ok(dutyCalls >= sessions.length + users.length && dutyCalls < sessions.length * 1.2, `Each session is bucketed about once, not repeatedly (${dutyCalls} calls)`);
  console.log('PASS: day/overnight roster totals and tied rankings; about one duty-date calculation per session');
}
(async () => { await heartbeat(); await policy(); await sync(); settings(); await visiblePoll(); await checkInHistory(); await roster(); })().catch(error => { console.error(error); process.exitCode = 1; });
