const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = file => fs.readFileSync(path.join(__dirname, file), 'utf8');
const plain = file => source(file).replace(/^import .*;\r?$/gm, '').replace(/export /g, '');
const noTimer = () => { throw new Error('Attendance must not schedule polling timers'); };
const createAttendanceState = vm.runInNewContext(plain('desktop/src/lib/attendance-state.js') + '\ncreateAttendanceState', { setInterval: noTimer, setTimeout: noTimer });
const flush = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }

async function stateTests() {
  let now = 100000, reads = 0, writes = 0, current;
  const empty = { recentPunches: [] }, checked = { recentPunches: [{ id: 'punch', checkedInAt: '2026-11-20T03:00:00Z' }] };
  let read = async () => empty, write = async () => checked;
  const state = createAttendanceState({
    read: () => { reads++; return read(); }, write: () => { writes++; return write(); },
    onChange: data => { current = data; }, now: () => now,
  });
  const first = state.refresh();
  assert.equal(state.refresh(), first, 'Overlapping focus/online/view events share a request');
  await first; assert.equal(reads, 1); assert.equal(current, empty);
  now += 8 * 3600000; await flush();
  assert.equal(reads, 1, 'Eight hours without events must produce zero further reads');
  await state.refresh(); await state.refresh(); assert.equal(reads, 2, 'Focus bursts reuse the recent response');
  await state.refresh({ force: true }); assert.equal(reads, 3, 'Explicit refresh bypasses event cooldown');
  const late = deferred(); read = () => late.promise;
  const oldRead = state.refresh({ force: true }); await flush();
  const checking = state.checkIn();
  assert.equal(state.checkIn(), checking, 'Concurrent check-in clicks share one POST');
  assert.equal(state.refresh(), checking, 'Focus during a write does not send a stale GET');
  await checking; assert.equal(writes, 1); assert.equal(current, checked);
  late.resolve(empty); await oldRead; assert.equal(current, checked, 'Old GET cannot undo a successful check-in');
  const nativeRead = deferred(); read = () => nativeRead.promise;
  const beforeNative = state.refresh({ force: true }); await flush();
  state.receive(checked); nativeRead.resolve(empty); await beforeNative;
  assert.equal(current, checked, 'Native tracker attendance notification supersedes old requests');
  read = async () => { throw new Error('offline'); };
  await assert.rejects(state.refresh({ force: true }), /offline/); assert.equal(current.unavailable, true);
  read = async () => checked; await state.refresh(); assert.equal(current, checked, 'Reconnect can retry immediately after a failed read');
  const abandoned = deferred(); read = () => abandoned.promise;
  const beforeLogout = state.refresh({ force: true }); await flush();
  state.dispose(); current = null; abandoned.resolve(empty); await beforeLogout;
  assert.equal(current, null, 'Signed-out account cannot repopulate attendance');
  const before = reads; await state.refresh(); assert.equal(reads, before);
  await assert.rejects(state.checkIn(), /Account changed/);
  console.log('PASS: no attendance timers; event coalescing, immediate check-in, stale-read protection, offline retry and account isolation');
}

async function lifecycleTests() {
  const listeners = new Map(), effects = []; let reads = 0, current, subscriber;
  const events = prefix => ({ addEventListener: (name, fn) => listeners.set(prefix + name, fn), removeEventListener: name => listeners.delete(prefix + name) });
  const document = { visibilityState: 'visible', ...events('doc:') };
  const window = events('win:');
  const hook = vm.runInNewContext(plain('desktop/src/lib/use-attendance.js') + '\nuseAttendance', {
    createAttendanceState, document, window, setInterval: noTimer, setTimeout: noTimer,
    useState: () => [null, value => { current = value; }], useRef: () => ({ current: null }),
    useEffect: fn => effects.push(fn), useCallback: fn => fn,
  });
  const data = { recentPunches: [] };
  const api = hook({ accountKey: 'one', view: 'checkins', read: async () => { reads++; return data; }, write: async () => data, subscribe: fn => { subscriber = fn; return () => { subscriber = null; }; } });
  const cleanup = effects[0](); effects[1](); await flush();
  assert.equal(reads, 1, 'App load and initial Check-ins view share one GET');
  for (const event of ['win:focus', 'win:online', 'win:chronexa-active', 'doc:visibilitychange']) {
    assert.equal(typeof listeners.get(event), 'function'); listeners.get(event)();
  }
  await flush(); assert.equal(reads, 1, 'Multiple foreground events do not generate duplicate reads');
  document.visibilityState = 'hidden'; listeners.get('doc:visibilitychange')(); await flush(); assert.equal(reads, 1);
  await api.refreshAttendance(); assert.equal(reads, 2, 'Retry/Refresh makes an explicit request');
  const native = { recentPunches: [{ id: 'native-checkin' }] }; subscriber(native); assert.equal(current, native);
  cleanup(); assert.equal(listeners.size, 0); assert.equal(subscriber, null);
  await api.refreshAttendance(); assert.equal(reads, 2);
  console.log('PASS: actual shared hook wires app/focus/reconnect/foreground/view events, native notifications and cleanup without polling');
}

