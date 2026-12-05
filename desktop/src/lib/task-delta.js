/**
 * Applies a Chronexa task-feed response to a cached routine task list.
 *
 * cache: { rows: Task[], rv: Record<id, rowHash> | null }
 * data:  response of GET /api/agent/tasks with delta=1 (not `unchanged`)
 *
 * Returns { rows, rv } or null when the cache cannot be brought up to date
 * safely, in which case the caller must repeat the request without `since`.
 * A cached row is trusted only if it was re-sent in this response or its hash
 * still matches the server's, so a change that did not touch updatedAt is
 * never silently missed. A copy of this logic lives in
 * desktop/electron/lib/task-delta.js (CommonJS); chronexa-task-delta-test.cjs
 * runs both against the same cases.
 */
export function applyTaskFeed(cache, data) {
  if (!data || !Array.isArray(data.tasks)) return null;
  if (!data.delta) return { rows: data.tasks, rv: data.rv && typeof data.rv === 'object' ? data.rv : null };
  const rv = data.rv;
  if (!rv || typeof rv !== 'object' || !Array.isArray(data.ids) || !cache?.rv) return null;
  const byId = new Map((cache.rows || []).map((task) => [task.id, task]));
  const sent = new Set(data.tasks.map((task) => task.id));
  for (const task of data.tasks) byId.set(task.id, task);
  const rows = [];
  const next = {};
  for (const id of data.ids) {
    const row = byId.get(id);
    if (!row || (!sent.has(id) && cache.rv[id] !== rv[id])) return null;
    rows.push(row);
    next[id] = rv[id];
  }
  return { rows, rv: next };
}

/** Appends a completed-history page without duplicating tasks already shown. */
export function appendHistory(history, page, knownIds = []) {
  const known = new Set([...knownIds, ...history.map((task) => task.id)]);
  return [...history, ...page.filter((task) => !known.has(task.id))];
}
