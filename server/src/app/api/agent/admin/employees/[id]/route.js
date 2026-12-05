import { trackingDeviceFromRequest, trackingUserScope, canReadTrackingUser } from '@/lib/auth.js';
import { employeeDetail } from '@/lib/overview.js';
import { prisma } from '@/lib/db.js';
import { sanitizeDiagnostics } from '@/lib/diagnostics.js';
import { effectivePolicy } from '@/lib/policy.js';
import { createHash } from 'node:crypto';
import { detailOptions } from '@/lib/client-features.js';

export const dynamic = 'force-dynamic';

/** One employee in depth: sessions, tasks, captures and devices. */
export async function GET(request, { params }) {
  const device = await trackingDeviceFromRequest(request);
  if (!device) return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const { id } = await params;
  if (!await canReadTrackingUser(device.user, id)) return Response.json({ error: 'Not found' }, { status: 404 });
  const expected = await effectivePolicy(id);
  const { lean, options } = detailOptions(request);
  const headers = { 'cache-control': 'no-store' };
  const detail = await employeeDetail(id, { ...options, policy: expected });
  if (detail.error) return Response.json({ error: detail.error }, { status: detail.error === 'Choose a valid day' ? 400 : 404, headers });
  // Day pages and unchanged-revision replies carry no employee-level metadata.
  if (options.day || detail.notModified) return Response.json(detail, { headers });
  const policyFingerprint = createHash('sha256').update(expected.version).digest('hex');
  // Lean clients load device diagnostics from /diagnostics only when that view opens.
  if (lean) return Response.json({ ...detail, policyFingerprint }, { headers });
  // Clients before LEAN_CLIENT_VERSION render diagnostics from this payload.
  const devices = await prisma.device.findMany({ where: { userId: id }, orderBy: { lastSeenAt: 'desc' }, select: { id: true, name: true, platform: true, lastSeenAt: true, diagnostics: true, diagnosticsAt: true } });
  return Response.json({ ...detail, policyFingerprint, diagnostics: devices.map(row => ({ id: row.id, name: row.name, platform: row.platform, lastSeenAt: row.lastSeenAt, receivedAt: row.diagnosticsAt, report: sanitizeDiagnostics(row.diagnostics) })) }, { headers });
}
