const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8');
// view-state.js is an ES module with exports only; strip them to run the production source in a vm.
function loadViewState(store) {
  const sandbox = { sessionStorage: store, globalThis: null, JSON, Number, Object, Array, String };
  sandbox.globalThis = sandbox;
  const names = ['readViewState', 'saveViewState', 'clearViewState', 'allowedTabs', 'restoreTab'];
  vm.runInNewContext(read('desktop/src/lib/view-state.js').replace(/export /g, '') + `;this.api={${names}}`, sandbox);
  return sandbox.api;
}
const memory = () => { const map = new Map(); return { map, getItem: k => map.has(k) ? map.get(k) : null, setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k) }; };
const employee = { user: { id: 'u1', canViewEmployeeTracking: true } };
const admin = { user: { id: 'u1', canManageTrackingPolicy: true } };
const plain = { user: { id: 'u1' } };

let store = memory(), v = loadViewState(store);
v.saveViewState(employee, 'app', { tab: 'employees', scroll: 420 });
v.saveViewState(employee, 'employees', { search: 'ana', status: 'all', userId: 'u9', selectedDay: '2026-12-01', view: 'screens' });
v.saveViewState(employee, 'checkins', { month: '2026-11', selected: '2026-11-03' });
let got = v.readViewState(employee);
assert.deepEqual(JSON.parse(JSON.stringify(got)), { app: { tab: 'employees', scroll: 420 }, checkins: { month: '2026-11', selected: '2026-11-03' },
  employees: { search: 'ana', status: 'all', userId: 'u9', view: 'screens', selectedDay: '2026-12-01' } }, 'State saves and restores per section');
assert.equal(v.restoreTab(employee), 'employees');
// Same data after a simulated reload (new module instance, same sessionStorage).
assert.equal(loadViewState(store).restoreTab(employee), 'employees', 'Survives a renderer reload');

// Account change clears.
assert.deepEqual(JSON.parse(JSON.stringify(v.readViewState({ user: { id: 'u2' } }))), {}, 'Other account sees nothing');
assert.equal(store.map.size, 0, 'Stale account state is removed');
assert.deepEqual(JSON.parse(JSON.stringify(v.readViewState(null))), {}, 'No account means no state');

// Invalid state falls back.
v.saveViewState(employee, 'app', { tab: 'employees' });
assert.equal(v.restoreTab(plain), 'tracker', 'Tab not permitted for the role falls back');
assert.equal(v.restoreTab(admin), 'employees');
store.setItem('chronexa:view-state:v1', JSON.stringify({ account: 'u1', app: { tab: 'bogus', scroll: -5 }, employees: { status: 'x', selectedDay: 'tomorrow', userId: 'x'.repeat(500), period: 'week' }, checkins: { month: '2026-13' } }));
got = JSON.parse(JSON.stringify(v.readViewState(employee)));
assert.deepEqual(got, { employees: { period: 'week' } }, 'Malformed values are dropped');
assert.equal(v.restoreTab(employee), 'tracker');
store.setItem('chronexa:view-state:v1', '{not json');
assert.deepEqual(JSON.parse(JSON.stringify(v.readViewState(employee))), {}, 'Corrupt storage is ignored');

// Nothing sensitive is stored.
store = memory(); v = loadViewState(store);
v.saveViewState({ user: { id: 'u1', email: 'a@b.c', token: 'secret-token' }, token: 'secret-token' }, 'app', { tab: 'tasks', token: 'secret-token', draft: 'my draft' });
v.saveViewState('u1', 'tasks', { draft: 'my draft' });
const raw = [...store.map.values()].join('');
assert.ok(!/secret-token|my draft|a@b\.c|password/.test(raw), 'Tokens, drafts and email are never persisted');
assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ['account', 'app']);
// Unavailable storage never throws.
const none = loadViewState(null);
none.saveViewState(employee, 'app', { tab: 'tasks' }); assert.equal(none.restoreTab(employee), 'tracker');

// Storage failure status is exposed read-only and step isolation is unchanged.
const main = read('desktop/electron/main.js');
assert.match(main, /if \(name === 'db'\) localStorageFailed = true;/);
assert.match(main, /handle\('app:storage-status', \(\) => \(\{ available: !localStorageFailed \}\)\)/);
assert.match(read('desktop/electron/preload.js'), /storageStatus: \(\) => invoke\('app:storage-status'\)/);
const banner = read('desktop/src/components/StorageBanner.jsx');
assert.ok(banner.includes('time is not being tracked') && !/onClick|dismiss|close/i.test(banner.replace(/non-dismiss|no close button/gi, '')), 'Banner has no dismiss control');
console.log('PASS: view state save/restore, account scoping, invalid fallback, no sensitive data, storage warning wiring');
