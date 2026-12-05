'use strict';

const { EventEmitter } = require('node:events');
const paths = require('./paths');
const { JsonStore } = require('./jsonstore');
const settings = require('./settings');
const auth = require('./auth');
const db = require('./db');
const log = require('./log');
const { applyTaskFeed, appendHistory } = require('./task-delta');

// Stay below the server's three-minute online window, even in the tray.
const REFRESH_MS = 2 * 60 * 1000;
// Even when deltas succeed, rebuild the routine list from a full answer this often.
const FULL_RESYNC_MS = 60 * 60 * 1000;
const HISTORY_PAGE = 25;

/**
 * Tasks assigned by an admin. The list is cached on disk so it still renders
 * with no connection, and completing one while offline is applied locally and
 * queued -- the employee never has to wait for the network to tick something off.
 */
class Tasks extends EventEmitter {
  constructor() {
    super();
    this.store = null;
    this.timer = null;
    this.lastError = null;
    this.resetSync();
  }

  /** Delta state is per account/server and in memory only: the first request after a restart is a full one. */
  resetSync() {
    this.taskRevision = null;
    this.syncToken = null;
    this.syncRv = null;
    this.fullAt = 0;
    this.history = { rows: [], cursor: null, exhausted: false, loading: null };
  }

  init() {
    this.store = new JsonStore(paths.tasksFile(), { rows: [], fetchedAt: null });
    // Older builds prefixed hub IDs. Normalise the read-only cache once so
    // sessions and queued completion intents continue to match canonical IDs.
    const current = this.store.read();
    const rows = (current.rows || []).map((task) => ({
      ...task,
      id: String(task.id).replace(/^bmos:/, ''),
      externalId: String(task.externalId || task.id).replace(/^bmos:/, ''),
      parentExternalId: task.parentExternalId ? String(task.parentExternalId).replace(/^bmos:/, '') : null,
    }));
    this.store.write({ ...current, rows });
    this.store.flush();
  }

  start() {
    this.stop();
    this.timer = setInterval(() => this.refresh().catch(() => {}), REFRESH_MS);
    this.refresh().catch(() => {});
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  list() {
    const { rows, fetchedAt } = this.store.read();
    // BM OS supplies the canonical hierarchy/order; Chronexa only caches it.
    const ordered = [...rows].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    return {
      open: ordered.filter((t) => t.status === 'open'),
      pending: ordered.filter((t) => t.status === 'pending_approval'),
      done: ordered.filter((t) => t.status === 'done'),
      // Older completed tasks, loaded page by page on demand (not part of routine sync).
      history: this.history.rows,
      historyMore: !this.history.exhausted,
      fetchedAt,
      error: this.lastError,
    };
  }

  get(id) {
    return this.store.read().rows.find((t) => t.id === id) || this.history.rows.find((t) => t.id === id) || null;
  }

  refresh() {
    const accountToken = auth.get().token;
    const owner = `${settings.get().sync.serverUrl}:${accountToken}`;
    if (this.refreshToken !== owner) { this.refreshToken = owner; this.lastRefreshAttempt = 0; this.refreshRequest = null; this.resetSync(); }
    if (this.refreshRequest) return this.refreshRequest;
    if (Date.now() - (this.lastRefreshAttempt || 0) < 15000) return Promise.resolve(this.list());
    this.lastRefreshAttempt = Date.now();
    const pending = this.fetchTasks().finally(() => { if (this.refreshRequest === pending) this.refreshRequest = null; });
    this.refreshRequest = pending;
    return pending;
  }

  async fetchTasks() {
    const accountToken = auth.get().token;
    const cfg = settings.get().sync;
    if (!auth.isSignedIn()) return this.list();

    try {
      const stale = () => auth.get().token !== accountToken || !auth.isSignedIn();
      let data;
      let useSince = Boolean(this.syncToken && this.syncRv && Date.now() - this.fullAt < FULL_RESYNC_MS);
      // At most two attempts: a delta that cannot be applied safely is repeated as a full request.
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await fetch(`${cfg.serverUrl}/api/agent/tasks?sync=1&summary=1&delta=1${useSince ? `&since=${encodeURIComponent(this.syncToken)}` : ''}`, { headers: { ...auth.authHeaders(), ...(this.taskRevision ? { 'x-chronexa-task-revision': this.taskRevision } : {}) }, signal: AbortSignal.timeout(15000) });
        if (stale()) return this.list();
        if (res.status === 401) {
          auth.markExpired('tasks request refused');
          throw new Error('Your session has expired.');
        }
        data = await res.json();
        if (stale()) return this.list();
        if (res.status === 403) {
          this.emit('attendance-denied');
          if (data.code === 'ACCOUNT_INACTIVE') auth.markExpired('account is inactive');
        }
        if (!res.ok) throw new Error(data.error || `tasks ${res.status}`);
        if (data.attendance) this.emit('attendance-state', data.attendance);
        if (data.policy) this.emit('workspace-state', { policy: data.policy, today: data.today });
        if (data.unchanged) { this.lastError = null; if (data.sync) this.syncToken = data.sync; return this.list(); }
        if (!Array.isArray(data.tasks)) throw new Error('Invalid task response');

        const queued = db.peekOutbox(9999);
        // Anything changed offline is still in the outbox; keep the local version
        // so the UI does not visibly bounce back while it uploads.
        const pendingStatus = new Set(queued.filter((i) => i.type === 'task').map((i) => i.payload.id));
        const rows = this.store.read().rows;
        const local = new Map(rows.map((t) => [t.id, t]));
        const received = data.tasks.map((t) => (pendingStatus.has(t.id) ? { ...t, status: local.get(t.id)?.status ?? t.status } : t));
        const applied = applyTaskFeed({ rows, rv: this.syncRv }, { ...data, tasks: received });
        if (!applied) { useSince = false; this.syncToken = null; continue; }

        this.taskRevision = data.revision || null;
        const full = !data.delta;
        if (full) this.fullAt = Date.now();
        this.syncRv = applied.rv;
        this.syncToken = applied.rv && data.sync ? data.sync : null;
        // A task that came back into the routine list no longer belongs to the loaded history.
        const routine = new Set(applied.rows.map((t) => t.id));
        if (this.history.rows.some((t) => routine.has(t.id))) this.history.rows = this.history.rows.filter((t) => !routine.has(t.id));
        this.store.write({ rows: applied.rows, fetchedAt: new Date().toISOString() });
        this.store.flush();
        this.lastError = null;
        this.emit('changed', this.list());
        break;
      }
    } catch (err) {
      this.lastError = err.message;
      log.warn('tasks: refresh failed', err.message);
    }
    return this.list();
  }

