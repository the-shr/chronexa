import { trackingDeviceFromRequest, canReadTrackingUser } from '@/lib/auth.js';
import { prisma } from '@/lib/db.js';
import { sanitizeDiagnostics } from '@/lib/diagnostics.js';
import { effectivePolicy } from '@/lib/policy.js';
import { createHash } from 'node:crypto';

export const dynamic = 'force-dynamic';

/** Device health reports for one employee, loaded only when the Devices view opens. */
export async function GET(request, { params }) {
  const device = await trackingDeviceFromRequest(request);
  if (!device) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await params;
  // Same authorization (including manager scope) as the employee detail route.
  if (!await canReadTrackingUser(device.user, id)) return Response.json({ error: 'Not found' }, { status: 404 });
  const [expected, devices] = await Promise.all([
    effectivePolicy(id),
    prisma.device.findMany({ where: { userId: id }, orderBy: { lastSeenAt: 'desc' }, select: { id: true, name: true, platform: true, lastSeenAt: true, diagnostics: true, diagnosticsAt: true } }),
  ]);
  return Response.json({
    policyFingerprint: createHash('sha256').update(expected.version).digest('hex'),
    diagnostics: devices.map(row => ({ id: row.id, name: row.name, platform: row.platform, lastSeenAt: row.lastSeenAt, receivedAt: row.diagnosticsAt, report: sanitizeDiagnostics(row.diagnostics) })),
  }, { headers: { 'cache-control': 'no-store' } });
}
