const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { AttendanceCache, encryptedStore, MAX_AGE } = require('./desktop/electron/lib/attendance-cache.cjs');
let wall = Date.parse('2026-11-21T09:00:00+06:00'), mono = 10000, saved = {}, invalidations = [], observed = [];
const work = { segments: [{ start: '09:00', end: '17:00' }], workDays: '1,2,3,4,5' };
const row = { id: 'punch-one', checkedInAt: new Date(wall).toISOString() };
const signal = (rows, at = wall) => ({ date: '2026-11-21', recentPunches: rows, cache: { version: 1, observedAt: new Date(at).toISOString(), revision: createHash('sha256').update(JSON.stringify(rows)).digest('hex') } });
const store = { read: () => structuredClone(saved), write: data => { saved = structuredClone(data); }, flush() {} };
const create = () => new AttendanceCache({ store, now: () => wall, monotonicNow: () => mono, onInvalidated: reason => invalidations.push(reason), onObserved: data => observed.push(data) });
const advance = ms => { wall += ms; mono += ms; };
let cache = create(); cache.save('token', work, signal([row]));
for (let i = 0; i < 120; i++) {
  advance(2 * 60000); cache.observe('token', work, signal([row]));
  assert.ok(cache.get('token', work), 'Existing task sync renews proof without a separate attendance request');
}
assert.equal(observed.length, 0, 'Identical snapshots do not rebroadcast unchanged UI data');
const stale = signal([row]); advance(1000); cache.observe('token', work, signal([]));
assert.equal(cache.get('token', work), null, 'Deleted/invalidated attendance is no longer confirmed');
assert.equal(invalidations.length, 1); assert.equal(observed.at(-1).recentPunches.length, 0);
assert.equal(cache.observe('token', work, stale), false, 'Delayed old snapshot cannot restore a revoked confirmation');
cache = create(); assert.equal(cache.observe('token', work, stale), false, 'Revocation high-water mark survives restart');
advance(1000); cache.observe('token', work, signal([row])); assert.ok(cache.get('token', work), 'A genuinely newer correction can restore confirmation');
advance(MAX_AGE + 1); assert.equal(cache.get('token', work), null, 'No indefinite trust while server is unavailable');
advance(1000); cache.observe('token', work, signal([row]));
const old = signal([row], wall - 121000); advance(1000); assert.equal(cache.observe('token', work, old), false);
advance(MAX_AGE); assert.equal(cache.get('token', work), null, 'Stale metadata cannot renew the lease');
advance(1000); cache.observe('token', work, signal([row])); wall += 120000;
assert.equal(cache.get('token', work), null, 'Forward clock jump relative to monotonic time invalidates cache'); mono += 120000;
advance(1000); cache.observe('token', work, signal([row]));
assert.equal(cache.get('other-token', work), null, 'Proof cannot cross accounts');
advance(1000); cache.observe('token', work, signal([row])); cache.clear('access-denied');
assert.equal(cache.get('token', work), null);
assert.equal(cache.observe('token', work, signal([row], wall - 1000)), false, 'Earlier responses cannot undo an access denial');
assert.equal(cache.observe(null, work, signal([row])), false);

// Exercise real authenticated encryption in the persistence adapter.
const { randomBytes, createCipheriv, createDecipheriv } = require('node:crypto'); const key = randomBytes(32);
const crypto = {
  isEncryptionAvailable: () => true,
  encryptString(text) { const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv); const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), body]); },
  decryptString(data) { const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12)); decipher.setAuthTag(data.subarray(12, 28)); return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8'); },
};
const disk = { read: () => saved, write: value => { saved = value; }, flush() {} };
const protectedStore = encryptedStore(disk, crypto); protectedStore.write({ account: 'private', data: signal([row]) });
assert.ok(!JSON.stringify(saved).includes('punch-one')); assert.equal(protectedStore.read().account, 'private');
const bytes = Buffer.from(saved.encrypted, 'base64'); bytes[bytes.length - 1] ^= 1; saved.encrypted = bytes.toString('base64');
assert.deepEqual(protectedStore.read(), {}, 'Modified ciphertext cannot create a confirmation');
const unavailable = encryptedStore(disk, { isEncryptionAvailable: () => false }); unavailable.write({ data: signal([row]) });
assert.deepEqual(saved, {}, 'No plaintext persistence when OS encryption is unavailable');
encryptedStore(disk, { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'basic_text' }, 'linux').write({ private: 'never-plaintext' });
assert.deepEqual(saved, {}, 'Linux basic_text is not accepted as secure persistence');
console.log('PASS: correction/deletion invalidation, out-of-order/restart protection, bounded offline lease, stale metadata, clock jumps, account/access denial and encrypted persistence');
