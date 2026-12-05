import { deviceFromRequest } from '@/lib/auth.js';
import { finalizeScreenshotUpload } from '@/lib/direct-upload.js';

export const dynamic = 'force-dynamic';

export async function POST(request) {
  const device = await deviceFromRequest(request);
  if (!device) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  let body;
  try { body = await request.json(); } catch { return Response.json({ error: 'Invalid JSON' }, { status: 400 }); }
  const result = await finalizeScreenshotUpload(device, body);
  return Response.json(result.body, { status: result.status });
}
