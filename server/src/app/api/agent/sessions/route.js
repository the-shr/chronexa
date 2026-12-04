import { deviceFromRequest } from '@/lib/auth.js';
import { ingestSession } from '@/lib/session-ingest.js';
export async function POST(request) {
  const device = await deviceFromRequest(request);
  if (!device) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  let body;
  try { body = await request.json(); } catch { return Response.json({ error: 'Invalid JSON body' }, { status: 400 }); }
  return ingestSession(device, body);
}
