'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const db = require('./db');
const auth = require('./auth');
const settings = require('./settings');
const recorder = require('./recorder');
const log = require('./log');

const BATCH = 10;

/**
 * Offline-first uploader. Everything the tracker produces is written to disk
 * first and queued in the outbox; this loop drains the queue whenever the
 * server is reachable. Losing the network never loses time data.
 */
class Sync extends EventEmitter {
  constructor() {
    super();
    this.timer = null;
    this.running = false;
    this.failures = 0;
    this.nextAttemptAt = 0;
    this.lastOwner = null;
    this.directUnsupportedUntil = 0;
    this.lastResult = { at: null, ok: null, pending: 0, error: null };
  }

  start() {
    this.stop();
    const { enabled, intervalSeconds } = settings.get().sync;
    if (!enabled) return;
    this.timer = setInterval(() => this.run(), intervalSeconds * 1000);
    this.run();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  status() {
    return { ...this.lastResult, pending: db.peekOutbox(9999).length, signedIn: auth.isSignedIn() };
  }

  async run() {
    const cfg = settings.get().sync;
    if (this.running || !cfg.enabled) return this.status();
    const owner = `${cfg.serverUrl || ''}:${auth.get?.().token || ''}`;
    if (this.lastOwner !== owner) { this.lastOwner = owner; this.nextAttemptAt = 0; this.failures = 0; }
    if (Date.now() < this.nextAttemptAt) return this.status();
    if (require('./update-policy').snapshot().blocked) return this.status();
    if (!auth.isSignedIn()) {
      this.lastResult = { at: new Date().toISOString(), ok: false, error: 'Not signed in' };
      this.emit('status', this.status());
      return this.status();
    }

    const queuedIds = new Set(db.peekOutbox(999999).map(item => item.id));
    for (const session of db.listSessions({ limit: Number.MAX_SAFE_INTEGER })) {
      if (!session.synced && !queuedIds.has(`session:${session.id}`)) {
        db.enqueue({ id: `session:${session.id}`, type: 'session', payload: session });
      }
    }
    this.running = true;
    const done = [];
    const failed = [];
    let uploadedTasks = 0;
    try {
      // A midnight segment is not final until the current presence check resolves.
      const ready = db.peekOutbox(999999).filter((item) => (item.nextAttemptAt || 0) <= Date.now() && !(item.type === 'session' && item.payload.endedAt && item.payload.pendingIdleSeconds > 0));
      const sessions = ready.filter(item => item.type === 'session');
      const other = ready.filter(item => item.type !== 'session');
      const pending = [...sessions.slice(0, other.length ? BATCH - 2 : BATCH), ...other.slice(0, sessions.length ? 2 : BATCH)];
      const sessionBatch = pending.filter(item => item.type === 'session');
      const batched = sessionBatch.length > 1 ? await this.pushSessions(sessionBatch.map(item => item.payload)) : null;
      for (const item of pending) {
        if (`${settings.get().sync.serverUrl || ''}:${auth.get?.().token || ''}` !== owner) break;
        try {
          if (item.type === 'session' && batched) {
            const result = batched.find(result => result.id === item.payload.id);
            if (!result?.ok) throw new Error(result?.error || 'Session batch failed');
            this.markSession(item.payload);
          } else if (item.type === 'session') await this.pushSession(item.payload);
          else if (item.type === 'screenshot') await this.pushScreenshot(item.payload.id);
          else if (item.type === 'recording') await this.pushRecording(item.payload.id);
          else if (item.type === 'task') { await this.pushTask(item.payload); uploadedTasks++; }
          else if (['task-add', 'task-delete', 'task-order'].includes(item.type)) {
            log.info('sync: dropping retired local task operation', item.id);
          }
          done.push(item);
        } catch (err) {
          log.warn('sync: item failed', item.id, err.message);
          failed.push(item.id);
          if (!auth.isSignedIn() || err.retryAfter || /\b(402|429|5\d\d)\b|fetch|network|timeout|abort/i.test(err.message)) {
            this.nextAttemptAt = Math.max(this.nextAttemptAt, Date.now() + (err.retryAfter || 30) * 1000);
            break;
          }
        }
      }
      if (`${settings.get().sync.serverUrl || ''}:${auth.get?.().token || ''}` !== owner) return this.status();
      db.dropOutbox(done);
      db.bumpAttempts(failed);
      if (failed.length) {
        this.failures++;
        this.nextAttemptAt = Math.max(this.nextAttemptAt, Date.now() + Math.min(900000, 30000 * 2 ** Math.min(this.failures - 1, 5)) * (0.8 + Math.random() * 0.4));
      } else { this.failures = 0; this.nextAttemptAt = 0; }
      this.lastResult = {
        at: new Date().toISOString(),
        ok: failed.length === 0,
        uploadedTasks,
        error: failed.length ? `${failed.length} item(s) failed` : null,
      };
    } catch (err) {
      log.error('sync: run failed', err);
      this.failures++;
      this.nextAttemptAt = Date.now() + Math.min(900000, 30000 * 2 ** Math.min(this.failures - 1, 5));
      this.lastResult = { at: new Date().toISOString(), ok: false, error: err.message };
    } finally {
      this.running = false;
      this.emit('status', this.status());
    }
    return this.status();
  }

  base() {
    return settings.get().sync.serverUrl;
  }

  /**
   * A 401 is not a transient failure: retrying cannot fix a token the server has
   * stopped accepting. Stand down and tell the employee, leaving the work queued
   * so it uploads once they sign back in.
   */
  guard(res, what) {
    if (res.status === 426) {
      const policy = require('./update-policy');
      res.clone().json().then((body) => policy.requireVersion(body.latestVersion)).catch(() => {}).finally(() => policy.refresh().catch(() => {}));
      throw new Error('Update Chronexa before syncing.');
    }
    if (res.status === 401) {
      auth.markExpired(`${what} refused`);
      throw new Error('Your session has expired.');
    }
    if (!res.ok) {
      const error = new Error(`${what} ${res.status}`);
      const retry = res.headers?.get('retry-after');
      if (retry) error.retryAfter = Math.max(1, Math.min(3600, Number(retry) || (Date.parse(retry) - Date.now()) / 1000 || 30));
      throw error;
    }
  }

  async pushSession(session) {
    const token = auth.get?.().token;
    const res = await fetch(`${this.base()}/api/agent/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth.authHeaders() },
      body: JSON.stringify(session),
      signal: AbortSignal.timeout(15000),
    });
    this.guard(res, 'sessions');
    this.assertOwner(token);
    this.markSession(session);
  }

  assertOwner(token) {
    if (auth.get && (auth.get().token !== token || !auth.isSignedIn())) throw new Error('Account changed during upload');
  }

  markSession(session) {
    const current = db.getSession(session.id);
    if (current && current.activeSeconds === session.activeSeconds && current.idleSeconds === session.idleSeconds && current.endedAt === session.endedAt) db.upsertSession({ ...current, synced: true });
  }

  async pushSessions(sessions) {
    const token = auth.get?.().token;
    const res = await fetch(`${this.base()}/api/agent/sessions/batch`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...auth.authHeaders() },
      body: JSON.stringify({ sessions }), signal: AbortSignal.timeout(60000),
    });
    if (res.status === 404) return null; // Older server during rollout.
    this.guard(res, 'sessions');
    this.assertOwner(token);
    const data = await res.json();
    if (!Array.isArray(data.results)) throw new Error('Invalid session batch response');
    return data.results;
  }

  async pushTask({ id, status, completionNote, delayReason }) {
    const token = auth.get?.().token;
    const canonicalId = String(id).replace(/^bmos:/, '');
    const res = await fetch(`${this.base()}/api/agent/tasks/${encodeURIComponent(canonicalId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', ...auth.authHeaders() },
      body: JSON.stringify({ status, completionNote, delayReason }),
      signal: AbortSignal.timeout(15000),
    });
    // A task deleted by the admin is not a failure worth retrying forever.
    if (res.status === 404) return;
    this.guard(res, 'tasks');
    this.assertOwner(token);
  }

  async pushScreenshot(id) {
    const token = auth.get?.().token;
    if (!settings.get().sync.uploadScreenshots) return;
    const row = db.getScreenshot(id);
    if (!row) return; // deleted by the employee before it went up
    if (row.uploaded) return;
    if (!fs.existsSync(row.filePath)) {
      db.markScreenshotUploaded(id, null);
      log.warn('sync: media file missing', 'screenshot');
      return;
    }

    if (await this.pushScreenshotDirect(id, row, token)) return;

    const form = new FormData();
    form.set('meta', JSON.stringify({ ...row, filePath: undefined, thumbPath: undefined }));
    if (row.thumbPath && fs.existsSync(row.thumbPath)) form.set('thumbnail', new Blob([await fs.promises.readFile(row.thumbPath)], { type: 'image/jpeg' }), 'thumbnail.jpg');
    form.set(
      'file',
      new Blob([await fs.promises.readFile(row.filePath)], { type: 'image/jpeg' }),
      path.basename(row.filePath),
    );

    const res = await fetch(`${this.base()}/api/agent/screenshots`, {
      method: 'POST',
      headers: auth.authHeaders(),
      body: form,
      signal: AbortSignal.timeout(60000),
    });
    this.guard(res, 'screenshots');
    this.assertOwner(token);
    const data = await res.json().catch(() => ({}));
    db.markScreenshotUploaded(id, data.url || null);
    log.info('sync: screenshot uploaded');
  }

  /**
   * Presigned upload straight to object storage: grant -> PUT -> finalize. The
   * local file is only marked uploaded after the server acknowledges finalize.
   * Returns false when the server cannot do this (older server, local storage
   * driver, rejected shape) so the caller uses the multipart endpoint instead.
   */
  async pushScreenshotDirect(id, row, token) {
    if (Date.now() < this.directUnsupportedUntil) return false;
    const unsupported = (res) => [404, 410, 501].includes(res.status);
    const thumb = row.thumbPath && fs.existsSync(row.thumbPath) ? await fs.promises.readFile(row.thumbPath) : null;
    const bytes = await fs.promises.readFile(row.filePath);
    const meta = { ...row, filePath: undefined, thumbPath: undefined, bytes: bytes.length, thumbnailBytes: thumb ? thumb.length : 0, contentType: 'image/jpeg' };
    const call = async (endpoint) => {
      const res = await fetch(`${this.base()}/api/agent/screenshots/${endpoint}`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...auth.authHeaders() },
        body: JSON.stringify(meta), signal: AbortSignal.timeout(15000),
      });
      if (unsupported(res)) { this.directUnsupportedUntil = Date.now() + 3600000; return null; }
      if (endpoint === 'grant' && [413, 415].includes(res.status)) return null;
      if (endpoint === 'finalize' && res.status === 422) return null;
      this.guard(res, `screenshot ${endpoint}`);
      this.assertOwner(token);
      return res.json().catch(() => ({}));
    };
    // Storage is a different host from the server: a firewall, proxy or a
    // storage-side signature rejection must not strand screenshots that the
    // multipart endpoint could still deliver. Any PUT failure falls back for
    // this item and pauses the direct path for an hour; the abandoned staged
    // object is removed by the stale-staging sweep.
    const put = async (target, body) => {
      let res;
      try { res = await fetch(target.url, { method: 'PUT', headers: target.headers, body, signal: AbortSignal.timeout(60000) }); }
      catch (error) { log.warn('sync: direct screenshot upload unreachable, using server upload:', error.message); res = null; }
      if (res && !res.ok) log.warn('sync: direct screenshot upload rejected, using server upload:', res.status);
      this.assertOwner(token);
      if (res?.ok) return true;
      this.directUnsupportedUntil = Date.now() + 3600000;
      return false;
    };

    const grant = await call('grant');
    if (!grant) return false;
    if (grant.alreadyStored) { db.markScreenshotUploaded(id, grant.url || null); return true; }
    if (!grant.direct || !grant.upload?.url) return false;
    if (!(await put(grant.upload, bytes))) return false;
    if (thumb && grant.thumbnail?.url) { if (!(await put(grant.thumbnail, thumb))) return false; }
    else meta.thumbnailBytes = 0;
    const done = await call('finalize');
    if (!done) return false;
    db.markScreenshotUploaded(id, done.url || null);
    log.info('sync: screenshot uploaded directly');
    return true;
  }

