const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const crypto = require('node:crypto');
const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8');
const plain = file => read(file).replace(/^import .*;\r?$/gm, '').replace(/export /g, '');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

/* ------------------------------ server side ------------------------------ */
function makeServer({ supported = true, screenshotsEnabled = true, sessions = {} } = {}) {
  const objects = new Map(), rows = new Map(), calls = [];
  let n = 0;
  const ctx = {
    path, Date, Math, Number, String, Boolean, Buffer, Promise, Object, Array,
    prisma: {
      screenshot: {
        findUnique: async ({ where }) => rows.get(`${where.userId_clientId.userId}:${where.userId_clientId.clientId}`) || null,
        upsert: async ({ where, create }) => { const k = `${where.userId_clientId.userId}:${where.userId_clientId.clientId}`; const row = { ...(rows.get(k) || { id: `row${++n}` }), ...create }; rows.set(k, row); return row; },
      },
      workSession: { findUnique: async ({ where }) => sessions[where.id] || null },
    },
    effectivePolicy: async () => ({ screenshots: { enabled: screenshotsEnabled } }),
    directUploadsSupported: () => supported,
    DIRECT_UPLOAD_TTL_SECONDS: 300,
    presignUpload: (ref, o) => { calls.push(['presign', ref, o]); return `https://r2.invalid/${ref}?sig`; },
    pendingReference: key => `r2:p/pending/${key}`,
    finalReference: key => `r2:p/${key}`,
    headObject: async ref => { const o = objects.get(ref); return o ? { size: o.bytes.length, contentType: o.type } : null; },
    readObjectHead: async ref => objects.get(ref).bytes.subarray(0, 2),
    copyObject: async (a, b) => { calls.push(['copy', a, b]); objects.set(b, objects.get(a)); },
    removeObject: async ref => { calls.push(['remove', ref]); objects.delete(ref); },
  };
  const api = vm.runInNewContext(plain('server/src/lib/direct-upload.js') + '\n({grantScreenshotUpload,finalizeScreenshotUpload})', ctx);
  return { api, objects, rows, calls };
}
const device = { userId: 'u1', user: { overrides: {} } };
const meta = { id: 'shot-1', capturedAt: '2026-12-04T10:00:00Z', bytes: JPEG.length, sessionId: 's1' };

