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

/**
 * Tasks assigned to the signed-in employee. BM OS is the only task source.
 */
export async function GET(request) {
  const device = await deviceFromRequest(request);
  if (!device) return Response.json({ error: 'Unauthorized' }, { status: 401 });

  if (!device.user?.externalId) return Response.json({ error: 'This account is not linked to MacroBex OS.' }, { status: 409 });
  // Resolve the canonical BM OS identity from the account email on every sync.
  // A fresh BM OS database can legitimately issue a new user ID while an
  // installed Chronexa client still holds the previous mirrored ID.
  const params = new URL(request.url).searchParams;
  const result = await bmos.fetchTasks(device.user.email, { status: 'all', withAttendance: true, summary: params.get('summary') === '1', taskId: params.get('taskId') });
  if (result?.error) return Response.json({ error: result.error, code: result.code }, { status: [401, 403].includes(result.status) ? 403 : 503 });
  const hubTasks = Array.isArray(result) ? result : result?.tasks;
  if (!hubTasks) return Response.json({ error: 'MacroBex OS is temporarily unavailable.' }, { status: 503 });
  let workspace;
  if (new URL(request.url).searchParams.get('sync') === '1') {
    const policy = await effectivePolicy(device.userId, device.user.overrides);
    workspace = { policy, today: await todayForDevice(device, policy) };
  }
  const tasks = hubTasks.map(serialiseHubTask);
  const revision = createHash('sha256').update(JSON.stringify(tasks)).digest('hex');
  const unchanged = params.get('summary') === '1' && request.headers.get('x-chronexa-task-revision') === revision;
  return Response.json({ ...(unchanged ? { unchanged: true } : { tasks }), revision, attendance: result?.attendance, ...workspace }, { headers: { 'cache-control': 'no-store' } });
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
