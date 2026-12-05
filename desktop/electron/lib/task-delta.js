'use strict';

// CommonJS twin of desktop/src/lib/task-delta.js (used by the Electron main process).
function applyTaskFeed(cache, data) {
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

function appendHistory(history, page, knownIds = []) {
  const known = new Set([...knownIds, ...history.map((task) => task.id)]);
  return [...history, ...page.filter((task) => !known.has(task.id))];
}

module.exports = { applyTaskFeed, appendHistory };
