const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chronexa-recovery-'));
try {
  const { JsonStore } = require('./desktop/electron/lib/jsonstore');
  const file = path.join(root, 'atomic.json');
  fs.writeFileSync(file, '{broken');
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ hours: 3 }));
  assert.deepEqual(new JsonStore(file, {}).read(), { hours: 3 }, 'A complete interrupted write must be recovered');
  fs.writeFileSync(`${file}.tmp`, '{broken');
  fs.writeFileSync(`${file}.bak`, JSON.stringify({ hours: 2 }));
  assert.deepEqual(new JsonStore(file, {}).read(), { hours: 2 }, 'Backup must survive a corrupt primary write');
  fs.rmSync(`${file}.bak`);
  const { takeRecoveries } = require('./desktop/electron/lib/jsonstore');
  takeRecoveries();
  assert.deepEqual(new JsonStore(file, { hours: 0 }).read(), { hours: 0 }, 'Unrecoverable data must not stop the app at every launch');
  const setAside = fs.readdirSync(root).filter(name => name.includes('.corrupt-'));
  assert.equal(setAside.length, 2, 'Every damaged copy must be kept, never deleted');
  assert.equal(fs.readFileSync(path.join(root, setAside.find(name => name.startsWith('atomic.json.corrupt-'))), 'utf8'), '{broken');
  assert.ok(!fs.existsSync(file) && !fs.existsSync(`${file}.tmp`), 'Damaged copies must not be re-read at the next launch');
  assert.equal(takeRecoveries()[0].file, 'atomic.json', 'A recovery must be reported to diagnostics');
  assert.deepEqual(new JsonStore(file, { hours: 0 }).read(), { hours: 0 }, 'The next launch starts cleanly');

  const { RowJournal } = require('./desktop/electron/lib/row-journal');
  const journalFile = path.join(root, 'rows.json');
  fs.writeFileSync(journalFile, JSON.stringify({ rows: [{ id: 'a', v: 1 }] }));
  fs.writeFileSync(`${journalFile}.journal`, `${JSON.stringify({ put: { id: 'b', v: 2 } })}\n{"put":{"id":"c"\n${JSON.stringify({ put: { id: 'a', v: 3 } })}\n`);
  const journal = new RowJournal(journalFile, { rows: [] });
  assert.deepEqual(journal.read().rows.map(row => [row.id, row.v]).sort(), [['a', 3], ['b', 2]], 'A damaged journal line must not discard the records around it');
  assert.equal(fs.statSync(`${journalFile}.journal`).size, 0, 'Good records are folded into the snapshot');
  assert.ok(fs.readdirSync(root).some(name => name.startsWith('rows.json.journal.corrupt-')), 'The damaged journal is kept');
  assert.deepEqual(new RowJournal(journalFile, { rows: [] }).read().rows.map(row => [row.id, row.v]).sort(), [['a', 3], ['b', 2]], 'The next launch reads the repaired snapshot');
  assert.equal(takeRecoveries()[0].file, 'rows.json');

  // Linux/macOS stamp a copied file "now"; the backup of the old data must still
  // never look newer than the write that replaced it.
  const ordered = path.join(root, 'ordered.json');
  const orderedStore = new JsonStore(ordered, {});
  orderedStore.write({ n: 1 }); orderedStore.flush();
  orderedStore.write({ n: 2 }); orderedStore.flush();
  assert.ok(fs.statSync(`${ordered}.bak`).mtimeMs <= fs.statSync(ordered).mtimeMs, 'A backup never looks newer than the data written after it');
  assert.deepEqual(new JsonStore(ordered, {}).read(), { n: 2 }, 'The next launch reads the latest write, not the backup');

  const locked = path.join(root, 'locked.json');
  fs.mkdirSync(locked);
  assert.throws(() => new JsonStore(locked, {}).read(), /Could not read local data/, 'An unreadable file is not treated as corrupt and replaced');
  fs.rmSync(locked, { recursive: true });

  const session = {
    id: 'power-cut-session', startedAt: '2026-11-01T09:00:00.000Z', endedAt: null,
    checkpointAt: '2026-11-01T12:00:00.000Z', activeSeconds: 10800,
    idleSeconds: 0, taskId: 'bmos:task-1', taskNote: 'Office task', synced: false,
  };
  const stores = new Map([['sessions', { rows: [session] }]]);
  class MemoryStore {
    constructor(name, fallback) { this.name = name; this.data = structuredClone(stores.get(name) || fallback); }
    read() { return this.data; }
    update(fn) { this.data = fn(this.data) || this.data; }
    flush() { stores.set(this.name, structuredClone(this.data)); }
  }
  const source = fs.readFileSync(path.join(__dirname, 'desktop/electron/lib/db.js'), 'utf8');
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, structuredClone, Date,
    require: id => id === './row-journal' ? { RowJournal: MemoryStore } : id === './jsonstore' ? { JsonStore: MemoryStore }
      : id === './paths' ? { sessionsFile: () => 'sessions', screenshotsFile: () => 'screenshots', recordingsFile: () => 'recordings', outboxFile: () => 'outbox' }
      : id === './workday' ? { dayBounds: () => [0, Infinity] }
      : id === './check-ins-core.cjs' ? require('./desktop/electron/lib/check-ins-core.cjs') : require(id),
  });
  const db = module.exports;
  db.init();
  const recovered = db.getSession(session.id);
  assert.equal(recovered.activeSeconds, 10800);
  assert.equal(recovered.endedAt, session.checkpointAt);
  assert.equal(recovered.stopReason, 'interrupted');
  assert.equal(db.peekOutbox(10)[0].payload.taskId, session.taskId);
  assert.equal(db.peekOutbox(10)[0].payload.endedAt, session.checkpointAt);
  db.init();
  assert.equal(db.getSession(session.id).activeSeconds, 10800, 'Recovery must be idempotent');
  console.log('PASS: atomic file fallback and three-hour interrupted task recovery');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