async function serverTests() {
  // Authorization / limits
  let s = makeServer({ sessions: { s1: { id: 's1', userId: 'u2' } } });
  assert.equal((await s.api.grantScreenshotUpload(device, meta)).status, 403, "Another user's session is denied");
  s = makeServer({ screenshotsEnabled: false });
  assert.equal((await s.api.grantScreenshotUpload(device, meta)).status, 403, 'Policy off is denied');
  s = makeServer();
  assert.equal((await s.api.grantScreenshotUpload(device, { ...meta, bytes: 9 * 1024 * 1024 })).status, 413, 'Oversize is denied');
  assert.equal((await s.api.grantScreenshotUpload(device, { ...meta, bytes: 100, contentType: 'text/html' })).status, 415);
  assert.equal(s.calls.length, 0, 'Denied grants never presign');
  s = makeServer({ supported: false });
  assert.equal((await s.api.grantScreenshotUpload(device, meta)).status, 501, 'Local driver disables the direct flow');
  assert.equal((await s.api.finalizeScreenshotUpload(device, meta)).status, 501);

  // Server-chosen key: hostile client fields cannot influence it
  s = makeServer({ sessions: { s1: { id: 's1', userId: 'u1' } } });
  const grant = await s.api.grantScreenshotUpload(device, { ...meta, id: '../../etc/x', key: 'evil/key', storagePath: 'evil', userId: 'u2' });
  assert.equal(grant.status, 200);
  const presign = s.calls.find(c => c[0] === 'presign');
  assert.equal(presign[1], 'r2:p/pending/screenshots/u1/2026-12-04/.._.._etc_x.jpg');
  assert.equal(presign[2].contentLength, JPEG.length); assert.equal(presign[2].contentType, 'image/jpeg'); assert.ok(presign[2].expires <= 300);
  assert.ok(new Date(grant.body.expiresAt) - Date.now() <= 300000 + 1000);

  // Finalize: missing -> retryable, nothing stored
  s = makeServer();
  const fin = { ...meta, sessionId: undefined };
  let r = await s.api.finalizeScreenshotUpload(device, fin);
  assert.equal(r.status, 409); assert.equal(r.body.retry, true); assert.equal(s.rows.size, 0, 'Missing object is not stored');
  // Size mismatch / wrong type / bad magic
  const pend = 'r2:p/pending/screenshots/u1/2026-12-04/shot-1.jpg';
  s.objects.set(pend, { bytes: Buffer.concat([JPEG, JPEG]), type: 'image/jpeg' });
  assert.equal((await s.api.finalizeScreenshotUpload(device, fin)).status, 422); assert.equal(s.rows.size, 0); assert.ok(!s.objects.has(pend), 'Mismatched object is discarded');
  s.objects.set(pend, { bytes: JPEG, type: 'text/html' });
  assert.equal((await s.api.finalizeScreenshotUpload(device, fin)).status, 422);
  s.objects.set(pend, { bytes: Buffer.from([1, 2, 3, 4, 5, 6, 7]), type: 'image/jpeg' });
  assert.equal((await s.api.finalizeScreenshotUpload(device, fin)).status, 422, 'JPEG magic number is checked');
  // Happy path then idempotent retry
  s.objects.set(pend, { bytes: JPEG, type: 'image/jpeg' });
  r = await s.api.finalizeScreenshotUpload(device, fin);
  assert.equal(r.status, 200); assert.equal(s.rows.size, 1);
  const row = [...s.rows.values()][0];
  assert.equal(row.storagePath, 'r2:p/screenshots/u1/2026-12-04/shot-1.jpg'); assert.equal(row.bytes, JPEG.length);
  assert.ok(s.objects.has(row.storagePath) && !s.objects.has(pend), 'Object promoted from staging');
  const again = await s.api.finalizeScreenshotUpload(device, fin);
  assert.equal(again.body.id, r.body.id); assert.equal(s.rows.size, 1, 'Finalize is idempotent');
  assert.equal(s.calls.filter(c => c[0] === 'copy').length, 1);
  const regrant = await s.api.grantScreenshotUpload(device, fin);
  assert.equal(regrant.body.alreadyStored, true); assert.equal(regrant.body.id, r.body.id, 'Grant for a stored screenshot hands back the row');
  // Crash after copy but before the row: retry succeeds from the final key
  s = makeServer();
  s.objects.set('r2:p/screenshots/u1/2026-12-04/shot-1.jpg', { bytes: JPEG, type: 'image/jpeg' });
  assert.equal((await s.api.finalizeScreenshotUpload(device, fin)).status, 200); assert.equal(s.rows.size, 1);
  // Thumbnail promoted with the image
  s = makeServer();
  s.objects.set(pend, { bytes: JPEG, type: 'image/jpeg' });
  s.objects.set(`${pend}.thumb.jpg`, { bytes: JPEG, type: 'image/jpeg' });
  assert.equal((await s.api.finalizeScreenshotUpload(device, { ...fin, thumbnailBytes: JPEG.length })).status, 200);
  assert.ok(s.objects.has('r2:p/screenshots/u1/2026-12-04/shot-1.jpg.thumb.jpg'));
  console.log('PASS: grant authorization/limits, server-chosen keys, finalize verification, idempotency and retryable missing uploads');
}

