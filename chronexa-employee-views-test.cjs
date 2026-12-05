const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm'), { createHash } = require('node:crypto');
const read = file => fs.readFileSync(__dirname + '/' + file, 'utf8').replace(/^import .*;\r?\n/gm, '').replace(/export (async )?/g, '$1');
const dutyDayFor = require('./desktop/electron/lib/check-ins-core.cjs').dutyDayFor;
const base = { Date, URL, Headers, Response, createHash, console };
function load(source, names, context) { const module = { exports: {} }; vm.runInNewContext(source + `\nmodule.exports = { ${names} };`, { module, ...base, ...context }); return module.exports; }

// ---- Fake database -------------------------------------------------------
const plain = value => JSON.parse(JSON.stringify(value));
const deq = (a, b, m) => assert.deepEqual(plain(a), plain(b), m);
const at = (iso) => new Date(iso);
const mk = (id, start, active, idle, extra = {}) => ({ id, startedAt: at(start), endedAt: at(start), activeSeconds: active, idleSeconds: idle, stopReason: 'manual', taskNote: 'n' + id, externalTaskId: null, screenshotCount: 1, updatedAt: at(start), task: null, ...extra });
let rows = [
  mk('a', '2026-11-03T04:00:00Z', 3600, 60), mk('b', '2026-11-03T08:00:00Z', 1800, 120, { task: { id: 't1', title: 'Local task' } }),
  mk('c', '2026-11-03T09:00:00Z', 600, 0, { externalTaskId: 'ext1' }), mk('d', '2026-11-04T04:00:00Z', 900, 30),
  mk('e', '2026-11-03T05:00:00Z', 100, 0), mk('f', '2026-10-30T04:00:00Z', 7000, 0), mk('g', '2026-11-03T06:00:00Z', 500, 5),
];
const calls = { findMany: [], aggregate: 0, device: 0, fetchTasks: 0 };
const inWindow = (r, w) => w.OR ? w.OR.some(c => inWindow(r, c)) : r.userId === undefined && (!w.startedAt || ((!w.startedAt.gte || r.startedAt >= w.startedAt.gte) && (!w.startedAt.lt || r.startedAt < w.startedAt.lt)));
const pick = (r, select) => select ? Object.fromEntries(Object.keys(select).map(k => [k, k === 'userId' ? 'emp' : r[k]])) : r;
const prisma = {
  user: { findUnique: async () => ({ id: 'emp', name: 'Emp', email: 'emp@example.com', role: 'employee', active: true, avatarPath: null, createdAt: at('2026-01-01T00:00:00Z') }) },
  workSession: {
    findMany: async ({ where, select }) => { calls.findMany.push({ where, select }); return rows.filter(r => inWindow(r, where)).sort((a, b) => b.startedAt - a.startedAt).map(r => pick(r, select)); },
    aggregate: async ({ where }) => { calls.aggregate++; const list = rows.filter(r => inWindow(r, where)); return { _count: { _all: list.length }, _max: { updatedAt: list.reduce((m, r) => !m || r.updatedAt > m ? r.updatedAt : m, null) }, _sum: { activeSeconds: list.reduce((s, r) => s + r.activeSeconds, 0), idleSeconds: list.reduce((s, r) => s + r.idleSeconds, 0) } }; },
  },
  device: { findMany: async () => { calls.device++; return [{ id: 'd1', name: 'PC', platform: 'win32', lastSeenAt: at('2026-12-01T00:00:00Z'), diagnosticsAt: at('2026-12-01T00:00:00Z'), diagnostics: { schemaVersion: 1, appVersion: '1.2.24', os: 'win32', components: { app: { code: 'LOCAL_DATA_RECOVERED', failures: 1, lastFailure: '2026-12-01T00:00:00.000Z' }, sync: { code: 'FUTURE_CODE_FROM_NEWER_APP', failures: 2 } } } }]; } },
};
let policyVersion = 'v1';
const effectivePolicy = async () => ({ version: policyVersion, idle: { countIdleAsWork: true }, work: { segments: [{ start: '09:00', end: '17:00' }], dailyTargetHours: 8, workDays: '1,2,3,4,5' } });
const fetchTasks = async () => { calls.fetchTasks++; return [{ id: 'ext1', title: 'Hub task' }]; };
const source = read('server/src/lib/daily-totals.js') + '\n' + read('server/src/lib/overview.js').replace("const { fetchTasks } = await import('./bmos.js');", '');
const { employeeDetail } = load(source, 'employeeDetail', { prisma, effectivePolicy, dutyDayFor, fetchTasks });
const features = load(read('server/src/lib/update-version.js') + '\n' + read('server/src/lib/client-features.js'), 'isLeanClient, detailOptions, LEAN_CLIENT_VERSION', {});
const { sanitizeDiagnostics } = load(read('server/src/lib/diagnostics.js'), 'sanitizeDiagnostics', {});

