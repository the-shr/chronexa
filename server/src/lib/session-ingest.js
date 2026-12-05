import { createHash } from 'node:crypto';
import { prisma } from './db.js';
import { syncTaskSession } from './bmos.js';
import { invalidateDailyTotals } from './daily-totals.js';

const MAX_SESSION_SECONDS = 24 * 3600;

function toDate(value) {
  if (value === null || value === undefined || value === '') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export async function ingestSession(device, body) {
  if (!body || typeof body !== 'object') return Response.json({ error: 'Invalid session' }, { status: 400 });
  const startedAt = toDate(body.startedAt);
  if (!body.id || !startedAt) {
    return Response.json({ error: 'id and startedAt are required' }, { status: 400 });
  }

  // Clamp the counters: they arrive from a machine the employee controls.
  const clampSeconds = (n) => Math.min(MAX_SESSION_SECONDS, Math.max(0, Math.floor(Number(n) || 0)));

  // Chronexa sessions point directly to the canonical BM OS task id.
  const taskId = null;
  const externalTaskId = body.taskId ? String(body.taskId).replace(/^bmos:/, '').slice(0, 120) : null;

  const data = {
    userId: device.userId,
    deviceId: device.id,
    taskId,
    externalTaskId,
    startedAt,
    endedAt: toDate(body.endedAt),
    activeSeconds: clampSeconds(body.activeSeconds),
    idleSeconds: clampSeconds(body.idleSeconds),
    taskNote: String(body.taskNote || '').slice(0, 500),
    stopReason: body.stopReason ? String(body.stopReason).slice(0, 40) : null,
    screenshotCount: Math.max(0, Math.floor(Number(body.screenshotCount) || 0)),
  };

  const existing = await prisma.workSession.findUnique({ where: { id: body.id } });
  // A session id belongs to whoever reported it first.
  if (existing && existing.userId !== device.userId) {
    return Response.json({ error: 'Session belongs to another user' }, { status: 403 });
  }

  if (existing?.endedAt && !data.endedAt) return Response.json({ ok: true, id: existing.id });

  // A session's task is historical data. Offline agents may retry an older
  // General work payload after an admin has linked that session to an OS task.
  // Keep the established association instead of clearing it on the retry.
  if (existing?.externalTaskId && !externalTaskId) {
    data.externalTaskId = existing.externalTaskId;
    if (data.taskNote === 'General work') data.taskNote = existing.taskNote;
  }

  const same = existing && Object.entries(data).every(([key, value]) => value instanceof Date ? existing[key]?.getTime() === value.getTime() : existing[key] === value);
  let session = existing;
  if (!same) {
    try {
      // Keep ownership in the write predicate too: another user may create
      // this id after the read above but before this write.
      session = await prisma.workSession.upsert({
        where: { id: body.id, userId: device.userId },
        create: { id: body.id, ...data },
        update: data,
      });
    } catch (error) {
      if (error.code === 'P2002') {
        const owner = await prisma.workSession.findUnique({ where: { id: body.id } });
        if (owner && owner.userId !== device.userId) return Response.json({ error: 'Session belongs to another user' }, { status: 403 });
      }
      throw error;
    }
  }

  // Stored daily totals are a cache of this row: drop the old and the new duty
  // days after the write (also on an identical retry, which heals a failed drop).
  await invalidateDailyTotals(device.userId, [existing?.startedAt, data.startedAt]);

  if (data.externalTaskId && data.endedAt) {
    const mirrorHash = createHash('sha256').update(JSON.stringify([session.id, data.externalTaskId, data.startedAt, data.endedAt, data.activeSeconds, data.stopReason])).digest('hex');
    if (existing?.mirrorHash === mirrorHash) return Response.json({ ok: true, id: session.id, duplicate: true });
    const synced = await syncTaskSession(device.user.email, data.externalTaskId, { id: session.id, ...data });
    if (synced.error) return Response.json({ error: synced.error }, { status: 502 });
    // The time is already saved in Chronexa. Reassignment/deletion is permanent
    // for this mirror attempt; retrying must not keep the device queue stuck.
    await prisma.workSession.update({ where: { id: session.id }, data: { mirrorHash } });
    if (synced.skipped) return Response.json({ ok: true, id: session.id, taskMirror: synced.skipped });
  }

  return Response.json({ ok: true, id: session.id });
}
