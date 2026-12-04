const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { AttendanceCache } = require('./desktop/electron/lib/attendance-cache.cjs');
const core = require('./desktop/electron/lib/check-ins-core.cjs');
const time = clock => Date.parse(`2026-11-20T${clock}:00+06:00`);
const single = { segments: [{ start: '09:00', end: '17:00' }], workDays: '1,2,3,4,5' };
const multiple = { ...single, segments: [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }] };
const overnight = { ...single, segments: [{ start: '20:00', end: '04:00' }] };
const punches = (...stamps) => ({ recentPunches: stamps.map(stamp => ({ id: String(stamp), checkedInAt: new Date(stamp).toISOString() })) });
const fresh = data => ({ ...data, cache: { version: 1, revision: require('node:crypto').createHash('sha256').update(JSON.stringify(data.recentPunches)).digest('hex'), observedAt: new Date(now).toISOString() } });
let now = time('09:00'), saved = {};
const store = { read: () => structuredClone(saved), write: row => { saved = structuredClone(row); }, flush() {} };
const cache = () => new AttendanceCache({ store, now: () => now, monotonicNow: () => now });

function coverageTests() {
  const morning = punches(time('09:00'));
  for (const clock of ['09:00', '12:30', '17:00', '23:59']) assert.equal(core.checkInState(morning.recentPunches, single, new Date(time(clock))).covered, true, `Single shift remains checked in at ${clock}`);
  assert.equal(core.checkInState(morning.recentPunches, single, new Date('2026-11-21T00:00:00+06:00')).covered, false);
  for (const clock of ['09:00', '12:00', '13:59']) assert.equal(core.checkInState(morning.recentPunches, multiple, new Date(time(clock))).covered, true, `First shift covers its break at ${clock}`);
  assert.equal(core.checkInState(morning.recentPunches, multiple, new Date(time('14:00'))).covered, false, 'Second shift needs a separate check-in');
  const early = punches(time('08:30'), time('13:30'));
  assert.equal(core.checkInState(early.recentPunches, multiple, new Date(time('13:45'))).period, 1, 'An early second-shift punch takes priority');
  assert.equal(core.checkInState(early.recentPunches, multiple, new Date(time('23:59'))).covered, true);
  const night = punches(time('20:00'));
  assert.equal(core.checkInState(night.recentPunches, overnight, new Date('2026-11-21T03:59:00+06:00')).covered, true, 'Overnight check-in survives midnight');
  assert.equal(core.checkInState(night.recentPunches, overnight, new Date('2026-11-21T10:00:00+06:00')).covered, true, 'Overnight overtime reuses its shift until the next shift starts');
  assert.equal(core.checkInState(night.recentPunches, overnight, new Date('2026-11-21T20:00:00+06:00')).covered, false, 'Next night requires a new check-in');
  console.log('PASS: whole-day single shift, break/overtime coverage, separate shifts, early second shift and overnight boundaries');
}
function cacheTests() {
  now = time('09:00'); let proof = cache(); const data = punches(now);
  proof.save('account-token', single, data);
  assert.ok(!JSON.stringify(saved).includes('account-token'), 'Cache must not store the device token');
  now = time('09:12'); assert.deepEqual(proof.get('account-token', single), data);
  proof = cache(); assert.deepEqual(proof.get('account-token', single), data, 'App restart reuses a confirmed check-in');
  now = time('09:16'); assert.equal(proof.get('account-token', single), null, 'No server signal for 15 minutes requires verification');
  now = time('23:59'); proof.observe('account-token', single, fresh(data)); assert.ok(proof.get('account-token', single));
  now = Date.parse('2026-11-21T00:00:00+06:00'); assert.equal(proof.get('account-token', single), null);
  now = time('09:00'); saved = {}; proof = cache(); proof.save('account-token', multiple, data);
  now = time('13:59'); proof.observe('account-token', multiple, fresh(data)); assert.deepEqual(proof.get('account-token', multiple).recentPunches, data.recentPunches);
  now = time('14:00'); assert.equal(proof.get('account-token', multiple), null);
  const second = punches(time('09:00'), time('14:00')); proof.save('account-token', multiple, second);
  now = time('23:59'); proof.observe('account-token', multiple, fresh(second)); assert.deepEqual(cache().get('account-token', multiple).recentPunches, second.recentPunches);
  assert.equal(proof.get('other-account', multiple), null, 'No reuse across accounts');
  now = time('09:00'); saved = {}; proof = cache(); proof.save('account-token', single, data);
  assert.equal(proof.get('account-token', { ...single, segments: [{ start: '10:00', end: '18:00' }] }), null, 'Changed duty schedule invalidates proof');
  proof.save('account-token', single, data); now = time('08:59'); assert.equal(proof.get('account-token', single), null, 'Clock rollback invalidates proof');
  now = time('09:00'); proof.save('account-token', single, punches()); assert.equal(proof.get('account-token', single), null, 'Unconfirmed attendance is never retained');
  proof.save('account-token', single, data); saved.data = { recentPunches: [{ checkedInAt: 'broken' }] };
  assert.equal(cache().get('account-token', single), null, 'Corrupt cache falls back to server verification');
  now = time('20:00'); proof.save('account-token', overnight, punches(now)); now = Date.parse('2026-11-21T03:00:00+06:00');
  proof.observe('account-token', overnight, fresh(punches(time('20:00')))); assert.ok(cache().get('account-token', overnight));
  console.log('PASS: persistent account/schedule/shift cache, midnight rollover, account changes, corrupt data and clock rollback');
}
async function mainTests() {
  now = time('09:00'); saved = {}; let work = single, calls = 0, server = punches();
  class Clock extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } }
  const context = {
    Date: Clock, structuredClone, AbortSignal, trackingAccount: 'token', attendanceCache: null, attendanceRevision: 0, attendanceProof: cache(),
    auth: { get: () => ({ token: 'token' }), isSignedIn: () => true, authHeaders: () => ({}) },
    settings: { get: () => ({ work, sync: { serverUrl: 'https://example.test' } }) }, windows: { broadcast() {} },
    require: name => { assert.equal(name, './lib/check-ins-core.cjs'); return { checkInState: (rows, cfg) => core.checkInState(rows, cfg, new Date(now)) }; },
    fetch: async (_url, options) => { calls++; if (options.method === 'POST') server = punches(...server.recentPunches.map(row => Date.parse(row.checkedInAt)), now); return { ok: true, status: 200, json: async () => fresh(server) }; },
  };
  const main = fs.readFileSync(path.join(__dirname, 'desktop/electron/main.js'), 'utf8');
  const block = main.slice(main.indexOf('function coveredAttendance'), main.indexOf('function refreshTrackedToday'));
  const api = vm.runInNewContext(block + '\n({ attendanceRequest, ensureCheckedIn })', context);
  await api.attendanceRequest('POST'); assert.equal(calls, 1);
  for (let hour = 10; hour <= 23; hour++) {
    now = time(`${hour}:15`);
    context.attendanceProof.observe('token', work, fresh(server));
    await api.ensureCheckedIn(); await api.attendanceRequest('GET'); await api.attendanceRequest('POST');
  }
  assert.equal(calls, 1, 'Repeated resume/focus/check-in actions make no more attendance calls that day');
  context.attendanceProof = cache(); await api.ensureCheckedIn(); assert.equal(calls, 1, 'Restart preserves proof');
  await api.attendanceRequest('GET', '', { force: true }); assert.equal(calls, 2, 'Manual refresh can explicitly reverify');
  now = Date.parse('2026-11-21T09:00:00+06:00'); await assert.rejects(api.ensureCheckedIn(), /Check in for this duty period/); assert.equal(calls, 3, 'Next day verifies without automatically creating a check-in');
  await api.attendanceRequest('POST'); assert.equal(calls, 4);
  now = time('09:00'); work = multiple; server = punches(); saved = {}; context.attendanceProof = cache(); context.attendanceCache = null;
  await api.attendanceRequest('POST'); const first = calls;
  now = time('13:59'); context.attendanceProof.observe('token', work, fresh(server)); await api.ensureCheckedIn(); assert.equal(calls, first);
  now = time('14:00'); await assert.rejects(api.ensureCheckedIn(), /Check in for this duty period/); assert.equal(calls, first + 1);
  await api.attendanceRequest('POST'); assert.equal(calls, first + 2);
  now = time('22:00'); context.attendanceProof.observe('token', work, fresh(server)); await api.ensureCheckedIn(); assert.equal(calls, first + 2, 'Second shift/overtime reuses its own proof');
  let release; const delayed = new Promise(resolve => { release = resolve; }); let concurrent = 0;
  context.fetch = async () => {
    const order = ++concurrent, data = order === 1 ? punches() : punches(time('14:00'));
    if (order === 1) await delayed;
    return { ok: true, status: 200, json: async () => data };
  };
  const older = api.attendanceRequest('GET', '', { force: true });
  await api.attendanceRequest('GET', '', { force: true }); release(); assert.ok((await older).recentPunches.length);
  assert.ok(context.attendanceProof.get('token', work), 'An older negative response cannot clear a newly confirmed shift');
  console.log('PASS: real Electron attendance path makes one check-in call per confirmed shift; later resumes/focus use local proof, explicit refresh and next-shift verification work');
}
(async () => { coverageTests(); cacheTests(); await mainTests(); })().catch(error => { console.error(error); process.exitCode = 1; });
