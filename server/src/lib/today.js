import { prisma } from './db.js';
import { effectivePolicy } from './policy.js';
import { dutyDayFor } from './duty-day.js';

export async function todayForDevice(device, suppliedPolicy) {
  const policy = suppliedPolicy || await effectivePolicy(device.userId, device.user.overrides);
  const date = dutyDayFor(new Date(), policy.work);
  const start = Date.parse(`${date}T00:00:00+06:00`);
  const rows = await prisma.workSession.findMany({
    where: { userId: device.userId, startedAt: { gte: new Date(start), lt: new Date(start + 2 * 86400000) } },
    select: { id: true, startedAt: true, activeSeconds: true, idleSeconds: true },
  });
  return { date, sessions: rows.filter(row => dutyDayFor(row.startedAt, policy.work) === date), countIdleAsWork: policy.idle.countIdleAsWork, dailyTargetHours: policy.work.dailyTargetHours };
}
