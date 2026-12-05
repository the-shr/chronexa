import { deviceFromRequest } from '@/lib/auth.js';
import * as bmos from '@/lib/bmos.js';
import { effectivePolicy } from '@/lib/policy.js';
import { todayForDevice } from '@/lib/today.js';
import { createHash } from 'node:crypto';

// MacroBex OS priority -> Chronexa's three levels.
const HUB_PRIORITY = { URGENT: 'high', HIGH: 'high', MEDIUM: 'normal', LOW: 'low' };
const COMPLETE = new Set(['APPROVED']);

/**
 * A canonical BM OS task shaped for Chronexa's execution-only interface.
 */
function serialiseHubTask(t) {
  const projectName = t.project?.name || t.projectName || null;
  const clientName = t.client?.name || t.clientName || null;
  const parentTitle = t.parent?.title || t.parentTitle || null;
  return {
    id: t.id,
    title: t.title,
    description: t.description || '',
    status: t.status === 'PENDING_APPROVAL' ? 'pending_approval' : COMPLETE.has(t.status) ? 'done' : 'open',
    priority: HUB_PRIORITY[t.priority] || 'normal',
    source: 'bmos',
    position: Number.isFinite(t.sortOrder) ? t.sortOrder : 0,
    dueAt: t.deadline,
    externalId: t.id,
    parentExternalId: t.parent?.id || null,
    parentTitle,
    projectExternalId: t.project?.id || null,
    projectName,
    clientExternalId: t.client?.id || null,
    clientName,
    context: [clientName, projectName, parentTitle].filter(Boolean).join(' / '),
    hubStatus: t.status,
    estimateMinutes: null,
    resources: [...(t.resources || []), ...(t.links || []).map((link) => ({ id: link.id, name: link.label, type: link.kind, url: link.url, createdAt: link.addedAt }))],
    comments: t.comments || [],
    completedAt: COMPLETE.has(t.status) ? t.updatedAt : null,
    updatedAt: t.updatedAt || null,
    summary: Boolean(t.summary),
  };
}

// Routine sync carries open work plus completed work from this many days (UTC day boundary);
// older completed tasks are paged in on demand. Must match the OS window (`recent` parameter).
const RECENT_DAYS = 14;
const SYNC_TOKEN = /^[0-9a-f]{32}:\d{1,15}$/;
const COMPLETED_HUB = new Set(['PENDING_APPROVAL', 'APPROVED']);
const recentCutoffMs = (now = Date.now()) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - RECENT_DAYS * 86400000; };
const isOlderCompleted = (task, cutoff) => COMPLETED_HUB.has(task.status) && Date.parse(task.updatedAt || 0) < cutoff;

/** Revision of a fully materialised list; used by 1.2.24 clients and by the full-list fallback. */
const listRevision = (tasks) => createHash('sha256').update(JSON.stringify(tasks)).digest('hex');

/**
 * Completed history page. A current OS pages natively; an older OS ignores the
 * parameters, so the done list is paged here from its (unpaginated) answer.
 */
async function historyPage(email, params) {
  const limit = Math.min(Math.max(Math.floor(Number(params.get('limit'))) || 25, 1), 50);
  const cursor = String(params.get('cursor') || '');
  const native = await bmos.fetchTaskFeed(email, { status: 'all', summary: 1, recent: RECENT_DAYS, history: 1, limit, cursor: /^\d{1,15}:[A-Za-z0-9_-]{1,64}$/.test(cursor) ? cursor : '' });
  if (native?.ok && native.data?.history === true && Array.isArray(native.data.tasks)) {
    return { tasks: native.data.tasks.map(serialiseHubTask), nextCursor: native.data.nextCursor || null };
  }
  if (!native?.ok) return { error: native.data?.error || native.error || 'MacroBex OS is temporarily unavailable.', status: native.status };
  const done = native?.ok && Array.isArray(native.data?.tasks) ? native.data.tasks : null; // an older OS answered with its full list
  if (!done) return { error: 'MacroBex OS is temporarily unavailable.', status: 503 };
  const cutoff = recentCutoffMs();
  const older = done.filter((task) => isOlderCompleted(task, cutoff)).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || (a.id < b.id ? 1 : -1));
  const offset = /^o\d{1,6}$/.test(cursor) ? Number(cursor.slice(1)) : 0;
  const page = older.slice(offset, offset + limit);
  return { tasks: page.map(serialiseHubTask), nextCursor: offset + limit < older.length ? `o${offset + limit}` : null };
}

