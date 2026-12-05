'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Tiny atomic JSON file store.
 *
 * Writes go to `<file>.tmp` first and are then renamed over the real file, so a
 * crash mid-write can never leave a half-written (unparseable) file behind.
 * Writes are debounced because the tracker touches state every second.
 *
 * The interface is deliberately narrow (read/write/flush) so this can be
 * swapped for SQLite later without touching callers.
 */
class JsonStore {
  constructor(filePath, fallback, { debounceMs = 400 } = {}) {
    this.filePath = filePath;
    this.fallback = fallback;
    this.debounceMs = debounceMs;
    this._data = null;
    this._timer = null;
  }

  read() {
    if (this._data !== null) return this._data;
    // The main file and a complete interrupted write (.tmp) compete by age. The
    // backup is always the version BEFORE the main file, so it is only a last
    // resort: comparing its modified time is unreliable (copies are stamped
    // "now" on Linux/macOS, and timestamps can tie or round within a millisecond).
    const candidates = [this.filePath, `${this.filePath}.tmp`]
      .filter(candidate => fs.existsSync(candidate))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
      .concat(fs.existsSync(`${this.filePath}.bak`) ? [`${this.filePath}.bak`] : []);
    for (const candidate of candidates) {
      let raw;
      // An unreadable file (locked by antivirus, permissions) is not proof of
      // corruption: refuse rather than replace bytes that may still be good.
      try { raw = fs.readFileSync(candidate, 'utf8'); } catch (error) { throw new Error(`Could not read local data: ${path.basename(candidate)} (${error.code || error.message})`); }
      try {
        this._data = JSON.parse(raw);
        return this._data;
      } catch { /* Try the last atomic write or backup. */ }
    }
    // Every copy is unparseable (typically a power cut mid-write). Throwing here
    // used to stop the app at every launch, and reinstalling did not help
    // because the folder survives uninstall. Set the damaged copies aside, never
    // delete them, so they can be recovered by hand, and start from defaults.
    if (candidates.length) quarantine(candidates, this.filePath);
    this._data = structuredClone(this.fallback);
    return this._data;
  }

  write(data) {
    this._data = data;
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flush();
    }, this.debounceMs);
  }

  /** Persist immediately. Called on quit and before anything irreversible. */
  flush() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (this._data === null) return;
    const tmp = `${this.filePath}.tmp`;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(this._data, null, 2), 'utf8');
    if (fs.existsSync(this.filePath)) fs.copyFileSync(this.filePath, `${this.filePath}.bak`);
    fs.renameSync(tmp, this.filePath);
  }

  update(fn) {
    const next = fn(this.read());
    this.write(next === undefined ? this._data : next);
    return this._data;
  }
}

const recoveries = [];

/** Move damaged files to `<name>.corrupt-<time>` and remember it for diagnostics. */
function quarantine(files, store) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const kept = [];
  for (const file of files) {
    const target = `${file}.corrupt-${stamp}`;
    try { fs.renameSync(file, target); kept.push(path.basename(target)); }
    catch {
      try { fs.copyFileSync(file, target); kept.push(path.basename(target)); } catch { /* Checked below. */ }
    }
  }
  // Starting from defaults would overwrite the original at the next save, so
  // only do it once every damaged copy is safely preserved.
  if (kept.length !== files.length) throw new Error(`Could not set aside damaged local data: ${path.basename(store)}`);
  noteRecovery(path.basename(store), kept);
}
function noteRecovery(file, kept) { recoveries.push({ file, kept, at: new Date().toISOString() }); }

/** Damaged local files set aside since the last call. */
function takeRecoveries() { return recoveries.splice(0); }

module.exports = { JsonStore, quarantine, noteRecovery, takeRecoveries };
