'use strict';

const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { dutySegments, checkInState } = require('./check-ins-core.cjs');
const accountKey = token => createHash('sha256').update(token).digest('hex');
const scheduleKey = work => JSON.stringify([dutySegments(work), work?.workDays || '']);
const MAX_AGE = 15 * 60000;
function validSignal(data, now) {
  return data?.cache?.version === 1 && /^[a-f0-9]{64}$/.test(data.cache.revision || '')
    && Number.isFinite(Date.parse(data.cache.observedAt)) && Math.abs(now - Date.parse(data.cache.observedAt)) <= 120000
    && Array.isArray(data.recentPunches) && data.recentPunches.length <= 512
    && data.recentPunches.every(punch => typeof punch.id === 'string' && punch.id.length <= 128
      && Number.isFinite(Date.parse(punch.checkedInAt)) && Date.parse(punch.checkedInAt) <= now + 60000);
}
function coverage(data, work, at) {
  try { return checkInState(data?.recentPunches || data?.punches || [], work, new Date(at)); }
  catch { return { covered: false }; }
}

// Only a server-confirmed check-in is saved. Its validity is tied to the exact
// account, schedule and shift start. Existing task syncs renew a bounded lease.
class AttendanceCache {
  constructor({ store, now = Date.now, monotonicNow = () => performance.now(), onInvalidated = () => {}, onObserved = () => {} } = {}) {
    this.store = store;
    this.now = now;
    this.monotonicNow = monotonicNow; this.lastWall = now(); this.lastMono = monotonicNow();
    this.onInvalidated = onInvalidated; this.onObserved = onObserved;
    try { this.row = store?.read() || null; } catch { this.row = null; }
    this.observedAccount = this.row?.account;
    this.observedAt = this.row?.observedAt || 0;
  }
  clear(reason = 'cleared') {
    const hadProof = Boolean(this.row?.data);
    if (reason === 'access-denied') this.observedAt = Math.max(this.observedAt, this.now());
    this.row = this.observedAccount ? { schema: 2, tombstone: true, account: this.observedAccount, observedAt: this.observedAt } : null;
    try { this.store?.write(this.row || {}); this.store?.flush(); } catch { /* Cache is optional. */ }
    if (hadProof) this.onInvalidated(reason);
  }
  save(token, work, data) {
    const at = this.now();
    if (token && validSignal(data, at)) {
      const observedAt = Date.parse(data.cache.observedAt), account = accountKey(token);
      if (account === this.observedAccount && observedAt < this.observedAt) return false;
      this.observedAccount = account; this.observedAt = observedAt;
    }
    const state = coverage(data, work, at);
    if (!token || !work || data?.unavailable || !state.covered || (data?.cache && !validSignal(data, at))) {
      this.clear('not-confirmed'); return false;
    }
    this.row = { schema: 2, account: accountKey(token), schedule: scheduleKey(work), start: state.periodStart, verifiedAt: at,
      observedAt: validSignal(data, at) ? Date.parse(data.cache.observedAt) : 0, data };
    this.lastWall = at; this.lastMono = this.monotonicNow();
    try { this.store?.write(this.row); this.store?.flush(); } catch { /* Keep the in-memory proof. */ }
    return true;
  }
  get(token, work) {
    if (!this.row?.account || this.row.tombstone || !token || !work) return null;
    const wall = this.now(), mono = this.monotonicNow();
    const drift = Math.abs((wall - this.lastWall) - (mono - this.lastMono));
    this.lastWall = wall; this.lastMono = mono;
    const state = coverage(this.row.data, work, wall);
    if (this.row.schema !== 2 || this.row.account !== accountKey(token) || this.row.schedule !== scheduleKey(work)
      || !state.covered || this.row.start !== state.periodStart || !Number.isFinite(this.row.verifiedAt) || this.now() < this.row.verifiedAt) {
      this.clear('scope-changed'); return null;
    }
    if (drift > 60000 || wall - this.row.verifiedAt > MAX_AGE) { this.clear('needs-verification'); return null; }
    return this.row.data || null;
  }
  observe(token, work, data) {
    if (!token || !work || !validSignal(data, this.now())) return false; // Missing/old metadata cannot extend a lease.
    if (this.observedAccount === accountKey(token) && Date.parse(data.cache.observedAt) <= this.observedAt) return false;
    const previous = this.row?.data?.cache?.revision;
    const confirmed = this.save(token, work, data);
    if (previous !== data.cache.revision) this.onObserved(data);
    return confirmed;
  }
}

function encryptedStore(store, safeStorage, platform = process.platform) {
  const available = () => {
    try { return Boolean(safeStorage?.isEncryptionAvailable()) && (platform !== 'linux' || safeStorage.getSelectedStorageBackend?.() !== 'basic_text'); }
    catch { return false; }
  };
  return {
    read() {
      try { const row = store.read(); return available() && row?.encrypted ? JSON.parse(safeStorage.decryptString(Buffer.from(row.encrypted, 'base64'))) : {}; }
      catch { return {}; }
    },
    write(row) { store.write(available() ? { encrypted: safeStorage.encryptString(JSON.stringify(row)).toString('base64') } : {}); },
    flush() { store.flush(); },
  };
}
function createAttendanceCache(options = {}) {
  const { JsonStore } = require('./jsonstore');
  const paths = require('./paths');
  const { safeStorage } = require('electron');
  return new AttendanceCache({ ...options, store: encryptedStore(new JsonStore(paths.attendanceFile(), {}, { debounceMs: 0 }), safeStorage) });
}
module.exports = { AttendanceCache, createAttendanceCache, encryptedStore, validSignal, MAX_AGE };