/**
 * Tasks assigned to the signed-in employee. BM OS is the only task source.
 *
 * Three request shapes share this route:
 *  - 1.2.24 clients (`summary=1` and the x-chronexa-task-revision header, or plain): unchanged behaviour.
 *  - `delta=1` clients: open + recently completed tasks, with a cheap OS-side revision check. They
 *    receive `unchanged`, or a `delta` (changed tasks + the ordered id list + per-row hashes `rv`),
 *    or the full routine list, together with the `sync` token to send back as `since`.
 *  - `history=1` clients: one page of older completed tasks.
 */
export async function GET(request) {
  const device = await deviceFromRequest(request);
  if (!device) return Response.json({ error: 'Unauthorized' }, { status: 401 });

  if (!device.user?.externalId) return Response.json({ error: 'This account is not linked to MacroBex OS.' }, { status: 409 });
  // Resolve the canonical BM OS identity from the account email on every sync.
  // A fresh BM OS database can legitimately issue a new user ID while an
  // installed Chronexa client still holds the previous mirrored ID.
  const params = new URL(request.url).searchParams;
  const noStore = { 'cache-control': 'no-store' };
  if (params.get('history') === '1') {
    const page = await historyPage(device.user.email, params);
    if (page.error) return Response.json({ error: page.error }, { status: [401, 403].includes(page.status) ? 403 : 503 });
    return Response.json({ history: true, ...page }, { headers: noStore });
  }
  const wantsDelta = params.get('summary') === '1' && !params.get('taskId') && params.get('delta') === '1';
  let result;
  let feed = null;
  if (wantsDelta) {
    const since = String(params.get('since') || '');
    const answer = await bmos.fetchTaskFeed(device.user.email, { status: 'all', summary: 1, attendance: 1, delta: 1, recent: RECENT_DAYS, since: SYNC_TOKEN.test(since) ? since : '' });
    if (answer?.ok && answer.data && typeof answer.data.revision === 'string' && /^[0-9a-f]{32}$/.test(answer.data.revision) && (answer.data.unchanged === true || Array.isArray(answer.data.tasks))) {
      feed = answer.data;
      result = feed;
    } else if (answer?.ok && Array.isArray(answer.data?.tasks)) {
      result = { tasks: answer.data.tasks, attendance: answer.data.attendance }; // OS without delta support
    } else if (answer && !answer.error && [401, 403].includes(answer.status)) {
      return Response.json({ error: answer.data?.error || 'Tasks are unavailable', code: answer.data?.code }, { status: 403 });
    }
  }
  if (!result) result = await bmos.fetchTasks(device.user.email, { status: 'all', withAttendance: true, summary: params.get('summary') === '1', taskId: params.get('taskId') });
  if (result?.error) return Response.json({ error: result.error, code: result.code }, { status: [401, 403].includes(result.status) ? 403 : 503 });
  const hubTasks = feed?.unchanged ? [] : Array.isArray(result) ? result : result?.tasks;
  if (!hubTasks) return Response.json({ error: 'MacroBex OS is temporarily unavailable.' }, { status: 503 });
  let workspace;
  if (params.get('sync') === '1') {
    const policy = await effectivePolicy(device.userId, device.user.overrides);
    workspace = { policy, today: await todayForDevice(device, policy) };
  }
  if (feed) {
    const sync = `${feed.revision}:${Number(feed.watermark) || 0}`;
    const base = { sync, attendance: result.attendance, ...workspace };
    if (feed.unchanged) return Response.json({ unchanged: true, ...base }, { headers: noStore });
    const tasks = hubTasks.map(serialiseHubTask);
    const body = feed.delta === true
      ? { delta: true, tasks, ids: feed.ids, rv: feed.rv }
      : { tasks, revision: listRevision(tasks), ids: feed.ids, rv: feed.rv };
    return Response.json({ ...body, ...base }, { headers: noStore });
  }
  let tasks = hubTasks.map(serialiseHubTask);
  // An OS that ignored `delta` sends everything; keep the routine list to the same window.
  if (wantsDelta) { const cutoff = recentCutoffMs(); tasks = tasks.filter((task) => !isOlderCompleted({ status: task.hubStatus, updatedAt: task.updatedAt }, cutoff)); }
  const revision = listRevision(tasks);
  const unchanged = params.get('summary') === '1' && request.headers.get('x-chronexa-task-revision') === revision;
  return Response.json({ ...(unchanged ? { unchanged: true } : { tasks }), revision, attendance: result?.attendance, ...workspace }, { headers: noStore });
}

/** Task authoring belongs exclusively to MacroBex OS. */
export async function POST(request) {
  const device = await deviceFromRequest(request);
  if (!device) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  return Response.json({ error: 'Tasks can only be created in MacroBex OS.' }, { status: 405 });
}

/** Task ordering belongs exclusively to MacroBex OS. */
export async function PUT(request) {
  const device = await deviceFromRequest(request);
  if (!device) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  return Response.json({ error: 'Task ordering is managed in MacroBex OS.' }, { status: 405 });
}