  /** Loads the next page of completed tasks older than the routine window. */
  loadHistory() {
    if (this.history.loading) return this.history.loading;
    if (this.history.exhausted) return Promise.resolve(this.list());
    const accountToken = auth.get().token;
    const history = this.history;
    const request = (async () => {
      try {
        const query = `history=1&summary=1&limit=${HISTORY_PAGE}${history.cursor ? `&cursor=${encodeURIComponent(history.cursor)}` : ''}`;
        const res = await fetch(`${settings.get().sync.serverUrl}/api/agent/tasks?${query}`, { headers: auth.authHeaders(), signal: AbortSignal.timeout(15000) });
        const data = await res.json();
        if (this.history !== history || auth.get().token !== accountToken) return this.list();
        if (!res.ok) throw new Error(data.error || `history ${res.status}`);
        if (!Array.isArray(data.tasks)) throw new Error('Invalid history response');
        history.rows = appendHistory(history.rows, data.tasks, this.store.read().rows.map((t) => t.id));
        history.cursor = data.nextCursor || null;
        history.exhausted = !data.nextCursor;
        this.lastError = null;
      } catch (err) {
        log.warn('tasks: history unavailable', err.message);
        throw err;
      } finally {
        if (history.loading === request) history.loading = null;
      }
      this.emit('changed', this.list());
      return this.list();
    })();
    history.loading = request;
    return request;
  }

  /** Completion is optimistic and queued; every other task mutation belongs to BM OS. */
  async detail(id) {
    const token = auth.get().token;
    const res = await fetch(`${settings.get().sync.serverUrl}/api/agent/tasks?taskId=${encodeURIComponent(id)}&status=all`, { headers: auth.authHeaders(), signal: AbortSignal.timeout(15000) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Task details unavailable.');
    if (auth.get().token !== token) throw new Error('Account changed.');
    const detail = data.tasks?.find(task => task.id === id);
    if (!detail) throw new Error('Task is no longer assigned.');
    return detail;
  }

  setStatus(id, status, details = {}) {
    if (status !== 'done') return this.list();
    if (this.get(id)?.status !== 'open') return this.list();
    this.store.update((data) => {
      const task = data.rows.find((t) => t.id === id);
      if (task) {
        task.status = 'pending_approval';
        task.hubStatus = 'PENDING_APPROVAL';
        task.completedAt = null;
      }
      return data;
    });
    this.store.flush();

    db.enqueue({ id: `task:${id}`, type: 'task', payload: { id: id.replace(/^bmos:/, ''), status, ...details } });
    log.info('tasks: marked', id, status);
    this.emit('changed', this.list());
    return this.list();
  }

  async addComment(id, body) {
    const cfg = settings.get().sync;
    const res = await fetch(`${cfg.serverUrl}/api/agent/tasks/${encodeURIComponent(id.replace(/^bmos:/, ''))}/comments`, {
      method: 'POST',
      headers: { ...auth.authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ body }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Comment failed (${res.status})`);
    this.lastRefreshAttempt = 0;
    return this.refresh();
  }

}

module.exports = new Tasks();