// Fake "today" is not needed: month 2026-11 is within a year of any date this test runs in
// only if the clock is recent, so pin the clock for the range checks.
const RealDate = Date; const fixed = RealDate.parse('2026-12-05T06:00:00Z');
class FixedDate extends RealDate { constructor(...a) { super(...(a.length ? a : [fixed])); } static now() { return fixed; } }
base.Date = FixedDate;
const reload = () => ({ employeeDetail: load(source, 'employeeDetail', { Date: FixedDate, prisma, effectivePolicy, dutyDayFor, fetchTasks }).employeeDetail });

(async () => {
  const detailer = reload().employeeDetail;
  // Legacy payload is unchanged: all month sessions inline, sessionIds on days.
  const legacy = await detailer('emp', { month: '2026-11' });
  assert.equal(legacy.sessions.length, 6); assert.ok(legacy.daily.every(d => Array.isArray(d.sessionIds)));
  assert.equal(legacy.sessions.find(s => s.id === 'c').taskTitle, 'Hub task'); assert.equal(calls.fetchTasks, 1);
  assert.equal(legacy.sessionsPaged, undefined);

  // Lean summary: identical totals/daily numbers, no sessions, no task graph, minimal columns.
  calls.findMany.length = 0; calls.fetchTasks = 0;
  const summary = await detailer('emp', { month: '2026-11', summary: true });
  deq(summary.totals, legacy.totals); assert.equal(summary.totals.sessions, 6);
  deq(summary.daily.map(({ date, activeSeconds, idleSeconds, workSeconds }) => ({ date, activeSeconds, idleSeconds, workSeconds })), legacy.daily.map(({ date, activeSeconds, idleSeconds, workSeconds }) => ({ date, activeSeconds, idleSeconds, workSeconds })));
  assert.equal(summary.daily.reduce((n, d) => n + d.sessionCount, 0), 6);
  deq(summary.sessions, []); assert.equal(summary.sessionsPaged, true); assert.ok(summary.revision);
  assert.equal(calls.fetchTasks, 0, 'Month summary must not load task titles');
  assert.equal(calls.findMany.length, 1); assert.equal(calls.findMany[0].select.task, undefined); assert.equal(calls.findMany[0].select.taskNote, undefined);
  assert.equal(summary.countIdleAsWork, legacy.countIdleAsWork); assert.equal(summary.dailyTargetHours, 8);

  // Revision: unchanged month answers without loading sessions; any correction or policy change invalidates.
  calls.findMany.length = 0;
  const same = await detailer('emp', { month: '2026-11', summary: true, known: summary.revision });
  deq(same, { notModified: true, month: '2026-11', revision: summary.revision }); assert.equal(calls.findMany.length, 0);
  rows.find(r => r.id === 'a').activeSeconds += 60; rows.find(r => r.id === 'a').updatedAt = at('2026-11-20T00:00:00Z');
  const changed = await detailer('emp', { month: '2026-11', summary: true, known: summary.revision });
  assert.notEqual(changed.revision, summary.revision); assert.equal(changed.totals.activeSeconds, summary.totals.activeSeconds + 60);
  policyVersion = 'v2'; assert.notEqual((await detailer('emp', { month: '2026-11', summary: true })).revision, changed.revision); policyVersion = 'v1';

  // Day pagination: pages reassemble to exactly the legacy sessions of that duty day, same order and values.
  const fresh = await detailer('emp', { month: '2026-11' });
  const expected = fresh.sessions.filter(s => s.dutyDate === '2026-11-03');
  assert.equal(expected.length, 5);
  calls.fetchTasks = 0; let collected = [], cursor = 0, pages = 0;
  for (;;) { const page = await detailer('emp', { day: '2026-11-03', cursor, limit: 2 }); pages++; assert.equal(page.total, 5); assert.ok(page.sessions.length <= 2); collected.push(...page.sessions); if (page.nextCursor === null) break; cursor = page.nextCursor; }
  assert.equal(pages, 3); deq(collected, expected);
  assert.equal(calls.fetchTasks, 1, 'Titles resolved only for the page that needs an OS task');
  calls.fetchTasks = 0; const first = await detailer('emp', { day: '2026-11-03', cursor: 2, limit: 2 }); assert.equal(first.sessions.some(s => s.id === 'c'), false); assert.equal(calls.fetchTasks, 0, 'A page without OS tasks loads no task titles');
  assert.equal(first.sessions.length, 2); assert.equal(first.nextCursor, 4);
  assert.equal((await detailer('emp', { day: '2026-11-05' })).sessions.length, 0);
  for (const bad of ['2026-13-40', 'x', '2019-01-01', '2027-01-01']) assert.equal((await detailer('emp', { day: bad })).error, 'Choose a valid day');
  assert.equal((await detailer('emp', { day: '2026-11-03', limit: 99999 })).sessions.length, 5, 'Limit is clamped, not rejected');

  // Client classification.
  const req = (query = '', version) => ({ url: 'https://x.test/api?' + query, headers: new Headers(version ? { 'x-chronexa-version': version } : {}) });
  assert.equal(features.isLeanClient(req('', '1.2.24')), false); assert.equal(features.isLeanClient(req('')), false); assert.equal(features.isLeanClient(req('', 'garbage')), false);
  assert.equal(features.isLeanClient(req('', '1.2.25')), true); assert.equal(features.isLeanClient(req('', '1.3.0')), true); assert.equal(features.isLeanClient(req('lean=1')), true);
  deq(features.detailOptions(req('summary=1&month=2026-11', '1.2.24')).options, { month: '2026-11' }, 'Old clients cannot trigger lean shapes');
  assert.equal(features.detailOptions(req('summary=1&known=abc', '1.2.25')).options.summary, true);

  // Admin routes.
  let allowed = true, signedIn = true;
  const ctx = { trackingDeviceFromRequest: async () => signedIn ? { user: { id: 'mgr' } } : null, canReadTrackingUser: async (_actor, id) => allowed && id === 'emp', employeeDetail: detailer, prisma, sanitizeDiagnostics, effectivePolicy, detailOptions: features.detailOptions };
  const route = load(read('server/src/app/api/agent/admin/employees/[id]/route.js'), 'GET', ctx).GET;
  const diag = load(read('server/src/app/api/agent/admin/employees/[id]/diagnostics/route.js'), 'GET', ctx).GET;
  const params = id => ({ params: Promise.resolve({ id }) });
  calls.device = 0;
  const old = await (await route(req('month=2026-11', '1.2.24'), params('emp'))).json();
  assert.equal(old.diagnostics.length, 1, 'Installed clients keep receiving diagnostics'); assert.equal(old.sessions.length, 6); assert.ok(old.policyFingerprint);
  assert.equal(old.diagnostics[0].report.components.sync.code, null, 'Unknown code from a newer client is tolerated');
  assert.equal(old.diagnostics[0].report.components.app.code, 'LOCAL_DATA_RECOVERED');
  assert.equal(calls.device, 1);
  const unversioned = await (await route(req('month=2026-11'), params('emp'))).json(); assert.equal(unversioned.diagnostics.length, 1);
  calls.device = 0;
  const lean = await (await route(req('month=2026-11&summary=1', '1.2.25'), params('emp'))).json();
  assert.equal('diagnostics' in lean, false); assert.equal(calls.device, 0, 'Lean refresh never reads device reports'); deq(lean.sessions, []); assert.ok(lean.policyFingerprint);
  deq(lean.totals, legacy.totals.sessions ? (await detailer('emp', { month: '2026-11' })).totals : null, 'Totals identical to the legacy payload');
  const leanNoVersion = await (await route(req('month=2026-11&lean=1'), params('emp'))).json(); assert.equal('diagnostics' in leanNoVersion, false);
  const day = await (await route(req('lean=1&day=2026-11-03&limit=2'), params('emp'))).json(); assert.equal(day.sessions.length, 2); assert.equal(day.total, 5);
  assert.equal((await route(req('lean=1&day=nope'), params('emp'))).status, 400);
  const notModified = await (await route(req('lean=1&summary=1&month=2026-11&known=' + lean.revision), params('emp'))).json(); assert.equal(notModified.notModified, true);
  assert.equal(calls.device, 0);
  const oldDay = await (await route(req('month=2026-11&day=2026-11-03', '1.2.24'), params('emp'))).json(); assert.equal(oldDay.sessions.length, 6, 'day is ignored by old clients');

  // Diagnostics endpoint: payload and authorization.
  const report = await (await diag(req('', '1.2.25'), params('emp'))).json();
  assert.equal(report.diagnostics.length, 1); assert.match(report.policyFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(report.diagnostics[0].report.components.app.code, 'LOCAL_DATA_RECOVERED'); assert.equal(report.diagnostics[0].report.components.sync.code, null);
  calls.device = 0;
  assert.equal((await diag(req(''), params('someone-elses-employee'))).status, 404, 'Employee outside the manager scope is denied');
  assert.equal((await route(req('lean=1'), params('someone-elses-employee'))).status, 404);
  allowed = false; assert.equal((await diag(req(''), params('emp'))).status, 404); allowed = true;
  signedIn = false; assert.equal((await diag(req(''), params('emp'))).status, 401); assert.equal((await route(req(''), params('emp'))).status, 401); signedIn = true;
  assert.equal(calls.device, 0, 'No device data is read before authorization succeeds');

  // Self history route (Android employee view) shares the same shapes.
  let self = load(read('server/src/app/api/agent/activity/route.js'), 'GET', { deviceFromRequest: async () => ({ userId: 'emp' }), employeeDetail: detailer, todayForDevice: async () => ({}), detailOptions: features.detailOptions }).GET;
  assert.equal((await (await self(req('month=2026-11'), {})).json()).sessions.length, 6);
  const selfLean = await (await self(req('lean=1&summary=1&month=2026-11'), {})).json(); assert.equal(selfLean.sessionsPaged, true);
  assert.equal((await (await self(req('lean=1&day=2026-11-03'), {})).json()).total, 5);

  // Desktop reports recovered local data under a dedicated code.
  const store = { read: () => ({ owner: null, metrics: {} }), write() {}, flush() {} };
  const desktop = load(read('desktop/electron/lib/diagnostics.js').replace("'use strict';", ''), 'code', { require, process, setInterval, clearInterval });
  assert.equal(desktop.code('Recovered damaged local data'), 'LOCAL_DATA_RECOVERED'); assert.equal(desktop.code('Startup step tray failed'), 'FAILED'); void store;
  assert.equal(sanitizeDiagnostics({ schemaVersion: 1, appVersion: '1.2.25', components: { app: { code: 'LOCAL_DATA_RECOVERED' } } }).components.app.code, 'LOCAL_DATA_RECOVERED');
  assert.equal(sanitizeDiagnostics({ schemaVersion: 1, appVersion: '1.2.25', components: { app: { code: 'BRAND_NEW' } } }).components.app.code, null);
  console.log('PASS: lean employee payload, legacy payload for old clients, diagnostics authorization, unchanged totals, paginated day sessions, revision reuse, unknown codes tolerated');
})().catch(error => { console.error(error); process.exitCode = 1; });
