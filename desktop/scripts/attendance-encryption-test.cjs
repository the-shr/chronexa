const { app, safeStorage } = require('electron');
const assert = require('node:assert/strict');
const { encryptedStore } = require('../electron/lib/attendance-cache.cjs');
function result(value) { if (process.env.CHRONEXA_ENCRYPTION_RESULT) require('node:fs').writeFileSync(process.env.CHRONEXA_ENCRYPTION_RESULT, JSON.stringify(value)); }
app.whenReady().then(() => {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('OS encryption unavailable on this machine');
  let disk;
  const store = encryptedStore({ read: () => disk, write: row => { disk = row; }, flush() {} }, safeStorage);
  store.write({ schema: 2, private: 'attendance-test' });
  assert.ok(disk.encrypted); assert.ok(!JSON.stringify(disk).includes('attendance-test'));
  assert.equal(store.read().private, 'attendance-test');
  const bytes = Buffer.from(disk.encrypted, 'base64'); bytes[bytes.length - 1] ^= 1; disk.encrypted = bytes.toString('base64');
  assert.deepEqual(store.read(), {});
  console.log('PASS: actual Electron OS encryption round-trip and modified-cache rejection');
  result({ ok: true, platform: process.platform });
  app.exit(0);
}).catch(error => { result({ ok: false, error: error.message }); console.error(error); app.exit(1); });
