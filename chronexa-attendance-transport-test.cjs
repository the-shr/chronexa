const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8');
const plain = file => read(file).replace(/^import .*;\r?$/gm, '').replace(/export /g, '');
let actor = { user: { email: 'one@example.test', externalId: 'one' } }, calls = 0;
const attendance = { recentPunches: [], cache: { version: 1, revision: 'a'.repeat(64), observedAt: new Date().toISOString() } };
let hub = { tasks: [{ id: 'task', title: 'Work', status: 'TODO', priority: 'LOW' }], attendance };
const get = vm.runInNewContext(plain('server/src/app/api/agent/tasks/route.js') + '\nGET', {
  createHash: require('node:crypto').createHash, URL, Response, deviceFromRequest: async () => actor,
  bmos: { fetchTasks: async (_email, options) => { calls++; assert.equal(options.withAttendance, true); return hub; } },
});
async function serverTest() {
  const response = await get({ url: 'https://example.test/api/agent/tasks', headers: new Headers() }), data = await response.json();
  assert.equal(response.status, 200); assert.equal(data.attendance.cache.revision, attendance.cache.revision); assert.equal(data.tasks[0].id, 'task');
  actor = null; assert.equal((await get({ url: 'https://example.test/api/agent/tasks', headers: new Headers() })).status, 401); assert.equal(calls, 1, 'Unauthenticated requests never load hub data');
  actor = { user: { email: 'one@example.test', externalId: 'one' } }; hub = { error: 'Inactive', code: 'ACCOUNT_INACTIVE', status: 403 };
  assert.equal((await get({ url: 'https://example.test/api/agent/tasks', headers: new Headers() })).status, 403); assert.equal((await (await get({ url: 'https://example.test/api/agent/tasks', headers: new Headers() })).json()).code, 'ACCOUNT_INACTIVE');
  hub = []; assert.equal((await get({ url: 'https://example.test/api/agent/tasks', headers: new Headers() })).status, 200, 'Older upstream task response remains compatible');
  console.log('PASS: authenticated task responses carry attendance, inactive accounts are denied, legacy responses remain compatible');
}
async function clientTest() {
  let token = 'one', emitted = [], expired = 0, finishJson;
  let data = { tasks: [], attendance };
  class Store { constructor() { this.data = { rows: [], fetchedAt: null }; } read() { return this.data; } write(value) { this.data = value; } flush() {} }
  const module = { exports: {} }, mocks = {
    './paths': { tasksFile: () => 'unused' }, './jsonstore': { JsonStore: Store },
    './settings': { get: () => ({ sync: { serverUrl: 'https://example.test' } }) },
    './auth': { get: () => ({ token }), isSignedIn: () => true, authHeaders: () => ({}), markExpired: () => { expired++; } },
    './db': { peekOutbox: () => [] }, './log': { warn() {} }, './task-delta': require('./desktop/electron/lib/task-delta'),
  };
  let responseStatus = 200;
  vm.runInNewContext(read('desktop/electron/lib/tasks.js'), {
    module, exports: module.exports, require: name => name in mocks ? mocks[name] : require(name), AbortSignal, Date,
    fetch: async () => ({ status: responseStatus, ok: responseStatus < 400, json: async () => finishJson ? new Promise(resolve => { finishJson = () => resolve(data); }) : data }),
  });
  const tasks = module.exports; tasks.init(); tasks.on('attendance-state', value => emitted.push(value)); tasks.on('attendance-denied', () => emitted.push('denied'));
  await tasks.fetchTasks(); assert.equal(emitted[0], attendance);
  responseStatus = 403; data = { code: 'ACCOUNT_INACTIVE', error: 'Inactive' }; await tasks.fetchTasks(); assert.equal(expired, 1); assert.equal(emitted.at(-1), 'denied');
  finishJson = true; const pending = tasks.fetchTasks(); await new Promise(resolve => setImmediate(resolve)); token = 'two'; finishJson(); await pending;
  assert.equal(expired, 1, 'A late response cannot expire the newly signed-in account'); assert.equal(emitted.length, 2);
  console.log('PASS: client consumes attendance snapshots, clears denied confirmations and ignores late responses from another account');
}
(async () => { await serverTest(); await clientTest(); })().catch(error => { console.error(error); process.exitCode = 1; });