async function mainProcessTests() {
  const main = source('desktop/electron/main.js');
  const block = main.slice(main.indexOf('async function attendanceRequest'), main.indexOf('async function ensureCheckedIn'));
  let token = 'one', signedIn = true, expired = 0, next = { recentPunches: [] }, status = 200, pending;
  let clock = 100000;
  class Clock extends Date { static now() { return clock; } }
  const events = [];
  const request = vm.runInNewContext(block + '\nattendanceRequest', {
    trackingAccount: 'one', attendanceCache: null, attendanceProof: null, attendanceRevision: 0, Date: Clock, AbortSignal, structuredClone,
    auth: { isSignedIn: () => signedIn, get: () => ({ token }), authHeaders: () => ({}), markExpired: () => { expired++; } },
    settings: { get: () => ({ sync: { serverUrl: 'https://example.test' } }) },
    windows: { broadcast: (name, data) => events.push({ name, data }) },
    fetch: async () => { const data = next, code = status, wait = pending; if (wait) await wait.promise; return { status: code, ok: code < 400, json: async () => data }; },
  });
  await request('GET'); assert.equal(events[0].name, 'attendance:changed');
  next = { recentPunches: [{ id: 'checkin' }] }; await request('POST'); assert.equal(events.at(-1).data, next);
  const count = events.length; await request('GET', '2026-11'); assert.equal(events.length, count, 'Month history never replaces current attendance');
  await assert.rejects(request('GET', 'invalid'), /Invalid month/);
  clock += 6000; next = { recentPunches: [] }; pending = deferred();
  const delayedGet = request('GET'), delayed = pending;
  pending = null; next = { recentPunches: [{ id: 'new-punch' }] }; await request('POST');
  const updated = events.length; delayed.resolve(); await assert.rejects(delayedGet, /Attendance changed/);
  assert.equal(events.length, updated, 'A delayed pre-check-in GET cannot broadcast stale punches');
  assert.equal(events.at(-1).data, next);
  pending = deferred(); status = 401; const oldRequest = request('POST'); token = 'two'; pending.resolve();
  await assert.rejects(oldRequest, /Account changed/); assert.equal(expired, 0, 'An old account response cannot expire the new account');
  assert.equal(events.length, updated);
  token = 'one'; pending = null; await assert.rejects(request('POST'), /session has expired/); assert.equal(expired, 1);
  signedIn = false; await assert.rejects(request('GET'), /Sign in/);
  console.log('PASS: Electron publishes current attendance updates, excludes month responses and rejects stale account responses');
}

async function mobileTests() {
  const app = source('android-web/src.jsx');
  const block = app.slice(app.indexOf('async function load()'), app.indexOf(' useEffect(()=>{native'));
  const calls = [];
  const load = vm.runInNewContext(block + '\nload', {
    request: async route => { calls.push(route); return { tasks: [] }; }, setTasks() {}, setPolicy() {},
    taskSync: { current: { token: null, rv: null, rows: [], fullAt: 0, history: [], cursor: '', exhausted: false, generation: 0 } }, publishTasks() {}, setHistoryMore() {}, Date,
    applyTaskFeed: require('./desktop/electron/lib/task-delta').applyTaskFeed, appendHistory: require('./desktop/electron/lib/task-delta').appendHistory,
  });
  for (let i = 0; i < 60; i++) await load();
  assert.equal(calls.filter(route => route.includes('attendance')).length, 0, 'Android workspace polling must never fetch attendance');
  const createReadCache = vm.runInNewContext(plain('android-web/read-cache.js') + '\ncreateReadCache');
  let requests = 0;
  const window = { ChronexaNative: { send(id) { requests++; queueMicrotask(() => window.__chronexaResult(id, true, JSON.stringify({ revision: requests }))); } } };
  const request = vm.runInNewContext(plain('android-web/bridge.js') + '\nrequest', {
    createReadCache, window, setTimeout: () => 1, clearTimeout() {}, URLSearchParams,
  });
  const route = '/api/agent/attendance?month=2026-11';
  await request(route); await request(route); assert.equal(requests, 1);
  assert.equal((await request(route, 'GET', undefined, { fresh: true })).revision, 2, 'Manual history refresh bypasses cached data');
  assert.equal((await request(route)).revision, 2, 'Older cache cannot replace refreshed history');
  console.log('PASS: Android workspace timer makes zero attendance calls; explicit history refresh bypasses and replaces cache');
}

(async () => { await stateTests(); await lifecycleTests(); await mainProcessTests(); await mobileTests(); })().catch(error => { console.error(error); process.exitCode = 1; });
