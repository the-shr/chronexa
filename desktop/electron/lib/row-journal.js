'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { JsonStore, noteRecovery } = require('./jsonstore');

// Keep the legacy JSON snapshot readable. Frequent row updates append small
// durable records; occasional compaction bounds recovery work and disk use.
class RowJournal extends JsonStore {
  constructor(file, fallback) { super(file, fallback); this.journal = `${file}.journal`; this.pending = []; this.index = null; }
  read() {
    const data = super.read();
    if (this.index) return data;
    if (!Array.isArray(data.rows)) data.rows = [];
    const rows = new Map(data.rows.map(row => [row.id, row]));
    let damaged = false;
    if (fs.existsSync(this.journal)) {
      const bytes = fs.readFileSync(this.journal);
      const end = bytes.lastIndexOf(10);
      const text = end < 0 ? '' : bytes.subarray(0, end + 1).toString('utf8');
      for (const line of text.split('\n')) {
        if (!line) continue;
        // A damaged record must not stop every later launch: skip it, keep the
        // rest, and set the original journal aside below.
        let entry;
        try { entry = JSON.parse(line); } catch { damaged = true; continue; }
        if (entry?.put?.id) rows.set(entry.put.id, entry.put);
        else if (typeof entry?.drop === 'string') rows.delete(entry.drop);
        else damaged = true;
      }
      if (!damaged && end + 1 !== bytes.length) fs.truncateSync(this.journal, end + 1);
    }
    data.rows = [...rows.values()];
    this.index = new Map(data.rows.map((row, i) => [row.id, i]));
    if (damaged) {
      // Keep a copy of the original, then fold the good records into the
      // snapshot so the bad line is not re-read at every launch.
      const kept = `${this.journal}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      fs.copyFileSync(this.journal, kept);
      JsonStore.prototype.flush.call(this);
      fs.truncateSync(this.journal, 0);
      noteRecovery(path.basename(this.filePath), [path.basename(kept)]);
    }
    return data;
  }
  putRow(row) {
    const data = this.read();
    const i = this.index.get(row.id);
    if (i === undefined) { this.index.set(row.id, data.rows.length); data.rows.push(row); }
    else data.rows[i] = row;
    this.pending.push({ put: row });
    this.schedule();
  }
  getRow(id) { const data = this.read(); return data.rows[this.index.get(id)] || null; }
  removeRows(ids) {
    const data = this.read(), remove = new Set(ids);
    const found = data.rows.filter(row => remove.has(row.id));
    if (!found.length) return;
    data.rows = data.rows.filter(row => !remove.has(row.id));
    this.index = new Map(data.rows.map((row, i) => [row.id, i]));
    this.pending.push(...found.map(row => ({ drop: row.id })));
    this.schedule();
  }
  schedule() { if (!this._timer) this._timer = setTimeout(() => { this._timer = null; this.flush(); }, this.debounceMs); }
  flush() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    if (!this.pending.length) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const fd = fs.openSync(this.journal, 'a');
    try { fs.writeFileSync(fd, this.pending.map(row => JSON.stringify(row)).join('\n') + '\n'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    this.pending = [];
    if (fs.statSync(this.journal).size >= 512 * 1024) {
      super.flush();
      const snapshot = fs.openSync(this.filePath, 'r+');
      try { fs.fsyncSync(snapshot); } finally { fs.closeSync(snapshot); }
      const truncate = fs.openSync(this.journal, 'w');
      try { fs.fsyncSync(truncate); } finally { fs.closeSync(truncate); }
    }
  }
}
module.exports = { RowJournal };