  async pushRecording(id) {
    const token = auth.get?.().token;
    const row = db.getRecording(id);
    if (!row || row.uploaded) return;
    if (!fs.existsSync(row.filePath)) {
      // The file went before it went up. Mark it done so the queue drains
      // rather than retrying something that can never succeed.
      db.markRecordingUploaded(id);
      log.warn('sync: media file missing', 'recording');
      return;
    }

    const form = new FormData();
    form.set('meta', JSON.stringify({ ...row, filePath: undefined }));
    form.set('file', new Blob([await fs.promises.readFile(row.filePath)], { type: 'video/webm' }), path.basename(row.filePath));

    const res = await fetch(`${this.base()}/api/agent/recordings`, {
      method: 'POST',
      headers: auth.authHeaders(),
      body: form,
      signal: AbortSignal.timeout(90000),
    });

    // 501 means the server has no Drive configured. Retrying cannot fix that,
    // so drop the clip rather than filling the employee's disk with a queue
    // that will never drain.
    if (res.status === 501) throw Object.assign(new Error('Recording storage is not configured (501)'), { retryAfter: 3600 });

    this.guard(res, 'recordings');
    this.assertOwner(token);
    db.markRecordingUploaded(id);

    log.info('sync: recording uploaded');

    // Clips are large; keep only a few on disk once the server has them.
    for (const stale of db.drainUploadedRecordings()) recorder.remove(stale);
  }
}

module.exports = new Sync();