function presignTests() {
  const { presignUrl } = vm.runInNewContext(plain('server/src/lib/sigv4-presign.js') + '\n({presignUrl})', { createHmac: crypto.createHmac, createHash: crypto.createHash, encodeURIComponent, Object, String, Date });
  const url = presignUrl({ method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', expires: 86400, now: new Date('2013-05-24T00:00:00Z') });
  assert.match(url, /X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404$/, 'Matches the AWS documented SigV4 vector');
  const put = presignUrl({ host: 'a.r2.invalid', path: '/b/k.jpg', accessKeyId: 'ak', secretAccessKey: 'sk', headers: { 'content-type': 'image/jpeg', 'content-length': 5 } });
  assert.match(put, /X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost/); assert.match(put, /X-Amz-Expires=300/);
  // storage.js: local driver never offers direct uploads, R2 does and caps expiry
  const load = env => vm.runInNewContext(plain('server/src/lib/storage.js') + '\n({directUploadsSupported,presignUpload})', { fs: {}, path, createReadStream() {}, Readable: {}, presignUrl, process: { env, cwd: () => '/' }, Boolean, Math, Date, URL, Error, Buffer });
  assert.equal(load({}).directUploadsSupported(), false);
  assert.equal(load({ STORAGE_DRIVER: 'local', R2_ENDPOINT: 'https://x.invalid', R2_ACCESS_KEY_ID: 'a', R2_SECRET_ACCESS_KEY: 'b', R2_BUCKET: 'c' }).directUploadsSupported(), false);
  const r2 = load({ R2_ENDPOINT: 'https://x.invalid', R2_ACCESS_KEY_ID: 'a', R2_SECRET_ACCESS_KEY: 'b', R2_BUCKET: 'c' });
  assert.equal(r2.directUploadsSupported(), true);
  assert.match(r2.presignUpload('r2:chronexa/pending/screenshots/u/d/i.jpg', { contentType: 'image/jpeg', contentLength: 3, expires: 99999 }), /^https:\/\/x\.invalid\/c\/chronexa\/pending\/screenshots\/u\/d\/i\.jpg\?.*X-Amz-Expires=300/);
  console.log('PASS: SigV4 presigning matches the AWS vector; local driver disables direct uploads');
}

async function cleanupTests() {
  const removed = [];
  const api = vm.runInNewContext(plain('server/src/lib/retention.js') + '\n({purgeStalePendingUploads})', { prisma: {}, Date, Math, Number, process: { env: {} }, removeScreenshot() {}, removeObject() {}, listStalePending() {}, directUploadsSupported: () => true, deleteDriveFile() {} });
  let cutoff;
  const out = await api.purgeStalePendingUploads({ list: async c => { cutoff = c; return ['r2:a', 'r2:b']; }, remove: async r => { if (r === 'r2:a') throw new Error('x'); removed.push(r); } });
  assert.deepEqual(removed, ['r2:b']); assert.equal(out.failed, 1); assert.ok(Date.now() - cutoff >= 24 * 3600 * 1000 - 1000);
  assert.equal((await api.purgeStalePendingUploads({ supported: false })).skipped, true);
  assert.match(read('server/src/app/api/cron/purge-screenshots/route.js'), /purgeStalePendingUploads/);
  console.log('PASS: abandoned staged uploads are swept by the existing cron');
}

function legacyTests() {
  const legacy = read('server/src/app/api/agent/screenshots/route.js');
  assert.match(legacy, /await request\.formData\(\)/); assert.match(legacy, /putScreenshot\(key, bytes\)/); assert.doesNotMatch(legacy, /grant|finalize|presign/i);
  console.log('PASS: legacy multipart endpoint is untouched');
}

/* ------------------------------ desktop side ----------------------------- */
function makeSync({ responses }) {
  const events = [], uploaded = [], fetches = [];
  const files = { '/s.jpg': JPEG, '/t.jpg': Buffer.from([0xff, 0xd8, 9]) };
  const sync = (() => {
    const module = { exports: {} };
    const mocks = {
      'node:fs': { existsSync: p => p in files, promises: { readFile: async p => files[p] } },
      './settings': { get: () => ({ sync: { enabled: true, serverUrl: 'https://srv.invalid', uploadScreenshots: true } }) },
      './auth': { get: () => ({ token: 't' }), isSignedIn: () => true, authHeaders: () => ({ authorization: 'Bearer t' }), markExpired() {} },
      './recorder': {}, './log': { info() {}, warn() {}, error() {} }, './update-policy': {},
      './db': { getScreenshot: () => ({ id: 'shot-1', capturedAt: '2026-12-04T10:00:00Z', filePath: '/s.jpg', thumbPath: '/t.jpg', uploaded: false }), markScreenshotUploaded: (id, url) => { events.push('mark'); uploaded.push([id, url]); } },
    };
    const fetchMock = async (url, init = {}) => {
      fetches.push({ url, method: init.method, headers: init.headers, body: init.body });
      const r = responses(url, init, events);
      return { ok: r.status < 400, status: r.status, headers: { get: () => null }, clone() { return this; }, json: async () => r.body || {} };
    };
    vm.runInNewContext(read('desktop/electron/lib/sync.js'), { module, exports: module.exports, console, Date, Buffer, AbortSignal, FormData, Blob, setInterval, clearInterval, fetch: fetchMock, require: n => n in mocks ? mocks[n] : require(n) });
    return module.exports;
  })();
  return { sync, events, uploaded, fetches };
}

async function desktopTests() {
  // Direct flow: ack before the local row is marked uploaded
  let t = makeSync({ responses: (url, init, events) => {
    if (url.endsWith('/grant')) return { status: 200, body: { direct: true, upload: { url: 'https://r2.invalid/a', headers: { 'content-type': 'image/jpeg' } }, thumbnail: { url: 'https://r2.invalid/b', headers: {} } } };
    if (url.startsWith('https://r2.invalid')) { events.push(`put ${url}`); return { status: 200 }; }
    if (url.endsWith('/finalize')) { events.push('finalize'); return { status: 200, body: { url: '/api/image/x' } }; }
    throw new Error(`unexpected ${url}`);
  } });
  await t.sync.pushScreenshot('shot-1');
  assert.deepEqual(t.events, ['put https://r2.invalid/a', 'put https://r2.invalid/b', 'finalize', 'mark'], 'Marked uploaded only after finalize ack');
  assert.ok(!t.fetches.some(f => f.url === 'https://srv.invalid/api/agent/screenshots'), 'No proxied upload');
  assert.ok(!t.fetches.filter(f => f.url.startsWith('https://r2.invalid')).some(f => f.headers.authorization), 'Device token never sent to storage');

  // Finalize says object missing -> error, not marked, retried by the outbox
  t = makeSync({ responses: url => url.endsWith('/grant') ? { status: 200, body: { direct: true, upload: { url: 'https://r2.invalid/a', headers: {} } } } : url.endsWith('/finalize') ? { status: 409 } : { status: 200 } });
  await assert.rejects(t.sync.pushScreenshot('shot-1'), /409/); assert.equal(t.uploaded.length, 0);

  // Storage rejects or is unreachable (firewall, signature) -> same item goes
  // through the server, nothing is marked before that ack, and the direct path
  // pauses instead of failing every screenshot.
  for (const failure of [{ status: 403 }, { status: 503 }, 'network']) {
    t = makeSync({ responses: url => {
      if (url.endsWith('/grant')) return { status: 200, body: { direct: true, upload: { url: 'https://r2.invalid/a', headers: {} } } };
      if (url.startsWith('https://r2.invalid')) { if (failure === 'network') throw new TypeError('fetch failed'); return failure; }
      if (url.endsWith('/api/agent/screenshots')) return { status: 200, body: { url: '/api/image/old' } };
      throw new Error(`unexpected ${url}`);
    } });
    await t.sync.pushScreenshot('shot-1');
    assert.deepEqual(t.uploaded, [['shot-1', '/api/image/old']], 'Storage failure falls back to the multipart endpoint');
    assert.ok(!t.fetches.some(f => f.url.endsWith('/finalize')), 'No finalize without stored bytes');
    await t.sync.pushScreenshot('shot-1');
    assert.equal(t.fetches.filter(f => f.url.endsWith('/grant')).length, 1, 'Direct path paused after a storage failure');
  }
  // Both paths failing -> nothing marked, the outbox retries
  t = makeSync({ responses: url => url.endsWith('/grant') ? { status: 200, body: { direct: true, upload: { url: 'https://r2.invalid/a', headers: {} } } } : { status: 503 } });
  await assert.rejects(t.sync.pushScreenshot('shot-1'), /503/); assert.equal(t.uploaded.length, 0);

  // Unsupported server (404/501) -> legacy path, and the probe is not repeated
  for (const status of [404, 410, 501]) {
    t = makeSync({ responses: url => url.endsWith('/grant') ? { status } : url.endsWith('/api/agent/screenshots') ? { status: 200, body: { url: '/api/image/old' } } : { status: 500 } });
    await t.sync.pushScreenshot('shot-1');
    assert.deepEqual(t.uploaded, [['shot-1', '/api/image/old']]);
    assert.ok(t.fetches.find(f => f.url.endsWith('/api/agent/screenshots')).body instanceof FormData, 'Legacy multipart upload used');
    await t.sync.pushScreenshot('shot-1');
    assert.equal(t.fetches.filter(f => f.url.endsWith('/grant')).length, 1, 'Unsupported result is remembered');
  }
  // Legacy failure still leaves the item unacknowledged
  t = makeSync({ responses: url => url.endsWith('/grant') ? { status: 501 } : { status: 500 } });
  await assert.rejects(t.sync.pushScreenshot('shot-1')); assert.equal(t.uploaded.length, 0);
  console.log('PASS: desktop direct flow, ack-before-delete, retries and fallback to the multipart endpoint');
}

(async () => { await serverTests(); presignTests(); await cleanupTests(); legacyTests(); await desktopTests(); })().catch(e => { console.error(e); process.exit(1); });
