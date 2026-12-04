import { deviceFromRequest } from '@/lib/auth.js';
import { ingestSession } from '@/lib/session-ingest.js';

export async function POST(request) {
  const device = await deviceFromRequest(request);
  if (!device) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  let body;
  try { body = await request.json(); } catch { return Response.json({ error: 'Invalid JSON' }, { status: 400 }); }
  if (!Array.isArray(body?.sessions) || body.sessions.length > 32 || !body.sessions.length) return Response.json({ error: 'Send 1 to 32 sessions' }, { status: 400 });
  const results = [];
  for (const session of body.sessions) {
    try {
      const response = await ingestSession(device, session);
      results.push({ id: session?.id, status: response.status, ...await response.json() });
    } catch { results.push({ id: session?.id, status: 503, error: 'Session temporarily unavailable' }); }
  }
  return Response.json({ results });
}
